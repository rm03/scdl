const ev = () => { const l = []; return { addListener: (f) => l.push(f), l }; };
export const S = { store: {}, alarms: new Map(), popups: [], tabs: new Map(), dl: new Map(), liked: new Set(), comments: [], follows: [], nt: 1, nd: 1, hang: false, resolveDelay: 0 };
const clone = (x) => x === undefined ? x : structuredClone(x);
export const E = { msg: ev(), alarm: ev(), created: ev(), changed: ev(), tc: ev(), tr: ev(), su: ev(), si: ev() };
const tracks = { a: 1, b: 2, c: 3, d: 4 };
async function api({ method, path, query }) {
  const ok = (data) => ({ status: 200, data });
  if (S.hang && path === '/me') return new Promise(() => {});
  if (path === '/me') return ok({ id: 7 });
  if (path === '/resolve') {
    const k = query.url.split('/').pop(); const direct = k.startsWith('d');
    return ok({ kind: 'track', id: tracks[k[0]] ?? 9, title: k, downloadable: direct, purchase_url: direct ? null : 'https://droploud.com/' + k });
  }
  if (/download$/.test(path)) return ok({ redirectUri: 'https://cf-media.sndcdn.com/x.wav' });
  if (path === '/me/track_likes/ids') return ok({ collection: [...S.liked] });
  if (method === 'DELETE' && S.failDelete) return { status: 500 };
  if (method === 'DELETE' && /track_likes/.test(path)) { S.liked.delete(Number(path.split('/').pop())); return ok(); }
  return ok({ collection: [] });
}
globalThis.chrome = {
  storage: { local: { get: async (k) => ({ [k]: clone(S.store[k]) }), set: async (o) => Object.assign(S.store, clone(o)) } },
  alarms: { create: async (n, o) => S.alarms.set(n, o), clear: async (n) => S.alarms.delete(n), onAlarm: E.alarm },
  contentSettings: { popups: { clear: async () => { S.popups = []; }, set: async (o) => S.popups.push(o.primaryPattern) } },
  tabs: { query: async () => [...(S.asleep ? [{ id: 999 }] : []), { id: 1000 }], create: async () => { const id = S.nt++; S.tabs.set(id, {}); return { id }; }, update: async () => ({ windowId: 1 }),
    remove: async (id) => { S.tabs.delete(id); }, sendMessage: async (id, m) => (id === 999 ? new Promise(() => {}) : m.type === 'sc:ping' ? true : api(m)), onCreated: E.tc, onRemoved: E.tr },
  webNavigation: { onCreatedNavigationTarget: E.tc },
  windows: { update: async () => {} }, scripting: { executeScript: async ({ target }) => (target.tabId === 999 ? new Promise(() => {}) : undefined) },
  downloads: { download: async ({ url }) => { const id = S.nd++; const item = { id, url, finalUrl: url, referrer: '', filename: '', state: 'in_progress', byExtensionId: 'me' }; S.dl.set(id, item); E.created.l.forEach((f) => f(item)); return id; },
    cancel: async (id) => { S.dl.get(id).state = 'interrupted'; }, search: async ({ id }) => [S.dl.get(id)], onCreated: E.created, onChanged: E.changed },
  runtime: { id: 'me', getURL: (p) => p, onMessage: E.msg, onStartup: E.su, onInstalled: E.si },
  identity: { getRedirectURL: () => 'x' },
};
globalThis.fetch = async () => ({ json: async () => ({ 'droploud.com': {} }) });
await import('../../extension/src/background.js');
export const send = (msg, tab) => new Promise((r) => E.msg.l[0](msg, { id: 'me', tab }, r));
export const tick = (ms = 50) => new Promise((r) => setTimeout(r, ms));
export const fire = (name) => { S.alarms.delete(name); return E.alarm.l[0]({ name }); };
export const runs = () => S.store.runs.map((r) => `${r.title}:${r.state}:${r.detail}`);
export const run = (t) => S.store.runs.find((r) => r.title === t);
export const tabOf = (t) => ({ id: S.store.private[run(t).id].tabId });
export const link = (k) => 'https://soundcloud.com/u/' + k;
