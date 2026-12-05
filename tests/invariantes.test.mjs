// Invariantes que atravessam arquivos: coisas que só quebram quando DOIS arquivos discordam,
// e por isso nenhum teste de unidade pega. Cada teste aqui existe porque a divergência
// correspondente já aconteceu, ou porque nada no repositório a impediria de acontecer.

import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { LANGS } from '../scripts/lib/i18n.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const readJson = (...parts) => JSON.parse(readFileSync(join(ROOT, ...parts), 'utf8'));

// A versão vive em QUATRO arquivos. Já divergiu de verdade em 2026-08-04 (plugin.json 1.2.0 x
// package.json 1.1.0), e o teste que nasceu daquele bug cobre só um dos quatro pares.
// Divergência aqui não derruba nada na hora: faz o usuário reportar bug de uma versão que não é
// a que está rodando, e faz o marketplace servir uma tag que não corresponde à fonte.
test('a versão é a mesma nos quatro arquivos que a declaram', () => {
  const pkg = readJson('package.json');
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/, 'package.json precisa de uma versão semântica');

  assert.equal(
    readJson('.claude-plugin', 'plugin.json').version, pkg.version,
    '.claude-plugin/plugin.json divergiu do package.json',
  );
  assert.equal(
    readJson('.codex-plugin', 'plugin.json').version, pkg.version,
    '.codex-plugin/plugin.json divergiu do package.json',
  );

  const entry = readJson('.agents', 'plugins', 'marketplace.json')
    .plugins.find((plugin) => plugin.name === 'context-tools');
  assert.ok(entry, 'o catálogo precisa expor context-tools');
  assert.equal(
    entry.source.ref, `v${pkg.version}`,
    '.agents/plugins/marketplace.json aponta para uma tag que não é a versão da fonte',
  );
});

// O fallback do `makeT` esconde chave faltando: cai no catálogo `en` e a mensagem sai no idioma
// errado, sem erro nenhum. Sem este teste, adicionar chave só em `en` passa verde e vira
// mensagem em inglês no meio de uma sessão em português.
test('todos os catálogos de idioma têm exatamente as mesmas chaves', () => {
  const fonte = readFileSync(join(ROOT, 'scripts', 'lib', 'i18n.mjs'), 'utf8');
  const chavesPorIdioma = new Map();

  for (const lang of LANGS) {
    const inicio = fonte.indexOf(`\n  ${lang}: {`);
    assert.notEqual(inicio, -1, `catálogo ${lang} não foi encontrado no formato esperado`);
    const seguintes = LANGS
      .map((outro) => fonte.indexOf(`\n  ${outro}: {`))
      .filter((posicao) => posicao > inicio);
    const fim = seguintes.length ? Math.min(...seguintes) : fonte.length;
    const chaves = [...fonte.slice(inicio, fim).matchAll(/^\s+'([\w.]+)':/gm)].map((m) => m[1]);
    assert.ok(chaves.length > 0, `catálogo ${lang} ficou vazio — o parser deste teste envelheceu`);
    chavesPorIdioma.set(lang, chaves);
  }

  for (const [lang, chaves] of chavesPorIdioma) {
    const duplicadas = chaves.filter((chave, i) => chaves.indexOf(chave) !== i);
    assert.deepEqual(duplicadas, [], `catálogo ${lang} tem chave duplicada (a última vence, em silêncio)`);
  }

  const [base, ...outros] = [...chavesPorIdioma.keys()];
  for (const lang of outros) {
    const faltando = chavesPorIdioma.get(base).filter((k) => !chavesPorIdioma.get(lang).includes(k));
    const sobrando = chavesPorIdioma.get(lang).filter((k) => !chavesPorIdioma.get(base).includes(k));
    assert.deepEqual(faltando, [], `chaves ausentes em ${lang}`);
    assert.deepEqual(sobrando, [], `chaves em ${lang} que não existem em ${base}`);
  }
});

// Os três manifestos de hooks descrevem o MESMO conjunto de ferramentas em três grafias de
// caminho. Já dessincronizaram uma vez (e94f455, "align Codex plugin and standalone hooks").
test('nenhum arquivo de teste mora em hooks/, que o host copia inteiro para o plugin', () => {
  const tests = readdirSync(join(ROOT, 'hooks'), { recursive: true }).map(String).filter((file) => /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(file));
  assert.deepEqual(tests, [], 'mova para tests/');
});

test('os três manifestos de hooks cobrem o mesmo conjunto de scripts', () => {
  const scriptsDe = (manifesto) => {
    const hooks = readJson(...manifesto).hooks;
    const mapa = {};
    for (const [evento, grupos] of Object.entries(hooks)) {
      mapa[evento] = [...new Set(grupos
        .flatMap((grupo) => grupo.hooks.map((hook) => hook.command))
        // codex-hook.mjs é o invólucro, não a ferramenta: o script real é o argumento seguinte.
        .map((comando) => (comando.match(/([\w-]+\.mjs)(?!.*[\w-]+\.mjs)/) || [])[1])
        .filter(Boolean))].sort();
    }
    return mapa;
  };

  const claude = scriptsDe(['hooks', 'hooks.json']);
  const codexPlugin = scriptsDe(['hooks', 'codex-hooks.json']);
  const codexLocal = scriptsDe(['.codex', 'hooks.json']);

  assert.deepEqual(
    Object.keys(codexPlugin).sort(), Object.keys(codexLocal).sort(),
    'plugin Codex e instalação standalone precisam cobrir os mesmos eventos',
  );
  for (const evento of Object.keys(codexPlugin)) {
    assert.deepEqual(
      codexPlugin[evento], codexLocal[evento],
      `o evento ${evento} difere entre o plugin Codex e a instalação standalone`,
    );
  }

  // Claude e Codex NÃO têm o mesmo desenho de eventos, de propósito: o Codex registra autoria
  // (session-write-journal em Pre/PostToolUse), audita o prompt (UserPromptSubmit) e consolida a
  // revisão de mapas no context-docs do Stop. O que precisa valer é o contrário de uma lacuna:
  // toda ferramenta que o Claude roda em hook tem contrapartida no Codex. O hint de
  // CLAUDE.md/AGENTS.md é a exceção legítima — cada host escreve no arquivo do próprio agente.
  // `verify.mjs` também: ele lê a sequência edição → comando do transcript do Claude, e o
  // rollout do Codex não tem formato estável para isso. No Codex o `verify` segue disponível
  // como comando sob demanda; registrá-lo como hook só gastaria uma partida de Node por turno.
  // `handoff-lembrete.mjs` repete o aviso de handoff do Stop, que o Codex não emite, e
  // `handoff-meio-turno.mjs` antecipa esse mesmo aviso para o meio do turno.
  // `pair.mjs` tem contrapartida, mas DENTRO do codex-hook.mjs (prompt, edição e Stop que já
  // existiam): hook novo no Codex Desktop fica desligado em silêncio até o usuário aprovar.
  // `delegate.mjs` (a trava dos subagentes `ct-*`) pelo mesmo motivo: no Codex ela roda dentro dos
  // hooks de edição e de Bash do codex-hook.mjs. `work.mjs` (painel de worktrees) idem: no Codex vai
  // junto da saída do handoff.mjs no SessionStart e no Stop (`withWorkHook` no codex-hook.mjs).
  const ferramentas = (mapa) => new Set(Object.values(mapa).flat().filter((s) => !/md-hint\.mjs$|^verify\.mjs$|^handoff-(lembrete|meio-turno)\.mjs$|^pair\.mjs$|^delegate\.mjs$|^work\.mjs$/.test(s)));
  const noCodex = ferramentas(codexPlugin);
  const faltando = [...ferramentas(claude)].filter((script) => !noCodex.has(script));
  assert.deepEqual(faltando, [], 'ferramentas que o Claude roda em hook sem contrapartida no Codex');
});

// codex-hook.mjs recusa (exit 1) script fora da lista de permitidos. grep-context.mjs e
// verify.mjs entraram nos manifestos Codex sem entrar na lista: todo PostToolUse de Bash
// aparecia como "Falhou" no Codex e o contexto extra de grep nunca rodava.
test('todo script dos manifestos Codex passa pela lista de permitidos do codex-hook', () => {
  const fonte = readFileSync(join(ROOT, 'scripts', 'codex-hook.mjs'), 'utf8');
  const lista = fonte.match(/const permitidos = new Set\(\[([\s\S]*?)\]\)/)?.[1] || '';
  const permitidos = new Set([...lista.matchAll(/'([\w-]+\.mjs)'/g)].map((m) => m[1]));
  for (const manifesto of [['hooks', 'codex-hooks.json'], ['.codex', 'hooks.json']]) {
    const scripts = Object.values(readJson(...manifesto).hooks)
      .flatMap((grupos) => grupos.flatMap((grupo) => grupo.hooks.map((hook) => hook.command)))
      .map((comando) => comando.match(/codex-hook\.mjs"?\s+([\w-]+\.mjs)/)?.[1]);
    const recusados = [...new Set(scripts.filter((script) => !script || !permitidos.has(script)))];
    assert.deepEqual(recusados, [], `${manifesto.join('/')}: scripts que o codex-hook recusaria`);
  }
});

// A divergência de matcher é INTENCIONAL e invisível no JSON (que não aceita comentário):
// o Codex não expõe uma tool Grep, então o gatilho equivalente lá é Bash. Este teste é onde
// essa decisão fica escrita — se alguém "corrigir" um dos dois para igualar o outro, quebra aqui.
test('PreToolUse dispara em Grep no Claude e em Bash no Codex, de propósito', () => {
  // O matcher do Codex é uma alternância ("apply_patch|Edit|Write|Bash"): o grupo que roda o
  // pre-tool.mjs precisa incluir Bash e não Grep; o do Claude precisa ser exatamente Grep.
  const matcherDoPreTool = (...manifesto) => readJson(...manifesto).hooks.PreToolUse
    .find((grupo) => grupo.hooks.some((hook) => /pre-tool\.mjs/.test(hook.command)))?.matcher || '';
  assert.deepEqual(matcherDoPreTool('hooks', 'hooks.json').split('|'), ['Grep']);
  // No Claude, `grep`/`rg` e as leituras simples (`cat`, `sed -n`, `head`, `nl`, para o aviso de
  // releitura) digitados no Bash também passam pelo pre-tool — mas SÓ eles: cada
  // handler do grupo Bash precisa de `if`, senão o hook custaria uma partida de Node em todo
  // comando Bash da sessão.
  const bash = readJson('hooks', 'hooks.json').hooks.PreToolUse.find((grupo) => grupo.matcher === 'Bash');
  assert.ok(bash, 'o Claude precisa interceptar grep/rg digitados no Bash');
  // O diário de escrita entra no mesmo grupo, só para o Bash que chama tracked-edit.
  assert.deepEqual(bash.hooks.map((hook) => hook.if).sort(), ['Bash(*tracked-edit.mjs* --context-tools-edit=*)', 'Bash(cat *)', 'Bash(grep *)', 'Bash(head *)', 'Bash(nl *)', 'Bash(rg *)', 'Bash(sed -n *)']);
  assert.ok(bash.hooks.every((hook) => /(?:pre-tool|session-write-journal)\.mjs/.test(hook.command)));
  for (const manifesto of [['hooks', 'codex-hooks.json'], ['.codex', 'hooks.json']]) {
    const alternativas = matcherDoPreTool(...manifesto).split('|');
    assert.ok(alternativas.includes('Bash'), `${manifesto.join('/')}: pre-tool precisa disparar em Bash`);
    assert.ok(!alternativas.includes('Grep'), `${manifesto.join('/')}: o Codex não expõe uma tool Grep`);
  }
});

test('o filtro if do diário casa com o comando tracked-edit documentado, e só com ele', () => {
  // `*` do `if` casa qualquer sequência; o resto é literal. Uma aspa entre `.mjs` e o espaço já
  // bastou para o filtro nunca disparar.
  const casa = (glob, command) => new RegExp(`^${glob.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`, 's').test(command);
  const filtros = Object.values(readJson('hooks', 'hooks.json').hooks).flat().flatMap((grupo) => grupo.hooks)
    .filter((hook) => /session-write-journal\.mjs/.test(hook.command) && hook.if).map((hook) => hook.if.replace(/^Bash\((.*)\)$/s, '$1'));
  assert.equal(filtros.length, 3, 'Pre, Post e PostToolUseFailure');
  const documentados = ['reference.md', 'reference.pt-BR.md'].map((doc) => readFileSync(join(ROOT, 'docs', doc), 'utf8').match(/`(node "\$\{PLUGIN_ROOT\}\/scripts\/tracked-edit\.mjs" --context-tools-edit=[^`]+)`/)?.[1]);
  for (const command of [...documentados, 'node C:/x/scripts/tracked-edit.mjs --context-tools-edit=abc -- node e.js']) {
    assert.ok(command, 'comando documentado em docs/reference*.md');
    for (const filtro of filtros) assert.ok(casa(filtro, command), `${filtro} ≠ ${command}`);
  }
  for (const filtro of filtros) assert.ok(!casa(filtro, 'npm test') && !casa(filtro, 'grep tracked-edit.mjs src'));
});

test('o exemplo da GitHub Action nos READMEs aponta para a versão publicada', () => {
  // Um exemplo de `uses: fcoluiz/context-tools@vX` com tag velha ensina a usar a versão errada; com
  // tag futura, quebra o workflow de quem copia. Deriva do package.json, como os manifestos.
  const versao = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version;
  for (const readme of ['README.md', 'README.pt-BR.md']) {
    const usos = [...readFileSync(join(ROOT, readme), 'utf8').matchAll(/uses: fcoluiz\/context-tools@(v[\d.]+)/g)].map((m) => m[1]);
    assert.ok(usos.length, `${readme} sem exemplo da Action`);
    for (const tag of usos) assert.equal(tag, `v${versao}`, `${readme} usa ${tag}`);
  }
});
