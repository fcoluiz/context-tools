// Modo host (`CONTEXT_TOOLS_HOST_MODE=remote-claude`): dentro do Remote Claude o plugin roda em
// toda sessão, e alguns hooks repetem o que o host já faz. Este módulo é o PRIMEIRO import dos
// scripts desses hooks e não importa nada: o ESM avalia os imports na ordem, então sair aqui
// poupa a avaliação do resto do script (índice, i18n, git) — o Node abre e fecha sem trabalho.
//
// Os hooks de handoff só calam quando o host também faz o corte de contexto
// (`CONTEXT_TOOLS_HOST_CONTINUATION=1`): sem ele, continuam sendo o único handoff da sessão.
// Ficam ligados de propósito: `handoff.mjs --prompt` (o host lê o sinal), o diário de escrita
// (atribui edições à sessão certa num worktree compartilhado), mapas, pre-tool e grep-context.

const ehHook = (args) => args.some((a) => a.startsWith('--hook='));
const inicioOuFim = (args) => args.includes('--session-start') || args.includes('--stop-report');

// script → [precisa do corte do host?, o modo do comando é um dos redundantes?]
const REGRAS = {
  'handoff-meio-turno.mjs': [true, () => true],
  'handoff-lembrete.mjs': [true, () => true],
  'handoff.mjs': [true, inicioOuFim],
  'pair.mjs': [false, ehHook],
  'work.mjs': [false, inicioOuFim],
};

export const modoHost = (env = process.env) => env.CONTEXT_TOOLS_HOST_MODE === 'remote-claude';

/** O comando `argv` (script executado + argumentos) é um hook que o host torna redundante? */
export function hookRedundante(env = process.env, argv = process.argv) {
  if (!modoHost(env) || !argv[1]) return false;
  const caminho = String(argv[1]).replace(/\\/g, '/');
  const nome = caminho.slice(caminho.lastIndexOf('/') + 1);
  const regra = Object.hasOwn(REGRAS, nome) && /(^|\/)scripts\/[^/]+$/.test(caminho) ? REGRAS[nome] : null;
  if (!regra) return false;
  const [precisaCorte, modo] = regra;
  if (precisaCorte && env.CONTEXT_TOOLS_HOST_CONTINUATION !== '1') return false;
  return modo(argv.slice(2));
}

if (hookRedundante()) process.exit(0);
