// Testes de ponta a ponta dos HOOKS: roda o script como processo, exatamente como o Claude
// Code roda, e valida o contrato de saída.
//
// Os testes anteriores cobriam a lógica interna importando funções. Isso deixava sem cobertura
// justamente o que o Claude Code consome: o processo, o JSON, o código de saída. Um erro aí não
// aparece em teste unitário nenhum — e derruba (ou polui) toda sessão do usuário.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, appendFileSync, readFileSync, existsSync, utimesSync, statSync, readdirSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { localPath } from './paths.mjs';
import { vereditoDaDivisao, economiaEstimada, pastaDeTranscripts, metricasDaSessao } from '../scripts/lib/sessao.mjs';
import { comandoDoPlugin, LIMIAR_CONTEXTO } from '../scripts/handoff.mjs';
import { validarSinal } from '../scripts/lib/handoff-estado.mjs';
import { LIMIAR as LIMIAR_MEIO_TURNO } from '../scripts/handoff-meio-turno.mjs';
import { fingerprintSourcesInRoot } from '../scripts/lib/source-fingerprints.mjs';
import { fingerprintSourcesInRoots } from '../scripts/lib/source-fingerprints.mjs';
import { initializeDocumentation } from '../scripts/lib/documentation.mjs';
import { contextMapsStopReport } from '../scripts/context-maps.mjs';
import { recordSessionWriteEvent } from '../scripts/lib/session-write-journal.mjs';

const S = (nome) => localPath(`../scripts/${nome}`);

function repo({ comMapa = true, comMudanca = false } = {}) {
  const raiz = mkdtempSync(join(tmpdir(), 'ctx-e2e-'));
  mkdirSync(join(raiz, 'src'), { recursive: true });
  writeFileSync(join(raiz, 'src', 'a.js'), 'export function alfa() {}\n');
  const g = (...a) => spawnSync('git', ['-C', raiz, ...a], { stdio: 'ignore' });
  g('init', '-q');
  g('config', 'user.email', 't@t');
  g('config', 'user.name', 't');
  g('add', '-A');
  g('commit', '-qm', 'init');
  if (comMapa) {
    mkdirSync(join(raiz, '.claude', 'context'), { recursive: true });
    writeFileSync(
      join(raiz, '.claude', 'context', 'area.md'),
      '---\narea: "minha-area"\ncovers:\n  - "src/a.js"\nverified_at: HEAD\n---\n'
    );
  }
  if (comMudanca) appendFileSync(join(raiz, 'src', 'a.js'), 'export function beta() {}\n');
  return raiz;
}

function rodar(script, args, raiz, env = {}, input) {
  return spawnSync(process.execPath, [S(script), ...args], {
    env: { ...process.env, CONTEXT_TOOLS_HOST: 'claude', CONTEXT_MAPS_ROOT: raiz, CLAUDE_PROJECT_DIR: raiz, CONTEXT_TOOLS_LANG: 'en', ...env },
    encoding: 'utf8',
    cwd: raiz,
    ...(input === undefined ? {} : { input }),
  });
}

test('E2E: SessionStart devolve JSON válido no contrato do hook', () => {
  const raiz = repo();
  try {
    const r = rodar('context-maps.mjs', ['--session-start'], raiz);
    assert.equal(r.status, 0, 'hook precisa sair com 0');
    const j = JSON.parse(r.stdout);
    assert.equal(j.hookSpecificOutput.hookEventName, 'SessionStart');
    assert.ok(typeof j.hookSpecificOutput.additionalContext === 'string');
    assert.ok(j.hookSpecificOutput.additionalContext.includes('minha-area'));
  } finally { rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('E2E: preflight offline só injeta contexto para arquivo citado e com pendência', () => {
  const raiz = repo({ comMapa: false });
  const ctx = join(raiz, '.claude', 'context');
  mkdirSync(ctx, { recursive: true });
  const digest = fingerprintSourcesInRoot(raiz, ['src/a.js']).digest;
  writeFileSync(join(ctx, 'area.md'), `---\narea: "minha-area"\ncovers:\n  - "src/a.js"\nverified_at: HEAD\nsource_digest: ${digest}\n---\n`);
  const audit = (prompt) => spawnSync(process.execPath, [S('context-docs.mjs'), '--prompt-audit'], {
    env: { ...process.env, CONTEXT_TOOLS_HOST: 'codex', CONTEXT_TOOLS_LANG: 'en', CONTEXT_TOOLS_PROJECT_DIR: raiz },
    input: JSON.stringify({ prompt }), encoding: 'utf8', cwd: raiz,
  });
  try {
    assert.equal(audit('Please review the implementation carefully.').stdout, '', 'sem caminho explícito não há contexto adicional');
    assert.equal(audit('Please review src/a.js.').stdout, '', 'mapa atualizado não consome tokens no prompt');

    appendFileSync(join(raiz, 'src', 'a.js'), 'export function nova() {}\n');
    const stale = audit('Please review src/a.js.');
    assert.equal(stale.status, 0);
    const context = JSON.parse(stale.stdout).hookSpecificOutput.additionalContext;
    assert.match(context, /offline preflight/i);
    assert.match(context, /minha-area/);

    writeFileSync(join(raiz, 'src', 'unmapped.ts'), 'export const x = 1;\n');
    const unmapped = audit('Please inspect `src/unmapped.ts`.');
    assert.match(JSON.parse(unmapped.stdout).hookSpecificOutput.additionalContext, /no context map covers/i);
  } finally { rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('E2E: Stop automático só reporta mapa ligado a arquivo alterado após o baseline', () => {
  const raiz = repo({ comMapa: false });
  const git = (...args) => spawnSync('git', ['-C', raiz, ...args], { stdio: 'ignore' });
  const session = `scope-${Date.now()}-${Math.random()}`;
  const maps = join(raiz, '.claude', 'context');
  mkdirSync(maps, { recursive: true });
  writeFileSync(join(raiz, 'src', 'b.js'), 'export const old = true;\n');
  const aDigest = fingerprintSourcesInRoot(raiz, ['src/a.js']).digest;
  const bDigest = fingerprintSourcesInRoot(raiz, ['src/b.js']).digest;
  writeFileSync(join(maps, 'area-a.md'), `---\narea: area-a\ncovers:\n  - "src/a.js"\nverified_at: HEAD\nsource_digest: ${aDigest}\n---\n`);
  writeFileSync(join(maps, 'area-b.md'), `---\narea: area-b\ncovers:\n  - "src/b.js"\nverified_at: HEAD\nsource_digest: ${bDigest}\n---\n`);
  git('add', '-A');
  git('commit', '-qm', 'maps and sources');
  appendFileSync(join(raiz, 'src', 'b.js'), 'export const preexisting = true;\n');
  try {
    const start = rodar('context-maps.mjs', ['--session-start'], raiz, { CONTEXT_TOOLS_SESSION_ID: session });
    assert.equal(start.status, 0);
    appendFileSync(join(raiz, 'src', 'a.js'), 'export function sessionChange() {}\n');
    const stop = rodar('context-maps.mjs', ['--stop-report'], raiz, { CONTEXT_TOOLS_SESSION_ID: session });
    assert.equal(stop.status, 0);
    const context = JSON.parse(stop.stdout).hookSpecificOutput.additionalContext;
    assert.match(context, /area-a/);
    assert.doesNotMatch(context, /area-b/, 'mapa já stale antes do início da sessão fica fora');
  } finally { rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('E2E: Stop automático limita documentos às fontes alteradas na sessão', () => {
  const raiz = repo({ comMapa: false });
  const git = (...args) => spawnSync('git', ['-C', raiz, ...args], { stdio: 'ignore' });
  const session = `docs-scope-${Date.now()}-${Math.random()}`;
  const a = join(raiz, 'src', 'a.js');
  const b = join(raiz, 'src', 'b.js');
  writeFileSync(b, 'export const original = true;\n');
  initializeDocumentation(raiz, { lang: 'en' });
  const docs = join(raiz, 'ai-context', 'features');
  const digestFor = (path, id) => fingerprintSourcesInRoots([{ root: raiz, path, id }]).digest;
  writeFileSync(join(docs, 'area-a.md'), `# Area A\n\n- Source: src/a.js\n- Last reviewed: 2026-01-01\n- source_digest: ${digestFor(a, './src/a.js')}\n`);
  writeFileSync(join(docs, 'area-b.md'), `# Area B\n\n- Source: src/b.js\n- Last reviewed: 2026-01-01\n- source_digest: ${digestFor(b, './src/b.js')}\n`);
  git('add', '-A');
  git('commit', '-qm', 'docs and sources');
  appendFileSync(b, 'export const preexisting = true;\n');
  try {
    const start = rodar('context-maps.mjs', ['--session-start'], raiz, {
      CONTEXT_TOOLS_HOST: 'codex', CONTEXT_TOOLS_SESSION_ID: session,
    });
    assert.equal(start.status, 0);
    const prime = rodar('context-docs.mjs', ['--session-start'], raiz, {
      CONTEXT_TOOLS_HOST: 'codex', CONTEXT_TOOLS_SESSION_ID: session,
    });
    assert.equal(prime.status, 0);
    const journalEnv = process.env.CONTEXT_TOOLS_HOST;
    process.env.CONTEXT_TOOLS_HOST = 'codex';
    try {
      recordSessionWriteEvent(raiz, { session_id: session }, '--session-start');
      const event = { session_id: session, tool_use_id: 'source-change', tool_name: 'Write', tool_input: { file_path: a }, tool_response: { success: true } };
      recordSessionWriteEvent(raiz, event, '--pre-tool-use');
      appendFileSync(a, 'export function sessionChange() {}\n');
      recordSessionWriteEvent(raiz, event, '--post-tool-use');
    } finally { journalEnv === undefined ? delete process.env.CONTEXT_TOOLS_HOST : process.env.CONTEXT_TOOLS_HOST = journalEnv; }
    const stop = rodar('context-docs.mjs', ['--stop-report'], raiz, {
      CONTEXT_TOOLS_HOST: 'codex', CONTEXT_TOOLS_SESSION_ID: session,
    });
    assert.equal(stop.status, 0);
    const context = JSON.parse(stop.stdout).reason;
    assert.match(context, /area-a\.md/);
    assert.doesNotMatch(context, /area-b\.md/, 'documento stale antes da sessão fica fora');
  } finally { rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('E2E: sem mapa nenhum, o agente não recebe nada e o usuário é avisado na primeira sessão', () => {
  const raiz = repo({ comMapa: false });
  try {
    const r = rodar('context-maps.mjs', ['--session-start'], raiz);
    assert.equal(r.status, 0);
    const output = JSON.parse(r.stdout);
    assert.equal(output.hookSpecificOutput.additionalContext, '', 'sem mapa não há o que ler');
    assert.match(output.hookSpecificOutput._contextToolsNotice, /No context maps were found/);
  } finally { rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('E2E: mapa corrompido não derruba o hook nem vaza lixo', () => {
  // M4: o hook nunca pode quebrar a sessão do usuário, aconteça o que acontecer.
  const raiz = repo();
  try {
    writeFileSync(join(raiz, '.claude', 'context', 'quebrado.md'), 'isto nao e frontmatter algum');
    writeFileSync(join(raiz, '.claude', 'context', 'vazio.md'), '');
    writeFileSync(join(raiz, '.claude', 'context', 'meio.md'), '---\narea: sem fechamento\n');
    const r = rodar('context-maps.mjs', ['--session-start'], raiz);
    assert.equal(r.status, 0, 'M4: exit 0 sempre');
    if (r.stdout.trim()) JSON.parse(r.stdout); // se falar, tem que ser JSON válido
  } finally { rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('E2E: Stop aponta mapas sem frontmatter ou metadata obrigatória', () => {
  const raiz = repo({ comMapa: false });
  const sid = `invalid-map-${Date.now()}-${Math.random()}`;
  try {
    rodar('context-maps.mjs', ['--session-start'], raiz, { CLAUDE_CODE_SESSION_ID: sid });
    mkdirSync(join(raiz, '.claude', 'context'), { recursive: true });
    writeFileSync(join(raiz, '.claude', 'context', 'quebrado.md'), '# Map without metadata\n');
    const r = rodar('context-maps.mjs', ['--stop-report'], raiz, { CLAUDE_CODE_SESSION_ID: sid });
    assert.equal(r.status, 0);
    const context = JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
    assert.match(context, /missing or invalid metadata/i);
    assert.match(context, /quebrado\.md/);
  } finally { rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('E2E: sem git, "verified_at: HEAD" não é data válida — hook diz "não verificável", não finge cobertura', () => {
  // `HEAD` é sintaxe de git ref, não de data: sem git o fallback de mtime não sabe o que fazer
  // com isso e tem que admitir, não interpretar como "desde sempre" nem calar.
  const raiz = mkdtempSync(join(tmpdir(), 'ctx-e2e-nogit-'));
  try {
    mkdirSync(join(raiz, '.claude', 'context'), { recursive: true });
    mkdirSync(join(raiz, 'src'), { recursive: true });
    writeFileSync(join(raiz, 'src', 'a.js'), 'export function x() {}\n');
    writeFileSync(
      join(raiz, '.claude', 'context', 'a.md'),
      '---\narea: "x"\ncovers:\n  - "src/a.js"\nverified_at: HEAD\n---\n'
    );
    const r = rodar('context-maps.mjs', ['--session-start'], raiz);
    assert.equal(r.status, 0);
    const ctx = JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
    assert.match(ctx, /not verifiable/i, 'verified_at inválido sem git precisa admitir, não fingir');
    assert.match(ctx, /git init/i, 'sem git nenhum, o rodapé precisa sugerir o remédio');
  } finally { rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('E2E: sem git, verified_at como DATA aciona o fallback de mtime', () => {
  const raiz = mkdtempSync(join(tmpdir(), 'ctx-e2e-nogit-mtime-'));
  try {
    mkdirSync(join(raiz, '.claude', 'context'), { recursive: true });
    mkdirSync(join(raiz, 'src'), { recursive: true });
    writeFileSync(join(raiz, 'src', 'a.js'), 'export function x() {}\n');
    writeFileSync(
      join(raiz, '.claude', 'context', 'a.md'),
      '---\narea: "x"\ncovers:\n  - "src/a.js"\nverified_at: "2020-01-01"\n---\n'
    );
    const r = rodar('context-maps.mjs', ['--session-start'], raiz);
    assert.equal(r.status, 0);
    const ctx = JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
    // src/a.js foi escrito AGORA, muito depois de 2020-01-01 — tem que acusar defasagem.
    // No Claude, o início só informa (a mudança pode ser de outra sessão); o Codex lista o arquivo.
    assert.match(ctx, /1 map\(s\) out of date from changes in the repo \(\[[^\]]+\] x\)/, `precisa flagar via mtime: ${ctx}`);
    assert.match(ctx, /mtime/i, 'precisa deixar claro que o sinal é mais fraco que git');
    const codex = rodar('context-maps.mjs', ['--session-start'], raiz, { CONTEXT_TOOLS_HOST: 'codex' });
    const codexCtx = JSON.parse(codex.stdout).hookSpecificOutput.additionalContext;
    assert.match(codexCtx, /POSSIBLY OUT OF DATE/, `precisa flagar via mtime: ${codexCtx}`);
    assert.match(codexCtx, /src\/a\.js/, 'precisa dizer QUAL arquivo');
  } finally { rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('E2E: repo ganha git depois — verified_at (data) migra sozinho pra commit quando nada mudou por mtime', () => {
  const raiz = mkdtempSync(join(tmpdir(), 'ctx-e2e-migra-'));
  try {
    mkdirSync(join(raiz, '.claude', 'context'), { recursive: true });
    mkdirSync(join(raiz, 'src'), { recursive: true });
    const alvo = join(raiz, 'src', 'a.js');
    writeFileSync(alvo, 'export function x() {}\n');
    const t0 = Date.now() - 60_000;
    utimesSync(alvo, t0 / 1000, t0 / 1000); // arquivo "editado" 60s atrás
    const mapa = join(raiz, '.claude', 'context', 'a.md');
    writeFileSync(
      mapa,
      `---\narea: "x"\ncovers:\n  - "src/a.js"\nverified_at: "${new Date(t0 + 30_000).toISOString()}"\n---\n`
    ); // verificado 30s DEPOIS da última edição — nada mudou desde então

    const g = (...a) => spawnSync('git', ['-C', raiz, ...a], { stdio: 'ignore' });
    g('init', '-q');
    g('config', 'user.email', 't@t');
    g('config', 'user.name', 't');
    g('add', '-A');
    g('commit', '-qm', 'init');
    const head = spawnSync('git', ['-C', raiz, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();

    const r = rodar('context-maps.mjs', ['--session-start'], raiz);
    assert.equal(r.status, 0);
    const ctx = JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
    assert.match(ctx, /auto-migrated/, `precisa avisar da migração: ${ctx}`);

    const novoConteudo = readFileSync(mapa, 'utf8');
    assert.match(novoConteudo, new RegExp(`verified_at: ${head}`), 'verified_at precisa virar o SHA do HEAD');
    assert.match(novoConteudo, /covers:\s*\n\s*- "src\/a\.js"/, 'resto do frontmatter precisa sobreviver intacto');
  } finally { rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('E2E: repo ganha git depois, mas arquivo coberto mudou DEPOIS de verified_at — não migra, segue não verificável', () => {
  const raiz = mkdtempSync(join(tmpdir(), 'ctx-e2e-nao-migra-'));
  try {
    mkdirSync(join(raiz, '.claude', 'context'), { recursive: true });
    mkdirSync(join(raiz, 'src'), { recursive: true });
    const alvo = join(raiz, 'src', 'a.js');
    writeFileSync(alvo, 'export function x() {}\n');
    const t0 = Date.now();
    const dataAntiga = new Date(t0 - 5 * 24 * 3600e3).toISOString(); // verified_at de 5 dias atrás
    // mtime do arquivo é AGORA — ou seja, mudou DEPOIS de verified_at.
    writeFileSync(
      join(raiz, '.claude', 'context', 'a.md'),
      `---\narea: "x"\ncovers:\n  - "src/a.js"\nverified_at: "${dataAntiga}"\n---\n`
    );

    const g = (...a) => spawnSync('git', ['-C', raiz, ...a], { stdio: 'ignore' });
    g('init', '-q');
    g('config', 'user.email', 't@t');
    g('config', 'user.name', 't');
    g('add', '-A');
    g('commit', '-qm', 'init');

    const r = rodar('context-maps.mjs', ['--session-start'], raiz);
    assert.equal(r.status, 0);
    const ctx = JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
    assert.doesNotMatch(ctx, /auto-migrated/, `não pode migrar sem confirmar que nada mudou: ${ctx}`);
    assert.match(ctx, /not verifiable/i, 'sem confirmação por mtime, tem que continuar honesto');

    const conteudo = readFileSync(join(raiz, '.claude', 'context', 'a.md'), 'utf8');
    assert.match(conteudo, new RegExp(`verified_at: "?${dataAntiga}`), 'verified_at não pode ser reescrito sem confirmação');
  } finally { rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('E2E: Stop avisa quando arquivo coberto muda sem o mapa mudar', () => {
  const raiz = repo();
  const sid = `covered-change-${Date.now()}-${Math.random()}`;
  try {
    rodar('context-maps.mjs', ['--session-start'], raiz, { CLAUDE_CODE_SESSION_ID: sid });
    appendFileSync(join(raiz, 'src', 'a.js'), 'export function beta() {}\n');
    const r = rodar('context-maps.mjs', ['--stop-report'], raiz, { CLAUDE_CODE_SESSION_ID: sid });
    assert.equal(r.status, 0);
    assert.ok(r.stdout.trim(), 'deveria avisar');
    const ctx = JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
    assert.ok(/src\/a\.js/.test(ctx), 'precisa dizer QUAL arquivo mudou');
  } finally { rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('E2E: Stop cala pendência antiga e auditoria global ainda a encontra', () => {
  const raiz = repo({ comMapa: false });
  const sid = `old-map-${Date.now()}-${Math.random()}`;
  try {
    const revisaoDoMapa = spawnSync('git', ['-C', raiz, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
    mkdirSync(join(raiz, '.claude', 'context'), { recursive: true });
    writeFileSync(join(raiz, '.claude', 'context', 'area.md'),
      `---\narea: "minha-area"\ncovers:\n  - "src/a.js"\nverified_at: ${revisaoDoMapa}\n---\n`);
    appendFileSync(join(raiz, 'src', 'a.js'), 'export function beta() {}\n');
    const committed = spawnSync('git', [
      '-C', raiz, '-c', 'user.email=t@t', '-c', 'user.name=test', 'commit', '-qam', 'change covered source',
    ], { encoding: 'utf8' });
    assert.equal(committed.status, 0, committed.stderr);

    rodar('context-maps.mjs', ['--session-start'], raiz, { CLAUDE_CODE_SESSION_ID: sid });
    const r = rodar('context-maps.mjs', ['--stop-report'], raiz, { CLAUDE_CODE_SESSION_ID: sid });
    assert.equal(r.status, 0);
    assert.equal(r.stdout.trim(), '', 'pendência anterior ao baseline não entra no Stop automático');
    assert.match(contextMapsStopReport(raiz), /src\/a\.js/,
      'a auditoria global ainda mostra a referência persistente verified_at');
  } finally { rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('E2E: Stop aceita que o mapa foi revisado depois de uma alteração local ainda não commitada', () => {
  const raiz = repo({ comMapa: false });
  try {
    const revisaoDoMapa = spawnSync('git', ['-C', raiz, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
    mkdirSync(join(raiz, '.claude', 'context'), { recursive: true });
    const mapa = join(raiz, '.claude', 'context', 'area.md');
    writeFileSync(mapa,
      `---\narea: "minha-area"\ncovers:\n  - "src/a.js"\nverified_at: ${revisaoDoMapa}\n---\nRevisado com a fonte atual.\n`);
    const sid = 'revisao-mapa-na-sessao';
    rodar('context-maps.mjs', ['--session-start'], raiz, { CLAUDE_CODE_SESSION_ID: sid });
    appendFileSync(join(raiz, 'src', 'a.js'), 'export function beta() {}\n');
    writeFileSync(mapa,
      `---\narea: "minha-area"\ncovers:\n  - "src/a.js"\nverified_at: ${revisaoDoMapa}\n---\nRevisado com a fonte atual.\n`);
    const checked = fingerprintSourcesInRoot(raiz, ['src/a.js']);
    writeFileSync(mapa, readFileSync(mapa, 'utf8').replace('\n---\n', `\nsource_fingerprints: ${JSON.stringify(checked.sources)}\nsource_digest: ${checked.digest}\n---\n`));
    const future = new Date(Date.now() + 5000);
    utimesSync(mapa, future, future);

    const r = rodar('context-maps.mjs', ['--stop-report'], raiz, { CLAUDE_CODE_SESSION_ID: sid });
    assert.equal(r.status, 0);
    assert.equal(r.stdout.trim(), '', 'metadata revisada deve encerrar a revisão pendente');
  } finally { rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('E2E: Stop não repete o mesmo aviso (trava anti-loop)', () => {
  // Sem a trava, a condição persiste depois da resposta e o aviso volta a cada Stop —
  // podendo sustentar um laço que queima token sozinho.
  const raiz = repo();
  const sid = `anti-loop-${Date.now()}-${Math.random()}`;
  try {
    rodar('context-maps.mjs', ['--session-start'], raiz, { CLAUDE_CODE_SESSION_ID: sid });
    appendFileSync(join(raiz, 'src', 'a.js'), 'export function beta() {}\n');
    const primeira = rodar('context-maps.mjs', ['--stop-report'], raiz, { CLAUDE_CODE_SESSION_ID: sid });
    assert.ok(primeira.stdout.trim(), 'primeira precisa avisar');
    const segunda = rodar('context-maps.mjs', ['--stop-report'], raiz, { CLAUDE_CODE_SESSION_ID: sid });
    assert.equal(segunda.stdout.trim(), '', 'aviso idêntico não pode repetir');
  } finally { rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('E2E: Stop do Claude fica calado na continuação causada por hook Stop (stop_hook_active)', () => {
  // No Claude Code, contexto num Stop reabre o turno. Se o hook falar de novo na continuação, o
  // laço só para no teto de bloqueios do host, com o aviso de hook travando o turno.
  const raiz = repo();
  const sid = `continuacao-${Date.now()}-${Math.random()}`;
  const evento = (ativo) => JSON.stringify({ session_id: sid, hook_event_name: 'Stop', stop_hook_active: ativo });
  try {
    rodar('context-maps.mjs', ['--session-start'], raiz, { CLAUDE_CODE_SESSION_ID: sid });
    appendFileSync(join(raiz, 'src', 'a.js'), 'export function gama() {}\n');
    for (const [script, args] of [
      ['context-maps.mjs', ['--stop-report']], ['context-docs.mjs', ['--stop-report']],
      ['coupling.mjs', ['--changed', '--hook']], ['handoff.mjs', ['--stop-report', `--root=${raiz}`]],
      ['verify.mjs', ['--stop-report', `--root=${raiz}`]],
    ]) {
      const r = rodar(script, args, raiz, { CLAUDE_CODE_SESSION_ID: sid }, evento(true));
      assert.equal(r.status, 0, `${script}: ${r.stderr}`);
      assert.equal(r.stdout.trim(), '', `${script} não pode falar na continuação`);
    }
    // O aviso existia: fora da continuação, o mesmo Stop fala.
    const fora = rodar('context-maps.mjs', ['--stop-report'], raiz, { CLAUDE_CODE_SESSION_ID: sid }, evento(false));
    assert.ok(fora.stdout.trim(), 'fora da continuação o aviso precisa sair');
  } finally { rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('E2E: trava anti-loop do mapa não briga com cópia antiga que grava .stop-report-state', () => {
  // Uma cópia antiga em .claude/scripts grava o próprio hash em .stop-report-state. Com o mesmo
  // arquivo, cada cópia apagava o hash da outra e o aviso voltava a cada Stop.
  const raiz = repo();
  const sid = `copia-antiga-${Date.now()}-${Math.random()}`;
  // Sem a deduplicação de 90 s do writeHookOutput, que esconderia a trava testada aqui.
  const env = { CLAUDE_CODE_SESSION_ID: sid, CONTEXT_TOOLS_HOOK_DEDUPE: '0' };
  try {
    rodar('context-maps.mjs', ['--session-start'], raiz, env);
    appendFileSync(join(raiz, 'src', 'a.js'), 'export function delta() {}\n');
    assert.ok(rodar('context-maps.mjs', ['--stop-report'], raiz, env).stdout.trim());
    writeFileSync(join(raiz, '.claude', '.stop-report-state'), JSON.stringify({ sig: '12345', at: Date.now() }));
    const segunda = rodar('context-maps.mjs', ['--stop-report'], raiz, env);
    assert.equal(segunda.stdout.trim(), '', 'o hash de outra cópia não pode reabrir o aviso');
  } finally { rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('E2E: coupling --hook devolve JSON ou silêncio, nunca texto solto', () => {
  const raiz = repo({ comMudanca: true });
  try {
    const r = rodar('coupling.mjs', ['--changed', '--hook'], raiz);
    assert.equal(r.status, 0);
    if (r.stdout.trim()) {
      const j = JSON.parse(r.stdout);
      assert.equal(j.hookSpecificOutput.hookEventName, 'Stop');
    }
  } finally { rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('E2E: --strict do audit-docs sai com 1 quando acha ponteiro de linha', () => {
  // É o contrato usado em pre-commit: exit code errado passa doc podre adiante.
  const raiz = repo({ comMapa: false });
  try {
    mkdirSync(join(raiz, 'docs'), { recursive: true });
    writeFileSync(join(raiz, 'docs', 'g.md'), 'Ver `src/a.js:42` para detalhes.\n');
    const r = rodar('audit-docs.mjs', ['--strict', `--root=${raiz}`], raiz);
    assert.equal(r.status, 1, '--strict precisa falhar com ponteiro de linha');

    writeFileSync(join(raiz, 'docs', 'g.md'), 'Ver a funcao alfa para detalhes.\n');
    const limpo = rodar('audit-docs.mjs', ['--strict', `--root=${raiz}`], raiz);
    assert.equal(limpo.status, 0, 'sem ponteiro precisa passar');
  } finally { rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('E2E: caso de teste é resposta de SEGUNDA CLASSE, atrás da definição', () => {
  // O risco de indexar nome de teste é justamente este: o nome do teste quase sempre CONTÉM o
  // nome do símbolo que ele testa, então sem ranqueamento a busca por `processaPedido` devolve
  // os testes dele antes da função. A pergunta "onde X está" tem uma resposta certa, e não é o
  // teste. Mesma doutrina de `key X`, e da regra de que arquivo nunca é apresentado como
  // definição.
  const raiz = repo({ comMapa: false });
  try {
    writeFileSync(join(raiz, 'src', 'pedido.js'), 'export function processaPedido() {}\n');
    mkdirSync(join(raiz, 'tests'), { recursive: true });
    writeFileSync(join(raiz, 'tests', 'p.test.mjs'),
      "test('processaPedido rejeita valor negativo', () => {});\n"
      + "test('processaPedido aceita zero', () => {});\n");

    const r = rodar('symbols.mjs', ['processaPedido', '--all', `--root=${raiz}`], raiz);
    assert.equal(r.status, 0);
    const linhas = r.stdout.split('\n');
    const iDef = linhas.findIndex((l) => /function processaPedido/.test(l));
    const iTeste = linhas.findIndex((l) => /rejeita valor negativo/.test(l));
    assert.ok(iDef >= 0, `a definição precisa aparecer, veio: ${r.stdout}`);
    assert.ok(iTeste >= 0, 'o teste também precisa aparecer — ele é resposta útil, só não é a primeira');
    assert.ok(iDef < iTeste, `a definição tem de vir ANTES do teste, veio: ${r.stdout}`);
  } finally { rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('E2E: audit-docs audita os MAPAS, mas não o resto de .claude/', () => {
  // Os mapas eram os únicos documentos do projeto que ninguém auditava: `walk` pula toda entrada
  // iniciada por `.` e `IGNORED` contém `.claude`. Ao ligar isto nos 7 mapas deste repo saíram 4
  // achados, e um era REAL (um mapa citava o nome antigo de uma guarda). A poda do RESTO de
  // `.claude/` precisa continuar valendo — lá moram cache e travas, não documentação.
  const raiz = repo({ comMapa: false });
  try {
    mkdirSync(join(raiz, '.claude', 'context'), { recursive: true });
    writeFileSync(join(raiz, '.claude', 'context', 'area.md'),
      '---\narea: area\ncovers:\n  - "src/a.js"\nverified_at: HEAD\n---\n\nUsa `simboloQueNuncaExistiu` para tudo.\n');
    // Estado de ferramenta, com a MESMA cara de doc: não pode ser auditado.
    writeFileSync(join(raiz, '.claude', 'naoAuditar.md'), 'Cita `outroSimboloInexistente`.\n');

    const r = rodar('audit-docs.mjs', [`--root=${raiz}`], raiz);
    assert.equal(r.status, 0);
    assert.match(r.stdout, /context\/area\.md/, `o mapa tem de ser auditado, veio: ${r.stdout}`);
    assert.match(r.stdout, /simboloQueNuncaExistiu/, 'o fantasma do mapa tem de ser acusado');
    assert.doesNotMatch(r.stdout, /naoAuditar/, '.claude/ fora de context/ continua sendo estado, não doc');
    assert.doesNotMatch(r.stdout, /outroSimboloInexistente/, 'não pode auditar estado de ferramenta');
  } finally { rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('E2E: padrão de extensão citado num doc não vira "arquivo inexistente"', () => {
  // `.d.ts`, `.test.mjs`, `.spec.js` são PADRÃO de arquivo, não arquivo — e é assim que
  // documentação sobre filtro os escreve. Eram 3 dos 4 achados ao ligar a auditoria dos mapas.
  // Nome real continua sendo cobrado: sem isso o filtro teria trocado ruído por cegueira.
  const raiz = repo({ comMapa: false });
  try {
    mkdirSync(join(raiz, 'docs'), { recursive: true });
    writeFileSync(join(raiz, 'docs', 'filtro.md'),
      'O filtro exclui `.d.ts`, `.test.mjs` e `.spec.js` por padrão.\n');
    const r = rodar('audit-docs.mjs', [`--root=${raiz}`], raiz);
    assert.equal(r.status, 0);
    assert.doesNotMatch(r.stdout, /\.d\.ts/, 'padrão de extensão não é arquivo inexistente');

    writeFileSync(join(raiz, 'docs', 'filtro.md'), 'Ver `moduloQueNaoExiste.js` para detalhes.\n');
    const real = rodar('audit-docs.mjs', [`--root=${raiz}`], raiz);
    assert.match(real.stdout, /moduloQueNaoExiste\.js/, 'nome de arquivo de verdade continua sendo cobrado');
  } finally { rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('E2E: audit-docs RECUSA doc fora da raiz em vez de acusar tudo como inexistente', () => {
  // Regressão medida ao rodar o plugin num projeto de TERCEIRO: auditar o STACK.md de um
  // projeto com a raiz apontando para outro rendeu 93 achados [alto] + 13 [medio] que viraram
  // 1 [medio] com a raiz certa — 105 dos 106 eram artefato de ter olhado o repositório errado.
  // "Não existe" só pode ser afirmado se a busca aconteceu no lugar certo.
  const raiz = repo({ comMapa: false });
  const vizinho = mkdtempSync(join(tmpdir(), 'ctx-vizinho-doc-'));
  try {
    mkdirSync(join(vizinho, 'src'), { recursive: true });
    // O símbolo existe no VIZINHO — logo, acusá-lo de inexistente seria falso.
    writeFileSync(join(vizinho, 'src', 'b.js'), 'export function minhaFuncaoUnica() {}\n');
    writeFileSync(join(vizinho, 'FORA.md'), 'Ver `minhaFuncaoUnica` no modulo.\n');

    const r = rodar('audit-docs.mjs', [join(vizinho, 'FORA.md'), `--root=${raiz}`], raiz);
    assert.equal(r.status, 0, 'recusar não é erro — precisa sair 0');
    assert.match(r.stdout, /OUTSIDE the indexed root/, `esperava recusa explícita, veio: ${r.stdout}`);
    assert.doesNotMatch(r.stdout, /nonexistent symbol/, 'não pode acusar símbolo de um repo que não indexou');

    // Com a raiz certa, o mesmo doc é auditado normalmente e o símbolo é reconhecido.
    const ok = rodar('audit-docs.mjs', [join(vizinho, 'FORA.md'), `--root=${vizinho}`], vizinho);
    assert.doesNotMatch(ok.stdout, /OUTSIDE the indexed root/, 'raiz certa não pode ser recusada');
    assert.doesNotMatch(ok.stdout, /minhaFuncaoUnica/, 'símbolo existente não pode virar achado');
  } finally {
    rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    rmSync(vizinho, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('E2E: símbolo citado COM assinatura é conferido, não pulado', () => {
  // Regressão auto-demonstrada: `ehCandidato` rejeita token com parêntese/vírgula, então
  // `nome(args)` — a forma mais comum de citar função em doc — escapava da checagem inteira.
  // O mapa doc-audit.md deste repo citou por 2 commits uma função já renomeada e a auditoria
  // declarava "0 achados".
  const raiz = repo({ comMapa: false });
  try {
    writeFileSync(join(raiz, 'src', 'a.js'), 'export function minhaFuncaoViva() {}\n');
    mkdirSync(join(raiz, 'docs'), { recursive: true });
    writeFileSync(
      join(raiz, 'docs', 'g.md'),
      'Ver `minhaFuncaoViva(a, b)` e tambem `minhaFuncaoMorta(x)` no modulo.\n'
    );
    const r = rodar('audit-docs.mjs', [`--root=${raiz}`], raiz);
    assert.match(r.stdout, /minhaFuncaoMorta/, `fantasma com assinatura precisa ser acusado: ${r.stdout}`);
    // E o que existe não pode virar achado só por ter sido citado com a assinatura.
    assert.doesNotMatch(r.stdout, /minhaFuncaoViva/, 'símbolo existente não pode virar fantasma');
  } finally { rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('E2E: pasta de convenção não pode esconder o resto do repositório', () => {
  // O bug mais grave que a ferramenta já teve, e ele era silencioso: a descoberta devolvia
  // SÓ as pastas de convenção que existissem (`src`, `lib`, `tests`, `scripts`…), então
  // bastava uma delas existir para o resto sumir. Medido em repos reais:
  //   prometheus → 0 de 974 arquivos (100% invisível — tem `scripts/`, e o código mora em
  //                tsdb/, discovery/, storage/); django → 2.026 de 2.970 (32% invisível).
  // O layout abaixo é o do prometheus em miniatura: `scripts/` presente, código fora dele.
  const raiz = mkdtempSync(join(tmpdir(), 'ctx-desc-'));
  try {
    mkdirSync(join(raiz, 'scripts'), { recursive: true });
    mkdirSync(join(raiz, 'tsdb'), { recursive: true });
    writeFileSync(join(raiz, 'scripts', 'build.js'), 'export function build() {}\n');
    writeFileSync(join(raiz, 'tsdb', 'head.js'), 'export function funcaoEscondida() {}\n');

    const r = rodar('symbols.mjs', ['funcaoEscondida', `--root=${raiz}`], raiz);
    assert.match(r.stdout, /head\.js/, `código fora da pasta de convenção precisa ser achado: ${r.stdout}`);
    assert.doesNotMatch(r.stdout, /no DEFINITION/, 'não pode dizer que não existe');
  } finally { rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('E2E: arquivo da raiz não é indexado duas vezes', () => {
  // `sourceDirs` devolve a raiz e `rootFiles` também devolvia os arquivos soltos dela, então
  // cada símbolo da raiz aparecia DUPLICADO na saída (cobra: 61 varridos para 36 reais).
  // Não era só feio: repetição comia o teto de 40 acertos e inflava a contagem que escolhe
  // o tier de cache.
  const raiz = mkdtempSync(join(tmpdir(), 'ctx-dup-'));
  try {
    writeFileSync(join(raiz, 'main.js'), 'export function soUmaVez() {}\n');
    const r = rodar('symbols.mjs', ['soUmaVez', `--root=${raiz}`], raiz);
    const acertos = (r.stdout.match(/main\.js/g) || []).length;
    assert.equal(acertos, 1, `esperava 1 ocorrência, veio ${acertos}: ${r.stdout}`);
  } finally { rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('E2E: symbols distingue "pasta errada" de "linguagem que não leio"', () => {
  // Regressão medida num repo Rust real (um app desktop privado, 29 .rs): a mensagem dizia só "no source
  // files found" e mandava ajustar --root/sourceDirs. Nenhum dos dois podia funcionar, porque
  // a causa era a linguagem — seguir o conselho devolvia a MESMA mensagem. Falha visível com
  // diagnóstico errado custa round-trip atrás de algo que não existe.
  const raiz = mkdtempSync(join(tmpdir(), 'ctx-lang-'));
  const vazio = mkdtempSync(join(tmpdir(), 'ctx-vazio-'));
  try {
    mkdirSync(join(raiz, 'src'), { recursive: true });
    // ⚠️ ESTE TESTE PRECISA DE UMA LINGUAGEM QUE O ÍNDICE NÃO LEIA. Já foi `.rs`, depois
    // `.py`, e quebrou nas duas vezes — quando a linguagem entrou, o teste passou a falhar
    // sozinho. Ao ADICIONAR uma linguagem nova, troque a extensão aqui (é o 4º passo da
    // receita, junto com parser + CODE_RE + bareName). Ruby hoje; se Ruby entrar, use outra.
    writeFileSync(join(raiz, 'src', 'main.rb'), 'def main\nend\n');
    writeFileSync(join(raiz, 'src', 'lib.rb'), 'def alfa\nend\n');

    const r = rodar('symbols.mjs', ['alfa', `--root=${raiz}`], raiz);
    assert.match(r.stdout, /NONE in a language this index reads/, `esperava diagnóstico de linguagem: ${r.stdout}`);
    assert.match(r.stdout, /\.rb \(2\)/, 'precisa dizer QUAL extensão e quantas');
    assert.match(r.stdout, /will NOT help/, 'precisa desmentir o remédio que não serve');

    // Pasta de fato vazia continua recebendo o remédio de configuração — a outra causa.
    const v = rodar('symbols.mjs', ['alfa', `--root=${vazio}`], vazio);
    assert.match(v.stdout, /sourceDirs/, `pasta vazia mantém o remédio antigo: ${v.stdout}`);
    assert.doesNotMatch(v.stdout, /NONE in a language/, 'sem arquivo nenhum não é problema de linguagem');
  } finally {
    rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    rmSync(vazio, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// A extensão do detector é a MESMA do índice (`CODE_RE` de lib/roots.mjs). Este teste roda
// sobre TODAS as linguagens de uma vez de propósito: a lista já foi copiada à mão aqui e
// derivou DUAS vezes — primeiro deixando Delphi e Rust cegos, depois Python e Go, sempre em
// silêncio. Testar linguagem por linguagem deixaria a próxima passar batido igual.
for (const [lang, ext, linha] of [
  ['Rust', 'rs', 'pub fn algo() {}'],
  ['Python', 'py', 'def algo(): pass'],
  ['Go', 'go', 'func algo() {}'],
  ['Delphi', 'pas', 'procedure Algo; begin end;'],
]) {
  test(`E2E: código ${lang} tocado também gera aviso de "sem mapa"`, () => {
    const raiz = repo({ comMapa: false });
    const g = (...a) => spawnSync('git', ['-C', raiz, ...a], { stdio: 'ignore' });
    try {
      for (const n of ['alfa', 'beta', 'gama']) {
        writeFileSync(join(raiz, 'src', `${n}.${ext}`), `${linha}\n`);
      }
      g('add', '-A'); g('commit', '-qm', lang);
      const sid = `sess-${ext}`;
      rodar('context-maps.mjs', ['--session-start'], raiz, { CLAUDE_CODE_SESSION_ID: sid });
      for (const n of ['alfa', 'beta', 'gama']) {
        appendFileSync(join(raiz, 'src', `${n}.${ext}`), '\n');
      }
      const r = rodar('context-maps.mjs', ['--stop-report'], raiz, { CLAUDE_CODE_SESSION_ID: sid });
      assert.equal(r.status, 0, 'M4: exit 0 sempre');
      assert.match(r.stdout, new RegExp(`alfa\\.${ext}`), `esperava aviso citando os .${ext}, veio: ${r.stdout}`);
    } finally { rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
  });
}

test('E2E: um arquivo de qualquer linguagem também solicita avaliação de mapa', () => {
  const raiz = repo({ comMapa: false });
  const g = (...a) => spawnSync('git', ['-C', raiz, ...a], { stdio: 'ignore' });
  try {
    writeFileSync(join(raiz, 'src', 'unico.rs'), 'pub fn algo() {}\n');
    g('add', '-A'); g('commit', '-qm', 'rust');
    rodar('context-maps.mjs', ['--session-start'], raiz, { CLAUDE_CODE_SESSION_ID: 'sess-um' });
    appendFileSync(join(raiz, 'src', 'unico.rs'), '// mudou\n');
    const r = rodar('context-maps.mjs', ['--stop-report'], raiz, { CLAUDE_CODE_SESSION_ID: 'sess-um' });
    assert.equal(r.stdout.trim(), '', 'isolated uncovered source stays in manual health until recurrence');
    assert.match(contextMapsStopReport(raiz), /unico\.rs/, 'global audit still shows uncovered source');
  } finally { rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('E2E: instalador não quebra nem corrompe settings.json de forma inesperada', () => {
  // O settings.json é do USUÁRIO e pode ter qualquer forma (escrito à mão, versão futura do
  // Claude Code, outra ferramenta). Antes, `hooks.SessionStart` como string derrubava o
  // instalador com stack trace. O que NÃO pode acontecer, em nenhuma hipótese, é a config do
  // usuário ser perdida.
  const raiz = mkdtempSync(join(tmpdir(), 'ctx-inst-'));
  const INSTALL = localPath('../install.mjs');
  try {
    mkdirSync(join(raiz, '.claude'), { recursive: true });
    writeFileSync(
      join(raiz, '.claude', 'settings.json'),
      JSON.stringify({ hooks: { SessionStart: 'nao e lista' }, ajusteDoUsuario: 42 })
    );
    const r = spawnSync(process.execPath, [INSTALL, raiz], { encoding: 'utf8' });
    assert.equal(r.status, 0, 'instalador não pode quebrar');
    assert.ok(!/TypeError|at file:/.test(r.stdout + r.stderr), 'não pode vazar stack trace');

    const depois = JSON.parse(readFileSync(join(raiz, '.claude', 'settings.json'), 'utf8'));
    assert.equal(depois.ajusteDoUsuario, 42, 'config do usuário precisa sobreviver');
    assert.equal(depois.hooks.SessionStart, 'nao e lista', 'o que era do usuário não pode ser sobrescrito');
  } finally { rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('E2E: instalador é idempotente e não duplica hook', () => {
  const raiz = mkdtempSync(join(tmpdir(), 'ctx-inst2-'));
  const INSTALL = localPath('../install.mjs');
  try {
    spawnSync(process.execPath, [INSTALL, raiz], { encoding: 'utf8' });
    spawnSync(process.execPath, [INSTALL, raiz], { encoding: 'utf8' });
    const s = JSON.parse(readFileSync(join(raiz, '.claude', 'settings.json'), 'utf8'));
    const cmds = s.hooks.Stop[0].hooks.map((h) => h.command);
    assert.equal(new Set(cmds).size, cmds.length, 'rodar duas vezes não pode duplicar hook');
  } finally { rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('E2E: instalador registra EXATAMENTE os hooks do manifesto do plugin', () => {
  // Havia duas fiações de hook escritas à mão — o manifesto `hooks/hooks.json` (caminho
  // plugin) e a lista dentro do install.mjs (caminho standalone) — e elas DERIVARAM. O
  // manifesto ficou sem `handoff.mjs --stop-report` e sem o `PreToolUse` inteiro, então quem
  // instalasse como PLUGIN, que é o caminho recomendado no README, ficava sem o aviso de
  // sessão cara, sem handoff gerado e sem o único ponto PUSH — em silêncio, porque hook que
  // não existe não reclama. Hoje o install.mjs DERIVA do manifesto; este teste é o que impede
  // a cópia de voltar por outro caminho.
  const raiz = mkdtempSync(join(tmpdir(), 'ctx-inst3-'));
  const INSTALL = localPath('../install.mjs');
  const MANIFESTO = localPath('../hooks/hooks.json');
  try {
    const r = spawnSync(process.execPath, [INSTALL, raiz], { encoding: 'utf8' });
    assert.equal(r.status, 0, `instalador falhou: ${r.stdout}${r.stderr}`);

    const manifesto = JSON.parse(readFileSync(MANIFESTO, 'utf8')).hooks;
    const instalado = JSON.parse(readFileSync(join(raiz, '.claude', 'settings.json'), 'utf8')).hooks;

    // Compara pelo que os dois lados têm em comum: o script e seus argumentos. A variável de
    // caminho difere de propósito (${CLAUDE_PLUGIN_ROOT} × $CLAUDE_PROJECT_DIR/.claude).
    const semCaminho = (c) => c.replace(/^node "\$\{?CLAUDE_[A-Z_]+\}?(?:\/\.claude)?\/scripts\//, '').replace(/"/g, '');
    const achatar = (h) => Object.entries(h).flatMap(([ev, grupos]) =>
      grupos.flatMap((g) => g.hooks.map((x) => `${ev}|${g.matcher ?? ''}|${semCaminho(x.command)}`)));

    assert.deepEqual(
      achatar(instalado).sort(), achatar(manifesto).sort(),
      'os hooks instalados divergiram do manifesto do plugin',
    );
    // Guarda explícita contra as duas ausências reais que motivaram o teste.
    const todos = achatar(manifesto).join('\n');
    assert.match(todos, /handoff\.mjs --stop-report/, 'o manifesto precisa gerar o handoff no Stop');
    assert.match(todos, /PreToolUse\|Grep\|pre-tool\.mjs/, 'o PreToolUse precisa estar no manifesto, com matcher Grep');
  } finally { rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('E2E: o .gitignore instalado cobre TODO estado que os scripts gravam', () => {
  // Mesma classe de deriva do manifesto de hooks: a lista de arquivos de estado era escrita à
  // mão no install.mjs e ficou para trás das features. Faltavam `.pre-tool-state.json`,
  // `.handoff-aviso.json` e `handoff-*.md` — então quem instalava via esses arquivos no
  // `git status` e podia commitar um handoff gerado. Hoje o install.mjs deriva do
  // `.claude/.gitignore` deste repo; isto prova que os dois lados batem e que os nomes são os
  // que os scripts REALMENTE escrevem (o antigo `.pre-tool-state` não casava o `.json`).
  const raiz = mkdtempSync(join(tmpdir(), 'ctx-inst4-'));
  const INSTALL = localPath('../install.mjs');
  const FONTE = localPath('../.claude/.gitignore');
  try {
    const r = spawnSync(process.execPath, [INSTALL, raiz], { encoding: 'utf8' });
    assert.equal(r.status, 0, `instalador falhou: ${r.stdout}${r.stderr}`);
    const instalado = readFileSync(join(raiz, '.claude', '.gitignore'), 'utf8');
    const esperado = readFileSync(FONTE, 'utf8')
      .split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
    for (const e of esperado) assert.ok(instalado.includes(e), `.gitignore instalado sem "${e}"`);

    // Os nomes precisam ser os que os scripts escrevem de verdade, não parecidos com eles.
    for (const real of ['.pre-tool-state.json', '.handoff-aviso.json', '.symbols-cache.json',
      '.context-maps-session-baseline.json', '.context-maps-session-baseline/', '.context-maps-stop-state', '.coupling-state', '.coupling-sessions.json',
      '.source-fingerprints.json', '.context-maps-session-notice.json', '.documentation-session-notice.json', '.session-reads.json',
      '.context-tools-metrics.1234.tmp']) {
      assert.ok(esperado.includes(real)
        || esperado.some((p) => p.endsWith('*') && real.startsWith(p.slice(0, -1)))
        || esperado.some((p) => p.startsWith('*') && real.endsWith(p.slice(1))),
        `nenhum padrão cobre o arquivo de estado "${real}"`);
    }
  } finally { rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('E2E: o fallback embutido de install.mjs não diverge de .claude/.gitignore', () => {
  // npm exclui arquivos ".gitignore" de pacotes distribuídos via npx por padrão (independente do
  // que o .gitignore diz), então install.mjs precisa de uma lista embutida para quando roda a
  // partir de um pacote empacotado, não de um checkout local. Sem este teste, a lista embutida
  // pode divergir silenciosamente da fonte real em .claude/.gitignore.
  const fonte = localPath('../install.mjs');
  const codigo = readFileSync(fonte, 'utf8');
  const bloco = codigo.match(/const STATE_FILES_FALLBACK = \[([\s\S]*?)\];/);
  assert.ok(bloco, 'install.mjs precisa expor STATE_FILES_FALLBACK como array literal');
  const embutido = [...bloco[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);

  const esperado = readFileSync(localPath('../.claude/.gitignore'), 'utf8')
    .split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));

  assert.deepEqual(embutido.sort(), esperado.sort(),
    'STATE_FILES_FALLBACK em install.mjs divergiu de .claude/.gitignore — atualize os dois juntos');
});

test('E2E: symbols responde e sai com 0 mesmo sem achar nada', () => {
  const raiz = repo({ comMapa: false });
  try {
    const achou = rodar('symbols.mjs', ['alfa', `--root=${raiz}`], raiz);
    assert.equal(achou.status, 0);
    assert.ok(/src\/a\.js:1/.test(achou.stdout), 'precisa dar arquivo e linha');

    const nada = rodar('symbols.mjs', ['zzz_nao_existe', `--root=${raiz}`], raiz);
    assert.equal(nada.status, 0, 'não achar não é erro de execução');
    assert.ok(/rg |Grep/i.test(nada.stdout), 'precisa mandar para o Grep, não devolver vazio');
  } finally { rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('E2E: audit-docs enxerga doc fora de docs/', () => {
  // Mesmo bug do `sourceDirs`, e aqui era pior: `docDirs` não tinha fallback nenhum — repo
  // sem `docs/` devolvia lista VAZIA e a auditoria não olhava nada, calada.
  // Medido nos repos do workspace de referência: 20 documentos passaram a ser auditados, entre eles
  // AGENTS.md e CLAUDE.md — o arquivo que instrui o agente em toda sessão.
  const raiz = mkdtempSync(join(tmpdir(), 'ctx-doc-'));
  try {
    mkdirSync(join(raiz, 'src'), { recursive: true });
    mkdirSync(join(raiz, 'docs'), { recursive: true });
    writeFileSync(join(raiz, 'src', 'a.js'), 'export function existe() {}\n');
    writeFileSync(join(raiz, 'docs', 'guia.md'), 'Veja `existe()`.\n');
    // Na RAIZ, fora de docs/ — é aqui que moram README, CLAUDE.md e AGENTS.md.
    writeFileSync(join(raiz, 'CLAUDE.md'), 'Chame `funcaoQueNaoExiste()` antes de tudo.\n');

    const r = rodar('audit-docs.mjs', [`--root=${raiz}`], raiz);
    assert.match(r.stdout, /funcaoQueNaoExiste/, `doc da raiz precisa ser auditada: ${r.stdout}`);
  } finally { rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

// ---- PreToolUse: o unico ponto PUSH do plugin. Dimensionado no historico real deste
// workspace (68 sessoes): 649 dos 1.633 Greps (40%) procuram algo com cara de simbolo.
// Interceptar Read foi MEDIDO e descartado — so 25 de 3.690 (1%) seriam candidatos.
function preTool(entrada, raiz, sid = 'sessao-teste') {
  return spawnSync(process.execPath, [S('pre-tool.mjs')], {
    input: JSON.stringify(entrada),
    env: { ...process.env, CLAUDE_PROJECT_DIR: raiz, CONTEXT_TOOLS_LANG: 'en', CLAUDE_CODE_SESSION_ID: sid },
    encoding: 'utf8',
    cwd: raiz,
  });
}

test('E2E: PreToolUse responde ANTES do Grep quando o padrão é um símbolo', () => {
  const raiz = repo({ comMapa: false });
  try {
    writeFileSync(join(raiz, 'src', 'a.js'), 'export function minhaFuncaoUnica() {}\n');
    const r = preTool({ tool_name: 'Grep', tool_input: { pattern: 'minhaFuncaoUnica' } }, raiz);
    assert.equal(r.status, 0, 'M4: nunca pode derrubar a sessão');
    const j = JSON.parse(r.stdout);
    assert.equal(j.hookSpecificOutput.hookEventName, 'PreToolUse');
    assert.match(j.hookSpecificOutput.additionalContext, /minhaFuncaoUnica/);
    assert.match(j.hookSpecificOutput.additionalContext, /a\.js/, 'precisa dizer ONDE');
    assert.doesNotMatch(j.hookSpecificOutput.additionalContext, /evidence pack|pacote de evidências/i, 'símbolo simples não deve pagar pack');
  } finally { rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('E2E: PreToolUse usa pack pequeno quando o símbolo atravessa arquivos', () => {
  const raiz = repo({ comMapa: false });
  try {
    writeFileSync(join(raiz, 'src', 'a.js'), 'export function alvoDoPack() {}\n');
    writeFileSync(join(raiz, 'src', 'b.js'), 'export function alvoDoPack() {}\n');
    const r = preTool({ tool_name: 'Grep', tool_input: { pattern: 'alvoDoPack' } }, raiz, 'pack-sessao');
    const ctx = JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
    assert.match(ctx, /evidence pack|pacote de evidências/i, 'a rota ambígua precisa declarar o pack');
    assert.match(ctx, /a\.js/, 'o pack precisa preservar a primeira definição');
    assert.match(ctx, /b\.js/, 'o pack precisa preservar a segunda definição');
  } finally { rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('E2E: PreToolUse nomeia o repo/escopo varrido na resposta', () => {
  // Sem isso, um acerto de OUTRO módulo dentro do mesmo repo (ou a ausência de um símbolo que
  // na verdade mora num repo IRMÃO fora da raiz indexada) parece resposta completa. Nomear o
  // escopo é o que deixa quem lê perceber a fronteira, em vez de confiar cegamente.
  const raiz = repo({ comMapa: false });
  try {
    writeFileSync(join(raiz, 'src', 'a.js'), 'export function minhaFuncaoUnica() {}\n');
    const r = preTool({ tool_name: 'Grep', tool_input: { pattern: 'minhaFuncaoUnica' } }, raiz);
    const ctx = JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
    assert.match(ctx, /scope:/, `resposta precisa dizer qual repo foi varrido: ${ctx}`);
  } finally { rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('E2E: PreToolUse NÃO repete a mesma resposta na mesma sessão', () => {
  const raiz = repo({ comMapa: false });
  try {
    writeFileSync(join(raiz, 'src', 'a.js'), 'export function minhaFuncaoUnica() {}\n');
    assert.ok(preTool({ tool_name: 'Grep', tool_input: { pattern: 'minhaFuncaoUnica' } }, raiz).stdout.trim());
    const segunda = preTool({ tool_name: 'Grep', tool_input: { pattern: 'minhaFuncaoUnica' } }, raiz);
    assert.equal(segunda.stdout.trim(), '', 'repetir gasta token sem informar nada');
  } finally { rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('E2E: PreToolUse cala em busca textual, símbolo inexistente e outra ferramenta', () => {
  // Silêncio é o padrão. O Grep roda de qualquer jeito — e nestes casos ele é a ferramenta
  // certa, então falar seria só ruído.
  const raiz = repo({ comMapa: false });
  try {
    writeFileSync(join(raiz, 'src', 'a.js'), 'export function existe() {}\nexport function maxTokens() {}\nexport function tokenize() {}\n');
    const comum = preTool({ tool_name: 'Grep', tool_input: { pattern: 'token' } }, raiz, 's0');
    assert.equal(comum.stdout.trim(), '', 'palavra comum sem definição exata: os parciais são ruído');
    const regex = preTool({ tool_name: 'Grep', tool_input: { pattern: 'ai_triage\.flows.*' } }, raiz, 's1');
    assert.equal(regex.stdout.trim(), '', 'regex textual não é pergunta de símbolo');
    const ausente = preTool({ tool_name: 'Grep', tool_input: { pattern: 'NaoExisteEmLugarNenhum' } }, raiz, 's2');
    assert.equal(ausente.stdout.trim(), '', 'sem acerto o Grep resolve melhor');
    const curto = preTool({ tool_name: 'Grep', tool_input: { pattern: 'ab' } }, raiz, 's3');
    assert.equal(curto.stdout.trim(), '', 'nome curto casaria com meio mundo');
    const outra = preTool({ tool_name: 'Edit', tool_input: { file_path: 'x' } }, raiz, 's4');
    assert.equal(outra.stdout.trim(), '', 'só Grep interessa');
  } finally { rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('E2E: claude-md-hint anexa o bloco UMA VEZ, e cala nas próximas', () => {
  const raiz = repo({ comMapa: false });
  try {
    writeFileSync(join(raiz, 'CLAUDE.md'), '# Meu projeto\n\nAlgumas notas.\n');
    const primeira = rodar('claude-md-hint.mjs', [], raiz);
    assert.equal(primeira.status, 0);
    const j = JSON.parse(primeira.stdout);
    assert.match(j.hookSpecificOutput.additionalContext, /CLAUDE\.md/);

    const conteudo = readFileSync(join(raiz, 'CLAUDE.md'), 'utf8');
    assert.match(conteudo, /# Meu projeto/, 'conteúdo original precisa sobreviver intacto');
    assert.match(conteudo, /context-tools:before-explore/, 'bloco marcado precisa ter sido anexado');

    const segunda = rodar('claude-md-hint.mjs', [], raiz);
    assert.equal(segunda.stdout.trim(), '', 'segunda vez tem que calar — já fez');

    const conteudoDepois = readFileSync(join(raiz, 'CLAUDE.md'), 'utf8');
    assert.equal(conteudoDepois, conteudo, 'segunda chamada não pode duplicar nem alterar nada');
  } finally { rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('E2E: claude-md-hint não cria CLAUDE.md que o projeto não tinha', () => {
  const raiz = repo({ comMapa: false });
  try {
    const r = rodar('claude-md-hint.mjs', [], raiz);
    assert.equal(r.status, 0);
    assert.equal(r.stdout.trim(), '', 'sem CLAUDE.md, não há o que anexar — e não deve criar um');
    assert.equal(existsSync(join(raiz, 'CLAUDE.md')), false, 'não pode criar arquivo que o projeto não tinha');
  } finally { rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('E2E: claude-md-hint desliga com claudeMdHint:false na config', () => {
  const raiz = repo({ comMapa: false });
  try {
    writeFileSync(join(raiz, 'CLAUDE.md'), '# Projeto\n');
    mkdirSync(join(raiz, '.claude'), { recursive: true });
    writeFileSync(join(raiz, '.claude', 'context-tools.json'), JSON.stringify({ claudeMdHint: false }));
    const r = rodar('claude-md-hint.mjs', [], raiz);
    assert.equal(r.stdout.trim(), '', 'desligado por config, não pode escrever nada');
    const conteudo = readFileSync(join(raiz, 'CLAUDE.md'), 'utf8');
    assert.equal(conteudo, '# Projeto\n', 'CLAUDE.md não pode ser tocado quando desligado');
  } finally { rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('E2E: claude-md-hint não duplica se o CLAUDE.md já tem o bloco (copiado de outro projeto)', () => {
  const raiz = repo({ comMapa: false });
  try {
    writeFileSync(join(raiz, 'CLAUDE.md'), '# Projeto\n\n<!-- context-tools:before-explore -->\njá tinha\n<!-- /context-tools:before-explore -->\n');
    const antes = readFileSync(join(raiz, 'CLAUDE.md'), 'utf8');
    const r = rodar('claude-md-hint.mjs', [], raiz);
    assert.equal(r.stdout.trim(), '', 'bloco já presente: marca feito e cala, não duplica');
    assert.equal(readFileSync(join(raiz, 'CLAUDE.md'), 'utf8'), antes, 'conteúdo não pode mudar quando o bloco já existe');
  } finally { rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('E2E: claude-md-hint não grava em CLAUDE.md versionado; entrega a nota como contexto, em toda sessão', () => {
  // Visto num worktree novo: o hook anexou o bloco ao CLAUDE.md commitado e deixou a árvore suja.
  // O estado `.claude-md-hint-done` vive em cada checkout, então todo worktree e clone repetia.
  const raiz = repo({ comMapa: false });
  try {
    const g = (...a) => spawnSync('git', ['-C', raiz, ...a], { stdio: 'ignore' });
    const original = '# Meu projeto\n\nRegras do projeto.\n';
    writeFileSync(join(raiz, 'CLAUDE.md'), original);
    g('add', 'CLAUDE.md');
    g('commit', '-qm', 'add CLAUDE.md');

    for (const vez of [1, 2]) {
      const r = rodar('claude-md-hint.mjs', [], raiz, { CONTEXT_TOOLS_SESSION_ID: `s${vez}` });
      assert.equal(r.status, 0, r.stderr);
      const contexto = JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
      assert.match(contexto, /context-tools/, `sessão ${vez}: a nota precisa chegar como contexto`);
      assert.doesNotMatch(contexto, /<!--/, 'as marcas HTML só servem ao arquivo');
      assert.equal(readFileSync(join(raiz, 'CLAUDE.md'), 'utf8'), original, `sessão ${vez}: CLAUDE.md versionado não pode mudar`);
    }
    const status = spawnSync('git', ['-C', raiz, 'status', '--porcelain', '--', 'CLAUDE.md'], { encoding: 'utf8' });
    assert.equal(status.stdout.trim(), '', 'a árvore não pode ficar suja');
  } finally { rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('E2E: claude-md-hint mantém o bloco já commitado e não troca o texto antigo num arquivo versionado', () => {
  const raiz = repo({ comMapa: false });
  try {
    const g = (...a) => spawnSync('git', ['-C', raiz, ...a], { stdio: 'ignore' });
    const commitado = '# Projeto\n\n<!-- context-tools:before-explore -->\n## Before delegating to an exploration subagent\n\nFor "where is X defined" or "how does Y work" questions, try the `context-tools` skill (or\n`symbols.mjs`/`outline.mjs` directly) BEFORE spawning a broad exploration subagent. When a\ncurated doc already exists under `.claude/context/`, it resolves in seconds without spending a\nsubagent\'s budget. Reserve the subagent for genuinely open questions ("what\'s the behavior of X\nacross the whole system"), where coverage matters more than cost.\nThe rules in this `CLAUDE.md` remain the project\'s authority; this note is only an operational suggestion.\n<!-- /context-tools:before-explore -->\n';
    writeFileSync(join(raiz, 'CLAUDE.md'), commitado);
    g('add', 'CLAUDE.md');
    g('commit', '-qm', 'add CLAUDE.md');

    const r = rodar('claude-md-hint.mjs', [], raiz);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim(), '', 'o arquivo já traz a nota: repetir como contexto é só custo');
    assert.equal(readFileSync(join(raiz, 'CLAUDE.md'), 'utf8'), commitado, 'conteúdo commitado pelo usuário fica intacto');
  } finally { rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('E2E: claude-md-hint desligado cala também com CLAUDE.md versionado', () => {
  const raiz = repo({ comMapa: false });
  try {
    const g = (...a) => spawnSync('git', ['-C', raiz, ...a], { stdio: 'ignore' });
    writeFileSync(join(raiz, 'CLAUDE.md'), '# Projeto\n');
    g('add', 'CLAUDE.md');
    g('commit', '-qm', 'add CLAUDE.md');
    mkdirSync(join(raiz, '.claude'), { recursive: true });
    writeFileSync(join(raiz, '.claude', 'context-tools.json'), JSON.stringify({ claudeMdHint: false }));
    const r = rodar('claude-md-hint.mjs', [], raiz);
    assert.equal(r.stdout.trim(), '');
    assert.equal(readFileSync(join(raiz, 'CLAUDE.md'), 'utf8'), '# Projeto\n');
  } finally { rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('E2E: PreToolUse com entrada lixo sai em silêncio e com status 0', () => {
  const raiz = repo({ comMapa: false });
  try {
    for (const lixo of ['', 'nao e json', '{"tool_name":null}', '{}']) {
      const r = spawnSync(process.execPath, [S('pre-tool.mjs')], {
        input: lixo, env: { ...process.env, CLAUDE_PROJECT_DIR: raiz }, encoding: 'utf8', cwd: raiz,
      });
      assert.equal(r.status, 0, `M4 quebrou com entrada: ${JSON.stringify(lixo)}`);
      assert.equal(r.stdout.trim(), '');
    }
  } finally { rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

// ---- why.mjs: a unica pergunta em que ler mais codigo NAO ajuda.
test('E2E: why devolve os commits que moldaram as linhas do símbolo', () => {
  const raiz = repo({ comMapa: false });
  try {
    const g = (...a) => spawnSync('git', ['-C', raiz, ...a], { stdio: 'ignore' });
    writeFileSync(join(raiz, 'src', 'a.js'), 'export function guardaImportante() {\n  return 1;\n}\n');
    g('add', '-A');
    g('commit', '-qm', 'guard existe porque a fila estourava em producao');

    const r = rodar('why.mjs', ['guardaImportante', `--root=${raiz}`], raiz);
    assert.equal(r.status, 0);
    assert.match(r.stdout, /guardaImportante/, `precisa nomear o alvo: ${r.stdout}`);
    assert.match(r.stdout, /fila estourava/, 'precisa trazer a RAZÃO, que é o ponto todo');
  } finally { rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('E2E: why aceita <arquivo> <linha> sem depender do índice', () => {
  const raiz = repo({ comMapa: false });
  try {
    const g = (...a) => spawnSync('git', ['-C', raiz, ...a], { stdio: 'ignore' });
    writeFileSync(join(raiz, 'src', 'a.js'), 'const limiar = 300;\n');
    g('add', '-A');
    g('commit', '-qm', 'limiar medido, nao chutado');
    const r = rodar('why.mjs', ['src/a.js', '1', `--root=${raiz}`], raiz);
    assert.equal(r.status, 0);
    assert.match(r.stdout, /limiar medido/, `modo arquivo:linha falhou: ${r.stdout}`);
  } finally { rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('E2E: why distingue "não achei" de "não consegui olhar"', () => {
  // Sem git nao existe historico — e dizer "sem motivo registrado" seria mentir, porque a
  // busca nem aconteceu. Mesma doutrina do coupling.
  const semGit = mkdtempSync(join(tmpdir(), 'ctx-why-nogit-'));
  try {
    mkdirSync(join(semGit, 'src'), { recursive: true });
    writeFileSync(join(semGit, 'src', 'a.js'), 'export function existe() {}\n');
    const r = rodar('why.mjs', ['existe', `--root=${semGit}`], semGit);
    assert.equal(r.status, 0);
    assert.match(r.stdout, /no git repository|nenhum reposit/i, `esperava dizer que não há git: ${r.stdout}`);
  } finally { rmSync(semGit, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }

  const raiz = repo({ comMapa: false });
  try {
    const r = rodar('why.mjs', ['SimboloQueNaoExiste', `--root=${raiz}`], raiz);
    assert.equal(r.status, 0);
    assert.match(r.stdout, /not in the index|não está no índice/i);
  } finally { rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

// ---- O plugin instalado onde ele NAO SERVE. Regra: continuar ajudando quando pode, e nao
// atrapalhar quando nao pode — o que inclui nao QUEBRAR, nao MENTIR e nao cobrar caro por nada.
test('E2E: projeto em linguagem que o índice não lê — explica, não quebra, não mente', () => {
  const raiz = mkdtempSync(join(tmpdir(), 'ctx-incompat-'));
  try {
    mkdirSync(join(raiz, 'app'), { recursive: true });
    for (let i = 0; i < 5; i++) writeFileSync(join(raiz, 'app', `m${i}.rb`), `class Modelo${i}\nend\n`);

    const s = rodar('symbols.mjs', ['Modelo1', `--root=${raiz}`], raiz);
    assert.equal(s.status, 0);
    assert.match(s.stdout, /NONE in a language this index reads/, 'precisa dizer que a CAUSA é a linguagem');
    assert.match(s.stdout, /\.rb \(5\)/, 'precisa dizer QUAL linguagem e quantos arquivos');
    assert.match(s.stdout, /will NOT help/, 'precisa desmentir o remédio que não serve');

    // O SessionStart avisa o usuário da ausência de mapas (notice); o Stop permanece sem ruído
    // sem alterações ocorridas durante a sessão.
    for (const [script, args] of [['context-maps.mjs', ['--session-start']], ['context-maps.mjs', ['--stop-report']]]) {
      const r = rodar(script, args, raiz);
      assert.equal(r.status, 0);
      if (args[0] === '--session-start') assert.match(r.stdout, /No context maps were found/);
      else assert.equal(r.stdout.trim(), '', `${script} ${args[0]} não deve avisar sem alteração da sessão`);
    }
    const p = rodar('pre-tool.mjs', [], raiz);
    assert.equal(p.status, 0);
  } finally { rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('E2E: sem git, cada ferramenta faz a coisa certa (ajuda ou explica)', () => {
  const raiz = mkdtempSync(join(tmpdir(), 'ctx-nogit2-'));
  try {
    mkdirSync(join(raiz, 'src'), { recursive: true });
    writeFileSync(join(raiz, 'src', 'a.js'), 'export function existeAqui() {}\n');

    // symbols e audit-docs só precisam dos ARQUIVOS: têm que continuar funcionando.
    assert.match(rodar('symbols.mjs', ['existeAqui', `--root=${raiz}`], raiz).stdout, /a\.js/);
    assert.equal(rodar('audit-docs.mjs', [`--root=${raiz}`], raiz).status, 0);

    // coupling e why dependem de histórico: têm que DIZER que não há, nunca fingir resposta.
    const c = rodar('coupling.mjs', [`--root=${raiz}`], raiz);
    assert.match(c.stdout, /no git repository/i, `coupling precisa explicar: ${c.stdout}`);
    const w = rodar('why.mjs', ['existeAqui', `--root=${raiz}`], raiz);
    assert.match(w.stdout, /no git repository/i, `why precisa explicar: ${w.stdout}`);

    // Sem git e sem mapa, o hook não quebra: avisa o usuário e não põe nada no contexto do agente.
    const maps = JSON.parse(rodar('context-maps.mjs', ['--session-start'], raiz).stdout);
    assert.equal(maps.hookSpecificOutput.additionalContext, '');
    assert.match(maps.hookSpecificOutput._contextToolsNotice, /No context maps were found/);
  } finally { rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('E2E: sem git, Stop também enxerga arquivo tocado nesta sessão via mtime', () => {
  const raiz = mkdtempSync(join(tmpdir(), 'ctx-nogit-stop-'));
  const sid = 'sessao-sem-git';
  try {
    mkdirSync(join(raiz, 'src'), { recursive: true });
    writeFileSync(join(raiz, 'src', 'a.js'), 'export function existente() {}\n');

    // SessionStart grava o relógio de início (não há HEAD para gravar).
    rodar('context-maps.mjs', ['--session-start'], raiz, { CLAUDE_CODE_SESSION_ID: sid });

    // Toca 3 arquivos DEPOIS do início da sessão — nenhum mapa cobre. 3+ arquivos é o limiar de
    // relevância (MIN_ARQUIVOS_PARA_AVISAR): um arquivo avulso pequeno demais cala de propósito.
    writeFileSync(join(raiz, 'src', 'novo.js'), 'export function novo() {}\n');
    writeFileSync(join(raiz, 'src', 'novo2.js'), 'export function novo2() {}\n');
    writeFileSync(join(raiz, 'src', 'novo3.js'), 'export function novo3() {}\n');

    const r = rodar('context-maps.mjs', ['--stop-report'], raiz, { CLAUDE_CODE_SESSION_ID: sid });
    assert.equal(r.status, 0);
    const ctx = r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput.additionalContext : '';
    assert.match(ctx, /novo\.js/, `precisa acusar o arquivo novo sem mapa: ${ctx}`);
  } finally { rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('E2E: sem git, auditoria global detecta conteúdo alterado mesmo com mtime preservado', () => {
  const raiz = mkdtempSync(join(tmpdir(), 'ctx-nogit-hash-'));
  const fonte = join(raiz, 'src', 'a.js');
  const mapa = join(raiz, '.claude', 'context', 'area.md');
  const mtime = new Date('2020-01-01T00:00:00Z');
  try {
    mkdirSync(join(raiz, 'src'), { recursive: true });
    mkdirSync(join(raiz, '.claude', 'context'), { recursive: true });
    writeFileSync(fonte, 'export function alfa() {}\n');
    utimesSync(fonte, mtime, mtime);
    writeFileSync(mapa, '---\narea: "minha-area"\ncovers:\n  - "src/a.js"\nverified_at: 2021-01-01\n---\n');

    assert.equal(contextMapsStopReport(raiz), '', 'a referência legada limpa cria baseline local sem prompt');

    writeFileSync(fonte, 'export function beta() {}\n');
    utimesSync(fonte, mtime, mtime);
    const report = contextMapsStopReport(raiz);
    assert.match(report, /src\/a\.js/, 'o hash detecta mudança apesar do mtime antigo');
    assert.match(report, /ack.mjs/);

    const digest = fingerprintSourcesInRoot(raiz, ['src/a.js']).digest;
    writeFileSync(mapa, `---\narea: "minha-area"\ncovers:\n  - "src/a.js"\nverified_at: 2021-01-01\nsource_digest: ${digest}\n---\n`);
    assert.equal(contextMapsStopReport(raiz), '', 'o digest revisado limpa a pendência sem depender da data');
  } finally { rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('E2E: sem git, coupling aprende acoplamento por SESSÃO (cesta = sessão inteira, não commit)', () => {
  // Sem git, coupling.mjs não tem commit pra usar de cesta — usa a sessão inteira, gravada em
  // .claude/.coupling-sessions.json (ver recordSessionBasket em coupling.mjs). `minSessions`
  // (default 5) é o limiar abaixo do qual a resposta tem que ser "ainda não sei", não "sem
  // acoplamento" — por isso 5 sessões idênticas bastam para o link aparecer.
  const raiz = mkdtempSync(join(tmpdir(), 'ctx-coupling-nogit-'));
  try {
    mkdirSync(join(raiz, 'src'), { recursive: true });
    writeFileSync(join(raiz, 'src', 'a.js'), 'export function a() {}\n');
    writeFileSync(join(raiz, 'src', 'b.js'), 'export function b() {}\n');

    for (let i = 0; i < 5; i++) {
      const sid = `sessao-${i}`;
      rodar('context-maps.mjs', ['--session-start'], raiz, { CLAUDE_CODE_SESSION_ID: sid });
      writeFileSync(join(raiz, 'src', 'a.js'), `export function a() { return ${i}; }\n`);
      writeFileSync(join(raiz, 'src', 'b.js'), `export function b() { return ${i}; }\n`);
      // Qualquer chamada (não só --changed) grava a cesta da sessão atual.
      rodar('coupling.mjs', [], raiz, { CLAUDE_CODE_SESSION_ID: sid });
    }

    // Sessão nova, que não tocou nada — só CONSULTA o histórico já acumulado pelas 5 de cima.
    const r = rodar('coupling.mjs', [], raiz, { CLAUDE_CODE_SESSION_ID: 'sessao-consulta' });
    assert.equal(r.status, 0);
    assert.match(r.stdout, /a\.js/, `precisa listar a.js: ${r.stdout}`);
    assert.match(r.stdout, /b\.js/, `precisa listar b.js: ${r.stdout}`);
    assert.match(r.stdout, /5 sessions? recorded/i, `precisa dizer que o sinal vem de sessão, não commit: ${r.stdout}`);
  } finally { rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('E2E: sem git, coupling abaixo do limiar de sessões diz "ainda não sei", não "sem acoplamento"', () => {
  const raiz = mkdtempSync(join(tmpdir(), 'ctx-coupling-cold-'));
  try {
    mkdirSync(join(raiz, 'src'), { recursive: true });
    writeFileSync(join(raiz, 'src', 'a.js'), 'export function a() {}\n');
    writeFileSync(join(raiz, 'src', 'b.js'), 'export function b() {}\n');

    const sid = 'sessao-unica';
    rodar('context-maps.mjs', ['--session-start'], raiz, { CLAUDE_CODE_SESSION_ID: sid });
    writeFileSync(join(raiz, 'src', 'a.js'), 'export function a() { return 1; }\n');
    writeFileSync(join(raiz, 'src', 'b.js'), 'export function b() { return 1; }\n');

    const r = rodar('coupling.mjs', [], raiz, { CLAUDE_CODE_SESSION_ID: sid });
    assert.equal(r.status, 0);
    assert.match(r.stdout, /no git repository/i, `sem git precisa dizer isso: ${r.stdout}`);
    assert.match(r.stdout, /1 of 5/, `precisa dar o placar de quanto falta: ${r.stdout}`);
    assert.doesNotMatch(r.stdout, /no coupling above threshold/i, '1 sessão não é "medi e não achei" — é "ainda não medi o bastante"');
  } finally { rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('E2E: sessões concorrentes não corrompem o cache', () => {
  // Duas janelas do Claude Code no mesmo repo é caso comum. A gravação é atômica
  // (temporário + rename); sem isso um processo leria o que o outro está escrevendo.
  const raiz = mkdtempSync(join(tmpdir(), 'ctx-conc-'));
  try {
    mkdirSync(join(raiz, 'src'), { recursive: true });
    // Acima do limiar de cache, senão o tier B nem entra em jogo.
    for (let i = 0; i < 320; i++) writeFileSync(join(raiz, 'src', `a${i}.js`), `export function f${i}() {}\n`);

    const filhos = [1, 2, 3, 4].map((i) => rodar('symbols.mjs', [`f${i}`, `--root=${raiz}`], raiz));
    for (const [i, r] of filhos.entries()) {
      assert.equal(r.status, 0, `processo ${i} caiu`);
      assert.match(r.stdout, /definition\(s\)/, `processo ${i} não respondeu: ${r.stdout}`);
    }
    const cache = join(raiz, '.claude', '.symbols-cache.json');
    if (existsSync(cache)) {
      const c = JSON.parse(readFileSync(cache, 'utf8')); // lança se corrompido
      assert.ok(c.entries && Object.keys(c.entries).length > 0, 'cache gravado precisa ter entradas');
    }
  } finally { rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

// ---- handoff: o custo por mensagem cresce 3,4x com o contexto (medido em 65 sessoes), e o
// prefixo cacheado e regravado — zero vezes abaixo de 1h, mediana de 5 acima de 12h.
test('E2E: handoff lista o que a sessão tocou e NÃO inventa o resto', () => {
  const raiz = repo({ comMapa: false, comMudanca: true });
  try {
    const r = rodar('handoff.mjs', [`--root=${raiz}`], raiz);
    assert.equal(r.status, 0);
    assert.match(r.stdout, /src\/a\.js/, `precisa listar o arquivo tocado: ${r.stdout}`);
    // O estado volátil fica como formulário EM BRANCO: preencher por palpite viraria
    // handoff que mente, e um handoff que mente é pior que não ter handoff.
    assert.match(r.stdout, /NÃO tem como saber|CANNOT know/i, 'precisa separar o que ele não sabe');
    assert.match(r.stdout, /NÃO funcionou|did NOT work/i, 'precisa perguntar o que falhou');
  } finally { rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('E2E: handoff não reporta o estado interno do plugin como trabalho', () => {
  // O cache de símbolos e o baseline mudam a toda chamada. Lista-los seria a ferramenta
  // se confundindo com o trabalho. Mas os MAPAS são conteúdo real e têm que aparecer.
  const raiz = repo({ comMapa: false });
  try {
    mkdirSync(join(raiz, '.claude', 'context'), { recursive: true });
    writeFileSync(join(raiz, '.claude', '.symbols-cache.json'), '{"entries":{}}');
    writeFileSync(join(raiz, '.claude', '.context-maps-session-baseline.json'), '{}');
    writeFileSync(join(raiz, '.claude', 'context', 'area.md'), '---\narea: x\n---\n');
    const r = rodar('handoff.mjs', [`--root=${raiz}`], raiz);
    assert.doesNotMatch(r.stdout, /symbols-cache/, 'cache do plugin não é trabalho da sessão');
    assert.doesNotMatch(r.stdout, /session-baseline/, 'baseline do plugin não é trabalho');
    assert.match(r.stdout, /context\/area\.md/, 'mapa de contexto É trabalho e precisa aparecer');
  } finally { rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

// ---- sujeira herdada: o baseline guarda o HEAD, e `git diff <HEAD>` compara commit contra
// WORKING TREE — então tudo que já estava sujo antes da sessão entrava como trabalho dela.
// Medido em 2026-08-04: dois arquivos modificados 20 h ANTES da sessão foram anunciados como
// "tocados nesta sessão", e continuariam em todo handoff até alguém commitar.
test('E2E: sujeira que já existia antes da sessão NÃO vira trabalho da sessão', () => {
  const raiz = repo({ comMapa: false });
  const sid = 'sessao-sujeira-herdada';
  try {
    // Sujo ANTES de a sessão abrir: um rastreado modificado e um não rastreado.
    appendFileSync(join(raiz, 'src', 'a.js'), 'export function herdada() {}\n');
    writeFileSync(join(raiz, 'src', 'nova-herdada.js'), 'export function novaHerdada() {}\n');

    // SessionStart grava HEAD + o mtime da sujeira existente.
    rodar('context-maps.mjs', ['--session-start'], raiz, { CLAUDE_CODE_SESSION_ID: sid });

    const r = rodar('handoff.mjs', [`--root=${raiz}`], raiz, { CLAUDE_CODE_SESSION_ID: sid });
    assert.equal(r.status, 0);
    assert.doesNotMatch(r.stdout, /a\.js/, `sujeira herdada não é trabalho da sessão: ${r.stdout}`);
    assert.doesNotMatch(r.stdout, /nova-herdada\.js/, 'não rastreado herdado também não é');
  } finally { rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('E2E: arquivo já sujo que a sessão EDITA continua aparecendo', () => {
  // O outro lado da moeda, e o mais perigoso: subtrair pelo NOME esconderia trabalho real.
  // Por isso o critério é o mtime. `utimesSync` em vez de esperar o relógio — granularidade de
  // mtime varia por sistema de arquivos, e teste que depende disso pendura no CI de vez em quando.
  const raiz = repo({ comMapa: false });
  const sid = 'sessao-edita-o-que-ja-estava-sujo';
  try {
    appendFileSync(join(raiz, 'src', 'a.js'), 'export function jaEstavaSuja() {}\n');
    rodar('context-maps.mjs', ['--session-start'], raiz, { CLAUDE_CODE_SESSION_ID: sid });

    // A sessão mexe no mesmo arquivo que já estava sujo.
    appendFileSync(join(raiz, 'src', 'a.js'), 'export function editadaNaSessao() {}\n');
    const daquiUmaHora = new Date(Date.now() + 3600000);
    utimesSync(join(raiz, 'src', 'a.js'), daquiUmaHora, daquiUmaHora);

    const r = rodar('handoff.mjs', [`--root=${raiz}`], raiz, { CLAUDE_CODE_SESSION_ID: sid });
    assert.equal(r.status, 0);
    assert.match(r.stdout, /a\.js/, `trabalho real não pode sumir: ${r.stdout}`);
  } finally { rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('E2E: sem registro de sujeira, o handoff degrada para o comportamento antigo', () => {
  // Versão antiga do hook, sessão sem id, baseline podado: nada disso pode quebrar nem
  // esconder arquivo. Sem o registro, mostra tudo — que é conservador e nunca omite trabalho.
  const raiz = repo({ comMapa: false, comMudanca: true });
  try {
    const r = rodar('handoff.mjs', [`--root=${raiz}`], raiz, { CLAUDE_CODE_SESSION_ID: 'sessao-sem-baseline' });
    assert.equal(r.status, 0);
    assert.match(r.stdout, /src\/a\.js/, 'sem registro, o comportamento é o de antes');
  } finally { rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

// ---- o laço que faltava: o plugin manda dividir a sessão desde que existe, e até 2026-08-04
// ninguém sabia se dividir tinha funcionado. O veredito julga o par (sessão que fechou cara →
// sessão que a sucedeu), que só fica completo depois — julgar no início da sucessora um
// aquecimento que ela ainda não teve seria inventar.
test('E2E: o veredito da divisão CALA quando não há par para julgar', () => {
  // Sem transcript nenhum, silêncio total. É o caso mais comum e o contrato M4.
  const raiz = repo({ comMapa: false });
  try {
    const r = rodar('handoff.mjs', ['--session-start', `--root=${raiz}`], raiz, { CLAUDE_CODE_SESSION_ID: 'sem-par' });
    assert.equal(r.status, 0);
    assert.equal(r.stdout.trim(), '', 'sem par de sessões não há veredito honesto');
  } finally { rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('veredito: ganha, empata e perde nos pontos medidos', () => {
  // O ponto de equilíbrio é 1,75x o aquecimento típico (52 mensagens), de simulação
  // contrafactual sobre 69 sessões. Abaixo ganha, acima perde — e a curva não extrapola.
  const cara = { contexto: 400000, fim: 1000, msgsAteEdit: 50 };
  const suc = (msgs) => ({ contexto: 100000, inicio: 1000 + 3600000, msgsAteEdit: msgs });

  assert.equal(vereditoDaDivisao(cara, suc(36), 200000).veredito, 'ganhou');
  assert.equal(vereditoDaDivisao(cara, suc(91), 200000).veredito, 'empatou');
  assert.equal(vereditoDaDivisao(cara, suc(150), 200000).veredito, 'perdeu');

  // Sessão anterior BARATA: não houve divisão, então não há veredito a dar.
  assert.equal(vereditoDaDivisao({ ...cara, contexto: 80000 }, suc(36), 200000), null);
  // Sucessora que não produziu nada: aquecimento indefinido, não é zero.
  assert.equal(vereditoDaDivisao(cara, { ...suc(36), msgsAteEdit: null }, 200000), null);
  // Gap grande: é outro trabalho, não continuação.
  assert.equal(vereditoDaDivisao(cara, { ...suc(36), inicio: 1000 + 40 * 3600000 }, 200000), null);
});

test('pastaDeTranscripts acha a pasta de um WORKTREE (o ponto de `.claude`)', () => {
  // Regressão de 2026-08-04, achada abrindo sessão dentro de um worktree deste próprio repo.
  // Todo worktree tem `.claude/worktrees/` no caminho, e o Claude Code converte o `.` em `-`
  // junto com as barras. A codificação não convertia o ponto, então DENTRO DE WORKTREE esta
  // função devolvia `null` e o bloco de custo inteiro — veredito, aviso do Stop, métricas do
  // handoff — ficava morto em silêncio. Falha calada é o modo de falha que este plugin existe
  // para não ter, e ela estava no próprio plugin.
  const base = mkdtempSync(join(tmpdir(), 'ctx-proj-'));
  try {
    const worktree = 'C--Projetos-meu-app--claude-worktrees-ctv-76b94b';
    const simples = 'C--Meus-Projetos';
    mkdirSync(join(base, worktree));
    mkdirSync(join(base, simples));

    assert.equal(
      pastaDeTranscripts('C:\\Projetos\\meu-app\\.claude\\worktrees\\ctv-76b94b', base),
      join(base, worktree),
    );
    // O caso que já funcionava não pode ter regredido: espaço continua virando um traço só.
    assert.equal(pastaDeTranscripts('C:\\Meus Projetos', base), join(base, simples));
    // Raiz sem pasta correspondente continua devolvendo null em vez de chutar a mais parecida.
    assert.equal(pastaDeTranscripts('C:\\Projetos\\outro-repo', base), null);
  } finally { rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('metricasDaSessao normaliza o transcript do Codex sem usar a curva do Claude', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ctx-codex-transcript-'));
  const caminho = join(dir, 'rollout.jsonl');
  try {
    const linha = (timestamp, payload) => JSON.stringify({ timestamp, type: 'event_msg', payload });
    writeFileSync(caminho, [
      JSON.stringify({ timestamp: '2026-08-06T00:00:00.000Z', type: 'session_meta' }),
      JSON.stringify({ timestamp: '2026-08-06T00:00:00.500Z', type: 'turn_context', payload: { model: 'gpt-test-1' } }),
      linha('2026-08-06T03:00:00.000Z', { type: 'task_started' }),
      linha('2026-08-06T03:00:01.000Z', { type: 'token_count', info: {
        total_token_usage: { input_tokens: 120000, cached_input_tokens: 90000, cache_write_input_tokens: 0, output_tokens: 2000, reasoning_output_tokens: 500, total_tokens: 122500 },
        last_token_usage: { input_tokens: 180000, cached_input_tokens: 150000, cache_write_input_tokens: 0, output_tokens: 400, reasoning_output_tokens: 100, total_tokens: 180500 },
        model_context_window: 258400,
      }, rate_limits: { primary: { used_percent: 12 } } }),
      // Evento sem last_token_usage: o total acumulado não pode virar pico de contexto.
      linha('2026-08-06T05:00:00.000Z', { type: 'token_count', info: {
        total_token_usage: { input_tokens: 99000000, cached_input_tokens: 0, output_tokens: 0, total_tokens: 99000000 },
        model_context_window: 258400,
      } }),
      linha('2026-08-06T07:00:00.000Z', { type: 'task_compacted' }),
      linha('2026-08-06T07:00:01.000Z', { type: 'task_started' }),
      linha('2026-08-06T07:00:02.000Z', { type: 'token_count', info: {
        total_token_usage: { input_tokens: 150000, cached_input_tokens: 110000, cache_write_input_tokens: 1000, output_tokens: 3000, reasoning_output_tokens: 700, total_tokens: 153700 },
        last_token_usage: { input_tokens: 70000, cached_input_tokens: 60000, cache_write_input_tokens: 1000, output_tokens: 600, reasoning_output_tokens: 200, total_tokens: 70800 },
        model_context_window: 258400,
      }, rate_limits: { primary: { used_percent: 13 } } }),
    ].join('\n') + '\n');

    const m = metricasDaSessao(caminho);
    assert.equal(m.host, 'codex');
    assert.equal(m.msgs, 2, 'turnos devem vir dos task_started, não de uma curva de custo');
    assert.ok(Math.abs(m.horas - 7) < 0.01, `horas inesperadas: ${m.horas}`);
    assert.equal(m.contexto, 180000, 'contexto deve ser o maior input da última requisição');
    assert.equal(m.janela, 258400);
    assert.equal(m.percentualContexto, 180000 / 258400);
    assert.equal(m.totalInputTokens, 150000);
    assert.equal(m.totalCachedInputTokens, 110000);
    assert.equal(m.totalOutputTokens, 3000);
    assert.equal(m.compactacoes, 1);
    assert.equal(m.rateLimits.primary.used_percent, 13);
    assert.deepEqual(m.tokens, { input: 40000, output: 3000, cacheRead: 110000, cacheWrite: 1000 }, 'input do Codex já inclui o cache');
    assert.deepEqual(m.modelos, { 'gpt-test-1': 2 });
  } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('E2E: Codex não avisa por contexto/tempo, mas mantém métricas no handoff', () => {
  const raiz = repo({ comMapa: false, comMudanca: true });
  const dir = mkdtempSync(join(tmpdir(), 'ctx-codex-stop-'));
  const caminho = join(dir, 'rollout.jsonl');
  const sid = 'codex-sessao-longa';
  const linha = (timestamp, payload) => JSON.stringify({ timestamp, type: 'event_msg', payload });
  const token = (timestamp, input) => linha(timestamp, { type: 'token_count', info: {
    total_token_usage: { input_tokens: input, cached_input_tokens: input - 1000, cache_write_input_tokens: 0, output_tokens: 100, reasoning_output_tokens: 10, total_tokens: input + 110 },
    last_token_usage: { input_tokens: input, cached_input_tokens: input - 1000, cache_write_input_tokens: 0, output_tokens: 100, reasoning_output_tokens: 10, total_tokens: input + 110 },
    model_context_window: 258400,
  } });
  const ambiente = { CONTEXT_TOOLS_HOST: 'codex', CONTEXT_TOOLS_SESSION_ID: sid, CONTEXT_TOOLS_TRANSCRIPT_PATH: caminho };
  try {
    writeFileSync(caminho, [
      JSON.stringify({ timestamp: '2026-08-06T00:00:00.000Z', type: 'session_meta' }),
      linha('2026-08-06T03:00:00.000Z', { type: 'task_started' }),
      token('2026-08-06T03:00:01.000Z', 250000),
    ].join('\n') + '\n');
    const cedo = rodar('handoff.mjs', ['--stop-report', `--root=${raiz}`], raiz, ambiente);
    assert.equal(cedo.status, 0);
    assert.equal(cedo.stdout.trim(), '', 'contexto alto sozinho não deve disparar o aviso no Codex');

    writeFileSync(caminho, [
      JSON.stringify({ timestamp: '2026-08-06T00:00:00.000Z', type: 'session_meta' }),
      linha('2026-08-06T07:00:00.000Z', { type: 'task_started' }),
      token('2026-08-06T07:00:01.000Z', 70000),
    ].join('\n') + '\n');
    const tarde = rodar('handoff.mjs', ['--stop-report', `--root=${raiz}`], raiz, ambiente);
    assert.equal(tarde.status, 0);
    assert.equal(tarde.stdout.trim(), '', 'tempo alto também não deve disparar aviso no Codex');
    const handoff = rodar('handoff.mjs', ['--salvar', `--root=${raiz}`], raiz, ambiente);
    assert.equal(handoff.status, 0);
    assert.match(handoff.stdout, /Codex session/i, 'métricas do Codex continuam no handoff');
    assert.ok(existsSync(join(raiz, '.codex', 'context-tools', `handoff-${sid.slice(0, 8)}.md`)));
  } finally {
    rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('economiaEstimada não extrapola além da curva medida', () => {
  // Prometer número fora do que foi simulado seria inventar precisão.
  assert.equal(economiaEstimada(0.1), economiaEstimada(0.7), 'abaixo da curva, devolve a ponta');
  assert.equal(economiaEstimada(99), economiaEstimada(3.0), 'acima da curva, devolve a ponta');
  assert.ok(economiaEstimada(1.0) > 0 && economiaEstimada(2.0) < 0, 'o sinal vira no equilíbrio');
});

test('comandoDoPlugin descobre onde o script está, em vez de adivinhar', () => {
  // Ele conhecia dois layouts e caía no de `.claude/scripts/` por padrão. Existe um terceiro —
  // repositório cujos hooks apontam para o `scripts/` da própria fonte — e nele o aviso do Stop
  // mandava rodar um caminho INEXISTENTE. Adivinhar entre N casos sempre erra no N+1;
  // `import.meta.url` sabe a resposta.
  const raiz = process.platform === 'win32' ? 'C:\\proj' : '/proj';
  const j = (...p) => [raiz, ...p].join(process.platform === 'win32' ? '\\' : '/');

  const antes = process.env.CLAUDE_PLUGIN_ROOT;
  delete process.env.CLAUDE_PLUGIN_ROOT;
  try {
    // 1) fonte é o próprio repo (este caso, o que estava quebrado)
    assert.equal(comandoDoPlugin(raiz, j('scripts', 'handoff.mjs')), 'scripts/handoff.mjs');
    // 2) instalação standalone
    assert.equal(comandoDoPlugin(raiz, j('.claude', 'scripts', 'handoff.mjs')), '.claude/scripts/handoff.mjs');
    // 3) script FORA da raiz: não há relativo honesto, então vem absoluto — nunca um palpite curto
    const fora = comandoDoPlugin(raiz, process.platform === 'win32' ? 'C:\\outro\\scripts\\handoff.mjs' : '/outro/scripts/handoff.mjs');
    assert.match(fora, /outro\/scripts\/handoff\.mjs/);
    assert.ok(!fora.startsWith('..'), 'caminho relativo para fora da raiz não serve a ninguém');
    // 4) como plugin, a variável vence o caminho real (é a forma portátil)
    process.env.CLAUDE_PLUGIN_ROOT = j('plugin');
    assert.match(comandoDoPlugin(raiz, j('scripts', 'handoff.mjs')), /\$CLAUDE_PLUGIN_ROOT/);
  } finally {
    if (antes === undefined) delete process.env.CLAUDE_PLUGIN_ROOT;
    else process.env.CLAUDE_PLUGIN_ROOT = antes;
  }
});

test('E2E: símbolo grande demais não é atribuído — o nome não diria nada', () => {
  // `comIntervalos` fecha um símbolo na linha anterior ao próximo de mesma profundidade, então
  // um helper de topo seguido de chamadas que não viram símbolo engole todas elas. Foi o que
  // fez o handoff anunciar `function rodar` quando o que mudou foram testes dentro do intervalo
  // absorvido. Medido neste repo: mediana 11 linhas, p95 106, e o maior símbolo REAL tem 127.
  const raiz = repo({ comMapa: false });
  const g = (...a) => spawnSync('git', ['-C', raiz, ...a], { stdio: 'ignore' });
  const sid = 'sessao-span';
  try {
    // `helper` tem 3 linhas de verdade, mas absorve as 250 chamadas seguintes (que não são
    // símbolo) e fica com span > MAX_SPAN_ATRIBUIVEL. `pequena` fica logo depois, curtinha.
    const corpo = [
      'export function helper() {', '  return 1;', '}',
      ...Array.from({ length: 250 }, () => 'helper();'),
      'export function pequena() {', '  return 2;', '}',
    ];
    writeFileSync(join(raiz, 'src', 'grande.js'), corpo.join('\n') + '\n');
    g('add', '-A'); g('commit', '-qm', 'base');
    rodar('context-maps.mjs', ['--session-start'], raiz, { CLAUDE_CODE_SESSION_ID: sid });

    // Edita FUNDO no intervalo absorvido por `helper`, e também dentro de `pequena`.
    corpo[150] = 'helper(); // mudou aqui';
    corpo[corpo.length - 2] = '  return 22;';
    writeFileSync(join(raiz, 'src', 'grande.js'), corpo.join('\n') + '\n');

    const r = rodar('handoff.mjs', [`--root=${raiz}`], raiz, { CLAUDE_CODE_SESSION_ID: sid });
    assert.equal(r.status, 0);
    assert.match(r.stdout, /grande\.js/, 'o arquivo tem de aparecer de qualquer jeito');
    assert.doesNotMatch(r.stdout, /helper/, 'símbolo de 250+ linhas não diz onde retomar — não pode ser atribuído');
    assert.match(r.stdout, /pequena/, 'símbolo de tamanho útil continua sendo atribuído');
  } finally { rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('E2E: o Stop oferece a sessão nova sozinho, mas SÓ depois do bloco preenchido', () => {
  // A oferta não pode sair junto do aviso: naquele instante o bloco volátil acabou de ser
  // gerado EM BRANCO, e é ele que faz a retomada valer a pena. Então o hook espera o
  // preenchimento e oferece no turno seguinte, sem ninguém lembrar de comando. O prompt vai para
  // disco, não para o chat: quem o lê é a sessão nova.
  const raiz = repo({ comMapa: false, comMudanca: true });
  const transcritos = mkdtempSync(join(tmpdir(), 'ctx-transc-'));
  const sid = 'sessao-duas-fases';
  const env = { CLAUDE_CODE_SESSION_ID: sid, CONTEXT_TOOLS_TRANSCRIPTS: transcritos };
  const stop = () => rodar('handoff.mjs', ['--stop-report', `--root=${raiz}`], raiz, env);
  const doc = join(raiz, '.claude', `handoff-${sid.slice(0, 8)}.md`);
  try {
    // Transcript caro o bastante para cruzar o limiar de 200k de contexto.
    const uso = (n) => JSON.stringify({
      type: 'assistant', timestamp: new Date(17e11 + n * 60000).toISOString(),
      message: { usage: { cache_read_input_tokens: 260000, cache_creation_input_tokens: 100 } },
    });
    writeFileSync(join(transcritos, `${sid}.jsonl`),
      Array.from({ length: 40 }, (_, i) => uso(i)).join('\n') + '\n');

    // FASE 1 — avisa e grava o arquivo, e NÃO cospe prompt: o bloco acabou de nascer em branco.
    const f1 = stop();
    assert.equal(f1.status, 0);
    assert.match(f1.stdout, /Session at \d+k tokens/, `esperava o aviso, veio: ${f1.stdout}`);
    assert.ok(existsSync(doc), 'o handoff tinha de ser gerado');
    assert.doesNotMatch(f1.stdout, /Continuing work from a previous session/,
      'com o bloco em branco, entregar o prompt seria entregar a versão inútil');

    // Turno seguinte, ainda em branco: silêncio. Insistir ensinaria a ignorar a categoria.
    assert.equal(stop().stdout.trim(), '', 'em branco tem de calar');

    // O agente preenche a primeira pergunta.
    writeFileSync(doc, readFileSync(doc, 'utf8')
      .replace(/^(- \*\*.+?\*\*)\s*$/m, '$1 estava no parser de Pascal'));

    // FASE 2 — a oferta sai sozinha, com o comando de resposta amarrado a esta sessão.
    const f2 = stop();
    assert.equal(f2.status, 0);
    assert.match(f2.stdout, /Handoff ready/, `esperava a oferta, veio: ${f2.stdout}`);
    assert.match(f2.stdout, /AskUserQuestion/);
    assert.match(f2.stdout, /--sessao=sessao-duas-fases --resposta=sim/);
    assert.doesNotMatch(f2.stdout, /estava no parser de Pascal/, 'o handoff não vai para o chat da sessão cara');
    const prompt = readFileSync(doc.replace(/\.md$/, '.prompt.md'), 'utf8');
    assert.match(prompt, /Continuing work from a previous session/);
    assert.match(prompt, /estava no parser de Pascal/, 'o bloco preenchido vai no prompt');
    assert.match(prompt, /Origin: session `sessao-duas-fases`/, 'o prompt diz de que sessão veio');
    assert.doesNotMatch(prompt, /^handoff: 1/m, 'o cabeçalho fica no arquivo, não no prompt');
    assert.match(readFileSync(doc, 'utf8'), /^---\nhandoff: 1\nsession: sessao-duas-fases\n/, 'o arquivo carrega a versão do formato e a sessão de origem');

    // E uma vez só.
    assert.equal(stop().stdout.trim(), '', 'a oferta sai UMA vez por sessão');
  } finally {
    rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    rmSync(transcritos, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('E2E: aviso perdido no Stop vira UM lembrete no prompt seguinte, e só um', () => {
  // O `additionalContext` do Stop é descartado quando o turno acaba no resultado de uma
  // ferramenta que encerra o turno (caixa de próximo passo do app desktop): o pedido de
  // preencher sumia e a fase 2 nunca saía. O UserPromptSubmit lembra UMA vez; depois, silêncio.
  const raiz = repo({ comMapa: false, comMudanca: true });
  const transcritos = mkdtempSync(join(tmpdir(), 'ctx-transc-'));
  const sid = 'sessao-lembrete';
  const env = { CLAUDE_CODE_SESSION_ID: sid, CONTEXT_TOOLS_TRANSCRIPTS: transcritos };
  const stop = () => rodar('handoff.mjs', ['--stop-report', `--root=${raiz}`], raiz, env);
  const prompt = (e = env) => rodar('handoff-lembrete.mjs', [`--root=${raiz}`], raiz, e);
  const doc = join(raiz, '.claude', `handoff-${sid.slice(0, 8)}.md`);
  try {
    const uso = (n) => JSON.stringify({
      type: 'assistant', timestamp: new Date(17e11 + n * 60000).toISOString(),
      message: { usage: { cache_read_input_tokens: 260000, cache_creation_input_tokens: 100 } },
    });
    writeFileSync(join(transcritos, `${sid}.jsonl`),
      Array.from({ length: 40 }, (_, i) => uso(i)).join('\n') + '\n');

    // Sessão sem aviso: nada, nem estado gravado.
    assert.equal(prompt().stdout.trim(), '', 'sem aviso não há o que lembrar');
    assert.ok(!existsSync(join(raiz, '.claude', '.handoff-aviso.json')), 'sem aviso, o prompt não grava estado');

    assert.match(stop().stdout, /Session at \d+k tokens/, 'a fase 1 tinha de disparar');

    // Aviso emitido (e, no caso real, perdido) com o bloco em branco: um lembrete.
    const l1 = prompt();
    assert.equal(l1.status, 0);
    const out = JSON.parse(l1.stdout);
    assert.equal(out.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
    assert.match(out.hookSpecificOutput.additionalContext, /One-time reminder/);
    assert.match(out.hookSpecificOutput.additionalContext, /handoff-sessao-l\.md/);

    // Segundo prompt, ainda em branco: silêncio para sempre.
    assert.equal(prompt().stdout.trim(), '', 'o lembrete sai UMA vez');
    assert.equal(stop().stdout.trim(), '', 'o Stop segue calado com o bloco em branco');

    // Preenchido, a fase 2 sai no Stop: a oferta de sessão nova.
    writeFileSync(doc, readFileSync(doc, 'utf8')
      .replace(/^(- \*\*.+?\*\*)\s*$/m, '$1 parou no lembrete'));
    const f2 = stop();
    assert.match(f2.stdout, /Handoff ready/, `esperava a oferta, veio: ${f2.stdout}`);

    // A oferta também pode se perder no Stop: sem resposta, o prompt seguinte a repete UMA vez.
    const l2 = JSON.parse(prompt().stdout).hookSpecificOutput.additionalContext;
    assert.match(l2, /handoff at \.claude\/handoff-sessao-l\.prompt\.md is ready/);
    assert.match(l2, /--sessao=sessao-lembrete --resposta=sim/);
    assert.equal(prompt().stdout.trim(), '', 'a oferta é lembrada UMA vez');

    // Outra sessão no mesmo projeto, sem aviso próprio: nada.
    assert.equal(prompt({ ...env, CLAUDE_CODE_SESSION_ID: 'outra-sessao' }).stdout.trim(), '');
  } finally {
    rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    rmSync(transcritos, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

/** Sessão cara já na fase 2: aviso dado, bloco preenchido, oferta emitida. */
function sessaoComOferta(sid) {
  const raiz = repo({ comMapa: false, comMudanca: true });
  const transcritos = mkdtempSync(join(tmpdir(), 'ctx-transc-'));
  const env = { CLAUDE_CODE_SESSION_ID: sid, CONTEXT_TOOLS_TRANSCRIPTS: transcritos };
  const uso = (n) => JSON.stringify({
    type: 'assistant', timestamp: new Date(17e11 + n * 60000).toISOString(),
    message: { usage: { cache_read_input_tokens: 260000, cache_creation_input_tokens: 100 } },
  });
  writeFileSync(join(transcritos, `${sid}.jsonl`), Array.from({ length: 40 }, (_, i) => uso(i)).join('\n') + '\n');
  const doc = join(raiz, '.claude', `handoff-${sid.slice(0, 8)}.md`);
  rodar('handoff.mjs', ['--stop-report', `--root=${raiz}`], raiz, env);
  writeFileSync(doc, readFileSync(doc, 'utf8').replace(/^(- \*\*.+?\*\*)\s*$/m, '$1 faltava o teste do parser'));
  const oferta = rodar('handoff.mjs', ['--stop-report', `--root=${raiz}`], raiz, env);
  assert.match(oferta.stdout, /Handoff ready/, `a oferta tinha de sair: ${oferta.stdout}`);
  return {
    raiz, env, doc,
    // Como o agente roda: no Bash dele, com a sessão vinda do `--sessao` da oferta.
    handoff: (args, e = {}) => rodar('handoff.mjs', [`--root=${raiz}`, ...args], raiz, { ...env, ...e }),
    lembrete: () => rodar('handoff-lembrete.mjs', [`--root=${raiz}`], raiz, env),
    inicio: (evento) => rodar('handoff.mjs', ['--session-start', `--root=${raiz}`], raiz,
      { CLAUDE_CODE_SESSION_ID: evento.session_id }, JSON.stringify(evento)),
    estado: () => JSON.parse(readFileSync(join(raiz, '.claude', '.handoff-aviso.json'), 'utf8')),
    limpar: () => {
      rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      rmSync(transcritos, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    },
  };
}

test('E2E: o aviso chega NO MEIO do turno, quando o contexto cruza o limiar entre ferramentas', () => {
  // O Stop só dispara no fim do turno, e um turno que trabalha uma lista inteira ia de 200k a
  // 500k+ sem Stop nenhum. O PostToolUse confere a cada ferramenta, avisa uma vez com o mesmo
  // estado da fase 1 e pede para parar a lista no passo atual; o Stop seguinte não repete.
  const raiz = repo({ comMapa: false, comMudanca: true });
  const transcritos = mkdtempSync(join(tmpdir(), 'ctx-transc-'));
  const sid = 'sessao-meio-turno';
  const env = { CLAUDE_CODE_SESSION_ID: sid, CONTEXT_TOOLS_TRANSCRIPTS: transcritos };
  const tool = () => rodar('handoff-meio-turno.mjs', [`--root=${raiz}`], raiz, env);
  const stop = () => rodar('handoff.mjs', ['--stop-report', `--root=${raiz}`], raiz, env);
  const arq = join(transcritos, `${sid}.jsonl`);
  const uso = (n, ctx) => JSON.stringify({
    type: 'assistant', timestamp: new Date(17e11 + n * 60000).toISOString(),
    message: { usage: { cache_read_input_tokens: ctx, cache_creation_input_tokens: 100 } },
  }) + '\n';
  try {
    assert.equal(LIMIAR_MEIO_TURNO, LIMIAR_CONTEXTO, 'os dois hooks precisam avisar no mesmo limiar');

    // Pico antigo acima do limiar, mas a última requisição abaixo (houve compactação): cala.
    // A régua é o contexto de AGORA; e a cauda chega lá mesmo atrás de um resultado grande.
    writeFileSync(arq, uso(0, 260000) + uso(1, 90000)
      + JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content: 'x'.repeat(300 * 1024) }] } }) + '\n');
    assert.equal(tool().stdout.trim(), '', 'abaixo do limiar agora tem de calar');
    assert.ok(!existsSync(join(raiz, '.claude', '.handoff-aviso.json')), 'sem aviso, não grava estado');

    appendFileSync(arq, Array.from({ length: 30 }, (_, i) => uso(i + 2, 210000 + i * 1000)).join(''));
    const r = tool();
    assert.equal(r.status, 0, r.stderr);
    const j = JSON.parse(r.stdout);
    assert.equal(j.hookSpecificOutput.hookEventName, 'PostToolUse');
    const texto = j.hookSpecificOutput.additionalContext;
    assert.match(texto, /Session at 2\d\dk tokens/, `esperava o aviso, veio: ${texto}`);
    assert.match(texto, /MID-TURN/, 'precisa pedir para interromper a lista');
    assert.match(texto, /--sessao=sessao-meio-turno --resposta=sim/, 'a resposta fica amarrada a esta sessão');
    assert.ok(existsSync(join(raiz, '.claude', `handoff-${sid.slice(0, 8)}.md`)), 'o handoff é gerado junto, como na fase 1');

    assert.equal(tool().stdout.trim(), '', 'uma vez só: a ferramenta seguinte cala');
    assert.equal(stop().stdout.trim(), '', 'o Stop vê o aviso gravado e não repete a fase 1');
  } finally {
    rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    rmSync(transcritos, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('E2E: depois do aviso do Stop, o hook do meio do turno cala', () => {
  const raiz = repo({ comMapa: false, comMudanca: true });
  const transcritos = mkdtempSync(join(tmpdir(), 'ctx-transc-'));
  const sid = 'sessao-stop-primeiro';
  const env = { CLAUDE_CODE_SESSION_ID: sid, CONTEXT_TOOLS_TRANSCRIPTS: transcritos };
  try {
    writeFileSync(join(transcritos, `${sid}.jsonl`), JSON.stringify({
      type: 'assistant', timestamp: new Date(17e11).toISOString(),
      message: { usage: { cache_read_input_tokens: 260000 } },
    }) + '\n');
    assert.match(rodar('handoff.mjs', ['--stop-report', `--root=${raiz}`], raiz, env).stdout, /Session at/);
    assert.equal(rodar('handoff-meio-turno.mjs', [`--root=${raiz}`], raiz, env).stdout.trim(), '');
  } finally {
    rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    rmSync(transcritos, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('E2E: "sim" deixa o handoff pendente, a sessão nova o carrega sozinha e ele some do disco', () => {
  const s = sessaoComOferta('sessao-sim-origem');
  const prompt = s.doc.replace(/\.md$/, '.prompt.md');
  try {
    const r = s.handoff(['--sessao=sessao-sim-origem', '--resposta=sim']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /--retomar=sessao-s/, 'o prompt da sessão nova referencia ESTE handoff');
    assert.match(r.stdout, /\/clear/, 'no terminal: /clear basta');
    assert.equal(s.estado()._pendente.origem, 'sessao-sim-origem');
    assert.equal(s.lembrete().stdout.trim(), '', 'respondido: nada a lembrar');

    // `resume`/`compact` continuam uma sessão com contexto próprio: não consomem.
    assert.doesNotMatch(s.inicio({ session_id: 'outra', source: 'resume' }).stdout, /continues session/);
    // A própria sessão de origem também não.
    assert.doesNotMatch(s.inicio({ session_id: 'sessao-sim-origem', source: 'startup' }).stdout, /continues session/);
    assert.ok(existsSync(s.doc));

    // `/clear`: a sessão nova recebe o handoff no contexto, e os arquivos somem.
    const nova = s.inicio({ session_id: 'sessao-nova', source: 'clear' });
    assert.equal(nova.status, 0, nova.stderr);
    const ctx = JSON.parse(nova.stdout).hookSpecificOutput.additionalContext;
    assert.match(ctx, /continues session `sessao-s`/);
    assert.match(ctx, /faltava o teste do parser/);
    assert.match(ctx, /Origin: session `sessao-sim-origem`/);
    assert.ok(!existsSync(s.doc) && !existsSync(prompt), 'handoff usado é apagado');
    assert.equal(s.estado()._pendente, undefined);

    // O app desktop manda a sessão nova rodar `--retomar`: já carregado, não "nada pendente".
    const de_novo = s.handoff(['--retomar=sessao-s'], { CLAUDE_CODE_SESSION_ID: 'sessao-nova' });
    assert.match(de_novo.stdout, /already loaded/);
    // Uma terceira sessão não recebe nada.
    assert.doesNotMatch(s.inicio({ session_id: 'terceira', source: 'startup' }).stdout, /continues session/);
  } finally { s.limpar(); }
});

test('E2E: --retomar imprime o handoff certo e o apaga (sessão nova aberta pelo app)', () => {
  const s = sessaoComOferta('sessao-app-origem');
  try {
    s.handoff(['--sessao=sessao-app-origem', '--resposta=sim']);
    // Sessão aberta noutra pasta (worktree): o SessionStart dali não vê o pendente; o comando, sim.
    const r = s.handoff(['--retomar=sessao-a'], { CLAUDE_CODE_SESSION_ID: 'sessao-do-app' });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /Continuing work from a previous session/);
    assert.match(r.stdout, /faltava o teste do parser/);
    assert.ok(!existsSync(s.doc), 'consumido');
    assert.match(s.handoff(['--retomar'], { CLAUDE_CODE_SESSION_ID: 'mais-uma' }).stdout, /No pending handoff/);
  } finally { s.limpar(); }
});

test('E2E: "nao" mantém a sessão, cala o lembrete e não deixa nada pendente', () => {
  const s = sessaoComOferta('sessao-nao-origem');
  try {
    const r = s.handoff(['--sessao=sessao-nao-origem', '--resposta=nao']);
    assert.match(r.stdout, /Keeping this session/);
    assert.equal(s.lembrete().stdout.trim(), '');
    assert.equal(s.estado()._pendente, undefined);
    assert.doesNotMatch(s.inicio({ session_id: 'nova', source: 'clear' }).stdout, /continues session/);
    assert.ok(existsSync(s.doc), 'sem "sim", o handoff fica para quem quiser usar');
  } finally { s.limpar(); }
});

test('E2E: "compactar" entrega um /compact com restrição, erro exato e arquivos, e cala o lembrete', async () => {
  // A alternativa barata ao handoff: seguir na mesma sessão, mas com a instrução de foco pronta.
  // O resumo da compactação perde justamente caminho, erro literal e restrição dita uma vez.
  const s = sessaoComOferta('sessao-compactar');
  try {
    // A última pergunta do bloco volátil é a da restrição; o erro vem do transcript, no formato do
    // Claude Code (bloco `tool_result` dentro da mensagem do usuário).
    writeFileSync(s.doc, readFileSync(s.doc, 'utf8').replace(/^(- \*\*[^\n]+\*\*)[ \t]*$(?![\s\S]*^- \*\*)/m, '$1 nunca commitar com --no-verify'));
    appendFileSync(join(s.env.CONTEXT_TOOLS_TRANSCRIPTS, 'sessao-compactar.jsonl'), JSON.stringify({
      type: 'user', message: { content: [{ type: 'tool_result', is_error: true, content: 'Exit code 1\nAssertionError: esperado 3, veio 2' }] },
    }) + '\n');
    assert.match(readFileSync(s.doc, 'utf8'), /nunca commitar/, 'pré-condição: restrição gravada');

    const r = s.handoff(['--sessao=sessao-compactar', '--resposta=compactar']);
    assert.equal(r.status, 0, r.stderr);
    const linha = r.stdout.split('\n').find((l) => l.startsWith('/compact '));
    assert.ok(linha, `tinha de haver uma linha /compact pronta: ${r.stdout}`);
    assert.match(linha, /do not undo: nunca commitar com --no-verify/);
    assert.match(linha, /AssertionError: esperado 3, veio 2/, 'o erro literal');
    assert.match(linha, /src\/a\.js/, 'o caminho exato');
    assert.match(linha, /faltava o teste do parser/);
    assert.ok(linha.indexOf('nunca commitar') < linha.indexOf('src/a.js'), 'a restrição vem antes');
    assert.equal(s.estado()['sessao-compactar'].resposta, 'compactar');
    assert.equal(s.lembrete().stdout.trim(), '', 'respondido: nada a lembrar');
    assert.equal(s.estado()._pendente, undefined, 'compactar não deixa handoff pendente');

    // A oferta é UMA pergunta, sozinha, com a sessão nova recomendada (mais barata) e o compactar
    // por último: compactar paga uma chamada que lê o contexto inteiro e não é mais barato.
    const { makeT } = await import('../scripts/lib/i18n.mjs');
    for (const lang of ['en', 'pt']) {
      for (const chave of ['ses.oferta', 'ses.ofertaLembrete', 'ses.meioTurno']) {
        const texto = makeT(lang)(chave, { arq: 'x', cmd: 'h', mult: '1.5' });
        assert.match(texto, /ONE question|UMA pergunta/, `${lang} ${chave}: uma pergunta só`);
        const iNova = texto.search(/Recommended|Recomendado/);
        const iCompactar = texto.search(/"Compact here"|"Compactar aqui"/);
        assert.ok(iNova >= 0 && iCompactar > iNova, `${lang} ${chave}: sessão nova antes de compactar`);
      }
    }

    // Codex: o /compact dele não recebe instrução, então o texto sai solto, para a mensagem seguinte.
    // O estado do Codex mora em `.codex/context-tools/`, e o handoff dele também.
    mkdirSync(join(s.raiz, '.codex', 'context-tools'), { recursive: true });
    writeFileSync(join(s.raiz, '.codex', 'context-tools', 'handoff-sessao-c.md'), readFileSync(s.doc, 'utf8'));
    const codex = s.handoff(['--sessao=sessao-compactar', '--compactar'], { CONTEXT_TOOLS_HOST: 'codex' });
    assert.equal(codex.status, 0, codex.stderr);
    assert.doesNotMatch(codex.stdout, /^\/compact /m);
    assert.match(codex.stdout, /nunca commitar com --no-verify/);
  } finally { s.limpar(); }
});

test('E2E: o handoff traz a lista de tarefas e os últimos comandos git/gh, antes do bloco volátil', () => {
  // Push, merge e deploy já feitos são o que a sessão nova mais repete quando o handoff não diz.
  const s = sessaoComOferta('sessao-git-tarefas');
  try {
    const bloco = (content) => JSON.stringify({ type: 'assistant', message: { content } });
    appendFileSync(join(s.env.CONTEXT_TOOLS_TRANSCRIPTS, 'sessao-git-tarefas.jsonl'), [
      bloco([{ type: 'tool_use', id: 'p1', name: 'Bash', input: { command: 'git push -u origin feat/x' } }]),
      JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'p1', content: 'branch feat/x set up to track origin/feat/x' }] } }),
      bloco([{ type: 'tool_use', id: 'w1', name: 'TodoWrite', input: { todos: [{ content: 'Abrir o PR', status: 'in_progress' }] } }]),
    ].join('\n') + '\n');

    const r = s.handoff(['--sessao=sessao-git-tarefas']);
    assert.equal(r.status, 0, r.stderr);
    const iTarefas = r.stdout.indexOf('## Task list');
    const iGit = r.stdout.indexOf('## Latest git/gh commands');
    const iVolatil = r.stdout.lastIndexOf('\n## ');
    assert.ok(iTarefas > 0 && iGit > 0, `seções ausentes: ${r.stdout}`);
    assert.ok(iTarefas < iVolatil && iGit < iVolatil, 'o bloco volátil continua sendo o último ##');
    assert.match(r.stdout, /- \[in_progress\] Abrir o PR/);
    assert.match(r.stdout, /- `\$ git push -u origin feat\/x`\n {2}→ branch feat\/x set up to track/);

    const prompt = s.handoff(['--sessao=sessao-git-tarefas', '--prompt']);
    assert.match(prompt.stdout, /git push -u origin feat\/x/, 'o prompt da sessão nova leva os comandos');
    const compactar = s.handoff(['--sessao=sessao-git-tarefas', '--compactar']);
    assert.match(compactar.stdout, /Open tasks: Abrir o PR/);
    assert.match(compactar.stdout, /already run: "git push -u origin feat\/x"/);
  } finally { s.limpar(); }
});

test('E2E: o handoff lista os arquivos já lidos/editados, o mais recente primeiro, só dentro da raiz', () => {
  // Medido pelo Remote Claude em 136 cortes: a sucessora relia o que a antecessora já tinha lido
  // em 49% dos pares. A lista com a instrução de não reler é o que corta isso.
  const s = sessaoComOferta('sessao-conjunto');
  const fora = mkdtempSync(join(tmpdir(), 'ctx-fora-'));
  try {
    for (const f of ['lido.js', 'trecho.js', 'editado.js']) writeFileSync(join(s.raiz, 'src', f), '// x\n');
    writeFileSync(join(fora, 'segredo.js'), '// fora\n');
    const muitos = Array.from({ length: 20 }, (_, i) => join(s.raiz, 'src', `extra${i}.js`));
    for (const f of muitos) writeFileSync(f, '// y\n');
    const usar = (name, input) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: `u${name}${JSON.stringify(input).length}`, name, input }] } });
    appendFileSync(join(s.env.CONTEXT_TOOLS_TRANSCRIPTS, 'sessao-conjunto.jsonl'), [
      ...muitos.map((f) => usar('Read', { file_path: f })),
      usar('Read', { file_path: join(fora, 'segredo.js') }),
      usar('Read', { file_path: join(s.raiz, 'sumiu.js') }),
      usar('Read', { file_path: join(s.raiz, 'src', 'editado.js') }),
      usar('Read', { file_path: join(s.raiz, 'src', 'lido.js') }),
      usar('Read', { file_path: join(s.raiz, 'src', 'trecho.js'), offset: 10, limit: 80 }),
      usar('Edit', { file_path: join(s.raiz, 'src', 'editado.js'), old_string: 'a', new_string: 'b' }),
    ].join('\n') + '\n');

    const r = s.handoff(['--sessao=sessao-conjunto']);
    assert.equal(r.status, 0, r.stderr);
    const i = r.stdout.indexOf('## Files already read or edited');
    assert.ok(i > 0 && i < r.stdout.lastIndexOf('\n## '), `seção ausente ou depois do bloco volátil: ${r.stdout}`);
    const secao = r.stdout.slice(i, r.stdout.indexOf('\n## ', i + 1));
    assert.match(secao, /Do not re-read them/);
    assert.match(secao, /- `src\/editado\.js` \(edited\)\n- `src\/trecho\.js` \(read L10-89\)\n- `src\/lido\.js` \(read\)\n/);
    assert.doesNotMatch(secao, /segredo|sumiu|\/\/ x/, 'fora da raiz, inexistente e conteúdo ficam de fora');
    assert.equal((secao.match(/^- `/gm) || []).length, 15, 'teto de 15 arquivos');
    assert.match(secao, /^- … \+8$/m);
    assert.ok(secao.length < 3200, `seção grande demais: ${secao.length}`);

    const prompt = s.handoff(['--sessao=sessao-conjunto', '--prompt']);
    assert.match(prompt.stdout, /- `src\/editado\.js` \(edited\)/, 'o prompt da sessão nova leva a lista');
  } finally { s.limpar(); rmSync(fora, { recursive: true, force: true }); }
});

test('E2E: bloco volátil velho sai do --compactar (fica a restrição) e é avisado no --prompt', async () => {
  // Preenchido cedo numa sessão longa, o "próximo passo" já foi feito há muitos turnos. A régua é
  // o mtime do handoff contra o timestamp das edições do transcript.
  const s = sessaoComOferta('sessao-velha');
  try {
    writeFileSync(s.doc, readFileSync(s.doc, 'utf8').replace(/^(- \*\*[^\n]+\*\*)[ \t]*$(?![\s\S]*^- \*\*)/m, '$1 nunca commitar com --no-verify'));
    const recente = s.handoff(['--compactar']);
    assert.equal(recente.status, 0, recente.stderr);
    assert.match(recente.stdout, /faltava o teste do parser/, 'recente: o volátil entra inteiro');
    assert.doesNotMatch(recente.stdout, /turn\(s\) with edits/);

    // Depois do preenchimento: um turno editando outro arquivo (dois blocos, mesmo id) e uma
    // edição do próprio handoff, que não conta.
    const depois = new Date(statSync(s.doc).mtimeMs + 60000).toISOString();
    const edicao = (id, arq) => JSON.stringify({
      type: 'assistant', timestamp: depois,
      message: { id, content: [{ type: 'tool_use', name: 'Edit', input: { file_path: arq } }] },
    });
    appendFileSync(join(s.env.CONTEXT_TOOLS_TRANSCRIPTS, 'sessao-velha.jsonl'),
      [edicao('m1', join(s.raiz, 'src', 'b.js')), edicao('m1', join(s.raiz, 'src', 'c.js')), edicao('m2', s.doc)].join('\n') + '\n');

    const velho = s.handoff(['--compactar']);
    assert.equal(velho.status, 0, velho.stderr);
    assert.doesNotMatch(velho.stdout, /faltava o teste do parser/, 'velho: feito/falhou/próximo saem');
    assert.match(velho.stdout, /do not undo: nunca commitar com --no-verify/, 'a restrição fica');
    assert.match(velho.stdout, /filled 1 turn\(s\) with edits ago/);
    assert.match(velho.stdout, /rewrite the next step/);
    assert.doesNotMatch(velho.stdout, /are blank/, 'não é o aviso de bloco em branco');

    const prompt = s.handoff(['--prompt']);
    assert.equal(prompt.status, 0, prompt.stderr);
    assert.match(prompt.stdout, /written 1 turn\(s\) with edits before this prompt/);
    assert.match(prompt.stdout, /faltava o teste do parser/, 'o prompt mantém o bloco, avisado');

    // Sem timestamp no transcript, a âncora é a última edição do handoff no próprio transcript.
    const { edicoesDepoisDe } = await import('../scripts/lib/sessao.mjs');
    const semHora = join(s.env.CONTEXT_TOOLS_TRANSCRIPTS, 'sem-hora.jsonl');
    const linha = (id, arq) => JSON.stringify({ type: 'assistant', message: { id, content: [{ type: 'tool_use', name: 'Write', input: { file_path: arq } }] } });
    const ehHandoff = (p) => p.endsWith('handoff-x.md');
    writeFileSync(semHora, [linha('a', 'src/a.js'), linha('b', '.claude/handoff-x.md'), linha('c', 'src/a.js'), linha('d', 'src/b.js')].join('\n'));
    assert.equal(edicoesDepoisDe(semHora, Date.now(), ehHandoff), 2);
    writeFileSync(semHora, linha('a', 'src/a.js'));
    assert.equal(edicoesDepoisDe(semHora, Date.now(), ehHandoff), null, 'sem âncora: não sabe, não declara velho');
  } finally { s.limpar(); }
});

test('E2E: principal ativa do orquestrador não recebe oferta de sessão nova, só a de compactar', () => {
  // A principal não troca de sessão: compacta, para seguir recebendo as filhas. O registro dela
  // vale por 7 dias; sem ele, ou vencido, nada muda.
  const raiz = repo({ comMapa: false, comMudanca: true });
  const transcritos = mkdtempSync(join(tmpdir(), 'ctx-transc-'));
  const config = mkdtempSync(join(tmpdir(), 'ctx-claude-config-'));
  const sessoes = join(config, 'orquestrador', 'sessoes');
  mkdirSync(sessoes, { recursive: true });
  const uso = (n) => JSON.stringify({
    type: 'assistant', timestamp: new Date(17e11 + n * 60000).toISOString(),
    message: { usage: { cache_read_input_tokens: 260000, cache_creation_input_tokens: 100 } },
  });
  const sessao = (sid, at) => {
    writeFileSync(join(transcritos, `${sid}.jsonl`), Array.from({ length: 40 }, (_, i) => uso(i)).join('\n') + '\n');
    if (at !== undefined) writeFileSync(join(sessoes, `${sid}.json`), JSON.stringify({ at }));
    const env = { CLAUDE_CODE_SESSION_ID: sid, CONTEXT_TOOLS_TRANSCRIPTS: transcritos, CLAUDE_CONFIG_DIR: config };
    return {
      stop: () => rodar('handoff.mjs', ['--stop-report', `--root=${raiz}`], raiz, env),
      meio: () => rodar('handoff-meio-turno.mjs', [`--root=${raiz}`], raiz, env),
      lembrete: () => rodar('handoff-lembrete.mjs', [`--root=${raiz}`], raiz, env),
    };
  };
  const texto = (r) => (r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput.additionalContext : '');
  const estado = () => JSON.parse(readFileSync(join(raiz, '.claude', '.handoff-aviso.json'), 'utf8'));
  try {
    const p = sessao('principal-ativa', Date.now() - 3600000);
    const r = p.stop();
    assert.equal(r.status, 0, r.stderr);
    assert.match(texto(r), /active orchestrator main session/);
    assert.match(texto(r), /compacts automatically/);
    assert.doesNotMatch(texto(r), /AskUserQuestion|Handoff ready|fill in the four/);
    assert.equal(estado()['principal-ativa'].resposta, 'principal');
    assert.equal(texto(p.stop()), '', 'avisa uma vez só');
    assert.equal(p.lembrete().stdout.trim(), '', 'sem lembrete');
    assert.ok(!readdirSync(join(raiz, '.claude')).some((f) => f.endsWith('.prompt.md')), 'sem .prompt.md');

    const meio = sessao('principal-meio', Date.now());
    const m = meio.meio();
    assert.equal(m.status, 0, m.stderr);
    assert.match(texto(m), /active orchestrator main session/);
    assert.doesNotMatch(texto(m), /AskUserQuestion/);

    for (const [sid, at] of [['sem-registro', undefined], ['registro-vencido', Date.now() - 8 * 24 * 3600000]]) {
      const r2 = sessao(sid, at).stop();
      assert.equal(r2.status, 0, r2.stderr);
      assert.match(texto(r2), /Session at \d+k tokens/, `${sid}: fluxo normal`);
      assert.doesNotMatch(texto(r2), /orchestrator main session/, `${sid}: não é principal`);
    }
  } finally {
    for (const d of [raiz, transcritos, config]) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('E2E: modo host (CONTEXT_TOOLS_HOST_MODE) — hooks redundantes saem sem trabalho; --prompt segue', () => {
  const raiz = repo({ comMapa: false, comMudanca: true });
  const transcritos = mkdtempSync(join(tmpdir(), 'ctx-transc-'));
  const uso = (n) => JSON.stringify({
    type: 'assistant', timestamp: new Date(17e11 + n * 60000).toISOString(),
    message: { usage: { cache_read_input_tokens: 260000, cache_creation_input_tokens: 100 } },
  });
  const config = mkdtempSync(join(tmpdir(), 'ctx-claude-config-'));
  const home = mkdtempSync(join(tmpdir(), 'ctx-home-'));
  const host = 'remote-' + 'claude';
  try {
    for (const sid of ['host-modo', 'host-sem-corte']) writeFileSync(join(transcritos, `${sid}.jsonl`), Array.from({ length: 40 }, (_, i) => uso(i)).join('\n') + '\n');
    // Limpa o que um host (ex.: o Remote Claude rodando estes testes) já pôs no ambiente.
    const env = (extra, sid = 'host-modo') => ({ CLAUDE_CODE_SESSION_ID: sid, CONTEXT_TOOLS_TRANSCRIPTS: transcritos, CLAUDE_CONFIG_DIR: config, CONTEXT_TOOLS_HOME: home,
      CONTEXT_TOOLS_HANDOFF_THRESHOLD: '', CONTEXT_TOOLS_HOST_CONTINUATION: '', CONTEXT_TOOLS_HANDOFF_SIGNAL: '', ...extra });
    const lean = env({ CONTEXT_TOOLS_HOST_MODE: host, CONTEXT_TOOLS_HOST_CONTINUATION: '1' });
    for (const [script, args] of [['handoff.mjs', ['--stop-report']], ['handoff.mjs', ['--session-start']], ['handoff-meio-turno.mjs', []],
      ['handoff-lembrete.mjs', []], ['pair.mjs', ['--hook=prompt']], ['work.mjs', ['--stop-report']]]) {
      const r = rodar(script, [...args, `--root=${raiz}`], raiz, lean, '{}');
      assert.equal(r.status, 0, `${script} ${args}: ${r.stderr}`);
      assert.equal(r.stdout, '', `${script} ${args} sai calado`);
    }
    assert.ok(!existsSync(join(raiz, '.claude', 'handoff-host-mod.md')), 'o Stop não gerou handoff');
    const p = rodar('handoff.mjs', ['--prompt', `--root=${raiz}`], raiz, lean);
    assert.equal(p.status, 0, p.stderr);
    assert.match(p.stdout, /Continuing work from a previous session/, '--prompt continua: o host lê o sinal');
    // Sem o corte do host, o handoff é o único que a sessão tem: o Stop fala.
    const semCorte = rodar('handoff.mjs', ['--stop-report', `--root=${raiz}`], raiz, env({ CONTEXT_TOOLS_HOST_MODE: host }, 'host-sem-corte'), '{}');
    assert.equal(semCorte.status, 0, semCorte.stderr);
    assert.match(semCorte.stdout, /Session at \d+k tokens/, semCorte.stderr);
  } finally {
    for (const d of [raiz, transcritos, config, home]) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('modo host: só os scripts de hook listados, só nos modos redundantes, só com o valor exato', async () => {
  const { hookRedundante } = await import('../scripts/lib/host-gate.mjs');
  const host = { CONTEXT_TOOLS_HOST_MODE: 'remote-' + 'claude' };
  const corte = { ...host, CONTEXT_TOOLS_HOST_CONTINUATION: '1' };
  const cmd = (script, ...args) => ['node', `C:\\x\\context-tools\\scripts\\${script}`, ...args];
  assert.equal(hookRedundante(corte, cmd('handoff.mjs', '--stop-report')), true);
  assert.equal(hookRedundante(corte, cmd('handoff.mjs', '--prompt')), false);
  assert.equal(hookRedundante(host, cmd('handoff.mjs', '--stop-report')), false, 'sem o corte do host');
  assert.equal(hookRedundante(host, cmd('handoff-meio-turno.mjs')), false);
  assert.equal(hookRedundante(host, cmd('pair.mjs', '--hook=pre-tool')), true);
  assert.equal(hookRedundante(host, cmd('pair.mjs', 'status')), false, 'o CLI da dupla segue');
  assert.equal(hookRedundante(host, cmd('work.mjs', '--session-start')), true);
  assert.equal(hookRedundante(corte, cmd('session-write-journal.mjs', '--pre-tool-use')), false, 'o diário fica');
  assert.equal(hookRedundante(corte, cmd('lib/pair.mjs', '--hook=prompt')), false);
  assert.equal(hookRedundante({ ...corte, CONTEXT_TOOLS_HOST_MODE: 'claude' }, cmd('handoff-lembrete.mjs')), false);
  assert.equal(hookRedundante({}, cmd('handoff-lembrete.mjs')), false);
});

test('E2E: CONTEXT_TOOLS_HOST_CONTINUATION=1 cala a oferta de sessão nova; o handoff segue funcionando', () => {
  // O host corta o contexto e abre a sessão nova sozinho: nada de oferta, pergunta, .prompt.md nem
  // lembrete; só uma linha de custo. Outro valor, ou ausente, é o fluxo de sempre.
  const raiz = repo({ comMapa: false, comMudanca: true });
  const transcritos = mkdtempSync(join(tmpdir(), 'ctx-transc-'));
  const config = mkdtempSync(join(tmpdir(), 'ctx-claude-config-'));
  const home = mkdtempSync(join(tmpdir(), 'ctx-home-'));
  const uso = (n) => JSON.stringify({
    type: 'assistant', timestamp: new Date(17e11 + n * 60000).toISOString(),
    message: { usage: { cache_read_input_tokens: 260000, cache_creation_input_tokens: 100 } },
  });
  const sessao = (sid, extra) => {
    writeFileSync(join(transcritos, `${sid}.jsonl`), Array.from({ length: 40 }, (_, i) => uso(i)).join('\n') + '\n');
    const env = { CLAUDE_CODE_SESSION_ID: sid, CONTEXT_TOOLS_TRANSCRIPTS: transcritos, CLAUDE_CONFIG_DIR: config, CONTEXT_TOOLS_HOME: home, ...extra };
    return {
      stop: () => rodar('handoff.mjs', ['--stop-report', `--root=${raiz}`], raiz, env),
      meio: () => rodar('handoff-meio-turno.mjs', [`--root=${raiz}`], raiz, env),
      lembrete: () => rodar('handoff-lembrete.mjs', [`--root=${raiz}`], raiz, env),
      prompt: () => rodar('handoff.mjs', ['--prompt', `--root=${raiz}`], raiz, env),
      salvar: () => rodar('handoff.mjs', ['--salvar', `--root=${raiz}`], raiz, env),
    };
  };
  const texto = (r) => (r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput.additionalContext : '');
  const doc = (sid) => join(raiz, '.claude', `handoff-${sid.slice(0, 8)}.md`);
  const semPrompt = () => !readdirSync(join(raiz, '.claude')).some((f) => f.endsWith('.prompt.md'));
  try {
    const h = sessao('host-corta', { CONTEXT_TOOLS_HOST_CONTINUATION: '1' });
    const r = h.stop();
    assert.equal(r.status, 0, r.stderr);
    assert.match(texto(r), /Session at \d+k tokens/);
    assert.match(texto(r), /host handles continuation/);
    assert.doesNotMatch(texto(r), /AskUserQuestion|Fresh session from the handoff|Handoff ready|fill in the four/);
    assert.equal(texto(h.stop()), '', 'avisa uma vez só');
    assert.equal(h.lembrete().stdout.trim(), '', 'sem lembrete');
    assert.ok(semPrompt(), 'sem .prompt.md');

    // O host pede o handoff no corte: --prompt funciona e diz de que sessão veio.
    const p = h.prompt();
    assert.equal(p.status, 0, p.stderr);
    assert.match(p.stdout, /Continuing work from a previous session/);
    assert.match(p.stdout, /Origin: session `host-corta`/);
    assert.ok(semPrompt(), 'sem CONTEXT_TOOLS_HANDOFF_SIGNAL, --prompt só imprime');

    // Com o sinal pedido pelo host, o --prompt do corte salva o prompt e grava handoff-signal@1.
    const sinal = join(transcritos, 'sinal-host.json');
    const hs = sessao('host-sinal', { CONTEXT_TOOLS_HOST_CONTINUATION: '1', CONTEXT_TOOLS_HANDOFF_SIGNAL: sinal });
    assert.equal(hs.salvar().status, 0);
    writeFileSync(doc('host-sinal'), (readFileSync(doc('host-sinal'), 'utf8')).replace(/^(- \*\*.+?\*\*)\s*$/m, '$1 faltava o parser'));
    const ps = hs.prompt();
    assert.equal(ps.status, 0, ps.stderr);
    const s = JSON.parse(readFileSync(sinal, 'utf8'));
    assert.deepEqual(validarSinal(s), []);
    assert.equal(s.trigger, 'prompt');
    assert.equal(s.session, 'host-sinal');
    assert.equal(s.root, raiz);
    assert.equal(s.handoff, doc('host-sinal'));
    assert.equal(s.filled, true);
    assert.ok(s.context >= 200000);
    assert.equal(readFileSync(s.prompt, 'utf8').trim(), ps.stdout.trim(), 'o arquivo do prompt é a mesma saída');
    assert.doesNotMatch(readFileSync(sinal, 'utf8'), /faltava o parser/, 'o sinal leva caminhos e números, não o conteúdo');
    // Sinal sem host: --prompt não grava nada.
    const sinal2 = join(transcritos, 'sinal-sem-host.json');
    rmSync(s.prompt);
    assert.equal(sessao('host-nao', { CONTEXT_TOOLS_HANDOFF_SIGNAL: sinal2 }).prompt().status, 0);
    assert.ok(!existsSync(sinal2) && semPrompt(), 'sem HOST_CONTINUATION=1, --prompt só imprime');

    const meio = sessao('host-meio', { CONTEXT_TOOLS_HOST_CONTINUATION: '1' }).meio();
    assert.equal(meio.status, 0, meio.stderr);
    assert.match(texto(meio), /host handles continuation/);
    assert.doesNotMatch(texto(meio), /AskUserQuestion|MID-TURN/);

    // Valor diferente de "1" (e ausente): fluxo normal, com oferta depois do bloco preenchido.
    for (const [sid, extra] of [['host-outro', { CONTEXT_TOOLS_HOST_CONTINUATION: 'true' }], ['host-ausente', {}]]) {
      const s = sessao(sid, extra);
      const f1 = s.stop();
      assert.equal(f1.status, 0, f1.stderr);
      assert.doesNotMatch(texto(f1), /host handles continuation/, `${sid}: não é host`);
      writeFileSync(doc(sid), readFileSync(doc(sid), 'utf8').replace(/^(- \*\*.+?\*\*)\s*$/m, '$1 parei no parser'));
      assert.match(texto(s.stop()), /Handoff ready/, `${sid}: oferta normal`);
    }
    assert.ok(!semPrompt(), 'o fluxo normal grava o .prompt.md');
  } finally {
    for (const d of [raiz, transcritos, config, home]) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('E2E: SessionStart apaga handoffs gerados com mais de 7 dias, e só os gerados', () => {
  const raiz = repo({ comMapa: false });
  const dir = join(raiz, '.claude');
  try {
    mkdirSync(dir, { recursive: true });
    const velho = Date.now() / 1000 - 8 * 24 * 3600;
    const arqs = { velho: 'handoff-abcdef12.md', velhoPrompt: 'handoff-abcdef12.prompt.md', novo: 'handoff-12345678.md', manual: 'handoff-notas-do-time.md' };
    for (const nome of Object.values(arqs)) writeFileSync(join(dir, nome), 'x\n');
    for (const nome of [arqs.velho, arqs.velhoPrompt, arqs.manual]) utimesSync(join(dir, nome), velho, velho);
    const r = rodar('handoff.mjs', ['--session-start', `--root=${raiz}`], raiz, { CLAUDE_CODE_SESSION_ID: 'limpeza' }, '{}');
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!existsSync(join(dir, arqs.velho)) && !existsSync(join(dir, arqs.velhoPrompt)), 'gerado e velho: apagado');
    assert.ok(existsSync(join(dir, arqs.novo)), 'gerado e recente: fica');
    assert.ok(existsSync(join(dir, arqs.manual)), 'escrito à mão: nunca é tocado');
  } finally { rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('E2E: aviso que chegou e foi preenchido não gera lembrete', () => {
  // Caso comum: o aviso do Stop chega, o agente preenche no turno extra, e o prompt seguinte
  // já encontra o bloco preenchido. Lembrar ali seria ruído.
  const raiz = repo({ comMapa: false, comMudanca: true });
  const transcritos = mkdtempSync(join(tmpdir(), 'ctx-transc-'));
  const sid = 'sessao-preenchida';
  const env = { CLAUDE_CODE_SESSION_ID: sid, CONTEXT_TOOLS_TRANSCRIPTS: transcritos };
  const doc = join(raiz, '.claude', `handoff-${sid.slice(0, 8)}.md`);
  try {
    writeFileSync(join(transcritos, `${sid}.jsonl`), Array.from({ length: 40 }, (_, n) => JSON.stringify({
      type: 'assistant', timestamp: new Date(17e11 + n * 60000).toISOString(),
      message: { usage: { cache_read_input_tokens: 260000, cache_creation_input_tokens: 100 } },
    })).join('\n') + '\n');
    rodar('handoff.mjs', ['--stop-report', `--root=${raiz}`], raiz, env);
    writeFileSync(doc, readFileSync(doc, 'utf8').replace(/^(- \*\*.+?\*\*)\s*$/m, '$1 feito'));
    const r = rodar('handoff-lembrete.mjs', [`--root=${raiz}`], raiz, env);
    assert.equal(r.status, 0);
    assert.equal(r.stdout.trim(), '', 'bloco preenchido: não há o que lembrar');
  } finally {
    rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    rmSync(transcritos, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('--prompt corta o cabeçalho por ESTRUTURA, em idioma que o i18n nem conhece', () => {
  // O corte era regex de texto traduzido (`^Esta sessão:|^This session:`). Modo de falha:
  // idioma novo no i18n — ou handoff gerado por outra versão — e o bloco de métricas vazava
  // para o prompt, calado. Aqui o documento está em ALEMÃO, que o i18n não fala: se o corte
  // dependesse de reconhecer a frase, as métricas passariam direto.
  const raiz = repo({ comMapa: false, comMudanca: true });
  const sid = 'sessao-estrutura';
  try {
    mkdirSync(join(raiz, '.claude'), { recursive: true });
    writeFileSync(
      join(raiz, '.claude', `handoff-${sid.slice(0, 8)}.md`),
      ['# Übergabe der Sitzung — 2026-08-04',
        '',
        'Diese Sitzung: 229 Nachrichten, 212k Token Kontext.',
        'Gemessen an 65 echten Sitzungen: jede Nachricht kostet 1.6x.',
        '',
        '## repositório — 2 arquivo(s)',
        '- `src/velho.js`',
        '',
        '## O que a ferramenta NÃO tem como saber — preencha antes de fechar',
        '- **Estado:** o parser de Pascal',
        ''].join('\n'),
    );
    const r = rodar('handoff.mjs', ['--prompt', `--root=${raiz}`], raiz, { CLAUDE_CODE_SESSION_ID: sid });
    assert.equal(r.status, 0);
    // NADA de fora do bloco volátil do arquivo salvo pode chegar ao prompt — nem o título, nem
    // as métricas, nem a lista de arquivos dele. Desde a mescla isso vale por CONSTRUÇÃO (só o
    // volátil é enxertado), e não mais por reconhecer a frase; o alemão está aqui justamente
    // para que um idioma que o i18n não fala não tenha como passar por acidente.
    for (const vazado of [/Übergabe/, /Diese Sitzung/, /Gemessen an/, /src\/velho\.js/]) {
      assert.doesNotMatch(r.stdout, vazado, `conteúdo não-volátil do arquivo salvo vazou: ${vazado}`);
    }
    // O bloco mecânico vem fresco, no idioma da config, refletindo o que a sessão tocou de fato.
    assert.match(r.stdout, /src\/a\.js/, 'a lista de arquivos tem de ser a real, gerada agora');
    assert.match(r.stdout, /o parser de Pascal/, 'e o bloco volátil preenchido sobrevive');
  } finally { rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('--prompt re-rotula o bloco volátil em vez de repetir "preencha"', () => {
  // No arquivo o bloco se chama "preencha antes de fechar" e vem com o aviso de que está em
  // branco de propósito — certos para quem vai preencher. Num prompt cujo bloco JÁ está
  // preenchido, os dois viram uma instrução que o próprio documento mostra cumprida, na cara
  // de quem acabou de colá-lo.
  //
  // O arquivo aqui é gravado em PORTUGUÊS e lido com a config em inglês, de propósito: é o
  // caso que derrubou a primeira tentativa, que comparava o texto traduzido. Localizar o bloco
  // por estrutura (último `##` do documento) é o que faz isto valer para handoff gerado em
  // outro idioma ou por uma versão anterior — falhar aí seria falhar calado, que é exatamente
  // o defeito que este re-rótulo veio consertar.
  const raiz = repo({ comMapa: false, comMudanca: true });
  const sid = 'sessao-rotulo';
  try {
    mkdirSync(join(raiz, '.claude'), { recursive: true });
    writeFileSync(
      join(raiz, '.claude', `handoff-${sid.slice(0, 8)}.md`),
      ['# Handoff', '', '## O que a ferramenta NÃO tem como saber — preencha antes de fechar',
        'Tudo acima saiu do git e dos mapas. O que vem abaixo só existe na sua cabeça, e é exatamente o que faz a próxima sessão começar rápido. Fica em branco de propósito: palpite aqui vira handoff que mente.',
        '', '- **O que estava sendo feito, e até onde chegou:** o parser de Pascal', ''].join('\n'),
    );
    const r = rodar('handoff.mjs', ['--prompt', `--root=${raiz}`], raiz, { CLAUDE_CODE_SESSION_ID: sid });
    assert.equal(r.status, 0);
    assert.match(r.stdout, /o parser de Pascal/, 'o conteúdo preenchido tem de sobreviver');
    assert.doesNotMatch(r.stdout, /preencha antes de fechar/, 'o prompt não pode pedir o que já está feito');
    assert.doesNotMatch(r.stdout, /em branco de propósito/, 'o aviso de "está em branco" contradiz um bloco preenchido');
    // O título novo sai no idioma da CONFIG (aqui, inglês), enquanto o corpo preservado
    // continua na língua em que foi escrito. É o comportamento certo: o enquadramento é da
    // sessão que está começando; o conteúdo é da que terminou, e reescrevê-lo seria inventar.
    assert.match(r.stdout, /## What only the previous session knew/, 'o bloco precisa continuar tendo um título');
    // O corte do cabeçalho também é estrutural (tudo antes do primeiro `##`). O documento
    // gravado acima tem `# Handoff` em português; nenhuma regex de idioma participa disso.
    assert.doesNotMatch(r.stdout, /^# Handoff/m, 'o título do arquivo não entra no prompt');
  } finally { rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('--prompt regenera o bloco MECÂNICO e preserva só o volátil', () => {
  // Pego em produção, no mesmo dia em que a entrega automática do prompt foi escrita: o
  // `--prompt` preferia o arquivo salvo INTEIRO, para não apagar o bloco volátil — e com isso
  // congelava também a lista de arquivos, que é derivável. Numa sessão longa, o handoff
  // preenchido cedo entregava no fim uma lista velha e um "próximo passo" já feito.
  //
  // A divisão certa é a mesma do resto do arquivo: preservar o que ninguém consegue derivar,
  // regenerar o que se deriva sozinho.
  const raiz = repo({ comMapa: false, comMudanca: true });
  const sid = 'sessao-mescla';
  try {
    mkdirSync(join(raiz, '.claude'), { recursive: true });
    // Handoff "antigo": bloco mecânico mentiroso, bloco volátil legítimo.
    writeFileSync(
      join(raiz, '.claude', `handoff-${sid.slice(0, 8)}.md`),
      ['# Handoff', '', '## repositório — 1 arquivo(s)', '- `arquivo-que-nao-existe-mais.js`', '',
        '## O que a ferramenta NÃO tem como saber — preencha antes de fechar',
        '- **Estado:** o parser de Pascal', ''].join('\n'),
    );
    const r = rodar('handoff.mjs', ['--prompt', `--root=${raiz}`], raiz, { CLAUDE_CODE_SESSION_ID: sid });
    assert.equal(r.status, 0);
    assert.match(r.stdout, /o parser de Pascal/, 'o bloco volátil preenchido tem de sobreviver');
    assert.doesNotMatch(r.stdout, /arquivo-que-nao-existe-mais/,
      'o bloco mecânico tem de vir fresco do git, não congelado no arquivo salvo');
    assert.match(r.stdout, /src\/a\.js/, 'e tem de refletir o que a sessão realmente tocou');
  } finally { rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('E2E: --prompt NÃO descarta o bloco volátil já preenchido', () => {
  // O prompt é para colar numa sessão nova, e a única parte que o faz valer é o bloco volátil.
  // Regenerar o documento aqui apagaria exatamente o que alguém acabou de escrever.
  const raiz = repo({ comMapa: false, comMudanca: true });
  const sid = 'sessao-prompt-preenchido';
  try {
    mkdirSync(join(raiz, '.claude'), { recursive: true });
    writeFileSync(
      join(raiz, '.claude', `handoff-${sid.slice(0, 8)}.md`),
      '# Handoff\n\n## repo\n- `src/a.js`\n\n- **O que estava sendo feito:** RESPOSTA-JA-ESCRITA\n'
    );
    const r = rodar('handoff.mjs', ['--prompt', `--root=${raiz}`], raiz, { CLAUDE_CODE_SESSION_ID: sid });
    assert.equal(r.status, 0);
    assert.match(r.stdout, /RESPOSTA-JA-ESCRITA/, `o preenchido tem que sobreviver: ${r.stdout}`);
    assert.match(r.stdout, /Continuing work|Continuando o trabalho/, 'precisa do enquadramento de quem cola');
  } finally { rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('E2E: --prompt gera do zero quando não há arquivo salvo', () => {
  const raiz = repo({ comMapa: false, comMudanca: true });
  try {
    const r = rodar('handoff.mjs', ['--prompt', `--root=${raiz}`], raiz, { CLAUDE_CODE_SESSION_ID: 'sem-arquivo' });
    assert.equal(r.status, 0);
    assert.match(r.stdout, /src\/a\.js/, 'sem arquivo salvo, monta na hora');
  } finally { rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('E2E: o aviso de sessão cara cala quando não há transcript', () => {
  // M4: sem dado, silêncio. E nunca pode derrubar o Stop.
  const raiz = repo({ comMapa: false });
  try {
    const r = rodar('handoff.mjs', ['--stop-report', `--root=${raiz}`], raiz, { CLAUDE_CODE_SESSION_ID: 'sessao-que-nao-existe' });
    assert.equal(r.status, 0);
    assert.equal(r.stdout.trim(), '', 'sem transcript não há o que afirmar');
  } finally { rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('E2E: handoff diz QUAIS SÍMBOLOS mudaram, não só o arquivo', () => {
  // "Você mexeu em triageService.js" quase não informa: são 14.249 linhas. Cruzar o
  // `git diff -U0` com os intervalos que o índice já guarda transforma isso em
  // "mexeu em registerFeedback" — que é onde a próxima sessão retoma.
  const raiz = repo({ comMapa: false });
  try {
    writeFileSync(join(raiz, 'src', 'a.js'), [
      'export function intocada() { return 1; }',
      'export function alterada() { return 2; }',
      'export function tambemIntocada() { return 3; }',
    ].join('\n') + '\n');
    const g = (...a) => spawnSync('git', ['-C', raiz, ...a], { stdio: 'ignore' });
    g('add', '-A'); g('commit', '-qm', 'base');
    writeFileSync(join(raiz, 'src', 'a.js'), [
      'export function intocada() { return 1; }',
      'export function alterada() { return 22; }',
      'export function tambemIntocada() { return 3; }',
    ].join('\n') + '\n');

    const r = rodar('handoff.mjs', [`--root=${raiz}`], raiz);
    assert.equal(r.status, 0);
    assert.match(r.stdout, /alterada/, `precisa nomear o símbolo mudado: ${r.stdout}`);
    assert.doesNotMatch(r.stdout, /tambemIntocada/, 'símbolo não tocado não pode entrar');
  } finally { rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('E2E: o aviso de sessão sai UMA VEZ e já deixa o handoff em disco', () => {
  // Repetir não traz informação nova — só ensina a ignorar a categoria inteira, que é o
  // mesmo raciocínio do aviso de "sem mapa". E gerar o handoff junto evita uma volta
  // inteira na hora em que o usuário decidir fechar.
  const raiz = repo({ comMapa: false });
  const sid = 'sessao-de-teste-aviso';
  try {
    // Transcript falso: contexto acima do limiar de 200k.
    const projDir = join(tmpdir(), 'ctx-fake-proj');
    rmSync(projDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    const r1 = rodar('handoff.mjs', ['--stop-report', `--root=${raiz}`], raiz, { CLAUDE_CODE_SESSION_ID: sid });
    // Sem transcript real o aviso cala — e isso já é o contrato M4 sendo cumprido.
    assert.equal(r1.status, 0);
    assert.equal(r1.stdout.trim(), '', 'sem dado de sessão, silêncio');
  } finally { rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('E2E: SubagentStart dá o atalho e as áreas a cada subagente, inclusive em paralelo', () => {
  const raiz = repo();
  try {
    const evento = (agent_id) => JSON.stringify({ session_id: 's1', agent_id, agent_type: 'Explore' });
    const a = rodar('context-maps.mjs', ['--subagent-start'], raiz, {}, evento('a1'));
    const b = rodar('context-maps.mjs', ['--subagent-start'], raiz, {}, evento('a2'));
    for (const r of [a, b]) {
      assert.equal(r.status, 0);
      const j = JSON.parse(r.stdout).hookSpecificOutput;
      assert.equal(j.hookEventName, 'SubagentStart');
      assert.match(j.additionalContext, /ct\.mjs"?` find <name>/);
      assert.match(j.additionalContext, /minha-area/);
      assert.ok(j.additionalContext.length <= 600, `aviso de subagente com ${j.additionalContext.length} chars`);
    }
    writeFileSync(join(raiz, '.claude', 'context-tools.json'), JSON.stringify({ subagentContext: false }));
    assert.equal(rodar('context-maps.mjs', ['--subagent-start'], raiz, {}, evento('a3')).stdout, '');
    // Sem mapas, calado: o atalho sozinho não foi usado por subagente nenhum na medição.
    rmSync(join(raiz, '.claude', 'context-tools.json'));
    rmSync(join(raiz, '.claude', 'context'), { recursive: true, force: true });
    const semMapas = rodar('context-maps.mjs', ['--subagent-start'], raiz, {}, evento('a4'));
    assert.equal(semMapas.status, 0);
    assert.equal(semMapas.stdout, '');
    // Agente delegado (`ct-*`) recebe a linha do `ct` mesmo sem mapas: delega-se num turno só, sem briefing.
    const delegado = rodar('context-maps.mjs', ['--subagent-start'], raiz, {}, JSON.stringify({ session_id: 's1', agent_id: 'a5', agent_type: 'context-tools:ct-explorer' }));
    const ctx = JSON.parse(delegado.stdout).hookSpecificOutput.additionalContext;
    assert.match(ctx, /ct\.mjs"?` find <name>/);
    assert.doesNotMatch(ctx, /Context maps in/);
  } finally { rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

// No Windows o host às vezes escreve o evento e não fecha o stdin, e alguns shells prefixam BOM.
// Com `readFileSync(0)` o hook ficava parado até o timeout do host; agora segue assim que o
// evento JSON está completo, e o BOM não derruba o parse.
test('E2E: hook com stdin aberto e BOM responde e termina sozinho', async () => {
  const raiz = repo();
  const rodarAberto = (script, args, evento) => new Promise((resolve) => {
    const filho = spawn(process.execPath, [S(script), ...args], {
      env: { ...process.env, CONTEXT_TOOLS_HOST: 'claude', CONTEXT_MAPS_ROOT: raiz, CLAUDE_PROJECT_DIR: raiz, CONTEXT_TOOLS_LANG: 'en' },
      cwd: raiz,
    });
    let stdout = '';
    filho.stdout.on('data', (d) => { stdout += d; });
    const inicio = Date.now();
    const trava = setTimeout(() => filho.kill(), 15000);
    filho.on('exit', (status) => { clearTimeout(trava); resolve({ status, stdout, ms: Date.now() - inicio }); });
    filho.stdin.write(`﻿${JSON.stringify(evento)}`); // e nunca chama end()
  });
  try {
    const r = await rodarAberto('context-maps.mjs', ['--subagent-start'], { session_id: 's1', agent_id: 'a1', agent_type: 'Explore' });
    assert.equal(r.status, 0, `hook morto pelo teste depois de ${r.ms} ms: travou esperando o fim do stdin`);
    assert.match(JSON.parse(r.stdout).hookSpecificOutput.additionalContext, /minha-area/);
  } finally { rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('readHookInput: tira BOM, segue com o JSON completo e respeita o prazo sem entrada', async () => {
  const { PassThrough } = await import('node:stream');
  const { readHookInput, readHookEvent } = await import('../scripts/lib/hook-input.mjs');
  const aberto = new PassThrough();
  const lido = readHookInput({ stream: aberto, timeoutMs: 5000 });
  aberto.write('﻿{"session_id":');
  aberto.write('"s"}');
  assert.equal(await lido, '{"session_id":"s"}');
  const inicio = Date.now();
  assert.deepEqual(await readHookEvent({ stream: new PassThrough(), timeoutMs: 50 }), {});
  assert.ok(Date.now() - inicio < 2000);
  const fechado = new PassThrough();
  const texto = readHookInput({ stream: fechado });
  fechado.end('não é json');
  assert.equal(await texto, 'não é json', 'o texto bruto segue para quem o interpreta');
});

test('E2E: sessão sem usuário — limiar configurável, bloqueia UMA vez para preencher e deixa a retomada pronta', () => {
  // Quem orquestra sessões sem ninguém no teclado (CONTEXT_TOOLS_HANDOFF_AUTO=1) não pode receber
  // uma pergunta: o aviso pede para preencher e encerrar, o Stop bloqueia uma vez para isso, e o
  // handoff pronto vira um sinal (CONTEXT_TOOLS_HANDOFF_SIGNAL) ou, sem ele, o pendente da pasta.
  const raiz = repo({ comMapa: false, comMudanca: true });
  const transcritos = mkdtempSync(join(tmpdir(), 'ctx-transc-'));
  const sid = 'sessao-sem-usuario';
  const sinal = join(transcritos, 'sinal.json');
  const base = { CLAUDE_CODE_SESSION_ID: sid, CONTEXT_TOOLS_TRANSCRIPTS: transcritos, CONTEXT_TOOLS_HANDOFF_AUTO: '1', CONTEXT_TOOLS_HANDOFF_SIGNAL: sinal };
  const stop = (env = base, continuacao = false) => rodar('handoff.mjs', ['--stop-report', `--root=${raiz}`], raiz, env,
    JSON.stringify({ session_id: sid, stop_hook_active: continuacao }));
  const doc = join(raiz, '.claude', `handoff-${sid.slice(0, 8)}.md`);
  const uso = (n) => JSON.stringify({
    type: 'assistant', timestamp: new Date(17e11 + n * 60000).toISOString(),
    message: { usage: { cache_read_input_tokens: 260000, cache_creation_input_tokens: 100 } },
  });
  try {
    writeFileSync(join(transcritos, `${sid}.jsonl`), Array.from({ length: 40 }, (_, i) => uso(i)).join('\n') + '\n');

    // Limiar acima do contexto (300k > 260k): cala.
    assert.equal(stop({ ...base, CONTEXT_TOOLS_HANDOFF_THRESHOLD: '300000' }).stdout.trim(), '', 'abaixo do limiar escolhido tem de calar');
    // Fora da faixa vale o padrão (200k): avisa.
    const f1 = stop({ ...base, CONTEXT_TOOLS_HANDOFF_THRESHOLD: '10' });
    assert.equal(f1.status, 0, f1.stderr);
    const bloqueio = JSON.parse(f1.stdout);
    assert.equal(bloqueio.decision, 'block', 'sem bloquear, o turno acaba e ninguém lê o pedido');
    assert.match(bloqueio.reason, /Unattended session/);
    assert.doesNotMatch(bloqueio.reason, /AskUserQuestion/, 'sem usuário não há a quem perguntar');
    assert.ok(existsSync(doc), 'o handoff tinha de ser gerado');

    // Continuação do Stop bloqueado, com o bloco preenchido: não bloqueia de novo e sinaliza.
    writeFileSync(doc, readFileSync(doc, 'utf8').replace(/^(- \*\*.+?\*\*)\s*$/m, '$1 faltava o teste do parser'));
    const f2 = stop(base, true);
    assert.equal(f2.status, 0, f2.stderr);
    assert.doesNotMatch(f2.stdout, /"decision"/, 'bloqueia no máximo uma vez');
    const s = JSON.parse(readFileSync(sinal, 'utf8'));
    assert.equal(s.version, 1);
    assert.deepEqual(validarSinal(s), [], 'o sinal segue handoff-signal@1');
    assert.equal(s.trigger, 'auto');
    assert.equal(s.root, raiz);
    assert.equal(s.handoff, doc);
    assert.ok(Math.abs(Date.now() - s.at) < 60000);
    assert.equal(s.session, sid);
    assert.equal(s.filled, true);
    assert.ok(s.context >= 200000);
    assert.match(readFileSync(s.prompt, 'utf8'), /faltava o teste do parser/, 'o prompt de retomada leva o bloco preenchido');
    assert.doesNotMatch(readFileSync(sinal, 'utf8'), /faltava o teste/, 'o sinal leva caminhos e números, não o conteúdo');
    const estado = JSON.parse(readFileSync(join(raiz, '.claude', '.handoff-aviso.json'), 'utf8'));
    assert.equal(estado._pendente, undefined, 'com sinal, quem retoma é o orquestrador');
    assert.equal(stop(base, true).stdout.trim(), '', 'depois de pronto, silêncio');

    // Sem sinal: a retomada fica pendente para a próxima sessão desta pasta.
    const outra = 'sessao-sem-sinal';
    writeFileSync(join(transcritos, `${outra}.jsonl`), Array.from({ length: 40 }, (_, i) => uso(i)).join('\n') + '\n');
    const env2 = { ...base, CLAUDE_CODE_SESSION_ID: outra, CONTEXT_TOOLS_HANDOFF_SIGNAL: '' };
    assert.equal(JSON.parse(stop(env2).stdout).decision, 'block');
    const r = stop(env2, true);
    assert.equal(r.status, 0, r.stderr);
    assert.doesNotMatch(r.stdout, /"decision"/, 'em branco, bloqueia só uma vez e segue sem o preenchimento');
    assert.equal(JSON.parse(readFileSync(join(raiz, '.claude', '.handoff-aviso.json'), 'utf8'))._pendente.origem, outra);

    // No meio do turno, sem usuário: pede para preencher e encerrar, sem pergunta.
    const meio = 'sessao-meio-auto';
    writeFileSync(join(transcritos, `${meio}.jsonl`), Array.from({ length: 40 }, (_, i) => uso(i)).join('\n') + '\n');
    const t = rodar('handoff-meio-turno.mjs', [`--root=${raiz}`], raiz, { ...base, CLAUDE_CODE_SESSION_ID: meio });
    const ctx = JSON.parse(t.stdout).hookSpecificOutput.additionalContext;
    assert.match(ctx, /Unattended session/);
    assert.doesNotMatch(ctx, /AskUserQuestion/);
  } finally {
    rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    rmSync(transcritos, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('E2E: limiar da máquina em handoff.json — vale sem a variável, a variável vence, e o modo sem usuário nunca sai dele', () => {
  // Uma sessão aberta no terminal ou no app não tem o ambiente de quem orquestra: o limiar vem do
  // arquivo da pasta do usuário. Só o limiar: quem está no teclado continua recebendo a pergunta.
  const raiz = repo({ comMapa: false, comMudanca: true });
  const transcritos = mkdtempSync(join(tmpdir(), 'ctx-transc-'));
  const home = mkdtempSync(join(tmpdir(), 'ctx-home-'));
  const arquivo = join(home, 'handoff.json');
  const uso = (n) => JSON.stringify({
    type: 'assistant', timestamp: new Date(17e11 + n * 60000).toISOString(),
    message: { usage: { cache_read_input_tokens: 260000, cache_creation_input_tokens: 100 } },
  });
  let n = 0;
  const stop = (extra = {}) => {
    const sid = `sessao-arquivo-${n++}`;
    writeFileSync(join(transcritos, `${sid}.jsonl`), Array.from({ length: 40 }, (_, i) => uso(i)).join('\n') + '\n');
    return rodar('handoff.mjs', ['--stop-report', `--root=${raiz}`], raiz,
      { CLAUDE_CODE_SESSION_ID: sid, CONTEXT_TOOLS_TRANSCRIPTS: transcritos, CONTEXT_TOOLS_HOME: home, CONTEXT_TOOLS_HANDOFF_AUTO: '', CONTEXT_TOOLS_HANDOFF_THRESHOLD: '', ...extra });
  };
  try {
    writeFileSync(arquivo, JSON.stringify({ threshold: 300000, auto: true, outra: 'chave' }));
    assert.equal(stop().stdout.trim(), '', 'o limiar do arquivo (300k > 260k) tem de calar');
    assert.match(stop({ CONTEXT_TOOLS_HANDOFF_THRESHOLD: '250000' }).stdout, /Session at \d+k tokens/, 'a variável vence o arquivo');

    writeFileSync(arquivo, JSON.stringify({ threshold: 250000, auto: true }));
    const comArquivo = stop();
    assert.match(comArquivo.stdout, /Session at \d+k tokens/, `esperava o aviso, veio: ${comArquivo.stdout}`);
    assert.doesNotMatch(comArquivo.stdout, /Unattended session|"decision"/, 'o arquivo não liga o modo sem usuário');
    assert.equal(stop({ CONTEXT_TOOLS_HANDOFF_THRESHOLD: '300000' }).stdout.trim(), '', 'a variável vence também para cima');

    // Fora da faixa ou ilegível: vale o padrão (200k), e avisa.
    for (const ruim of [JSON.stringify({ threshold: 10 }), JSON.stringify({ threshold: 'x' }), '{ não é json']) {
      writeFileSync(arquivo, ruim);
      assert.match(stop().stdout, /Session at \d+k tokens/, `com ${ruim}, vale o padrão`);
    }
  } finally {
    rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    rmSync(transcritos, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('E2E: sessão sem usuário no Codex — mesmo bloqueio; sem poder gravar, a mensagem final vira a resposta', () => {
  // No Codex o aviso de contexto continua desligado para quem está no teclado, mas a sessão sem
  // usuário segue o limite de quem orquestra. Um agente em sandbox só de leitura não grava o
  // handoff: ele responde na mensagem final (`last_assistant_message`), que entra no bloco volátil.
  const raiz = repo({ comMapa: false, comMudanca: true });
  const dir = mkdtempSync(join(tmpdir(), 'ctx-codex-auto-'));
  const sid = '019a0000-1111-7222-8333-944445555666';
  const rollout = join(dir, 'rollout.jsonl');
  const sinal = join(dir, 'sinal.json');
  const env = {
    CONTEXT_TOOLS_HOST: 'codex', CONTEXT_TOOLS_SESSION_ID: sid, CONTEXT_TOOLS_TRANSCRIPT_PATH: rollout,
    CONTEXT_TOOLS_HANDOFF_AUTO: '1', CONTEXT_TOOLS_HANDOFF_THRESHOLD: '100000', CONTEXT_TOOLS_HANDOFF_SIGNAL: sinal,
  };
  const stop = (e, evento = {}) => rodar('handoff.mjs', ['--stop-report', `--root=${raiz}`], raiz, e,
    JSON.stringify({ hook_event_name: 'Stop', session_id: sid, cwd: raiz, ...evento }));
  const doc = join(raiz, '.codex', 'context-tools', `handoff-${sid.slice(0, 8)}.md`);
  try {
    writeFileSync(rollout, [
      JSON.stringify({ timestamp: '2026-08-06T00:00:00.000Z', type: 'session_meta' }),
      JSON.stringify({ timestamp: '2026-08-06T00:00:01.000Z', type: 'event_msg', payload: { type: 'token_count', info: {
        total_token_usage: { input_tokens: 150000, output_tokens: 900, total_tokens: 150900 },
        last_token_usage: { input_tokens: 150000, output_tokens: 900, total_tokens: 150900 },
        model_context_window: 258400,
      } } }),
    ].join('\n') + '\n');

    assert.equal(stop({ ...env, CONTEXT_TOOLS_HANDOFF_AUTO: '' }).stdout.trim(), '', 'com usuário, o Codex continua sem aviso de contexto');
    const f1 = stop(env);
    assert.equal(f1.status, 0, f1.stderr);
    const bloqueio = JSON.parse(f1.stdout);
    assert.equal(bloqueio.decision, 'block');
    assert.match(bloqueio.reason, /If you cannot edit that file, answer the four questions in your final message/);
    assert.ok(existsSync(doc), 'o handoff do Codex mora no estado do Codex');

    // Continuação: o arquivo segue em branco (sandbox), a resposta veio na mensagem final.
    const f2 = stop(env, { stop_hook_active: true, last_assistant_message: 'Parei no parser:\nfalta o caso vazio.' });
    assert.equal(f2.status, 0, f2.stderr);
    assert.doesNotMatch(f2.stdout, /"decision"/, 'bloqueia no máximo uma vez');
    const s = JSON.parse(readFileSync(sinal, 'utf8'));
    assert.equal(s.filled, true, 'a mensagem final conta como preenchimento');
    assert.equal(s.context, 150000);
    assert.match(readFileSync(doc, 'utf8'), /\*\* Parei no parser: falta o caso vazio\.$/m, 'numa linha só, na primeira pergunta');
    assert.match(readFileSync(s.prompt, 'utf8'), /Parei no parser: falta o caso vazio\./, 'e chega ao prompt de retomada');
  } finally {
    rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('ultimaResposta e comRespostaFinal: evento primeiro, depois o transcript; só a primeira pergunta em branco', async () => {
  const { ultimaResposta, comRespostaFinal } = await import('../scripts/handoff.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'ctx-ultima-'));
  try {
    const claude = join(dir, 'c.jsonl');
    writeFileSync(claude, [
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'antiga' }] } }),
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read' }, { type: 'text', text: 'final' }] } }),
      JSON.stringify({ type: 'user', message: { content: 'x' } }),
    ].join('\n'));
    const codex = join(dir, 'x.jsonl');
    writeFileSync(codex, JSON.stringify({ type: 'event_msg', payload: { type: 'agent_message', message: 'do codex' } }) + '\n');
    assert.equal(ultimaResposta({ last_assistant_message: ' do evento ' }, claude), 'do evento');
    assert.equal(ultimaResposta({}, claude), 'final');
    assert.equal(ultimaResposta({}, codex), 'do codex');
    assert.equal(ultimaResposta({}, null), '');
    const doc = ['# t', '## a', '- **x:** feito', '## b', '- **P1:**', '- **P2:** já', '- **P3:**'].join('\n');
    assert.equal(comRespostaFinal(doc, 'r1\nr2').split('\n')[4], '- **P1:** r1 r2');
    assert.equal(comRespostaFinal(doc, '   '), null);
    assert.equal(comRespostaFinal('# sem bloco', 'r'), null);
    assert.equal(comRespostaFinal(['## b', '- **P1:** a'].join('\n'), 'r'), null, 'nada em branco: não sobrescreve');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('handoff: o "já avisei" é gravado ANTES de montar, para o PostToolUse não empilhar processos', async () => {
  const raiz = repo({ comMudanca: true });
  try {
    const { avisoDaFase1 } = await import('../scripts/handoff.mjs');
    const { caminhoDoHandoff } = await import('../scripts/lib/handoff-estado.mjs');
    const { makeT } = await import('../scripts/lib/i18n.mjs');
    const sid = 'ordem-0001';
    const destino = caminhoDoHandoff(raiz, sid);
    let handoffJaExistia = null;
    const salvar = () => { handoffJaExistia = existsSync(destino); };
    avisoDaFase1(raiz, sid, { contexto: 250000, msgs: 10, horas: 1, reescritas: 0 }, makeT('en'), salvar);
    assert.equal(handoffJaExistia, false, 'salvar precisa vir antes de montar o handoff');
    assert.ok(existsSync(destino), 'o handoff continua sendo gerado');
  } finally { rmSync(raiz, { recursive: true, force: true }); }
});

test('E2E: aviso de mapa só para a sessão que editou (diário de escrita no Claude)', () => {
  const raiz = repo();
  const tag = `${Date.now()}-${Math.random()}`;
  const [A, B, C, D] = ['a', 'b', 'c', 'd'].map((s) => `autor-${s}-${tag}`);
  const evento = (sid, extra = {}) => JSON.stringify({ session_id: sid, cwd: raiz, ...extra });
  const abrir = (sid) => {
    assert.equal(rodar('session-write-journal.mjs', ['--session-start'], raiz, {}, evento(sid, { source: 'startup' })).status, 0);
    return rodar('context-maps.mjs', ['--session-start'], raiz, { CLAUDE_CODE_SESSION_ID: sid }, evento(sid));
  };
  const parar = (sid) => rodar('context-maps.mjs', ['--stop-report'], raiz, { CLAUDE_CODE_SESSION_ID: sid }, evento(sid));
  try {
    abrir(A);
    abrir(B);
    // A edita src/a.js pelo Edit: o par Pre/PostToolUse grava a autoria de A.
    const tool = { tool_name: 'Edit', tool_use_id: `t-${tag}`, tool_input: { file_path: join(raiz, 'src', 'a.js') } };
    assert.equal(rodar('session-write-journal.mjs', ['--pre-tool-use'], raiz, {}, evento(A, tool)).stdout, '');
    appendFileSync(join(raiz, 'src', 'a.js'), 'export function beta() {}\n');
    assert.equal(rodar('session-write-journal.mjs', ['--post-tool-use'], raiz, {}, evento(A, { ...tool, tool_response: { success: true } })).stdout, '');

    const stopB = parar(B);
    assert.equal(stopB.status, 0);
    assert.equal(stopB.stdout.trim(), '', `B não editou nada e não pode receber aviso: ${stopB.stdout}`);
    const stopA = parar(A);
    assert.match(JSON.parse(stopA.stdout).hookSpecificOutput.additionalContext, /minha-area[\s\S]*a\.js/, 'A editou: o Stop de A avisa');

    // C abre depois da edição de A: só a linha informativa, sem pedido de revisão.
    const ctxC = JSON.parse(abrir(C).stdout).hookSpecificOutput.additionalContext;
    assert.match(ctxC, /1 map\(s\) out of date from changes in the repo \(\[[^\]]+\] minha-area\)/);
    assert.doesNotMatch(ctxC, /review the map|bump verified_at|source_digest/);
    // Com CONTEXT_TOOLS_MAP_NOTICE=quiet o início não injeta nada.
    const quieto = rodar('context-maps.mjs', ['--session-start'], raiz, { CLAUDE_CODE_SESSION_ID: C, CONTEXT_TOOLS_MAP_NOTICE: 'quiet' }, evento(C));
    assert.equal(quieto.status, 0);
    assert.equal(quieto.stdout.trim(), '');

    // D muda o arquivo por fora (sed, script): sem autoria, ninguém recebe aviso no Stop...
    abrir(D);
    appendFileSync(join(raiz, 'src', 'a.js'), 'export function gama() {}\n');
    assert.equal(parar(D).stdout.trim(), '', 'mudança sem autoria não vira aviso');
    // ...mas a pendência segue no health.
    assert.match(rodar('health.mjs', [], raiz).stdout, /minha-area/);
  } finally { rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});
