const fs = require("fs");
const path = require("path");
const http = require("http");
const https = require("https");

const PORT = Number(process.env.PORT || 3000);
const PUBLIC_DIR = path.join(__dirname, "public");
const MAX_BODY_BYTES = 4.4 * 1024 * 1024;

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
};

function readRawBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error("PAYLOAD_TOO_LARGE"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

async function proxyToBot(req, res) {
  const backendRaw = (process.env.BACKEND_URL || "").trim().replace(/\/+$/, "");
  const proxySecret = (process.env.PROXY_SECRET || "").trim();
  const tlsCaB64 = (process.env.BACKEND_TLS_CA || "").trim();

  if (!backendRaw || !proxySecret) {
    res.statusCode = 500;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.end(JSON.stringify({ ok: false, error: "Proxy env vars (BACKEND_URL / PROXY_SECRET) not configured" }));
    return;
  }

  let bodyBuf = Buffer.alloc(0);
  if (req.method !== "GET" && req.method !== "HEAD") {
    try {
      bodyBuf = await readRawBody(req);
    } catch (err) {
      res.statusCode = err.message === "PAYLOAD_TOO_LARGE" ? 413 : 400;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.end(JSON.stringify({ ok: false, error: err.message }));
      return;
    }
  }

  const targetUrl = new URL(req.url, backendRaw);
  const isHttps = targetUrl.protocol === "https:";
  const transport = isHttps ? https : http;

  const outHeaders = {
    "x-proxy-secret": proxySecret,
    "content-type": req.headers["content-type"] || "application/json",
    "content-length": String(bodyBuf.length),
  };
  if (req.headers["x-telegram-init-data"]) {
    outHeaders["x-telegram-init-data"] = req.headers["x-telegram-init-data"];
  }

  const options = {
    protocol: targetUrl.protocol,
    hostname: targetUrl.hostname,
    port: targetUrl.port || (isHttps ? 443 : 80),
    path: targetUrl.pathname + targetUrl.search,
    method: req.method,
    headers: outHeaders,
    timeout: 26000,
  };

  if (isHttps && tlsCaB64) {
    options.ca = Buffer.from(tlsCaB64, "base64");
    options.rejectUnauthorized = true;
    options.checkServerIdentity = () => undefined;
  }

  await new Promise((resolve) => {
    const canRetry = req.method === "GET" || req.method === "HEAD";
    let attempts = 0;
    const doRequest = () => {
      attempts += 1;
      let settled = false;
      const upstream = transport.request(options, (upRes) => {
        const respChunks = [];
        upRes.on("data", (c) => respChunks.push(c));
        upRes.on("end", () => {
          if (settled) return;
          settled = true;
          res.statusCode = upRes.statusCode || 502;
          res.setHeader("Content-Type", upRes.headers["content-type"] || "application/json; charset=utf-8");
          res.setHeader("Cache-Control", "no-store");
          res.end(Buffer.concat(respChunks));
          resolve();
        });
      });

      upstream.on("timeout", () => {
        upstream.destroy(new Error("UPSTREAM_TIMEOUT"));
      });

      upstream.on("error", (err) => {
        if (settled) return;
        const code = err.code || err.message || "";
        const isTransient = /ECONNRESET|EPIPE|ETIMEDOUT|ECONNABORTED|UPSTREAM_TIMEOUT/i.test(code);
        if (canRetry && isTransient && attempts < 2) {
          settled = true;
          setTimeout(doRequest, 300);
          return;
        }
        settled = true;
        res.statusCode = 502;
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        res.end(
          JSON.stringify({
            ok: false,
            error: `Сервер бота недоступен (${code})`,
            retryable: true,
          })
        );
        resolve();
      });

      if (bodyBuf.length > 0) {
        upstream.write(bodyBuf);
      }
      upstream.end();
    };
    doRequest();
  });
}

function serveStatic(reqPath, res) {
  let clean = decodeURIComponent((reqPath || "/").split("?")[0]);
  if (clean === "/") clean = "/index.html";
  const resolved = path.resolve(PUBLIC_DIR, "." + clean);
  const rel = path.relative(PUBLIC_DIR, resolved);
  let targetFile = resolved;
  if (rel.startsWith("..") || path.isAbsolute(rel) || !fs.existsSync(targetFile) || fs.statSync(targetFile).isDirectory()) {
    targetFile = path.join(PUBLIC_DIR, "index.html");
  }
  const ext = path.extname(targetFile).toLowerCase();
  res.statusCode = 200;
  res.setHeader("Content-Type", MIME_TYPES[ext] || "application/octet-stream");
  res.setHeader("Cache-Control", ext === ".html" ? "no-store" : "no-cache");
  fs.createReadStream(targetFile).pipe(res);
}

let tgSdkCache = { body: null, fetchedAt: 0 };
const TG_SDK_FALLBACK = `(function(){
  if (window.Telegram && window.Telegram.WebApp) return;
  var hash = (window.location.hash || "").replace(/^#/, "");
  var params = new URLSearchParams(hash);
  var initData = params.get("tgWebAppData") || "";
  window.Telegram = window.Telegram || {};
  window.Telegram.WebApp = {
    initData: initData,
    initDataUnsafe: {},
    version: params.get("tgWebAppVersion") || "7.0",
    platform: params.get("tgWebAppPlatform") || "unknown",
    ready: function(){},
    expand: function(){},
    close: function(){},
    BackButton: { show: function(){}, hide: function(){}, onClick: function(){} },
    HapticFeedback: { impactOccurred: function(){}, notificationOccurred: function(){} }
  };
})();`;

function fetchTelegramSdk() {
  return new Promise((resolve) => {
    const req = https.get(
      "https://telegram.org/js/telegram-web-app.js",
      { timeout: 8000, headers: { "User-Agent": "Mozilla/5.0" } },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          resolve(null);
          return;
        }
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          resolve(text.includes("WebApp") ? text : null);
        });
      }
    );
    req.on("timeout", () => { req.destroy(); resolve(null); });
    req.on("error", () => resolve(null));
  });
}

async function serveTelegramSdk(res) {
  const now = Date.now();
  if (!tgSdkCache.body || now - tgSdkCache.fetchedAt > 12 * 3600 * 1000) {
    const fresh = await fetchTelegramSdk();
    if (fresh) {
      tgSdkCache = { body: fresh, fetchedAt: now };
    }
  }
  const out = tgSdkCache.body || TG_SDK_FALLBACK;
  res.statusCode = 200;
  res.setHeader("Content-Type", "application/javascript; charset=utf-8");
  res.setHeader("Cache-Control", tgSdkCache.body ? "public, max-age=3600" : "no-store");
  res.end(out);
}

const server = http.createServer(async (req, res) => {
  const pathname = (req.url || "/").split("?")[0];
  if (pathname === "/_up") {
    res.statusCode = 200;
    res.setHeader("Content-Type", "text/plain");
    res.end("ok");
    return;
  }
  if (pathname === "/telegram-web-app.js") {
    await serveTelegramSdk(res);
    return;
  }
  if (pathname === "/health" || pathname.startsWith("/api/")) {
    await proxyToBot(req, res);
    return;
  }
  serveStatic(pathname, res);
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`FunPay Mini App listening on 0.0.0.0:${PORT}`);
});
