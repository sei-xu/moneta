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
  parseTaggingResult,
  resolveTaggingWindow,
  parsePositiveInt,
  runBatches,
  TaggingWindowError,
  taggingHttpStatus,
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
    [{ id: "e1", transaction_time: "2026-11-02T23:10:00Z", merchant: "iFood", amount: 42, category: null, notes: null, items: [] }],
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

Deno.test("resolveTaggingWindow accepts a window of exactly the maximum and rejects one day more", () => {
  const now = new Date("2026-12-04T00:00:00Z");
  assertEquals(resolveTaggingWindow("2026-09-05", "2026-12-04", now, 28, 90), {
    start: "2026-09-05",
    end: "2026-12-04",
  });
  assertThrows(
    () => resolveTaggingWindow("2026-09-04", "2026-12-04", now, 28, 90),
    TaggingWindowError,
    "slice the window",
  );
});

Deno.test("resolveTaggingWindow accepts a one-day window and rejects an over-long defaulted one", () => {
  const now = new Date("2026-12-04T00:00:00Z");
  assertEquals(resolveTaggingWindow("2026-12-04", "2026-12-04", now, 28, 1).start, "2026-12-04");
  assertThrows(() => resolveTaggingWindow(undefined, undefined, now, 28, 7), TaggingWindowError);
  assertThrows(
    () => resolveTaggingWindow("2020-01-01", undefined, now, 28),
    TaggingWindowError,
    "at most 90",
  );
});

Deno.test("parsePositiveInt uses a valid integer and falls back with a warning otherwise", () => {
  const warns: string[] = [];
  const warn = (m: string) => warns.push(m);
  assertEquals(parsePositiveInt("45", 28, "X", warn), 45);
  assertEquals(parsePositiveInt(undefined, 28, "X", warn), 28);
  assertEquals(warns.length, 0);
  for (const bad of ["abc", "", "0", "-3", "2.5", "NaN", "Infinity"]) {
    assertEquals(parsePositiveInt(bad, 28, "X", warn), 28);
  }
  assertEquals(warns.length, 7);
  assertStringIncludes(warns[0], "X");
});

Deno.test("taggingHttpStatus is 502 only when batches failed and none succeeded", () => {
  assertEquals(taggingHttpStatus({ batches: 3, succeeded_batches: 0, failed_batches: 3 }), 502);
  assertEquals(taggingHttpStatus({ batches: 3, succeeded_batches: 1, failed_batches: 2 }), 200);
  assertEquals(taggingHttpStatus({ batches: 3, succeeded_batches: 3, failed_batches: 0 }), 200);
  assertEquals(taggingHttpStatus({ batches: 0, succeeded_batches: 0, failed_batches: 0 }), 200);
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
  assertEquals(out, { results: [1], failed: 0, firstError: null, aborted: false, skipped: 0 });
});

Deno.test("runBatches with every batch failing reports all failures and no results", async () => {
  const out = await runBatches([1, 2, 3], async (n) => {
    throw new Error(`bad ${n}`);
  });
  assertEquals(out.results, []);
  assertEquals(out.failed, 3);
  assertEquals(out.firstError, "bad 1");
  assertEquals(out.aborted, false);
});

Deno.test("runBatches aborts after N consecutive failures and counts the skipped batches", async () => {
  const seen: number[] = [];
  const out = await runBatches([1, 2, 3, 4, 5, 6], async (n) => {
    seen.push(n);
    throw new Error(`bad ${n}`);
  }, 3);
  assertEquals(seen, [1, 2, 3]);
  assertEquals(out.failed, 3);
  assertEquals(out.aborted, true);
  assertEquals(out.skipped, 3);
});

Deno.test("runBatches resets the consecutive-failure count on a success", async () => {
  const out = await runBatches([1, 2, 3, 4, 5], async (n) => {
    if (n % 2 === 0) return n;
    throw new Error(`bad ${n}`);
  }, 2);
  assertEquals(out.results, [2, 4]);
  assertEquals(out.failed, 3);
  assertEquals(out.aborted, false);
  assertEquals(out.skipped, 0);
});

Deno.test("runBatches does not flag an abort when the last batch is the one that trips the limit", async () => {
  const out = await runBatches([1, 2], async () => {
    throw new Error("x");
  }, 2);
  assertEquals(out.failed, 2);
  assertEquals(out.aborted, false);
  assertEquals(out.skipped, 0);
});
