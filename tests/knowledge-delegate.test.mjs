// Modo host do Remote Claude: dicas desligadas (`CONTEXT_TOOLS_HOST_HINTS=0`) e conhecimento
// delegado (`CONTEXT_TOOLS_HOST_KNOWLEDGE=delegate`): o bloqueio único de Stop e `review.mjs plan`.
// Os hooks rodam como processo, como o Claude Code roda; o diário de escrita é gravado em processo.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, realpathSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { localPath } from './paths.mjs';
import { recordSessionWriteEvent } from '../scripts/lib/session-write-journal.mjs';
import { fingerprintSourcesInRoot } from '../scripts/lib/source-fingerprints.mjs';
import { reviewQueueDiagnostics } from '../scripts/lib/auto-review-state.mjs';
import { hookRedundante } from '../scripts/lib/host-gate.mjs';

const S = (nome) => localPath(`../scripts/${nome}`);
const HOST = 'remote-' + 'claude';
const DELEGATE = { CONTEXT_TOOLS_HOST_MODE: HOST, CONTEXT_TOOLS_HOST_KNOWLEDGE: 'delegate' };

// Limpa o que um host (ex.: o Remote Claude rodando estes testes) já pôs no ambiente.
const LIMPO = { CONTEXT_TOOLS_HOST: 'claude', CONTEXT_TOOLS_LANG: 'en', CONTEXT_TOOLS_STATE_DIR: '', CONTEXT_TOOLS_HOST_MODE: '',
  CONTEXT_TOOLS_HOST_KNOWLEDGE: '', CONTEXT_TOOLS_HOST_HINTS: '', CONTEXT_TOOLS_HOST_CONTINUATION: '', CONTEXT_TOOLS_MAP_NOTICE: '',
  CLAUDE_CODE_SESSION_ID: '', CLAUDE_SESSION_ID: '' };

function rodar(raiz, script, args, env = {}, input = '{}') {
  return spawnSync(process.execPath, [S(script), ...args], {
    env: { ...process.env, ...LIMPO, CLAUDE_PROJECT_DIR: raiz, CONTEXT_MAPS_ROOT: raiz, ...env },
    encoding: 'utf8', cwd: raiz, input,
  });
}

function projeto({ git = true } = {}, fn) {
  const raiz = mkdtempSync(join(tmpdir(), 'ctx-delegate-'));
  const antes = Object.fromEntries(['CONTEXT_TOOLS_HOST', 'CONTEXT_TOOLS_STATE_DIR'].map((k) => [k, process.env[k]]));
  process.env.CONTEXT_TOOLS_HOST = 'claude'; delete process.env.CONTEXT_TOOLS_STATE_DIR;
  try {
    mkdirSync(join(raiz, 'src'));
    writeFileSync(join(raiz, 'src', 'a.js'), 'export function alfa() { return 1; }\n');
    writeFileSync(join(raiz, 'src', 'b.js'), 'export function beta() { return 2; }\n');
    const g = (...a) => spawnSync('git', ['-C', raiz, ...a], { encoding: 'utf8' });
    if (git) { g('init', '-q'); g('config', 'user.email', 't@t'); g('config', 'user.name', 't'); }
    return fn({ raiz, g });
  } finally {
    for (const [k, v] of Object.entries(antes)) v === undefined ? delete process.env[k] : process.env[k] = v;
    rmSync(raiz, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

function mapa(raiz, nome, fontes) {
  const fp = fingerprintSourcesInRoot(raiz, fontes);
  mkdirSync(join(raiz, '.claude', 'context'), { recursive: true });
  writeFileSync(join(raiz, '.claude', 'context', `${nome}.md`), `---\narea: ${nome}\ncovers:\n${fontes.map((f) => `  - "${f}"\n`).join('')}verified_at: 2020-01-01\nsource_fingerprints: ${JSON.stringify(fp.sources)}\nsource_digest: ${fp.digest}\n---\n# ${nome}\n`);
}

let seq = 0;
function editar(raiz, sessao, arquivo, texto) {
  const evento = { session_id: sessao, tool_use_id: `e${++seq}`, tool_name: 'Write', tool_input: { file_path: join(raiz, arquivo) }, tool_response: { success: true } };
  assert.equal(recordSessionWriteEvent(raiz, evento, '--pre-tool-use').status, 'captured');
  writeFileSync(join(raiz, arquivo), texto);
  assert.equal(recordSessionWriteEvent(raiz, evento, '--post-tool-use').status, 'recorded');
}

const stop = (raiz, sessao, env = DELEGATE, extra = {}) => rodar(raiz, 'context-docs.mjs', ['--stop-report'], env, JSON.stringify({ session_id: sessao, hook_event_name: 'Stop', ...extra }));
const plan = (raiz, ...args) => rodar(raiz, 'review.mjs', [`--root=${raiz}`, '--host=claude', 'plan', ...args]);
const bloqueio = (r) => { assert.equal(r.status, 0, r.stderr); return r.stdout ? JSON.parse(r.stdout) : null; };

test('host-gate: dicas e avisos de conhecimento só calam no modo host, com o valor exato', () => {
  const cmd = (script, ...args) => ['node', `C:\\x\\context-tools\\scripts\\${script}`, ...args];
  const dicas = { CONTEXT_TOOLS_HOST_MODE: HOST, CONTEXT_TOOLS_HOST_HINTS: '0' };
  assert.equal(hookRedundante(dicas, cmd('pre-tool.mjs')), true);
  assert.equal(hookRedundante(dicas, cmd('grep-context.mjs')), true);
  assert.equal(hookRedundante({ ...dicas, CONTEXT_TOOLS_HOST_HINTS: '1' }, cmd('pre-tool.mjs')), false);
  assert.equal(hookRedundante({ CONTEXT_TOOLS_HOST_HINTS: '0' }, cmd('grep-context.mjs')), false, 'fora do host nada muda');
  assert.equal(hookRedundante(DELEGATE, cmd('context-maps.mjs', '--stop-report')), true);
  assert.equal(hookRedundante(DELEGATE, cmd('coupling.mjs', '--changed', '--hook')), true);
  assert.equal(hookRedundante(DELEGATE, cmd('context-maps.mjs', '--session-start')), false, 'o início de sessão fica');
  assert.equal(hookRedundante(DELEGATE, cmd('coupling.mjs', '--changed')), false, 'o CLI fica');
  assert.equal(hookRedundante(DELEGATE, cmd('context-docs.mjs', '--stop-report')), false, 'troca o aviso pelo bloqueio, não sai');
  assert.equal(hookRedundante(DELEGATE, cmd('pre-tool.mjs')), false, 'conhecimento delegado não desliga as dicas');
  assert.equal(hookRedundante({ CONTEXT_TOOLS_HOST_KNOWLEDGE: 'delegate' }, cmd('context-maps.mjs', '--stop-report')), false);
});

test('E2E: CONTEXT_TOOLS_HOST_HINTS=0 cala pre-tool e grep-context; sem a variável eles falam', () => projeto({}, ({ raiz }) => {
  const pre = JSON.stringify({ session_id: 's', tool_use_id: 'g1', tool_name: 'Grep', tool_input: { pattern: 'alfa' }, cwd: raiz });
  const pos = JSON.stringify({ session_id: 's', tool_use_id: 'g2', tool_name: 'Grep', tool_input: { pattern: 'alfa', output_mode: 'content' },
    tool_response: { mode: 'content', content: 'src/a.js:1:export function alfa() { return 1; }', numLines: 1 } });
  const desligado = { CONTEXT_TOOLS_HOST_MODE: HOST, CONTEXT_TOOLS_HOST_HINTS: '0' };
  for (const [script, input] of [['pre-tool.mjs', pre], ['grep-context.mjs', pos]]) {
    const calado = rodar(raiz, script, [], desligado, input);
    assert.equal(calado.status, 0, calado.stderr);
    assert.equal(calado.stdout, '', `${script} sai calado`);
    const normal = rodar(raiz, script, [], {}, input);
    assert.match(normal.stdout, /alfa/, `${script} fala fora do host (${normal.stderr})`);
  }
}));

test('E2E delegado com git: bloqueia uma vez no commit de fonte coberta; plan lista; ack fecha; continuação não reabre', () => projeto({}, ({ raiz, g }) => {
  mapa(raiz, 'area', ['src/a.js']);
  g('add', '-A'); g('commit', '-qm', 'base');
  recordSessionWriteEvent(raiz, { session_id: 'sess-git' }, '--session-start');
  editar(raiz, 'sess-git', 'src/a.js', 'export function alfa() { return 3; }\n');
  assert.equal(bloqueio(stop(raiz, 'sess-git')), null, 'escreveu e não commitou: silêncio');
  g('commit', '-qam', 'muda a');
  const b = bloqueio(stop(raiz, 'sess-git'));
  assert.equal(b?.decision, 'block');
  assert.match(b.reason, /ct-map-keeper/);
  assert.match(b.reason, /model: "sonnet"/);
  assert.match(b.reason, /plan --session=sess-git/);
  assert.match(b.reason, /commit the docs/);
  assert.ok(b.reason.length < 600, 'instrução curta');
  assert.equal(bloqueio(stop(raiz, 'sess-git')), null, 'sem commit novo, não repete');

  const p = plan(raiz, '--session=sess-git', '--json');
  assert.equal(p.status, 0, p.stderr);
  const lista = JSON.parse(p.stdout);
  assert.equal(lista.total, 1);
  assert.equal(lista.items[0].document, '.claude/context/area.md');
  assert.deepEqual(lista.items[0].sources, ['src/a.js']);
  assert.equal(lista.items[0].status, 'claimed');
  const texto = plan(raiz, '--session=sess-git').stdout;
  assert.match(texto, /ack --id=ID --revision=REVISION --reviewed/);

  const it = lista.items[0];
  const ack = rodar(raiz, 'review.mjs', [`--root=${raiz}`, '--host=claude', 'ack', `--id=${it.id}`, `--revision=${it.revision}`, '--reviewed']);
  assert.equal(ack.status, 0, ack.stderr);
  assert.equal(bloqueio(stop(raiz, 'sess-git', DELEGATE, { stop_hook_active: true })), null, 'a continuação nunca bloqueia');
  g('commit', '-qam', 'doc junto');
  assert.equal(bloqueio(stop(raiz, 'sess-git')), null, 'o commit da doc não reabre');
  assert.deepEqual(reviewQueueDiagnostics(raiz).counts, { complete: 1 });
}));

test('E2E delegado com git: o que não teve ack vira defer na continuação e não insiste', () => projeto({}, ({ raiz, g }) => {
  mapa(raiz, 'area', ['src/a.js']);
  g('add', '-A'); g('commit', '-qm', 'base');
  recordSessionWriteEvent(raiz, { session_id: 'sess-defer' }, '--session-start');
  editar(raiz, 'sess-defer', 'src/a.js', 'export function alfa() { return 4; }\n');
  g('commit', '-qam', 'muda a');
  assert.equal(bloqueio(stop(raiz, 'sess-defer'))?.decision, 'block');
  assert.equal(bloqueio(stop(raiz, 'sess-defer', DELEGATE, { stop_hook_active: true })), null);
  assert.equal(reviewQueueDiagnostics(raiz).counts.deferred, 1);
  // Sem o head guardado, o Stop volta a olhar a fonte commitada: o item adiado continua quieto.
  rmSync(join(raiz, '.claude', '.knowledge-delegate.json'));
  assert.equal(bloqueio(stop(raiz, 'sess-defer')), null, 'defer não insiste');
  assert.match(plan(raiz, '--session=sess-defer').stdout, /nothing to review/);
}));

test('E2E delegado: fonte sem doc ligada não emite nada', () => projeto({}, ({ raiz, g }) => {
  mapa(raiz, 'area', ['src/a.js']);
  g('add', '-A'); g('commit', '-qm', 'base');
  recordSessionWriteEvent(raiz, { session_id: 'sess-sem-doc' }, '--session-start');
  editar(raiz, 'sess-sem-doc', 'src/b.js', 'export function beta() { return 5; }\n');
  g('commit', '-qam', 'muda b');
  const r = stop(raiz, 'sess-sem-doc');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '');
  assert.equal(reviewQueueDiagnostics(raiz).pending, 0);
}));

test('E2E delegado sem git: bloqueia no turno que escreveu fonte coberta, no máximo a cada 30 min', () => projeto({ git: false }, ({ raiz }) => {
  mapa(raiz, 'area', ['src/a.js']);
  recordSessionWriteEvent(raiz, { session_id: 'sess-nogit' }, '--session-start');
  editar(raiz, 'sess-nogit', 'src/a.js', 'export function alfa() { return 6; }\n');
  const b = bloqueio(stop(raiz, 'sess-nogit'));
  assert.equal(b?.decision, 'block');
  assert.doesNotMatch(b.reason, /commit/, 'sem git não há commit a pedir');
  assert.equal(bloqueio(stop(raiz, 'sess-nogit', DELEGATE, { stop_hook_active: true })), null);
  editar(raiz, 'sess-nogit', 'src/a.js', 'export function alfa() { return 7; }\n');
  assert.equal(bloqueio(stop(raiz, 'sess-nogit')), null, 'fonte nova, mas dentro dos 30 min');
  const estado = join(raiz, '.claude', '.knowledge-delegate.json');
  const s = JSON.parse(readFileSync(estado, 'utf8'));
  for (const v of Object.values(s.sessions)) v.lastBlockAt -= 31 * 60000;
  writeFileSync(estado, JSON.stringify(s));
  assert.equal(bloqueio(stop(raiz, 'sess-nogit'))?.decision, 'block', 'passados 30 min, a revisão nova sai');
}));

test('E2E: sem as variáveis do host, o Stop do Claude segue como hoje (aviso, nunca bloqueio)', () => projeto({ git: false }, ({ raiz }) => {
  mapa(raiz, 'area', ['src/a.js']);
  recordSessionWriteEvent(raiz, { session_id: 'sess-fora' }, '--session-start');
  editar(raiz, 'sess-fora', 'src/a.js', 'export function alfa() { return 8; }\n');
  for (const env of [{}, { CONTEXT_TOOLS_HOST_KNOWLEDGE: 'delegate' }]) {
    const r = stop(raiz, 'sess-fora', env);
    assert.equal(r.status, 0, r.stderr);
    assert.doesNotMatch(r.stdout, /"decision"/);
  }
  assert.equal(reviewQueueDiagnostics(raiz).pending, 0, 'a fila só é usada no modo delegado');
}));

test('review.mjs plan: --all lista o projeto inteiro, --max corta, argumentos inválidos falham visivelmente', () => projeto({ git: false }, ({ raiz }) => {
  mapa(raiz, 'area-a', ['src/a.js']);
  mapa(raiz, 'area-b', ['src/b.js']);
  writeFileSync(join(raiz, 'src', 'a.js'), 'export function alfa() { return 9; }\n');
  writeFileSync(join(raiz, 'src', 'b.js'), 'export function beta() { return 9; }\n');
  const todos = JSON.parse(plan(raiz, '--all', '--json').stdout);
  assert.equal(todos.total, 2);
  assert.deepEqual(todos.items.map((i) => i.document).sort(), ['.claude/context/area-a.md', '.claude/context/area-b.md']);
  const um = plan(raiz, '--all', '--max=1');
  assert.equal(um.status, 0, um.stderr);
  assert.match(um.stdout, /1 of 2 item\(s\)/);
  assert.match(um.stdout, /1 more item\(s\) wait/);
  assert.equal(plan(raiz).status, 1, 'sem --session nem --all');
  assert.equal(plan(raiz, '--all', '--max=0').status, 1);
  const desconhecida = plan(raiz, '--session=nunca-abriu');
  assert.equal(desconhecida.status, 1);
  assert.match(desconhecida.stdout, /no usable record/);
}));

test('E2E delegado com git: no máximo 8 documentos por bloqueio; o resto vai na próxima entrega', () => projeto({}, ({ raiz, g }) => {
  const fontes = Array.from({ length: 9 }, (_, i) => `src/f${i}.js`);
  for (const f of fontes) writeFileSync(join(raiz, f), `export const v = 0;\n`);
  writeFileSync(join(raiz, 'src', 'extra.js'), 'export const extra = 0;\n');
  fontes.forEach((f, i) => mapa(raiz, `area-${i}`, [f]));
  g('add', '-A'); g('commit', '-qm', 'base');
  recordSessionWriteEvent(raiz, { session_id: 'sess-teto' }, '--session-start');
  for (const f of fontes) editar(raiz, 'sess-teto', f, 'export const v = 1;\n');
  g('commit', '-qam', 'muda tudo');
  assert.match(bloqueio(stop(raiz, 'sess-teto'))?.reason || '', /by 8 document\(s\)/);
  assert.equal(bloqueio(stop(raiz, 'sess-teto')), null, 'sem commit novo, o que sobrou espera');
  assert.equal(bloqueio(stop(raiz, 'sess-teto', DELEGATE, { stop_hook_active: true })), null);
  editar(raiz, 'sess-teto', 'src/extra.js', 'export const extra = 1;\n');
  g('commit', '-qam', 'próxima entrega');
  assert.match(bloqueio(stop(raiz, 'sess-teto'))?.reason || '', /by 1 document\(s\)/, 'só o que passou do teto; os adiados não voltam');
}));

test('E2E delegado com git: commit num worktree dentro do repo bloqueia com as docs e a fila DAQUELE worktree', () => projeto({}, ({ raiz, g }) => {
  mapa(raiz, 'area', ['src/a.js']);
  writeFileSync(join(raiz, '.gitignore'), '.worktrees/\n.claude/.*\n');
  g('add', '-A'); g('commit', '-qm', 'base');
  assert.equal(g('worktree', 'add', '-q', '-b', 'feat', join(raiz, '.worktrees', 'feat')).status, 0);
  const wt = join(raiz, '.worktrees', 'feat');
  const gw = (...a) => spawnSync('git', ['-C', wt, ...a], { encoding: 'utf8' });
  recordSessionWriteEvent(raiz, { session_id: 'sess-wt' }, '--session-start');
  // No Windows, a sessão pode usar outra caixa no caminho: o diário guarda como veio.
  const alvo = process.platform === 'win32' ? join(raiz, '.WORKTREES', 'Feat', 'src', 'a.js') : join(wt, 'src', 'a.js');
  const ev = { session_id: 'sess-wt', tool_use_id: `e${++seq}`, tool_name: 'Write', tool_input: { file_path: alvo }, tool_response: { success: true } };
  assert.equal(recordSessionWriteEvent(raiz, ev, '--pre-tool-use').status, 'captured');
  writeFileSync(alvo, 'export function alfa() { return 10; }\n');
  assert.equal(recordSessionWriteEvent(raiz, ev, '--post-tool-use').status, 'recorded');
  assert.equal(bloqueio(stop(raiz, 'sess-wt')), null, 'escreveu e não commitou: silêncio');
  gw('commit', '-qam', 'muda a no worktree');
  const b = bloqueio(stop(raiz, 'sess-wt'));
  assert.equal(b?.decision, 'block', 'o commit no worktree não move o HEAD do principal, mas conta');
  const raizPlano = b.reason.match(/--root="([^"]+)"/)[1];
  const norm = (p) => (process.platform === 'win32' ? realpathSync.native(p).toLowerCase() : realpathSync.native(p));
  assert.equal(norm(raizPlano), norm(wt), 'o plano roda no worktree, para a doc ir no mesmo PR');
  assert.equal(bloqueio(stop(raiz, 'sess-wt')), null, 'sem commit novo, não repete');
  assert.equal(reviewQueueDiagnostics(raiz).pending, 0, 'a fila do principal fica intacta');

  const lista = JSON.parse(rodar(raiz, 'review.mjs', [`--root=${raizPlano}`, '--host=claude', 'plan', '--session=sess-wt', '--json']).stdout);
  assert.equal(lista.total, 1, 'o plano no worktree acha o diário da sessão no principal');
  assert.equal(lista.items[0].document, '.claude/context/area.md');
  assert.deepEqual(lista.items[0].sources, ['src/a.js']);
  assert.equal(lista.items[0].status, 'claimed');
  assert.equal(bloqueio(stop(raiz, 'sess-wt', DELEGATE, { stop_hook_active: true })), null);
  assert.equal(reviewQueueDiagnostics(raizPlano).counts.deferred, 1, 'a continuação fecha também a fila do worktree');
}));

test('E2E delegado com git: sessão rodando num worktree fora do repo bloqueia nele, como num checkout comum', () => projeto({}, ({ raiz, g }) => {
  mapa(raiz, 'area', ['src/a.js']);
  writeFileSync(join(raiz, '.gitignore'), '.claude/.*\n');
  g('add', '-A'); g('commit', '-qm', 'base');
  const wt = `${raiz}-fora`;
  assert.equal(g('worktree', 'add', '-q', '-b', 'fora', wt).status, 0);
  try {
    recordSessionWriteEvent(wt, { session_id: 'sess-fora-wt' }, '--session-start');
    editar(wt, 'sess-fora-wt', 'src/a.js', 'export function alfa() { return 11; }\n');
    spawnSync('git', ['-C', wt, 'commit', '-qam', 'muda a'], { encoding: 'utf8' });
    const b = bloqueio(stop(wt, 'sess-fora-wt'));
    assert.equal(b?.decision, 'block');
    assert.equal(JSON.parse(plan(wt, '--session=sess-fora-wt', '--json').stdout).total, 1);
    assert.equal(reviewQueueDiagnostics(raiz).pending, 0, 'o principal não é tocado');
  } finally { rmSync(wt, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
}));
