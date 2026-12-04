# Changelog — Monēta

Uma entrada por versão, mais recente primeiro (`docs/methodology.md` do Ḫprj, "Documentação viva obrigatória por app" e "Versionamento"). Mudanças entram sob `## Não lançado` no PR que as produz; o número e a data são gravados depois do merge, no commit `release: X.Y.Z` do Ḫprj. Registra o que mudou e o motivo.

## Não lançado

**Aplicação de tags mais robusta (achados da revisão do #9).** No `analyze-expenses`: (1) a consulta de despesas da janela agora é paginada (500 por página, ordem estável por `transaction_time`, `id`) — antes o PostgREST a cortava em 1000 linhas, e o resto da janela nunca era marcado; (2) um lote que falha (JSON inválido, 5xx esgotando retries, erro no upsert) não aborta mais os seguintes: a resposta traz `failed_batches` e `first_error`; (3) no modo `tagging`, `period_start`/`period_end` são validados (`YYYY-MM-DD`, data real, início <= fim) e erro vira `400`; (4) `applied` foi renomeado para `matched`, porque contava matches enviados ao upsert, não linhas gravadas; (5) o README da função documenta esses pontos e que `notes` e os itens das despesas vão ao provedor do modelo. Verificação: testes Deno da lógica pura (paginação, lotes, datas) e `deno check`; **não** testado contra o Gemini nem contra o banco real.
