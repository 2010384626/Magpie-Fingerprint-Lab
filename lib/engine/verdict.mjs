// 判定：声称的模型 vs 实测排名。
// 评分结果（Analysis）来自上游 SDK；这里只做「名字对不对得上」和多轮聚合，不改分数。

/** 第一名与声称的模型一致时，置信度达到这个值才算 match。 */
export const MATCH_THRESHOLD = 0.75;

export const VERDICT_LABELS = {
  match: { zh: "一致", en: "Match" },
  weak: { zh: "弱一致", en: "Weak match" },
  family: { zh: "同家族不同型号", en: "Same model line, different revision" },
  mismatch: { zh: "不符", en: "Mismatch" },
  unlisted: { zh: "不在库内", en: "Not in bank" },
  failed: { zh: "未能判定", en: "Failed" },
};

// 不改变「是哪个模型」的后缀：只在第二轮（宽松）匹配时去掉。
const DECORATIONS = ["thinking", "nothinking", "latest", "preview", "exp", "beta", "high", "medium", "low", "xhigh", "minimal"];
const DECORATION_SUFFIX = new RegExp(`(?:-(?:${DECORATIONS.join("|")}))+$`);
const SNAPSHOT_SUFFIX = /-(?:20\d{6}(?:-v\d+)?|\d{6}|\d{4}|rev-?\d+)$/;
// 出现在型号后面就意味着是另一个型号的词。参考库里各型号名的字母段也会动态并进来（见 variantWords）。
const VARIANT_WORDS = [
  "mini", "nano", "micro", "tiny", "small", "large", "pro", "max", "plus", "ultra", "flash", "flashx", "lite", "light",
  "air", "airx", "turbo", "fast", "instant", "code", "codex", "coder", "vision", "omni", "long", "deep", "reasoner", "distill",
];

/**
 * 统一大小写与分隔符，保留日期快照（含 @日期、Bedrock 日期-v1:0）。
 * loose=true 再去掉 -thinking / -latest / -preview 这类修饰和快照后缀，得到具体型号线。
 * keepPath=true 保留 `/`（参考库里有 `gpt-6-astra/6.1-sol` 这种合并条目）。
 */
export function normalizeModel(name, { loose = false, keepPath = false } = {}) {
  let text = String(name ?? "").trim().toLowerCase();
  if (!keepPath) {
    const cut = text.lastIndexOf("/");
    if (cut >= 0) text = text.slice(cut + 1);
  }
  const at = text.indexOf("@", 1);
  if (at > 0) {
    const tag = text.slice(at + 1);
    text = text.slice(0, at) + (/^(?:20\d{2}-?\d{2}-?\d{2}|\d{4}|\d{6}|rev-?\d+)$/.test(tag) ? `-${tag}` : "");
  }
  // Ollama 风格的 `qwen3.8:27b` 里冒号后面是规格，属于型号的一部分；其余冒号后缀（:free、:0）丢掉。
  text = text.replace(/:(\d+(?:\.\d+)?[bkm])$/, "-$1").replace(/:[^:/]*$/, "");
  text = text.replace(/[._\s]+/g, "-").replace(/-{2,}/g, "-");
  text = text.replace(/-(20\d{2})-(\d{2})-(\d{2})(?=-|$)/g, "-$1$2$3");
  if (loose) {
    let previous;
    do {
      previous = text;
      text = text.replace(DECORATION_SUFFIX, "").replace(SNAPSHOT_SUFFIX, "");
    } while (text !== previous && text);
    if (!text) text = previous;
  }
  return text.replace(/^-+|-+$/g, "");
}

const undecoratedModel = (name) => normalizeModel(name).replace(DECORATION_SUFFIX, "");
// 同一模型的不同快照：带 -MMDD 后缀的（deepseek-v4.1-flash-1017、-1214 …）都算作基础型号本身。
const SAME_MODEL_BASES = ["deepseek-v4.1-flash"].map((name) => ({ name, key: normalizeModel(name) }));
export const modelKey = (name) => {
  const text = undecoratedModel(name);
  const base = SAME_MODEL_BASES.find((item) => text === item.key || (text.startsWith(`${item.key}-`) && /^\d{4}$/.test(text.slice(item.key.length + 1))));
  return base ? base.name : name;
};

/** `gpt-6-astra/6.1-sol` 这种合并条目拆成各自的名字：后半段以数字开头时补上前半段的字母前缀。 */
function expandAliases(name) {
  const whole = String(name ?? "").trim();
  if (!whole) return [];
  const parts = whole.split("/").map((part) => part.trim()).filter(Boolean);
  if (parts.length < 2) return [whole];
  if (!/\d/.test(parts[0])) return [whole, parts.at(-1)];
  const stem = /^[^\d]*/.exec(parts[0])[0];
  return [whole, parts[0], ...parts.slice(1).map((part) => (/^\d/.test(part) ? stem + part : part))];
}

function bankIndex(models) {
  return models.map((row) => {
    const names = [...expandAliases(row?.model ?? row?.id), ...expandAliases(row?.display_name)];
    return {
      row,
      strict: new Set(names.map((name) => normalizeModel(name, { keepPath: true })).filter(Boolean)),
      loose: new Set(names.map((name) => normalizeModel(name, { keepPath: true, loose: true })).filter(Boolean)),
    };
  });
}

function variantWords(index) {
  const words = new Set(VARIANT_WORDS);
  for (const entry of index) {
    for (const alias of entry.strict) {
      for (const segment of alias.split(/[^a-z0-9]+/)) {
        if (/^[a-z]{2,}$/.test(segment) && !DECORATIONS.includes(segment)) words.add(segment);
      }
    }
  }
  return words;
}

const isWordChar = (char) => char !== undefined && /[a-z0-9]/.test(char);

/**
 * needle 是否以完整片段的形式出现在 hay 里，且后面跟的不是「另一个型号」的标志：
 * 紧跟 1–2 位数字（版本号的延续，如 claude-opus-5 之于 claude-opus-5-5）或型号词（mini、pro、flash…）。
 */
function containedAsModel(hay, needle, variants) {
  let from = 0;
  for (;;) {
    const at = hay.indexOf(needle, from);
    if (at < 0) return false;
    from = at + 1;
    if (isWordChar(hay[at - 1]) || isWordChar(hay[at + needle.length])) continue;
    const rest = hay.slice(at + needle.length).split(/[^a-z0-9]+/).filter(Boolean);
    if (rest.length && /^\d{1,2}$/.test(rest[0])) continue;
    if (rest.some((segment) => variants.has(segment))) continue;
    return true;
  }
}

const bankRow = (row) => ({
  model: row.model ?? row.id,
  display_name: row.display_name ?? row.model ?? row.id,
  family: row.family ?? "",
  family_name: row.family_name ?? row.family ?? "",
});

/**
 * 声称的模型在不在参考库里。依次尝试：归一化后全等 → 去掉修饰后全等 →
 * 声称的名字里完整包含某个库内型号（取最长的那个，前后必须是分隔符）。
 * 返回 { model, display_name, family, family_name } 或 null。
 */
export function findInBank(claimed, models) {
  const list = Array.isArray(models) ? models.filter(Boolean) : [];
  if (!claimed || !list.length) return null;
  const index = bankIndex(list);
  const forms = [...new Set([normalizeModel(claimed), normalizeModel(claimed, { keepPath: true })])].filter(Boolean);
  if (!forms.length) return null;

  const byId = list.find((row) => forms.includes(normalizeModel(row.model ?? row.id, { keepPath: true })));
  if (byId) return bankRow(byId);
  for (const entry of index) {
    if (forms.some((form) => entry.strict.has(form))) return bankRow(entry.row);
  }

  const undecorated = forms.map((form) => form.replace(DECORATION_SUFFIX, ""));
  const sameSnapshot = index.find((entry) => undecorated.some((form) => entry.strict.has(form)));
  if (sameSnapshot) return bankRow(sameSnapshot.row);

  const looseForms = [...new Set([normalizeModel(claimed, { loose: true }), normalizeModel(claimed, { keepPath: true, loose: true })])].filter(Boolean);
  const looseHits = index.filter((entry) => looseForms.some((form) => entry.loose.has(form)));
  if (looseHits.length) {
    // 多个库内型号去掉修饰后撞名时（deepseek-v4-pro 与 deepseek-v4-pro-0813），优先不带修饰的那个。
    const exact = looseHits.find((entry) => looseForms.some((form) => entry.strict.has(form)));
    return bankRow((exact ?? looseHits[0]).row);
  }

  const variants = variantWords(index);
  let best = null;
  for (const entry of index) {
    for (const alias of entry.strict) {
      if (alias.length < 3 || (best && alias.length <= best.length)) continue;
      if (forms.some((form) => form.length > alias.length && containedAsModel(form, alias, variants))) best = { length: alias.length, row: entry.row };
    }
  }
  return best ? bankRow(best.row) : null;
}

const percent = (value) => `${Math.round(value * 1000) / 10}%`;
const isNumber = (value) => typeof value === "number" && Number.isFinite(value);

function verdict(code, fields, zh, en) {
  return {
    verdict: code,
    label: VERDICT_LABELS[code],
    matched: fields.matched ?? null,
    top: fields.top ?? null,
    probability: fields.probability ?? null,
    // reason 是给人看的一句话（中文）；reasonI18n 里有中英两份。
    reason: zh,
    reasonI18n: { zh, en },
    claimedRank: fields.claimedRank ?? null,
    claimedProbability: fields.claimedProbability ?? null,
    partial: Boolean(fields.partial),
  };
}

/**
 * judge({ claimed, analysis, models, error? }) -> { verdict, label: {zh,en}, matched, top, probability, reason, … }
 * analysis 可以是单轮的 Analysis，也可以是 aggregateRounds 的聚合结果；models 是 bank.info().models。
 */
export function judge({ claimed, analysis, models, error } = {}) {
  const matched = findInBank(claimed, models);
  const results = Array.isArray(analysis?.results) ? analysis.results : [];
  const used = analysis?.used_outputs;
  const base = { matched };

  if (!analysis || !results.length) {
    if (!analysis) {
      const detail = error ? String(error) : "";
      return verdict("failed", base, detail ? `没有可评分的样本：${detail}` : "没有可评分的样本。", detail ? `No sample could be scored: ${detail}` : "No sample could be scored.");
    }
    if (analysis.decision === "not_model") {
      return verdict(
        "failed",
        base,
        "回答不像语言模型生成的：相邻数字的变化方式与参考库里的模型回答不同，未生成排名。",
        "The replies do not look like a language model's: consecutive numbers change differently from the reference bank. No ranking was produced.",
      );
    }
    if (analysis.decision === "unscorable") {
      const count = isNumber(used) ? `（${used} 条有效）` : "";
      const countEn = isNumber(used) ? ` (${used} valid)` : "";
      return verdict("failed", base, `有效样本不足${count}，无法评分。`, `Not enough valid samples${countEn} to score.`);
    }
    return verdict("failed", base, "没有生成排名。", "No ranking was produced.");
  }

  const first = results[0];
  const top = {
    model: first.model,
    display_name: first.display_name ?? first.model,
    family: first.family ?? "",
    family_name: first.family_name ?? first.family ?? "",
    score: isNumber(first.score) ? first.score : null,
    probability: isNumber(first.probability) ? first.probability : null,
  };
  const probability = isNumber(analysis.probability) ? analysis.probability : top.probability;
  const partial = analysis.decision === "partial";
  const confidence = probability === null ? "" : `（置信度 ${percent(probability)}）`;
  const confidenceEn = probability === null ? "" : ` (confidence ${percent(probability)})`;
  const caveat = partial ? " 只有部分样本有效，结论仅供参考。" : "";
  const caveatEn = partial ? " Only some samples were valid, so treat this as indicative." : "";

  if (!matched) {
    return verdict(
      "unlisted",
      { top, probability, partial },
      `声称的模型「${claimed ?? ""}」不在参考库里，无法判断是否一致。实测最接近 ${top.display_name}${confidence}。`,
      `The claimed model "${claimed ?? ""}" is not in the reference bank, so it cannot be verified. The closest reference model is ${top.display_name}${confidenceEn}.`,
    );
  }

  const snapshotOf = (name) => undecoratedModel(name).match(SNAPSHOT_SUFFIX)?.[0] || "";
  const hasClaimedSnapshot = expandAliases(matched.model).some((alias) => snapshotOf(alias) === snapshotOf(claimed));
  const claimedName = hasClaimedSnapshot ? matched.display_name : claimed;
  const claimedKey = modelKey(hasClaimedSnapshot ? matched.model : claimed);
  const sameEntry = (row) => row.model ? row.model === matched.model : row.display_name === matched.display_name;
  const sameModel = (row) => (hasClaimedSnapshot && sameEntry(row)) || modelKey(row.model ?? row.display_name) === claimedKey;
  const rank = results.findIndex(sameModel);
  const fields = {
    matched,
    top,
    probability,
    partial,
    claimedRank: rank >= 0 ? rank + 1 : null,
    claimedProbability: rank >= 0 && isNumber(results[rank].probability) ? results[rank].probability : null,
  };

  if (sameModel(top)) {
    const identity = top.display_name === claimedName ? `实测第一名是声称的 ${claimedName}` : `实测第一名 ${top.display_name} 与声称的 ${claimedName} 是同一模型`;
    const identityEn = top.display_name === claimedName ? `The top-ranked model is the claimed ${claimedName}` : `The top-ranked ${top.display_name} and the claimed ${claimedName} are the same model`;
    if (!partial && probability !== null && probability >= MATCH_THRESHOLD) {
      return verdict("match", fields, `${identity}${confidence}。`, `${identityEn}${confidenceEn}.`);
    }
    if (partial) {
      return verdict(
        "weak",
        fields,
        `${identity}，但只有部分样本有效，没有置信度。`,
        `${identityEn}, but only some samples were valid, so there is no confidence value.`,
      );
    }
    if (probability === null) {
      return verdict(
        "weak",
        fields,
        `${identity}，但置信度不可用。`,
        `${identityEn}, but no confidence value is available.`,
      );
    }
    return verdict(
      "weak",
      fields,
      `${identity}，但置信度只有 ${percent(probability)}，低于 ${percent(MATCH_THRESHOLD)}。`,
      `${identityEn}, but confidence is only ${percent(probability)}, below ${percent(MATCH_THRESHOLD)}.`,
    );
  }

  const matchedLines = expandAliases(matched.model).map((alias) => normalizeModel(alias, { loose: true }));
  if (sameEntry(top) || (matched.family === top.family && expandAliases(top.model).some((alias) => matchedLines.includes(normalizeModel(alias, { loose: true }))))) {
    return verdict(
      "family",
      fields,
      `实测最接近 ${top.display_name}${confidence}，与声称的 ${claimedName} 属于同一具体型号线，但快照或修订不同。${caveat}`,
      `The closest model is ${top.display_name}${confidenceEn}, a different revision of the same model line as the claimed ${claimedName}.${caveatEn}`,
    );
  }
  return verdict(
    "mismatch",
    fields,
    `实测最接近 ${top.display_name}${confidence}，与声称的 ${claimedName} 不是同一具体型号线。${caveat}`,
    `The closest model is ${top.display_name}${confidenceEn}, not the same model line as the claimed ${claimedName}.${caveatEn}`,
  );
}

/**
 * 多轮检测的聚合：第一名取各轮第一名的多数（平票看平均分），置信度取该模型在各轮里的平均值（只算有置信度的轮）。
 * 返回形状与单轮 Analysis 兼容的对象，另带 rounds（总轮数）、agreement（第一名与聚合结果一致的轮数占比）等。
 * 入参里的 null / 没有排名的轮算作「不一致」。全部轮都没有排名时 results 为空。没有任何轮时返回 null。
 */
export function aggregateRounds(analyses) {
  const list = Array.isArray(analyses) ? analyses : [];
  if (!list.length) return null;
  const ranked = list.filter((analysis) => Array.isArray(analysis?.results) && analysis.results.length);
  const roundPredictions = list.map((analysis) => (Array.isArray(analysis?.results) && analysis.results.length ? analysis.results[0].model : null));
  const usedOutputs = list.reduce((sum, analysis) => sum + (isNumber(analysis?.used_outputs) ? analysis.used_outputs : 0), 0);
  const shared = { rounds: list.length, scoredRounds: ranked.length, roundPredictions, aggregated: true, used_outputs: usedOutputs, method: "multi-round-majority" };

  if (!ranked.length) {
    const present = list.filter(Boolean);
    const notModel = present.length > 0 && present.every((analysis) => analysis.decision === "not_model");
    const sample = present[0];
    return {
      decision: notModel ? "not_model" : "unscorable",
      prediction: "",
      prediction_name: sample?.prediction_name ?? "",
      family_prediction: "",
      family_prediction_name: "",
      results: [],
      ranking_score: null,
      probability: null,
      probability_status: "unavailable",
      probability_scope: null,
      calibration: null,
      diagnostics: [],
      sequence: null,
      model_version: sample?.model_version ?? null,
      evidence: sample?.evidence ?? null,
      agreement: 0,
      ...shared,
    };
  }

  const stats = new Map();
  for (const analysis of ranked) {
    const seen = new Set();
    analysis.results.forEach((row, position) => {
      const key = modelKey(row.model);
      if (seen.has(key)) return;
      seen.add(key);
      let entry = stats.get(key);
      if (!entry) {
        entry = { row, votes: 0, scoreSum: 0, scoreCount: 0, probabilitySum: 0, probabilityCount: 0 };
        stats.set(key, entry);
      }
      if (position === 0) {
        if (!entry.votes) entry.row = row;
        entry.votes++;
      }
      if (isNumber(row.score)) {
        entry.scoreSum += row.score;
        entry.scoreCount++;
      }
      if (isNumber(row.probability)) {
        entry.probabilitySum += row.probability;
        entry.probabilityCount++;
      }
    });
  }
  const rows = [...stats.values()].map((entry) => ({
    model: entry.row.model,
    display_name: entry.row.display_name,
    family: entry.row.family,
    family_name: entry.row.family_name,
    score: entry.scoreCount ? entry.scoreSum / entry.scoreCount : null,
    probability: entry.probabilityCount ? entry.probabilitySum / entry.probabilityCount : null,
    votes: entry.votes,
  }));
  const byScore = (a, b) => (b.score ?? -Infinity) - (a.score ?? -Infinity);
  const winner = [...rows].sort((a, b) => b.votes - a.votes || byScore(a, b))[0];
  const results = [winner, ...rows.filter((row) => row !== winner).sort(byScore)];
  const scored = ranked.some((analysis) => analysis.decision !== "partial");
  const agreement = winner.votes / list.length;
  return {
    decision: scored ? "scored" : "partial",
    prediction: winner.model,
    prediction_name: winner.display_name,
    family_prediction: winner.family ?? "",
    family_prediction_name: winner.family_name ?? "",
    results,
    ranking_score: winner.score,
    probability: winner.probability,
    probability_status: winner.probability === null ? "unavailable" : "reference_calibrated",
    probability_scope: winner.probability === null ? null : "reference-closed-set",
    calibration: ranked.find((analysis) => analysis.calibration)?.calibration ?? null,
    diagnostics: [],
    sequence: null,
    model_version: ranked[0].model_version ?? null,
    evidence: {
      insufficient: true,
      label: "Multi-round majority",
      reason: `${winner.votes} of ${list.length} rounds ranked ${winner.display_name} first. Confidence is the mean across rounds that produced one.`,
      threshold: null,
      method: "multi-round-majority",
    },
    agreement,
    ...shared,
  };
}
