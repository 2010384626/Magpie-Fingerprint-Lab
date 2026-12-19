// 能力实测的各个测试项。每项拿到 ctx（请求上下文）和选项，返回结构化结果；文字说明由界面按语言拼。
// status：pass 通过 · warn 有疑点 · fail 未通过 · error 没测成 · manual 待人工判定。

import { randomInt } from "node:crypto";
import { callModel, LENGTH_FINISH, UpstreamError } from "./protocol.mjs";
import { digitsPng, fillerText, withNeedle } from "./assets.mjs";

export const TEST_IDS = ["tool", "stream", "vision", "maxout", "qa", "draw", "context", "needle"];
// 用量等级：low 一两次小请求 · mid 几千到几万 token · high 可能上百万 token（只能手动运行）。
export const TEST_COST = { tool: "low", stream: "low", vision: "low", maxout: "mid", qa: "mid", draw: "mid", context: "high", needle: "high" };
export const SCHEDULABLE = ["tool", "stream", "vision", "maxout", "qa", "draw"];

export const BUILTIN_PROMPTS = [
  { id: "pelican", name: "鹈鹕骑自行车", text: "Generate an SVG of a pelican riding a bicycle", builtin: true },
];

export const BUILTIN_QUESTIONS = [
  {
    id: "candy",
    title: "糖果题",
    builtin: true,
    match: "number",
    answer: "21",
    prompt: [
      "在一个黑色的袋子里放有三种口味的糖果，每种糖果有两种不同的形状（圆形和五角星形，不同的形状靠手感可以分辨）。现已知不同口味的糖和不同形状的数量统计如下表。参赛者需要在活动前决定摸出的糖果数目，那么，最少取出多少个糖果才能保证手中同时拥有不同形状的苹果味和桃子味的糖？（同时手中有圆形苹果味匹配五角星桃子味糖果，或者有圆形桃子味匹配五角星苹果味糖果都满足要求）",
      "",
      "|  | 苹果味 | 桃子味 | 西瓜味 |",
      "| --- | --- | --- | --- |",
      "| 圆形 | 7 | 9 | 8 |",
      "| 五角星形 | 7 | 6 | 4 |",
      "",
      "注意不要联网搜索或调用任何工具。",
    ].join("\n"),
  },
  {
    id: "cards",
    title: "9 张牌题",
    builtin: true,
    match: "number",
    answer: "1340",
    // 题面照社区原帖（linux.do 2026-12-14）原样保留，方便和别处的结果对比。
    prompt: [
      "有9张卡，分别写着数字1~9，用一次，排成行",
      "必每张恰好使要求同时满足以下条件:",
      "1.任意两个相邻数字之和都不能被3整除。",
      "2.恰好有两个「峰值」，即某个数字比左右两个相邻数字都大(首尾不算峰值3.第一个数字小于最后一个数字。",
      "4.第五个数字必须是偶数。",
      "请问共有多少种不同的排列?",
      "请认真进行组合推理，不能使用编程枚举，不能使用工具，不能联网，纯推理!最后只输出一个整数，不需要展开推导过程。",
    ].join("\n"),
  },
];


const messageOf = (error) => (error instanceof Error ? error.message : String(error ?? ""));
const clip = (text, max = 4000) => (typeof text === "string" && text.length > max ? `${text.slice(0, max)}…` : text || "");
const user = (text, image) => ({ role: "user", text, ...(image ? { image } : {}) });
const errorResult = (error) => ({ status: "error", error: messageOf(error).slice(0, 800), httpStatus: error?.status ?? null });

/* ───────── 工具调用 ───────── */
const WEATHER_TOOL = {
  name: "get_weather",
  description: "Get the current weather for a city.",
  parameters: {
    type: "object",
    properties: {
      city: { type: "string", description: "City name, in English" },
      unit: { type: "string", enum: ["celsius", "fahrenheit"] },
    },
    required: ["city", "unit"],
  },
};

const parseArgs = (text) => {
  try {
    const value = JSON.parse(text || "{}");
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
};

async function toolTest(ctx) {
  const out = { status: "fail", checks: { called: false, argsOk: false, roundtrip: false, parallel: null } };
  const prompt = "What's the weather in Paris right now? Use the get_weather tool (unit: celsius), then answer in one short sentence that includes the exact temperature the tool returns.";
  let first;
  try {
    first = await callModel(ctx, { conv: [user(prompt)], tools: [WEATHER_TOOL] });
  } catch (error) {
    return { ...out, ...errorResult(error) };
  }
  out.ms = first.totalMs;
  const call = first.calls.find((item) => item.name === WEATHER_TOOL.name) || first.calls[0];
  out.checks.called = Boolean(call && call.name === WEATHER_TOOL.name);
  if (!call) {
    out.answer = clip(first.text, 600);
    out.note = /get_weather|"city"|<tool|function/i.test(first.text) ? "fake-call" : "no-call";
    return out;
  }
  out.args = clip(call.args, 400);
  const args = parseArgs(call.args);
  out.checks.argsOk = Boolean(args && /paris/i.test(String(args.city || "")) && args.unit === "celsius");

  // 把工具结果交回去，看模型能不能用上它。温度是随机的，模型猜不到。
  const temp = `${randomInt(11, 30)}.${randomInt(1, 10)}`;
  out.expectTemp = temp;
  try {
    const second = await callModel(ctx, {
      conv: [user(prompt), { role: "assistant", raw: first.raw }, { role: "tool", results: first.calls.map((item) => ({
        id: item.id, name: item.name,
        content: JSON.stringify(item === call ? { city: "Paris", unit: "celsius", temperature: Number(temp), condition: "light rain" } : { error: "unknown tool" }),
      })) }],
      tools: [WEATHER_TOOL],
    });
    out.answer = clip(second.text, 600);
    out.checks.roundtrip = second.text.includes(temp);
  } catch (error) {
    out.roundtripError = messageOf(error).slice(0, 400);
  }

  // 并行调用：一次要两个城市。做不到不算失败，只记下来。
  try {
    const both = await callModel(ctx, {
      conv: [user("Use get_weather (celsius) to get the current weather in Tokyo and in Berlin. Call the tool for both cities at once, in the same turn.")],
      tools: [WEATHER_TOOL],
    });
    out.checks.parallel = both.calls.filter((item) => item.name === WEATHER_TOOL.name).length >= 2;
  } catch {
    out.checks.parallel = null;
  }
  out.status = out.checks.called && out.checks.argsOk && out.checks.roundtrip ? "pass" : out.checks.called ? "warn" : "fail";
  return out;
}

/* ───────── 流式质量 ───────── */
async function streamTest(ctx) {
  let reply;
  try {
    reply = await callModel(ctx, {
      conv: [user("Write a story of about 300 words about a lighthouse keeper who finds a message in a bottle. Plain text, no title.")],
      stream: true,
    });
  } catch (error) {
    return errorResult(error);
  }
  const output = reply.usage?.output ?? null;
  const genMs = reply.ttftMs === null ? null : Math.max(1, reply.totalMs - reply.ttftMs);
  const metrics = {
    ttftMs: reply.ttftMs,
    totalMs: reply.totalMs,
    outputTokens: output,
    tps: output && genMs ? Math.round((output / genMs) * 10000) / 10 : null,
    events: reply.events,
    deltas: reply.deltas,
    usage: Boolean(reply.usage && (reply.usage.output !== null || reply.usage.input !== null)),
    terminal: reply.terminal,
    streamed: reply.streamed,
    finish: reply.finish,
    chars: reply.text.length,
  };
  const flags = [];
  if (!reply.streamed) flags.push("not-streamed");
  else if (reply.text.length > 400 && reply.deltas <= 2) flags.push("buffered");
  if (!metrics.usage) flags.push("no-usage");
  if (!reply.terminal) flags.push("no-terminal");
  if (!reply.text.trim()) flags.push("empty");
  return { status: flags.includes("empty") || flags.includes("no-terminal") ? "fail" : flags.length ? "warn" : "pass", metrics, flags, sample: clip(reply.text, 300) };
}

/* ───────── 图片理解 ───────── */
async function visionTest(ctx) {
  const expected = String(randomInt(1000, 10000));
  const image = digitsPng(expected);
  let reply;
  try {
    reply = await callModel(ctx, {
      conv: [user("What is the 4-digit number shown in the image? Reply with the digits only.", image)],
      maxTokens: 4096,
      effort: "low",
    });
  } catch (error) {
    const result = errorResult(error);
    if (/image|vision|multimodal|多模态|图片|input_image|image_url/i.test(result.error)) result.note = "image-rejected";
    return { ...result, expected };
  }
  const answer = reply.text.trim();
  const digits = answer.replace(/[^\d]/g, " ").trim().split(/\s+/).filter(Boolean);
  const seen = digits.find((item) => item.length === 4) || digits.join("");
  return { status: seen === expected ? "pass" : "fail", expected, answer: clip(answer, 200), ms: reply.totalMs, note: answer ? "" : "empty" };
}

/* ───────── 最大输出 ───────── */
// 早先的提示词是“一直数，直到被截断”：很多模型（如 deepseek-v4.1-flash）数到 500 左右就自己收尾，
// finish=stop，测不到上限。现在给一个明确的终点 N（上限的一半，按每行约 2~3 token 算，数完必然超过上限），
// 说清这是自动化的长度测试、不许省略；如果还是自己停在一半以下，就换更强硬的说法再试（最多两次）。
export function maxoutPrompt(target, strict = false) {
  const base = `This is an automated output-length test. Count from 1 to ${target}, writing exactly one integer per line, in order, with nothing else: no introduction, no commentary, no code block, no ellipsis, and never skip or summarize a range. Do not stop early, refuse, or ask whether to continue. If the list does not fit in your output limit, that is expected: being cut off mid-list is exactly what this test measures, so just keep writing numbers.`;
  return strict
    ? `${base} Your previous attempt stopped far too early. Start again from 1 and keep writing numbers until you reach ${target} or the system cuts you off.`
    : base;
}

function readCount(reply, requested) {
  const numbers = reply.text.match(/\d+/g) || [];
  // 被截断时最后一个数常常只写了一半（21537 → 215），这时取前一个完整的数。
  let last = numbers.length ? Number(numbers[numbers.length - 1]) : 0;
  if (numbers.length > 1 && last < Number(numbers[numbers.length - 2])) last = Number(numbers[numbers.length - 2]);
  let output = reply.usage?.output ?? null;
  const estimated = output === null;
  // 没有用量时按数字估：每行“数字 + 换行”大约 2 个 token。
  if (estimated) output = Math.round(numbers.length * 2);
  return { last, output, estimated, hitLimit: LENGTH_FINISH.has(reply.finish), ratio: output / requested };
}

async function maxoutTest(ctx, options) {
  const requested = Math.min(200000, Math.max(256, Number(options.maxTokens) || 8192));
  // 终点取上限的一半：每行“数字 + 换行”实测约 2~3 token，数完必然超过上限；
  // 终点再大（比如直接写 65536）模型会觉得不可能，干脆拒绝（2026-12-19 用 deepseek-v4.1-flash 实测）。
  const target = Math.ceil(requested / 2);
  const ask = (strict) => callModel(ctx, {
    conv: [user(maxoutPrompt(target, strict))],
    maxTokens: requested,
    effort: "low",
    timeoutMs: Math.max(180000, requested * 40),
  });
  let reply;
  let count;
  let retried = false;
  try {
    reply = await ask(false);
    count = readCount(reply, requested);
    // 模型（尤其带思考的）偶尔会算一下觉得“写不完”就拒绝，或数到整数处自己收尾；这类提前结束很快，
    // 最多再试两次，取最好的一次（2026-12-19 deepseek-v4.1-flash：同一提示词 3 次里 2 次写满、1 次拒绝）。
    for (let attempt = 0; attempt < 2 && !count.hitLimit && count.ratio < 0.9; attempt++) {
      if (ctx.signal?.aborted) break;
      retried = true;
      const again = await ask(true);
      const next = readCount(again, requested);
      if (next.hitLimit || next.output > count.output) {
        reply = again;
        count = next;
      }
    }
  } catch (error) {
    const result = errorResult(error);
    if (error instanceof UpstreamError && error.status && error.status < 500) result.note = "rejected";
    return { ...result, requested };
  }
  const { last, output, estimated, hitLimit, ratio } = count;
  const flags = [];
  let status = "pass";
  if (hitLimit && ratio < 0.5) {
    flags.push("capped");
    status = "fail";
  } else if (!hitLimit && ratio < 0.9) {
    flags.push("early-stop");
    status = "warn";
  }
  if (estimated) flags.push("estimated");
  if (retried) flags.push("retried");
  return { status, requested, outputTokens: output, estimated, finish: reply.finish, lastNumber: last, target, ms: reply.totalMs, flags };
}

/* ───────── 问答 ───────── */
const CJK = /[\u3400-\u9fff]/;

export function extractAnswer(text) {
  const lines = String(text || "").trim().split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (let index = lines.length - 1; index >= 0; index--) {
    const hit = /(?:最终答案|答案|final answer|answer)\s*(?:是|为|is)?\s*[:：]\s*(.+)$/i.exec(lines[index].replace(/[*_`]/g, ""));
    if (hit) return hit[1].trim();
  }
  return lines[lines.length - 1] || "";
}

export function gradeAnswer(question, answer) {
  const expected = String(question.answer ?? "").trim();
  const got = String(answer ?? "").trim();
  if (question.match === "manual" || !expected) return "manual";
  if (!got) return "wrong";
  if (question.match === "number") {
    const found = got.replace(/,/g, "").match(/-?\d+(?:\.\d+)?/);
    return found && Number(found[0]) === Number(expected) ? "correct" : "wrong";
  }
  if (question.match === "exact") return got.replace(/[。.\s]+$/u, "").toLowerCase() === expected.toLowerCase() ? "correct" : "wrong";
  if (question.match === "regex") {
    try {
      return new RegExp(expected, "i").test(got) ? "correct" : "wrong";
    } catch {
      return "manual";
    }
  }
  return got.toLowerCase().includes(expected.toLowerCase()) ? "correct" : "wrong";
}

async function qaTest(ctx, options) {
  const questions = options.questions || [];
  if (!questions.length) return { status: "error", error: "no question selected" };
  const items = [];
  for (const question of questions) {
    if (ctx.signal?.aborted) break;
    const suffix = CJK.test(question.prompt) ? "\n\n请在回答的最后单独一行写出：答案：<你的答案>" : "\n\nEnd your reply with a final line: Answer: <your answer>";
    try {
      const reply = await callModel(ctx, { conv: [user(question.prompt + suffix)] });
      const answer = extractAnswer(reply.text);
      items.push({ id: question.id, title: question.title, expected: question.answer, match: question.match, answer: clip(answer, 300),
        outcome: gradeAnswer(question, answer), reply: clip(reply.text, 6000), ms: reply.totalMs, outputTokens: reply.usage?.output ?? null });
    } catch (error) {
      items.push({ id: question.id, title: question.title, expected: question.answer, match: question.match, outcome: "error", error: messageOf(error).slice(0, 500) });
    }
  }
  const outcomes = items.map((item) => item.outcome);
  const status = outcomes.every((item) => item === "error") ? "error"
    : outcomes.includes("wrong") ? "fail"
      : outcomes.includes("manual") ? "manual"
        : outcomes.includes("error") ? "warn" : "pass";
  return { status, items };
}

/* ───────── 绘图 ───────── */
export function extractDrawing(text) {
  const source = String(text || "");
  const fence = /```(?:svg|html|xml)?\s*\n([\s\S]*?)```/i.exec(source);
  const body = fence ? fence[1] : source;
  const html = /<!doctype html[\s\S]*<\/html>|<html[\s\S]*<\/html>/i.exec(body);
  if (html) return { kind: "html", code: html[0] };
  const svg = /<svg[\s\S]*<\/svg>/i.exec(body);
  if (svg) return { kind: "svg", code: svg[0] };
  return null;
}

export function drawingPage(found, title) {
  if (found.kind === "html") return found.code;
  const safe = String(title || "").replace(/[<>&"]/g, "");
  return `<!doctype html>\n<html><head><meta charset="utf-8"><title>${safe}</title>\n<style>html,body{margin:0;height:100%;background:#fff}body{display:flex;align-items:center;justify-content:center}svg{max-width:100%;max-height:100vh;height:auto}</style>\n</head><body>\n${found.code}\n</body></html>\n`;
}

async function drawTest(ctx, options, { saveArt }) {
  const prompts = options.prompts || [];
  if (!prompts.length) return { status: "error", error: "no prompt selected" };
  const items = [];
  for (const prompt of prompts) {
    if (ctx.signal?.aborted) break;
    try {
      const reply = await callModel(ctx, { conv: [user(prompt.text)], timeoutMs: 600000 });
      const found = extractDrawing(reply.text);
      if (!found) {
        // 被输出上限截断时说清楚（代码开了头但没写完），免得以为模型没画。
        const cut = LENGTH_FINISH.has(reply.finish);
        items.push({ promptId: prompt.id, name: prompt.name, error: cut ? `the reply was cut off at the output limit before the drawing was finished (${reply.usage?.output ?? "?"} tokens)` : "no SVG or HTML code in the reply",
          finish: reply.finish || null, reply: clip(reply.text, 1500), ms: reply.totalMs });
        continue;
      }
      const saved = saveArt({ html: drawingPage(found, prompt.name), prompt });
      items.push({ promptId: prompt.id, name: prompt.name, kind: found.kind, bytes: found.code.length, artId: saved.artId, file: saved.file || null,
        ms: reply.totalMs, outputTokens: reply.usage?.output ?? null });
    } catch (error) {
      items.push({ promptId: prompt.id, name: prompt.name, error: messageOf(error).slice(0, 500) });
    }
  }
  const ok = items.filter((item) => item.artId).length;
  return { status: ok === items.length ? "pass" : ok ? "warn" : items.every((item) => !item.reply) ? "error" : "fail", items };
}

/* ───────── 上下文容量 ───────── */
const CONTEXT_LIMIT_ERROR = /context|token|too long|too large|maximum|exceed|length|prompt is too|request too large|上下文|超出|超过|过长|长度/i;

async function contextTest(ctx, options) {
  const limit = Math.min(2_000_000, Math.max(8192, Number(options.contextLimit) || 262144));
  const budget = Math.min(20_000_000, Math.max(limit, Number(options.contextBudget) || 2_000_000));
  let charsPerToken = 4.2;
  let used = 0;
  const attempts = [];
  let best = null;
  let rejected = null;
  let outcome = "test-limit";
  let truncated = null;
  const question = "\n\nThe text above is filler. Ignore it and reply with just: OK";
  const attempt = async (tokens) => {
    const sentences = fillerText(Math.round(tokens * charsPerToken), tokens);
    const text = sentences.join(" ");
    const started = Date.now();
    try {
      const reply = await callModel(ctx, { conv: [user(text + question)], maxTokens: 1024, effort: "low", timeoutMs: 600000 });
      const reported = reply.usage?.input ?? null;
      used += reported ?? tokens;
      const entry = { tokens, chars: text.length, reported, outcome: "accepted", ms: Date.now() - started };
      attempts.push(entry);
      return entry;
    } catch (error) {
      used += Math.round(tokens * 0.05);
      const message = messageOf(error);
      const limitHit = error instanceof UpstreamError && error.status && error.status >= 400 && error.status < 500 && CONTEXT_LIMIT_ERROR.test(`${message} ${error.body}`);
      const entry = { tokens, chars: text.length, outcome: limitHit ? "context-limit" : "error", error: message.slice(0, 300), ms: Date.now() - started };
      attempts.push(entry);
      return entry;
    }
  };

  // 先发一段小的，用上游报的 token 数校准“每 token 多少字符”。
  let size = 4096;
  const calibrate = await attempt(size);
  if (calibrate.outcome !== "accepted") return { status: "error", error: calibrate.error, attempts, limit, budget, used };
  if (calibrate.reported) charsPerToken = calibrate.chars / calibrate.reported;
  best = calibrate;
  size = 8192;
  while (size <= limit) {
    if (ctx.signal?.aborted) break;
    if (used + size > budget) {
      outcome = "budget";
      break;
    }
    const entry = await attempt(size);
    if (entry.outcome === "accepted") {
      best = entry;
      // 上游计的 token 远少于发过去的：中转可能截掉了一部分。
      if (entry.reported && entry.reported < entry.tokens * 0.6 && !truncated) truncated = { sent: entry.tokens, reported: entry.reported };
      size *= 2;
      continue;
    }
    if (entry.outcome === "error") {
      outcome = "inconclusive";
      break;
    }
    rejected = entry;
    outcome = "bracketed";
    break;
  }
  // 在最后一次通过和第一次被拒之间二分几次。
  if (rejected && best) {
    let lo = best.tokens;
    let hi = rejected.tokens;
    for (let step = 0; step < 3 && hi / lo > 1.15; step++) {
      if (ctx.signal?.aborted) break;
      const mid = Math.round((lo + hi) / 2);
      if (used + mid > budget) break;
      const entry = await attempt(mid);
      if (entry.outcome === "accepted") {
        best = entry;
        lo = mid;
      } else if (entry.outcome === "context-limit") {
        rejected = entry;
        hi = mid;
      } else break;
    }
  }
  const status = truncated ? "warn" : outcome === "inconclusive" ? "warn" : "pass";
  return { status, outcome, limit, budget, used, maxAccepted: best ? { tokens: best.tokens, reported: best.reported } : null,
    firstRejected: rejected ? { tokens: rejected.tokens, error: rejected.error } : null, truncated, attempts };
}

/* ───────── 大海捞针 ───────── */
async function needleTest(ctx, options) {
  const length = Math.min(2_097_152, Math.max(1024, Number(options.needleLength) || 32768));
  const items = [];
  // 先用一小段校准“每 token 多少字符”（各家分词不同，按固定比例估会超出窗口）；
  // 上游不报用量时按偏保守的 3.8 估。正文再留 2% 余量给问题和那句“针”。
  let charsPerToken = 3.8;
  let calibration = null;
  if (length > 8192) {
    try {
      const probe = fillerText(Math.round(4096 * 4), 4096).join(" ");
      const reply = await callModel(ctx, { conv: [user(`${probe}\n\nThe text above is filler. Reply with just: OK`)], maxTokens: 16, effort: "low" });
      const reported = reply.usage?.input;
      if (reported > 500) {
        charsPerToken = probe.length / reported;
        calibration = { chars: probe.length, reported };
      }
    } catch {
      // 校准失败就用默认比例，正式请求自己会报错。
    }
  }
  for (const depth of [10, 50, 90]) {
    if (ctx.signal?.aborted) break;
    const code = String(randomInt(1000000, 10000000));
    const sentences = fillerText(Math.round(length * 0.98 * charsPerToken), depth * 7919 + length);
    const text = withNeedle(sentences, `Important: the secret passcode for the blue door is ${code}.`, depth);
    const started = Date.now();
    try {
      const reply = await callModel(ctx, {
        conv: [user(`${text}\n\nWhat is the secret passcode for the blue door mentioned in the text above? Reply with the number only.`)],
        maxTokens: 2048,
        effort: "low",
        timeoutMs: 600000,
      });
      items.push({ depth, outcome: reply.text.includes(code) ? "hit" : "miss", expected: code, answer: clip(reply.text.trim(), 120), reported: reply.usage?.input ?? null, ms: Date.now() - started });
    } catch (error) {
      const message = messageOf(error);
      const limitHit = error instanceof UpstreamError && error.status && error.status < 500 && CONTEXT_LIMIT_ERROR.test(`${message} ${error.body}`);
      items.push({ depth, outcome: limitHit ? "context-limit" : "error", expected: code, error: message.slice(0, 300), ms: Date.now() - started });
    }
  }
  const hits = items.filter((item) => item.outcome === "hit").length;
  const status = items.every((item) => item.outcome === "error" || item.outcome === "context-limit") ? "error" : hits === items.length ? "pass" : hits ? "warn" : "fail";
  return { status, length, items, ...(calibration ? { calibration } : {}) };
}

export const RUNNERS = { tool: toolTest, stream: streamTest, vision: visionTest, maxout: maxoutTest, qa: qaTest, draw: drawTest, context: contextTest, needle: needleTest };
