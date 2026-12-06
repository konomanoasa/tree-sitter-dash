use std::ops::ControlFlow;
use tree_sitter::{
  ParseOptions, Parser, Query, QueryCursor, StreamingIterator,
};
use tree_sitter_dash as grammar;

#[test]
fn parses_source_and_exposes_node_types_and_highlights() {
  let source = "cat <<'EOF'\n$HOME\nEOF\n";
  let language = grammar::LANGUAGE.into();
  let mut parser = Parser::new();
  parser.set_language(&language).unwrap();
  assert_eq!(language.name(), Some("dash"));
  let tree = parser.parse(source, None).unwrap();
  let root = tree.root_node();
  assert_eq!(root.kind(), "program");
  assert_eq!(root.byte_range(), 0..source.len());
  assert!(!root.has_error(), "{}", root.to_sexp());

  assert!(grammar::NODE_TYPES.contains("\"program\""));
  let query = Query::new(&language, grammar::HIGHLIGHTS_QUERY).unwrap();
  let mut cursor = QueryCursor::new();
  let mut captures = cursor.captures(&query, root, source.as_bytes());
  let mut terminators = 0;
  while let Some((matched, index)) = captures.next() {
    let capture = matched.captures()[*index];
    if capture.node.kind() == "here_document_end_text" {
      assert_eq!(query.capture_names()[capture.index as usize], "label");
      assert_eq!(capture.node.byte_range(), 18..21);
      assert_eq!(capture.node.utf8_text(source.as_bytes()).unwrap(), "EOF");
      terminators += 1;
    }
  }
  assert_eq!(terminators, 1);
}

#[test]
fn resumed_substitutions_preserve_the_last_command_range() {
  let language = grammar::LANGUAGE.into();
  for (prefix, command, suffix, owns_boundary) in [
    (": $(echo a b c\n", "echo a b", "\n)", false),
    (": `echo one\necho one\n", "echo a b", "\n`", false),
    (": $(", "printf '%s' one two three four five", "\n)", true),
    (": `", "printf '%s' one two three four five;", "\n`", false),
    (
      ": `cat <<'A' <<B)word\nA\n$(\n",
      "echo a b",
      " #note\n)\nB\n`",
      true,
    ),
  ] {
    for removed in ["\\\n", "\0"] {
      let source = format!("{prefix}{command}{removed}{suffix}\n");
      let bytes = source.as_bytes();
      let end = prefix.len() + command.len();
      let mut parser = Parser::new();
      parser.set_language(&language).unwrap();
      let fresh = parser.parse(bytes, None).unwrap();
      let mut stop = |_: &tree_sitter::ParseState| ControlFlow::Break(());
      let options = ParseOptions::new().progress_callback(&mut stop);
      let mut read = |offset, _| &bytes[offset..];
      assert!(
        parser
          .parse_with_options(&mut read, None, Some(options))
          .is_none()
      );
      let resumed = parser.parse(bytes, None).unwrap();
      for tree in [fresh, resumed] {
        let root = tree.root_node();
        assert!(!root.has_error());
        let mut node = root.descendant_for_byte_range(end - 1, end).unwrap();
        while node.kind() != "complete_command" {
          node = node.parent().unwrap();
        }
        let list_end = end + removed.len();
        let command_end = if owns_boundary { list_end } else { end };
        assert_eq!(node.byte_range(), prefix.len()..command_end, "{source:?}");
        let commands = node.parent().unwrap();
        assert_eq!(commands.kind(), "complete_commands");
        assert_eq!(commands.end_byte(), list_end, "{source:?}");
      }
    }
  }
}
