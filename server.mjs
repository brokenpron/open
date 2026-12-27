import http from "node:http";
import crypto from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const PORT = Number(process.env.PORT || 3000);
const PROXY_API_KEY = (process.env.PROXY_API_KEY || "").trim();
const MODELS = (process.env.MODELS?.trim() || "glm-5.3-flash-free,deepseek-v4.1-flash-free")
  .split(",")
  .map((m) => m.trim())
  .filter(Boolean);

if (!PROXY_API_KEY) {
  console.error("ERROR: Set PROXY_API_KEY in Railway Variables before starting.");
  process.exit(1);
}

async function loadCreateOpenCodeFree() {
  const candidates = [];
  try {
    const pkg = JSON.parse(readFileSync("./package.json", "utf8"));
    if (typeof pkg.main === "string") candidates.push(pkg.main);
  } catch {
    // ignore missing/unreadable package.json
  }
  candidates.push("./dist/index.js", "./dist/src/index.js");

  for (const rel of candidates) {
    const full = path.resolve(rel);
    if (existsSync(full)) {
      const mod = await import(pathToFileURL(full).href);
      const fn = mod.createOpenCodeFree ?? mod.default?.createOpenCodeFree;
      if (typeof fn === "function") return fn;
    }
  }

  const distContents = existsSync("./dist")
    ? readdirSync("./dist").join(", ")
    : "(dist folder missing)";
  throw new Error(
    `Could not find createOpenCodeFree in build output. Run "npm run build" first. dist/: ${distContents}`
  );
}

const createOpenCodeFree = await loadCreateOpenCodeFree();

const opencode = createOpenCodeFree({
  client: process.env.OPENCODE_CLIENT || "opencode-free-proxy",
  clientVersion: process.env.OPENCODE_CLIENT_VERSION || "1.0.0",
});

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
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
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

function normalizeToolCall(call, index) {
  const name = call?.name ?? call?.function?.name ?? "";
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

  if (req.method === "GET" && (pathname === "/" || pathname === "/health")) {
    return sendJson(res, 200, { status: "ok", service: "opencode-free-proxy" });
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
    const { system, messages } = extractSystemAndMessages(body.messages);
    const tools = Array.isArray(body.tools) ? body.tools : [];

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

    try {
      if (!stream) {
        const result = await conversation.chat({
          model,
          system,
          messages,
          tools,
          signal: controller.signal,
        });

        const message = {
          role: "assistant",
          content: result.text ? result.text : result.toolCalls?.length ? null : "",
        };
        if (result.reasoning) message.reasoning_content = result.reasoning;
        if (result.toolCalls?.length) {
          message.tool_calls = result.toolCalls.map((call, i) => {
            const { index: _index, ...rest } = normalizeToolCall(call, i);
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

      for await (const event of conversation.stream({
        model,
        system,
        messages,
        tools,
        signal: controller.signal,
      })) {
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
                  tool_calls: [normalizeToolCall(event.call, toolIndex++)],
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
