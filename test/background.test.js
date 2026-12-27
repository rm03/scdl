import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { S, E, send, tick, fire, run, tabOf, link } from './fixtures/chrome-fake.mjs';

after(() => setTimeout(() => process.exit(), 200)); // the worker's own timers would keep the process alive
const start = async (k) => { await send({ type: 'run:start', permalink: link(k) }); await tick(); };
const like = (k) => ({ platform: 'soundcloud', kind: 'like', url: link(k) });

test('two tracks at once both run, and a double click is one run', async () => {
  await Promise.all(['d1', 'd2', 'd3', 'd3'].map((k) => send({ type: 'run:start', permalink: link(k) })));
  await tick();
  for (const k of ['d1', 'd2', 'd3']) assert.equal(run(k).detail, 'Downloading');
  assert.equal(S.store.runs.length, 3);
});

test('a SoundCloud tab that is asleep does not hold anything up', async () => {
  S.asleep = true;
  const probe = await Promise.race([send({ type: 'track:probe', permalink: link('d9') }), tick(1000)]);
  S.asleep = false;
  assert.equal(probe?.kind, 'direct');
});

test('cancel stops the download', async () => {
  await send({ type: 'run:cancel', runId: run('d1').id });
  await tick();
  assert.equal(run('d1').detail, 'Cancelled');
  assert.equal(S.dl.get(S.store.private[run('d1').id].downloadId).state, 'interrupted');
});

test('a waiting run neither times out nor touches the active gate', async () => {
  await start('a'); await start('b');
  assert.equal(run('b').state, 'queued');
  await send({ type: 'gate:popups', allow: true }, tabOf('a'));
  assert.ok(!S.alarms.has(`timeout:${run('b').id}`));
  await send({ type: 'run:cancel', runId: run('b').id });
  assert.equal(S.popups.length, 2);
});

test('a gate run does not claim a download the extension started itself', async () => {
  await send({ type: 'gate:expect', items: [like('a'), { platform: 'other', label: 'Instagram', url: 'https://instagram.com/x' }] }, tabOf('a'));
  await send({ type: 'gate:downloading' }, tabOf('a'));
  await start('d4');
  assert.equal(S.store.private[run('a').id].downloadId, undefined);
});

test('cleanup never removes what the user adds afterwards', async () => {
  const { id } = run('a');
  S.liked.add(1);
  await send({ type: 'gate:fail', reason: 'x' }, tabOf('a'));
  await fire(`sweep1:${id}`); await tick();
  assert.deepEqual(run('a').undone, ['Removed like']);
  assert.ok(!S.alarms.has(`sweep1:${id}`));
  S.liked.add(1); // the user's own like
  await fire(`sweep2:${id}`); await tick();
  await send({ type: 'run:cleanup', runId: id });
  assert.ok(S.liked.has(1));
});

test('a like the gate adds only after the first cleanup is still caught, but not days later', async () => {
  await start('c1');
  const { id } = run('c1');
  await send({ type: 'gate:expect', items: [like('c1')] }, tabOf('c1'));
  await send({ type: 'gate:fail', reason: 'x' }, tabOf('c1'));
  await fire(`sweep1:${id}`); await tick();
  S.liked.add(3);
  await fire(`sweep2:${id}`); await tick();
  assert.ok(!S.liked.has(3));
  S.liked.add(3);
  await send({ type: 'run:cleanup', runId: id });
  assert.ok(S.liked.has(3));
});

test('a failed removal is listed and retried', async () => {
  await start('b');
  const { id } = run('b');
  await send({ type: 'gate:expect', items: [like('b')] }, tabOf('b'));
  S.liked.add(2); S.failDelete = true;
  await send({ type: 'gate:fail', reason: 'x' }, tabOf('b'));
  await fire(`sweep1:${id}`); await tick();
  assert.deepEqual(run('b').leftovers, [{ label: 'Like', url: link('b'), retry: true }]);
  S.failDelete = false;
  await fire(`sweep2:${id}`); await tick();
  assert.ok(!S.liked.has(2));
  assert.deepEqual(run('b').leftovers, []);
});

test('a technical failure is shown in plain words, a useful reason as it is', async () => {
  await start('f1');
  await send({ type: 'gate:fail', reason: 'Stuck on step 3' }, tabOf('f1'));
  assert.match(run('f1').detail, /^Could not get the file from /);
  assert.equal(run('f1').why, 'Stuck on step 3');
  await start('f2');
  await send({ type: 'gate:fail', reason: 'This page has no download', tell: true }, tabOf('f2'));
  assert.equal(run('f2').detail, 'This page has no download');
});

test('SoundCloud approval is pressed in a window the gate opened, not in one opened from elsewhere', async () => {
  await start('w');
  const ask = (id) => send({ type: 'gate:consent', redirectUri: `https://api.${run('w').gateHost}/callback` }, { id, windowId: 1 });
  E.tc.l[0]({ tabId: 901, sourceTabId: tabOf('w').id });
  E.tc.l[0]({ tabId: 902, sourceTabId: 7 });
  await tick();
  assert.equal((await ask(901)).approve, true);
  assert.notEqual((await ask(902))?.approve, true);
  await send({ type: 'gate:fail', reason: 'x' }, tabOf('w'));
});

test('a sweep that hangs keeps its alarm, and a reload picks the run up again', async () => {
  await start('c');
  const { id } = run('c');
  await send({ type: 'gate:expect', items: [like('c')] }, tabOf('c'));
  await send({ type: 'gate:fail', reason: 'x' }, tabOf('c'));
  S.hang = true;
  E.alarm.l[0]({ name: `sweep1:${id}` }); await tick();
  assert.ok(S.alarms.has(`sweep1:${id}`));
  S.alarms.clear();
  await E.si.l[0]({ reason: 'update' });
  assert.ok(S.alarms.has(`sweep1:${id}`));
});
