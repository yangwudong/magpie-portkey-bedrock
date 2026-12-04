// pi's transcript, tools and reasoning settings in AI SDK / Bedrock terms.
import {
  jsonSchema,
  type AssistantContent,
  type FilePart,
  type ModelMessage,
  type TextPart,
  type ToolSet,
} from "ai";
import {
  clampThinkingLevel,
  type Api,
  type AssistantMessage,
  type ImageContent,
  type Message,
  type Model,
  type SimpleStreamOptions,
  type TextContent,
  type Tool,
  type ToolResultMessage,
} from "@earendil-works/pi-ai";

// Anthropic models on Bedrock only cache at explicit checkpoints. Without these
// markers nothing is ever written to the cache, so every request pays full
// input price on the entire prompt. Bedrock allows 4 checkpoints; we use 2.
type CacheRetention = SimpleStreamOptions["cacheRetention"];
export type CachePointOptions = { bedrock: { cachePoint: { type: "default"; ttl?: "1h" } } };

// A Bedrock model id's family. Ids carry a region prefix (us., eu., apac.,
// global.) and a version suffix (-v1:0): `us.anthropic.claude-opus-4-8`,
// `amazon.nova-pro-v1:0`, `us.meta.llama3-3-70b-instruct-v1:0`.
export function isClaude(model: Pick<Model<Api>, "id" | "name">): boolean {
  return /(^|\.)anthropic\.|claude/i.test(`${model.id} ${model.name ?? ""}`);
}
function isNova(model: Pick<Model<Api>, "id" | "name">): boolean {
  return /(^|\.)amazon\.nova|nova/i.test(`${model.id} ${model.name ?? ""}`);
}

// Only Claude and Nova accept cachePoint blocks; other families (Llama,
// Mistral, DeepSeek…) gain nothing from them and may reject the request.
// "long" asks for Bedrock's one-hour TTL, as pi's native Bedrock adapter does.
// What the caller asked for stands — "short" stays five minutes; `ttl1h` is
// for a caller that asked for nothing, as magpie's bridge does: on, a
// checkpoint keeps for an hour instead of the five minutes Bedrock defaults
// to. That is for Claude alone: Nova caches on its own, for five minutes,
// whatever a checkpoint says.
export function cachePointFor(model: Model<Api>, retention: CacheRetention, ttl1h = false): CachePointOptions | undefined {
  if (retention === "none") return undefined;
  if (!isClaude(model) && !isNova(model)) return undefined;
  const hour = retention === "long" || (retention === undefined && ttl1h && isClaude(model));
  return { bedrock: { cachePoint: { type: "default", ...(hour ? { ttl: "1h" as const } : {}) } } };
}

function convertUserContent(content: string | Array<TextContent | ImageContent>): string | Array<TextPart | FilePart> {
  if (typeof content === "string") return content;
  return content.map((part) => {
    if (part.type === "text") return { type: "text" as const, text: part.text };
    return { type: "file" as const, data: part.data, mediaType: part.mimeType };
  });
}

function convertToolResultContent(message: ToolResultMessage) {
  const text = message.content
    .filter((part): part is TextContent => part.type === "text")
    .map((part) => part.text)
    .join("\n");
  const images = message.content.filter((part): part is ImageContent => part.type === "image");
  // The SDK sends Converse no error status for a tool result (error-text
  // goes as plain text), so a failed call says it failed in its words.
  const said = message.isError ? (/^error\b/i.test(text) ? text : `Error: ${text || "Tool execution failed"}`) : text;

  if (images.length === 0) {
    return message.isError ? ({ type: "error-text", value: said } as const) : ({ type: "text", value: text } as const);
  }
  return {
    type: "content" as const,
    value: [
      ...(said ? [{ type: "text" as const, text: said }] : []),
      ...images.map((image) => ({
        type: "file" as const,
        data: { type: "data" as const, data: image.data },
        mediaType: image.mimeType,
      })),
    ],
  };
}

// A turn's thinking goes back as the model gave it, and only to that model:
// a reasoning signature is bound to the model that produced it, and Bedrock
// refuses one from another (another provider's, or another Bedrock model's).
// Another model's thinking is context, and becomes plain text; its
// redacted thinking, which is opaque, is left out.
function convertAssistant(message: AssistantMessage, own: boolean): AssistantContent {
  // Converse's ReasoningContentBlock union carries redacted reasoning as a
  // top-level redactedContent member, but Anthropic models take it wrapped
  // in redactedReasoning.data instead. Replay each block the way its model
  // originally delivered it.
  const anthropicRedaction = /anthropic\./.test(message.model ?? "");
  const content: AssistantContent = [];
  for (const block of message.content) {
    if (block.type === "text") {
      if (block.text) content.push({ type: "text", text: block.text });
    } else if (block.type === "thinking") {
      if (block.redacted) {
        if (own && block.thinkingSignature) {
          content.push({
            type: "reasoning",
            text: "",
            providerOptions: anthropicRedaction
              ? { bedrock: { redactedData: block.thinkingSignature } }
              : { bedrock: { redactedContent: block.thinkingSignature } },
          });
        }
        continue;
      }
      if (!block.thinking) continue;
      if (own && block.thinkingSignature) {
        content.push({ type: "reasoning", text: block.thinking, providerOptions: { bedrock: { signature: block.thinkingSignature } } });
      } else {
        // Bedrock Anthropic models reject replayed thinking without a
        // signature (or with another model's). Preserve it as text instead.
        content.push({ type: "text", text: block.thinking });
      }
    } else if (block.type === "toolCall") {
      content.push({ type: "tool-call", toolCallId: block.id, toolName: block.name, input: block.arguments });
    }
  }
  return content;
}

// Bedrock takes tool call ids matching ^[a-zA-Z0-9_-]{1,64}$, from every
// model family; other providers' ids can be longer and carry other
// characters (OpenAI Responses' are 450+ characters with "|"). The mapping
// is deterministic and keeps ids apart: a cleaned id that had to change gets
// a short hash of the original.
const BEDROCK_TOOL_ID = /^[a-zA-Z0-9_-]{1,64}$/;
function bedrockToolId(id: string): string {
  if (BEDROCK_TOOL_ID.test(id)) return id;
  let hash = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) hash = Math.imul(hash ^ id.charCodeAt(i), 0x01000193) >>> 0;
  return `${id.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 55)}_${hash.toString(36).padStart(7, "0").slice(0, 8)}`;
}

const IMAGE_OMITTED = "(image omitted: model does not support images)";
function withoutImages<T extends TextContent | ImageContent>(content: T[]): Array<T | TextContent> {
  const out: Array<T | TextContent> = [];
  for (const block of content) {
    if (block.type !== "image") out.push(block);
    else if ((out.at(-1) as TextContent | undefined)?.text !== IMAGE_OMITTED) out.push({ type: "text", text: IMAGE_OMITTED });
  }
  return out;
}

// What can be replayed of a transcript, as pi's own adapters replay it:
// - An assistant turn that ended in error or was aborted is incomplete, and
//   is left out: its half-made tool calls would have no results, and the
//   AI SDK refuses such a prompt before anything is sent.
// - A tool call that got no result (the tool was interrupted) is given one:
//   an error "No result provided", where its results would have been.
// - A system message between a call and its results does not close the
//   call; it is held back and put after the results.
// - A model that takes no images is given a placeholder for each.
// - Tool call ids are made ones Bedrock takes.
export function replayableMessages(messages: Message[], model: Model<Api>): Message[] {
  const vision = model.input.includes("image");
  const ids = new Map<string, string>();
  const idFor = (id: string) => {
    let mapped = ids.get(id);
    if (!mapped) ids.set(id, (mapped = bedrockToolId(id)));
    return mapped;
  };
  const out: Message[] = [];
  let pending: Array<{ id: string; name: string }> = [];
  const answered = new Set<string>();
  const held: Message[] = [];
  const close = () => {
    for (const call of pending) {
      if (answered.has(call.id)) continue;
      out.push({ role: "toolResult", toolCallId: call.id, toolName: call.name, content: [{ type: "text", text: "No result provided" }], isError: true, timestamp: Date.now() });
    }
    pending = [];
    answered.clear();
    out.push(...held);
    held.length = 0;
  };
  for (const message of messages) {
    if (message.role === "assistant") {
      close();
      if (message.stopReason === "error" || message.stopReason === "aborted") continue;
      const content = message.content.map((block) => (block.type === "toolCall" ? { ...block, id: idFor(block.id) } : block));
      pending = content.filter((block): block is Extract<typeof block, { type: "toolCall" }> => block.type === "toolCall").map((call) => ({ id: call.id, name: call.name }));
      out.push({ ...message, content });
    } else if (message.role === "toolResult") {
      const toolCallId = idFor(message.toolCallId);
      answered.add(toolCallId);
      out.push({ ...message, toolCallId, ...(vision ? {} : { content: withoutImages(message.content) }) });
    } else if (message.role === "system") {
      if (pending.length) held.push(message);
      else out.push(message);
    } else {
      close();
      out.push(vision || typeof message.content === "string" ? message : { ...message, content: withoutImages(message.content) });
    }
  }
  close();
  return out;
}

export function convertMessages(messages: Message[], model: Model<Api>, cachePoint?: CachePointOptions): ModelMessage[] {
  const claude = isClaude(model);
  const converted: ModelMessage[] = [];
  // Anthropic refuses an error tool result that holds anything but text, on
  // Bedrock as on its own API: its images follow the turn's tool results,
  // captioned, in the same user turn (as pi's own Bedrock adapter sends them).
  const deferredImages: Array<TextPart | FilePart> = [];
  const flushImages = () => {
    if (!deferredImages.length) return;
    const at = converted.findLastIndex((m) => m.role === "tool") + 1;
    converted.splice(at, 0, { role: "user", content: deferredImages.splice(0) });
  };

  for (const message of replayableMessages(messages, model)) {
    if (message.role === "user") {
      const content = convertUserContent(message.content);
      const last = converted.at(-1);
      if (last?.role === "user") {
        // Two user turns in a row, as a skipped turn leaves them: one turn,
        // as Converse takes no two in a row.
        const parts = (value: typeof content | typeof last.content) => (typeof value === "string" ? [{ type: "text" as const, text: value }] : value);
        last.content = [...parts(last.content), ...parts(content)] as typeof last.content;
      } else {
        converted.push({ role: "user", content });
      }
    } else if (message.role === "assistant") {
      const own = message.provider === model.provider && message.model === model.id;
      const content = convertAssistant(message, own);
      if (content.length > 0) converted.push({ role: "assistant", content });
    } else if (message.role === "toolResult") {
      const images = message.isError && claude ? message.content.filter((part): part is ImageContent => part.type === "image") : [];
      const result = images.length ? { ...message, content: message.content.filter((part) => part.type !== "image") } : message;
      converted.push({
        role: "tool",
        content: [{ type: "tool-result", toolCallId: message.toolCallId, toolName: message.toolName, output: convertToolResultContent(result) }],
      });
      if (images.length) {
        deferredImages.push(
          { type: "text", text: `Images from the error result of tool call ${message.toolCallId} (${message.toolName}):` },
          ...images.map((image) => ({ type: "file" as const, data: image.data, mediaType: image.mimeType })),
        );
      }
    }
    // The tool results of a turn are done once something else comes.
    if (deferredImages.length && message.role !== "toolResult") flushImages();
  }
  flushImages();

  // Checkpoint the end of the conversation so the next turn reads this prefix
  // back instead of re-paying for it. The marker rolls forward every turn.
  // Nova refuses one right after tool results ("extraneous key
  // [cachePoint]"), which ends every tool loop at its second round; there
  // the turn goes without, and the system prompt's checkpoint still holds.
  const last = converted[converted.length - 1];
  if (last && cachePoint && !(isNova(model) && last.role === "tool")) last.providerOptions = cachePoint;

  return converted;
}

export function convertTools(tools: Tool[] | undefined): ToolSet | undefined {
  if (!tools || tools.length === 0) return undefined;

  const converted: ToolSet = {};
  for (const tool of tools) {
    converted[tool.name] = {
      description: tool.description,
      inputSchema: jsonSchema(tool.parameters),
      // No outputSchema: Bedrock's toolSpec has no output field, so an
      // empty schema here only adds conversion work per request.
    };
  }
  return converted;
}

type Effort = "low" | "medium" | "high" | "xhigh" | "max";
const BEDROCK_REASONING_EFFORTS = new Set<Effort>(["low", "medium", "high", "xhigh", "max"]);
type PortableReasoning = "none" | "minimal" | "low" | "medium" | "high" | "xhigh";

// The thinking a request asks for.
//
// - A model that does not reason is left to its default: no reasoning sent,
//   so Nova, Llama and the like are asked for nothing they would ignore
//   with a warning.
// - pi's level moves to the nearest one the model has (clampThinkingLevel),
//   as pi moves it, and a catalog's thinkingLevelMap may rename it.
// - Off — no level, or an explicit "off" — is "none". The SDK knows which
//   Claude cannot stop thinking (Opus 5.5 and later) and asks those for
//   their lowest effort instead.
// - A Claude whose map names efforts (adaptive thinking, 4.6 and later) is
//   sent its effort as Bedrock's reasoningConfig, with summarized display:
//   Bedrock omits thinking unless display asks for it, so a long think
//   would send nothing until the answer starts. Others are sent the
//   portable level, which the SDK turns into a thinking budget.
// pi's own thinking budgets (pi-ai's simple-options), for a Claude that
// thinks by budget: xhigh and max are high's, and at least 1024 tokens are
// left for the answer.
const THINKING_BUDGETS = { minimal: 1024, low: 2048, medium: 8192, high: 16384 } as const;
const MIN_ANSWER_TOKENS = 1024;
type ReasoningConfig =
  | { type: "adaptive"; display: "summarized"; maxReasoningEffort: Effort }
  | { type: "enabled"; budgetTokens: number };

export function bedrockReasoning(
  model: Model<Api>,
  level: SimpleStreamOptions["reasoning"],
  maxTokens?: number,
  budgets?: SimpleStreamOptions["thinkingBudgets"],
): {
  reasoning?: PortableReasoning;
  providerOptions?: { bedrock: { reasoningConfig: ReasoningConfig } };
  /** The answer's own limit, when the thinking budget is set apart from it. */
  maxOutputTokens?: number;
} {
  if (!model.reasoning) return {};
  // Besides Claude, the SDK takes a portable level for Nova 2 and OpenAI's
  // models alone; others that reason (Palmyra, DeepSeek R1) do so on their
  // own and are sent none, not even "none", which the SDK would drop with a
  // warning.
  if (!isClaude(model) && !/(^|\.)(amazon\.nova-2|openai\.)/.test(model.id)) return {};
  // pi's type has no "off" here (it sends no level for off), but a caller
  // that says "off" means it, and is given the same as one that says nothing.
  const off = !level || (level as string) === "off";
  const clamped = clampThinkingLevel(model, off ? "off" : level);
  if (clamped === "off") return { reasoning: "none" };
  const mapped = model.thinkingLevelMap?.[clamped];
  const named = typeof mapped === "string" ? mapped.toLowerCase() : clamped;
  if (named === "none" || named === "off") return { reasoning: "none" };
  if (isClaude(model) && model.thinkingLevelMap) {
    const effort = (named === "minimal" ? "low" : named) as Effort;
    if (BEDROCK_REASONING_EFFORTS.has(effort)) {
      return { providerOptions: { bedrock: { reasoningConfig: { type: "adaptive", display: "summarized", maxReasoningEffort: effort } } } };
    }
  }
  // A Claude that thinks by budget (no effort map: 4.5 and older). Bedrock
  // counts the budget within maxTokens, and the SDK adds it on top of the
  // answer's limit: left to the SDK, a budget beside the model's whole
  // output limit asks for more than the model has, and Bedrock refuses
  // every thinking request. So, as pi's own Bedrock adapter does, the budget
  // fits inside the model's limit, leaving the answer room.
  if (isClaude(model)) {
    const tier = (named === "xhigh" || named === "max" ? "high" : named) as keyof typeof THINKING_BUDGETS;
    const wanted = budgets?.[tier] ?? THINKING_BUDGETS[tier] ?? THINKING_BUDGETS.high;
    const total = maxTokens === undefined ? model.maxTokens : Math.min(maxTokens + wanted, model.maxTokens);
    const budget = Math.min(wanted, Math.max(0, total - MIN_ANSWER_TOKENS));
    // Anthropic's least budget is 1024; with less room, no thinking.
    if (budget < 1024) return { reasoning: "none" };
    return { providerOptions: { bedrock: { reasoningConfig: { type: "enabled", budgetTokens: budget } } }, maxOutputTokens: total - budget };
  }
  // AI SDK's top-level reasoning type does not include max; xhigh is the
  // nearest it has.
  return { reasoning: (named === "max" ? "xhigh" : named) as PortableReasoning };
}
