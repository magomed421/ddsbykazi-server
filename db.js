const fs = require('fs');
const path = require('path');

const DB_PATH = path.join(__dirname, 'data.json');

function defaultData() {
  return {
    users: {},          // username -> { username, passwordHash, invisible }
    friendRequests: [],  // { id, from, to, status: 'pending'|'accepted'|'declined' }
    friendships: [],     // { a, b }
    groups: {},          // id -> { id, name, ownerUsername, members: [username], channels: [{id, name}] }
    messages: {},        // channelId -> [{id, from, content, ts}]
    dms: {}              // "userA|userB" (sorted) -> [{id, from, content, ts}]
  };
}

let data;

function load() {
  if (fs.existsSync(DB_PATH)) {
    try {
      data = JSON.parse(fs.readFileSync(DB_PATH, 'utf-8'));
      return;
    } catch (e) {
      console.error('Файл данных повреждён, создаю новый:', e);
    }
  }
  data = defaultData();
  save();
}

function save() {
  fs.writeFileSync(DB_PATH, JSON.stringify(data, null, 2), 'utf-8');
}

load();

module.exports = {
  get: () => data,
  save
};
