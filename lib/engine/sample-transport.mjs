import { execFile } from "node:child_process";
import http from "node:http";
import https from "node:https";
import { join } from "node:path";
import { Duplex, Readable } from "node:stream";
import { promisify } from "node:util";
import { createBrotliDecompress, createUnzip } from "node:zlib";

const exec = promisify(execFile);
const windowsLookups = new Map();

async function windowsProxy(origin) {
  if (process.platform !== "win32") return null;
  const cached = windowsLookups.get(origin);
  if (cached && cached.until > Date.now()) return cached.result;
  const shell = join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const command = "$ErrorActionPreference='Stop'; $dest=[uri]$env:FPLAB_PROXY_ORIGIN; $proxy=[Net.WebRequest]::GetSystemWebProxy().GetProxy($dest); if ($proxy -and $proxy -ne $dest) { $proxy.AbsoluteUri }";
  const result = exec(shell, ["-NoProfile", "-NonInteractive", "-Command", command], {
    windowsHide: true, timeout: 5000, env: { ...process.env, FPLAB_PROXY_ORIGIN: origin },
  }).then(({ stdout }) => stdout.trim() || null, () => {
    windowsLookups.delete(origin);
    throw new Error("无法读取 Windows 系统代理；请为插件进程设置 HTTPS_PROXY 或 NO_PROXY。");
  });
  windowsLookups.set(origin, { until: Date.now() + 60000, result });
  return result;
}

// 设置里的“检测代理”：mode = 'env'（跟随环境变量 / Windows 系统代理，默认）| 'custom'（用 url）| 'off'（直连）。
// 对插件全局生效（不再按供应商覆盖；第二个参数保留只为兼容旧调用）。
export function proxyChoice(settings, _providerId) {
  const mode = settings?.proxyMode;
  if (mode === "off") return { mode: "off" };
  if (mode === "custom" && settings?.proxyUrl) return { mode: "custom", url: settings.proxyUrl };
  return { mode: "env" };
}

const loopback = (host) => host === "localhost" || host.endsWith(".localhost") || /^127\.\d+\.\d+\.\d+$/.test(host) || host === "[::1]";

export async function sampleProxy(url, env = process.env, systemProxy = windowsProxy, choice = undefined) {
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (loopback(host)) return null;
  if (choice?.mode === "off") return null;
  if (choice?.mode === "custom" && choice.url) {
    if (!URL.canParse(choice.url) || !["http:", "https:"].includes(new URL(choice.url).protocol)) {
      throw new Error("检测代理地址无效；请使用 HTTP 或 HTTPS 代理。");
    }
    return choice.url;
  }
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  const bypass = (env.no_proxy || env.NO_PROXY || "").toLowerCase().split(/[\s,]+/).filter(Boolean);
  if (bypass.some((entry) => {
    if (entry === "*") return true;
    const [, pattern, onlyPort] = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(entry) || [];
    if (!pattern || (onlyPort && onlyPort !== port)) return false;
    const suffix = pattern.replace(/^\*?\./, "");
    return host === suffix || (suffix !== pattern && host.endsWith(`.${suffix}`));
  })) return null;
  const plain = env.http_proxy || env.HTTP_PROXY;
  const configured = (url.protocol === "https:" && (env.https_proxy || env.HTTPS_PROXY)) || plain || env.all_proxy || env.ALL_PROXY;
  const address = configured || await systemProxy(url.origin);
  if (!address) return null;
  if (!URL.canParse(address) || !["http:", "https:"].includes(new URL(address).protocol)) {
    throw new Error("取样代理地址无效；请使用 HTTP 或 HTTPS 代理。");
  }
  return address;
}

const redirects = new Set([301, 302, 303, 307, 308]);

function nodeRequest(url, init, proxy) {
  const transport = url.protocol === "https:" ? https : http;
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (proxy && !(major > 24 || (major === 24 && minor >= 5) || (major === 22 && minor >= 21))) {
    throw new Error("使用取样代理需要 Node 22.21+、24.5+ 或 magpie 的 Bun 宿主。");
  }
  const agent = proxy ? new transport.Agent({ proxyEnv: { HTTP_PROXY: proxy, HTTPS_PROXY: proxy } }) : false;
  return new Promise((resolve, reject) => {
    const request = transport.request(url, { method: init.method, headers: init.headers, signal: init.signal, agent }, (incoming) => {
      try {
        const status = incoming.statusCode;
        if (redirects.has(status) && incoming.headers.location) throw new Error("取样端点返回重定向，未转发请求。");
        let body = null;
        if ([204, 205, 304].includes(status)) incoming.resume();
        else {
          body = Readable.toWeb(incoming);
          const encoding = incoming.headers["content-encoding"]?.toLowerCase();
          const decoder = encoding === "br" ? createBrotliDecompress() : ["gzip", "deflate"].includes(encoding) ? createUnzip() : null;
          if (decoder) body = body.pipeThrough(Duplex.toWeb(decoder));
        }
        resolve(new Response(body, { status, statusText: incoming.statusMessage, headers: incoming.headers }));
      } catch (error) {
        incoming.destroy();
        reject(error);
      }
    });
    request.on("error", reject);
    request.end(init.body);
  });
}

export async function fetchSample(address, init, choice = undefined) {
  const url = new URL(address);
  const proxy = await sampleProxy(url, process.env, windowsProxy, choice);
  init.signal?.throwIfAborted();
  if (proxy && process.versions.bun) return fetch(url, { ...init, proxy });
  return nodeRequest(url, init, proxy);
}
