// Replay recorded prompts through the hook's matcher and compare the hints with the skills the agent really opened.
// Local only: no model call, no network, and the report holds skill names and counts, never prompt text.
import { statSync, realpathSync, existsSync } from 'node:fs';
import { join, basename, dirname } from 'node:path';
import { pickForPrompt, isHermesNotice, MAX_HINTED, wordsPattern } from '../hook/route.js';
import { hermesHome } from './tools/hermes.js';
import { num } from './usage.js';

// Hermes keeps every session in state.db. Returns one entry per top-level session that has a user prompt:
// { kind, day, cwd, prompts, views (names passed to skill_view), reads (arguments of tool calls that name a SKILL.md) }.
// Delegated children are left out: the hook gives them no hints.
export async function hermesSessions(file = join(hermesHome(), 'state.db')) {
  if (!existsSync(file)) throw new Error(`no Hermes session store at ${file}`);
  let sqlite;
  try { sqlite = await import('node:sqlite'); } catch { throw new Error('replay reads the Hermes session store with node:sqlite, which needs Node 22.13 or newer'); }
  const db = new sqlite.DatabaseSync(file, { readOnly: true });
  try {
    const byId = new Map();
    for (const s of db.prepare('SELECT id, source, started_at, cwd FROM sessions WHERE parent_session_id IS NULL').all()) {
      byId.set(s.id, {
        kind: s.source === 'oneshot' ? 'one-shot' : 'interactive',
        day: new Date(s.started_at * 1000).toISOString().slice(0, 10),
        cwd: s.cwd || undefined, prompts: [], views: [], reads: [],
      });
    }
    // `content` is the message as the user sent it; the context that hooks add is stored apart from it.
    for (const m of db.prepare("SELECT session_id, content FROM messages WHERE role = 'user' ORDER BY id").all()) {
      const s = byId.get(m.session_id);
      if (s && typeof m.content === 'string' && m.content.trim() && !isHermesNotice(m.content)) s.prompts.push(m.content);
    }
    const calls = db.prepare("SELECT session_id, tool_calls FROM messages WHERE role = 'assistant' AND (tool_calls LIKE '%skill_view%' OR tool_calls LIKE '%SKILL.md%')");
    for (const m of calls.all()) {
      const s = byId.get(m.session_id);
      if (!s) continue;
      let list;
      try { list = JSON.parse(m.tool_calls); } catch { continue; }
      for (const c of Array.isArray(list) ? list : []) {
        const args = typeof c?.function?.arguments === 'string' ? c.function.arguments : '';
        if (c?.function?.name === 'skill_view') {
          try { const n = JSON.parse(args).name; if (typeof n === 'string') s.views.push(n.split(':').pop()); } catch { /* not JSON: no name */ }
        } else if (args.includes('SKILL.md')) s.reads.push(args);
      }
    }
    return [...byId.values()].filter((s) => s.prompts.length);
  } catch (e) {
    throw new Error(`could not read the Hermes session store (${e.message})`);
  } finally {
    db.close();
  }
}

// The hook checks each hinted skill file on disk. A replay asks about the same few paths thousands of times, so
// answers are kept. `list` is empty: it only feeds the "skills changed" note, which the replay does not use.
function cachedFs() {
  const memo = (f) => { const m = new Map(); return (p) => { if (!m.has(p)) m.set(p, f(p)); return m.get(p); }; };
  return {
    mtime: memo((p) => { try { return statSync(p).mtimeMs; } catch { return null; } }),
    real: memo((p) => { try { return realpathSync(p); } catch { return p; } }),
    list: () => [],
  };
}

// Only ever suggest phrases from this public vocabulary. Do not mine or print arbitrary
// n-grams from private sessions, even when they appear in many different prompts.
const PHRASES = [
  'add a column', 'add a migration', 'add an endpoint', 'add a webhook', 'database migration',
  'write tests', 'add tests', 'tests first', 'unit tests', 'test cases', 'test plan', 'end to end',
  'review the code', 'code review', 'review this pr', 'pull request', 'pr description', 'open a pr',
  'create a pr', 'create a branch', 'git worktree', 'ci pipeline', 'deploy to production',
  'root cause', 'fix the bug', 'track down', 'slow query', 'security review', 'security audit',
  'landing page', 'make it responsive', 'build a component', 'design system', 'update the readme',
  'write docs', 'write a plan', 'implementation plan', 'execute the plan', 'find a skill',
  'buat tes', 'tulis tes', 'tambah kolom', 'buat migrasi', 'review kode', 'cari penyebab', 'buat rencana',
].map((phrase) => [phrase, new RegExp(wordsPattern([phrase]), 'i')]);

// A session is one observation. A phrase associated with every skill a long-lived
// session opened is weak evidence; compare against how often that skill opens anyway.
function collectTuning(g, prompts, opened, sources) {
  const { phrases, rules } = g.tuning;
  for (const [name, source] of sources) {
    if (!rules.has(name)) rules.set(name, new Map());
    const byRule = rules.get(name);
    if (!byRule.has(source)) byRule.set(source, { hinted: 0, unused: 0 });
    const row = byRule.get(source);
    row.hinted++;
    if (!opened.has(name)) row.unused++;
  }
  const short = prompts.filter((p) => p.length <= MAX_HINTED);
  for (const [phrase, pattern] of PHRASES) {
    if (!short.some((p) => pattern.test(p))) continue;
    if (!phrases.has(phrase)) phrases.set(phrase, { total: 0, missed: new Map() });
    const row = phrases.get(phrase);
    row.total++;
    for (const name of opened) if (!sources.has(name)) row.missed.set(name, (row.missed.get(name) ?? 0) + 1);
  }
}

export function tuningAdvice(g) {
  if (!g.tuning) return [];
  const suggestions = [];
  for (const [name, rules] of g.tuning.rules) {
    for (const [source, { hinted, unused }] of rules) {
      if (unused >= 3 && unused / hinted >= 0.75) suggestions.push({ count: unused,
        text: `Review ${name}, ${source}: not opened in ${unused}/${hinted} hinted sessions.` });
    }
  }
  for (const [phrase, { total, missed }] of g.tuning.phrases) {
    for (const [name, count] of missed) {
      const row = g.skills[name];
      const baseline = (row.used + row.missed) / g.sessions;
      if (count >= 3 && count / total >= Math.max(0.8, 2 * baseline)) suggestions.push({ count,
        text: `Test "${phrase}" for ${name}: opened without a hint in ${count}/${total} sessions containing this phrase.` });
    }
  }
  return suggestions.sort((a, b) => b.count - a.count || a.text.localeCompare(b.text)).slice(0, 10).map((s) => s.text);
}

// Per kind of session: what today's table would hint, against what the agent opened in that session.
// A skill counts once per session. hinted = used + unused; missed = opened with no hint.
export function replay(table, sessions, { tool = 'hermes', fs = cachedFs(), tune = false } = {}) {
  const skills = table.skills.filter((s) => s?.enabled && typeof s.name === 'string' && typeof s.path === 'string' && (Array.isArray(s.tools) ? s.tools : [s.tool]).includes(tool));
  const marks = skills.map((s) => ({ name: s.name, mark: `/${basename(dirname(s.path))}/SKILL.md` }));
  const groups = {};
  for (const s of sessions) {
    const g = (groups[s.kind] ??= { sessions: 0, prompts: 0, hintedPrompts: 0, first: s.day, last: s.day, skills: {} });
    const row = (n) => {
      if (!Object.hasOwn(g.skills, n)) Object.defineProperty(g.skills, n, { enumerable: true, value: { used: 0, unused: 0, missed: 0 } });
      return g.skills[n];
    };
    g.sessions++;
    if (s.day < g.first) g.first = s.day;
    if (s.day > g.last) g.last = s.day;
    const sources = new Map();
    const hinted = new Set(); // the hook names a skill once per session
    for (const p of s.prompts) {
      g.prompts++;
      const hit = pickForPrompt(p, table, { tool, base: s.cwd, skip: hinted, fs });
      if (!hit) continue;
      g.hintedPrompts++;
      for (const d of hit.detail) {
        hinted.add(d.name);
        if (tune) sources.set(d.name, d.own ? 'own words' : `rule ${d.rule}${d.alias ? ' via alias' : ''}`);
      }
    }
    const opened = new Set(s.views.filter((n) => marks.some((m) => m.name === n)));
    for (const m of marks) if (s.reads.some((r) => r.includes(m.mark))) opened.add(m.name);
    for (const n of hinted) row(n)[opened.has(n) ? 'used' : 'unused']++;
    for (const n of opened) if (!hinted.has(n)) row(n).missed++;
    if (tune) {
      g.tuning ??= { phrases: new Map(), rules: new Map() };
      collectTuning(g, s.prompts, opened, sources);
    }
  }
  return groups;
}

const pct = (a, b) => (b ? `${Math.round((100 * a) / b)}%` : 'n/a');

export function formatReplay(groups) {
  const out = [];
  for (const [kind, g] of Object.entries(groups)) {
    const rows = Object.entries(g.skills).map(([name, r]) => ({ name, ...r })).sort((a, b) => b.unused - a.unused || b.missed - a.missed || (a.name < b.name ? -1 : 1));
    const sum = (k) => rows.reduce((a, r) => a + r[k], 0);
    const used = sum('used'), unused = sum('unused'), missed = sum('missed');
    out.push(
      `${kind} sessions: ${num(g.sessions)} (${g.first} to ${g.last}), ${num(g.prompts)} prompts, ${num(g.hintedPrompts)} with a hint`,
      `  hints: ${num(used + unused)}, opened by the agent: ${num(used)} (${pct(used, used + unused)})`,
      `  skills the agent opened: ${num(used + missed)}, hinted in session: ${num(used)} (${pct(used, used + missed)})`,
    );
    if (rows.length) {
      const head = ['skill', 'hinted', 'opened', 'not opened', 'opened, no hint'];
      const cells = rows.map((r) => [r.name, num(r.used + r.unused), num(r.used), num(r.unused), num(r.missed)]);
      const w = head.map((h, i) => Math.max(h.length, ...cells.map((c) => c[i].length)));
      const line = (c) => `  ${c.map((v, i) => (i ? v.padStart(w[i]) : v.padEnd(w[i]))).join('  ')}`.trimEnd();
      out.push(line(head), ...cells.map(line));
    }
    if (g.tuning) {
      const advice = tuningAdvice(g);
      out.push('  Candidates to review (session associations, not labels; nothing was saved):',
        ...(advice.length ? advice.map((line) => `    ${line}`) : ['    No repeated signal strong enough.']));
    }
    out.push('');
  }
  if (!out.length) return 'No recorded sessions with a user prompt.';
  out.push(
    'Hints come from the table as it is now, so the numbers change when you change a rule. Counts are per session.',
    '"Opened" means the agent loaded the skill or read its SKILL.md in that session. A hint asks the agent to do that,',
    'so a wrong hint that was obeyed still counts as opened: the real share of useful hints is lower.',
    'A high "not opened" count marks a rule that fires too often; "opened, no hint" marks a rule that misses.',
  );
  return out.join('\n');
}
