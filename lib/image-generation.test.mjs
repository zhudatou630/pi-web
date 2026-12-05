import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";

// === image-generation.test.mjs ===
{
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4AWLSyF/8HwAAAP//Cphv1wAAAAZJREFUAwAEQQI8VQEFywAAAABJRU5ErkJggg==", "base64");
const jiti = createJiti(import.meta.url);
const { createImageGenerationExtension, HOST_IMAGE_EXTENSION_PATH, reservePiWebImageTool } = await jiti.import("./image-generation-extension.ts");
const { getImageGenerationResult, IMAGE_CUSTOM_MODEL_PRESETS, imageConnectionTransport, imageDisplayRatio, imagePixelRatio, imageToolDisplayKind, splitImageMentions, imageRatioKind, xaiAspectRatio } = await jiti.import("./image-generation.ts");
const { executeImageGeneration } = await jiti.import("./image-generation-runtime.ts");
const { buildCodexImageBody, codexImageSize, extractCodexAccountId, resolveCodexImagesUrl } = await jiti.import("./image-generation-codex.ts");
const { antigravityAspectRatio, antigravityImageSize, buildAntigravityImageBody, geminiImageUrl } = await jiti.import("./image-generation-antigravity.ts");
const { buildOpenAIImagesBody, resolveOpenAIImagesUrl } = await jiti.import("./image-generation-openai-images.ts");

function fakeCodexToken(accountId = "acct-1") {
  const header = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: accountId } })).toString("base64url");
  return `${header}.${payload}.sig`;
}

async function captureTool(agentDir) {
  let tool;
  await createImageGenerationExtension(agentDir, { hasAuth: () => true }).factory({ registerTool(value) { tool = value; } });
  return tool;
}

async function captureToolWithoutAuth(agentDir) {
  let tool;
  await createImageGenerationExtension(agentDir).factory({ registerTool(value) { tool = value; } });
  return tool;
}

function imageConfig(connection = {}) {
  return { connections: { studio: {
    provider: "xai",
    model: "grok-imagine-image-2.0",
    capabilities: { editing: true, sizes: ["auto", "1:1", "2:3", "16:9"], resolutions: ["1k", "2k"], qualities: ["medium"] },
    ...connection,
  } } };
}

function requestBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    request.once("end", () => resolve(Buffer.concat(chunks)));
    request.once("error", reject);
  });
}

test("image mentions render and tool calls are labelled by their reference images", () => {
  assert.deepEqual(splitImageMentions("@.pi/generated-images/image.jpg 改姿势"), [
    { type: "mention", path: ".pi/generated-images/image.jpg" },
    { type: "text", value: " 改姿势" },
  ]);
  assert.equal(imageToolDisplayKind("generate_image", { reference_images: ["a.jpg"] }), "edit");
  assert.equal(imageToolDisplayKind("generate_image", { reference_images: ["attachment:1"] }), "edit");
  assert.equal(imageToolDisplayKind("generate_image", { prompt: "a cat", reference_images: [] }), "generate");
  // Calls recorded before reference_images keep their labels.
  assert.equal(imageToolDisplayKind("generate_image", { target: "a.jpg" }), "edit");
  assert.equal(imageToolDisplayKind("generate_image", { new_image: true }), "generate");
  assert.equal(imageToolDisplayKind("read"), null);
});

test("image ratios are classified consistently for the UI and xAI", () => {
  assert.equal(xaiAspectRatio("1024x1024"), "1:1");
  assert.equal(xaiAspectRatio("1024x1536"), "2:3");
  assert.equal(xaiAspectRatio("1:1"), "1:1");
  assert.equal(xaiAspectRatio("auto"), "auto");
  assert.equal(xaiAspectRatio("9:16"), "9:16");
  assert.equal(xaiAspectRatio(), undefined);
  assert.equal(imageRatioKind("auto"), "auto");
  assert.equal(imageRatioKind("9:16"), "portrait");
  assert.equal(imageRatioKind("4:5"), "portrait");
  assert.equal(imageRatioKind("0:0"), null);
  assert.throws(() => xaiAspectRatio("0:0"), /Unsupported image size/);
  assert.equal(imagePixelRatio(1280, 720), "16:9");
  assert.equal(imagePixelRatio(1024, 1536), "2:3");
  assert.equal(imagePixelRatio(1254, 1254), "1:1");
  assert.equal(imageDisplayRatio(2752, 1536), "16:9");
  assert.equal(imageDisplayRatio(1672, 941), "16:9");
  assert.equal(imageDisplayRatio(1024, 1536), "2:3");
});

test("Codex image sizes map to documented pixel strings", () => {
  assert.equal(codexImageSize("auto"), "auto");
  assert.equal(codexImageSize("1:1"), "1024x1024");
  assert.equal(codexImageSize("16:9"), "1536x864");
  assert.equal(codexImageSize("9:16"), "864x1536");
  assert.equal(codexImageSize("4:3"), "1024x768");
  assert.equal(codexImageSize("3:4"), "768x1024");
  assert.equal(codexImageSize("3:2"), "1536x1024");
  assert.equal(codexImageSize("2:3"), "1024x1536");
  assert.equal(codexImageSize(), undefined);
  assert.throws(() => codexImageSize("0:0"), /Unsupported image size/);
  assert.equal(resolveCodexImagesUrl("https://chatgpt.com/backend-api", "generations"), "https://chatgpt.com/backend-api/codex/images/generations");
  assert.equal(resolveCodexImagesUrl("https://chatgpt.com/backend-api/codex", "edits"), "https://chatgpt.com/backend-api/codex/images/edits");
  assert.equal(extractCodexAccountId(fakeCodexToken("acct-9")), "acct-9");
  const generated = buildCodexImageBody("gpt-image-2.6-flare", "a square", [], "1:1", "medium");
  assert.deepEqual(generated, {
    prompt: "a square",
    model: "gpt-image-2.6-flare",
    size: "1024x1024",
    quality: "medium",
  });
  assert.equal("n" in generated, false);
  assert.equal("background" in generated, false);
  assert.equal("response_format" in generated, false);
  const edited = buildCodexImageBody("gpt-image-2.6-sunburst", "add a border", [{ bytes: PNG, mimeType: "image/png" }], "auto", "low");
  assert.deepEqual(edited.images, [{ image_url: `data:image/png;base64,${PNG.toString("base64")}` }]);
  assert.equal(edited.size, "auto");
});

test("image requests reject retired fields and conflicting source modes", async () => {
  const { parseImageGenerationRequest } = await jiti.import("./image-generation-runtime.ts");
  assert.throws(
    () => parseImageGenerationRequest({ prompt: "draw it", references: ["old.png"] }),
    /field references is not supported/,
  );
  assert.throws(
    () => parseImageGenerationRequest({ prompt: "draw it", target: "lookbook.png" }),
    /field target is not supported\. Supported fields: prompt, reference_images/,
  );
  assert.throws(() => parseImageGenerationRequest({ prompt: "draw it", reference_images: ["1.png", "2.png", "3.png", "4.png", "5.png", "6.png"] }), /At most 5 reference images/);
  assert.throws(() => parseImageGenerationRequest({ prompt: "draw it", reference_images: "a.png" }), /must be an array/);
  // [] is the explicit "new picture" the model must choose.
  assert.deepEqual(parseImageGenerationRequest({ prompt: "draw it", reference_images: [] }), { prompt: "draw it" });
});

test("a package generate_image is dropped whether or not the pi-web image tool is on", () => {
  const other = () => ({ path: "/pkg/pi-antigravity", tools: new Map([["generate_image", {}], ["antigravity_status", {}]]) });
  const host = { path: HOST_IMAGE_EXTENSION_PATH, tools: new Map([["generate_image", {}]]) };
  const withHost = reservePiWebImageTool({ extensions: [other(), host], errors: [] });
  assert.deepEqual([...withHost.extensions[0].tools.keys()], ["antigravity_status"]);
  assert.equal(withHost.extensions[1].tools.has("generate_image"), true);
  // Images off here (host registered nothing): the package tool must not fill the gap.
  const hostOff = { path: HOST_IMAGE_EXTENSION_PATH, tools: new Map() };
  const withoutHost = reservePiWebImageTool({ extensions: [other(), hostOff], errors: [] });
  assert.deepEqual([...withoutHost.extensions[0].tools.keys()], ["antigravity_status"]);
});

test("the extension stays absent until image generation is enabled", async () => {
  const agentDir = mkdtempSync(path.join(tmpdir(), "pi-image-agent-"));
  try {
    assert.equal(await captureTool(agentDir), undefined);
  } finally {
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("the host extension stays absent without a runnable image connection", async () => {
  const agentDir = mkdtempSync(path.join(tmpdir(), "pi-image-agent-"));
  try {
    mkdirSync(path.join(agentDir, "images"));
    writeFileSync(path.join(agentDir, "images", "settings.json"), JSON.stringify({ enabled: true }));
    assert.equal(await captureTool(agentDir), undefined);
  } finally {
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("the extension stays absent when the settings switch is off", async () => {
  const agentDir = mkdtempSync(path.join(tmpdir(), "pi-image-agent-"));
  try {
    writeFileSync(path.join(agentDir, "images.json"), JSON.stringify(imageConfig()));
    mkdirSync(path.join(agentDir, "images"));
    writeFileSync(path.join(agentDir, "images", "settings.json"), JSON.stringify({ enabled: false }));
    assert.equal(await captureTool(agentDir), undefined);
  } finally {
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("the extension loads built-in connections from settings without images.json", async () => {
  const agentDir = mkdtempSync(path.join(tmpdir(), "pi-image-agent-"));
  try {
    mkdirSync(path.join(agentDir, "images"));
    writeFileSync(path.join(agentDir, "images", "settings.json"), JSON.stringify({
      enabled: true,
      connections: { "grok-imagine": { enabled: true } },
    }));
    assert.ok(await captureTool(agentDir));
  } finally {
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("the host extension stays absent when enabled connections have no credentials", async () => {
  const agentDir = mkdtempSync(path.join(tmpdir(), "pi-image-agent-"));
  try {
    writeFileSync(path.join(agentDir, "images.json"), JSON.stringify({
      connections: {
        studio: { provider: "unconfigured-image-provider", model: "gpt-image-2.6-flare" },
      },
    }));
    assert.equal(await captureToolWithoutAuth(agentDir), undefined);
  } finally {
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("Antigravity image sizes map to aspectRatio and imageSize", () => {
  assert.equal(antigravityAspectRatio("auto"), undefined);
  assert.equal(antigravityAspectRatio("16:9"), "16:9");
  assert.equal(antigravityAspectRatio(), undefined);
  assert.throws(() => antigravityAspectRatio("21:9"), /Unsupported image size/);
  assert.equal(antigravityImageSize("1k"), "1K");
  assert.equal(antigravityImageSize("2k"), "2K");
  assert.throws(() => antigravityImageSize("4k"), /Unsupported image resolution/);
  const body = buildAntigravityImageBody("gemini-3.1-flash-image", "proj-1", "a square", "1:1", "2k");
  assert.equal(body.model, "gemini-3.1-flash-image");
  assert.equal(body.project, "proj-1");
  assert.deepEqual(body.request.generationConfig.imageConfig, { aspectRatio: "1:1", imageSize: "2K" });
  const auto = buildAntigravityImageBody("gemini-3.1-flash-image", "proj-1", "a square", "auto", "1k");
  assert.deepEqual(auto.request.generationConfig.imageConfig, { imageSize: "1K" });
  const edited = buildAntigravityImageBody("gemini-3.1-flash-image", "proj-1", "make it red", "16:9", "1k", [{ bytes: PNG, mimeType: "image/png" }, { bytes: PNG, mimeType: "image/jpeg" }]);
  assert.deepEqual(edited.request.contents[0].parts, [
    { text: "make it red" },
    { inlineData: { mimeType: "image/png", data: PNG.toString("base64") } },
    { inlineData: { mimeType: "image/jpeg", data: PNG.toString("base64") } },
  ]);
});

test("Gemini relay URL is the v1beta model stream endpoint", () => {
  assert.equal(
    geminiImageUrl("https://relay.example/antigravity/v1beta/", "gemini-3.1-flash-image"),
    "https://relay.example/antigravity/v1beta/models/gemini-3.1-flash-image:streamGenerateContent?alt=sse",
  );
  assert.throws(() => geminiImageUrl(undefined, "gemini-3.1-flash-image"), /No base URL/);
});

test("OpenAI Images URLs stay on the relay /images path", () => {
  assert.equal(resolveOpenAIImagesUrl("https://relay.example/v1", "generations"), "https://relay.example/v1/images/generations");
  assert.equal(resolveOpenAIImagesUrl("https://relay.example/v1/", "edits"), "https://relay.example/v1/images/edits");
  assert.equal(resolveOpenAIImagesUrl("https://relay.example/v1/images", "edits"), "https://relay.example/v1/images/edits");
  const generated = buildOpenAIImagesBody("gpt-image-2.6-flare", "a square", [], "1:1", "medium");
  assert.deepEqual(generated, {
    prompt: "a square",
    model: "gpt-image-2.6-flare",
    size: "1024x1024",
    quality: "medium",
  });
  assert.equal("n" in generated, false);
  assert.equal("response_format" in generated, false);
  const edited = buildOpenAIImagesBody("gpt-image-2.6-sunburst", "put the garment on the person", [{ bytes: PNG, mimeType: "image/png" }, { bytes: PNG, mimeType: "image/jpeg" }], "auto", "low");
  assert.deepEqual(edited.images, [
    { image_url: `data:image/png;base64,${PNG.toString("base64")}` },
    { image_url: `data:image/jpeg;base64,${PNG.toString("base64")}` },
  ]);
});

test("the host extension loads an openai-codex connection without xAI", async () => {
  const agentDir = mkdtempSync(path.join(tmpdir(), "pi-image-agent-"));
  try {
    writeFileSync(path.join(agentDir, "images.json"), JSON.stringify({
      connections: {
        flare: {
          provider: "openai-codex",
          model: "gpt-image-2.6-flare",
          capabilities: { editing: true, sizes: ["auto"], qualities: ["medium"] },
        },
      },
    }));
    assert.ok(await captureTool(agentDir));
  } finally {
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("the host extension loads a sub2api connection without xAI", async () => {
  const agentDir = mkdtempSync(path.join(tmpdir(), "pi-image-agent-"));
  try {
    writeFileSync(path.join(agentDir, "images.json"), JSON.stringify({
      connections: {
        flare: {
          provider: "sub2api",
          model: "gpt-image-2.6-flare",
          capabilities: { editing: true, sizes: ["auto"], qualities: ["medium"] },
        },
      },
    }));
    const tool = await captureTool(agentDir);
    const { properties } = tool.parameters;
    // Model-facing choices are enums of what is configured; retired source fields are gone.
    // The model sees only what it should decide; reference_images is required so "none" is an explicit [].
    assert.deepEqual(Object.keys(properties), ["prompt", "reference_images", "connection", "size"]);
    assert.deepEqual(tool.parameters.required, ["prompt", "reference_images", "connection"]);
    assert.deepEqual(properties.connection.enum, ["default", "flare"]);
    assert.deepEqual(properties.size.enum, ["auto"]);
    assert.equal(properties.reference_images.maxItems, 5);
  } finally {
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("the host extension loads an antigravity connection without xAI", async () => {
  const agentDir = mkdtempSync(path.join(tmpdir(), "pi-image-agent-"));
  try {
    writeFileSync(path.join(agentDir, "images.json"), JSON.stringify({
      connections: {
        banana: {
          provider: "antigravity",
          model: "gemini-3.1-flash-image",
          capabilities: { sizes: ["auto", "1:1"], resolutions: ["1k", "2k"] },
        },
      },
    }));
    assert.ok(await captureTool(agentDir));
  } finally {
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("image connection transport follows provider and model dialect", () => {
  assert.deepEqual(IMAGE_CUSTOM_MODEL_PRESETS.map((preset) => preset.model), [
    "gpt-image-2.6-flare",
    "gpt-image-2.6-sunburst",
    "grok-imagine-image-2.0",
    "gemini-3.1-flash-image",
  ]);
  assert.equal(imageConnectionTransport({ provider: "my-relay", model: "gemini-3.1-flash-image" }), "gemini");
  assert.equal(imageConnectionTransport({ provider: "openai-codex", model: "gpt-image-2.6-flare" }), "codex");
  assert.equal(imageConnectionTransport({ provider: "antigravity", model: "gemini-3.1-flash-image" }), "antigravity");
  assert.equal(imageConnectionTransport({ provider: "xai", model: "grok-imagine-image-2.0" }), "xai");
  assert.equal(imageConnectionTransport({ provider: "my-relay", model: "grok-imagine-image-2.0" }), "xai");
  assert.equal(imageConnectionTransport({ provider: "my-relay", model: "gpt-image-2.6-flare" }), "openai-images");
});

test("the standard tool generates xAI images and rejects undeclared options", { timeout: 15_000 }, async () => {
  const root = mkdtempSync(path.join(tmpdir(), "pi-image-tool-"));
  const agentDir = path.join(root, "agent");
  const cwd = path.join(root, "project");
  mkdirSync(agentDir);
  mkdirSync(cwd);
  const calls = [];
  let errorResponse = false;
  const server = createServer(async (request, response) => {
    calls.push({ url: request.url, headers: request.headers, contentType: request.headers["content-type"], body: await requestBody(request) });
    if (errorResponse) {
      response.writeHead(400, { "Content-Type": "application/json", "X-Request-Id": "image-request-1" });
      return response.end(JSON.stringify({ error: { message: "unsupported size", code: "invalid_size" } }));
    }
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ data: [{ b64_json: PNG.toString("base64") }] }));
  });

  try {
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    writeFileSync(path.join(agentDir, "images.json"), JSON.stringify({
      default: "studio",
      connections: {
        studio: {
          provider: "xai",
          model: "grok-imagine-image-2.0",
          capabilities: { editing: true, sizes: ["auto", "1:1", "9:16", "16:9"], resolutions: ["1k", "2k"], qualities: ["auto", "medium"] },
          defaults: { size: "auto", resolution: "1k", quality: "medium" },
        },
      },
    }));
    const tool = await captureTool(agentDir);
    assert.ok(tool);
    const context = {
      cwd,
      sessionManager: { getBranch: () => [] },
      modelRegistry: {
        getProviderAuth: async () => ({ auth: { headers: { "X-Image-Auth": "fixture-token" } } }),
        getProvider: () => ({ baseUrl: `http://127.0.0.1:${address.port}/v1` }),
      },
    };

    await assert.rejects(
      tool.execute("unsupported", { prompt: "wrong size", size: "2048x2048" }, undefined, undefined, context),
      /No configured image connection supports size 2048x2048/,
    );
    await assert.rejects(
      tool.execute("resolution", { prompt: "too sharp", resolution: "4k" }, undefined, undefined, context),
      /No configured image connection supports resolution 4k/,
    );
    await assert.rejects(
      tool.execute("missing-attachment", { prompt: "make it red", reference_images: ["attachment:1"] }, undefined, undefined, context),
      /attachment:1 does not exist: the user attached 0 image\(s\) on this branch/,
    );
    await assert.rejects(
      // The input-bar dialog names a connection strictly; the model tool never reaches this error.
      executeImageGeneration(agentDir, { prompt: "a cat", connection: "default" }, context),
      /Unknown image connection "default"\. Omit connection to use the default, or use one of: studio/,
    );
    assert.equal(calls.length, 0);

    const generated = await tool.execute("generate", { prompt: "a blue square", size: "1:1", resolution: "2k" }, undefined, undefined, context);
    assert.equal(calls[0].url, "/v1/images/generations");
    assert.match(calls[0].contentType, /^application\/json/);
    assert.deepEqual(JSON.parse(calls[0].body.toString()), {
      model: "grok-imagine-image-2.0",
      prompt: "a blue square",
      n: 1,
      response_format: "b64_json",
      aspect_ratio: "1:1",
      resolution: "2k",
      quality: "medium",
    });
    const details = getImageGenerationResult(generated.details);
    assert.ok(details);
    // The model gets a small preview next to the path so it can see what it made.
    assert.equal(generated.content[0].text, `Generated image: ${details.path}`);
    assert.equal(generated.content[1].type, "image");
    assert.match(generated.content[1].mimeType, /^image\/(png|jpeg)$/);
    assert.equal(details.path.startsWith(".pi/generated-images/"), true);
    assert.deepEqual(readFileSync(path.join(cwd, details.path)), PNG);
    assert.equal(details.connection, "studio");
    assert.equal(details.model, "grok-imagine-image-2.0");
    assert.equal(details.size, "1:1");
    assert.equal(details.resolution, "2k");

    const sourceDir = path.join(cwd, ".pi", "generated-images");
    mkdirSync(sourceDir, { recursive: true });
    const sourcePath = path.join(sourceDir, "source.png");
    writeFileSync(sourcePath, PNG);
    const edited = await tool.execute("edit", { prompt: "make it red", reference_images: [".pi/generated-images/source.png"] }, undefined, undefined, context);
    assert.equal(calls[1].url, "/v1/images/edits");
    const editedBody = JSON.parse(calls[1].body.toString());
    assert.equal(editedBody.prompt, "make it red");
    assert.equal(editedBody.image.type, "image_url");
    assert.match(editedBody.image.url, /^data:image\/png;base64,/);
    assert.equal(editedBody.aspect_ratio, undefined);
    assert.ok(getImageGenerationResult(edited.details));

    context.sessionManager.getBranch = () => [{
      type: "custom_message",
      details: generated.details,
    }];
    await tool.execute("last", { prompt: "warmer light", reference_images: [generated.details.path] }, undefined, undefined, context);
    assert.equal(calls[2].url, "/v1/images/edits");

    // A reference path the model names must exist; an @-mention alone no longer picks a source.
    await assert.rejects(
      tool.execute("mentioned", { prompt: "改姿势", reference_images: [".pi/generated-images/missing.png"] }, undefined, undefined, context),
      /Image file not found: \.pi\/generated-images\/missing\.png\. .*reference it as attachment:N/,
    );
    context.sessionManager.getBranch = () => [
      { type: "custom_message", details: generated.details },
      { type: "message", message: { role: "user", content: "@.pi/generated-images/source.png 改姿势" } },
    ];
    await tool.execute("no-source", { prompt: "a cat", reference_images: [] }, undefined, undefined, context);
    assert.equal(calls[3].url, "/v1/images/generations");

    // The reported flow: attach a photo, talk about it, then ask for a picture in a text-only message.
    const ATTACHED = Buffer.concat([PNG, Buffer.from("attached")]);
    context.sessionManager.getBranch = () => [
      { type: "custom_message", details: generated.details },
      { type: "message", message: { role: "user", content: [
        { type: "text", text: "这个外套推荐穿搭" },
        { type: "image", data: ATTACHED.toString("base64"), mimeType: "image/png" },
      ] } },
      { type: "message", message: { role: "assistant", content: [{ type: "text", text: "推荐……" }] } },
      { type: "message", message: { role: "user", content: [{ type: "text", text: "给我图片" }] } },
    ];
    const fromEarlier = await tool.execute("earlier-attachment", { prompt: "lookbook", reference_images: ["attachment:1"] }, undefined, undefined, context);
    assert.equal(calls[4].url, "/v1/images/edits");
    assert.equal(JSON.parse(calls[4].body.toString()).image.url, `data:image/png;base64,${ATTACHED.toString("base64")}`);
    assert.equal(fromEarlier.details.source, "attachment:1");

    await tool.execute("fresh", { prompt: "a cat", reference_images: [] }, undefined, undefined, context);
    assert.equal(calls[5].url, "/v1/images/generations");

    // Several sources: xAI switches from `image` to `images`, in the order given.
    const combined = await tool.execute("combine", { prompt: "put the first garment on the second", reference_images: ["attachment:1", generated.details.path] }, undefined, undefined, context);
    const combinedBody = JSON.parse(calls.at(-1).body.toString());
    assert.equal(calls.at(-1).url, "/v1/images/edits");
    assert.equal(combinedBody.image, undefined);
    assert.deepEqual(combinedBody.images.map((image) => image.url), [
      `data:image/png;base64,${ATTACHED.toString("base64")}`,
      `data:image/png;base64,${PNG.toString("base64")}`,
    ]);
    assert.equal(combined.details.source, `attachment:1, ${generated.details.path}`);

    // attachment:N counts only images the user attached, from the first one; generated-image
    // previews in custom messages and tool results never take a number.
    const SECOND = Buffer.concat([PNG, Buffer.from("second")]);
    const OTHER = { type: "image", data: Buffer.concat([PNG, Buffer.from("preview")]).toString("base64"), mimeType: "image/png" };
    context.sessionManager.getBranch = () => [
      { type: "custom_message", customType: "pi-image-result", content: [{ type: "text", text: "Generated image" }, OTHER], details: generated.details },
      { type: "message", message: { role: "user", content: [{ type: "image", data: ATTACHED.toString("base64"), mimeType: "image/png" }] } },
      { type: "message", message: { role: "toolResult", content: [{ type: "text", text: "Generated image" }, OTHER], details: generated.details } },
      { type: "message", message: { role: "user", content: [{ type: "image", data: SECOND.toString("base64"), mimeType: "image/png" }, { type: "image", data: PNG.toString("base64"), mimeType: "image/png" }] } },
    ];
    await tool.execute("second", { prompt: "use the second", reference_images: ["attachment:2"] }, undefined, undefined, context);
    assert.equal(JSON.parse(calls.at(-1).body.toString()).image.url, `data:image/png;base64,${SECOND.toString("base64")}`);
    await tool.execute("first", { prompt: "use the first", reference_images: ["attachment:1"] }, undefined, undefined, context);
    assert.equal(JSON.parse(calls.at(-1).body.toString()).image.url, `data:image/png;base64,${ATTACHED.toString("base64")}`);
    await assert.rejects(
      tool.execute("fourth", { prompt: "no such", reference_images: ["attachment:4"] }, undefined, undefined, context),
      /the user attached 3 image\(s\)/,
    );

    // A preview that cannot be made leaves the saved image as a text-only result.
    const { generatedImagePreview } = await jiti.import("./image-generation-runtime.ts");
    assert.equal(await generatedImagePreview(cwd, { path: ".pi/generated-images/gone.png", mimeType: "image/png" }), null);

    await tool.execute("provider", { prompt: "reuse provider auth" }, undefined, undefined, context);
    assert.equal(calls.at(-1).headers["x-image-auth"], "fixture-token");

    errorResponse = true;
    await assert.rejects(
      tool.execute("error", { prompt: "show the error" }, undefined, undefined, context),
      /HTTP 400: unsupported size; invalid_size \(request image-request-1\)/,
    );
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    rmSync(root, { recursive: true, force: true });
  }
});

test("automatic image routing skips unsigned connections and falls back only on quota errors", { timeout: 15_000 }, async () => {
  const root = mkdtempSync(path.join(tmpdir(), "pi-image-fallback-"));
  const agentDir = path.join(root, "agent");
  const cwd = path.join(root, "project");
  mkdirSync(agentDir);
  mkdirSync(cwd);
  const calls = [];
  let status = 429;
  const server = createServer(async (request, response) => {
    await requestBody(request);
    const provider = request.url.split("/")[1];
    calls.push(provider);
    const failed = provider === "primary" && status !== 200;
    response.writeHead(failed ? status : 200, { "Content-Type": "application/json" });
    response.end(failed ? JSON.stringify({ error: { message: status === 400 ? "invalid request" : "quota exhausted" } }) : JSON.stringify({ data: [{ b64_json: PNG.toString("base64") }] }));
  });
  try {
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    writeFileSync(path.join(agentDir, "images.json"), JSON.stringify({
      default: "unsigned",
      connections: Object.fromEntries(["unsigned", "primary", "backup"].map((id) => [id, {
        provider: id, model: "gpt-image-2.6-flare", capabilities: { editing: true, sizes: id === "backup" ? ["auto", "1:1"] : ["auto"] },
      }])),
    }));
    const tool = await captureTool(agentDir);
    const context = {
      cwd,
      sessionManager: { getBranch: () => [] },
      modelRegistry: {
        getProviderAuth: async (provider) => provider === "unsigned" ? undefined : { auth: { apiKey: "fixture-key" } },
        getProvider: (provider) => ({ baseUrl: `http://127.0.0.1:${address.port}/${provider}/v1` }),
      },
    };
    const result = await tool.execute("auto", { prompt: "a blue square" }, undefined, undefined, context);
    assert.equal(result.details.connection, "backup");
    assert.deepEqual(calls, ["primary", "backup"]);

    // A connection the model names is only a preference: quota errors still fall back...
    calls.length = 0;
    const preferred = await tool.execute("preferred", { prompt: "a blue square", connection: "primary", reference_images: [] }, undefined, undefined, context);
    assert.equal(preferred.details.connection, "backup");
    assert.deepEqual(calls, ["primary", "backup"]);
    // ...while a connection picked in the input-bar dialog is strict.
    calls.length = 0;
    await assert.rejects(executeImageGeneration(agentDir, { prompt: "a blue square", connection: "primary" }, context), /HTTP 429/);
    assert.deepEqual(calls, ["primary"]);

    calls.length = 0;
    status = 400;
    await assert.rejects(tool.execute("invalid", { prompt: "a blue square" }, undefined, undefined, context), /HTTP 400/);
    assert.deepEqual(calls, ["primary"]);

    calls.length = 0;
    status = 401;
    const refreshed = await tool.execute("expired", { prompt: "a blue square" }, undefined, undefined, context);
    assert.equal(refreshed.details.connection, "backup");
    assert.deepEqual(calls, ["primary", "backup"]);

    calls.length = 0;
    status = 200;
    const kept = await tool.execute("kept", { prompt: "a blue square", size: "1:1" }, undefined, undefined, context);
    assert.equal(kept.details.connection, "primary");
    assert.equal(kept.details.size, undefined);
    assert.deepEqual(calls, ["primary"]);

    // The model's pick goes first, even over the default; "default" keeps automatic routing.
    calls.length = 0;
    const named = await tool.execute("named", { prompt: "a blue square", connection: "backup", reference_images: [] }, undefined, undefined, context);
    assert.equal(named.details.connection, "backup");
    assert.deepEqual(calls, ["backup"]);
    calls.length = 0;
    const byDefault = await tool.execute("by-default", { prompt: "a blue square", connection: "default", reference_images: [] }, undefined, undefined, context);
    assert.equal(byDefault.details.connection, "primary");
    // A pick without credentials, or one that lacks a requested option, does not fail the call.
    calls.length = 0;
    const unsigned = await tool.execute("unsigned", { prompt: "a blue square", connection: "unsigned", reference_images: [] }, undefined, undefined, context);
    assert.equal(unsigned.details.connection, "primary");
    calls.length = 0;
    const sized = await tool.execute("pick-size", { prompt: "a blue square", size: "1:1", connection: "primary", reference_images: [] }, undefined, undefined, context);
    assert.equal(sized.details.connection, "primary");
    assert.equal(sized.details.size, undefined);
    calls.length = 0;
    await assert.rejects(
      executeImageGeneration(agentDir, { prompt: "a blue square", size: "1:1", connection: "primary" }, context),
      /does not support size 1:1/,
    );
    assert.deepEqual(calls, []);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    rmSync(root, { recursive: true, force: true });
  }
});

test("the standard tool generates and edits ChatGPT subscription images", { timeout: 15_000 }, async () => {
  const root = mkdtempSync(path.join(tmpdir(), "pi-image-codex-"));
  const agentDir = path.join(root, "agent");
  const cwd = path.join(root, "project");
  mkdirSync(agentDir);
  mkdirSync(cwd);
  const calls = [];
  const server = createServer(async (request, response) => {
    calls.push({ url: request.url, headers: request.headers, body: await requestBody(request) });
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ data: [{ b64_json: PNG.toString("base64") }] }));
  });

  try {
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    writeFileSync(path.join(agentDir, "images.json"), JSON.stringify({
      connections: {
        flare: {
          provider: "openai-codex",
          model: "gpt-image-2.6-flare",
          capabilities: { editing: true, sizes: ["auto", "1:1", "16:9"], qualities: ["low", "medium", "high"] },
          defaults: { size: "auto", quality: "medium" },
        },
      },
    }));
    const tool = await captureTool(agentDir);
    const context = {
      cwd,
      sessionManager: { getBranch: () => [] },
      modelRegistry: {
        getProviderAuth: async () => ({ auth: { apiKey: fakeCodexToken() } }),
        getProvider: () => ({ baseUrl: `http://127.0.0.1:${address.port}` }),
      },
    };

    const generated = await tool.execute("generate", { prompt: "a blue square", size: "1:1", quality: "high" }, undefined, undefined, context);
    assert.equal(calls[0].url, "/codex/images/generations");
    assert.equal(calls[0].headers.originator, "pi");
    assert.equal(calls[0].headers["chatgpt-account-id"], "acct-1");
    assert.match(calls[0].headers.authorization, /^Bearer /);
    assert.deepEqual(JSON.parse(calls[0].body.toString()), {
      prompt: "a blue square",
      model: "gpt-image-2.6-flare",
      size: "1024x1024",
      quality: "high",
    });
    const details = getImageGenerationResult(generated.details);
    assert.ok(details);
    assert.equal(details.connection, "flare");
    assert.equal(details.model, "gpt-image-2.6-flare");
    assert.equal(details.size, "1:1");
    assert.equal(details.quality, "high");
    assert.equal(details.resolution, undefined);

    const sourceDir = path.join(cwd, ".pi", "generated-images");
    mkdirSync(sourceDir, { recursive: true });
    writeFileSync(path.join(sourceDir, "source.png"), PNG);
    await tool.execute("edit", { prompt: "make it red", reference_images: [".pi/generated-images/source.png"] }, undefined, undefined, context);
    assert.equal(calls[1].url, "/codex/images/edits");
    const editedBody = JSON.parse(calls[1].body.toString());
    assert.equal(editedBody.prompt, "make it red");
    assert.equal(editedBody.model, "gpt-image-2.6-flare");
    assert.deepEqual(editedBody.images, [{ image_url: `data:image/png;base64,${PNG.toString("base64")}` }]);
    assert.equal(editedBody.size, "auto");
    assert.equal(editedBody.quality, "medium");
    assert.equal("n" in editedBody, false);
    assert.equal("background" in editedBody, false);
    assert.equal("response_format" in editedBody, false);
    assert.equal("aspect_ratio" in editedBody, false);
    assert.equal("image" in editedBody, false);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    rmSync(root, { recursive: true, force: true });
  }
});

test("the standard tool generates and edits sub2api GPT images", { timeout: 15_000 }, async () => {
  const root = mkdtempSync(path.join(tmpdir(), "pi-image-sub2api-"));
  const agentDir = path.join(root, "agent");
  const cwd = path.join(root, "project");
  mkdirSync(agentDir);
  mkdirSync(cwd);
  const calls = [];
  const server = createServer(async (request, response) => {
    calls.push({ url: request.url, headers: request.headers, body: await requestBody(request) });
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ data: [{ b64_json: PNG.toString("base64") }] }));
  });

  try {
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    writeFileSync(path.join(agentDir, "images.json"), JSON.stringify({
      connections: {
        flare: {
          provider: "sub2api",
          model: "gpt-image-2.6-flare",
          capabilities: { editing: true, sizes: ["auto", "1:1", "16:9"], qualities: ["low", "medium", "high"] },
          defaults: { size: "auto", quality: "medium" },
        },
      },
    }));
    const tool = await captureTool(agentDir);
    const context = {
      cwd,
      sessionManager: { getBranch: () => [] },
      modelRegistry: {
        getProviderAuth: async () => ({ auth: { apiKey: "sk-fixture" } }),
        getProvider: () => ({ baseUrl: `http://127.0.0.1:${address.port}/v1` }),
      },
    };

    const generated = await tool.execute("generate", { prompt: "a blue square", size: "1:1", quality: "high" }, undefined, undefined, context);
    assert.equal(calls[0].url, "/v1/images/generations");
    assert.match(calls[0].headers.authorization, /^Bearer sk-fixture/);
    assert.equal(calls[0].headers.originator, undefined);
    assert.equal(calls[0].headers["chatgpt-account-id"], undefined);
    assert.deepEqual(JSON.parse(calls[0].body.toString()), {
      prompt: "a blue square",
      model: "gpt-image-2.6-flare",
      size: "1024x1024",
      quality: "high",
    });
    const details = getImageGenerationResult(generated.details);
    assert.ok(details);
    assert.equal(details.connection, "flare");
    assert.equal(details.model, "gpt-image-2.6-flare");
    assert.equal(details.size, "1:1");
    assert.equal(details.quality, "high");
    assert.equal(details.resolution, undefined);

    const sourceDir = path.join(cwd, ".pi", "generated-images");
    mkdirSync(sourceDir, { recursive: true });
    writeFileSync(path.join(sourceDir, "source.png"), PNG);
    await tool.execute("edit", { prompt: "make it red", reference_images: [".pi/generated-images/source.png"] }, undefined, undefined, context);
    assert.equal(calls[1].url, "/v1/images/edits");
    const editedBody = JSON.parse(calls[1].body.toString());
    assert.equal(editedBody.prompt, "make it red");
    assert.equal(editedBody.model, "gpt-image-2.6-flare");
    assert.deepEqual(editedBody.images, [{ image_url: `data:image/png;base64,${PNG.toString("base64")}` }]);
    assert.equal(editedBody.size, "auto");
    assert.equal(editedBody.quality, "medium");
    assert.equal("n" in editedBody, false);
    assert.equal("response_format" in editedBody, false);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    rmSync(root, { recursive: true, force: true });
  }
});

test("the standard tool generates and edits sub2api Grok images", { timeout: 15_000 }, async () => {
  const root = mkdtempSync(path.join(tmpdir(), "pi-image-sub2api-grok-"));
  const agentDir = path.join(root, "agent");
  const cwd = path.join(root, "project");
  mkdirSync(agentDir);
  mkdirSync(cwd);
  const calls = [];
  const server = createServer(async (request, response) => {
    calls.push({ url: request.url, headers: request.headers, body: await requestBody(request) });
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ data: [{ b64_json: PNG.toString("base64") }] }));
  });

  try {
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    writeFileSync(path.join(agentDir, "images.json"), JSON.stringify({
      connections: {
        grok: {
          provider: "sub2api",
          model: "grok-imagine-image-2.0",
          capabilities: { editing: true, sizes: ["auto", "1:1", "16:9"], resolutions: ["1k", "2k"], qualities: ["low", "medium"] },
          defaults: { size: "auto", resolution: "1k", quality: "medium" },
        },
      },
    }));
    const tool = await captureTool(agentDir);
    const context = {
      cwd,
      sessionManager: { getBranch: () => [] },
      modelRegistry: {
        getProviderAuth: async () => ({ auth: { apiKey: "sk-fixture" } }),
        getProvider: () => ({ baseUrl: `http://127.0.0.1:${address.port}/v1` }),
      },
    };

    const generated = await tool.execute("generate", { prompt: "a blue square", size: "16:9", resolution: "2k" }, undefined, undefined, context);
    assert.equal(calls[0].url, "/v1/images/generations");
    assert.match(calls[0].headers.authorization, /^Bearer sk-fixture/);
    assert.deepEqual(JSON.parse(calls[0].body.toString()), {
      model: "grok-imagine-image-2.0",
      prompt: "a blue square",
      n: 1,
      response_format: "b64_json",
      aspect_ratio: "16:9",
      resolution: "2k",
      quality: "medium",
    });
    const details = getImageGenerationResult(generated.details);
    assert.ok(details);
    assert.equal(details.connection, "grok");
    assert.equal(details.model, "grok-imagine-image-2.0");
    assert.equal(details.size, "16:9");
    assert.equal(details.resolution, "2k");
    assert.equal("size" in JSON.parse(calls[0].body.toString()), false);

    const sourceDir = path.join(cwd, ".pi", "generated-images");
    mkdirSync(sourceDir, { recursive: true });
    writeFileSync(path.join(sourceDir, "source.png"), PNG);
    await tool.execute("edit", { prompt: "make it red", reference_images: [".pi/generated-images/source.png"], size: "1:1" }, undefined, undefined, context);
    assert.equal(calls[1].url, "/v1/images/edits");
    const editedBody = JSON.parse(calls[1].body.toString());
    assert.equal(editedBody.prompt, "make it red");
    assert.equal(editedBody.aspect_ratio, "1:1");
    assert.equal(editedBody.image.type, "image_url");
    assert.match(editedBody.image.url, /^data:image\/png;base64,/);
    assert.equal("images" in editedBody, false);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    rmSync(root, { recursive: true, force: true });
  }
});

test("the standard tool generates and edits Antigravity Banana 2 images", { timeout: 15_000 }, async () => {
  const root = mkdtempSync(path.join(tmpdir(), "pi-image-antigravity-"));
  const agentDir = path.join(root, "agent");
  const cwd = path.join(root, "project");
  mkdirSync(agentDir);
  mkdirSync(cwd);
  const calls = [];
  const server = createServer(async (request, response) => {
    calls.push({ url: request.url, headers: request.headers, body: await requestBody(request) });
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end(`data: ${JSON.stringify({
      response: {
        candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: PNG.toString("base64") } }] } }],
      },
    })}\n\n`);
  });

  try {
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    writeFileSync(path.join(agentDir, "images.json"), JSON.stringify({
      connections: {
        banana: {
          provider: "antigravity",
          model: "gemini-3.1-flash-image",
          capabilities: { editing: true, sizes: ["auto", "1:1", "16:9"], resolutions: ["1k", "2k"] },
          defaults: { size: "auto", resolution: "1k" },
        },
      },
    }));
    const tool = await captureTool(agentDir);
    const context = {
      cwd,
      sessionManager: { getBranch: () => [] },
      modelRegistry: {
        getProviderAuth: async () => ({ auth: { apiKey: JSON.stringify({ token: "ya29.fixture-token", projectId: "proj-1" }) } }),
        getProvider: () => ({ baseUrl: `http://127.0.0.1:${address.port}` }),
      },
    };

    const generated = await tool.execute("generate", { prompt: "a blue square", size: "1:1", resolution: "2k" }, undefined, undefined, context);
    assert.equal(calls[0].url, "/v1internal:streamGenerateContent?alt=sse");
    assert.match(calls[0].headers.authorization, /^Bearer ya29\.fixture-token/);
    const sent = JSON.parse(calls[0].body.toString());
    assert.equal(sent.model, "gemini-3.1-flash-image");
    assert.equal(sent.project, "proj-1");
    assert.equal(sent.requestType, "agent");
    assert.deepEqual(sent.request.generationConfig.imageConfig, { aspectRatio: "1:1", imageSize: "2K" });
    assert.equal("n" in sent, false);
    assert.equal("response_format" in sent, false);
    const details = getImageGenerationResult(generated.details);
    assert.ok(details);
    assert.equal(details.connection, "banana");
    assert.equal(details.model, "gemini-3.1-flash-image");
    assert.equal(details.size, "1:1");
    assert.equal(details.resolution, "2k");
    assert.equal(details.quality, undefined);
    assert.deepEqual(readFileSync(path.join(cwd, details.path)), PNG);

    await tool.execute("auto", { prompt: "a square" }, undefined, undefined, context);
    const autoBody = JSON.parse(calls[1].body.toString());
    assert.deepEqual(autoBody.request.generationConfig.imageConfig, { imageSize: "1K" });

    const sourceDir = path.join(cwd, ".pi", "generated-images");
    mkdirSync(sourceDir, { recursive: true });
    writeFileSync(path.join(sourceDir, "source.png"), PNG);
    await tool.execute("edit", { prompt: "make it red", reference_images: [".pi/generated-images/source.png"] }, undefined, undefined, context);
    assert.equal(calls.length, 3);
    const editedBody = JSON.parse(calls[2].body.toString());
    assert.deepEqual(editedBody.request.contents[0].parts, [
      { text: "make it red" },
      { inlineData: { mimeType: "image/png", data: PNG.toString("base64") } },
    ]);
    assert.deepEqual(editedBody.request.generationConfig.imageConfig, { imageSize: "1K" });
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    rmSync(root, { recursive: true, force: true });
  }
});

test("Antigravity moves past a silent endpoint and names the endpoint on stream timeout", { timeout: 10_000 }, async () => {
  const { requestImageFromEndpoints } = await jiti.import("./image-generation-antigravity.ts");
  const listen = async (handler) => {
    const server = createServer(handler);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    return { server, url: `http://127.0.0.1:${server.address().port}` };
  };
  const silent = await listen(() => {});
  const stalled = await listen((_request, response) => {
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.write(": keepalive\n\n");
  });
  const working = await listen((_request, response) => {
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end(`data: ${JSON.stringify({ response: { candidates: [{ content: { parts: [{ inlineData: { data: PNG.toString("base64") } }] } }] } })}\n\n`);
  });
  try {
    const image = await requestImageFromEndpoints([silent.url, working.url], {}, "{}", undefined, { connectMs: 200, totalMs: 5_000 });
    assert.deepEqual(image, PNG);
    await assert.rejects(
      requestImageFromEndpoints([silent.url], {}, "{}", undefined, { connectMs: 200, totalMs: 5_000 }),
      new RegExp(`${silent.url} sent no response within 0.2s`),
    );
    await assert.rejects(
      requestImageFromEndpoints([stalled.url, working.url], {}, "{}", undefined, { connectMs: 200, totalMs: 500 }),
      new RegExp(`${stalled.url} timed out after 0.5s while streaming the image`),
    );
  } finally {
    for (const { server } of [silent, stalled, working]) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  }
});

test("dialog source images are stored under the cwd as edit targets", async () => {
  const { saveSourceImage } = await jiti.import("./image-generation-runtime.ts");
  const cwd = mkdtempSync(path.join(tmpdir(), "pi-image-source-"));
  try {
    const target = await saveSourceImage(cwd, { data: PNG.toString("base64"), mimeType: "image/png" });
    assert.match(target, /^\.pi\/generated-images\/image-.+\.png$/);
    assert.deepEqual(readFileSync(path.join(cwd, target)), PNG);
    await assert.rejects(saveSourceImage(cwd, { data: Buffer.from("not an image").toString("base64"), mimeType: "image/png" }), /Unsupported image/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("image paths cannot escape the current working directory", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "pi-image-path-"));
  const agentDir = path.join(root, "agent");
  const cwd = path.join(root, "project");
  const outside = path.join(root, "outside.png");
  mkdirSync(agentDir);
  mkdirSync(cwd);
  writeFileSync(outside, PNG);
  writeFileSync(path.join(agentDir, "images.json"), JSON.stringify(imageConfig()));
  try {
    const tool = await captureTool(agentDir);
    await assert.rejects(
      tool.execute("escape", { prompt: "upload it", reference_images: [outside] }, undefined, undefined, {
        cwd,
        sessionManager: { getBranch: () => [] },
        modelRegistry: {
          getProviderAuth: async () => ({ auth: { apiKey: "fixture-key" } }),
          getProvider: () => ({ baseUrl: "http://127.0.0.1:1/v1" }),
        },
      }),
      /outside the working directory/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("normal RPC sessions activate the configured image extension", { timeout: 15_000 }, async () => {
  const root = mkdtempSync(path.join(tmpdir(), "pi-image-session-"));
  const agentDir = path.join(root, "agent");
  const cwd = path.join(root, "project");
  mkdirSync(agentDir);
  mkdirSync(cwd);
  let holdNextRequest = false;
  let requestCount = 0;
  let markHeldRequestStarted;
  let releaseHeldRequest;
  let lastBody;
  const server = createServer(async (request, response) => {
    requestCount++;
    lastBody = JSON.parse((await requestBody(request)).toString());
    if (holdNextRequest) {
      markHeldRequestStarted?.();
      await new Promise((resolve) => { releaseHeldRequest = resolve; });
    }
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ data: [{ b64_json: PNG.toString("base64") }] }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  writeFileSync(path.join(agentDir, "images.json"), JSON.stringify(imageConfig()));
  writeFileSync(path.join(agentDir, "models.json"), JSON.stringify({ providers: { xai: {
    baseUrl: `http://127.0.0.1:${address.port}/v1`, api: "openai-completions", apiKey: "key", models: [{
      id: "fixture-chat", name: "Fixture", reasoning: false, input: ["text", "image"], contextWindow: 100000, maxTokens: 1000,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    }],
  } } }));
  writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({
    defaultProvider: "xai", defaultModel: "fixture-chat", enabledModels: ["xai/fixture-chat"],
  }));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  let wrapper;
  let chatOnlyWrapper;
  try {
    const rpc = await createJiti(import.meta.url, { moduleCache: false }).import("./rpc-manager.ts");
    wrapper = (await rpc.startRpcSession(`image-session-${Date.now()}`, "", cwd, { toolNames: ["read"] })).session;
    assert.ok(wrapper.inner.getAllTools().some((tool) => tool.name === "generate_image"));
    assert.ok(wrapper.inner.getActiveToolNames().includes("generate_image"));

    chatOnlyWrapper = (await rpc.startRpcSession(`image-chat-only-${Date.now()}`, "", cwd, { toolNames: [] })).session;
    assert.ok(!chatOnlyWrapper.inner.getAllTools().some((tool) => tool.name === "generate_image"));
    const direct = await chatOnlyWrapper.send({ type: "generate_image_direct", requestId: "direct-1", arguments: { prompt: "direct generation" } });
    assert.equal(direct.path.startsWith(".pi/generated-images/"), true);
    assert.deepEqual(readFileSync(path.join(cwd, direct.path)), PNG);
    const persisted = readFileSync(chatOnlyWrapper.sessionFile, "utf8");
    assert.match(persisted, /"type":"custom_message".*"customType":"pi-image-result"/);
    // Only the capped preview for the model is stored; the image itself stays a file.
    const imageEntry = persisted.split("\n").filter(Boolean).map((line) => JSON.parse(line)).find((entry) => entry.customType === "pi-image-result");
    assert.equal(imageEntry.content[0].type, "text");
    assert.equal(imageEntry.content[1].type, "image");

    holdNextRequest = true;
    const heldRequestStarted = new Promise((resolve) => { markHeldRequestStarted = resolve; });
    const pendingDirect = chatOnlyWrapper.send({ type: "generate_image_direct", requestId: "direct-2", arguments: { prompt: "cancelled generation" } });
    await heldRequestStarted;
    assert.equal(chatOnlyWrapper.isRunning(), true);
    await assert.rejects(
      chatOnlyWrapper.send({ type: "prompt", message: "must not overlap" }),
      /another session command is running/,
    );
    await chatOnlyWrapper.send({ type: "abort_image_generation", requestId: "direct-2" });
    releaseHeldRequest();
    await assert.rejects(pendingDirect, /cancel/i);

    await chatOnlyWrapper.send({ type: "abort_image_generation", requestId: "direct-3" });
    await assert.rejects(
      chatOnlyWrapper.send({ type: "generate_image_direct", requestId: "direct-3", arguments: { prompt: "cancel before dispatch" } }),
      /cancel/i,
    );
    assert.equal(requestCount, 2);

    // Dialog sources are saved under the cwd and sent in order; xAI gets them as `images`.
    const image = { data: PNG.toString("base64"), mimeType: "image/png" };
    holdNextRequest = false;
    const combined = await chatOnlyWrapper.send({ type: "generate_image_direct", requestId: "direct-4", arguments: { prompt: "combine" }, sourceImages: [image, image] });
    assert.equal(lastBody.images.length, 2);
    assert.equal(combined.source.split(", ").length, 2);
    // A tab from before multi-image sources still sends one sourceImage.
    await chatOnlyWrapper.send({ type: "generate_image_direct", requestId: "direct-5", arguments: { prompt: "legacy" }, sourceImage: image });
    assert.ok(lastBody.image);
    const saved = readdirSync(path.join(cwd, ".pi", "generated-images")).length;
    await assert.rejects(
      chatOnlyWrapper.send({ type: "generate_image_direct", requestId: "direct-6", arguments: { prompt: "too many", reference_images: [combined.path] }, sourceImages: [image, image, image, image, image] }),
      /At most 5 reference images/,
    );
    assert.equal(readdirSync(path.join(cwd, ".pi", "generated-images")).length, saved);
    // A malformed request is rejected before any source image is written.
    await assert.rejects(
      chatOnlyWrapper.send({ type: "generate_image_direct", requestId: "direct-7", arguments: { prompt: "bad", reference_images: "old.png" }, sourceImages: [image] }),
      /reference_images must be an array/,
    );
    assert.equal(readdirSync(path.join(cwd, ".pi", "generated-images")).length, saved);
  } finally {
    await wrapper?.shutdown();
    await chatOnlyWrapper?.shutdown();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(root, { recursive: true, force: true });
  }
});
}

// === image-attachments.test.mjs ===
{
async function loadSubject() {
  return import("./image-attachments.ts");
}

const image = { type: "image", mimeType: "image/png", data: "YWJj" };

test("calculates padded base64 byte lengths and rejects invalid data", async () => {
  const { getBase64DecodedByteLength } = await loadSubject();

  assert.equal(getBase64DecodedByteLength("YQ=="), 1);
  assert.equal(getBase64DecodedByteLength("YWI="), 2);
  assert.equal(getBase64DecodedByteLength("YWJj"), 3);
  assert.equal(getBase64DecodedByteLength("not base64!"), null);
});

test("rejects invalid, oversized, and too many image attachments", async () => {
  const { MAX_ATTACHED_IMAGE_BYTES, MAX_ATTACHED_IMAGES, validateAgentImages } = await loadSubject();
  const oversizedData = "AAAA".repeat(Math.ceil((MAX_ATTACHED_IMAGE_BYTES + 1) / 3));

  assert.equal(validateAgentImages([image]), null);
  assert.match(validateAgentImages([{ ...image, mimeType: "text/plain" }]), /valid base64 image/);
  assert.match(validateAgentImages([{ ...image, data: oversizedData }]), /10MB/);
  assert.match(validateAgentImages(Array.from({ length: MAX_ATTACHED_IMAGES + 1 }, () => image)), /at most/);
});
}

// === image-generation-config.test.mjs ===
{
const {
  DEFAULT_IMAGE_CONNECTION_ID,
  imageCustomProviderIds,
  imagePopupView,
  isImageProviderConfigured,
  imageSettingsView,
  isImageGenerationEnabled,
  loadImageSettingsSnapshot,
  removeImageCustomConnection,
  renameImageConnection,
  resolveImageConfig,
  upsertImageCustomConnection,
  writeImageGenerationSettings,
} = await createJiti(import.meta.url).import("./image-generation-config.ts");

async function agentDir(t) {
  const root = await mkdtemp(join(tmpdir(), "pi-web-image-settings-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("image generation is off when no settings or legacy config exist", async (t) => {
  const root = await agentDir(t);
  assert.equal(isImageGenerationEnabled(root), false);
  assert.equal(resolveImageConfig(root).enabled, false);
  assert.deepEqual(resolveImageConfig(root).connections, {});
});

test("legacy images.json turns the feature on and splits built-in from custom connections", async (t) => {
  const root = await agentDir(t);
  await writeFile(join(root, "images.json"), JSON.stringify({
    default: "grok-imagine",
    connections: {
      "grok-imagine": { provider: "xai", model: "ignored-model" },
      "gpt-flare": {
        label: "Relay Flare",
        provider: "sub2api",
        model: "gpt-image-2.6-flare",
        capabilities: { editing: true, sizes: ["auto"], qualities: ["medium"] },
      },
    },
  }));

  assert.equal(isImageGenerationEnabled(root), true);
  const config = resolveImageConfig(root);
  assert.equal(config.enabled, true);
  assert.equal(config.defaultConnection, "grok-imagine");
  assert.equal(config.connections["grok-imagine"].model, "grok-imagine-image-2.0");
  assert.equal(config.connections["grok-imagine"].label, "Grok Imagine");
  assert.equal(config.connections["gpt-flare"].label, "Relay Flare");
  assert.equal(config.connections["chatgpt-flare"], undefined);

  const snapshot = loadImageSettingsSnapshot(root);
  assert.equal(snapshot.builtinEnabled["grok-imagine"], true);
  assert.equal(snapshot.builtinEnabled["banana-2"], false);
  const unsigned = imagePopupView(config, () => false);
  assert.deepEqual(unsigned.connections, []);
  const signed = imagePopupView(config, (provider) => provider === "xai");
  assert.deepEqual(signed.connections.map((connection) => connection.id), ["grok-imagine"]);
});

test("settings.json wins over legacy images.json and defaults closed when damaged", async (t) => {
  const root = await agentDir(t);
  await writeFile(join(root, "images.json"), JSON.stringify({
    connections: { studio: { provider: "xai", model: "grok-imagine-image-2.0" } },
  }));
  await mkdir(join(root, "images"));
  await writeFile(join(root, "images", "settings.json"), JSON.stringify({ enabled: false }));
  assert.equal(isImageGenerationEnabled(root), false);
  assert.equal(resolveImageConfig(root).enabled, false);

  await writeFile(join(root, "images", "settings.json"), "{");
  assert.equal(isImageGenerationEnabled(root), false);
  assert.throws(() => resolveImageConfig(root));
  assert.equal(await readFile(join(root, "images", "settings.json"), "utf8"), "{");
});

test("writing settings persists grandfathered custom connections without rewriting images.json", async (t) => {
  const root = await agentDir(t);
  const legacy = {
    default: "gpt-flare",
    connections: {
      "gpt-flare": {
        label: "Relay Flare",
        provider: "sub2api",
        model: "gpt-image-2.6-flare",
        capabilities: { sizes: ["auto"] },
      },
    },
  };
  await writeFile(join(root, "images.json"), JSON.stringify(legacy));
  writeImageGenerationSettings({ enabled: true }, root);

  const stored = JSON.parse(await readFile(join(root, "images", "settings.json"), "utf8"));
  assert.equal(stored.enabled, true);
  assert.equal(stored.default, "gpt-flare");
  assert.equal(stored.connections["chatgpt-flare"].enabled, false);
  assert.equal(stored.custom["gpt-flare"].label, "Relay Flare");
  assert.equal(stored.custom["gpt-flare"].enabled, true);
  assert.deepEqual(JSON.parse(await readFile(join(root, "images.json"), "utf8")), legacy);

  const view = imageSettingsView(loadImageSettingsSnapshot(root), (provider) => provider === "openai-codex");
  assert.equal(view.enabled, true);
  assert.equal(view.connections.find((connection) => connection.id === "chatgpt-flare")?.signedIn, true);
  assert.equal(view.connections.find((connection) => connection.id === "chatgpt-flare")?.kind, "builtin");
  assert.equal(view.connections.find((connection) => connection.id === "gpt-flare")?.kind, "custom");
  assert.equal(view.connections.find((connection) => connection.id === "grok-imagine")?.signedIn, false);
});

test("disabled custom connections are omitted from generation and the popup", async (t) => {
  const root = await agentDir(t);
  await writeFile(join(root, "images.json"), JSON.stringify({
    default: "gpt-flare",
    connections: {
      "chatgpt-flare": { provider: "openai-codex", model: "gpt-image-2.6-flare" },
      "gpt-flare": {
        label: "Relay Flare",
        provider: "sub2api",
        model: "gpt-image-2.6-flare",
        capabilities: { sizes: ["auto"] },
      },
    },
  }));
  writeImageGenerationSettings({ connections: { "gpt-flare": { enabled: false } } }, root);
  const config = resolveImageConfig(root);
  assert.equal(config.connections["chatgpt-flare"]?.label, "ChatGPT Flare");
  assert.equal(config.connections["gpt-flare"], undefined);
  const popup = imagePopupView(config, () => true);
  assert.deepEqual(popup.connections.map((connection) => connection.id), ["chatgpt-flare"]);
});

test("custom connections can be added for any models.json provider and follow model dialect", async (t) => {
  const root = await agentDir(t);
  await writeFile(join(root, "models.json"), JSON.stringify({
    providers: { "my-relay": { baseUrl: "https://relay.example/v1", api: "openai-completions", apiKey: "k", models: [] } },
  }));
  writeImageGenerationSettings({ enabled: true }, root);
  upsertImageCustomConnection({ label: "Relay Flare", provider: "my-relay", model: "gpt-image-2.6-flare" }, root);
  upsertImageCustomConnection({ label: "Relay Grok", provider: "my-relay", model: "grok-imagine-image-2.0" }, root);

  const config = resolveImageConfig(root);
  assert.equal(config.connections["relay-flare"].provider, "my-relay");
  assert.equal(config.connections["relay-flare"].capabilities.resolutions, undefined);
  assert.deepEqual(config.connections["relay-grok"].capabilities.resolutions, ["1k", "2k"]);
  assert.deepEqual(imageCustomProviderIds(root), ["my-relay"]);
  assert.deepEqual(imagePopupView(config, (provider) => provider === "my-relay").connections.map((connection) => connection.id).filter((id) => id.startsWith("relay-")), ["relay-flare", "relay-grok"]);

  upsertImageCustomConnection({
    id: "relay-flare",
    label: "Relay Flare 2",
    provider: "my-relay",
    model: "gpt-image-2.6-sunburst",
  }, root);
  assert.equal(resolveImageConfig(root).connections["relay-flare"].label, "Relay Flare 2");
  removeImageCustomConnection("relay-flare", root);
  assert.equal(resolveImageConfig(root).connections["relay-flare"], undefined);
});

test("built-in and custom connections can be renamed", async (t) => {
  const root = await agentDir(t);
  writeImageGenerationSettings({ enabled: true }, root);
  renameImageConnection("grok-imagine", "Imagine", root);
  assert.equal(resolveImageConfig(root).connections["grok-imagine"].label, "Imagine");
  upsertImageCustomConnection({ label: "Flare", provider: "my-relay", model: "gpt-image-2.6-flare" }, root);
  renameImageConnection("flare", "Studio Flare", root);
  assert.equal(resolveImageConfig(root).connections.flare.label, "Studio Flare");
  assert.equal(JSON.parse(await readFile(join(root, "images", "settings.json"), "utf8")).connections["grok-imagine"].label, "Imagine");
});

test("turning the feature on with no connections enables the built-in presets", async (t) => {
  const root = await agentDir(t);
  const snapshot = writeImageGenerationSettings({ enabled: true }, root);
  assert.equal(snapshot.enabled, true);
  assert.equal(snapshot.builtinEnabled[DEFAULT_IMAGE_CONNECTION_ID], true);
  assert.equal(snapshot.builtinEnabled["banana-2"], true);
  assert.equal(resolveImageConfig(root).connections["grok-imagine"].provider, "xai");
});

test("turning off the last connection does not reopen built-ins", async (t) => {
  const root = await agentDir(t);
  writeImageGenerationSettings({ enabled: true }, root);
  writeImageGenerationSettings({
    connections: Object.fromEntries([
      "chatgpt-flare",
      "chatgpt-sunburst",
      "grok-imagine",
      "banana-2",
    ].map((id) => [id, { enabled: id === "grok-imagine" }])),
  }, root);
  const snapshot = writeImageGenerationSettings({ connections: { "grok-imagine": { enabled: false } } }, root);
  assert.equal(snapshot.enabled, true);
  assert.equal(Object.values(snapshot.builtinEnabled).some(Boolean), false);
  assert.deepEqual(resolveImageConfig(root).connections, {});
});

test("default connection must be enabled and follows changes to active connections", async (t) => {
  const root = await agentDir(t);
  writeImageGenerationSettings({ enabled: true }, root);
  writeImageGenerationSettings({ defaultConnection: "banana-2" }, root);
  assert.equal(resolveImageConfig(root).defaultConnection, "banana-2");
  assert.throws(() => writeImageGenerationSettings({ defaultConnection: "missing" }, root), /is not enabled/);
  writeImageGenerationSettings({ connections: { "banana-2": { enabled: false } } }, root);
  assert.equal(resolveImageConfig(root).defaultConnection, "chatgpt-flare");
});

test("custom providers must be discoverable from models.json", async (t) => {
  const root = await agentDir(t);
  assert.equal(isImageProviderConfigured(root, "my-relay"), false);
  await writeFile(join(root, "models.json"), JSON.stringify({ providers: { "my-relay": {} } }));
  assert.equal(isImageProviderConfigured(root, "my-relay"), true);
  assert.equal(isImageProviderConfigured(root, "other-relay"), false);
});
}
