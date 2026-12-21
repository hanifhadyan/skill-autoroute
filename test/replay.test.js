import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fakeHome } from './helpers.js';
import { hermesSessions, replay, formatReplay } from '../src/replay.js';

const FAKE_FS = { mtime: () => 1, list: () => [], real: (p) => p };
const skill = (name, pattern, extra = {}) => ({ name, tool: 'hermes', path: `/s/${name}/SKILL.md`, enabled: true, priority: 10, patterns: [[pattern]], ...extra });
const table = (...skills) => ({ version: 1, generatedAt: '', skills });
const session = (extra) => ({ kind: 'interactive', day: '2026-11-20', prompts: [], views: [], reads: [], ...extra });

test('replay: a hinted skill is used when the agent opened it, unused when not, missed when opened with no hint', () => {
  const t = table(skill('deploy', '\\bdeploy\\b'), skill('glab', '\\bglab\\b'), skill('review', '\\breview\\b'));
  const g = replay(t, [
    session({ prompts: ['deploy it', 'review this'], views: ['deploy', 'glab'] }),
    session({ day: '2026-11-22', prompts: ['hello'], reads: ['{"path":"/s/review/SKILL.md"}'] }),
  ], { fs: FAKE_FS });
  assert.deepEqual(g.interactive.skills, {
    deploy: { used: 1, unused: 0, missed: 0 },
    review: { used: 0, unused: 1, missed: 1 },
    glab: { used: 0, unused: 0, missed: 1 },
  });
  assert.deepEqual({ ...g.interactive, skills: 0 }, { sessions: 2, prompts: 3, hintedPrompts: 2, first: '2026-11-20', last: '2026-11-22', skills: 0 });
});

test('replay: a skill is hinted once per session, kinds are kept apart, off and unknown skills never count', () => {
  const t = table(skill('deploy', '\\bdeploy\\b'), skill('off', '\\bdeploy\\b', { enabled: false }));
  const g = replay(t, [
    session({ prompts: ['deploy', 'deploy again'], views: ['not-in-table', 'off'] }),
    session({ kind: 'one-shot', prompts: ['deploy'], views: ['deploy'] }),
  ], { fs: FAKE_FS });
  assert.deepEqual(g.interactive.skills, { deploy: { used: 0, unused: 1, missed: 0 } });
  assert.equal(g.interactive.hintedPrompts, 1);
  assert.deepEqual(g['one-shot'].skills, { deploy: { used: 1, unused: 0, missed: 0 } });
});

test('formatReplay: shares, the worst rule first, and a plain line when there is nothing', () => {
  const out = formatReplay({ interactive: { sessions: 4, prompts: 9, hintedPrompts: 5, first: '2026-11-20', last: '2026-11-22', skills: {
    quiet: { used: 3, unused: 0, missed: 1 }, noisy: { used: 1, unused: 4, missed: 0 },
  } } });
  assert.match(out, /interactive sessions: 4 \(2026-11-20 to 2026-11-22\), 9 prompts, 5 with a hint/);
  assert.match(out, /hints: 8, opened by the agent: 4 \(50%\)/);
  assert.match(out, /skills the agent opened: 5, hinted in session: 4 \(80%\)/);
  assert.ok(out.indexOf('  noisy') < out.indexOf('  quiet'));
  assert.match(out, /^ {2}noisy +5 +1 +4 +0$/m);
  assert.equal(formatReplay({}), 'No recorded sessions with a user prompt.');
});

test('hermesSessions: reads prompts and opened skills; skips children, notices and sessions with no prompt', async () => {
  const { home, cleanup } = fakeHome();
  try {
    const file = join(home, 'state.db');
    const db = new DatabaseSync(file);
    db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, parent_session_id TEXT, started_at REAL, cwd TEXT);
      CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT, tool_calls TEXT);`);
    const day = Date.parse('2026-11-20T05:00:00Z') / 1000;
    const addSession = db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?)');
    addSession.run('a', 'tui', null, day, '/work');
    addSession.run('b', 'oneshot', null, day, null);
    addSession.run('kid', 'subagent', 'a', day, null);
    addSession.run('empty', 'tui', null, day, null);
    const add = db.prepare('INSERT INTO messages (session_id, role, content, tool_calls) VALUES (?, ?, ?, ?)');
    const call = (name, args) => JSON.stringify([{ function: { name, arguments: JSON.stringify(args) } }]);
    add.run('a', 'user', 'deploy it', null);
    add.run('a', 'user', '[IMPORTANT: Background process 1 finished]', null);
    add.run('a', 'assistant', '', call('skill_view', { name: 'plugin:deploy' }));
    add.run('a', 'assistant', '', call('read_file', { path: '/s/glab/SKILL.md' }));
    add.run('a', 'assistant', '', 'not json skill_view');
    add.run('b', 'user', 'You are a worker.', null);
    add.run('kid', 'user', 'child prompt', null);
    add.run('empty', 'assistant', 'hi', null);
    db.close();
    assert.deepEqual(await hermesSessions(file), [
      { kind: 'interactive', day: '2026-11-20', cwd: '/work', prompts: ['deploy it'], views: ['deploy'], reads: ['{"path":"/s/glab/SKILL.md"}'] },
      { kind: 'one-shot', day: '2026-11-20', cwd: undefined, prompts: ['You are a worker.'], views: [], reads: [] },
    ]);
    await assert.rejects(hermesSessions(join(home, 'none.db')), /no Hermes session store/);
    new DatabaseSync(join(home, 'other.db')).close();
    await assert.rejects(hermesSessions(join(home, 'other.db')), /could not read the Hermes session store/);
  } finally { cleanup(); }
});

test('tuning counts sessions, reports only public phrases and specific noisy rules, and never writes', () => {
  const t = table(skill('qa', 'unmatched'), skill('noisy', 'unmatched', { patterns: [['none'], ['noise']] }));
  const before = JSON.stringify(t);
  const sessions = Array.from({ length: 3 }, () => session({ prompts: ['noise privateXYZ write tests', 'write tests'], views: ['qa'] }));
  const others = Array.from({ length: 4 }, () => session({ prompts: ['hello'] }));
  const report = (input) => formatReplay(replay(t, input, { fs: FAKE_FS, tune: true }));
  const out = report([...sessions, ...others]);
  assert.match(out, /Test "write tests" for qa: opened without a hint in 3\/3/);
  assert.match(out, /Review noisy, rule 2: not opened in 3\/3/);
  assert.doesNotMatch(out, /privateXYZ/);
  assert.doesNotMatch(report(sessions), /Test "write tests"/); // skill is always opened
  assert.doesNotMatch(report([...sessions.slice(0, 2), ...others]), /Test "write tests"|Review noisy/);
  assert.doesNotMatch(report([...sessions, ...others, session({ prompts: ['write tests'] })]), /Test "write tests"/);
  assert.doesNotMatch(formatReplay(replay(t, sessions, { fs: FAKE_FS })), /Candidates to review/);
  assert.equal(JSON.stringify(t), before);
});
