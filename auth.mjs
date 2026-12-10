import { DatabaseSync } from 'node:sqlite';
import { randomBytes, randomInt, createHash, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import nodemailer from 'nodemailer';
import path from 'node:path';
import { publicAccount, configureAccount } from './account.mjs';
import { configureFavorites } from './favorites.mjs';

const derive = promisify(scrypt);
const digest = value => createHash('sha256').update(value).digest('hex');
const normalizeEmail = value => String(value || '').trim().toLowerCase();
const validEmail = value => value.length <= 254 && /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(value);
const same = (a, b) => {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

export function configureAuth(app, databasePath, { mailTransport, mediaDirectory = path.join(path.dirname(databasePath), 'media') } = {}) {
  const db = new DatabaseSync(databasePath);
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL, salt TEXT NOT NULL, password_hash TEXT NOT NULL, created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS verifications (email TEXT PRIMARY KEY, code_hash TEXT NOT NULL,
      expires_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, sent_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS mail_limits (ip TEXT NOT NULL, sent_at INTEGER NOT NULL);`);
  const cookieName = 'alec_session';
  const smtpReady = Boolean(mailTransport || (process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASSWORD && process.env.SMTP_FROM));
  const transport = mailTransport || (smtpReady ? nodemailer.createTransport({
    host: process.env.SMTP_HOST, port: Number(process.env.SMTP_PORT || 465),
    secure: (process.env.SMTP_PORT || '465') === '465', requireTLS: (process.env.SMTP_PORT || '465') !== '465',
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASSWORD },
    connectionTimeout: 15_000, greetingTimeout: 15_000, socketTimeout: 20_000,
  }) : null);
  const publicUser = user => publicAccount(db, user);
  function cookieToken(req) {
    const item = String(req.headers.cookie || '').split(';').map(s => s.trim()).find(s => s.startsWith(cookieName + '='));
    return item ? item.slice(cookieName.length + 1) : '';
  }
  function getUser(req) {
    const token = cookieToken(req);
    if (!/^[a-zA-Z0-9_-]{43}$/.test(token)) return null;
    const user = db.prepare(`SELECT u.id,u.email,u.name FROM sessions s JOIN users u ON u.id=s.user_id
      WHERE s.token_hash=? AND s.expires_at>?`).get(digest(token), Date.now());
    return user ? publicUser(user) : null;
  }
  function requireUser(req, res, next) {
    const user = getUser(req);
    if (!user) return res.status(401).json({ error: '请先登录后操作', loginRequired: true });
    req.user = user; next();
  }
  function setSession(req, res, user) {
    const token = randomBytes(32).toString('base64url');
    db.prepare('INSERT INTO sessions VALUES (?,?,?)').run(digest(token), user.id, Date.now() + 30 * 86_400_000);
    res.cookie(cookieName, token, { httpOnly: true, secure: req.secure || process.env.COOKIE_SECURE === 'true', sameSite: 'lax', path: '/', maxAge: 30 * 86_400_000 });
    return publicUser(user);
  }
  const mailLocks = new Set();
  const loginAttempts = new Map();
  app.get('/api/auth/me', (req, res) => {
    res.set('Cache-Control', 'no-store').json({ user: getUser(req), registrationAvailable: smtpReady });
  });
  app.post('/api/auth/send-code', async (req, res) => {
    if (!transport) return res.status(503).json({ error: '邮箱验证服务尚未配置，请稍后再注册' });
    const email = normalizeEmail(req.body.email);
    if (!validEmail(email)) return res.status(400).json({ error: '请输入有效的邮箱地址' });
    const now = Date.now(), ip = req.ip;
    const old = db.prepare('SELECT sent_at FROM verifications WHERE email=?').get(email);
    if (mailLocks.has(email) || (old && now - old.sent_at < 60_000)) return res.status(429).json({ error: '请等待 60 秒后再发送' });
    const recent = db.prepare('SELECT COUNT(*) AS count FROM mail_limits WHERE ip=? AND sent_at>?').get(ip, now - 3_600_000);
    if (recent.count >= 5) return res.status(429).json({ error: '验证码发送次数较多，请一小时后重试' });
    if (db.prepare('SELECT id FROM users WHERE email=?').get(email)) return res.status(409).json({ error: '该邮箱已注册，请直接登录' });
    mailLocks.add(email);
    const code = String(randomInt(100000, 1000000));
    db.prepare('INSERT INTO mail_limits VALUES (?,?)').run(ip, now);
    try {
      await transport.sendMail({ from: process.env.SMTP_FROM, to: email, subject: 'Alec Listen · 邮箱验证码',
        text: `你的 Alec Listen 注册验证码是 ${code}，10 分钟内有效。请勿将验证码告诉他人。如果不是你本人操作，请忽略此邮件。` });
      db.prepare(`INSERT INTO verifications VALUES (?,?,?,0,?) ON CONFLICT(email) DO UPDATE SET
        code_hash=excluded.code_hash,expires_at=excluded.expires_at,attempts=0,sent_at=excluded.sent_at`).run(email, digest(email + ':' + code), Date.now() + 600_000, Date.now());
      res.json({ ok: true, expiresIn: 600, retryAfter: 60 });
    } catch { res.status(502).json({ error: '邮件发送失败，请稍后重试' }); }
    finally { mailLocks.delete(email); }
  });
  app.post('/api/auth/register', async (req, res) => {
    const email = normalizeEmail(req.body.email), code = String(req.body.code || '');
    const password = String(req.body.password || ''), name = String(req.body.name || '').trim();
    if (!validEmail(email) || !/^\d{6}$/.test(code)) return res.status(400).json({ error: '请填写邮箱和 6 位验证码' });
    if (password.length < 8 || password.length > 128 || Buffer.byteLength(password) > 512) return res.status(400).json({ error: '密码需要 8 至 128 个字符' });
    if (!name || name.length > 20) return res.status(400).json({ error: '昵称需要 1 至 20 个字符' });
    const check = () => {
      const verification = db.prepare('SELECT * FROM verifications WHERE email=?').get(email);
      return verification && verification.expires_at > Date.now() && verification.attempts < 5 && same(verification.code_hash, digest(email + ':' + code));
    };
    if (!check()) {
      db.prepare('UPDATE verifications SET attempts=attempts+1 WHERE email=?').run(email);
      return res.status(400).json({ error: '验证码无效、过期或尝试次数过多，请重新获取' });
    }
    const salt = randomBytes(16).toString('hex');
    const hash = (await derive(password, salt, 64)).toString('hex');
    // Recheck after password hashing so concurrent attempts cannot reuse a code.
    if (!check()) return res.status(400).json({ error: '验证码已失效，请重新获取' });
    const user = { id: randomBytes(16).toString('hex'), email, name };
    try {
      db.exec('BEGIN IMMEDIATE');
      db.prepare('INSERT INTO users VALUES (?,?,?,?,?,?)').run(user.id, email, name, salt, hash, Date.now());
      db.prepare('DELETE FROM verifications WHERE email=?').run(email);
      db.exec('COMMIT');
    } catch {
      db.exec('ROLLBACK');
      return res.status(409).json({ error: '该邮箱已注册，请直接登录' });
    }
    res.status(201).json({ user: setSession(req, res, user) });
  });
  app.post('/api/auth/login', async (req, res) => {
    const email = normalizeEmail(req.body.email), password = String(req.body.password || '');
    if (!validEmail(email) || password.length > 128 || Buffer.byteLength(password) > 512) return res.status(400).json({ error: '邮箱或密码格式无效' });
    const now = Date.now(), ip = req.ip;
    let attempts = loginAttempts.get(ip);
    if (!attempts || now - attempts.since > 900_000) { attempts = { since: now, count: 0 }; loginAttempts.set(ip, attempts); }
    if (++attempts.count > 15) return res.status(429).json({ error: '登录尝试次数较多，请 15 分钟后重试' });
    const user = db.prepare('SELECT * FROM users WHERE email=?').get(email);
    const hash = (await derive(password, user?.salt || 'unregistered-user', 64)).toString('hex');
    if (!user || !same(hash, user.password_hash)) return res.status(401).json({ error: '邮箱或密码不正确' });
    res.json({ user: setSession(req, res, user) });
  });
  app.post('/api/auth/logout', (req, res) => {
    db.prepare('DELETE FROM sessions WHERE token_hash=?').run(digest(cookieToken(req)));
    res.clearCookie(cookieName, { httpOnly: true, secure: req.secure || process.env.COOKIE_SECURE === 'true', sameSite: 'lax', path: '/' });
    res.json({ ok: true });
  });
  const cleanup = setInterval(() => {
    const now = Date.now();
    db.prepare('DELETE FROM sessions WHERE expires_at<?').run(now);
    db.prepare('DELETE FROM verifications WHERE expires_at<?').run(now);
    db.prepare('DELETE FROM mail_limits WHERE sent_at<?').run(now - 3_600_000);
    db.prepare('DELETE FROM email_changes WHERE expires_at<?').run(now);
    for (const [key, item] of loginAttempts) if (now - item.since > 900_000) loginAttempts.delete(key);
  }, 60_000);
  cleanup.unref();
  const closeAccount = configureAccount(app, { db, requireUser, setSession, transport, mediaDirectory });
  configureFavorites(app, { db, requireUser });
  return { getUser, requireUser, close() { closeAccount(); clearInterval(cleanup); db.close(); } };
}
