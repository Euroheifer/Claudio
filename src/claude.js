import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as config from './config.js';

const isFile = p => { try { return fs.statSync(p).isFile(); } catch { return false; } };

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

// 找到能直接 spawn 的 claude → { file, args }，找不到返回 null。
// Windows 上不能把 .cmd 交给 cmd.exe：提示词是多行的，而且里面有用户输入，引号没法保证安全。
export function resolveClaude(bin, {
  platform = process.platform, env = process.env, exists = isFile, readText = p => fs.readFileSync(p, 'utf8'),
} = {}) {
  // 资源管理器的「复制文件地址」会带引号
  const wanted = String(bin ?? '').trim().replace(/^"(.*)"$/, '$1') || 'claude';
  if (platform !== 'win32') return { file: wanted, args: [] };

  const win = path.win32;
  const named = /[\\/]/.test(wanted)
    ? [wanted]
    : [
      ...pathDirs(env).map(d => win.join(d, wanted)),
      env.USERPROFILE && win.join(env.USERPROFILE, '.local\\bin', wanted), // 官方安装脚本
      env.APPDATA && win.join(env.APPDATA, 'npm', wanted),
      env.LOCALAPPDATA && win.join(env.LOCALAPPDATA, 'Microsoft\\WinGet\\Links', wanted),
    ].filter(Boolean);

  for (const base of named) {
    const stem = base.replace(/\.(exe|cmd|ps1)$/i, '');
    if (!/\.(cmd|ps1)$/i.test(base) && exists(`${stem}.exe`)) return { file: `${stem}.exe`, args: [] };
    if (exists(`${stem}.cmd`)) {
      const real = unwrapShim(`${stem}.cmd`, { env, exists, readText });
      if (real && exists(real.file)) return real;
    }
  }
  return null;
}

const NOT_FOUND = '找不到 Claude Code，DJ 说不了话。请先安装 Claude Code（claude.com/claude-code），'
  + '在终端里运行一次 claude 完成登录；已经装了的话，到 Settings 里填上 claude 的完整路径。';

// 桌面版用它把系统代理交给 claude
let extraEnv = async () => ({});
export function setExtraEnv(fn) { extraEnv = fn; }

export async function askClaude({ prompt, system, timeoutMs = 120_000 } = {}) {
  const claude = resolveClaude(config.get('claudeBin'));
  if (!claude) throw new Error(NOT_FOUND);
  const env = { ...process.env, ...await extraEnv() };

  const args = [...claude.args, '-p', '--output-format', 'json'];
  let tmp = null;
  if (system && process.platform === 'win32') {
    // Windows 的命令行最长 32767 个字符，口味语料一长就超了，改用文件传
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'claudio-'));
    const file = path.join(tmp, 'system.md');
    fs.writeFileSync(file, system);
    args.push('--append-system-prompt-file', file);
  } else if (system) {
    args.push('--append-system-prompt', system);
  }
  try {
    return await runClaude(claude.file, args, { env, prompt, timeoutMs });
  } finally {
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function runClaude(file, args, { env, prompt, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const cp = spawn(file, args, { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    cp.stdout.setEncoding('utf8'); // 汉字可能正好被切在两个 chunk 中间
    cp.stderr.setEncoding('utf8');

    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      cp.kill('SIGTERM');
      reject(new Error(`claude timeout after ${timeoutMs}ms`));
    }, timeoutMs);

    cp.stdout.on('data', d => { out += d; });
    cp.stderr.on('data', d => { err += d; });
    cp.stdin.on('error', () => {}); // claude 没读完就退出了：原因看退出码，别让 EPIPE 弄崩整个进程
    cp.on('error', e => {
      clearTimeout(timer);
      reject(e.code === 'ENOENT' ? new Error(NOT_FOUND) : e);
    });
    cp.on('close', code => {
      clearTimeout(timer);
      if (code !== 0) {
        const detail = err || out;
        if (/\/login|not logged in|invalid api key/i.test(detail)) {
          return reject(new Error('Claude Code 还没登录：打开终端运行一次 claude，按提示登录后再试。'));
        }
        return reject(new Error(`claude exited ${code}: ${detail}`));
      }
      try {
        const envelope = JSON.parse(out);
        const text = envelope.result ?? envelope.text ?? '';
        const parsed = parseDjResponse(text);
        resolve({ ...parsed, raw: envelope });
      } catch (e) {
        reject(new Error(`parse error: ${e.message}\nstdout: ${out.slice(0, 500)}`));
      }
    });

    cp.stdin.end(prompt ?? '');
  });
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
        reason: typeof obj.reason === 'string' ? obj.reason : '',
        segue: typeof obj.segue === 'string' ? obj.segue : '',
      };
    } catch {}
  }
  return { say: text, play: [], reason: '', segue: '' };
}
