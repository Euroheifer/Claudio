Claudio 的 Windows 版：双击就能用，不用装 Node。

## 怎么用
1. 先装好 [Claude Code](https://claude.com/claude-code)，在终端里运行一次 `claude` 完成登录（DJ 靠它说话、选歌）
2. 下载下面的 `Claudio.exe`，双击打开。exe 没有代码签名，Windows 可能会拦：点「更多信息」→「仍要运行」
3. 在 Settings 里扫码登录网易云；YouTube 和 Spotify 可选，步骤写在页面上

关掉窗口，程序大约 15 秒后自己退出。需要 64 位 Windows 10 / 11。

## 有什么
- 音乐来源：网易云、YouTube（自己的 API key）、Spotify（需要 Premium 和自己的 Client ID），可以排优先级，在同一个队列里连着放
- 歌词：网易云和 Spotify 的歌有歌词就显示，跟着唱到的那句走，点一句就跳过去；YouTube 放画面
- synthwave / 磨砂玻璃界面
- DJ 用文字聊天，边想边写
- 自动更新：有新版本时在后台装好，下次打开就能用（从 0.2.0 开始）；Settings 最下面也可以手动检查

## 已知情况
- 每个版本发布前都会在 Windows 上自动试跑启动、更新和退出；真实账号的播放没有自动测试
- 请求会跟随 Windows 系统代理，但不支持 PAC 脚本
- 数据和日志在 `%LOCALAPPDATA%\Claudio`
