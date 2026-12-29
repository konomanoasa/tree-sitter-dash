import assert from "node:assert/strict";
import { test } from "node:test";
import {
  hasRecovery,
  nodeIdentity,
  parseCst,
  sourceNodes,
} from "./support/cst.js";
import {
  applyEdits,
  assertIncrementalEqualsFresh,
  assertRepeatedColdParse,
  parseValidCst,
  runParse,
  writeSource,
} from "./support/parser.js";

test("here-document EOF preserves declaration order without fabricated end nodes", () => {
  for (const delimiter of ["E", "'E'", "''"]) {
    for (const count of [1, 2, 4]) {
      for (const suffix of ["", "\n", "\nbody\n", "\nbody"]) {
        const source = `: ${`<<${delimiter} `.repeat(count).trimEnd()}${suffix}`;
        const output = parseValidCst(writeSource("here-eof", source));
        const types = parseCst(output).map((entry) => nodeIdentity(entry).type);
        assert.equal(
          types.filter((type) => type === "here_document").length,
          count,
          source,
        );
        assert.equal(
          types.filter((type) => type === "here_document_end").length,
          0,
          source,
        );
      }
    }
  }
});

for (const { name, prefix, insert, suffix = "", pending, ends } of [
  {
    name: "unstarted pipeline",
    prefix: "cat <<E | cat",
    insert: "\nbody\nE\n",
    pending: [""],
    ends: ["E\n"],
  },
  {
    name: "continued header",
    prefix: "cat <<E \\\n",
    insert: "\nbody\nE\n",
    pending: [""],
    ends: ["E\n"],
  },
  {
    name: "comment after queued declarations",
    prefix: "cat <<'A' <<-B # pending",
    insert: "\nx\nA\ny\n\tB\n",
    pending: ["", ""],
    ends: ["A\n", "\tB\n"],
  },
  {
    name: "partial first body",
    prefix: "cat <<A <<B\n終",
    insert: "\nA\nsecond\nB",
    pending: ["終", ""],
    ends: ["A\n", "B"],
  },
  {
    name: "empty delimiter after stripped tabs",
    prefix: "cat <<-''\nbody\n\t\t",
    insert: "\n",
    pending: ["body\n\t\t"],
    ends: ["\t\t\n"],
  },
  {
    name: "backquote closing before the body starts",
    prefix: "echo `cat <<E",
    insert: "\nbody\nE",
    suffix: "`\n",
    pending: [],
    ends: ["E"],
  },
  {
    name: "backquote closing inside the body",
    prefix: "echo `cat <<E\n終",
    insert: "\nE",
    suffix: "`\n",
    pending: ["終"],
    ends: ["E"],
  },
]) {
  test(`${name}: inserting and removing terminators restores EOF ownership`, () => {
    const initial = writeSource(name, prefix + suffix);
    const final = writeSource(name, prefix + insert + suffix);
    const before = sourceNodes(parseValidCst(initial), prefix + suffix);
    assert.deepEqual(
      before
        .filter((node) => node.type === "here_document")
        .map((node) => node.text),
      pending,
    );
    assert.ok(!before.some((node) => node.type === "here_document_end"));
    const after = sourceNodes(parseValidCst(final), prefix + insert + suffix);
    assert.deepEqual(
      after
        .filter((node) => node.type === "here_document_end")
        .map((node) => node.text),
      ends,
    );
    const byte = Buffer.byteLength(prefix);
    const add = { byte, deleteBytes: 0, insert };
    const remove = { byte, deleteBytes: Buffer.byteLength(insert), insert: "" };
    assertIncrementalEqualsFresh(initial, final, name, add);
    assertIncrementalEqualsFresh(final, initial, name, remove);
    assertIncrementalEqualsFresh(initial, initial, name, add, remove);
  });
}

test("bracket lookahead skips delimiter lines inside here-document substitutions", () => {
  for (const { body, ends = [] } of [
    { body: "$(printf '%s' '\nE\n')" },
    { body: "`printf '%s' '\nE\n'`" },
    { body: `\${v:-$(printf '%s' '\nE\n')}` },
    { body: "$((1 + $(printf '%s' '\nE\n')))" },
    { body: "$(cat <<F\nE\nF\n)", ends: ["F"] },
  ]) {
    const bracket = `[$(cat <<A <<-E\nfirst\nA\n${body}\n\tE\n)]`;
    for (const { prefix, suffix, finalEnds = [] } of [
      { prefix: "case x in ", suffix: ") :;; esac\n" },
      { prefix: "cat <<E\n${v#", suffix: "}\nE\n", finalEnds: ["E"] },
    ]) {
      const source = prefix + bracket + suffix;
      const nodes = sourceNodes(
        parseValidCst(writeSource("bracket-here-document", source)),
        source,
      );
      assert.deepEqual(
        nodes
          .filter(({ type }) => type === "pattern_bracket_source")
          .map(({ text }) => text),
        [bracket],
        source,
      );
      assert.deepEqual(
        nodes
          .filter(({ type }) => type === "here_document_end_text")
          .map(({ text, start }) => [text, start]),
        [
          ["A", source.indexOf("\nA\n") + 1],
          ...ends.map((text) => [text, source.indexOf(`\n${text}\n`) + 1]),
          ["E", source.indexOf("\tE\n") + 1],
          ...finalEnds.map((text) => [text, source.lastIndexOf(`${text}\n`)]),
        ],
        source,
      );
    }
  }
});

test("a closing bracket after the here-document end cannot supply members to an unfinished pattern", () => {
  for (const member of ['"a"', '"$(printf a)"', '[:al"a"']) {
    for (const tail of ["", ":]]}\n"]) {
      const source = `cat <<E\n\${v#[${member}\nE\n${tail}printf END\n`;
      const { output, recovery } = runParse({
        source: writeSource("here-bracket-boundary", source),
        mode: "recovery",
      });
      assert.equal(recovery, true);
      const nodes = sourceNodes(output, source);
      assert.deepEqual(
        nodes
          .filter(({ type }) => type === "here_document_end_text")
          .map(({ start }) => start),
        [source.indexOf("\nE\n") + 1],
        source,
      );
      assert.deepEqual(
        nodes.filter(
          ({ type, text }) =>
            type === "pattern_bracket_character_source" && text === "\n",
        ),
        [],
        source,
      );
    }
  }
});

test("a tab-prefixed backslash-newline survives as an escape in a here-document parameter pattern", () => {
  for (const [operator, left, right] of [
    ["#", "A", "B"],
    ["%", "[a", "b]"],
  ]) {
    for (const [prefix, spelling, type, text] of [
      ["\t", "\\\n", "escaped_character", "\\\n"],
      ["\t", "\\\0\n", "escaped_character", "\\\0\n"],
      ["", "\\\n", "line_continuation", "\\"],
    ]) {
      const pattern = `${left}\n${prefix}${spelling}${right}`;
      const source = `cat <<-E\n\${v${operator}${pattern}}\nE\n`;
      const nodes = sourceNodes(
        parseValidCst(writeSource("here-pattern-newline", source)),
        source,
      );
      assert.deepEqual(
        nodes
          .filter(
            (node) =>
              node.type === "escaped_character" ||
              node.type === "line_continuation",
          )
          .map((node) => [node.type, node.text]),
        [[type, text]],
        source,
      );
      assert.deepEqual(
        nodes
          .filter((node) => node.type === "pattern_bracket_source")
          .map((node) => node.text),
        left === "[a" ? [pattern] : [],
        source,
      );
    }
  }
});

test("removed source before EOF stays inside the current here-document", () => {
  for (const source of [
    "cat <<-X <<E\n\t",
    "cat <<-X <<E\n\t\t",
    "cat <<E <<X\nbody\n\\\n",
    "cat <<-X\n\t",
    "cat <<E\nbody\n\\\n",
  ]) {
    const documents =
      source.includes("<<E <<X") || source.includes("<<-X <<E") ? 2 : 1;
    const output = parseValidCst(writeSource("removed-eof", source));
    const nodes = sourceNodes(output, source).filter(
      ({ type }) => type === "here_document",
    );
    assert.equal(nodes.length, documents, source);
    assert.equal(nodes[0].end, Buffer.byteLength(source), source);
    for (const node of nodes.slice(1)) {
      assert.equal(node.start, Buffer.byteLength(source), source);
      assert.equal(node.end, Buffer.byteLength(source), source);
    }
  }
});

test("multiline delimiter spelling and ranges survive quoting, tab stripping and EOF", () => {
  for (const [word, delimiter] of [
    ['"a\nb"', "a\nb"],
    ["'a\nb'", "a\nb"],
    ["$'a\\nb'", "a\nb"],
    ["`x\ny`", "`x\ny`"],
    ["$(x\ny)", "$(x\ny)"],
    ["$'\\na'", "\na"],
    ["$'a\\n'", "a\n"],
    ["$'\\n'", "\n"],
    ['"あ\nい"', "あ\nい"],
    ['"a\n\tb"', "a\n\tb"],
  ]) {
    for (const operator of ["<<", "<<-"]) {
      for (const newline of ["", "\n"]) {
        const prefix = `cat ${operator}${word}\nBODY\n${operator === "<<-" ? "\t" : ""}`;
        const source = `${prefix}${delimiter}${newline}${newline ? "printf AFTER\n" : ""}`;
        const nodes = sourceNodes(
          parseValidCst(writeSource("multiline-delimiter", source)),
          source,
        );
        const ends = nodes.filter(
          ({ type }) => type === "here_document_end_text",
        );
        assert.equal(ends.length, 1, source);
        assert.equal(ends[0].text, delimiter, source);
        assert.equal(ends[0].start, Buffer.byteLength(prefix), source);
        assert.equal(
          ends[0].end,
          Buffer.byteLength(prefix + delimiter),
          source,
        );
        assert.equal(
          nodes.filter(({ type }) => type === "cmd_name").length,
          newline ? 2 : 1,
          source,
        );
      }
    }
  }
});

test("here-end spelling exposes only continuations removed in its quote context", () => {
  for (const [prefix, word, end, suffix, removedAfter] of [
    ["cat <<", "'a\\\nb'", "a\\\nb", "", ""],
    ["cat <<-", "$'a\\\0\nb'", "a\\\nb", "", ""],
    ["cat <<", "$(printf 'a\\\nb')", "$(printf a\\\nb)", "", ""],
    ["cat <<", `\${v:-'a\\\nb'}`, `\${v:-a\\\nb}`, "", ""],
    [
      "cat <<",
      "'あ\\\nb'X\\\0\nY\"d\\\ne\"$'f\\\ng'",
      "あ\\\nbXYdef\\\ng",
      "",
      "Xd",
    ],
    ["echo `cat <<", "'a\\\nb'", "ab", "`\n", "a"],
  ]) {
    const header = prefix + word;
    const source = `${header}\nBODY\n${end}\n${suffix}printf AFTER\n`;
    const nodes = sourceNodes(
      parseValidCst(writeSource("here-end-continuations", source)),
      source,
    );
    assert.deepEqual(
      nodes
        .filter(({ type }) => type === "line_continuation")
        .map(({ start, text }) => [start, text]),
      Array.from(removedAfter, (letter) => [
        Buffer.byteLength(header.slice(0, header.indexOf(`${letter}\\`) + 1)),
        "\\",
      ]),
      source,
    );
    assert.deepEqual(
      nodes
        .filter(
          ({ type }) =>
            type === "here_end_text" || type === "here_document_end_text",
        )
        .map(({ type, text }) => [type, text]),
      [
        ["here_end_text", word],
        ["here_document_end_text", end],
      ],
      source,
    );
  }
});

test("editing delimiter quotes updates continuation ranges and the matching end line", () => {
  const initial = "cat <<'a\\\nb'\nBODY\nab\na\\\nb\nprintf AFTER\n";
  const final = 'cat <<"a\\\nb"\nBODY\nab\na\\\nb\nprintf AFTER\n';
  const before = writeSource("here-end-single", initial);
  const after = writeSource("here-end-double", final);
  const replaceQuotes = (quote) =>
    [initial.indexOf("'"), initial.lastIndexOf("'")].map((byte) => ({
      byte,
      deleteBytes: 1,
      insert: quote,
    }));
  assertIncrementalEqualsFresh(
    before,
    after,
    "unquote delimiter continuation",
    ...replaceQuotes('"'),
  );
  assertIncrementalEqualsFresh(
    after,
    before,
    "restore literal delimiter newline",
    ...replaceQuotes("'"),
  );
});

test("multiline delimiter probes preserve mismatches and enclosing substitution boundaries", () => {
  for (const operator of ["<<", "<<-"]) {
    for (const body of [
      "a\nX\n",
      "a\nbX\n",
      "a\na\n",
      "a\\\n\nb\n",
      "a\n\tb\n",
    ]) {
      const prefix = `cat ${operator}'a\nb'\n${body}`;
      const source = `${prefix}a\nb\nprintf AFTER\n`;
      const nodes = sourceNodes(
        parseValidCst(writeSource("multiline-mismatch", source)),
        source,
      );
      const ends = nodes.filter(
        ({ type }) => type === "here_document_end_text",
      );
      assert.equal(ends.length, 1, source);
      assert.equal(ends[0].start, Buffer.byteLength(prefix), source);
      assert.equal(ends[0].text, "a\nb", source);
      assert.equal(
        nodes.filter(({ type }) => type === "cmd_name").length,
        2,
        source,
      );
    }
  }
  for (const [opening, closing] of [
    ["echo $(", ")\n"],
    ["echo `", "`\n"],
    ["echo $((1+$(", ")))\n"],
  ]) {
    const source = `${opening}cat <<'a\nb'\nBODY\na\nb\n${closing}printf AFTER\n`;
    const nodes = sourceNodes(
      parseValidCst(writeSource("multiline-substitution", source)),
      source,
    );
    assert.deepEqual(
      nodes
        .filter(({ type }) => type === "here_document_end_text")
        .map(({ text }) => text),
      ["a\nb"],
      source,
    );
    assert.equal(
      nodes.filter(({ type }) => type === "cmd_name").length,
      3,
      source,
    );
  }
});

test("here-document command substitutions suspend the outer delimiter", () => {
  for (const substitution of [
    '$(printf "%s" "a\nE\nb")',
    '`printf "a\nE\nb"`',
    "$(cat <<IN\nE\nIN\n)",
    "$(\n:\nE\nE\n)",
    "`\n:\nE\n`",
  ]) {
    const output = parseValidCst(
      writeSource("here-nested", `cat <<E\n${substitution}\nE\n`),
    );
    assert.equal(
      parseCst(output).filter(
        (entry) => nodeIdentity(entry).type === "here_document_end",
      ).length,
      substitution.includes("<<IN") ? 2 : 1,
    );
  }
  for (const substitution of [`\${x:-a\nE\nb}`, "$((1+\nE\n2))"]) {
    const source = writeSource("here-bounded", `cat <<E\n${substitution}\nE\n`);
    assert.equal(
      hasRecovery(runParse({ source, mode: "recovery" }).output),
      true,
    );
  }
});

test("here-document delimiter matching precedes continuation joining", () => {
  for (const operator of ["<<", "<<-"]) {
    for (const body of ["E\\\n", "a\\\nE", "EO\\\nF"]) {
      const output = parseValidCst(
        writeSource("here-joined", `cat ${operator}E\n${body}\n`),
      );
      assert.doesNotMatch(output, /end: here_document_end/);
    }
    const output = parseValidCst(
      writeSource(
        "here-empty-continuation",
        `cat ${operator}E\n\\\nE\nprintf after\n`,
      ),
    );
    assert.match(output, /end: here_document_end/);
    assert.equal((output.match(/name: cmd_name/g) ?? []).length, 2);
  }
  for (const body of ["\t\\\nE", "\t\\\n\tE"]) {
    const output = parseValidCst(
      writeSource("here-tab-prefix", `cat <<-E\n${body}\n`),
    );
    assert.doesNotMatch(output, /end: here_document_end/);
    assert.doesNotMatch(output, /line_continuation/);
  }
});

test("paired backslashes keep the next terminator visible in an expanded body", () => {
  for (const { word, slashes, escapes, continued } of [
    { word: "E", slashes: 1, escapes: 0, continued: true },
    { word: "E", slashes: 2, escapes: 1, continued: false },
    { word: "E", slashes: 3, escapes: 1, continued: true },
    { word: "E", slashes: 4, escapes: 2, continued: false },
    { word: "'E'", slashes: 1, escapes: 0, continued: false },
    { word: "'E'", slashes: 2, escapes: 0, continued: false },
  ]) {
    const line = `x${"\\".repeat(slashes)}\n`;
    const source = `cat <<${word}\n${line}E\nprintf AFTER\n`;
    const nodes = sourceNodes(
      parseValidCst(writeSource("body-escapes", source)),
      source,
    );
    for (const [type, expected] of [
      ["here_document_escape", Array(escapes).fill("\\\\")],
      ["line_continuation", continued ? ["\\"] : []],
      ["here_document_end_text", continued ? [] : ["E"]],
      ["cmd_name", continued ? ["cat"] : ["cat", "printf"]],
    ]) {
      assert.deepEqual(
        nodes.filter((node) => node.type === type).map((node) => node.text),
        expected,
        `${source}: ${type}`,
      );
    }
  }
});

test("delimiter source uses quote removal without command or parameter validation", () => {
  for (const [word, end] of [
    ["$(if)", "$(if)"],
    ["$(a|)", "$(a|)"],
    ["$(# literal)", "$(# literal)"],
    ["\"$(printf 'E')\"", "$(printf E)"],
    [`"\${x:-'E'}"`, `\${x:-'E'}`],
    [`"\${x#'E'}"`, `\${x#E}`],
    ["$'E\\0ignored'", "E"],
    ["$((case x in x)esac))", "$((case x in x)esac))"],
    ["$((\\)))", "$((\\)))"],
    ["`'a`b'`", "`a`b`"],
    ["`a\\\\b`", "`a\\b`"],
    [`\${"}`, `\${}`],
    [`\${'}`, `\${}`],
    [`\${\\}`, `\${}`],
    [`\${a'}`, `\${a'}`],
    [`\${#'}`, `\${#}`],
    [`\${#'x}`, `\${#'x}`],
    [`\${#%}`, `\${#}`],
    [`\${:}`, `\${}`],
    [`\${:\\}}`, `\${}}`],
    ["`\\'a`", "`\\'a`"],
    ["$(\\a\\\\\\')", "$(\\a\\\\')"],
    [`$(\${x:-\\a})`, `$(\${x:-\\a})`],
    [`\`\${x:-\\a}\``, `\`\${x:-\\a}\``],
    ["$((\\a))", "$((\\a))"],
    ['$((\\"a))', '$(("a))'],
    ["$((\\'a))", "$((\\'a))"],
    ["$'\\q\\`'", "\\q\\`"],
    [`$(\${x:-)}`, `$(\${x:-)}`],
    [`\`\${x:-\``, `\`\${x:-\``],
  ]) {
    for (const operator of ["<<", "<<-"]) {
      const output = parseValidCst(
        writeSource(
          "delimiter-source",
          `cat ${operator}${word}\nbody\n${end}\n`,
        ),
      );
      assert.match(output, /word: here_end_text/);
      assert.match(output, /end: here_document_end/);
      assert.doesNotMatch(
        output,
        /command_substitution|arithmetic_expansion|parameter_expansion/,
      );
    }
  }
});

test("pending heredocs preserve hash suffixes across word boundary edits and EOF", () => {
  const command = "cat <<EOF; echo ";
  for (const part of [
    "a",
    '"$@"',
    '""',
    "'a'",
    "$'a'",
    `\${v}`,
    "$((1))",
    "$(printf a)",
    "`printf a`",
    "\\a",
    "[a]",
    "[a",
    "*",
  ]) {
    for (const [name, ending, bodies, ends] of [
      ["body", "\nBODY\nEOF\n", ["BODY\n"], ["EOF"]],
      ["EOF", "", [], []],
    ]) {
      const prefix = command + part;
      const gaps = ["", " ", "\\\n"];
      const files = gaps.map((gap) => {
        const source = `${prefix}${gap}# c${ending}`;
        const file = writeSource("heredoc-hash-boundary", source);
        const nodes = sourceNodes(parseValidCst(file), source);
        const description = `${name}: ${JSON.stringify(part)} with ${JSON.stringify(gap)}`;
        assert.deepEqual(
          nodes
            .filter(
              ({ type, start }) => type === "word" && start === command.length,
            )
            .map(({ text }) => text),
          [gap === " " ? part : `${part}${gap}#`],
          description,
        );
        assert.deepEqual(
          nodes
            .filter(({ type }) => type === "comment")
            .map(({ start, end, text }) => [start, end, text]),
          gap === " " ? [[prefix.length + 1, prefix.length + 4, "# c"]] : [],
          description,
        );
        for (const [type, expected] of [
          ["here_document_body", bodies],
          ["here_document_end_text", ends],
        ]) {
          assert.deepEqual(
            nodes.filter((node) => node.type === type).map(({ text }) => text),
            expected,
            `${description}: ${type}`,
          );
        }
        assert.equal(
          nodes.filter(({ type }) => type === "here_document").length,
          1,
        );
        return file;
      });
      for (let index = 1; index < gaps.length; index += 1) {
        const gap = gaps[index];
        const description = `${name}: ${JSON.stringify(part)} with ${JSON.stringify(gap)}`;
        assertIncrementalEqualsFresh(files[0], files[index], description, {
          byte: prefix.length,
          deleteBytes: 0,
          insert: gap,
        });
        assertIncrementalEqualsFresh(files[index], files[0], description, {
          byte: prefix.length,
          deleteBytes: gap.length,
          insert: "",
        });
      }
    }
  }
});

test("editing delimiter spellings switches between EOF body and a matching terminator", () => {
  for (const [name, unmatchedWord, matchedWord, delimiter] of [
    ["hex-byte", "$'\\xFF'", "$'\\xC3\\xBF'", "ÿ"],
    ["octal-byte", "$'\\377'", "$'\\303\\277'", "ÿ"],
    ["joined-quotes", "$'\\xC3'", "$'\\xC3'$'\\277'", "ÿ"],
    ["two-byte-parameter", `"\${é}"`, `'\${é}'`, `\${é}`],
    ["three-byte-parameter", `"\${あ}"`, `'\${あ}'`, `\${あ}`],
    ["four-byte-parameter", `"\${😀}"`, `'\${😀}'`, `\${😀}`],
  ]) {
    const sources = [
      {
        word: unmatchedWord,
        ends: [],
        body: `body\n${delimiter}\necho AFTER\n`,
        commands: ["cat"],
      },
      {
        word: matchedWord,
        ends: [delimiter],
        body: "body\n",
        commands: ["cat", "echo"],
      },
    ].map(({ word, ends, body, commands }) => {
      const source = `cat <<${word}\nbody\n${delimiter}\necho AFTER\n`;
      const file = writeSource(name, source);
      const nodes = sourceNodes(parseValidCst(file), source);
      for (const [type, expected] of [
        ["here_end_text", [word]],
        ["quoted_here_document_body", [body]],
        ["here_document_end_text", ends],
        ["cmd_name", commands],
      ]) {
        assert.deepEqual(
          nodes.filter((node) => node.type === type).map(({ text }) => text),
          expected,
          `${name}: ${type}`,
        );
      }
      return file;
    });
    const [unmatched, matched] = sources;
    const remove = {
      byte: 6,
      deleteBytes: Buffer.byteLength(matchedWord),
      insert: unmatchedWord,
    };
    const repair = {
      byte: 6,
      deleteBytes: Buffer.byteLength(unmatchedWord),
      insert: matchedWord,
    };
    assertIncrementalEqualsFresh(
      matched,
      unmatched,
      `${name}-remove-matching-bytes`,
      remove,
    );
    assertIncrementalEqualsFresh(
      unmatched,
      matched,
      `${name}-restore-matching-bytes`,
      repair,
    );
    assertIncrementalEqualsFresh(
      matched,
      matched,
      `${name}-roundtrip`,
      remove,
      repair,
    );
  }
});

test("a delimiter parameter consumes its own backslash before the next line continuation", () => {
  for (const [prefix, end, quote, gap = ""] of [
    ["", `\${}}`, ""],
    ["#", `\${#}}`, ""],
    ["x", `\${x\\}}`, ""],
    ["x:", `\${x:\\}}`, "", "\0"],
    ["12", `\${12\\}}`, '"'],
  ]) {
    const start = `cat <<${quote}\${${prefix}\\\\${gap}`;
    const tail = `}}${quote}\n$probe\n${end}\necho AFTER\n`;
    const name = `delimiter-prefix-${prefix}`;
    const initial = writeSource(`${name}-initial`, start + tail);
    const source = `${start}\n${tail}`;
    const final = writeSource(`${name}-continued`, source);
    const nodes = sourceNodes(parseValidCst(final), source);
    for (const [type, expected] of [
      ["line_continuation", ["\\"]],
      ["here_document_end_text", [end]],
      ["parameter_expansion", quote ? [] : ["$probe"]],
      ["cmd_name", ["cat", "echo"]],
    ]) {
      assert.deepEqual(
        nodes.filter((node) => node.type === type).map((node) => node.text),
        expected,
        `${source}: ${type}`,
      );
    }
    const byte = Buffer.byteLength(start);
    assertIncrementalEqualsFresh(initial, final, name, {
      byte,
      deleteBytes: 0,
      insert: "\n",
    });
    assertIncrementalEqualsFresh(final, initial, name, {
      byte,
      deleteBytes: 1,
      insert: "",
    });
  }
});

test("delimiter parameter prefixes follow C-locale byte handling across UTF-8 widths and quoting", () => {
  for (const character of ["\u0080", "é", "あ", "😀"]) {
    for (const prefix of ["", "#", "a", "a:", "a:-"]) {
      const spelling = `\${${prefix}${character}}`;
      for (const [word, matches] of [
        [spelling, prefix !== ""],
        [`"${spelling}"`, prefix !== ""],
        [`'${spelling}'`, true],
        [`\\${spelling}`, true],
      ]) {
        const source = `cat <<${word}\nBODY\n${spelling}\nprintf AFTER\n`;
        const file = writeSource("multibyte-delimiter", source);
        if (!matches && word === spelling) {
          assert.equal(
            runParse({ source: file, mode: "recovery" }).recovery,
            true,
            source,
          );
          continue;
        }
        const nodes = sourceNodes(parseValidCst(file), source);
        assert.deepEqual(
          nodes
            .filter(({ type }) => type === "here_document_end_text")
            .map(({ text }) => text),
          matches ? [spelling] : [],
          source,
        );
        assert.deepEqual(
          nodes
            .filter(({ type }) => type === "cmd_name")
            .map(({ text }) => text),
          matches ? ["cat", "printf"] : ["cat"],
          source,
        );
      }
    }
    for (const prefix of ["", "#"]) {
      const source = `cat <<"\${${prefix}${character}}"\nBODY\n\${${prefix}}\nprintf AFTER\n`;
      const nodes = sourceNodes(
        parseValidCst(writeSource("multibyte-false-end", source)),
        source,
      );
      assert.equal(
        nodes.filter(({ type }) => type === "here_document_end_text").length,
        0,
        source,
      );
      assert.equal(
        nodes.filter(({ type }) => type === "cmd_name").length,
        1,
        source,
      );
    }
  }
});

test("substitutions inside here-document bodies read raw source", () => {
  for (const { name, source, ends, continuations } of [
    {
      name: "here-raw-tabs",
      source: "cat <<-E\n$(\ncat <<I\n\ta\n\tI\nI\n)\n\tE\n",
      ends: ["I", "E"],
      continuations: 0,
    },
    {
      name: "here-raw-quoted",
      source: "cat <<E\n$(\ncat <<'I'\na\\\nI\n)\nE\n",
      ends: ["I", "E"],
      continuations: 0,
    },
    {
      name: "here-raw-single",
      source: "cat <<E\n$(printf '%s' 'a\\\nb')\nE\n",
      ends: ["E"],
      continuations: 0,
    },
    {
      name: "here-raw-backquote",
      source: "cat <<E\n`cat <<'I'\na\\\nb\nI\n`\nE\n",
      ends: ["I", "E"],
      continuations: 1,
    },
  ]) {
    const nodes = sourceNodes(parseValidCst(writeSource(name, source)), source);
    assert.deepEqual(
      nodes
        .filter((node) => node.type === "here_document_end_text")
        .map((node) => node.text),
      ends,
      source,
    );
    assert.equal(
      nodes.filter((node) => node.type === "line_continuation").length,
      continuations,
      source,
    );
  }
});

test("here-document body size is independent of serialized delimiter capacity", () => {
  const bodyLineCount = 4096;
  const scannerStateCapacityBytes = 1024;
  for (const quoted of [false, true]) {
    const body = "ordinary body text\n".repeat(bodyLineCount);
    const output = parseValidCst(
      writeSource(
        "long-body",
        `cat <<${quoted ? "'END'" : "END"}\n${body}END\n`,
      ),
    );
    assert.match(output, /end: here_document_end/);
    const retained = `: \`cat <<${quoted ? "'A'" : "A"} <<B)v=${body}A\n$(printf X)\nB\n\`\n`;
    const initial = writeSource("long-retained-body", retained);
    const byte = retained.indexOf("v=");
    const edit = { byte, deleteBytes: 1, insert: "1" };
    const final = writeSource(
      "long-retained-body-edited",
      applyEdits(retained, [edit]),
    );
    assertIncrementalEqualsFresh(initial, final, "long retained body", edit);
  }
  const source = writeSource(
    "delimiter-capacity",
    `cat <<'${"D".repeat(scannerStateCapacityBytes)}'\nbody\n`,
  );
  assertRepeatedColdParse("resource", source, "oversized delimiter");
});

for (const [name, prefix, suffix] of [
  ["top-level", "", ""],
  ["command substitution", "echo $(\n", ")\n"],
]) {
  test(`${name}: emptying a queued delimiter preserves the next document and command`, () => {
    const namedText = `${prefix}cat <<-'A' <<-'B'\nbody-a\n\tA\nbody-b\n\tB\necho AFTER\n${suffix}`;
    const emptyText = `${prefix}cat <<-'' <<-'B'\nbody-a\n\t\nbody-b\n\tB\necho AFTER\n${suffix}`;
    const named = writeSource("queued-named", namedText);
    const empty = writeSource("queued-empty", emptyText);
    for (const [file, text, ends] of [
      [named, namedText, ["A", "B"]],
      [empty, emptyText, ["B"]],
    ]) {
      const nodes = sourceNodes(parseValidCst(file), text);
      for (const [type, expected] of [
        ["quoted_here_document_body", ["body-a\n", "body-b\n"]],
        ["here_document_end_text", ends],
      ]) {
        assert.deepEqual(
          nodes.filter((node) => node.type === type).map(({ text }) => text),
          expected,
        );
      }
      assert.equal(
        nodes.filter(({ type }) => type === "here_document_end").length,
        2,
      );
      assert.ok(
        nodes.some(({ type, text }) => type === "cmd_name" && text === "echo"),
      );
      assert.ok(
        nodes.some(({ type, text }) => type === "word" && text === "AFTER"),
      );
    }
    const declaration = namedText.indexOf("A");
    const terminator = namedText.indexOf("\tA") + 1;
    const edits = [
      { byte: terminator, deleteBytes: 1, insert: "" },
      { byte: declaration, deleteBytes: 1, insert: "" },
    ];
    const restore = [
      { byte: declaration, deleteBytes: 0, insert: "A" },
      { byte: terminator, deleteBytes: 0, insert: "A" },
    ];
    assertIncrementalEqualsFresh(named, empty, name, ...edits);
    assertIncrementalEqualsFresh(empty, named, name, ...restore);
    assertIncrementalEqualsFresh(named, named, name, ...edits, ...restore);
  });
}

for (const [name, initialWord, finalWord, initialType, finalType] of [
  [
    "file redirect to here-document",
    "<~END",
    "<<~END",
    "tilde_expansion",
    "here_end_text",
  ],
  ["tab stripping enabled", "<<END", "<<-END", "dless", "dlessdash"],
]) {
  test(`${name}: redirect edits update delimiter ownership and restore fresh CSTs`, () => {
    const initialText = `cat ${initialWord}\n\tEND\necho AFTER\n`;
    const finalText = `cat ${finalWord}\n\tEND\necho AFTER\n`;
    const initial = writeSource(`${name}-before`, initialText);
    const final = writeSource(`${name}-after`, finalText);
    for (const [file, text, present, absent] of [
      [initial, initialText, initialType, finalType],
      [final, finalText, finalType, initialType],
    ]) {
      const nodes = sourceNodes(parseValidCst(file), text);
      assert.equal(nodes.filter(({ type }) => type === present).length, 1);
      assert.equal(nodes.filter(({ type }) => type === absent).length, 0);
    }
    const edit = {
      byte: 4,
      deleteBytes: initialWord.length,
      insert: finalWord,
    };
    const restore = {
      byte: 4,
      deleteBytes: finalWord.length,
      insert: initialWord,
    };
    assertIncrementalEqualsFresh(initial, final, name, edit);
    assertIncrementalEqualsFresh(final, initial, name, restore);
    assertIncrementalEqualsFresh(initial, initial, name, edit, restore);
  });
}

for (const {
  name,
  prefix = "",
  suffix = "",
  word = "A",
  quotedWord = "'A'",
} of [
  { name: "top-level" },
  { name: "substitution", prefix: "echo $(\n", suffix: ")\n" },
  { name: "backquote", prefix: "echo `\n", suffix: "`\n" },
  {
    name: "arithmetic value operand",
    word: `$((1+\${x:-'2'}))`,
    quotedWord: `"$((1+\${x:-'2'}))"`,
  },
  {
    name: "arithmetic pattern operand",
    word: `$((1+\${x#2}))`,
    quotedWord: `$((1+\${x#'2'}))`,
  },
]) {
  test(`${name}: quoting the first queued delimiter suppresses only its own expansions`, () => {
    const header = `${prefix}cat <<`;
    const body = ` <<B\n$v $(printf first) $((1+2))\n${word}\n$v $(printf second)\nB\necho AFTER\n${suffix}`;
    const initialText = header + word + body;
    const finalText = header + quotedWord + body;
    const initial = writeSource("queued-expanded", initialText);
    const final = writeSource("queued-quoted", finalText);
    for (const [file, text, quoted] of [
      [initial, initialText, false],
      [final, finalText, true],
    ]) {
      const nodes = sourceNodes(parseValidCst(file), text);
      assert.deepEqual(
        nodes
          .filter(({ type }) => type === "here_document_end_text")
          .map(({ text }) => text),
        [word, "B"],
      );
      assert.equal(
        nodes.filter(({ type }) => type === "quoted_here_document_body").length,
        quoted ? 1 : 0,
      );
      assert.equal(
        nodes.filter(({ type }) => type === "here_document_body").length,
        quoted ? 1 : 2,
      );
      assert.equal(
        nodes.filter(({ type }) => type === "arithmetic_expansion").length,
        quoted ? 0 : 1,
      );
      assert.equal(
        nodes.filter(
          ({ type, text }) => type === "cmd_name" && text === "printf",
        ).length,
        quoted ? 1 : 2,
      );
      assert.ok(
        nodes.some(({ type, text }) => type === "word" && text === "AFTER"),
      );
    }
    const byte = Buffer.byteLength(header);
    const edit = {
      byte,
      deleteBytes: Buffer.byteLength(word),
      insert: quotedWord,
    };
    const restore = {
      byte,
      deleteBytes: Buffer.byteLength(quotedWord),
      insert: word,
    };
    assertIncrementalEqualsFresh(initial, final, name, edit);
    assertIncrementalEqualsFresh(final, initial, name, restore);
    assertIncrementalEqualsFresh(initial, initial, name, edit, restore);
  });
}

for (const { name, beforeWord, afterWord, beforeEnd, afterEnd } of [
  {
    name: "parameter operand single quotes survive outer double quotes",
    beforeWord: `"\${x:-"ab"}"`,
    afterWord: `"\${x:-'ab'}"`,
    beforeEnd: `\${x:-ab}`,
    afterEnd: `\${x:-'ab'}`,
  },
  {
    name: "command delimiter outer quotes can be removed",
    beforeWord: "\"$(printf 'ab')\"",
    afterWord: "$(printf 'ab')",
    beforeEnd: "$(printf ab)",
    afterEnd: "$(printf ab)",
  },
  {
    name: "command delimiter inner quote kind leaves matching unchanged",
    beforeWord: "\"$(printf 'ab')\"",
    afterWord: '"$(printf "ab")"',
    beforeEnd: "$(printf ab)",
    afterEnd: "$(printf ab)",
  },
  {
    name: "a quoted suffix extends a command-shaped delimiter",
    beforeWord: "\"$(printf 'ab')\"",
    afterWord: "$(printf 'ab')\"tail\"",
    beforeEnd: "$(printf ab)",
    afterEnd: "$(printf ab)tail",
  },
]) {
  test(`${name}: coordinated declaration and terminator edits preserve quoted body ownership`, () => {
    const beforeText = `cat <<${beforeWord}\n$literal\n${beforeEnd}\necho AFTER\n`;
    const afterText = `cat <<${afterWord}\n$literal\n${afterEnd}\necho AFTER\n`;
    const before = writeSource(`${name}-before`, beforeText);
    const after = writeSource(`${name}-after`, afterText);
    for (const [file, text, word, end] of [
      [before, beforeText, beforeWord, beforeEnd],
      [after, afterText, afterWord, afterEnd],
    ]) {
      const nodes = sourceNodes(parseValidCst(file), text);
      for (const [type, expected] of [
        ["here_end_text", [word]],
        ["here_document_end_text", [end]],
        ["quoted_here_document_body", ["$literal\n"]],
        ["cmd_name", ["cat", "echo"]],
        ["parameter_expansion", []],
        ["command_substitution", []],
      ]) {
        assert.deepEqual(
          nodes.filter((node) => node.type === type).map(({ text }) => text),
          expected,
          `${name}: ${type}`,
        );
      }
    }
    const edits = [
      {
        byte: Buffer.byteLength(`cat <<${beforeWord}\n$literal\n`),
        deleteBytes: Buffer.byteLength(beforeEnd),
        insert: afterEnd,
      },
      {
        byte: 6,
        deleteBytes: Buffer.byteLength(beforeWord),
        insert: afterWord,
      },
    ];
    const restore = [
      {
        byte: Buffer.byteLength(`cat <<${afterWord}\n$literal\n`),
        deleteBytes: Buffer.byteLength(afterEnd),
        insert: beforeEnd,
      },
      {
        byte: 6,
        deleteBytes: Buffer.byteLength(afterWord),
        insert: beforeWord,
      },
    ];
    assertIncrementalEqualsFresh(before, after, name, ...edits);
    assertIncrementalEqualsFresh(after, before, name, ...restore);
    assertIncrementalEqualsFresh(before, before, name, ...edits, ...restore);
  });
}

for (const { name, beforeWord, afterWord, beforeEnd, afterEnd } of [
  {
    name: "hexadecimal escape digit limit",
    beforeWord: "$'\\x41'",
    afterWord: "$'\\x414'",
    beforeEnd: "A",
    afterEnd: "A4",
  },
  {
    name: "octal escape digit limit",
    beforeWord: "$'\\101'",
    afterWord: "$'\\1012'",
    beforeEnd: "A",
    afterEnd: "A2",
  },
  {
    name: "short Unicode escape digit limit",
    beforeWord: "$'\\u0041'",
    afterWord: "$'\\u00412'",
    beforeEnd: "A",
    afterEnd: "A2",
  },
  {
    name: "long Unicode escape digit limit",
    beforeWord: "$'\\U00000041'",
    afterWord: "$'\\U000000412'",
    beforeEnd: "A",
    afterEnd: "A2",
  },
  {
    name: "control escapes of digits and punctuation",
    beforeWord: "$'\\c0'",
    afterWord: "$'\\c!'",
    beforeEnd: "p",
    afterEnd: "a",
  },
  {
    name: "NUL escape truncates the delimiter value",
    beforeWord: "$'A\\0ignored'",
    afterWord: "$'A\\102ignored'",
    beforeEnd: "A",
    afterEnd: "ABignored",
  },
  {
    name: "escaped Unicode changes terminator byte width",
    beforeWord: "$'\\u00e9'",
    afterWord: "$'\\U0001f600'",
    beforeEnd: "é",
    afterEnd: "😀",
  },
]) {
  test(`${name}: delimiter value edits retain quoted spelling and the following document`, () => {
    const body = "\n$v\n";
    const tail = "\n$second\nB\necho AFTER\n";
    const beforeText = `cat <<${beforeWord} <<'B'${body}${beforeEnd}${tail}`;
    const afterText = `cat <<${afterWord} <<'B'${body}${afterEnd}${tail}`;
    const before = writeSource(`${name}-before`, beforeText);
    const after = writeSource(`${name}-after`, afterText);
    for (const [file, text, word, end] of [
      [before, beforeText, beforeWord, beforeEnd],
      [after, afterText, afterWord, afterEnd],
    ]) {
      const nodes = sourceNodes(parseValidCst(file), text);
      for (const [type, expected] of [
        ["here_end_text", [word, "'B'"]],
        ["here_document_end_text", [end, "B"]],
        ["quoted_here_document_body", ["$v\n", "$second\n"]],
        ["cmd_name", ["cat", "echo"]],
        ["parameter_expansion", []],
      ]) {
        assert.deepEqual(
          nodes.filter((node) => node.type === type).map(({ text }) => text),
          expected,
          `${name}: ${type}`,
        );
      }
      const firstEnd = nodes.find(
        ({ type }) => type === "here_document_end_text",
      );
      assert.ok(firstEnd);
      assert.equal(firstEnd.end - firstEnd.start, Buffer.byteLength(end));
      const declaration = nodes.find(({ type }) => type === "here_end_text");
      assert.ok(declaration);
      assert.equal(
        declaration.end - declaration.start,
        Buffer.byteLength(word),
      );
    }
    const edits = [
      {
        byte: Buffer.byteLength(`cat <<${beforeWord} <<'B'${body}`),
        deleteBytes: Buffer.byteLength(beforeEnd),
        insert: afterEnd,
      },
      {
        byte: 6,
        deleteBytes: Buffer.byteLength(beforeWord),
        insert: afterWord,
      },
    ];
    const restore = [
      {
        byte: Buffer.byteLength(`cat <<${afterWord} <<'B'${body}`),
        deleteBytes: Buffer.byteLength(afterEnd),
        insert: beforeEnd,
      },
      {
        byte: 6,
        deleteBytes: Buffer.byteLength(afterWord),
        insert: beforeWord,
      },
    ];
    assertIncrementalEqualsFresh(before, after, `${name}: edit`, ...edits);
    assertIncrementalEqualsFresh(after, before, `${name}: restore`, ...restore);
    assertIncrementalEqualsFresh(
      before,
      before,
      `${name}: roundtrip`,
      ...edits,
      ...restore,
    );
  });
}

for (const [name, innerWord, innerBodyType] of [
  ["expanded inner document", "INNER", "here_document_body"],
  ["quoted inner document", "'INNER'", "quoted_here_document_body"],
]) {
  test(`${name}: inserting an outer delimiter into the inner body preserves document boundaries`, () => {
    const prefix = `cat <<OUTER\n$(cat <<${innerWord}\n`;
    const middle = "INNER\n)\nOUTER\necho AFTER\n";
    const initialText = `${prefix}$value\n${middle}`;
    const finalText = `${prefix}$value\nOUTER\n${middle}`;
    const initial = writeSource(`${name}-initial`, initialText);
    const final = writeSource(`${name}-final`, finalText);
    for (const [file, text, expectedBody] of [
      [initial, initialText, "$value\n"],
      [final, finalText, "$value\nOUTER\n"],
    ]) {
      const nodes = sourceNodes(parseValidCst(file), text);
      assert.deepEqual(
        nodes
          .filter(({ type }) => type === "here_document_end_text")
          .map(({ text }) => text),
        ["INNER", "OUTER"],
      );
      assert.ok(
        nodes.some(
          ({ type, text }) => type === innerBodyType && text === expectedBody,
        ),
      );
      assert.deepEqual(
        nodes.filter(({ type }) => type === "cmd_name").map(({ text }) => text),
        ["cat", "cat", "echo"],
      );
      assert.equal(
        nodes.filter(({ type }) => type === "parameter_expansion").length,
        innerWord === "INNER" ? 1 : 0,
      );
    }
    const byte = Buffer.byteLength(`${prefix}$value\n`);
    const insert = { byte, deleteBytes: 0, insert: "OUTER\n" };
    const remove = { byte, deleteBytes: 6, insert: "" };
    assertIncrementalEqualsFresh(initial, final, name, insert);
    assertIncrementalEqualsFresh(final, initial, name, remove);
    assertIncrementalEqualsFresh(initial, initial, name, insert, remove);
  });
}

test("pending legacy tokens close only the first command substitution across enclosing contexts", () => {
  for (const [token, body] of [
    [")", "$(first)$(second)"],
    [")", "$(\nfirst\n$(second)"],
    [")", `\${v:-$(first)}$(second)`],
    [")", "$((1+$(first)))$(second)"],
    [")", "$((1))$(first)$(second)"],
    [")", '\\`ignored \\"\\`$(second)'],
    [")", "\\`\\`$(second)"],
    [";;", '\\`ignored \\"\\`$(second)'],
    [";;", "\\`\\`$(second)"],
  ]) {
    const substitution = `\`cat <<A${token}${body}\n\``;
    for (const source of [
      `: ${substitution}\n`,
      `: "${substitution}"\n`,
      `: $((1+${substitution}))\n`,
      `: [${substitution}]\n`,
      `: \${v:-${substitution}}\n`,
      `cat <<OUT\n${substitution}\nOUT\n`,
    ]) {
      const nodes = sourceNodes(
        parseValidCst(writeSource("pending-legacy-token", source)),
        source,
      );
      const commands = nodes.filter(({ type }) => type === "cmd_name");
      assert.deepEqual(
        commands.map(({ text }) => text),
        [source.startsWith("cat") ? "cat" : ":", "cat", "second"],
        source,
      );
      const substitutions = nodes.filter(
        ({ type }) => type === "command_substitution",
      );
      assert.deepEqual(
        substitutions.map(({ text }) => text),
        body.startsWith("\\`") ? ["$(second)"] : ["$(", "$(second)"],
        source,
      );
    }
  }
});

test("retained words expose only local operators, redirects and command arguments", () => {
  for (const [suffix, type, text] of [
    ["", "command_substitution", "$()"],
    ["| next", "pipe_sequence", "| next"],
    ["&& next", "and_or", "&& next"],
    ["; next", "list", "; next"],
    ["&", "complete_command", "&"],
    [">out", "cmd_suffix", ">out"],
  ]) {
    const source = `: \`cat <<A <<B)probe\nA\n$(${suffix})\nB\n\`\n`;
    const nodes = sourceNodes(
      parseValidCst(writeSource("retained-source", source)),
      source,
    );
    assert.ok(
      nodes.some((node) => node.type === type && node.text === text),
      source,
    );
    const local = nodes.filter(
      ({ start, end }) =>
        start >= source.indexOf("$(") && end <= source.indexOf("\nB"),
    );
    assert.ok(
      local.every(({ start, end }) => end > start),
      source,
    );
    assert.deepEqual(
      local.filter(({ type }) => type === "cmd_name").map(({ text }) => text),
      suffix.endsWith("next") ? ["next"] : [],
      source,
    );
  }
  const source = ": `cat <<A($(printf X))\n`\n";
  const nodes = sourceNodes(
    parseValidCst(writeSource("retained-subshell", source)),
    source,
  );
  const subshell = nodes.find(({ type }) => type === "subshell");
  assert.equal(subshell?.text, "printf X)");
  assert.deepEqual(
    nodes
      .filter(
        ({ type, start, end }) =>
          type.startsWith('"') &&
          start >= subshell.start &&
          end <= subshell.end,
      )
      .map(({ type }) => type),
    ['")"'],
  );
});

test("compound remainders preserve word classes, reserved starts and body overwrites", () => {
  for (const header of [
    "(cat <<A)",
    "{ cat <<A; } ",
    "if :; then cat <<A; fi ",
  ]) {
    for (const [word, commandWord] of [
      ["probe", false],
      ["1", false],
      ["12", false],
      ["v=VALUE", true],
      ["'v=VALUE'", false],
      ["v\\\n=VALUE", true],
    ]) {
      const source = `: \`${header}${word}\n$(printf X)\nA\n\`\n`;
      const nodes = sourceNodes(
        parseValidCst(writeSource("compound-retained-word", source)),
        source,
      );
      const local = nodes.filter(
        ({ start, end }) =>
          start >= source.indexOf("$(") && end <= source.indexOf("\nA\n"),
      );
      assert.equal(
        local.some(({ type }) => type === "cmd_name"),
        false,
        source,
      );
      assert.deepEqual(
        local.filter(({ type }) => type === "cmd_word").map(({ text }) => text),
        commandWord ? ["printf"] : [],
        source,
      );
    }
  }
  for (const [token, suffix, owner] of [
    ["if", ":; then :; fi", "if_clause"],
    ["for", "x; do :; done", "for_clause"],
    ["case", "x in x) :;; esac", "case_clause"],
    ["while", ":; do :; done", "while_clause"],
    ["until", ":; do :; done", "until_clause"],
    ["{", ":; }", "brace_group"],
    ["!", "printf X", "pipeline"],
    ["probe", " () { :; }", "function_definition"],
  ]) {
    const source = `: \`(cat <<A)${token}\n$(${suffix})\nA\n\`\n`;
    const nodes = sourceNodes(
      parseValidCst(writeSource("compound-retained-opener", source)),
      source,
    );
    const local = nodes.filter(
      ({ start, end }) =>
        start >= source.indexOf("$(") && end <= source.indexOf("\nA\n"),
    );
    assert.ok(
      local.some(({ type }) => type === owner),
      source,
    );
    assert.equal(
      local.some(({ text }) => text === token),
      false,
      source,
    );
    assert.ok(
      local.every(({ start, end }) => end > start),
      source,
    );
  }
  const source = ": `(cat <<A <<B)if\nA\n$(printf X)\nB\n`\n";
  const nodes = sourceNodes(
    parseValidCst(writeSource("compound-retained-overwrite", source)),
    source,
  );
  assert.deepEqual(
    nodes.filter(({ type }) => type === "cmd_name").map(({ text }) => text),
    [":", "cat"],
  );
  assert.equal(
    nodes.some(({ type }) => type === "if_clause"),
    false,
  );
});

test("pending tokens are overwritten by each body until the first parsed substitution consumes them", () => {
  for (const [inner, names, words] of [
    [
      "cat <<A <<'B' <<C)probe\nA\nv=VALUE\nB\n$(printf X)$(later)\nC\n",
      [":", "cat", "later"],
      ["printf"],
    ],
    ["cat <<A <<B)$(:)\nA\n$(printf X)\nB\n", [":", "cat", "printf"], []],
    [
      `cat <<A <<B)\${v:-$(:)}\nA\n$(printf X)\nB\n`,
      [":", "cat", "printf"],
      [],
    ],
    [
      "cat <<A <<B)probe\nA\n\\`printf X)ignored\\`$(later)\nB\n",
      [":", "cat", "later"],
      [],
    ],
    ["cat <<A <<B\nprobe\nA\n$(printf X)\nB\n", [":", "cat", "printf"], []],
  ]) {
    const source = `: \`${inner}\`\n`;
    const nodes = sourceNodes(
      parseValidCst(writeSource("retained-consumption", source)),
      source,
    );
    assert.deepEqual(
      nodes.filter(({ type }) => type === "cmd_name").map(({ text }) => text),
      names,
      source,
    );
    assert.deepEqual(
      nodes.filter(({ type }) => type === "cmd_word").map(({ text }) => text),
      words,
      source,
    );
  }
  for (const suffix of ["next (ignored", "next;;ignored", "next; fi ignored"]) {
    const source = `: \`cat <<A <<B)probe\nA\n\\\`${suffix}\\\`\nB\n\`\n`;
    const nodes = sourceNodes(
      parseValidCst(writeSource("retained-remainder", source)),
      source,
    );
    assert.equal(
      nodes.filter(({ type }) => type === "backquote_remainder").length,
      2,
      source,
    );
  }
});

test("bracket and class lookahead use the retained token at the first substitution in the pattern", () => {
  for (const [header, pattern, characterClass] of [
    ["cat <<E)", "[a$(]"],
    ["cat <<E)", "[$(a$(printf ])]"],
    ["cat <<E)", `[\${p:-$(a}]`],
    ["cat <<E)", "[[:a$((1+$(2))b:]]", "[:a$((1+$(2))b:]"],
    ["cat <<E)", "[\\`printf a\\`$(printf ])]"],
    ["cat <<E(", "[$(printf a) && printf ])]"],
    ["(cat <<E)case\n", "[$(a in a) printf ];; esac)]"],
    ["(cat <<E)word\n", "[$(case)]"],
    ["(cat <<E)n=v\n", "[$(case)]"],
  ]) {
    const source = `: \`${header}\${v#${pattern}}\nE\n\`\n`;
    const nodes = sourceNodes(
      parseValidCst(writeSource("retained-pattern", source)),
      source,
    );
    for (const [type, expected] of [
      ["pattern_bracket_source", [pattern]],
      [
        "pattern_character_class_source",
        characterClass ? [characterClass] : [],
      ],
    ]) {
      assert.deepEqual(
        nodes.filter((node) => node.type === type).map((node) => node.text),
        expected,
        source,
      );
    }
  }
});

test("retained declaration and forwarding commands keep assignment arguments and tilde context", () => {
  for (const [command, suffix, names] of [
    ["export", "x=$v y=~", ["x", "y"]],
    ["'ex'port", "x=$v y=~", ["x", "y"]],
    ["readonly", "x=$v y=~", ["x", "y"]],
    ["local", ">out y=~", ["y"]],
    ["command", "export x=$v y=~", ["x", "y"]],
    ["command", "-p -- export x=$v y=~", ["x", "y"]],
    ["'command'", "-- readonly y=~", ["y"]],
    ["command", ">out -p export y=~", ["y"]],
    ["command", "-v export y=~", []],
    ["command", "-- -- export y=~", []],
    ["probe", "x=$v y=~", []],
  ]) {
    const source = `: \`(cat <<A)${command}\n$(${suffix})\nA\n\`\n`;
    const nodes = sourceNodes(
      parseValidCst(writeSource("retained-declaration", source)),
      source,
    );
    assert.deepEqual(
      nodes
        .filter(
          ({ type, field }) => type === "variable_name" && field === "name",
        )
        .map(({ text }) => text),
      names,
      source,
    );
    assert.equal(
      nodes.filter(({ type }) => type === "tilde_expansion").length,
      names.length ? 1 : 0,
      source,
    );
  }
});

test("retained tokens preserve invalid command and function boundaries", () => {
  for (const inner of [
    "cat <<A($(printf X)\n",
    "cat <<A <<B)probe\nA\n$( () { :; })\nB\n",
    "cat <<A <<B)probe\nA\n$(if :; then :; fi)\nB\n",
    "(cat <<A)in\n$(printf X)\nA\n",
    "(cat <<A)in\n\\`printf X\\`\nA\n",
    "(cat <<A)export\n$( () { :; })\nA\n",
    "(cat <<A)'probe'\n$( () { :; })\nA\n",
    ...[
      ";;",
      "; then ",
      "; elif ",
      "; else ",
      "; fi ",
      "; do ",
      "; done ",
      "; esac ",
      "; } ",
    ].map((token) => `cat <<A${token}$(:)\n`),
  ]) {
    const source = `: \`${inner}\`\n`;
    assert.equal(
      hasRecovery(
        runParse({
          source: writeSource("invalid-retained-token", source),
          mode: "recovery",
        }).output,
      ),
      true,
      source,
    );
  }
});

test("edits to earlier bodies update retained classifications and repairs restore fresh CSTs", () => {
  for (const [source, removed, inserted, mode] of [
    [
      ": `cat <<A <<B)v=VALUE\nA\n$(v=NEXT printf X)\nB\n`\n",
      "<<A",
      "<<'A'",
      "valid",
    ],
    [
      ": `cat <<'A' <<B)v=VALUE\nA\n$(v=NEXT printf X)\nB\n`\n",
      "v=VALUE",
      "v+=VALUE",
      "valid",
    ],
    [": `cat <<A <<B)A\n$( () { :; })\nB\n`\n", ")A", ")probe\nA", "recovery"],
    [": `cat <<A <<B)probe\nA\n$(printf X)\nB\n`\n", "probe", "$(:)", "valid"],
    [": `cat <<A($(printf X))\n`\n", "A(", "A)", "valid"],
    [": `(cat <<A)probe\n$(printf X)\nA\n`\n", "probe", "v=VALUE", "valid"],
    [": `(cat <<A)probe\n$(x=$v y=~)\nA\n`\n", "probe", "export", "valid"],
    [": `(cat <<A)command\n$(-p export y=~)\nA\n`\n", "-p", "-v", "valid"],
    [": `(cat <<A)if\n$(:; then :; fi)\nA\n`\n", ")if", ")probe", "recovery"],
    [": `(cat <<A)probe\n$()\nA\n`\n", "probe", "}", "recovery"],
    [": `(cat <<A)probe\n\\`\\`\nA\n`\n", "probe", "in", "recovery"],
    [": `(cat <<A)probe\n\\`:\\`\nA\n`\n", "probe", "in", "recovery"],
    [": `(cat <<A)probe\n\\`v=X\\`\nA\n`\n", "probe", "in", "recovery"],
    [": `(cat <<A)probe\n\\`printf X\\`\nA\n`\n", "probe", "}", "valid"],
    [": `(cat <<A)probe\n$(\nnext)\nA\n`\n", "next", "", "valid"],
    [": `(cat <<A)v=X\n$(\nnext)\nA\n`\n", "$(\n", "$( ", "valid"],
    [": `(cat <<A)export\n$(\nnext)\nA\n`\n", "$(\n", "$( # note\n", "valid"],
    [": `(cat <<A)command\n\\`\nnext\\`\nA\n`\n", "next", "", "valid"],
    [
      ": `cat <<A <<B)probe\nA\n\\`printf X)ignored\\`$(later)\nB\n`\n",
      "X)ignored",
      "X (ignored",
      "valid",
    ],
  ]) {
    const byte = source.indexOf(removed);
    const initial = writeSource("retained-edit", source);
    const edit = { byte, deleteBytes: removed.length, insert: inserted };
    const repair = { byte, deleteBytes: inserted.length, insert: removed };
    assertIncrementalEqualsFresh(initial, initial, source, edit, repair);
    const final =
      source.slice(0, byte) + inserted + source.slice(byte + removed.length);
    const finalSource = writeSource("retained-edited", final);
    if (mode === "valid") {
      assertIncrementalEqualsFresh(initial, finalSource, source, edit);
    } else {
      assert.equal(
        runParse({
          source: initial,
          edits: [edit],
          expectedSource: finalSource,
          mode: "recovery",
        }).recovery,
        true,
        source,
      );
    }
  }
});

test("retained command classes give intervening and trailing newlines their ordinary owners", () => {
  const backquote = (body) =>
    `\`${body.replaceAll("\\", "\\\\").replaceAll("`", "\\`")}\``;
  for (const kind of ["command", "backquote"]) {
    for (const word of ["probe", "v=X", "export", "command"]) {
      for (const layout of [
        "\n",
        "\n\n",
        " # note\n",
        "\n# note\n",
        "\n \n",
        " \\\n\n",
        "\n\\\n ",
      ]) {
        for (const [tail, names] of [
          ["", []],
          ["next", ["next"]],
          ["next\nlater", ["next", "later"]],
          ["cat <<C\ninner\nC\nnext", ["cat", "next"]],
        ]) {
          const body = layout + tail;
          const substitution =
            kind === "command" ? `$(${body})` : backquote(body);
          const source = `: ${backquote(`(cat <<A)${word}\n${substitution}\nA\n`)}\n`;
          const nodes = sourceNodes(
            parseValidCst(writeSource("retained-newline-owner", source)),
            source,
          );
          const owner = nodes
            .filter(({ type }) => type === `${kind}_substitution_body`)
            .at(-1);
          assert.ok(owner, source);
          const local = nodes.filter(
            ({ depth, start, end }) =>
              depth > owner.depth && start >= owner.start && end <= owner.end,
          );
          const commands = local.find(
            ({ type, depth }) =>
              type === "complete_commands" && depth === owner.depth + 2,
          );
          assert.equal(Boolean(commands), names.length > 0, source);
          assert.deepEqual(
            local
              .filter(({ type }) => type === "cmd_name")
              .map(({ text }) => text),
            names,
            source,
          );
          if (commands) {
            const first = local.find(
              ({ depth }) => depth === commands.depth + 2,
            );
            assert.equal(first?.type, "newline_list", source);
            assert.equal(first?.field, "separator", source);
          } else {
            assert.ok(
              local.some(
                ({ type, depth }) =>
                  type === "linebreak" && depth === owner.depth + 2,
              ),
              source,
            );
          }
          assert.ok(
            local.every(({ start, end }) => end > start),
            source,
          );
        }
      }
    }
  }
});
