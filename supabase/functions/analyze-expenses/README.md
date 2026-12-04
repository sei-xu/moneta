# analyze-expenses — Worker de análise e relatórios

Edge Function agendada que transforma um período de gastos em um relatório armazenado em `reports` e decide, sozinha, se aquilo vale interromper você no Telegram.

O modelo **nunca** consulta o banco: a RPC `get_analysis_context` pré-agrega o período (totais por categoria contra a média das 4 semanas anteriores, top merchants, split por forma de pagamento, saúde da fila) e tudo vai numa **única** requisição — sem loop de tool calling, sem superfície de SQL para validar. Desenho completo em [`docs/automacoes-futuras.md`](../../../docs/automacoes-futuras.md).

## Os modos

| Modo | Body | Quando roda | O que faz |
|---|---|---|---|
| `weekly` | `{"mode":"weekly"}` | Segundas, 12:00 UTC | Analisa a semana ISO que acabou de fechar e, depois de guardar o relatório, aplica as tags (ver abaixo) |
| `followups` | `{"mode":"followups"}` | De hora em hora | Roda cada linha vencida de `scheduled_analyses`, com o prompt que um relatório anterior escreveu |
| `tagging` | `{"mode":"tagging"}` | Manual (backfill) | Aplica as `behavior_tags` aprovadas às despesas dos últimos 28 dias; aceita `period_start`/`period_end` |

## Aplicação de tags às despesas

Depois que uma `behavior_tag` é aprovada (`/taxonomia` ou aba Taxonomia do app), o worker pede ao modelo que marque as despesas da janela que casam com o `trigger_pattern` e grava em `expense_behavior_tags` com `source='ai'`, `confidence` e `reasoning`. As despesas vão em lotes (`ANALYSIS_TAGGING_BATCH`, padrão 40) junto com todas as tags aprovadas.

- O que o modelo devolve é validado contra o que foi enviado: id de despesa ou slug inventado é descartado, e matches abaixo de 0,6 de confiança também (tag errada é pior que tag ausente).
- Reexecutar uma janela é inofensivo: um par (despesa, tag) que já existe não é sobrescrito. O contrário também vale: apagar à mão uma tag errada deixa o próximo run propô-la de novo.
- Falha na etapa de tags **não** derruba o relatório semanal: ele já foi gravado e notificado, e o erro aparece em `tagging.error` na resposta e nos logs.
- A janela do `weekly` são os `ANALYSIS_TAGGING_WINDOW_DAYS` (padrão 28) até o fim do período. Para marcar o histórico de uma tag recém-aprovada, rode `{"mode":"tagging","period_start":"…","period_end":"…"}`.

- **Paginação:** as despesas da janela são lidas em páginas de 500 (ordenadas por `transaction_time`, `id`), porque o PostgREST corta qualquer consulta em 1000 linhas. Janelas maiores que isso são cobertas por inteiro.
- **Lotes com falha:** um lote que falha (erro de rede/5xx esgotando os retries, JSON inválido do modelo, erro no upsert) é contado e pulado; os demais seguem. A resposta traz `failed_batches` e `first_error` (mensagem do primeiro erro). Os lotes com falha não são retentados sozinhos: reexecute a janela, o que é inofensivo. Depois de `ANALYSIS_TAGGING_MAX_CONSECUTIVE_FAILURES` (padrão 3) falhas **seguidas** o laço aborta (provável 429 ou chave inválida; cada lote extra só gastaria retries com backoff): a resposta traz `aborted: true` e `skipped_batches` com quantos lotes ficaram sem processar. A resposta também traz `batches` e `succeeded_batches`.
- **Status HTTP do modo `tagging`:** `502` (com o mesmo corpo: `failed_batches`, `first_error`, `matched: 0`) quando houve lotes e **todos** falharam; `200` se ao menos um lote teve sucesso (falha parcial aparece em `failed_batches`) ou se não havia tag aprovada/despesa na janela. No modo `weekly` a resposta continua `200` mesmo com falha de tagging, porque o relatório já foi gravado; o erro fica em `tagging`.
- **`matched`:** conta os matches enviados ao upsert, não as linhas realmente inseridas. Pares que já existiam são ignorados (`ignoreDuplicates`), então numa reexecução `matched` pode ser maior que o número de linhas novas.
- **Datas e teto do modo `tagging`:** `period_start`/`period_end` precisam ser `YYYY-MM-DD` e datas reais, com `period_start <= period_end` e no máximo `ANALYSIS_TAGGING_MAX_WINDOW_DAYS` (padrão 90) dias entre eles; senão a resposta é `400` com a mensagem do problema. O teto existe porque os lotes rodam em série dentro de uma única invocação, que tem limite de tempo. **Como fatiar um backfill:** chame uma vez por faixa consecutiva, por exemplo `2026-01-01..2026-03-31`, depois `2026-04-01..2026-06-30` e assim por diante (as faixas podem se tocar ou se sobrepor; pares já gravados são ignorados). Se uma chamada ainda estourar o limite de tempo, o progresso dos lotes já concluídos fica gravado: reduza a faixa e repita. Se só um dos limites vem, o outro é derivado (fim = hoje; início = fim menos a janela).
- **Privacidade:** o prompt de tagging envia ao provedor do modelo (Gemini free tier por padrão) o merchant, o valor, o horário, o texto livre `notes` e a descrição dos itens de cada despesa da janela. No free tier do Gemini, o Google pode usar esses dados para melhorar seus produtos; não use o modo com `ANALYSIS_PROVIDER` gratuito se isso for um problema.

Para reprocessar um período específico, passe as datas: `{"mode":"weekly","period_start":"2026-09-21","period_end":"2026-09-27"}`. O período semanal é único em `reports`, então **reprocessar sobrescreve** em vez de duplicar — um tick de cron repetido é inofensivo.

## Falhas do provedor

O relatório semanal tem uma única chance agendada, então um 503 passageiro não pode custar a semana inteira: em 429 ou 5xx o worker tenta de novo (`ANALYSIS_MAX_RETRIES`, backoff 2s e 6s). Erros de chamador — chave inválida, modelo inexistente, request malformado — falham igual na segunda tentativa, então não são retentados.

Isso não é hipotético: a primeira execução em produção levou 503 (`This model is currently experiencing high demand`) duas vezes seguidas antes do retry existir.

## A decisão de notificar

O próprio modelo devolve `notification_decision`, e é ela que governa o envio:

- **`silent`** — nada no período justifica interromper; o relatório fica salvo e nenhuma mensagem sai.
- **`report_ready`** — chega o headline e um convite para `/relatorio`.
- **`observation`** — urgente o suficiente para mandar o achado em si, não um ponteiro.

Itens de `forward_looking` que pedem `revisit_in_days` viram linhas em `scheduled_analyses` (no máximo `ANALYSIS_MAX_FOLLOWUPS` por relatório, padrão 3) e são consumidos pelo poll horário.

## Provedor do modelo

Gemini e Kimi falam o mesmo protocolo (OpenAI Chat Completions), então há um só caminho de código. O **default é Gemini**, pelo endpoint compatível `generativelanguage.googleapis.com/v1beta/openai` — é a chave de free tier que já roda o `process-receipts`, custo zero e nenhum destino novo para dados financeiros.

Kimi fica **opt-in**: é paga (~US$ 0,45–0,60 por milhão de tokens de entrada) e adiciona um segundo terceiro recebendo dados financeiros, o que o [`README`](../../../README.md) lista como restrição sob LGPD. Para trocar:

```sh
supabase secrets set ANALYSIS_PROVIDER=kimi KIMI_API_KEY=<chave do Moonshot>
```

| Secret | Default | Para quê |
|---|---|---|
| `ANALYSIS_PROVIDER` | `gemini` | `gemini` ou `kimi` |
| `ANALYSIS_MODEL` | `gemini-3.6-flash` / `kimi-k2.6` | Sobrescreve o modelo do provedor |
| `ANALYSIS_MAX_FOLLOWUPS` | `3` | Teto de follow-ups por relatório e por rodada de poll |
| `ANALYSIS_MAX_RETRIES` | `3` | Tentativas quando o provedor devolve 429/5xx (backoff 2s, 6s) |
| `ANALYSIS_TAGGING_BATCH` | `40` | Despesas por requisição na aplicação de tags |
| `ANALYSIS_TAGGING_WINDOW_DAYS` | `28` | Janela de despesas que cada run de tagging cobre |
| `ANALYSIS_TAGGING_MAX_WINDOW_DAYS` | `90` | Teto de dias entre `period_start` e `period_end` numa chamada `tagging` (acima disso: `400`) |
| `ANALYSIS_TAGGING_MAX_CONSECUTIVE_FAILURES` | `3` | Falhas seguidas de lote que abortam o laço de tagging |

As variáveis numéricas de tagging (`ANALYSIS_TAGGING_*`) são validadas na inicialização: um valor que não seja inteiro positivo cai no padrão e registra um `console.warn`.
| `GEMINI_API_KEY` / `KIMI_API_KEY` | — | Conforme o provedor |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_ALLOWED_CHAT_IDS` | — | Já definidos pelo `telegram-ingest` |

## Configuração

### 1. Migrações

No SQL Editor, em ordem:

- `20260930000001_create_reports_and_scheduled_analyses.sql` — tabelas `reports` e `scheduled_analyses` + enum `notification_decision_type`
- `20260930000002_create_analysis_context_function.sql` — a RPC de pré-agregação
- `20260930000003_schedule_analysis_jobs.sql` — os jobs de cron (**substitua `<project-ref>`**; o segredo vem do Vault, ver abaixo)

### 1b. O segredo compartilhado (Vault, fonte única)

O segredo que autentica as chamadas entre `pg_cron` e as Edge Functions vive **só no Vault**. Não existe secret `WORKER_SECRET` nas Edge Functions: elas leem o mesmo valor pela RPC `public.worker_secret()` (migração `20260930000004`), que só o `service_role` pode executar.

É de propósito. Enquanto havia duas cópias — uma no ambiente das functions, outra hardcodada no SQL do job — elas divergiram e o cron do `process-receipts` respondeu 401 em todo tick, sem ninguém notar. Com uma cópia só, não há o que dessincronizar.

```sql
-- definir
select vault.create_secret(
  '<valor>',
  'worker_secret',
  'Shared secret for pg_cron -> Edge Function calls'
);

-- rotacionar: um único update, nada mais a ajustar
select vault.update_secret(
  (select id from vault.secrets where name = 'worker_secret'),
  '<novo valor>'
);

-- ler de volta, se precisar
select decrypted_secret from vault.decrypted_secrets where name = 'worker_secret';
```

As functions cacheiam o valor por isolate, então uma rotação só alcança um isolate quente quando ele recicla — redeploy se precisar de efeito imediato.

### 2. Deploy

```sh
supabase functions deploy analyze-expenses --no-verify-jwt
```

`--no-verify-jwt` porque a autenticação é o header `x-worker-secret`, não o JWT do Supabase — mesmo padrão do `process-receipts`.

## Testar

Testes de unidade da lógica pura (períodos ISO, validação do JSON do modelo, roteamento de notificação, extração de follow-ups):

```sh
deno test supabase/functions/analyze-expenses/
```

Verificação do SQL (semeia, afirma e faz rollback — não deixa nada no banco):

```sh
supabase db query --linked -f supabase/tests/analysis_checks.sql
```

Ou cole o arquivo inteiro no SQL Editor. Uma execução limpa significa que todas as asserções passaram; uma falha aborta e imprime a mensagem.

Para validar num banco onde estas migrações ainda não foram aplicadas, concatene `20260930000001` e `20260930000002` antes do arquivo de checks dentro de **um único** `begin; ... rollback;` — o DDL também é revertido e o banco fica intacto. Foi assim que este script foi validado contra o schema real antes do primeiro deploy.

Fim a fim:

Como o segredo só existe no Vault, o disparo manual sai de dentro do banco — assim ele nunca passa pelo seu shell nem pelo histórico:

```sql
select net.http_post(
  url := 'https://<project-ref>.supabase.co/functions/v1/analyze-expenses',
  headers := jsonb_build_object(
    'x-worker-secret',
    (select decrypted_secret from vault.decrypted_secrets where name = 'worker_secret'),
    'Content-Type', 'application/json'
  ),
  body := '{"mode":"weekly"}'::jsonb,
  timeout_milliseconds := 170000
) as request_id;

-- a resposta chega de forma assíncrona:
select status_code, content from net._http_response where id = <request_id>;
```

Esperado: uma linha nova em `reports` e — conforme `notification_decision` — nenhuma mensagem, o headline com convite para `/relatorio`, ou a observação direta. Pelo bot, `/analisar` dispara o mesmo e `/relatorio` lê o último relatório.

Logs: `supabase functions logs analyze-expenses`.

## Dois jobs quebrados que esta migração corrige

Descobertos ao agendar a análise, inspecionando `net._http_response`: **todas** as respostas retidas eram 401.

1. **`process-receipts`** — o job tinha um segredo hardcodado que **não** correspondia ao implantado nas Edge Functions. Todo tick do cron levava 401, ou seja, o processamento agendado da fila nunca funcionou; ela só avançava quando você mandava `/processar` no bot (aí era function→function, os dois lados liam o mesmo env e sempre batiam). É a razão de o segredo ter virado fonte única no Vault.
2. **`notify-pending-review-daily`** — a migração `20260724000011` usava `current_setting('app.supabase_url')` e `current_setting('app.service_role_key')`, GUCs que nenhuma migração define. Na prática o job nem chegou a existir: só `process-receipts` aparecia em `cron.job`.

A `20260930000003` recria os quatro jobs lendo o segredo do Vault, o que elimina a classe inteira do problema — não há mais duas cópias do valor para divergirem.

Para conferir se os ticks estão de fato passando:

```sql
select status_code, count(*), max(created) from net._http_response group by status_code;
```
