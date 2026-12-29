import assert from "node:assert/strict";
import { test } from "node:test";
import { sourceNodes } from "./support/cst.js";
import {
  assertIncrementalEqualsFresh,
  assertRepeatedColdParse,
  runParse,
  writeSource,
} from "./support/parser.js";

const commentRecoveryCases = [
  ...["()", ")", ";", "&", "|", "&&", "||", "fi"].map((token) => [
    `stray ${token}`,
    "",
    token,
    " ",
    "# printf COMMENT",
    "\necho AFTER\n",
  ]),
  ["missing command after !", "", "!", " ", "# it's", "\necho AFTER\n"],
  ["EOF", "", ")", " ", "# printf COMMENT", ""],
  ["empty EOF comment", "", "fi", " ", "#", ""],
  ["EOF backslash", "", "&&", " ", "# printf COMMENT\\", ""],
  ["adjacent operator", "", ";", "", "# printf COMMENT", "\necho AFTER\n"],
  ["tab", "", ")", "\t", "# printf COMMENT", "\necho AFTER\n"],
  [
    "continued boundary",
    "",
    "fi",
    " \\\n",
    "# printf COMMENT",
    "\necho AFTER\n",
  ],
  ["raw newline", "", ")", " ", "# printf COMMENT\\", "\necho AFTER\n"],
  ["NUL and Unicode", "", ")", " ", `# 日\0本語 \${:}`, "\necho AFTER\n"],
  [
    "after a command",
    "echo BEFORE; ",
    ")",
    " ",
    "# printf COMMENT",
    "\necho AFTER\n",
  ],
  [
    "command substitution",
    "echo $(",
    "&&",
    " ",
    `# ) \${:}`,
    "\necho AFTER\n)\n",
    ":",
    `$(&& # ) \${:}\necho AFTER\n)`,
  ],
  [
    "backquote substitution",
    "echo `",
    "&&",
    " ",
    `# \${:}`,
    "\necho AFTER`\n",
    ":",
    `\`&& # \${:}\necho AFTER\``,
  ],
  ["backquote boundary", "echo `", "&&", " ", `# \${:}`, "`\necho AFTER\n"],
  [
    "pending here-document",
    "cat <<END; ",
    ")",
    " ",
    "# printf COMMENT",
    "\nbody\nEND\necho AFTER\n",
  ],
  [
    "redirection word",
    "echo >`2>",
    ";",
    "` ",
    "# printf COMMENT",
    "\necho AFTER\n",
  ],
  [
    "operator after a word",
    "echo BEFORE",
    ")",
    " \t ",
    "# printf COMMENT",
    "\necho AFTER\n",
  ],
  [
    "hash after a stray closing parenthesis",
    "echo a",
    ")",
    "",
    "# c",
    "\necho AFTER\n",
    "",
  ],
  [
    "apostrophe in a comment after a stray closing parenthesis",
    "echo a",
    ")",
    "",
    "# it's",
    "\necho AFTER\n",
    ";",
  ],
  [
    "EOF comment after a stray double semicolon",
    "echo a",
    ";;",
    "",
    "# c",
    "",
    ";",
  ],
  [
    "line continuation between an operator and a hash",
    "echo a",
    ")",
    "\\\n",
    "# c",
    "\necho AFTER\n",
    "",
  ],
  [
    "comment adjacent to an operator before a here-document body",
    "cat <<END a",
    ")",
    "",
    "# c",
    "\nbody\nEND\necho AFTER\n",
    "",
  ],
];
for (const [
  name,
  before,
  token,
  gap,
  comment,
  after,
  replacement = ":",
  ...enclosingWords
] of commentRecoveryCases) {
  test(`recovery preserves comment boundaries and repair restores the CST: ${name}`, () => {
    const damagedText = `${before}${token}${gap}${comment}${after}`;
    const validText = `${before}${replacement}${gap}${comment}${after}`;
    const damaged = writeSource(`${name}-comment-damaged`, damagedText);
    const valid = writeSource(`${name}-comment-valid`, validText);
    const byte = Buffer.byteLength(before);
    const damage = {
      byte,
      deleteBytes: Buffer.byteLength(replacement),
      insert: token,
    };
    const repair = {
      byte,
      deleteBytes: Buffer.byteLength(token),
      insert: replacement,
    };
    const start = Buffer.byteLength(before + token + gap);
    const end = start + Buffer.byteLength(comment);
    for (const options of [
      { source: damaged },
      { source: valid, edits: [damage], expectedSource: damaged },
    ]) {
      const result = runParse({ ...options, mode: "recovery" });
      assert.equal(result.recovery, true, name);
      const nodes = sourceNodes(result.output, damagedText);
      assert.deepEqual(
        nodes
          .filter(({ type }) => type === "comment")
          .map(({ start, end, text }) => ({ start, end, text })),
        [{ start, end, text: comment }],
        name,
      );
      assert.deepEqual(
        nodes
          .filter(
            (node) =>
              node.type === "word" && node.start < end && node.end > start,
          )
          .map((node) => node.text),
        enclosingWords,
        `${name}: words overlapping the comment`,
      );
      if (after.includes("echo AFTER")) {
        assert.ok(
          nodes.some(
            ({ type, text }) =>
              type === "simple_command" && text === "echo AFTER",
          ),
          name,
        );
      }
    }
    assertRepeatedColdParse("recovery", damaged, name);
    assertIncrementalEqualsFresh(damaged, valid, `${name}: repair`, repair);
    assertIncrementalEqualsFresh(
      valid,
      valid,
      `${name}: roundtrip`,
      damage,
      repair,
    );
  });
}

test("a hash adjoining a word stays literal even when the word follows a skipped operator", () => {
  for (const [source, word, mode] of [
    ["echo a# c\n", "a#", "valid"],
    ['echo a)""# c\n', '""#', "recovery"],
    ["echo a)$(x)# c\n", "$(x)#", "recovery"],
    ["echo a)\\)# c\n", "\\)#", "recovery"],
  ]) {
    const result = runParse({ source: writeSource("word-hash", source), mode });
    assert.equal(result.recovery, mode === "recovery", source);
    const nodes = sourceNodes(result.output, source);
    assert.ok(
      nodes.some((node) => node.type === "word" && node.text === word),
      source,
    );
    assert.ok(!nodes.some((node) => node.type === "comment"), source);
  }
});

test("a word that cannot start or that recovery leaves does not keep its context for later commands", () => {
  for (const before of [
    "echo >2>",
    "echo <0<",
    "{ :; } >2>&1",
    "case 2> in",
    "case x in 2<) ;; esac",
    "case x in a|2>) ;; esac",
    "echo >`2>;`",
    "echo >`2>;` >`2>;`",
    "case x in a|`in|`) ;; esac",
    "echo [a`2>;`b c",
    "x=[a`2>;`b c",
    `echo \${p#[a\`2>;\`b} c`,
    `echo "\${p#[a\`2>;\`b}"`,
  ]) {
    const source = `${before}\n) # printf COMMENT\necho [a/b] [c]d AFTER\n`;
    const result = runParse({
      source: writeSource("abandoned-word", source),
      mode: "recovery",
    });
    assert.equal(result.recovery, true, before);
    const nodes = sourceNodes(result.output, source);
    assert.deepEqual(
      nodes.filter(({ type }) => type === "comment").map(({ text }) => text),
      ["# printf COMMENT"],
      before,
    );
    assert.ok(
      nodes.some(
        ({ type, text }) =>
          type === "simple_command" && text === "echo [a/b] [c]d AFTER",
      ),
      before,
    );
    for (const [text, types] of [
      ["[a/b]", ["literal", "word"]],
      ["[c]", ["pattern_bracket_source"]],
    ]) {
      assert.deepEqual(
        nodes
          .filter((node) => node.text === text)
          .map(({ type }) => type)
          .sort(),
        types,
        `${before}: ${text}`,
      );
    }
  }
});

test("a command name after an assignment or a redirection word that recovery leaves is outside its context", () => {
  for (const source of [
    "x=a) [c/d] e\n",
    "export x=a;; [c/d] e\n",
    `x=a\${} [c/d] e\n`,
    "echo >`2>;` [c/d] e\n",
    "echo >`2>;`&&[c/d] e\n",
  ]) {
    const result = runParse({
      source: writeSource("abandoned-context", source),
      mode: "recovery",
    });
    assert.equal(result.recovery, true, source);
    assert.deepEqual(
      sourceNodes(result.output, source)
        .filter(({ text }) => text === "[c/d]")
        .map(({ type }) => type)
        .sort(),
      ["cmd_name", "literal", "word"],
      source,
    );
  }
});

const recoveryCases = [
  ["backquote pending token", ": `cat <<A)$(printf X)\n`\n", ")$", ";;$"],
  ["parameter colon before close", `: \${a:-}\n`, ":-", ":"],
  ["unquoted parameter", `echo \${x:-value}\n`, ":-", "!"],
  ["quoted parameter", `echo "\${x:-value}"\n`, ":-", "!"],
  ["nested parameter", `echo \${outer:-\${x:-value}}\n`, "x:-", "x!"],
  ["quoted substitution", `echo "$(echo \${x:-value})"\n`, ":-", "!"],
  ["here parameter", `cat <<END\n\${x:-value}\nEND\n`, ":-", "!"],
  [
    "here substitution parameter",
    `cat <<END\n$(echo \${x:-value})\nEND\n`,
    ":-",
    "!",
  ],
];
for (const [name, opening, closing] of [
  ["arithmetic", "echo ", "\n"],
  ["quoted arithmetic", 'echo "', '"\n'],
  ["here arithmetic", "cat <<END\n", "\nEND\n"],
  ["function arithmetic", "f() { echo ", "; }\n"],
  ["command arithmetic", "echo $(echo ", ")\n"],
  ["backquote arithmetic", "echo `echo ", "`\n"],
]) {
  for (const depth of [1, 4]) {
    const body = `${opening}${"$((1+".repeat(depth)}\${x:-1}${"))".repeat(depth)}${closing}`;
    for (const [removed, inserted] of [
      [":-", "!"],
      ["}", ""],
    ]) {
      recoveryCases.push([
        `${name} depth ${depth} damaged ${removed}`,
        body,
        removed,
        inserted,
      ]);
    }
  }
}
for (const { name, opening, closing, depth } of [
  {
    name: "here arithmetic open quote",
    opening: "cat <<END\n",
    closing: "\nEND\n",
    depth: 4,
  },
  {
    name: "function arithmetic open quote",
    opening: "f() { echo ",
    closing: "; }\n",
    depth: 1,
  },
]) {
  const parentheses = "))".repeat(depth);
  const parameter = `\${x:-$(echo "a")}`;
  const body = `${opening}${"$((1+".repeat(depth)}${parameter}${parentheses}${closing}`;
  for (const closed of [true, false]) {
    recoveryCases.push([
      `${name} ${closed ? "closed" : "unclosed"}`,
      body,
      `${parameter}${parentheses}`,
      `\${x!$(echo "a)}${closed ? parentheses : ""}`,
    ]);
  }
}
const nestingDepth = 3;
for (const [name, opening, closing] of [
  ["while", "while :; do\n", "done\n"],
  ["until", "until :; do\n", "done\n"],
  ["case", "case x\nin\nx)\n", ";; esac\n"],
  ["assignment", 'x="$(\n', ')"\n'],
  ["here-document", "cat <<END # body\n$(\n", ")\nEND\n"],
  ["word parts", 'echo prefix"quoted"$(\n', ")\n"],
  ["quoted parts", `echo "one\${x:-a}$(\n`, ')"\n'],
  ["initial quoted parts", `"one\${x:-a}$(\n`, ')"\n'],
]) {
  const prefix = opening.repeat(nestingDepth);
  const suffix = closing.repeat(nestingDepth);
  recoveryCases.push([
    `nested ${name}`,
    `${prefix}echo \${x:-value}\n${suffix}`,
    `}\n${suffix}`,
    "\n",
  ]);
}
for (const [name, body, removed, inserted] of recoveryCases) {
  test(`repairs restore parameter contexts and nested structures: ${name}`, () => {
    const contents = `echo BEFORE\n${body}echo AFTER\n`;
    const offset = contents.indexOf(removed);
    assert.notEqual(offset, -1, name);
    const broken =
      contents.slice(0, offset) +
      inserted +
      contents.slice(offset + removed.length);
    const initial = writeSource(`${name}-valid`, contents);
    const damaged = writeSource(`${name}-damaged`, broken);
    assert.equal(
      runParse({ source: damaged, mode: "recovery" }).recovery,
      true,
      name,
    );
    assertRepeatedColdParse("recovery", damaged, name);
    const edit = {
      byte: Buffer.byteLength(contents.slice(0, offset)),
      deleteBytes: Buffer.byteLength(removed),
      insert: inserted,
    };
    const repair = {
      byte: edit.byte,
      deleteBytes: Buffer.byteLength(inserted),
      insert: removed,
    };
    assertIncrementalEqualsFresh(damaged, initial, name, repair);
    assertIncrementalEqualsFresh(initial, initial, name, edit, repair);
  });
}

for (const [name, body, closing] of [
  ["single quote", "echo '日本語", "'"],
  ["double quote", 'echo "日本語', '"'],
  ["dollar single quote", "echo $'\\u0041", "'"],
  ["command substitution", "echo $(printf 日本語", ")"],
  ["backquote", "echo `printf 日本語", "`"],
  ["parameter operand", "echo ${value:-日本語", "}"],
]) {
  test(`unterminated ${name}: closing at EOF restores the full CST after deletion`, () => {
    const prefix = "echo BEFORE\n";
    const brokenText = prefix + body;
    const validText = `${brokenText}${closing}\necho AFTER\n`;
    const valid = writeSource(`${name}-closed`, validText);
    const broken = writeSource(`${name}-open`, brokenText);
    assert.equal(runParse({ source: broken, mode: "recovery" }).recovery, true);
    assertRepeatedColdParse("recovery", broken, name);
    const tail = `${closing}\necho AFTER\n`;
    const byte = Buffer.byteLength(brokenText);
    const remove = { byte, deleteBytes: Buffer.byteLength(tail), insert: "" };
    const repair = { byte, deleteBytes: 0, insert: tail };
    assertIncrementalEqualsFresh(broken, valid, name, repair);
    assertIncrementalEqualsFresh(valid, valid, name, remove, repair);
  });
}

for (const { name, source, remove, insert, owner } of [
  {
    name: "if condition",
    source: "if CHECK; then :; fi",
    remove: "CHECK",
    insert: "|",
    owner: "if_clause",
  },
  {
    name: "then body",
    source: "if :; then BODY; fi",
    remove: "BODY",
    insert: "&&",
    owner: "if_clause",
  },
  {
    name: "else body",
    source: "if :; then :; else BODY; fi",
    remove: "BODY",
    insert: "|",
    owner: "if_clause",
  },
  {
    name: "elif condition",
    source: "if :; then :; elif CHECK; then :; fi",
    remove: "CHECK",
    insert: "||",
    owner: "if_clause",
  },
  {
    name: "while condition",
    source: "while CHECK; do :; done",
    remove: "CHECK",
    insert: "|",
    owner: "while_clause",
  },
  {
    name: "while body",
    source: "while :; do BODY; done",
    remove: "BODY",
    insert: "&&",
    owner: "while_clause",
  },
  {
    name: "until condition",
    source: "until CHECK; do :; done",
    remove: "CHECK",
    insert: "||",
    owner: "until_clause",
  },
  {
    name: "until body",
    source: "until :; do BODY; done",
    remove: "BODY",
    insert: "|",
    owner: "until_clause",
  },
  {
    name: "for body",
    source: "for x in a b; do BODY; done",
    remove: "BODY",
    insert: "&&",
    owner: "for_clause",
  },
  {
    name: "brace body",
    source: "{ BODY; }",
    remove: "BODY",
    insert: "|",
    owner: "brace_group",
  },
  {
    name: "subshell body",
    source: "(BODY)",
    remove: "BODY",
    insert: "&&",
    owner: "subshell",
  },
  {
    name: "case selector keyword",
    source: "case x in a) :;; esac",
    remove: "in",
    insert: "",
    owner: "case_clause",
  },
  {
    name: "function closing parenthesis",
    source: "f() { :; }",
    remove: ")",
    insert: "",
    owner: "function_definition",
  },
  {
    name: "pipeline right operand",
    source: "printf x | RIGHT",
    remove: "RIGHT",
    insert: "|",
    owner: "pipeline",
  },
  {
    name: "and-list right operand",
    source: "printf x && RIGHT",
    remove: "RIGHT",
    insert: "&&",
    owner: "and_or",
  },
  {
    name: "or-list right operand",
    source: "printf x || RIGHT",
    remove: "RIGHT",
    insert: "||",
    owner: "and_or",
  },
  {
    name: "output file",
    source: "printf x >TARGET; :",
    remove: "TARGET",
    insert: "",
    owner: "io_file",
  },
  {
    name: "input file",
    source: "cat <TARGET; :",
    remove: "TARGET",
    insert: "",
    owner: "io_file",
  },
  {
    name: "descriptor target",
    source: "printf x 2>&TARGET; :",
    remove: "TARGET",
    insert: "",
    owner: "io_file",
  },
  {
    name: "quoted declaration argument",
    source: 'command export name="value" >out',
    remove: 'value"',
    insert: "value",
    owner: "assignment_value",
  },
  {
    name: "here-document delimiter",
    source: "cat <<TAG; :\nbody\nTAG",
    remove: "<<TAG",
    insert: "<<",
    owner: "io_here",
  },
  {
    name: "parameter closed before the document terminator",
    source: `cat <<TAG\n\${v:-word}\nTAG`,
    remove: "}",
    insert: "",
    owner: "parameter_expansion",
  },
  {
    name: "arithmetic closed before the document terminator",
    source: "cat <<TAG\n$((1+2))\nTAG",
    remove: "))",
    insert: ")",
    owner: "arithmetic_expansion",
  },
  {
    name: "substitution inside a here-document",
    source: "cat <<TAG\n$(printf x)\nTAG",
    remove: ")",
    insert: "",
    owner: "command_substitution",
  },
  {
    name: "case pattern separator",
    source: "case x in a) :;; esac",
    remove: ")",
    insert: "",
    owner: "case_clause",
  },
]) {
  test(`repairing ${name} restores its owner and surrounding commands`, () => {
    const text = `echo BEFORE\n${source}\necho AFTER\n`;
    const offset = text.indexOf(remove);
    assert.notEqual(offset, -1);
    const damagedText =
      text.slice(0, offset) + insert + text.slice(offset + remove.length);
    const valid = writeSource(`${name}-valid`, text);
    const damaged = writeSource(`${name}-damaged`, damagedText);
    const edit = {
      byte: Buffer.byteLength(text.slice(0, offset)),
      deleteBytes: Buffer.byteLength(remove),
      insert,
    };
    const repair = {
      byte: edit.byte,
      deleteBytes: Buffer.byteLength(insert),
      insert: remove,
    };
    assert.equal(
      runParse({ source: damaged, mode: "recovery" }).recovery,
      true,
      name,
    );
    assert.equal(
      runParse({
        source: valid,
        edits: [edit],
        expectedSource: damaged,
        mode: "recovery",
      }).recovery,
      true,
      name,
    );
    assertRepeatedColdParse("recovery", damaged, name);
    assertIncrementalEqualsFresh(damaged, valid, `${name}: repair`, repair);
    assertIncrementalEqualsFresh(
      valid,
      valid,
      `${name}: roundtrip`,
      edit,
      repair,
    );
    const nodes = sourceNodes(runParse({ source: valid }).output, text);
    assert.ok(
      nodes.some(({ type }) => type === owner),
      `${name}: ${owner}`,
    );
    for (const sentinel of ["BEFORE", "AFTER"]) {
      assert.ok(
        nodes.some(({ type, text }) => type === "word" && text === sentinel),
        `${name}: ${sentinel}`,
      );
    }
  });
}

for (const [name, prefix, suffix, closing] of [
  ["conditional", "if :; then\n", "fi\n", "fi"],
  ["while", "while :; do\n", "done\n", "done"],
  ["until", "until :; do\n", "done\n", "done"],
  ["for", "for x in a; do\n", "done\n", "done"],
  ["case", "case x in a)\n", ";; esac\n", "esac"],
]) {
  test(`a continued ${name} closing keyword survives body damage and repair`, () => {
    const continued = `${closing[0]}\\\n${closing.slice(1)}`;
    const text = `echo BEFORE\n${prefix}printf 日本語\n${suffix.replace(closing, continued)}echo AFTER\n`;
    const initial = writeSource(`${name}-continued`, text);
    const byte = Buffer.byteLength(text.slice(0, text.indexOf("printf")));
    const removed = "printf 日本語";
    const brokenText = text.replace(removed, "&&");
    const broken = writeSource(`${name}-continued-broken`, brokenText);
    const damage = {
      byte,
      deleteBytes: Buffer.byteLength(removed),
      insert: "&&",
    };
    const repair = { byte, deleteBytes: 2, insert: removed };
    assert.equal(runParse({ source: broken, mode: "recovery" }).recovery, true);
    assertIncrementalEqualsFresh(broken, initial, name, repair);
    assertIncrementalEqualsFresh(initial, initial, name, damage, repair);
    const nodes = sourceNodes(runParse({ source: initial }).output, text);
    const keyword = nodes.find(({ type }) => type === `${closing}_keyword`);
    assert.ok(keyword);
    assert.equal(keyword.text, continued);
    const continuation = nodes.filter(
      ({ type }) => type === "line_continuation",
    );
    assert.equal(continuation.length, 1);
    assert.equal(continuation[0].text, "\\");
    assert.ok(
      continuation[0].start >= keyword.start &&
        continuation[0].end <= keyword.end,
    );
  });
}
