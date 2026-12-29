import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  assertCstOutputsEqual,
  assertCstSourceContract,
  assertFreshOutputsEqual,
  cstFingerprint,
  hasRecovery,
  nodeIdentity,
  parseCst,
  sourceNodes,
} from "./support/cst.js";
import {
  assertRepeatedColdParse,
  parseValidCst,
  writeSource,
} from "./support/parser.js";

const corpusDirectory = join(import.meta.dirname, "corpus");
const corpusHeader = "==================\n";
const corpusSeparator = "\n---\n";

function corpusCases() {
  return readdirSync(corpusDirectory)
    .sort()
    .flatMap((file) => {
      const parts = readFileSync(join(corpusDirectory, file), "utf8").split(
        corpusHeader,
      );
      assert.equal(parts.shift(), "", file);
      assert.equal(parts.length % 2, 0, file);
      const cases = [];
      for (let index = 0; index < parts.length; index += 2) {
        const [name, ...attributes] = parts[index].trimEnd().split("\n");
        assert.ok(
          attributes.every(
            (attribute) => attribute === ":cst" || attribute === ":error",
          ),
          name,
        );
        const end = parts[index + 1].lastIndexOf(corpusSeparator);
        assert.notEqual(end, -1, name);
        cases.push({
          name: `${file}: ${name}`,
          source: parts[index + 1].slice(0, end),
          mode: attributes.includes(":error") ? "recovery" : "valid",
        });
      }
      return cases;
    });
}

for (const { name, source, mode } of corpusCases()) {
  if (mode === "valid") {
    test(`corpus source ranges and lexical boundaries: ${name}`, () => {
      parseValidCst(writeSource(name, source), name);
    });
  } else {
    test(`fresh recovery is deterministic: ${name}`, () => {
      assertRepeatedColdParse(mode, writeSource(name, source), name);
    });
  }
}

test("CST comparison detects changed punctuation, fields, hierarchy, ranges and cardinality", () => {
  const original = [
    "0:0 - 0:3   program",
    "0:0 - 0:3     body: list",
    "0:0 - 0:1       word `a`",
    '0:1 - 0:2       ";"',
    "0:2 - 0:3       word `b`",
  ].join("\n");
  for (const [name, changed] of [
    ["punctuation", original.replace('";"', '"&"')],
    ["field", original.replace("body: list", "commands: list")],
    ["hierarchy", original.replace("       word `b`", "     word `b`")],
    ["range", original.replace("0:2 - 0:3", "0:1 - 0:3")],
    ["duplicate node", `${original}\n0:2 - 0:3       word`],
    ["recovery", original.replace("       word `b`", "      •ERROR")],
  ]) {
    assert.notEqual(cstFingerprint(changed), cstFingerprint(original), name);
    assert.throws(
      () =>
        assertCstOutputsEqual(
          name,
          { status: 0, output: original },
          { status: 0, output: changed },
        ),
      /public CST contracts differ/,
    );
  }
  assert.throws(
    () =>
      assertCstOutputsEqual(
        "exit status",
        { status: 0, output: original },
        { status: 1, output: original },
      ),
    /parse statuses differ/,
  );
  assert.equal(
    cstFingerprint(original.replace("word `a`", "word")),
    cstFingerprint(original),
  );
  assert.throws(
    () =>
      assertFreshOutputsEqual(
        "fresh rendering",
        { status: 0, output: original },
        { status: 0, output: original.replace("word `a`", "word") },
      ),
    /fresh CST is not deterministic/,
  );
});

test("continuation comparison ignores ownership but retains every range and its order", () => {
  const root = "0:0 - 2:3   program";
  const word = "0:0 - 2:3     word";
  const first = "0:3 - 0:4       line_continuation";
  const second = "1:0 - 1:1       line_continuation";
  const original = [root, word, first, second].join("\n");
  const relocated = [
    root,
    word,
    first.replace("       ", "     leading: "),
    second,
  ].join("\n");
  assert.equal(cstFingerprint(original), cstFingerprint(relocated));
  for (const { name, changed } of [
    { name: "missing", changed: [root, word, first] },
    { name: "duplicate", changed: [root, word, first, first, second] },
    { name: "reordered", changed: [root, word, second, first] },
    {
      name: "extended",
      changed: [root, word, first, second.replace("1:1", "1:2")],
    },
  ]) {
    assert.notEqual(
      cstFingerprint(original),
      cstFingerprint(changed.join("\n")),
      name,
    );
  }
});

test("CST decoding distinguishes multiline display fragments and literal recovery bullets", () => {
  const output = [
    "0:0 - 1:3   program",
    "0:0 - 1:3     single_quote_content `a",
    "1:0 - 1:3       `•`",
  ].join("\n");
  assert.deepEqual(parseCst(output).map(nodeIdentity), [
    { type: "program", field: undefined, recovery: false },
    { type: "single_quote_content", field: undefined, recovery: false },
  ]);
  assert.equal(hasRecovery(output), false);
  assert.equal(hasRecovery("0:0 - 0:3   literal `•`"), false);
  assert.equal(hasRecovery("0:0 - 0:3  •ERROR"), true);
  const separators = "0:0 - 0:9   word: literal `a\u2028b\u2029c`";
  assert.deepEqual(nodeIdentity(parseCst(separators)[0]), {
    type: "literal",
    field: "word",
    recovery: false,
  });
  assert.equal(
    sourceNodes(separators, "a\u2028b\u2029c")[0].text,
    "a\u2028b\u2029c",
  );
});

test("source contract rejects malformed lexical children and continuation byte ranges", () => {
  const source = "foo\\\nbar";
  const original = [
    "0:0 - 1:3   program",
    "0:0 - 1:3     literal",
    "0:3 - 0:4       line_continuation",
  ].join("\n");
  assertCstSourceContract(original, source);
  for (const [name, output, message] of [
    [
      "multibyte continuation",
      original.replace("0:3 - 0:4", "0:3 - 1:0"),
      /continuation is not one byte/,
    ],
    [
      "duplicate continuation",
      `${original}\n0:3 - 0:4       line_continuation`,
      /duplicated or out of order/,
    ],
    [
      "ordinary lexical child",
      `${original}\n0:0 - 0:3       literal`,
      /internal lexical child/,
    ],
    [
      "continuation child",
      `${original}\n0:3 - 0:4         word`,
      /continuation has a child/,
    ],
    ["reversed range", "0:2 - 0:1   word", /reversed source range/],
    ["invalid row", "2:0 - 2:0   word", /point exceeds source/],
    ["invalid column", "0:0 - 0:5   word", /column exceeds source/],
    [
      "child outside parent",
      "0:0 - 0:1   word\n0:0 - 0:2     word",
      /child exceeds parent/,
    ],
    ["wrong punctuation", '0:0 - 0:1   ";"', /anonymous source differs/],
    [
      "wrong continuation byte",
      original.replace("0:3 - 0:4", "0:2 - 0:3"),
      /continuation is not a backslash/,
    ],
  ]) {
    assert.throws(
      () => assertCstSourceContract(output, source),
      { message },
      String(name),
    );
  }
  assert.throws(
    () => assertCstSourceContract(original, "foo\\xbar"),
    /point exceeds source|column exceeds source|continuation has no physical newline/,
  );
});
