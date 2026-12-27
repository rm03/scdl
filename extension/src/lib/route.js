// Decides how a track can be downloaded.
const strip = (h) => h.toLowerCase().replace(/^www\./, '');

// SoundCloud wraps outbound links as https://gate.sc/?url=...
export function unwrap(url) {
  try {
    const u = new URL(url);
    if (strip(u.hostname) === 'gate.sc' || (strip(u.hostname) === 'exit.sc')) return u.searchParams.get('url') ?? url;
    return u.href;
  } catch { return null; }
}

// `links`: the only addresses a gate is reached at, where that isn't simply the site itself.
export function matchHost(url, hosts) {
  try {
    const u = new URL(url);
    if (!/^https?:$/.test(u.protocol)) return null;
    const h = strip(u.hostname);
    return Object.keys(hosts).find((k) => (hosts[k].links ?? [k]).some((l) => h === l || h.endsWith(`.${l}`))) ?? null;
  } catch { return null; }
}

export function routeTrack(track, hosts) {
  if (track.downloadable && track.has_downloads_left !== false) return { kind: 'direct', host: 'soundcloud.com' };
  const buy = track.purchase_url && unwrap(track.purchase_url);
  const links = [buy, ...(track.description?.match(/https?:\/\/[^\s)<>"']+/g) ?? []).map(unwrap)].filter(Boolean);
  for (const url of links) {
    const host = matchHost(url, hosts);
    if (host) return { kind: 'gate', host, url: url.replace(/^http:/, 'https:') };
  }
  if (buy && /^https?:/.test(buy)) return { kind: 'link', host: strip(new URL(buy).hostname), url: buy };
  return { kind: 'none', host: null };
}

const AUDIO = /\.(mp3|wav|aiff?|flac|m4a|ogg|zip|rar)$/i;
const hostOf = (u) => { try { return strip(new URL(u.replace(/^blob:/, '')).hostname); } catch { return ''; } };

// Is this browser download the file the current gate just released?
export function isGateDownload(item, gateHost, sinceMs) {
  const near = [item.referrer, item.url, item.finalUrl].some((u) => {
    const h = hostOf(u);
    return h && (h === gateHost || h.endsWith(`.${gateHost}`));
  });
  if (near) return true;
  const name = `${item.filename ?? ''}`;
  let path = '';
  try { path = new URL(item.finalUrl || item.url).pathname; } catch { /* blob: etc. */ }
  return sinceMs < 30_000 && !item.referrer && (AUDIO.test(name) || AUDIO.test(path) || /^audio\//.test(item.mime ?? ''));
}
