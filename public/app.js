let TOKEN = localStorage.getItem('token') || '';
let currentPath = '.';
let currentEditorPath = null;
let socket = null;
let terminals = {}; // sessionId -> { term, fitAddon, name }
let activeSession = null;

// --- Auth ---
async function login() {
  const pwd = document.getElementById('pwd').value;
  const res = await fetch('/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: pwd })
  });
  if (res.ok) {
    TOKEN = pwd;
    localStorage.setItem('token', TOKEN);
    startApp();
  } else {
    document.getElementById('login-err').textContent = 'Wrong password';
  }
}

document.getElementById('login-btn').onclick = login;
document.getElementById('pwd').onkeydown = e => { if (e.key === 'Enter') login(); };

function startApp() {
  document.getElementById('login-screen').classList.add('hidden');
  document.getElementById('app').classList.remove('hidden');
  connectSocket();
  loadFiles('.');
}

// --- API helper ---
async function api(url, opts = {}) {
  opts.headers = { ...opts.headers, 'x-auth-token': TOKEN };
  if (opts.body && !(opts.body instanceof FormData)) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(opts.body);
  }
  const res = await fetch(url, opts);
  if (res.status === 401) { logout(); throw new Error('Unauthorized'); }
  return res;
}

function logout() {
  localStorage.removeItem('token');
  location.reload();
}

document.getElementById('btn-logout').onclick = logout;

// --- Tabs ---
function showPanel(id) {
  ['fm-panel', 'term-panel', 'editor-panel'].forEach(p => {
    document.getElementById(p).classList.add('hidden');
  });
  document.getElementById(id).classList.remove('hidden');
}

document.getElementById('btn-fm').onclick = () => showPanel('fm-panel');
document.getElementById('btn-term').onclick = () => {
  showPanel('term-panel');
  if (!activeSession) newTerminal();
  setTimeout(() => Object.values(terminals).forEach(t => t.fitAddon.fit()), 100);
};

// --- File Manager ---
async function loadFiles(p) {
  try {
    const res = await api(`/api/list?path=${encodeURIComponent(p)}`);
    const data = await res.json();
    if (data.error) return alert(data.error);
    currentPath = data.path;
    document.getElementById('fm-path').textContent = '/' + currentPath;
    const list = document.getElementById('fm-list');
    list.innerHTML = '';
    data.files.sort((a, b) => (b.isDir - a.isDir) || a.name.localeCompare(b.name));
    for (const f of data.files) {
      const el = document.createElement('div');
      el.className = 'fm-item';
      const icon = f.isDir ? '📁' : '📄';
      const size = f.isDir ? '' : `(${formatSize(f.size)})`;
      const full = currentPath === '.' ? f.name : `${currentPath}/${f.name}`;
      el.innerHTML = `
        <span>${icon}</span>
        <span class="name" data-path="${full}" data-dir="${f.isDir}">${f.name}</span>
        <span class="size">${size}</span>
        <button data-act="rename" data-path="${full}">✏️</button>
        <button data-act="copy" data-path="${full}">📋</button>
        <button data-act="download" data-path="${full}">⬇️</button>
        ${!f.isDir && f.name.endsWith('.zip') ? `<button data-act="unzip" data-path="${full}">📦</button>` : ''}
        <button data-act="delete" data-path="${full}">🗑️</button>
      `;
      list.appendChild(el);
    }
  } catch (e) { alert(e.message); }
}

function formatSize(s) {
  if (s < 1024) return s + 'B';
  if (s < 1024 * 1024) return (s / 1024).toFixed(1) + 'K';
  return (s / 1024 / 1024).toFixed(1) + 'M';
}

document.getElementById('fm-list').addEventListener('click', async e => {
  const nameEl = e.target.closest('.name');
  const btn = e.target.closest('button');
  if (nameEl) {
    const p = nameEl.dataset.path;
    if (nameEl.dataset.dir === 'true') loadFiles(p);
    else openEditor(p);
    return;
  }
  if (btn) {
    const act = btn.dataset.act;
    const p = btn.dataset.path;
    if (act === 'delete') {
      if (!confirm(`Delete ${p}?`)) return;
      await api('/api/delete', { method: 'POST', body: { path: p } });
      loadFiles(currentPath);
    } else if (act === 'download') {
      const url = `/api/download?path=${encodeURIComponent(p)}&token=${encodeURIComponent(TOKEN)}`;
      window.location.href = url;
    } else if (act === 'rename') {
      const newName = prompt('New name:', p.split('/').pop());
      if (!newName) return;
      const dir = currentPath === '.' ? '' : currentPath + '/';
      await api('/api/rename', { method: 'POST', body: { from: p, to: dir + newName } });
      loadFiles(currentPath);
    } else if (act === 'copy') {
      const to = prompt('Copy to path:', p + '_copy');
      if (!to) return;
      await api('/api/copy', { method: 'POST', body: { from: p, to } });
      loadFiles(currentPath);
    } else if (act === 'unzip') {
      await api('/api/unzip', { method: 'POST', body: { path: p, dest: currentPath } });
      loadFiles(currentPath);
    }
  }
});

document.getElementById('fm-up').onclick = () => {
  if (currentPath === '.') return;
  const parts = currentPath.split('/');
  parts.pop();
  loadFiles(parts.length ? parts.join('/') : '.');
};

document.getElementById('fm-refresh').onclick = () => loadFiles(currentPath);

document.getElementById('fm-newfile').onclick = async () => {
  const name = prompt('File name:');
  if (!name) return;
  const p = currentPath === '.' ? name : `${currentPath}/${name}`;
  await api('/api/write', { method: 'POST', body: { path: p, content: '' } });
  loadFiles(currentPath);
};

document.getElementById('fm-newdir').onclick = async () => {
  const name = prompt('Folder name:');
  if (!name) return;
  const p = currentPath === '.' ? name : `${currentPath}/${name}`;
  await api('/api/mkdir', { method: 'POST', body: { path: p } });
  loadFiles(currentPath);
};

document.getElementById('fm-upload').onclick = () => document.getElementById('fm-file').click();

document.getElementById('fm-file').onchange = async e => {
  const files = e.target.files;
  if (!files.length) return;
  const fd = new FormData();
  fd.append('path', currentPath);
  for (const f of files) fd.append('files', f);
  await api('/api/upload', { method: 'POST', body: fd });
  loadFiles(currentPath);
  e.target.value = '';
};

// --- Editor ---
async function openEditor(p) {
  const res = await api(`/api/read?path=${encodeURIComponent(p)}`);
  const data = await res.json();
  if (data.error) return alert(data.error);
  currentEditorPath = p;
  document.getElementById('ed-name').textContent = p;
  document.getElementById('ed-text').value = data.content;
  showPanel('editor-panel');
}

document.getElementById('ed-save').onclick = async () => {
  const content = document.getElementById('ed-text').value;
  await api('/api/write', { method: 'POST', body: { path: currentEditorPath, content } });
  alert('Saved!');
};

document.getElementById('ed-close').onclick = () => showPanel('fm-panel');

// --- Terminal ---
function connectSocket() {
  socket = io({ auth: { token: TOKEN } });

  socket.on('connect', () => console.log('socket connected'));
  socket.on('auth-failed', () => { alert('Auth failed'); logout(); });

  socket.on('terminal:data', ({ sessionId, data }) => {
    const t = terminals[sessionId];
    if (t) t.term.write(data);
  });

  socket.on('terminal:exit', ({ sessionId }) => {
    const t = terminals[sessionId];
    if (t) t.term.write('\r\n[process exited]\r\n');
  });
}

function newTerminal() {
  const name = prompt('Terminal name:', 'term' + (Object.keys(terminals).length + 1));
  if (!name) return;
  const sessionId = 'sess_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);

  // Create DOM terminal
  const container = document.getElementById('term-container');
  const wrapper = document.createElement('div');
  wrapper.style.cssText = 'width:100%;height:100%;display:none';
  wrapper.dataset.sid = sessionId;
  container.appendChild(wrapper);

  const term = new Terminal({ cursorBlink: true, fontSize: 14, theme: { background: '#000000' } });
  const fitAddon = new FitAddon.FitAddon();
  term.loadAddon(fitAddon);
  term.open(wrapper);

  socket.emit('terminal:create', { sessionId, name }, res => {
    if (!res.ok) { alert(res.error); return; }
    fitAddon.fit();
    term.focus();
    term.onData(data => socket.emit('terminal:input', { sessionId, data }));
    term.onResize(({ cols, rows }) => socket.emit('terminal:resize', { sessionId, cols, rows }));

    terminals[sessionId] = { term, fitAddon, name, wrapper };
    activeSession = sessionId;
    renderSessions();
    showTerminal(sessionId);
  });
}

function renderSessions() {
  const el = document.getElementById('sessions');
  el.innerHTML = '';
  for (const [sid, t] of Object.entries(terminals)) {
    const tab = document.createElement('div');
    tab.className = 'session-tab' + (sid === activeSession ? ' active' : '');
    tab.textContent = t.name;
    tab.onclick = () => { showTerminal(sid); };
    el.appendChild(tab);
  }
}

function showTerminal(sid) {
  activeSession = sid;
  showPanel('term-panel');
  for (const [id, t] of Object.entries(terminals)) {
    t.wrapper.style.display = (id === sid) ? 'block' : 'none';
  }
  setTimeout(() => {
    terminals[sid]?.fitAddon.fit();
    terminals[sid]?.term.focus();
  }, 50);
  renderSessions();
}

document.getElementById('btn-new-term').onclick = () => {
  showPanel('term-panel');
  newTerminal();
};

document.getElementById('btn-close-term').onclick = () => {
  if (!activeSession) return;
  if (!confirm('Close this terminal?')) return;
  socket.emit('terminal:kill', { sessionId: activeSession });
  terminals[activeSession].term.dispose();
  terminals[activeSession].wrapper.remove();
  delete terminals[activeSession];
  activeSession = Object.keys(terminals)[0] || null;
  if (activeSession) showTerminal(activeSession);
  else renderSessions();
};

window.addEventListener('resize', () => {
  if (activeSession && terminals[activeSession]) {
    terminals[activeSession].fitAddon.fit();
  }
});

// --- Auto login ---
if (TOKEN) startApp();