// PumpYourSound fangates (/f/...). SoundCloud approval is the user's; the adapter opens it, sends the
// comment and presses Download.
(() => {
  const S = globalThis.SCDL;
  const form = () => document.querySelector('#frm-freeDownloadForm');
  const q = (sel) => form()?.querySelector(sel);
  const stepMarks = () => [...(form()?.querySelectorAll('.fangateStep--soundcloud, .fangateStep--comment') || [])];
  const bare = (url) => url.split('?')[0];
  const soundcloudLinks = (el) => [...(el?.querySelectorAll('a[href*="soundcloud.com/"]') || [])].map((a) => bare(a.href));

  // "You will follow: ..." and "You will repost and like: ..." are spelled out under the steps.
  function items() {
    const follow = soundcloudLinks(q('#who-will-you-follow'));
    const out = follow.map((url) => ({ platform: 'soundcloud', kind: 'follow', url }));
    const blocks = [...(form()?.querySelectorAll('div') || [])].filter((d) => /^\s*You will (repost|like)/i.test(d.textContent));
    let target;
    for (const block of blocks) {
      const lead = block.textContent.split(':')[0];
      for (const url of soundcloudLinks(block)) {
        target ||= url;
        if (/repost/i.test(lead)) out.push({ platform: 'soundcloud', kind: 'repost', url });
        if (/like/i.test(lead)) out.push({ platform: 'soundcloud', kind: 'like', url });
      }
    }
    if (q('.fangate-send-comment')) out.push({ platform: 'soundcloud', kind: 'comment', ...(target ? { url: target } : {}) });
    return out;
  }

  S.run(async (run) => {
    await S.waitFor(form, { message: 'PumpYourSound did not show the download form' });
    const download = await S.waitFor(() => q('input[type="submit"][name="send"]'), { message: 'No Download button on this gate' });
    // If the user presses Download themselves, the extension still needs to know.
    download.addEventListener('click', () => S.downloading(run), { once: true });

    const connect = q('.socBtn__soundcloud.sn-connect-with-soundcloud');
    const comment = q('.fangate-send-comment');
    if (connect || comment) await S.expect(run, items());

    // The unfinished look of each step number. A change means the site has ticked it off.
    const key = `scdl:pys:${run.id}`;
    const before = JSON.parse(sessionStorage.getItem(key) || 'null') || stepMarks().map((el) => el.className.trim());
    const ticked = (kind) => stepMarks().some((el, i) => el.classList.contains(`fangateStep--${kind}`) && el.className.trim() !== before[i]);

    const step = async (kind, button, reason) => {
      if (!button || ticked(kind)) return;
      sessionStorage.setItem(key, JSON.stringify(before));
      await S.popups(true);
      S.click(button);
      await S.needsUser(reason, () => ticked(kind));
      await S.popups(false);
    };

    await step('soundcloud', connect, 'Approve SoundCloud in the popup, then press Download');
    if (comment && !ticked('comment')) {
      const input = q('input[name="fangate_comment"]');
      if (input) {
        S.setValue(input, run.settings.comment);
        input.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true })); // the button's link is rebuilt on keyup
      }
      await step('comment', comment, 'Approve the comment on SoundCloud, then press Download');
    }
    const instagram = q('.instagram_follow_box');
    if (instagram) {
      await S.send({ type: 'gate:popups', allow: true, autoClose: true });
      S.click(instagram);
      await S.sleep(2500);
      await S.popups(false);
    }

    await S.downloading(run);
    S.click(download);
    await S.sleep(4000);
    if (S.hasCaptcha(form())) await S.needsUser('Tick the captcha and press Download', () => !S.hasCaptcha(form() || document.createElement('div')));
  });
})();
