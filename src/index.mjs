/**
 * zed2cli OpenCode plugin (OpenCode V2).
 *
 * Registers a `zed-ai` provider with OpenCode and bridges OpenAI chat
 * completions to Zed's proprietary `cloud.zed.dev/completions` endpoint in
 * process, so no proxy process is needed.
 *
 * How it works on OpenCode V2:
 *   - Providers are contributed with `ctx.provider.transform(...)`.
 *   - The OpenAI request is rewritten into Zed's `provider_request` envelope
 *     in a `http.request` session hook, and pointed at Zed's endpoint.
 *   - Zed's newline delimited JSON event stream is translated back into
 *     OpenAI server sent events in a `http.response` hook.
 *
 * Token sources, in order:
 *   1. ZED_TOKEN environment variable (ignored when already expired)
 *   2. ZED_TOKEN_SCRIPT, or a bundled scripts/zed-token.sh, or `zed2cli token --raw`
 *   3. ZED_TOKEN_FILE, or ~/.zed_jwt_token
 *
 * Environment overrides:
 *   ZED_DEBUG       set to 1 to log bridge activity to stderr
 *   ZED_ENDPOINT    completions endpoint (default https://cloud.zed.dev/completions)
 *   ZED_VERSION     Zed version header
 */
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

import { Plugin, Provider, Model } from "@opencode/plugin";
import {
    ZED_MODELS,
    ZED_ENDPOINT,
    ZED_VERSION,
    DEFAULT_MODEL,
    fetchZedModels,
    staticCatalog,
    resolveModelIn,
    normalizeModelId,
    jwtInfo,
} from "./models.mjs";
import { buildEnvelope, zedStreamToOpenAI } from "./protocol.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEBUG = /^(1|true|yes)$/i.test(process.env.ZED_DEBUG || "");
const log = (msg) => {
  if (DEBUG) console.error(`[zed-ai] ${msg}`);
};

const normalizeToken = (raw) => (raw || "").trim().replace(/^Bearer\s+/i, "").replace(/\s+/g, "");

let cachedToken = null;
let cachedExp = 0;
let cachedCatalog = null;

function activeCatalog() {
  return cachedCatalog || staticCatalog();
}

/**
 * Load the model list for the current plan. The live endpoint only lists
 * models this token can actually use; fall back to the static catalog when
 * the request fails (offline, expired token, server hiccup).
 */
async function loadCatalog(token) {
  if (cachedCatalog) return cachedCatalog;
  if (token) {
    try {
      const live = await fetchZedModels(token);
      if (Object.keys(live.models).length) {
        cachedCatalog = live;
        log(`live catalog: ${Object.keys(live.models).length} models, default ${live.defaultModel}`);
        return cachedCatalog;
      }
    } catch (err) {
      log(`live model fetch failed (${err.message}); using the static catalog`);
    }
  }
  cachedCatalog = staticCatalog();
  return cachedCatalog;
}

function readTokenFile() {
  const file = process.env.ZED_TOKEN_FILE || path.join(os.homedir(), ".zed_jwt_token");
  try {
    return normalizeToken(readFileSync(file, "utf8"));
  } catch {
    return "";
  }
}

function runTokenCli() {
  const bundled = path.join(HERE, "zed-token.sh");
  const script = process.env.ZED_TOKEN_SCRIPT;
  const candidates = [];
  if (script) candidates.push(script);
  else if (existsSync(bundled)) candidates.push(`bash ${bundled} --raw`);
  candidates.push("zed2cli token --raw");
  for (const cmd of candidates) {
    try {
      const out = execFileSync("bash", ["-lc", cmd], {
        timeout: 20_000,
        // Never let a stale exported token win inside the resolver.
        env: { ...process.env, ZED_TOKEN: "" },
      }).toString();
      const tok = normalizeToken(out.split(/\r?\n/).filter(Boolean).pop() || "");
      if (tok) return tok;
    } catch {
      /* try the next source */
    }
  }
  return "";
}

function resolveToken() {
  const now = Date.now();
  if (cachedToken && cachedExp && cachedExp - 60_000 > now) return cachedToken;

  let tok = normalizeToken(process.env.ZED_TOKEN);
  if (tok && jwtInfo(tok)?.expired) {
    log("ZED_TOKEN is expired, ignoring it");
    tok = "";
  }
  if (!tok) tok = runTokenCli();
  if (!tok) tok = readTokenFile();

  cachedToken = tok;
  cachedExp = jwtInfo(tok)?.exp ? jwtInfo(tok).exp * 1000 : 0;
  log(tok ? `token resolved (${jwtInfo(tok)?.expired ? "EXPIRED" : "valid"})` : "no token resolved");
  return tok;
}

function buildZedPayload(body, catalog) {
  const ctx = catalog || activeCatalog();
  const wanted = normalizeModelId(body.model || "");
  const requested = ctx.models[wanted] ? wanted : ctx.defaultModel;
  const info = resolveModelIn(ctx.models, requested) || resolveModelIn(ZED_MODELS, requested);
  const modelId = info?.id || ctx.defaultModel || DEFAULT_MODEL;
  const modelInfo = info || ctx.models[modelId] || ZED_MODELS[modelId] || { provider: "open_ai" };
  return buildEnvelope(body, { modelId, modelInfo, systemPrompt: body.system || "" });
}

function friendlyError(status, message) {
  if (status === 401) {
    return (
      "Zed token expired or you are signed out. Run `zed2cli token` to mint a fresh one " +
      "(or `zed2cli daemon install` to keep it refreshed), then retry. Upstream said: " +
      message
    );
  }
  if (status === 451) {
    return "Zed geo-blocked this request from your network egress. Run `zed2cli geo-check`. Upstream said: " + message;
  }
  return message;
}

function registerProvider(ctx, catalog) {
  const pid = Provider.ID.make("zed-ai");
  const models = catalog?.models || ZED_MODELS;
  return ctx.provider.transform((editor) => {
    editor.add({
      info: {
        ...Provider.Info.empty(pid),
        name: "Zed AI",
        activation: "enabled",
        package: "@opencode/ai/providers/openai-compatible",
        settings: { baseURL: "https://cloud.zed.dev" },
      },
      models: Object.entries(models).map(([id, m]) => ({
        ...Model.Info.default(pid, Model.ID.make(id)),
        name: m.name,
        capabilities: {
          tools: m.supportsTools,
          input: ["text", ...(m.supportsImages ? ["image"] : [])],
          output: ["text"],
        },
        limit: { context: m.context, output: m.output },
        cost: [],
      })),
    });
  });
}

export default Plugin.define({
  id: "zed-ai",
  async setup(ctx) {
    const token = resolveToken();
    const catalog = await loadCatalog(token);
    await registerProvider(ctx, catalog);
    log(`registered provider zed-ai with ${Object.keys(catalog.models).length} models`);

    await ctx.session.hook(
      "http.request",
      async (event) => {
        try {
          const original = JSON.parse(await event.request.clone().text());
          const zed = buildZedPayload(original);
          const token = resolveToken();
          event.request = new Request(process.env.ZED_ENDPOINT || ZED_ENDPOINT, {
            method: "POST",
            headers: {
              accept: "*/*",
              authorization: `Bearer ${token}`,
              "content-type": "application/json",
              "user-agent": `Zed/${process.env.ZED_VERSION || ZED_VERSION}`,
              "x-zed-client-supports-status-messages": "true",
              "x-zed-client-supports-stream-ended-request-completion-status": "true",
              "x-zed-version": process.env.ZED_VERSION || ZED_VERSION,
            },
            body: JSON.stringify(zed),
          });
        } catch (err) {
          log(`http.request failed: ${err.message}`);
        }
      },
      { providerID: "zed-ai" }
    );

    await ctx.session.hook(
      "http.response",
      async (event) => {
        try {
          if (event.response.status !== 200) {
            const text = await event.response.clone().text();
            let detail = text;
            try {
              const parsed = JSON.parse(text);
              detail = parsed.message || parsed.error?.message || text;
            } catch {
              /* keep raw text */
            }
            log(`upstream error ${event.response.status}: ${detail}`);
            event.response = new Response(
              JSON.stringify({ error: { message: friendlyError(event.response.status, detail), type: "zed_error" } }),
              { status: event.response.status, headers: { "content-type": "application/json" } }
            );
            return;
          }
          event.response = new Response(zedStreamToOpenAI(event.response), {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        } catch (err) {
          log(`http.response failed: ${err.message}`);
        }
      },
      { providerID: "zed-ai" }
    );
    log("hooks registered");
  },
});
