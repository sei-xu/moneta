// Run with: deno test supabase/functions/analyze-expenses/

import {
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  buildTaggingPrompt,
  chunk,
  fetchAllPages,
  MAX_ITEMS_PER_EXPENSE,
  parseTaggingResult,
  resolveTaggingWindow,
  runBatches,
  TaggingWindowError,
  toNumeric,
  toTaggableExpense,
  toTaggableExpenses,
} from "./tagging.ts";

const tags = new Map([["delivery-noturno", "tag-1"], ["presente", "tag-2"]]);
const ids = new Set(["e1", "e2"]);

function answer(matches: unknown[]) {
  return JSON.stringify({ matches });
}

Deno.test("parseTaggingResult maps slugs to tag ids and keeps valid matches", () => {
  const out = parseTaggingResult(
    answer([{ expense_id: "e1", tag_slug: "delivery-noturno", confidence: 0.9, reasoning: "iFood às 23h" }]),
    tags,
    ids,
  );
  assertEquals(out, [{
    expense_id: "e1",
    behavior_tag_id: "tag-1",
    confidence: 0.9,
    reasoning: "iFood às 23h",
    source: "ai",
  }]);
});

Deno.test("parseTaggingResult drops hallucinated ids and slugs instead of failing", () => {
  const out = parseTaggingResult(
    answer([
      { expense_id: "nope", tag_slug: "presente", confidence: 0.9, reasoning: "x" },
      { expense_id: "e1", tag_slug: "inventada", confidence: 0.9, reasoning: "x" },
      { expense_id: "e2", tag_slug: "presente", confidence: 0.8, reasoning: "ok" },
    ]),
    tags,
    ids,
  );
  assertEquals(out.map((m) => m.expense_id), ["e2"]);
});

Deno.test("parseTaggingResult drops low-confidence and non-numeric confidence", () => {
  const out = parseTaggingResult(
    answer([
      { expense_id: "e1", tag_slug: "presente", confidence: 0.3, reasoning: "x" },
      { expense_id: "e2", tag_slug: "presente", confidence: "alta", reasoning: "x" },
    ]),
    tags,
    ids,
  );
  assertEquals(out, []);
});

Deno.test("parseTaggingResult keeps the highest-confidence entry of a repeated pair and clamps", () => {
  const out = parseTaggingResult(
    answer([
      { expense_id: "e1", tag_slug: "presente", confidence: 0.7, reasoning: "a" },
      { expense_id: "e1", tag_slug: "presente", confidence: 1.4, reasoning: "b" },
    ]),
    tags,
    ids,
  );
  assertEquals(out.length, 1);
  assertEquals(out[0].confidence, 1);
  assertEquals(out[0].reasoning, "b");
});

Deno.test("parseTaggingResult throws on invalid JSON or a missing matches array", () => {
  assertThrows(() => parseTaggingResult("not json", tags, ids), Error, "invalid JSON");
  assertThrows(() => parseTaggingResult("{}", tags, ids), Error, "no matches");
});

Deno.test("chunk splits in order, with a short last batch", () => {
  assertEquals(chunk([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
  assertEquals(chunk([], 3), []);
});

Deno.test("buildTaggingPrompt carries both the tags and the expenses", () => {
  const prompt = buildTaggingPrompt(
    [{ slug: "presente", name: "Presente", description: null, trigger_pattern: "compra para terceiros", example_items: [] }],
    [{ id: "e1", transaction_time: "2026-11-02T23:10:00Z", merchant: "iFood", amount: 42, category: null, notes: null, items: [], items_count: 0, items_truncated: false }],
  );
  assertStringIncludes(prompt, "compra para terceiros");
  assertStringIncludes(prompt, "iFood");
});

Deno.test("resolveTaggingWindow defaults to the trailing window ending today", () => {
  const w = resolveTaggingWindow(undefined, undefined, new Date("2026-12-04T10:00:00Z"), 28);
  assertEquals(w, { start: "2026-11-06", end: "2026-12-04" });
});

Deno.test("resolveTaggingWindow accepts explicit valid dates, including start == end", () => {
  assertEquals(resolveTaggingWindow("2026-01-01", "2026-01-31", new Date(), 28), {
    start: "2026-01-01",
    end: "2026-01-31",
  });
  assertEquals(resolveTaggingWindow("2026-02-28", "2026-02-28", new Date(), 28).start, "2026-02-28");
});

Deno.test("resolveTaggingWindow rejects malformed, impossible and inverted dates", () => {
  const now = new Date("2026-12-04T10:00:00Z");
  const cases: [unknown, unknown][] = [
    ["2026-1-1", "2026-01-31"],
    ["2026-01-01T00:00:00Z", "2026-01-31"],
    ["2026-02-30", "2026-03-01"],
    ["2026-01-01", "garbage"],
    ["2026-02-01", "2026-01-01"],
    ["2026-01-01", 20260131],
  ];
  for (const [s, e] of cases) {
    assertThrows(() => resolveTaggingWindow(s, e, now, 28), TaggingWindowError);
  }
});

Deno.test("resolveTaggingWindow rejects a lone start after the defaulted end", () => {
  assertThrows(
    () => resolveTaggingWindow("2027-01-01", undefined, new Date("2026-12-04T00:00:00Z"), 28),
    TaggingWindowError,
    "must not be after",
  );
});

Deno.test("fetchAllPages walks past the 1000-row server cap until a short page", async () => {
  const rows = Array.from({ length: 1234 }, (_, i) => i);
  const calls: [number, number][] = [];
  const out = await fetchAllPages<number>(async (from, to) => {
    calls.push([from, to]);
    return { data: rows.slice(from, to + 1), error: null };
  }, 500);
  assertEquals(out.length, 1234);
  assertEquals(calls, [[0, 499], [500, 999], [1000, 1499]]);
});

Deno.test("fetchAllPages makes one extra call when the total is an exact multiple", async () => {
  const rows = Array.from({ length: 1000 }, (_, i) => i);
  let calls = 0;
  const out = await fetchAllPages<number>(async (from, to) => {
    calls++;
    return { data: rows.slice(from, to + 1), error: null };
  }, 500);
  assertEquals(out.length, 1000);
  assertEquals(calls, 3);
});

Deno.test("fetchAllPages throws on a page error", async () => {
  await assertRejects(
    () => fetchAllPages<number>(async () => ({ data: null, error: { message: "boom" } }), 500),
    Error,
    "boom",
  );
});

Deno.test("runBatches keeps going after a failed batch and reports the first error", async () => {
  const seen: number[] = [];
  const out = await runBatches([1, 2, 3, 4], async (n) => {
    seen.push(n);
    if (n === 2 || n === 4) throw new Error(`bad ${n}`);
    return n * 10;
  });
  assertEquals(seen, [1, 2, 3, 4]);
  assertEquals(out.results, [10, 30]);
  assertEquals(out.failed, 2);
  assertEquals(out.firstError, "bad 2");
});

Deno.test("runBatches reports no error when every batch succeeds", async () => {
  const out = await runBatches([1], async (n) => n);
  assertEquals(out, { results: [1], failed: 0, firstError: null });
});

Deno.test("toNumeric accepts numbers and numeric strings, and maps everything else to null", () => {
  assertEquals(toNumeric(3), 3);
  assertEquals(toNumeric("12.50"), 12.5);
  assertEquals(toNumeric("0.500"), 0.5);
  assertEquals(toNumeric(0), 0);
  assertEquals(toNumeric(null), null);
  assertEquals(toNumeric(undefined), null);
  assertEquals(toNumeric(""), null);
  assertEquals(toNumeric("abc"), null);
  assertEquals(toNumeric(NaN), null);
});

Deno.test("toNumeric handles negatives, non-finite values, padded strings and exponents", () => {
  assertEquals(toNumeric(-5), -5);
  assertEquals(toNumeric("-12.5"), -12.5);
  assertEquals(toNumeric(Infinity), null);
  assertEquals(toNumeric(-Infinity), null);
  assertEquals(toNumeric("Infinity"), null);
  assertEquals(toNumeric("NaN"), null);
  assertEquals(toNumeric("  7.5  "), 7.5);
  assertEquals(toNumeric("   "), null);
  assertEquals(toNumeric("1e3"), 1000);
  assertEquals(toNumeric("2.5E-1"), 0.25);
});

const baseRow = {
  id: "e1",
  transaction_time: "2026-11-02T12:00:00Z",
  merchant: "Mercado",
  amount: 100,
  notes: null,
  categories: { name: "Alimentação" },
};

Deno.test("toTaggableExpense maps item quantity, unit price and total from string, number and null", () => {
  const out = toTaggableExpense({
    ...baseRow,
    expense_items: [
      { description: "Banana", quantity: "12", unit_price: "1.50", total: "18.00" },
      { description: "Chocolate", quantity: 3, unit_price: 5, total: 15 },
      { description: "Sacola", quantity: null, unit_price: null, total: null },
    ],
  })!;
  assertEquals(out.category, "Alimentação");
  assertEquals(out.items, [
    { description: "Banana", quantity: 12, unit_price: 1.5, total: 18 },
    { description: "Chocolate", quantity: 3, unit_price: 5, total: 15 },
    { description: "Sacola", quantity: null, unit_price: null, total: null },
  ]);
  assertEquals(out.items_count, 3);
  assertEquals(out.items_truncated, false);
});

Deno.test("toTaggableExpense handles an expense with no items and a numeric-string amount", () => {
  const a = toTaggableExpense({ ...baseRow, amount: "42.90", categories: null, expense_items: null })!;
  assertEquals(a.items, []);
  assertEquals(a.items_count, 0);
  assertEquals(a.items_truncated, false);
  assertEquals(a.amount, 42.9);
  assertEquals(a.category, null);
  assertEquals(toTaggableExpense({ ...baseRow, expense_items: [] })?.items, []);
});

Deno.test("toTaggableExpense returns null when the amount is unreadable instead of faking R$ 0", () => {
  for (const amount of [null, undefined, "", "abc", NaN, Infinity]) {
    assertEquals(
      toTaggableExpense({ ...baseRow, amount: amount as unknown as number, expense_items: [] }),
      null,
    );
  }
  assertEquals(toTaggableExpense({ ...baseRow, amount: 0, expense_items: [] })?.amount, 0);
  assertEquals(toTaggableExpense({ ...baseRow, amount: "-3.5", expense_items: [] })?.amount, -3.5);
});

Deno.test("toTaggableExpenses skips unreadable amounts, counts them and warns with the id only", () => {
  const warnings: unknown[][] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => void warnings.push(args);
  let out;
  try {
    out = toTaggableExpenses([
      { ...baseRow, id: "ok", expense_items: [] },
      {
        ...baseRow,
        id: "bad",
        merchant: "SEGREDO",
        notes: "privado",
        amount: "xx" as unknown as number,
        expense_items: [],
      },
    ]);
  } finally {
    console.warn = original;
  }
  assertEquals(out.expenses.map((e) => e.id), ["ok"]);
  assertEquals(out.skipped, 1);
  assertEquals(warnings.length, 1);
  const logged = JSON.stringify(warnings[0]);
  assertStringIncludes(logged, "bad");
  assertEquals(logged.includes("SEGREDO"), false);
  assertEquals(logged.includes("privado"), false);
});

Deno.test("toTaggableExpense caps items per expense and reports the real count", () => {
  const many = Array.from({ length: MAX_ITEMS_PER_EXPENSE + 25 }, (_, i) => ({
    description: `item ${i}`,
    quantity: 1,
    unit_price: 1,
    total: 1,
  }));
  const out = toTaggableExpense({ ...baseRow, expense_items: many })!;
  assertEquals(out.items.length, MAX_ITEMS_PER_EXPENSE);
  assertEquals(out.items[0].description, "item 0");
  assertEquals(out.items_count, MAX_ITEMS_PER_EXPENSE + 25);
  assertEquals(out.items_truncated, true);

  const exact = toTaggableExpense({ ...baseRow, expense_items: many.slice(0, MAX_ITEMS_PER_EXPENSE) })!;
  assertEquals(exact.items_truncated, false);
});

Deno.test("buildTaggingPrompt sends item quantity and total and explains how to use them", () => {
  const expense = toTaggableExpense({
    ...baseRow,
    expense_items: [{ description: "Banana prata", quantity: "12", unit_price: "1.5", total: "18" }],
  })!;
  const prompt = buildTaggingPrompt([], [expense]);
  assertStringIncludes(prompt, "Banana prata");
  assertStringIncludes(prompt, '"quantity":12');
  assertStringIncludes(prompt, '"unit_price":1.5');
  assertStringIncludes(prompt, '"total":18');
  assertStringIncludes(prompt, "items_truncated");
  assertStringIncludes(prompt, "quantidade");
  assertStringIncludes(prompt, "na dúvida, não devolva");
});

Deno.test("buildTaggingPrompt stays within budget in the worst case: 40 expenses x 50 items", () => {
  const expenses = Array.from({ length: 40 }, (_, e) =>
    toTaggableExpense({
      ...baseRow,
      id: `00000000-0000-4000-8000-${String(e).padStart(12, "0")}`,
      notes: "nota de exemplo",
      expense_items: Array.from({ length: MAX_ITEMS_PER_EXPENSE + 10 }, (_, i) => ({
        description: `Item de supermercado ${i}`,
        quantity: "12.000",
        unit_price: "12.3456",
        total: "148.1472",
      })),
    })!);
  const tags = Array.from({ length: 10 }, (_, i) => ({
    slug: `tag-${i}`,
    name: `Tag ${i}`,
    description: "d".repeat(150),
    trigger_pattern: "t".repeat(150),
    example_items: ["a", "b", "c"],
  }));
  const prompt = buildTaggingPrompt(tags, expenses);
  // Ceiling: 220_000 chars (compact measures ~197_000). The same input with
  // 2-space indentation measures ~307_000, so this catches that regression.
  assertEquals(prompt.length < 220_000, true, `prompt is ${prompt.length} chars`);
});
