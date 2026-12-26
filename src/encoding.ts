import type { FastifyReply, FastifyRequest, RequestPayload } from "fastify";
import { createGunzip } from "node:zlib";

// Whether an Accept-Encoding header takes gzip: named, and not refused with q=0.
export function acceptsGzip(header: string | string[] | undefined): boolean {
  return String(header ?? "").split(",").some(part => {
    const [name, ...parameters] = part.trim().toLowerCase().split(/\s*;\s*/);
    return name === "gzip" && !parameters.some(parameter => /^q=0(\.0*)?$/.test(parameter));
  });
}

// A preParsing hook: unpacks a request body sent with Content-Encoding: gzip.
//
// Fastify holds the unpacked bytes to the body limit as it reads them, so a small body cannot unpack
// into a huge one, and answers one that is not gzip with a 400. It checks Content-Length against
// receivedEncodedLength, which is the count of the bytes that arrived.
export async function gunzipBody(request: FastifyRequest, _reply: FastifyReply, payload: RequestPayload): Promise<RequestPayload> {
  const encoding = request.headers["content-encoding"]?.trim().toLowerCase();
  if (!encoding || encoding === "identity") return payload;
  if (encoding !== "gzip") throw Object.assign(new Error("Only gzip request bodies are supported."), { statusCode: 415 });

  const unpacked: RequestPayload = createGunzip();
  unpacked.receivedEncodedLength = 0;
  payload.on("data", (chunk: Buffer) => { unpacked.receivedEncodedLength! += chunk.length; });
  payload.on("error", error => (unpacked as ReturnType<typeof createGunzip>).destroy(error));
  payload.pipe(unpacked as ReturnType<typeof createGunzip>);
  return unpacked;
}
