import { test } from "node:test";
import {
  assertRepeatedColdParse,
  parseValidCst,
  writeSource,
} from "./support/parser.js";
import { scaleFactors, scalingWorkloads } from "./support/workloads.js";

const substitutionDepth = 128;
const wordBytes = 262_144;
const unfinishedLoopCount = 500;
const pendingDocumentCount = 256;
for (const [name, contents] of [
  [
    "nested substitutions",
    `: ${"$(".repeat(substitutionDepth)}printf value${")".repeat(substitutionDepth)}\n`,
  ],
  ["long word", `: ${"x".repeat(wordBytes)}\n`],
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

for (const { name, units, source } of scalingWorkloads) {
  for (const factor of scaleFactors) {
    test(`${name} preserves source through EOF at scale ${factor}`, () => {
      parseValidCst(writeSource(`${name}-${factor}`, source(units * factor)));
    });
  }
}
