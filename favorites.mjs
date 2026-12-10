export function configureFavorites(app, { db, requireUser }) {
  db.exec(`CREATE TABLE IF NOT EXISTS favorites (
    user_id TEXT NOT NULL, mid TEXT NOT NULL, song TEXT NOT NULL, saved_at INTEGER NOT NULL,
    PRIMARY KEY(user_id, mid));`);
  const list = userId => db.prepare('SELECT song FROM favorites WHERE user_id=? ORDER BY saved_at DESC,mid').all(userId).map(row => JSON.parse(row.song));
  app.use('/api/favorites', (req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  app.get('/api/favorites', requireUser, (req, res) => res.json({ songs: list(req.user.id) }));
  app.post('/api/favorites', requireUser, (req, res) => {
    const { action, song, mid = song?.mid } = req.body;
    if (typeof mid !== 'string' || !/^[a-zA-Z0-9]{5,40}$/.test(mid) || !['add', 'remove'].includes(action)) {
      return res.status(400).json({ error: '收藏操作无效' });
    }
    if (action === 'remove') db.prepare('DELETE FROM favorites WHERE user_id=? AND mid=?').run(req.user.id, mid);
    else {
      if (!song || typeof song.title !== 'string' || !song.title.trim()) return res.status(400).json({ error: '歌曲信息无效' });
      const existing = db.prepare('SELECT 1 FROM favorites WHERE user_id=? AND mid=?').get(req.user.id, mid);
      if (!existing && db.prepare('SELECT COUNT(*) AS count FROM favorites WHERE user_id=?').get(req.user.id).count >= 500) {
        return res.status(409).json({ error: '最多收藏 500 首歌曲，请先取消部分收藏' });
      }
      let cover = '/assets/avatar.png';
      try { const url = new URL(song.cover); if (url.protocol === 'https:' && /(^|\.)gtimg\.cn$/.test(url.hostname)) cover = url.href.slice(0, 2048); } catch {}
      const clean = { mid, title: song.title.trim().slice(0, 200), artist: String(song.artist || '未知歌手').slice(0, 200),
        album: String(song.album || '').slice(0, 200), cover, duration: Math.max(0, Math.min(86400, Number(song.duration) || 0)) };
      // Repeated requests are idempotent and do not reorder an existing favorite.
      db.prepare('INSERT OR IGNORE INTO favorites VALUES (?,?,?,?)').run(req.user.id, mid, JSON.stringify(clean), Date.now());
    }
    res.json({ songs: list(req.user.id) });
  });
}
