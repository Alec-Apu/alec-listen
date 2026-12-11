export function playlistIdFromInput(value) {
  const text = String(value || '').trim();
  if (/^\d{1,20}$/.test(text)) return text;
  const link = text.match(/https?:\/\/[^\s]+/)?.[0];
  if (!link) return null;
  try {
    const url = new URL(link);
    if (!/(^|\.)qq\.com$/.test(url.hostname)) return null;
    const hashQuery = url.hash.includes('?') ? new URLSearchParams(url.hash.split('?')[1]) : new URLSearchParams();
    const id = ['id', 'disstid', 'dissid', 'tid'].map(key => url.searchParams.get(key) || hashQuery.get(key)).find(value => /^\d{1,20}$/.test(value || ''))
      || (url.pathname + url.hash).match(/(?:playlist|taoge|songlist)\/(\d{1,20})(?:\D|$)/)?.[1];
    return id || null;
  } catch { return null; }
}
