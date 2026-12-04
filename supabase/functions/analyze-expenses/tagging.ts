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

export interface TaggableItem {
  description: string;
  quantity: number | null;
  unit_price: number | null;
  total: number | null;
}

export interface TaggableExpense {
  id: string;
  transaction_time: string;
  merchant: string | null;
  amount: number;
  category: string | null;
  notes: string | null;
  /** At most MAX_ITEMS_PER_EXPENSE entries; `items_count` is the real number. */
  items: TaggableItem[];
  items_count: number;
  items_truncated: boolean;
}

/** One `expenses` row as PostgREST returns it with the embeds used by tagging. */
export interface ExpenseRow {
  id: string;
  transaction_time: string;
  merchant: string | null;
  amount: number | string;
  notes: string | null;
  categories: { name: string } | null;
  expense_items:
    | {
      description: string;
      quantity: number | string | null;
      unit_price: number | string | null;
      total: number | string | null;
    }[]
    | null;
}

/** Keeps a receipt with hundreds of lines from blowing up a 40-expense prompt. */
export const MAX_ITEMS_PER_EXPENSE = 50;

/** PostgREST may serialise `numeric` as a number or as a string; anything unusable becomes null. */
export function toNumeric(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/**
 * Returns null when `amount` is not numeric: tagging such an expense as R$ 0
 * would hand the model a false value, so the caller skips it instead.
 */
export function toTaggableExpense(row: ExpenseRow): TaggableExpense | null {
  const amount = toNumeric(row.amount);
  if (amount === null) return null;
  const all = row.expense_items ?? [];
  return {
    id: row.id,
    transaction_time: row.transaction_time,
    merchant: row.merchant,
    amount,
    category: row.categories?.name ?? null,
    notes: row.notes,
    items: all.slice(0, MAX_ITEMS_PER_EXPENSE).map((i) => ({
      description: i.description,
      quantity: toNumeric(i.quantity),
      unit_price: toNumeric(i.unit_price),
      total: toNumeric(i.total),
    })),
    items_count: all.length,
    items_truncated: all.length > MAX_ITEMS_PER_EXPENSE,
  };
}

/** Maps every row, skipping (and counting) those with an unreadable amount; logs only the id. */
export function toTaggableExpenses(
  rows: ExpenseRow[],
): { expenses: TaggableExpense[]; skipped: number } {
  const expenses: TaggableExpense[] = [];
  let skipped = 0;
  for (const row of rows) {
    const expense = toTaggableExpense(row);
    if (expense) {
      expenses.push(expense);
    } else {
      skipped++;
      console.warn(`tagging: skipping expense ${row.id}: amount is not numeric`);
    }
  }
  return { expenses, skipped };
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
    "Cada despesa traz `items`, com `description`, `quantity`, `unit_price` e `total` por item (qualquer um pode ser null). Para tags sobre compra em quantidade, volume ou itens repetidos, julgue pela `quantity` e pelo `total` dos itens, não só pelo valor total da despesa. `items_count` é o total real de itens; se `items_truncated` for true, só os primeiros itens foram enviados e você não viu a lista inteira — nesse caso seja conservador.",
    `Tags:\n${JSON.stringify(tagList, null, 2)}`,
    `Despesas:\n${JSON.stringify(expenses)}`,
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

/**
 * Resolves the tagging window from the request body. Missing bounds default
 * to today and `windowDays` before the end; anything supplied must be a real
 * YYYY-MM-DD date with start <= end, otherwise it throws TaggingWindowError.
 */
export function resolveTaggingWindow(
  periodStart: unknown,
  periodEnd: unknown,
  now: Date,
  windowDays: number,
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
  return { start, end };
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

/** Runs every batch, isolating failures so one bad batch does not stop the rest. */
export async function runBatches<B, R>(
  batches: B[],
  run: (batch: B) => Promise<R>,
): Promise<{ results: R[]; failed: number; firstError: string | null }> {
  const results: R[] = [];
  let failed = 0;
  let firstError: string | null = null;
  for (const batch of batches) {
    try {
      results.push(await run(batch));
    } catch (err) {
      failed++;
      firstError ??= err instanceof Error ? err.message : String(err);
      console.error("tagging batch failed:", err);
    }
  }
  return { results, failed, firstError };
}
