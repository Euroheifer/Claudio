// 让服务端的 fetch 跟随 Windows 系统代理（Clash 之类），和 Edge 的行为一致。
// 已经设了 HTTP(S)_PROXY 就以它为准。NODE_USE_ENV_PROXY 要在进程启动前设好，
// 单文件 exe 做不到，所以自己给 fetch 换 dispatcher。
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Agent, Dispatcher, ProxyAgent, setGlobalDispatcher } from 'undici';
import { systemExe } from './browser.js';

const REG_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
const DIRECT = { http: null, https: null, bypass: [] };
const LOOPBACK = /^(localhost|.*\.localhost|127(\.\d+){3}|\[?::1\]?)$/i;
// 网易云的接口走 axios，不吃系统代理；音频也保持直连，免得两边出口地区不一样
const NETEASE = ['*.163.com', '*.126.net'];

const proxyUrl = s => (/^\w+:\/\//.test(s) ? s : `http://${s}`);

// ProxyServer 两种写法："host:port"，或 "http=a:1;https=b:2;socks=c:3"
function parseServer(value) {
  if (!value.includes('=')) return { http: proxyUrl(value), https: proxyUrl(value) };
  const by = Object.fromEntries(value.split(';').filter(p => p.includes('=')).map(p => {
    const [scheme, ...rest] = p.split('=');
    return [scheme.trim().toLowerCase(), rest.join('=').trim()];
  }));
  return { http: by.http ? proxyUrl(by.http) : null, https: by.https ? proxyUrl(by.https) : null };
}

// 吃 `reg query` 的输出
export function parseRegistry(text) {
  const values = Object.fromEntries(
    [...text.matchAll(/^\s+(\w+)\s+REG_\w+[ \t]+(.*?)\s*$/gm)].map(m => [m[1], m[2]]));
  const pac = values.AutoConfigURL || null;
  const server = values.ProxyServer?.trim();
  if (Number(values.ProxyEnable ?? 0) !== 1 || !server) return { ...DIRECT, pac };
  const bypass = (values.ProxyOverride ?? '').split(';').map(s => s.trim()).filter(Boolean);
  return { ...parseServer(server), bypass: [...bypass, ...NETEASE], pac };
}

export function parseEnv(env) {
  const get = k => env[k] || env[k.toLowerCase()] || null;
  const http = get('HTTP_PROXY');
  const https = get('HTTPS_PROXY');
  if (!http && !https) return null;
  // NO_PROXY 的 example.com 和 .example.com 都包含子域名
  const bypass = (get('NO_PROXY') ?? '').split(/[\s,]+/).filter(Boolean)
    .flatMap(s => (s === '*' ? ['*'] : [s.replace(/^\*?\./, ''), `*.${s.replace(/^\*?\./, '')}`]));
  return { http: http && proxyUrl(http), https: https && proxyUrl(https), bypass };
}

function bypassed(url, bypass) {
  if (LOOPBACK.test(url.hostname)) return true;
  const port = url.port || (url.protocol === 'https:' ? '443' : '80');
  return bypass.some(entry => {
    if (entry.toLowerCase() === '<local>') return !/[.:]/.test(url.hostname);
    const [, scheme, host, onlyPort] = entry.match(/^(?:(\w+):\/\/)?(.*?)(?::(\d+))?$/);
    if (scheme && `${scheme.toLowerCase()}:` !== url.protocol) return false;
    if (onlyPort && onlyPort !== port) return false;
    const re = host.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*');
    return new RegExp(`^${re}$`, 'i').test(url.hostname);
  });
}

// → 代理地址，或 null（直连）
export function proxyFor(url, proxy) {
  const u = new URL(url);
  return bypassed(u, proxy.bypass) ? null : proxy[u.protocol.slice(0, -1)] ?? null;
}

// claude CLI 只认环境变量
export function toEnv({ http, https, bypass }) {
  if (!http && !https) return {};
  const hosts = bypass.map(s => s.replace(/^\*\./, '.')).filter(s => /^[\w.:-]+$/.test(s));
  return {
    ...(http && { HTTP_PROXY: http }),
    ...(https && { HTTPS_PROXY: https }),
    NO_PROXY: ['localhost', '127.0.0.1', '::1', ...hosts].join(','),
  };
}

async function readRegistry() {
  if (process.platform !== 'win32') return DIRECT;
  const { stdout } = await promisify(execFile)(systemExe('System32\\reg.exe'), ['query', REG_KEY],
    { windowsHide: true, timeout: 3000 });
  return parseRegistry(stdout);
}

// Clash 可能在 Claudio 之后才打开，所以要用的时候重读一次，但不用每次都读
export function systemProxy({ env = process.env, read = readRegistry, maxAgeMs = 5000 } = {}) {
  const fromEnv = parseEnv(env);
  let current = fromEnv ?? DIRECT;
  let readAt = -Infinity;
  let pending = null;
  let logged = '';

  async function refresh() {
    try { current = await read(); }
    catch (e) { console.error(`[proxy] cannot read the system proxy: ${e.message}`); }
    readAt = performance.now();
    pending = null;
    const line = `http=${current.http ?? '-'} https=${current.https ?? '-'}`
      + (current.pac ? '; PAC script is not supported' : '');
    if (line !== logged) console.log(`[proxy] ${line}`);
    logged = line;
    return current;
  }

  return async () => {
    if (fromEnv || performance.now() - readAt < maxAgeMs) return current;
    return pending ??= refresh();
  };
}

class SystemProxyDispatcher extends Dispatcher {
  #direct = new Agent();
  #agents = new Map();
  #proxy;

  constructor(proxy) {
    super();
    this.#proxy = proxy;
  }

  dispatch(opts, handler) {
    this.#proxy().then(proxy => {
      const uri = proxyFor(opts.origin, proxy);
      if (uri && !this.#agents.has(uri)) this.#agents.set(uri, new ProxyAgent(uri));
      (uri ? this.#agents.get(uri) : this.#direct).dispatch(opts, handler);
    }).catch(e => handler.onError(e)); // 比如代理地址写得不对
    return true;
  }
}

// proxy: systemProxy() 的返回值。之后全局的 fetch 都按它走
export function installProxy(proxy) {
  setGlobalDispatcher(new SystemProxyDispatcher(proxy));
}
