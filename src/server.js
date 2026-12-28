// SPDX-License-Identifier: MIT
// OpenAI-compatible and Anthropic-compatible HTTP/SSE surface.

import http from "node:http";

const MAX_BODY_BYTES = 1024 * 1024;

// A request the client got wrong. Its message is safe to send back; any other error is a 500.
class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      total += chunk.length;
      // Keep reading but stop storing, so the client gets the 413 instead of a reset connection.
      if (total > MAX_BODY_BYTES) { chunks.length = 0; reject(new RequestError(413, "request body too large (limit 1 MiB)")); return; }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", () => reject(new RequestError(400, "request aborted")));
  });
}

function json(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(payload) });
  res.end(payload);
}

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

// A missing content-type is accepted; a declared one has to be JSON.
function checkContentType(req) {
  const type = req.headers["content-type"]?.split(";")[0].trim().toLowerCase();
  if (type && !/^application\/([\w.-]+\+)?json$/.test(type)) {
    throw new RequestError(415, "content-type must be application/json");
  }
}

function checkRequest(body) {
  if (!isObject(body)) throw new RequestError(400, "request body must be a JSON object");
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    throw new RequestError(400, "messages must be a non-empty array");
  }
  body.messages.forEach((message, i) => {
    if (!isObject(message)) throw new RequestError(400, `messages[${i}] must be an object`);
    const { content, role } = message;
    // An assistant message that only carries tool calls has no content.
    if (content == null && role === "assistant") return;
    if (typeof content !== "string" && !(Array.isArray(content) && content.every(isObject))) {
      throw new RequestError(400, `messages[${i}].content must be a string or an array of content parts`);
    }
  });
  if (body.id != null && typeof body.id !== "string" && typeof body.id !== "number") {
    throw new RequestError(400, "id must be a string");
  }
  if (body.response_format != null && !isObject(body.response_format)) {
    throw new RequestError(400, "response_format must be an object");
  }
}

export function startGateway({ gateway, host = "127.0.0.1", port = 8788 }) {
  async function route(req, res) {
    if (req.method === "GET" && req.url === "/health") {
      return json(res, 200, { ok: true, name: "route-gateway", version: "0.1.0" });
    }
    if (req.method === "GET" && req.url === "/metrics") {
      return json(res, 200, { cache: gateway.cache?.stats ?? null });
    }
    if (req.method !== "POST" || !["/v1/chat/completions", "/v1/messages"].includes(req.url)) {
      return json(res, 404, { error: "not found" });
    }

    checkContentType(req);
    const raw = await readBody(req);
    let body;
    try { body = JSON.parse(raw); } catch { throw new RequestError(400, "invalid JSON"); }
    checkRequest(body);

    if (req.url === "/v1/chat/completions") {
      if (body.stream) {
        for await (const chunk of gateway.stream(body)) {
          // Headers wait for the first chunk, so a failure before it still gets an error status.
          if (!res.headersSent) res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
          if (chunk.type === "delta") {
            res.write(`data: ${JSON.stringify({ id: body.id ?? "chatcmpl", object: "chat.completion.chunk", choices: [{ delta: { content: chunk.content } }] })}\n\n`);
          } else {
            res.write(`data: ${JSON.stringify({ id: body.id ?? "chatcmpl", object: "chat.completion.chunk", choices: [{ delta: {}, finish_reason: "stop" }], usage: chunk.response.usage, routing: chunk.response.routing })}\n\n`);
            res.write("data: [DONE]\n\n");
          }
        }
        res.end();
        return;
      }
      return json(res, 200, await gateway.handle(body));
    }

    if (req.url === "/v1/messages") {
      const request = {
        id: body.id,
        messages: [{ role: "user", content: body.messages.map((m) => m.content).join("\n") }],
        response_format: body.response_format,
      };
      const result = await gateway.handle(request);
      return json(res, 200, {
        id: body.id ?? "msg",
        type: "message",
        role: "assistant",
        content: [{ type: "text", text: result.choices[0].message.content }],
        model: result.model,
        usage: result.usage,
        routing: result.routing,
        cached: result.cached,
      });
    }
  }

  // Whatever goes wrong while answering one request ends that request, not the process.
  const server = http.createServer((req, res) => {
    route(req, res).catch((error) => {
      const known = error instanceof RequestError;
      if (!known) console.error(`route-gateway: ${req.method} ${req.url} failed:`, error);
      if (res.headersSent) return res.destroy();
      return json(res, known ? error.status : 500, { error: known ? error.message : "internal server error" });
    });
  });

  return new Promise((resolve) => {
    server.listen(port, host, () => {
      const address = server.address();
      resolve({ server, url: `http://${address.address}:${address.port}`, close: () => new Promise((done) => server.close(done)) });
    });
  });
}
