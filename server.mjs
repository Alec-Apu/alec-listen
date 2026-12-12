import express from 'express';
import { createServer } from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import { configureAuth } from './auth.mjs';
import { playlistIdFromInput } from './playlist-input.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.PORT || 8789);
const apiBase = process.env.QQ_API_URL || 'https://qqapi.alecapu.com';
const apiAuth = 'Basic ' + Buffer.from(`${process.env.QQ_API_USER || 'Alec'}:${process.env.QQ_API_PASSWORD || ''}`).toString('base64');
if (!process.env.QQ_API_PASSWORD) throw new Error('请在 .env 设置 QQ_API_PASSWORD');
const basePath = (process.env.BASE_PATH || '').replace(/\/$/, '');
const app = express();
app.set('trust proxy', 'loopback');
app.disable('x-powered-by');
app.use(express.json({ limit: '8kb' }));
app.use((req, res, next) => {
  res.set('Referrer-Policy', 'same-origin');
  res.set('X-Content-Type-Options', 'nosniff');
  if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && req.headers.origin) {
    let host;
    try { host = new URL(req.headers.origin).host; } catch { return res.sendStatus(403); }
    if (host !== req.headers.host) return res.sendStatus(403);
  }
  next();
});

fs.mkdirSync(path.join(root, 'data'), { recursive: true });
const auth = configureAuth(app, path.join(root, 'data', 'accounts.sqlite3'));
const rates = new Map();
app.use('/api', (req, res, next) => {
  const now = Date.now();
  const key = req.ip;
  const previous = rates.get(key);
  const item = previous && now - previous.time < 60_000 ? previous : { time: now, count: 0 };
  rates.set(key, item);
  if (++item.count > 180) return res.status(429).json({ error: '操作太频繁，请稍后重试' });
  next();
});

const cache = new Map();
const inflight = new Map();
async function upstream(route, ttl = 60_000) {
  const stored = cache.get(route);
  if (stored && stored.until > Date.now()) return stored.value;
  if (inflight.has(route)) return inflight.get(route);
  const task = (async () => {
    const response = await fetch(apiBase + route, { headers: { Authorization: apiAuth }, signal: AbortSignal.timeout(20_000) });
    if (!response.ok) throw new Error(response.status === 429 ? '音源请求较多，请稍后重试' : '音源服务暂时不可用');
    const data = await response.json();
    if (data.code !== 0) throw new Error('音源服务未能返回结果');
    cache.set(route, { value: data.data, until: Date.now() + ttl });
    return data.data;
  })().finally(() => inflight.delete(route));
  inflight.set(route, task);
  return task;
}
function validMid(value) { return typeof value === 'string' && /^[a-zA-Z0-9]{5,40}$/.test(value); }
function normalize(song) {
  return {
    mid: song.mid, title: song.title || song.name || '未命名歌曲',
    artist: (song.singer || []).map(s => s.name).join(' / ') || '未知歌手',
    album: song.album?.name || '', albumMid: song.album?.mid || '',
    cover: song.album?.mid ? `https://y.gtimg.cn/music/photo_new/T002R300x300M000${encodeURIComponent(song.album.mid)}.jpg` : basePath + '/assets/avatar.png',
    duration: Number(song.interval) || 0, mediaMid: song.file?.media_mid || '', songType: Number(song.type) || 0,
  };
}
const tracks = new Map();
function remember(songs) {
  const result = songs.filter(s => validMid(s.mid)).map(normalize);
  for (const song of result) tracks.set(song.mid, song);
  while (tracks.size > 4000) tracks.delete(tracks.keys().next().value);
  return result;
}
async function getTrack(mid) {
  if (!validMid(mid)) throw new Error('歌曲编号无效');
  if (tracks.has(mid)) return tracks.get(mid);
  const data = await upstream('/song/query_song?value=' + encodeURIComponent(mid));
  const candidates = Array.isArray(data) ? data : (data.tracks || data.song_list || data.data || [data]);
  const song = candidates.find?.(s => s.mid === mid);
  if (!song) throw new Error('未找到歌曲，请重新搜索后添加');
  return remember([song])[0];
}
async function resolveAudio(mid) {
  const song = await getTrack(mid);
  const params = new URLSearchParams();
  if (song.mediaMid) params.set('media_mid', song.mediaMid);
  params.set('song_type', String(song.songType));
  const data = await upstream(`/song/${mid}/url?${params}`, 5 * 60_000);
  const file = data.data?.find(s => s.purl && s.result === 0 && !s.ekey);
  if (!file) throw new Error('当前账号没有这首歌的播放或下载权限，请选择其他歌曲');
  const cdn = await upstream('/song/get_cdn_dispatch', 30 * 60_000);
  const base = cdn.sip?.find(s => s.startsWith('https://'));
  if (!base || file.purl.startsWith('//') || /^[a-z]+:/i.test(file.purl)) throw new Error('音源地址不可用');
  const url = new URL(file.purl, base);
  if (url.protocol !== 'https:' || !/(^|\.)(qq\.com|qqmusic\.qq\.com)$/.test(url.hostname)) throw new Error('音源地址不可用');
  return { url: url.href, song, filename: `${song.artist} - ${song.title}.mp3` };
}
app.get('/api/health', (req, res) => res.json({ ok: true }));
let dailyPlaylists;
app.get('/api/recommend/playlists', async (req, res) => {
  const date = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' });
  if (dailyPlaylists?.date !== date) {
    const data = await upstream('/recommend/get_recommend_songlist?page=1&num=24', 600_000);
    const playlists = (data.songlists || []).filter(p => /^\d{1,20}$/.test(String(p.id))).map(p => ({ id: String(p.id), title: p.title, cover: String(p.picurl || '').replace(/^http:/, 'https:'), artist: p.creator_nick || '', count: p.songnum }));
    if (!playlists.length) throw new Error('今日歌单暂不可用，请稍后再试');
    dailyPlaylists = { date, playlists };
  }
  res.json(dailyPlaylists);
});
app.get('/api/discover', async (req, res) => {
  const data = await upstream('/recommend/get_recommend_newsong', 10 * 60_000);
  res.json({ songs: remember(data.songs || []).slice(0, 24) });
});
app.get('/api/search', async (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 1500);
  if (!q) return res.json({ songs: [], nextPage: -1, total: 0 });
  const page = Math.max(1, Math.min(100, Number(req.query.page) || 1));
  const playlist = req.query.type === 'playlist';
  const playlistId = playlistIdFromInput(q);
  if (playlistId) {
    const data = await upstream('/songlist/' + playlistId + '/detail?num=100&page=1');
    const info = data.info || {};
    return res.json({ playlists: [{ id: playlistId, title: info.title || 'QQ 音乐歌单', cover: String(info.picurl || '').replace(/^http:/, 'https:'), artist: info.creator?.nick || '', count: data.total || data.songs?.length || 0 }], nextPage: -1, total: 1, directPlaylist: true });
  }
  try {
    const data = await upstream('/search/search_by_type?' + new URLSearchParams({ keyword: q, search_type: playlist ? '3' : '0', num: '24', page: String(page), highlight: 'false' }));
    res.json(playlist ? { playlists: (data.songlist || []).map(p => ({ id: String(p.id), title: p.title, cover: String(p.picurl || '').replace(/^http:/, 'https:'), artist: p.nickname || '', count: p.songnum })), nextPage: data.nextpage, total: data.total_num } : { songs: remember(data.song || []), nextPage: data.nextpage, total: data.total_num });
  } catch (error) {
    if (playlist) throw error;
    const data = await upstream('/search/quick_search?keyword=' + encodeURIComponent(q));
    const songs = (await Promise.all((data.song?.itemlist || []).slice(0, 8).map(async s => {
      try { return await getTrack(s.mid); } catch { return null; }
    }))).filter(Boolean);
    res.json({ songs, nextPage: -1, total: songs.length });
  }
});
app.get('/api/playlists/:id', async (req, res) => {
  if (!/^\d{1,20}$/.test(req.params.id)) return res.status(400).json({ error: '歌单编号无效' });
  const page = Math.max(1, Math.min(100, Number(req.query.page) || 1));
  const data = await upstream('/songlist/' + req.params.id + '/detail?' + new URLSearchParams({ num: '100', page: String(page) }));
  res.json({ title: data.info?.title || '歌单', songs: remember(data.songs || []), total: data.total, nextPage: data.hasmore ? page + 1 : -1 });
});
app.get('/api/lyrics/:mid', async (req, res) => {
  const { mid } = req.params;
  if (!validMid(mid)) return res.status(400).json({ error: '歌曲编号无效' });
  const data = await upstream(`/song/${mid}/lyric`, 600_000);
  res.json({ lyric: data?.lyric || '' });
});
app.get('/api/audio/:mid', async (req, res) => {
  const audio = await resolveAudio(req.params.mid);
  res.set('Cache-Control', 'no-store').json({ url: audio.url });
});
let activeDownloads = 0;
app.get('/api/download/:mid', async (req, res, next) => {
  if (activeDownloads >= 3) return res.status(429).json({ error: '下载任务较多，请稍后重试' });
  activeDownloads++;
  const controller = new AbortController();
  res.on('close', () => controller.abort());
  try {
    const audio = await resolveAudio(req.params.mid);
    const response = await fetch(audio.url, { signal: controller.signal });
    if (!response.ok || !response.body) throw new Error('下载失败，请稍后重试');
    const length = Number(response.headers.get('content-length'));
    if (length > 100 * 1024 * 1024) throw new Error('音频文件过大');
    res.set('Content-Type', 'audio/mpeg');
    res.set('Content-Disposition', `attachment; filename="audio.mp3"; filename*=UTF-8''${encodeURIComponent(audio.filename)}`);
    if (length) res.set('Content-Length', String(length));
    await pipeline(Readable.fromWeb(response.body), res);
  } catch (error) {
    if (!res.headersSent && !res.destroyed) next(error);
  } finally { activeDownloads--; }
});

const rooms = new Map();
const roomFile = path.join(root, 'data', 'rooms.json');
fs.mkdirSync(path.dirname(roomFile), { recursive: true });
if (fs.existsSync(roomFile)) {
  for (const room of JSON.parse(fs.readFileSync(roomFile, 'utf8'))) {
    if (Date.now() - room.updatedAt < 86_400_000) {
      room.playing = false;
      room.at = Date.now();
      rooms.set(room.id, room);
      for (const song of room.queue) tracks.set(song.mid, song);
    }
  }
}
let saveTimer;
function saveRooms() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    fs.writeFileSync(roomFile + '.tmp', JSON.stringify([...rooms.values()]), { mode: 0o600 });
    fs.renameSync(roomFile + '.tmp', roomFile);
  }, 100);
}
function secret() { return randomBytes(24).toString('base64url'); }
function equal(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
app.post('/api/rooms', (req, res) => {
  if (rooms.size >= 200) return res.status(503).json({ error: '房间已满，请稍后重试' });
  const room = { id: randomBytes(9).toString('base64url'), invite: secret(), hostKey: secret(), queue: [], index: -1, playing: false, position: 0, at: Date.now(), updatedAt: Date.now(), revision: 0 };
  room.ownerId = auth.getUser(req)?.id || null;
  rooms.set(room.id, room); saveRooms();
  res.json({ id: room.id, invite: room.invite, hostKey: room.hostKey });
});
app.use(express.static(path.join(root, 'public'), { etag: true }));
app.use('/api', (error, req, res, next) => {
  if (res.headersSent) return next(error);
  res.status(502).json({ error: error.message || '服务暂时不可用' });
});
const mountedApp = express();
if (basePath) mountedApp.get(basePath, (req, res, next) => {
  if (req.path === basePath) return res.redirect(308, basePath + '/');
  next();
});
mountedApp.use(basePath || '/', app);
const server = createServer(mountedApp);
const wss = new WebSocketServer({ noServer: true, maxPayload: 8192 });
server.on('upgrade', (req, socket, head) => {
  let url;
  try { url = new URL(req.url, 'http://localhost'); } catch { socket.destroy(); return; }
  let originHost;
  try { originHost = req.headers.origin ? new URL(req.headers.origin).host : req.headers.host; }
  catch { socket.destroy(); return; }
  if (url.pathname !== basePath + '/ws' || originHost !== req.headers.host) { socket.destroy(); return; }
  wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req));
});
function peers(room) { return [...wss.clients].filter(s => s.room === room && s.readyState === WebSocket.OPEN); }
function roomState(room) {
  return { id: room.id, queue: room.queue, index: room.index, playing: room.playing, position: room.position, at: room.at, revision: room.revision, serverTime: Date.now(), members: peers(room).map(s => ({ name: s.displayName, host: s.isHost })) };
}
function send(ws, value) { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(value)); }
function broadcast(room) {
  for (const ws of peers(room)) send(ws, { type: 'state', state: roomState(room), isHost: ws.isHost });
}
function update(room) { room.revision++; room.updatedAt = Date.now(); saveRooms(); broadcast(room); }
wss.on('connection', (ws, request) => {
  ws.alive = true; ws.messages = 0; ws.since = Date.now(); ws.chain = Promise.resolve();
  const joinTimeout = setTimeout(() => { if (!ws.room) ws.close(1008, 'Join required'); }, 10_000);
  ws.on('pong', () => { ws.alive = true; });
  ws.on('message', bytes => {
    ws.chain = ws.chain.then(async () => {
      const user = auth.getUser(request);
      if (Date.now() - ws.since > 60_000) { ws.messages = 0; ws.since = Date.now(); }
      if (++ws.messages > 120) { ws.close(1008, 'Too many messages'); return; }
      const message = JSON.parse(bytes.toString());
      if (message.type === 'ping') return send(ws, { type: 'pong', sent: message.sent, serverTime: Date.now() });
      if (message.type === 'join') {
        if (ws.room) throw new Error('已经加入房间');
        const room = rooms.get(message.id);
        if (!room || !equal(message.invite, room.invite)) throw new Error('邀请链接无效或房间已过期');
        if (peers(room).length >= 12) throw new Error('房间已满，最多 12 人');
        ws.room = room; ws.isHost = room.ownerId ? user?.id === room.ownerId : equal(message.hostKey, room.hostKey);
        if (ws.isHost && peers(room).some(s => s !== ws && s.isHost)) { ws.isHost = false; }
        ws.displayName = user?.name || String(message.name || '游客').trim().slice(0, 24) || '游客';
        clearTimeout(joinTimeout); room.updatedAt = Date.now(); broadcast(room); return;
      }
      const room = ws.room;
      if (!room) throw new Error('请先加入房间');
      if (message.type === 'addMany') {
        if (!Array.isArray(message.mids) || !message.mids.length || message.mids.length > 100) throw new Error('一次最多添加 100 首歌曲');
        if (room.queue.length + message.mids.length > 100) throw new Error('房间队列最多 100 首，请先移除部分歌曲');
        const additions = await Promise.all(message.mids.map(getTrack));
        if (room.queue.length + additions.length > 100) throw new Error('播放队列已满');
        const start = room.queue.length; room.queue.push(...additions);
        if (message.play || room.index < 0) { room.index = start; room.position = 0; room.at = Date.now(); }
        if (message.play) room.playing = true;
        update(room); return;
      }
      if (message.type === 'add') {
        if (room.queue.length >= 100) throw new Error('播放队列已满');
        const track = await getTrack(message.mid);
        room.queue.push(track);
        if (room.index < 0) { room.index = 0; room.position = 0; room.at = Date.now(); }
        update(room); return;
      }
      if (message.type === 'next' && message.revision !== undefined && message.revision !== room.revision) return;
      const now = Date.now();
      const track = room.queue[room.index];
      if (message.type === 'play' && track) {
        if (!room.playing) { room.playing = true; room.at = now; update(room); }
      } else if (message.type === 'pause') {
        if (room.playing) { room.position += (now - room.at) / 1000; room.playing = false; room.at = now; update(room); }
      } else if (message.type === 'seek' && track && Number.isFinite(message.position)) {
        room.position = Math.max(0, Math.min(track.duration || 86_400, message.position)); room.at = now; update(room);
      } else if (['next', 'previous', 'select'].includes(message.type)) {
        const index = message.type === 'select' ? Number(message.index) : room.index + (message.type === 'next' ? 1 : -1);
        if (!Number.isInteger(index) || index < 0 || index >= room.queue.length) {
          if (message.type === 'next' && track) { room.playing = false; room.position = 0; room.at = now; update(room); }
          return;
        }
        room.index = index; room.position = 0; room.at = now; update(room);
      } else if (message.type === 'remove') {
        const index = Number(message.index);
        if (!Number.isInteger(index) || index < 0 || index >= room.queue.length) return;
        room.queue.splice(index, 1);
        if (index < room.index) room.index--;
        else if (index === room.index) { room.index = Math.min(room.index, room.queue.length - 1); room.position = 0; room.at = now; }
        if (!room.queue.length) { room.index = -1; room.playing = false; }
        update(room);
      }
    }).catch(error => send(ws, { type: 'error', error: error instanceof SyntaxError ? '消息格式无效' : error.message }));
  });
  ws.on('close', () => {
    clearTimeout(joinTimeout);
    if (ws.room) broadcast(ws.room);
  });
  ws.on('error', () => {});
});
setInterval(() => {
  for (const ws of wss.clients) { if (!ws.alive) ws.terminate(); else { ws.alive = false; ws.ping(); } }
  for (const [id, room] of rooms) if (Date.now() - room.updatedAt > 86_400_000 && !peers(room).length) { rooms.delete(id); saveRooms(); }
  for (const [key, item] of rates) if (Date.now() - item.time > 60_000) rates.delete(key);
  for (const [key, item] of cache) if (Date.now() > item.until) cache.delete(key);
}, 30_000).unref();
server.listen(port, process.env.HOST || '127.0.0.1', () => console.log(`Alec Listen http://${process.env.HOST || '127.0.0.1'}:${port}`));
