# Coopanion Edge

<p align="center">
  简体中文 ｜
  <a href="README_en.md">English</a>
</p>

基于上游 [Pal-AI-Lab/Coopanion](https://github.com/Pal-AI-Lab/Coopanion) 的端云分离分支：云端运行无头 Cortico Core（大脑、记忆、Agent 与多端枢纽），本地运行轻量 Electron 桌宠客户端（Edge），支持多设备同时接入、共享配置双向同步与跨设备桌宠传送。

完整架构与协议说明见 [docs/EDGE_ARCHITECTURE.md](docs/EDGE_ARCHITECTURE.md)。

**环境要求**：Node.js `>= 22`、pnpm 11（`corepack enable`）、Git。

## 1. 云端部署（无头部署，最小代码拉取）

### 1) 拉取最小代码并构建

通过 `sparse-checkout` 跳过桌面端、宣传资源与测试目录，并跳过无头环境下无用的 Electron 二进制下载：

```bash
git clone --depth 1 --filter=blob:none --sparse https://github.com/nzl1029/coopanion-edge.git
cd coopanion-edge
git sparse-checkout set vendor core console deploy scripts shared packages
git submodule update --init --depth 1 vendor/cortico

ELECTRON_SKIP_BINARY_DOWNLOAD=1 corepack pnpm install
corepack pnpm run build:cortico
```

### 2) 配置公网访问与登录密码

编辑 `<CORTICO_HOME>/companion/config.json`（默认路径为 `build/home/companion/config.json`，首次启动前可手动创建）：

```json
{
  "web": {
    "allowedHosts": ["core.example.com"],
    "password": "替换为你自己的高强度密码"
  }
}
```

> 使用公网 IP 时，`allowedHosts` 直接填 IP 字符串（如 `["203.0.113.10"]`）；也可以通过环境变量 `CORTICO_WEB_PASSWORD` 提供密码。

### 3) 准备 TLS 证书

- **已有域名**：使用 Let's Encrypt 或云厂商签发的证书（`fullchain.pem` / `privkey.pem`）。
- **纯 IP / 自签测试**：执行以下命令生成证书，并将 `cert.pem` 复制到本地电脑备用：

```bash
mkdir -p /etc/coopanion-tls
openssl req -x509 -newkey rsa:2048 -nodes -days 3650 \
  -keyout /etc/coopanion-tls/key.pem \
  -out /etc/coopanion-tls/cert.pem \
  -subj "/CN=203.0.113.10" \
  -addext "subjectAltName=IP:203.0.113.10"
```

### 4) 启动云端 Core 与 TLS 反代

Core 默认监听 `127.0.0.1:7788`，内置 `remote-hub` 监听 `127.0.0.1:7789`，`deploy/proxy.mjs` 统一在 `6185/TCP` 终结 TLS 并按前缀分流（`/edge/*` → `7789`，其余 → `7788`）。**防火墙仅需开放 `6185/TCP`**。

```bash
# 终端 1：启动无头云端 Core
corepack pnpm run start:cloud

# 终端 2：启动 TLS 反向代理
TLS_CERT=/etc/coopanion-tls/cert.pem \
TLS_KEY=/etc/coopanion-tls/key.pem \
node deploy/proxy.mjs
```

<details>
<summary>systemd 托管模板（点击展开）</summary>

`/etc/systemd/system/coopanion-cloud.service`：

```ini
[Unit]
Description=Coopanion Cloud Core
After=network-online.target

[Service]
Type=simple
WorkingDirectory=/opt/Coopanion
Environment=CORTICO_HOME=/var/lib/coopanion/home
Environment=CORTICO_EXTENSIONS_DIR=/var/lib/coopanion/extensions
ExecStart=/usr/bin/env node --import tsx deploy/boot-cloud.ts
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
```

`/etc/systemd/system/coopanion-proxy.service`：

```ini
[Unit]
Description=Coopanion TLS Reverse Proxy
After=coopanion-cloud.service

[Service]
Type=simple
WorkingDirectory=/opt/Coopanion
Environment=PORT=6185
Environment=TLS_CERT=/etc/coopanion-tls/cert.pem
Environment=TLS_KEY=/etc/coopanion-tls/key.pem
ExecStart=/usr/bin/env node deploy/proxy.mjs
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
```

启用服务：

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now coopanion-cloud coopanion-proxy
```

</details>

### 5) 生成初始管理员配对令牌并配置 API Key

1. 在云端服务器执行以下命令生成首个管理员 `cpk_...` 配对令牌（若使用 systemd，请指定相同的 `CORTICO_HOME`；如云端 Core 已在运行，生成后需重启服务生效）：

```bash
# 默认数据目录（build/home/companion）
corepack pnpm run init:cloud-token

# 若使用 systemd 托管的自定义 CORTICO_HOME
CORTICO_HOME=/var/lib/coopanion/home corepack pnpm run init:cloud-token
```

2. 浏览器打开 `https://<你的域名或IP>:6185`，使用步骤 2 的密码登录并在设置中配置好模型服务的 API Key。
3. 待首台本地 Edge 客户端使用该管理员令牌接入后，即可在客户端设置窗口的 **多端聚合枢纽（Devices & Pairing）** 面板中直接为其他设备签发或吊销配对令牌。

## 2. 本地 Edge 部署

### 方式 A：下载预构建版本（推荐）

前往 [GitHub Releases](https://github.com/nzl1029/coopanion-edge/releases) 下载最新 `edge-v*` 预发布版：

- **Windows**：NSIS 安装包（`Coopanion-Edge-Setup-*.exe`）或免安装便携版（`*-portable.zip`）。
- **macOS / Linux**：默认发版仅构建 Windows；如需其他平台，可从源码构建。

### 方式 B：从源码运行或打包

```bash
git clone --recurse-submodules https://github.com/nzl1029/coopanion-edge.git
cd coopanion-edge
corepack pnpm install

# 启动本地 Edge 开发实例
COOPANION_MODE=edge corepack pnpm run dev:edge

# 或构建本地安装包（输出到 dist-edge/）
corepack pnpm run build:edge:installer
```

Windows PowerShell 启动示例：

```powershell
$env:COOPANION_MODE = "edge"
corepack pnpm run dev:edge
```

### 首次启动与配对

1. 启动 Edge 客户端，通过托盘图标或桌宠右键打开 **设置 → 远程连接**。
2. 填写连接信息：
   - **远端 Core 地址**：`https://<你的域名或IP>:6185`（443 端口可省略）
   - **远端 Hub 网关**：`wss://<你的域名或IP>:6185/edge/ws`
   - **设备别名**：自定义名称（如 `台式机`、`笔记本`）
   - **设备配对令牌**：填入云端签发的 `cpk_...`
   - **远端 WebUI 密码**：填入云端 `config.json` 中设置的密码
   - **TLS 高级设置**：公网 CA 证书留空即可；自签证书在此选择从服务器复制的 `cert.pem`
3. 点击 **保存并重连**。凭证会经系统 `safeStorage` 加密保存在本地，连接成功后设置窗口会自动切换为云端完整控制台。

## 许可证与第三方声明

- **代码许可**：遵循上游 [GNU Affero General Public License v3.0 or later](LICENSE)（`AGPL-3.0-or-later`）协议发布；**`packages/cortico-world-desktop-pet/web/whale/`（大肥鱼）与 `packages/cortico-world-desktop-pet/web/kitten/`（哈基米）下的角色贴图不在 AGPL 授权范围内**。
- **第三方声明与素材来源**：上述角色贴图的原设署名、厂商标志免责声明，以及语音模型、词典与运行时依赖的完整许可说明，详见 [`packages/cortico-world-desktop-pet/THIRD_PARTY_NOTICES.md`](packages/cortico-world-desktop-pet/THIRD_PARTY_NOTICES.md)（同步自上游 [Pal-AI-Lab/Coopanion](https://github.com/Pal-AI-Lab/Coopanion/blob/main/packages/cortico-world-desktop-pet/THIRD_PARTY_NOTICES.md)）。
