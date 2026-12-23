# Changelog

Notable changes per release. Every claim of a measurement points at where it came from; when a
number is an estimate, it says so.

This project follows [Semantic Versioning](https://semver.org/). Entries before 1.3.1 were
reconstructed from git history.

## [Unreleased]

## [2.27.2] — 2026-12-23

### Fixed
- **A session opened in a subfolder of a repository created a second, empty `ai-context/` there.**
  The host passes that folder as `CLAUDE_PROJECT_DIR`, and `SessionStart` initialized the structure
  in it. The automatic creation now skips a folder inside a git repository, unless the folder has its
  own `.git`, context-tools configuration or `ai-context/`. `ct docs init` still creates it on request.

## [2.27.1] — 2026-12-18

### Fixed
- **Host mode, delegated knowledge upkeep: commits made in a worktree were never reviewed.** The
  `Stop` looked only at the HEAD of the session's own checkout and ran `git ls-files` there, so a
  commit in `.worktrees/<branch>` (where the host's sessions commit almost everything) moved nothing
  and matched no tracked path: silence. Measured on the host's own repository on 2026-12-18: 5 stale
  `ai-context/` documents and no block in 2 days, while the write journal held the worktree paths.
  The session's writes are now grouped by the worktree each file lives in, the HEAD is kept per
  (session, worktree), and the review runs against that worktree's docs and queue: the block's
  `review.mjs ... plan` carries the worktree's `--root`, and `plan --session` run there finds the
  session's journal in another worktree of the same repository. Still one block per delivery, at
  most 8 items across worktrees. The delegation guard now lets `ct-map-keeper` edit maps and
  `ai-context/` inside a nested git checkout (a folder with `.git` below the session root) — before,
  `.worktrees/<branch>/ai-context/...` was refused as outside its scope.

## [2.27.0] — 2026-12-16

### Added
- **Host mode: `CONTEXT_TOOLS_HOST_HINTS=0` turns off the per-tool hints.** With
  `CONTEXT_TOOLS_HOST_MODE` set, `pre-tool.mjs` and `grep-context.mjs` exit in their first import
  (`scripts/lib/host-gate.mjs`); in Codex the adapter skips the hint and keeps the delegation guard and
  the write journal. Motivation, measured by the host's `health` on 2026-12-16: 3 of 97 hints "used"
  (the file was opened in the next 6 calls — correlation, not cause), at 0.5–2.5 s per Grep or Bash call.
- **Host mode: `CONTEXT_TOOLS_HOST_KNOWLEDGE=delegate` keeps docs current through a cheap subagent.**
  The end-of-turn notices go quiet (`context-maps --stop-report`, `context-docs --stop-report`,
  `coupling --changed --hook`); instead Claude's `Stop` blocks once, with a short fixed reason, asking
  to delegate to `ct-map-keeper` (`model: "sonnet"`, low effort) the plan from `review.mjs plan
  --session=<id>` and to commit the docs too. With git it fires only on a turn whose new commit carries
  a source the session wrote and a map or `ai-context` document covers; without git, on a turn that
  wrote a covered source, at most once every 30 minutes per session. It reuses the automatic review
  queue (`ack` closes, `defer` stays quiet until the source changes, the `stop_hook_active`
  continuation never starts a new cycle), at most 8 items per block; with no document tied to the
  change it emits nothing. In Codex the variable changes nothing: the `ct-*` agents are not installed
  there and a Codex subagent call cannot choose its model, so the session keeps reviewing by itself.
  The block costs one short extra turn of the main session plus the subagent; that cost per delivery
  is **not measured yet**.
- **`review.mjs plan --session=<id>|--all [--max=N] [--json]`.** Lists what to review — the sources a
  session wrote, or the whole project — from the same findings, queue and revisions as the automatic
  review: items with a document that are `ready` or claimed by that session, oldest first, up to
  `--max` (default 8), with the `ack`/`defer` commands. It claims nothing.

Unset, nothing changes: the CLI, the desktop app and a Codex opened by hand behave exactly as in 2.26.0.

## [2.26.0] — 2026-12-13

### Added
- **`CONTEXT_TOOLS_HOST_MODE=remote-claude`: hooks the host makes redundant exit without work.**
  `pair.mjs --hook=*` and `work.mjs --session-start`/`--stop-report` always; `handoff-meio-turno.mjs`,
  `handoff-lembrete.mjs` and `handoff.mjs --stop-report`/`--session-start` only when the host also
  does the cut (`CONTEXT_TOOLS_HOST_CONTINUATION=1`). The check is the first import of those scripts
  (`scripts/lib/host-gate.mjs`, no imports of its own), so Node exits before loading the rest:
  measured on one Windows machine, in-process time of `handoff.mjs --stop-report` from ~330–690 ms
  to ~130 ms, `handoff-meio-turno.mjs` ~65 ms. Node still starts (same hook manifest). The Codex
  adapter skips the pair and worktree steps. `handoff.mjs --prompt`, the write journal, maps,
  `pre-tool`, `grep-context`, `ct`, the MCP server and the `ct-*` agents are unchanged. Unset, nothing
  changes.

### Changed
- **Minimum relevance before injecting search context.** `pre-tool.mjs` stays silent for a plain
  lowercase word (`token`, `cache`) that has no definition with that exact name, instead of listing
  partial matches (`maxTokens`, `tokenize`). `grep-context.mjs` stays silent when the search spans
  more than 30 files: a common word the agent will refine, and the Grep output is already complete.

## [2.25.0] — 2026-12-12

### Added
- **The handoff lists the files already read or edited.** From the transcript's main thread
  (Claude Code `Read`/`Edit`/`Write`/`MultiEdit`/`NotebookEdit`), most recent first, relative to the
  project root, each with a note (`edited`, `read`, or the line ranges of a partial `Read`), plus an
  instruction not to re-read them to get oriented — only for the exact current content an edit
  needs, preferring the context map or a grep for the symbol. Its own section before the volatile
  block, so `--prompt` carries it. Files outside the root, missing files and plugin state are
  skipped; no contents. Capped at 15 files and 2,400 characters. Motivation, measured by Remote
  Claude on 136 real cuts (not re-measured here): the successor re-read files the predecessor had
  already read in 49% of pairs (39% of its first reads), mostly the source files being edited.

## [2.24.0] — 2026-12-10

### Added
- **The handoff lists the task list and the last git/gh commands.** From the transcript's main
  thread: the last `TodoWrite` list, or the `TaskCreate`/`TaskUpdate` tasks (text and status, up to
  30), and the last 20 `git`/`gh` commands, oldest first, one line each with the first 400
  characters of the output (Claude Code `Bash`/`PowerShell` matched by `tool_use_id`; Codex
  `CommandExecution` items). Each is its own section before the volatile block, so `--prompt` carries
  them too, and `--compactar` keeps the open tasks and the last five commands. Subagent entries
  (`isSidechain`) are skipped; recognizable secrets in commands, outputs and failure messages
  become `***`; the sections are capped at 3,000 and 6,000 characters. Motivation, measured by Remote
  Claude on its own handoffs (not re-measured here): git/gh commands plus touched files cover about
  80% of the facts (SHA, PR, files) a model-written handoff carries, and they stop the next session
  from repeating a push, merge or deploy.

### Changed
- **The handoff's transcript facts read only the last 4 MB.** `fatosDaSessao` no longer loads the
  whole transcript (tens of MB in a long session); counts and lists then cover that tail, and the
  handoff says so. Session metrics and the volatile-block age (`edicoesDepoisDe`) still read the
  whole file, since their totals and anchor would be wrong with a cut.

## [2.23.0] — 2026-12-10

### Added
- **`ct impact --front=<id>:<seeds>`** (or `--fronts=<file.json|->` with `[{ id, desc, seeds }]`):
  files forecast per front of a parallel batch, before the sessions are opened. Each seed resolves
  to a project file, the definition files of a symbol or the files a context map covers (matched by
  `area:`, file name or title); the direct files bring their git co-change partners. Output: a
  markdown table front → file → why, the files forecast in more than one front (firmest conflict
  first) and the seeds that matched nothing; `--json` for whoever records it. Local only: no network,
  no model. The skill tells the agent to run it when planning parallel sessions.

## [2.22.0] — 2026-12-09

### Added
- **Skill `llm-prompt-cache`** for code that calls a model API (Anthropic, OpenAI, DeepSeek or
  compatible): prompt order that keeps the cached prefix (fixed global → fixed per tenant → per call
  → current message), the silent prefix breakers, the TTL check after long pauses, which `usage`
  fields report cache hits per provider and how to compute the hit rate, a checklist, and a test that
  locks the prefix. Provider facts verified against the official docs on 2026-12-08; unconfirmed
  ones are marked "conferir"; no prices. Ships with the plugin; the standalone install still copies
  only the `context-tools` skill. Description and body capped in `tests/orcamento.test.mjs`, plus a
  trigger eval in `evals/acionamento/llm-cache-prompt`.

## [2.21.0] — 2026-12-05

### Added
- **Savings ledger `savings@1`.** When a `ct-*` subagent finishes (`SubagentStop`, Claude), one JSON
  line goes to `<CLAUDE_CONFIG_DIR or ~/.claude>/context-tools/savings/<session id>.jsonl` with
  `kind: "delegacao"` and an **estimate** in tokens of the context the main session did not read:
  the subagent's requests times (main context at the start − the subagent's first context), from the
  local transcripts. A value above 10M tokens is capped, not dropped; transcripts over 48 MB are
  skipped. Append only, no conversation text, read by Remote Claude. Map answers and
  context cuts are not recorded (no honest estimate; the host measures cuts). Format locked in
  `tests/delegacao.test.mjs`.
- **`CONTEXT_TOOLS_MAP_NOTICE=quiet`**: the context-map `SessionStart` hook injects nothing. Meant
  for a host's child sessions that share a worktree; without the variable nothing changes.

### Changed
- **The stale-map warning goes only to the session that edited.** Claude Code now feeds the same
  per-session write journal as Codex (`session-write-journal.mjs` on `SessionStart` and around
  Edit/Write/MultiEdit/NotebookEdit), and the `Stop` lists only the files in this session's journal,
  so sessions sharing a worktree no longer get "review the map" for each other's edits. A session
  started before the journal existed keeps the git baseline. A failed or denied edit (no
  `PostToolUse`; `PostToolUseFailure` is handled) does not erase the authorship of the next edit of
  the same file, in this session or (once over a minute old with the file untouched) in another one,
  and an edit whose content mentions `error` is not taken as a failed tool. Shell
  edits through `tracked-edit` are journaled (a `Bash` hook gated by `if`, so other commands start no
  extra process); any other shell edit warns nobody at `Stop` and still shows in `health`. At
  session start a stale map is now one informative line ("N map(s) out of date …; review only if
  you will work in those areas") instead of a review request. Compact and resume keep the session's
  journal. Covered in `tests/hooks-e2e.test.mjs` (two sessions, one worktree) and
  `tests/review-lifecycle.test.mjs`.

### Fixed
- **Test files stay out of the plugin bundle and out of the missing-doc notice.** The band test moved
  from `hooks/band/` to `tests/band/`, so a host that vendors `hooks/` no longer copies it, and the
  `Stop` notice "Changed code has no related ai-context document" skips test files (`*.test.*`,
  `*.spec.*`, `tests/` folders). `tests/invariantes.test.mjs` fails if a test file lands in `hooks/`
  again.

## [2.20.0] — 2026-11-30

### Added
- Handoff in Codex threads opened by Remote Claude. When `CONTEXT_TOOLS_SESSION_TOOLS` is set by the
  host, the Codex `Stop` past the context threshold blocks the end of the turn once: in Codex the
  `additionalContext` of a `Stop` reaches only the user. The block asks the agent to fill in the
  handoff and ask the usual question (fresh session / keep going / compact). `--resposta=sim` then
  points to `start_session` with `continues_session: "self"` and a "(cont.)" title. The commands it
  hands out carry `--host=codex --rc`, so the answer does not depend on the variable in the agent's
  shell, and the block is skipped when the state file cannot be written (it is the loop guard).
  Without the variable, Codex behaves as before (no context warning
  outside unattended sessions). Covered in `tests/codex-compat.test.mjs`.

## [2.19.1] — 2026-11-30

### Fixed

- **The `SessionStart` hint no longer edits a git-tracked `CLAUDE.md` or `AGENTS.md`.** The
  one-time state file lives in each checkout, so every fresh worktree or clone of a project whose
  committed `CLAUDE.md` lacked the `before-explore` block got it appended again, leaving the tree
  dirty without anyone asking. A tracked file is now never written (neither appended to nor
  upgraded from the old text); the same note is delivered as session context instead, in every
  session, unless the file already carries the block. A block already committed stays as it is.
  Untracked files and projects outside git keep the old one-time append. `claudeMdHint` /
  `codexMdHint: false` still turn it off.

## [2.19.0] — 2026-11-29

### Added

- **The handoff signal is a versioned contract: `context-tools/handoff-signal@1`.** The JSON written
  to `CONTEXT_TOOLS_HANDOFF_SIGNAL` now carries `schema` and `trigger` next to the existing fields
  (`version` stays 1), is specified in `docs/spec/handoff-signal.md` and locked by
  `tests/handoff-signal.test.mjs`. A host that continues on its own (`CONTEXT_TOOLS_HOST_CONTINUATION=1`)
  and sets the signal file now gets it from `handoff.mjs --prompt` too (`trigger: "prompt"`), with
  the resume prompt saved next to the handoff. Without the signal variable nothing changes.

## [2.18.6] — 2026-11-29

### Added

- **`CONTEXT_TOOLS_HOST_CONTINUATION=1`: a host that continues on its own gets no fresh-session
  offer.** A host that opens the new session by itself when a session crosses a context limit sets
  this variable in the environment of its sessions. The `Stop` and mid-turn hooks then emit one
  short cost line, once, with no fresh-session question, no `.prompt.md` and no reminder; the
  handoff (`--prompt`, which names the origin session, `--compactar`, the volatile block) keeps
  working for the host to request at the cut. Unset or any other value changes nothing; the
  orchestrator main-session rule still takes precedence.

## [2.18.5] — 2026-11-28

### Fixed

- **`--compactar` no longer carries a stale "next step".** The volatile block of the handoff is
  filled early; in a long session its next step had been done many turns before. When a turn edited
  a file after the handoff was last written (its mtime against the transcript timestamps, or the
  last edit of the handoff in the transcript), the compaction instruction leaves out what was done,
  what failed and the next step, keeps the user's constraints, and asks the agent to rewrite the
  next step from the current state first. The resume prompt keeps the block with a warning of how
  many turns with edits it is behind.
- **An orchestrator's main session is no longer offered a fresh session.** It compacts instead, to
  keep receiving its child sessions' messages. When `orquestrador/sessoes/<session id>.json` in the
  Claude config folder has `at` less than 7 days old, the `Stop` and mid-turn hooks emit only the
  compaction guidance, once, with no `.prompt.md` and no reminder. Without the file nothing changes.

## [2.18.4] — 2026-11-28

### Fixed

- **Hooks no longer saturate the disk when many sessions are open.** Three causes, measured on a
  machine with 32 sessions and the disk at 100%:
  - The `PreToolUse` and `PostToolUse` search hooks have one `hooks.json` entry per command
    (`grep *`, `head *`, …), so `cd x && grep y | head` started two copies, and each one built
    the symbol index. The output dedupe did not catch it because the text carries the elapsed
    milliseconds. Now the first copy claims the `tool_use_id` and the others exit.
  - Building the index before a search had no limit: on a large project with no cache, under a
    busy disk, one search took minutes. It now gets 1.5 s; past that the hook stays quiet, the
    search runs, and the files already read stay in the cache, so the next search resumes from
    there. Only one session builds the index of a project at a time; the others skip the answer.
  - The coupling `Stop` hook read 12 months of `git log` on every turn of every session with
    changed code. The analysis is now cached per `HEAD` for up to 6 hours.

## [2.18.3] — 2026-11-24

### Fixed

- **The automatic handoff no longer piles up processes or indexes the whole workspace.** When a
  session crossed the context threshold, the `PostToolUse` hook built the handoff before
  recording that it had warned, so every tool call made while the handoff was being built
  started another copy. Building it also indexed every file under the workspace root (copies and
  worktrees included) and ran one `git diff` per touched file, which took minutes in a workspace
  whose root is not a Git repository, or in a repository with thousands of untracked files. Now
  the warning is recorded first. Symbols are read only from the touched files that the handoff
  lists, at most 40 per repository, with a single `git diff` per repository.

## [2.18.2] — 2026-11-22

### Fixed

- **The coupling Stop hook skips the history of repositories with nothing changed.**
  `coupling --changed --hook` used to read `git log` for every repository in the workspace on
  every Stop, even when `git status` showed no changed code. It now checks the status first, so a
  clean repository costs one `git status`.

## [2.18.1] — 2026-11-22

### Fixed

- **Session baseline no longer grows without limit in large workspaces.** The per-session snapshot
  of files that were already dirty (or, without Git, the file list) used to live inside the single
  `.context-maps-session-baseline.json` shared by all sessions. In a workspace with several large
  folders and many sessions in 24 h it grew to hundreds of megabytes. Every SessionStart rewrote
  it whole, and every Stop re-parsed it once per repository and per map, which held minutes of CPU
  and gigabytes of memory across concurrent hooks. The shared file now keeps only HEAD, times and
  counts. Each session's snapshot goes to `.context-maps-session-baseline/<session>.json`, and it
  is read once per process. Entries in the old format still work and move out on the next write.

## [2.18.0] — 2026-11-22

### Added

- **Machine-wide handoff threshold.** Without `CONTEXT_TOOLS_HANDOFF_THRESHOLD`, the context
  threshold now comes from `~/.context-tools/handoff.json` (`{ "threshold": N }`, 50k–2M;
  `CONTEXT_TOOLS_HOME` moves it), so it also reaches sessions opened in the terminal or the desktop
  app, for Claude and Codex. The variable still wins; the file never turns on unattended mode.

## [2.17.0] — 2026-11-21

### Added

- **`ct work`: many agent sessions, many worktrees.** `board` lists every worktree of the configured
  repositories with dirty files, commits ahead/behind production and whether the tip is already in
  production — by ancestry, merged PR with the same tip (gh), `git cherry`, squash patch-id or identical
  content, and says which — plus open PRs and the files touched by 2+ open fronts. PRs that could not
  be read are reported as such, never as zero. `new` warns about similar branches, worktrees and PRs
  before creating a worktree from production without tracking it; `pr` pushes and opens a draft PR
  with the configured checklist; `close` refuses dirty files, unmerged PRs and open checklist items;
  `tidy` proposes a three-group triage and removes only clean worktrees already in production, only
  with `--apply`; `rescue` saves a dirty worktree in a local commit. Never `--force`, `-D`,
  `reset --hard` or `clean`. With `work.repos` in the config, `SessionStart` adds one summary line
  from a cached board refreshed in the background, and `Stop` notes uncommitted files in the
  session's checkout and a main checkout off production (Claude and Codex).

## [2.16.0] — 2026-11-20

### Added

- **Unattended sessions in Codex.** With `CONTEXT_TOOLS_HANDOFF_AUTO=1`, the Codex `Stop` hook now
  follows the same threshold, block-once and resume signal as Claude Code. Interactive Codex sessions
  still get no context warning.

### Fixed

- **Unattended agents that cannot write the handoff no longer hand over a blank one.** A read-only
  Codex sandbox, or a `claude -p` session (which cannot edit its `.claude/` folder with
  `acceptEdits` or an explicit `Edit` allow rule), left the four questions empty, so the next
  session started without knowing what was done. The request now says to answer in the final message when the file cannot be edited, and
  that message (`last_assistant_message`, or the transcript's last reply) fills the handoff.

## [2.15.0] — 2026-11-20

### Added

- **Unattended sessions can tune and automate the context handoff.** Three environment variables for
  apps that start and drive agents with nobody at the keyboard: `CONTEXT_TOOLS_HANDOFF_THRESHOLD`
  sets the context threshold of the warning (default 200k), `CONTEXT_TOOLS_HANDOFF_AUTO=1` asks the
  agent to fill in the handoff and end the turn instead of asking the user (the `Stop` hook blocks
  once so it can), and `CONTEXT_TOOLS_HANDOFF_SIGNAL` names a file that receives the paths of the
  ready handoff and resume prompt. Without the signal file, the resume is left pending for the next
  session in that folder. Interactive sessions are unchanged.

## [2.14.1] — 2026-11-19

### Fixed

- **The lean rule no longer asks for tests where there is no suite.** Its sentence about a small test
  in the existing suite only appears when a test command is detected, so projects without tests —
  often the ones whose instructions forbid adding tests unasked — stop getting a contradicting line
  every session. `"leanRule": "no-tests"` drops just that sentence in projects that have a suite;
  `false` still turns the whole rule off.

## [2.14.0] — 2026-11-18

### Added

- **Subagent usage over a period.** `ct delegate report --days=N` sums the Claude sessions whose
  subagents ran in the last N days by agent type and model — count, requests, tokens, measured cost
  and the estimate without delegating — split between the plugin's `ct-*` roles and the host's own
  agents, with the share of those sessions' cost that went to subagents. `ct health --session` shows
  the same for one session in one line.
- **Subagents in `ct snapshot`.** Each Claude session carries `subagents`: groups by agent type and
  model with count, requests and tokens per billing category. `tokens` of the session was and stays
  the main agent only, so a dashboard summing session cost was missing every subagent. The
  description written for a subagent never leaves (it is free text); an agent type that is not
  id-shaped becomes `custom`. `null` on Codex.
- **Usage of every `ct` verb and of the delegation guard in the local metrics.** One `cli:<verb>`
  event per call (the verb only, never the arguments), so verbs that recorded nothing — `review`,
  `changes`, `debt`, `status`… — now show up in `ct health` and in the snapshot; `delegation-scope`
  when a write scope is declared and `delegation-guard` with the role when the guard refuses a call.

### Fixed

- **A session's cost no longer turns unknown because of `<synthetic>` messages.** The Claude Code
  writes them itself (interruptions, API errors) with zero usage and no model price; the delegation
  report counted them as requests, and a single one left the main session's cost blank.

## [2.13.0] — 2026-11-17

### Added

- **LGPD reference in the skill.** `references/lgpd.md`, read on demand when the request involves
  LGPD, privacy or personal data in code: inventory of personal fields with `ct find`/`ct refs`
  (and a `banco` document bound to the schema, so it goes stale when the schema changes), then
  minimization, exposure in logs and responses, retention and erasure (backups, replicas, caches,
  third parties), data subject rights endpoints, consent history and an access trail for incidents.
  Legal artifacts (ROPA, DPIA, privacy policy, DPAs, international transfer, ANPD deadlines) stay
  out on purpose — they follow regulations that change — and the reference points to
  [lgpd-skills](https://github.com/goul4rt/lgpd-skills) (MIT, by goul4rt), whose code-level part it
  condenses. The skill description names LGPD within the same 420-character ceiling.
- **Review panel ("banca") for a full review.** `references/banca.md`, read when the user asks for a
  full or professional review, a "banca" or to try to fail the change: starting from `ct changes`,
  four independent reviewers, each a separate subagent on the session's model that never sees the
  others' reports — the attacker (`seguranca.md`, `lgpd.md`), the confused user (double click,
  empty field, text where a number goes, back or reload mid-flow, two tabs, expired session), the
  senior engineer (duplication, unclear names, long functions, coupling) and the tester (`ct
  verify`, `ct-verifier`; missing tests become items, not files). The main session checks every
  finding against the code and gives one verdict, APPROVED or REJECTED, with a single list ordered
  by severity. It only reviews; nothing is changed. When a review request does not say which kind,
  the skill asks once whether it is the regular review or the full one, which costs about 3×.

## [2.12.0] — 2026-11-16

### Added

- **Cheap subagents for bulky, low-judgment work, on Claude and Codex.** Five delegated agents on
  the newest Haiku: `ct-explorer` (where is it, who uses it) and `ct-verifier` (runs the tests and
  brings back only the exit code and the literal failing lines) are read-only; `ct-map-keeper`
  (maps and `ai-context/`), `ct-translator` (pt-BR ↔ English docs) and `ct-executor` (mechanical
  edits already decided) write only inside a declared scope. On Claude they ship in the plugin's
  `agents/` folder (the standalone installer copies them to `.claude/agents/`); on Codex,
  `install-codex.mjs` generates `.codex/agents/ct-*.toml` from the same source, picking the highest-versioned
  `*-luna` model Codex lists (the fast, cheap line; `--agent-model=` overrides, `--no-agents` skips).
- **`ct brief "<task>" --role=<role>`** prints the subagent's briefing: the task and when it is
  done, the role's rules, the absolute `ct` command line, the "Where to start" section of the
  up-to-date maps that cover the files named, a filtered outline of the large ones and what usually
  changes with them, under a character budget. `--allow=` declares the write scope.
- **A guard for delegated agents.** A `PreToolUse` check denies edits by read-only roles, edits
  outside the declared scope, and shell commands that change git state, call `gh`, publish a
  package or write files. On Claude it is a hook entry matched by the event's `agent_type`; on Codex
  it runs inside the edit and Bash hooks that already existed, because a new Codex hook stays silent
  until approved in `/hooks`. The main session is never affected. A Codex subagent's hook event carries
  the main session's id and the subagent's own turn id, so the guard finds the child rollout that
  opened that turn and reads its `agent_role`; when it cannot tell the role, it does not block.
- **`ct delegate report`** measures each subagent of a session from its transcript (requests
  counted once by message id, API list prices, Haiku's long-prompt tier) and prints next to it an
  estimate, labelled as such, of the same work done in the main context. `ct delegate
  scope|status|clear` manage the write scopes.

- **Delegated agents get the `ct` command at `SubagentStart` (Claude)**, so the main session can call
  the explorer or the verifier in one turn, without a briefing. Measured in an A/B on Opus 5.5
  (`docs/benchmarks/delegation-ab-2026-11-16.pt-BR.md`): in a session with a large context, delegating
  bundled wide-search questions cut the marginal cost by 13% on average (53% in one case); on bug
  fixes, delegating only the investigation tied (the main session reads the file anyway before
  editing), and handing the edit to the executor as well cut it by 13% on localized bugs and by 44%
  where the cause sat far from the reported symptom (61 runs, all solved). Building the briefing in
  a separate turn had cancelled the gain. Two or three runs per case: a small sample.
- **Outcome benchmark:** `delegate`, `delegate-forced`, `delegate-direct` and `delegate-full` arms,
  per-model cost, `prelude` files to simulate a long session, cases whose cause sits far from the
  symptom, and `check-all.mjs` for cases with several fixes.

### Fixed

- **`setup migrate` now finds local hooks written with a relative path.** Older installers wrote
  `node ".claude/scripts/x.mjs"` without `$CLAUDE_PROJECT_DIR`. The detector missed those hooks, so
  neither the local-copy notice nor `migrate` removed them, and the old copy kept running next to
  the plugin.

## [2.11.3] — 2026-11-09

### Fixed

- **Claude Stop hooks no longer keep a turn open in a loop.** In Claude Code, context added by a
  Stop hook hands the turn back to the model. The map, coupling, handoff, verify and documentation
  reports now stay silent when the Stop event has `stop_hook_active` set, so each one speaks at
  most once per stop. Before, a warning whose condition persisted (code touched without a map)
  could reopen the turn until Claude Code cut it at 9 blocks in a row.
- **The map report's repeat guard no longer fights an older local copy.** It now keeps its hash
  in `.claude/.context-maps-stop-state`. A project that also had an older copy in
  `.claude/scripts/` shared `.stop-report-state` with it, and each copy overwrote the other's hash,
  so neither one stayed quiet.

## [2.11.2] — 2026-11-07

### Changed

- **The skill description now names the tasks it helps with, and it triggers more often.** It
  leads with "use before creating or changing code" and lists the usual targets (route, migration,
  query, screen, component, worker, cron, Dockerfile, CI). A new trigger suite in
  `evals/acionamento/` (20 prompts that should trigger the skill, 4 that should not, run with
  `claude plugin eval`) measured, at 3 runs per prompt: 25/60 → 43/60 triggers, with 12/12
  correct on the prompts that should not trigger, before and after. Still missed: cron jobs,
  SQL injection, and diff reviews, which go to the built-in `code-review` skill.
- **"Save this to context" moved to a skill reference.** The step-by-step (document type by
  content, update vs. `docs create`, what not to write) now lives in `references/registro.md`, read
  only when the user asks to record something; `SKILL.md` keeps the trigger phrase and a pointer.
- **The security reference now says how to check a fix.** `references/seguranca.md` gained the
  "Verificar" section the other area references already had: run `ct verify` on the changed files
  and add a test where the attack input is now refused. A test checks every skill reference keeps
  the agreed shape: a `#` title, at least one `ct.mjs` verb, only verbs that exist, and a
  "Verificar" section in the area references.

## [2.11.1] — 2026-11-06

### Fixed

- **The standalone Claude install now brings the skill.** `install.mjs` copied only scripts and hooks,
  so Claude without the plugin never saw the skill or the references it points to, while the Codex
  standalone install already copied both to `.agents/skills/`. It now copies `SKILL.md` and
  `references/` to `.claude/skills/context-tools/`. The setup passes the new `--no-skill` when the
  plugin is installed, since the plugin brings its own and the skill would show up twice; migrating
  to the global plugin also removes a duplicate `.claude/skills/context-tools/`.

## [2.11.0] — 2026-11-06

### Added

- **Re-read notice for shell reads.** A `cat`, `sed -n 'A,Bp'`, `head`, `nl -ba | sed -n` or
  `Get-Content` of the same range of a file that has not changed since it was read in this session
  gets one line: already read N min ago, unchanged, reuse that output. The read still runs. Claude
  Code's Read tool already answers "File unchanged since last read" by itself, so this mostly helps
  Codex, where every read goes through the shell; Claude's Bash hook now also fires for those read
  commands. SessionStart clears the session's record, since after compaction re-reading is right.
- **`ct health --session [--json]`.** What each hook did in this session: how many times it ran, how
  much it told the agent (characters and an estimate in tokens), how many repeats the dedupe
  silenced, and why the PreToolUse stayed quiet (no definition, too many hits, already answered).
  Metrics now carry the session id and every hook output is recorded. The JSON has no path, prompt
  or command, so it can go in a bug report.
- **`ct find <name> --body[=N]`.** Also prints the code of the exact definition (up to N lines,
  default 80, at most 3 definitions), which saves the Read with an offset that usually follows a
  find. A longer body is cut and says where it continues. The MCP `find_symbol` tool takes `body`.
- **When the usage limit runs out.** `ct status` and the band show each usage-limit window (5 h,
  7 days) and, when the pace measured over at least 10 minutes of readings would use it up before
  it resets, the time it runs out. The band only shows a window past 50% or about to run out. Claude
  Code hands the band its `rateLimits`; on Codex every `token_count` in the transcript carries
  `rate_limits`. The limit belongs to the account, so readings are kept under `CONTEXT_TOOLS_HOME`
  (`limit-samples.json`) and count across projects; nothing leaves the machine.
- **Security and frontend references in the skill.** `references/seguranca.md` (read on demand for a
  security request): find the boundaries, follow the data, a short checklist per area (injection,
  web, access, secrets, data and load, dependencies, crypto), a finding only with who attacks
  through which input and what they get, and a `Cobertura:` line with what was and was not read.
  `references/frontend.md` (read before creating or changing a screen or component): reuse the
  project's components and tokens, `ct impact` before changing a component's interface, states,
  accessibility, narrow screens, data and rendering pitfalls, and "say you did not check it
  visually" when the screen could not be run. The code-review reference now also closes an audit
  with `Cobertura:`.
- **Backend, queue and server references in the skill.** Three more on-demand references, each a
  short checklist plus what to check before calling it done and which `ct` verbs to use:
  `references/backend.md` (validation at the boundary, one error format, paginated lists,
  idempotent `POST`, transactions with no network call inside, N+1, migrations compatible with the
  version still running), `references/filas-workers.md` (BullMQ and similar: idempotent jobs under
  at-least-once delivery, retries with backoff and no retry for permanent errors, visible final
  failure, stalled jobs from CPU-bound work, Redis with AOF and `noeviction`, graceful shutdown,
  bounded retention, one cron run across replicas) and `references/servidores.md` (configuration
  from validated environment variables, one artifact for every environment, stateless processes,
  logs to stdout, SIGTERM, separate liveness and readiness checks, pinned images without root, known
  rollback). The frontend reference gained forms, state in the URL, focus in modals, destructive
  actions, reduced motion and how to pick selectors in browser tests; the security reference gained
  deny-by-default routes, login throttling, session cookies and secrets in logs. The skill now lists
  every reference by area in one block, and its description names backend, frontend, security,
  queues and deploy, so the skill is picked up for that work.
- **`ct docs search <term>`.** One line per `ai-context/` document (path, title, type, excerpt, review
  date), ranked by title, path, references and headings, so the agent opens only the right document.

## [2.10.1] — 2026-11-06

### Fixed

- **Claude Code builds older than ~2.1.78 lost every hook of the plugin in 2.10.0.** The `"types"`
  field the band added to `plugin.json` made those builds drop the plugin's hooks without a word
  (measured: 2.0.77, 2.1.0, 2.1.44, 2.1.66 and 2.1.72 ran no hook; 2.1.78 and later did). The band's
  module now sits under `modules` in `hooks/hooks.json`, which those builds ignore, and keeps its
  value in the module instead of `$.state`, so `plugin.json` needs neither `"hooks"` nor `"types"`.

## [2.10.0] — 2026-11-06

### Added

- **Band above the prompt (Claude Code).** On builds that load plugin mods, `hooks/band.json` adds a
  hooks module that draws one dim row after each turn: session cost, last turn's cost, turns, context
  with the per-message cost multiplier it implies, and whether tests ran (and passed) after the last
  code edit, plus a yellow line when splitting the session pays off or the last test run failed. It is
  drawn by the interface and never reaches the model. The numbers come from `status.mjs --band`.
- **`ct status`** — the same reading for Codex and the terminal: messages, context and cost
  multiplier, whether to split, and the test state of the session (`--json` for tools).
- **`ct changes [--base=<ref>]`** — what the diff touches outside itself: changed or removed symbols
  and the files outside the diff that still use them, removed-and-still-called first. Files that define
  their own symbol of the same name are not counted.
- **`ct debt [--all] [--json]`** — deferred work (TODO/FIXME/HACK/XXX, or `debt.markers`) in tracked
  files, aged by `git blame`, flagging the ones that say nothing about when they come back.
- **Code review and audit reference** in the skill (`references/revisao-codigo.md`): review the diff
  with `ct changes`, findings as Fix / Should / Optional with a verdict and what was not verified.
- **Lean rule at session start**, on by default (~340 characters): check whether the code already
  exists, write the least that solves it, never cut validation, error handling or security, one small
  test in the existing suite for risky logic, and say what was not verified. `"leanRule": false` turns it off.

## [2.9.21] — 2026-11-05

### Changed

- **`SubagentStart` stays silent when the project has no context maps.** A controlled run (Sonnet,
  4 "who calls X" questions on public repositories, 3 repetitions, the main agent told to delegate
  the search to an Explore subagent) compared the hook on and off with `"subagentContext": false`.
  Without maps, the hook sent only the `ct.mjs` shortcut (240 characters): no subagent ever called
  it, and that arm cost 7% more ($1.18 vs $1.10 over 12 runs each; 11/12 vs 12/12 solved). With maps
  (one per top-level folder, 8 runs) both arms solved 4/4 and the hook arm cost 12% less, within
  noise. So the hook now speaks only when there are area names to give.

### Fixed

- **The outcome benchmark rebuilds a broken mirror.** A cached mirror left with only `objects/`
  (an interrupted clone, or a Temp cleanup) made every later round fail with "already exists"; a
  pinned commit that left all refs was not found either. The mirror is now rebuilt, and a missing
  commit is fetched by its SHA.

## [2.9.20] — 2026-11-05

### Added

- **A ready `/compact` that keeps what summaries lose.** `handoff.mjs --compactar` prints a
  `/compact <what to keep>` built from what the handoff already knows: the user's constraints and
  the next step from the volatile block, the latest exact errors, files and symbols touched, and
  what was tried, constraints first. It is not cheaper than splitting: `/compact` pays one more call
  that reads the whole context, and the summary still loses detail. So the fresh-session offer
  stays ONE question, with the fresh session recommended as the cheapest and "Compact here"
  (`--resposta=compactar`) last, marked as more expensive. Codex's `/compact` takes no instruction,
  so there the same text is printed to send as the next message after compacting.

### Changed

- **The fresh-session offer is one question, asked on its own.** The agent had bundled the offer
  with an unrelated question in the same call; the offer text now forbids that.

### Fixed

- **Session facts now see tool errors.** The handoff's "tool failures" line read only a shape the
  Claude Code transcript does not use, so it stayed empty; it now reads the `tool_result` error
  blocks inside user messages and Codex commands that exit non-zero, keeps the latest ones, and
  cuts long messages in the middle so the final line (the exception, the assert) survives.

## [2.9.19] — 2026-11-04

### Changed

- **Map and document reviews report in a fixed shape.** `references/revisao.md` now asks the agent
  to re-read the source before reporting and to run `ct.mjs refs` across the whole tree before
  calling something gone or unused. Each mismatch comes with the concrete case (what the text says,
  what the symbol does), grouped as fix / complete / optional and numbered without restarting, so the
  user can answer "do 2 and 5". The report closes with `Veredito:` and `Não verificado:`.
- **Questions get answers, not files.** Without a "save this to context" request, the skill tells
  the agent to answer in the conversation and create nothing; when unsure, it asks once first.

### Fixed

- **Hooks wait for their output to leave before exiting.** `context-maps`, `coupling`,
  `claude-md-hint` and `verify` called `process.exit()` right after writing. On macOS a write to a
  pipe is asynchronous, so whatever was still queued was cut and the host got truncated JSON or
  nothing. They now exit once the write completes, with a 1 s limit in case the host stops reading.

## [2.9.18] — 2026-11-03

### Added

- **Subagents learn about the tools (Claude and Codex).** The `SessionStart` note reaches only the
  main thread, so exploring subagents started without knowing about `ct.mjs` and re-explored by
  hand: Explore, Plan and general-purpose in Claude; default, explorer and worker in Codex 0.162+
  (awaiter only waits, so it is left out). A `SubagentStart` hook now gives each of them the shortcut and the mapped area
  names (456 characters, ~115 tokens, measured on this repository with 8 maps; map freshness stays in
  the main thread). Parallel subagents each get it: the
  dedupe key includes the agent id. `"subagentContext": false` (in `.claude/` or `.codex/context-tools.json`) turns it off.

### Changed

- **The skill costs less each time it loads.** Map review (`ack`, the Codex review queue,
  `tracked-edit`, document metadata) and diagnostics/configuration moved from `SKILL.md` to
  `references/revisao.md` and `references/diagnostico.md`, which `SKILL.md` points to and the agent
  reads only when the request is about them. `SKILL.md` went from 7,600 to 5,586 characters (about
  500 fewer tokens per load, estimated at 4 characters per token). The standalone Codex install
  copies the references too; `tests/orcamento.test.mjs` caps `SKILL.md` at 6,000 characters and
  fails on a missing or orphaned reference.

### Fixed

- **Hooks no longer wait for stdin to close.** On Windows the host sometimes writes the hook event
  and leaves the pipe open; every hook read stdin with `readFileSync(0)`, which waits for the end,
  so the hook sat until the host killed it (60 s for a `PreToolUse` with no `timeout`, holding the
  user's Grep). All hooks now read through one helper that continues as soon as the JSON event is
  complete, gives up after 2 s if nothing arrives, and strips a leading BOM that some shells add
  (`JSON.parse` rejected the whole event over it). With the pipe left open, `context-maps
  --subagent-start`, `pre-tool` and `handoff --session-start` went from killed at 4 s to done in
  0.2–0.4 s on a Windows test machine.
- **The old-local-copy notice speaks up again when what it found changes.** The global plugin's
  `SessionStart` warns once a day per project that a local copy is still active; a new finding on
  the same day (another hook, the old plugin also enabled in `settings.local.json`) stayed silent
  until the next day. The notice now remembers what it reported and repeats only for a new reason;
  a record from an earlier version counts as the same reason, so updating does not repeat it.

## [2.9.17] — 2026-11-02

### Added

- **Two agents on one task (`pair`).** Two sessions already open on the same machine — Claude and
  Codex, or two of the same — can split a task: the planner takes the task from the user, plans
  and reviews, the builder implements, each waiting for the other through files in the project's `.context-tools/pair/` (git-ignored), with no CLI.
  Only the builder edits the project, and only while building; a rejected review goes back to
  building, up to a round limit. Nothing starts a pair on its own: `pair.mjs create` picks two
  sessions from `pair.mjs sessions`, and `pair.mjs stop` ends it. In Codex it runs inside the
  existing prompt, edit and `Stop` hooks, so there is no new hook to approve. `CONTEXT_TOOLS_PAIR=0`
  turns it off.

### Fixed

- **The note added to `CLAUDE.md`/`AGENTS.md` no longer points at scripts inside the project.** It
  mentioned `symbols.mjs`/`outline.mjs` and `.codex/scripts/`, which only exist in a local install;
  with the global plugin the agent searched the checkout and reported the script missing. The note
  now points to the `context-tools` skill only, and a note identical to the old text is replaced
  once (a note someone edited is left alone).
- **Hooks no longer go quiet when `git` is slow to answer.** The check that a folder is a Git
  repository gave `git rev-parse` one second; on a loaded Windows machine (antivirus, several hooks
  at once) that ran out, a valid repository was treated as "no git" and the hooks said nothing. The
  limit is now 5 seconds, like the other `git` calls in the hooks. The same timeout made the test
  suite fail intermittently on Windows.

## [2.9.16] — 2026-10-28

### Fixed

- **Codex: automatic review could never be acknowledged ("unknown review id").** The hook keeps the
  review queue in the Codex state folder, but the `review.mjs` command it handed to the agent ran
  from the agent's shell, without the hook's environment, and looked for the queue in `.claude/`.
  Every `ack` failed, pending items were deferred at the end of the turn and no map or document was
  ever updated. The command now carries `--root=` and `--host=codex`, and a script running from the
  Codex plugin cache is recognized as Codex.
- **Coverage items explain how to finish them.** A source with no map or document yet needs one
  created and `ack ... --document=PATH --kind=map|document`; the review prompt and the skill now say
  so instead of suggesting a plain `ack` that always failed.

## [2.9.15] — 2026-10-24

### Added

- **`setup.mjs auto-update`: unattended update of the installed plugin.** Meant for a scheduler or
  another program: no questions, no project, and only where the plugin is already installed in the
  user scope and enabled (it never installs). Success is checked against the agent's plugin list, a
  version that did not go up waits 24 h before the next try (`--force` skips the wait), and `--json`
  ends the output with a one-line summary. The decision of when and how to update now ships with the
  plugin, so a caller keeps getting fixes to it without changing itself.

### Fixed

- **The latest version is found without `git` on the `PATH`.** `latest`, `install`/`update` and
  `auto-update` fall back to the same git endpoint over HTTPS. Before, a setup started by another
  program with a minimal `PATH` saw no new release at all and installed the bundled version.

## [2.9.14] — 2026-10-24

### Added

- **The expensive-session warning now also arrives mid-turn (Claude).** It only came from the
  `Stop` hook, at the end of a turn, and an agent working through a task list in one turn kept
  going long past 200k: in 116 local sessions from the last 30 days that crossed 200k, the warning
  came 100k+ late in 25 of them, and 499k late in the worst (204k → 703k, 344 tool calls). A new
  `PostToolUse` hook (`handoff-meio-turno.mjs`) checks the latest request's context after each tool
  call, reading only the transcript tail, and on crossing gives the same warning and handoff and asks
  the agent to stop at the current step and ask the user. Still once per session.

## [2.9.13] — 2026-10-22

### Fixed

- **`ack` of a document citing a source that another `extraRepos` reaches through a link.** When
  one `extraRepos` folder holds a junction/symlink to another (`b/shared` → `shared`), the source
  was found twice, and the copy seen through the link left its repository's real path, was marked
  `outside:` and made `ack` fail with "source verification unavailable". Only the verifiable copy
  is kept now; when there is none, the source moves to the repository that really holds it.
  Sources with no known owner are still refused.
- **Sources cited only by file name get relative keys again.** With the root spelled differently
  from the scanned paths (forward slashes, another drive-letter case), they were recorded with an
  absolute path (`./C:/.../src/a.ts`) instead of `./src/a.ts`, which is not portable.

## [2.9.12] — 2026-10-22

### Fixed

- **A project without `.git` is no longer swapped for the folder that holds it.** Commands the agent
  runs in its shell (no `CLAUDE_PROJECT_DIR`) climbed from the project to the first parent folder
  with any `.git` child: `extraRepos` was ignored, searches scanned unrelated projects, and `ack`
  failed with "document unavailable". A folder with its own `.claude/context-tools.json`,
  `.codex/context-tools.json` or `context-tools.json` is now the root, checked before `.git` at
  each level (the home folder excepted).
- **Sources in `extraRepos` count as sources.** A map covering `../shared/...` was marked
  `outside:` and stayed stale forever, with `ack` refusing it ("source verification
  unavailable"); a project folder that is a junction/symlink to an `extraRepos` folder was refused
  as "source outside allowed roots". Source checks now accept the project plus its declared
  `extraRepos`, by written and real path; undeclared siblings are still refused.
- **The new-release notice no longer disappears when two copies run.** With a plugin and an old
  per-project copy both active, the copy without the notice could win the de-duplication of the
  `SessionStart` output and drop it, while the notice was already recorded as shown — so it stayed
  hidden for a week. `systemMessage` now has its own de-duplication key, separate from the context.
- **Standalone hooks for `grep-context.mjs` and `handoff-lembrete.mjs` are now recognized** as
  managed, so the per-project setup removes them when the plugin takes over instead of running them
  twice.

### Added

- **Global install migrates old per-project copies.** After `--global`, the setup finds projects that
  still run a standalone copy (from the project lists in `~/.claude.json` and `~/.codex/config.toml`),
  removes only the hooks it wrote, disables the old-marketplace plugin and a duplicate local skill,
  and backs up every changed file to `~/.context-tools/migrations/`. `--no-migrate` skips it;
  `setup migrate [--project <dir> | --all] [--dry-run]` runs it later. The global plugin's
  `SessionStart` names the exact command, once a day, in a project it finds still doubled.

## [2.9.11] — 2026-10-18

### Changed

- **A filled-in handoff now ends in a question, not in a block to copy.** The `Stop` hook used to
  paste the whole resume prompt into the expensive session for the user to copy. It now writes the
  prompt to disk and asks the agent to offer, with a multiple-choice question, "Fresh session from
  the handoff" or "Keep going here". The answer is recorded with
  `handoff.mjs --resposta=sim|nao --sessao=<id>`. If the offer is lost the same way the fill-in
  request was (a turn ending on the desktop app's next-step box), the `UserPromptSubmit` hook
  repeats it once while there is no answer.
- **On yes, the new session starts from the right handoff and uses it up.** In the desktop app the
  agent starts the new session itself, telling it to run `handoff.mjs --retomar=<id>`, which prints
  that handoff and deletes it. In the terminal, `/clear` (or a new `claude` in the same folder) is
  enough: `SessionStart` loads the accepted handoff, only on `startup`/`clear`, never in the origin
  session, at most 2 h after the answer, and deletes it. The prompt file is still there to paste.
- **Handoffs carry their origin.** The file starts with a header (format version, origin session id,
  creation time, branch and commit), and the resume prompt names the session it came from.

### Fixed

- **Generated handoffs no longer pile up.** Unused ones are deleted after 7 days, at `SessionStart`;
  only the names the hook generates are touched.
- **The test suite no longer writes to the developer's Claude settings.** `tests/mcp.test.mjs` ran
  the global setup without its own `CLAUDE_CONFIG_DIR`, so it set the `context-tools` entry in
  `~/.claude/settings.json` to the test tag `v9.9.9`. With that tag the next plugin update could
  not move to the real release.

## [2.9.10] — 2026-10-16

### Fixed

- **The request to fill in the handoff now survives a lost `Stop` message.** When a turn ends on a
  tool that closes the turn (the desktop app's next-step box), Claude Code runs the `Stop` hook but
  drops its text: no extra turn, no delivery later (3 of 3 such cases in local transcripts, against
  492 of 492 delivered after an assistant message). The volatile block then stayed empty and the
  resume prompt never came. A new `UserPromptSubmit` hook (`handoff-lembrete.mjs`)
  repeats the request once, on the next prompt, only while the block is still empty; after that it
  stays silent. It is its own small script because it runs on every prompt: the common path reads
  one state file and exits, without loading the symbol index or the transcript.

## [2.9.9] — 2026-10-15

### Fixed

- **The Claude Code update now also recovers after a failed attempt.** A refused `marketplace add`
  leaves the plugin installed and the old tag in `extraKnownMarketplaces`, but the marketplace drops
  out of the list; 2.9.8 only moved the tag when the marketplace was listed, so the update kept
  failing. The tag is now moved before every `add`.

## [2.9.8] — 2026-10-15

### Fixed

- **Updating the plugin for Claude Code no longer stops at "Failed to add marketplace".** Recent
  Claude Code CLIs refuse to add the `context-tools` marketplace with a new tag while the
  `extraKnownMarketplaces` entry in `settings.json` still lists the previous one. The setup now
  moves that entry to the new tag first (only when it points to this repository), so the update
  goes through without removing the marketplace or uninstalling the plugin.

## [2.9.7] — 2026-10-15

### Changed

- **The short install command now installs for both Claude Code and Codex.** `npx -y
  github:fcoluiz/context-tools` (and `context-tools-setup-all --global` without `--target`) used to
  install only for the agents whose CLI was already on `PATH`, and stopped with an error when neither
  was: a machine with only one CLI ended up with only that agent. It now always targets both and
  installs the missing CLI with npm, as `--target=both` already did. For a single agent, use
  `--target=claude|codex` or that agent's own setup command.

## [2.9.6] — 2026-10-13

### Fixed

- **The agent could run a script without `node` and pop up a Windows "open with" dialog.** The skill
  tables and the hook hints abbreviate commands as `ct.mjs …` / `symbols.mjs …`; copied literally
  into PowerShell or cmd, a bare `.mjs` path is opened through its file association instead of being
  run, and Windows asks the user which app should open it. The skill now says, right after the prefix
  rules, to always run `node "<prefix>/ct.mjs" …` and never a `.mjs` file directly.
- **In Codex, every Bash `PostToolUse` hook showed as failed.** `grep-context.mjs` (PostToolUse) and
  `verify.mjs --session-start` were registered in the Codex hook manifests but missing from the
  allowlist in `scripts/codex-hook.mjs`, so the adapter exited with code 1 on every call and the
  grep context and session test-command line never ran under Codex. Both are now allowed, and a test
  checks that every script in the Codex manifests passes the allowlist.

## [2.9.5] — 2026-10-12

### Added

- **`ct snapshot` says whether git versions each map and document.** Every inventory item now has a
  `git` field: `tracked`, `ignored` (blocked by a `.gitignore`), `untracked`, or `null` outside a git
  repository. A context map that git does not version exists only on the machine that wrote it, so
  whoever clones the repository never gets it; a dashboard that aggregates several machines can now
  point at those maps. One `git ls-files` and one `git check-ignore` per folder, never per file.

## [2.9.4] — 2026-10-12

### Fixed

- **A Codex session could report a peak context larger than its own window.** When a `token_count`
  event came without `last_token_usage`, the peak fell back to the session's cumulative input total
  (hundreds of millions of tokens in a long session). Only the last request's input measures the
  window now; events without it are skipped. This affected the peak in `ct snapshot` and the session
  metrics shown in handoffs.

## [2.9.3] — 2026-10-12

### Fixed

- **`ct snapshot` left Codex sessions out.** It only looked in the Claude Code transcript folder, so a
  project worked on in Codex came out with no sessions (or only older Claude ones), even though the
  metrics reader already understood the Codex format. Codex rollouts under `$CODEX_HOME/sessions`
  are now matched by the folder in which each session was opened (read from the first line only) and
  merged with the Claude sessions, most recent first. `CONTEXT_TOOLS_CODEX_SESSIONS` points straight
  at that folder, as `CONTEXT_TOOLS_TRANSCRIPTS` does for Claude.

## [2.9.2] — 2026-10-12

### Fixed

- **A hook that only carried a notice could still reach the agent twice.** When two copies of the
  same hook (plugin + standalone install) ran in parallel and the output had a notice but no
  `additionalContext` (e.g. the "ai-context has no documents yet" line), the dedupe key was empty,
  so both copies emitted unless one happened to write its notice state first. The notice now counts
  toward the dedupe key; outputs without a notice keep the same key as before.
- **Test suite: intermittent cleanup failures.** Fixture repositories could fail `rmSync` with
  `ENOTEMPTY` while git's background auto-gc/maintenance was still writing `.git/objects/pack`.
  `npm test` now disables `gc.auto` and `maintenance.auto` for every git the tests run, and
  cleanups of git fixtures retry.

## [2.9.1] — 2026-10-12

### Changed

- **`ct ui` ranks better and helps narrow down.** A one-word query in a large project (a tax code
  that appears on hundreds of screens) listed five controls and "+400". Now the whole query as a
  phrase comes first, whole words before abbreviations, then shorter captions; when there are more
  matches than shown, the answer first counts them per form, and `--in=<form>` keeps only forms
  whose path contains that text. Only `ui` changed; `find`, `refs` and the hooks are untouched.

## [2.9.0] — 2026-10-12

### Added

- **`ct ui <text on screen>`: from the words the user sees to the code (Delphi).** "Where in the
  system do I enter X?" arrives with screen words, not a symbol name, and the screen text lives in
  form strings that `find`/`refs` skip on purpose. `ui` searches captions, hints, texts, display
  labels and list items of `.dfm`/`.fmx` forms (`#NNN` escapes decoded, accents and case ignored,
  abbreviations accepted, words on no screen dropped and named), follows a label's `FocusControl` or
  takes the nearest control and marks it *likely*, and answers with the place on screen (form › tab ›
  group), data field, events and the lines of the unit that use the control, with their method.
- **`refs --strings`.** Also lists the mentions inside comments and strings, apart from the uses,
  with function and line text — where a Delphi database field name (`FieldByName('X')`, SQL) lives.
  Without the flag the answer is the same as before; its count line now points to the flag. The MCP
  `references` tool takes `strings: true`.

## [2.8.1] — 2026-10-12

### Added

- **`ct snapshot` sessions carry token totals and the model.** Each session now has `tokens`
  (`input`, `output`, `cacheRead`, `cacheWrite`) and `model` (the id with most answers), enough to
  estimate cost with your own price table. Claude Code writes one transcript line per answer block,
  all with the same usage, so totals count each message id once. Still only numbers and an id, never
  text; the schema stays `context-tools/snapshot@1` (fields added, none changed).

## [2.8.0] — 2026-10-12

### Added

- **`ct snapshot`: the project as versioned JSON** (`context-tools/snapshot@1`), for CI, your own
  scripts or a dashboard that aggregates projects and machines. It carries the `health` summary, the
  state of each context map and operational document (path and fresh/stale, never the content), the
  repositories (GitHub `owner/repo`, branch, `HEAD`, with any token removed from the remote URL), the
  numbers of recent Claude Code sessions (messages, peak context, prefix rewrites, duration — never
  transcript text) and an anonymous machine id (a random UUID in `~/.context-tools/machine-id`). It
  only prints; nothing is sent. A test seeds markers in code, maps, prompts and answers and checks
  none reaches the output. `health.mjs` now exports `buildReport`, with an optional per-item status
  callback, so the snapshot does not run the freshness check twice.

## [2.7.7] — 2026-10-12

### Added

- **Outcome round 7: compared with five other tools.** read-once, Serena, codebase-memory-mcp,
  token-savior and context-os, each set up the way its installer leaves Claude Code, on the same cases
  with Haiku 4.5. Reading and navigation: context-tools solved 21/22 at −26% against the agent alone,
  the most accurate and cheapest of those that got the answers right. Bug fixes: 12/12 at −11%;
  context-os was cheaper (−45%, 11/12) thanks to the response rules in the CLAUDE.md it writes, which
  cost it accuracy on questions (16/22). The MCP-based tools were barely called and came out 25–46%
  more expensive than the agent alone on bug fixes
  ([report](docs/benchmarks/outcome-round7-2026-10-12.pt-BR.md)).
- **Outcome harness: other tools as arms.** `--arms-file` declares each arm the way a tool's installer
  would set it up — plugin dir, settings with hooks, MCP config, env, extra allowed tools, per-copy
  `prepare` commands, setting sources — with per-run `{copy}`/`{run}` placeholders so no state leaks
  between runs or into the user's configuration ([example](docs/benchmarks/outcome/arms.example.json)).
  `context-tools` is accepted as the name of the `with` arm.
- **Outcome harness: what any tool's hooks injected.** `--include-hook-events` puts every hook response
  in the trace; `injected` in `results.json` and the report's "median hook chars" now measure it the
  same way for every arm, not only for context-tools.
- **README: what is proven, what is a signal, what is still a hypothesis.** The project's claims
  sorted by the evidence behind them, in both languages — measured with raw data, pointing one way
  but not settled, or what the design is for with no benchmark yet (knowledge across sessions, large
  private codebases, teams).

### Changed

- **`SessionStart` says nothing to the agent when there is nothing to read.** With no context map and
  no `ai-context` document yet, the model used to get "no context maps were found" and "no documents
  yet; created ai-context/…" — about 1,400 characters, and a turn spent exploring the new folder
  (outcome round 7). Now its context gets nothing; the notice about creating a map or document still
  goes to the user (as `systemMessage` in Codex), and `autoInit` still creates the structure.
- **The test-command line adds how to verify:** "Verify a change once; no scratch test files in the
  repo." In round 7 the agent alone, fixing a bug, ran the suite to explore and wrote throwaway test
  files; the tool that told it not to was 45% cheaper on bug fixes. Only the working rule was taken —
  not the "ultra-concise answers" rule, which cost that tool accuracy on questions.

### Fixed

- **Outcome harness: a run is no longer lost when its copy cannot be removed.** On Windows a process a
  tool leaves running (a language server) can hold files in the copy, and the `EPERM` from the cleanup
  discarded the run's result and stopped its worker, leaving later runs unstarted. The cleanup now
  retries and, if it still fails, records `cleanup` in the result and moves on.

## [2.7.6] — 2026-10-11

### Added

- **Outcome round 6: independent validation.** Three new bugs in two repositories the plugin had
  never run on (js-yaml 4.1.0, commander.js v15), cases written before any run, both arms: every task
  solved in both, and with the plugin Sonnet 5 was 36% cheaper and Haiku 4.5 34% cheaper — the
  opposite of round 5's +19% on Haiku, after the changes that round's hook log motivated. Two rows in
  the README table ([report](docs/benchmarks/outcome-round6-2026-10-11.pt-BR.md)).
- **Outcome harness: parallel runs and a local mirror.** `--parallel=N` runs N independent runs at
  once — same cost, a fraction of the time (4 runs in 27 s, mirror included) — with results kept in
  the plan's order. A remote repository is mirrored once and each run clones from the mirror at the
  same commit, instead of cloning from GitHub every time (10–20 s of each ~70 s run).
- **Outcome harness: an injected bug no longer shows in git history.** The bug was committed as
  "benchmark baseline" on top of the upstream history, so `git log -p` showed the exact line that
  broke; in the independent validation, Haiku found it that way in 8 of 20 runs (both arms). A case
  with `setup` now starts from a single snapshot commit, with no origin to compare against;
  `"history": "keep"` keeps the old behavior.
- **Install or update with one short command.** `npx -y github:fcoluiz/context-tools` installs or
  updates context-tools for every agent on the machine, for the user, without questions — the same
  as `context-tools-setup-all --global --yes`, which still works. Flags add to it: `--target=…`,
  `--mcp`, `--dry-run`; `--project <dir>` sets up one project instead. The session-start notice
  of a newer release now shows this command. The MCP server stays off by default: in every measured
  round the value came from the hooks, and its tool definitions cost ~500 tokens per request.
- **Outcome round 5b: where Haiku's extra cost came from.** The with-plugin arm of round 5's bug
  fixes, rerun twice with the hook log: the evidence pack before a Grep was the largest injection
  (3,200 characters, mostly noise), and the dependency note cut `npm test`/`npm install` attempts
  from 38 to 23. With both changes the arm cost $1.48 against $1.66 without the plugin, but the drop
  came from cases where the pack barely fired — variance, recorded as such; the README row stays.
  A rerun of round 4's reading questions on Haiku with these changes solved 53/55, as before
  ([report](docs/benchmarks/outcome-round5b-2026-10-11.pt-BR.md)).
- **Outcome harness: a path the agent made up is still anonymized.** Any path ending in the
  temporary copy's unique name becomes `<copy>`, even in a spelling that does not exist on disk.

### Fixed

- **The installer runs when npm calls it through a symlink.** On Linux and macOS, an npm bin is a
  symlink, and so is a package npm links from a local folder; the installers compared `argv[1]` with
  their own path without resolving it, and exited without doing anything. They now use the same
  real-path check as the other scripts.
- **The evidence pack before a Grep no longer fills its budget with noise.** When a searched name
  has an exact definition, the `PreToolUse` pack now lists the real definitions, one line for the
  files that only import the name (`const compare = require('./compare')`, `import … from`), and one
  line of similar names; the outline of a same-named file and the textual matches — which the Grep
  returns right after — are left out, and the block is cut at a line end. In a rerun of round 5's
  bug fixes, the pack for `compare` in node-semver hit the 3,200-character cap with 6 imports
  counted as exact definitions and 24 partial ones; it is now 609 characters, with the import count
  complete (12 files). `context-pack.mjs` on the command line is unchanged.
- **A test name is no longer "the definition" before a Grep.** When nothing is named exactly like
  the searched term, test cases whose name merely contains it (`E2E: PreToolUse answers …`) are
  dropped from the `PreToolUse` answer; if nothing else is left, the hook stays quiet and the Grep
  answers. Test cases no longer get a "same file, similar name" line listing the other tests in the
  file. `symbols.mjs` on the command line still finds tests; configuration keys still count.

## [2.7.5] — 2026-10-11

### Added

- **The SessionStart test line says when the tests cannot run yet.** When a JavaScript project
  declares dependencies and none are installed (no `node_modules` up to the repository root, no Yarn
  PnP), the line adds that `npm test` will fail until `npm install` (or the project's package
  manager), and that a change can be checked by running the code directly. In round 5 of the outcome
  benchmark, agents in both arms spent turns on `npm test` and `npm install` in a copy without
  dependencies, while the line said "npm test (runs `tap`)" as if it would work.
- **Outcome harness: what the hooks injected, per run.** `claude -p`'s `stream-json` does not show
  what PreToolUse/PostToolUse hooks add to the context. With `CONTEXT_TOOLS_HOOK_LOG=<file>`, every
  hook output is appended to that file as one JSON line; the harness sets it per run
  (`<case>.<arm>.<rep>.hooks.jsonl`, outside the copy) and records in `results.json` how many outputs
  each hook emitted and how many characters — the text stays in the raw log only.

## [2.7.4] — 2026-10-11

### Added

- **Outcome round 5: bug fixes on held-out cases.** Three bugs injected into node-semver
  (`docs/benchmarks/outcome/semver-bugs.mjs`, one exact match required; the fix is checked by
  running the library) and one question, on Sonnet 5 and Haiku 4.5. Everyone solved everything;
  Sonnet was 23% cheaper with the plugin, Haiku 19% more expensive — the first row where the plugin
  costs more, recorded as it is in the README table
  ([report](docs/benchmarks/outcome-round5-2026-10-11.pt-BR.md)).

### Fixed

- **A call is no longer a method in JS/TS files that have a class.** Any indented `name(` was
  taken as a method declaration, so `debug('tilde', comp)` inside `const replaceTilde = (…) => {`
  (node-semver) became a "method" `debug()` — and outline, `refs` and the Grep context reported the
  following lines as being in `debug()` instead of `replaceTilde`. A method now needs its
  declaration shape after the parameter list closes: `) {`, `): Type {`, `) {}`, or a bodiless TS
  signature `): Type;` (overloads, interfaces), across lines when the signature wraps; a callback
  opened inside the parentheses (`foo(x, () => {`) is a call. Measured by set diff of every
  symbol: node-semver −31 (all `debug()`), zod −81 (all calls), this repository −5 (test fixture
  text), nothing added.

## [2.7.3] — 2026-10-10

### Added

- **Qualified searches no longer hide the calls inside the class.** Before a Grep (or `rg`/`grep`)
  for `Prefix.name` — `DateTimeUtils\.EnsureDateTime`, `util.cleanRegex`, `Class.method(` — the
  `PreToolUse` hook reads the file that defines `name` and lists the bare calls to it there, written
  without the prefix, each with the method that contains it, saying they are callers too. In round 3
  of the outcome benchmark, Haiku searched by the qualified name and missed the 4 calls made from
  inside `DateTimeUtils` (1/5 with and without the plugin); with the hint, 4/5. The first wording
  only said those calls "will not appear in this search", and Haiku, which did receive it, still left
  them out (0/5) — so the hint now says they call it too
  ([round 4](docs/benchmarks/outcome-round4-2026-10-10.pt-BR.md)). `value.ToString()` on another
  object does not count, `self.`/`this.` do not trigger it, comments and strings are ignored.
- **README: round 4.** With 2.7.3, Sonnet 5 solved 25/25 of the held-out cases (21/25 without the
  plugin, 30% cheaper) and Haiku 4.5 53/55 (48/55 without, 18% cheaper).

### Added

- **Measured results in the README.** A short table of the three outcome rounds — including a
  held-out round on cases the plugin was never tuned on (TypeScript and Python) and a round on
  Haiku 4.5 — with what it does not show yet, linking to the reports and the raw data of every run
  ([round 3](docs/benchmarks/outcome-round3-2026-10-10.pt-BR.md)).
- **Outcome harness: other models and resumable rounds.** Each result records the model that
  answered (`--model=haiku` runs a round on Haiku); `--resume` reuses the valid runs of a previous
  `results.json` and runs only what is missing.

### Fixed

- **A usage limit no longer counts as a wrong answer.** On HTTP 429 the CLI returns `is_error` with
  subtype "success", zero cost and the notice as the answer; the harness scored it as "not solved",
  which produced false 0/5 rows mid-round. It now stops the round like any run without a model call.
- **`results.json` is safe to publish as written.** The temporary copy becomes `<copy>` and the
  user's home `<home>` in every spelling an agent may produce (`\`, `/`, escaped, Git Bash, and the
  dash-encoded Claude Code transcript folder).

## [2.7.2] — 2026-10-10

### Fixed

- **The Grep context no longer stops silently.** It annotated the first 8 files and said nothing
  about the rest; in the second outcome round
  ([report](docs/benchmarks/outcome-round2-2026-10-10.pt-BR.md)), a "who calls X" Grep over 11 files
  left out the one holding 4 of the 13 callers, and a run gave exactly that incomplete list. Now up
  to 20 files, production code before tests, and any file left out is named as not annotated. When
  it fits in the budget (2,000 characters), each symbol also carries its declaration line, so
  overloads come with their parameters. Same two cases, with the plugin, 5 runs each: 5/5 and 5/5,
  2–3 turns, against 3/5 and 5/5 with up to 10 turns before.

## [2.7.1] — 2026-10-10

What the first outcome benchmark showed, fixed
([report](docs/benchmarks/outcome-pilot-2026-10-09.pt-BR.md)): 22 runs, with the plugin 10/11 solved
and without it 11/11. In the traces, the agent never called the skill or `ct.mjs` — everything the
plugin delivered came through hooks — so the fixes are in the hooks.

### Added

- **Where each Grep match falls.** A `PostToolUse` hook (`grep-context.mjs`) follows a Grep, or a
  `grep`/`rg` command, that returned line numbers, and names the function, method or class each line
  falls in, with its range: `JsonReader.cs: 356-359 JsonReader.Push() (337-362)`. Grep shows
  `356: if (_maxDepth …` without the method around it, and in read-only questions the agent often
  answers after one Grep: the one failure of the benchmark named `SetToken` for a check that lives
  in `Push`. Reads only the files that matched (no index), at most 1,200 characters, silent without
  line numbers or a parser for the file.
- **The test command at session start.** `verify.mjs --session-start` adds one line (~30 tokens)
  with the project's test command, what `npm test` actually runs, and how to run one test file when
  the runner tells (`node --test <file>`, `npx vitest run <file>`, `pytest <file>::<test>`, …). In
  the benchmark's fix case, agents spent 3 to 8 turns finding this out. Silent when no command is
  detectable or `verify.enabled` is false.
- **The outcome benchmark records what the agent did.** `benchmark-outcome.mjs` now reads the CLI's
  `stream-json` output, stores each run's transcript next to `results.json`, and lists the tools each
  run called — without it, a wrong answer could not tell "did not look" from "looked and misread".

### Changed

- **No "read the index" for an empty index.** While `ai-context/` holds only its index, the
  `SessionStart` note says there is nothing to read yet instead of asking the agent to read it
  before exploring.
- **Evidence pack order.** Definitions come production code first, then tests (including a .NET
  `*.Tests` project), and exact names before partial ones. In index order, `MaxDepth` put test
  methods and a similarly named constant among the properties — the constant the benchmark's wrong
  answer named as the source of the default.

## [2.7.0] — 2026-10-09

Find, remember, verify: who uses a symbol and what is at stake before changing it, a first-minute
panorama, C#/Java/PHP, a drift check for pull requests, a knowledge-freshness score, an optional MCP
server, an open spec for verifiable knowledge and an outcome benchmark harness — with a skill 59%
shorter.

### Added

- **C#, Java and PHP in the index and the outline.** `symbols` and `outline` now read `.cs`, `.java`
  and `.php`: types, methods (labeled with their class, found by the bare name), constructors,
  properties, events, delegates and constants. The three share one engine that tracks braces, so
  declarations are only looked for directly inside a type — a call in a method body never becomes a
  definition — and a symbol ends at the brace that closes it. Checked against nine third-party
  projects (Newtonsoft.Json, serilog, Dapper, gson, commons-lang, jsoup, monolog, guzzle, Slim):
  2,907 files, 45,615 symbols, zero at the wrong line; the verification caught a C# verbatim string
  starting with `@"""` that hid every later method and Java type annotations that hid annotated
  methods. The three languages also count as code for maps, coupling and the verification note, which
  now knows `dotnet test`, `composer test` and `vendor/bin/phpunit`; `providers.mjs` suggests
  csharp-ls, jdtls and intelephense.
- **`refs.mjs`: who uses X, and from which function.** The uses of a name outside its definition,
  grouped by file, each labeled with the function or method that contains it. Comments and string
  literals are dropped with each language's own stripper and counted apart; Delphi forms are scanned
  for event wiring. By name, not by type, and the answer says so.
- **`impact.mjs`: what is at stake before a change.** For a symbol or a file, one budgeted briefing
  with its uses, what historically changes together with it (git, directional), the related tests and
  test command, and the context maps and `ai-context` documents that cite it, with whether the source
  they reviewed is still today's. On demand only: no hook calls it.
- **`ct.mjs`: one entry point, short verbs.** `ct.mjs find|refs|impact|outline|overview|pack|coupling|
  why|verify|docs|ack|check|health|handoff|…` runs the same script with the same arguments, in the
  same Node process. Every script keeps working on its own.
- **`overview.mjs`: the first-minute panorama.** Where the code is, the most changed files of the last
  six months (marked when a map or document covers them), files too large to read whole, the
  strongest co-changes, the test command and how much is written down — from the code and git only.
  The `SessionStart` note for an empty `ai-context/` points to it.

- **Knowledge drift check for pull requests.** `drift-check.mjs --base=<ref>` (or `ct.mjs drift`) lists
  every context map or live `ai-context` document whose cited source changed in the diff without a
  recorded review — the fingerprint `ack` writes into the file, the only proof that holds in CI. A
  composite GitHub Action (`uses: fcoluiz/context-tools@<tag>`) annotates the pull request and writes a
  job summary; `strict` fails the job. When the diff cannot be computed it exits with 2, never 0.
- **"Knowledge up to date" as a number.** `health.mjs` now opens with the share of verifiable maps and
  documents whose sources are unchanged since their review, and the trend of the maps' share over
  recent sessions (one local sample per `SessionStart`, no paths or names stored). Documents that are
  historical, manual or cite no source are counted apart instead of inflating the score.

- **Optional MCP server.** `mcp-server.mjs` (or `ct.mjs mcp`) speaks MCP over stdio with five read-only
  tools — `find_symbol`, `references`, `impact`, `outline`, `overview` — that return the same answers
  as the commands from a long-lived process. Off by default: its tool definitions add ~2,000
  characters to every request of a client that loads them (ceiling under test). `setup --mcp` copies
  the scripts to `~/.context-tools/runtime` and registers it with `claude mcp add` / `codex mcp add`;
  later updates refresh that copy, `--remove-mcp` unregisters it, and `status` reports it. Checked
  against the real Claude Code CLI (`claude mcp get` reports it connected).
- **An open spec for verifiable knowledge.** `docs/spec/knowledge-format.md` (with a JSON Schema)
  specifies, independently of this tool, how a context map or operational document records the
  per-source SHA-256 fingerprints it was reviewed against, how CRLF is normalized, how the aggregate
  digest is built and who may write them. Tests derive from the code: every field the readers parse
  must be in the schema, and a fingerprint computed by the written rule must equal the implementation's.
- **Outcome benchmark harness.** `benchmark-outcome.mjs` runs the same task with a real agent
  (`claude -p`) with and without the plugin, on clean copies, and checks the result objectively —
  solved or not, cost, turns, context tokens. Both arms exclude the user's plugins, hooks and MCP
  servers; per-run and total cost caps; it refuses to start without a logged-in CLI and stops at the
  first run that made no model call. A three-case pilot ships in `docs/benchmarks/outcome/`.

### Fixed

- **Arguments with quotes reached the agent CLIs with literal quotes on Windows.** The setup ran
  `cmd /s /c` without verbatim arguments, so Node re-escaped the quotes `quoteCmd` added; any path
  with a backslash or a space arrived as `"C:…"`. No argument needed quotes before the MCP path.
- **`isMain` compares real paths.** An npm bin on Linux/macOS is a symlink, so a script started
  through it did not recognize itself as the entry point.

### Changed

- **The skill is 59% shorter.** It now uses the `ct.mjs` verbs and drops internals the agent does not
  act on: 16,873 → ~6,900 characters, paid each time the skill loads; the description, paid on every
  prompt, went from 427 to 387. The test ceilings went down with it (7,600 and 420).
- **Positioning.** README and manifests now lead with what the tool is for: project knowledge that
  does not rot — find, remember, verify.

## [2.6.0] — 2026-10-09

A project can name its own throwaway folders with `ignoreDirs`, so copies and prototypes stop
coming back as definitions.

### Added

- **`ignoreDirs`: a project can name its own throwaway folders.** `"ignoreDirs": ["prototypes",
  "old-copies"]` in `context-tools.json` drops those folders, at any depth and case-insensitively,
  from the index, the answer before `grep`, the context pack, documentation checks and the read-only
  session suggestion. Prototypes and copies of a unit used to come back as exact definitions next to
  the real one, contradicting projects whose own workflow excludes them. Folder names only; nothing is
  guessed. A workspace folder listed there is also no longer treated as a repository.

## [2.5.0] — 2026-10-09

Investigations that only read code can now be saved by saying "save this to context", installs say
when a newer release is out, reviews are recorded with `ack.mjs`, and every `Stop` note has a ceiling.

### Added

- **`ack.mjs`: record a review without copying hashes.** `ack.mjs <map-or-doc.md>` computes and writes
  `source_fingerprints`, `source_digest` and the review date after the agent checked the content,
  reusing the byte-preserving writer of the Codex review queue (it revalidates the sources right
  before saving and refuses if the document changed meanwhile).
- **Context budget under test** (`tests/orcamento.test.mjs`): the skill description and the
  CLAUDE.md/AGENTS.md block (paid on every prompt), the skill body, and the `SessionStart` notes of a
  typical project each have a ceiling slightly above today's size, so growing them is a decision.
- **Suggestion to record read-only investigations.** A session that answered a question by reading
  code — no code edits, at least 3 files in 2+ folders with no context map or `ai-context` document —
  now gets one line at `Stop` suggesting the user ask for the flow to be recorded. Before, the Stop
  review only looked at edits, so the next session redid the whole investigation. It works the same
  for Claude and Codex, offline, from the transcript the host already writes; it reads only the bytes
  added since the previous `Stop`, shows at most once per session and never writes maps or documents.
  Turn it off with `"documentation": { "captureHint": false }`.
- **"Save this to context" ("registre no contexto").** The user no longer needs to name a folder or a
  document type. The skill now tells the agent to pick the type from what the conversation
  investigated (flow → feature, screen, database, integration, decision), update an existing
  document before creating one, add it to the index and show what was recorded. The `Stop`
  suggestion asks for exactly that phrase.
- **New-release notice.** A session start now tells the user — not the agent — when a newer release
  is out, with the exact update command (global for the plugin, per project for standalone
  installs). Installations fell behind silently: a Claude marketplace added with a pinned `ref`
  never sees a new tag, so the host's own update could not help. The hook never waits for the
  network: it reads `~/.context-tools/update-check.json`, and when that is older than 24 h a
  detached `git ls-remote --tags` refreshes it for the next session. Shown once per new version and
  again after 7 days if still not updated. Installs older than this release cannot show it; update
  them once by hand.

### Changed

- **Stale map/doc notes on Claude no longer carry SHA-256 JSON.** The largest part of the note was
  64-hex hashes for the model to paste into frontmatter — pure transcription, where it errs. The note
  now names the document, the changed sources and the `ack.mjs` command. Codex keeps the format its
  automatic review queue consumes.
- **Every `Stop` note has a ceiling (900 characters).** Overflow is cut at a line end with a pointer
  to `health.mjs`, where the backlog belongs; the handoff resume prompt is exempt.
- **One network call.** The README and SECURITY.md no longer say the hooks make no network calls:
  the release check above is the exception. It sends nothing about the project, runs at most once a
  day per machine, is skipped in CI, and is turned off with `"updateCheck": false` or
  `CONTEXT_TOOLS_UPDATE_CHECK=0`.

### Fixed

- **Delphi IDE backup copies showed up as definitions.** Files under `__history/` and
  `__recovery/` were indexed, so a symbol lookup returned the backup next to the real unit as an
  exact definition (seen in the Delphi benchmark of 2026-08-07 and again in real use). Both folders
  are now ignored, like `node_modules`.

## [2.4.0] — 2026-10-08

Searches typed in Claude's terminal reach the index, end-of-session notes are shorter, hooks no
longer run twice after moving to the plugin, and health reports whether index answers were used.

### Added

- **`grep`/`rg` typed in Claude's Bash reach the index.** The symbol answer already preceded the
  Grep tool and Codex shell searches; Claude agents that search through Bash bypassed it. A
  `PreToolUse` Bash group now runs `pre-tool.mjs` only for `Bash(grep *)` and `Bash(rg *)` (the
  hook `if` filter), so other Bash commands pay nothing.
- **Did the agent use the answer?** The `PreToolUse` hook notes which files it pointed to; on
  Claude, the `Stop` hook checks the transcript for a Read or edit of one of them within the next 6
  tool calls and records only the verdict. `health.mjs` shows "answers used: X/Y" — correlation,
  not cause; Codex answers expire unjudged.

### Changed

- **Shorter `Stop` notes.** On Claude every `Stop` note makes the model take one more turn, so its
  length is paid again in every following message. The session-cost notice and its handoff request
  went from ~800 to ~330 characters, the verification note from four lines to three, and the
  "code with no map" header was trimmed — same facts, same actions.

### Fixed

- **Hooks running twice on Claude after moving from standalone to the plugin.** The guided setup
  now removes the hooks a previous `install.mjs` wrote into `.claude/settings.json` (only those —
  user hooks stay), as it already did for Codex, and `status`/`doctor` report the duplication.
- **The standalone installer kept one hook group per event.** A second `PreToolUse` group would
  have silently replaced the first; groups and their `if` filters are now copied as declared.

## [2.3.0] — 2026-10-08

Each hook message reaches the agent once, the end of a session notes code left untested, and SQL
schemas are searchable like code.

### Added

- **Each hook message is delivered once.** When the plugin and a standalone copy (or two
  registrations of the same hook) are active together, every `SessionStart`/`Stop` note reached
  the agent twice — double tokens on every session and a repeated notice in the chat. Hook output now
  goes through `lib/hook-output.mjs`, which claims each (event, session, text) atomically for 90 s;
  the parallel copy stays silent. A legitimate repeat after `/compact` or `/clear` still arrives.
  `CONTEXT_TOOLS_HOOK_DEDUPE=0` turns it off.
- **Verification loop: `verify.mjs`.** `verify.mjs <file>…` lists the tests related to a file (same
  name or importing it, always labelled as a hint, not proof of coverage) and the project's test
  command (`package.json`, pytest, Go, Cargo, Maven, Gradle, or `"verify": {"command": "…"}`). On
  Claude, a `Stop` hook reads the session transcript and, **once per session**, notes code edited
  after the last test run. It never runs tests, never blocks, and stays silent in projects without a
  detectable test setup, for documentation-only edits, and on Codex (whose rollout format is not
  stable enough to read the edit → command order). `"verify": {"enabled": false}` disables it.
- **SQL in the symbol index.** `.sql` files now yield tables, columns (`CREATE TABLE` and
  `ALTER TABLE … ADD`), views, procedures, functions, triggers, indexes, sequences/generators and
  domains — the "database column" blind spot, for schemas kept in scripts or migrations. SQL is
  **index-only**: editing a migration does not count as code for context maps, coupling or the Codex
  automatic review, so it adds no warnings and no model calls. Files above 8 MB (data dumps) are
  skipped.
- **Latency budget under test.** The `PreToolUse` hook, which runs on every search, may only import
  `roots` and `hook-output` at the top; anything heavier must stay behind the lazy `import()`.

### Fixed

- **Windows paths in model-facing text lost every `\s`.** `sanitizeModelText` collapsed whitespace
  with `/\\s+/`, which matches the literal text `\s` instead of whitespace: `C:\proj\scripts\a.mjs`
  reached the agent as `C:\proj cripts\a.mjs` in handoffs and resume prompts, and tabs/newlines were
  never collapsed.

## [2.2.0] — 2026-10-08

One command installs or updates context-tools for every agent you use, and updating the Claude
plugin through the setup actually updates it.

### Added

- **One command to install or update globally:** `context-tools-setup-all --global --yes`. It
  covers every agent whose CLI is installed (Claude Code in the `user` scope, Codex globally),
  never installs a CLI you do not use, and writes nothing into the folder it runs from.

### Fixed

- **The guided setup never updated the Claude plugin.** `claude plugin install` on an installed
  plugin only answers "already installed"; the setup now runs `claude plugin update` in that case.
- **The setup could not see an installed Claude plugin.** `claude plugin list --json` returns a
  top-level array and the parser only looked for an object, so every run reinstalled from scratch.
- **Windows with the native Claude Code installer.** The setup called `claude.cmd`, which only the
  npm install provides; it now lets `cmd.exe` resolve `claude.exe` or `claude.cmd`.

## [2.1.0] — 2026-10-08

The guided setup now speaks your language, maps stay fresh across operating systems, and git
projects reached through a path alias are recognized again.

### Added

- **Cross-file invariants under test** (`tests/invariantes.test.mjs`): the version declared in the
  four places that declare it; key parity across the language catalogs (the `makeT` fallback would
  otherwise hide a missing key by answering in English); every tool the Claude hooks run having a
  Codex counterpart, with the plugin and standalone Codex manifests identical; and the deliberate
  `PreToolUse` matcher split (`Grep` on Claude, `Bash` on Codex, which exposes no Grep tool).

### Changed

- **The guided setup speaks the configured language.** Its messages were hardcoded in Portuguese;
  they now follow the same chain as every other tool — `CONTEXT_TOOLS_LANG`, then `lang` in
  `context-tools.json`, then the system locale, defaulting to English. Only the wording changed; no
  flag, command, or exit code did. The launchers' own messages are in English.

### Removed

- **Eight redundant launchers.** `setup-claude.{bat,ps1,sh,command}` and
  `setup-codex.{bat,ps1,sh,command}` differed from the `setup.*` family by two tokens each. Every
  launcher forwards its arguments, so `setup.bat --target=codex` does what `setup-codex.bat` did;
  without `--target` it asks, or detects the agent from the project. The `setup-claude.mjs` /
  `setup-codex.mjs` utilities and the `context-tools-setup` / `context-tools-setup-claude` npx entry
  points are unchanged.

### Fixed

- **A git repository reached through a path alias is no longer treated as "no git".** `isGitRepo`
  compared `git rev-parse --show-toplevel` (which Git returns fully resolved) with the raw directory
  string. When the project path went through a symlink, junction or 8.3 short name — macOS
  `/var/...` vs `/private/var/...`, Windows `C:\Users\RUNNER~1\...` — the comparison failed, the
  project was taken as having no repository, and hooks stayed silent or fell back to mtime. Both
  sides are now canonicalized with `fs.realpathSync.native`. This is what kept the macOS and Windows
  CI jobs red (21 failing tests); reproduced locally by pointing `TEMP` at a junction. Regression
  test in `tests/comportamento.test.mjs`.
- **Context maps and documents no longer look stale on another operating system.** Source
  fingerprints hashed the bytes on disk, so with `core.autocrlf` the same file hashed differently on
  Windows (CRLF) and on Linux/macOS (LF): a map reviewed on one system showed as stale on the other.
  Text is now normalized to LF before hashing (files containing a NUL byte are treated as binary
  and hashed as is). Fingerprints and digests written by earlier versions keep matching as long as
  the content is the same, so upgrading does not mark anything stale. The local fingerprint cache
  (`.source-fingerprints.json`) moves to format 2; the old one is discarded and rebuilt.

## [2.0.0] — 2026-10-08

First public release. The code is the same as 1.23.0; what changes is where it lives and under what
terms.

### Changed

- **Open source under the MIT License.** The previous proprietary license is gone.
- **New repository: `fcoluiz/context-tools`.** The name no longer implies a single agent. The setup
  utility, launchers and both marketplaces point at the new address.
- **Marketplaces renamed.** Claude: `context-tools` (was `luiz-context-tools`); Codex:
  `context-tools-codex` (was `context-tools-team`). The plugin is now installed as
  `context-tools@context-tools` on Claude.
- **The documented Claude marketplace command works.** It used `--ref vX.Y.Z`, which the Claude CLI
  rejects; the tag now goes in the source, `fcoluiz/context-tools@vX.Y.Z`, as the setup utility
  already did.
- **The README is a short front page**; the complete reference moved to `docs/reference.md` and
  `docs/reference.pt-BR.md`. Benchmarks moved to `docs/benchmarks/`, anonymized.
- **The controlled benchmark reads its gold set from a file** (`--cases=<file>`, default
  `docs/benchmarks/cases.local.json`, ignored by git) instead of carrying it in the source. An
  example that runs against this repository is in `docs/benchmarks/cases.example.json`.

### Fixed

- **State files that could end up in `git status`.** `.claude/.gitignore`, which the installer
  replicates into every project, did not cover `.context-maps-session-notice.json`,
  `.documentation-session-notice.json`, `.codex-auto-review-state.json`, `.session-write-journal/`,
  or the `*.tmp`/`*.lock` files written during atomic updates.
- **The `.sh` and `.command` launchers were not executable** in the repository, so a macOS
  double-click on `setup.command` failed.

### Added

- `SECURITY.md`, `CODE_OF_CONDUCT.md`, issue and pull request templates, and Dependabot for the
  GitHub Actions versions.
- The guided setup warns when the pre-2.0 marketplace is still configured, with the exact command
  to remove it, so hooks do not run twice.

### Migrating from 1.x

Remove the old marketplace and install from the new one:

```bash
claude plugin marketplace remove luiz-context-tools --scope project
claude plugin marketplace add fcoluiz/context-tools@v2.0.0 --scope project
claude plugin install context-tools@context-tools --scope project

codex plugin marketplace remove context-tools-team
codex plugin marketplace add fcoluiz/context-tools --ref v2.0.0
```

Earlier entries mention commit hashes from the private development history; those commits are not
part of this repository.

## [1.23.0] — 2026-10-07

### Changed

- Diário do Codex por último autor confirmado, turno e época de abertura. Sessões antigas e
  reverts não recuperam autoria; edições sobrepostas ficam sem atribuição presumida.
- Fila por documento e revisão exata, independente de prompt, ordem e tamanho dos lotes.
  Conclusão exige evidência; silêncio não resolve itens e pendências incompletas ficam adiadas.
- `review.mjs` consulta, confirma por revisão, adia e permite nova tentativa solicitada.
  Helper preserva encoding e revalida fontes, referências e documento antes da gravação mecânica.
- Digest com fingerprints completos é sincronizado offline. Prompts usam itens completos e
  referência CLI para manifestos extensos, sem cortar JSON.
- Políticas live/historical/manual, fontes explícitas e dependências por rótulos exatos do outline.
  Escopos inválidos ou sem suporte voltam à verificação do arquivo e aparecem na saúde.
- Stop sem fontes atribuídas termina antes da varredura; coletores compartilham cache de hash.
  Telemetria, candidatos, fingerprints e fila serializam alterações de estado.
- Bash pode declarar alvos com `tracked-edit.mjs`, inclusive extraRepos configurados.
- Setup global não recria standalone. Diagnóstico mostra fila, falhas, ausência de diário e
  confiança de hooks não verificada; habilitação não é prova de confiança.

### Verification

- Cenários de 20 chats, reverts, sobreposição, revisão parcial, escrita ANSI declarada,
  UTF-8/BOM/UTF-16, manifestos extensos e reivindicação concorrente.
  Verificação local Windows não substitui a matriz CI Linux/macOS e Node 18/22.

## [1.22.0] — 2026-10-07

### Changed

- A revisão automática do Codex agora reivindica cada conjunto de achados uma vez por projeto,
  mesmo quando hashes de fontes mudam entre sessões. A reivindicação usa lock atômico, expira após
  90 dias sem recorrência e é removida quando a continuação que a originou conclui sem pendências.

## [1.21.1] — 2026-10-06

### Fixed

- Sincronizada a versão do manifesto `.codex-plugin/plugin.json` com a versão do pacote para que a
  instalação global do Codex anuncie a release correta.

## [1.21.0] — 2026-10-06

### Changed

- O `Stop` Codex agora atribui mapas/documentos aos arquivos observados nos eventos explícitos de
  edição da própria sessão e valida o hash atual antes de revisar. Escritas sem caminho explícito
  seguem no relatório global/manual; o hook não usa o diff compartilhado para adivinhar autoria.
- O `coupling` sem Git no Codex usa a mesma cesta de arquivos atribuídos à sessão.
- Em projetos Codex sem Git, `SessionStart` deixa de enumerar o workspace inteiro para montar um
  snapshot que o `Stop` não usa; o relatório de saúde mostra contagens e limites do diário local.

## [1.20.1] — 2026-10-05

### Fixed

- Corrigida a referência de versão no catálogo do marketplace Codex para que uma instalação pela
  release use a mesma versão indicada pelo plugin.

## [1.20.0] — 2026-10-05

### Added

- Diagnóstico local de por que um arquivo aciona ou não a revisão automática e sugestões de
  cobertura de mapas com base em arquivos que costumam mudar juntos.
- Métricas locais de resultado e tamanho estimado dos prompts de revisão automática, sem registrar
  conteúdo de prompts ou caminhos dos arquivos.

### Changed

- Arquivos sem mapa só entram na revisão automática com evidência de co-mudança ou recorrência entre
  sessões, reduzindo chamadas de modelo sem esconder o backlog da auditoria de saúde.

## [1.19.1] — 2026-10-05

### Fixed

- Atualizado o manifesto de compatibilidade do Codex junto com os demais números de versão; o
  registro global agora acompanha o conteúdo do plugin.

## [1.19.0] — 2026-10-05

### Changed

- Stop automático agora filtra também fontes stale dentro do mesmo mapa ou documento, mantendo
  pendências antigas no relatório global de saúde.
- Preflight do Codex valida o arquivo citado individualmente. Metadados por fonte tornam a revisão
  portátil entre máquinas; mapas legados continuam compatíveis com digest agregado, Git ou mtime.

### Added

- Diagnóstico de baseline de sessão incompleto no `SessionStart` e no relatório local de saúde.
- Benchmark opcional do `UserPromptSubmit`, com p50/p95 para prompts sintéticos, sem salvar prompts,
  caminhos do projeto ou métricas por mensagem.

## [1.18.0] — 2026-10-05

### Changed

- Revisão automática limitada à sessão. Stop revisa somente mapas e documentos ligados aos arquivos alterados desde o início da sessão; o relatório de saúde continua mostrando o backlog global.

### Added

- Preflight offline de mapas no Codex. UserPromptSubmit verifica caminhos ou nomes de arquivos explicitamente citados e só acrescenta contexto quando encontra mapa desatualizado, sem cobertura ou impossível de verificar. Não chama modelo ou rede nem persiste o prompt.
- Baseline sem Git com exclusões. A sessão guarda os caminhos iniciais para detectar arquivos removidos; snapshots acima do limite ficam inconclusivos e não geram revisão automática.

## [1.17.0] — 2026-10-05

### Added

- **Relatório local de saúde.** Resume sinais de uso, respostas emitidas, resultados de consultas
  diretas a `symbols`, pendências documentais e demanda por extensões sem parser, sem guardar termos,
  comandos ou conteúdo dos arquivos.
- **Medição do PreToolUse Bash.** O relatório mede o handler nas buscas por símbolo; um benchmark
  sob demanda compara o processo completo para comando ignorado, regex textual e busca de símbolo.
- **Indicação de seção para revisão documental.** Avisos apontam para seções que citam a fonte
  alterada, sem ocultar pendências quando não existe associação inequívoca.

## [1.16.0] — 2026-10-03

### Changed

- **Revisão offline por conteúdo.** Mapas e documentos passam a comparar SHA-256 das fontes depois
  de um baseline limpo, ignorando `mtime` falso positivo e detectando mudanças que preservam data.
  O aviso traz `source_digest`, gravado pelo agente só depois de conferir as fontes.
- **Menos revisões repetidas no Codex.** O `Stop` envia lotes curtos, prioriza documentação operacional
  e suprime a mesma assinatura por 24h; mudança de conteúdo abre uma nova revisão imediatamente.

## [1.15.1] — 2026-10-03

### Fixed

- **Referências em workspaces multi-repo.** A revisão de documentação agora resolve nomes de
  arquivo para fontes existentes e ignora caminhos candidatos inexistentes em cada `extraRepo`,
  evitando inflar a fila de revisão com falsos arquivos desatualizados.

## [1.15.0] — 2026-10-03

### Changed

- **Revisão automática no Codex.** O hook `Stop` consolida pendências dos mapas de contexto e da
  documentação operacional, inicia uma continuação limitada para revisar e atualizar os arquivos
  com evidência, e volta a sinalizar itens que permanecerem pendentes em tarefas futuras.
- **Detecção persistente de documentação desatualizada.** A auditoria considera referências a fontes
  atuais e compara a última revisão dos documentos com mudanças posteriores nos arquivos citados.

## [1.14.0] — 2026-08-11

### Added

- **Setup guiado unificado.** Novo `setup-claude.mjs` espelha `setup-codex.mjs` para o Claude
  Code, usando `.claude-plugin/marketplace.json` e os comandos `claude plugin marketplace`/
  `claude plugin install`. Novo `setup.mjs` deixa escolher Claude, Codex ou os dois
  (`--target=claude|codex|both`), com detecção automática por `.codex`/`.claude` quando nada é
  informado. Launchers `setup-claude.*` e `setup.*` (bat/ps1/sh/command) somam-se aos
  `setup-codex.*` existentes, que continuam inalterados. `install.mjs` agora grava
  `.claude/context-tools-install.json`, dando ao Claude o mesmo `status`/`doctor` que o Codex já
  tinha.

## [1.13.0] — 2026-08-10

### Added

- **Avisos acionáveis de contexto.** `SessionStart` sinaliza a primeira configuração, ausência
  de mapas, estrutura inicial do `ai-context` e mapas possivelmente desatualizados; `Stop` também
  considera um único arquivo sem cobertura e uma única documentação relacionada, com deduplicação.
- **Hooks Codex no manifesto do plugin.** O setup guiado evita a segunda cópia local dos hooks e
  preserva hooks personalizados do projeto.
- **Instalador observável.** Falhas de autenticação, instalação e dependências agora identificam a
  etapa, o resultado final é explícito, lançadores guiados permanecem abertos e `--dry-run` não
  aciona rede nem instalação.

## [1.12.4] — 2026-08-10

### Added

- **Idioma do `ai-context`.** A instalação guiada pergunta pelo idioma em projetos novos, usa
  português como padrão, preserva índices existentes e aceita `--lang=pt|en`.

## [1.12.3] — 2026-08-10

### Changed

- **Single cross-platform launcher.** The setup launcher now handles both first installation and
  updates, using the local utility when available and falling back to `npx` for a standalone launcher.
  The duplicate `install-context-tools` launchers were removed.

## [1.12.2] — 2026-08-10

### Fixed

- **Manual `extraRepos`.** The guided setup now accepts detected directory numbers and additional
  relative or absolute paths in the same prompt, while preserving existing entries.

## [1.12.1] — 2026-08-10

### Added

- **Guided launchers.** Added Windows `.bat`, PowerShell, Linux `.sh` and macOS `.command`
  launchers for first installation and local setup, all delegating to the same Node.js utility.

## [1.12.0] — 2026-08-10

### Added

- **Cross-platform Codex setup utility.** `setup-codex.mjs` detects the current project, installs or
  updates the Codex marketplace plugin, reports installed/latest versions, diagnoses missing pieces,
  bootstraps local hooks and configures `extraRepos` with confirmation.
- **Automatic project root.** `install-codex.mjs` now uses the current directory when no project path is
  supplied, and the plugin skill can request that bootstrap without asking the user for a filesystem path.
- **Installation marker.** Standalone Codex projects record their installed context-tools version in an
  ignored marker so `status` and `doctor` can identify stale project copies.

### Fixed

- **Windows command execution.** The setup utility invokes npm/Codex batch commands correctly on Windows
  while keeping direct Node, Git, Linux and macOS execution working.

## [1.11.1] — 2026-08-10

### Fixed

- **Codex plugin path selection.** The skill examples now invoke the plugin's `${PLUGIN_ROOT}` scripts
  instead of accidentally requiring a project-local `.codex/scripts/` copy.
- **Codex lifecycle installation.** The Codex manifest no longer advertises unsupported plugin hooks in
  current Codex builds. The standalone installer remains the authoritative project integration and now
  registers the `context-docs` `SessionStart` and `Stop` hooks consistently.
- **Codex documentation.** Installation guidance now distinguishes the skill-only plugin from the
  per-project bootstrap required for automatic lifecycle hooks.

## [1.11.0] — 2026-08-08

### Added

- **Documentação operacional `ai-context`.** O plugin inicializa uma estrutura padrão em
  projetos novos, respeita layouts fixos em português ou inglês, consulta os documentos como
  evidência no `context-pack` e sugere revisão/criação no hook `Stop`, sem inventar conteúdo ou
  sobrescrever documentos existentes.
- **CLI `context-docs`.** Adicionados comandos para inicializar, criar esqueletos, consultar status
  e auditar a documentação operacional, com `documentation.enabled` e `autoInit` opcionais.

## [1.10.0] — 2026-08-08

### Added

- **Codex repo marketplace.** The plugin can now be discovered through `codex plugin marketplace
  add` and installed from `/plugins`, including from a private Git repository with a tag-pinned
  source.
- **Codex plugin hooks packaging.** The Codex manifest explicitly loads its own lifecycle hooks;
  Claude's marketplace and hook manifest remain unchanged.

## [1.9.0] — 2026-08-07

### Added

- **Adaptive pre-tool evidence routing.** Symbol-like searches still try `symbols` first; when
  definitions are ambiguous or span multiple files, the hook adds a bounded `context-pack` with
  budget 800 and escalates to 2.000 only when no definition evidence is returned.
- **Index reuse in evidence packs.** The pre-tool hook reuses the index it already built instead of
  scanning the project a second time before assembling the pack.

## [1.8.0] — 2026-08-07

### Added

- **Bounded evidence packs.** `context-pack.mjs` composes definitions, outlines, context-map
  coverage, textual matches, optional history, and explicit limitations under a caller-supplied
  budget.
- **Unified evidence and local metrics contracts.** Results carry evidence kind, confidence, and
  freshness; bounded local telemetry records outcomes without prompts, file contents, or commands.
- **Optional semantic-provider discovery.** `providers.mjs` detects common language-server
  executables and prints an explicit install plan, but never installs anything automatically.
- **Shared repository snapshots and factual handoff facts.** Index metadata can be reused across
  tools, and handoffs include mechanical transcript facts without inventing interpretation.

### Changed

- **Codex Stop behavior.** Codex no longer receives a context- or time-based Stop warning. Its
  normalized usage metrics remain available in the handoff for analysis.
- **Language capabilities and sanitization.** Parser support is catalogued centrally, historical
  code extensions remain available to coupling/audit scans, and repository-derived display text is
  bounded and sanitized consistently.

## [1.7.4] — 2026-08-07

### Fixed

- **Standalone installations remain rooted in their own project without Git.** A stale or invalid
  `.git` no longer makes the resolver climb into a larger workspace just because another child
  repository is valid.

## [1.7.3] — 2026-08-07

### Fixed

- **Git detection now validates the repository instead of trusting `.git` alone.** Empty or
  corrupted `.git` metadata, and projects where Git is unavailable, now use the no-Git fallback
  instead of being classified as broken Git repositories. This keeps file-based scans working in
  projects such as AppServer with stale `.git` metadata.

## [1.7.2] — 2026-08-07

### Fixed

- **Codex hooks now honor the event workspace.** The adapter passes the event's `cwd` as the
  explicit project root, preventing a git-less project nested in a larger workspace from writing
  baselines and scanning maps in the parent directory. Claude's existing `CLAUDE_PROJECT_DIR`
  behavior is unchanged.

## [1.7.1] — 2026-08-07

### Fixed

- **The project root is retained with explicit `extraRepos`.** A git-less root could disappear
  from `symbols`, `audit-docs`, and other file-based scans when sibling repositories were configured;
  only the siblings remained indexed. The root is now kept automatically for both Claude and Codex,
  while mixed workspaces with Git repositories below the root keep their existing scope behavior.

## [1.7.0] — 2026-08-06

### Added

- **Codex session metrics adapter.** Codex transcripts are normalized without applying Claude's
  measured context-cost curve. Input, cached input, output, model window, rate-limit data, and
  compactions remain available for future reporting.

### Changed

- **Codex long-session behavior.** The `Stop` hook suggests a fresh session after six hours and
  prepares the same two-phase handoff/prompt flow. It does not issue the Claude-specific 200k
  context warning or claim a fixed Codex cost multiplier. Claude behavior is unchanged.
- **Instruction-file hints are now host- and project-aware.** `AGENTS.md` and `CLAUDE.md` hints
  observe the document language when no explicit language is configured, state that the project's
  existing rules remain authoritative, use host-correct navigation paths, and preserve the file's
  original encoding and line endings when appending the one-time block.

## [1.6.1] — 2026-08-06

### Fixed

- **The source repository no longer versions standalone installer copies.** Generated `.claude/`,
  `.codex/`, and `.agents/` paths are ignored at the repository root, while the source remains in
  `scripts/` and `skills/`.
- **Claude and Codex markdown hints now share one implementation.** Their host-specific wrappers
  keep the target file, marker, text, and opt-out behavior; idempotency and state writes live in
  `scripts/lib/md-hint.mjs`.

## [1.6.0] — 2026-08-06

### Added

- **Codex support alongside Claude Code.** The shared core now has a Codex plugin manifest,
  project hooks, a portable hook adapter, and a standalone installer. Installing both hosts keeps
  their hook adapters, configuration, and generated runtime state isolated.
- **Cross-platform standalone hooks.** Codex project hooks use a relative Node command and no
  shell-specific or Git-specific path discovery. The installer also migrates older Codex hook paths
  without duplicating entries.

### Fixed

- **Windows path handling in the test and runtime boundary.** Filesystem paths are converted from
  file URLs before use, preventing encoded spaces and false failures on Windows.
- **Host-specific state and configuration.** Claude keeps its existing `.claude/` behavior while
  Codex uses `.codex/`, without one host overwriting the other's generated state or config.
- **Context-map documentation.** Maps now describe both host layouts and the shared `.claude/context/`
  documentation directory; the release also revalidates all maps against the code.

## [1.5.2] — 2026-08-06

### Fixed

- **Qualified symbol search (`Class.Method`) now matches the index.** `bareName` already stripped
  the class prefix when indexing Pascal (`procedure TExporter.RegistroABC` → indexed as
  `RegistroABC`), but the query side tested the regex against the original, prefixed query —
  which never appears in any indexed name, so a qualified search silently returned no hits even
  when the definition existed. The strip is now a single shared constant (`QUALIFICADOR_RE`)
  applied on both the indexing and the query side, so they can't drift apart again. No change for
  unqualified searches.

## [1.5.1] — 2026-08-05

### Added

- **`extraRepos` derives itself from a VS Code `.code-workspace` file** (in the root or its
  parent) when nothing is configured by hand. Anyone already using a multi-root VS Code workspace
  has already curated exactly this list once; repeating that decision in a second, hand-edited
  config file was pure friction and one more place to go stale. An explicit `extraRepos: []`
  turns the auto-detection off.

## [1.5.0] — 2026-08-05

### Added

- **`extraRepos`** declares a sibling repo explicitly in `.claude/context-tools.json`, for when
  neither the mixed-workspace fallback above nor reopening the session at the parent folder is an
  option — real case: the session has to stay rooted at one specific project because the parent
  folder holds dozens of unrelated ones, but a git-less sibling dependency still needs to be
  indexed. The opposite of `sourceDirs`, which always refuses to leave the project: here, leaving
  is the point, bounded to the subtree of the root's own parent folder (`../neighbor` is accepted,
  `../../deeper` is refused). Wired into every `requireGit: false` consumer (`symbols`, `coupling`,
  `audit-docs`, `context-maps`); left out of `why`/`handoff`, which only make sense with real git
  history that `extraRepos` doesn't promise.

## [1.4.0] — 2026-08-05

Every change below traces back to a real usage report from a third-party project (a large Delphi
codebase), not a synthetic test case.

### Added

- **No-git fallback across the plugin.** Projects with no `.git` anywhere were nearly inert —
  `coupling`, `why`, and the context-map hooks depended entirely on git history. `context-maps.mjs`
  now uses file mtime as a weaker but real signal (`mtimeChangedSince`, `listTouchedSourceFilesMtime`,
  `sessionStartedAt`), and every message it emits says explicitly that mtime is weaker than git and
  suggests a local `git init`. `coupling.mjs` also learns without git: the co-change "basket" becomes
  the whole session (every file touched between `SessionStart` and `Stop`) instead of a commit,
  persisted in `.claude/.coupling-sessions.json` and pruned by age (~400 days) and count (1000). A
  new `minSessions` threshold (default 5) distinguishes "not enough data yet" from "measured, no
  coupling found" — they are different claims and only one has real measurement behind it. `why.mjs`
  still refuses outright: there is no substitute for git history when the question is "why is this
  line the way it is."
- **`verified_at` migrates itself from a date to a commit SHA** the moment a no-git project gains
  `.git`. Without this, a context map verified before `git init` stayed "not verifiable" forever, even
  with zero real change — the migration only fires when the same mtime check that applied before
  `git init` confirms nothing changed since that date; it never rewrites just because the repo now has
  git.
- **Every `symbols.mjs`/`PreToolUse` response names the repo(s) actually scanned** (`— scope: ...`),
  including on a miss. `findRepos` never climbs from the working root to a sibling folder — the same
  boundary that closed the `sourceDirs: "../neighbor"` path-traversal bug — so a hit from the wrong
  module used to look exactly like the right answer, with no way to tell from the response alone. This
  does not widen the index; it makes the existing boundary visible.
- **A same-file "similar name" hint rides along with every symbol hit**, based on longest shared
  name prefix. Measured across two unrelated real codebases before shipping (this plugin's own
  Node/JS, and an unrelated React/TS project) to check the signal generalizes rather than fitting one
  naming convention: a 4-5 character prefix floor caught up to 62% of symbols with 9-23 "siblings" on
  average — noise, not signal; 6+ characters settles into small, coherent groups (`analyze` /
  `analyzeSessions`, `Accordion` / `AccordionTrigger` / `AccordionContent`) with zero language-specific
  logic. Capped at 5, with the remainder counted.
- **`claude-md-hint`** appends a short, one-time note to an existing project `CLAUDE.md` suggesting
  `context-tools` be tried before spawning a broad exploration subagent for "where is X defined"
  questions. It exists because an agent tends to delegate open-ended search to a subagent by default,
  and a subagent's synthesis can drop information even though `PreToolUse` fires inside subagents too
  — the project's own instructions are the only lever that changes the decision before it's made. Only
  appends to a `CLAUDE.md` that already exists, never creates one; opt out with `claudeMdHint: false`.

### Fixed

- **`findRepos` silently dropped a folder without its own `.git`** whenever any other folder in the
  same git-less workspace had one. The fallback that treats an entire git-less tree as one project only
  fired when *no* subfolder anywhere had `.git` — so a single git-tracked project sitting next to
  several un-versioned sibling folders erased every sibling from the scan. Real case: one Delphi
  project with `.git` and three sibling dependency folders without, all invisible to the symbol index
  even after pointing the session root at their common parent.
- **`outline.mjs`'s filter rejected `(?i)`/`(?-i)`** (Python/PCRE inline-flag syntax, invalid in a JS
  `RegExp`) as "invalid pattern," even though the filter is already case-insensitive by default and the
  prefix was always redundant when present. It's stripped before the pattern reaches `RegExp` now.

## [1.3.1] — 2026-08-04

Patch release. No new tools; it restores behavior the manifest always intended to ship and closes
four instances of the same defect.

### Fixed

- **Installing as a plugin delivered only half the hooks.** `hooks/hooks.json` was missing
  `handoff.mjs --stop-report` and the entire `PreToolUse` entry, so the recommended installation
  path silently shipped without the expensive-session warning, without a generated handoff, and
  without the plugin's only push point. `install.mjs` now derives the hook list from the manifest
  instead of repeating it.
- **The "unmapped code" warning was inert in Python and Go projects.** The extension list was
  hand-copied in `context-maps.mjs` and had drifted from the index's single source. It was the
  second time the same copy caused the same failure — Delphi and Rust had been blind before. The
  copy was deleted rather than patched.
- **Inside a git worktree, the entire session-cost block was dead.** The transcript folder encoding
  did not convert `.`, and every worktree path contains `.claude/worktrees/`, so the split verdict,
  the `Stop` warning, and the handoff metrics all failed silently.
- **The installed `.gitignore` was missing three state files**, so a generated handoff could be
  committed by accident. The list now derives from this repository's own `.claude/.gitignore`.
- **The default map filter was blind to `.test.mjs`** — the ESM convention, including this
  repository's own — so test files were reported as unmapped every session.
- **The first session after installing accused the plugin's own scripts** of having no context map:
  11 of the 12 files listed were the plugin's. Found by the first cold install anyone had run.
- **Symbol attribution in the handoff was noisy.** Labels called every `const X = someCall(…)` a
  function, and a top-level helper followed by unindexed statements absorbed hundreds of lines,
  causing the wrong symbol to be reported as touched.
- **`comandoDoPlugin` guessed between two layouts** and printed a path that did not exist in a
  repository whose hooks point at its own `scripts/`.

### Added

- **The `Stop` hook hands over the paste-ready resume prompt by itself**, once the handoff's
  volatile block has been filled in. It cannot do so alongside the warning: at that moment the block
  has just been generated empty, and that block is what makes the prompt worth pasting.
- **Context maps are now audited** by `audit-docs`. They were the only documents in the project
  nobody checked; turning it on immediately found a map citing a guard that had been renamed.
- **Test cases are indexed** (`test`/`it`/`describe` at column 0) as a second-class symbol kind,
  which also shrinks the absorbed line ranges that caused the attribution bug above.
- Three new context maps covering the session-cost area, the Grep pre-emption hook, and `why`.

### Changed

- CI actions bumped to `@v5` (Node 20 runtime deprecation). The Node 18/22 matrix is unchanged.
- Measurement provenance is anonymized throughout; every number is preserved.

### Documentation

- The README is now canonical in English; the Portuguese version is a dated translation.
- **Hypothesis tested and discarded:** prefix rewrites are *not* auto-compaction events — 243
  rewrites across 57 sessions against 4 declared compactions across 2. Comparing the *cost* of
  splitting versus compacting remains inconclusive, and says so.

## [1.3.0] — 2026-08-04

### Added

- **`handoff`** — the largest measured cost lever is not a tool at all: cost per message grows 3.4×
  with session size. A `Stop` hook warns once when context crosses 200k and leaves the handoff ready
  on disk, with the volatile block deliberately blank.
- **Split verdict at `SessionStart`** — says whether the previous session split won, tied, or lost.
- **`--prompt`** returns the handoff as text to paste into a fresh session, preferring the saved file
  so a just-filled volatile block is never erased.
- **`why`** — the only tool that asks about decisions rather than state, using `git log -L` over the
  symbol's line range.
- **`PreToolUse` on Grep** — the plugin's only push point, validated retroactively against 649
  historical Greps.
- **First-level configuration keys** enter the index, ranked below real symbols.

### Fixed

- The handoff attributed pre-existing working-tree dirt to the current session.
- The session baseline was never written in a project without a `.claude/` folder.
- Plugin and package versions had diverged (1.2.0 × 1.1.0).

### Documentation

- The token saving was **corrected from "20%" to 1–3%** — the original figure was an
  order-of-magnitude denominator error, and the correction is kept on the record.

## [1.2.0]

Released only in `plugin.json`; the version numbers had drifted apart and were reconciled in 1.3.0.

## [1.1.0]

### Added

- **i18n**, defaulting to English, with detection from `LC_ALL`/`LANG`.
- **Two-phase documentation audit**, cutting a real corpus from 12.9 s to 6.9 s at the same result.
- **Filesystem clock probe** — the cache is refused when mtime granularity is too coarse to trust.
- **Rust and Delphi/Pascal parsers**; per-repository automatic cache tiering; operation without git.
- CI across 3 operating systems × Node 18–24.

### Fixed

- **Security:** arbitrary file write via a hostile `verified_at`, path traversal via `sourceDirs`,
  context flooding, and control/ANSI characters reaching the model's context.
- **Pascal block comments became ghost symbols** — 168 of them in a 1,164-file corpus, with 84 names
  that existed only inside comments.
- Index coverage bugs found by running against third-party repositories.

## [1.0.0]

First release: `symbols`, `outline`, `coupling`, `audit-docs`, the context-map system with
`verified_at`, and the `SessionStart`/`Stop` hooks.
