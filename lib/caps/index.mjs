// 能力实测：排队执行、存档（<dataDir>/caps.json）、画作文件（只存一份，在设置里的“绘图输出目录”，空 = 下载文件夹）、接口。

import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { HttpError, describeSkipped, expandGroup, redactDeep, resolveTarget } from "../providers.mjs";
import { proxyChoice } from "../engine/sample-transport.mjs";
import { newId } from "../store.mjs";
import { BUILTIN_PROMPTS, BUILTIN_QUESTIONS, RUNNERS, SCHEDULABLE, TEST_COST, TEST_IDS } from "./tests.mjs";
import { repairCaps, seedBuiltins } from "./bank.mjs";
import { defaultExportDir } from "../exportfile.mjs";

export { BUILTIN_PROMPTS, BUILTIN_QUESTIONS, SCHEDULABLE, TEST_COST, TEST_IDS } from "./tests.mjs";
export { MATCH_KINDS, repairCaps } from "./bank.mjs";

const KEEP = 300;
const fail = (status, message) => new HttpError(status, message);
const messageOf = (error) => (error instanceof Error ? error.message : String(error ?? ""));
const ART_ID = /^[A-Za-z0-9_-]{16,40}$/;

const slug = (value) => String(value || "").replace(/[\\/:*?"<>|\s]+/g, "_").replace(/^[._]+/, "").slice(0, 60) || "x";
const stamp = (at) => {
  const date = new Date(at);
  const pad = (n) => String(n).padStart(2, "0");
  return { day: `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`, time: `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}` };
};

export function summaryOf(run) {
  return {
    id: run.id,
    createdAt: run.createdAt,
    finishedAt: run.finishedAt ?? null,
    status: run.status,
    origin: run.origin,
    scheduleId: run.scheduleId ?? null,
    batchId: run.batchId ?? null,
    target: run.target,
    group: run.group ?? null,
    api: run.api,
    client: run.client,
    presetName: run.presetName ?? "",
    error: run.error ?? null,
    current: run.current ?? null,
    tests: run.tests.map((test) => ({ id: test.id, status: test.status })),
  };
}

export function createCaps({ store, runner, getEngine, emit = () => {}, log = () => {}, now = Date.now, configDir }) {
  const state = () => store.state;
  const dataDir = store.dataDir;
  const file = join(dataDir, "caps.json");
  const artDir = join(dataDir, "caps-art"); // 旧版的画作目录：启动时搬到绘图输出目录
  const outDir = () => state().settings.artDir || defaultExportDir();
  let runs = [];
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    runs = Array.isArray(parsed?.runs) ? parsed.runs.filter((run) => run && typeof run.id === "string") : [];
  } catch {
    runs = [];
  }
  // 上次没跑完的：标成中断。
  for (const run of runs) {
    if (run.status === "queued" || run.status === "running") {
      run.status = "interrupted";
      run.finishedAt = run.finishedAt ?? now();
      for (const test of run.tests || []) if (test.status === "queued" || test.status === "running") test.status = "skipped";
    }
  }

  let saveTimer = null;
  let closed = false;
  const writeNow = () => {
    saveTimer = null;
    if (store.readonly || closed) return;
    try {
      mkdirSync(dataDir, { recursive: true });
      const temp = `${file}.${process.pid}.tmp`;
      writeFileSync(temp, JSON.stringify({ runs }), "utf8");
      renameSync(temp, file);
    } catch (error) {
      log("error", `saving caps.json failed: ${messageOf(error)}`);
    }
  };
  const save = (soon = false) => {
    if (soon) {
      if (saveTimer) clearTimeout(saveTimer);
      writeNow();
      return;
    }
    if (saveTimer) return;
    saveTimer = setTimeout(writeNow, 800);
    saveTimer.unref?.();
  };

  const touchTimers = new Map();
  const touch = (run) => {
    if (touchTimers.has(run.id)) return;
    const timer = setTimeout(() => {
      touchTimers.delete(run.id);
      emit("caps", { run: summaryOf(run) });
    }, 250);
    timer.unref?.();
    touchTimers.set(run.id, timer);
  };

  function prune() {
    if (runs.length <= KEEP) return;
    const gone = runs.splice(KEEP);
    for (const run of gone) for (const item of artItemsOf(run)) dropArtFile(item);
  }
  const artItemsOf = (run) => (run.tests || []).flatMap((test) => (test.result?.items || []).filter((item) => item && item.artId));
  const artIdsOf = (run) => artItemsOf(run).map((item) => item.artId);
  const legacyFile = (artId) => join(artDir, `${artId}.html`);
  // 画作文件在哪：记录里的路径；旧数据还没搬走的在旧目录。
  const fileOf = (item) => (item.file && existsSync(item.file) ? item.file : existsSync(legacyFile(item.artId)) ? legacyFile(item.artId) : null);
  const dropArtFile = (item) => {
    if (item.file) rmSync(item.file, { force: true });
    rmSync(legacyFile(item.artId), { force: true });
  };
  // 移动文件（跨盘时复制再删）。
  const moveFile = (from, to) => {
    mkdirSync(dirname(to), { recursive: true });
    try {
      renameSync(from, to);
    } catch {
      copyFileSync(from, to);
      rmSync(from, { force: true });
    }
  };
  // 不覆盖已有文件：重名时加 -2、-3…
  const freeName = (path) => {
    if (!existsSync(path)) return path;
    const base = path.replace(/\.html$/, "");
    for (let n = 2; n < 1000; n++) if (!existsSync(`${base}-${n}.html`)) return `${base}-${n}.html`;
    return `${base}-${randomBytes(3).toString("hex")}.html`;
  };
  const artPath = (dir, run, promptName, at) => {
    const when = stamp(at);
    return join(dir, `fingerprint-lab-${when.day}`, `${slug(run.target.providerName || run.target.providerId)}-${slug(run.target.model)}-${slug(promptName)}-${when.time}.html`);
  };

  // 题库就是存下来的那份列表（内置条目第一次见到时放进去，之后可改、可删、可排序）。
  const builtinText = new Map([...BUILTIN_PROMPTS, ...BUILTIN_QUESTIONS].map((item) => [item.id, JSON.stringify(item)]));
  const bank = () => {
    if (!state().caps) state().caps = { prompts: [], questions: [] };
    if (seedBuiltins(state().caps, BUILTIN_PROMPTS, BUILTIN_QUESTIONS) && !store.readonly) store.save();
    const { prompts, questions } = state().caps;
    return { prompts, questions };
  };

  // 画作只存一份：绘图输出目录（空 = 下载文件夹）下按日期分文件夹，记录里记下路径，预览和画廊都从这里读。
  // 输出目录写不进去时退回插件数据目录，免得画丢了。
  function saveArt(run) {
    return ({ html, prompt }) => {
      const artId = randomBytes(15).toString("base64url");
      try {
        const file = freeName(artPath(outDir(), run, prompt.name, now()));
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, html, "utf8");
        return { artId, file };
      } catch (error) {
        log("warn", `saving a drawing to ${outDir()} failed, kept it in the plugin data folder: ${messageOf(error)}`);
        mkdirSync(artDir, { recursive: true });
        writeFileSync(legacyFile(artId), html, "utf8");
        return { artId, file: null };
      }
    };
  }

  // 绘图输出目录改了：把已有的画作连同日期文件夹一起搬过去。返回搬了几幅。
  function relocate(nextDir) {
    const dir = nextDir || defaultExportDir();
    let moved = 0;
    let failed = 0;
    for (const run of runs) {
      for (const item of artItemsOf(run)) {
        const from = fileOf(item);
        if (!from) continue;
        const target = from === legacyFile(item.artId)
          ? artPath(dir, run, item.name || "art", run.createdAt)
          : join(dir, basename(dirname(from)), basename(from));
        if (resolve(target) === resolve(from)) continue;
        try {
          const to = freeName(target);
          moveFile(from, to);
          item.file = to;
          moved++;
          // 搬空了的日期文件夹顺手删掉（只删我们自己建的 fingerprint-lab-日期）。
          const folder = dirname(from);
          if (/^fingerprint-lab-\d{4}-\d{2}-\d{2}$/.test(basename(folder))) {
            try {
              if (!readdirSync(folder).length) rmdirSync(folder);
            } catch {
              // 删不掉就留着。
            }
          }
        } catch (error) {
          failed++;
          log("warn", `moving a drawing to ${dir} failed: ${messageOf(error)}`);
        }
      }
    }
    if (moved) save(true);
    tidyLegacy();
    return { moved, failed };
  }

  // 旧目录里没有记录引用的文件删掉，空了就把目录也删掉。
  function tidyLegacy() {
    try {
      const keep = new Set(runs.flatMap(artIdsOf));
      for (const name of readdirSync(artDir)) {
        if (name.endsWith(".html") && !keep.has(name.replace(/\.html$/, ""))) rmSync(join(artDir, name), { force: true });
      }
      if (!readdirSync(artDir).length) rmdirSync(artDir);
    } catch {
      // 目录不存在。
    }
  }

  const queue = [];
  // 同时进行的实测：按设置里的“并发检测数”（和指纹检测各算各的）。runId → { run, controller }
  const active = new Map();
  const limit = () => Math.max(1, Math.min(16, Number(state().settings.concurrency) || 2));

  // 选中的题目 / 提示词：已经删掉的跳过（比如定时里存的旧勾选）；一个都不剩就用题库里的第一项。
  function pick(ids, all, what) {
    const out = (Array.isArray(ids) ? ids : []).map((id) => all.find((item) => item.id === id)).filter(Boolean);
    if (!out.length && all[0]) out.push(all[0]);
    if (!out.length) throw fail(400, `the ${what} list is empty`);
    return out;
  }

  // config：相对预设改过的字段（和检测页一样）；没有预设时是完整配置。group：作为路由组成员测的。
  function create({ providerId, model, keyId, presetId, config, tests, options = {}, origin = "manual", scheduleId, batchId, group } = {}) {
    const provider = state().providers.find((item) => item.id === providerId);
    if (!provider) throw fail(400, "unknown provider");
    if (typeof model !== "string" || !model.trim()) throw fail(400, "model is required");
    const chosen = [...new Set(Array.isArray(tests) ? tests : [])].filter((id) => TEST_IDS.includes(id));
    if (!chosen.length) throw fail(400, "pick at least one test");
    if (origin === "schedule") for (const id of chosen) if (!SCHEDULABLE.includes(id)) throw fail(400, `${id} cannot run on a schedule`);
    const preset = state().presets.find((item) => item.id === presetId) || state().presets.find((item) => item.id === state().settings.defaultPresetId) || state().presets[0] || null;
    const patch = config && typeof config === "object" && !Array.isArray(config) ? config : {};
    const plan = runner.plan({ target: { providerId: provider.id, model: model.trim(), ...(keyId ? { keyId } : {}) }, preset, config: patch });
    const all = bank();
    const questions = chosen.includes("qa") ? pick(options.questions, all.questions, "question") : [];
    const prompts = chosen.includes("draw") ? pick(options.prompts, all.prompts, "prompt") : [];
    const run = {
      id: newId("cap"),
      createdAt: now(),
      status: "queued",
      origin,
      ...(scheduleId ? { scheduleId } : {}),
      ...(batchId ? { batchId } : {}),
      target: { providerId: provider.id, providerName: provider.name || provider.id, model: model.trim(), route: plan.target.route,
        ...(plan.target.keyId ? { keyId: plan.target.keyId, keyHint: plan.target.keyHint } : {}) },
      ...(group?.id ? { group: { id: group.id, name: group.name, ref: group.ref } } : {}),
      api: plan.api,
      config: plan.config,
      client: plan.client,
      presetId: preset?.id ?? null,
      presetName: preset?.name ?? "",
      effort: plan.config.effort || "",
      options: {
        maxTokens: Number(options.maxTokens) || 8192,
        contextLimit: Number(options.contextLimit) || 262144,
        contextBudget: Number(options.contextBudget) || 2000000,
        needleLength: Number(options.needleLength) || 32768,
        questions: questions.map((item) => item.id),
        prompts: prompts.map((item) => item.id),
      },
      notes: plan.notes || [],
      tests: chosen.sort((a, b) => TEST_IDS.indexOf(a) - TEST_IDS.indexOf(b)).map((id) => ({ id, status: "queued" })),
    };
    if (plan.error) {
      run.status = "failed";
      run.error = plan.error;
      run.finishedAt = now();
      for (const test of run.tests) test.status = "skipped";
    }
    runs.unshift(run);
    prune();
    save();
    emit("caps", { run: summaryOf(run) });
    if (run.status === "queued") {
      queue.push({ run, questions, prompts });
      pump();
    }
    return run;
  }

  // 一次开始多个目标（和检测页一样的目标：供应商 + 模型 + 密钥，或路由组 + 勾选的成员），每个目标一条实测，排队依次跑。
  function createMany({ targets, presetId, config, tests, options } = {}) {
    if (!Array.isArray(targets) || !targets.length) throw fail(400, "targets must be a non-empty array");
    if (targets.length > 200) throw fail(400, "too many targets (max 200)");
    const clean = [];
    const skipped = [];
    targets.forEach((target, index) => {
      if (target && typeof target.groupId === "string" && target.groupId) {
        const group = (state().groups || []).find((item) => item.id === target.groupId);
        if (!group) throw fail(400, `target ${index + 1}: group not found`);
        const expanded = expandGroup(state(), group, { members: Array.isArray(target.members) ? target.members : undefined, includeOff: target.includeOff === true });
        clean.push(...expanded.targets);
        skipped.push(...expanded.skipped);
        return;
      }
      if (!target || typeof target.providerId !== "string" || typeof target.model !== "string" || !target.model.trim()) {
        throw fail(400, `target ${index + 1} needs providerId and model, or groupId`);
      }
      if (!state().providers.some((item) => item.id === target.providerId)) throw fail(400, `target ${index + 1}: provider not found`);
      clean.push({ providerId: target.providerId, model: target.model, ...(typeof target.keyId === "string" && target.keyId ? { keyId: target.keyId } : {}) });
    });
    if (!clean.length) throw fail(400, skipped.length ? `没有可测的成员：${describeSkipped(skipped)}` : "no targets");
    const batchId = clean.length > 1 ? `cb_${randomBytes(6).toString("base64url")}` : undefined;
    const runs = clean.map((target) => create({ ...target, presetId, config, tests, options, origin: "manual", batchId }));
    return { batchId: batchId ?? null, runs: runs.map(summaryOf), skipped };
  }

  function pump() {
    while (!closed && active.size < limit() && queue.length) start(queue.shift());
  }

  function start(next) {
    const controller = new AbortController();
    active.set(next.run.id, { run: next.run, controller });
    execute(next, controller.signal).catch((error) => {
      next.run.status = "failed";
      next.run.error = messageOf(error).slice(0, 500);
    }).finally(() => {
      next.run.finishedAt = now();
      delete next.run.current;
      if (next.run.status === "running") next.run.status = controller.signal.aborted ? "stopped" : "done";
      for (const test of next.run.tests) if (test.status === "queued" || test.status === "running") test.status = "skipped";
      active.delete(next.run.id);
      save(true);
      emit("caps", { run: summaryOf(next.run), done: true });
      for (const callback of settled) {
        try {
          callback(next.run);
        } catch {
          // 回调出错不影响队列。
        }
      }
      pump();
    });
  }

  const settled = new Set();

  async function execute({ run, questions, prompts }, signal) {
    run.status = "running";
    run.startedAt = now();
    touch(run);
    const provider = state().providers.find((item) => item.id === run.target.providerId);
    if (!provider) throw new Error("the provider no longer exists");
    const target = resolveTarget({ provider, model: run.target.model, api: run.api, keyId: run.target.keyId, configDir, store });
    const engine = getEngine();
    // 新记录存了最终配置；旧记录退回到预设里的。
    const config = run.config || state().presets.find((item) => item.id === run.presetId)?.config || {};
    const ctx = {
      sdk: engine.sdk,
      target: { baseUrl: target.baseUrl, apiKey: target.apiKey, model: target.model, ...(target.extraHeaders ? { extraHeaders: target.extraHeaders } : {}) },
      api: run.api,
      effort: run.effort,
      serviceTier: config.serviceTier || "default",
      profile: runner.profileFor(run.client, run.api),
      clientMode: config.clientMode === "full" ? "full" : "lite",
      proxy: proxyChoice(state().settings, run.target.providerId),
      timeoutMs: Math.max(5, Number(config.timeoutSec) || 120) * 1000, // 首字节超时（含建连）
      stream: true, // 实测一律流式（配置里没有这一项；流式质量那一项本来就测流式）
      signal,
    };
    const options = { ...run.options, questions, prompts };
    for (const test of run.tests) {
      if (signal.aborted) break;
      test.status = "running";
      test.startedAt = now();
      run.current = test.id;
      touch(run);
      try {
        const result = await RUNNERS[test.id](ctx, options, { saveArt: saveArt(run) });
        test.result = redactDeep(result, target.secrets);
        test.status = signal.aborted ? "stopped" : result.status;
      } catch (error) {
        test.status = signal.aborted ? "stopped" : "error";
        test.result = { status: "error", error: redactDeep(messageOf(error), target.secrets).slice(0, 800) };
      }
      test.finishedAt = now();
      save();
      touch(run);
    }
    if (run.status === "running") run.status = signal.aborted ? "stopped" : "done";
  }

  function find(id) {
    const run = runs.find((item) => item.id === id);
    if (!run) throw fail(404, "unknown capability run");
    return run;
  }

  function cancel(id) {
    const run = find(id);
    const waiting = queue.findIndex((entry) => entry.run.id === id);
    if (waiting >= 0) {
      queue.splice(waiting, 1);
      run.status = "stopped";
      run.finishedAt = now();
      for (const test of run.tests) test.status = "skipped";
      save();
      emit("caps", { run: summaryOf(run), done: true });
    } else if (active.has(id)) {
      active.get(id).controller.abort(new Error("stopped"));
    }
    return summaryOf(run);
  }

  function remove(ids) {
    const gone = new Set((Array.isArray(ids) ? ids : []).filter((id) => typeof id === "string"));
    for (const id of active.keys()) gone.delete(id);
    for (const entry of [...queue]) if (gone.has(entry.run.id)) gone.delete(entry.run.id);
    const removed = runs.filter((run) => gone.has(run.id));
    runs = runs.filter((run) => !gone.has(run.id));
    const keepArt = new Set(runs.flatMap(artIdsOf));
    for (const run of removed) for (const item of artItemsOf(run)) if (!keepArt.has(item.artId)) dropArtFile(item);
    save();
    for (const run of removed) emit("caps", { run: { id: run.id }, deleted: true });
    return { deleted: removed.map((run) => run.id) };
  }

  // 画廊：所有还在的画作，摊平成一张列表（新的在前），可按时间、供应商、模型、路由组、来源、提示词筛。
  function gallery(filter = {}) {
    const f = filter && typeof filter === "object" ? filter : {};
    const from = Number(f.from) || 0;
    const to = Number(f.to) || 0;
    const text = (value) => (typeof value === "string" ? value : "");
    const items = [];
    for (const run of runs) {
      if (from && run.createdAt < from) continue;
      if (to && run.createdAt >= to) continue;
      if (text(f.providerId) && run.target.providerId !== f.providerId) continue;
      if (text(f.model) && run.target.model !== f.model) continue;
      if (text(f.groupId) && run.group?.id !== f.groupId) continue;
      if (text(f.origin) && run.origin !== f.origin) continue;
      const draw = run.tests.find((test) => test.id === "draw");
      for (const item of draw?.result?.items || []) {
        if (!item.artId) continue;
        if (text(f.promptId) && item.promptId !== f.promptId) continue;
        items.push({ artId: item.artId, runId: run.id, createdAt: run.createdAt, origin: run.origin, target: run.target, group: run.group ?? null,
          promptId: item.promptId, name: item.name, kind: item.kind ?? null, ms: item.ms ?? null, file: item.file ?? null, missing: !fileOf(item) });
      }
    }
    return { items: items.slice(0, 500), total: items.length };
  }

  // 删画作：删掉那唯一的文件，记录里这一项留下“已删除”。
  function deleteArt(ids) {
    const gone = new Set((Array.isArray(ids) ? ids : []).filter((value) => ART_ID.test(String(value || ""))));
    const deleted = [];
    const touched = [];
    for (const run of runs) {
      let hit = false;
      for (const test of run.tests || []) {
        for (const item of test.result?.items || []) {
          if (!item.artId || !gone.has(item.artId)) continue;
          dropArtFile(item);
          deleted.push(item.artId);
          item.artId = null;
          item.artDeleted = true;
          hit = true;
        }
      }
      if (hit) touched.push(run.id);
    }
    save();
    return { deleted, runIds: touched };
  }

  function art(artId) {
    if (!ART_ID.test(String(artId || ""))) return null;
    for (const run of runs) {
      const item = artItemsOf(run).find((entry) => entry.artId === artId);
      if (!item) continue;
      const file = fileOf(item);
      try {
        return file ? readFileSync(file, "utf8") : null;
      } catch {
        return null;
      }
    }
    return null;
  }

  function saveBank(input) {
    const next = repairCaps(input);
    // “内置”标记只留给内容和内置原样一致的条目；seen 沿用服务端的（客户端不用管）。
    const keep = (item) => {
      if (!item.builtin) return item;
      const original = builtinText.get(item.id);
      const { builtin, ...rest } = item;
      const base = original ? JSON.parse(original) : null;
      const same = base && Object.keys(rest).every((key) => key === "id" || key === "name" || key === "title" || rest[key] === base[key]);
      return same ? { ...rest, ...(base.name ? { name: base.name } : {}), ...(base.title ? { title: base.title } : {}), builtin: true } : rest;
    };
    next.prompts = next.prompts.map(keep);
    next.questions = next.questions.map(keep);
    next.seen = [...new Set([...(state().caps?.seen || []), ...builtinText.keys()])];
    state().caps = next;
    store.save();
    emit("capsBank", { bank: bank() });
    return bank();
  }

  // 接口：/api/caps…
  async function api(method, seg, readBody) {
    const [, id, action] = seg;
    if (method === "GET" && seg.length === 1) {
      return { runs: runs.map(summaryOf), bank: bank(), tests: TEST_IDS.map((test) => ({ id: test, cost: TEST_COST[test], schedulable: SCHEDULABLE.includes(test) })) };
    }
    if (method === "POST" && seg.length === 1) {
      const body = await readBody();
      if (Array.isArray(body?.targets)) return createMany(body);
      return summaryOf(create({ ...body, origin: "manual", group: undefined }));
    }
    if (id === "bank" && method === "PUT" && seg.length === 2) return saveBank(await readBody());
    if (id === "delete" && method === "POST" && seg.length === 2) return remove((await readBody()).ids);
    if (id === "gallery" && method === "POST" && seg.length === 2) return gallery(await readBody());
    if (id === "art-delete" && method === "POST" && seg.length === 2) return deleteArt((await readBody()).ids);
    if (method === "GET" && seg.length === 2) return find(id);
    if (method === "POST" && seg.length === 3 && action === "cancel") return cancel(id);
    throw fail(404, "not found");
  }

  // 旧版在插件数据目录和输出目录各存一份：输出目录那份还在就删掉旧目录里的，不在就把旧目录里的搬到输出目录。
  if (!store.readonly) {
    let changed = false;
    for (const run of runs) {
      for (const item of artItemsOf(run)) {
        const legacy = legacyFile(item.artId);
        if (!existsSync(legacy)) continue;
        if (item.file && existsSync(item.file)) {
          rmSync(legacy, { force: true });
          continue;
        }
        try {
          const to = freeName(artPath(outDir(), run, item.name || "art", run.createdAt));
          moveFile(legacy, to);
          item.file = to;
          changed = true;
        } catch (error) {
          log("warn", `moving a drawing out of the plugin data folder failed: ${messageOf(error)}`);
        }
      }
    }
    if (changed) writeNow();
    tidyLegacy();
  }

  return {
    api,
    create,
    art,
    bank,
    list: () => runs,
    busy: (scheduleId) => [...active.values()].some((entry) => entry.run.scheduleId === scheduleId) || queue.some((entry) => entry.run.scheduleId === scheduleId),
    // 设置里的并发数改了：有空位就多开几个。
    pump,
    relocate,
    onSettled: (callback) => {
      settled.add(callback);
      return () => settled.delete(callback);
    },
    close() {
      closed = true;
      queue.length = 0;
      for (const entry of active.values()) {
        entry.run.status = "interrupted";
        entry.controller.abort(new Error("the service stopped"));
      }
      if (saveTimer) clearTimeout(saveTimer);
      saveTimer = null;
      if (!store.readonly) {
        closed = false;
        writeNow();
        closed = true;
      }
    },
  };
}
