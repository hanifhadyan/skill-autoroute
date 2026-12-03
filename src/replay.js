// Replay recorded prompts through the hook's matcher and compare the hints with the skills the agent really opened.
// Local only: no model call, no network, and the report holds skill names and counts, never prompt text.
import { statSync, realpathSync, existsSync } from 'node:fs';
import { join, basename, dirname } from 'node:path';
import { pickForPrompt, isHermesNotice } from '../hook/route.js';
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

// Per kind of session: what today's table would hint, against what the agent opened in that session.
// A skill counts once per session. hinted = used + unused; missed = opened with no hint.
export function replay(table, sessions, { tool = 'hermes', fs = cachedFs() } = {}) {
  const skills = table.skills.filter((s) => s?.enabled && typeof s.name === 'string' && typeof s.path === 'string');
  const marks = skills.map((s) => ({ name: s.name, mark: `/${basename(dirname(s.path))}/SKILL.md` }));
  const groups = {};
  for (const s of sessions) {
    const g = (groups[s.kind] ??= { sessions: 0, prompts: 0, hintedPrompts: 0, first: s.day, last: s.day, skills: {} });
    const row = (n) => (g.skills[n] ??= { used: 0, unused: 0, missed: 0 });
    g.sessions++;
    if (s.day < g.first) g.first = s.day;
    if (s.day > g.last) g.last = s.day;
    const hinted = new Set(); // the hook names a skill once per session
    for (const p of s.prompts) {
      g.prompts++;
      const names = pickForPrompt(p, table, { tool, base: s.cwd, skip: hinted, fs, rank: '' })?.names ?? [];
      if (names.length) g.hintedPrompts++;
      for (const n of names) hinted.add(n);
    }
    const opened = new Set(s.views.filter((n) => marks.some((m) => m.name === n)));
    for (const m of marks) if (s.reads.some((r) => r.includes(m.mark))) opened.add(m.name);
    for (const n of hinted) row(n)[opened.has(n) ? 'used' : 'unused']++;
    for (const n of opened) if (!hinted.has(n)) row(n).missed++;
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
      `  skills the agent opened: ${num(used + missed)}, hinted first: ${num(used)} (${pct(used, used + missed)})`,
    );
    if (rows.length) {
      const head = ['skill', 'hinted', 'opened', 'not opened', 'opened, no hint'];
      const cells = rows.map((r) => [r.name, num(r.used + r.unused), num(r.used), num(r.unused), num(r.missed)]);
      const w = head.map((h, i) => Math.max(h.length, ...cells.map((c) => c[i].length)));
      const line = (c) => `  ${c.map((v, i) => (i ? v.padStart(w[i]) : v.padEnd(w[i]))).join('  ')}`.trimEnd();
      out.push(line(head), ...cells.map(line));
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
