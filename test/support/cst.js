import assert from "node:assert/strict";

function lineOffsets(bytes) {
  const offsets = [0];
  const newlineByte = 0x0a;
  for (const [index, byte] of bytes.entries()) {
    if (byte === newlineByte) offsets.push(index + 1);
  }
  return offsets;
}

function* cstRows(output) {
  for (const line of output.split("\n")) {
    const match = /^([0-9]+:[0-9]+) +- +([0-9]+:[0-9]+)( +)([^\n]*)$/.exec(
      line,
    );
    if (!match) continue;
    const [, start, end, padding, label] = match;
    const recovery = label.startsWith("•");
    const content = recovery ? label.slice(1) : label;
    if (content.startsWith("`")) continue;
    const width = line.indexOf("-") - 1;
    const depth =
      padding.length - Math.max(0, width - end.length) + Number(recovery);
    yield { start, end, depth, content, line, recovery };
  }
}

export function parseCst(output) {
  const entries = [];
  for (const { content, depth, line, start, end, recovery } of cstRows(
    output,
  )) {
    entries.push({ content, depth, line, range: `${start}-${end}`, recovery });
  }
  return entries;
}

export function nodeIdentity(entry) {
  const field = entry.content.match(/^([a-z_]+): /)?.[1];
  let type =
    field === undefined ? entry.content : entry.content.slice(field.length + 2);
  if (!type.startsWith('"')) type = type.replace(/[ ]+`[^\n]*$/, "");
  if (type.startsWith("•"))
    return { field, type: type.slice(1), recovery: true };
  return { field, type, recovery: entry.recovery };
}

function pointOffset(bytes, offsets, point) {
  const [row, column] = point.split(":").map(Number);
  const offset = offsets[row];
  assert.notEqual(offset, undefined, `point exceeds source: ${point}`);
  const lineEnd =
    row + 1 < offsets.length ? offsets[row + 1] - 1 : bytes.length;
  assert.ok(column <= lineEnd - offset, `column exceeds source: ${point}`);
  return offset + column;
}

export function sourceNodes(output, source) {
  const bytes = Buffer.isBuffer(source) ? source : Buffer.from(source);
  const offsets = lineOffsets(bytes);
  const entries = parseCst(output);
  return entries.map((entry) => {
    const [start, end] = entry.range
      .split("-")
      .map((point) => pointOffset(bytes, offsets, point));
    assert.ok(end >= start, `reversed source range: ${entry.range}`);
    return {
      ...entry,
      ...nodeIdentity(entry),
      start,
      end,
      text: bytes.subarray(start, end).toString(),
    };
  });
}

export function sourcePoint(source, byte) {
  const prefix = Buffer.from(source).subarray(0, byte);
  let row = 0;
  for (const value of prefix) if (value === 10) row += 1;
  return `${row}:${prefix.length - prefix.lastIndexOf(10) - 1}`;
}

const continuationType = "line_continuation";

function projectedCst(output) {
  const structure = [];
  const continuations = [];
  const entries = parseCst(output);
  const rootDepth = entries[0]?.depth;
  for (const entry of entries) {
    const { field, type, recovery } = nodeIdentity(entry);
    if (type === continuationType) continuations.push(entry.range);
    else
      structure.push([
        entry.depth - rootDepth,
        field ?? null,
        type,
        recovery,
        entry.range,
      ]);
  }
  assert.notEqual(structure.length, 0, "CST projection is empty");
  return { structure, continuations };
}

export function cstFingerprint(output) {
  return JSON.stringify(projectedCst(output));
}

const lexicalTypes = new Set([
  "and_if",
  "arithmetic_operator",
  "arithmetic_source_fragment",
  "arithmetic_variable",
  "bang",
  "base_prefix",
  "clobber",
  "comment_text",
  "dgreat",
  "dless",
  "dlessdash",
  "dollar_single_quote_text",
  "double_quote_escape",
  "double_quote_text",
  "dsemi",
  "escape_argument",
  "escape_introducer",
  "escaped_character",
  "fname",
  "greatand",
  "here_document_end_text",
  "here_document_escape",
  "here_document_line_end",
  "here_document_text",
  "here_end_text",
  "io_number",
  "lessand",
  "lessgreat",
  "literal",
  "name",
  "number_digits",
  "or_if",
  "parameter_length_operator",
  "parameter_pattern_operator",
  "parameter_value_operator",
  "pattern_bracket_character_source",
  "pattern_bracket_hyphen_source",
  "pattern_bracket_negation_source",
  "pattern_bracket_range_operator_source",
  "pattern_character_class_content_source",
  "pattern_question_source",
  "pattern_star_source",
  "positional_parameter",
  "quoted_here_document_text",
  "single_quote_content",
  "special_parameter",
  "variable_name",
]);
const allowedChildren = new Map([
  ["dollar_single_quote_escape", ["escape_introducer", "escape_argument"]],
  ["arithmetic_number", ["base_prefix", "number_digits"]],
]);

export function assertCstSourceContract(output, source) {
  const bytes = Buffer.from(source);
  const entries = sourceNodes(output, bytes);
  const ancestors = [];
  const removedNewlines = new Set();
  let previousContinuation = -1;
  for (const entry of entries) {
    const { type, start, end } = entry;
    if (type.startsWith('"')) {
      const spelling = JSON.parse(type.replaceAll("\\`", "`"));
      const text = bytes.subarray(start, end).toString();
      assert.equal(text, spelling, `anonymous source differs: ${entry.line}`);
    }
    while (ancestors.at(-1)?.depth >= entry.depth) ancestors.pop();
    const parent = ancestors.at(-1);
    if (parent !== undefined) {
      assert.ok(
        start >= parent.start && end <= parent.end,
        `child exceeds parent: ${entry.line}`,
      );
      assert.ok(
        parent.type !== continuationType,
        `continuation has a child: ${entry.line}`,
      );
      const children = allowedChildren.get(parent.type);
      if (children) {
        assert.ok(
          type === continuationType || children.includes(type),
          `unexpected ${parent.type} child: ${entry.line}`,
        );
      }
      if (lexicalTypes.has(parent.type) || parent.type.endsWith("_keyword")) {
        assert.equal(
          type,
          continuationType,
          `internal lexical child is public: ${entry.line}`,
        );
      }
    }
    if (type === continuationType) {
      assert.equal(
        end,
        start + 1,
        `continuation is not one byte: ${entry.range}`,
      );
      assert.equal(
        bytes[start],
        92,
        `continuation is not a backslash: ${entry.range}`,
      );
      let newline = end;
      while (bytes[newline] === 0) newline++;
      assert.equal(
        bytes[newline],
        10,
        `continuation has no physical newline: ${entry.range}`,
      );
      assert.ok(
        start > previousContinuation,
        `continuations are duplicated or out of order: ${entry.range}`,
      );
      previousContinuation = start;
      removedNewlines.add(newline);
    }
    ancestors.push(entry);
  }
  for (const entry of entries) {
    const { start, end } = entry;
    assert.ok(
      !(removedNewlines.has(start) && end === start + 1),
      `removed newline is public: ${entry.line}`,
    );
  }
}

export function assertCstOutputsEqual(name, left, right) {
  assert.equal(left.status, right.status, `${name}: parse statuses differ`);
  assert.equal(
    cstFingerprint(left.output),
    cstFingerprint(right.output),
    `${name}: public CST contracts differ`,
  );
}

export function assertFreshOutputsEqual(name, left, right) {
  assert.equal(left.status, right.status, `${name}: parse statuses differ`);
  assert.deepEqual(
    parseCst(left.output),
    parseCst(right.output),
    `${name}: fresh CST is not deterministic`,
  );
}

export function hasRecovery(cst) {
  return parseCst(cst).some((entry) => entry.recovery);
}
