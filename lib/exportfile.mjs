// 导出 JSON 落盘：默认写到电脑的“下载”文件夹，设置里可以换成自定义目录。
// 文件名只用 ASCII 字母、数字和 -，各系统都能存；同名时默默加 -2、-3，不覆盖。
import { accessSync, constants, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import os from "node:os";

// Linux 桌面的“下载”目录可能是本地化名字（如 ~/下载），写在 user-dirs.dirs 里。
function xdgDownloadDir(home) {
  try {
    const text = readFileSync(join(process.env.XDG_CONFIG_HOME || join(home, ".config"), "user-dirs.dirs"), "utf8");
    const match = text.match(/^\s*XDG_DOWNLOAD_DIR\s*=\s*"([^"]+)"/m);
    if (!match) return null;
    const dir = match[1].replace(/^\$HOME/, home);
    return isAbsolute(dir) && dir !== home ? dir : null;
  } catch {
    return null;
  }
}

export function defaultExportDir() {
  const home = os.homedir();
  if (process.platform === "linux") {
    const xdg = xdgDownloadDir(home);
    if (xdg) return xdg;
  }
  return join(home, "Downloads");
}

/** 设置里填的目录：支持 ~ 开头；不是绝对路径返回 null。空串表示用默认目录。 */
export function normalizeExportDir(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return "";
  const expanded = raw === "~" ? os.homedir() : raw.replace(/^~(?=[\\/])/, os.homedir());
  return isAbsolute(expanded) ? resolve(expanded) : null;
}

/** 目录不存在就建；建不了或不可写抛错。 */
export function ensureWritableDir(dir) {
  mkdirSync(dir, { recursive: true });
  accessSync(dir, constants.W_OK);
  return dir;
}

const slug = (value, max = 48) => String(value ?? "").toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/-{2,}/g, "-").replace(/^[-.]+|[-.]+$/g, "").slice(0, max).replace(/[-.]+$/, "");
const pad = (n) => String(n).padStart(2, "0");
// 本机时间，精确到秒：20261122-191605
export function stamp(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

/** 单条：fingerprint-<供应商>-<模型>-<完成时间>；多条：fingerprint-<模型或 mixed>-<N>runs-<导出时间>。 */
export function exportBaseName(runs, now = Date.now()) {
  if (runs.length === 1) {
    const run = runs[0];
    const parts = [slug(run.target?.providerId, 32), slug(run.target?.model)].filter(Boolean);
    return ["fingerprint", ...parts, stamp(run.finishedAt || run.createdAt || now)].join("-");
  }
  const models = new Set(runs.map((run) => run.target?.model || ""));
  const model = models.size === 1 ? slug([...models][0]) : "";
  return ["fingerprint", model || "mixed", `${runs.length}runs`, stamp(now)].join("-");
}

/** 写文件，返回完整路径。flag "wx" 保证不会覆盖已有文件，撞名就往后编号。 */
export function writeExport(dir, base, text) {
  ensureWritableDir(dir);
  for (let n = 1; n < 1000; n++) {
    const file = join(dir, `${base}${n === 1 ? "" : `-${n}`}.json`);
    if (existsSync(file)) continue;
    try {
      writeFileSync(file, text, { encoding: "utf8", flag: "wx" });
      return file;
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
    }
  }
  throw new Error("too many files with the same name");
}
