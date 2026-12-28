// 路由核对：经 magpie 网关的检测，逐条样本确认真的是被测的供应商 / 模型（指定了订阅账号时还有那个账号）应答的。
//
// 取样时从回复头记下 X-Magpie-Route（路由编号）、X-Magpie-Provider、X-Magpie-Model（见 sampler.mjs 的 magpieRouteHeaders），
// 检测结束后用 GET /v1/magpie/route?id=<编号> 查这条路由最后一次尝试是哪个供应商 / 模型 / 账号。
// 查不到路由（较旧的 magpie、路由已经过期）时退回只看回复头里的供应商和模型；账号就核对不了。
//
// 结果 { status, samples, reason }：
//   ok        每条有效样本都对得上
//   mismatch  至少一条对不上：这次检测不下结论，也不会触发自动禁用
//   unknown   一条都核对不了（magpie 没给任何路由信息）
//   partial   供应商和模型对得上，但指定的账号核对不了（magpie 没告诉是哪个账号）

const lower = (value) => String(value ?? "").trim().toLowerCase();

// "provider/model" → { provider, model }；模型 id 里本身可能带斜杠，只按第一个斜杠切。
function splitModel(value) {
  const text = String(value ?? "").trim();
  const at = text.indexOf("/");
  return at > 0 ? { provider: text.slice(0, at), model: text.slice(at + 1) } : { provider: "", model: text };
}

// 回复头和路由记录里的“账号”：try.who 是账号名（邮箱）或密钥名；try.account 是 provider/<账号编号>。
function accountMatches(want, tried) {
  const name = lower(want);
  if (!name) return true;
  const who = lower(tried?.who);
  const account = lower(tried?.account);
  if (who && who === name) return true;
  if (account && (account === name || account.endsWith(`/${name}`))) return true;
  return false;
}

async function fetchRoute(addr, id, fetchImpl) {
  const response = await fetchImpl(`http://${addr}/v1/magpie/route?id=${encodeURIComponent(id)}`, { signal: AbortSignal.timeout(6000), redirect: "error" });
  if (!response.ok) return null;
  const data = await response.json().catch(() => null);
  return data && typeof data === "object" ? data : null;
}

// 路由记录里真正应答的那次尝试：最后一个成功的；没有成功的就取最后一个。
function answeringTry(route) {
  const tries = Array.isArray(route?.tries) ? route.tries : [];
  const ok = tries.filter((item) => item && item.done && (!item.status || (item.status >= 200 && item.status < 300)) && !item.error && !item.fail);
  return ok.at(-1) || tries.at(-1) || null;
}

/**
 * @param {{ samples: Array<{ index:number, sample:any }>, magpieId:string, model:string, account?:string, addr:string, fetch?:Function }} input
 */
export async function checkRoutes({ samples, magpieId, model, account = "", addr, fetch: fetchImpl = fetch }) {
  const wantProvider = lower(magpieId);
  const wantModel = lower(model);
  const out = [];
  for (const { index, sample } of samples) {
    const heard = sample?.magpie || null;
    const item = { index };
    let tried = null;
    if (heard?.route && addr) {
      try {
        const route = await fetchRoute(addr, heard.route, fetchImpl);
        const attempt = answeringTry(route);
        if (attempt) {
          tried = { model: attempt.model || route.model || "", who: attempt.who || "", account: attempt.account || "", kind: attempt.kind || "" };
          item.route = heard.route;
        }
      } catch {
        // 查不到就退回看回复头。
      }
    }
    if (!tried && (heard?.model || heard?.provider)) {
      tried = { model: heard.model || (heard.provider ? `${heard.provider}/` : ""), who: "", account: "" };
      item.fromHeaders = true;
    }
    if (!tried) {
      item.status = "unknown";
      out.push(item);
      continue;
    }
    const got = splitModel(tried.model);
    item.provider = got.provider;
    item.model = got.model;
    if (tried.who) item.who = tried.who;
    if (tried.account) item.account = tried.account;
    const providerOk = !got.provider || lower(got.provider) === wantProvider;
    const modelOk = !got.model || lower(got.model) === wantModel;
    if (!providerOk || !modelOk) {
      item.status = "mismatch";
      item.reason = !providerOk ? "provider" : "model";
    } else if (account && !(tried.who || tried.account)) {
      item.status = "partial";
    } else if (account && !accountMatches(account, tried)) {
      item.status = "mismatch";
      item.reason = "account";
    } else {
      item.status = "ok";
    }
    out.push(item);
  }
  const statuses = out.map((item) => item.status);
  const status = !out.length || statuses.every((value) => value === "unknown") ? "unknown"
    : statuses.includes("mismatch") ? "mismatch"
      : statuses.some((value) => value === "partial" || value === "unknown") ? "partial"
        : "ok";
  const bad = out.find((item) => item.status === "mismatch");
  return { status, samples: out, ...(bad ? { reason: describeMismatch(bad, { magpieId, model, account }) } : {}) };
}

// 给记录和界面用的一句话说明（中英各一）。
export function describeMismatch(item, want) {
  const got = [item.provider, item.model].filter(Boolean).join("/") || "?";
  const who = item.who || item.account || "";
  if (item.reason === "account") {
    return {
      zh: `样本 ${item.index + 1} 不是由指定账号 ${want.account} 应答的（实际：${who || "未知账号"}），这次检测不下结论。`,
      en: `Sample ${item.index + 1} was not answered by the chosen account ${want.account} (it was ${who || "an unknown account"}); no verdict for this run.`,
    };
  }
  return {
    zh: `样本 ${item.index + 1} 实际由 ${got}${who ? `（${who}）` : ""} 应答，不是被测的 ${want.magpieId}/${want.model}，这次检测不下结论。`,
    en: `Sample ${item.index + 1} was answered by ${got}${who ? ` (${who})` : ""}, not ${want.magpieId}/${want.model}; no verdict for this run.`,
  };
}
