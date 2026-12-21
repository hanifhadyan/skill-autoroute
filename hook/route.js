// Per-prompt hook for Claude Code, Codex and Hermes. Node built-ins only; any error means no output, exit 0.
// argv[2] names the tool (claude, codex or hermes): only that tool's skills are hinted; no argument hints all.
import { readFileSync, statSync, readdirSync, realpathSync, appendFileSync, mkdirSync, existsSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, dirname, resolve, sep } from 'node:path';
import { homedir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const MAX_PROMPT = 20000; // defence in depth against a slow pattern
const MAX_HINTS = 3;
// A prompt longer than this is a brief or a paste, not a request: an orchestrator's worker brief, a document, a log.
// It holds so many words that most rules fit it, and in recorded sessions agents opened under one in ten of the
// skills hinted for such prompts. It gets no hints from the hook; `suggest` still answers for it.
export const MAX_HINTED = 1500;
const MAX_PATTERN = 300; // same limit as src/validate.js
const MAX_NAME = 100;
const MAX_WORDS = 20; // own trigger words per skill (`skill-autoroute words`)
const MAX_WORD = 60;

// Real file system; tests pass fakes. mtime is null when the path is missing.
const FS = {
  mtime: (p) => { try { return statSync(p).mtimeMs; } catch { return null; } },
  list: (d) => { try { return readdirSync(d); } catch { return []; } },
  real: (p) => { try { return realpathSync(p); } catch { return p; } },
};

// rep: * + {n,} {n,m} with m>n (inside a group this makes it risky). multi: also any fixed {n} with n>=2
// (a group repeated like that is risky when its body has a rep). ? never counts.
function readQuantifier(src, i) {
  const c = src[i];
  if (c === '*' || c === '+') return { len: 1, rep: true, multi: true };
  if (c === '?') return { len: 1, rep: false, multi: false };
  if (c !== '{') return null;
  const m = /^\{(\d+)(,(\d*))?\}/.exec(src.slice(i, i + 24));
  if (!m) return null; // a literal "{" without the u flag
  const rep = m[2] !== undefined && (m[3] === '' || +m[3] > Math.max(+m[1], 1));
  return { len: m[0].length, rep, multi: rep || +(m[3] || m[1]) > 1 };
}

const wild = (t) => t === null || t === '.';
const cls = (t) => t[0] === '[' || t[0] === '(' || /^\\[wWdDsS]$/.test(t);
// shortcut: branches overlap if they start with the same atom or are both classes; the timing test is the backstop.
function overlapping(firsts) {
  for (let a = 0; a < firsts.length; a++) {
    for (let b = a + 1; b < firsts.length; b++) {
      const x = firsts[a], y = firsts[b];
      if (wild(x) || wild(y) || x.toLowerCase() === y.toLowerCase() || (cls(x) && cls(y))) return true;
    }
  }
  return false;
}

// Static scan: a repeated group whose body has a repeating quantifier, or an alternation with overlapping branches.
export function hasNestedQuantifier(src) {
  const stack = [{ q: false, firsts: [null] }];
  const top = () => stack[stack.length - 1];
  let i = 0;
  const atom = (tok) => {
    const f = top().firsts;
    if (f[f.length - 1] === null) f[f.length - 1] = tok;
  };
  const quant = () => {
    const q = readQuantifier(src, i);
    if (!q) return null;
    i += q.len;
    if (src[i] === '?') i++; // lazy suffix
    return q;
  };
  while (i < src.length) {
    const c = src[i];
    if (c === '\\' || c === '[') {
      let end = i + 2;
      if (c === '[') {
        end = i + 1;
        while (end < src.length && src[end] !== ']') end += src[end] === '\\' ? 2 : 1;
        end++;
      }
      atom(src.slice(i, end));
      i = end;
      if (quant()?.rep) top().q = true;
    } else if (c === '(') {
      i++;
      if (src[i] === '?') {
        const m = /^\?(:|=|!|<=|<!|<[^>]*>)/.exec(src.slice(i, i + 64));
        i += m ? m[0].length : 1;
      }
      stack.push({ q: false, firsts: [null] });
    } else if (c === ')') {
      i++;
      if (stack.length === 1) continue;
      const g = stack.pop();
      const q = quant();
      if (q?.multi && (g.q || overlapping(g.firsts))) return true;
      top().q ||= g.q || q?.rep === true;
      atom('(');
    } else if (c === '|') {
      top().firsts.push(null);
      i++;
    } else if (c === '^' || c === '$') {
      i++;
    } else {
      atom(c);
      i++;
      if (quant()?.rep) top().q = true;
    }
  }
  return false;
}

// Project tables are untrusted (they arrive with a git clone), so every table is re-checked here: long or nested
// patterns are skipped. The hook cannot time a pattern; the 20000-character prompt cap is the backstop.
const compile = (src, global) => {
  if (typeof src !== 'string' || !src || src.length > MAX_PATTERN || hasNestedQuantifier(src)) return null;
  try { return new RegExp(src, global ? 'ig' : 'i'); } catch { return null; }
};

// A generic action is useful in an AND rule, not as the only evidence for a skill.
// Test the actual match, not the regex source: /build|webpack/ still works for webpack.
const GENERIC = /^(?:add|build|change|check|create|fix|implement|improve|make|run|update|write|features?|buat|tambah|ubah|fitur)$/i;
const NEGATED = /\b(?:do not|don['’]t|never|no need to|jangan)\s+$/i;
function weakReason(m, text, single) {
  const word = m[0].trim();
  if (NEGATED.test(text.slice(Math.max(0, m.index - 24), m.index))) return 'negated';
  if (!single) return null;
  if (!word || GENERIC.test(word)) return 'generic';
  if (/^go$/i.test(word) && /^\s+(?:ahead|with|back|on|to|for)\b/i.test(text.slice(m.index + m[0].length))) return 'generic';
  return null;
}

// Patterns in one rule are ANDed. Don't report a rejection unless all of them matched.
function matchRule(rule, text, adaptive) {
  let chars = 0, rejected = null, first = '', phrase = false;
  for (const src of rule) {
    const re = compile(src, adaptive);
    let m = re && re.exec(text);
    if (!m) return null;
    if (adaptive) {
      // Look past a weak occurrence for a later positive one. Never loop on an empty match.
      let weak;
      while ((weak = weakReason(m, text, rule.length === 1))) {
        const next = m[0] && re.exec(text);
        if (!next) { rejected = weak; break; }
        m = next;
      }
      const clue = m[0].trim().toLowerCase();
      first ||= clue;
      if (clue && (clue !== first || /\S\s+\S/.test(clue))) phrase = true;
    }
    chars += m[0].length;
  }
  if (adaptive && !phrase && (!first || GENERIC.test(first))) rejected ??= 'generic';
  return { chars, phrase, rejected };
}

// Priority stops at the first match; score counts every rule. Adaptive prefers a
// phrase or multiple clues. Repeated matches on one word buy no extra weight.
function fits(rules, text, rank) {
  if (!Array.isArray(rules)) return null;
  let best = null, rejected = null, count = 0;
  for (const [index, rule] of rules.entries()) {
    if (!Array.isArray(rule) || !rule.length) continue;
    const hit = matchRule(rule, text, rank === 'adaptive');
    if (!hit) continue;
    if (hit.rejected) { rejected ??= hit.rejected; continue; }
    if (rank === 'priority' || hit.phrase) return { index, phrase: hit.phrase };
    if (rank === 'adaptive') { best ??= { index, phrase: false }; continue; }
    if (!best || rule.length > best.pats || (rule.length === best.pats && hit.chars > best.chars)) {
      best = { index, phrase: false, pats: rule.length, chars: hit.chars };
    }
    best.rules = ++count;
  }
  return best ?? (rejected ? { rejected } : null);
}
// Score ranking: own-words hit dominates, then rules that fit and patterns in the best rule, then matched characters.
const score = (own, f) => own * 1e9 + (f ? (f.rules + f.pats) * 1e4 + Math.min(f.chars, 9999) : 0);

// Own words are literal text, so they cannot carry a slow pattern. Edges are lookarounds, not \b, so "c++" still matches.
export function wordsPattern(words) {
  if (!Array.isArray(words)) return null;
  const ok = words.filter((w) => typeof w === 'string' && w.trim() && w.length <= MAX_WORD).slice(0, MAX_WORDS);
  if (!ok.length) return null;
  return `(?<!\\w)(${ok.map((w) => w.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+')).join('|')})(?!\\w)`;
}
const literalFits = (words, text) => { const src = wordsPattern(words); return Boolean(src && new RegExp(src, 'i').test(text)); };

// Stale: a table skill whose SKILL.md is gone or newer than the table (project entries: gone only, since a clone or
// pull resets file times past the committed generatedAt), plus a skill folder in a root that the table
// does not know (table paths are real paths; root entries are often symlinks, so they are resolved first).
export function staleCount(table, fs = FS) {
  const gen = Date.parse(table.generatedAt);
  const entries = table.skills.filter((s) => s && typeof s.path === 'string');
  // `ignored`: skill folders the tool does not load (turned off, other platform). They are not new skills.
  const known = new Set([...entries.map((s) => dirname(s.path)), ...(Array.isArray(table.ignored) ? table.ignored : [])]);
  let n = 0;
  for (const { path: p, project } of entries) {
    const m = fs.mtime(p);
    if (m === null) n++;
    else if (!project && !Number.isNaN(gen) && (m > gen || (fs.mtime(dirname(p)) ?? 0) > gen)) n++;
  }
  for (const r of Array.isArray(table.roots) ? table.roots : []) {
    if (typeof r !== 'string') continue;
    for (const name of fs.list(r)) {
      const d = join(r, name);
      if (fs.mtime(join(d, 'SKILL.md')) !== null && !known.has(fs.real(d))) n++;
    }
  }
  return n;
}

// Names come from skill files and go into model context: short, plain characters only.
const shownName = (v) => v.slice(0, MAX_NAME).replace(/[^A-Za-z0-9._:@/ -]/g, '?');

// Where a prompt runs: the base folder and, for a git worktree, its main checkout (from the `gitdir:` line of base/.git).
function places(base, fs) {
  if (typeof base !== 'string' || !base) return [];
  const out = [fs.real(base)];
  try {
    const m = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(join(base, '.git'), 'utf8'));
    const i = m ? m[1].lastIndexOf(`${sep}.git${sep}worktrees${sep}`) : -1;
    if (i > 0) out.push(fs.real(m[1].slice(0, i)));
  } catch { /* not a worktree */ }
  return out;
}

// An entry with `projects` belongs to those project folders only; without a base it is never hinted.
const inProject = (s, here, fs) => !Array.isArray(s.projects) || s.projects.some((p) => {
  if (typeof p !== 'string' || !p) return false;
  const root = fs.real(p);
  return here.some((h) => h === root || h.startsWith(root + sep));
});

export function hintLimit() {
  const n = Number(process.env.SKILL_AUTOROUTE_MAX_HINTS);
  return Number.isInteger(n) && n >= 1 && n <= MAX_HINTS ? n : MAX_HINTS;
}

// A topic in the prompt can break a tie between two strong matches (e.g.
// database vs. a stack-specific skill). A name alone never creates a match.
function relevance(own, s, f, topics, rank) {
  if (rank === 'score') return score(own, f);
  if (own) return 3;
  if (rank === 'priority' || !f.phrase) return 0;
  const parts = s.name.slice(0, MAX_NAME).toLowerCase().split(/[^a-z0-9]+/);
  return parts.some((w) => topics.has(w) && !GENERIC.test(w)) ? 2 : 1;
}

// Optional local concept matching: translate common task language, then require an
// existing rule to fit. Never translate names, paths, literal user rules or exclusions.
const ALIASES = new Map(Object.entries({
  tambah: 'add', tambahkan: 'add', buat: 'create', buatkan: 'create', bikin: 'create', ubah: 'change',
  perbarui: 'update', tulis: 'write', tuliskan: 'write', tinjau: 'review', ulas: 'review',
  perbaiki: 'fix', selidiki: 'investigate', kenapa: 'why', gagal: 'failing', lambat: 'slow',
  pengujian: 'tests', tes: 'tests', 'uji unit': 'unit tests', 'basis data': 'database',
  migrasi: 'migration', kolom: 'column', tabel: 'table', halaman: 'page', komponen: 'component',
  keamanan: 'security', kode: 'code', 'permintaan tarik': 'pull request', deskripsi: 'description',
  'pull request summary': 'pull request description', 'ship to production': 'deploy to production',
  'roll out to': 'deploy to', 'track down': 'debug', 'unit checks': 'unit tests',
}));
const ALIAS = new RegExp(`\\b(?:${[...ALIASES.keys()].sort((a, b) => b.length - a.length).join('|')})\\b`, 'gi');
const MARKERS = [['artisan', 'laravel'], ['go.mod', 'go'], ['Cargo.toml', 'rust'], ['manage.py', 'django'],
  ['next.config.js', 'next'], ['next.config.ts', 'next'], ['next.config.mjs', 'next'], ['angular.json', 'angular'],
  ['pyproject.toml', 'python'], ['tsconfig.json', 'typescript'], ['Gemfile', 'ruby'], ['pubspec.yaml', 'flutter']];
const STACKS = new Set(MARKERS.map(([, name]) => name).concat('react', 'vue', 'java', 'golang', 'php'));
const stackOf = (name) => name.toLowerCase().split(/[^a-z0-9]+/).filter((w) => STACKS.has(w)).map((w) => w === 'golang' ? 'go' : w);

// Only reorder actual matches. An explicit technology beats a follow-up, which beats a
// project marker. Reuse the last hinted name; never store or replay conversation text.
function preferStack(candidates, text, base, fs, skip) {
  if (candidates.length < 2) return;
  let stacks = stackOf(text);
  let reason = 'prompt';
  if (!stacks.length && skip?.size && /^(?:now|next|then|also|sekarang|lalu|selanjutnya)\b/i.test(text.trimStart())) {
    stacks = stackOf([...skip].at(-1));
    reason = 'session';
  }
  if (!stacks.length && base) {
    stacks = MARKERS.filter(([file]) => fs.mtime(join(base, file)) !== null).map(([, name]) => name);
    reason = 'project';
  }
  for (const c of candidates) if (!c.own && stackOf(c.s.name).some((w) => stacks.includes(w))) c.context = reason;
}

const HINT_PREFIX = 'Skills that fit this work (read each SKILL.md before you start): ';
const hintPart = (s) => `${shownName(s.name)} (${s.path.replace(/[\u0000-\u001f\u007f-\u009f]/g, '')})`;
export function hintBudget() {
  const n = Number(process.env.SKILL_AUTOROUTE_MAX_CHARS);
  return Number.isSafeInteger(n) && n > 0 ? n : Infinity;
}

// One selection pass for live hints, suggest and diagnostics. Never put matched text in a report.
export function pick(prompt, table, { tool, base, skip, skipList, fs = FS, suppressed, max = MAX_HINTS, budget = hintBudget(), context = process.env.SKILL_AUTOROUTE_CONTEXT === '1', aliases = process.env.SKILL_AUTOROUTE_ALIASES === '1', rank = process.env.SKILL_AUTOROUTE_RANK } = {}) {
  if (rank !== 'score' && rank !== 'priority') rank = 'adaptive';
  const text = String(prompt).slice(0, MAX_PROMPT);
  // Try common formatting variants only on a miss. Preserve punctuation in exact
  // triggers (e.g. command flags), and don't join separate lines into a phrase.
  const plain = rank === 'adaptive' ? text.replace(/(?<=[a-z])[-‐‑](?=[a-z])/gi, ' ').replace(/[ \t]+/g, ' ') : text;
  const translated = aliases && rank === 'adaptive' ? plain.replace(ALIAS, (w) => ALIASES.get(w.toLowerCase())).slice(0, MAX_PROMPT) : plain;
  const topics = rank === 'adaptive' ? new Set(text.toLowerCase().match(/\b[a-z][a-z0-9]{3,}\b/g)) : null;
  const here = places(base, fs);
  const ok = (v) => typeof v === 'string' && v !== '';
  const omit = (s, reason_code) => {
    if (suppressed && suppressed.length < 20) suppressed.push({ id: shownName(s.name), reason_code });
  };
  const candidates = [];
  for (const s of table.skills) {
    if (!s?.enabled || !ok(s.name) || !ok(s.path) || !/[\\/]SKILL\.md$/.test(s.path)) continue;
    if ((tool && !(Array.isArray(s.tools) ? s.tools : [s.tool]).includes(tool)) || !inProject(s, here, fs)) continue;
    const own = literalFits(s.words, text);
    let f = null;
    if (!own || rank === 'score') {
      f = fits(s.patterns, text, rank);
      if (plain !== text && (!f || f.rejected)) f = fits(s.patterns, plain, rank) ?? f;
      if (translated !== plain && (!f || f.rejected)) {
        const alt = fits(s.patterns, translated, rank);
        if (alt && !alt.rejected) f = { ...alt, alias: true };
      }
    }
    if ((!own && !f) || fs.mtime(s.path) === null) continue;
    if (literalFits(s.exclude, text)) { omit(s, 'excluded'); continue; }
    if (f?.rejected) { omit(s, f.rejected); continue; }
    candidates.push({ s, own, f, relevance: relevance(own, s, f, topics, rank) });
  }
  const limit = Math.min(hintLimit(), max);
  const seen = new Set(), hits = [], detail = [];
  if (context && rank === 'adaptive') preferStack(candidates, text, base, fs, skip);
  let out = HINT_PREFIX;
  candidates.sort((a, b) => Number(Boolean(a.f?.alias)) - Number(Boolean(b.f?.alias)) || b.relevance - a.relevance
    || Number(Boolean(b.context)) - Number(Boolean(a.context)) || ((a.s.priority ?? 1e9) - (b.s.priority ?? 1e9))
    || (rank === 'priority' ? 0 : a.s.name < b.s.name ? -1 : a.s.name > b.s.name ? 1 : 0));
  for (const { s, own, f, context } of candidates) {
    const reason = seen.has(s.name) ? 'duplicate_name' : skipList?.has(s.name) ? 'skip_list'
      : skip?.has(s.name) ? 'seen_in_session' : hits.length >= limit ? 'hint_limit' : null;
    seen.add(s.name);
    if (reason) { omit(s, reason); continue; }
    const part = (hits.length ? '; ' : '') + hintPart(s);
    if (out.length + part.length + 1 > budget) { omit(s, 'char_budget'); continue; }
    out += part;
    hits.push(s);
    detail.push({ ...(f?.alias ? { alias: true } : {}), ...(context ? { context } : {}), name: s.name, path: s.path, own, rule: own ? null : f.index + 1,
      scope: s.project || Array.isArray(s.projects) ? 'project' : 'global' });
  }
  if (!hits.length) return null;
  out += '.';
  const n = staleCount(table, fs);
  const note = `\n${n} skill${n === 1 ? '' : 's'} changed since the last generate. Run: npx skill-autoroute regenerate`;
  if (n && out.length + note.length <= budget) out += note;
  return { out, count: hits.length, names: hits.map((s) => s.name), detail };
}

export const route = (prompt, table, opts) => pick(prompt, table, opts)?.out ?? null;

// What the prompt hook hints for a prompt the user sent: `pick`, but nothing for a long prompt.
export const pickForPrompt = (prompt, table, opts) => (String(prompt).length > MAX_HINTED ? null : pick(prompt, table, opts));

const load = (p) => {
  try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return null; }
};

// Keep only what the hook can use: skills as plain objects, roots as strings. One bad entry must not disable the hook.
function clean(t) {
  if (!t || typeof t !== 'object' || !Array.isArray(t.skills)) return null;
  return {
    ...t,
    skills: t.skills.filter((s) => s && typeof s === 'object' && !Array.isArray(s)),
    roots: Array.isArray(t.roots) ? t.roots.filter((r) => typeof r === 'string') : [],
    ignored: Array.isArray(t.ignored) ? t.ignored.filter((r) => typeof r === 'string') : [],
  };
}

// A project table stores paths relative to the project root. Resolve them; an entry that leaves the root is dropped.
export function resolveProject(table, base) {
  const t = clean(table);
  if (!t) return null;
  const root = FS.real(base);
  const under = (p) => p.startsWith(root + sep);
  const abs = (p) => resolve(root, p);
  return {
    ...t,
    roots: t.roots.map(abs).filter(under),
    ignored: t.ignored.map(abs).filter(under),
    skills: t.skills.filter((s) => typeof s.path === 'string' && under(abs(s.path))).map((s) => ({ ...s, path: abs(s.path), project: true })),
  };
}

// Project entries replace user entries of the same name. Oldest valid generatedAt wins: stale if either side is.
export function merge(user, project) {
  const u = clean(user), p = clean(project);
  if (!u || !p) return u ?? p;
  const names = new Set(p.skills.map((s) => s.name));
  const gens = [u.generatedAt, p.generatedAt].filter((g) => !Number.isNaN(Date.parse(g))).sort((x, y) => Date.parse(x) - Date.parse(y));
  return {
    ...u,
    generatedAt: gens[0] ?? '',
    roots: [...new Set([...u.roots, ...p.roots])],
    ignored: [...new Set([...u.ignored, ...p.ignored])],
    skills: [...u.skills.filter((s) => !names.has(s.name)), ...p.skills],
    ...(u.log === true || p.log === true ? { log: true } : {}),
  };
}

const userClaudeHook = (udir) => {
  try {
    const copy = join(udir, 'route.mjs');
    const text = readFileSync(join(homedir(), '.claude', 'settings.json'), 'utf8');
    return existsSync(copy) && (text.includes(copy) || text.includes(JSON.stringify(copy).slice(1, -1)));
  } catch { return false; }
};

// Skills already named in a session, one name per line, so a resumed or repeated prompt does not hint (and the agent
// does not re-read) them again. An id that is not a plain token gets no memory: it is never used as a file name.
function sessionFile(udir, tool, sid) {
  return typeof sid === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(sid) ? join(udir, 'sessions', `${tool || 'any'}-${sid}`) : null;
}
const remembered = (file) => {
  try { return new Set(readFileSync(file, 'utf8').split('\n').filter(Boolean)); } catch { return null; }
};
function remember(file, names) {
  if (!file) return;
  try {
    const dir = dirname(file);
    if (!existsSync(file)) {
      mkdirSync(dir, { recursive: true });
      // shortcut: prune old sessions only when a new one starts; fine for a few hundred sessions a week.
      for (const f of readdirSync(dir)) if ((FS.mtime(join(dir, f)) ?? Infinity) < Date.now() - 7 * 864e5) unlinkSync(join(dir, f));
    }
    appendFileSync(file, names.map((n) => `${n}\n`).join(''));
  } catch { /* a read-only sandbox only loses the memory */ }
}

const loadTable = (udir, base) => merge(load(join(udir, 'routes.json')), resolveProject(load(join(base, '.skill-autoroute', 'routes.json')), base));

// `route.mjs [tool] suggest <session|-> <text...>`: the agent asks for skills in the middle of its work.
function suggest(udir, args, i) {
  if (args[i + 1] === '--json') return suggestJson(udir, args, i);
  const tool = i === 1 ? args[0] : undefined;
  const base = process.env.CLAUDE_PROJECT_DIR || process.cwd();
  const table = loadTable(udir, base);
  const hit = table && pick(args.slice(i + 2).join(' '), table, { tool, base });
  process.stdout.write(`${hit ? hit.out : 'No skill fits.'}\n`);
  if (hit) remember(sessionFile(udir, tool, args[i + 1]), hit.names);
}

// `suggest --json --context-file <path|->`: the same pick, driven by a JSON task description and answered as one JSON line.
// Every string in the file is data: it is only matched against trigger patterns, never run or put in a shell.
function suggestJson(udir, args, i) {
  const t0 = Date.now();
  const tool = i === 1 ? args[0] : undefined;
  const done = (o) => process.stdout.write(`${JSON.stringify({ schema_version: 1, ...o, duration_ms: Date.now() - t0 })}\n`);
  const fail = (error) => done({ status: 'error', error });
  const f = args[i + 2] === '--context-file' ? args[i + 3] : undefined;
  if (!f) return fail('bad_args');
  let raw;
  try { raw = readFileSync(f === '-' ? 0 : f, 'utf8'); } catch { return fail('unreadable'); }
  if (raw.length > MAX_PROMPT) return fail('too_large');
  let c;
  try { c = JSON.parse(raw); } catch { return fail('bad_json'); }
  if (!c || typeof c !== 'object' || Array.isArray(c)) return fail('not_object');
  if (c.schema_version !== 1) return fail('bad_schema_version');
  const str = (v) => (typeof v === 'string' ? v : '');
  const strs = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []);
  const task = c.task && typeof c.task === 'object' ? c.task : {};
  const policy = c.policy && typeof c.policy === 'object' ? c.policy : {};
  const text = [str(c.stage), str(c.role), str(task.title), str(task.summary), strs(task.tags).join(' ')].filter(Boolean).join(' ');
  const max = Number.isInteger(policy.max_skills) ? Math.min(MAX_HINTS, Math.max(1, policy.max_skills)) : MAX_HINTS;
  const file = sessionFile(udir, tool, c.session_id);
  const known = (file && remembered(file)) || new Set();
  const skipList = new Set(strs(policy.skip));
  const base = process.env.CLAUDE_PROJECT_DIR || process.cwd();
  const table = loadTable(udir, base);
  const suppressed = [];
  const hit = table && pick(text, table, { tool, base, skipList, skip: known, max, suppressed });
  const detail = hit?.detail ?? [];
  const selected = detail.map((d) => ({ id: shownName(d.name), path: d.path, scope: d.scope, reason_code: d.own ? 'own_words' : d.alias ? 'alias' : 'pattern' }));
  // crypto loads only here: a static import adds ~5 ms to every prompt's cold start.
  const routing_version = createRequire(import.meta.url)('node:crypto').createHash('sha256').update(`${table?.generatedAt}${table?.skills.length}`).digest('hex').slice(0, 12);
  done({ status: selected.length ? 'ok' : 'no_match', selected, suppressed, routing_version });
  if (selected.length) remember(file, detail.map((d) => d.name));
}

// The text of a Hermes user message: a string, or (an image or file turn) a list of content parts.
export function messageText(m) {
  if (typeof m === 'string') return m;
  if (!Array.isArray(m)) return null;
  const parts = m.map((p) => (typeof p === 'string' ? p : p && p.type === 'text' && typeof p.text === 'string' ? p.text : null)).filter((t) => t !== null);
  return parts.length ? parts.join('\n') : null;
}

// Hermes delegated children: `subagent_start` names the child session before it runs, and its turns get no hints
// (the parent already chose the work). One empty marker file per child, pruned with the session files.
const childFile = (udir, sid) => sessionFile(udir, 'hermes-child', sid);
function markChild(udir, sid) {
  const file = childFile(udir, sid);
  if (!file) return;
  try { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, ''); } catch { /* a read-only folder only loses the mark */ }
}

// Hermes delivers its own notices (a finished background process or delegation) as user turns. They are not the
// user's work, so they get no hints. The gateway marks them; these are its fixed openings and marker.
const HERMES_NOTICE = /^\s*\[(ASYNC DELEGATION|IMPORTANT: Background process)\b|\[INTERNAL NOTIFICATION\b/;
export const isHermesNotice = (text) => HERMES_NOTICE.test(text);

// What the tool sent, as {prompt, sid, base}; null when there is nothing to route.
// Claude Code and Codex send {prompt, session_id}. Hermes sends {hook_event_name, session_id, cwd, extra: {user_message}}.
export function readInput(input, tool, udir) {
  if (!input || typeof input !== 'object') return null;
  if (tool === 'hermes') {
    if (input.hook_event_name === 'subagent_start') { markChild(udir, input.extra?.child_session_id); return null; }
    if (input.hook_event_name !== undefined && input.hook_event_name !== 'pre_llm_call') return null;
    const sid = input.session_id;
    if (childFile(udir, sid) && existsSync(childFile(udir, sid))) return null;
    const prompt = messageText(input.extra?.user_message);
    if (prompt === null || isHermesNotice(prompt)) return null;
    return { prompt, sid, base: typeof input.cwd === 'string' && input.cwd ? input.cwd : process.cwd() };
  }
  if (typeof input.prompt !== 'string') return null;
  return { prompt: input.prompt, sid: input.session_id, base: process.env.CLAUDE_PROJECT_DIR || process.cwd() };
}

// Hermes reads {"context"}; Claude Code and Codex read hookSpecificOutput.additionalContext.
export const hookOutput = (tool, ctx) => (tool === 'hermes'
  ? { context: ctx }
  : { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: ctx } });

function main(self) {
  if (process.env.SKILL_AUTOROUTE_DISABLE === '1') return;
  const udir = join(homedir(), '.config', 'skill-autoroute');
  const args = process.argv.slice(2);
  const at = args.indexOf('suggest');
  if (at === 0 || at === 1) return suggest(udir, args, at);
  // The user Claude hook already merges the project table; the project copy beside it would hint twice.
  // Only a Claude user hook counts: a Codex-only user install must not silence the Claude project hook.
  if (self.endsWith(`${sep}.skill-autoroute${sep}route.mjs`) && userClaudeHook(udir)) return;
  try {
    const tool = args[0];
    const input = readInput(JSON.parse(readFileSync(0, 'utf8')), tool, udir);
    if (!input) return;
    const { prompt, sid, base } = input;
    const table = loadTable(udir, base);
    if (!table) return;
    const file = sessionFile(udir, tool, sid);
    const known = file && remembered(file);
    const hit = pickForPrompt(prompt, table, { tool, base, skip: known ?? undefined });
    // Told once per session: later prompts and resumed rounds already have this line in context.
    const tell = file && !known
      ? `To find skills for a new sub-task later in this session, run: node ${JSON.stringify(self)}${tool ? ` ${tool}` : ''} suggest ${sid} "<what you will do next>"`
      : '';
    if (!hit && !tell) return;
    remember(file, hit ? hit.names : []);
    const ctx = [hit?.out, tell].filter(Boolean).join('\n');
    process.stdout.write(JSON.stringify(hookOutput(tool, ctx)) + '\n');
    if (process.env.SKILL_AUTOROUTE_LOG === '1' || table.log === true) {
      try {
        mkdirSync(udir, { recursive: true });
        appendFileSync(join(udir, 'usage.log'), `${new Date().toISOString()}\t${hit?.count ?? 0}\t${ctx.length}\n`);
      } catch { /* logging must never break a prompt */ }
    }
  } catch (e) {
    if (process.env.SKILL_AUTOROUTE_DEBUG === '1') process.stderr.write(`skill-autoroute: ${e && e.stack ? e.stack : e}\n`);
  }
}

// Run only when executed directly; realpath so a symlinked data folder still matches import.meta.url.
try {
  const self = process.argv[1] && realpathSync(process.argv[1]);
  if (self && import.meta.url === pathToFileURL(self).href) main(self);
} catch { /* never break a prompt */ }
