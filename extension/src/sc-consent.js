// SoundCloud's "Allow <app> access to your account?" page. Presses Allow only when a run opened it, the app is that
// run's gate, and the user switched this on in settings. Otherwise it just tells the background to call the user over.
(async () => {
  const redirectUri = new URLSearchParams(location.search).get('redirect_uri');
  const answer = await chrome.runtime.sendMessage({ type: 'gate:consent', redirectUri }).catch(() => null);
  if (!answer?.approve) return;
  const sleep = (ms) => new Promise((resolve) => { // timers are slow in a background tab
    chrome.runtime.sendMessage({ type: 'gate:sleep', ms }).then(resolve, () => {});
    setTimeout(resolve, ms * 4);
  });
  for (let i = 0; i < 100; i++) {
    const allow = document.querySelector('button#submit_approval');
    if (allow && !allow.disabled) return allow.click();
    await sleep(100);
  }
})();
