import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { after, before } from "node:test";
import Parser from "tree-sitter";
import { buildParser, createTreeSitter } from "../../scripts/tree-sitter.js";
import {
  assertCstOutputsEqual,
  assertCstSourceContract,
  assertFreshOutputsEqual,
  hasRecovery,
  nodeIdentity,
  parseCst,
  sourcePoint,
} from "./cst.js";

export function createParser(language) {
  const parser = new Parser();
  parser.setLanguage(language);
  return parser;
}

export function applyEdits(source, edits) {
  let bytes = Buffer.from(source);
  for (const edit of edits) {
    const { byte, deleteBytes, insert } = edit;
    const description = JSON.stringify(edit);
    assert.ok(
      Number.isSafeInteger(byte) && byte >= 0,
      `invalid byte offset: ${description}`,
    );
    assert.ok(
      Number.isSafeInteger(deleteBytes) && deleteBytes >= 0,
      `invalid deletion length: ${description}`,
    );
    assert.equal(typeof insert, "string", `invalid insertion: ${description}`);
    assert.ok(
      byte <= bytes.length && deleteBytes <= bytes.length - byte,
      `edit exceeds ${bytes.length} source bytes: ${description}`,
    );
    bytes = Buffer.concat([
      bytes.subarray(0, byte),
      Buffer.from(insert),
      bytes.subarray(byte + deleteBytes),
    ]);
  }
  return bytes;
}

function formatEdit({ byte, deleteBytes, insert }) {
  return `${byte} ${deleteBytes} ${insert}`;
}

let runner;
let library;

before(() => {
  runner = createTreeSitter();
  library = buildParser(runner);
});
after(() => runner?.close());

const commandTimeoutMs = 60_000;

function runParserCommand(args) {
  const result = runner.run(args, {
    timeout: commandTimeoutMs,
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  assert.ok(
    result.status === 0 || result.status === 1,
    (result.stdout ?? "") + result.stderr,
  );
  return result;
}

let sourceSequence = 0;

export function writeSource(name, contents) {
  sourceSequence += 1;
  const sourcePath = join(
    runner.directory,
    `${sourceSequence}-${name.replace(/[^A-Za-z0-9_.-]/g, "-")}.sh`,
  );
  writeFileSync(sourcePath, contents);
  return sourcePath;
}

const parseTimeoutMicros = 10_000_000;

export function runParse(options) {
  const {
    source,
    description = basename(source),
    edits = [],
    mode = "valid",
    expectedSource = source,
  } = options;
  const args = ["parse", "--lib-path", library, "--lang-name", "dash"];
  args.push("--cst", "--timeout", String(parseTimeoutMicros));
  if (edits.length > 0) args.push("--edits", ...edits.map(formatEdit));
  args.push("--", source);
  const result = runParserCommand(args);
  const output = result.stdout;
  const entries = parseCst(output);
  assert.notEqual(entries.length, 0, `${description}: parser produced no CST`);
  const rootType = nodeIdentity(entries[0]).type;
  const recovery = hasRecovery(output);

  if (mode === "valid") {
    assert.equal(
      result.status,
      0,
      `${description}: expected a valid parse\n${output}`,
    );
    assert.equal(
      rootType,
      "program",
      `${description}: missing program root\n${output}`,
    );
    assert.equal(
      recovery,
      false,
      `${description}: unexpected recovery\n${output}`,
    );
  } else if (mode === "resource") {
    assert.ok(
      rootType === "program" || rootType === "ERROR",
      `${description}: resource-bounded parse has no program or ERROR root\n${output}`,
    );
  } else {
    assert.equal(mode, "recovery", `${description}: unknown parse mode`);
  }

  const expectedBytes = readFileSync(expectedSource);
  const expectedEnd = sourcePoint(expectedBytes, expectedBytes.length);
  const actualEnd = entries[0].range.split("-")[1];
  assert.notEqual(
    actualEnd,
    undefined,
    `${description}: parser root range is unreadable`,
  );
  assert.equal(
    actualEnd,
    expectedEnd,
    `${description}: parser stopped at ${actualEnd} before source EOF ${expectedEnd}`,
  );
  if (mode === "valid") assertCstSourceContract(output, expectedBytes);
  return { output, status: result.status, recovery };
}

export function parseValidCst(source, description = basename(source)) {
  return runParse({ description, source }).output;
}

export function assertRepeatedColdParse(mode, source, name, options = {}) {
  const first = runParse({
    description: `${name} first cold parse`,
    mode,
    source,
    ...options,
  });
  const second = runParse({
    description: `${name} second cold parse`,
    mode,
    source,
    ...options,
  });
  assertFreshOutputsEqual(name, first, second);
}

function assertEditHistory(initialSource, finalSource, name, edits) {
  assert.ok(
    edits.length > 0,
    `${name}: incremental parse requires an edit history`,
  );
  assert.ok(
    applyEdits(readFileSync(initialSource), edits).equals(
      readFileSync(finalSource),
    ),
    `${name}: edit sequence does not produce the final source`,
  );
}

export function assertIncrementalEqualsFresh(
  initialSource,
  finalSource,
  name,
  ...edits
) {
  assertEditHistory(initialSource, finalSource, name, edits);
  const incremental = runParse({
    description: `${name} incremental`,
    edits,
    expectedSource: finalSource,
    source: initialSource,
  });
  const fresh = runParse({ description: `${name} fresh`, source: finalSource });
  assertCstOutputsEqual(
    `${name} incremental and fresh parses`,
    incremental,
    fresh,
  );
}
