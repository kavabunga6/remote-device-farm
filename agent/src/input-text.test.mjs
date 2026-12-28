import test from 'node:test';
import assert from 'node:assert/strict';
import { InputGate } from './input-gate.mjs';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const flush = () => new Promise(resolve => setImmediate(resolve));
const typed = text => ({ kind: 'text', text });

function setup({ wait, maxPending, failAt } = {}) {
  let now = 100;
  const calls = [], pauses = [], seq = { [A]: 0, [B]: 0 };
  const gate = new InputGate({ now: () => now, maxPending, wait: async ms => {
    assert.ok(ms > 0 && ms <= 260);
    pauses.push(ms);
    await wait?.();
    now += ms;
  } });
  gate.open('s', A);
  gate.open('s', B);
  function send(params, epoch = A, ttl = 1400) {
    const meta = { seq: ++seq[epoch], epoch, deadline: now + ttl };
    return gate.dispatch('s', meta, params, (fresh, delivered) => {
      fresh();
      calls.push({ epoch, ...delivered });
      if (calls.length === failAt) throw new Error('test delivery failed');
      return { ok: true };
    });
  }
  return { gate, calls, pauses, send, advance: ms => { now += ms; }, pending: () => gate.sessions.get('s')?.pending ?? 0 };
}

test('the first paste is immediate, pending keys join during cooldown, in-flight text is immutable', async () => {
  let unblock;
  const f = setup({ wait: () => new Promise(resolve => { unblock = resolve; }) });
  await f.send(typed('П'));
  assert.deepEqual(f.pauses, []);
  const next = f.send(typed('р'));
  await flush();
  const rest = [...'иветЁ😀'].map(ch => f.send(typed(ch)));
  assert.equal(f.pending(), 7);
  assert.deepEqual(f.calls, [{ epoch: A, ...typed('П') }]);
  unblock();
  const results = await Promise.all([next, ...rest]);
  assert.ok(results.every(x => x.ok));
  assert.deepEqual(f.calls.map(x => x.text), ['П', 'риветЁ😀']);
  assert.equal(f.pending(), 0);
  await f.send(typed('!'));
  await f.send({ kind: 'key', keyCode: 67 });
  assert.equal(f.pauses.length, 1);
});

test('printable keys can finish a queued Unicode phrase without starting a clipboard operation for standalone ASCII', async () => {
  const f = setup();
  const mixed = 'ривет!1 Тест ввода Ёж.';
  await f.send(typed('П'));
  await Promise.all([...mixed].map(ch => f.send(typed(ch))));
  await Promise.all([f.send(typed(' ')), f.send(typed('a')), f.send(typed('2'))]);
  assert.deepEqual(f.calls.map(c => c.text), ['П', mixed, ' ', 'a', '2']);
  assert.deepEqual(f.pauses, [260]);
  assert.equal(f.pending(), 0);
});

test('generated sequences preserve each character, epoch and boundary including paste, key and tap', async () => {
  let seed = 0x28da01ea;
  const choose = n => (seed = Math.imul(seed, 1664525) + 1013904223 >>> 0) % n;
  const choices = [...'ТестЁёы¡中✅😀ß 9.', 'вставка', 'два слова'].map(typed);
  choices.push({ kind: 'key', keyCode: 67 }, { kind: 'tap', x: 30, y: 70 });
  function expand(events) {
    return events.flatMap(({ epoch, kind, text, ...rest }) => kind === 'text'
      ? Array.from(text, ch => [epoch, ch])
      : [[epoch, kind, rest]]);
  }
  for (let trial = 0; trial < 120; trial++) {
    const f = setup(), expected = [];
    for (let part = 0; part < 6; part++) {
      const tasks = [];
      const count = 1 + choose(10);
      for (let k = 0; k < count; k++) {
        const epoch = choose(3) ? A : B;
        const params = choices[choose(choices.length)];
        tasks.push(f.send(params, epoch));
        expected.push({ epoch, ...params });
        assert.equal(f.pending(), k + 1);
      }
      await Promise.all(tasks);
      assert.equal(f.pending(), 0);
      assert.deepEqual(expand(f.calls), expand(expected));
      assert.ok(f.calls.every(e => !e.text || e.text.length <= 1000));
    }
  }
});

test('queued clipboard writes never cross a release, disposal, expiry or earlier deadline', async () => {
  for (const action of ['release', 'dispose', 'expire']) {
    let unblock;
    const f = setup({ wait: () => new Promise(resolve => { unblock = resolve; }) });
    await f.send(typed('1. '));
    const a = f.send(typed('Б'), A, action === 'expire' ? 100 : 1000);
    const b = f.send(typed('я'));
    const rejected = Promise.all([a, b].map(p => assert.rejects(p, { code: action === 'expire' ? 'input_expired' : 'input_closed' })));
    await flush();
    if (action === 'release') await f.gate.release('s', A);
    if (action === 'dispose') await f.gate.disposeSession('s');
    unblock();
    await rejected;
    assert.equal(f.calls.length, 1);
    assert.equal(f.pending(), 0);
  }
  const f = setup();
  const first = f.send(typed('Б'), A, 500);
  const second = f.send(typed('я'), A, 40);
  await first;
  await assert.rejects(second, { code: 'input_expired' });
  assert.deepEqual(f.calls.map(x => x.text), ['Б']);
});

test('all joined commands count against the limit, fail together and never retry', async () => {
  const f = setup({ maxPending: 3, failAt: 1 });
  const commands = Array.from('Ещё', ch => f.send(typed(ch)));
  assert.equal(f.pending(), 3);
  assert.throws(() => f.send({ kind: 'key', keyCode: 67 }), { code: 'input_backlog' });
  const rejected = commands.map(p => assert.rejects(p, /delivery failed/));
  await Promise.all(rejected);
  assert.equal(f.pending(), 0);
  assert.throws(() => f.send(typed('Ж')), { code: 'input_closed' });
  await f.send(typed('Ж'), B);
  assert.deepEqual(f.calls.map(x => x.text), ['Ещё', 'Ж']);
  assert.equal(f.pauses.length, 1);
  await f.gate.disconnect();
  await flush();
  assert.equal(f.gate.sessions.size, 0);
});

test('text refused at admission closes only its sender before the next Enter, including overflow and stale sequences', async () => {
  for (const reason of ['input_expired', 'input_backlog', 'input_sequence']) {
    const f = setup({ maxPending: 3 });
    const waiting = reason === 'input_backlog' ? [...'Ещё'].map(ch => f.send(typed(ch))) : [];
    const rejected = waiting.map(command => assert.rejects(command, { code: 'input_closed' }));
    const attempt = () => {
      if (reason === 'input_sequence') {
        return f.gate.dispatch('s', { epoch: A, seq: 0, deadline: 1200 }, typed('я'), assert.fail);
      }
      return f.send(typed('я'), A, reason === 'input_expired' ? 0 : 1000);
    };
    assert.throws(attempt, { code: reason });
    assert.throws(() => f.send({ kind: 'key', keyCode: 66 }), { code: 'input_closed' });
    await Promise.all(rejected);
    assert.deepEqual(f.calls, []);
    assert.equal(f.pending(), 0);
    await f.send(typed('Б'), B);
    assert.deepEqual(f.calls, [{ epoch: B, ...typed('Б') }]);
    await f.gate.disposeSession('s');
  }
});

test('a short-lived controller preserves only the outstanding paste interval, disposal forgets it', async () => {
  const f = setup();
  await f.gate.release('s', B);
  await f.send(typed('Я'), A);
  await f.gate.release('s', A);
  await flush();
  assert.equal(f.gate.sessions.size, 0);
  assert.deepEqual(Object.keys(f.gate.pasteDeadlines.get('s')).sort(), ['timer', 'until']);
  f.gate.open('s', B);
  assert.equal(f.gate.pasteDeadlines.size, 0);
  await f.send(typed('Ё'), B);
  assert.deepEqual(f.pauses, [260]);
  await f.gate.release('s', B);
  await flush();
  await f.gate.disposeSession('s');
  assert.equal(f.gate.pasteDeadlines.size, 0);
  f.gate.open('s', A);
  await f.send(typed('д'), A);
  assert.deepEqual(f.pauses, [260]);
  await f.gate.disposeSession('s');
  assert.equal(f.gate.sessions.size, 0);
});

test('idle clipboard cooldown expires without another connection', async () => {
  const f = setup();
  await f.send(typed('Ж'));
  await f.gate.disconnect();
  await flush();
  await new Promise(resolve => setTimeout(resolve, 320));
  assert.equal(f.gate.sessions.size + f.gate.pasteDeadlines.size, 0);
});

test('cold Chrome paste protects the first clip without delaying the first key or ASCII', async () => {
  for (const boundary of [
    { kind: 'touch', action: 'down' }, { kind: 'tap' },
    { kind: 'key', keyCode: 61 }, { kind: 'key', keyCode: 66 }, null,
  ]) {
    const f = setup();
    await f.send(typed('П'));
    await f.send(typed('A'));
    assert.deepEqual(f.pauses, []);
    f.advance(45);
    await f.send(typed('р'));
    await f.send(typed('и'));
    assert.deepEqual(f.pauses, [215, 110]);
    f.advance(111);
    if (boundary) await f.send(boundary);
    else f.advance(600);
    await f.send(typed('в'));
    assert.deepEqual(f.pauses, [215, 110]);
    await f.send(typed('е'));
    await f.send(typed('т'));
    assert.deepEqual(f.pauses, [215, 110, 260, 110]);
    assert.equal(f.calls.map(c => c.text).join(''), 'ПAривет');
    assert.equal(f.pending(), 0);
  }
});

test('a queued field change belongs to the subsequent paste, never the one in progress', async () => {
  const f = setup();
  await f.send(typed('Щ'));
  await Promise.all([
    f.send(typed('у')), f.send({ kind: 'tap' }), f.send(typed('к')),
    f.send(typed('!')), f.send({ kind: 'key', keyCode: 67 }), f.send(typed('а')),
  ]);
  assert.deepEqual(f.pauses, [260, 110, 260]);
  assert.deepEqual(f.calls.map(c => c.text ?? c.kind), ['Щ', 'у', 'tap', 'к!', 'key', 'а']);
});

test('a skipped or failed first paste does not consume new editor protection', async () => {
  for (const fail of [true, false]) {
    const f = setup({ failAt: fail ? 3 : undefined });
    await f.send(typed('а'));
    await f.send({ kind: 'tap' });
    if (fail) await assert.rejects(f.send(typed('б')), /test delivery failed/);
    else await assert.rejects(f.send(typed('б'), A, 40), { code: 'input_expired' });
    assert.throws(() => f.send(typed('в')), { code: 'input_closed' });
    await f.send(typed('в'), B);
    await f.send(typed('г'), B);
    await f.send(typed('д'), B);
    assert.equal(f.pending(), 0);
    assert.deepEqual(f.pauses, fail ? [260, 260, 260, 110] : [260, 260, 110]);
  }
});
