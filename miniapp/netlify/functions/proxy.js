const http = require("http");
const https = require("https");

exports.handler = async function handler(event) {
  const backendRaw = (process.env.BACKEND_URL || "").trim().replace(/\/+$/, "");
  const proxySecret = (process.env.PROXY_SECRET || "").trim();
  const tlsCaB64 = (process.env.BACKEND_TLS_CA || "").trim();

  if (!backendRaw || !proxySecret) {
    return {
      statusCode: 500,
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({ ok: false, error: "Proxy env vars (BACKEND_URL / PROXY_SECRET) not configured" }),
    };
  }

  let reqPathAndSearch = "/";
  try {
    if (event.rawUrl) {
      const parsed = new URL(event.rawUrl);
      reqPathAndSearch = parsed.pathname + parsed.search;
    } else {
      const q = event.rawQuery ? `?${event.rawQuery}` : "";
      reqPathAndSearch = (event.path || "/") + q;
    }
  } catch (_) {
    reqPathAndSearch = event.path || "/";
  }

  const targetUrl = new URL(reqPathAndSearch, backendRaw);
  const isHttps = targetUrl.protocol === "https:";
  const transport = isHttps ? https : http;

  const method = (event.httpMethod || "GET").toUpperCase();
  let bodyBuf = Buffer.alloc(0);
  if (method !== "GET" && method !== "HEAD" && event.body) {
    bodyBuf = event.isBase64Encoded
      ? Buffer.from(event.body, "base64")
      : Buffer.from(event.body, "utf8");
  }

  const inHeaders = event.headers || {};
  const outHeaders = {
    "x-proxy-secret": proxySecret,
    "content-type": inHeaders["content-type"] || "application/json",
    "content-length": String(bodyBuf.length),
  };
  if (inHeaders["x-telegram-init-data"]) {
    outHeaders["x-telegram-init-data"] = inHeaders["x-telegram-init-data"];
  }

  const options = {
    protocol: targetUrl.protocol,
    hostname: targetUrl.hostname,
    port: targetUrl.port || (isHttps ? 443 : 80),
    path: targetUrl.pathname + targetUrl.search,
    method,
    headers: outHeaders,
    timeout: 26000,
  };

  if (isHttps && tlsCaB64) {
    options.ca = Buffer.from(tlsCaB64, "base64");
    options.rejectUnauthorized = true;
    options.checkServerIdentity = () => undefined;
  }

  return await new Promise((resolve) => {
    const canRetry = method === "GET" || method === "HEAD";
    let attempts = 0;
    const doRequest = () => {
      attempts += 1;
      let settled = false;
      const upstream = transport.request(options, (upRes) => {
        const chunks = [];
        upRes.on("data", (c) => chunks.push(c));
        upRes.on("end", () => {
          if (settled) return;
          settled = true;
          const respBuf = Buffer.concat(chunks);
          resolve({
            statusCode: upRes.statusCode || 502,
            headers: {
              "Content-Type": upRes.headers["content-type"] || "application/json; charset=utf-8",
              "Cache-Control": "no-store",
            },
            body: respBuf.toString("base64"),
            isBase64Encoded: true,
          });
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
        resolve({
          statusCode: 502,
          headers: { "Content-Type": "application/json; charset=utf-8" },
          body: JSON.stringify({
            ok: false,
            error: `Сервер бота недоступен (${code})`,
            retryable: true,
          }),
        });
      });

      if (bodyBuf.length > 0) {
        upstream.write(bodyBuf);
      }
      upstream.end();
    };
    doRequest();
  });
};
