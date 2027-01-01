/*
 * Cloudflare Pages Function serving pre-compressed Brotli corpus shards from R2.
 *
 * Binding required in Cloudflare Pages dashboard:
 * - R2 bucket binding: `CORPUS_BUCKET`
 */
const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, If-None-Match"
};

export async function onRequestOptions() {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}

export async function onRequestGet(context) {
  const { request, env, params } = context;
  const bucket = env?.CORPUS_BUCKET;
  if (!bucket) {
    return new Response(JSON.stringify({ error: "CORPUS_BUCKET R2 binding is not configured." }), {
      status: 503,
      headers: { "Content-Type": "application/json; charset=utf-8", ...CORS_HEADERS }
    });
  }

  const parts = Array.isArray(params?.path) ? params.path : [params?.path].filter(Boolean);
  const key = parts.join("/").replace(/^\/+/, "");
  if (!key || key.includes("..") || !/^[A-Za-z0-9._/-]+\.br$/.test(key)) {
    return new Response(JSON.stringify({ error: "Invalid corpus bundle path." }), {
      status: 400,
      headers: { "Content-Type": "application/json; charset=utf-8", ...CORS_HEADERS }
    });
  }

  const object = await bucket.get(key);
  if (!object) {
    return new Response(JSON.stringify({ error: "Corpus bundle not found." }), {
      status: 404,
      headers: { "Content-Type": "application/json; charset=utf-8", ...CORS_HEADERS }
    });
  }

  const ifNoneMatch = request.headers.get("If-None-Match");
  if (ifNoneMatch && object.httpEtag && ifNoneMatch === object.httpEtag) {
    return new Response(null, {
      status: 304,
      headers: { ETag: object.httpEtag, ...CORS_HEADERS }
    });
  }

  const immutableShard = key.startsWith("shards/");
  const headers = new Headers({
    "Content-Type": "application/json; charset=utf-8",
    "Content-Encoding": "br",
    "Cache-Control": immutableShard
      ? "public, max-age=31536000, immutable, no-transform"
      : "public, max-age=60, must-revalidate, no-transform",
    ...CORS_HEADERS
  });
  if (object.httpEtag) headers.set("ETag", object.httpEtag);

  return new Response(request.method === "HEAD" ? null : object.body, {
    status: 200,
    headers,
    encodeBody: "manual"
  });
}
