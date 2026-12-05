// Livro-razão de economia `savings@1`, lido pelo Remote Claude ("Economia dos plugins"): uma linha
// JSON por economia ESTIMADA, em tokens, em `<CLAUDE_CONFIG_DIR ou ~/.claude>/context-tools/savings/
// <session_id>.jsonl`. Só acréscimo, nunca total acumulado, nunca texto de conversa. Quem lê soma por
// dia; uma linha inválida é ignorada lá, então aqui só se grava o que passa nas mesmas regras.
import { appendFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

const SESSION_RE = /^[\w.-]{1,200}$/;
const KIND_RE = /^[a-z-]{1,32}$/;
export const SAVINGS_MAX_TOKENS = 10_000_000;

export function savingsFile(sessionId, env = process.env) {
  const base = env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
  return join(base, 'context-tools', 'savings', `${sessionId}.jsonl`);
}

/** Acrescenta uma linha; devolve a linha gravada, ou null (dado fora das regras ou falha de disco). */
export function registrarEconomia(sessionId, kind, tokens, { env = process.env, now = new Date() } = {}) {
  if (typeof sessionId !== 'string' || !SESSION_RE.test(sessionId) || typeof kind !== 'string' || !KIND_RE.test(kind)) return null;
  // O leitor descarta linha acima do teto; aqui ela é limitada a ele, para não perder a economia.
  if (!Number.isFinite(tokens)) return null;
  const t = Math.min(Math.round(tokens), SAVINGS_MAX_TOKENS);
  if (!Number.isInteger(t) || t <= 0) return null;
  const line = JSON.stringify({ schema: 'savings@1', at: now.toISOString(), session: sessionId, source: 'context-tools', kind, tokens: t, basis: 'estimate' });
  const file = savingsFile(sessionId, env);
  try {
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `${line}\n`);
    return line;
  } catch { return null; } // nunca quebra o hook
}
