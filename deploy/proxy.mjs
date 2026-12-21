/**
 * 远端部署唯一的公网入口：终止 TLS，再转发给 Core 的 WebUI
 * （默认 `127.0.0.1:7788`）或远端枢纽的边缘网关（`127.0.0.1:7789`）。
 *
 * 只用一条按前缀的规则挑选上游：`/edge/` 之下是设备边缘，其余全部归控制台。
 * 这里刻意按前缀而不是按接口白名单——Core 新增接口、静态资源以及控制台自己的
 * 面板流（`/ws/providers/<page>/panels/<panel>`）都不必改本文件，
 * 枢纽以后新增 `/edge/<something>` 也同样自动覆盖。
 *
 * `Host` 与 `Origin` 原样透传。要让 Core 认这个对外名字，请在它的配置里登记：
 *
 *   "web": { "allowedHosts": ["core.example.com"] }
 *
 * 这样它的 Host/Origin 校验（`vendor/cortico/src/web/server.ts` 里的 DNS 重绑定防护）
 * 才会按真实域名执行；若在此处改写成 `127.0.0.1`，等于把那道防护关掉。
 * Core 与枢纽都只提供明文 HTTP，所以 TLS 只存在于本进程。
 *
 * 这是部署件，不属于应用本体：不参与 stage、pack，也不在零 Agent 扫描范围内。
 *
 * 环境变量：PORT（6185）、CORE_PORT（7788）、EDGE_PORT（7789）、TLS_CERT、TLS_KEY。
 * 运行：TLS_CERT=/etc/tls/cert.pem TLS_KEY=/etc/tls/key.pem node deploy/proxy.mjs
 */
import { readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { connect as netConnect } from 'node:net';

const LISTEN_PORT = Number(process.env.PORT || 6185);
const CORE_PORT = Number(process.env.CORE_PORT || 7788);
const EDGE_PORT = Number(process.env.EDGE_PORT || 7789);
const UPSTREAM_HOST = '127.0.0.1';
const CERT_FILE = process.env.TLS_CERT;
const KEY_FILE = process.env.TLS_KEY;

if (!CERT_FILE || !KEY_FILE) {
  console.error('[proxy] TLS_CERT and TLS_KEY are required (paths to the certificate and its key)');
  process.exit(1);
}

/** 唯一的分流规则：`/edge/...` 是设备边缘，其余全部归控制台。 */
function upstreamPort(rawUrl) {
  const path = (rawUrl || '/').split('?')[0];
  return path === '/edge' || path.startsWith('/edge/') ? EDGE_PORT : CORE_PORT;
}

function upstreamHeaders(req) {
  return {
    ...req.headers,
    'x-forwarded-for': req.socket.remoteAddress || '',
    'x-forwarded-proto': 'https',
  };
}

const server = createHttpsServer(
  { cert: readFileSync(CERT_FILE), key: readFileSync(KEY_FILE) },
  (req, res) => {
    const port = upstreamPort(req.url);
    const up = httpRequest(
      { host: UPSTREAM_HOST, port, path: req.url || '/', method: req.method, headers: upstreamHeaders(req) },
      (upRes) => {
        // 只做管道、绝不缓冲：控制台的 `text/event-stream` 与枢纽 25MB 的 blob
        // 都需要字节一到就透传。
        res.writeHead(upRes.statusCode || 502, upRes.headers);
        upRes.pipe(res);
        upRes.on('error', () => {
          if (!res.writableEnded) res.end();
        });
      },
    );
    up.on('error', (err) => {
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(`Upstream error: ${err.message}`);
    });
    req.on('error', () => up.destroy());
    res.on('close', () => {
      if (!res.writableEnded) up.destroy();
    });
    req.pipe(up);
  },
);

// `/edge/ws` 与控制台的面板流都是 WebSocket：同样一条规则挑选上游，
// 之后就是纯粹的双向字节隧道。
server.on('upgrade', (req, clientSocket, head) => {
  const port = upstreamPort(req.url);
  const upSocket = netConnect(port, UPSTREAM_HOST, () => {
    upSocket.setKeepAlive(true, 10_000);
    upSocket.setNoDelay(true);
    clientSocket.setKeepAlive(true, 10_000);
    clientSocket.setNoDelay(true);
    let raw = `${req.method} ${req.url} HTTP/${req.httpVersion}\r\n`;
    for (let i = 0; i < req.rawHeaders.length; i += 2) raw += `${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}\r\n`;
    raw += `X-Forwarded-For: ${req.socket.remoteAddress || ''}\r\nX-Forwarded-Proto: https\r\n\r\n`;
    upSocket.write(raw);
    if (head?.length) upSocket.write(head);
    upSocket.pipe(clientSocket);
    clientSocket.pipe(upSocket);
  });
  upSocket.on('error', () => clientSocket.destroy());
  clientSocket.on('error', () => upSocket.destroy());
});

// 慢速链路上的 25MB blob 上传不能被默认的整请求超时掐断。
server.requestTimeout = 0;

server.listen(LISTEN_PORT, '0.0.0.0', () => {
  console.log(`[proxy] https://0.0.0.0:${LISTEN_PORT} -> console 127.0.0.1:${CORE_PORT}, edge 127.0.0.1:${EDGE_PORT}`);
});
