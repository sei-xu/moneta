// Run with: deno test supabase/functions/analyze-expenses/

import {
  assertEquals,
  assertStringIncludes,
  assertThrows,
} from "https://deno.land/std@0.224.0/assert/mod.ts";
import { buildTaggingPrompt, chunk, parseTaggingResult } from "./tagging.ts";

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
