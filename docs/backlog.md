# Backlog — Monēta

Dívida em aberto e decisões deliberadas de adiar algo. Segue a metodologia Ḫprj: arquivo versionado, atualizado no mesmo PR da mudança que gerou ou resolveu o item.

Itens são identificados pelo título, com data de início; ao resolver, ganham data de fim e vão para "Resolvidos" (não são apagados).

## Em aberto

### 503 isolado de "worker secret unavailable" em `net._http_response`
Início: 2026-10-13.

Durante a investigação do item "revisão de gastos por remetente" (ver "Resolvidos"), foi encontrado em
produção um registro de `net._http_response` com `status_code` indicando falha e corpo
"worker secret unavailable" (o 503 que `authorizeWorker()` devolve quando o Vault não tem o segredo —
ver a seção "O segredo do worker" no `CLAUDE.md`), datado de 2026-10-13 03:00Z, provavelmente do tick
de `process-receipts`. Ocorrência única até agora, sem recorrência observada nas chamadas vizinhas.
Fica registrado para observar se volta a ocorrer; investigar a causa raiz (rotação do Vault em voo?
isolate reciclando no momento exato do tick?) é trabalho futuro, fora do escopo desta mudança.

### Lotes de tagging com falha não são retentados sozinhos
Início: 2026-12-04.

Depois da correção da revisão do #9, um lote que falha é contado (`failed_batches`) e pulado (e, desde a revisão do #12, o laço aborta após 3 falhas seguidas e o modo `tagging` responde 502 se todos falharam), mas nada
o reprocessa: quem vê `failed_batches > 0` precisa reexecutar a janela (inofensivo, pares existentes são
ignorados). Também em aberto: o prompt de tagging manda `notes` e itens das despesas ao provedor do modelo
(Gemini free tier por padrão) — documentado no README da função, sem opção de omitir esses campos.

### Passos de conferência duplicados entre `ci.yml` e `deploy.yml`
Início: 2026-12-04.

O job "Conferência" do `deploy.yml` e o job `checks` do `ci.yml` repetem os mesmos passos (npm ci, Vitest,
build, `deno test`), e só o CI roda `deno check` das funções. Unificar num workflow reutilizável
(`workflow_call`) ou fazer o deploy depender do CI exige mexer no `deploy.yml`, que só se prova numa tag
real; ficou fora do PR do CI de propósito, para não arriscar o deploy. Ao unificar, o deploy passa a herdar
o `deno check`.

## Resolvidos

### Achados da revisão do #9 (tagging)
Início: 2026-12-04. Fim: 2026-12-04.

Paginação da consulta de despesas (corte de 1000 linhas do PostgREST), isolamento de falha por lote,
validação das datas do modo `tagging` e `applied` renomeado para `matched`. Detalhes no
`docs/history/CHANGELOG.md` e no README de `analyze-expenses`. Não verificado contra Gemini nem banco real.

### Lembrete diário e `/revisar` concordam sobre o que é "revisável"
Início: 2026-10-13. Fim: 2026-10-13.

`notify-pending-review` contava `pending`+`waiting_user` sem filtrar por remetente e avisava sempre o
mesmo chat fixo (`TELEGRAM_ALLOWED_CHAT_IDS[0]`); `/revisar` listava só `waiting_user` do chat que
pediu. Os dois conjuntos nunca se cruzavam — por isso o lembrete dizia "10 para revisar" e `/revisar`
respondia "nada a revisar" para o mesmo usuário. A RPC `get_pending_review_queue()` (migração
`20260930000009`) passa a ser a única definição de "revisável" (`waiting_user`+`error`, opcionalmente
por remetente), usada pelos dois lados; o lembrete agora manda uma mensagem por remetente com a
contagem daquele remetente, e `/revisar` passa a alcançar também as linhas `error` (antes inatingíveis
por qualquer um dos dois caminhos), com um card reduzido e um botão de "tentar de novo".

### `expense_behavior_tags` é preenchida pela análise
Início: 2026-10-02. Fim: 2026-12-03.

A tabela existia desde a migração `20260930000007`, mas nada escrevia nela. Agora o `analyze-expenses`
aplica as `behavior_tags` aprovadas às despesas (`source='ai'`, com `confidence` e `reasoning`), no fim
do modo `weekly` e sob demanda no modo `tagging` (backfill). Fica em aberto, deliberadamente: aplicar ou
corrigir tags à mão (app/Telegram) e uma forma de lembrar que uma tag foi removida de propósito — hoje
apagar uma linha errada permite que o próximo run a proponha de novo.

### O deploy por tag nunca tinha rodado de verdade
Início: 2026-12-03. Fim: 2026-12-04.

O workflow do PR #8 foi mergeado sem nunca ter sido executado: os secrets não existiam, o histórico de
migrations do Supabase estava incompleto (as migrations `20260724000011` e `20260930000001` a `…06`
aplicadas à mão sem registro, e `…07` a `…09` nem aplicadas em produção) e, na primeira tag (`v1.1.0`),
o CLI `latest` do CI assumiu a stack local no `db push`. Resolvido: secrets criados, histórico
regularizado com `migration repair`, as três migrations aplicadas, e o CLI fixado em `2.115.0` com
`--linked` explícito. Segue em aberto só a prova de ponta a ponta, que depende de uma tag nova.
