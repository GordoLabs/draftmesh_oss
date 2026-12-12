/** Leave headroom under the browser's shared 64 KiB in-flight keepalive cap. */
export const KEEPALIVE_MAX_BODY_BYTES = 48 * 1024;

export function fitsKeepalive(body: string | Uint8Array): boolean {
  const bytes = typeof body === "string" ? new TextEncoder().encode(body).byteLength : body.byteLength;
  return bytes <= KEEPALIVE_MAX_BODY_BYTES;
}
