#!/usr/bin/env node
// 🎯 Impacto antes de editar — "se eu mexer em X, o que mais está em jogo?"
//
// Junta, numa resposta só e com orçamento de saída, quatro sinais que já existem separados:
//   1. quem usa X           (refs: usos por nome, com o símbolo que contém cada um)
//   2. o que muda junto     (coupling: co-mudança medida no git, direcional)
//   3. que testes cobrem    (verify: mesmo nome ou import — pista, não prova de cobertura)
//   4. o que está escrito   (mapas de contexto e documentos ai-context que citam o arquivo, e se
//                            o conteúdo que eles revisaram ainda é o de hoje)
//
// Cada seção diz de onde veio e o que não sabe. Nada aqui decide o que fazer: é o briefing que
// alguém experiente no projeto daria antes da mudança, montado do código e do histórico.
//
// Uso:
//   impact.mjs <símbolo|arquivo> [--budget=2000] [--json] [--root=<dir>]
//   impact.mjs --front=<id>:<semente>,<semente> … [--json]   arquivos previstos por frente
//   impact.mjs --fronts=<arquivo.json|-> [--json]           idem, com [{ id, desc, seeds }]

import { existsSync, statSync, readFileSync } from 'node:fs';
import { resolve, relative, basename, extname } from 'node:path';
import {
  resolveRoot, loadConfig, isMain, findRepos, sanitizeModelText, safe,
} from './lib/roots.mjs';
import { buildIndex, QUALIFICADOR_RE } from './symbols.mjs';
import { findReferences, resumoDoArquivo } from './refs.mjs';
import { analyzeWithStatus, DEFAULTS as COUPLING_DEFAULTS } from './coupling.mjs';
import { verificationReport } from './verify.mjs';
import { isTestFile } from './lib/verification.mjs';
import { contextMapsExplainFile, contextMapCoverage } from './context-maps.mjs';
import { documentationReferencesForFile, buildDocumentationCatalog } from './lib/documentation.mjs';
import { fingerprintSourcesInRoot, sameSource } from './lib/source-fingerprints.mjs';
import { makeT, detectLang } from './lib/i18n.mjs';
import { recordMetric } from './lib/telemetry.mjs';

const DEFAULT_BUDGET = 2000;
const MAX_TARGET_FILES = 3;

const norm = (p) => String(p || '').replace(/\\/g, '/').replace(/^\.\//, '');
const dentroDe = (pai, filho) => {
  const rel = relative(pai, filho);
  return rel === '' || (!rel.startsWith('..') && !rel.includes(':'));
};

function arquivoDoProjeto(root, alvo) {
  const abs = resolve(root, alvo);
  if (!dentroDe(root, abs)) return null;
  return safe(() => statSync(abs).isFile(), false) ? abs : null;
}

/** Co-mudança dos arquivos-alvo, só no sentido "mexer NESTE leva o outro junto". */
function mudaJunto(root, cfg, arquivos) {
  const repos = findRepos(root, { requireGit: true, cfg });
  const out = [];
  let disponivel = repos.length > 0;
  const porRepo = new Map();
  for (const abs of arquivos) {
    const repo = repos.filter((r) => dentroDe(r.path, abs)).sort((a, b) => b.path.length - a.path.length)[0];
    if (!repo) continue;
    if (!porRepo.has(repo.path)) {
      const analise = analyzeWithStatus(repo.path, { ...COUPLING_DEFAULTS, ...(cfg.coupling || {}) });
      if (!analise.available) disponivel = false;
      porRepo.set(repo.path, analise);
    }
    const alvo = norm(relative(repo.path, abs));
    for (const l of porRepo.get(repo.path).links) {
      if (l.a !== alvo && l.b !== alvo) continue;
      const ehA = l.a === alvo;
      const leva = ehA ? l.ca : l.cb;
      if (leva < COUPLING_DEFAULTS.minConfidence) continue;
      out.push({ file: alvo, other: ehA ? l.b : l.a, confidence: Math.round(leva * 100) / 100, together: l.n });
    }
  }
  out.sort((a, b) => b.confidence - a.confidence || b.together - a.together);
  return { available: disponivel, links: out.slice(0, 8) };
}

/** Fingerprint gravado no documento para esta fonte, comparado ao conteúdo de hoje. */
function estadoDoDocumento(root, documento, abs) {
  const catalogo = buildDocumentationCatalog(root, loadConfig(root), { persist: false });
  const doc = catalogo.documents?.find((d) => d.path === documento.path);
  const gravados = doc?.metadata?.sourceFingerprints || {};
  const id = norm(relative(root, abs));
  const chave = Object.keys(gravados).find((k) => norm(k) === id || id.endsWith(`/${norm(k)}`));
  if (!chave) return 'unverified';
  const atual = fingerprintSourcesInRoot(root, [abs]);
  return sameSource(atual, id, gravados[chave]) ? 'fresh' : 'changed';
}

function conhecimento(root, cfg, arquivos) {
  const maps = [];
  const docs = [];
  for (const abs of arquivos) {
    const rel = norm(relative(root, abs));
    const explicado = safe(() => contextMapsExplainFile(root, rel), null);
    if (explicado?.resolved) {
      for (const m of explicado.maps) maps.push({ file: rel, area: m.area, path: m.path, status: m.status });
      const refs = safe(() => documentationReferencesForFile(root, cfg, explicado.repository, explicado.file), { documents: [] });
      for (const d of refs.documents || []) {
        docs.push({ file: rel, title: d.title, path: d.path, lastReviewed: d.lastReviewed, status: safe(() => estadoDoDocumento(root, d, abs), 'unverified') });
      }
    }
  }
  return { maps, docs };
}

export function buildImpact(root, query, opts = {}) {
  const started = Date.now();
  const cfg = opts.cfg || loadConfig(root);
  const index = buildIndex(root, cfg, {});
  const arquivo = arquivoDoProjeto(root, query);
  let target;
  let usageName;
  if (arquivo) {
    target = { kind: 'file', file: norm(relative(root, arquivo)), files: [arquivo], definitions: [] };
    // Uso de um ARQUIVO é uso do nome do módulo: `import … from './pedido'`, `uses UPedido`,
    // `new Pedido(` quando o arquivo leva o nome da classe — a convenção das linguagens lidas.
    usageName = basename(arquivo, extname(arquivo)).replace(/\.(?:test|spec)$/i, '');
  } else {
    const nome = String(query).replace(QUALIFICADOR_RE, '');
    const definitions = [];
    for (const [n, locs] of index.defs) {
      if (n.toLowerCase() !== nome.toLowerCase()) continue;
      for (const l of locs) if (!/^(key|test) /.test(l.kind)) definitions.push({ file: l.file, line: l.line, end: l.end, kind: l.kind });
    }
    const files = [...new Set(definitions.map((d) => d.file))].slice(0, MAX_TARGET_FILES).map((f) => resolve(root, f)).filter((f) => existsSync(f));
    target = { kind: 'symbol', name: nome, files, definitions };
    usageName = nome;
  }
  if (target.kind === 'symbol' && !target.definitions.length) {
    return { status: 'not-found', query: String(query), scanned: index.fileCount, ms: Date.now() - started };
  }
  const usage = /^[A-Za-z_$][\w$]*$/.test(usageName) ? findReferences(root, usageName, { cfg, index }) : { status: 'invalid' };
  const relFiles = target.files.map((f) => norm(relative(root, f)));
  const tests = safe(() => verificationReport(root, relFiles, cfg), []);
  const testsFromUsage = usage.status === 'ok'
    ? usage.references.filter((r) => isTestFile(r.file)).map((r) => r.file).slice(0, 6)
    : [];
  return {
    status: 'ok',
    query: String(query),
    target: { ...target, files: relFiles },
    usage,
    coupling: safe(() => mudaJunto(root, cfg, target.files), { available: false, links: [] }),
    tests,
    testsFromUsage,
    knowledge: safe(() => conhecimento(root, cfg, target.files), { maps: [], docs: [] }),
    ms: Date.now() - started,
  };
}

/** Seções em ordem de valor; a que estoura o orçamento é cortada com aviso, nunca em silêncio. */
export function formatImpact(r, t, budget = DEFAULT_BUDGET) {
  if (r.status === 'not-found') return [t('imp.notFound', { q: sanitizeModelText(r.query, 100), files: r.scanned })];
  const s = (v, n = 160) => sanitizeModelText(v, n);
  const blocos = [];
  const alvo = r.target.kind === 'file'
    ? t('imp.headerFile', { f: s(r.target.file), ms: r.ms })
    : t('imp.headerSymbol', { q: s(r.target.name, 80), n: r.target.definitions.length, ms: r.ms });
  const cabecalho = [alvo];
  for (const d of r.target.definitions.slice(0, 3)) cabecalho.push(`   ${s(d.file)}:${d.end > d.line ? `${d.line}-${d.end}` : d.line}  ${s(d.kind, 100)}`);
  blocos.push(cabecalho);

  const u = r.usage;
  if (u.status === 'ok' && u.total) {
    const linhas = [t('imp.usage', { n: u.total, files: u.files })];
    for (const ref of u.references.slice(0, 6)) linhas.push(`   ${s(ref.file)} (${ref.uses.length}) — ${resumoDoArquivo(ref, t, 2)}`);
    if (u.references.length > 6) linhas.push(t('imp.more', { n: u.references.length - 6, cmd: `refs.mjs ${u.name} --all` }));
    blocos.push(linhas);
  } else if (u.status === 'ok') {
    blocos.push([t('imp.usageNone')]);
  }

  if (r.coupling.links.length) {
    const linhas = [t('imp.coupling')];
    for (const l of r.coupling.links.slice(0, 5)) linhas.push(`   ${String(Math.round(l.confidence * 100)).padStart(3)}% (${l.together}x)  ${s(l.other)}`);
    blocos.push(linhas);
  } else {
    blocos.push([r.coupling.available ? t('imp.couplingNone') : t('imp.couplingUnavailable')]);
  }

  const relacionados = [...new Set(r.tests.flatMap((g) => g.files.flatMap((f) => f.related.map((x) => x.file))).concat(r.testsFromUsage))];
  const comando = r.tests.find((g) => g.command)?.command;
  if (relacionados.length || comando) {
    const linhas = [t('imp.tests', { n: relacionados.length })];
    if (relacionados.length) linhas.push(`   ${relacionados.slice(0, 5).map((f) => s(f, 100)).join(', ')}${relacionados.length > 5 ? ` +${relacionados.length - 5}` : ''}`);
    if (comando) linhas.push(t('imp.testCommand', { cmd: s(comando, 120) }));
    blocos.push(linhas);
  } else {
    blocos.push([t('imp.testsNone')]);
  }

  const { maps, docs } = r.knowledge;
  if (maps.length || docs.length) {
    const linhas = [t('imp.knowledge')];
    for (const m of maps.slice(0, 4)) linhas.push(`   ${m.status === 'fresh' ? '✅' : '⚠️'} ${s(m.path)} — ${t(`imp.state.${m.status === 'fresh' ? 'fresh' : 'stale'}`)}`);
    for (const d of docs.slice(0, 4)) linhas.push(`   ${d.status === 'fresh' ? '✅' : d.status === 'changed' ? '⚠️' : '•'} ${s(d.path)} — ${t(`imp.state.${d.status}`)}`);
    blocos.push(linhas);
  } else {
    blocos.push([t('imp.knowledgeNone')]);
  }
  blocos.push([r.target.kind === 'symbol' ? t('imp.why', { q: s(r.target.name, 80) }) : t('imp.whyFile', { f: s(r.target.file) })]);

  const out = [];
  let usado = 0;
  for (const bloco of blocos) {
    const texto = bloco.join('\n');
    if (usado + texto.length > budget && out.length) {
      out.push(t('imp.budget', { budget }));
      break;
    }
    out.push(...bloco);
    usado += texto.length + 1;
  }
  return out;
}

// ── Planejamento de lote: arquivos previstos por frente ──────────────────────────────────────
// Antes de abrir N sessões em paralelo, cada frente vira uma lista de arquivos prováveis, montada
// dos mesmos sinais do impacto: o arquivo citado, onde o símbolo citado está definido, o que o
// git diz que muda junto e o que o mapa da área cobre. Arquivo em duas frentes = conflito
// provável. É previsão pelo nome e pelo histórico, não garantia: nada aqui lê a intenção.

const MAX_FRONT_FILES = 15;
const MAX_MAP_FILES = 6;
const MAX_COUPLED = 4;
const ORDEM_FORCA = { direct: 0, map: 1, coupled: 2 };

const semAcento = (s) => String(s).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const raiz = (w) => (w.length > 4 ? w.replace(/(?:oes|aes|es|s)$/, '') : w);
const palavras = (s) => semAcento(s).split(/[^a-z0-9]+/).filter((w) => w.length >= 4).map(raiz);

/** `id:semente,semente` (linha de comando) ou JSON `[{ id, desc, seeds }]` → frentes normalizadas. */
export function parseFronts(entrada) {
  const lista = Array.isArray(entrada) ? entrada : Array.isArray(entrada?.fronts) ? entrada.fronts : null;
  if (!lista) throw new Error('fronts: expected an array of { id, desc, seeds }');
  return lista.map((f, i) => {
    if (typeof f === 'string') {
      const k = f.indexOf(':');
      const id = (k > 0 ? f.slice(0, k) : `f${i + 1}`).trim();
      return { id, desc: '', seeds: (k > 0 ? f.slice(k + 1) : f).split(',').map((s) => s.trim()).filter(Boolean) };
    }
    const seeds = Array.isArray(f?.seeds) ? f.seeds.map(String).filter(Boolean) : [];
    return { id: String(f?.id || `f${i + 1}`).trim(), desc: String(f?.desc || ''), seeds };
  });
}

/** Palavras de cada mapa: `area:`, nome do arquivo e o primeiro título `# `. Palavra presente em
 *  mais da metade dos mapas ("mapa", "área") não distingue nenhum e fica de fora. */
function palavrasDosMapas(root, mapas) {
  const porMapa = mapas.map((m) => {
    const texto = safe(() => readFileSync(resolve(root, m.path), 'utf8'), '');
    const titulo = (/^# (.+)$/m.exec(texto) || [])[1] || '';
    return new Set([...palavras(m.area), ...palavras(basename(m.path, extname(m.path))), ...palavras(titulo)]);
  });
  if (mapas.length >= 3) {
    const freq = new Map();
    for (const nomes of porMapa) for (const w of nomes) freq.set(w, (freq.get(w) || 0) + 1);
    for (const nomes of porMapa) for (const w of nomes) if (freq.get(w) > mapas.length / 2) nomes.delete(w);
  }
  return porMapa;
}

/** Mapas com uma das palavras → arquivos que eles cobrem. */
function arquivosDosMapas(root, mapas, termos) {
  const out = [];
  const casados = new Set();
  if (!termos.length) return { files: out, matched: casados };
  const nomesPorMapa = palavrasDosMapas(root, mapas);
  for (const [i, m] of mapas.entries()) {
    const achou = termos.filter((w) => nomesPorMapa[i].has(w));
    if (!achou.length) continue;
    for (const w of achou) casados.add(w);
    const arquivos = m.covers
      .map((c) => resolve(m.repo, c))
      .filter((abs) => dentroDe(root, abs) && safe(() => statSync(abs).isFile(), false))
      .slice(0, MAX_MAP_FILES);
    for (const abs of arquivos) out.push({ file: norm(relative(root, abs)), area: m.area });
  }
  return { files: out, matched: casados };
}

export function buildFrontsForecast(root, fronts, opts = {}) {
  const started = Date.now();
  const cfg = opts.cfg || loadConfig(root);
  const index = buildIndex(root, cfg, {});
  const defsPorNome = new Map();
  for (const [n, locs] of index.defs) {
    const ok = locs.filter((l) => !/^(key|test) /.test(l.kind));
    if (!ok.length) continue;
    const k = n.toLowerCase();
    defsPorNome.set(k, [...(defsPorNome.get(k) || []), ...ok.map((l) => ({ ...l, name: n }))]);
  }
  const mapas = safe(() => contextMapCoverage(root), []);
  const result = [];
  for (const front of fronts) {
    const arquivos = new Map();
    const add = (file, why, strength) => {
      const atual = arquivos.get(file) || { file, why: [], strength };
      if (!atual.why.includes(why)) atual.why.push(why);
      if (ORDEM_FORCA[strength] < ORDEM_FORCA[atual.strength]) atual.strength = strength;
      arquivos.set(file, atual);
    };
    const termosMapa = [];
    const naoAchados = [];
    const tentar = (token, explicito) => {
      const abs = /[\\/.]/.test(token) ? arquivoDoProjeto(root, token) : null;
      if (abs) { add(norm(relative(root, abs)), 'seed', 'direct'); return true; }
      const nome = token.replace(QUALIFICADOR_RE, '');
      // Na descrição livre só vale nome com cara de identificador e grafia exata: "pedido" numa
      // frase não deve puxar a classe Pedido; como semente explícita, a caixa não importa.
      const defs = /^[A-Za-z_$][\w$]*$/.test(nome) ? (defsPorNome.get(nome.toLowerCase()) || []) : [];
      const usar = explicito ? defs : defs.filter((d) => d.name === nome && nome.length >= 4 && /[A-Z_]/.test(nome.slice(1)));
      if (!usar.length) return false;
      for (const f of [...new Set(usar.map((d) => d.file))].slice(0, MAX_TARGET_FILES)) add(norm(f), `defines ${nome}`, 'direct');
      return true;
    };
    for (const s of front.seeds) {
      if (!tentar(s, true)) { termosMapa.push(...palavras(s)); naoAchados.push(s); }
    }
    for (const token of (front.desc.match(/[\p{L}\p{N}_$./\\-]+/gu) || [])) {
      const limpo = token.replace(/^[.\-/\\]+|[.\-/\\]+$/g, '');
      if (limpo && !tentar(limpo, false)) termosMapa.push(...palavras(limpo));
    }
    const porMapa = arquivosDosMapas(root, mapas, [...new Set(termosMapa)]);
    for (const { file, area } of porMapa.files) add(file, `map ${area}`, 'map');
    // Semente que não é arquivo nem símbolo mas achou um mapa não é "não encontrada".
    const unresolved = naoAchados.filter((s) => !palavras(s).some((w) => porMapa.matched.has(w)));
    const diretos = [...arquivos.values()].filter((a) => a.strength === 'direct').map((a) => resolve(root, a.file));
    const coupling = diretos.length ? safe(() => mudaJunto(root, cfg, diretos), { available: false, links: [] }) : { available: true, links: [] };
    for (const l of coupling.links.slice(0, MAX_COUPLED)) add(norm(l.other), `co-changes with ${l.file} ${Math.round(l.confidence * 100)}%`, 'coupled');
    const files = [...arquivos.values()].sort((a, b) => ORDEM_FORCA[a.strength] - ORDEM_FORCA[b.strength] || a.file.localeCompare(b.file));
    result.push({ id: front.id, files, unresolved, couplingAvailable: coupling.available });
  }
  return { status: 'ok', fronts: result, overlaps: frontOverlaps(result), ms: Date.now() - started };
}

/** Arquivo previsto em mais de uma frente, com o porquê de cada uma; o conflito mais firme primeiro. */
export function frontOverlaps(fronts) {
  const porArquivo = new Map();
  for (const f of fronts) {
    for (const a of f.files) {
      if (!porArquivo.has(a.file)) porArquivo.set(a.file, []);
      porArquivo.get(a.file).push({ front: f.id, why: a.why, strength: a.strength });
    }
  }
  const forca = (o) => Math.max(...o.fronts.map((q) => ORDEM_FORCA[q.strength] ?? 2));
  return [...porArquivo.entries()]
    .filter(([, quem]) => new Set(quem.map((q) => q.front)).size > 1)
    .map(([file, quem]) => ({ file, fronts: quem }))
    .sort((a, b) => forca(a) - forca(b) || a.file.localeCompare(b.file));
}

function motivo(why, t) {
  return why.map((w) => {
    if (w === 'seed') return t('fr.why.seed');
    if (w.startsWith('defines ')) return t('fr.why.defines', { q: w.slice(8) });
    if (w.startsWith('map ')) return t('fr.why.map', { area: w.slice(4) });
    const m = /^co-changes with (.+) (\d+)%$/.exec(w);
    return m ? t('fr.why.coupled', { f: m[1], pct: m[2] }) : w;
  }).join('; ');
}

/** Tabela markdown frente → arquivo → porquê, que a principal grava no estado, e as sobreposições. */
export function formatFrontsForecast(r, t) {
  const s = (v, n = 160) => sanitizeModelText(v, n).replace(/\|/g, '\\|');
  const out = [t('fr.header', { n: r.fronts.length, ms: r.ms }), '', t('fr.tableHead'), '|---|---|---|'];
  for (const f of r.fronts) {
    if (!f.files.length) out.push(`| ${s(f.id, 40)} | — | ${t('fr.none')} |`);
    for (const a of f.files.slice(0, MAX_FRONT_FILES)) out.push(`| ${s(f.id, 40)} | ${s(a.file)} | ${s(motivo(a.why, t), 200)} |`);
    if (f.files.length > MAX_FRONT_FILES) out.push(`| ${s(f.id, 40)} | … | ${t('fr.more', { n: f.files.length - MAX_FRONT_FILES })} |`);
  }
  out.push('');
  for (const f of r.fronts) if (f.unresolved.length) out.push(t('fr.unresolved', { id: s(f.id, 40), list: f.unresolved.slice(0, 5).map((x) => s(x, 60)).join(', ') }));
  if (r.overlaps.length) {
    out.push(t('fr.overlaps', { n: r.overlaps.length }));
    for (const o of r.overlaps.slice(0, 20)) out.push(`   ${s(o.file)} — ${o.fronts.map((q) => `${s(q.front, 40)} (${s(motivo(q.why, t), 120)})`).join(' · ')}`);
  } else {
    out.push(t('fr.noOverlap'));
  }
  return out;
}

function lerFronts(args) {
  const arquivo = (args.find((a) => a.startsWith('--fronts=')) || '').slice(9);
  if (arquivo) {
    const texto = arquivo === '-' ? readFileSync(0, 'utf8') : readFileSync(arquivo, 'utf8');
    return parseFronts(JSON.parse(texto.replace(/^﻿/, '')));
  }
  const inline = args.filter((a) => a.startsWith('--front=')).map((a) => a.slice(8));
  return inline.length ? parseFronts(inline) : null;
}

function main() {
  const args = process.argv.slice(2);
  const root = resolveRoot(args);
  const cfg = loadConfig(root);
  const t = makeT(detectLang(cfg));
  const fronts = lerFronts(args);
  if (fronts) {
    const r = buildFrontsForecast(root, fronts, { cfg });
    if (args.includes('--json')) console.log(JSON.stringify(r, null, 2));
    else console.log(formatFrontsForecast(r, t).join('\n'));
    return r;
  }
  const alvo = args.find((a) => !a.startsWith('--'));
  if (!alvo) { console.log(t('imp.usage.cli')); return null; }
  const budget = Number((args.find((a) => a.startsWith('--budget=')) || '').slice(9)) || DEFAULT_BUDGET;
  const result = buildImpact(root, alvo, { cfg });
  if (args.includes('--json')) console.log(JSON.stringify(result, null, 2));
  else console.log(formatImpact(result, t, budget).join('\n'));
  return result;
}

if (isMain(import.meta.url)) {
  const started = Date.now();
  const root = resolveRoot(process.argv.slice(2));
  let result = null;
  try { result = main(); } catch (e) {
    console.log(makeT(detectLang())('imp.fail', { err: e && e.message }));
  } finally {
    recordMetric(root, 'impact', { durationMs: Date.now() - started, status: result?.status || 'none' });
  }
  process.exit(0);
}
