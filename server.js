const express = require('express');
const http = require('http');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { Server } = require('socket.io');
const crypto = require('crypto');
const store = require('./db');

const JWT_SECRET = process.env.JWT_SECRET || 'change-me-in-production-please';
const PORT = process.env.PORT || 4000;

const app = express();
app.use(cors());
app.use(express.json());

const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

// username -> Set of socket ids (можно быть онлайн с нескольких вкладок/устройств)
const onlineSockets = new Map();

function dmKey(a, b) {
  return [a, b].sort().join('|');
}

function auth(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Нет токена' });
  try {
    const payload = jwt.verify(token, JWT_SECRET);
    req.username = payload.username;
    next();
  } catch (e) {
    return res.status(401).json({ error: 'Токен недействителен' });
  }
}

function isOnline(username) {
  const data = store.get();
  const user = data.users[username];
  if (!user || user.invisible) return false;
  return onlineSockets.has(username) && onlineSockets.get(username).size > 0;
}

function publicUser(username) {
  return { username, online: isOnline(username) };
}

// ---------------- РЕГИСТРАЦИЯ / ВХОД ----------------

app.post('/api/register', async (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password) return res.status(400).json({ error: 'Укажите ник и пароль' });
  if (username.length < 3) return res.status(400).json({ error: 'Ник слишком короткий' });
  if (password.length < 4) return res.status(400).json({ error: 'Пароль слишком короткий' });

  const data = store.get();
  if (data.users[username]) return res.status(409).json({ error: 'Такой ник уже занят' });

  const passwordHash = await bcrypt.hash(password, 10);
  data.users[username] = { username, passwordHash, invisible: false };
  store.save();

  const token = jwt.sign({ username }, JWT_SECRET, { expiresIn: '30d' });
  res.json({ token, username });
});

app.post('/api/login', async (req, res) => {
  const { username, password } = req.body || {};
  const data = store.get();
  const user = data.users[username];
  if (!user) return res.status(401).json({ error: 'Неверный ник или пароль' });
  const ok = await bcrypt.compare(password, user.passwordHash);
  if (!ok) return res.status(401).json({ error: 'Неверный ник или пароль' });

  const token = jwt.sign({ username }, JWT_SECRET, { expiresIn: '30d' });
  res.json({ token, username });
});

app.get('/api/me', auth, (req, res) => {
  const data = store.get();
  const user = data.users[req.username];
  res.json({ username: user.username, invisible: user.invisible });
});

app.post('/api/settings/visibility', auth, (req, res) => {
  const { invisible } = req.body || {};
  const data = store.get();
  data.users[req.username].invisible = !!invisible;
  store.save();
  broadcastPresence(req.username);
  res.json({ ok: true, invisible: !!invisible });
});

// ---------------- ДРУЗЬЯ ----------------

app.post('/api/friends/request', auth, (req, res) => {
  const { to } = req.body || {};
  const data = store.get();
  if (!data.users[to]) return res.status(404).json({ error: 'Пользователь не найден' });
  if (to === req.username) return res.status(400).json({ error: 'Нельзя добавить самого себя' });

  const already = data.friendships.some(f => dmKey(f.a, f.b) === dmKey(req.username, to));
  if (already) return res.status(409).json({ error: 'Вы уже друзья' });

  const pending = data.friendRequests.find(r => r.from === req.username && r.to === to && r.status === 'pending');
  if (pending) return res.status(409).json({ error: 'Заявка уже отправлена' });

  const request = { id: crypto.randomUUID(), from: req.username, to, status: 'pending' };
  data.friendRequests.push(request);
  store.save();
  res.json(request);
});

app.get('/api/friends/requests', auth, (req, res) => {
  const data = store.get();
  const incoming = data.friendRequests.filter(r => r.to === req.username && r.status === 'pending');
  const outgoing = data.friendRequests.filter(r => r.from === req.username && r.status === 'pending');
  res.json({ incoming, outgoing });
});

app.post('/api/friends/respond', auth, (req, res) => {
  const { requestId, accept } = req.body || {};
  const data = store.get();
  const request = data.friendRequests.find(r => r.id === requestId && r.to === req.username);
  if (!request) return res.status(404).json({ error: 'Заявка не найдена' });

  request.status = accept ? 'accepted' : 'declined';
  if (accept) {
    data.friendships.push({ a: request.from, b: request.to });
  }
  store.save();
  res.json(request);
});

app.get('/api/friends', auth, (req, res) => {
  const data = store.get();
  const friends = data.friendships
    .filter(f => f.a === req.username || f.b === req.username)
    .map(f => (f.a === req.username ? f.b : f.a))
    .map(publicUser);
  res.json(friends);
});

// ---------------- ЛИЧНЫЕ СООБЩЕНИЯ ----------------

app.get('/api/dm/:withUser/messages', auth, (req, res) => {
  const data = store.get();
  const key = dmKey(req.username, req.params.withUser);
  res.json(data.dms[key] || []);
});

app.post('/api/dm/:withUser/messages', auth, (req, res) => {
  const { content } = req.body || {};
  if (!content || !content.trim()) return res.status(400).json({ error: 'Пустое сообщение' });
  const data = store.get();
  const key = dmKey(req.username, req.params.withUser);
  const msg = { id: crypto.randomUUID(), from: req.username, content, ts: Date.now() };
  if (!data.dms[key]) data.dms[key] = [];
  data.dms[key].push(msg);
  store.save();

  emitToUser(req.params.withUser, 'dm:new', { withUser: req.username, message: msg });
  emitToUser(req.username, 'dm:new', { withUser: req.params.withUser, message: msg });
  res.json(msg);
});

// ---------------- ГРУППЫ И КАНАЛЫ ----------------

app.post('/api/groups', auth, (req, res) => {
  const { name } = req.body || {};
  if (!name || !name.trim()) return res.status(400).json({ error: 'Укажите название группы' });
  const data = store.get();
  const id = crypto.randomUUID();

  const textNames = ['общий-чат', 'болталка', 'мемы'];
  const voiceNames = ['Общий голосовой', 'Игровая комната', 'Кинотеатр'];

  const channels = [
    ...textNames.map(n => ({ id: crypto.randomUUID(), name: n, type: 'text' })),
    ...voiceNames.map(n => ({ id: crypto.randomUUID(), name: n, type: 'voice' }))
  ];

  data.groups[id] = {
    id,
    name,
    ownerUsername: req.username,
    members: [req.username],
    channels
  };
  store.save();
  res.json(data.groups[id]);
});

app.get('/api/groups', auth, (req, res) => {
  const data = store.get();
  const groups = Object.values(data.groups).filter(g => g.members.includes(req.username));
  res.json(groups);
});

app.get('/api/groups/:id', auth, (req, res) => {
  const data = store.get();
  const group = data.groups[req.params.id];
  if (!group || !group.members.includes(req.username)) return res.status(404).json({ error: 'Группа не найдена' });
  res.json({ ...group, members: group.members.map(publicUser) });
});

app.post('/api/groups/:id/invite', auth, (req, res) => {
  const { username } = req.body || {};
  const data = store.get();
  const group = data.groups[req.params.id];
  if (!group || !group.members.includes(req.username)) return res.status(404).json({ error: 'Группа не найдена' });
  if (!data.users[username]) return res.status(404).json({ error: 'Пользователь не найден' });
  if (group.members.includes(username)) return res.status(409).json({ error: 'Уже участник' });

  group.members.push(username);
  store.save();
  emitToUser(username, 'group:invited', { group });
  res.json(group);
});

app.post('/api/groups/:id/channels', auth, (req, res) => {
  const { name, type } = req.body || {};
  const data = store.get();
  const group = data.groups[req.params.id];
  if (!group || !group.members.includes(req.username)) return res.status(404).json({ error: 'Группа не найдена' });
  const channel = { id: crypto.randomUUID(), name, type: type === 'voice' ? 'voice' : 'text' };
  group.channels.push(channel);
  store.save();
  res.json(channel);
});

app.get('/api/channels/:id/messages', auth, (req, res) => {
  const data = store.get();
  const group = Object.values(data.groups).find(g => g.channels.some(c => c.id === req.params.id));
  if (!group || !group.members.includes(req.username)) return res.status(404).json({ error: 'Канал не найден' });
  res.json(data.messages[req.params.id] || []);
});

app.post('/api/channels/:id/messages', auth, (req, res) => {
  const { content } = req.body || {};
  if (!content || !content.trim()) return res.status(400).json({ error: 'Пустое сообщение' });
  const data = store.get();
  const group = Object.values(data.groups).find(g => g.channels.some(c => c.id === req.params.id));
  if (!group || !group.members.includes(req.username)) return res.status(404).json({ error: 'Канал не найден' });

  const msg = { id: crypto.randomUUID(), from: req.username, content, ts: Date.now() };
  if (!data.messages[req.params.id]) data.messages[req.params.id] = [];
  data.messages[req.params.id].push(msg);
  store.save();

  group.members.forEach(m => emitToUser(m, 'channel:new', { channelId: req.params.id, message: msg }));
  res.json(msg);
});

// ---------------- SOCKET.IO: присутствие (онлайн/оффлайн) ----------------

// channelId -> Set(username) — кто сейчас в голосовом канале (не сохраняется в файл, только в памяти)
const voiceParticipants = new Map();

function voiceRoomList(channelId) {
  return Array.from(voiceParticipants.get(channelId) || []);
}

function findGroupByChannel(channelId) {
  const data = store.get();
  return Object.values(data.groups).find(g => g.channels.some(c => c.id === channelId));
}

function broadcastVoiceParticipants(channelId) {
  const group = findGroupByChannel(channelId);
  if (!group) return;
  const participants = voiceRoomList(channelId);
  group.members.forEach(m => emitToUser(m, 'voice:participants', { channelId, participants }));
}

function leaveAllVoiceRooms(username) {
  for (const [channelId, set] of voiceParticipants.entries()) {
    if (set.has(username)) {
      set.delete(username);
      broadcastVoiceParticipants(channelId);
    }
  }
}

function emitToUser(username, event, payload) {
  const sockets = onlineSockets.get(username);
  if (!sockets) return;
  sockets.forEach(id => io.to(id).emit(event, payload));
}

function relatedUsers(username) {
  const data = store.get();
  const friends = data.friendships
    .filter(f => f.a === username || f.b === username)
    .map(f => (f.a === username ? f.b : f.a));
  const groupMates = new Set();
  Object.values(data.groups).forEach(g => {
    if (g.members.includes(username)) g.members.forEach(m => groupMates.add(m));
  });
  return new Set([...friends, ...groupMates].filter(u => u !== username));
}

function broadcastPresence(username) {
  const online = isOnline(username);
  relatedUsers(username).forEach(u => emitToUser(u, 'presence', { username, online }));
}

io.use((socket, next) => {
  const token = socket.handshake.auth?.token;
  try {
    const payload = jwt.verify(token, JWT_SECRET);
    socket.username = payload.username;
    next();
  } catch (e) {
    next(new Error('Неавторизован'));
  }
});

io.on('connection', (socket) => {
  const username = socket.username;
  if (!onlineSockets.has(username)) onlineSockets.set(username, new Set());
  onlineSockets.get(username).add(socket.id);
  broadcastPresence(username);

  socket.on('typing', (payload) => {
    // payload: { withUser } для ЛС, или { channelId } для канала группы
    if (payload?.withUser) {
      emitToUser(payload.withUser, 'typing', { from: username, withUser: username });
    } else if (payload?.channelId) {
      const data = store.get();
      const group = Object.values(data.groups).find(g => g.channels.some(c => c.id === payload.channelId));
      if (group && group.members.includes(username)) {
        group.members
          .filter(m => m !== username)
          .forEach(m => emitToUser(m, 'typing', { from: username, channelId: payload.channelId }));
      }
    }
  });

  socket.on('voice:join', ({ channelId }) => {
    const group = findGroupByChannel(channelId);
    if (!group || !group.members.includes(username)) return;
    if (!voiceParticipants.has(channelId)) voiceParticipants.set(channelId, new Set());
    voiceParticipants.get(channelId).add(username);
    broadcastVoiceParticipants(channelId);
  });

  socket.on('voice:leave', ({ channelId }) => {
    const set = voiceParticipants.get(channelId);
    if (set) {
      set.delete(username);
      broadcastVoiceParticipants(channelId);
    }
  });

  socket.on('voice:signal', ({ channelId, to, data }) => {
    const set = voiceParticipants.get(channelId);
    if (!set || !set.has(username) || !set.has(to)) return; // оба должны реально быть в комнате
    emitToUser(to, 'voice:signal', { channelId, from: username, data });
  });

  socket.on('disconnect', () => {
    const set = onlineSockets.get(username);
    if (set) {
      set.delete(socket.id);
      if (set.size === 0) {
        onlineSockets.delete(username);
        leaveAllVoiceRooms(username);
      }
    }
    broadcastPresence(username);
  });
});

app.get('/', (req, res) => res.send('ddsbykazi backend работает'));

server.listen(PORT, () => {
  console.log(`Сервер ddsbykazi запущен на порту ${PORT}`);
});
