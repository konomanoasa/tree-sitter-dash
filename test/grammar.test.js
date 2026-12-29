import assert from "node:assert/strict";
import { test } from "node:test";
import {
  assertCstOutputsEqual,
  hasRecovery,
  nodeIdentity,
  parseCst,
  sourceNodes,
} from "./support/cst.js";
import {
  assertIncrementalEqualsFresh,
  parseValidCst,
  runParse,
  writeSource,
} from "./support/parser.js";

test("colon-brace operators retain their source across enclosing contexts and source views", () => {
  for (const [expansion, operator] of [
    ...[
      "a",
      "_name2",
      "1",
      "01",
      "10",
      "00",
      "0",
      "?",
      "-",
      "!",
      "*",
      "@",
      "$",
    ].map((parameter) => [`\${${parameter}:}}`, ":}"]),
    [`\${a:}word}`, ":}"],
    [`\${a:}\${b:-x}}`, ":}"],
    [`\${a:}$(printf x)}`, ":}"],
    [`\${a:}$((1+2))}`, ":}"],
    [`\${a:})}`, ":}"],
    [`\${a:}"}"}`, ":}"],
    [`\${a:}\\}}`, ":}"],
    [`\${a:}}tail`, ":}"],
    [`\${a:}}$(printf tail)`, ":}"],
    [`\${a:\\\n}}`, ":\\\n}"],
    [`\${a:\0}}`, ":\0}"],
    [`\${a:\\\0\n}}`, ":\\\0\n}"],
  ]) {
    for (const source of [
      `: ${expansion}\n`,
      `: "${expansion}"\n`,
      `v=${expansion}\n`,
      `: \${outer:-${expansion}}\n`,
      `cat <<E\n${expansion}\nE\n`,
      `: $(printf '%s' ${expansion})\n`,
      `: \`printf '%s' ${expansion}\`\n`,
      `: $((${expansion}))\n`,
      `: $((@ ${expansion}))\n`,
    ]) {
      const nodes = sourceNodes(
        parseValidCst(writeSource("colon-brace-parameter", source)),
        source,
      );
      const expansionStart = source.indexOf(expansion);
      const expansionText = expansion.slice(0, expansion.lastIndexOf("}") + 1);
      assert.deepEqual(
        nodes
          .filter(
            ({ type, start }) =>
              type === "parameter_expansion" && start === expansionStart,
          )
          .map(({ end, text }) => [end, text]),
        [[expansionStart + expansionText.length, expansionText]],
        source,
      );
      const start = expansionStart + expansion.indexOf(":");
      assert.deepEqual(
        nodes
          .filter(
            ({ type, start: position }) =>
              type === "parameter_value_operator" && position === start,
          )
          .map(({ field, start: position, end, text }) => [
            field,
            position,
            end,
            text,
          ]),
        [["operator", start, start + operator.length, operator]],
        source,
      );
    }
  }
});

test("quoted separators preserve their source and restart pathname brackets", () => {
  for (const [separator, nodeType] of [
    ["\\/", "escaped_character"],
    ["'/'", "single_quoted"],
    ['"/"', "double_quoted"],
    ['"\\/"', "double_quoted"],
    ['"$x/"', "double_quoted"],
    ["$'\\057'", "dollar_single_quoted"],
  ]) {
    const source = `echo [a${separator}[bc]]\n`;
    const nodes = sourceNodes(
      parseValidCst(writeSource("quoted-pathname-separator", source)),
      source,
    );
    assert.deepEqual(
      nodes
        .filter(
          ({ type }) => type === nodeType || type === "pattern_bracket_source",
        )
        .map(({ text }) => text),
      [separator, "[bc]"],
      source,
    );
  }
});

test("backquotes remove backslash-newline before decoding their body", () => {
  for (const [name, source, type, text] of [
    [
      "backquote-single-quote",
      "x=`printf '%s' 'a\\\nb'`\n",
      "single_quote_content",
      "a\\\nb",
    ],
    [
      "backquote-comment",
      "x=`printf x # c\\\nprintf y`\n",
      "comment_text",
      " c\\\nprintf y",
    ],
    [
      "backquote-dollar-single",
      "x=`printf '%s' $'a\\\nb'`\n",
      "dollar_single_quote_text",
      "a\\\nb",
    ],
  ]) {
    const nodes = sourceNodes(parseValidCst(writeSource(name, source)), source);
    assert.ok(
      nodes.some((node) => node.type === type && node.text === text),
      source,
    );
    assert.equal(
      nodes.filter((node) => node.type === "line_continuation").length,
      1,
      source,
    );
  }
});

test("a lone word before a parenthesis starts a function definition instead of a remainder", () => {
  for (const word of ['\\"', "a-b", "$v", "'a'b", "~", '\\"$(:)']) {
    for (const layout of ["", " "]) {
      const source = writeSource(
        "lone-word",
        `: \`${word}${layout}(ignored\`\n`,
      );
      assert.equal(
        hasRecovery(runParse({ source, mode: "recovery" }).output),
        true,
        `${word}${layout}(`,
      );
    }
  }
  for (const command of ["printf 2", "a=2", ">f", '\\" >f', '{ \\"; }']) {
    for (const layout of ["", " "]) {
      const source = `: \`${command}${layout}(ignored\`\n`;
      const output = parseValidCst(writeSource("remainder", source));
      assert.match(output, /backquote_remainder_text `\(ignored`/, source);
    }
  }
});

test("static command words obey function name rules across layout and enclosing contexts", () => {
  for (const [name, accepted] of [
    ["command", true],
    ["printf", true],
    ["read", true],
    ["export", false],
    ["readonly", false],
    ["local", false],
    ["'command'", false],
    ['"command"', false],
    ["c'ommand'", false],
    ["\\command", false],
    ["$'command'", false],
    ["'ex'port", false],
    ["$'export'", false],
  ]) {
    for (const layout of ["", " ", "\t", " \t ", "\\\n", " \\\n\t"]) {
      const definition = `${name}${layout}() :`;
      const legacy = `\`${definition.replaceAll("\\", "\\\\")}\``;
      for (const source of [
        `${definition}\n`,
        `: $( ${definition})\n`,
        `: ${legacy}\n`,
        `: "${legacy}"\n`,
        `cat <<E\n${legacy}\nE\n`,
      ]) {
        const parsed = runParse({
          source: writeSource("function-name-boundary", source),
          mode: accepted ? "valid" : "recovery",
        });
        assert.equal(parsed.recovery, !accepted, source);
        if (accepted) {
          const nodes = sourceNodes(parsed.output, source);
          assert.deepEqual(
            nodes
              .filter(({ type }) => type === "fname")
              .map(({ text }) => text),
            [name],
            source,
          );
          assert.equal(
            nodes.filter(({ type }) => type === "function_definition").length,
            1,
            source,
          );
          assert.equal(
            nodes.some(({ type }) => type === "backquote_remainder"),
            false,
            source,
          );
        }
      }
    }
  }
});

test("edits across a static command and function boundary agree with fresh parsing", () => {
  const functionNameGapBytes = 4096;
  for (const [source, removed, inserted, mode] of [
    ["command () :\n", "command", "export", "recovery"],
    [": $(command () :)\n", "command", "'command'", "recovery"],
    [": `command () :`\n", "command", "local", "recovery"],
    [": `command () :`\n", "command", "$'command'", "recovery"],
    [": `command () :`\n", " ()", " x()", "valid"],
    [": `command () :`\n", "command", "command -- command", "valid"],
    [": `command () :`\n", "command", "v=X command", "valid"],
    [": `export x() ignored`\n", " x", "", "recovery"],
    [": `command() :`\n", "()", " \t()", "valid"],
    [": `command () :`\n", " ()", "\n()", "recovery"],
    [": $(command () :)\n", " ()", " \\\n ()", "valid"],
    [": $(command () :)\n", "()", "(x)", "recovery"],
    [": `command () :`\n", "()", "(", "recovery"],
    [
      `command${" ".repeat(functionNameGapBytes)}() :\n`,
      "()",
      "x()",
      "recovery",
    ],
  ]) {
    const byte = source.indexOf(removed);
    assert.notEqual(byte, -1);
    const edit = { byte, deleteBytes: removed.length, insert: inserted };
    const repair = { byte, deleteBytes: inserted.length, insert: removed };
    const changed =
      source.slice(0, byte) + inserted + source.slice(byte + removed.length);
    const initial = writeSource("function-name-edit", source);
    const final = writeSource("function-name-edited", changed);
    assertIncrementalEqualsFresh(initial, initial, source, edit, repair);
    if (mode === "valid") {
      assertIncrementalEqualsFresh(initial, final, source, edit);
    } else {
      assert.equal(
        runParse({
          source: initial,
          edits: [edit],
          expectedSource: final,
          mode,
        }).recovery,
        true,
        source,
      );
    }
  }
});

test("brace, conditional and loop closers require a separator after compound redirections", () => {
  for (const [before, after] of [
    ["{ (:) >f", " }"],
    ["{ f() (:) 2>&1", " }"],
    ["if (:) >f", " then :; fi"],
    ["if :; then { :; } >f", " elif :; then :; fi"],
    ["if :; then (:) >f", " else :; fi"],
    ["if :; then (:) >f", " fi"],
    ["while (:) >f", " do :; done"],
    ["for x do (:) >f 2>&1", " done"],
    [": `{ (:) >f", " } `"],
    ["{ (:) <<E", " }\nE\n"],
  ]) {
    const tail = `${after}\necho AFTER\n`;
    const damagedText = before + tail;
    const damaged = writeSource("redirect-missing-separator", damagedText);
    const valid = writeSource("redirect-with-separator", `${before};${tail}`);
    const byte = Buffer.byteLength(before);
    const damage = { byte, deleteBytes: 1, insert: "" };
    const repair = { byte, deleteBytes: 0, insert: ";" };
    const fresh = runParse({ source: damaged, mode: "recovery" });
    assert.equal(fresh.recovery, true, damagedText);
    const nodes = sourceNodes(fresh.output, damagedText);
    assert.ok(
      nodes.some(({ type, end }) => type === "redirect_list" && end === byte),
      damagedText,
    );
    assert.ok(
      nodes.some(
        ({ type, text }) => type === "simple_command" && text === "echo AFTER",
      ) &&
        nodes.every(
          ({ type, end }) =>
            type !== "ERROR" || end <= byte + Buffer.byteLength(after),
        ),
      damagedText,
    );
    const incremental = runParse({
      source: valid,
      edits: [damage],
      expectedSource: damaged,
      mode: "recovery",
    });
    assertCstOutputsEqual(damagedText, incremental, fresh);
    assertIncrementalEqualsFresh(damaged, valid, damagedText, repair);
  }
});

test("compound redirections preserve case, operator and input boundaries", () => {
  for (const source of [
    "{ (:) }",
    "if f() (:) then :; fi",
    "{ (:) >f\n}",
    "{ (:) >f # comment\n}",
    "{ (:) >f & }",
    "if (:) >then; then :; fi",
    "case x in x) (:) >f esac",
    "case x in x) (:) >f es\\\nac",
    "case x in x) f() (:) >f;; esac",
    ": $( (:) >f)",
    ": `(:) >f extra tail`",
    "(:) >f",
  ]) {
    parseValidCst(writeSource("compound-redirect-boundary", source));
  }
});

test("one-digit descriptors remain distinct from multi-digit argument words", () => {
  for (const descriptor of ["0", "1", "9"]) {
    const source = `: ${descriptor}>out\n`;
    const output = parseValidCst(
      writeSource(`descriptor-${descriptor}`, source),
    );
    assert.match(output, /io_number/);
  }
  for (const digits of ["10", "01", "2147483648"]) {
    const output = parseValidCst(
      writeSource(`argument-${digits}`, `: ${digits}>out\n`),
    );
    assert.doesNotMatch(output, /io_number/);
    const source = writeSource(`compound-${digits}`, `{ :; } ${digits}>out\n`);
    assert.equal(
      hasRecovery(runParse({ source, mode: "recovery" }).output),
      true,
    );
  }
});

test("retained body words distinguish arguments, assignments and empty function names", () => {
  for (const [delimiter, body, assignment] of [
    ["A", "", false],
    ["'A'", "", false],
    ["A", "probe ARG\n", false],
    ["A", "v=VALUE\n", false],
    ["'A'", "v=VALUE\n", true],
    ["'A'", "v='VALUE'\nsecond\n", true],
    ["'A'", "1v=VALUE\n", false],
    ["'A'", "v+=VALUE\n", false],
    ["'A'", "v\n=VALUE\n", false],
    ["'A'", "$v=VALUE\n", false],
  ]) {
    const source = `: \`cat <<${delimiter} <<B)${body}A\n$(v=NEXT printf X)$(later)\nB\n\`\n`;
    const nodes = sourceNodes(
      parseValidCst(writeSource("retained-word-classification", source)),
      source,
    );
    assert.deepEqual(
      nodes.filter(({ type }) => type === "cmd_name").map(({ text }) => text),
      [":", "cat", "later"],
      source,
    );
    assert.deepEqual(
      nodes.filter(({ type }) => type === "cmd_word").map(({ text }) => text),
      assignment ? ["printf"] : [],
      source,
    );
    assert.deepEqual(
      nodes
        .filter(({ type }) => type === "assignment_word")
        .map(({ text }) => text),
      assignment ? ["v=NEXT"] : [],
      source,
    );
    const first = nodes.find(
      ({ type, text }) =>
        type === "simple_command" && text === "v=NEXT printf X",
    );
    assert.ok(first, source);
    const children = nodes.filter(
      ({ depth, start, end }) =>
        depth === first.depth + 2 && start >= first.start && end <= first.end,
    );
    assert.deepEqual(
      children.map(({ field }) => field),
      assignment ? ["prefix", "word", "suffix"] : ["suffix"],
      source,
    );
  }

  const source = ": `cat <<A <<B)A\n$( () { :; })\nB\n`\n";
  const nodes = sourceNodes(
    parseValidCst(writeSource("retained-empty-function", source)),
    source,
  );
  assert.equal(
    nodes.filter(({ type }) => type === "function_definition").length,
    1,
  );
  assert.equal(nodes.filter(({ type }) => type === "fname").length, 0);
});

test("legacy remainder boundaries are preserved across enclosing expansion contexts", () => {
  for (const inner of [
    'printf 2) "',
    '(printf 2) ignored "',
    'printf 2 (ignored "',
    'a=2 (ignored "',
    "cat <<E)2\nE\n",
  ]) {
    const substitution = `\`${inner}\``;
    for (const source of [
      `: ${substitution}\n`,
      `: "${substitution}"\n`,
      `: $((1+${substitution}))\n`,
      `: [${substitution}]\n`,
      `: \${v:-${substitution}}\n`,
      `cat <<OUT\n${substitution}\nOUT\n`,
    ]) {
      const output = parseValidCst(writeSource("legacy-context", source));
      if (source.startsWith(": [")) {
        assert.deepEqual(
          sourceNodes(output, source)
            .filter(({ type }) => type === "pattern_bracket_source")
            .map(({ text }) => text),
          [`[${substitution}]`],
          source,
        );
      }
      assert.equal(
        parseCst(output).filter(
          (entry) => nodeIdentity(entry).type === "backquote_remainder",
        ).length,
        1,
        source,
      );
    }
  }
});

test("incomplete and invalid colon-brace parameters require recovery across contexts", () => {
  for (const expansion of [
    `\${a:}`,
    `\${a:}word`,
    `\${#:}}`,
    `\${#:}word}`,
    `\${#a:}}`,
    `\${#1:}}`,
    `\${:}}`,
    `\${#:\\\n}}`,
    `\${a:!}`,
    `\${a: }x}`,
    `\${a::}x}`,
    `\${a:\\}x}`,
    `\${a:}X}\${b`,
    `\${a:}X}$(if)`,
  ]) {
    for (const source of [
      `: ${expansion}\n`,
      `: "${expansion}"\n`,
      `v=${expansion}\n`,
      `: \${outer:-${expansion}}\n`,
      `cat <<E\n${expansion}\nE\n`,
      `: $(printf '%s' ${expansion})\n`,
      `: \`printf '%s' ${expansion}\`\n`,
      `: $((${expansion}))\n`,
      `: $((@ ${expansion}))\n`,
    ]) {
      assert.equal(
        runParse({
          source: writeSource("colon-brace-parameter", source),
          mode: "recovery",
        }).recovery,
        true,
        source,
      );
    }
  }
});

test("arithmetic boundaries are independent of evaluation success and surrounding quotes", () => {
  for (const expression of [
    "",
    "1+",
    "@",
    '"1"',
    "'1'",
    "1,2",
    "++1",
    "\\(",
    "\\)",
    "x) y",
    "1) ",
    "(1) 2",
    "$",
    `\${x:-2}+3`,
    "$(printf 2)+3",
  ]) {
    for (const quoted of [false, true]) {
      const expansion = `$((${expression}))`;
      const source = `: ${quoted ? `"${expansion}"` : expansion}\n`;
      const output = parseValidCst(writeSource("arithmetic-source", source));
      assert.match(output, /arithmetic_expansion/);
      if (!expression.includes("$(printf"))
        assert.doesNotMatch(output, /command_substitution/);
    }
  }
});

test("arithmetic layout is limited to blanks and newlines", () => {
  for (const [separator, structured] of [
    [" ", true],
    ["\t", true],
    ["\n", true],
    ["\v", false],
    ["\f", false],
    ["\r", false],
  ]) {
    const source = `: $((1${separator}+${separator}1${separator}))\n`;
    const output = parseValidCst(writeSource("arithmetic-layout", source));
    if (structured) {
      assert.match(output, /arithmetic_binary_expression/);
      assert.doesNotMatch(output, /arithmetic_source/);
    } else {
      assert.match(output, /arithmetic_source_fragment/);
      assert.doesNotMatch(output, /arithmetic_binary_expression/);
    }
  }
});

test("static declaration names retain assignment arguments through quotes, options and redirects", () => {
  for (const name of [
    "export",
    "readonly",
    "local",
    '"export"',
    "'ex'port",
    "\\local",
    "$'ex\\160ort'",
    "$'ex\\c0ort'",
    "$'readonly\\0ignored'",
    "command -p'pppppppp' -- export",
    "command $'-pp\\x00v' export",
    "command export",
    "command -p -- export",
    "command -- command local",
    "command >out -p export",
  ]) {
    const output = parseValidCst(
      writeSource("declaration", `${name} a=~ -p >out b=$v\n`),
    );
    assert.equal((output.match(/name: variable_name/g) ?? []).length, 2, name);
    assert.equal((output.match(/tilde_expansion/g) ?? []).length, 1, name);
  }
  for (const name of [
    "printf",
    "$cmd",
    "command -- -- export",
    "command -v export",
    "command -ppv export",
    "$'readonly\\0ignored'x",
  ]) {
    const output = parseValidCst(
      writeSource("ordinary-command", `${name} x=~\n`),
    );
    assert.doesNotMatch(output, /name: variable_name|tilde_expansion/, name);
  }
});

test("parameter operators control whether assignment colons separate tilde prefixes", () => {
  for (const { operator, expected } of [
    ...["-", ":-", "+", ":+", ":\\\n-", ":\0+"].map((operator) => ({
      operator,
      expected: ["~", "~"],
    })),
    ...["=", ":=", "?", ":?", "#", "##", "%", "%%", ":\\\n=", ":\0?"].map(
      (operator) => ({ operator, expected: ["~:~"] }),
    ),
  ]) {
    const expansion = `\${v${operator}~:~}`;
    for (const { source, prefixes } of [
      { source: `x=${expansion}\n`, prefixes: expected },
      { source: `export x=${expansion}\n`, prefixes: expected },
      { source: `x=~ : ${expansion}\n`, prefixes: ["~", "~:~"] },
    ]) {
      const nodes = sourceNodes(
        parseValidCst(writeSource("operand-tilde", source)),
        source,
      );
      assert.deepEqual(
        nodes
          .filter(({ type }) => type === "tilde_expansion")
          .map(({ text }) => text),
        prefixes,
        source,
      );
    }
  }
});

test("command substitutions and arithmetic expansions keep the assignment context of their word", () => {
  for (const { source, tildes, brackets } of [
    {
      source: "x=$(echo):~ y=$((1)):~root\n",
      tildes: ["~", "~root"],
      brackets: [],
    },
    {
      source: "export x=a$(echo)b:~ y=$(x=$(echo):~):~\n",
      tildes: ["~", "~", "~"],
      brackets: [],
    },
    {
      source: "x=$(echo)[a/b] y=$((1))[c/d]\n",
      tildes: [],
      brackets: ["[a/b]", "[c/d]"],
    },
    {
      source: ": $(echo):~ $((1))[a/b]; x=$(echo) : [c/d]:~\n",
      tildes: [],
      brackets: [],
    },
  ]) {
    const nodes = sourceNodes(
      parseValidCst(writeSource("assignment-context", source)),
      source,
    );
    for (const [type, expected] of [
      ["tilde_expansion", tildes],
      ["pattern_bracket_source", brackets],
    ]) {
      assert.deepEqual(
        nodes.filter((node) => node.type === type).map(({ text }) => text),
        expected,
        source,
      );
    }
  }
});

test("tilde eligibility depends on the complete logical username in each context", () => {
  for (const [source, ...prefixes] of [
    [
      ": ~ro\\\not ~r\0oot ~$/x ~unknown/$u\n",
      "~ro\\\not",
      "~r\0oot",
      "~$",
      "~unknown",
    ],
    [': ~root"" ~ro\\\n"ot" ~\\\n$u ~\0$u ~$\'root\' ~$((1))\n'],
    [': ~root:$u ~root/"$u"\n', "~root"],
    ['x=~"$u":~x:~root\\:~:~root/"a"\n', "~x", "~root"],
    [`export x=~\${u:-~fallback}:~other\n`, "~fallback", "~other"],
    [`x=\${v:-~"$u":~root} y=\${v:=~root:~"$u"}\n`, "~root"],
    [": ~$(echo ~x) ~`echo ~y`\n", "~x", "~y"],
    ['case ~"$v" in ~$u) : >~$f;; esac\n'],
  ]) {
    const nodes = sourceNodes(
      parseValidCst(writeSource("tilde-username", source)),
      source,
    );
    assert.deepEqual(
      nodes
        .filter(({ type }) => type === "tilde_expansion")
        .map(({ text }) => text),
      prefixes,
      source,
    );
  }
});

test("only pathname words split bracket expressions at path separators", () => {
  for (const [source, ...brackets] of [
    ["for x in [a/b] [x]/[y]; do :; done\n", "[x]", "[y]"],
    ["x=[a/b] [c/d] <[e/f] [g/h]\n", "[a/b]", "[e/f]"],
    ["export x=[a/b] [c/d]\n", "[a/b]"],
    [
      "case [a/b] in ([c/d]|x[e/f]) : [g/h];; esac\n",
      "[a/b]",
      "[c/d]",
      "[e/f]",
    ],
    ["case / in [$(echo [a/b])/]) :;; esac\n", "[$(echo [a/b])/]"],
    [`echo \${v#[a/b]} \${v%%[c/d]} \${v:-[e/f]}\n`, "[a/b]", "[c/d]", "[e/f]"],
    ["echo [a-\\\n/b] [x/[[:digit:]]] [a/[b/[c]]]\n", "[[:digit:]]", "[c]"],
    [
      `echo [\${v:-/}] ["$(echo /)"] [$((4/2))] [\`echo /\`]\n`,
      `[\${v:-/}]`,
      '["$(echo /)"]',
      "[$((4/2))]",
      "[`echo /`]",
    ],
  ]) {
    const output = parseValidCst(writeSource("pathname-separators", source));
    assert.deepEqual(
      sourceNodes(output, source)
        .filter(({ type }) => type === "pattern_bracket_source")
        .map(({ text }) => text),
      brackets,
      source,
    );
  }
});

test("bracket contexts distinguish character classes, negation and ordinary punctuation", () => {
  for (const [word, characterClass] of [
    ["[^a]", ""],
    ["[!a]", ""],
    ["[[:alpha:]]", "[:alpha:]"],
    ["[[:rune:]]", "[:rune:]"],
    ["[[:ideogram:]]", "[:ideogram:]"],
    ["[[:phonogram:]]", "[:phonogram:]"],
    ["[[:special:]]", "[:special:]"],
    ["[[:al\\\npha:]]", "[:al\\\npha:]"],
    ["[[:'alpha':]]", "[:'alpha':]"],
    ['[[:"digit":]]', '[:"digit":]'],
    ["[[:$'\\141'lpha:]]", "[:$'\\141'lpha:]"],
    ["[[:'word':]]", ""],
    ['[[:"word":]]', ""],
    ["[[:$:]]", ""],
    ["[[:al$(printf p)ha:]]", "[:al$(printf p)ha:]"],
    ["[[:al$p'h'a:]]", "[:al$p'h'a:]"],
    ["[[:al$p'1'a:]]", ""],
    ["[[:al$p$'\\101':]]", ""],
    [`[[:al\${p:+]}pha:]]`, `[:al\${p:+]}pha:]`],
    ["[[:alpha\\:]]", ""],
    ["[[.a.]]", ""],
    ["[[=a=]]", ""],
  ]) {
    for (const source of [
      `: ${word}\n`,
      `case x in ${word}) :;; esac\n`,
      `: "\${x#${word}}"\n`,
    ]) {
      const output = parseValidCst(writeSource("pattern-source", source));
      assert.match(output, /pattern_bracket_source/);
      const nodes = sourceNodes(output, source);
      assert.deepEqual(
        nodes
          .filter(({ type }) => type === "pattern_character_class_source")
          .map(({ text }) => text),
        characterClass ? [characterClass] : [],
        source,
      );
      if (characterClass)
        assert.equal(
          nodes.find(({ type }) => type === "pattern_bracket_source")?.text,
          word,
        );
      if (word[1] === "^" || word[1] === "!")
        assert.match(output, /pattern_bracket_negation_source/);
    }
  }
});

test("unrecognized static class names leave the final bracket outside the set", () => {
  for (const name of ["word", "bogus", "ascii", "Alpha"]) {
    const bracket = `[[:${name}:]`;
    for (const source of [
      `: ${bracket}]\n`,
      `case x in ${bracket}]) :;; esac\n`,
      `: "\${x#${bracket}]}"\n`,
    ]) {
      const nodes = sourceNodes(
        parseValidCst(writeSource("unknown-class", source)),
        source,
      );
      assert.equal(
        nodes.find((node) => node.type === "pattern_bracket_source")?.text,
        bracket,
        source,
      );
      assert.deepEqual(
        nodes
          .filter((node) => node.type === "pattern_bracket_character_source")
          .map((node) => node.text),
        ["[", ":", ...name, ":"],
        source,
      );
    }
  }
});

test("range operators take the next character literally and classes end a range", () => {
  for (const { word, classes } of [
    { word: "[x-[:alpha:]]", classes: 0 },
    { word: "[a-[:alpha:]*", classes: 0 },
    { word: "[[:alpha:]-a]", classes: 1 },
    { word: "[[:alpha:]-[:alpha:]]", classes: 2 },
    { word: "[[-a]", classes: 0 },
    { word: "[a-c-[:alpha:]]", classes: 1 },
  ]) {
    const output = parseValidCst(
      writeSource("range-endpoint", `case x in ${word}) :;; esac\n`),
    );
    assert.equal(
      (output.match(/pattern_bracket_source/g) ?? []).length,
      1,
      word,
    );
    assert.equal(
      (output.match(/pattern_character_class_source/g) ?? []).length,
      classes,
      word,
    );
  }
  const output = parseValidCst(
    writeSource("open-range", "case x in [[:alpha:]-[:alpha:]) :;; esac\n"),
  );
  assert.match(output, /literal `\[`/);
  assert.equal(
    (output.match(/pattern_character_class_source/g) ?? []).length,
    0,
  );
});
