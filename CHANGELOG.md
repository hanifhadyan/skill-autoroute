# Changelog

All notable changes to this project are listed here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/).

Each release on GitHub uses the notes from its section below.

## [0.13.0] - 2026-12-21

Adaptive matching is now the default. On the 56 bundled synthetic cases, the exact set of skills matched in
52 cases, up from 36 with v0.12.1. Total suggestions fell from 68 to 53. Try `npx skill-autoroute@0.13.0 preview "your prompt"`
against your own table before refreshing your installed hook.

### Added

- `preview <prompt>` shows hints, reasons and estimated size for each tool without writing session memory.
- `SKILL_AUTOROUTE_MAX_HINTS=1|2|3` caps hints per prompt or suggestion. `tokens` and `npm run eval` report hint counts.
- `exclude` blocks individual skills on literal phrases. `SKILL_AUTOROUTE_MAX_CHARS` limits the rendered hint.
- Optional adaptive matching: `SKILL_AUTOROUTE_ALIASES=1` for common Indonesian/English task phrases and
  `SKILL_AUTOROUTE_CONTEXT=1` for stack-aware ranking on prompts and follow-ups.
- `replay --tune` highlights rules and possible trigger phrases for manual review, locally and without edits.
- `npm run eval:versions` compares tagged hooks on the public fixtures. The evaluator now reports exact skill sets
  and `--misses` lists extra and missed skills per case.

### Changed

- Adaptive matching filters generic actions and direct negations, tolerates formatting differences and ranks specific
  matches ahead of single keywords. `SKILL_AUTOROUTE_RANK=priority` restores the previous matcher. Replay now uses
  the same settings as the hook. JSON suggestions explain suppressed matches, including the hint limit.
- Trigger rules version 6: keep useful keywords alongside rejected ones, recognize more description and noun forms,
  and request more natural task phrasings from the AI helper. Fixed a backspace in a regex example. Check
  `regenerate --dry-run` before rebuilding older rules.

## [0.12.1] - 2026-12-04

### Fixed

- `regenerate --dry-run` ran for real: it called the AI and wrote the table. It now prints the estimated scan and
  trigger calls for the changed skills, makes no AI call and writes nothing. `scan --dry-run` also stops after the
  estimate (it still makes the one login check call).

## [0.12.0] - 2026-12-04

### Changed

- A prompt longer than 1,500 characters gets no hints from the hook. Such a prompt is a brief or a paste, for example
  the brief an orchestrator gives a worker agent, and it matches most rules by its size alone. In one user's recorded
  Hermes history (1,592 worker sessions) this cut the hints for worker briefs from 3,871 to 28; agents had opened 8%
  of those. In the same user's own sessions, hints fell from 668 to 547 and the share the agent opened rose from 58%
  to 67%; the share of opened skills that had a hint fell from 66% to 62%. `suggest` is unchanged and still reads
  up to 20,000 characters, and the session still gets the `suggest` line.

### Added

- `replay`: runs the prompts in your Hermes session store through the table as it is now and compares the hints with
  the skills the agent opened in each session. Per skill it shows hinted, opened, not opened, and opened with no hint,
  with interactive sessions and one-shot runs apart. It only reads, makes no model call, and prints skill names and
  counts, never prompt text. Needs Node 22.13 or newer.

## [0.11.2] - 2026-11-17

### Fixed

- A blocked skill you turned on with `set <skill> on` no longer switches off when the skill file changes and
  `regenerate` or `install --yes` scans it again. The choice is kept while every blocking finding has the same rule in
  the same file as before (line numbers may move). A new rule or a finding in another file still turns it off. Agents
  that edit their own skills (Hermes) change files often, which undid the choice on every edit.

## [0.11.1] - 2026-11-17

### Fixed

- Hermes: notices the gateway delivers as user turns (a finished background process or delegation, marked
  `[INTERNAL NOTIFICATION`) no longer get hints. They are not the user's work, and their wording (subagent,
  delegation, process) matched unrelated skills.

## [0.11.0] - 2026-11-17

### Added

- Hermes support (`--tools hermes`). The adapter lists `$HERMES_HOME/skills` with its category folders and
  `skills.external_dirs`, and leaves out skills Hermes does not load (`skills.disabled`, another platform, Kanban-only).
  The hook goes into `hooks.pre_llm_call` through `hermes config set` and replies `{"context": ...}`. A second entry on
  `subagent_start` marks `delegate_task` children, whose turns get no hints. Hermes asks once to allow the new hook.
- `discover()` takes a `skip(name, text)` callback per skill folder, so a tool can leave out skills it does not load.

### Changed

- The AI helper list offers only tools with a headless mode (`claude`, `codex`), even when the `hermes` CLI is on PATH.
- The pre-install config check and the post-install self-test use the tool's own input and output shape.
- Skill folders a tool skips (turned off, another platform) are stored as `ignored` in the table, so the hook's
  "skills changed since the last generate" line no longer counts them as new skills.

## [0.10.1] - 2026-11-10

### Changed

- README: the "Hint quality" and "Measure accuracy" tables are shorter and in plain words (hints that were useful,
  right skill listed first). The full tables are in collapsed sections, and a speed line was added.

## [0.10.0] - 2026-11-10

### Changed

- The rule-writing prompt now asks for a task word and an object word within a short gap (`\b(add|create)\b.{0,20}\bmigrations?\b`)
  instead of two patterns that match anywhere in the prompt. Two far-apart words fire on casual talk ("change" and
  "API" in one long message). Measured on 1,136 real prompts with 321 Sonnet-graded hints: rewriting nine skills' rules
  this way lifted precision from 46.4% to about 55%, and kept 79% of the useful hints. A hand-tuned version of the same
  rules scored 54.8%. Rules version 5, so the next `regenerate` rebuilds rules with the new prompt.

### Added

- README: a "Measure accuracy" section (how to run `npm run eval` on your own table and cases, what the metrics mean,
  a results table with before and after numbers, and what the measurements do and do not show) and a tip on specific
  own-word phrases.
- Rules you edit by hand in `routes.json` are kept by `regenerate` and `install` (each entry stores a `rulesHash` of
  its generated rules; a mismatch means you edited them). The AI is not asked to rewrite those skills.

## [0.9.0] - 2026-11-10

### Added

- `route.mjs suggest --json --context-file <path|->` takes a task as data (stage, role, title, summary, tags,
  skip list) and prints one JSON line with the selected skills, reasons and suppressed names. No model call.
- `npm run eval` scores the router on a synthetic labeled corpus: precision@1/3, recall and no-match false
  positives.
- `SKILL_AUTOROUTE_RANK=score` is an opt-in ranking by score (own words, rules that fit, pattern specificity, matched
  text). The default stays the static priority order: score raised precision@1 from 0.69 to 0.89 on a synthetic
  corpus but made no difference on a hand-labeled set of real skills.

## [0.8.0] - 2026-11-10

### Added

- `list <skill>` shows one skill's paths, priority, project restrictions, custom words and numbered trigger rules.

### Changed

- `list` now shows a compact table grouped by skill family, with aligned names, on/off states, tools and rule
  counts. Families and skills sort alphabetically; unrelated skills appear under `OTHER SKILLS`.
- Long lines wrap to the terminal width. Narrow terminals use a two-line layout, and each view prints as
  one block to avoid extra blank lines from the interactive logger.

## [0.7.0] - 2026-11-10

### Added

- `npx skill-autoroute list` shows saved routing entries with their on/off state, tools, priority, paths,
  project restrictions, trigger rules and custom words. Supports `--tools` and `--project`; writes nothing
  and makes no AI calls.

## [0.6.0] - 2026-10-29

### Added

- `route.mjs [tool] suggest <session-id> "<text>"`: an agent asks for skills in the middle of its work. The first
  prompt of each session tells the agent how to run it.

### Changed

- The hook remembers which skills it named in a session and does not hint them again, so resumed rounds of an agent
  loop do not re-read the same SKILL.md. Memory lives in `~/.config/skill-autoroute/sessions/` and is pruned after
  7 days. A prompt without a session id behaves as before.

## [0.5.0] - 2026-10-28

### Added

- The user install now routes skills that only some projects load: a project's own `.claude/skills` folder
  and plugins enabled only in its `.claude/settings.json` or `.claude/settings.local.json`. Projects come from
  the folders Claude Code has opened (`~/.claude.json`). These entries carry `projects`, and the hook hints
  them only inside that project or a git worktree of it. Nothing is written into the project.
  A project that has a plugin installed for it (`projectPath` in `installed_plugins.json`) counts too.

### Fixed

- Plugins whose `plugin.json` lists skill folders deeper than `skills/<name>` (for example
  `skills/engineering/tdd`) were not found. The manifest list is now followed.

## [0.4.1] - 2026-10-28

### Changed

- README: the hint quality table says the measured rules apply to 0.3.0 and later.

## [0.4.0] - 2026-10-28

### Added

- `words <skill> add|remove <word...>` adds your own trigger words to a skill, and `words` lists
  them. Words are plain text matched as whole words; a match puts that skill first among the hints.
  `regenerate` and `install` keep them. Up to 20 words per skill, 60 characters each. A word that
  also fires on ordinary replies gives a warning.
- README: a "Hint quality" section with the measured results, and a section on own trigger words.

## [0.3.0] - 2026-10-28

### Changed

- Trigger rules are built from a task word plus an object word (for example "add" with "column"),
  name everyday things people point at (README, table, page) and never fire on chat words such as
  agent, spec or fix alone. Up to 6 rules per skill.
- Sonnet (Codex: a mid model) writes the trigger rules by default. On 1,616 real prompts, precision
  rose from 35.5% to 59.1% and relative recall from 50% to 59.1%, with fewer hint tokens per prompt
  (12.9 to 10.8).
- More ordinary replies ("fix it", "run it", "ask the agent") are blocked from firing a rule.

### Added

- `routes.json` records the rules version. After an update that changes how rules are written,
  `regenerate` rebuilds every skill's rules without scanning again.

### Fixed

- A failed AI call during `regenerate` keeps a skill's working rules instead of replacing them with
  keyword rules.
- `regenerate --model triggers=...` records the model that rebuilt the rules.

## [0.2.1] - 2026-10-28

### Added

- This changelog. Every merge that publishes a new version to npm also creates a GitHub release with
  that version's notes.

### Changed

- The npm badge in the README links to the npm package page.

## [0.2.0] - 2026-10-28

### Added

- AI deep scan, duplicate comparison, trigger generation and the probe show a progress bar with the
  current skill and elapsed time. Each AI step first says in one line what it does.
- The skill picker groups skills by plugin or by the tool's own skills folder.
- Trigger generation gives each skill at least one rule from the everyday words a user types for the
  task, not only the skill's own jargon.
- The preview says why a prompt got no hint.
- CI runs the tests on every pull request and publishes to npm after a merge to `main`.

### Changed

- The usage report uses thousands separators, right-aligned numbers and one column per estimate.
- README flow diagrams are PNG images, because npm does not render Mermaid.

## [0.1.0] - 2026-10-28

### Added

- First release: a per-prompt hook for Claude Code and Codex that adds a hint line naming the skills
  that fit the prompt. No AI runs at prompt time, and a prompt with no match costs 0 tokens.
- CLI with `install`, `regenerate`, `scan`, `set`, `status` and `tokens`.
- Static security scan and optional AI deep scan of each skill before it gets a route.
- AI and keyword trigger generation, with validation of each generated pattern.
- Token estimates and a usage report.

[0.8.0]: https://github.com/hanifhadyan/skill-autoroute/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/hanifhadyan/skill-autoroute/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/hanifhadyan/skill-autoroute/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/hanifhadyan/skill-autoroute/compare/v0.4.1...v0.5.0
[0.4.1]: https://github.com/hanifhadyan/skill-autoroute/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/hanifhadyan/skill-autoroute/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/hanifhadyan/skill-autoroute/compare/v0.2.1...v0.3.0
[0.2.1]: https://github.com/hanifhadyan/skill-autoroute/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/hanifhadyan/skill-autoroute/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/hanifhadyan/skill-autoroute/releases/tag/v0.1.0
