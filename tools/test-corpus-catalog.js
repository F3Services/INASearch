#!/usr/bin/env node
"use strict";
require("./check-node");

const assert = require("assert");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");

const catalogRuntime = require("../src/INASearch-Corpus-Catalog");
const packingRuntime = require("../src/INASearch-Corpus-Packing");
const { expandReference } = require("./pack-legal-references");

const root = path.resolve(__dirname, "..");
const bundleDir = path.join(root, "tmp", "corpus-bundles");

function testSyntheticCatalog() {
  const synthetic = {
    schemaVersion: 1,
    corpusVersion: "test-v1",
    shards: [
      { id: "u08-c12", file: "shards/u08-c12.br", tier: "core", cb: 1000, ub: 4000, sha: "a".repeat(64) },
      { id: "u18-core", file: "shards/u18-core.br", tier: "core", cb: 500, ub: 2000, sha: "b".repeat(64) },
      { id: "u26-b01", file: "shards/u26-b01.br", tier: "extended", cb: 800, ub: 3000, sha: "c".repeat(64) },
      { id: "c08-p214", file: "shards/c08-p214.br", tier: "core", cb: 600, ub: 2500, sha: "d".repeat(64) },
      { id: "c08-p1240", file: "shards/c08-p1240.br", tier: "core", cb: 700, ub: 2800, sha: "e".repeat(64) },
      { id: "c26-p1", file: "shards/c26-p1.br", tier: "extended", cb: 900, ub: 3500, sha: "f".repeat(64) }
    ],
    timeTargets: ["f|2025|2025", "d|180|d"],
    uscRefTargets: ["18:1001", "26:501"],
    inaCrosswalk: [
      { ina: "101", usc: "1101", title: "8", ch: "12", inaTitle: "I" },
      { ina: "212", usc: "1182", title: "8", ch: "12", inaTitle: "II" },
      { ina: "214", usc: "1184", title: "8", ch: "12", inaTitle: "II" }
    ],
    uscTitles: [
      {
        num: "8",
        name: "Aliens and Nationality",
        pos: false,
        chapters: [{
          num: "12",
          heading: "Immigration and Nationality",
          sections: [
            ["1101", 0, 1, [0], [0]],
            ["1182", 0, 1, [1], [0]],
            ["1184", 0, 1]
          ]
        }]
      },
      {
        num: "18",
        name: "Crimes and Criminal Procedure",
        pos: true,
        chapters: [
          { num: "47", heading: "Fraud", sections: [["1001", 1, 1]] },
          { num: "App", heading: "Appendix", sections: [["Crim-Rule-1", 2, 0]] }
        ]
      },
      {
        num: "26",
        name: "Internal Revenue Code",
        pos: true,
        chapters: [{ num: "1", heading: "Normal Taxes", sections: [["501", 2, 0, [0]]] }]
      }
    ],
    cfrTitles: [
      {
        num: 8,
        name: "Aliens and Nationality",
        parts: [
          {
            part: "214",
            ch: "I",
            subch: "B",
            heading: "Nonimmigrant Classes",
            ptar: ["8:1101", "8:1184"],
            sections: [["214.1", 3, 1], ["214.2", 3, 1, [1]]]
          },
          {
            part: "1240",
            ch: "V",
            subch: "B",
            heading: "Proceedings to Determine Removability",
            ptar: ["8:1101", "8:1182"],
            sections: [["1240.1", 4, 1]]
          }
        ]
      },
      {
        num: 26,
        name: "Internal Revenue",
        parts: [
          {
            part: "1",
            ch: "I",
            subch: "A",
            heading: "Income Taxes",
            ptar: ["26:501"],
            secPtar: { "1.401(k)-1": ["8:1101"] },
            sections: [["1.1-1", 5, 0], ["1.401(k)-1", 5, 0]]
          }
        ]
      }
    ]
  };

  const evalRes = catalogRuntime.evaluateCorpusTable(synthetic, [
    "8 usc",
    "refs:ina",
    "8 cfr",
    "-8 cfr 1200-1399",
    "26 cfr 1.401(k)-1(a)"
  ]);
  assert.strictEqual(evalRes.ok, true, "Synthetic table must evaluate cleanly.");
  assert.strictEqual(evalRes.rows[0].corpusTier, "core");
  assert.strictEqual(evalRes.rows[1].corpusTier, "core");
  assert.strictEqual(evalRes.rows[2].corpusTier, "core");
  assert.strictEqual(evalRes.rows[3].negated, true);
  assert.strictEqual(evalRes.rows[3].corpusTier, "", "Negation rows must have blank corpusTier.");
  assert.strictEqual(evalRes.rows[4].corpusTier, "extended");
  assert.strictEqual(evalRes.rows[4].normalizedToSection, true, "Trailing (a) after 1.401(k)-1 must strip only (a).");
  assert(evalRes.selectedKeys.has("c:26:1.401(k)-1"));
  assert(!evalRes.selectedKeys.has("c:8:1240.1"), "Negated 8 CFR 1200-1399 must remove Part 1240.");

  const appRes = catalogRuntime.resolvePositiveRule(synthetic, "18a usc");
  assert.strictEqual(appRes.ok, true);
  assert.deepStrictEqual(appRes.keys, ["u:18:Crim-Rule-1"]);

  const timeRes = catalogRuntime.resolvePositiveRule(synthetic, "usc time:2025");
  assert.strictEqual(timeRes.ok, true);
  assert(timeRes.keys.includes("u:8:1101") && timeRes.keys.includes("u:26:501"));

  // Section-level ptar (`secPtar`) must pull in ONLY the citing section, not the entire part
  const secPtarEval = catalogRuntime.evaluateCorpusTable(synthetic, ["ptar:8usc"]);
  assert.strictEqual(secPtarEval.ok, true);
  assert.strictEqual(secPtarEval.rows[0].corpusTier, "extended");
  assert(secPtarEval.selectedKeys.has("c:26:1.401(k)-1"), "secPtar must include 26 CFR 1.401(k)-1.");
  assert(!secPtarEval.selectedKeys.has("c:26:1.1-1"), "secPtar must not pull in non-citing sibling 26 CFR 1.1-1.");
  assert(secPtarEval.rows[0].expandableGroups.some(g => g.label === "26 CFR 1.401(k)-1" && g.excludeRule === "-26 cfr 1.401(k)-1"));

  // Direct vs Referenced Material (`refs:` / `ptar:`) partitioning for Table of Contents
  const defaultSynthetic = catalogRuntime.evaluateCorpusTable(synthetic, ["8usc", "8cfr", "refs:ina", "ptar:8usc"]);
  assert(defaultSynthetic.directKeys.has("u:8:1101") && !defaultSynthetic.referencedKeys.has("u:8:1101"));
  assert(defaultSynthetic.directKeys.has("c:8:214.2") && !defaultSynthetic.referencedKeys.has("c:8:214.2"));
  assert(defaultSynthetic.referencedKeys.has("u:18:1001"), "refs:ina section must be classified as referencedKeys.");
  assert(defaultSynthetic.referencedKeys.has("c:26:1.401(k)-1"), "ptar:8usc cross-title section must be classified as referencedKeys.");

  // Adding 26cfr directly promotes Title 26 CFR out of referencedKeys into directKeys
  const withDirect26 = catalogRuntime.evaluateCorpusTable(synthetic, ["8usc", "8cfr", "26cfr", "refs:ina", "ptar:8usc"]);
  assert(withDirect26.directKeys.has("c:26:1.401(k)-1") && !withDirect26.referencedKeys.has("c:26:1.401(k)-1"));

  // Search-bar tag prefixes `in:` and `cites:` work directly in the Cached corpus table
  const inEval = catalogRuntime.evaluateCorpusTable(synthetic, ["in:8 cfr 214, 26 cfr 1.1-1"]);
  assert.strictEqual(inEval.ok, true);
  assert(inEval.selectedKeys.has("c:8:214.1") && inEval.selectedKeys.has("c:8:214.2") && inEval.selectedKeys.has("c:26:1.1-1"));
  assert(inEval.directKeys.has("c:26:1.1-1") && !inEval.referencedKeys.has("c:26:1.1-1"));

  const citesEval = catalogRuntime.evaluateCorpusTable(synthetic, ["cites:18 usc 1001"]);
  assert.strictEqual(citesEval.ok, true);
  assert(citesEval.selectedKeys.has("u:8:1101") && citesEval.selectedKeys.has("u:8:1182"));
  assert(!citesEval.selectedKeys.has("u:8:1184"));
  assert(citesEval.referencedKeys.has("u:8:1101"), "cites: selections must classify as referencedKeys unless directly selected.");
}

function testRealBundleIfPresent() {
  const catPath = path.join(bundleDir, "catalog.json.br");
  if (!fs.existsSync(catPath)) {
    console.log("SKIP real bundle check (tmp/corpus-bundles/catalog.json.br not present)");
    return;
  }

  const rawBr = fs.readFileSync(catPath);
  const catalog = JSON.parse(zlib.brotliDecompressSync(rawBr).toString("utf8"));
  const index = catalogRuntime.indexCatalog(catalog);

  assert(index.uscByTitle.size >= 50, `Expected >= 50 USC titles, got ${index.uscByTitle.size}`);
  assert(index.cfrByTitle.size >= 48, `Expected >= 48 CFR titles, got ${index.cfrByTitle.size}`);
  assert(index.records.length > 280000, `Expected > 280,000 legal records, got ${index.records.length}`);

  // 1. Default rules must include 100% of Tier 1 Core records
  const defaultEval = catalogRuntime.evaluateCorpusTable(catalog, catalogRuntime.DEFAULT_CORPUS_RULES);
  assert.strictEqual(defaultEval.ok, true, "DEFAULT_CORPUS_RULES failed.");
  const coreRecords = index.records.filter(r => r.tier === "core");
  assert(coreRecords.length >= 3960, `Expected >= 3960 core records, found ${coreRecords.length}`);
  const missingCore = coreRecords.filter(r => !defaultEval.selectedKeys.has(r.key));
  assert.strictEqual(missingCore.length, 0, `DEFAULT_CORPUS_RULES missed ${missingCore.length} core records: ${missingCore.slice(0, 5).map(r => r.key).join(", ")}`);

  // Default order: ["8usc", "8cfr", "refs:ina", "ptar:8usc"]
  assert.deepStrictEqual(catalogRuntime.DEFAULT_CORPUS_RULES, ["8usc", "8cfr", "refs:ina", "ptar:8usc"]);
  assert.strictEqual(defaultEval.rows[0].corpusTier, "core", "8usc row must be Core.");
  assert.strictEqual(defaultEval.rows[1].corpusTier, "core", "8cfr row must be Core.");
  assert.strictEqual(defaultEval.rows[2].corpusTier, "core", "refs:ina row must be Core.");
  assert.strictEqual(defaultEval.rows[3].corpusTier, "extended", "ptar:8usc row must be Extended due to live eCFR XML cross-title provisions.");

  // Section-level ptar:8usc checks:
  // - Includes part-wide live-XML parts 19 CFR Part 162 (8 U.S.C. 1324(b)) and 20 CFR Part 401 (8 U.S.C. 1360)
  // - Includes section-specific 19 CFR 122.49a, 34 CFR 668.2 (<PARAUTH>), and 34 CFR 682.200 (<SECAUTH>)
  // - Excludes unrelated sibling sections 19 CFR 122.1, 34 CFR 668.1, and 34 CFR 682.100
  for (const expectedIncluded of ["c:19:162.0", "c:20:401.10", "c:19:122.49a", "c:34:668.2", "c:34:682.200"]) {
    assert(defaultEval.selectedKeys.has(expectedIncluded), `ptar:8usc must include ${expectedIncluded}`);
  }
  for (const expectedExcluded of ["c:19:122.1", "c:34:668.1", "c:34:682.100"]) {
    assert(!defaultEval.selectedKeys.has(expectedExcluded), `Section-level ptar:8usc must NOT include unrelated sibling ${expectedExcluded}`);
  }

  // 2. Test compound hyphenated and parenthesized Extended citations
  for (const [expr, expectedKey] of [
    ["26 cfr 1.1-1", "c:26:1.1-1"],
    ["42 usc 2000e-2", "u:42:2000e-2"],
    ["ina 212(a)(2)", "u:8:1182"],
    ["8 cfr 214.2(h)", "c:8:214.2"]
  ]) {
    const res = catalogRuntime.resolvePositiveRule(catalog, expr);
    assert.strictEqual(res.ok, true, `${expr} failed: ${res.error}`);
    assert(res.keys.includes(expectedKey), `${expr} did not resolve ${expectedKey}: got ${res.keys.slice(0, 5)}`);
  }

  // 3. Test ranges, ptar:, refs:, time:, appendix aliases, and negations
  const rangeRes = catalogRuntime.resolvePositiveRule(catalog, "22 cfr 50-53");
  assert.strictEqual(rangeRes.ok, true);
  assert(rangeRes.keys.some(k => k.startsWith("c:22:50.")) && rangeRes.keys.some(k => k.startsWith("c:22:51.")));

  const ptarIna = catalogRuntime.resolvePositiveRule(catalog, "ptar:ina");
  assert.strictEqual(ptarIna.ok, true);
  assert(ptarIna.keys.some(k => k.startsWith("c:22:41.")), "ptar:ina must include 22 CFR Part 41.");

  const in22 = catalogRuntime.resolvePositiveRule(catalog, "in:22 cfr 50-53");
  assert.strictEqual(in22.ok, true);
  assert.deepStrictEqual(in22.keys, rangeRes.keys, "in:22 cfr 50-53 must match 22 cfr 50-53.");

  const citesIna212 = catalogRuntime.resolvePositiveRule(catalog, "cites:ina 212");
  assert.strictEqual(citesIna212.ok, true);
  assert(citesIna212.keys.length > 50, `Expected > 50 sections citing INA 212, got ${citesIna212.keys.length}`);
  assert(citesIna212.keys.includes("c:8:214.2"), "cites:ina 212 must include 8 CFR 214.2.");

  const time42 = catalogRuntime.resolvePositiveRule(catalog, "42 usc time:2025-2026");
  assert.strictEqual(time42.ok, true);
  assert(time42.keys.length > 0, "42 usc time:2025-2026 must match sections mentioning 2025-2026.");

  const app18 = catalogRuntime.resolvePositiveRule(catalog, "18a usc");
  assert.strictEqual(app18.ok, true);
  assert(app18.keys.length > 10, "18a usc must resolve folded Title 18 Appendix rules/sections.");

  const customEval = catalogRuntime.evaluateCorpusTable(catalog, [
    "8 cfr",
    "-8 cfr 1200-1399",
    "26 cfr 1.1-1"
  ]);
  assert.strictEqual(customEval.ok, true);
  assert.strictEqual(customEval.rows[0].corpusTier, "core");
  assert.strictEqual(customEval.rows[1].corpusTier, "");
  assert.strictEqual(customEval.rows[2].corpusTier, "extended");
  assert(customEval.rows[0].netSections > 900);
  assert(customEval.rows[1].netSections < -200);
  assert(customEval.selectedKeys.has("c:8:214.2"));
  assert(!customEval.selectedKeys.has("c:8:1240.1"));
  assert(customEval.selectedKeys.has("c:26:1.1-1"));

  // 4. Verify expandable breakdown groups on ptar:8usc
  const ptarRow = defaultEval.rows[3];
  assert(ptarRow.expandableGroups.length > 10, "ptar:8usc must provide expandable breakdown groups.");
  assert(ptarRow.expandableGroups.some(g => g.excludeRule === "-22 cfr 41"));

  // 5. Verify shard decompression, SHA-256 integrity, and compact-v1 hydration on both Core & Extended shards
  const sampleCoreShard = index.shards.find(s => s.tier === "core" && s.id.startsWith("c08-p214"));
  const sampleExtUscShard = index.shards.find(s => s.tier === "extended" && s.id.startsWith("u42-"));
  const sampleExtCfrShard = index.shards.find(s => s.tier === "extended" && s.id.startsWith("c26-"));
  assert(sampleCoreShard && sampleExtUscShard && sampleExtCfrShard, "Expected sample Core and Extended shards.");

  for (const shardDesc of [sampleCoreShard, sampleExtUscShard, sampleExtCfrShard]) {
    const brBytes = fs.readFileSync(path.join(bundleDir, shardDesc.file));
    assert.strictEqual(brBytes.byteLength, shardDesc.compressedBytes);
    const jsonBytes = zlib.brotliDecompressSync(brBytes);
    assert.strictEqual(jsonBytes.byteLength, shardDesc.uncompressedBytes);
    const actualSha = crypto.createHash("sha256").update(jsonBytes).digest("hex");
    assert.strictEqual(actualSha, shardDesc.uncompressedSha256, `SHA-256 mismatch on ${shardDesc.id}`);
    const parsed = JSON.parse(jsonBytes.toString("utf8"));
    const hydrated = packingRuntime.hydratePackedCorpus(parsed);
    assert.strictEqual(hydrated.shardId, shardDesc.id);
    // Verify packed legal references decode cleanly without error
    const firstUsc = hydrated.referencedUsc?.titles?.[0]?.sections?.[0];
    if (firstUsc?.body?.[0]?._lr?.t) {
      const firstRow = firstUsc.body[0]._lr.t.split(";")[0].split(",").map(Number);
      const decoded = expandReference(
        firstRow,
        firstUsc.body[0].text,
        hydrated.legalReferencePacking?.houseHrefs || [],
        firstUsc.body[0],
        hydrated.legalReferencePacking?.legalTargets || [],
        0
      );
      assert(decoded.family && decoded.text.length > 0);
    }
  }

  // 6. Verify preset-default.json.br contains coreMeta + all requiredShards of DEFAULT_CORPUS_RULES
  const presetPath = path.join(bundleDir, "preset-default.json.br");
  assert(fs.existsSync(presetPath), "preset-default.json.br must exist.");
  const preset = JSON.parse(zlib.brotliDecompressSync(fs.readFileSync(presetPath)).toString("utf8"));
  assert.strictEqual(preset.corpusVersion, catalog.corpusVersion);
  assert(preset.coreMeta && typeof preset.coreMeta === "object");
  for (const reqShard of defaultEval.requiredShards) {
    assert(preset.shards[reqShard.id], `preset-default.json.br is missing required default shard ${reqShard.id}`);
  }

  console.log(`PASS real bundle check: ${index.records.length} records, ${index.shards.length} shards, ${(rawBr.byteLength / 1024).toFixed(1)} KB catalog.json.br`);
}

testSyntheticCatalog();
testRealBundleIfPresent();
console.log("PASS test-corpus-catalog");
