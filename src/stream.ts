// One request: the Bedrock SDK's stream, as pi's assistant message events.
import { createAmazonBedrock } from "@ai-sdk/amazon-bedrock";
import { streamText, type FinishReason, type LanguageModelUsage } from "ai";
import {
  calculateCost,
  createAssistantMessageEventStream,
  getCurrentSystemPrompt,
  getCurrentTools,
  parseToolCallArguments,
  ToolCallArgumentsStream,
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Model,
  type ProviderHeaders,
  type SimpleStreamOptions,
  type StopReason,
  type ThinkingContent,
  type ToolCall,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { BASE_URL_ENV, BASE_URL_HEADER, resolveTemplateHeaders } from "./account.ts";
import { DEFAULT_SWITCHES, type PortkeyConfig } from "./config.ts";
import { bedrockReasoning, cachePointFor, convertMessages, convertTools } from "./convert.ts";
import { finishErrorMessage, formatError, requestRefusal } from "./errors.ts";

interface StreamBlockState {
  contentIndex: number;
  ended: boolean;
}

interface ToolBlockState extends StreamBlockState {
  /** Incremental parser for streaming tool arguments; removed when the call ends. */
  arguments?: ToolCallArgumentsStream;
}

function providerHeaders(
  portkeyApiKey: string,
  configuredHeaders: Record<string, string> | undefined,
): Record<string, string> {
  return {
    ...configuredHeaders,
    "x-portkey-api-key": portkeyApiKey,
  };
}

// The switches that reach the gateway as headers. A header of the same name
// in the config wins over a switch, so a user can still set one by hand.
//
// x-portkey-debug decides whether Portkey stores a request's content. The
// header is named "debug", but false only drops the request and response
// bodies; tokens, cost and latency are kept.
//
// Retries are not among them: they are this provider's own (sendWithRetries).
// Asking the gateway to retry takes an inline x-portkey-config, which a
// Portkey organization blocking inline configs refuses outright (400
// inline_config_blocked, the default for organizations made since June
// 2026), and which replaces a default config an admin set on the API key.
function switchHeaders(switches: Pick<PortkeyConfig, "log">, configured: Record<string, string>): Record<string, string> {
  const has = (name: string) => Object.keys(configured).some((key) => key.toLowerCase() === name);
  return !switches.log && !has("x-portkey-debug") ? { "x-portkey-debug": "false" } : {};
}

// A failure worth sending again as it was: rate limited (429), timed out
// (408) or the upstream failing (5xx). Anything else says the request
// itself is refused, and the same request would be refused again.
function retryable(status: number): boolean {
  return status === 429 || status === 408 || status >= 500;
}

// How long to wait before the next try: what the reply asks for when it
// says, else 1s doubled each time (1s, 2s, 4s…). null when the wait it asks
// for is a minute or more, or would take the waiting past a minute in all:
// the account is not coming back soon, and magpie should hear of it now.
const RETRY_WAIT_CAP_MS = 60_000;
// A header's number, or nothing: blank, "Infinity" and the like are no wait.
function headerNumber(value: string | null | undefined): number | undefined {
  const text = value?.trim();
  if (!text) return undefined;
  const number = Number(text);
  return Number.isFinite(number) ? number : undefined;
}
function retryWait(response: Response | undefined, attempt: number, waited: number): number | null {
  const ms = headerNumber(response?.headers.get("retry-after-ms"));
  const after = response?.headers.get("retry-after")?.trim();
  let asked: number | undefined;
  if (ms !== undefined) asked = ms;
  else if (after) {
    const seconds = headerNumber(after);
    const date = seconds === undefined ? Date.parse(after) : Number.NaN;
    asked = seconds !== undefined ? seconds * 1000 : Number.isNaN(date) ? undefined : date - Date.now();
  }
  const wait = asked !== undefined ? Math.max(0, asked) : 1000 * 2 ** attempt;
  if (wait >= RETRY_WAIT_CAP_MS || waited + wait > RETRY_WAIT_CAP_MS) return null;
  return wait;
}

// Sends a request, and sends it again on the same account while it fails
// in a way that may pass (retryable), up to `retries` more times. The same
// account, so the prompt cache written there is read again: magpie moving
// to another account starts with no cache. The last reply is what is
// returned, success or not, so magpie still sees the final status and its
// Retry-After when every try failed. An abort stops the waiting at once.
async function sendWithRetries(
  send: () => Promise<Response>,
  retries: number,
  signal: AbortSignal | undefined,
): Promise<Response> {
  let waited = 0;
  for (let attempt = 0; ; attempt++) {
    let response: Response;
    try {
      response = await send();
    } catch (error) {
      // A connection that failed before any reply (reset, DNS, TLS) may
      // pass on the next try; an abort, a timeout or the last try may not.
      if (signal?.aborted || attempt >= retries || (error as Error)?.name === "AbortError" || (error as Error)?.name === "TimeoutError") throw error;
      const wait = retryWait(undefined, attempt, waited);
      if (wait === null) throw error;
      waited += wait;
      await sleep(wait, signal);
      continue;
    }
    if (response.ok || attempt >= retries || !retryable(response.status)) return response;
    const wait = retryWait(response, attempt, waited);
    if (wait === null) return response;
    // The failed reply is let go before waiting; its body is not read.
    await response.body?.cancel().catch(() => {});
    waited += wait;
    await sleep(wait, signal);
  }
}

function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(() => { signal?.removeEventListener("abort", stop); resolve(); }, ms);
    const stop = () => { clearTimeout(timer); reject(signal!.reason); };
    signal?.addEventListener("abort", stop, { once: true });
  });
}

// Header lookup that tolerates case differences between the layer that set
// it and the one that reads it.
function firstHeader(headers: ProviderHeaders | Record<string, string> | undefined, name: string): string | undefined {
  if (!headers) return undefined;
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower && typeof value === "string" && value) return value;
  }
  return undefined;
}

function mapFinishReason(reason: FinishReason): StopReason {
  switch (reason) {
    case "tool-calls":
      return "toolUse";
    case "length":
      return "length";
    case "error":
      return "error";
    // Bedrock reports guardrail interventions and safety filtering this way.
    // The finish handler turns it into an explicit error below so a filtered
    // response never looks like a complete one.
    case "content-filter":
      return "error";
    default:
      return "stop";
  }
}

function updateUsage(output: AssistantMessage, usage: LanguageModelUsage, model: Model<Api>): void {
  const cacheRead = usage.inputTokenDetails.cacheReadTokens ?? 0;
  const cacheWrite = usage.inputTokenDetails.cacheWriteTokens ?? 0;
  const input =
    usage.inputTokenDetails.noCacheTokens ??
    Math.max(0, (usage.inputTokens ?? 0) - cacheRead - cacheWrite);

  output.usage.input = input;
  output.usage.output = usage.outputTokens ?? 0;
  // Only a breakdown the provider gave: Bedrock often reports none.
  const reasoning = usage.outputTokenDetails.reasoningTokens;
  if (reasoning != null) output.usage.reasoning = reasoning;
  else delete output.usage.reasoning;
  output.usage.cacheRead = cacheRead;
  output.usage.cacheWrite = cacheWrite;
  // Claude's one-hour cache writes cost twice the input price, against
  // 1.25× for five-minute ones; pi prices them apart when told how many.
  // Bedrock reports them in cacheDetails, by TTL, as pi's own Bedrock
  // adapter reads them.
  const details = (usage.raw as { cacheDetails?: Array<{ ttl?: unknown; inputTokens?: unknown }> } | undefined)?.cacheDetails;
  const hour = Array.isArray(details)
    ? details.reduce((total, detail) => total + (detail?.ttl === "1h" && typeof detail.inputTokens === "number" ? detail.inputTokens : 0), 0)
    : 0;
  if (hour > 0) output.usage.cacheWrite1h = Math.min(hour, cacheWrite);
  else delete output.usage.cacheWrite1h;
  output.usage.totalTokens = input + output.usage.output + cacheRead + cacheWrite;
  calculateCost(model, output.usage);
}

function applyReasoningMetadata(block: ThinkingContent, metadata: unknown): void {
  if (!metadata || typeof metadata !== "object") return;
  // The SDK sends the same metadata under both names; one is read.
  for (const key of ["amazonBedrock", "bedrock"]) {
    const entry = (metadata as Record<string, unknown>)[key];
    if (!entry || typeof entry !== "object") continue;
    const { signature, redactedData, redactedContent } = entry as Record<string, unknown>;
    // A reasoning signature comes as signature deltas, one fragment each, to
    // be joined (as pi's own Bedrock adapter joins them); redacted reasoning
    // comes whole.
    if (typeof signature === "string" && signature) block.thinkingSignature = (block.redacted ? "" : block.thinkingSignature ?? "") + signature;
    // redactedData is Anthropic's redactedReasoning; redactedContent is the
    // Nova-style opaque reasoning the SDK accumulates and emits at block end.
    if (typeof redactedData === "string" && redactedData) {
      block.thinkingSignature = redactedData;
      block.redacted = true;
    }
    if (typeof redactedContent === "string" && redactedContent) {
      block.thinkingSignature = redactedContent;
      block.redacted = true;
    }
    break;
  }
}

// A finished call's arguments. Text that is no JSON object (cut off by the
// length limit, or malformed) is the model's mistake, not the stream's: the
// call keeps its place with empty arguments and pi's argumentsError, so the
// error goes back to the model instead of the whole answer being lost. An
// object the SDK parsed already is taken as it is, whatever the schema says:
// pi validates (and coerces) arguments itself.
function toolArguments(input: unknown): Pick<ToolCall, "arguments" | "argumentsError"> {
  if (input && typeof input === "object" && !Array.isArray(input)) return { arguments: input as ToolCall["arguments"] };
  return parseToolCallArguments(typeof input === "string" ? input : input == null ? undefined : JSON.stringify(input));
}

function streamPortkeyAws(
  model: Model<Api>,
  context: TranscriptContext,
  options: SimpleStreamOptions | undefined,
  configuredHeaders: Record<string, string>,
  switches: Pick<PortkeyConfig, "log" | "retry" | "cacheTtl1h">,
): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();

  void (async () => {
    const output: AssistantMessage = {
      role: "assistant",
      content: [],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "pending",
      timestamp: Date.now(),
    };
    const textBlocks = new Map<string, StreamBlockState>();
    const reasoningBlocks = new Map<string, StreamBlockState>();
    const toolBlocks = new Map<string, ToolBlockState>();

    const ensureTextBlock = (id: string): StreamBlockState => {
      const existing = textBlocks.get(id);
      if (existing) return existing;
      const state = { contentIndex: output.content.length, ended: false };
      output.content.push({ type: "text", text: "" });
      textBlocks.set(id, state);
      stream.push({ type: "text_start", contentIndex: state.contentIndex, partial: output });
      return state;
    };

    const ensureReasoningBlock = (id: string, metadata?: unknown): StreamBlockState => {
      const existing = reasoningBlocks.get(id);
      if (existing) return existing;
      const block: ThinkingContent = { type: "thinking", thinking: "" };
      applyReasoningMetadata(block, metadata);
      const state = { contentIndex: output.content.length, ended: false };
      output.content.push(block);
      reasoningBlocks.set(id, state);
      stream.push({ type: "thinking_start", contentIndex: state.contentIndex, partial: output });
      return state;
    };

    const ensureToolBlock = (id: string, name: string): ToolBlockState => {
      const existing = toolBlocks.get(id);
      if (existing) return existing;
      const state = { contentIndex: output.content.length, arguments: new ToolCallArgumentsStream(), ended: false };
      output.content.push({ type: "toolCall", id, name, arguments: {} });
      toolBlocks.set(id, state);
      stream.push({ type: "toolcall_start", contentIndex: state.contentIndex, partial: output });
      return state;
    };

    // A deadline of its own, so a timeout reads as one rather than as an
    // abort the user never asked for or an opaque stream failure. It bounds
    // silence, not length: the wait for the reply, then each gap between
    // stream events, as the OpenAI and Anthropic SDKs time a request (pi's
    // timeoutMs). A long answer that keeps streaming is not cut off; one that
    // stalls is.
    const idle = new AbortController();
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    const timeoutMs = options?.timeoutMs;
    const rearm = () => {
      if (timeoutMs === undefined) return;
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => idle.abort(new DOMException(`no reply for ${timeoutMs} ms`, "TimeoutError")), timeoutMs);
    };
    const timeout = timeoutMs === undefined ? undefined : idle.signal;
    // start once the request has answered: one refused before any reply ends
    // as an error alone, as pi's own adapters end it.
    let started = false;
    const start = () => {
      if (started) return;
      started = true;
      stream.push({ type: "start", partial: output });
    };
    // What the gateway said about the one request made below, for an error
    // message: its trace id, to find the request in Portkey, and its own
    // words when it refused.
    let traceId: string | undefined;
    let refusal: string | undefined;
    try {
      // setTimeout takes up to 2^31 - 1 ms; anything else is no timeout a
      // timer can keep, and is refused before anything is sent.
      if (timeoutMs !== undefined && !(Number.isFinite(timeoutMs) && timeoutMs > 0 && timeoutMs <= 2_147_483_647)) {
        throw new Error(`portkey-bedrock: timeoutMs must be a positive number of milliseconds up to 2147483647, not ${timeoutMs}`);
      }
      rearm();
      const portkeyApiKey = options?.apiKey;
      if (!portkeyApiKey) throw new Error("portkey-bedrock: no account is signed in (Providers → Portkey Bedrock → sign in)");

      // Per-account routing. Pi resolves the provider headers' `$VAR`
      // templates from the account's credential env and passes the result
      // here as options.headers. The base-URL courier among them picks the
      // account's gateway and is never sent on.
      const env = options?.env;
      const accountBaseUrl = firstHeader(options?.headers, BASE_URL_HEADER) ?? env?.[BASE_URL_ENV];
      if (!accountBaseUrl) {
        throw new Error("portkey-bedrock: this account carries no gateway — sign it out and sign in again (Providers → Portkey Bedrock)");
      }
      const requestHeaders = Object.fromEntries(
        Object.entries(options?.headers ?? {}).filter(
          (entry): entry is [string, string] => typeof entry[1] === "string" && entry[0].toLowerCase() !== BASE_URL_HEADER,
        ),
      );
      // pi's contract: a header given as null suppresses a default of the
      // same name (the config's, or x-portkey-debug from the log switch).
      // The key headers are the account's own and are never suppressed.
      const suppressed = new Set(Object.entries(options?.headers ?? {}).filter(([, value]) => value === null).map(([name]) => name.toLowerCase()));
      suppressed.delete("x-portkey-api-key");
      suppressed.delete("authorization");
      const unsuppressed = (record: Record<string, string>) => Object.fromEntries(Object.entries(record).filter(([name]) => !suppressed.has(name.toLowerCase())));
      const configured = unsuppressed(resolveTemplateHeaders(configuredHeaders, env));
      delete configured[BASE_URL_HEADER];

      const send = options?.fetch ?? globalThis.fetch;
      const signal = timeout
        ? AbortSignal.any([...(options?.signal ? [options.signal] : []), timeout])
        : options?.signal;
      const bedrock = createAmazonBedrock({
        baseURL: accountBaseUrl,
        // Portkey requires both Bearer authentication and its own key header.
        apiKey: portkeyApiKey,
        headers: providerHeaders(portkeyApiKey, unsuppressed({ ...configured, ...switchHeaders(switches, configured) })),
        fetch: async (url, init) => {
          if (options?.onPayload && typeof init?.body === "string") {
            const payload: unknown = JSON.parse(init.body);
            const replacement = await options.onPayload(payload, model);
            init = { ...init, body: JSON.stringify(replacement ?? payload) };
          }
          // The body is a string, so it can be sent again as it is.
          const retries = typeof init?.body === "string" || init?.body == null ? switches.retry : 0;
          const response = await sendWithRetries(() => send(url, init), retries, signal);
          rearm();
          traceId = response.headers.get("x-portkey-trace-id") ?? undefined;
          // A refusal is the gateway's own: read its body once here, since
          // the SDK only keeps the text of an error it recognises.
          if (!response.ok && response.status !== 429) {
            refusal = requestRefusal(response.status, await response.clone().text());
          }
          await options?.onResponse?.({
            status: response.status,
            headers: Object.fromEntries(response.headers),
          }, model);
          return response;
        },
      });

      const systemPrompt = getCurrentSystemPrompt(context.messages);
      const thinking = bedrockReasoning(model, options?.reasoning, options?.maxTokens, options?.thinkingBudgets);
      const cachePoint = cachePointFor(model, options?.cacheRetention, switches.cacheTtl1h);
      const result = streamText({
        model: bedrock(model.id as never),
        // Passed as a SystemModelMessage rather than a plain string so it can
        // carry a cache checkpoint. Tools and system form the large static
        // prefix, so this is the checkpoint that pays for itself.
        instructions: systemPrompt
          ? {
              role: "system",
              content: systemPrompt,
              ...(cachePoint ? { providerOptions: cachePoint } : {}),
            }
          : undefined,
        messages: convertMessages(context.messages, model, cachePoint),
        tools: convertTools(getCurrentTools(context.messages)),
        // Nova 2 takes no output limit while it thinks hard (Bedrock refuses
        // one, and the SDK would drop it with a warning).
        maxOutputTokens: /(^|\.)amazon\.nova-2/.test(model.id) && ["high", "xhigh"].includes(thinking.reasoning ?? "")
          ? undefined
          : thinking.maxOutputTokens ?? options?.maxTokens ?? model.maxTokens,
        reasoning: thinking.reasoning,
        providerOptions: thinking.providerOptions,
        // A reasoning model takes no temperature while it thinks, nor one that
        // cannot stop thinking (off mapped to null: Claude Opus and Sonnet 5.5
        // and later), since Bedrock refuses it there.
        temperature: model.reasoning && (thinking.providerOptions || (thinking.reasoning ?? "none") !== "none" || model.thinkingLevelMap?.off === null)
          ? undefined
          : options?.temperature,
        toolChoice: options?.toolChoice,
        headers: requestHeaders,
        includeRawChunks: !!options?.onProviderStreamEvent,
        abortSignal: signal,
        maxRetries: 0,
        // The host renders finalized errors; suppress the SDK's stack dump.
        onError: () => {},
      });

      let finished = false;
      let finishReason: FinishReason | undefined;
      let rawFinishReason: string | undefined;
      let guardrailTrace: unknown;
      for await (const part of result.stream) {
        rearm();
        if (part.type !== "error" && part.type !== "abort" && part.type !== "start" && part.type !== "start-step") start();
        if (part.type === "raw" && options?.onProviderStreamEvent) {
          // Observation must not interrupt the response if an observer fails.
          try { await options.onProviderStreamEvent(part.rawValue, model); } catch {}
        }
        switch (part.type) {
          case "text-start":
            ensureTextBlock(part.id);
            break;
          case "text-delta": {
            const state = ensureTextBlock(part.id);
            const block = output.content[state.contentIndex];
            if (block.type !== "text") break;
            block.text += part.text;
            stream.push({ type: "text_delta", contentIndex: state.contentIndex, delta: part.text, partial: output });
            break;
          }
          case "text-end": {
            const state = ensureTextBlock(part.id);
            if (state.ended) break;
            state.ended = true;
            const block = output.content[state.contentIndex];
            if (block.type === "text") {
              stream.push({ type: "text_end", contentIndex: state.contentIndex, content: block.text, partial: output });
            }
            break;
          }
          case "reasoning-start":
            ensureReasoningBlock(part.id, part.providerMetadata);
            break;
          case "reasoning-delta": {
            // Its metadata is applied below, once: a signature fragment
            // applied twice would be joined twice.
            const state = ensureReasoningBlock(part.id);
            const block = output.content[state.contentIndex];
            if (block.type !== "thinking") break;
            block.thinking += part.text;
            applyReasoningMetadata(block, part.providerMetadata);
            stream.push({
              type: "thinking_delta",
              contentIndex: state.contentIndex,
              delta: part.text,
              partial: output,
            });
            break;
          }
          case "reasoning-end": {
            const state = ensureReasoningBlock(part.id);
            if (state.ended) break;
            state.ended = true;
            const block = output.content[state.contentIndex];
            if (block.type === "thinking") {
              applyReasoningMetadata(block, part.providerMetadata);
              stream.push({
                type: "thinking_end",
                contentIndex: state.contentIndex,
                content: block.thinking,
                partial: output,
              });
            }
            break;
          }
          case "tool-input-start":
            // Input of a call the model runs itself is no pi tool call.
            if (part.providerExecuted) break;
            ensureToolBlock(part.id, part.toolName);
            break;
          case "tool-input-delta": {
            const state = toolBlocks.get(part.id);
            if (!state?.arguments) break;
            const block = output.content[state.contentIndex];
            if (block.type !== "toolCall") break;
            // Linear incremental parse: the naive way re-parses the whole
            // accumulated JSON on every delta, quadratic on large arguments.
            // append() returns the partial arguments, a fresh object only
            // when they actually changed.
            block.arguments = state.arguments.append(part.delta);
            stream.push({
              type: "toolcall_delta",
              contentIndex: state.contentIndex,
              delta: part.delta,
              partial: output,
            });
            break;
          }
          case "tool-call": {
            if (part.providerExecuted) break;
            const state = ensureToolBlock(part.toolCallId, part.toolName);
            if (state.ended) break;
            state.ended = true;
            const block = output.content[state.contentIndex];
            if (block.type !== "toolCall") break;
            const parsed = toolArguments(part.input);
            block.arguments = parsed.arguments;
            if (parsed.argumentsError) block.argumentsError = parsed.argumentsError;
            else delete block.argumentsError;
            delete state.arguments;
            stream.push({
              type: "toolcall_end",
              contentIndex: state.contentIndex,
              toolCall: block as ToolCall,
              partial: output,
            });
            break;
          }
          case "finish-step":
            guardrailTrace = (part.providerMetadata?.bedrock as { trace?: unknown } | undefined)?.trace;
            if (part.response?.id) output.responseId = part.response.id;
            // The model Bedrock says it ran, when it names one of its own.
            if (part.response?.modelId && part.response.modelId !== model.id) output.responseModel = part.response.modelId;
            break;
          case "finish":
            if (part.finishReason === "other") throw new Error("Portkey stream ended without a valid stop reason");
            finished = true;
            finishReason = part.finishReason;
            rawFinishReason = part.rawFinishReason;
            if (part.rawFinishReason) output.rawStopReason = part.rawFinishReason;
            output.stopReason = mapFinishReason(part.finishReason);
            updateUsage(output, part.totalUsage, model);
            break;
          case "abort":
            throw new Error(part.reason || "Request was aborted");
          case "error":
            throw part.error;
          default:
            break;
        }
      }

      if (options?.signal?.aborted) throw new Error("Request was aborted");
      if (timeout?.aborted) throw timeout.reason;
      if (!finished) throw new Error("Portkey stream ended before completion");
      if ([...textBlocks.values(), ...reasoningBlocks.values(), ...toolBlocks.values()].some((block) => !block.ended)) {
        throw new Error("Portkey stream ended with an incomplete content block");
      }
      if (output.stopReason === "error") throw new Error(finishErrorMessage(finishReason, rawFinishReason, guardrailTrace));

      clearTimeout(idleTimer);
      start();
      stream.push({
        type: "done",
        reason: output.stopReason as "stop" | "length" | "toolUse",
        message: output,
      });
      stream.end();
    } catch (error) {
      clearTimeout(idleTimer);
      output.stopReason = options?.signal?.aborted ? "aborted" : "error";
      // A timeout or an abort is the user's own doing; only a failure owes
      // an explanation, and then in the gateway's words where it has any.
      if (timeout?.aborted && !options?.signal?.aborted) {
        output.errorMessage = `portkey-bedrock: the request timed out: nothing came for ${timeoutMs} ms`;
      } else if (output.stopReason === "error") {
        // With the gateway's own account of the refusal, the SDK's copy of
        // the body is left out: it repeats the same words and, for an IAM
        // denial, the account it names.
        output.errorMessage = [
          refusal ?? formatError(error),
          traceId ? `Portkey trace id: ${traceId}` : undefined,
        ].filter(Boolean).join(" ");
      } else {
        output.errorMessage = formatError(error);
      }
      stream.push({ type: "error", reason: output.stopReason, error: output });
      stream.end();
    }
  })();

  return stream;
}

export function createPortkeyStream(configuredHeaders: Record<string, string>, switches: Pick<PortkeyConfig, "log" | "retry" | "cacheTtl1h"> = DEFAULT_SWITCHES) {
  return (
    model: Model<Api>,
    context: TranscriptContext,
    options?: SimpleStreamOptions,
  ): AssistantMessageEventStream => streamPortkeyAws(model, context, options, configuredHeaders, switches);
}
