# CodeBurn BigModel 本地版

基于 CodeBurn Desktop 0.9.28 的 Apple Silicon 桌面构建。在 Plans 页的 ZCode 卡片可以连接国内 BigModel 个人 GLM Coding Plan，查看接口实际返回的 5 小时和每周用量窗口。

1. 打开 `app/release/mac-arm64/CodeBurn.app`。
2. 在 **Plans → ZCode → 设置 BigModel 额度** 输入 BigModel 个人编程套餐的 API Key，选择 **验证并保存**。
3. 只允许保存一个 Key。设置完成后设置按钮会隐藏，以后在同一窗口刷新额度。

应用使用固定的 BigModel 官方额度接口和 macOS 加密存储。原 CodeBurn 可同时保留。此构建使用独立的应用 ID `local.codeburn.bigmodel`，通过本项目重新构建升级。BigModel 团队组织与项目的额度和 ZCode Start Plan 使用各自的账户接口，本地版支持国内个人 Coding Plan。

## 重新构建

需要 Apple Silicon Mac、Node.js 22.15+ 和 npm。首次构建需要下载锁定版本的依赖和 Electron。

```sh
npm ci
npm --prefix app ci
npm --prefix app run package:bigmodel
```

`package:bigmodel` 默认会调用 `app/scripts/embed-widgets.mjs` 把 `CodeBurnWidgets.appex` 嵌入 `app/release/mac-arm64/CodeBurn.app` 并用 `app/scripts/verify-widgets.mjs` 校验（缺扩展、bundle id 不符或签名失败会直接让打包失败）。不要绕过脚本直接用 electron-builder 产物替换 `~/Applications/CodeBurn.app`；替换安装前可用 `node app/scripts/verify-widgets.mjs <CodeBurn.app 路径>` 复核，安装后确认 `pluginkit -m -A -D | grep codeburn` 有注册。

[BigModel 配额接口说明](https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/docs/bigmodel-coding-plan-usage-quota.md)

## macOS 桌面小组件

将带小组件的本地构建放入 macOS 的「应用程序」或用户的「应用程序」目录，再打开应用。随后在桌面右键选择 **编辑小组件**，搜索 **CodeBurn**。可添加 **今日用量**、**7 天趋势** 和 **套餐额度**，每种都有小号和中号。套餐额度另有大号。

- 今日用量把 Codex、ZCode、Antigravity、OpenCode 和 Hermes Agent 五款 Agent 统一按当日 Token 用量从高到低排序，只展示前 4 名（零用量不显示），并显示总计、各 Agent 的 Token 数和缓存命中率。同一 Agent 的桌面与 CLI 用量合计；第 5 名及以后不显示。
- 7 天趋势按本机自然日汇总上述五款 Agent。缓存读取和写入的输入 Token 各计一次。
- Hermes Agent 纳入用量统计与排名，但没有套餐额度，因此不会出现在套餐额度组件中。
- 套餐额度显示 CodeBurn 已连接账户的用量窗口。数字显示剩余比例。卡带左卷轴表示剩余，右卷轴表示已用。剩余统一使用暖橙色，已用使用暖灰色，耗尽时显示红色标记。列表不预设固定窗口列：每个 Agent 按自己拥有的窗口数量等宽排布，每个卡带内标明 5h、周或月。Agent 和模型组用图标区分。OpenCode Go 额度读取本机 OpenCode 应用写入的本地服务信息，需要打开并登录 OpenCode 应用。小号组件为每个 Agent 显示剩余比例最低的活跃窗口并标注对应周期，中号和大号按窗口数量自适应排布。到达重置时间的窗口显示「待更新」，取得新额度后恢复百分比。临时查询失败时，时钟标记表示沿用上次额度；套餐过期、失效或未连接时一律视为未订阅，不再展示对应卡片或 Agent 行。应用 Plans 页同样不展示已过期或未连接的套餐。首次添加后需要等应用写入快照，之后由 macOS 安排实际刷新时间。CodeBurn 关闭后停止写入新快照。跨日后，今日用量和趋势等待下一次同步。

Antigravity 套餐规格只通过官方文档化的 `agy` CLI 自定义 `statusLine` 获取：应用启动时会在 `~/.gemini/antigravity-cli/settings.json` 配置本地 helper（若已有自定义 `statusLine` 命令或该 CodeBurn 命令被禁用则不覆盖）。`agy` 交互式会话状态变化时把官方 JSON 传入 stdin，helper 仅将 `plan_tier` 与脱敏的 `quota` 原子写入 `codeburn-statusline.json`（不保存邮箱、会话、路径或转录），应用读取它补充套餐标题；额度窗口仍来自官方 `agy usage --json`。首次打开交互式 `agy` 会话后套餐规格才会更新。

小组件只从自己的沙盒读取本地数字快照。macOS 需要 14 或更新版本，以下命令需要装有 Xcode：

```sh
npm --prefix app run package:widgets
```

产物为 `app/release-widgets/mac-arm64/CodeBurn.app`。`npm --prefix app run package:bigmodel` 的产物 `app/release/mac-arm64/CodeBurn.app` 同样默认嵌入并校验该扩展；两条命令都是带小组件的安全构建路径，`verify:widgets` 可用于复核任意 `CodeBurn.app` 路径。

## iPhone 小组件

Scriptable 提供「套餐额度」「今日用量」和「7 天趋势」。Mac 上的 CodeBurn 负责同步额度和用量，iPhone 通过同一 Tailscale 私网读取汇总。黑胶外观默认跟随系统。iPhone 可在小组件的 Parameter 填入 `light`、`dark` 或 `walnut` 固定外观。自动模式使用可随系统变化的底色、文字和图标，唱盘及图表使用两种外观共用的绘图配色。Mac 的三张卡片共享外观，可用以下命令更改，下一次刷新时应用。

```sh
node mac/Widgets/set-finish.mjs dark
```

可用值为 `silver`、`dark`、`walnut`、`system`。

额度的双卷轴随已用和剩余比例调整，耗尽时显示「耗尽」，已到重置时间但还未重新取得数据的窗口显示「待更新」。遇到断线会显示上次缓存及原刷新时间，iOS 决定实际刷新频率。唱盘以 10 亿 Token 为视觉刻度上限，超过刻度仍显示实际 Token 数。唱盘刻度只表示用量，套餐额度由单独的配额快照提供。

### 在 Mac 上安装

需要已有 macOS 小组件版、Node.js、Xcode 和已联网的 Tailscale。先打开 CodeBurn 并添加过一个 Mac 小组件，让应用开始写入快照。在 Tailscale 中启用 MagicDNS 和 HTTPS，挑选一个空闲的 HTTPS 端口，避免覆盖同机已有的 Serve 服务。

```sh
node ios/scriptable/install-mac.mjs https://device.tailnet.ts.net
tailscale serve --bg --https=443 http://127.0.0.1:37461
```

把示例主机名换成这台 Mac 的 Tailscale DNS 名。如果使用其他 HTTPS 端口，也要在第一条命令的地址里写明。第一条命令会生成三份已配对的 JavaScript 文件并注册用户级 LaunchAgent。接口用专用访问密钥验证请求，提供额度、Token 与缓存命中汇总、七天用量，以及唱盘素材。重复安装沿用密钥。脚本包含小组件的专用访问密钥，请仅传给自己的设备。

### 在 iPhone 上添加

1. 安装 Scriptable 和 Tailscale，让 iPhone 加入 Mac 所使用的同一个 tailnet。
2. 用文本编辑器打开相应的 JavaScript 文件并复制内容。在 Scriptable 中新建同名脚本，或粘贴更新已有的脚本，再运行预览。
3. 长按 iPhone 主屏幕，添加 **Scriptable** 小组件。在 **编辑小组件**中选择相应的 CodeBurn 脚本。已有套餐额度小组件可继续使用同名脚本。

Mac 休眠、断网或退出 CodeBurn 后，手机会继续显示最后取得的数据及其刷新时间。点按小组件可以在 Scriptable 中立即尝试读取。
