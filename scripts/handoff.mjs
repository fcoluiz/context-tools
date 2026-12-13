#!/usr/bin/env node
// 🔀 Handoff de sessão — o que a próxima sessão precisa saber para não recomeçar do zero.
//
// POR QUE ISTO EXISTE, medido em 65 sessões reais deste workspace:
//   O custo por mensagem cresce 3,4× com o tamanho do contexto (16k numa sessão de até 1 h,
//   54k numa de 12 h+), porque cada mensagem RELÊ o contexto inteiro. E o prefixo cacheado
//   morre e é regravado: zero vezes abaixo de 1 h, mediana de 5 acima de 12 h, a 275k-445k
//   tokens por vez. As 33 sessões de 6 h+ consumiram 83% de todo o custo medido.
//
//   Fechar a sessão e abrir outra economizaria até 58% — mas só se o começo seguinte não
//   refizer a exploração toda. O ponto de equilíbrio é generoso (dá para gastar 3,4× mais
//   mensagens em blocos curtos e ainda empatar), e é esse espaço que este comando compra.
//
// O QUE ELE FAZ e o que NÃO faz:
//   Monta o que é MECÂNICO — arquivos tocados na sessão, mapas de contexto que cobrem essa
//   área, e acoplamentos históricos que ficaram sem tocar. Isso é o que dá para derivar.
//   O que ele NÃO inventa é o estado VOLÁTIL: o que foi tentado, o que falhou e por quê, qual
//   hipótese está de pé. Isso não está em lugar nenhum além da cabeça de quem trabalhou, e
//   preencher com palpite seria pior que deixar em branco — vira handoff que mente.
//
// Uso:
//   handoff.mjs                → imprime o handoff
//   handoff.mjs --salvar       → grava em .claude/handoff-<sessão>.md
//   handoff.mjs --prompt       → o handoff como prompt para colar numa sessão nova
//   handoff.mjs --compactar    → instrução de `/compact` com o que manter, para seguir na mesma sessão
//   handoff.mjs --resposta=sim|nao|compactar [--sessao=<id>]
//                              → registra a resposta do usuário à oferta de sessão nova; `sim`
//                                deixa o handoff pendente e diz como abrir a sessão nova;
//                                `compactar` imprime a instrução de `/compact`
//   handoff.mjs --retomar[=<id>]
//                              → imprime o handoff (o pendente, ou o da sessão <id>) e o apaga
//   handoff.mjs --root=<dir>

// Primeiro import: no modo host (lib/host-gate.mjs) o hook redundante sai antes de carregar o resto.
import './lib/host-gate.mjs';
import { writeFileSync, mkdirSync, existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, relative, resolve, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveRoot, findRepos, safe, loadConfig, isMain, relPath, stateDir, statePath, stateRelPrefix, runtimeHost, sanitizeModelText } from './lib/roots.mjs';
import { writeHookOutput } from './lib/hook-output.mjs';
import {
  sessionId, caminhoDoHandoff, estadoDoAviso, blocoVolatilPreenchido, lerPendente, gravarPendente,
  LIMIAR_PADRAO, limiarDeContexto, modoSemUsuario, gravarSinal,
  consumirHandoff, jaConsumidoPor, origemPorPrefixo, limparHandoffsAntigos, comandoDoHandoff,
  DIAS_RETENCAO, JANELA_AUTO_MS, principalDoOrquestrador, hostContinua, ferramentasDoRc,
} from './lib/handoff-estado.mjs';
import { bareName, parseFile } from './symbols.mjs';
import {
  transcriptDaSessao, metricasDaSessao, multiplicadorDeCusto,
  transcriptsRecentes, vereditoDaDivisao, fatosDaSessao, edicoesDepoisDe,
} from './lib/sessao.mjs';
import { makeT, detectLang } from './lib/i18n.mjs';
import { recordMetric } from './lib/telemetry.mjs';
import { updateNotice } from './update-check.mjs';
import { localCopyNotice } from './lib/local-migration.mjs';
import { fingerprintSourcesInRoot, parseSourceFingerprints, sameDigest, sameSource } from './lib/source-fingerprints.mjs';
import { isClaudeStopContinuation, readHookEvent } from './lib/hook-input.mjs';
import { loadBaselineEntry } from './lib/session-baseline.mjs';

const git = (repo, args) => safe(() => execFileSync('git', args, {
  cwd: repo, encoding: 'utf8', timeout: 20000, maxBuffer: 1 << 26, stdio: ['ignore', 'pipe', 'ignore'],
}), '');

/** Entrada gravada no SessionStart para (sessão, repo): HEAD e a sujeira que já existia. */
function entradaDaSessao(root, sid, repoPath) {
  return loadBaselineEntry(root, sid, repoPath);
}

/** HEAD gravado no SessionStart, para saber o que ESTA sessão mexeu. */
function baselineDaSessao(root, sid, repoPath) {
  const e = entradaDaSessao(root, sid, repoPath);
  return e && e.head ? e.head : null;
}

/**
 * Tira da lista o que já estava sujo quando a sessão abriu E não foi tocado desde então.
 *
 * `git diff <baseline>` compara commit contra working tree, então arruma sujeira antiga junto:
 * medido em 2026-08-04, dois arquivos modificados 20 h ANTES da sessão foram anunciados como
 * "tocados nesta sessão", e continuariam aparecendo em todo handoff até alguém commitar.
 *
 * O critério é o `mtime` gravado no SessionStart (ver `sujosNoInicio`): igual ⇒ ninguém escreveu,
 * é sujeira herdada, sai. Diferente ou ausente ⇒ fica. Erra deliberadamente para o lado de
 * MOSTRAR: handoff que esconde trabalho feito é pior que handoff com uma linha a mais, e sem
 * registro de sujeira (versão antiga do hook, sessão sem id) o comportamento é o de antes.
 */
function semSujeiraHerdada(arquivos, repoPath, entrada) {
  const sujos = entrada && entrada.sujos;
  if (!sujos || typeof sujos !== 'object') return arquivos;
  return arquivos.filter((rel) => {
    if (!(rel in sujos)) return true;
    const st = safe(() => statSync(join(repoPath, rel)), null);
    if (!st) return true;                       // sumiu/foi renomeado desde então: mudou, fica
    return st.mtimeMs !== sujos[rel];
  });
}

/**
 * Estado interno do próprio plugin. Cache de símbolos, baseline de sessão e travas mudam a
 * toda chamada — reportá-los como "trabalho desta sessão" seria a ferramenta se confundindo
 * com o trabalho. Os MAPAS (`.claude/context/*.md`) ficam de fora do filtro de propósito:
 * esses são conteúdo de verdade, e mexer neles é trabalho real.
 */
const ESTADO_DO_PLUGIN = /^\.claude\/(?!context\/)|\.symbols-cache\.json$|\.context-maps-|\.pre-tool-state|\.stop-|\.mtime-probe|\.context-tools-metrics/;

function isPluginState(root, rel) {
  if (ESTADO_DO_PLUGIN.test(rel)) return true;
  const prefix = stateRelPrefix(root);
  // No Claude, `.claude/context/` é conteúdo real e a regex acima preserva-o. O prefixo
  // inteiro só é seguro para o estado Codex (`.codex/context-tools/`) ou para um diretório de
  // estado explicitamente configurado; aplicar `.claude/` inteiro apagaria mapas do handoff.
  if (prefix && (runtimeHost() === 'codex' || process.env.CONTEXT_TOOLS_STATE_DIR)
    && rel.startsWith(prefix)) return true;
  return rel.startsWith('.codex/scripts/');
}

/**
 * SÍMBOLOS tocados, não só arquivos — e é aqui que o índice paga o próprio custo.
 *
 * "Você mexeu em `triageService.js`" quase não informa: são 14.249 linhas. "Você mexeu em
 * `registerFeedback` e `_routeUnreadableMedia`" diz onde retomar. Cruza os intervalos de linha
 * do `git diff -U0` com os intervalos que o índice já guarda para cada símbolo (`line`..`end`).
 *
 * Lê só os arquivos tocados (`parseFile`), não o índice do projeto: o índice varre a raiz
 * inteira, e num workspace sem Git na raiz, com cópias e worktrees ao lado, isso custava minutos
 * e centenas de MB a cada `Stop` e a cada ferramenta do `PostToolUse`.
 */
/**
 * Acima disto o nome do símbolo para de informar mais que o nome do arquivo — e o handoff já
 * imprime o arquivo na linha de cima. Não é detector de artefato: é teto de UTILIDADE.
 *
 * Medido nos 224 símbolos deste repo: mediana **11** linhas, p75 24, p90 59, p95 106, p99 287.
 * O maior símbolo REAL é `symbolsForCode`, com 127. Acima de 200 sobram 5 (2,2%) e os cinco são
 * o mesmo artefato: `comIntervalos` fecha um símbolo na linha anterior ao próximo de mesma
 * profundidade, então um helper de topo seguido de 30 chamadas `test(…)` — que não viram
 * símbolo — engole as 400 linhas de todas elas. Foi exatamente o que fez o handoff desta sessão
 * anunciar `function rodar` e `function preTool` como tocados, quando o que mudou foram testes
 * no meio delas.
 *
 * O teto trata o SINTOMA no lugar onde ele mente. A causa (a absorção em `comIntervalos`) segue
 * de pé e é intencional lá — para o `outline`, ler a mais é o erro barato.
 */
const MAX_SPAN_ATRIBUIVEL = 200;

/** `git diff` de vários arquivos → `arquivo → trecho do patch`, pelo `+++ b/<arquivo>`. */
function patchPorArquivo(patch) {
  const out = new Map();
  for (const bloco of patch.split(/^(?=diff --git )/m)) {
    const m = bloco.match(/^\+\+\+ b\/(.+?)\r?$/m);
    if (m) out.set(m[1], bloco);
  }
  return out;
}

function simbolosTocados(repoPath, ref, arquivos) {
  if (!arquivos.length) return new Map();
  // UM `git diff` para todos: num repo com milhares de não versionados cada chamada custa
  // segundos (o git varre a árvore), e uma por arquivo somava minutos.
  // `-U0`: só as linhas que mudaram, sem contexto — senão o intervalo incha e pega vizinho.
  const patches = patchPorArquivo(git(repoPath, ['-c', 'core.quotePath=false', '-C', repoPath, 'diff', '-U0', '--no-color', '--no-ext-diff', ref, '--', ...arquivos]));
  const out = new Map();
  for (const arq of arquivos) {
    const patch = patches.get(arq);
    if (!patch) continue;
    const cands = [];
    for (const [line, kind, end] of safe(() => parseFile(join(repoPath, arq)), []) || []) {
      const nome = bareName(kind);
      if (nome) cands.push({ nome, ini: line, fim: end || line, kind });
    }
    const faixas = [];
    for (const m of patch.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
      const ini = parseInt(m[1], 10);
      // `@@ +2 @@` (sem contagem) é UMA linha: [2,2], não [2,3]. Errar aqui por um faz o
      // intervalo encostar no símbolo seguinte e o handoff acusa quem não foi tocado —
      // exatamente o tipo de falso positivo que manda a próxima sessão para o lugar errado.
      // Contagem 0 é remoção pura: a posição ainda importa, então vira [ini, ini].
      const n = m[2] === undefined ? 1 : parseInt(m[2], 10);
      faixas.push([ini, ini + Math.max(0, n - 1)]);
    }
    if (!faixas.length) continue;
    const nomes = new Set();
    for (const [a, b] of faixas) {
      // Só símbolos de tamanho ÚTIL, e entre os que sobram o MENOR — que é o mais interno e
      // portanto o mais específico (numa classe, o método vence a classe).
      const cobrem = cands.filter((s) => s.ini <= b && s.fim >= a && s.fim - s.ini + 1 <= MAX_SPAN_ATRIBUIVEL);
      if (!cobrem.length) continue;
      let melhor = cobrem[0];
      for (const s of cobrem) if (s.fim - s.ini < melhor.fim - melhor.ini) melhor = s;
      nomes.add(melhor.kind || melhor.nome);
    }
    if (nomes.size) out.set(arq, [...nomes].slice(0, 12));
  }
  return out;
}

/** Arquivos tocados desde o baseline: commitados na sessão + ainda sujos + não rastreados. */
function tocados(root, sid, repo) {
  const entrada = entradaDaSessao(root, sid, repo.path);
  const ref = (entrada && entrada.head) || 'HEAD';
  const diff = git(repo.path, ['-C', repo.path, 'diff', '--name-only', ref]);
  const novos = git(repo.path, ['-C', repo.path, 'ls-files', '--others', '--exclude-standard']);
  const brutos = [...new Set((diff + '\n' + novos).split('\n').map((s) => s.trim()).filter(Boolean))]
    .filter((f) => !isPluginState(root, f));
  return semSujeiraHerdada(brutos, repo.path, entrada);
}

/**
 * Mapas de contexto que cobrem os arquivos tocados — e se cada um está DEFASADO.
 *
 * Com `source_digest`, compara o fingerprint atual de todos os arquivos em `covers` com o
 * digest revisado, incluindo alterações ainda sem commit. Mapas legados sem esse campo usam
 * `verified_at` como referência Git. O handoff sinaliza a diferença para a próxima sessão
 * conferir o mapa antes de confiar nele.
 */
function mapasRelevantes(repoPath, arquivos) {
  const dir = join(repoPath, '.claude', 'context');
  if (!existsSync(dir)) return [];
  const out = [];
  for (const f of safe(() => readdirSync(dir), []) || []) {
    if (!f.endsWith('.md')) continue;
    const txt = safe(() => readFileSync(join(dir, f), 'utf8'), '');
    const frontmatter = txt.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] || '';
    const cobre = [];
    let inCovers = false;
    for (const raw of frontmatter.split(/\r?\n/)) {
      const line = raw.trim();
      if (/^covers\s*:/i.test(line)) { inCovers = true; continue; }
      if (inCovers && /^-\s+/.test(line)) {
        cobre.push(line.slice(2).trim().replace(/^['"]|['"]$/g, ''));
        continue;
      }
      if (inCovers && line) inCovers = false;
    }
    const casa = cobre.filter((c) => arquivos.some((a) => a === c || a.startsWith(c.replace(/\*$/, ''))));
    if (!casa.length) continue;
    const ver = (txt.match(/^verified_at:\s*(\S+)/m) || [])[1];
    const sourceDigest = (frontmatter.match(/^source_digest:\s*(\S+)/m) || [])[1];
    const sourceFingerprintsValue = (frontmatter.match(/^source_fingerprints:\s*(.+)$/m) || [])[1];
    const sourceFingerprints = parseSourceFingerprints(sourceFingerprintsValue);
    let defasado = false;
    if (sourceDigest) {
      const current = fingerprintSourcesInRoot(repoPath, cobre);
      if (!sameDigest(current, sourceDigest)) {
        if (sourceFingerprints.present && sourceFingerprints.valid) {
          defasado = casa.some((file) => {
            const id = file.replace(/\\/g, '/');
            return !sameSource(current, id, sourceFingerprints.sources[id]);
          });
        } else defasado = true;
      }
    } else if (ver && /^[0-9a-fA-F]{7,40}$|^HEAD$/.test(ver)) {
      const mudou = git(repoPath, ['-C', repoPath, 'diff', '--name-only', ver, '--', ...casa]);
      defasado = Boolean(mudou && mudou.trim());
    }
    out.push({ nome: f.replace(/\.md$/, ''), defasado });
  }
  return out;
}

/**
 * Modo hook (`--stop-report`): avisa quando a sessão fica cara, e cala no resto do tempo.
 *
 * Limiar em 200k de contexto porque foi ali que o custo por mensagem JÁ DOBROU na curva
 * medida (119k → 16k/msg; 273k → 32k/msg). Avisar antes seria ruído; muito depois, tarde.
 *
 * Uma vez só por sessão: quem decidiu seguir já decidiu, e repetir não traz informação nova.
 * Insistir só ensina a ignorar a categoria inteira.
 */
const LIMIAR_CONTEXTO = LIMIAR_PADRAO; // em uso: limiarDeContexto() (variável ou ~/.context-tools/handoff.json)
// No Codex, tempo Ã© apenas um sinal operacional para sugerir uma nova sessÃ£o. NÃ£o Ã© um
// multiplicador de cobranÃ§a: a mÃ©trica de crÃ©ditos depende dos tokens e do modelo ativo.

/**
 * Modo hook (`--stop-report`): avisa UMA VEZ por sessão e já deixa o handoff pronto em disco.
 *
 * Limiar em 200k de contexto porque foi ali que o custo por mensagem JÁ DOBROU na curva
 * medida (119k → 16k/msg; 273k → 32k/msg). Avisar antes seria ruído; muito depois, tarde.
 *
 * Uma vez só, de propósito. Chegou a reavisar a cada +250k, e está errado: quem decidiu seguir
 * na mesma sessão já decidiu, e repetir o mesmo aviso não traz informação nova — só ensina a
 * ignorar a categoria inteira, que é o mesmo raciocínio que faz o aviso de "sem mapa" calar.
 *
 * O handoff é GERADO junto, uma vez. Assim, quando o usuário decidir fechar, ele já está lá:
 * gerar depois custaria uma volta inteira. Se o trabalho continuar e ele quiser um atualizado,
 * `--salvar` regrava sob demanda — nunca automaticamente, senão o arquivo mudaria sozinho
 * embaixo de quem já o estava lendo.
 */
/**
 * Onde começa o bloco volátil: o ÚLTIMO cabeçalho `##` do documento, por construção de `montar`.
 * Estrutural de propósito — o arquivo pode ter sido gravado em outro idioma ou por outra versão.
 */
function inicioDoVolatil(linhas) {
  for (let i = linhas.length - 1; i >= 0; i--) if (linhas[i].startsWith('## ')) return i;
  return -1;
}

/**
 * O documento FRESCO, com o bloco volátil do documento SALVO enxertado no lugar.
 *
 * Sem `salvo`, ou com o bloco dele ainda em branco, devolve o fresco intacto: não há nada a
 * preservar, e enxertar um formulário vazio por cima de outro só perderia tempo.
 */
function comVolatilDe(fresco, salvo) {
  if (!salvo || !blocoVolatilPreenchido(salvo)) return fresco;
  const lf = fresco.split('\n');
  const ls = salvo.split('\n');
  const iF = inicioDoVolatil(lf);
  const iS = inicioDoVolatil(ls);
  if (iF < 0 || iS < 0) return fresco;          // formato inesperado: não inventa, usa o fresco
  return [...lf.slice(0, iF), ...ls.slice(iS)].join('\n');
}

function stopReport(root, t, evento = {}) {
  const sid = sessionId();
  const m = metricasDaSessao(transcriptDaSessao(root, sid));
  const codex = runtimeHost() === 'codex';
  const rc = codex && ferramentasDoRc();
  // Codex mantém as métricas no handoff, mas não recebe aviso operacional de contexto/tempo:
  // a política de janela e custo depende do modelo ativo e não compensa uma regra fixa. Exceções:
  // a sessão sem usuário (ali quem escolheu o limite foi o orquestrador, e ninguém lê aviso) e a
  // thread do Remote Claude, que abre a sessão nova por `start_session` como o app do Claude.
  if (codex && !modoSemUsuario() && !rc) return;
  const elegivel = m && m.contexto >= limiarDeContexto();
  if (!elegivel) return;
  if (modoSemUsuario()) { stopSemUsuario(root, sid, m, t, evento); return; }

  const { estado, salvar } = estadoDoAviso(root, sid);
  const emitir = (texto, opts = {}) => writeHookOutput(root, {
    hookSpecificOutput: { hookEventName: 'Stop', additionalContext: texto },
  }, opts);

  const destino = caminhoDoHandoff(root, sid);

  // Principal do orquestrador: não troca de sessão, então nem aviso de sessão nova, nem prompt
  // em disco, nem lembrete. `resposta` marcada cala o resto deste fluxo e o `handoff-lembrete.mjs`.
  const principal = avisoDaPrincipal(root, sid, m, t, estado, salvar);
  if (principal !== null) { if (principal) emitir(principal); return; }
  // Host que abre a sessão nova sozinho: uma linha de custo e mais nada (nem oferta, nem `.prompt.md`).
  const host = avisoDoHost(root, sid, m, t, estado, salvar);
  if (host !== null) { if (host) emitir(host); return; }
  if (rc) { stopCodexRc(root, sid, m, t, estado, salvar); return; }

  // ---- FASE 2: o prompt, quando ele finalmente vale alguma coisa ------------------------
  //
  // O prompt NÃO pode sair junto do aviso, e isso não é economia: na hora do aviso o bloco
  // volátil acabou de ser gerado em branco, e o bloco volátil é a única parte que faz o prompt
  // valer a pena colar. Entregá-lo ali seria entregar exatamente a versão inútil — a mesma que
  // já existiu em disco e não ajudou ninguém.
  //
  // Então espera-se o agente preencher. O `Stop` dispara a cada turno, então o turno seguinte
  // ao preenchimento é o momento certo: o dado existe, e ninguém precisou lembrar de nada.
  // Mesma doutrina do veredito de divisão, que julga o par anterior porque é o único completo.
  if (estado) {
    if (estado.prompt || estado.resposta) return;            // já ofertado ou respondido: silêncio
    const doc = safe(() => readFileSync(destino, 'utf8'), null);
    // Ainda em branco: cala. Insistir a cada turno ensinaria a ignorar a categoria inteira,
    // que é a mesma assimetria que faz o aviso de "sem mapa" ser generoso ao calar.
    if (!blocoVolatilPreenchido(doc)) return;
    const prompt = safe(() => montarPrompt(root, sid, t), null);
    if (!prompt) return;
    // Vai para disco, e NÃO para o chat. Antes o prompt inteiro saía aqui para o usuário copiar;
    // agora sai só a oferta de abrir a sessão nova, e quem lê o prompt é a sessão nova
    // (`--retomar` ou o SessionStart). Colar o handoff nesta sessão gastaria contexto justamente
    // na sessão que já ficou cara. O nome cai no `handoff-*.md` que o `.gitignore` já cobre.
    const pArq = destino.replace(/\.md$/, '.prompt.md');
    const salvo = safe(() => { writeFileSync(pArq, prompt); return true; }, false);
    salvar({ ...estado, prompt: Date.now() });
    // `cap: false`: cortar a oferta no meio de um comando deixaria o agente sem como responder.
    // Se esta mensagem se perder (turno que acaba numa ferramenta que encerra o turno), o
    // `handoff-lembrete.mjs` repete a oferta uma vez no prompt seguinte, enquanto não houver resposta.
    emitir(t('ses.oferta', {
      arq: relPath(root, salvo ? pArq : destino),
      mult: multiplicadorDeCusto(m.contexto).toFixed(1),
      cmd: comandoDoHandoff(root, sid),
    }), { cap: false });
    return;
  }

  emitir(avisoDaFase1(root, sid, m, t, salvar).join('\n'));
}

/**
 * O `Stop` de uma thread Codex do Remote Claude (`CONTEXT_TOOLS_SESSION_TOOLS=remote-claude`).
 *
 * Mesmo handoff e mesma oferta da sessão Claude, numa volta só: no Codex o `additionalContext` do
 * `Stop` vira `systemMessage`, que só o usuário vê. Então o aviso BLOQUEIA o fim do turno uma vez,
 * pedindo ao agente que preencha o bloco volátil e já faça a pergunta. O `sim` abre a sessão nova
 * por `start_session` (`ho.respSimRc`). Bloquear uma vez só é a trava contra laço, como em `stopSemUsuario`.
 */
function stopCodexRc(root, sid, m, t, estado, salvar) {
  if (estado) return;
  const destino = caminhoDoHandoff(root, sid);
  const linhas = avisoDaFase1(root, sid, m, t, salvar, { rc: true });
  salvar({ aviso: Date.now(), pedido: Date.now(), prompt: Date.now() });
  // O estado gravado é a trava contra laço: sem ele (pasta de estado só de leitura), bloquear aqui
  // bloquearia o fim de todo turno. Relido do disco; não gravou, não bloqueia.
  if (!estadoDoAviso(root, sid).estado) return;
  linhas.push(t('ses.ofertaRc', {
    arq: existsSync(destino) ? relPath(root, destino) : null,
    mult: multiplicadorDeCusto(m.contexto).toFixed(1),
    // `--rc` amarra o "sim" ao fluxo do Remote Claude sem depender da variável no shell do agente.
    cmd: `${comandoDoHandoff(root, sid)} --host=codex --rc`,
  }));
  writeHookOutput(root, { decision: 'block', reason: linhas.join('\n') }, { cap: false });
}

/**
 * O `Stop` de uma sessão sem usuário (`CONTEXT_TOOLS_HANDOFF_AUTO=1`), que quem orquestra conduz.
 *
 * Mesmo handoff e mesmo estado da sessão com usuário; muda o desfecho. Não há oferta nem pergunta:
 * - aviso ainda não dado: gera o handoff e BLOQUEIA o fim do turno UMA vez, pedindo o
 *   preenchimento (sem bloquear, o turno de `claude -p` acaba e ninguém lê o pedido);
 * - aviso dado (aqui ou no meio do turno) e bloco em branco: bloqueia UMA vez para preencher;
 * - depois disso, preenchido ou não: grava o prompt de retomada e deixa a retomada pronta — o
 *   sinal de `CONTEXT_TOOLS_HANDOFF_SIGNAL` para o orquestrador ou, sem ele, o pendente que a
 *   próxima sessão nesta pasta carrega sozinha no `SessionStart`.
 * Bloquear no máximo uma vez é a trava contra laço: o `Stop` seguinte é continuação.
 */
function stopSemUsuario(root, sid, m, t, evento = {}) {
  const { estado, salvar } = estadoDoAviso(root, sid);
  const destino = caminhoDoHandoff(root, sid);
  const bloquear = (linhas) => writeHookOutput(root, { decision: 'block', reason: linhas.join('\n') }, { cap: false });
  if (!estado) {
    const linhas = avisoDaFase1(root, sid, m, t, salvar);
    salvar({ aviso: Date.now(), pedido: Date.now() });
    bloquear(linhas);
    return;
  }
  if (estado.prompt || estado.resposta) return;
  let doc = safe(() => readFileSync(destino, 'utf8'), null);
  let preenchido = blocoVolatilPreenchido(doc);
  if (!preenchido && !estado.pedido && doc) {
    salvar({ ...estado, pedido: Date.now() });
    bloquear([t('ses.semUsuario', { arq: relPath(root, destino) })]);
    return;
  }
  // Agente que não pôde gravar o arquivo (sandbox só de leitura, pasta de estado protegida) foi
  // instruído a responder na mensagem final: ela vira a resposta, para a retomada não sair vazia.
  if (!preenchido && doc) {
    const enxertado = comRespostaFinal(doc, ultimaResposta(evento, transcriptDaSessao(root, sid)));
    if (enxertado && safe(() => { writeFileSync(destino, enxertado); return true; }, false)) {
      doc = enxertado;
      preenchido = blocoVolatilPreenchido(doc);
    }
  }
  const pArq = destino.replace(/\.md$/, '.prompt.md');
  const prompt = safe(() => montarPrompt(root, sid, t), null);
  const salvo = Boolean(prompt) && safe(() => { writeFileSync(pArq, prompt); return true; }, false);
  salvar({ ...estado, prompt: Date.now(), resposta: 'auto' });
  const sinal = gravarSinal({ session: sid, root, handoff: destino, prompt: salvo ? pArq : null, context: m.contexto, filled: preenchido });
  if (!sinal && salvo) gravarPendente(root, { origem: sid, em: Date.now() });
}

/**
 * Host que corta a sessão sozinho (`CONTEXT_TOOLS_HOST_CONTINUATION=1`) e pediu o sinal
 * (`CONTEXT_TOOLS_HANDOFF_SIGNAL`): o `--prompt` que o agente roda no corte também salva o prompt
 * de retomada e grava o sinal com `trigger: 'prompt'`, para o host ler caminhos em vez de depender
 * de o agente copiar a saída. Sem as duas variáveis, `--prompt` só imprime, como sempre.
 */
function sinalizarPromptDoHost(root, sid, prompt) {
  if (!hostContinua() || !process.env.CONTEXT_TOOLS_HANDOFF_SIGNAL || !sid) return;
  const destino = caminhoDoHandoff(root, sid);
  const pArq = destino.replace(/\.md$/, '.prompt.md');
  const salvo = safe(() => { mkdirSync(stateDir(root), { recursive: true }); writeFileSync(pArq, prompt); return true; }, false);
  const m = metricasDaSessao(transcriptDaSessao(root, sid));
  gravarSinal({
    session: sid, root, handoff: destino, prompt: salvo ? pArq : null,
    context: m ? m.contexto : null,
    filled: blocoVolatilPreenchido(safe(() => readFileSync(destino, 'utf8'), null)),
    trigger: 'prompt',
  });
}

/** Teto do texto que a mensagem final leva para o handoff. */
const MAX_RESPOSTA_FINAL = 4000;

/**
 * A última mensagem do agente neste turno: a do evento do `Stop` (`last_assistant_message`, Claude
 * e Codex) ou, sem ela, a última do transcript (Claude: bloco de texto do assistente; Codex:
 * `agent_message`). Lê só a cauda. Vazio quando não acha.
 */
export function ultimaResposta(evento, transcript) {
  const doEvento = typeof evento?.last_assistant_message === 'string' ? evento.last_assistant_message.trim() : '';
  if (doEvento) return doEvento;
  const bruto = transcript ? safe(() => readFileSync(transcript, 'utf8').slice(-512 * 1024), '') : '';
  const linhas = bruto.split('\n');
  for (let i = linhas.length - 1; i >= 0; i--) {
    const o = safe(() => JSON.parse(linhas[i]), null);
    if (!o) continue;
    if (o.type === 'event_msg' && o.payload?.type === 'agent_message' && typeof o.payload.message === 'string' && o.payload.message.trim()) return o.payload.message.trim();
    if (o.type === 'assistant' && Array.isArray(o.message?.content)) {
      const texto = o.message.content.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n').trim();
      if (texto) return texto;
    }
  }
  return '';
}

/**
 * O documento com a mensagem final como resposta da PRIMEIRA pergunta do bloco volátil (as outras
 * ficam em branco: a mensagem já responde as quatro, e repartir texto livre seria inventar).
 * Estrutural, como o resto: a pergunta é a primeira `- **…**` sem resposta depois do último `##`.
 * Nada a enxertar (sem texto, sem bloco): `null`.
 */
export function comRespostaFinal(doc, resposta) {
  const texto = sanitizeModelText(resposta, MAX_RESPOSTA_FINAL);
  if (!doc || !texto) return null;
  const linhas = doc.split('\n');
  const ini = inicioDoVolatil(linhas);
  if (ini < 0) return null;
  for (let i = ini + 1; i < linhas.length; i++) {
    const m = linhas[i].match(/^(-\s+\*\*.+?\*\*)(.*)$/);
    if (m && !m[2].trim()) {
      linhas[i] = `${m[1]} ${texto}`;
      return linhas.join('\n');
    }
  }
  return null;
}

/**
 * FASE 1: o aviso, uma vez por sessão — grava o handoff e o estado, e devolve as linhas.
 *
 * Compartilhada entre o `Stop` e o `PostToolUse` (`handoff-meio-turno.mjs`). O `Stop` só dispara
 * no fim do turno, e um turno longo (uma lista de tarefas) passava de 200k para 500k+ sem nenhum
 * `Stop` no meio — medido em 2026-10-24 em 116 sessões dos últimos 30 dias que cruzaram 200k: em
 * 25 o aviso chegou 100k+ depois, no pior caso em 703k. Quem chegar primeiro avisa; o outro vê o
 * estado gravado e segue para a fase 2.
 */
/**
 * `null` quando a sessão não é uma principal ativa do orquestrador; senão o texto a emitir UMA
 * vez (só a orientação de compactar), ou `''` quando já foi emitido.
 */
function avisoDaPrincipal(root, sid, m, t, estado, salvar) {
  if (!principalDoOrquestrador(sid)) return null;
  if (estado && estado.resposta) return '';
  salvar({ ...(estado || {}), aviso: (estado && estado.aviso) || Date.now(), resposta: 'principal' });
  return t('ses.principal', { ctx: Math.round(m.contexto / 1000), cmd: comandoDoHandoff(root, sid) });
}

/**
 * `null` quando o host não cuida da continuação (`CONTEXT_TOOLS_HOST_CONTINUATION` diferente de
 * `1`); senão a linha curta de custo, UMA vez, ou `''` quando já saiu. `resposta: 'host'` cala a
 * fase 2 e o `handoff-lembrete.mjs`, como na principal do orquestrador.
 */
function avisoDoHost(root, sid, m, t, estado, salvar) {
  if (!hostContinua()) return null;
  if (estado && estado.resposta) return '';
  salvar({ ...(estado || {}), aviso: (estado && estado.aviso) || Date.now(), resposta: 'host' });
  return t('ses.host', { ctx: Math.round(m.contexto / 1000), mult: multiplicadorDeCusto(m.contexto).toFixed(1) });
}

/**
 * Quantos turnos com edição a sessão teve depois da última gravação do handoff: a régua de
 * "bloco volátil velho". O preenchimento é a última escrita no arquivo, então o `mtime` dele
 * contra o `timestamp` das edições do transcript diz o quanto o trabalho andou desde então.
 * Edições do próprio handoff (e do `.prompt.md`) não contam. `null` quando não dá para saber.
 */
function idadeDoVolatil(root, sid) {
  const arq = caminhoDoHandoff(root, sid);
  const mtime = safe(() => statSync(arq).mtimeMs, null);
  if (mtime === null) return null;
  const nome = arq.split(/[\\/]/).pop().replace(/\.md$/, '');
  const doHandoff = (p) => p.split(/[\\/]/).pop().startsWith(nome);
  return edicoesDepoisDe(transcriptDaSessao(root, sid), mtime, doHandoff);
}

/** A partir de quantos turnos com edição depois do preenchimento o bloco volátil está velho. */
const TURNOS_VOLATIL_VELHO = 1;

function avisoDaFase1(root, sid, m, t, salvar, { rc = false } = {}) {
  const destino = caminhoDoHandoff(root, sid);
  // O "já avisei" vai ANTES de montar: o hook de `PostToolUse` roda a cada ferramenta, e montar
  // pode levar minutos num workspace grande. Gravado depois, cada ferramenta chamada nesse meio
  // tempo via estado vazio e abria outro processo montando o mesmo handoff.
  salvar({ aviso: Date.now() });
  // `mkdirSync` ANTES de gravar, e a ordem é load-bearing: em projeto que ainda não tem
  // `.claude/`, o `writeFileSync` falha, o `safe` engole e o handoff nunca é escrito — morto em
  // silêncio, exatamente nos projetos que acabaram de instalar o plugin. Este bug já existiu
  // uma vez no baseline de sessão; foi reintroduzido aqui ao separar as fases e pego pelo teste.
  const gerado = safe(() => {
    mkdirSync(stateDir(root), { recursive: true });
    writeFileSync(destino, montar(root, sid, t));
    return true;
  }, false);

  const linhas = [t('ses.aviso', {
    ctx: Math.round(m.contexto / 1000),
    msgs: m.msgs,
    horas: m.horas.toFixed(1),
    mult: multiplicadorDeCusto(m.contexto).toFixed(1),
    re: m.reescritas,
    arq: gerado ? relPath(root, destino) : null,
    cmd: 'node .claude/scripts/handoff.mjs --salvar',
  })];
  // O pedido de preencher vai junto do aviso, e é dirigido ao AGENTE. Medido: o bloco volátil
  // é o que mantém o recomeço abaixo do ponto de equilíbrio de 1,75x, e o único handoff
  // auto-gerado que existiu em disco estava com ele em branco. Depender de alguém lembrar era
  // apostar o ganho inteiro na memória de quem volta.
  if (modoSemUsuario()) linhas.push(t('ses.semUsuario', { arq: gerado ? relPath(root, destino) : null }));
  else if (gerado && !rc) linhas.push(t('ses.preencha', { arq: relPath(root, destino) }));
  return linhas;
}

/**
 * Como o usuário invoca este script — DERIVADO de onde ele realmente está, não adivinhado.
 *
 * Conhecia só dois mundos (plugin e cópia em `.claude/scripts/`) e caía no segundo por padrão.
 * Existe um terceiro: um repositório que aponta os hooks para o `scripts/` da própria fonte —
 * é o caso deste repo desde 2026-08-04. Ali o aviso mandava rodar `.claude/scripts/handoff.mjs`,
 * caminho que não existe. **Numa ferramenta cuja tese é "falha visível", errar na própria
 * instrução é o pior lugar possível**, e adivinhar entre N casos sempre volta a errar quando
 * aparece o N+1. `import.meta.url` sabe a resposta sem chutar.
 *
 * `eu` é parâmetro para o teste conseguir simular os três layouts sem copiar o script.
 */
function comandoDoPlugin(root, eu = safe(() => fileURLToPath(import.meta.url), null)) {
  // Rodando como plugin, a variável é a forma portátil: o caminho real fica dentro da
  // instalação do plugin e não diz nada a quem lê.
  if (process.env.PLUGIN_ROOT) return '"$PLUGIN_ROOT/scripts/handoff.mjs"';
  if (process.env.CLAUDE_PLUGIN_ROOT) return '"$CLAUDE_PLUGIN_ROOT/scripts/handoff.mjs"';
  if (!eu) return '.claude/scripts/handoff.mjs';
  const rel = relative(root, eu).replace(/\\/g, '/');
  // Fora da raiz (`..`) não há caminho relativo útil — melhor o absoluto que uma mentira curta.
  return rel && !rel.startsWith('..') ? rel : `"${eu.replace(/\\/g, '/')}"`;
}

/**
 * SessionStart: o laço que faltava — dizer se a ÚLTIMA divisão de sessão compensou.
 *
 * O plugin manda dividir desde que existe, e até agora ninguém sabia se dividir funcionou. Isto
 * julga o par (sessão que fechou cara → sessão que a sucedeu), que só está completo agora: no
 * início da sucessora, o aquecimento dela ainda não tinha acontecido, e julgar o que não
 * aconteceu seria inventar.
 *
 * Uma vez por sessão, informativo, sem LLM e sem rede. Cala quando não há divisão para julgar,
 * que é o caso mais comum — veredito sobre divisão que não houve seria ruído com cara de medida.
 */
function relatorioDeDivisao(root, t) {
  // O veredito de divisÃ£o usa a curva medida do Claude. No Codex, o modo operacional Ã© um
  // lembrete por tempo; nÃ£o devemos publicar uma conclusÃ£o de custo que nÃ£o foi medida nele.
  if (runtimeHost() === 'codex') return;
  const sid = sessionId();
  const recentes = transcriptsRecentes(root, sid, 2);
  if (recentes.length < 2) return;
  // [0] é a mais recente (a sucessora), [1] a que veio antes dela (a que fechou cara).
  const sucessora = metricasDaSessao(recentes[0].caminho);
  const anterior = metricasDaSessao(recentes[1].caminho);
  const v = vereditoDaDivisao(anterior, sucessora, LIMIAR_CONTEXTO);
  if (!v) return;

  const chave = { ganhou: 'ses.verGanhou', empatou: 'ses.verEmpatou', perdeu: 'ses.verPerdeu' }[v.veredito];
  const texto = [
    t(chave, {
      ctx: Math.round(v.contextoAnterior / 1000),
      msgs: v.msgsAteEdit,
      razao: v.razao.toFixed(1),
      eco: Math.abs(v.economia).toFixed(0),
    }),
    t('ses.verFonte'),
  ].join('\n');

  return texto;
}

/**
 * SessionStart: a sessão nova carrega sozinha o handoff que o usuário aceitou retomar.
 *
 * É o caminho do terminal: o usuário responde `sim`, digita `/clear` (ou abre outra sessão nesta
 * pasta) e não precisa colar nada. No app desktop o agente abre a sessão nova mandando-a rodar
 * `--retomar`; se ela abrir nesta mesma pasta, este hook já carregou, e o `--retomar` responde
 * "já carregado". Consumir apaga o handoff: carregado uma vez, ele não volta em outra sessão.
 *
 * Só em `startup`/`clear`: `resume` e `compact` continuam uma sessão que já tem o próprio contexto.
 * E nunca na própria sessão de origem, nem depois de `JANELA_AUTO_MS`.
 */
function retomadaAutomatica(root, t, evento) {
  if (runtimeHost() === 'codex') return '';
  const pendente = lerPendente(root);
  if (!pendente) return '';
  const atual = evento.session_id || sessionId();
  if (!atual || atual === pendente.origem) return '';
  if (evento.source && !['startup', 'clear'].includes(evento.source)) return '';
  if (!(Date.now() - pendente.em <= JANELA_AUTO_MS)) return '';
  const texto = consumirHandoff(root, pendente.origem, atual);
  if (!texto) { gravarPendente(root, null); return ''; }
  return `${t('ho.retomadaAuto', { sid: String(pendente.origem).slice(0, 8) })}\n\n${texto.trim()}`;
}

/**
 * Saída única do `SessionStart` deste script: a retomada aceita e o veredito da divisão vão para o
 * AGENTE (`additionalContext`) e os avisos de versão nova e de cópia local antiga vão para o USUÁRIO
 * (`systemMessage`) — quem atualiza ou migra a instalação é a pessoa, não o modelo. Uma escrita só, porque duas no stdout não são JSON.
 */
async function sessionStart(root, cfg, t) {
  // Evento do hook no stdin (`session_id`, `source`); vazio quando rodado à mão.
  const evento = await readHookEvent();
  safe(() => limparHandoffsAntigos(root), 0);
  const retomada = safe(() => retomadaAutomatica(root, t, evento), '');
  const texto = [retomada, relatorioDeDivisao(root, t)].filter(Boolean).join('\n\n');
  const aviso = [
    safe(() => updateNotice(cfg, { lang: detectLang(cfg) }), ''),
    safe(() => localCopyNotice(root, { host: runtimeHost(), t }), ''),
  ].filter(Boolean).join('\n');
  if (!texto && !aviso) return;
  writeHookOutput(root, {
    ...(texto ? { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: texto } } : {}),
    ...(aviso ? { systemMessage: aviso } : {}),
  });
}

/**
 * O handoff como PROMPT para colar, não como arquivo para ler.
 *
 * O arquivo serve a quem abre o repositório; o prompt serve a quem abre uma sessão nova, que é
 * o momento em que o handoff vale alguma coisa. Sem isto, "copiar e colar" significava o usuário
 * abrir o arquivo, selecionar o pedaço certo e montar o enquadramento à mão — atrito bastante
 * para o hábito não pegar, e o hábito é a variável de que os 19-27% dependem.
 */
function montarPrompt(root, sid, t) {
  // PREFERE O ARQUIVO SALVO. Regenerar aqui apagaria o bloco volátil que alguém acabou de
  // preencher — e o bloco volátil é a única parte que faz o prompt valer alguma coisa.
  // Regenerar só quando não há arquivo, que é o caso de quem pede o prompt sem ter salvado.
  // MESCLA, não escolhe. O bloco volátil vem do arquivo salvo — regenerá-lo apagaria o que
  // alguém acabou de escrever, e ele é a única parte que faz o prompt valer. O bloco MECÂNICO
  // vem fresco do git, sempre: ele é derivável, e congelá-lo junto foi um erro de desenho
  // pego em produção no mesmo dia. Numa sessão longa, o handoff preenchido cedo entregava no
  // fim uma lista de arquivos velha, com símbolos de antes de uma correção de rótulo e um
  // "próximo passo" que já tinha sido feito três vezes.
  //
  // Preservar o que ninguém consegue derivar e regenerar o que se deriva sozinho é a mesma
  // divisão que o resto deste arquivo já faz — ela só não estava sendo aplicada aqui.
  const salvo = safe(() => readFileSync(caminhoDoHandoff(root, sid), 'utf8'), null);
  const doc = comVolatilDe(montar(root, sid, t), salvo);
  const idade = blocoVolatilPreenchido(salvo) ? idadeDoVolatil(root, sid) : null;
  // Tira o cabeçalho e o bloco de métricas: quem cola quer o ESTADO, não o custo da sessão que
  // já acabou. O que sobra é o que a sessão nova precisa para não recomeçar do zero.
  //
  // O bloco volátil também é RE-ROTULADO aqui. No arquivo ele se chama "preencha antes de
  // fechar" e vem com o aviso de que está em branco de propósito — as duas coisas certas para
  // quem vai preencher, e as duas ERRADAS num prompt onde ele já está preenchido: o documento
  // mandava fazer o que ele mesmo já mostrava feito, na cara de quem acabou de colá-lo.
  //
  // TUDO aqui é ESTRUTURAL — nenhuma comparação de texto traduzido sobrou nesta função.
  //
  // O documento tem uma forma fixa, garantida por `montar`: título `#`, bloco de métricas, e
  // daí em diante só seções `##`, sendo o bloco volátil a última. Então "cabeçalho" é
  // exatamente "o que vem antes do primeiro `##`", e o bloco volátil é "o último `##`".
  //
  // Isto já era regex de texto traduzido (`^Esta sessão:|^This session:`) e o modo de falha era
  // silencioso e chato de achar: idioma novo no i18n, ou handoff gerado por outra versão, e o
  // bloco de métricas vazava para o prompt sem ninguém perceber. A primeira tentativa de
  // consertar o re-rótulo do bloco volátil comparando string traduzida FALHOU no teste, com um
  // documento em português lido com config em inglês — a mesma armadilha, um nível acima.
  const linhas = doc.split('\n');
  const iVol = inicioDoVolatil(linhas);
  if (iVol >= 0) {
    linhas[iVol] = `## ${t('ho.volatilPrompt')}`;
    // Só apaga se ali houver mesmo prosa: num documento sem o aviso, a linha seguinte já é uma
    // das perguntas (`- **…**`) ou está vazia, e engoli-la perderia conteúdo real.
    const seguinte = linhas[iVol + 1];
    if (seguinte && seguinte.trim() && !seguinte.startsWith('-')) linhas[iVol + 1] = '';
  }
  // O cabeçalho é tudo que vem antes da primeira seção. Sem `##` no documento (formato futuro,
  // arquivo truncado), preserva tudo: cortar às cegas perderia conteúdo, e a regra deste
  // projeto é errar para o lado de MOSTRAR.
  const iPrimeiraSecao = linhas.findIndex((l) => l.startsWith('## '));
  const corpo = (iPrimeiraSecao >= 0 ? linhas.slice(iPrimeiraSecao) : linhas).join('\n').trim();
  // A origem vem do arquivo SALVO quando há um: é ele que diz quando e sobre qual commit o bloco
  // volátil foi escrito. O cabeçalho fresco só cobre o caso de quem pede o prompt sem ter salvado.
  const meta = metaDoHandoff(salvo) || metaDoHandoff(doc);
  const origem = meta && meta.session ? t('ho.promptOrigem', {
    sid: meta.session, quando: meta.created, branch: meta.branch, head: meta.head,
  }) : null;
  // Bloco velho vai assim mesmo (o que falhou continua verdade), mas avisado: quem lê o prompt
  // é a sessão nova, que não tem como reescrevê-lo.
  const velho = idade !== null && idade >= TURNOS_VOLATIL_VELHO ? t('ho.promptVelho', { n: idade }) : null;
  return [t('ho.promptCabecalho'), '', ...(origem ? [origem, ''] : []), ...(velho ? [velho, ''] : []), corpo, '', t('ho.promptRodape')].join('\n');
}

/**
 * Cabeçalho do handoff: a que sessão ele pertence, quando foi escrito e sobre qual commit.
 *
 * Frontmatter YAML no topo, antes do título. Fica fora do prompt sem nenhum código novo, porque o
 * corte do `montarPrompt` já descarta tudo antes do primeiro `##`. `handoff: 1` é a versão do
 * formato, para uma versão futura reconhecer um arquivo antigo em vez de adivinhar.
 */
function cabecalhoDoHandoff(root, sid) {
  const branch = git(root, ['-C', root, 'rev-parse', '--abbrev-ref', 'HEAD']).trim();
  const head = git(root, ['-C', root, 'rev-parse', '--short', 'HEAD']).trim();
  return [
    '---',
    'handoff: 1',
    `session: ${sid || 'unknown'}`,
    `created: ${new Date().toISOString().replace(/\.\d+Z$/, 'Z')}`,
    ...(branch && head ? [`branch: ${branch}`, `head: ${head}`] : []),
    '---',
  ];
}

function metaDoHandoff(doc) {
  const bloco = doc && doc.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!bloco) return null;
  const meta = {};
  for (const l of bloco[1].split(/\r?\n/)) {
    const m = l.match(/^(\w+):\s*(.*)$/);
    if (m) meta[m[1]] = m[2].trim();
  }
  return meta;
}

/** Quantos arquivos por repo o handoff lista; os símbolos só são buscados para esses. */
const MAX_ARQUIVOS_LISTADOS = 40;

/** Teto em caracteres das seções de comandos git/gh e de tarefas, para o handoff não inchar. */
const MAX_CHARS_GIT = 6000;
const MAX_CHARS_TAREFAS = 3000;

/**
 * Linhas que cabem em `max` caracteres. `doFim`: guarda as últimas (comandos: o mais recente é o
 * que mais importa); senão as primeiras (tarefas, na ordem em que foram criadas).
 */
function caber(linhas, max, doFim = false) {
  const lista = doFim ? [...linhas].reverse() : linhas;
  const out = [];
  let total = 0;
  for (const l of lista) {
    if (total + l.length + 1 > max) break;
    out.push(l);
    total += l.length + 1;
  }
  return doFim ? out.reverse() : out;
}

/** Os comandos git/gh do transcript em Markdown: `- $ comando` e, embaixo, o começo da saída. */
function linhasDeGit(git) {
  return caber(git.map((g) => `- \`$ ${g.comando.replace(/`/g, "'")}\`${g.saida ? `\n  → ${g.saida}` : ''}`), MAX_CHARS_GIT, true);
}

function linhasDeTarefas(tarefas) {
  return caber(tarefas.map((x) => `- [${x.status || '?'}] ${x.texto}`), MAX_CHARS_TAREFAS);
}

/**
 * Teto do conjunto de trabalho: 15 arquivos em ~2.400 caracteres (~600 tokens). Medido pelo Remote
 * Claude em 136 cortes reais (não remedido aqui): a sucessora relia arquivos já lidos pela
 * antecessora em 49% dos pares, quase sempre os fontes em edição.
 */
const MAX_CONJUNTO_LISTADO = 15;
const MAX_CHARS_CONJUNTO = 2400;

/**
 * Os arquivos que a sessão leu ou editou, o mais recente primeiro, relativos à raiz e com uma nota
 * (editado, lido, trechos). Só arquivos que existem DENTRO da raiz e não são estado do plugin;
 * nunca o conteúdo. Vazio quando nada sobra.
 */
function linhasDoConjunto(root, conjunto, t) {
  const raiz = resolve(root);
  const itens = [];
  for (const a of conjunto || []) {
    const abs = isAbsolute(a.caminho) ? resolve(a.caminho) : resolve(raiz, a.caminho);
    // Fora da raiz (`..`, outro drive no Windows) fica de fora: a sessão nova não trabalha lá.
    const rel = relative(raiz, abs).replace(/\\/g, '/');
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) continue;
    if (isPluginState(root, rel) || !safe(() => statSync(abs).isFile(), false)) continue;
    const nota = a.editado ? t('ho.conjEditado')
      : a.inteiro || !a.trechos.length ? t('ho.conjLido') : `${t('ho.conjLido')} ${a.trechos.join(', ')}`;
    itens.push(`- \`${sanitizeModelText(rel, 200).replace(/`/g, "'")}\` (${nota})`);
  }
  const listadas = caber(itens.slice(0, MAX_CONJUNTO_LISTADO), MAX_CHARS_CONJUNTO);
  if (itens.length > listadas.length) listadas.push(`- … +${itens.length - listadas.length}`);
  return listadas;
}

/** Por repositório, os arquivos que esta sessão tocou e, em cada um, os símbolos. */
function arquivosDaSessao(root, sid) {
  const out = [];
  for (const repo of findRepos(root, { requireGit: true })) {
    const arquivos = tocados(root, sid, repo);
    if (!arquivos.length) continue;
    const ref = baselineDaSessao(root, sid, repo.path) || 'HEAD';
    // Um `git diff` e uma leitura por arquivo: com milhares de não versionados (pasta de
    // artefatos fora do `.gitignore`), buscar todos custava minutos para listar só 40.
    const simbolos = safe(() => simbolosTocados(repo.path, ref, arquivos.slice(0, MAX_ARQUIVOS_LISTADOS)), new Map());
    out.push({ repo, arquivos, simbolos });
  }
  return out;
}

/**
 * As quatro respostas do bloco volátil, na ordem das perguntas (`ho.q1`..`ho.q4`). Estrutural,
 * como o resto: o último `##` e as linhas `- **…**`, sem comparar o texto traduzido da pergunta.
 */
function respostasDoVolatil(doc) {
  if (!doc || !blocoVolatilPreenchido(doc)) return [];
  const linhas = doc.split('\n');
  const respostas = [];
  for (const l of linhas.slice(inicioDoVolatil(linhas) + 1)) {
    const m = l.match(/^- \*\*.+?\*\*\s*(.*)$/);
    if (m) respostas.push(m[1].trim());
    else if (respostas.length && l.trim()) respostas[respostas.length - 1] += ` ${l.trim()}`;
  }
  return respostas.map((r) => sanitizeModelText(r, 400));
}

/**
 * `--compactar`: para quem prefere seguir na MESMA sessão. NÃO é mais barato que dividir: o
 * `/compact` paga uma chamada a mais que lê o contexto inteiro, e o resumo perde detalhe. Por
 * isso, na oferta, ele é a última opção, e a sessão nova segue como a recomendada.
 *
 * O resumo da compactação perde justamente o que não dá para reconstruir: o caminho exato, a
 * mensagem de erro literal e a restrição que o usuário disse uma vez. Isto entrega a instrução de
 * foco pronta, com o que o handoff já sabe — o mecânico (arquivos, símbolos, erros do transcript)
 * e, quando preenchido, o volátil. A restrição vem na frente: é a que mais custa perder.
 *
 * No Claude, `/compact <instrução>`. O `/compact` do Codex não recebe instrução, então ali o mesmo
 * texto vai como a mensagem seguinte à compactação, que entra inteira no contexto novo.
 */
function montarCompactacao(root, sid, t) {
  const salvo = safe(() => readFileSync(caminhoDoHandoff(root, sid), 'utf8'), null);
  const respostas = respostasDoVolatil(salvo);
  // Bloco preenchido cedo numa sessão longa: "próximo passo" já feito há muitos turnos. As
  // restrições do usuário seguem valendo; o resto sai, e o agente reescreve o próximo passo.
  const idade = respostas.length ? idadeDoVolatil(root, sid) : null;
  const velho = idade !== null && idade >= TURNOS_VOLATIL_VELHO;
  const [feito, falhou, proximo] = velho ? [] : respostas;
  const restricoes = respostas[3];
  const fatos = fatosDaSessao(transcriptDaSessao(root, sid));
  const arquivos = [];
  for (const { repo, arquivos: lista, simbolos } of arquivosDaSessao(root, sid)) {
    for (const a of lista) {
      const nome = repo.name === '.' ? a : `${repo.name}/${a}`;
      const s = (simbolos.get(a) || []).slice(0, 3);
      arquivos.push(s.length ? `${nome} (${s.join(', ')})` : nome);
    }
  }
  const erros = fatos ? fatos.falhas.slice(-4) : [];
  // Os últimos comandos git/gh (sem a saída) dizem o que já foi commitado, enviado ou mesclado: é o
  // que evita repetir um push ou um merge depois do resumo. Tarefas: só as que não terminaram.
  const gitRecente = fatos ? fatos.git.slice(-5).map((g) => g.comando.slice(0, 120)) : [];
  const abertas = fatos ? fatos.tarefas.filter((x) => !/^(completed|done)$/i.test(x.status)).slice(0, 8).map((x) => x.texto.slice(0, 120)) : [];
  const partes = [
    [t('ho.cpRestricoes'), restricoes],
    [t('ho.cpProximo'), proximo],
    [t('ho.cpErros'), erros.length ? erros.map((e) => `"${e}"`).join('; ') : ''],
    [t('ho.cpArquivos'), arquivos.length ? arquivos.slice(0, 15).join(', ') + (arquivos.length > 15 ? ` +${arquivos.length - 15}` : '') : ''],
    [t('ho.cpTarefas'), abertas.join('; ')],
    [t('ho.cpGit'), gitRecente.map((c) => `"${c}"`).join('; ')],
    [t('ho.cpFalhou'), falhou],
    [t('ho.cpFeito'), feito],
  ].filter(([, v]) => v);
  const codex = runtimeHost() === 'codex';
  const foco = [t(codex ? 'ho.cpFocoCodex' : 'ho.cpFoco'), ...partes.map(([k, v]) => `${k}: ${v.replace(/\.$/, '')}.`)]
    .join(' ').slice(0, 2500);
  const linhas = [codex ? t('ho.cpCodex') : t('ho.cpClaude'), '', codex ? foco : `/compact ${foco}`];
  const arq = relPath(root, caminhoDoHandoff(root, sid));
  if (velho) linhas.push('', t('ho.cpVelho', { arq, n: idade }));
  else if (!restricoes && !proximo) linhas.push('', t('ho.cpVazio', { arq }));
  return linhas.join('\n');
}

/**
 * Monta o handoff. Separado do `main` porque o hook de `Stop` também o gera — e gerar duas
 * versões diferentes do mesmo documento seria pior que não ter nenhuma.
 */
function montar(root, sid, t) {
  const linhas = [...cabecalhoDoHandoff(root, sid)];
  linhas.push(`# ${t('ho.titulo')} — ${new Date().toISOString().slice(0, 16).replace('T', ' ')}`);

  const m = metricasDaSessao(transcriptDaSessao(root, sid));
  if (m) {
    linhas.push('');
    linhas.push(t(m.host === 'codex' ? 'ho.porqueCodex' : 'ho.porque', {
      msgs: m.msgs,
      ctx: Math.round(m.contexto / 1000),
      horas: m.horas.toFixed(1),
      mult: multiplicadorDeCusto(m.contexto).toFixed(1),
      re: m.reescritas,
      janela: m.janela ? Math.round(m.janela / 1000) : null,
      percentual: m.percentualContexto == null ? null : (m.percentualContexto * 100).toFixed(0),
      input: m.totalInputTokens,
      cached: m.totalCachedInputTokens,
      output: m.totalOutputTokens,
      compactacoes: m.compactacoes,
      rate: m.rateLimits && m.rateLimits.primary ? m.rateLimits.primary.used_percent : null,
    }));
  }

  const fatos = fatosDaSessao(transcriptDaSessao(root, sid));
  if (fatos && (fatos.ferramentas.length || fatos.edicoes.length || fatos.comandos || fatos.falhas.length)) {
    linhas.push('');
    linhas.push(`## ${t('ho.fatos')}`);
    linhas.push(t('ho.fatosAviso'));
    if (fatos.ferramentas.length) linhas.push(t('ho.ferramentas', { lista: fatos.ferramentas.join(', ') }));
    if (fatos.edicoes.length) linhas.push(t('ho.edicoes', { lista: fatos.edicoes.join(', ') }));
    if (fatos.comandos) linhas.push(t('ho.comandos', { n: fatos.comandos }));
    if (fatos.falhas.length) linhas.push(t('ho.falhas', { lista: fatos.falhas.join(' | ') }));
    if (fatos.parcial) linhas.push(t('ho.fatosParcial'));
  }
  // Seções próprias (`##`), antes do bloco volátil, que precisa seguir o último `##`.
  if (fatos && fatos.tarefas.length) {
    linhas.push('');
    linhas.push(`## ${t('ho.tarefas')}`);
    linhas.push(...linhasDeTarefas(fatos.tarefas));
  }
  if (fatos && fatos.git.length) {
    linhas.push('');
    linhas.push(`## ${t('ho.git')}`);
    linhas.push(t('ho.gitAviso'));
    linhas.push(...linhasDeGit(fatos.git));
  }
  // O que a sessão já leu: sem isto, a sessão nova relê os mesmos fontes para "se situar".
  const conjunto = fatos ? linhasDoConjunto(root, fatos.conjunto, t) : [];
  if (conjunto.length) {
    linhas.push('');
    linhas.push(`## ${t('ho.conjunto')}`);
    linhas.push(t('ho.conjuntoAviso'));
    linhas.push(...conjunto);
  }

  let algumArquivo = false;
  for (const { repo, arquivos, simbolos } of arquivosDaSessao(root, sid)) {
    algumArquivo = true;
    linhas.push('');
    linhas.push(`## ${repo.name === '.' ? t('ho.repo') : repo.name} — ${arquivos.length} ${t('ho.arquivos')}`);
    for (const a of arquivos.slice(0, MAX_ARQUIVOS_LISTADOS)) {
      const s = simbolos.get(a);
      // O símbolo é o que faz este bloco valer: dizer "mexeu no arquivo de 14 mil linhas"
      // não ajuda a retomar; dizer QUAL função, sim.
      linhas.push(s && s.length ? `- \`${a}\` → ${s.map((x) => `\`${x}\``).join(', ')}` : `- \`${a}\``);
    }
    if (arquivos.length > MAX_ARQUIVOS_LISTADOS) linhas.push(`- … +${arquivos.length - MAX_ARQUIVOS_LISTADOS}`);

    const mapas = mapasRelevantes(repo.path, arquivos);
    if (mapas.length) {
      linhas.push('');
      linhas.push(t('ho.mapas', {
        lista: mapas.map((x) => `\`${x.nome}\`${x.defasado ? ` ${t('ho.defasado')}` : ''}`).join(', '),
      }));
      if (mapas.some((x) => x.defasado)) linhas.push(t('ho.defasadoAviso'));
    }
  }
  // Sob um `##`, e não solto. O `montarPrompt` corta o cabeçalho pela ESTRUTURA — tudo antes do
  // primeiro `##` — e esta linha era a única coisa do documento que ficava fora de qualquer
  // seção. Deixá-la solta obrigaria o corte a voltar a reconhecer texto traduzido, que é
  // exatamente o acoplamento que a onda 4 veio remover.
  if (!algumArquivo) {
    linhas.push('');
    linhas.push(`## ${t('ho.repo')}`);
    linhas.push(t('ho.semArquivo'));
  }

  // O pedaço que a ferramenta NÃO tem como saber, e que é justamente o que mais encurta o
  // começo da próxima sessão. Fica como formulário, nunca preenchido por palpite.
  linhas.push('');
  linhas.push(`## ${t('ho.volatil')}`);
  linhas.push(t('ho.volatilAviso'));
  linhas.push('');
  for (const k of ['ho.q1', 'ho.q2', 'ho.q3', 'ho.q4']) linhas.push(`- **${t(k)}** `);
  return linhas.join('\n') + '\n';
}

/**
 * `--resposta=sim|nao`: o que o usuário escolheu na pergunta que a oferta do `Stop` pede.
 *
 * Gravar a resposta é o que cala o lembrete do `UserPromptSubmit`: sem ela, o hook não tem como
 * saber se a oferta chegou ao usuário. `sim` deixa o handoff pendente para a sessão nova e
 * imprime como abri-la; o prompt é regravado do arquivo atual, porque o bloco volátil pode ter
 * mudado desde a oferta.
 */
function responder(root, sid, resposta, t) {
  const { estado, salvar } = estadoDoAviso(root, sid);
  const destino = caminhoDoHandoff(root, sid);
  const sim = /^(s|sim|y|yes)$/i.test(String(resposta).trim());
  const compactar = /^(compactar|compact)$/i.test(String(resposta).trim());
  salvar({ ...(estado || {}), resposta: sim ? 'sim' : compactar ? 'compactar' : 'nao', respondido: Date.now() });
  if (compactar) {
    console.log(t('ho.respCompactar', { arq: relPath(root, destino), dias: DIAS_RETENCAO }));
    console.log('');
    console.log(montarCompactacao(root, sid, t));
    return;
  }
  if (!sim) { console.log(t('ho.respNao', { arq: relPath(root, destino), dias: DIAS_RETENCAO })); return; }
  if (!existsSync(destino)) { console.log(t('ho.retomarNada')); return; }
  const pArq = destino.replace(/\.md$/, '.prompt.md');
  safe(() => writeFileSync(pArq, montarPrompt(root, sid, t)), null);
  gravarPendente(root, { origem: sid, em: Date.now() });
  const rc = runtimeHost() === 'codex' && (process.argv.includes('--rc') || ferramentasDoRc());
  console.log(t(rc ? 'ho.respSimRc' : 'ho.respSim', {
    cmd: `${comandoDoHandoff(root)}${rc ? ' --host=codex' : ''} --retomar=${String(sid).slice(0, 8)}`,
    prompt: relPath(root, pArq),
  }));
}

/** `--retomar[=<id>]`: imprime o handoff para a sessão nova e o apaga do disco. */
function retomar(root, id, t) {
  const atual = sessionId();
  const origem = id ? origemPorPrefixo(root, id) : (lerPendente(root) || {}).origem;
  const texto = origem ? consumirHandoff(root, origem, atual) : null;
  if (texto) { console.log(texto.trim()); return; }
  console.log(jaConsumidoPor(root, atual) ? t('ho.retomarJa') : t('ho.retomarNada'));
}

async function main() {
  const args = process.argv.slice(2);
  const root = resolveRoot(args);
  const cfg = loadConfig(root);
  const t = makeT(detectLang(cfg));
  if (args.includes('--stop-report')) {
    // Continuação de um `Stop` bloqueado: com usuário, cala (anti-laço). Sem usuário, é justamente
    // o `Stop` em que o handoff já preenchido vira retomada — e ali nunca se bloqueia de novo.
    // O evento também é lido no Codex: a sessão sem usuário usa a última mensagem do agente.
    const evento = await readHookEvent();
    if (!isClaudeStopContinuation(evento, runtimeHost()) || modoSemUsuario()) stopReport(root, t, evento);
    return;
  }
  if (args.includes('--session-start')) { await sessionStart(root, cfg, t); return; }
  const valor = (nome) => {
    const a = args.find((x) => x === nome || x.startsWith(`${nome}=`));
    return a === undefined ? undefined : (a.includes('=') ? a.slice(a.indexOf('=') + 1) : '');
  };
  const sid = valor('--sessao') || sessionId();

  if (args.includes('--prompt')) {
    const prompt = montarPrompt(root, sid, t);
    console.log(prompt);
    sinalizarPromptDoHost(root, sid, prompt);
    return;
  }
  if (args.includes('--compactar') || args.includes('--compact')) { console.log(montarCompactacao(root, sid, t)); return; }
  if (valor('--resposta') !== undefined) { responder(root, sid, valor('--resposta'), t); return; }
  if (valor('--retomar') !== undefined) { retomar(root, valor('--retomar'), t); return; }

  const texto = montar(root, sid, t);
  if (args.includes('--salvar')) {
    const destino = caminhoDoHandoff(root, sid);
    safe(() => { mkdirSync(stateDir(root), { recursive: true }); writeFileSync(destino, texto); }, null);
    console.log(t('ho.salvo', { f: relPath(root, destino) }));
    console.log('');
  }
  console.log(texto);
}

if (isMain(import.meta.url)) {
  const started = Date.now();
  const root = resolveRoot(process.argv.slice(2));
  try { await main(); } catch (e) { console.log(`handoff: ${e && e.message ? e.message : e}`); }
  finally {
    const args = process.argv.slice(2);
    recordMetric(root, 'handoff', {
      mode: args.includes('--stop-report') ? 'stop-report' : args.includes('--session-start') ? 'session-start'
        : args.includes('--prompt') ? 'prompt' : args.includes('--compactar') || args.includes('--compact') ? 'compact' : args.some((a) => a.startsWith('--resposta')) ? 'answer'
          : args.some((a) => a.startsWith('--retomar')) ? 'resume' : args.includes('--salvar') ? 'save' : 'preview',
      durationMs: Date.now() - started,
    });
  }
}

// Exportado para teste; o resto do módulo é CLI e hook.
export { comandoDoPlugin, MAX_SPAN_ATRIBUIVEL, mapasRelevantes };
// Para o `handoff-meio-turno.mjs`, que avisa no meio do turno com o mesmo texto e o mesmo estado.
export { avisoDaFase1, avisoDaPrincipal, avisoDoHost, LIMIAR_CONTEXTO };
