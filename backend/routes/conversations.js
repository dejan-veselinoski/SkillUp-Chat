const express = require('express');
const multer  = require('multer');
const path    = require('path');
const fs      = require('fs');
const auth    = require('../middleware/auth');
const db      = require('../db');

const router = express.Router();

const uploadsDir = path.join(__dirname, '..', 'uploads');
if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });

// Image upload (avatars, photo messages)
const imgUpload = multer({
  storage: multer.diskStorage({
    destination: uploadsDir,
    filename: (req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase();
      cb(null, `conv-${Date.now()}-${Math.random().toString(36).slice(2, 8)}${ext}`);
    }
  }),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (!file.mimetype.startsWith('image/')) return cb(new Error('Only image files are allowed'));
    cb(null, true);
  }
});

// General file upload (any type, up to 25 MB)
const fileUpload = multer({
  storage: multer.diskStorage({
    destination: uploadsDir,
    filename: (req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase();
      cb(null, `conv-${Date.now()}-${Math.random().toString(36).slice(2, 8)}${ext}`);
    }
  }),
  limits: { fileSize: 25 * 1024 * 1024 },
});

// ─── Helpers ──────────────────────────────────────────────────────────────────

function isMember(convId, userId) {
  return !!db.get(
    'SELECT id FROM conversation_members WHERE conversation_id = ? AND user_id = ?',
    [convId, userId]
  );
}

function isAdmin(userId) {
  const u = db.get('SELECT is_admin FROM users WHERE id = ?', [userId]);
  return !!(u && u.is_admin);
}

function getMembers(convId) {
  return db.all(
    `SELECT u.id, u.full_name, u.avatar_url FROM users u
     JOIN conversation_members cm ON cm.user_id = u.id
     WHERE cm.conversation_id = ?
     ORDER BY u.full_name ASC`,
    [convId]
  );
}

function getLastMessage(convId) {
  return db.get(
    `SELECT cm.id, cm.content, cm.type, cm.created_at, u.full_name
     FROM conversation_messages cm
     JOIN users u ON cm.user_id = u.id
     WHERE cm.conversation_id = ?
     ORDER BY cm.created_at DESC LIMIT 1`,
    [convId]
  ) || null;
}

function getUnreadCount(convId, userId) {
  const state = db.get(
    'SELECT last_read_message_id FROM conversation_read_state WHERE user_id = ? AND conversation_id = ?',
    [userId, convId]
  );
  // No entry means user was recently added — count messages from others
  const lastReadId = state ? (state.last_read_message_id || 0) : 0;
  const row = db.get(
    'SELECT COUNT(*) AS cnt FROM conversation_messages WHERE conversation_id = ? AND user_id != ? AND id > ?',
    [convId, userId, lastReadId]
  );
  return row ? row.cnt : 0;
}

// Initialize read state so existing messages don't show as unread (called when adding a member)
function initReadState(convId, userId) {
  const latest = db.get('SELECT MAX(id) AS mid FROM conversation_messages WHERE conversation_id = ?', [convId]);
  const latestId = (latest && latest.mid) ? latest.mid : 0;
  db.run(
    'INSERT OR IGNORE INTO conversation_read_state (user_id, conversation_id, last_read_message_id) VALUES (?, ?, ?)',
    [userId, convId, latestId]
  );
}

function formatConv(conv, userId) {
  const members   = getMembers(conv.id);
  const dmPartner = conv.type === 'dm' ? (members.find(m => m.id !== userId) || null) : null;
  return {
    id:           conv.id,
    type:         conv.type,
    name:         conv.type === 'dm'
                    ? (dmPartner ? dmPartner.full_name : 'Direct Message')
                    : (conv.name || 'Group'),
    avatar_url:   conv.type === 'dm'
                    ? (dmPartner ? dmPartner.avatar_url : null)
                    : (conv.avatar_url || null),
    is_default:   !!conv.is_default,
    created_by:   conv.created_by,
    members,
    last_message: getLastMessage(conv.id),
    unread_count: getUnreadCount(conv.id, userId),
    created_at:   conv.created_at,
  };
}

function formatMsg(row) {
  return {
    id:         row.id,
    content:    row.content,
    type:       row.type,
    photo_url:  row.photo_url || null,
    file_name:  row.file_name || null,
    created_at: row.created_at,
    user: { id: row.user_id, full_name: row.full_name, avatar_url: row.avatar_url || null },
    reactions:  [],
  };
}

function attachConvReactions(messages) {
  if (!messages.length) return messages;
  const ids  = messages.map(m => m.id);
  const ph   = ids.map(() => '?').join(',');
  const rows = db.all(
    `SELECT r.message_id, r.emoji, r.user_id, u.full_name
     FROM conversation_reactions r
     JOIN users u ON r.user_id = u.id
     WHERE r.message_id IN (${ph})`,
    ids
  );
  const byMsg = {};
  rows.forEach(r => {
    if (!byMsg[r.message_id]) byMsg[r.message_id] = [];
    byMsg[r.message_id].push({ emoji: r.emoji, user_id: r.user_id, full_name: r.full_name });
  });
  return messages.map(m => ({ ...m, reactions: byMsg[m.id] || [] }));
}

// ─── Conversation list & creation ─────────────────────────────────────────────

// GET /conversations — list all conversations the user belongs to, sorted by last activity
router.get('/', auth, (req, res) => {
  const rows = db.all(
    `SELECT c.* FROM conversations c
     JOIN conversation_members cm ON cm.conversation_id = c.id
     WHERE cm.user_id = ?
     ORDER BY
       c.is_default DESC,
       COALESCE(
         (SELECT MAX(created_at) FROM conversation_messages WHERE conversation_id = c.id),
         c.created_at
       ) DESC`,
    [req.user.id]
  );
  res.json({ conversations: rows.map(c => formatConv(c, req.user.id)) });
});

// POST /conversations/dm — get or create a DM with another user
router.post('/dm', auth, (req, res) => {
  const targetId = parseInt(req.body.user_id, 10);
  if (!targetId) return res.status(400).json({ error: 'user_id is required' });
  if (targetId === req.user.id) return res.status(400).json({ error: 'Cannot DM yourself' });

  const target = db.get('SELECT id FROM users WHERE id = ?', [targetId]);
  if (!target) return res.status(404).json({ error: 'User not found' });

  const existing = db.get(
    `SELECT c.id FROM conversations c
     JOIN conversation_members a ON a.conversation_id = c.id AND a.user_id = ?
     JOIN conversation_members b ON b.conversation_id = c.id AND b.user_id = ?
     WHERE c.type = 'dm'`,
    [req.user.id, targetId]
  );
  if (existing) {
    return res.json(formatConv(db.get('SELECT * FROM conversations WHERE id = ?', [existing.id]), req.user.id));
  }

  const { lastInsertRowid } = db.run(
    'INSERT INTO conversations (type, created_by) VALUES (?, ?)',
    ['dm', req.user.id]
  );
  db.run('INSERT INTO conversation_members (conversation_id, user_id) VALUES (?, ?)', [lastInsertRowid, req.user.id]);
  db.run('INSERT INTO conversation_members (conversation_id, user_id) VALUES (?, ?)', [lastInsertRowid, targetId]);
  // Sender has seen the DM they just opened; receiver starts with 0 unread (no messages yet)
  initReadState(lastInsertRowid, req.user.id);
  initReadState(lastInsertRowid, targetId);

  res.status(201).json(formatConv(db.get('SELECT * FROM conversations WHERE id = ?', [lastInsertRowid]), req.user.id));
});

// POST /conversations/groups — create a group (name optional; falls back to member names)
router.post('/groups', auth, (req, res) => {
  const memberIds = (Array.isArray(req.body.member_ids) ? req.body.member_ids : [])
    .map(id => parseInt(id, 10))
    .filter(id => id && id !== req.user.id && db.get('SELECT id FROM users WHERE id = ?', [id]));

  if (!memberIds.length) return res.status(400).json({ error: 'At least one other member is required' });

  // Auto-name from member names if no name provided
  let name = (req.body.name || '').trim();
  if (!name) {
    const names = memberIds.map(id => {
      const u = db.get('SELECT full_name FROM users WHERE id = ?', [id]);
      return u ? u.full_name : '';
    }).filter(Boolean);
    name = names.join(', ');
  }

  const { lastInsertRowid } = db.run(
    'INSERT INTO conversations (type, name, created_by) VALUES (?, ?, ?)',
    ['group', name, req.user.id]
  );

  // Add creator (and mark as read from the start — creator sees no unread dot)
  db.run('INSERT INTO conversation_members (conversation_id, user_id) VALUES (?, ?)', [lastInsertRowid, req.user.id]);
  initReadState(lastInsertRowid, req.user.id);

  // Add other members — do NOT init their read state so the new group shows the unread dot for them
  memberIds.forEach(uid => {
    try { db.run('INSERT OR IGNORE INTO conversation_members (conversation_id, user_id) VALUES (?, ?)', [lastInsertRowid, uid]); } catch (_) {}
  });

  res.status(201).json(formatConv(db.get('SELECT * FROM conversations WHERE id = ?', [lastInsertRowid]), req.user.id));
});

// ─── Single conversation ───────────────────────────────────────────────────────

// GET /conversations/:id — get conversation details
router.get('/:id', auth, (req, res) => {
  const convId = parseInt(req.params.id, 10);
  if (!isMember(convId, req.user.id)) return res.status(403).json({ error: 'Not a member' });
  const conv = db.get('SELECT * FROM conversations WHERE id = ?', [convId]);
  if (!conv) return res.status(404).json({ error: 'Conversation not found' });
  res.json(formatConv(conv, req.user.id));
});

// PUT /conversations/:id — rename group (admin-only for SkillUp)
router.put('/:id', auth, (req, res) => {
  const convId = parseInt(req.params.id, 10);
  if (!isMember(convId, req.user.id)) return res.status(403).json({ error: 'Not a member' });

  const conv = db.get('SELECT * FROM conversations WHERE id = ?', [convId]);
  if (!conv) return res.status(404).json({ error: 'Conversation not found' });
  if (conv.type !== 'group') return res.status(400).json({ error: 'Can only update group conversations' });
  if (conv.is_default && !isAdmin(req.user.id)) {
    return res.status(403).json({ error: 'Only admins can update the default group' });
  }

  const name = (req.body.name || '').trim();
  if (name) db.run('UPDATE conversations SET name = ? WHERE id = ?', [name, convId]);

  res.json(formatConv(db.get('SELECT * FROM conversations WHERE id = ?', [convId]), req.user.id));
});

// POST /conversations/:id/avatar — upload group avatar (admin-only for SkillUp)
router.post('/:id/avatar', auth, imgUpload.single('avatar'), (req, res) => {
  const convId = parseInt(req.params.id, 10);
  if (!isMember(convId, req.user.id)) return res.status(403).json({ error: 'Not a member' });

  const conv = db.get('SELECT * FROM conversations WHERE id = ?', [convId]);
  if (!conv) return res.status(404).json({ error: 'Conversation not found' });
  if (conv.type !== 'group') return res.status(400).json({ error: 'Can only set avatar for groups' });
  if (conv.is_default && !isAdmin(req.user.id)) {
    return res.status(403).json({ error: 'Only admins can update the default group avatar' });
  }
  if (!req.file) return res.status(400).json({ error: 'avatar file is required' });

  db.run('UPDATE conversations SET avatar_url = ? WHERE id = ?', [`/uploads/${req.file.filename}`, convId]);
  res.json(formatConv(db.get('SELECT * FROM conversations WHERE id = ?', [convId]), req.user.id));
});

// DELETE /conversations/:id — delete conversation (not SkillUp; creator or admin for groups)
router.delete('/:id', auth, (req, res) => {
  const convId = parseInt(req.params.id, 10);
  const conv   = db.get('SELECT * FROM conversations WHERE id = ?', [convId]);
  if (!conv) return res.status(404).json({ error: 'Conversation not found' });
  if (conv.is_default) return res.status(400).json({ error: 'Cannot delete the default group' });
  if (!isMember(convId, req.user.id)) return res.status(403).json({ error: 'Not a member' });
  if (conv.type === 'group' && conv.created_by !== req.user.id && !isAdmin(req.user.id)) {
    return res.status(403).json({ error: 'Only the group creator or admin can delete this group' });
  }

  db.run('DELETE FROM conversation_reactions WHERE message_id IN (SELECT id FROM conversation_messages WHERE conversation_id = ?)', [convId]);
  db.run('DELETE FROM conversation_messages WHERE conversation_id = ?', [convId]);
  db.run('DELETE FROM conversation_read_state WHERE conversation_id = ?', [convId]);
  db.run('DELETE FROM conversation_members WHERE conversation_id = ?', [convId]);
  db.run('DELETE FROM conversations WHERE id = ?', [convId]);
  res.json({ message: 'Conversation deleted', id: convId });
});

// ─── Members ──────────────────────────────────────────────────────────────────

// POST /conversations/:id/members — add member to group
router.post('/:id/members', auth, (req, res) => {
  const convId = parseInt(req.params.id, 10);
  if (!isMember(convId, req.user.id)) return res.status(403).json({ error: 'Not a member' });

  const conv = db.get('SELECT * FROM conversations WHERE id = ?', [convId]);
  if (!conv) return res.status(404).json({ error: 'Conversation not found' });
  if (conv.type !== 'group') return res.status(400).json({ error: 'Can only add members to groups' });

  const targetId = parseInt(req.body.user_id, 10);
  if (!targetId) return res.status(400).json({ error: 'user_id is required' });
  if (!db.get('SELECT id FROM users WHERE id = ?', [targetId])) return res.status(404).json({ error: 'User not found' });

  try { db.run('INSERT OR IGNORE INTO conversation_members (conversation_id, user_id) VALUES (?, ?)', [convId, targetId]); } catch (_) {}
  // Do NOT init read state — new member should see the unread dot

  res.json(formatConv(db.get('SELECT * FROM conversations WHERE id = ?', [convId]), req.user.id));
});

// DELETE /conversations/:id/members/:userId — remove/leave group
router.delete('/:id/members/:userId', auth, (req, res) => {
  const convId   = parseInt(req.params.id, 10);
  const targetId = parseInt(req.params.userId, 10);

  const conv = db.get('SELECT * FROM conversations WHERE id = ?', [convId]);
  if (!conv) return res.status(404).json({ error: 'Conversation not found' });
  if (conv.type !== 'group') return res.status(400).json({ error: 'Can only remove members from groups' });
  if (conv.is_default) return res.status(400).json({ error: 'Cannot leave the default group' });
  if (!isMember(convId, req.user.id)) return res.status(403).json({ error: 'Not a member' });

  if (targetId !== req.user.id && conv.created_by !== req.user.id && !isAdmin(req.user.id)) {
    return res.status(403).json({ error: 'Not authorized to remove this member' });
  }

  db.run('DELETE FROM conversation_members WHERE conversation_id = ? AND user_id = ?', [convId, targetId]);
  db.run('DELETE FROM conversation_read_state WHERE conversation_id = ? AND user_id = ?', [convId, targetId]);
  res.json({ message: 'Member removed', conversation_id: convId, user_id: targetId });
});

// ─── Read state ───────────────────────────────────────────────────────────────

// PUT /conversations/:id/read — mark all messages in conversation as read
router.put('/:id/read', auth, (req, res) => {
  const convId = parseInt(req.params.id, 10);
  if (!isMember(convId, req.user.id)) return res.status(403).json({ error: 'Not a member' });

  const latest = db.get('SELECT MAX(id) AS mid FROM conversation_messages WHERE conversation_id = ?', [convId]);
  const latestId = (latest && latest.mid) ? latest.mid : 0;

  db.run(
    `INSERT INTO conversation_read_state (user_id, conversation_id, last_read_message_id)
     VALUES (?, ?, ?)
     ON CONFLICT(user_id, conversation_id) DO UPDATE SET last_read_message_id = excluded.last_read_message_id`,
    [req.user.id, convId, latestId]
  );
  res.json({ conversation_id: convId, last_read_message_id: latestId });
});

// ─── Messages ─────────────────────────────────────────────────────────────────

// GET /conversations/:id/messages
router.get('/:id/messages', auth, (req, res) => {
  const convId = parseInt(req.params.id, 10);
  if (!isMember(convId, req.user.id)) return res.status(403).json({ error: 'Not a member' });

  const { since, limit = 100 } = req.query;
  const sql = since
    ? `SELECT cm.id, cm.content, cm.type, cm.photo_url, cm.file_name, cm.created_at,
              u.id AS user_id, u.full_name, u.avatar_url
       FROM conversation_messages cm JOIN users u ON cm.user_id = u.id
       WHERE cm.conversation_id = ? AND cm.id > ?
       ORDER BY cm.created_at ASC LIMIT ?`
    : `SELECT cm.id, cm.content, cm.type, cm.photo_url, cm.file_name, cm.created_at,
              u.id AS user_id, u.full_name, u.avatar_url
       FROM conversation_messages cm JOIN users u ON cm.user_id = u.id
       WHERE cm.conversation_id = ?
       ORDER BY cm.created_at ASC LIMIT ?`;
  const params = since
    ? [convId, parseInt(since, 10), parseInt(limit, 10)]
    : [convId, parseInt(limit, 10)];

  res.json({ messages: attachConvReactions(db.all(sql, params).map(formatMsg)) });
});

// POST /conversations/:id/messages — send text message
router.post('/:id/messages', auth, (req, res) => {
  const convId = parseInt(req.params.id, 10);
  if (!isMember(convId, req.user.id)) return res.status(403).json({ error: 'Not a member' });

  const content = (req.body.content || '').trim();
  if (!content) return res.status(400).json({ error: 'content is required' });

  const { lastInsertRowid } = db.run(
    'INSERT INTO conversation_messages (conversation_id, user_id, content, type) VALUES (?, ?, ?, ?)',
    [convId, req.user.id, content, 'text']
  );
  const row = db.get(
    `SELECT cm.id, cm.content, cm.type, cm.photo_url, cm.file_name, cm.created_at,
            u.id AS user_id, u.full_name, u.avatar_url
     FROM conversation_messages cm JOIN users u ON cm.user_id = u.id WHERE cm.id = ?`,
    [lastInsertRowid]
  );
  res.status(201).json(formatMsg(row));
});

// POST /conversations/:id/messages/photo — send photo message
router.post('/:id/messages/photo', auth, imgUpload.single('photo'), (req, res) => {
  const convId = parseInt(req.params.id, 10);
  if (!isMember(convId, req.user.id)) return res.status(403).json({ error: 'Not a member' });
  if (!req.file) return res.status(400).json({ error: 'photo file is required' });

  const caption  = (req.body.caption || '').trim() || null;
  const photoUrl = `/uploads/${req.file.filename}`;

  const { lastInsertRowid } = db.run(
    'INSERT INTO conversation_messages (conversation_id, user_id, content, type, photo_url) VALUES (?, ?, ?, ?, ?)',
    [convId, req.user.id, caption, 'photo', photoUrl]
  );
  const row = db.get(
    `SELECT cm.id, cm.content, cm.type, cm.photo_url, cm.file_name, cm.created_at,
            u.id AS user_id, u.full_name, u.avatar_url
     FROM conversation_messages cm JOIN users u ON cm.user_id = u.id WHERE cm.id = ?`,
    [lastInsertRowid]
  );
  res.status(201).json(formatMsg(row));
});

// POST /conversations/:id/messages/file — send file attachment (any type, up to 25 MB)
router.post('/:id/messages/file', auth, fileUpload.single('file'), (req, res) => {
  const convId = parseInt(req.params.id, 10);
  if (!isMember(convId, req.user.id)) return res.status(403).json({ error: 'Not a member' });
  if (!req.file) return res.status(400).json({ error: 'file is required' });

  const caption  = (req.body.caption || '').trim() || null;
  const fileUrl  = `/uploads/${req.file.filename}`;
  const fileName = req.file.originalname;

  const { lastInsertRowid } = db.run(
    'INSERT INTO conversation_messages (conversation_id, user_id, content, type, photo_url, file_name) VALUES (?, ?, ?, ?, ?, ?)',
    [convId, req.user.id, caption, 'file', fileUrl, fileName]
  );
  const row = db.get(
    `SELECT cm.id, cm.content, cm.type, cm.photo_url, cm.file_name, cm.created_at,
            u.id AS user_id, u.full_name, u.avatar_url
     FROM conversation_messages cm JOIN users u ON cm.user_id = u.id WHERE cm.id = ?`,
    [lastInsertRowid]
  );
  res.status(201).json(formatMsg(row));
});

// DELETE /conversations/:id/messages/:msgId — delete message (author or admin)
router.delete('/:id/messages/:msgId', auth, (req, res) => {
  const convId = parseInt(req.params.id, 10);
  const msgId  = parseInt(req.params.msgId, 10);
  if (!isMember(convId, req.user.id)) return res.status(403).json({ error: 'Not a member' });

  const msg = db.get('SELECT id, user_id FROM conversation_messages WHERE id = ? AND conversation_id = ?', [msgId, convId]);
  if (!msg) return res.status(404).json({ error: 'Message not found' });

  if (msg.user_id !== req.user.id && !isAdmin(req.user.id)) {
    return res.status(403).json({ error: 'You can only delete your own messages' });
  }

  db.run('DELETE FROM conversation_reactions WHERE message_id = ?', [msgId]);
  db.run('DELETE FROM conversation_messages WHERE id = ?', [msgId]);
  res.json({ message: 'Message deleted', id: msgId });
});

// POST /conversations/:id/messages/:msgId/react — toggle emoji reaction
router.post('/:id/messages/:msgId/react', auth, (req, res) => {
  const convId = parseInt(req.params.id, 10);
  const msgId  = parseInt(req.params.msgId, 10);
  if (!isMember(convId, req.user.id)) return res.status(403).json({ error: 'Not a member' });

  const { emoji } = req.body;
  if (!emoji) return res.status(400).json({ error: 'emoji is required' });
  if (!db.get('SELECT id FROM conversation_messages WHERE id = ? AND conversation_id = ?', [msgId, convId])) {
    return res.status(404).json({ error: 'Message not found' });
  }

  const existing = db.get(
    'SELECT id FROM conversation_reactions WHERE message_id = ? AND user_id = ? AND emoji = ?',
    [msgId, req.user.id, emoji]
  );
  if (existing) {
    db.run('DELETE FROM conversation_reactions WHERE id = ?', [existing.id]);
    return res.json({ action: 'removed', emoji, message_id: msgId });
  }

  db.run('INSERT INTO conversation_reactions (message_id, user_id, emoji) VALUES (?, ?, ?)', [msgId, req.user.id, emoji]);
  res.json({ action: 'added', emoji, message_id: msgId });
});

module.exports = router;
