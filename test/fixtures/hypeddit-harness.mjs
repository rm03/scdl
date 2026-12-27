// Shared by the gate tests: a page with every request blocked, a stubbed chrome.runtime,
// and the real content scripts injected. Import only; no side effects.
import { readFileSync } from 'node:fs';
import { chromium } from 'playwright';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');

export const launch = () => chromium.launch({ ignoreDefaultArgs: ['--disable-popup-blocking'] });

export async function openGate(browser, { url, html, adapter, settings = {}, cfg = {}, replies = {} }) {
  const context = await browser.newContext();
  await context.route('**/*', (route) => (route.request().url().split('?')[0] === url
    ? route.fulfill({ contentType: 'text/html; charset=utf-8', body: html })
    : route.abort()));
  await context.addInitScript(({ settings, cfg, replies }) => {
    window.__cfg = cfg;
    window.__log = [];
    window.open = () => null; // what a content-script click gets from the popup blocker
    window.chrome = {
      runtime: {
        onMessage: { addListener: () => {} },
        sendMessage: async (msg) => {
          if (msg.type === 'gate:sleep') return void await new Promise((r) => setTimeout(r, msg.ms));
          window.__log.push(msg);
          if (msg.type === 'gate:popups') window.__popups = msg.allow;
          if (msg.type === 'gate:hello') {
            return { run: 'run' in replies ? replies.run : { id: 'run1', title: 'T', settings: {
              email: 'a@example.com', name: 'Sam', comment: '🔥🔥', ...settings } } };
          }
          if (msg.type === 'gate:perform') return { ok: replies.performOk ?? true };
          return { ok: true };
        },
      },
    };
  }, { settings, cfg, replies });
  const page = await context.newPage();
  await page.goto(url);
  const inject = async () => {
    for (const file of ['common.js', adapter]) {
      await page.addScriptTag({ content: read(`../../extension/src/gates/${file}`) });
    }
  };
  await inject();
  const log = () => page.evaluate(() => window.__log);
  // Waits for a message type or a fixture event, then returns the whole log.
  const until = async (type, timeout = 30000) => {
    await page.waitForFunction((t) => window.__log.some((m) => m.type === t), type, { timeout });
    return log();
  };
  return { page, context, log, until, inject };
}

export const fixture = read;
