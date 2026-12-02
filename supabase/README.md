# Migrações Supabase — Moneta

Migrações iniciais para permitir o registro manual de despesas antes do app ficar pronto.

## Como aplicar

No dashboard do Supabase, abra **SQL Editor** e execute os arquivos de `migrations/` **na ordem numérica**:

1. `20260718000001_create_payment_methods.sql`
2. `20260718000002_create_expenses_and_items.sql`
3. `20260718000003_create_pending_expenses.sql`
4. `20260718000004_create_receipts_bucket.sql`
5. `20260719000001_add_worker_support.sql`
6. `20260719000002_resolve_pending_expense.sql`

Alternativamente, com a [CLI do Supabase](https://supabase.com/docs/guides/local-development/cli/getting-started) instalada e o projeto linkado (`supabase link`), rode `supabase db push`.

Em produção, o caminho padrão é o workflow `.github/workflows/deploy.yml`: um push de tag `v*` aplica as migrations (`supabase db push`) e implanta as Edge Functions. Requer os secrets `SUPABASE_ACCESS_TOKEN`, `SUPABASE_PROJECT_REF` e `SUPABASE_DB_PASSWORD` e o Environment `production` (ver "Deploy" no `CLAUDE.md`). Os comandos manuais acima seguem válidos.

## O que é criado

- **`payment_methods`** — cartões/contas usados nas despesas.
- **`expenses`** — registro definitivo da despesa. `category_id` existe mas ainda **sem FK** (a constraint será adicionada quando a tabela `categories` for criada).
- **`expense_items`** — itens do recibo, com `on delete cascade` a partir de `expenses`.
- **`pending_expenses`** — entrada bruta (texto ou imagem) aguardando resolução; `status` inicia como `'pending'` (demais valores: `waiting_user`, `done`, `discarded`, `error`).
- **Bucket `receipts`** (Storage) — privado, limite de 10 MB por arquivo, aceita jpeg/png/webp/heic e PDF.
- **`resolve_pending_expense(uuid, jsonb, jsonb)`** — RPC transacional usada pelo pipeline para gravar `expenses` + `expense_items` e fechar a pendência.
- **`reports`** e **`scheduled_analyses`** — relatórios da análise agendada e os follow-ups que ela marca para si mesma.
- **`get_analysis_context(date, date)`** — pré-agrega o período para o prompt da análise.

## Testes

- `deno test supabase/functions/analyze-expenses/` — lógica pura do worker de análise.
- `tests/analysis_checks.sql` — verificação do SQL da análise; cole inteiro no SQL Editor (semeia, afirma e faz rollback).

## Edge Functions

- **`telegram-ingest`** — bot do Telegram: ingestão de recibos no bucket + `pending_expenses`, e tratamento das respostas às perguntas do worker. Setup em `functions/telegram-ingest/README.md`.
- **`process-receipts`** — worker agendado (pg_cron) que processa a fila com o Gemini e grava as despesas. Setup em `functions/process-receipts/README.md`.
- **`analyze-expenses`** — worker agendado (pg_cron) que analisa um período e grava um relatório em `reports`, decidindo sozinho se notifica no Telegram. Setup em `functions/analyze-expenses/README.md`.
- **`notify-pending-review`** — lembrete diário de pendências sem revisão.

## Acesso e RLS

Todas as tabelas têm **RLS habilitado sem nenhuma policy** — ou seja, só são acessíveis via SQL Editor, `service_role` key ou dashboard. O bucket `receipts` é privado e também não tem policies de Storage. Isso é intencional para a fase de registro manual; quando o app tiver autenticação, as policies adequadas serão adicionadas.

Para registrar manualmente agora: use o **Table Editor** do dashboard (ou o SQL Editor) para inserir linhas, e faça upload das imagens de recibos pela aba **Storage → receipts**.
