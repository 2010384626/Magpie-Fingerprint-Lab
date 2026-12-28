// 发一条取样请求并解析回复。
// 取样逻辑移植自 lm-detector 的 shared/detect-request.ts 与 shared/sample-distribution.ts
// （MIT，Copyright (c) 2026 xqy2006，https://github.com/Ikaleio/lm-detector），TypeScript 改写为纯 JS。
// 自己发请求而不用 SDK 的 requestSample，是因为它不支持自定义请求头，也不返回首字时间和吞吐。
// 与上游的差别集中在四处，其余规则（截断、有效下限、结束原因、SSE 分帧、各协议事件）保持一致：
//   1. 请求先由 sdk.buildRequest 生成（Gemini 协议需要 SDK ≥ 0.2.1），再叠加供应商的附加请求头和客户端预设；
//   2. 读取和 fetch 都与中止信号竞速，不依赖运行时在中止时让 body 读取报错；
//   3. 要了流式却没回 text/event-stream 也没回 JSON 的响应，按内容判断是 SSE 还是 JSON；
//   4. 状态名换成本项目的 done / capped / rejected / stopped，错误信息里的密钥一律打码。

import { stripVTControlCharacters } from "node:util";
import { applyClient, mergeHeaders, resolveClient } from "./clients.mjs";
import { readBefore, throughputMeter, USAGE_GRACE_MS } from "./meter.mjs";
import { fetchSample } from "./sample-transport.mjs";

export const DEFAULT_TIMEOUT_MS = 120000;
export const PROGRESS_INTERVAL_MS = 120;
/** 最小的有效整数都达到这个值的回复，分布异常（上游 ANOMALOUS_MINIMUM）。 */
export const ANOMALOUS_MINIMUM = 200;
const ERROR_LIMIT = 300;
const FINISHED = ["stop", "end_turn", "completed"];
const REFUSED = ["refusal", "content_filter"];
// Gemini 把这些结束原因算作内容被拦（移植自上游 shared/completion.ts 的 geminiContent）。
const GEMINI_BLOCK_REASONS = ["SAFETY", "RECITATION", "BLOCKLIST", "PROHIBITED_CONTENT", "SPII", "MODEL_ARMOR", "IMAGE_SAFETY", "IMAGE_PROHIBITED_CONTENT", "IMAGE_RECITATION"];
// 没有密钥的目标（如本机网关）也要过 SDK 的必填校验；占位值生成请求后立刻把鉴权头删掉，不会发出去。
const PLACEHOLDER_KEY = "fplab-no-key";
// 响应头没说清类型时，最多留这么多原文用来事后判断是不是 JSON。
const SNIFF_LIMIT = 4 * 1024 * 1024;

/** 有效下限：少于这个数量的回复不参与评分。 */
export const minimumNumbers = (expected) => Math.max(80, Math.ceil(expected * 0.55));
/** 该样本能不能参与评分。 */
export const acceptedSample = (sample) => sample?.state === "done" || sample?.state === "capped";
/** 把一轮样本转成 bank.analyze 的入参；未通过的样本文本置空，和上游 scoreRound 一致。 */
export const sampleOutputs = (samples, challenges = []) =>
  samples.map((sample, index) => ({
    text: acceptedSample(sample) ? sample.text : "",
    expected_count: sample?.expectedCount ?? challenges[index]?.expected_count,
  }));

const record = (value) => (value !== null && typeof value === "object" && !Array.isArray(value) ? value : {});
const items = (value) => (Array.isArray(value) ? value.map(record) : []);
const string = (value) => (typeof value === "string" ? value : "");
const responseText = (data) =>
  items(data.output)
    .filter((item) => item.type === "message")
    .flatMap((item) => items(item.content))
    .filter((part) => part.type === "output_text")
    .map((part) => string(part.text))
    .join("");

/** Gemini 的整段 JSON 和每一帧 SSE 是同一种对象：取第 0 个候选的可见文本、有没有思考片段、归一化的结束原因。 */
export function geminiContent(response) {
  const candidates = items(response.candidates);
  const candidate = candidates.find((item) => item.index === 0) ?? candidates.find((item) => item.index === undefined);
  const parts = items(record(candidate?.content).parts);
  const blocked = string(record(response.promptFeedback).blockReason);
  let finish = string(candidate?.finishReason);
  if ((blocked && blocked !== "BLOCK_REASON_UNSPECIFIED") || GEMINI_BLOCK_REASONS.includes(finish)) finish = "content_filter";
  else if (finish === "STOP") finish = "stop";
  else if (finish === "MAX_TOKENS") finish = "length";
  else if (finish === "FINISH_REASON_UNSPECIFIED") finish = "";
  return {
    text: parts.filter((part) => part.thought !== true).map((part) => string(part.text)).join(""),
    thinking: parts.some((part) => part.thought === true),
    finish,
  };
}

// magpie 网关的回复头：路由编号（之后用 GET /v1/magpie/route?id= 查是哪个供应商、哪个账号应答的）、
// 应答的供应商和 供应商/模型。都没有就返回 null（直连，或 magpie 不告诉这个调用方）。
export function magpieRouteHeaders(headers) {
  const read = (name) => {
    try {
      const value = headers?.get?.(name);
      return typeof value === "string" ? value.trim().slice(0, 300) : "";
    } catch {
      return "";
    }
  };
  const route = Number(read("x-magpie-route"));
  const out = {};
  if (Number.isSafeInteger(route) && route > 0) out.route = route;
  const provider = read("x-magpie-provider");
  const model = read("x-magpie-model");
  if (provider) out.provider = provider;
  if (model) out.model = model;
  return Object.keys(out).length ? out : null;
}

export const cleanText = (value) => stripVTControlCharacters(String(value)).replace(/[\x00-\x1f\x7f-\x9f]/g, " ");

/**
 * 把文本里的密钥打码：已知的密钥原文，以及长得像密钥的片段
 * （Bearer/Basic 凭据、sk- 这类带前缀的串、Google 的 AIza 串、32 位以上的字母数字混合串）。
 */
export function maskSecrets(text, secrets = []) {
  let output = String(text);
  for (const secret of secrets) {
    if (typeof secret === "string" && secret.length >= 6) output = output.split(secret).join("[masked]");
  }
  return output
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, "$1 [masked]")
    // 尾部必须含数字，免得把 token_limit_exceeded 这种错误码也抹掉。
    .replace(/\b((?:sk|pk|rk|ak|gsk|xai|key|api|token)[-_])(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{8,}/gi, "$1[masked]")
    .replace(/\bAIza[0-9A-Za-z_-]{16,}/g, "[masked]")
    .replace(/\b(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{32,}/g, "[masked]");
}

function errorText(error, secrets) {
  let message = error instanceof Error ? error.message : String(error);
  // Node 的 fetch 只说 "fetch failed"，真正的原因（连接被拒、证书、意外的重定向）在 cause 里。
  const cause = error instanceof Error ? error.cause : undefined;
  const nested = error?.errors ?? cause?.errors;
  const failures = [error, cause, ...(Array.isArray(nested) ? nested : [])];
  if (failures.some((item) => item?.code === "UND_ERR_CONNECT_TIMEOUT" || (item?.code === "ETIMEDOUT" && item.syscall === "connect")) || /^Connect Timeout Error\b/i.test(cause?.message || message)) {
    return "建立连接超时，尚未收到模型回复。请检查供应商地址、DNS 和代理是否可用。";
  }
  const detail = cause instanceof Error ? cause.message || cause.code : typeof cause === "string" ? cause : "";
  if (detail && !message.includes(detail)) message = `${message}: ${detail}`;
  const text = maskSecrets(cleanText(message), secrets).replace(/\s+/g, " ").trim();
  return text.length > ERROR_LIMIT ? `${text.slice(0, ERROR_LIMIT - 1)}…` : text;
}

function usageSummary(raw) {
  if (!raw) return null;
  const pick = (value) => (typeof value === "number" && Number.isFinite(value) ? value : undefined);
  const summary = {};
  // Gemini：promptTokenCount / candidatesTokenCount（只含可见文本）/ thoughtsTokenCount。
  const input = pick(raw.prompt_tokens ?? raw.input_tokens ?? raw.promptTokenCount);
  const gemini = pick(raw.candidatesTokenCount);
  const thoughts = pick(raw.thoughtsTokenCount);
  const output = gemini !== undefined ? gemini + (thoughts ?? 0) : pick(raw.completion_tokens ?? raw.output_tokens);
  const reasoning = gemini !== undefined ? thoughts : pick((raw.completion_tokens_details ?? raw.output_tokens_details)?.reasoning_tokens);
  if (input !== undefined) summary.input = input;
  if (output !== undefined) summary.output = output;
  if (reasoning !== undefined) summary.reasoning = reasoning;
  return Object.keys(summary).length ? summary : null;
}

function anySignal(signals) {
  const list = signals.filter(Boolean);
  if (typeof AbortSignal.any === "function") return AbortSignal.any(list);
  const controller = new AbortController();
  for (const signal of list) {
    if (signal.aborted) {
      controller.abort(signal.reason);
      break;
    }
    signal.addEventListener("abort", () => controller.abort(signal.reason), { once: true });
  }
  return controller.signal;
}

const abortError = (signal) => signal.reason ?? new Error("Aborted.");

/** 让一个 promise 在信号中止时立刻失败。注入的 fetch 或某些运行时的流读取不一定会自己响应中止。 */
function abortable(promise, signal) {
  if (signal.aborted) {
    Promise.resolve(promise).catch(() => {});
    return Promise.reject(abortError(signal));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortError(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve(promise).then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/**
 * sampleOnce({ sdk, target, challenge, config, client, signal, onProgress, deps? }) -> SampleResult
 *   target = { baseUrl, apiKey, model, extraHeaders? }
 *   config = { api, effort, serviceTier, stream, lenient, timeoutMs, clientMode, sessionId? }
 *   client = ClientProfile 对象，或预设 id / 'match'（此时从 deps.clients 或内置预设里找）
 *   onProgress({ state, text, count, ttftMs? })：state 依次为 waiting → streaming → 最终状态，文本更新节流到 ≥120ms
 *   deps   = { fetch?, clients? }（测试注入用）
 * 请求、HTTP、解析上的失败都不抛异常，而是返回 state: 'rejected' 和一句可读的 error。
 */
export async function sampleOnce({ sdk, target, challenge, config, client, signal, onProgress, deps } = {}) {
  const options = config ?? {};
  const api = options.api ?? "responses";
  const stream = options.stream !== false;
  const lenient = options.lenient !== false;
  const timeoutValue = Number(options.timeoutMs);
  const timeoutMs = options.timeoutMs === undefined || options.timeoutMs === null || !Number.isFinite(timeoutValue) ? DEFAULT_TIMEOUT_MS : Math.max(0, timeoutValue);
  const expected = Number.isSafeInteger(challenge?.expected_count) ? challenge.expected_count : 0;
  const fetchImpl = deps?.fetch ?? fetchSample;
  const secrets = [target?.apiKey, ...Object.values(record(target?.extraHeaders)).map(String)].filter((value) => typeof value === "string" && value.length >= 6);

  const controller = new AbortController();
  const combined = anySignal([signal, controller.signal]);
  const startedAt = Date.now();
  const sample = { state: "waiting", text: "", rawText: "", count: 0 };
  const requestInfo = { url: null, api, client: null, headerNames: [] };
  let firstByteMs = null;
  let responseModel = null;
  let responseId = null;
  let httpStatus = null;
  // 经 magpie 网关时回复头里的路由信息（X-Magpie-Route / -Provider / -Model），用来核对是谁应答的。
  let magpie = null;
  let error = null;
  let finish = "";
  let terminal = false;
  let truncated = false;
  let raw = "";
  let usage;
  let meter;
  let reader;
  let timer;
  let timedOut = false;
  let lastReport = -Infinity;
  let visibleAt = null;

  const report = (force = false) => {
    if (typeof onProgress !== "function") return;
    const at = performance.now();
    if (!force && at - lastReport < PROGRESS_INTERVAL_MS) return;
    lastReport = at;
    try {
      onProgress({ state: sample.state, text: sample.text, count: sample.count, ...(visibleAt === null ? {} : { ttftMs: visibleAt }) });
    } catch {
      // 进度回调出错不该让取样失败。
    }
  };
  const metadata = (data) => {
    const model = api === "gemini" ? data.modelVersion : data.model;
    const id = api === "gemini" ? data.responseId : data.id;
    if (typeof model === "string") responseModel = model;
    if (typeof id === "string") responseId = id;
    // Messages 流把 usage 拆在 message_start 和 message_delta 两处；Gemini 的用量在 usageMetadata。
    const counts = api === "gemini" ? data.usageMetadata : data.usage;
    if (counts) usage = { ...usage, ...record(counts) };
  };
  const acceptText = (text, final = false) => {
    sample.rawText = text;
    // 末尾的数字可能属于还没传完的 token（比如 3 之后变成 355）。
    const numbers = sdk.parseNumbers(final ? text : text.replace(/\d+$/, ""));
    sample.count = numbers.length;
    sample.text = text;
    if (lenient && expected > 0 && numbers.length >= expected) {
      sample.text = numbers.slice(0, expected).join(", ");
      sample.count = expected;
      truncated = !final || numbers.length > expected;
    }
    report();
  };
  // 截断之后到来的文本只喂给测速，用来等 usage。
  const appendText = (part) => {
    raw += part;
    if (part && visibleAt === null) visibleAt = Math.round(performance.now() - requestStartedAt);
    meter?.update(raw);
    if (!truncated) acceptText(raw);
  };
  const upstreamError = (data) => {
    if (data.error || data.type === "error") {
      throw new Error(`Upstream error: ${string(data.error?.message) || string(data.message) || string(data.error) || "Request failed."}`);
    }
  };
  /** 处理一帧 SSE；返回这一帧有没有 data 行。 */
  const event = (frame) => {
    const payload = frame
      .split(/\r\n|\r|\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).replace(/^ /, ""))
      .join("\n");
    if (!payload) return false;
    if (payload.trim() === "[DONE]") {
      terminal = true;
      return true;
    }
    let data;
    try {
      data = record(JSON.parse(payload));
    } catch {
      throw new Error("The SSE response contains invalid JSON.");
    }
    upstreamError(data);
    metadata(data);
    if (api === "chat_completions") {
      const choice = items(data.choices).find((item) => item.index === 0) ?? items(data.choices)[0];
      if (choice?.delta?.refusal) throw new Error("The model refused the request.");
      if (choice?.delta?.reasoning_content || choice?.delta?.reasoning) meter?.reasoning();
      if (choice?.finish_reason) finish = string(choice.finish_reason);
      if (typeof choice?.delta?.content === "string") appendText(choice.delta.content);
    } else if (api === "messages") {
      if (data.type === "message_start") metadata(record(data.message));
      if (["thinking", "redacted_thinking"].includes(data.content_block?.type) || data.delta?.type === "thinking_delta") meter?.reasoning();
      if (data.type === "content_block_start" && data.content_block?.type === "text") appendText(string(data.content_block.text));
      if (data.type === "content_block_delta" && data.delta?.type === "text_delta") appendText(string(data.delta.text));
      if (data.type === "message_delta") finish = string(data.delta?.stop_reason) || finish;
      if (data.type === "message_stop") terminal = true;
    } else if (api === "gemini") {
      const content = geminiContent(data);
      if (content.thinking) meter?.reasoning();
      if (content.finish) {
        finish = content.finish;
        terminal = true;
      }
      if (content.text && finish !== "content_filter") appendText(content.text);
    } else {
      if (data.type === "response.created" || data.type === "response.in_progress") metadata(record(data.response));
      if (string(data.type).startsWith("response.reasoning")) meter?.reasoning();
      if (data.type === "response.output_text.delta") appendText(string(data.delta));
      if (data.type === "response.output_text.done" && !sample.rawText) acceptText(string(data.text), true);
      if (data.type === "response.output_item.done" && !sample.rawText) acceptText(responseText({ output: [data.item] }), true);
      if (data.type === "response.refusal.delta") throw new Error("The model refused the request.");
      if (data.type === "response.completed") {
        const response = record(data.response);
        metadata(response);
        terminal = true;
        finish = string(response.status) || "completed";
        const full = responseText(response);
        if (full && !truncated) acceptText(full, true);
      }
      if (data.type === "response.failed" || data.type === "response.incomplete") {
        throw new Error(
          `Responses request did not complete: ${string(data.response?.error?.message) || string(data.response?.incomplete_details?.reason) || data.type}.`,
        );
      }
    }
    if (REFUSED.includes(finish)) throw new Error("The model refused the request.");
    return true;
  };
  /** 处理非流式的整段 JSON 回复。 */
  const wholeJson = (data) => {
    upstreamError(data);
    metadata(data);
    let text;
    if (api === "responses") {
      text = responseText(data);
      finish = string(data.status);
      terminal = finish === "completed";
    } else if (api === "messages") {
      text = items(data.content).filter((part) => part.type === "text").map((part) => string(part.text)).join("");
      finish = string(data.stop_reason);
      terminal = true;
    } else if (api === "gemini") {
      const content = geminiContent(data);
      text = content.text;
      finish = content.finish;
      terminal = Boolean(finish);
    } else {
      const choice = items(data.choices)[0];
      if (choice?.message?.refusal) throw new Error("The model refused the request.");
      text = string(choice?.message?.content);
      finish = string(choice?.finish_reason);
      terminal = true;
    }
    if (REFUSED.includes(finish)) throw new Error("The model refused the request.");
    if (!terminal || !FINISHED.includes(finish)) throw new Error(`The response did not complete (${finish || "missing finish status"}).`);
    acceptText(text, true);
  };

  let requestStartedAt = performance.now();
  report(true);
  try {
    if (combined.aborted) throw abortError(combined);
    if (typeof sdk?.buildRequest !== "function" || typeof sdk?.parseNumbers !== "function") throw new Error("The detector SDK is not loaded.");
    if (!expected || typeof challenge?.prompt !== "string") throw new Error("The challenge is missing its prompt or expected_count.");
    if (typeof fetchImpl !== "function") throw new Error("fetch is not available in this runtime.");

    const profile = client && typeof client === "object" ? client : resolveClient(client ?? options.client, api, deps?.clients);
    requestInfo.client = profile?.id ?? "standard";
    const hasKey = typeof target?.apiKey === "string" && target.apiKey.trim() !== "";
    const built = sdk.buildRequest(
      {
        baseUrl: target?.baseUrl,
        apiKey: hasKey ? target.apiKey : PLACEHOLDER_KEY,
        model: target?.model,
        api,
        effort: options.effort || "",
        serviceTier: options.serviceTier || "default",
        stream,
      },
      challenge.prompt,
    );
    if (built?.error || !built?.url) throw new Error(built?.error || "The request could not be built.");
    let headers = { ...built.headers };
    if (!hasKey) {
      for (const name of Object.keys(headers)) {
        if (["authorization", "x-api-key", "x-goog-api-key"].includes(name.toLowerCase())) delete headers[name];
      }
    }
    // 供应商自己配置的附加请求头优先于 SDK 的默认值（包括自定义鉴权）；客户端预设再叠在上面。
    headers = mergeHeaders(headers, record(target?.extraHeaders));
    const request = applyClient({ url: built.url, headers, body: built.body }, profile, {
      api,
      mode: options.clientMode === "full" ? "full" : "lite",
      sessionId: options.sessionId,
    });
    requestInfo.url = request.url;
    requestInfo.client = request.client ?? requestInfo.client;
    requestInfo.headerNames = Object.keys(request.headers);
    if (request.clientMode) requestInfo.clientMode = request.clientMode;
    if (request.clientNote) requestInfo.clientNote = request.clientNote;

    const init = {
      method: "POST",
      headers: request.headers,
      body: JSON.stringify(request.body),
      signal: combined,
      redirect: "error",
      timeout: false, // 关掉 Bun 的 socket 空闲超时；只有首字节计时器生效。
    };
    if (timeoutMs > 0) {
      // setTimeout 的延时超过 2^31-1 毫秒会立刻触发。
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, Math.min(timeoutMs, 2147483647));
    }
    requestStartedAt = performance.now();
    const response = await abortable(fetchImpl(request.url, init), combined);
    httpStatus = typeof response.status === "number" ? response.status : null;
    magpie = magpieRouteHeaders(response.headers);
    if (!response.ok) {
      const body = await abortable(response.text(), combined).catch((cause) => {
        if (combined.aborted) throw cause;
        return "";
      });
      let detail = body;
      try {
        const data = record(JSON.parse(body));
        detail = string(data.error?.message) || string(data.message) || string(data.error) || string(data.detail) || body;
      } catch {
        // 纯文本的 HTTP 错误。
      }
      throw new Error(`HTTP ${response.status}: ${detail || response.statusText || "Request failed."}`);
    }
    const contentType = (response.headers?.get?.("content-type") ?? "").toLowerCase();
    const declaredSse = contentType.includes("text/event-stream");
    // 有些中转站回流式响应却不带 text/event-stream；要了流式、又没说是 JSON 的，按流来读。
    const sniffing = !declaredSse && stream && !contentType.includes("json") && Boolean(response.body);
    if (declaredSse || sniffing) {
      if (!response.body) throw new Error("The server returned an empty SSE body.");
      reader = response.body.getReader();
      meter = throughputMeter(requestStartedAt);
      const decoder = new TextDecoder();
      let buffer = "";
      let deadline = Infinity;
      let draining = true;
      let sawData = false;
      let plain = "";
      const reading = () => !terminal && (!truncated || draining);
      // 截断之后只为等 usage 再读一小会儿；之后的错误不影响已经接受的文本。
      const handle = (frame) => {
        if (!truncated) {
          if (event(frame)) sawData = true;
          return;
        }
        try {
          event(frame);
        } catch {
          draining = false;
        }
      };
      while (reading()) {
        if (truncated && deadline === Infinity) deadline = performance.now() + USAGE_GRACE_MS;
        const chunk = await abortable(readBefore(reader, deadline), combined);
        if (!chunk) break;
        const { done, value } = chunk;
        if (value?.length && firstByteMs === null) {
          clearTimeout(timer);
          firstByteMs = Date.now() - startedAt;
          sample.state = "streaming";
          report(true);
        }
        const decoded = done ? decoder.decode() : decoder.decode(value, { stream: true });
        buffer += decoded;
        if (sniffing && !sawData && plain.length < SNIFF_LIMIT) plain += decoded;
        // 被分片切开的 CRLF 分隔符留在缓冲里，等下一片到了再判断。
        let boundary;
        while (reading() && (boundary = /\r\n\r\n|\n\n|\r\r/.exec(buffer))) {
          handle(buffer.slice(0, boundary.index));
          buffer = buffer.slice(boundary.index + boundary[0].length);
        }
        if (done) {
          if (reading() && buffer.trim()) handle(buffer);
          break;
        }
      }
      if (sniffing && !sawData && !truncated) {
        // 一帧 data 都没有：其实是整段 JSON（或者根本不是 API 响应）。
        let data;
        try {
          data = record(JSON.parse(plain));
        } catch {
          throw new Error("The server did not return valid JSON or SSE.");
        }
        meter = undefined;
        wholeJson(data);
      }
    } else {
      let data;
      try {
        data = record(await abortable(response.json(), combined));
      } catch (cause) {
        if (combined.aborted) throw cause;
        throw new Error("The server did not return valid JSON or SSE.");
      }
      clearTimeout(timer);
      firstByteMs = Date.now() - startedAt;
      wholeJson(data);
    }
    if (combined.aborted) throw abortError(combined);
    if (!truncated && (!terminal || !FINISHED.includes(finish))) {
      throw new Error(`The response did not complete (${finish || "missing finish status"}).`);
    }
    if (!truncated) acceptText(sample.rawText, true);
    if (sample.count < minimumNumbers(expected)) {
      throw new Error(`Too few valid numbers: ${sample.count}; need at least ${minimumNumbers(expected)}.`);
    }
    sample.state = truncated ? "capped" : "done";
  } catch (cause) {
    if (signal?.aborted) {
      sample.state = "stopped";
      error = null;
    } else {
      sample.state = "rejected";
      error = timedOut
        ? `Timed out after ${timeoutMs / 1000}s waiting for ${stream ? "the first SSE byte" : "the JSON response"}.`
        : errorText(cause, secrets) || "Request failed.";
    }
  } finally {
    clearTimeout(timer);
    controller.abort();
    if (reader) {
      await reader.cancel().catch(() => {});
      try {
        reader.releaseLock();
      } catch {
        // 读取器已经释放。
      }
    }
  }

  const finishedAt = Date.now();
  let throughput;
  try {
    throughput = meter?.result(usage);
  } catch {
    throughput = undefined;
  }
  let numbers = [];
  try {
    numbers = sdk.parseNumbers(sample.text);
  } catch {
    numbers = [];
  }
  const tps = throughput?.tokensPerSecond;
  const result = {
    state: sample.state,
    text: sample.text,
    rawText: sample.rawText,
    count: sample.count,
    expectedCount: expected,
    numbers,
    startedAt,
    finishedAt,
    elapsedMs: finishedAt - startedAt,
    ttftMs: throughput ? Math.max(0, Math.round(throughput.ttftMs)) : null,
    tps: typeof tps === "number" && Number.isFinite(tps) ? Math.round(tps * 100) / 100 : null,
    tpsEstimated: Boolean(throughput?.estimated),
    usage: usageSummary(usage),
    responseModel,
    responseId,
    ...(magpie ? { magpie } : {}),
    finishReason: finish || null,
    httpStatus,
    error,
    request: requestInfo,
    // 以下是约定之外的附加字段。
    anomalous: numbers.length > 0 && Math.min(...numbers) >= ANOMALOUS_MINIMUM,
    firstByteMs,
    minimumCount: minimumNumbers(expected),
  };
  report(true);
  return result;
}

// ---- 自动重试 ----
// 只重试“换个时间再问一次可能就好了”的失败：网络断开、上游过载或网关错误、流里的上游错误帧、流半路断掉。
// 鉴权、模型不存在、额度用完、拒答、超时、数字太少这些，再问一次结果也一样，不重试。
export const MAX_RETRIES = 3;
export const DEFAULT_RETRIES = 2;
export const RETRY_DELAYS_MS = [2000, 5000, 10000];
const RETRY_STATUS = new Set([408, 425, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524, 529]);
const NEVER_RETRY = /quota|insufficient|billing|balance|credit|余额|额度|欠费|unauthori[sz]ed|forbidden|invalid[_ ]api[_ ]key|permission|not[_ ]found|does not exist|no such model|refused the request|Too few valid numbers|Timed out after/i;
const TRANSIENT_WORDS =
  /HTTP\/2|stream (?:failed|error|reset|closed|was reset)|ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|EPIPE|EAI_AGAIN|ENOTFOUND|UND_ERR|socket|network|fetch failed|terminated|other side closed|premature|connection (?:reset|closed|error|lost)|overloaded|server_error|internal (?:server )?error|bad gateway|service unavailable|temporar|try again|busy|rate.?limit|too many requests|过载|繁忙|稍后|限流/i;

/** 这次取样的失败值不值得自动重试。 */
export function retryableSample(result) {
  if (!result || result.state !== "rejected") return false;
  const error = String(result.error ?? "");
  if (!error || NEVER_RETRY.test(error)) return false;
  const status = typeof result.httpStatus === "number" ? result.httpStatus : null;
  if (status !== null && status >= 400) return RETRY_STATUS.has(status);
  // 流到一半断了：没收到结束标记。length 之类明确的结束原因不算。
  if (/did not complete \(missing finish status\)/.test(error)) return true;
  return TRANSIENT_WORDS.test(error);
}

function pause(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener?.("abort", done);
      resolve();
    }
    signal?.addEventListener?.("abort", done, { once: true });
  });
}

/**
 * sampleWithRetry({ ...sampleOnce 的参数, retries?, onRetry?, deps? }) -> SampleResult
 * 失败可重试时丢掉这次的结果重新取样，最多 retries 次（0–3，设置里默认关），间隔 2s / 5s / 10s。
 * 结果多两个字段：retries（重试了几次）和 retryErrors（每次重试前那次失败的错误）。
 * onRetry({ attempt, error, delayMs }) 在等待前调用，界面可以借此把样本清空并标上“重试中”。
 */
export async function sampleWithRetry({ retries, onRetry, ...args } = {}) {
  const value = Number(retries);
  const limit = retries === undefined || retries === null || !Number.isFinite(value) ? DEFAULT_RETRIES : Math.max(0, Math.min(MAX_RETRIES, Math.floor(value)));
  const once = args.deps?.sampleOnce ?? sampleOnce;
  const delays = args.deps?.retryDelaysMs ?? RETRY_DELAYS_MS;
  const errors = [];
  let result = await once(args);
  while (errors.length < limit && retryableSample(result) && !args.signal?.aborted) {
    const delayMs = delays[Math.min(errors.length, delays.length - 1)] ?? 0;
    errors.push(result.error);
    try {
      onRetry?.({ attempt: errors.length, error: result.error, delayMs });
    } catch {
      // 回调出错不影响重试。
    }
    await pause(delayMs, args.signal);
    if (args.signal?.aborted) break;
    result = await once(args);
  }
  // 在等待重试时被停下：算停止，不算失败。
  if (args.signal?.aborted && result?.state === "rejected" && errors.length) result = { ...result, state: "stopped", error: null };
  return errors.length ? { ...result, retries: errors.length, retryErrors: errors } : result;
}
