# Handoff signal — `context-tools/handoff-signal@1`

**Status:** stable. **License:** MIT, like the rest of the repository.

A JSON file that tells whoever drives the sessions (an orchestrator, a host app) that a session's
context handoff is ready, and where it is. It carries **paths and numbers only, never content**:
the handoff note itself stays in the handoff file.

Nothing changes for anyone who does not ask for it. The signal is written only when the session's
environment names a file in `CONTEXT_TOOLS_HANDOFF_SIGNAL`; without it, the CLI, Codex and the
desktop app behave exactly as before.

## When it is written

| `trigger` | When |
|---|---|
| `auto` | Unattended session (`CONTEXT_TOOLS_HANDOFF_AUTO=1`): at the `Stop` where the handoff becomes a resume prompt, filled in or not. |
| `prompt` | Host that continues on its own (`CONTEXT_TOOLS_HOST_CONTINUATION=1`): when the agent runs `handoff.mjs --prompt` at the cut. |

The file is overwritten each time (one signal per file; a host should use one file per session).

## Fields

| Field | Type | Meaning |
|---|---|---|
| `schema` | `"context-tools/handoff-signal@1"` | |
| `version` | `1` | kept from the first unversioned signal; readers should prefer `schema` |
| `session` | string | id of the session whose handoff this is |
| `root` | string | absolute project folder |
| `handoff` | string | absolute path of the handoff (Markdown). Its volatile block is the note written by the agent. With `trigger: "prompt"` the file may not exist (the agent never saved it); the prompt file then holds the whole handoff. |
| `prompt` | string \| null | absolute path of the resume prompt, or `null` when it could not be saved |
| `context` | integer \| null | context of the session in tokens when the signal was written, or `null` when unknown |
| `filled` | boolean | whether the volatile block was filled in |
| `trigger` | `"auto"` \| `"prompt"` | see above |
| `at` | integer | milliseconds since the epoch |

Example: [`handoff-signal.example.json`](handoff-signal.example.json).

## Compatibility

Within `@1` fields only grow: readers must ignore fields they do not know. Removing, renaming or
changing the type of a field is `@2`. The format is locked by `tests/handoff-signal.test.mjs` and
validated by `validarSinal` in `scripts/lib/handoff-estado.mjs`.
