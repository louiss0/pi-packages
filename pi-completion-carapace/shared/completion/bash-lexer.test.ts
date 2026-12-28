import { describe, expect, it } from "vitest";

import {
  extractBashCompletionContext,
  lexBashCompletionCommandLine,
  tokenizeBashCommandLine,
} from "./bash-lexer";

describe("extractBashCompletionContext", () => {
  it("extracts the current command segment and partial word", () => {
    const line = "!git status";

    expect(extractBashCompletionContext([line], 0, line.length)).toEqual({
      commandLine: "git status",
      tokens: ["git", "status"],
      currentWord: "status",
      commandName: "git",
      arguments: [],
      replacementStart: 5,
      replacementEnd: 11,
      quote: null,
      isRedirectionTarget: false,
      isComment: false,
      substitution: null,
    });
  });

  it("represents a trailing space as an empty current word", () => {
    const line = "!git checkout ";

    expect(extractBashCompletionContext([line], 0, line.length)).toMatchObject({
      commandLine: "git checkout ",
      tokens: ["git", "checkout", ""],
      currentWord: "",
      commandName: "git",
      arguments: ["checkout"],
      replacementStart: 14,
      replacementEnd: 14,
    });
  });

  it("only considers text before the cursor and preserves replacement offsets", () => {
    const line = "!git sta --verbose";

    expect(extractBashCompletionContext([line], 0, 8)).toMatchObject({
      commandLine: "git sta",
      tokens: ["git", "sta"],
      currentWord: "sta",
      commandName: "git",
      arguments: [],
      replacementStart: 5,
      replacementEnd: 8,
    });
  });

  it("supports double bang and leading whitespace", () => {
    const line = "  !!gi";

    expect(extractBashCompletionContext([line], 0, line.length)).toMatchObject({
      commandLine: "gi",
      tokens: ["gi"],
      currentWord: "gi",
      commandName: "gi",
      replacementStart: 4,
      replacementEnd: 6,
    });
  });

  it("returns null outside single-line shell context", () => {
    expect(extractBashCompletionContext(["git status"], 0, 10)).toBeNull();
    expect(extractBashCompletionContext(["!git", "next"], 0, 4)).toBeNull();
    expect(extractBashCompletionContext(["!git"], 1, 0)).toBeNull();
    expect(extractBashCompletionContext(["!git"], 0, -1)).toBeNull();
    expect(extractBashCompletionContext(["!git"], 0, 99)).toBeNull();
    expect(extractBashCompletionContext([], 0, 0)).toBeNull();
  });

  it("tracks quotes and escapes while unquoting words", () => {
    expect(
      extractBashCompletionContext(['!echo "hello world" '], 0, 20),
    ).toMatchObject({
      tokens: ["echo", "hello world", ""],
      currentWord: "",
      quote: null,
    });

    expect(
      extractBashCompletionContext(['!echo "hello wo'], 0, 15),
    ).toMatchObject({
      tokens: ["echo", "hello wo"],
      currentWord: "hello wo",
      replacementStart: 6,
      replacementEnd: 15,
      quote: '"',
    });

    const singleQuoted = "!echo 'a\\b c'";
    expect(
      extractBashCompletionContext([singleQuoted], 0, singleQuoted.length),
    ).toMatchObject({
      tokens: ["echo", "a\\b c"],
      quote: null,
    });

    expect(
      extractBashCompletionContext(["!echo foo\\ bar"], 0, 14),
    ).toMatchObject({
      tokens: ["echo", "foo bar"],
      currentWord: "foo bar",
      replacementStart: 6,
      replacementEnd: 14,
    });

    expect(
      extractBashCompletionContext(['!echo "a\\"b"'], 0, 12),
    ).toMatchObject({
      tokens: ["echo", 'a"b'],
      quote: null,
    });

    expect(
      extractBashCompletionContext(['!echo "a\\nb"'], 0, 12),
    ).toMatchObject({
      tokens: ["echo", "a\\nb"],
      quote: null,
    });

    expect(
      extractBashCompletionContext(['!echo foo"bar baz"qux'], 0, 21),
    ).toMatchObject({
      tokens: ["echo", "foobar bazqux"],
    });

    expect(
      extractBashCompletionContext(["!echo $'foo bar'"], 0, 16),
    ).toMatchObject({
      tokens: ["echo", "foo bar"],
      quote: null,
    });
  });

  it("resets the command segment at shell operators", () => {
    const logicalAnd = "!git status && git com";
    expect(
      extractBashCompletionContext([logicalAnd], 0, logicalAnd.length),
    ).toMatchObject({
      tokens: ["git", "com"],
      currentWord: "com",
      commandName: "git",
      arguments: [],
      replacementStart: 19,
      replacementEnd: 22,
    });

    const pipeline = "!echo one | grep t";
    expect(
      extractBashCompletionContext([pipeline], 0, pipeline.length),
    ).toMatchObject({
      tokens: ["grep", "t"],
      currentWord: "t",
      commandName: "grep",
      arguments: [],
      replacementStart: 17,
      replacementEnd: 18,
    });

    const semicolon = "!echo one; git status ";
    expect(
      extractBashCompletionContext([semicolon], 0, semicolon.length),
    ).toMatchObject({
      tokens: ["git", "status", ""],
      currentWord: "",
      commandName: "git",
      arguments: ["status"],
    });

    const background = "!echo one || echo two & git st";
    expect(
      extractBashCompletionContext([background], 0, background.length),
    ).toMatchObject({
      tokens: ["git", "st"],
      commandName: "git",
      currentWord: "st",
      replacementStart: background.length - 2,
      replacementEnd: background.length,
    });

    const trailingPipe = "!git status | ";
    expect(
      extractBashCompletionContext([trailingPipe], 0, trailingPipe.length),
    ).toMatchObject({
      tokens: [""],
      currentWord: "",
      commandName: "",
      replacementStart: trailingPipe.length,
      replacementEnd: trailingPipe.length,
    });

    const subshell = "!(git st";
    expect(
      extractBashCompletionContext([subshell], 0, subshell.length),
    ).toMatchObject({
      tokens: ["git", "st"],
      commandName: "git",
      currentWord: "st",
      replacementStart: 6,
      replacementEnd: 8,
    });
  });

  it("detects comments only at word boundaries", () => {
    const comment = "!echo hi # comment";
    expect(
      extractBashCompletionContext([comment], 0, comment.length),
    ).toMatchObject({
      tokens: ["echo", "hi", ""],
      currentWord: "",
      isComment: true,
      isRedirectionTarget: false,
    });

    expect(
      extractBashCompletionContext(["!echo foo#bar"], 0, 13),
    ).toMatchObject({
      tokens: ["echo", "foo#bar"],
      isComment: false,
    });

    expect(
      extractBashCompletionContext(['!echo "# not comment"'], 0, 20),
    ).toMatchObject({
      tokens: ["echo", "# not comment"],
      isComment: false,
    });
  });

  it("extracts redirection targets without treating them as arguments", () => {
    const redirectOut = "!echo hi > out.txt";
    expect(
      extractBashCompletionContext([redirectOut], 0, redirectOut.length),
    ).toMatchObject({
      tokens: ["echo", "hi"],
      currentWord: "out.txt",
      commandName: "echo",
      arguments: ["hi"],
      replacementStart: 11,
      replacementEnd: 18,
      isRedirectionTarget: true,
    });

    const emptyTarget = "!echo hi > ";
    expect(
      extractBashCompletionContext([emptyTarget], 0, emptyTarget.length),
    ).toMatchObject({
      tokens: ["echo", "hi"],
      currentWord: "",
      arguments: ["hi"],
      replacementStart: 11,
      replacementEnd: 11,
      isRedirectionTarget: true,
    });

    const completedRedirect = "!echo hi > out.txt ";
    expect(
      extractBashCompletionContext(
        [completedRedirect],
        0,
        completedRedirect.length,
      ),
    ).toMatchObject({
      tokens: ["echo", "hi", ""],
      currentWord: "",
      arguments: ["hi"],
      isRedirectionTarget: false,
    });

    const fdDup = "!echo hi 2>&1 ";
    expect(
      extractBashCompletionContext([fdDup], 0, fdDup.length),
    ).toMatchObject({
      tokens: ["echo", "hi", ""],
      currentWord: "",
      isRedirectionTarget: false,
    });

    const appendRedirect = "!echo hi >> out";
    expect(
      extractBashCompletionContext([appendRedirect], 0, appendRedirect.length),
    ).toMatchObject({
      tokens: ["echo", "hi"],
      currentWord: "out",
      isRedirectionTarget: true,
    });

    const inputRedirect = "!echo hi < in";
    expect(
      extractBashCompletionContext([inputRedirect], 0, inputRedirect.length),
    ).toMatchObject({
      tokens: ["echo", "hi"],
      currentWord: "in",
      isRedirectionTarget: true,
    });
  });

  it("keeps substitution-shaped text within words", () => {
    const substitution = "!echo $(git status) ";
    expect(
      extractBashCompletionContext([substitution], 0, substitution.length),
    ).toMatchObject({
      tokens: ["echo", "$(git status)", ""],
      currentWord: "",
      commandName: "echo",
      arguments: ["$(git status)"],
      substitution: null,
    });

    const quotedSubstitution = '!echo "$(git status)" ';
    expect(
      extractBashCompletionContext(
        [quotedSubstitution],
        0,
        quotedSubstitution.length,
      ),
    ).toMatchObject({
      tokens: ["echo", "$(git status)", ""],
      currentWord: "",
      quote: null,
    });

    const pipelineSubstitution = "!echo $(echo hi | grep h) ";
    expect(
      extractBashCompletionContext(
        [pipelineSubstitution],
        0,
        pipelineSubstitution.length,
      ),
    ).toMatchObject({
      tokens: ["echo", "$(echo hi | grep h)", ""],
      currentWord: "",
    });

    const arithmetic = "!echo $((1 + 2)) ";
    expect(
      extractBashCompletionContext([arithmetic], 0, arithmetic.length),
    ).toMatchObject({
      tokens: ["echo", "$((1 + 2))", ""],
      currentWord: "",
    });

    const parameterExpansion = "!echo ${foo:-bar baz} ";
    expect(
      extractBashCompletionContext(
        [parameterExpansion],
        0,
        parameterExpansion.length,
      ),
    ).toMatchObject({
      tokens: ["echo", "${foo:-bar baz}", ""],
      currentWord: "",
    });
  });

  it("recurses into command and process substitutions at the cursor", () => {
    const commandSubstitution = "!echo $(git che";
    expect(
      extractBashCompletionContext(
        [commandSubstitution],
        0,
        commandSubstitution.length,
      ),
    ).toMatchObject({
      tokens: ["git", "che"],
      currentWord: "che",
      commandName: "git",
      arguments: [],
      replacementStart: 12,
      replacementEnd: 15,
      substitution: "$(",
    });

    const backtick = "!echo `git che";
    expect(
      extractBashCompletionContext([backtick], 0, backtick.length),
    ).toMatchObject({
      tokens: ["git", "che"],
      currentWord: "che",
      replacementStart: 11,
      replacementEnd: 14,
      substitution: "`",
    });

    const processSubstitution = "!diff <(git st";
    expect(
      extractBashCompletionContext(
        [processSubstitution],
        0,
        processSubstitution.length,
      ),
    ).toMatchObject({
      tokens: ["git", "st"],
      currentWord: "st",
      replacementStart: 12,
      replacementEnd: 14,
      substitution: "<(",
    });

    const nested = "!echo $(git $(echo st";
    expect(
      extractBashCompletionContext([nested], 0, nested.length),
    ).toMatchObject({
      tokens: ["echo", "st"],
      currentWord: "st",
      replacementStart: nested.lastIndexOf("st"),
      replacementEnd: nested.length,
      substitution: "$(",
    });
  });

  it("tolerates incomplete quotes and trailing escapes", () => {
    expect(extractBashCompletionContext(["!echo foo\\"], 0, 10)).toMatchObject({
      tokens: ["echo", "foo"],
      currentWord: "foo",
      replacementStart: 6,
      replacementEnd: 10,
      quote: null,
    });

    expect(
      extractBashCompletionContext(["!echo 'unterminated"], 0, 19),
    ).toMatchObject({
      tokens: ["echo", "unterminated"],
      quote: "'",
    });
  });

  it("degrades malformed shell input to no completion", () => {
    const closeParen = "!echo )";
    expect(
      extractBashCompletionContext([closeParen], 0, closeParen.length),
    ).toBeNull();
    const closeBrace = "!echo }";
    expect(
      extractBashCompletionContext([closeBrace], 0, closeBrace.length),
    ).toBeNull();
    const extraParen = "!echo $(git status))";
    expect(
      extractBashCompletionContext([extraParen], 0, extraParen.length),
    ).toBeNull();
    const trailingClose = "!echo $(git status) )";
    expect(
      extractBashCompletionContext([trailingClose], 0, trailingClose.length),
    ).toBeNull();
    expect(extractBashCompletionContext(["!git"], 0, 1.5)).toBeNull();
  });

  it("handles complex quoting and escaping inside substitutions and expansions", () => {
    const cases: Array<[string, string[]]> = [
      ["!echo $(echo 'a)b') ", ["echo", "$(echo 'a)b')", ""]],
      ['!echo $(echo "a\\\\)b") ', ["echo", '$(echo "a\\\\)b")', ""]],
      ["!echo $(echo \\)) ", ["echo", "$(echo \\))", ""]],
      ["!echo $(echo `hi`) ", ["echo", "$(echo `hi`)", ""]],
      ["!echo ${foo:-'a}b'} ", ["echo", "${foo:-'a}b'}", ""]],
      ['!echo ${foo:-"a\\}b"} ', ["echo", '${foo:-"a\\}b"}', ""]],
      ["!echo ${foo:-\\}} ", ["echo", "${foo:-\\}}", ""]],
      ["!echo ${foo:-${bar}} ", ["echo", "${foo:-${bar}}", ""]],
      ["!echo `echo \\`hi\\`` ", ["echo", "`echo \\`hi\\``", ""]],
    ];

    for (const [line, tokens] of cases) {
      expect(
        extractBashCompletionContext([line], 0, line.length),
      ).toMatchObject({ tokens });
    }
  });

  it("decodes ANSI-C escapes and tolerates unclosed ANSI-C quotes", () => {
    const ansi = "!echo $'a\\nb\\tc\\rd\\0e\\\\fx'";
    expect(extractBashCompletionContext([ansi], 0, ansi.length)).toMatchObject({
      tokens: ["echo", "a\nb\tc\rd\0e\\fx"],
      quote: null,
    });

    const unclosedAnsi = "!echo $'abc";
    expect(
      extractBashCompletionContext([unclosedAnsi], 0, unclosedAnsi.length),
    ).toMatchObject({
      tokens: ["echo", "abc"],
      quote: "'",
    });
  });

  it("handles substitutions inside double quotes", () => {
    const cases: Array<[string, string[]]> = [
      ['!echo "$((1 + 2))" ', ["echo", "$((1 + 2))", ""]],
      ['!echo "$((1 + 2', ["echo", "$((1 + 2"]],
      ['!echo "${foo:-bar baz}" ', ["echo", "${foo:-bar baz}", ""]],
      ['!echo "${foo', ["echo", "${foo"]],
      ['!echo "`git status`" ', ["echo", "`git status`", ""]],
    ];
    for (const [line, tokens] of cases) {
      expect(
        extractBashCompletionContext([line], 0, line.length),
      ).toMatchObject({ tokens });
    }

    const unclosedCommand = '!echo "$(git che';
    expect(
      extractBashCompletionContext(
        [unclosedCommand],
        0,
        unclosedCommand.length,
      ),
    ).toMatchObject({
      tokens: ["git", "che"],
      substitution: "$(",
    });

    const unclosedBacktick = '!echo "`git che';
    expect(
      extractBashCompletionContext(
        [unclosedBacktick],
        0,
        unclosedBacktick.length,
      ),
    ).toMatchObject({
      tokens: ["git", "che"],
      substitution: "`",
    });

    const trailingSlash = '!echo "abc\\';
    expect(
      extractBashCompletionContext([trailingSlash], 0, trailingSlash.length),
    ).toMatchObject({
      tokens: ["echo", "abc"],
      quote: '"',
    });

    const localeQuote = '!echo $"foo bar"';
    expect(
      extractBashCompletionContext([localeQuote], 0, localeQuote.length),
    ).toMatchObject({
      tokens: ["echo", "foo bar"],
      quote: null,
    });
  });

  it("handles unclosed arithmetic, parameter, and backtick substitutions", () => {
    const unclosedArithmetic = "!echo $((1 + 2";
    expect(
      extractBashCompletionContext(
        [unclosedArithmetic],
        0,
        unclosedArithmetic.length,
      ),
    ).toMatchObject({
      tokens: ["echo", "$((1 + 2"],
    });

    const unclosedParameter = "!echo ${foo";
    expect(
      extractBashCompletionContext(
        [unclosedParameter],
        0,
        unclosedParameter.length,
      ),
    ).toMatchObject({
      tokens: ["echo", "${foo"],
    });

    const closedBacktick = "!echo `git status` ";
    expect(
      extractBashCompletionContext([closedBacktick], 0, closedBacktick.length),
    ).toMatchObject({
      tokens: ["echo", "`git status`", ""],
    });

    const unclosedBacktickInSubstitution = "!echo $(echo `hi";
    expect(
      extractBashCompletionContext(
        [unclosedBacktickInSubstitution],
        0,
        unclosedBacktickInSubstitution.length,
      ),
    ).toMatchObject({
      tokens: ["hi"],
      substitution: "`",
    });

    const unclosedProcessSubstitution = "!echo >(cat";
    expect(
      extractBashCompletionContext(
        [unclosedProcessSubstitution],
        0,
        unclosedProcessSubstitution.length,
      ),
    ).toMatchObject({
      tokens: ["cat"],
      substitution: ">(",
    });

    const closedProcessSubstitution = "!echo >(cat) ";
    expect(
      extractBashCompletionContext(
        [closedProcessSubstitution],
        0,
        closedProcessSubstitution.length,
      ),
    ).toMatchObject({
      tokens: ["echo", ">(cat)", ""],
    });

    const closedInputProcess = "!diff <(git status) ";
    expect(
      extractBashCompletionContext(
        [closedInputProcess],
        0,
        closedInputProcess.length,
      ),
    ).toMatchObject({
      tokens: ["diff", "<(git status)", ""],
    });
  });

  it("handles grouping, braces, and redirection edge cases", () => {
    const closedSubshell = "!(git status) && git st";
    expect(
      extractBashCompletionContext([closedSubshell], 0, closedSubshell.length),
    ).toMatchObject({
      tokens: ["git", "st"],
      commandName: "git",
    });

    const braceGroup = "!{ git st";
    expect(
      extractBashCompletionContext([braceGroup], 0, braceGroup.length),
    ).toMatchObject({
      tokens: ["git", "st"],
    });

    const completedBraceGroup = "!{ echo hi; } git st";
    expect(
      extractBashCompletionContext(
        [completedBraceGroup],
        0,
        completedBraceGroup.length,
      ),
    ).toMatchObject({
      tokens: ["git", "st"],
    });

    const braceExpansion = "!echo {a,b}";
    expect(
      extractBashCompletionContext([braceExpansion], 0, braceExpansion.length),
    ).toMatchObject({
      tokens: ["echo", "{a,b}"],
    });

    const quotedFdLikeWord = '!echo "2">out';
    expect(
      extractBashCompletionContext(
        [quotedFdLikeWord],
        0,
        quotedFdLikeWord.length,
      ),
    ).toMatchObject({
      tokens: ["echo", "2"],
      currentWord: "out",
      isRedirectionTarget: true,
    });

    const fdDupNoSpace = "!echo hi 2>&1";
    expect(
      extractBashCompletionContext([fdDupNoSpace], 0, fdDupNoSpace.length),
    ).toMatchObject({
      tokens: ["echo", "hi", ""],
      currentWord: "",
      isRedirectionTarget: false,
    });

    const fdCloseNoSpace = "!echo hi 2>&-";
    expect(
      extractBashCompletionContext([fdCloseNoSpace], 0, fdCloseNoSpace.length),
    ).toMatchObject({
      tokens: ["echo", "hi", ""],
      isRedirectionTarget: false,
    });

    const redirectOnly = "!> out";
    expect(
      extractBashCompletionContext([redirectOnly], 0, redirectOnly.length),
    ).toMatchObject({
      tokens: [],
      commandName: "",
      arguments: [],
      currentWord: "out",
      isRedirectionTarget: true,
    });

    const redirectComment = "!echo hi > # comment";
    expect(
      extractBashCompletionContext(
        [redirectComment],
        0,
        redirectComment.length,
      ),
    ).toMatchObject({
      isComment: true,
      isRedirectionTarget: false,
    });
  });

  it("handles tabs, ordinary dollar words, and newline continuations", () => {
    const tabbed = "!echo\tfoo";
    expect(
      extractBashCompletionContext([tabbed], 0, tabbed.length),
    ).toMatchObject({
      tokens: ["echo", "foo"],
    });

    const variable = "!echo $HOME";
    expect(
      extractBashCompletionContext([variable], 0, variable.length),
    ).toMatchObject({
      tokens: ["echo", "$HOME"],
    });

    const continued = "echo one\\\ntwo";
    expect(lexBashCompletionCommandLine(continued)).toMatchObject({
      tokens: ["echo", "onetwo"],
    });

    expect(lexBashCompletionCommandLine("git status\ngit st")).toMatchObject({
      tokens: ["git", "st"],
      commandName: "git",
      currentWord: "st",
    });
  });
});

describe("lexBashCompletionCommandLine", () => {
  it("lexes command text without editor prefix offsets", () => {
    expect(lexBashCompletionCommandLine("git checkout ")).toEqual({
      commandLine: "git checkout ",
      tokens: ["git", "checkout", ""],
      currentWord: "",
      commandName: "git",
      arguments: ["checkout"],
      replacementStart: 13,
      replacementEnd: 13,
      quote: null,
      isRedirectionTarget: false,
      isComment: false,
      substitution: null,
    });
  });

  it("lexes an empty command line as an empty current word", () => {
    expect(lexBashCompletionCommandLine("")).toMatchObject({
      commandLine: "",
      tokens: [""],
      currentWord: "",
      commandName: "",
      arguments: [],
      replacementStart: 0,
      replacementEnd: 0,
    });
  });

  it("returns null for malformed command text", () => {
    expect(lexBashCompletionCommandLine("echo )")).toBeNull();
    expect(lexBashCompletionCommandLine("echo }")).toBeNull();
  });

  it("tokenizes command text with a simple wrapper", () => {
    expect(tokenizeBashCommandLine("git status")).toEqual(["git", "status"]);
    expect(tokenizeBashCommandLine("echo )")).toBeNull();
  });
});
