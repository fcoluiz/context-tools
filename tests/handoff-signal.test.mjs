// Trava o contrato `context-tools/handoff-signal@1` (docs/spec/handoff-signal.md).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HANDOFF_SIGNAL_SCHEMA, validarSinal } from '../scripts/lib/handoff-estado.mjs';

const raiz = join(dirname(fileURLToPath(import.meta.url)), '..');
const exemplo = () => JSON.parse(readFileSync(join(raiz, 'docs', 'spec', 'handoff-signal.example.json'), 'utf8'));
const CAMPOS = ['at', 'context', 'filled', 'handoff', 'prompt', 'root', 'schema', 'session', 'trigger', 'version'];

test('handoff-signal@1: o exemplo do doc vale e os campos estão travados', () => {
  assert.equal(HANDOFF_SIGNAL_SCHEMA, 'context-tools/handoff-signal@1');
  assert.deepEqual(validarSinal(exemplo()), []);
  assert.deepEqual(Object.keys(exemplo()).sort(), CAMPOS);
  for (const k of CAMPOS) {
    const s = exemplo();
    delete s[k];
    assert.notDeepEqual(validarSinal(s), [], `sem ${k} não pode valer`);
  }
  const doc = readFileSync(join(raiz, 'docs', 'spec', 'handoff-signal.md'), 'utf8');
  for (const k of CAMPOS) assert.match(doc, new RegExp(`\| \`${k}\` \|`), `o doc tem de descrever ${k}`);
});

test('handoff-signal@1: nulos permitidos, campo novo não quebra, valor errado é recusado', () => {
  assert.deepEqual(validarSinal({ ...exemplo(), prompt: null, context: null, trigger: 'prompt', extra: 1 }), []);
  for (const ruim of [
    { schema: 'context-tools/handoff-signal@2' }, { version: 2 }, { session: '' }, { prompt: '' },
    { context: -1 }, { context: 1.5 }, { filled: 'true' }, { trigger: 'manual' }, { at: 0 },
  ]) assert.notDeepEqual(validarSinal({ ...exemplo(), ...ruim }), [], JSON.stringify(ruim));
  assert.notDeepEqual(validarSinal(null), []);
  assert.notDeepEqual(validarSinal([]), []);
});
