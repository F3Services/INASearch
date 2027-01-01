#!/usr/bin/env node
"use strict";
require("./check-node");

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const zlib = require("zlib");

const packing = require("../src/INASearch-Corpus-Packing");
const shards = require("../src/INASearch-Corpus-Shards");
const occurrence = require("../src/INASearch-Occurrence");
const queryEngine = require("../src/INASearch-Query");
const command = require("../src/INASearch-Command");

const root = path.resolve(__dirname, "..");

function testCommandCatalogScopes() {
  for (const expr of ["in:ptar:8usc waiver", "in:ptar:ina 212 admission", "in:refs:ina fraud", "cites:refs:ina penalty"]) {
    const parsed = command.parseCommand(expr);
    assert.strictEqual(parsed.ok, true, `Expected "${expr}" to parse cleanly, got errors: ${JSON.stringify(parsed.errors)}`);
  }
}

async function testModularAssemblyLruAndPerShardPacking() {
  // Build two synthetic packed shards with distinct local legalReferencePacking & timeMentionPacking tables
  const coreMeta = packing.packCorpusForDelivery({
    schemaVersion: 5,
    corpusVersion: "modular-test-v1",
    approvedDomains: ["uscode.house.gov", "www.ecfr.gov"],
    inaHierarchy: { schemaVersion: 1, titles: [{ id: "ina:title:II", number: "II", heading: "Immigration", chapters: [] }], sections: [] },
    inaCrosswalk: [{ inaSection: "212", uscSection: "1182", localSection: "1182", title: "Inadmissible aliens", group: "Title II", isNote: false, hasEquivalent: true }],
    policyManual: { catalog: [] },
    forms: [],
    namedActs: [],
    title8: { sections: [] },
    referencedUsc: { titles: [] },
    cfr: { schemaVersion: 1, titleNames: { "8": "Aliens and Nationality", "22": "Foreign Relations" }, parts: [], sections: [], appendices: [], removedParts: [] }
  });

  const shardA = packing.packCorpusForDelivery({
    schemaVersion: 5,
    corpusVersion: "modular-test-v1",
    tier: "core",
    shardId: "u08-c12",
    legalReferencePacking: { houseHrefs: [], legalTargets: ["c|0|22|51.2||||||1"] },
    timeMentionPacking: { targets: ["d|180|d"] },
    title8: {
      sections: [{
        id: "8-1182",
        section: "1182",
        heading: "Inadmissible aliens",
        breadcrumb: [{ kind: "chapter", number: "12", title: "Immigration and Nationality" }],
        url: "https://uscode.house.gov/view.xhtml?req=granuleid:USC-prelim-title8-section1182&num=0&edition=prelim",
        body: [{
          label: "a",
          text: "See 22 CFR 51.2 within 180 days.",
          _lr: { t: "1,4,11,0" },
          _tm: { t: "23,8,0" }
        }]
      }]
    },
    referencedUsc: { titles: [] },
    cfr: { parts: [], sections: [], appendices: [] }
  });
  shardA.tier = "core";
  shardA.shardId = "u08-c12";

  const shardB = packing.packCorpusForDelivery({
    schemaVersion: 5,
    corpusVersion: "modular-test-v1",
    tier: "extended",
    shardId: "c22-p51",
    legalReferencePacking: { houseHrefs: [], legalTargets: ["u|0|8|1182||||||1"] },
    timeMentionPacking: { targets: ["f|2026|2026"] },
    title8: { sections: [] },
    referencedUsc: { titles: [] },
    cfr: {
      parts: [{ id: "22:51", title: 22, part: "51", heading: "Passports", url: "https://www.ecfr.gov/current/title-22/part-51" }],
      sections: [
        {
          id: "22:51.2",
          title: 22,
          section: "51.2",
          partId: "22:51",
          heading: "Passport issued to nationals only.",
          url: "https://www.ecfr.gov/current/title-22/part-51/section-51.2",
          blocks: [{
            t: "p",
            a: "(a)",
            u: [{ a: "(a)", s: 0, e: 3 }],
            x: "(a) Subject to 8 U.S.C. 1182 through 2026.",
            _lr: { x: "1,15,13,0" },
            _tm: { x: "37,4,0" }
          }]
        },
        {
          id: "22:51.3",
          title: 22,
          section: "51.3",
          partId: "22:51",
          heading: "Excluded passport section.",
          url: "https://www.ecfr.gov/current/title-22/part-51/section-51.3",
          blocks: [{ t: "p", x: "Should be filtered out by selectedKeys." }]
        }
      ],
      appendices: []
    }
  });
  shardB.tier = "extended";
  shardB.shardId = "c22-p51";

  const selectedKeys = new Set(["u:8:1182", "c:22:51.2"]);
  const corpus = packing.hydratePackedCorpus(structuredClone(coreMeta));
  shards.mergeShardIntoCorpus(corpus, shardA, { shardId: "u08-c12", selectedKeys, deferHeavy: false });
  shards.mergeShardIntoCorpus(corpus, shardB, { shardId: "c22-p51", selectedKeys, deferHeavy: true });
  shards.finalizeModularCorpus(corpus);

  assert.strictEqual(corpus.title8.sections.length, 1);
  assert.strictEqual(corpus.title8.sections[0]._tier, "core");
  assert.strictEqual(corpus.cfr.sections.length, 1, "Unselected 22 CFR 51.3 must be filtered out.");
  assert.strictEqual(corpus.cfr.sections[0].id, "22:51.2");
  assert.strictEqual(corpus.cfr.sections[0]._tier, "extended");
  assert.strictEqual(corpus.cfr.sections[0]._deferredShardId, "c22-p51");
  assert.strictEqual(corpus.cfr.sections[0].blocks.length, 0, "Deferred shard stub must not hold heavy blocks.");

  // Hydrate deferred shard B on demand, then test projection over distinct per-shard _lrPack and _tmPack!
  shards.hydrateDeferredShardIntoCorpus(corpus, shardB, "c22-p51");
  assert.strictEqual(corpus.cfr.sections[0]._deferredShardId, undefined);
  assert.strictEqual(corpus.cfr.sections[0].blocks.length, 1);

  const proj = await occurrence.buildProjectionAsync(corpus);
  const res180 = await queryEngine.searchAsync(proj, command.parseCommand("time:6 months"));
  assert.strictEqual(res180.totalOccurrences, 1, "180-day packed time mention in shard A must match 6 months.");
  assert.strictEqual(res180.sections[0].recordId, "8-1182");

  const res2026 = await queryEngine.searchAsync(proj, command.parseCommand("time:2026"));
  assert.strictEqual(res2026.totalOccurrences, 1, "2026 packed time mention in shard B must match using shard B's own _tmPack.");
  assert.strictEqual(res2026.sections[0].recordId, "22:51.2");

  // Evict shard B back to stub via LRU helper
  shards.evictDeferredShardFromCorpus(corpus, "c22-p51");
  assert.strictEqual(corpus.cfr.sections[0]._deferredShardId, "c22-p51");
  assert.strictEqual(corpus.cfr.sections[0].blocks.length, 0);
}

async function testStreamingWorkerMode() {
  // Verify INASearch-Search-Worker.js modular-shards mode (both hot and streaming batch threshold)
  const workerSource = fs.readFileSync(path.join(root, "src", "INASearch-Search-Worker.js"), "utf8")
    .replace("const HOT_FRAGMENT_LIMIT = 350000;", "const HOT_FRAGMENT_LIMIT = 1;");

  const shardStore = new Map();
  const projStore = new Map();

  shardStore.set("core-meta", {
    schemaVersion: 5,
    corpusVersion: "stream-v1",
    inaHierarchy: { titles: [], sections: [] },
    inaCrosswalk: [],
    cfr: { titleNames: { "8": "Aliens", "22": "Foreign Relations" }, currentThrough: {} }
  });
  shardStore.set("c08-p214", {
    tier: "core",
    shardId: "c08-p214",
    cfr: {
      parts: [{ id: "8:214", title: 8, part: "214", heading: "Nonimmigrants" }],
      sections: [{ id: "8:214.2", title: 8, section: "214.2", partId: "8:214", heading: "Special classes", blocks: [{ t: "p", x: "Specialty occupation petition needlealpha." }] }],
      appendices: []
    }
  });
  shardStore.set("c22-p41", {
    tier: "core",
    shardId: "c22-p41",
    cfr: {
      parts: [{ id: "22:41", title: 22, part: "41", heading: "Visas" }],
      sections: [{ id: "22:41.101", title: 22, section: "41.101", partId: "22:41", heading: "Place of application", blocks: [{ t: "p", x: "Consular visa application needlealpha." }] }],
      appendices: []
    }
  });

  const messages = [];
  let onMessageHandler = null;
  const context = {
    globalThis: null,
    self: null,
    Map, Set, WeakMap, Array, Object, String, Number, Boolean, Date, Math, JSON, RegExp, Promise,
    structuredClone, setTimeout, clearTimeout, performance,
    INASearchStorage: {
      async loadCorpusShard(id) { return structuredClone(shardStore.get(id) || null); },
      async loadShardProjection(id, key) { return structuredClone(projStore.get(`${id}::${key}`) || null); },
      async saveShardProjection(id, key, val) { projStore.set(`${id}::${key}`, structuredClone(val)); return true; }
    },
    INASearchCorpusPacking: packing,
    INASearchCorpusShards: shards,
    addEventListener(type, fn) { if (type === "message") onMessageHandler = fn; },
    postMessage(msg) { messages.push(structuredClone(msg)); }
  };
  context.globalThis = context;
  context.self = context;
  vm.createContext(context);

  for (const file of ["INASearch-USLM.js", "INASearch-Time.js", "INASearch-Occurrence.js", "INASearch-Annotations.js", "INASearch-Query.js"]) {
    new vm.Script(fs.readFileSync(path.join(root, "src", file), "utf8"), { filename: file }).runInContext(context);
  }
  new vm.Script(workerSource, { filename: "INASearch-Search-Worker.js" }).runInContext(context);

  onMessageHandler({
    data: {
      type: "init",
      source: "modular-shards",
      identity: { corpusSchemaVersion: 5, corpusVersion: "stream-v1" },
      modular: {
        corpusVersion: "stream-v1",
        requiredShardIds: ["c08-p214", "c22-p41"],
        selectedKeys: ["c:8:214.2", "c:22:41.101"]
      }
    }
  });

  for (let i = 0; i < 40 && !messages.some(m => m.type === "ready"); i += 1) {
    await new Promise(r => setTimeout(r, 15));
  }
  const ready = messages.find(m => m.type === "ready");
  assert(ready, `Worker did not become ready. Messages: ${JSON.stringify(messages)}`);
  assert.strictEqual(ready.source, "modular-streaming", "Worker must enter streaming mode when fragment count exceeds HOT_FRAGMENT_LIMIT.");

  const ast = command.parseCommand("needlealpha");
  onMessageHandler({
    data: {
      type: "search",
      sessionId: "s1",
      generation: 1,
      requestId: "req-1",
      query: ast,
      options: {}
    }
  });

  for (let i = 0; i < 40 && !messages.some(m => m.type === "search-result"); i += 1) {
    await new Promise(r => setTimeout(r, 15));
  }
  const searchMsg = messages.find(m => m.type === "search-result");
  assert(searchMsg, "Streaming search did not return search-result.");
  assert.strictEqual(searchMsg.result.totalOccurrences, 2);
  assert.strictEqual(searchMsg.result.sections.length, 2);

  onMessageHandler({
    data: {
      type: "materialize",
      pageId: "p1",
      requestId: "req-1",
      options: { start: 0, limit: 10 }
    }
  });
  const pageMsg = messages.find(m => m.type === "page-result");
  assert(pageMsg && pageMsg.page.rows.length === 2, "Streaming materialize must return hits across streamed shard batches.");
}

async function testPayloadUpdateSummariesAndProjectionInvalidation() {
  const stores = Object.fromEntries([
    "corpus", "sources", "search-indexes", "metadata", "profiles", "handles",
    "corpus-catalog", "corpus-shards", "shard-projections", "pending-reports"
  ].map(name => [name, new Map()]));

  const database = {
    objectStoreNames: { contains: name => Object.hasOwn(stores, name) },
    close() {},
    transaction(names) {
      const list = Array.isArray(names) ? names : [names];
      const changes = [];
      const tx = {
        objectStore(name) {
          return {
            put(value, key) { changes.push(() => stores[name].set(key, value)); },
            delete(key) { changes.push(() => stores[name].delete(key)); },
            get(key) {
              const req = {};
              queueMicrotask(() => { req.result = stores[name].get(key); req.onsuccess?.(); });
              return req;
            },
            getAllKeys() {
              const req = {};
              queueMicrotask(() => { req.result = [...stores[name].keys()]; req.onsuccess?.(); });
              return req;
            }
          };
        }
      };
      setImmediate(() => { changes.forEach(fn => fn()); tx.oncomplete?.(); });
      return tx;
    }
  };

  const ctx = vm.createContext({
    Blob, TextEncoder, TextDecoder, Uint8Array, structuredClone,
    crypto: globalThis.crypto,
    indexedDB: {
      open() {
        const req = {};
        queueMicrotask(() => { req.result = database; req.onsuccess?.(); });
        return req;
      }
    }
  });
  ctx.globalThis = ctx;
  vm.runInContext(fs.readFileSync(path.join(root, "src", "INASearch-Corpus-Shards.js"), "utf8"), ctx);
  vm.runInContext(fs.readFileSync(path.join(root, "src", "INASearch-Storage.js"), "utf8"), ctx);
  const storage = ctx.INASearchStorage;

  await storage.saveCorpusShard("c08-p214", { version: 1, text: "original" }, { tier: "core", corpusVersion: "2026.1" });
  await storage.saveCorpusShard("c22-p41", { version: 1, text: "untouched" }, { tier: "core", corpusVersion: "2026.1" });
  await storage.saveShardProjection("c08-p214", "occ-v1", { fragments: [{ id: "old" }] });
  await storage.saveShardProjection("c22-p41", "occ-v1", { fragments: [{ id: "keep" }] });

  const beforeSummaries = await storage.listCachedShardSummaries();
  assert(beforeSummaries["c08-p214"]?.sha256.length === 64, "listCachedShardSummaries must report SHA-256 of cached shards.");
  const oldSha = beforeSummaries["c08-p214"].sha256;

  // Overwriting c08-p214 with an updated payload must update its SHA-256 and evict ONLY c08-p214's stale search projection!
  await storage.saveCorpusShard("c08-p214", { version: 2, text: "updated regulation text" }, { tier: "core", corpusVersion: "2026.2" });
  const afterSummaries = await storage.listCachedShardSummaries();
  assert.notStrictEqual(afterSummaries["c08-p214"].sha256, oldSha, "Updated shard must report new SHA-256.");
  assert.strictEqual(await storage.loadShardProjection("c08-p214", "occ-v1"), null, "Overwriting an updated shard must atomically invalidate its stale search projection.");
  assert.deepStrictEqual(await storage.loadShardProjection("c22-p41", "occ-v1"), { fragments: [{ id: "keep" }] }, "Unchanged shards must keep their cached search projection.");
}

function testLiveCorpusHotSwapRebuildsTableOfContents() {
  const template = fs.readFileSync(path.join(root, "src", "INASearch.template.html"), "utf8");
  const extract = require("./test-function-source");

  let corpus = {
    title8: { name: "Aliens and Nationality", sections: [{ id: "8-1101", title: 8, section: "1101", heading: "Definitions", breadcrumb: [{ kind: "chapter", number: "12", title: "Immigration and Nationality" }], body: [] }] },
    inaHierarchy: { titles: [{ id: "ina:title:I", number: "I", heading: "General", chapters: [], sectionIds: ["ina:section:101"] }], sections: [{ id: "ina:section:101", inaSection: "101", heading: "Definitions" }], source: {} },
    inaCrosswalk: [{ inaSection: "101", uscSection: "1101", localSection: "1101", hasEquivalent: true, isNote: false }],
    referencedUsc: { titles: [] },
    cfr: {
      titleNames: { "8": "Aliens and Nationality", "22": "Foreign Relations" },
      parts: [{ id: "8:214", title: 8, part: "214", heading: "Nonimmigrants", hierarchy: [{ type: "chapter", number: "I", heading: "DHS" }, { type: "part", number: "214", heading: "Nonimmigrants" }] }],
      sections: [{ id: "8:214.1", title: 8, section: "214.1", partId: "8:214", heading: "General", hierarchy: [], blocks: [] }],
      appendices: [],
      removedParts: []
    }
  };

  const sandbox = {
    get corpus() { return corpus; },
    window: { INA_SEARCH_MODULAR_SELECTION: { selectedKeys: ["u:8:1101", "c:8:214.1"], referencedKeys: [] } },
    globalThis: { INASearchStatuteStatus: require("../src/INASearch-Statute-Status") },
    state: {},
    allUscSections: [...corpus.title8.sections],
    uscSectionById: new Map([["8-1101", corpus.title8.sections[0]]]),
    sectionMap: new Map([["1101", corpus.title8.sections[0]]]),
    cfrSectionMap: new Map(),
    cfrSectionsByNumber: new Map(),
    cfrSectionIdMap: new Map(),
    cfrAppendixIdMap: new Map(),
    cfrPartMap: new Map(),
    cfrPartsByNumber: new Map(),
    cfrPartsByTitle: new Map(),
    cfrRemovedPartMap: new Map(),
    inaMap: new Map([["101", corpus.inaCrosswalk[0]]]),
    authorityHierarchyNodes: new Map(),
    hierarchyLeafByReader: new Map(),
    cfrPartHierarchyNode: new Map(),
    knownInaCitationPaths: new Map(),
    knownUscCitationPaths: new Map(),
    compactStatutePathIndexes: new Map(),
    applicableDefinitionAliasesCache: new Map(),
    INA_SOURCE_URL: "https://example.com",
    normCitationPart: v => String(v || "").toLowerCase(),
    normalize: v => String(v || "").toLowerCase(),
    transferSourceKey: v => String(v || "").toLowerCase(),
    cfrSectionNumberKey: v => String(v || "").toLowerCase(),
    compareCfrTitlePrecedence: () => 0,
    inaMappedSection: () => corpus.title8.sections[0],
    statuteStatus: () => "current",
    uscBase: s => `${s.title || 8} U.S.C. ${s.section}`,
    registerStatutoryReferenceTargets() {},
    registerStatutoryReferences() {}
  };
  vm.createContext(sandbox);
  for (const fn of ["hierarchyUnitKind", "hierarchyNodeId", "createHierarchyNode", "hierarchySourceHeading", "addReferencedUscHierarchy", "buildAuthorityHierarchies", "rebuildRuntimeCorpusIndexes"]) {
    vm.runInContext(extract(template, fn), sandbox);
  }

  sandbox.rebuildRuntimeCorpusIndexes();
  assert.deepStrictEqual([...sandbox.state.homeTocBuckets.otherDirectUscTitleIds], []);
  assert.deepStrictEqual([...sandbox.state.homeTocBuckets.otherDirectCfrTitleIds], []);

  // Simulate pulling 18 U.S.C. and 22 CFR directly without reloading the page
  corpus = {
    ...corpus,
    referencedUsc: {
      titles: [{ number: 18, name: "Crimes and Criminal Procedure", sections: [{ id: "usc:18:1001", title: 18, section: "1001", heading: "Statements", breadcrumb: [{ kind: "chapter", number: "47", title: "Fraud" }], body: [] }] }]
    },
    cfr: {
      ...corpus.cfr,
      parts: [
        ...corpus.cfr.parts,
        { id: "22:41", title: 22, part: "41", heading: "Visas", hierarchy: [{ type: "chapter", number: "I", heading: "Department of State" }, { type: "part", number: "41", heading: "Visas" }] }
      ],
      sections: [
        ...corpus.cfr.sections,
        { id: "22:41.101", title: 22, section: "41.101", partId: "22:41", heading: "Visas", hierarchy: [], blocks: [] }
      ]
    }
  };
  sandbox.window.INA_SEARCH_MODULAR_SELECTION = {
    selectedKeys: ["u:8:1101", "c:8:214.1", "u:18:1001", "c:22:41.101"],
    referencedKeys: []
  };

  sandbox.rebuildRuntimeCorpusIndexes();
  assert.deepStrictEqual([...sandbox.state.homeTocBuckets.otherDirectUscTitleIds], ["usc:title:18"], "Newly pulled 18 U.S.C. must appear in Other U.S. Code immediately without a page reload.");
  assert.deepStrictEqual([...sandbox.state.homeTocBuckets.otherDirectCfrTitleIds], ["cfr:title:22"], "Newly pulled 22 CFR must appear in Other CFR immediately without a page reload.");
  assert(sandbox.cfrSectionIdMap.has("22:41.101") && sandbox.uscSectionById.has("usc:18:1001"), "Runtime lookup maps must include newly pulled sections immediately.");
}

(async () => {
  testCommandCatalogScopes();
  await testModularAssemblyLruAndPerShardPacking();
  await testStreamingWorkerMode();
  await testPayloadUpdateSummariesAndProjectionInvalidation();
  testLiveCorpusHotSwapRebuildsTableOfContents();
  console.log("PASS test-corpus-shards-v2");
})().catch(err => {
  console.error(err);
  process.exitCode = 1;
});
