import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pick } from '../hook/route.js';
import { evaluate } from './eval/run.js';

const load = (f) => JSON.parse(readFileSync(new URL(`./eval/${f}`, import.meta.url), 'utf8'));

test('evaluate scores the fixture table', () => {
  const r = evaluate(load('table.json'), load('corpus.json'));
  for (const g of ['all', 'prompt', 'worker']) {
    for (const k of ['p1', 'p3', 'recall3', 'noMatchFp']) assert.ok(r[g][k] >= 0 && r[g][k] <= 1, `${g}.${k}=${r[g][k]}`);
    assert.ok(r[g].meanChars >= 0);
  }
  assert.ok(r.all.p1 >= 0.95, `P@1 ${r.all.p1}`);
  assert.ok(r.all.p3 >= 0.93, `P@3 ${r.all.p3}`);
  assert.ok(r.all.recall3 >= 0.97, `recall ${r.all.recall3}`);
  assert.ok(r.all.noMatchFp <= 0.10, `no-match false-positive rate ${r.all.noMatchFp}`);
  const legacy = evaluate(load('table.json'), load('corpus.json'), (text, table, opts) => pick(text, table, { ...opts, rank: 'priority' }));
  assert.ok(r.all.hints < legacy.all.hints && r.all.meanChars < legacy.all.meanChars);
  assert.equal(r.all.distribution.reduce((s, n) => s + n), r.all.cases);
});

test('eval respects prompt length and project scope, while worker suggestions allow longer input', () => {
  const table = load('table.json');
  const s = table.skills.find((s) => s.name === 'pr-description');
  s.projects = ['/repo'];
  const c = { kind: 'prompt', text: 'write a pull-request description', tool: 'claude', base: '/repo', expect: [s.name] };
  const long = { ...c, text: c.text + ' '.repeat(1500) };
  const r = evaluate(table, [c, { ...c, base: '/other', expect: [] }, { ...long, expect: [] }, { ...long, kind: 'worker' }]);
  assert.deepEqual(r.all.distribution, [2, 2, 0, 0]);
  assert.equal(r.all.p1, 1);
  assert.equal(r.all.noMatchFp, 0);
});

test('exact set includes true negatives, ignores order and penalizes extra skills', () => {
  const cases = [
    { text: 'a', expect: ['one', 'two'] }, { text: 'b', expect: ['one'] },
    { text: 'c', expect: [] }, { text: 'd', expect: [] },
  ];
  const { all } = evaluate({}, cases, (text) => text === 'c' ? null : { names: ['two', 'one'], out: 'hint' });
  assert.equal(all.positive, 2);
  assert.equal(all.first, 1);
  assert.equal(all.negative, 2);
  assert.equal(all.falseHints, 1);
  assert.equal(all.exact, 2);
});
