// Leitura do transcript da SESSÃO ATUAL — a única fonte que sabe o que uma sessão está
// custando enquanto ela acontece.
//
// O Claude Code grava cada sessão em `~/.claude/projects/<projeto>/<sessionId>.jsonl`, com o
// `usage` de cada requisição. Foi daí que saiu toda a análise de custo deste plugin; aqui a
// mesma leitura serve em tempo real, para o aviso e para o handoff.
//
// Regra desta lib: nunca lançar. Transcript ausente, formato mudado, permissão negada — tudo
// vira `null` ou zero. Ela alimenta um hook, e hook que quebra derruba a sessão do usuário.

import { readFileSync, readdirSync, existsSync, statSync, openSync, readSync, closeSync } from 'node:fs';
import { join, resolve } from 'node:path';
// `statSync` e `readdirSync` já vinham do topo — `transcriptsRecentes` reusa os dois.
import { homedir } from 'node:os';
import { safe, sanitizeModelText } from './roots.mjs';

/**
 * Pasta de transcripts do projeto. O Claude Code codifica a raiz no nome: `C:\Meus Projetos`
 * vira `C--Meus-Projetos`. Como a regra exata pode mudar entre versões, tenta a codificação
 * conhecida e cai para "a pasta com o transcript mais recente" — que é quase sempre a certa,
 * e é melhor que desistir.
 *
 * `base` é parâmetro só para o teste poder montar um `~/.claude/projects` de mentira. Em
 * produção ninguém passa: um teste que escrevesse na pasta real de transcripts do usuário para
 * exercitar a codificação seria pior que o bug que ele guarda.
 */
export function pastaDeTranscripts(root, base = join(homedir(), '.claude', 'projects')) {
  // Escotilha explícita: aponta DIRETO para a pasta que contém os `<sessionId>.jsonl`, pulando
  // a codificação. Existe pelo mesmo motivo de `CONTEXT_MAPS_ROOT` — sem ela, todo o bloco de
  // custo de sessão era intestável ponta a ponta, e o que não se testa é o que quebra calado
  // (foi assim que o bug do worktree passou despercebido). Serve também a quem tenha o diretório
  // de dados do Claude Code fora do lugar padrão.
  const forcada = process.env.CONTEXT_TOOLS_TRANSCRIPTS;
  if (forcada && existsSync(forcada)) return forcada;
  if (!existsSync(base)) return null;
  // Cada separador vira UM traço, sem colapsar runs, e espaço e PONTO contam como separador:
  // `C:\Meus Projetos` → `C--Meus-Projetos` (o `:` e a `\` viram dois traços seguidos), e
  // `...\.claude\worktrees\x` → `...--claude-worktrees-x` (a `\` e o `.` também).
  //
  // O ponto foi esquecido até 2026-08-04 e o efeito era grande e calado: TODO worktree tem
  // `.claude/worktrees/` no caminho, então dentro de worktree esta função devolvia `null` e o
  // bloco de custo de sessão inteiro — veredito da divisão, aviso do `Stop`, métricas do
  // handoff — ficava morto sem dizer por quê.
  const codificado = String(root).replace(/[\\/:\s.]/g, '-');
  const direto = join(base, codificado);
  if (existsSync(direto)) return direto;
  // A regra de codificação é do Claude Code e pode mudar entre versões. Em vez de desistir,
  // procura a pasta cujo nome mais se pareça — errar aqui só custa o bloco de métricas.
  //
  // A frouxidão aqui é DELIBERADA e mais larga que a regra acima: reduz qualquer caractere não
  // alfanumérico a traço e colapsa runs dos dois lados. É o que faz este fallback cumprir o que
  // promete — na versão anterior ele normalizava só os traços, então uma regra nova (o ponto,
  // exatamente) passava batido pelos dois caminhos e a função desistia.
  const frouxo = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  const cand = safe(() => readdirSync(base), []) || [];
  const alvo = frouxo(codificado);
  const achado = cand.find((c) => frouxo(c) === alvo);
  return achado ? join(base, achado) : null;
}

/** Caminho do transcript de uma sessão, ou null. */
export function transcriptDaSessao(root, sessionId) {
  const direto = process.env.CONTEXT_TOOLS_TRANSCRIPT_PATH;
  if (direto && existsSync(direto)) return direto;
  const dir = pastaDeTranscripts(root);
  if (!dir || !sessionId) return null;
  const p = join(dir, `${sessionId}.jsonl`);
  return existsSync(p) ? p : null;
}

/** Quanto do fim do transcript `contextoAtual` lê. Uma linha de `usage` tem centenas de bytes. */
const CAUDA_BYTES = 256 * 1024;

/**
 * O contexto da ÚLTIMA requisição (`cache_read` do último `usage`), lendo só a cauda do arquivo.
 *
 * Existe para o hook de `PostToolUse`, que roda a cada chamada de ferramenta: `metricasDaSessao`
 * lê o transcript inteiro, dezenas de MB numa sessão longa, e isso a cada ferramenta seria o hook
 * custando mais que o problema que vigia. Mesma régua do `contexto` de lá (`cache_read`), para o
 * limiar significar a mesma coisa nos dois lugares. Sem `usage` na cauda (um resultado de
 * ferramenta enorme no fim), devolve `null`: a próxima chamada lê de novo.
 */
export function contextoAtual(caminho) {
  if (!caminho) return null;
  return safe(() => {
    const fd = openSync(caminho, 'r');
    try {
      const tamanho = statSync(caminho).size;
      const inicio = Math.max(0, tamanho - CAUDA_BYTES);
      const buf = Buffer.alloc(tamanho - inicio);
      readSync(fd, buf, 0, buf.length, inicio);
      const linhas = buf.toString('utf8').split('\n');
      // A primeira linha da cauda pode estar cortada no meio; o `JSON.parse` dela só falha.
      for (let i = linhas.length - 1; i >= 0; i--) {
        if (!linhas[i].includes('"usage"')) continue;
        const o = safe(() => JSON.parse(linhas[i]), null);
        const u = o && o.message && o.message.usage;
        if (u && !o.isSidechain) return u.cache_read_input_tokens || 0;
      }
      return null;
    } finally { closeSync(fd); }
  }, null);
}

const numero = (valor) => Number.isFinite(Number(valor)) ? Number(valor) : 0;

function usoCodexDaLinha(o) {
  const info = o && o.type === 'event_msg' && o.payload && o.payload.type === 'token_count'
    ? o.payload.info
    : null;
  if (!info || typeof info !== 'object') return null;
  return {
    total: info.total_token_usage && typeof info.total_token_usage === 'object'
      ? info.total_token_usage : {},
    ultimo: info.last_token_usage && typeof info.last_token_usage === 'object'
      ? info.last_token_usage : {},
    janela: numero(info.model_context_window) || null,
    limites: o.payload && o.payload.rate_limits ? o.payload.rate_limits : null,
  };
}

function metricasCodex(usos, inicio, fim, turnos, compactacoes) {
  const ultimo = usos[usos.length - 1];
  const atual = ultimo.ultimo;
  const total = ultimo.total;
  // Só o input da ÚLTIMA requisição mede a janela. O total é acumulado da sessão inteira (centenas de
  // milhões numa sessão longa): usá-lo quando o evento vem sem `last_token_usage` inventava um pico
  // maior que a própria janela.
  const contextos = usos
    .map((u) => numero(u.ultimo.input_tokens))
    .filter((n) => n > 0);
  const contexto = contextos.length ? Math.max(...contextos) : 0;
  const janela = ultimo.janela;

  // O Codex registra tanto o delta da última requisição quanto o acumulado da sessão.
  // Guardamos os dois: o primeiro mede pressão na janela; o segundo permite análises futuras
  // de consumo sem precisar reprocessar o transcript.
  return {
    host: 'codex',
    msgs: turnos || usos.length,
    contexto,
    janela,
    percentualContexto: janela ? contexto / janela : null,
    reescritas: 0,
    gravado: numero(total.cache_write_input_tokens),
    msgsAteEdit: null,
    inicio,
    fim,
    horas: inicio && fim ? (fim - inicio) / 3600000 : 0,
    inputTokens: numero(atual.input_tokens),
    cachedInputTokens: numero(atual.cached_input_tokens),
    cacheWriteInputTokens: numero(atual.cache_write_input_tokens),
    outputTokens: numero(atual.output_tokens),
    reasoningOutputTokens: numero(atual.reasoning_output_tokens),
    totalInputTokens: numero(total.input_tokens),
    totalCachedInputTokens: numero(total.cached_input_tokens),
    totalCacheWriteInputTokens: numero(total.cache_write_input_tokens),
    totalOutputTokens: numero(total.output_tokens),
    totalReasoningOutputTokens: numero(total.reasoning_output_tokens),
    totalTokens: numero(total.total_tokens),
    compactacoes,
    rateLimits: ultimo.limites,
  };
}

/** Ferramentas que caracterizam "parou de explorar e começou a produzir". */
const FERRAMENTAS_DE_EDICAO = new Set(['Edit', 'Write', 'NotebookEdit', 'MultiEdit']);

/**
 * Métricas de custo da sessão, lidas do `usage` de cada requisição.
 *
 * `contexto` é o maior `cache_read` visto: é literalmente quantos tokens são relidos a cada
 * mensagem, e é o que faz o custo por mensagem crescer. `reescritas` conta os eventos em que
 * o prefixo cacheado morreu e foi regravado inteiro — medido em 65 sessões reais: sessão
 * abaixo de 1 h tem ZERO; acima de 12 h, mediana de 5, e cada uma grava 275k-445k tokens.
 *
 * `msgsAteEdit` é o AQUECIMENTO: quantas mensagens até a primeira edição de arquivo. É a régua
 * que decide se dividir a sessão valeu a pena — ver `vereditoDaDivisao`. Fica `null` quando a
 * sessão não editou nada, que é diferente de zero e não pode ser confundido com ele.
 */
export function metricasDaSessao(caminho) {
  if (!caminho) return null;
  const bruto = safe(() => readFileSync(caminho, 'utf8'), null);
  if (!bruto) return null;

  const usosCodex = [];
  let inicioCodex = null, fimCodex = null, turnosCodex = 0, compactacoesCodex = 0;
  let msgs = 0, contexto = 0, reescritas = 0, gravado = 0, anterior = 0;
  let primeiro = null, ultimo = null, msgsAteEdit = null, modeloCodex = null;
  // O Claude Code grava uma linha por bloco da resposta, todas com o mesmo `usage`: somar por
  // linha contaria a mesma requisição várias vezes. Os totais vão por id de mensagem.
  const usoPorMensagem = new Map();
  const modelos = {};
  for (const linha of bruto.split('\n')) {
    if (!linha.trim()) continue;
    const o = safe(() => JSON.parse(linha), null);
    if (!o) continue;

    if (o.type === 'turn_context' && o.payload && o.payload.model) modeloCodex = String(o.payload.model);
    const tipoCodex = String(o.payload && o.payload.type || '').toLowerCase();
    if (tipoCodex === 'task_started') turnosCodex++;
    if (tipoCodex.includes('compact')) compactacoesCodex++;
    const usoCodex = usoCodexDaLinha(o);
    if (usoCodex) usosCodex.push(usoCodex);
    if (o.type === 'session_meta' || usoCodex || tipoCodex === 'task_started') {
      const tCodex = o.timestamp ? Date.parse(o.timestamp) : null;
      if (tCodex) {
        if (inicioCodex === null) inicioCodex = tCodex;
        fimCodex = tCodex;
      }
    }

    // Primeira edição: marca o fim do aquecimento. Lido antes do `usage` porque a mensagem que
    // CONTÉM a edição já conta como aquecida.
    if (msgsAteEdit === null && o.type === 'assistant' && Array.isArray(o.message && o.message.content)) {
      for (const c of o.message.content) {
        if (c && c.type === 'tool_use' && FERRAMENTAS_DE_EDICAO.has(c.name)) { msgsAteEdit = msgs; break; }
      }
    }
    const u = o.message && o.message.usage;
    if (!u) continue;
    msgs++;
    const idMensagem = o.message.id || `linha-${msgs}`;
    if (!usoPorMensagem.has(idMensagem) && o.message.model) modelos[o.message.model] = (modelos[o.message.model] || 0) + 1;
    usoPorMensagem.set(idMensagem, u);
    const le = u.cache_read_input_tokens || 0;
    const cria = u.cache_creation_input_tokens || 0;
    gravado += cria;
    // Reescrita: gravou muito E o contexto lido despencou — o prefixo foi perdido.
    if (msgs > 1 && cria > 20000 && anterior > 0 && le < anterior * 0.7) reescritas++;
    anterior = le;
    contexto = Math.max(contexto, le);
    const t = o.timestamp ? Date.parse(o.timestamp) : null;
    if (t) { if (primeiro === null) primeiro = t; ultimo = t; }
  }
  if (usosCodex.length) {
    const m = metricasCodex(usosCodex, inicioCodex, fimCodex, turnosCodex, compactacoesCodex);
    // No Codex, `input_tokens` já inclui o que veio do cache.
    m.tokens = {
      input: Math.max(0, m.totalInputTokens - m.totalCachedInputTokens),
      output: m.totalOutputTokens,
      cacheRead: m.totalCachedInputTokens,
      cacheWrite: m.totalCacheWriteInputTokens,
    };
    m.modelos = modeloCodex ? { [modeloCodex]: m.msgs || 1 } : {};
    return m;
  }
  if (!msgs) return null;
  const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  for (const u of usoPorMensagem.values()) {
    tokens.input += numero(u.input_tokens);
    tokens.output += numero(u.output_tokens);
    tokens.cacheRead += numero(u.cache_read_input_tokens);
    tokens.cacheWrite += numero(u.cache_creation_input_tokens);
  }
  return {
    tokens,
    modelos,
    host: 'claude',
    msgs,
    contexto,
    reescritas,
    gravado,
    msgsAteEdit,
    inicio: primeiro,
    fim: ultimo,
    horas: primeiro && ultimo ? (ultimo - primeiro) / 3600000 : 0,
  };
}

/**
 * A mensagem de erro numa linha, sem perder o FIM: num comando que falhou, a linha que importa
 * costuma ser a última (a exceção, o `assert`), e cortar só pelo começo guardava o eco do comando.
 */
function erroExato(valor, max = 180) {
  const texto = Array.isArray(valor) ? valor.map((x) => (x && x.text) || '').join(' ') : valor;
  const limpo = sanitizeModelText(semSegredos(texto), Number.MAX_SAFE_INTEGER);
  if (limpo.length <= max) return limpo;
  const cauda = Math.floor(max * 0.6);
  return `${limpo.slice(0, max - cauda - 3)}...${limpo.slice(-cauda)}`;
}

/**
 * Quanto do FIM do transcript `fatosDaSessao` lê. Uma sessão longa passa de dezenas de MB, e o que
 * o handoff precisa (últimos comandos git, última lista de tarefas, falhas recentes) está no fim:
 * 4 MB cobrem as últimas centenas de chamadas de ferramenta. Mesma régua do Remote Claude.
 */
export const FATOS_CAUDA_BYTES = 4 * 1024 * 1024;
/** Comandos git/gh guardados, do mais antigo para o mais recente. */
const MAX_GIT = 20;
const MAX_TAREFAS = 30;
const COMANDO_CHARS = 240;
const SAIDA_CHARS = 400;
const TAREFA_CHARS = 200;
/** Arquivos do conjunto de trabalho guardados (o handoff corta mais); trechos lidos por arquivo. */
const MAX_CONJUNTO = 60;
const MAX_TRECHOS = 3;
/** `git` ou `gh` como comando: no começo, ou depois de espaço, `;`, `&`, `|` ou `(`. */
const COMANDO_GIT = /(?:^|[\s;&|(])(?:git|gh)(?:\.exe)?\s/;
const FERRAMENTAS_DE_SHELL = new Set(['Bash', 'bash', 'PowerShell', 'shell_command']);

/**
 * Segredos que costumam aparecer em comando e saída de terminal, trocados por `***`. O handoff vai
 * para um arquivo e para o prompt de outra sessão: um `gh auth status -t` ou um `curl -H` copiado do
 * transcript não pode levar o token junto. Erra para o lado de ESCONDER (`max_tokens=5000` vira
 * `max_tokens=***`): perder um número aqui custa pouco, vazar uma chave custa muito.
 */
const SEGREDOS = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, '***'],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,})/g, '***'],
  [/\bsk-[A-Za-z0-9_-]{16,}/g, '***'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '***'],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, '***'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '***'],
  [/\b(Bearer|Basic|token)\s+[A-Za-z0-9._~+/=-]{12,}/gi, '$1 ***'],
  [/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/:@]+:[^\s/@]+@/gi, '$1***@'],
  [/(--?[A-Za-z-]*(?:token|password|passwd|secret|api-?key)[A-Za-z-]*)(\s+|=)(?!-)("[^"]*"|'[^']*'|\S+)/gi, '$1$2***'],
  [/([A-Za-z0-9_.-]*(?:token|secret|passw(?:or)?d|senha|api[_-]?key|access[_-]?key|private[_-]?key|credential)[A-Za-z0-9_.-]*["']?\s*[:=]\s*)(["']?)[^\s"',;&]{3,}\2/gi, '$1$2***$2'],
];

/** O texto com os segredos reconhecíveis trocados por `***`. Ver `SEGREDOS`. */
export function semSegredos(texto) {
  let out = String(texto ?? '');
  for (const [re, troca] of SEGREDOS) out = out.replace(re, troca);
  return out;
}

/** Texto vindo do modelo ou de uma saída: sem segredo, numa linha, cortado. Redige ANTES de cortar. */
const umaLinha = (valor, max) => sanitizeModelText(semSegredos(valor), max);

/**
 * O fim do arquivo, até `maxBytes`. Quando corta, descarta a primeira linha (pega no meio, não é
 * JSON) e marca `parcial`.
 */
function lerCauda(caminho, maxBytes) {
  return safe(() => {
    const fd = openSync(caminho, 'r');
    try {
      const tamanho = statSync(caminho).size;
      const len = Math.min(tamanho, maxBytes);
      const buf = Buffer.alloc(len);
      readSync(fd, buf, 0, len, tamanho - len);
      let texto = buf.toString('utf8');
      const parcial = len < tamanho;
      if (parcial) texto = texto.slice(texto.indexOf('\n') + 1);
      return { texto, parcial };
    } finally { closeSync(fd); }
  }, null);
}

/** O texto de um `tool_result` do Claude Code: string, ou blocos `{ type: "text" }`. */
const textoDoResultado = (content) => typeof content === 'string' ? content
  : Array.isArray(content) ? content.map((b) => (b && b.type === 'text' ? String(b.text ?? '') : '')).join('\n') : '';

/** O comando de um `CommandExecution` do Codex: `[shell, "-Command", "<comando>"]` vira só o comando. */
function comandoCodex(cmd) {
  if (typeof cmd === 'string') return cmd;
  if (!Array.isArray(cmd)) return '';
  const partes = cmd.map(String);
  const i = partes.findIndex((x) => /^-(?:c|lc|Command)$/i.test(x));
  return i >= 0 && i < partes.length - 1 ? partes.slice(i + 1).join(' ') : partes.join(' ');
}

/** `L10-89` para um `Read` com `offset`/`limit`; `null` quando leu o arquivo do começo, sem corte. */
function trechoLido(offset, limit) {
  const de = Number.isInteger(offset) && offset > 0 ? offset : null;
  const n = Number.isInteger(limit) && limit > 0 ? limit : null;
  if (!de && !n) return null;
  return n ? `L${de || 1}-${(de || 1) + n - 1}` : `L${de}+`;
}

/**
 * Fatos mecânicos do transcript; não interpreta intenção nem tenta preencher hipóteses.
 *
 * Lê só os últimos `caudaBytes` (ver `FATOS_CAUDA_BYTES`): numa sessão longa, contagens e listas
 * passam a ser do trecho final, e `parcial` diz quando isso aconteceu. `metricasDaSessao` e
 * `edicoesDepoisDe` continuam lendo o arquivo inteiro: os totais de custo e a âncora do
 * preenchimento do handoff ficariam errados com um corte.
 *
 * Entradas de subagente (`isSidechain`) ficam de fora: o que o subagente rodou não é estado da sessão.
 *
 * `git`: os últimos comandos git/gh, mais antigo primeiro, com o começo da saída. No Claude Code,
 * casa `tool_use.id` com `tool_result.tool_use_id`; no Codex, usa o `CommandExecution` concluído,
 * que traz comando e saída juntos. `tarefas`: a última lista do `TodoWrite`, ou as tarefas de
 * `TaskCreate`/`TaskUpdate` (vale a fonte usada por último); só Claude Code.
 * `conjunto`: os arquivos que o `Read` leu ou que `Edit`/`Write`/`MultiEdit`/`NotebookEdit`
 * mudaram, o tocado por último primeiro, com o caminho como veio (absoluto, em geral) e os trechos
 * lidos; só Claude Code. Nunca o conteúdo: quem filtra pela raiz e encurta é o handoff.
 */
export function fatosDaSessao(caminho, { caudaBytes = FATOS_CAUDA_BYTES } = {}) {
  if (!caminho) return null;
  const lido = lerCauda(caminho, caudaBytes);
  if (!lido || !lido.texto) return null;
  const ferramentas = new Set();
  const edicoes = new Set();
  const falhas = [];
  const git = [];
  const gitPorId = new Map();
  let todos = null;
  const criadas = new Map();          // tool_use.id do TaskCreate → assunto
  const tarefas = new Map();          // id da tarefa → { texto, status }
  let fonteTarefas = null;
  let comandos = 0;
  let mensagens = 0;
  // Conjunto de trabalho: caminho → { editado, inteiro, trechos, ordem }. `ordem` cresce a cada
  // toque, para o mais recente vir primeiro.
  const conjunto = new Map();
  let toque = 0;
  const tocar = (caminho, editado, trecho) => {
    if (typeof caminho !== 'string' || !caminho.trim()) return;
    const k = caminho.trim();
    const a = conjunto.get(k) || { caminho: k, editado: false, inteiro: false, trechos: [] };
    a.ordem = ++toque;
    if (editado) a.editado = true;
    else if (!trecho) a.inteiro = true;
    else if (!a.trechos.includes(trecho)) a.trechos = [...a.trechos, trecho].slice(-MAX_TRECHOS);
    conjunto.set(k, a);
  };
  const registrarGit = (id, comando, saida) => {
    const g = { comando: umaLinha(comando, COMANDO_CHARS), saida: saida ? umaLinha(saida, SAIDA_CHARS) : '' };
    git.push(g);
    if (id) gitPorId.set(id, g);
    if (git.length > MAX_GIT) {
      const velho = git.shift();
      for (const [k, v] of gitPorId) if (v === velho) gitPorId.delete(k);
    }
  };
  const registrarConteudo = (content) => {
    if (!Array.isArray(content)) return;
    for (const c of content) {
      if (!c || typeof c !== 'object') continue;
      const nome = c.name || c.tool_name;
      if (nome) ferramentas.add(sanitizeModelText(nome, 60));
      const entrada = c.input || c.tool_input || {};
      if (FERRAMENTAS_DE_SHELL.has(nome)) {
        comandos++;
        if (typeof entrada.command === 'string' && COMANDO_GIT.test(` ${entrada.command}`)) {
          registrarGit(c.id ? String(c.id) : null, entrada.command, '');
        }
      }
      const arq = entrada.file_path || entrada.path || entrada.file;
      if (arq && /edit|write|notebook|multi/i.test(String(nome || ''))) edicoes.add(sanitizeModelText(arq, 180));
      if (FERRAMENTAS_DE_EDICAO.has(nome)) tocar(entrada.file_path || entrada.notebook_path, true);
      else if (nome === 'Read') tocar(entrada.file_path, false, trechoLido(entrada.offset, entrada.limit));
      if (nome === 'TodoWrite' && Array.isArray(entrada.todos)) {
        todos = entrada.todos.filter((x) => x && typeof x.content === 'string')
          .map((x) => ({ texto: umaLinha(x.content, TAREFA_CHARS), status: sanitizeModelText(x.status || '', 20) }));
        fonteTarefas = 'todo';
      } else if (nome === 'TaskCreate' && typeof entrada.subject === 'string' && c.id) {
        criadas.set(String(c.id), umaLinha(entrada.subject, TAREFA_CHARS));
      } else if (nome === 'TaskUpdate' && (typeof entrada.taskId === 'string' || typeof entrada.taskId === 'number')) {
        const id = String(entrada.taskId);
        const tarefa = tarefas.get(id);
        if (tarefa && entrada.status === 'deleted') tarefas.delete(id);
        else if (tarefa) {
          if (typeof entrada.status === 'string') tarefa.status = sanitizeModelText(entrada.status, 20);
          if (typeof entrada.subject === 'string') tarefa.texto = umaLinha(entrada.subject, TAREFA_CHARS);
        }
        fonteTarefas = 'task';
      }
    }
  };
  for (const linha of lido.texto.split('\n')) {
    if (!linha.trim()) continue;
    const o = safe(() => JSON.parse(linha), null);
    if (!o || o.isSidechain === true) continue;
    if (o.type === 'assistant') {
      mensagens++;
      registrarConteudo(o.message && o.message.content);
    }
    const result = o.tool_result || (o.type === 'tool_result' ? o : null);
    if (result && (result.is_error || result.isError || result.error)) {
      falhas.push(erroExato(result.error || result.content || 'tool failure'));
    }
    // Claude Code: o resultado vem DENTRO da mensagem do usuário, como bloco `tool_result`.
    if (o.type === 'user' && Array.isArray(o.message && o.message.content)) {
      for (const c of o.message.content) {
        if (!c || c.type !== 'tool_result') continue;
        if (c.is_error) falhas.push(erroExato(c.content || 'tool failure'));
        const id = typeof c.tool_use_id === 'string' ? c.tool_use_id : null;
        if (!id) continue;
        const g = gitPorId.get(id);
        if (g) g.saida = umaLinha(textoDoResultado(c.content), SAIDA_CHARS);
        const assunto = criadas.get(id);
        const n = assunto !== undefined ? /^Task #(\w+)/.exec(textoDoResultado(c.content).trim()) : null;
        if (n) { tarefas.set(n[1], { texto: assunto, status: 'pending' }); fonteTarefas = 'task'; }
      }
    }
    // Codex: comando de shell concluído, com a saída junto.
    const item = o.payload && o.payload.type === 'item_completed' ? o.payload.item : null;
    if (item && item.type === 'CommandExecution') {
      if (item.status === 'failed' || (item.exit_code != null && item.exit_code !== 0)) {
        falhas.push(erroExato(item.aggregated_output || `exit code ${item.exit_code}`));
      }
      const cmd = comandoCodex(item.command);
      if (cmd && COMANDO_GIT.test(` ${cmd}`)) registrarGit(null, cmd, String(item.aggregated_output || ''));
    }
  }
  const listaTarefas = fonteTarefas === 'todo' ? (todos || []) : fonteTarefas === 'task' ? [...tarefas.values()] : [];
  return {
    mensagens,
    ferramentas: [...ferramentas].sort().slice(0, 30),
    edicoes: [...edicoes].sort().slice(0, 40),
    comandos,
    // As MAIS RECENTES: a falha do começo da sessão quase sempre já foi resolvida.
    falhas: [...new Set(falhas)].slice(-12),
    git: git.map((g) => ({ ...g })),
    tarefas: listaTarefas.slice(0, MAX_TAREFAS),
    conjunto: [...conjunto.values()].sort((a, b) => b.ordem - a.ordem).slice(0, MAX_CONJUNTO)
      .map(({ ordem, ...a }) => a),
    parcial: lido.parcial,
  };
}

/**
 * Quantos turnos com edição de arquivo o transcript tem DEPOIS de `desdeMs`, sem contar os
 * arquivos que `ignorar(caminho)` aceita (o próprio handoff). Turno = mensagem do assistente
 * (`message.id`): o Claude grava cada bloco de uma resposta numa linha, com o mesmo id.
 *
 * Transcript sem `timestamp` (formato antigo ou de outro host): conta depois da ÚLTIMA edição
 * de um arquivo ignorado, que é o preenchimento. Sem nenhuma das duas âncoras, `null`: sem
 * como saber, ninguém declara o bloco velho.
 */
export function edicoesDepoisDe(caminho, desdeMs, ignorar = () => false) {
  const bruto = caminho && safe(() => readFileSync(caminho, 'utf8'), null);
  if (!bruto) return null;
  const edicoes = [];
  let ancora = -1;
  let comHora = false;
  for (const linha of bruto.split('\n')) {
    if (!linha.trim()) continue;
    const o = safe(() => JSON.parse(linha), null);
    if (!o || o.type !== 'assistant' || !Array.isArray(o.message && o.message.content)) continue;
    const quando = o.timestamp ? Date.parse(o.timestamp) : NaN;
    if (Number.isFinite(quando)) comHora = true;
    for (const c of o.message.content) {
      if (!c || !FERRAMENTAS_DE_EDICAO.has(c.name)) continue;
      const entrada = c.input || {};
      const arq = String(entrada.file_path || entrada.notebook_path || entrada.path || '');
      if (ignorar(arq)) ancora = edicoes.length;
      else edicoes.push({ id: o.message.id || o.uuid || edicoes.length, quando });
    }
  }
  let depois;
  if (comHora && Number.isFinite(desdeMs)) depois = edicoes.filter((e) => e.quando > desdeMs);
  else if (ancora >= 0) depois = edicoes.slice(ancora);
  else return null;
  return new Set(depois.map((e) => e.id)).size;
}

/**
 * Transcripts do projeto, do mais recente para o mais antigo, exceto o da sessão atual.
 *
 * Ordena por mtime e não por nome: o nome é um UUID, que não ordena por nada. Excluir a sessão
 * corrente é obrigatório — ela está sendo escrita agora e seria sempre a "mais recente",
 * fazendo a ferramenta comparar a sessão consigo mesma.
 */
export function transcriptsRecentes(root, sidAtual, limite = 4) {
  const dir = pastaDeTranscripts(root);
  if (!dir) return [];
  const arquivos = safe(() => readdirSync(dir), []) || [];
  return arquivos
    .filter((f) => f.endsWith('.jsonl') && (!sidAtual || !f.startsWith(sidAtual)))
    .map((f) => ({ sid: f.replace(/\.jsonl$/, ''), caminho: join(dir, f), mtime: safe(() => statSync(join(dir, f)).mtimeMs, 0) }))
    .sort((a, b) => b.mtime - a.mtime)
    .slice(0, limite);
}

/**
 * Pasta onde o Codex grava as sessões: `$CODEX_HOME/sessions/AAAA/MM/DD/rollout-*.jsonl`.
 * `CONTEXT_TOOLS_CODEX_SESSIONS` aponta direto para ela, pelo mesmo motivo de
 * `CONTEXT_TOOLS_TRANSCRIPTS`: sem a escotilha, o teste leria as sessões reais do usuário.
 */
export function pastaDeSessoesCodex(env = process.env) {
  const forcada = env.CONTEXT_TOOLS_CODEX_SESSIONS;
  if (forcada) return existsSync(forcada) ? forcada : null;
  const padrao = join(env.CODEX_HOME || join(homedir(), '.codex'), 'sessions');
  return existsSync(padrao) ? padrao : null;
}

/** A primeira linha do rollout (`session_meta`), lida sem carregar o arquivo inteiro. */
function metaDoRollout(caminho) {
  return safe(() => {
    const fd = openSync(caminho, 'r');
    try {
      // A linha traz as instruções base do Codex (dezenas de KB); 1 MB é folga, não limite real.
      const pedaco = Buffer.alloc(64 * 1024);
      const partes = [];
      for (let lido = 0; lido < 1024 * 1024;) {
        const n = readSync(fd, pedaco, 0, pedaco.length, lido);
        if (!n) break;
        const fim = pedaco.subarray(0, n).indexOf(10);
        partes.push(Buffer.from(pedaco.subarray(0, fim >= 0 ? fim : n)));
        if (fim >= 0) break;
        lido += n;
      }
      const o = JSON.parse(Buffer.concat(partes).toString('utf8'));
      return o && o.type === 'session_meta' && o.payload ? o.payload : null;
    } finally { closeSync(fd); }
  }, null);
}

const chaveDePasta = (p) => {
  const abs = resolve(String(p)).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
};

/**
 * Sessões do Codex abertas NESTA pasta, da mais recente para a mais antiga. O Codex não separa
 * por projeto como o Claude Code: tudo fica numa árvore por data, e a pasta da sessão só aparece
 * no `cwd` da primeira linha. Ordena por mtime (sessão retomada continua no diretório da data em
 * que começou) e só abre o cabeçalho dos arquivos até achar `limite` da pasta.
 */
export function transcriptsCodexRecentes(root, limite = 4, env = process.env) {
  const base = pastaDeSessoesCodex(env);
  if (!base || limite <= 0) return [];
  const arquivos = [];
  const varrer = (dir, nivel) => {
    for (const e of safe(() => readdirSync(dir, { withFileTypes: true }), []) || []) {
      const p = join(dir, e.name);
      if (e.isDirectory() && nivel < 3) varrer(p, nivel + 1);
      else if (e.isFile() && /^rollout-.*\.jsonl$/.test(e.name)) arquivos.push({ caminho: p, mtime: safe(() => statSync(p).mtimeMs, 0) });
    }
  };
  varrer(base, 0);
  arquivos.sort((a, b) => b.mtime - a.mtime);
  const alvo = chaveDePasta(root);
  const achados = [];
  for (const a of arquivos) {
    if (achados.length >= limite) break;
    const meta = metaDoRollout(a.caminho);
    if (!meta || !meta.cwd || chaveDePasta(meta.cwd) !== alvo) continue;
    const sid = String(meta.id || meta.session_id || a.caminho.replace(/^.*rollout-|\.jsonl$/g, ''));
    achados.push({ sid, caminho: a.caminho, mtime: a.mtime });
  }
  return achados;
}

/**
 * O AQUECIMENTO MEDIANO medido em 69 sessões reais deste workspace: 52 mensagens até a primeira
 * edição de arquivo. É a unidade em que o veredito abaixo é expresso — `1,0×` significa "reabrir
 * custou o mesmo que o começo original custou".
 */
export const AQUECIMENTO_MEDIANO_MSGS = 52;

/**
 * PONTO DE EQUILÍBRIO da divisão de sessão, de simulação contrafactual sobre as 69 sessões:
 *
 *   0,7× → ganha 27,0%    1,0× → ganha 19,2%    1,5× → ganha 6,3%
 *   1,75× → EMPATA         2,0× → perde 6,6%     3,0× → perde 32,5%
 *
 * Acima de 1,75× do aquecimento original, dividir custa mais do que economiza.
 */
const CURVA_DIVISAO = [[0.7, 27.0], [1.0, 19.2], [1.5, 6.3], [1.75, 0], [2.0, -6.6], [3.0, -32.5]];

/** Interpola a curva acima. Fora das pontas, não extrapola: devolve a ponta, sem prometer mais. */
export function economiaEstimada(razao) {
  if (razao <= CURVA_DIVISAO[0][0]) return CURVA_DIVISAO[0][1];
  const ult = CURVA_DIVISAO[CURVA_DIVISAO.length - 1];
  if (razao >= ult[0]) return ult[1];
  for (let i = 1; i < CURVA_DIVISAO.length; i++) {
    if (razao <= CURVA_DIVISAO[i][0]) {
      const [x0, y0] = CURVA_DIVISAO[i - 1], [x1, y1] = CURVA_DIVISAO[i];
      return y0 + (y1 - y0) * ((razao - x0) / (x1 - x0));
    }
  }
  return ult[1];
}

/**
 * O par (sessão que fechou cara, sessão que a sucedeu) VALEU A PENA?
 *
 * Este é o único lugar do plugin que fecha o laço: ele avisa para dividir, e até agora ninguém
 * sabia se dividir tinha funcionado. Roda no SessionStart de uma terceira sessão, porque é aí
 * que o par anterior já está COMPLETO — julgar no início da sessão B o aquecimento que B ainda
 * não teve seria inventar.
 *
 * Devolve `null` (silêncio) quando não há o que julgar, e essa é a resposta certa na maioria das
 * vezes: sessão anterior que não era cara não foi "dividida", e reportar veredito sobre uma
 * divisão que não houve seria ruído com cara de medida.
 */
export function vereditoDaDivisao(anterior, sucessora, limiarContexto) {
  if (!anterior || !sucessora) return null;
  if (anterior.contexto < limiarContexto) return null;          // não havia nada para dividir
  if (sucessora.msgsAteEdit === null) return null;              // a sucessora não produziu nada
  if (!anterior.fim || !sucessora.inicio) return null;
  const gapH = (sucessora.inicio - anterior.fim) / 3600000;
  if (gapH > 12) return null;                                   // não é continuação, é outro trabalho
  const razao = sucessora.msgsAteEdit / AQUECIMENTO_MEDIANO_MSGS;
  return {
    razao,
    msgsAteEdit: sucessora.msgsAteEdit,
    contextoAnterior: anterior.contexto,
    economia: economiaEstimada(razao),
    veredito: razao < 1.6 ? 'ganhou' : (razao <= 1.9 ? 'empatou' : 'perdeu'),
  };
}

/**
 * O custo por mensagem cresce com o contexto, e a curva foi MEDIDA em 65 sessões reais
 * (unidades ponderadas: cache_read 0,1× · cache_creation 1,25× · output 5×):
 *
 *   contexto  119k  →  16k por mensagem   (sessões de até 1 h, ZERO reescritas)
 *   contexto  273k  →  32k   (2,0×)
 *   contexto  438k  →  39k   (2,5×)
 *   contexto  494k  →  45k   (2,9×)
 *   contexto  573k  →  54k   (3,4×, mediana de 5 reescritas)
 *
 * Devolve o multiplicador aproximado em relação a uma sessão curta.
 */
export function multiplicadorDeCusto(contexto) {
  const curva = [[119000, 1.0], [273000, 2.0], [438000, 2.5], [494000, 2.9], [573000, 3.4]];
  if (contexto <= curva[0][0]) return 1.0;
  for (let i = 1; i < curva.length; i++) {
    if (contexto <= curva[i][0]) {
      const [x0, y0] = curva[i - 1], [x1, y1] = curva[i];
      return y0 + (y1 - y0) * ((contexto - x0) / (x1 - x0));
    }
  }
  return 3.4 + (contexto - 573000) / 573000;   // extrapola devagar, sem prometer precisão
}
