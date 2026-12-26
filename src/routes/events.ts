import type { FastifyInstance } from "fastify";
import { parseServer } from "../auth.js";
import { config } from "../config.js";
import { addClient, canAddClient, clientCount } from "../events.js";
import { eventStreamKey, noteTraffic } from "../traffic.js";

// Idle intermediaries drop a connection that sends nothing. A comment frame is ignored by every
// SSE client but keeps the socket alive.
const HEARTBEAT_MS = 20_000;

export async function eventRoutes(app: FastifyInstance): Promise<void> {
  app.get<{ Querystring: { server?: string; view?: string } }>("/events", (request, reply) => {
    const server = parseServer(request.query.server);
    const view = request.query.view === "map" || request.query.view === "plugin" ? request.query.view : null;
    if (!server) return reply.code(400).send({ message: "A valid ?server= query parameter is required." });

    // See canAddClient. A subscriber that is turned away keeps working off its fallback poll, so
    // refusing one costs latency only.
    if (!canAddClient(request.ip)) {
      return reply.code(503).header("Retry-After", "30").send({ message: "Too many event subscribers." });
    }

    // Fastify must be told to stop managing this response, or it will try to send its own on top
    // of the stream written by hand below.
    reply.hijack();

    reply.raw.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
      // Set by hand: reply.hijack() takes this response out of Fastify's pipeline, so
      // @fastify/cors never adds it, and without it a browser refuses the EventSource connection
      // (while curl sees a healthy stream).
      "Access-Control-Allow-Origin": config.WEBSITE_ORIGIN
    });
    // Counted as it is written: the stream stays open for hours, and has no length to read afterwards.
    const endpoint = eventStreamKey(request);
    noteTraffic(endpoint, { hits: 1 });
    const write = (chunk: string) => {
      reply.raw.write(chunk);
      noteTraffic(endpoint, { bytesOut: Buffer.byteLength(chunk) });
    };
    write(": connected\n\n");

    const remove = addClient({
      write,
      end: () => reply.raw.end(),
      server,
      ip: request.ip,
      view
    });
    const heartbeat = setInterval(() => {
      try {
        write(": ping\n\n");
      } catch {
        // Socket already gone; the close handler below does the cleanup.
      }
    }, HEARTBEAT_MS);

    const close = () => {
      clearInterval(heartbeat);
      remove();
    };
    request.raw.on("close", close);
    request.raw.on("error", close);
    reply.raw.on("close", close);
  });

  app.get("/events/status", async () => ({ subscribers: clientCount() }));
}
