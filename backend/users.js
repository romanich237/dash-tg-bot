import { createHash, randomBytes } from 'node:crypto';

const statuses = new Set(['unknown', 'subscribed', 'not_subscribed', 'not_required']);
const hash = value => createHash('sha256').update(value).digest('hex');

export function userId(value) {
  const id = typeof value === 'number' ? String(value) : value;
  return typeof id === 'string' && /^[1-9]\d{0,15}$/.test(id) && Number.isSafeInteger(Number(id)) ? id : null;
}

export function parseProfile(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const id = userId(input.user_id);
  if (!id || typeof input.first_name !== 'string' || !input.first_name.trim() || input.first_name.length > 256) return null;
  for (const field of ['last_name', 'username']) {
    if (input[field] != null && (typeof input[field] !== 'string' || input[field].length > 256)) return null;
  }
  if (input.subscription_status !== undefined && !statuses.has(input.subscription_status)) return null;
  return {
    user_id: id,
    first_name: input.first_name.trim(),
    last_name: input.last_name?.trim() || null,
    username: input.username?.trim().replace(/^@/, '') || null,
    subscription_status: input.subscription_status
  };
}

export function createUserRegistry(db) {
  db.function('casefold', {deterministic:true}, value => String(value ?? '').toLowerCase());
  db.exec(`CREATE TABLE IF NOT EXISTS users (
    user_id TEXT PRIMARY KEY, first_name TEXT NOT NULL, last_name TEXT, username TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS bot_users (
    bot_id INTEGER NOT NULL, user_id TEXT NOT NULL, subscription_status TEXT NOT NULL DEFAULT 'unknown',
    subscription_checked_at TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY(bot_id,user_id),
    FOREIGN KEY(bot_id) REFERENCES bots(id), FOREIGN KEY(user_id) REFERENCES users(user_id)
  );
  CREATE INDEX IF NOT EXISTS bot_users_user ON bot_users(user_id,bot_id);
  CREATE TABLE IF NOT EXISTS bot_api_keys (
    bot_id INTEGER PRIMARY KEY, digest TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY(bot_id) REFERENCES bots(id)
  );`);
  // Старые диалоги не содержат полного профиля или статуса обязательной подписки.
  db.exec(`INSERT OR IGNORE INTO users(user_id,first_name)
    SELECT c.chat,COALESCE(NULLIF(c.name,''),c.chat) FROM chats c
    JOIN bots b ON b.id=c.bot WHERE c.chat NOT GLOB '*[^0-9]*' AND c.chat GLOB '[1-9]*';
    INSERT OR IGNORE INTO bot_users(bot_id,user_id)
    SELECT c.bot,c.chat FROM chats c JOIN bots b ON b.id=c.bot JOIN users u ON u.user_id=c.chat;`);

  const saveUser = db.prepare(`INSERT INTO users(user_id,first_name,last_name,username) VALUES (?,?,?,?)
    ON CONFLICT(user_id) DO UPDATE SET first_name=excluded.first_name,last_name=excluded.last_name,
      username=excluded.username,updated_at=CURRENT_TIMESTAMP`);
  const saveMembership = db.prepare(`INSERT INTO bot_users(bot_id,user_id,subscription_status,subscription_checked_at)
    VALUES (?,?,COALESCE(?,'unknown'),CASE WHEN ? IS NULL THEN NULL ELSE CURRENT_TIMESTAMP END)
    ON CONFLICT(bot_id,user_id) DO UPDATE SET
      subscription_status=COALESCE(?,bot_users.subscription_status),
      subscription_checked_at=CASE WHEN ? IS NULL THEN bot_users.subscription_checked_at ELSE CURRENT_TIMESTAMP END,
      updated_at=CURRENT_TIMESTAMP`);

  function save(botId, profile) {
    const status = profile.subscription_status ?? null;
    saveUser.run(profile.user_id, profile.first_name, profile.last_name, profile.username);
    saveMembership.run(botId, profile.user_id, status, status, status, status);
  }

  function rotateKey(botId) {
    const key = 'odtg_' + randomBytes(32).toString('hex');
    db.prepare(`INSERT INTO bot_api_keys(bot_id,digest) VALUES (?,?)
      ON CONFLICT(bot_id) DO UPDATE SET digest=excluded.digest,created_at=CURRENT_TIMESTAMP`).run(botId, hash(key));
    return key;
  }

  function authenticate(header) {
    if (typeof header !== 'string' || !/^Bearer odtg_[a-f0-9]{64}$/.test(header)) return null;
    return db.prepare('SELECT k.bot_id FROM bot_api_keys k JOIN bots b ON b.id=k.bot_id WHERE k.digest=?')
      .get(hash(header.slice(7)))?.bot_id ?? null;
  }

  function list({ search, botId, status, offset }) {
    const query = '%' + search.toLowerCase().replace(/[\\%_]/g, '\\$&') + '%';
    const where = `WHERE (?='' OR u.user_id LIKE ? ESCAPE '\\' OR
      casefold(u.first_name || ' ' || COALESCE(u.last_name,'')) LIKE ? ESCAPE '\\' OR
      casefold(u.username) LIKE ? ESCAPE '\\') AND EXISTS (
        SELECT 1 FROM bot_users m WHERE m.user_id=u.user_id AND (? IS NULL OR m.bot_id=?)
        AND (?='' OR m.subscription_status=?)
      )`;
    const args = [search, query, query, query, botId, botId, status, status];
    const total = db.prepare('SELECT COUNT(*) AS n FROM users u ' + where).get(...args).n;
    const users = db.prepare('SELECT u.* FROM users u ' + where + ' ORDER BY u.updated_at DESC,u.user_id DESC LIMIT 50 OFFSET ?')
      .all(...args, offset);
    const memberships = db.prepare(`SELECT m.*,b.name AS bot_username FROM bot_users m JOIN bots b ON b.id=m.bot_id
      WHERE m.user_id=? ORDER BY b.name`);
    const bots = db.prepare('SELECT id, name AS username FROM bots ORDER BY id').all();
    return {total, bots, users: users.map(user => ({...user, bots: memberships.all(user.user_id)}))};
  }
  function snapshot(maxCells) {
    const bots = db.prepare('SELECT id, name AS username FROM bots ORDER BY id').all();
    const count = db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
    if ((count+1)*(bots.length+5)>maxCells) return null;
    return {
      bots,
      users:db.prepare('SELECT * FROM users ORDER BY user_id').all(),
      memberships:db.prepare('SELECT bot_id,user_id,subscription_status FROM bot_users').all()
    };
  }
  return {save, rotateKey, authenticate, list, snapshot, revokeKey: botId => db.prepare('DELETE FROM bot_api_keys WHERE bot_id=?').run(botId)};
}

export function parseUserQuery(query) {
  const search = query.q ?? '';
  const status = query.status ?? '';
  const rawBot = query.bot ?? '';
  const rawOffset = query.offset ?? '0';
  const bot = rawBot === '' ? null : userId(rawBot);
  if (typeof search !== 'string' || search.length > 256 || (status !== '' && !statuses.has(status)) ||
      (rawBot !== '' && !bot) || typeof rawOffset !== 'string' || !/^\d{1,9}$/.test(rawOffset)) return null;
  return {search: search.trim().replace(/^@/, ''), botId: bot === null ? null : Number(bot), status, offset: Number(rawOffset)};
}
