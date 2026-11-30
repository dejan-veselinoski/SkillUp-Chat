const express = require('express');
const bcrypt  = require('bcryptjs');
const jwt     = require('jsonwebtoken');
const multer  = require('multer');
const path    = require('path');
const fs      = require('fs');
const db      = require('../db');
const auth    = require('../middleware/auth');

const PRESET_AVATARS = [
  'cat.png','dog.png','eagle.png','giraffe.png','gorilla.png','lion.png',
  'meerkat.png','panda.png','penguin.png','polar-bear.png','puppy.png',
  'rabbit.png','sea-lion.png','shark.png','sloth.png','snake.png','swan.png','weasel.png'
];

const router     = express.Router();
const JWT_SECRET = process.env.JWT_SECRET || 'dev-secret-change-in-production';

const uploadsDir = path.join(__dirname, '..', 'uploads');
if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });

const avatarUpload = multer({
  storage: multer.diskStorage({
    destination: uploadsDir,
    filename: (req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase();
      cb(null, `avatar-${req.user.id}-${Date.now()}${ext}`);
    }
  }),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (!file.mimetype.startsWith('image/')) return cb(new Error('Only image files are allowed'));
    cb(null, true);
  }
});

function makeToken(user) {
  return jwt.sign(
    { id: user.id, full_name: user.full_name, is_admin: user.is_admin || 0 },
    JWT_SECRET,
    { expiresIn: '30d' }
  );
}

function userPublic(u) {
  return { id: u.id, full_name: u.full_name, avatar_url: u.avatar_url || null, is_admin: u.is_admin || 0 };
}

// POST /auth/register
router.post('/register', async (req, res) => {
  const { full_name, password } = req.body;

  if (!full_name || !password) {
    return res.status(400).json({ error: 'full_name and password are required' });
  }

  if (db.get('SELECT id FROM users WHERE LOWER(full_name) = LOWER(?)', [full_name.trim()])) {
    return res.status(409).json({ error: 'A user with this name already exists' });
  }

  const hashed = await bcrypt.hash(password, 10);
  const { lastInsertRowid } = db.run(
    'INSERT INTO users (full_name, password) VALUES (?, ?)',
    [full_name.trim(), hashed]
  );

  // Auto-assign a random preset avatar
  const randomAvatar = PRESET_AVATARS[Math.floor(Math.random() * PRESET_AVATARS.length)];
  db.run('UPDATE users SET avatar_url = ? WHERE id = ?', [`/avatars/${randomAvatar}`, lastInsertRowid]);

  const user = db.get('SELECT id, full_name, avatar_url, is_admin FROM users WHERE id = ?', [lastInsertRowid]);

  // Auto-join the default SkillUp group
  const defaultConv = db.get('SELECT id FROM conversations WHERE is_default = 1');
  if (defaultConv) {
    try { db.run('INSERT OR IGNORE INTO conversation_members (conversation_id, user_id) VALUES (?, ?)', [defaultConv.id, lastInsertRowid]); } catch (_) {}
  }

  res.status(201).json({ token: makeToken(user), user: userPublic(user) });
});

// POST /auth/login
router.post('/login', async (req, res) => {
  const { full_name, password } = req.body;

  if (!full_name || !password) {
    return res.status(400).json({ error: 'full_name and password are required' });
  }

  const user = db.get('SELECT * FROM users WHERE LOWER(full_name) = LOWER(?)', [full_name.trim()]);
  if (!user) return res.status(404).json({ error: 'User not found' });

  if (!(await bcrypt.compare(password, user.password))) {
    return res.status(401).json({ error: 'Incorrect password' });
  }

  res.json({ token: makeToken(user), user: userPublic(user) });
});

// GET /auth/me — get current user profile
router.get('/me', auth, (req, res) => {
  const user = db.get(
    'SELECT id, full_name, avatar_url, created_at, is_admin FROM users WHERE id = ?',
    [req.user.id]
  );
  if (!user) return res.status(404).json({ error: 'User not found' });
  res.json({ user: { ...userPublic(user), created_at: user.created_at } });
});

// PUT /auth/me — update full name
router.put('/me', auth, (req, res) => {
  const { full_name } = req.body;
  if (!full_name || !full_name.trim()) {
    return res.status(400).json({ error: 'full_name is required' });
  }

  const existing = db.get(
    'SELECT id FROM users WHERE LOWER(full_name) = LOWER(?) AND id != ?',
    [full_name.trim(), req.user.id]
  );
  if (existing) {
    return res.status(409).json({ error: 'A user with this name already exists' });
  }

  db.run('UPDATE users SET full_name = ? WHERE id = ?', [full_name.trim(), req.user.id]);

  const user = db.get('SELECT id, full_name, avatar_url, is_admin FROM users WHERE id = ?', [req.user.id]);
  res.json({ token: makeToken(user), user: userPublic(user) });
});

// PUT /auth/me/password — change password
router.put('/me/password', auth, async (req, res) => {
  const { current_password, new_password } = req.body;
  if (!current_password || !new_password) {
    return res.status(400).json({ error: 'current_password and new_password are required' });
  }

  const user = db.get('SELECT * FROM users WHERE id = ?', [req.user.id]);
  if (!user) return res.status(404).json({ error: 'User not found' });

  if (!(await bcrypt.compare(current_password, user.password))) {
    return res.status(401).json({ error: 'Current password is incorrect' });
  }

  const hashed = await bcrypt.hash(new_password, 10);
  db.run('UPDATE users SET password = ? WHERE id = ?', [hashed, req.user.id]);

  res.json({ message: 'Password updated successfully' });
});

// POST /auth/me/avatar/preset — set a preset avatar
router.post('/me/avatar/preset', auth, (req, res) => {
  const { filename } = req.body;
  if (!filename || !PRESET_AVATARS.includes(filename)) {
    return res.status(400).json({ error: 'Invalid avatar filename' });
  }
  const avatarUrl = `/avatars/${filename}`;
  db.run('UPDATE users SET avatar_url = ? WHERE id = ?', [avatarUrl, req.user.id]);
  const user = db.get('SELECT id, full_name, avatar_url, is_admin FROM users WHERE id = ?', [req.user.id]);
  res.json({ user: userPublic(user), avatar_url: avatarUrl });
});

// POST /auth/me/avatar — upload avatar image
router.post('/me/avatar', auth, avatarUpload.single('avatar'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'avatar image is required' });

  const avatarUrl = `/uploads/${req.file.filename}`;
  db.run('UPDATE users SET avatar_url = ? WHERE id = ?', [avatarUrl, req.user.id]);

  const user = db.get('SELECT id, full_name, avatar_url, is_admin FROM users WHERE id = ?', [req.user.id]);
  res.json({ user: userPublic(user) });
});

// GET /auth/users/:id — get a single user's public profile
router.get('/users/:id', auth, (req, res) => {
  const user = db.get(
    'SELECT id, full_name, avatar_url, created_at, is_admin FROM users WHERE id = ?',
    [parseInt(req.params.id, 10)]
  );
  if (!user) return res.status(404).json({ error: 'User not found' });
  res.json({ user: { ...userPublic(user), created_at: user.created_at } });
});

// GET /auth/users — list all registered users
router.get('/users', auth, (req, res) => {
  const users = db.all(
    'SELECT id, full_name, avatar_url, created_at, is_admin FROM users ORDER BY created_at ASC'
  );
  res.json({ users: users.map(u => ({ ...userPublic(u), created_at: u.created_at })) });
});

// DELETE /auth/users/:id — admin: remove a user
router.delete('/users/:id', auth, (req, res) => {
  const caller = db.get('SELECT is_admin FROM users WHERE id = ?', [req.user.id]);
  if (!caller || !caller.is_admin) return res.status(403).json({ error: 'Admin access required' });
  const targetId = parseInt(req.params.id, 10);
  if (targetId === req.user.id) return res.status(400).json({ error: 'Cannot delete your own account' });
  const user = db.get('SELECT id FROM users WHERE id = ?', [targetId]);
  if (!user) return res.status(404).json({ error: 'User not found' });

  // Remove all related rows in dependency order before deleting the user
  db.run('DELETE FROM reactions WHERE user_id = ?', [targetId]);
  db.run('DELETE FROM reactions WHERE message_id IN (SELECT id FROM messages WHERE user_id = ?)', [targetId]);
  db.run('DELETE FROM messages WHERE user_id = ?', [targetId]);
  db.run('DELETE FROM documents WHERE user_id = ?', [targetId]);
  db.run('DELETE FROM conversation_reactions WHERE user_id = ?', [targetId]);
  db.run('DELETE FROM conversation_reactions WHERE message_id IN (SELECT id FROM conversation_messages WHERE user_id = ?)', [targetId]);
  db.run('DELETE FROM conversation_messages WHERE user_id = ?', [targetId]);
  db.run('DELETE FROM conversation_read_state WHERE user_id = ?', [targetId]);
  db.run('DELETE FROM conversation_members WHERE user_id = ?', [targetId]);
  db.run('UPDATE conversations SET created_by = NULL WHERE created_by = ?', [targetId]);
  db.run('DELETE FROM users WHERE id = ?', [targetId]);

  res.json({ message: 'User deleted' });
});

// PUT /auth/users/:id/password — admin: set a user's password
router.put('/users/:id/password', auth, async (req, res) => {
  const caller = db.get('SELECT is_admin FROM users WHERE id = ?', [req.user.id]);
  if (!caller || !caller.is_admin) return res.status(403).json({ error: 'Admin access required' });
  const { new_password } = req.body;
  if (!new_password) return res.status(400).json({ error: 'new_password is required' });
  const targetId = parseInt(req.params.id, 10);
  const user = db.get('SELECT id FROM users WHERE id = ?', [targetId]);
  if (!user) return res.status(404).json({ error: 'User not found' });
  const hashed = await bcrypt.hash(new_password, 10);
  db.run('UPDATE users SET password = ? WHERE id = ?', [hashed, targetId]);
  res.json({ message: 'Password updated' });
});

module.exports = router;
