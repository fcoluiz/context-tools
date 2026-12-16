// Modo host (`CONTEXT_TOOLS_HOST_MODE=remote-claude`): dentro do Remote Claude o plugin roda em
// toda sessão, e alguns hooks repetem o que o host já faz. Este módulo é o PRIMEIRO import dos
// scripts desses hooks e não importa nada: o ESM avalia os imports na ordem, então sair aqui
// poupa a avaliação do resto do script (índice, i18n, git) — o Node abre e fecha sem trabalho.
//
// Os hooks de handoff só calam quando o host também faz o corte de contexto
// (`CONTEXT_TOOLS_HOST_CONTINUATION=1`): sem ele, continuam sendo o único handoff da sessão.
// As dicas por ferramenta (`pre-tool`, `grep-context`) só calam com `CONTEXT_TOOLS_HOST_HINTS=0`.
// Os avisos de conhecimento no fim do turno (`context-maps --stop-report`, `coupling --hook`) só
// calam com `CONTEXT_TOOLS_HOST_KNOWLEDGE=delegate`: aí o `context-docs --stop-report` troca o
// aviso por um único pedido de delegar a revisão (lib/knowledge-delegate.mjs).
// Ficam ligados de propósito: `handoff.mjs --prompt` (o host lê o sinal) e o diário de escrita
// (atribui edições à sessão certa num worktree compartilhado).

const ehHook = (args) => args.some((a) => a.startsWith('--hook='));
const inicioOuFim = (args) => args.includes('--session-start') || args.includes('--stop-report');
const corte = (env) => env.CONTEXT_TOOLS_HOST_CONTINUATION === '1';

export const modoHost = (env = process.env) => env.CONTEXT_TOOLS_HOST_MODE === 'remote-claude';
/** `CONTEXT_TOOLS_HOST_HINTS=0` no modo host: sem as dicas de `pre-tool` e `grep-context`. */
export const dicasDesligadas = (env = process.env) => modoHost(env) && env.CONTEXT_TOOLS_HOST_HINTS === '0';
/** `CONTEXT_TOOLS_HOST_KNOWLEDGE=delegate` no modo host: a revisão de conhecimento vai a um subagente. */
export const conhecimentoDelegado = (env = process.env) => modoHost(env) && env.CONTEXT_TOOLS_HOST_KNOWLEDGE === 'delegate';

// script → (env, argumentos) → o comando é redundante?
const REGRAS = {
  'handoff-meio-turno.mjs': (env) => corte(env),
  'handoff-lembrete.mjs': (env) => corte(env),
  'handoff.mjs': (env, args) => corte(env) && inicioOuFim(args),
  'pair.mjs': (env, args) => ehHook(args),
  'work.mjs': (env, args) => inicioOuFim(args),
  'pre-tool.mjs': (env) => dicasDesligadas(env),
  'grep-context.mjs': (env) => dicasDesligadas(env),
  'context-maps.mjs': (env, args) => conhecimentoDelegado(env) && args.includes('--stop-report'),
  'coupling.mjs': (env, args) => conhecimentoDelegado(env) && args.includes('--hook'),
};

/** O comando `argv` (script executado + argumentos) é um hook que o host torna redundante? */
export function hookRedundante(env = process.env, argv = process.argv) {
  if (!modoHost(env) || !argv[1]) return false;
  const caminho = String(argv[1]).replace(/\\/g, '/');
  const nome = caminho.slice(caminho.lastIndexOf('/') + 1);
  const regra = Object.hasOwn(REGRAS, nome) && /(^|\/)scripts\/[^/]+$/.test(caminho) ? REGRAS[nome] : null;
  return regra ? regra(env, argv.slice(2)) : false;
}

if (hookRedundante()) process.exit(0);
