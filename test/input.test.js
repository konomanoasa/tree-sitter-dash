import assert from "node:assert/strict";
import { test } from "node:test";
import language from "tree-sitter-dash";
import {
  assertCstSourceContract,
  nodeIdentity,
  parseCst,
  sourceNodes,
  sourcePoint,
} from "./support/cst.js";
import {
  createParser,
  parseValidCst,
  runParse,
  writeSource,
} from "./support/parser.js";

test("invalid UTF-8 triggers recovery at token boundaries and inside tokens", () => {
  for (const [prefix, suffix] of [
    ["", ""],
    [": a", "b\n"],
    [": 'a", "b'\n"],
    [': "a', 'b"\n'],
    [": \\", "\n"],
    ["# a", "b\n"],
    ["cat <<E\na", "b\nE\n"],
    ["cat <<'E'\na", "b\nE\n"],
    ["cat <<A", "B\nbody\nAB\n"],
    ["echo [a", "b]\n"],
  ]) {
    const bytes = Buffer.concat([
      Buffer.from(prefix),
      Buffer.from([0xff]),
      Buffer.from(suffix),
    ]);
    const result = runParse({
      source: writeSource("invalid-utf8", bytes),
      mode: "recovery",
    });
    assert.equal(result.status, 1, result.output);
  }
});

test("NUL insertion preserves syntax across lexical and here-document boundaries", () => {
  for (const source of [
    "if :; then :; fi\n",
    ": a && : b || : c\n",
    `: \${v:-word} $((1+2)) \`: a\`\n`,
    ": 'a b' \"a b\" $'ab'\n",
    "cat <<END\na\\\nb\nEND\n",
    "cat <<-'END'\n\tbody\n\tEND\n",
    ": ab\\\ncd\n",
    "cat <<''\n",
    ': `printf x) $v "`\n',
    ': `(printf x) ignored "`\n',
    ": `cat <<E)E\n`\n",
  ]) {
    const decorated = `\0${Array.from(source).join("\0")}\0`;
    const projection = (output, text) =>
      sourceNodes(output, text).map(({ type, field, text }) => ({
        type,
        field,
        text: text.replaceAll("\0", ""),
      }));
    const original = parseValidCst(writeSource("plain", source));
    const withNul = parseValidCst(writeSource("nul", decorated));
    assert.deepEqual(
      projection(withNul, decorated),
      projection(original, source),
      source,
    );
  }
});

test("NUL-only input and long ignored runs retain complete source coverage", () => {
  const ignoredNulBytes = 4096;
  const commandCount = 256;
  for (const source of [
    "",
    "\0",
    "\0".repeat(ignoredNulBytes),
    `\0${": a\0b\n".repeat(commandCount)}\0`,
  ]) {
    parseValidCst(writeSource("nul-run", source));
  }
});

test("one leading BOM is excluded and later U+FEFF remains word source", () => {
  for (const source of [": text\n", "# comment\n", "cat <<E\nbody\nE\n"]) {
    const ordinary = parseValidCst(writeSource("without-bom", source));
    const prefixed = parseValidCst(writeSource("with-bom", `\uFEFF${source}`));
    const structure = (output) => parseCst(output).map(nodeIdentity);
    assert.deepEqual(structure(prefixed), structure(ordinary));
  }
  const source = ": \uFEFFx\n";
  const output = parseValidCst(writeSource("interior-bom", source));
  assert.ok(
    sourceNodes(output, source).some(
      ({ type, text, start, end }) =>
        type === "literal" && text === "\uFEFFx" && start === 2 && end === 6,
    ),
  );
});

test("UTF-8 source points count bytes while NUL-separated continuations remain one byte", () => {
  const source = "é😀\\\0\n終";
  for (const [byte, point] of [
    [0, "0:0"],
    [2, "0:2"],
    [6, "0:6"],
    [8, "0:8"],
    [9, "1:0"],
    [12, "1:3"],
  ]) {
    assert.equal(sourcePoint(source, byte), point);
  }
  const output = [
    "0:0 - 1:3   program",
    "0:0 - 1:3     literal",
    "0:6 - 0:7       line_continuation",
  ].join("\n");
  assertCstSourceContract(output, source);
  const nodes = sourceNodes(output, source);
  assert.deepEqual(
    nodes.map(({ text, start, end }) => [text, start, end]),
    [
      [source, 0, 12],
      [source, 0, 12],
      ["\\", 6, 7],
    ],
  );
  assert.throws(
    () => assertCstSourceContract(`${output}\n0:8 - 1:0     newline`, source),
    /removed newline is public/,
  );
});

test("isolated UTF-16 surrogates trigger recovery while U+FFFD is ordinary text", () => {
  const parser = createParser(language);
  for (const [prefix, suffix] of [
    ["", ""],
    ['echo "a', 'b"\n'],
    ["# a", "b\n"],
    ["echo [", "]\n"],
    ["cat <<E\na", "b\nE\n"],
    ["cat <<'E'\na", "b\nE\n"],
  ]) {
    for (const [value, hasError] of [
      ["\ud800", true],
      ["\udfff", true],
      ["\ufffd", false],
    ]) {
      const source = prefix + value + suffix;
      assert.equal(
        parser.parse(source).rootNode.hasError,
        hasError,
        JSON.stringify(source),
      );
    }
  }
});

test("splitting a UTF-16 pair preserves token kinds and code unit ranges", () => {
  const parser = createParser(language);
  for (const [prefix, text, suffix, type] of [
    [": ", "😀b", "\n", "literal"],
    ["echo '", "a😀b", "'\n", "single_quote_content"],
    ['echo "', "a😀b", '"\n', "double_quote_text"],
    ["#", "a😀b", "\n", "comment_text"],
    [": [", "😀", "]\n", "pattern_bracket_character_source"],
    ["cat <<", "😀", "\nbody\n😀\n", "here_end_text"],
    ["cat <<😀\nbody\n", "😀", "\n", "here_document_end_text"],
    ["cat <<E\n", "a😀b", "\nE\n", "here_document_text"],
    ["cat <<'E'\n", "a😀b", "\nE\n", "quoted_here_document_text"],
  ]) {
    const source = prefix + text + suffix;
    const start = prefix.length;
    for (const bufferSize of [2, start + text.indexOf("😀") + 2]) {
      const root = parser.parse(source, null, { bufferSize }).rootNode;
      assert.equal(root.hasError, false, source);
      const node = root
        .descendantsOfType(type)
        .find((n) => n.startIndex === start);
      assert.deepEqual(
        [node?.text, node?.endIndex],
        [text, start + text.length],
        source,
      );
    }
  }
});
