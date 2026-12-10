---
name: context-tools
description: Navegação de código e conhecimento do projeto sem re-explorar. Use antes de criar ou mudar código — onde um símbolo está definido, quem o usa, impacto, arquivo grande (>1.500 linhas), o que muda junto. Também ao criar ou mudar rota, migração, consulta, tela, componente, worker, cron, Dockerfile ou CI; para panorama, revisar diff, auditar, segurança, LGPD; antes de commitar doc; mapa defasado; "registre no contexto".
---

# Ferramentas de contexto

Tudo passa por um comando: `node "${PLUGIN_ROOT}/scripts/ct.mjs" <verbo> …` (plugin Codex). No plugin
Claude o prefixo é `${CLAUDE_PLUGIN_ROOT}/scripts/`; numa instalação standalone, **exatamente**
`.codex/scripts/` ou `.claude/scripts/` — não misture os modos nem copie scripts do plugin para o
projeto. `ct.mjs help` lista os verbos. A raiz vem do agente, do cwd ou do repositório acima; `--root=<dir>` força.

⚠️ **Sempre `node` + prefixo completo.** As tabelas abaixo e os avisos dos hooks abreviam para
`ct.mjs …`/`symbols.mjs …`; ao rodar, escreva `node "<prefixo>/ct.mjs" …`. Nunca execute um `.mjs`
direto: no Windows isso abre a janela "Selecione um aplicativo" e trava a tela.

Tudo é **gerado na hora** (nunca defasa) e **falha visível**: sem resposta, diz e manda para
`rg`/`grep` — siga o conselho em vez de insistir. Variável local, propriedade aninhada e coluna fora
de `.sql` não estão no índice.

## Antes de explorar

| pergunta | comando |
|---|---|
| onde X está definido? | `ct.mjs find <nome> [<nome>…] [--all] [--body]` |
| quem usa X, e de qual função? | `ct.mjs refs <nome> [--all] [--strings]` |
| onde na tela fica "texto" (Delphi)? | `ct.mjs ui <texto da tela> [--in=<form>]` |
| o que está em jogo antes de mudar X? | `ct.mjs impact <símbolo-ou-arquivo>` |
| lote paralelo, antes de abrir sessões: arquivo em duas frentes? | `ct.mjs impact --front=<id>:<sementes> …` |
| como navego este arquivo grande? | `ct.mjs outline <arquivo> [filtro]` |
| o que muda junto com este arquivo? | `ct.mjs coupling <arquivo>` (ou `--changed`) |
| panorama do projeto | `ct.mjs overview` |
| pacote de evidências com orçamento | `ct.mjs pack <símbolo-ou-arquivo> --budget=2000` |
| por que este código é assim? | `ct.mjs why <símbolo>` |
| que testes cobrem, e como rodar? | `ct.mjs verify <arquivo>…` |

- `find` antes da busca textual por símbolo (função, classe, tipo) ou tabela/coluna `.sql`: devolve a
  definição com o intervalo de linhas, não dezenas de menções. O hook de busca já faz isso antes de
  um grep com cara de símbolo — não repita a consulta.
- `outline` quando já sabe o arquivo e ele é grande demais: com filtro custa ~1 KB e dá a linha
  exata. **Não** cace algo num arquivo de milhares de linhas com dezenas de leituras com offset.
- `refs` e `impact` são por nome, não por tipo: nomes iguais não são distinguidos e uso dinâmico não
  aparece. Use `impact` antes de mudar assinatura, renomear ou apagar.
- `coupling` é direcional: `leva junto` = quando você mexe NESTE, o outro muda também (o que importa
  antes de editar); `puxado por` é o inverso. Correlação em mapa vem daqui.
- `verify` depois de editar e antes de declarar concluído; ele não executa nada.

## Conhecimento escrito: mapas e `ai-context/`

Mapas de contexto (`.claude/context/`, `.codex/context/`) e a documentação operacional `ai-context/`
(`00-indice.md`, `features/`, `telas/`, `decisoes/`, `integracoes/`, `banco/`; em inglês `00-index.md`,
`screens/`, `decisions/`, `integrations/`, `database/`) roteiam a investigação; não substituem o
código. "Atualizado" significa que a fonte não mudou desde a revisão — nunca que o texto está certo.
`A mapear`/`To map` nunca é informação confirmada. O plugin cria só estrutura e templates
(`ct.mjs docs init|status|audit|search <termo>`, `ct.mjs docs create`); o conteúdo vem do agente,
depois de investigar, sem inventar regra de negócio.

### Pedido "registre no contexto" ("save this to context")

Registra o que ESTA conversa investigou, sem exigir pasta nem tipo: leia
`references/registro.md` antes de criar ou atualizar o documento. Sem esse pedido, responda na
conversa e não crie arquivo.

### Mapa ou documento defasado

Confira as fontes citadas antes de registrar e nunca copie hashes à mão. O passo a passo (`ack`,
`explain`, a fila local do Codex, `tracked-edit` e os metadados de documento) está em
`references/revisao.md`: leia antes de registrar uma revisão.

## Antes de commitar documentação

`ct.mjs check [arquivo.md] [--strict]` acha ponteiro de linha podre, símbolo/arquivo que não existe
mais, hash de commit inválido e status sem data (`--strict` para pre-commit).

🚫 **Nunca escreva `arquivo:linha` em documentação.** Numa auditoria, 0 de 13 estavam
certas. Cite o símbolo; a linha se resolve na hora com `find`/`outline`. Status ("não commitado") envelhece: se registrar, date-o.

## Compactar sem perder o essencial

Para seguir na mesma sessão: `ct.mjs handoff --compactar`, mostrando a saída
ao usuário. Quem digita `/compact` é o usuário; no Codex, o texto vai na mensagem seguinte.

## Por área (leia só a do pedido)

- revisar diff, auditar: `references/revisao-codigo.md` (parte de `ct.mjs changes`, fixa o relatório)
- revisão completa ou profissional, banca, "tente reprovar": `references/banca.md`. Pedido de
  revisão sem dizer qual: pergunte uma vez se é a comum ou a completa (custa ~3×)
- segurança: `references/seguranca.md`
- LGPD, privacidade, dado pessoal: `references/lgpd.md`
- tela, componente: `references/frontend.md`
- rota, serviço, consulta, migração: `references/backend.md`
- fila, worker, cron, job: `references/filas-workers.md`
- deploy, Docker, CI, configuração: `references/servidores.md`
- `health`, `providers`, `drift`, métricas, `context-tools.json`: `references/diagnostico.md`
- busca larga, rodar testes, edição mecânica: delegue a um subagente barato (`references/delegacao.md`)

Dívida adiada: `ct.mjs debt`.
