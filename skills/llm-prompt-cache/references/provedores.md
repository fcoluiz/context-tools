# Cache de prompt por provedor

Conferido nas docs oficiais em 2026-12-08. As APIs mudam: o que está marcado **(conferir)** não foi
confirmado na fonte, e preço nunca está aqui de propósito — veja a página de preços do provedor.

## Anthropic (Claude)

- **Como liga**: `cache_control: {"type": "ephemeral"}` num bloco (marca o fim do prefixo) ou no
  topo da requisição (cache automático no último bloco cacheável). Até 4 marcadores por requisição.
- **TTL**: 5 min por padrão; `"ttl": "1h"` opcional. Uma leitura renova o prazo sem custo. O prazo
  conta do **início** da requisição: geração longa consome a janela. Num mesmo pedido, o marcador
  de 1 h vem antes dos de 5 min.
- **Ordem em que o prompt é lido**: `tools` → `system` → `messages`. Mudar uma ferramenta invalida
  tudo; mudar o system invalida as mensagens. O cache é por modelo e isolado por workspace na API
  da Anthropic (por organização em alguns provedores de nuvem): tráfego dividido entre workspaces
  não compartilha cache.
- **Mínimo cacheável**: depende do modelo (de 512 a 4.096 tokens) e não cresce em ordem entre
  gerações. Abaixo dele, `cache_creation_input_tokens` fica 0 sem erro.
- **Custo relativo à entrada cheia**: escrita 1,25× (5 min) ou 2× (1 h); leitura ~0,1× na maioria
  dos modelos, menos em alguns recentes.
- **Campos do `usage`**: `cache_read_input_tokens` (lido), `cache_creation_input_tokens` (escrito;
  `usage.cache_creation` separa por TTL), `input_tokens` (só o que veio **depois** do último
  marcador, sem cache).
  Entrada total = lido + escrito + `input_tokens`; hit% = lido ÷ entrada total.
- **Diagnóstico**: leitura zerada em chamadas repetidas = algo mudou antes do marcador (hora,
  UUID, JSON fora de ordem, lista de ferramentas). Há um recurso beta de diagnóstico de cache que
  aponta onde o prefixo divergiu **(conferir disponibilidade)**.

## OpenAI

- **Como liga**: automático nos modelos suportados. Nos modelos mais novos há também marcação
  explícita opcional **(conferir quais modelos)**.
- **Mínimo e granularidade**: dependem do modelo (1.024 tokens nos mais novos; nos antigos, "varia
  com a configuração da requisição").
- **TTL**: depende do modelo e do parâmetro — nos mais novos, `prompt_cache_options.ttl` (`"30m"`
  ou `"12h"`); nos anteriores, `prompt_cache_retention` (`"in_memory"`, minutos a até 1 h, ou
  `"24h"`). O padrão muda com a política de retenção de dados da conta **(conferir na doc)**.
- **`prompt_cache_key`**: separa a contabilidade de cache por cliente/usuário e ajuda o roteamento
  em modelos antigos; não garante hit. Cache não é compartilhado entre organizações.
- **O que entra no prefixo**: definições de ferramentas, mensagens de sistema/desenvolvedor e o
  histórico (inclusive imagens e documentos). Trocar modelo, ferramentas ou ordem quebra o prefixo.
- **Custo**: desconto de leitura por modelo; nos mais novos a escrita é cobrada acima da entrada
  cheia **(conferir valores na página de preços)**.
- **Campos do `usage`**: Responses API `usage.input_tokens_details.cached_tokens` (e, nos modelos
  novos, `cache_write_tokens` com quebra por TTL **(conferir)**); Chat Completions
  `usage.prompt_tokens_details.cached_tokens` **(conferir)**. `cached_tokens` já está **dentro** do
  total de entrada: hit% = `cached_tokens` ÷ tokens de entrada.

## DeepSeek

- **Como liga**: automático para todos, sem mudar código.
- **Acerto**: a requisição precisa casar por inteiro com uma unidade de prefixo guardada, a partir
  do começo do prompt. As unidades nascem no fim de cada entrada do usuário e de cada resposta, em
  prefixos comuns entre requisições e em intervalos fixos de tokens em entradas longas (o intervalo
  não é informado).
- **Vida**: apagado quando deixa de ser usado, "geralmente de algumas horas a alguns dias".
- **Garantia**: melhor esforço, sem garantia de 100% de acerto. Escopo por conta/chave não é
  informado na doc **(conferir)**.
- **Campos do `usage`**: `prompt_cache_hit_tokens` e `prompt_cache_miss_tokens`; hit% = hit ÷
  (hit + miss).

## Compatíveis com a API da OpenAI (gateways, modelos locais)

O formato da resposta imita a OpenAI, mas o cache é do servidor por trás. Confira na doc de quem
serve o modelo se há cache, como ele é cobrado e qual campo informa; sem campo, grave nulo e não
estime hit por `caracteres ÷ 4`.

## Achar as chamadas no projeto

Para saber onde a requisição é montada e quem a usa, use os verbos `find` e `refs` da skill
`context-tools` em vez de varrer o repositório à mão.
