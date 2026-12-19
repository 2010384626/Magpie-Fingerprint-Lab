// 能力实测的请求层：在检测器 SDK 拼好的基础请求上，换成多轮对话、加上图片 / 工具 / 输出上限，
// 套用客户端预设和检测代理，然后解析四种协议的流式或整段回复（文本、推理、工具调用、用量、结束原因）。

import { fetchSample } from "../engine/sample-transport.mjs";
import { applyClient, mergeHeaders } from "../engine/clients.mjs";

const PLACEHOLDER_KEY = "fplab-no-key";
const AUTH_HEADERS = ["authorization", "x-api-key", "x-goog-api-key"];
const record = (value) => (value && typeof value === "object" && !Array.isArray(value) ? value : {});
const items = (value) => (Array.isArray(value) ? value.filter((item) => item && typeof item === "object") : []);
const string = (value) => (typeof value === "string" ? value : "");
const num = (value) => (Number.isFinite(Number(value)) && value !== null && value !== "" ? Number(value) : null);

export class UpstreamError extends Error {
  constructor(message, { status = null, body = "" } = {}) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

/** 各协议“因为输出上限被截断”的结束原因。 */
export const LENGTH_FINISH = new Set(["length", "max_tokens", "MAX_TOKENS", "incomplete:max_output_tokens"]);

const dataUrl = (image) => `data:${image.mime};base64,${image.b64}`;

// conv：[{ role:'user', text, image? } | { role:'assistant', raw } | { role:'tool', results:[{ id, name, content }] }]
function convert(api, conv) {
  if (api === "chat_completions") {
    return conv.flatMap((turn) => {
      if (turn.role === "user") {
        return [{ role: "user", content: turn.image ? [{ type: "text", text: turn.text }, { type: "image_url", image_url: { url: dataUrl(turn.image) } }] : turn.text }];
      }
      if (turn.role === "assistant") return [turn.raw];
      return turn.results.map((result) => ({ role: "tool", tool_call_id: result.id, content: result.content }));
    });
  }
  if (api === "responses") {
    return conv.flatMap((turn) => {
      if (turn.role === "user") {
        const content = [{ type: "input_text", text: turn.text }];
        if (turn.image) content.push({ type: "input_image", image_url: dataUrl(turn.image) });
        return [{ role: "user", content }];
      }
      if (turn.role === "assistant") return turn.raw;
      return turn.results.map((result) => ({ type: "function_call_output", call_id: result.id, output: result.content }));
    });
  }
  if (api === "messages") {
    return conv.map((turn) => {
      if (turn.role === "user") {
        const content = [{ type: "text", text: turn.text }];
        if (turn.image) content.push({ type: "image", source: { type: "base64", media_type: turn.image.mime, data: turn.image.b64 } });
        return { role: "user", content };
      }
      if (turn.role === "assistant") return { role: "assistant", content: turn.raw };
      return { role: "user", content: turn.results.map((result) => ({ type: "tool_result", tool_use_id: result.id, content: result.content })) };
    });
  }
  return conv.map((turn) => {
    if (turn.role === "user") {
      const parts = [{ text: turn.text }];
      if (turn.image) parts.push({ inlineData: { mimeType: turn.image.mime, data: turn.image.b64 } });
      return { role: "user", parts };
    }
    if (turn.role === "assistant") return { role: "model", parts: turn.raw };
    return { role: "user", parts: turn.results.map((result) => ({ functionResponse: { name: result.name, response: { result: result.content } } })) };
  });
}

function addTools(api, body, tools) {
  if (!tools?.length) return;
  if (api === "chat_completions") body.tools = tools.map((tool) => ({ type: "function", function: { name: tool.name, description: tool.description, parameters: tool.parameters } }));
  else if (api === "responses") body.tools = tools.map((tool) => ({ type: "function", name: tool.name, description: tool.description, parameters: tool.parameters }));
  else if (api === "messages") body.tools = tools.map((tool) => ({ name: tool.name, description: tool.description, input_schema: tool.parameters }));
  else body.tools = [{ functionDeclarations: tools.map((tool) => ({ name: tool.name, description: tool.description, parameters: tool.parameters })) }];
}

function setMaxTokens(api, body, maxTokens, chatField) {
  if (!maxTokens) return;
  if (api === "chat_completions") body[chatField] = maxTokens;
  else if (api === "responses") body.max_output_tokens = maxTokens;
  else if (api === "messages") body.max_tokens = maxTokens;
  else body.generationConfig = { ...record(body.generationConfig), maxOutputTokens: maxTokens };
}

function normalizeUsage(api, raw) {
  const usage = record(raw);
  if (!Object.keys(usage).length) return null;
  if (api === "gemini") {
    const thoughts = num(usage.thoughtsTokenCount) || 0;
    const candidates = num(usage.candidatesTokenCount);
    return { input: num(usage.promptTokenCount), output: candidates === null ? null : candidates + thoughts, reasoning: thoughts || null };
  }
  if (api === "messages") {
    const input = num(usage.input_tokens);
    const cached = (num(usage.cache_creation_input_tokens) || 0) + (num(usage.cache_read_input_tokens) || 0);
    return { input: input === null ? null : input + cached, output: num(usage.output_tokens), reasoning: null };
  }
  if (api === "responses") {
    return { input: num(usage.input_tokens), output: num(usage.output_tokens), reasoning: num(usage.output_tokens_details?.reasoning_tokens) };
  }
  return { input: num(usage.prompt_tokens), output: num(usage.completion_tokens), reasoning: num(usage.completion_tokens_details?.reasoning_tokens) };
}

// 解析状态：流式和整段共用。
function createAccumulator(api, started) {
  const acc = {
    text: "",
    reasoningChars: 0,
    calls: [], // [{ id, name, args }]
    finish: "",
    usageRaw: null,
    model: "",
    events: 0,
    deltas: 0,
    terminal: false,
    ttftMs: null,
    raw: null,
  };
  const chatCalls = new Map();
  const blocks = new Map(); // messages：index → block
  const parts = []; // gemini
  const outputItems = []; // responses
  const seen = () => {
    if (acc.ttftMs === null) acc.ttftMs = Math.round(performance.now() - started);
  };
  const mergeUsage = (value) => {
    if (value && typeof value === "object") acc.usageRaw = { ...record(acc.usageRaw), ...value };
  };
  const upstreamError = (data) => {
    if (data.error || data.type === "error") {
      throw new UpstreamError(`upstream error: ${string(data.error?.message) || string(data.message) || string(data.error) || "request failed"}`);
    }
  };

  const responsesOutput = (output) => {
    acc.text = "";
    acc.calls = [];
    for (const item of items(output)) {
      if (item.type === "message") acc.text += items(item.content).filter((part) => part.type === "output_text").map((part) => string(part.text)).join("");
      if (item.type === "function_call") acc.calls.push({ id: string(item.call_id) || string(item.id), name: string(item.name), args: string(item.arguments) });
      if (item.type === "reasoning") acc.reasoningChars += 1;
    }
    outputItems.length = 0;
    outputItems.push(...items(output));
  };
  const geminiParts = (data) => {
    const candidate = items(data.candidates)[0];
    for (const part of items(candidate?.content?.parts)) {
      if (part.thought) {
        acc.reasoningChars += string(part.text).length || 1;
        seen();
        parts.push(part);
        continue;
      }
      if (part.functionCall) {
        seen();
        acc.calls.push({ id: string(part.functionCall.id) || `call_${acc.calls.length + 1}`, name: string(part.functionCall.name), args: JSON.stringify(part.functionCall.args ?? {}) });
        parts.push(part);
        continue;
      }
      if (typeof part.text === "string") {
        if (part.text) {
          seen();
          acc.deltas += 1;
        }
        acc.text += part.text;
        const last = parts[parts.length - 1];
        // 连续的普通文本合成一段；带 thoughtSignature 的单独保留（回传时要原样带上）。
        if (last && typeof last.text === "string" && !last.thought && !last.thoughtSignature && !part.thoughtSignature) last.text += part.text;
        else parts.push({ ...part });
      }
    }
    if (candidate?.finishReason) {
      acc.finish = string(candidate.finishReason);
      acc.terminal = true;
    }
    if (typeof data.modelVersion === "string") acc.model = data.modelVersion;
    mergeUsage(data.usageMetadata);
  };

  function onEvent(data) {
    acc.events += 1;
    upstreamError(data);
    if (api === "chat_completions") {
      if (typeof data.model === "string") acc.model = data.model;
      if (data.usage) mergeUsage(data.usage);
      const choice = items(data.choices)[0];
      if (!choice) return;
      const delta = record(choice.delta);
      if (delta.reasoning_content || delta.reasoning) {
        acc.reasoningChars += string(delta.reasoning_content || delta.reasoning).length;
        seen();
      }
      if (typeof delta.content === "string" && delta.content) {
        acc.text += delta.content;
        acc.deltas += 1;
        seen();
      }
      for (const call of items(delta.tool_calls)) {
        seen();
        const index = Number.isInteger(call.index) ? call.index : chatCalls.size;
        const entry = chatCalls.get(index) || { id: "", name: "", args: "" };
        if (call.id) entry.id = call.id;
        if (call.function?.name) entry.name += call.function.name;
        if (typeof call.function?.arguments === "string") entry.args += call.function.arguments;
        chatCalls.set(index, entry);
      }
      if (choice.finish_reason) acc.finish = string(choice.finish_reason);
      return;
    }
    if (api === "responses") {
      const type = string(data.type);
      if (type === "response.output_text.delta") {
        acc.text += string(data.delta);
        acc.deltas += 1;
        seen();
      } else if (type.startsWith("response.reasoning")) {
        acc.reasoningChars += 1;
        seen();
      } else if (type === "response.function_call_arguments.delta") {
        seen();
      } else if (type === "response.output_item.done") {
        outputItems.push(record(data.item));
      } else if (type === "response.created" || type === "response.in_progress") {
        if (typeof data.response?.model === "string") acc.model = data.response.model;
      } else if (type === "response.completed" || type === "response.incomplete") {
        const response = record(data.response);
        if (typeof response.model === "string") acc.model = response.model;
        const text = acc.text;
        responsesOutput(response.output?.length ? response.output : outputItems);
        if (!acc.text) acc.text = text;
        mergeUsage(response.usage);
        acc.finish = type === "response.completed" ? string(response.status) || "completed" : `incomplete:${string(response.incomplete_details?.reason) || "unknown"}`;
        acc.terminal = true;
      } else if (type === "response.failed") {
        throw new UpstreamError(`response failed: ${string(data.response?.error?.message) || "unknown error"}`);
      }
      return;
    }
    if (api === "messages") {
      const type = string(data.type);
      if (type === "message_start") {
        const message = record(data.message);
        if (typeof message.model === "string") acc.model = message.model;
        mergeUsage(message.usage);
      } else if (type === "content_block_start") {
        const block = { ...record(data.content_block) };
        if (block.type === "tool_use") {
          block.input = undefined;
          block._json = "";
        }
        if (block.type === "text" && block.text) {
          acc.text += block.text;
          seen();
        }
        blocks.set(data.index, block);
      } else if (type === "content_block_delta") {
        const block = blocks.get(data.index) || {};
        const delta = record(data.delta);
        if (delta.type === "text_delta") {
          block.text = string(block.text) + string(delta.text);
          acc.text += string(delta.text);
          acc.deltas += 1;
          seen();
        } else if (delta.type === "input_json_delta") {
          block._json = string(block._json) + string(delta.partial_json);
          seen();
        } else if (delta.type === "thinking_delta") {
          block.thinking = string(block.thinking) + string(delta.thinking);
          acc.reasoningChars += string(delta.thinking).length;
          seen();
        } else if (delta.type === "signature_delta") {
          block.signature = string(block.signature) + string(delta.signature);
        }
        blocks.set(data.index, block);
      } else if (type === "message_delta") {
        if (data.delta?.stop_reason) acc.finish = string(data.delta.stop_reason);
        mergeUsage(data.usage);
      } else if (type === "message_stop") {
        acc.terminal = true;
      }
      return;
    }
    geminiParts(data);
  }

  function onWhole(data) {
    acc.events += 1;
    upstreamError(data);
    if (api === "chat_completions") {
      if (typeof data.model === "string") acc.model = data.model;
      const choice = items(data.choices)[0];
      const message = record(choice?.message);
      acc.text = string(message.content);
      acc.reasoningChars = string(message.reasoning_content || message.reasoning).length;
      items(message.tool_calls).forEach((call, index) => chatCalls.set(index, { id: string(call.id), name: string(call.function?.name), args: string(call.function?.arguments) }));
      acc.finish = string(choice?.finish_reason);
      mergeUsage(data.usage);
      acc.terminal = true;
    } else if (api === "responses") {
      if (typeof data.model === "string") acc.model = data.model;
      responsesOutput(data.output);
      mergeUsage(data.usage);
      acc.finish = data.status === "incomplete" ? `incomplete:${string(data.incomplete_details?.reason) || "unknown"}` : string(data.status);
      acc.terminal = true;
    } else if (api === "messages") {
      if (typeof data.model === "string") acc.model = data.model;
      items(data.content).forEach((block, index) => blocks.set(index, { ...block }));
      acc.text = items(data.content).filter((block) => block.type === "text").map((block) => string(block.text)).join("");
      acc.reasoningChars = items(data.content).filter((block) => block.type === "thinking").map((block) => string(block.thinking)).join("").length;
      acc.finish = string(data.stop_reason);
      mergeUsage(data.usage);
      acc.terminal = true;
    } else {
      geminiParts(data);
    }
    if (acc.text && acc.ttftMs === null) seen();
  }

  function finish() {
    if (api === "chat_completions") {
      acc.calls = [...chatCalls.entries()].sort((a, b) => a[0] - b[0]).map(([index, call]) => ({ ...call, id: call.id || `call_${index + 1}` }));
      const message = { role: "assistant", content: acc.text || null };
      if (acc.calls.length) message.tool_calls = acc.calls.map((call) => ({ id: call.id, type: "function", function: { name: call.name, arguments: call.args || "{}" } }));
      acc.raw = message;
    } else if (api === "responses") {
      if (!acc.terminal && outputItems.length) {
        const text = acc.text;
        responsesOutput(outputItems);
        if (!acc.text) acc.text = text;
      }
      // 回传时只带函数调用和消息；推理条目在 store:false 下没有可回传的内容。
      acc.raw = outputItems
        .filter((item) => item.type === "function_call" || item.type === "message")
        .map((item) => (item.type === "function_call"
          ? { type: "function_call", call_id: item.call_id, name: item.name, arguments: item.arguments }
          : { role: "assistant", content: items(item.content).filter((part) => part.type === "output_text").map((part) => ({ type: "output_text", text: string(part.text) })) }));
    } else if (api === "messages") {
      const list = [...blocks.entries()].sort((a, b) => a[0] - b[0]).map(([, block]) => block);
      for (const block of list) {
        if (block.type === "tool_use" && block.input === undefined) {
          try {
            block.input = block._json ? JSON.parse(block._json) : {};
          } catch {
            block.input = {};
            block._bad = true;
          }
        }
      }
      acc.calls = list.filter((block) => block.type === "tool_use").map((block) => ({ id: string(block.id), name: string(block.name), args: block._bad ? string(block._json) : JSON.stringify(block.input ?? {}) }));
      acc.raw = list.filter((block) => ["text", "tool_use", "thinking", "redacted_thinking"].includes(block.type)).map((block) => {
        const { _json, _bad, ...rest } = block;
        return rest;
      });
    } else {
      acc.raw = parts;
    }
    return acc;
  }

  return { acc, onEvent, onWhole, finish };
}

async function readSse(response, onFrame, signal) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      if (signal?.aborted) throw signal.reason ?? new Error("aborted");
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let at;
      while ((at = buffer.search(/\r?\n\r?\n/)) >= 0) {
        const frame = buffer.slice(0, at);
        buffer = buffer.slice(at).replace(/^\r?\n\r?\n/, "");
        onFrame(frame);
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) onFrame(buffer);
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // 已经释放。
    }
  }
}

/**
 * 发一次请求。ctx = { sdk, target, api, effort, serviceTier, profile, clientMode, proxy, timeoutMs, signal, stream }
 * opts = { conv, tools, maxTokens, effort?, stream? }
 * → { text, calls, finish, usage, model, ttftMs, totalMs, events, deltas, terminal, raw, reasoningChars, httpStatus }
 */
export async function callModel(ctx, opts) {
  try {
    return await callOnce(ctx, opts, "max_tokens");
  } catch (error) {
    // 有的 OpenAI 模型只认 max_completion_tokens：被拒时换一个字段重发一次。
    if (ctx.api === "chat_completions" && opts.maxTokens && error instanceof UpstreamError && /max_completion_tokens/i.test(`${error.message} ${error.body}`)) {
      return callOnce(ctx, opts, "max_completion_tokens");
    }
    throw error;
  }
}

async function callOnce(ctx, opts, chatField) {
  const api = ctx.api;
  const stream = opts.stream ?? ctx.stream ?? true;
  const hasKey = typeof ctx.target.apiKey === "string" && ctx.target.apiKey.trim() !== "";
  const built = ctx.sdk.buildRequest({
    baseUrl: ctx.target.baseUrl,
    apiKey: hasKey ? ctx.target.apiKey : PLACEHOLDER_KEY,
    model: ctx.target.model,
    api,
    effort: opts.effort ?? ctx.effort ?? "",
    serviceTier: ctx.serviceTier || "default",
    stream,
  }, "-");
  if (built?.error || !built?.url) throw new Error(built?.error || "the request could not be built");
  const body = JSON.parse(JSON.stringify(built.body));
  const conv = convert(api, opts.conv);
  if (api === "chat_completions" || api === "messages") body.messages = conv;
  else if (api === "responses") body.input = conv;
  else body.contents = conv;
  addTools(api, body, opts.tools);
  setMaxTokens(api, body, opts.maxTokens, chatField);
  // Claude：给了输出上限而且很小时，自适应思考可能把额度用光；小上限的请求关掉思考。
  if (api === "messages" && opts.maxTokens && opts.maxTokens < 2048 && body.thinking) delete body.thinking;

  let headers = { ...built.headers };
  if (!hasKey) for (const name of Object.keys(headers)) if (AUTH_HEADERS.includes(name.toLowerCase())) delete headers[name];
  headers = mergeHeaders(headers, record(ctx.target.extraHeaders));
  const request = applyClient({ url: built.url, headers, body }, ctx.profile, { api, mode: ctx.clientMode === "full" ? "full" : "lite" });

  const controller = new AbortController();
  const onAbort = () => controller.abort(ctx.signal?.reason);
  ctx.signal?.addEventListener?.("abort", onAbort, { once: true });
  // 超时和检测页一样按“首个字节”算：ctx.timeoutMs（配置里的超时，含建连）内没等到响应就算超时；
  // 开始回复以后不再受它限制，只受整个请求的上限（opts.timeoutMs，默认 10 分钟；最大输出等会自己放宽）。
  const firstMs = Math.max(5000, Number(ctx.timeoutMs) || 120000);
  const totalMs = Math.max(firstMs, Number(opts.timeoutMs) || 600000);
  let timer = setTimeout(() => controller.abort(new Error(`no response within ${Math.round(firstMs / 1000)} s`)), firstMs);
  const cap = setTimeout(() => controller.abort(new Error(`the reply did not finish within ${Math.round(totalMs / 1000)} s`)), totalMs);
  const started = performance.now();
  const { acc, onEvent, onWhole, finish } = createAccumulator(api, started);
  let httpStatus = null;
  try {
    const response = await fetchSample(request.url, {
      method: "POST",
      headers: request.headers,
      body: JSON.stringify(request.body),
      signal: controller.signal,
      redirect: "error",
      timeout: false,
    }, ctx.proxy);
    httpStatus = response.status;
    clearTimeout(timer); // 已经有响应了：首字节超时到此为止
    timer = null;
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      let message = text;
      try {
        const data = JSON.parse(text);
        message = string(data?.error?.message) || string(data?.message) || string(data?.error) || text;
      } catch {
        // 不是 JSON。
      }
      throw new UpstreamError(`HTTP ${response.status}: ${message.slice(0, 600) || response.statusText}`, { status: response.status, body: text.slice(0, 2000) });
    }
    const type = String(response.headers.get("content-type") || "");
    if (stream && /event-stream/i.test(type)) {
      await readSse(response, (frame) => {
        const payload = frame.split(/\r\n|\r|\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).replace(/^ /, "")).join("\n");
        if (!payload) return;
        if (payload.trim() === "[DONE]") {
          acc.terminal = true;
          return;
        }
        let data;
        try {
          data = record(JSON.parse(payload));
        } catch {
          throw new UpstreamError("the SSE stream contains invalid JSON");
        }
        onEvent(data);
      }, controller.signal);
    } else {
      const text = await response.text();
      let data;
      try {
        data = record(JSON.parse(text));
      } catch {
        throw new UpstreamError(`the response is not JSON: ${text.slice(0, 200)}`);
      }
      onWhole(data);
      acc.whole = true;
    }
  } catch (error) {
    if (controller.signal.aborted && !(error instanceof UpstreamError)) {
      const reason = controller.signal.reason;
      throw reason instanceof Error ? reason : new Error(String(reason || "aborted"));
    }
    throw error;
  } finally {
    clearTimeout(timer);
    clearTimeout(cap);
    ctx.signal?.removeEventListener?.("abort", onAbort);
  }
  finish();
  return {
    text: acc.text,
    calls: acc.calls,
    finish: acc.finish,
    usage: normalizeUsage(api, acc.usageRaw),
    usageRaw: acc.usageRaw,
    model: acc.model,
    ttftMs: acc.ttftMs,
    totalMs: Math.round(performance.now() - started),
    events: acc.events,
    deltas: acc.deltas,
    terminal: acc.terminal,
    streamed: !acc.whole,
    raw: acc.raw,
    reasoningChars: acc.reasoningChars,
    httpStatus,
    client: request.client,
  };
}
