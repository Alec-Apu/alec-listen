import { test, expect } from '@playwright/test';
import { WebSocket } from 'ws';
import { DatabaseSync } from 'node:sqlite';
import { randomBytes, createHash } from 'node:crypto';

function verifiedTestSession() {
  // Only seed the local test database. Registration behavior is tested separately.
  const db = new DatabaseSync('data/accounts.sqlite3');
  const id = 'browser-test-' + randomBytes(8).toString('hex');
  const token = randomBytes(32).toString('base64url');
  db.prepare('INSERT INTO users VALUES (?,?,?,?,?,?)').run(id, id + '@example.com', '验证听友', 'test-only', 'test-only', Date.now());
  db.prepare('INSERT INTO sessions VALUES (?,?,?)').run(createHash('sha256').update(token).digest('hex'), id, Date.now() + 3_600_000);
  db.close(); return token;
}
async function loginContext(context) {
  await context.addCookies([{ name: 'alec_session', value: verifiedTestSession(), domain: '127.0.0.1', path: '/', httpOnly: true, sameSite: 'Lax' }]);
}
test.afterAll(() => {
  const db = new DatabaseSync('data/accounts.sqlite3');
  db.exec("DELETE FROM playlist_favorites WHERE user_id IN (SELECT id FROM users WHERE id LIKE 'browser-test-%'); DELETE FROM favorites WHERE user_id IN (SELECT id FROM users WHERE id LIKE 'browser-test-%'); DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE id LIKE 'browser-test-%'); DELETE FROM users WHERE id LIKE 'browser-test-%';");
  db.close();
});

test('发现页在桌面和手机显示真实歌曲且不横向溢出', async ({ page }) => {
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  for (const size of [{ width: 1440, height: 1040 }, { width: 390, height: 844 }, { width: 320, height: 740 }]) {
    await page.setViewportSize(size);
    await page.goto('/');
    await expect(page.locator('.song-card').first()).toBeVisible({ timeout: 30_000 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.waitForFunction(() => [...document.querySelectorAll('.song-cover img')].slice(0, 4).every(img => img.complete));
    if (size.width < 760) {
      const bounds = await page.locator('.mobile-nav').boundingBox();
      expect(bounds.y).toBeGreaterThan(size.height - 100);
      await expect(page.locator('#roomButton')).toBeVisible();
    }
    await page.screenshot({ path: `test-results/discover-${size.width}.png`, fullPage: size.width === 1440 });
  }
  expect(errors).toEqual([]);
});

test('收藏可持久化，API 密码不出现在页面中', async ({ page }) => {
  await page.goto('/');
  await page.locator('.song-card').first().getByRole('button', { name: '喜欢', exact: true }).click();
  await page.getByRole('button', { name: '我喜欢的', exact: true }).click();
  await expect(page.locator('.song-card')).toHaveCount(1);
  await page.reload();
  await page.getByRole('button', { name: '我喜欢的', exact: true }).click();
  await expect(page.locator('.song-card')).toHaveCount(1);
  expect(await page.content()).not.toContain('QQ_API_PASSWORD');
});

function connect(cookie = 'alec_session=' + verifiedTestSession()) {
  return new Promise(resolve => {
    const socket = new WebSocket('ws://127.0.0.1:8789/ws', { origin: 'http://127.0.0.1:8789', headers: { Cookie: cookie } });
    const messages = [];
    socket.on('message', value => messages.push(JSON.parse(value.toString())));
    socket.on('open', () => resolve({ socket, messages }));
  });
}
async function waitFor(client, predicate) {
  await expect.poll(() => client.messages.some(predicate), { timeout: 25_000 }).toBe(true);
  return client.messages.findLast(predicate);
}
const send = (client, message) => client.socket.send(JSON.stringify(message));

test('房主与游客同步队列、播放和进度，游客可以共同控制', async ({ request }) => {
  const hostCookie = 'alec_session=' + verifiedTestSession();
  const created = await request.post('/api/rooms', { data: {}, headers: { Cookie: hostCookie } });
  const room = await created.json();
  const songs = await (await request.get('/api/discover')).json();
  const host = await connect(hostCookie), friend = await connect('');
  try {
    send(host, { type: 'join', ...room, name: '房主' });
    await waitFor(host, m => m.type === 'state' && m.isHost);
    send(friend, { type: 'join', id: room.id, invite: room.invite, name: '好友' });
    await waitFor(friend, m => m.type === 'state' && m.state.members.length === 2);
    send(friend, { type: 'add', mid: songs.songs[0].mid });
    await waitFor(host, m => m.type === 'state' && m.state.queue.length === 1);
    send(host, { type: 'play' });
    await waitFor(friend, m => m.type === 'state' && m.state.playing);
    send(host, { type: 'seek', position: 30 });
    await waitFor(friend, m => m.type === 'state' && m.state.position === 30);
    send(friend, { type: 'pause' });

    await waitFor(friend, m => m.type === 'state' && !m.state.playing && m.state.position >= 30);
    expect(friend.messages.some(m => m.type === 'state' && ('hostKey' in m.state || 'invite' in m.state))).toBe(false);
  } finally { host.socket.close(); friend.socket.close(); }
});

test('无效房间邀请被拒绝', async () => {
  const client = await connect();
  try {
    send(client, { type: 'join', id: 'not-a-room', invite: 'invalid' });
    await waitFor(client, m => m.type === 'error' && m.error.includes('无效'));
  } finally { client.socket.close(); }
});

test('真实搜索、浏览器播放、音频下载', async ({ page }) => {
  await page.goto('/');
  await page.locator('#searchInput').fill('成都');
  await page.locator('#searchForm').getByRole('button', { name: '搜索', exact: true }).click();
  await expect(page.locator('#sectionTitle')).toHaveText('搜索 · 成都');
  await expect(page.locator('.song-card').first()).toBeVisible({ timeout: 30_000 });
  await page.locator('.song-title').first().click();
  await expect.poll(() => page.locator('audio').evaluate(a => !a.paused && a.currentTime > 0), { timeout: 30_000 }).toBe(true);
  const downloadEvent = page.waitForEvent('download', { timeout: 30_000 });
  await page.locator('#downloadCurrent').click();
  const download = await downloadEvent;
  expect(download.suggestedFilename()).toMatch(/\.mp3$/);
  expect(await download.failure()).toBeNull();
  await page.locator('#togglePlay').click();
  await expect.poll(() => page.locator('audio').evaluate(a => a.paused)).toBe(true);
});

test('邀请链接可让第二台浏览器加入并同步实际音频', async ({ browser }) => {
  const context1 = await browser.newContext(), context2 = await browser.newContext();
  const host = await context1.newPage(), friend = await context2.newPage();
  try {
    await loginContext(context1); await loginContext(context2);
    await host.goto('/');
    await host.getByRole('button', { name: '一起听', exact: true }).click();
    await host.locator('#displayName').fill('Alec');
    await host.locator('#confirmRoom').click();
    await expect(host.locator('#roomStatus')).toContainText('已连接');
    await friend.goto(host.url());
    await friend.locator('#displayName').fill('好友');
    await friend.locator('#confirmRoom').click();
    await expect(host.locator('#roomStatus')).toContainText('2 人');
    await friend.locator('.song-title').first().click();
    await expect(host.locator('#queueCount')).toHaveText('1');
    await expect.poll(() => host.locator('audio').evaluate(a => a.readyState >= 1), { timeout: 30_000 }).toBe(true);
    await expect.poll(() => friend.locator('audio').evaluate(a => a.readyState >= 1), { timeout: 30_000 }).toBe(true);
    await host.locator('#enableRoomAudio').click();
    await friend.locator('#enableRoomAudio').click();
    await host.locator('#togglePlay').click();
    await expect.poll(() => friend.locator('audio').evaluate(a => !a.paused && a.currentTime > 0), { timeout: 15_000 }).toBe(true);
    const hostTime = await host.locator('audio').evaluate(a => a.currentTime);
    const friendTime = await friend.locator('audio').evaluate(a => a.currentTime);
    expect(Math.abs(hostTime - friendTime)).toBeLessThan(2);
    await expect(friend.locator('#togglePlay')).toBeEnabled();
    await friend.locator('#togglePlay').click();
    await expect.poll(() => host.locator('audio').evaluate(a => a.paused)).toBe(true);
    await expect.poll(() => friend.locator('audio').evaluate(a => a.paused)).toBe(true);
    await host.screenshot({ path: 'test-results/together-ready.png' });
  } finally { await context1.close(); await context2.close(); }
});

test('游客可创建和加入房间，邀请链接复制需要登录', async ({ page, request }) => {
  await page.goto('/');
  await page.locator('#roomButton').click();
  await expect(page.locator('#roomDialog')).toBeVisible();
  await expect(page.locator('#authDialog')).not.toBeVisible();
  await page.locator('#confirmRoom').click();
  await expect(page.locator('#roomStatus')).toContainText('已连接');
  await page.locator('#copyInvite').click();
  await expect(page.locator('#authDialog')).toBeVisible();
  expect((await request.post('/api/rooms', { data: {} })).status()).toBe(200);
});

test('歌单搜索打开详情并播放全部歌曲', async ({ page, request }) => {
  const result = await (await request.get('/api/search?q=周杰伦&type=playlist')).json();
  expect(result.playlists.length).toBeGreaterThan(0);
  const detail = await (await request.get('/api/playlists/' + result.playlists[0].id)).json();
  expect(detail.songs.length).toBeGreaterThan(0);
  await page.goto('/');
  await page.locator('#searchInput').fill('周杰伦');
  await page.locator('#searchForm').getByRole('button', { name: '搜索', exact: true }).click();
  await page.locator('#searchTypes').getByRole('button', { name: '歌单', exact: true }).click();
  await expect(page.locator('.song-title').first()).toBeVisible({timeout:30000});
  await page.locator('.song-title').first().click();
  await expect(page.locator('#playAll')).toBeVisible();
  await expect(page.locator('.song-meta').first()).toBeVisible({timeout:30000});
  await page.locator('#playAll').click();
  await expect(page.locator('#queueCount')).not.toHaveText('0');
  await page.screenshot({path:'test-results/playlist-songs.png'});
});

test('个人中心保存名称、头像和主题，支持静音循环视频背景', async ({ page }) => {
  await loginContext(page.context());
  await page.goto('/');
  await page.locator('.account-button').click();
  await expect(page.locator('#profileDialog')).toBeVisible();
  await page.locator('#profileName').fill('个人中心测试');
  await page.locator('#profileForm').getByRole('button', { name: '保存名称' }).click();
  await expect(page.locator('#profileNameLabel')).toHaveText('个人中心测试');
  await page.locator('#avatarFile').setInputFiles('public/assets/avatar.png');
  await expect(page.locator('#profileFeedback')).toHaveText('头像已更新');
  await expect(page.locator('.account-button img')).toHaveCount(1);
  await page.locator('[data-profile-section="appearance"]').click();
  await page.locator('input[name="profileTheme"][value="light"]').check();
  await expect(page.locator('#profileFeedback')).toHaveText('主题已保存');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await page.locator('#backgroundFile').setInputFiles('public/assets/background2.jpg');
  await expect(page.locator('#profileFeedback')).toHaveText('背景已更新');
  await page.screenshot({ path: 'test-results/profile-light.png' });
  const bytes = await page.evaluate(async () => {
    const canvas = document.createElement('canvas'); canvas.width = 160; canvas.height = 90;
    const context = canvas.getContext('2d'); context.fillStyle = '#819ac8'; context.fillRect(0, 0, 160, 90);
    const stream = canvas.captureStream(10); const recorder = new MediaRecorder(stream, { mimeType: 'video/webm' });
    const chunks = [];
    const done = new Promise(resolve => { recorder.ondataavailable = event => chunks.push(event.data); recorder.onstop = async () => resolve([...new Uint8Array(await new Blob(chunks).arrayBuffer())]); });
    recorder.start(); await new Promise(resolve => setTimeout(resolve, 400)); recorder.stop();
    const result = await done; stream.getTracks().forEach(track => track.stop()); return result;
  });
  await page.locator('#backgroundFile').setInputFiles({ name: 'background.webm', mimeType: 'video/webm', buffer: Buffer.from(bytes) });
  await expect(page.locator('#profileFeedback')).toHaveText('背景已更新');
  await expect(page.locator('#wallpaper video')).toHaveCount(1);
  expect(await page.locator('#wallpaper video').evaluate(video => video.loop && video.muted && video.playsInline)).toBe(true);
  await page.locator('input[name="profileTheme"][value="dark"]').check();
  await expect(page.locator('#profileFeedback')).toHaveText('主题已保存');
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect(page.locator('.account-button')).toHaveText('个人中心测试');
  await expect(page.locator('#wallpaper video')).toHaveCount(1);
  await page.locator('.account-button').click();
  await page.locator('[data-profile-section="appearance"]').click();
  await page.screenshot({ path: 'test-results/profile-dark.png' });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: 'test-results/profile-mobile.png' });
  const box = await page.locator('#profileDialog').boundingBox();
  expect(box.width).toBeLessThanOrEqual(390);
  expect(await page.locator('#profileDialog').evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  await page.locator('#resetBackground').click();
  await expect(page.locator('#profileFeedback')).toHaveText('已恢复默认随机壁纸');
  await expect(page.locator('#wallpaper video')).toHaveCount(0);
  await page.locator('[data-profile-section="security"]').click();
  await expect(page.locator('#emailForm')).toBeVisible();
  await expect(page.locator('#passwordForm')).toBeAttached();
});

test('账号收藏跨浏览器同步、切换账号隔离，游客收藏可手动导入', async ({ browser, request }) => {
  const accountCookie = verifiedTestSession();
  const contexts = await Promise.all([browser.newContext(), browser.newContext(), browser.newContext()]);
  const cookie = { name: 'alec_session', value: accountCookie, domain: '127.0.0.1', path: '/', httpOnly: true, sameSite: 'Lax' };
  await contexts[0].addCookies([cookie]); await contexts[1].addCookies([cookie]); await loginContext(contexts[2]);
  try {
    const [one, two, other] = await Promise.all(contexts.map(c => c.newPage()));
    await one.goto('/'); await expect(one.locator('.song-card').first()).toBeVisible();
    await one.locator('.song-card').first().getByRole('button', { name: '喜欢', exact: true }).click();
    await expect(one.locator('.song-card').first().getByRole('button', { name: '取消喜欢', exact: true })).toBeVisible();
    await two.goto('/'); await two.getByRole('button', { name: '我喜欢的', exact: true }).click();
    await expect(two.locator('.song-card')).toHaveCount(1);
    await other.goto('/'); await other.getByRole('button', { name: '我喜欢的', exact: true }).click();
    await expect(other.locator('.song-card')).toHaveCount(0);
    await two.locator('.song-card').first().getByRole('button', { name: '取消喜欢', exact: true }).click();
    await expect(two.locator('.song-card')).toHaveCount(0);
    await one.getByRole('button', { name: '我喜欢的', exact: true }).click();
    await expect(one.locator('.song-card')).toHaveCount(0);
    const song = (await (await request.get('/api/discover')).json()).songs[0];
    await one.evaluate(song => localStorage.setItem('alec-favorites', JSON.stringify([song])), song);
    await one.reload(); await one.getByRole('button', { name: '我喜欢的', exact: true }).click();
    await expect(one.locator('.song-card')).toHaveCount(0);
    await one.setViewportSize({ width: 390, height: 844 });
    expect(await one.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await one.getByRole('button', { name: '导入本机游客收藏', exact: true }).click();
    await expect(one.locator('.song-card')).toHaveCount(1);
    await two.reload(); await two.getByRole('button', { name: '我喜欢的', exact: true }).click();
    await expect(two.locator('.song-card')).toHaveCount(1);
    await one.locator('.account-button').click(); await one.locator('#profileLogout').click();
    await expect(one.locator('.account-button')).toHaveText('登录');
    await expect(one.locator('.song-card')).toHaveCount(1);
    expect(await one.evaluate(() => JSON.parse(localStorage.getItem('alec-favorites')).length)).toBe(1);
  } finally { await Promise.all(contexts.map(c => c.close())); }
});

test('每日推荐歌单与收藏歌单入口，游客收藏刷新保留',async({page,request})=>{
 const first=await (await request.get('/api/recommend/playlists')).json();const again=await (await request.get('/api/recommend/playlists')).json();expect(first.playlists.length).toBeGreaterThan(0);expect(again).toEqual(first);
 await page.goto('/');await page.locator('#discoverTypes').getByRole('button',{name:'每日推荐歌单',exact:true}).click();
 await expect(page.getByRole('button',{name:'收藏歌单',exact:true}).first()).toBeVisible({timeout:30000});await page.getByRole('button',{name:'收藏歌单',exact:true}).first().click();
 await expect(page.getByRole('button',{name:'取消收藏歌单',exact:true}).first()).toBeVisible();
 await page.getByRole('button',{name:'我喜欢的',exact:true}).click();await page.locator('#collectionTypes').getByRole('button',{name:'收藏歌单',exact:true}).click();await expect(page.locator('.song-card')).toHaveCount(1);
 await page.reload();await page.getByRole('button',{name:'我喜欢的',exact:true}).click();await page.locator('#collectionTypes').getByRole('button',{name:'收藏歌单',exact:true}).click();await expect(page.locator('.song-card')).toHaveCount(1);
 await page.locator('.song-title').first().click();await expect(page.locator('#savePlaylist')).toHaveText('取消收藏歌单');await expect(page.locator('.song-meta').first()).toBeVisible();
 await page.locator('#savePlaylist').click();await expect(page.locator('#savePlaylist')).toHaveText('收藏歌单');
 await page.setViewportSize({width:390,height:844});expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
});

test('账号歌单收藏在另一浏览器可读且游客退出隔离',async({browser})=>{
 const token=verifiedTestSession();const a=await browser.newContext(),b=await browser.newContext();
 try{
 for(const c of [a,b])await c.addCookies([{name:'alec_session',value:token,domain:'127.0.0.1',path:'/'}]);
 const p=await a.newPage();await p.goto('/');await p.locator('#searchInput').fill('4756780495');await p.locator('#searchForm button').click();await expect(p.locator('#savePlaylist')).toHaveText('收藏歌单',{timeout:30000});await p.locator('#savePlaylist').click();await expect(p.locator('#savePlaylist')).toHaveText('取消收藏歌单');
 const q=await b.newPage();await q.goto('/');await q.getByRole('button',{name:'我喜欢的',exact:true}).click();await q.locator('#collectionTypes').getByRole('button',{name:'收藏歌单',exact:true}).click();await expect(q.locator('.song-card')).toHaveCount(1);
 await q.locator('.account-button').click();await q.locator('#profileLogout').click();await q.getByRole('button',{name:'我喜欢的',exact:true}).click();await expect(q.locator('.song-card')).toHaveCount(0);
 }finally{await a.close();await b.close()}
});
