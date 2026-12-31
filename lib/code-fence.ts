// A later backtick makes the opener a code span. (?!`) keeps the whole run so
// the lookahead doesn't rescan the rest of the line for each backtick.
const FENCE = /^ {0,3}(`{3,}(?!`)(?!.*`)|~{3,})/;
const QUOTE = /^ {0,3}>[ \t]?/;
const LIST = /^ {0,3}(?:[-+*]|\d{1,9}[.)]) {1,4}(?! )/;

export function splitBlockquote(line: string) {
  let body = line;
  let depth = 0;
  for (let match; (match = QUOTE.exec(body)); depth++) body = body.slice(match[0].length);
  return { quote: line.slice(0, line.length - body.length), depth, body };
}

type Container = "quote" | number;

function stripContainer(line: string, indent: Container): string | null {
  if (indent === "quote") {
    const quote = QUOTE.exec(line);
    return quote ? line.slice(quote[0].length) : null;
  }
  // Blank lines stay in the item. A tab may extend past its content column.
  let column = 0;
  let i = 0;
  while (column < indent) {
    if (line[i] === " ") column++;
    else if (line[i] === "\t") column += 4 - column % 4;
    else return i === line.length || line[i] === "\r" ? "" : null;
    i++;
  }
  return " ".repeat(column - indent) + line.slice(i);
}

/** Read successive lines, tracking quotes and list content indents in nesting order. */
export function createFenceScanner() {
  const containers: Container[] = [];
  const quoteIndexes: number[] = [];
  let fence = "";
  return (line: string): "outside" | "open" | "code" | "close" => {
    let body = line;
    let i = 0;
    let depth = 0;
    while (i < containers.length) {
      // A blank remainder keeps every list level up to the next required quote.
      if ((i === 0 || containers[i - 1] === "quote") && /^[ \t]*\r?$/.test(body)) {
        i = quoteIndexes[depth] ?? containers.length;
        break;
      }
      const rest = stripContainer(body, containers[i]);
      if (rest === null) break;
      if (containers[i] === "quote") depth++;
      body = rest;
      i++;
    }
    if (i < containers.length) {
      // Leaving any enclosing item or quote ends even an unclosed fence.
      containers.length = i;
      quoteIndexes.length = depth;
      fence = "";
    }

    if (fence) {
      // Further markers (e.g. another `>`) are literal code, not containers.
      const close = FENCE.exec(body);
      if (!close || close[1][0] !== fence[0] || close[1].length < fence.length
        || !/^[ \t]*\r?$/.test(body.slice(close[0].length))) return "code";
      fence = "";
      return "close";
    }

    // One step at a time: `- > ~~~` and long runs of spaced markers stay linear.
    for (;;) {
      const quote = QUOTE.exec(body);
      const marker = quote ?? LIST.exec(body);
      if (!marker) break;
      if (quote) quoteIndexes.push(containers.length);
      containers.push(quote ? "quote" : marker[0].length);
      body = body.slice(marker[0].length);
    }
    fence = FENCE.exec(body)?.[1] ?? "";
    return fence ? "open" : "outside";
  };
}
