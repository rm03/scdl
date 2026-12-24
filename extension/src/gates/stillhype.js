// StillHype (stillhype.io). SoundCloud steps are verified by the site, so the user approves the
// sign-in; the adapter starts it, then unlocks and downloads.
(() => {
  const S = globalThis.SCDL;
  const clean = (t) => (t || '').replace(/\s+/g, ' ').trim();
  const find = (sel, pattern) => [...document.querySelectorAll(sel)].find((el) => S.visible(el) && pattern.test(clean(el.textContent)));
  const unlockButton = () => { const b = find('button', /^unlock download$/i); return b && !b.disabled ? b : null; };
  const unlocking = () => find('button', /^unlocking/i);
  const again = () => find('a', /download again/i);

  // The page embeds the gate in its Next.js flight data.
  function steps() {
    const flight = [...document.scripts].map((script) => {
      const chunk = script.textContent.match(/^\s*self\.__next_f\.push\(([\s\S]*)\)\s*;?\s*$/);
      try {
        return chunk ? JSON.parse(chunk[1])[1] || '' : '';
      } catch {
        return '';
      }
    }).join('');
    const start = flight.indexOf('[', flight.indexOf('"gate_steps":'));
    if (flight.indexOf('"gate_steps":') < 0) return null;
    for (let end = flight.indexOf(']', start); end > 0; end = flight.indexOf(']', end + 1)) {
      try {
        return JSON.parse(flight.slice(start, end + 1));
      } catch { /* a bracket inside the list; keep going */ }
    }
    return null;
  }

  const link = (value) => (/^https?:/.test(value || '') ? { url: value } : {});

  function items(list) {
    const out = [];
    const add = (kind, target) => out.push({ platform: 'soundcloud', kind, ...link(target) });
    for (const step of list) {
      const type = step.type || '';
      if (type === 'soundcloud_follow' || type === 'soundcloud_follow_artist') add('follow', step.target_user_id);
      else if (/^soundcloud_(like|repost|comment)$/.test(type)) add(type.split('_')[1], step.target_track_id);
      else if (type === 'soundcloud_bundle') {
        if (step.target_user_id) add('follow', step.target_user_id);
        for (const kind of ['like', 'repost', 'comment']) if (step[`sc_${kind}`]) add(kind, step.target_track_id);
      }
    }
    return out;
  }

  S.run(async (run) => {
    const list = await S.waitFor(steps, { message: 'Could not read the StillHype steps' });
    // The page can start the download on its own once every step is in, so announce it as soon as
    // the unlock begins.
    let announced = false;
    const announce = () => {
      if (announced || !(unlocking() || again())) return;
      announced = true;
      S.downloading(run);
    };
    new MutationObserver(announce).observe(document.body, { childList: true, subtree: true, characterData: true });

    const ready = () => unlockButton() || unlocking() || again();
    const started = `scdl:stillhype:${run.id}`;
    // Back from the sign-in, the page checks the step itself; give it a moment before calling the user.
    if (sessionStorage.getItem(started)) await S.waitFor(ready, { timeout: 25000 }).catch(() => {});
    if (!ready()) {
      const soundcloud = list.filter((s) => (s.type || '').startsWith('soundcloud_'));
      if (soundcloud.length) await S.expect(run, items(list));
      const step = soundcloud[0];
      const button = step && !sessionStorage.getItem(started)
        && await S.waitFor(() => find('button', /soundcloud/i), { timeout: 10000 }).catch(() => null);
      if (button) {
        sessionStorage.setItem(started, '1');
        await S.popups(true);
        S.click(button);
      }
      await S.needsUser('Approve SoundCloud, then finish the steps on the page', ready);
      await S.popups(false);
    }

    if (unlockButton()) {
      announced = true;
      await S.downloading(run);
      S.click(unlockButton());
    } else if (again() && !announced) {
      announced = true;
      await S.downloading(run);
      S.click(again());
    }
  });
})();
