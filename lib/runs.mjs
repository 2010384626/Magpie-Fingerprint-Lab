// 检测的执行：建 Run、排队、逐轮取样、评分、判定、取消、重取单条样本。
// 取样和评分全交给引擎（lib/engine），这里只管编排和落盘。
// Run 里永远不放密钥：目标在发请求的那一刻才解析，结果回来先抹掉敏感串再存。

import { resolveConfig } from "./presets.mjs";
import { modelKey } from "./engine/verdict.mjs";
import { HttpError, PROVIDER_OFF_NOTE, describeSkipped, expandGroup, isHiddenProvider, redactDeep, resolveApi, resolveTarget } from "./providers.mjs";
import { newId, rowOf, sampleAccepted } from "./store.mjs";

const RUN_EVENT_GAP_MS = 150;
const ORIGINS = new Set(["manual", "schedule", "checkup"]);
const TERMINAL = new Set(["done", "capped", "rejected", "stopped"]);
const MATCH_CLIENT = { messages: "claude-code", responses: "codex", chat_completions: "standard" };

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
  const name = { responses: "responses", messages: "messages", chat_completions: "chat[ /_]completions" }[api];
  if (!name) return null;
  const endpoint = `(?:/v1/)?${name}(?: (?:api|endpoint|protocol))?`;
  const explicit = new RegExp(`\\b(?:unsupported (?:api|endpoint|protocol)[: ]+|(?:does not support|unknown endpoint:|cannot post) (?:the )?)${endpoint}\\b|${endpoint} (?:is |are )?(?:not supported|unsupported)\\b`, "i");
  return samples.every((sample) => sample.state === "rejected" && [400, 404, 405, 422, 501].includes(sample.httpStatus) && explicit.test(sample.error))
    ? { stage: "upstream", api } : null;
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

export function createRunner({ store, getEngine, emit, log = () => {}, now = Date.now, configDir }) {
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
  const STANDARD = { id: "standard", name: "Standard API", builtin: true, applies: ["messages", "responses", "chat_completions"], headers: {}, removeHeaders: [], query: {}, body: { lite: {}, full: {} } };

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
    if (route === "direct") {
      const key = target.keyId ? provider.keys.find((item) => item.id === target.keyId) : provider.keys.find((item) => !item.off);
      if (target.keyId && !key) run.error = `the selected key of ${provider.name} no longer exists`;
      if (key) {
        run.target.keyId = key.id;
        run.target.keyHint = key.hint;
      }
    }
    try {
      run.api = resolveApi(provider, model, final.api);
      run.client = clientFor(final, run.api, route, notes);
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

  async function createRuns({ targets, presetId, config, challenges, sampleIndex, origin = "manual", scheduleId } = {}) {
    if (closing) throw fail(503, "the service is shutting down");
    if (!Array.isArray(targets) || !targets.length) throw fail(400, "targets must be a non-empty array");
    if (targets.length > 500) throw fail(400, "too many targets in one request (max 500)");
    if (!ORIGINS.has(origin)) throw fail(400, "origin must be manual, schedule or checkup");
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
    for (const run of runs) {
      const entry = { ...newEntry(run), challenges: given, sampleIndex };
      if (sampleIndex !== undefined) run.config = { ...run.config, rounds: 1 };
      live.set(run.id, entry);
      queue.push(entry);
      persist(entry);
    }
    store.prune().forEach((id) => emit("row", { id, deleted: true }));
    pump();
    return { batchId, runs, skipped };
  }

  // ---- 队列 ----
  function pump() {
    while (!closing && active < state().settings.concurrency && queue.length) {
      const entry = queue.shift();
      active++;
      execute(entry)
        .catch((error) => log("error", `run ${entry.run.id} crashed: ${messageOf(error)}`))
        .then(() => {
          active--;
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
    const startedAt = now();
    const sample = { state: "waiting", text: "", rawText: "", count: 0, expectedCount: challenge.expected_count, startedAt, error: null };
    round.samples[index] = sample;
    touch(entry);
    const controller = new AbortController();
    entry.controllers.add(controller);
    let secrets = [];
    let result;
    try {
      if (entry.cancelled) throw Object.assign(new Error("cancelled before dispatch"), { stopped: true });
      const provider = state().providers.find((item) => item.id === run.target.providerId);
      if (!provider) throw new Error(isHiddenProvider(state(), run.target.providerId) ? PROVIDER_OFF_NOTE : "the provider no longer exists");
      const target = resolveTarget({ provider, model: run.target.model, api: run.api, keyId: run.target.keyId, configDir, store });
      secrets = target.secrets;
      const engine = getEngine();
      const config = run.config;
      result = await engine.engine.sampleOnce({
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
        if (entry.revision !== revision || entry.cancelled) continue;
        for (const index of entry.dirty) {
          run.rounds[index].analysis = scored.rounds[index].analysis;
          run.rounds[index].verdict = scored.rounds[index].verdict;
        }
        Object.assign(run, { bank: scored.bank, analysis: scored.analysis, verdict: scored.verdict });
        if (scored.protocolIssue) run.protocolIssue = scored.protocolIssue;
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
        for (let index = run.rounds.length; index < run.config.rounds && !entry.cancelled; index++) {
          let challenges = index === 0 && entry.challenges ? entry.challenges.map((challenge) => ({ ...challenge })) : null;
          if (!challenges) {
            const made = await engine.engine.generateChallenges({
              sdk: engine.sdk,
              count: 3,
              lang: undefined, // 提示词语言永远随机；每条提示词实际的语言由引擎判定后写在 challenge.lang 里
              excludeCounts: [],
            });
            challenges = cleanChallenges(made);
          }
          if (entry.cancelled) break;
          const round = { index, challenges, samples: challenges.map(() => null), analysis: null, verdict: null };
          run.rounds.push(round);
          persist(entry);
          if (entry.sampleIndex !== undefined) {
            await sampleOne(entry, round, entry.sampleIndex);
          } else if (run.config.parallel) {
            await Promise.all(challenges.map((_, at) => sampleOne(entry, round, at)));
          } else {
            for (let at = 0; at < challenges.length && !entry.cancelled; at++) {
              if (!round.samples[at]) await sampleOne(entry, round, at);
            }
          }
          if (entry.cancelled) break;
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
    const previous = run.status;
    const entry = activeEntry ?? newEntry(run);
    live.set(id, entry);
    entry.revision++;
    if (run.config.autoVerify || round.analysis || round.verdict) entry.dirty.add(run.rounds.indexOf(round));
    round.analysis = round.verdict = run.analysis = run.verdict = null;
    run.status = "running";
    delete run.error;
    delete run.protocolIssue;
    const task = sampleOne(entry, round, at).finally(() => entry.repeats.delete(task));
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
    createRuns,
    getRun,
    cancel,
    resample,
    verify,
    remove,
    pump,
    activeRuns: () => [...live.values()].map((entry) => entry.run),
    isActive: (id) => live.has(id),
    scheduleBusy: (scheduleId) => [...live.values()].some((entry) => entry.run.scheduleId === scheduleId),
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
