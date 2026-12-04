# Changelog — Monēta

Uma entrada por versão, mais recente primeiro (`docs/methodology.md` do Ḫprj, "Documentação viva obrigatória por app" e "Versionamento"). Mudanças entram sob `## Não lançado` no PR que as produz; o número e a data são gravados depois do merge, no commit `release: X.Y.Z` do Ḫprj. Registra o que mudou e o motivo.

## Não lançado

**CI de pull request (`.github/workflows/ci.yml`).** Até aqui o único workflow era o de deploy, disparado só por tag `v*`: testes e build só rodavam na hora de deployar, nunca num PR. O novo workflow roda em `pull_request` e em `push` para `main`, sem secrets e sem acesso ao Supabase: Vitest e `npm run build` (typecheck + build) do app, `deno test` das Edge Functions e `deno check` de cada `supabase/functions/*/index.ts`. Cancela runs antigos do mesmo ref. As actions usam os mesmos SHAs pinados do `deploy.yml`. Verificação: os mesmos comandos rodados localmente (todos passam) e a sintaxe do YAML; que o workflow dispara e passa no GitHub só se prova rodando lá (ver o PR).
