# Coopanion Edge

<p align="center">
  <a href="README.md">简体中文</a> ｜
  English
</p>

A cloud-edge split fork of [Pal-AI-Lab/Coopanion](https://github.com/Pal-AI-Lab/Coopanion): run a headless Cortico Core in the cloud (LLM brain, memory, agents, and multi-device hub) and a lightweight Electron desktop pet client (Edge) on local machines, with multi-device sync and cross-device pet teleportation.

See [docs/EDGE_ARCHITECTURE.md](docs/EDGE_ARCHITECTURE.md) for full architecture and protocol details.

**Requirements**: Node.js `>= 22`, pnpm 11 (`corepack enable`), Git.

## 1. Cloud Deployment (Headless, Minimal Pull)

### 1) Clone minimal files and build

Use `sparse-checkout` to skip desktop app assets/tests and skip the Electron binary download on headless servers:

```bash
git clone --depth 1 --filter=blob:none --sparse https://github.com/nzl1029/coopanion-edge.git
cd coopanion-edge
git sparse-checkout set vendor core console deploy scripts shared packages
git submodule update --init --depth 1 vendor/cortico

ELECTRON_SKIP_BINARY_DOWNLOAD=1 corepack pnpm install
corepack pnpm run build:cortico
```

### 2) Configure public host and password

Edit `<CORTICO_HOME>/companion/config.json` (default: `build/home/companion/config.json`, create if needed):

```json
{
  "web": {
    "allowedHosts": ["core.example.com"],
    "password": "replace-with-a-strong-password"
  }
}
```

> If using a public IP without a domain, put the IP string in `allowedHosts` (e.g. `["203.0.113.10"]`). You can also set the password via the `CORTICO_WEB_PASSWORD` environment variable.

### 3) Prepare a TLS certificate

- **With a domain**: use Let's Encrypt or your provider's certificate (`fullchain.pem` / `privkey.pem`).
- **IP-only / self-signed**: generate one and copy `cert.pem` to your local machine for client setup:

```bash
mkdir -p /etc/coopanion-tls
openssl req -x509 -newkey rsa:2048 -nodes -days 3650 \
  -keyout /etc/coopanion-tls/key.pem \
  -out /etc/coopanion-tls/cert.pem \
  -subj "/CN=203.0.113.10" \
  -addext "subjectAltName=IP:203.0.113.10"
```

### 4) Start Cloud Core and TLS reverse proxy

Core listens on `127.0.0.1:7788`, the built-in `remote-hub` listens on `127.0.0.1:7789`, and `deploy/proxy.mjs` terminates TLS on `6185/TCP` (`/edge/*` → `7789`, everything else → `7788`). **Only expose `6185/TCP` in your firewall.**

```bash
# Terminal 1: start headless Cloud Core
corepack pnpm run start:cloud

# Terminal 2: start TLS reverse proxy
TLS_CERT=/etc/coopanion-tls/cert.pem \
TLS_KEY=/etc/coopanion-tls/key.pem \
node deploy/proxy.mjs
```

<details>
<summary>systemd templates (click to expand)</summary>

`/etc/systemd/system/coopanion-cloud.service`:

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

`/etc/systemd/system/coopanion-proxy.service`:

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

Enable both services:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now coopanion-cloud coopanion-proxy
```

</details>

### 5) Generate initial admin pairing token and configure API key

1. Run the helper on your cloud server to generate the first admin `cpk_...` pairing token (pass the same `CORTICO_HOME` if using systemd; restart Cloud Core if it is already running):

```bash
# Default data directory (build/home/companion)
corepack pnpm run init:cloud-token

# Custom CORTICO_HOME (matching systemd)
CORTICO_HOME=/var/lib/coopanion/home corepack pnpm run init:cloud-token
```

2. Open `https://<your-host>:6185`, sign in with the password from Step 2, and configure your LLM provider API key in Settings.
3. Once your first Edge client connects using that admin token, you can issue or revoke pairing tokens for additional devices directly in the client's **Remote Multi-Device Hub → Devices & Pairing** panel.

## 2. Local Edge Deployment

### Option A: Prebuilt Releases (Recommended)

Download the latest `edge-v*` pre-release from [GitHub Releases](https://github.com/nzl1029/coopanion-edge/releases):

- **Windows**: NSIS installer (`Coopanion-Edge-Setup-*.exe`) or portable archive (`*-portable.zip`).
- **macOS / Linux**: releases default to Windows only; build from source for other platforms.

### Option B: Run or Build from Source

```bash
git clone --recurse-submodules https://github.com/nzl1029/coopanion-edge.git
cd coopanion-edge
corepack pnpm install

# Run Edge in dev mode
COOPANION_MODE=edge corepack pnpm run dev:edge

# Or build a native installer (output in dist-edge/)
corepack pnpm run build:edge:installer
```

Windows PowerShell:

```powershell
$env:COOPANION_MODE = "edge"
corepack pnpm run dev:edge
```

### First Launch and Pairing

1. Launch the Edge client and open **Settings → Remote Connection** from the tray icon or pet context menu.
2. Fill in the form:
   - **Remote Core URL**: `https://<your-host>:6185` (omit port if 443)
   - **Remote Hub Gateway URL**: `wss://<your-host>:6185/edge/ws`
   - **Device Alias**: friendly name (e.g. `Desktop`, `Laptop`)
   - **Device Pairing Token**: the `cpk_...` token issued on the server
   - **Remote WebUI Password**: the password configured in `config.json`
   - **TLS Advanced Settings**: leave empty for public CA certs; select your copied `cert.pem` for self-signed certs
3. Click **Save & Reconnect**. Credentials are encrypted via Electron `safeStorage`; once connected, the Settings window loads the full cloud console automatically.

## License & Third-Party Notices

- **Code License**: Licensed under the [GNU Affero General Public License v3.0 or later](LICENSE) (`AGPL-3.0-or-later`), matching upstream, **excluding the character sprites under `packages/cortico-world-desktop-pet/web/whale/` and `packages/cortico-world-desktop-pet/web/kitten/`**.
- **Third-Party Notices**: Character design credits, trademark disclaimers, and full license notices for bundled speech data, models, and runtime dependencies are documented in [`packages/cortico-world-desktop-pet/THIRD_PARTY_NOTICES.md`](packages/cortico-world-desktop-pet/THIRD_PARTY_NOTICES.md) (from upstream [Pal-AI-Lab/Coopanion](https://github.com/Pal-AI-Lab/Coopanion/blob/main/packages/cortico-world-desktop-pet/THIRD_PARTY_NOTICES.md)).
