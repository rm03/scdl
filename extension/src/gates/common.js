// Shared helpers for gate content scripts. Classic script, loaded before every adapter
// in the same isolated world. Exposes globalThis.SCDL:
//
//   send(msg)                      -> Promise(response)   chrome.runtime.sendMessage
//   status(detail)                 -> Promise             gate:status
//   popups(allow)                  -> Promise             gate:popups (await before clicking)
//   sleep(ms)                      -> Promise
//   waitFor(fn, {timeout=30000, interval=200, message})
//                                  -> Promise(first truthy fn()); REJECTS with Error on timeout
//   visible(el)                    -> boolean (rendered, has size, not visibility:hidden)
//   click(el)                      -> el.click(); throws if el is missing
//   setValue(input, value)         native value setter + input/change events (works with React)
//   hasCaptcha(root=document)      -> boolean, a visible captcha challenge widget
//   needsUser(reason, untilFn, {timeout=600000})
//                                  sends gate:needsYou, waits for untilFn() truthy, sends gate:status
//   expect(run, items)             gate:expect, sent once per run per item set (survives reloads)
//   downloading(run)               gate:downloading + remembers it, so run() stays silent on
//                                  any later page load in this tab for the same run
//   run(adapter)                   gate:hello; does nothing if run is null; else awaits
//                                  adapter(run), where run = {id,title,settings:{email,name,comment}}.
//                                  A throw becomes gate:fail with the error message.
//   stop(message)                -> Error               throw it for a reason the user should read
(() => {
  if (globalThis.SCDL) return;

  const send = async (msg) => chrome.runtime.sendMessage(msg);
  // Chrome holds back timers in background tabs to about one a second, so the worker does the waiting there.
  const sleep = (ms) => new Promise((resolve) => {
    if (document.hidden && ms < 1000) send({ type: 'gate:sleep', ms }).then(resolve, () => {});
    setTimeout(resolve, ms);
  });

  async function waitFor(fn, { timeout = 30000, interval = 200, message, tell = false } = {}) {
    const end = Date.now() + timeout;
    for (;;) {
      const value = fn();
      if (value) return value;
      if (Date.now() >= end) throw Object.assign(new Error(message || 'Timed out waiting for the page'), { tell });
      await sleep(interval);
    }
  }

  function visible(el) {
    if (!el || !el.isConnected) return false;
    if (getComputedStyle(el).visibility === 'hidden') return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function click(el) {
    if (!el) throw new Error('Expected a control that is not on the page');
    el.click();
  }

  function setValue(input, value) {
    const proto = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }

  const CAPTCHA = [
    'iframe[src*="recaptcha"]', 'iframe[src*="hcaptcha.com"]', 'iframe[src*="challenges.cloudflare.com"]',
    '.g-recaptcha', '.h-captcha', '.cf-turnstile',
  ].join(',');

  function hasCaptcha(root = document) {
    return [...root.querySelectorAll(CAPTCHA)].some((el) => {
      // The invisible-reCAPTCHA badge is on many pages and asks nothing of the user.
      if (el.closest('.grecaptcha-badge') || el.dataset.size === 'invisible') return false;
      if (/size=invisible/.test(el.getAttribute('src') || '')) return false;
      if (!visible(el)) return false;
      const rect = el.getBoundingClientRect();
      return rect.width >= 50 && rect.height >= 40 && rect.bottom + scrollY > 0;
    });
  }

  async function needsUser(reason, untilFn, { timeout = 600000 } = {}) {
    await send({ type: 'gate:needsYou', reason });
    const value = await waitFor(untilFn, { timeout, interval: 500, message: `Not finished in time: ${reason}`, tell: true });
    await send({ type: 'gate:status', detail: 'Resuming' });
    return value;
  }

  async function expect(run, items) {
    const key = `scdl:expect:${run.id}:${JSON.stringify(items)}`;
    if (sessionStorage.getItem(key)) return;
    const res = await send({ type: 'gate:expect', items });
    if (res && res.ok === false) throw new Error(res.error || 'Could not record the current account state');
    sessionStorage.setItem(key, '1');
  }

  async function downloading(run) {
    sessionStorage.setItem(`scdl:downloading:${run.id}`, '1');
    await send({ type: 'gate:downloading' });
  }

  const stop = (message) => Object.assign(new Error(message), { tell: true });

  let running = false;
  async function run(adapter) {
    if (running) return;
    running = true;
    let info;
    try {
      info = (await send({ type: 'gate:hello' }))?.run;
    } catch {
      info = null;
    }
    if (!info || sessionStorage.getItem(`scdl:downloading:${info.id}`)) {
      running = false;
      return;
    }
    try {
      await adapter(info);
    } catch (error) {
      try {
        await send({ type: 'gate:fail', reason: error?.message || String(error), tell: !!error?.tell });
      } catch { /* extension reloaded; nothing left to tell */ }
    }
  }

  globalThis.SCDL = {
    send, sleep, waitFor, visible, click, setValue, hasCaptcha, needsUser, stop, expect, downloading, run,
    status: (detail) => send({ type: 'gate:status', detail }),
    popups: (allow) => send({ type: 'gate:popups', allow }),
  };
})();
