import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeContext, type Api, type Context, type Model, type SimpleStreamOptions } from "@earendil-works/pi-ai";
import plugin, { accountFormOf, CONFIG_PATH, createPortkeyStream, DEFAULT_SWITCHES, defaultConfigPath, discoverGatewayModels, isChatModel, keyName, loadConfig, MAGPIE_PLUGINS_PATH, readConfig, readMagpieOptions, toProviderModels, type PortkeyConfig } from "../index.ts";
import { portkeyLoginForm } from "../src/account.ts";
import { formatError } from "../src/errors.ts";
import { end, textEvents, usage, wireResponse, type WireEvent } from "./wire.ts";

// The catalog with no shared settings, as a fresh install has: never the
// user's own config file.
const MODELS = fileURLToPath(new URL("../models.json", import.meta.url));
const root = dirname(MODELS);
const noSettings = () => readConfig(join(tmpdir(), "portkey-no-such-config.json"), MODELS);
// What the catalog offers: its entries less the hidden ones.
const offered = (config: PortkeyConfig) => config.models.filter((m) => !m.hidden).length;

export const model: Model<Api> = {
  id: "us.anthropic.claude-opus-4-8", name: "Test", provider: "portkey-bedrock", api: "portkey-bedrock-ai-sdk",
  baseUrl: "https://portkey.example/v1", reasoning: true, input: ["text", "image"],
  thinkingLevelMap: { xhigh: "xhigh", max: "max" }, contextWindow: 1_000_000, maxTokens: 64000,
  cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
};
const context: Context = {
  systemPrompt: "You are helpful.",
  messages: [{ role: "user", content: "Hello", timestamp: 0 }],
  tools: [{ name: "lookup", description: "Look up a value", parameters: { type: "object", properties: { q: { type: "string" } } } }],
};

// The account's gateway as pi hands it to streamSimple: the resolved
// base-URL courier among the request headers.
const accountGateway = { "x-portkey-account-base-url": "https://portkey.example/v1" };

async function ask(events = textEvents(), ctx = context, extra: SimpleStreamOptions = {}, target: Model<Api> = model) {
  const captured: { url?: string; init?: RequestInit; body?: any; response?: any; raw: unknown[] } = { raw: [] };
  const stream = createPortkeyStream({ "x-portkey-provider": "@aws-test", "x-portkey-config": "test-config" })(target, normalizeContext(ctx), {
    apiKey: "test-key", reasoning: "max", temperature: 0.2, headers: accountGateway,
    fetch: async (url, init) => {
      captured.url = String(url); captured.init = init; captured.body = JSON.parse(init?.body as string);
      return wireResponse(events);
    },
    onResponse: (response) => { captured.response = response; },
    onProviderStreamEvent: (data) => { captured.raw.push(data); },
    ...extra,
  });
  const seen = [];
  for await (const event of stream) seen.push(structuredClone(event));
  return { captured, seen, message: await stream.result() };
}

test("real Bedrock request: authentication, routing, tools, reasoning, caching and Unicode response", async () => {
  const { captured: c, seen, message } = await ask();
  assert.equal(message.stopReason, "stop", message.errorMessage ?? "");
  assert.deepEqual(message.content, [{ type: "text", text: "Hello 世界 🐦" }]);
  assert.equal(c.url, `https://portkey.example/v1/model/${encodeURIComponent(model.id)}/converse-stream`);
  const headers = new Headers(c.init?.headers);
  assert.equal(headers.get("authorization"), "Bearer test-key");
  assert.equal(headers.get("x-portkey-api-key"), "test-key");
  assert.equal(headers.get("x-portkey-provider"), "@aws-test");
  assert.equal(headers.get("x-portkey-config"), "test-config");
  assert.deepEqual(c.body.system, [{ text: "You are helpful." }, { cachePoint: { type: "default" } }]);
  assert.deepEqual(c.body.messages.at(-1).content.at(-1), { cachePoint: { type: "default" } });
  assert.equal(c.body.toolConfig.tools[0].toolSpec.name, "lookup");
  assert.equal(c.body.inferenceConfig.temperature, undefined); // Bedrock omits sampling while thinking.
  assert.equal(c.body.additionalModelRequestFields.output_config.effort, "max");
  assert.equal(c.body.additionalModelRequestFields.thinking.display, "summarized"); // Otherwise the first token waits for the whole think.
  assert.equal(c.response.status, 200);
  assert.equal(c.response.headers["x-amzn-requestid"], "test-request");
  assert.ok(c.raw.length > 0);
  assert.deepEqual(seen.map((e) => e.type), ["start", "text_start", "text_delta", "text_end", "done"]);
  assert.deepEqual({ ...message.usage, cost: undefined }, { input: 11, output: 7, cacheRead: 3, cacheWrite: 2, totalTokens: 23, cost: undefined });
  assert.ok(Math.abs(message.usage.cost.total - (11 * 5 + 7 * 25 + 3 * 0.5 + 2 * 6.25) / 1_000_000) < 1e-12);
});

test("empty text and length stops remain successful", async () => {
  assert.equal((await ask(textEvents(""))).message.stopReason, "stop");
  const events = textEvents();
  events[events.length - 2] = ["messageStop", { stopReason: "max_tokens" }];
  assert.equal((await ask(events)).message.stopReason, "length");
});

test("content-filtered finishes surface as errors, not silent stops", async () => {
  for (const stopReason of ["content_filtered", "guardrail_intervened"]) {
    const events = textEvents();
    events[events.length - 2] = ["messageStop", { stopReason }];
    const { message } = await ask(events);
    assert.equal(message.stopReason, "error");
    assert.match(message.errorMessage!, /^Response blocked by /);
    assert.match(message.errorMessage!, new RegExp(`stopReason: ${stopReason}`));
    assert.match(message.errorMessage!, stopReason === "guardrail_intervened" ? /guardrail/ : /content filtering/);
  }
});

test("guardrail blocks report what Bedrock says fired", async () => {
  const trace = { guardrail: { inputAssessment: { gr1: {
    topicPolicy: { topics: [{ name: "Finance", type: "DENY", action: "BLOCKED" }] },
    contentPolicy: { filters: [{ type: "VIOLENCE", confidence: "HIGH", action: "BLOCKED" }, { type: "HATE", confidence: "NONE", action: "NONE" }] },
  } } } };
  const events = textEvents();
  events.splice(-2, 2, ["messageStop", { stopReason: "guardrail_intervened" }], ["metadata", { usage, trace }]);
  const { message } = await ask(events);
  assert.equal(message.stopReason, "error");
  assert.match(message.errorMessage!, /input\[gr1\] topicPolicy Finance DENY BLOCKED/);
  assert.match(message.errorMessage!, /input\[gr1\] contentPolicy VIOLENCE BLOCKED, confidence HIGH/);
  assert.doesNotMatch(message.errorMessage!, /HATE/);
});

test("Nova-style redactedContent reasoning survives streaming and replay", async () => {
  // The SDK accumulates opaque redactedContent deltas and emits the whole
  // payload on reasoning-end; Anthropic-style redactedData arrives on deltas.
  const events: WireEvent[] = [
    ["messageStart", { role: "assistant" }],
    ["contentBlockDelta", { contentBlockIndex: 0, delta: { reasoningContent: { redactedContent: "cGFydA==" } } }],
    ["contentBlockDelta", { contentBlockIndex: 0, delta: { reasoningContent: { redactedContent: "Mg==" } } }],
    ["contentBlockStop", { contentBlockIndex: 0 }], ...end(),
  ];
  const { message } = await ask(events);
  assert.equal(message.stopReason, "stop", message.errorMessage ?? "");
  assert.deepEqual(message.content, [
    { type: "thinking", thinking: "", thinkingSignature: "cGFydA==Mg==", redacted: true },
  ]);
  const nova: Model<Api> = { ...model, id: "amazon.nova-2-lite-v1:0", thinkingLevelMap: undefined };
  const replay = await ask(textEvents(), { ...context, messages: [...context.messages, { ...message, model: nova.id }, { role: "user", content: "Continue", timestamp: 1 }] }, {}, nova);
  assert.equal(replay.message.stopReason, "stop", replay.message.errorMessage ?? "");
  const reasoning = replay.captured.body.messages.find((m: any) => m.role === "assistant").content;
  // Non-Anthropic models replay redacted reasoning as Converse's native
  // top-level redactedContent member; Anthropic wraps it in redactedReasoning.
  assert.equal(reasoning[0].reasoningContent.redactedContent, "cGFydA==Mg==");
  const anthropicReplay = await ask(textEvents(), { ...context, messages: [...context.messages, message, { role: "user", content: "Continue", timestamp: 1 }] });
  assert.equal(anthropicReplay.captured.body.messages.find((m: any) => m.role === "assistant").content[0].reasoningContent.redactedReasoning.data, "cGFydA==Mg==");
});
test("signed and redacted reasoning survives streaming and replay", async () => {
  const events: WireEvent[] = [
    ["messageStart", { role: "assistant" }],
    ["contentBlockDelta", { contentBlockIndex: 0, delta: { reasoningContent: { text: "Thinking…" } } }],
    ["contentBlockDelta", { contentBlockIndex: 0, delta: { reasoningContent: { signature: "sig-1" } } }],
    ["contentBlockStop", { contentBlockIndex: 0 }],
    ["contentBlockDelta", { contentBlockIndex: 1, delta: { reasoningContent: { data: "cmVkYWN0ZWQ=" } } }],
    ["contentBlockStop", { contentBlockIndex: 1 }], ...end(),
  ];
  const { message } = await ask(events);
  assert.equal(message.stopReason, "stop", message.errorMessage ?? "");
  assert.deepEqual(message.content, [
    { type: "thinking", thinking: "Thinking…", thinkingSignature: "sig-1" },
    { type: "thinking", thinking: "", thinkingSignature: "cmVkYWN0ZWQ=", redacted: true },
  ]);
  const replay = await ask(textEvents(), { ...context, messages: [...context.messages, message, { role: "user", content: "Continue", timestamp: 1 }] });
  assert.equal(replay.message.stopReason, "stop", replay.message.errorMessage ?? "");
  const reasoning = replay.captured.body.messages.find((m: any) => m.role === "assistant").content;
  assert.deepEqual(reasoning[0].reasoningContent.reasoningText, { text: "Thinking…", signature: "sig-1" });
  assert.equal(reasoning[1].reasoningContent.redactedReasoning.data, "cmVkYWN0ZWQ=");
});

function toolEvents(input: string): WireEvent[] {
  return [
    ["messageStart", { role: "assistant" }],
    ["contentBlockStart", { contentBlockIndex: 0, start: { toolUse: { toolUseId: "call_1", name: "lookup" } } }],
    ["contentBlockDelta", { contentBlockIndex: 0, delta: { toolUse: { input: input.slice(0, 4) } } }],
    ["contentBlockDelta", { contentBlockIndex: 0, delta: { toolUse: { input: input.slice(4) } } }],
    ["contentBlockStop", { contentBlockIndex: 0 }], ...end("tool_use"),
  ];
}

test("tool calls, text/image tool results and user images round-trip", async () => {
  const { message, seen } = await ask(toolEvents('{"q":"世界"}'));
  assert.equal(message.stopReason, "toolUse", message.errorMessage ?? "");
  assert.deepEqual(message.content, [{ type: "toolCall", id: "call_1", name: "lookup", arguments: { q: "世界" } }]);
  assert.equal(seen.filter((e) => e.type === "toolcall_end").length, 1);
  const image = { type: "image" as const, data: "iVBORw0KGgo=", mimeType: "image/png" };
  for (const isError of [false, true]) {
    const replay = await ask(textEvents(), { ...context, messages: [
      { role: "user", content: [{ type: "text", text: "See this" }, image], timestamp: 0 }, message,
      { role: "toolResult", toolCallId: "call_1", toolName: "lookup", content: [{ type: "text", text: "result" }, image], isError, timestamp: 1 },
    ] });
    assert.equal(replay.message.stopReason, "stop", replay.message.errorMessage ?? "");
    assert.ok(replay.captured.body.messages[0].content.some((c: any) => c.image?.format === "png"));
    const turn = replay.captured.body.messages.at(-1).content;
    const result = turn.find((c: any) => c.toolResult)?.toolResult;
    assert.ok(result.content.some((c: any) => c.text.includes("result")));
    // Claude takes no image in an error result: it follows the result in the
    // same turn, captioned. A result that is no error keeps its image.
    assert.equal(result.content.some((c: any) => c.image?.format === "png"), !isError);
    if (isError) {
      assert.match(result.content[0].text, /^Error: result/);
      const after = turn.slice(turn.findIndex((c: any) => c.toolResult) + 1);
      assert.match(after[0].text, /error result of tool call call_1 \(lookup\)/);
      assert.equal(after[1].image?.format, "png");
    }
  }
});

test("parallel tool calls and interleaved reasoning stream as separate blocks", async () => {
  const events: WireEvent[] = [
    ["messageStart", { role: "assistant" }],
    // Bedrock auto-registers a reasoning block on first reasoning-delta; an
    // explicit bare start would be typed as text and break the sequence.
    ["contentBlockDelta", { contentBlockIndex: 0, delta: { reasoningContent: { text: "Plan: call both" } } }],
    ["contentBlockDelta", { contentBlockIndex: 0, delta: { reasoningContent: { signature: "sig-p" } } }],
    ["contentBlockStop", { contentBlockIndex: 0 }],
    ["contentBlockStart", { contentBlockIndex: 1, start: { toolUse: { toolUseId: "call_a", name: "lookup" } } }],
    ["contentBlockStart", { contentBlockIndex: 2, start: { toolUse: { toolUseId: "call_b", name: "lookup" } } }],
    ["contentBlockDelta", { contentBlockIndex: 1, delta: { toolUse: { input: '{"q":' } } }],
    ["contentBlockDelta", { contentBlockIndex: 2, delta: { toolUse: { input: '{"q":"b"}' } } }],
    ["contentBlockDelta", { contentBlockIndex: 1, delta: { toolUse: { input: '"a"}' } } }],
    ["contentBlockStop", { contentBlockIndex: 1 }],
    ["contentBlockStop", { contentBlockIndex: 2 }],
    ["contentBlockStart", { contentBlockIndex: 3, start: {} }],
    ["contentBlockDelta", { contentBlockIndex: 3, delta: { text: "done" } }],
    ["contentBlockStop", { contentBlockIndex: 3 }],
    ...end("tool_use"),
  ];
  const { message, seen } = await ask(events);
  assert.equal(message.stopReason, "toolUse", message.errorMessage ?? "");
  assert.deepEqual(message.content.map((c) => c.type), ["thinking", "toolCall", "toolCall", "text"]);
  const [thinking, toolA, toolB, text] = message.content as any[];
  assert.equal(thinking.thinking, "Plan: call both");
  assert.equal(thinking.thinkingSignature, "sig-p");
  assert.deepEqual(toolA.arguments, { q: "a" });
  assert.deepEqual(toolB.arguments, { q: "b" });
  assert.equal(toolA.id, "call_a");
  assert.equal(toolB.id, "call_b");
  assert.equal(text.text, "done");
  assert.equal(seen.filter((e) => e.type === "toolcall_end").length, 2);
  assert.equal(seen.filter((e) => e.type === "thinking_end").length, 1);
});

test("foreign unsigned thinking becomes text", async () => {
  const foreign = { ...model, provider: "other" };
  const { message, captured } = await ask(textEvents(), { ...context, messages: [
    ...context.messages,
    { role: "assistant", api: foreign.api, provider: foreign.provider, model: foreign.id, content: [{ type: "thinking", thinking: "Foreign reasoning" }], usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: 0 },
    { role: "user", content: "Continue", timestamp: 1 },
  ] });
  assert.equal(message.stopReason, "stop", message.errorMessage ?? "");
  assert.ok(captured.body.messages.some((m: any) => m.content.some((c: any) => c.text === "Foreign reasoning")));
});

test("payload replacement, tool-choice none and observer errors", async () => {
  const { captured, message } = await ask(textEvents(), context, {
    toolChoice: "none", reasoning: undefined,
    onPayload: (body) => ({ ...body as object, custom: "modified" }),
    onProviderStreamEvent: () => { throw Error("observer failed"); },
  });
  assert.equal(message.stopReason, "stop", message.errorMessage ?? "");
  assert.equal(captured.body.custom, "modified");
  assert.equal(captured.body.toolConfig, undefined);
});

test("a failure that may pass is sent again on the same account, and the last reply reaches magpie", async () => {
  // Retrying here, not in Portkey's gateway: the gateway's retry takes an
  // inline x-portkey-config, which a Portkey organization blocking inline
  // configs refuses, and which replaces a default config on the API key.
  // The same account, so its prompt cache is read again; magpie moving to
  // another account starts with none.
  const throttled = () => new Response(JSON.stringify({ message: "Slow down", type: "throttlingException" }), { status: 429, headers: { "retry-after": "0", "content-type": "application/json" } });
  const sent: Array<{ body: string; headers: Headers }> = [];
  let response;
  const keep = (init?: RequestInit) => { sent.push({ body: String(init?.body), headers: new Headers(init?.headers) }); };
  // Every try refused: retried twice by default, and magpie is handed the
  // last 429 and its Retry-After, so its own failover still works.
  const failed = await ask([], context, {
    fetch: async (_url, init) => { keep(init); return throttled(); },
    onResponse: (r) => { response = r; },
  });
  assert.equal(sent.length, 3);
  assert.equal(failed.message.stopReason, "error");
  assert.match(failed.message.errorMessage!, /HTTP 429/);
  assert.deepEqual(response, { status: 429, headers: { "content-type": "application/json", "retry-after": "0" } });
  // Each try is the same request, and none asks the gateway to retry.
  assert.ok(sent.every((s) => s.body === sent[0].body));
  assert.ok(sent.every((s) => s.headers.get("x-portkey-config") === "test-config"));
  // Refused once, then served: the answer comes through, and magpie hears of
  // the success only.
  sent.length = 0;
  const served = await ask(textEvents(), context, {
    fetch: async (_url, init) => { keep(init); return sent.length === 1 ? throttled() : wireResponse(textEvents()); },
    onResponse: (r) => { response = r; },
  });
  assert.equal(sent.length, 2);
  assert.equal(served.message.stopReason, "stop", served.message.errorMessage ?? "");
  assert.equal((response as any).status, 200);
});

test("only a failure that may pass is retried, and only for as long as it may", async () => {
  const count = async (reply: () => Response, switches: Partial<Pick<PortkeyConfig, "retry">> = {}) => {
    let calls = 0;
    const stream = createPortkeyStream({}, { ...DEFAULT_SWITCHES, ...switches })(model, normalizeContext(context), {
      apiKey: "k", headers: accountGateway,
      fetch: async () => { calls++; return reply(); },
    });
    await stream.result();
    return calls;
  };
  const status = (code: number, headers: Record<string, string> = {}) => () =>
    new Response(JSON.stringify({ message: "no" }), { status: code, headers: { "content-type": "application/json", "retry-after": "0", ...headers } });
  // Sent again: rate limited, timed out, the upstream failing.
  for (const code of [429, 408, 500, 502, 503, 504, 529]) assert.equal(await count(status(code)), 3, `HTTP ${code}`);
  // Not sent again: the request itself is refused, and would be again.
  for (const code of [400, 401, 403, 404, 412, 446]) assert.equal(await count(status(code)), 1, `HTTP ${code}`);
  // retry 0: one try; 5: six.
  assert.equal(await count(status(429), { retry: 0 }), 1);
  assert.equal(await count(status(429), { retry: 5 }), 6);
  // A wait of a minute or more is not waited: magpie hears of it at once and
  // can try another account.
  assert.equal(await count(status(429, { "retry-after": "60" })), 1);
  assert.equal(await count(status(429, { "retry-after-ms": "120000" })), 1);
});

test("the waits between tries follow Retry-After, else back off from a second, and an abort ends them", async () => {
  const waits: number[] = [];
  const realSetTimeout = globalThis.setTimeout;
  // Record the waits asked for, and wait none of them.
  globalThis.setTimeout = ((fn: () => void, ms?: number) => { if (ms && ms >= 500) waits.push(ms); return realSetTimeout(fn, 0); }) as typeof setTimeout;
  try {
    const run = async (headers: Record<string, string>, retry = 3) => {
      waits.length = 0;
      const stream = createPortkeyStream({}, { ...DEFAULT_SWITCHES, retry })(model, normalizeContext(context), {
        apiKey: "k", headers: accountGateway,
        fetch: async () => new Response("{}", { status: 503, headers }),
      });
      await stream.result();
      return [...waits];
    };
    // No word from the upstream: 1s, 2s, 4s.
    assert.deepEqual(await run({}), [1000, 2000, 4000]);
    // Its word, in seconds or milliseconds.
    assert.deepEqual(await run({ "retry-after": "3" }, 2), [3000, 3000]);
    assert.deepEqual(await run({ "retry-after-ms": "1500" }, 2), [1500, 1500]);
    // More than a minute of waiting in all is not waited: 25s, 25s, then a
    // third 25s would pass a minute, so magpie hears of it instead.
    assert.deepEqual(await run({ "retry-after": "25" }), [25000, 25000]);
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
  // An abort while waiting ends the request as aborted, at once.
  const abort = new AbortController();
  let calls = 0;
  const started = Date.now();
  const pending = createPortkeyStream({}, DEFAULT_SWITCHES)(model, normalizeContext(context), {
    apiKey: "k", headers: accountGateway, signal: abort.signal,
    fetch: async () => { calls++; realSetTimeout(() => abort.abort(), 20); return new Response("{}", { status: 503, headers: { "retry-after": "30" } }); },
  }).result();
  const message = await pending;
  assert.equal(message.stopReason, "aborted");
  assert.equal(calls, 1);
  assert.ok(Date.now() - started < 5000, "the 30s wait was not waited out");
});

test("a failure names the gateway's trace and says why it refused", async () => {
  const refused = async (status: number, body: unknown, headers: Record<string, string> = {}) => {
    const { message } = await ask([], context, {
      fetch: async () => new Response(typeof body === "string" ? body : JSON.stringify(body), {
        status, headers: { "content-type": "application/json", "x-portkey-trace-id": "trace-abc-123", "retry-after": "0", ...headers },
      }),
    });
    return message.errorMessage ?? "";
  };
  // Portkey's own refusal: its words, its code, and the trace to find it by.
  const portkey = await refused(403, { message: "Portkey Error: Forbidden!. Error Code: 033", error: { code: "033" } });
  assert.match(portkey, /^Portkey refused the request \(HTTP 403\)/);
  assert.match(portkey, /Error Code: 033/);
  assert.match(portkey, /Portkey trace id: trace-abc-123/);
  assert.match(portkey, /API key's scopes/);
  assert.doesNotMatch(portkey, /Chat is unaffected/);
  // A budget is something the user can fix.
  const budget = await refused(412, { message: "Budget exhausted" });
  assert.match(budget, /a budget is exhausted \(HTTP 412\)/);
  assert.match(budget, /Portkey trace id: trace-abc-123/);
  // AWS's refusal names the action, and says chat is what broke; the account
  // in it stays out of the message, the SDK's copy of the body included.
  const aws = { Message: "User: arn:aws:iam::123456789012:user/PortkeyUser is not authorized to perform: bedrock:InvokeModelWithResponseStream" };
  const iam = await refused(403, aws);
  assert.match(iam, /^AWS denied bedrock:InvokeModelWithResponseStream/);
  assert.match(iam, /Allow bedrock:InvokeModelWithResponseStream on the AWS principal/);
  assert.doesNotMatch(iam, /123456789012/);
  assert.doesNotMatch(iam, /Chat is unaffected/);
  // Throttling is not a refusal: it keeps the SDK's wording, with the trace.
  const throttled = await refused(429, { message: "Slow down" });
  assert.doesNotMatch(throttled, /Portkey refused/);
  assert.match(throttled, /HTTP 429/);
  assert.match(throttled, /Portkey trace id: trace-abc-123/);
  // A gateway that sends no trace id is not invented one.
  const bare = await refused(500, "boom", { "x-portkey-trace-id": "" });
  assert.match(bare, /HTTP 500/);
  assert.doesNotMatch(bare, /trace id/);
  // A failure the gateway does not own is no refusal: a 502 is the gateway
  // down, and the SDK's own account of it is kept. Nobody is sent to check
  // their key's scopes over it.
  const down = await refused(502, "<html><body>502 Bad Gateway</body></html>");
  assert.doesNotMatch(down, /scopes|refused|answered HTTP 502/);
  assert.match(down, /HTTP 502/);
  assert.match(down, /Portkey trace id: trace-abc-123/);
  // Nothing quoted, nothing shown as quoted.
  assert.doesNotMatch(await refused(403, null), /""/);
  // An organization's Block Inline Configs, with the body Portkey documents
  // for it: the code is named, and so is the setting the user changes.
  const blocked = (code: string, field: string) => ({
    status: "failure",
    error: { code, message: `Inline ${field} is not allowed when saved-only mode is enabled.`, field },
    message: `Inline ${field} is not allowed when saved-only mode is enabled.`,
  });
  const provider = await refused(400, blocked("inline_provider_blocked", "x-portkey-provider"));
  assert.match(provider, /^Portkey refused the request: inline_provider_blocked \(HTTP 400\)/);
  assert.match(provider, /@your-provider/);
  assert.match(provider, /Portkey trace id: trace-abc-123/);
  const config = await refused(400, blocked("inline_config_blocked", "x-portkey-config"));
  assert.match(config, /inline_config_blocked/);
  assert.match(config, /configId/);
  assert.match(await refused(400, blocked("inline_forward_headers_blocked", "x-portkey-forward-headers")), /forward_headers/);
  assert.match(await refused(400, blocked("inline_custom_host_blocked", "x-portkey-custom-host")), /custom host/);
  // A Bedrock 400 is not Portkey's policy, and keeps the SDK's wording.
  const invalid = await refused(400, { message: "messages: field required", type: "validationException" });
  assert.doesNotMatch(invalid, /Portkey refused|saved/);
  assert.match(invalid, /HTTP 400/);
  // A guardrail: one that refuses DO NOT TRACK is told to turn logging on.
  const debug = await refused(446, { error: { message: "Header Check failed: x-portkey-debug matched false" } });
  assert.match(debug, /^A Portkey guardrail denied the request \(HTTP 446\)/);
  assert.match(debug, /turn the log switch on/);
  const other = await refused(446, { error: { message: "PII detected" } });
  assert.match(other, /organization's policy/);
  assert.doesNotMatch(other, /log switch/);
});

test("a timeout is reported as one, not as a user abort", async () => {
  const result = await ask([], context, { timeoutMs: 20, fetch: async (_url, init) => {
    return new Promise<Response>((_resolve, reject) => {
      init?.signal!.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
    });
  } });
  assert.equal(result.message.stopReason, "error");
  assert.match(result.message.errorMessage!, /timed out: nothing came for 20 ms/);
});

test("bare ids take per-family defaults", () => {
  const temp = mkdtempSync(join(tmpdir(), "portkey-bare-"));
  try {
    const path = join(temp, "config.json");
    writeFileSync(path, JSON.stringify({ models: ["us.anthropic.claude-opus-6-1", "meta.llama-x-1"] }));
    const config = readConfig(path, MODELS);
    const models: any[] = toProviderModels(config.models, config.headers);
    const claude = models.find((m) => m.id === "us.anthropic.claude-opus-6-1");
    const llama = models.find((m) => m.id === "meta.llama-x-1");
    assert.equal(claude.contextWindow, 1_000_000);
    assert.equal(claude.reasoning, true);
    // A Claude this catalog does not know yet still has xhigh and max.
    assert.deepEqual(claude.thinkingLevelMap, { xhigh: "xhigh", max: "max", off: null });
    assert.equal(llama.reasoning, false);
    assert.deepEqual(llama.input, ["text"]);
    assert.equal(llama.maxTokens, 8192);
    // Catalog entries keep what they declare.
    assert.equal(models.find((m) => m.id === "us.anthropic.claude-haiku-4-5-20251001-v1:0").contextWindow, 200_000);
  } finally { rmSync(temp, { recursive: true }); }
});

test("aborting a request terminates as aborted", async () => {
  const abort = new AbortController();
  const pending = ask([], context, { signal: abort.signal, fetch: async (_url, init) => {
    return new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal!;
      if (signal.aborted) reject(signal.reason);
      else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  } });
  abort.abort();
  assert.equal((await pending).message.stopReason, "aborted");
});

test("missing key, malformed tool JSON, truncated stream and provider errors fail", async () => {
  assert.equal((await ask([], context, { apiKey: undefined })).message.stopReason, "error");
  assert.equal((await ask(textEvents().slice(0, 3))).message.stopReason, "error");
  const failed = await ask([["validationException", { message: "context_length_exceeded" }]]);
  assert.equal(failed.message.stopReason, "error");
  assert.match(failed.message.errorMessage!, /^Bedrock validationException: context_length_exceeded \(HTTP 400\)/);
});

test("rejects secrets embedded in the config", () => {
  const temp = mkdtempSync(join(tmpdir(), "portkey-config-"));
  try {
    const path = join(temp, "config.json");
    const models = join(temp, "models.json");
    writeFileSync(models, '["model-1"]');
    writeFileSync(path, JSON.stringify({ baseUrl: "https://example.com", apiKey: "secret" }));
    assert.throws(() => readConfig(path, models), /secret/);
    writeFileSync(path, JSON.stringify({ baseUrl: "https://example.com", headers: { Authorization: "secret" } }));
    assert.throws(() => readConfig(path, models), /secret/);
  } finally { rmSync(temp, { recursive: true }); }  let registered: any;
  plugin({ registerProvider: (id: string, options: unknown) => { registered = { id, options }; } } as any);
  assert.equal(registered.id, "portkey-bedrock");
  assert.equal(registered.options.models.length, offered(noSettings()));
  // The catalog ends with the non-Anthropic extras; check a known entry's shape.
  const nova = registered.options.models.find((m: any) => m.id === "amazon.nova-pro-v1:0");
  assert.equal(nova.maxTokens, 10_000);
  assert.deepEqual(nova.input, ["text", "image"]);
  assert.equal(typeof registered.options.refreshModels, "function");
  // The provider has no gateway of its own: its registered endpoint resolves
  // nowhere, and every request goes to its account's gateway instead.
  assert.match(registered.options.baseUrl, /\.invalid\//);
});

test("a request without an account gateway is refused before anything is sent", async () => {
  let sent = false;
  const stream = createPortkeyStream({})(model, normalizeContext(context), {
    apiKey: "pk-keep-me-home",
    fetch: async () => { sent = true; return wireResponse(textEvents()); },
  });
  const message = await stream.result();
  assert.equal(message.stopReason, "error");
  assert.match(message.errorMessage!, /carries no gateway/);
  assert.equal(sent, false);
});

// A form sign-in's credential: the key plus the account's gateway and route.
const formCredential = {
  type: "oauth", access: "pk-test", refresh: "pk-test", expires: 4_102_444_800_000,
  env: { PORTKEY_BASE_URL: "https://portkey.example/v1", PORTKEY_PROVIDER: "@aws-test" },
};
const discoveryContext = (overrides: Record<string, unknown> = {}) => ({
  credential: formCredential,
  baseUrl: "https://ignored.example/v1",
  allowNetwork: true,
  signal: new AbortController().signal,
  ...overrides,
});

test("model discovery merges gateway models with the catalog", async () => {
  const config = noSettings();
  let sent: { url: string; init: RequestInit } | undefined;
  const send = async (url: any, init: any) => {
    sent = { url: String(url), init };
    // Portkey's integrated list, as it answers: @provider/id, the bare id as slug.
    return new Response(JSON.stringify({
      object: "list",
      data: [
        { id: "@aws-test/us.anthropic.claude-sonnet-5-5", slug: "us.anthropic.claude-sonnet-5-5", object: "model" },
        { id: "vendor.custom-model-v1:0", name: "Custom Model" },
        "vendor.string-model-v1:0",
        { id: "@aws-test/us.anthropic.claude-opus-9-9", slug: "us.anthropic.claude-opus-9-9" },
        { id: "@aws-test/us.anthropic.claude-3-7-sonnet-20250219-v1:0", slug: "us.anthropic.claude-3-7-sonnet-20250219-v1:0" },
        { id: "@aws-test/us.amazon.nova-2-pro-v1:0", slug: "us.amazon.nova-2-pro-v1:0" },
        // No chat model, so not offered.
        { id: "@aws-test/cohere.rerank-v3-5:0", slug: "cohere.rerank-v3-5:0" },
        { id: "@aws-test/amazon.titan-embed-text-v2:0", slug: "amazon.titan-embed-text-v2:0" },
      ],
    }), { status: 200 });
  };
  const merged = await discoverGatewayModels(config, discoveryContext() as any, send as any);

  // The list is the picker, in its order; catalog entries keep their metadata.
  assert.deepEqual(merged.map((m: any) => m.id), [
    "us.anthropic.claude-sonnet-5-5", "vendor.custom-model-v1:0", "vendor.string-model-v1:0",
    "us.anthropic.claude-opus-9-9", "us.anthropic.claude-3-7-sonnet-20250219-v1:0", "us.amazon.nova-2-pro-v1:0",
  ]);
  const known = merged[0] as any;
  assert.equal(known.name, "Claude Sonnet 5.5 (US)");
  assert.equal(known.cost.input, 2.2);

  const custom = merged[1] as any;
  assert.equal(custom.name, "Custom Model");
  assert.equal(custom.reasoning, false);
  assert.deepEqual(custom.input, ["text"]);
  assert.equal(custom.contextWindow, 128_000);
  assert.equal(custom.maxTokens, 8192);

  // Claude and Nova ids beyond the catalog get their family's defaults, by version.
  const future = merged[3] as any;
  assert.equal(future.reasoning, true);
  assert.deepEqual(future.input, ["text", "image"]);
  assert.equal(future.contextWindow, 1_000_000);
  assert.equal(future.maxTokens, 128_000);
  assert.deepEqual(future.thinkingLevelMap, { xhigh: "xhigh", max: "max", off: null });
  const old = merged[4] as any;
  assert.equal(old.contextWindow, 200_000);
  assert.equal(old.reasoning, true);
  assert.equal(old.thinkingLevelMap, undefined);
  const nova = merged[5] as any;
  assert.equal(nova.reasoning, true);
  assert.equal(nova.contextWindow, 1_000_000);

  assert.equal(sent!.url, "https://portkey.example/v1/models");
  const headers = new Headers(sent!.init.headers);
  assert.equal(headers.get("x-portkey-api-key"), "pk-test");
  assert.equal(headers.get("authorization"), "Bearer pk-test");
  assert.equal(headers.get("x-portkey-fetch-integrated-models"), "true");
  // The account's own route; the base-URL courier never reaches the gateway.
  assert.equal(headers.get("x-portkey-provider"), "@aws-test");
  assert.equal(headers.get("x-portkey-account-base-url"), null);
});

test("model discovery fails closed and keeps the catalog", async () => {
  const config = noSettings();
  const offline = await discoverGatewayModels(config, discoveryContext({ allowNetwork: false }) as any, async () => {
    throw new Error("must not be called");
  });
  assert.equal(offline.length, offered(config));

  // A gateway without a model list is fine and says nothing.
  const quiet: string[] = [];
  const kept = await discoverGatewayModels(config, discoveryContext() as any, async () => new Response("no route", { status: 404 }), (m) => quiet.push(m));
  assert.equal(kept.length, offered(config));
  assert.deepEqual(quiet, []);

  // Other failures surface so magpie logs them.
  await assert.rejects(
    () => discoverGatewayModels(config, discoveryContext() as any, async () => new Response("boom", { status: 500 })),
    /answered 500/,
  );
  // A credential without the form's routing (a key sign-in from before the
  // form existed) lists nothing rather than guess a gateway for its key.
  for (const credential of [{ type: "oauth" }, { type: "api_key", key: "pk-old" }]) {
    await assert.rejects(
      () => discoverGatewayModels(config, discoveryContext({ credential }) as any, async () => {
        throw new Error("must not be called");
      }),
      /carries no gateway/,
    );
  }
});

test("a refused model list keeps the catalog and says why", async () => {
  const config = noSettings();
  const refused = async (response: Response) => {
    const logged: string[] = [];
    const models = await discoverGatewayModels(config, discoveryContext() as any, async () => response, (m) => logged.push(m));
    assert.equal(models.length, offered(config));
    assert.equal(logged.length, 1);
    return logged[0];
  };
  // Portkey's own refusal, as its gateway answers it: a code, no reason.
  const portkey = await refused(new Response(JSON.stringify({
    status: "failure",
    message: "Portkey Error: Forbidden!. Error Code: 033",
    error: { message: "Portkey Error: Forbidden!. Error Code: 033", code: "033" },
  }), { status: 403 }));
  assert.match(portkey, /^portkey-bedrock: Portkey refused the request \(HTTP 403\) Portkey Error: Forbidden!\. Error Code: 033\. Chat is unaffected; the built-in catalog stays\. /);
  // The catalog is said to stay once, not twice.
  assert.equal(portkey.match(/built-in catalog/g)?.length, 1);
  assert.match(portkey, /completions\.write/);
  // The gateway says the same thing twice in that body; it is quoted once.
  assert.equal(portkey.match(/Error Code: 033/g)?.length, 1);
  // AWS's refusal rides in the body, as in issue #1: the gateway passes the
  // IAM message on without a status of its own.
  const aws = JSON.stringify({ Context: null, Message: "User: arn:aws:iam::123456789012:user/PortkeyUser is not authorized to perform: bedrock:ListFoundationModels because no identity-based policy allows the bedrock:ListFoundationModels action" });
  for (const response of [new Response(aws, { status: 403 }), new Response(JSON.stringify({ error: { message: `Invalid response received from bedrock: ${aws}` } }), { status: 200 })]) {
    const message = await refused(response);
    assert.match(message, /AWS denied bedrock:ListFoundationModels/);
    assert.match(message, /Chat is unaffected/);
    assert.doesNotMatch(message, /123456789012/);
  }
  // An empty or unreadable list is not a refusal, but still leaves a trace.
  assert.match(await refused(new Response(JSON.stringify({ data: [] }), { status: 200 })), /provider listed no models/);
  assert.match(await refused(new Response(JSON.stringify({ data: [{ slug: "cohere.rerank-v3-5:0" }] }), { status: 200 })), /allows no chat model/);
  assert.match(await refused(new Response("<html>502</html>", { status: 200 })), /HTTP 200/);
  // The organization's policy refusing the list keeps the catalog too, and
  // does not claim chat is fine: the same policy refuses chat.
  const policy = await refused(new Response(JSON.stringify({ status: "failure", error: { code: "inline_provider_blocked", message: "Inline provider names are not allowed when saved-only mode is enabled.", field: "x-portkey-provider" } }), { status: 400 }));
  assert.match(policy, /inline_provider_blocked/);
  assert.match(policy, /built-in catalog stays/);
  assert.doesNotMatch(policy, /Chat is unaffected/);
  assert.match(await refused(new Response(JSON.stringify({ error: { message: "x-portkey-debug matched" } }), { status: 446 })), /log switch/);
});

test("the config lives in magpie's folder; the old file beside index.ts is read until it exists", () => {
  // The preload (test/isolate-home.ts) redirects both away from the real files.
  assert.equal(CONFIG_PATH, process.env.PORTKEY_BEDROCK_CONFIG);
  assert.equal(MAGPIE_PLUGINS_PATH(), process.env.PORTKEY_BEDROCK_PLUGINS);
  const temp = mkdtempSync(join(tmpdir(), "portkey-path-"));
  try {
    const path = join(temp, "config.json");
    const legacy = join(temp, "config.local.json");
    assert.equal(defaultConfigPath(path, legacy), path);
    writeFileSync(legacy, "{}");
    assert.equal(defaultConfigPath(path, legacy), legacy);
    writeFileSync(path, "{}");
    assert.equal(defaultConfigPath(path, legacy), path);
  } finally { rmSync(temp, { recursive: true }); }
});

test("model entries are checked field by field", () => {
  const temp = mkdtempSync(join(tmpdir(), "portkey-fields-"));
  try {
    const path = join(temp, "config.json");
    const read = (entry: unknown) => {
      writeFileSync(path, JSON.stringify({ models: [entry] }));
      return readConfig(path, MODELS);
    };
    const id = "us.anthropic.claude-x";
    for (const [entry, error] of [
      [{ id, contextwindow: 1 }, /\(us\.anthropic\.claude-x\): unknown field contextwindow/],
      [{ id, name: 1 }, /name must be a string/],
      [{ id, reasoning: "yes" }, /reasoning must be true or false/],
      [{ id, hidden: "yes" }, /hidden must be true or false/],
      [{ id, contextWindow: "1M" }, /contextWindow must be a whole number/],
      [{ id, maxTokens: 0 }, /maxTokens must be a whole number/],
      [{ id, input: "image" }, /input must be a list/],
      [{ id, input: ["text", "audio"] }, /input must be a list/],
      [{ id, cost: 5 }, /cost must be an object/],
      [{ id, cost: { inptu: 1 } }, /unknown cost field inptu/],
      [{ id, cost: { input: "4" } }, /cost\.input must be a price/],
      [{ id, cost: { input: -1 } }, /cost\.input must be a price/],
      [{ id, thinkingLevelMap: [] }, /thinkingLevelMap must be an object/],
      [{ id, thinkingLevelMap: { ultra: "max" } }, /thinkingLevelMap\.ultra is not a thinking level/],
      [{ id, thinkingLevelMap: { max: 1 } }, /thinkingLevelMap\.max must be a level name or null/],
    ] as const) assert.throws(() => read(entry), error as RegExp, JSON.stringify(entry));
    // A full entry and the bundled catalog pass.
    read({ id, name: "X", reasoning: true, thinkingLevelMap: { xhigh: "xhigh", max: null }, input: ["text", "image"],
      contextWindow: 1_000_000, maxTokens: 128_000, cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 } });
    assert.ok(noSettings().models.length > 0);
  } finally { rmSync(temp, { recursive: true }); }
});

test("a broken config falls back to the catalog and says why", () => {
  const temp = mkdtempSync(join(tmpdir(), "portkey-broken-"));
  try {
    const path = join(temp, "config.json");
    const logged: string[] = [];
    writeFileSync(path, "{ not json");
    const config = loadConfig(path, MODELS, (m) => logged.push(m));
    assert.equal(config.models.length, noSettings().models.length);
    // A config that cannot be read logs nothing either.
    assert.equal(config.log, false);
    assert.match(logged[0], /ignoring .*config\.json, using the built-in catalog only: Unable to read/);
    writeFileSync(path, JSON.stringify({ models: [{ id: "x", contextwindow: 1 }] }));
    loadConfig(path, MODELS, (m) => logged.push(m));
    assert.match(logged[1], /unknown field contextwindow/);
    // A good config loads quietly.
    writeFileSync(path, JSON.stringify({ models: ["us.anthropic.claude-x"] }));
    assert.equal(loadConfig(path, MODELS, (m) => logged.push(m)).models.at(-1)!.id, "us.anthropic.claude-x");
    assert.equal(logged.length, 2);
  } finally { rmSync(temp, { recursive: true }); }
});

test("config validation covers headers, models and secret fields", () => {
  const temp = mkdtempSync(join(tmpdir(), "portkey-config-"));
  try {
    const path = join(temp, "config.json");
    const models = join(temp, "models.json");
    const read = (config: unknown, modelsList: unknown = ["model-1"]) => {
      writeFileSync(models, JSON.stringify(modelsList));
      writeFileSync(path, JSON.stringify(config));
      return readConfig(path, models);
    };
    // An empty file is fine: no shared settings.
    assert.deepEqual(read({}).headers, {
      "x-portkey-provider": "$PORTKEY_PROVIDER",
      "x-portkey-account-base-url": "$PORTKEY_BASE_URL",
    });
    // models shape
    assert.throws(() => read({}, []), /non-empty array/);
    assert.throws(() => read({}, [42]), /model ID/);
    // configId type
    assert.throws(() => read({ configId: [] }), /configId must be a string/);
    // log: off unless set to true, and only a boolean is accepted
    assert.equal(read({}).log, false);
    assert.equal(read({ log: true }).log, true);
    assert.equal(read({ log: false }).log, false);
    for (const log of ["false", 0, null]) assert.throws(() => read({ log }), /log must be true or false/);
    // cacheTtl1h is off unless set. retry is 2 unless set (DEFAULT_SWITCHES
    // says why) and 0–5, as Portkey allows five attempts at the most.
    assert.equal(read({}).retry, 2);
    assert.equal(read({ retry: 0 }).retry, 0);
    assert.equal(read({ retry: 5 }).retry, 5);
    for (const retry of [-1, 6, 1.5, "3", null]) assert.throws(() => read({ retry }), /retry must be a whole number from 0 to 5/);
    assert.equal(read({}).cacheTtl1h, false);
    assert.equal(read({ cacheTtl1h: true }).cacheTtl1h, true);
    assert.throws(() => read({ cacheTtl1h: "yes" }), /cacheTtl1h must be true or false/);
    // headers: array, non-string values
    assert.throws(() => read({ headers: [] }), /headers must be an object/);
    assert.throws(() => read({ headers: { "x-ok": 1 } }), /must be a string/);
    // forbidden secret fields other than apiKey
    for (const field of ["api_key", "authToken", "virtualKey"]) {
      assert.throws(() => read({ [field]: "s" }), /secret/);
    }
    // Shared settings join every account's routing templates. baseUrl and
    // provider from an earlier version's file route nothing and are ignored.
    const config = read({ baseUrl: "https://old.example/v1", provider: "old-route", configId: "cfg-1", headers: { "x-custom": "ok" } });
    assert.deepEqual(config.headers, {
      "x-custom": "ok",
      "x-portkey-provider": "$PORTKEY_PROVIDER",
      "x-portkey-account-base-url": "$PORTKEY_BASE_URL",
      "x-portkey-config": "cfg-1",
    });
    // Hidden models: appended by id, override a catalog entry of the same id.
    const extra = read(
      { models: ["us.anthropic.claude-fable-5-2", { id: "model-1", name: "Renamed" }] },
      ["model-1", "model-2"],
    );
    assert.deepEqual(extra.models.map((m) => m.id), ["model-2", "us.anthropic.claude-fable-5-2", "model-1"]);
    assert.equal(extra.models.find((m) => m.id === "model-1")?.name, "Renamed");
    assert.equal(read({ models: [] }).models.length, 1);
    assert.throws(() => read({ models: [42] }), /model ID/);
  } finally { rmSync(temp, { recursive: true }); }
});

// magpie's Options editor opens on package.json's magpie.options when the
// user has saved nothing. Those are the defaults as the user first sees
// them, so they have to be the ones the code falls back to: were they to
// drift, the box would promise one thing and a request do another, until
// the user saved. Checked here rather than trusted, as two places hold them.
test("the options magpie's editor opens on are the defaults the code falls back to", () => {
  const { magpie } = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { magpie: { options?: Record<string, unknown> } };
  assert.deepEqual(magpie.options, DEFAULT_SWITCHES);
});

test("the registered provider carries the switches magpie saved, under the spec magpie saved them as", async () => {
  // magpie's Plugins page files a plugin's options under the spec it was
  // added as, and that is the package name with its version or tag:
  // "@jack-yang/magpie-portkey-bedrock@latest", as a real plugins.json has
  // it. Matched as a whole string the entry was never found, and every
  // switch saved there was ignored without a word (2.6.0, 2.6.1). So each
  // form a spec takes is written here, as magpie writes it (a spec and its
  // options, nothing more), and the request is asked what it carried.
  const name = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).name as string;
  for (const spec of [name, `${name}@latest`, `${name}@2.6.1`, `${name}@^2`]) {
    writeFileSync(MAGPIE_PLUGINS_PATH(), JSON.stringify({ plugins: [
      { spec: "@someone/other-plugin@latest", options: { log: false } },
      { spec, options: { log: true } },
    ] }));
    try {
      let registered: any;
      plugin({ registerProvider: (_id: string, options: unknown) => { registered = options; } } as any);
      const seen = new Headers();
      const stream = registered.streamSimple(model, normalizeContext(context), {
        apiKey: "k", headers: accountGateway,
        fetch: async (_url: any, init: any) => { for (const [k, v] of new Headers(init?.headers)) seen.append(k, v); return wireResponse(textEvents()); },
      });
      assert.equal((await stream.result()).stopReason, "stop");
      // log on, as saved: no DO NOT TRACK header.
      assert.equal(seen.get("x-portkey-debug"), null, `spec ${spec}`);
    } finally {
      rmSync(MAGPIE_PLUGINS_PATH(), { force: true });
    }
  }
});

test("this plugin's entry is found however magpie added it: npm, git or a folder", () => {
  // magpie stores a plugin by the spec it was added as, and nothing else
  // (plugins.json's Entry: spec, off, options). The three kinds are told
  // apart as magpie tells them (plugin.IsPath, plugin.IsGit, plugin.Name).
  const dir = mkdtempSync(join(tmpdir(), "portkey-specs-"));
  const plugins = join(dir, "plugins.json");
  const name = "@jack-yang/magpie-portkey-bedrock";
  const found = (spec: string) => {
    writeFileSync(plugins, JSON.stringify({ plugins: [{ spec, options: { cacheTtl1h: true } }] }));
    return readMagpieOptions(plugins, name, () => {}, root).cacheTtl1h === true;
  };
  try {
    // A folder: by its path, as given or as a file:// URL.
    assert.ok(found(root));
    assert.ok(found(`file://${root}`));
    assert.ok(!found(join(tmpdir(), "some-other-checkout")));
    // A git repository: by the package bun installed it as, which bun keeps
    // beside the spec in the plugins folder's package.json.
    mkdirSync(join(dir, "plugins"));
    writeFileSync(join(dir, "plugins", "package.json"), JSON.stringify({ dependencies: {
      [name]: "github:yangwudong/magpie-portkey-bedrock#v2.6.2",
      "@other/thing": "github:other/thing",
    } }));
    assert.ok(found("github:yangwudong/magpie-portkey-bedrock#v2.6.2"));
    assert.ok(!found("github:other/thing"));
    assert.ok(!found("github:yangwudong/not-installed"));
    // npm: by the package, whatever the version or tag; another package's
    // entry is not this one's, however close its name.
    assert.ok(found(`${name}@latest`));
    assert.ok(!found(`${name}-fork@latest`));
  } finally { rmSync(dir, { recursive: true }); }
});

test("registered refreshModels lists models through the gateway", async () => {
  let registered: any;
  plugin({ registerProvider: (_id: string, options: unknown) => { registered = options; } } as any);
  const original = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({ data: ["vendor.live-model-v1:0"] }), { status: 200 })) as any;
  try {
    const merged = await registered.refreshModels(discoveryContext() as any);
    assert.deepEqual(merged.map((m: any) => m.id), ["vendor.live-model-v1:0"]);
  } finally {
    globalThis.fetch = original;
  }
});

// ---- multi-account routing and the GUI sign-in form --------------------------------

test("account form credentials decode and the login form asks its three fields", async () => {
  // The form-written credential: env routing values beside the key.
  const form = accountFormOf({
    type: "oauth", access: "pk-form", refresh: "pk-form", expires: 4_102_444_800_000, accountId: "Team A",
    env: { PORTKEY_BASE_URL: "https://gw.a.example/v1", PORTKEY_PROVIDER: "@aws-a" },
  });
  assert.deepEqual(form, { baseUrl: "https://gw.a.example/v1", provider: "@aws-a", apiKey: "pk-form", name: "Team A" });

  // Something else entirely decodes to nothing.
  assert.equal(accountFormOf({ type: "oauth", access: "", refresh: "", expires: 0 }), undefined);

  // The registered oauth method asks its three questions in order and
  // returns the credentials. No URL is ever announced: nothing opens a
  // browser. Placeholders are Portkey's public defaults, never the file's.
  let registered: any;
  plugin({ registerProvider: (_id: string, options: unknown) => { registered = options; } } as any);
  const signIn = async (answers: Record<string, string>) => {
    const asked: Array<{ message: string; placeholder?: string }> = [];
    let announcedUrl: string | undefined;
    const credentials = await registered.oauth.login({
      onPrompt: async (prompt: { message: string; placeholder?: string }) => {
        asked.push(prompt);
        return answers[prompt.message] ?? "";
      },
      onAuth: (info: { url?: string }) => { announcedUrl = info.url; },
      onProgress: () => {}, onDeviceCode: () => {}, onSelect: async () => undefined,
    });
    return { credentials, asked, announcedUrl };
  };
  const first = await signIn({
    "Portkey gateway base URL": "https://gw.form.example/v1",
    "Portkey provider slug (x-portkey-provider)": "@aws-form",
    "Portkey API key": "pk-form-a",
  });
  assert.deepEqual(first.asked, [
    { message: "Portkey gateway base URL", placeholder: "https://api.portkey.ai/v1" },
    // The slug's hint is the form a Model Catalog slug takes, not a value.
    { message: "Portkey provider slug (x-portkey-provider)", placeholder: "@your-bedrock-provider" },
    { message: "Portkey API key", placeholder: "pk-…" },
    // The optional name's hint is the name an empty answer gives.
    { message: "Account name (optional, leave empty to use part of the key)", placeholder: "API key pk-f…rm-a" },
  ]);
  assert.equal(first.announcedUrl, undefined);
  // The credential carries the key pi sends per request plus the account's
  // routing env, and never expires into pi's refresh path.
  assert.equal(registered.oauth.getApiKey(first.credentials), "pk-form-a");
  assert.equal(first.credentials.env.PORTKEY_BASE_URL, "https://gw.form.example/v1");
  assert.equal(first.credentials.env.PORTKEY_PROVIDER, "@aws-form");
  assert.ok(first.credentials.expires > Date.now() + 3650 * 24 * 3600 * 1000);
  // No alias given: magpie lists the account by both ends of its key.
  assert.equal(first.credentials.accountId, "API key pk-f…rm-a");

  // A second sign-in right after asks again and saves its own answers:
  // nothing of the first account carries over.
  const second = await signIn({
    "Portkey provider slug (x-portkey-provider)": "@aws-other",
    "Portkey API key": "pk-form-b",
    "Account name (optional, leave empty to use part of the key)": "  Team B  ",
  });
  assert.equal(second.asked.length, 4);
  assert.equal(second.credentials.accountId, "Team B");
  assert.equal(registered.oauth.getApiKey(second.credentials), "pk-form-b");
  // An empty base URL means Portkey's public gateway.
  assert.equal(second.credentials.env.PORTKEY_BASE_URL, "https://api.portkey.ai/v1");
  assert.equal(second.credentials.env.PORTKEY_PROVIDER, "@aws-other");

  // A missing key, a missing slug, or a base URL that isn't one fails the
  // sign-in. The slug has no default: the one there was (aws-bedrock) named
  // no Portkey provider.
  await assert.rejects(() => signIn({ "Portkey provider slug (x-portkey-provider)": "@p" }), /API key is required/);
  await assert.rejects(() => signIn({ "Portkey API key": "pk" }), /provider slug is required.*@your-bedrock-provider/);
  await assert.rejects(() => signIn({ "Portkey gateway base URL": "gw.example", "Portkey provider slug (x-portkey-provider)": "@p", "Portkey API key": "pk" }), /http/);
});

test("per-account headers route the request and the base-URL courier is stripped", async () => {
  const captured: { url?: string; init?: RequestInit } = {};
  const stream = createPortkeyStream({
    "x-portkey-provider": "$PORTKEY_PROVIDER",
    "x-portkey-account-base-url": "$PORTKEY_BASE_URL",
  })(model, normalizeContext(context), {
    apiKey: "acct-key",
    headers: { "x-portkey-provider": "@aws-live", "x-portkey-account-base-url": "https://live.example/v1" } as any,
    fetch: async (url, init) => {
      captured.url = String(url); captured.init = init;
      return wireResponse(textEvents());
    },
  });
  const message = await stream.result();
  assert.equal(message.stopReason, "stop", message.errorMessage ?? "");
  // The account's own gateway and route are used…
  assert.equal(captured.url, "https://live.example/v1/model/" + encodeURIComponent(model.id) + "/converse-stream");
  const headers = new Headers(captured.init?.headers);
  assert.equal(headers.get("x-portkey-provider"), "@aws-live");
  // …and the courier header never reaches the wire.
  assert.equal(headers.get("x-portkey-account-base-url"), null);
});

test("template headers resolve against the account env and are never sent unresolved", async () => {
  const seen: Headers[] = [];
  const send = (env?: Record<string, string>) => createPortkeyStream({
    "x-portkey-provider": "$PORTKEY_PROVIDER",
    "x-portkey-config": "fixed",
  })(model, normalizeContext(context), {
    apiKey: "k",
    env: { PORTKEY_BASE_URL: "https://portkey.example/v1", ...env },
    fetch: async (_url: any, init: any) => {
      seen.push(new Headers(init?.headers));
      return wireResponse(textEvents());
    },
  }).result();
  const withEnv = await send({ PORTKEY_PROVIDER: "@aws-env" });
  const withoutEnv = await send();
  assert.equal(withEnv.stopReason, "stop");
  assert.equal(withoutEnv.stopReason, "stop");
  // The account env answers the template; without one the header is left
  // out instead of carrying its own `$VAR` text. Literal values never change.
  assert.equal(seen[0].get("x-portkey-provider"), "@aws-env");
  assert.equal(seen[0].get("x-portkey-config"), "fixed");
  assert.equal(seen[1].get("x-portkey-provider"), null);
  assert.equal(seen[1].get("x-portkey-config"), "fixed");
});

test("cache points follow the model family and cache retention", async () => {
  const capture = async (extra: SimpleStreamOptions = {}, id = model.id, switches: Partial<Pick<PortkeyConfig, "cacheTtl1h">> = {}) => {
    const captured: any = {};
    // Nova 1 and Llama do not think; only Claude keeps the test model's thinking.
    const custom = /anthropic\./.test(id) ? { ...model, id } : { ...model, id, reasoning: false, thinkingLevelMap: undefined };
    const stream = createPortkeyStream({}, { ...DEFAULT_SWITCHES, ...switches })(custom, normalizeContext(context), {
      apiKey: "k", headers: accountGateway,
      fetch: async (_url, init) => { captured.body = JSON.parse(init!.body as string); return wireResponse(textEvents()); },
      ...extra,
    });
    await stream.result();
    return captured.body;
  };
  // Default: Claude caches at both checkpoints, 5m TTL.
  const claude = await capture();
  assert.deepEqual(claude.system.at(-1), { cachePoint: { type: "default" } });
  assert.deepEqual(claude.messages.at(-1).content.at(-1), { cachePoint: { type: "default" } });
  // Long retention asks for the one-hour TTL.
  const claudeLong = await capture({ cacheRetention: "long" });
  assert.deepEqual(claudeLong.system.at(-1), { cachePoint: { type: "default", ttl: "1h" } });
  // The cacheTtl1h switch asks for it on a caller's behalf: magpie's bridge
  // names no retention, so a checkpoint would otherwise last five minutes.
  const switched = await capture({}, model.id, { cacheTtl1h: true });
  assert.deepEqual(switched.system.at(-1), { cachePoint: { type: "default", ttl: "1h" } });
  assert.deepEqual(switched.messages.at(-1).content.at(-1), { cachePoint: { type: "default", ttl: "1h" } });
  // What the caller asked for still stands over the switch.
  const askedNone = await capture({ cacheRetention: "none" }, model.id, { cacheTtl1h: true });
  assert.equal(askedNone.system.at(-1).cachePoint, undefined);
  // And the switch is for Claude: Nova caches on its own and for five
  // minutes, so its checkpoint is left as it was.
  const nova = await capture({}, "amazon.nova-pro-v1:0", { cacheTtl1h: true });
  assert.deepEqual(nova.system.at(-1), { cachePoint: { type: "default" } });
  // A non-caching family sends no cachePoint blocks at all.
  const llama = await capture({}, "meta.llama3-3-70b-instruct-v1:0");
  assert.equal(llama.system.at(-1).cachePoint, undefined);
  assert.equal(llama.messages.at(-1).content.at(-1).cachePoint, undefined);
  // And a caching model asked for no cache sends none either.
  const none = await capture({ cacheRetention: "none" });
  assert.equal(none.system.at(-1).cachePoint, undefined);
});

test("streaming tool arguments parse incrementally and stay correct", async () => {
  // A long argument split across many deltas: the old quadratic re-parse
  // would still be correct, this locks in that the incremental parser is.
  const value = JSON.stringify({ q: "x".repeat(512), list: Array.from({ length: 64 }, (_, i) => i) });
  const events: WireEvent[] = [
    ["messageStart", { role: "assistant" }],
    ["contentBlockStart", { contentBlockIndex: 0, start: { toolUse: { toolUseId: "call_1", name: "lookup" } } }],
  ];
  for (let i = 0; i < value.length; i += 97) {
    events.push(["contentBlockDelta", { contentBlockIndex: 0, delta: { toolUse: { input: value.slice(i, i + 97) } } }]);
  }
  events.push(["contentBlockStop", { contentBlockIndex: 0 }], ...end("tool_use"));
  const { message } = await ask(events);
  assert.equal(message.stopReason, "toolUse", message.errorMessage ?? "");
  const call = message.content[0] as any;
  assert.deepEqual(call.arguments, JSON.parse(value));
});

test("the switches reach the gateway as headers, and a header set by hand wins", async () => {
  const capture = async (headers: Record<string, string>, switches: Partial<Pick<PortkeyConfig, "log" | "retry">> = {}) => {
    const seen = new Headers();
    const stream = createPortkeyStream(headers, { ...DEFAULT_SWITCHES, ...switches })(model, normalizeContext(context), {
      apiKey: "k", headers: accountGateway,
      fetch: async (_url, init) => { for (const [k, v] of new Headers(init?.headers)) seen.append(k, v); return wireResponse(textEvents()); },
    });
    assert.equal((await stream.result()).stopReason, "stop");
    return seen;
  };
  // log: off unless asked for, which is what the provider registers with.
  assert.equal((await capture({})).get("x-portkey-debug"), "false");
  assert.equal((await capture({}, { log: true })).get("x-portkey-debug"), null);
  assert.equal((await capture({ "x-portkey-debug": "true" })).get("x-portkey-debug"), "true");
  assert.equal((await capture({ "X-Portkey-Debug": "false" }, { log: true })).get("x-portkey-debug"), "false");
  // retry never reaches the gateway as a config, whatever its value: a
  // Portkey organization blocking inline configs would refuse the request,
  // and an inline config would replace a default config on the API key.
  for (const retry of [0, 2, 5]) assert.equal((await capture({}, { retry })).get("x-portkey-config"), null, `retry ${retry}`);
  // A config the user sets is sent as they set it, and nothing is added.
  assert.equal((await capture({ "x-portkey-config": "pc-saved" }, { retry: 3 })).get("x-portkey-config"), "pc-saved");
  assert.equal((await capture({ "X-Portkey-Config": '{"cache":{"mode":"simple"}}' }, { retry: 3 })).get("x-portkey-config"), '{"cache":{"mode":"simple"}}');
});

test("derived account names tell keys apart without showing them", () => {
  // Keys that share a prefix still get different names.
  const a = keyName("Abcd1234567890xyzAAAA");
  const b = keyName("Abcd1234567890xyzBBBB");
  assert.notEqual(a, b);
  assert.equal(a, "API key Abcd…AAAA");
  // The name never carries enough of the key to use it.
  for (const key of ["Abcd1234567890xyzAAAA", "x".repeat(28)]) {
    assert.ok(keyName(key).length - "API key ".length < key.length / 2);
  }
  // A key too short to cut shows none of itself.
  assert.equal(keyName("short"), "API key");
});

// ---- magpie's plugin options: the Plugins page's Options editor ------------------

test("magpie's plugin options sit over the config file, which sits over the defaults", () => {
  const temp = mkdtempSync(join(tmpdir(), "portkey-magpie-"));
  try {
    const configPath = join(temp, "config.json");
    const plugins = join(temp, "plugins.json");
    // The name the plugin looks its entry up by is the package's own, so it
    // is read from package.json rather than repeated here.
    const name = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).name as string;
    const switches = (config: PortkeyConfig) => ({ log: config.log, retry: config.retry, cacheTtl1h: config.cacheTtl1h });
    const load = (logged: string[] = []) =>
      loadConfig(configPath, MODELS, (m) => logged.push(m), readMagpieOptions(plugins, name, (m) => logged.push(m)));
    const writeOptions = (options: unknown, spec: unknown = name) =>
      writeFileSync(plugins, JSON.stringify({ plugins: [{ spec, options }] }));

    // No file, as in plain pi: the config file alone, and it has nothing.
    writeFileSync(configPath, "{}");
    assert.deepEqual(switches(load()), DEFAULT_SWITCHES);
    // The config file…
    writeFileSync(configPath, JSON.stringify({ log: true, retry: 2 }));
    assert.deepEqual(switches(load()), { log: true, retry: 2, cacheTtl1h: false });
    // …and magpie's options over it, each switch on its own.
    writeOptions({ log: false, retry: 4 });
    assert.deepEqual(switches(load()), { log: false, retry: 4, cacheTtl1h: false });
    writeOptions({ cacheTtl1h: true });
    assert.deepEqual(switches(load()), { log: true, retry: 2, cacheTtl1h: true });

    // Only this plugin's entry is read: another plugin's options, or an
    // entry with none, leave the config file's.
    writeOptions({ log: false, retry: 5 }, "some-other-plugin");
    assert.deepEqual(switches(load()), { log: true, retry: 2, cacheTtl1h: false });
    writeOptions(undefined);
    assert.deepEqual(switches(load()), { log: true, retry: 2, cacheTtl1h: false });
    // A file that is not magpie's list at all is no override, and is said.
    writeFileSync(plugins, "{ not json");
    const logged: string[] = [];
    assert.deepEqual(switches(load(logged)), { log: true, retry: 2, cacheTtl1h: false });
    assert.match(logged.at(-1)!, /ignoring magpie's plugin options/);
    rmSync(plugins);

    // A mistyped switch is refused rather than dropped in silence, or a
    // user who believes logging off would have it on.
    writeOptions({ logs: false });
    const warned: string[] = [];
    assert.deepEqual(switches(load(warned)), { log: true, retry: 2, cacheTtl1h: false });
    assert.match(warned.at(-1)!, /unknown field logs \(known: log, retry, cacheTtl1h\)/);
    writeOptions({ retry: 9 });
    load(warned);
    assert.match(warned.at(-1)!, /retry must be a whole number from 0 to 5/);

    // magpie's options still count when the config file is set aside.
    writeOptions({ retry: 1 });
    writeFileSync(configPath, "{ not json");
    assert.deepEqual(switches(load()), { log: false, retry: 1, cacheTtl1h: false });
  } finally { rmSync(temp, { recursive: true }); }
});

// ---- regressions: one test per issue fixed in 2.7.0 ---------------------------------

// A request body and the messages pi saw, for a transcript and a model.
async function sent(messages: Context["messages"], target: Model<Api> = model, extra: SimpleStreamOptions = {}, events = textEvents()) {
  const { captured, message, seen } = await ask(events, { ...context, messages }, extra, target);
  return { body: captured.body, message, seen };
}
const own = { api: model.api, provider: model.provider, model: model.id, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, timestamp: 1 };

test("B2: an aborted or failed turn is not replayed, and the conversation goes on", async () => {
  for (const stopReason of ["aborted", "error"] as const) {
    const { body, message } = await sent([
      { role: "user", content: "Hello", timestamp: 0 },
      { ...own, role: "assistant", stopReason, content: [{ type: "toolCall", id: "call_half", name: "lookup", arguments: {} }] },
      { role: "user", content: "Again", timestamp: 2 },
    ]);
    assert.equal(message.stopReason, "stop", message.errorMessage ?? "");
    // One user turn: Converse takes no two in a row.
    assert.deepEqual(body.messages.map((m: any) => m.role), ["user"]);
    assert.ok(!JSON.stringify(body).includes("call_half"));
  }
});

test("B2: a tool call left without a result is given an error result", async () => {
  const { body, message } = await sent([
    { role: "user", content: "Hello", timestamp: 0 },
    { ...own, role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "call_lost", name: "lookup", arguments: {} }] },
    { role: "user", content: "Never mind", timestamp: 2 },
  ]);
  assert.equal(message.stopReason, "stop", message.errorMessage ?? "");
  const result = body.messages[2].content.find((c: any) => c.toolResult)?.toolResult;
  assert.equal(result.toolUseId, "call_lost");
});

test("B2: tool call ids Bedrock refuses are made ones it takes, consistently", async () => {
  const long = `toolu_${"x".repeat(70)}|fc_item.1`;
  const { body, message } = await sent([
    { role: "user", content: "Hello", timestamp: 0 },
    { ...own, role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: long, name: "lookup", arguments: {} }] },
    { role: "toolResult", toolCallId: long, toolName: "lookup", content: [{ type: "text", text: "ok" }], isError: false, timestamp: 2 },
  ]);
  assert.equal(message.stopReason, "stop", message.errorMessage ?? "");
  const use = body.messages[1].content.find((c: any) => c.toolUse).toolUse.toolUseId;
  const result = body.messages[2].content.find((c: any) => c.toolResult).toolResult.toolUseId;
  assert.match(use, /^[a-zA-Z0-9_-]{1,64}$/);
  assert.equal(use, result);
  // An id Bedrock takes as it is stays as it is.
  const plain = await sent([
    { role: "user", content: "Hello", timestamp: 0 },
    { ...own, role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "tooluse_ok-1", name: "lookup", arguments: {} }] },
    { role: "toolResult", toolCallId: "tooluse_ok-1", toolName: "lookup", content: [{ type: "text", text: "ok" }], isError: false, timestamp: 2 },
  ]);
  assert.equal(plain.body.messages[1].content.find((c: any) => c.toolUse).toolUse.toolUseId, "tooluse_ok-1");
});

test("B3: an unusable timeout is an error at once, not a hang", async () => {
  for (const timeoutMs of [-1, 0, Number.POSITIVE_INFINITY, Number.NaN, 2 ** 31]) {
    let called = false;
    const result = await ask(textEvents(), context, { timeoutMs, fetch: async () => { called = true; return wireResponse(); } });
    assert.equal(result.message.stopReason, "error", String(timeoutMs));
    assert.match(result.message.errorMessage!, /timeoutMs must be a positive number/);
    assert.equal(called, false);
  }
});

test("R6: the timeout bounds silence, not a long answer that keeps streaming", async () => {
  const { frame } = await import("./wire.ts");
  const bytes = Buffer.concat(textEvents("slow but steady").map(frame));
  const result = await ask(textEvents(), context, { timeoutMs: 40, fetch: async () => new Response(new ReadableStream({
    async start(controller) {
      // 120 ms in all, never 40 ms without a byte.
      for (let i = 0; i < bytes.length; i += Math.ceil(bytes.length / 6)) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        controller.enqueue(bytes.subarray(i, i + Math.ceil(bytes.length / 6)));
      }
      controller.close();
    },
  }), { headers: { "content-type": "application/vnd.amazon.eventstream" } }) });
  assert.equal(result.message.stopReason, "stop", result.message.errorMessage ?? "");
  assert.deepEqual(result.message.content, [{ type: "text", text: "slow but steady" }]);
});

test("B4: one-hour cache writes are counted apart, and reasoning only when reported", async () => {
  const events: WireEvent[] = [...textEvents().slice(0, -1), ["metadata", { usage: {
    ...usage, cacheWriteInputTokens: 5, cacheDetails: [{ ttl: "1h", inputTokens: 4 }, { ttl: "5m", inputTokens: 1 }],
  } }]];
  const { message } = await ask(events);
  assert.equal(message.stopReason, "stop", message.errorMessage ?? "");
  assert.equal(message.usage.cacheWrite, 5);
  assert.equal(message.usage.cacheWrite1h, 4);
  assert.equal(message.usage.reasoning, undefined);
  const plain = await ask();
  assert.equal(plain.message.usage.cacheWrite1h, undefined);
});

test("B5: an explicit off is off, as no level is", async () => {
  const haiku: Model<Api> = { ...model, id: "us.anthropic.claude-haiku-4-5-20251001-v1:0", thinkingLevelMap: undefined };
  for (const reasoning of [undefined, "off"] as const) {
    const { body } = await sent(context.messages, haiku, { reasoning: reasoning as any });
    assert.equal(body.additionalModelRequestFields?.thinking?.type ?? "disabled", "disabled", String(reasoning));
    // Not thinking, a temperature goes through.
    assert.equal(body.inferenceConfig.temperature, 0.2, String(reasoning));
  }
  // A model that never thinks is sent no reasoning at all.
  const nova: Model<Api> = { ...model, id: "amazon.nova-pro-v1:0", reasoning: false, thinkingLevelMap: undefined };
  const { body } = await sent(context.messages, nova, { reasoning: "high" });
  assert.equal(body.additionalModelRequestFields?.reasoningConfig, undefined);
  assert.equal(body.inferenceConfig.temperature, 0.2);
});

test("B6: an explicit short cache stays short with the hour switch on", async () => {
  const captured: any = {};
  const stream = createPortkeyStream({}, { ...DEFAULT_SWITCHES, cacheTtl1h: true })(model, normalizeContext(context), {
    apiKey: "k", headers: accountGateway, cacheRetention: "short",
    fetch: async (_url, init) => { captured.body = JSON.parse(init!.body as string); return wireResponse(); },
  });
  await stream.result();
  assert.deepEqual(captured.body.system.at(-1), { cachePoint: { type: "default" } });
});

test("B7: a budget refusal or an empty list keeps the catalog and says so", async () => {
  const config = noSettings();
  const logged: string[] = [];
  const kept = await discoverGatewayModels(config, discoveryContext() as any, async () => new Response(JSON.stringify({ error: { message: "Budget exhausted" } }), { status: 412 }), (m) => logged.push(m));
  assert.equal(kept.length, offered(config));
  assert.match(logged[0], /budget/i);
  assert.doesNotMatch(logged[0], /HTTP 200/);
});

test("B8: account routing headers and secrets in config.json are refused in any case, and slips are named", () => {
  const temp = mkdtempSync(join(tmpdir(), "portkey-b8-"));
  try {
    const path = join(temp, "config.json");
    for (const headers of [{ "X-Portkey-Account-Base-Url": "https://elsewhere.example/v1" }, { "X-PORTKEY-PROVIDER": "@other" }]) {
      writeFileSync(path, JSON.stringify({ headers }));
      assert.throws(() => readConfig(path, MODELS), /account|sign-in/);
    }
    for (const name of ["API_KEY", "Api-Key", "awsSecretAccessKey", "aws_access_key_id", "sessionToken"]) {
      writeFileSync(path, JSON.stringify({ [name]: "x" }));
      assert.throws(() => readConfig(path, MODELS), /is a secret/, name);
    }
    writeFileSync(path, JSON.stringify({ configId: "a", headers: { "X-Portkey-Config": "b" } }));
    assert.throws(() => readConfig(path, MODELS), /keep one/);
    writeFileSync(path, JSON.stringify({ models: [{ id: "x", cost: { input: Number.MAX_VALUE * 10 } }] }).replace("null", "1e999"));
    assert.throws(() => readConfig(path, MODELS), /price/);
    writeFileSync(path, JSON.stringify({ models: [{ id: "x", thinkingLevelMap: { high: "hgih" } }] }));
    assert.throws(() => readConfig(path, MODELS), /not a thinking level/);
    writeFileSync(path, JSON.stringify({ Retry: 1, cache_ttl_1h: true }));
    const logged: string[] = [];
    loadConfig(path, MODELS, (m) => logged.push(m));
    assert.match(logged.join("\n"), /Retry \(did you mean retry\?\)/);
    assert.match(logged.join("\n"), /cache_ttl_1h \(did you mean cacheTtl1h\?\)/);
  } finally { rmSync(temp, { recursive: true }); }
});

test("R1: a signature sent in fragments is joined", async () => {
  const { message } = await ask([
    ["messageStart", { role: "assistant" }],
    ["contentBlockDelta", { contentBlockIndex: 0, delta: { reasoningContent: { text: "Hmm" } } }],
    ["contentBlockDelta", { contentBlockIndex: 0, delta: { reasoningContent: { signature: "part-1/" } } }],
    ["contentBlockDelta", { contentBlockIndex: 0, delta: { reasoningContent: { signature: "part-2" } } }],
    ["contentBlockStop", { contentBlockIndex: 0 }], ...end(),
  ]);
  assert.deepEqual(message.content, [{ type: "thinking", thinking: "Hmm", thinkingSignature: "part-1/part-2" }]);
});

test("R2: cut-off tool arguments keep the answer and go back to the model as an error", async () => {
  const { message } = await ask(toolEvents('{"q":'));
  assert.equal(message.stopReason, "toolUse", message.errorMessage ?? "");
  const [call] = message.content as any[];
  assert.equal(call.type, "toolCall");
  assert.deepEqual(call.arguments, {});
  assert.ok(call.argumentsError);
});

test("R4: error bodies are short and keep the AWS account out", () => {
  const html = `<html><body>${"Bad gateway. ".repeat(400)}</body></html>`;
  const error = Object.assign(new Error("Bad Gateway"), { statusCode: 502, responseBody: html });
  const shown = formatError(error);
  assert.ok(shown.length < 700, String(shown.length));
  assert.match(shown, /more characters/);
  const arn = Object.assign(new Error("User: arn:aws:sts::123456789012:assumed-role/portkey/x is not authorized to perform: bedrock:InvokeModel on resource: arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-opus-4-8"), { statusCode: 403 });
  assert.doesNotMatch(formatError(arn), /123456789012/);
  assert.match(formatError(arn), /arn:aws:sts::<account>:assumed-role/);
});

test("R3: the provider slug is a Model Catalog slug, with its @; the base URL is the gateway's /v1", async () => {
  const answers = (...values: string[]) => ({ onPrompt: async () => values.shift() ?? "", onAuth: () => {}, onProgress: () => {} }) as any;
  await assert.rejects(portkeyLoginForm(answers("", "bedrock", "pk-x"), { finishHoldMs: 0 }), /written with its @/);
  await assert.rejects(portkeyLoginForm(answers("https://gw.example", "@b", "pk-x"), { finishHoldMs: 0 }), /must end in \/v1/);
  await assert.rejects(portkeyLoginForm(answers("ftp://gw.example/v1", "@b", "pk-x"), { finishHoldMs: 0 }), /http:\/\/ or https:\/\//);
  const form = await portkeyLoginForm(answers("https://gw.example/v1/", "@b", "pk-abcdefghij", ""), { finishHoldMs: 0 });
  assert.equal(form.baseUrl, "https://gw.example/v1");
});

test("R5: Claude ids old and new take their family's defaults", () => {
  const [old, sonnet46, opus47, haiku55, opus55] = toProviderModels([
    { id: "us.anthropic.claude-3-7-sonnet-20250219-v1:0" }, { id: "us.anthropic.claude-sonnet-4-6" }, { id: "us.anthropic.claude-opus-4-7" },
    { id: "us.anthropic.claude-haiku-5-7" }, { id: "global.anthropic.claude-opus-5-10" },
  ], {}) as any[];
  assert.equal(old.contextWindow, 200_000);
  assert.equal(old.thinkingLevelMap, undefined);
  assert.deepEqual(sonnet46.thinkingLevelMap, { max: "max" });
  assert.deepEqual(opus47.thinkingLevelMap, { xhigh: "xhigh", max: "max" });
  // Haiku can stop thinking; Opus 5.5 and later cannot.
  assert.deepEqual(haiku55.thinkingLevelMap, { xhigh: "xhigh", max: "max" });
  assert.deepEqual(opus55.thinkingLevelMap, { xhigh: "xhigh", max: "max", off: null });
  assert.equal(opus55.contextWindow, 1_000_000);
});

test("R6: retry-after values that are no number are no wait; a failed connection is tried again", async () => {
  let tries = 0;
  const started = Date.now();
  const result = await ask(textEvents(), context, { fetch: async () => {
    tries++;
    if (tries === 1) return new Response("busy", { status: 503, headers: { "retry-after": "Infinity", "retry-after-ms": " " } });
    if (tries === 2) throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
    return wireResponse();
  } });
  assert.equal(result.message.stopReason, "stop", result.message.errorMessage ?? "");
  assert.equal(tries, 3);
  assert.ok(Date.now() - started < 10_000);
});

test("R7: a null header suppresses a default one; text-only models get no images; failed image results stay failed", async () => {
  const captured: any = {};
  const stream = createPortkeyStream({ "x-portkey-config": "cfg", "x-portkey-provider": "@aws-test" }, { ...DEFAULT_SWITCHES, log: true })(model, normalizeContext(context), {
    apiKey: "k", headers: { ...accountGateway, "x-portkey-config": null, "x-portkey-debug": null, "x-portkey-api-key": null } as any,
    fetch: async (_url, init) => { captured.headers = new Headers(init!.headers); return wireResponse(); },
  });
  await stream.result();
  assert.equal(captured.headers.get("x-portkey-config"), null);
  assert.equal(captured.headers.get("x-portkey-debug"), null);
  assert.equal(captured.headers.get("x-portkey-api-key"), "k");
  assert.equal(captured.headers.get("x-portkey-provider"), "@aws-test");

  const image = { type: "image" as const, data: "iVBORw0KGgo=", mimeType: "image/png" };
  const llama: Model<Api> = { ...model, id: "meta.llama3-3-70b-instruct-v1:0", reasoning: false, input: ["text"], thinkingLevelMap: undefined };
  const { body } = await sent([{ role: "user", content: [{ type: "text", text: "See" }, image], timestamp: 0 }], llama);
  assert.ok(!JSON.stringify(body).includes("iVBORw0KGgo="));
});

test("#20: another model's turn is context: its signatures are dropped, its thinking becomes text", async () => {
  const turn = { ...own, role: "assistant" as const, stopReason: "stop" as const, content: [
    { type: "thinking" as const, thinking: "Earlier plan", thinkingSignature: "sig-other" },
    { type: "thinking" as const, thinking: "", thinkingSignature: "opaque", redacted: true },
    { type: "text" as const, text: "Answer" },
  ] };
  const messages = (from: Partial<typeof own>) => [
    { role: "user" as const, content: "Hello", timestamp: 0 }, { ...turn, ...from }, { role: "user" as const, content: "More", timestamp: 2 },
  ];
  const other = await sent(messages({ model: "us.anthropic.claude-sonnet-5-5" }));
  const replayed = other.body.messages[1].content;
  assert.ok(!JSON.stringify(replayed).includes("sig-other"));
  assert.ok(!JSON.stringify(replayed).includes("opaque"));
  assert.ok(replayed.some((c: any) => c.text?.includes("Earlier plan")));
  const elsewhere = await sent(messages({ provider: "anthropic", model: model.id }));
  assert.ok(!JSON.stringify(elsewhere.body.messages[1].content).includes("sig-other"));
  // The model's own turn keeps its signatures.
  const mine = await sent(messages({}));
  assert.equal(mine.body.messages[1].content[0].reasoningContent.reasoningText.signature, "sig-other");
});

test("O1/O2: response id and the raw stop reason; no start before a refused request", async () => {
  const { message } = await ask(textEvents());
  assert.equal(message.rawStopReason, "end_turn");
  const refused = await ask(textEvents(), context, { fetch: async () => new Response(JSON.stringify({ error: { message: "Invalid API key" } }), { status: 401 }) });
  assert.equal(refused.message.stopReason, "error");
  assert.deepEqual(refused.seen.map((e) => e.type), ["error"]);
});

test("which models can hold a conversation", () => {
  for (const id of ["us.anthropic.claude-opus-5-5", "us.amazon.nova-2-lite-v1:0", "us.meta.llama4-scout-17b-instruct-v1:0", "us.openai.gpt-6.1-terra", "us.writer.palmyra-x5-v1:0", "deepseek.r1-v1:0"]) {
    assert.ok(isChatModel(id), id);
  }
  for (const id of ["cohere.rerank-v3-5:0", "amazon.titan-embed-text-v2:0", "cohere.embed-v4:0", "stability.sd3-5-large-v1:0", "amazon.nova-canvas-v1:0", "amazon.nova-reel-v1:1", "amazon.nova-sonic-v1:0", "twelvelabs.marengo-embed-2-7-v1:0"]) {
    assert.ok(!isChatModel(id), id);
  }
});

test("models from the config file are kept, whatever the provider lists", async () => {
  const temp = mkdtempSync(join(tmpdir(), "portkey-from-file-"));
  try {
    const path = join(temp, "config.json");
    writeFileSync(path, JSON.stringify({ models: [{ id: "vendor.hidden-model-v1:0", name: "Hidden" }] }));
    const config = readConfig(path, MODELS);
    const merged = await discoverGatewayModels(config, discoveryContext() as any, async () => new Response(JSON.stringify({ data: [{ slug: "us.anthropic.claude-opus-5-5" }] }), { status: 200 }));
    assert.deepEqual(merged.map((m: any) => m.id), ["us.anthropic.claude-opus-5-5", "vendor.hidden-model-v1:0"]);
  } finally { rmSync(temp, { recursive: true }); }
});

test("a hidden model is never offered, even when the provider lists it", async () => {
  const temp = mkdtempSync(join(tmpdir(), "portkey-hidden-"));
  try {
    const path = join(temp, "config.json");
    // The catalog hides a base id Bedrock runs only through an inference
    // profile; the config file can hide one of its own too.
    writeFileSync(path, JSON.stringify({ models: [{ id: "vendor.retired-v1:0", hidden: true }] }));
    const config = readConfig(path, MODELS);
    assert.ok(config.models.some((m) => m.id === "anthropic.claude-opus-5-5" && m.hidden));
    const ids = toProviderModels(config.models, {}).map((m) => m.id);
    assert.ok(!ids.includes("anthropic.claude-opus-5-5") && !ids.includes("vendor.retired-v1:0"));
    const merged = await discoverGatewayModels(config, discoveryContext() as any, async () => new Response(JSON.stringify({
      data: ["anthropic.claude-opus-5-5", "us.anthropic.claude-opus-5-5", "vendor.retired-v1:0"].map((slug) => ({ slug })),
    }), { status: 200 }));
    assert.deepEqual(merged.map((m: any) => m.id), ["us.anthropic.claude-opus-5-5"]);
  } finally { rmSync(temp, { recursive: true }); }
});

test("GPT models on Bedrock that refuse minimal effort are sent low instead", async () => {
  const catalog = toProviderModels(noSettings().models, {});
  for (const id of ["us.openai.gpt-6.1-terra", "us.openai.gpt-6.2-sol"]) {
    const gpt = { ...model, ...catalog.find((m) => m.id === id)! } as Model<Api>;
    const { body } = await sent(context.messages, gpt, { reasoning: "minimal" });
    assert.deepEqual(body.additionalModelRequestFields.reasoning, { effort: "low" }, id);
  }
  // Sol cannot stop reasoning either: no level is low.
  const sol = { ...model, ...catalog.find((m) => m.id === "us.openai.gpt-6.2-sol")! } as Model<Api>;
  assert.deepEqual((await sent(context.messages, sol, { reasoning: undefined })).body.additionalModelRequestFields.reasoning, { effort: "low" });
});

test("#21: a Claude that thinks by budget fits the budget inside its output limit", async () => {
  const haiku: Model<Api> = { ...model, id: "us.anthropic.claude-haiku-4-5-20251001-v1:0", thinkingLevelMap: undefined, maxTokens: 64_000 };
  for (const reasoning of ["high", "max"] as const) {
    const { body } = await sent(context.messages, haiku, { reasoning });
    assert.equal(body.additionalModelRequestFields.thinking.budget_tokens, 16_384, reasoning);
    assert.ok(body.inferenceConfig.maxTokens <= 64_000, String(body.inferenceConfig.maxTokens));
    assert.equal(body.inferenceConfig.temperature, undefined);
  }
  // A caller's own limit is the answer's; the budget comes on top, within the model's.
  const capped = await sent(context.messages, haiku, { reasoning: "low", maxTokens: 4000 });
  assert.equal(capped.body.additionalModelRequestFields.thinking.budget_tokens, 2048);
  assert.equal(capped.body.inferenceConfig.maxTokens, 6048);
});

test("#22: Nova takes no cache point right after tool results; Claude still does", async () => {
  const nova: Model<Api> = { ...model, id: "us.amazon.nova-pro-v1:0", reasoning: false, thinkingLevelMap: undefined };
  const loop = (target: Model<Api>) => [
    { role: "user" as const, content: "Hello", timestamp: 0 },
    { ...own, model: target.id, role: "assistant" as const, stopReason: "toolUse" as const, content: [{ type: "toolCall" as const, id: "call_1", name: "lookup", arguments: {} }] },
    { role: "toolResult" as const, toolCallId: "call_1", toolName: "lookup", content: [{ type: "text" as const, text: "ok" }], isError: false, timestamp: 2 },
  ];
  const novaBody = (await sent(loop(nova), nova)).body;
  assert.ok(!novaBody.messages.at(-1).content.some((c: any) => c.cachePoint));
  assert.deepEqual(novaBody.system.at(-1), { cachePoint: { type: "default" } });
  const claudeBody = (await sent(loop(model))).body;
  assert.ok(claudeBody.messages.at(-1).content.some((c: any) => c.cachePoint));
});

test("a model that reasons on its own is sent no reasoning, nor off", async () => {
  const palmyra: Model<Api> = { ...model, id: "us.writer.palmyra-x5-v1:0", thinkingLevelMap: undefined, input: ["text"] };
  for (const reasoning of [undefined, "high"] as const) {
    const { body } = await sent(context.messages, palmyra, { reasoning });
    assert.equal(body.additionalModelRequestFields?.reasoningConfig, undefined);
  }
  const gpt: Model<Api> = { ...model, id: "us.openai.gpt-6.1-terra", thinkingLevelMap: { xhigh: "xhigh" } };
  const { body } = await sent(context.messages, gpt, { reasoning: "high" });
  assert.deepEqual(body.additionalModelRequestFields.reasoning, { effort: "high" });
});
