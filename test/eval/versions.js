// Replay the same public fixtures with the actual release hooks, not a simulated ranking.
// Only load the known self-contained modules below, after checking their source bytes.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { evaluate } from './run.js';

const releases = [
  [['v0.9.0', 'v0.10.0', 'v0.10.1'], '3d890a09bbda09f27baa9244b7e0b415eee1f1b1398f11892e20c874be78ad1d'],
  [['v0.11.0'], '7935057b80221a5efd6f907ffb95e54f5578ce609f4d97f4adf14b2fdeb5b430'],
  [['v0.11.1', 'v0.11.2'], '8253f78d204791353123e247c63ce45a90bad17c49ae2e04c4f666f6f4a09252'],
  [['v0.12.0', 'v0.12.1'], '022828a09d88d4878865b196c42746b0ffa3611f52839822734bfe60ff40cc37'],
];
// The release job creates the tag only after merging and publishing this version.
if (execFileSync('git', ['tag', '--list', 'v0.13.0'], { encoding: 'utf8' }).trim()) {
  releases.push([['v0.13.0'], '463fd57be5bef7fb1b721c73f51942f749c3baca5e789e250ed723654b980f45']);
}
const load = (filename) => JSON.parse(readFileSync(new URL(filename, import.meta.url), 'utf8'));
const table = load('table.json'), corpus = load('corpus.json');
for (const k of Object.keys(process.env)) if (k.startsWith('SKILL_AUTOROUTE_')) delete process.env[k];

function report(version, hook) {
  const { all: m } = evaluate(table, corpus, (text, t, opts, kind) => {
    const match = kind === 'worker' ? hook.pick : hook.pickForPrompt ?? hook.pick;
    return match(text, t, opts);
  });
  console.log(`| ${version} | ${m.first}/${m.positive} (${(100 * m.p1).toFixed(1)}%) | ${m.exact}/${m.cases} | ${m.falseHints}/${m.negative} | ${m.hints} | ${m.meanChars.toFixed(1)} |`);
}

console.log('| Hook | Right first | Exact set | False alarms | Skills shown | Mean chars |');
console.log('| --- | ---: | ---: | ---: | ---: | ---: |');
for (const [tags, digest] of releases) {
  for (const tag of tags) {
    let source;
    try { source = execFileSync('git', ['cat-file', 'blob', `refs/tags/${tag}:hook/route.js`], { stdio: 'pipe' }); }
    catch { throw new Error(`Missing ${tag}. Run from a clone with release tags (git fetch --tags).`); }
    if (createHash('sha256').update(source).digest('hex') !== digest) throw new Error(`Unexpected hook source for ${tag}`);
    report(tag, await import(`data:text/javascript;base64,${source.toString('base64')}`));
  }
}
report('Working tree', await import('../../hook/route.js'));
