import assert from "node:assert/strict";
import test from "node:test";
import { describe, it } from "node:test";
import React from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import { extractMarkdownOutline, findHeadingBySlug, outlineParentIndex } from "./markdown-outline.ts";
import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import remarkRehype from "remark-rehype";
import { setTimeout as delay } from "node:timers/promises";
import { randomBytes } from "node:crypto";
import { inflateRawSync } from "node:zlib";
import { execFileSync } from "node:child_process";
import { refractor } from "refractor/core";
import { makeJiti } from "./__fixtures__/test-helpers.mjs";

const jiti = makeJiti(import.meta.url);
const { getMarkdownListContinuation } = await jiti.import("./markdown-list-continuation.ts");

test("KaTeX loads only for a formula, and the parse cached before it is not reused after", async () => {
  const { isKatexLoaded, loadKatex, parseCachedMarkdownHast, subscribeKatex } = await makeJiti(import.meta.url, { moduleCache: false }).import("./markdown.ts");
  const parse = (markdown) => parseCachedMarkdownHast(markdown, "default", "app");
  const plain = "Costs $5 or $10, set $HOME.\n\n```sh\necho $PATH\n```";
  let loads = 0;
  const unsubscribe = subscribeKatex(() => { loads += 1; });
  const text = parse("no formula");
  parse(plain);
  await delay(50);
  assert.equal(isKatexLoaded(), false);

  assert.match(JSON.stringify(parse("Then $x^2$.")), /dataMathPending/);
  await loadKatex();
  assert.equal(isKatexLoaded(), true);
  assert.equal(loads, 1);
  unsubscribe();
  const typeset = parse("Then $x^2$.");
  assert.match(JSON.stringify(typeset), /"katex"/);
  assert.doesNotMatch(JSON.stringify(typeset), /dataMathPending/);
  assert.strictEqual(parse("Then $x^2$."), typeset);
  assert.strictEqual(parse("no formula"), text, "text without math keeps its parse");
});

// markdown
{
const {
  hideIncompleteStreamingLink,
  markdownAppUrlTransform,
  markdownPreviewRehypePlugins,
  markdownPreviewRemarkPlugins,
  markdownRehypePlugins,
  markdownRemarkPlugins,
  markdownUserRemarkPlugins,
  markdownUrlTransform,
  normalizeDisplayMath,
  normalizeLocalFileLinks,
} = await jiti.import("./markdown.ts");

describe("normalizeDisplayMath", () => {
  it("goes on after a line that starts with a triple-backtick code span", () => {
    assert.equal(normalizeDisplayMath("```npm test``` runs it.\n\nThen \\(a + b\\)"), "```npm test``` runs it.\n\nThen $a + b$");
    const inside = "```\n```x```\n\\(a\\)\n```\n";
    assert.equal(normalizeDisplayMath(`${inside}\\(b\\)`), `${inside}$b$`);
  });

  it("reads a code fence that opens on a list marker's line, also inside a quote", () => {
    for (const quote of ["", "> "]) {
      for (const [open, indent] of [["- ", "  "], ["1. ", "   "], ["10. ", "    "], ["- 1. ", "     "], ["  * ", "    "]]) {
        const rows = (...lines) => lines.map((line) => quote + line).join("\n");
        const code = rows(`${open}\`\`\`tex`, `${indent}\\(a\\)`, "", `${indent}> \\[ b \\]`, `${indent}\`\`\``);
        assert.equal(normalizeDisplayMath(`${code}\n${quote}Then \\(c\\)`), `${code}\n${quote}Then $c$`, quote + open);
        // Never closed: it ends with its item.
        const unclosed = rows(`${open}\`\`\`tex`, `${indent}\\(a\\)`);
        assert.equal(normalizeDisplayMath(`${unclosed}\n${quote}Then \\(c\\)`), `${unclosed}\n${quote}Then $c$`, quote + open);
      }
    }
    // Leaving the quote ends the fence too; a deeper `>` inside it is code.
    assert.equal(normalizeDisplayMath("> - ```\n>   \\(a\\)\nThen \\(c\\)"), "> - ```\n>   \\(a\\)\nThen $c$");
    assert.equal(normalizeDisplayMath("```\n> ```\n\\(a\\)\n```\n\\(b\\)"), "```\n> ```\n\\(a\\)\n```\n$b$");
  });

  it("distinguishes tags in code spans from raw blocks at their original columns", () => {
    for (const intro of ["See `<pre>` and ``x ` <script>``.", "See `two\nlines <pre>`.", "`<style>` then <pre>x `</pre>`"]) {
      assert.equal(normalizeDisplayMath(`${intro}\n\n$$a+b$$`), `${intro}\n\n$$\na+b\n$$`);
    }
    const raw = "`<code>` then <pre>\n$$a+b$$\n</pre>";
    assert.equal(normalizeDisplayMath(`${raw}\n\n$$x$$`), `${raw}\n\n$$\nx\n$$`);
  });

  it("requires whitespace after closing code fences before normalizing prose again", () => {
    for (const marker of ["```", "~~~"]) {
      const code = `${marker}text\n${marker}still code\n$$x + y$$\n${marker}`;
      assert.equal(normalizeDisplayMath(`${code}\n\n$$a + b$$`), `${code}\n\n$$\na + b\n$$`);
    }
  });
  for (const [name, input, expected = input] of [
    ["splits a single-line block", "$$a + b$$", "$$\na + b\n$$"],
    ["keeps list indentation", "- item:\n  $$a + b$$\n- next", "- item:\n  $$\n  a + b\n  $$\n- next"],
    ["detaches closing fence after a TeX formula", "$$\n\\frac{a}{b} = c\n<d$$\n\nafter", "$$\n\\frac{a}{b} = c\n<d\n$$\n\nafter"],
    ["detaches closing fence after multiline equations", "$$\nx = y\nz = w$$\n\nafter", "$$\nx = y\nz = w\n$$\n\nafter"],
    ["indents lazy list content", "- item:\n  $$\nx = y\n  $$\n- next", "- item:\n  $$\n  x = y\n  $$\n- next"],
    ["indents partially indented content", "- item:\n  $$\n x = y\n  $$\n- next", "- item:\n  $$\n  x = y\n  $$\n- next"],
    ["does not pair a glued opener with a sibling formula",
      "- first\n  $$x = y\n- second\n  $$z = w$$\n- third", "- first\n  \\$\\$x = y\n- second\n  $$\n  z = w\n  $$\n- third"],
    ["does not pair a bare opener with a sibling formula",
      "- first\n  $$\nx = y\n- second\n  $$z = w$$\n- third", "- first\n  \\$\\$\nx = y\n- second\n  $$\n  z = w\n  $$\n- third"],
    ["normalizes fences indented past 3 spaces", "1. item\n   - nested\n     $$a + b$$\n2. next", "1. item\n   - nested\n     $$\n     a + b\n     $$\n2. next"],
    ["pairs a nested glued opener with a lazy closer", "1. item\n     $$a =\nb$$\n2. next", "1. item\n     $$\n     a =\n     b\n     $$\n2. next"],
    ["keeps mixed-indent glued boundary lines", " \t$$a =\nb$$", " \t$$\n \ta =\n \tb\n \t$$"],
    ["leaves detached top-level fences alone", "$$\n\\frac{a}{b}\n$$\n\nend"],
    ["leaves inline math and prose alone", "text $x = 1$ and $$a + b$$ more"],
    ["leaves mid-line closes alone", "$$x$$ and text"],
    ["escapes an unmatched opener before a heading", "$$x = y\n\n## heading\n\nafter", "\\$\\$x = y\n\n## heading\n\nafter"],
    ["keeps a lone minus", ["$$", "\\Delta_{\\mathrm{auth}}", "=", "\\beta_0^\\star(\\alpha)",
      "-", "\\beta_{\\mathrm{WG}}^\\star(\\alpha,\\epsilon_{\\mathrm{pay}}).", "$$", "", "- after"].join("\n")],
    ["keeps a lone plus", "$$\na\n+\nb\n$$\n"],
    ["keeps a TeX operand after a minus", "$$\na\n- \\beta\n$$\n"],
    ["keeps a cases inequality starting with >", "$$\n\\begin{cases}\n0 & p < p_c,\\\\\n>0 & p > p_c.\n\\end{cases}\n$$\n"],
    ["keeps operands that look like list items", "$$\na\n* b\n- ab\n$$\n"],
    ["closes a glued block with a lone operator", "$$\\Delta\n-\n\\beta$$\n\nafter", "$$\n\\Delta\n-\n\\beta\n$$\n\nafter"],
    ["normalizes single-line brackets", "\\[a + b\\]", "$$\na + b\n$$"],
    ["keeps nested bracket indentation", "- item:\n  \\[a + b\\]\n- next", "- item:\n  $$\n  a + b\n  $$\n- next"],
    ["normalizes multiline brackets without double-indenting", "- item:\n  \\[\n  x = y\n  \\]\n- next", "- item:\n  $$\n  x = y\n  $$\n- next"],
    ["normalizes single-line brackets in a blockquote", "> \\[x^2\\]", "> $$\n> x^2\n> $$"],
    ["normalizes multiline brackets in a blockquote", "> Inline \\(x^2\\).\n>\n> \\[\n> \\sup_i\\|dG_i\\|\\to0.\n> \\]",
      "> Inline $x^2$.\n>\n> $$\n> \\sup_i\\|dG_i\\|\\to0.\n> $$"],
    ["normalizes brackets in nested blockquotes", "> > \\[a+b\\]\n> > \\[\n> > c\n> > \\]", "> > $$\n> > a+b\n> > $$\n> > $$\n> > c\n> > $$"],
    ["does not pair brackets across blockquote levels", "> \\[\n> a\n\\]\n\n> > \\[\n> b\n> > \\]\n\n> \\[\n> > c\n> \\]"],
    ["leaves code inside a blockquote alone", "> ```\n> \\[x\\]\n> \\(y\\)\n> ```\n> `\\[x\\]`"],
    ["ends a quoted code fence with its blockquote", "> ```\n> \\[x\\]\n\n\\[y\\]", "> ```\n> \\[x\\]\n\n$$\ny\n$$"],
    ["keeps a top-level fence open past a quoted fence line", "```\n> ```\n\\[x\\]\n```"],
    ["splits dollar display math in a blockquote", "> $$a + b$$", "> $$\n> a + b\n> $$"],
    ["keeps nested quotes and blank lines around glued math", "> > $$x\n> >\n> > y$$\n> > After", "> > $$\n> > x\n> >\n> > y\n> > $$\n> > After"],
    ["detaches a quoted closing delimiter", "> $$\r\n> x\r\n> y$$", "> $$\r\n> x\r\n> y\r\n> $$"],
    ["indents lazy math in a quoted list", "> - item:\n>   $$\n> x\n>   $$\n> - next", "> - item:\n>   $$\n>   x\n>   $$\n> - next"],
  ]) it(name, () => assert.equal(normalizeDisplayMath(input), expected));

  it("renders quoted math separately from the following prose", () => {
    const source = normalizeDisplayMath("> $$x = 1\n> y = 2$$\n>\n> After");
    const quote = unified().use(remarkParse).use(remarkMath).parse(source).children[0];
    assert.equal(quote.type, "blockquote");
    assert.deepEqual(quote.children.map((node) => node.type), ["math", "paragraph"]);
    assert.equal(quote.children[0].value, "x = 1\ny = 2");
  });

  it("does not borrow a quoted close across a block or container boundary", () => {
    for (const boundary of ["outside", "> # Heading", "> ```tex", "> - > ~~~sql", "> > nested"]) {
      const input = "> $$x\n" + boundary + "\n> y$$";
      assert.equal(normalizeDisplayMath(input), input);
    }
    assert.equal(normalizeDisplayMath("> $$x\n> > $$a\n> > b$$"), "> $$x\n> > $$\n> > a\n> > b\n> > $$");
  });

  it("protects code in interleaved containers until the fence or container ends", () => {
    for (const [open, prefix, marker] of [["- > ", "  > ", "~~~"], ["> - > ", ">   > ", "```"], ["1. > > ", "   > > ", "~~~"]]) {
      const code = open + marker + "sql\n" + prefix + "$$hello$$\n" + prefix + marker;
      assert.equal(normalizeDisplayMath(code + "\n" + prefix + "$$x$$"), code + "\n" + prefix + "$$\n" + prefix + "x\n" + prefix + "$$");
    }
    assert.equal(normalizeDisplayMath("- > ~~~sql\n  > $$x$$\n> $$y$$"), "- > ~~~sql\n  > $$x$$\n> $$\n> y\n> $$");
  });

  it("leaves fenced code and inline math untouched", () => {
    const normalized = normalizeDisplayMath("```\n$$ not math $$\n$$\n```\n\nreal $$x = 1$$ end");
    assert.ok(normalized.includes("```\n$$ not math $$\n$$\n```"));
    assert.equal(normalized.match(/\$\$/g)?.length, 5);
  });

  it("stops at a sibling item even when it starts like math", () => {
    assert.match(normalizeDisplayMath("- first\n  $$x = y\n- 3 apples\n  $$\n  z\n  $$"), /^- first\n  \\\$\\\$x = y/);
  });

  it("normalizes bracket-only formula lines, not ambiguous Markdown", () => {
    const formula = "C(x) = \\frac{2}{T(T-1)} \\sum_{i<j} S(\\hat{y}^{(i)}, \\hat{y}^{(j)})";
    assert.equal(normalizeDisplayMath("[ " + formula + " ]"), "$$\n" + formula + "\n$$");
    for (const input of ["[普通说明文字]", "[See note (important)]", "[status=ready]", "[yes/no]",
      "[API_v2]\n\n[API_v2]: https://example.com/docs", "[C:\\Users\\alex]", "[\\\\server\\share]", "[https://example.com/\\alpha]",
    ]) assert.equal(normalizeDisplayMath(input), input);
  });

  it("does not mistake a map's colon inside inline math for a Windows drive (#2009)", () => {
    assert.equal(
      normalizeDisplayMath(String.raw`Let \(F:\Sigma\to S^3\) be a minimal immersion, with \(x\in\Sigma\).`),
      String.raw`Let $F:\Sigma\to S^3$ be a minimal immersion, with $x\in\Sigma$.`,
    );
    for (const input of [
      String.raw`C:\Users\alice`,
      String.raw`Open C:\(draft\)\report.txt`,
      String.raw`Open C:\Users\alice\(draft\)\report.txt`,
      String.raw`Open C:\Users\alice\(draft\)\report.txt, with \(F:\Sigma\to S^3\).`,
    ]) assert.equal(normalizeDisplayMath(input), input);
  });

  it("converts math beside links, tags and URLs, which stay as written", () => {
    for (const [input, expected] of [
      [String.raw`See [a](b.md) for \(x^2\).`, "See [a](b.md) for $x^2$."],
      [String.raw`[a](b\(c\)) and \(x\)`, String.raw`[a](b\(c\)) and $x$`],
      [String.raw`![a](<b \(c\)> "t") and \(x\)`, String.raw`![a](<b \(c\)> "t") and $x$`],
      [String.raw`[a](f(\(c\))g "t") \(x\)`, String.raw`[a](f(\(c\))g "t") $x$`],
      [String.raw`On [0, 1] (where \(x\)) it holds`, "On [0, 1] (where $x$) it holds"],
      [String.raw`On [0, 1](where \(x\)) it holds`, "On [0, 1](where $x$) it holds"],
      [String.raw`a[0](never closed, \(x\)`, "a[0](never closed, $x$"],
      [String.raw`<span title="\(a>b\)">\(y\)</span><br>`, String.raw`<span title="\(a>b\)">$y$</span><br>`],
      [String.raw`\(a<b, c>d\) and \(x<y\) or \(z>0\)`, "$a<b, c>d$ and $x<y$ or $z>0$"],
      [String.raw`\(x\) <!-- \(y\) --> \(z\) <!-- \(w\)`, String.raw`$x$ <!-- \(y\) --> $z$ <!-- \(w\)`],
      [String.raw`https://a.com/\(x\) \(y\)，见 https://a.com，其中\(z\)`, String.raw`https://a.com/\(x\) $y$，见 https://a.com，其中$z$`],
      [String.raw`[a](b.md) costs \(\$5\)`, String.raw`[a](b.md) costs $$\$5$$`],
      [String.raw`[a](C:\dir\b.md) and \(x\)`, String.raw`[a](C:\dir\b.md) and $x$`],
      ["`\\(a\\)` [a](b) \\(x\\)", "`\\(a\\)` [a](b) $x$"],
      [String.raw`\(\begin{matrix}a\\(b)\end{matrix}\)`, String.raw`$\begin{matrix}a\\(b)\end{matrix}$`],
      // A link inside the escaped parentheses, a definition and a drive path are no formula.
      ...[String.raw`\(see [a](b.md)\)`, String.raw`\(see https://a.com/\)`, String.raw`[a]: b\(c\)`, String.raw`[a](b.md) C:\(draft\)`].map((same) => [same, same]),
    ]) assert.equal(normalizeDisplayMath(input), expected);
  });

  it("normalizes prose on both sides of continued and mixed-width code spans", () => {
    assert.equal(normalizeDisplayMath("\\(a\\) ``start ` \\(b\\)\n\\(c\\) end`` \\(d\\) `\\(e\\)`"),
      "$a$ ``start ` \\(b\\)\n\\(c\\) end`` $d$ `\\(e\\)`");
    assert.equal(normalizeDisplayMath("`x` [file](foo\\(bar\\)) \\\\(a\\) \\(b\\)"), "`x` [file](foo\\(bar\\)) \\\\(a\\) $b$");
    assert.equal(normalizeDisplayMath("[file](a`b`\\(c\\)) \\(d\\)"), "[file](a`b`\\(c\\)) $d$");
    assert.equal(normalizeDisplayMath("| `$|x|$` | \\(|y|\\) |"), "| `$|x|$` | $\\vert y\\vert $ |");
  });

  it("keeps a streaming link destination as written until it closes", () => {
    const link = String.raw`[a](b\(c\)/d)`;
    for (let end = link.indexOf("(") + 1; end <= link.length; end++) {
      assert.equal(normalizeDisplayMath(link.slice(0, end)), link.slice(0, end));
    }
  });

  it("reads a line of unclosed openers in linear time", () => {
    for (const opener of ["[", "](", "](a", "](a(", "](<", "](a 'b\"", "\\(", "\\(a", "<a ", "<a '\"", "<a \"'", "<!--", "https:", "$\\$", "\\$", "\\$a$"]) {
      const started = performance.now();
      normalizeDisplayMath(`$${opener.repeat(40_000)} \\(x`);
      const elapsed = performance.now() - started;
      assert.ok(elapsed < 1000, `${opener}: ${elapsed} ms`);
    }
  });
});

describe("table math pipes", () => {
  it("rewrites `|` inside inline math in table rows", () => {
    assert.equal(
      normalizeDisplayMath("| a | $|\\tau - s|$ |\n|---|---|\n| x | $\\|v\\|$ |"),
      "| a | $\\vert \\tau - s\\vert $ |\n|---|---|\n| x | $\\|v\\|$ |",
    );
  });
  it("leaves math outside tables alone", () => { assert.equal(normalizeDisplayMath("text $|x|$"), "text $|x|$"); });
});

function render(source, remarkPlugins, urlTransform = markdownUrlTransform, rehypePlugins = markdownRehypePlugins) {
  return renderToStaticMarkup(createElement(ReactMarkdown, { remarkPlugins, rehypePlugins, urlTransform }, source));
}

describe("local file links with spaces", () => {
  for (const [path, href] of [
    ["~/Project Reports/notes.md", "~/Project%20Reports/notes.md"],
    ["/repo/Project Reports/weekly notes.md:12:3", "/repo/Project%20Reports/weekly%20notes.md:12:3"],
    ["file:///repo/Project Reports/report%23final.pdf#page=12", "file:///repo/Project%20Reports/report%23final.pdf#page=12"],
    ["C:/Project Reports/report%2520 copy.pdf#page=12", "file:///C:/Project%20Reports/report%2520%20copy.pdf#page=12"],
  ]) {
    it(`renders the recovered link to ${path}`, () => {
      const normalized = normalizeLocalFileLinks(`See [report](${path}) here.`);
      assert.equal(normalizeLocalFileLinks(normalized), normalized);
      for (const [remarkPlugins, rehypePlugins] of [
        [markdownRemarkPlugins, markdownRehypePlugins],
        [markdownUserRemarkPlugins, markdownRehypePlugins],
        [markdownPreviewRemarkPlugins, markdownPreviewRehypePlugins],
      ]) {
        assert.equal(
          render(normalized, remarkPlugins, markdownUrlTransform, rehypePlugins),
          `<p>See <a href="${href}">report</a> here.</p>`,
        );
      }
    });
  }
  it("leaves external links, ambiguous prose, and valid Markdown alone", () => {
    for (const source of [
      "[report](https://example.com/weekly report.pdf)",
      "[report](//example.com/weekly report.pdf)",
      "[report](C:weekly report.pdf)",
      "[report](just some words)",
      "[report](/repo/a (draft).pdf)",
      "[report](file:///repo/a\nb.pdf)",
      "[report](</repo/weekly report.pdf>)",
      "[report](/repo/weekly%20report.pdf)",
      '[report](/repo/weekly.pdf "weekly report")',
      "[report][ref]\n\n[ref]: </repo/weekly report.pdf>",
    ]) {
      assert.equal(normalizeLocalFileLinks(source), source);
    }
  });
  it("does not rewrite links in code but still recovers links in prose", () => {
    const link = "[report](/repo/weekly report.pdf)";
    for (const code of [
      `\`${link}\``,
      `\`example\n${link}\``,
      `\`\`\`md\n${link}\n\`\`\``,
      `~~~md\n${link}\n~~~`,
      `    ${link}`,
      `> ~~~md\n> ${link}\n> ~~~`,
      `>     ${link}`,
      `<pre>\n${link}\n</pre>`,
    ]) {
      assert.equal(normalizeLocalFileLinks(code), code);
    }
    const html = render(normalizeLocalFileLinks(`\`${link}\` then ${link}`), markdownRemarkPlugins);
    assert.equal(html, `<p><code>${link}</code> then <a href="/repo/weekly%20report.pdf">report</a></p>`);
  });
  it("leaves an incomplete link alone without swallowing later Markdown", () => {
    const partial = "[draft](/repo/weekly draft.pdf";
    for (let length = 0; length <= partial.length; length++) {
      const prefix = partial.slice(0, length);
      assert.equal(normalizeLocalFileLinks(prefix), prefix);
    }
    assert.equal(normalizeLocalFileLinks(`${partial})`), "[draft](</repo/weekly draft.pdf>)");
    const source = `${partial}\n\n## Next\n\n[done](/repo/weekly report.pdf)`;
    assert.equal(
      render(normalizeLocalFileLinks(source), markdownRemarkPlugins),
      `<p>${partial}</p>\n<h2>Next</h2>\n<p><a href="/repo/weekly%20report.pdf">done</a></p>`,
    );
  });
});

describe("drive file links", () => {
  const pipelines = [markdownRemarkPlugins, markdownUserRemarkPlugins, markdownPreviewRemarkPlugins];
  it("keeps inline and reference drive links in every file-aware pipeline", () => {
    for (const plugins of pipelines) {
      for (const path of ["C:/report.md", "/D:/reports/a.pdf#page=12", "e:/报告 one%20%2520.md:12:3#片段"]) {
        const url = `file:///${path.replace(/^\//, "")}`;
        const expected = render(`[r](<${url}>)`, plugins);
        assert.equal(render(`[r](<${path}>)`, plugins), expected);
        assert.equal(render(`[r][ref]\n\n[ref]: <${path}>`, plugins), expected);
        assert.match(expected, /href="file:\/\/\//);
        assert.doesNotMatch(render(`[r](<${path}>)`, plugins, markdownAppUrlTransform), /href=/);
      }
    }
  });
  it("rewrites only absolute forward-slash drive link and definition URLs", () => {
    for (const plugins of pipelines) {
      for (const url of ["https://example.com", "unknown:thing", "C:relative.md", "C:\\report.md", "/tmp/a.md", "//host/a.md", "file:///C:/a.md"]) {
        let tree;
        const capture = () => (value) => { tree = value; };
        render(`[r](<${url}>)\n\n[ref]: <${url}>`, [...plugins, capture]);
        assert.equal(tree.children[0].children[0].url, url);
        assert.equal(tree.children[1].url, url);
      }
      const html = render('![image](C:/image.png) [bad](javascript:alert%281%29) [unknown](unknown:thing)', plugins);
      assert.doesNotMatch(html, /(?:href|src)="(?:C:|file:|javascript:|unknown:)/i);
    }
    const html = render('<a href="C:/raw.md">raw</a> <script>alert(1)</script>', markdownRemarkPlugins);
    assert.doesNotMatch(html, /href="(?:C:|file:)|<script/);
  });
});

describe("app link schemes (#1108)", () => {
  const pipelines = [
    [markdownRemarkPlugins, markdownRehypePlugins],
    [markdownPreviewRemarkPlugins, markdownPreviewRehypePlugins],
  ];
  const transforms = [markdownUrlTransform, markdownAppUrlTransform];
  function hrefs(markdown) {
    return pipelines.flatMap(([remarkPlugins, rehypePlugins]) => transforms.map((urlTransform) => {
      const html = renderToStaticMarkup(createElement(ReactMarkdown, { remarkPlugins, rehypePlugins, urlTransform }, markdown));
      return [...html.matchAll(/<a([^>]*)>/g)].map((match) => /href="([^"]*)"/.exec(match[1])?.[1] ?? null);
    }));
  }

  it("keeps links to the listed desktop apps in chat and file previews", () => {
    for (const url of [
      "obsidian://open?vault=notes&amp;file=today",
      "vscode://file/home/me/project/src/app.ts:12",
      "vscode-insiders://file/home/me/a.ts",
      "zoommtg://zoom.us/join?confno=123",
      "msteams:/l/meetup-join/abc",
    ]) {
      const markdown = `[open](${url.replace("&amp;", "&")}) and <a href="${url}">raw</a>`;
      for (const found of hrefs(markdown)) assert.deepEqual(found, [url, url], url);
    }
  });

  it("drops script-capable, OS-handler and unknown schemes", () => {
    for (const url of [
      "javascript:alert(1)",
      "vbscript:msgbox(1)",
      "data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==",
      "blob:https://example.com/id",
      "ms-msdt:/id PCWDiagnostic",
      "search-ms:query=x&crumb=location:\\\\host\\share",
      "intent://scan/#Intent;scheme=zxing;end",
      "unknown-app://x",
      " obsidian://open",
    ]) {
      for (const found of hrefs(`[open](<${url}>)`)) assert.deepEqual(found, [null], url);
    }
  });

  it("keeps exact bare source locations only in file-aware renderers", () => {
    for (const url of ["README.md:10", "app.ts:42:7", "app.ts:10-20", "app.ts:10:2-20:3"]) {
      assert.deepEqual(hrefs(`[open](${url})`), [[url], [null], [url], [null]]);
    }
    for (const url of ["app.ts:1-2oops", "localhost:3000", "example.com:80/path", "javascript:123"]) {
      for (const found of hrefs(`[open](${url})`)) assert.deepEqual(found, [null]);
    }
  });

  it("keeps file: links only for renderers that open local files", () => {
    assert.equal(markdownUrlTransform("file:///home/me/a.md"), "file:///home/me/a.md");
    assert.equal(markdownAppUrlTransform("file:///home/me/a.md"), undefined);
    assert.equal(markdownAppUrlTransform("https://example.com"), "https://example.com");
    assert.equal(markdownAppUrlTransform("docs/a.md#intro"), "docs/a.md#intro");
  });

  it("does not load images from app schemes", () => {
    for (const [remarkPlugins, rehypePlugins] of pipelines) {
      const html = renderToStaticMarkup(createElement(ReactMarkdown, {
        remarkPlugins,
        rehypePlugins,
        urlTransform: markdownUrlTransform,
      }, "![x](obsidian://open?vault=notes)"));
      assert.doesNotMatch(html, /obsidian:/);
    }
  });
});

describe("hideIncompleteStreamingLink", () => {
  it("hides unclosed trailing file and web link destinations while keeping the label", () => {
    assert.equal(hideIncompleteStreamingLink("See [ChatInput.tsx]("), "See ChatInput.tsx");
    assert.equal(
      hideIncompleteStreamingLink("See [ChatInput.tsx](file:///home/me/pi-web/components/ChatInput.tsx#L10-L20"),
      "See ChatInput.tsx",
    );
    assert.equal(
      hideIncompleteStreamingLink("See [`ChatInput.tsx`](file:///home/me/pi-web/components/ChatInput.tsx"),
      "See `ChatInput.tsx`",
    );
    assert.equal( hideIncompleteStreamingLink("See [docs](https://example.com/guide/streaming"), "See docs");
    assert.equal( hideIncompleteStreamingLink("See [report](file:///repo/Project Reports/weekly"), "See report");
    assert.equal(hideIncompleteStreamingLink("See [notes](~/Project Reports/notes"), "See notes");
    assert.equal( hideIncompleteStreamingLink("See ![diagram](file:///home/me/diagram.png"), "See diagram");
  });
  it("does not hide links inside quoted or list fences, including a partial closing line", () => {
    const link = "[doc](file:///repo";
    for (const prefix of ["> ```md\n> ", "- > ~~~\n  > ", "> - ```\n>   ", "- step\n  ```\n  ", "```\n```"]) {
      assert.equal(hideIncompleteStreamingLink(prefix + link), prefix + link);
    }
    for (const prefix of ["> ```\n> ```\n> ", "- > ~~~\n  > example\n", "- ```\n", "> - ~~~\n> "]) {
      assert.equal(hideIncompleteStreamingLink(prefix + link), prefix + "doc");
    }
  });
  it("leaves closed links, code, escaped brackets, and prose parentheses untouched", () => {
    for (const untouched of [
      "See [ChatInput.tsx](file:///home/me/ChatInput.tsx)",
      "See \\[ChatInput.tsx](file:///home/me/ChatInput.tsx",
      "Use `arr[i](arg` here",
      "```ts\narr[i](arg",
      "    arr[i](arg",
      "参见 [注](这里有 空格说明",
    ]) {
      assert.equal(hideIncompleteStreamingLink(untouched), untouched);
    }
  });
});

describe("a leading --- block (#2011)", async () => {
  const { splitMarkdownMetadata } = await jiti.import("./frontmatter.ts");
  const reply = "---\n\n## Hidden\n\ntext\n\n---\n\nrest";
  const render = (markdown, remarkPlugins, rehypePlugins) =>
    renderToStaticMarkup(createElement(ReactMarkdown, { remarkPlugins, rehypePlugins }, markdown));

  it("is a rule in chat, keeping what follows it, as pi's TUI shows it", () => {
    for (const [name, remarkPlugins] of [["chat", markdownRemarkPlugins], ["user", markdownUserRemarkPlugins]]) {
      const html = render(reply, remarkPlugins, markdownRehypePlugins);
      assert.match(html, /^<hr\/>/, name);
      assert.match(html, /<h2[^>]*>Hidden<\/h2>/, name);
      assert.match(html, /<p>text<\/p>/, name);
      assert.match(html, /<p>rest<\/p>/, name);
    }
  });

  it("renders a file's block as written unless it is metadata", () => {
    const preview = (markdown) => {
      const { data, body } = splitMarkdownMetadata(markdown);
      return { data, html: render(body, markdownPreviewRemarkPlugins, markdownPreviewRehypePlugins) };
    };
    const text = preview(reply);
    assert.equal(text.data, null);
    assert.match(text.html, /^<hr\/>[\s\S]*<h2[^>]*>Hidden<\/h2>[\s\S]*<p>text<\/p>[\s\S]*<p>rest<\/p>/);
    const metadata = preview("---\ntitle: x\n---\n\n# Body");
    assert.deepEqual(metadata.data, { title: "x" });
    assert.doesNotMatch(metadata.html, /<hr|title: x|<h2/);
    assert.match(metadata.html, /<h1[^>]*>Body<\/h1>/);
  });
});
}

// markdown-outline
{
for (const [name, input, expected] of [
  ["extracts h1-h3, skips fences and h4",
    "# A\n\n```\n# not\n```\n\n## B\n### C\n#### D\n",
    [{ level: 1, text: "A" }, { level: 2, text: "B" }, { level: 3, text: "C" }],
  ],
  ["unwraps emphasis and links in heading text", "## Hello **world** and [x](./x.md)\n", [{ level: 2, text: "Hello world and x" }]],
]) {
  test(name, () => assert.deepEqual( extractMarkdownOutline(input), expected, ));
}
test("h3 folds under the nearest h2 or h1", () => {
  const items = extractMarkdownOutline(`# A\n## B\n### C\n### D\n## E\n### F\n# G\n### H\n`);
  assert.equal(outlineParentIndex(items, 0), -1);
  assert.equal(outlineParentIndex(items, 1), -1);
  assert.equal(outlineParentIndex(items, 2), 1);
  assert.equal(outlineParentIndex(items, 3), 1);
  assert.equal(outlineParentIndex(items, 5), 4);
  assert.equal(outlineParentIndex(items, 7), 6);
});
test("findHeadingBySlug matches GitHub anchors incl. CJK punctuation and duplicates", () => {
  const headings = ["Foreword & Preface: 量化二十年变局、算力革命", "为什么需要第二版？WFA 的防线", "Intro", "Intro"];
  assert.equal(findHeadingBySlug(headings, "foreword--preface-量化二十年变局算力革命"), 0);
  assert.equal(findHeadingBySlug(headings, "为什么需要第二版wfa-的防线"), 1);
  assert.equal(findHeadingBySlug(headings, "intro-1"), 3);
  assert.equal(findHeadingBySlug(headings, "missing"), -1);
});
}

// markdown-prose-math
{
const jiti = makeJiti(import.meta.url, { tsconfigPaths: true });
const {
  CJK_TEXT_MIN, SHELL_ENV_NAMES, startsWithEnvName, hasCjkOnlyPunctuation,
  hasTooManyCjkLetters, isProseMathText,
} = await jiti.import("./markdown-prose-math.ts");
const { markdownRemarkPlugins } = await jiti.import("./markdown.ts");
const processor = unified().use(remarkParse).use(markdownRemarkPlugins);

function inlineMath(markdown) {
  const tree = processor.runSync(processor.parse(markdown));
  const values = [];
  const walk = (node) => {
    if (node.type === "inlineMath") values.push(node.value);
    for (const child of node.children ?? []) walk(child);
  };
  walk(tree);
  return values;
}

describe("shell environment names", () => {
  it("matches the listed names, not prefixes or arbitrary uppercase math", () => {
    for (const value of ["HOME", "HOME and ", " PATH ", "PATH=", "PORT=8080 和 ", "JAVA_HOME/x"]) {
      assert.equal(startsWithEnvName(value), true, value);
    }
    for (const value of ["PATHX", "PATHNAME", "home", "Path", "README", "HOST", "E=mc^2", "x"]) {
      assert.equal(startsWithEnvName(value), false, value);
    }
    assert.equal(SHELL_ENV_NAMES.length, 16);
    assert.equal(new Set(SHELL_ENV_NAMES).size, SHELL_ENV_NAMES.length);
  });
});

describe("CJK prose", () => {
  it("recognizes CJK-only punctuation, not marks shared with Latin text", () => {
    for (const value of ["a，b", "所以。", "为什么？", "重点：", "「重点」", "《论语》", "1、2", "１００％"]) {
      assert.equal(hasCjkOnlyPunctuation(value), true, value);
    }
    for (const value of ["x“这里”y", "a——b", "p…q", "a·b", "x’yy", "a-b", "a,b", "a＄b", "E=mc^2", "Ａ", "１２", "ユーザー", "\\text{条件：} x>0"]) {
      assert.equal(hasCjkOnlyPunctuation(value), false, value);
    }
  });
  it("allows short names but rejects more than five CJK letters", () => {
    assert.equal(CJK_TEXT_MIN, 5);
    for (const value of ["速度 v", "输入维度为 ", "总成本"]) {
      assert.equal(hasTooManyCjkLetters(value), false, value);
    }
    for (const value of ["模型输出概率分布", "总损失函数为交叉熵", "この変数は確率", "이 변수는 확률값"]) {
      assert.equal(hasTooManyCjkLetters(value), true, value);
    }
  });
  it("excludes TeX command arguments but counts an environment's body", () => {
    for (const value of ["\\text{总损失函数为交叉熵}", "\\text{输入维度为 } d", "\\frac{模型输出概率分布}{x}"]) {
      assert.equal(hasTooManyCjkLetters(value), false, value);
    }
    for (const value of ["\\begin{pmatrix}中文中文中文中文\\end{pmatrix}", "\\alpha 模型输出概率分布"]) {
      assert.equal(hasTooManyCjkLetters(value), true, value);
    }
  });
});

describe("isProseMathText", () => {
  it("fires on any prose rule", () => {
    for (const value of ["HOME and ", "PATH", "PORT=8080 和 ", "a，b", "「重点」", "模型输出概率分布"]) {
      assert.equal(isProseMathText(value), true, value);
    }
  });
  it("preserves equations, uppercase variables, padding and TeX text", () => {
    for (const value of [
      "E=mc^2", "PV=nRT", "AX=b", "AB", "R", "MSE", "SE", "DNA", "UV", "x y z", "速度 v", "总",
      "x + y", " x + y ", "x ", "2 + 2 = 4", "\\alpha", "x_i", "\\text{总损失}", "\\text{总损失函数为交叉熵}", "\\text{条件：} x>0", "\\text{ユーザー}", "\\text{Ａ}",
    ]) {
      assert.equal(isProseMathText(value), false, value);
      assert.equal(inlineMath(`$${value}$`).length, 1, value);
    }
  });
});

describe("the application's tokenizer guard", () => {
  it("rejects prose without consuming a later formula's opening dollar", () => {
    for (const formula of ["x + 1", "2 + 2 = 4", "\\alpha", "x_i"]) {
      assert.deepEqual(inlineMath(`见 $HOME 和 $${formula}$ 两个`), [formula]);
    }
    for (const prose of ["设置 $HOME 和 $PATH", "echo $HOME and$PATH", "配置 $PORT=8080 和 $HOST=localhost", "$模型输出概率分布$"]) {
      assert.deepEqual(inlineMath(prose), [], prose);
    }
  });
  it("a tight prose pair keeps its closing dollar from opening the next formula", () => {
    assert.deepEqual(inlineMath("$模型输出概率分布$ and $x+1$"), ["x+1"]);
    assert.deepEqual(inlineMath("设置 $HOME$ 和 $x$ 两个"), ["x"]);
    assert.deepEqual(inlineMath("$HOME$ $PATH$ $E=mc^2$"), ["E=mc^2"]);
  });
  it("keeps currency rejection and symmetric padding intact", () => {
    assert.deepEqual(inlineMath("$20 and $6"), []);
    assert.deepEqual(inlineMath("$20 and $x$"), ["x"]);
    assert.deepEqual(inlineMath("$ x + y $"), ["x + y"]);
    assert.deepEqual(inlineMath("$x$“这里”$y$"), ["x", "y"]);
    assert.deepEqual(inlineMath("$a$——$b$"), ["a", "b"]);
  });
});
}

// markdown-rendering
{
const { loadKatex, markdownRemarkPlugins, markdownPreviewRemarkPlugins, markdownUserRemarkPlugins, markdownRehypePlugins, normalizeDisplayMath } = await jiti.import("./markdown.ts");
await loadKatex();
const render = (text, remarkPlugins) => renderToStaticMarkup(React.createElement(ReactMarkdown, {
  remarkPlugins, rehypePlugins: markdownRehypePlugins,
}, text));
for (const [name, plugins] of [["message", markdownRemarkPlugins], ["preview", markdownPreviewRemarkPlugins]]) {
  test(`${name}: prices do not swallow prose or neighboring math`, () => {
    for (const text of ["$20 和 $6", "$20 and **$6**", "$20 and [cost](https://example.com) $6"]) {
      const html = render(text, plugins);
      assert.doesNotMatch(html, /katex/);
      assert.match(html, /\$20/);
      assert.match(html, /\$6/);
    }
    for (const text of ["$20 and $x$", "$2 + 3$", "$ x + y $", "$$x+y$$"]) {
      assert.match(render(text, plugins), /katex/);
    }
    assert.doesNotMatch(render("`$20 and $6` and \\$5", plugins), /katex/);
  });
  test(`${name}: single-dollar prose stays literal without stealing later formulas`, () => {
    for (const text of [
      "设置 $HOME 和 $PATH", "echo $HOME and$PATH", "配置 $PORT=8080 和 $HOST=localhost",
      "$模型输出概率分布$", "这里 $a，b$ 两个数", "看 $「重点」$ 这项",
    ]) {
      const html = render(text, plugins);
      assert.doesNotMatch(html, /class="katex"/, text);
      assert.match(html, /\$/, text);
    }
    for (const formula of ["x + 1", "2 + 2 = 4", "\\alpha"]) {
      const html = render(`见 $HOME 和 $${formula}$ 两个`, plugins);
      assert.match(html, /\$HOME/);
      assert.equal(html.match(/class="katex"/g)?.length, 1, formula);
      assert.ok(html.includes(`<annotation encoding="application/x-tex">${formula}</annotation>`), formula);
    }
  });
  test(`${name}: equations, uppercase names, short CJK and TeX text stay math`, () => {
    for (const formula of [
      "E=mc^2", "PV=nRT", "x + 1", "AX=b", "AB", "MSE", "DNA", "速度 v", "x y z",
      "\\text{总损失}", "\\text{总损失函数为交叉熵}",
    ]) {
      const html = render(`$${formula}$`, plugins);
      assert.match(html, /class="katex"/, formula);
      assert.doesNotMatch(html, /katex-error/, formula);
    }
    for (const text of ["$x$“这里”$y$", "$a$——$b$", "$p$…$q$"]) {
      assert.equal(render(text, plugins).match(/class="katex"/g)?.length, 2, text);
    }
  });
  test(`${name}: table prose keeps its columns and a later formula`, () => {
    const source = "| $HOME|$PATH|$|x|$ |\n|---|---|---|";
    const normalized = normalizeDisplayMath(source);
    assert.equal(normalized, "| $HOME|$PATH|$\\vert x\\vert $ |\n|---|---|---|");
    const html = render(normalized, plugins);
    assert.match(html, /<th>\$HOME<\/th><th>\$PATH<\/th><th><span class="katex">/);
    assert.equal(html.match(/class="katex"/g)?.length, 1);
  });
  test(`${name}: table prices keep their columns; math pipes still escape`, () => {
    const html = render(normalizeDisplayMath([
      "| a | b | c | d |", "|---|---|---|---|",
      "| 1h | $811.86 | **+$142.42（+21%）** | x |",
      "| m | $|x|$ | `$a$` | y |",
    ].join("\n")), plugins);
    assert.match(html, /<td>\$811\.86<\/td><td><strong>\+\$142\.42（\+21%）<\/strong><\/td><td>x<\/td>/);
    assert.doesNotMatch(html, /\$811\.86 \\vert/);
    assert.match(html, /<td><span class="katex">/);
    assert.match(html, /<td><code>\$a\$<\/code><\/td><td>y<\/td>/);
  });
  test(`${name}: \\(...\\) next to code spans and with \\$ renders as math`, () => {
    const html = render(normalizeDisplayMath("费用 `$0.00468` = \\(585 \\times \\$8 / 10^6\\)，不是 `\\(x\\)`"), plugins);
    assert.match(html, /<code>\$0\.00468<\/code> = <span class="katex">/);
    assert.doesNotMatch(html, /\(585 \\times/);
    assert.match(html, /<code>\\\(x\\\)<\/code>/);
  });
  test(`${name}: $...$ with \\$ inside renders as math, in prose and tables`, () => {
    const html = render(normalizeDisplayMath([
      "共 $1000 \\times 1.05 = \\mathbf{\\$1,050}$ 元",
      "",
      "| L | 净值 |", "|---|---|",
      "| **$L=2$** | 净增 $8\\% \\implies \\mathbf{\\$1,080}$ | ",
    ].join("\n")), plugins);
    assert.equal(html.match(/class="katex"/g)?.length, 3);
    assert.doesNotMatch(html.replace(/<annotation[\s\S]*?<\/annotation>/g, ""), /\\mathbf/);
    assert.doesNotMatch(render(normalizeDisplayMath("\\$5 and \\$6"), plugins), /katex/);
    const amounts = render(normalizeDisplayMath("配置 $\\$13,000$（门槛 $\\$6,500$），合计 $\\$25,000$；"), plugins);
    assert.equal(amounts.match(/class="katex"/g)?.length, 3);
    assert.doesNotMatch(amounts, /katex-error/);
    assert.equal(normalizeDisplayMath("$\\$5 到 $10"), "$\\$5 到 $10");
  });
  test(`${name}: bare URLs stop at CJK punctuation, not CJK paths or explicit links`, () => {
    const html = render("http://localhost:4321，或直接开", plugins);
    assert.match(html, /href="http:\/\/localhost:4321">http:\/\/localhost:4321<\/a>，或直接开/);
    for (const punctuation of ["。", "、", "！", "？", "：", "；", "）", "“", "—"]) {
      assert.match(render(`https://example.com/path${punctuation}说明`, plugins), /href="https:\/\/example.com\/path"/);
    }
    assert.match(decodeURI(render("https://example.com/中文路径", plugins)), /href="https:\/\/example.com\/中文路径"/);
    assert.match(decodeURI(render("[https://example.com/中文，路径](https://example.com/中文，路径)", plugins)), /href="https:\/\/example.com\/中文，路径"/);
    assert.match(decodeURI(render("<https://example.com/a，b>", plugins)), /href="https:\/\/example.com\/a，b"/);
    assert.doesNotMatch(render("`https://example.com/a，b`", plugins), /<a /);
  });
}
test("only user rendering keeps soft/hard/CR breaks without doubling hard breaks", () => {
  for (const text of ["first\nsecond", "first\rsecond", "first\r\nsecond", "first  \nsecond", "first\\\nsecond"]) {
    assert.equal(render(text, markdownUserRemarkPlugins), "<p>first<br/>second</p>");
  }
  assert.match(render("1. question\nA. option\nB. option", markdownUserRemarkPlugins), /question<br\/>A\. option<br\/>B\. option/);
  assert.equal(render("first\nsecond", markdownRemarkPlugins), "<p>first\nsecond</p>");
  for (const text of ["`first\nsecond`", "```\nfirst\nsecond\n```", "$x\ny$"]) {
    assert.equal(render(text, markdownUserRemarkPlugins), render(text, markdownRemarkPlugins), text);
  }
});
test("raw HTML with lone low surrogates renders", () => {
  const html = render("<b>x</b>\n\n<div>\udc00\udc00 y</div>\n\n<i title='\udc00\udc00'>z</i>", markdownRemarkPlugins);
  assert.match(html, /<b>x<\/b>[^]*<div>\ufffd\ufffd y<\/div>[^]*z<\/i>/);
});
test("user HTML is literal text, while assistant HTML still renders", () => {
  for (const tag of ['<Component v-model="columns" />', '<img src=x onerror=alert(1)>', '<!-- note -->']) {
    const escaped = renderToStaticMarkup(React.createElement("p", null, tag));
    assert.equal(render(tag, markdownUserRemarkPlugins), escaped);
    assert.match(render(`> ${tag}`, markdownUserRemarkPlugins), /<blockquote>\n<p>&lt;/);
  }
  for (const tag of ["pre", "textarea", "title", "script", "style", "div"]) {
    assert.equal(render(`<${tag}>first\nsecond</${tag}>`, markdownUserRemarkPlugins), `<p>&lt;${tag}&gt;first<br/>second&lt;/${tag}&gt;</p>`);
  }
  const mixed = render('**bold** <kbd>Ctrl</kbd>\n*<u>next</u>* [link](https://example.com) `<b>`', markdownUserRemarkPlugins);
  assert.match(mixed, /<strong>bold<\/strong> &lt;kbd&gt;Ctrl&lt;\/kbd&gt;<br\/><em>&lt;u&gt;next&lt;\/u&gt;<\/em>/);
  assert.match(mixed, /<a href="https:\/\/example.com">link<\/a> <code>&lt;b&gt;<\/code>/);
  assert.equal(render("<kbd>Ctrl</kbd>", markdownRemarkPlugins), "<p><kbd>Ctrl</kbd></p>");
});
}

// markdown-blocks
const { parseStreamingFence, streamingCodePieces, splitMarkdownBlocks } = await jiti.import("./markdown-blocks.ts");

const processor = unified().use(remarkParse).use(remarkGfm).use(remarkMath).use(remarkRehype, { allowDangerousHtml: true });

function strip(node) {
  if (Array.isArray(node)) return node.map(strip);
  if (!node || typeof node !== "object") return node;
  return Object.fromEntries(Object.entries(node).filter(([key]) => key !== "position").map(([key, value]) => [key, strip(value)]));
}

// The rendered blocks, ignoring the "\n" text nodes remark-rehype puts between them.
function render(markdown) {
  const tree = processor.runSync(processor.parse(markdown));
  return strip(tree.children.filter((node) => !(node.type === "text" && /^\s*$/.test(node.value))));
}

function renderSplit(markdown) { return splitMarkdownBlocks(markdown).flatMap(render); }

const DOCUMENT = [
  "## 渲染性能",
  "",
  "浏览器每帧大约有 16ms，`requestAnimationFrame` 里只做读取。",
  "",
  "1. 第一步",
  "",
  "2. 第二步，松散列表",
  "   继续这一项",
  "",
  "   第二段，缩进",
  "",
  "- tight",
  "- list",
  "",
  "```ts",
  "const a = 1;",
  "",
  "",
  "const b = 2;",
  "```",
  "",
  "| 指标 | 值 |",
  "| --- | --- |",
  "| FPS | 60 |",
  "",
  "$$",
  "a + b",
  "",
  "c",
  "$$",
  "",
  "    indented code",
  "",
  "    more indented code",
  "",
  "> quote",
  "",
  "> another quote",
  "",
  "~~~",
  "tilde fence",
  "",
  "```",
  "~~~",
  "",
  "Text with `$$` in code and a trailing paragraph.",
  "",
  "Final paragraph **bold**.",
].join("\n");

test("fence-looking code with trailing text never closes a fence", () => {
  for (const marker of ["```", "~~~"]) {
    const markdown = `${marker}text\n${marker}still code\n\ninside\n\n${marker}\n\nafter`;
    const blocks = splitMarkdownBlocks(markdown);
    assert.equal(blocks.length, 2);
    assert.deepEqual(renderSplit(markdown), render(markdown));
    assert.ok(blocks[0].includes("inside"));
  }
});

test("reference links, images and footnotes keep their definitions across blank lines", () => {
  for (const [reference, definition] of [
    ["[link][label]", "[label]: https://example.com"],
    ["[link][label]", "> [label]: https://example.com"],
    ["![image][label]", "   [label]: image.png"],
    ["a footnote[^x]", "[^x]: Footnote text"],
  ]) {
    const markdown = `${reference}\n\nOther paragraph\n\n${definition}\n`;
    assert.deepEqual(splitMarkdownBlocks(markdown), [markdown]);
    assert.deepEqual(renderSplit(markdown), render(markdown));
  }
});

test("code and arbitrary ]: substrings do not disable streaming splits", () => {
  for (const code of ["items[1:]:", "[label]: not a definition"]) {
    const markdown = `Intro\n\n\`\`\`python\n${code}\n\`\`\`\n\nAfter`;
    assert.equal(splitMarkdownBlocks(markdown).length, 3);
  }
  assert.equal(splitMarkdownBlocks("items[1:]:\n\nAfter").length, 2);
  assert.equal(splitMarkdownBlocks("    [label]: indented code\n\nAfter").length, 2);
});

test("quoted fences keep math, tags and definitions out of streaming prose", () => {
  for (const code of [
    "> ```ts\n> Promise<string>\n> [key]: value\n> echo $$\n> ```",
    "> ~~~md\n> > ~~~\n> echo $$\n>~~~",
    "> - ```md\n>   > echo $$\n>\n>   Promise<string>\n>   ```",
    "- > ~~~sh\n  > echo $$\n  > ~~~",
    "> > ~~~sh\n>> echo $$\n> outside",
    "> ```ts\n> Promise<string>",
    "> ```sh\r\n> echo $$\r\n> ```\r",
  ]) {
    const markdown = code + "\n\n$$\na + b\n\nc\n$$\n\nDone.";
    assert.equal(splitMarkdownBlocks(markdown).length, 3, markdown);
    for (let end = 1; end <= markdown.length; end++) {
      const prefix = markdown.slice(0, end);
      assert.deepEqual(renderSplit(prefix), render(prefix), prefix);
    }
  }
});

test("the blocks join back to the input", () => {
  for (const markdown of [DOCUMENT, "", "one", "a\n\nb\n", "a\r\n\r\nb", "\n\n\nx\n\n"]) {
    assert.equal(splitMarkdownBlocks(markdown).join(""), markdown);
  }
});

test("splits only where the next block cannot continue the previous one", () => {
  const blocks = splitMarkdownBlocks(DOCUMENT);
  assert.ok(blocks.length >= 8, `expected several blocks, got ${blocks.length}`);
  assert.ok(blocks.some((block) => block.startsWith("```ts") && block.includes("const b = 2;")), "a fence stays whole");
  assert.ok(blocks.some((block) => block.includes("1. 第一步") && block.includes("第二段，缩进")), "a loose list stays whole");
  assert.ok(blocks.some((block) => block.startsWith("$$") && block.includes("c\n$$")), "display math stays whole");
});

test("every streamed prefix renders the same split as whole", () => {
  for (let end = 1; end <= DOCUMENT.length; end++) {
    const prefix = DOCUMENT.slice(0, end);
    assert.deepEqual(renderSplit(prefix), render(prefix), `prefix of ${end} characters:\n${prefix}`);
  }
});

test("plain streaming fences match the Markdown parser for every prefix", () => {
  const documents = [DOCUMENT];
  for (const marker of ["```", "````", "~~~"]) {
    for (const info of ["", "js", "Python title=demo", "c\\+\\+", "a&amp;b", "math", "mermaid", "svg"]) {
      for (const body of ["", "x", "x\n", "x\n\n", "\n\nx", "  x\n```\ny", "~~~\nitem"]) {
        documents.push(`${marker}${info}\n${body}\n${marker}\n\n`);
      }
    }
  }
  let hits = 0;
  for (const document of documents) {
    for (let end = 1; end <= document.length; end++) {
      const markdown = document.slice(0, end);
      for (const block of splitMarkdownBlocks(markdown)) {
        const fence = parseStreamingFence(block);
        if (!fence) continue;
        hits++;
        const nodes = render(block);
        assert.equal(nodes.length, 1, block);
        assert.equal(nodes[0].tagName, "pre", block);
        const code = nodes[0].children[0];
        const lang = (code.properties.className?.[0] ?? "").replace("language-", "").toLowerCase();
        assert.deepEqual(fence, { lang, code: (code.children[0]?.value ?? "").replace(/\n$/, "") }, block);
      }
    }
  }
  assert.ok(hits > 1000);
});

test("complex or ambiguous fences always take the normal parser", () => {
  for (const block of ["```math\nx\n```", "```mermaid\ngraph TD", "```svg\n<svg/>",
    " ```js\nx\n```", "```js\nx\n```\ntext after", "text\n```js\nx",
    "```js\r\nx\r\n```", "```c\\+\\+\nx", "```a&amp;b\nx", "```js `meta`\nx"]) {
    assert.equal(parseStreamingFence(block), null, block);
  }
  assert.deepEqual(parseStreamingFence("```js\nx\n\n```"), { lang: "js", code: "x\n" });
});

test("64-line code pieces keep their prefix stable while appending and reset on edits", () => {
  const code = Array.from({ length: 200 }, (_, i) => `中💡 line ${i}`).join("\n");
  let previous;
  for (let end = 0; end <= code.length; end++) {
    const text = code.slice(0, end);
    const pieces = streamingCodePieces(text, previous);
    assert.deepEqual(pieces.frozen.slice(0, previous?.frozen.length ?? 0), previous?.frozen ?? []);
    assert.equal([...pieces.frozen, text.slice(pieces.offset)].join("\n"), text);
    assert.ok(pieces.frozen.every((piece) => piece.split("\n").length === 64));
    previous = pieces;
  }
  const reset = streamingCodePieces("new code", previous);
  assert.deepEqual(reset.frozen, []);
  assert.equal(reset.offset, 0);
});

test("raw HTML stops the splitting", () => {
  const details = "Intro\n\n<details>\n<summary>more</summary>\n\nhidden\n\n</details>\n\nAfter";
  assert.deepEqual(splitMarkdownBlocks(details), ["Intro\n\n", "<details>\n<summary>more</summary>\n\nhidden\n\n</details>\n\nAfter"]);
  const inline = "Hello <b>world\n\nmore</b>\n\nlast";
  assert.deepEqual(splitMarkdownBlocks(inline), [inline]);
});

// Chat has no front matter (#2011): a leading `---` block is a rule and blocks.
test("a reply opening with a rule splits like any other", () => {
  for (const markdown of ["---\n\n## Hidden\n\ntext\n\n---\n\nrest", "---\ntitle: x\n\nother: y\n---\n\nBody"]) {
    assert.ok(splitMarkdownBlocks(markdown).length > 1);
    for (let end = 1; end <= markdown.length; end++) {
      const prefix = markdown.slice(0, end);
      assert.deepEqual(renderSplit(prefix), render(prefix), prefix);
    }
  }
});

test("a triple-backtick code span opens no fence, and one on a list marker's line does", () => {
  assert.deepEqual(splitMarkdownBlocks("```npm test``` runs it.\n\nNext.\n\nLast."), ["```npm test``` runs it.\n\n", "Next.\n\n", "Last."]);
  const item = "- ```js\n  a();\n\n  b();\n  ```\n\n";
  assert.deepEqual(splitMarkdownBlocks(`${item}Next.\n\nLast.`), [item, "Next.\n\n", "Last."]);
  const unclosed = "10. ```js\n    a();\n\n";
  assert.deepEqual(splitMarkdownBlocks(`${unclosed}Next.\n\nLast.`), [unclosed, "Next.\n\n", "Last."]);
});

test("a long line of spaced list markers is read in linear time everywhere", async () => {
  const { normalizeDisplayMath } = await jiti.import("./markdown.ts");
  const line = `${"*   ".repeat(2_000)}x`;
  const started = performance.now();
  assert.deepEqual(splitMarkdownBlocks(`${line}\n\nNext.`), [`${line}\n\n`, "Next."]);
  assert.equal(normalizeDisplayMath(`${line}\n\nThen \\(c\\)`), `${line}\n\nThen $c$`);
  const value = `${line}\n- one`;
  assert.equal(getMarkdownListContinuation(value, value.length, value.length)?.text, "\n- ");
  assert.ok(performance.now() - started < 500);
});

test("blank lines in deeply nested list fences scan in linear time", async () => {
  const { createFenceScanner } = await jiti.import("./code-fence.ts");
  const markdown = "- ".repeat(4000) + "~~~" + "\n".repeat(4000);
  const scan = createFenceScanner();
  const started = performance.now();
  const roles = markdown.split("\n").map(scan);
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 50, `fence scanner: ${elapsed} ms`);
  assert.equal(roles[0], "open");
  assert.ok(roles.slice(1).every(role => role === "code"));
  assert.equal(scan("  ".repeat(4000) + "~~~"), "close");
});

test("blank lines keep nested lists up to the first missing blockquote marker", async () => {
  const { createFenceScanner } = await jiti.import("./code-fence.ts");
  const scan = createFenceScanner();
  assert.equal(scan("> - - > - - ~~~"), "open");
  assert.equal(scan(">     > \t \r"), "code");
  assert.equal(scan(">     >     ~~~"), "close");
  assert.equal(scan(">     >     ~~~"), "open");
  assert.equal(scan("> \t \r"), "outside");
  assert.equal(scan(">     ~~~"), "open");
  assert.equal(scan(""), "outside");
});

test("a long backtick run with a later backtick is read in linear time and opens no fence", async () => {
  const { createFenceScanner } = await jiti.import("./code-fence.ts");
  const { hideIncompleteStreamingLink, normalizeDisplayMath } = await jiti.import("./markdown.ts");
  const run = "`".repeat(80_000);
  const line = `${run}a\``;
  const quick = (name, check) => {
    const started = performance.now();
    check();
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 50, `${name}: ${elapsed} ms`);
  };
  for (const text of [line, `- ${line}`, `> - > ${line}`]) {
    quick("fence opener", () => assert.equal(createFenceScanner()(text), "outside"));
    quick("splitMarkdownBlocks", () => assert.deepEqual(splitMarkdownBlocks(`${text}\n\nNext.`), [`${text}\n\n`, "Next."]));
    quick("normalizeDisplayMath", () => assert.equal(normalizeDisplayMath(`${text}\n\nThen \\(c\\)`), `${text}\n\nThen $c$`));
    const value = `${text}\n- one`;
    quick("list continuation", () => assert.equal(getMarkdownListContinuation(value, value.length, value.length)?.text, "\n- "));
  }
  for (const marker of [run, "~".repeat(80_000)]) {
    quick("whole marker", () => {
      const scan = createFenceScanner();
      assert.equal(scan("- " + marker + "js"), "open");
      assert.equal(scan("  " + marker.slice(1)), "code");
      assert.equal(scan("  " + marker), "close");
      assert.equal(parseStreamingFence(marker + "js`"), null);
      const example = marker + "js\n[doc](";
      assert.equal(hideIncompleteStreamingLink(example), example);
    });
  }
});

// markdown-list-continuation
const newline = (text) => {
  const caret = text.indexOf("|");
  const value = text.replace("|", "");
  const edit = getMarkdownListContinuation(value, caret, caret);
  return edit && value.slice(0, edit.start) + edit.text + "|" + value.slice(edit.end);
};

test("continues bullets, ordered/CJK items and unchecked tasks with indentation", () => {
  for (const [input, expected] of [
    ["- item|", "- item\n- |"], ["* item|", "* item\n* |"], ["+ item|", "+ item\n+ |"],
    ["9. item|", "9. item\n10. |"], ["01) item|", "01) item\n02) |"],
    ["1、第一项|", "1、第一项\n2、|"], ["1、 第一项|", "1、 第一项\n2、 |"],
    ["- [x] done|", "- [x] done\n- [ ] |"], ["1. [X] done|", "1. [X] done\n2. [ ] |"],
    ["parent\n   - child|", "parent\n   - child\n   - |"], ["1. first|second", "1. first\n2. |second"],
    ["- a\n- [ ] |", "- a\n|"], ["- a\n- [ ]|", "- a\n|"],
  ]) assert.equal(newline(input), expected, input);
});

test("Enter respects list and quote fences and the end of their containers", () => {
  for (const input of ["- ```sh|", "1. ~~~|", "- > ~~~|", "1. ~~~\n   2. example|",
    "10. Run:\n    ```sh\n    - flag|", "1. a\n   - b\n     ```\n     - flag|", "- step:\n  ~~~\n\t- flag|"]) {
    assert.equal(newline(input), null, input);
  }
  for (const prefix of ["- step:\n  ```sh\n  text\n\n", "> ```\n> - x\n", "- > ~~~\n  > text\n", "    ```\n"]) {
    assert.equal(newline(prefix + "- real|"), prefix + "- real\n- |");
  }
  assert.equal(newline("- ```npm test``` runs it|"), "- ```npm test``` runs it\n- |");
});

test("leaves selections, fences, thematic breaks and non-list text unchanged", () => {
  for (const input of ["plain|", "-no space|", "1.5 meters|", "2020、2021年|", "---|", "* * *|", "- - -|", "|1. item", "1.| item", "```\n- code|", "~~~md\n1. code|", "````\n```\n- code|"]) {
    assert.equal(newline(input), null, input);
  }
  assert.equal(newline("```\ncode\n```\n- list|"), "```\ncode\n```\n- list\n- |");
  assert.equal(newline("```npm test``` runs these:\n- one|"), "```npm test``` runs these:\n- one\n- |");
  assert.equal(newline("- ```js\n  - code|"), null);
  assert.equal(newline("- ```js\n  code\n  ```\n- two|"), "- ```js\n  code\n  ```\n- two\n- |");
  assert.equal(newline("- ```js\n  code\n- two|"), "- ```js\n  code\n- two\n- |");
  assert.equal(getMarkdownListContinuation("- selected", 2, 10), null);
});

// highlight-queue
const uncachedJiti = makeJiti(import.meta.url, { moduleCache: false });
const { takeHighlightBudget, waitForHighlight } = await uncachedJiti.import("./highlight-queue.ts");

test("highlight budget spans render tasks and resets at idle", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  assert.equal(takeHighlightBudget(1_500), true);
  assert.equal(takeHighlightBudget(1_000), false);
  assert.equal(takeHighlightBudget(400), true);
  t.mock.timers.tick(5);
  assert.equal(takeHighlightBudget(1_000), false);
  t.mock.timers.tick(50);
  assert.equal(takeHighlightBudget(1_900), true);
  t.mock.timers.runAll();
});

async function until(condition) {
  for (let waited = 0; !condition(); waited += 5) {
    if (waited > 2_000) throw new Error("timed out");
    await delay(5);
  }
}

test("waiting fences get their colors one per slice, newest first, and a cancel drops one", async () => {
  const shown = [];
  waitForHighlight(() => shown.push("top"));
  const cancel = waitForHighlight(() => shown.push("middle"));
  waitForHighlight(() => shown.push("bottom"));
  cancel();
  assert.deepEqual(shown, []);
  await until(() => shown.length > 0);
  assert.deepEqual(shown, ["bottom"]);
  await until(() => shown.length > 1);
  assert.deepEqual(shown, ["bottom", "top"]);
  await delay(120);
  assert.deepEqual(shown, ["bottom", "top"]);
});

// plantuml
const { plantUmlSvgUrl } = await jiti.import("./plantuml.ts");
const endpoint = "https://www.plantuml.com/plantuml/svg/";
const example = "@startuml\nA -> B\n@enduml";

test("PlantUML URLs match the published example and the upstream encoder", async () => {
  // https://plantuml.com/text-encoding
  assert.equal(await plantUmlSvgUrl("Bob -> Alice : hello"), endpoint + "SyfFKj2rKt3CoKnELR1Io4ZDoSa70000");
  assert.equal(await plantUmlSvgUrl(example), endpoint + "SoWkIImgAStDuN9KqBLJSE9oICrBAStD0G00");
  const source = "@startuml\n用户 -> 系统: 登录 ✓\n@enduml";
  const url = await plantUmlSvgUrl(source);
  const base64 = url.slice(endpoint.length).replace(/./g, (char) => (
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"["0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz-_".indexOf(char)]
  ));
  assert.equal(inflateRawSync(Buffer.from(base64, "base64")).toString("utf8"), source);
  assert.equal(await plantUmlSvgUrl(randomBytes(7000).toString("hex")), null);
});

async function withCompressionStream(value, run) {
  const original = globalThis.CompressionStream;
  globalThis.CompressionStream = value;
  try { await run(); }
  finally { globalThis.CompressionStream = original; }
}

test("hex fallback uses UTF-8 and refuses an oversized full URL", async () => {
  for (const CompressionStream of [undefined, class { constructor() { throw new TypeError("unsupported format"); } }]) {
    await withCompressionStream(CompressionStream, async () => {
      assert.equal(await plantUmlSvgUrl("A -> 乙\n"), endpoint + "~h41202d3e20e4b9990a");
      const fits = "a".repeat(Math.floor((6000 - endpoint.length - 2) / 2));
      assert.ok(await plantUmlSvgUrl(fits));
      assert.equal(await plantUmlSvgUrl(fits + "a"), null);
    });
  }
});

test("unexpected compression failures reject instead of switching to hex", async () => {
  class BrokenCompressionStream extends TransformStream {
    constructor(format) {
      assert.equal(format, "deflate-raw");
      super({ transform() { throw new Error("compression failed"); } });
    }
  }
  await withCompressionStream(BrokenCompressionStream, () => assert.rejects(plantUmlSvgUrl(example), /compression failed/));
});

// prism-languages
const { loadPrismLanguage, loadPrismLanguages, prismLanguageReady, prismLanguagesReady } = await jiti.import("./prism-languages.ts");
const { PRISM_LANGUAGE_MODULES } = await jiti.import("./prism-language-table.ts");

test("one language loads into the PrismLight core, with aliases and only its dependencies", async () => {
  assert.equal(prismLanguageReady("typescript"), false);
  assert.equal(prismLanguageReady("javascript"), false);
  const first = loadPrismLanguage("TS");
  assert.equal(loadPrismLanguage("typescript"), first, "aliases share the same in-flight load");
  assert.equal(prismLanguageReady("ts"), false);
  await first;

  for (const name of ["typescript", "ts", "javascript", "js"]) {
    assert.equal(refractor.registered(name), true, name);
    assert.equal(prismLanguageReady(name), true, name);
  }
  assert.equal(prismLanguageReady("Ts"), true);
  assert.equal(refractor.registered("python"), false);
  assert.equal(prismLanguageReady("python"), false);
  const tree = refractor.highlight("const a: number = 1;", "ts");
  assert.ok(tree.children.some((node) => node.type === "element"), "ts is tokenized");
});

test("empty, unknown and inherited names are ready without a load", async () => {
  for (const name of [undefined, "", "text", "not-a-grammar", "constructor", "__proto__", "toString"]) {
    assert.equal(prismLanguageReady(name), true, name);
    await loadPrismLanguage(name);
  }
});

test("a batch waits only for its requested languages, including extension-only modules", async () => {
  const langs = ["sh", "bash", "js-extras", "text"];
  assert.equal(prismLanguagesReady(langs), false);
  await loadPrismLanguages(langs);
  assert.equal(prismLanguagesReady(langs), true);
  assert.equal(refractor.registered("sh"), true);
  assert.equal(refractor.registered("js-extras"), false, "it extends JavaScript without naming a new grammar");
  assert.equal(refractor.registered("python"), false);
});

test("HTML highlights embedded script and style blocks even when JS/CSS loaded first", async () => {
  // javascript was already registered by the earlier TypeScript test; load css first too.
  await loadPrismLanguage("css");
  assert.equal(refractor.registered("javascript"), true);
  assert.equal(refractor.registered("css"), true);
  assert.equal(prismLanguageReady("html"), false);
  await loadPrismLanguage("html");
  assert.equal(prismLanguageReady("html"), true);

  const tree = refractor.highlight("<style>body { color: red; }</style><script>const a = 1;</script>", "html");
  const hasClass = (node, cls) => {
    if (node.type === "element" && node.properties?.className?.includes(cls)) return true;
    return Array.isArray(node.children) && node.children.some((child) => hasClass(child, cls));
  };
  assert.ok(hasClass(tree, "keyword"), "embedded JS inside <script> is tokenized");
  assert.ok(hasClass(tree, "property"), "embedded CSS inside <style> is tokenized");
});

test("a failed load can be retried", async (t) => {
  const load = PRISM_LANGUAGE_MODULES.python;
  const loader = t.mock.method(PRISM_LANGUAGE_MODULES, "python", () => Promise.reject(new Error("chunk unavailable")));
  await assert.rejects(loadPrismLanguage("py"), /chunk unavailable/);
  assert.equal(prismLanguageReady("python"), false);
  loader.mock.restore();
  assert.equal(PRISM_LANGUAGE_MODULES.python, load);
  await loadPrismLanguage("python");
  assert.equal(prismLanguageReady("py"), true);
});

test("the lazy import and alias tables match every installed refractor language module", () => {
  execFileSync(process.execPath, ["--input-type=module", "--eval", `
    import assert from "node:assert/strict";
    import { readdirSync } from "node:fs";
    import { createJiti } from "jiti";
    const { PRISM_LANGUAGE_MODULES, PRISM_LANGUAGE_ALIASES } =
      await createJiti(import.meta.url).import("./lib/prism-language-table.ts");

    const dir = new URL("../lang/", import.meta.resolve("refractor/core"));
    const names = readdirSync(dir).filter((file) => file.endsWith(".js")).map((file) => file.slice(0, -3)).sort();
    assert.deepEqual(Object.keys(PRISM_LANGUAGE_MODULES).sort(), names);
    const aliases = {};
    for (const name of names) {
      const { default: syntax } = await import(new URL(name + ".js", dir));
      assert.equal(syntax.displayName, name);
      assert.equal((await PRISM_LANGUAGE_MODULES[name]()).default, syntax, name);
      for (const alias of syntax.aliases ?? []) {
        assert.ok(!Object.hasOwn(aliases, alias) && !Object.hasOwn(PRISM_LANGUAGE_MODULES, alias), alias);
        aliases[alias] = name;
      }
    }
    assert.deepEqual(PRISM_LANGUAGE_ALIASES, aliases);
  `], { cwd: new URL("../", import.meta.url) });
});

// markdown-plain-text & latex-plain-text
const { latexToPlainText } = await jiti.import("./latex-plain-text.ts");
const { markdownToPlainText } = await jiti.import("./markdown-plain-text.ts");

test("markdownToPlainText strips syntax noise, formats lists, and drops tables completely", () => {
  const input = [
    "---",
    "title: ignored",
    "---",
    "",
    "# 项目结论",
    "",
    "**第一，节奏对了。**这里有 `inline`、*斜体*、~~删除~~，区间 5~7 天，价格 $50。",
    "",
    "1. 第一步",
    "   - 子项 A",
    "   - 子项 B",
    "2. 第二步",
    "",
    "| 指标 | 数值 |",
    "| --- | --- |",
    "| QPS | 1200 |",
    "| P99 | 35ms |",
    "",
    "---",
    "",
    "> 提示：查看 [文档](https://example.com/docs) 与 [本地文件](file:///Users/a/b.ts) 或 [示例](https://example.com/docs)。",
    "",
    "- [x] 已完成",
    "- [ ] 待办",
    "",
    "```ts",
    "const x = 1;",
    "```",
  ].join("\n");

  assert.equal(
    markdownToPlainText(input),
    [
      // Chat has no front matter (#2011): the copy keeps the text the reply shows.
      "title: ignored",
      "",
      "项目结论",
      "",
      "第一，节奏对了。这里有 inline、斜体、删除，区间 5~7 天，价格 $50。",
      "",
      "1. 第一步",
      "  - 子项 A",
      "  - 子项 B",
      "2. 第二步",
      "",
      "提示：查看 文档 (https://example.com/docs) 与 本地文件 或 示例 (https://example.com/docs)。",
      "",
      "[x] 已完成",
      "[ ] 待办",
      "",
      "const x = 1;",
    ].join("\n"),
  );
});

test("markdownToPlainText handles nested bullets, math, reference links, and table-only list items", () => {
  const input = [
    "- 顶层一",
    "  - 嵌套一",
    "  - 嵌套二",
    "- 顶层二",
    "",
    "1. 前项",
    "2.",
    "   | A | B |",
    "   | - | - |",
    "   | 1 | 2 |",
    "3. 后项",
    "",
    "公式 $x + y = 1$ 与链接 [官网][home] 以及 <https://example.com> 和 www.example.com。",
    "",
    "[home]: https://example.com/home",
  ].join("\n");

  assert.equal(
    markdownToPlainText(input),
    [
      "• 顶层一",
      "  - 嵌套一",
      "  - 嵌套二",
      "• 顶层二",
      "",
      "1. 前项",
      "2. 后项",
      "",
      "公式 x + y = 1 与链接 官网 (https://example.com/home) 以及 https://example.com 和 www.example.com。",
    ].join("\n"),
  );
});

test("markdownToPlainText returns empty string for blank or table-only markdown", () => {
  assert.equal(markdownToPlainText("   \n\n  "), "");
  assert.equal(markdownToPlainText("| A | B |\n| - | - |\n| 1 | 2 |"), "");
});

test("latexToPlainText converts common variables, scripts, symbols, fractions, and display equations", () => {
  assert.equal(latexToPlainText("-0.42\\%"), "-0.42%");
  assert.equal(latexToPlainText("12.5\\,\\%"), "12.5%");
  assert.equal(latexToPlainText("+0.088R"), "+0.088R");
  assert.equal(latexToPlainText("t = 2.1"), "t = 2.1");
  assert.equal(latexToPlainText("R_{t+1}"), "Rₜ₊₁");
  assert.equal(latexToPlainText("x^2 + y_i - 10^{-3}"), "x² + yᵢ - 10⁻³");
  assert.equal(latexToPlainText("V_{\\text{max}} + a_{i,j} + \\text{net\\_profit}"), "V_max + a_(i,j) + net_profit");
  assert.equal(latexToPlainText("\\frac{R_{t+1} - R_t}{R_t} \\le \\alpha \\times \\sqrt{252}"), "(Rₜ₊₁ - Rₜ)/Rₜ ≤ α × √252");
  assert.equal(latexToPlainText("\\frac{1}{2} + \\sqrt{x + 1} + 90^\\circ"), "1/2 + √(x + 1) + 90°");
  assert.equal(latexToPlainText("\\left\\{1, 2, 3\\right\\} \\subset \\mathbb{R}"), "{1, 2, 3} ⊂ R");
  assert.equal(latexToPlainText("\\hat{y}_i \\approx \\bar{x} \\pm 1.96\\sigma"), "y\u0302ᵢ ≈ x\u0304 ± 1.96σ");
  assert.equal(latexToPlainText("\\|x\\|_2 + \\ln\\left(x\\right) + \\binom{n}{k}"), "‖x‖₂ + ln(x) + C(n, k)");
  assert.equal(latexToPlainText("\\underset{x}{\\arg\\max} f(x)"), "arg maxₓ f(x)");
  assert.equal(
    latexToPlainText("\\begin{cases} x & x > 0 \\\\ -x & x \\le 0 \\end{cases}", { display: true }),
    "x, x > 0\n-x, x ≤ 0",
  );
  assert.equal(
    latexToPlainText("\\begin{bmatrix} 1 & 2 \\\\ 3 & 4 \\end{bmatrix}", { display: true }),
    "1, 2\n3, 4",
  );
  assert.equal(
    latexToPlainText("\\begin{aligned} R_{t+1} &= \\alpha + \\beta x^2 \\\\ &\\approx -0.42\\% \\end{aligned}", { display: true }),
    "Rₜ₊₁ = α + β x²\n≈ -0.42%",
  );
  assert.equal(
    markdownToPlainText("收益为 $-0.42\\%$，预期 $R_{t+1} = \\alpha + \\beta x^2$。\n\n$$\\text{夏普} = \\frac{R_p - R_f}{\\sigma_p}$$"),
    "收益为 -0.42%，预期 Rₜ₊₁ = α + β x²。\n\n夏普 = (Rₚ - R_f)/σₚ",
  );
});
