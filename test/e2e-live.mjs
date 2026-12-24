// Manual check against the real sites, signed out: node test/e2e-live.mjs [soundcloud track url...]
// Loads the extension in a throwaway profile, clicks the button on each track and waits for the run to end.
import { chromium } from 'playwright';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const tracks = process.argv.slice(2);
const ext = resolve(import.meta.dirname, '../extension');
const dir = await mkdtemp(join(tmpdir(), 'scdl-'));
const ctx = await chromium.launchPersistentContext(dir, {
  channel: 'chromium', headless: true, acceptDownloads: true, viewport: { width: 1280, height: 900 },
  args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`],
});
try {
  const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker', { timeout: 15000 }));
  sw.on('console', (m) => console.log('  [worker]', m.text()));
  await sw.evaluate((email) => chrome.storage.local.set({ settings: { email, name: 'Sam' } }), process.env.SCDL_EMAIL ?? '');
  for (const url of tracks) {
    const page = await ctx.newPage();
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    const button = page.locator('.listenEngagement .scdl-btn').first();
    await button.waitFor({ timeout: 25000 });
    const t = Date.now();
    await button.evaluate((b) => b.click()); // a sign-in pop-up may cover the page
    let run; let opened = null;
    for (let i = 0; i < 600; i++) {
      run = (await sw.evaluate(() => chrome.storage.local.get('runs'))).runs?.[0];
      if (run?.detail === 'Downloading') opened ??= Date.now() - t;
      if (['done', 'failed', 'needs_you'].includes(run?.state)) break;
      await page.waitForTimeout(100);
    }
    const files = await sw.evaluate(() => chrome.downloads.search({ orderBy: ['-startTime'], limit: 1 }));
    const f = files[0];
    console.log(JSON.stringify({ url, state: run?.state, detail: run?.detail, usesTab: run?.usesTab, startedAfterMs: opened, doneAfterMs: Date.now() - t,
      file: run?.filename, bytes: f && (await stat(f.filename).catch(() => null))?.size, button: await button.innerText() }));
    await page.close();
  }
} finally {
  await ctx.close();
  await rm(dir, { recursive: true, force: true });
}
