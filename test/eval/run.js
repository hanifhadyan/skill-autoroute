// Accuracy harness for the hook ranking. No model, no network. Usage:
//   node test/eval/run.js [--table routes.json] [--corpus corpus.json] [--json out.json]
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { pick, pickForPrompt } from '../../hook/route.js';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const FAKE_FS = { mtime: () => 1, list: () => [], real: (p) => p };
const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

// Metrics over one group of cases. Rates are null when the group has no cases they apply to.
function score(rows) {
  const pos = rows.filter((r) => r.expect.length);
  const neg = rows.filter((r) => !r.expect.length);
  const rel = (r) => r.names.filter((n) => r.expect.includes(n)).length;
  const first = pos.filter((r) => r.expect.includes(r.names[0])).length;
  const falseHints = neg.filter((r) => r.names.length).length;
  return {
    cases: rows.length, positive: pos.length, negative: neg.length, first, falseHints,
    exact: rows.filter((r) => r.names.length === r.expect.length && rel(r) === r.expect.length).length,
    p1: pos.length ? first / pos.length : null,
    p3: mean(pos.map((r) => (r.names.length ? rel(r) / r.names.length : 0))),
    recall3: mean(pos.map((r) => rel(r) / r.expect.length)),
    noMatchFp: neg.length ? falseHints / neg.length : null,
    meanChars: mean(rows.map((r) => r.chars)),
    hints: rows.reduce((total, r) => total + r.names.length, 0),
    distribution: [0, 1, 2, 3].map((n) => rows.filter((r) => r.names.length === n).length),
  };
}

export function evaluate(table, corpus, pickFn) {
  const rows = corpus.map((c) => {
    const match = pickFn ?? (c.kind === 'worker' ? pick : pickForPrompt);
    const hit = match(c.text, table, { tool: c.tool, base: c.base, fs: FAKE_FS }, c.kind);
    return { id: c.id, kind: c.kind, expect: c.expect, names: hit?.names ?? [], chars: hit?.out.length ?? 0 };
  });
  const kinds = [...new Set(rows.map((r) => r.kind))];
  return { all: score(rows), ...Object.fromEntries(kinds.map((k) => [k, score(rows.filter((r) => r.kind === k))])), rows };
}

const f = (v) => (v === null ? '  -  ' : v.toFixed(3));

function main() {
  const a = process.argv.slice(2);
  const opt = (name, dflt) => (a.includes(name) ? a[a.indexOf(name) + 1] : dflt);
  const table = JSON.parse(readFileSync(opt('--table', HERE + 'table.json'), 'utf8'));
  const corpus = JSON.parse(readFileSync(opt('--corpus', HERE + 'corpus.json'), 'utf8'));
  const res = evaluate(table, corpus);
  console.log('group    cases     P@1     P@3  recall@3  noMatchFP  meanChars   hints  cases by hints (0/1/2/3)');
  for (const [k, m] of Object.entries(res)) {
    if (k === 'rows') continue;
    console.log(`${k.padEnd(8)} ${String(m.cases).padStart(5)}  ${f(m.p1)}  ${f(m.p3)}  ${f(m.recall3)}    ${f(m.noMatchFp)}   ${(m.meanChars ?? 0).toFixed(1).padStart(8)}   ${String(m.hints).padStart(5)}  ${m.distribution.join('/')}`);
  }
  console.log(`Exact skill set: ${res.all.exact}/${res.all.cases} (including prompts needing no skill)`);
  if (a.includes('--misses')) {
    for (const r of res.rows) {
      const missed = r.expect.filter((name) => !r.names.includes(name));
      const extra = r.names.filter((name) => !r.expect.includes(name));
      if (missed.length || extra.length) console.log(JSON.stringify({ id: r.id, missed, extra }));
    }
  }
  const out = opt('--json');
  if (out) writeFileSync(out, JSON.stringify(res, null, 1) + '\n');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
