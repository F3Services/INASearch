#!/usr/bin/env node
"use strict";
require("./check-node");

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const { pathToFileURL } = require("url");

const root = path.resolve(__dirname, "..");

async function testPagesReportFunction() {
  const modUrl = pathToFileURL(path.join(root, "functions", "api", "report.js")).href;
  const reportFn = await import(modUrl);

  // 1. CORS Preflight
  const optRes = await reportFn.onRequestOptions();
  assert.strictEqual(optRes.status, 204);
  assert.strictEqual(optRes.headers.get("Access-Control-Allow-Origin"), "*");

  // 2. Reject empty message
  const badReq = new Request("https://inasearch.pages.dev/api/report", {
    method: "POST",
    headers: { "Content-Type": "application/json", "CF-Connecting-IP": "10.0.0.1" },
    body: JSON.stringify({ bugReport: true, message: "   " })
  });
  const badRes = await reportFn.onRequestPost({ request: badReq, env: { REPORTS_BUCKET: { async put() {} } } });
  assert.strictEqual(badRes.status, 400);

  // 3. Durable R2 archive + GitHub private issue creation + IP/request metadata + anti-phishing Markdown neutralization
  const r2Writes = [];
  const ghCalls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    ghCalls.push({ url: String(url), init });
    return new Response(JSON.stringify({ number: 42 }), { status: 201 });
  };

  try {
    const goodPayload = {
      bugReport: true,
      featureRequest: false,
      contact: "@john` [spoof](https://evil.example)",
      message: "Broken cross-reference in 22 CFR 51.2(a)\nFake link: [uscis.gov](https://phish.evil.example/login)\n![tracker](https://tracker.evil.example/p.png)\n```js\nalert(1)\n```",
      website: "",
      context: {
        variant: "hosted",
        corpusVersion: "test-v1",
        view: "search",
        query: "22 CFR `51.2(a)` [click](https://evil.example)",
        hash: "#22cfr51.2(a)",
        highlightedCitation: "22 CFR 51.2(a)",
        viewedSections: [{ citation: "22 CFR 51.2", sectionId: "22:51.2", tier: "extended", shardId: "c22-p51" }],
        selectedCitations: ["22 CFR 51.2(a)"],
        selectedExcerpt: "(a) A passport may be issued only to a U.S. national."
      }
    };
    const req = new Request("https://inasearch.pages.dev/api/report", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "CF-Connecting-IP": "198.51.100.42",
        "CF-RAY": "8f1234567890abcd-IAD",
        "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/134.0.0.0",
        "Origin": "https://inasearch.pages.dev",
        "Accept-Language": "en-US,en;q=0.9"
      },
      body: JSON.stringify(goodPayload)
    });
    Object.defineProperty(req, "cf", {
      value: {
        country: "US",
        region: "Virginia",
        city: "Reston",
        asn: 13335,
        asOrganization: "CloudflareNet",
        colo: "IAD"
      }
    });
    const res = await reportFn.onRequestPost({
      request: req,
      env: {
        REPORTS_BUCKET: {
          async put(key, value) { r2Writes.push({ key, value: JSON.parse(value) }); }
        },
        GITHUB_REPORT_TOKEN: "ghp_test_token",
        GITHUB_REPORT_REPO: "example-org/inasearch-reports"
      }
    });
    assert.strictEqual(res.status, 200);
    const body = await res.json();
    assert.strictEqual(body.ok, true);
    assert.strictEqual(r2Writes.length, 1, "Report must be archived in R2 REPORTS_BUCKET.");
    assert.strictEqual(r2Writes[0].value.contact, "@john` [spoof](https://evil.example)");
    assert.strictEqual(r2Writes[0].value.context.viewedSections[0].tier, "extended");

    // Verify sender IP and Cloudflare/request metadata in R2 record
    const savedMeta = r2Writes[0].value.requestMeta;
    assert(savedMeta, "R2 report archive must include requestMeta.");
    assert.strictEqual(savedMeta.ip, "198.51.100.42");
    assert.strictEqual(savedMeta.cfRay, "8f1234567890abcd-IAD");
    assert.strictEqual(savedMeta.origin, "https://inasearch.pages.dev");
    assert.strictEqual(savedMeta.acceptLanguage, "en-US,en;q=0.9");
    assert(savedMeta.userAgent.includes("Chrome/134.0.0.0"));
    assert.strictEqual(savedMeta.cf.country, "US");
    assert.strictEqual(savedMeta.cf.city, "Reston");
    assert.strictEqual(savedMeta.cf.asn, 13335);
    assert.strictEqual(savedMeta.cf.asOrganization, "CloudflareNet");
    assert.strictEqual(savedMeta.cf.colo, "IAD");

    assert.strictEqual(ghCalls.length, 1, "Report must create an issue in private GitHub repo.");
    assert.strictEqual(ghCalls[0].url, "https://api.github.com/repos/example-org/inasearch-reports/issues");
    const ghBody = JSON.parse(ghCalls[0].init.body);
    assert(ghBody.title.includes("[Bug] 22 CFR 51.2(a)"));
    assert.deepStrictEqual(ghBody.labels, ["bug"]);
    assert(ghBody.body.includes("`22 CFR 51.2` (extended, shard `c22-p51`)"));

    // Verify sender IP & network metadata in GitHub Issue markdown
    assert(ghBody.body.includes("### Sender / Request Metadata"));
    assert(ghBody.body.includes("`198.51.100.42`"));
    assert(ghBody.body.includes("`Reston, Virginia, US` (colo `IAD`)"));
    assert(ghBody.body.includes("`AS13335 CloudflareNet`"));
    assert(ghBody.body.includes("`8f1234567890abcd-IAD`"));

    // Verify anti-phishing Markdown neutralization:
    // - message containing ```js must be enclosed in a 4-backtick ````text fence so Markdown links/images stay literal text
    assert(ghBody.body.includes("````text\nBroken cross-reference in 22 CFR 51.2(a)"), "Message with triple backticks must use a wider ````text code fence.");
    // - contact and query containing single backticks must be enclosed in ``...`` code spans so [spoof](...) cannot break out
    assert(ghBody.body.includes("- **Contact:** ``@john` [spoof](https://evil.example)``"), "Contact with embedded backtick must use multi-backtick code span.");
    assert(ghBody.body.includes("``22 CFR `51.2(a)` [click](https://evil.example)``"), "Query with embedded backtick must use multi-backtick code span.");
  } finally {
    globalThis.fetch = originalFetch;
  }

  // 4. Honeypot silently succeeds without writing to R2
  const hpWrites = [];
  const hpReq = new Request("https://inasearch.pages.dev/api/report", {
    method: "POST",
    headers: { "Content-Type": "application/json", "CF-Connecting-IP": "10.0.0.3" },
    body: JSON.stringify({ message: "Spam link", website: "https://spam.example" })
  });
  const hpRes = await reportFn.onRequestPost({
    request: hpReq,
    env: { REPORTS_BUCKET: { async put(k, v) { hpWrites.push(k); } } }
  });
  assert.strictEqual(hpRes.status, 200);
  assert.strictEqual(hpWrites.length, 0, "Honeypot submission must not pollute R2.");
}

async function testPagesCorpusFunction() {
  const modUrl = pathToFileURL(path.join(root, "functions", "corpus", "[[path]].js")).href;
  const corpusFn = await import(modUrl);

  const res = await corpusFn.onRequestGet({
    request: new Request("https://inasearch.pages.dev/corpus/shards/c08-p214-abcdef1234.br"),
    params: { path: ["shards", "c08-p214-abcdef1234.br"] },
    env: {
      CORPUS_BUCKET: {
        async get(key) {
          assert.strictEqual(key, "shards/c08-p214-abcdef1234.br");
          return { body: new Uint8Array([1, 2, 3]), httpEtag: '"etag-1"' };
        }
      }
    }
  });
  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.headers.get("Content-Encoding"), "br");
  assert.strictEqual(res.headers.get("Content-Type"), "application/json; charset=utf-8");
  assert.strictEqual(res.headers.get("Access-Control-Allow-Origin"), "*");
  assert(res.headers.get("Cache-Control").includes("immutable"));
  assert(res.headers.get("Cache-Control").includes("no-transform"));
  const corpusFnSource = fs.readFileSync(path.join(root, "functions", "corpus", "[[path]].js"), "utf8");
  assert(corpusFnSource.includes('encodeBody: "manual"'), "Pages R2 Brotli handler must set encodeBody: 'manual' to prevent double Brotli encoding.");
}

function testTemplateUiContracts() {
  const template = fs.readFileSync(path.join(root, "src", "INASearch.template.html"), "utf8");

  // 1. Exact Contact Developers UI requirements
  assert(template.includes('<h3 id="contactDevelopersTitle">Contact Developers</h3>'));
  assert(template.includes('placeholder="john@example.com or @john"'), "Contact input must use john flavor placeholder.");
  assert(template.includes('<button class="button small primary" id="sendContactDevelopersButton" type="submit">Send</button>'));
  assert(!template.includes(">Send Report<"));
  assert(template.includes('<path d="M5 3v18M5 4h13v9H5"></path>'), "Square flag icon must be present in action rail.");
  assert(!template.includes('id="contactBugCheckbox" type="checkbox" checked'), "Bug Report must not be checked by default.");
  assert(!template.includes('id="contactFeatureCheckbox" type="checkbox" checked'), "Feature Request must not be checked by default.");

  // 2. Exact Settings Cached Corpus & Prioritize INA and 8CFR UI requirements
  assert(template.includes('<th scope="col">Corpus</th>'), "Column header must be Corpus.");
  assert(!template.toLowerCase().includes("purge unused shards"), "Purge unused shards button must not exist.");
  assert(template.includes(".corpus-table-scroll { overflow: visible;"), "Cached corpus table must not have horizontal/vertical scrollbars.");
  assert(!template.includes('id="automaticCfrUpdatesToggle"'), "Retired automatic CFR updater toggle must be removed.");
  assert(template.includes('id="prioritizeInaAnd8CfrToggle"'), "Prioritize INA and 8CFR toggle must exist in Settings.");
  assert(template.includes("<strong>Prioritize INA and 8CFR</strong>"), "Prioritize INA and 8CFR label must match user wording.");
  assert(!template.includes("saveProfileNow"), "syncModularCorpus must use queueProfileWrite(true), not undefined saveProfileNow.");
  assert(template.includes("await applyModularSelectionLive(result.selection);"), "syncModularCorpus must apply synced corpus and update the Table of Contents live without requiring a manual page refresh.");

  // 3. No em dashes in new UI copy sections
  const contactSection = template.slice(template.indexOf('id="contactDevelopersPopover"'), template.indexOf('id="contactDevelopersPopover"') + 1800);
  const cachedSection = template.slice(template.indexOf('id="cachedCorpusSettingsHeading"'), template.indexOf('id="savingSettingsHeading"'));
  const prioritizeToggleHtml = template.slice(template.indexOf('for="prioritizeInaAnd8CfrToggle"'), template.indexOf('for="splitAuthoritySearchPanesToggle"'));
  assert(!contactSection.includes("—"), "Contact Developers UI copy must not contain em dashes.");
  assert(!cachedSection.includes("—"), "Cached corpus UI copy must not contain em dashes.");
  assert(!prioritizeToggleHtml.includes("—"), "Prioritize INA and 8CFR setting copy must not contain em dashes.");
}

(async () => {
  await testPagesReportFunction();
  await testPagesCorpusFunction();
  testTemplateUiContracts();
  console.log("PASS test-contact-report");
})().catch(err => {
  console.error(err);
  process.exitCode = 1;
});
