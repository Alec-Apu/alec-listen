import { setupLyrics } from './lyrics.js';
import { initializeProfile, applyAppearance } from './profile.js';
const $ = selector => document.querySelector(selector);
const baseURL = new URL('./', location.href);
const audio = $('#audio');
const navigation = document.querySelector('.navbar nav');
const mobileLayout = matchMedia('(max-width: 760px)');
function positionNavigation() {
  navigation.classList.toggle('mobile-nav', mobileLayout.matches);
  if (mobileLayout.matches) document.body.append(navigation);
  else $('.navbar').insertBefore(navigation, $('#roomButton'));
}
positionNavigation();
mobileLayout.addEventListener('change', positionNavigation);
const readStorage = (key, fallback) => { try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; } };
const writeStorage = (key, value) => { try { localStorage.setItem(key, JSON.stringify(value)); } catch {} };
const backgrounds = [1, 2, 3];
let lastBackground = readStorage('alec-background', 0);
const choices = backgrounds.filter(n => n !== lastBackground);
const background = choices[Math.floor(Math.random() * choices.length)];
$('#wallpaper').style.backgroundImage = `url('${new URL('assets/background' + background + '.jpg', baseURL)}')`;
writeStorage('alec-background', background);

let favorites = guestFavorites();
let favoritesOwner, favoritesGeneration = 0, favoritesLoaded = false, favoritesTask = Promise.resolve();
let playlistFavorites = [], collectionType = 'song', discoverType = 'song', playlistOwner, playlistGeneration = 0, playlistTask = Promise.resolve();
let searchType = 'song', visiblePlaylists = [], activePlaylist = null;
let view = 'discover', visibleSongs = [], discoverSongs = [], currentQuery = '', nextPage = -1, queryVersion = 0;
let queue = [], currentIndex = -1, loadingVersion = 0, currentMid = '', playingState = false;
let room = null, ws = null, roomState = null, isHost = false, roomAudioEnabled = false, clockOffset = 0, socketVersion = 0;
let timerToast, reconnectTimer, reconnectAttempts = 0, reconnectSuppressed = false, awaitingNext = false, audioErrorMid = '';
let localQueue = [], localIndex = -1;
let currentUser = null, registrationAvailable = false, authMode = 'login', afterLogin = null, verificationCountdown;
let openProfile = () => {};
const accountButton = document.createElement('button');
accountButton.className = 'account-button'; accountButton.textContent = '登录';
$('.navbar').append(accountButton);
const authReady = refreshAccount();
async function refreshAccount() {
  try {
    const data = await api('/auth/me'); currentUser = data.user; registrationAvailable = data.registrationAvailable;
  } catch { currentUser = null; }
  updateAccount(currentUser);
}
function updateAccount(user) {
  currentUser = user;
  accountButton.replaceChildren();
  const defaultAvatar = new URL('assets/avatar.png', baseURL).href;
  const setAvatar = image => {
    image.onerror = () => { image.onerror = null; image.src = defaultAvatar; };
    image.src = user?.avatar || defaultAvatar;
  };
  const brandAvatar = $('.brand img');
  setAvatar(brandAvatar);
  brandAvatar.classList.toggle('user-avatar', Boolean(user?.avatar));
  if (user) { const avatar = document.createElement('img'); setAvatar(avatar); avatar.alt = ''; accountButton.append(avatar); }
  const label = document.createElement('span'); label.textContent = user?.name || '登录'; accountButton.append(label);
  accountButton.title = user ? '个人中心 · ' + user.email : '登录或注册';
  if (user) writeStorage('alec-name', user.name);
  applyAppearance(user);
  if (playlistOwner !== (user?.id || null)) syncPlaylistFavorites(user?.id || null);
  if (favoritesOwner !== (user?.id || null)) switchFavorites(user?.id || null);
}
function authView(mode) {
  authMode = mode; const register = mode === 'register';
  $('#authTitle').textContent = register ? '验证邮箱，创建账号' : '登录，和好友一起听';
  $('#nameField').hidden = !register; $('#codeField').hidden = !register;
  $('#accountName').required = register; $('#accountCode').required = register;
  $('#accountPassword').autocomplete = register ? 'new-password' : 'current-password';
  $('#submitAuth').textContent = register ? '验证并注册' : '登录';
  $('#loginTab').classList.toggle('active', !register); $('#registerTab').classList.toggle('active', register);
  $('#mailNotice').hidden = !register || registrationAvailable;
  $('#authError').textContent = '';
}
async function needLogin(action) {
  await authReady;
  if (currentUser) return true;
  afterLogin = action; authView('login');
  if (!$('#authDialog').open) $('#authDialog').showModal();
  return false;
}
accountButton.onclick = async () => {
  await authReady;
  if (!currentUser) { await needLogin(null); return; }
  openProfile();
};
async function logoutAccount() {
  try { await api('/auth/logout', {}); if (room) leaveRoom(); currentUser = null; await refreshAccount(); toast('已退出登录'); }
  catch (error) { toast(error.message); }
}
$('#loginTab').onclick = () => authView('login'); $('#registerTab').onclick = () => authView('register');
$('#closeAuth').onclick = () => { afterLogin = null; $('#authDialog').close(); };
$('#authDialog').addEventListener('cancel', () => { afterLogin = null; });
$('#sendCode').onclick = async () => {
  const email = $('#accountEmail');
  if (!email.reportValidity()) return;
  $('#sendCode').disabled = true; $('#authError').textContent = '';
  try {
    await api('/auth/send-code', { email: email.value.trim() }); toast('验证码已发送，请检查收件箱及垃圾邮件');
    let remaining = 60; clearInterval(verificationCountdown); $('#sendCode').textContent = remaining + ' 秒后重发';
    verificationCountdown = setInterval(() => {
      remaining--; $('#sendCode').textContent = remaining + ' 秒后重发';
      if (remaining <= 0) { clearInterval(verificationCountdown); $('#sendCode').disabled = false; $('#sendCode').textContent = '发送验证码'; }
    }, 1000);
  } catch (error) { $('#authError').textContent = error.message; $('#sendCode').disabled = false; }
};
$('#authForm').onsubmit = async event => {
  event.preventDefault(); $('#submitAuth').disabled = true; $('#authError').textContent = '';
  try {
    const data = await api('/auth/' + authMode, {
      email: $('#accountEmail').value.trim(), password: $('#accountPassword').value,
      ...(authMode === 'register' ? { name: $('#accountName').value.trim(), code: $('#accountCode').value } : {}),
    });
    updateAccount(data.user);
    $('#authDialog').close(); $('#accountPassword').value = ''; $('#accountCode').value = '';
    const action = afterLogin; afterLogin = null; toast(authMode === 'register' ? '邮箱验证成功，已注册并登录' : '登录成功');
    if (action) action();
  } catch (error) { $('#authError').textContent = error.message; }
  finally { $('#submitAuth').disabled = false; }
};
const connectionLabel = () => ws?.readyState === WebSocket.OPEN ? '已连接' : '重新连接中';
function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', '#i-' + name); svg.append(use); return svg;
}
function buttonIcon(name, label, handler, className = 'icon-button') {
  const button = document.createElement('button'); button.className = className; button.type = 'button';
  button.setAttribute('aria-label', label); button.title = label; button.append(icon(name)); button.onclick = handler; return button;
}
function text(tag, value, className) { const node = document.createElement(tag); node.textContent = value; if (className) node.className = className; return node; }
function image(song) {
  const img = document.createElement('img'); img.src = song.cover; img.alt = song.title + ' 封面'; img.loading = 'lazy'; img.referrerPolicy = 'no-referrer';
  img.onerror = () => { img.onerror = null; img.src = new URL('assets/avatar.png', baseURL).href; }; return img;
}
function formatTime(value) { const seconds = Math.floor(Math.max(0, Number(value) || 0)); return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0'); }
function toast(message) { clearTimeout(timerToast); $('#toast').textContent = message; $('#toast').hidden = false; timerToast = setTimeout(() => { $('#toast').hidden = true; }, 4500); }
async function api(route, body) {
  const response = await fetch(new URL('api' + route, baseURL), { headers: body ? { 'Content-Type': 'application/json' } : {}, method: body ? 'POST' : 'GET', body: body ? JSON.stringify(body) : undefined });
  const data = await response.json().catch(() => ({}));
  if (response.status === 401 && data.loginRequired) updateAccount(null);
  if (!response.ok) throw new Error(data.error || '请求失败，请稍后重试');
  return data;
}
function loading() {
  $('#contentStatus').hidden = true; $('#songGrid').replaceChildren(); $('#loadMore').hidden = true;
  for (let i = 0; i < 12; i++) $('#songGrid').append(text('div', '', 'skeleton'));
}
function empty(message) { $('#songGrid').replaceChildren(); $('#contentStatus').textContent = message; $('#contentStatus').hidden = false; }
function isFavorite(mid) { return favorites.some(s => s.mid === mid); }
function guestFavorites() {
  const stored = readStorage('alec-favorites', []);
  return Array.isArray(stored) ? stored.filter(s => s && typeof s.mid === 'string').slice(0, 500) : [];
}
function renderFavorites() {
  if (activePlaylist) { /* Keep the open playlist visible during account refresh. */ }
  else if (view === 'favorites' && collectionType === 'playlist') { visiblePlaylists = playlistFavorites; renderPlaylists(); }
  else if (view === 'favorites') { visibleSongs = favorites; renderSongs(); }
  else if (!((view === 'search' && searchType === 'playlist') || (view === 'discover' && discoverType === 'playlist'))) renderSongs();
  $('#favoriteCurrent').classList.toggle('active', isFavorite(currentMid));
  const importButton = $('#importFavorites');
  if (importButton) importButton.hidden = view !== 'favorites' || !currentUser || !guestFavorites().length;
}
function switchFavorites(owner) {
  favoritesOwner = owner; const generation = ++favoritesGeneration;
  favorites = owner ? [] : guestFavorites(); favoritesLoaded = !owner;
  renderFavorites();
  favoritesTask = owner ? api('/favorites').then(data => {
    if (generation !== favoritesGeneration) return;
    favorites = data.songs; favoritesLoaded = true; renderFavorites();
  }).catch(error => { if (generation === favoritesGeneration) toast('收藏同步失败：' + error.message); }) : Promise.resolve();
}
function refreshFavorites() {
  if (!currentUser) { favorites = guestFavorites(); renderFavorites(); return; }
  const generation = favoritesGeneration;
  favoritesTask = favoritesTask.then(async () => {
    if (generation !== favoritesGeneration) return;
    const data = await api('/favorites');
    if (generation !== favoritesGeneration) return;
    favorites = data.songs; favoritesLoaded = true; renderFavorites();
  }).catch(error => { if (generation === favoritesGeneration) toast('收藏同步失败：' + error.message); });
}
async function toggleFavorite(song) {
  if (!song) return toast('先选一首歌曲');
  await authReady;
  const generation = favoritesGeneration;
  favoritesTask = favoritesTask.then(async () => {
    if (generation !== favoritesGeneration) return;
    if (!favoritesLoaded) throw new Error('收藏尚未同步，请刷新后重试');
    const existing = isFavorite(song.mid);
    if (currentUser) {
      const data = await api('/favorites', { action: existing ? 'remove' : 'add', song, mid: song.mid });
      if (generation !== favoritesGeneration) return;
      favorites = data.songs;
    } else {
      favorites = existing ? favorites.filter(s => s.mid !== song.mid) : [song, ...favorites].slice(0, 500);
      writeStorage('alec-favorites', favorites);
    }
    renderFavorites(); toast(existing ? '已取消喜欢' : '已加入我喜欢的');
  }).catch(error => { if (generation === favoritesGeneration) toast(error.message); });
  await favoritesTask;
}
async function download(song) {
  if (!song) return toast('先选一首歌曲');
  toast('正在获取音频，下载将自动开始');
  try { await api('/audio/' + encodeURIComponent(song.mid)); }
  catch (error) { toast(error.message); return; }
  const link = document.createElement('a'); link.href = new URL('api/download/' + encodeURIComponent(song.mid), baseURL).href; link.download = `${song.artist} - ${song.title}.mp3`;
  link.target = '_blank'; link.rel = 'noopener'; document.body.append(link); link.click(); link.remove();
}
function renderSongs() {
  $('#songGrid').replaceChildren(); $('#contentStatus').hidden = true;
  if (!visibleSongs.length) return empty(view === 'favorites' ? '还没有喜欢的歌曲。点击歌曲下方的爱心，把它留在这里。' : '没有找到歌曲，换个关键词试试。');
  for (const song of visibleSongs) {
    const card = text('article', '', 'song-card');
    const cover = text('div', '', 'song-cover'); cover.append(image(song));
    cover.append(buttonIcon('play', room ? '加入一起听队列' : '播放 ' + song.title, () => playSong(song), 'circle cover-play'));
    const title = text('button', song.title, 'song-title'); title.title = song.title; title.onclick = () => playSong(song);
    const artist = text('div', song.artist, 'song-artist'); artist.title = song.artist;
    const meta = text('div', '', 'song-meta'); meta.append(text('span', formatTime(song.duration)));
    meta.append(buttonIcon('heart', isFavorite(song.mid) ? '取消喜欢' : '喜欢', () => toggleFavorite(song), 'icon-button' + (isFavorite(song.mid) ? ' liked' : '')));
    meta.append(buttonIcon('plus', '添加到播放队列', () => enqueue(song)));
    meta.append(buttonIcon('download', '下载音频', () => download(song)));
    card.append(cover, title, artist, meta); $('#songGrid').append(card);
  }
  $('#loadMore').hidden = (!activePlaylist && view !== 'search') || nextPage <= 0;
}
async function showView(nextView) {
  view = nextView; activePlaylist = null;
  $('#searchTypes').hidden = view !== 'search';
  $('#collectionTypes').hidden = view !== 'favorites'; $('#discoverTypes').hidden = view !== 'discover'; $('#savePlaylist').hidden = true;
  $('#importFavorites').hidden = view !== 'favorites' || !currentUser || !guestFavorites().length;
  for (const nav of document.querySelectorAll('[data-view]')) nav.classList.toggle('active', nav.dataset.view === view);
  $('#reload').hidden = view !== 'discover'; $('#playAll').hidden = view === 'search';
  const title = $('#sectionTitle'), eyebrow = $('#sectionEyebrow');
  if (view === 'favorites') {
    await authReady; if (currentUser) refreshFavorites(); await favoritesTask;
    if (view !== 'favorites') return;
    await playlistTask;
    if (view !== 'favorites') return;
    if (collectionType === 'playlist') { ++queryVersion; title.textContent = '收藏歌单'; visibleSongs = []; visiblePlaylists = playlistFavorites; nextPage = -1; renderPlaylists(); return; }
    ++queryVersion; title.textContent = '我喜欢的'; title.append(text('span', '把喜欢的旋律留在这里')); eyebrow.textContent = 'YOUR PERSONAL COLLECTION';
    visibleSongs = favorites; nextPage = -1; renderSongs();
  } else if (view === 'search') {
    title.textContent = currentQuery ? '搜索 · ' + currentQuery : '找一首喜欢的'; eyebrow.textContent = 'SEARCH YOUR SOUND';
    if (currentQuery) await search(currentQuery);
    else { ++queryVersion; visibleSongs = []; empty('输入歌名或歌手，发现你的下一首喜欢。'); $('#loadMore').hidden = true; $('#searchInput').focus(); }
  } else {
    if (discoverType === 'playlist') { const version = ++queryVersion; loading(); title.textContent = '每日推荐歌单'; eyebrow.textContent = 'DAILY PLAYLISTS'; try { const data = await api('/recommend/playlists'); if (version !== queryVersion) return; visibleSongs = []; visiblePlaylists = data.playlists; nextPage = -1; title.append(text('span', data.date + ' · QQ 音乐精选')); renderPlaylists(); } catch(error) { if (version === queryVersion) empty(error.message); } return; }
    title.textContent = '今日新声'; title.append(text('span', '每一首，都是新的相遇')); eyebrow.textContent = 'FIND YOUR NEXT FAVORITE';
    const version = ++queryVersion; loading();
    try {
      if (!discoverSongs.length) discoverSongs = (await api('/discover')).songs;
      if (version !== queryVersion) return;
      visibleSongs = discoverSongs; renderSongs();
    } catch (error) { if (version === queryVersion) empty(error.message + '，点击右侧刷新重试。'); }
  }
}
async function search(query, page = 1) {
  activePlaylist = null; $('#savePlaylist').hidden = true;
  const version = ++queryVersion; currentQuery = query; $('#searchInput').value = query;
  $('#sectionTitle').textContent = '搜索 · ' + query; $('#loadMore').hidden = true;
  if (page === 1) loading();
  try {
    const data = await api('/search?' + new URLSearchParams({ q: query, page: String(page), type: searchType }));
    if (version !== queryVersion) return;
    if (data.directPlaylist) {
      searchType = 'playlist'; visiblePlaylists = data.playlists;
      for (const button of searchTypes.children) button.classList.toggle('active', button.textContent === '歌单');
      await openPlaylist(data.playlists[0]); return;
    }
    if (searchType === 'playlist') { visibleSongs = []; visiblePlaylists = page === 1 ? data.playlists : [...visiblePlaylists, ...data.playlists]; nextPage = data.nextPage; renderPlaylists(); return; }
    visibleSongs = page === 1 ? data.songs : [...visibleSongs, ...data.songs]; nextPage = data.nextPage; renderSongs();
  } catch (error) { if (version === queryVersion) { if (page === 1) empty(error.message); else { toast(error.message); $('#loadMore').hidden = false; } } }
}
function renderPlaylists() {
  $('#songGrid').replaceChildren(); $('#contentStatus').hidden = true; $('#playAll').hidden = true;
  if (!visiblePlaylists.length) empty('没有找到歌单，换个关键词试试。');
  for (const playlist of visiblePlaylists) {
    const card = text('article', '', 'song-card');
    const cover = text('div', '', 'song-cover'); cover.append(image(playlist));
    cover.append(buttonIcon('play', '打开歌单 ' + playlist.title, () => openPlaylist(playlist), 'circle cover-play'));
    const title = text('button', playlist.title, 'song-title'); title.onclick = () => openPlaylist(playlist);
    const meta = text('div', '', 'song-meta'); meta.append(text('span', playlist.count + ' 首'), buttonIcon('heart', playlistFavorites.some(p => p.id === playlist.id) ? '取消收藏歌单' : '收藏歌单', () => togglePlaylistFavorite(playlist), 'icon-button' + (playlistFavorites.some(p => p.id === playlist.id) ? ' liked' : '')));
    card.append(cover, title, text('div', playlist.artist, 'song-artist'), meta); $('#songGrid').append(card);
  }
  $('#loadMore').hidden = nextPage <= 0;
  $('#savePlaylist').hidden = true;
}
async function openPlaylist(playlist, page = 1) {
  const version = ++queryVersion; activePlaylist = playlist;
  if (page === 1) loading();
  try {
    const data = await api('/playlists/' + encodeURIComponent(playlist.id) + '?page=' + page);
    if (version !== queryVersion) return;
    visibleSongs = page === 1 ? data.songs : [...visibleSongs, ...data.songs]; nextPage = data.nextPage;
    activePlaylist = { ...playlist, title: data.title || playlist.title, count: data.total || playlist.count };
    $('#sectionTitle').textContent = activePlaylist.title; $('#playAll').hidden = false; updateSavePlaylist();
    renderSongs();
  } catch (error) { if (version === queryVersion) { empty(error.message); $('#loadMore').hidden = true; } }
}
const searchTypes = text('div', '', 'search-types'); searchTypes.id = 'searchTypes'; searchTypes.hidden = true;
for (const [type, label] of [['song', '歌曲'], ['playlist', '歌单']]) {
  const button = text('button', label, 'soft' + (type === searchType ? ' active' : ''));
  button.onclick = () => { searchType = type; activePlaylist = null; for (const b of searchTypes.children) b.classList.toggle('active', b === button); if (currentQuery) search(currentQuery); };
  searchTypes.append(button);
}
// Keep search tabs above both results and errors, regardless of grid ordering.
$('#songGrid').parentElement.insertBefore(searchTypes, $('#contentStatus'));
function localPlaylistFavorites() { const value = readStorage('alec-playlist-favorites', []); return Array.isArray(value) ? value.filter(p => p && /^\d{1,20}$/.test(String(p.id))).slice(0, 200) : []; }
function updateSavePlaylist() {
  const button = $('#savePlaylist'); if (!button) return;
  button.hidden = !activePlaylist;
  button.textContent = playlistFavorites.some(p => p.id === activePlaylist?.id) ? '取消收藏歌单' : '收藏歌单';
}
function syncPlaylistFavorites(owner) {
  playlistOwner = owner; const generation = ++playlistGeneration;
  playlistFavorites = owner ? [] : localPlaylistFavorites(); updateSavePlaylist();
  playlistTask = owner ? api('/playlist-favorites').then(data => { if (generation !== playlistGeneration) return; playlistFavorites = data.playlists; updateSavePlaylist(); if (view === 'favorites' && collectionType === 'playlist' && !activePlaylist) { visiblePlaylists = playlistFavorites; renderPlaylists(); } }).catch(error => { if (generation === playlistGeneration) toast('歌单收藏同步失败：' + error.message); }) : Promise.resolve();
}
async function togglePlaylistFavorite(playlist) {
  await authReady; const generation = playlistGeneration;
  playlistTask = playlistTask.then(async () => {
    if (generation !== playlistGeneration) return;
    const exists = playlistFavorites.some(p => p.id === playlist.id);
    if (currentUser) { const data = await api('/playlist-favorites', { action: exists ? 'remove' : 'add', playlist }); if (generation !== playlistGeneration) return; playlistFavorites = data.playlists; }
    else { if (!exists && playlistFavorites.length >= 200) throw Error('最多收藏 200 个歌单'); playlistFavorites = exists ? playlistFavorites.filter(p => p.id !== playlist.id) : [playlist, ...playlistFavorites]; writeStorage('alec-playlist-favorites', playlistFavorites); }
    updateSavePlaylist();
    if (!activePlaylist) { if (view === 'favorites') visiblePlaylists = playlistFavorites; renderPlaylists(); }
    toast(exists ? '已取消收藏歌单' : '已收藏歌单');
  }).catch(error => { if (generation === playlistGeneration) toast(error.message); });
  await playlistTask;
}
const savePlaylist = text('button', '收藏歌单', 'soft'); savePlaylist.id = 'savePlaylist'; savePlaylist.hidden = true; savePlaylist.onclick = () => activePlaylist && togglePlaylistFavorite(activePlaylist); $('#playAll').before(savePlaylist);
for (const [id, items] of [['collectionTypes', [['song','喜欢的歌曲'],['playlist','收藏歌单']]], ['discoverTypes', [['song','今日新声'],['playlist','每日推荐歌单']]]]) {
  const group = text('div', '', 'search-types'); group.id = id; group.hidden = true;
  for (const [type,label] of items) { const button = text('button', label, 'soft' + (type === 'song' ? ' active' : '')); button.onclick = () => { if (id === 'collectionTypes') { collectionType = type; if (currentUser) syncPlaylistFavorites(currentUser.id); } else discoverType = type; for (const b of group.children) b.classList.toggle('active', b === button); showView(id === 'collectionTypes' ? 'favorites' : 'discover'); }; group.append(button); }
  $('#contentStatus').before(group);
}
function currentSong() { return queue[currentIndex]; }
function seekTo(position) {
  if (room) send({ type: 'seek', position }); else audio.currentTime = position;
}
const updateLyrics = setupLyrics(audio, api, seekTo);
function renderPlayer() {
  const song = currentSong();
  updateLyrics(song);
  if ('mediaSession' in navigator && 'MediaMetadata' in window) {
    navigator.mediaSession.metadata = song ? new MediaMetadata({ title: song.title, artist: song.artist, album: song.album, artwork: [{ src: song.cover }] }) : null;
  }
  for (const id of ['playerTitle', 'heroTitle']) $('#' + id).textContent = song?.title || (id === 'heroTitle' ? '给今天一点旋律' : '还没有播放歌曲');
  for (const id of ['playerArtist', 'heroArtist']) $('#' + id).textContent = song?.artist || '选一首喜欢的，开始听吧';
  for (const id of ['playerCover', 'heroCover']) { $('#' + id).src = song?.cover || new URL('assets/avatar.png', baseURL).href; $('#' + id).referrerPolicy = 'no-referrer'; }
  $('#favoriteCurrent').classList.toggle('active', isFavorite(song?.mid));
  $('#queueCount').textContent = queue.length;
  $('#duration').textContent = formatTime(song?.duration);
  const locked = false;
  for (const id of ['togglePlay', 'heroPlay', 'next', 'previous', 'seek']) $('#' + id).disabled = !!locked;
  renderQueue();
}
function renderPlayback() {
  document.body.classList.toggle('is-playing', playingState);
  for (const id of ['togglePlay', 'heroPlay']) {
    const button = $('#' + id); button.replaceChildren(icon(playingState ? 'pause' : 'play')); button.setAttribute('aria-label', playingState ? '暂停' : '播放');
  }
}
async function loadSong(song, position = 0, shouldPlay = true) {
  const version = ++loadingVersion; currentMid = song.mid; audioErrorMid = ''; awaitingNext = false;
  audio.pause(); playingState = false; renderPlayer(); renderPlayback();
  try {
    const data = await api('/audio/' + encodeURIComponent(song.mid));
    if (version !== loadingVersion) return;
    audio.src = data.url; audio.load();
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => { cleanup(); reject(new Error('音频加载超时，请重试')); }, 20_000);
      function cleanup() { clearTimeout(timeout); audio.removeEventListener('loadedmetadata', loaded); audio.removeEventListener('error', failed); }
      function loaded() { cleanup(); resolve(); }
      function failed() { cleanup(); reject(new Error('音频暂时无法播放，请换一首或重试')); }
      audio.addEventListener('loadedmetadata', loaded, { once: true }); audio.addEventListener('error', failed, { once: true });
    });
    if (version !== loadingVersion) return;
    const target = room ? roomPosition() : position;
    audio.currentTime = Math.min(target, Number.isFinite(audio.duration) ? audio.duration : target);
    if (room ? roomState?.playing && roomAudioEnabled : shouldPlay) await tryPlay();
    if (room && roomState) syncRoom();
  } catch (error) { if (version === loadingVersion) toast(error.message); }
}
async function tryPlay() {
  try { await audio.play(); }
  catch (error) {
    if (error.name === 'NotAllowedError') { if (room) { roomAudioEnabled = false; $('#enableRoomAudio').hidden = false; } toast('请点击播放或“开启声音”，允许浏览器播放音乐'); }
    else if (error.name !== 'AbortError') toast('播放失败，请稍后重试');
  }
}
async function playSong(song) {
  if (room) { send({ type: 'add', mid: song.mid }); toast('已请求加入一起听队列'); return; }
  queue = [song, ...visibleSongs.filter(s => s.mid !== song.mid)]; currentIndex = 0; renderPlayer(); await loadSong(song);
}
function enqueue(song) {
  if (room) send({ type: 'add', mid: song.mid });
  else { if (queue.length >= 100) return toast('队列已满'); queue.push(song); if (currentIndex < 0) { currentIndex = 0; loadSong(song, 0, false); } renderPlayer(); }
  toast('已添加到播放队列');
}
function step(delta) {
  if (room) { send({ type: delta > 0 ? 'next' : 'previous' }); return; }
  const next = currentIndex + delta;
  if (next < 0 || next >= queue.length) { if (delta > 0) { audio.pause(); toast('队列已播放完'); } return; }
  currentIndex = next; loadSong(currentSong());
}
async function togglePlay() {
  if (room) { send({ type: roomState?.playing ? 'pause' : 'play' }); return; }
  if (!currentSong()) { if (visibleSongs.length) await playSong(visibleSongs[0]); else toast('先选一首歌曲'); return; }
  if (audio.paused) { if (!audio.src || audio.error) await loadSong(currentSong()); else await tryPlay(); }
  else audio.pause();
}
function renderQueue() {
  $('#queueList').replaceChildren(); $('#queueSubtitle').textContent = queue.length + ' 首';
  if (!queue.length) { $('#queueList').append(text('p', '还没有歌曲，去添加一首吧', 'empty-queue')); return; }
  queue.forEach((song, index) => {
    const row = text('div', '', 'queue-item' + (index === currentIndex ? ' current' : '')); row.append(image(song));
    const details = text('button', '', 'queue-text'); details.append(text('strong', song.title), text('span', song.artist));
    details.onclick = () => {
      if (room) { send({ type: 'select', index }); }
      else { currentIndex = index; loadSong(song); }
    };
    row.append(details);
    row.append(buttonIcon('close', '移出队列', () => {
      if (room) return send({ type: 'remove', index });
      queue.splice(index, 1);
      if (index < currentIndex) currentIndex--;
      else if (index === currentIndex) {
        currentIndex = Math.min(currentIndex, queue.length - 1);
        if (currentSong()) loadSong(currentSong()); else { currentMid = ''; audio.pause(); audio.removeAttribute('src'); }
      }
      renderPlayer();
    }));
    $('#queueList').append(row);
  });
}
function send(message) {
  if (!ws || ws.readyState !== WebSocket.OPEN) { toast('房间连接中，请稍后再试'); return false; }
  ws.send(JSON.stringify(message)); return true;
}
function inviteLink() { return baseURL.href + '#room=' + encodeURIComponent(room.id) + '&invite=' + encodeURIComponent(room.invite); }
function roomPosition() {
  if (!roomState) return 0;
  const position = roomState.position + (roomState.playing ? (Date.now() + clockOffset - roomState.at) / 1000 : 0);
  return Math.max(0, Math.min(currentSong()?.duration || 86_400, position));
}
function syncRoom() {
  if (!room || !roomState || !currentSong() || audio.readyState < 1 || currentMid !== currentSong().mid) return;
  const target = roomPosition();
  if (Math.abs(audio.currentTime - target) > 1.2) audio.currentTime = Math.min(target, Number.isFinite(audio.duration) ? audio.duration : target);
  if (roomState.playing && roomAudioEnabled) { if (audio.paused && !audio.ended && audioErrorMid !== currentMid) tryPlay(); }
  else if (!audio.paused) audio.pause();
}
function applyRoomState(state, host) {
  if (roomState && state.revision < roomState.revision) return;
  const oldMid = currentSong()?.mid, oldIndex = currentIndex;
  if (!roomState?.playing && state.playing) awaitingNext = false;
  roomState = state; isHost = host; queue = state.queue; currentIndex = state.index;
  $('#roomTitle').textContent = isHost ? '一起听 · 我的房间' : '一起听 · 好友的房间';
  const hostOnline = state.members.some(m => m.host);
  $('#roomStatus').textContent = `${connectionLabel()} · ${state.members.length} 人 · ` + (hostOnline ? state.members.map(m => m.name + (m.host ? '（房主）' : '')).join('、') : '房主暂时离线');
  renderPlayer();
  if (!currentSong()) { ++loadingVersion; currentMid = ''; audio.pause(); audio.removeAttribute('src'); return; }
  if (oldMid !== currentSong().mid || !audio.src) loadSong(currentSong(), roomPosition(), state.playing);
  else { if (oldIndex !== currentIndex) awaitingNext = false; syncRoom(); }
}
function connectRoom() {
  const version = ++socketVersion; clearTimeout(reconnectTimer);
  ws?.close(); const socket = new WebSocket(new URL('ws', baseURL).href.replace(/^http/, 'ws')); ws = socket;
  socket.onopen = () => {
    if (version !== socketVersion) return;
    reconnectAttempts = 0;
    socket.send(JSON.stringify({ type: 'join', id: room.id, invite: room.invite, hostKey: room.hostKey || '', name: readStorage('alec-name', '听友') }));
    socket.send(JSON.stringify({ type: 'ping', sent: Date.now() }));
  };
  socket.onmessage = event => {
    if (version !== socketVersion) return;
    const message = JSON.parse(event.data);
    if (message.type === 'state') { clockOffset = message.state.serverTime - Date.now(); applyRoomState(message.state, message.isHost); }
    if (message.type === 'pong') clockOffset = message.serverTime - (Date.now() + message.sent) / 2;
    if (message.type === 'error') { toast(message.error); if (!roomState) { reconnectSuppressed = true; leaveRoom(); } }
  };
  socket.onclose = () => {
    if (version !== socketVersion || !room || reconnectSuppressed) return;
    $('#roomStatus').textContent = '连接断开，正在重新连接…';
    reconnectTimer = setTimeout(connectRoom, Math.min(15_000, 1000 * 2 ** reconnectAttempts++));
  };
  socket.onerror = () => {};
}
function enterRoom(data) {
  localQueue = [...queue]; localIndex = currentIndex;
  room = data; roomState = null; queue = []; currentIndex = -1; currentMid = ''; roomAudioEnabled = false; reconnectSuppressed = false;
  audio.pause(); ++loadingVersion; audio.removeAttribute('src');
  $('#roomBanner').hidden = false; $('#enableRoomAudio').hidden = false;
  $('#roomButton').querySelector('span').textContent = '房间中';
  $('#roomStatus').textContent = '正在连接…';
  location.hash = 'room=' + encodeURIComponent(data.id) + '&invite=' + encodeURIComponent(data.invite);
  if (data.hostKey) writeStorage('alec-host-' + data.id, data.hostKey);
  connectRoom(); renderPlayer();
}
function leaveRoom() {
  ++socketVersion; clearTimeout(reconnectTimer); ws?.close(); ws = null; room = null; roomState = null; isHost = false;
  audio.pause(); ++loadingVersion; currentMid = ''; audio.removeAttribute('src');
  queue = localQueue; currentIndex = localIndex; renderPlayer();
  $('#roomBanner').hidden = true; $('#roomButton').querySelector('span').textContent = '一起听';
  history.replaceState(null, '', location.pathname + location.search);
}
let pendingInvite = null;
async function openRoomDialog(invite = null) {
  if (room) { $('#roomBanner').scrollIntoView({ behavior: 'smooth', block: 'center' }); return; }
  pendingInvite = invite; $('#dialogTitle').textContent = invite ? '好友邀请你一起听歌' : '好音乐，想和你一起听';
  $('#confirmRoom').textContent = invite ? '加入一起听房间' : '创建一起听房间';
  $('#displayName').value = readStorage('alec-name', ''); $('#roomDialog').showModal();
}
$('#confirmRoom').onclick = async () => {
  const name = $('#displayName').value.trim() || '听友'; writeStorage('alec-name', name);
  $('#confirmRoom').disabled = true;
  try {
    const data = pendingInvite || await api('/rooms', {});
    if (pendingInvite) data.hostKey = readStorage('alec-host-' + data.id, '');
    $('#roomDialog').close(); enterRoom(data);
    if (!pendingInvite) toast('房间已创建，点击“邀请好友”分享链接');
  } catch (error) { toast(error.message); } finally { $('#confirmRoom').disabled = false; }
};
$('#enableRoomAudio').onclick = async () => {
  roomAudioEnabled = true; $('#enableRoomAudio').hidden = true;
  if (currentSong() && audio.readyState >= 1) {
    audio.currentTime = roomPosition(); await tryPlay();
    if (!roomState?.playing) audio.pause();
  }
  toast('声音已开启，所有成员都可以控制播放');
};
$('#copyInvite').onclick = async () => {
  if (!await needLogin(() => $('#copyInvite').click())) return;
  try {
    if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(inviteLink()); toast('邀请链接已复制，发给好友就能加入'); }
    else prompt('复制邀请链接', inviteLink());
  } catch { prompt('复制邀请链接', inviteLink()); }
};
$('#leaveRoom').onclick = () => { leaveRoom(); toast('已退出一起听'); };
$('#roomButton').onclick = () => openRoomDialog(); $('#closeDialog').onclick = () => $('#roomDialog').close();
$('#roomDialog').addEventListener('click', event => { if (event.target === $('#roomDialog')) { const rect = event.target.getBoundingClientRect(); if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) event.target.close(); } });
$('#searchForm').onsubmit = event => { event.preventDefault(); const q = $('#searchInput').value.trim(); if (q) { currentQuery = q; showView('search'); } };
for (const button of document.querySelectorAll('[data-query]')) button.onclick = () => { currentQuery = button.dataset.query; showView('search'); };
for (const button of document.querySelectorAll('[data-view]')) button.onclick = () => showView(button.dataset.view);
$('#loadMore').onclick = () => { if (nextPage > 0) activePlaylist ? openPlaylist(activePlaylist, nextPage) : search(currentQuery, nextPage); };
$('#reload').onclick = () => { discoverSongs = []; showView('discover'); };
$('#playAll').onclick = async () => {
  if (!visibleSongs.length) return toast('当前没有歌曲');
  if (room) { send({ type: 'addMany', mids: visibleSongs.slice(0, 100).map(s => s.mid), play: true }); toast('已请求播放歌单'); }
  else { queue = [...visibleSongs]; currentIndex = 0; await loadSong(currentSong()); }
};
$('#togglePlay').onclick = togglePlay; $('#heroPlay').onclick = togglePlay;
$('#next').onclick = () => step(1); $('#previous').onclick = () => step(-1);
$('#downloadCurrent').onclick = () => download(currentSong()); $('#favoriteCurrent').onclick = () => toggleFavorite(currentSong());
$('#queueToggle').onclick = () => { $('#queuePanel').hidden = !$('#queuePanel').hidden; }; $('#closeQueue').onclick = () => { $('#queuePanel').hidden = true; };
const mobileQueue = buttonIcon('list', '打开播放队列', () => { $('#queuePanel').hidden = !$('#queuePanel').hidden; }, 'icon-button queue-toggle-mobile');
mobileQueue.style.display = 'none'; document.body.append(mobileQueue);
$('#volume').value = readStorage('alec-volume', 0.5); audio.volume = Number($('#volume').value);
$('#volume').oninput = () => { audio.volume = Number($('#volume').value); writeStorage('alec-volume', audio.volume); };
$('#seek').onchange = () => {
  if (!currentSong()) return;
  const position = Number($('#seek').value) / 100 * (audio.duration || currentSong().duration);
  seekTo(position);
};
audio.addEventListener('play', () => { playingState = true; renderPlayback(); });
audio.addEventListener('pause', () => { playingState = false; renderPlayback(); });
audio.addEventListener('timeupdate', () => {
  const duration = Number.isFinite(audio.duration) ? audio.duration : currentSong()?.duration || 0;
  $('#elapsed').textContent = formatTime(audio.currentTime); $('#duration').textContent = formatTime(duration);
  const percent = duration ? audio.currentTime / duration * 100 : 0;
  if (document.activeElement !== $('#seek')) $('#seek').value = percent;
  $('#progressTop').style.width = percent + '%';
});
audio.addEventListener('ended', () => {
  if (room) { if (!awaitingNext) { awaitingNext = true; send({ type: 'next', revision: roomState?.revision }); } }
  else step(1);
});
audio.addEventListener('error', () => { if (audio.src && audio.error) { audioErrorMid = currentMid; toast('这首歌的音频暂不可用，可以重新播放或选择其他歌曲'); } });
setInterval(() => { if (room && roomAudioEnabled) syncRoom(); }, 3000);
setInterval(() => { if (room && ws?.readyState === WebSocket.OPEN) send({ type: 'ping', sent: Date.now() }); }, 20_000);
document.addEventListener('visibilitychange', () => { if (!document.hidden && room) { if (ws?.readyState === WebSocket.OPEN) { send({ type: 'ping', sent: Date.now() }); syncRoom(); } } });
if ('mediaSession' in navigator) {
  navigator.mediaSession.setActionHandler('play', () => {
    if (room) { send({ type: 'play' }); }
    else if (audio.paused) togglePlay();
  });
  navigator.mediaSession.setActionHandler('pause', () => {
    if (room) { send({ type: 'pause' }); }
    else audio.pause();
  });
  navigator.mediaSession.setActionHandler('nexttrack', () => { step(1); });
  navigator.mediaSession.setActionHandler('previoustrack', () => { step(-1); });
}
openProfile = initializeProfile({ api, getUser: () => currentUser, updateUser: updateAccount, toast,
  logout: logoutAccount, secureChange: () => { if (room) leaveRoom(); } });
const importFavorites = text('button', '导入本机游客收藏', 'soft');
importFavorites.id = 'importFavorites'; importFavorites.hidden = true;
$('#playAll').before(importFavorites);
importFavorites.onclick = async () => {
  if (!currentUser) return;
  const generation = favoritesGeneration; importFavorites.disabled = true;
  favoritesTask = favoritesTask.then(async () => {
    for (const song of guestFavorites().filter(s => !isFavorite(s.mid))) {
      if (generation !== favoritesGeneration) return;
      const data = await api('/favorites', { action: 'add', song });
      if (generation !== favoritesGeneration) return;
      favorites = data.songs;
    }
    renderFavorites(); toast('本机收藏已导入账号，游客收藏仍保留');
  }).catch(error => { if (generation === favoritesGeneration) { renderFavorites(); toast('导入未完成：' + error.message); } });
  await favoritesTask; importFavorites.disabled = false;
};
window.addEventListener('focus', () => { refreshFavorites(); if (currentUser) syncPlaylistFavorites(currentUser.id); });
window.addEventListener('storage', event => { if (event.key === 'alec-favorites' && !currentUser) refreshFavorites(); });
showView('discover');
const invitation = new URLSearchParams(location.hash.slice(1));
if (invitation.get('room') && invitation.get('invite')) openRoomDialog({ id: invitation.get('room'), invite: invitation.get('invite') });
