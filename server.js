'use strict';
const express = require('express');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { Client } = require('ssh2');
const { WebSocketServer } = require('ws');
const PORT = Number(process.env.PORT) || 3000;
const sessions = new Map();
const app = express();

app.use(express.json({ limit: '2mb' }));
app.get('/', (_req, res) => res.sendFile(path.join(__dirname, 'index.html')));
function sshConnect(session) {
  if (session.client) return Promise.resolve(session.client);
  if (session.pending) return session.pending;
  session.pending = new Promise((resolve, reject) => {
    const client = new Client();
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      session.pending = null;
      reject(new Error(`SSH 连接失败: ${err.message}`));
    };
    client.on('ready', () => {
      settled = true;
      session.pending = null;
      session.client = client;
      resolve(client);
    });
    client.on('keyboard-interactive', (_name, _instr, _lang, prompts, done) => {
      done(prompts.map(() => session.config.password));
    });
    client.on('error', fail);
    client.on('close', () => {
      session.client = null;
      session.stream = null;
      session.lastCounters = null;
    });
    client.connect({
      ...session.config,
      readyTimeout: 15000,
      keepaliveInterval: 10000,
      keepaliveCountMax: 3,
      tryKeyboard: true,
    });
  });
  return session.pending;
}
function sessionFor(req, res) {
  const id = String(req.query.sessionId || req.body?.sessionId || '');
  const session = sessions.get(id);
  if (!session) res.status(404).json({ error: '会话不存在或已过期' });
  return session;
}
function getSftp(conn) {
  return new Promise((resolve, reject) => {
    conn.sftp((err, sftp) => (err ? reject(err) : resolve(sftp)));
  });
}
function sftpCall(sftp, method, ...args) {
  return new Promise((resolve, reject) => {
    sftp[method](...args, (err, result) => (err ? reject(err) : resolve(result)));
  });
}
function run(conn, command) {
  return new Promise((resolve, reject) => {
    let finished = false;
    let timer;
    const finish = (err, output) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      err ? reject(err) : resolve(output);
    };
    timer = setTimeout(() => finish(new Error('远程命令执行超时')), 12000);
    conn.exec(command, (err, stream) => {
      if (err) return finish(err);
      let output = '';
      stream.on('data', (chunk) => { output += chunk; });
      stream.stderr.resume();
      stream.on('close', () => finish(null, output));
      stream.on('error', finish);
    });
  });
}
function shellQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}
function runWithPassword(conn, command, password, timeout = 12000) {
  return new Promise((resolve, reject) => {
    let finished = false;
    let output = '';
    let errorOut = '';
    const finish = (err, value) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      err ? reject(err) : resolve(value);
    };
    const timer = setTimeout(() => finish(new Error('远程命令执行超时')), timeout);
    conn.exec(command, (err, stream) => {
      if (err) return finish(err);
      stream.on('data', (chunk) => { output += chunk; });
      stream.stderr.on('data', (chunk) => { errorOut += chunk; });
      stream.on('close', (code) => {
        if (code) return finish(new Error((errorOut || output).trim() || `命令退出码 ${code}`));
        finish(null, output);
      });
      stream.on('error', finish);
      stream.write(`${password}\n`);
      stream.end();
    });
  });
}
function runSudo(conn, command, password, timeout) {
  return runWithPassword(conn, `sudo -S -p "" ${command}`, password, timeout);
}
function parseMetrics(output) {
  const [head, tail = ''] = output.split('---NET---');
  const [netOut = '', diskOut = ''] = tail.split('---DISK---');
  const idle = head.match(/([\d.]+)\s*id/);
  const mem = head.match(/^Mem:\s+(\d+)\s+(\d+)/m);
  const diskParts = head.split('\n').map((line) => line.trim().split(/\s+/))
    .find((parts) => parts.length >= 5 && parts[parts.length - 1] === '/');
  const offset = diskParts && diskParts.length > 5 ? 1 : 0;
  const percent = (used, total) => total ? +(used * 100 / total).toFixed(1) : 0;
  let rx = 0, tx = 0;
  netOut.split('\n').forEach((line) => {
    const [name, values] = line.split(':');
    if (!values || !name.trim() || name.trim() === 'lo') return;
    const cols = values.trim().split(/\s+/);
    rx += Number(cols[0]) || 0;
    tx += Number(cols[8]) || 0;
  });
  let read = 0, write = 0;
  diskOut.split('\n').forEach((line) => {
    const cols = line.trim().split(/\s+/);
    if (!/^(sd[a-z]+|vd[a-z]+|xvd[a-z]+|nvme\d+n\d+|mmcblk\d+)$/.test(cols[2] || '')) return;
    read += (Number(cols[5]) || 0) * 512;
    write += (Number(cols[9]) || 0) * 512;
  });
  return {
    cpu: idle ? +(Math.max(0, 100 - Number(idle[1])).toFixed(1)) : null,
    mem: mem ? {
      used: Number(mem[2]),
      total: Number(mem[1]),
      percent: percent(Number(mem[2]), Number(mem[1])),
    } : null,
    disk: diskParts ? {
      used: diskParts[1 + offset],
      total: diskParts[offset],
      percent: Number.parseInt(diskParts[3 + offset], 10),
    } : null,
    io: { read, write },
    net: { rx, tx },
    time: new Date().toISOString(),
  };
}
function parseSystem(output) {
  const parts = output.split('---').map((part) => part.trim());
  const get = (name) => parts[parts.indexOf(name) + 1] || '';
  const uptime = Number(get('UPTIME')) || 0;
  return {
    host: get('HOST'),
    os: get('OS').replace(/^"|"$/g, ''),
    kernel: get('KERNEL'),
    arch: get('ARCH'),
    cpu: get('CPU'),
    cores: Number(get('CORES')) || null,
    uptime,
    bootTime: Date.now() - uptime * 1000,
    load: get('LOAD').split(/\s+/).filter(Boolean).slice(0, 3).map(Number),
  };
}
app.post('/connect', async (req, res) => {
  const { host, port = 22, username, password } = req.body || {};
  if (!host || !username || password === undefined) {
    return res.status(400).json({ error: '请填写 host、username 和 password' });
  }
  const session = {
    id: crypto.randomUUID(),
    config: { host: String(host), port: Number(port) || 22, username: String(username), password: String(password) },
    client: null,
    pending: null,
    stream: null,
    lastCounters: null,
  };
  try {
    await sshConnect(session);
    sessions.set(session.id, session);
    res.json({ sessionId: session.id });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

app.post('/disconnect', (req, res) => {
  const session = sessions.get(String(req.body?.sessionId || ''));
  if (session) {
    if (session.stream) session.stream.end();
    if (session.client) session.client.end();
    sessions.delete(session.id);
  }
  res.json({ ok: true });
});

app.get('/metrics', async (req, res) => {
  const session = sessionFor(req, res);
  if (!session) return;
  try {
    const conn = await sshConnect(session);
    const output = await run(conn, 'top -bn1 | grep "Cpu(s)" ; free -m ; df -h / ; echo "---NET---" ; cat /proc/net/dev ; echo "---DISK---" ; cat /proc/diskstats');
    const metrics = parseMetrics(output);
    const now = Date.now();
    if (session.lastCounters) {
      const seconds = Math.max(0.001, (now - session.lastCounters.time) / 1000);
      metrics.rates = {
        ioRead: Math.max(0, (metrics.io.read - session.lastCounters.io.read) / seconds),
        ioWrite: Math.max(0, (metrics.io.write - session.lastCounters.io.write) / seconds),
        netRx: Math.max(0, (metrics.net.rx - session.lastCounters.net.rx) / seconds),
        netTx: Math.max(0, (metrics.net.tx - session.lastCounters.net.tx) / seconds),
      };
    }
    session.lastCounters = { time: now, io: metrics.io, net: metrics.net };
    res.json(metrics);
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

app.get('/system', async (req, res) => {
  const session = sessionFor(req, res);
  if (!session) return;
  try {
    const conn = await sshConnect(session);
    const output = await run(conn, [
      'echo "---HOST---" ; hostname',
      'echo "---OS---" ; grep "^PRETTY_NAME=" /etc/os-release 2>/dev/null | cut -d= -f2-',
      'echo "---KERNEL---" ; uname -r',
      'echo "---ARCH---" ; uname -m',
      'echo "---CPU---" ; grep -m1 "model name" /proc/cpuinfo 2>/dev/null | cut -d: -f2-',
      'echo "---CORES---" ; nproc',
      'echo "---UPTIME---" ; cut -d" " -f1 /proc/uptime',
      'echo "---LOAD---" ; cut -d" " -f1-3 /proc/loadavg',
    ].join(' ; '));
    res.json(parseSystem(output));
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

app.post('/power', async (req, res) => {
  const session = sessionFor(req, res);
  if (!session) return;
  const action = String(req.body?.action || '');
  if (action !== 'shutdown' && action !== 'reboot') {
    return res.status(400).json({ error: 'action 必须是 shutdown 或 reboot' });
  }
  const unit = action === 'reboot' ? 'reboot' : 'poweroff';
  const command = `sudo -n systemctl ${unit} --no-block 2>/dev/null || sudo -S -p "" systemctl ${unit} --no-block || systemctl ${unit} --no-block`;
  try {
    const conn = await sshConnect(session);
    await runWithPassword(conn, command, session.config.password);
    res.json({ ok: true, action });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

app.post('/upload', express.raw({ type: () => true, limit: '2gb' }), async (req, res) => {
  const session = sessionFor(req, res);
  if (!session) return;
  const name = path.posix.basename(String(req.query.name || ''));
  let remote = String(req.query.path || '').trim();
  if (!remote || remote.endsWith('/')) remote = path.posix.join(remote || '/tmp', name);
  if (!name || !remote || !Buffer.isBuffer(req.body) || !req.body.length) {
    return res.status(400).json({ error: '请选择文件并填写远程目标路径' });
  }
  const local = path.join(os.tmpdir(), `webssh-${crypto.randomUUID()}`);
  let sftp;
  try {
    await fs.promises.writeFile(local, req.body);
    const conn = await sshConnect(session);
    sftp = await getSftp(conn);
    const fastPut = (destination, mode = 0o644) => new Promise((resolve, reject) => {
      sftp.fastPut(local, destination, { mode }, (err) => (err ? reject(err) : resolve()));
    });
    try {
      await fastPut(remote);
    } catch (_) {
      const tempRemote = path.posix.join('/tmp', `webssh-${crypto.randomUUID()}`);
      try {
        await fastPut(tempRemote, 0o600);
        await runSudo(conn, `cp -- ${shellQuote(tempRemote)} ${shellQuote(remote)}`, session.config.password, 60000);
      } finally {
        try { await sftpCall(sftp, 'unlink', tempRemote); } catch (_) { }
      }
    }
    res.json({ ok: true, path: remote, size: req.body.length });
  } catch (err) {
    res.status(502).json({ error: err.message });
  } finally {
    if (sftp) sftp.end();
    fs.promises.unlink(local).catch(() => { });
  }
});

app.get('/download', async (req, res) => {
  const session = sessionFor(req, res);
  if (!session) return;
  const remote = String(req.query.path || '').trim();
  if (!remote) return res.status(400).json({ error: '请填写远程文件路径' });
  const local = path.join(os.tmpdir(), `webssh-${crypto.randomUUID()}`);
  let sftp;
  try {
    const conn = await sshConnect(session);
    sftp = await getSftp(conn);
    const fastGet = (source) => new Promise((resolve, reject) => {
      sftp.fastGet(source, local, (err) => (err ? reject(err) : resolve()));
    });
    try {
      await fastGet(remote);
    } catch (_) {
      const tempRemote = path.posix.join('/tmp', `webssh-${crypto.randomUUID()}`);
      try {
        const command = `cp -- ${shellQuote(remote)} ${shellQuote(tempRemote)} && chown -- ${shellQuote(session.config.username)} ${shellQuote(tempRemote)} && chmod 600 -- ${shellQuote(tempRemote)}`;
        await runSudo(conn, command, session.config.password, 60000);
        await fastGet(tempRemote);
      } finally {
        try { await sftpCall(sftp, 'unlink', tempRemote); } catch (_) { }
      }
    }
    sftp.end();
    sftp = null;
    res.download(local, path.posix.basename(remote), () => {
      fs.promises.unlink(local).catch(() => { });
    });
  } catch (err) {
    fs.promises.unlink(local).catch(() => { });
    if (!res.headersSent) res.status(502).json({ error: err.message });
    else res.end();
  } finally {
    if (sftp) sftp.end();
  }
});

app.get('/files', async (req, res) => {
  const session = sessionFor(req, res);
  if (!session) return;
  const remote = String(req.query.path || '/').trim() || '/';
  let sftp;
  try {
    sftp = await getSftp(await sshConnect(session));
    const list = await sftpCall(sftp, 'readdir', remote);
    const entries = await Promise.all(list.filter((entry) => entry.filename !== '.' && entry.filename !== '..').map(async (entry) => {
      const entryPath = path.posix.join(remote, entry.filename);
      let isDir = entry.attrs.isDirectory();
      if (entry.attrs.isSymbolicLink()) {
        try { isDir = (await sftpCall(sftp, 'stat', entryPath)).isDirectory(); } catch (_) { }
      }
      return {
        name: entry.filename,
        path: entryPath,
        type: isDir ? 'dir' : 'file',
        size: entry.attrs.size || 0,
        mtime: (entry.attrs.mtime || 0) * 1000,
      };
    }));
    res.json({ path: remote, entries });
  } catch (err) {
    res.status(502).json({ error: err.message });
  } finally {
    if (sftp) sftp.end();
  }
});

app.get('/file', async (req, res) => {
  const session = sessionFor(req, res);
  if (!session) return;
  const remote = String(req.query.path || '').trim();
  if (!remote) return res.status(400).json({ error: '请填写文件路径' });
  let sftp;
  try {
    const conn = await sshConnect(session);
    sftp = await getSftp(conn);
    const attrs = await sftpCall(sftp, 'stat', remote);
    if (attrs.isDirectory()) return res.status(400).json({ error: '不能用文本编辑器打开目录' });
    if (!attrs.isFile()) return res.status(400).json({ error: '只能打开普通文件' });
    if (attrs.size > 512 * 1024) return res.status(413).json({ error: '文件超过 512 KB，请使用下载功能' });
    let data;
    try {
      data = await sftpCall(sftp, 'readFile', remote);
    } catch (_) {
      data = Buffer.from(await runSudo(conn, `cat -- ${shellQuote(remote)}`, session.config.password), 'utf8');
    }
    if (data.includes(0)) return res.status(415).json({ error: '二进制文件无法在文本编辑器中查看' });
    res.type('text/plain; charset=utf-8').send(data);
  } catch (err) {
    if (!res.headersSent) res.status(502).json({ error: err.message });
  } finally {
    if (sftp) sftp.end();
  }
});

async function sudoWriteFile(conn, sftp, password, remote, content, create) {
  const temp = path.posix.join('/tmp', `webssh-${crypto.randomUUID()}`);
  const script = create
    ? 'if [ -e "$1" ]; then echo "目标文件已存在" >&2; exit 17; fi; tee -- "$1" > /dev/null < "$2"'
    : 'tee -- "$1" > /dev/null < "$2"';
  try {
    await sftpCall(sftp, 'writeFile', temp, content, { encoding: 'utf8', mode: 0o600 });
    await runSudo(conn, `sh -c ${shellQuote(script)} sh ${shellQuote(remote)} ${shellQuote(temp)}`, password);
  } finally {
    try { await sftpCall(sftp, 'unlink', temp); } catch (_) { }
  }
}

app.post('/file', async (req, res) => {
  const session = sessionFor(req, res);
  if (!session) return;
  const remote = String(req.body?.path || '').trim();
  const content = req.body?.content;
  if (!remote || typeof content !== 'string') return res.status(400).json({ error: '请填写文件路径和内容' });
  if (Buffer.byteLength(content, 'utf8') > 512 * 1024) return res.status(413).json({ error: '内容超过 512 KB' });
  const create = req.body?.create === true;
  const options = create ? { encoding: 'utf8', flag: 'wx' } : 'utf8';
  let sftp;
  try {
    const conn = await sshConnect(session);
    sftp = await getSftp(conn);
    try {
      await sftpCall(sftp, 'writeFile', remote, content, options);
    } catch (_) {
      await sudoWriteFile(conn, sftp, session.config.password, remote, content, create);
    }
    res.json({ ok: true, path: remote });
  } catch (err) {
    res.status(502).json({ error: err.message });
  } finally {
    if (sftp) sftp.end();
  }
});

app.post('/mkdir', async (req, res) => {
  const session = sessionFor(req, res);
  if (!session) return;
  const remote = String(req.body?.path || '').trim();
  if (!remote) return res.status(400).json({ error: '请填写文件夹路径' });
  let sftp;
  try {
    const conn = await sshConnect(session);
    sftp = await getSftp(conn);
    try {
      await sftpCall(sftp, 'mkdir', remote);
    } catch (_) {
      await runSudo(conn, `mkdir -- ${shellQuote(remote)}`, session.config.password);
    }
    res.json({ ok: true, path: remote });
  } catch (err) {
    res.status(502).json({ error: err.message });
  } finally {
    if (sftp) sftp.end();
  }
});

app.post('/delete', async (req, res) => {
  const session = sessionFor(req, res);
  if (!session) return;
  const remote = String(req.body?.path || '').trim();
  const target = path.posix.normalize(remote);
  if (!remote || !path.posix.isAbsolute(target) || target === '/') {
    return res.status(400).json({ error: '不能删除根目录或相对路径' });
  }
  let sftp;
  try {
    const conn = await sshConnect(session);
    sftp = await getSftp(conn);
    const remove = async (current) => {
      const attrs = await sftpCall(sftp, 'lstat', current);
      if (!attrs.isDirectory()) return sftpCall(sftp, 'unlink', current);
      const entries = await sftpCall(sftp, 'readdir', current);
      for (const entry of entries) {
        if (entry.filename !== '.' && entry.filename !== '..') await remove(path.posix.join(current, entry.filename));
      }
      await sftpCall(sftp, 'rmdir', current);
    };
    try {
      await remove(target);
    } catch (_) {
      await runSudo(conn, `rm -rf -- ${shellQuote(target)}`, session.config.password, 60000);
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(502).json({ error: err.message });
  } finally {
    if (sftp) sftp.end();
  }
});

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });

wss.on('connection', (ws, req) => {
  const session = sessions.get(new URL(req.url, 'http://localhost').searchParams.get('sessionId'));
  if (!session) return ws.close(4001, 'Session not found');
  const send = (data) => {
    if (ws.readyState === 1) ws.send(data);
  };
  sshConnect(session).then((conn) => {
    if (ws.readyState !== 1) return;
    conn.shell({ term: 'xterm-256color', cols: 100, rows: 30 }, (err, stream) => {
      if (err) {
        console.error('shell error:', err.message);
        return ws.close(1011, 'Could not open shell');
      }
      if (session.stream) session.stream.end();
      session.stream = stream;
      stream.on('data', send);
      stream.stderr.on('data', send);
      stream.on('close', () => {
        if (ws.readyState === 1) ws.close(1000, 'Remote shell closed');
        if (session.stream === stream) session.stream = null;
      });
      ws.on('message', (raw) => {
        let msg;
        try { msg = JSON.parse(raw.toString()); } catch { return; }
        if (msg.type === 'input' && typeof msg.data === 'string') {
          stream.write(msg.data);
        } else if (msg.type === 'resize') {
          stream.setWindow(Number(msg.rows) || 24, Number(msg.cols) || 80, 0, 0);
        }
      });
      ws.on('close', () => {
        if (session.stream === stream) session.stream = null;
        stream.end();
      });
      ws.on('error', () => { });
    });
  }).catch((err) => {
    console.error('SSH connection error:', err.message);
    if (ws.readyState === 1) ws.close(1011, 'SSH connection failed');
  });
});

app.use((err, _req, res, _next) => {
  res.status(err.status || 500).json({ error: err.message });
});

server.listen(PORT, () => {
  console.log(`Web SSH running at http://localhost:${PORT}`);
});
