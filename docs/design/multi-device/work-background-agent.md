# 工作机后台同步

此任务是登录用户的 macOS LaunchAgent。它启动已签名应用内独立的无窗口进程；关闭桌面窗口并按 ⌘Q 后仍按约 120 秒同步、约五分钟刷新小组件。它使用工作机现有配对和凭据，不修改 home Hub 或旧 iPhone bridge。登出用户会结束任务；下次登录自动启动。

在仓库根目录，先安装并签名包含后台入口的 CodeBurn 应用，然后执行（将路径替换为该应用的绝对路径）：

```sh
node app/scripts/background-agent.mjs install "$HOME/Applications/CodeBurn.app"
node app/scripts/background-agent.mjs status
```

安装前会验证签名和包内入口，失败时保留旧任务；加载失败会尝试恢复并重载旧任务。停止旧任务超时后会再等待一次；只有确认旧进程退出且服务未加载才重载旧配置，否则保留配置并报告状态未确认，需检查服务状态后再重试。状态只显示标签、状态、PID 和最后退出码。进程参数含 `--codeburn-background-agent`，可用系统进程查看器区分桌面进程。替换或回滚应用后重新执行 install，让任务退出旧进程并使用当前包。脚本只修改 `local.codeburn.work-background`，不会改其他 LaunchAgent。

关闭后台任务：

```sh
node app/scripts/background-agent.mjs uninstall
```

后台退出后，仍打开的桌面 App 自动接管原定时任务。若没有安装后台任务，桌面 App 保持原行为。网络离线、额度不可用或 Widget 容器拒绝访问时，保留上次完整快照并在后续轮次重试；系统可能要求当前登录用户授权 Keychain 或 Widget 容器访问。此方案不请求 Full Disk Access，不修改 TCC，不能绕过用户拒绝的权限。

## 七日用量完整性

- 普通 Hub 同步在本机每日缓存未覆盖昨天、未完成或时区变化时，调用同一全工具日缓存归并入口；仅上传完整补算的结果，部分扫描保留既有基线。紧急退出同步和指定历史回填不额外触发全量计算。
- Mac 小组件用同一七个本地日历日窗口读取远端会话和已封账日汇总；按 `日期 × 设备 × 工具` 择一使用更完整且不损失已确认账号的数据，绝不把两种来源相加。明细缺失时保留历史汇总，读取失败保留上一份完整快照。
- 验收：跨午夜或日汇总延迟，昨天仍进入趋势；重复上传不增长用量；旧会话和汇总中已确认的账号不丢失。`tests/hub-client.test.ts`、`tests/hub-widget-mirror-cli.test.ts`、`app/electron/widget-snapshot.test.ts` 覆盖上述路径。

## 并发刷新不能冒充本次查询完整

后台 Widget 按 provider 查询时，缓存刷新锁的 `completed-by-other` 只说明另一写者结束，不说明其覆盖本 provider。先重读已发布快照并检查本次 hydration；若仍 stale，后台/一次性查询最多再次获取锁两次，拿到锁才重算。交互式限时首屏保留原有快照回退策略；无法获得完整数据仍保留旧 Widget，既不伪造新时间也不把缺失用量当零。回归由 `tests/parser-cache-refresh-timeout.test.ts` 覆盖跨 provider 竞争及持续失败的真实 stale 判定。
