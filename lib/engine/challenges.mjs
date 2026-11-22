// 提示词生成：在上游 SDK 之上补「指定语言」和「避开已用数量」。
// SDK 的 generateChallenges 不能选语言，返回值也不带语言码，所以反复生成、按文字判定语言来筛。
// 语言模板见 lm-detector 的 shared/challenge-browser.js（MIT，Copyright (c) 2026 xqy2006）。

export const LANGS = [
  { code: "zh", name: { zh: "中文", en: "Chinese" } },
  { code: "en", name: { zh: "英文", en: "English" } },
  { code: "ja", name: { zh: "日文", en: "Japanese" } },
  { code: "ko", name: { zh: "韩文", en: "Korean" } },
  { code: "fr", name: { zh: "法文", en: "French" } },
];

const LANG_CODES = new Set(LANGS.map((lang) => lang.code));
// 每次调用 SDK 最多拿 3 条；5 种语言各 1/5，指定语言时平均 5 次左右凑齐 3 条，400 次足够保守。
const MAX_ATTEMPTS = 400;
const SDK_BATCH = 3;
const MAX_COUNT = 12;

const FRENCH_LETTERS = /[éèàùçâêîôûëïüœ]/i;
const FRENCH_WORDS = /(?:^|[^\p{L}])(?:choisissez|entiers|veuillez|nombres|séparez|donnez)(?:[^\p{L}]|$)|\sde\s|\sà\s|\sles\s|\sdes\s/iu;

/**
 * 从文字判定提示词语言。中日韩提示词里都夹着 Python、API 这类拉丁词，所以先看文字系统：
 * 谚文 → ko；假名 → ja；有汉字无假名 → zh；只有拉丁字母再区分法语和英语。
 */
export function detectLang(prompt) {
  const text = String(prompt ?? "");
  if (/\p{Script=Hangul}/u.test(text)) return "ko";
  if (/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text)) return "ja";
  if (/\p{Script=Han}/u.test(text)) return "zh";
  if (/[a-z]/i.test(text)) return FRENCH_LETTERS.test(text) || FRENCH_WORDS.test(text) ? "fr" : "en";
  return "other";
}

/**
 * generateChallenges({ sdk, count = 3, lang?, excludeCounts = [], excludeLangs = [], distinctLangs? })
 *   -> [{ id, expected_count, prompt, lang, fallback? }]
 * lang 为 'zh'|'en'|'ja'|'ko'|'fr'；undefined / 'random' / 未知值 = 随机。
 * 随机时，一次生成的几道提示词语种互不相同（distinctLangs，默认开；可用语种不够分时尽量摊开，先每种用一次再重复），
 * 也不会用 excludeLangs 里的语种——单独更换三道里的一道时，把另外两道的语种传进来。指定了 lang 时这两条都不起作用。
 * 次数用尽仍凑不齐时，用已生成但不完全满足条件的补上，并在这些条目上标 fallback: true。
 */
export function generateChallenges({ sdk, count = 3, lang, excludeCounts = [], excludeLangs = [], distinctLangs = true } = {}) {
  if (typeof sdk?.generateChallenges !== "function") throw new Error("generateChallenges: sdk is required.");
  const wanted = Math.min(MAX_COUNT, Math.max(1, Number.isSafeInteger(count) ? count : 3));
  const language = LANG_CODES.has(lang) ? lang : undefined;
  const excluded = new Set((Array.isArray(excludeCounts) ? excludeCounts : []).map(Number));
  const bannedLangs = new Set(language ? [] : (Array.isArray(excludeLangs) ? excludeLangs : []).filter((code) => LANG_CODES.has(code)));
  if (bannedLangs.size >= LANG_CODES.size) bannedLangs.clear();
  // 互不相同：每种语种最多用 cap 次。可用的语种不够分时（比如只允许两种却要三道），
  // 就尽量摊开，先把每种都用上一次再重复，而不是三道全是同一种。
  const spread = !language && distinctLangs !== false;
  const cap = Math.ceil(wanted / Math.max(1, LANG_CODES.size - bannedLangs.size));
  const usedLangs = new Map();
  const chosen = [];
  const used = new Set();
  // 备用池：语言对但数量撞了的排前面，其余排后面。
  const spare = [];
  for (let attempt = 0; attempt < MAX_ATTEMPTS && chosen.length < wanted; attempt++) {
    for (const item of sdk.generateChallenges(SDK_BATCH)) {
      if (chosen.length >= wanted) break;
      const itemLang = detectLang(item.prompt);
      const langOk = language ? itemLang === language : !bannedLangs.has(itemLang) && !(spread && (usedLangs.get(itemLang) || 0) >= cap);
      const countOk = !excluded.has(item.expected_count) && !used.has(item.expected_count);
      if (langOk && countOk) {
        used.add(item.expected_count);
        usedLangs.set(itemLang, (usedLangs.get(itemLang) || 0) + 1);
        chosen.push({ ...item, lang: itemLang });
      } else if (spare.length < 64) {
        spare.push({ ...item, lang: itemLang, rank: (langOk ? 0 : 2) + (countOk ? 0 : 1) });
      }
    }
  }
  if (chosen.length < wanted) {
    spare.sort((a, b) => a.rank - b.rank);
    for (const { rank: _rank, ...item } of spare) {
      if (chosen.length >= wanted) break;
      chosen.push({ ...item, fallback: true });
    }
  }
  // SDK 的 id 序号在每次调用内从 1 起算，跨多次调用会重复；统一重写。
  return chosen.map((item, index) => ({ ...item, id: `probe-${index + 1}-${crypto.randomUUID()}` }));
}
