import assert from "node:assert/strict";
import { test } from "node:test";
import { sourceNodes } from "./support/cst.js";
import {
  assertIncrementalEqualsFresh,
  assertRepeatedColdParse,
  parseValidCst,
  runParse,
  writeSource,
} from "./support/parser.js";
import { scaleFactors, scalingWorkloads } from "./support/workloads.js";

const substitutionDepth = 128;
const wordBytes = 262_144;
const bracketCount = 4096;
const continuationCount = 2048;
const expansionCount = 1024;
const unfinishedLoopCount = 500;
const pendingDocumentCount = 256;
for (const [name, contents] of [
  [
    "nested substitutions",
    `: ${"$(".repeat(substitutionDepth)}printf value${")".repeat(substitutionDepth)}\n`,
  ],
  ["long word", `: ${"x".repeat(wordBytes)}\n`],
  [
    "nested arithmetic",
    `: ${"$((".repeat(substitutionDepth)}1${"))".repeat(substitutionDepth)}\n`,
  ],
  ["unmatched brackets", `: ${"[".repeat(bracketCount)}\n`],
  ["long bracket expression", `: [${"a".repeat(bracketCount)}]\n`],
  ["continued pipeline", `first|${"\\\n".repeat(continuationCount)}second\n`],
  ["adjacent body expansions", `cat <<E\n${"$x".repeat(expansionCount)}\nE\n`],
]) {
  test(`valid limit input parses through EOF without recovery: ${name}`, () => {
    assertRepeatedColdParse("valid", writeSource(name, contents), name);
  });
}

for (const [name, contents] of [
  ["unfinished loops", "for x; do :\n".repeat(unfinishedLoopCount)],
  [
    "pending documents",
    `cat${" <<E".repeat(pendingDocumentCount)}\n${"body\nE\n".repeat(pendingDocumentCount)}`,
  ],
]) {
  test(`limit input completes with deterministic recovery: ${name}`, () => {
    assertRepeatedColdParse("resource", writeSource(name, contents), name);
  });
}

test("a continued delimiter needs space for its logical bytes regardless of source length", () => {
  const word = `A${"\\\n".repeat(continuationCount)}B`;
  const source = `cat <<${word}\nbody\nAB\nprintf AFTER\n`;
  const nodes = sourceNodes(
    parseValidCst(writeSource("long-delimiter", source)),
    source,
  );
  assert.deepEqual(
    nodes
      .filter((node) => node.type === "here_document_end_text")
      .map((node) => node.text),
    ["AB"],
  );
  assert.equal(
    nodes.filter((node) => node.type === "line_continuation").length,
    continuationCount,
  );
});

const singleDelimiterBytes = 993;
const nestedDocumentDepth = 50;
for (const { name, limit, source, remove, expected } of [
  {
    name: "quoted delimiter",
    limit: singleDelimiterBytes,
    source: (size) => {
      const word = "D".repeat(size);
      return `cat <<'${word}'\nbody\n${word}\n`;
    },
    remove: (text) => [
      { byte: text.lastIndexOf("D"), deleteBytes: 1, insert: "" },
      { byte: text.indexOf("D"), deleteBytes: 1, insert: "" },
    ],
    expected: (size) => ["D".repeat(size)],
  },
  {
    name: "nested here-documents",
    limit: nestedDocumentDepth,
    source: (size) =>
      `cat <<D\n${"$(cat <<D\n".repeat(size - 1)}body\n${"D\n)\n".repeat(size - 1)}D\n`,
    remove: (text) => [
      { byte: text.indexOf("D\n)"), deleteBytes: "D\n)\n".length, insert: "" },
      {
        byte: text.lastIndexOf("$("),
        deleteBytes: "$(cat <<D\n".length,
        insert: "",
      },
    ],
    expected: (size) => Array(size).fill("D"),
  },
]) {
  test(`${name}: shrinking overfull scanner state restores the following command`, () => {
    const files = [limit - 1, limit, limit + 1].map((size) => {
      const text = `${source(size)}printf '終😀'\n`;
      const file = writeSource(`${name}-${size}`, text);
      if (size <= limit) {
        const nodes = sourceNodes(parseValidCst(file), text);
        assert.deepEqual(
          nodes
            .filter((node) => node.type === "here_document_end_text")
            .map((node) => node.text),
          expected(size),
        );
        assert.equal(
          nodes.filter((node) => node.type === "cmd_name").at(-1)?.text,
          "printf",
        );
      } else {
        assert.equal(
          runParse({ source: file, mode: "resource" }).recovery,
          true,
        );
        assertRepeatedColdParse("resource", file, name);
      }
      return { file, text };
    });
    for (const index of [2, 1]) {
      const { file, text } = files[index];
      const edits = remove(text);
      for (const { byte } of edits) assert.ok(byte >= 0);
      assertIncrementalEqualsFresh(file, files[index - 1].file, name, ...edits);
    }
  });
}

for (const { name, units, source } of scalingWorkloads) {
  for (const factor of scaleFactors) {
    test(`${name} preserves source through EOF at scale ${factor}`, () => {
      parseValidCst(writeSource(`${name}-${factor}`, source(units * factor)));
    });
  }
}
