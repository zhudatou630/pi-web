import assert from "node:assert/strict";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { jitiJsx } from "../lib/__fixtures__/test-helpers.mjs";

const { ToolDefinitionsPanel, visibleToolDefinitions } = await jitiJsx.import("@/components/ToolDefinitionsPanel.tsx");

test("renders only active declarations and opens their details", () => {
  const tool = { name: "codemode", active: true, description: "One. Two." };
  const activeTools = visibleToolDefinitions([{ name: "read", active: true, declarationHidden: true }, tool, { name: "disabled", active: false }]);
  assert.deepEqual(activeTools, [tool]);
  const clicks = [];
  const tree = ToolDefinitionsPanel({ loading: false, translate: key => key, browser: { activeTools, selectedTool: tool, pane: "detail", select: name => clicks.push(name) } });
  tree.props.children[0].props.children.props.children[0].props.onClick();
  assert.deepEqual(clicks, ["codemode"]);
  const html = renderToStaticMarkup(tree);
  assert.match(html, /<nav[^>]+aria-label="tools.title"/);
  assert.match(html, /aria-pressed="true"/);
  assert.match(html, /<section[^>]+aria-label="tools.details"/);
  assert.match(html, /<h3[^>]*>codemode<\/h3>/);
});
