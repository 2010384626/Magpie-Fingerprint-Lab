// 载入检测器 SDK（lmfpd-sdk）：优先数据目录里已下载的较新版本，否则用 vendor 里内置的那份。
// 更新只在「下次启动」生效：运行中不换模块，免得一次检测前后用了两套算法。

import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";

export const SDK_PACKAGE = "lmfpd-sdk";
export const SDK_REGISTRIES = ["https://registry.npmjs.org", "https://registry.npmmirror.com"];
/** 引擎用到的 SDK 导出；下载的版本缺任何一个都不采用。 */
export const SDK_EXPORTS = ["DEFAULT_DATA_URLS", "buildRequest", "generateChallenges", "loadDetector", "parseNumbers"];

const VENDOR_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "vendor", "lmfpd-sdk");
const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const MAX_TARBALL_BYTES = 16 * 1024 * 1024;
const MAX_UNPACKED_BYTES = 64 * 1024 * 1024;
const REGISTRY_TIMEOUT_MS = 10000;
const TARBALL_TIMEOUT_MS = 60000;

// 让 bank.info() 能报出 SDK 版本，而不用每个调用方都把版本号再传一遍。
const versions = new WeakMap();
/** loadSdk 载入过的 SDK 模块对应的版本号；不认识的对象返回 null。 */
export const sdkVersionOf = (sdk) => (sdk && typeof sdk === "object" ? (versions.get(sdk) ?? null) : null);

const message = (error) => (error instanceof Error ? error.message : String(error));
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** 比较两个语义化版本号：a>b 为正，a<b 为负。不是合法版本号的一方算更小。 */
export function compareSemver(a, b) {
  const left = SEMVER.exec(String(a ?? ""));
  const right = SEMVER.exec(String(b ?? ""));
  if (!left || !right) return (left ? 1 : 0) - (right ? 1 : 0);
  for (let index = 1; index <= 3; index++) {
    const diff = Number(left[index]) - Number(right[index]);
    if (diff) return diff;
  }
  // 带预发布标记的版本低于同号的正式版。
  if (!left[4] || !right[4]) return (left[4] ? 0 : 1) - (right[4] ? 0 : 1);
  const leftParts = left[4].split(".");
  const rightParts = right[4].split(".");
  for (let index = 0; index < Math.max(leftParts.length, rightParts.length); index++) {
    const x = leftParts[index];
    const y = rightParts[index];
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1;
    const xNumeric = /^\d+$/.test(x);
    const yNumeric = /^\d+$/.test(y);
    if (xNumeric && yNumeric) {
      if (Number(x) !== Number(y)) return Number(x) - Number(y);
    } else if (xNumeric !== yNumeric) {
      return xNumeric ? -1 : 1;
    } else if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  return 0;
}

function vendorVersion() {
  try {
    const version = JSON.parse(readFileSync(join(VENDOR_DIR, "package.json"), "utf8")).version;
    return SEMVER.test(String(version)) ? String(version) : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

const sdkDir = (dataDir) => join(String(dataDir), "sdk");

/** 读 <dataDir>/sdk/current.json；只有版本号合法、文件在、内容哈希对得上才算数。 */
function readInstalled(dataDir) {
  if (!dataDir) return null;
  try {
    const current = JSON.parse(readFileSync(join(sdkDir(dataDir), "current.json"), "utf8"));
    const version = String(current?.version ?? "");
    if (!SEMVER.test(version)) return null;
    const file = join(sdkDir(dataDir), version, "index.js");
    if (!existsSync(file)) return null;
    if (typeof current.sha256 === "string" && sha256(readFileSync(file)) !== current.sha256) return null;
    return { version, file };
  } catch {
    return null;
  }
}

function assertExports(sdk) {
  for (const name of SDK_EXPORTS) {
    const value = sdk?.[name];
    const ok = name === "DEFAULT_DATA_URLS" ? Array.isArray(value) && value.length > 0 : typeof value === "function";
    if (!ok) throw new Error(`The SDK does not export ${name}.`);
  }
}

/**
 * loadSdk({ dataDir }) -> { sdk, version, source: 'vendor'|'downloaded' }
 * 下载的版本只有比 vendor 新、且能正常载入时才用；任何一步出错都退回 vendor。
 */
export async function loadSdk({ dataDir } = {}) {
  const vendor = vendorVersion();
  const installed = readInstalled(dataDir);
  if (installed && compareSemver(installed.version, vendor) > 0) {
    try {
      const sdk = await import(pathToFileURL(installed.file).href);
      assertExports(sdk);
      versions.set(sdk, installed.version);
      return { sdk, version: installed.version, source: "downloaded" };
    } catch {
      // 下载的版本坏了：用内置的。
    }
  }
  const sdk = await import(pathToFileURL(join(VENDOR_DIR, "index.js")).href);
  assertExports(sdk);
  versions.set(sdk, vendor);
  return { sdk, version: vendor, source: "vendor" };
}

async function fetchBytes(fetchImpl, url, timeoutMs, limit) {
  const response = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs), redirect: "follow" });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > limit) throw new Error(`response is too large (${bytes.length} bytes)`);
  return bytes;
}

/** 校验 npm 的 dist.integrity（SRI，取其中的 sha512）。 */
export function verifyIntegrity(bytes, integrity) {
  const entry = String(integrity ?? "")
    .split(/\s+/)
    .find((item) => item.startsWith("sha512-"));
  if (!entry) return false;
  const expected = entry.slice("sha512-".length).split("?")[0];
  return createHash("sha512").update(bytes).digest("base64") === expected;
}

/**
 * 极简 tar 读取：只取普通文件，返回 Map<路径, Buffer>。
 * 认 ustar 的 prefix 字段和 GNU 长文件名（L）；pax 扩展头（x/g）直接跳过，npm 的包用不到。
 */
export function readTar(buffer, wanted) {
  const files = new Map();
  const field = (offset, length) => {
    const slice = buffer.subarray(offset, offset + length);
    const end = slice.indexOf(0);
    return slice.subarray(0, end < 0 ? length : end).toString("utf8");
  };
  let offset = 0;
  let longName = "";
  while (offset + 512 <= buffer.length) {
    const header = buffer.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const size = Number.parseInt(field(offset + 124, 12).trim() || "0", 8);
    if (!Number.isSafeInteger(size) || size < 0) throw new Error("The tarball has a corrupt entry size.");
    const type = String.fromCharCode(header[156] || 48);
    const start = offset + 512;
    if (start + size > buffer.length) throw new Error("The tarball is truncated.");
    const prefix = field(offset + 345, 155);
    const name = longName || (prefix ? `${prefix}/` : "") + field(offset, 100);
    longName = "";
    if (type === "L") longName = buffer.subarray(start, start + size).toString("utf8").replace(/\0+$/, "");
    else if (type === "0" && (!wanted || wanted.includes(name))) files.set(name, Buffer.from(buffer.subarray(start, start + size)));
    offset = start + Math.ceil(size / 512) * 512;
  }
  return files;
}

/** 下载的模块只能依赖 node: 内置模块：它被放在数据目录里，那里解析不到任何 npm 包。 */
function checkModuleText(text) {
  for (const name of SDK_EXPORTS) {
    if (!text.includes(name)) throw new Error(`the package does not define ${name}`);
  }
  if (!/\bexport\s*\{/.test(text) && !/\bexport\s+(?:async\s+)?(?:function|const|class|var|let)\b/.test(text)) throw new Error("the package entry is not an ES module");
  const specifiers = [...text.matchAll(/^\s*import\s[^;'"]*?from\s*["']([^"']+)["']/gm), ...text.matchAll(/^\s*import\s*["']([^"']+)["']/gm)].map((match) => match[1]);
  const foreign = specifiers.find((specifier) => !specifier.startsWith("node:"));
  if (foreign) throw new Error(`the package imports "${foreign}", which is not a Node built-in`);
}

async function latestFromRegistry(fetchImpl) {
  const failures = [];
  for (const registry of SDK_REGISTRIES) {
    try {
      const bytes = await fetchBytes(fetchImpl, `${registry}/${SDK_PACKAGE}/latest`, REGISTRY_TIMEOUT_MS, 1024 * 1024);
      const meta = JSON.parse(bytes.toString("utf8"));
      if (meta?.name !== SDK_PACKAGE || !SEMVER.test(String(meta?.version ?? ""))) throw new Error("unexpected registry response");
      return meta;
    } catch (error) {
      failures.push(`${new URL(registry).host} (${message(error)})`);
    }
  }
  throw new Error(`Cannot reach the npm registry: ${failures.join(", ")}`);
}

async function install(dataDir, version, files, integrity) {
  const root = sdkDir(dataDir);
  const staging = join(root, `.staging-${randomBytes(6).toString("hex")}`);
  const target = join(root, version);
  try {
    await mkdir(staging, { recursive: true });
    await writeFile(join(staging, "index.js"), files.index);
    // 留着 package.json：其中的 "type": "module" 让 Node 把 index.js 当 ES 模块载入。
    await writeFile(join(staging, "package.json"), files.manifest);
    await rm(target, { recursive: true, force: true });
    await rename(staging, target);
    const pointer = join(root, `current.json.tmp-${randomBytes(6).toString("hex")}`);
    try {
      await writeFile(pointer, `${JSON.stringify({ version, sha256: sha256(files.index), integrity, installedAt: Date.now() }, null, 2)}\n`);
      await rename(pointer, join(root, "current.json"));
    } catch (error) {
      await rm(pointer, { force: true }).catch(() => {});
      throw error;
    }
  } catch (error) {
    await rm(staging, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

/**
 * checkSdkUpdate({ dataDir, fetch? }) -> { current, latest, updated, restartNeeded?, error? }
 * current：现在会被 loadSdk 载入的版本；latest：registry 上的最新版本（查不到时为 null）。
 * 较新则下载 tarball、按 dist.integrity(sha512) 校验、解出 package/index.js，写到 <dataDir>/sdk/<version>/，
 * 再原子更新 current.json。任何一步失败都不动现有版本，只在 error 里说明。
 * 新版本下次启动服务时才生效（restartNeeded: true）。
 */
export async function checkSdkUpdate({ dataDir, fetch: fetchImpl = globalThis.fetch } = {}) {
  const vendor = vendorVersion();
  const installed = readInstalled(dataDir);
  const current = installed && compareSemver(installed.version, vendor) > 0 ? installed.version : vendor;
  let latest = null;
  try {
    if (!dataDir) throw new Error("dataDir is required.");
    const meta = await latestFromRegistry(fetchImpl);
    latest = String(meta.version);
    if (compareSemver(latest, current) <= 0) return { current, latest, updated: false };

    const tarballUrl = String(meta.dist?.tarball ?? "");
    if (!/^https:\/\//i.test(tarballUrl)) throw new Error("the registry did not give an HTTPS tarball URL");
    if (!String(meta.dist?.integrity ?? "").includes("sha512-")) throw new Error("the registry did not give a sha512 integrity value");
    const tarball = await fetchBytes(fetchImpl, tarballUrl, TARBALL_TIMEOUT_MS, MAX_TARBALL_BYTES);
    if (!verifyIntegrity(tarball, meta.dist.integrity)) throw new Error("the tarball failed its integrity check");

    const files = readTar(gunzipSync(tarball, { maxOutputLength: MAX_UNPACKED_BYTES }), ["package/index.js", "package/package.json"]);
    const index = files.get("package/index.js");
    const manifest = files.get("package/package.json");
    if (!index || !manifest) throw new Error("the tarball does not contain package/index.js and package/package.json");
    const parsed = JSON.parse(manifest.toString("utf8"));
    if (parsed?.name !== SDK_PACKAGE || parsed?.version !== latest) throw new Error("the tarball's package.json does not match the registry entry");
    checkModuleText(index.toString("utf8"));

    await install(dataDir, latest, { index, manifest }, String(meta.dist.integrity));
    return { current, latest, updated: true, restartNeeded: true };
  } catch (error) {
    return { current, latest, updated: false, error: `SDK update failed: ${message(error)}` };
  }
}
