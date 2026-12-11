import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { configureAuth } from '../auth.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import sharp from 'sharp';

async function harness(mailTransport, databasePath = ':memory:') {
  const app = express(); app.use(express.json());
  const mediaDirectory = mkdtempSync(path.join(tmpdir(), 'alec-account-test-'));
  const auth = configureAuth(app, databasePath, { mailTransport, mediaDirectory });
  app.get('/protected', auth.requireUser, (req, res) => res.json({ user: req.user }));
  const server = createServer(app); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  return {
    async call(route, body, cookie) {
      const response = await fetch(base + route, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
      return { status: response.status, cookie: response.headers.get('set-cookie')?.split(';')[0], data: await response.json() };
    },
    async upload(route, buffer, name, cookie) {
      const form = new FormData(); form.append('file', new Blob([buffer]), name);
      const response = await fetch(base + route, { method: 'POST', headers: { Cookie: cookie }, body: form });
      return { status: response.status, data: await response.json() };
    },
    async close() { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); auth.close(); rmSync(mediaDirectory, { recursive: true, force: true }); },
  };
}

test('邮箱验证码注册、密码登录与注销会话', async () => {
  const sent = [];
  const h = await harness({ async sendMail(message) { sent.push(message); } });
  try {
    assert.equal((await h.call('/protected')).status, 401);
    const fields = { email: 'listener@example.com', name: '听友', password: 'test-password-2026' };
    assert.equal((await h.call('/api/auth/register', { ...fields, code: '123456' })).status, 400);
    assert.equal((await h.call('/api/auth/send-code', { email: fields.email })).status, 200);
    assert.equal((await h.call('/api/auth/send-code', { email: fields.email })).status, 429);
    const code = sent[0].text.match(/\b\d{6}\b/)[0];
    const registered = await h.call('/api/auth/register', { ...fields, code });
    assert.equal(registered.status, 201);
    assert.ok(registered.cookie);
    assert.equal(registered.data.user.email, fields.email);
    assert.equal('password_hash' in registered.data.user, false);
    assert.equal((await h.call('/protected', null, registered.cookie)).status, 200);
    assert.equal((await h.call('/api/auth/register', { ...fields, code })).status, 400);
    assert.equal((await h.call('/api/auth/login', { email: fields.email, password: 'incorrect-password' })).status, 401);
    assert.equal((await h.call('/api/auth/login', fields)).status, 200);
    assert.equal((await h.call('/api/auth/logout', {}, registered.cookie)).status, 200);
    assert.equal((await h.call('/protected', null, registered.cookie)).status, 401);
  } finally { await h.close(); }
});

test('验证码五次错误后不能再被使用', async () => {
  const sent = [];
  const h = await harness({ async sendMail(message) { sent.push(message); } });
  try {
    const fields = { email: 'limit@example.com', name: '听友', password: 'test-password-2026' };
    await h.call('/api/auth/send-code', { email: fields.email });
    for (let i = 0; i < 5; i++) assert.equal((await h.call('/api/auth/register', { ...fields, code: '000000' })).status, 400);
    const code = sent[0].text.match(/\b\d{6}\b/)[0];
    assert.equal((await h.call('/api/auth/register', { ...fields, code })).status, 400);
  } finally { await h.close(); }
});

test('未配置 SMTP 时禁止发送验证码及未验证注册', async () => {
  const h = await harness();
  try {
    assert.equal((await h.call('/api/auth/me')).data.registrationAvailable, false);
    assert.equal((await h.call('/api/auth/send-code', { email: 'nobody@example.com' })).status, 503);
    assert.equal((await h.call('/api/auth/register', { email: 'nobody@example.com', name: '未验证', password: 'test-password-2026', code: '123456' })).status, 400);
  } finally { await h.close(); }
});

test('个人资料与主题持久化，头像校验拒绝伪装文件', async () => {
  const sent = [];
  const h = await harness({ async sendMail(message) { sent.push(message); } });
  try {
    const fields = { email: 'profile@example.com', name: '原名称', password: 'test-password-2026' };
    await h.call('/api/auth/send-code', { email: fields.email });
    const code = sent[0].text.match(/\b\d{6}\b/)[0];
    const session = await h.call('/api/auth/register', { ...fields, code });
    assert.equal((await h.call('/api/account/profile', { name: '新名称' })).status, 401);
    assert.equal((await h.call('/api/account/profile', { name: '新名称' }, session.cookie)).data.user.name, '新名称');
    assert.equal((await h.call('/api/account/preferences', { theme: 'light' }, session.cookie)).data.user.theme, 'light');
    assert.equal((await h.call('/api/auth/me', null, session.cookie)).data.user.theme, 'light');
    assert.equal((await h.call('/api/account/preferences', { theme: 'invalid' }, session.cookie)).status, 400);
    assert.equal((await h.upload('/api/account/media/avatar', Buffer.from('<svg onload="alert(1)"></svg>'), 'photo.png', session.cookie)).status, 400);
    const png = await sharp({ create: { width: 24, height: 24, channels: 3, background: '#9daee5' } }).png().toBuffer();
    const avatar = await h.upload('/api/account/media/avatar', png, 'photo.png', session.cookie);
    assert.equal(avatar.status, 200);
    assert.match(avatar.data.user.avatar, /^\/media\/[a-f0-9]+\.webp$/);
    const background = await h.upload('/api/account/media/background', png, 'wallpaper.png', session.cookie);
    assert.equal(background.status, 200);
    assert.equal(background.data.user.backgroundType, 'image');
    assert.equal((await h.call('/api/account/preferences', { resetBackground: true }, session.cookie)).data.user.background, '');
  } finally { await h.close(); }
});

test('修改密码验证旧密码并撤销旧会话，邮箱更改必须验证新邮箱', async () => {
  const sent = [];
  const h = await harness({ async sendMail(message) { sent.push(message); } });
  try {
    const fields = { email: 'security@example.com', name: '账号安全', password: 'test-password-2026' };
    await h.call('/api/auth/send-code', { email: fields.email });
    const code = sent[0].text.match(/\b\d{6}\b/)[0];
    const registered = await h.call('/api/auth/register', { ...fields, code });
    const otherLogin = await h.call('/api/auth/login', fields);
    assert.equal((await h.call('/api/account/password', { currentPassword: 'wrong-password', newPassword: 'new-test-password' }, registered.cookie)).status, 400);
    const changed = await h.call('/api/account/password', { currentPassword: fields.password, newPassword: 'new-test-password' }, registered.cookie);
    assert.equal(changed.status, 200);
    assert.equal((await h.call('/protected', null, registered.cookie)).status, 401);
    assert.equal((await h.call('/protected', null, otherLogin.cookie)).status, 401);
    assert.equal((await h.call('/protected', null, changed.cookie)).status, 200);
    assert.equal((await h.call('/api/auth/login', fields)).status, 401);
    const body = { email: 'new-security@example.com', currentPassword: 'new-test-password' };
    assert.equal((await h.call('/api/account/email', { ...body, code: '123456' }, changed.cookie)).status, 400);
    assert.equal((await h.call('/api/account/email/code', body, changed.cookie)).status, 200);
    const emailCode = sent.at(-1).text.match(/\b\d{6}\b/)[0];
    const migrated = await h.call('/api/account/email', { ...body, code: emailCode }, changed.cookie);
    assert.equal(migrated.status, 200);
    assert.equal(migrated.data.user.email, body.email);
    assert.equal((await h.call('/protected', null, changed.cookie)).status, 401);
    assert.equal((await h.call('/protected', null, migrated.cookie)).status, 200);
    assert.equal((await h.call('/api/auth/login', { email: fields.email, password: body.currentPassword })).status, 401);
    assert.equal((await h.call('/api/auth/login', { email: body.email, password: body.currentPassword })).status, 200);
  } finally { await h.close(); }
});

test('收藏绑定账号、重复添加幂等、重启持久化且跨账号隔离', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'alec-favorites-test-'));
  const database = path.join(directory, 'accounts.sqlite3');
  const sent = [];
  let h = await harness({ async sendMail(message) { sent.push(message); } }, database);
  const first = { email: 'first@example.com', name: '听友一', password: 'test-password-2026' };
  const second = { ...first, email: 'second@example.com', name: '听友二' };
  const song = { mid: '0027oMO61wWi55', title: '测试歌曲', artist: '歌手', cover: 'javascript:alert(1)', duration: 180 };
  try {
    assert.equal((await h.call('/api/favorites')).status, 401);
    assert.equal((await h.call('/api/favorites', { action: 'add', song })).status, 401);
    const cookies = [];
    for (const account of [first, second]) {
      await h.call('/api/auth/send-code', { email: account.email });
      const code = sent.at(-1).text.match(/\b\d{6}\b/)[0];
      cookies.push((await h.call('/api/auth/register', { ...account, code })).cookie);
    }
    assert.equal((await h.call('/api/favorites', { action: 'add', song }, cookies[0])).data.songs.length, 1);
    assert.equal((await h.call('/api/favorites', { action: 'add', song }, cookies[0])).data.songs.length, 1);
    assert.equal((await h.call('/api/favorites', null, cookies[0])).data.songs[0].cover, '/assets/avatar.png');
    assert.equal((await h.call('/api/favorites', null, cookies[1])).data.songs.length, 0);
    await h.call('/api/favorites', { action: 'remove', mid: song.mid, user_id: 'other-account' }, cookies[1]);
    assert.equal((await h.call('/api/favorites', null, cookies[0])).data.songs.length, 1);
    const anotherSession = await h.call('/api/auth/login', first);
    assert.equal((await h.call('/api/favorites', null, anotherSession.cookie)).data.songs[0].mid, song.mid);
    assert.equal((await h.call('/api/favorites', { action: 'add', song: { mid: '../invalid', title: 'invalid' } }, cookies[0])).status, 400);
    await h.close(); h = await harness(null, database);
    assert.equal((await h.call('/api/favorites', null, anotherSession.cookie)).data.songs.length, 1);
    assert.equal((await h.call('/api/favorites', { action: 'remove', mid: song.mid }, cookies[0])).data.songs.length, 0);
    assert.equal((await h.call('/api/favorites', null, anotherSession.cookie)).data.songs.length, 0);
  } finally { await h.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('歌单收藏跨会话保存且不同账号隔离', async () => {
 const sent=[]; const h=await harness({async sendMail(m){sent.push(m)}});
 try {
  const cookies=[];
  for(const email of ['playlist1@example.com','playlist2@example.com']) { await h.call('/api/auth/send-code',{email});const code=sent.at(-1).text.match(/\b\d{6}\b/)[0];cookies.push((await h.call('/api/auth/register',{email,code,name:'听友',password:'test-password-2026'})).cookie); }
  const playlist={id:'4756780495',title:'收藏测试',cover:'https://qpic.y.qq.com/music_cover/test/300',count:100};
  assert.equal((await h.call('/api/playlist-favorites')).status,401);
  assert.equal((await h.call('/api/playlist-favorites',{action:'add',playlist},cookies[0])).data.playlists.length,1);
  assert.equal((await h.call('/api/playlist-favorites',{action:'add',playlist},cookies[0])).data.playlists.length,1);
  assert.equal((await h.call('/api/playlist-favorites',null,cookies[1])).data.playlists.length,0);
  await h.call('/api/playlist-favorites',{action:'remove',playlist},cookies[1]);
  assert.equal((await h.call('/api/playlist-favorites',null,cookies[0])).data.playlists[0].id,playlist.id);
  assert.equal((await h.call('/api/playlist-favorites',{action:'remove',playlist},cookies[0])).data.playlists.length,0);
 } finally {await h.close()}
});
