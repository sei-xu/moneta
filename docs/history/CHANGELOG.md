# Changelog — Monēta

Uma entrada por versão, mais recente primeiro (`docs/methodology.md` do Ḫprj, "Documentação viva obrigatória por app" e "Versionamento"). Mudanças entram sob `## Não lançado` no PR que as produz; o número e a data são gravados depois do merge, no commit `release: X.Y.Z` do Ḫprj. Registra o que mudou e o motivo.

## Não lançado

**Deploy por tag: CLI fixado e destino explícito.** A primeira execução real do workflow de deploy (tag `v1.1.0`) falhou em "Aplicar migrations": com `version: latest`, o `supabase db push` do CI assumiu a stack local e tentou conectar em `127.0.0.1:54322`. Nada chegou a produção. O `setup-cli` agora usa `2.115.0` (a versão com que o `db push --linked` foi verificado) e o comando passa `--linked` explicitamente. Verificação: só a execução de uma tag nova prova a correção; o `SUPABASE_DB_PASSWORD` do CI ainda não foi exercitado.

**Tags comportamentais aplicadas às despesas (#9).** O `analyze-expenses` passa a marcar, com o modelo, as despesas que casam com o `trigger_pattern` de uma `behavior_tag` aprovada, gravando em `expense_behavior_tags` (`source='ai'`, `confidence`, `reasoning`). Roda no fim do modo `weekly` (últimos 28 dias; falha nessa etapa não derruba o relatório) e no novo modo `tagging`, para backfill. A resposta do modelo é validada contra os ids e slugs enviados, e um par já existente nunca é sobrescrito. Verificação: testes Deno da lógica pura e `deno check`; **não** testado contra o Gemini nem contra o banco real. Junto com o deploy, as migrations `20260930000007` a `…09` (que estavam só no repositório) foram aplicadas em produção e o histórico de migrations do Supabase foi regularizado com `migration repair`.
