(() => {
  'use strict';
  const DEFAULTS = { email: '', name: '', comments: ['🔥🔥'], cleanup: true, closeTab: true, autoApprove: true };
  const TEXT = ['email', 'name'];
  const TOGGLES = ['cleanup', 'closeTab', 'autoApprove'];
  const $ = (id) => document.getElementById(id);

  const dirty = new Set();
  let timer = 0;
  let writing = Promise.resolve();

  function valueOf(key) {
    if (TOGGLES.includes(key)) return $(key).checked;
    if (key === 'comments') {
      const lines = $(key).value.split('\n').map((line) => line.trim()).filter(Boolean);
      return lines.length ? lines : DEFAULTS.comments;
    }
    return $(key).value.trim();
  }

  function saved(state, text) {
    $('saved').dataset.state = state;
    $('saved').textContent = text;
  }

  function flush() {
    clearTimeout(timer);
    if (!dirty.size) return writing;
    const changes = Object.fromEntries([...dirty].map((key) => [key, valueOf(key)]));
    dirty.clear();
    writing = writing.then(async () => {
      try {
        const { settings } = await chrome.storage.local.get('settings');
        await chrome.storage.local.set({ settings: { ...settings, ...changes } });
        saved('saved', 'Saved');
      } catch {
        saved('error', 'Could not save. Reload this page.');
      }
    });
    return writing;
  }

  function changed(event) {
    const key = event.target.id;
    if (!(key in DEFAULTS)) return;
    dirty.add(key);
    saved('saving', 'Saving…');
    clearTimeout(timer);
    timer = setTimeout(flush, event.type === 'change' ? 0 : 400);
  }

  async function send(message) {
    try { return await chrome.runtime.sendMessage(message); } catch { return null; }
  }

  // The switch shows whether Spotify is connected: turning it on signs in, turning it off forgets the sign-in.
  async function refreshSpotify() {
    $('spotify').checked = !!(await send({ type: 'spotify:status' }))?.connected;
    $('spotify').disabled = false;
  }

  async function toggleSpotify() {
    const on = $('spotify').checked;
    $('spotify').disabled = true;
    $('spotify-state').hidden = true;
    const reply = await send({ type: on ? 'spotify:connect' : 'spotify:disconnect' });
    if (!reply?.ok) {
      $('spotify-state').textContent = reply?.error || 'That did not work. Try again.';
      $('spotify-state').hidden = false;
    }
    await refreshSpotify();
  }

  async function load() {
    const { settings } = await chrome.storage.local.get('settings');
    const current = { ...DEFAULTS, ...settings };
    for (const key of TEXT) $(key).value = current[key];
    for (const key of TOGGLES) $(key).checked = current[key];
    $('comments').value = current.comments.join('\n');
    // Listen only once the stored values are shown, so nothing overwrites them.
    $('form').addEventListener('input', changed);
    $('form').addEventListener('change', changed);
    $('form').inert = false;
  }

  $('form').inert = true;
  $('form').addEventListener('submit', (event) => event.preventDefault());
  window.addEventListener('pagehide', flush);
  document.addEventListener('visibilitychange', () => { if (document.hidden) flush(); });

  $('spotify').addEventListener('change', toggleSpotify);

  load();
  refreshSpotify();
})();
