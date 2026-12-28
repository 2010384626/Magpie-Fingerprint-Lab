// 检测的执行：建 Run、排队、逐轮取样、评分、判定、取消、重取单条样本。
// 取样和评分全交给引擎（lib/engine），这里只管编排和落盘。
// Run 里永远不放密钥：目标在发请求的那一刻才解析，结果回来先抹掉敏感串再存。

import { fetchSample, proxyChoice } from "./engine/sample-transport.mjs";
import { APIS, PROMPT_LANGS, resolveConfig } from "./presets.mjs";
import { detectLang } from "./engine/challenges.mjs";
import { modelKey } from "./engine/verdict.mjs";
import { HttpError, PROVIDER_OFF_NOTE, describeSkipped, expandGroup, gatewayAddr, isHiddenProvider, redactDeep, resolveApi, resolveTarget } from "./providers.mjs";
import { checkRoutes } from "./routecheck.mjs";
import { newId, rowOf, sampleAccepted } from "./store.mjs";

const RUN_EVENT_GAP_MS = 150;
const ORIGINS = new Set(["manual", "schedule", "checkup", "recheck"]);
const TERMINAL = new Set(["done", "capped", "rejected", "stopped"]);
const MATCH_CLIENT = { messages: "claude-code", responses: "codex", chat_completions: "standard", gemini: "antigravity" };

const fail = (status, message) => new HttpError(status, message);
const messageOf = (error) => String(error?.message || error || "unknown error");

// 请求都没成功时不经过引擎的 judge：结论是“未能判定”，原因就是第一条错误。形状与 judge 的返回一致。
export function failedVerdict(reason) {
  const text = String(reason || "没有有效样本。");
  return {
    verdict: "failed",
    label: { zh: "未能判定", en: "Failed" },
    matched: null,
    top: null,
    probability: null,
    reason: text,
    reasonI18n: { zh: text, en: text },
    claimedRank: null,
    claimedProbability: null,
    partial: false,
  };
}

function cleanChallenge(input, index) {
  if (!input || typeof input !== "object") throw fail(400, `challenge ${index + 1} must be an object`);
  const count = Number(input.expected_count);
  if (!Number.isInteger(count) || count < 1 || count > 5000) throw fail(400, `challenge ${index + 1}: expected_count must be an integer`);
  if (typeof input.prompt !== "string" || !input.prompt.trim() || input.prompt.length > 20000) throw fail(400, `challenge ${index + 1}: prompt is required`);
  return {
    id: typeof input.id === "string" && input.id ? input.id.slice(0, 80) : newId("c"),
    expected_count: count,
    prompt: input.prompt,
    lang: typeof input.lang === "string" ? input.lang.slice(0, 12) : "",
  };
}

// 覆盖规则限定了提示词语种时：允许的语种（null = 不限）。
const allowedLangs = (config) => (Array.isArray(config?.langs) && config.langs.length && config.langs.length < PROMPT_LANGS.length ? config.langs : null);
const langOf = (challenge) => (PROMPT_LANGS.includes(challenge?.lang) ? challenge.lang : detectLang(challenge?.prompt));

// 把不在允许语种里的提示词换成允许语种的新提示词，其余不动。新换的避开其它几条的目标数量。
async function fitLangs(engine, challenges, langs) {
  if (!langs) return challenges;
  const out = challenges.map((challenge) => ({ ...challenge, lang: langOf(challenge) }));
  const bad = out.map((challenge, index) => (langs.includes(challenge.lang) ? -1 : index)).filter((index) => index >= 0);
  if (!bad.length) return out;
  const keep = out.filter((_, index) => !bad.includes(index));
  const banned = PROMPT_LANGS.filter((code) => !langs.includes(code));
  // 留下的几条已经用了的语种也避开（允许的语种够分时），这样一组三条仍尽量互不相同。
  const keptLangs = [...new Set(keep.map((challenge) => challenge.lang))];
  const spare = langs.filter((code) => !keptLangs.includes(code));
  const made = cleanChallenges(await engine.engine.generateChallenges({
    sdk: engine.sdk, count: bad.length, lang: undefined,
    excludeCounts: keep.map((challenge) => challenge.expected_count),
    excludeLangs: [...banned, ...(spare.length >= bad.length ? keptLangs : [])],
  }));
  bad.forEach((index, at) => {
    out[index] = made[at];
  });
  return out;
}

export function cleanChallenges(input) {
  if (!Array.isArray(input) || input.length < 1 || input.length > 3) throw fail(400, "challenges must be an array of 1 to 3 items");
  return input.map(cleanChallenge);
}

const firstSampleError = (rounds) => {
  for (const round of rounds) for (const sample of round.samples || []) if (sample?.error) return String(sample.error);
  return "";
};

function protocolRejection(samples, api) {
  if (samples.every((sample) => sample.protocolIssue?.stage === "configuration")) return samples[0].protocolIssue;
  const name = { responses: "responses", messages: "messages", chat_completions: "chat[ /_]completions", gemini: "(?:v1beta/)?(?:models/[^ ]+:)?(?:stream)?generatecontent" }[api];
  if (!name) return null;
  const endpoint = `(?:/v1/)?${name}(?: (?:api|endpoint|protocol))?`;
  const explicit = new RegExp(`\\b(?:unsupported (?:api|endpoint|protocol)[: ]+|(?:does not support|unknown endpoint:|cannot post) (?:the )?)${endpoint}\\b|${endpoint} (?:is |are )?(?:not supported|unsupported)\\b`, "i");
  return samples.every((sample) => sample.state === "rejected" && [400, 404, 405, 422, 501].includes(sample.httpStatus) && explicit.test(sample.error))
    ? { stage: "upstream", api } : null;
}

// Gemini 4 Carbon（含 gemini-4-carbon-preview、models/gemini-4.0-carbon 这类写法）。
export const CARBON = /gemini[-_ ]?4(?:\.\d+)?[-_ ]carbon/i;

// 上游明确说“模型不存在 / 已下线”：所有样本都以 400/404/410/422 被拒，且错误文字点到模型不存在。
const MODEL_GONE = /model_not_found|no such model|unknown model|model (?:is )?(?:deprecated|decommissioned|retired)|模型不存在|模型.{0,10}(?:已下线|已停用|不可用)|model[`'"\s\w.:/-]{0,80}?(?:does not exist|not found|not exist|has been (?:deprecated|decommissioned|retired|removed)|is no longer (?:available|supported))/i;
export function modelGone(samples) {
  return samples.length > 0 && samples.every((sample) => sample?.state === "rejected" && [400, 404, 410, 422].includes(sample.httpStatus) && MODEL_GONE.test(String(sample.error || "")));
}

// 引擎没有 aggregateRounds 时的兜底：第一名取各轮多数，置信度取这些轮的平均。
export function localAggregate(analyses) {
  const groups = new Map();
  for (const analysis of analyses) {
    const key = modelKey(analysis?.prediction || "");
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(analysis);
  }
  if (!groups.size) return analyses[0] ?? null;
  const mean = (list) => {
    const values = list.map((item) => item.probability).filter((value) => typeof value === "number");
    return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
  };
  const [, winners] = [...groups.entries()].sort((a, b) => b[1].length - a[1].length || (mean(b[1]) ?? -1) - (mean(a[1]) ?? -1))[0];
  const base = winners.slice().sort((a, b) => (b.probability ?? -1) - (a.probability ?? -1))[0];
  return { ...base, probability: mean(winners), aggregated: { rounds: analyses.length, agree: winners.length } };
}

export function createRunner({ store, getEngine, emit, log = () => {}, now = Date.now, configDir, fetchRoute = fetch }) {
  const live = new Map(); // id → { run, controllers, cancelled, challenges?, timer, lastEmit }
  const queue = [];
  const settled = new Set(); // 回调：一次检测结束（任何结局）
  let active = 0;
  let closing = false;

  const state = () => store.state;
  const newEntry = (run) => ({ run, controllers: new Set(), cancelled: false, timer: null, lastEmit: 0,
    repeats: new Set(), dirty: new Set(), revision: 0 });

  // ---- 事件与落盘 ----
  const emitRun = (entry) => {
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    entry.lastEmit = Date.now();
    emit("run", entry.run);
  };
  // 文字在长：合并到 ≥150ms 一次。
  const touch = (entry) => {
    if (closing || entry.timer) return;
    const wait = Math.max(0, RUN_EVENT_GAP_MS - (Date.now() - (entry.lastEmit || 0)));
    entry.timer = setTimeout(() => {
      entry.timer = null;
      if (!closing) emitRun(entry);
    }, wait);
    entry.timer.unref?.();
  };
  // 状态变化：整份写盘、更新摘要行、立刻推事件。
  const persist = (entry) => {
    if (closing) return;
    try {
      const row = store.saveRun(entry.run);
      emit("row", row);
    } catch (error) {
      log("error", `saving run ${entry.run.id} failed: ${messageOf(error)}`);
    }
    emitRun(entry);
  };

  // ---- 建 Run ----
  const STANDARD = { id: "standard", name: "Standard API", builtin: true, applies: ["messages", "responses", "chat_completions", "gemini"], headers: {}, removeHeaders: [], query: {}, body: { lite: {}, full: {} } };

  // 客户端预设 → ClientProfile。引擎有 resolveClient 就用它（它知道内置预设），否则在已存的列表里找。
  const profileFor = (setting, api) => {
    const { engine } = getEngine();
    if (typeof engine.resolveClient === "function") {
      try {
        const profile = engine.resolveClient(setting, api, state().clients);
        if (profile && typeof profile.id === "string") return profile;
      } catch {
        // 落到下面自己找。
      }
    }
    const id = setting === "match" ? MATCH_CLIENT[api] || "standard" : setting || "standard";
    return state().clients.find((client) => client.id === id) || state().clients.find((client) => client.id === "standard") || STANDARD;
  };

  const clientFor = (config, api, route, notes) => {
    if (route === "gateway") {
      if (config.client !== "standard") notes.push("经 magpie 网关的请求由网关改写请求头，客户端预设不生效，已改用标准 API。");
      return "standard";
    }
    const wanted = config.client === "match" ? MATCH_CLIENT[api] || "standard" : config.client;
    const profile = profileFor(config.client, api);
    if (profile.id !== wanted) notes.push(`客户端预设 ${wanted} 不存在，已改用 ${profile.id}。`);
    return profile.id;
  };

  // 协议选“自动”且客户端是具体预设（Claude Code、Codex、Antigravity 等）时，优先用该预设适用的第一个协议。
  const preferredApi = (config, route) => {
    if (config.api !== "auto" || route !== "direct" || !config.client || config.client === "standard" || config.client === "match") return undefined;
    const profile = state().clients.find((client) => client.id === config.client);
    const applies = Array.isArray(profile?.applies) ? profile.applies : [];
    return applies.length && applies.length < APIS.length ? applies[0] : undefined;
  };

  // 协议选“自动”时，第一轮三个样本都被上游以“协议不受支持”拒绝：换一个供应商支持的协议重跑这一轮，并记下 apiFallback。
  function fallbackApi(run, round) {
    if (run.config.api !== "auto" || run.apiFallback || run.target.route !== "direct") return null;
    if (round.samples.some((sample) => !sample)) return null;
    const issue = protocolRejection(round.samples, run.api);
    if (issue?.stage !== "upstream") return null;
    const provider = state().providers.find((item) => item.id === run.target.providerId);
    if (!provider) return null;
    let next = null;
    try {
      next = resolveApi(provider, run.target.model, "auto", { avoid: [run.api] });
    } catch {
      return null;
    }
    return next && next !== run.api ? next : null;
  }

  async function bankSnapshot() {
    const engine = getEngine();
    let builtAt = null;
    try {
      builtAt = (await engine.bank.info())?.builtAt ?? null;
    } catch {
      // 参考库还没载入时没有时间。
    }
    return { builtAt, sdkVersion: engine.sdkVersion ?? null };
  }

  function buildRun({ target, preset, config, origin, scheduleId, batchId, bank }) {
    const provider = state().providers.find((item) => item.id === target.providerId);
    const model = target.model;
    const final = resolveConfig({ preset, overrides: state().overrides, providerId: provider.id, model, config });
    const route = provider.kind === "gateway" ? "gateway" : "direct";
    const notes = [];
    // Gemini 4 Carbon 只有 Low / Medium / High 三档：选了更高的档位就按 High 发送，并记一笔。
    if (CARBON.test(model) && ["xhigh", "max"].includes(final.effort)) {
      notes.push(`Gemini 4 Carbon 只支持 Low / Medium / High，推理强度 ${final.effort} 已改为 high。`);
      final.effort = "high";
    }
    const run = {
      id: newId("r"),
      createdAt: now(),
      status: "queued",
      origin,
      batchId,
      target: { providerId: provider.id, providerName: provider.name, model, route },
      config: final,
      api: final.api === "auto" ? "" : final.api,
      client: "standard",
      bank,
      rounds: [],
      analysis: null,
      verdict: null,
    };
    if (scheduleId) run.scheduleId = scheduleId;
    // 作为路由分组的成员被检测：记下是哪个分组的哪个成员。
    if (target.group) run.group = { id: target.group.id, name: target.group.name, ref: target.group.ref };
    if (preset) {
      run.presetId = preset.id;
      run.presetName = preset.name;
    }
    if (route === "gateway" && target.keyId) {
      const account = (provider.keys || []).find((item) => item.id === target.keyId && item.account);
      if (!account) run.error = `the selected account of ${provider.name} is no longer signed in to magpie`;
      else {
        run.target.keyId = account.id;
        run.target.keyHint = account.hint;
      }
    }
    if (route === "direct") {
      const key = target.keyId ? provider.keys.find((item) => item.id === target.keyId) : provider.keys.find((item) => !item.off);
      if (target.keyId && !key) run.error = `the selected key of ${provider.name} no longer exists`;
      if (key) {
        run.target.keyId = key.id;
        run.target.keyHint = key.hint;
      }
    }
    try {
      run.api = resolveApi(provider, model, final.api, { prefer: preferredApi(final, route) });
      run.client = clientFor(final, run.api, route, notes);
      // 预设不适用于这个协议时按标准请求发送，记录里也写成标准 API，免得看起来像带了预设。
      const profile = profileFor(run.client, run.api);
      if (run.client !== "standard" && Array.isArray(profile?.applies) && !profile.applies.includes(run.api)) {
        notes.push(`客户端预设 ${profile.name || profile.id} 不适用于该供应商可用的协议，已按标准 API 发送。`);
        run.client = "standard";
      }
    } catch (error) {
      run.error = run.error || messageOf(error);
      if (error.protocolIssue) {
        run.protocolIssue = error.protocolIssue;
        run.client = clientFor(final, run.api, route, notes);
      }
    }
    if (notes.length) run.notes = notes;
    return run;
  }

  async function createRuns({ targets, presetId, config, challenges, sampleIndex, origin = "manual", scheduleId, sharePrompts = true } = {}) {
    if (closing) throw fail(503, "the service is shutting down");
    if (!Array.isArray(targets) || !targets.length) throw fail(400, "targets must be a non-empty array");
    if (targets.length > 500) throw fail(400, "too many targets in one request (max 500)");
    if (!ORIGINS.has(origin)) throw fail(400, "origin must be manual, schedule, checkup or recheck");
    const wanted = presetId || state().settings.defaultPresetId;
    const preset = state().presets.find((item) => item.id === wanted) || null;
    if (presetId && !preset) throw fail(400, "preset not found");
    const given = challenges === undefined || challenges === null ? null : cleanChallenges(challenges);
    if (sampleIndex !== undefined && (origin !== "manual" || given?.length !== 3 || !Number.isInteger(sampleIndex) || sampleIndex < 0 || sampleIndex >= given.length)) {
      throw fail(400, "sampleIndex requires a manual run with three prompts and a valid slot");
    }
    // 目标有两种：{ providerId, model, keyId? }，或一个路由分组 { groupId, members?, includeOff? }。
    // 分组按成员顺序展开成“一个成员一次检测”；跑不了的成员记进 skipped，不算错误。
    const clean = [];
    const skipped = [];
    targets.forEach((target, index) => {
      if (target && typeof target.groupId === "string" && target.groupId) {
        const group = (state().groups || []).find((item) => item.id === target.groupId);
        if (!group) throw fail(400, `target ${index + 1}: group not found`);
        if (target.members !== undefined && target.members !== null && (!Array.isArray(target.members) || target.members.some((ref) => typeof ref !== "string"))) {
          throw fail(400, `target ${index + 1}: members must be an array of member refs`);
        }
        const expanded = expandGroup(state(), group, { members: target.members ?? undefined, includeOff: target.includeOff === true });
        clean.push(...expanded.targets);
        skipped.push(...expanded.skipped);
        return;
      }
      if (!target || typeof target.providerId !== "string" || typeof target.model !== "string" || !target.model) {
        throw fail(400, `target ${index + 1} needs providerId and model, or groupId`);
      }
      if (!state().providers.some((item) => item.id === target.providerId)) {
        throw fail(400, isHiddenProvider(state(), target.providerId) ? `target ${index + 1}: ${PROVIDER_OFF_NOTE}` : `target ${index + 1}: provider not found`);
      }
      clean.push({ providerId: target.providerId, model: target.model, keyId: typeof target.keyId === "string" && target.keyId ? target.keyId : undefined });
    });
    if (!clean.length) throw fail(400, skipped.length ? `没有可检测的成员：${describeSkipped(skipped)}` : "no members selected: none of the given member refs belongs to the group");
    if (clean.length > 500) throw fail(400, "too many runs in one request (max 500)");
    const bank = await bankSnapshot();
    const batchId = newId("b");
    const runs = clean.map((target) => buildRun({ target, preset, config, origin, scheduleId, batchId, bank }));
    // sharePrompts = false：页面给的那组只给第一个目标用，其余目标各自生成一组。
    runs.forEach((run, at) => {
      const mine = given && (sharePrompts !== false || at === 0) ? given : null;
      // 第一轮还没开始前，提示词也记在 Run 上：排队时被停止、之后再继续，仍用这组。
      if (mine) run.seed = mine.map((challenge) => ({ ...challenge }));
      if (sampleIndex !== undefined) run.sampleIndex = sampleIndex;
    });
    for (const run of runs) {
      const entry = { ...newEntry(run), challenges: run.seed || null, sampleIndex };
      if (sampleIndex !== undefined) run.config = { ...run.config, rounds: 1 };
      live.set(run.id, entry);
      queue.push(entry);
      persist(entry);
    }
    store.prune().forEach((id) => emit("row", { id, deleted: true }));
    pump();
    return { batchId, runs, skipped };
  }

  // ---- 密钥并发 ----
  // magpie 里给密钥设的并发上限（accountConcurrency）按请求算：同一把密钥同时在途的请求不超过它。
  // 只管直连；走网关的请求由 magpie 自己限。
  const keyLoad = new Map(); // keyId → 在途请求数
  const keyWaiters = new Map(); // keyId → [{ cap, wake }]
  function keyCapOf(run) {
    if (run?.target?.route !== "direct" || !run.target.keyId) return 0;
    const provider = state().providers.find((item) => item.id === run.target.providerId);
    const cap = provider?.keys?.find((key) => key.id === run.target.keyId)?.concurrency;
    return Number.isInteger(cap) && cap > 0 ? cap : 0;
  }
  // 排队时的判断：这把密钥上已在跑的检测要发的请求已经够它的上限了，就先让别的密钥的检测上。
  // 一把密钥上一个检测都没在跑时总能开始（上限比一次并行取样的三个请求还小也一样，多出的请求在取样前等空位）。
  const keyRuns = new Map(); // keyId → 正在跑的检测数
  const requestsOf = (run) => (run?.config?.parallel === false ? 1 : 3);
  function keySaturated(run) {
    const cap = keyCapOf(run);
    if (!cap) return false;
    const runs = keyRuns.get(run.target.keyId) || 0;
    return (keyLoad.get(run.target.keyId) || 0) >= cap || (runs > 0 && runs * requestsOf(run) >= cap);
  }
  function acquireKey(run, signal) {
    const cap = keyCapOf(run);
    if (!cap) return Promise.resolve(null);
    const id = run.target.keyId;
    const take = () => {
      keyLoad.set(id, (keyLoad.get(id) || 0) + 1);
      return id;
    };
    if ((keyLoad.get(id) || 0) < cap) return Promise.resolve(take());
    return new Promise((resolve, reject) => {
      const waiter = { cap, wake: () => resolve(take()) };
      const list = keyWaiters.get(id) || [];
      list.push(waiter);
      keyWaiters.set(id, list);
      signal?.addEventListener("abort", () => {
        const rest = (keyWaiters.get(id) || []).filter((item) => item !== waiter);
        keyWaiters.set(id, rest);
        reject(Object.assign(new Error("cancelled before dispatch"), { stopped: true }));
      }, { once: true });
    });
  }
  function releaseKey(id) {
    if (!id) return;
    const load = Math.max(0, (keyLoad.get(id) || 0) - 1);
    keyLoad.set(id, load);
    const list = keyWaiters.get(id) || [];
    if (list.length && load < list[0].cap) list.shift().wake();
    // 这把密钥空出来了：队列里等它的检测可以开始了。
    pump();
  }

  // ---- 队列 ----
  // 先来先跑；排在前面的检测用的密钥已经满了，就先跑后面用别的密钥的。
  function nextEntry() {
    const index = queue.findIndex((entry) => !keySaturated(entry.run));
    return index < 0 ? null : queue.splice(index, 1)[0];
  }
  function pump() {
    while (!closing && active < state().settings.concurrency && queue.length) {
      const entry = nextEntry();
      if (!entry) break;
      active++;
      const heldKey = keyCapOf(entry.run) ? entry.run.target.keyId : null;
      if (heldKey) keyRuns.set(heldKey, (keyRuns.get(heldKey) || 0) + 1);
      execute(entry)
        .catch((error) => log("error", `run ${entry.run.id} crashed: ${messageOf(error)}`))
        .then(() => {
          active--;
          if (heldKey) keyRuns.set(heldKey, Math.max(0, (keyRuns.get(heldKey) || 0) - 1));
          pump();
        })
        .catch((error) => log("error", `run queue failed after ${entry.run.id}: ${messageOf(error)}`));
    }
  }

  function finish(entry) {
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    live.delete(entry.run.id);
    for (const callback of settled) {
      try {
        callback(entry.run);
      } catch (error) {
        log("error", `run-settled callback failed: ${messageOf(error)}`);
      }
    }
  }

  // ---- 取样 ----
  async function sampleOne(entry, round, index) {
    const { run } = entry;
    const challenge = round.challenges[index];
    let startedAt = now();
    const sample = { state: "waiting", text: "", rawText: "", count: 0, expectedCount: challenge.expected_count, startedAt, error: null };
    round.samples[index] = sample;
    touch(entry);
    const controller = new AbortController();
    entry.controllers.add(controller);
    let secrets = [];
    let result;
    let heldKey = null;
    try {
      if (entry.cancelled) throw Object.assign(new Error("cancelled before dispatch"), { stopped: true });
      // 等这把密钥有空位；等待的时间不算进耗时。
      heldKey = await acquireKey(run, controller.signal);
      if (entry.cancelled) throw Object.assign(new Error("cancelled before dispatch"), { stopped: true });
      if (heldKey) {
        startedAt = now();
        sample.startedAt = startedAt;
      }
      const provider = state().providers.find((item) => item.id === run.target.providerId);
      if (!provider) throw new Error(isHiddenProvider(state(), run.target.providerId) ? PROVIDER_OFF_NOTE : "the provider no longer exists");
      const target = resolveTarget({ provider, model: run.target.model, api: run.api, keyId: run.target.keyId, configDir, store });
      secrets = target.secrets;
      const engine = getEngine();
      const config = run.config;
      const sampler = typeof engine.engine.sampleWithRetry === "function" ? engine.engine.sampleWithRetry : engine.engine.sampleOnce;
      result = await sampler({
        retries: state().settings.retries ?? 0,
        onRetry: ({ attempt, error }) => {
          if (round.samples[index] !== sample) return;
          // 丢掉失败那次的输出，样本回到等待，标上第几次重试和上一次的错误。
          Object.assign(sample, { state: "waiting", text: "", rawText: "", count: 0, retries: attempt, retryError: redactDeep(String(error ?? ""), secrets) });
          delete sample.ttftMs;
          touch(entry);
        },
        sdk: engine.sdk,
        target: { baseUrl: target.baseUrl, apiKey: target.apiKey, model: target.model, ...(target.extraHeaders ? { extraHeaders: target.extraHeaders } : {}) },
        challenge,
        config: {
          api: run.api,
          effort: config.effort,
          serviceTier: config.serviceTier,
          stream: config.stream,
          lenient: config.lenient,
          timeoutMs: config.timeoutSec * 1000,
          clientMode: config.clientMode,
        },
        client: profileFor(run.client, run.api),
        // 检测代理：设置里的全局选择，按供应商的覆盖优先。经 magpie 网关的是回环地址，不走代理。
        deps: { fetch: (address, init) => fetchSample(address, init, proxyChoice(state().settings, run.target.providerId)) },
        signal: controller.signal,
        onProgress: (progress) => {
          if (round.samples[index] !== sample || !progress) return;
          if (typeof progress.state === "string") sample.state = progress.state;
          if (typeof progress.text === "string") sample.text = redactDeep(progress.text, secrets);
          if (typeof progress.count === "number") sample.count = progress.count;
          if (progress.ttftMs !== undefined) sample.ttftMs = progress.ttftMs;
          touch(entry);
        },
      });
      if (!result || typeof result !== "object") throw new Error("the sampler returned nothing");
      result = redactDeep(result, secrets);
      if (!TERMINAL.has(result.state)) result = { ...result, state: controller.signal.aborted ? "stopped" : "rejected", error: result.error || "the sample ended in an unknown state" };
    } catch (error) {
      const stopped = Boolean(error?.stopped) || controller.signal.aborted;
      const finishedAt = now();
      result = {
        ...sample,
        state: stopped ? "stopped" : "rejected",
        numbers: [],
        finishedAt,
        elapsedMs: finishedAt - startedAt,
        ttftMs: sample.ttftMs ?? null,
        tps: null,
        tpsEstimated: false,
        usage: null,
        responseModel: null,
        responseId: null,
        finishReason: null,
        httpStatus: null,
        error: redactDeep(messageOf(error), secrets),
        ...(error?.protocolIssue ? { protocolIssue: error.protocolIssue } : {}),
        request: { url: "", api: run.api, client: run.client, headerNames: [] },
      };
    } finally {
      entry.controllers.delete(controller);
      releaseKey(heldKey);
    }
    round.samples[index] = result;
    persist(entry);
    return result;
  }

  // ---- 评分 ----
  async function verifyRound(run, round) {
    const outputs = round.challenges.map((challenge, index) => {
      const sample = round.samples[index];
      return { text: sampleAccepted(sample) ? String(sample.text ?? "") : "", expected_count: challenge.expected_count };
    });
    const valid = round.samples.filter(sampleAccepted).length;
    if (!valid) {
      round.analysis = null;
      round.verdict = failedVerdict(firstSampleError([round]) || "没有有效样本，无法评分。");
      return;
    }
    const engine = getEngine();
    try {
      const analysis = await engine.bank.analyze(outputs, { strict: !run.config.lenient });
      const info = await engine.bank.info();
      round.analysis = analysis ?? null;
      round.verdict = await engine.engine.judge({ claimed: run.target.model, analysis: round.analysis, models: info?.models ?? [] });
      run.bank = { builtAt: info?.builtAt ?? run.bank?.builtAt ?? null, sdkVersion: engine.sdkVersion ?? run.bank?.sdkVersion ?? null };
    } catch (error) {
      round.analysis = null;
      round.verdict = failedVerdict(`评分失败：${messageOf(error)}`);
    }
  }

  // 整次检测的结论：单轮直接用那一轮的；多轮交给引擎聚合。force = 关了自动验证时手动评分。
  async function summarize(run, force = false) {
    const samples = run.rounds.flatMap((round) => round.samples).filter(Boolean);
    if (run.error && !samples.length) {
      run.analysis = null;
      run.verdict = failedVerdict(run.error);
      return;
    }
    if (samples.length && !samples.some(sampleAccepted)) {
      run.analysis = null;
      run.verdict = failedVerdict(firstSampleError(run.rounds) || "所有样本都被拒绝。");
      if (modelGone(samples)) run.verdict.cause = "model-gone";
      const issue = protocolRejection(samples, run.api);
      if (issue) run.protocolIssue = issue;
      return;
    }
    if (!run.config.autoVerify && !force && !run.rounds.some((round) => round.verdict)) {
      run.analysis = null;
      run.verdict = null;
      return;
    }
    const judged = run.rounds.filter((round) => round.verdict);
    const scored = judged.filter((round) => round.analysis);
    if (!scored.length) {
      run.analysis = null;
      run.verdict = judged[0]?.verdict || failedVerdict(firstSampleError(run.rounds) || "没有可评分的轮次。");
      return;
    }
    if (run.rounds.length === 1) {
      run.analysis = scored[0].analysis;
      run.verdict = scored[0].verdict;
      return;
    }
    const engine = getEngine();
    try {
      const info = await engine.bank.info();
      // 没评出来的轮以 null 传进去：引擎把它们算作“与多数不一致”。
      const analyses = run.rounds.map((round) => round.analysis ?? null);
      const aggregated = typeof engine.engine.aggregateRounds === "function"
        ? await engine.engine.aggregateRounds(analyses)
        : localAggregate(analyses.filter(Boolean));
      run.analysis = aggregated ?? null;
      run.verdict = run.analysis
        ? await engine.engine.judge({ claimed: run.target.model, analysis: run.analysis, models: info?.models ?? [] })
        : failedVerdict("没有可评分的轮次。");
    } catch (error) {
      run.analysis = null;
      run.verdict = failedVerdict(`多轮聚合失败：${messageOf(error)}`);
    }
  }

  // 经 magpie 网关的检测：核对每条有效样本是不是被测的供应商 / 模型 / 账号应答的。对不上就不下结论
  // （结论改成“未能判定”，原来的结论留在 routeCheck.original 里），自动禁用也就不会因为它动手。
  async function verifyRoutes(scored) {
    if (scored.target?.route !== "gateway") return;
    const provider = state().providers.find((item) => item.id === scored.target.providerId);
    const samples = [];
    let index = 0;
    for (const round of scored.rounds) {
      for (const sample of round.samples) {
        if (sample && sampleAccepted(sample)) samples.push({ index, sample });
        index++;
      }
    }
    if (!samples.length) return;
    let addr = "";
    try {
      addr = gatewayAddr(configDir);
    } catch {
      addr = "";
    }
    let check;
    try {
      check = await checkRoutes({
        samples,
        magpieId: provider?.magpieId || scored.target.providerId,
        model: scored.target.model,
        account: scored.target.keyId?.startsWith("acct:") ? scored.target.keyHint || scored.target.keyId.slice(5) : "",
        addr,
        fetch: fetchRoute,
      });
    } catch (error) {
      log("warn", `route check failed: ${messageOf(error)}`);
      return;
    }
    scored.routeCheck = { status: check.status, checkedAt: now(), samples: check.samples, ...(check.reason ? { reason: check.reason } : {}) };
    if (check.status === "mismatch" && scored.verdict && scored.verdict.verdict !== "failed") {
      const { verdict, top, probability, claimedProbability } = scored.verdict;
      scored.routeCheck.original = { verdict, top: top?.display_name || top?.model || "", probability: probability ?? null, claimedProbability: claimedProbability ?? null };
      scored.verdict = { ...failedVerdict(check.reason.zh), reasonI18n: check.reason, cause: "route-mismatch" };
    }
  }

  // ---- 一次检测 ----
  async function settle(entry, previous) {
    const { run } = entry;
    try {
      for (;;) {
        while (entry.repeats.size) await Promise.all([...entry.repeats]);
        if (closing || entry.cancelled) break;
        const revision = entry.revision;
        const scored = { ...run, rounds: run.rounds.map((round) => ({ ...round, samples: [...round.samples], challenges: [...round.challenges] })) };
        for (const index of entry.dirty) await verifyRound(scored, scored.rounds[index]);
        await summarize(scored);
        if (scored.verdict) await verifyRoutes(scored);
        if (entry.revision !== revision || entry.cancelled) continue;
        for (const index of entry.dirty) {
          run.rounds[index].analysis = scored.rounds[index].analysis;
          run.rounds[index].verdict = scored.rounds[index].verdict;
        }
        Object.assign(run, { bank: scored.bank, analysis: scored.analysis, verdict: scored.verdict });
        if (scored.protocolIssue) run.protocolIssue = scored.protocolIssue;
        if (scored.routeCheck) run.routeCheck = scored.routeCheck;
        else delete run.routeCheck;
        break;
      }
    } catch (error) {
      run.error = messageOf(error);
      run.verdict = failedVerdict(run.error);
    } finally {
      run.status = closing ? "interrupted" : entry.cancelled ? "cancelled" : previous && !complete(run) ? previous : "done";
      run.finishedAt ??= now();
      persist(entry);
      finish(entry);
    }
    return run;
  }

  async function execute(entry) {
    const { run } = entry;
    run.status = "running";
    run.startedAt = now();
    persist(entry);
    try {
      if (!run.error) {
        const engine = getEngine();
        // 继续：已经有的轮里，没有完整回复的样本（停止时中断的、还没发出的）按原提示词重新请求，完整的直接续用。
        for (const round of run.rounds) {
          if (entry.cancelled) break;
          const missing = round.challenges.map((_, at) => at).filter((at) => (entry.sampleIndex === undefined || at === entry.sampleIndex)
            && (!round.samples[at] || round.samples[at].state === "stopped"));
          if (!missing.length) continue;
          if (run.config.parallel) await Promise.all(missing.map((at) => sampleOne(entry, round, at)));
          else for (const at of missing) if (!entry.cancelled) await sampleOne(entry, round, at);
          if (entry.cancelled) break;
          if (run.config.autoVerify) entry.dirty.add(run.rounds.indexOf(round));
        }
        for (let index = run.rounds.length; index < run.config.rounds && !entry.cancelled; index++) {
          const langs = allowedLangs(run.config);
          let challenges = index === 0 && entry.challenges ? entry.challenges.map((challenge) => ({ ...challenge })) : null;
          if (!challenges) {
            const made = await engine.engine.generateChallenges({
              sdk: engine.sdk,
              count: 3,
              lang: undefined, // 提示词语言随机（覆盖规则限定了语种时只在这些里随机）；实际语言由引擎判定后写在 challenge.lang 里
              excludeCounts: [],
              excludeLangs: langs ? PROMPT_LANGS.filter((code) => !langs.includes(code)) : [],
            });
            challenges = cleanChallenges(made);
          } else {
            // 页面上预先生成的提示词不知道各个目标的语种规则：不合规的在这里换掉。
            challenges = await fitLangs(engine, challenges, langs);
          }
          if (entry.cancelled) break;
          const round = { index, challenges, samples: challenges.map(() => null), analysis: null, verdict: null };
          run.rounds.push(round);
          delete run.seed;
          persist(entry);
          const sampleRound = async () => {
            if (entry.sampleIndex !== undefined) {
              await sampleOne(entry, round, entry.sampleIndex);
            } else if (run.config.parallel) {
              await Promise.all(challenges.map((_, at) => sampleOne(entry, round, at)));
            } else {
              for (let at = 0; at < challenges.length && !entry.cancelled; at++) {
                if (!round.samples[at]) await sampleOne(entry, round, at);
              }
            }
          };
          await sampleRound();
          if (entry.cancelled) break;
          const next = index === 0 && entry.sampleIndex === undefined ? fallbackApi(run, round) : null;
          if (next) {
            const notes = [];
            run.apiFallback = { from: run.api, to: next };
            run.api = next;
            run.client = clientFor(run.config, next, run.target.route, notes);
            const profile = profileFor(run.client, next);
            if (Array.isArray(profile?.applies) && !profile.applies.includes(next)) run.client = "standard";
            run.apiFallback.client = run.client;
            if (notes.length) run.notes = [...(run.notes || []), ...notes];
            round.samples = challenges.map(() => null);
            persist(entry);
            await sampleRound();
            if (entry.cancelled) break;
          }
          if (run.config.autoVerify) entry.dirty.add(index);
        }
      }
    } catch (error) {
      run.error = messageOf(error);
    }
    return settle(entry);
  }

  // ---- 对外 ----
  function getRun(id) {
    return live.get(id)?.run || store.getRun(id);
  }

  function cancel(id) {
    const entry = live.get(id);
    if (!entry) {
      const run = store.getRun(id);
      if (!run) throw fail(404, "run not found");
      return run;
    }
    entry.cancelled = true;
    const queued = queue.indexOf(entry);
    if (queued >= 0) {
      queue.splice(queued, 1);
      entry.run.status = "cancelled";
      entry.run.finishedAt = now();
      persist(entry);
      finish(entry);
      return entry.run;
    }
    for (const controller of entry.controllers) {
      try {
        controller.abort();
      } catch {
        // 已经结束的请求。
      }
    }
    return entry.run;
  }

  // 继续一次被停止的检测：完整的样本留着，其余的重新请求，然后照常评分、判定。
  function resume(id) {
    if (closing) throw fail(503, "the service is shutting down");
    if (live.has(id)) throw fail(409, "the run is still active");
    const run = store.getRun(id);
    if (!run) throw fail(404, "run not found");
    if (run.status !== "cancelled") throw fail(409, "only a stopped run can be resumed");
    for (const round of run.rounds || []) {
      round.samples = round.samples.map((sample) => (sample && sample.state !== "stopped" ? sample : null));
      round.analysis = null;
      round.verdict = null;
    }
    run.status = "queued";
    run.analysis = null;
    run.verdict = null;
    delete run.finishedAt;
    delete run.protocolIssue;
    const entry = { ...newEntry(run), challenges: run.seed || null, sampleIndex: Number.isInteger(run.sampleIndex) ? run.sampleIndex : undefined };
    live.set(run.id, entry);
    queue.push(entry);
    persist(entry);
    pump();
    return run;
  }

  const complete = (run) => run.rounds.length >= run.config.rounds
    && run.rounds.every((round) => round.samples.every((sample) => sample && TERMINAL.has(sample.state)));

  // 重取一条样本（可换提示词，另外两条不动），然后重新评分。立即返回进行中的 Run，进度走事件；done 在结束时兑现。
  function resample(id, roundIndex, index, challenge) {
    if (closing) throw fail(503, "the service is shutting down");
    const activeEntry = live.get(id);
    const run = activeEntry?.run ?? store.getRun(id);
    if (!run) throw fail(404, "run not found");
    if (activeEntry && (!activeEntry.repeats || activeEntry.cancelled || run.status === "queued")) throw fail(409, "本次检测正在切换状态，请稍后提交。");
    const round = (run.rounds || []).find((item) => item.index === Number(roundIndex)) ?? run.rounds?.[Number(roundIndex)];
    if (!round) throw fail(400, "round not found");
    const at = Number(index);
    if (!Number.isInteger(at) || at < 0 || at >= round.challenges.length) throw fail(400, "sample index out of range");
    if (round.samples[at] && !TERMINAL.has(round.samples[at].state)) throw fail(409, "这条样本正在处理中。");
    if (challenge !== undefined && challenge !== null) round.challenges[at] = cleanChallenge(challenge, at);
    const langs = allowedLangs(run.config);
    const previous = run.status;
    const entry = activeEntry ?? newEntry(run);
    live.set(id, entry);
    entry.revision++;
    if (run.config.autoVerify || round.analysis || round.verdict) entry.dirty.add(run.rounds.indexOf(round));
    round.analysis = round.verdict = run.analysis = run.verdict = null;
    run.status = "running";
    delete run.error;
    delete run.protocolIssue;
    // 换上来的提示词不在规则允许的语种里时，先换成允许的语种再取样。
    const fit = langs && !langs.includes(langOf(round.challenges[at]))
      ? (async () => {
        const others = round.challenges.filter((_, slot) => slot !== at);
        const made = await getEngine().engine.generateChallenges({ sdk: getEngine().sdk, count: 1, lang: undefined,
          excludeCounts: others.map((item) => item.expected_count), excludeLangs: PROMPT_LANGS.filter((code) => !langs.includes(code)) });
        round.challenges[at] = cleanChallenge(made[0], at);
        persist(entry);
      })()
      : Promise.resolve();
    const task = fit.catch(() => {}).then(() => sampleOne(entry, round, at)).finally(() => entry.repeats.delete(task));
    entry.repeats.add(task);
    persist(entry);
    const done = activeEntry ? task : settle(entry, previous);
    return { run, done };
  }

  // 重新评分全部轮次（关了自动验证时用，或参考库更新后复算）。
  async function verify(id) {
    if (live.has(id)) throw fail(409, "the run is still active");
    const run = store.getRun(id);
    if (!run) throw fail(404, "run not found");
    if (!run.rounds?.length) throw fail(400, "the run has no samples to score");
    const entry = { run, controllers: new Set(), cancelled: false, timer: null, lastEmit: 0 };
    live.set(id, entry);
    try {
      for (const round of run.rounds) await verifyRound(run, round);
      await summarize(run, true);
      persist(entry);
    } finally {
      live.delete(id);
    }
    return run;
  }

  function remove(ids) {
    const idle = ids.filter((id) => !live.has(id));
    const gone = store.deleteRuns(idle);
    for (const id of gone) emit("row", { id, deleted: true });
    return gone.length;
  }

  return {
    // 能力实测复用：按检测的规则定出协议、客户端预设、密钥（不建检测记录）。
    plan: ({ target, preset, config }) => buildRun({ target, preset, config, origin: "caps" }),
    profileFor,
    createRuns,
    getRun,
    cancel,
    resume,
    resample,
    verify,
    remove,
    pump,
    activeRuns: () => [...live.values()].map((entry) => entry.run),
    isActive: (id) => live.has(id),
    scheduleBusy: (scheduleId) => [...live.values()].some((entry) => entry.run.scheduleId === scheduleId),
    batchBusy: (batchId) => [...live.values()].some((entry) => entry.run.batchId === batchId),
    onSettled: (callback) => {
      settled.add(callback);
      return () => settled.delete(callback);
    },
    // 服务关闭：停掉在途请求，把没跑完的标成中断并落盘；之后任何回调都不再写盘。
    close() {
      for (const entry of live.values()) {
        entry.cancelled = true;
        if (entry.timer) clearTimeout(entry.timer);
        const { run } = entry;
        run.status = "interrupted";
        run.finishedAt = run.finishedAt ?? now();
        for (const round of run.rounds) {
          round.samples = round.samples.map((sample) => (
            sample && !TERMINAL.has(sample.state) ? { ...sample, state: "stopped", error: sample.error || "interrupted: the service stopped before this sample finished" } : sample
          ));
        }
        try {
          store.saveRun(run);
        } catch (error) {
          log("error", `saving run ${run.id} on close failed: ${messageOf(error)}`);
        }
      }
      closing = true;
      for (const entry of live.values()) {
        for (const controller of entry.controllers) {
          try {
            controller.abort();
          } catch {
            // 已经结束的请求。
          }
        }
      }
      queue.length = 0;
    },
  };
}
