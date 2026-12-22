# Claudio 独立 exe + YouTube / Spotify

## 目标
- Windows 上双击一个 `Claudio.exe` 就能用，不用装 Node、不用命令行。
- 除网易云外，也能从 YouTube 和 Spotify 找歌、放歌。

## 做法（考虑过的几条路）
| 方案 | 取舍 |
|---|---|
| **Node 单文件 exe + Edge 应用窗口（选它）** | 一个文件；Win10/11 自带 Edge，Edge 自带 Widevine，Spotify 能直接在窗口里出声；窗口由 Edge 提供 |
| Electron | 窗口完全自控；但官方 Electron 没有 Widevine，Spotify 放不出声，换定制版还要注册签名账号 |
| 装个 Node + 脚本 | 最省事，但不是独立程序 |

- YouTube：Data API v3 搜索（用户自己的 key），官方 IFrame 播放器播放。不抓流、不下载。播放时画面必须可见（≥200×200，不加遮挡）。
- Spotify：PKCE 登录（用户自己的 Client ID，无 secret），Web Playback SDK 播放。需要 Premium。
- SQLite 换成 Node 内置的 `node:sqlite`，exe 里不再有原生模块。

## 接口
**Track** `{ source, id, name, artists[], album, duration(ms) }`；`id` 全局唯一：网易云是数字，`youtube:<videoId>`，`spotify:track:<id>`。

**来源模块** `src/sources/<id>.js`：`id, label, ready(), search(query,{limit})`，自己的路由挂在 `/api/<id>`。

**设置** `GET /api/settings` → `{ settings:{ sources[], youtubeApiKey:{set,hint}, spotifyClientId, claudeBin, fishApiKey:{set,hint}, fishVoiceId }, ready:[来源id] }`；`PUT /api/settings` 只传要改的字段，返回同样形状；空字符串 = 清除。

**Spotify 路由**
- `GET /api/spotify/status` → `{ configured, connected, redirectUri, user: { name } | null }`
- `GET /api/spotify/login` → 302 到 Spotify 授权页；`GET /api/spotify/callback` → 换 token，显示一个「可以关掉这个页面」的小网页
- `GET /api/spotify/token` → `{ accessToken, expiresAt }`（给 Web Playback SDK 用，快过期会自动刷新）；没连接时 401 `{ error }`
- `PUT /api/spotify/play` `{ deviceId, uri, positionMs }` → 在 SDK 设备上放这首；失败时返回 `{ error }`
- `POST /api/spotify/logout` → `{ ok: true }`

**环境变量（启动器用）** `CLAUDIO_ROOT` 只读资源目录，`CLAUDIO_DATA_DIR` 数据目录，`PORT`，`HOST`。

## 分工
| Agent | 负责的文件 |
|---|---|
| YouTube 来源 | `src/sources/youtube.js`, `test/youtube.test.js` |
| Spotify 来源 | `src/sources/spotify.js`, `test/spotify.test.js` |
| 播放器与设置页 | `public/*`, `test/player.test.js`, `test/helpers/player.js`, `test/engines.test.js` |
| exe 打包 | `desktop/*`, `src/claude.js`, `src/tts.js`, `package.json`, `test/desktop.test.js` |
| 审查 | 只读，全部合并之后 |
