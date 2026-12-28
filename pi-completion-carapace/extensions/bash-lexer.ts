export type BashQuoteState = "'" | '"' | null;
export type BashSubstitution = "$(" | "`" | "<(" | ">(" | null;

export interface BashCompletionContext {
  commandLine: string;
  tokens: string[];
  currentWord: string;
  commandName: string;
  arguments: string[];
  replacementStart: number;
  replacementEnd: number;
  quote: BashQuoteState;
  isRedirectionTarget: boolean;
  isComment: boolean;
  substitution: BashSubstitution;
}

interface ScanResult {
  tokens: string[];
  currentWord: string;
  replacementStart: number;
  replacementEnd: number;
  quote: BashQuoteState;
  isRedirectionTarget: boolean;
  isComment: boolean;
  substitution: BashSubstitution;
}

interface RedirectionOperator {
  operator: string;
  length: number;
}

interface SeparatorOperator {
  value: string;
  length: number;
}

function findMatchingParen(text: string, openIndex: number): number {
  let depth = 1;
  let quote: "'" | '"' | null = null;
  let index = openIndex + 1;

  while (index < text.length) {
    const character = text.charAt(index);
    if (quote === "'") {
      if (character === "'") {
        quote = null;
      }
      index += 1;
      continue;
    }
    if (quote === '"') {
      if (character === "\\") {
        index += 2;
        continue;
      }
      if (character === '"') {
        quote = null;
      }
      index += 1;
      continue;
    }
    if (character === "\\") {
      index += 2;
      continue;
    }
    if (character === "'" || character === '"') {
      quote = character;
      index += 1;
      continue;
    }
    if (character === "`") {
      const close = findMatchingBacktick(text, index);
      if (close === -1) {
        return -1;
      }
      index = close + 1;
      continue;
    }
    if (character === "(") {
      depth += 1;
      index += 1;
      continue;
    }
    if (character === ")") {
      depth -= 1;
      if (depth === 0) {
        return index;
      }
      index += 1;
      continue;
    }
    index += 1;
  }

  return -1;
}

function findMatchingBacktick(text: string, openIndex: number): number {
  let index = openIndex + 1;
  while (index < text.length) {
    const character = text.charAt(index);
    if (character === "\\") {
      index += 2;
      continue;
    }
    if (character === "`") {
      return index;
    }
    index += 1;
  }
  return -1;
}

function findMatchingBrace(text: string, openIndex: number): number {
  let depth = 1;
  let quote: "'" | '"' | null = null;
  let index = openIndex + 1;

  while (index < text.length) {
    const character = text.charAt(index);
    if (quote === "'") {
      if (character === "'") {
        quote = null;
      }
      index += 1;
      continue;
    }
    if (quote === '"') {
      if (character === "\\") {
        index += 2;
        continue;
      }
      if (character === '"') {
        quote = null;
      }
      index += 1;
      continue;
    }
    if (character === "\\") {
      index += 2;
      continue;
    }
    if (character === "'" || character === '"') {
      quote = character;
      index += 1;
      continue;
    }
    if (character === "{") {
      depth += 1;
      index += 1;
      continue;
    }
    if (character === "}") {
      depth -= 1;
      if (depth === 0) {
        return index;
      }
      index += 1;
      continue;
    }
    index += 1;
  }

  return -1;
}

function matchRedirection(
  text: string,
  index: number,
): RedirectionOperator | null {
  const operators = [
    "<<<",
    "<<-",
    "&>>",
    ">>",
    "<<",
    ">|",
    "<>",
    ">&",
    "<&",
    "&>",
    ">",
    "<",
  ];
  const rest = text.slice(index);
  for (const operator of operators) {
    if (rest.startsWith(operator)) {
      return { operator, length: operator.length };
    }
  }
  return null;
}

function matchSeparatorOperator(
  text: string,
  index: number,
): SeparatorOperator | null {
  const operators = [
    ";;&",
    "|&",
    "||",
    "&&",
    ";;",
    ";&",
    "|",
    ";",
    "&",
    "(",
    ")",
  ];
  const rest = text.slice(index);
  for (const value of operators) {
    if (rest.startsWith(value)) {
      return { value, length: value.length };
    }
  }
  return null;
}

function scanAnsiCQuote(
  text: string,
  startIndex: number,
): { value: string; nextIndex: number; closed: boolean } {
  let value = "";
  let index = startIndex + 2;
  while (index < text.length) {
    const character = text.charAt(index);
    if (character === "'") {
      return { value, nextIndex: index + 1, closed: true };
    }
    if (character === "\\" && index + 1 < text.length) {
      const escaped = text.charAt(index + 1);
      const decoded =
        escaped === "n"
          ? "\n"
          : escaped === "r"
            ? "\r"
            : escaped === "t"
              ? "\t"
              : escaped === "0"
                ? "\0"
                : escaped;
      value += decoded;
      index += 2;
      continue;
    }
    value += character;
    index += 1;
  }
  return { value, nextIndex: text.length, closed: false };
}

function scanBashText(
  text: string,
  baseOffset: number,
  activeSubstitution: BashSubstitution,
): ScanResult | null {
  let tokens: string[] = [];
  let current = "";
  let wordStarted = false;
  let wordStart = baseOffset + text.length;
  let quote: BashQuoteState = null;
  let isComment = false;
  let expectingRedirectionTarget = false;
  let redirectionOperator = "";
  let parenDepth = 0;
  let braceDepth = 0;
  let index = 0;

  const startWord = (startIndex: number) => {
    if (!wordStarted) {
      wordStarted = true;
      wordStart = baseOffset + startIndex;
    }
  };

  const endWord = () => {
    if (!wordStarted) {
      return;
    }
    if (expectingRedirectionTarget) {
      expectingRedirectionTarget = false;
      redirectionOperator = "";
    } else {
      tokens.push(current);
    }
    current = "";
    wordStarted = false;
  };

  const resetSegment = () => {
    tokens = [];
    current = "";
    wordStarted = false;
    expectingRedirectionTarget = false;
    redirectionOperator = "";
  };

  while (index < text.length) {
    const character = text.charAt(index);

    if (quote === '"') {
      if (character === '"') {
        quote = null;
        index += 1;
        continue;
      }
      if (character === "\\") {
        if (index + 1 >= text.length) {
          index = text.length;
          continue;
        }
        const next = text.charAt(index + 1);
        if (next === "$" || next === "`" || next === '"' || next === "\\") {
          current += next;
        } else {
          current += `\\${next}`;
        }
        index += 2;
        continue;
      }
      if (character === "$" && text.charAt(index + 1) === "(") {
        if (text.charAt(index + 2) === "(") {
          const close = findMatchingParen(text, index + 1);
          if (close === -1) {
            current += text.slice(index);
            index = text.length;
            continue;
          }
          current += text.slice(index, close + 1);
          index = close + 1;
          continue;
        }
        const close = findMatchingParen(text, index + 1);
        if (close === -1) {
          return scanBashText(
            text.slice(index + 2),
            baseOffset + index + 2,
            "$(",
          );
        }
        current += text.slice(index, close + 1);
        index = close + 1;
        continue;
      }
      if (character === "$" && text.charAt(index + 1) === "{") {
        const close = findMatchingBrace(text, index + 1);
        if (close === -1) {
          current += text.slice(index);
          index = text.length;
          continue;
        }
        current += text.slice(index, close + 1);
        index = close + 1;
        continue;
      }
      if (character === "`") {
        const close = findMatchingBacktick(text, index);
        if (close === -1) {
          return scanBashText(
            text.slice(index + 1),
            baseOffset + index + 1,
            "`",
          );
        }
        current += text.slice(index, close + 1);
        index = close + 1;
        continue;
      }
      current += character;
      index += 1;
      continue;
    }

    if (character === " " || character === "\t" || character === "\r") {
      endWord();
      index += 1;
      continue;
    }

    if (character === "\n") {
      endWord();
      resetSegment();
      index += 1;
      continue;
    }

    if (character === "#" && !wordStarted) {
      isComment = true;
      index = text.length;
      break;
    }

    if (character === "\\") {
      startWord(index);
      if (index + 1 < text.length) {
        const next = text.charAt(index + 1);
        if (next !== "\n") {
          current += next;
        }
        index += 2;
      } else {
        index += 1;
      }
      continue;
    }

    if (character === "'") {
      startWord(index);
      const close = text.indexOf("'", index + 1);
      if (close === -1) {
        current += text.slice(index + 1);
        quote = "'";
        index = text.length;
      } else {
        current += text.slice(index + 1, close);
        index = close + 1;
      }
      continue;
    }

    if (character === '"') {
      startWord(index);
      quote = '"';
      index += 1;
      continue;
    }

    if (character === "$") {
      const next = text.charAt(index + 1);
      if (next === "'") {
        startWord(index);
        const scanned = scanAnsiCQuote(text, index);
        current += scanned.value;
        index = scanned.nextIndex;
        if (!scanned.closed) {
          quote = "'";
        }
        continue;
      }
      if (next === '"') {
        startWord(index);
        quote = '"';
        index += 2;
        continue;
      }
      if (next === "(") {
        startWord(index);
        if (text.charAt(index + 2) === "(") {
          const close = findMatchingParen(text, index + 1);
          if (close === -1) {
            current += text.slice(index);
            index = text.length;
            continue;
          }
          current += text.slice(index, close + 1);
          index = close + 1;
          continue;
        }
        const close = findMatchingParen(text, index + 1);
        if (close === -1) {
          return scanBashText(
            text.slice(index + 2),
            baseOffset + index + 2,
            "$(",
          );
        }
        current += text.slice(index, close + 1);
        index = close + 1;
        continue;
      }
      if (next === "{") {
        startWord(index);
        const close = findMatchingBrace(text, index + 1);
        if (close === -1) {
          current += text.slice(index);
          index = text.length;
          continue;
        }
        current += text.slice(index, close + 1);
        index = close + 1;
        continue;
      }
    }

    if (character === "`") {
      startWord(index);
      const close = findMatchingBacktick(text, index);
      if (close === -1) {
        return scanBashText(text.slice(index + 1), baseOffset + index + 1, "`");
      }
      current += text.slice(index, close + 1);
      index = close + 1;
      continue;
    }

    if (
      (character === "<" || character === ">") &&
      text.charAt(index + 1) === "("
    ) {
      startWord(index);
      const close = findMatchingParen(text, index + 1);
      const opener = character === "<" ? "<(" : ">(";
      if (close === -1) {
        return scanBashText(
          text.slice(index + 2),
          baseOffset + index + 2,
          opener,
        );
      }
      current += text.slice(index, close + 1);
      index = close + 1;
      continue;
    }

    const redirection = matchRedirection(text, index);
    if (redirection) {
      const rawWord = wordStarted
        ? text.slice(wordStart - baseOffset, index)
        : "";
      if (
        !expectingRedirectionTarget &&
        wordStarted &&
        /^\d+$/.test(current) &&
        rawWord === current
      ) {
        current = "";
        wordStarted = false;
      } else {
        endWord();
      }
      expectingRedirectionTarget = true;
      redirectionOperator = redirection.operator;
      index += redirection.length;
      continue;
    }

    if (character === "{" && !wordStarted) {
      const next = text.charAt(index + 1);
      if (next === "" || /[\s;]/.test(next)) {
        endWord();
        resetSegment();
        braceDepth += 1;
        index += 1;
        continue;
      }
    }

    if (character === "}" && !wordStarted) {
      if (braceDepth === 0) {
        return null;
      }
      endWord();
      resetSegment();
      braceDepth -= 1;
      index += 1;
      continue;
    }

    const separator = matchSeparatorOperator(text, index);
    if (separator) {
      if (separator.value === ")") {
        if (parenDepth === 0) {
          return null;
        }
        endWord();
        resetSegment();
        parenDepth -= 1;
        index += 1;
        continue;
      }
      endWord();
      resetSegment();
      if (separator.value === "(") {
        parenDepth += 1;
      }
      index += separator.length;
      continue;
    }

    startWord(index);
    current += character;
    index += 1;
  }

  let isRedirectionTarget = false;
  if (!isComment && expectingRedirectionTarget) {
    const isFdDup =
      (redirectionOperator === ">&" || redirectionOperator === "<&") &&
      wordStarted &&
      /^(?:\d+|-)$/.test(current);
    if (isFdDup) {
      current = "";
      wordStarted = false;
      expectingRedirectionTarget = false;
    } else {
      isRedirectionTarget = true;
    }
  }

  const replacementStart = wordStarted ? wordStart : baseOffset + text.length;
  const finalTokens = isRedirectionTarget ? tokens : [...tokens, current];

  return {
    tokens: finalTokens,
    currentWord: current,
    replacementStart,
    replacementEnd: baseOffset + text.length,
    quote,
    isRedirectionTarget,
    isComment,
    substitution: activeSubstitution,
  };
}

function buildContext(
  commandLine: string,
  scan: ScanResult,
): BashCompletionContext {
  const commandName = scan.tokens[0] ?? "";
  const argumentWords = scan.isRedirectionTarget
    ? scan.tokens.slice(1)
    : scan.tokens.slice(1, -1);

  return {
    commandLine,
    tokens: scan.tokens,
    currentWord: scan.currentWord,
    commandName,
    arguments: argumentWords,
    replacementStart: scan.replacementStart,
    replacementEnd: scan.replacementEnd,
    quote: scan.quote,
    isRedirectionTarget: scan.isRedirectionTarget,
    isComment: scan.isComment,
    substitution: scan.substitution,
  };
}

export function lexBashCompletionCommandLine(
  commandLine: string,
): BashCompletionContext | null {
  const scan = scanBashText(commandLine, 0, null);
  return scan ? buildContext(commandLine, scan) : null;
}

export function extractBashCompletionContext(
  lines: string[],
  cursorLine: number,
  cursorCol: number,
): BashCompletionContext | null {
  if (
    !Number.isInteger(cursorLine) ||
    !Number.isInteger(cursorCol) ||
    cursorLine !== 0 ||
    lines.length !== 1 ||
    cursorCol < 0
  ) {
    return null;
  }

  const line = lines[0] ?? "";
  if (cursorCol > line.length) {
    return null;
  }

  const beforeCursor = line.slice(0, cursorCol);
  const firstNonWhitespace = beforeCursor.search(/\S/);
  if (
    firstNonWhitespace < 0 ||
    beforeCursor.charAt(firstNonWhitespace) !== "!"
  ) {
    return null;
  }

  const bangCount = beforeCursor.charAt(firstNonWhitespace + 1) === "!" ? 2 : 1;
  const commandStart = firstNonWhitespace + bangCount;
  const commandLine = beforeCursor.slice(commandStart);
  const scan = scanBashText(commandLine, commandStart, null);
  return scan ? buildContext(commandLine, scan) : null;
}

export function tokenizeBashCommandLine(commandLine: string): string[] | null {
  return lexBashCompletionCommandLine(commandLine)?.tokens ?? null;
}
