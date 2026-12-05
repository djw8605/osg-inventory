import crypto from "node:crypto";

/** An S3-compatible bucket addressed path-style: https://host/bucket[/prefix]. */
export interface S3Target {
  endpoint: string;
  bucket: string;
  prefix: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
}

/** Where a target writes, for logs and /status: never includes credentials. */
export function describeTarget(t: S3Target): string {
  return `${t.endpoint}/${t.bucket}${t.prefix ? `/${t.prefix}` : ""}`;
}

// RFC 3986 unreserved characters stay as they are; everything else is percent-encoded.
function uriEncode(s: string): string {
  return encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function sha256Hex(data: string | Buffer): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function hmac(key: string | Buffer, data: string): Buffer {
  return crypto.createHmac("sha256", key).update(data).digest();
}

export interface SignInput {
  method: string;
  url: URL;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** Hex SHA-256 of the body. */
  payloadHash: string;
  /** Extra headers to sign (host, x-amz-date and x-amz-content-sha256 are added). */
  headers?: Record<string, string>;
  now: Date;
}

/** AWS Signature Version 4 for S3: returns every header to send, Authorization included. */
export function signS3(a: SignInput): Record<string, string> {
  const amzDate = a.now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const date = amzDate.slice(0, 8);
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(a.headers ?? {})) headers[k.toLowerCase()] = v.trim().replace(/\s+/g, " ");
  headers.host = a.url.host;
  headers["x-amz-date"] = amzDate;
  headers["x-amz-content-sha256"] = a.payloadHash;
  const names = Object.keys(headers).sort();
  const canonicalUri = a.url.pathname.split("/").map((seg) => uriEncode(decodeURIComponent(seg))).join("/");
  const canonicalQuery = [...a.url.searchParams.entries()]
    .map(([k, v]) => [uriEncode(k), uriEncode(v)])
    .sort(([k1, v1], [k2, v2]) => (k1 < k2 ? -1 : k1 > k2 ? 1 : v1 < v2 ? -1 : v1 > v2 ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");
  const canonicalRequest = [
    a.method,
    canonicalUri,
    canonicalQuery,
    names.map((n) => `${n}:${headers[n]}\n`).join(""),
    names.join(";"),
    a.payloadHash,
  ].join("\n");
  const scope = `${date}/${a.region}/s3/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256Hex(canonicalRequest)].join("\n");
  const key = hmac(hmac(hmac(hmac(`AWS4${a.secretAccessKey}`, date), a.region), "s3"), "aws4_request");
  const signature = crypto.createHmac("sha256", key).update(stringToSign).digest("hex");
  const out: Record<string, string> = { ...headers };
  delete out.host; // fetch sets Host from the URL; it is signed above with the same value.
  out.authorization = `AWS4-HMAC-SHA256 Credential=${a.accessKeyId}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}`;
  return out;
}

export function objectUrl(t: S3Target, key: string): URL {
  const full = [t.bucket, ...(t.prefix ? t.prefix.split("/") : []), ...key.split("/")].map(uriEncode).join("/");
  return new URL(`${t.endpoint}/${full}`);
}

export type FetchLike = (url: URL, init: { method: string; headers: Record<string, string>; body: Uint8Array; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

/** PUT one object. Throws with the status and S3's error code on failure. */
export async function putObject(
  t: S3Target,
  key: string,
  body: Buffer,
  contentType: string,
  opts: { fetch?: FetchLike; now?: Date; signal?: AbortSignal } = {},
): Promise<void> {
  const url = objectUrl(t, key);
  const headers = signS3({
    method: "PUT",
    url,
    region: t.region,
    accessKeyId: t.accessKeyId,
    secretAccessKey: t.secretAccessKey,
    payloadHash: sha256Hex(body),
    headers: { "content-type": contentType },
    now: opts.now ?? new Date(),
  });
  const doFetch = opts.fetch ?? (fetch as unknown as FetchLike);
  const resp = await doFetch(url, { method: "PUT", headers, body: new Uint8Array(body.buffer, body.byteOffset, body.byteLength), signal: opts.signal });
  if (!resp.ok) {
    const text = await resp.text().catch(() => "");
    const code = /<Code>([^<]*)<\/Code>/.exec(text)?.[1];
    throw new Error(`PUT ${describeTarget(t)}/${key}: HTTP ${resp.status}${code ? ` ${code}` : ""}`);
  }
}
