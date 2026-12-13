// O que o benchmark de resultado mostrou e foi corrigido (docs/benchmarks/outcome-pilot-2026-10-09.pt-BR.md):
//   - o Grep devolve linhas soltas, sem o método que as contém → grep-context.mjs (PostToolUse);
//   - os agentes gastavam turnos descobrindo como rodar os testes → verify.mjs --session-start;
//   - num repositório novo, o SessionStart mandava ler um índice vazio;
//   - o pacote de evidências misturava testes e nomes parecidos no meio das definições;
//   - o harness não registrava o que o agente consultou.

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { localPath } from './paths.mjs';
import { linhasPorArquivo } from '../scripts/grep-context.mjs';
import { missingDependencies, sessionTestLine, testDetails } from '../scripts/verify.mjs';
import { documentationSessionContext } from '../scripts/lib/documentation.mjs';
import { buildContextPack } from '../scripts/context-pack.mjs';
import { parseStream, claudeArgs, anonimizar, runError, medidaValida, summarizeHookLog } from '../scripts/benchmark-outcome.mjs';
import { makeT } from '../scripts/lib/i18n.mjs';
import { formatEvidence } from '../scripts/lib/evidence.mjs';

const S = (nome) => localPath(`../scripts/${nome}`);
const t = makeT('en');

function projeto(arquivos) {
  const dir = mkdtempSync(join(tmpdir(), 'ct-achados-'));
  for (const [rel, conteudo] of Object.entries(arquivos)) {
    mkdirSync(join(dir, rel, '..'), { recursive: true });
    writeFileSync(join(dir, rel), conteudo);
  }
  return dir;
}

function hook(script, dir, evento, args = []) {
  const r = spawnSync(process.execPath, [S(script), ...args], {
    cwd: dir, input: typeof evento === 'string' ? evento : JSON.stringify(evento), encoding: 'utf8',
    env: { ...process.env, CLAUDE_PROJECT_DIR: dir, CONTEXT_TOOLS_HOOK_DEDUPE: '0', CONTEXT_TOOLS_LANG: 'en' },
  });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput.additionalContext : '';
}

const LEITOR = [
  'namespace Lib',
  '{',
  '    public class Leitor',
  '    {',
  '        private int? _max;',
  '',
  '        public Leitor()',
  '        {',
  '            _max = 64;',
  '        }',
  '',
  '        private void Empilhar(int valor)',
  '        {',
  '            if (_max != null && valor > _max)',
  '            {',
  '                throw new System.Exception("profundo");',
  '            }',
  '        }',
  '    }',
  '}',
  '',
].join('\n');

test('grep-context: cada linha do Grep ganha o símbolo que a contém, com o intervalo', () => {
  const dir = projeto({ 'src/Leitor.cs': LEITOR });
  try {
    // Grep num arquivo só: a saída não repete o caminho.
    const unico = hook('grep-context.mjs', dir, {
      tool_name: 'Grep', cwd: dir, tool_input: { pattern: '_max', path: 'src/Leitor.cs' },
      tool_response: { mode: 'content', content: '5:        private int? _max;\n9:            _max = 64;\n14:            if (_max != null && valor > _max)\n16:                throw' },
    });
    assert.match(unico, /src\/Leitor\.cs: /);
    assert.match(unico, /9 Leitor\.Leitor\(\) \(7-10\)/, 'o construtor, não o método seguinte');
    assert.match(unico, /14-16 Leitor\.Empilhar\(\) \(12-18\)/, 'linhas seguidas do mesmo símbolo viram um intervalo');
    assert.match(unico, /5 class Leitor \(3-19\)/, 'campo fica na classe');

    // rg pelo Bash, com caminho Windows (o `C:` não pode virar separador) e um arquivo sem parser.
    const abs = join(dir, 'src', 'Leitor.cs');
    const bash = hook('grep-context.mjs', dir, {
      tool_name: 'Bash', cwd: dir, tool_input: { command: 'rg -n _max src' },
      tool_response: { stdout: `${abs}:14:            if (_max\nREADME.txt:3: _max` },
    });
    assert.match(bash, /14 Leitor\.Empilhar\(\)/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('grep-context: sobrecargas com o mesmo nome não se fundem num intervalo só', () => {
  const dir = projeto({
    'src/Dist.cs': [
      'public class Dist', '{',
      '    public int Lev(string a, string b)', '    {', '        if (a == null) throw new System.Exception("nulo");', '        return 0;', '    }',
      '    public int Lev(string a, string b, int max)', '    {', '        if (a == null) throw new System.Exception("nulo");', '        return 0;', '    }',
      '}', '',
    ].join('\n'),
  });
  try {
    const saida = hook('grep-context.mjs', dir, {
      tool_name: 'Grep', cwd: dir, tool_input: { pattern: 'nulo', path: 'src/Dist.cs' },
      tool_response: { content: '5: x\n10: x' },
    });
    assert.match(saida, /5 Dist\.Lev\(\) \(3-7\) `public int Lev\(string a, string b\)`; 10 Dist\.Lev\(\) \(8-12\) `public int Lev\(string a, string b, int max\)`/,
      'cada sobrecarga com o próprio intervalo e a própria assinatura');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('grep-context: corte nunca é silencioso, e teste fica para o fim', () => {
  // Rodada 2 do benchmark: a lista parava em 8 arquivos sem avisar, e o agente tratou como completa
  // uma resposta sem os chamadores dos arquivos cortados.
  const arquivos = {};
  for (let i = 1; i <= 24; i++) arquivos[`src/M${String(i).padStart(2, '0')}.cs`] = `public class M${i}\n{\n    public void Chama()\n    {\n        Alvo();\n    }\n}\n`;
  arquivos['Lib.Tests/MTests.cs'] = 'public class MTests\n{\n    public void Testa()\n    {\n        Alvo();\n    }\n}\n';
  const dir = projeto(arquivos);
  try {
    // O teste aparece PRIMEIRO na saída do Grep; mesmo assim vai para o fim.
    const content = ['Lib.Tests/MTests.cs:5:        Alvo();', ...Object.keys(arquivos).filter((f) => f.startsWith('src/')).map((f) => `${f}:5:        Alvo();`)].join('\n');
    const saida = hook('grep-context.mjs', dir, { tool_name: 'Grep', cwd: dir, tool_input: { pattern: 'Alvo' }, tool_response: { mode: 'content', content } });
    assert.match(saida, /src\/M01\.cs: 5 M1\.Chama\(\) \(3-6\)/);
    assert.match(saida, /⚠️ 5 more file\(s\) with matches NOT annotated above \(limit reached\) — this list is not complete: .*Lib\.Tests\/MTests\.cs/,
      '25 arquivos, 20 anotados: os 5 restantes são nomeados, e o teste está entre eles');
    assert.ok(saida.length <= 2000, `orçamento: ${saida.length}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('grep-context: busca espalhada por mais de 30 arquivos (palavra comum) não ganha anotação', () => {
  const arquivos = {};
  for (let i = 1; i <= 31; i++) arquivos[`src/M${i}.cs`] = `public class M${i}\n{\n    public void Chama()\n    {\n        Alvo();\n    }\n}\n`;
  const dir = projeto(arquivos);
  try {
    const linhas = Object.keys(arquivos).map((f) => `${f}:5:        Alvo();`);
    const evento = (content) => ({ tool_name: 'Grep', cwd: dir, tool_input: { pattern: 'Alvo' }, tool_response: { mode: 'content', content } });
    assert.equal(hook('grep-context.mjs', dir, evento(linhas.join('\n'))), '', 'o Grep já está completo; o agente vai refinar');
    assert.match(hook('grep-context.mjs', dir, evento(linhas.slice(0, 30).join('\n'))), /src\/M1\.cs: 5 M1\.Chama\(\)/, 'até 30 arquivos segue anotando');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('grep-context: cala sem número de linha, fora do projeto, em outro comando e com entrada lixo', () => {
  const dir = projeto({ 'src/Leitor.cs': LEITOR });
  const fora = projeto({ 'Outro.cs': LEITOR });
  try {
    assert.equal(hook('grep-context.mjs', dir, { tool_name: 'Grep', cwd: dir, tool_input: { pattern: '_max' }, tool_response: { mode: 'files_with_matches', filenames: ['src/Leitor.cs'] } }), '');
    assert.equal(hook('grep-context.mjs', dir, { tool_name: 'Bash', cwd: dir, tool_input: { command: 'ls -la' }, tool_response: { stdout: 'src/Leitor.cs:14: x' } }), '');
    assert.equal(hook('grep-context.mjs', dir, { tool_name: 'Grep', cwd: dir, tool_input: { pattern: '_max' }, tool_response: { content: `${join(fora, 'Outro.cs')}:14: x` } }), '', 'arquivo de fora do projeto não é lido');
    assert.equal(hook('grep-context.mjs', dir, 'não é json'), '');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(fora, { recursive: true, force: true });
  }
  // Linhas de contexto (`-`) contam; o limite de arquivos vale.
  const pares = linhasPorArquivo('a.js:3-x\na.js:4:y\nb.js:1:z\n');
  assert.deepEqual([...pares.entries()], [['a.js', [3, 4]], ['b.js', [1]]]);
});

test('pre-tool: busca qualificada avisa das chamadas internas sem o prefixo', () => {
  // Rodada 3: o Haiku buscou `DateTimeUtils\.EnsureDateTime` e perdeu as chamadas feitas de dentro
  // da própria classe, que não usam o prefixo — 1/5 com e sem o plugin.
  const dir = projeto({
    'src/Datas.cs': [
      'public static class Datas', '{',
      '    public static int Garante(int v)', '    {', '        return v.ToString().Length;', '    }',
      '    public static int Le(int v)', '    {', '        // Garante(v) em comentário não conta', '        return Garante(v);', '    }',
      '    public static string Texto(int v)', '    {', '        return v.ToString();', '    }',
      '}', '',
    ].join('\n'),
    'src/Uso.cs': 'public class Uso\n{\n    public int A() { return Datas.Garante(1); }\n}\n',
  });
  try {
    const pre = (pattern) => hook('pre-tool.mjs', dir, { hook_event_name: 'PreToolUse', tool_name: 'Grep', tool_input: { pattern } });
    const aviso = pre('Datas\\.Garante');
    assert.match(aviso, /These 1 place\(s\) also call `Datas\.Garante` — from inside the file that defines it, without the prefix — and will NOT appear in this search; count them as callers too/,
      'diz que são chamadores também: sem isso, o Haiku via o aviso e mesmo assim os deixava de fora');
    assert.match(aviso, /src\/Datas\.cs:10 Datas\.Le\(\)/, 'a chamada interna, com o método que a contém');
    assert.doesNotMatch(aviso, /:9 /, 'comentário não é chamada');
    assert.equal(pre('Datas\\.Texto'), '', '`v.ToString()` é outro objeto; Texto não tem chamada interna');
    assert.equal(pre('self\\.Garante'), '', 'self/this não é nome de tipo');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('verify --session-start: o comando de teste e como rodar um arquivo só, ou silêncio', () => {
  const nodeTest = projeto({ 'package.json': JSON.stringify({ scripts: { test: 'node --test' } }) });
  const runner = projeto({
    'package.json': JSON.stringify({ scripts: { test: 'node tests/run.mjs' } }),
    'tests/a.test.mjs': "import test from 'node:test';\n",
  });
  const vitest = projeto({ 'package.json': JSON.stringify({ scripts: { test: 'vitest' } }) });
  const py = projeto({ 'pytest.ini': '[pytest]\n' });
  const nada = projeto({ 'LEIA.md': '# nada\n' });
  try {
    assert.equal(sessionTestLine(nodeTest, {}, t), '🧪 Tests in this project: `npm test` (runs `node --test`); one file: `node --test <file>`. Verify a change once; no scratch test files in the repo.');
    assert.deepEqual(testDetails(runner, 'npm test'), { script: 'node tests/run.mjs', single: 'node --test <file>' }, 'runner próprio com node:test');
    assert.equal(testDetails(vitest, 'npm test').single, 'npx vitest run <file>');
    assert.match(sessionTestLine(py, {}, t), /`pytest`; one file: `pytest <file>::<test>`/);
    assert.equal(sessionTestLine(nada, {}, t), '', 'sem comando detectável, nada de chute');
    assert.equal(sessionTestLine(nodeTest, { verify: { enabled: false } }, t), '', 'verify desligado cala também aqui');
    assert.match(hook('verify.mjs', nodeTest, {}, ['--session-start']), /npm test/);
  } finally {
    for (const d of [nodeTest, runner, vitest, py, nada]) rmSync(d, { recursive: true, force: true });
  }
});

test('SessionStart da documentação: índice sem documentos não manda ler antes de explorar', () => {
  const dir = projeto({ 'src/a.js': 'export const a = 1;\n' });
  try {
    const primeira = documentationSessionContext(dir, {});
    assert.match(primeira, /has no documents yet; nothing to read before exploring/);
    assert.doesNotMatch(primeira, /Read the index before broad exploration/);
    assert.match(primeira, /Created: ai-context\/00-index\.md/, 'o que foi escrito no projeto continua dito');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('SessionStart da documentação: sem documento, o hook não põe nada no contexto do agente', () => {
  // Rodada 7: a linha "não há documentos; criei a estrutura" custava contexto e um turno do agente
  // explorando a pasta nova. A estrutura continua sendo criada; o aviso vai só para o usuário.
  const dir = projeto({ 'src/a.js': 'export const a = 1;\n' });
  try {
    const r = spawnSync(process.execPath, [S('context-docs.mjs'), '--session-start'], {
      cwd: dir, input: '{}', encoding: 'utf8',
      env: { ...process.env, CLAUDE_PROJECT_DIR: dir, CONTEXT_TOOLS_HOOK_DEDUPE: '0', CONTEXT_TOOLS_LANG: 'en' },
    });
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.hookSpecificOutput.additionalContext, '');
    assert.match(out.hookSpecificOutput._contextToolsNotice, /ai-context/);
    assert.ok(existsSync(join(dir, 'ai-context', '00-index.md')), 'autoInit continua criando a estrutura');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('context-pack: produção antes de teste, exato antes de parcial', () => {
  const dir = projeto({
    'Lib.Tests/LeitorTests.cs': 'namespace T\n{\n    public class LeitorTests\n    {\n        public void MaxDepth()\n        {\n        }\n    }\n}\n',
    'Lib/Config.cs': 'namespace Lib\n{\n    public class Config\n    {\n        public const int DefaultMaxDepth = 64;\n    }\n}\n',
    'Lib/Leitor.cs': 'namespace Lib\n{\n    public class Leitor\n    {\n        public int? MaxDepth { get; set; }\n    }\n}\n',
  });
  try {
    const defs = buildContextPack(dir, 'MaxDepth', { budget: 800, history: false }).items
      .filter((i) => i.kind === 'definition').map((i) => `${i.confidence} ${i.file}`);
    assert.deepEqual(defs, ['exact Lib/Leitor.cs', 'partial Lib/Config.cs', 'exact Lib.Tests/LeitorTests.cs']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('benchmark: stream-json dá o resultado e a lista de ferramentas consultadas', () => {
  const linhas = [
    { type: 'system', subtype: 'init' },
    { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Grep', input: { pattern: 'MaxDepth', path: 'Src' } }] } },
    { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: 'Src/JsonReader.cs' } }, { type: 'text', text: 'x' }] } },
    { type: 'result', result: 'resposta', num_turns: 3, total_cost_usd: 0.1 },
  ].map((l) => JSON.stringify(l)).join('\n');
  const { json, tools } = parseStream(`${linhas}\nlixo\n`);
  assert.equal(json.result, 'resposta');
  assert.deepEqual(tools, ['Grep: MaxDepth', 'Read: Src/JsonReader.cs']);
  assert.deepEqual(parseStream('').tools, []);
  // results.json é publicável: cópia temporária e pasta do usuário somem em toda grafia.
  const dir = 'C:\\Users\\fulano\\AppData\\Local\\Temp\\ct-outcome-x-AbC';
  const home = 'C:\\Users\\fulano';
  assert.equal(
    anonimizar(`Read: ${dir}\\src\\a.cs | C:/Users/fulano/AppData/Local/Temp/ct-outcome-x-AbC/b.cs | /c/Users/fulano/tmp | "C:\\\\Users\\\\fulano\\\\x"`, dir, home),
    'Read: <copy>\\src\\a.cs | <copy>/b.cs | <home>/tmp | "<home>\\\\x"',
  );
  assert.equal(anonimizar('<home>\\.claude\\projects\\C--Users-fulano-AppData-Local-Temp-ct-outcome-x-AbC\\t.txt', dir, home),
    '<home>\\.claude\\projects\\<copy>\\t.txt', 'pasta de transcripts do Claude Code');
  assert.equal(anonimizar('Read: /d/fulano/AppData/Local/Temp/ct-outcome-x-AbC/scripts/s.mjs', dir, home),
    'Read: <copy>/scripts/s.mjs', 'grafia inventada pelo agente: o nome único da cópia basta');
  // Limite de uso: is_error com subtype "success", custo zero e o aviso como resposta. Não é medida.
  const limite = { is_error: true, subtype: 'success', api_error_status: 429, total_cost_usd: 0, usage: { input_tokens: 0, output_tokens: 0 }, result: "You've hit your session limit · resets 1:40pm" };
  assert.equal(runError(limite), 'no-model-call');
  assert.equal(runError({ ...limite, api_error_status: undefined }), 'no-model-call', 'pelo texto também');
  assert.equal(medidaValida({ tokens: { input: 0, output: 0 }, answer: "You've hit your session limit" }), false);
  assert.equal(medidaValida({ tokens: { input: 10, output: 5 }, answer: 'x', error: null }), true);
  const args = claudeArgs('with');
  assert.equal(args[args.indexOf('--output-format') + 1], 'stream-json');
  assert.ok(args.includes('--verbose'), 'stream-json no modo -p exige --verbose');
});

// Rodada 5: sem `node_modules`, os agentes gastavam turnos em `npm test`/`npm install` que não iam
// rodar — e o aviso do SessionStart dizia "npm test (runs `tap`)" como se fosse.
test('verify --session-start: avisa quando as dependências não estão instaladas, e só então', () => {
  const pkg = (extra = {}) => JSON.stringify({ scripts: { test: 'tap' }, devDependencies: { tap: '^16' }, ...extra });
  const semDeps = projeto({ '.git/HEAD': 'ref: x\n', 'package.json': pkg() });
  const instalado = projeto({ '.git/HEAD': 'ref: x\n', 'package.json': pkg(), 'node_modules/tap/package.json': '{}' });
  const workspace = projeto({ '.git/HEAD': 'ref: x\n', 'node_modules/.keep': '', 'pkgs/a/package.json': pkg() });
  const pnp = projeto({ '.git/HEAD': 'ref: x\n', 'package.json': pkg(), '.pnp.cjs': '', 'yarn.lock': '' });
  const nenhuma = projeto({ '.git/HEAD': 'ref: x\n', 'package.json': JSON.stringify({ scripts: { test: 'node --test' } }) });
  const pnpm = projeto({ '.git/HEAD': 'ref: x\n', 'package.json': pkg(), 'pnpm-lock.yaml': '' });
  try {
    assert.equal(missingDependencies(semDeps, 'npm test'), 'npm install');
    assert.match(sessionTestLine(semDeps, {}, t), /`npm test` \(runs `tap`\)\. Dependencies are NOT installed \(no `node_modules`\): it will fail until `npm install`/);
    assert.equal(missingDependencies(pnpm, 'pnpm test'), 'pnpm install');
    assert.equal(missingDependencies(instalado, 'npm test'), '');
    assert.equal(missingDependencies(join(workspace, 'pkgs', 'a'), 'npm test'), '', 'workspace com hoisting: node_modules acima');
    assert.equal(missingDependencies(pnp, 'yarn test'), '', 'Yarn PnP não tem node_modules');
    assert.equal(missingDependencies(nenhuma, 'npm test'), '', 'nada declarado, nada a instalar');
    assert.equal(missingDependencies(semDeps, 'pytest'), '', 'só JS, por enquanto');
    assert.doesNotMatch(sessionTestLine(instalado, {}, t), /NOT installed/);
  } finally {
    for (const d of [semDeps, instalado, workspace, pnp, nenhuma, pnpm]) rmSync(d, { recursive: true, force: true });
  }
});

// O stream-json do `claude -p` não mostra o que os hooks injetam; o harness lê este log.
test('CONTEXT_TOOLS_HOOK_LOG: cada saída de hook vira uma linha, e o harness resume por script', () => {
  const dir = projeto({ '.git/HEAD': 'ref: x\n', 'package.json': JSON.stringify({ scripts: { test: 'node --test' } }) });
  const log = `${dir}.hooks.jsonl`;
  try {
    const r = spawnSync(process.execPath, [S('verify.mjs'), '--session-start'], {
      cwd: dir, input: '{}', encoding: 'utf8',
      env: { ...process.env, CLAUDE_PROJECT_DIR: dir, CONTEXT_TOOLS_HOOK_DEDUPE: '0', CONTEXT_TOOLS_LANG: 'en', CONTEXT_TOOLS_HOOK_LOG: log },
    });
    assert.equal(r.status, 0, r.stderr);
    const [entry] = readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(entry.script, 'verify.mjs');
    assert.equal(entry.event, 'SessionStart');
    assert.equal(entry.emitted, true);
    assert.equal(entry.contextChars, JSON.parse(r.stdout).hookSpecificOutput.additionalContext.length);
    const resumo = summarizeHookLog(`${readFileSync(log, 'utf8')}${JSON.stringify({ event: 'PostToolUse', script: 'grep-context.mjs', emitted: false, contextChars: 50 })}\nlixo\n`);
    assert.equal(resumo.emitted, 1);
    assert.equal(resumo.deduped, 1, 'deduplicada não chega ao agente: não conta nos caracteres');
    assert.equal(resumo.contextChars, entry.contextChars);
    assert.deepEqual(Object.keys(resumo.byScript), ['verify.mjs · SessionStart']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(log, { force: true });
  }
});

// Rodada 5b (node-semver, busca por `compare`): o pacote antes do Grep batia o teto de 3.200
// caracteres com importações contadas como definição, duas dúzias de nomes parciais e linhas que o
// próprio Grep ia devolver.
test('context-pack antes do Grep: importação vira uma linha, parciais viram nomes, sem texto repetido', () => {
  const req = (n) => `const compare = require('./compare')\nmodule.exports = (a, b) => compare(a, b) === ${n}\n`;
  const dir = projeto({
    'functions/compare.js': "const SemVer = require('../classes/semver')\nconst compare = (a, b) => new SemVer(a).compare(b)\nmodule.exports = compare\n",
    'classes/semver.js': 'class SemVer {\n  compare (other) {\n    return this.compareMain(other)\n  }\n\n  compareMain (other) {\n    return 0\n  }\n}\nmodule.exports = SemVer\n',
    'functions/eq.js': req(0), 'functions/gt.js': req(1), 'functions/lt.js': req(-1),
    'test/compare.js': "const compareBuild = require('../functions/compare')\n",
  });
  try {
    const pack = buildContextPack(dir, 'compare', { budget: 800, history: false, beforeGrep: true });
    const linhas = pack.items.map(formatEvidence);
    assert.deepEqual(pack.items.filter((i) => i.kind === 'definition').map((i) => i.file).sort(), ['classes/semver.js', 'functions/compare.js']);
    assert.ok(linhas.includes('[import] (parsed) compare is imported, not defined, in 3 file(s): functions/eq.js, functions/gt.js, functions/lt.js'), linhas.join('\n'));
    assert.ok(linhas.includes('[similar-name] (partial) other names containing compare: compareMain'), 'parcial de teste fica de fora; o resto vira uma linha');
    assert.ok(!pack.items.some((i) => i.kind === 'textual-match' || i.kind === 'outline'), 'o Grep devolve isso logo em seguida');
    const cli = buildContextPack(dir, 'compare', { budget: 800, history: false });
    assert.ok(cli.items.some((i) => i.kind === 'textual-match'), 'fora do hook, o pacote continua completo');
    const soImport = projeto({ 'a.js': "const x = require('./x')\n", 'b.js': "const x = require('./x')\n" });
    try {
      assert.equal(buildContextPack(soImport, 'x', { budget: 800, beforeGrep: true }).items.filter((i) => i.kind === 'definition').length, 2, 'sem definição real, nada é enxugado');
    } finally { rmSync(soImport, { recursive: true, force: true }); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// Visto em uso real: buscar `PreToolUse` neste repositório devolvia seis testes `E2E: PreToolUse …`
// como "a DEFINIÇÃO", cada um com uma linha de "nome parecido" repetindo os outros cinco.
test('PreToolUse: nome de teste que só contém o termo não é definição; o hook cala e o Grep responde', () => {
  const testes = "import test from 'node:test';\ntest('E2E: CargaFiscal responde antes', () => {});\ntest('E2E: CargaFiscal cala em texto', () => {});\n";
  const soTestes = projeto({ '.git/HEAD': 'ref: x\n', 'tests/e2e.test.mjs': testes });
  const comDefinicao = projeto({ '.git/HEAD': 'ref: x\n', 'tests/e2e.test.mjs': testes, 'src/carga.js': 'export function CargaFiscal() {}\n' });
  const grep = { tool_name: 'Grep', tool_input: { pattern: 'CargaFiscal' } };
  try {
    assert.match(spawnSync(process.execPath, [S('symbols.mjs'), 'CargaFiscal'], { cwd: soTestes, encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: soTestes } }).stdout,
      /E2E: CargaFiscal responde antes/, 'na linha de comando, achar o teste continua valendo');
    assert.equal(hook('pre-tool.mjs', soTestes, grep), '', 'antes do Grep, só testes não são resposta');
    const ctx = hook('pre-tool.mjs', comDefinicao, grep);
    assert.match(ctx, /src\/carga\.js/);
    assert.doesNotMatch(ctx, /E2E:/);
  } finally {
    for (const d of [soTestes, comDefinicao]) rmSync(d, { recursive: true, force: true });
  }
});
