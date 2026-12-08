const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const pty = require('node-pty');
const os = require('os');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const archiver = require('archiver');
const unzipper = require('unzipper');
const session = require('express-session');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

const PORT = process.env.PORT || 3000;
const ACCESS_PASSWORD = process.env.ACCESS_PASSWORD || 'changeme123';
const ROOT = process.env.WORKDIR || path.join(os.homedir(), 'workspace');

if (!fs.existsSync(ROOT)) fs.mkdirSync(ROOT, { recursive: true });

app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true }));
app.use(session({
  secret: process.env.SESSION_SECRET || 'termux-web-secret',
  resave: false,
  saveUninitialized: true,
  cookie: { maxAge: 24 * 60 * 60 * 1000 }
}));

// ---- Auth ----
function authMiddleware(req, res, next) {
  if (req.session.authed) return next();
  if (req.headers['x-auth-token'] === ACCESS_PASSWORD) return next();
  res.status(401).json({ error: 'Unauthorized' });
}

app.post('/login', (req, res) => {
  const { password } = req.body;
  if (password === ACCESS_PASSWORD) {
    req.session.authed = true;
    return res.json({ ok: true });
  }
  res.status(401).json({ error: 'Wrong password' });
});

app.get('/logout', (req, res) => { req.session.destroy(); res.redirect('/'); });

app.use(express.static('public'));

// ---- Helpers ----
function safePath(p) {
  const full = path.join(ROOT, p || '.');
  if (!full.startsWith(ROOT)) throw new Error('Invalid path');
  return full;
}

// ---- File API ----
app.get('/api/list', authMiddleware, (req, res) => {
  try {
    const dir = safePath(req.query.path || '.');
    if (!fs.existsSync(dir)) return res.status(404).json({ error: 'Not found' });
    const stat = fs.statSync(dir);
    if (!stat.isDirectory()) return res.status(400).json({ error: 'Not a dir' });
    const files = fs.readdirSync(dir).map(name => {
      const full = path.join(dir, name);
      try {
        const s = fs.statSync(full);
        return {
          name,
          isDir: s.isDirectory(),
          size: s.size,
          mtime: s.mtimeMs
        };
      } catch { return null; }
    }).filter(Boolean);
    res.json({ path: req.query.path || '.', files });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.get('/api/read', authMiddleware, (req, res) => {
  try {
    const full = safePath(req.query.path);
    const content = fs.readFileSync(full, 'utf8');
    res.json({ content });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.post('/api/write', authMiddleware, (req, res) => {
  try {
    const full = safePath(req.body.path);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, req.body.content || '');
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.post('/api/mkdir', authMiddleware, (req, res) => {
  try {
    const full = safePath(req.body.path);
    fs.mkdirSync(full, { recursive: true });
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.post('/api/delete', authMiddleware, (req, res) => {
  try {
    const full = safePath(req.body.path);
    fs.rmSync(full, { recursive: true, force: true });
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.post('/api/rename', authMiddleware, (req, res) => {
  try {
    const from = safePath(req.body.from);
    const to = safePath(req.body.to);
    fs.renameSync(from, to);
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.post('/api/copy', authMiddleware, (req, res) => {
  try {
    const from = safePath(req.body.from);
    const to = safePath(req.body.to);
    fs.cpSync(from, to, { recursive: true });
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// Upload
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 200 * 1024 * 1024 } });
app.post('/api/upload', authMiddleware, upload.array('files'), (req, res) => {
  try {
    const dest = safePath(req.body.path || '.');
    fs.mkdirSync(dest, { recursive: true });
    for (const f of req.files) {
      const safeName = path.basename(f.originalname);
      fs.writeFileSync(path.join(dest, safeName), f.buffer);
    }
    res.json({ ok: true, count: req.files.length });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// Download ZIP (file or folder)
app.get('/api/download', authMiddleware, (req, res) => {
  try {
    const target = safePath(req.query.path);
    if (!fs.existsSync(target)) return res.status(404).json({ error: 'Not found' });
    const stat = fs.statSync(target);
    const baseName = path.basename(target);
    res.attachment(`${baseName}.zip`);
    const archive = archiver('zip', { zlib: { level: 9 } });
    archive.on('error', err => res.status(500).end(err.message));
    archive.pipe(res);
    if (stat.isDirectory()) archive.directory(target, baseName);
    else archive.file(target, { name: baseName });
    archive.finalize();
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// Unzip
app.post('/api/unzip', authMiddleware, async (req, res) => {
  try {
    const zipPath = safePath(req.body.path);
    const dest = safePath(req.body.dest || path.dirname(req.body.path));
    fs.createReadStream(zipPath)
      .pipe(unzipper.Extract({ path: dest }))
      .on('close', () => res.json({ ok: true }))
      .on('error', e => res.status(400).json({ error: e.message }));
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// ---- Terminal (multi-session) ----
const terminals = new Map(); // sessionId -> { pty, name, owner }

io.on('connection', socket => {
  const token = socket.handshake.auth?.token;
  if (token !== ACCESS_PASSWORD) {
    socket.emit('auth-failed');
    return socket.disconnect();
  }

  socket.on('terminal:create', ({ sessionId, name }, cb) => {
    try {
      if (terminals.has(sessionId)) {
        const t = terminals.get(sessionId);
        if (t.owner !== socket.id) { t.owner = socket.id; }
        return cb?.({ ok: true, sessionId });
      }
      const shell = os.platform() === 'win32' ? 'powershell.exe' : (process.env.SHELL || '/bin/bash');
      const p = pty.spawn(shell, [], {
        name: 'xterm-color',
        cols: 80,
        rows: 24,
        cwd: ROOT,
        env: { ...process.env, TERM: 'xterm-256color' }
      });
      terminals.set(sessionId, { pty: p, name: name || sessionId, owner: socket.id });
      p.onData(data => {
        socket.emit('terminal:data', { sessionId, data });
      });
      p.onExit(() => {
        socket.emit('terminal:exit', { sessionId });
        terminals.delete(sessionId);
      });
      cb?.({ ok: true, sessionId });
    } catch (e) { cb?.({ ok: false, error: e.message }); }
  });

  socket.on('terminal:input', ({ sessionId, data }) => {
    const t = terminals.get(sessionId);
    if (t) t.pty.write(data);
  });

  socket.on('terminal:resize', ({ sessionId, cols, rows }) => {
    const t = terminals.get(sessionId);
    if (t) { try { t.pty.resize(cols, rows); } catch {} }
  });

  socket.on('terminal:list', cb => {
    cb([...terminals.entries()].map(([id, t]) => ({ id, name: t.name })));
  });

  socket.on('terminal:kill', ({ sessionId }) => {
    const t = terminals.get(sessionId);
    if (t) { try { t.pty.kill(); } catch {} terminals.delete(sessionId); }
  });

  socket.on('disconnect', () => {
    // Keep ptys alive for reattach
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Termux-Web listening on ${PORT}, root=${ROOT}`);
});