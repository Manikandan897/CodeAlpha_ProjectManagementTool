// Simple JSON-file data store. Data is saved to data/db.json after every change.
const fs = require('fs');
const path = require('path');

const FILE = path.join(__dirname, 'data', 'db.json');
const empty = { users: [], projects: [], tasks: [], comments: [], notifications: [] };

fs.mkdirSync(path.dirname(FILE), { recursive: true });
const data = fs.existsSync(FILE)
  ? JSON.parse(fs.readFileSync(FILE, 'utf8'))
  : JSON.parse(JSON.stringify(empty));
for (const key of Object.keys(empty)) data[key] = data[key] || [];

function save() {
  fs.writeFileSync(FILE, JSON.stringify(data, null, 2));
}

module.exports = { data, save };
