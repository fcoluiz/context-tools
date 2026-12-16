#!/usr/bin/env node
// Hook PreToolUse: responde ANTES do Grep, quando o padrão procurado é um símbolo.
//
// Por que existe: as outras ferramentas do plugin são PULL — alguém precisa lembrar de
// chamá-las. Este é o único ponto PUSH, e ele existe porque depender de hábito é frágil.
//
// Dimensionado no histórico real deste workspace (68 sessões, 15.612 chamadas de ferramenta):
//   Grep: 1.633 chamadas, e 649 delas (40%) procuram algo com cara de símbolo
//         (`processIncomingMessage`, `resolutionFlowService|AITriageResolutionFlow`).
//   Read de arquivo grande sem offset: 25 de 3.690 (1%) — medido e DESCARTADO como gatilho.
//         Interceptar Read não valia o custo; a medição impediu metade do trabalho errado.
//
// Regras que este hook herda do resto do plugin:
//   M4  — nunca derruba nem atrasa a sessão: qualquer falha vira exit 0 silencioso.
//   Silêncio é o padrão. Ele só fala quando tem resposta CURTA e ÚTIL; sem acerto, ou com
//   acertos demais, cala e deixa o Grep fazer o trabalho dele — que nesses casos é melhor.
//   Nunca bloqueia a ferramenta. O Grep roda de qualquer jeito; isto é contexto a mais,
//   nunca um veto.

// `symbols.mjs` (que puxa `outline.mjs` e o i18n) é carregado por `await import` mais abaixo,
// não no topo. Motivo medido: este hook roda em TODO Grep, e 60% dos padrões não têm cara de
// símbolo — nesses ele desiste em duas linhas. Import estático carregaria os módulos pesados
// mesmo assim, e o processo custava 167 ms contra os 128 ms de um Node vazio. Carregar só
// quando vai usar devolve esses ~39 ms a cada Grep descartado, e num projeto que o índice nem
// consegue ler devolve 100% deles — que é justamente onde o plugin não pode cobrar nada.
// Primeiro import: no modo host (lib/host-gate.mjs) o hook redundante sai antes de carregar o resto.
import './lib/host-gate.mjs';
import { readFileSync, writeFileSync, mkdirSync, openSync, closeSync, statSync, unlinkSync } from 'node:fs';
import { join, dirname, extname } from 'node:path';
import { resolveRoot, safe, loadConfig, isMain, statePath } from './lib/roots.mjs';
import { writeHookOutput, claimToolUse } from './lib/hook-output.mjs';
import { readHookInput } from './lib/hook-input.mjs';

// Identificador, ou alternância de identificadores. Qualquer metacaractere de regex
// (`\d`, `^`, `.*`, classe) reprova: aí a intenção é busca textual, não "onde X está".
// Mínimo de 4 caracteres porque nome curto casa com meio mundo e a resposta viraria ruído.
const CARA_DE_SIMBOLO = /^[A-Za-z_$][\w$]{3,}(\s*\|\s*[A-Za-z_$][\w$]{3,})*$/;

const MAX_ACERTOS = 6;          // acima disso o Grep responde melhor que o índice
const TTL_MS = 6 * 60 * 60 * 1000;
const MAX_BLOCO = 1200;
const PACK_BUDGET = 800;
const PACK_ESCALATION_BUDGET = 2000;
const MAX_PACK_BLOCO = 3200;

// Prazo do índice dentro do hook. A busca roda de qualquer jeito, então esperar mais que isso
// só atrasa a ferramenta; num projeto grande sem cache o resto é lido nas buscas seguintes.
const INDEX_BUDGET_MS = 1500;
// Trava mais velha que isso é de processo morto (o hook nunca passa do prazo acima por tanto).
const LOCK_STALE_MS = 60 * 1000;

/**
 * Uma montagem de índice por raiz de cada vez. Com várias sessões no mesmo projeto, cada busca
 * montava o índice em paralelo com as outras e todas disputavam o mesmo disco. Quem chega com
 * a trava ocupada deixa a busca seguir sem resposta prévia. Devolve a função que solta a trava,
 * ou null quando outra sessão está montando.
 */
function travarIndice(root) {
  const arq = statePath(root, '.symbols-build.lock');
  const soltar = () => safe(() => unlinkSync(arq), null);
  for (let tentativa = 0; tentativa < 2; tentativa++) {
    try {
      mkdirSync(dirname(arq), { recursive: true });
      closeSync(openSync(arq, 'wx'));
      return soltar;
    } catch (error) {
      // Sem conseguir criar a trava por outro motivo, segue sem ela: perder a resposta seria pior.
      if (error.code !== 'EEXIST') return () => {};
      const idade = safe(() => Date.now() - statSync(arq).mtimeMs, 0);
      if (idade < LOCK_STALE_MS) return null;
      soltar();
    }
  }
  return null;
}

/** Já respondemos este padrão nesta sessão? Repetir gasta token sem informar nada. */
function jaRespondido(root, chave) {
  const arq = statePath(root, '.pre-tool-state.json');
  const agora = Date.now();
  const store = safe(() => JSON.parse(readFileSync(arq, 'utf8')), null) || {};
  for (const k of Object.keys(store)) if (agora - store[k] > TTL_MS) delete store[k];
  if (store[chave]) return true;
  store[chave] = agora;
  safe(() => { mkdirSync(dirname(arq), { recursive: true }); writeFileSync(arq, JSON.stringify(store)); }, null);
  return false;
}

/** Calou sem olhar o índice (trava ou prazo): a mesma busca, mais tarde, ainda merece resposta. */
function esquecerResposta(root, chave) {
  const arq = statePath(root, '.pre-tool-state.json');
  safe(() => {
    const store = JSON.parse(readFileSync(arq, 'utf8'));
    delete store[chave];
    writeFileSync(arq, JSON.stringify(store));
  }, null);
}

function definicoesExatas(indice, padrao) {
  // Alternation remains on the simple path: it is not one unambiguous pack question.
  if (padrao.includes('|')) return [];
  const nome = padrao.replace(/^[A-Za-z_$][\w$]*\./, '').toLowerCase();
  const out = [];
  for (const [name, locs] of indice.defs) {
    if (name.toLowerCase() !== nome) continue;
    for (const loc of locs) out.push(loc);
  }
  return out;
}

function precisaPack(indice, padrao) {
  const locs = definicoesExatas(indice, padrao);
  const arquivos = new Set(locs.map((loc) => loc.file));
  return { locs, usar: locs.length > 2 || arquivos.size > 1 };
}

export async function executarPreTool(entrada) {
  const handlerStarted = process.hrtime.bigint();
  const handlerDurationMs = () => Math.round(Number(process.hrtime.bigint() - handlerStarted) / 1e5) / 10;
  const evento = typeof entrada === 'string'
    ? safe(() => JSON.parse(entrada), null)
    : entrada;
  if (!evento || typeof evento !== 'object') return '';

  const ferramenta = evento.tool_name;
  let padrao = '';
  if (ferramenta === 'Grep') {
    padrao = String(evento.tool_input?.pattern ?? '').trim();
  } else if (ferramenta === 'Bash') {
    // No Codex, rg/grep são comandos dentro da ferramenta Bash, não uma ferramenta separada.
    // O parser é deliberadamente conservador: se não reconhecer com segurança, deixa o
    // comando passar sem contexto adicional.
    const comando = String(evento.tool_input?.command ?? '');
    const releitura = await avisoReleitura(evento, comando);
    if (releitura !== null) return releitura;
    const m = comando.match(/(?:^|[;&|]\s*)(?:rg|grep)\s+(?:(?:-[A-Za-z0-9-]+)\s+)*(?:"([^"]+)"|'([^']+)'|(\S+))/);
    padrao = m ? String(m[1] ?? m[2] ?? m[3] ?? '').trim() : '';
  } else {
    return '';
  }

  if (padrao && QUALIFICADO.test(padrao)) return avisoQualificado(padrao, ferramenta, handlerDurationMs);
  if (!padrao || !CARA_DE_SIMBOLO.test(padrao)) return '';

  const root = resolveRoot();
  if (!root) return '';
  const sid = process.env.CONTEXT_TOOLS_SESSION_ID
    || process.env.CLAUDE_CODE_SESSION_ID
    || process.env.CLAUDE_SESSION_ID
    || 'sem-sessao';
  const chave = `${sid}|${padrao.toLowerCase()}`;
  if (jaRespondido(root, chave)) {
    const { recordMetric } = await import('./lib/telemetry.mjs');
    recordMetric(root, 'pretool', { host: ferramenta, outcome: 'already-answered', patternLength: padrao.length });
    return '';
  }

  // Só a partir daqui vale carregar o índice e o i18n.
  const { buildIndex, reportOne } = await import('./symbols.mjs');
  const { makeT, detectLang } = await import('./lib/i18n.mjs');
  const { recordMetric } = await import('./lib/telemetry.mjs');
  const cfg = loadConfig(root);
  const t = makeT(detectLang(cfg));
  const t0 = Date.now();
  const trava = travarIndice(root);
  if (!trava) {
    esquecerResposta(root, chave);
    recordMetric(root, 'pretool', { host: ferramenta, outcome: 'busy', patternLength: padrao.length, durationMs: handlerDurationMs() });
    return '';
  }
  let indice;
  try { indice = buildIndex(root, cfg, { deadlineMs: t0 + INDEX_BUDGET_MS }); } finally { trava(); }
  if (indice.incomplete) {
    esquecerResposta(root, chave);
    recordMetric(root, 'pretool', { host: ferramenta, outcome: 'budget', patternLength: padrao.length, reread: indice.reread, durationMs: handlerDurationMs() });
    return '';
  }
  const linhas = reportOne(padrao, indice, { wantAll: false, ms: Date.now() - t0, t, beforeGrep: true });
  if (!linhas || !linhas.length) {
    recordMetric(root, 'pretool', { host: ferramenta, outcome: 'miss', patternLength: padrao.length, durationMs: handlerDurationMs() });
    return '';
  }

  // Sem acerto, `reportOne` devolve o texto de "não achei" — que aqui não serve: o Grep
  // ia rodar de qualquer jeito e é exatamente a ferramenta certa para o caso.
  const acertos = linhas.filter((l) => /^\s{2}\S/.test(l)).length;
  const busca = ferramenta === 'Bash' ? 'Bash search' : 'Grep';
  const rota = precisaPack(indice, padrao);

  if (rota.usar) {
    try {
      const { buildContextPack } = await import('./context-pack.mjs');
      const { formatEvidence } = await import('./lib/evidence.mjs');
      let budget = PACK_BUDGET;
      let pack = buildContextPack(root, padrao, { budget, history: false, index: indice, beforeGrep: true });
      const temDefinicao = pack.items.some((item) => item.kind === 'definition' && item.confidence === 'exact');
      if (!temDefinicao) {
        budget = PACK_ESCALATION_BUDGET;
        pack = buildContextPack(root, padrao, { budget, history: false, index: indice, beforeGrep: true });
      }
      if (pack.items.length) {
        const corpoPack = [
          t('pre.pack', { busca, budget }),
          ...pack.items.map(formatEvidence),
          ...pack.limitations.map((note) => `! ${note}`),
        ].reduce((acc, linha) => (acc.length + linha.length + 1 > MAX_PACK_BLOCO ? acc : `${acc}${acc ? '\n' : ''}${linha}`), '');
        recordMetric(root, 'pretool', {
          host: ferramenta,
          outcome: 'pack',
          patternLength: padrao.length,
          hits: rota.locs.length,
          budget,
          items: pack.items.length,
          durationMs: handlerDurationMs(),
        });
        await anotarResposta(root, sid, rota.locs.map((loc) => loc.file));
        return JSON.stringify({
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            additionalContext: corpoPack,
          },
        });
      }
    } catch {
      // M4: se o enriquecimento falhar, cai para o comportamento curto ou silencioso.
    }
  }

  if (!acertos || acertos > MAX_ACERTOS) {
    recordMetric(root, 'pretool', { host: ferramenta, outcome: acertos > MAX_ACERTOS ? 'ambiguous' : 'miss', patternLength: padrao.length, durationMs: handlerDurationMs() });
    return '';
  }

  const corpo = linhas.join('\n').slice(0, MAX_BLOCO);
  recordMetric(root, 'pretool', { host: ferramenta, outcome: 'hit', patternLength: padrao.length, hits: acertos, durationMs: handlerDurationMs() });
  const { filesFromAnswer } = await import('./lib/follow-through.mjs');
  await anotarResposta(root, sid, filesFromAnswer(linhas));
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      additionalContext: `${t('pre.cabecalho', { busca })}\n${corpo}`,
    },
  });
}

/**
 * Busca qualificada: `DateTimeUtils\.EnsureDateTime`, `util.cleanRegex`, `Classe.metodo(`. Medido na
 * rodada 3 do benchmark de resultado: o Haiku procurou "quem chama EnsureDateTime" pelo nome com o
 * prefixo da classe e perdeu as 4 chamadas feitas de dentro da própria classe, que não usam o prefixo
 * — 1/5 com e sem o plugin. O Grep vai rodar como pedido; aqui só se diz o que ele não vai ver: os
 * usos do nome SEM o prefixo no arquivo que o define, com o símbolo que contém cada um. Fora desse
 * arquivo, um uso sem prefixo seria outro símbolo com o mesmo nome — não é dito.
 */
const QUALIFICADO = /^([A-Za-z_$][\w$]*)\\?\.([A-Za-z_$][\w$]{2,})(?:\\?\()?$/;
// Prefixos que não são o nome de um tipo ou módulo: aqui o "sem prefixo" não é a mesma coisa.
const PREFIXO_DE_INSTANCIA = /^(self|this|cls|base|super|me|parent|static)$/i;
const MAX_QUALIFICADO = 10;

async function avisoQualificado(padrao, ferramenta, handlerDurationMs) {
  const [, prefixo, nome] = padrao.match(QUALIFICADO);
  if (PREFIXO_DE_INSTANCIA.test(prefixo)) return '';
  const root = resolveRoot();
  if (!root) return '';
  const sid = process.env.CONTEXT_TOOLS_SESSION_ID || process.env.CLAUDE_CODE_SESSION_ID || process.env.CLAUDE_SESSION_ID || 'sem-sessao';
  if (jaRespondido(root, `${sid}|q|${padrao.toLowerCase()}`)) return '';
  const { simboloDaLinha } = await import('./refs.mjs');
  const { buildIndex, comIntervalos } = await import('./symbols.mjs');
  const { parserForExt, codeOnlyLines } = await import('./outline.mjs');
  const { isTestFile } = await import('./lib/verification.mjs');
  const { makeT, detectLang } = await import('./lib/i18n.mjs');
  const { recordMetric } = await import('./lib/telemetry.mjs');
  const { lerTexto, relPath } = await import('./lib/roots.mjs');
  const cfg = loadConfig(root);
  const t = makeT(detectLang(cfg));
  const indice = buildIndex(root, cfg);
  // Só o arquivo que define o nome é lido: é ali que a chamada interna dispensa o prefixo.
  const locs = (indice.defs.get(nome) || []).filter((l) => !/^(key|test) /.test(l.kind) && !isTestFile(l.file));
  if (!locs.length) return '';
  const esc = (s) => s.replace(/[$]/g, '\\$');
  // Chamada solta: `Nome(` sem `.` antes — `valor.ToString()` é outro objeto, não este método.
  const chamadaSolta = new RegExp(`(?<![\\w$.])${esc(nome)}\\s*\\(`);
  const comPrefixo = new RegExp(`${esc(prefixo)}\\s*\\??\\.\\s*${esc(nome)}`);
  const semPrefixo = [];
  for (const arquivo of new Set(locs.map((l) => l.file))) {
    const abs = join(root, arquivo);
    const linhas = (lerTexto(abs) || '').split('\n');
    const codigo = codeOnlyLines(linhas, extname(abs)) || linhas;
    const definicoes = new Set(locs.filter((l) => l.file === arquivo).map((l) => l.line));
    const parser = parserForExt(extname(abs));
    const intervalos = parser ? comIntervalos(parser(linhas), linhas.length) : [];
    for (let i = 0; i < linhas.length; i++) {
      if (definicoes.has(i + 1) || !chamadaSolta.test(codigo[i] || '') || comPrefixo.test(codigo[i] || '')) continue;
      const dentro = simboloDaLinha(abs, linhas, intervalos, i + 1);
      semPrefixo.push({ file: relPath(root, abs), line: i + 1, in: dentro?.name || null });
    }
  }
  recordMetric(root, 'pretool', { host: ferramenta, outcome: semPrefixo.length ? 'qualified-hint' : 'qualified-none', patternLength: padrao.length, durationMs: handlerDurationMs() });
  if (!semPrefixo.length) return '';
  const lista = semPrefixo.slice(0, MAX_QUALIFICADO)
    .map((u) => `${u.file.replace(/\\/g, '/')}:${u.line}${u.in ? ` ${u.in}` : ''}`).join('; ');
  const mais = semPrefixo.length > MAX_QUALIFICADO ? ` (+${semPrefixo.length - MAX_QUALIFICADO})` : '';
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      additionalContext: t('pre.qualified', { q: padrao, prefix: prefixo, name: nome, n: semPrefixo.length, list: lista + mais }).slice(0, MAX_BLOCO),
    },
  });
}

/**
 * Leitura pelo shell do mesmo trecho de um arquivo que não mudou nesta sessão (lib/reread). Só
 * avisa, em uma linha; a leitura roda. Devolve null quando o comando não é uma leitura simples,
 * para o resto do hook seguir; '' quando é leitura mas não há o que dizer.
 */
async function avisoReleitura(evento, comando) {
  const { parseReadCommand, checkReread } = await import('./lib/reread.mjs');
  const leitura = parseReadCommand(comando);
  if (!leitura) return null;
  const root = resolveRoot();
  const sid = process.env.CONTEXT_TOOLS_SESSION_ID || process.env.CLAUDE_CODE_SESSION_ID
    || process.env.CLAUDE_SESSION_ID || (evento.session_id ? String(evento.session_id) : '');
  if (!root || !sid) return '';
  const cwd = typeof evento.cwd === 'string' && evento.cwd ? evento.cwd : process.cwd();
  const rep = checkReread(root, sid, cwd, leitura);
  if (!rep) return '';
  const { makeT, detectLang } = await import('./lib/i18n.mjs');
  const { recordMetric } = await import('./lib/telemetry.mjs');
  const t = makeT(detectLang(loadConfig(root)));
  recordMetric(root, 'pretool', { host: 'Bash', outcome: 'reread', times: rep.times });
  const trecho = rep.range === 'all' ? '' : `:${rep.range}`;
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      additionalContext: t('pre.reread', { file: rep.file, range: trecho, minutes: rep.minutes, times: rep.times }),
    },
  });
}

/**
 * Anota os arquivos indicados para o Stop julgar depois se o agente os usou (lib/follow-through).
 * Import tardio pelo mesmo motivo do índice; falha aqui nunca derruba a resposta.
 */
async function anotarResposta(root, sid, files) {
  if (sid === 'sem-sessao' || !files.length) return;
  try {
    const { recordAnswer } = await import('./lib/follow-through.mjs');
    recordAnswer(root, sid, [...new Set(files)].slice(0, 20));
  } catch { /* M4 */ }
}

async function main() {
  const entrada = await readHookInput();
  if (!claimToolUse(resolveRoot(), safe(() => JSON.parse(entrada), null), 'pre-tool')) return;
  const saida = await executarPreTool(entrada);
  if (saida) writeHookOutput(resolveRoot(), saida);
}

if (isMain(import.meta.url)) {
  // `main` virou async por causa do import tardio: sem o `.catch`, uma rejeição escaparia
  // do try e derrubaria o processo com exit != 0 — exatamente o que M4 proíbe.
  try { main().catch(() => {}); } catch { /* M4: silêncio, sempre exit 0 */ }
}

export { CARA_DE_SIMBOLO };
