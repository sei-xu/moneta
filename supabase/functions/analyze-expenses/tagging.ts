// Pure logic behind applying approved behavior tags to expenses: the prompt,
// the JSON schema the model answers with, and the validation of its answer.
// Like analysis.ts, nothing here touches the network or the environment.

export interface TaggableTag {
  slug: string;
  name: string;
  description: string | null;
  trigger_pattern: string | null;
  example_items: unknown;
}

export interface TaggableExpense {
  id: string;
  transaction_time: string;
  merchant: string | null;
  amount: number;
  category: string | null;
  notes: string | null;
  items: string[];
}

export interface TagMatch {
  expense_id: string;
  behavior_tag_id: string;
  confidence: number;
  reasoning: string;
  source: "ai";
}

/** Below this the model is guessing; a wrong tag is worse than a missing one. */
export const MIN_TAG_CONFIDENCE = 0.6;

export const TAGGING_SCHEMA = {
  type: "object",
  properties: {
    matches: {
      type: "array",
      items: {
        type: "object",
        properties: {
          expense_id: { type: "string" },
          tag_slug: { type: "string" },
          confidence: { type: "number" },
          reasoning: { type: "string" },
        },
        required: ["expense_id", "tag_slug", "confidence", "reasoning"],
        additionalProperties: false,
      },
    },
  },
  required: ["matches"],
  additionalProperties: false,
} as const;

export function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export function buildTaggingPrompt(
  tags: TaggableTag[],
  expenses: TaggableExpense[],
): string {
  const tagList = tags.map((t) => ({
    slug: t.slug,
    name: t.name,
    description: t.description,
    trigger_pattern: t.trigger_pattern,
    example_items: t.example_items,
  }));

  return [
    "Você é a Monēta. Abaixo estão tags comportamentais já aprovadas pelo usuário e uma lista de despesas.",
    "Para cada despesa que claramente se encaixa no trigger_pattern de uma tag, devolva um match. Uma despesa pode ter várias tags ou nenhuma.",
    "Regras: use apenas os slugs e os ids fornecidos; não invente tags; em `reasoning`, cite em uma frase o que na despesa (merchant, itens, valor, horário) justifica a tag; `confidence` vai de 0 a 1 — na dúvida, não devolva o match.",
    `Tags:\n${JSON.stringify(tagList, null, 2)}`,
    `Despesas:\n${JSON.stringify(expenses, null, 2)}`,
  ].join("\n\n");
}

/**
 * Validates the model's answer against what was actually sent. A hallucinated
 * expense id or tag slug is dropped rather than failing the batch — the rest
 * of the answer is still good — and a pair the model repeats keeps its
 * highest-confidence entry.
 */
export function parseTaggingResult(
  raw: string,
  tagIdBySlug: Map<string, string>,
  expenseIds: Set<string>,
  minConfidence = MIN_TAG_CONFIDENCE,
): TagMatch[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("tagging model returned invalid JSON");
  }

  const matches = (parsed as { matches?: unknown })?.matches;
  if (!Array.isArray(matches)) throw new Error("tagging answer has no matches array");

  const best = new Map<string, TagMatch>();
  for (const m of matches) {
    if (typeof m !== "object" || m === null) continue;
    const { expense_id, tag_slug, confidence, reasoning } = m as Record<string, unknown>;
    if (typeof expense_id !== "string" || !expenseIds.has(expense_id)) continue;
    if (typeof tag_slug !== "string") continue;
    const tagId = tagIdBySlug.get(tag_slug);
    if (!tagId) continue;
    if (typeof confidence !== "number" || !Number.isFinite(confidence)) continue;
    const clamped = Math.min(1, Math.max(0, confidence));
    if (clamped < minConfidence) continue;

    const key = `${expense_id}:${tagId}`;
    const existing = best.get(key);
    if (existing && existing.confidence >= clamped) continue;
    best.set(key, {
      expense_id,
      behavior_tag_id: tagId,
      confidence: clamped,
      reasoning: typeof reasoning === "string" ? reasoning : "",
      source: "ai",
    });
  }
  return [...best.values()];
}

export class TaggingWindowError extends Error {}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function parseIsoDate(value: unknown, field: string): string {
  if (typeof value !== "string" || !ISO_DATE.test(value)) {
    throw new TaggingWindowError(`${field} must be a YYYY-MM-DD date`);
  }
  const ms = Date.parse(`${value}T00:00:00Z`);
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== value) {
    throw new TaggingWindowError(`${field} is not a real calendar date: ${value}`);
  }
  return value;
}

export const DEFAULT_TAGGING_MAX_WINDOW_DAYS = 90;

/**
 * Reads a positive-integer setting. A missing value uses the fallback
 * silently; a present but invalid one (NaN, zero, negative, fractional) uses
 * the fallback and warns, so a typo in an env var cannot turn into a 500 or
 * an unbounded loop.
 */
export function parsePositiveInt(
  raw: string | undefined,
  fallback: number,
  name: string,
  warn: (message: string) => void = console.warn,
): number {
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (raw.trim() === "" || !Number.isInteger(n) || n < 1) {
    warn(`${name}=${JSON.stringify(raw)} is not a positive integer; using ${fallback}`);
    return fallback;
  }
  return n;
}

/**
 * Resolves the tagging window from the request body. Missing bounds default
 * to today and `windowDays` before the end; anything supplied must be a real
 * YYYY-MM-DD date with start <= end and at most `maxWindowDays` between them,
 * otherwise it throws TaggingWindowError. The cap exists because batches run
 * in series inside one Edge Function invocation, which has a wall-clock limit.
 */
export function resolveTaggingWindow(
  periodStart: unknown,
  periodEnd: unknown,
  now: Date,
  windowDays: number,
  maxWindowDays = DEFAULT_TAGGING_MAX_WINDOW_DAYS,
): { start: string; end: string } {
  const end = periodEnd === undefined
    ? now.toISOString().slice(0, 10)
    : parseIsoDate(periodEnd, "period_end");
  const start = periodStart === undefined
    ? new Date(Date.parse(`${end}T00:00:00Z`) - windowDays * 86_400_000).toISOString().slice(0, 10)
    : parseIsoDate(periodStart, "period_start");
  if (start > end) {
    throw new TaggingWindowError(`period_start (${start}) must not be after period_end (${end})`);
  }
  const days = (Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / 86_400_000;
  if (days > maxWindowDays) {
    throw new TaggingWindowError(
      `window ${start}..${end} spans ${days} days but at most ${maxWindowDays} are allowed per call; ` +
        `slice the window into consecutive ranges and call once per range`,
    );
  }
  return { start, end };
}

/**
 * HTTP status for a direct `tagging` call: 502 when batches were attempted
 * and every one failed (nothing was tagged and the cause is upstream), 200
 * otherwise — including partial success, which the body reports.
 */
export function taggingHttpStatus(
  s: { batches: number; succeeded_batches: number; failed_batches: number },
): 200 | 502 {
  return s.batches > 0 && s.failed_batches > 0 && s.succeeded_batches === 0 ? 502 : 200;
}

/**
 * Reads every row of a query that PostgREST would otherwise cut at its row
 * cap. `fetchPage` receives an inclusive [from, to] range; a short page ends
 * the walk. The query must use a stable ordering or pages can overlap.
 */
export async function fetchAllPages<T>(
  fetchPage: (
    from: number,
    to: number,
  ) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>,
  pageSize: number,
): Promise<T[]> {
  const all: T[] = [];
  for (let from = 0;; from += pageSize) {
    const { data, error } = await fetchPage(from, from + pageSize - 1);
    if (error) throw new Error(`page starting at ${from} failed: ${error.message}`);
    const page = data ?? [];
    all.push(...page);
    if (page.length < pageSize) return all;
  }
}

/**
 * Runs every batch, isolating failures so one bad batch does not stop the
 * rest. After `maxConsecutiveFailures` failures in a row the loop aborts:
 * that pattern means a systemic fault (429, bad key) and each further batch
 * would only burn retries with backoff. `skipped` counts the batches left
 * unprocessed by an abort.
 */
export async function runBatches<B, R>(
  batches: B[],
  run: (batch: B) => Promise<R>,
  maxConsecutiveFailures = Infinity,
): Promise<
  { results: R[]; failed: number; firstError: string | null; aborted: boolean; skipped: number }
> {
  const results: R[] = [];
  let failed = 0;
  let consecutive = 0;
  let firstError: string | null = null;
  for (let i = 0; i < batches.length; i++) {
    try {
      results.push(await run(batches[i]));
      consecutive = 0;
    } catch (err) {
      failed++;
      consecutive++;
      firstError ??= err instanceof Error ? err.message : String(err);
      console.error("tagging batch failed:", err);
      if (consecutive >= maxConsecutiveFailures && i < batches.length - 1) {
        return { results, failed, firstError, aborted: true, skipped: batches.length - 1 - i };
      }
    }
  }
  return { results, failed, firstError, aborted: false, skipped: 0 };
}
