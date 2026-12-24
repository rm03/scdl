(() => {
  'use strict';
  const ACTIVE = new Set(['queued', 'working', 'needs_you']);
  const STATE_TEXT = { queued: 'Waiting', working: 'Downloading', needs_you: 'Your turn', done: 'Downloaded', failed: 'Failed' };
  const $ = (id) => document.getElementById(id);

  function el(tag, props = {}, ...children) {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...children.filter(Boolean));
    return node;
  }

  async function send(message) {
    $('message').hidden = true;
    let reply;
    try { reply = await chrome.runtime.sendMessage(message); } catch { reply = { ok: false, error: 'The extension did not respond.' }; }
    if (reply && reply.ok === false) showError(reply.error || 'That did not work. Try again.');
    return reply;
  }

  function showError(text) {
    $('message').textContent = text;
    $('message').hidden = false;
  }

  function action(label, message) {
    const button = el('button', { type: 'button', textContent: label });
    button.addEventListener('click', async () => {
      button.disabled = true;
      await send(message);
      button.disabled = false;
    });
    return button;
  }

  // Leftover links come from third-party pages: only follow web URLs.
  function webLink(label, url) {
    let safe = false;
    try { safe = ['http:', 'https:'].includes(new URL(url).protocol); } catch { /* not a URL */ }
    return safe ? el('a', { href: url, target: '_blank', rel: 'noreferrer', textContent: label }) : el('span', { textContent: label });
  }

  function heading(run) {
    return [
      el('p', { className: 'title', textContent: run.title || run.permalink || 'Track' }),
      run.artist ? el('p', { className: 'muted', textContent: run.artist }) : null,
    ];
  }

  function status(run) {
    const node = el('p', { className: 'state', textContent: STATE_TEXT[run.state] || run.state });
    node.dataset.state = run.state;
    return node;
  }

  function outcome(run) {
    const parts = [];
    if (run.leftovers?.length) {
      const list = el('ul', {}, ...run.leftovers.map((item) => el('li', {}, webLink(item.label || item.url, item.url))));
      parts.push(el('div', { className: 'leftovers' },
        el('p', { textContent: 'Still on your accounts:' }), list,
        ACTIVE.has(run.state) || !run.leftovers.some((l) => l.retry) ? null : action('Retry cleanup', { type: 'run:cleanup', runId: run.id })));
    }
    return parts;
  }

  function render(runs) {
    // Cleaning up happens after the download is over, so it isn't shown.
    const list = (Array.isArray(runs) ? runs : []).map((run) => (run.state === 'cleaning' ? { ...run, state: run.failed ? 'failed' : 'done' } : run));
    const active = list.filter((run) => ACTIVE.has(run.state));
    const recent = list.filter((run) => !ACTIVE.has(run.state)).slice(0, 10);

    $('current').replaceChildren(...active.map((run) => el('div', { className: 'card' },
      ...heading(run),
      status(run),
      run.state === 'needs_you' && run.detail ? el('p', { className: 'detail', textContent: run.detail }) : null,
      ...outcome(run),
      el('div', { className: 'actions' },
        run.state === 'needs_you' ? action('Show tab', { type: 'run:focus', runId: run.id }) : null,
        action('Cancel', { type: 'run:cancel', runId: run.id })))));

    $('recent-list').replaceChildren(...recent.map((run) => el('li', {},
      ...heading(run),
      status(run),
      run.state === 'failed' && run.detail ? el('p', { className: 'detail', textContent: run.detail, title: run.why ?? '' }) : null,
      ...outcome(run))));

    $('recent').hidden = !recent.length;
    $('empty').hidden = list.length > 0;
  }

  // The current tab's track URL, or null.
  function trackUrl(href) {
    let url;
    try { url = new URL(href); } catch { return null; }
    if (url.protocol !== 'https:' || !/^((www|m)\.)?soundcloud\.com$/.test(url.hostname)) return null;
    const parts = url.pathname.split('/').filter(Boolean);
    const reservedUser = /^(you|discover|tags|search|stream|charts|settings|messages|notifications|upload|pages|people|stations|feed)$/;
    const reservedSlug = /^(tracks|popular-tracks|albums|sets|reposts|likes|followers|following|comments|spotlight|toptracks)$/;
    if (parts.length < 2 || parts.length > 3 || reservedUser.test(parts[0]) || reservedSlug.test(parts[1])) return null;
    if (parts[2] && !parts[2].startsWith('s-')) return null;
    return `https://soundcloud.com/${parts.join('/')}`;
  }

  $('settings').addEventListener('click', () => chrome.runtime.openOptionsPage());

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.runs) render(changes.runs.newValue);
  });
  chrome.storage.local.get('runs').then((stored) => render(stored.runs));

  chrome.tabs.query({ active: true, currentWindow: true }).then(([tab]) => {
    const permalink = trackUrl(tab?.url);
    if (!permalink) return;
    $('track-action').hidden = false;
    $('download').addEventListener('click', async () => {
      $('download').disabled = true;
      await send({ type: 'run:start', permalink });
      $('download').disabled = false;
    });
  });
})();
