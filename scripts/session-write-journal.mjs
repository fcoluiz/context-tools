#!/usr/bin/env node
// Diário de escrita por sessão no Claude Code (o Codex grava o mesmo pelo codex-hook.mjs).
// SessionStart abre a sessão no diário; Pre/PostToolUse e PostToolUseFailure de Edit/Write/MultiEdit/
// NotebookEdit (e do Bash que chama tracked-edit) registram quais arquivos ESTA sessão escreveu.
// O Stop de context-maps.mjs avisa mapa defasado só para quem editou: no mesmo worktree,
// edição de outra sessão não vira aviso aqui.
// Calado sempre: nada no stdout, e qualquer falha sai 0 sem travar a ferramenta.
import { resolve } from 'node:path';
import { readHookEvent } from './lib/hook-input.mjs';
import { recordSessionWriteEvent } from './lib/session-write-journal.mjs';
import { isMain, resolveRoot } from './lib/roots.mjs';

const ACTIONS = new Set(['--session-start', '--pre-tool-use', '--post-tool-use', '--post-tool-use-failure']);

export async function main(action = process.argv[2]) {
  if (!ACTIONS.has(action)) return;
  const event = await readHookEvent();
  // A mesma raiz que o Stop usa para ler o diário (context-maps.mjs → workspaceRoot).
  const root = process.env.CONTEXT_MAPS_ROOT ? resolve(process.env.CONTEXT_MAPS_ROOT) : resolveRoot();
  recordSessionWriteEvent(root, event, action);
}

if (isMain(import.meta.url)) {
  try { await main(); } catch { /* M4: autoria nunca bloqueia ferramenta nem sessão */ }
  process.exit(0);
}
