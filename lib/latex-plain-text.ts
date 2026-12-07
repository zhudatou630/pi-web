// Converts LaTeX math expressions into readable Unicode plain text for chat forwarding.

// Private-use placeholders protect literal escaped characters until TeX grouping/script passes finish.
const LIT_LBRACE = "\uE001";
const LIT_RBRACE = "\uE002";
const LIT_UNDERSCORE = "\uE003";
const LIT_CARET = "\uE004";

const TEX_SYMBOLS: Record<string, string> = {
  // Operators & relations
  times: "×",
  cdot: "·",
  div: "÷",
  pm: "±",
  mp: "∓",
  ast: "*",
  star: "★",
  circ: "∘",
  bullet: "•",
  le: "≤",
  leq: "≤",
  leqslant: "≤",
  ge: "≥",
  geq: "≥",
  geqslant: "≥",
  ne: "≠",
  neq: "≠",
  approx: "≈",
  equiv: "≡",
  sim: "~",
  simeq: "≃",
  cong: "≅",
  propto: "∝",
  ll: "≪",
  gg: "≫",
  // Arrows
  to: "→",
  rightarrow: "→",
  longrightarrow: "→",
  leftarrow: "←",
  longleftarrow: "←",
  leftrightarrow: "↔",
  longleftrightarrow: "↔",
  Rightarrow: "⇒",
  Longrightarrow: "⇒",
  Leftarrow: "⇐",
  Longleftarrow: "⇐",
  Leftrightarrow: "⇔",
  Longleftrightarrow: "⇔",
  iff: "⇔",
  implies: "⇒",
  mapsto: "↦",
  uparrow: "↑",
  downarrow: "↓",
  // Calculus, logic & set theory
  infty: "∞",
  partial: "∂",
  nabla: "∇",
  sum: "∑",
  prod: "∏",
  int: "∫",
  iint: "∬",
  iiint: "∭",
  oint: "∮",
  in: "∈",
  notin: "∉",
  ni: "∋",
  subset: "⊂",
  subseteq: "⊆",
  supset: "⊃",
  supseteq: "⊇",
  cup: "∪",
  cap: "∩",
  emptyset: "∅",
  varnothing: "∅",
  forall: "∀",
  exists: "∃",
  nexists: "∄",
  neg: "¬",
  lnot: "¬",
  land: "∧",
  wedge: "∧",
  lor: "∨",
  vee: "∨",
  therefore: "∴",
  because: "∵",
  angle: "∠",
  perp: "⊥",
  parallel: "∥",
  // Punctuation & misc
  dots: "…",
  ldots: "…",
  cdots: "⋯",
  vdots: "⋮",
  ddots: "⋱",
  prime: "′",
  degree: "°",
  vert: "|",
  mid: "|",
  Vert: "‖",
  langle: "⟨",
  rangle: "⟩",
  lceil: "⌈",
  rceil: "⌉",
  lfloor: "⌊",
  rfloor: "⌋",
  backslash: "\\",
  // Lowercase Greek
  alpha: "α",
  beta: "β",
  gamma: "γ",
  delta: "δ",
  epsilon: "ε",
  varepsilon: "ε",
  zeta: "ζ",
  eta: "η",
  theta: "θ",
  vartheta: "θ",
  iota: "ι",
  kappa: "κ",
  lambda: "λ",
  mu: "μ",
  nu: "ν",
  xi: "ξ",
  pi: "π",
  varpi: "π",
  rho: "ρ",
  varrho: "ρ",
  sigma: "σ",
  varsigma: "ς",
  tau: "τ",
  upsilon: "υ",
  phi: "φ",
  varphi: "φ",
  chi: "χ",
  psi: "ψ",
  omega: "ω",
  // Uppercase Greek
  Gamma: "Γ",
  Delta: "Δ",
  Theta: "Θ",
  Lambda: "Λ",
  Xi: "Ξ",
  Pi: "Π",
  Sigma: "Σ",
  Upsilon: "Υ",
  Phi: "Φ",
  Psi: "Ψ",
  Omega: "Ω",
};

const TEX_FUNCTIONS = new Set([
  "ln", "log", "exp", "sin", "cos", "tan", "cot", "sec", "csc",
  "arcsin", "arccos", "arctan", "sinh", "cosh", "tanh",
  "min", "max", "arg", "argmin", "argmax", "lim", "limsup", "liminf",
  "sup", "inf", "det", "dim", "gcd", "ker", "Pr", "Var", "Cov", "Corr", "mod", "bmod", "pmod",
]);

const TEX_SIZING_MODIFIERS = new Set([
  "left", "right", "middle",
  "big", "Big", "bigg", "Bigg",
  "bigl", "bigr", "Bigl", "Bigr",
  "biggl", "biggr", "Biggl", "Biggr",
]);

const TEX_TEXT_WRAPPERS = new Set([
  "text", "textrm", "textbf", "textit", "textsf", "texttt", "textup", "textnormal", "mbox", "hbox",
]);

const TEX_STYLE_WRAPPERS = new Set([
  "mathrm", "mathbf", "mathit", "mathsf", "mathtt", "mathcal", "mathbb", "mathfrak", "mathscr",
  "boldsymbol", "bm", "operatorname", "boxed", "cancel", "underline", "mathnormal", "displaystyle",
]);

const TEX_COMMA_COLUMN_ENVS = new Set([
  "cases", "dcases", "rcases", "matrix", "pmatrix", "bmatrix", "Bmatrix", "vmatrix", "Vmatrix", "smallmatrix",
]);

const TEX_ACCENTS: Record<string, string> = {
  bar: "\u0304",
  overline: "\u0304",
  hat: "\u0302",
  widehat: "\u0302",
  tilde: "\u0303",
  widetilde: "\u0303",
  vec: "\u20D7",
  dot: "\u0307",
  ddot: "\u0308",
};

const SUPERSCRIPT_MAP: Record<string, string> = {
  "0": "⁰", "1": "¹", "2": "²", "3": "³", "4": "⁴", "5": "⁵", "6": "⁶", "7": "⁷", "8": "⁸", "9": "⁹",
  "+": "⁺", "-": "⁻", "=": "⁼", "(": "⁽", ")": "⁾",
  a: "ᵃ", b: "ᵇ", c: "ᶜ", d: "ᵈ", e: "ᵉ", f: "ᶠ", g: "ᵍ", h: "ʰ", i: "ⁱ", j: "ʲ", k: "ᵏ",
  l: "ˡ", m: "ᵐ", n: "ⁿ", o: "ᵒ", p: "ᵖ", r: "ʳ", s: "ˢ", t: "ᵗ", u: "ᵘ", v: "ᵛ", w: "ʷ",
  x: "ˣ", y: "ʸ", z: "ᶻ", T: "ᵀ",
};

const SUBSCRIPT_MAP: Record<string, string> = {
  "0": "₀", "1": "₁", "2": "₂", "3": "₃", "4": "₄", "5": "₅", "6": "₆", "7": "₇", "8": "₈", "9": "₉",
  "+": "₊", "-": "₋", "=": "₌", "(": "₍", ")": "₎",
  a: "ₐ", e: "ₑ", h: "ₕ", i: "ᵢ", j: "ⱼ", k: "ₖ", l: "ₗ", m: "ₘ", n: "ₙ", o: "ₒ",
  p: "ₚ", r: "ᵣ", s: "ₛ", t: "ₜ", u: "ᵤ", v: "ᵥ", x: "ₓ",
};

function readBalancedGroup(src: string, start: number, openChar = "{", closeChar = "}"): { content: string; end: number } | null {
  let i = start;
  while (i < src.length && (src[i] === " " || src[i] === "\t")) i++;
  if (src[i] !== openChar) return null;
  let depth = 1;
  let j = i + 1;
  while (j < src.length && depth > 0) {
    if (src[j] === "\\" && j + 1 < src.length) {
      j += 2;
      continue;
    }
    if (src[j] === openChar) depth++;
    else if (src[j] === closeChar) depth--;
    j++;
  }
  if (depth !== 0) return null;
  return { content: src.slice(i + 1, j - 1), end: j };
}

function readTexArgument(src: string, start: number): { content: string; end: number } | null {
  let i = start;
  while (i < src.length && (src[i] === " " || src[i] === "\t")) i++;
  if (i >= src.length) return null;
  if (src[i] === "{") return readBalancedGroup(src, i);
  if (src[i] === "\\") {
    const cmd = /^\\[A-Za-z]+|^\\./.exec(src.slice(i));
    if (cmd) return { content: cmd[0], end: i + cmd[0].length };
  }
  return { content: src[i], end: i + 1 };
}

function isWrappedInParens(expr: string): boolean {
  if (!expr.startsWith("(") || !expr.endsWith(")")) return false;
  let depth = 0;
  for (let i = 0; i < expr.length; i++) {
    if (expr[i] === "(") depth++;
    else if (expr[i] === ")") depth--;
    if (depth === 0 && i < expr.length - 1) return false;
  }
  return depth === 0;
}

function needsFractionParens(expr: string): boolean {
  if (!expr || isWrappedInParens(expr)) return false;
  let depth = 0;
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i];
    if (ch === "(" || ch === "[") depth++;
    else if (ch === ")" || ch === "]") depth = Math.max(0, depth - 1);
    else if (depth === 0) {
      if (ch === " " || ch === "+" || ch === "=" || ch === "<" || ch === ">" || ch === "≤" || ch === "≥" || ch === "/" || ch === "×" || ch === "÷" || ch === "±") {
        return true;
      }
      if (ch === "-" && i > 0) return true;
    }
  }
  return false;
}

function unescapeLiteralText(raw: string): string {
  return raw
    .replace(/\\([{}_^%$&#|])/g, (_m, ch: string) => {
      if (ch === "{") return LIT_LBRACE;
      if (ch === "}") return LIT_RBRACE;
      if (ch === "_") return LIT_UNDERSCORE;
      if (ch === "^") return LIT_CARET;
      if (ch === "|") return "‖";
      return ch;
    })
    .replace(/~/g, " ")
    .replace(/_/g, LIT_UNDERSCORE)
    .replace(/\^/g, LIT_CARET);
}

function toUnicodeScript(value: string, table: Record<string, string>): string | null {
  const compact = value.replace(/\s+/g, "");
  if (!compact) return null;
  // Multi-letter plain English words (e.g. "max", "min", "net") read much better as _max than uneven Unicode subscript glyphs.
  if (/^[A-Za-z]{2,}$/.test(compact)) return null;
  let mapped = "";
  for (const ch of compact) {
    const sub = table[ch];
    if (!sub) return null;
    mapped += sub;
  }
  return mapped;
}

function formatScript(kind: "^" | "_", raw: string): string {
  const inner = convertTexFragment(raw).trim();
  if (!inner) return "";
  if (kind === "^") {
    if (inner === "∘" || inner === "°") return "°";
    if (inner === "′" || inner === "'") return "′";
    if (inner === "*") return "*";
    const uni = toUnicodeScript(inner, SUPERSCRIPT_MAP);
    if (uni) return uni;
  } else {
    const uni = toUnicodeScript(inner, SUBSCRIPT_MAP);
    if (uni) return uni;
  }
  const cleanAtom = /^[\p{L}\p{N}\uE003]+$/u.test(inner);
  const needsWrap = !cleanAtom && inner.length > 1 && !isWrappedInParens(inner);
  const prefix = kind === "^" ? LIT_CARET : LIT_UNDERSCORE;
  return needsWrap ? `${prefix}(${inner})` : `${prefix}${inner}`;
}

function shouldInsertSpaceAfterFunction(src: string, afterCmd: number): boolean {
  if (afterCmd >= src.length) return false;
  const ch = src[afterCmd];
  if (/[A-Za-z0-9]/.test(ch)) return true;
  if (ch !== "\\") return false;
  // Do not insert a space before sizing modifiers like `\left(` or delimiter escapes like `\{`.
  const nextCmd = /^\\([A-Za-z]+)/.exec(src.slice(afterCmd))?.[1];
  if (!nextCmd) return false;
  return !TEX_SIZING_MODIFIERS.has(nextCmd);
}

function convertTexFragment(src: string, envStack: string[] = []): string {
  let out = "";
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "\\") {
      const next = src[i + 1];
      if (next === undefined) {
        i++;
        continue;
      }
      if (next === "\\") {
        // Line break in display math (optionally followed by [spacing] or *)
        const br = /^\\\\\*?(?:\[[^\]]*\])?/.exec(src.slice(i));
        out += "\n";
        i += br ? br[0].length : 2;
        continue;
      }
      if (next === "{") {
        out += LIT_LBRACE;
        i += 2;
        continue;
      }
      if (next === "}") {
        out += LIT_RBRACE;
        i += 2;
        continue;
      }
      if (next === "_") {
        out += LIT_UNDERSCORE;
        i += 2;
        continue;
      }
      if (next === "^") {
        out += LIT_CARET;
        i += 2;
        continue;
      }
      if (next === "|") {
        out += "‖";
        i += 2;
        continue;
      }
      if (next === "%" || next === "$" || next === "&" || next === "#") {
        out += next;
        i += 2;
        continue;
      }
      if (next === "," || next === ";" || next === ":" || next === " ") {
        out += " ";
        i += 2;
        continue;
      }
      if (next === "!") {
        i += 2;
        continue;
      }

      const cmdMatch = /^\\([A-Za-z]+)/.exec(src.slice(i));
      if (!cmdMatch) {
        out += next;
        i += 2;
        continue;
      }
      const cmd = cmdMatch[1];
      const afterCmd = i + cmdMatch[0].length;

      // Track environment nesting so `&` in cases/matrix separates columns with commas instead of collapsing into whitespace.
      if (cmd === "begin" || cmd === "end") {
        const env = readBalancedGroup(src, afterCmd);
        const envName = env?.content.trim() ?? "";
        let endIdx = env ? env.end : afterCmd;
        if (cmd === "begin") {
          if (envName) envStack.push(envName);
          if (envName === "array") {
            const spec = readBalancedGroup(src, endIdx);
            if (spec) endIdx = spec.end;
          }
        } else if (envName && envStack.at(-1) === envName) {
          envStack.pop();
        }
        i = endIdx;
        continue;
      }

      // Drop pure sizing/layout modifiers (and virtual delimiter "." after \left/\right).
      if (TEX_SIZING_MODIFIERS.has(cmd)) {
        let endIdx = afterCmd;
        while (endIdx < src.length && (src[endIdx] === " " || src[endIdx] === "\t")) endIdx++;
        if (src[endIdx] === ".") endIdx++;
        i = endIdx;
        continue;
      }
      if (cmd === "limits" || cmd === "nolimits" || cmd === "textstyle" || cmd === "scriptstyle" || cmd === "scriptscriptstyle") {
        i = afterCmd;
        continue;
      }
      if (cmd === "quad" || cmd === "qquad" || cmd === "enspace" || cmd === "thinspace" || cmd === "thickspace") {
        out += " ";
        i = afterCmd;
        continue;
      }

      // Fractions: \frac{a}{b} -> a/b or (a)/(b)
      if (cmd === "frac" || cmd === "dfrac" || cmd === "tfrac" || cmd === "cfrac") {
        const numArg = readTexArgument(src, afterCmd);
        const denArg = numArg ? readTexArgument(src, numArg.end) : null;
        if (numArg && denArg) {
          const num = convertTexFragment(numArg.content, envStack).trim();
          const den = convertTexFragment(denArg.content, envStack).trim();
          const wrappedNum = needsFractionParens(num) ? `(${num})` : num;
          const wrappedDen = needsFractionParens(den) ? `(${den})` : den;
          out += `${wrappedNum}/${wrappedDen}`;
          i = denArg.end;
          continue;
        }
      }

      // Binomials: \binom{n}{k} -> C(n, k)
      if (cmd === "binom" || cmd === "dbinom" || cmd === "tbinom") {
        const topArg = readTexArgument(src, afterCmd);
        const botArg = topArg ? readTexArgument(src, topArg.end) : null;
        if (topArg && botArg) {
          const top = convertTexFragment(topArg.content, envStack).trim();
          const bot = convertTexFragment(botArg.content, envStack).trim();
          out += `C(${top}, ${bot})`;
          i = botArg.end;
          continue;
        }
      }

      // Stacked annotations: \underset{sub}{base} -> base_sub, \overset{sup}{base} -> base^sup
      if (cmd === "underset" || cmd === "overset" || cmd === "stackrel") {
        const markArg = readTexArgument(src, afterCmd);
        const baseArg = markArg ? readTexArgument(src, markArg.end) : null;
        if (markArg && baseArg) {
          const base = convertTexFragment(baseArg.content, envStack).trim();
          const script = formatScript(cmd === "underset" ? "_" : "^", markArg.content);
          out += `${base}${script}`;
          i = baseArg.end;
          continue;
        }
      }

      // Roots: \sqrt[n]{x}
      if (cmd === "sqrt") {
        let cursor = afterCmd;
        const opt = readBalancedGroup(src, cursor, "[", "]");
        if (opt) cursor = opt.end;
        const bodyArg = readTexArgument(src, cursor);
        if (bodyArg) {
          const body = convertTexFragment(bodyArg.content, envStack).trim();
          const degree = opt ? convertTexFragment(opt.content, envStack).trim() : "";
          const radical = degree === "3" ? "∛" : degree === "4" ? "∜" : degree ? `${degree}√` : "√";
          const simple = /^[A-Za-z0-9α-ωΑ-Ω₀-₉⁰-⁹.]+$/.test(body);
          out += simple || isWrappedInParens(body) ? `${radical}${body}` : `${radical}(${body})`;
          i = bodyArg.end;
          continue;
        }
      }

      // Text wrappers keep literal prose inside math.
      if (TEX_TEXT_WRAPPERS.has(cmd)) {
        const arg = readBalancedGroup(src, afterCmd);
        if (arg) {
          out += unescapeLiteralText(arg.content);
          i = arg.end;
          continue;
        }
      }

      // Style/font wrappers recursively convert inner TeX.
      if (TEX_STYLE_WRAPPERS.has(cmd)) {
        const arg = readBalancedGroup(src, afterCmd);
        if (arg) {
          out += convertTexFragment(arg.content, envStack);
          i = arg.end;
          continue;
        }
      }

      // Color commands: \textcolor{red}{x} -> x, \color{red} -> ""
      if (cmd === "textcolor") {
        const colorArg = readBalancedGroup(src, afterCmd);
        const contentArg = colorArg ? readBalancedGroup(src, colorArg.end) : null;
        if (contentArg) {
          out += convertTexFragment(contentArg.content, envStack);
          i = contentArg.end;
          continue;
        }
      }
      if (cmd === "color") {
        const colorArg = readBalancedGroup(src, afterCmd);
        if (colorArg) {
          i = colorArg.end;
          continue;
        }
      }

      // Accents: \bar{x} -> x̄, \hat{y} -> ŷ
      if (Object.hasOwn(TEX_ACCENTS, cmd)) {
        const arg = readTexArgument(src, afterCmd);
        if (arg) {
          const body = convertTexFragment(arg.content, envStack).trim();
          out += /^[A-Za-zα-ωΑ-Ω]$/.test(body) ? `${body}${TEX_ACCENTS[cmd]}` : body;
          i = arg.end;
          continue;
        }
      }

      // Labeled arrows: \xrightarrow{label} -> →
      if (cmd === "xrightarrow" || cmd === "xleftarrow") {
        let cursor = afterCmd;
        const opt = readBalancedGroup(src, cursor, "[", "]");
        if (opt) cursor = opt.end;
        const arg = readBalancedGroup(src, cursor);
        out += cmd === "xrightarrow" ? "→" : "←";
        i = arg ? arg.end : cursor;
        continue;
      }

      // Known symbols & Greek letters
      if (Object.hasOwn(TEX_SYMBOLS, cmd)) {
        out += TEX_SYMBOLS[cmd];
        i = afterCmd;
        continue;
      }

      // Known math functions (\ln, \log, \max, ...)
      if (TEX_FUNCTIONS.has(cmd)) {
        out += cmd;
        if (shouldInsertSpaceAfterFunction(src, afterCmd)) out += " ";
        i = afterCmd;
        continue;
      }

      // Fallback for other commands: drop the leading backslash and keep a space before any braced argument.
      out += cmd;
      if (src[afterCmd] === "{") out += " ";
      i = afterCmd;
      continue;
    }

    if (ch === "^" || ch === "_") {
      const arg = readTexArgument(src, i + 1);
      if (arg) {
        out += formatScript(ch, arg.content);
        i = arg.end;
        continue;
      }
    }

    if (ch === "{") {
      const group = readBalancedGroup(src, i);
      if (group) {
        out += convertTexFragment(group.content, envStack);
        i = group.end;
        continue;
      }
    }

    if (ch === "&") {
      const currentEnv = envStack.at(-1);
      out += currentEnv && TEX_COMMA_COLUMN_ENVS.has(currentEnv) ? ", " : " ";
      i++;
      continue;
    }

    if (ch === "~") {
      out += " ";
      i++;
      continue;
    }

    out += ch;
    i++;
  }
  return out;
}

/**
 * Convert a TeX math expression into clean, readable Unicode plain text for chat forwarding.
 */
export function latexToPlainText(latex: string, options?: { display?: boolean }): string {
  const converted = convertTexFragment(latex)
    .replaceAll(LIT_LBRACE, "{")
    .replaceAll(LIT_RBRACE, "}")
    .replaceAll(LIT_UNDERSCORE, "_")
    .replaceAll(LIT_CARET, "^")
    // TeX often inserts thin space (`\,`) before `%` or `^\circ`, and comma columns may follow spaces.
    .replace(/ ([%°])/g, "$1")
    .replace(/ +, /g, ", ");
  if (options?.display) {
    return converted
      .split("\n")
      .map((line) => line.replace(/[ \t]{2,}/g, " ").trim())
      .filter((line) => line.length > 0)
      .join("\n");
  }
  return converted.replace(/\s+/g, " ").trim();
}
