// Influence Planner (gate.influenceplanner.com, linked as ipln.io). Signing in with SoundCloud follows the artist and
// likes and reposts the track; some gates then want a comment. "Superfan" also lets the site like and repost the
// artist's future tracks. Where a gate requires it, it is unsubscribed afterwards; with cleanup off the user is asked.
(() => {
  const S = globalThis.SCDL;
  const clean = (t) => (t || '').replace(/\s+/g, ' ').trim();
  const buttons = (type) => [...document.querySelectorAll(`button[type="${type}"]`)].filter((b) => !b.closest('[hidden]'));
  const main = () => buttons('button').find((b) => /^download$/i.test(clean(b.textContent)));
  const connect = () => buttons('submit').find((b) => /soundcloud/i.test(b.textContent));
  const send = () => buttons('submit').find((b) => /^download$/i.test(clean(b.textContent)));
  const emailBox = () => document.querySelector('form input[placeholder*="email" i]');
  const commentBox = () => document.querySelector('form input[placeholder*="comment" i]');
  // The spinner lies over the button, next to it in the page. While the page redraws there is no button at all.
  const busy = () => !S.visible(main()) || !!main().parentElement.querySelector('.animate-spin');
  const unlocked = () => !!main()?.querySelector('.lucide-download');
  const toast = () => clean(document.querySelector('[data-sonner-toast]')?.textContent);

  // The page embeds the gate in its Next.js flight data.
  function readGate() {
    const flight = [...document.scripts].map((script) => {
      const chunk = script.textContent.match(/^\s*self\.__next_f\.push\(([\s\S]*)\)\s*;?\s*$/);
      try { return (chunk && JSON.parse(chunk[1])[1]) || ''; } catch { return ''; }
    }).join('');
    const at = flight.indexOf('"gate":{');
    if (at < 0) return null;
    const start = at + '"gate":'.length;
    for (let end = flight.indexOf('}', start); end > 0; end = flight.indexOf('}', end + 1)) {
      try { return JSON.parse(flight.slice(start, end + 1)); } catch { /* a brace inside the gate; keep going */ }
    }
    return null;
  }

  // Without a url the item means the track the user clicked.
  function trackLink(gate, run) {
    const id = /(\d+)$/.exec(gate.trackUrn || '')?.[1];
    return id && id !== String(run.trackId) ? { url: `https://api.soundcloud.com/tracks/${id}` } : {};
  }

  function connectItems(gate, run) {
    const track = trackLink(gate, run);
    const out = [
      { platform: 'soundcloud', kind: 'follow', url: `https://soundcloud.com/${gate.ownerPermalink}` },
      { platform: 'soundcloud', kind: 'like', ...track },
      { platform: 'soundcloud', kind: 'repost', ...track },
    ];
    if (gate.commentRequired) out.push({ platform: 'soundcloud', kind: 'comment', ...track });
    if (gate.additionalAccounts?.length) {
      out.push({ platform: 'other', label: 'Follows of the other artists on this gate', url: 'https://soundcloud.com/you/following' });
    }
    if (gate.superfanRequired) {
      out.push({ platform: 'gate', label: `Superfan of ${gate.ownerPermalink}: unsubscribe to stop automatic likes and reposts`, url: 'https://influenceplanner.com/superfan/artists' });
    }
    return out;
  }

  // ---- Superfan clean-up: what the site's own "My artists" page does. Its API only answers its own pages. ----
  const API = 'https://api.influenceplanner.com/superfan/v1/me/artists';
  const connectedAt = (runId) => `scdl:ipln:connected:${runId}`;
  const MINUTE = 60_000;

  async function subscriptions() {
    const all = new Map();
    for (let page = 0; page < 40; page++) {
      const res = await fetch(`${API}?offset=${page * 25}&limit=25`, { credentials: 'include' });
      const answer = res.ok ? await res.json() : null;
      const rows = answer?.results ?? (answer?.totalElements === 0 ? [] : null); // an empty list has `results: null`
      if (!Array.isArray(rows)) throw new Error('Could not read the Superfan list');
      const known = all.size;
      for (const row of rows) all.set(row.artistUserId, row);
      if (answer.last || rows.length < 25 || all.size === known) break;
    }
    return [...all.values()];
  }

  // Only subscriptions this gate made since the user pressed Connect. One from long before was the user's own; anything
  // in between is not clear enough to touch, so it is reported as still there.
  async function unsubscribe(runId) {
    const since = Number(sessionStorage.getItem(connectedAt(runId)));
    if (!since) { // never connected; `untouched` also needs that nothing was sent with an earlier sign-in
      return { ok: true, undone: [], untouched: !sessionStorage.getItem(`scdl:downloading:${runId}`) };
    }
    const slug = location.pathname.split('/').filter(Boolean)[0];
    const owner = readGate()?.ownerPermalink?.toLowerCase();
    const made = (row) => new Date(row.createdAt).getTime();
    const mine = (row) => row.subscribedVia === slug && made(row) >= since - 2 * MINUTE;
    const rows = await subscriptions();
    const fresh = rows.filter(mine);
    if (!fresh.length) {
      const own = rows.find((row) => row.permalink?.toLowerCase() === owner);
      return { ok: !!own && made(own) < since - 24 * 60 * MINUTE, undone: [] };
    }
    for (const row of fresh) {
      await fetch(`${API}/${encodeURIComponent(row.artistUserId)}`, { method: 'DELETE', credentials: 'include' });
    }
    const left = new Set((await subscriptions()).map((row) => row.artistUserId));
    const gone = fresh.filter((row) => !left.has(row.artistUserId));
    return { ok: gone.length === fresh.length, undone: gone.map((row) => `Unsubscribed as a Superfan of ${row.username || row.permalink}`) };
  }

  // The page fetches the whole file before it saves it, which can take minutes for a WAV.
  async function getFile(run, button) {
    await S.downloading(run);
    S.click(button);
    await S.sleep(1000);
    if (commentBox() && !busy() && !toast()) { // the form did not go through
      await S.needsUser('Check the comment and press Download on the page', () => !commentBox() || busy() || toast());
      await S.downloading(run);
    }
    let told = Date.now();
    while (busy() && !toast()) {
      if (Date.now() - told > 20000) {
        told = Date.now();
        await S.downloading(run);
      }
      await S.sleep(500);
    }
    await S.sleep(500); // a refusal shows its message as the button comes back
    if (/download is ready/i.test(toast())) {
      await S.needsUser('The file is on another site. Press Open on the page to get it', () => !toast());
      await S.downloading(run);
    } else if (toast()) {
      throw S.stop(toast());
    } else {
      await S.downloading(run);
    }
  }

  // In a background tab the page can stop at a hidden draft of itself: it waits for a screen update to swap the real one
  // in, and Chrome gives hidden tabs none. A change of theme makes it draw anyway. That happens by itself unless the
  // system theme is dark, so then the page is told, as another of its tabs would, that the theme changed and changed back.
  async function drawn() {
    const soon = (timeout) => S.waitFor(main, { timeout }).then(() => true, () => false);
    if (await soon(1500) || !document.hidden) return;
    const theme = (newValue) => window.dispatchEvent(new StorageEvent('storage', { key: 'theme', newValue }));
    const now = localStorage.getItem('theme') || 'dark';
    theme(now === 'light' ? 'dark' : 'light');
    const done = await soon(4000);
    theme(now);
    if (!done) await S.send({ type: 'gate:show' });
  }

  if (location.hostname !== 'gate.influenceplanner.com') return;
  chrome.runtime.onMessage.addListener((msg, sender, reply) => {
    if (msg?.type !== 'gate:undo') return;
    unsubscribe(msg.runId).then(reply, () => reply({ ok: false, undone: [] }));
    return true;
  });
  S.run(async (run) => {
    await S.status('Reading the Influence Planner page');
    const gate = await S.waitFor(readGate, { message: 'Could not read the Influence Planner gate' });
    if (gate.active === false) throw S.stop('The artist has closed this download');
    // The button spins until the site has said what is still missing.
    await drawn();
    await S.waitFor(() => !busy(), { message: 'Influence Planner did not show the download button' });

    if (main().disabled) throw S.stop('No download attempts left on this gate. Try again later');
    if (unlocked()) return getFile(run, main());

    S.click(main()); // locked: shows what is missing
    await S.waitFor(() => commentBox() || (main()?.disabled && connect()), { message: 'Influence Planner did not show the next step' });

    if (commentBox()) {
      await S.expect(run, [{ platform: 'soundcloud', kind: 'comment', ...trackLink(gate, run) }]);
      await S.status('Sending the comment');
      S.setValue(commentBox(), run.settings.comment);
      return getFile(run, await S.waitFor(() => !send()?.disabled && send(), { message: 'Influence Planner did not accept the comment' }));
    }

    await S.status('Checking what is already on your account');
    await S.expect(run, connectItems(gate, run));
    if (gate.emailRequired && run.settings.email) S.setValue(emailBox(), run.settings.email);
    // The sign-in is a full-page trip; this script starts again on the way back.
    const tried = `scdl:ipln:${run.id}`;
    const again = sessionStorage.getItem(tried);
    const never = () => false;
    // The page leaves for the sign-in as soon as this is accepted. The first time counts: that is when it signs you up.
    document.addEventListener('submit', () => {
      if (!sessionStorage.getItem(connectedAt(run.id))) sessionStorage.setItem(connectedAt(run.id), String(Date.now()));
    }, true);
    if (gate.superfanRequired && !run.settings.cleanup) { // nothing would unsubscribe them
      return S.needsUser(`Connecting makes you a Superfan: ${gate.ownerPermalink}'s new tracks get liked and reposted from your account, and cleanup is off. Press Connect to accept, or close the tab`, never);
    }
    if (again) return S.needsUser('The sign-in did not unlock the download. Finish the steps on the page', never);
    if (gate.emailRequired && !run.settings.email) return S.needsUser('Enter your email and press Connect', never);
    sessionStorage.setItem(tried, '1');
    await S.status('Signing in with SoundCloud');
    S.click(connect());
    await S.sleep(20000);
    await S.needsUser('Finish the SoundCloud sign-in on the page', never);
  });
})();
