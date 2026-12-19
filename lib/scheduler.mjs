// 定时检测：30 秒一拍，看哪些定时任务到点了。
// 判定全是纯函数（isDue / inActiveHours / computeNextRunAt），时钟和随机数可注入，方便测试。

import { HttpError, describeSkipped, isHiddenProvider } from "./providers.mjs";
import { newId } from "./store.mjs";

export const TICK_MS = 30 * 1000;
const fail = (status, message) => new HttpError(status, message);

// activeHours = [start, end)，本地时间的整点；start > end 表示跨夜（如 [22, 6]）；相等或缺省 = 全天。
import { SCHEDULABLE as CAP_SCHEDULABLE } from "./caps/tests.mjs";

export function inActiveHours(hours, at) {
  if (!Array.isArray(hours) || hours.length !== 2) return true;
  const [start, end] = hours.map(Number);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start === end) return true;
  const hour = new Date(at).getHours();
  return start < end ? hour >= start && hour < end : hour >= start || hour < end;
}

export function startOfLocalDay(at) {
  const day = new Date(at);
  day.setHours(0, 0, 0, 0);
  return day.getTime();
}

// 下一次 = 现在 + everyMinutes × (1 ± jitterPct%)，抖动均匀随机。
export function computeNextRunAt(schedule, at, random = Math.random) {
  const every = Math.max(1, Number(schedule.everyMinutes) || 60) * 60000;
  const jitter = Math.min(50, Math.max(0, Number(schedule.jitterPct) || 0)) / 100;
  return Math.round(at + every * (1 + (random() * 2 - 1) * jitter));
}

// 今天（本地日）这个定时任务已经发起了几批。按批次算，不按条数：一批可能含很多模型。
export function firedToday(rows, scheduleId, at) {
  const since = startOfLocalDay(at);
  const batches = new Set();
  for (const row of rows) {
    if (row.scheduleId !== scheduleId || row.origin !== "schedule" || !(row.createdAt >= since)) continue;
    batches.add(row.batchId || row.id);
  }
  return batches.size;
}

// 该不该现在跑。返回 { due, reason }，reason ∈ disabled | not-yet | busy | outside-hours | daily-max | ok。
export function isDue(schedule, { now, firedToday: fired = 0, busy = false }) {
  if (!schedule?.enabled) return { due: false, reason: "disabled" };
  if (!(typeof schedule.nextRunAt === "number") || now < schedule.nextRunAt) return { due: false, reason: "not-yet" };
  if (busy) return { due: false, reason: "busy" };
  if (!inActiveHours(schedule.activeHours, now)) return { due: false, reason: "outside-hours" };
  const max = Number(schedule.dailyMax) || 0;
  if (max > 0 && fired >= max) return { due: false, reason: "daily-max" };
  return { due: true, reason: "ok" };
}

// '*' → 该供应商的全部模型。
export function expandTargets(targets, providers) {
  const out = [];
  const seen = new Set();
  for (const target of targets || []) {
    const provider = providers.find((item) => item.id === target.providerId);
    if (!provider) continue;
    const models = target.model === "*" ? provider.models.map((model) => model.id) : [target.model];
    for (const model of models) {
      const key = `${provider.id}\u0000${model}\u0000${target.keyId || ""}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ providerId: provider.id, model, ...(target.keyId ? { keyId: target.keyId } : {}) });
    }
  }
  return out;
}

// 定时任务的目标 → 这一次要交给检测的目标 + 跳过的。到点时才展开：供应商的模型表、分组的成员变了都能跟上。
// 分组目标原样交下去（由检测那边按成员展开）；供应商在 magpie 里停用了、或已经不存在的目标跳过并说明原因。
export function planTargets(targets, state) {
  const out = [];
  const skipped = [];
  for (const target of targets || []) {
    if (target?.groupId) {
      if ((state.groups || []).some((group) => group.id === target.groupId)) out.push({ groupId: target.groupId, ...(target.includeOff ? { includeOff: true } : {}) });
      else skipped.push({ groupId: target.groupId, reason: "group-unknown" });
      continue;
    }
    if (!state.providers.some((provider) => provider.id === target?.providerId)) {
      skipped.push({ providerId: target?.providerId, model: target?.model, reason: isHiddenProvider(state, target?.providerId) ? "provider-off" : "provider-unknown" });
      continue;
    }
    // 点名的模型已不在供应商的模型表里（下线了）：跳过，不再空跑。模型表为空的供应商照测。
    const provider = state.providers.find((item) => item.id === target.providerId);
    if (target.model !== "*" && provider.models?.length && !provider.models.some((model) => model.id === target.model)) {
      skipped.push({ providerId: target.providerId, model: target.model, reason: "model-delisted" });
      continue;
    }
    out.push(...expandTargets([target], state.providers));
  }
  // 同一个目标在列表里出现两次只测一次。
  const seen = new Set();
  const unique = out.filter((target) => {
    const key = target.groupId ? `g\u0000${target.groupId}\u0000${target.includeOff ? 1 : 0}` : `p\u0000${target.providerId}\u0000${target.model}\u0000${target.keyId || ""}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return { targets: unique, skipped };
}

// lastStatus：running / ok / bad / failed / cancelled；有跳过的成员或目标时后面跟 "; 跳过 N 个：…"。
export const withSkipped = (status, skipped) => (skipped?.length ? `${status}; 跳过 ${skipped.length} 个：${describeSkipped(skipped)}` : status);

function cleanTargets(input) {
  if (!Array.isArray(input) || !input.length) throw fail(400, "targets must be a non-empty array");
  if (input.length > 200) throw fail(400, "too many targets");
  return input.map((target, index) => {
    if (target && typeof target.groupId === "string" && target.groupId) {
      return { groupId: target.groupId.slice(0, 200), ...(target.includeOff === true ? { includeOff: true } : {}) };
    }
    if (!target || typeof target.providerId !== "string" || !target.providerId || typeof target.model !== "string" || !target.model) {
      throw fail(400, `target ${index + 1} needs providerId and model, or groupId`);
    }
    return { providerId: target.providerId, model: target.model, ...(typeof target.keyId === "string" && target.keyId ? { keyId: target.keyId } : {}) };
  });
}

function cleanCapOptions(input) {
  const options = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  const ids = (list) => (Array.isArray(list) ? list.filter((id) => typeof id === "string" && id).slice(0, 50) : []);
  const maxTokens = Number(options.maxTokens);
  return {
    ...(Number.isInteger(maxTokens) && maxTokens >= 256 && maxTokens <= 1000000 ? { maxTokens } : {}),
    questions: ids(options.questions),
    prompts: ids(options.prompts),
  };
}

// 校验并合并一份定时任务（新建时 existing 为空）。
export function normalizeSchedule(body, existing, { now, random = Math.random }) {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw fail(400, "a JSON object is required");
  const schedule = existing ? { ...existing } : { id: newId("sch"), name: "", enabled: true, targets: [], presetId: "", everyMinutes: 360, jitterPct: 10, dailyMax: 0 };
  if (body.name !== undefined) schedule.name = String(body.name || "").trim().slice(0, 120);
  if (!schedule.name) schedule.name = "定时检测";
  if (body.targets !== undefined) schedule.targets = cleanTargets(body.targets);
  if (!schedule.targets.length) throw fail(400, "targets must be a non-empty array");
  if (body.presetId !== undefined) schedule.presetId = typeof body.presetId === "string" ? body.presetId : "";
  // 种类：detect = 指纹检测（默认）；caps = 能力实测（只能挑可以定时的测试项，目标只能是供应商 + 模型）。
  if (body.kind !== undefined) schedule.kind = body.kind === "caps" ? "caps" : "detect";
  if (schedule.kind === "caps") {
    if (body.capTests !== undefined) schedule.capTests = [...new Set(Array.isArray(body.capTests) ? body.capTests : [])].filter((id) => CAP_SCHEDULABLE.includes(id));
    if (!schedule.capTests?.length) throw fail(400, "pick at least one test for a capability schedule");
    if (body.capOptions !== undefined) schedule.capOptions = cleanCapOptions(body.capOptions);
    if (schedule.targets.some((target) => target.groupId)) throw fail(400, "capability schedules take providers and models, not routing groups");
  } else {
    delete schedule.kind;
    delete schedule.capTests;
    delete schedule.capOptions;
  }
  if (body.everyMinutes !== undefined) {
    const minutes = Number(body.everyMinutes);
    if (!Number.isFinite(minutes) || minutes < 5 || minutes > 60 * 24 * 30) throw fail(400, "everyMinutes must be between 5 and 43200");
    schedule.everyMinutes = Math.round(minutes);
  }
  if (body.jitterPct !== undefined) {
    const jitter = Number(body.jitterPct);
    if (!Number.isFinite(jitter) || jitter < 0 || jitter > 50) throw fail(400, "jitterPct must be between 0 and 50");
    schedule.jitterPct = jitter;
  }
  if (body.activeHours !== undefined) {
    if (body.activeHours === null) delete schedule.activeHours;
    else {
      const hours = Array.isArray(body.activeHours) ? body.activeHours.map(Number) : [];
      if (hours.length !== 2 || hours.some((hour) => !Number.isInteger(hour) || hour < 0 || hour > 24)) throw fail(400, "activeHours must be [start, end] with whole hours 0-24");
      schedule.activeHours = hours;
    }
  }
  if (body.dailyMax !== undefined) {
    const max = Number(body.dailyMax);
    if (!Number.isInteger(max) || max < 0 || max > 10000) throw fail(400, "dailyMax must be a whole number (0 = no limit)");
    schedule.dailyMax = max;
  }
  const wasEnabled = Boolean(existing?.enabled);
  if (body.enabled !== undefined) schedule.enabled = Boolean(body.enabled);
  const timingChanged = body.everyMinutes !== undefined || body.jitterPct !== undefined;
  // 新建、重新启用、改了间隔：重算下一次。
  if (schedule.enabled && (!existing || !wasEnabled || timingChanged || typeof schedule.nextRunAt !== "number")) {
    schedule.nextRunAt = computeNextRunAt(schedule, now, random);
  }
  if (!schedule.enabled) delete schedule.nextRunAt;
  return schedule;
}

export function createScheduler({ store, runs, caps = null, emit, log = () => {}, now = Date.now, random = Math.random, tickMs = TICK_MS }) {
  let timer = null;
  const state = () => store.state;
  const changed = (schedule) => {
    store.save();
    emit("schedule", { schedule, schedules: state().schedules });
  };

  async function fire(schedule, { manual = false } = {}) {
    const at = now();
    const plan = planTargets(schedule.targets, state());
    schedule.lastRunAt = at;
    if (!manual || schedule.enabled) schedule.nextRunAt = computeNextRunAt(schedule, at, random);
    const remember = (skipped) => {
      if (skipped.length) schedule.lastSkipped = skipped;
      else delete schedule.lastSkipped;
    };
    if (!plan.targets.length) {
      remember(plan.skipped);
      schedule.lastStatus = plan.skipped.length ? `error: 没有可检测的目标：${describeSkipped(plan.skipped)}` : "error: no targets (the provider has no models)";
      changed(schedule);
      return { batchId: null, runs: [], skipped: plan.skipped };
    }
    if (schedule.kind === "caps") return fireCaps(schedule, plan, remember);
    try {
      const presetId = state().presets.some((preset) => preset.id === schedule.presetId) ? schedule.presetId : undefined;
      const result = await runs.createRuns({ targets: plan.targets, presetId, origin: "schedule", scheduleId: schedule.id });
      const skipped = [...plan.skipped, ...(result.skipped || [])];
      remember(skipped);
      schedule.lastStatus = withSkipped("running", skipped);
      changed(schedule);
      return { ...result, skipped };
    } catch (error) {
      remember(plan.skipped);
      schedule.lastStatus = `error: ${error?.message || error}`;
      changed(schedule);
      // 分组的成员全都跑不了（400）不是故障：到点的那一拍记下原因就行；手动“立即执行”照样把错误报给调用方。
      if (!manual && error?.status === 400) return { batchId: null, runs: [], skipped: plan.skipped };
      throw error;
    }
  }

  // 能力实测：每个目标排一条实测，同一批共用 batchId。
  function fireCaps(schedule, plan, remember) {
    if (!caps) throw fail(503, "capability tests are not available");
    const presetId = state().presets.some((preset) => preset.id === schedule.presetId) ? schedule.presetId : undefined;
    const batchId = newId("cb");
    const started = [];
    const skipped = [...plan.skipped];
    for (const target of plan.targets) {
      try {
        started.push(caps.create({ ...target, presetId, tests: schedule.capTests, options: schedule.capOptions || {}, origin: "schedule", scheduleId: schedule.id, batchId }));
      } catch (error) {
        skipped.push({ providerId: target.providerId, model: target.model, reason: "error", detail: String(error?.message || error) });
      }
    }
    remember(skipped);
    schedule.lastStatus = started.length ? withSkipped("running", skipped) : `error: ${skipped[0]?.detail || "no targets"}`;
    changed(schedule);
    return { batchId, caps: started.map((run) => run.id), runs: [], skipped };
  }
  const capVerdicts = new Map(); // scheduleId → [word]
  const unsubscribeCaps = caps?.onSettled((run) => {
    if (!run.scheduleId) return;
    const schedule = state().schedules.find((item) => item.id === run.scheduleId);
    if (!schedule) return;
    const words = capVerdicts.get(schedule.id) || [];
    const statuses = run.tests.map((test) => test.status);
    words.push(run.status !== "done" ? (run.status === "stopped" || run.status === "interrupted" ? "cancelled" : "failed")
      : statuses.includes("fail") ? "bad" : statuses.every((status) => status === "error" || status === "skipped") ? "failed" : "ok");
    capVerdicts.set(schedule.id, words);
    if (caps.busy(schedule.id)) return;
    capVerdicts.delete(schedule.id);
    const word = words.includes("bad") ? "bad" : words.every((w) => w === "failed") ? "failed" : words.every((w) => w === "cancelled") ? "cancelled" : "ok";
    schedule.lastStatus = withSkipped(word, schedule.lastSkipped);
    changed(schedule);
  }) || (() => {});
  const busyOf = (schedule) => (schedule.kind === "caps" ? Boolean(caps?.busy(schedule.id)) : runs.scheduleBusy(schedule.id));
  const firedOf = (schedule, at) => (schedule.kind === "caps" ? firedToday(caps?.list() || [], schedule.id, at) : firedToday(store.rows(), schedule.id, at));

  // 一批跑完：把结论记在定时任务上。
  const settledBatches = new Map(); // scheduleId → [verdict]
  const unsubscribe = runs.onSettled((run) => {
    if (!run.scheduleId) return;
    const schedule = state().schedules.find((item) => item.id === run.scheduleId);
    if (!schedule) return;
    const verdicts = settledBatches.get(schedule.id) || [];
    verdicts.push(run.status === "done" ? (run.verdict?.cause === "model-gone" ? "model-gone" : run.verdict?.verdict || "unverified") : run.status);
    settledBatches.set(schedule.id, verdicts);
    if (runs.scheduleBusy(schedule.id)) return;
    settledBatches.delete(schedule.id);
    // 上游说模型不存在（疑似下线）的不算异常：单独记成 gone；全是这种时状态就是 gone。
    const gone = verdicts.filter((verdict) => verdict === "model-gone").length;
    const rest = verdicts.filter((verdict) => verdict !== "model-gone");
    const bad = rest.filter((verdict) => verdict === "mismatch" || verdict === "family").length;
    const failed = rest.filter((verdict) => verdict === "failed").length;
    const word = !rest.length ? "gone" : bad ? "bad" : failed === rest.length ? "failed" : rest.every((verdict) => verdict === "cancelled" || verdict === "interrupted") ? "cancelled" : "ok";
    if (gone) schedule.lastGone = gone;
    else delete schedule.lastGone;
    schedule.lastStatus = withSkipped(word, schedule.lastSkipped);
    changed(schedule);
  });

  async function tick() {
    const at = now();
    for (const schedule of [...state().schedules]) {
      try {
        const verdict = isDue(schedule, {
          now: at,
          firedToday: firedOf(schedule, at),
          busy: busyOf(schedule),
        });
        if (verdict.due) await fire(schedule);
      } catch (error) {
        log("error", `schedule ${schedule.name || schedule.id} failed to start: ${error?.message || error}`);
      }
    }
  }

  return {
    tick,
    start() {
      if (timer) return;
      timer = setInterval(() => {
        tick().catch((error) => log("error", `scheduler tick failed: ${error?.message || error}`));
      }, tickMs);
      timer.unref?.();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
      unsubscribe();
      unsubscribeCaps();
    },
    // 立即执行一次，不看时段和每日上限；上一批还在跑时拒绝。
    async runNow(id) {
      const schedule = state().schedules.find((item) => item.id === id);
      if (!schedule) throw fail(404, "schedule not found");
      if (busyOf(schedule)) throw fail(409, "the previous batch of this schedule is still running");
      return fire(schedule, { manual: true });
    },
  };
}
