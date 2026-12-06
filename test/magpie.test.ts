import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { frame, textEvents, end, type WireEvent } from "./wire.ts";

const source = process.env.MAGPIE_SOURCE_DIR;
const root = dirname(dirname(fileURLToPath(import.meta.url)));

test("Magpie's actual Bun host: discovery, account keys, Anthropic SSE/JSON, thinking, tools and HTTP errors", { skip: !source, timeout: 60000 }, async () => {
  const temp = mkdtempSync(join(tmpdir(), "magpie-portkey-host-"));
  let events = textEvents();
  let status = 200;
  // How long a refusal asks to be waited for. Short here, as the plugin now
  // waits for it on the same account before magpie hears of the failure.
  let retryAfter = "0";
  const requests: Array<{ headers: any; body: any }> = [];
  const upstream = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString();
    if (req.method === "GET" || raw.length === 0) {
      requests.push({ headers: req.headers, body: null });
      res.writeHead(200, { "content-type": "application/json" });
      // Portkey's integrated list: the provider's models, the bare id as slug.
      res.end(JSON.stringify({ object: "list", data: [
        { id: `@aws-test/${model}`, slug: model, object: "model" },
        { id: "@aws-test/vendor.discovered-v1:0", slug: "vendor.discovered-v1:0", object: "model" },
        { id: "@aws-test/cohere.rerank-v3-5:0", slug: "cohere.rerank-v3-5:0", object: "model" },
      ] }));
      return;
    }
    requests.push({ headers: req.headers, body: JSON.parse(raw) });
    if (status !== 200) {
      res.writeHead(status, { "content-type": "application/json", "retry-after": retryAfter });
      res.end(JSON.stringify({ type: "throttlingException", message: "Slow down" }));
    } else {
      res.writeHead(200, { "content-type": "application/vnd.amazon.eventstream" });
      res.end(Buffer.concat(events.map(frame)));
    }
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const port = (upstream.address() as { port: number }).port;
  // Routing comes from each account's sign-in form, so the test needs no
  // config file — and never touches the user's own files: neither that nor
  // magpie's plugin list, which the test writes its own copy of below.
  writeFileSync(join(temp, "auth.json"), "{}");
  const pluginsPath = join(temp, "plugins.json");
  // One host process and a way to talk to it. magpie restarts the host for
  // real after saving a plugin's options (a new process, so nothing a plugin
  // kept from its last run survives), and the test starts one the same way.
  type Host = { child: ReturnType<typeof spawn>; rpc: (method: string, params?: unknown) => Promise<any>; stderr: () => string; stop: () => void };
  function startHost(): Host {
    const child = spawn(process.env.BUN_BIN ?? "bun", [join(source!, "internal/plugin/host.js")], {
      cwd: temp,
      env: { ...process.env, DO_NOT_TRACK: "1", PORTKEY_BEDROCK_PLUGINS: pluginsPath },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (data) => { stderr = (stderr + data).slice(-16000); });
    type Pending = { resolve: (value: any) => void; reject: (error: Error) => void; frames: any[]; timer: ReturnType<typeof setTimeout> };
    const pending = new Map<number, Pending>();
    let id = 0;
    const lines = createInterface({ input: child.stdout });
    lines.on("line", (line) => {
      const msg = JSON.parse(line);
      const call = pending.get(msg.id);
      if (!call) return;
      if (msg.event) { call.frames.push(msg); return; }
      clearTimeout(call.timer);
      pending.delete(msg.id);
      if (msg.error) call.reject(new Error(msg.error.message));
      else call.resolve({ result: msg.result, frames: call.frames });
    });
    const stop = () => {
      for (const call of pending.values()) clearTimeout(call.timer);
      pending.clear();
      child.kill();
      lines.close();
    };
    child.on("exit", (code) => {
      for (const call of pending.values()) {
        clearTimeout(call.timer); call.reject(new Error(`Magpie host exited ${code}: ${stderr}`));
      }
      pending.clear();
    });
    function rpc(method: string, params: unknown = {}): Promise<any> {
      const key = ++id;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { pending.delete(key); reject(new Error(`Magpie ${method} timed out: ${stderr}`)); }, 25000);
        pending.set(key, { resolve, reject, frames: [], timer });
        child.stdin.write(JSON.stringify({ id: key, method, params }) + "\n");
      });
    }
    return { child, rpc, stderr: () => stderr, stop };
  }
  const stderr = () => host.stderr();
  const host: Host = startHost();
  const rpc = (method: string, params?: unknown) => host.rpc(method, params);
  const model = "us.anthropic.claude-opus-4-8";
  async function ask(body: Record<string, unknown> = {}, account?: string) {
    const response = await rpc("fetch", {
      provider: "portkey-bedrock", model, account, npm: "@ai-sdk/anthropic", url: "http://pi.magpie/v1/messages", method: "POST",
      headers: { "content-type": "application/json" },
      body: Buffer.from(JSON.stringify({ model, max_tokens: 1000, system: "System prompt", messages: [{ role: "user", content: "Hi" }], stream: true, ...body })).toString("base64"),
    });
    const head = response.frames.find((f: any) => f.event === "head");
    const data = Buffer.concat(response.frames.filter((f: any) => f.event === "chunk").map((f: any) => Buffer.from(f.data, "base64"))).toString();
    return { head, data };
  }
  // Signs an account in through the provider's GUI form, replaying exactly
  // what magpie's front end does (app.js startPluginSignIn / pluginAnswer):
  // every answer is one `prompt` round carrying the answer, immediately
  // followed by a round with the accumulated inputs only — after the last
  // answer too, before it authorizes. The form must neither ask again nor
  // loop back to its first field; authorize then finishes the login with no
  // URL (nothing opens) and the callback saves it.
  async function signInForm(account: string | undefined, baseUrl: string, provider: string, apiKey: string, name = "") {
    let inputs: Record<string, string> = {};
    const asked: string[] = [];
    // startPluginSignIn: a round with the inputs so far
    let r = (await rpc("prompt", { provider: "portkey-bedrock", method: 0, inputs })).result;
    while (r?.prompt) {
      const q = r.prompt;
      asked.push(q.message);
      if (asked.length > 4) throw new Error(`the form asked again: ${asked.join(" / ")}`);
      const value = /base URL/i.test(q.message) ? baseUrl
        : /provider slug/i.test(q.message) ? provider
          : /API key/i.test(q.message) ? apiKey
            : name;
      // pluginAnswer: the answer, as the host's plugin-signin/prompt adds it
      inputs = { ...inputs, [q.key]: value };
      await rpc("prompt", { provider: "portkey-bedrock", method: 0, inputs });
      // …then startPluginSignIn again with what it gave back
      r = (await rpc("prompt", { provider: "portkey-bedrock", method: 0, inputs })).result;
    }
    assert.deepEqual(asked.map((m) => m.split(" ")[1]), ["gateway", "provider", "API", "name"], asked.join(" / "));
    const authorize = await rpc("authorize", { provider: "portkey-bedrock", method: 0, inputs, ...(account ? { account } : {}) });
    // Older hosts answer without `ok`; a session is what both versions give.
    assert.ok(authorize.result.session, JSON.stringify(authorize.result));
    // The finish is automatic: nothing opens, nothing is pasted.
    assert.equal(authorize.result.method, "auto");
    assert.equal(authorize.result.url, "");
    const done = await rpc("callback", { session: authorize.result.session });
    assert.equal(done.result.ok, true, JSON.stringify(done.result));
    return done.result.account as string;
  }
  try {
    const init = await rpc("init", { directory: temp, authPath: join(temp, "auth.json"), piPath: join(source!, "internal/plugin/pi.js"), plugins: [{ spec: root, target: root }] });
    assert.equal(init.result.plugins[0].error, undefined, init.result.plugins[0].error ?? stderr());
    assert.deepEqual(init.result.plugins[0].provides, ["portkey-bedrock"]);
    const { result: providers } = await rpc("providers");
    assert.equal(providers[0].models.length, JSON.parse(readFileSync(join(root, "models.json"), "utf8")).filter((m: any) => !m.hidden).length);
    assert.ok(providers[0].models.find((m: any) => m.id === model).variants.includes("max"));
    const first = await signInForm(undefined, `http://127.0.0.1:${port}/v1`, "@aws-test", "first-test-key", "Team A");
    assert.equal(first, "portkey-bedrock");
    // The signed-in account triggers the model refresh: what its provider
    // allows is the picker, the reranker left out.
    const listed = await rpc("providers");
    assert.deepEqual(listed.result[0].models.map((m: any) => m.id), [model, "vendor.discovered-v1:0"], stderr());
    assert.ok(listed.result[0].models.some((m: any) => m.id === "vendor.discovered-v1:0"));
    const listedRequest = requests.find((r) => r.body === null)!;
    assert.ok(listedRequest, "the gateway was asked for its model list");
    assert.equal(listedRequest.headers["x-portkey-api-key"], "first-test-key");
    assert.equal(listedRequest.headers["x-portkey-fetch-integrated-models"], "true");
    const stream = await ask();
    assert.equal(stream.head.status, 200, stream.data);
    assert.match(stream.head.headers["content-type"], /text\/event-stream/);
    assert.match(stream.data, /Hello 世界 🐦/);
    assert.match(stream.data, /message_stop/);
    assert.match(stream.data, /cache_read_input_tokens":3/);
    assert.match(stream.data, /cache_creation_input_tokens":2/);
    assert.equal(requests.at(-1)!.headers["authorization"], "Bearer first-test-key");
    assert.equal(requests.at(-1)!.headers["x-portkey-api-key"], "first-test-key");
    assert.equal(requests.at(-1)!.body.system[0].text, "System prompt");
    assert.deepEqual(requests.at(-1)!.body.system.at(-1), { cachePoint: { type: "default" } });

    const json = await ask({ stream: false });
    assert.equal(json.head.status, 200, json.data);
    assert.equal(JSON.parse(json.data).content[0].text, "Hello 世界 🐦");

    events = [
      ["messageStart", { role: "assistant" }],
      ["contentBlockDelta", { contentBlockIndex: 0, delta: { reasoningContent: { text: "Consider this" } } }],
      ["contentBlockDelta", { contentBlockIndex: 0, delta: { reasoningContent: { signature: "sig-1" } } }],
      ["contentBlockStop", { contentBlockIndex: 0 }],
      ["contentBlockStart", { contentBlockIndex: 1, start: { toolUse: { toolUseId: "call_1", name: "lookup" } } }],
      ["contentBlockDelta", { contentBlockIndex: 1, delta: { toolUse: { input: '{"q":"value"}' } } }],
      ["contentBlockStop", { contentBlockIndex: 1 }], ...end("tool_use"),
    ] satisfies WireEvent[];
    const tools = await ask({ thinking: { type: "adaptive" }, output_config: { effort: "max" }, tools: [{ name: "lookup", description: "Look up", input_schema: { type: "object", properties: { q: { type: "string" } } } }] });
    assert.equal(tools.head.status, 200, tools.data);
    assert.match(tools.data, /signature_delta/);
    assert.match(tools.data, /sig-1/);
    assert.match(tools.data, /tool_use/);
    assert.match(tools.data, /input_json_delta/);
    assert.equal(requests.at(-1)!.body.toolConfig.tools[0].toolSpec.name, "lookup");
    assert.equal(requests.at(-1)!.body.additionalModelRequestFields.output_config.effort, "max");

    // A second account, through the same form, routed to its own gateway
    // and provider slug: requests for it leave with its key and route even
    // while the first stays signed in.
    const secondKey = await signInForm("new", `http://127.0.0.1:${port}/v1`, "@aws-second", "second-test-key");
    events = textEvents();
    const secondAnswer = await ask({}, secondKey);
    assert.equal(secondAnswer.head.status, 200, secondAnswer.data);
    assert.equal(requests.at(-1)!.headers["x-portkey-api-key"], "second-test-key");
    assert.equal(requests.at(-1)!.headers["x-portkey-provider"], "@aws-second");

    // A refusal that keeps coming: tried again on the same account (twice by
    // default), and magpie is then handed the last 429 and its Retry-After,
    // so its own failover still works. Chat requests are counted; a model
    // list can be asked for in between.
    const chats = (from: number) => requests.slice(from).filter((r) => r.body !== null).length;
    status = 429;
    const before = requests.length;
    const failure = await ask();
    assert.equal(failure.head.status, 429, failure.data);
    assert.equal(failure.head.headers["retry-after"], "0");
    assert.match(failure.data, /Slow down/);
    assert.equal(chats(before), 3, "first try and two retries");
    // A wait of a minute or more is not waited: magpie hears of it at once,
    // and can move to another account.
    retryAfter = "120";
    const long = requests.length;
    const refused = await ask();
    assert.equal(refused.head.status, 429, refused.data);
    assert.equal(refused.head.headers["retry-after"], "120");
    assert.equal(chats(long), 1, "no wait of two minutes");
    retryAfter = "0";
    const auth = JSON.parse(readFileSync(join(temp, "auth.json"), "utf8"));
    // The form's sign-ins are stored as oauth credentials carrying the key
    // and the account's routing env, one entry per account.
    assert.equal(auth["portkey-bedrock"].access, "first-test-key");
    assert.equal(auth[secondKey].access, "second-test-key");
    assert.equal(auth[secondKey].env.PORTKEY_PROVIDER, "@aws-second");
    assert.ok(auth[secondKey].expires > Date.now() + 3650 * 24 * 3600 * 1000);

    // Account names, as magpie lists them: the alias given, else both ends
    // of the key.
    assert.equal(auth["portkey-bedrock"].accountId, "Team A");
    assert.equal(auth[secondKey].accountId, "API key seco…-key");
    const named = (await rpc("providers")).result[0].accounts;
    assert.deepEqual(
      named.map((a: any) => a.accountId).sort(),
      ["API key seco…-key", "Team A"],
    );

    // magpie takes a sign-in under a name it already has for that account
    // again: a second key given the same alias replaces the first rather
    // than adding a third account. Say so in the docs; prove it here.
    const again = await signInForm("new", `http://127.0.0.1:${port}/v1`, "@aws-third", "third-test-key", "Team A");
    assert.equal(again, "portkey-bedrock");
    const after = JSON.parse(readFileSync(join(temp, "auth.json"), "utf8"));
    assert.equal(Object.keys(after).filter((k) => k.startsWith("portkey-bedrock")).length, 2);
    assert.equal(after["portkey-bedrock"].access, "third-test-key");

    // magpie's plugin options, as its Plugins page's Options editor saves
    // them: in plugins.json, and then the host restarted. A pi extension is
    // handed nothing of them, so it reads the file itself as it starts.
    // magpie keeps the spec as the plugin was added, version and all: a
    // real plugins.json has "@jack-yang/magpie-portkey-bedrock@latest", and
    // 2.6.0 and 2.6.1 never found an entry written so.
    const writeOptions = (options: Record<string, unknown>) =>
      writeFileSync(pluginsPath, JSON.stringify({ plugins: [{ spec: "@jack-yang/magpie-portkey-bedrock@latest", options }] }));
    const start = async () => {
      host.stop();
      Object.assign(host, startHost());
      const loaded = await rpc("init", { directory: temp, authPath: join(temp, "auth.json"), piPath: join(source!, "internal/plugin/pi.js"), plugins: [{ spec: root, target: root }] });
      assert.equal(loaded.result.plugins[0].error, undefined, loaded.result.plugins[0].error ?? stderr());
    };
    // The headers of the last chat request: a restarted host lists the
    // models again, and that GET may come last.
    const lastHeaders = () => requests.filter((r) => r.body !== null).at(-1)!.headers;
    // Tries a request that keeps failing, and counts how often it was sent.
    // Chat requests only: a restarted host lists the models again, and that
    // GET can land in between.
    const tries = async () => {
      status = 503;
      const before = requests.length;
      await ask();
      status = 200;
      return requests.slice(before).filter((r) => r.body !== null).length;
    };
    status = 200;
    events = textEvents();
    // As the plugin ships, with nothing saved: no content in Portkey's logs,
    // two retries on the same account, and never a config for the gateway
    // (one would be refused where inline configs are blocked).
    writeOptions({});
    await start();
    await ask();
    assert.equal(lastHeaders()["x-portkey-debug"], "false");
    assert.equal(lastHeaders()["x-portkey-config"], undefined);
    assert.equal(await tries(), 3);
    // Each switch saved shows on the request made after the restart: these
    // are the switches as magpie stores them, found under a spec with its
    // version on.
    writeOptions({ log: true, retry: 3, cacheTtl1h: true });
    await start();
    const on = await ask();
    assert.equal(on.head.status, 200, on.data);
    assert.equal(lastHeaders()["x-portkey-debug"], undefined);
    assert.equal(lastHeaders()["x-portkey-config"], undefined);
    assert.deepEqual(requests.filter((r) => r.body !== null).at(-1)!.body.system.at(-1), { cachePoint: { type: "default", ttl: "1h" } });
    assert.equal(await tries(), 4);
    // Retry 0: one try, the failure to magpie at once.
    writeOptions({ retry: 0 });
    await start();
    assert.equal(await tries(), 1);
    // Back again: a restart with a switch gone returns it to its default.
    writeOptions({ retry: 1 });
    await start();
    await ask();
    assert.equal(lastHeaders()["x-portkey-debug"], "false");
    assert.equal(await tries(), 2);
    // A switch magpie saved that this plugin does not know is refused, and
    // the reason reaches magpie's log: a mistyped one must not pass silently.
    writeOptions({ logs: false });
    await start();
    assert.match(stderr(), /unknown field logs \(known: log, retry, cacheTtl1h\)/);
  } finally {
    host.stop();
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    rmSync(temp, { recursive: true, force: true });
  }
});
