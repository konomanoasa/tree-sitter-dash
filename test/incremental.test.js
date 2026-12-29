import assert from "node:assert/strict";
import { test } from "node:test";
import language from "tree-sitter-dash";
import { sourceNodes } from "./support/cst.js";
import {
  applyEdits,
  assertIncrementalEqualsFresh,
  createParser,
  parseValidCst,
  runParse,
  writeSource,
} from "./support/parser.js";
import { editingWorkloads } from "./support/workloads.js";

test("NUL removal preserves incremental CSTs across source contexts", () => {
  for (const contents of [
    "if :; then :; fi\n",
    "cat <<'E'\nbody\nE\n",
    "cat <<E\nbody\n",
    ": a\\\nb\n",
  ]) {
    const decorated = `\0${Array.from(contents).join("\0")}\0`;
    const initial = writeSource("nul-edit-initial", decorated);
    const final = writeSource("nul-edit-final", contents);
    const remove = {
      byte: 0,
      deleteBytes: Buffer.byteLength(decorated),
      insert: contents,
    };
    assertIncrementalEqualsFresh(initial, final, contents, remove);
  }
});

test("deleting a UTF-8 byte triggers recovery until the character is restored", () => {
  for (const [prefix, character, suffix] of [
    ["printf '", "é", "' after\n"],
    ["cat <<'", "😀", "'\n$v\n😀\nprintf AFTER\n"],
  ]) {
    const source = prefix + character + suffix;
    const initial = writeSource("utf8-initial", source);
    const byte = Buffer.byteLength(prefix);
    const length = Buffer.byteLength(character);
    const repair = { byte, deleteBytes: length - 1, insert: character };
    for (let offset = 0; offset < length; offset += 1) {
      const name = `${character} missing byte ${offset}`;
      const damage = { byte: byte + offset, deleteBytes: 1, insert: "" };
      const broken = writeSource("utf8-broken", applyEdits(source, [damage]));
      for (const options of [
        { source: broken },
        { source: initial, edits: [damage], expectedSource: broken },
      ]) {
        assert.equal(
          runParse({ ...options, mode: "recovery" }).recovery,
          true,
          name,
        );
      }
      assertIncrementalEqualsFresh(initial, initial, name, damage, repair);
    }
  }
});

for (const [name, source, removed, inserted] of [
  ["a hex argument loses its final digit", ": $'\\x41Z'\n", "1", ""],
  ["an empty comment gains text", "#\n", "#", "#abc"],
  [
    "last command before a continuation",
    ": $(first\nlast\\\n\n)\n",
    "first\n",
    "",
  ],
  [
    "last backquoted command before NUL",
    ": `first\nlast\0\n`\n",
    "first\n",
    "",
  ],
  ["here delimiter", "cat <<E\nbody\nE\n", "E", "END"],
  ["here quote", "cat <<E\n$v\nE\n", "<<E", "<<'E'"],
  ["here terminator", "cat <<E\nbody\nE\n", "body\nE", "body"],
  [
    "here multiline delimiter",
    'cat <<"a\nb"\nbody\na\nb\n',
    '"a\nb"',
    '"c\nd"',
  ],
  [
    "here multiline terminator",
    'cat <<"a\nb"\nbody\na\nb\n',
    "body\na\nb",
    "body\na\nX",
  ],
  [
    "here multiline tab",
    'cat <<-"a\n\tb"\nbody\n\ta\n\tb\n',
    "body\n\ta\n\tb",
    "body\n\ta\nb",
  ],
  [
    "here newline-only delimiter",
    "cat <<$'\\n'\nbody\n\n\n",
    "$'\\n'",
    "$'a\\n'",
  ],
  ["here continuation", "cat <<E\nE\n", "\nE", "\nE\\\n"],
  ["here nested", "cat <<E\n$(printf x)\nE\n", "x", "'a\nE\nb'"],
  [
    "bracket lookahead resumes the here-document after a nested delimiter line",
    `cat <<E\n\${v#[$(printf '%s' '\nX\n')]}\nE\n`,
    "\nX\n",
    "\nE\n",
  ],
  ["here empty delimiter", "cat <<E\nbody\nE\n", "<<E", "<<''"],
  ["here literal command", "cat <<'$(if)'\nbody\n$(if)\n", "if", "a|"],
  ["here EOF backslash", "cat <<E", "E", "E\\"],
  ["here arithmetic escape", "cat <<$((1))", "1", "\\)"],
  ["here quoted backquote", "cat <<`'ab'`", "ab", "a`b"],
  ["here unfinished double quote", 'cat <<`"x`\n$v\n`x`\n', '"x', '"x"'],
  ["here earlier quote", 'cat <<""`"x`\n$v\n`x`\n', '""', ""],
  ["here parameter prefix", `cat <<\${a}`, `\${a}`, `\${a'}`],
  ["parameter value operator", `: \${a:-word}\n: after\n`, ":-", ":+"],
  ["parameter operator continuation", `: \${a:-word}\n`, ":-", ":\\\n-"],
  ["parameter operand lookahead", `: $((\${a:-2}))\n: after\n`, "2", "')'"],
  [
    "here multibyte parameter prefix",
    `cat <<"\${é}"\nBODY\n\${}\nprintf AFTER\n`,
    "é",
    "'",
  ],
  [
    "here multibyte length prefix",
    `cat <<"\${#é}"\nBODY\n\${#é}\nprintf AFTER\n`,
    "é",
    "😀",
  ],
  ["backquote remainder repair", ': `printf x) ignored "`\n', ")", ""],
  ["backquote remainder separator", ": `printf x)ignored`\n", ")", ";"],
  [
    "backquote remainder moves from the command to the substitution",
    ": `f() g() (:) >out) tail`\n",
    "(:)",
    "printf x",
  ],
  ["backquote extra word repair", ': `(printf x) ignored "`\n', "ignored", ""],
  ["backquote extra word", ': `(printf x) ignored "`\n', "ignored", "'word'"],
  ["backquote here boundary", ": `cat <<E)E\n`\n", ")", ";"],
  ["backquote pending EOF", ": `cat <<E)`\n", ")", ""],
  [
    "backquote pending quoted body",
    ": `cat <<A)$(printf X)\n`\n",
    "<<A",
    "<<'A'",
  ],
  [
    "backquote pending first substitution",
    ": `cat <<A)$(:)$(printf X)\n`\n",
    "$(:)",
    "",
  ],
  [
    "backquote pending arithmetic",
    ": `cat <<A)$((1))$(printf X)\n`\n",
    "$((1))",
    "$(first)",
  ],
  [
    "backquote pending nested parameter",
    `: \`cat <<A)\${v:-$(first)}$(second)\n\`\n`,
    "$(first)",
    "literal",
  ],
  ["backquote pending newline", ": `cat <<A)$(printf X)\n`\n", ")$", "\n$"],
  ["word", "printf alpha\n", "alpha", "beta"],
  ["descriptor", ": 9>out\n", "9", "10"],
  ["function body", "f() printf x\n", "printf", "echo"],
  [
    "function close after Unicode content",
    "f() { printf '終😀'; }\n: after\n",
    "}",
    "",
  ],
  ["if keyword", "if :; then :; fi\n: after\n", "then", ""],
  ["for header newline", "for x; do :; done\n", ";", "\n;"],
  [
    "for header comments",
    "for x\n; do :; done\n",
    "\n",
    " # header\n\n# gap\n",
  ],
  ["continued keyword", "i\\\nf :; then :; fi\n", "i\\\nf", "if"],
  ["UTF-8 word", "printf 日本語\n", "日本語", "文字列"],
  ["arithmetic evaluation", ": $((1+2))\n", "2", "@"],
  ["arithmetic substitution", ": $((1+2))\n", "2", `\${v:-3}`],
  ["arithmetic empty", ": $((1))\n", "1", " "],
  ["arithmetic close", ": $((1+2))\n", "))", ""],
  ["declaration name", "export x=~\n", "export", "printf"],
  ["quoted declaration", "export x=~\n", "export", "'export'"],
  ["forwarding option", "command -- export x=~\n", "--", "-v"],
  ["pattern negation", ": [!a]\n", "!", "^"],
]) {
  test(`${name}: edits and repairs match fresh parsing`, () => {
    const offset = source.indexOf(removed);
    assert.notEqual(offset, -1, name);
    const byte = Buffer.byteLength(source.slice(0, offset));
    const initial = writeSource(`${name}-initial`, source);
    const edit = {
      byte,
      deleteBytes: Buffer.byteLength(removed),
      insert: inserted,
    };
    const repair = {
      byte,
      deleteBytes: Buffer.byteLength(inserted),
      insert: removed,
    };
    assertIncrementalEqualsFresh(initial, initial, name, edit, repair);
    if (inserted) {
      const final =
        source.slice(0, offset) +
        inserted +
        source.slice(offset + removed.length);
      assertIncrementalEqualsFresh(
        initial,
        writeSource(`${name}-final`, final),
        name,
        edit,
      );
    }
  });
}

for (const { name, source: contents, edits, recovery } of editingWorkloads()) {
  test(`dash: ${name} preserves structure after editing`, () => {
    const source = writeSource(`${name}-initial`, contents);
    const final = writeSource(`${name}-edited`, applyEdits(contents, edits));
    if (recovery) {
      runParse({ source, edits, expectedSource: final, mode: "recovery" });
    } else {
      assertIncrementalEqualsFresh(source, final, name, ...edits);
    }
  });
}

test("here-document layout roles stay consistent after inserting and removing a terminator", () => {
  const sources = [
    "<<ZZQ\n$(<<E\nE\nuntil(z);do>f;x&(<<'E'\nE\nf ) done)\nZZQ\n",
    "<<OUT\n$(<<E\nE\nprintf x)\nOUT\n",
    "cat <<OUT\n$(if :; then printf x; fi)\nOUT\n",
    "<<'OUT'\n$(if :; then printf x; fi)\nOUT\n",
    "<<-OUT\n\t$(printf x)\n\tOUT\n",
    "<<A <<B\n$(printf first)\nA\n$(printf second)\nB\n",
    "<<OUT\n$(printf x)\nOUT\nprintf after\n",
    "<<OUT\n$(printf x)\nOUT\n# trailing comment\n",
    "echo $(<<OUT\n$(printf x)\nOUT\n)\n",
  ];
  for (const [index, source] of sources.entries()) {
    const byte = source.indexOf("\n");
    const modified = `${source.slice(0, byte)};${source.slice(byte)}`;
    const before = writeSource(`document-role-${index}-before`, source);
    const after = writeSource(`document-role-${index}-after`, modified);
    const insert = { byte, deleteBytes: 0, insert: ";" };
    const remove = { byte, deleteBytes: 1, insert: "" };
    assertIncrementalEqualsFresh(
      before,
      after,
      `insert terminator ${index}`,
      insert,
    );
    assertIncrementalEqualsFresh(
      after,
      before,
      `remove terminator ${index}`,
      remove,
    );
    assertIncrementalEqualsFresh(
      before,
      before,
      `roundtrip terminator ${index}`,
      insert,
      remove,
    );
  }
});

for (const { prefix, command, suffix, ownsBoundary } of [
  {
    prefix: ": $(echo a b c\n",
    command: "echo a b",
    suffix: "\n)",
    ownsBoundary: false,
  },
  {
    prefix: ": `echo one\necho one\n",
    command: "echo a b",
    suffix: "\n`",
    ownsBoundary: false,
  },
  {
    prefix: ": $(",
    command: "printf '%s' one two three four five",
    suffix: "\n)",
    ownsBoundary: true,
  },
  {
    prefix: ": `",
    command: "printf '%s' one two three four five;",
    suffix: "\n`",
    ownsBoundary: false,
  },
  {
    prefix: ": `cat <<'A' <<B)word\nA\n$(\n",
    command: "echo a b",
    suffix: " #note\n)\nB\n`",
    ownsBoundary: true,
  },
]) {
  for (const removed of ["\\\n", "\0"]) {
    const source = `${prefix}${command}${removed}${suffix}\n`;
    test(`resuming ${JSON.stringify(source)} preserves the last command range`, () => {
      const parser = createParser(language);
      const end = prefix.length + command.length;
      const listEnd = end + removed.length;
      const fresh = parser.parse(source);
      assert.equal(
        parser.parse(source, null, { progressCallback: () => true }),
        null,
      );
      const resumed = parser.parse(source);
      for (const [stage, tree] of Object.entries({ fresh, resumed })) {
        const root = tree.rootNode;
        assert.equal(root.hasError, false, stage);
        let node = root.descendantForIndex(end - 1, end);
        while (node.type !== "complete_command") {
          const parent = node.parent;
          assert.ok(parent, stage);
          node = parent;
        }
        assert.equal(node.startIndex, prefix.length, stage);
        assert.equal(node.endIndex, ownsBoundary ? listEnd : end, stage);
        const commands = node.parent;
        assert.ok(commands, stage);
        assert.equal(commands.type, "complete_commands", stage);
        assert.equal(commands.endIndex, listEnd, stage);
      }
    });
  }
}

test("colon-brace edits preserve boundaries and repair to the fresh CST", () => {
  for (const [source, removed, inserted, mode] of [
    [`: \${a:-word}tail\n`, ":-", ":}", "valid"],
    [`: \${a:}word}tail\n`, ":}", ":-", "valid"],
    [`: "\${a:}word}tail"\n`, ":}", ":+", "valid"],
    [`: \${a:}word}tail\n`, ":}", ":\\\n}", "valid"],
    [`: \${a:\0}word}tail\n`, "}word", "-word", "valid"],
    [`: \${a:\\\0\n}word}tail\n`, "}word", "-word", "valid"],
    [`: \${a:}word}tail\n`, "a", "01", "valid"],
    [`: \${a:}word}tail\n`, "a", "#", "recovery"],
    [`: \${a:}word}tail\n`, "a", "#a", "recovery"],
    [`: \${a:}word}tail\n`, ":}", ":", "recovery"],
    [`: \${a:}word}tail\n`, "word}", "word", "recovery"],
    [`: \${a:}word}tail\n`, "word", `\${b:}x}`, "valid"],
    [`: \${outer:-\${a:}word}tail}\n`, ":}word", ":-word", "valid"],
    [`v=\${a:-word}\n`, ":-", ":}", "valid"],
    [`: $((1+\${a:-2}))\n`, ":-", ":}", "valid"],
    [`: $((@ \${a:})} ))\n`, ")}", "\\)}", "valid"],
    [`: $(printf '%s' \${a:})})\n`, ":}", ":-", "valid"],
    [`: \`printf '%s' \${a:})}\`\n`, ":}", ":-", "valid"],
    [`cat <<E\n\${a:}word}tail\nE\n`, ":}", ":-", "valid"],
    [`cat <<E\n\${a:}word}tail\nE\n`, ":}", ":", "recovery"],
  ]) {
    const byte = source.indexOf(removed);
    assert.notEqual(byte, -1);
    const edit = { byte, deleteBytes: removed.length, insert: inserted };
    const repair = { byte, deleteBytes: inserted.length, insert: removed };
    const initial = writeSource("colon-brace-edit", source);
    const changed = writeSource(
      "colon-brace-edited",
      applyEdits(source, [edit]),
    );
    if (mode === "valid") {
      assertIncrementalEqualsFresh(initial, changed, source, edit);
    } else {
      assert.equal(runParse({ source: changed, mode }).recovery, true, source);
      assert.equal(
        runParse({
          source: initial,
          edits: [edit],
          expectedSource: changed,
          mode,
        }).recovery,
        true,
        source,
      );
    }
    assertIncrementalEqualsFresh(initial, initial, source, edit, repair);
  }
});

for (const [name, escapeText, extra] of [
  ["hexadecimal two-digit limit", "\\x41", "2"],
  ["octal three-digit limit", "\\123", "4"],
  ["short Unicode four-digit limit", "\\u0041", "2"],
  ["long Unicode eight-digit limit", "\\U00000041", "2"],
]) {
  for (const [context, prefix, suffix, spelling] of [
    ["ordinary", ": $'", "'\n", escapeText],
    ["backquote", ": `: $'", "'`\n", `\\${escapeText}`],
  ]) {
    test(`${context} ${name}: inserting and removing a digit preserves the escape boundary`, () => {
      const initialText = `${prefix}${spelling}g${suffix}`;
      const finalText = `${prefix}${spelling}${extra}g${suffix}`;
      const initial = writeSource(`${name}-before`, initialText);
      const final = writeSource(`${name}-after`, finalText);
      const byte = Buffer.byteLength(prefix + spelling);
      const edit = { byte, deleteBytes: 0, insert: extra };
      const restore = { byte, deleteBytes: 1, insert: "" };
      for (const [file, text, tail] of [
        [initial, initialText, "g"],
        [final, finalText, `${extra}g`],
      ]) {
        const nodes = sourceNodes(parseValidCst(file), text);
        assert.deepEqual(
          nodes
            .filter(({ type }) => type === "dollar_single_quote_escape")
            .map(({ text, start, end }) => [text, start, end]),
          [[spelling, Buffer.byteLength(prefix), byte]],
        );
        assert.deepEqual(
          nodes
            .filter(({ type }) => type === "dollar_single_quote_text")
            .map(({ text }) => text),
          [tail],
        );
      }
      assertIncrementalEqualsFresh(initial, final, name, edit);
      assertIncrementalEqualsFresh(final, initial, name, restore);
      assertIncrementalEqualsFresh(initial, initial, name, edit, restore);
    });
  }
}

for (const { name, source, remove, insert, counts } of [
  {
    name: "joining a digit to a redirect turns an argument into a descriptor",
    source: "echo 2 >&1\n",
    remove: "2 ",
    insert: "2",
    counts: [["io_number", 0, 1]],
  },
  {
    name: "a final case item gains an explicit terminator",
    source: "case x in a) :;; b) echo B\nesac\n",
    remove: "B\n",
    insert: "B;;\n",
    counts: [
      ["case_item_ns", 1, 0],
      ["case_item", 1, 2],
      ["dsemi", 1, 2],
    ],
  },
  {
    name: "a line continuation turns the here-document delimiter into body text",
    source: "cat <<E\nx\\\\\nE\nprintf AFTER\n",
    remove: "x\\\\",
    insert: "x\\",
    counts: [
      ["here_document_end", 1, 0],
      ["cmd_name", 2, 1],
      ["line_continuation", 0, 1],
    ],
  },
  {
    name: "quoted command spelling enables declaration assignments",
    source: '"exporx" X=~\n',
    remove: 'x"',
    insert: 't"',
    counts: [
      ["assignment_value", 0, 1],
      ["tilde_expansion", 0, 1],
    ],
  },
  {
    name: "quoting the tilde removes expansion classification",
    source: ": ~root/tail\n",
    remove: "~",
    insert: '"~"',
    counts: [["tilde_expansion", 1, 0]],
  },
  {
    name: "a quoted wildcard becomes active after quote removal",
    source: ": '*'\n",
    remove: "'*'",
    insert: "*",
    counts: [
      ["pattern_star_source", 0, 1],
      ["single_quoted", 1, 0],
    ],
  },
  {
    name: "an empty quote after the username makes the whole tilde prefix literal",
    source: "echo ~root/home\n",
    remove: "/",
    insert: '""/',
    counts: [
      ["tilde_expansion", 1, 0],
      ["double_quoted", 0, 1],
    ],
  },
  {
    name: "a parameter in a username restores the enclosing assignment bracket",
    source: "x=[a:~user]:~other\n",
    remove: "user",
    insert: "$user",
    counts: [
      ["tilde_expansion", 2, 1],
      ["pattern_bracket_source", 0, 1],
    ],
  },
  {
    name: "a path separator splits a bracket and exposes its wildcard",
    source: "echo [a*]\n",
    remove: "a*",
    insert: "a/*",
    counts: [
      ["pattern_bracket_source", 1, 0],
      ["pattern_star_source", 0, 1],
    ],
  },
  {
    name: "moving an argument into a redirect preserves its complete set",
    source: "echo [a/b] [c/d]\n",
    remove: "echo ",
    insert: "echo >",
    counts: [["pattern_bracket_source", 0, 1]],
  },
  {
    name: "a closing bracket changes literal source into a pattern",
    source: ": [ab\n",
    remove: "ab",
    insert: "ab]",
    counts: [["pattern_bracket_source", 0, 1]],
  },
  {
    name: "a command separator resets declaration argument context",
    source: "export x=~ y=~\n",
    remove: " y=",
    insert: "; printf y=",
    counts: [
      ["assignment_value", 2, 1],
      ["tilde_expansion", 2, 1],
    ],
  },
  {
    name: "an assignment colon opens a second tilde prefix",
    source: "x=~root/path\n",
    remove: "/path",
    insert: ":~user",
    counts: [["tilde_expansion", 1, 2]],
  },
  {
    name: "the outer operator controls nested assignment colons",
    source: `export x=\${v:-\${w:+~:~}}:~\n`,
    remove: ":-",
    insert: ":=",
    counts: [["tilde_expansion", 3, 2]],
  },
  {
    name: "escaping an operand colon restores a complete bracket expression",
    source: `x=\${v:-[a:~/]}\n`,
    remove: "a:",
    insert: "a\\:",
    counts: [
      ["tilde_expansion", 1, 0],
      ["pattern_bracket_source", 0, 1],
    ],
  },
  {
    name: "declaration arguments inherit assignment tildes across line continuations",
    source: `echo x=\${v:-a:\\\n~}\n`,
    remove: "echo",
    insert: "export",
    counts: [["tilde_expansion", 0, 1]],
  },
]) {
  test(`${name}: edits and restoration preserve classification`, () => {
    const offset = source.indexOf(remove);
    assert.notEqual(offset, -1);
    const edit = {
      byte: Buffer.byteLength(source.slice(0, offset)),
      deleteBytes: Buffer.byteLength(remove),
      insert,
    };
    assertClassificationEdit(name, source, edit, counts);
  });
}

function assertClassificationEdit(name, source, edit, counts) {
  const finalText = applyEdits(source, [edit]).toString();
  const initial = writeSource(`${name}-initial`, source);
  const final = writeSource(`${name}-final`, finalText);
  for (const [file, text, changed] of [
    [initial, source, false],
    [final, finalText, true],
  ]) {
    const nodes = sourceNodes(parseValidCst(file), text);
    for (const [type, before, after] of counts) {
      assert.equal(
        nodes.filter((node) => node.type === type).length,
        changed ? after : before,
        `${name}: ${changed ? "edited" : "initial"} ${type}`,
      );
    }
  }
  const restore = {
    byte: edit.byte,
    deleteBytes: Buffer.byteLength(edit.insert),
    insert: Buffer.from(source)
      .subarray(edit.byte, edit.byte + edit.deleteBytes)
      .toString(),
  };
  assertIncrementalEqualsFresh(initial, final, `${name}: edit`, edit);
  assertIncrementalEqualsFresh(final, initial, `${name}: restore`, restore);
  assertIncrementalEqualsFresh(
    initial,
    initial,
    `${name}: roundtrip`,
    edit,
    restore,
  );
}

for (const { name, pattern, edit, counts } of [
  {
    name: "trailing hyphen gains a range endpoint",
    pattern: "[a-]",
    edit: { byte: 3, deleteBytes: 0, insert: "z" },
    counts: [["pattern_bracket_range_operator_source", 0, 1]],
  },
  {
    name: "range endpoint becomes a literal hyphen",
    pattern: "[a-z]",
    edit: { byte: 3, deleteBytes: 1, insert: "-" },
    counts: [["pattern_bracket_range_operator_source", 1, 1]],
  },
  {
    name: "negation disappears after inserting a first member",
    pattern: "[!a]",
    edit: { byte: 1, deleteBytes: 0, insert: "b" },
    counts: [["pattern_bracket_negation_source", 1, 0]],
  },
  {
    name: "changing a class name moves the closing bracket",
    pattern: "[[:alpha:]]",
    edit: { byte: 3, deleteBytes: 5, insert: "word" },
    counts: [["pattern_character_class_source", 1, 0]],
  },
  {
    name: "character class becomes ordinary bracket punctuation",
    pattern: "[[:alpha:]]",
    edit: { byte: 2, deleteBytes: 7, insert: ".alpha." },
    counts: [["pattern_character_class_source", 1, 0]],
  },
  {
    name: "removing a class delimiter preserves the outer bracket",
    pattern: "[[:alpha:]]",
    edit: { byte: 8, deleteBytes: 1, insert: "" },
    counts: [
      ["pattern_character_class_source", 1, 0],
      ["pattern_bracket_source", 1, 1],
    ],
  },
  {
    name: "an unclosed bracket keeps a following wildcard active",
    pattern: "[ab*",
    edit: { byte: 4, deleteBytes: 0, insert: "]" },
    counts: [
      ["pattern_bracket_source", 0, 1],
      ["pattern_star_source", 1, 0],
    ],
  },
]) {
  for (const [context, prefix, suffix] of [
    ["argument", "printf ", "\n"],
    ["case", "case x in ", ") :;; esac\n"],
    ["quoted parameter pattern", ': "${v#', '}"\n'],
  ]) {
    test(`${context}: ${name} after editing and restoration`, () => {
      assertClassificationEdit(
        `${context}: ${name}`,
        prefix + pattern + suffix,
        { ...edit, byte: Buffer.byteLength(prefix) + edit.byte },
        counts,
      );
    });
  }
}

for (const { name, expression, edit, counts } of [
  {
    name: "parameter bytes complete a hexadecimal literal",
    expression: `0x\${digits}`,
    edit: { byte: 2, deleteBytes: 9, insert: "F" },
    counts: [
      ["arithmetic_source", 1, 0],
      ["arithmetic_number", 0, 1],
    ],
  },
  {
    name: "removing parentheses from an assignment target makes it a variable",
    expression: "((x))+=2",
    edit: { byte: 0, deleteBytes: 5, insert: "x" },
    counts: [
      ["arithmetic_source", 1, 0],
      ["arithmetic_assignment_expression", 0, 1],
      ["parenthesized_arithmetic_source", 2, 0],
    ],
  },
  {
    name: "a numeric assignment target becomes a variable",
    expression: "1=2",
    edit: { byte: 0, deleteBytes: 1, insert: "x" },
    counts: [
      ["arithmetic_source", 1, 0],
      ["arithmetic_assignment_expression", 0, 1],
    ],
  },
  {
    name: "a missing binary operand is completed",
    expression: "1+",
    edit: { byte: 2, deleteBytes: 0, insert: "2" },
    counts: [
      ["arithmetic_source", 1, 0],
      ["arithmetic_binary_expression", 0, 1],
    ],
  },
  {
    name: "a conditional expression gains its false branch",
    expression: "a?b:",
    edit: { byte: 4, deleteBytes: 0, insert: "c" },
    counts: [
      ["arithmetic_source", 1, 0],
      ["arithmetic_conditional_expression", 0, 1],
    ],
  },
  {
    name: "quotes change a structured sum into arithmetic source",
    expression: "1+2",
    edit: { byte: 2, deleteBytes: 1, insert: '"2"' },
    counts: [
      ["arithmetic_source", 0, 1],
      ["arithmetic_binary_expression", 1, 0],
    ],
  },
  {
    name: "a vertical tab invalidates arithmetic layout",
    expression: "1 +2",
    edit: { byte: 1, deleteBytes: 1, insert: "\v" },
    counts: [
      ["arithmetic_source", 0, 1],
      ["arithmetic_binary_expression", 1, 0],
    ],
  },
]) {
  for (const [context, prefix, suffix] of [
    ["ordinary arithmetic", "echo $((", "))\n"],
    ["quoted arithmetic", 'echo "$((', '))"\n'],
    ["parameter operand arithmetic", 'echo "${v:-$((', '))}"\n'],
    ["here-document arithmetic", "cat <<E\n$((", "))\nE\n"],
  ]) {
    test(`${context}: ${name} after editing and restoration`, () => {
      assertClassificationEdit(
        `${context}: ${name}`,
        prefix + expression + suffix,
        { ...edit, byte: Buffer.byteLength(prefix) + edit.byte },
        counts,
      );
    });
  }
}
