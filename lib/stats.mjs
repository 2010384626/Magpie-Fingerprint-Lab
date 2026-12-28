// 看板和趋势的统计：全是 RunRow 数组上的纯函数。
// 只算跑完的检测（status = 'done'）；“坏” = 判定为 mismatch 或 family。

export const VERDICTS = ["match", "weak", "family", "mismatch", "unlisted", "failed"];
export const RECENT = 12;

const BAD = new Set(["mismatch", "family"]);
export const isBad = (verdict) => BAD.has(verdict);

const toMs = (value) => (typeof value === "number" ? value : Date.parse(value) || 0);
const finished = (row) => row && row.status === "done" && VERDICTS.includes(row.verdict);
const byTime = (a, b) => toMs(a.createdAt) - toMs(b.createdAt);
const emptyCounts = () => Object.fromEntries(VERDICTS.map((verdict) => [verdict, 0]));

// 供应商 × 模型的格子。供应商列表里的每个模型都有一格（没测过的 last 为 null）；
// 测过但已不在列表里的组合排在后面。recent 从旧到新，最多 12 个。
// options.hiddenIds：在 magpie 里停用的供应商，不占格子（它们的记录还在，只是看板上不列）。
// options.groups：路由分组 → 结果里多一个 groups（见 boardGroups）。
// options.gray：设置为「置灰」时传入停用供应商 [{ id, name, models }]：照样占格子，格子带 offInMagpie（界面置灰、不能检测）。
export function board(rows, providers = [], now = Date.now(), { hiddenIds, groups, gray } = {}) {
  const grayList = Array.isArray(gray) ? gray : [];
  const grayIds = new Set(grayList.map((entry) => entry.id));
  const hidden = new Set((hiddenIds || []).filter((id) => !grayIds.has(id)));
  const cells = new Map();
  const key = (providerId, model) => `${providerId}\u0000${model}`;
  for (const entry of grayList) {
    for (const model of entry.models || []) {
      cells.set(key(entry.id, model), { providerId: entry.id, providerName: entry.name, model, offInMagpie: true, last: null, counts: emptyCounts(), recent: [] });
    }
  }
  for (const provider of providers) {
    if (provider.off) continue;
    for (const model of provider.models || []) {
      cells.set(key(provider.id, model.id), { providerId: provider.id, providerName: provider.name, model: model.id, last: null, counts: emptyCounts(), recent: [] });
    }
  }
  const names = new Map(providers.map((provider) => [provider.id, provider.name]));
  // 下线：供应商还在、有模型表，但这个模型已不在表里（只剩历史记录）。模型表为空的供应商判断不了，不标。
  const listedBy = new Map(providers.filter((provider) => !provider.off && provider.models?.length).map((provider) => [provider.id, new Set(provider.models.map((model) => model.id))]));
  // 订阅供应商指定了账号的检测：每个账号 × 模型单独一格（只为测过的组合建格子），方便看出是哪个账号有问题。
  const acct = (row) => (typeof row.keyId === "string" && row.keyId.startsWith("acct:") ? row.keyId : "");
  for (const row of rows.filter(finished).sort(byTime)) {
    const account = acct(row);
    const id = account ? `${key(row.providerId, row.model)}\u0000${account}` : key(row.providerId, row.model);
    if (account && !cells.has(id) && !hidden.has(row.providerId)) {
      cells.set(id, { providerId: row.providerId, providerName: names.get(row.providerId) || row.providerName || row.providerId, model: row.model, keyId: account, account: account.slice(5), ...(grayIds.has(row.providerId) ? { offInMagpie: true } : {}), last: null, counts: emptyCounts(), recent: [] });
      if (listedBy.get(row.providerId) && !listedBy.get(row.providerId).has(row.model)) cells.get(id).delisted = true;
    }
    let cell = cells.get(id);
    if (!cell && hidden.has(row.providerId)) continue;
    if (!cell) {
      cell = { providerId: row.providerId, providerName: names.get(row.providerId) || row.providerName || row.providerId, model: row.model, ...(grayIds.has(row.providerId) ? { offInMagpie: true } : {}), last: null, counts: emptyCounts(), recent: [] };
      if (listedBy.get(row.providerId) && !listedBy.get(row.providerId).has(row.model)) cell.delisted = true;
      cells.set(id, cell);
    }
    cell.last = row;
    cell.counts[row.verdict]++;
    cell.recent.push(row.verdict);
    if (cell.recent.length > RECENT) cell.recent.shift();
  }
  // 账号格子紧跟在同一模型的普通格子后面，按账号排序。
  const all = [...cells.values()];
  const byAccount = new Map();
  for (const cell of all.filter((item) => item.keyId)) {
    const id = key(cell.providerId, cell.model);
    if (!byAccount.has(id)) byAccount.set(id, []);
    byAccount.get(id).push(cell);
  }
  const ordered = [];
  for (const cell of all.filter((item) => !item.keyId)) {
    ordered.push(cell);
    const extra = byAccount.get(key(cell.providerId, cell.model));
    if (extra) {
      ordered.push(...extra.sort((a, b) => a.account.localeCompare(b.account)));
      byAccount.delete(key(cell.providerId, cell.model));
    }
  }
  for (const extra of byAccount.values()) ordered.push(...extra.sort((a, b) => a.account.localeCompare(b.account)));
  const out = { cells: ordered, updatedAt: now };
  if (groups) out.groups = boardGroups(rows, groups);
  return out;
}

// 一个分组成员的记录 = 同一个供应商 + 同一个模型的已完成检测；成员点名了密钥的，还得是同一把密钥
// （用别的密钥、或没记下密钥的检测不算）；没点名密钥的成员，这个供应商 + 模型的任何检测都算。
export const memberMatcher = (member) => (row) => row.providerId === member.providerId && row.model === member.model && (!member.keyId || row.keyId === member.keyId);

// 路由分组的看板：每个成员最近一次的结论、各结论的次数、最近 12 次；summary 按成员“最近一次”的结论汇总。
export function boardGroups(rows, groups = []) {
  const done = rows.filter(finished).sort(byTime);
  return groups.map((group) => {
    const summary = { members: group.members.length, checked: 0, ...emptyCounts(), unchecked: 0 };
    const members = group.members.map((member) => {
      const mine = done.filter(memberMatcher(member));
      const counts = emptyCounts();
      for (const row of mine) counts[row.verdict]++;
      const last = mine.at(-1) ?? null;
      if (last) {
        summary.checked++;
        summary[last.verdict]++;
      } else summary.unchecked++;
      return { ...member, last, counts, recent: mine.slice(-RECENT).map((row) => row.verdict) };
    });
    return { id: group.id, name: group.name, routing: group.routing ?? null, off: Boolean(group.off), model: group.model, members, summary };
  });
}

// 一个供应商（可再限定模型）在最近 days 天里的走势。points 从旧到新；hours 按本地小时分 24 桶。
// match：自定的筛选（按分组成员看趋势时用），给了就不看 providerId / model。
export function trends(rows, { providerId, keyId, model, days = 30, now = Date.now(), match } = {}) {
  const span = Math.min(3650, Math.max(1, Number(days) || 30));
  const since = now - span * 86400000;
  const mine = rows
    .filter(finished)
    .filter((row) => (match ? match(row) : (!providerId || row.providerId === providerId) && (!keyId || row.keyId === keyId) && (!model || row.model === model)) && toMs(row.createdAt) >= since)
    .sort(byTime);
  const hours = Array.from({ length: 24 }, () => ({ total: 0, bad: 0 }));
  let bad = 0;
  let lastBadAt = null;
  const points = mine.map((row) => {
    const t = toMs(row.createdAt);
    const bucket = hours[new Date(t).getHours()];
    bucket.total++;
    if (isBad(row.verdict)) {
      bucket.bad++;
      bad++;
      lastBadAt = t;
    }
    return { t, verdict: row.verdict, probability: row.probability ?? null, top: row.top ?? null, topName: row.topName ?? "", runId: row.id, elapsedMs: row.elapsedMs ?? null };
  });
  const total = points.length;
  return { points, hours, summary: { total, bad, badRate: total ? bad / total : 0, lastBadAt } };
}

// 列表筛选：/api/runs 用。按创建时间从新到旧。
export function filterRows(rows, { providerId, keyId, model, verdict, origin, groupId, before, from, to, limit = 100 } = {}) {
  const matched = rows.filter((row) => (
    (!providerId || row.providerId === providerId)
    && (!keyId || row.keyId === keyId)
    && (!model || row.model === model)
    && (!verdict || row.verdict === verdict)
    && (!origin || row.origin === origin)
    && (!groupId || row.groupId === groupId)
    && (!(Number(from) > 0) || toMs(row.createdAt) >= Number(from))
    && (!(Number(to) > 0) || toMs(row.createdAt) < Number(to))
  ));
  const total = matched.length;
  const cut = Number(before);
  const page = matched
    .filter((row) => !Number.isFinite(cut) || cut <= 0 || toMs(row.createdAt) < cut)
    .sort((a, b) => byTime(b, a))
    .slice(0, Math.min(1000, Math.max(1, Number(limit) || 100)));
  return { rows: page, total };
}
