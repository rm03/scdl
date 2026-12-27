// Runs on soundcloud.com. Makes API calls as the signed-in user, from the page's own origin,
// so the session token never leaves this tab. Only the paths listed here can be called.
(() => {
  if (globalThis.__scdlBridge) return;
  globalThis.__scdlBridge = true;

  const API = 'https://api-v2.soundcloud.com';
  const ALLOWED = [
    ['GET', /^\/(me|resolve)$/],
    ['GET', /^\/tracks\/\d+(\/download)?$/],
    ['GET', /^\/users\/\d+(\/followings\/ids|\/comments)?$/],
    ['GET', /^\/me\/track_likes\/ids$/],
    ['GET', /^\/me\/track_reposts\/\d+$/],
    ['PUT', /^\/me\/track_reposts\/\d+$/],
    ['PUT', /^\/users\/\d+\/track_likes\/\d+$/],
    ['DELETE', /^\/me\/(followings|track_reposts)\/\d+$/],
    ['DELETE', /^\/users\/\d+\/track_likes\/\d+$/],
    ['DELETE', /^\/comments\/\d+$/],
  ];

  let clientId;
  async function getClientId() {
    if (clientId) return clientId;
    const find = (s) => s.match(/"hydratable":"apiClient","data":\{"id":"([^"]+)"/)?.[1];
    for (const s of document.scripts) if (!s.src && (clientId = find(s.textContent))) return clientId;
    clientId = find(await (await fetch('https://soundcloud.com/discover')).text());
    return clientId;
  }

  async function call({ method = 'GET', path, query = {} }) {
    if (!ALLOWED.some(([m, re]) => m === method && re.test(path))) return { status: 0, error: 'not allowed' };
    const url = new URL(API + path);
    for (const [k, v] of Object.entries(query)) if (v != null) url.searchParams.set(k, v);
    url.searchParams.set('client_id', (await getClientId()) ?? '');
    const token = document.cookie.match(/(?:^|; )oauth_token=([^;]+)/)?.[1];
    const headers = token ? { Authorization: `OAuth ${decodeURIComponent(token)}` } : {};
    const res = await fetch(url, { method, headers, signal: AbortSignal.timeout(20_000) });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { /* non-JSON body */ }
    return { status: res.status, data, signedIn: !!token };
  }

  chrome.runtime.onMessage.addListener((msg, sender, reply) => {
    if (sender.id !== chrome.runtime.id) return;
    if (msg?.type === 'sc:ping') return void reply(true);
    if (msg?.type !== 'sc:call') return;
    call(msg).then(reply, (e) => reply({ status: 0, error: String(e?.message ?? e) }));
    return true;
  });
})();
