import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import * as config from './config.js';

const isFile = p => { try { return fs.statSync(p).isFile(); } catch { return false; } };
const listDir = p => { try { return fs.readdirSync(p); } catch { return []; } };

function regQuery(key) {
  try {
    const out = execFileSync(path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32\\reg.exe'), ['query', key],
      { windowsHide: true, timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
    // 中文 Windows 上 reg.exe 输出的是 GBK，用户名可能是汉字
    try { return new TextDecoder('utf-8', { fatal: true }).decode(out); } catch { return new TextDecoder('gbk').decode(out); }
  } catch { return ''; }
}

// npm 装的 claude.cmd 只是个壳，真正要跑的在它最后一行："%dp0%\node_modules\…\claude.exe" %*
function unwrapShim(shim, { env, exists, readText }) {
  const dir = path.win32.dirname(shim);
  const target = readText(shim).match(/"%(?:~dp0|dp0%)\\([^"%]+\.(?:exe|[cm]?js))"\s+%\*/i)?.[1];
  if (!target) return null;
  const file = path.win32.join(dir, target);
  if (/\.exe$/i.test(file)) return { file, args: [] };
  const node = [dir, ...pathDirs(env), path.win32.join(env.ProgramFiles ?? 'C:\\Program Files', 'nodejs')]
    .map(d => path.win32.join(d, 'node.exe')).find(p => exists(p));
  return node ? { file: node, args: [file] } : null;
}

const pathDirs = env => (env.PATH ?? env.Path ?? '').split(';')
  .map(d => d.trim().replace(/^"|"$/g, '')).filter(d => path.win32.isAbsolute(d));

// Claudio 开着的时候装的程序，新的 PATH 只有注册表里有
function freshEnv(env, readRegistry) {
  const [machine, user] = ['HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment', 'HKCU\\Environment']
    .map(key => Object.fromEntries([...readRegistry(key).matchAll(/^ +(\S.*?) +REG_(?:EXPAND_)?SZ +(.*?)\r?$/gm)]
      .map(m => [m[1].toLowerCase(), m[2]])));
  const vars = { ...Object.fromEntries(Object.entries(env).map(([k, v]) => [k.toLowerCase(), v])), ...machine, ...user };
  const PATH = [machine.path, user.path].filter(Boolean).join(';')
    .replace(/%([^%;]+)%/g, (all, name) => vars[name.toLowerCase()] ?? all);
  return { ...env, PATH };
}

// 官方安装脚本和各种包管理器放 claude 的地方。PATH 里有的（scoop、pnpm、bun、nvm-windows）不用列
function installDirs({ USERPROFILE, APPDATA, LOCALAPPDATA, ProgramFiles }, list) {
  const under = (root, ...dirs) => (root ? dirs.map(d => path.win32.join(root, d)) : []);
  // 没开开发者模式时 WinGet 建不了 Links 里的链接，只有带来源后缀的文件夹
  const winget = root => [
    path.win32.join(root, 'Links'),
    ...list(path.win32.join(root, 'Packages')).filter(d => /^Anthropic\.ClaudeCode(_|$)/i.test(d))
      .map(d => path.win32.join(root, 'Packages', d)),
  ];
  return [
    ...under(USERPROFILE, '.local\\bin'),
    ...under(APPDATA, 'npm'),
    ...under(LOCALAPPDATA, 'Microsoft\\WinGet').flatMap(winget),
    ...under(ProgramFiles, 'WinGet').flatMap(winget),
    ...under(APPDATA, 'fnm\\aliases\\default'), // fnm 只在终端里改 PATH
    ...under(LOCALAPPDATA, 'Volta\\tools\\image\\packages\\@anthropic-ai\\claude-code'), // PATH 里的只是 volta run 的壳
  ];
}

// Claude 桌面应用也叫 claude.exe，还会在 WindowsApps 里放一个别名，排在 PATH 前面
const isDesktopApp = p => /\\(WindowsApps|AnthropicClaude)\\/i.test(p);

// 找到能直接 spawn 的 claude → { file, args }，找不到返回 null。
// Windows 上不能把 .cmd 交给 cmd.exe：提示词是多行的，而且里面有用户输入，引号没法保证安全。
export function resolveClaude(bin, {
  platform = process.platform, env = process.env, exists = isFile, readText = p => fs.readFileSync(p, 'utf8'),
  list = listDir, readRegistry = regQuery,
} = {}) {
  // 资源管理器的「复制文件地址」会带引号
  const wanted = String(bin ?? '').trim().replace(/^"(.*)"$/, '$1') || 'claude';
  if (platform !== 'win32') return { file: wanted, args: [] };

  const search = (bases, env) => {
    for (const base of bases) {
      if (isDesktopApp(base)) continue;
      const stem = base.replace(/\.(exe|cmd|ps1)$/i, '');
      if (!/\.(cmd|ps1)$/i.test(base) && exists(`${stem}.exe`)) return { file: `${stem}.exe`, args: [] };
      if (exists(`${stem}.cmd`)) {
        const real = unwrapShim(`${stem}.cmd`, { env, exists, readText });
        if (real && exists(real.file)) return real;
      }
    }
    return null;
  };
  if (/[\\/]/.test(wanted)) return search([wanted.replaceAll('/', '\\')], env);

  const everywhere = env => search([...pathDirs(env), ...installDirs(env, list)].map(d => path.win32.join(d, wanted)), env);
  return everywhere(env) ?? everywhere(freshEnv(env, readRegistry));
}

// 命令单独占一行，方便复制
export function notFound(bin, platform = process.platform) {
  if (/[\\/]/.test(bin ?? '')) {
    return `找不到 Claude Code，DJ 说不了话。Settings 里填的位置不对：${bin}\n`
      + '把那一栏清空，Claudio 会自己找。Claude 桌面应用是另一个程序，填它没有用。';
  }
  if (platform !== 'win32') {
    return '找不到 Claude Code，DJ 说不了话。它和 Claude 桌面应用是两个程序，要单独装。打开终端，粘贴这行后回车：\n'
      + 'curl -fsSL https://claude.ai/install.sh | bash\n'
      + '装完重新打开终端，运行 claude，按提示登录。装在别处的话，到 Settings 里填上它的完整路径。';
  }
  return '找不到 Claude Code，DJ 说不了话。它和 Claude 桌面应用是两个程序，要单独装：\n'
    + '① 在开始菜单搜索 PowerShell 并打开，粘贴这行后回车：\n'
    + 'irm https://claude.ai/install.ps1 | iex\n'
    + '② 装完重新打开 PowerShell，运行 claude，按提示登录（说找不到命令的话，运行 ~\\.local\\bin\\claude）\n'
    + '③ 回来再跟 DJ 说句话，不用重启 Claudio\n'
    + '已经装过的话，在 PowerShell 里运行 where.exe claude，把显示的路径填到 Settings 里。';
}

// 官方安装脚本不改 PATH，直接运行 claude 可能找不到，所以给完整路径
export function notLoggedIn({ file, args }, platform = process.platform) {
  const win = platform === 'win32';
  const command = win ? `& ${[file, ...args].map(s => `'${s.replaceAll("'", "''")}'`).join(' ')}` : file;
  return `Claude Code 还没登录（在 Claude 桌面应用里登录不算）。打开${win ? ' PowerShell' : '终端'}，粘贴这行后回车，按提示登录：\n`
    + `${command}\n登录好了，回来再跟 DJ 说句话。`;
}

// 桌面版用它把系统代理交给 claude
let extraEnv = async () => ({});
export function setExtraEnv(fn) { extraEnv = fn; }

// 只要一个会说话的 DJ：不载入编程用的提示词、工具、插件和 MCP（那些有三万多 token，每句话都要重读一遍）。
// 登录、模型、~/.claude/settings.json 里的代理和自定义地址照常生效。
const LEAN = [
  ['--safe-mode'],
  ['--strict-mcp-config'],
  ['--tools='],
  ['--effort', 'low'],
  ['--no-session-persistence'],
  ['--include-partial-messages'],
];
const unsupported = new Set(); // 旧版 claude 不认识的选项，碰到一次就不再给

// onSay(目前写出来的 say)：边写边回报
export async function askClaude({ prompt, system, onSay, timeoutMs = 120_000 } = {}) {
  const bin = config.get('claudeBin');
  const claude = resolveClaude(bin); // 每次都重新找：刚装好的不用重启就能用
  if (!claude) throw new Error(notFound(bin));
  const env = { ...process.env, ...await extraEnv() };

  // Windows 的命令行最长 32767 个字符，口味语料一长就超了，所以用文件传
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'claudio-'));
  const file = path.join(tmp, 'system.md');
  fs.writeFileSync(file, system ?? '');
  const required = ['-p', '--output-format', 'stream-json', '--verbose', '--system-prompt-file', file];
  try {
    for (;;) {
      const lean = LEAN.filter(([flag]) => !unsupported.has(flag));
      try {
        return await runClaude(claude, [...required, ...lean.flat()], { env, prompt, onSay, timeoutMs });
      } catch (e) {
        const unknown = /unknown option '([^']+)'/.exec(e.message)?.[1];
        if (!lean.some(([flag]) => flag === unknown)) throw e;
        unsupported.add(unknown);
      }
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function runClaude(claude, args, { env, prompt, onSay, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const cp = spawn(claude.file, [...claude.args, ...args], { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    cp.stdout.setEncoding('utf8'); // 汉字可能正好被切在两个 chunk 中间
    cp.stderr.setEncoding('utf8');

    let err = '';
    let other = '';      // stdout 里不是 JSON 的行，出错时可能就是原因
    let result = null;   // 最后那条 { type: 'result' }
    let written = '';
    let said = '';
    const timer = setTimeout(() => {
      cp.kill('SIGTERM');
      reject(new Error(`claude timeout after ${timeoutMs}ms`));
    }, timeoutMs);

    const onLine = line => {
      let msg;
      try { msg = JSON.parse(line); } catch { other += `${line}\n`; return; }
      if (msg.type === 'result') result = msg;
      const delta = msg.type === 'stream_event' && msg.event?.delta;
      if (!onSay || delta?.type !== 'text_delta') return;
      written += delta.text;
      const say = partialSay(written);
      if (say && say !== said) onSay(said = say);
    };
    const lines = readline.createInterface({ input: cp.stdout, crlfDelay: Infinity });
    lines.on('line', onLine);
    const allRead = once(lines, 'close');

    cp.stderr.on('data', d => { err += d; });
    cp.stdin.on('error', () => {}); // claude 没读完就退出了：原因看退出码，别让 EPIPE 弄崩整个进程
    cp.on('error', e => {
      clearTimeout(timer);
      reject(e.code === 'ENOENT' ? new Error(notFound(config.get('claudeBin'))) : e);
    });
    cp.on('close', async code => {
      clearTimeout(timer);
      await allRead;
      if (code === 0 && result && !result.is_error) return resolve(parseDjResponse(result.result ?? ''));
      const detail = result?.result || err || other;
      if (/\/login|not logged in|invalid api key/i.test(detail)) {
        return reject(new Error(notLoggedIn(claude)));
      }
      reject(new Error(`claude exited ${code}: ${detail.trim().slice(0, 500) || '没有回复'}`));
    });

    cp.stdin.end(prompt ?? '');
  });
}

// 从还没写完的 JSON 里取出 say 目前的内容
export function partialSay(text) {
  const body = /"say"\s*:\s*"((?:[^"\\]|\\u[0-9a-f]{4}|\\[^u])*)/i.exec(text)?.[1];
  try { return body ? JSON.parse(`"${body}"`) : ''; } catch { return ''; }
}

function parseDjResponse(text) {
  const fenced = text.match(/```(?:json)?\s*(\{[\s\S]*?\})\s*```/);
  const candidate = fenced ? fenced[1] : text.match(/\{[\s\S]*\}/)?.[0];
  if (candidate) {
    try {
      const obj = JSON.parse(candidate);
      return {
        ...obj,
        say: typeof obj.say === 'string' ? obj.say : text,
        play: Array.isArray(obj.play) ? obj.play : [],
        add: obj.add === true,
        reason: typeof obj.reason === 'string' ? obj.reason : '',
      };
    } catch {}
  }
  return { say: text, play: [], reason: '' };
}
