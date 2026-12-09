# Teste que trava o prefixo

Sem teste, a ordem do prompt volta a quebrar no primeiro "só acrescentei a hora aqui em cima". O
teste não chama o provedor: monta a requisição duas vezes com entradas variáveis diferentes e
confere que o começo serializado é o mesmo até o primeiro campo variável.

## Ideia

1. Na entrada de referência, ponha um **sentinela** no primeiro campo variável que deveria vir
   depois da parte fixa (ex.: nome do usuário `§VAR§`). Tudo antes da primeira ocorrência dele é a
   parte que deveria ficar em cache.
2. Monte variantes mudando só o que é variável: hora, usuário, histórico, flag de estado — e a
   **ordem em que o banco devolve** os catálogos (a função tem de ordenar).
3. Serialize na ordem em que o provedor lê. Na Anthropic é `tools` → `system` → `messages`,
   independente da ordem das chaves no corpo; nos demais, ferramentas e mensagens como enviadas.
4. O prefixo comum entre referência e cada variante tem de alcançar o sentinela.

## Exemplo (`node:test`; adapte ao framework do projeto)

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildRequest } from '../src/prompt.js'; // a função que monta a chamada

const VAR = '§VAR§';
const base = {
  catalog: [{ id: 2, nome: 'Suporte' }, { id: 1, nome: 'Vendas' }],
  user: { id: 10, nome: VAR },
  now: new Date('2026-01-05T09:00:00Z'),
  history: [],
  message: 'oi',
};
const variantes = {
  hora: { ...base, now: new Date('2026-01-05T15:47:00Z') },
  usuario: { ...base, user: { id: 11, nome: 'Outro' } },
  historico: { ...base, history: [{ role: 'user', content: 'antes' }] },
  ordemDoBanco: { ...base, catalog: [...base.catalog].reverse() },
};

const serial = (r) => JSON.stringify([r.tools ?? null, r.system ?? null, r.messages]);
const prefixoComum = (a, b) => { let i = 0; while (i < a.length && a[i] === b[i]) i++; return i; };

test('a mesma entrada gera a mesma requisição, byte a byte', () => {
  assert.equal(serial(buildRequest(base)), serial(buildRequest(base)));
});

test('a parte fixa não muda com hora, usuário, histórico ou ordem do banco', () => {
  const ref = serial(buildRequest(base));
  const fixo = ref.indexOf(VAR);
  assert.ok(fixo > 0, 'o sentinela não aparece: o campo variável sumiu do prompt?');
  for (const [nome, entrada] of Object.entries(variantes)) {
    const p = prefixoComum(ref, serial(buildRequest(entrada)));
    assert.ok(p >= fixo, `${nome}: prefixo diverge no caractere ${p}, antes da parte variável (${fixo})`);
  }
});
```

## Cuidados

- **Veja o teste falhar**: mova a hora para o começo do system e confirme que ele fica vermelho
  pelo motivo certo. Teste que nunca falhou não prova nada.
- Se a parte fixa precisa passar do mínimo cacheável do provedor, some uma checagem de tamanho:
  `fixo / 4` é só estimativa de tokens; para o número real use a contagem de tokens do provedor.
- Template customizado por tenant: rode o mesmo teste com um tenant que tenha template próprio.
- O teste trava a **ordem**; o hit real se confirma no `usage` depois do deploy.
