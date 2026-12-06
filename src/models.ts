// The model list: the catalog, plus what the account's gateway reports.
import type { ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import { accountFormOf, BASE_URL_ENV, BASE_URL_HEADER, PROVIDER_ENV, resolveTemplateHeaders } from "./account.ts";
import type { ModelConfig, PortkeyConfig } from "./config.ts";
import { modelListRefusal, readGatewayRefusal } from "./errors.ts";

// The minimal shape of pi's RefreshModelsContext this extension uses. Kept
// structural so it stays assignable to the real contract.
export interface GatewayModelContext {
  credential?: { type: string; key?: string; env?: Record<string, string> };
  baseUrl?: string;
  allowNetwork: boolean;
  signal: AbortSignal;
}

// Model-level headers must never carry `$VAR` templates: pi resolves them
// in getAuth() without the account's credential env in scope and throws on
// the missing variable. Templates stay at the provider level only, where
// the OAuth adapter resolves them against credential.env per request.
function modelHeaders(headers: Record<string, string>): Record<string, string> | undefined {
  const plain = Object.fromEntries(Object.entries(headers).filter(([, value]) => !value.includes("$")));
  return Object.keys(plain).length > 0 ? plain : undefined;
}

// Fields an entry leaves out take the same per-family defaults a discovered
// id gets, so a bare id means the same thing in a config file as on /models.
// A hidden entry is not offered at all.
export function toProviderModels(models: ModelConfig[], headers: Record<string, string>): ProviderModelConfig[] {
  return models.filter((model) => !model.hidden).map((model) => {
    const defaults = discoveredModelDefaults(model.id);
    return {
      id: model.id,
      name: model.name || model.id,
      reasoning: model.reasoning ?? defaults.reasoning,
      // An entry's own map, else its family's (none when it says it does
      // not think).
      thinkingLevelMap: model.thinkingLevelMap ?? ((model.reasoning ?? defaults.reasoning) ? defaults.thinkingLevelMap : undefined),
      input: model.input ?? defaults.input,
      cost: {
        input: model.cost?.input ?? 0,
        output: model.cost?.output ?? 0,
        cacheRead: model.cost?.cacheRead ?? 0,
        cacheWrite: model.cost?.cacheWrite ?? 0,
      },
      contextWindow: model.contextWindow ?? defaults.contextWindow,
      maxTokens: model.maxTokens ?? defaults.maxTokens,
      headers: modelHeaders(headers),
    };
  });
}

// The chat variant of the exported union; the package keeps the union member unexported.
type ChatModelConfig = Extract<ProviderModelConfig, { reasoning: unknown }>;

// A Claude id's family and version, from either naming scheme Bedrock
// uses: claude-opus-4-8 and claude-3-7-sonnet. Region prefix and version
// suffix are ignored (us.anthropic.claude-opus-4-6-v1,
// anthropic.claude-haiku-4-5-20251001-v1:0).
function claudeVersion(id: string): { family: string; major: number; minor: number } {
  const name = /claude-[^.]*$/.exec(id)?.[0] ?? "";
  const newer = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?=$|[-:@])/.exec(name);
  if (newer) return { family: newer[1], major: Number(newer[2]), minor: Number(newer[3] ?? 0) };
  const older = /^claude-(\d+)(?:-(\d{1,2}))?-([a-z]+)(?=$|[-:@])/.exec(name);
  if (older) return { family: older[3], major: Number(older[1]), minor: Number(older[2] ?? 0) };
  return { family: "", major: 0, minor: 0 };
}

// The gateway's /models endpoint reports no metadata, so ids beyond the
// catalog get per-family defaults derived from Bedrock's own id scheme, as
// Bedrock documents the families: Claude 4.6 and later have 1M contexts and
// adaptive thinking (xhigh from 4.7, and Opus and Sonnet 5.5 and later always
// think), older Claude 200K; Nova 2 thinks, Nova 1 does not; everything else
// gets the generic floor. Zero cost keeps accounting honest rather than
// inventing per-model prices.
export function discoveredModelDefaults(id: string): Pick<ChatModelConfig, "reasoning" | "thinkingLevelMap" | "input" | "cost" | "contextWindow" | "maxTokens"> {
  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  if (/(^|\.)anthropic\.|claude-/.test(id)) {
    const { family, major, minor } = claudeVersion(id);
    const atLeast = (m: number, n: number) => major > m || (major === m && minor >= n);
    if (atLeast(4, 6)) {
      return {
        reasoning: true,
        thinkingLevelMap: {
          ...(atLeast(4, 7) ? { xhigh: "xhigh" } : {}),
          max: "max",
          ...(atLeast(5, 5) && family !== "haiku" ? { off: null } : {}),
        },
        input: ["text", "image"], cost, contextWindow: 1_000_000, maxTokens: 128_000,
      };
    }
    return { reasoning: atLeast(3, 7), input: ["text", "image"], cost, contextWindow: 200_000, maxTokens: atLeast(3, 7) ? 64_000 : 8192 };
  }
  if (/(^|\.)amazon\.nova-2/.test(id)) {
    return { reasoning: true, input: ["text", "image"], cost, contextWindow: 1_000_000, maxTokens: 65_535 };
  }
  if (/(^|\.)amazon\.nova-/.test(id)) {
    return {
      reasoning: false,
      input: /nova-micro/.test(id) ? ["text"] : ["text", "image"],
      cost,
      contextWindow: /nova-premier/.test(id) ? 1_000_000 : /nova-micro/.test(id) ? 128_000 : 300_000,
      maxTokens: 10_000,
    };
  }
  return { reasoning: false, input: ["text"], cost, contextWindow: 128_000, maxTokens: 8192 };
}

// A listed entry's Bedrock model id. Portkey's integrated list names a
// model `@provider/id` and gives the bare id as its slug.
function bareId(id: string): string {
  return id.replace(/^@[^/]+\//, "");
}

// What the provider allows includes models no chat can run: rerankers,
// embedders, image, video and speech models. Only chat models are offered.
export function isChatModel(id: string): boolean {
  return !/(rerank|embed|stability\.|stable-|titan-image|nova-canvas|nova-reel|nova-sonic|marengo|pegasus|luma\.|image|tts|transcribe)/.test(id);
}

// Lists what the account's provider allows (Portkey's integrated model list:
// the models enabled for the provider in its Model Catalog, rather than the
// upstream's own list, which Bedrock gives only to IAM principals allowed
// bedrock:ListFoundationModels). That list is the model picker: catalog
// entries keep their metadata, other ids get per-family defaults, and the
// config file's own models stay whatever is listed. Throws so magpie logs
// the reason and keeps the registered catalog.
export async function discoverGatewayModels(
  config: PortkeyConfig,
  context: GatewayModelContext,
  send: typeof fetch = globalThis.fetch,
  log: (message: string) => void = console.error,
): Promise<ProviderModelConfig[]> {
  const catalog = () => toProviderModels(config.models, config.headers);
  if (!context.allowNetwork || context.signal.aborted) return catalog();
  const account = accountFormOf(context.credential);
  if (!account) throw new Error("portkey-bedrock: the signed-in account carries no gateway to list models from");

  // The account's own gateway, route and key.
  const base = account.baseUrl.replace(/\/+$/, "");
  const headers = resolveTemplateHeaders(config.headers, {
    [BASE_URL_ENV]: account.baseUrl,
    [PROVIDER_ENV]: account.provider,
  });
  delete headers[BASE_URL_HEADER];
  const res = await send(`${base}/models`, {
    headers: {
      ...headers,
      authorization: `Bearer ${account.apiKey}`,
      "x-portkey-api-key": account.apiKey,
      "x-portkey-fetch-integrated-models": "true",
    },
    signal: context.signal,
  });
  if (!res.ok) {
    // Every path reads or lets go of the body, so the connection is freed.
    // A gateway without a model list is fine.
    if (res.status === 404) {
      await res.body?.cancel().catch(() => {});
      return catalog();
    }
    // A refusal by the key, its budget, the organization's policy or a
    // guardrail keeps the catalog and says why, so a key that cannot list
    // models does not look like a gateway that simply has no models.
    if (res.status === 400 || res.status === 401 || res.status === 403 || res.status === 412 || res.status === 446) {
      const text = await res.text();
      const refusal = readGatewayRefusal(res.status, text);
      if (res.status === 403 || refusal.kind !== "unknown") {
        log(`portkey-bedrock: ${modelListRefusal(res.status, text)}`);
        return catalog();
      }
    } else {
      await res.body?.cancel().catch(() => {});
    }
    throw new Error(`portkey-bedrock: GET ${base}/models answered ${res.status}`);
  }

  // A refusal can also arrive in a 200: the gateway wraps what the upstream
  // answered, as it does for an IAM denial, and then the list is not a list.
  const text = await res.text();
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  const list = Array.isArray((body as { data?: unknown } | null)?.data)
    ? (body as { data: unknown[] }).data
    : Array.isArray(body)
      ? body
      : undefined;
  const entries = list ?? [];
  // A provider can allow what Bedrock will not run (a base id that needs an
  // inference profile, a model past its end of life); the catalog marks
  // those hidden, and they are left out as non-chat models are.
  const hidden = new Set(config.models.filter((model) => model.hidden).map((model) => model.id));
  const listed: Array<{ id: string; name?: string }> = [];
  for (const entry of entries as Array<string | { id?: unknown; slug?: unknown; name?: unknown }>) {
    const raw = typeof entry === "string" ? entry : typeof entry?.slug === "string" ? entry.slug : typeof entry?.id === "string" ? entry.id : undefined;
    const id = raw ? bareId(raw) : undefined;
    if (!id || !isChatModel(id) || hidden.has(id) || listed.some((model) => model.id === id)) continue;
    const name = typeof entry === "object" && typeof entry?.name === "string" && entry.name ? entry.name : undefined;
    listed.push({ id, name });
  }
  if (!listed.length) {
    log(`portkey-bedrock: ${
      !list ? modelListRefusal(res.status, text)
        : entries.length ? "the provider allows no chat model this plugin can serve; the built-in catalog stays"
          : "the provider listed no models; the built-in catalog stays"
    }`);
    return catalog();
  }

  const known = new Map(catalog().map((model) => [model.id, model]));
  const fromFile = new Set(config.models.filter((model) => model.fromConfig && !model.hidden).map((model) => model.id));
  const models: ProviderModelConfig[] = listed.map(({ id, name }) => known.get(id) ?? {
    id, name: name ?? id, ...discoveredModelDefaults(id), headers: modelHeaders(config.headers),
  });
  for (const id of fromFile) if (!listed.some((model) => model.id === id)) models.push(known.get(id)!);
  return models;
}
