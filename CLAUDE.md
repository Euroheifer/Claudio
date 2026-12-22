# Claudio

个人 AI 电台：`server.js` + `src/`（Node 22 ESM）、`public/`（原生 JS 界面）、`desktop/`（Windows exe 的启动、更新、打包）。用法和目录见 README.md。

## 工作方式

- 用中文回复。
- **默认分给几个 agent 并行做**：一次有两件以上互不依赖的事，就各派一个 agent。会改同一个文件的放在一起，或者用独立的 worktree。主会话负责拆分、合并、跑全部测试、提交和推送。
- 很小的改动，或者一步接一步、拆不开的事，直接做，不用派 agent。
- 每个 agent 的任务要写清楚：背景、哪些文件归它、怎么算做完、怎么验证。它们说的「已验证」要自己再核对一遍。

## 改完之前

- `npm test` 全部通过。界面改动要在真的 Chromium 里看过：桌面一屏装下（整页不滚动，时钟一直在，左右底部对齐），手机宽 390。
- 改了 `public/` 里的文件，把 `public/sw.js` 的缓存名加一。
- 要发布的改动，把 `package.json` 的版本号改大（`npm version X.Y.Z --no-git-tag-version`）。发布由用户在 GitHub 上点 Run workflow。
- 注释写中文，短，只写为什么。

## 以后的方向

- 下载 exe 就能用，不依赖用户电脑上装的东西。现在只剩 Claude Code：打算让 DJ 也能直接调用 Claude API（Settings 里填 key），没填时再用本机的 Claude Code。
