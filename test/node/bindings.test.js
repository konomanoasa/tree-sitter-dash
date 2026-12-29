import assert from "node:assert/strict";
import { test } from "node:test";
import Parser from "tree-sitter";
import language from "tree-sitter-dash";

test("Node.js parses empty input and runs the bundled highlights query", () => {
  const parser = new Parser();
  parser.setLanguage(language);
  assert.equal(parser.getLanguage(), language);
  const root = parser.parse("").rootNode;
  assert.ok(root);
  assert.ok(language.nodeTypeInfo.length > 0);
  const query = new Parser.Query(language, language.HIGHLIGHTS_QUERY);
  query.captures(root);
});
