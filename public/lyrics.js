function parseLyrics(source) {
  const offset = Number(source.match(/\[offset:([+-]?\d+)\]/i)?.[1] || 0) / 1000;
  const lines = [];
  for (const row of source.split(/\r?\n/)) {
    const stamp = /\[(\d+):(\d{2}(?:\.\d+)?)\]/g;
    const text = row.replace(stamp, '').trim();
    if (!text) continue;
    for (const [, minutes, seconds] of row.matchAll(stamp)) {
      lines.push({ time: Math.max(0, Number(minutes) * 60 + Number(seconds) - offset), text });
    }
  }
  return lines.sort((first, second) => first.time - second.time);
}

export function setupLyrics(audio, api, seekTo) {
  const poster = document.querySelector('#poster');
  const lines = poster.querySelector('#lines');
  const cover = document.querySelector('#playerCover');
  const toggle = document.createElement('button');
  toggle.className = 'icon-button';
  toggle.textContent = '词';
  toggle.title = '歌词海报';
  toggle.setAttribute('aria-label', toggle.title);
  document.querySelector('#downloadCurrent').before(toggle);
  cover.title = toggle.title;
  cover.setAttribute('role', 'button');
  cover.setAttribute('aria-label', toggle.title);
  cover.tabIndex = 0;
  let song, generation = 0, entries = [], active = -1, resume;

  function sync(force = false) {
    if (poster.hidden || resume || !entries.length) return;
    const index = entries.findLastIndex(entry => entry.time <= audio.currentTime);
    if (!force && active === index) return;
    lines.children[active]?.removeAttribute('aria-current');
    active = index;
    const line = lines.children[index];
    if (line) line.setAttribute('aria-current', 'true');
    lines.scrollTo({ top: line ? line.offsetTop + (line.offsetHeight - lines.clientHeight) / 2 : 0,
      behavior: force || matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' });
  }
  for (const event of ['wheel', 'touchmove']) lines.addEventListener(event, () => {
    clearTimeout(resume);
    resume = setTimeout(() => { resume = null; sync(true); }, 3500);
  }, { passive: true });
  audio.addEventListener('timeupdate', () => sync());
  audio.addEventListener('seeked', () => sync(true));
  window.addEventListener('resize', () => sync(true));

  async function load() {
    const request = ++generation;
    clearTimeout(resume);
    resume = null;
    entries = [];
    active = -1;
    const image = poster.querySelector('img');
    image.src = song.cover || './assets/avatar.png';
    poster.style.setProperty('--art', `url("${image.src}")`);
    poster.querySelector('h2').textContent = song.title;
    poster.querySelector('span').textContent = song.artist;
    lines.textContent = '正在加载歌词…';
    lines.scrollTop = 0;
    try {
      const { lyric } = await api('/lyrics/' + encodeURIComponent(song.mid));
      if (generation !== request) return;
      entries = parseLyrics(lyric);
      if (!entries.length) {
        lines.textContent = lyric.trim() && !lyric.includes('[') ? lyric : '暂无同步歌词';
        return;
      }
      lines.replaceChildren(...entries.map(({ time, text }) => {
        const button = document.createElement('button');
        button.textContent = text;
        button.onclick = () => {
          clearTimeout(resume);
          resume = null;
          seekTo(time);
        };
        return button;
      }));
      sync(true);
    } catch {
      if (generation !== request) return;
      const retry = document.createElement('button');
      retry.textContent = '歌词加载失败，点击重试';
      retry.onclick = load;
      lines.replaceChildren(retry);
    }
  }

  function show(open) {
    poster.hidden = !open;
    document.body.classList.toggle('show-lyrics', open);
    document.querySelector('main').inert = open;
    toggle.setAttribute('aria-pressed', String(open));
    if (open) load(); else generation++;
  }
  toggle.onclick = cover.onclick = () => { if (song) show(poster.hidden); };
  cover.onkeydown = event => {
    if (['Enter', ' '].includes(event.key)) { event.preventDefault(); cover.click(); }
  };
  poster.querySelector('#posterClose').onclick = () => show(false);
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !poster.hidden && !document.querySelector('dialog[open]')) show(false);
  });
  document.addEventListener('click', event => {
    if (!poster.hidden && event.target.closest('[data-view], .brand')) show(false);
  }, true);
  return next => {
    toggle.disabled = !next;
    if (next?.mid === song?.mid) return;
    song = next;
    if (!poster.hidden) song ? load() : show(false);
  };
}
