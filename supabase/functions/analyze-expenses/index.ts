// Scheduled analysis worker: turns a period of expenses into a stored report
// and decides whether it is worth interrupting the user.
//
// Two modes, both authenticated by the same x-worker-secret header used by
// process-receipts:
//   {"mode":"weekly"}    → analyses the previous ISO week (or an explicit
//                          period_start/period_end) and stores one report
//   {"mode":"followups"} → runs every due scheduled_analyses row, each with
//                          the prompt a previous report wrote for it
//   {"mode":"tagging"}   → applies approved behavior_tags to the expenses of a
//                          window (default: last 28 days; accepts
//                          period_start/period_end for a backfill). The weekly
//                          mode also runs it, after the report is stored
//
// The model never queries the database: get_analysis_context pre-aggregates
// the period and the whole context goes in a single request, with no
// tool-calling loop. See docs/automacoes-futuras.md.
//
// Deploy: supabase functions deploy analyze-expenses --no-verify-jwt
// Scheduling: pg_cron + pg_net (see README.md).

import { createClient } from "npm:@supabase/supabase-js@2";
import { authorizeWorker } from "../_shared/worker_secret.ts";
import {
  ANALYSIS_SCHEMA,
  type AnalysisResult,
  buildPrompt,
  followUpsFrom,
  isRetryableStatus,
  notificationMessage,
  parseAnalysis,
  type Period,
  previousIsoWeek,
  taxonomyCandidatesFrom,
} from "./analysis.ts";
import {
  buildTaggingPrompt,
  DEFAULT_TAGGING_MAX_WINDOW_DAYS,
  chunk,
  fetchAllPages,
  parsePositiveInt,
  parseTaggingResult,
  resolveTaggingWindow,
  runBatches,
  type TaggableExpense,
  type TaggableTag,
  TAGGING_SCHEMA,
  TaggingWindowError,
  taggingHttpStatus,
} from "./tagging.ts";

/** Below PostgREST's 1000-row cap, so every page comes back full. */
const EXPENSE_PAGE_SIZE = 500;

const BOT_TOKEN = Deno.env.get("TELEGRAM_BOT_TOKEN")!;
const CHAT_ID = Deno.env.get("TELEGRAM_ALLOWED_CHAT_IDS")!.split(",")[0].trim();
const MAX_FOLLOWUPS = Number(Deno.env.get("ANALYSIS_MAX_FOLLOWUPS") ?? "3");
const MAX_RETRIES = Number(Deno.env.get("ANALYSIS_MAX_RETRIES") ?? "3");
const TAGGING_BATCH_SIZE = parsePositiveInt(Deno.env.get("ANALYSIS_TAGGING_BATCH"), 40, "ANALYSIS_TAGGING_BATCH");
const TAGGING_WINDOW_DAYS = parsePositiveInt(
  Deno.env.get("ANALYSIS_TAGGING_WINDOW_DAYS"),
  28,
  "ANALYSIS_TAGGING_WINDOW_DAYS",
);
const TAGGING_MAX_WINDOW_DAYS = parsePositiveInt(
  Deno.env.get("ANALYSIS_TAGGING_MAX_WINDOW_DAYS"),
  DEFAULT_TAGGING_MAX_WINDOW_DAYS,
  "ANALYSIS_TAGGING_MAX_WINDOW_DAYS",
);
const TAGGING_MAX_CONSECUTIVE_FAILURES = parsePositiveInt(
  Deno.env.get("ANALYSIS_TAGGING_MAX_CONSECUTIVE_FAILURES"),
  3,
  "ANALYSIS_TAGGING_MAX_CONSECUTIVE_FAILURES",
);

const supabase = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
);

const TG_API = `https://api.telegram.org/bot${BOT_TOKEN}`;

// Both providers speak the OpenAI Chat Completions protocol, so one code path
// serves either. Gemini is the default because its free tier already backs
// process-receipts — Kimi is paid and adds a second destination for financial
// data, so it stays opt-in.
interface Provider {
  baseUrl: string;
  apiKey: string;
  model: string;
}

function resolveProvider(): Provider {
  const name = (Deno.env.get("ANALYSIS_PROVIDER") ?? "gemini").toLowerCase();
  const model = Deno.env.get("ANALYSIS_MODEL");

  if (name === "kimi") {
    return {
      baseUrl: "https://api.moonshot.ai/v1",
      apiKey: Deno.env.get("KIMI_API_KEY")!,
      model: model ?? "kimi-k2.6",
    };
  }
  if (name !== "gemini") {
    throw new Error(`unknown ANALYSIS_PROVIDER: ${name}`);
  }
  return {
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    apiKey: Deno.env.get("GEMINI_API_KEY")!,
    model: model ?? "gemini-3.6-flash",
  };
}

async function tg(method: string, payload: Record<string, unknown>) {
  const res = await fetch(`${TG_API}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  return await res.json();
}

// A weekly report only gets one scheduled shot, so a transient upstream blip
// must not cost the whole week. Retries stay short: the function has a wall
// clock, and a provider that is still down after a few seconds will be
// retried by the next cron tick anyway.
async function callModel<T>(
  provider: Provider,
  prompt: string,
  schemaName: string,
  schema: object,
  parse: (content: string) => T,
): Promise<T> {
  let lastError = "";

  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    if (attempt > 0) {
      await new Promise((r) => setTimeout(r, 2000 * Math.pow(3, attempt - 1)));
    }

    const res = await fetch(`${provider.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${provider.apiKey}`,
      },
      body: JSON.stringify({
        model: provider.model,
        messages: [{ role: "user", content: prompt }],
        response_format: {
          type: "json_schema",
          json_schema: { name: schemaName, schema, strict: true },
        },
      }),
    });

    if (res.ok) {
      const body = await res.json();
      const content = body?.choices?.[0]?.message?.content;
      if (typeof content !== "string") {
        throw new Error(`analysis model returned no content: ${JSON.stringify(body)}`);
      }
      return parse(content);
    }

    lastError = `HTTP ${res.status}: ${await res.text()}`;
    if (!isRetryableStatus(res.status)) break;
    console.warn(`analysis model attempt ${attempt + 1} failed: ${lastError}`);
  }

  throw new Error(`analysis model ${lastError}`);
}

function runModel(provider: Provider, prompt: string): Promise<AnalysisResult> {
  return callModel(provider, prompt, "analysis", ANALYSIS_SCHEMA, parseAnalysis);
}

async function fetchContext(period: Period): Promise<unknown> {
  const { data, error } = await supabase.rpc("get_analysis_context", {
    p_period_start: period.start,
    p_period_end: period.end,
  });
  if (error) throw new Error(`get_analysis_context failed: ${error.message}`);
  return data;
}

async function storeReport(
  period: Period,
  reportType: "weekly" | "followup",
  result: AnalysisResult,
  provider: Provider,
): Promise<string> {
  const row = {
    period_start: period.start,
    period_end: period.end,
    report_type: reportType,
    headline: result.headline,
    changes: result.changes,
    consistencies: result.consistencies,
    taxonomy_notes: result.taxonomy_notes,
    forward_looking: result.forward_looking,
    full_content: result.full_content,
    notification_decision: result.notification_decision,
    model_notes: result.model_notes,
    model_used: `${provider.model}`,
  };

  // A weekly period is unique, so a re-run of the same week overwrites its
  // report instead of stacking duplicates; follow-ups are always new rows.
  // The uniqueness is enforced by a *partial* index (report_type = 'weekly'),
  // which PostgREST cannot express as an ON CONFLICT target — hence the
  // explicit lookup rather than an upsert.
  if (reportType === "weekly") {
    const { data: existing } = await supabase
      .from("reports")
      .select("id")
      .eq("report_type", "weekly")
      .eq("period_start", period.start)
      .eq("period_end", period.end)
      .maybeSingle();

    if (existing) {
      const { error } = await supabase
        .from("reports")
        .update(row)
        .eq("id", existing.id);
      if (error) throw new Error(`report update failed: ${error.message}`);
      return existing.id;
    }
  }

  const { data, error } = await supabase
    .from("reports")
    .insert(row)
    .select("id")
    .single();
  if (error) throw new Error(`report insert failed: ${error.message}`);
  return data.id;
}

async function scheduleFollowUps(
  result: AnalysisResult,
  sourceReportId: string,
  now: Date,
): Promise<number> {
  // Re-running a weekly period updates its report rather than creating a new
  // one, so the follow-ups it had asked for must be replaced too — otherwise
  // every re-run stacks another copy of the same questions on the queue.
  // Only still-pending rows are cleared: one that already ran produced a
  // report of its own and is history.
  const { error: clearError } = await supabase
    .from("scheduled_analyses")
    .delete()
    .eq("source_report_id", sourceReportId)
    .eq("status", "pending");
  if (clearError) {
    throw new Error(`clearing stale follow-ups failed: ${clearError.message}`);
  }

  const followUps = followUpsFrom(result, now).slice(0, MAX_FOLLOWUPS);
  if (followUps.length === 0) return 0;

  const { error } = await supabase.from("scheduled_analyses").insert(
    followUps.map((f) => ({ ...f, source_report_id: sourceReportId })),
  );
  if (error) throw new Error(`scheduled_analyses insert failed: ${error.message}`);
  return followUps.length;
}

/**
 * Promotes taxonomy_notes into behavior_tags/categories candidates. Mirrors
 * scheduleFollowUps: a re-run of the same week must not stack duplicate
 * candidates, so the ones this report produced last time (still unreviewed)
 * are cleared before inserting the current set. A slug already present in
 * either table — approved, rejected, or still pending from another report —
 * is skipped: a reviewed candidate must not reappear.
 */
async function promoteTaxonomyCandidates(
  result: AnalysisResult,
  sourceReportId: string,
): Promise<number> {
  const { error: clearTagsError } = await supabase
    .from("behavior_tags")
    .delete()
    .eq("source_report_id", sourceReportId)
    .eq("status", "candidate");
  if (clearTagsError) {
    throw new Error(`clearing stale behavior_tag candidates failed: ${clearTagsError.message}`);
  }

  const { error: clearCategoriesError } = await supabase
    .from("categories")
    .delete()
    .eq("source_report_id", sourceReportId)
    .eq("status", "candidate");
  if (clearCategoriesError) {
    throw new Error(`clearing stale category candidates failed: ${clearCategoriesError.message}`);
  }

  const candidates = taxonomyCandidatesFrom(result, sourceReportId);
  if (candidates.length === 0) return 0;

  const { data: existingTags } = await supabase.from("behavior_tags").select("slug");
  const { data: existingCategories } = await supabase.from("categories").select("name, slug");
  const existingSlugs = new Set([
    ...(existingTags ?? []).map((r: { slug: string }) => r.slug),
    ...(existingCategories ?? []).map((r: { slug: string }) => r.slug),
  ]);

  const newTags = candidates.filter((c) => c.kind === "behavior_tag" && !existingSlugs.has(c.slug));
  const newCategories = candidates.filter((c) => c.kind === "category" && !existingSlugs.has(c.slug));

  let promoted = 0;

  if (newTags.length > 0) {
    const { error } = await supabase.from("behavior_tags").insert(
      newTags.map((c) => ({
        name: c.name,
        slug: c.slug,
        description: c.description,
        trigger_pattern: c.kind === "behavior_tag" ? c.trigger_pattern : null,
        example_items: c.kind === "behavior_tag" ? c.example_items : [],
        source_report_id: sourceReportId,
      })),
    );
    if (error) throw new Error(`behavior_tags insert failed: ${error.message}`);
    promoted += newTags.length;
  }

  if (newCategories.length > 0) {
    // parent_category is a name the model wrote in prose, not a stable id —
    // resolved against the live table here, once, rather than in the pure
    // (and therefore DB-less) taxonomyCandidatesFrom. No match just means no
    // parent, not a failure: a candidate category is still useful unparented.
    const rows = await Promise.all(newCategories.map(async (c) => {
      const parentName = c.kind === "category" ? c.parent_category_name : null;
      let parent_id: string | null = null;
      if (parentName) {
        const { data: parent } = await supabase
          .from("categories")
          .select("id")
          .eq("name", parentName)
          .maybeSingle();
        parent_id = parent?.id ?? null;
      }
      return {
        name: c.name,
        slug: c.slug,
        description: c.description,
        status: "candidate",
        source_report_id: sourceReportId,
        parent_id,
      };
    }));
    const { error } = await supabase.from("categories").insert(rows);
    if (error) throw new Error(`categories insert failed: ${error.message}`);
    promoted += newCategories.length;
  }

  return promoted;
}

interface ExpenseRow {
  id: string;
  transaction_time: string;
  merchant: string | null;
  amount: number;
  notes: string | null;
  categories: { name: string } | null;
  expense_items: { description: string }[] | null;
}

interface TaggingSummary {
  tags: number;
  expenses: number;
  /** Matches sent to the upsert; already-existing pairs are ignored, so rows actually written can be fewer. */
  matched: number;
  batches: number;
  succeeded_batches: number;
  failed_batches: number;
  /** True when the loop stopped early after repeated consecutive failures. */
  aborted: boolean;
  /** Batches left unprocessed by an abort. */
  skipped_batches: number;
  first_error: string | null;
}

/**
 * Applies approved behavior tags to the expenses of a window. Re-running a
 * window is harmless: a (expense, tag) pair that already exists is left
 * untouched (ignoreDuplicates), so neither a repeat nor a later manual
 * correction of confidence/reasoning is overwritten. The cost of that is that
 * deleting a wrong row by hand lets the next run re-propose it.
 */
async function tagExpenses(
  windowStart: string,
  windowEnd: string,
  provider: Provider,
): Promise<TaggingSummary> {
  const { data: tagRows, error: tagError } = await supabase
    .from("behavior_tags")
    .select("id, slug, name, description, trigger_pattern, example_items")
    .eq("status", "approved");
  if (tagError) throw new Error(`approved tags query failed: ${tagError.message}`);

  const tags = (tagRows ?? []) as (TaggableTag & { id: string })[];
  if (tags.length === 0) {
    return {
      tags: 0,
      expenses: 0,
      matched: 0,
      batches: 0,
      succeeded_batches: 0,
      failed_batches: 0,
      aborted: false,
      skipped_batches: 0,
      first_error: null,
    };
  }
  const tagIdBySlug = new Map(tags.map((t) => [t.slug, t.id]));

  const windowUpper = new Date(Date.parse(`${windowEnd}T00:00:00Z`) + 86_400_000).toISOString();
  const expenseRows = await fetchAllPages<ExpenseRow>(
    (from, to) =>
      supabase
        .from("expenses")
        .select(
          "id, transaction_time, merchant, amount, notes, categories(name), expense_items(description)",
        )
        .gte("transaction_time", `${windowStart}T00:00:00Z`)
        .lt("transaction_time", windowUpper)
        .order("transaction_time")
        .order("id")
        .range(from, to) as unknown as PromiseLike<
          { data: ExpenseRow[] | null; error: { message: string } | null }
        >,
    EXPENSE_PAGE_SIZE,
  );

  const expenses: TaggableExpense[] = expenseRows.map((e) => ({
    id: e.id,
    transaction_time: e.transaction_time,
    merchant: e.merchant,
    amount: e.amount,
    category: e.categories?.name ?? null,
    notes: e.notes,
    items: (e.expense_items ?? []).map((i) => i.description),
  }));

  // A failing batch (model/network error, invalid JSON, upsert error) is
  // counted and skipped so it cannot starve the batches after it.
  const batches = chunk(expenses, TAGGING_BATCH_SIZE);
  const outcome = await runBatches(batches, async (batch) => {
    const matches = await callModel(
      provider,
      buildTaggingPrompt(tags, batch),
      "tagging",
      TAGGING_SCHEMA,
      (content) => parseTaggingResult(content, tagIdBySlug, new Set(batch.map((e) => e.id))),
    );
    if (matches.length === 0) return 0;

    const { error } = await supabase
      .from("expense_behavior_tags")
      .upsert(matches, { onConflict: "expense_id,behavior_tag_id", ignoreDuplicates: true });
    if (error) throw new Error(`expense_behavior_tags upsert failed: ${error.message}`);
    return matches.length;
  }, TAGGING_MAX_CONSECUTIVE_FAILURES);

  return {
    tags: tags.length,
    expenses: expenses.length,
    matched: outcome.results.reduce((sum, n) => sum + n, 0),
    batches: batches.length,
    succeeded_batches: outcome.results.length,
    failed_batches: outcome.failed,
    aborted: outcome.aborted,
    skipped_batches: outcome.skipped,
    first_error: outcome.firstError,
  };
}

async function notify(result: AnalysisResult, period: Period): Promise<boolean> {
  const text = notificationMessage(result, period);
  if (!text) return false;
  await tg("sendMessage", { chat_id: CHAT_ID, text });
  return true;
}

async function runAnalysis(
  period: Period,
  reportType: "weekly" | "followup",
  provider: Provider,
  customPrompt: string | null,
  now: Date,
) {
  const context = await fetchContext(period);
  const result = await runModel(provider, buildPrompt(context, customPrompt));
  const reportId = await storeReport(period, reportType, result, provider);
  const scheduled = await scheduleFollowUps(result, reportId, now);
  const promoted = await promoteTaxonomyCandidates(result, reportId);
  const notified = await notify(result, period);
  return { reportId, decision: result.notification_decision, scheduled, promoted, notified };
}

interface ScheduledRow {
  id: string;
  run_at: string;
  prompt: string;
}

async function runDueFollowUps(provider: Provider, now: Date) {
  const { data, error } = await supabase
    .from("scheduled_analyses")
    .select("id, run_at, prompt")
    .eq("status", "pending")
    .lte("run_at", now.toISOString())
    .order("run_at")
    .limit(MAX_FOLLOWUPS);
  if (error) throw new Error(`due follow-ups query failed: ${error.message}`);

  const result = { ran: 0, failed: 0, notified: 0 };

  for (const row of (data ?? []) as ScheduledRow[]) {
    // A follow-up looks back over the four weeks up to today: the question it
    // answers was written about a trend, not about one specific week.
    const period: Period = {
      start: new Date(now.getTime() - 28 * 86_400_000).toISOString().slice(0, 10),
      end: now.toISOString().slice(0, 10),
    };

    try {
      const outcome = await runAnalysis(period, "followup", provider, row.prompt, now);
      await supabase
        .from("scheduled_analyses")
        .update({ status: "completed", report_id: outcome.reportId })
        .eq("id", row.id);
      result.ran++;
      if (outcome.notified) result.notified++;
    } catch (err) {
      console.error(`follow-up ${row.id} failed:`, err);
      await supabase
        .from("scheduled_analyses")
        .update({ status: "error", error_message: String(err).slice(0, 500) })
        .eq("id", row.id);
      result.failed++;
    }
  }

  return result;
}

Deno.serve(async (req) => {
  const denied = await authorizeWorker(req, supabase);
  if (denied) return denied;

  const body = await req.json().catch(() => ({})) as {
    mode?: string;
    period_start?: string;
    period_end?: string;
  };
  const now = new Date();

  try {
    const provider = resolveProvider();

    if (body.mode === "followups") {
      return Response.json(await runDueFollowUps(provider, now));
    }

    if (body.mode === "tagging") {
      let start: string;
      let end: string;
      try {
        ({ start, end } = resolveTaggingWindow(
          body.period_start,
          body.period_end,
          now,
          TAGGING_WINDOW_DAYS,
          TAGGING_MAX_WINDOW_DAYS,
        ));
      } catch (err) {
        if (err instanceof TaggingWindowError) {
          return Response.json({ error: err.message }, { status: 400 });
        }
        throw err;
      }
      const summary = await tagExpenses(start, end, provider);
      return Response.json({ window: { start, end }, ...summary }, { status: taggingHttpStatus(summary) });
    }

    const period: Period = body.period_start && body.period_end
      ? { start: body.period_start, end: body.period_end }
      : previousIsoWeek(now);

    const outcome = await runAnalysis(period, "weekly", provider, null, now);

    // Tagging is a bonus step: a failure here must not turn a stored,
    // already-notified weekly report into a 500 the cron would retry.
    let tagging: unknown;
    try {
      const windowStart = new Date(Date.parse(`${period.end}T00:00:00Z`) - TAGGING_WINDOW_DAYS * 86_400_000)
        .toISOString().slice(0, 10);
      tagging = await tagExpenses(windowStart, period.end, provider);
    } catch (err) {
      console.error("tagging failed:", err);
      tagging = { error: String(err) };
    }
    return Response.json({ period, ...outcome, tagging });
  } catch (err) {
    console.error("analysis failed:", err);
    return Response.json({ error: String(err) }, { status: 500 });
  }
});
