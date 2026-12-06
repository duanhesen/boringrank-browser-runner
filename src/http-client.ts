import http from "node:http";
import https from "node:https";
import tls from "node:tls";

export interface SimpleHttpResponse {
  ok: boolean;
  status: number;
  headers: Record<string, string>;
  buffer: Buffer;
  text(): string;
  json<T = unknown>(): T;
}

function shouldBypassProxy(hostname: string): boolean {
  const h = hostname.toLowerCase();
  if (h === "localhost" || h === "127.0.0.1" || h === "::1" || h.endsWith(".local")) {
    return true;
  }
  const noProxy = (process.env.NO_PROXY || process.env.no_proxy || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  return noProxy.some((entry) => h === entry || (entry.startsWith(".") && h.endsWith(entry)));
}

function getEnvProxyUrl(targetProtocol: string): string | null {
  if (targetProtocol === "https:") {
    return process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy || null;
  }
  return process.env.HTTP_PROXY || process.env.http_proxy || null;
}

/**
 * Proxy-aware HTTP/HTTPS fetch for Node.js (zero external dependencies).
 * Uses native `fetch()` directly when no proxy applies, and cleanly tunnels
 * through `HTTPS_PROXY` / `HTTP_PROXY` via HTTP CONNECT when running behind a proxy.
 */
export async function proxyAwareFetch(
  url: string,
  init: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    timeoutMs?: number;
  } = {}
): Promise<SimpleHttpResponse> {
  const parsed = new URL(url);
  const timeoutMs = init.timeoutMs ?? 25_000;
  const proxyRaw = shouldBypassProxy(parsed.hostname) ? null : getEnvProxyUrl(parsed.protocol);

  if (!proxyRaw) {
    const res = await fetch(url, {
      method: init.method || "GET",
      headers: init.headers,
      body: init.body,
      redirect: "follow",
      signal: AbortSignal.timeout(timeoutMs),
    });
    const buffer = Buffer.from(await res.arrayBuffer());
    const headers: Record<string, string> = {};
    res.headers.forEach((v, k) => {
      headers[k.toLowerCase()] = v;
    });
    return {
      ok: res.ok,
      status: res.status,
      headers,
      buffer,
      text: () => buffer.toString("utf8"),
      json: <T = unknown>() => JSON.parse(buffer.toString("utf8")) as T,
    };
  }

  return requestViaHttpProxy(parsed, new URL(proxyRaw), init, timeoutMs, 0);
}

function requestViaHttpProxy(
  target: URL,
  proxy: URL,
  init: { method?: string; headers?: Record<string, string>; body?: string },
  timeoutMs: number,
  redirects: number
): Promise<SimpleHttpResponse> {
  return new Promise((resolve, reject) => {
    const deadline = setTimeout(() => {
      reject(new Error(`Proxy request timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    const finish = (err: Error | null, res?: SimpleHttpResponse) => {
      clearTimeout(deadline);
      if (err) reject(err);
      else resolve(res!);
    };

    const proxyHeaders: Record<string, string> = {
      Host: `${target.hostname}:${target.port || (target.protocol === "https:" ? 443 : 80)}`,
    };
    if (proxy.username) {
      const creds = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password || "")}`;
      proxyHeaders["Proxy-Authorization"] = `Basic ${Buffer.from(creds).toString("base64")}`;
    }

    const sendPayload = (res: http.IncomingMessage) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        const status = res.statusCode || 0;
        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries(res.headers)) {
          if (typeof v === "string") headers[k.toLowerCase()] = v;
          else if (Array.isArray(v)) headers[k.toLowerCase()] = v.join(", ");
        }
        if (status >= 300 && status < 400 && headers.location && redirects < 5) {
          try {
            const nextUrl = new URL(headers.location, target.toString());
            clearTimeout(deadline);
            requestViaHttpProxy(nextUrl, proxy, { ...init, method: status === 303 ? "GET" : init.method }, timeoutMs, redirects + 1)
              .then(resolve)
              .catch(reject);
            return;
          } catch {}
        }
        const buffer = Buffer.concat(chunks);
        finish(null, {
          ok: status >= 200 && status < 300,
          status,
          headers,
          buffer,
          text: () => buffer.toString("utf8"),
          json: <T = unknown>() => JSON.parse(buffer.toString("utf8")) as T,
        });
      });
      res.on("error", (e) => finish(e));
    };

    if (target.protocol === "http:") {
      const req = http.request(
        {
          hostname: proxy.hostname,
          port: Number(proxy.port || 80),
          method: init.method || "GET",
          path: target.toString(),
          headers: {
            ...init.headers,
            ...(proxyHeaders["Proxy-Authorization"] ? { "Proxy-Authorization": proxyHeaders["Proxy-Authorization"] } : {}),
            Host: target.host,
          },
        },
        sendPayload
      );
      req.on("error", (e) => finish(e));
      if (init.body) req.write(init.body);
      req.end();
      return;
    }

    const targetPort = Number(target.port || 443);
    const connectReq = http.request({
      hostname: proxy.hostname,
      port: Number(proxy.port || 80),
      method: "CONNECT",
      path: `${target.hostname}:${targetPort}`,
      headers: proxyHeaders,
    });

    connectReq.on("connect", (connectRes, socket) => {
      if (connectRes.statusCode !== 200) {
        socket.destroy();
        finish(new Error(`Proxy CONNECT failed with HTTP ${connectRes.statusCode}`));
        return;
      }
      const tlsSocket = tls.connect({
        socket,
        servername: target.hostname,
        rejectUnauthorized: true,
      });
      const req = https.request(
        {
          hostname: target.hostname,
          port: targetPort,
          path: `${target.pathname}${target.search}`,
          method: init.method || "GET",
          headers: {
            Host: target.host,
            ...init.headers,
            ...(init.body ? { "Content-Length": String(Buffer.byteLength(init.body, "utf8")) } : {}),
          },
          createConnection: () => tlsSocket,
        },
        sendPayload
      );
      req.on("error", (e) => finish(e));
      if (init.body) req.write(init.body);
      req.end();
    });
    connectReq.on("error", (e) => finish(e));
    connectReq.end();
  });
}
