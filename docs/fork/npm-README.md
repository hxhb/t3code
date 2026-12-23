# @ahzknarf/t3code

[T3 Code](https://github.com/pingdotgg/t3code) 的 Fork，npm 包内含服务端、Web 客户端和 `t3` CLI，
无需克隆仓库；数据目录与官方版兼容。

## 安装与启动

前置条件：Node `^22.16 || ^23.11 || >=24.10`、npm、Linux/macOS 服务接管所需的 `bash`，以及至少
一个已登录的 Agent CLI。

```bash
curl -fsSL https://unpkg.com/@ahzknarf/t3code/dist/install.sh | sh
```

脚本会全局安装 `@ahzknarf/t3code@latest`，接管当前用户的后台服务，并默认启用 Hub 反向代理
（`T3CODE_PEER_PROXY=1`）。

```bash
t3          # 启动服务并打开 Web UI
t3 serve    # 前台运行，不打开浏览器
t3 up       # 配置手机或其他设备访问
```

默认数据目录为 `~/.t3`，可用 `T3CODE_HOME` 覆盖。

## 更新与卸载

```bash
t3-proxy upgrade            # 更新到 npm 最新版并重新接管
t3-proxy uninstall          # 停止 Fork，恢复官方后台服务
npm uninstall -g @ahzknarf/t3code
```

`t3-proxy uninstall` 会恢复本机已有的官方 runtime；没有官方版时，先安装官方版再执行。可用
`--official <version>` 指定回退版本。

## 核心差异

- **Hub 反向代理**：在一台机器的 `设置 → 环境` 中链接其他环境后，这台机器即可作为 Hub，浏览器
  可通过它访问这些环境；拥有完整访问权限的已链接环境会自动连接。
- **SSH broker**：在 `设置 → 实验功能 → SSH 主机` 添加主机，Agent 用 `@ssh:<alias>` 操作，无需
  持有密码或私钥；支持跳板机和只读/标准/完全访问三种权限模式。
- **历史标签**：在右侧 Diff 或 `+` 菜单查看只读 Git 历史，不切换当前 checkout。Web 端需 Hub
  页面与目标环境支持，不要求目标机器已链接到其他环境；Windows Fork 桌面版可直接使用。
- **桌面网络**：Windows 桌面端可在 `设置 → 实验功能 → 桌面网络` 修改端口和额外 IPv4 网段；CLI
  对应 `t3 serve --lan --lan-extra-cidr 203.0.113.0/24`。

项目主页：https://github.com/hxhb/t3code
