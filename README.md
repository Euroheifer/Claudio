# Claudio

只为你一个人开的 AI 电台。跟 DJ 说说现在的心情，它会看时间、看你的口味和最近在听什么，挑好歌直接放。

![Claudio 的播放界面：左边是正在放的歌和队列，右边是跟 DJ 的聊天](docs/player.jpg)

- **聊着天选歌**：DJ 是 Claude，边想边写，说完歌就排好了
- **三个来源混着放**：网易云、YouTube、Spotify 在同一个队列里连着播
- **跟着唱**：网易云和 Spotify 的歌有歌词就显示，唱到哪句亮哪句，点一句就跳过去
- **越用越懂你**：它会读你写的口味文件，也记得最近放过什么
- **有自己的节奏**：每天早上排好当天的方向，整点看看要不要换换氛围

## 在 Windows 上用

需要 64 位的 Windows 10 或 11，以及能用 Claude Code 的 Claude 账号。

1. **装 Claude Code**，DJ 靠它思考。在 PowerShell 里运行下面这行，装完重新打开 PowerShell，运行一次 `claude` 完成登录。

   ```powershell
   irm https://claude.ai/install.ps1 | iex
   ```

2. **下载 [Claudio.exe](https://github.com/Euroheifer/Claudio/releases/latest/download/Claudio.exe)**，双击打开。不用安装，也不用装 Node。
3. **到 Settings 里连接音乐**，然后回到 Player，跟 DJ 说句话。

第一次打开时，Windows 可能会弹出「Windows 已保护你的电脑」。这是因为 exe 没有代码签名。确认是从上面的链接下载的，就点「更多信息」→「仍要运行」。

关掉窗口，程序会自己退出。有新版本时，它会在后台下载好，下次打开就是新的。想马上看有没有新版，到 Settings 最下面点「检查更新」。

## 可以跟 DJ 说什么

| 你说 | 会怎样 |
|---|---|
| 「下雨了，有点困，来点适合写代码的」 | DJ 回你几句，挑几首歌直接放 |
| 「来一首 晴天」「播放 晴天」 | 马上放这首，放完接着放原来的队列 |
| 「来一首 youtube: lofi」 | 只在指定的来源里找，可以写 `网易云:`、`youtube:`、`spotify:` |
| 「在 YouTube 上帮我找 5 首汪苏泷的歌」 | DJ 挑歌，也只在你点名的来源里找 |
| 「把 juliet 也加进列表」 | 只在末尾加上这首，原来的列表和正在放的歌都不动 |
| 「搜歌 晴天」 | 把找到的几首加到播放列表末尾，不打断正在放的 |
| 「下一首」「上一首」「暂停」「继续」「静音」 | 跟按钮一样，立刻生效 |

播放列表也可以自己改：在 Queue 右边的框里写歌名和歌手，按 ＋ 加到末尾（也能写 `youtube:` 这样的前缀）；点每行右边的 × 删掉那首。

## 连接音乐

在 Settings 里可以开关来源、调整顺序。找歌时从上往下查，第一个找到的算数。

| 来源 | 需要什么 |
|---|---|
| **网易云** | 不登录也能搜，但很多歌放不了。在 Settings 里扫码登录后，能放的更多 |
| **YouTube** | 自己的 API key，免费。默认每天大约能搜 100 首新歌，搜过的会记住 |
| **Spotify** | Premium 账号和自己的 Client ID。一次登录大约管 6 个月 |

YouTube 的 key 和 Spotify 的 Client ID 怎么申请，Settings 页面上有步骤。YouTube 播放时画面会一直露着，这是它的使用条款要求的。

## 让它懂你

口味写在 `user` 文件夹的四个文件里。改完存盘，下一句话就生效；写得越具体，选得越准。

| 文件 | 写什么 |
|---|---|
| `taste.md` | 喜欢什么、讨厌什么、最近在循环什么 |
| `routines.md` | 一天里的固定时段，各想听什么 |
| `mood-rules.md` | 规矩，比如「23 点以后不要太快的歌」「雨天偏 lofi」 |
| `playlists.json` | 常听的歌单，可以不写 |

用 exe 的话，文件夹在 `%LOCALAPPDATA%\Claudio\user`，把这个路径粘贴到资源管理器的地址栏就能打开。这些文件存在你自己的电脑上，跟 DJ 聊天时，内容会随你的话一起发给 Claude。

## 常见问题

### DJ 说找不到 Claude Code，或者还没登录

Claude Code 和 Claude 桌面应用是两个程序，只装桌面应用不够。按上面第 1 步装好，在 PowerShell 里运行 `claude`，按提示登录，不用重启 Claudio。

已经装了还是找不到，就在 PowerShell 里运行 `where.exe claude`，把显示的路径填到 Settings 的 DJ 一栏。

### 有些歌被跳过

聊天框里会写明原因。YouTube 上不让站外播放的视频，会自动换成同一首歌的其他视频（网友上传的也算），一直换到能放的，实在没有才跳过。从源码运行时，网址要用 `localhost`，不要用 `127.0.0.1`：开在 IP 地址上，YouTube 会拒放很多有版权的歌。其他情况最常见的是网易云的 VIP 或地区限制，可以先登录网易云；还是不行，就在 Settings 里把 YouTube 或 Spotify 排到它前面。

### 我开着代理

YouTube、Spotify、Claude 和自动更新会跟随 Windows 的系统代理，网易云始终直连。不支持 PAC 自动配置脚本。

### 双击没反应，或者出了别的错

日志在 `%LOCALAPPDATA%\Claudio\claudio.log`。[提 issue](https://github.com/Euroheifer/Claudio/issues) 时附上相关的几行会很有帮助。

### 换电脑、重装，或者想删干净

设置、登录、播放记录和口味文件都在 `%LOCALAPPDATA%\Claudio`。备份这个文件夹就行；想删干净，把它和 exe 一起删掉。里面有登录信息，不要发给别人。

---

## 从源码运行

Windows、macOS、Linux 都可以。需要 Node 22.13 或更新的版本，以及登录好的 `claude`。

```bash
git clone https://github.com/Euroheifer/Claudio.git
cd Claudio
npm install
npm start
```

然后打开 <http://localhost:8080>。数据库 `state.db` 和 `user/` 都在项目文件夹里，不会被提交。

> [!WARNING]
> 从源码运行时，同一个局域网里的设备默认也能打开它、用你的 Claude 聊天，而且没有密码。只想自己用，就设 `HOST=127.0.0.1`。其他设备要用 IP、机器名或 `.local` / `.lan` 结尾的网址打开，公网域名会被拒绝。exe 默认只对本机开放。

<details>
<summary>环境变量</summary>

| 变量 | 默认 | 说明 |
|---|---|---|
| `PORT` | `8080` | 端口。exe 不看它，固定用 8787，被占了就往后换 |
| `HOST` | 所有网卡 | 设成 `127.0.0.1` 就只给本机用 |
| `TZ` | `Asia/Singapore` | 时区，影响 DJ 看到的时间和定时。exe 跟随系统 |
| `CLAUDIO_DATA_DIR` | 项目文件夹 | 数据库和口味文件放哪 |
| `SCHEDULER_DISABLED` | — | 设成 `1` 关掉定时节目 |
| `CLAUDE_BIN` | `claude` | claude 的路径 |
| `YOUTUBE_API_KEY`、`SPOTIFY_CLIENT_ID` | — | 也可以在 Settings 里填，以 Settings 为准 |
| `NCM_COOKIE` | — | 没法扫码登录网易云时用 |

</details>

### 测试、打包、发布

```bash
npm test             # 全部测试，不需要任何账号
npm run build:exe    # 打出 dist/Claudio.exe，在哪个系统上都行
```

发布新版本：在 GitHub 上打开 [Actions → Windows exe](https://github.com/Euroheifer/Claudio/actions/workflows/windows-exe.yml)，点 **Run workflow**，填一个比上次大的版本号。它会先跑测试，再在 Windows 上实际启动、更新、退出一遍，都通过才发布。已经装好的 exe 会自己更新过去。

## 它是怎么工作的

```
你说的话 ─→ router ─┬─ 指令（下一首、暂停…）──────────→ 播放器
                    ├─ 点歌、搜歌 ─→ 按顺序查各个来源 ─→ 队列
                    └─ 其他 ─→ claude -p ─→ 边写边显示
                                   └─ 选好的歌 ─→ 各来源同时找 ─→ 队列
```

每次问 Claude，都会带上 DJ 人设、你的口味文件、当前时间和今天的安排、最近放过的歌，以及最近的对话。它回一个 JSON：`say` 是说的话，`play` 是歌单，`add` 说明是往列表里加还是换一份新的，`reason` 是选歌理由。

定时节目走的是同一条路，只在程序开着的时候才会触发：

| 名字 | 时间 | 做什么 |
|---|---|---|
| `plan-today` | 每天 07:00 | 排好当天各个时段的方向，推荐几首开场 |
| `morning-brief` | 每天 09:00 | 早间开场和几首歌 |
| `mood-check` | 每个整点（7 点、9 点除外） | 看看最近在听什么，推荐几首。两小时没放过歌就跳过 |
| `calendar-hook` | 收到日历事件时 | 根据会议、通勤、睡觉换一份歌单 |

前三个推荐的歌接在播放列表末尾，不打断正在放的；早上那两个，列表空着时会直接开始放。

<details>
<summary>目录</summary>

```
server.js              HTTP 和 WebSocket
src/
  router.js            分辨指令、点歌和聊天
  claude.js            调用 claude，边写边回报
  context.js           拼给 DJ 的提示词
  scheduler.js         定时节目
  sources/             网易云、YouTube、Spotify，以及按顺序找歌
  simplify.js          繁体转简体，找歌词时比对歌名用
  lyrics.js            歌词：读网易云的，Spotify 的歌也去那里找
  config.js            设置
  state.js             SQLite：对话、播放记录、每日安排
  guard.js             挡掉来自别的网站的请求
public/                界面；engines.js 是三种播放器
desktop/               exe 的启动器、自动更新、打包和试跑
prompts/dj-persona.md  DJ 的人设，想换个性格就改这里
user/                  口味文件的模板
design/                背景图的源文件
test/                  测试
```

</details>

<details>
<summary>HTTP 接口</summary>

| 方法 | 路径 | 用途 |
|---|---|---|
| POST | `/api/chat` | 跟 DJ 说话 `{message}` |
| GET | `/api/now`、`/api/next` | 正在放的歌、队列 |
| POST | `/api/plays` | 播放器上报开始放的歌 `{id, name, artists, source}` |
| GET | `/api/lyrics` | 歌词 `?source=ncm&id=…`；Spotify 的歌还要带 `name`、`artist`、`duration`（毫秒） |
| POST | `/api/queue/add`、`/api/queue/remove` | 往队列末尾加一首 `{query}`、删一首 `{id}` |
| POST | `/api/queue/resolve` | 直接指定歌单 `{queries: ["歌名 - 艺人"]}` |
| GET | `/api/taste`、`/api/plan/today` | 口味文件、今天的安排 |
| GET、PUT | `/api/settings` | 设置。只能在本机改，密钥不会回传 |
| GET | `/api/health` | 版本和运行状态 |
| GET、POST | `/api/update` | 更新进度、立刻检查更新。只有 exe 支持 |
| GET | `/api/scheduler` | 定时节目和下次时间 |
| POST | `/api/scheduler/fire/:name` | 立刻触发一个定时节目 |
| POST | `/api/hook/calendar` | 送一个日历事件进来 `{title, starts_at, …}` |
| | `/api/ncm/*`、`/api/spotify/*` | 登录和播放 |
| WS | `/stream` | 推送 `say`、`chat`、`queue`、`now`、`tick`、`notice` |

```bash
curl -X POST localhost:8080/api/scheduler/fire/morning-brief
curl -X POST localhost:8080/api/hook/calendar \
  -H 'Content-Type: application/json' \
  -d '{"title":"周会","minutes_until":15}'
```

</details>

## 使用的服务

Claudio 是个人项目，仅供个人非商业使用，跟下面这些公司都没有关系。账号和 key 都是你自己的，请遵守各家的条款。

- [Claude Code](https://claude.com/claude-code)：DJ
- [NeteaseCloudMusicApi](https://www.npmjs.com/package/NeteaseCloudMusicApi)：网易云的非官方接口
- YouTube Data API 和官方嵌入播放器
- Spotify Web API 和 Web Playback SDK
- [OpenCC](https://github.com/BYVoid/OpenCC) 的繁简对照表（Apache 2.0）
- 字体 Chakra Petch 和 Mr Dafoe（SIL OFL 1.1）

## 缘起

灵感来自 [mmguo.dev](https://mmguo.dev/)。最早是一张[施工图](docs/blueprint.jpg)，截图发给 Claude Code，一点点搭成了现在的样子。

[MIT](LICENSE) © 2026 euroheifer
