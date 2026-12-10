import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import {
  CODE_RE, HISTORY_CODE_RE, LANGUAGE_CAPABILITIES, capabilityForExtension,
  sanitizeModelText,
} from '../scripts/lib/roots.mjs';
import { evidenceEnvelope } from '../scripts/lib/evidence.mjs';
import { providerForExtension, discoverProviders } from '../scripts/providers.mjs';
import { buildContextPack } from '../scripts/context-pack.mjs';
import { fatosDaSessao, semSegredos } from '../scripts/lib/sessao.mjs';
import { recordMetric, readMetrics, clearMetrics } from '../scripts/lib/telemetry.mjs';

// SKILL.md e as referências que ele manda ler sob demanda: o que vale para a skill vale para todas.
function textoDaSkill() {
  const dir = new URL('../skills/context-tools/', import.meta.url);
  return ['SKILL.md', ...readdirSync(new URL('references/', dir)).map((r) => `references/${r}`)]
    .map((f) => readFileSync(new URL(f, dir), 'utf8')).join('\n');
}

function projeto() {
  const root = mkdtempSync(join(tmpdir(), 'ctx-new-'));
  mkdirSync(join(root, 'src'), { recursive: true });
  return root;
}

test('catálogo único distingue parser local de extensão histórica', () => {
  assert.ok(LANGUAGE_CAPABILITIES.length >= 7);
  assert.equal(capabilityForExtension('.go').id, 'go');
  assert.equal(CODE_RE.test('x.go'), true);
  assert.equal(CODE_RE.test('x.rb'), false);
  assert.equal(HISTORY_CODE_RE.test('x.rb'), true);
});

test('sanitização remove controles sem quebrar texto comum', () => {
  assert.equal(sanitizeModelText('A\u001b[31m\nB\tC'), 'A [31m B C');
  assert.equal(sanitizeModelText('abcdef', 3), 'abc...');
});

test('envelope de evidência preserva origem e limitações', () => {
  const e = evidenceEnvelope({ query: 'X\n', scope: ['repo\u0007'], items: [{ kind: 'definition' }], limitations: ['não é definição'] });
  assert.equal(e.query, 'X');
  assert.deepEqual(e.scope, ['repo']);
  assert.equal(e.items[0].kind, 'definition');
});

test('provedores semânticos são detectados sem instalação automática', () => {
  const p = providerForExtension('.go');
  assert.equal(p.id, 'gopls');
  const rows = discoverProviders('C:\\tmp', { semanticProviders: false });
  assert.ok(rows.every((x) => x.enabled === false && x.available === false));
});

test('skill do Codex aponta para caminhos executáveis, não para placeholder', () => {
  const skill = textoDaSkill();
  assert.doesNotMatch(skill, /node <scripts>\//);
  assert.match(skill, /node "\$\{PLUGIN_ROOT\}\/scripts\/ct\.mjs"/);
  assert.match(skill, /node "\$\{PLUGIN_ROOT\}\/scripts\/metrics\.mjs"/);
  assert.match(skill, /\.codex\/scripts\//);
});

test('context-pack entrega definição estruturada sob orçamento', () => {
  const root = projeto();
  try {
    writeFileSync(join(root, 'src', 'a.js'), 'export function alfa() { return 1; }\n');
    const pack = buildContextPack(root, 'alfa', { budget: 20 });
    assert.equal(pack.status, 'ok');
    assert.ok(pack.items.some((x) => x.kind === 'definition' && x.confidence === 'exact'));
    assert.ok(pack.items.every((x) => typeof x.kind === 'string'));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('fatos do transcript registram ferramentas, edição e falha sem interpretar intenção', () => {
  const root = projeto();
  const transcript = join(root, 'session.jsonl');
  try {
    writeFileSync(transcript, [
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Edit', input: { file_path: 'src/a.js' } }, { type: 'tool_use', name: 'Bash', input: { command: 'npm test' } }] } }),
      JSON.stringify({ type: 'tool_result', is_error: true, content: [{ text: 'failed' }] }),
    ].join('\n'));
    const facts = fatosDaSessao(transcript);
    assert.deepEqual(facts.ferramentas, ['Bash', 'Edit']);
    assert.deepEqual(facts.edicoes, ['src/a.js']);
    assert.equal(facts.comandos, 1);
    assert.deepEqual(facts.falhas, ['failed']);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('fatos do transcript pegam o erro do Claude Code e do Codex sem perder o fim da mensagem', () => {
  const root = projeto();
  const transcript = join(root, 'session.jsonl');
  try {
    const longo = `${'eco do comando '.repeat(30)}Error: cannot find module './x.mjs'`;
    writeFileSync(transcript, [
      JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', is_error: true, content: longo }] } }),
      JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content: 'ok' }] } }),
      JSON.stringify({ type: 'event_msg', payload: { type: 'item_completed', item: { type: 'CommandExecution', status: 'failed', exit_code: 2, aggregated_output: 'npm ERR! missing script: lint' } } }),
      JSON.stringify({ type: 'event_msg', payload: { type: 'item_completed', item: { type: 'CommandExecution', status: 'completed', exit_code: 0, aggregated_output: 'fine' } } }),
    ].join('\n'));
    const { falhas } = fatosDaSessao(transcript);
    assert.equal(falhas.length, 2);
    assert.match(falhas[0], /cannot find module '\.\/x\.mjs'$/, 'o fim do erro longo sobrevive ao corte');
    assert.ok(falhas[0].length <= 180);
    assert.equal(falhas[1], 'npm ERR! missing script: lint');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

const doAssistente = (content, extra = {}) => JSON.stringify({ type: 'assistant', ...extra, message: { content } });
const doUsuario = (content) => JSON.stringify({ type: 'user', message: { content } });

test('fatos do transcript listam comandos git/gh com a saída, sem subagente e sem segredo', () => {
  const root = projeto();
  const transcript = join(root, 'session.jsonl');
  try {
    writeFileSync(transcript, [
      doAssistente([{ type: 'tool_use', id: 'a', name: 'Bash', input: { command: 'npm test' } }]),
      doAssistente([{ type: 'tool_use', id: 'b', name: 'Bash', input: { command: 'cd x && git commit -m "feat: y"' } }]),
      doUsuario([{ type: 'tool_result', tool_use_id: 'b', content: '[feat/y 1a2b3c4] feat: y\n 2 files changed' }]),
      // Subagente: não é estado da sessão.
      doAssistente([{ type: 'tool_use', id: 's', name: 'Bash', input: { command: 'git reset --hard' } }], { isSidechain: true }),
      doAssistente([{ type: 'tool_use', id: 'c', name: 'Bash', input: { command: 'gh auth status -t' } }]),
      doUsuario([{ type: 'tool_result', tool_use_id: 'c', content: [{ type: 'text', text: `Token: ghp_${'x'.repeat(30)}` }] }]),
      // "digit" e "github" não são o comando git.
      doAssistente([{ type: 'tool_use', id: 'd', name: 'Bash', input: { command: 'ls github/digit' } }]),
      JSON.stringify({ type: 'event_msg', payload: { type: 'item_completed', item: { type: 'CommandExecution', status: 'completed', exit_code: 0,
        command: ['powershell.exe', '-Command', 'git push origin feat/y'], aggregated_output: 'To github.com:o/r.git\r\n * [new branch] feat/y -> feat/y' } } }),
    ].join('\n'));
    const { git, comandos } = fatosDaSessao(transcript);
    assert.equal(comandos, 4);
    assert.deepEqual(git.map((g) => g.comando), ['cd x && git commit -m "feat: y"', 'gh auth status -t', 'git push origin feat/y']);
    assert.equal(git[0].saida, '[feat/y 1a2b3c4] feat: y 2 files changed', 'saída numa linha só');
    assert.equal(git[1].saida, 'Token: ***', 'o token não vaza para o handoff');
    assert.match(git[2].saida, /\[new branch\] feat\/y/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('fatos do transcript guardam só os últimos 20 comandos git, cortados', () => {
  const root = projeto();
  const transcript = join(root, 'session.jsonl');
  try {
    const linhas = [];
    for (let i = 0; i < 25; i++) {
      linhas.push(doAssistente([{ type: 'tool_use', id: `g${i}`, name: 'Bash', input: { command: `git log -${i} ${'a'.repeat(500)}` } }]));
      linhas.push(doUsuario([{ type: 'tool_result', tool_use_id: `g${i}`, content: `saida ${i} ${'b'.repeat(1000)}` }]));
    }
    writeFileSync(transcript, linhas.join('\n'));
    const { git } = fatosDaSessao(transcript);
    assert.equal(git.length, 20);
    assert.match(git[0].comando, /^git log -5 /, 'mais antigo primeiro, os 5 primeiros saíram');
    assert.match(git[19].saida, /^saida 24 /, 'o resultado casa com o comando certo');
    assert.ok(git.every((g) => g.comando.length <= 243 && g.saida.length <= 403));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('fatos do transcript pegam a última lista do TodoWrite, ou as tarefas do TaskCreate/TaskUpdate', () => {
  const root = projeto();
  const transcript = join(root, 'session.jsonl');
  try {
    const todo = (itens) => doAssistente([{ type: 'tool_use', id: 'w', name: 'TodoWrite', input: { todos: itens } }]);
    writeFileSync(transcript, [
      todo([{ content: 'velha', status: 'pending' }]),
      todo([{ content: 'Escrever testes', status: 'completed' }, { content: 'Abrir PR', status: 'in_progress' }]),
    ].join('\n'));
    assert.deepEqual(fatosDaSessao(transcript).tarefas, [
      { texto: 'Escrever testes', status: 'completed' }, { texto: 'Abrir PR', status: 'in_progress' },
    ]);

    writeFileSync(transcript, [
      doAssistente([{ type: 'tool_use', id: 'c1', name: 'TaskCreate', input: { subject: 'Ler o código', description: 'x' } }]),
      doUsuario([{ type: 'tool_result', tool_use_id: 'c1', content: 'Task #1 created successfully: Ler o código' }]),
      doAssistente([{ type: 'tool_use', id: 'c2', name: 'TaskCreate', input: { subject: 'Mudar' } }]),
      doUsuario([{ type: 'tool_result', tool_use_id: 'c2', content: 'Task #2 created successfully: Mudar' }]),
      doAssistente([{ type: 'tool_use', id: 'c3', name: 'TaskCreate', input: { subject: 'Descartada' } }]),
      doUsuario([{ type: 'tool_result', tool_use_id: 'c3', content: 'Task #3 created successfully: Descartada' }]),
      doAssistente([{ type: 'tool_use', id: 'u1', name: 'TaskUpdate', input: { taskId: '1', status: 'completed' } }]),
      doAssistente([{ type: 'tool_use', id: 'u2', name: 'TaskUpdate', input: { taskId: '2', status: 'in_progress', subject: 'Mudar o parser' } }]),
      doAssistente([{ type: 'tool_use', id: 'u3', name: 'TaskUpdate', input: { taskId: '3', status: 'deleted' } }]),
    ].join('\n'));
    assert.deepEqual(fatosDaSessao(transcript).tarefas, [
      { texto: 'Ler o código', status: 'completed' }, { texto: 'Mudar o parser', status: 'in_progress' },
    ]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('fatos do transcript leem só a cauda e descartam a linha cortada no meio', () => {
  const root = projeto();
  const transcript = join(root, 'session.jsonl');
  try {
    const comando = (id) => doAssistente([{ type: 'tool_use', id, name: 'Bash', input: { command: `git status # ${id}` } }]);
    writeFileSync(transcript, [comando('inicio'), 'x'.repeat(5000), comando('fim')].join('\n') + '\n');
    const inteiro = fatosDaSessao(transcript);
    assert.equal(inteiro.parcial, false);
    assert.equal(inteiro.git.length, 2);
    // A cauda começa no meio da linha de "x": ela é descartada, e o comando do início fica de fora.
    const cauda = fatosDaSessao(transcript, { caudaBytes: 1000 });
    assert.equal(cauda.parcial, true);
    assert.deepEqual(cauda.git.map((g) => g.comando), ['git status # fim']);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('semSegredos troca tokens, senhas e credenciais de URL por ***', () => {
  const casos = [
    [`gh auth login --with-token ghp_${'a'.repeat(36)}`, /--with-token \*\*\*$/],
    ['curl -H "Authorization: Bearer abcdef1234567890xyz" https://u:p4ss@host/x', /Bearer \*\*\*" https:\/\/\*\*\*@host\/x$/],
    ['export GITHUB_TOKEN=abc123def', /^export GITHUB_TOKEN=\*\*\*$/],
    [`{"api_key": "sk-ant-${'z'.repeat(30)}"}`, /^\{"api_key": "\*\*\*"\}$/],
    ['mysql --password=hunter2 -u root', /^mysql --password=\*\*\* -u root$/],
    ['-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----', /^\*\*\*$/],
  ];
  for (const [entrada, esperado] of casos) assert.match(semSegredos(entrada), esperado, entrada);
  for (const comum of ['git push origin main', 'gh pr create --title "x"', 'git log --format=%H -5']) {
    assert.equal(semSegredos(comum), comum, 'comando sem segredo passa intacto');
  }
});

test('métricas locais são limitadas ao estado do projeto', () => {
  const root = projeto();
  const old = process.env.CONTEXT_TOOLS_STATE_DIR;
  process.env.CONTEXT_TOOLS_STATE_DIR = join(root, '.state');
  try {
    recordMetric(root, 'test', { value: 'ok\n' });
    const data = readMetrics(root);
    assert.equal(data.events.length, 1);
    assert.equal(data.events[0].value, 'ok');
  } finally {
    clearMetrics(root);
    if (old === undefined) delete process.env.CONTEXT_TOOLS_STATE_DIR;
    else process.env.CONTEXT_TOOLS_STATE_DIR = old;
    rmSync(root, { recursive: true, force: true });
  }
});

test('todo verbo do ct.mjs citado na skill existe e aponta para um script que existe', async () => {
  // A skill é a única documentação que o agente lê; um verbo citado ali e ausente do ct.mjs viraria
  // "verbo desconhecido" no meio de uma tarefa.
  const { VERBS } = await import('../scripts/ct.mjs');
  const skill = textoDaSkill();
  const citados = [...skill.matchAll(/ct\.mjs (?:"\s*)?([a-z]+)/g)].map((m) => m[1]).filter((v) => v !== 'help');
  assert.ok(citados.length >= 8, 'a skill deveria citar os verbos principais');
  for (const verbo of new Set(citados)) {
    assert.ok(VERBS[verbo], `verbo "${verbo}" citado na skill e ausente do ct.mjs`);
    assert.ok(existsSync(new URL(`../scripts/${VERBS[verbo].script}`, import.meta.url)), `script de "${verbo}" não existe`);
  }
  for (const [verbo, v] of Object.entries(VERBS)) {
    assert.ok(existsSync(new URL(`../scripts/${v.script}`, import.meta.url)), `ct.mjs ${verbo} aponta para ${v.script}, que não existe`);
  }
});
