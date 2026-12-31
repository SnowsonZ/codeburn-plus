# iPhone Scriptable 额度桥接部署

iPhone 小组件使用独立 LaunchAgent `local.codeburn.iphone-quota`，通过既有 Tailscale HTTPS 反向代理访问本机 `127.0.0.1:37461`。它只读取 Mac Widget 已提交的本地快照，不主动请求模型、改变额度或修改数据库。它与多设备 Hub 和桌面后台服务是不同的运行单元。

## 稳定运行目录

- 代码维护：本项目 `ios/scriptable`，Orca worktree 仅用于开发。
- 现役运行：`~/Library/Application Support/CodeBurn iPhone Widget/bridge-releases/<内容哈希>/`。安装器仅复制桥接模块和其相对依赖的 Vinyl 图片，不链接到源码目录；每次新内容生成独立私有版本。无需从临时 worktree 常驻进程。
- LaunchAgent 使用稳定绝对 Node 路径（Apple Silicon Homebrew 默认 `/opt/homebrew/bin/node`；Intel 默认 `/usr/local/bin/node`），不固定 Cellar 版本；特殊路径可显式设置 `CODEBURN_WIDGET_NODE`。
- 本机端口、既有 access-key、生成的三个 Scriptable 文件以及 Tailscale 代理均是独立配置。不要在调试时覆盖它们或把密钥写入日志。

## 安装/更新

正常安装仍使用 `node ios/scriptable/install-mac.mjs https://<主机>.ts.net`；只迁移或升级本地桥接且保留生成文件时：

```sh
node ios/scriptable/install-mac.mjs https://<既有主机>.ts.net --bridge-only
```

`--bridge-only` 使用已有密钥文件，不生成、不重写任何 Scriptable 文件；先构建私有运行副本，再受控切换唯一 LaunchAgent，验证鉴权与 Vinyl 资源可用；失败时恢复上一份 plist 并恢复原服务。远端 Hub 模式 `--remote-hub` 不安装本地桥接，仍按原用法生成脚本。首次安装或显式升级生成脚本时，保留原有的安全传递方式，不把密钥直接输出。

验收：LaunchAgent 的 ProgramArguments 不含 worktree/Cellar 版本路径，监听范围仅本机端口；使用原密钥验证 quota、usage、snapshot 与 Vinyl 均返回 200，缺少鉴权返回 401；检查快照时间和版本；使用原 HTTPS endpoint 重复验证，不动 Tailscale 配置。仅在已有授权下切换生产服务。备份上一份 plist；若新版本无法恢复，停止新服务、原子恢复旧 plist，再 bootstrap 并核实原接口。

## 隔离开发

运行 `node --test ios/scriptable/*.test.mjs`。开发/测试通过 `quotaServer(测试密钥, 临时快照路径).listen(0, '127.0.0.1')` 使用系统分配的独立端口和临时目录；不运行生产安装器，不读写真实密钥，不绑定37461，不触碰现役 LaunchAgent。
