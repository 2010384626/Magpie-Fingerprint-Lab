// 能力实测的自定义题库：形状校验。单独成文件，store 引用它时不会把整个实测模块拉进来。
import { randomBytes } from "node:crypto";

export const MATCH_KINDS = ["number", "exact", "contains", "regex", "manual"];
const newId = (prefix) => `${prefix}_${randomBytes(6).toString("base64url")}`;

// 题库：{ prompts: [{ id, name, text, builtin? }], questions: [{ id, title, prompt, answer, match, builtin? }], seen: [内置条目 id] }。
// 内置条目第一次出现时放进列表，之后和自己加的一样可以改、删、排序；seen 记下已经放进过的内置 id，删掉的不会再回来。
// builtin 只标“没改过的内置条目”（名字跟着界面语言），改过就去掉。
export function repairCaps(input) {
  const raw = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  const list = (value) => (Array.isArray(value) ? value.filter((item) => item && typeof item === "object") : []);
  const text = (value, max) => (typeof value === "string" ? value.slice(0, max) : "");
  const unique = (items) => items.filter((item, index) => items.findIndex((other) => other.id === item.id) === index);
  const flag = (item) => (item.builtin === true ? { builtin: true } : {});
  const out = {
    prompts: unique(list(raw.prompts).map((item) => ({ id: text(item.id, 80) || newId("cp"), name: text(item.name, 80) || "提示词", text: text(item.text, 20000), ...flag(item) }))
      .filter((item) => item.text.trim())),
    questions: unique(list(raw.questions).map((item) => ({
      id: text(item.id, 80) || newId("cq"),
      title: text(item.title, 80) || "题目",
      prompt: text(item.prompt, 20000),
      answer: text(item.answer, 2000),
      match: MATCH_KINDS.includes(item.match) ? item.match : "contains",
      ...flag(item),
    })).filter((item) => item.prompt.trim())),
  };
  if (Array.isArray(raw.seen)) out.seen = [...new Set(raw.seen.filter((id) => typeof id === "string" && id && id.length <= 80))].slice(0, 200);
  return out;
}

// 把还没放进过的内置条目放进题库（旧数据没有 seen：内置的都放到最前面，保持原来的顺序）。返回有没有改动。
export function seedBuiltins(caps, builtinPrompts, builtinQuestions) {
  const seen = new Set(caps.seen || []);
  let changed = !Array.isArray(caps.seen);
  const seed = (key, builtins) => {
    const fresh = builtins.filter((item) => !seen.has(item.id) && !caps[key].some((own) => own.id === item.id));
    for (const item of builtins) seen.add(item.id);
    if (!fresh.length) return;
    caps[key] = [...fresh.map((item) => ({ ...item, builtin: true })), ...caps[key]];
    changed = true;
  };
  seed("prompts", builtinPrompts);
  seed("questions", builtinQuestions);
  caps.seen = [...seen];
  return changed;
}
