// 吞吐量测量：首字时间与输出速度。
// 移植自 lm-detector 的 shared/throughput.ts（MIT，Copyright (c) 2026 xqy2006，
// https://github.com/Ikaleio/lm-detector），TypeScript 改写为纯 JS；算法与阈值保持一致。
// 与上游的唯一差别：时钟可注入（now），测试不必真的等待。

// 低于这些阈值多半是代理把整段回复攒着一次吐出，算出来的是网速不是生成速度。
const MIN_WINDOW_MS = 250;
const MIN_EVENTS = 4;
const MIN_TOKENS = 16;
// 真实分词器对数字列表的计数是估算值的 0.67 倍（Claude）到 1.57 倍（按位切分的 Qwen/Gemini）。
// 超出这个区间说明 usage 里还混着隐藏的推理 token。
export const USAGE_RATIO = [0.5, 2];
/** 截断后继续读多久，好让 usage 报告有机会到达。 */
export const USAGE_GRACE_MS = 1500;

const perfNow = () => performance.now();

/** 读下一个流分片；deadline 先到则得到 undefined。 */
export async function readBefore(reader, deadline, now = perfNow) {
  if (deadline === Infinity) return reader.read();
  let clear = () => {};
  const expired = new Promise((resolve) => {
    const timer = setTimeout(resolve, Math.max(0, deadline - now()));
    clear = () => clearTimeout(timer);
  });
  try {
    return await Promise.race([reader.read(), expired]);
  } finally {
    clear();
  }
}

/**
 * 不用分词器估算 BPE token 数。沿用 o200k/cl100k 的预切分规则：
 * 数字串每三位一组，每段标点或空白算一个，单词平均四个字符一个。数字列表与 o200k 完全一致。
 */
export function estimateTokens(text) {
  let tokens = 0;
  for (const [part] of String(text).matchAll(/ ?\p{L}+|\p{N}+|\s+|[^\s\p{L}\p{N}]+/gu)) {
    tokens += /\p{N}/u.test(part) ? Math.ceil(part.length / 3) : /\p{L}/u.test(part) ? Math.ceil(part.length / 4) : 1;
  }
  return tokens;
}

/** 从 Chat Completions / Responses / Messages 的 usage 里取输出与推理 token 数。 */
export function outputUsage(value) {
  const usage = value && typeof value === "object" ? value : {};
  // Gemini 把可见文本的 token（candidatesTokenCount）和思考 token 分开报（移植自上游 shared/throughput.ts）。
  if (typeof usage.candidatesTokenCount === "number" && usage.candidatesTokenCount > 0) return { output: usage.candidatesTokenCount, reasoning: 0 };
  const output = usage.completion_tokens ?? usage.output_tokens;
  if (typeof output !== "number" || output <= 0) return undefined;
  const reasoning = (usage.completion_tokens_details ?? usage.output_tokens_details)?.reasoning_tokens;
  return { output, reasoning: typeof reasoning === "number" ? reasoning : undefined };
}

/**
 * 测量一条流式回复。只对「可见原始文本变长」计时，所以空的保活分片不算数，推理耗时落在首字时间里。
 * 解码窗口从第一个文本事件到最后一个，并扣掉第一个事件带来的 token（它们是在首字时间内生成的）。
 *
 * token 数优先用供应商的 usage（那是模型真实分词器的结果）：
 * - usage 带推理明细：可见 token 数是精确的；
 * - usage 不带明细、但流里出现过推理：usage 同时覆盖推理与正文，窗口改从第一个推理事件算起；
 * - usage 不带明细、也没见到推理：只在 USAGE_RATIO 区间内才采信。
 * 低于 USAGE_RATIO 的 usage 是残缺的（流在最终报告之前就结束了），忽略。
 * 采信不了时改用文本估算，并标 estimated。
 */
export function throughputMeter(startedAt = perfNow(), now = perfNow) {
  let text = "";
  let events = 0;
  let reasoningAt;
  let firstAt = 0;
  let firstLength = 0;
  let lastAt = 0;
  return {
    reasoning() {
      reasoningAt ??= now();
    },
    /** 记录累计的原始文本，包含数量截断之后的部分。 */
    update(value) {
      if (value.length <= text.length) return;
      const at = now();
      if (!events) {
        firstAt = at;
        firstLength = value.length;
      }
      text = value;
      lastAt = at;
      events++;
    },
    /** -> { ttftMs, tokensPerSecond?, estimated? } | undefined（没有任何可见文本时） */
    result(usage) {
      if (!events) return undefined;
      const ttftMs = firstAt - startedAt;
      const total = estimateTokens(text);
      const share = (total - estimateTokens(text.slice(0, firstLength))) / total;
      const reported = outputUsage(usage);
      const covers = (count) => count >= USAGE_RATIO[0] * total;
      const plausible = (count) => covers(count) && count <= USAGE_RATIO[1] * total;
      let tokens = total * share;
      let windowMs = lastAt - firstAt;
      let estimated = true;
      if (reported?.reasoning !== undefined) {
        const visible = reported.output - reported.reasoning;
        if (plausible(visible)) {
          tokens = visible * share;
          estimated = false;
        }
      } else if (reported && reasoningAt !== undefined && reasoningAt < firstAt) {
        if (covers(reported.output)) {
          tokens = reported.output;
          windowMs = lastAt - reasoningAt;
          estimated = false;
        }
      } else if (reported && plausible(reported.output)) {
        tokens = reported.output * share;
        estimated = false;
      }
      if (events < MIN_EVENTS || windowMs < MIN_WINDOW_MS || tokens < MIN_TOKENS) return { ttftMs };
      return { ttftMs, tokensPerSecond: (tokens * 1000) / windowMs, ...(estimated ? { estimated } : {}) };
    },
  };
}
