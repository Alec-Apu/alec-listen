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

async function harness(mailTransport) {
  const app = express(); app.use(express.json());
  const mediaDirectory = mkdtempSync(path.join(tmpdir(), 'alec-account-test-'));
  const auth = configureAuth(app, ':memory:', { mailTransport, mediaDirectory });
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
