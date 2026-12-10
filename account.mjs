import express from 'express';
import multer from 'multer';
import sharp from 'sharp';
import { fileTypeFromFile } from 'file-type';
import { randomBytes, randomInt, createHash, timingSafeEqual, scrypt } from 'node:crypto';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';

const derive = promisify(scrypt);
const hash = value => createHash('sha256').update(value).digest('hex');
const equal = (a, b) => {
  const left = Buffer.from(a), right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
};
const passwordValid = value => typeof value === 'string' && value.length >= 8 && value.length <= 128 && Buffer.byteLength(value) <= 512;

export function publicAccount(db, user) {
  const preferences = db.prepare('SELECT avatar,background,background_type,theme FROM profiles WHERE user_id=?').get(user.id);
  return { id: user.id, email: user.email, name: user.name,
    avatar: preferences?.avatar || '', background: preferences?.background || '',
    backgroundType: preferences?.background_type || '', theme: preferences?.theme || 'system' };
}

export function configureAccount(app, { db, requireUser, setSession, transport, mediaDirectory }) {
  db.exec(`CREATE TABLE IF NOT EXISTS profiles (user_id TEXT PRIMARY KEY,
    avatar TEXT NOT NULL DEFAULT '',background TEXT NOT NULL DEFAULT '',
    background_type TEXT NOT NULL DEFAULT '',theme TEXT NOT NULL DEFAULT 'system');
    CREATE TABLE IF NOT EXISTS email_changes (user_id TEXT PRIMARY KEY,new_email TEXT NOT NULL,
    code_hash TEXT NOT NULL,expires_at INTEGER NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,
    sent_at INTEGER NOT NULL,password_hash TEXT NOT NULL,old_email TEXT NOT NULL);`);
  fs.mkdirSync(mediaDirectory, { recursive: true });
  const uploadDirectory = path.join(mediaDirectory, '.incoming');
  fs.mkdirSync(uploadDirectory, { recursive: true });
  const mediaPrefix = (process.env.BASE_PATH || '').replace(/\/$/, '') + '/media/';
  const activeUploads = new Set(), emailLocks = new Set(), passwordAttempts = new Map();
  const upload = multer({ dest: uploadDirectory, limits: { fileSize: 30 * 1024 * 1024, files: 1, fields: 0 } }).single('file');
  app.use('/media', express.static(mediaDirectory, { dotfiles: 'deny', index: false, maxAge: '30d',
    setHeaders(res) { res.set('X-Content-Type-Options', 'nosniff'); } }));

  function ensureProfile(id) { db.prepare('INSERT OR IGNORE INTO profiles(user_id) VALUES (?)').run(id); }
  function removeMedia(url) {
    const filename = String(url).split('/').pop();
    if (/^[a-f0-9]{48}\.(webp|gif|mp4|webm)$/.test(filename)) fs.rmSync(path.join(mediaDirectory, filename), { force: true });
  }
  async function currentPassword(req, res) {
    const key = req.user.id + ':' + req.ip, now = Date.now();
    let item = passwordAttempts.get(key);
    if (!item || now - item.since > 900_000) { item = { since: now, count: 0 }; passwordAttempts.set(key, item); }
    if (++item.count > 15) { res.status(429).json({ error: '安全操作尝试次数较多，请 15 分钟后重试' }); return null; }
    const password = req.body.currentPassword;
    if (typeof password !== 'string' || password.length > 128 || Buffer.byteLength(password) > 512) {
      res.status(400).json({ error: '请填写当前密码' }); return null;
    }
    const user = db.prepare('SELECT * FROM users WHERE id=?').get(req.user.id);
    if (!user || !equal((await derive(password, user.salt, 64)).toString('hex'), user.password_hash)) {
      res.status(400).json({ error: '当前密码不正确' }); return null;
    }
    return user;
  }
  app.post('/api/account/profile', requireUser, (req, res) => {
    const name = typeof req.body.name === 'string' ? req.body.name.trim() : '';
    if (!name || name.length > 20 || /[\u0000-\u001f\u007f]/.test(name)) return res.status(400).json({ error: '名称需要 1 至 20 个字符' });
    db.prepare('UPDATE users SET name=? WHERE id=?').run(name, req.user.id);
    res.json({ user: publicAccount(db, { ...req.user, name }) });
  });
  app.post('/api/account/preferences', requireUser, (req, res) => {
    if (req.body.theme !== undefined && !['system', 'light', 'dark'].includes(req.body.theme)) return res.status(400).json({ error: '主题设置无效' });
    if (req.body.resetBackground !== undefined && req.body.resetBackground !== true) return res.status(400).json({ error: '背景设置无效' });
    ensureProfile(req.user.id);
    const before = publicAccount(db, req.user);
    if (req.body.theme !== undefined) db.prepare('UPDATE profiles SET theme=? WHERE user_id=?').run(req.body.theme, req.user.id);
    if (req.body.resetBackground === true) {
      db.prepare("UPDATE profiles SET background='',background_type='' WHERE user_id=?").run(req.user.id);
      removeMedia(before.background);
    }
    res.json({ user: publicAccount(db, req.user) });
  });
  app.post('/api/account/media/:kind', requireUser, (req, res, next) => {
    const kind = req.params.kind;
    if (!['avatar', 'background'].includes(kind)) return res.sendStatus(404);
    if (activeUploads.has(req.user.id)) return res.status(409).json({ error: '上一项上传尚未完成，请稍候' });
    activeUploads.add(req.user.id);
    upload(req, res, async error => {
      let output;
      try {
        if (error) throw new Error(error.code === 'LIMIT_FILE_SIZE' ? '背景文件不能超过 30 MB' : '上传格式无效，请重新选择文件');
        if (!req.file) throw new Error('请选择文件');
        const type = await fileTypeFromFile(req.file.path);
        const isImage = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(type?.mime);
        const isVideo = ['video/mp4', 'video/webm'].includes(type?.mime);
        if (kind === 'avatar' && (!isImage || req.file.size > 5 * 1024 * 1024)) throw new Error('头像需要 JPG、PNG、WebP 或 GIF 图片，大小不超过 5 MB');
        if (!isImage && !(kind === 'background' && isVideo)) throw new Error('背景支持 JPG、PNG、WebP、GIF、MP4 和 WebM');
        let extension = isVideo ? (type.mime === 'video/mp4' ? 'mp4' : 'webm') : 'webp';
        if (isImage) {
          const metadata = await sharp(req.file.path, { limitInputPixels: 40_000_000 }).metadata();
          if (!metadata.width || !metadata.height || metadata.width * metadata.height * (metadata.pages || 1) > 80_000_000) throw new Error('图片尺寸或动画帧数过大');
          if (kind === 'background' && (metadata.pages || 1) > 1) {
            if (type.mime !== 'image/gif' && type.mime !== 'image/webp') throw new Error('此动态图片格式暂不支持');
            extension = type.mime === 'image/gif' ? 'gif' : 'webp';
          }
          output = path.join(mediaDirectory, randomBytes(24).toString('hex') + '.' + extension);
          if (kind === 'avatar') await sharp(req.file.path).rotate().resize(256, 256, { fit: 'cover' }).webp({ quality: 88 }).toFile(output);
          else if ((metadata.pages || 1) > 1) fs.copyFileSync(req.file.path, output);
          else await sharp(req.file.path).rotate().resize(3840, 2160, { fit: 'inside', withoutEnlargement: true }).webp({ quality: 88 }).toFile(output);
        } else {
          output = path.join(mediaDirectory, randomBytes(24).toString('hex') + '.' + extension);
          fs.copyFileSync(req.file.path, output);
        }
        ensureProfile(req.user.id);
        const previous = publicAccount(db, req.user);
        const url = mediaPrefix + path.basename(output);
        if (kind === 'avatar') db.prepare('UPDATE profiles SET avatar=? WHERE user_id=?').run(url, req.user.id);
        else db.prepare('UPDATE profiles SET background=?,background_type=? WHERE user_id=?').run(url, isVideo ? 'video' : 'image', req.user.id);
        output = null;
        removeMedia(kind === 'avatar' ? previous.avatar : previous.background);
        res.json({ user: publicAccount(db, req.user) });
      } catch (failure) {
        if (output) fs.rmSync(output, { force: true });
        res.status(400).json({ error: failure.message || '上传失败，请重新选择文件' });
      } finally {
        if (req.file) fs.rmSync(req.file.path, { force: true });
        activeUploads.delete(req.user.id);
      }
    });
  });
  app.post('/api/account/password', requireUser, async (req, res) => {
    if (!passwordValid(req.body.newPassword)) return res.status(400).json({ error: '新密码需要 8 至 128 个字符' });
    const user = await currentPassword(req, res);
    if (!user) return;
    const salt = randomBytes(16).toString('hex'), derived = (await derive(req.body.newPassword, salt, 64)).toString('hex');
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = db.prepare('UPDATE users SET salt=?,password_hash=? WHERE id=? AND password_hash=?').run(salt, derived, user.id, user.password_hash);
      if (!result.changes) throw new Error('账号状态已更改，请重新登录后操作');
      db.prepare('DELETE FROM sessions WHERE user_id=?').run(user.id);
      db.prepare('DELETE FROM email_changes WHERE user_id=?').run(user.id);
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); return res.status(409).json({ error: error.message }); }
    res.json({ user: setSession(req, res, user), message: '密码已更新，其他登录已退出' });
  });
  app.post('/api/account/email/code', requireUser, async (req, res) => {
    if (!transport) return res.status(503).json({ error: '邮件服务暂不可用' });
    const email = String(req.body.email || '').trim().toLowerCase();
    if (email.length > 254 || !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email)) return res.status(400).json({ error: '请填写有效的新邮箱' });
    const user = await currentPassword(req, res);
    if (!user) return;
    if (db.prepare('SELECT id FROM users WHERE email=?').get(email)) return res.status(409).json({ error: '新邮箱与当前邮箱相同，或已被其他账号使用' });
    const previous = db.prepare('SELECT sent_at FROM email_changes WHERE user_id=?').get(user.id);
    if (emailLocks.has(user.id) || (previous && Date.now() - previous.sent_at < 60_000)) return res.status(429).json({ error: '请等待 60 秒后重新发送' });
    if (db.prepare('SELECT COUNT(*) AS n FROM mail_limits WHERE ip=? AND sent_at>?').get(req.ip, Date.now() - 3_600_000).n >= 5) return res.status(429).json({ error: '验证码发送次数较多，请一小时后重试' });
    emailLocks.add(user.id);
    const code = String(randomInt(100000, 1000000));
    db.prepare('INSERT INTO mail_limits VALUES (?,?)').run(req.ip, Date.now());
    try {
      await transport.sendMail({ from: process.env.SMTP_FROM, to: email, subject: 'Alec Listen · 更换邮箱验证',
        text: `你正在更换 Alec Listen 账号绑定邮箱。验证码是 ${code}，10 分钟内有效。如果不是你本人操作，请忽略。` });
      const latest = db.prepare('SELECT email,password_hash FROM users WHERE id=?').get(user.id);
      if (!latest || latest.email !== user.email || latest.password_hash !== user.password_hash) return res.status(409).json({ error: '账号状态已更改，请重新发起验证' });
      db.prepare(`INSERT INTO email_changes VALUES (?,?,?,?,0,?,?,?) ON CONFLICT(user_id) DO UPDATE SET
        new_email=excluded.new_email,code_hash=excluded.code_hash,expires_at=excluded.expires_at,attempts=0,
        sent_at=excluded.sent_at,password_hash=excluded.password_hash,old_email=excluded.old_email`).run(
        user.id, email, hash(user.id + ':' + email + ':' + code), Date.now() + 600_000, Date.now(), user.password_hash, user.email);
      res.json({ ok: true, retryAfter: 60 });
    } catch { res.status(502).json({ error: '邮件发送失败，请稍后重试' }); }
    finally { emailLocks.delete(user.id); }
  });
  app.post('/api/account/email', requireUser, async (req, res) => {
    const user = await currentPassword(req, res);
    if (!user) return;
    const email = String(req.body.email || '').trim().toLowerCase(), code = String(req.body.code || '');
    const challenge = db.prepare('SELECT * FROM email_changes WHERE user_id=?').get(user.id);
    if (!challenge || challenge.new_email !== email || challenge.old_email !== user.email || challenge.password_hash !== user.password_hash || challenge.expires_at <= Date.now() || challenge.attempts >= 5 || !/^\d{6}$/.test(code) || !equal(challenge.code_hash, hash(user.id + ':' + email + ':' + code))) {
      db.prepare('UPDATE email_changes SET attempts=attempts+1 WHERE user_id=?').run(user.id);
      return res.status(400).json({ error: '验证码无效或已过期，请重新获取' });
    }
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = db.prepare('UPDATE users SET email=? WHERE id=? AND email=? AND password_hash=?').run(email, user.id, user.email, user.password_hash);
      if (!result.changes) throw new Error('账号状态已更改，请重新登录');
      db.prepare('DELETE FROM email_changes WHERE user_id=?').run(user.id);
      db.prepare('DELETE FROM sessions WHERE user_id=?').run(user.id);
      db.exec('COMMIT');
    } catch { db.exec('ROLLBACK'); return res.status(409).json({ error: '邮箱已被使用，或账号状态发生变化，请重新操作' }); }
    res.json({ user: setSession(req, res, { ...user, email }), message: '邮箱已更换，请使用新邮箱登录' });
  });
  return () => { passwordAttempts.clear(); };
}
