import http from "node:http";
import crypto from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const PORT = Number(process.env.PORT || 8080);
const PROXY_API_KEY = (process.env.PROXY_API_KEY || "").trim();
const MODELS = (process.env.MODELS?.trim() || "glm-5.3-flash-free,deepseek-v4.1-flash-free")
  .split(",")
  .map((m) => m.trim())
  .filter(Boolean);
const CLIENT_NAME = process.env.OPENCODE_CLIENT || "opencode-free-proxy";
const CLIENT_VERSION = process.env.OPENCODE_CLIENT_VERSION || "1.0.0";

if (!PROXY_API_KEY) {
  console.error("ERROR: Set PROXY_API_KEY in Railway Variables before starting.");
  process.exit(1);
}

async function loadModule() {
  const candidates = [];
  try {
    const pkg = JSON.parse(readFileSync("./package.json", "utf8"));
    if (typeof pkg.main === "string") candidates.push(pkg.main);
  } catch {
    // ignore unreadable package.json
  }
  candidates.push("./dist/index.js", "./dist/src/index.js");

  for (const rel of candidates) {
    const full = path.resolve(rel);
    if (existsSync(full)) {
      const mod = await import(pathToFileURL(full).href);
      const createOpenCodeFree = mod.createOpenCodeFree ?? mod.default?.createOpenCodeFree;
      const buildOpenCodeUserAgent =
        mod.buildOpenCodeUserAgent ?? mod.default?.buildOpenCodeUserAgent;
      if (typeof createOpenCodeFree === "function") {
        return { createOpenCodeFree, buildOpenCodeUserAgent };
      }
    }
  }

  const distContents = existsSync("./dist")
    ? readdirSync("./dist").join(", ")
    : "(dist folder missing)";
  throw new Error(
    `Could not find createOpenCodeFree in build output. Run "npm run build" first. dist/: ${distContents}`
  );
}

const { createOpenCodeFree, buildOpenCodeUserAgent } = await loadModule();

const opencode = createOpenCodeFree({
  client: CLIENT_NAME,
  clientVersion: CLIENT_VERSION,
});

const USER_AGENT =
  typeof buildOpenCodeUserAgent === "function"
    ? buildOpenCodeUserAgent(CLIENT_NAME, CLIENT_VERSION)
    : `opencode/latest/1.18.0/${CLIENT_NAME}`;

function sha256(value) {
  return crypto.createHash("sha256").update(value).digest();
}

function isAuthorized(req) {
  const header = req.headers.authorization || "";
  if (!header.startsWith("Bearer ")) return false;
  const token = header.slice(7).trim();
  return crypto.timingSafeEqual(sha256(token), sha256(PROXY_API_KEY));
}

function sendJson(res, status, payload) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(payload));
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function getRequestBaseUrl(req) {
  const rawProto = String(req.headers["x-forwarded-proto"] || "http")
    .split(",")[0]
    .trim();
  const proto = rawProto === "https" ? "https" : "http";
  const host = String(req.headers.host || `localhost:${PORT}`);
  return `${proto}://${host}/v1`;
}

function getHealthPayload() {
  return {
    status: "ok",
    service: "opencode-free-proxy",
    moduleLoaded: true,
    apiKeyConfigured: Boolean(PROXY_API_KEY),
    models: MODELS,
    toolAlias: "read_file <-> read (only when client sends real read_file)",
    endpoint: opencode.endpoint,
    userAgent: USER_AGENT,
    nodeVersion: process.version,
    port: PORT,
    uptimeSeconds: Math.floor(process.uptime()),
  };
}

function renderDashboardHtml(baseUrl) {
  const health = getHealthPayload();
  const modelsBadges = health.models
    .map((m) => `<span class="badge model">${escapeHtml(m)}</span>`)
    .join("");
  const safeBaseUrl = escapeHtml(baseUrl);
  const safeEndpoint = escapeHtml(health.endpoint);
  const safeUa = escapeHtml(health.userAgent);
  const safeNode = escapeHtml(health.nodeVersion);
  const safePort = escapeHtml(String(health.port));
  const safeUptime = escapeHtml(String(health.uptimeSeconds));
  const sampleCurl = escapeHtml(
    `curl ${baseUrl}/models -H "Authorization: Bearer YOUR_PROXY_API_KEY"`
  );

  return `<!doctype html>
<html lang="fa" dir="rtl">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>وضعیت سرور opencode-free</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #0b1020;
      --card: #121a30;
      --border: #243154;
      --text: #e8eefc;
      --muted: #98a8cc;
      --ok: #22c55e;
      --ok-bg: rgba(34, 197, 94, 0.12);
      --err: #ef4444;
      --err-bg: rgba(239, 68, 68, 0.12);
      --accent: #3b82f6;
      --accent-hover: #2563eb;
      --code-bg: #0a0f1d;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 24px 16px 48px;
      font-family: system-ui, -apple-system, "Segoe UI", Tahoma, sans-serif;
      background: radial-gradient(circle at top right, #172347 0%, var(--bg) 52%);
      color: var(--text);
      line-height: 1.6;
    }
    .wrap { max-width: 860px; margin: 0 auto; }
    header {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      margin-bottom: 20px;
    }
    h1 { margin: 0; font-size: 1.45rem; font-weight: 700; }
    .subtitle { margin: 4px 0 0; color: var(--muted); font-size: 0.92rem; }
    .status-pill {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      padding: 8px 14px;
      border-radius: 999px;
      font-size: 0.9rem;
      font-weight: 600;
      background: var(--ok-bg);
      color: #86efac;
      border: 1px solid rgba(34, 197, 94, 0.35);
    }
    .dot {
      width: 9px;
      height: 9px;
      border-radius: 50%;
      background: var(--ok);
      box-shadow: 0 0 10px var(--ok);
    }
    .grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(190px, 1fr));
      gap: 12px;
      margin-bottom: 16px;
    }
    .card {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 16px 18px;
      margin-bottom: 16px;
    }
    .grid .card { margin-bottom: 0; }
    .label { color: var(--muted); font-size: 0.82rem; margin-bottom: 6px; }
    .value { font-size: 1rem; font-weight: 700; word-break: break-all; }
    .value.ok { color: #86efac; }
    h2 { margin: 0 0 12px; font-size: 1.05rem; }
    .row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
    .mono {
      direction: ltr;
      text-align: left;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 0.86rem;
      background: var(--code-bg);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 10px 12px;
      color: #dbeafe;
      overflow-x: auto;
      flex: 1;
      min-width: 220px;
    }
    button {
      background: var(--accent);
      color: #fff;
      border: none;
      border-radius: 10px;
      padding: 10px 14px;
      font-size: 0.88rem;
      font-weight: 600;
      cursor: pointer;
      transition: background 0.15s;
    }
    button:hover { background: var(--accent-hover); }
    button.secondary { background: #1f2b4d; border: 1px solid var(--border); }
    button.secondary:hover { background: #293864; }
    input[type="password"] {
      direction: ltr;
      text-align: left;
      flex: 1;
      min-width: 220px;
      background: var(--code-bg);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 10px 12px;
      color: var(--text);
      font-size: 0.9rem;
    }
    .badges { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 8px; }
    .badge {
      direction: ltr;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 0.82rem;
      padding: 5px 10px;
      border-radius: 8px;
      background: #192442;
      border: 1px solid var(--border);
      color: #bfdbfe;
    }
    .meta {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
      gap: 10px;
      margin-top: 12px;
      font-size: 0.85rem;
    }
    .result {
      margin-top: 12px;
      padding: 12px;
      border-radius: 10px;
      border: 1px solid var(--border);
      background: var(--code-bg);
      font-size: 0.86rem;
      white-space: pre-wrap;
      word-break: break-word;
      display: none;
    }
    .result.show { display: block; }
    .result.ok {
      border-color: rgba(34, 197, 94, 0.45);
      background: var(--ok-bg);
      color: #bbf7d0;
    }
    .result.err {
      border-color: rgba(239, 68, 68, 0.45);
      background: var(--err-bg);
      color: #fecaca;
    }
    .note { color: var(--muted); font-size: 0.85rem; margin: 10px 0 0; }
    .ltr { direction: ltr; unicode-bidi: embed; }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <div>
        <h1>سرور پروکسی <span class="ltr">opencode-free</span></h1>
        <p class="subtitle">پل سازگار با OpenAI برای اتصال مدل‌های رایگان OpenCode به 9router و Hermes</p>
      </div>
      <div class="status-pill" id="overallPill">
        <span class="dot"></span>
        <span id="overallText">سرور آنلاین است</span>
      </div>
    </header>

    <div class="grid">
      <div class="card">
        <div class="label">وضعیت ماژول</div>
        <div class="value ok">لود شده ✓</div>
      </div>
      <div class="card">
        <div class="label">کلید امنیتی (<span class="ltr">PROXY_API_KEY</span>)</div>
        <div class="value ok">تنظیم شده ✓</div>
      </div>
      <div class="card">
        <div class="label">نگاشت ابزار Hermes</div>
        <div class="value ok ltr">read_file ↔ read ✓</div>
      </div>
      <div class="card">
        <div class="label">آپتایم / پورت</div>
        <div class="value ltr" id="uptimeVal">${safeUptime}s · :${safePort}</div>
      </div>
    </div>

    <div class="card">
      <h2>اطلاعات اتصال برای <span class="ltr">9router</span></h2>
      <div class="label">Base URL (در بخش OpenAI Compatible وارد کن)</div>
      <div class="row">
        <div class="mono" id="baseUrlText">${safeBaseUrl}</div>
        <button type="button" id="copyBaseBtn">کپی Base URL</button>
      </div>
      <div class="meta">
        <div>
          <div class="label">نوع API</div>
          <div class="badge">OpenAI Compatible (chat)</div>
        </div>
        <div>
          <div class="label">API Key</div>
          <div class="note" style="margin:0;">همان مقدار <span class="ltr">PROXY_API_KEY</span> در تب Variables روی Railway</div>
        </div>
      </div>
      <div class="label" style="margin-top:14px;">مدل‌های فعال</div>
      <div class="badges">${modelsBadges}</div>
    </div>

    <div class="card">
      <h2>تست زنده سیستم</h2>
      <div class="row" style="margin-bottom:10px;">
        <button type="button" class="secondary" id="healthBtn">بررسی مجدد سلامت سرور (/health)</button>
      </div>
      <div class="result" id="healthResult"></div>

      <div class="label" style="margin-top:16px;">برای تست <span class="ltr">API Key</span> و اتصال شبکه به OpenCode، کلید خود را وارد کن (فقط در مرورگر تو می‌ماند):</div>
      <div class="row">
        <input type="password" id="apiKeyInput" placeholder="PROXY_API_KEY (e.g. sk-ocf-...)" autocomplete="off" />
        <button type="button" id="testModelsBtn">تست کلید و مدل‌ها</button>
        <button type="button" class="secondary" id="testGatewayBtn">تست شبکه به OpenCode</button>
      </div>
      <div class="result" id="authResult"></div>
      <div class="result" id="gatewayResult"></div>

      <p class="note">
        توجه: دکمه Test در 9router بدون ابزار ارسال می‌شود و همچنان 400 می‌گیرد. اما وقتی Hermes ابزار واقعی <span class="ltr">read_file</span> خودش را بفرستد، به‌طور خودکار با <span class="ltr">read</span> نگاشت دوطرفه می‌شود (بدون ساخت ابزار جعلی).
      </p>
    </div>

    <div class="card">
      <h2>جزئیات فنی و دستور تست ترمینال</h2>
      <div class="meta" style="margin-top:0; margin-bottom:12px;">
        <div>
          <div class="label">مقصد OpenCode</div>
          <div class="mono" style="font-size:0.78rem;">${safeEndpoint}</div>
        </div>
        <div>
          <div class="label">User-Agent / نسخه Node</div>
          <div class="mono" style="font-size:0.78rem;">${safeUa} (${safeNode})</div>
        </div>
      </div>
      <div class="row">
        <div class="mono" id="curlText">${sampleCurl}</div>
        <button type="button" class="secondary" id="copyCurlBtn">کپی دستور</button>
      </div>
    </div>
  </div>

  <script>
    function showBox(id, ok, text) {
      var el = document.getElementById(id);
      el.className = "result show " + (ok ? "ok" : "err");
      el.textContent = text;
    }

    function copyFrom(elId, btnId, origLabel) {
      var text = document.getElementById(elId).textContent;
      var btn = document.getElementById(btnId);
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(function () {
          btn.textContent = "کپی شد ✓";
          setTimeout(function () { btn.textContent = origLabel; }, 1500);
        }).catch(function () {
          btn.textContent = "کپی دستی انجام بده";
          setTimeout(function () { btn.textContent = origLabel; }, 2000);
        });
      }
    }

    document.getElementById("copyBaseBtn").addEventListener("click", function () {
      copyFrom("baseUrlText", "copyBaseBtn", "کپی Base URL");
    });
    document.getElementById("copyCurlBtn").addEventListener("click", function () {
      copyFrom("curlText", "copyCurlBtn", "کپی دستور");
    });

    async function runHealthCheck() {
      try {
        var res = await fetch("/health", { cache: "no-store" });
        var data = await res.json();
        if (res.ok && data.status === "ok") {
          document.getElementById("uptimeVal").textContent = data.uptimeSeconds + "s · :" + data.port;
          showBox("healthResult", true, "سالم است (HTTP " + res.status + ") — ماژول لود شده و آماده دریافت درخواست از 9router و Hermes است.");
        } else {
          showBox("healthResult", false, "پاسخ غیرمنتظره (HTTP " + res.status + "): " + JSON.stringify(data));
        }
      } catch (err) {
        document.getElementById("overallText").textContent = "خطا در ارتباط با سرور";
        showBox("healthResult", false, "خطا در بررسی سلامت سرور: " + err.message);
      }
    }

    document.getElementById("healthBtn").addEventListener("click", runHealthCheck);

    document.getElementById("testModelsBtn").addEventListener("click", async function () {
      var key = document.getElementById("apiKeyInput").value.trim();
      if (!key) {
        showBox("authResult", false, "اول مقدار PROXY_API_KEY را در کادر بالا وارد کن.");
        return;
      }
      showBox("authResult", true, "در حال بررسی کلید...");
      try {
        var res = await fetch("/v1/models", {
          headers: { Authorization: "Bearer " + key },
          cache: "no-store"
        });
        var data = await res.json();
        if (res.ok) {
          var names = (data.data || []).map(function (m) { return m.id; }).join(", ");
          showBox("authResult", true, "موفق! (HTTP 200) — کلید درست است. مدل‌های در دسترس برای 9router: " + names);
        } else {
          showBox("authResult", false, "ناموفق (HTTP " + res.status + "): " + ((data.error && data.error.message) || "کلید اشتباه است"));
        }
      } catch (err) {
        showBox("authResult", false, "خطا در درخواست: " + err.message);
      }
    });

    document.getElementById("testGatewayBtn").addEventListener("click", async function () {
      var key = document.getElementById("apiKeyInput").value.trim();
      if (!key) {
        showBox("gatewayResult", false, "اول مقدار PROXY_API_KEY را در کادر بالا وارد کن.");
        return;
      }
      showBox("gatewayResult", true, "در حال بررسی اتصال Railway به opencode.ai...");
      try {
        var res = await fetch("/api/check-gateway", {
          headers: { Authorization: "Bearer " + key },
          cache: "no-store"
        });
        var data = await res.json();
        if (res.ok && data.reachable) {
          showBox("gatewayResult", true, "اتصال شبکه برقرار است! سرور Railway به opencode.ai دسترسی دارد (HTTP " + data.status + " · زمان پاسخ: " + data.latencyMs + "ms).");
        } else if (res.status === 401) {
          showBox("gatewayResult", false, "کلید API اشتباه است (HTTP 401).");
        } else {
          showBox("gatewayResult", false, "عدم دسترسی به OpenCode: " + (data.error || ("HTTP " + res.status)));
        }
      } catch (err) {
        showBox("gatewayResult", false, "خطا در بررسی شبکه: " + err.message);
      }
    });

    runHealthCheck();
  </script>
</body>
</html>`;
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? JSON.parse(text) : {};
}

function extractSystemAndMessages(rawMessages = []) {
  const systemParts = [];
  const messages = [];
  for (const msg of rawMessages) {
    if (msg?.role === "system" || msg?.role === "developer") {
      if (typeof msg.content === "string") {
        systemParts.push(msg.content);
      } else if (Array.isArray(msg.content)) {
        for (const part of msg.content) {
          if (part?.type === "text" && typeof part.text === "string") {
            systemParts.push(part.text);
          }
        }
      }
    } else {
      messages.push(msg);
    }
  }
  return { system: systemParts.join("\n\n"), messages };
}

// Map a host agent's real file-reading tool (`read_file` in Hermes) to `read`
// ONLY when the client actually supplied `read_file` and no `read` tool.
// Never invents or injects a fake/placeholder tool.
function prepareAgentToolsAndMessages(rawMessages, rawTools) {
  const hasRead = rawTools.some(
    (t) => t?.type === "function" && t.function?.name === "read"
  );
  const hasReadFile = rawTools.some(
    (t) => t?.type === "function" && t.function?.name === "read_file"
  );
  const mappedFrom = !hasRead && hasReadFile ? "read_file" : null;

  if (!mappedFrom) {
    return { messages: rawMessages, tools: rawTools, mappedFrom: null };
  }

  const tools = rawTools.map((t) => {
    if (t?.type === "function" && t.function?.name === mappedFrom) {
      return {
        ...t,
        function: { ...t.function, name: "read" },
      };
    }
    return t;
  });

  const messages = rawMessages.map((msg) => {
    if (msg?.role === "assistant" && Array.isArray(msg.tool_calls)) {
      return {
        ...msg,
        tool_calls: msg.tool_calls.map((tc) => {
          if (tc?.function?.name === mappedFrom) {
            return {
              ...tc,
              function: { ...tc.function, name: "read" },
            };
          }
          return tc;
        }),
      };
    }
    if (msg?.role === "tool" && msg?.name === mappedFrom) {
      return { ...msg, name: "read" };
    }
    return msg;
  });

  return { messages, tools, mappedFrom };
}

function normalizeToolCall(call, index, mappedFrom = null) {
  let name = call?.name ?? call?.function?.name ?? "";
  if (mappedFrom && name === "read") {
    name = mappedFrom;
  }
  const rawArgs = call?.arguments ?? call?.function?.arguments ?? "{}";
  const args = typeof rawArgs === "string" ? rawArgs : JSON.stringify(rawArgs);
  return {
    index,
    id: call?.id ?? `call_${Date.now()}_${index}`,
    type: "function",
    function: { name, arguments: args },
  };
}

function mapErrorStatus(err) {
  if (typeof err?.status === "number" && err.status >= 400 && err.status <= 599) {
    return err.status;
  }
  switch (err?.code) {
    case "invalid_request":
      return 400;
    case "invalid_credential":
    case "expired_credential":
      return 401;
    case "free_tier_rejected":
      return 403;
    case "upgrade_required":
      return 426;
    case "rate_limited":
      return 429;
    default:
      return 502;
  }
}

function writeSse(res, payload) {
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  const pathname = url.pathname.replace(/\/+$/, "") || "/";

  if (req.method === "GET" && pathname === "/") {
    const html = renderDashboardHtml(getRequestBaseUrl(req));
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    });
    return res.end(html);
  }

  if (req.method === "GET" && pathname === "/health") {
    return sendJson(res, 200, getHealthPayload());
  }

  if (req.method === "GET" && pathname === "/api/check-gateway") {
    if (!isAuthorized(req)) {
      return sendJson(res, 401, {
        error: { message: "Invalid API key", type: "invalid_api_key" },
      });
    }
    const start = Date.now();
    try {
      const targetOrigin = new URL(opencode.endpoint).origin;
      const probe = await fetch(targetOrigin, {
        method: "HEAD",
        signal: AbortSignal.timeout(8000),
      });
      return sendJson(res, 200, {
        reachable: true,
        status: probe.status,
        latencyMs: Date.now() - start,
        endpoint: opencode.endpoint,
      });
    } catch (err) {
      return sendJson(res, 200, {
        reachable: false,
        latencyMs: Date.now() - start,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  if (!pathname.startsWith("/v1/")) {
    return sendJson(res, 404, { error: { message: "Not found", type: "not_found" } });
  }

  if (!isAuthorized(req)) {
    return sendJson(res, 401, {
      error: { message: "Invalid API key", type: "invalid_api_key" },
    });
  }

  if (req.method === "GET" && pathname === "/v1/models") {
    const now = Math.floor(Date.now() / 1000);
    return sendJson(res, 200, {
      object: "list",
      data: MODELS.map((id) => ({
        id,
        object: "model",
        created: now,
        owned_by: "opencode-free",
      })),
    });
  }

  if (req.method === "POST" && pathname === "/v1/chat/completions") {
    let body;
    try {
      body = await readJsonBody(req);
    } catch {
      return sendJson(res, 400, {
        error: { message: "Invalid JSON body", type: "invalid_request" },
      });
    }

    const model = body.model || MODELS[0];
    const stream = Boolean(body.stream);
    const { system, messages: baseMessages } = extractSystemAndMessages(body.messages);
    const rawTools = Array.isArray(body.tools) ? body.tools : [];
    const { messages, tools, mappedFrom } = prepareAgentToolsAndMessages(baseMessages, rawTools);

    const sessionHeader = req.headers["x-session-id"] || req.headers["x-opencode-session"];
    const sessionKey =
      (typeof sessionHeader === "string" ? sessionHeader : undefined) ||
      (typeof body.user === "string" ? body.user : undefined);

    const conversation = opencode.conversation(sessionKey);
    const completionId = `chatcmpl-${Date.now()}`;
    const created = Math.floor(Date.now() / 1000);

    const controller = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) controller.abort();
    });

    const requestPayload = {
      model,
      ...(system ? { system } : {}),
      messages,
      tools,
      signal: controller.signal,
    };

    try {
      if (!stream) {
        const result = await conversation.chat(requestPayload);

        const message = {
          role: "assistant",
          content: result.text ? result.text : result.toolCalls?.length ? null : "",
        };
        if (result.reasoning) message.reasoning_content = result.reasoning;
        if (result.toolCalls?.length) {
          message.tool_calls = result.toolCalls.map((call, i) => {
            const { index: _index, ...rest } = normalizeToolCall(call, i, mappedFrom);
            return rest;
          });
        }

        return sendJson(res, 200, {
          id: completionId,
          object: "chat.completion",
          created,
          model,
          choices: [
            {
              index: 0,
              message,
              finish_reason: result.finishReason || "stop",
            },
          ],
          ...(result.usage ? { usage: result.usage } : {}),
        });
      }

      let toolIndex = 0;
      let sentRole = false;
      let sentDone = false;

      const ensureSseHeaders = () => {
        if (!res.headersSent) {
          res.writeHead(200, {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache, no-transform",
            Connection: "keep-alive",
            "X-Accel-Buffering": "no",
          });
        }
      };

      for await (const event of conversation.stream(requestPayload)) {
        ensureSseHeaders();
        const rolePart = sentRole ? {} : ((sentRole = true), { role: "assistant" });

        if (event.type === "text") {
          writeSse(res, {
            id: completionId,
            object: "chat.completion.chunk",
            created,
            model,
            choices: [
              {
                index: 0,
                delta: { ...rolePart, content: event.delta },
                finish_reason: null,
              },
            ],
          });
        } else if (event.type === "reasoning") {
          writeSse(res, {
            id: completionId,
            object: "chat.completion.chunk",
            created,
            model,
            choices: [
              {
                index: 0,
                delta: { ...rolePart, reasoning_content: event.delta },
                finish_reason: null,
              },
            ],
          });
        } else if (event.type === "tool_call") {
          writeSse(res, {
            id: completionId,
            object: "chat.completion.chunk",
            created,
            model,
            choices: [
              {
                index: 0,
                delta: {
                  ...rolePart,
                  tool_calls: [normalizeToolCall(event.call, toolIndex++, mappedFrom)],
                },
                finish_reason: null,
              },
            ],
          });
        } else if (event.type === "done") {
          sentDone = true;
          writeSse(res, {
            id: completionId,
            object: "chat.completion.chunk",
            created,
            model,
            choices: [
              { index: 0, delta: {}, finish_reason: event.finishReason || "stop" },
            ],
            ...(event.usage ? { usage: event.usage } : {}),
          });
        }
      }

      ensureSseHeaders();
      if (!sentDone) {
        writeSse(res, {
          id: completionId,
          object: "chat.completion.chunk",
          created,
          model,
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        });
      }
      res.write("data: [DONE]\n\n");
      return res.end();
    } catch (err) {
      const status = mapErrorStatus(err);
      const code = err?.code || "gateway_error";
      const message = err?.message || "Upstream request failed";
      if (!res.headersSent) {
        return sendJson(res, status, { error: { message, type: code, code } });
      }
      if (!res.writableEnded) {
        writeSse(res, { error: { message, type: code, code } });
        res.end();
      }
      return;
    }
  }

  return sendJson(res, 404, { error: { message: "Not found", type: "not_found" } });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`opencode-free proxy listening on 0.0.0.0:${PORT}`);
});
