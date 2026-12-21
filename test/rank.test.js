import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pick, route } from '../hook/route.js';

const fs = { mtime: () => 1, real: (p) => p, list: () => [] };
const sk = (name, priority, patterns, words) => ({ name, enabled: true, path: `/s/${name}/SKILL.md`, priority, patterns, words });
const table = (skills) => ({ generatedAt: '2000-01-01T00:00:00Z', skills, roots: [] });
const names = (out) => [...(out ?? '').matchAll(/(\w+) \(\/s\//g)].map((m) => m[1]);
const run = (skills, rank, prompt = 'fix the postgres migration please') => names(route(prompt, table(skills), { fs, rank }));

// broad wins on priority; specific needs two patterns and should win on score
const broad = sk('broad', 1, [['fix']]);
const specific = sk('specific', 9, [['postgres', 'migration']]);

test('priority rank keeps the old order', () => {
  assert.deepEqual(run([specific, broad], 'priority'), ['broad', 'specific']);
});

test('score rank prefers the more specific skill', () => {
  assert.deepEqual(run([broad, specific], 'score'), ['specific', 'broad']);
});

test('score rank keeps own words first', () => {
  const own = sk('own', 9, [], ['postgres']);
  assert.equal(run([specific, own], 'score')[0], 'own');
});

test('score ties break by priority then name, independent of input order', () => {
  const a = sk('a', 5, [['fix']]), b = sk('b', 5, [['fix']]), c = sk('c', 2, [['fix']]);
  assert.deepEqual(run([b, a, c], 'score'), ['c', 'a', 'b']);
  assert.deepEqual(run([c, a, b], 'score'), ['c', 'a', 'b']);
});

test('score rank still skips unsafe patterns and non-matches', () => {
  const evil = sk('evil', 1, [['(a+)+$']]);
  const miss = sk('miss', 1, [['nothing here']]);
  assert.deepEqual(run([evil, miss, broad], 'score', 'aaaa fix'), ['broad']);
});

test('adaptive is the default: a generic action alone is not a task', () => {
  assert.deepEqual(run([broad, specific]), ['specific']);
  assert.deepEqual(run([broad], 'adaptive', 'please fix it'), []);
  assert.deepEqual(run([sk('own', 90, [], ['fix']), specific], 'adaptive'), ['own', 'specific']);
});

test('adaptive prefers pairs and phrases, then priority; repeated clues do not help', () => {
  const hint = sk('hint', 1, [['postgres'], ['postgres'], ['postgres', 'postgres']]);
  const phrase = sk('phrase', 10, [['postgres'], ['postgres.{0,12}migration']]);
  const hit = pick('postgres migration', table([hint, phrase, specific]), { fs, rank: 'adaptive' });
  assert.deepEqual(hit.names, ['specific', 'phrase', 'hint']);
  assert.deepEqual(hit.detail.map((d) => d.rule), [1, 2, 1]);
  assert.deepEqual(run([sk('pair', 9, [['fix', 'migration']])], 'adaptive'), ['pair']);
});

test('adaptive looks beyond generic and directly negated matches without losing valid tasks', () => {
  const skills = [sk('bundle', 1, [['\\b(build|webpack)\\b']]), sk('ship', 2, [['deploy', 'staging']])];
  assert.deepEqual(run(skills, 'adaptive', 'build with webpack but do not deploy to staging'), ['bundle']);
  assert.deepEqual(run(skills, 'adaptive', 'don’t deploy to staging; deploy to staging later'), ['ship']);
  assert.deepEqual(run(skills, 'adaptive', 'jangan deploy ke staging'), []);
  assert.deepEqual(run(skills, 'adaptive', 'never deploy to staging'), []);
  assert.deepEqual(run([sk('empty', 1, [['^']])], 'adaptive'), []);
  const go = sk('language', 2, [['\\b(go|golang)\\b']]);
  assert.deepEqual(run([go], 'adaptive', 'go ahead with this'), []);
  assert.deepEqual(run([go], 'adaptive', 'go ahead with golang'), ['language']);
});

test('adaptive tolerates spaced and hyphenated phrases but preserves literal words and exact patterns', () => {
  const skills = [sk('request', 1, [['pull request']]), sk('literal', 2, [], ['pull request']), sk('exact', 3, [['pull-request']])];
  assert.deepEqual(run(skills, 'adaptive', 'pull-request'), ['request', 'exact']);
  assert.deepEqual(run(skills, 'adaptive', 'pull\t  request'), ['literal', 'request']);
  assert.deepEqual(run(skills, 'priority', 'pull-request'), ['exact']);
  assert.deepEqual(run(skills, 'adaptive', 'pull\nrequest'), ['literal']);
});

test('a topic breaks a tie between strong matches, but does not create a new match', () => {
  const rules = [['add', 'column']];
  const skills = [sk('oracle', 1, rules), sk('database', 20, rules), sk('orders', 2, [['missing']])];
  assert.deepEqual(run(skills, 'adaptive', 'add a column to the orders database'), ['database', 'oracle']);
  assert.deepEqual(run(skills, 'adaptive', 'add a column to orders'), ['oracle', 'database']);
});

test('bilingual aliases are opt-in fallbacks and cannot outrank native rules or fire literal triggers', () => {
  const s = sk('changes', 1, [['add.{0,20}column']]);
  const native = sk('native', 25, [['kolom']]);
  const literal = sk('literal', 10, [], ['add']);
  const prompt = 'tolong tambahkan kolom status';
  const t = table([s, native, literal]);
  assert.deepEqual(pick(prompt, t, { fs, aliases: false }).names, ['native']);
  const hit = pick(prompt, t, { fs, aliases: true });
  assert.deepEqual(hit.names, ['native', 'changes']);
  assert.equal(hit.detail[1].alias, true);
  assert.equal(pick('jangan tambahkan kolom', table([s]), { fs, aliases: true }), null);
  assert.equal(pick(prompt, table([s]), { fs, aliases: true, rank: 'priority' }), null);
  assert.equal(pick('ship to production', table([sk('release', 1, [['deploy to']])]), { fs, aliases: true }).detail[0].alias, true);
});

test('opt-in stack context breaks ties by explicit prompt, follow-up or marker, never creates a match', () => {
  const t = table(['ruby', 'laravel', 'django', 'react'].map((tech, i) => sk(`${tech}-tests`, i, [['tests']])));
  const project = { ...fs, mtime: (p) => p.endsWith('SKILL.md') || p === '/work/artisan' ? 1 : null };
  const opts = { fs: project, base: '/work', context: true, skip: new Set(['react-ui', 'django-forms']) };
  const first = (p, extra) => pick(p, t, { ...opts, ...extra })?.detail[0];
  assert.equal(first('write tests', { context: false }).name, 'ruby-tests');
  assert.equal(first('write tests').name, 'laravel-tests');
  assert.equal(first('write tests').context, 'project');
  assert.equal(first('now add tests').name, 'django-tests');
  assert.equal(first('now add tests').context, 'session');
  assert.equal(first('now add React tests').name, 'react-tests');
  assert.equal(first('now add React tests').context, 'prompt');
  assert.equal(first('now add React tests', { rank: 'priority' }).name, 'ruby-tests');
  assert.equal(first('next, thanks'), undefined);
  t.skills[0].words = ['tests'];
  assert.equal(first('now add tests').name, 'ruby-tests');
});

test('excluded phrases are literal, override own words and do not block other skills', () => {
  const s = { ...specific, words: ['postgres'], exclude: ['docs only', 'a.b'] };
  const suppressed = [];
  for (const rank of ['priority', 'adaptive', 'score']) {
    const hit = pick('postgres migration: Docs  Only', table([s, sk('docs', 10, [['docs']])]), { fs, rank, suppressed });
    assert.deepEqual(hit.names, ['docs']);
  }
  assert.deepEqual(suppressed[0], { id: 'specific', reason_code: 'excluded' });
  assert.equal(pick('postgres axb', table([s]), { fs }).names[0], 'specific');
});

test('character budget keeps complete entries, skips long paths and drops optional stale notice first', () => {
  const small = sk('short', 20, [['write tests']]);
  const large = { ...small, name: 'large', priority: 1, path: `/${'a'.repeat(200)}/SKILL.md` };
  const prompt = 'write tests';
  const ideal = pick(prompt, table([small]), { fs });
  const t = table([large, small]);
  const suppressed = [];
  const budget = ideal.out.length;
  const stale = { ...fs, mtime: () => Date.now() };
  const hit = pick(prompt, t, { fs: stale, budget, suppressed });
  assert.equal(hit.out, ideal.out);
  assert.deepEqual(hit.names, ['short']);
  assert.deepEqual(suppressed, [{ id: 'large', reason_code: 'char_budget' }]);
  assert.equal(pick(prompt, t, { fs, budget: budget - 1 }), null);
  assert.match(pick(prompt, t, { fs: stale }).out, /changed since/);
});
