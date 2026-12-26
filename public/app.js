const $ = (s) => document.querySelector(s);
const STATUS_LABELS = { todo: 'To Do', in_progress: 'In Progress', done: 'Done' };

let token = localStorage.getItem('token');
let me = null;
let socket = null;
let currentProject = null;
let openTaskId = null;
let authMode = 'login';

// ---------- helpers ----------
async function api(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Something went wrong. Try again.');
  return data;
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function toast(message) {
  const t = $('#toast');
  t.textContent = message;
  t.classList.add('show');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.remove('show'), 2500);
}

function showView(id) {
  document.querySelectorAll('.view').forEach((v) => v.classList.add('hidden'));
  $('#' + id).classList.remove('hidden');
}

const memberName = (id) => {
  const m = currentProject?.members.find((x) => x.id === id);
  return m ? m.name : 'Unassigned';
};

// ---------- auth ----------
$('#toggle-auth').onclick = () => {
  authMode = authMode === 'login' ? 'register' : 'login';
  const isLogin = authMode === 'login';
  $('#auth-title').textContent = isLogin ? 'Log in' : 'Create account';
  $('#name-field').classList.toggle('hidden', isLogin);
  $('#auth-submit').textContent = isLogin ? 'Log in' : 'Register';
  $('#toggle-auth').textContent = isLogin ? 'Need an account? Register' : 'Have an account? Log in';
  $('#auth-error').textContent = '';
};

$('#auth-form').onsubmit = async (e) => {
  e.preventDefault();
  const body = Object.fromEntries(new FormData(e.target));
  try {
    const r = await api('POST', authMode === 'login' ? '/api/auth/login' : '/api/auth/register', body);
    token = r.token;
    localStorage.setItem('token', token);
    await start();
  } catch (err) {
    $('#auth-error').textContent = err.message;
  }
};

function logout() {
  localStorage.removeItem('token');
  location.reload();
}
$('#logout').onclick = logout;
$('#logout2').onclick = logout;

async function start() {
  if (!token) return showView('auth-view');
  try {
    me = (await api('GET', '/api/auth/me')).user;
  } catch {
    localStorage.removeItem('token');
    token = null;
    return showView('auth-view');
  }
  $('#me-name').textContent = me.name;
  showView('app-view');
  connectSocket();
  loadProjects();
  loadNotifications();
}

// ---------- real-time ----------
function connectSocket() {
  if (socket) return;
  socket = io({ auth: { token } });
  socket.on('connect', () => {
    if (currentProject) socket.emit('project:join', currentProject.id);
  });
  socket.on('task:changed', (t) => {
    if (currentProject && t.projectId === currentProject.id) refreshBoard();
  });
  socket.on('task:deleted', (d) => {
    if (currentProject && d.projectId === currentProject.id) refreshBoard();
  });
  socket.on('comment:added', (c) => {
    if (openTaskId === c.taskId) loadComments();
  });
  socket.on('project:updated', (id) => {
    if (currentProject && currentProject.id === id) refreshBoard();
  });
  socket.on('notification', (n) => {
    toast(n.message);
    loadNotifications();
  });
}

// ---------- projects ----------
async function loadProjects() {
  const list = await api('GET', '/api/projects');
  $('#project-list').innerHTML = list.length
    ? list.map((p) => `
        <div class="card project-card" data-id="${p.id}">
          <h3>${esc(p.name)}</h3>
          <p>${esc(p.description) || '<span class="muted">No description</span>'}</p>
          <small class="muted">${p.taskCount} tasks · ${p.memberCount} members</small>
        </div>`).join('')
    : '<p class="muted">No projects yet. Create your first one above.</p>';
  document.querySelectorAll('.project-card').forEach((c) => {
    c.onclick = () => openProject(c.dataset.id);
  });
}

$('#new-project-form').onsubmit = async (e) => {
  e.preventDefault();
  const body = Object.fromEntries(new FormData(e.target));
  try {
    await api('POST', '/api/projects', body);
    e.target.reset();
    toast('Project created');
    loadProjects();
  } catch (err) {
    toast(err.message);
  }
};

async function openProject(id) {
  currentProject = await api('GET', '/api/projects/' + id);
  socket?.emit('project:join', id);
  showView('project-view');
  renderBoard();
}

$('#back').onclick = () => {
  if (currentProject) socket?.emit('project:leave', currentProject.id);
  currentProject = null;
  showView('app-view');
  loadProjects();
};

$('#add-member-form').onsubmit = async (e) => {
  e.preventDefault();
  try {
    await api('POST', `/api/projects/${currentProject.id}/members`, { email: e.target.email.value });
    e.target.reset();
    toast('Member added');
    renderBoard();
  } catch (err) {
    toast(err.message);
  }
};

// ---------- board ----------
async function renderBoard() {
  currentProject = await api('GET', '/api/projects/' + currentProject.id);
  $('#project-title').textContent = currentProject.name;
  $('#project-desc').textContent = currentProject.description || '';
  $('#members').innerHTML = currentProject.members
    .map((m) => `<span class="chip">${esc(m.name)}</span>`).join('');

  $('#board').innerHTML = Object.entries(STATUS_LABELS).map(([key, label]) => {
    const tasks = currentProject.tasks.filter((t) => t.status === key);
    return `
      <div class="column" data-status="${key}">
        <h4>${label} <span class="muted">${tasks.length}</span></h4>
        ${tasks.map(taskCard).join('')}
        <button class="add-task" data-status="${key}">+ Add task</button>
      </div>`;
  }).join('');

  document.querySelectorAll('.task-card').forEach((c) => {
    c.onclick = () => openTask(c.dataset.id);
  });
  document.querySelectorAll('.add-task').forEach((b) => {
    b.onclick = () => addTask(b.dataset.status);
  });
  bindDragAndDrop();
}

function taskCard(t) {
  return `
    <div class="card task-card" draggable="true" data-id="${t.id}">
      <strong>${esc(t.title)}</strong>
      <div class="meta">
        <span>${esc(memberName(t.assigneeId))}</span>
        ${t.dueDate ? `<span>Due ${esc(t.dueDate)}</span>` : ''}
      </div>
    </div>`;
}

async function refreshBoard() {
  if (!currentProject) return;
  const open = openTaskId;
  renderBoard();
  if (open) loadComments();
}

async function addTask(status) {
  const title = prompt('Task title');
  if (!title || !title.trim()) return;
  try {
    await api('POST', `/api/projects/${currentProject.id}/tasks`, { title, status });
    refreshBoard();
  } catch (err) {
    toast(err.message);
  }
}

function bindDragAndDrop() {
  document.querySelectorAll('.task-card').forEach((card) => {
    card.addEventListener('dragstart', (e) => {
      e.dataTransfer.setData('text/plain', card.dataset.id);
      card.classList.add('dragging');
    });
    card.addEventListener('dragend', () => card.classList.remove('dragging'));
  });
  document.querySelectorAll('.column').forEach((col) => {
    col.addEventListener('dragover', (e) => { e.preventDefault(); col.classList.add('over'); });
    col.addEventListener('dragleave', () => col.classList.remove('over'));
    col.addEventListener('drop', async (e) => {
      e.preventDefault();
      col.classList.remove('over');
      const id = e.dataTransfer.getData('text/plain');
      try {
        await api('PATCH', `/api/tasks/${id}`, { status: col.dataset.status });
        refreshBoard();
      } catch (err) {
        toast(err.message);
      }
    });
  });
}

// ---------- task detail ----------
function openTask(id) {
  openTaskId = id;
  const t = currentProject.tasks.find((x) => x.id === id);
  $('#task-title').value = t.title;
  $('#task-desc').value = t.description || '';
  $('#task-status').value = t.status;
  $('#task-due').value = t.dueDate || '';
  $('#task-assignee').innerHTML = '<option value="">Unassigned</option>' +
    currentProject.members.map((m) =>
      `<option value="${m.id}" ${m.id === t.assigneeId ? 'selected' : ''}>${esc(m.name)}</option>`
    ).join('');
  $('#task-modal').classList.remove('hidden');
  loadComments();
}

function closeTask() {
  $('#task-modal').classList.add('hidden');
  openTaskId = null;
}
$('#close-task').onclick = closeTask;

$('#task-form').onsubmit = async (e) => {
  e.preventDefault();
  const f = Object.fromEntries(new FormData(e.target));
  try {
    await api('PATCH', `/api/tasks/${openTaskId}`, {
      title: f.title,
      description: f.description,
      status: f.status,
      assigneeId: f.assigneeId || null,
      dueDate: f.dueDate || null,
    });
    toast('Task saved');
    closeTask();
    refreshBoard();
  } catch (err) {
    toast(err.message);
  }
};

$('#delete-task').onclick = async () => {
  if (!confirm('Delete this task and its comments?')) return;
  try {
    await api('DELETE', `/api/tasks/${openTaskId}`);
    closeTask();
    refreshBoard();
  } catch (err) {
    toast(err.message);
  }
};

async function loadComments() {
  if (!openTaskId) return;
  const list = await api('GET', `/api/tasks/${openTaskId}/comments`);
  $('#comments').innerHTML = list.length
    ? list.map((c) => `
        <div class="comment">
          <strong>${esc(c.author)}</strong>
          <small class="muted">${new Date(c.createdAt).toLocaleString()}</small>
          <p>${esc(c.text)}</p>
        </div>`).join('')
    : '<p class="muted">No comments yet.</p>';
}

$('#comment-form').onsubmit = async (e) => {
  e.preventDefault();
  const text = e.target.text.value.trim();
  if (!text) return;
  try {
    await api('POST', `/api/tasks/${openTaskId}/comments`, { text });
    e.target.reset();
    loadComments();
  } catch (err) {
    toast(err.message);
  }
};

// ---------- notifications ----------
async function loadNotifications() {
  const list = await api('GET', '/api/notifications');
  const unread = list.filter((n) => !n.read).length;
  ['#notif-count', '#notif-count2'].forEach((sel) => {
    const el = $(sel);
    el.textContent = unread;
    el.classList.toggle('hidden', !unread);
  });
  $('#notif-list').innerHTML = list.length
    ? list.map((n) => `
        <div class="notif ${n.read ? '' : 'unread'}">
          ${esc(n.message)}
          <small class="muted">${new Date(n.createdAt).toLocaleString()}</small>
        </div>`).join('')
    : '<p class="muted">No notifications yet.</p>';
}

async function toggleNotifications() {
  const panel = $('#notif-panel');
  panel.classList.toggle('hidden');
  if (!panel.classList.contains('hidden')) {
    await api('POST', '/api/notifications/read');
    loadNotifications();
  }
}
$('#notif-btn').onclick = toggleNotifications;
$('#notif-btn2').onclick = toggleNotifications;

start();
