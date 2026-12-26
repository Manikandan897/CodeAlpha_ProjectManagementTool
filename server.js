const express = require('express');
const http = require('http');
const path = require('path');
const { Server } = require('socket.io');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { randomUUID } = require('crypto');
const db = require('./db');

const JWT_SECRET = process.env.JWT_SECRET || 'dev-only-secret-change-me';
const PORT = process.env.PORT || 3000;
const STATUSES = ['todo', 'in_progress', 'done'];

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// ---------- helpers ----------
const sign = (u) => jwt.sign({ id: u.id }, JWT_SECRET, { expiresIn: '7d' });
const pub = (u) => ({ id: u.id, name: u.name, email: u.email });
const isMember = (project, userId) => project.members.includes(userId);
const userName = (id) => (db.data.users.find((u) => u.id === id) || {}).name || 'Unknown';

function auth(req, res, next) {
  const token = (req.headers.authorization || '').replace('Bearer ', '');
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    res.status(401).json({ error: 'Please log in again' });
  }
}

function loadProject(req, res, next) {
  const project = db.data.projects.find((p) => p.id === req.params.id);
  if (!project || !isMember(project, req.user.id)) {
    return res.status(404).json({ error: 'Project not found' });
  }
  req.project = project;
  next();
}

function loadTask(req, res, next) {
  const task = db.data.tasks.find((t) => t.id === req.params.id);
  const project = task && db.data.projects.find((p) => p.id === task.projectId);
  if (!task || !project || !isMember(project, req.user.id)) {
    return res.status(404).json({ error: 'Task not found' });
  }
  req.task = task;
  req.project = project;
  next();
}

function notify(userId, message, projectId) {
  const n = { id: randomUUID(), userId, message, projectId, read: false, createdAt: Date.now() };
  db.data.notifications.push(n);
  db.save();
  io.to('user:' + userId).emit('notification', n);
}

// ---------- auth ----------
app.post('/api/auth/register', async (req, res) => {
  const { name, email, password } = req.body || {};
  if (!name || !email || !password || password.length < 6) {
    return res.status(400).json({ error: 'Name, email and a password of 6+ characters are required' });
  }
  const normalised = email.toLowerCase().trim();
  if (db.data.users.some((u) => u.email === normalised)) {
    return res.status(409).json({ error: 'That email is already registered' });
  }
  const user = {
    id: randomUUID(),
    name: name.trim(),
    email: normalised,
    passwordHash: await bcrypt.hash(password, 10),
  };
  db.data.users.push(user);
  db.save();
  res.status(201).json({ token: sign(user), user: pub(user) });
});

app.post('/api/auth/login', async (req, res) => {
  const { email, password } = req.body || {};
  const user = db.data.users.find((u) => u.email === (email || '').toLowerCase().trim());
  if (!user || !(await bcrypt.compare(password || '', user.passwordHash))) {
    return res.status(401).json({ error: 'Incorrect email or password' });
  }
  res.json({ token: sign(user), user: pub(user) });
});

app.get('/api/auth/me', auth, (req, res) => {
  const user = db.data.users.find((u) => u.id === req.user.id);
  if (!user) return res.status(404).json({ error: 'Account not found' });
  res.json({ user: pub(user) });
});

// ---------- projects ----------
app.get('/api/projects', auth, (req, res) => {
  const list = db.data.projects
    .filter((p) => isMember(p, req.user.id))
    .map((p) => ({
      id: p.id,
      name: p.name,
      description: p.description,
      memberCount: p.members.length,
      taskCount: db.data.tasks.filter((t) => t.projectId === p.id).length,
    }));
  res.json(list);
});

app.post('/api/projects', auth, (req, res) => {
  const { name, description } = req.body || {};
  if (!name || !name.trim()) return res.status(400).json({ error: 'Project name is required' });
  const project = {
    id: randomUUID(),
    name: name.trim(),
    description: (description || '').trim(),
    ownerId: req.user.id,
    members: [req.user.id],
    createdAt: Date.now(),
  };
  db.data.projects.push(project);
  db.save();
  res.status(201).json(project);
});

app.get('/api/projects/:id', auth, loadProject, (req, res) => {
  const p = req.project;
  res.json({
    id: p.id,
    name: p.name,
    description: p.description,
    ownerId: p.ownerId,
    members: p.members.map((id) => db.data.users.find((u) => u.id === id)).filter(Boolean).map(pub),
    tasks: db.data.tasks.filter((t) => t.projectId === p.id),
  });
});

app.post('/api/projects/:id/members', auth, loadProject, (req, res) => {
  const email = (req.body?.email || '').toLowerCase().trim();
  const user = db.data.users.find((u) => u.email === email);
  if (!user) return res.status(404).json({ error: 'No user is registered with that email' });
  if (!isMember(req.project, user.id)) {
    req.project.members.push(user.id);
    db.save();
    notify(user.id, `You were added to "${req.project.name}"`, req.project.id);
    io.to('project:' + req.project.id).emit('project:updated', req.project.id);
  }
  res.json({ ok: true });
});

// ---------- tasks ----------
app.post('/api/projects/:id/tasks', auth, loadProject, (req, res) => {
  const { title, description, assigneeId, status, dueDate } = req.body || {};
  if (!title || !title.trim()) return res.status(400).json({ error: 'Task title is required' });
  if (assigneeId && !isMember(req.project, assigneeId)) {
    return res.status(400).json({ error: 'Assignee must be a project member' });
  }
  const task = {
    id: randomUUID(),
    projectId: req.project.id,
    title: title.trim(),
    description: (description || '').trim(),
    assigneeId: assigneeId || null,
    status: STATUSES.includes(status) ? status : 'todo',
    dueDate: dueDate || null,
    createdBy: req.user.id,
    createdAt: Date.now(),
  };
  db.data.tasks.push(task);
  db.save();
  if (task.assigneeId && task.assigneeId !== req.user.id) {
    notify(task.assigneeId, `You were assigned "${task.title}"`, req.project.id);
  }
  io.to('project:' + req.project.id).emit('task:changed', task);
  res.status(201).json(task);
});

app.patch('/api/tasks/:id', auth, loadTask, (req, res) => {
  const task = req.task;
  const body = req.body || {};
  if (body.assigneeId && !isMember(req.project, body.assigneeId)) {
    return res.status(400).json({ error: 'Assignee must be a project member' });
  }
  if (body.status !== undefined && !STATUSES.includes(body.status)) {
    return res.status(400).json({ error: 'Invalid status' });
  }
  const previousAssignee = task.assigneeId;
  for (const key of ['title', 'description', 'status', 'assigneeId', 'dueDate']) {
    if (body[key] !== undefined) task[key] = body[key];
  }
  db.save();
  if (task.assigneeId && task.assigneeId !== previousAssignee && task.assigneeId !== req.user.id) {
    notify(task.assigneeId, `You were assigned "${task.title}"`, req.project.id);
  }
  io.to('project:' + req.project.id).emit('task:changed', task);
  res.json(task);
});

app.delete('/api/tasks/:id', auth, loadTask, (req, res) => {
  const id = req.task.id;
  db.data.tasks = db.data.tasks.filter((t) => t.id !== id);
  db.data.comments = db.data.comments.filter((c) => c.taskId !== id);
  db.save();
  io.to('project:' + req.project.id).emit('task:deleted', { id, projectId: req.project.id });
  res.json({ ok: true });
});

// ---------- comments ----------
app.get('/api/tasks/:id/comments', auth, loadTask, (req, res) => {
  res.json(
    db.data.comments
      .filter((c) => c.taskId === req.task.id)
      .map((c) => ({ ...c, author: userName(c.userId) }))
  );
});

app.post('/api/tasks/:id/comments', auth, loadTask, (req, res) => {
  const text = (req.body?.text || '').trim();
  if (!text) return res.status(400).json({ error: 'Comment cannot be empty' });
  const comment = { id: randomUUID(), taskId: req.task.id, userId: req.user.id, text, createdAt: Date.now() };
  db.data.comments.push(comment);
  db.save();
  const payload = { ...comment, author: userName(req.user.id) };
  io.to('project:' + req.project.id).emit('comment:added', payload);

  const recipients = new Set([req.task.assigneeId, req.task.createdBy].filter(Boolean));
  recipients.delete(req.user.id);
  recipients.forEach((uid) =>
    notify(uid, `${payload.author} commented on "${req.task.title}"`, req.project.id)
  );
  res.status(201).json(payload);
});

// ---------- notifications ----------
app.get('/api/notifications', auth, (req, res) => {
  res.json(
    db.data.notifications
      .filter((n) => n.userId === req.user.id)
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, 50)
  );
});

app.post('/api/notifications/read', auth, (req, res) => {
  db.data.notifications.forEach((n) => {
    if (n.userId === req.user.id) n.read = true;
  });
  db.save();
  res.json({ ok: true });
});

// ---------- real-time (Socket.io) ----------
io.on('connection', (socket) => {
  let userId = null;
  try {
    userId = jwt.verify(socket.handshake.auth?.token || '', JWT_SECRET).id;
    socket.join('user:' + userId);
  } catch {
    socket.disconnect();
    return;
  }

  socket.on('project:join', (projectId) => {
    const project = db.data.projects.find((p) => p.id === projectId);
    if (project && isMember(project, userId)) socket.join('project:' + projectId);
  });
  socket.on('project:leave', (projectId) => socket.leave('project:' + projectId));
});

if (require.main === module) {
  server.listen(PORT, () => console.log(`TaskBoard running at http://localhost:${PORT}`));
}

module.exports = { app, server };
