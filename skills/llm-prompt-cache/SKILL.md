---
name: llm-prompt-cache
description: Cache de prompt em código que chama LLM por API (Anthropic, OpenAI, DeepSeek ou compatível). Use ao criar ou mudar prompt, system, histórico, catálogo, RAG ou lista de ferramentas de uma chamada de modelo; ao investigar custo de entrada ou taxa de cache baixa; ao ver cache_control, cached_tokens ou prompt_cache_hit_tokens.
---

# Cache de prompt em código que chama LLM

Os provedores cobram menos (e respondem mais rápido) pela parte da entrada que repete o começo de
uma chamada recente. A regra é a mesma em todos: só o **prefixo idêntico byte a byte** é
reaproveitado. O primeiro byte diferente corta o cache dali em diante, mesmo que o resto seja igual
à chamada anterior. Cache é melhor esforço: meça, não presuma.

## Provedores

| | como liga | o que ler no `usage` | vida |
|---|---|---|---|
| Anthropic | explícito: `cache_control` no bloco ou no topo da requisição | `cache_read_input_tokens`, `cache_creation_input_tokens`, `input_tokens` (só o não cacheado) | 5 min (padrão) ou 1 h; leitura renova |
| OpenAI | automático acima de um mínimo; nos modelos novos, também marcação explícita | `input_tokens_details.cached_tokens` (Responses), `prompt_tokens_details.cached_tokens` (Chat Completions) | de minutos a horas, conforme modelo e parâmetro de retenção |
| DeepSeek | automático | `prompt_cache_hit_tokens`, `prompt_cache_miss_tokens` | melhor esforço, sem prazo garantido |

Detalhes, mínimos e o que conferir em cada um: `references/provedores.md`.

**Preço:** não fixe no código nem na doc; confira a página de preços do provedor (muda, e há faixas
por horário ou por tamanho). Ordem de grandeza: leitura do cache custa uma fração da entrada cheia.
Na Anthropic a **escrita custa mais** que a entrada cheia (1,25× em 5 min, 2× em 1 h), e a OpenAI
passou a cobrar escrita nos modelos mais novos: prefixo gravado que nunca é relido dá prejuízo.

## Ordem do prompt

1. **Fixo global**: ferramentas, instruções, contrato de saída, regras.
2. **Fixo por tenant/projeto**: catálogos, base de conhecimento, prompt customizado do cliente.
3. **Variável por chamada**: usuário, relógio, estado, histórico, RAG da pergunta.
4. **Mensagem atual por último.**

No system, orientação fixa primeiro e blocos condicionais (fora do expediente, confirmação
pendente, saudação) no fim. Quando só o fim varia, o começo continua em cache. Em conversa, o
histórico só cresce no fim: aviso novo entra como mensagem nova; nunca reescreva mensagem antiga
nem o começo do histórico.

## O que quebra o prefixo sem ninguém ver

- **Hora exata, data, contador** no começo ("Agora são 14h32"): mova para o fim ou reduza a
  granularidade (período do dia muda 3 vezes por dia, não a cada minuto).
- **Id, UUID, nome do usuário, caminho temporário, porta** no system. Segredo e token por carga vão
  no ambiente do processo, nunca no texto que o modelo lê.
- **Lista sem ordem estável**: consulta sem `ORDER BY` (use nome + desempate por id), `Set`, `Map`,
  listagem de diretório sem `sort`.
- **JSON com chaves em ordem instável**: a ordem de `JSON.stringify` é a de inserção; reordenar o
  literal reordena o prompt. Mantenha fixo antes de variável também dentro do objeto.
- **Ferramentas** que entram, saem ou mudam de ordem; **trocar modelo, conta ou workspace** no meio
  da conversa (o cache é por modelo e por conta): regrava tudo. Modo novo vira mensagem, não outra
  lista de ferramentas.
- **Flag de estado** (já saudou, modo) alternando no meio do system: leve para o fim.
- **Catálogo grande depois da conversa**: nunca vira prefixo. Ponha antes, e enxuto — linhas curtas
  `c1 | nome | descrição`, código curto que o backend mapeia de volta, sem UUID nem chave repetida.
- **Template customizado por tenant**: a ordem passa a ser do tenant; mudar o padrão não muda o
  customizado.
- **Prefixo abaixo do mínimo do provedor**: não cacheia, e não dá erro.

## Pausa maior que o TTL não é bug seu — mas meça

Depois de uma pausa maior que o tempo de vida, a primeira chamada regrava a conversa inteira (na
Anthropic, pagando a escrita). Antes de "consertar": queda depois de pausa **menor** que o TTL é
prefixo mudando; depois de pausa **maior**, é o TTL. Para conversas com intervalos entre 5 min e
1 h, o TTL de 1 h na Anthropic costuma compensar; acima disso, aceite a regravação e garanta que a
retomada use o mesmo system, as mesmas ferramentas e o mesmo modelo.

## Medir

Grave por chamada: operação, modelo, tokens lidos do cache, escritos (Anthropic), não cacheados e
de saída. Campo ausente vira nulo, não zero — zero esconde "o provedor não mandou".

- **hit%** = lidos ÷ entrada total (a soma de cada provedor está em `references/provedores.md`).
- **A média esconde o problema**: olhe também a 1ª chamada após cada pausa ou retomada e as chamadas
  com escrita grande. Hit alto na média convive com retomadas que regravam a conversa inteira.
- Separe custo cheio e custo com desconto se crédito ou limite do produto usa um deles. Feche a
  conta com o extrato do provedor.

## Checklist

- [ ] Fixo global → fixo por tenant → variável → mensagem atual.
- [ ] Nada que muda por chamada no começo (hora, id, nome, flag).
- [ ] Listas ordenadas com desempate; chaves do JSON estáveis; ferramentas em ordem fixa.
- [ ] Mesmo modelo e conta durante a conversa; histórico só cresce no fim.
- [ ] Parte fixa acima do mínimo do provedor (Anthropic: `cache_control` no fim do bloco fixo).
- [ ] Campos de cache do `usage` gravados por chamada.
- [ ] Teste que trava o prefixo: `references/teste-prefixo.md`.
- [ ] Depois do deploy: hit% por operação e 1ª chamada após pausa.
- [ ] Mudar ordem ou texto do prompt pode mudar o comportamento do modelo: avise o dono e observe a
  qualidade nos primeiros dias.
