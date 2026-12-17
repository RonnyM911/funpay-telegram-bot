const fs = require("fs");
const path = require("path");
const http = require("http");
const https = require("https");
const zlib = require("zlib");
const crypto = require("crypto");

const PORT = Number(process.env.PORT || 3000);
const PUBLIC_DIR = path.join(__dirname, "public");
const MAX_BODY_BYTES = 4.4 * 1024 * 1024;
const httpAgent = new http.Agent({ keepAlive: true, keepAliveMsecs: 15000, maxSockets: 16, maxFreeSockets: 8 });
const httpsAgent = new https.Agent({ keepAlive: true, keepAliveMsecs: 15000, maxSockets: 16, maxFreeSockets: 8, maxCachedSessions: 32 });

function computeFrontendRev() {
  try {
    const h = crypto.createHash("sha1");
    for (const fname of ["index.html", "app.js", "styles.css"]) {
      const fpath = path.join(PUBLIC_DIR, fname);
      if (fs.existsSync(fpath)) h.update(fs.readFileSync(fpath));
    }
    return h.digest("hex").slice(0, 12);
  } catch (_) {
    return String(Date.now());
  }
}
const FRONTEND_REV = computeFrontendRev();

function sendCompressed(req, res, statusCode, contentType, cacheControl, bodyBuf) {
  const buf = Buffer.isBuffer(bodyBuf) ? bodyBuf : Buffer.from(String(bodyBuf || ""), "utf8");
  const ae = String(req.headers["accept-encoding"] || "");
  const isCompressible = /text|javascript|json|css|svg/i.test(contentType);
  res.statusCode = statusCode;
  res.setHeader("Content-Type", contentType);
  res.setHeader("X-Miniapp-Rev", FRONTEND_REV);
  if (cacheControl) res.setHeader("Cache-Control", cacheControl);
  if (isCompressible && buf.length > 512 && /\bgzip\b/i.test(ae)) {
    zlib.gzip(buf, { level: 6 }, (err, gz) => {
      if (err) {
        res.end(buf);
        return;
      }
      res.setHeader("Content-Encoding", "gzip");
      res.setHeader("Vary", "Accept-Encoding");
      res.end(gz);
    });
    return;
  }
  res.end(buf);
}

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
    res.setHeader("X-Miniapp-Rev", FRONTEND_REV);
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
      res.setHeader("X-Miniapp-Rev", FRONTEND_REV);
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
  if (req.headers["x-blru-token"]) {
    outHeaders["x-blru-token"] = req.headers["x-blru-token"];
  }
  if (req.headers["authorization"]) {
    outHeaders["authorization"] = req.headers["authorization"];
  }

  const options = {
    protocol: targetUrl.protocol,
    hostname: targetUrl.hostname,
    port: targetUrl.port || (isHttps ? 443 : 80),
    path: targetUrl.pathname + targetUrl.search,
    method: req.method,
    headers: outHeaders,
    timeout: /\/(?:ai-ticket|ai-test)/i.test(targetUrl.pathname)
      ? 90000
      : ((req.method !== "GET" || /\/(?:analysis|orders|lots\/bulk)/i.test(targetUrl.pathname)) ? 42000 : 22000),
    agent: isHttps ? httpsAgent : httpAgent,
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
          sendCompressed(
            req,
            res,
            upRes.statusCode || 502,
            upRes.headers["content-type"] || "application/json; charset=utf-8",
            "no-store",
            Buffer.concat(respChunks)
          );
          resolve();
        });
      });

      upstream.on("timeout", () => {
        upstream.destroy(new Error("UPSTREAM_TIMEOUT"));
      });

      upstream.on("error", (err) => {
        if (settled) return;
        const code = err.code || err.message || "";
        const isTransient = /ECONNRESET|EPIPE|ECONNABORTED/i.test(code);
        const canStaleRetry = Boolean(upstream.reusedSocket) && /ECONNRESET|EPIPE/i.test(code);
        if ((canRetry || canStaleRetry) && isTransient && attempts < 2) {
          settled = true;
          setTimeout(doRequest, canStaleRetry ? 25 : 300);
          return;
        }
        settled = true;
        res.statusCode = 502;
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("X-Miniapp-Rev", FRONTEND_REV);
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

function serveStatic(req, res, rawUrl) {
  const [rawPath, rawQuery = ""] = String(rawUrl || "/").split("?");
  let clean = decodeURIComponent(rawPath || "/");
  if (clean === "/") clean = "/index.html";
  const resolved = path.resolve(PUBLIC_DIR, "." + clean);
  const rel = path.relative(PUBLIC_DIR, resolved);
  let targetFile = resolved;
  if (rel.startsWith("..") || path.isAbsolute(rel) || !fs.existsSync(targetFile) || fs.statSync(targetFile).isDirectory()) {
    targetFile = path.join(PUBLIC_DIR, "index.html");
  }
  const ext = path.extname(targetFile).toLowerCase();
  const hasVersion = /(?:^|&)v=/.test(rawQuery);
  const cacheControl = ext === ".html" ? "no-store" : (hasVersion ? "public, max-age=3600" : "no-cache");
  fs.readFile(targetFile, (err, buf) => {
    if (err) {
      res.statusCode = 500;
      res.end("Read error");
      return;
    }
    sendCompressed(req, res, 200, MIME_TYPES[ext] || "application/octet-stream", cacheControl, buf);
  });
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

async function warmTelegramSdk() {
  const now = Date.now();
  if (tgSdkCache.body && now - tgSdkCache.fetchedAt <= 12 * 3600 * 1000) return;
  const fresh = await fetchTelegramSdk();
  if (fresh) tgSdkCache = { body: fresh, fetchedAt: Date.now() };
}

async function serveTelegramSdk(req, res) {
  await warmTelegramSdk();
  const out = tgSdkCache.body || TG_SDK_FALLBACK;
  sendCompressed(
    req,
    res,
    200,
    "application/javascript; charset=utf-8",
    tgSdkCache.body ? "public, max-age=3600" : "no-store",
    Buffer.from(out, "utf8")
  );
}

const server = http.createServer(async (req, res) => {
  const pathname = (req.url || "/").split("?")[0];
  if (pathname === "/_up") {
    res.statusCode = 200;
    res.setHeader("Content-Type", "text/plain");
    res.end("ok");
    return;
  }
  if (pathname === "/miniapp-version") {
    sendCompressed(
      req,
      res,
      200,
      "application/json; charset=utf-8",
      "no-store",
      Buffer.from(JSON.stringify({ ok: true, rev: FRONTEND_REV }), "utf8")
    );
    return;
  }
  if (pathname === "/telegram-web-app.js") {
    await serveTelegramSdk(req, res);
    return;
  }
  if (pathname === "/health" || pathname.startsWith("/api/")) {
    await proxyToBot(req, res);
    return;
  }
  serveStatic(req, res, req.url || "/");
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`FunPay Mini App listening on 0.0.0.0:${PORT} (rev=${FRONTEND_REV})`);
  setTimeout(() => { warmTelegramSdk().catch(() => {}); }, 50);
});
