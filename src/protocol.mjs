/**
 * Zed completion protocol helpers.
 *
 * cloud.zed.dev now forwards different payload shapes to different upstreams:
 *
 *   - `open_ai` models take an OpenAI Responses API request and stream
 *     `response.*` events (response.output_text.delta, response.completed,
 *     response.function_call_arguments.delta, ...).
 *   - Anthropic and Google models still take the Anthropic Messages shape
 *     and stream `message_start` / `content_block_delta` events.
 *
 * Both shapes travel inside the same Zed envelope:
 *   { thread_id, prompt_id, intent, provider, model, provider_request, system }
 *
 * This module builds that envelope and turns either stream back into OpenAI
 * chat.completions server sent events, so the plugin and the proxy share one
 * implementation.
 */

import crypto from "node:crypto";

const uuid = () => crypto.randomUUID();
const now = () => Math.floor(Date.now() / 1000);

export const DEFAULT_ENVELOPE_SYSTEM = "";

export function safeJsonParse(str) {
    if (!str) return null;
    try {
        return JSON.parse(str);
    } catch {
        return null;
    }
}

/** True when a Zed provider key expects the OpenAI Responses wire format. */
export function usesResponsesApi(provider) {
    return provider === "open_ai";
}

function textOf(content) {
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    return content
        .map((b) => (typeof b === "string" ? b : b?.text ?? b?.content ?? ""))
        .filter(Boolean)
        .join("");
}

function dataUriImage(url) {
    const m = String(url || "").match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/s);
    return m ? { media_type: m[1], data: m[2] } : null;
}

// ---------------------------------------------------------------------------
// OpenAI chat.completions -> Responses API input
// ---------------------------------------------------------------------------

function contentBlocksToResponses(content, role) {
    const out = [];
    if (typeof content === "string") {
        if (content) out.push({ type: role === "assistant" ? "output_text" : "input_text", text: content });
        return out;
    }
    if (!Array.isArray(content)) return out;
    for (const block of content) {
        if (!block) continue;
        if (typeof block === "string") {
            out.push({ type: role === "assistant" ? "output_text" : "input_text", text: block });
        } else if (block.type === "text" || block.type === "input_text" || block.type === "output_text") {
            if (block.text) out.push({ type: role === "assistant" ? "output_text" : "input_text", text: block.text });
        } else if (block.type === "image_url" || block.type === "input_image") {
            const url = block.image_url?.url || block.image_url || "";
            const img = dataUriImage(url);
            if (img) {
                out.push({ type: "input_image", image_url: url });
            } else if (url) {
                out.push({ type: "input_image", image_url: url });
            }
        } else if (block.type === "tool_use") {
            // Anthropic style assistant tool call, rewritten below by the caller.
            continue;
        } else if (block.type === "image" && block.source?.data) {
            out.push({
                type: "input_image",
                image_url: `data:${block.source.media_type || "image/png"};base64,${block.source.data}`,
            });
        }
    }
    return out;
}

/**
 * Convert OpenAI chat.completions messages into Responses API `instructions`
 * plus `input` items. System messages are folded into instructions.
 */
export function messagesToResponses(messages) {
    const instructions = [];
    const input = [];

    for (const m of messages || []) {
        if (!m) continue;

        if (m.role === "system" || m.role === "developer") {
            const text = textOf(m.content);
            if (text) instructions.push(text);
            continue;
        }

        if (m.role === "user") {
            const content = contentBlocksToResponses(m.content, "user");
            if (content.length) input.push({ type: "message", role: "user", content });
            continue;
        }

        if (m.role === "assistant") {
            const text = textOf(m.content);
            if (text) {
                input.push({
                    type: "message",
                    role: "assistant",
                    content: [{ type: "output_text", text }],
                });
            }
            for (const tc of m.tool_calls || []) {
                input.push({
                    type: "function_call",
                    call_id: tc.id || uuid(),
                    name: tc.function?.name || tc.name || "tool",
                    arguments: tc.function?.arguments || tc.arguments || "{}",
                });
            }
            continue;
        }

        if (m.role === "tool") {
            input.push({
                type: "function_call_output",
                call_id: m.tool_call_id || m.call_id || uuid(),
                output: textOf(m.content) || "",
            });
            continue;
        }

        const content = contentBlocksToResponses(m.content, "user");
        if (content.length) input.push({ type: "message", role: "user", content });
    }

    return { instructions: instructions.join("\n\n"), input };
}

/** Convert OpenAI chat.completions tools to Responses API function tools. */
export function toolsToResponses(tools) {
    if (!Array.isArray(tools)) return undefined;
    const out = [];
    for (const tool of tools) {
        if (!tool) continue;
        const fn = tool.function || tool;
        if (!fn.name) continue;
        out.push({
            type: "function",
            name: fn.name,
            description: fn.description || "",
            parameters: fn.parameters || fn.input_schema || { type: "object", properties: {} },
        });
    }
    return out.length ? out : undefined;
}

// ---------------------------------------------------------------------------
// OpenAI chat.completions -> Anthropic Messages (legacy providers)
// ---------------------------------------------------------------------------

function contentToBlocks(content) {
    if (typeof content === "string") return content ? [{ type: "text", text: content }] : [];
    if (!Array.isArray(content)) return [];
    return content
        .map((b) => {
            if (!b) return null;
            if (b.type === "text") return { type: "text", text: b.text || "" };
            if (b.type === "image_url") {
                const img = dataUriImage(b.image_url?.url || "");
                return img ? { type: "image", source: { type: "base64", media_type: img.media_type, data: img.data } } : null;
            }
            return b;
        })
        .filter(Boolean);
}

export function messagesToAnthropic(messages) {
    const clean = [];
    const systemParts = [];
    for (const m of messages || []) {
        if (!m) continue;
        if (m.role === "system" || m.role === "developer") {
            const text = textOf(m.content);
            if (text) systemParts.push(text);
            continue;
        }
        if (m.role === "user") {
            clean.push({ role: "user", content: contentToBlocks(m.content) });
        } else if (m.role === "assistant") {
            const blocks = contentToBlocks(m.content);
            for (const tc of m.tool_calls || []) {
                blocks.push({
                    type: "tool_use",
                    id: tc.id || uuid(),
                    name: tc.function?.name,
                    input: safeJsonParse(tc.function?.arguments) || {},
                });
            }
            if (blocks.length) clean.push({ role: "assistant", content: blocks });
        } else if (m.role === "tool") {
            clean.push({
                role: "user",
                content: [
                    {
                        type: "tool_result",
                        tool_use_id: m.tool_call_id,
                        content: [{ type: "text", text: textOf(m.content) || "" }],
                        is_error: false,
                    },
                ],
            });
        }
    }
    return { messages: clean, system: systemParts.join("\n\n") };
}

function anthropicTools(tools) {
    if (!Array.isArray(tools)) return undefined;
    const out = tools
        .map((t) => {
            if (!t) return null;
            const fn = t.function || t;
            if (!fn.name) return null;
            return {
                name: fn.name,
                description: fn.description,
                input_schema: fn.parameters || fn.input_schema || { type: "object", properties: {} },
            };
        })
        .filter(Boolean);
    return out.length ? out : undefined;
}

// ---------------------------------------------------------------------------
// Envelope builders
// ---------------------------------------------------------------------------

/**
 * Build the Zed request envelope for one model.
 *
 * `modelInfo.provider` decides the provider_request shape. `systemPrompt`
 * is sent both inside provider_request (where each upstream expects it) and
 * at the envelope level (which Zed forwards to its own wrappers).
 */
export function buildEnvelope(body, { modelId, modelInfo, systemPrompt = "" }) {
    const provider = modelInfo?.provider || "open_ai";
    const maxTokens = body.max_tokens || body.max_completion_tokens || modelInfo?.output || 64000;
    const temperature = body.temperature ?? 1.0;

    let providerRequest;
    if (usesResponsesApi(provider)) {
        const { instructions, input } = messagesToResponses(body.messages);
        const instructionsWithSystem = [systemPrompt, instructions].filter(Boolean).join("\n\n");
        providerRequest = {
            model: modelId,
            stream: true,
            input,
            ...(instructionsWithSystem && { instructions: instructionsWithSystem }),
            max_output_tokens: maxTokens,
            ...(toolsToResponses(body.tools) && { tools: toolsToResponses(body.tools) }),
        };
    } else {
        const { messages, system } = messagesToAnthropic(body.messages);
        const combinedSystem = [systemPrompt, system].filter(Boolean).join("\n\n");
        providerRequest = {
            model: modelId,
            max_tokens: maxTokens,
            messages,
            ...(anthropicTools(body.tools) && { tools: anthropicTools(body.tools) }),
            system: combinedSystem,
        };
    }

    return {
        thread_id: uuid(),
        prompt_id: uuid(),
        intent: "user_prompt",
        provider,
        model: modelId,
        provider_request: providerRequest,
        system: systemPrompt,
        temperature,
    };
}

// ---------------------------------------------------------------------------
// Zed NDJSON stream -> OpenAI chat.completions SSE
// ---------------------------------------------------------------------------

function openAiChunk(payload) {
    return `data: ${JSON.stringify(payload)}\n\n`;
}

/**
 * Translate a Zed completion stream into OpenAI chat.completions SSE.
 * Handles both the Responses API events and the Anthropic message events.
 *
 * @param {Response} zedResponse
 * @param {{ model?: string, onStats?: (stats: {finishReason: string, usage: object|null, id: string}) => void }} [opts]
 * @returns {ReadableStream<Uint8Array>}
 */
export function zedStreamToOpenAI(zedResponse, opts = {}) {
    const reader = zedResponse.body.getReader();
    const decoder = new TextDecoder();
    const encoder = new TextEncoder();
    const id = `chatcmpl-${uuid()}`;
    const model = opts.model || "";

    let roleSent = false;
    let finishReason = "stop";
    let usage = null;
    let finished = false;
    /** @type {Map<number, {index:number,id:string,name:string,arguments:string,done:boolean}>} */
    const toolCalls = new Map();

    return new ReadableStream({
        async start(controller) {
            let buffer = "";

            const send = (obj) => controller.enqueue(encoder.encode(openAiChunk(obj)));
            const sendRole = (m) => {
                if (roleSent) return;
                roleSent = true;
                send({
                    id,
                    object: "chat.completion.chunk",
                    created: now(),
                    model: m || model,
                    choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }],
                });
            };
            const flushTool = (index) => {
                const tc = toolCalls.get(index);
                if (!tc || tc.done) return;
                tc.done = true;
                send({
                    id,
                    object: "chat.completion.chunk",
                    created: now(),
                    model,
                    choices: [
                        {
                            index: 0,
                            delta: {
                                tool_calls: [
                                    {
                                        index: tc.index,
                                        id: tc.id,
                                        type: "function",
                                        function: { name: tc.name, arguments: tc.arguments || "{}" },
                                    },
                                ],
                            },
                        },
                    ],
                });
            };
            const flushAllTools = () => {
                for (const index of [...toolCalls.keys()]) flushTool(index);
            };
            const finish = () => {
                if (finished) return;
                flushAllTools();
                finished = true;
                send({
                    id,
                    object: "chat.completion.chunk",
                    created: now(),
                    model,
                    choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
                });
                if (opts.onStats) opts.onStats({ finishReason, usage, id });
                controller.enqueue(encoder.encode("data: [DONE]\n\n"));
            };

            try {
                while (true) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    buffer += decoder.decode(value, { stream: true });
                    const lines = buffer.split("\n");
                    buffer = lines.pop() || "";

                    for (const rawLine of lines) {
                        const line = rawLine.trim();
                        if (!line) continue;

                        let json;
                        try {
                            json = JSON.parse(line);
                        } catch {
                            continue;
                        }

                        // End marker used by Zed when nothing streamed.
                        if (json.status === "stream_ended") {
                            finish();
                            continue;
                        }

                        const event = json.event;
                        if (!event) continue;

                        // ---- Anthropic style events -------------------------
                        if (event.type === "message_start") {
                            usage = event.message?.usage ?? usage;
                            sendRole(event.message?.model);
                        } else if (event.type === "content_block_start" && event.content_block?.type === "tool_use") {
                            const index = event.index ?? 0;
                            toolCalls.set(index, {
                                index,
                                id: event.content_block.id || uuid(),
                                name: event.content_block.name,
                                arguments: "",
                                done: false,
                            });
                            const input = event.content_block.input;
                            if (input && typeof input === "object" && Object.keys(input).length > 0) {
                                toolCalls.get(index).arguments += JSON.stringify(input);
                            }
                        } else if (event.type === "content_block_delta" && event.delta?.partial_json) {
                            const tc = toolCalls.get(event.index ?? 0);
                            if (tc) tc.arguments += event.delta.partial_json;
                        } else if (event.type === "content_block_delta" && event.delta?.text) {
                            sendRole();
                            send({
                                id,
                                object: "chat.completion.chunk",
                                created: now(),
                                model,
                                choices: [{ index: 0, delta: { content: event.delta.text }, finish_reason: null }],
                            });
                        } else if (event.type === "content_block_stop") {
                            flushTool(event.index ?? 0);
                        } else if (event.type === "message_delta") {
                            if (event.usage) usage = event.usage;
                            if (event.delta?.stop_reason) {
                                finishReason = event.delta.stop_reason === "tool_use" ? "tool_calls" : "stop";
                            }
                        } else if (event.type === "message_stop") {
                            finish();
                        }

                        // ---- OpenAI Responses style events ------------------
                        else if (event.type === "response.created" || event.type === "response.in_progress") {
                            sendRole(event.response?.model);
                        } else if (event.type === "response.output_item.added" && event.item?.type === "function_call") {
                            const index = event.output_index ?? toolCalls.size;
                            toolCalls.set(index, {
                                index,
                                id: event.item.call_id || event.item.id || uuid(),
                                name: event.item.name || "tool",
                                arguments: event.item.arguments || "",
                                done: false,
                            });
                        } else if (event.type === "response.function_call_arguments.delta") {
                            const index = event.output_index ?? 0;
                            const tc = toolCalls.get(index);
                            if (tc) tc.arguments += event.delta || "";
                        } else if (event.type === "response.function_call_arguments.done") {
                            const index = event.output_index ?? 0;
                            const tc = toolCalls.get(index);
                            if (tc && event.arguments) tc.arguments = event.arguments;
                        } else if (event.type === "response.output_text.delta" && event.delta) {
                            sendRole();
                            send({
                                id,
                                object: "chat.completion.chunk",
                                created: now(),
                                model,
                                choices: [{ index: 0, delta: { content: event.delta }, finish_reason: null }],
                            });
                        } else if (event.type === "response.output_item.done" && event.item?.type === "function_call") {
                            const index = event.output_index ?? 0;
                            const tc = toolCalls.get(index);
                            if (tc) {
                                if (event.item.arguments) tc.arguments = event.item.arguments;
                                finishReason = "tool_calls";
                            }
                            flushTool(index);
                        } else if (event.type === "response.completed") {
                            const response = event.response || {};
                            if (response.usage) usage = response.usage;
                            const hasTool = (response.output || []).some((item) => item?.type === "function_call");
                            if (hasTool) finishReason = "tool_calls";
                            finish();
                        } else if (event.type === "response.failed" || event.type === "error") {
                            const message =
                                event.response?.error?.message || event.error?.message || event.message || "Zed stream failed";
                            controller.error(new Error(message));
                            try { await reader.cancel(); } catch { /* ignore */ }
                            return;
                        }
                    }
                }
                finish();
            } catch (err) {
                controller.error(err);
            } finally {
                try { await reader.cancel(); } catch { /* ignore */ }
                try { controller.close(); } catch { /* already closed */ }
            }
        },
    });
}
