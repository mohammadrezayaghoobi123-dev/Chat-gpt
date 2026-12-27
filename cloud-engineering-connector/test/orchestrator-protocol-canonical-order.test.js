import test from "node:test";
import assert from "node:assert/strict";
import { canonicalJson, compareCanonicalStrings } from "../orchestrator-protocol.js";

test("canonical string comparator follows unsigned UTF-16 code-unit ordering", () => {
  const values = ["\uFFFF", "\uE000", "\u{1F600}", "aa", "a", "A", "\uD800", "\u000A"];
  const expected = ["\u000A", "A", "a", "aa", "\uD800", "\u{1F600}", "\uE000", "\uFFFF"];

  assert.deepEqual(values.toSorted(compareCanonicalStrings), expected);
  assert.equal(compareCanonicalStrings("a", "a"), 0);
  assert.equal(compareCanonicalStrings("A", "a"), -1);
  assert.equal(compareCanonicalStrings("a", "aa"), -1);
});

test("canonical JSON retains locale-independent property ordering", () => {
  const value = {
    "\uE000": "private-use",
    "\u{1F600}": "astral",
    "\uFFFF": "last-code-unit",
    "\u000A": "line-feed",
    a: "lower",
    A: "upper",
  };
  const expectedKeys = ["\u000A", "A", "a", "\u{1F600}", "\uE000", "\uFFFF"];
  const expected = JSON.stringify(Object.fromEntries(expectedKeys.map(key => [key, value[key]])));

  assert.equal(canonicalJson(value), expected);
});
