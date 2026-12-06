import assert from "node:assert/strict";
import { test } from "node:test";
import Parser from "tree-sitter";
import language from "tree-sitter-dash";

test("Node.js language parses a quoted here-document and exposes node metadata and highlights", () => {
  const parser = new Parser();
  parser.setLanguage(language);
  assert.equal(parser.getLanguage(), language);
  const source = "cat <<'EOF'\n$HOME\nEOF\n";
  const root = parser.parse(source).rootNode;
  assert.equal(root.type, "program");
  assert.equal(root.hasError, false);
  assert.equal(root.text, source);
  assert.ok(
    language.nodeTypeInfo.some((node) => node.type === "program" && node.named),
  );
  const query = new Parser.Query(language, language.HIGHLIGHTS_QUERY);
  assert.deepEqual(
    query
      .captures(root)
      .filter(({ node }) => node.type === "here_document_end_text")
      .map(({ name, node }) => [
        name,
        node.text,
        node.startIndex,
        node.endIndex,
      ]),
    [["label", "EOF", 18, 21]],
  );
});
