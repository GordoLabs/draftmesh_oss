import { request } from "node:https";
import type { LookupFunction } from "node:net";

/** A GET that goes to `address` whatever this computer believes the name's address is. The certificate must still fit the name. */
export function requestAt(url: string, address: string, signal: AbortSignal): Promise<Response> {
  const lookup: LookupFunction = (_host, options, callback) => {
    if (options.all) callback(null, [{ address, family: 4 }]);
    else callback(null, address, 4);
  };
  return new Promise((resolve, reject) => {
    request(url, { lookup, signal, agent: false }, (reply) => {
      const chunks: Buffer[] = [];
      reply.on("data", (chunk: Buffer) => chunks.push(chunk));
      reply.on("error", reject);
      reply.on("end", () => {
        try {
          const { location } = reply.headers;
          const status = reply.statusCode ?? 0;
          resolve(new Response([204, 205, 304].includes(status) ? null : Buffer.concat(chunks), { status, headers: location ? { location } : {} }));
        } catch (error) {
          reject(error as Error);
        }
      });
    }).on("error", reject).on("close", () => reject(new Error("The connection closed without an answer."))).end();
  });
}
