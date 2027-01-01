/*
 * Cloudflare Pages Function: Anonymous "Contact Developers" endpoint (`POST /api/report`).
 *
 * Users do NOT need a GitHub account. CORS is enabled so standalone `file://`
 * copies of INASearch.html can also submit reports when online.
 *
 * Supported Cloudflare Pages bindings / secrets:
 * - `REPORTS_BUCKET` (R2 bucket binding for durable raw JSON archive)
 * - `GITHUB_REPORT_TOKEN` (fine-grained PAT with Issues: Write on private repo)
 * - `GITHUB_REPORT_REPO` ("owner/private-repo-name")
 */

const MAX_BODY_BYTES = 16 * 1024;
const RATE_WINDOW_MS = 10 * 60 * 1000;
const RATE_MAX_REQUESTS = 8;
const ipBuckets = new Map();

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type"
};

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...CORS_HEADERS
    }
  });
}

function checkRateLimit(ip) {
  const now = Date.now();
  if (ipBuckets.size > 2000) {
    for (const [k, tsList] of ipBuckets.entries()) {
      if (!tsList.length || now - tsList[tsList.length - 1] > RATE_WINDOW_MS) ipBuckets.delete(k);
    }
  }
  const recent = (ipBuckets.get(ip) || []).filter(ts => now - ts < RATE_WINDOW_MS);
  if (recent.length >= RATE_MAX_REQUESTS) return false;
  recent.push(now);
  ipBuckets.set(ip, recent);
  return true;
}

function cleanStr(value, maxLen) {
  return typeof value === "string" ? value.replace(/\u0000/g, "").trim().slice(0, maxLen) : "";
}

function safeInlineCode(value) {
  const singleLine = String(value ?? "").replace(/[\r\n\u0000]+/g, " ").trim();
  if (!singleLine) return '""';
  let maxRun = 0;
  for (const match of singleLine.matchAll(/`+/g)) {
    if (match[0].length > maxRun) maxRun = match[0].length;
  }
  const fence = "`".repeat(maxRun + 1);
  const needsPad = singleLine.startsWith("`") || singleLine.endsWith("`") || singleLine.startsWith(" ") || singleLine.endsWith(" ");
  return needsPad ? `${fence} ${singleLine} ${fence}` : `${fence}${singleLine}${fence}`;
}

function safeFencedTextBlock(value) {
  const clean = String(value ?? "").replace(/\r\n?/g, "\n").replace(/\u0000/g, "");
  let maxRun = 2;
  for (const match of clean.matchAll(/`+/g)) {
    if (match[0].length > maxRun) maxRun = match[0].length;
  }
  const fence = "`".repeat(maxRun + 1);
  return `${fence}text\n${clean}\n${fence}`;
}

function extractRequestMeta(request) {
  const xff = cleanStr(request.headers.get("X-Forwarded-For"), 200);
  const firstForwarded = xff ? xff.split(",")[0].trim() : "";
  const ip = cleanStr(request.headers.get("CF-Connecting-IP") || firstForwarded, 100) || "unknown";
  const cfRay = cleanStr(request.headers.get("CF-RAY"), 80);
  const userAgent = cleanStr(request.headers.get("User-Agent"), 400);
  const origin = cleanStr(request.headers.get("Origin") || request.headers.get("Referer"), 300);
  const acceptLanguage = cleanStr(request.headers.get("Accept-Language"), 160);

  const rawCf = request.cf && typeof request.cf === "object" ? request.cf : null;
  const cf = {};
  if (rawCf) {
    for (const key of ["country", "region", "regionCode", "city", "postalCode", "timezone", "colo", "asOrganization", "httpProtocol", "tlsVersion"]) {
      const val = cleanStr(typeof rawCf[key] === "string" ? rawCf[key] : "", 120);
      if (val) cf[key] = val;
    }
    if (Number.isInteger(rawCf.asn) && rawCf.asn > 0) cf.asn = rawCf.asn;
  }

  return {
    ip,
    ...(cfRay ? { cfRay } : {}),
    ...(userAgent ? { userAgent } : {}),
    ...(origin ? { origin } : {}),
    ...(acceptLanguage ? { acceptLanguage } : {}),
    ...(Object.keys(cf).length ? { cf } : {})
  };
}

function formatIssueMarkdown(report) {
  const kinds = [];
  if (report.bugReport) kinds.push("Bug Report");
  if (report.featureRequest) kinds.push("Feature Request");
  const typeLine = kinds.length ? kinds.join(", ") : "General Feedback";

  const lines = [
    `### Message (plain text)`,
    safeFencedTextBlock(report.message),
    "",
    `### Submission Metadata`,
    `- **Type:** ${typeLine}`,
    `- **Contact:** ${report.contact ? safeInlineCode(report.contact) : "_(not provided)_"}`,
    `- **Submitted At:** ${safeInlineCode(report.submittedAt)}`,
    `- **Build Variant:** ${safeInlineCode(report.context?.variant || "unknown")} (${safeInlineCode(report.context?.corpusVersion || "unknown")})`,
    `- **Search / Hash:** ${safeInlineCode(report.context?.query || "")} / ${safeInlineCode(report.context?.hash || "")}`
  ];

  const viewed = Array.isArray(report.context?.viewedSections) ? report.context.viewedSections : [];
  if (viewed.length) {
    lines.push(
      `- **Viewed Section(s):** ${viewed.map(v => `${safeInlineCode(v.citation)} (${v.tier === "extended" ? "extended" : "core"}${v.shardId ? `, shard ${safeInlineCode(v.shardId)}` : ""})`).join(", ")}`
    );
  }
  if (report.context?.highlightedCitation) {
    lines.push(`- **Highlighted Citation:** ${safeInlineCode(report.context.highlightedCitation)}`);
  }
  if (Array.isArray(report.context?.selectedCitations) && report.context.selectedCitations.length) {
    lines.push(`- **Selected Units:** ${report.context.selectedCitations.map(c => safeInlineCode(c)).join(", ")}`);
  }

  const reqMeta = report.requestMeta || {};
  lines.push(
    "",
    "### Sender / Request Metadata",
    `- **IP:** ${safeInlineCode(reqMeta.ip || "unknown")}`
  );
  if (reqMeta.cf) {
    const geoParts = [reqMeta.cf.city, reqMeta.cf.region, reqMeta.cf.country].filter(Boolean).join(", ");
    if (geoParts) lines.push(`- **Geo:** ${safeInlineCode(geoParts)}${reqMeta.cf.colo ? ` (colo ${safeInlineCode(reqMeta.cf.colo)})` : ""}`);
    else if (reqMeta.cf.colo) lines.push(`- **Colo:** ${safeInlineCode(reqMeta.cf.colo)}`);
    if (reqMeta.cf.asn || reqMeta.cf.asOrganization) {
      const asnStr = [reqMeta.cf.asn ? `AS${reqMeta.cf.asn}` : "", reqMeta.cf.asOrganization || ""].filter(Boolean).join(" ");
      lines.push(`- **Network / ASN:** ${safeInlineCode(asnStr)}`);
    }
  }
  if (reqMeta.cfRay) lines.push(`- **CF-RAY:** ${safeInlineCode(reqMeta.cfRay)}`);
  if (reqMeta.origin) lines.push(`- **Origin:** ${safeInlineCode(reqMeta.origin)}`);
  if (reqMeta.acceptLanguage) lines.push(`- **Accept-Language:** ${safeInlineCode(reqMeta.acceptLanguage)}`);
  if (reqMeta.userAgent) lines.push(`- **User-Agent:** ${safeInlineCode(reqMeta.userAgent)}`);

  if (report.context?.selectedExcerpt) {
    lines.push("", "### Selected Legal Text Excerpt", safeFencedTextBlock(report.context.selectedExcerpt));
  }
  if (report.r2Key) {
    lines.push("", `_Archived in R2: ${safeInlineCode(report.r2Key)}_`);
  }
  return lines.join("\n");
}

export async function onRequestOptions() {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}

export async function onRequestPost(context) {
  const { request, env } = context;
  const contentLength = Number(request.headers.get("content-length") || 0);
  if (contentLength > MAX_BODY_BYTES) {
    return jsonResponse({ ok: false, error: "Report payload exceeds 16 KB limit." }, 413);
  }

  const requestMeta = extractRequestMeta(request);
  if (!checkRateLimit(requestMeta.ip)) {
    return jsonResponse({ ok: false, error: "Too many submissions. Please wait a few minutes and try again." }, 429);
  }

  let rawBytes;
  try {
    rawBytes = new Uint8Array(await request.arrayBuffer());
  } catch {
    return jsonResponse({ ok: false, error: "Could not read request body." }, 400);
  }
  if (!rawBytes.byteLength || rawBytes.byteLength > MAX_BODY_BYTES) {
    return jsonResponse({ ok: false, error: "Invalid report payload size." }, 400);
  }

  let body;
  try {
    body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(rawBytes));
  } catch {
    return jsonResponse({ ok: false, error: "Malformed JSON payload." }, 400);
  }

  // Honeypot field check: silently succeed for bots without storing or creating issues.
  if (body?.website) {
    return jsonResponse({ ok: true, id: "accepted" }, 200);
  }

  const message = cleanStr(body?.message, 4000);
  if (!message) {
    return jsonResponse({ ok: false, error: "Please enter a message before sending." }, 400);
  }

  const bugReport = body?.bugReport === true;
  const featureRequest = body?.featureRequest === true;
  const contact = cleanStr(body?.contact, 200);
  const ctx = body?.context && typeof body.context === "object" ? body.context : {};

  const viewedSections = Array.isArray(ctx.viewedSections)
    ? ctx.viewedSections.slice(0, 8).map(item => ({
        citation: cleanStr(item?.citation, 140),
        sectionId: cleanStr(item?.sectionId, 80),
        tier: item?.tier === "extended" ? "extended" : "core",
        shardId: cleanStr(item?.shardId, 48)
      })).filter(item => item.citation)
    : [];

  const selectedCitations = Array.isArray(ctx.selectedCitations)
    ? ctx.selectedCitations.slice(0, 12).map(c => cleanStr(c, 140)).filter(Boolean)
    : [];

  const now = new Date();
  const reportId = crypto.randomUUID();
  const dateFolder = now.toISOString().slice(0, 10);
  const r2Key = `reports/${dateFolder}/${now.toISOString().replace(/[:.]/g, "-")}-${reportId}.json`;

  const normalizedReport = {
    schemaVersion: 1,
    id: reportId,
    submittedAt: now.toISOString(),
    bugReport,
    featureRequest,
    contact,
    message,
    requestMeta,
    context: {
      variant: cleanStr(ctx.variant, 40),
      corpusVersion: cleanStr(ctx.corpusVersion, 100),
      view: cleanStr(ctx.view, 40),
      query: cleanStr(ctx.query, 300),
      hash: cleanStr(ctx.hash, 300),
      highlightedCitation: cleanStr(ctx.highlightedCitation, 160),
      viewedSections,
      selectedCitations,
      selectedExcerpt: cleanStr(ctx.selectedExcerpt, 1500)
    },
    r2Key: env?.REPORTS_BUCKET ? r2Key : ""
  };

  let storedDurably = false;
  const deliveryWarnings = [];

  if (env?.REPORTS_BUCKET) {
    try {
      await env.REPORTS_BUCKET.put(r2Key, JSON.stringify(normalizedReport, null, 2), {
        httpMetadata: { contentType: "application/json; charset=utf-8" }
      });
      storedDurably = true;
    } catch (err) {
      deliveryWarnings.push(`R2 write failed: ${err?.message || String(err)}`);
    }
  }

  if (env?.GITHUB_REPORT_TOKEN && env?.GITHUB_REPORT_REPO) {
    try {
      const primaryCite = (normalizedReport.context.highlightedCitation || viewedSections[0]?.citation || normalizedReport.context.query || "General").replace(/[\r\n\t]+/g, " ").slice(0, 80);
      const prefix = bugReport && featureRequest ? "[Bug / Feature]" : bugReport ? "[Bug]" : featureRequest ? "[Feature]" : "[Feedback]";
      const titleSummary = message.split(/\r?\n/)[0].replace(/[\r\n\t]+/g, " ").slice(0, 72);
      const labels = [];
      if (bugReport) labels.push("bug");
      if (featureRequest) labels.push("enhancement");

      const ghResp = await fetch(`https://api.github.com/repos/${env.GITHUB_REPORT_REPO}/issues`, {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${env.GITHUB_REPORT_TOKEN}`,
          "Accept": "application/vnd.github+json",
          "Content-Type": "application/json",
          "User-Agent": "INASearch-Report-Worker/1.0",
          "X-GitHub-Api-Version": "2022-11-28"
        },
        body: JSON.stringify({
          title: `${prefix} ${primaryCite}: ${titleSummary}`,
          body: formatIssueMarkdown(normalizedReport),
          ...(labels.length ? { labels } : {})
        })
      });
      if (ghResp.ok) {
        storedDurably = true;
      } else {
        deliveryWarnings.push(`GitHub issue creation returned HTTP ${ghResp.status}`);
      }
    } catch (err) {
      deliveryWarnings.push(`GitHub issue request failed: ${err?.message || String(err)}`);
    }
  }

  if (!storedDurably) {
    return jsonResponse({
      ok: false,
      error: "Report delivery service is temporarily unavailable.",
      details: deliveryWarnings
    }, 503);
  }

  return jsonResponse({ ok: true, id: reportId }, 200);
}
