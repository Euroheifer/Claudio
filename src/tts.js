// TTS pipeline
// - 优先 Fish Audio（设置 FISH_API_KEY 启用）
// - 回退系统自带的语音：macOS `say` + `afconvert`，Windows System.Speech
// - 文件按 hash 缓存到 cache/tts/<hash>.<ext>
// - 缓存命中跨重启复用；切换 engine/voice 会自动失效（key 含在 hash 里）

import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import { existsSync, mkdirSync } from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import * as config from './config.js';
import { DATA_DIR } from './paths.js';

const CACHE_DIR = path.join(DATA_DIR, 'cache/tts');

const FISH_ENDPOINT = process.env.FISH_ENDPOINT ?? 'https://api.fish.audio/v1/tts';
const SAY_VOICE = process.env.SAY_VOICE ?? 'Tingting'; // macOS 中文女声

mkdirSync(CACHE_DIR, { recursive: true });

// 路径走环境变量、文字走 UTF-8 文件：不拼进命令，也不受控制台代码页影响。
// 退出码 3 = 要念中文但没装中文语音（用英文语音念出来是一片空白）
const WINDOWS_SPEECH = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Speech
$text = [IO.File]::ReadAllText($env:CLAUDIO_TTS_TEXT, [Text.Encoding]::UTF8)
$speech = New-Object System.Speech.Synthesis.SpeechSynthesizer
$voices = @($speech.GetInstalledVoices() | Where-Object { $_.Enabled } | ForEach-Object { $_.VoiceInfo })
$voice = @($voices | Where-Object { $_.Culture.Name -eq 'zh-CN' }) + @($voices | Where-Object { $_.Culture.Name -like 'zh*' }) | Select-Object -First 1
if ($voice) { $speech.SelectVoice($voice.Name) } elseif ($text -match '[\\u4e00-\\u9fff]') { exit 3 }
$speech.SetOutputToWaveFile($env:CLAUDIO_TTS_OUT)
$speech.Speak($text)
$speech.Dispose()
`;

const EXT_MIME = {
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  aiff: 'audio/aiff',
  wav: 'audio/wav',
};

export function engineInfo() {
  if (config.get('fishApiKey')) {
    return { engine: 'fish', voice: config.get('fishVoiceId') || '(default)' };
  }
  if (existsSync('/usr/bin/say')) {
    return { engine: 'macos-say', voice: SAY_VOICE };
  }
  if (process.platform === 'win32') {
    return { engine: 'windows-speech', voice: 'zh-CN' };
  }
  return { engine: 'none', voice: null };
}

function engineTag() {
  const info = engineInfo();
  return `${info.engine}:${info.voice ?? ''}`;
}

export async function synthesize(text) {
  if (!text || !String(text).trim()) {
    return { hash: null, url: null, file: null, engine: 'noop', cached: false, bytes: 0 };
  }
  const clean = String(text).trim();
  const hash = crypto.createHash('sha256').update(`${engineTag()}::${clean}`).digest('hex').slice(0, 16);

  // cache lookup
  for (const ext of Object.keys(EXT_MIME)) {
    const file = path.join(CACHE_DIR, `${hash}.${ext}`);
    if (existsSync(file)) {
      const stat = await fs.stat(file);
      return {
        hash, file,
        url: `/tts/${hash}.${ext}`,
        mime: EXT_MIME[ext],
        engine: 'cache',
        cached: true,
        bytes: stat.size,
      };
    }
  }

  // fresh
  if (config.get('fishApiKey')) return synthFish(clean, hash);
  if (existsSync('/usr/bin/say')) return synthMacSay(clean, hash);
  if (process.platform === 'win32') return synthWindows(clean, hash);
  throw new Error('这台电脑没有能用的语音，在 Settings 里填上 Fish Audio 的 key 就行');
}

async function synthFish(text, hash) {
  const file = path.join(CACHE_DIR, `${hash}.mp3`);
  const body = { text, format: 'mp3' };
  if (config.get('fishVoiceId')) body.reference_id = config.get('fishVoiceId');

  const res = await fetch(FISH_ENDPOINT, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${config.get('fishApiKey')}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const detail = (await res.text()).slice(0, 200);
    throw new Error(`Fish ${res.status}: ${detail}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  await fs.writeFile(file, buf);
  return {
    hash, file,
    url: `/tts/${hash}.mp3`,
    mime: 'audio/mpeg',
    engine: 'fish',
    cached: false,
    bytes: buf.length,
  };
}

async function synthMacSay(text, hash) {
  const aiff = path.join(CACHE_DIR, `${hash}.aiff`);
  const m4a = path.join(CACHE_DIR, `${hash}.m4a`);
  await runCmd('say', ['-v', SAY_VOICE, '-o', aiff, text]);
  try {
    await runCmd('afconvert', ['-f', 'm4af', '-d', 'aac', aiff, m4a]);
    await fs.unlink(aiff).catch(() => {});
    const stat = await fs.stat(m4a);
    return {
      hash, file: m4a,
      url: `/tts/${hash}.m4a`,
      mime: 'audio/mp4',
      engine: 'macos-say',
      cached: false,
      bytes: stat.size,
    };
  } catch {
    const stat = await fs.stat(aiff);
    return {
      hash, file: aiff,
      url: `/tts/${hash}.aiff`,
      mime: 'audio/aiff',
      engine: 'macos-say',
      cached: false,
      bytes: stat.size,
    };
  }
}

async function synthWindows(text, hash) {
  const file = path.join(CACHE_DIR, `${hash}.wav`);
  const input = path.join(CACHE_DIR, `${hash}.txt`);
  const part = path.join(CACHE_DIR, `${hash}.part`); // 念到一半失败的文件不能进缓存
  await fs.writeFile(input, text);
  try {
    await runCmd(
      path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32\\WindowsPowerShell\\v1.0\\powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-EncodedCommand', Buffer.from(WINDOWS_SPEECH, 'utf16le').toString('base64')],
      { ...process.env, CLAUDIO_TTS_TEXT: input, CLAUDIO_TTS_OUT: part },
    );
    if (!existsSync(part)) throw new Error('Windows 自带的语音没有出声，可以在 Settings 里改用 Fish Audio');
    await fs.rename(part, file);
  } catch (e) {
    await fs.rm(part, { force: true });
    if (e.code !== 3) throw e;
    throw new Error('这台电脑没有中文语音：在 Windows 设置 → 时间和语言 → 语音 里添加中文，或者在 Settings 里填 Fish Audio key');
  } finally {
    await fs.rm(input, { force: true });
  }
  const stat = await fs.stat(file);
  return {
    hash, file,
    url: `/tts/${hash}.wav`,
    mime: 'audio/wav',
    engine: 'windows-speech',
    cached: false,
    bytes: stat.size,
  };
}

function runCmd(cmd, args, env = process.env) {
  return new Promise((resolve, reject) => {
    const cp = spawn(cmd, args, { env, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    let err = '';
    cp.stderr.on('data', d => { err += d; });
    cp.on('error', reject);
    cp.on('close', code => {
      if (code === 0) resolve();
      else reject(Object.assign(new Error(`${cmd} exited ${code}: ${err.slice(0, 200)}`), { code }));
    });
  });
}
