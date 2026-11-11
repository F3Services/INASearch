#!/usr/bin/env node
"use strict";

const assert = require("assert");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const vm = require("vm");
const zlib = require("zlib");
const { decodeCorpusPayload } = require("./decode-corpus-payload");
const { spawnSync } = require("child_process");
const { performance } = require("perf_hooks");
const { isDeepStrictEqual } = require("util");
const { buildDefinitionCatalog, definitionStatementGroups, deriveInaCatalog } = require("./definition-catalog");
const { applyStatuteReferences, statuteSourceMap } = require("./statute-references");
const { applyStatuteFootnotes, reconstructFlattenedField } = require("./statute-footnotes");
const { applyCfrReferences, applyGeneratedLegalReferences, generatedReferences, legalReferenceContext, validateEmbeddedReferenceExceptions, validateLegalReferencePolicy } = require("./legal-references");
const embeddedReferences = require("./embedded-references");
const { RULES: PACKED_REFERENCE_RULES, compactHouseHref, expandHouseHref, packLegalReferences, unpackLegalReferences } = require("./pack-legal-references");
const { indexStatuteRunIns, statuteRunInMarkers, statuteRunInPathMarkers } = require("./statute-run-ins");
const { ina101ParentheticalReferenceReview } = require("./ina101-reference-review");
const { enumerateInlineReferences, summarize: summarizeInlineReferenceInventory } = require("./audit-inline-references");
const { CHAPTER_DISPOSITIONS, applyStatuteStatusMetadata } = require("./statute-status");
const { FORMAT: CORPUS_PACKING_FORMAT, packCorpusForDelivery, hydratePackedCorpus } = require("../src/INASearch-Corpus-Packing");
const searchCommandRuntime = require("../src/INASearch-Command");
const startupRuntimeContext = { URLSearchParams, INA_SEARCH_COMMAND: searchCommandRuntime };
vm.runInNewContext(fs.readFileSync(require.resolve("../src/INASearch-Startup.js"), "utf8"), startupRuntimeContext);
const startupRuntime = startupRuntimeContext.INASearchStartup;

const root = path.resolve(__dirname, "..");
const annotations = require(path.join(root, "src", "INASearch-Annotations"));
const statuteStatusRules = require(path.join(root, "src", "INASearch-Statute-Status"));

function sha256(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function contrastRatio(foreground, background) {
  const luminance = hex => {
    const channels = hex.replace("#", "").match(/.{2}/g).map(value => Number.parseInt(value, 16) / 255).map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
    return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
  };
  const values = [luminance(foreground), luminance(background)].sort((a, b) => b - a);
  return (values[0] + 0.05) / (values[1] + 0.05);
}

function sourceCorpus({ beforeReferencePacking } = {}) {
  const sandbox = { window: {} };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(root, "src", "INASearch-Corpus.js"), "utf8"), sandbox);
  vm.runInContext(fs.readFileSync(path.join(root, "src", "INASearch-INA-Hierarchy.js"), "utf8"), sandbox);
  vm.runInContext(fs.readFileSync(path.join(root, "src", "INASearch-Legal-Reference-Policy.js"), "utf8"), sandbox);
  vm.runInContext(fs.readFileSync(path.join(root, "src", "INASearch-CFR.js"), "utf8"), sandbox);
  vm.runInContext(fs.readFileSync(path.join(root, "src", "INASearch-Definitions.js"), "utf8"), sandbox);
  vm.runInContext(fs.readFileSync(path.join(root, "src", "INASearch-USCIS-Glossary.js"), "utf8"), sandbox);
  vm.runInContext(fs.readFileSync(path.join(root, "src", "INASearch-Statute-References.js"), "utf8"), sandbox);
  vm.runInContext(fs.readFileSync(path.join(root, "src", "INASearch-Statute-Footnotes.js"), "utf8"), sandbox);
  const corpus = JSON.parse(JSON.stringify(sandbox.window.INA_SEARCH_CORPUS));
  corpus.inaHierarchy = JSON.parse(JSON.stringify(sandbox.window.INA_SEARCH_INA_HIERARCHY));
  corpus.legalReferencePolicy = JSON.parse(JSON.stringify(sandbox.window.INA_SEARCH_LEGAL_REFERENCE_POLICY));
  const statuteFootnotes = JSON.parse(JSON.stringify(sandbox.window.INA_SEARCH_STATUTE_FOOTNOTES));
  applyStatuteFootnotes(corpus, statuteFootnotes);
  corpus.cfr = JSON.parse(JSON.stringify(sandbox.window.INA_SEARCH_CFR));
  const definitions = JSON.parse(JSON.stringify(sandbox.window.INA_SEARCH_DEFINITIONS));
  const uscisGlossary = JSON.parse(JSON.stringify(sandbox.window.INA_SEARCH_USCIS_GLOSSARY));
  const statuteReferences = JSON.parse(JSON.stringify(sandbox.window.INA_SEARCH_STATUTE_REFERENCES));
  applyStatuteReferences(corpus, statuteReferences);
  require("./historical-ina").applyHistoricalIna(corpus);
  applyStatuteStatusMetadata(corpus);
  require("./historical-usc").applyHistoricalUsc(corpus);
  if (corpus.title8Update) corpus.corpusVersion = corpus.title8Update.corpusVersion;
  corpus.corpusVersion += "-usc-order.1-uslm.1";
  indexStatuteRunIns(corpus);
  corpus.referencedUsc = JSON.parse(fs.readFileSync(path.join(root, "sources/legal/referenced-usc/corpus.json"), "utf8"));
  corpus.uscHierarchyLinks = JSON.parse(fs.readFileSync(path.join(root, "sources/legal/usc-hierarchy-links.json"), "utf8"));
  indexStatuteRunIns({ title8: { sections: corpus.referencedUsc.titles.flatMap(title => title.sections) } });
  corpus.legalReferenceExceptions = JSON.parse(fs.readFileSync(path.join(root, "sources", "legal", "embedded-reference-exceptions.json"), "utf8"));
  corpus.historicalLocatorCorrections = JSON.parse(fs.readFileSync(path.join(root, "sources", "legal", "historical-reference-locators.json"), "utf8"));
  applyGeneratedLegalReferences(corpus);
  require("./historical-ina").applyHistoricalReferences(corpus);
  corpus.definitions = buildDefinitionCatalog(corpus, definitions, uscisGlossary);
  beforeReferencePacking?.(corpus);
  packLegalReferences(corpus);
  return corpus;
}

function referenceEvidenceBindings(corpus) {
  const bindings = [];
  const visit = (value, pointer) => {
    if (!value || typeof value !== "object") return;
    if (Number.isInteger(value.start) && Number.isInteger(value.end) && value.ruleId && value.resolution) {
      bindings.push({ pointer, ruleId: value.ruleId, evidenceId: Number.isInteger(value.evidenceId) ? value.evidenceId : null });
    }
    for (const [key, child] of Object.entries(value)) visit(child, `${pointer}/${key}`);
  };
  visit(corpus, "");
  return bindings.sort((a, b) => a.pointer.localeCompare(b.pointer));
}

function sourceProfile() {
  const sandbox = { window: {} };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(root, "src", "INASearch-Profile.js"), "utf8"), sandbox);
  return JSON.parse(JSON.stringify(sandbox.window.INA_SEARCH_PROFILE));
}

function sourceDefinitions() {
  const sandbox = { window: {} };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(root, "src", "INASearch-Definitions.js"), "utf8"), sandbox);
  return JSON.parse(JSON.stringify(sandbox.window.INA_SEARCH_DEFINITIONS));
}

function scriptBody(html, id) {
  const match = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)].find(entry => entry[1].match(/\bid="([^"]+)"/)?.[1] === id);
  assert(match, `Missing ${id} script block.`);
  return match[2];
}

function jsonBlock(html, id) {
  return JSON.parse(scriptBody(html, id));
}

function payloadBlock(html) {
  return scriptBody(html, "inaSearchCorpusData").replace(/\s+/g, "");
}

function corpusPayloadText(html) {
  return scriptBody(html, "inaSearchCorpusData");
}

function readBuild(fileName) {
  const filePath = path.join(root, fileName);
  const html = fs.readFileSync(filePath, "utf8");
  const manifest = jsonBlock(html, "inaSearchCorpusManifest");
  const payload = corpusPayloadText(html);
  const compressed = ["gzip", "brotli"].includes(manifest.compression) ? Buffer.from(payload.replace(/\s+/g, ""), "base64") : null;
  const uncompressed = decodeCorpusPayload(payload, manifest, fileName);
  const deliveryCorpus = JSON.parse(uncompressed.toString("utf8"));
  for (const [id, shard] of (manifest.shards || []).entries()) {
    const encoded = Buffer.from(scriptBody(html, `inaSearchCorpusShard${id}`), "base64");
    assert.strictEqual(encoded.byteLength, shard.compressedBytes, `${fileName}: chunk ${id} compressed byte count`);
    assert.strictEqual(sha256(encoded), shard.compressedSha256, `${fileName}: chunk ${id} compressed SHA-256`);
    const decoded = decodeCorpusPayload(scriptBody(html, `inaSearchCorpusShard${id}`), shard, `chunk ${id}`);
    assert.strictEqual(decoded.byteLength, shard.uncompressedBytes, `${fileName}: chunk ${id} decoded byte count`);
    assert.strictEqual(sha256(decoded), shard.uncompressedSha256, `${fileName}: chunk ${id} decoded SHA-256`);
    require("../src/INASearch-Corpus-Shards").mergePackedChunk(deliveryCorpus, JSON.parse(decoded));
  }
  delete deliveryCorpus._shards;
  const corpus = hydratePackedCorpus(deliveryCorpus);
  return {
    fileName,
    filePath,
    // Structural source assertions use the readable build; behavior/bootstrap run the release.
    html: fs.readFileSync(path.join(root, "tmp/debug", fileName), "utf8"),
    releaseHtml: html,
    bytes: Buffer.byteLength(html),
    build: jsonBlock(html, "inaSearchBuildData"),
    profile: jsonBlock(html, "inaSearchProfileData"),
    manifest,
    payload,
    compressed,
    corpus
  };
}

const EXPECTED_EXECUTABLE_SCRIPT_IDS = Object.freeze([
  "inaSearchStorageRuntime", "inaSearchCorpusPackingRuntime", "inaSearchCorpusShardsRuntime", "inaSearchStatuteStatusRuntime", "inaSearchStartupRuntime", "inaSearchBrotliRuntime", "inaSearchInsertionsRuntime", "inaSearchAnnotationsRuntime", "inaSearchCommandRuntime",
  "inaSearchWorkspaceRuntime", "inaSearchUslmRuntime", "inaSearchOccurrenceRuntime", "inaSearchQueryRuntime", "inaSearchEmbeddedReferencesRuntime",
  "inaSearchLegalReferencesRuntime", "inaSearchCfrHierarchyRuntime", "inaSearchUpdaterRuntime", "", "inaSearchOpeningIndexRuntime", ""
]);

function executableScriptEntries(html) {
  return [...html.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/g)]
    .filter(match => !/type="(?:application\/(?:json|gzip|brotli)|text\/plain)"/.test(match[1]))
    .filter(match => !/^INASearchStartup\.register\(/.test(match[2].trim()))
    .map(match => ({ id: match[1].match(/\bid="([^"]+)"/)?.[1] || "", source: match[2] }));
}

function executableScripts(html) {
  return executableScriptEntries(html).map(entry => entry.source);
}

async function runBootstrap(build, overrides = {}) {
  const scriptEntries = executableScriptEntries(build.releaseHtml || build.html);
  assert.deepStrictEqual(scriptEntries.map(entry => entry.id), [...EXPECTED_EXECUTABLE_SCRIPT_IDS], `${build.fileName}: executable runtime inventory`);
  const runtime = id => {
    const entry = scriptEntries.find(candidate => candidate.id === id);
    assert(entry, `${build.fileName}: missing ${id}`);
    return entry.source;
  };
  const manifestAttributes = Object.fromEntries(Object.entries({
    "schema-version": String(build.manifest.schemaVersion),
    "corpus-schema-version": String(build.manifest.corpusSchemaVersion),
    "corpus-version": build.manifest.corpusVersion,
    encoding: build.manifest.encoding,
    compression: build.manifest.compression,
    "media-type": build.manifest.mediaType,
    "content-type": build.manifest.contentType,
    charset: build.manifest.charset,
    "compressed-bytes": String(build.manifest.compressedBytes),
    "uncompressed-bytes": String(build.manifest.uncompressedBytes),
    "compressed-sha256": build.manifest.compressedSha256,
    "uncompressed-sha256": build.manifest.uncompressedSha256,
    "delivery-packing": build.manifest.deliveryPacking
    , "shards": build.manifest.shards ? JSON.stringify(build.manifest.shards) : undefined
    , "full-uncompressed-sha256": build.manifest.fullUncompressedSha256
  }).filter(([, value]) => value !== undefined && value !== "undefined"));
  const embeddedElement = (value, attributes = {}) => {
    const element = overrides.scriptTextOnly
      ? { text: value, textContent: "", innerHTML: "" }
      : { text: value, textContent: value, innerHTML: value };
    element.getAttribute = name => Object.hasOwn(attributes, name.replace(/^data-/, "")) ? attributes[name.replace(/^data-/, "")] : null;
    return element;
  };
  const elements = {
    inaSearchBuildData: embeddedElement(JSON.stringify(build.build)),
    inaSearchCorpusManifest: embeddedElement(overrides.manifestTextUnreadable ? "" : JSON.stringify(overrides.manifest || build.manifest)),
    inaSearchCorpusData: embeddedElement(overrides.payload !== undefined ? overrides.payload : build.payload, manifestAttributes),
    inaSearchProfileData: embeddedElement(JSON.stringify(build.profile))
  };
  for (const [id] of (build.manifest.shards || []).entries()) elements[`inaSearchCorpusShard${id}`] = embeddedElement(scriptBody(build.releaseHtml, `inaSearchCorpusShard${id}`));
  const documentElement = { dataset: {} };
  const context = {
    window: {},
    document: { documentElement, readyState: "complete", getElementById: id => elements[id] },
    localStorage: { getItem: key => key === "ina-search-theme" ? (overrides.mirroredTheme || null) : null },
    DecompressionStream: overrides.missingDecompressionStream ? undefined : globalThis.DecompressionStream,
    Blob: globalThis.Blob,
    Response: globalThis.Response,
    TextDecoder: globalThis.TextDecoder,
    TextEncoder: globalThis.TextEncoder,
    Uint8Array,
    URLSearchParams,
    setTimeout,
    atob: globalThis.atob,
    crypto: globalThis.crypto,
    INASearchCfrHierarchy: require("../src/INASearch-CFR-Hierarchy")
  };
  context.window = context;
  vm.createContext(context);
  new vm.Script(runtime("inaSearchStorageRuntime"), { filename: `${build.fileName}:storage` }).runInContext(context);
  new vm.Script(runtime("inaSearchCorpusPackingRuntime"), { filename: `${build.fileName}:corpus-packing` }).runInContext(context);
  new vm.Script(runtime("inaSearchCorpusShardsRuntime"), { filename: `${build.fileName}:corpus-shards` }).runInContext(context);
  new vm.Script(runtime("inaSearchBrotliRuntime"), { filename: `${build.fileName}:brotli` }).runInContext(context);
  new vm.Script(runtime("inaSearchStartupRuntime"), { filename: `${build.fileName}:startup` }).runInContext(context);
  new vm.Script(runtime("inaSearchEmbeddedReferencesRuntime"), { filename: `${build.fileName}:embedded-references` }).runInContext(context);
  new vm.Script(runtime("inaSearchLegalReferencesRuntime"), { filename: `${build.fileName}:legal-references` }).runInContext(context);
  const bootstrap = scriptEntries.find(entry => !entry.id && entry.source.includes("INA_SEARCH_CORPUS_READY"));
  assert(bootstrap, `${build.fileName}: missing corpus bootstrap`);
  new vm.Script(bootstrap.source, { filename: `${build.fileName}:bootstrap` }).runInContext(context);
  const openingCorpus = await context.INA_SEARCH_CORPUS_READY;
  context.INA_SEARCH_CONTINUE_LOADING?.();
  const corpus = openingCorpus && await context.INA_SEARCH_CORPUS_COMPLETE;
  return { corpus, profile: context.INA_SEARCH_PROFILE, errors: context.INA_SEARCH_LOAD_ERRORS, initialTheme: documentElement.dataset.theme };
}

function replaceProfileOnly(html, profile) {
  const start = "<!-- INA_SEARCH_PROFILE_DATA_START -->";
  const end = "<!-- INA_SEARCH_PROFILE_DATA_END -->";
  const safe = JSON.stringify(profile, null, 2)
    .replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
  return html.replace(
    new RegExp(`${start}[\\s\\S]*?${end}`),
    `${start}\n  <script id="inaSearchProfileData" type="application/json">${safe}</script>\n  ${end}`
  );
}

function statuteTestContext(source, context = {}) {
  const runtime = { INASearchStatuteStatus: statuteStatusRules, ...context };
  const sections = [...(context.corpus?.title8?.sections || []), ...(context.corpus?.referencedUsc?.titles || []).flatMap(title => title.sections || [])];
  runtime.allUscSections ||= sections.length ? sections : [...new Set(context.sectionMap?.values() || [])];
  runtime.uscSectionById ||= new Map(runtime.allUscSections.map(section => [section.id, section]));
  runtime.corpus ||= { title8: { sections: runtime.allUscSections.filter(section => Number(section.title || 8) === 8) } };
  const names = ["normCitationPart", "uscSection", "uscMapping", "uscBase", "parseUscCitation"].filter(name => !runtime[name]);
  vm.runInNewContext(names.map(name => require("./test-function-source")(source, name)).join("\n"), runtime);
  return runtime;
}

function extractedFunction(source, name, _nextName, context = {}) {
  const functionSource = require("./test-function-source")(source, name);
  const sandbox = { JSON, String, INA_SEARCH_OCCURRENCE: require("../src/INASearch-Occurrence"), INA_SEARCH_COMMAND: searchCommandRuntime, INASearchCfrHierarchy: require("../src/INASearch-CFR-Hierarchy"), ...statuteTestContext(source, context) };
  if (context.corpus) {
    sandbox.allUscSections ||= [...(context.corpus.title8?.sections || []), ...(context.corpus.referencedUsc?.titles || []).flatMap(title => title.sections || [])];
    sandbox.uscSectionById ||= new Map(sandbox.allUscSections.map(section => [section.id, section]));
  }
  sandbox.inaMap ||= new Map((context.corpus?.inaCrosswalk || []).map(row => [sandbox.normCitationPart(row.inaSection), row]));
  if (!sandbox.uscToIna) {
    sandbox.uscToIna = new Map();
    for (const row of context.corpus?.inaCrosswalk || []) if (row.uscSection && !sandbox.uscToIna.has(sandbox.normCitationPart(row.uscSection))) sandbox.uscToIna.set(sandbox.normCitationPart(row.uscSection), row);
  }
  if (context.globalThis) sandbox.globalThis = { INA_SEARCH_OCCURRENCE: require("../src/INASearch-Occurrence"), INASearchStatuteStatus: statuteStatusRules, INA_SEARCH_COMMAND: searchCommandRuntime, ...context.globalThis };
  const dependencies = ["uscSection", "uscMapping", "uscBase", "canonicalPath", "cfrWrittenInaCitation", ...(name === "parseCitation" ? ["parseUscCitation"] : [])].filter(helper => helper !== name && !sandbox[helper]);
  const declarations = dependencies.map(helper => require("./test-function-source")(source, helper)).join("\n");
  return vm.runInNewContext(`${declarations}\n(${functionSource})`, sandbox);
}

function authorityHierarchyFunctions(source, context = {}) {
  const start = source.indexOf("    const authorityHierarchyNodes = new Map();");
  const end = source.indexOf("\n    const knownInaCitationPaths =", start);
  assert(start >= 0 && end > start, "Could not extract the normalized authority hierarchy builder.");
  const declarations = ["uscBase", "addReferencedUscHierarchy"].map(name => require("./test-function-source")(source, name)).join("\n") + "\n" + source.slice(start, end);
  return vm.runInNewContext(`${declarations}\n({ authorityHierarchyNodes, hierarchyLeafByReader, cfrPartHierarchyNode, hierarchyUnitKind, hierarchyNodeId })`, {
    Array,
    Boolean,
    Map,
    Number,
    Set,
    String,
    URL,
    encodeURIComponent,
    ...statuteTestContext(source, context)
  });
}

function hierarchyParsingFunctions(source, context = {}) {
  const start = source.indexOf("    function hierarchyNodeAncestors(");
  const end = source.indexOf("\n\n    function parseIna(", start);
  assert(start >= 0 && end > start, "Could not extract hierarchy citation parsing.");
  const declarations = source.slice(start, end);
  return vm.runInNewContext(`${declarations}\n({ hierarchyNodeAncestors, hierarchyNodeCitation, hierarchyBrowseResult, hierarchyDescendants, hierarchyResultForUnits, namedHierarchyUnits, parseUscHierarchy, parseCfrHierarchy })`, {
    Array,
    Boolean,
    Map,
    Number,
    String,
    ...statuteTestContext(source, context)
  });
}

function tipByIdFromSource(source) {
  const start = source.indexOf("    const TIP_CATEGORIES = Object.freeze([");
  const end = source.indexOf("\n    const TIP_BY_ID", start);
  assert(start >= 0 && end > start, "Could not extract the About tip catalog.");
  const ids = [...source.slice(start, end).matchAll(/\[\s*(\d+),\s*"/g)].map(match => Number(match[1]));
  return new Map(ids.map(id => [id, { id }]));
}

function profileMigrationFunctions(source) {
  const start = source.indexOf("    function normalizedStoredAssociation(");
  const end = source.indexOf("\n\n    const cachedVaultValid =", start);
  assert(start >= 0 && end > start, "Could not extract the profile normalization functions.");
  const declarations = source.slice(start, end);
  const normalizeThemePreference = extractedFunction(source, "normalizeThemePreference", "systemThemePreference");
  const defaultReadingOffsetPercent = 3;
  const normalizeReadingOffsetPercent = value => {
    if (value === null || value === undefined || String(value).trim() === "") return defaultReadingOffsetPercent;
    const number = Number(value);
    return Number.isFinite(number) ? Math.max(0, Math.min(100, Math.round(number))) : defaultReadingOffsetPercent;
  };
  return vm.runInNewContext(`${declarations}\n({ isValidProfile, normalizeProfile })`, {
    Array,
    Date,
    JSON,
    Map,
    Number,
    Set,
    String,
    TIP_BY_ID: tipByIdFromSource(source),
    DEFAULT_STARTUP_QUERY: "",
    DEFAULT_READING_OFFSET_PERCENT: defaultReadingOffsetPercent,
    STATUTE_NAVIGATION_DEPTHS: ["Section", "Subsection", "Paragraph", "Subparagraph", "Clause", "Subclause", "Item", "Subitem", "Subsubitem"],
    CFR_NAVIGATION_DEPTHS: ["Section", "Paragraph", "Paragraph level 2", "Paragraph level 3", "Paragraph level 4", "Paragraph level 5", "Paragraph level 6"],
    corpus: null,
    makeId: () => "synthetic-default-id",
    normalizeReadingOffsetPercent,
    normalizeThemePreference,
    structuredCloneSafe: value => JSON.parse(JSON.stringify(value)),
    globalThis: { INA_SEARCH_ANNOTATIONS: annotations, INA_SEARCH_COMMAND: require("../src/INASearch-Command") }
  });
}

function tipProgressFunctions(source) {
  const start = source.indexOf("    function normalizeTipProgress(");
  const end = source.indexOf("\n\n    const defaultProfile", start);
  assert(start >= 0 && end > start, "Could not extract tutorial progress normalization.");
  const declarations = source.slice(start, end);
  return vm.runInNewContext(`${declarations}\n({ normalizeTipProgress, mergeTipProgress })`, {
    Array,
    Date,
    JSON,
    Map,
    Number,
    Object,
    Set,
    String,
    TIP_BY_ID: tipByIdFromSource(source),
    structuredCloneSafe: value => JSON.parse(JSON.stringify(value))
  });
}

function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

function statutoryNode(corpus, sectionNumber, pathParts) {
  const section = corpus.title8.sections.find(item => String(item.section) === String(sectionNumber));
  assert(section, `Missing 8 U.S.C. ${sectionNumber}.`);
  let nodes = section.body || [];
  let node = null;
  for (const part of pathParts) {
    node = nodes.find(item => String(item.label) === String(part));
    assert(node, `Missing 8 U.S.C. ${sectionNumber}${pathParts.map(value => `(${value})`).join("")}.`);
    nodes = node.children || [];
  }
  return node;
}

function statuteNavigationFunctions(source, context = {}) {
  const start = source.indexOf("    function statuteNodeAtPath(");
  const end = source.indexOf("\n\n    function renderStatute(", start);
  assert(start >= 0 && end > start, "Could not extract the statute navigation functions.");
  const declarations = source.slice(start, end);
  return vm.runInNewContext(`${declarations}\n({ statuteNodeAtPath, statuteSiblingNodes, statutePathLevelLabel, statuteNavigationSegments, statuteChildNavigationSegment })`, {
    navigationTitleCase: extractedFunction(source, "navigationTitleCase", "statuteStatus"),
    Array,
    Boolean,
    JSON,
    Map,
    Math,
    String,
    ...statuteTestContext(source, context)
  });
}

function statuteHistoryFunctions(source, context = {}) {
  const start = source.indexOf("    function normalizedStatuteHistoryLocation(");
  const end = source.indexOf("\n\n    function normalizedSearchText(", start);
  assert(start >= 0 && end > start, "Could not extract the statute history functions.");
  const previewScrollStart = source.indexOf("    function copyPreviewReadingScrollTop(");
  const previewScrollEnd = source.indexOf("\n\n    function bindCopyActionPreview(", previewScrollStart);
  assert(previewScrollStart >= 0 && previewScrollEnd > previewScrollStart, "Could not extract copy-preview reading position.");
  const declarations = source.slice(start, end) + "\n" + source.slice(previewScrollStart, previewScrollEnd);
  const navigationQuery = context.applyNavigationQuery || ((query, displayQuery) => context.applySearchQuery?.(query, false, displayQuery));
  return vm.runInNewContext(`${declarations}\n({ normalizedStatuteHistoryLocation, sameStatuteHistoryLocation, pushStatuteHistoryLocation, activateNavigationLocation, recordExplicitStatuteMove, navigateToStatuteLocation, navigateToStatuteCitation, navigateToLocalLegalReference, navigateStatuteHistory, openCfrLocation, navigateToCfrLocation, navigateToCfrCitation })`, {
    Array,
    Boolean,
    CFR_NAVIGATION_DEPTHS: ["Section", "Paragraph", "Paragraph level 2", "Paragraph level 3", "Paragraph level 4", "Paragraph level 5", "Paragraph level 6"],
    JSON,
    Map,
    Math,
    Number,
    profile: { preferences: { navigationUpdatesSearch: true, statuteNavigationDepth: 8, cfrNavigationDepth: 6 } },
    STATUTE_NAVIGATION_DEPTHS: ["Section", "Subsection", "Paragraph", "Subparagraph", "Clause", "Subclause", "Item", "Subitem", "Subsubitem"],
    String,
    applyNavigationQuery: navigationQuery,
    mainLiveReturnLocation: () => null,
    syncMainReaderToolbar: () => {},
    syncStatuteNavigationOffset: () => {},
    scrollToRenderedStatuteTarget: () => { if (context.window) context.window.scrollY = 0; },
    scrollToRenderedCfrTarget: () => { if (context.window) context.window.scrollY = 0; },
    clearTimeout: () => {},
    ...statuteTestContext(source, context)
  });
}

function compactCitationPathFunctions(source, context = {}) {
  const start = source.indexOf("    const compactStatutePathIndexes = new Map();");
  const end = source.indexOf("\n\n    function structuredCloneSafe(", start);
  assert(start >= 0 && end > start, "Could not extract the compact citation-path resolver.");
  const declarations = source.slice(start, end) + "\n" + require("./test-function-source")(source, "compactCfrPathIndex");
  return vm.runInNewContext(`${declarations}\n({ compactCfrPathIndex, commonCompactCandidatePrefixLength, romanNumeralValue, statutePathDescriptor, compactStatutePathIndex, romanCaseMatches, compareCompactCitationPaths, citationAmbiguityRange, citationWithStatuteInterpretation, resolveIndexedCompactStatutePath })`, {
    INA_SEARCH_COMMAND: searchCommandRuntime,
    INASearchCfrHierarchy: require("../src/INASearch-CFR-Hierarchy"),
    Array,
    Map,
    Math,
    Number,
    String,
    ...statuteTestContext(source, context)
  });
}

function searchScopeParsingFunctions(source, context = {}) {
  const start = source.indexOf("    function searchScopeDescriptor(");
  const end = source.indexOf("\n\n    function mappedUscResultForIna(", start);
  assert(start >= 0 && end > start, "Could not extract the citation-scope parser.");
  const declarations = source.slice(start, end);
  return vm.runInNewContext(`${declarations}\n({ searchScopeDescriptor, inferredSearchScopeEndpoint, searchScopeRange, parseSearchScope })`, {
    INA_SEARCH_COMMAND: searchCommandRuntime,
    Map,
    Number,
    Set,
    String,
    ...statuteTestContext(source, context)
  });
}

async function main() {
  for (const [fileName, completionText] of [
    ["test-compact-shell.js", "PASS shell compaction"],
    ["test-about.js", "PASS FAQ compilation"],
    ["test-search-groups.js", "PASS search groups"],
    ["test-saved-excerpts.js", "PASS saved excerpts"],
    ["test-historical-ina.js", "PASS historical INA"],
    ["test-historical-usc.js", "Historical USC transform tests passed"],
    ["test-statute-status-ui.js", "PASS statute status UI"],
    ["test-historical-edition-references.js", "PASS historical edition reference safeguard"],
    ["test-historical-reference-stability.js", "PASS historical reference stability"],
    ["test-historical-run-in-paths.js", "PASS historical run-in paths"],
    ["test-historical-section-identifiers.js", "PASS historical section identifiers"],
    ["test-flat-statute-reference-preview.js", "PASS flat statute reference previews"],
    ["test-act-authority-boundaries.js", "PASS Act authority boundaries"],
    ["test-reference-authorities.js", "PASS authority regressions"],
    ["test-reference-diff.js", "PASS complete reference diff"],
    ["test-reference-source-guards.js", "PASS exact-source reference guards"],
    ["test-read-build-corpus.js", "PASS standalone corpus reader"],
    ["test-corpus-string-delivery.js", "PASS lossless corpus string delivery"],
    ["test-startup.js", "PASS staged startup"],
    ["test-profile-saving.js", "# fail 0"],
    ["test-annotations.js", "PASS annotations"],
    ["test-note-banners.js", "PASS note banners"],
    ["test-search-worker.js", "Search worker cache tests passed"],
    ["test-corpus-delivery.js", "PASS corpus delivery"],
    ["test-brotli-security.js", "# fail 0"],
    ["test-corpus-security.js", "# fail 0"],
    ["test-delivery-projection.js", "PASS delivery projection"],
    ["test-referenced-usc-cache.js", "PASS referenced USC cache"],
    ["test-referenced-usc-links.js", "PASS cross-title USC link resolution"],
    ["test-usc-hierarchy-references.js", "PASS USC hierarchy link labels and table-of-contents navigation"],
    ["test-referenced-usc-reader.js", "PASS cross-title USC citation reader"],
    ["test-referenced-usc-search.js", "Referenced USC search"],
    ["test-command-language.js", "PASS command language"],
    ["test-mixed-citations.js", "PASS mixed citations"],
    ["test-query-scopes.js", "PASS structured scopes"],
    ["test-query-performance.js", "PASS structured search performance"],
    ["test-workspace.js", "Workspace compositor tests passed."],
    ["test-cfr-subject-groups.js", "PASS CFR subject headings"],
    ["test-insertions.js", "Inserted-reference state tests passed."],
    ["test-copy-format.js", "PASS explicit copy formatting"],
    ["test-share-links.js", "# fail 0"],
    ["test-search-expression-integration.js", "# fail 0"],
    ["test-search-expression.js", "PASS nested expression semantics"],
    ["test-legal-print.js", "PASS legal printing"],
    ["test-reader-citations.js", "PASS reader print target"],
    ["test-reader-action-binding.js", "PASS reader action binding"],
    ["test-reader-anchors.js", "PASS reader anchors"],
    ["test-reader-render-performance.js", "PASS reader rendering"],
    ["test-viewer-output.js", "PASS viewer output"],
    ["test-viewer-references.js", "PASS CFR previews"],
    ["test-usc-source-order.js", "PASS USC reading order"],
    ["test-uslm-rendering.js", "PASS USLM rendering"],
    ["test-uslm-converted-presentation.js", "PASS converted USLM presentation"],
    ["test-uslm-layout-runtime.js", "PASS USLM layout runtime"],
    ["test-uslm-quoted-references.js", "PASS original USLM references"],
    ["test-uslm-hierarchy-ui.js", "PASS USLM hierarchy UI"],
    ["test-uslm-delivery.js", "PASS USLM delivery"],
    ["test-ina-display.js", "PASS reviewed historical locators"],
    ["test-search-reference-display.js", "PASS search reference refresh"],
    ["test-occurrence-search.js", "Occurrence search tests passed."],
    ["test-viewer-overhaul.js", "Viewer overhaul tests passed."],
    ["test-accessible-controls.js", "# fail 0"],
    ["test-cfr-update-status.js", "# fail 0"],
    ["test-cfr-updater.js", "# fail 0"],
    ["test-cfr-xml.js", "# fail 0"],
    ["test-cfr-reconciled-fixtures.js", "PASS CFR captured-source reconciliation"],
    ["test-full-reset.js", "# fail 0"],
    ["test-reader-display-options.js", "PASS reader display options"],
    ["test-footnote-layout.js", "Footnote layout, structural bindings, and reference visibility checks passed."],
    ["test-statute-notes.js", "Statute note navigation checks passed."],
    ["test-navigation-title-case.js", "Navigation title-case tests passed."]
  ]) {
    const verification = spawnSync(process.execPath, [path.join(root, "tools", fileName)], { cwd: root, encoding: "utf8" });
    assert.strictEqual(verification.status, 0, verification.stderr || verification.stdout || `${fileName} failed.`);
    assert(verification.stdout.includes(completionText), `${fileName} did not report completion.`);
  }
  const referencedUscDataVerification = spawnSync("python3", [path.join(root, "tools", "test-referenced-usc.py")], { cwd: root, encoding: "utf8" });
  assert.strictEqual(referencedUscDataVerification.status, 0, referencedUscDataVerification.stderr || referencedUscDataVerification.stdout || "Referenced USC source-data checks failed.");
  const uslmOrderVerification = spawnSync("python3", ["-B", path.join(root, "tools", "test-title8-update.py"), "ImportTests"], { cwd: root, encoding: "utf8" });
  assert.strictEqual(uslmOrderVerification.status, 0, uslmOrderVerification.stderr || "Original USLM import checks failed.");
  for (const fileName of ["test-cfr-corpus-fetch.py", "test-uslm-presentation.py", "uslm-presentation-oracle.py", "test-uslm-hierarchy-notes.py"]) {
    const verification = spawnSync("python3", ["-B", path.join(root, "tools", fileName)], { cwd: root, encoding: "utf8" });
    assert.strictEqual(verification.status, 0, verification.stderr || verification.stdout || `${fileName} failed.`);
  }
  const noteStructureVerification = spawnSync("python3", [path.join(root, "tools", "test-statute-notes.py")], { cwd: root, encoding: "utf8" });
  assert.strictEqual(noteStructureVerification.status, 0, noteStructureVerification.stderr || "House note structure checks failed.");
  let sourceEvidenceBindings;
  const fullSource = sourceCorpus({ beforeReferencePacking: corpus => { sourceEvidenceBindings = referenceEvidenceBindings(corpus); } });
  let repeatedLegalCorpus = sourceCorpus();
  assert.deepStrictEqual(repeatedLegalCorpus.legalReferenceAudit, fullSource.legalReferenceAudit, "Two corpus-generator runs produced different embedded-reference audits.");
  assert.deepStrictEqual(repeatedLegalCorpus.legalReferenceEvidence, fullSource.legalReferenceEvidence, "Two corpus-generator runs produced different embedded-reference evidence.");
  repeatedLegalCorpus = null;
  const rawDefinitionSource = sourceDefinitions();
  const blankProfile = sourceProfile();
  const full = readBuild("INASearch.html");
  const uncompressed = readBuild("INASearch-Uncompressed.html");

  const legalSourceManifest = JSON.parse(fs.readFileSync(path.join(root, "sources", "legal", "source-manifest.json"), "utf8"));
  assert.strictEqual(legalSourceManifest.schemaVersion, 1, "Unexpected legal-source manifest schema.");
  assert.strictEqual(legalSourceManifest.sources.length, 3, "The legal-source manifest does not preserve all three independent source roles.");
  for (const source of legalSourceManifest.sources) for (const artifact of source.artifacts) {
    const artifactBytes = fs.readFileSync(path.join(root, artifact.path));
    assert.strictEqual(artifactBytes.byteLength, artifact.bytes, `${artifact.id}: source byte count changed.`);
    assert.strictEqual(sha256(artifactBytes), artifact.sha256, `${artifact.id}: source SHA-256 changed.`);
  }
  const sourceVerification = spawnSync("python3", [path.join(root, "tools", "capture-legal-sources.py"), "verify"], { cwd: root, encoding: "utf8" });
  assert.strictEqual(sourceVerification.status, 0, sourceVerification.stderr || sourceVerification.stdout);
  const crosswalkVerification = spawnSync("python3", [path.join(root, "tools", "generate-ina-crosswalk.py")], { cwd: root, encoding: "utf8" });
  assert.strictEqual(crosswalkVerification.status, 0, crosswalkVerification.stderr || crosswalkVerification.stdout);

  const crosswalkAudit = JSON.parse(fs.readFileSync(path.join(root, "sources", "legal", "ina-crosswalk-audit.json"), "utf8"));
  assert.strictEqual(crosswalkAudit.crosswalkRows, 183, "Unexpected audited INA crosswalk row count.");
  assert.deepStrictEqual(crosswalkAudit.counts, {
    "govinfo-direct-mapping": 161,
    "govinfo-repealed-toc-house-codification": 10,
    "govinfo-direct-malformed-source-normalized": 1,
    "house-former-section-codification": 3,
    "govinfo-direct-dash-normalized": 1,
    "govinfo-no-equivalent": 3,
    "govinfo-note-mapping": 4
  }, "The independently audited INA crosswalk outcome inventory changed.");
  const crosswalkAuditRows = new Map(crosswalkAudit.rows.map(row => [row.inaSection, row]));
  assert.strictEqual(crosswalkAuditRows.size, fullSource.inaCrosswalk.length, "The embedded crosswalk and audit do not have the same row inventory.");
  for (const row of fullSource.inaCrosswalk) {
    const auditRow = crosswalkAuditRows.get(row.inaSection);
    assert(auditRow, `INA ${row.inaSection}: missing independent crosswalk audit row.`);
    assert.strictEqual(auditRow.localSection || "", (row.originalCrosswalk?.localSection ?? row.localSection) || "", `INA ${row.inaSection}: embedded local target differs from the audit.`);
  }
  const expectedCrosswalkAliases = { "329A": "1440–1", "352": "1484", "353": "1485", "354": "1486", "355": "1487", "401": "1106" };
  for (const [inaSection, localSection] of Object.entries(expectedCrosswalkAliases)) {
    const row = fullSource.inaCrosswalk.find(candidate => candidate.inaSection === inaSection);
    assert.strictEqual(row?.localSection, localSection, `INA ${inaSection}: House range/dash local target was not preserved.`);
    assert(fullSource.title8.sections.some(section => section.section === localSection), `INA ${inaSection}: local crosswalk target ${localSection} is absent from the corpus.`);
  }

  const cfrScopePolicyPath = path.join(root, "sources", "legal", "cfr-scope-policy.json");
  const cfrScopePolicyBytes = fs.readFileSync(cfrScopePolicyPath);
  const cfrScopePolicy = JSON.parse(cfrScopePolicyBytes);
  assert.strictEqual(fullSource.cfr.scopePolicy.sha256, sha256(cfrScopePolicyBytes), "The CFR corpus was not generated from the committed reviewed scope policy.");
  assert.strictEqual(fullSource.cfr.scopePolicy.reviewedAt, cfrScopePolicy.reviewedAt, "The CFR corpus and scope policy have different review dates.");
  assert.deepStrictEqual(fullSource.cfr.scopePolicy.limitations, cfrScopePolicy.limitations, "The CFR policy limitations were not carried into the corpus provenance.");
  const cfrStructureAudit = JSON.parse(fs.readFileSync(path.join(root, "sources", "legal", "cfr-structure-audit.json"), "utf8"));
  assert.strictEqual(cfrStructureAudit.summary.result, "pass", "The independent CFR structure audit did not pass.");
  assert.strictEqual(cfrStructureAudit.summary.currentStructureMismatchCount, 0, "The generated CFR corpus disagrees with captured eCFR structure.");
  assert.strictEqual(cfrStructureAudit.summary.currentBoundaryMismatchCount, 0, "Generated CFR block boundaries disagree with official eCFR paragraph boundaries.");
  assert.strictEqual(cfrStructureAudit.summary.rendererAddressGroupCount, 30317, "Unexpected official eCFR addressable-line inventory.");
  assert.strictEqual(cfrStructureAudit.summary.currentContextMismatchCount, 0, "Renderer-contained CFR prose lost its official parent context.");
  assert.strictEqual(cfrStructureAudit.summary.failureCount, 0, "The independent CFR structure audit retained failures.");
  assert.strictEqual(cfrStructureAudit.summary.baselineStructureMismatchCount, 1451, "The documented pre-fix CFR mismatch inventory changed.");
  assert(cfrStructureAudit.baselineStructureMismatches.some(item => item.id === "8:204.2" && item.differences.some(difference => difference.actual === "(h)(2)(i)")), "The audit no longer records the reported false 8 CFR 204.2(h)(2)(i) hierarchy.");
  assert.strictEqual(cfrStructureAudit.inputs.corpus.sha256, sha256(fs.readFileSync(path.join(root, "src", "INASearch-CFR.js"))), "The CFR structure audit is not bound to the committed generated corpus.");

  assert.strictEqual(blankProfile.schemaVersion, 5, "Blank profiles must use saved-data schema v5.");
  assert.strictEqual(Object.hasOwn(blankProfile, "courseStructure"), false, "Blank profiles must not retain the retired course structure.");
  assert.deepStrictEqual(blankProfile.tipProgress, { schemaVersion: 1, currentTipId: null, lastAdvancedLocalDate: null, dismissedLocalDate: null }, "Blank profiles must include empty daily-tip progress.");
  assert.strictEqual(blankProfile.preferences.theme, "light", "Blank profiles must start in the Day theme.");
  assert.strictEqual(blankProfile.preferences.showDetailedStatus, false, "Blank profiles must hide detailed top-bar status by default.");
  assert.strictEqual(Object.hasOwn(blankProfile.preferences, "hideUpdateStatus"), false, "Blank profiles retained the superseded update-status flag.");
  assert.strictEqual(Object.hasOwn(blankProfile.preferences, "hideSaveStatus"), false, "Blank profiles retained the superseded save-status flag.");
  assert.strictEqual(blankProfile.preferences.hideTopThemeControls, false, "Blank profiles must show top-bar theme controls by default.");
  assert.strictEqual(Object.hasOwn(blankProfile.preferences, "hideQuickStartPrompt"), false, "Blank profiles retained the retired Quick Start prompt preference.");
  assert.strictEqual(blankProfile.preferences.hideLocalShareWarning, false, "Blank profiles must show local-link warnings by default.");
  assert.strictEqual(blankProfile.preferences.splitAuthoritySearchPanes, false, "Blank profiles must default search results to one combined authority stream.");
  assert.strictEqual(Object.hasOwn(blankProfile.preferences, "resultFilter"), false, "Blank profiles retained the retired result-filter preference.");
  assert.strictEqual(Object.hasOwn(blankProfile.preferences, "compactResults"), false, "Blank profiles retained the retired compact-results preference.");
  assert.strictEqual(blankProfile.preferences.statutoryLinkCitationSystem, "view", "Blank profiles must default citation conversion to Follow View Setting.");
  assert.strictEqual(blankProfile.preferences.highlightInaCitationLinks, false, "Blank profiles must use standard blue styling for INA-format statutory links.");
  assert.strictEqual(blankProfile.preferences.noteDisplayPosition, undefined, "Blank profiles must not revive the retired placement preference.");
  assert.strictEqual(blankProfile.preferences.notesUseHandwrittenFont, false, "Blank profiles must use rule-text typography for notes by default.");
  assert.strictEqual(Object.hasOwn(blankProfile.preferences, "lastNoteColor"), false, "Blank profiles retained the obsolete note-color preference.");
  assert.strictEqual(Object.hasOwn(blankProfile.preferences, "notesUseRuleFont"), false, "Blank profiles retained the inverse note-font preference.");
  assert.strictEqual(blankProfile.preferences.pageViewOffsetPercent, 3, "Blank profiles must default both reading offsets to three percent.");
  assert.strictEqual(blankProfile.preferences.mainNavigatorCollapsed, false, "The main navigator starts expanded.");
  assert.strictEqual(blankProfile.preferences.showCfrChapterSubchapterInSearchHierarchy, false, "Blank profiles must omit CFR chapters and subchapters from search-result hierarchies by default.");
  assert.strictEqual(blankProfile.preferences.highlightDefinedTerms, false, "Blank profiles must disable experimental defined-term highlighting by default.");
  assert.strictEqual(blankProfile.preferences.automaticCfrUpdates, false, "Blank profiles must keep automatic CFR updates off by default.");
  assert.strictEqual(blankProfile.preferences.backupReminder, "weekly", "Blank profiles must enable weekly filesystem-backup reminders by default.");
  assert.strictEqual(blankProfile.preferences.defaultStartupQuery, "", "Blank profiles must open without a startup citation by default.");
  assert.strictEqual(fs.existsSync(path.join(root, "INASearch-no-USC.html")), false, "The retired no-USC build still exists.");
  assert.strictEqual(fs.existsSync(path.join(root, "INASearch-AU.html")), false, "The retired all-unlocked build still exists.");
  assert.strictEqual(fs.existsSync(path.join(root, "INASearch-AU-Uncompressed.html")), false, "The retired all-unlocked uncompressed build still exists.");
  for (const retiredSource of ["INASearch-Visa-Tables.js", "INASearch-Form-Questions.js"]) assert.strictEqual(fs.existsSync(path.join(root, "src", retiredSource)), false, `${retiredSource} still exists.`);
  assert.strictEqual(fs.existsSync(path.join(root, "tools", "generate-visa-tables.js")), false, "The retired classification-table generator still exists.");

  // Individual former Title 8 sections now include their sourced text and
  // provenance. Retain a bounded delivery budget for the expanded corpus.
  assert(full.bytes <= 10_000_000, "INASearch.html exceeds 10 MB acceptance limit.");
  // Current USLM presentation metadata and the refreshed policy catalog expand
  // the plain-JSON corpus. Keep a bounded budget and the compressed limit above.
  assert(uncompressed.bytes <= 45_000_000, "INASearch-Uncompressed.html exceeds 45 MB acceptance limit.");
  const retiredProfileFields = ["unlocks", "visaSummaryUnlocks", "visaChallengeLockouts", "visaFactUnlocks", "visaFactChallengeLockouts", "resourceUnlocks", "resourceChallengeLockouts"];
  for (const field of retiredProfileFields) assert.strictEqual(Object.hasOwn(blankProfile, field), false, `Blank profile still exports ${field}.`);
  for (const preference of ["quizCursorKey", "quizClassification"]) assert.strictEqual(Object.hasOwn(blankProfile.preferences, preference), false, `Blank profile still exports ${preference}.`);
  for (const build of [full, uncompressed]) {
    for (const fragment of ["visaCategories", "visaQuizGroups", "visaSummaryUnlocks", "visaFactUnlocks", "resourceUnlocks", "quizCursorKey", "quizClassification", "unlockGroupId", 'id="view-visas"', 'id="view-immigrants"', 'id="view-quiz"', "INASearch-AU", "INASearch-progress-"]) {
      assert.strictEqual(build.html.includes(fragment), false, `${build.fileName} contains retired implementation fragment ${fragment}.`);
    }
    for (const label of ["Import saved data", "Download JSON backup", "Saving &amp; data"]) assert(build.html.includes(label), `${build.fileName} is missing ${label}.`);
  }
  let persistenceRequests = 0;
  const storageContext = {
    globalThis: null, Blob, TextEncoder, TextDecoder, Uint8Array, crypto: globalThis.crypto,
    navigator: { storage: { persisted: async () => false, persist: async () => { persistenceRequests += 1; return true; } } }
  };
  storageContext.globalThis = storageContext;
  vm.createContext(storageContext);
  new vm.Script(scriptBody(full.html, "inaSearchStorageRuntime"), { filename: "inaSearchStorageRuntime" }).runInContext(storageContext);
  const cachedFixtureCorpus = { schemaVersion: full.corpus.schemaVersion, corpusVersion: full.corpus.corpusVersion, fixture: true };
  const cachedFixtureBytes = new TextEncoder().encode(JSON.stringify(cachedFixtureCorpus));
  const cachedFixtureRecord = {
    recordSchemaVersion: 2,
    storageFormat: "runtime-json",
    corpusSchemaVersion: cachedFixtureCorpus.schemaVersion,
    corpusVersion: cachedFixtureCorpus.corpusVersion,
    bytes: cachedFixtureBytes.byteLength,
    sha256: sha256(cachedFixtureBytes),
    payload: new Blob([cachedFixtureBytes], { type: "application/json" })
  };
  assert.deepStrictEqual(plain(await storageContext.INASearchStorage.decodeCorpusRecord(cachedFixtureRecord)), cachedFixtureCorpus, "A valid uncompressed IndexedDB corpus record did not round-trip.");
  await assert.rejects(() => storageContext.INASearchStorage.decodeCorpusRecord({ ...cachedFixtureRecord, sha256: "0".repeat(64) }), /integrity check/, "A corrupted IndexedDB corpus record passed its SHA-256 check.");
  assert.strictEqual(storageContext.INASearchStorage.DB_VERSION, 5, "Browser storage was not upgraded for persistent search indexes.");
  const cachedFixtureVault = { format: "INASearchData", schemaVersion: 1, vaultId: "vault-fixture-1234", revision: 3, updatedAt: "2026-08-25T00:00:00.000Z", application: "INASearch", profile: blankProfile };
  const cachedProfileBytes = new TextEncoder().encode(JSON.stringify(cachedFixtureVault));
  const cachedProfileRecord = {
    recordSchemaVersion: 1,
    storageFormat: "json",
    cacheRevision: 7,
    bytes: cachedProfileBytes.byteLength,
    sha256: sha256(cachedProfileBytes),
    fileSyncState: { status: "pending", vaultId: cachedFixtureVault.vaultId, vaultRevision: cachedFixtureVault.revision },
    payload: new Blob([cachedProfileBytes], { type: "application/json" })
  };
  assert.deepStrictEqual(plain(await storageContext.INASearchStorage.decodeProfileRecord(cachedProfileRecord)), cachedFixtureVault, "A valid browser profile record did not round-trip.");
  await assert.rejects(() => storageContext.INASearchStorage.decodeProfileRecord({ ...cachedProfileRecord, bytes: cachedProfileRecord.bytes + 1 }), /byte count/, "A truncated browser profile passed its integrity checks.");
  const invalidProfileBytes = new TextEncoder().encode(JSON.stringify({ ...cachedFixtureVault, profile: {} }));
  await assert.rejects(() => storageContext.INASearchStorage.decodeProfileRecord({ ...cachedProfileRecord, bytes: invalidProfileBytes.byteLength, sha256: sha256(invalidProfileBytes), payload: new Blob([invalidProfileBytes]) }), /payload is invalid/, "A browser vault with an invalid profile schema was accepted.");
  const stagedProfileRecord = await storageContext.INASearchStorage.profileRecord(cachedFixtureVault, { expectedRevision: 7, reason: "fixture", fileSyncState: { status: "current" } });
  assert.strictEqual(stagedProfileRecord.cacheRevision, 8, "A browser-profile save did not advance the expected cache revision.");
  assert.deepStrictEqual(plain(stagedProfileRecord.fileSyncState), { status: "current" }, "A browser-profile record lost its filesystem synchronization state.");
  assert.deepStrictEqual(plain(await storageContext.INASearchStorage.decodeProfileRecord(stagedProfileRecord)), cachedFixtureVault, "A staged browser profile did not verify before activation.");
  const storageRuntimeSource = scriptBody(full.html, "inaSearchStorageRuntime");
  for (const store of ["handles", "corpus", "metadata", "sources", "profiles", "search-indexes"]) assert(storageRuntimeSource.includes(`"${store}"`), `The IndexedDB v5 migration is missing the ${store} store.`);
  for (const method of ["loadStartupSnapshot", "loadSearchIndex", "saveSearchIndex", "removeStaleSearchIndexes"]) assert.strictEqual(typeof storageContext.INASearchStorage[method], "function", `Browser storage does not expose ${method}.`);
  assert.deepStrictEqual(plain(await storageContext.INASearchStorage.loadStartupSnapshot()), { available: false, corpus: null, profile: null, metadata: {}, errors: {} }, "Startup did not degrade cleanly when IndexedDB was unavailable.");
  await assert.rejects(() => storageContext.INASearchStorage.saveSearchIndex({ key: "fixture", recordSchemaVersion: 1, payload: { fragments: [], hierarchyNodes: [], citationSources: [] } }), /unavailable/, "An unavailable IndexedDB search-index write was reported as successful.");
  const workerRuntimeSource = scriptBody(full.html, "inaSearchSearchWorkerRuntime");
  new vm.Script(workerRuntimeSource, { filename: "inaSearchSearchWorkerRuntime" });
  for (const protocolType of ["projection-cache", "search-result", "page-result", "corpus-change"]) assert(workerRuntimeSource.includes(protocolType), `The embedded search worker is missing its ${protocolType} protocol.`);
  assert(full.html.includes("worker-src blob:") && full.html.includes('type="text/plain"'), "The standalone build cannot create its inert Blob search worker.");
  assert(full.html.includes('class="workspace authority-browse boot-workspace"') && full.html.includes('class="boot-title-list"'), "The initial HTML does not contain the modern INA title-list loading shell.");
  for (const mark of ["boot-shell", "storage-snapshot", "corpus-ready", "projection-cache-hit", "projection-cache-miss", "projection-ready", "title-list-rendered", "first-search-completed"]) assert(full.html.includes(`"${mark}"`), `The standalone build is missing its ${mark} performance mark.`);
  assert(!full.html.includes("hydrateLegalReferences(corpus)"), "Boot still expands legal references across the whole corpus.");
  assert(!full.html.includes("setTimeout(buildIndex,0)"), "Boot still schedules the legacy general search index.");
  assert(!full.html.includes("renderSources(); renderCorpusAudit(); renderDefinitionFilterOptions(); renderDefinitions();"), "Boot still renders hidden secondary views before the INA title list.");
  assert(storageRuntimeSource.includes("actualRevision !== expectedRevision") && storageRuntimeSource.includes('conflictError.name = "ProfileConflictError"'), "Browser-profile writes do not enforce compare-and-swap conflicts.");
  const persistenceResult = plain(await storageContext.INASearchStorage.requestPersistentStorage());
  assert(!Number.isNaN(Date.parse(persistenceResult.checkedAt)), "The storage-persistence check did not record its time.");
  delete persistenceResult.checkedAt;
  assert.deepStrictEqual(persistenceResult, { supported: true, persisted: true, requested: true }, "The storage-persistence request did not report a granted persistent bucket.");
  assert.strictEqual(persistenceRequests, 1, "The storage-persistence fixture did not exercise the browser persistence request exactly once.");
  for (const retiredCorpusKey of ["visaCategories", "visaQuizGroups", "visaTables"]) assert.strictEqual(Object.hasOwn(full.corpus, retiredCorpusKey), false, `Corpus still contains ${retiredCorpusKey}.`);
  assert(!/id="tutorialMenuButton"/.test(full.html), "The retired top-bar tutorial launcher remains.");
  assert(/id="definedTermHighlightingToggle"/.test(full.html), "The defined-term highlighting setting is missing.");
  assert(full.html.includes("national or international acclaim") && full.html.includes("it is an adjective there"), "The defined-term warning does not explain the risk of a misleading match.");
  assert(/id="automaticCfrUpdatesToggle"[^>]*type="checkbox"[^>]*role="switch"/.test(full.html), "The automatic CFR update setting is missing.");
  assert(/id="automaticStatutoryNavigationSystemToggle"[^>]*type="checkbox"[^>]*role="switch"/.test(full.html), "The automatic INA/U.S.C. hierarchy setting is missing.");
  assert(/for="automaticStatutoryNavigationSystemToggle">\s*<span>[\s\S]*?<small>Off by default\. Keep the view you choose with the INA\/U\.S\.C\. button\. Turn this on to switch views automatically when you type an INA or U\.S\.C\. citation\.<\/small>/.test(full.html), "The automatic statute-hierarchy setting must explain its opt-in default and preserve the chosen view.");
  assert(!/id="navigationUpdatesSearchToggle"/.test(full.html), "The retired navigation-to-search synchronization setting remains visible.");
  assert(/id="scrollUpdatesSearchToggle"[^>]*type="checkbox"[^>]*role="switch"/.test(full.html), "The scroll-to-search synchronization setting is missing.");
  assert(/id="pageViewOffsetInput"[^>]*type="number"[^>]*min="0"[^>]*max="100"/.test(full.html), "The citation-jump percentage setting is missing or unbounded.");
  assert(!/id="(?:citationJumpOffsetInput|navigationTrackingOffsetInput)"/.test(full.html), "The retired offset controls must not remain visible.");
  assert(/id="animatedCitationJumpsToggle"[^>]*type="checkbox"[^>]*role="switch"/.test(full.html), "The animated citation-jump setting is missing.");
  assert(full.html.includes("Turn this off to move instantly to a requested citation without scrolling or sliding through the page."), "The citation-jump setting does not explain its immediate mode.");
  assert(/id="statuteSectionDisplaySelect"[\s\S]{0,500}<option value="hierarchy">Follow hierarchy button<\/option>[\s\S]{0,300}<option value="usc">U\.S\.C\.<\/option>[\s\S]{0,200}<option value="ina">INA<\/option>[\s\S]{0,200}<option value="both">Both<\/option>/.test(full.html), "The statute Section-display setting is missing one or more modes.");
  assert(/class="settings-info-button"[^>]*aria-describedby="automaticCfrUpdatesHelp"/.test(full.html), "The automatic CFR update setting is missing its compact information control.");
  assert(full.html.includes("Off by default") && full.html.includes("Turn this on") && full.html.includes("INASearch makes no network requests"), "The automatic CFR update information does not explain its opt-in, local-only default.");
  assert(!/id="tutorialHubModal"|id="tutorialStartPrompt"|class="tutorial-module-card"/.test(full.html), "A legacy tutorial hub or prompt remains in the application.");
  assert(!/\bsessionStorage\b/.test(full.html), "Tutorial progress must not rely on hidden session storage.");
  const localStorageCalls = [...full.html.matchAll(/localStorage\.(?:getItem|setItem)\([^)]*\)/g)].map(match => match[0]);
  assert.deepStrictEqual(localStorageCalls, ['localStorage.getItem("ina-search-theme")', 'localStorage.setItem(THEME_STORAGE_KEY, theme)'], "Browser-local metadata must be limited to the early-paint theme mirror.");
  const tipCatalogSource = full.html.slice(full.html.indexOf("const TIP_CATEGORIES"), full.html.indexOf("const TIP_BY_ID"));
  const tipCategoryIds = [...tipCatalogSource.matchAll(/(?:^|\n)\s*id:\s*"([^"]+)",\s*title:/g)].map(match => match[1]);
  assert.deepStrictEqual(tipCategoryIds, ["finding", "scoped-search", "common", "panes-history", "navigation", "reading", "definitions", "annotations", "saving"], "The About tip catalog is not grouped into the intended categories.");
  const tipIds = [...tipCatalogSource.matchAll(/\[\s*(\d+),\s*"/g)].map(match => Number(match[1]));
  assert.strictEqual(tipIds.length, 44, "The compiled intermediate and advanced tip catalog is incomplete.");
  assert.strictEqual(new Set(tipIds).size, tipIds.length, "The About tip catalog contains duplicate IDs.");
  const renderSourcesSource = full.html.slice(full.html.indexOf("function renderSources()"), full.html.indexOf("function cycleSearchSuggestion"));
  assert(renderSourcesSource.includes('id="aboutTipsCard"') && renderSourcesSource.includes("tipCatalogMarkup()"), "About does not retain the complete Tips card.");
  assert(!renderSourcesSource.includes("Official shortcuts"), "The retired Official shortcuts card remains on About.");
  assert(!renderSourcesSource.includes("cfrCard") && !renderSourcesSource.includes("Object.values(sources)") && !renderSourcesSource.includes("Automatic-update boundary"), "Retired CFR/source cards or the automatic-update boundary remain on About.");
  assert(!full.html.includes("Important boundaries"), "The retired Important boundaries section remains on About.");
  assert(full.html.includes("Dismiss for today") && full.html.includes("data-show-daily-tip"), "The daily-tip experience is incomplete.");
  assert(!full.html.includes("id=\"tutorialCoach\"") && !full.html.includes("data-tutorial-module"), "Retired tutorials remain in the application.");
  const settingsControlOrder = ["savingMenuEnableButton", "savingMenuImportButton", "resetSettingsButton", "resetEverythingButton"].map(id => full.html.indexOf(`id="${id}"`));
  assert(settingsControlOrder.every((position, index) => position >= 0 && (!index || position > settingsControlOrder[index - 1])), "Settings saving and reset controls are incomplete or out of order.");
  assert.strictEqual(full.build.variant, "standard");
  assert.strictEqual(full.build.hasLocalUscCache, true);
  assert.strictEqual(full.build.corpusCompression, "brotli");
  assert(full.bytes < 8_000_000, "The standalone release exceeds 8 MB.");
  assert(!full.corpus.legalReferenceEvidence && !full.corpus.legalReferenceAudit, "Build audits leaked into delivery.");
  assert.strictEqual(uncompressed.build.variant, "uncompressed");
  assert.strictEqual(uncompressed.build.hasLocalUscCache, true);
  assert.strictEqual(uncompressed.build.corpusCompression, "none");
  assert.strictEqual(uncompressed.manifest.encoding, "utf-8");
  assert.strictEqual(uncompressed.manifest.mediaType, "application/json");
  assert.strictEqual(Object.hasOwn(uncompressed.manifest, "compressedBytes"), false, "The uncompressed manifest advertises compressed bytes.");
  assert(/id="inaSearchCorpusData" type="application\/json"/.test(uncompressed.html), "The uncompressed corpus is not embedded as plain JSON.");
  assert.deepStrictEqual(full.profile, blankProfile);
  assert.deepStrictEqual(uncompressed.profile, blankProfile, "The uncompressed build must retain the standard unanswered profile.");
  assert.strictEqual(full.manifest.deliveryPacking, CORPUS_PACKING_FORMAT, "The standard build does not advertise its compact delivery format.");
  assert.strictEqual(Object.hasOwn(uncompressed.manifest, "deliveryPacking"), false, "The uncompressed build advertises compact delivery packing.");
  // Compare the complete data without formatting a multi-megabyte diff on
  // failure; that diagnostic alone can exhaust the test process's memory.
  assert(isDeepStrictEqual(uncompressed.corpus, require("./corpus-delivery").prepareDeliveryCorpus(fullSource)), "Uncompressed corpus round trip changed data.");
  assert(full.corpus.title8.sections.every(section => section.status), "Compact corpus hydration did not restore implied statutory status values.");
  const statuteStatusCounts = Object.fromEntries(["current", "repealed", "transferred", "omitted"].map(status => [status, full.corpus.title8.sections.filter(section => section.status === status).length]));
  assert.deepStrictEqual(statuteStatusCounts, { current: 286, repealed: 397, transferred: 47, omitted: 52 }, "Unexpected Title 8 disposition-status inventory after individual-section expansion.");
  const transferredSections = full.corpus.title8.sections.filter(section => section.status === "transferred");
  assert.strictEqual(transferredSections.flatMap(section => section.transferTargets || []).length, 47, "The reviewed transferred-section index does not contain all 47 individual source destinations.");
  assert(full.corpus.title8.sections.filter(section => section.status !== "transferred").every(section => !Object.hasOwn(section, "transferTargets")), "Transfer destinations were duplicated onto non-transferred records.");
  const transferTarget = (sectionLabel, source) => transferredSections.find(section => section.section === sectionLabel)?.transferTargets?.find(target => target.source === source);
  assert.deepStrictEqual(plain(transferTarget("31", "31")), { source: "31", title: 52, section: "10101" }, "8 U.S.C. 31 does not point to its reviewed current destination.");
  assert.deepStrictEqual(plain(transferTarget("100", "100")), { source: "100", title: 8, section: "1551" }, "8 U.S.C. 100 does not point to its reviewed current destination.");
  assert.deepStrictEqual(plain(transferTarget("724a–1", "724a–1")), { source: "724a–1", title: 8, section: "1440", placement: "note" }, "The note placement for former 8 U.S.C. 724a–1 was lost.");
  assert.deepStrictEqual(plain(transferTarget("109d", "109d")), { source: "109d", title: 8, section: "1555", relation: "see" }, "The House 'see' disposition for 8 U.S.C. 109d was flattened into a literal transfer.");
  assert.deepStrictEqual(plain(transferTarget("55", "55")), { source: "55", title: 42, section: "1993", former: true }, "The former-destination qualifier for 8 U.S.C. 55 was lost.");
  const packedStatusCorpus = packCorpusForDelivery(fullSource);
  const packedCurrentSection = packedStatusCorpus.title8.sections.find(section => section.section === "1101");
  const packedTransferredSection = packedStatusCorpus.title8.sections.find(section => section.section === "31");
  assert(!Object.hasOwn(packedCurrentSection, "status"), "The compact payload restates the implied current statutory status.");
  assert(!Object.hasOwn(packedTransferredSection, "transferTargets") && Array.isArray(packedTransferredSection._t), "Transferred destinations were not stored in their compact tuple form.");
  assert.strictEqual(JSON.stringify(packedTransferredSection._t), '[["31",52,"10101"]]', "Unexpected compact transfer tuple encoding for an individual section.");
  assert(full.corpus.title8.sections.flatMap(section => section.body || []).every(node => Array.isArray(node.path)), "Compact corpus hydration did not restore top-level statutory paths.");
  const hydratedSource = unpackLegalReferences(JSON.parse(JSON.stringify(fullSource)));
  assert.deepStrictEqual(plain(hydratedSource.title8.sections.find(section => section.section === "1160").runInPaths.filter(path => path[1] === "2")), [
    ["a", "2", "A", "I"], ["a", "2", "A", "II"], ["a", "2", "B", "I"], ["a", "2", "B", "II"]
  ], "INA 210's capital Roman clauses must remain inside their distinct A/B paragraphs.");
  for (const href of ["/us/usc/t8/s1101/a/15/H/i/b", "/us/pl/104/208", "/us/stat/110/3009", "/us/act/1952-06-27/ch477"]) {
    assert.strictEqual(expandHouseHref(compactHouseHref(href)), href, `Packed House href did not round-trip: ${href}`);
  }
  assert.strictEqual(full.corpus.title8.sections.length, 782);
  assert.strictEqual(uncompressed.corpus.title8.sections.length, 782);
  assert(full.corpus.title8.sections.some(section => Array.isArray(section.body)), "Full corpus has no cached Title 8 bodies.");
  assert(uncompressed.corpus.title8.sections.some(section => Array.isArray(section.body)), "Uncompressed build has no cached Title 8 bodies.");
  assert.strictEqual(full.corpus.schemaVersion, 5, "The combined corpus schema was not upgraded for authority hierarchy data.");
  assert.strictEqual(full.corpus.inaHierarchy?.schemaVersion, 1, "The required INA hierarchy field is missing or has an unsupported schema.");
  assert.strictEqual(full.corpus.inaHierarchy.titles.length, 5, "The INA hierarchy does not contain five Titles.");
  assert.strictEqual(full.corpus.inaHierarchy.titles.flatMap(title => title.chapters || []).length, 15, "The INA hierarchy does not contain all official Chapters.");
  assert.strictEqual(full.corpus.inaHierarchy.sections.length, 183, "The INA hierarchy does not preserve all USCIS crosswalk entries.");
  assert(/^[a-f0-9]{64}$/.test(full.corpus.inaHierarchy.source.sha256) && full.corpus.inaHierarchy.source.bytes > 0 && full.corpus.inaHierarchy.source.url.includes("govinfo.gov"), "The INA hierarchy lacks verified GovInfo source metadata.");
  const assignedInaHierarchySections = full.corpus.inaHierarchy.titles.flatMap(title => [...(title.sectionIds || []), ...(title.chapters || []).flatMap(chapter => chapter.sectionIds || [])]);
  assert.strictEqual(assignedInaHierarchySections.length, 183, "The INA hierarchy duplicates or omits a section membership.");
  assert.strictEqual(new Set(assignedInaHierarchySections).size, 183, "The INA hierarchy contains duplicate section membership.");
  assert.deepStrictEqual(new Set(assignedInaHierarchySections), new Set(full.corpus.inaHierarchy.sections.map(section => section.id)), "The INA hierarchy contains an orphan section.");
  assert.strictEqual(full.corpus.cfr.ptarYear, 2025, "Unexpected CFR Parallel Table year.");
  assert.strictEqual(full.corpus.cfr.coverage.sectionCount, 3034, "Unexpected cached CFR section count.");
  assert.strictEqual(full.corpus.cfr.sections.length, 3034, "CFR section records do not match the manifest.");
  assert.strictEqual(full.corpus.cfr.appendices.length, 10, "Unexpected cached CFR appendix count.");
  assert.strictEqual(full.corpus.cfr.graphics.length, 15, "Unexpected referenced CFR graphic count.");
  assert.strictEqual(full.corpus.cfr.coverage.embeddedGraphicsCount, 15, "Unexpected embedded CFR graphic count.");
  assert.deepStrictEqual(full.corpus.cfr.coverage.unavailableGraphics, [], "A referenced CFR graphic is unavailable offline.");
  assert.strictEqual(full.corpus.cfr.coverage.structureSourceCount, 174, "The CFR corpus is missing same-date enhanced-renderer evidence for a captured part.");
  assert.strictEqual(full.corpus.cfr.coverage.structureRecordCount, 3044, "Unexpected eCFR renderer record inventory.");
  assert.strictEqual(full.corpus.cfr.coverage.structureParagraphCount, 37595, "Unexpected eCFR renderer paragraph inventory.");
  assert.strictEqual(full.corpus.cfr.coverage.structureElementCount, 37761, "Unexpected auditable eCFR structure-element inventory.");
  assert.strictEqual(full.corpus.cfr.coverage.structureAddressableElementCount, 30317, "Unexpected addressable eCFR element inventory.");
  assert.strictEqual(full.corpus.cfr.coverage.structureTitledElementCount, 31795, "Unexpected data-title eCFR element inventory.");
  assert.strictEqual(full.corpus.cfr.coverage.structureContextElementCount, 1384, "Unexpected renderer-contained CFR context inventory.");
  assert.strictEqual(fullSource.cfr.structureSources.length, 174, "The CFR structure-source manifest is incomplete.");
  assert(fullSource.cfr.structureSources.every(source => source.bytes > 0 && /^[a-f0-9]{64}$/.test(source.sha256) && source.url.includes("/api/renderer/v1/content/enhanced/")), "A CFR hierarchy source lacks pinned eCFR renderer provenance.");
  assert.strictEqual(full.corpus.cfr.structureSources, undefined, "Build structure-source evidence must not enter delivery.");
  const fallbackGraphic = full.corpus.cfr.graphics.find(graphic => graphic.sourcePath === "/graphics/er15ja25.063.gif");
  assert(fallbackGraphic.available && fallbackGraphic.fallbackSource?.page === 46 && /^[a-f0-9]{64}$/.test(fallbackGraphic.fallbackSource.sha256), "The GovInfo-PDF fallback graphic lacks reviewed provenance.");
  assert(full.corpus.cfr.sources.every(source => source.bytes > 0 && /^[a-f0-9]{64}$/.test(source.sha256)), "A CFR source is missing its byte count or SHA-256.");
  const cachedUscSections = new Set(full.corpus.title8.sections.map(section => String(section.section).toLowerCase()));
  const mappedLocatorIntersects = locator => {
    const value = String(locator).toLowerCase().replace(" et seq", "").replace(" note", "");
    if (!value.includes("--")) return cachedUscSections.has(value);
    const [start, end] = value.split("--").map(Number);
    return [...cachedUscSections].some(section => /^\d+$/.test(section) && Number(section) >= start && Number(section) <= end);
  };
  assert(full.corpus.cfr.parts.every(part => (part.uscMappings || []).every(mappedLocatorIntersects)), "A stored PTAR mapping does not intersect the cached Title 8 U.S.C. records.");
  const removedPolicyParts = new Set(cfrScopePolicy.crossTitleCoverage.removedParts);
  const expectedCrossTitleParts = Object.fromEntries(Object.entries(cfrScopePolicy.crossTitleCoverage.expectedParts)
    .map(([title, parts]) => [title, parts.filter(part => !removedPolicyParts.has(`${title}:${part}`))]));
  for (const [title, expectedParts] of Object.entries(expectedCrossTitleParts)) {
    const actual = full.corpus.cfr.parts.filter(part => part.title === Number(title)).map(part => part.part).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    assert.deepStrictEqual(actual, [...expectedParts].sort((a, b) => a.localeCompare(b, undefined, { numeric: true })), `Unexpected PTAR-selected parts for Title ${title}.`);
  }
  assert.strictEqual(full.corpus.cfr.removedParts.length, 1, "Unexpected removed CFR mapping count.");
  assert.deepStrictEqual({ ...full.corpus.cfr.removedParts[0], sourceBytes: undefined, sourceSha256: undefined }, { id: "45:402", title: 45, part: "402", status: "removed", removedOn: "2026-05-26", uscMappings: ["1255a note"], historyUrl: "https://www.ecfr.gov/api/versioner/v1/versions/title-45.json?part=402", sourceBytes: undefined, sourceSha256: undefined, message: "This mapped part has been removed from the current eCFR; no outdated regulatory text is included." });
  assert(full.corpus.cfr.removedParts[0].sourceBytes > 0 && /^[a-f0-9]{64}$/.test(full.corpus.cfr.removedParts[0].sourceSha256), "Removed-part version history lacks its byte count or source hash.");
  assert(full.corpus.cfr.titleMetadata.bytes > 0 && /^[a-f0-9]{64}$/.test(full.corpus.cfr.titleMetadata.sha256), "eCFR title metadata lacks its byte count or source hash.");
  assert(!full.corpus.cfr.parts.some(part => part.id === "45:402"), "Removed 45 CFR Part 402 was retained as current prose.");
  for (const id of ["8:1.2", "8:214.2", "22:41.12", "22:42.11"]) assert(full.corpus.cfr.sections.some(section => section.id === id), `Missing cached CFR section ${id}.`);
  assert(full.corpus.cfr.parts.some(part => part.id === "22:62"), "22 CFR Part 62 is missing from the cache.");
  const cfr2142 = full.corpus.cfr.sections.find(section => section.id === "8:214.2");
  assert(cfr2142.blocks.some(block => block.a === "(h)(13)(iii)(A)"), "Nested 8 CFR 214.2(h)(13)(iii)(A) path was not normalized.");
  assert(cfr2142.blocks.some(block => block.a === "(h)(6)(xiv)(A)(1)(iii)"), "Six-level CFR paragraph paths are not preserved.");
  assert(cfr2142.blocks.some(block => block.a === "(a)(6)(iii)"), "A CFR sibling after a deep branch was incorrectly left under that branch.");
  assert(!cfr2142.blocks.some(block => block.a === "(a)(5)(ii)(E)(6)"), "The former malformed 8 CFR 214.2(a)(6) path remains in the corpus.");
  assert.deepStrictEqual(cfr2142.blocks.filter(block => ["(a)", "(a)(1)"].includes(block.a)).map(block => ({ path: block.a, marker: block.x.slice(block.u?.[0]?.s, block.u?.[0]?.e) })), [
    { path: "(a)", marker: "(a)" },
    { path: "(a)(1)", marker: "(1)" }
  ], "Officially separate CFR paragraphs were not retained as separate addressable blocks.");
  const cfr2042 = full.corpus.cfr.sections.find(section => section.id === "8:204.2");
  assert.deepStrictEqual(cfr2042.blocks.filter(block => ["(i)", "(i)(1)", "(i)(1)(i)"].includes(block.a)).map(block => ({ path: block.a, marker: block.x.slice(block.u?.[0]?.s, block.u?.[0]?.e) })), [
    { path: "(i)", marker: "(i)" },
    { path: "(i)(1)", marker: "(1)" },
    { path: "(i)(1)(i)", marker: "(i)" }
  ], "8 CFR 204.2(i) and its sub-units do not retain the official eCFR paragraph boundaries and hierarchy.");
  assert.strictEqual(cfr2042.blocks.find(block => block.x?.startsWith("(2) By the beneficiary's attainment"))?.a, "(i)(2)", "8 CFR 204.2(i)(2) lost its official parent.");
  assert(!cfr2042.blocks.some(block => block.a === "(h)(2)(i)" || block.u?.some(unit => unit.a === "(h)(2)(i)")), "The former false 8 CFR 204.2(h)(2)(i) path remains in the corpus.");
  const allCfrBlocks = [];
  const collectCfrBlocks = blocks => { for (const block of blocks || []) { allCfrBlocks.push(block); if (block.t === "note") collectCfrBlocks(block.blocks); } };
  for (const item of [...full.corpus.cfr.sections, ...full.corpus.cfr.appendices]) collectCfrBlocks(item.blocks);
  assert(allCfrBlocks.some(block => block.t === "table" && block.rows?.length), "No CFR table survived normalization.");
  assert(allCfrBlocks.some(block => block.t === "note"), "No CFR note survived normalization.");
  assert(allCfrBlocks.some(block => block.t === "footnote"), "No CFR footnote survived normalization.");
  assert(allCfrBlocks.some(block => block.r?.some(run => run.s)), "No CFR inline formatting runs survived normalization.");
  assert(allCfrBlocks.filter(block => block.r?.length).every(block => block.r.map(run => run.x).join("") === block.x), "CFR formatting runs do not align with the normalized text offsets.");
  const cfrUnitDepths = allCfrBlocks.flatMap(block => (block.u || []).map(unit => (unit.a.match(/\(/g) || []).length));
  assert.strictEqual(Math.max(...cfrUnitDepths), 7, "The CFR corpus does not retain the complete seven-level paragraph hierarchy reported by eCFR.");
  const addressedCfrBlocks = allCfrBlocks.filter(block => block.u?.length);
  assert.strictEqual(addressedCfrBlocks.length, cfrStructureAudit.summary.correctedAddressGroupCount, "Addressable CFR blocks do not have one-to-one parity with official eCFR legal lines.");
  assert.strictEqual(addressedCfrBlocks.reduce((count, block) => count + block.u.length, 0), cfrStructureAudit.summary.correctedAddressCount, "CFR block unit paths do not cover every official eCFR address.");
  const reviewedCfrMarkers = JSON.parse(fs.readFileSync(path.join(root, "sources/legal/cfr-hierarchy/reviewed-expectations.json"), "utf8")).reviews.flatMap(review => review.expectations);
  const hasReviewedMarkers = block => reviewedCfrMarkers.some(item => item.original[1] === block.x && Array.isArray(item.correctedMarkers) && JSON.stringify(item.correctedMarkers.map(([a, s, e]) => ({ a, s, e }))) === JSON.stringify(block.u));
  assert(addressedCfrBlocks.filter(block => block.u.length > 1).every(block => {
    if (hasReviewedMarkers(block)) return true;
    const leading = /^\s*((?:\([A-Za-z0-9ivxlcdmIVXLCDM]+\))+)/.exec(block.x || "");
    const range = /^\s*\([A-Za-z0-9ivxlcdmIVXLCDM]+\)\s*[-–—]\s*\([A-Za-z0-9ivxlcdmIVXLCDM]+\)/.exec(block.x || "");
    return Boolean(range || (leading && block.u.every(unit => unit.e <= leading[0].length)));
  }), "A combined CFR block still hides a later official legal unit after prose instead of starting a new line.");
  assert(allCfrBlocks.every(block => hasReviewedMarkers(block) || (block.u || []).every(unit => /^(?:\([^)]+\)|[A-Za-z0-9ivxlcdmIVXLCDM]+\.)$/.test(String(block.x || "").slice(unit.s, unit.e)))), "A CFR unit offset does not point to its displayed parenthetical or appendix-outline marker.");
  assert.strictEqual(allCfrBlocks.filter(block => block.t === "graphic").length, 15, "Referenced CFR graphics were not retained in document order.");
  assert.strictEqual(fullSource.forms.length, 105);
  assert.deepStrictEqual(full.corpus.forms, [], "Dormant forms retain an empty schema array.");
  assert.strictEqual(full.corpus.namedActs.length, 5);
  assert.deepStrictEqual(full.corpus.verification, {}, "Retired classification verification counters remain in the corpus.");
  assert(full.corpus.inaCrosswalk.length > 0);
  assert(fullSource.policyManual.catalog.length > 0);
  assert.deepStrictEqual(full.corpus.policyManual.catalog, [], "Dormant Policy Manual records retain an empty schema array.");
  assert.deepStrictEqual(full.corpus.sources.policyManual, fullSource.sources.policyManual);
  assert.deepStrictEqual(full.corpus.sources.forms, fullSource.sources.forms);
  assert.strictEqual(hydratedSource.title8.referenceMetadata.generatedReferences, 16080, "Unexpected House legal-reference count.");
  assert.strictEqual(hydratedSource.title8.referenceMetadata.localReferences, 3514, "Unexpected locally resolved House reference count.");
  assert.strictEqual(hydratedSource.title8.referenceMetadata.officialSourceOnlyReferences, 12566, "Unexpected official-source-only House reference count.");
  assert.strictEqual(hydratedSource.title8.referenceMetadata.sourcesWithReferences, 3400, "Unexpected count of statutory fields with House references.");
  assert.strictEqual(hydratedSource.title8.referenceMetadata.nodesWithReferences, 1233, "Unexpected count of operative statutory fields with House references.");
  assert.strictEqual(hydratedSource.title8.referenceMetadata.notesWithReferences, 1799, "Unexpected count of statutory-note fields with House references.");
  assert.strictEqual(hydratedSource.title8.referenceMetadata.preamblesWithReferences, 78, "Unexpected count of preamble fields with House references.");
  assert.strictEqual(hydratedSource.title8.referenceMetadata.houseFootnotesWithReferences, 4, "Unexpected count of House footnote fields containing references.");
  assert.strictEqual(hydratedSource.title8.referenceMetadata.unitTypes, 6973, "Not every cached House statutory unit received its source element type.");
  assert.deepStrictEqual(hydratedSource.title8.referenceMetadata.unitTypeCounts, {
    subsection: 965,
    paragraph: 1817,
    subparagraph: 1973,
    clause: 1391,
    subclause: 614,
    level: 7,
    item: 178,
    subitem: 23,
    subsubitem: 5
  });
  assert.strictEqual(statutoryNode(hydratedSource, "1101", ["a", "15", "O", "ii", "III", "a"]).u, 8);
  const adoptedTitle8Source = legalSourceManifest.sources.find(source => source.id === "house-title-8-uslm");
  assert(adoptedTitle8Source, "The validated source manifest lacks the adopted Title 8 source.");
  assert.deepStrictEqual(hydratedSource.title8.houseFootnoteMetadata, {
    schemaVersion: 1,
    noteLayoutRevision: 2,
    sourceUrl: adoptedTitle8Source.finalUrl,
    sourceReleasePoint: adoptedTitle8Source.releasePoint,
    capturedAt: legalSourceManifest.capturedAt,
    footnotes: 118,
    references: 151,
    affectedFields: 143,
    presentationFields: 9002,
    statement: "House editorial footnotes are publisher-supplied editorial content and are not operative statutory text."
  });
  const allHouseFootnotes = hydratedSource.title8.sections.flatMap(section => section.houseEditorialFootnotes || []);
  assert.strictEqual(allHouseFootnotes.length, 118, "Not all House footnotes were extracted structurally.");
  const houseSourceMap = statuteSourceMap(hydratedSource);
  const seenHouseFields = new WeakMap();
  const affectedHouseFields = [...houseSourceMap.entries()].flatMap(([key, source]) => ["preamble", "heading", "text"]
    .filter(fieldName => {
      if (!Array.isArray(source?.[`${fieldName}FootnoteReferences`])) return false;
      const seen = seenHouseFields.get(source) || new Set();
      if (seen.has(fieldName)) return false;
      seen.add(fieldName);
      seenHouseFields.set(source, seen);
      return true;
    })
    .map(fieldName => ({ key, fieldName, source, footnoteReferences: source[`${fieldName}FootnoteReferences`] })));
  assert.strictEqual(affectedHouseFields.length, 143, "Unexpected count of cleaned House footnote fields.");
  assert.strictEqual(affectedHouseFields.reduce((sum, field) => sum + field.footnoteReferences.length, 0), 151, "Unexpected count of offset-based House footnote references.");
  const repeatedHouseReference = statutoryNode(hydratedSource, "1229a", ["c", "7", "C", "iv", "I"]).textFootnoteReferences?.[0];
  assert(repeatedHouseReference?.reusedReference && repeatedHouseReference.xmlId === "fn002046", "INA 240(c)(7)(C)(iv)(I) did not preserve its repeated House editorial footnote marker.");
  const ina240InAbsentiaReferences = statutoryNode(hydratedSource, "1229a", ["b", "7"]).references || [];
  assert.deepStrictEqual(plain(ina240InAbsentiaReferences.filter(reference => reference.start >= 568).map(reference => ({ text: reference.text, section: reference.targetSection, path: reference.targetPath, resolution: reference.resolution }))), [
    { text: "section 1229b", section: "1229b", path: [], resolution: "local" },
    { text: "1229c", section: "1229c", path: [], resolution: "local" },
    { text: "1255", section: "1255", path: [], resolution: "local" },
    { text: "1258", section: "1258", path: [], resolution: "local" },
    { text: "1259", section: "1259", path: [], resolution: "local" }
  ], "INA 240(b)(7) did not resolve every member of its coordinated Title 8 section list.");
  const ina240ChangedConditionsReferences = statutoryNode(hydratedSource, "1229a", ["c", "7", "C", "ii"]).references || [];
  assert.deepStrictEqual(plain(ina240ChangedConditionsReferences.map(reference => ({ text: reference.text, section: reference.targetSection, path: reference.targetPath, resolution: reference.resolution }))), [
    { text: "1158", section: "1158", path: [], resolution: "local" },
    { text: "1231(b)(3)", section: "1231", path: ["b", "3"], resolution: "local" }
  ], "INA 240(c)(7)(C)(ii) did not resolve both members of its sections … or … of this title reference.");
  const ina240RepealedReference = (statutoryNode(hydratedSource, "1229a", ["c", "7", "C", "iv", "I"]).references || [])
    .find(reference => reference.targetSection === "1254" && reference.targetPath?.join("/") === "a/3");
  const finalFormer1254 = hydratedSource.title8.sections.find(section => section.section === "1254");
  assert(ina240RepealedReference?.resolution === "local" && finalFormer1254?.status === "repealed" &&
    finalFormer1254.historical?.reviewStatus === "visually-reviewed" &&
    finalFormer1254.historical.validFromDate === "1996-04-24" && finalFormer1254.historical.validThroughDate === "1997-03-31" &&
    finalFormer1254.historical.amendmentSources?.some(source => /PLAW-104publ132/.test(source.url)) &&
    finalFormer1254.historical.amendmentSources?.some(source => /PLAW-104publ208/.test(source.url)),
  "INA 240(c)(7)(C)(iv)(I) must link locally only to the reviewed final 8 U.S.C. 1254(a)(3) text in force on March 31, 1997, with amendment and repeal provenance.");
  const ina239CounselNode = statutoryNode(hydratedSource, "1229", ["a", "1", "E"]);
  assert.deepStrictEqual(plain((ina239CounselNode.references || []).map(reference => ({ text: reference.text, section: reference.targetSection, path: reference.targetPath, ruleId: reference.ruleId }))), [
    { text: "(b)(1)", section: "1229", path: ["b", "1"], ruleId: "embedded-inferred-unit" },
    { text: "(b)(2)", section: "1229", path: ["b", "2"], ruleId: "embedded-exception" }
  ], "INA 239(a)(1)(E) did not keep clauses (i) and (ii) structural while resolving their subsection references to INA 239(b).");
  assert(!(ina239CounselNode.references || []).some(reference => ["(i)", "(ii)"].includes(reference.text)), "An INA 239(a)(1)(E) structural clause marker remains an inline legal reference.");
  assert.deepStrictEqual(plain(hydratedSource.title8.sections.find(section => section.section === "1229")?.runInPaths.filter(path => path.slice(0, 3).join("/") === "a/1/E")), [
    ["a", "1", "E", "i"], ["a", "1", "E", "ii"]
  ], "INA 239(a)(1)(E) does not expose both flattened clauses as independently navigable hierarchy paths.");
  assert.deepStrictEqual(plain(hydratedSource.title8.sections.find(section => section.section === "1160")?.runInPaths.filter(path => path.slice(0, 4).join("/") === "a/3/B/ii")), [
    ["a", "3", "B", "ii", "I"], ["a", "3", "B", "ii", "II"]
  ], "The parallel flattened subclauses at 8 U.S.C. 1160(a)(3)(B)(ii) were not recovered by the hierarchy correction.");
  assert.deepStrictEqual(plain(hydratedSource.title8.sections.find(section => section.section === "1255a")?.runInPaths.filter(path => path.slice(0, 3).join("/") === "b/2/B")), [
    ["b", "2", "B", "i"], ["b", "2", "B", "ii"]
  ], "The parallel flattened clauses at 8 U.S.C. 1255a(b)(2)(B) were not recovered by the hierarchy correction.");
  let verifiedHouseReferences = 0;
  const correctedHouseSpans = [];
  const verifyLegalField = (source, field, label) => {
    const property = field === "text" ? "references" : `${field}References`;
    let cursor = 0;
    for (const reference of source?.[property] || []) {
      assert.strictEqual(String(source[field] || "").slice(reference.start, reference.end), reference.text, `${label}.${field}: legal-reference offsets no longer match the displayed text.`);
      assert(reference.start >= cursor, `${label}.${field}: legal references overlap.`);
      cursor = reference.end;
      assert(reference.provenance && reference.ruleId, `${label}.${field}: a generated legal reference lacks provenance.`);
      if (reference.provenance === "house-uslm-ref") verifiedHouseReferences++;
      if (reference.ruleId === "house-source-span-correction") correctedHouseSpans.push([
        reference.text, reference.targetTitle, reference.targetSection, reference.targetPath || []
      ]);
    }
  };
  const verifyStatuteNodes = (section, nodes, path = []) => {
    for (const node of nodes || []) {
      const nodePath = [...path, node.label];
      verifyLegalField(node, "heading", `8 U.S.C. ${section.section}${nodePath.map(value => `(${value})`).join("")}`);
      verifyLegalField(node, "text", `8 U.S.C. ${section.section}${nodePath.map(value => `(${value})`).join("")}`);
      verifyStatuteNodes(section, node.children, nodePath);
    }
  };
  for (const section of hydratedSource.title8.sections) {
    verifyLegalField(section, "heading", `8 U.S.C. ${section.section}`);
    verifyLegalField(section, "preamble", `8 U.S.C. ${section.section}`);
    verifyLegalField(section, "sourceCredit", `8 U.S.C. ${section.section}`);
    verifyStatuteNodes(section, section.body);
    (section.notes || []).forEach((note, index) => { verifyLegalField(note, "heading", `8 U.S.C. ${section.section} note ${index + 1}`); verifyLegalField(note, "text", `8 U.S.C. ${section.section} note ${index + 1}`); });
    (section.houseEditorialFootnotes || []).forEach(footnote => verifyLegalField(footnote, "text", footnote.id));
  }
  assert.strictEqual(hydratedSource.legalReferenceMetadata.houseEditorialCitationCorrections, 11, "The reviewed House editorial citation-correction count changed.");
  assert.strictEqual(hydratedSource.legalReferenceMetadata.houseSourceEditorialCitationCorrections, 3, "The number of corrected House-origin reference records changed.");
  assert.strictEqual(hydratedSource.legalReferenceMetadata.sourceBracketCitationCorrections, 1, "The number of immediately adjacent square-bracket source corrections changed.");
  assert.strictEqual(hydratedSource.legalReferenceMetadata.houseTruncatedCitationCorrections, 7, "The reviewed truncated House citation-correction count changed.");
  assert.deepStrictEqual(plain(correctedHouseSpans), [
    ["8 U.S.C. 1151", "8", "1151", []],
    ["8 U.S.C. 1101", "8", "1101", []],
    ["22 U.S.C. 4212", "22", "4212", []],
    ["8 U.S.C. 1182(l)", "8", "1182", ["l"]],
    ["8 U.S.C. 1184(l)", "8", "1184", ["l"]],
    ["8 U.S.C. 1229", "8", "1229", []],
    ["42 U.S.C. 1396o(a)(2)(D)", "42", "1396o", ["a", "2", "D"]]
  ], "House span repairs must preserve the reviewed range endpoints and complete subsection locators.");
  assert.strictEqual(
    verifiedHouseReferences + hydratedSource.legalReferenceMetadata.houseSourceEditorialCitationCorrections +
      hydratedSource.legalReferenceMetadata.sourceBracketCitationCorrections + hydratedSource.legalReferenceMetadata.houseTruncatedCitationCorrections +
      hydratedSource.legalReferenceMetadata.historicalHouseCitationCorrections,
    18750, // Excludes reviewed source exceptions and named-Act authority replacements.
    "The expanded section inventory changed its displayed House reference spans or publisher-supplied corrections."
  );
  // Displayed references include per-section copies of shared House notes.
  // Parser inventories include the 496 former Title 8 sections and the 136
  // directly cited sections from other USC titles; captured-source totals above
  // remain independent of these expanded display inventories.
  // Source-ordered run-ins resolve §1357(a)(iii)'s reference to clause (ii).
  const arrestContinuation = hydratedSource.title8.sections.find(section => section.section === "1357").body.find(node => node.label === "a");
  assert(arrestContinuation.references.some(reference => reference.text === "(ii)" && reference.targetPath.join("/") === "a/ii"), "The continuation's clause (ii) reference must resolve within subsection (a).");
  // Quote-local Act scopes and restored division-note citations resolve
  // references against the authority printed in the original USLM.
  // Reviewed trailing CFR authorities add six links and replace six bare
  // statutory guesses with evidenced regulatory addresses.
  // Excluding the et-seq.-only 42 USC 2000e section removes 14 references,
  // six embedded candidates, and four resolved evidence records.
  // CFR authority continuations, explicit INA forms, and qualified/historical
  // lists add 194 references after the owner/token-boundary audit.
  assert.strictEqual(hydratedSource.legalReferenceMetadata.generatedReferences, 50482, "Unexpected deterministic legal-reference total with historical and referenced USC sections.");
  assert.strictEqual(hydratedSource.legalReferenceMetadata.embeddedCandidates, 22265, "Unexpected embedded-reference candidate total with historical and referenced USC sections.");
  assert.strictEqual(hydratedSource.legalReferenceMetadata.embeddedResolvedReferences, 20103, "Unexpected inferred-reference evidence total with historical and referenced USC sections.");
  assert.strictEqual(hydratedSource.legalReferenceMetadata.embeddedIssues, 662, "Unexpected unresolved/ambiguous embedded-reference total with historical and referenced USC sections.");
  assert(hydratedSource.legalReferenceMetadata.suppressedSelfReferences > 8_000, "The build did not audit and suppress the corpus-wide self-reference set.");
  assert(!hydratedSource.legalReferenceMetadata.rules.includes("context-this-unit"), "The bare self-referential unit rule remains advertised as navigable.");
  const retainedBareSelfReferences = [];
  const collectRetainedBareSelfReferences = value => {
    if (!value || typeof value !== "object") return;
    if (value.ruleId === "context-this-unit") retainedBareSelfReferences.push(value);
    for (const child of Object.values(value)) collectRetainedBareSelfReferences(child);
  };
  collectRetainedBareSelfReferences(hydratedSource);
  assert.strictEqual(retainedBareSelfReferences.length, 0, "The built corpus still contains a bare self-referential link record.");
  const retainedAncestorReferences = [];
  const retainedReviewedAncestorCorrections = [];
  const inspectOperativeReferences = (source, properties, kind, title, section, sourcePath, label, inlineMarkers = []) => {
    for (const property of properties) for (const reference of source?.[property] || []) {
      const targetPath = reference.targetPath || [];
      const inlineMarker = property === "references" ? inlineMarkers.filter(marker => marker.start < reference.start).at(-1) : null;
      const markerStillActive = inlineMarker && !/[.!?][”"')\]]*\s+(?=[A-Z])/.test(String(source.text || "").slice(inlineMarker.end, reference.start));
      const activeInlinePath = markerStillActive ? inlineMarker.path : null;
      const effectiveSourcePath = activeInlinePath || sourcePath;
      const sameAuthority = reference.resolution === "local" && reference.family === kind && String(reference.targetTitle) === String(title) && String(reference.targetSection) === String(section);
      const ancestor = targetPath.length <= effectiveSourcePath.length && targetPath.every((token, index) => String(token).toLowerCase() === String(effectiveSourcePath[index]).toLowerCase());
      if (sameAuthority && ancestor) {
        const reviewed = hydratedSource.legalReferenceExceptions.exceptions.find(exception =>
          exception.sourceText === String(source.x ?? source.text ?? "") && exception.start === reference.start && exception.end === reference.end &&
          exception.text === reference.text && exception.target.family === kind && String(exception.target.title) === String(title) &&
          String(exception.target.section) === String(section) && isDeepStrictEqual(exception.target.path, targetPath) &&
          exception.citationNote && exception.citationNote === reference.citationNote);
        if (reviewed && reference.ruleId === "embedded-exception" && reference.provenance === "reviewed-exception") {
          retainedReviewedAncestorCorrections.push([label, reference.start, reference.text, targetPath]);
        } else retainedAncestorReferences.push(`${label}.${property}: ${reference.text}`);
      }
    }
  };
  const inspectStatuteAncestors = (section, nodes, path = []) => {
    for (const node of nodes || []) {
      const nodePath = [...path, String(node.label)];
      inspectOperativeReferences(node, ["headingReferences", "references"], "usc", "8", String(section.section), nodePath, `8 U.S.C. ${section.section}${nodePath.map(value => `(${value})`).join("")}`, statuteRunInPathMarkers(section, node, nodePath));
      inspectStatuteAncestors(section, node.children, nodePath);
    }
  };
  for (const section of hydratedSource.title8.sections) {
    inspectOperativeReferences(section, ["headingReferences", "preambleReferences"], "usc", "8", String(section.section), [], `8 U.S.C. ${section.section}`);
    inspectStatuteAncestors(section, section.body);
  }
  const inspectCfrAncestors = (section, blocks) => {
    for (const block of blocks || []) {
      const blockPath = [...String(block.a || block.u?.at(-1)?.a || "").matchAll(/\(([^)]+)\)/g)].map(match => match[1]);
      inspectOperativeReferences(block, ["xReferences"], "cfr", String(section.title), String(section.section || ""), blockPath, `${section.title} CFR ${section.section}`);
      if (block.t === "table") for (const row of block.rows || []) for (const cell of row) inspectOperativeReferences(cell, ["xReferences"], "cfr", String(section.title), String(section.section || ""), blockPath, `${section.title} CFR ${section.section} table`);
      if (block.t === "note") inspectCfrAncestors(section, block.blocks);
    }
  };
  for (const section of [...hydratedSource.cfr.sections, ...hydratedSource.cfr.appendices]) {
    inspectOperativeReferences(section, ["headingReferences"], "cfr", String(section.title), String(section.section || ""), [], `${section.title} CFR ${section.section}`);
    inspectCfrAncestors(section, section.blocks);
  }
  assert.deepStrictEqual(retainedAncestorReferences, [], "The built corpus retains verified links to the current operative unit or one of its ancestors.");
  // These source-bound corrections retain their explanatory notice even when the
  // corrected destination is an ancestor. Ordinary self-links remain suppressed.
  assert.deepStrictEqual(retainedReviewedAncestorCorrections, [
    ["8 CFR 214.2", 30, "(h)(10)(iv)", ["h", "10", "v"]],
    ["8 CFR 214.2", 76, "§ 214.2(K)(10)(i)", ["k", "10", "i"]],
    ["8 CFR 245.1", 227, "(v)", ["e", "3", "v"]]
  ], "The exact reviewed ancestor corrections or their source-bound notices changed.");
  const sharedLegalContext = legalReferenceContext(hydratedSource);
  assert.deepStrictEqual(validateLegalReferencePolicy(hydratedSource), { schemaVersion: 1, scopes: 10, reviewedAt: "2026-08-21" }, "The reviewed semantic legal-reference policy did not validate against exact CFR source text.");
  assert.deepStrictEqual(validateEmbeddedReferenceExceptions(hydratedSource.legalReferenceExceptions), { schemaVersion: 1, resolverVersion: "embedded-v1", exceptions: 456, reviewedAt: "2026-10-26" }, "The embedded-reference exception manifest did not validate.");
  const tamperedPolicyCorpus = JSON.parse(JSON.stringify(hydratedSource));
  tamperedPolicyCorpus.legalReferencePolicy.scopes[0].basis.excerpt += " altered";
  assert.throws(() => validateLegalReferencePolicy(tamperedPolicyCorpus), /not exact source text/, "A stale semantic-policy excerpt was accepted.");
  assert.throws(() => validateEmbeddedReferenceExceptions({ schemaVersion: 1, resolverVersion: "embedded-v1", reviewedAt: "2026-08-22", exceptions: [{ id: "incomplete" }] }), /incomplete/, "An incomplete embedded-reference exception was accepted.");
  assert.deepStrictEqual(plain(embeddedReferences.parseNumberedSectionReferences("section 1229b, 1229c, 1255, 1258, or 1259 of this title")[0]?.members.map(member => ({ text: member.text, tokens: member.tokens }))), [
    { text: "1229b", tokens: [] }, { text: "1229c", tokens: [] }, { text: "1255", tokens: [] }, { text: "1258", tokens: [] }, { text: "1259", tokens: [] }
  ], "The pure parser did not retain every bare member of a coordinated this-title section list.");
  assert.deepStrictEqual(plain(embeddedReferences.parseNumberedSectionReferences("under sections 1158 or 1231(b)(3) of this title")[0]?.members.map(member => ({ text: member.text, tokens: member.tokens }))), [
    { text: "1158", tokens: [] }, { text: "1231(b)(3)", tokens: ["b", "3"] }
  ], "The pure parser did not retain a mixed bare/parenthesized sections … or … of this title list.");
  assert.deepStrictEqual(plain(embeddedReferences.parseCoordinatedSectionReferences("under subsection (a) or (b) of section 1153 of this title, the Attorney General shall").map(candidate => ({
    grammar: candidate.grammar, text: candidate.text, unit: candidate.memberUnitKind, baseSection: candidate.baseSection,
    members: candidate.members.map(member => member.text), scope: candidate.scope.type
  }))), [{
    grammar: "relative-unit-list", text: "subsection (a) or (b) of section 1153 of this title", unit: "subsection", baseSection: "1153",
    members: ["(a)", "(b)"], scope: "this-title"
  }], "The coordinated parser did not normalize a relative subsection list and its trailing section container.");
  assert.deepStrictEqual(plain(embeddedReferences.parseCoordinatedSectionReferences("for classification under section 1151(b), 1153(a)(1), or 1153(a)(3) of this title, as appropriate.").map(candidate => ({
    grammar: candidate.grammar, text: candidate.text, members: candidate.members.map(member => member.text), scope: candidate.scope.type
  }))), [{
    grammar: "numbered-section-list", text: "section 1151(b), 1153(a)(1), or 1153(a)(3) of this title",
    members: ["1151(b)", "1153(a)(1)", "1153(a)(3)"], scope: "this-title"
  }], "The coordinated parser did not retain a mixed-section list under one trailing title scope.");
  assert.deepStrictEqual(plain(embeddedReferences.parseNumberedSectionReferences("section 1229b")), [], "The coordinated-list parser expanded its grammar to an unscoped lone bare section number.");
  const staleExceptionCorpus = {
    title8: { sections: [] }, cfr: { sections: [], appendices: [], parts: [] }, inaCrosswalk: [],
    legalReferenceExceptions: {
      schemaVersion: 1, resolverVersion: "embedded-v1", reviewedAt: "2026-08-22",
      exceptions: [{
        id: "stale", sourceArtifact: "fixture", sourceId: "missing", sourceField: "text", sourceTextSha256: "0".repeat(64),
        start: 0, end: 3, text: "(a)", reason: "fixture", officialUrl: "https://uscode.house.gov/",
        reviewedAt: "2026-08-22", target: { family: "usc", title: "8", section: "1182", path: ["a"] }
      }]
    }
  };
  assert.throws(() => applyGeneratedLegalReferences(staleExceptionCorpus), /Stale embedded-reference exceptions/, "A stale embedded-reference exception survived corpus generation.");

  const section1182ForEmbeddedReferences = hydratedSource.title8.sections.find(section => section.section === "1182");
  const sharedContainerNode = statutoryNode(hydratedSource, "1182", ["d", "3", "A"]);
  assert.deepStrictEqual(plain((sharedContainerNode.references || [])
    .filter(reference => [216, 230, 242, 255, 725, 739, 751, 764].includes(reference.start))
    .map(reference => ({ start: reference.start, text: reference.text, path: reference.targetPath, ruleId: reference.ruleId, resolution: reference.resolution }))), [
    { start: 216, text: "(3)(A)(i)(I)", path: ["a", "3", "A", "i", "I"], ruleId: "embedded-such-container", resolution: "local" },
    { start: 230, text: "(3)(A)(ii)", path: ["a", "3", "A", "ii"], ruleId: "embedded-such-container", resolution: "local" },
    { start: 242, text: "(3)(A)(iii)", path: ["a", "3", "A", "iii"], ruleId: "embedded-such-container", resolution: "local" },
    { start: 255, text: "(3)(C)", path: ["a", "3", "C"], ruleId: "embedded-such-container", resolution: "local" },
    { start: 725, text: "(3)(A)(i)(I)", path: ["a", "3", "A", "i", "I"], ruleId: "embedded-such-container", resolution: "local" },
    { start: 739, text: "(3)(A)(ii)", path: ["a", "3", "A", "ii"], ruleId: "embedded-such-container", resolution: "local" },
    { start: 751, text: "(3)(A)(iii)", path: ["a", "3", "A", "iii"], ruleId: "embedded-such-container", resolution: "local" },
    { start: 764, text: "(3)(C)", path: ["a", "3", "C"], ruleId: "embedded-such-container", resolution: "local" }
  ], "INA 212(d)(3)(A) did not resolve both coordinated paragraph lists through their shared subsection (a) container.");
  const inlineReferenceInventory = enumerateInlineReferences(hydratedSource);
  const inlineReferenceInventorySummary = summarizeInlineReferenceInventory(inlineReferenceInventory);
  assert.deepStrictEqual(plain(Object.fromEntries(Object.entries(inlineReferenceInventorySummary).map(([scope, summary]) => [scope, summary.candidateCoverage.partial]))), {
    "usc-operative": 0,
    "usc-notes": 0,
    cfr: 0
  }, "A displayed citation-unit chain remains only partially linked.");
  const spacedCfrCandidates = inlineReferenceInventory.cfr.filter(row => row.sourceId === "cfr-8:204.6" && row.kind === "parenthetical-candidate" && [565, 577].includes(row.start));
  assert.strictEqual(spacedCfrCandidates.length, 2, "The parser-independent inventory omitted a spaced CFR citation chain or its continuation.");
  assert(spacedCfrCandidates.every(row => row.coverage === "linked"), "A spaced CFR citation chain or its continuation remains unlinked.");
  const sharedContainerInventoryRows = inlineReferenceInventory["usc-operative"].filter(row => row.sourceId === "8-1182-d-3-A" && row.kind === "parenthetical-candidate" && [216, 230, 242, 255, 725, 739, 751, 764].includes(row.start));
  assert.strictEqual(sharedContainerInventoryRows.length, 8, "The parser-independent adjacent-parenthetical inventory omitted an INA 212(d)(3)(A) citation-shaped span.");
  assert(sharedContainerInventoryRows.every(row => row.coverage === "linked"), "The parser-independent adjacent-parenthetical inventory found an unlinked INA 212(d)(3)(A) citation-shaped span.");
  const coordinatedInadmissibilityTargets = [
    ...((statutoryNode(hydratedSource, "1225", ["c", "1"])?.references || []).filter(reference => [121, 144, 151, 159].includes(reference.start))),
    ...((statutoryNode(hydratedSource, "1225", ["c", "2", "B", "i"])?.references || []).filter(reference => [104, 127, 134, 142].includes(reference.start)))
  ].map(reference => [reference.text, reference.targetSection, reference.targetPath.join("/")]);
  assert.deepStrictEqual(plain(coordinatedInadmissibilityTargets), [
    ["(A)", "1182", "a/3/A"], ["(ii)", "1182", "a/3/A/ii"], ["(B)", "1182", "a/3/B"], ["(C)", "1182", "a/3/C"],
    ["(A)", "1182", "a/3/A"], ["(ii)", "1182", "a/3/A/ii"], ["(B)", "1182", "a/3/B"], ["(C)", "1182", "a/3/C"]
  ], "A nested exception split coordinated INA 212(a)(3) subparagraphs from their one trailing section container.");
  assert.deepStrictEqual(plain((statutoryNode(hydratedSource, "1761", ["b"])?.references || [])
    .filter(reference => [51, 69, 179].includes(reference.start))
    .map(reference => [reference.text, reference.targetSection, reference.targetPath.join("/")])), [
    ["(F)", "1101", "a/15/F"], ["(M)", "1101", "a/15/M"], ["(J)", "1101", "a/15/J"]
  ], "Repeated same-level citation phrases did not share their trailing INA 101(a)(15) container.");
  const structuralRunInInventoryRows = inlineReferenceInventory["usc-operative"].filter(row => row.kind === "parenthetical-candidate" && (
    (row.sourceId === "8-1324a-a-1-B-i" && row.start === 119) ||
    (row.sourceId === "8-1441" && [448, 512].includes(row.start))
  ));
  assert.strictEqual(structuralRunInInventoryRows.length, 3, "The reviewed operative run-in markers are absent from the parser-independent inventory.");
  assert(structuralRunInInventoryRows.every(row => row.coverage === "structural"), "A reviewed operative run-in marker was misclassified as a missing citation.");
  const coordinatedRangeNote = section1182ForEmbeddedReferences.notes.find(note => note.id === "8-1182-note-5");
  assert.deepStrictEqual(plain((coordinatedRangeNote.references || [])
    .filter(reference => [48396, 48408].includes(reference.start))
    .map(reference => ({ text: reference.text, section: reference.targetSection, path: reference.targetPath, resolution: reference.resolution }))), [
    { text: "(1)", section: "1182", path: ["a", "1"], resolution: "local" },
    { text: "(25)", section: "1182", path: ["a", "25"], resolution: "official-source-only" }
  ], "A coordinated historical-note range skipped its written subsection (a) container.");
  const reviewedIna101References = fs.readFileSync(path.join(root, "sources", "legal", "ina-101-parenthetical-reference-review.tsv"), "utf8");
  assert.strictEqual(ina101ParentheticalReferenceReview(hydratedSource), reviewedIna101References, "INA 101 no longer matches the manually reviewed parenthetical-reference target inventory.");
  const ina101KReferences = statutoryNode(hydratedSource, "1101", ["a", "15", "K"]).references || [];
  assert.deepStrictEqual(plain(ina101KReferences.filter(reference => reference.ruleId === "embedded-a-shared-trailing-container").map(reference => ({ text: reference.text, section: reference.targetSection, path: reference.targetPath, resolution: reference.resolution }))), [
    { text: "(d)", section: "1184", path: ["d"], resolution: "local" },
    { text: "(p)", section: "1184", path: ["p"], resolution: "local" }
  ], "INA 101(a)(15)(K) did not bind subsections (d) and (p) to the written section 1184 container.");
  const headquartersAgreementReferences = (statutoryNode(hydratedSource, "1101", ["a", "15", "C", "ii"]).references || [])
    .filter(reference => reference.ruleId === "embedded-named-instrument-section")
    .map(reference => ({ text: reference.text, family: reference.family, volume: reference.targetVolume, page: reference.targetPage, path: reference.targetPath, resolution: reference.resolution }));
  assert.deepStrictEqual(plain(headquartersAgreementReferences), ["3", "4", "5"].map(number => ({
    text: `(${number})`, family: "statutes-at-large", volume: "61", page: "758", path: ["section-11", number], resolution: "official-source-only"
  })).concat([{ text: "11", family: "statutes-at-large", volume: "61", page: "758", path: ["section-11"], resolution: "official-source-only" }]), "INA 101(a)(15)(C)(ii) did not bind the three paragraph references and their section container to the Headquarters Agreement.");
  assert(!ina101ParentheticalReferenceReview(hydratedSource).includes("USC 8:11/"), "A Headquarters Agreement paragraph was guessed as a citation to 8 U.S.C. 11.");
  const h1b1SuchSectionReference = (statutoryNode(hydratedSource, "1184", ["b"]).references || []).find(reference => reference.text === "(b1)");
  assert.deepStrictEqual(plain({ section: h1b1SuchSectionReference?.targetSection, path: h1b1SuchSectionReference?.targetPath, resolution: h1b1SuchSectionReference?.resolution }), {
    section: "1101", path: ["a", "15", "H", "i", "b1"], resolution: "local"
  }, "The closest preceding ‘section’ antecedent did not resolve subclause (b1) to INA 101(a)(15)(H)(i)(b1).");
  const waiverNode = statutoryNode(hydratedSource, "1182", ["h"]);
  const waiverTargets = (waiverNode.references || []).filter(reference => reference.ruleId?.startsWith("embedded-")).map(reference => [reference.text, reference.targetPath.join("/"), reference.ruleId]);
  assert.deepStrictEqual(waiverTargets, [
    ["(A)(i)(I)", "a/2/A/i/I", "embedded-explicit-container"],
    ["(B)", "a/2/B", "embedded-explicit-container"],
    ["(D)", "a/2/D", "embedded-explicit-container"],
    ["(E)", "a/2/E", "embedded-explicit-container"],
    ["subsection (a)(2)", "a/2", "embedded-a-explicit-container-base"],
    ["(A)(i)(II)", "a/2/A/i/II", "embedded-such-container"]
  ], "INA 212(h) did not resolve its written embedded targets exactly.");
  const waiverChildTargets = (statutoryNode(hydratedSource, "1182", ["h", "1", "A", "i"]).references || [])
    .filter(reference => reference.ruleId === "embedded-such-container")
    .map(reference => [reference.text, reference.targetPath.join("/")]);
  assert.deepStrictEqual(waiverChildTargets, [["(D)(i)", "a/2/D/i"], ["(D)(ii)", "a/2/D/ii"]], "INA 212(h)(1)(A)(i) did not inherit the proved subsection antecedent.");
  assert(!(waiverNode.references || []).some(reference => /\bsuch subsection\b/i.test(reference.text)), "INA 212(h) still emits ‘such subsection’ as a link span.");
  assert(section1182ForEmbeddedReferences, "INA 212 is absent from the embedded-reference audit fixture.");
  const section1101Notes = hydratedSource.title8.sections.find(section => section.section === "1101").notes;
  const auditedNoteReference = (sectionNumber, noteId, offset) => hydratedSource.title8.sections
    .find(section => section.section === sectionNumber)?.notes.find(note => note.id === noteId || note.sourceNoteId === noteId)?.references.find(reference => reference.start === offset);
  const auditedNoteReferences = (sectionNumber, noteId, offsets) => offsets.map(offset => auditedNoteReference(sectionNumber, noteId, offset));
  const preservedRepealGroup = hydratedSource.historicalUsc.groupSources.find(section => section.section === "132 to 137–10");
  const repealedHeadingReferences = generatedReferences(preservedRepealGroup.heading, {
    ...sharedLegalContext, kind: "usc", title: "8", section: preservedRepealGroup.section,
    path: [], sourceField: "heading", sourceId: "preserved-repeal-group-heading"
  }, preservedRepealGroup.headingReferences || []);
  assert.deepStrictEqual(plain(repealedHeadingReferences.filter(reference => reference.ruleId?.startsWith("source-authority-section")).map(reference => ({ text: reference.text, volume: reference.targetVolume, page: reference.targetPage, path: reference.targetPath, resolution: reference.resolution }))), [
    ["403(a)(1)", ["section-403", "a", "1"]], ["(8)", ["section-403", "a", "8"]], ["(11)", ["section-403", "a", "11"]],
    ["(13)", ["section-403", "a", "13"]], ["(16)", ["section-403", "a", "16"]], ["(48)", ["section-403", "a", "48"]]
  ].map(([text, path]) => ({ text, volume: "66", page: "279", path, resolution: "official-source-only" })), "A historical source-authority section chain did not retain its exact Statutes at Large page and subdivision path.");
  assert.deepStrictEqual(plain(auditedNoteReferences("805", "8-801 to 810-note-5", [198, 215]).map(reference => ({ text: reference?.text, title: reference?.targetTitle, section: reference?.targetSection, path: reference?.targetPath, resolution: reference?.resolution }))), [
    { text: "section 1485(1)", title: "8", section: "1485", path: ["1"], resolution: "local" },
    { text: "(2)", title: "8", section: "1485", path: ["2"], resolution: "local" }
  ], "A continuation under a repealed Title 8 section was dropped because the target is absent from the current local hierarchy.");
  assert.deepStrictEqual(plain(auditedNoteReferences("1101", "8-1101-note-17", [20962, 20968, 20975]).map(reference => ({ text: reference?.text, congress: reference?.targetCongress, law: reference?.targetLaw, path: reference?.targetPath }))), [
    { text: "2(2)", congress: "104", law: "302", path: ["s2", "2"] },
    { text: "(3)", congress: "104", law: "302", path: ["s2", "3"] },
    { text: "section 309 of Pub. L. 104–208", congress: "104", law: "208", path: ["s309"] }
  ], "An amendment source authority reached across ‘to section’ and was replaced by the amended provision's Public Law authority.");
  assert.deepStrictEqual(plain(auditedNoteReferences("1182", "8-1182-note-78", [9100, 9113]).map(reference => ({ text: reference?.text, title: reference?.targetTitle, section: reference?.targetSection, path: reference?.targetPath }))), [
    { text: "1185(a)", title: "8", section: "1185", path: ["a"] },
    { text: "section 301 of title 3", title: "3", section: "301", path: [] }
  ], "A trailing numbered-title scope reached backward across a repeated ‘section’ group.");
  assert.deepStrictEqual(plain(auditedNoteReferences("1184", "8-1184-note-33", [957, 985, 1004]).map(reference => ({ text: reference?.text, title: reference?.targetTitle, section: reference?.targetSection, path: reference?.targetPath, rule: reference?.ruleId }))), [
    { text: "section 204(b)", title: "8", section: "1154", path: ["b"], rule: "embedded-named-act-section" },
    { text: "3 U.S.C. 1154(b)", title: "8", section: "1154", path: ["b"], rule: "source-bracket-editorial-correction" },
    { text: "8 U.S.C. 1154(b)", title: "8", section: "1154", path: ["b"], rule: "house-uslm-ref" }
  ], "An immediately adjacent House square-bracket correction did not govern the erroneous parenthetical citation and its Act-section parallel.");
  assert.deepStrictEqual(plain(auditedNoteReferences("1443a", "8-1443a-note-4", [178, 188]).map(reference => ({ text: reference?.text, section: reference?.targetSection, path: reference?.targetPath, resolution: reference?.resolution }))), [
    { text: "319(e)", section: "1430", path: ["e"], resolution: "local" },
    { text: "322(d)", section: "1433", path: ["d"], resolution: "local" }
  ], "A corpus-evidenced coordinated INA codification was not reusable in a later unbracketed historical note.");
  assert.deepStrictEqual(plain(auditedNoteReferences("1482", "8-1482-note-1", [488, 505, 510, 515, 520, 525, 533, 554, 573]).map(reference => ({ text: reference?.text, section: reference?.targetSection, path: reference?.targetPath }))), [
    ["section 1485(1)", "1485", ["1"]], ["(2)", "1485", ["2"]], ["(4)", "1485", ["4"]], ["(5)", "1485", ["5"]],
    ["(6)", "1485", ["6"]], ["(7)", "1485", ["7"]], ["(8)", "1485", ["8"]], ["section 1486(1)", "1486", ["1"]], ["(2)", "1486", ["2"]]
  ].map(([text, section, path]) => ({ text, section, path })), "A coordinated parenthetical list under a repealed Title 8 section lost one or more sibling continuations.");
  assert.deepStrictEqual(plain([
    ...auditedNoteReferences("1622", "8-1622-note-3", [155, 392]),
    ...auditedNoteReferences("1641", "8-1641-note-3", [611, 848])
  ].map(reference => ({ text: reference?.text, title: reference?.targetTitle, section: reference?.targetSection, path: reference?.targetPath, resolution: reference?.resolution }))), Array.from({ length: 4 }, (_, index) => ({
    text: "243(h)", title: "8", section: "1253", path: ["h"], resolution: index % 2 ? "unresolved" : "official-source-only"
  })), "Historical INA section 243(h) continuations did not reuse the corpus's former-section codification evidence.");
  const oldIna244AmendmentReference = auditedNoteReference("1641", "8-1641-note-3", 2709);
  assert.deepStrictEqual(plain({ text: oldIna244AmendmentReference?.text, title: oldIna244AmendmentReference?.targetTitle, section: oldIna244AmendmentReference?.targetSection, path: oldIna244AmendmentReference?.targetPath, resolution: oldIna244AmendmentReference?.resolution }), {
    text: "244(a)(3)", title: "8", section: "1254", path: ["a", "3"], resolution: "unresolved"
  }, "A historical suspension-of-deportation citation was redirected to current INA section 244/8 U.S.C. 1254a.");
  for (const [offset, path, resolution] of [[7332, ["a"], "official-source-only"], [10241, ["a", "3"], "local"]]) {
    const reference = auditedNoteReference("1101", "8-1101-note-17", offset);
    assert.deepStrictEqual(plain({ section: reference?.targetSection, path: reference?.targetPath, resolution: reference?.resolution }), {
      section: "1254", path, resolution
    }, "A former INA section 244 citation was redirected to current INA section 244/8 U.S.C. 1254a.");
  }
  const oldIna309Reference = auditedNoteReference("1409", "8-1409-note-7", 1170);
  assert.deepStrictEqual(plain({ section: oldIna309Reference?.targetSection, path: oldIna309Reference?.targetPath, resolution: oldIna309Reference?.resolution }), {
    section: "1409", path: ["a"], resolution: "unresolved"
  }, "An expressly historical version of INA section 309(a) was presented as the current local provision.");
  for (const reference of [oldIna244AmendmentReference, oldIna309Reference,
    auditedNoteReference("1622", "8-1622-note-3", 392), auditedNoteReference("1641", "8-1641-note-3", 848)]) {
    assert(reference.citationNote && /historical|verified|former/i.test(reference.citationNote), "An unverified historical destination must retain its explanatory notice.");
  }
  const ina404NoteReference = auditedNoteReference("1101", "8-1101-note-64", 2453);
  assert.deepStrictEqual(plain({ section: ina404NoteReference?.targetSection, path: ina404NoteReference?.targetPath, resolution: ina404NoteReference?.resolution }), {
    section: "1101", path: [], resolution: "official-source-only"
  }, "An INA provision located in a U.S. Code note was projected into the current section's nested path.");
  const procurementRecodification = auditedNoteReference("1157", "8-1157-note-12", 22258);
  assert.deepStrictEqual(plain({ title: procurementRecodification?.targetTitle, section: procurementRecodification?.targetSection, path: procurementRecodification?.targetPath }), {
    title: "41", section: "133", path: []
  }, "A named-Act citation ignored the explicit current U.S. Code recodification supplied by the source.");
  const tortureVictimActReference = auditedNoteReference("1182", "8-1182-note-3", 366);
  assert.deepStrictEqual(plain({ congress: tortureVictimActReference?.targetCongress, law: tortureVictimActReference?.targetLaw, path: tortureVictimActReference?.targetPath }), {
    congress: "102", law: "256", path: ["s3", "a"]
  }, "A References in Text statement did not transfer its exact Public Law identity to the named Act citation.");
  const appropriationsNoteLocator = auditedNoteReference("1186b", "8-1186b-note-10", 5038);
  assert.deepStrictEqual(plain({ section: appropriationsNoteLocator?.targetSection, path: appropriationsNoteLocator?.targetPath, resolution: appropriationsNoteLocator?.resolution }), {
    section: "1153", path: [], resolution: "official-source-only"
  }, "An exact U.S. Code note locator was discarded in favor of a generic named-Act search.");
  const alienRegistrationActReference = auditedNoteReference("1227", "8-1227-note-2", 1667);
  assert.deepStrictEqual(plain({ volume: alienRegistrationActReference?.targetVolume, page: alienRegistrationActReference?.targetPage, path: alienRegistrationActReference?.targetPath }), {
    volume: "54", page: "670", path: ["section-36", "a"]
  }, "A named historical Act ignored its exact Statutes at Large identity in References in Text.");
  const reformActAliasReference = auditedNoteReference("1364", "8-1364-note-8", 1360);
  assert.deepStrictEqual(plain({ congress: reformActAliasReference?.targetCongress, law: reformActAliasReference?.targetLaw, path: reformActAliasReference?.targetPath }), {
    congress: "99", law: "603", path: ["s402", "3", "A"]
  }, "A quoted short-title alias did not inherit its expressly written Public Law identity.");
  const ina322PreambleReference = hydratedSource.title8.sections.find(section => section.section === "1443a")?.preambleReferences.find(reference => reference.start === 434);
  assert.deepStrictEqual(plain({ section: ina322PreambleReference?.targetSection, path: ina322PreambleReference?.targetPath, resolution: ina322PreambleReference?.resolution }), {
    section: "1433", path: ["d"], resolution: "local"
  }, "A title-level prefix was retained as part of the Immigration and Nationality Act's name and obscured INA section 322(d).");
  const note1990ActReferences = section1101Notes[19].references.filter(reference => reference.start >= 3400 && reference.start < 3430 && ["(1)", "(2)", "(3)"].includes(reference.text));
  assert(note1990ActReferences.every(reference => reference.family === "usc" && reference.targetSection === "1153" && reference.targetPath[0] === "b"), "The 1990 effective-date note lost the INA 203(b) codification behind ‘such Act’.");
  const note1990SourceActReferences = section1101Notes[19].references.filter(reference => reference.start >= 10500 && reference.start < 10540 && ["(5)", "(13)"].includes(reference.text));
  assert(note1990SourceActReferences.every(reference => reference.family === "public-law" && reference.targetCongress === "101" && reference.targetLaw === "649" && reference.targetPath.slice(0, 2).map(token => token.replace(/^title-/, "t")).join("/") === "tVI/s603"), "The 1990 effective-date note treated source-Act section 603 as a current U.S.C. section.");
  const note1980SourceActReferences = section1101Notes[24].references.filter(reference => reference.start >= 880 && reference.start < 920 && ["(b)", "(c)", "(d)"].includes(reference.text) && reference.ruleId === "embedded-named-act-section");
  assert(note1980SourceActReferences.length === 3 && note1980SourceActReferences.every(reference => reference.family === "public-law" && reference.targetCongress === "96" && reference.targetLaw === "212" && reference.targetPath[0] === "s203"), "The 1980 effective-date note treated Refugee Act section 203 as current Title 8.");
  const note1977SourceActReferences = section1101Notes[26].references.filter(reference => reference.start >= 400 && reference.start < 440 && ["(b)(4)", "(d)"].includes(reference.text));
  assert(note1977SourceActReferences.every(reference => reference.family === "public-law" && reference.targetCongress === "94" && reference.targetLaw === "484" && reference.targetPath.slice(0, 2).join("/") === "tVI/s601"), "The 1977 effective-date note treated source-Act section 601 as current Title 8.");
  const noteIna101References = section1101Notes[94].references.filter(reference => /^\((?:O|P)\)/.test(reference.text));
  assert(noteIna101References.length === 4 && noteIna101References.every(reference => reference.targetSection === "1101" && reference.targetPath[0] === "a" && reference.targetPath[1] === "15"), "A historical INA 101 note target was not converted through the INA codification map.");
  const noteIna212References = hydratedSource.title8.sections.find(section => section.section === "1182").notes[13].references.filter(reference => /^\((?:IV|V|VI)\)\((?:bb|cc)\)$/.test(reference.text));
  assert(noteIna212References.length === 8 && noteIna212References.every(reference => reference.targetSection === "1182" && reference.targetPath.slice(0, 4).join("/") === "a/3/B/iv"), "Historical INA 212 subdivisions were emitted as nonexistent Title 8 section 212 targets.");
  const operativeHospitalReference = (statutoryNode(hydratedSource, "1182", ["m", "6"]).references || []).find(reference => reference.text === "(d)");
  assert.deepStrictEqual(plain({ title: operativeHospitalReference?.targetTitle, section: operativeHospitalReference?.targetSection, path: operativeHospitalReference?.targetPath }), { title: "42", section: "1395ww", path: ["d"] }, "The operative corpus treated the Social Security Act subsection (d) hospital as INA 212(d).");
  const crimeVictimReference = (statutoryNode(hydratedSource, "1367", ["d"]).references || []).find(reference => reference.text === "101(a)(15)(U)");
  assert.deepStrictEqual(plain(crimeVictimReference?.targetPath), ["a", "15", "U"], "A lowercased publisher parallel citation overrode the statutory path token written by the Act.");
  const malformedExclusionReferences = [
    ...statutoryNode(hydratedSource, "1182", ["d", "13", "B", "ii"]).references || [],
    ...statutoryNode(hydratedSource, "1255", ["l", "2", "B"]).references || []
  ].filter(reference => reference.text === "(10(E))");
  assert.strictEqual(malformedExclusionReferences.length, 2, "A reviewed malformed nested statutory citation was not retained at both source occurrences.");
  assert(malformedExclusionReferences.every(reference => reference.targetSection === "1182" && reference.targetPath.join("/") === "a/10/E" && reference.resolution === "local"), "A malformed nested statutory citation escaped its written subsection (a) container.");
  const medicaidEmergencyReferences = statutoryNode(hydratedSource, "1255a", ["h", "3", "B", "i", "I"]).references || [];
  assert.deepStrictEqual(plain(medicaidEmergencyReferences.filter(reference => [55, 97].includes(reference.start)).map(reference => ({ text: reference.text, title: reference.targetTitle, section: reference.targetSection, path: reference.targetPath }))), [
    { text: "1916(a)(2)(D)", title: "42", section: "1396o", path: ["a", "2", "D"] },
    { text: "42 U.S.C. 1396o(a)(2)(D)", title: "42", section: "1396o", path: ["a", "2", "D"] }
  ], "A truncated House Social Security Act citation overrode its complete printed parallel citation.");
  const paragraphOneReferences = statutoryNode(hydratedSource, "1160", ["f"]).references.filter(reference => reference.text === "(1)");
  assert.strictEqual(paragraphOneReferences.length, 2, "The two written paragraph (1) references in 8 U.S.C. 1160(f) were not retained.");
  assert(paragraphOneReferences.every(reference => reference.targetSection === "1255a" && reference.targetPath.join("/") === "h/1"), "A reference to paragraph (1) of 8 U.S.C. 1255a(h) inherited paragraph (3)'s intermediate path.");
  const absentCurrentClauseReference = statutoryNode(hydratedSource, "1154", ["a", "1", "B", "ii", "I"]).references.find(reference => reference.text === "(iii)");
  assert.deepStrictEqual(plain({ section: absentCurrentClauseReference?.targetSection, path: absentCurrentClauseReference?.targetPath, resolution: absentCurrentClauseReference?.resolution }), {
    section: "1153", path: ["a", "2", "A", "iii"], resolution: "official-source-only"
  }, "An exact publisher citation was discarded merely because its written subdivision is absent from the current local hierarchy.");
  const correctedSubsectionReference = statutoryNode(hydratedSource, "1375c", ["a", "1", "A"]).references.find(reference => reference.start === 138 && reference.ruleId === "house-editorial-correction");
  assert.deepStrictEqual(plain({ text: correctedSubsectionReference?.text, section: correctedSubsectionReference?.targetSection, path: correctedSubsectionReference?.targetPath, rule: correctedSubsectionReference?.ruleId }), {
    text: "(d)(2)", section: "1375c", path: ["b", "2"], rule: "house-editorial-correction"
  }, "A House parenthetical correction retained the erroneous subdivision tokens instead of the corrected written address.");
  for (const path of [["l", "1"], ["l", "3"]]) {
    assert((statutoryNode(hydratedSource, "1184", path).references || []).some(reference => reference.text === "(iii)" && reference.targetSection === "1182" && reference.targetPath.join("/") === "e/iii"), `INA 214(${path.join(")(")}) omitted the exact clause (iii) target of its written section antecedent.`);
  }
  const section1409References = (statutoryNode(hydratedSource, "1409", ["a"]).references || []).filter(reference => reference.targetSection === "1401" && /^\([cdeg]\)$/.test(reference.text));
  assert.deepStrictEqual(plain(section1409References.map(reference => reference.targetPath)), [["c"], ["d"], ["e"], ["g"]], "8 U.S.C. 1409(a) omitted its complete written list of section 1401 targets.");
  assert((statutoryNode(hydratedSource, "1424", ["a", "6"]).references || []).some(reference => reference.text === "(5)" && reference.targetPath.join("/") === "a/5"), "8 U.S.C. 1424(a)(6) omitted its exact reference to paragraph (a)(5).");
  const savingsClauseReference = (statutoryNode(hydratedSource, "1424", ["a"]).references || []).find(reference => reference.text === "405(b)");
  assert.deepStrictEqual(plain({ family: savingsClauseReference?.family, volume: savingsClauseReference?.targetVolume, page: savingsClauseReference?.targetPage, path: savingsClauseReference?.targetPath }), {
    family: "statutes-at-large", volume: "66", page: "280", path: ["section-405", "b"]
  }, "The operative INA savings-clause citation ignored its generic References in Text resolution.");
  const section1448References = (statutoryNode(hydratedSource, "1448", ["a"]).references || []).filter(reference => ["(5)(B)", "(5)(C)"].includes(reference.text));
  assert.deepStrictEqual(plain([...new Map(section1448References.map(reference => [reference.targetPath.join("/"), reference.targetPath])).values()]), [["a", "5", "B"], ["a", "5", "C"]], "8 U.S.C. 1448(a) omitted one of its two exact oath-clause targets.");
  const section1452References = (statutoryNode(hydratedSource, "1452", ["a"]).references || []).filter(reference => reference.targetSection === "1401" && /^\([cdeg]\)$/.test(reference.text));
  assert.deepStrictEqual(plain(section1452References.map(reference => reference.targetPath)), [["c"], ["d"], ["e"], ["g"]], "8 U.S.C. 1452(a) omitted its complete written list of section 1401 targets.");

  const navigableReferences = [];
  const collectNavigableReferences = value => {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) { value.forEach(collectNavigableReferences); return; }
    if (Number.isInteger(value.start) && Number.isInteger(value.end) && value.ruleId && value.resolution) navigableReferences.push(value);
    for (const child of Object.values(value)) collectNavigableReferences(child);
  };
  collectNavigableReferences(hydratedSource);
  const ambiguousPrintedRanges = navigableReferences.filter(reference => reference.ruleId === "ambiguous-antecedent");
  assert.strictEqual(ambiguousPrintedRanges.length, 2, "The exact reviewed malformed-range inventory changed.");
  assert(ambiguousPrintedRanges.every(reference => reference.text === "42 U.S.C. 2000e-2000e17" && reference.resolution === "unresolved" && reference.citationNote && !reference.officialUrl), "A malformed range must remain disclosed plain text without a fabricated target action.");
  const embeddedNavigableReferences = navigableReferences.filter(reference => reference.ruleId.startsWith("embedded-"));
  const evidencedNavigableReferences = navigableReferences.filter(reference => Number.isInteger(reference.evidenceId));
  assert.strictEqual(hydratedSource.legalReferenceEvidence.format, "indexed-arrays-v1", "Embedded-reference evidence was not compactly indexed for delivery.");
  assert(hydratedSource.legalReferenceMetadata.rules.every(rule => rule === "house-uslm-ref" || hydratedSource.legalReferenceEvidence.rules.includes(rule)), "The compact delivery rule dictionary omits a generated legal-reference rule.");
  assert.strictEqual(new Set(evidencedNavigableReferences.map(reference => reference.evidenceId)).size, hydratedSource.legalReferenceEvidence.records.length, "A generated embedded-reference evidence record is missing or orphaned.");
  // Several deterministic rules share the embedded-* namespace without
  // producing indexed AST evidence. Compare the actual pre-packing bindings,
  // including absent IDs, instead of inferring their contract from a rule name.
  assert.deepStrictEqual(referenceEvidenceBindings(hydratedSource), sourceEvidenceBindings, "A reference evidence binding changed during packing and hydration.");
  assert(evidencedNavigableReferences.every(reference => hydratedSource.legalReferenceEvidence.records[reference.evidenceId]), "A delivered reference evidence ID has no indexed record.");
  const goldenReferenceFixtures = JSON.parse(fs.readFileSync(path.join(root, "tools", "fixtures", "legal-reference-golden.json"), "utf8"));
  assert.strictEqual(goldenReferenceFixtures.schemaVersion, 1, "Unexpected legal-reference fixture schema.");
  const browserReferenceContext = { globalThis: null };
  browserReferenceContext.globalThis = browserReferenceContext;
  vm.createContext(browserReferenceContext);
  new vm.Script(scriptBody(full.html, "inaSearchEmbeddedReferencesRuntime"), { filename: "inaSearchEmbeddedReferencesRuntime" }).runInContext(browserReferenceContext);
  new vm.Script(scriptBody(full.html, "inaSearchLegalReferencesRuntime"), { filename: "inaSearchLegalReferencesRuntime" }).runInContext(browserReferenceContext);
  const embeddedParserFixture = "subparagraphs (A)(i)(I), (B), (D), and (E) of subsection (a)(2); subparagraph (A)(i)(II) of such subsection; clauses (i) and (ii) of preceding subparagraph";
  assert.deepStrictEqual(
    plain(browserReferenceContext.INASearchEmbeddedReferences.parseEmbeddedReferenceAst(embeddedParserFixture)),
    plain(embeddedReferences.parseEmbeddedReferenceAst(embeddedParserFixture)),
    "The Node and embedded-browser parsers produced different statutory-reference syntax trees."
  );
  const sharedContainerFixture = "paragraphs (3)(A)(i)(I), (3)(A)(ii), (3)(A)(iii), (3)(C), and clauses (i) and (ii) of paragraph (3)(E) of such subsection";
  const sharedContainerCandidates = embeddedReferences.parseEmbeddedReferences(sharedContainerFixture);
  assert.deepStrictEqual(plain(sharedContainerCandidates.map(candidate => ({
    text: candidate.text,
    members: candidate.members.map(member => member.text),
    base: candidate.base.text,
    sharedTrailingContainer: Boolean(candidate.sharedTrailingContainer)
  }))), [
    {
      text: sharedContainerFixture,
      members: ["(3)(A)(i)(I)", "(3)(A)(ii)", "(3)(A)(iii)", "(3)(C)"],
      base: "such subsection",
      sharedTrailingContainer: true
    },
    {
      text: "clauses (i) and (ii) of paragraph (3)(E)",
      members: ["(i)", "(ii)"],
      base: "paragraph (3)(E)",
      sharedTrailingContainer: false
    },
    {
      text: "paragraph (3)(E) of such subsection",
      members: ["(3)(E)"],
      base: "such subsection",
      sharedTrailingContainer: false
    }
  ], "A coordinated named-unit list did not retain its shared trailing container and exact member spans.");
  assert.deepStrictEqual(
    plain(browserReferenceContext.INASearchEmbeddedReferences.parseEmbeddedReferences(sharedContainerFixture)),
    plain(sharedContainerCandidates),
    "The Node and embedded-browser parsers disagree on a shared trailing-container reference."
  );
  const nestedSharedContainerFixture = "paragraph (1) through (25) and paragraphs (30) and (31) of subsection (a) of this section";
  const nestedSharedContainerCandidate = embeddedReferences.parseEmbeddedReferences(nestedSharedContainerFixture)[0];
  assert.deepStrictEqual(plain({
    text: nestedSharedContainerCandidate.text,
    members: nestedSharedContainerCandidate.members.map(member => member.text),
    base: nestedSharedContainerCandidate.base.text,
    trailingContainer: nestedSharedContainerCandidate.trailingContainerSpan.text,
    sharedTrailingContainer: nestedSharedContainerCandidate.sharedTrailingContainer
  }), {
    text: nestedSharedContainerFixture,
    members: ["(1)", "(25)"],
    base: "subsection (a)",
    trailingContainer: "this section",
    sharedTrailingContainer: true
  }, "A coordinated list skipped its structurally matching intermediate container.");
  const simplifyGoldenReference = reference => ({
    text: reference.text,
    family: reference.family,
    ruleId: reference.ruleId,
    resolution: reference.resolution,
    targetSection: reference.targetSection || "",
    targetPath: reference.targetPath || [],
    provenance: reference.provenance,
    policyScopeId: reference.policyScopeId || ""
  });
  for (const fixture of goldenReferenceFixtures.cases) {
    const context = { ...sharedLegalContext, ...fixture.context, sourceId: `golden-${fixture.id}` };
    if (fixture.extraUscPaths) context.uscPaths = new Set([...sharedLegalContext.uscPaths, ...fixture.extraUscPaths]);
    const nodeReferences = generatedReferences(fixture.text, context).map(simplifyGoldenReference);
    const browserReferences = browserReferenceContext.INASearchLegalReferences.generatedReferences(fixture.text, context).map(simplifyGoldenReference);
    assert.deepStrictEqual(plain(nodeReferences), fixture.expected, `${fixture.id}: Node legal-reference result differs from the reviewed fixture.`);
    assert.deepStrictEqual(plain(browserReferences), fixture.expected, `${fixture.id}: browser legal-reference result differs from the reviewed fixture.`);
  }
  const spacedInaReferences = generatedReferences("INA 212(a) (3)(A), (3)(B), and (3)(C)", {
    ...sharedLegalContext, kind: "cfr", title: "22", part: "41", section: "41.21", path: [], sourceId: "spaced-ina-fixture"
  }).filter(reference => reference.ruleId.startsWith("explicit-ina"));
  assert.deepStrictEqual(plain(spacedInaReferences.map(reference => ({ text: reference.text, section: reference.targetSection, path: reference.targetPath, rule: reference.ruleId }))), [
    { text: "INA 212(a) (3)(A)", section: "1182", path: ["a", "3", "A"], rule: "explicit-ina" },
    { text: "(3)(B)", section: "1182", path: ["a", "3", "B"], rule: "explicit-ina-continuation" },
    { text: "(3)(C)", section: "1182", path: ["a", "3", "C"], rule: "explicit-ina-continuation" }
  ], "Whitespace between valid INA citation units or a sibling continuation broke the citation chain.");
  const spacedCfrReferences = generatedReferences("8 CFR 204.6(j) (2) and (3)", {
    ...sharedLegalContext, kind: "cfr", title: "8", part: "204", section: "204.6", path: [], sourceId: "spaced-cfr-fixture"
  }).filter(reference => reference.ruleId.startsWith("explicit-cfr"));
  assert.deepStrictEqual(plain(spacedCfrReferences.map(reference => ({ text: reference.text, section: reference.targetSection, path: reference.targetPath, rule: reference.ruleId }))), [
    { text: "8 CFR 204.6(j) (2)", section: "204.6", path: ["j", "2"], rule: "explicit-cfr" },
    { text: "(3)", section: "204.6", path: ["j", "3"], rule: "explicit-cfr-continuation" }
  ], "Whitespace between valid CFR citation units or a sibling continuation broke the citation chain.");
  const cfrSectionWordReference = generatedReferences("8 CFR section 210.1(j)", {
    ...sharedLegalContext, kind: "usc", title: "8", section: "1160", path: [], sourceId: "cfr-section-word-fixture"
  }).find(reference => reference.ruleId === "explicit-cfr");
  assert.deepStrictEqual(plain({ text: cfrSectionWordReference?.text, title: cfrSectionWordReference?.targetTitle, section: cfrSectionWordReference?.targetSection, path: cfrSectionWordReference?.targetPath }), {
    text: "8 CFR section 210.1(j)", title: "8", section: "210.1", path: ["j"]
  }, "The optional word ‘section’ broke an otherwise explicit CFR citation.");
  const titledAuthorityListReferences = generatedReferences("6 U.S.C. 112(a)(2), 112(a)(3), 112(b)(1), 112(e), 202, 251; 8 U.S.C. 1103, 1182.", {
    ...sharedLegalContext, kind: "cfr", title: "8", section: "236.1", path: [], sourceId: "titled-authority-list-fixture"
  }).filter(reference => reference.ruleId.startsWith("explicit-usc"));
  assert.deepStrictEqual(plain(titledAuthorityListReferences.map(reference => ({ text: reference.text, title: reference.targetTitle, section: reference.targetSection, path: reference.targetPath }))), [
    ["6 U.S.C. 112(a)(2)", "6", "112", ["a", "2"]], ["112(a)(3)", "6", "112", ["a", "3"]],
    ["112(b)(1)", "6", "112", ["b", "1"]], ["112(e)", "6", "112", ["e"]], ["202", "6", "202", []],
    ["251", "6", "251", []], ["8 U.S.C. 1103", "8", "1103", []], ["1182", "8", "1182", []]
  ].map(([text, title, section, path]) => ({ text, title, section, path })), "A written U.S.C. title designator did not govern its complete coordinated authority list or leaked across a semicolon.");
  const alphanumericCfrSectionReference = generatedReferences("8 CFR 274a.12(b)(20)", {
    ...sharedLegalContext, kind: "cfr", title: "8", section: "103.2", path: [], sourceId: "alphanumeric-cfr-fixture"
  }).find(reference => reference.ruleId === "explicit-cfr");
  assert.deepStrictEqual(plain({ section: alphanumericCfrSectionReference?.targetSection, path: alphanumericCfrSectionReference?.targetPath, resolution: alphanumericCfrSectionReference?.resolution }), {
    section: "274a.12", path: ["b", "20"], resolution: "local"
  }, "An alphanumeric CFR part prefix was truncated before its decimal section number.");
  const currentTitleSectionSymbolReference = generatedReferences("See § 103.3(a)(1)(v).", {
    ...sharedLegalContext, kind: "cfr", title: "8", section: "103.2", path: [], sourceId: "current-cfr-symbol-fixture"
  }).find(reference => reference.ruleId === "explicit-cfr");
  assert.deepStrictEqual(plain({ text: currentTitleSectionSymbolReference?.text, title: currentTitleSectionSymbolReference?.targetTitle, section: currentTitleSectionSymbolReference?.targetSection, path: currentTitleSectionSymbolReference?.targetPath }), {
    text: "§ 103.3(a)(1)(v)", title: "8", section: "103.3", path: ["a", "1", "v"]
  }, "A CFR section-symbol citation did not inherit the current regulation title.");
  const publicLawSourceAuthorityReferences = generatedReferences("sec. 341 (a) and (b), Pub. L. 103-182, 107 Stat. 2057", {
    ...sharedLegalContext, kind: "cfr", title: "29", section: "504.1", path: [], sourceId: "public-law-source-authority-fixture"
  }).filter(reference => reference.ruleId.startsWith("source-authority-section"));
  assert.deepStrictEqual(plain(publicLawSourceAuthorityReferences.map(reference => ({ text: reference.text, congress: reference.targetCongress, law: reference.targetLaw, path: reference.targetPath }))), [
    { text: "341 (a)", congress: "103", law: "182", path: ["s341", "a"] },
    { text: "(b)", congress: "103", law: "182", path: ["s341", "b"] }
  ], "A CFR source-authority section chain did not inherit its following Public Law identity.");

  const fixtureContext = {
    ...sharedLegalContext,
    kind: "usc", title: "8", section: "1154", path: ["b", "1", "A"], sourceId: "fixture",
    inaMap: new Map([["204", { inaSection: "204", uscSection: "1154" }]]),
    uscPaths: new Set([...sharedLegalContext.uscPaths, "1154:b/1", "1154:b/2", "1154:a/2"])
  };
  const familyFixture = "8 U.S.C. 1154(b); INA 204(b); 8 CFR 214.2(h); Pub. L. 104-208; 110 Stat. 3009; 87 FR 70715.";
  const familyReferences = generatedReferences(familyFixture, fixtureContext);
  assert.deepStrictEqual([...new Set(familyReferences.map(reference => reference.family))].sort(), ["cfr", "federal-register", "ina", "public-law", "statutes-at-large", "usc"], "A supported legal citation family was not generated.");
  assert(familyReferences.every(reference => familyFixture.slice(reference.start, reference.end) === reference.text), "An explicit citation fixture lost its exact source span.");
  const relativeFixture = "paragraphs (1) and (2) of this subsection; (a)(2) of this section; such paragraph";
  const relativeAudit = { suppressedSelfReferences: 0, suppressedByRule: {}, suppressedByFamily: {}, embeddedCandidates: 0, embeddedByStatus: {}, embeddedByRule: {}, embeddedIssues: [] };
  const relativeReferences = generatedReferences(relativeFixture, { ...fixtureContext, referenceAudit: relativeAudit });
  assert.deepStrictEqual(relativeReferences.filter(reference => reference.ruleId === "embedded-a-shared-trailing-container").map(reference => reference.targetPath), [["b", "1"], ["b", "2"]], "A contextual statutory list did not produce a separate target for each written unit.");
  assert(relativeReferences.some(reference => reference.ruleId === "context-path-this-section" && reference.targetPath.join("/") === "a/2"), "A chained path relative to this section was not resolved.");
  assert(!relativeReferences.some(reference => reference.text === "such paragraph" || reference.ruleId === "ambiguous-antecedent"), "An uncertain antecedent was emitted as a navigable reference.");
  assert(relativeAudit.embeddedIssues.some(issue => issue.text === "such paragraph" && issue.status === "unresolved"), "An uncertain antecedent was not retained in the non-navigable build audit.");
  const exactOfficialOnlyReference = generatedReferences("See (h)(10)(iv)(B) of this section.", fixtureContext).find(reference => reference.ruleId === "context-path-this-section");
  assert(exactOfficialOnlyReference && exactOfficialOnlyReference.resolution === "official-source-only" && exactOfficialOnlyReference.targetPath.join("/") === "h/10/iv/B", "An exact contextual citation outside the local corpus lost its official-source link.");
  const bareSelfAudit = { suppressedSelfReferences: 0, suppressedByRule: {}, suppressedByFamily: {} };
  assert.strictEqual(generatedReferences("Transport is forbidden by this section.", { ...fixtureContext, referenceAudit: bareSelfAudit }).length, 0, "A bare reference to its own section remains clickable.");
  assert.strictEqual(bareSelfAudit.suppressedByRule["context-this-unit"], 1, "The bare self-reference was not recorded in the build audit.");
  const ancestorSelfAudit = { suppressedSelfReferences: 0, suppressedByRule: {}, suppressedByFamily: {} };
  assert.strictEqual(generatedReferences("See (b)(1) of this section.", { ...fixtureContext, suppressSelfReferences: true, referenceAudit: ancestorSelfAudit }).length, 0, "A verified link to the current operative unit's ancestor remains clickable.");
  assert.strictEqual(ancestorSelfAudit.suppressedByRule["context-path-this-section"], 1, "The resolved ancestor self-reference was not recorded in the build audit.");
  const title8ActReference = generatedReferences("For purposes of the Act, this section applies.", { ...fixtureContext, kind: "cfr", title: "8", chapter: "I", part: "214", section: "214.2", path: ["h"] });
  assert(!title8ActReference.some(reference => reference.text.toLowerCase() === "the act"), "A bare ‘the Act’ phrase was emitted as an inline reference.");
  assert(!title8ActReference.some(reference => reference.text.toLowerCase() === "this section"), "A bare CFR self-reference remains clickable.");
  const actFixtureContext = { ...sharedLegalContext, kind: "cfr", title: "8", chapter: "I", part: "245", section: "245.1", path: ["b", "4", "ii"], sourceId: "act-fixture" };
  const actSectionFixture = "A special immigrant as defined in section 101(a)(27)(H) or (J) of the Act;";
  const actSectionReferences = generatedReferences(actSectionFixture, actFixtureContext)
    .filter(reference => reference.ruleId === "context-cfr-ina-act-section");
  assert.deepStrictEqual(plain(actSectionReferences.map(reference => ({ text: reference.text, inaSection: reference.inaSection, targetSection: reference.targetSection, targetPath: reference.targetPath, resolution: reference.resolution }))), [
    { text: "section 101(a)(27)(H)", inaSection: "101", targetSection: "1101", targetPath: ["a", "27", "H"], resolution: "local" },
    { text: "(J) of the Act", inaSection: "101", targetSection: "1101", targetPath: ["a", "27", "J"], resolution: "local" }
  ], "A CFR citation with an abbreviated alternative did not resolve each exact INA target separately.");
  const multiLevelContinuationFixture = "section 101(a)(15)(A)(i), (G)(i), and (N) of the Act";
  assert.deepStrictEqual(plain(generatedReferences(multiLevelContinuationFixture, { ...actFixtureContext, part: "214" })
    .filter(reference => reference.ruleId === "context-cfr-ina-act-section")
    .map(reference => reference.targetPath)), [["a", "15", "A", "i"], ["a", "15", "G", "i"], ["a", "15", "N"]], "Abbreviated INA alternatives were attached to the wrong structural depth.");
  const omittedSectionWordActReferences = generatedReferences("eligible under 203(b)(1), 203(b)(2), or 203(b)(3) of the Act", { ...actFixtureContext, part: "204" })
    .filter(reference => reference.ruleId === "context-cfr-ina-act-section");
  assert.deepStrictEqual(plain(omittedSectionWordActReferences.map(reference => ({ text: reference.text, section: reference.targetSection, path: reference.targetPath }))), [
    { text: "203(b)(1)", section: "1153", path: ["b", "1"] },
    { text: "203(b)(2)", section: "1153", path: ["b", "2"] },
    { text: "203(b)(3) of the Act", section: "1153", path: ["b", "3"] }
  ], "An INA citation list expressly governed by ‘of the Act’ required a redundant written ‘section’ prefix.");
  const invalidContinuationReferences = generatedReferences("section 101(a)(27)(H) or (ZZ) of the Act", actFixtureContext)
    .filter(reference => reference.ruleId === "context-cfr-ina-act-section");
  assert.deepStrictEqual(invalidContinuationReferences.map(reference => reference.text), ["section 101(a)(27)(H)"], "An abbreviated INA target absent from the indexed statute was guessed from its typography.");
  assert(!generatedReferences("section 1110(b) of the Act", { ...actFixtureContext, title: "20", part: "416", section: "416.250" }).some(reference => reference.ruleId === "context-cfr-ina-act-section"), "A Social Security Act reference was mistaken for an INA reference outside an INA-defined CFR scope.");
  assert(!generatedReferences("section 3 of the Act of February 5, 1917", actFixtureContext).some(reference => reference.ruleId === "context-cfr-ina-act-section"), "A citation to a named historical Act was mistaken for an INA citation merely because it appears in Title 8 CFR.");
  assert(generatedReferences("section 101(a)(27)(H) of the Immigration and Nationality Act", { ...actFixtureContext, title: "28", part: "65" }).some(reference => reference.ruleId === "embedded-named-act-section" && reference.family === "usc" && reference.targetTitle === "8" && reference.targetSection === "1101" && reference.targetPath.join("/") === "a/27/H"), "A CFR citation naming the Immigration and Nationality Act explicitly was not recognized across titles.");
  const embeddedActReferences = generatedReferences("paragraphs (15)(A) or (15)(G) of section 101(a) of the Act", actFixtureContext)
    .filter(reference => reference.ruleId === "embedded-explicit-container");
  assert.deepStrictEqual(plain(embeddedActReferences.map(reference => ({ section: reference.targetSection, path: reference.targetPath }))), [
    { section: "1101", path: ["a", "15", "A"] },
    { section: "1101", path: ["a", "15", "G"] }
  ], "An embedded unit list did not inherit its expressly written INA base.");
  const immactReferences = generatedReferences("subsections (b)(2)(B) and (b)(2)(C) of section 301 of IMMACT 90", actFixtureContext)
    .filter(reference => reference.ruleId === "embedded-named-act-section");
  assert.deepStrictEqual(plain(immactReferences.map(reference => ({ congress: reference.targetCongress, law: reference.targetLaw, path: reference.targetPath }))), [
    { congress: "101", law: "649", path: ["section-301", "b", "2", "B"] },
    { congress: "101", law: "649", path: ["section-301", "b", "2", "C"] },
    { congress: "101", law: "649", path: ["section-301"] }
  ], "IMMACT 90 embedded references were not assigned to Public Law 101-649.");
  const noteFixtureContext = { ...sharedLegalContext, kind: "usc", title: "8", section: "1101", path: [], sourceId: "note-authority-fixture", sourceKind: "usc-note" };
  const suchInaActReferences = generatedReferences("under the Immigration and Nationality Act, paragraphs (1), (2), or (3) of section 203(b) of such Act", noteFixtureContext)
    .filter(reference => reference.ruleId === "embedded-named-act-section" && /^\(\d\)$/.test(reference.text));
  assert.deepStrictEqual(plain(suchInaActReferences.map(reference => ({ section: reference.targetSection, path: reference.targetPath }))), [
    { section: "1153", path: ["b", "1"] },
    { section: "1153", path: ["b", "2"] },
    { section: "1153", path: ["b", "3"] }
  ], "‘Such Act’ did not retain its expressly named INA antecedent and codification.");
  const thisPublicLawContext = { ...noteFixtureContext, enclosingAuthority: { family: "public-law", title: "96", section: "212", path: ["tII", "s204"] } };
  const thisPublicLawReferences = generatedReferences("subsections (b), (c), and (d) of section 203 of this Act", thisPublicLawContext)
    .filter(reference => reference.ruleId === "embedded-named-act-section" && reference.text.startsWith("("));
  assert.deepStrictEqual(plain(thisPublicLawReferences.map(reference => ({ congress: reference.targetCongress, law: reference.targetLaw, path: reference.targetPath }))), [
    { congress: "96", law: "212", path: ["s203", "b"] },
    { congress: "96", law: "212", path: ["s203", "c"] },
    { congress: "96", law: "212", path: ["s203", "d"] }
  ], "‘This Act’ did not inherit the enclosing statutory-note Public Law.");
  // This fixture exercises an absent Code number. The expanded archival
  // corpus now includes former §601; collisions are covered separately by
  // the actual 1977 note above and test-act-authority-boundaries.js.
  const absentSectionContext = { ...noteFixtureContext, uscSections: new Map(noteFixtureContext.uscSections) };
  absentSectionContext.uscSections.delete("8:601");
  const sourceActReferences = generatedReferences("subsections (b)(4) and (d) of section 601 [amending this section]", { ...absentSectionContext, enclosingAuthority: { family: "public-law", title: "94", section: "484", path: ["tVI", "s602"] } })
    .filter(reference => reference.ruleId === "embedded-named-act-section");
  assert.deepStrictEqual(plain(sourceActReferences.map(reference => ({ congress: reference.targetCongress, law: reference.targetLaw, path: reference.targetPath }))), [
    { congress: "94", law: "484", path: ["tVI", "s601", "b", "4"] },
    { congress: "94", law: "484", path: ["tVI", "s601", "d"] }
  ], "A historical section absent from Title 8 did not inherit the enclosing statutory-note authority.");
  const abbreviatedPublicLawReferences = generatedReferences("sections 302(e)(4), (5) and 308(b) of Pub. L. 102–232 effective as if included in the enactment of the Immigration Act of 1990", noteFixtureContext)
    .filter(reference => reference.ruleId === "embedded-named-act-section");
  assert.deepStrictEqual(plain(abbreviatedPublicLawReferences.map(reference => ({ congress: reference.targetCongress, law: reference.targetLaw, path: reference.targetPath }))), [
    { congress: "102", law: "232", path: ["s302", "e", "4"] },
    { congress: "102", law: "232", path: ["s302", "e", "5"] },
    { congress: "102", law: "232", path: ["s308", "b"] }
  ], "An abbreviated Pub. L. scope was consumed as a generic named-Act title.");
  const publicLawBeforeDistantContext = generatedReferences("Amendment by section 671(c)(5), (6) of Pub. L. 104–208 effective as if included in an earlier enactment [see section 1189 of this title]", { ...noteFixtureContext, section: "1228" })
    .filter(reference => reference.ruleId === "embedded-named-act-section");
  assert.deepStrictEqual(plain(publicLawBeforeDistantContext.map(reference => ({ congress: reference.targetCongress, law: reference.targetLaw, path: reference.targetPath }))), [
    { congress: "104", law: "208", path: ["s671", "c", "5"] },
    { congress: "104", law: "208", path: ["s671", "c", "6"] }
  ], "A later contextual citation overrode an expressly written Public Law target.");
  const uncodifiedActContext = {
    ...noteFixtureContext,
    namedActPublicLaws: new Map([["refugee education assistance act of 1980", { congress: "96", law: "422" }]]),
    actSectionCodifications: new Map([["101", { family: "usc", title: "8", section: "1101", path: [] }]])
  };
  const codeNoteLocatorReference = generatedReferences("Sections 501(a) and (b) of the Refugee Education Assistance Act of 1980 (8 U.S.C. 1522 note)", uncodifiedActContext)
    .filter(reference => reference.ruleId === "embedded-named-act-section");
  assert.deepStrictEqual(plain(codeNoteLocatorReference.map(reference => ({ congress: reference.targetCongress, law: reference.targetLaw, path: reference.targetPath }))), [
    { congress: "96", law: "422", path: ["s501", "a"] },
    { congress: "96", law: "422", path: ["s501", "b"] }
  ], "A U.S. Code note locator was mistaken for a codification of the named Act.");
  const nearbyActAntecedentReference = generatedReferences("For purposes of the Refugee Education Assistance Act of 1980, section 101(3) of such Act applies.", uncodifiedActContext)
    .find(reference => reference.ruleId === "embedded-named-act-section" && reference.text === "101(3)");
  assert.deepStrictEqual(plain({ congress: nearbyActAntecedentReference?.targetCongress, law: nearbyActAntecedentReference?.targetLaw, path: nearbyActAntecedentReference?.targetPath }), {
    congress: "96", law: "422", path: ["s101", "3"]
  }, "A nearby named-Act antecedent yielded to an unrelated global section-number codification.");
  const sameCitationCodification = generatedReferences("agriculture as defined in sec. 3(f) of the Fair Labor Standards Act of 1938, as amended (FLSA), at 29 U.S.C. 203(f)", { ...noteFixtureContext, kind: "cfr", title: "20", section: "655.103" })
    .find(reference => reference.ruleId === "embedded-named-act-section" && reference.text === "3(f)");
  assert.deepStrictEqual(plain({ title: sameCitationCodification?.targetTitle, section: sameCitationCodification?.targetSection, path: sameCitationCodification?.targetPath }), {
    title: "29", section: "203", path: ["f"]
  }, "A named-Act citation ignored an exact matching U.S. Code path stated later in the same citation.");
  const editionYearReference = generatedReferences("Section 101(a) of that Act, 20 U.S.C. 1001(a)(2000), provides", { ...noteFixtureContext, kind: "cfr", title: "20", section: "656.40" })
    .find(reference => reference.ruleId === "explicit-usc");
  assert.deepStrictEqual(plain(editionYearReference?.targetPath), ["a"], "A trailing U.S. Code edition year was treated as a nested statutory path.");
  const iiriraDivisionReference = generatedReferences("section 309(f)(1) of the Illegal Immigration Reform and Immigrant Responsibility Act of 1996", {
    ...noteFixtureContext,
    kind: "cfr",
    namedActPublicLaws: new Map([["illegal immigration reform and immigrant responsibility act of 1996", { congress: "104", law: "208" }]])
  }).find(reference => reference.ruleId === "embedded-named-act-section");
  assert.deepStrictEqual(plain({ congress: iiriraDivisionReference?.targetCongress, law: iiriraDivisionReference?.targetLaw, path: iiriraDivisionReference?.targetPath }), {
    congress: "104", law: "208", path: ["division-C", "s309", "f", "1"]
  }, "A learned IIRIRA Public Law identity dropped its Division C nesting.");
  const explicitDivisionPublicLawReference = generatedReferences("section 305(a) of division C of Public Law 104-208", noteFixtureContext)
    .find(reference => reference.ruleId === "embedded-named-act-section");
  assert.deepStrictEqual(plain({ congress: explicitDivisionPublicLawReference?.targetCongress, law: explicitDivisionPublicLawReference?.targetLaw, path: explicitDivisionPublicLawReference?.targetPath }), {
    congress: "104", law: "208", path: ["division-C", "s305", "a"]
  }, "An expressly written Public Law division was omitted from its section target.");
  const bareTitleSectionReference = generatedReferences("section 1101(a)(15)(U) of this title", {
    ...sharedLegalContext, kind: "usc", title: "8", section: "1367", path: ["d"], sourceId: "bare-title-section-fixture"
  }).find(reference => reference.ruleId === "context-bare-trailing-title-section");
  assert.deepStrictEqual(plain({ title: bareTitleSectionReference?.targetTitle, section: bareTitleSectionReference?.targetSection, path: bareTitleSectionReference?.targetPath, resolution: bareTitleSectionReference?.resolution }), {
    title: "8", section: "1101", path: ["a", "15", "U"], resolution: "local"
  }, "A bare numeric section address expressly scoped to this title was not recognized.");
  const lowercaseExplicitReference = generatedReferences("8 U.S.C. 1101(a)(15)(u)", {
    ...sharedLegalContext, kind: "usc", title: "8", section: "1367", path: ["d"], sourceId: "lowercase-usc-fixture"
  }).find(reference => reference.ruleId === "explicit-usc");
  assert.deepStrictEqual(plain({ path: lowercaseExplicitReference?.targetPath, resolution: lowercaseExplicitReference?.resolution }), {
    path: ["a", "15", "U"], resolution: "local"
  }, "A case-variant publisher citation did not canonicalize to the sole matching local statutory path.");
  const bracketedPublicLawReference = generatedReferences("paragraph (1) of section 305(j) of such Act [Pub. L. 102–232, amending another section]", noteFixtureContext)
    .find(reference => reference.ruleId === "embedded-named-act-section" && reference.text === "(1)");
  assert.deepStrictEqual(plain({ congress: bracketedPublicLawReference?.targetCongress, law: bracketedPublicLawReference?.targetLaw, path: bracketedPublicLawReference?.targetPath }), {
    congress: "102", law: "232", path: ["s305", "j", "1"]
  }, "An anaphoric Act section ignored its exact following Public Law anchor.");
  const definedHospitalReference = generatedReferences("a subsection (d) hospital (as defined in 42 U.S.C. 1395ww(d)(1)(B))", { ...sharedLegalContext, kind: "usc", title: "8", section: "1182", path: ["m", "6"], sourceId: "defined-hospital-fixture" })
    .find(reference => reference.ruleId === "embedded-inferred-unit" && reference.text === "(d)");
  assert.deepStrictEqual(plain({ title: definedHospitalReference?.targetTitle, section: definedHospitalReference?.targetSection, path: definedHospitalReference?.targetPath }), { title: "42", section: "1395ww", path: ["d"] }, "A defined statutory term ignored its following exact codification anchor.");
  const bracketedParallelReference = generatedReferences("section 243(h) of such Act [8 U.S.C. 1253(h)]", { ...sharedLegalContext, kind: "usc", title: "8", section: "1612", path: ["a", "2", "A", "iii"], sourceId: "bracketed-parallel-fixture" })
    .find(reference => reference.ruleId === "embedded-named-act-section" && reference.text === "243(h)");
  assert.deepStrictEqual(plain({ title: bracketedParallelReference?.targetTitle, section: bracketedParallelReference?.targetSection, path: bracketedParallelReference?.targetPath }), { title: "8", section: "1253", path: ["h"] }, "An anaphoric Act section ignored its exact following codification anchor.");
  const referencedActFixture = generatedReferences("section 405(b) of this Act", {
    ...sharedLegalContext, kind: "usc", title: "8", section: "1424", path: ["a"], sourceId: "referenced-act-fixture",
    actSectionTargets: new Map([["405:b", { family: "statutes-at-large", title: "66", section: "280", path: ["section-405", "b"] }]])
  }).find(reference => reference.family === "statutes-at-large" && reference.targetVolume === "66" && reference.targetPage === "280");
  assert.deepStrictEqual(plain({ family: referencedActFixture?.family, volume: referencedActFixture?.targetVolume, page: referencedActFixture?.targetPage, path: referencedActFixture?.targetPath }), {
    family: "statutes-at-large", volume: "66", page: "280", path: ["section-405", "b"]
  }, "A this-Act citation ignored the exact mapping supplied by its References in Text note.");
  const uniqueCodificationFixture = generatedReferences("section 1916(a)(2)(B) of such Act", {
    ...sharedLegalContext, kind: "usc", title: "8", section: "1255a", path: ["h", "3", "B", "i", "II"], sourceId: "unique-codification-fixture",
    actSectionCodifications: new Map([["1916", { family: "usc", title: "42", section: "1396o", path: [] }]])
  }).find(reference => reference.ruleId === "embedded-named-act-section");
  assert.deepStrictEqual(plain({ title: uniqueCodificationFixture?.targetTitle, section: uniqueCodificationFixture?.targetSection, path: uniqueCodificationFixture?.targetPath }), {
    title: "42", section: "1396o", path: ["a", "2", "B"]
  }, "A uniquely evidenced Act-to-USC codification did not carry a sibling subdivision continuation.");
  const impreciseUnitReferences = generatedReferences("paragraphs (c), (d), (e), and (g) of section 1401", { ...sharedLegalContext, kind: "usc", title: "8", section: "1409", path: ["a"], sourceId: "imprecise-unit-fixture" })
    .filter(reference => reference.ruleId === "embedded-a-shared-trailing-container");
  assert.deepStrictEqual(plain(impreciseUnitReferences.map(reference => reference.targetPath)), [["c"], ["d"], ["e"], ["g"]], "A complete statutory address was dropped because the authority used an imprecise unit name.");
  const impreciseThisReference = generatedReferences("subparagraph (5) of this subsection", { ...sharedLegalContext, kind: "usc", title: "8", section: "1424", path: ["a", "6"], sourceId: "imprecise-this-fixture" })
    .find(reference => reference.ruleId === "embedded-a-shared-trailing-container");
  assert.deepStrictEqual(plain(impreciseThisReference?.targetPath), ["a", "5"], "A complete this-subsection address was dropped because the authority called a paragraph a subparagraph.");
  const oathClauseReferences = generatedReferences("clauses (5)(B) and (5)(C) of this subsection", { ...sharedLegalContext, kind: "usc", title: "8", section: "1448", path: ["a"], sourceId: "oath-clause-fixture" })
    .filter(reference => reference.ruleId === "embedded-a-shared-trailing-container");
  assert.deepStrictEqual(plain(oathClauseReferences.map(reference => reference.targetPath)), [["a", "5", "B"], ["a", "5", "C"]], "Complete oath-clause addresses were dropped because of imprecise unit terminology.");
  const cfrParagraphContext = { ...sharedLegalContext, kind: "cfr", title: "8", chapter: "I", part: "231", section: "231.1", path: ["b", "1"], sourceId: "cfr-paragraph-fixture" };
  const cfrParagraphReference = generatedReferences("paragraph (2) of this paragraph (b)", cfrParagraphContext)
    .find(reference => reference.ruleId === "embedded-this-container");
  assert.deepStrictEqual(plain(cfrParagraphReference?.targetPath), ["b", "2"], "An expressly written CFR paragraph container inherited an intermediate source path.");
  const cfrDecimalContext = { ...sharedLegalContext, kind: "cfr", title: "45", part: "400", section: "400.12", path: ["a"], sourceId: "cfr-decimal-fixture" };
  const cfrDecimalReferences = generatedReferences("Section 16.3(c) of this title; § 205.10(a) of this title; § 233.20(a)(13) of this title", cfrDecimalContext)
    .filter(reference => reference.ruleId === "explicit-cfr");
  assert.deepStrictEqual(plain(cfrDecimalReferences.map(reference => ({ text: reference.text, family: reference.family, section: reference.targetSection, path: reference.targetPath }))), [
    { text: "Section 16.3(c)", family: "cfr", section: "16.3", path: ["c"] },
    { text: "§ 205.10(a)", family: "cfr", section: "205.10", path: ["a"] },
    { text: "§ 233.20(a)(13)", family: "cfr", section: "233.20", path: ["a", "13"] }
  ], "Decimal references expressly scoped to the current CFR title were treated as U.S.C. sections.");
  const cfrContinuationReferences = generatedReferences("§ 233.20(a)(1) and (2) of this title", cfrDecimalContext)
    .filter(reference => reference.family === "cfr" && reference.targetSection === "233.20");
  assert.deepStrictEqual(plain(cfrContinuationReferences.map(reference => reference.targetPath)), [["a", "1"], ["a", "2"]], "An external CFR continuation dropped its inherited paragraph ancestor.");
  const hyphenReferences = generatedReferences("42 U.S.C. 2000cc-5(7)(A); 8 U.S.C. 883-1; 31 U.S.C. 9304-9308; 26 CFR 1.414(b)-1(a); 26 CFR 301.6039E-1; 34 CFR 75.60-75.62", { ...actFixtureContext, title: "34" });
  assert.deepStrictEqual(plain(hyphenReferences.filter(reference => ["explicit-usc", "explicit-cfr"].includes(reference.ruleId)).map(reference => ({ text: reference.text, family: reference.family, section: reference.targetSection, path: reference.targetPath }))), [
    { text: "42 U.S.C. 2000cc-5(7)(A)", family: "usc", section: "2000cc-5", path: ["7", "A"] },
    { text: "8 U.S.C. 883-1", family: "usc", section: "883-1", path: [] },
    { text: "31 U.S.C. 9304", family: "usc", section: "9304", path: [] },
    { text: "26 CFR 1.414(b)-1(a)", family: "cfr", section: "1.414(b)-1", path: ["a"] },
    { text: "26 CFR 301.6039E-1", family: "cfr", section: "301.6039E-1", path: [] },
    { text: "34 CFR 75.60", family: "cfr", section: "75.60", path: [] }
  ], "Explicit section ranges retained a dangling hyphen or truncated a complete hyphenated U.S.C. section.");
  assert.strictEqual(generatedReferences("Form I-130 requires 3 years of evidence.", fixtureContext).length, 0, "A known noncitation pattern produced a false legal reference.");

  const runtimeReferenceCorpus = JSON.parse(JSON.stringify(hydratedSource));
  const unchangedRuntimeSection = runtimeReferenceCorpus.cfr.sections.find(section => section.id === "8:245.1");
  const unchangedRuntimeReferences = JSON.stringify(unchangedRuntimeSection.blocks.map(block => block.xReferences || []));
  const changedRuntimeSection = runtimeReferenceCorpus.cfr.sections.find(section => section.id === "8:214.2");
  const changedRuntimeBlock = changedRuntimeSection.blocks.find(block => Object.hasOwn(block, "x"));
  changedRuntimeBlock.x = "See 8 U.S.C. 1153 and section 101(a)(27)(H) of the Act.";
  changedRuntimeBlock.xReferences = [{ start: 0, end: 3, text: "old", ruleId: "stale" }];
  const releaseReferenceContext = vm.createContext({ Set, Map, URL, structuredClone });
  for (const id of ["inaSearchEmbeddedReferencesRuntime", "inaSearchLegalReferencesRuntime", "inaSearchCorpusPackingRuntime"]) {
    new vm.Script(scriptBody(full.releaseHtml, id)).runInContext(releaseReferenceContext);
  }
  assert.deepStrictEqual(Object.keys(releaseReferenceContext.INASearchLegalReferences), ["applyCfrReferences"], "Build-only reference APIs are still shipped.");
  assert(!releaseReferenceContext.INASearchCorpusPacking.packCorpusForDelivery, "The build-only corpus encoder is still shipped.");
  const runtimeReferenceMaintenance = releaseReferenceContext.INASearchLegalReferences.applyCfrReferences(runtimeReferenceCorpus, new Set(["8:214"]));
  assert.deepStrictEqual(plain(runtimeReferenceMaintenance.changedParts), ["8:214"], "Runtime citation maintenance regenerated the wrong CFR scope.");
  assert(runtimeReferenceMaintenance.fields > 0 && runtimeReferenceMaintenance.references > 0, "Runtime citation maintenance did not audit the changed CFR part.");
  assert.deepStrictEqual(plain(changedRuntimeBlock.xReferences.map(reference => ({ text: reference.text, ruleId: reference.ruleId, resolution: reference.resolution, targetSection: reference.targetSection, targetPath: reference.targetPath }))), [
    { text: "8 U.S.C. 1153", ruleId: "explicit-usc", resolution: "local", targetSection: "1153", targetPath: [] },
    { text: "section 101(a)(27)(H) of the Act", ruleId: "context-cfr-ina-act-section", resolution: "local", targetSection: "1101", targetPath: ["a", "27", "H"] }
  ], "Changed CFR text did not receive fresh normalized references from the shared runtime engine.");
  assert.strictEqual(JSON.stringify(unchangedRuntimeSection.blocks.map(block => block.xReferences || [])), unchangedRuntimeReferences, "Runtime citation maintenance rewrote an unchanged CFR part.");

  const findCfrBlock = (section, fragment) => {
    let found = null;
    const visit = blocks => {
      for (const block of blocks || []) {
        if (String(block.x || "").includes(fragment)) { found = block; return; }
        if (block.t === "note") visit(block.blocks);
        if (found) return;
      }
    };
    visit(section?.blocks);
    return found;
  };
  const socialSecurityActBlock = findCfrBlock(hydratedSource.cfr.sections.find(section => section.id === "20:416.1165"), "section 1915(c)");
  assert.deepStrictEqual(plain((socialSecurityActBlock?.xReferences || [])
    .filter(reference => reference.ruleId === "context-cfr-scoped-act-section")
    .map(reference => [reference.text, reference.targetTitle, reference.targetSection, reference.targetPath.join("/"), reference.resolution])), [
    ["section 1915(c)", "42", "1396n", "c", "official-source-only"],
    ["section 1902(e)(3)", "42", "1396a", "e/3", "local"]
  ], "20 CFR part 416 did not apply its reviewed Social Security Act scope and Title 42 section map.");
  // This former source wording remains a parser regression after the September
  // amendment removed the statutory list from current 8 CFR 101.3.
  const formerCfr1013ActList = generatedReferences("under paragraph (15)(A) or (15)(G) of section 101(a) of the Act", {
    ...sharedLegalContext, kind: "cfr", title: "8", chapter: "I", part: "101", section: "101.3", path: ["d"], sourceId: "former-cfr-101.3-act-list"
  });
  assert.deepStrictEqual(plain(formerCfr1013ActList.filter(reference => reference.ruleId === "embedded-explicit-container").map(reference => ({ section: reference.targetSection, path: reference.targetPath }))), [
    { section: "1101", path: ["a", "15", "A"] },
    { section: "1101", path: ["a", "15", "G"] }
  ], "The CFR parser did not preserve the INA base for an embedded list.");
  const cfr23612Immact = findCfrBlock(hydratedSource.cfr.sections.find(section => section.id === "8:236.12"), "section 301 of IMMACT 90");
  assert(cfr23612Immact.xReferences.filter(reference => reference.ruleId === "embedded-named-act-section").every(reference => reference.family === "public-law" && reference.targetCongress === "101" && reference.targetLaw === "649"), "The rebuilt CFR corpus retained CFR targets for IMMACT 90 references.");
  const continuingAppropriationsBlock = findCfrBlock(hydratedSource.cfr.sections.find(section => section.id === "8:214.2"), "Continuing Appropriations and Extensions Act");
  assert.deepStrictEqual(plain(continuingAppropriationsBlock.xReferences.filter(reference => [410, 430].includes(reference.start)).map(reference => ({ congress: reference.targetCongress, law: reference.targetLaw, path: reference.targetPath }))), [
    { congress: "118", law: "83", path: ["division-A", "title-I", "s101", "6"] },
    { congress: "118", law: "83", path: ["division-A", "title-I", "s106"] }
  ], "A same-citation Public Law anchor did not carry the written division, title, and section paths for a named appropriations Act.");
  const passportActReference = hydratedSource.cfr.sections.find(section => section.id === "22:51.51").blocks[4].xReferences.find(reference => reference.start === 496);
  assert.deepStrictEqual(plain({ congress: passportActReference?.targetCongress, law: passportActReference?.targetLaw, path: passportActReference?.targetPath }), {
    congress: "108", law: "458", path: ["s7209", "b"]
  }, "A named Act section was collapsed into the adjacent U.S. Code note locator instead of its expressly written Public Law.");
  const terrorismInsuranceReference = findCfrBlock(hydratedSource.cfr.sections.find(section => section.id === "31:501.603"), "Terrorism Risk Insurance Act").xReferences.find(reference => reference.start === 453);
  assert.deepStrictEqual(plain({ congress: terrorismInsuranceReference?.targetCongress, law: terrorismInsuranceReference?.targetLaw, path: terrorismInsuranceReference?.targetPath }), {
    congress: "107", law: "297", path: ["s201", "a"]
  }, "A parenthesized Public Law anchor lost precedence over its later U.S. Code note locator.");
  const iiriraReopeningReferences = hydratedSource.cfr.sections.find(section => section.id === "8:1003.43").blocks[0].xReferences.filter(reference => [112, 122].includes(reference.start));
  assert.deepStrictEqual(plain(iiriraReopeningReferences.map(reference => reference.targetPath)), [
    ["division-C", "s309", "g"], ["division-C", "s309", "h"]
  ], "A same-citation IIRIRA Public Law anchor dropped the Act's Division C container.");
  const cfr2311Paragraph = findCfrBlock(hydratedSource.cfr.sections.find(section => section.id === "8:231.1"), "paragraph (2) of this paragraph (b)");
  assert(cfr2311Paragraph.xReferences.some(reference => reference.text === "(2)" && reference.targetPath.join("/") === "b/2"), "The rebuilt CFR corpus retained an intermediate source path in an explicit paragraph container.");
  const cfr40012Decimal = findCfrBlock(hydratedSource.cfr.sections.find(section => section.id === "45:400.12"), "Section 16.3(c)");
  assert(cfr40012Decimal.xReferences.some(reference => reference.text === "Section 16.3(c)" && reference.family === "cfr" && reference.targetSection === "16.3" && reference.targetPath.join("/") === "c"), "The rebuilt CFR corpus did not retain a decimal current-title CFR section.");
  const cfr6923Range = findCfrBlock(hydratedSource.cfr.sections.find(section => section.id === "34:692.3"), "34 CFR 75.60-75.62");
  assert(cfr6923Range.xReferences.some(reference => reference.text === "34 CFR 75.60" && reference.targetSection === "75.60"), "The rebuilt CFR corpus retained a dangling hyphen in an explicit CFR range.");
  const cfr40045 = hydratedSource.cfr.sections.find(section => section.id === "45:400.45");
  for (const fragment of ["233.20(a)(3) through (2)", "233.20(a)(1) and (2)"]) {
    const block = findCfrBlock(cfr40045, fragment);
    assert(block.xReferences.some(reference => reference.text === "(2)" && reference.targetSection === "233.20" && reference.targetPath.join("/") === "a/2"), `The rebuilt CFR corpus dropped the inherited (a) ancestor in ${fragment}.`);
  }
  const cfr2451 = hydratedSource.cfr.sections.find(section => section.id === "8:245.1");
  const immediateRelativeBlock = findCfrBlock(cfr2451, "An immediate relative as defined in section 201(b) of the Act");
  const specialImmigrantBlock = findCfrBlock(cfr2451, "A special immigrant as defined in section 101(a)(27)(H) or (J) of the Act");
  const immediateRelativeActReferences = immediateRelativeBlock.xReferences.filter(reference => reference.ruleId === "context-cfr-ina-act-section");
  const specialImmigrantActReferences = specialImmigrantBlock.xReferences.filter(reference => reference.ruleId === "context-cfr-ina-act-section");
  assert.deepStrictEqual(plain(immediateRelativeActReferences.map(reference => ({ text: reference.text, targetSection: reference.targetSection, targetPath: reference.targetPath, resolution: reference.resolution }))), [
    { text: "section 201(b) of the Act", targetSection: "1151", targetPath: ["b"], resolution: "local" }
  ], "8 CFR 245.1(b)(4)(i) did not receive its local INA 201(b) link.");
  assert.deepStrictEqual(plain(specialImmigrantActReferences.map(reference => ({ text: reference.text, targetSection: reference.targetSection, targetPath: reference.targetPath, resolution: reference.resolution }))), [
    { text: "section 101(a)(27)(H)", targetSection: "1101", targetPath: ["a", "27", "H"], resolution: "local" },
    { text: "(J) of the Act", targetSection: "1101", targetPath: ["a", "27", "J"], resolution: "local" }
  ], "8 CFR 245.1(b)(4)(ii) did not retain both independently hoverable statutory targets through packing.");
  assert(hydratedSource.legalReferenceMetadata.rules.includes("context-cfr-ina-act-section"), "The CFR-to-INA parser rule is absent from the build audit metadata.");

  let verifiedCfrReferences = 0;
  const verifyCfrBlocks = (section, blocks) => {
    for (const block of blocks || []) {
      verifyLegalField(block, "x", section.id);
      verifiedCfrReferences += block.xReferences?.length || 0;
      if (block.t === "table") for (const row of block.rows || []) for (const cell of row) { verifyLegalField(cell, "x", `${section.id} table`); verifiedCfrReferences += cell.xReferences?.length || 0; }
      if (block.t === "note") verifyCfrBlocks(section, block.blocks);
    }
  };
  for (const section of [...hydratedSource.cfr.sections, ...hydratedSource.cfr.appendices]) { verifyLegalField(section, "heading", section.id); verifyCfrBlocks(section, section.blocks); }
  assert(verifiedCfrReferences > 10_000, "The build-time CFR reference audit did not cover the regulation blocks.");
  const intentionallyUnlinkedHistoricalReferences = navigableReferences.filter(reference => reference.resolution === "unresolved");
  const forbiddenInlineReferences = navigableReferences.filter(reference => reference.ruleId === "context-cfr-the-act" || /^the Act$/i.test(reference.text || "") || reference.family === "unknown" && reference.resolution !== "unresolved");
  assert.deepStrictEqual(forbiddenInlineReferences, [], "A bare-Act or unidentified-authority reference became navigable.");
  const unidentifiedAuthorityReferences = navigableReferences.filter(reference => reference.family === "unknown");
  assert.strictEqual(unidentifiedAuthorityReferences.length, 13, "The reviewed unsupported-authority inventory changed.");
  for (const reference of unidentifiedAuthorityReferences) {
    assert(hydratedSource.legalReferenceExceptions.exceptions.some(exception =>
      exception.resolution === "unresolved" && exception.text === reference.text && exception.start === reference.start &&
      exception.citationNote === reference.citationNote && exception.target.family === "unknown" &&
      exception.target.title === reference.targetTitle && exception.target.section === reference.targetSection &&
      isDeepStrictEqual(exception.target.path, reference.targetPath)), "An unsupported authority lacks its exact reviewed exception and explanatory notice.");
  }
  // Former and otherwise unverified INA locators remain plain text; the full
  // frozen field inventory confirms seven additional non-actionable references.
  assert.strictEqual(intentionallyUnlinkedHistoricalReferences.length, 1436, "The exact reviewed plain-text reference inventory changed.");
  assert(intentionallyUnlinkedHistoricalReferences.every(reference => reference.citationNote), "Every historical, malformed or otherwise unverified target must disclose why it remains unlinked.");
  assert(!hydratedSource.legalReferenceMetadata.rules.includes("context-cfr-the-act"), "Build metadata still advertises the removed bare-Act rule.");
  assert.strictEqual(full.corpus.definitions.entries.length, 506, "Unexpected definition record count.");
  assert.strictEqual(full.corpus.definitions.schemaVersion, 3, "The definitions catalog schema was not upgraded for machine-readable applicability targets.");
  assert.strictEqual(full.corpus.definitions.entries.filter(entry => entry.sourceFamily === "uscis-glossary").length, 267, "Unexpected USCIS Glossary definition count.");
  assert.strictEqual(full.corpus.definitions.entries.filter(entry => entry.sourceFamily === "ina").length, 207, "Unexpected indexed INA term count.");
  assert.strictEqual(full.corpus.definitions.entries.filter(entry => entry.sourceFamily === "cfr").length, 32, "Unexpected 8 CFR 1.2 definition count.");
  assert.strictEqual(fullSource.definitions.glossaryVerification.entries, 267, "USCIS Glossary verification metadata does not match the catalog.");
  assert.deepStrictEqual(fullSource.definitions.inaVerification, {
    mappedSections: 177,
    lexicalFields: 176,
    definitionFields: 175,
    definitionStatements: 178,
    definitionEntries: 207,
    indexedTerms: 207,
    excludedMentions: [{
      citation: "INA 245A(g)(1)(A)",
      uscCitation: "8 U.S.C. 1255a(g)(1)(A)",
      text: "regulations establishing a definition of the term “resided continuously”, as used in this section, and the evidence needed to establish that an alien has resided continuously in the United States for purposes of this section, and"
    }],
    unresolvedScopes: []
  }, "The embedded INA definition completeness audit changed or left an unresolved scope.");
  assert.strictEqual(full.corpus.definitions.inaVerification, undefined);
  assert.strictEqual(full.corpus.definitions.glossaryVerification, undefined);
  const independentInaCatalog = deriveInaCatalog(hydratedSource, rawDefinitionSource);
  assert.deepStrictEqual(independentInaCatalog.audit, fullSource.definitions.inaVerification, "A fresh scan of the House-backed INA corpus does not reproduce the embedded definition audit.");
  assert.strictEqual(independentInaCatalog.entries.reduce((total, entry) => total + entry.aliases.length, 0), 207, "The INA scan did not index every quoted term in multi-term definition statements.");
  assert.strictEqual(new Set(independentInaCatalog.entries.map(entry => entry.sourceFilter)).size, 43, "The Defined-in registry does not cover every INA section containing a definition.");
  assert.deepStrictEqual(definitionStatementGroups('The terms “Commissioner” and “Deputy Commissioner” mean the two offices, respectively.').map(group => group.terms), [["Commissioner", "Deputy Commissioner"]], "A shared multi-term definition is not indexed under every quoted term.");
  assert.deepStrictEqual(definitionStatementGroups('The term “United States” as used in this section includes the territory. The term “person” as used in this section shall be deemed to mean an individual.').map(group => group.terms), [["United States"], ["person"]], "Two distinct definitions in one legal field were merged.");
  assert.deepStrictEqual(definitionStatementGroups('The term “capital”—', true).map(group => group.terms), [["capital"]], "A definition completed by statutory descendants was rejected for lacking a prose verb.");
  const structuralDefinitionFixture = definitionStatementGroups('The term “child” means a person who is—', true)[0];
  assert(structuralDefinitionFixture.structural && structuralDefinitionFixture.childInsertionOffset === structuralDefinitionFixture.text.length, "A definition verb before an em dash still drops its statutory descendants.");
  const structuralPostambleFixture = definitionStatementGroups('The term “example” means any person who— This trailing sentence remains part of the definition.', true)[0];
  assert(structuralPostambleFixture.structural && structuralPostambleFixture.childInsertionOffset < structuralPostambleFixture.text.length, "A structural definition cannot preserve text that follows its child list.");
  const structuralColonFixture = definitionStatementGroups('The term “facility” means a hospital under 42 U.S.C. 1395ww that meets the following requirements:', true)[0];
  assert(structuralColonFixture.structural && structuralColonFixture.childInsertionOffset === structuralColonFixture.text.length, "A colon-introduced statutory definition list was not retained.");
  assert.deepStrictEqual(definitionStatementGroups('regulations establishing a definition of the term “resided continuously”, as used in this section, and the required evidence.'), [], "A direction to create a regulatory definition was mistaken for statutory definition text.");
  assert.deepStrictEqual(definitionStatementGroups('The term “Consular Report of Birth” refers to the report designated as a “Report of Birth Abroad”.').map(group => group.terms), [["Consular Report of Birth"]], "Quoted wording inside a definition was mistaken for another defined term.");
  const mappedInaByUsc = new Map(hydratedSource.inaCrosswalk.filter(item => item.hasEquivalent && !item.isNote).map(item => [String(item.uscSection), item]));
  let independentlyScannedLexicalFields = 0;
  let independentlyScannedDefinitionFields = 0;
  const independentlyExcludedDefinitionMentions = [];
  for (const section of hydratedSource.title8.sections) {
    const mapping = mappedInaByUsc.get(String(section.section));
    if (!mapping) continue;
    for (const [field, value] of [["heading", section.heading], ["preamble", section.preamble]]) assert(!/\bthe terms?\s+[“"]/i.test(String(value || "")), `INA ${mapping.inaSection} ${field} contains unscanned definition language.`);
    const walk = nodes => {
      for (const node of nodes || []) {
        if (/\bthe terms?\s+[“"]/i.test(node.heading || "")) throw new Error(`INA ${mapping.inaSection}${node.path.map(part => `(${part})`).join("")} heading contains unscanned definition language.`);
        if (/\bthe terms?\s+[“"]/i.test(node.text || "")) {
          independentlyScannedLexicalFields++;
          const groups = definitionStatementGroups(node.text, Boolean(node.children?.length));
          if (groups.length) independentlyScannedDefinitionFields++;
          else independentlyExcludedDefinitionMentions.push(`INA ${mapping.inaSection}${node.path.map(part => `(${part})`).join("")}`);
        }
        walk(node.children);
      }
    };
    walk(section.body);
  }
  assert.strictEqual(independentlyScannedLexicalFields, 176, "The full INA field scan found a new or missing ‘the term’ field.");
  assert.strictEqual(independentlyScannedDefinitionFields, 175, "The full INA field scan found a new or missing qualifying definition field.");
  assert.deepStrictEqual(independentlyExcludedDefinitionMentions, ["INA 245A(g)(1)(A)"], "A lexical ‘the term’ field was omitted without the reviewed non-definition exception.");

  const definitionScopes = new Map(full.corpus.definitions.scopes.map(scope => [scope.id, scope]));
  assert.strictEqual(definitionScopes.get("uscis-policy")?.label, "USCIS Policy", "The USCIS glossary applicability is missing.");
  assert.strictEqual(definitionScopes.get("ina-chapter")?.label, "Entire INA", "The chapter-wide INA definition scope is not plainly labeled.");
  assert.strictEqual(definitionScopes.get("cfr-chapter-i")?.label, "Regulation (8 CFR Chapter I)", "The regulation scope does not use the official Roman-numeral chapter label.");
  assert(full.corpus.definitions.scopes.filter(scope => scope.category === "law").every(scope => Array.isArray(scope.targets) && scope.targets.length), "A legal definition scope lacks machine-readable applicability targets.");
  assert.deepStrictEqual(plain(definitionScopes.get("ina-subchapters-i-ii").targets), [{ kind: "subchapter", number: "I" }, { kind: "subchapter", number: "II" }], "The family-law child definition scope does not preserve its two statutory subchapters.");
  assert.deepStrictEqual(plain(definitionScopes.get("ina-subchapter-iii").targets), [{ kind: "subchapter", number: "III" }], "The nationality child definition scope does not remain isolated to subchapter III.");
  assert.deepStrictEqual(plain(definitionScopes.get("cfr-chapter-i").targets), [{ kind: "cfr-chapter", title: "8", number: "I" }], "The 8 CFR 1.2 scope is not isolated to Title 8, Chapter I.");
  const substantialDefinition = full.corpus.definitions.entries.find(entry => entry.citation === "INA 101(a)(45)" && entry.term === "substantial");
  const extraordinaryAbilityDefinition = full.corpus.definitions.entries.find(entry => entry.citation === "INA 101(a)(46)" && entry.term === "extraordinary ability");
  assert.deepStrictEqual(plain(substantialDefinition.annotationTargets), [{ kind: "ina", inaSection: "101", path: ["a", "15", "E"] }], "The substantial definition can leak beyond the treaty-trader classification path.");
  assert.deepStrictEqual(plain(extraordinaryAbilityDefinition.annotationTargets), [{ kind: "ina", inaSection: "101", path: ["a", "15", "O", "i"] }], "The arts-specific extraordinary-ability definition can leak beyond its classification path.");
  assert(!full.corpus.definitions.scopes.some(scope => scope.label === "INA generally"), "The ambiguous INA generally label remains in the definition scopes.");
  assert(full.corpus.definitions.sourceFilters.some(filter => filter.id === "law" && filter.label === "Law"), "Defined-in filters are missing the Law category.");
  assert(full.corpus.definitions.scopeFilters.some(filter => filter.id === "law" && filter.label === "Law"), "Applicability filters are missing the Law category.");
  const sourceFilters = new Map(full.corpus.definitions.sourceFilters.map(filter => [filter.id, filter]));
  assert.deepStrictEqual(sourceFilters.get("ina-statute"), { id: "ina-statute", label: "Statute", parentId: "law" }, "Defined-in Statute is not nested under Law.");
  assert.deepStrictEqual(sourceFilters.get("ina-101-h"), { id: "ina-101-h", label: "INA 101(h)", parentId: "ina-statute" }, "INA 101(h) is not a second-level Defined-in option.");
  assert.deepStrictEqual(sourceFilters.get("ina-212"), { id: "ina-212", label: "INA 212", parentId: "ina-statute" }, "A newly indexed INA section is missing from the Defined-in hierarchy.");
  assert.deepStrictEqual(sourceFilters.get("8-cfr-1-2"), { id: "8-cfr-1-2", label: "Regulation (8 CFR 1.2)", parentId: "law" }, "The regulatory source filter is not plainly labeled or nested under Law.");
  const scopeFilters = new Map(full.corpus.definitions.scopeFilters.map(filter => [filter.id, filter]));
  assert.deepStrictEqual(scopeFilters.get("ina-any"), { id: "ina-any", label: "Statute (Any part of INA)", parentId: "law" }, "The any-part INA applicability option is not nested under Law.");
  assert.strictEqual(scopeFilters.get("ina-chapter")?.parentId, "ina-any", "Entire INA is not a second-level applicability option.");
  assert.strictEqual(scopeFilters.get("cfr-chapter-i")?.parentId, "law", "The regulation applicability scope is not directly nested under Law.");
  for (const entry of full.corpus.definitions.entries) {
    assert(entry.id && entry.term && entry.text && entry.locator && entry.url && entry.captureDate, `Incomplete definition provenance for ${entry.id || entry.term}.`);
    assert(Array.isArray(entry.aliases) && entry.aliases.length > 0, `Definition ${entry.id} has no searchable term aliases.`);
    assert(definitionScopes.has(entry.scopeId), `Definition ${entry.id} has an unknown applicability scope.`);
    assert(/^https:\/\/(?:uscode\.house\.gov|tile\.loc\.gov|www\.ecfr\.gov|www\.uscis\.gov)\//.test(entry.url), `Definition ${entry.id} uses an unapproved source URL.`);
    if (entry.specificScope) assert(entry.text.includes(entry.specificScope), `Definition ${entry.id} has scope text that is not quoted from its source.`);
  }
  const definitionsFor = term => full.corpus.definitions.entries.filter(entry => entry.aliases.some(alias => alias.toLowerCase() === term.toLowerCase()));
  assert.deepStrictEqual(definitionsFor("child").map(entry => entry.citation), ["USCIS Glossary", "INA 101(b)(1)", "INA 101(c)(1)"], "USCIS Glossary is not the first of the three child definitions.");
  assert.deepStrictEqual(definitionsFor("aggravated felony").map(entry => entry.citation), ["INA 101(a)(43)", "8 CFR 1.2"], "Statutory and regulatory aggravated-felony definitions were not retained separately.");
  assert.deepStrictEqual(definitionsFor("lawfully admitted for permanent residence").map(entry => entry.citation), ["INA 101(a)(20)", "8 CFR 1.2"], "Duplicate LPR definitions were not retained separately.");
  assert.strictEqual(definitionsFor("ineligible to citizenship").length, 1, "Quoted statutory punctuation leaked into the term index.");
  assert(definitionsFor("immediate relatives").some(entry => entry.citation === "INA 201(b)(2)(A)(i)"), "INA 201's immediate-relative definition was not added.");
  assert.deepStrictEqual(definitionsFor("specialty occupation").filter(entry => entry.sourceFamily === "ina").map(entry => entry.citation), ["INA 214(i)(1)", "INA 214(i)(3)"], "The two differently scoped specialty-occupation definitions were not kept separate.");
  assert(definitionsFor("alien child").some(entry => entry.citation === "INA 216A(f)(2)"), "A second term sharing a definition statement was not indexed.");
  assert.deepStrictEqual(["Commissioner", "Deputy Commissioner"].map(term => definitionsFor(term).find(entry => entry.citation === "INA 101(a)(8)")?.term), ["Commissioner", "Deputy Commissioner"], "Jointly defined INA 101(a)(8) terms are not separately browsable catalog entries.");
  assert(definitionsFor("burglary").some(entry => entry.citation === "INA 236(c)(2)"), "One of INA 236's six jointly defined terms was not indexed.");
  assert.deepStrictEqual(definitionsFor("domestic violence").filter(entry => entry.sourceFamily === "ina").map(entry => entry.citation), ["INA 214(d)(3)(A)", "INA 214(r)(5)(A)"], "Repeated multi-term definitions with different applicability were merged or omitted.");

  const inaDefinitions = hydratedSource.definitions.entries.filter(entry => entry.sourceFamily === "ina");
  assert.deepStrictEqual(independentInaCatalog.entries, inaDefinitions, "The embedded INA definition records do not exactly match a fresh corpus derivation.");
  const statuteSectionsById = new Map(hydratedSource.title8.sections.map(section => [section.id, section]));
  const sectionLegalText = section => {
    const values = [section.preamble || ""];
    const walk = nodes => { for (const node of nodes || []) { values.push(node.text || ""); walk(node.children); } };
    walk(section.body);
    return values.join("\n");
  };
  let structuralInaDefinitionCount = 0;
  for (const entry of inaDefinitions) {
    const section = statuteSectionsById.get(entry.sectionId);
    assert(section, `${entry.citation}: definition has no source section.`);
    const node = statutoryNode(hydratedSource, section.section, entry.path);
    assert(Number.isInteger(entry.textStart) && Number.isInteger(entry.textEnd) && entry.textEnd > entry.textStart, `${entry.citation}: definition has no exact source range.`);
    assert.strictEqual(entry.text, node.text.slice(entry.textStart, entry.textEnd), `${entry.citation}: definition text is not an exact substring of the cached House text.`);
    const sourceGroup = definitionStatementGroups(node.text, Boolean(node.children?.length)).find(group => group.textStart === entry.textStart && group.textEnd === entry.textEnd);
    assert(sourceGroup, `${entry.citation}: definition range is not reproduced by the qualifying-statement parser.`);
    assert.deepStrictEqual(entry.aliases, [entry.term], `${entry.citation}: an INA term entry carries unrelated aliases.`);
    assert(sourceGroup.terms.includes(entry.term), `${entry.citation}: catalog term is not quoted in its source statement.`);
    assert.deepStrictEqual(entry.children, [], `${entry.citation}: the definition catalog duplicates statutory child text instead of linking the authoritative source hierarchy.`);
    assert.strictEqual(entry.childInsertionOffset, sourceGroup.childInsertionOffset, `${entry.citation}: the statutory child-list insertion point changed during catalog generation.`);
    if (sourceGroup.structural) {
      structuralInaDefinitionCount++;
      assert(node.children?.length, `${entry.citation}: a structural definition has no statutory child units.`);
      assert(/[—:]$/.test(entry.text.slice(0, entry.childInsertionOffset)), `${entry.citation}: the linked child units are not inserted after the source list introducer.`);
    }
    assert(sectionLegalText(section).includes(entry.sourceScope), `${entry.citation}: source-scope wording is not exact text from its source section.`);
    for (const reference of entry.references || []) assert.strictEqual(entry.text.slice(reference.start, reference.end), reference.text, `${entry.citation}: a cropped legal-reference offset no longer matches its source span.`);
  }
  assert.strictEqual(structuralInaDefinitionCount, 42, "The corpus-wide structural-definition audit found a new incomplete or misclassified child list.");
  const definitionsBySourceNode = new Map();
  for (const entry of inaDefinitions) {
    const key = `${entry.sectionId}:${entry.path.join(".")}`;
    if (!definitionsBySourceNode.has(key)) definitionsBySourceNode.set(key, []);
    definitionsBySourceNode.get(key).push(entry);
  }
  for (const entries of definitionsBySourceNode.values()) {
    const sourceRanges = [...new Map(entries.map(entry => [`${entry.textStart}:${entry.textEnd}`, entry])).values()];
    if (sourceRanges.length < 2) continue;
    const section = statuteSectionsById.get(entries[0].sectionId);
    const node = statutoryNode(hydratedSource, section.section, entries[0].path);
    assert.strictEqual(sourceRanges.sort((left, right) => left.textStart - right.textStart).map(entry => entry.text).join(" "), node.text, `${entries[0].citation}: multiple definitions at one citation do not reconstruct the exact source field.`);
  }
  const scopeLabelFor = (term, citation) => {
    const matches = definitionsFor(term).filter(entry => entry.citation === citation);
    const entry = matches.find(candidate => candidate.term.toLowerCase() === term.toLowerCase()) || matches[0];
    return definitionScopes.get(entry?.scopeId)?.label;
  };
  assert.strictEqual(scopeLabelFor("2–A floor", "INA 202(a)(4)(A)(ii)"), "INA 202(a)(4) only", "A ‘this paragraph’ definition resolved to the wrong statutory level.");
  assert.strictEqual(scopeLabelFor("subsection (e) ceiling", "INA 202(a)(4)(B)(ii)"), "INA 202(a)(4)(B)(i) only", "A definition applying in a sibling clause resolved to itself.");
  assert.strictEqual(scopeLabelFor("terrorist activity", "INA 212(a)(3)(B)(iii)"), "Entire INA", "A chapter-wide definition was narrowed to its source provision.");
  assert.strictEqual(scopeLabelFor("facility", "INA 212(m)(6)"), "INA 212(m) and INA 101(a)(15)(H)(i)(c) only", "A definition with two applicability targets lost one target.");
  assert.strictEqual(scopeLabelFor("longshore work", "INA 258(b)(2)"), "INA 258 only", "A sibling exception to a section-wide definition was assigned the wrong scope.");
  assert.strictEqual(definitionScopes.get(definitionsFor("parent").find(entry => entry.citation === "INA 101(b)(2)" && entry.scopeId.startsWith("ina-scope-"))?.scopeId)?.label, "INA 101(b)(1)(F) and INA 101(b)(1)(G)(i) only", "The narrower second parent definition at INA 101(b)(2) lost its two applicability targets.");
  assert.strictEqual(definitionScopes.get("ina-chapter").text, statutoryNode(fullSource, "1101", ["a"]).text);
  assert.strictEqual(definitionScopes.get("ina-subchapters-i-ii").text, statutoryNode(fullSource, "1101", ["b"]).text);
  assert.strictEqual(definitionScopes.get("ina-subchapter-iii").text, statutoryNode(fullSource, "1101", ["c"]).text);

  for (const build of [full, uncompressed]) {
    const scripts = executableScripts(build.html);
    assert.strictEqual(scripts.length, EXPECTED_EXECUTABLE_SCRIPT_IDS.length);
    scripts.forEach((source, index) => new vm.Script(source, { filename: `${build.fileName}:script-${index + 1}` }));
    assert(!/<script[^>]+src=/i.test(build.html), `${build.fileName}: external script detected.`);
    assert(build.html.includes('const ECFR_ORIGIN = "https://www.ecfr.gov";'), `${build.fileName}: direct eCFR updater missing.`);
    assert(!/fetch\s*\([^)]*(?:github|inasearch)/i.test(build.html), `${build.fileName}: updater references a non-authoritative distribution source.`);
    const started = performance.now();
    const loaded = await runBootstrap(build);
    const elapsed = performance.now() - started;
    assert.deepStrictEqual(JSON.parse(JSON.stringify(loaded.corpus)), build.corpus, `${build.fileName}: browser-standard loader changed data.`);
    assert.strictEqual(loaded.initialTheme, build.profile.preferences.theme, `${build.fileName}: embedded profile theme was not applied before first paint.`);
    assert.strictEqual(loaded.errors.corpus, false);
    assert(elapsed < 3000, `${build.fileName}: bootstrap corpus loading took ${elapsed.toFixed(0)} ms.`);

    const safariScriptText = await runBootstrap(build, { scriptTextOnly: true });
    assert.deepStrictEqual(JSON.parse(JSON.stringify(safariScriptText.corpus)), build.corpus, `${build.fileName}: script-text fallback changed data.`);
    assert.strictEqual(safariScriptText.errors.corpus, false);

    const attributeManifestFallback = await runBootstrap(build, { manifestTextUnreadable: true });
    assert.deepStrictEqual(JSON.parse(JSON.stringify(attributeManifestFallback.corpus)), build.corpus, `${build.fileName}: manifest-attribute fallback changed data.`);
    assert.strictEqual(attributeManifestFallback.errors.corpus, false);

    const unsupported = await runBootstrap(build, { missingDecompressionStream: true });
    if (build.compressed) {
      assert(unsupported.corpus, "The embedded Brotli decoder must work without native DecompressionStream.");
      assert.strictEqual(unsupported.errors.corpus, false);

      const badBase64 = await runBootstrap(build, { payload: `!${payloadBlock(build.html).slice(1)}` });
      assert.strictEqual(badBase64.corpus, null);
      assert.strictEqual(badBase64.errors.corpus, true);

      const corruptedBytes = Buffer.from(build.compressed);
      corruptedBytes[Math.floor(corruptedBytes.length / 2)] ^= 1;
      const badGzip = await runBootstrap(build, { payload: corruptedBytes.toString("base64") });
      assert.strictEqual(badGzip.corpus, null);
      assert.strictEqual(badGzip.errors.corpus, true);
      assert.match(badGzip.errors.corpusMessage, /SHA-256 integrity check/);
    } else {
      assert.deepStrictEqual(JSON.parse(JSON.stringify(unsupported.corpus)), build.corpus, `${build.fileName}: uncompressed loading incorrectly requires DecompressionStream.`);
      assert.strictEqual(unsupported.errors.corpus, false);
      const badJson = await runBootstrap(build, { payload: `!${build.payload.slice(1)}` });
      assert.strictEqual(badJson.corpus, null);
      assert.strictEqual(badJson.errors.corpus, true);
      assert.match(badJson.errors.corpusMessage, /SHA-256 integrity check/);
    }

    const corpusBlockBefore = build.html.match(/<!-- INA_SEARCH_CORPUS_DATA_START -->[\s\S]*?<!-- INA_SEARCH_CORPUS_DATA_END -->/)[0];
    const manifestBlockBefore = build.html.match(/<!-- INA_SEARCH_CORPUS_MANIFEST_DATA_START -->[\s\S]*?<!-- INA_SEARCH_CORPUS_MANIFEST_DATA_END -->/)[0];
    const edited = JSON.parse(JSON.stringify(build.profile));
    edited.notes = [{ id: "test", title: "", body: "Corpus safety </script> \u2028 test", tags: [], links: [] }];
    const rewritten = replaceProfileOnly(build.html, edited);
    assert.strictEqual(rewritten.match(/<!-- INA_SEARCH_CORPUS_DATA_START -->[\s\S]*?<!-- INA_SEARCH_CORPUS_DATA_END -->/)[0], corpusBlockBefore);
    assert.strictEqual(rewritten.match(/<!-- INA_SEARCH_CORPUS_MANIFEST_DATA_START -->[\s\S]*?<!-- INA_SEARCH_CORPUS_MANIFEST_DATA_END -->/)[0], manifestBlockBefore);
    assert.strictEqual(jsonBlock(rewritten, "inaSearchProfileData").notes[0].body, edited.notes[0].body);

    if (build.manifest.compression === "gzip") {
      const temp = fs.mkdtempSync(path.join(os.tmpdir(), "ina-search-audit-"));
      const gzipPath = path.join(temp, "INASearch-Corpus.json.gz");
      fs.writeFileSync(gzipPath, build.compressed);
      const ordinaryGzip = spawnSync("/usr/bin/gzip", ["-dc", gzipPath], { encoding: null, maxBuffer: 40_000_000 });
      assert.strictEqual(ordinaryGzip.status, 0, ordinaryGzip.stderr?.toString());
      assert.strictEqual(sha256(ordinaryGzip.stdout), build.manifest.uncompressedSha256);
    }
  }

  const updaterTimers = [];
  const updaterStatuses = [];
  let updaterFetchCalls = 0, lastUpdaterSignal = null;
  const updaterStorage = {
    loadActiveCorpus: async () => null,
    getMetadata: async () => null,
    setMetadata: async () => null,
    ensureActiveCorpus: async () => null
  };
  const updaterContext = {
    globalThis: null,
    AbortController,
    Blob,
    TextEncoder,
    URL,
    URLSearchParams,
    performance: { now: () => 0 },
    navigator: {},
    structuredClone,
    setTimeout(callback, delay) { const timer = { callback, delay, cancelled: false }; updaterTimers.push(timer); return timer; },
    clearTimeout(timer) { if (timer) timer.cancelled = true; },
    fetch(_url, options) {
      updaterFetchCalls += 1;
      lastUpdaterSignal = options.signal;
      return new Promise((_resolve, reject) => options.signal.addEventListener("abort", () => {
        const error = new Error("aborted");
        error.name = "AbortError";
        reject(error);
      }, { once: true }));
    },
    INASearchCfrHierarchy: require("../src/INASearch-CFR-Hierarchy"),
    INASearchStorage: updaterStorage
  };
  updaterContext.globalThis = updaterContext;
  vm.createContext(updaterContext);
  const updaterRuntimeSource = scriptBody(full.html, "inaSearchUpdaterRuntime");
  assert(updaterRuntimeSource.indexOf("applyCfrReferences(updated, plan.changedParts)") < updaterRuntimeSource.indexOf("activateCorpus(updated, { reason: \"ecfr-incremental-update\""), "The updater can activate changed CFR text before regenerating inline legal references.");
  assert(!updaterRuntimeSource.includes("/api/renderer/v1/content/enhanced/") && updaterRuntimeSource.includes("createCfrXmlParagraphResolver") && updaterRuntimeSource.includes("class ParagraphOracle"), "Browser updates must derive structure from the CORS-enabled official XML API.");
  assert(!updaterRuntimeSource.includes("function markerLevel") && !updaterRuntimeSource.includes("function paragraphUnits"), "The updater still guesses CFR hierarchy from ambiguous marker styles.");
  assert(updaterRuntimeSource.includes("oracle.finish()") && updaterRuntimeSource.includes("source.unresolvedCount") && updaterRuntimeSource.includes("structureXmlVerified: true"), "The updater does not fail closed on incomplete or ambiguous XML structure.");
  new vm.Script(updaterRuntimeSource, { filename: "inaSearchUpdaterRuntime" }).runInContext(updaterContext);
  const updaterFixtureCorpus = { schemaVersion: 5, corpusVersion: "fixture", inaHierarchy: { schemaVersion: 1, titles: [], sections: [] }, cfr: { parts: [], sections: [], appendices: [], currentThrough: {} } };
  let updaterEnabled = false;
  let stopUpdater = updaterContext.INASearchUpdater.start(updaterFixtureCorpus, { enabled: () => updaterEnabled, startDelayMs: 0, onStatus: status => updaterStatuses.push(plain(status)) });
  await updaterTimers.shift().callback();
  assert.strictEqual(updaterFetchCalls, 0, "Local-only startup made an eCFR request.");
  stopUpdater();

  updaterEnabled = true;
  stopUpdater = updaterContext.INASearchUpdater.start(updaterFixtureCorpus, { enabled: () => updaterEnabled, startDelayMs: 0, onStatus: status => updaterStatuses.push(plain(status)) });
  const activeRun = updaterTimers.shift().callback();
  for (let attempt = 0; attempt < 10 && updaterFetchCalls === 0; attempt += 1) await Promise.resolve();
  assert.strictEqual(updaterFetchCalls, 1, "The enabled updater did not begin its eCFR check.");
  updaterEnabled = false;
  stopUpdater();
  await activeRun;
  assert.strictEqual(lastUpdaterSignal.aborted, true, "Turning automatic updates off did not abort the active HTTP request.");
  assert.strictEqual(updaterStatuses.at(-1)?.state, "disabled", "Cancelling an active update did not report local-only mode.");
  assert.strictEqual(updaterStatuses.at(-1)?.networkActivity, false, "The disabled updater status does not promise zero automatic network activity.");

  const fullPayload = payloadBlock(full.html);
  const uncompressedPayload = corpusPayloadText(uncompressed.html);
  const rebuild = spawnSync(process.execPath, [path.join(root, "tools", "build-standalone.js")], { cwd: root, encoding: "utf8" });
  assert.strictEqual(rebuild.status, 0, rebuild.stderr);
  assert.strictEqual(payloadBlock(fs.readFileSync(full.filePath, "utf8")), fullPayload, "Full Brotli output is not deterministic.");
  assert.strictEqual(corpusPayloadText(fs.readFileSync(uncompressed.filePath, "utf8")), uncompressedPayload, "Uncompressed JSON output is not deterministic.");

  const fallbackSource = fs.readFileSync(path.join(root, "src", "INASearch.template.html"), "utf8");
  assert(fallbackSource.includes('scrollStatuteAnchorToReadingLine(searchMatch || citationTarget || $("[data-cfr-start]", els.detail), instant)'), "CFR citation scrolling does not prioritize the requested unit over the earlier section wrapper.");
  assert(fallbackSource.includes('data-note-associations-input') && fallbackSource.includes('data-legal-unit-kind='), "The citation-note editor or legal-unit citation actions are missing.");
  assert(!fallbackSource.includes('id="courseStructureEditor"') && !fallbackSource.includes('data-note-week='), "Retired course-note controls remain in the application shell.");
  const splitAssociationEntries = extractedFunction(fallbackSource, "splitAssociationEntries", "inheritedAssociationCitation", { String });
  assert.deepStrictEqual(plain(splitAssociationEntries("INA 203(b)(1)(A)(i)–(iii); 8 CFR 214.2(h)(1), 8 U.S.C. 1154\nINA 204")), [
    "INA 203(b)(1)(A)(i)–(iii)", "8 CFR 214.2(h)(1)", "8 U.S.C. 1154", "INA 204"
  ], "Associated-with entries were not split at top-level separators.");
  const associationNorm = value => String(value || "").normalize("NFKD").replace(/[^A-Za-z0-9]/g, "").toLowerCase();
  const sameAssociationLocation = extractedFunction(fallbackSource, "sameAssociationLocation", "associationStartsAtLocation", { normCitationPart: associationNorm });
  const associationStartsAtLocation = extractedFunction(fallbackSource, "associationStartsAtLocation", "associationCoversLocation", { sameAssociationLocation, Number, Boolean });
  assert(associationStartsAtLocation({ family: "usc", title: 8, start: { unit: "1182", path: [] } }, { family: "usc", title: 8, unit: "1182", path: [] }), "An association does not route to its exact reader unit.");
  assert(!associationStartsAtLocation({ family: "usc", title: 8, start: { unit: "1182", path: [] } }, { family: "cfr", title: 8, unit: "1182", path: [] }), "A note can leak into a different authority that happens to use the same unit number.");
  const associationFromStoredTargetKey = extractedFunction(fallbackSource, "associationFromStoredTargetKey", "associationMatchesCitationScope", { String, Number, parseCitation: () => null, associationFromCitationResult: () => null });
  assert.deepStrictEqual(plain(associationFromStoredTargetKey("usc:8:1182:a/2/D:")), { family: "usc", title: 8, citationSystem: "usc", start: { unit: "1182", path: ["a", "2", "D"] } }, "A newly persisted exact note-reference key cannot be decoded for cites: matching.");
  assert.deepStrictEqual(plain(associationFromStoredTargetKey("cfr:8:214.2:h/1:214.2:h/2")), { family: "cfr", title: 8, citationSystem: "cfr", start: { unit: "214.2", path: ["h", "1"] }, end: { unit: "214.2", path: ["h", "2"] } }, "A persisted range target key cannot be decoded.");
  const associationPathStartsWith = (pathParts, prefix) => prefix.length <= pathParts.length && prefix.every((token, index) => associationNorm(token) === associationNorm(pathParts[index]));
  const rangeRanks = new Map(["b/1/a/i", 1, "b/1/a/ii", 2, "b/1/a/iii", 3, "b/1/a/iii/i", 4, "b/1/b", 5].reduce((pairs, value, index, values) => index % 2 ? pairs : pairs.concat([[value, values[index + 1]]]), []));
  const compareAssociationLocations = (_family, _title, left, right) => (Number(left.unit) - Number(right.unit)) || ((rangeRanks.get((left.path || []).map(associationNorm).join("/")) || 0) - (rangeRanks.get((right.path || []).map(associationNorm).join("/")) || 0));
  const associationCoversLocation = extractedFunction(fallbackSource, "associationCoversLocation", "legalUnitNoteLocation", { sameAssociationLocation, compareAssociationLocations, pathStartsWith: associationPathStartsWith, normCitationPart: associationNorm, Number });
  const exactAssociation = { family: "usc", title: 8, start: { unit: "1153", path: ["b", "1", "A"] } };
  assert(associationCoversLocation(exactAssociation, { family: "usc", title: 8, unit: "1153", path: ["b", "1", "A"] }), "An exact association did not match its legal unit.");
  assert(!associationCoversLocation(exactAssociation, { family: "usc", title: 8, unit: "1153", path: ["b", "1", "A", "i"] }), "An exact association incorrectly matched a descendant.");
  const rangeAssociation = { family: "usc", title: 8, start: { unit: "1153", path: ["b", "1", "A", "i"] }, end: { unit: "1153", path: ["b", "1", "A", "iii"] } };
  assert(associationCoversLocation(rangeAssociation, { family: "usc", title: 8, unit: "1153", path: ["b", "1", "A", "ii"] }), "A deep range omitted an intervening subitem.");
  assert(associationCoversLocation(rangeAssociation, { family: "usc", title: 8, unit: "1153", path: ["b", "1", "A", "iii", "I"] }), "A deep range omitted the ending endpoint's descendants.");
  assert(!associationCoversLocation(rangeAssociation, { family: "usc", title: 8, unit: "1153", path: ["b", "1", "B"] }), "A deep range extended beyond its ending subtree.");
  const expandPackedHouseHref = extractedFunction(fallbackSource, "expandPackedHouseHref", "hydrateLegalReferences", { String });
  for (const [packed, expanded] of [
    ["u8/s1184/i/1", "/us/usc/t8/s1184/i/1"],
    ["p104/208", "/us/pl/104/208"],
    ["s110/3009", "/us/stat/110/3009"],
    ["a1952-06-27/ch477", "/us/act/1952-06-27/ch477"]
  ]) assert.strictEqual(expandPackedHouseHref(packed), expanded, `The browser did not expand packed House target ${packed}.`);
  const hydrateStart = fallbackSource.indexOf("    function hydrateLegalReferences(");
  const hydrateEnd = fallbackSource.indexOf("\n    function corpusRequiresEmbeddedUpgrade(", hydrateStart);
  assert(hydrateStart >= 0 && hydrateEnd > hydrateStart, "Could not extract the browser legal-reference hydrator.");
  const hydrateLegalReferences = vm.runInNewContext(`(${fallbackSource.slice(hydrateStart, hydrateEnd).trim()})`, {
    expandPackedHouseHref,
    hydratedLegalReferenceRoots: new WeakSet(),
    componentTokens: () => [],
    houseSectionUrl: extractedFunction(fallbackSource, "houseSectionUrl", "houseSubstructureFragment", { encodeURIComponent, String }),
    encodeURIComponent,
    Array,
    Number,
    Object,
    String
  });
  const runtimeHouseReferenceText = "section 1184(i)(1) of this title";
  const runtimeHouseReferenceFixture = {
    legalReferencePacking: { houseHrefs: ["u8/s1184/i/1"], legalTargets: [] },
    source: { text: runtimeHouseReferenceText, _lr: { t: [[0, 0, runtimeHouseReferenceText.length, 0, 1]] } }
  };
  hydrateLegalReferences(runtimeHouseReferenceFixture);
  assert.deepStrictEqual(plain(runtimeHouseReferenceFixture.source.references[0]), {
    start: 0,
    end: runtimeHouseReferenceText.length,
    houseHref: "/us/usc/t8/s1184/i/1",
    resolution: "local",
    targetPath: ["i", "1"],
    text: runtimeHouseReferenceText,
    provenance: "house-uslm-ref",
    ruleId: "house-uslm-ref",
    family: "usc",
    targetKind: "usc",
    targetTitle: "8",
    targetSection: "1184",
    officialUrl: "https://uscode.house.gov/us/usc/t8/s1184/"
  }, "The browser-side hydrator lost a packed local House target while retaining its local-resolution flag.");
  const runtimeCfrInaText = "section 101(a)(27)(H)";
  const runtimeCfrInaFixture = {
    source: { text: runtimeCfrInaText, references: [{ start: 0, end: runtimeCfrInaText.length, text: runtimeCfrInaText, family: "ina", resolution: "local", targetKind: "usc", targetTitle: "8", targetSection: "1101", targetPath: ["a", "27", "H"], inaSection: "101", provenance: "deterministic-context", ruleId: "context-cfr-ina-act-section" }] }
  };
  packLegalReferences(runtimeCfrInaFixture);
  hydrateLegalReferences(runtimeCfrInaFixture);
  assert.strictEqual(runtimeCfrInaFixture.source.references[0].ruleId, "context-cfr-ina-act-section", "The browser-side hydrator lost the packed CFR-to-INA parser rule.");
  const runtimeRuleDictionaryFixture = {
    source: {
      text: "x".repeat(PACKED_REFERENCE_RULES.length - 1),
      references: PACKED_REFERENCE_RULES.slice(1).map((ruleId, index) => ({
        start: index,
        end: index + 1,
        text: "x",
        family: "usc",
        resolution: "local",
        targetKind: "usc",
        targetTitle: "8",
        targetSection: "1101",
        targetPath: [],
        provenance: "deterministic-parser",
        ruleId
      }))
    }
  };
  packLegalReferences(runtimeRuleDictionaryFixture);
  hydrateLegalReferences(runtimeRuleDictionaryFixture);
  assert.deepStrictEqual(plain(runtimeRuleDictionaryFixture.source.references.map(reference => reference.ruleId)), PACKED_REFERENCE_RULES.slice(1), "The browser-side hydrator's compact rule dictionary differs from the build-time packer.");
  assert(!fallbackSource.includes("scheduledStudy") && !fallbackSource.includes("studyAccessLocked"), "Scheduled study locking remains in the application.");
  assert(fallbackSource.includes("https://www.ecfr.gov/current/title-"));
  assert(fallbackSource.includes("state.saveTimer = setTimeout(queueProfileWrite, 500);"));
  assert(fallbackSource.includes('suggestedName: "INASearch_Data.json"'));
  assert(fallbackSource.includes('format: "INASearchData"'));
  assert(fallbackSource.includes("Allow on every visit") && fallbackSource.includes("requestPersistentStorage"), "The vault reconnection flow does not explain persistent file permission or request persistent browser storage.");
  assert(full.html.includes('Date.parse(result?.nextCheckAfter || "")') && full.html.includes("scheduledAt - Date.now()"), "A long-running copy does not schedule its next eCFR check from the cached authority deadline.");
  assert(!fallbackSource.includes("showDirectoryPicker("), "Saving must not request access to a parent directory.");
  assert(fallbackSource.includes('id="savingMenuModal"'));
  assert(fallbackSource.includes("loadActiveProfile") && fallbackSource.includes("cachedProfileLoad"), "Startup does not attempt to restore the browser-saved profile.");
  assert(fallbackSource.includes("await mirrorVaultInBrowser(existing)") && fallbackSource.includes('fileSyncPending: cachedProfileLoad?.record?.fileSyncState?.status === "pending"'), "Filesystem-authoritative startup or pending-file recovery is not wired into the browser mirror.");
  assert(fallbackSource.includes('id="backupReminderToggle"') && fallbackSource.includes("BACKUP_REMINDER_INTERVAL_MS"), "The weekly filesystem-backup reminder controls are missing.");
  assert(fallbackSource.includes('id="reloadBrowserProfileButton"') && fallbackSource.includes('id="mergeBrowserProfileButton"'), "Browser-profile conflicts do not expose explicit reconciliation actions.");
  assert(fallbackSource.includes('id="settingsMenuButton"') && fallbackSource.includes('<h2 id="savingMenuTitle">Settings</h2>'), "The saving controls were not moved into the gear-accessed Settings menu.");
  assert(fallbackSource.includes('id="appearanceSettingsHeading"') && fallbackSource.includes('id="settingsThemeControls"'), "Settings lacks the appearance theme controls.");
  for (const id of ["themeCycleButton", "settingsThemeSelect", "settingsThemeSystemToggle"]) assert(fallbackSource.includes(`id="${id}"`), `Theme control ${id} is missing.`);
  assert(!fallbackSource.includes('id="systemThemeButton"'), "The retired second top-bar System-theme button remains.");
  assert(/id="settingsThemeSelect"[\s\S]{0,220}<option value="light">Day<\/option>[\s\S]{0,100}<option value="dark">Night<\/option>/.test(fallbackSource), "Settings does not use the Day/Night theme names.");
  assert(fallbackSource.includes('<span>Sync with system</span>') && fallbackSource.includes('els.settingsThemeSelect.disabled = profile.preferences.theme === "system";'), "Settings lacks an independent system-theme synchronization switch.");
  assert(/<span class="theme-controls" id="topThemeControls">\s*<button class="settings-menu-button" id="themeCycleButton"[\s\S]{0,180}<\/button>\s*<\/span>/.test(fallbackSource), "The top bar does not expose one compact cycling theme button.");
  for (const id of ["showDetailedStatusToggle", "hideTopThemeControlsToggle"]) assert(fallbackSource.includes(`id="${id}"`), `Top-bar visibility preference ${id} is missing.`);
  assert(!fallbackSource.includes('id="hideUpdateStatusToggle"') && !fallbackSource.includes('id="hideSaveStatusToggle"'), "The separate update/save status controls remain in Settings.");
  assert(fallbackSource.includes("Show Detailed Status") && fallbackSource.includes("Shows update availability and browser-saving status in the top bar"), "The combined status setting does not explain what enabling it displays.");
  assert(fallbackSource.includes('localStorage.getItem("ina-search-theme")') && fallbackSource.includes("applyThemePreference(profile.preferences.theme);"), "The last theme is not mirrored before paint and reconciled with the authoritative profile.");
  assert(fallbackSource.includes('on(els.themeCycleButton, "click", cycleThemePreference)') && fallbackSource.includes("profile.preferences.theme = next;\n      markProfileChanged();"), "The cycling theme button does not flow through profile autosave.");
  assert(fallbackSource.includes('const nextTheme = { light: "dark", dark: "system", system: "light" }[theme];') && fallbackSource.includes('const labels = { light: "Day", dark: "Night", system: "System" };'), "The top-bar theme button does not advertise the Day → Night → System cycle.");
  assert(fallbackSource.includes('SYSTEM_THEME_MEDIA?.addEventListener?.("change", syncThemeControls)') && fallbackSource.includes('effectiveThemePreference(theme)'), "Theme controls do not respond to the current or live system theme.");
  assert(fallbackSource.includes('els.saveStatus.hidden = !showDetailedStatus && els.saveStatus.dataset.statusKind !== "bad";') && fallbackSource.includes('els.corpusStatus.hidden = profile.preferences.showDetailedStatus !== true && kind !== "bad";') && fallbackSource.includes('els.topThemeControls.hidden = profile.preferences.hideTopThemeControls === true;'), "Routine status must respect the visibility preference while red errors remain visible.");
  assert(fallbackSource.includes(':root[data-theme="dark"]') && fallbackSource.includes(':root:not([data-theme="light"]):not([data-theme="dark"])'), "Manual and system dark-theme selectors are incomplete.");
  for (const token of ["--blue: #005288", "--canvas: #f5f7f9", "--ink: #1b1b1b", "--muted: #565c65", "--line: #dfe1e2", "--topbar: #005288"]) {
    assert(fallbackSource.includes(token), `The USCIS-inspired day palette is missing ${token}.`);
  }
  assert(contrastRatio("#ffffff", "#005288") >= 4.5, "White top-bar text does not meet WCAG AA contrast on USCIS blue.");
  assert(contrastRatio("#1b1b1b", "#ffffff") >= 4.5, "Primary day-theme text does not meet WCAG AA contrast on panels.");
  assert(contrastRatio("#565c65", "#ffffff") >= 4.5, "Secondary day-theme text does not meet WCAG AA contrast on panels.");
  assert(contrastRatio("#17365d", "#f5f7f9") >= 4.5, "Day-theme headings do not meet WCAG AA contrast on the canvas.");
  assert(fallbackSource.includes('--sans: "Source Sans Pro", "Source Sans 3"') && fallbackSource.includes('--serif: "Merriweather", "Merriweather Web", Georgia'), "The offline USCIS-inspired font stacks are missing.");
  assert.strictEqual(fs.existsSync(path.join(root, "src", "PatrickHand-Regular.ttf.base64")), false, "The retired Patrick Hand font payload remains in the source tree.");
  assert.strictEqual(fs.existsSync(path.join(root, "src", "PatrickHand-OFL.txt")), false, "The unused Patrick Hand license remains after removing its bundled asset.");
  assert(!fallbackSource.includes('font-family: "Patrick Hand"') && !fallbackSource.includes("__PATRICK_HAND_FONT_BASE64__"), "The standalone template still references the retired Patrick Hand bundle.");
  assert(fallbackSource.includes('font-family: "Segoe Print","Bradley Hand","Comic Sans MS",var(--serif);'), "Citation notes lost their installed-system handwritten font stack and rule-text fallback.");
  assert(!/citation-note[^}]*\bcursive\b/.test(fallbackSource), "Citation notes still use a generic cursive fallback.");
  const standaloneBuildSource = fs.readFileSync(path.join(root, "tools", "build-standalone.js"), "utf8");
  assert(!standaloneBuildSource.includes("PatrickHand-Regular.ttf.base64") && !standaloneBuildSource.includes("__PATRICK_HAND_FONT_BASE64__"), "The standalone builder still reads or injects Patrick Hand.");
  assert(!/@font-face[^}]+https?:/s.test(fallbackSource), "The standalone page downloads a font instead of embedding it.");
  assert(fallbackSource.includes('id="inaCitationLinksToggle"') && fallbackSource.includes('Convert citations to INA format'), "The Settings menu lacks the INA statutory-link display preference.");
  assert(fallbackSource.includes('id="highlightInaCitationLinksToggle"') && fallbackSource.includes('Highlight converted INA citations in yellow'), "The Settings menu lacks the independent INA-link color preference.");
  assert(fallbackSource.includes('id="defaultStartupQueryInput"') && fallbackSource.includes('Default search or citation on startup'), "Settings lacks the configurable startup citation.");
  assert(fallbackSource.includes('id="clearDefaultStartupQueryButton"') && fallbackSource.includes('Clear this field to open with an empty search bar'), "Settings does not provide a clear empty-startup path.");
  const appearanceSettingsStart = fallbackSource.indexOf('id="appearanceSettingsHeading"');
  const legalTextSettingsStart = fallbackSource.indexOf('id="legalReaderSettingsHeading">Legal text &amp; citations');
  const workspaceSettingsStart = fallbackSource.indexOf('id="workspaceSettingsHeading">Search &amp; workspace');
  const navigationSettingsStart = fallbackSource.indexOf('id="navigationSettingsHeading">Navigation &amp; scrolling');
  assert(appearanceSettingsStart < legalTextSettingsStart && legalTextSettingsStart < workspaceSettingsStart && workspaceSettingsStart < navigationSettingsStart, "Settings sections are not arranged from appearance through reading, workspace, and navigation.");
  assert(fallbackSource.indexOf('id="notesUseHandwrittenFontToggle"') < legalTextSettingsStart, "Citation-note display settings are not grouped with appearance controls.");
  assert(fallbackSource.indexOf('id="defaultStartupQueryInput"') > workspaceSettingsStart && fallbackSource.indexOf('id="defaultStartupQueryInput"') < navigationSettingsStart, "Startup behavior is not grouped with search and workspace controls.");
  for (const id of ["legalNavigatorVisibilitySelect", "syncCfrCommonDepthFromStatuteToggle", "pageViewOffsetInput"]) assert(fallbackSource.indexOf(`id="${id}"`) > navigationSettingsStart, `${id} is not grouped with navigation and scrolling.`);
  assert(fallbackSource.includes('setReadingOffsetPreference("pageViewOffsetPercent"'), "The shared percentage control is not wired to the persisted reading offset.");
  assert(fallbackSource.includes('.settings-toggle input[type="checkbox"] { width: 19px; height: 19px;') && !fallbackSource.includes('.settings-toggle input { width: 19px; height: 19px;'), "The settings checkbox rule still collapses percentage inputs to checkbox dimensions.");
  const protectableProfile = { notes: [], highlights: [], referenceInsertions: { records: [] }, preferences: { backupReminder: "weekly" } };
  const profileHasAnnotations = extractedFunction(fallbackSource, "profileHasAnnotations", "profileHasProtectableContent", { profile: protectableProfile, Boolean });
  const profileHasProtectableContent = extractedFunction(fallbackSource, "profileHasProtectableContent", "profileSetupMode", { profile: protectableProfile, defaultProfile: () => ({ preferences: blankProfile.preferences }), Boolean });
  protectableProfile.updatedAt = new Date().toISOString();
  protectableProfile.tipProgress = { currentTipId: 1, lastAdvancedLocalDate: "2026-10-06", dismissedLocalDate: null };
  assert.strictEqual(profileHasProtectableContent(), false, "Default settings and automatic tip progress triggered a data-file warning.");
  protectableProfile.preferences.theme = "dark";
  assert.strictEqual(profileHasProtectableContent(), true, "Customized settings were excluded from data-file protection.");
  protectableProfile.preferences.theme = "light";
  assert.strictEqual(profileHasProtectableContent(), false, "Restoring the default setting still required data-file protection.");
  assert(fallbackSource.includes('id="profileSetupTitle">Save a data file to protect your work</strong>') && fallbackSource.includes("your notes, highlights, settings, and other research exist only in this browser and can be lost"), "The data-file warning does not explain which saved work is at risk.");
  protectableProfile.notes = [{ id: "note" }];
  assert.strictEqual(profileHasProtectableContent(), true, "A note does not activate durable-data protection.");
  protectableProfile.notes = [];
  protectableProfile.highlights = [{ id: "highlight" }];
  assert.strictEqual(profileHasProtectableContent(), true, "A highlight does not activate durable-data protection.");
  protectableProfile.highlights = [];
  protectableProfile.referenceInsertions.records = [{ key: "insertion" }];
  assert.strictEqual(profileHasProtectableContent(), true, "A persisted reference insertion does not activate durable-data protection.");
  protectableProfile.referenceInsertions.records = [];
  const protectableState = { browserSaveConflict: false, browserSaveError: "", browserStorageAvailable: true, profileChanged: true, backupReminderDue: true, fileConnected: false };
  const profileSetupMode = extractedFunction(fallbackSource, "profileSetupMode", "renderProfileSetupNotice", { profile: protectableProfile, state: protectableState, profileHasProtectableContent, profileHasAnnotations });
  assert.strictEqual(profileSetupMode(), "idle", "Default settings display the bold data-file warning.");
  protectableProfile.preferences.theme = "dark";
  assert.strictEqual(profileSetupMode(), "idle", "Customized settings displayed a backup reminder without notes or highlights.");
  protectableProfile.preferences.theme = "light";
  protectableProfile.notes = [{ id: "note" }];
  assert.strictEqual(profileSetupMode(), "backup", "A due reminder is not shown after the user creates a note.");
  protectableState.browserSaveConflict = true;
  assert.strictEqual(profileSetupMode(), "conflict", "An annotation-bearing profile does not surface its save conflict.");
  protectableState.browserSaveConflict = false;
  protectableState.browserSaveError = "fixture failure";
  assert.strictEqual(profileSetupMode(), "error", "An annotation-bearing profile does not surface its save error.");
  assert(fallbackSource.includes('els.saveStatus.disabled = false;'));
  assert(fallbackSource.includes('button.status-chip { cursor: pointer; font-family: inherit; font-size: 11px; }'), "The Saving status button lost its compact status typography.");
  assert(fallbackSource.includes("Import saved data") && !fallbackSource.includes('id="savingMenuDownloadButton"'), "The settings dialog retained its redundant JSON-download action.");
  assert(!fallbackSource.includes("Importing an old three-file AuthoritySearch version?"), "The obsolete three-file import explanation remains in Settings.");
  assert(fallbackSource.includes('data-connect-filesystem-autosaving>connect a data file</button>')
    && fallbackSource.includes('savingMenuEnableButton.addEventListener("click", connectFilesystemAutosavingFromSettings)')
    && fallbackSource.includes('event.target.closest("[data-connect-filesystem-autosaving]")')
    && fallbackSource.includes("connectFilesystemAutosavingFromSettings()"), "The inline connect-a-data-file action does not share the filesystem-autosaving flow.");
  const resetNotes = [{ id: "note-kept" }];
  const resetTutorialProgress = { schemaVersion: 1, modules: { notes: { status: "completed" } } };
  const resetInsertionRecords = [{ key: "insertion-kept" }];
  const resetProfile = {
    profileId: "profile-kept",
    notes: resetNotes,
    tutorialProgress: resetTutorialProgress,
    referenceInsertions: { schemaVersion: 1, records: resetInsertionRecords },
    preferences: { theme: "dark", statutoryNavigationSystem: "ina", persistInlineReferenceInsertions: true, customNondefault: true }
  };
  const resetState = { view: "notes", statuteHierarchyAuthority: "ina", lastScrollSyncedCitation: "old", tutorialPromptDismissed: true, focusedCitationMode: false, allResults: [] };
  let resetMarks = 0;
  let resetFocuses = 0;
  let resetToast = "";
  const resetSettingsToDefaults = extractedFunction(fallbackSource, "resetSettingsToDefaults", "resetProfileContentToDefaults", {
    state: resetState,
    els: { search: { value: "president" }, resetSettingsButton: { focus() { resetFocuses += 1; } } },
    profile: resetProfile,
    referenceInsertionSessionRecords: () => resetInsertionRecords,
    structuredCloneSafe: value => JSON.parse(JSON.stringify(value)),
    defaultProfile: () => ({ preferences: { theme: "light", statutoryNavigationSystem: "usc", persistInlineReferenceInsertions: false, automaticCfrUpdates: false } }),
    referenceInsertionPersistenceRoot: (_enabled, records) => ({ schemaVersion: 1, records: [...records] }),
    $$: () => [],
    applyThemePreference: () => {},
    syncCitationJumpAnimationPreference: () => {},
    refreshScrollSearchPreference: () => {},
    syncAppearanceControls: () => {},
    stopCorpusMaintenance: () => {},
    renderTutorialEntryLabels: () => {},
    markProfileChanged: () => { resetMarks += 1; },
    openClearedSearchHierarchy: () => assert.fail("A nonblank Notes view was replaced by the empty legal hierarchy."),
    refreshStatutoryCitationDisplay: () => {},
    refreshLegalNavigatorVisibility: () => {},
    syncNavigationDepthSettings: () => {},
    rerenderOccurrenceExpansionPreference: () => {},
    showCurrentSearchResults: () => {},
    renderSavingMenu: () => {},
    toast: message => { resetToast = message; },
    String
  });
  resetSettingsToDefaults();
  assert.strictEqual(resetProfile.profileId, "profile-kept", "Reset Settings replaced the profile identity.");
  assert.strictEqual(resetProfile.notes, resetNotes, "Reset Settings replaced or removed notes.");
  assert.strictEqual(resetProfile.tutorialProgress, resetTutorialProgress, "Reset Settings replaced tutorial progress.");
  assert.deepStrictEqual(resetProfile.referenceInsertions.records, resetInsertionRecords, "Reset Settings removed inserted-reference records.");
  assert.strictEqual(resetProfile.preferences.theme, "light", "Reset Settings did not restore the default Day theme.");
  assert.strictEqual(resetProfile.preferences.customNondefault, undefined, "Reset Settings retained a nondefault preference.");
  assert.strictEqual(resetProfile.preferences.persistInlineReferenceInsertions, true, "Reset Settings disabled persistence needed to retain existing inserted references.");
  assert.strictEqual(resetMarks, 1, "Reset Settings did not queue exactly one profile save.");
  assert.strictEqual(resetFocuses, 1, "Reset Settings did not return focus to its reset control.");
  assert(resetToast.includes("Notes and inserted references were not changed"), "Reset Settings did not confirm its data-preservation boundary.");
  const resetEverythingProfile = {
    schemaVersion: 5,
    profileId: "profile-kept",
    createdAt: "2025-01-02T03:04:05.000Z",
    updatedAt: "2026-08-31T12:00:00.000Z",
    notes: [{ id: "note-removed" }],
    highlights: [{ id: "highlight-removed" }],
    annotationOrdinals: { "usc:1101": 4 },
    tutorialProgress: { schemaVersion: 1, modules: { "quick-start": { status: "completed" } } },
    tipProgress: { schemaVersion: 1, currentTipId: 12, lastAdvancedLocalDate: "2026-08-31", dismissedLocalDate: null },
    referenceInsertions: { schemaVersion: 1, records: [{ key: "insertion-removed" }] },
    preferences: { theme: "dark", customNondefault: true }
  };
  const resetEverythingDefaults = {
    schemaVersion: 5,
    profileId: "new-profile-id",
    createdAt: "2026-09-01T12:00:00.000Z",
    updatedAt: null,
    notes: [],
    highlights: [],
    annotationOrdinals: {},
    tipProgress: { schemaVersion: 1, currentTipId: null, lastAdvancedLocalDate: null, dismissedLocalDate: null },
    referenceInsertions: { schemaVersion: 1, records: [] },
    preferences: { theme: "light", statutoryNavigationSystem: "usc" }
  };
  const resetEverythingState = {};
  let replacementInsertionRecords = null;
  const resetProfileContentToDefaults = extractedFunction(fallbackSource, "resetProfileContentToDefaults", "resetEverythingToDefaults", {
    profile: resetEverythingProfile,
    state: resetEverythingState,
    structuredCloneSafe: value => JSON.parse(JSON.stringify(value)),
    defaultProfile: () => resetEverythingDefaults,
    replaceReferenceInsertionSession: records => { replacementInsertionRecords = records; }
  });
  const resetEverythingResult = resetProfileContentToDefaults();
  assert.strictEqual(resetEverythingResult, resetEverythingProfile, "Reset Everything replaced the live profile object instead of clearing it in place.");
  assert.strictEqual(resetEverythingProfile.profileId, "profile-kept", "Reset Everything replaced the active profile identity.");
  assert.strictEqual(resetEverythingProfile.createdAt, "2025-01-02T03:04:05.000Z", "Reset Everything replaced the profile creation date.");
  assert.deepStrictEqual(resetEverythingProfile.notes, [], "Reset Everything retained notes.");
  assert.deepStrictEqual(resetEverythingProfile.highlights, [], "Reset Everything retained highlights.");
  assert.deepStrictEqual(resetEverythingProfile.annotationOrdinals, {}, "Reset Everything retained annotation counters.");
  assert.deepStrictEqual(resetEverythingProfile.referenceInsertions.records, [], "Reset Everything retained inserted references.");
  assert(!Object.hasOwn(resetEverythingProfile, "tutorialProgress"), "Reset Everything retained tutorial progress.");
  assert.strictEqual(resetEverythingProfile.tipProgress.currentTipId, null, "Reset Everything retained daily-tip progress.");
  assert.strictEqual(resetEverythingProfile.preferences.theme, "light", "Reset Everything did not restore default settings.");
  assert.strictEqual(resetEverythingProfile.preferences.customNondefault, undefined, "Reset Everything retained a nondefault preference.");
  assert.strictEqual(replacementInsertionRecords?.length, 0, "Reset Everything did not clear the live inserted-reference session.");
  const resetEverythingSource = fallbackSource.slice(fallbackSource.indexOf("function resetEverythingToDefaults()"), fallbackSource.indexOf("function requestReset"));
  assert(resetEverythingSource.includes("state.inlineNoteEditor = null")
    && resetEverythingSource.includes("insertedReferenceMaterializedKeys.clear()")
    && resetEverythingSource.includes("resetAnnotationIndex()")
    && resetEverythingSource.includes("markProfileChanged()")
    && resetEverythingSource.includes("await queueProfileWrite(true)")
    && resetEverythingSource.includes("await globalThis.INASearchStorage?.clearResetCaches()")
    && resetEverythingSource.includes("location.reload()"), "Reset Everything does not save the blank profile, clear caches, and reload the embedded corpus.");
  const themeDeclarationsStart = fallbackSource.indexOf('    const THEME_STORAGE_KEY = "ina-search-theme";');
  const themeDeclarationsEnd = fallbackSource.indexOf("\n    const state = {", themeDeclarationsStart);
  assert(themeDeclarationsStart >= 0 && themeDeclarationsEnd > themeDeclarationsStart, "Could not extract the theme preference functions.");
  const themeDocument = { documentElement: { dataset: {} } };
  const themeMetadata = new Map();
  const themeRuntime = vm.runInNewContext(`${fallbackSource.slice(themeDeclarationsStart, themeDeclarationsEnd)}\n({ normalizeThemePreference, systemThemePreference, effectiveThemePreference, applyThemePreference })`, {
    document: themeDocument,
    localStorage: { setItem: (key, value) => themeMetadata.set(key, value) },
    matchMedia: () => ({ matches: true })
  });
  assert.strictEqual(themeRuntime.normalizeThemePreference("system"), "system");
  assert.strictEqual(themeRuntime.normalizeThemePreference("light"), "light");
  assert.strictEqual(themeRuntime.normalizeThemePreference("dark"), "dark");
  assert.strictEqual(themeRuntime.normalizeThemePreference("sepia"), "light", "Unsupported themes must normalize to Day.");
  assert.strictEqual(themeRuntime.systemThemePreference(), "dark", "The system-theme indicator did not read the dark OS preference.");
  assert.strictEqual(themeRuntime.effectiveThemePreference("system"), "dark", "System mode did not resolve to the current OS theme.");
  assert.strictEqual(themeRuntime.effectiveThemePreference("light"), "light", "Manual Light was replaced by the OS theme.");
  assert.strictEqual(themeRuntime.applyThemePreference("light"), "light");
  assert.strictEqual(themeDocument.documentElement.dataset.theme, "light", "Manual Light did not apply to the document root.");
  assert.strictEqual(themeMetadata.get("ina-search-theme"), "light", "The early-paint theme mirror was not updated.");
  assert.strictEqual(themeRuntime.applyThemePreference("invalid"), "light");
  assert.strictEqual(themeDocument.documentElement.dataset.theme, "light", "An invalid theme did not fall back to Day.");
  const cyclingThemeProfile = { preferences: { theme: "light" } };
  const cyclingThemeSequence = [];
  const cycleThemePreference = extractedFunction(fallbackSource, "cycleThemePreference", "setTopBarVisibilityPreference", {
    profile: cyclingThemeProfile,
    normalizeThemePreference: themeRuntime.normalizeThemePreference,
    setThemePreference: value => { cyclingThemeSequence.push(value); cyclingThemeProfile.preferences.theme = value; }
  });
  cycleThemePreference();
  cycleThemePreference();
  cycleThemePreference();
  assert.deepStrictEqual(cyclingThemeSequence, ["dark", "system", "light"], "The theme button does not cycle Day → Night → System → Day.");
  const vaultDeclarationsStart = fallbackSource.indexOf("    function makeVaultId(");
  const vaultDeclarationsEnd = fallbackSource.indexOf("\n\n    function applyVaultProfile(", vaultDeclarationsStart);
  assert(vaultDeclarationsStart >= 0 && vaultDeclarationsEnd > vaultDeclarationsStart, "Could not extract the JSON vault functions.");
  const vaultState = { vaultId: "vault-fixture-1234", vaultRevision: 0 };
  const vaultFunctions = vm.runInNewContext(`${fallbackSource.slice(vaultDeclarationsStart, vaultDeclarationsEnd)}\n({ validateVaultDocument, vaultFromText, serializeVault })`, {
    Date,
    JSON,
    Number,
    String,
    globalThis: { crypto: { randomUUID: () => "vault-fixture-1234" } },
    makeId: () => "vault-fixture-1234",
    state: vaultState,
    isValidProfile: value => Boolean(value && value.schemaVersion === 5 && Array.isArray(value.notes) && value.preferences),
    normalizeProfile: value => JSON.parse(JSON.stringify(value))
  });
  const vaultText = vaultFunctions.serializeVault(blankProfile, 0);
  const vaultRoundTrip = plain(vaultFunctions.vaultFromText(vaultText));
  assert.strictEqual(vaultRoundTrip.format, "INASearchData", "The saved-data file lacks its format discriminator.");
  assert.strictEqual(vaultRoundTrip.schemaVersion, 1, "The saved-data file lacks a stable vault schema.");
  assert.strictEqual(vaultRoundTrip.vaultId, vaultState.vaultId, "The saved-data vault identity did not round-trip.");
  assert.deepStrictEqual(vaultRoundTrip.profile, blankProfile, "The JSON vault changed the saved profile.");
  assert.throws(() => vaultFunctions.vaultFromText(JSON.stringify({ format: "INASearchData", schemaVersion: 1, vaultId: "different-vault", revision: 0, profile: {} })), /valid profile/, "An invalid JSON vault was accepted.");
  let fakeVaultText = vaultText, pendingVaultText = null;
  const fakeVaultHandle = {
    async getFile() { return { async text() { return fakeVaultText; } }; },
    async createWritable() {
      return {
        async write(value) { pendingVaultText = String(value); },
        async close() { fakeVaultText = pendingVaultText; pendingVaultText = null; }
      };
    }
  };
  const writeVaultStart = fallbackSource.indexOf("    async function writeVaultSnapshot(");
  const writeVaultEnd = fallbackSource.indexOf("\n\n    async function requestProfileStoragePersistence(", writeVaultStart);
  const writeVaultSnapshot = vm.runInNewContext(`(${fallbackSource.slice(writeVaultStart, writeVaultEnd).trim()})`, {
    state: { ...vaultState, fileHandle: fakeVaultHandle },
    vaultFromText: vaultFunctions.vaultFromText,
    serializeVault: vaultFunctions.serializeVault
  });
  const writtenRevision = await writeVaultSnapshot(blankProfile, 7);
  assert.strictEqual(writtenRevision, 7, "A verified vault write did not return its queued profile revision.");
  assert.strictEqual(vaultFunctions.vaultFromText(fakeVaultText).revision, 1, "The verified vault write did not advance its file revision.");
  fakeVaultText = JSON.stringify({ ...vaultFunctions.vaultFromText(fakeVaultText), revision: 9 });
  await assert.rejects(() => writeVaultSnapshot(blankProfile, 8), /changed in another window or device/, "A newer external vault revision was silently overwritten.");
  const queueProfileWriteFixture = ({ state, writeVaultSnapshot = async () => {}, saveVaultInBrowser, maybeShowBackupReminder = async () => {} }) => extractedFunction(fallbackSource, "queueProfileWrite", "requestWritePermission", {
    state,
    profileSnapshot: () => blankProfile,
    updateSaveStatus: () => {},
    writeVaultSnapshot,
    markFilesystemProtection: async () => {},
    vaultDocument: profile => ({ format: "INASearchData", schemaVersion: 1, vaultId: "vault-fixture-1234", revision: state.vaultRevision, profile }),
    saveVaultInBrowser,
    updateProfileSummary: () => {},
    maybeShowBackupReminder,
    renderSources: () => {},
    toast: () => {},
    Date,
    String
  });
  const browserOnlyWrites = [];
  let autosaveReminderChecks = 0;
  const browserOnlyState = { profileRevision: 2, profileChanged: true, saveQueue: Promise.resolve(), browserSaveConflict: false, browserSaveError: "", browserStorageAvailable: true, fileHandle: null, fileConnected: false, fileSyncPending: false, vaultRevision: 0, vaultId: "vault-fixture-1234", view: "search", profileValid: false };
  await queueProfileWriteFixture({ state: browserOnlyState, saveVaultInBrowser: async (vault, details) => browserOnlyWrites.push({ vault, details }), maybeShowBackupReminder: async () => { autosaveReminderChecks += 1; } })();
  assert.strictEqual(autosaveReminderChecks, 0, "Autosaving current-session changes triggered a startup-only backup reminder.");
  assert.strictEqual(browserOnlyState.profileChanged, false, "A successful browser-only autosave left the profile dirty.");
  assert.strictEqual(browserOnlyState.profileValid, true, "A successful browser-only autosave did not validate the working profile.");
  assert.strictEqual(browserOnlyWrites[0].details.fileSyncState.status, "none", "A browser-only profile was incorrectly marked as filesystem-synchronized.");
  const fallbackWrites = [];
  const fallbackState = { ...browserOnlyState, profileRevision: 3, profileChanged: true, saveQueue: Promise.resolve(), fileHandle: {}, fileConnected: true, fileSyncPending: false };
  await queueProfileWriteFixture({
    state: fallbackState,
    writeVaultSnapshot: async () => { throw new Error("fixture filesystem failure"); },
    saveVaultInBrowser: async (vault, details) => fallbackWrites.push({ vault, details })
  })();
  assert.strictEqual(fallbackState.fileConnected, false, "A failed filesystem write remained connected.");
  assert.strictEqual(fallbackState.fileSyncPending, true, "A failed filesystem write did not mark the browser copy for reconciliation.");
  assert.strictEqual(fallbackState.profileChanged, false, "A filesystem failure prevented the browser fallback from saving the profile.");
  assert.strictEqual(fallbackWrites[0].details.fileSyncState.status, "pending", "The browser fallback did not record pending filesystem reconciliation.");
  const conflictState = { ...browserOnlyState, profileRevision: 4, profileChanged: true, saveQueue: Promise.resolve(), browserSaveConflict: false, browserSaveError: "" };
  await queueProfileWriteFixture({
    state: conflictState,
    saveVaultInBrowser: async () => { const error = new Error("fixture conflict"); error.name = "ProfileConflictError"; throw error; }
  })();
  assert.strictEqual(conflictState.browserSaveConflict, true, "A stale browser write did not stop autosaving on conflict.");
  assert.strictEqual(conflictState.profileChanged, true, "A stale browser write discarded the conflicting in-memory work.");
  assert(fallbackSource.includes('id="view-definitions"'));
  assert(fallbackSource.includes('data-view="definitions"'));
  assert(/<span class="top-view-controls"[^>]*aria-label="About and definitions">[\s\S]{0,240}<button class="top-view-button about-view-button" id="aboutMenuButton"[^>]*data-view="sources"[^>]*aria-label="Open About"[\s\S]{0,420}<button class="top-view-button" id="definitionsMenuButton"[^>]*data-view="definitions"[^>]*aria-label="Open Definitions"[\s\S]{0,220}<svg class="topbar-icon-svg"/.test(fallbackSource), "About and Definitions are not exposed as adjacent question-mark and book controls.");
  assert(!fallbackSource.includes('id="resourcesMenu"') && !fallbackSource.includes('id="resourcesMenuSummary"') && !fallbackSource.includes('>Resources</summary>'), "The retired Resources dropdown remains in the header.");
  assert(fallbackSource.includes('.topbar {\n      position: sticky;') && fallbackSource.includes('grid-template-columns: auto minmax(0, 1fr) auto;') && fallbackSource.includes('.topbar-main { position: relative; display: flex;'), "The wide header is not composed as one compact logo/search/status row.");
  assert(fallbackSource.includes('.global-search .search-field-shell { flex: 1; min-width: 120px; }'), "The search field cannot shrink enough to keep the complete header on one row.");
  assert(fallbackSource.includes('@media (max-width: 900px)') && fallbackSource.includes('.brand small { display: none; }'), "The brand subtitle does not yield space before an 864-pixel viewport.");
  assert(fallbackSource.includes('.topbar.search-on-second-row .global-search { grid-column: 1 / -1; grid-row: 2; width: 100%; }') && fallbackSource.includes('if (shell.clientWidth < 360) topbar.classList.add("brand-logo-only")') && fallbackSource.includes('if (shell.clientWidth < 260) topbar.classList.add("search-on-second-row")'), "The brand must yield its text before the whole search toolset moves to another row.");
  assert(fallbackSource.includes('for (const button of [els.aboutMenuButton, els.definitionsMenuButton]) button.addEventListener("click", () => closeSearchResults(button.dataset.view));'), "The direct About and Definitions controls are not wired to their views.");
  assert(fallbackSource.includes('id="view-search" aria-label="Search results"'), "Search is not the default visible view.");
  assert(fallbackSource.includes('id="view-definitions" hidden aria-labelledby="definitionsHeading"'), "Definitions remains the default visible view.");
  assert(fallbackSource.includes('view: "search"'), "The startup state does not open the legal search view.");
  assert(!/id="view-(?:visas|immigrants|quiz)"/.test(fallbackSource), "A retired classification-study view remains in the application.");
  assert(/<div class="search-field-shell">[\s\S]*?<input class="search-input"[\s\S]*?<button class="search-suggestion-inline" id="searchSuggestionButton"/.test(fallbackSource), "The rotating suggestion is not integrated into the main search field.");
  assert(fallbackSource.includes('placeholder="Search INA, CFR, and notes"'), "The main search placeholder does not match the active search sources.");
  assert(!fallbackSource.includes("impliedUscTitle") && !fallbackSource.includes("implied-usc-title") && !fallbackSource.includes("has-implied-usc-title"), "The retired implied Title 8 marker remains in the application shell.");
  assert(fallbackSource.includes("updateSearchSuggestionVisibility();"), "The integrated search suggestion does not hide when a query is present.");
  assert(fallbackSource.includes('id="searchScopeToken"') && fallbackSource.includes('id="searchScopeLabel"') && fallbackSource.includes('id="searchScopeInput"'), "The inline citation-filter editor is missing from the main search field.");
  assert(fallbackSource.includes("background: rgba(46,110,156,.22)") && fallbackSource.includes("has-search-scope"), "The inline in: citation editor is not presented as a subtle blue embedded field.");
  assert(!/id="searchScopeInput"[^>]*placeholder=/.test(fallbackSource), "The empty in: citation editor still displays flavor text that resembles a prefilled range.");
  const doubleSpaceScopeInput = { value: "INA 101-215 " };
  const doubleSpaceMainInput = { value: "unlawful presence", focused: false, selection: null, focus() { this.focused = true; }, setSelectionRange(start, end) { this.selection = [start, end]; } };
  let doubleSpacePrevented = false;
  let doubleSpaceRefreshes = 0;
  const escapeSearchScopeOnSecondSpace = extractedFunction(fallbackSource, "escapeSearchScopeOnSecondSpace", "resetSearchState", {
    els: { searchScopeInput: doubleSpaceScopeInput, search: doubleSpaceMainInput },
    refreshSearchScope: () => { doubleSpaceRefreshes += 1; }
  });
  assert(escapeSearchScopeOnSecondSpace({ key: " ", altKey: false, ctrlKey: false, metaKey: false, preventDefault: () => { doubleSpacePrevented = true; } }), "The second consecutive space did not exit the citation editor.");
  assert.strictEqual(doubleSpaceScopeInput.value, "INA 101-215", "The first escape-space was not erased from the citation field.");
  assert(doubleSpacePrevented && doubleSpaceMainInput.focused && doubleSpaceRefreshes === 1, "The double-space escape did not return focus to the main search field and refresh the scope.");
  const scopeValidationClasses = new Set();
  const scopeShellClasses = new Set();
  const scopeValidationAttributes = {};
  const scopeValidationState = { searchScopeActive: true, searchScopeEditing: true, searchScopeText: "ina101-", searchScope: { valid: false, message: "Enter a valid ending citation for this range." }, searchScopeMode: "in" };
  const scopeValidationShell = {
    classList: { toggle: (name, active) => active ? scopeShellClasses.add(name) : scopeShellClasses.delete(name) },
    style: { removeProperty: () => {} }
  };
  const scopeValidationElements = {
    search: { closest: () => scopeValidationShell },
    searchScopeToken: { hidden: false, classList: { toggle: (name, active) => active ? scopeValidationClasses.add(name) : scopeValidationClasses.delete(name) } },
    searchScopeLabel: { textContent: "" },
    searchScopeInput: { title: "", setAttribute(name, value) { scopeValidationAttributes[name] = value; } },
    searchScopeClear: { setAttribute(name, value) { scopeValidationAttributes[`clear-${name}`] = value; } }
  };
  const renderSearchScopeEditor = extractedFunction(fallbackSource, "renderSearchScopeEditor", "refreshSearchScope", {
    state: scopeValidationState,
    els: scopeValidationElements,
    syncSearchScopeEditorWidth: () => {},
    updateSearchSuggestionVisibility: () => {}
  });
  renderSearchScopeEditor();
  assert(!scopeValidationClasses.has("invalid") && scopeValidationAttributes["aria-invalid"] === "false", "An incomplete citation range turns red while its field is actively being edited.");
  scopeValidationState.searchScopeEditing = false;
  renderSearchScopeEditor();
  assert(scopeValidationClasses.has("invalid") && scopeValidationAttributes["aria-invalid"] === "true", "An incomplete citation range is not marked invalid after the user leaves its field.");
  scopeValidationState.searchScopeEditing = true;
  scopeValidationState.searchScope = { valid: true, label: "INA 101–212" };
  renderSearchScopeEditor();
  assert(!scopeValidationClasses.has("invalid"), "A completed valid range retained invalid styling while still focused.");
  scopeValidationState.searchScopeMode = "cites";
  renderSearchScopeEditor();
  assert.strictEqual(scopeValidationElements.searchScopeLabel.textContent, "cites:", "The shared citation editor did not identify citation-source mode.");
  assert(/results must cite/i.test(scopeValidationAttributes["aria-label"]), "The cites: editor retained the in: accessibility label.");
  assert(fallbackSource.includes('els.searchScopeInput.addEventListener("focus"') && fallbackSource.includes('els.searchScopeInput.addEventListener("blur"'), "The citation editor does not explicitly defer and restore validation styling across focus changes.");
  const incrementalInScopeState = {
    query: "", searchScopeActive: true, searchScopeMode: "in", searchScopeText: "", searchScope: { valid: false, message: "Enter a citation or citation range." },
    focusedCitationMode: false, lastSearchQuery: "", citation: null, selected: null
  };
  const incrementalInScopeElements = { search: { value: "" }, detail: { innerHTML: "" } };
  let incrementalInScopeTopLevelOpens = 0;
  let incrementalInScopeResultViews = 0;
  const runIncrementalInScopeSearch = extractedFunction(fallbackSource, "runSearch", "shouldDeferBroadSearch", {
    invalidateMainSearchWork: () => {},
    cancelLegalReaderScroll: () => {},
    state: incrementalInScopeState,
    els: incrementalInScopeElements,
    refreshSearchScope: () => incrementalInScopeState.searchScope,
    renderSearchScopeEditor: () => {},
    parseLegalWorkspaceInput: () => null,
    parseFocusedCitationInput: () => null,
    resetOccurrenceWorkspacePresentation: () => {},
    tryRunCitationSourceSearch: () => false,
    tryRunOccurrenceSearch: () => false,
    exitFocusedCitationMode: () => {},
    parseDefinitionCommand: () => null,
    parseCitation: () => null,
    applyAutomaticStatuteHierarchyAuthority: () => {},
    renderCitationFeedback: () => {},
    openTopLevelStatuteHierarchy: () => { incrementalInScopeTopLevelOpens += 1; },
    showSearchResults: () => { incrementalInScopeResultViews += 1; },
    setSearchResults: () => {},
    renderResults: () => {},
    escapeHtml: value => String(value)
  });
  runIncrementalInScopeSearch();
  assert.strictEqual(incrementalInScopeTopLevelOpens, 0, "Typing in: still resets the search to the top-level statute hierarchy.");
  assert.strictEqual(incrementalInScopeResultViews, 1, "Typing in: does not retain the active search-scope editor.");
  assert(incrementalInScopeElements.detail.innerHTML.includes("Finish the citation scope"), "An empty in: scope does not remain open for the user to finish typing its citation.");
  const startupSearchQuery = extractedFunction(fallbackSource, "startupSearchQuery", "showSearchResults", { INASearchStartup: startupRuntime, URLSearchParams, String, INA_SEARCH_COMMAND: require("../src/INASearch-Command"), DEFAULT_STARTUP_QUERY: "", profile: { preferences: { defaultStartupQuery: "" } } });
  assert.strictEqual(startupSearchQuery({ search: "?q=22%20CFR%2042.11" }, "INA 245"), "22 CFR 42.11", "The startup query does not give URL citations priority over the configured default.");
  assert.strictEqual(startupSearchQuery({ search: "?q=%20INA%20215(a)%20" }, "INA 245"), " INA 215(a) ", "Formatting explicitly supplied in the URL query is not preserved for the editable field.");
  assert.strictEqual(startupSearchQuery({ search: "?q=" }, "INA 245"), "", "An explicitly empty q argument was replaced by the configured default citation.");
  assert.strictEqual(startupSearchQuery({ search: "?other=value" }, "22 CFR 42"), "22 CFR 42", "A URL without q did not receive the configured default citation.");
  assert.strictEqual(startupSearchQuery({ search: "" }, ""), "", "Clearing the configured default did not produce an empty startup search.");
  assert.strictEqual(startupSearchQuery({ search: "?q=INA%20203" }, ""), "INA 203", "A q value did not override an intentionally empty configured default.");
  assert.strictEqual(startupSearchQuery({ search: "" }), "", "The blank profile unexpectedly supplied a startup citation.");
  assert.strictEqual(startupSearchQuery({ search: `?q=${"a".repeat(600)}` }, "INA 245").length, 600, "The startup query was silently truncated.");
  assert(fallbackSource.includes("if (startupQuery) applySearchQuery(startupQuery, false, true);"), "Initialization does not synchronously preserve the displayed formatting of the startup query.");
  assert(fallbackSource.includes("else openClearedSearchHierarchy();"), "A blank startup does not open the configured empty-search hierarchy with an empty search field.");
  const startupEditableSearch = { value: "" };
  const startupApplyState = { query: "", searchScopeActive: false, scrollSearchLocation: { query: "INA 212(a)" } };
  let startupActivatedScope = null;
  const applyStartupSearchQuery = extractedFunction(fallbackSource, "applySearchQuery", "openSearchRecord", {
    finishCitationNoteDraft: () => true,
    endCopyActionPreview: () => {},
    endShareViewPreview: () => {},
    captureStatuteHistoryPresentation: () => {},
    clearScrolledSearchLocation: extractedFunction(fallbackSource, "clearScrolledSearchLocation", "syncSearchToScrolledLegalLocation", { state: startupApplyState }),
    String,
    INA_SEARCH_COMMAND: searchCommandRuntime,
    els: { search: startupEditableSearch },
    state: startupApplyState,
    cancelMainSearchHistoryEdit: () => {},
    adoptPromotedNavigationHistory: () => {},
    activateSearchScope: (scope, focus, mode) => { startupApplyState.searchScopeActive = true; startupActivatedScope = { scope, focus, mode }; },
    deactivateSearchScope: () => { startupApplyState.searchScopeActive = false; },
    updateSearchSuggestionVisibility: () => {},
    closeSearchResults: () => {},
    showSearchResults: () => {},
    runSearch: () => {}
  });
  applyStartupSearchQuery(" INA 215(a) ", false, true);
  assert.strictEqual(startupApplyState.scrollSearchLocation, null, "Explicit search navigation retains a stale scroll-follow citation.");
  assert.strictEqual(startupEditableSearch.value, " INA 215(a) ", "Startup query formatting is canonicalized before it reaches the editable field.");
  applyStartupSearchQuery(" INA 215(a) ", false);
  assert.strictEqual(startupEditableSearch.value, "INA 215(a)", "Ordinary non-startup query normalization unexpectedly changed.");
  const startupShareLink = extractedFunction(fallbackSource, "currentViewShareLink", "syncMainShareWarning", { INASearchStartup: startupRuntime, String, URL, profile: blankProfile, currentShareQuery: () => null });
  const advancedStartupCases = [
    { expression: "INA", route: "hierarchy" },
    { expression: "CFR", route: "hierarchy" },
    { expression: "INA 212(a)(9)(B)(i)(I)", route: "citation" },
    { expression: "8 C.F.R. § 214.2(h)(1)", route: "citation" },
    { expression: '"adjustment.of status" OR (petition AND beneficiary)', route: "search" },
    { expression: 'common:subparagraph "good.moral character"', route: "search" },
    { expression: 'in:CFR  "admission."', route: "scope", mode: "in", scope: "CFR", query: '"admission."' },
    { expression: 'in:CFR 214.2  "status.adjustment" AND (petition OR beneficiary)', route: "scope", mode: "in", scope: "CFR 214.2", query: '"status.adjustment" AND (petition OR beneficiary)' },
    { expression: "cites:INA 101(a)(15)(S)  waiver.", route: "scope", mode: "cites", scope: "INA 101(a)(15)(S)", query: "waiver." },
    { expression: "INA, CFR", route: "workspace" },
    { expression: "INA 212(a)(9)(B)(i)(I), 8 C.F.R. § 214.2(h)(1)", route: "workspace" },
    { expression: 'in:INA 212  waiver., in:CFR 214.2  "period.of stay"', route: "workspace" },
    { expression: "define: child.", route: "definition" },
    { expression: '"A&B" OR "§ symbol #1"', route: "search" }
  ];
  for (const testCase of advancedStartupCases) {
    const link = startupShareLink({ href: "https://example.test/INASearch.html?old=1#stale" }, testCase.expression);
    const linkUrl = new URL(link.href);
    assert.deepStrictEqual([...linkUrl.searchParams.keys()], [], `The ${testCase.route} share link retained query parameters.`);
    assert(linkUrl.hash, `The ${testCase.route} share link is missing its fragment.`);
    const decoded = startupSearchQuery({ search: linkUrl.search, hash: linkUrl.hash }, "INA 245");
    const expectedSharedQuery = startupRuntime.decodeLocation({ hash: startupRuntime.encodeQueryFragment(testCase.expression) }).query;
    assert.strictEqual(decoded, expectedSharedQuery, `The ${testCase.route} expression changed during its fragment URL round trip.`);
    startupEditableSearch.value = "";
    startupApplyState.query = "";
    startupApplyState.searchScopeActive = false;
    startupActivatedScope = null;
    applyStartupSearchQuery(decoded, false, true);
    assert.strictEqual(startupActivatedScope, null, `The ${testCase.route} URL activated the retired single citation-filter slot.`);
    assert.strictEqual(startupEditableSearch.value, expectedSharedQuery, `The ${testCase.route} URL did not reach the editable field intact.`);
    assert.strictEqual(linkUrl.searchParams.get("qv"), null);
    if (testCase.route === "workspace") assert(searchCommandRuntime.scanCommandSegments(startupEditableSearch.value).hasTopLevelComma, "A shared multi-pane command no longer routes as a workspace.");
    if (testCase.route === "search") assert.strictEqual(searchCommandRuntime.classifyInput(startupEditableSearch.value).status, "valid", "A shared advanced-search command no longer opens as a valid search.");
    if (testCase.route === "definition") assert(/^define:/i.test(startupEditableSearch.value), "A shared Definitions command no longer reaches the definition route.");
  }
  const navigationSearchElement = { value: "8 U.S.C. 1255" };
  const navigationSearchState = { navigationQueryInProgress: false, lastScrollSyncedCitation: "already" };
  const appliedNavigationQueries = [];
  const citationTextParts = extractedFunction(fallbackSource, "citationTextParts", "lazyNavigationStatutePath", { String });
  const lazyNavigationStatutePath = extractedFunction(fallbackSource, "lazyNavigationStatutePath", "formatNavigationCitationLike", {
    String,
    statutePathDescriptor: () => ({ unitTypes: [0, 1, 2, 3, 4, 5] })
  });
  assert.deepStrictEqual(plain(lazyNavigationStatutePath({ section: {} }, ["z", "99", "Q", "ii", "I", "A"])), ["z", "99", "q", "ii", "I", "a"], "The default compact citation style does not reserve uppercase for subclauses only.");
  const parseFormatterCitation = query => {
    const parts = citationTextParts(query);
    if (!parts) return null;
    const type = parts.type === "bare-statute" ? "ina" : parts.type;
    let section = parts.section;
    let suffix = parts.suffix;
    if (/[A-Za-z]$/.test(section) && suffix && !suffix.trimStart().startsWith("(")) {
      suffix = `${section.at(-1)}${suffix}`;
      section = section.slice(0, -1);
    }
    const path = suffix.includes("(") ? [...suffix.matchAll(/\(([^)]+)\)/g)].map(match => match[1]) : (suffix.trim().match(/[A-Za-z]+|\d+/g) || []);
    return { valid: true, type, record: { item: { id: `${type}:${section.toLowerCase()}` } }, mapping: type === "ina" ? { inaSection: section } : null, section: { section }, path };
  };
  const formatNavigationCitationLike = extractedFunction(fallbackSource, "formatNavigationCitationLike", "openClearedSearchHierarchy", {
    String,
    citationTextParts,
    lazyNavigationStatutePath,
    parseCitation: parseFormatterCitation,
    componentTokens: value => [...String(value || "").matchAll(/\(([^)]+)\)/g)].map(match => match[1]),
    canonicalPath: values => values.map(value => `(${value})`).join("")
  });
  assert.strictEqual(formatNavigationCitationLike("8 CFR 214.1(a)", "22 CFR 41.112(d)"), "22 CFR 41.112(d)", "Cross-title inline navigation retained the old CFR title in the search bar.");
  assert.strictEqual(formatNavigationCitationLike("22cfr41.112", "8 CFR 214.1"), "8cfr214.1", "Cross-title section navigation retained the old CFR title.");
  assert.strictEqual(formatNavigationCitationLike("236", "INA 236(c)(1)(E)(i)"), "236c1ei", "A bare section did not adopt the default lazy citation style when a deeper unit was selected.");
  assert.strictEqual(formatNavigationCitationLike("INA 236", "INA 236(c)(1)(E)(i)"), "INA 236c1ei", "A section-only INA citation did not retain its typed authority while adopting the lazy path style.");
  assert.strictEqual(formatNavigationCitationLike("I.N.A. § 236", "INA 236(c)(1)(E)(i)"), "I.N.A. § 236c1ei", "Typed INA punctuation was not retained when a deeper unit was selected.");
  assert.strictEqual(formatNavigationCitationLike("§ 236", "INA 236(c)(1)(E)(i)"), "§ 236c1ei", "A bare section-sign citation did not retain its typed prefix.");
  assert.strictEqual(formatNavigationCitationLike("INA236c1e", "INA 236(c)(1)(E)(i)"), "INA236c1ei", "An existing lazy compact path was not extended in the same style.");
  assert.strictEqual(formatNavigationCitationLike("INA203", "INA 245(b)(1)(A)"), "INA245b1a", "A section-only compact INA citation did not adopt the lowercase lazy path style.");
  assert.strictEqual(formatNavigationCitationLike("INA203", "INA 245(a)"), "INA245a", "A section-only compact INA citation was unexpectedly converted to parenthesized form.");
  assert.strictEqual(formatNavigationCitationLike("INA 203 b1A", "INA 245(c)(2)(B)"), "INA 245 c2B", "The user's separator between the section and compact subunits was not retained.");
  assert.strictEqual(formatNavigationCitationLike("INA 203(b)(1)(a)", "INA 245(c)(2)(B)"), "INA 245(c)(2)(B)", "Parenthesized citation formatting was not retained across a navigation jump.");
  assert.strictEqual(formatNavigationCitationLike("8 USC 1153 b 1 A", "8 U.S.C. 1154(a)(2)(B)"), "8 USC 1154 a 2 B", "Space-delimited citation formatting was not retained across a navigation jump.");
  const applyNavigationQuery = extractedFunction(fallbackSource, "applyNavigationQuery", "applySearchQuery", {
    profile: { preferences: {} },
    finishCitationNoteDraft: () => true,
    captureStatuteHistoryPresentation: () => {},
    String,
    els: { search: navigationSearchElement },
    state: navigationSearchState,
    formatNavigationCitationLike,
    focusedPaneById: () => null,
    applySearchQuery: query => { appliedNavigationQueries.push(query); navigationSearchElement.value = query; },
    parseCitation: query => ({ query }),
    renderCitationFeedback: () => {},
    updateSearchSuggestionVisibility: () => {},
    requestAnimationFrame: callback => callback(),
    positionCitationEquivalent: () => {}
  });
  applyNavigationQuery("8 U.S.C. 1255(a)(1)", "8 U.S.C. 1255(a)");
  assert.strictEqual(navigationSearchElement.value, "8 U.S.C. 1255a", "An explicit navigation jump did not preserve the editable citation style.");
  assert.strictEqual(navigationSearchState.navigationQueryInProgress, false, "The navigation-query guard remained active after a jump.");
  assert.deepStrictEqual(appliedNavigationQueries, ["8 U.S.C. 1255(a)(1)"], "Navigation did not resolve the full target before presenting the depth-capped citation.");
  assert(fallbackSource.includes("rawDisplay: options.rawDisplay !== false") && fallbackSource.includes("closeBlankCompanion: true, rawDisplay: false"), "Programmatic navigation in a focused citation pane does not preserve that pane's typed citation style.");
  applyStartupSearchQuery("cites:INA101a15s", false);
  assert.strictEqual(startupActivatedScope, null, "A supplied cites: query must use the structured query, not the retired citation slot.");
  assert.strictEqual(startupEditableSearch.value, "cites:INA101a15s", "A bare cites: query must remain intact in the search field.");
  for (const filter of ["all", "authorities", "statutes", "regulations", "ina", "acts", "definitions", "statute-notes", "policy", "forms"]) {
    assert(!fallbackSource.includes(`data-filter="${filter}"`), `The retired ${filter} result filter remains visible.`);
  }
  assert(!fallbackSource.includes('class="search-results-tools"') && !fallbackSource.includes('id="closeSearchResultsButton"'), "The redundant lookup-status panel remains in the search view.");
  assert(fallbackSource.includes('id="searchWorkspace"') && fallbackSource.includes('id="resultsPanel"'), "The single-result reading layout cannot target the search workspace and result panel.");
  assert(fallbackSource.includes('id="authorityBrowseHeader"') && fallbackSource.includes('.workspace.authority-browse .results-panel .panel-head, .workspace.authority-browse .detail-panel { display: none; }'), "Authority browse headings and lists are not integrated into one results panel.");
  assert(!fallbackSource.includes("data-cfr-part-overview"), "The obsolete separate CFR part overview card remains in the detail panel.");
  assert(fallbackSource.includes("activate && record?.authorityBrowseRecord") && fallbackSource.includes("applySearchQuery(record.cite, false);"), "Authority browse choices do not drill into the selected local page.");
  assert(!fallbackSource.includes('class="result-item') && !fallbackSource.includes('id="resultsHeading"') && !fallbackSource.includes('id="resultCount"'), "The retired two-pane results presentation must not remain renderable.");
  assert(fallbackSource.includes('class="authority-browse-source"') && fallbackSource.includes('data-open-url="${escapeHtml(safe)}"'), "Browse authority labels are not linked to their official sources.");
  assert(!fallbackSource.includes('openButton(part.url, "Current eCFR")'), "The separate CFR browse source button was not removed.");
  for (const retiredId of ["searchFilterBar", "citationResultsNotification", "citationResultsNotificationCount", "secondaryOccurrencePanel", "secondaryOccurrenceList"]) {
    assert(!fallbackSource.includes(`id="${retiredId}"`), `Retired legacy search UI #${retiredId} remains in the standalone document.`);
  }
  for (const retiredRuntime of ["renderSecondaryOccurrenceResults", "renderSecondaryOccurrencePage", "updateCitationResultsNotification", "citationOtherResultCount"]) {
    assert(!fallbackSource.includes(`function ${retiredRuntime}`) && !fallbackSource.includes(`async function ${retiredRuntime}`), `Retired legacy search runtime ${retiredRuntime} remains bundled.`);
  }
  assert(fallbackSource.includes('id="splitAuthoritySearchPanesToggle"') && fallbackSource.includes("profile.preferences.splitAuthoritySearchPanes === true"), "Settings does not expose or honor the optional split-authority search preference.");
  assert(fallbackSource.includes('.occurrence-authority-header {') && fallbackSource.includes('position: sticky;') && fallbackSource.includes('data-occurrence-authority='), "Single-pane results lack sticky authority headers.");
  const corpusStatusClasses = new Map();
  const corpusStatusElement = {
    hidden: false, disabled: false, innerHTML: "", title: "", attributes: {},
    classList: { remove(name) { corpusStatusClasses.set(name, false); }, toggle(name, enabled) { corpusStatusClasses.set(name, enabled); } },
    setAttribute(name, value) { this.attributes[name] = value; },
    removeAttribute(name) { delete this.attributes[name]; if (name === "title") this.title = ""; }
  };
  const updateCorpusStatus = extractedFunction(fallbackSource, "updateCorpusStatus", "disabledCorpusMaintenanceStatus", {
    corpus: { corpusVersion: "2026.08.02-7", capturedAt: "2026-07-30", verifiedAt: "2026-07-31" },
    els: { corpusStatus: corpusStatusElement },
    profile: { preferences: { showDetailedStatus: true } },
    loadErrors: {},
    renderCorpusUpdateDetails: () => {},
    window: {},
    escapeHtml: value => String(value ?? "")
  });
  updateCorpusStatus();
  assert.strictEqual(corpusStatusElement.hidden, true, "A successful corpus load still occupies the top bar with a routine status.");
  updateCorpusStatus({ state: "updated", reloadRequired: true, changedParts: ["5:1", "5:2", "8:1", "8:2", "8:3"], message: "5 CFR parts updated directly from eCFR. Reload to use the verified local copy.", metrics: { elapsedMs: 12400 } });
  assert.strictEqual(corpusStatusElement.hidden, false, "A ready CFR update is hidden from the top bar.");
  assert.strictEqual(corpusStatusElement.disabled, false, "The ready CFR update action is not clickable.");
  assert.strictEqual(corpusStatusClasses.get("update-ready"), true, "The ready CFR update action lacks its actionable styling.");
  assert(corpusStatusElement.innerHTML.includes("↻") && corpusStatusElement.innerHTML.includes("Reload 5 CFR parts"), "The ready CFR update action does not show an explicit refresh icon and count.");
  assert(corpusStatusElement.attributes["aria-label"].includes("Activate to reload now") && corpusStatusElement.title.includes("Click to reload now"), "The ready CFR update action does not state what clicking it will do.");
  const hiddenCorpusStatusProfile = { preferences: { showDetailedStatus: false } };
  const updateHiddenCorpusStatus = extractedFunction(fallbackSource, "updateCorpusStatus", "disabledCorpusMaintenanceStatus", {
    corpus: { corpusVersion: "2026.08.02-7" }, els: { corpusStatus: corpusStatusElement }, profile: hiddenCorpusStatusProfile, loadErrors: {}, renderCorpusUpdateDetails: () => {}, window: {}, escapeHtml: value => String(value ?? "")
  });
  updateHiddenCorpusStatus({ state: "disabled", message: "Updates off" });
  assert.strictEqual(corpusStatusElement.hidden, true, "Disabling detailed status did not hide a non-routine update status.");
  assert(!fallbackSource.includes("Direct eCFR update ready:"), "The ready-to-reload notice remains buried and duplicated on the About page.");
  let corpusReloads = 0;
  const reloadState = { profileChanged: false, fileConnected: false };
  const reloadWindow = { INA_SEARCH_UPDATE_STATUS: { state: "updated" } };
  const reloadUpdatedCorpus = extractedFunction(fallbackSource, "reloadUpdatedCorpus", "updateCorpusStatus", {
    window: reloadWindow,
    state: reloadState,
    confirm: () => true,
    location: { reload() { corpusReloads += 1; } }
  });
  assert.strictEqual(reloadUpdatedCorpus(), true, "The update-ready action did not start a reload.");
  assert.strictEqual(corpusReloads, 1, "The update-ready action did not reload exactly once.");
  assert(!fallbackSource.includes('>Corpus Loaded</span>'), "The removed Corpus Loaded success chip remains in the interface.");
  const saveStatusClasses = new Map();
  const saveStatusElement = {
    dataset: {},
    innerHTML: "",
    disabled: true,
    hidden: false,
    attributes: {},
    classList: { toggle(name, enabled) { saveStatusClasses.set(name, enabled); } },
    setAttribute(name, value) { this.attributes[name] = value; }
  };
  const saveStatusState = { fileConnected: false, profileChanged: false, browserSaveConflict: false, browserSaveError: "", fileSyncPending: false };
  const saveStatusProfile = { preferences: { showDetailedStatus: true } };
  const updateSaveStatus = extractedFunction(fallbackSource, "updateSaveStatus", "updateProfileSummary", {
    state: saveStatusState,
    els: { saveStatus: saveStatusElement, savingMenuModal: { hidden: true } },
    profile: saveStatusProfile,
    escapeHtml: value => String(value ?? "").replace(/[&<>'"]/g, character => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" })[character]),
    renderProfileSetupNotice: () => {},
    renderSavingMenu: () => {}
  });
  updateSaveStatus("Browser autosave is ready", "");
  assert.strictEqual(saveStatusElement.innerHTML, '<span class="status-dot"></span>Saved in browser', "The default saving chip does not report browser persistence.");
  assert.strictEqual(saveStatusElement.attributes["aria-label"], "Saved in browser. Browser autosave is ready. Open settings.", "The browser-saving chip has an inaccurate accessible label.");
  saveStatusState.fileConnected = true;
  updateSaveStatus("Autosave queued", "warn");
  assert.strictEqual(saveStatusElement.innerHTML, '<span class="status-dot warn"></span>File saving on', "The connected saving chip does not distinguish filesystem saving.");
  assert.strictEqual(saveStatusElement.attributes["aria-label"], "File saving on. Autosave queued. Open settings.", "The connected saving chip lost its detailed accessible status.");
  saveStatusState.fileSyncPending = true;
  updateSaveStatus("Data file needs reconciliation", "warn");
  assert.strictEqual(saveStatusElement.innerHTML, '<span class="status-dot warn"></span>Saving needs attention', "A file divergence does not produce the attention state.");
  saveStatusProfile.preferences.showDetailedStatus = false;
  updateSaveStatus("Data file needs reconciliation", "warn");
  assert.strictEqual(saveStatusElement.hidden, true, "Disabling detailed status did not hide a saving-attention state.");
  const reminderWrites = [];
  const reminderState = { backupReminderEligibleAtStartup: false, fileConnected: false, browserSaveConflict: false, browserSaveError: "", lastBackupReminderAt: null, lastFilesystemProtectionAt: null, backupReminderDue: false };
  const reminderProfile = { updatedAt: "2026-08-25T00:00:00.000Z", notes: [], highlights: [], referenceInsertions: { records: [] }, preferences: { backupReminder: "weekly" } };
  const maybeShowBackupReminder = extractedFunction(fallbackSource, "maybeShowBackupReminder", "dismissBackupReminder", {
    state: reminderState,
    profile: reminderProfile,
    profileHasAnnotations: () => profileHasAnnotations(reminderProfile),
    BACKUP_REMINDER_INTERVAL_MS: 7 * 24 * 60 * 60 * 1000,
    Date,
    globalThis: { INASearchStorage: { async setMetadata(key, value) { reminderWrites.push([key, value]); } } },
    renderProfileSetupNotice: () => {}
  });
  assert.strictEqual(await maybeShowBackupReminder(), false, "A pristine startup scheduled a filesystem reminder.");
  assert.strictEqual(reminderState.backupReminderDue, false, "A pristine startup exposed the bold data-file warning.");
  assert.strictEqual(reminderWrites.length, 0, "A pristine startup stored a backup-reminder timestamp.");
  reminderProfile.notes.push({ id: "note" });
  assert.strictEqual(await maybeShowBackupReminder(), false, "The first note in a fresh session triggered the backup reminder before the next startup.");
  assert.strictEqual(reminderWrites.length, 0, "A current-session note started the weekly reminder interval prematurely.");
  reminderState.backupReminderEligibleAtStartup = true;
  reminderProfile.updatedAt = null;
  assert.strictEqual(await maybeShowBackupReminder(), true, "Existing notes without an update timestamp did not schedule a startup reminder.");
  assert.strictEqual(reminderState.backupReminderDue, true, "The due filesystem reminder was not exposed to the UI.");
  assert.strictEqual(reminderWrites.length, 1, "The first filesystem reminder timestamp was not stored exactly once.");
  reminderState.backupReminderDue = false;
  assert.strictEqual(await maybeShowBackupReminder(), false, "A filesystem reminder repeated inside the seven-day interval.");
  reminderState.lastBackupReminderAt = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString();
  assert.strictEqual(await maybeShowBackupReminder(), true, "A weekly filesystem reminder did not become eligible after seven days.");
  reminderState.fileConnected = true;
  reminderState.lastBackupReminderAt = null;
  assert.strictEqual(await maybeShowBackupReminder(), false, "A healthy connected data file did not suppress browser-backup reminders.");
  reminderState.fileConnected = false;
  reminderProfile.preferences.backupReminder = "disabled";
  assert.strictEqual(await maybeShowBackupReminder(), false, "The don't-remind-again preference did not suppress filesystem reminders.");
  reminderProfile.notes = [];
  reminderProfile.preferences = { backupReminder: "weekly", theme: "dark" };
  assert.strictEqual(await maybeShowBackupReminder(), false, "Existing customized settings scheduled a reminder without notes or highlights.");
  assert(/<button class="brand" id="inaSearchBrand"[\s\S]*?<span class="brand-mark"[\s\S]*?<strong>INASearch<\/strong><small>Find your authority<\/small>[\s\S]*?id="brandTribute"/.test(fallbackSource), "The tribute hover area and Home control do not continuously wrap the full INASearch brand and tagline.");
  assert(fallbackSource.includes("Inspired by the excellent work of 2604"), "The INASearch tribute text is missing.");
  assert(fallbackSource.includes('els.brand.addEventListener("mouseenter", beginBrandTributeHover);'), "The tribute timer is not attached to the continuous brand area.");
  assert(fallbackSource.includes('els.brand.addEventListener("mouseleave", endBrandTributeHover);'), "The tribute popup is not dismissed when the pointer leaves the brand area.");
  assert(fallbackSource.includes('els.brand.addEventListener("click"') && fallbackSource.includes("openClearedSearchHierarchy();"), "The INASearch brand is not wired as a Home control.");
  const brandTributeState = { brandTributeTimer: null };
  const brandTributeElement = { hidden: true };
  let brandTributeTimeoutCalls = 0;
  let brandTributeCallback = null;
  let brandTributeDelay = null;
  const clearedBrandTributeTimers = [];
  const beginBrandTributeHover = extractedFunction(fallbackSource, "beginBrandTributeHover", "endBrandTributeHover", {
    state: brandTributeState,
    els: { brandTribute: brandTributeElement },
    setTimeout: (callback, delay) => {
      brandTributeTimeoutCalls += 1;
      brandTributeCallback = callback;
      brandTributeDelay = delay;
      return `brand-timer-${brandTributeTimeoutCalls}`;
    }
  });
  const endBrandTributeHover = extractedFunction(fallbackSource, "endBrandTributeHover", "handleStatuteNavigatorClick", {
    state: brandTributeState,
    els: { brandTribute: brandTributeElement },
    clearTimeout: timer => clearedBrandTributeTimers.push(timer)
  });
  beginBrandTributeHover();
  beginBrandTributeHover();
  assert.strictEqual(brandTributeTimeoutCalls, 1, "Movement within the brand area restarted the tribute timer.");
  assert.strictEqual(brandTributeDelay, 2000, "The tribute popup does not wait exactly two seconds.");
  brandTributeCallback();
  assert.strictEqual(brandTributeElement.hidden, false, "The tribute popup did not appear after two seconds in the brand area.");
  endBrandTributeHover();
  assert.strictEqual(brandTributeElement.hidden, true, "The tribute popup remained visible after leaving the brand area.");
  beginBrandTributeHover();
  const pendingBrandTributeTimer = brandTributeState.brandTributeTimer;
  endBrandTributeHover();
  assert(clearedBrandTributeTimers.includes(pendingBrandTributeTimer), "Leaving the brand area did not cancel its pending tribute timer.");
  assert(fallbackSource.includes('id="statuteNavigator"'), "The live statute hierarchy navigation is missing.");
  assert(fallbackSource.includes('id="mainSearchHistoryBack"') && fallbackSource.includes('id="mainSearchHistoryForward"'), "The main search row is missing Back and Forward controls.");
  assert(fallbackSource.includes('els.mainSearchHistoryBack.addEventListener("click", () => navigateMainHistory(-1))'), "The main Back control is not connected to navigation history.");
  assert(fallbackSource.includes('data-statute-path='), "Rendered statutory nodes do not expose their hierarchy paths.");
  assert(/id="aboutMenuButton"[^>]*data-view="sources"[^>]*title="About"/.test(fallbackSource), "The question-mark control does not open About directly.");
  assert(!fallbackSource.includes("Sources &amp; About"), "The former Sources & About resource label remains visible.");
  assert(!fallbackSource.includes('id="legalUnitMenu"') && !fallbackSource.includes('openLegalUnitMenu('), "The retired citation-unit popup remains in the reader.");
  assert(fallbackSource.includes('selectLegalUnitTrigger(legalUnitTrigger)') && fallbackSource.includes('data-live-citation-action='), "Citation units do not select their target for the sidebar actions.");
  assert(fallbackSource.includes('id="mainShareButton"') && fallbackSource.includes('class="main-share-icon"'), "The global search row does not expose an icon-only share control.");
  assert(fallbackSource.includes('id="mainShareLocalWarning"') && fallbackSource.includes("LOCAL_SHARE_LINK_WARNING"), "The global local link does not expose its warning sign and full warning.");
  assert(fallbackSource.includes('id="localShareWarningPopover"') && fallbackSource.includes("Don't remind me again"), "The local-link warning does not provide an anchored persistent opt-out card.");
  assert(fallbackSource.includes("font-size: 36px") && fallbackSource.includes("font-size: 15px") && fallbackSource.includes("var(--warning-soft) 90%"), "The local-link warning is not using its large yellow warning treatment.");
  const localShareWarningSource = fallbackSource.slice(fallbackSource.indexOf("function positionLocalShareWarning"), fallbackSource.indexOf("function legalUnitCitationRows"));
  assert(localShareWarningSource.includes("getBoundingClientRect()") && localShareWarningSource.includes("return Boolean(isLocal);") && localShareWarningSource.includes("profile.preferences.hideLocalShareWarning = true"), "The local-link warning is not positioned beside its copy control or hover access is incorrectly disabled by the copy-reminder preference.");
  assert(fallbackSource.includes("const showLocalWarning = Boolean(shareLink?.local);") && !fallbackSource.includes("const showLocalWarning = Boolean(shareLink?.local && profile.preferences.hideLocalShareWarning !== true);"), "The saved copy-reminder preference incorrectly hides a local-link warning sign.");
  const globalShareActionSource = fallbackSource.slice(fallbackSource.indexOf("async function copyCurrentViewLink"), fallbackSource.indexOf("function legalUnitCitationRows"));
  assert(globalShareActionSource.includes("profile.preferences.hideLocalShareWarning !== true") && globalShareActionSource.includes("showLocalShareWarning(true, els.mainShareButton, true)") && globalShareActionSource.includes("copyLegalText(shareLink.href)"), "The global local-link copy does not honor the automatic-reminder preference while still copying the URL.");
  assert(fallbackSource.includes('mainShareLocalWarning.addEventListener("mouseenter"') && fallbackSource.includes('localShareWarningDismiss.addEventListener("click"'), "The local-link warning does not open from its warning icon or provide a clickable opt-out.");
  assert(fallbackSource.includes('mainShareButton.addEventListener("mouseenter", beginShareViewPreview)'), "The main share hover does not preview its destination.");
  assert(!fallbackSource.includes("legal-citation-gutter") && !fallbackSource.includes("legalCitationGutterHtml"), "The discarded citation-gutter interaction remains in the reader.");
  assert(fallbackSource.includes('.statutory-node.citation-hover-target:not(.target)') && fallbackSource.includes('.statutory-runin-line.citation-hover-target:not(.citation-target)') && fallbackSource.includes('.cfr-block.citation-hover-target:not(.target)'), "Selectable statute and CFR unit areas do not expose a distinct hover target without weakening the selected target.");
  assert(fallbackSource.includes('background: color-mix(in srgb, var(--blue-soft) 50%, transparent);') && fallbackSource.includes('color-mix(in srgb, var(--blue) 50%, transparent)'), "Citation-unit hover highlighting is not rendered at 50% strength.");
  const legalCitationSelectionAttributes = extractedFunction(fallbackSource, "legalCitationSelectionAttributes", "legalUnitTriggerHtml", { Array, JSON, escapeHtml: value => String(value).replaceAll("&", "&amp;").replaceAll('"', "&quot;") });
  const selectionMarkup = legalCitationSelectionAttributes("usc", "usc-301", ["b", "2"]);
  assert(selectionMarkup.includes('data-legal-citation-select="usc"') && selectionMarkup.includes('data-legal-citation-section="usc-301"') && selectionMarkup.includes('[&quot;b&quot;,&quot;2&quot;]'), "A selectable statutory unit does not retain its exact navigation target.");
  assert.strictEqual(legalCitationSelectionAttributes("usc", "usc-301", []), "", "An entire section was incorrectly made selectable.");
  assert(fallbackSource.includes('${legalCitationSelectionAttributes("usc", sectionId, currentPath)}') && fallbackSource.includes('legalCitationSelectionAttributes("cfr", section.id, displayTokens)'), "Rendered statute and CFR unit areas are not selectable.");
  const citationNavigations = [];
  const activateLegalCitationSelection = extractedFunction(fallbackSource, "activateLegalCitationSelection", "navigateToCfrCitation", {
    Array, JSON,
    setLegalCitationHover: value => citationNavigations.push(["hover", value]),
    focusedPaneForElement: () => null,
    selectLegalCitationLocation: (kind, sectionId, legalPath) => { citationNavigations.push([kind, sectionId, legalPath]); return true; }
  });
  assert.strictEqual(activateLegalCitationSelection({ dataset: { legalCitationSelect: "cfr", legalCitationSection: "8:205.2", legalCitationPath: '["b"]' } }), true, "A selectable CFR unit was not selected.");
  assert.deepStrictEqual(plain(citationNavigations), [["hover", null], ["cfr", "8:205.2", ["b"]]], "Selecting a citation changed its exact section/path or failed to clear only the temporary hover.");
  const selectLegalCitationSource = fallbackSource.slice(fallbackSource.indexOf("function selectLegalCitationLocation"), fallbackSource.indexOf("function activateLegalCitationSelection"));
  assert(selectLegalCitationSource.includes("highlightScrolledLegalTarget") && selectLegalCitationSource.includes("recordExplicitStatuteMove") && selectLegalCitationSource.includes("requestAnimationFrame(restoreScroll)"), "Selecting a legal unit does not update citation state/history while preserving the current reading position.");
  const finishedReaderSelection = selectLegalCitationSource.slice(selectLegalCitationSource.indexOf("if (!focusedPane) {"));
  assert(!finishedReaderSelection.includes("applyNavigationQuery") && !finishedReaderSelection.includes("applySearchQuery"), "Selecting a legal unit in a completed reader still rerenders or scrolls it through full navigation.");
  const clickIntersectsCitationInteractiveArea = extractedFunction(fallbackSource, "clickIntersectsCitationInteractiveArea", "selectLegalCitationLocation", {
    Boolean,
    LEGAL_CITATION_INTERACTIVE_SELECTOR: "a, button"
  });
  const nearbyControl = {};
  const selectionHost = {};
  assert.strictEqual(clickIntersectsCitationInteractiveArea({ target: { closest: () => null }, clientX: 94, clientY: 50 }, selectionHost), false, "A nearby inline reference still creates a dead zone over selectable citation text.");
  assert.strictEqual(clickIntersectsCitationInteractiveArea({ target: { closest: () => nearbyControl }, clientX: 0, clientY: 0 }, selectionHost), true, "Clicking a citation control or inline reference can fall through to citation selection.");
  const readerClickSource = fallbackSource.slice(fallbackSource.indexOf('document.addEventListener("click", event => {'), fallbackSource.indexOf('document.addEventListener("mouseover", event => {'));
  assert(readerClickSource.indexOf('const legalUnitTrigger = event.target.closest("[data-legal-unit-kind]")') < readerClickSource.indexOf("const citationSelection = legalCitationSelectionForElement(event.target)"), "Opening the citation dropdown can change the selected unit.");
  const referenceClickIndex = readerClickSource.indexOf('const legalReference = event.target.closest("[data-legal-reference]")');
  assert(referenceClickIndex >= 0 && referenceClickIndex < readerClickSource.indexOf("const citationSelection = legalCitationSelectionForElement(event.target)"), "Opening an inline reference can change the selected unit.");
  assert(readerClickSource.includes("handleLegalReferenceClick(clickedReference)") && !readerClickSource.includes("openLegalReferencePopover(legalReference, true)"), "Clicking an inline reference must dispatch its configured action instead of pinning its hover preview.");
  assert(readerClickSource.includes("!clickIntersectsCitationInteractiveArea(event, citationSelection)") && readerClickSource.includes("activateLegalCitationSelection(citationSelection)"), "Plain citation-unit clicks are not distinguished from direct clicks on interactive descendants.");
  assert(readerClickSource.includes("hasNativeTextSelection") && readerClickSource.includes("!hasNativeTextSelection"), "A completed native text selection can still fall through to citation-unit activation.");
  assert(fallbackSource.includes("setLegalCitationHover(legalCitationSelectionForElement(event.target))") && fallbackSource.includes("setLegalCitationHover(legalCitationSelectionForElement(event.relatedTarget))"), "Pointer movement does not switch the temporary hover between nested citation units.");
  assert(fallbackSource.includes('event.target.closest("[data-legal-unit-kind]")'), "Structural citation markers do not activate their citation.");
  assert(fallbackSource.includes('data-live-citation-action="add-note"') && fallbackSource.includes('action === "add-note"') && fallbackSource.includes('startInlineNoteEditor(trigger, "", "", legalUnitNoteLocation'), "The citation sidebar does not create citation notes.");
  assert(!/legal-unit-note-button|data-note-unit-kind|note-unit-current|note-unit-hovered|contextualNoteButtonForElement/.test(fallbackSource), "A separate contextual note icon or its hover tracking remains.");
  assert(!fallbackSource.includes('.statutory-node > .statutory-line { position: relative; padding: 5px 26px 7px 7px; }') && !fallbackSource.includes('.detail-heading-row > div:first-child, .cfr-block { padding-inline-end: 26px; }'), "Legal units still reserve a note-control gutter.");
  assert(fallbackSource.includes('.detail-heading-row { display: grid; grid-template-columns: minmax(0, 1fr) auto;'), "Legal-reader official-source actions are not kept in the section-title row.");
  assert(fallbackSource.includes('.legal-reader-heading .detail-heading-title { flex: 1 1 240px; min-width: 0; }'), "Legal-reader titles cannot use all space remaining beside their official-source action.");
  assert(fallbackSource.includes('.detail-heading-row.legal-reader-heading { display: flex; flex-wrap: wrap; align-items: baseline;') && fallbackSource.includes('.legal-reader-heading .legal-unit-section-trigger { font-size: clamp(23px, 3vw, 32px);'), "The citation and heading must share a baseline and font size.");
  assert(!fallbackSource.includes("citation-entry-space") && !fallbackSource.includes("citation-entry-inset"), "Citation navigation still inserts artificial blank space above the section reader.");
  assert(fallbackSource.includes('.detail-heading-actions .button { min-height: 30px; padding: 4px 8px; font-size: 11px; white-space: nowrap; }'), "A title-row official-source button can wrap into an unintended second line.");
  const citationNoteSource = fallbackSource.slice(fallbackSource.indexOf("function citationNoteHtml"), fallbackSource.indexOf("function prepareInlineNotePage"));
  assert(citationNoteSource.includes("noteReferenceHtml(displayed)") && citationNoteSource.includes("data-citation-note-editor"), "Citation-note view/edit modes are not both rendered.");
  const noteReferenceSource = fallbackSource.slice(fallbackSource.indexOf("function noteReferenceHtml"), fallbackSource.indexOf("function citationNoteHtml"));
  const prepareNoteReferenceSource = fallbackSource.slice(fallbackSource.indexOf("function prepareNoteReferenceTrigger"), fallbackSource.indexOf("function mappedUscResultForIna"));
  assert(!noteReferenceSource.includes(" title=") && prepareNoteReferenceSource.includes('removeAttribute("title")'), "Note-body citation references can still show a redundant browser tooltip over their reference hover card.");
  for (const control of ["data-note-associations-input", "data-note-delete"]) assert(citationNoteSource.includes(control), `Citation notes are missing ${control}.`);
  assert(citationNoteSource.includes("state.focusedAnnotation") && citationNoteSource.includes("is-focused"), "Opening an annotation result cannot preserve visual focus across a reader rerender.");
  const noteRenderSource = fallbackSource.slice(fallbackSource.indexOf("function renderInlineLegalNotes"), fallbackSource.indexOf("function startInlineNoteEditor"));
  assert(!/sticky-note|data-note-(?:color|dock|boundary|drag)|note-drop|preferredWidthPx|primaryHighlightId|beginStickyNoteDrag|updateStickyNotePlacement/.test(fallbackSource), "Sticky styling, drag/drop, width, or per-note placement code remains.");
  assert(!/data-link-current|＋ Link to note/.test(fallbackSource), "A non-citation Link to note action remains.");
  const highlightCreationSource = fallbackSource.slice(fallbackSource.indexOf("function createHighlightFromSelection"), fallbackSource.indexOf("function updateAnnotationSelectionToolbar"));
  const noteDeletionSource = fallbackSource.slice(fallbackSource.indexOf("function deleteNoteById"), fallbackSource.indexOf("function repairUnassociatedNote"));
  const highlightDeletionSource = fallbackSource.slice(fallbackSource.indexOf("function deleteHighlightById"), fallbackSource.indexOf("function citationNoteRecord"));
  assert(highlightCreationSource.includes("if (linkNote)") && highlightCreationSource.includes("new globalThis.INA_SEARCH_ANNOTATIONS.NoteDraft(note, true)") && !highlightCreationSource.includes("highlight.noteId"), "Highlight + note no longer creates both independent artifacts.");
  assert(!noteDeletionSource.includes("profile.highlights") && !highlightDeletionSource.includes("profile.notes"), "Deleting a note or highlight still mutates the other artifact type.");
  const noteAssociation = (unit, path, end = null) => ({ family: "usc", title: 8, start: { unit, path }, ...(end ? { end } : {}) });
  const noteRenderProfile = { notes: [] };
  const legacyStatuteRunInAssociation = extractedFunction(fallbackSource, "legacyStatuteRunInAssociation", "statuteRunInReviewLocation", { Number, String });
  const statuteRunInReviewLocation = extractedFunction(fallbackSource, "statuteRunInReviewLocation", "reconcileStatuteRunInAnnotations", { legacyStatuteRunInAssociation, Number, String, JSON });
  const reconcileStatuteRunInAnnotations = extractedFunction(fallbackSource, "reconcileStatuteRunInAnnotations", "reconcileCfrAnnotations", {
    profile: noteRenderProfile, state: {}, legacyStatuteRunInAssociation, requestAnimationFrame: callback => callback(), markProfileChanged: () => {}
  });
  const legacyAssociation = { ...noteAssociation("1160", ["a", "2", "I"]), label: "INA 210(a)(2)(I)" };
  const legacyNote = { id: "legacy", text: "Preserved ambiguous note", associations: [legacyAssociation] };
  const legacyHighlight = { segments: [{ association: structuredClone(legacyAssociation), anchor: { exact: "Preserved quote", status: "active" } }] };
  noteRenderProfile.notes.push(legacyNote);noteRenderProfile.highlights = [legacyHighlight];
  reconcileStatuteRunInAnnotations();
  assert.strictEqual(legacyAssociation.structureStatus, "needs-review");
  assert.deepStrictEqual(legacyAssociation.start.path, ["a", "2", "I"], "A legacy ambiguous note must retain its original citation.");
  assert.strictEqual(legacyNote.text, "Preserved ambiguous note");
  assert.strictEqual(legacyHighlight.segments[0].anchor.status, "needs-review");
  assert(statuteRunInReviewLocation(legacyAssociation, { family: "usc", title: 8, unit: "1160", path: ["a", "2"] }), "Legacy ambiguous notes must remain locatable at their enclosing paragraph for review.");
  const occurrenceRoutingSource = fallbackSource.slice(fallbackSource.indexOf("function tryRunOccurrenceSearch"), fallbackSource.indexOf("function runSearch", fallbackSource.indexOf("function tryRunOccurrenceSearch")));
  assert(occurrenceRoutingSource.includes('classList.remove("authority-browse", "single-legal-result")') && occurrenceRoutingSource.includes("renderAuthorityBrowseHeader(null)"), "Occurrence searches can remain hidden by a prior citation/authority-browse layout.");
  const focusedOccurrenceSource = fallbackSource.slice(fallbackSource.indexOf("async function renderStructuredSearchPane"), fallbackSource.indexOf("function annotationTextMatchesAst", fallbackSource.indexOf("async function renderStructuredSearchPane")));
  assert(focusedOccurrenceSource.includes("await Promise.resolve();") && focusedOccurrenceSource.indexOf("await Promise.resolve();") < focusedOccurrenceSource.indexOf("!pane.element?.isConnected"), "A synchronous bare has: result can be discarded before its focused pane is attached.");
  assert(fallbackSource.includes('html{color-scheme:light}') && fallbackSource.includes('background:#fff'), "Legal-unit printing does not force a light text-only page.");
  assert(fallbackSource.includes("const topOffsetRatio = normalizeReadingOffsetPercent(offsetPercent) / 100;") && fallbackSource.includes("return rootRect.top + rootHeight * topOffsetRatio;") && fallbackSource.includes("return navigatorBottom + (viewportBottom - navigatorBottom) * topOffsetRatio;"), "The statute and focused-pane reading lines do not share the selected percentage offset.");
  assert(fallbackSource.includes('.statutory-node { position: relative; margin: 5px 0 5px 15px; padding: 0; border-radius: 6px; }'), "Nested statutory nodes do not use one fixed indentation increment without stacking horizontal padding.");
  assert(fallbackSource.includes('.statute-body > .statutory-node { margin-inline-start: 0; }'), "Top-level statutory nodes retain an unnecessary indentation increment.");
  assert(fallbackSource.includes("--runin-parent-depth: 0;") && fallbackSource.includes("min(calc(var(--runin-parent-depth) * 15px), 90px)"), "Nested run-in statutory units must subtract their enclosing parent's indentation.");
  assert(/\.statutory-node\.target,\s*\.statutory-runin-line\.citation-target \{/.test(fallbackSource), "Run-in statutory targets do not share the standard target styling.");
  assert(fallbackSource.includes('.cfr-block.target { border: 2px solid var(--blue); background: var(--blue-soft); box-shadow: 0 0 0 3px color-mix(in srgb, var(--blue) 10%, transparent); }'), "CFR citation targets do not match the statute reader's blue block treatment.");
  assert(!fallbackSource.includes('.cfr-unit-wrapper.target { background:'), "CFR citation targets still paint each wrapped inline fragment separately.");
  const cfrTargetRenderSource = fallbackSource.slice(fallbackSource.indexOf("function renderCfrBlock("), fallbackSource.indexOf("function renderCfr(", fallbackSource.indexOf("function renderCfrBlock(")));
  assert(cfrTargetRenderSource.includes('Boolean(targetPath && cfrBlockUnitPaths(block).includes(targetPath))') && cfrTargetRenderSource.includes('class="cfr-block${classes}"'), "A requested CFR paragraph does not transfer its citation target to the enclosing regulation block.");
  assert(!/\.statutory-runin-line \{[^}]*border-left/.test(fallbackSource) && !fallbackSource.includes("padding-left: 13px"), "Run-in statutory units still use a source-markup indentation bar.");
  assert(fallbackSource.includes('.definition-filter-branch-children { display: grid;') && fallbackSource.includes('padding-left: 20px;'), "Nested definition filter branches are not visibly indented.");
  assert(fallbackSource.includes('.definition-filter-branch-children[hidden] { display: none; }'), "Collapsed definition filter branches remain visible.");
  assert(fallbackSource.includes('class="definition-applicability-warning"'), "Out-of-applicability definitions do not render a warning.");
  assert(fallbackSource.includes('@keyframes statute-nav-value-flash'), "Changed statute hierarchy values do not flash blue.");
  assert(fallbackSource.includes('previousValues[index] !== segment.value'), "Statute hierarchy changes are not detected by segment value.");
  assert(fallbackSource.includes('.statute-nav-option { display: flex;'), "Statute dropdown rows are not compact single-line layouts.");
  assert(fallbackSource.includes('text-overflow: ellipsis; white-space: nowrap;'), "Statute dropdown descriptions are not constrained to one truncated line.");
  assert(!fallbackSource.includes('.search-filter-bar') && !fallbackSource.includes('.filter-button'), "Retired categorized-search filter styling remains bundled.");
  assert(!fallbackSource.includes("Scrollable pane") && !fallbackSource.includes(".result-item"), "The retired result list styling and scroll cue must be removed.");
  assert(!fallbackSource.includes("grid-template-columns: minmax(300px, .42fr) minmax(440px, 1fr)"), "Search messages must not use the retired two-column layout.");
  assert(fallbackSource.includes('accept=".json,application/json"'), "Profile file control does not accept current JSON backups.");

  const parseDefinitionCommand = extractedFunction(fallbackSource, "parseDefinitionCommand", "definitionMatchesQuery", { String });
  assert.deepStrictEqual(plain(parseDefinitionCommand("define:child")), { query: "child" });
  assert.deepStrictEqual(plain(parseDefinitionCommand(" DEFINE :  admitted ")), { query: "admitted" });
  assert.deepStrictEqual(plain(parseDefinitionCommand("define:")), { query: "" });
  assert.strictEqual(parseDefinitionCommand("definitions"), null);
  const definitionMatchesQuery = extractedFunction(fallbackSource, "definitionMatchesQuery", "definedTermHighlightingEnabled", {
    normalize: value => String(value || "").normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()
  });
  const childDefinition = definitionsFor("child")[0];
  assert.strictEqual(definitionMatchesQuery(childDefinition, "hil"), true, "Definition substring matching failed.");
  assert.strictEqual(definitionMatchesQuery(childDefinition, "alien"), false, "Definition term filter searched the definition body instead of term aliases.");
  const definitionFilterDescendantLeaves = extractedFunction(fallbackSource, "definitionFilterDescendantLeaves", "normalizedDefinitionFilterSelection", { Array });
  const normalizedDefinitionFilterSelection = extractedFunction(fallbackSource, "normalizedDefinitionFilterSelection", "definitionFilterSelectionState", { Array, Set, definitionFilterDescendantLeaves });
  const definitionFilterSelectionState = extractedFunction(fallbackSource, "definitionFilterSelectionState", "nextDefinitionFilterSelection", { Set, normalizedDefinitionFilterSelection, definitionFilterDescendantLeaves });
  const nextDefinitionFilterSelection = extractedFunction(fallbackSource, "nextDefinitionFilterSelection", "selectedDefinitionFilterIds", { Set, normalizedDefinitionFilterSelection, definitionFilterDescendantLeaves });
  const sourceFilterRecords = full.corpus.definitions.sourceFilters;
  const scopeFilterRecords = full.corpus.definitions.scopeFilters;
  const definitionFiltersForKind = kind => kind === "source" ? sourceFilterRecords : scopeFilterRecords;
  const definitionFilterDefinitionCount = extractedFunction(fallbackSource, "definitionFilterDefinitionCount", "definitionFilterOptionMarkup", {
    Set,
    corpus: full.corpus,
    definitionFiltersForKind,
    definitionFilterDescendantLeaves
  });
  assert.strictEqual(definitionFilterDefinitionCount("source", "all"), 506, "The all-sources count does not include every definition record.");
  assert.strictEqual(definitionFilterDefinitionCount("source", "uscis-glossary"), 267, "The USCIS Glossary source count is wrong.");
  assert.strictEqual(definitionFilterDefinitionCount("source", "law"), 239, "The Defined-in Law count is wrong.");
  assert.strictEqual(definitionFilterDefinitionCount("source", "ina-statute"), 207, "The Defined-in Statute count is wrong.");
  assert.strictEqual(definitionFilterDefinitionCount("scope", "ina-any"), 207, "The any-part INA applicability count is wrong.");
  assert.strictEqual(definitionFilterDefinitionCount("scope", "cfr-chapter-i"), 32, "The regulation applicability count is wrong.");
  assert.deepStrictEqual(plain(definitionFilterDescendantLeaves(sourceFilterRecords, "ina-statute")), [...new Set(inaDefinitions.map(entry => entry.sourceFilter))], "Defined-in Statute does not cover every INA source leaf.");
  assert.deepStrictEqual(plain(definitionFilterDescendantLeaves(scopeFilterRecords, "ina-any")), full.corpus.definitions.scopes.filter(scope => scope.category === "law" && scope.id.startsWith("ina-")).map(scope => scope.id), "Any-part INA applicability does not cover every INA scope leaf.");
  let checkboxSelection = plain(nextDefinitionFilterSelection(sourceFilterRecords, ["all"], "ina-101-h", false));
  assert.strictEqual(definitionFilterSelectionState(sourceFilterRecords, checkboxSelection, "ina-statute").checked, false, "Unchecking a lower-level source did not uncheck Statute.");
  assert.strictEqual(definitionFilterSelectionState(sourceFilterRecords, checkboxSelection, "ina-statute").indeterminate, true, "A partially selected Statute parent is not indeterminate.");
  assert.strictEqual(definitionFilterSelectionState(sourceFilterRecords, checkboxSelection, "law").checked, false, "Unchecking a lower-level source did not uncheck Law.");
  checkboxSelection = plain(nextDefinitionFilterSelection(sourceFilterRecords, checkboxSelection, "ina-101-h", true));
  assert.deepStrictEqual(checkboxSelection, ["all"], "Checking the final lower-level source did not restore all fully selected parents.");
  checkboxSelection = plain(nextDefinitionFilterSelection(sourceFilterRecords, ["all"], "ina-statute", false));
  assert.deepStrictEqual(checkboxSelection, ["uscis-glossary", "8-cfr-1-2"], "Unchecking Statute did not uncheck every specific INA source.");
  checkboxSelection = plain(nextDefinitionFilterSelection(sourceFilterRecords, checkboxSelection, "ina-statute", true));
  assert.deepStrictEqual(checkboxSelection, ["all"], "Checking Statute did not check every specific INA source.");
  const definitionFilterState = { definitionQuery: "", definitionSourceFilters: ["all"], definitionScopeFilters: ["all"] };
  const selectedDefinitionFilterIds = extractedFunction(fallbackSource, "selectedDefinitionFilterIds", "definitionSourceMatches", {
    state: definitionFilterState, definitionFiltersForKind, normalizedDefinitionFilterSelection
  });
  const definitionSourceMatches = extractedFunction(fallbackSource, "definitionSourceMatches", "definitionApplicabilityMatches", { selectedDefinitionFilterIds });
  const definitionApplicabilityMatches = extractedFunction(fallbackSource, "definitionApplicabilityMatches", "filteredDefinitionGroups", { selectedDefinitionFilterIds });
  const filterEntries = [
    { id: "policy-child", term: "Child", aliases: ["Child"], sourceCategory: "policy", sourceFilter: "uscis-glossary", scopeCategory: "policy", scopeId: "uscis-policy", sourcePriority: 0, locator: "USCIS Glossary — Child" },
    { id: "law-child", term: "Child", aliases: ["Child"], sourceCategory: "law", sourceFilter: "ina-101-b", scopeCategory: "law", scopeId: "ina-subchapters-i-ii", sourcePriority: 1, locator: "INA 101(b)(1)" },
    { id: "law-alien", term: "Alien", aliases: ["Alien"], sourceCategory: "law", sourceFilter: "ina-101-a", scopeCategory: "law", scopeId: "ina-chapter", sourcePriority: 1, locator: "INA 101(a)(3)" },
    { id: "law-day", term: "Day", aliases: ["Day"], sourceCategory: "law", sourceFilter: "8-cfr-1-2", scopeCategory: "law", scopeId: "cfr-chapter-i", sourcePriority: 1, locator: "8 CFR 1.2 — Day" }
  ];
  const filteredDefinitionGroups = extractedFunction(fallbackSource, "filteredDefinitionGroups", "filteredDefinitions", {
    corpus: { definitions: { entries: filterEntries } },
    state: definitionFilterState,
    definitionMatchesQuery,
    definitionSourceMatches,
    definitionApplicabilityMatches,
    definitionGroupTerm: entry => entry.term,
    normalize: value => String(value || "").toLowerCase()
  });
  definitionFilterState.definitionScopeFilters = ["uscis-policy"];
  let filteredGroups = plain(filteredDefinitionGroups());
  assert.deepStrictEqual(filteredGroups.map(group => group.term), ["Child"], "A term with no definition in the selected applicability remained visible.");
  assert.deepStrictEqual(filteredGroups[0].entries.map(entry => entry.id), ["policy-child", "law-child"], "A duplicate outside the selected applicability was removed or the glossary was not first.");
  assert.strictEqual(definitionApplicabilityMatches(filterEntries[1]), false, "Law definition was treated as USCIS Policy.");
  definitionFilterState.definitionScopeFilters = plain(nextDefinitionFilterSelection(scopeFilterRecords, [], "law", true));
  filteredGroups = plain(filteredDefinitionGroups());
  assert.deepStrictEqual(filteredGroups.find(group => group.term === "Child").entries.map(entry => entry.id), ["policy-child", "law-child"], "USCIS definition was removed from a term that has a matching Law definition.");
  definitionFilterState.definitionScopeFilters = plain(nextDefinitionFilterSelection(scopeFilterRecords, [], "ina-any", true));
  filteredGroups = plain(filteredDefinitionGroups());
  assert.deepStrictEqual(filteredGroups.map(group => group.term), ["Alien", "Child"], "Any-part INA applicability did not show exactly the terms applicable somewhere in the INA.");
  definitionFilterState.definitionScopeFilters = ["ina-chapter"];
  filteredGroups = plain(filteredDefinitionGroups());
  assert.deepStrictEqual(filteredGroups.map(group => group.term), ["Alien"], "Entire INA applicability included a definition limited to another part of the INA.");
  definitionFilterState.definitionSourceFilters = plain(nextDefinitionFilterSelection(sourceFilterRecords, [], "law", true));
  definitionFilterState.definitionScopeFilters = ["all"];
  filteredGroups = plain(filteredDefinitionGroups());
  assert.deepStrictEqual(filteredGroups.find(group => group.term === "Child").entries.map(entry => entry.id), ["law-child"], "Defined-in Law did not remove the USCIS Glossary definition.");
  assert.strictEqual(definitionSourceMatches(filterEntries[0]), false, "USCIS Glossary definition was treated as defined in Law.");
  assert(fallbackSource.includes('type="checkbox" data-definition-filter-kind='), "Definition filters are not rendered as checkboxes.");
  assert(fallbackSource.includes('class="definition-filter-dropdown" id="definitionSourceDropdown"'), "The Defined-in checkbox tree is not inside a collapsible dropdown.");
  assert(fallbackSource.includes('class="definition-filter-dropdown" id="definitionScopeDropdown"'), "The Applicable-in checkbox tree is not inside a collapsible dropdown.");
  assert(fallbackSource.includes('if (!event.target.closest(".definition-filter-dropdown"))'), "Definition filter dropdowns do not collapse when clicking outside.");
  const definitionFilterBranchInitiallyExpanded = extractedFunction(fallbackSource, "definitionFilterBranchInitiallyExpanded", "definitionFilterNodeMarkup", {});
  assert.strictEqual(definitionFilterBranchInitiallyExpanded({ id: "law" }), true, "The Law definition-filter branch should initially expose its source types.");
  assert.strictEqual(definitionFilterBranchInitiallyExpanded({ id: "ina-statute" }), false, "The Defined-in Statute list is not initially collapsed.");
  assert.strictEqual(definitionFilterBranchInitiallyExpanded({ id: "ina-any" }), false, "The Applicable-in Statute list is not initially collapsed.");
  assert(fallbackSource.includes('data-definition-filter-branch-toggle') && fallbackSource.includes('children.hidden = !expanded;'), "Definition filter branches cannot be expanded and collapsed.");
  assert(fallbackSource.includes('class="definition-filter-count">(${count})'), "Definition filter options do not render their definition counts.");
  assert(fallbackSource.includes('input:indeterminate { accent-color: var(--warning); }'), "Indeterminate definition filter checkboxes are not yellow.");
  const searchNormalize = value => String(value || "").normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

  const escapeStatutoryHtml = value => String(value ?? "").replace(/[&<>'"]/g, character => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" })[character]);
  const statutoryNormPart = extractedFunction(fallbackSource, "normCitationPart", "cfrSectionNumberKey", { String });
  const statutoryCanonicalPath = pathParts => (pathParts || []).map(value => `(${value})`).join("");
  const houseSectionUrl = extractedFunction(fallbackSource, "houseSectionUrl", "houseSubstructureFragment", { encodeURIComponent, String });
  const statuteStatus = extractedFunction(fallbackSource, "statuteStatus", "statuteStatusLabel", { String });
  const statuteStatusLabel = extractedFunction(fallbackSource, "statuteStatusLabel", "statuteSectionForRecord");
  const statuteSectionForRecord = extractedFunction(fallbackSource, "statuteSectionForRecord", "statuteRecordStatus", { inaMappedSection: row => row?.mappedSection || null });
  const statuteRecordStatus = extractedFunction(fallbackSource, "statuteRecordStatus", "transferTargetLabel", { statuteStatus, statuteSectionForRecord });
  const transferTargetLabel = extractedFunction(fallbackSource, "transferTargetLabel", "transferTargetUrl");
  const transferTargetUrl = extractedFunction(fallbackSource, "transferTargetUrl", "transferSourceKey", { houseSectionUrl });
  const transferSourceKey = extractedFunction(fallbackSource, "transferSourceKey", "transferTargetForSource", { normCitationPart: value => String(value || "").replace(/[^a-z0-9-]/gi, "").toLowerCase(), String });
  const transferTargetForSource = extractedFunction(fallbackSource, "transferTargetForSource", "transferRecord", { transferSourceKey });
  const transferRecord = extractedFunction(fallbackSource, "transferRecord", "transferStatusMessage", { normalize: searchNormalize, transferSourceKey, transferTargetLabel });
  const transferStatusMessage = extractedFunction(fallbackSource, "transferStatusMessage", "statuteReaderCitationBase", { transferTargetLabel });
  const statuteReaderCitationBase = extractedFunction(fallbackSource, "statuteReaderCitationBase", "safeUrl", {
    statutoryLinksUseIna: extractedFunction(fallbackSource, "statutoryLinksUseIna", "coordinatedStatutoryInaLists", {
      profile: { preferences: { statutoryLinkCitationSystem: "view" } }, state: { statuteHierarchyAuthority: "ina" }
    })
  });
  const repealedStatusSection = full.corpus.title8.sections.find(section => section.status === "repealed");
  const transferredStatusSection = full.corpus.title8.sections.find(section => section.section === "31");
  const currentStatusSection = full.corpus.title8.sections.find(section => section.section === "1101");
  assert.strictEqual(statuteStatus({}), "current", "An absent statutory status is not treated as implied current law.");
  assert.strictEqual(statuteStatusLabel("transferred"), "Transferred", "The transferred-result badge label is unavailable.");
  assert.strictEqual(statuteRecordStatus({ kind: "statutory-note", item: { section: repealedStatusSection } }), "repealed", "A child statutory note did not inherit its top-level section's repealed status.");
  assert.strictEqual(statuteRecordStatus({ kind: "usc", item: currentStatusSection }), "current", "A current section was marked exceptional.");
  assert.strictEqual(transferTargetLabel({ title: 8, section: "1440", placement: "note" }), "a note under 8 U.S.C. 1440", "A transferred note destination is mislabeled as operative text.");
  assert.strictEqual(transferSourceKey("724a–1"), transferSourceKey("724a-1"), "A typographic dash and keyboard hyphen do not resolve to the same transferred source section.");
  assert.strictEqual(statuteReaderCitationBase(currentStatusSection, { type: "usc", label: "8 U.S.C. 1101(a)(15)" }, null, null), "8 U.S.C. 1101", "A deep citation was reused as the reader's section base and would duplicate its paragraph path.");
  assert.strictEqual(statuteReaderCitationBase(transferredStatusSection, { type: "usc" }, { source: "31", title: 52, section: "10101" }, null), "8 U.S.C. 31", "A transferred reader landing did not preserve the exact former source citation.");
  assert.strictEqual(statuteReaderCitationBase(currentStatusSection, { type: "usc" }, null, { inaSection: "101" }), "INA 101", "A USC arrival overrode the reader's INA display setting.");
  assert(transferRecord(transferredStatusSection, transferredStatusSection.transferTargets[0]).text.includes("8 usc 31"), "A transferred source section was not pre-indexed under its exact former citation.");
  const statuteStatusWarning = extractedFunction(fallbackSource, "statuteStatusWarning", "renderStatutoryNote", {
    state: { statuteHierarchyAuthority: "ina" },
    statuteStatus,
    transferTargetLabel,
    transferTargetUrl,
    transferStatusMessage,
    sectionMap: new Map([["1551", currentStatusSection]]),
    normCitationPart: statutoryNormPart,
    escapeHtml: escapeStatutoryHtml,
    Number
  });
  assert.strictEqual(statuteStatusWarning(currentStatusSection), "", "A current section renders an unnecessary status warning.");
  const repealedWarning = statuteStatusWarning(repealedStatusSection);
  assert(repealedWarning.includes('class="legal-status-warning repealed"') && repealedWarning.includes("Repealed—not current law."), "The repealed-statute warning does not identify the provision as repealed.");
  const internalTransferWarning = statuteStatusWarning(full.corpus.title8.sections.find(section => section.section === "100"), { source: "100", title: 8, section: "1551" });
  assert(internalTransferWarning.includes('data-show-citation="8 U.S.C. 1551"') && internalTransferWarning.includes("Transferred—not current at this location."), "An internal transferred-section warning does not link to the indexed destination.");
  const externalTransferWarning = statuteStatusWarning(transferredStatusSection, transferredStatusSection.transferTargets[0]);
  assert(externalTransferWarning.includes("data-open-url=") && externalTransferWarning.includes("52 U.S.C. 10101"), "A cross-title transferred-section warning does not link to the official destination.");
  assert(/\.legal-status-warning\s*\{[\s\S]*?position:\s*sticky/.test(fallbackSource), "Exceptional statutory warnings are not sticky while the reader scrolls.");
  let redirectedTransferQuery = "";
  let openedTransferUrl = "";
  const transferToasts = [];
  const openTransferDestination = extractedFunction(fallbackSource, "openTransferDestination", "selectRecord", {
    state: { statuteHierarchyAuthority: "usc" }, uscToIna: new Map(),
    transferTargetLabel,
    transferTargetUrl,
    sectionMap: new Map([["1551", currentStatusSection]]),
    normCitationPart: statutoryNormPart,
    applyNavigationQuery: query => { redirectedTransferQuery = query; },
    safeOpen: url => { openedTransferUrl = url; },
    toast: message => { transferToasts.push(message); },
    Number
  });
  assert(openTransferDestination({ cite: "8 U.S.C. 100", dispositionTarget: { source: "100", title: 8, section: "1551" } }), "An internal transfer destination was not actionable.");
  assert.strictEqual(redirectedTransferQuery, "8 U.S.C. 1551", "Clicking an internal transferred result does not navigate to its current location.");
  assert.strictEqual(openedTransferUrl, "", "An internal transferred result unnecessarily opened an external tab.");
  assert(openTransferDestination({ cite: "8 U.S.C. 31", dispositionTarget: { source: "31", title: 52, section: "10101" } }), "A cross-title transfer destination was not actionable.");
  assert(openedTransferUrl.includes("/t52/s10101/"), "Clicking a cross-title transferred result does not open its official House destination.");
  assert.strictEqual(transferToasts.length, 2, "Transferred-result navigation did not provide confirmation for each path.");
  const houseSubstructureFragment = extractedFunction(fallbackSource, "houseSubstructureFragment", "officialTextFragment", { String });
  const officialTextFragment = extractedFunction(fallbackSource, "officialTextFragment", "cfrOfficialTextFragment", { houseSectionUrl, houseSubstructureFragment, decodeURIComponent, URL, String });
  const cfrOfficialTextFragment = extractedFunction(fallbackSource, "cfrOfficialTextFragment", "legalCitationSelectionAttributes", { canonicalPath: statutoryCanonicalPath, String });
  assert.strictEqual(houseSubstructureFragment(["a", "15", "H", "i"]), "#substructure-location_a_15_H_i", "House deep links do not use the publisher's structural anchors.");
  assert.strictEqual(houseSectionUrl("1153"), "https://uscode.house.gov/us/usc/t8/s1153/", "The House URL builder does not follow the publisher's documented direct-link format.");
  assert.strictEqual(officialTextFragment("https://uscode.house.gov/view.xhtml?req=section1101", ["a", "15", "H"]), "https://uscode.house.gov/view.xhtml?req=section1101#substructure-location_a_15_H", "A House unit link does not target the exact statutory structure.");
  assert.strictEqual(officialTextFragment("https://uscode.house.gov/view.xhtml?edition=prelim&num=0&req=granuleid%3AUSC-prelim-title8-section1153", ["b", "1", "A"]), "https://uscode.house.gov/us/usc/t8/s1153/", "A cached House URL was not normalized to the supported current section link.");
  assert.strictEqual(cfrOfficialTextFragment({ section: "214.2", url: "https://www.ecfr.gov/current/title-8/section-214.2" }, ["h", "13", "iii", "A"]), "https://www.ecfr.gov/current/title-8/section-214.2#p-214.2(h)(13)(iii)(A)", "An eCFR unit link does not target the exact paragraph ID.");
  assert.strictEqual(cfrOfficialTextFragment({ label: "Appendix A to Part 19", url: "https://www.ecfr.gov/current/title-6/part-19" }, ["a"]), "https://www.ecfr.gov/current/title-6/part-19/appendix-Appendix%20A%20to%20Part%2019", "A CFR appendix action does not open the publisher's appendix route.");
  assert(!fallbackSource.includes("#:~:text="), "Fragile browser text fragments remain in official statutory links.");
  const normalizedSearchText = extractedFunction(fallbackSource, "normalizedSearchText", "searchTextMatch", { String });
  const searchTextMatch = extractedFunction(fallbackSource, "searchTextMatch", "cfrSearchTarget", { normalize: searchNormalize, normalizedSearchText, String });
  const cfrSectionMap = new Map(full.corpus.cfr.sections.map(section => [`${section.title}:${statutoryNormPart(section.section)}`, section]));
  const cfrSectionIdMap = new Map(full.corpus.cfr.sections.map(section => [section.id, section]));
  const cfrAppendixIdMap = new Map(full.corpus.cfr.appendices.map(appendix => [appendix.id, appendix]));
  const cfrPartMap = new Map(full.corpus.cfr.parts.map(part => [`${part.title}:${statutoryNormPart(part.part)}`, part]));
  const cfrPartsByTitle = new Map();
  for (const part of full.corpus.cfr.parts) {
    if (!cfrPartsByTitle.has(Number(part.title))) cfrPartsByTitle.set(Number(part.title), []);
    cfrPartsByTitle.get(Number(part.title)).push(part);
  }
  const testCfrTitlePrecedence = [8, 22, 20, 28, 6, 42, 45, 19, 29, 31, 34];
  const testCfrTitleRank = new Map(testCfrTitlePrecedence.map((title, index) => [title, index]));
  const cfrSectionNumberKey = value => String(value ?? "").trim().replace(/[‐‑‒–—−]/g, "-").replace(/\s+/g, "").toLowerCase();
  const cfrPrecedenceSort = (left, right) => (testCfrTitleRank.get(Number(left.title)) ?? 100 + Number(left.title)) - (testCfrTitleRank.get(Number(right.title)) ?? 100 + Number(right.title));
  const cfrSectionsByNumber = new Map();
  for (const section of full.corpus.cfr.sections) {
    const key = cfrSectionNumberKey(section.section);
    if (!cfrSectionsByNumber.has(key)) cfrSectionsByNumber.set(key, []);
    cfrSectionsByNumber.get(key).push(section);
  }
  for (const sections of cfrSectionsByNumber.values()) sections.sort(cfrPrecedenceSort);
  const cfrPartsByNumber = new Map();
  for (const part of full.corpus.cfr.parts) {
    const key = cfrSectionNumberKey(part.part);
    if (!cfrPartsByNumber.has(key)) cfrPartsByNumber.set(key, []);
    cfrPartsByNumber.get(key).push(part);
  }
  for (const parts of cfrPartsByNumber.values()) parts.sort(cfrPrecedenceSort);
  assert.strictEqual(cfrPartsByNumber.size, 171, "The CFR corpus no longer has the audited count of distinct part identifiers.");
  assert.strictEqual([...cfrPartsByNumber.values()].filter(parts => new Set(parts.map(part => Number(part.title))).size > 1).length, 3, "The CFR part index no longer has the audited multi-title identifier count.");
  assert.strictEqual(cfrSectionsByNumber.size, 3022, "The CFR corpus no longer has the audited count of distinct section identifiers.");
  assert.strictEqual([...cfrSectionsByNumber.values()].filter(sections => new Set(sections.map(section => Number(section.title))).size > 1).length, 12, "The CFR section index no longer has the audited multi-title identifier count.");
  const cfrRemovedPartMap = new Map(full.corpus.cfr.removedParts.map(part => [`${part.title}:${statutoryNormPart(part.part)}`, part]));
  const INA_TITLE_ROMAN = ["", "I", "II", "III", "IV", "V"];
  const INA_SOURCE_URL = full.corpus.sources.inaCrosswalk.url;
  const inaTitleGroups = [];
  for (const row of full.corpus.inaCrosswalk) {
    const number = Number(String(row.inaSection || "").match(/^[1-5]/)?.[0]);
    let title = inaTitleGroups.find(item => item.number === number);
    if (!title) {
      title = { number, roman: INA_TITLE_ROMAN[number], label: row.group, rows: [] };
      inaTitleGroups.push(title);
    }
    title.rows.push(row);
  }
  const inaBrowseSectionMap = new Map(full.corpus.title8.sections.map(section => [statutoryNormPart(section.section), section]));
  const inaMap = new Map(full.corpus.inaCrosswalk.map(row => [statutoryNormPart(row.inaSection), row]));
  const inaMappedSection = row => row && !row.isNote && row.hasEquivalent && row.uscSection ? inaBrowseSectionMap.get(statutoryNormPart(row.uscSection)) || null : null;
  const hierarchyModel = authorityHierarchyFunctions(fallbackSource, {
    corpus: hydratedSource,
    inaMap,
    inaMappedSection,
    statuteStatus,
    transferTargetLabel,
    uscToIna: new Map(full.corpus.inaCrosswalk.filter(row => row.uscSection).map(row => [statutoryNormPart(row.uscSection), row])),
    normCitationPart: statutoryNormPart,
    normalize: searchNormalize,
    INA_SOURCE_URL
  });
  const titleCaseTopic = value => String(value || "").replace(/-/g, " ").replace(/\b\w/g, character => character.toUpperCase());
  const hierarchyParsing = hierarchyParsingFunctions(fallbackSource, {
    authorityHierarchyNodes: hierarchyModel.authorityHierarchyNodes,
    hierarchyUnitKind: hierarchyModel.hierarchyUnitKind,
    normCitationPart: statutoryNormPart,
    normalize: searchNormalize,
    titleCaseTopic
  });
  const inaSourceRecord = row => row ? { key: `ina:${row.inaSection}`, kind: "ina", group: "ina", cite: `INA ${row.inaSection}`, title: row.title || row.uscLabel || `INA ${row.inaSection}`, item: row, text: searchNormalize([row.title, row.uscLabel].join(" ")) } : null;
  const cfrBlockText = block => block?.t === "table" ? [block.caption, ...(block.rows || []).flat().map(cell => cell.x)].join(" ") : block?.t === "note" ? (block.blocks || []).map(cfrBlockText).join(" ") : block?.x || block?.alt || "";
  const cfrBlockUnitPaths = block => [...new Set([...(block?.u || []).map(unit => unit.a), block?.a].filter(Boolean))];
  const cfrSearchFields = extractedFunction(fallbackSource, "cfrSearchFields", "cfrBlockUnitPaths", { normalize: searchNormalize, cfrBlockText, cfrBlockUnitPaths });
  const cfrComponentTokens = value => {
    const text = String(value || "").trim();
    if (!text) return [];
    const tokens = [...text.matchAll(/\(([^()]+)\)/g)].map(match => match[1].trim());
    return tokens.length && text.replace(/\([^()]+\)/g, "").trim() === "" ? tokens : null;
  };
  const cfrCompactHierarchyTokens = extractedFunction(fallbackSource, "compactHierarchyTokens", "parseExternalStatute", { String });
  const cfrBlockPlainText = extractedFunction(fallbackSource, "cfrBlockPlainText", "flattenedCfrBlocks", { String });
  const flattenedCfrBlocks = extractedFunction(fallbackSource, "flattenedCfrBlocks", "cfrUnitText", { Array });
  const cfrPathStartsWith = (pathParts, prefix) => prefix.length <= pathParts.length && prefix.every((token, index) => statutoryNormPart(token) === statutoryNormPart(pathParts[index]));
  const insertedCfrTextRanges = extractedFunction(fallbackSource, "insertedCfrTextRanges", "insertedCfrBlockHtml", {
    String, Number,
    componentTokens: cfrComponentTokens,
    pathStartsWith: cfrPathStartsWith,
    INA_SEARCH_INSERTIONS: require(path.join(root, "src", "INASearch-Insertions"))
  });
  const cfrUnitText = extractedFunction(fallbackSource, "cfrUnitText", "legalUnitContextForTrigger", { flattenedCfrBlocks, pathStartsWith: cfrPathStartsWith, insertedCfrTextRanges, componentTokens: cfrComponentTokens, cfrBlockPlainText, cfrBlockUnitPaths });
  const legalUnitContextForLocation = extractedFunction(fallbackSource, "legalUnitContextForLocation", "legalReferenceCitation", {
    corpus: hydratedSource,
    uscToIna: new Map([["1101", { inaSection: "101", uscSection: "1101" }]]),
    normCitationPart: statutoryNormPart,
    canonicalPath: statutoryCanonicalPath,
    statuteNodeAtPath: (section, pathParts) => pathParts.reduce((nodes, token, index) => (index ? nodes?.children : section.body)?.find(node => String(node.label) === String(token)), null),
    statuteUnitText: () => "selected statute text",
    officialTextFragment,
    houseSectionUrl,
    cfrSectionIdMap,
    cfrUnitText,
    cfrOfficialTextFragment,
    JSON
  });
  const legalUnitContextForTrigger = extractedFunction(fallbackSource, "legalUnitContextForTrigger", "legalUnitContextForLocation", { legalUnitContextForLocation });
  const h1bUnitContext = plain(legalUnitContextForTrigger({
    dataset: { legalUnitKind: "usc", legalUnitSection: hydratedSource.title8.sections.find(section => section.section === "1101").id, legalUnitPath: '["a","15","H","i","b"]', legalUnitCitation: "INA 101(a)(15)(H)(i)(b)" },
    closest: () => null
  }));
  assert.strictEqual(h1bUnitContext.uscCitation, "8 U.S.C. 1101(a)(15)(H)(i)(b)", "Copy USC Citation does not use the unit's complete U.S.C. path.");
  assert.strictEqual(h1bUnitContext.inaCitation, "INA 101(a)(15)(H)(i)(b)", "Copy INA Citation does not use the crosswalked unit path.");
  const legalUnitCitationRows = extractedFunction(fallbackSource, "legalUnitCitationRows", "legalUnitShareLink", { Boolean });
  assert.deepStrictEqual(plain(legalUnitCitationRows(h1bUnitContext)), [
    { system: "INA", citation: "INA 101(a)(15)(H)(i)(b)", action: "copy-ina-citation" },
    { system: "USC", citation: "8 U.S.C. 1101(a)(15)(H)(i)(b)", action: "copy-usc-citation" }
  ], "An INA-opened statutory menu does not show the selected citation followed by its U.S.C. crosswalk.");
  const currentViewShareLink = extractedFunction(fallbackSource, "currentViewShareLink", "syncMainShareWarning", { INASearchStartup: startupRuntime, String, URL, profile: blankProfile, currentShareQuery: () => null });
  const hostedShareLink = plain(currentViewShareLink({ href: "https://example.test/INASearch.html?old=value#stale" }, "INA 101(a)(15)(H)(i)(b)"));
  const hostedShareUrl = new URL(hostedShareLink.href);
  assert.strictEqual(hostedShareUrl.hash, "#ina101(a)(15)(H)(i)(b)", "A hosted share link does not encode the selected legal unit.");
  assert.deepStrictEqual([...hostedShareUrl.searchParams.keys()], [], "A hosted share link retained unrelated URL parameters.");
  assert.notStrictEqual(hostedShareUrl.hash, "#stale", "A hosted share link retained a stale fragment.");
  assert.strictEqual(hostedShareLink.local, false, "A hosted share link was incorrectly marked local.");
  const localShareLink = plain(currentViewShareLink({ href: "file:///Users/Test/INASearch.html" }, "8 CFR 214.2(a)(2)"));
  assert.strictEqual(new URL(localShareLink.href).hash, "#8cfr214.2(a)(2)", "A local share link does not encode the selected legal unit.");
  assert.strictEqual(new URL(localShareLink.href).origin, "https://inasearch.pages.dev", "A file URL share link did not use the designated hosted destination.");
  assert.strictEqual(localShareLink.local, false, "A hosted destination retained the local-link warning state.");
  const legalUnitShareLink = extractedFunction(fallbackSource, "legalUnitShareLink", "copyLegalText", { String, window: { location: { href: "file:///unused" } }, currentViewShareLink });
  const citationShareLink = plain(legalUnitShareLink("INA 101(a)(15)(H)(i)(b)", { href: "https://example.test/INASearch.html?q=unrelated#stale" }));
  assert.strictEqual(new URL(citationShareLink.href).hash, "#ina101(a)(15)(H)(i)(b)", "The citation-specific share link copied the global view instead of only the selected citation.");
  assert.deepStrictEqual([...new URL(citationShareLink.href).searchParams.keys()], [], "The citation-specific share link retained unrelated query parameters.");
  assert.strictEqual(startupRuntime.decodeLocation(new URL(citationShareLink.href)).query, "ina101(a)(15)(H)(i)(b)", "The shared fragment did not decode to the selected citation.");
  const shareState = { view: "search", focusedCitationMode: false, focusedWorkspaceOrigin: "", definitionQuery: "" };
  let shareSearchExpression = 'common:subparagraph in:CFR  "status.adjustment"';
  const currentShareQuery = extractedFunction(fallbackSource, "currentShareQuery", "currentViewShareLink", {
    state: shareState,
    mainLiveCitationLocation: () => ({ query: "INA 101(a)(15)(H)(ii)(a)" }),
    focusedWorkspaceExpression: () => "",
    currentMainSearchExpression: () => shareSearchExpression
  });
  assert.strictEqual(currentShareQuery(), 'common:subparagraph in:CFR  "status.adjustment"', "Global sharing does not use the complete current search command.");
  shareSearchExpression = "101a15h2a";
  assert.strictEqual(currentShareQuery(), "101a15h2a", "Global sharing replaced displayed compact citation wording with the live canonical citation.");
  shareSearchExpression = 'common:subparagraph in:CFR  "status.adjustment"';
  shareState.shareViewPreview = { link: { query: "INA 237(a)(2)(D)" }, ending: false };
  assert.strictEqual(currentShareQuery(), "INA 237(a)(2)(D)", "Temporary preview scrolling changed the frozen share destination.");
  shareState.shareViewPreview.ending = true;
  assert.strictEqual(currentShareQuery(), 'common:subparagraph in:CFR  "status.adjustment"', "Restoring a share preview retained its frozen query.");
  shareState.shareViewPreview = null;
  shareState.focusedCitationMode = true;
  shareState.focusedWorkspaceOrigin = "blank-both";
  shareSearchExpression = "";
  assert.strictEqual(currentShareQuery(), "INA, CFR", "The blank two-authority workspace has no reproducible global-share expression.");
  shareState.view = "definitions";
  shareState.definitionQuery = "child."
  assert.strictEqual(currentShareQuery(), "define: child.", "The Definitions view does not produce a startup-compatible global-share expression.");
  shareState.view = "notes";
  assert.strictEqual(currentShareQuery(), null, "A non-reproducible personal-data view was incorrectly represented as a q search.");
  const legalUnitPrintHtml = extractedFunction(fallbackSource, "legalUnitPrintHtml", "printLegalUnit", { escapeHtml: escapeStatutoryHtml, legalUnitCitationRows });
  const h1bPrintHtml = legalUnitPrintHtml(h1bUnitContext);
  assert(h1bPrintHtml.includes("INA 101(a)(15)(H)(i)(b)") && h1bPrintHtml.includes("8 U.S.C. 1101(a)(15)(H)(i)(b)"), "A statutory printout does not display both INA and U.S.C. citations.");
  assert(h1bPrintHtml.includes("background:#fff") && !h1bPrintHtml.includes("background:#0"), "A statutory printout no longer forces a light text-only background.");
  const cfr2142Text = cfrUnitText(full.corpus.cfr.sections.find(section => section.id === "8:214.2"), ["a", "2"]);
  assert(cfr2142Text.startsWith("(2) Definition of A-1 or A-2 dependent."), "CFR unit copying does not begin at the selected paragraph.");
  assert(cfr2142Text.includes("(i) Spouse;"), "CFR unit copying omits a selected paragraph's descendants.");
  assert(!cfr2142Text.includes("(3) Applicability of a formal bilateral agreement"), "CFR unit copying leaks into the next sibling paragraph.");
  const cfr2142FirstParagraphText = cfrUnitText(full.corpus.cfr.sections.find(section => section.id === "8:214.2"), ["a", "1"]);
  assert(cfr2142FirstParagraphText.startsWith("(1) General."), "CFR unit copying does not start at the selected official paragraph boundary.");
  assert(!cfr2142FirstParagraphText.includes("(2) Definition of A-1 or A-2 dependent"), "CFR unit copying leaks into the next sibling paragraph.");
  const cfrCanonicalPath = parts => (parts || []).map(part => `(${part})`).join("");
  const renderCfrParagraphContents = extractedFunction(fallbackSource, "renderCfrParagraphContents", "renderCfrBlock", {
    String, Number,
    renderCfrStyledRange: (block, start, end) => escapeStatutoryHtml(String(block?.x || "").slice(start, end)),
    componentTokens: cfrComponentTokens,
    canonicalPath: cfrCanonicalPath,
    escapeHtml: escapeStatutoryHtml,
    legalCitationSelectionAttributes: (_kind, sectionId, legalPath) => ` data-test-cfr-selection="${sectionId}:${legalPath.join(".")}"`,
    legalUnitTriggerHtml: (_kind, _sectionId, path, _citation, contents) => `<button data-test-cfr-unit="${path.join(".")}">${contents}</button>`,
    cfrReferenceContext: () => ({}),
    legalAugmentationSlotHtml: () => ""
  });
  const cfr2142OuterBlock = cfr2142.blocks.find(block => block.a === "(a)");
  const cfr2142FirstBlock = cfr2142.blocks.find(block => block.a === "(a)(1)");
  const outerUnitHtml = renderCfrParagraphContents(cfr2142OuterBlock, [cfr2142.blocks.indexOf(cfr2142OuterBlock)], null, { id: "8:214.2", title: 8, section: "214.2" }, "8 CFR 214.2");
  const firstUnitHtml = renderCfrParagraphContents(cfr2142FirstBlock, [cfr2142.blocks.indexOf(cfr2142FirstBlock)], null, { id: "8:214.2", title: 8, section: "214.2" }, "8 CFR 214.2");
  assert(outerUnitHtml.includes('data-test-cfr-unit="a"') && firstUnitHtml.includes('data-test-cfr-unit="a.1"'), "The CFR renderer does not make each official paragraph marker independently interactive.");
  assert(fallbackSource.includes('function cfrPathLevelLabel(index)') && fallbackSource.includes('`Paragraph level ${index + 1}`'), "The CFR navigator still uses statutory unit names for regulatory paragraph levels.");
  assert(fallbackSource.includes('.cfr-block[data-cfr-depth="6"]'), "Deep CFR paragraph indentation styling is missing.");
  const cfrItemText = item => (item?.blocks || []).map(block => block.x || (block.rows || []).flat().map(cell => cell.x).join(" ") || "").join(" ");
  const cfrBlockPaths = blocks => (blocks || []).flatMap(block => [...cfrBlockUnitPaths(block), ...(block.t === "note" ? cfrBlockPaths(block.blocks) : [])]);
  const letteredIdentifierFamily = extractedFunction(fallbackSource, "letteredIdentifierFamily", "statuteSectionFamilyResult", { normCitationPart: statutoryNormPart });
  const statuteSectionFamilyResult = extractedFunction(fallbackSource, "statuteSectionFamilyResult", "parseStatuteSectionOrFamily", {
    String,
    corpus: hydratedSource,
    letteredIdentifierFamily,
    INA_SOURCE_URL
  });
  const parseCfr = extractedFunction(fallbackSource, "parseCfr", "parseAct", {
    Number, String, Set,
    indexedCfrSection: extractedFunction(fallbackSource, "indexedCfrSection", "resolveIndexedCfrPath", { cfrSectionsByNumber, cfrSectionNumberKey }),
    resolveIndexedCfrPath: extractedFunction(fallbackSource, "resolveIndexedCfrPath", "parseCfr", { componentTokens: cfrComponentTokens, canonicalPath: cfrCanonicalPath, normCitationPart: statutoryNormPart,
      ...compactCitationPathFunctions(fallbackSource, { normCitationPart: statutoryNormPart, canonicalPath: cfrCanonicalPath }) }),
    cfrSectionMap, cfrSectionIdMap, cfrPartMap, cfrPartsByTitle, cfrRemovedPartMap,
    corpus: hydratedSource,
    parseCfrHierarchy: hierarchyParsing.parseCfrHierarchy,
    hierarchyBrowseResult: hierarchyParsing.hierarchyBrowseResult,
    authorityHierarchyNodes: hierarchyModel.authorityHierarchyNodes,
    cfrPartHierarchyNode: hierarchyModel.cfrPartHierarchyNode,
    componentTokens: cfrComponentTokens,
    compactHierarchyTokens: cfrCompactHierarchyTokens,
    unverifiedCitationPath: extractedFunction(fallbackSource, "unverifiedCitationPath", null, { compactHierarchyTokens: cfrCompactHierarchyTokens }),
    canonicalPath: cfrCanonicalPath,
    normCitationPart: statutoryNormPart,
    normalize: searchNormalize,
    letteredIdentifierFamily,
    cfrItemText, cfrBlockPaths,
    cachedCfrBlockPaths: section => [...new Set(cfrBlockPaths(section?.blocks))]
  });
  const nestedCfr = parseCfr("8", "214.2(h)(13)(iii)(A)");
  assert(nestedCfr.valid && nestedCfr.level === "section" && !nestedCfr.external && nestedCfr.record.item.id === "8:214.2", "Nested cached CFR citation did not resolve locally.");
  assert.strictEqual(nestedCfr.message, "Section and paragraph found in this edition.");
  assert.strictEqual(parseCfr("8", "214.2(h)(13)(iii)(Z)").valid, false, "Invalid cached CFR paragraph path was accepted.");
  assert.strictEqual(parseCfr("22", "41.12").record.item.id, "22:41.12");
  assert.strictEqual(parseCfr("22", "42.11").record.item.id, "22:42.11");
  assert.strictEqual(parseCfr("42", "34.1").record.item.id, "42:34.1");
  const title22 = parseCfr("22", "");
  assert(title22.valid && title22.level === "hierarchy" && title22.hierarchyNodeId === "cfr:title:22", "22 CFR does not resolve to its authoritative Title page.");
  const parseCitationForCfrTitle = extractedFunction(fallbackSource, "parseCitation", "focusedCitationFeatureBoundary", {
    parseCfr,
    parseLocalStatute: () => null,
    parseIna: () => null,
    parseAct: () => null,
    hierarchyBrowseResult: hierarchyParsing.hierarchyBrowseResult,
    authorityHierarchyNodes: hierarchyModel.authorityHierarchyNodes
  });
  const instantPaneCfr = parseCitationForCfrTitle("8cfr205.2b");
  assert(instantPaneCfr?.valid && instantPaneCfr.record?.item?.id === "8:205.2" && JSON.stringify(instantPaneCfr.path) === JSON.stringify(["b"]), "The child-pane instant-update fixture 8cfr205.2b is not a complete local CFR citation.");
  const availableCfrTitles = [...new Set((hydratedSource.cfr.parts || []).map(part => Number(part.title)))].sort((left, right) => left - right);
  const cfrRootNode = hierarchyModel.authorityHierarchyNodes.get("cfr:root");
  assert.deepStrictEqual(plain(cfrRootNode.children.map(id => Number(hierarchyModel.authorityHierarchyNodes.get(id).number))), availableCfrTitles, "The CFR root does not list exactly the locally available CFR titles in numeric order.");
  for (const raw of ["CFR", "cfr", "C.F.R."]) {
    const rootResult = parseCitationForCfrTitle(raw);
    assert(rootResult?.valid && rootResult.level === "hierarchy" && rootResult.hierarchyNodeId === "cfr:root", `Bare CFR syntax did not open the available-title hierarchy: ${raw}`);
  }
  for (const raw of ["22cfr", "22 CFR", "22 C.F.R."]) {
    const titleResult = parseCitationForCfrTitle(raw);
    assert(titleResult?.valid && titleResult.level === "hierarchy" && titleResult.hierarchyNodeId === "cfr:title:22", `Indexed CFR title syntax did not open the Title page: ${raw}`);
  }
  const uncachedCfrTitle = parseCfr("26", "");
  assert(uncachedCfrTitle.valid && uncachedCfrTitle.level === "title" && uncachedCfrTitle.external, "An uncached CFR title did not retain the current-eCFR fallback.");
  for (const raw of ["41", "41.", "Part 41", "part41"]) {
    const partResult = parseCfr("22", raw);
    const partNode = hierarchyModel.authorityHierarchyNodes.get(partResult.hierarchyNodeId);
    assert(partResult.valid && partResult.level === "hierarchy" && partNode?.kind === "part" && partNode.number === "41", `Cached CFR part syntax did not open its hierarchy page: ${raw}`);
  }
  assert(parseCfr("22", "42").valid && parseCfr("22", "42").level === "hierarchy", "22 CFR Part 42 does not open its local hierarchy page.");
  const cfr274Family = parseCfr("8", "274");
  assert(cfr274Family.valid && cfr274Family.level === "hierarchy" && hierarchyModel.authorityHierarchyNodes.get(cfr274Family.hierarchyNodeId)?.number === "274", "Bare 8 CFR 274 must open the exact part, with alternatives above its hierarchy.");
  assert(hierarchyModel.authorityHierarchyNodes.get(parseCfr("8", "Part 274").hierarchyNodeId)?.number === "274", "Explicit 8 CFR Part 274 no longer opens the exact part page.");
  assert(hierarchyModel.authorityHierarchyNodes.get(parseCfr("8", "274A").hierarchyNodeId)?.number.toLowerCase() === "274a", "Exact 8 CFR 274A no longer opens the lettered part page.");
  assert.strictEqual(parseCfr("8", "274(a)").valid, false, "8 CFR 274(a) was confused with the separate lettered Part 274A.");
  const reservedCfrPart = parseCfr("8", "109");
  assert(reservedCfrPart.valid && reservedCfrPart.level === "hierarchy" && hierarchyModel.authorityHierarchyNodes.get(reservedCfrPart.hierarchyNodeId)?.children.length === 0, "A reserved CFR part is not retained as a valid local hierarchy page.");
  const rangedReservedCfrPart = parseCfr("8", "Part 242-243");
  assert(rangedReservedCfrPart.valid && hierarchyModel.authorityHierarchyNodes.get(rangedReservedCfrPart.hierarchyNodeId)?.number === "242-243", "A locally indexed ranged CFR part identifier did not resolve.");
  const removedCfrPart = parseCfr("45", "402");
  assert(removedCfrPart.removed && removedCfrPart.level === "part" && !removedCfrPart.valid, "Removed 45 CFR Part 402 does not surface its tombstone.");
  const uncachedCfrPart = parseCfr("26", "Part 1");
  assert(uncachedCfrPart.valid && uncachedCfrPart.level === "part" && uncachedCfrPart.external, "An uncached explicit CFR part did not retain the current-eCFR fallback.");
  const uncachedCfr = parseCfr("26", "1.1");
  assert(uncachedCfr.valid && uncachedCfr.level === "section" && uncachedCfr.external && /not included/i.test(uncachedCfr.message), "Outside-coverage CFR lookup does not use the explicit eCFR fallback.");
  const cfrPartBrowseRecords = extractedFunction(fallbackSource, "cfrPartBrowseRecords", "citationScopeMatchingTargets", {
    cfrSectionIdMap,
    cfrAppendixIdMap,
    cachedCfrSearchFields: () => [],
    legalReferenceTargets: () => [],
    normalize: searchNormalize
  });
  const cfrTitleBrowseRecords = extractedFunction(fallbackSource, "cfrTitleBrowseRecords", "statuteSectionFamilyBrowseRecords", {
    normalize: searchNormalize
  });
  const statuteSectionFamilyBrowseRecords = extractedFunction(fallbackSource, "statuteSectionFamilyBrowseRecords", "cfrPartBrowseRecords", {
    normalize: searchNormalize,
    inaMappedSection
  });
  const title22Parts = cfrPartsByTitle.get(22);
  const title22Records = cfrTitleBrowseRecords(title22Parts);
  assert.strictEqual(title22Records.length, 12, "The 22 CFR title browser omits authoritative indexed parts.");
  assert.deepStrictEqual(plain(title22Records.map(record => record.cite)), plain(title22Parts.map(part => `22 CFR Part ${part.part}`)), "The CFR title browser does not preserve official corpus order.");
  assert(title22Records.some(record => record.cite === "22 CFR Part 42" && record.title === cfrPartMap.get("22:42").heading), "The CFR title browser does not use the authoritative stored Part 42 heading.");
  const inaAuthorityBrowseRecords = extractedFunction(fallbackSource, "inaAuthorityBrowseRecords", "inaTitleBrowseRecords", { normalize: searchNormalize });
  const inaTitleBrowseRecords = extractedFunction(fallbackSource, "inaTitleBrowseRecords", "cfrTitleBrowseRecords", { normalize: searchNormalize, inaMappedSection });
  assert.deepStrictEqual(plain(inaTitleGroups.map(title => [title.number, title.label, title.rows.length])), [
    [1, "Title I: General Provisions", 6],
    [2, "Title II: Immigration", 97],
    [3, "Title III: Nationality and Naturalization", 62],
    [4, "Title IV: Refugee Assistance", 11],
    [5, "Title V: Alien Terrorist Removal Procedures", 7]
  ], "The INA authority browser does not preserve the five authoritative USCIS title groups and counts.");
  const inaAuthorityRecords = inaAuthorityBrowseRecords(inaTitleGroups);
  assert.strictEqual(inaAuthorityRecords.length, 5, "Bare INA does not expose all five authoritative titles.");
  assert.deepStrictEqual(plain(inaAuthorityRecords.map(record => record.cite)), ["INA Title I", "INA Title II", "INA Title III", "INA Title IV", "INA Title V"], "The INA title choices are not in USCIS corpus order.");
  const inaTitleTwoRecords = inaTitleBrowseRecords(inaTitleGroups[1].rows);
  assert.strictEqual(inaTitleTwoRecords.length, 97, "INA Title II does not expose every authoritative crosswalk entry.");
  assert(inaTitleTwoRecords.some(record => record.cite === "INA 203" && record.title === "Allocation of immigrant visas." && record.item.uscLabel === "8 U.S.C. 1153"), "INA Title II omits the authoritative INA 203 crosswalk entry.");
  const inaTitleFourRecords = inaTitleBrowseRecords(inaTitleGroups[3].rows);
  assert(inaTitleFourRecords.find(record => record.cite === "INA 404")?.inaSourceOnly, "A note-only INA entry is incorrectly treated as local operative text.");
  assert(!inaTitleFourRecords.find(record => record.cite === "INA 401")?.inaSourceOnly, "INA 401 must expose its restored historical body.");
  const ina274Records = statuteSectionFamilyBrowseRecords({
    type: "ina",
    rows: letteredIdentifierFamily("274", hydratedSource.inaCrosswalk, row => row.inaSection)
  });
  assert.deepStrictEqual(plain(ina274Records.map(record => record.cite)), ["INA 274", "INA 274A", "INA 274B", "INA 274C", "INA 274D"], "The INA lettered-section browser does not expose every separate section.");
  assert(ina274Records.every(record => record.authorityBrowseDirect), "Lettered statute-family results do not open their selected section directly.");
  assert(!fallbackSource.includes('record?.kind !== "user-note"'), "Legacy user-note broad-index matching remains in authority browsing.");
  const part41Records = cfrPartBrowseRecords(cfrPartMap.get("22:41"));
  assert.strictEqual(part41Records.length, 50, "22 CFR Part 41 does not expose all 50 section pages.");
  assert.deepStrictEqual(plain(part41Records.slice(0, 6).map(record => record.cite)), ["22 CFR 41.0", "22 CFR 41.1", "22 CFR 41.2", "22 CFR 41.3", "22 CFR 41.11", "22 CFR 41.12"], "Part 41 pages are not in official corpus order.");
  assert(part41Records.some(record => record.cite === "22 CFR 41.12" && record.title === "Classification symbols."), "Part 41 omits its classification-symbols page or title.");
  const part42Records = cfrPartBrowseRecords(cfrPartMap.get("22:42"));
  assert.strictEqual(part42Records.length, 36, "22 CFR Part 42 does not expose all 36 section pages.");
  assert(part42Records.some(record => record.cite === "22 CFR 42.11" && record.title === "Classification symbols."), "Part 42 omits its classification-symbols page or title.");
  const part62Records = cfrPartBrowseRecords(cfrPartMap.get("22:62"));
  assert.strictEqual(part62Records.length, 43, "22 CFR Part 62 does not expose all 40 sections and 3 appendices.");
  assert(part62Records.slice(-3).every(record => record.kind === "cfr-appendix"), "Part appendices are not listed after numbered sections.");
  const part416Records = cfrPartBrowseRecords(cfrPartMap.get("20:416"));
  assert.strictEqual(part416Records.length, 608, "A large CFR part does not expose its complete child-page list.");
  const partResultState = { allResults: [], filteredResultCount: 0, results: [] };
  const setPartSearchResults = extractedFunction(fallbackSource, "setSearchResults", "isCfrPartBrowse", {
    state: partResultState,
    Map,
    Math,
    Number
  });
  setPartSearchResults(part416Records, { limit: Infinity });
  assert.strictEqual(partResultState.results.length, 608, "The generic 100-result cap truncates a CFR part browse list.");
  const cfrSearchTarget = extractedFunction(fallbackSource, "cfrSearchTarget", "statuteSearchTarget", { normalize: searchNormalize, searchTextMatch, cfrSearchFields });
  const testPathStartsWith = (path, prefix) => prefix.length <= path.length && prefix.every((token, index) => statutoryNormPart(token) === statutoryNormPart(path[index]));
  const syntheticRegulation = { title: 8, section: "999.1", heading: "Ordinary heading", blocks: [{ t: "p", x: "This is an unrelated displayed paragraph." }] };
  assert.strictEqual(cfrSearchTarget(syntheticRegulation, "special situation", "8 CFR 999.1"), null, "CFR search produced a hit without a displayed phrase or metadata occurrence.");
  syntheticRegulation.blocks.push({ t: "p", a: "(a)", x: "Special situations receive separate treatment." });
  const proseTarget = cfrSearchTarget(syntheticRegulation, "special situation", "8 CFR 999.1");
  assert.deepStrictEqual(plain({ matchType: proseTarget.matchType, path: proseTarget.path, blockPath: proseTarget.blockPath }), { matchType: "prose", path: "(a)", blockPath: [1] }, "CFR prose match did not retain its visible target.");
  assert.strictEqual(cfrSearchTarget(full.corpus.cfr.sections.find(section => section.id === "22:41.12"), "classification symbols", "22 CFR 41.12").matchType, "metadata", "CFR heading match is not labeled as metadata.");
  const projectedCfrSections = full.corpus.cfr.sections.map(section => ({
    section,
    citation: `${section.title} CFR ${section.section}`,
    fields: cfrSearchFields(section, `${section.title} CFR ${section.section}`)
  }));
  const measureCfrSearch = () => {
    const started = performance.now();
    for (const query of ["special situation", "alien", "classification", "definitely absent synthetic phrase"]) {
      for (const record of projectedCfrSections) cfrSearchTarget(record.section, query, record.citation, record.fields);
    }
    return performance.now() - started;
  };
  // Warm the extracted VM functions and use a median so a single GC pause
  // from the preceding full-corpus audits does not decide the speed check.
  measureCfrSearch();
  const cfrSearchElapsed = [measureCfrSearch(), measureCfrSearch(), measureCfrSearch()].sort((a, b) => a - b)[1];
  assert(cfrSearchElapsed < 150, `Projected CFR phrase scans are too slow (${cfrSearchElapsed.toFixed(1)} ms for four full-corpus queries).`);
  assert(!fallbackSource.includes("cfrItemText(section)"), "CFR section prose is still collapsed and normalized into every search record.");
  console.log(`PASS search performance: four full CFR scans in ${cfrSearchElapsed.toFixed(1)} ms; citation searches retain related corpus sources`);
  assert(fallbackSource.includes('data-cfr-search-match'), "CFR result selection has no highlighted search target.");
  assert(!fallbackSource.includes('Current statute') && !fallbackSource.includes('Current regulation') && !fallbackSource.includes('statute-nav-intro'), "The redundant current-statute/regulation label still consumes navigation space.");
  assert(!fallbackSource.includes('<div class="breadcrumb">${hierarchy}</div>'), "The regulation detail repeats the sticky navigator hierarchy.");
  assert(fallbackSource.includes('<details class="regulation-source-details"><summary>Source details</summary>'), "Regulation provenance is not collapsed under Source details.");
  assert(fallbackSource.indexOf('<div class="cfr-body">${(section.blocks || []).map') < fallbackSource.indexOf('<details class="regulation-source-details"><summary>Source details</summary>'), "Regulation source details are not placed after the regulation text.");
  const renderStatuteSource = fallbackSource.slice(fallbackSource.indexOf("function renderStatute("), fallbackSource.indexOf("const statuteReferenceUnitIndexCache"));
  assert(renderStatuteSource.includes('"Open in House.gov"'), "The statute heading does not use the requested House.gov label.");
  assert(!renderStatuteSource.includes('"Current U.S. Code"') && !renderStatuteSource.includes('"Open INA crosswalk"') && !renderStatuteSource.includes('"INA crosswalk"'), "A legacy statute-heading source button remains.");
  const renderCfrSource = fallbackSource.slice(fallbackSource.indexOf("function renderCfr("), fallbackSource.indexOf("function renderAct("));
  assert(renderCfrSource.includes('class="detail-heading-actions"') && renderCfrSource.includes('"Current eCFR"'), "The Current eCFR action is not compactly aligned with the regulation heading.");
  assert(!fallbackSource.includes('eCFR text current through'), "The regulation detail still repeats its citation and date subtitle.");
  assert(fallbackSource.includes('function fitStatuteNavigation()') && fallbackSource.includes('const preferredLabels = ["chapter", "subchapter", "part"]') && fallbackSource.includes('classList.add("unit-name-hidden")'), "The statute navigator does not use the requested hierarchy-first label compaction order.");
  assert(fallbackSource.includes('child.getClientRects().length'), "Hidden navigator elements are still included in the wrapping calculation.");
  assert(fallbackSource.includes('.statute-nav-segment.unit-name-hidden summary small { display: none; }'), "Individual unit-name compaction styling is missing.");
  assert(!fallbackSource.includes('statute-nav-inner.compact'), "The all-or-nothing statute-unit compaction rule remains enabled.");
  const testClassList = initial => {
    const values = new Set(initial || []);
    return { add: value => values.add(value), remove: value => values.delete(value), contains: value => values.has(value), toggle(value, force) { const active = force === undefined ? !values.has(value) : Boolean(force); active ? values.add(value) : values.delete(value); return active; } };
  };
  const progressiveSegmentLabels = ["Title", "Chapter", "Subchapter", "Part", "Section", "Subsection", "Paragraph"];
  const progressiveSegments = progressiveSegmentLabels.map(navigationLabel => ({ classList: testClassList(), dataset: { navigationLabel } }));
  let progressiveNavigatorWide = false;
  let requiredHiddenNames = 4;
  const progressiveInner = { classList: testClassList(), dataset: { navigationKind: "usc" }, children: [] };
  progressiveInner.children = [
    { getClientRects: () => [{}], getBoundingClientRect: () => ({ top: 10, height: 20 }) },
    {
      getClientRects: () => [{}],
      getBoundingClientRect: () => progressiveNavigatorWide || progressiveSegments.filter(segment => segment.classList.contains("unit-name-hidden")).length >= requiredHiddenNames
        ? { top: 5, height: 30 }
        : { top: 50, height: 20 }
    }
  ];
  const fitStatuteNavigation = extractedFunction(fallbackSource, "fitStatuteNavigation", "setStatuteNavigationVisible", {
    els: { statuteNavigator: { hidden: false }, statuteNavigatorInner: progressiveInner },
    $$: () => progressiveSegments,
    Math
  });
  assert.strictEqual(fitStatuteNavigation(), 4, "The navigator did not stop hiding unit names as soon as one row fit.");
  assert(progressiveSegments[1].classList.contains("unit-name-hidden") && progressiveSegments[2].classList.contains("unit-name-hidden") && progressiveSegments[3].classList.contains("unit-name-hidden"), "Chapter, Subchapter, and Part were not the first statute unit names hidden.");
  assert(progressiveSegments[6].classList.contains("unit-name-hidden"), "The deepest remaining statute unit name was not hidden after Chapter, Subchapter, and Part.");
  assert(!progressiveSegments[5].classList.contains("unit-name-hidden"), "A shallower statute unit name was hidden after the navigator already fit.");
  progressiveInner.dataset.navigationKind = "cfr";
  requiredHiddenNames = 2;
  assert.strictEqual(fitStatuteNavigation(), 2, "Regulation navigation no longer compacts from the deepest unit first.");
  assert(progressiveSegments[6].classList.contains("unit-name-hidden") && progressiveSegments[5].classList.contains("unit-name-hidden"), "The two deepest regulation unit names were not hidden first.");
  assert(!progressiveSegments[1].classList.contains("unit-name-hidden"), "Regulation navigation incorrectly inherited the statute hierarchy priority.");
  progressiveNavigatorWide = true;
  assert.strictEqual(fitStatuteNavigation(), 0, "Mixed-height navigator controls on one row are incorrectly treated as wrapped.");
  assert(progressiveSegments.every(segment => !segment.classList.contains("unit-name-hidden")), "The navigator did not restore every unit name after more room became available.");
  const stickyOffsetProperties = new Map();
  const profileNoticeHeaderOffsets = [];
  const syncStatuteNavigationOffset = extractedFunction(fallbackSource, "syncStatuteNavigationOffset", "fitStatuteNavigation", {
    $: () => ({ getBoundingClientRect: () => ({ height: 113.1953125 }) }),
    els: { statuteNavigator: { hidden: false, getBoundingClientRect: () => ({ height: 46.25 }) } },
    state: { focusedActivePaneId: null },
    focusedPaneById: () => null,
    syncProfileNoticeOffset: offset => profileNoticeHeaderOffsets.push(offset),
    document: { documentElement: { style: { setProperty: (name, value) => stickyOffsetProperties.set(name, value) } } },
    Math
  });
  syncStatuteNavigationOffset();
  assert.strictEqual(stickyOffsetProperties.get("--topbar-height"), "113.1953125px", "The sticky navigator offset rounds the top pane upward and exposes scrolling content in the resulting gap.");
  assert.strictEqual(stickyOffsetProperties.get("--statute-nav-height"), "46.25px", "The measured navigator height is not preserved for downstream sticky elements.");
  assert.deepStrictEqual(profileNoticeHeaderOffsets, [159.4453125], "The profile notice offset must receive the combined measured header height.");
  const navigationVisibilityCalls = [];
  const navigationVisibilityState = { view: "search", statuteNavigationKind: "usc", statuteNavigationSectionId: "8-1153", statuteNavigationPath: ["b"] };
  const navigationVisibilityElements = { statuteNavigator: { hidden: true }, statuteNavigatorInner: { innerHTML: "contents", classList: testClassList() } };
  const setStatuteNavigationVisible = extractedFunction(fallbackSource, "setStatuteNavigationVisible", "normalizedStatuteHistoryLocation", {
    corpus: {},
    state: navigationVisibilityState,
    els: navigationVisibilityElements,
    fitStatuteNavigation: () => navigationVisibilityCalls.push("fit"),
    syncStatuteNavigationOffset: () => navigationVisibilityCalls.push("offset"),
    legalNavigatorVisibleForCurrentContext: () => true,
    syncMainReaderToolbar: () => {},
    syncNavigationDepthSettings: () => {},
    Boolean
  });
  setStatuteNavigationVisible(true);
  assert.deepStrictEqual(navigationVisibilityCalls, ["fit", "offset"], "The new citation is exposed before its one-row navigation fit and sticky offset are resolved.");
  assert.strictEqual(navigationVisibilityElements.statuteNavigator.hidden, false, "A fitted statute navigator was not shown.");
  const navigationVisibilitySource = fallbackSource.slice(fallbackSource.indexOf("function setStatuteNavigationVisible"), fallbackSource.indexOf("function normalizedStatuteHistoryLocation"));
  assert(!navigationVisibilitySource.includes("requestAnimationFrame") && navigationVisibilitySource.indexOf("fitStatuteNavigation()") < navigationVisibilitySource.indexOf("syncStatuteNavigationOffset()"), "Navigation fitting is still deferred or its two-row height is measured before compaction.");
  const resizeNavigationSource = fallbackSource.slice(fallbackSource.indexOf('window.addEventListener("resize"'), fallbackSource.indexOf("els.searchSuggestion.addEventListener", fallbackSource.indexOf('window.addEventListener("resize"')));
  assert(resizeNavigationSource.includes("fitStatuteNavigation(); syncStatuteNavigationOffset(); scheduleStatuteNavigationUpdate();"), "Viewport resizing still records the unfit navigator height before one-row compaction.");
  assert(!fallbackSource.includes("Cached regulation") && !fallbackSource.includes("Not cached"), "Technical cache language remains visible in the interface.");
  const feedbackElement = { className: "", textContent: "" };
  const renderCitationFeedback = extractedFunction(fallbackSource, "renderCitationFeedback", "renderCitationEquivalent", {
    state: { query: "22 CFR 42.11" },
    els: { feedback: feedbackElement },
    renderCitationEquivalent: () => null,
    renderCitationAmbiguity: () => null
  });
  renderCitationFeedback({ recognized: true, valid: true, label: "22 CFR 42.11", message: "Section found in this edition." });
  assert.strictEqual(feedbackElement.textContent, "", "A successful citation still displays a redundant loaded message.");
  assert.strictEqual(feedbackElement.className, "sr-only", "Citation feedback can escape its visually hidden container.");
  const shouldDeferBroadSearch = extractedFunction(fallbackSource, "shouldDeferBroadSearch", "findKnownPrefix", { String });
  assert(shouldDeferBroadSearch("I") && shouldDeferBroadSearch("IN"), "One- and two-letter deletion fragments still launch broad searches.");
  assert(!shouldDeferBroadSearch("INA") && !shouldDeferBroadSearch("F1"), "Useful three-letter or alphanumeric searches are incorrectly deferred.");
  assert(!shouldDeferBroadSearch("IN", { recognized: true }), "A recognized short citation is incorrectly deferred.");
  const inputHandlerSource = fallbackSource.match(/els\.search\.addEventListener\("input", event => \{([\s\S]*?)\n      \}\);\n      els\.search\.addEventListener\("scroll"/)?.[1] || "";
  assert(inputHandlerSource && !inputHandlerSource.includes("parseCitation("), "The input event still reparses citations synchronously on every keystroke.");
  assert(inputHandlerSource.includes("deleting ? 160 : 65"), "Deletion does not use the longer coalescing delay.");
  assert(inputHandlerSource.includes("openClearedSearchHierarchy()"), "A cleared main query or removed scope does not consistently open the INA root.");
  const closeSearchResultsSource = fallbackSource.slice(fallbackSource.indexOf("function closeSearchResults"), fallbackSource.indexOf("function citationTextParts"));
  assert(closeSearchResultsSource.includes('if (!destination || destination === "search") return openClearedSearchHierarchy();') && !closeSearchResultsSource.includes('"definitions"'), "The legacy implicit return to Definitions remains in the search-close path.");
  assert(closeSearchResultsSource.includes("switchView(destination, false, !reuseRenderedView)"), "Explicit primary-navigation destinations no longer close Search correctly.");
  const section1101ForCompactPaths = hydratedSource.title8.sections.find(section => String(section.section) === "1101");
  const section1255ForCompactPaths = hydratedSource.title8.sections.find(section => String(section.section) === "1255");
  assert.deepStrictEqual(
    plain(section1255ForCompactPaths.runInPaths.filter(pathParts => pathParts[0] === "c")),
    ["1", "2", "3", "4", "5", "6", "7", "8"].map(number => ["c", number]),
    "The generated run-in index does not contain every paragraph of 8 U.S.C. 1255(c)."
  );
  assert.deepStrictEqual(
    plain(section1101ForCompactPaths.runInPaths.filter(pathParts => pathParts.slice(0, 3).join("/") === "a/15/H")),
    [
      ["a", "15", "H", "i"], ["a", "15", "H", "i", "a"], ["a", "15", "H", "i", "b"], ["a", "15", "H", "i", "b1"], ["a", "15", "H", "i", "c"],
      ["a", "15", "H", "ii"], ["a", "15", "H", "ii", "a"], ["a", "15", "H", "ii", "b"], ["a", "15", "H", "iii"]
    ],
    "The generated run-in index collapses parent clauses (i) or (ii) into their first nested items."
  );
  const compactComponentTokens = raw => {
    const value = String(raw || "").trim();
    if (!value) return [];
    const paren = [...value.matchAll(/\(([^)]+)\)/g)].map(match => match[1]);
    if (paren.length && value.replace(/\([^)]+\)/g, "").replace(/[\s.,-]/g, "") === "") return paren;
    if (/\s|\(|\)|,/.test(value)) return value.replace(/[()]/g, " ").split(/[\s,]+/).filter(Boolean);
    return null;
  };
  const compactKnownInaPaths = new Map([
    ["h1a", { section: "101", path: ["a", "15", "H", "i", "a"] }],
    ["h1b", { section: "101", path: ["a", "15", "H", "i", "b"] }],
    ["h1c", { section: "101", path: ["a", "15", "H", "i", "c"] }],
    ["h2a", { section: "101", path: ["a", "15", "H", "ii", "a"] }],
    ["h2b", { section: "101", path: ["a", "15", "H", "ii", "b"] }],
    ["decimal-xi", { section: "101", path: ["z", "99", "Q", "xi"] }],
    ["decimal-i-i", { section: "101", path: ["z", "99", "Q", "i", "I"] }]
  ]);
  const compactKnownUscPaths = new Map();
  const registerCompactKnownUscReference = reference => {
    if (!reference?.targetSection) return;
    const targetPath = (reference.targetPath || []).map(String);
    for (let length = 0; length <= targetPath.length; length++) {
      const pathParts = targetPath.slice(0, length);
      const key = `${reference.targetSection}:${pathParts.map(part => `${part.length}:${part}`).join("|")}`;
      if (!compactKnownUscPaths.has(key)) compactKnownUscPaths.set(key, { section: String(reference.targetSection), path: pathParts });
    }
  };
  const registerCompactKnownUscNodes = nodes => {
    for (const node of nodes || []) {
      for (const reference of node.references || []) registerCompactKnownUscReference(reference);
      registerCompactKnownUscNodes(node.children);
    }
  };
  for (const section of hydratedSource.title8.sections) {
    registerCompactKnownUscNodes(section.body);
    for (const reference of section.preambleReferences || []) registerCompactKnownUscReference(reference);
    for (const reference of section.sourceCreditReferences || []) registerCompactKnownUscReference(reference);
    for (const note of section.notes || []) for (const reference of note.references || []) registerCompactKnownUscReference(reference);
  }
  for (const [key, item] of compactKnownInaPaths) compactKnownUscPaths.set(`fixture:${key}`, { ...item, section: "1101" });
  const compactPathApi = compactCitationPathFunctions(fallbackSource, {
    knownInaCitationPaths: compactKnownInaPaths,
    knownUscCitationPaths: compactKnownUscPaths,
    normCitationPart: statutoryNormPart,
    componentTokens: compactComponentTokens,
    canonicalPath: statutoryCanonicalPath,
    statuteNodeAtPath: (section, pathParts) => {
      let nodes = section?.body || [], node = null;
      for (const part of pathParts) { node = nodes.find(item => String(item.label) === String(part)); if (!node) return null; nodes = node.children || []; }
      return node;
    }
  });
  const countStatutePaths = section => {
    let count = 0;
    const visit = nodes => { for (const node of nodes || []) { count += 1; visit(node.children); } };
    visit(section.body);
    return count + (section.runInPaths || []).length;
  };
  const largestCompactSection = [...hydratedSource.title8.sections].sort((left, right) => countStatutePaths(right) - countStatutePaths(left))[0];
  const coldCompactIndexStart = performance.now();
  compactPathApi.compactStatutePathIndex("usc", largestCompactSection.section, largestCompactSection);
  assert(performance.now() - coldCompactIndexStart < 50, "Building the decimal-aware compact index for the largest statutory section is too slow for responsive typing.");
  assert.strictEqual(compactPathApi.romanNumeralValue("xi"), 11, "Canonical Roman numerals above ten are not converted to decimals.");
  assert.strictEqual(compactPathApi.romanNumeralValue("IX"), 9, "Canonical subtractive Roman notation is not converted.");
  assert.strictEqual(compactPathApi.romanNumeralValue("IIII"), null, "Noncanonical Roman notation was accepted.");
  assert.strictEqual(compactPathApi.romanNumeralValue("MMMM"), null, "Roman notation outside the supported 1–3999 range was accepted.");
  const compactH1b = plain(compactPathApi.resolveIndexedCompactStatutePath("ina", "101", section1101ForCompactPaths, "a15hib"));
  assert.deepStrictEqual(compactH1b.path, ["a", "15", "H", "i", "b"], "Compact H-1B citation did not resolve through indexed run-in units.");
  assert.strictEqual(compactH1b.valid, true);
  assert.strictEqual(compactH1b.virtual, true, "Flattened H-1B run-in units were incorrectly treated as structural nodes.");
  assert.strictEqual(compactH1b.ambiguity, null, "A uniquely valid lowercase Roman path was marked ambiguous.");
  const compactH1 = plain(compactPathApi.resolveIndexedCompactStatutePath("ina", "101", section1101ForCompactPaths, "a15h1"));
  assert(compactH1?.valid && JSON.stringify(compactH1.path) === JSON.stringify(["a", "15", "H", "i"]), "INA 101(a)(15)(H)(i) is absent from the generated run-in index.");
  const compactH2 = plain(compactPathApi.resolveIndexedCompactStatutePath("ina", "101", section1101ForCompactPaths, "a15h2"));
  assert(compactH2?.valid && JSON.stringify(compactH2.path) === JSON.stringify(["a", "15", "H", "ii"]), "INA 101(a)(15)(H)(ii) is absent from the generated run-in index.");
  const compactH1a = plain(compactPathApi.resolveIndexedCompactStatutePath("ina", "101", section1101ForCompactPaths, "a15h1a"));
  assert(compactH1a?.valid && JSON.stringify(compactH1a.path) === JSON.stringify(["a", "15", "H", "i", "a"]), "INA 101(a)(15)(H)(i)(a) does not resolve as a child of clause (i).");
  const compactH2a = plain(compactPathApi.resolveIndexedCompactStatutePath("ina", "101", section1101ForCompactPaths, "a15h2a"));
  assert(compactH2a?.valid && JSON.stringify(compactH2a.path) === JSON.stringify(["a", "15", "H", "ii", "a"]), "INA 101(a)(15)(H)(ii)(a) does not resolve as a child of clause (ii).");
  const compactIna245c2 = plain(compactPathApi.resolveIndexedCompactStatutePath("ina", "245", section1255ForCompactPaths, "c2"));
  assert.deepStrictEqual(compactIna245c2.path, ["c", "2"], "Compact INA 245(c)(2) did not resolve through the generated run-in index.");
  assert.strictEqual(compactIna245c2.virtual, true, "INA 245(c)(2) was incorrectly treated as a structural corpus node.");
  const parenthesizedIna245c2 = plain(compactPathApi.resolveIndexedCompactStatutePath("ina", "245", section1255ForCompactPaths, "(c)(2)"));
  assert.deepStrictEqual(parenthesizedIna245c2.path, ["c", "2"], "Parenthesized INA 245(c)(2) did not resolve through the generated run-in index.");
  assert.deepStrictEqual(plain(compactPathApi.statutePathDescriptor(section1255ForCompactPaths, ["i", "1", "i"]).unitTypes), [0, 1, 3], "A House unit-type override was ignored while classifying a clause for decimal aliases.");
  const decimalRunInClause = plain(compactPathApi.resolveIndexedCompactStatutePath("ina", "101", section1101ForCompactPaths, "a15H1b"));
  assert(decimalRunInClause?.valid && JSON.stringify(decimalRunInClause.path) === JSON.stringify(["a", "15", "H", "i", "b"]), "A decimal clause did not resolve through a generated run-in path.");
  assert.deepStrictEqual(plain(compactPathApi.statutePathDescriptor(section1101ForCompactPaths, ["a", "15", "H", "i", "c"]).unitTypes), [0, 1, 2, 3, 5], "A run-in item was not distinguished from a Roman-numeral clause.");
  assert.strictEqual(compactPathApi.resolveIndexedCompactStatutePath("ina", "101", section1101ForCompactPaths, "a15H1100"), null, "The lettered item (c) was incorrectly aliased as Roman numeral 100.");
  const decimalRomanAmbiguity = plain(compactPathApi.resolveIndexedCompactStatutePath("ina", "101", section1101ForCompactPaths, "z99Q11"));
  assert.deepStrictEqual(decimalRomanAmbiguity.path, ["z", "99", "Q", "xi"], "The largest valid decimal clause was not selected greedily.");
  assert.strictEqual(decimalRomanAmbiguity.ambiguity.commonLabel, "INA 101(z)(99)(Q)", "A decimal ambiguity does not expose its shared citation prefix once.");
  assert.deepStrictEqual(decimalRomanAmbiguity.ambiguity.options.map(option => option.path), [["z", "99", "Q", "xi"], ["z", "99", "Q", "i", "I"]], "A compact decimal ambiguity did not include both valid tokenizations in numeric priority order.");
  assert.deepStrictEqual(decimalRomanAmbiguity.ambiguity.options.map(option => option.label), ["(xi)", "(i)(I)"], "Decimal ambiguity choices do not limit their visible labels to the distinct citation suffixes.");
  assert.deepStrictEqual(decimalRomanAmbiguity.ambiguity.options.map(option => option.compactSuffix), ["xi", "iI"], "Decimal ambiguity choices lack exact compact Roman interpretations.");
  const explicitDecimalClause = plain(compactPathApi.resolveIndexedCompactStatutePath("ina", "101", section1101ForCompactPaths, "(z)(99)(Q)(11)"));
  assert.deepStrictEqual(explicitDecimalClause.path, ["z", "99", "Q", "xi"], "An explicit decimal token did not resolve only as clause (xi).");
  assert.strictEqual(explicitDecimalClause.ambiguity, null, "Explicit token boundaries incorrectly retained a compact decimal ambiguity.");
  const explicitDecimalClauseAndSubclause = plain(compactPathApi.resolveIndexedCompactStatutePath("ina", "101", section1101ForCompactPaths, "(z)(99)(Q)(1)(1)"));
  assert.deepStrictEqual(explicitDecimalClauseAndSubclause.path, ["z", "99", "Q", "i", "I"], "Two explicit decimal tokens did not resolve as clause (i), subclause (I).");
  assert.strictEqual(explicitDecimalClauseAndSubclause.ambiguity, null, "Explicit clause/subclause boundaries were marked ambiguous.");
  const mixedRomanDecimal = plain(compactPathApi.resolveIndexedCompactStatutePath("ina", "101", section1101ForCompactPaths, "z99Qi1"));
  assert.deepStrictEqual(mixedRomanDecimal.path, ["z", "99", "Q", "i", "I"], "Mixed Roman and decimal formal units did not resolve.");
  assert.strictEqual(compactPathApi.resolveIndexedCompactStatutePath("ina", "101", section1101ForCompactPaths, "z99Q0"), null, "Decimal zero was accepted as a Roman unit.");
  assert.strictEqual(compactPathApi.resolveIndexedCompactStatutePath("ina", "101", section1101ForCompactPaths, "z99Q4000"), null, "A decimal Roman alias above 3999 was accepted.");
  const decimalSubclauseChoice = decimalRomanAmbiguity.ambiguity.options.find(option => option.compactSuffix === "iI");
  assert.strictEqual(compactPathApi.citationWithStatuteInterpretation("INA101z99Q11", decimalRomanAmbiguity.ambiguity, decimalSubclauseChoice), "INA101z99QiI", "Choosing a decimal ambiguity did not replace only the ambiguous suffix with compact Roman notation.");
  assert.strictEqual(compactPathApi.citationWithStatuteInterpretation("Ina 101-z99Q11", decimalRomanAmbiguity.ambiguity, decimalSubclauseChoice), "Ina 101-z99QiI", "Choosing a decimal ambiguity did not preserve authority formatting and punctuation.");
  const inaByUscSection = new Map(hydratedSource.inaCrosswalk.filter(row => row.uscSection).map(row => [String(row.uscSection).toLowerCase(), row]));
  let auditedGeneratedRunInPaths = 0;
  for (const section of hydratedSource.title8.sections) {
    for (const pathParts of section.runInPaths || []) {
      auditedGeneratedRunInPaths += 1;
      const parenthesized = plain(compactPathApi.resolveIndexedCompactStatutePath("usc", section.section, section, statutoryCanonicalPath(pathParts)));
      assert(parenthesized?.valid && JSON.stringify(parenthesized.path) === JSON.stringify(pathParts), `Parenthesized 8 U.S.C. ${section.section}${statutoryCanonicalPath(pathParts)} did not resolve to its generated run-in path.`);
      const compact = plain(compactPathApi.resolveIndexedCompactStatutePath("usc", section.section, section, pathParts.join("")));
      const compactOptions = [compact?.path, ...(compact?.ambiguity?.options || []).map(option => option.path)].filter(Boolean);
      assert(compact?.valid && compactOptions.some(option => JSON.stringify(option) === JSON.stringify(pathParts)), `Compact 8 U.S.C. ${section.section}${statutoryCanonicalPath(pathParts)} does not include its generated run-in path.`);
      const inaRow = inaByUscSection.get(String(section.section).toLowerCase());
      if (inaRow) {
        const inaParenthesized = plain(compactPathApi.resolveIndexedCompactStatutePath("ina", inaRow.inaSection, section, statutoryCanonicalPath(pathParts)));
        assert(inaParenthesized?.valid && JSON.stringify(inaParenthesized.path) === JSON.stringify(pathParts), `INA ${inaRow.inaSection}${statutoryCanonicalPath(pathParts)} did not resolve to its generated run-in path.`);
      }
    }
  }
  assert.strictEqual(auditedGeneratedRunInPaths, 937, "The exhaustive compact-citation audit did not visit every current and historical statutory run-in path.");
  const lowercaseRomanAmbiguity = plain(compactPathApi.resolveIndexedCompactStatutePath("ina", "101", section1101ForCompactPaths, "a15oiii"));
  assert.deepStrictEqual(lowercaseRomanAmbiguity.path, ["a", "15", "O", "iii"], "The longest valid clause was not selected for an ambiguous lowercase Roman sequence.");
  assert.strictEqual(lowercaseRomanAmbiguity.ambiguity.commonLabel, "INA 101(a)(15)(O)", "A lowercase Roman ambiguity does not expose its shared citation prefix once.");
  assert.deepStrictEqual(lowercaseRomanAmbiguity.ambiguity.options.map(option => option.path), [["a", "15", "O", "iii"], ["a", "15", "O", "ii", "I"]], "The valid lowercase Roman interpretations were not listed in priority order.");
  assert.deepStrictEqual(lowercaseRomanAmbiguity.ambiguity.options.map(option => option.label), ["(iii)", "(ii)(I)"], "Roman ambiguity choices do not limit their visible labels to the distinct citation suffixes.");
  assert.deepStrictEqual(lowercaseRomanAmbiguity.ambiguity.options.map(option => option.compactSuffix), ["iii", "iiI"], "Roman ambiguity choices do not retain exact compact suffixes.");
  const lowercaseSubclauseOption = lowercaseRomanAmbiguity.ambiguity.options.find(option => option.compactSuffix === "iiI");
  assert.strictEqual(compactPathApi.citationWithStatuteInterpretation("INA101a15oiii", lowercaseRomanAmbiguity.ambiguity, lowercaseSubclauseOption), "INA101a15oiiI", "Choosing an interpretation changed more than the required Roman-numeral suffix.");
  assert.strictEqual(compactPathApi.citationWithStatuteInterpretation("Ina 101-a15oiii", lowercaseRomanAmbiguity.ambiguity, lowercaseSubclauseOption), "Ina 101-a15oiiI", "Choosing an interpretation did not preserve typed spacing and punctuation.");
  const section1153ForCompactPaths = hydratedSource.title8.sections.find(section => String(section.section) === "1153");
  const eb5RomanAmbiguity = plain(compactPathApi.resolveIndexedCompactStatutePath("ina", "203", section1153ForCompactPaths, "b5Biii"));
  assert(eb5RomanAmbiguity.ambiguity.options.some(option => JSON.stringify(option.path) === JSON.stringify(["b", "5", "B", "iii"])) && eb5RomanAmbiguity.ambiguity.options.some(option => JSON.stringify(option.path) === JSON.stringify(["b", "5", "B", "ii", "I"])), "The reported INA 203(b)(5)(B) ambiguity is not resolved into both expected valid paths.");
  const eb5SubclauseOption = eb5RomanAmbiguity.ambiguity.options.find(option => JSON.stringify(option.path) === JSON.stringify(["b", "5", "B", "ii", "I"]));
  assert.strictEqual(compactPathApi.citationWithStatuteInterpretation("INA203b5Biii", eb5RomanAmbiguity.ambiguity, eb5SubclauseOption), "INA203b5BiiI", "The INA 203(b)(5)(B) ambiguity choice does not limit its edit to the ambiguous suffix.");
  const section1182ForRomanAmbiguity = hydratedSource.title8.sections.find(section => String(section.section) === "1182");
  const terrorismRomanAmbiguity = plain(compactPathApi.resolveIndexedCompactStatutePath("ina", "212", section1182ForRomanAmbiguity, "a3bivii"));
  const terrorismSubclauseOption = terrorismRomanAmbiguity.ambiguity?.options.find(option => JSON.stringify(option.path) === JSON.stringify(["a", "3", "B", "i", "VII"]));
  assert(terrorismSubclauseOption, "INA 212(a)(3)(B)(i)(VII) is missing from the compact Roman-numeral ambiguity choices.");
  assert.strictEqual(compactPathApi.citationWithStatuteInterpretation("INA212a3bivii", terrorismRomanAmbiguity.ambiguity, terrorismSubclauseOption), "INA212a3biVII", "Choosing INA 212(a)(3)(B)(i)(VII) does not add the Roman-letter case needed to distinguish it from INA 212(a)(3)(B)(iv)(II).");
  const resolvedTerrorismSubclause = plain(compactPathApi.resolveIndexedCompactStatutePath("ina", "212", section1182ForRomanAmbiguity, "a3biVII"));
  assert.deepStrictEqual(resolvedTerrorismSubclause.path, ["a", "3", "B", "i", "VII"], "The recased INA 212 ambiguity choice still resolves to the wrong legal unit.");
  assert.strictEqual(resolvedTerrorismSubclause.ambiguity, null, "The recased INA 212 ambiguity choice remains ambiguous after selection.");
  const explicitlyCasedRoman = plain(compactPathApi.resolveIndexedCompactStatutePath("ina", "101", section1101ForCompactPaths, "a15oiiI"));
  assert.deepStrictEqual(explicitlyCasedRoman.path, ["a", "15", "O", "ii", "I"], "An uppercase I did not disambiguate the compact citation.");
  assert.strictEqual(explicitlyCasedRoman.ambiguity, null, "An explicitly cased Roman sequence still shows ambiguity choices.");
  let auditedDecimalAliasKeys = 0;
  let auditedDecimalAliasCandidates = 0;
  for (const section of hydratedSource.title8.sections) {
    const index = compactPathApi.compactStatutePathIndex("usc", section.section, section);
    for (const [alias, candidates] of index) {
      auditedDecimalAliasKeys += 1;
      const resolution = plain(compactPathApi.resolveIndexedCompactStatutePath("usc", section.section, section, alias));
      const resolvedPaths = [resolution?.path, ...(resolution?.ambiguity?.options || []).map(option => option.path)].filter(Boolean).map(pathParts => JSON.stringify(pathParts));
      for (const candidate of candidates) {
        auditedDecimalAliasCandidates += 1;
        assert(resolvedPaths.includes(JSON.stringify(candidate.path)), `Indexed alias 8 U.S.C. ${section.section}${alias} does not resolve back to ${statutoryCanonicalPath(candidate.path)}.`);
        for (let index = 0; index < candidate.path.length; index++) {
          const inputPart = String(candidate.inputParts[index]);
          const pathPart = String(candidate.path[index]);
          if (inputPart === pathPart) continue;
          assert([3, 4].includes(candidate.unitTypes[index]), `A non-Roman statutory unit ${statutoryCanonicalPath(candidate.path)} received decimal alias ${inputPart}.`);
          assert.strictEqual(Number(inputPart), compactPathApi.romanNumeralValue(pathPart), `Decimal alias ${inputPart} does not equal Roman unit ${pathPart}.`);
        }
      }
    }
  }
  assert(auditedDecimalAliasKeys > 10_000 && auditedDecimalAliasCandidates > auditedDecimalAliasKeys, "The exhaustive decimal-alias audit did not cover the complete statutory corpus.");
  const compactLookupStart = performance.now();
  for (let index = 0; index < 20_000; index++) compactPathApi.resolveIndexedCompactStatutePath("ina", "101", section1101ForCompactPaths, index % 2 ? "a15oiii" : "a15hib");
  assert(performance.now() - compactLookupStart < 250, "Cached compact-citation ambiguity lookup is too slow for responsive typing.");
  const findKnownPrefix = extractedFunction(fallbackSource, "findKnownPrefix", "letteredIdentifierFamily", { String });
  const componentTokensForParser = extractedFunction(fallbackSource, "componentTokens", "childEntries", { String });
  const resolveComponentsForParser = extractedFunction(fallbackSource, "resolveComponents", "resolveKnownCitationPath", { componentTokens: componentTokensForParser, normCitationPart: statutoryNormPart });
  const resolveKnownCitationPathForParser = extractedFunction(fallbackSource, "resolveKnownCitationPath", "nearestStructuralPath", { knownInaCitationPaths: compactKnownInaPaths, knownUscCitationPaths: compactKnownUscPaths, componentTokens: componentTokensForParser, citationPathKey: (section, pathParts) => `${statutoryNormPart(section)}:${pathParts.map(statutoryNormPart).join("/")}`, normCitationPart: statutoryNormPart });
  const section1182ForScopeRange = hydratedSource.title8.sections.find(section => String(section.section) === "1182");
  const section1185ForStartup = hydratedSource.title8.sections.find(section => String(section.section) === "1185");
  const section1227ForScopeRange = hydratedSource.title8.sections.find(section => String(section.section) === "1227");
  const section1161ForIna = hydratedSource.title8.sections.find(section => String(section.section) === "1161");
  const section31ForTransfer = hydratedSource.title8.sections.find(section => String(section.section) === "31");
  const section100ForTransfer = hydratedSource.title8.sections.find(section => String(section.section) === "100");
  const section724ForTransfer = hydratedSource.title8.sections.find(section => String(section.section) === "724a–1");
  const localParserSectionMap = new Map([["1101", section1101ForCompactPaths], ["1153", section1153ForCompactPaths], ["1161", section1161ForIna], ["1182", section1182ForScopeRange], ["1185", section1185ForStartup], ["1227", section1227ForScopeRange], ["1255", section1255ForCompactPaths]]);
  for (const section of [section31ForTransfer, section100ForTransfer, section724ForTransfer]) {
    for (const target of section.transferTargets) {
      localParserSectionMap.set(statutoryNormPart(target.source), section);
      localParserSectionMap.set(transferSourceKey(target.source), section);
    }
  }
  const parseLocalStatute = extractedFunction(fallbackSource, "parseLocalStatute", "parseFallbackStatute", {
    corpus: hydratedSource,
    hasLocalUscCache: true,
    inaMap: new Map([["242a", full.corpus.inaCrosswalk.find(row => row.inaSection === "242A")], ["242", full.corpus.inaCrosswalk.find(row => row.inaSection === "242")], ["101", { inaSection: "101", uscSection: "1101", hasEquivalent: true }], ["203", { inaSection: "203", uscSection: "1153", hasEquivalent: true }], ["210a", full.corpus.inaCrosswalk.find(row => row.inaSection === "210A")], ["212", { inaSection: "212", uscSection: "1182", hasEquivalent: true }], ["215", { inaSection: "215", uscSection: "1185", hasEquivalent: true }], ["237", full.corpus.inaCrosswalk.find(row => row.inaSection === "237")], ["245", { inaSection: "245", uscSection: "1255", hasEquivalent: true }], ["274", full.corpus.inaCrosswalk.find(row => row.inaSection === "274")], ["401", full.corpus.inaCrosswalk.find(row => row.inaSection === "401")], ["404", full.corpus.inaCrosswalk.find(row => row.inaSection === "404")]]),
    sectionMap: localParserSectionMap,
    uscToIna: new Map([["1101", { inaSection: "101", uscSection: "1101", hasEquivalent: true }], ["1153", { inaSection: "203", uscSection: "1153", hasEquivalent: true }], ["1161", full.corpus.inaCrosswalk.find(row => row.inaSection === "210A")], ["1182", { inaSection: "212", uscSection: "1182", hasEquivalent: true }], ["1185", { inaSection: "215", uscSection: "1185", hasEquivalent: true }], ["1227", full.corpus.inaCrosswalk.find(row => row.inaSection === "237")], ["1255", { inaSection: "245", uscSection: "1255", hasEquivalent: true }]]),
    findKnownPrefix,
    resolveIndexedCompactStatutePath: compactPathApi.resolveIndexedCompactStatutePath,
    resolveComponents: resolveComponentsForParser,
    resolveKnownCitationPath: resolveKnownCitationPathForParser,
    canonicalPath: statutoryCanonicalPath,
    normCitationPart: statutoryNormPart,
    normalize: searchNormalize,
    statuteStatus,
    transferTargetForSource,
    transferRecord,
    transferTargetUrl,
    transferStatusMessage,
    inaMappedSection,
    inaSourceRecord,
    uscMapping: section => full.corpus.inaCrosswalk.find(row => String(row.localSection || row.uscSection) === String(section?.section)),
    INA_SOURCE_URL,
    parseFallbackStatute: () => { throw new Error("Local citation unexpectedly used fallback parsing."); }
  });
  const ina242a = parseLocalStatute("ina", "242A");
  assert(ina242a.valid && ina242a.label === "INA 242A" && ina242a.section?.section === "1252a" && ina242a.section.historical && !ina242a.dispositionTarget, "INA 242A must open its historical body without redirecting or resolving as INA 242(a).");
  const ina242aJudicial = parseLocalStatute("ina", "242A(c)(3)");
  assert(ina242aJudicial.valid && ina242aJudicial.path.join("/") === "c/3", "The second enacted (c) must retain navigable judicial-deportation paragraphs.");
  assert.strictEqual(findKnownPrefix("242a", ["242", "242a"], (key, rest) => ({ valid: key === "242", key, rest })).key, "242a", "An exact but unavailable section must not fall back to a different section's subsection.");
  assert.strictEqual(transferTargetForSource({ transferTargets: [{ source: "1", title: 8, section: "2" }, { source: "1", title: 8, section: "3" }] }, "1"), null, "Split transfers must not silently choose their first destination.");
  assert.strictEqual(statuteRecordStatus({ kind: "ina", item: full.corpus.inaCrosswalk.find(row => row.inaSection === "401") }), "repealed");
  assert.strictEqual(statuteRecordStatus({ kind: "ina", item: full.corpus.inaCrosswalk.find(row => row.inaSection === "403") }), "omitted");
  const parsedCompactH1b = plain(parseLocalStatute("ina", "101a15hib"));
  assert(parsedCompactH1b.valid && parsedCompactH1b.label === "INA 101(a)(15)(H)(i)(b)", "The complete compact H-1B citation does not survive the local parser.");
  const parsedDefaultStartup = plain(parseLocalStatute("ina", "203b1a"));
  assert(parsedDefaultStartup.valid && parsedDefaultStartup.label === "INA 203(b)(1)(A)" && JSON.stringify(parsedDefaultStartup.path) === JSON.stringify(["b", "1", "A"]), "The parenthesis-free INA 203b1a startup text does not resolve to INA 203(b)(1)(A).");
  const parsedCompactIna245c2 = plain(parseLocalStatute("ina", "245c2"));
  assert(parsedCompactIna245c2.valid && parsedCompactIna245c2.label === "INA 245(c)(2)" && JSON.stringify(parsedCompactIna245c2.path) === JSON.stringify(["c", "2"]), "The complete compact INA 245(c)(2) citation does not survive the local parser.");
  const parsedParenthesizedIna245c2 = plain(parseLocalStatute("ina", "245(c)(2)"));
  assert(parsedParenthesizedIna245c2.valid && parsedParenthesizedIna245c2.label === "INA 245(c)(2)" && JSON.stringify(parsedParenthesizedIna245c2.path) === JSON.stringify(["c", "2"]), "The parenthesized INA 245(c)(2) citation does not survive the local parser.");
  const parsedRomanAmbiguity = plain(parseLocalStatute("ina", "101a15oiii"));
  assert(parsedRomanAmbiguity.valid && parsedRomanAmbiguity.ambiguity.options.length === 2, "The local parser did not retain valid ambiguity choices.");
  assert.deepStrictEqual(parsedRomanAmbiguity.renderPath, ["a", "15", "O", "iii"], "The parser still truncates a selected compact path before navigation.");
  const parsedTerrorismSubclause = plain(parseLocalStatute("ina", "212a3biVII"));
  assert(parsedTerrorismSubclause.valid && JSON.stringify(parsedTerrorismSubclause.path) === JSON.stringify(["a", "3", "B", "i", "VII"]), "The full local parser does not jump to INA 212(a)(3)(B)(i)(VII) after the ambiguity option recases the citation.");
  const parsedIna212i = plain(parseLocalStatute("ina", "212i"));
  assert(parsedIna212i.valid && JSON.stringify(parsedIna212i.path) === JSON.stringify(["i"]), "Compact INA 212(i) does not resolve to the actual top-level subsection.");
  const noteOnlyIna404 = plain(parseLocalStatute("ina", "404"));
  assert(noteOnlyIna404.valid && !noteOnlyIna404.section && noteOnlyIna404.record?.kind === "ina", "INA 404 incorrectly opens the unrelated local 8 U.S.C. 1101 operative text.");
  const noEquivalentIna401 = plain(parseLocalStatute("ina", "401"));
  assert(noEquivalentIna401.valid && noEquivalentIna401.section?.section === "1106", "INA 401 does not open its historical body.");
  const parsedTransferred31 = plain(parseLocalStatute("usc", "31"));
  assert(parsedTransferred31.valid && parsedTransferred31.label === "8 U.S.C. 31" && parsedTransferred31.section?.historical && parsedTransferred31.section.transferTargets[0]?.title === 52 && parsedTransferred31.section.transferTargets[0]?.section === "10101", "The exact former citation 8 U.S.C. 31 must open its historical text and retain its reviewed transfer destination.");
  assert.strictEqual(parsedTransferred31.record?.key, `usc:${section31ForTransfer.id}`, "The transferred citation does not select its recovered historical reader record.");
  const parsedTransferredParagraph = plain(parseLocalStatute("usc", "31(a)"));
  assert(!parsedTransferredParagraph.valid && /exists after/.test(parsedTransferredParagraph.message), "A nonexistent child paragraph under a transferred source was treated as locally navigable text.");
  const parsedInternalTransfer = plain(parseLocalStatute("usc", "100"));
  assert(parsedInternalTransfer.valid && parsedInternalTransfer.section?.historical && parsedInternalTransfer.section.transferTargets[0]?.title === 8 && parsedInternalTransfer.section.transferTargets[0]?.section === "1551", "An internal Title 8 transfer must open its historical text with the current destination retained.");
  const parsedTransferredNote = plain(parseLocalStatute("usc", "724a–1"));
  assert(parsedTransferredNote.valid && parsedTransferredNote.section?.historical && parsedTransferredNote.section.transferTargets[0]?.placement === "note" && parsedTransferredNote.section.transferTargets[0]?.section === "1440", "A typographic-dash transferred note citation must retain the historical text and indexed note destination.");
  assert(parseLocalStatute("usc", "724a-1").valid, "The keyboard-hyphen spelling of transferred 8 U.S.C. 724a-1 is not recognized.");
  const parseStatuteSectionOrFamily = extractedFunction(fallbackSource, "parseStatuteSectionOrFamily", "componentTokens", { parseLocalStatute, statuteSectionFamilyResult });
  const inaTitleNumberFromBrowseInput = extractedFunction(fallbackSource, "inaTitleNumberFromBrowseInput", "hierarchyNodeAncestors", { String, Number, INA_TITLE_ROMAN });
  const parseIna = extractedFunction(fallbackSource, "parseIna", "indexedCfrSection", {
    String,
    INA_SOURCE_URL,
    inaTitleGroups,
    inaTitleNumberFromBrowseInput,
    statuteSectionFamilyResult,
    parseStatuteSectionOrFamily,
    parseLocalStatute,
    authorityHierarchyNodes: hierarchyModel.authorityHierarchyNodes,
    hierarchyBrowseResult: hierarchyParsing.hierarchyBrowseResult,
    hierarchyResultForUnits: hierarchyParsing.hierarchyResultForUnits,
    namedHierarchyUnits: hierarchyParsing.namedHierarchyUnits,
    INA_TITLE_ROMAN
  });
  const bareIna = parseIna("");
  assert(bareIna.valid && bareIna.level === "hierarchy" && bareIna.hierarchyNodeId === "ina:root", "Bare INA does not resolve to the authoritative INA index.");
  for (const raw of ["2", "20", "200", "002", "II", "Title II"]) {
    const titleResult = parseIna(raw);
    assert(titleResult.valid && titleResult.level === "hierarchy" && titleResult.hierarchyNodeId === "ina:title:II", `INA title shorthand did not resolve Title II: ${raw}`);
  }
  assert.strictEqual(parseIna("II Chapter 1").hierarchyNodeId, "ina:title:II:chapter:1", "An INA title-and-chapter citation does not open the Chapter page.");
  assert(parseIna("203").valid && parseIna("203").mapping?.inaSection === "203" && !parseIna("203").level, "An exact INA section lost priority to title browsing.");
  assert(parseIna("0203").valid && parseIna("0203").mapping?.inaSection === "203", "Leading zeroes prevent navigation to an exact INA section.");
  assert(parseIna("210A").valid && parseIna("210A").mapping?.inaSection === "210A", "An alphanumeric INA section is intercepted by title browsing.");
  const ina274Family = parseIna("274");
  assert(ina274Family.valid && ina274Family.mapping?.inaSection === "274" && !ina274Family.level, "Bare INA 274 does not open the exact valid section.");
  assert.deepStrictEqual(plain(ina274Family.sectionFamily.rows.map(row => row.inaSection)), ["274", "274A", "274B", "274C", "274D"], "INA 274 does not retain every separately numbered letter-suffixed alternative.");
  assert.strictEqual(statuteSectionFamilyResult("ina", "274(a)"), null, "INA 274(a) was confused with the separate INA 274A section.");
  const parseCitationForImpliedUsc = extractedFunction(fallbackSource, "parseCitation", "focusedCitationFeatureBoundary", {
    parseCfr: () => ({ type: "cfr" }),
    parseUscHierarchy: hierarchyParsing.parseUscHierarchy,
    parseLocalStatute: (kind, raw) => ({ type: kind, recognized: true, valid: true, label: `8 U.S.C. ${raw}`, raw }),
    parseIna,
    statuteSectionFamilyResult,
    parseStatuteSectionOrFamily: (kind, raw) => {
      const sectionResult = { type: kind, recognized: true, valid: true, label: `8 U.S.C. ${raw}`, raw };
      const sectionFamily = statuteSectionFamilyResult(kind, raw);
      return sectionFamily ? { ...sectionResult, sectionFamily } : sectionResult;
    },
    parseAct: () => null
  });
  const impliedCompactUsc = plain(parseCitationForImpliedUsc("usc1101(a)(15)(H)"));
  assert.strictEqual(impliedCompactUsc.raw, "1101(a)(15)(H)", "A compact titleless U.S.C. citation was not parsed as Title 8.");
  const impliedPunctuatedUsc = plain(parseCitationForImpliedUsc("U.S.C. § 1153(b)"));
  assert.strictEqual(impliedPunctuatedUsc.raw, "1153(b)", "A punctuated titleless U.S.C. citation was not parsed as Title 8.");
  assert.strictEqual(parseCitationForImpliedUsc("USCIS Glossary"), null, "The Title 8 fallback incorrectly captures text beginning with USCIS.");
  assert.strictEqual(parseCitationForImpliedUsc("102").type, "ina", "A bare identifier valid in both statutory systems did not prefer INA.");
  const usc1324Family = parseCitationForImpliedUsc("8 USC 1324");
  assert(usc1324Family.valid && !usc1324Family.level && usc1324Family.raw === "1324", "Bare 8 U.S.C. 1324 does not open the exact valid section.");
  assert.deepStrictEqual(plain(usc1324Family.sectionFamily.sections.map(section => String(section.section).toLowerCase())), ["1324", "1324a", "1324b", "1324c", "1324d"], "8 U.S.C. 1324 does not retain every separately numbered letter-suffixed alternative.");
  assert.strictEqual(statuteSectionFamilyResult("usc", "1324(a)"), null, "8 U.S.C. 1324(a) was confused with the separate 8 U.S.C. 1324a section.");
  const statuteSectionAlternativesHtml = extractedFunction(fallbackSource, "statuteSectionAlternativesHtml", "renderStatute", {
    navigationTitleCase: extractedFunction(fallbackSource, "navigationTitleCase", "statuteStatus"),
    statuteSectionFamilyBrowseRecords: () => [
      { cite: "INA 240", title: "Removal proceedings", item: { id: "base" } },
      { cite: "INA 240A", title: "Cancellation of removal; adjustment of status", item: { id: "a" } },
      { cite: "INA 240B", title: "Voluntary departure", item: { id: "b" } },
      { cite: "INA 240C", title: "Records of admission", item: { id: "c" } }
    ],
    escapeHtml: escapeStatutoryHtml,
    String
  });
  const compactFamilyAlternatives = statuteSectionAlternativesHtml({ sectionFamily: { type: "ina" } }, { id: "base" });
  assert(compactFamilyAlternatives.includes("Other sections:") && compactFamilyAlternatives.includes('data-show-citation="INA 240A"') && compactFamilyAlternatives.includes("240A</strong> Cancellation of Removal; Adjustment of Status"), "The exact section reader does not show its letter-suffixed alternatives as compact inline links.");
  assert(!compactFamilyAlternatives.includes('data-show-citation="INA 240"'), "The compact alternatives strip redundantly includes the exact section already being read.");
  assert(!compactFamilyAlternatives.includes("<li") && compactFamilyAlternatives.includes("</a>, <a"), "Letter-suffixed alternatives still render as a long vertical list instead of compact comma-separated links.");
  const familySectionMap = new Map(full.corpus.title8.sections.map(section => [section.section, section]));
  const readerFamilyAlternatives = extractedFunction(fallbackSource, "statuteSectionAlternativesHtml", "renderStatute", {
    statuteSectionFamilyBrowseRecords,
    sectionMap: familySectionMap,
    navigationTitleCase: extractedFunction(fallbackSource, "navigationTitleCase", "statuteStatus"),
    escapeHtml: escapeStatutoryHtml
  });
  const ina242Family = statuteSectionFamilyResult("ina", "242");
  const usc1252Family = statuteSectionFamilyResult("usc", "1252");
  const ina242Alternatives = readerFamilyAlternatives({ sectionFamily: ina242Family }, familySectionMap.get("1252"));
  assert(ina242Alternatives.includes('data-show-citation="INA 242A"') && ina242Alternatives.includes('data-show-citation="INA 242B"'));
  assert(ina242Alternatives.includes('<strong>8 U.S.C. 1252c</strong> <span class="hierarchy-status not-in-ina">Not in INA</span> Authorizing'), "The 242 exception must display citation, status, then title.");
  assert.strictEqual((ina242Alternatives.match(/data-show-citation="8 U.S.C. 1252c"/g) || []).length, 1);
  assert(!statuteSectionFamilyBrowseRecords(ina242Family).some(record => record.item?.section === "1252c"), "1252c must be an Other sections exception only, not an INA family browse record.");
  for (const number of ["1252a", "1252b", "1252c"]) {
    assert.strictEqual(readerFamilyAlternatives({ sectionFamily: ina242Family }, familySectionMap.get(number)), "", "Lettered sections must not acquire reciprocal INA alternatives.");
    assert.strictEqual(readerFamilyAlternatives({ sectionFamily: usc1252Family }, familySectionMap.get(number)), "", "Lettered USC sections must not show a base-section alternatives list.");
  }
  const usc1252Alternatives = readerFamilyAlternatives({ sectionFamily: usc1252Family }, familySectionMap.get("1252"));
  assert(usc1252Alternatives.includes('data-show-citation="8 U.S.C. 1252c"') && !usc1252Alternatives.includes('data-show-citation="INA '), "USC alternatives must stay within USC citation presentation.");
  for (const raw of ["INA", "ina", "I.N.A."]) {
    const authorityResult = parseCitationForImpliedUsc(raw);
    assert(authorityResult?.valid && authorityResult.level === "hierarchy" && authorityResult.hierarchyNodeId === "ina:root", `Flexible bare INA syntax did not open the INA hierarchy: ${raw}`);
  }
  const focusedCitationSegments = extractedFunction(fallbackSource, "focusedCitationSegments", "citationListEntryLooksLegal", { String, globalThis: { INA_SEARCH_COMMAND: searchCommandRuntime } });
  const citationListEntryLooksLegal = extractedFunction(fallbackSource, "citationListEntryLooksLegal", "citationInputCanContinue", { String });
  const parseFocusedCitationInput = extractedFunction(fallbackSource, "parseFocusedCitationInput", "commandCitationClassifier", {
    String,
    focusedCitationSegments,
    citationListEntryLooksLegal,
    parseCitation: value => citationListEntryLooksLegal(value) ? { recognized: true, valid: !/999x/i.test(value), label: value.trim() } : null,
    focusedCitationRecord: result => result?.valid ? { kind: "usc" } : null
  });
  assert.deepStrictEqual(plain(focusedCitationSegments("INA203(a), 8 CFR 214.2(h)(1), USC1182").map(segment => segment.text)), ["INA203(a)", "8 CFR 214.2(h)(1)", "USC1182"], "Focused citation splitting did not preserve the entered citation order.");
  assert.deepStrictEqual(plain(focusedCitationSegments("INA 203(a,b), 8 CFR 214.2").map(segment => segment.text)), ["INA 203(a,b)", "8 CFR 214.2"], "A comma inside citation parentheses incorrectly created another reader pane.");
  const focusedMixed = parseFocusedCitationInput("INA203, 8 CFR 214.2(h), USC1182(a)(6)");
  assert(focusedMixed && focusedMixed.entries.length === 3 && focusedMixed.entries.every(entry => entry.result?.recognized), "Mixed flexible INA, CFR, and U.S.C. citations do not activate focused mode.");
  assert.strictEqual(parseFocusedCitationInput("waiver, extreme hardship"), null, "Ordinary comma-separated search text incorrectly activates focused citation mode.");
  const focusedTrailingPane = parseFocusedCitationInput("INA203,");
  assert(focusedTrailingPane && focusedTrailingPane.entries.length === 2 && focusedTrailingPane.entries[1].text === "", "Typing a comma after one valid citation does not preserve that reader while the next citation is entered.");
  assert.strictEqual(parseFocusedCitationInput("waiver,"), null, "A trailing comma after ordinary search text incorrectly activates focused citation mode.");
  assert(parseFocusedCitationInput("INA203, INA999x"), "A malformed but citation-shaped entry drops the entire focused comparison instead of receiving a pane-level error.");
  assert.strictEqual(parseFocusedCitationInput("INA203, unfinished"), null, "Ordinary comma text can activate focused mode without an existing comparison.");
  const focusedEditInProgress = parseFocusedCitationInput("INA203, 8 CFR 214.2(h), ", true);
  assert(focusedEditInProgress && focusedEditInProgress.entries.length === 3 && focusedEditInProgress.entries[2].text === "", "Adding an unfinished citation tears down existing focused panes instead of retaining an error pane while the user types.");
  const focusedCitationPaneLayout = extractedFunction(fallbackSource, "focusedCitationPaneLayout", "focusedCitationPaneRows");
  const focusedCitationPaneRows = extractedFunction(fallbackSource, "focusedCitationPaneRows", "reconcileFocusedCitationPaneElements", { Math });
  assert.deepStrictEqual([2, 3, 4, 5, 8].map(focusedCitationPaneLayout), ["two", "three", "four", "many", "many"], "Focused citation counts do not select the requested two-column, featured-three, 2-by-2, and three-wide layouts.");
  assert.deepStrictEqual([2, 3, 4, 5, 6, 7, 10].map(focusedCitationPaneRows), [1, 2, 2, 2, 2, 3, 4], "Focused citation rows do not divide every pane count within one shared viewport.");
  const focusedPaneElements = [
    { id: "first", scrollRoot: { scrollTop: 4000 } },
    { id: "second", scrollRoot: { scrollTop: 4001 } }
  ];
  const focusedPaneContainer = {
    children: [...focusedPaneElements],
    insertions: 0,
    insertBefore(element, before) {
      this.insertions++;
      const existingIndex = this.children.indexOf(element);
      if (existingIndex >= 0) {
        this.children.splice(existingIndex, 1);
        element.scrollRoot.scrollTop = 0;
      }
      const beforeIndex = before ? this.children.indexOf(before) : -1;
      this.children.splice(beforeIndex >= 0 ? beforeIndex : this.children.length, 0, element);
    }
  };
  const reconcileFocusedCitationPaneElements = extractedFunction(fallbackSource, "reconcileFocusedCitationPaneElements", "enterFocusedCitationMode", {
    els: { focusedCitationPanes: focusedPaneContainer }
  });
  const stableFocusedPanes = focusedPaneElements.map(element => ({ element, scrollRoot: element.scrollRoot }));
  reconcileFocusedCitationPaneElements(stableFocusedPanes);
  assert.strictEqual(focusedPaneContainer.insertions, 0, "Stable focused panes are still detached and reinserted on every citation keystroke.");
  assert.deepStrictEqual(stableFocusedPanes.map(pane => pane.scrollRoot.scrollTop), [4000, 4001], "Reconciling stable focused panes changed their reading positions.");
  reconcileFocusedCitationPaneElements([stableFocusedPanes[1], stableFocusedPanes[0]]);
  assert.deepStrictEqual(focusedPaneContainer.children, [focusedPaneElements[1], focusedPaneElements[0]], "Focused pane reconciliation did not apply a real citation reorder.");
  const focusedReplaceElements = { search: { value: "INA203,  8CFR214.2(h)" } };
  const replaceFocusedCitationSegmentText = (pane, nextValue) => {
    const segment = focusedCitationSegments(focusedReplaceElements.search.value)[pane.index];
    focusedReplaceElements.search.value = `${focusedReplaceElements.search.value.slice(0, segment.start)}${nextValue}${focusedReplaceElements.search.value.slice(segment.end)}`;
  };
  const replaceFocusedCitationSegment = extractedFunction(fallbackSource, "replaceFocusedCitationSegment", "focusedPaneHistoryLocations", {
    els: focusedReplaceElements,
    state: { query: "" },
    focusedCitationSegments,
    replaceFocusedCitationSegmentText,
    parseCitation: value => ({ recognized: true, label: value }),
    focusedCitationRecord: result => result?.recognized ? { kind: "usc" } : null,
    isAuthorityBrowse: () => false,
    authorityForCitationResult: () => "statute"
  });
  const focusedReplacePane = { index: 0, entry: { text: "INA203" }, query: "INA203" };
  assert(replaceFocusedCitationSegment(focusedReplacePane, "INA204(a)"), "A pane navigation result could not replace its corresponding search segment.");
  assert.strictEqual(focusedReplaceElements.search.value, "INA204(a),  8CFR214.2(h)", "Updating one pane changed another citation or normalized the user's comma spacing.");
  const parseCitationForScope = extractedFunction(fallbackSource, "parseCitation", "focusedCitationFeatureBoundary", {
    parseCfr,
    cfrPartsByNumber,
    indexedCfrSection: extractedFunction(fallbackSource, "indexedCfrSection", "resolveIndexedCfrPath", { cfrSectionsByNumber, cfrSectionNumberKey }),
    cfrSectionsByNumber,
    cfrSectionNumberKey,
    parseUscHierarchy: hierarchyParsing.parseUscHierarchy,
    parseLocalStatute,
    parseIna,
    statuteSectionFamilyResult,
    parseStatuteSectionOrFamily,
    parseAct: () => null
  });
  for (const raw of ["p212", "P212", "p 212", "Part212", "PART 212"]) {
    const result = parseCitationForScope(raw);
    assert(result?.valid && result.type === "cfr" && result.level === "hierarchy" && result.impliedCfrTitle === 8 && hierarchyModel.authorityHierarchyNodes.get(result.hierarchyNodeId)?.number === "212", `Case-insensitive CFR Part shorthand did not resolve 8 CFR Part 212: ${raw}`);
  }
  for (const [input, title, part] of [["41.", 22, "41"], ["214.", 8, "214"], ["50.", 22, "50"]]) {
    const result = parseCitationForScope(input);
    const node = hierarchyModel.authorityHierarchyNodes.get(result?.hierarchyNodeId);
    assert(result?.valid && result.impliedCfrTitle === title && node?.kind === "part" && node.number === part, `Trailing-dot CFR input must open the preferred title's part: ${input}`);
  }
  const cfrPartAlternativesHtml = extractedFunction(fallbackSource, "cfrPartAlternativesHtml", "renderHierarchyPage", {
    cfrPartMap, cfrPartsByNumber, cfrPartsByTitle, cfrSectionNumberKey,
    cfrPartHierarchyNode: hierarchyModel.cfrPartHierarchyNode,
    letteredIdentifierFamily, escapeHtml: escapeStatutoryHtml
  });
  const part274Alternatives = cfrPartAlternativesHtml(hierarchyModel.authorityHierarchyNodes.get(parseCfr("8", "274").hierarchyNodeId));
  assert(part274Alternatives.includes('data-show-cfr-citation="8 CFR Part 274a"') && !part274Alternatives.includes('data-show-cfr-citation="8 CFR Part 274"'), "CFR part alternatives must link the sibling without duplicating the current part.");
  const part50Alternatives = cfrPartAlternativesHtml(hierarchyModel.authorityHierarchyNodes.get(parseCfr("22", "50").hierarchyNodeId));
  assert(part50Alternatives.includes('data-show-cfr-citation="45 CFR Part 50"'), "Same-numbered CFR parts must offer the lower-precedence title as a clickable alternative.");
  const inferredIna212 = parseCitationForScope("212(a)");
  assert(inferredIna212?.valid && inferredIna212.type === "ina" && inferredIna212.mapping?.inaSection === "212", "A bare INA locator did not infer the INA citation system.");
  const inferredUsc1182 = parseCitationForScope("1182(a)");
  assert(inferredUsc1182?.valid && inferredUsc1182.type === "usc" && inferredUsc1182.section?.section === "1182", "A bare Title 8 U.S.C. locator did not infer the U.S.C. citation system.");
  const inferredCfr2142 = parseCitationForScope("214.2(h)(13)");
  assert(inferredCfr2142?.valid && inferredCfr2142.type === "cfr" && inferredCfr2142.record?.item?.id === "8:214.2", "A bare decimal CFR locator did not infer Title 8 CFR.");
  const inferredCfr4112 = parseCitationForScope("41.12");
  assert(inferredCfr4112?.valid && inferredCfr4112.record?.item?.id === "22:41.12", "A bare CFR section unique to Title 22 incorrectly defaulted to Title 8.");
  const inferredDuplicateCfr501 = parseCitationForScope("50.1");
  assert(inferredDuplicateCfr501?.valid && inferredDuplicateCfr501.record?.item?.id === "22:50.1", "A same-numbered CFR section did not follow the configured Title 8 then Title 22 precedence.");
  const inferredReservedCfrRange = parseCitationForScope("103.20-103.36");
  assert(inferredReservedCfrRange?.valid && inferredReservedCfrRange.type === "cfr" && inferredReservedCfrRange.record?.item?.id === "8:103.20-103.36", "A bare ranged CFR section locator did not resolve its indexed Title 8 record.");
  const cfrSectionTitleAlternativesHtml = extractedFunction(fallbackSource, "cfrSectionTitleAlternativesHtml", "renderCfr", {
    navigationTitleCase: extractedFunction(fallbackSource, "navigationTitleCase", "statuteStatus"),
    indexedCfrSection: extractedFunction(fallbackSource, "indexedCfrSection", "resolveIndexedCfrPath", { cfrSectionsByNumber, cfrSectionNumberKey }),
    cfrSectionsByNumber,
    cfrSectionNumberKey,
    escapeHtml: escapeStatutoryHtml
  });
  const cfr501Title22 = full.corpus.cfr.sections.find(section => section.id === "22:50.1");
  const cfr501Title45 = full.corpus.cfr.sections.find(section => section.id === "45:50.1");
  const duplicateCfrAlternatives = cfrSectionTitleAlternativesHtml(cfr501Title22);
  assert(duplicateCfrAlternatives.includes('class="section-family-alternatives"') && duplicateCfrAlternatives.includes("Other titles:") && duplicateCfrAlternatives.includes('data-show-cfr-citation="45 CFR 50.1"'), "A CFR section shared across titles does not reuse the compact section-alternatives presentation with a clickable peer.");
  assert(!duplicateCfrAlternatives.includes('data-show-cfr-citation="22 CFR 50.1"') && cfrSectionTitleAlternativesHtml(cfr501Title45).includes('data-show-cfr-citation="22 CFR 50.1"'), "The CFR title-alternatives list includes the current section or cannot navigate back to the preferred title.");
  assert.strictEqual(cfrSectionTitleAlternativesHtml(full.corpus.cfr.sections.find(section => section.id === "8:214.2")), "", "A unique CFR section displays a spurious other-title list.");
  const includedCfrReaderStart = fallbackSource.indexOf('data-cfr-start>', fallbackSource.indexOf("function renderCfr("));
  assert(includedCfrReaderStart >= 0 && fallbackSource.indexOf("cfrSectionTitleAlternativesHtml(section)", includedCfrReaderStart) < fallbackSource.indexOf('<div class="detail-heading-row legal-reader-heading">', includedCfrReaderStart), "Same-numbered CFR title alternatives are not rendered at the top of the included regulation reader.");
  const parseFocusedCitationInputWithCorpus = extractedFunction(fallbackSource, "parseFocusedCitationInput", "commandCitationClassifier", {
    String,
    focusedCitationSegments,
    citationListEntryLooksLegal,
    parseCitation: parseCitationForScope,
    focusedCitationRecord: result => result?.valid && result?.record ? result.record : null
  });
  const focusedCorpusEntries = parseFocusedCitationInputWithCorpus("INA203(b)(1)(A), 8 CFR 214.2(h)(1), USC1182(a)(6)(C)")?.entries || [];
  assert.strictEqual(focusedCorpusEntries.length, 3, "The real corpus parser did not produce all three focused citation entries.");
  assert(focusedCorpusEntries.every(entry => entry.result?.valid && entry.result?.record), "A flexibly formatted focused citation did not resolve through the real local parser.");
  assert.deepStrictEqual(plain(focusedCorpusEntries.map(entry => entry.result.type)), ["ina", "cfr", "usc"], "Mixed focused citations lost their individual authority modes.");
  const scopeSectionMap = new Map(hydratedSource.title8.sections.map(section => [statutoryNormPart(section.section), section]));
  const { parseSearchScope } = searchScopeParsingFunctions(fallbackSource, {
    corpus: hydratedSource,
    sectionMap: scopeSectionMap,
    normCitationPart: statutoryNormPart,
    inaTitleGroups,
    inaMappedSection,
    isHierarchyBrowse: result => Boolean(result?.valid && ["hierarchy", "hierarchy-matches"].includes(result.level)),
    authorityHierarchyNodes: hierarchyModel.authorityHierarchyNodes,
    hierarchyNodeAncestors: hierarchyParsing.hierarchyNodeAncestors,
    parseCitation: parseCitationForScope,
    knownUscCitationPaths: compactKnownUscPaths,
    componentTokens: componentTokensForParser,
    canonicalPath: path => path.map(token => `(${token})`).join(""),
    cachedCfrBlockPaths: record => require("../src/INASearch-CFR-Hierarchy").index(record).paths
  });
  const inheritedCfrParagraphRange = parseSearchScope("8 CFR 214.2(h)(1)–(3)");
  assert(inheritedCfrParagraphRange.valid, inheritedCfrParagraphRange.message);
  const inheritedCfrPaths = [...inheritedCfrParagraphRange.pathAlternativesBySection.get("8:214.2")];
  assert(inheritedCfrPaths.every(path => path[0] === "h" && ["1", "2", "3"].includes(path[1])), "An abbreviated CFR range escaped its inherited paragraph.");
  assert(inheritedCfrPaths.some(path => JSON.stringify(path) === JSON.stringify(["h", "3"])), "An abbreviated CFR range omitted its ending paragraph.");
  assert.strictEqual(parseSearchScope("237(a)(1)-(b)(2)").valid, false, "A non-existent INA237(b)(2) endpoint was accepted.");
  const inheritedInaParagraphRange = parseSearchScope("237(a)(1)-(3)");
  assert(inheritedInaParagraphRange.valid, inheritedInaParagraphRange.message);
  assert([...inheritedInaParagraphRange.pathAlternativesBySection.get("8-1227")].every(path => path[0] === "a" && ["1", "2", "3"].includes(path[1])), "An abbreviated INA range escaped its inherited subsection.");
  const wholeInaScope = parseSearchScope("INA");
  assert(!wholeInaScope.sectionIds.has("8-1252c"), "Supplemental browsing must not add non-INA provisions to INA-only search scopes.");
  assert(wholeInaScope.valid && wholeInaScope.hierarchy === "hierarchy" && wholeInaScope.sectionIds.size === 177, `Bare INA does not scope every locally mapped operative INA section exactly once (${wholeInaScope.sectionIds.size}).`);
  for (const raw of ["INA 2", "INA 20", "INA 200", "INA II", "INA Title II"]) {
    const titleScope = parseSearchScope(raw);
    assert(titleScope.valid && titleScope.hierarchy === "hierarchy" && titleScope.label === "INA Title II" && titleScope.sectionIds.size === 97, `INA Title II hierarchy scope did not resolve: ${raw} (${titleScope.sectionIds.size})`);
  }
  const inaSectionRangeScope = parseSearchScope("ina 101-215");
  assert(inaSectionRangeScope.valid && inaSectionRangeScope.range && inaSectionRangeScope.label === "INA 101–215", "The flexible INA section-range syntax did not resolve.");
  assert(inaSectionRangeScope.sectionIds.has(section1101ForCompactPaths.id) && inaSectionRangeScope.sectionIds.has(section1185ForStartup.id) && inaSectionRangeScope.sectionIds.has(section1153ForCompactPaths.id), "An INA range omitted its endpoints or an indexed intervening section.");
  assert(!inaSectionRangeScope.sectionIds.has(section1255ForCompactPaths.id), "An INA range leaked into a section beyond its ending citation.");
  const compactIna101Scope = parseSearchScope("ina101");
  assert(compactIna101Scope.valid && compactIna101Scope.label === "INA 101" && compactIna101Scope.sectionIds.has(section1101ForCompactPaths.id), "The in: field rejected compact INA syntax that the main search accepts.");
  const repeatedAuthorityRangeScope = parseSearchScope("ina101-ina212");
  assert(repeatedAuthorityRangeScope.valid && repeatedAuthorityRangeScope.label === "INA 101–212", `The in: field rejected a compact INA range with the authority repeated at both endpoints: ${JSON.stringify({ valid: repeatedAuthorityRangeScope.valid, label: repeatedAuthorityRangeScope.label, message: repeatedAuthorityRangeScope.message })}`);
  assert(repeatedAuthorityRangeScope.sectionIds.has(section1101ForCompactPaths.id) && repeatedAuthorityRangeScope.sectionIds.has(scopeSectionMap.get("1182").id), "The compact repeated-authority INA range omitted one of its endpoints.");
  for (const mainSearchCitation of [
    "INA 101", "ina101", "INA101(a)(15)(H)(i)(b)", "ina101a15hib",
    "8 U.S.C. 1101", "8usc1101", "usc1101", "U.S.C. § 1101(a)",
    "8 CFR 214.2", "8cfr214.2", "8 CFR 214.2(h)(13)",
    "22 CFR 41", "22cfr41", "22 CFR Part 41"
  ]) {
    const mainSearchResult = parseCitationForScope(mainSearchCitation);
    assert(mainSearchResult?.valid && !mainSearchResult.external, `Main-search parity fixture is not a valid local citation: ${mainSearchCitation}`);
    assert(parseSearchScope(mainSearchCitation).valid, `The in: field rejected main-search citation syntax: ${mainSearchCitation}`);
  }
  const compactRunInScope = parseSearchScope("ina245c2");
  assert(compactRunInScope.valid && compactRunInScope.sectionIds.has(section1255ForCompactPaths.id), "A compact run-in citation was not accepted as a search scope.");
  assert.deepStrictEqual(plain(compactRunInScope.pathsBySection.get(section1255ForCompactPaths.id)), ["c", "2"], "The run-in citation scope lost its exact statutory path.");
  const cfrParagraphScope = parseSearchScope("8 CFR 214.2(h)(13)");
  assert(cfrParagraphScope.valid && cfrParagraphScope.sectionIds.has("8:214.2") && JSON.stringify(cfrParagraphScope.pathsBySection.get("8:214.2")) === JSON.stringify(["h", "13"]), "A CFR paragraph citation was not accepted as an exact scope.");
  const cfrPartScope = parseSearchScope("22 CFR 62");
  assert(cfrPartScope.valid && cfrPartScope.sectionIds.size === 43, "A CFR part citation did not scope all locally indexed sections and appendices in that part.");
  assert([...cfrPartScope.sectionIds].some(id => id.startsWith("22:62:appendix:")), "A CFR part scope omitted its appendices.");
  const cfrSectionRangeScope = parseSearchScope("22 CFR 41.11 - 41.12");
  assert(cfrSectionRangeScope.valid && cfrSectionRangeScope.sectionIds.has("22:41.11") && cfrSectionRangeScope.sectionIds.has("22:41.12"), "A CFR section range with flexible spaces did not resolve both endpoints.");
  assert.strictEqual(parseSearchScope("INA 215-101").valid, false, "A reversed citation range was silently accepted.");
  assert.strictEqual(parseSearchScope("INA 101-8 CFR 214.2").valid, false, "A mixed-authority citation range was silently accepted.");
  const ambiguityShellClasses = new Set();
  const ambiguityShell = { classList: { toggle: (name, active) => active ? ambiguityShellClasses.add(name) : ambiguityShellClasses.delete(name) } };
  const ambiguityElements = {
    search: { value: "INA101a15oiii", closest: () => ambiguityShell, scrollLeft: 0 },
    searchInputMirror: { textContent: "", innerHTML: "", scrollLeft: 0 },
    citationAmbiguity: { hidden: true },
    citationAmbiguityCommon: { textContent: "" },
    citationAmbiguityOptions: { innerHTML: "" }
  };
  const renderCitationAmbiguity = extractedFunction(fallbackSource, "renderCitationAmbiguity", "renderCitationFeedback", { els: ambiguityElements, canonicalPath: statutoryCanonicalPath, citationAmbiguityRange: compactPathApi.citationAmbiguityRange, citationWithStatuteInterpretation: compactPathApi.citationWithStatuteInterpretation, escapeHtml: escapeStatutoryHtml, Boolean });
  renderCitationAmbiguity({ type: "ina", ambiguity: lowercaseRomanAmbiguity.ambiguity });
  assert(ambiguityShellClasses.has("has-citation-ambiguity") && !ambiguityElements.citationAmbiguity.hidden, "Ambiguous citation styling and choices were not activated.");
  assert.strictEqual((ambiguityElements.searchInputMirror.innerHTML.match(/<mark>i<\/mark>/g) || []).length, 3, "The ambiguous lowercase i sequence is not highlighted yellow in the search bar.");
  assert.strictEqual(ambiguityElements.citationAmbiguityCommon.textContent, "INA 101(a)(15)(O)", "The ambiguity panel does not list the common citation prefix once.");
  assert.deepStrictEqual(ambiguityElements.citationAmbiguityOptions.innerHTML.match(/<span>[^<]+<\/span>/g), ["<span>(iii)</span>", "<span>(ii)(I)</span>"], "The ambiguity buttons do not show only the distinct citation suffixes.");
  assert.strictEqual((ambiguityElements.citationAmbiguityOptions.innerHTML.match(/>Current<\/span>/g) || []).length, 1, "The ambiguity panel does not mark exactly one interpretation as Current.");
  assert(ambiguityElements.citationAmbiguityOptions.innerHTML.includes('aria-current="true" aria-label="INA 101(a)(15)(O)(iii)"><span>(iii)</span><span class="citation-ambiguity-option-current">Current</span>'), "The selected ambiguity button does not place the compact Current label beneath its distinct suffix.");
  assert(ambiguityElements.citationAmbiguityOptions.innerHTML.includes('data-citation-interpretation="INA101a15oiiI"'), "The alternate interpretation does not preserve the user's compact citation format.");
  assert(!ambiguityElements.citationAmbiguityOptions.innerHTML.includes('data-citation-interpretation="INA 101('), "An ambiguity choice still rewrites the typed citation with canonical spacing or parentheses.");
  ambiguityElements.search.value = "INA212a3bivii";
  renderCitationAmbiguity({ type: "ina", ambiguity: terrorismRomanAmbiguity.ambiguity });
  assert(ambiguityElements.citationAmbiguityOptions.innerHTML.includes('data-citation-interpretation="INA212a3biVII"'), "The INA 212(a)(3)(B)(i)(VII) ambiguity button does not write a uniquely resolvable compact citation back to search.");
  ambiguityElements.search.value = "INA101z99Q11";
  renderCitationAmbiguity({ type: "ina", ambiguity: decimalRomanAmbiguity.ambiguity });
  assert.strictEqual((ambiguityElements.searchInputMirror.innerHTML.match(/<mark>1<\/mark>/g) || []).length, 2, "Only the ambiguous decimal suffix is not highlighted in the search bar.");
  assert(!ambiguityElements.searchInputMirror.innerHTML.includes("<mark>101</mark>") && !ambiguityElements.searchInputMirror.innerHTML.includes("<mark>99</mark>"), "Unambiguous section or paragraph digits were highlighted as part of a decimal ambiguity.");
  assert(ambiguityElements.citationAmbiguityOptions.innerHTML.includes('data-citation-interpretation="INA101z99Qxi"') && ambiguityElements.citationAmbiguityOptions.innerHTML.includes('data-citation-interpretation="INA101z99QiI"'), "Decimal ambiguity buttons do not contain exact compact Roman interpretations.");
  assert(fallbackSource.includes('<span class="citation-ambiguity-intro">This citation has more than one valid interpretation.</span>'), "The ambiguity window no longer identifies why the choices are shown.");
  assert(!fallbackSource.includes("The largest valid clause is selected unless you choose another."), "The ambiguity window still explains the default selection instead of labeling it Current.");
  const searchFieldStart = fallbackSource.indexOf('<div class="search-field-shell">');
  const searchFieldEnd = fallbackSource.indexOf('</div>\n      </div>', searchFieldStart);
  const searchFieldMarkup = fallbackSource.slice(searchFieldStart, searchFieldEnd);
  assert(searchFieldMarkup.indexOf('id="searchInput"') < searchFieldMarkup.indexOf('id="citationEquivalent"'), "The crosswalk citation is not inside the main search field after the typed citation.");
  assert(searchFieldMarkup.indexOf('id="citationEquivalentIna"') < searchFieldMarkup.indexOf('class="citation-equivalent-arrow"') && searchFieldMarkup.indexOf('class="citation-equivalent-arrow"') < searchFieldMarkup.indexOf('id="citationEquivalentUsc"'), "The search crosswalk does not keep INA on the left and U.S.C. on the right.");
  assert((searchFieldMarkup.match(/class="citation-equivalent-copy"[^>]*aria-hidden="true"/g) || []).length === 2, "The search crosswalk does not provide one symbol-only copy affordance per citation.");
  assert(/<button class="citation-equivalent-side citation-equivalent-side-ina"[\s\S]*?<\/button>/.test(searchFieldMarkup) && /<button class="citation-equivalent-side citation-equivalent-side-usc"[\s\S]*?<\/button>/.test(searchFieldMarkup), "Each complete crosswalk citation is not one copy button.");
  assert(fallbackSource.includes('event.target.closest("[data-copy-citation]")') && !fallbackSource.includes('event.target.closest("[data-citation-query]")'), "The search crosswalk still changes the search instead of copying from its full button surface.");
  assert(!fallbackSource.includes("[data-focused-citation-query]") && fallbackSource.includes('class="focused-pane-citation-pair" type="button" data-focused-copy-citation='), "Focused-pane citation equivalents still replace the pane query instead of copying.");
  const citationCrosswalkSource = fallbackSource.match(/function citationCrosswalk\(result\) \{[\s\S]*?\n    \}/)?.[0];
  assert(citationCrosswalkSource, "Could not extract citationCrosswalk from the application source.");
  const citationCrosswalk = vm.runInNewContext(`(${citationCrosswalkSource})`, {
    equivalentCitation: result => result.type === "ina"
      ? { system: "usc", label: "8 U.S.C. 1153(b)", query: "8 U.S.C. 1153(b)" }
      : { system: "ina", label: "INA 203(b)", query: "INA 203(b)" }
  });
  assert.deepStrictEqual(plain(citationCrosswalk({ type: "ina", label: "INA 203(b)" })), {
    ina: { system: "ina", label: "INA 203(b)", query: "INA 203(b)" },
    usc: { system: "usc", label: "8 U.S.C. 1153(b)", query: "8 U.S.C. 1153(b)" }
  }, "An INA query does not render the fixed INA/U.S.C. crosswalk order.");
  assert.deepStrictEqual(plain(citationCrosswalk({ type: "usc", label: "8 U.S.C. 1153(b)" })), {
    ina: { system: "ina", label: "INA 203(b)", query: "INA 203(b)" },
    usc: { system: "usc", label: "8 U.S.C. 1153(b)", query: "8 U.S.C. 1153(b)" }
  }, "A U.S.C. query does not render the fixed INA/U.S.C. crosswalk order.");
  const renderedCrosswalkShellClasses = new Set(["citation-crosswalk-below"]);
  const renderedCrosswalkShell = { classList: { remove: name => renderedCrosswalkShellClasses.delete(name) } };
  const crosswalkButton = () => ({ textContent: "", innerHTML: "", dataset: {}, setAttribute(name, value) { this[name] = value; } });
  const renderedCrosswalkElements = {
    search: { closest: () => renderedCrosswalkShell },
    citationEquivalent: { hidden: true, classList: testClassList(), setAttribute(name, value) { this[name] = value; } },
    citationEquivalentIna: crosswalkButton(),
    citationEquivalentInaLabel: crosswalkButton(),
    citationEquivalentInaCopy: crosswalkButton(),
    citationEquivalentUsc: crosswalkButton(),
    citationEquivalentUscLabel: crosswalkButton(),
    citationEquivalentUscCopy: crosswalkButton()
  };
  const renderCitationEquivalent = extractedFunction(fallbackSource, "renderCitationEquivalent", "isSingleLegalResult", {
    citationCrosswalk: result => result?.mapped ? ({
      ina: { system: "ina", label: "INA 203(b)", query: "INA 203(b)" },
      usc: { system: "usc", label: "8 U.S.C. 1153(b)", query: "8 U.S.C. 1153(b)" }
    }) : null,
    focusedCitationRecord: result => result?.valid && !result.level ? result.record : null,
    els: renderedCrosswalkElements,
    escapeHtml: escapeStatutoryHtml,
    requestAnimationFrame: () => {},
    positionCitationEquivalent: () => {}
  });
  renderCitationEquivalent({ type: "usc", mapped: true });
  assert(!renderedCrosswalkElements.citationEquivalent.hidden && renderedCrosswalkElements.citationEquivalentInaLabel.innerHTML.includes("INA 203(b)") && renderedCrosswalkElements.citationEquivalentUscLabel.innerHTML.includes("8 U.S.C. 1153(b)"), "The rendered search crosswalk does not show both citation systems.");
  assert(renderedCrosswalkElements.citationEquivalentIna.dataset.copyCitation === "INA 203(b)" && renderedCrosswalkElements.citationEquivalentUsc.dataset.copyCitation === "8 U.S.C. 1153(b)", "The complete rendered crosswalk buttons do not carry their copy citations.");
  for (const [type, label, system] of [["usc", "8 U.S.C. 1252c(a)(1)", "U.S.C."], ["usc", "8 U.S.C. 1641", "U.S.C."], ["cfr", "8 CFR 214.2(h)", "CFR"]]) {
    renderCitationEquivalent({ type, valid: true, label, record: { kind: type } });
    assert(!renderedCrosswalkElements.citationEquivalent.hidden && renderedCrosswalkElements.citationEquivalent.classList.contains("single-citation"));
    assert.strictEqual(renderedCrosswalkElements.citationEquivalentIna.dataset.copyCitation, label, "Single citations must copy the complete canonical citation, including the paragraph path.");
    assert.strictEqual(renderedCrosswalkElements.citationEquivalentIna.dataset.copySystem, system);
    assert.strictEqual(renderedCrosswalkElements.citationEquivalent["aria-label"], `${system} citation`);
    assert.strictEqual(renderedCrosswalkElements.citationEquivalentUsc.dataset.copyCitation, undefined, "A hidden crosswalk button retained a stale citation.");
  }
  renderCitationEquivalent({ type: "usc", valid: false });
  assert(renderedCrosswalkElements.citationEquivalent.hidden && !renderedCrosswalkElements.citationEquivalentIna.dataset.copyCitation);
  renderCitationEquivalent({ type: "usc", valid: true, level: "hierarchy", record: { kind: "usc" } });
  assert(renderedCrosswalkElements.citationEquivalent.hidden, "An index must not expose a section citation copy button.");
  renderCitationEquivalent({ type: "usc", mapped: true });
  assert(!renderedCrosswalkElements.citationEquivalent.classList.contains("single-citation") && renderedCrosswalkElements.citationEquivalentUsc.dataset.copyCitation === "8 U.S.C. 1153(b)", "Returning to an INA-mapped section must restore both citation buttons.");
  assert(fallbackSource.includes("measureText(els.search.value)") && fallbackSource.includes("positionCitationEquivalent"), "The inline crosswalk citation does not track the typed citation width.");
  const positionCrosswalkSource = fallbackSource.slice(fallbackSource.indexOf("function positionCitationEquivalent"), fallbackSource.indexOf("function renderCitationAmbiguity", fallbackSource.indexOf("function positionCitationEquivalent")));
  assert(positionCrosswalkSource.includes('classList.add("citation-labels-collapsed")') && !positionCrosswalkSource.includes('classList.add("citation-crosswalk-below")') && !fallbackSource.includes(".search-field-shell.citation-crosswalk-below"), "The two-sided crosswalk does not collapse its labels in place when horizontal space runs out.");
  const glossaryReferenceLabels = extractedFunction(fallbackSource, "glossaryReferenceLabels", "glossaryInlineLinks", { normalize: searchNormalize, Map, String });
  const glossaryAllowedHosts = new Set(full.corpus.approvedDomains);
  const glossarySafeUrl = value => {
    try { const parsed = new URL(value); return parsed.protocol === "https:" && glossaryAllowedHosts.has(parsed.hostname) ? parsed.href : ""; }
    catch { return ""; }
  };
  const glossaryInlineLinks = extractedFunction(fallbackSource, "glossaryInlineLinks", "renderDefinitionInlineText", { corpus: full.corpus, glossaryReferenceLabels, normalize: searchNormalize, safeUrl: glossarySafeUrl, searchTextMatch, String });
  const renderDefinitionInlineText = extractedFunction(fallbackSource, "renderDefinitionInlineText", "definitionReferenceSlice", { escapeHtml: escapeStatutoryHtml, glossaryInlineLinks, String });
  const glossaryDefinition = term => full.corpus.definitions.entries.find(entry => entry.sourceFamily === "uscis-glossary" && entry.term === term);
  const glossaryDefinitionUrls = full.corpus.definitions.entries
    .filter(entry => entry.sourceFamily === "uscis-glossary")
    .map(entry => ({ entry, url: new URL(entry.url) }));
  assert(glossaryDefinitionUrls.every(({ entry, url }) => url.origin === "https://www.uscis.gov" && decodeURIComponent(url.hash.replace(/^#:~:text=/, "")) === entry.term), "A USCIS Glossary source link does not target its exact term.");
  const disasterReliefHtml = renderDefinitionInlineText(glossaryDefinition("Disaster relief"));
  const aNumberHtml = renderDefinitionInlineText(glossaryDefinition("A-Number/Alien Registration Number/Alien Number (A-Number or A#)"));
  const arrivalRecordHtml = renderDefinitionInlineText(glossaryDefinition("Arrival-Departure Record (Form I-94/I-94A)"));
  assert(disasterReliefHtml.includes('data-definition-reference="Special Situations"'), "Disaster relief does not link to the Special Situations definition.");
  assert(aNumberHtml.includes('data-definition-reference="USCIS Number"'), "The A-Number definition does not link to the USCIS Number definition.");
  assert(arrivalRecordHtml.includes('href="https://uscis.gov/i-94information"'), "The Arrival-Departure Record definition does not link its embedded USCIS URL.");
  const numberHtml = renderDefinitionInlineText(glossaryDefinition("Number"));
  assert(numberHtml.includes('A-Number/Alien Registration Number/Alien Number (A-Number or A#)</button>'), "Trailing punctuation was left outside a glossary cross-reference link.");
  const glossaryExternalLinks = full.corpus.definitions.entries.flatMap(entry => glossaryInlineLinks(entry).filter(link => link.kind === "external"));
  assert.strictEqual(glossaryExternalLinks.length, 5, "Not every embedded government URL in the USCIS Glossary is clickable.");
  assert(glossaryExternalLinks.some(link => link.href === "https://www.irs.gov/"), "The embedded IRS URL is not clickable.");
  assert(glossaryExternalLinks.some(link => new URL(link.href).hostname === "justice.gov"), "The embedded Justice Department URLs are not clickable.");
  const glossaryDefinitionLinks = full.corpus.definitions.entries.flatMap(entry => glossaryInlineLinks(entry).filter(link => link.kind === "definition"));
  assert.strictEqual(glossaryDefinitionLinks.length, 23, "The glossary-wide cross-reference linker missed expected See references.");
  const definitionScopesById = new Map(full.corpus.definitions.scopes.map(scope => [scope.id, scope]));
  const definitionEntrySafeUrl = value => {
    try { const parsed = new URL(value); return parsed.protocol === "https:" && glossaryAllowedHosts.has(parsed.hostname) ? parsed.href : ""; }
    catch { return ""; }
  };
  const definitionReferenceSlice = extractedFunction(fallbackSource, "definitionReferenceSlice", "renderDefinitionLegalBody", {});
  const definitionSourceNode = (section, path) => {
    let nodes = section?.body || [];
    let node = null;
    for (const part of path || []) {
      node = nodes.find(candidate => String(candidate.label) === String(part));
      if (!node) return null;
      nodes = node.children || [];
    }
    return node;
  };
  const renderDefinitionLegalBody = extractedFunction(fallbackSource, "renderDefinitionLegalBody", "renderDefinitionEntry", {
    String,
    Number,
    corpus: full.corpus,
    statuteNodeAtPath: definitionSourceNode,
    statuteStatusWarning,
    definitionReferenceSlice,
    formatStatutoryRunInText: value => escapeStatutoryHtml(value),
    renderStatutoryNode: child => `<span data-definition-child="${escapeStatutoryHtml(child.label)}">${escapeStatutoryHtml(child.text)}</span>`
  });
  const renderDefinitionEntry = extractedFunction(fallbackSource, "renderDefinitionEntry", "renderDefinitions", {
    definitionScope: entry => definitionScopesById.get(entry.scopeId),
    definitionApplicabilityMatches: () => true,
    safeUrl: definitionEntrySafeUrl,
    escapeHtml: escapeStatutoryHtml,
    renderDefinitionInlineText: entry => escapeStatutoryHtml(entry.text),
    renderDefinitionLegalBody,
    officialTextFragment: (url, path) => `${url}#substructure-location_${path.join("_")}`
  });
  const accommodationEntryHtml = renderDefinitionEntry(glossaryDefinition("Accommodation"));
  assert(accommodationEntryHtml.includes('<a class="definition-citation" href="https://www.uscis.gov/tools/glossary#:~:text=Accommodation"'), "The USCIS Glossary source label is not linked to the selected definition.");
  assert(accommodationEntryHtml.includes("<dt>Applies in</dt>") && accommodationEntryHtml.includes("<dt>Source context</dt>") && !accommodationEntryHtml.includes("<dt>Defined at</dt>") && !accommodationEntryHtml.includes("<dt>Source scope</dt>"), "A glossary definition does not display only its useful applicability and context metadata.");
  assert(accommodationEntryHtml.includes('<details class="definition-scope-details"><summary>Definition details</summary>') && !accommodationEntryHtml.includes('<details class="definition-scope-details" open'), "Glossary metadata is not collapsed by default.");
  assert(!accommodationEntryHtml.includes("Open official source") && !accommodationEntryHtml.includes("definition-actions"), "A glossary definition still renders a separate source-action row.");
  const cfrDefinitionEntry = full.corpus.definitions.entries.find(entry => entry.sourceFamily === "cfr");
  const cfrDefinitionEntryHtml = renderDefinitionEntry(cfrDefinitionEntry);
  assert(cfrDefinitionEntryHtml.includes(`<button class="definition-citation" type="button" data-show-cfr-citation="${cfrDefinitionEntry.citation}"`), "The CFR definition citation does not navigate to its local INASearch text.");
  assert(cfrDefinitionEntryHtml.includes('<a class="definition-official-link" href="https://www.ecfr.gov/') && cfrDefinitionEntryHtml.includes('title="Open on eCFR.gov"'), "The CFR definition citation has no adjacent official-source control.");
  assert(cfrDefinitionEntryHtml.includes("<dt>Defined at</dt>") && cfrDefinitionEntryHtml.includes("<dt>Applies in</dt>") && cfrDefinitionEntryHtml.includes("<dt>Source scope</dt>"), "A legal definition lost its scope metadata.");
  assert(cfrDefinitionEntryHtml.includes('<details class="definition-scope-details"><summary>Definition details</summary>') && !cfrDefinitionEntryHtml.includes('<details class="definition-scope-details" open'), "Legal-definition metadata is not collapsed by default.");
  assert(!cfrDefinitionEntryHtml.includes("View citation in INASearch") && !cfrDefinitionEntryHtml.includes("definition-actions"), "The redundant legal-definition action row remains.");
  const inaDefinitionEntry = full.corpus.definitions.entries.find(entry => entry.sourceFamily === "ina" && entry.path?.length);
  const inaDefinitionEntryHtml = renderDefinitionEntry(inaDefinitionEntry);
  assert(inaDefinitionEntryHtml.includes(`<button class="definition-citation" type="button" data-show-citation="${inaDefinitionEntry.citation}"`), "The INA definition citation does not navigate to its local INASearch text.");
  assert(inaDefinitionEntryHtml.includes('<a class="definition-official-link" href="https://uscode.house.gov/') && inaDefinitionEntryHtml.includes("#substructure-location_"), "The INA definition has no adjacent House.gov control targeting its statutory unit.");
  assert(renderDefinitionEntry(full.corpus.definitions.entries.find(entry => entry.sectionId === "8-1252b")).includes("Repealed—not current law."), "Historical definitions lost their repeal warning.");
  const childDefinitionEntry = definitionsFor("child").find(entry => entry.citation === "INA 101(b)(1)");
  const childDefinitionHtml = renderDefinitionEntry(childDefinitionEntry);
  assert(childDefinitionHtml.includes('data-definition-child="A"') && childDefinitionHtml.includes('data-definition-child="G"'), "The INA 101(b)(1) child definition still omits its seven defining subparagraphs.");
  const asylumOfficerEntry = definitionsFor("asylum officer").find(entry => entry.citation === "INA 235(b)(1)(E)");
  const asylumOfficerHtml = renderDefinitionEntry(asylumOfficerEntry);
  assert(asylumOfficerHtml.includes('data-definition-child="i"') && asylumOfficerHtml.includes('data-definition-child="ii"'), "The asylum-officer definition still omits its two defining clauses.");
  const aggravatedFelonyEntry = definitionsFor("aggravated felony").find(entry => entry.citation === "INA 101(a)(43)");
  const aggravatedFelonyHtml = renderDefinitionEntry(aggravatedFelonyEntry);
  assert(aggravatedFelonyHtml.indexOf("means—") < aggravatedFelonyHtml.indexOf('data-definition-child="A"') && aggravatedFelonyHtml.indexOf('data-definition-child="U"') < aggravatedFelonyHtml.indexOf("The term applies to an offense"), "A definition with trailing statutory text is rendered out of source order.");
  const previewDetail = { innerHTML: "" };
  const renderDefinitionPreview = extractedFunction(fallbackSource, "renderDefinitionPreview", "statuteNodeAtPath", {
    els: { detail: previewDetail },
    definitionScope: entry => definitionScopesById.get(entry.scopeId),
    renderDefinitionLegalBody,
    escapeHtml: escapeStatutoryHtml,
    openButton: () => "",
    truncate: value => String(value)
  });
  renderDefinitionPreview(asylumOfficerEntry);
  assert(previewDetail.innerHTML.includes('data-definition-child="i"') && previewDetail.innerHTML.includes('data-definition-child="ii"'), "The search-result definition preview still truncates structural definitions at the chapeau.");
  let openedDefinitionReference = "";
  const focusedDefinitionReferences = [];
  const scrolledDefinitionReferences = [];
  const definitionReferenceGroup = {
    focus: options => focusedDefinitionReferences.push(options),
    scrollIntoView: options => scrolledDefinitionReferences.push(options)
  };
  const openDefinitionReference = extractedFunction(fallbackSource, "openDefinitionReference", "buildIndex", {
    openDefinitions: query => { openedDefinitionReference = query; },
    requestAnimationFrame: callback => callback(),
    $: () => definitionReferenceGroup,
    els: { definitionList: {} }
  });
  openDefinitionReference("Special Situations");
  assert.strictEqual(openedDefinitionReference, "Special Situations", "A glossary cross-reference did not filter to its target definition.");
  assert.deepStrictEqual(plain(focusedDefinitionReferences.pop()), { preventScroll: true }, "A glossary cross-reference did not focus its target definition.");
  assert.deepStrictEqual(plain(scrolledDefinitionReferences.pop()), { behavior: "smooth", block: "start" }, "A glossary cross-reference did not scroll to its target definition.");
  const statuteSearchTarget = extractedFunction(fallbackSource, "statuteSearchTarget", "statuteSectionAlternativesHtml", { normalize: searchNormalize, searchTextMatch });
  const searchSection = {
    section: "9999",
    heading: "Search Heading",
    preamble: "A short preamble notice.",
    body: [{ label: "a", heading: "General rule", text: "Alpha applies.", children: [{ label: "1", heading: "Focused relief", text: "A special-situations provision allows expedited treatment.", children: [] }] }]
  };
  const exactStatuteSearchTarget = plain(statuteSearchTarget(searchSection, "special situation"));
  assert.strictEqual(exactStatuteSearchTarget.kind, "node-text", "A U.S. Code phrase match did not resolve to its paragraph text.");
  assert.deepStrictEqual(exactStatuteSearchTarget.path, ["a", "1"], "A nested U.S. Code phrase match resolved to the wrong statutory path.");
  assert.strictEqual(searchNormalize(searchSection.body[0].children[0].text.slice(exactStatuteSearchTarget.match.start, exactStatuteSearchTarget.match.end)), "special situation", "Normalized U.S. Code matching lost the original text offsets.");
  assert.strictEqual(statuteSearchTarget(searchSection, "preamble notice").kind, "preamble", "A U.S. Code preamble match did not resolve to the preamble.");
  assert.strictEqual(statuteSearchTarget(searchSection, "search heading").kind, "heading", "A U.S. Code heading match did not resolve to the section heading.");
  assert.deepStrictEqual(plain(statuteSearchTarget(searchSection, "alpha expedited").path), ["a"], "A distributed term match did not choose the first best statutory location.");
  assert.strictEqual(statuteSearchTarget(searchSection, "absent phrase"), null, "An unmatched query produced a U.S. Code scroll target.");
  const renderSearchHighlightedText = extractedFunction(fallbackSource, "renderSearchHighlightedText", "houseFootnoteReferenceHtml", { escapeHtml: escapeStatutoryHtml, Math, Number, String });
  assert.strictEqual(renderSearchHighlightedText("A <special> situation", { start: 3, end: 11 }), 'A &lt;<mark class="statute-search-match" data-statute-search-match>special&gt;</mark> situation', "The U.S. Code search highlight did not preserve safe text offsets.");
  const legalDefinitionEntriesForAnnotation = full.corpus.definitions.entries.filter(entry => entry.sourceCategory === "law" && ["ina", "cfr"].includes(entry.sourceFamily));
  const legalDefinitionEntriesByIdForAnnotation = new Map(legalDefinitionEntriesForAnnotation.map(entry => [entry.id, entry]));
  const legalDefinitionScopesByIdForAnnotation = new Map(full.corpus.definitions.scopes.map(scope => [scope.id, scope]));
  const definitionTargetApplies = extractedFunction(fallbackSource, "definitionTargetApplies", "legalDefinitionApplies", { normCitationPart: statutoryNormPart, String });
  const legalDefinitionApplies = extractedFunction(fallbackSource, "legalDefinitionApplies", "definitionContextKey", { legalDefinitionScopesById: legalDefinitionScopesByIdForAnnotation, definitionTargetApplies });
  const definitionContextKey = extractedFunction(fallbackSource, "definitionContextKey", "definitionApplicabilitySpecificity", {});
  const definitionApplicabilitySpecificity = extractedFunction(fallbackSource, "definitionApplicabilitySpecificity", "supplementalDefinitionEntry", { legalDefinitionScopesById: legalDefinitionScopesByIdForAnnotation, Math });
  const supplementalDefinitionEntry = extractedFunction(fallbackSource, "supplementalDefinitionEntry", "preferredApplicableDefinitionEntries", { Math, String });
  const preferredApplicableDefinitionEntries = extractedFunction(fallbackSource, "preferredApplicableDefinitionEntries", "applicableDefinitionAliases", { definitionApplicabilitySpecificity, supplementalDefinitionEntry, Math });
  const applicableDefinitionAliases = extractedFunction(fallbackSource, "applicableDefinitionAliases", "scopedDefinitionMatches", {
    applicableDefinitionAliasesCache: new Map(), legalDefinitionEntries: legalDefinitionEntriesForAnnotation,
    legalDefinitionApplies, definitionContextKey, preferredApplicableDefinitionEntries, Map, String
  });
  const scopedDefinitionMatches = extractedFunction(fallbackSource, "scopedDefinitionMatches", "renderScopedDefinitionAnnotatedText", { applicableDefinitionAliases, Math, Number, String, Map, Boolean });
  const renderScopedDefinitionAnnotatedText = extractedFunction(fallbackSource, "renderScopedDefinitionAnnotatedText", "definitionFiltersForKind", {
    scopedDefinitionMatches, renderSearchHighlightedText, escapeHtml: escapeStatutoryHtml,
    legalDefinitionEntriesById: legalDefinitionEntriesByIdForAnnotation,
    legalDefinitionScopesById: legalDefinitionScopesByIdForAnnotation,
    definedTermHighlightingEnabled: () => true,
    Math, Number, String, JSON
  });
  const childFamilyDefinition = legalDefinitionEntriesForAnnotation.find(entry => entry.term.toLowerCase() === "child" && entry.citation === "INA 101(b)(1)");
  const childNationalityDefinition = legalDefinitionEntriesForAnnotation.find(entry => entry.term.toLowerCase() === "child" && entry.citation === "INA 101(c)(1)");
  const familyContext = { kind: "ina", inaSection: "203", subchapter: "II", path: ["a"] };
  const nationalityContext = { kind: "ina", inaSection: "301", subchapter: "III", path: ["a"] };
  assert(legalDefinitionApplies(childFamilyDefinition, familyContext) && !legalDefinitionApplies(childNationalityDefinition, familyContext), "The nationality definition of child leaked into INA subchapter II.");
  assert(!legalDefinitionApplies(childFamilyDefinition, nationalityContext) && legalDefinitionApplies(childNationalityDefinition, nationalityContext), "The family-law definition of child leaked into INA subchapter III.");
  const nationalityChildMatches = plain(scopedDefinitionMatches("A child, but not childhood, is referenced.", nationalityContext));
  assert.deepStrictEqual(nationalityChildMatches, [{ start: 2, end: 7, entryIds: [childNationalityDefinition.id] }], "Scoped term matching confused the two child definitions or matched inside a larger word.");
  const parentDefinitions = legalDefinitionEntriesForAnnotation.filter(entry => entry.term.toLowerCase() === "parent" && entry.citation === "INA 101(b)(2)");
  const specialParentContext = { kind: "ina", inaSection: "101", subchapter: "I", path: ["b", "1", "F"] };
  const ordinaryParentContext = { kind: "ina", inaSection: "101", subchapter: "I", path: ["b", "1", "A"] };
  assert.strictEqual(parentDefinitions.filter(entry => legalDefinitionApplies(entry, specialParentContext)).length, 2, "The supplemental parent definition is not paired with the general definition in its exact special scope.");
  assert.strictEqual(parentDefinitions.filter(entry => legalDefinitionApplies(entry, ordinaryParentContext)).length, 1, "The supplemental parent definition leaked beyond INA 101(b)(1)(F) and (G)(i).");
  assert.strictEqual(scopedDefinitionMatches("the parent", specialParentContext)[0].entryIds.length, 2, "The scoped preview dropped the general parent definition needed by its narrow supplement.");
  const ina215Context = { kind: "ina", inaSection: "215", subchapter: "II", path: ["c"] };
  const scopedPersonEntries = scopedDefinitionMatches("A person may apply.", ina215Context)[0].entryIds.map(id => legalDefinitionEntriesByIdForAnnotation.get(id));
  assert.deepStrictEqual(plain(scopedPersonEntries.map(entry => entry.citation)), ["INA 215(c)"], "A section-specific replacement definition of person was confused with the broader subchapter definition.");
  const scopedUnitedStatesEntries = scopedDefinitionMatches("the United States", ina215Context)[0].entryIds.map(id => legalDefinitionEntriesByIdForAnnotation.get(id));
  assert.deepStrictEqual(plain(scopedUnitedStatesEntries.map(entry => entry.citation)), ["INA 101(a)(38)", "INA 215(c)"], "A section-specific supplemental definition did not retain the underlying general definition it modifies.");
  assert(legalDefinitionApplies(substantialDefinition, { kind: "ina", inaSection: "101", subchapter: "I", path: ["a", "15", "E", "ii"] }), "The treaty-trader substantial definition is absent inside its target path.");
  assert(!legalDefinitionApplies(substantialDefinition, { kind: "ina", inaSection: "101", subchapter: "I", path: ["a", "15", "H"] }), "The treaty-trader substantial definition leaked into another classification.");
  const cfrActDefinition = legalDefinitionEntriesForAnnotation.find(entry => entry.sourceFamily === "cfr" && entry.term === "Act or INA");
  assert(legalDefinitionApplies(cfrActDefinition, { kind: "cfr", title: "8", chapter: "I", path: [] }), "An 8 CFR 1.2 definition is absent within 8 CFR Chapter I.");
  assert(!legalDefinitionApplies(cfrActDefinition, { kind: "cfr", title: "8", chapter: "V", path: [] }) && !legalDefinitionApplies(cfrActDefinition, { kind: "cfr", title: "22", chapter: "I", path: [] }), "An 8 CFR 1.2 definition leaked into another CFR chapter or title.");
  const scopedChildHtml = renderScopedDefinitionAnnotatedText("That child qualifies.", null, 0, undefined, nationalityContext);
  assert(scopedChildHtml.includes('class="scoped-defined-term"') && scopedChildHtml.includes(childNationalityDefinition.id) && !scopedChildHtml.includes(childFamilyDefinition.id), "Rendered definition annotation does not carry only the applicable definition record.");
  assert(!scopedChildHtml.includes(" title="), "A defined-term trigger still shows a redundant browser tooltip over its substantive hover card.");
  const renderDefinedTermsDisabled = extractedFunction(fallbackSource, "renderScopedDefinitionAnnotatedText", "definitionFiltersForKind", {
    scopedDefinitionMatches, renderSearchHighlightedText, escapeHtml: escapeStatutoryHtml,
    definedTermHighlightingEnabled: () => false,
    Math, Number, String, JSON
  });
  assert(!renderDefinedTermsDisabled("That child qualifies.", null, 0, undefined, nationalityContext).includes('class="scoped-defined-term"'), "Defined terms were highlighted while the experimental setting was disabled.");
  assert(!/href=|data-show-citation|data-definition-reference/.test(scopedChildHtml), "Clicking an annotated term can navigate directly instead of only opening its scoped preview.");
  assert(fallbackSource.includes('openDefinitionReference(query)') && fallbackSource.includes('id="scopedDefinitionPopoverJump"'), "The hover pane lacks its explicit Definitions-page jump control.");
  const houseFootnoteReferenceId = extractedFunction(fallbackSource, "houseFootnoteReferenceId", "statuteStatusWarning", { encodeURIComponent });
  const superscriptNumber = extractedFunction(fallbackSource, "superscriptNumber", "textWithHouseFootnoteMarkers", { String });
  const houseFootnoteReferenceHtml = extractedFunction(fallbackSource, "houseFootnoteReferenceHtml", "coordinatedInaListHtml", { escapeHtml: escapeStatutoryHtml, houseFootnoteReferenceId, superscriptNumber, String });
  const legalReferenceCitation = extractedFunction(fallbackSource, "legalReferenceCitation", "statutoryReferenceCrosswalk", { canonicalPath: statutoryCanonicalPath, String });
  const citationPreferenceProfile = { preferences: { statutoryLinkCitationSystem: "usc", highlightInaCitationLinks: false } };
  const citationPreferenceState = { statuteHierarchyAuthority: "ina" };
  const statutoryLinksUseIna = extractedFunction(fallbackSource, "statutoryLinksUseIna", "coordinatedStatutoryInaLists", { profile: citationPreferenceProfile, state: citationPreferenceState });
  for (const mode of ["ina", "view", "usc"]) {
    citationPreferenceProfile.preferences.statutoryLinkCitationSystem = mode;
    for (const authority of ["ina", "usc"]) {
      citationPreferenceState.statuteHierarchyAuthority = authority;
      assert.strictEqual(statutoryLinksUseIna(), mode === "ina" || mode === "view" && authority === "ina");
    }
  }
  citationPreferenceProfile.preferences.statutoryLinkCitationSystem = "usc";
  citationPreferenceState.statuteHierarchyAuthority = "ina";
  const citationPreferenceUscCrosswalk = new Map([
    ["1101", { inaSection: "101", uscSection: "1101", hasEquivalent: true, isNote: false }],
    ["1153", { inaSection: "203", uscSection: "1153", hasEquivalent: true, isNote: false }]
  ]);
  const citationPreferenceInaCrosswalk = new Map([...citationPreferenceUscCrosswalk.values()].map(row => [row.inaSection, row]));
  const statutoryReferenceCrosswalk = extractedFunction(fallbackSource, "statutoryReferenceCrosswalk", "inUnfinishedStatutoryList", { inaMap: citationPreferenceInaCrosswalk, uscToIna: citationPreferenceUscCrosswalk, canonicalPath: statutoryCanonicalPath, normCitationPart: statutoryNormPart, String });
  const inUnfinishedStatutoryList = extractedFunction(fallbackSource, "inUnfinishedStatutoryList", "statutoryLinksUseIna");
  const statutoryLinkUsesConvertibleUscWording = extractedFunction(fallbackSource, "statutoryLinkUsesConvertibleUscWording", "statutoryLinkInaCitation", { inUnfinishedStatutoryList, normCitationPart: statutoryNormPart, String });
  const statutoryHierarchyInaPresentation = extractedFunction(fallbackSource, "statutoryHierarchyInaPresentation", "statutoryLinkUsesConvertibleUscWording", { corpus: hydratedSource, statutoryLinksUseIna, uscSection: (title, section) => hydratedSource.title8.sections.find(item => String(title) === "8" && item.section === section), String });
  const statutoryLinkInaCitation = extractedFunction(fallbackSource, "statutoryLinkInaCitation", "legalReferenceTargetIdentity", { sectionMap: new Map(hydratedSource.title8.sections.map(section => [statutoryNormPart(section.section), section])), normCitationPart: statutoryNormPart, profile: citationPreferenceProfile, statutoryLinksUseIna, statutoryHierarchyInaPresentation, statutoryReferenceCrosswalk, statutoryLinkUsesConvertibleUscWording });
  const legalReferenceSourceDiscrepancy = extractedFunction(fallbackSource, "legalReferenceSourceDiscrepancy", "legalReferenceHtml", { Number, String });
  const legalReferenceHtml = extractedFunction(fallbackSource, "legalReferenceHtml", "legalReferenceContextForElement", { sectionMap: new Map(hydratedSource.title8.sections.map(section => [statutoryNormPart(section.section), section])), normCitationPart: statutoryNormPart, profile: citationPreferenceProfile, statutoryLinksUseIna, escapeHtml: escapeStatutoryHtml, legalReferenceCitation, statutoryReferenceCrosswalk, statutoryLinkInaCitation, statutoryHierarchyInaPresentation, legalReferenceSourceDiscrepancy, legalReferenceDisposition: () => ({ status: "current", section: null, transferTarget: null }), transferTargetUrl: () => "", transferTargetLabel: () => "", legalReferenceInsertionRecord: () => null, legalReferenceSourceAttributes: () => "", canonicalPath: statutoryCanonicalPath, normCitationPart: statutoryNormPart, JSON, String });
  for (const reference of intentionallyUnlinkedHistoricalReferences) {
    assert.strictEqual(legalReferenceHtml(reference), escapeStatutoryHtml(reference.text), "An unresolved historical citation must render as plain text, without a link to a different edition.");
  }
  const completeUscToIna = new Map(hydratedSource.inaCrosswalk.map(row => [statutoryNormPart(row.uscSection), row]));
  const completeInaMap = new Map(hydratedSource.inaCrosswalk.map(row => [statutoryNormPart(row.inaSection), row]));
  const completeStatutoryReferenceCrosswalk = extractedFunction(fallbackSource, "statutoryReferenceCrosswalk", "inUnfinishedStatutoryList", { inaMap: completeInaMap, uscToIna: completeUscToIna, canonicalPath: statutoryCanonicalPath, normCitationPart: statutoryNormPart, String });
  const coordinatedStatutoryInaLists = extractedFunction(fallbackSource, "coordinatedStatutoryInaLists", "statutoryLinkUsesConvertibleUscWording", { sectionMap: new Map(hydratedSource.title8.sections.map(section => [statutoryNormPart(section.section), section])), normCitationPart: statutoryNormPart, inUnfinishedStatutoryList, legalReferenceCitation, profile: citationPreferenceProfile, statutoryLinksUseIna, INASearchEmbeddedReferences: embeddedReferences, legalReferenceCitation, statutoryReferenceCrosswalk: completeStatutoryReferenceCrosswalk, normCitationPart: statutoryNormPart, Map, Math, Number, String, Set });
  const coordinatedLegalReferenceHtml = extractedFunction(fallbackSource, "legalReferenceHtml", "legalReferenceContextForElement", { sectionMap: new Map(hydratedSource.title8.sections.map(section => [statutoryNormPart(section.section), section])), normCitationPart: statutoryNormPart, profile: citationPreferenceProfile, statutoryLinksUseIna, escapeHtml: escapeStatutoryHtml, legalReferenceCitation, statutoryReferenceCrosswalk: completeStatutoryReferenceCrosswalk, statutoryLinkInaCitation, statutoryHierarchyInaPresentation, legalReferenceSourceDiscrepancy, legalReferenceDisposition: () => ({ status: "current", section: null, transferTarget: null }), transferTargetUrl: () => "", transferTargetLabel: () => "", legalReferenceInsertionRecord: () => null, legalReferenceSourceAttributes: () => "", canonicalPath: statutoryCanonicalPath, normCitationPart: statutoryNormPart, JSON, String });
  const statusSectionMap = new Map(hydratedSource.title8.sections.map(section => [statutoryNormPart(section.section), section]));
  const legalReferenceDisposition = extractedFunction(fallbackSource, "legalReferenceDisposition", "legalReferenceSourceDiscrepancy", {
    sectionMap: statusSectionMap,
    normCitationPart: statutoryNormPart,
    statuteStatus: section => ["repealed", "transferred", "omitted"].includes(String(section?.status || "").toLowerCase()) ? String(section.status).toLowerCase() : "current",
    transferTargetForSource: (section, source) => (section?.transferTargets || []).find(target => statutoryNormPart(target.source) === statutoryNormPart(source)) || null,
    String
  });
  const statusLegalReferenceHtml = extractedFunction(fallbackSource, "legalReferenceHtml", "legalReferenceContextForElement", { sectionMap: new Map(hydratedSource.title8.sections.map(section => [statutoryNormPart(section.section), section])), normCitationPart: statutoryNormPart,
    profile: citationPreferenceProfile, statutoryLinksUseIna, escapeHtml: escapeStatutoryHtml, legalReferenceCitation, statutoryReferenceCrosswalk, statutoryLinkInaCitation, statutoryHierarchyInaPresentation,
    legalReferenceDisposition, legalReferenceSourceDiscrepancy,
    transferTargetUrl: target => target ? `https://uscode.house.gov/view.xhtml?req=granuleid:USC-prelim-title${target.title}-section${target.section}` : "",
    transferTargetLabel: target => target ? `${target.title} U.S.C. ${target.section}` : "",
    legalReferenceInsertionRecord: () => null, legalReferenceSourceAttributes: () => "", canonicalPath: statutoryCanonicalPath, normCitationPart: statutoryNormPart, JSON, String
  });
  const repealedReferenceHtml = statusLegalReferenceHtml({ text: "section 1254(a)(3) of this title", family: "usc", targetKind: "usc", targetTitle: "8", targetSection: "1254", targetPath: ["a", "3"], resolution: "official-source-only", officialUrl: "https://uscode.house.gov/" }, "section 1254(a)(3) of this title");
  assert(repealedReferenceHtml.includes("reference-repealed") && repealedReferenceHtml.includes('data-reference-status="repealed"'), "A repealed statutory reference is not rendered with explicit red/status semantics.");
  assert(!repealedReferenceHtml.includes(" title="), "A repealed inline reference still shows a redundant browser tooltip over its status hover card.");
  const transferredReferenceHtml = statusLegalReferenceHtml({ text: "section 1251(a)(4)(B) of this title", family: "usc", targetKind: "usc", targetTitle: "8", targetSection: "1251", targetPath: ["a", "4", "B"], resolution: "local", officialUrl: "https://uscode.house.gov/" }, "section 1251(a)(4)(B) of this title");
  assert(transferredReferenceHtml.includes('data-reference-status="transferred"') && transferredReferenceHtml.includes('data-show-citation="8 U.S.C. 1251(a)(4)(B)"') && !transferredReferenceHtml.includes("reference-transferred-original"), "A recovered transferred provision must preserve its citation and open the historical reader.");
  const recoveredTransferSection = statusSectionMap.get("1251");
  statusSectionMap.set("1251", { ...recoveredTransferSection, historical: null });
  const unavailableTransferHtml = statusLegalReferenceHtml({ text: "section 1251(a)(4)(B) of this title", family: "usc", targetKind: "usc", targetTitle: "8", targetSection: "1251", targetPath: ["a", "4", "B"], resolution: "official-source-only", officialUrl: "https://uscode.house.gov/" }, "section 1251(a)(4)(B) of this title");
  assert(unavailableTransferHtml.includes("reference-transferred-original") && unavailableTransferHtml.includes("→ 8 U.S.C. 1227") && unavailableTransferHtml.includes("section1227"), "A transferred provision without recovered text must retain its reviewed destination link.");
  statusSectionMap.set("1251", recoveredTransferSection);
  const crosswalkedReference = { text: "section 1101(a)(15)(S) of this title", family: "usc", targetKind: "usc", targetTitle: "8", targetSection: "1101", targetPath: ["a", "15", "S"], resolution: "local", officialUrl: "https://uscode.house.gov/" };
  const cfrActReference = { text: "section 101(a)(27)(H) of the Act", family: "ina", ruleId: "context-cfr-ina-act-section", inaSection: "101", targetKind: "usc", targetTitle: "8", targetSection: "1101", targetPath: ["a", "27", "H"], resolution: "local", officialUrl: "https://uscode.house.gov/" };
  const differentSectionStatuteContext = { kind: "ina", inaSection: "212", uscSection: "1182", path: ["a"] };
  const sameSectionStatuteContext = { kind: "ina", inaSection: "101", uscSection: "1101", path: ["a", "15", "H", "i", "b"] };
  const cfrSourceContext = { kind: "cfr", title: "8", section: "245.1", path: ["b", "4", "ii"] };
  assert.deepStrictEqual(plain(statutoryReferenceCrosswalk(crosswalkedReference)), { ina: "INA 101(a)(15)(S)", usc: "8 U.S.C. 1101(a)(15)(S)" }, "A statutory link did not retain both sides of its citation crosswalk.");
  assert(legalReferenceHtml(crosswalkedReference, "section 1101(a)(15)(S) of this title", differentSectionStatuteContext).endsWith(">section 1101(a)(15)(S) of this title</a>"), "The default U.S. Code display preference rewrote source citation wording.");
  assert(legalReferenceHtml(cfrActReference, cfrActReference.text, cfrSourceContext).endsWith(">section 101(a)(27)(H) of the Act</a>"), "The U.S.C.-format preference discarded the full CFR Act citation wording.");
  citationPreferenceProfile.preferences.statutoryLinkCitationSystem = "ina";
  const crosswalkedInaHtml = legalReferenceHtml(crosswalkedReference, "section 1101(a)(15)(S) of this title", differentSectionStatuteContext);
  assert(crosswalkedInaHtml.endsWith(">INA 101(a)(15)(S)</a>"), "The INA display preference did not replace a crosswalked link with its full INA citation.");
  assert(!crosswalkedInaHtml.includes(" title="), "An inline legal reference still shows an explanatory browser tooltip over its reference hover card.");
  assert(!crosswalkedInaHtml.includes("citation-display-ina"), "A converted INA-format statutory link is yellow while the independent color preference is disabled.");
  citationPreferenceProfile.preferences.highlightInaCitationLinks = true;
  const highlightedCrosswalkedInaHtml = legalReferenceHtml(crosswalkedReference, "section 1101(a)(15)(S) of this title", differentSectionStatuteContext);
  assert(highlightedCrosswalkedInaHtml.includes("citation-display-ina"), "Enabling INA-link highlighting did not apply the existing yellow treatment.");
  citationPreferenceProfile.preferences.highlightInaCitationLinks = false;
  assert(crosswalkedInaHtml.includes('data-reference-ina-citation="INA 101(a)(15)(S)"') && crosswalkedInaHtml.includes('data-reference-usc-citation="8 U.S.C. 1101(a)(15)(S)"'), "A converted link does not carry both exact citations into its hover preview.");
  assert(crosswalkedInaHtml.includes('data-reference-source-text="section 1101(a)(15)(S) of this title"'), "A converted INA-format link does not retain the exact wording from the source text for independent verification.");
  assert(crosswalkedInaHtml.includes('data-show-citation="INA 101(a)(15)(S)"'), "A crosswalked INA link still opens its target in U.S. Code display mode.");
  assert(crosswalkedInaHtml.includes('href="#usc-1101-a-15-s"') && crosswalkedInaHtml.includes('data-reference-section="1101"'), "Changing a link to INA display mode changed its underlying local target.");
  const cfrActInaHtml = legalReferenceHtml(cfrActReference, cfrActReference.text, cfrSourceContext);
  assert(cfrActInaHtml.endsWith(">INA 101(a)(27)(H)</a>"), "The INA display preference did not convert a CFR ‘section … of the Act’ citation.");
  assert(cfrActInaHtml.includes('href="#usc-1101-a-27-h"') && cfrActInaHtml.includes('data-reference-source-text="section 101(a)(27)(H) of the Act"'), "Converting a CFR Act citation changed its target or lost its full source wording.");
  assert.strictEqual(statutoryLinkInaCitation(cfrActReference), "INA 101(a)(27)(H)", "A CFR Act citation outside a paragraph reader did not honor the INA display preference.");
  const sameSectionFullCitationHtml = legalReferenceHtml(crosswalkedReference, "section 1101(a)(15)(S) of this title", sameSectionStatuteContext);
  assert(sameSectionFullCitationHtml.endsWith(">INA 101(a)(15)(S)</a>"), "An explicit section-number citation to the same section did not convert consistently.");
  const relativeUnitReference = { text: "(ii)(a)", family: "usc", targetKind: "usc", targetTitle: "8", targetSection: "1101", targetPath: ["a", "15", "H", "ii", "a"], resolution: "local", ruleId: "embedded-inferred-unit", officialUrl: "https://uscode.house.gov/" };
  const relativeUnitHtml = legalReferenceHtml(relativeUnitReference, "(ii)(a)", sameSectionStatuteContext);
  assert(relativeUnitHtml.endsWith(">(ii)(a)</a>") && !relativeUnitHtml.includes("citation-display-ina"), "An intra-section unit reference was expanded into an amber full INA citation.");
  assert(relativeUnitHtml.includes('data-show-citation="INA 101(a)(15)(H)(ii)(a)"'), "Keeping an intra-section link's text native changed its established INA navigation target.");
  const highlightedRelativeUnitHtml = legalReferenceHtml(relativeUnitReference, "<mark>(ii)</mark>(a)", sameSectionStatuteContext);
  assert(highlightedRelativeUnitHtml.endsWith("><mark>(ii)</mark>(a)</a>") && !highlightedRelativeUnitHtml.includes("citation-display-ina"), "Keeping an intra-section link native discarded its search highlighting or blue-link styling.");
  const nativeInaReference = { text: "INA 203(b)(2)", family: "ina", inaSection: "203", targetKind: "usc", targetTitle: "8", targetSection: "1153", targetPath: ["b", "2"], resolution: "local", officialUrl: "https://uscode.house.gov/" };
  citationPreferenceProfile.preferences.highlightInaCitationLinks = true;
  const nativeInaHtml = legalReferenceHtml(nativeInaReference, "INA 203(b)(2)", differentSectionStatuteContext);
  assert(nativeInaHtml.endsWith(">INA 203(b)(2)</a>"), "The INA display preference changed the wording of a native INA citation.");
  assert(!nativeInaHtml.includes("citation-display-ina"), "A native INA citation incorrectly carries the amber converted-text warning style.");
  assert(nativeInaHtml.includes('data-show-citation="INA 203(b)(2)"'), "Keeping a native INA link blue changed its established INA navigation target.");
  citationPreferenceProfile.preferences.highlightInaCitationLinks = false;
  const convertibleEmbeddedUnitReferences = embeddedNavigableReferences.filter(reference => /^\(/.test(reference.text) && statutoryLinkUsesConvertibleUscWording(reference, { kind: "ina", uscSection: "different-section" }));
  assert.deepStrictEqual(convertibleEmbeddedUnitReferences, [], "A generated relative-unit reference is eligible for full INA text substitution.");
  assert.strictEqual(statutoryLinkInaCitation({ text: "section 1001 of this title", family: "usc", targetTitle: "18", targetSection: "1001", targetPath: [] }, differentSectionStatuteContext), "", "The INA display preference rewrote a cross-title U.S. Code citation without an INA crosswalk.");
  assert.strictEqual(statutoryLinkInaCitation({ text: "section 1153 of this title", family: "usc", targetTitle: "8", targetSection: "1153", targetPath: [], resolution: "unresolved" }, differentSectionStatuteContext), "", "An unresolved contextual reference was made to look like a precise INA citation.");
  assert.strictEqual(statutoryLinkInaCitation(nativeInaReference, differentSectionStatuteContext), "", "An explicit INA-family reference was unnecessarily normalized by the INA display setting.");
  const ambiguousAntecedentReference = { text: "such subsection", family: "usc", targetKind: "usc", targetTitle: "8", targetSection: "1182", targetPath: [], resolution: "unresolved", ruleId: "ambiguous-antecedent", officialUrl: "https://uscode.house.gov/" };
  assert.strictEqual(legalReferenceHtml(ambiguousAntecedentReference, "such subsection"), "such subsection", "An ambiguous antecedent is still announced as a legal-reference link.");
  assert.strictEqual(legalReferenceHtml(ambiguousAntecedentReference, "<mark>such</mark> subsection"), "<mark>such</mark> subsection", "Removing an ambiguous antecedent link also removed its search highlighting.");
  const exactUnresolvedReference = { text: "(h)(10)(iv)(B)", family: "usc", targetKind: "usc", targetTitle: "8", targetSection: "1182", targetPath: ["h", "10", "iv", "B"], resolution: "unresolved", ruleId: "context-path-this-section", officialUrl: "https://uscode.house.gov/" };
  const exactUnresolvedHtml = legalReferenceHtml(exactUnresolvedReference, "(h)(10)(iv)(B)");
  assert.strictEqual(exactUnresolvedHtml, "(h)(10)(iv)(B)", "An unresolved target was still emitted as an inline reference link.");
  const officialOnlyReference = { text: "18 U.S.C. 1001", family: "usc", targetKind: "usc", targetTitle: "18", targetSection: "1001", targetPath: [], resolution: "official-source-only", ruleId: "explicit-usc", officialUrl: "https://uscode.house.gov/" };
  const officialOnlyHtml = legalReferenceHtml(officialOnlyReference, "18 U.S.C. 1001");
  const amPrintedLaw = { family: "public-law", targetCongress: "100", targetLaw: "102", resolution: "official-source-only", targetPath: ["s101", "e"], text: "101(e)", officialUrl: "https://www.govinfo.gov/app/details/PLAW-100publ102" };
  const amHtml = legalReferenceHtml(amPrintedLaw, "101(e)", { sourceHost: { kind: "cfr", title: 22, section: "42.11" } });
  assert(amHtml.includes("data-reference-source-discrepancy=") && amHtml.includes("Public Law 100-202") && amHtml.includes('href="https://www.govinfo.gov/app/details/PLAW-100publ102"'), "AM source discrepancy must be explicit while preserving the written citation.");
  assert(!legalReferenceHtml(amPrintedLaw, "101(e)", { sourceHost: { kind: "cfr", title: 22, section: "41.12" } }).includes("data-reference-source-discrepancy="), "AM source annotation leaked into another regulation.");
  assert(officialOnlyHtml.includes("reference-official-only") && officialOnlyHtml.includes('href="https://uscode.house.gov/"'), "A recognized out-of-corpus citation lost its existing official-source link.");
  citationPreferenceProfile.preferences.statutoryLinkCitationSystem = "usc";
  const linkifyStatutoryText = extractedFunction(fallbackSource, "linkifyStatutoryText", "indexedStatutePathExists", { profile: citationPreferenceProfile, statutoryLinksUseIna, escapeHtml: escapeStatutoryHtml, renderSearchHighlightedText, scopedDefinitionMatches: () => [], renderScopedDefinitionAnnotatedText: (input, match, start, end) => renderSearchHighlightedText(input, match, start, end), definedTermHighlightingEnabled: () => false, coordinatedStatutoryInaLists: () => [], coordinatedInaListHtml: () => "", houseFootnoteReferenceHtml, statutoryLinkInaCitation, statutoryHierarchyInaPresentation, legalReferenceHtml, canonicalPath: statutoryCanonicalPath, normCitationPart: statutoryNormPart, Math, Number, String, Set });
  const scopedLinkifyStatutoryText = extractedFunction(fallbackSource, "linkifyStatutoryText", "indexedStatutePathExists", { profile: citationPreferenceProfile, statutoryLinksUseIna, escapeHtml: escapeStatutoryHtml, renderSearchHighlightedText, scopedDefinitionMatches, renderScopedDefinitionAnnotatedText, definedTermHighlightingEnabled: () => true, coordinatedStatutoryInaLists: () => [], coordinatedInaListHtml: () => "", houseFootnoteReferenceHtml, statutoryLinkInaCitation, statutoryHierarchyInaPresentation, legalReferenceHtml, canonicalPath: statutoryCanonicalPath, normCitationPart: statutoryNormPart, Math, Number, String, Set });
  const coordinatedInaListHtml = extractedFunction(fallbackSource, "coordinatedInaListHtml", "linkifyStatutoryText", { escapeHtml: escapeStatutoryHtml, renderScopedDefinitionAnnotatedText: (input, match, start, end) => renderSearchHighlightedText(input, match, start, end), houseFootnoteReferenceHtml, legalReferenceHtml: coordinatedLegalReferenceHtml, Math, Number, String });
  const coordinatedLinkifyStatutoryText = extractedFunction(fallbackSource, "linkifyStatutoryText", "indexedStatutePathExists", { profile: citationPreferenceProfile, statutoryLinksUseIna, escapeHtml: escapeStatutoryHtml, renderSearchHighlightedText, scopedDefinitionMatches: () => [], renderScopedDefinitionAnnotatedText: (input, match, start, end) => renderSearchHighlightedText(input, match, start, end), definedTermHighlightingEnabled: () => false, coordinatedStatutoryInaLists, coordinatedInaListHtml, houseFootnoteReferenceHtml, statutoryLinkInaCitation, statutoryHierarchyInaPresentation, legalReferenceHtml: coordinatedLegalReferenceHtml, canonicalPath: statutoryCanonicalPath, normCitationPart: statutoryNormPart, Math, Number, String, Set });
  citationPreferenceProfile.preferences.statutoryLinkCitationSystem = "ina";
  const ina209Section = hydratedSource.title8.sections.find(section => section.section === "1159");
  const ina209a1 = ina209Section.body.find(node => node.label === "a").children.find(node => node.label === "1");
  const ina209Context = { kind: "ina", inaSection: "209", uscSection: "1159", path: ["a", "1"] };
  const ina209ListHtml = coordinatedLinkifyStatutoryText(ina209a1.text, ina209a1.references, 0, undefined, null, ina209a1.textFootnoteReferences || [], ina209Context);
  assert(ina209ListHtml.replace(/<[^>]+>/g, "").includes("with the provisions of INA 235, 240, and 241."), "INA 209(a)(1)'s coordinated Title 8 list was not converted to one natural INA-format citation list.");
  assert.strictEqual((ina209ListHtml.match(/data-reference-ina-citation=/g) || []).length, 4, "INA 209(a)(1) did not retain independent links and crosswalk metadata for every converted citation.");
  const incompleteCoordinatedLists = extractedFunction(fallbackSource, "coordinatedStatutoryInaLists", "statutoryLinkUsesConvertibleUscWording", { sectionMap: new Map(hydratedSource.title8.sections.map(section => [statutoryNormPart(section.section), section])), normCitationPart: statutoryNormPart, inUnfinishedStatutoryList, legalReferenceCitation, profile: citationPreferenceProfile, statutoryLinksUseIna, INASearchEmbeddedReferences: embeddedReferences, statutoryReferenceCrosswalk: reference => reference.targetSection === "1231" ? null : completeStatutoryReferenceCrosswalk(reference), normCitationPart: statutoryNormPart, Map, Math, Number, String, Set });
  const nativeFallbackLinkify = extractedFunction(fallbackSource, "linkifyStatutoryText", "indexedStatutePathExists", { profile: citationPreferenceProfile, statutoryLinksUseIna, escapeHtml: escapeStatutoryHtml, renderSearchHighlightedText, scopedDefinitionMatches: () => [], renderScopedDefinitionAnnotatedText: (input, match, start, end) => renderSearchHighlightedText(input, match, start, end), definedTermHighlightingEnabled: () => false, coordinatedStatutoryInaLists: incompleteCoordinatedLists, coordinatedInaListHtml, houseFootnoteReferenceHtml, statutoryLinkInaCitation, statutoryHierarchyInaPresentation, legalReferenceHtml: coordinatedLegalReferenceHtml, canonicalPath: statutoryCanonicalPath, normCitationPart: statutoryNormPart, Math, Number, String, Set });
  const ina209NativeHtml = nativeFallbackLinkify(ina209a1.text, ina209a1.references, 0, undefined, null, [], ina209Context);
  assert(ina209NativeHtml.replace(/<[^>]+>/g, "").includes("INA 235, 240, and 8 U.S.C. 1231"), "A mixed list must explicitly identify the U.S.C. authority of its unmapped member.");
  const ina240Section = hydratedSource.title8.sections.find(section => section.section === "1229a");
  const ina240c7cii = ina240Section.body.find(node => node.label === "c").children.find(node => node.label === "7").children.find(node => node.label === "C").children.find(node => node.label === "ii");
  const ina240ListHtml = coordinatedLinkifyStatutoryText(ina240c7cii.text, ina240c7cii.references, 0, undefined, null, ina240c7cii.textFootnoteReferences || [], { kind: "ina", inaSection: "240", uscSection: "1229a", path: ["c", "7", "C", "ii"] });
  assert(ina240ListHtml.replace(/<sup\b[^>]*>[\s\S]*?<\/sup>/g, "").replace(/<[^>]+>/g, "").includes("under INA 208 or 241(b)(3)"), "A mixed-path coordinated list did not convert all crosswalked members to INA format.");
  assert(ina240ListHtml.includes('class="house-footnote-reference"') && ina240ListHtml.includes('data-house-footnote-jump="usc-1229a-fn002046"'), "Converting a coordinated citation list discarded its House editorial footnote marker.");
  const ina204Section = hydratedSource.title8.sections.find(section => section.section === "1154");
  const ina204b = ina204Section.body.find(node => node.label === "b");
  const ina204bContext = { kind: "ina", inaSection: "204", uscSection: "1154", path: ["b"] };
  assert(!coordinatedStatutoryInaLists(ina204b.text, ina204b.references, 0, undefined, ina204bContext).some(group => group.grammar === "relative-unit-list"), "A trailing section container was reordered into a leading INA list.");
  const ina204bListHtml = coordinatedLinkifyStatutoryText(ina204b.text, ina204b.references, 0, undefined, null, [], ina204bContext);
  assert(ina204bListHtml.replace(/<[^>]+>/g, "").includes("subsection (a) or (b) of INA 203"), "INA 204(b) lost its original relative subsection construction.");
  const ina204f1 = ina204Section.body.find(node => node.label === "f").children.find(node => node.label === "1");
  const ina204f1Context = { kind: "ina", inaSection: "204", uscSection: "1154", path: ["f", "1"] };
  const ina204f1Group = coordinatedStatutoryInaLists(ina204f1.text, ina204f1.references, 0, undefined, ina204f1Context)
    .find(group => group.text === "section 1151(b), 1153(a)(1), or 1153(a)(3) of this title");
  const ina204f1ListHtml = coordinatedInaListHtml(ina204f1Group, ina204f1.text, ina204f1.references, null, ina204f1.textFootnoteReferences || [], ina204f1Context);
  assert.strictEqual(ina204f1ListHtml.replace(/<[^>]+>/g, ""), "INA 201(b), 203(a)(1), or (3)", "INA 204(f)(1)'s mixed-section alternatives did not convert to one INA-format citation list.");
  assert.strictEqual((ina204f1ListHtml.match(/data-reference-ina-citation=/g) || []).length, 3, "INA 204(f)(1) lost a clickable crosswalk target while converting its mixed-section list.");
  const coordinatedInaDisplayAudit = {
    fields: 0, groups: 0, members: 0,
    grammars: {
      "numbered-section-list": { groups: 0, members: 0 },
      "explicit-usc-list": { groups: 0, members: 0 },
      "repeated-section-list": { groups: 0, members: 0 }
    }
  };
  const auditCoordinatedInaField = (source, field, context) => {
    const value = String(source?.[field] || "");
    const references = source?.[field === "text" ? "references" : `${field}References`] || [];
    const footnotes = source?.[`${field}FootnoteReferences`] || [];
    const groups = coordinatedStatutoryInaLists(value, references, 0, undefined, context);
    if (!groups.length) return;
    coordinatedInaDisplayAudit.fields += 1;
    for (const group of groups) {
      const html = coordinatedInaListHtml(group, value, references, null, footnotes, context);
      const visible = html.replace(/<[^>]+>/g, "");
      assert(/^(?:INA |8 U\.S\.C\. )/.test(visible) && !/^sections?\b/i.test(visible) && !/\bof\s+(?:(?:this|such)\s+title|title\s+8)\b/i.test(visible), `A coordinated INA list retained native U.S. Code wrapper wording: ${visible}`);
      assert.strictEqual((html.match(/data-legal-reference\b/g) || []).length, group.members.length, `A coordinated INA list lost an independently clickable member: ${visible}`);
      assert(group.crosswalks.every(Boolean), `A partially crosswalked coordinated list was converted: ${visible}`);
      coordinatedInaDisplayAudit.groups += 1;
      coordinatedInaDisplayAudit.members += group.members.length;
      coordinatedInaDisplayAudit.grammars[group.grammar].groups += 1;
      coordinatedInaDisplayAudit.grammars[group.grammar].members += group.members.length;
    }
  };
  const auditCoordinatedInaNodes = (section, nodes, context, path = []) => {
    for (const node of nodes || []) {
      const nodeContext = { ...context, path: [...path, String(node.label)] };
      auditCoordinatedInaField(node, "heading", nodeContext);
      auditCoordinatedInaField(node, "text", nodeContext);
      auditCoordinatedInaNodes(section, node.children, context, nodeContext.path);
    }
  };
  for (const section of hydratedSource.title8.sections) {
    const mapping = completeUscToIna.get(statutoryNormPart(section.section));
    if (!mapping?.inaSection) continue;
    const context = { kind: "ina", inaSection: String(mapping.inaSection), uscSection: String(section.section), path: [] };
    auditCoordinatedInaField(section, "heading", context);
    auditCoordinatedInaField(section, "preamble", context);
    auditCoordinatedInaField(section, "sourceCredit", context);
    auditCoordinatedInaNodes(section, section.body, context);
    for (const note of section.notes || []) {
      auditCoordinatedInaField(note, "heading", context);
      auditCoordinatedInaField(note, "text", context);
    }
    for (const footnote of section.houseEditorialFootnotes || []) auditCoordinatedInaField(footnote, "text", context);
  }
  assert(coordinatedInaDisplayAudit.grammars["numbered-section-list"].groups >= 206, "The expanded numbered-list coverage lost existing groups.");
  assert(coordinatedInaDisplayAudit.grammars["numbered-section-list"].members >= 627, "The numbered citation groups lost targets.");
  // The 1990 diversity-transition note preserves its former 1182(a)(19)
  // locator instead of coordinating it through the current INA crosswalk.
  assert(coordinatedInaDisplayAudit.grammars["repeated-section-list"].groups >= 7, "The repeated complete citation coverage decreased.");
  console.log(`PASS coordinated INA display audit: ${coordinatedInaDisplayAudit.groups} citation lists across ${coordinatedInaDisplayAudit.fields} fields; ${coordinatedInaDisplayAudit.members} independently linked members`);
  citationPreferenceProfile.preferences.statutoryLinkCitationSystem = "usc";
  const specialImmigrantReferenceHtml = linkifyStatutoryText(specialImmigrantBlock.x, specialImmigrantActReferences);
  assert.strictEqual((specialImmigrantReferenceHtml.match(/data-legal-reference/g) || []).length, 2, "8 CFR 245.1(b)(4)(ii) does not render two independent statutory reference triggers.");
  assert(specialImmigrantReferenceHtml.includes('href="#usc-1101-a-27-h"') && specialImmigrantReferenceHtml.includes('href="#usc-1101-a-27-j"'), "The two special-immigrant alternatives do not navigate to their distinct local statutory units.");
  const actDefinitionContext = { kind: "cfr", title: "8", chapter: "I", path: [] };
  const scopedActHtml = scopedLinkifyStatutoryText("the Act applies", [{ start: 0, end: 7, text: "the Act", family: "ina", resolution: "official-source-only" }], 0, undefined, null, [], actDefinitionContext);
  assert(scopedActHtml.includes('class="scoped-defined-term"') && !scopedActHtml.includes("data-legal-reference") && !scopedActHtml.includes("href="), "An applicable defined term retained an overlapping navigation link on the term itself.");
  const legalUnitTriggerHtml = extractedFunction(fallbackSource, "legalUnitTriggerHtml", "superscriptNumber", { escapeHtml: escapeStatutoryHtml, JSON, String });
  const testComponentTokens = value => [...String(value || "").matchAll(/\(([^)]+)\)/g)].map(match => match[1]);
  const testUscToIna = new Map([["1101", { inaSection: "101", uscSection: "1101" }]]);
  const testStatuteNodeAtPath = (section, pathParts) => {
    let nodes = section?.body || [];
    let node = null;
    for (const token of pathParts || []) {
      node = nodes.find(item => statutoryNormPart(item.label) === statutoryNormPart(token));
      if (!node) return null;
      nodes = node.children || [];
    }
    return node;
  };
  const statutoryRunInMarkers = extractedFunction(fallbackSource, "statutoryRunInMarkers", "flattenNode", { Number, Set, String });
  const indexedStatutePathExists = extractedFunction(fallbackSource, "indexedStatutePathExists", "structuralStatutePathExists", { corpus: hydratedSource, uscToIna: testUscToIna, normCitationPart: statutoryNormPart, compactStatutePathIndex: compactPathApi.compactStatutePathIndex });
  const structuralStatutePathExists = extractedFunction(fallbackSource, "structuralStatutePathExists", "resolvedRunInStatutePath", { corpus: hydratedSource, statuteNodeAtPath: testStatuteNodeAtPath, Boolean });
  const resolvedRunInStatutePath = extractedFunction(fallbackSource, "resolvedRunInStatutePath", "formatStatutoryRunInText", { corpus: hydratedSource, indexedStatutePathExists, structuralStatutePathExists });
  const statutoryRunInSegments = extractedFunction(fallbackSource, "statutoryRunInSegments", "statuteReferencePathKey", { statutoryRunInMarkers, componentTokens: testComponentTokens, resolvedRunInStatutePath, normCitationPart: statutoryNormPart, Math, String });
  const statuteReferencePathKey = extractedFunction(fallbackSource, "statuteReferencePathKey", "statuteReferenceUnitIndex", { normCitationPart: statutoryNormPart });
  const testStatuteReferenceUnitIndexCache = new WeakMap();
  const statuteReferenceUnitIndex = extractedFunction(fallbackSource, "statuteReferenceUnitIndex", "statuteReferenceSelection", { statuteReferenceUnitIndexCache: testStatuteReferenceUnitIndexCache, statutoryRunInSegments, statuteReferencePathKey, Map, String });
  const statuteReferenceSelection = extractedFunction(fallbackSource, "statuteReferenceSelection", "scrollToRenderedStatuteTarget", { statuteReferenceUnitIndex, statuteReferencePathKey, normCitationPart: statutoryNormPart, pathStartsWith: testPathStartsWith, String });
  const textWithHouseFootnoteMarkers = extractedFunction(fallbackSource, "textWithHouseFootnoteMarkers", "statuteFootnoteAppendix", { superscriptNumber, String });
  const statuteFootnoteAppendix = extractedFunction(fallbackSource, "statuteFootnoteAppendix", "statuteNodePlainText", { HOUSE_FOOTNOTE_STATEMENT: "Footnotes embedded in original house.gov material, moved here for clarity" });
  const statuteTextRangeWithHouseFootnotes = extractedFunction(fallbackSource, "statuteTextRangeWithHouseFootnotes", "statuteUnitText", { textWithHouseFootnoteMarkers, Math, Number, String, Set });
  const statuteNodePlainText = extractedFunction(fallbackSource, "statuteNodePlainText", "statuteTextRangeWithHouseFootnotes", { textWithHouseFootnoteMarkers, statuteTextRangeWithHouseFootnotes, Set });
  const statuteUnitText = extractedFunction(fallbackSource, "statuteUnitText", "statuteReferenceRunInLineHtml", { statuteReferenceSelection, statuteNodePlainText, statuteTextRangeWithHouseFootnotes, statuteFootnoteAppendix, textWithHouseFootnoteMarkers, statuteStatus, Set, String });
  const statuteFieldPreviewHtml = extractedFunction(fallbackSource, "statuteFieldPreviewHtml", "statuteReferencePreviewNodeHtml", { linkifyStatutoryText: coordinatedLinkifyStatutoryText, Math, Set });
  const statuteReferenceRunInLineHtml = extractedFunction(fallbackSource, "statuteReferenceRunInLineHtml", "statuteReferencePreviewNodeHtml", { statuteFieldPreviewHtml, statuteTextRangeWithHouseFootnotes, escapeHtml: escapeStatutoryHtml, Math, Set });
  const statuteReferencePreviewNodeHtml = extractedFunction(fallbackSource, "statuteReferencePreviewNodeHtml", "statuteReferencePreviewHtml", { statuteFieldPreviewHtml, textWithHouseFootnoteMarkers, statuteTextRangeWithHouseFootnotes, statuteReferenceUnitIndex, statuteReferencePathKey, statuteReferenceRunInLineHtml, escapeHtml: escapeStatutoryHtml, Math, Set, String });
  const excerptRuntime = require("./audit-ina-display").runtime(fallbackSource, hydratedSource);
  Object.assign(excerptRuntime, { INASearchCfrHierarchy: require("../src/INASearch-CFR-Hierarchy"),
    INA_SEARCH_INSERTIONS: require("../src/INASearch-Insertions"), cfrDefinitionContext: () => null,
    hydrateLegalReferences: record => record, // hydratedSource was unpacked above.
    componentTokens: testComponentTokens, pathStartsWith: testPathStartsWith });
  for (const name of ["statuteNoteBodyStart", "formatStatuteNoteBody", "renderStatuteNoteBody", "statuteExcerptFootnotesHtml",
    "linkifyCfrText", "renderCfrStyledRange", "cfrGraphicHtml", "insertedCfrTextRanges", "insertedCfrBlockHtml", "insertedCfrExcerptHtml", "cfrReferencePreviewHtml"])
    vm.runInContext(require("./test-function-source")(fallbackSource, name), excerptRuntime);
  const statuteReferencePreviewHtml = extractedFunction(fallbackSource, "statuteReferencePreviewHtml", "cfrBlockPlainText", { corpus: hydratedSource, hydrateLegalReferences: excerptRuntime.hydrateLegalReferences, uscMapping: excerptRuntime.uscMapping,
    statuteDefinitionContext: extractedFunction(fallbackSource, "statuteDefinitionContext", "cfrDefinitionContext"),
    statuteFieldPreviewHtml, statuteReferenceSelection, statuteReferencePreviewNodeHtml, statuteReferenceRunInLineHtml, statuteExcerptFootnotesHtml: excerptRuntime.statuteExcerptFootnotesHtml, textWithHouseFootnoteMarkers, canonicalPath: statutoryCanonicalPath, escapeHtml: escapeStatutoryHtml, Set, String });
  const previewSectionMap = new Map(hydratedSource.title8.sections.map(section => [statutoryNormPart(section.section), section]));
  for (const row of hydratedSource.inaCrosswalk) {
    const section = previewSectionMap.get(statutoryNormPart(row.localSection || row.uscSection));
    if (section && row.uscSection) previewSectionMap.set(statutoryNormPart(row.uscSection), section);
  }
  const legalReferenceContextStart = fallbackSource.indexOf("    function legalReferenceContextForElement(");
  const legalReferenceContextEnd = fallbackSource.indexOf("\n\n    const insertedReferenceObserverByRoot", legalReferenceContextStart);
  assert(legalReferenceContextStart >= 0 && legalReferenceContextEnd > legalReferenceContextStart, "Could not extract legalReferenceContextForElement from the insertion-enabled reader.");
  const legalReferenceContextForElement = vm.runInNewContext(`(${fallbackSource.slice(legalReferenceContextStart, legalReferenceContextEnd).trim()})`, statuteTestContext(fallbackSource, { corpus: hydratedSource, sectionMap: previewSectionMap, normCitationPart: statutoryNormPart, statuteUnitText, statuteReferencePreviewHtml, cfrReferencePreviewHtml: excerptRuntime.cfrReferencePreviewHtml, cfrSectionIdMap, cfrUnitText, JSON, String, INA_SEARCH_INSERTIONS: require(path.join(root, "src", "INASearch-Insertions")) }));
  const legalReferencePopoverPlacement = extractedFunction(fallbackSource, "legalReferencePopoverPlacement", "positionLegalReferencePopover", { Math, Number });
  const referenceTriggerRect = { left: 425, right: 585, top: 250, bottom: 270 };
  const referencePopoverRect = { width: 590, height: 410 };
  const sidePlacement = plain(legalReferencePopoverPlacement(referenceTriggerRect, referencePopoverRect, 1371, 664));
  assert.strictEqual(sidePlacement.side, "right", "A tall legal-reference preview was not moved beside its trigger.");
  assert(sidePlacement.left >= referenceTriggerRect.right + 10, "The legal-reference preview overlaps the triggering citation.");
  assert(sidePlacement.left + referencePopoverRect.width <= 1361 && sidePlacement.top >= 10 && sidePlacement.top + referencePopoverRect.height <= 654, "The side-positioned legal-reference preview escaped the viewport.");
  const belowPlacement = plain(legalReferencePopoverPlacement({ left: 200, right: 320, top: 100, bottom: 120 }, { width: 420, height: 220 }, 1200, 800));
  assert.strictEqual(belowPlacement.side, "below", "A legal-reference preview with clear space below did not use it.");
  assert(belowPlacement.top >= 130, "A below-positioned legal-reference preview covers its triggering citation.");
  const leftPlacement = plain(legalReferencePopoverPlacement({ left: 1050, right: 1220, top: 260, bottom: 280 }, referencePopoverRect, 1371, 664));
  assert.strictEqual(leftPlacement.side, "left", "A right-edge legal-reference preview was not moved to the open left side.");
  assert(leftPlacement.left + referencePopoverRect.width <= 1040, "A left-positioned legal-reference preview covers its triggering citation.");
  const constrainedPlacement = plain(legalReferencePopoverPlacement({ left: 120, right: 280, top: 240, bottom: 260 }, { width: 380, height: 410 }, 400, 500));
  assert(constrainedPlacement.maxHeight > 0 && constrainedPlacement.top >= 270, "A constrained legal-reference preview was not bounded to a non-overlapping vertical region.");
  assert(/<a class="legal-reference-popover-citation" id="legalReferencePopoverCitation"[^>]*target="_blank"/.test(fallbackSource), "The preview citation is not the official-source link.");
  const previewMarkup = fallbackSource.slice(fallbackSource.indexOf('<section class="legal-reference-popover" id="legalReferencePopover"'), fallbackSource.indexOf('<section class="legal-reference-popover scoped-definition-popover"'));
  assert(previewMarkup.includes("<small>Actual wording</small>"), "The statutory preview does not label the exact reference text as actual wording.");
  assert(previewMarkup.includes('id="legalReferencePopoverSourceText"') && previewMarkup.indexOf('id="legalReferencePopoverSourceText"') < previewMarkup.indexOf('id="legalReferencePopoverCrosswalk"'), "The statutory preview header does not put the exact source wording before the normalized citation crosswalk.");
  assert(fallbackSource.includes('els.legalReferencePopoverSourceText.textContent = `“${context.sourceText}”`;'), "The statutory preview does not display the actual reference wording in quotation marks.");
  assert(fallbackSource.includes('.legal-reference-popover-source strong { overflow-wrap: anywhere; color: var(--ink); font-size: 15px;'), "The statutory preview does not visually emphasize the actual reference wording.");
  assert(previewMarkup.includes('id="legalReferencePopoverCrosswalk"') && previewMarkup.indexOf('id="legalReferencePopoverInaCitation"') < previewMarkup.indexOf('class="citation-equivalent-arrow"') && previewMarkup.indexOf('class="citation-equivalent-arrow"') < previewMarkup.indexOf('id="legalReferencePopoverUscCitation"'), "The statutory preview does not show INA and U.S.C. citations side by side in the established order.");
  assert((previewMarkup.match(/data-copy-legal-reference-citation/g) || []).length === 2 && fallbackSource.includes('event.target.closest("[data-copy-legal-reference-citation]")'), "The statutory preview does not provide one working copy control per citation system.");
  assert(previewMarkup.includes('data-legal-reference-tool="copy-text"') && previewMarkup.includes('data-legal-reference-tool="focused-view"') && fallbackSource.includes('event.target.closest("[data-legal-reference-tool]")'), "The shared statutory preview is missing its statute-copy or multi-citation-viewer action.");
  assert(previewMarkup.includes('<h3 class="legal-reference-preview-heading"><span id="legalReferencePopoverTitle"></span><span class="legal-reference-preview-actions" id="legalReferencePopoverActions">') && fallbackSource.includes('.legal-reference-preview-heading { display: flex; flex-wrap: wrap; align-items: center;') && fallbackSource.includes('.legal-reference-preview-actions { display: inline-flex; flex: 0 0 auto; align-items: center;'), "The labelled preview actions do not align with the provision title or wrap as a unit.");
  assert(fallbackSource.includes('.legal-reference-preview-action-label { font-size: 10px;') && previewMarkup.includes('class="legal-reference-preview-action-label">Split</span>'), "The preview action labels were not enlarged or the pane action was not renamed Split.");
  assert(fallbackSource.includes('.profile-setup-alert-dismiss { border: 0;') && fallbackSource.includes('text-decoration: underline;') && /profile-setup-alert-actions[\s\S]{0,300}backupReminderDisableButton[^>]*>Don't ask again<[\s\S]{0,300}profile-setup-alert-buttons/.test(fallbackSource), "The profile-data don't-ask-again control is not an underlined text action to the left of the reminder buttons.");
  assert(previewMarkup.includes('data-tool-tooltip="Copy complete statute text"') && previewMarkup.includes('data-tool-tooltip="Open as another viewer pane"') && previewMarkup.includes('class="legal-reference-multi-icon"') && previewMarkup.includes('M11.5 9h6'), "The provision actions do not expose the requested hover labels or one-to-two-window symbol.");
  assert(fallbackSource.includes('const copyLabel = legalCopyDescription(`Copy complete ${copyNoun} text`);') && fallbackSource.includes('els.copyLegalReferenceTextButton.dataset.toolTooltip = copyLabel;') && fallbackSource.includes('context.family === "cfr" ? "regulation" : "statute"'), "The copy-text symbol does not switch its hover label between complete statute and regulation text.");
  assert(fallbackSource.includes('const hasLocalText = context.resolution === "local" && Boolean(context.text);') && fallbackSource.includes('els.legalReferencePopoverActions.hidden = !hasLocalText && !hasLocalIndex;'), "Reference actions must be available for locally included historical text and hidden when target text is unavailable.");
  assert(fallbackSource.includes("Repealed—not current law.") && fallbackSource.includes("This provision was transferred"), "The legal-reference preview does not explain repealed and transferred dispositions.");
  assert(!fallbackSource.includes("Included source text · offline preview") && !previewMarkup.includes("legalReferencePopoverStatus"), "The redundant offline-preview status remains in the statutory popup.");
  assert(fallbackSource.includes('const showCrosswalk = Boolean(context.inaCitation && context.uscCitation);'), "The statutory preview still changes its citation header when Show INA Citations is toggled.");
  assert(fallbackSource.includes('applySearchQuery(query, true, true);') && fallbackSource.includes('return [...existingCitations, formattedCitation].join(", ");'), "The statutory preview does not append a populated citation to the multi-citation viewer query.");
  const viewerProfile = { preferences: { statutoryLinkCitationSystem: "usc" } };
  const legalReferenceViewerCitation = extractedFunction(fallbackSource, "legalReferenceViewerCitation", "legalReferenceExistingViewerCitations", { citationTextParts, profile: viewerProfile, statutoryLinksUseIna: extractedFunction(fallbackSource, "statutoryLinksUseIna", "coordinatedStatutoryInaLists", { profile: viewerProfile }) });
  const viewerElements = { search: { value: "INA203(a)" } };
  const viewerState = { focusedCitationMode: false, selected: null };
  const legalReferenceExistingViewerCitations = extractedFunction(fallbackSource, "legalReferenceExistingViewerCitations", "legalReferenceFocusedCitationQuery", {
    String,
    els: viewerElements,
    state: viewerState,
    focusedCitationSegments,
    focusedCitationRecord: result => result?.valid ? { kind: "usc" } : null,
    parseCitation: parseFormatterCitation
  });
  const viewerContext = { inaCitation: "INA 214(i)(1)", uscCitation: "8 U.S.C. 1184(i)(1)", citation: "8 U.S.C. 1184(i)(1)", trigger: {} };
  const legalReferenceFocusedCitationQuery = extractedFunction(fallbackSource, "legalReferenceFocusedCitationQuery", "openLegalReferenceInFocusedCitationMode", {
    legalReferenceExistingViewerCitations,
    focusedPaneForElement: () => null,
    legalReferenceViewerCitation,
    formatNavigationCitationLike
  });
  assert.strictEqual(legalReferenceFocusedCitationQuery(viewerContext), "INA203(a), INA214(i)(1)", "The preview viewer action did not append and load the target using the existing INA citation format.");
  viewerElements.search.value = "8 USC 1153 b 1 A, 8 USC 1182 h";
  viewerState.focusedCitationMode = true;
  const uscViewerQuery = extractedFunction(fallbackSource, "legalReferenceFocusedCitationQuery", "openLegalReferenceInFocusedCitationMode", {
    legalReferenceExistingViewerCitations,
    focusedPaneForElement: () => ({ entry: { text: "8 USC 1153 b 1 A" } }),
    legalReferenceViewerCitation,
    formatNavigationCitationLike
  });
  assert.strictEqual(uscViewerQuery(viewerContext), "8 USC 1153 b 1 A, 8 USC 1182 h, 8 USC 1184 i 1", "The preview viewer action did not preserve the existing U.S.C. list or its citation formatting when adding a pane.");
  assert(fallbackSource.includes('.citation-display-ina { color: var(--warning);'), "Converted INA-format citations, including unresolved spans, are not visibly distinguished in amber.");
  assert(!fallbackSource.includes("Open verified official source") && !fallbackSource.includes("data-open-legal-reference"), "The redundant official-source preview footer button remains in the application.");
  const hydrated1184Reference = runtimeHouseReferenceFixture.source.references[0];
  const reference1184Preview = legalReferenceContextForElement({
    dataset: {
      referenceFamily: hydrated1184Reference.family,
      referenceResolution: hydrated1184Reference.resolution,
      referenceTitle: hydrated1184Reference.targetTitle,
      referenceSection: hydrated1184Reference.targetSection,
      referencePath: JSON.stringify(hydrated1184Reference.targetPath),
      referenceUrl: hydrated1184Reference.officialUrl,
      referenceCitation: "8 U.S.C. 1184(i)(1)",
      referenceSourceText: "section 1184(i)(1) of this title",
      referenceInaCitation: "INA 214(i)(1)",
      referenceUscCitation: "8 U.S.C. 1184(i)(1)"
    },
    textContent: hydrated1184Reference.text
  });
  assert(reference1184Preview.text.startsWith("(1) Except as provided in paragraph (3)"), "A locally resolved House link still produces an empty offline preview.");
  assert.strictEqual(reference1184Preview.sourceText, "section 1184(i)(1) of this title", "The statutory preview context rewrote or dropped the exact reference wording.");
  assert(reference1184Preview.heading && !reference1184Preview.heading.includes("1184(i)(1)"), "The statutory preview did not expose the provision's actual title for the symbol-action row.");
  assert(reference1184Preview.previewHtml.includes('class="legal-reference-preview"') && reference1184Preview.previewHtml.includes('class="statutory-node"') && reference1184Preview.previewHtml.includes('class="node-number"'), "The statutory preview still renders as an unstructured plain-text block instead of the main reader's hierarchical legal layout.");
  assert(!reference1184Preview.previewHtml.includes("legal-reference-preview-cite") && !reference1184Preview.previewHtml.includes("§ 1184(i)(1)"), "The statutory preview still repeats the U.S.C. citation immediately above the statute text.");
  assert.deepStrictEqual(plain({ ina: reference1184Preview.inaCitation, usc: reference1184Preview.uscCitation }), { ina: "INA 214(i)(1)", usc: "8 U.S.C. 1184(i)(1)" }, "The hover-preview context dropped one side of its statutory crosswalk.");
  const ina501OutsideCorpusPreview = legalReferenceContextForElement({
    dataset: {
      referenceFamily: "ina",
      referenceResolution: "official-source-only",
      referenceTitle: "8",
      referenceSection: "",
      referencePath: "[]",
      referenceCitation: "INA 501",
      referenceSourceText: "INA 501"
    },
    textContent: "INA 501"
  });
  assert.strictEqual(ina501OutsideCorpusPreview.text, "", "An out-of-corpus INA 501 reference unexpectedly exposed copyable local text.");
  const cfr4211Preview = legalReferenceContextForElement({
    dataset: {
      referenceFamily: "cfr",
      referenceResolution: "local",
      referenceTitle: "22",
      referenceSection: "42.11",
      referencePath: "[]",
      referenceCitation: "22 CFR 42.11",
      referenceSourceText: "22 CFR 42.11"
    },
    textContent: "22 CFR 42.11"
  });
  assert.strictEqual(cfr4211Preview.heading, "Classification symbols.", "A regulation popup does not put the regulation title beside its symbol actions.");
  assert(cfr4211Preview.text.startsWith("§ 42.11. Classification symbols.") && cfr4211Preview.displayText.startsWith("An immigrant visa issued"), "The regulation popup either lost copyable text or repeats its heading in the displayed body.");
  const specialImmigrantPreviews = specialImmigrantActReferences.map(reference => legalReferenceContextForElement({
    dataset: {
      referenceFamily: reference.family,
      referenceResolution: reference.resolution,
      referenceStatus: hydratedSource.historicalReferenceTargets?.[reference.historicalTargetId]?.status || previewSectionMap.get(statutoryNormPart(reference.targetSection))?.status || "current",
      referenceHistoricalTarget: reference.historicalTargetId || "",
      referenceTitle: reference.targetTitle,
      referenceSection: reference.targetSection,
      referencePath: JSON.stringify(reference.targetPath),
      referenceUrl: reference.officialUrl,
      referenceCitation: `INA ${reference.inaSection}${reference.targetPath.map(token => `(${token})`).join("")}`
    },
    textContent: reference.text
  }));
  assert(specialImmigrantPreviews.every(preview => preview.text.length > 40), "A CFR-to-INA citation opens an empty hover preview.");
  assert.notStrictEqual(specialImmigrantPreviews[0].text, specialImmigrantPreviews[1].text, "The two alternatives in 8 CFR 245.1(b)(4)(ii) were collapsed into the same statutory hover target.");
  const statutePreviewForReference = (reference, citation) => legalReferenceContextForElement({
    dataset: {
      referenceFamily: reference.family,
      referenceResolution: reference.resolution,
      referenceStatus: hydratedSource.historicalReferenceTargets?.[reference.historicalTargetId]?.status || previewSectionMap.get(statutoryNormPart(reference.targetSection))?.status || "current",
      referenceHistoricalTarget: reference.historicalTargetId || "",
      referenceTitle: reference.targetTitle,
      referenceSection: reference.targetSection,
      referencePath: JSON.stringify(reference.targetPath || []),
      referenceUrl: reference.officialUrl,
      referenceCitation: citation,
      referenceSourceText: reference.text
    },
    textContent: reference.text
  });
  for (const section of hydratedSource.title8.sections.filter(section => section.historical)) {
    const citation = section.historical.inaSection ? `INA ${section.historical.inaSection}` : `8 USC ${section.section}`;
    const preview = statutePreviewForReference({ family: "usc", resolution: "local", targetTitle: "8", targetSection: section.section, targetPath: [], text: `section ${section.section}` }, citation);
    const warning = section.status === "transferred" ? "TRANSFERRED—NOT CURRENT AT THIS LOCATION." : section.status === "omitted" ? "OMITTED FROM THE CURRENT CODE." : "REPEALED—NOT CURRENT LAW.";
    assert(preview.text.startsWith(warning), `${section.section}: full-section popup copy lacks warning`);
    assert(preview.previewHtml.length > 80 && preview.statuteSection.historical, `${section.section}: historical popup lacks normal body renderer`);
    for (const entry of hydratedSource.definitions.entries.filter(entry => entry.sectionId === section.id)) {
      assert.strictEqual(entry.url, section.historical.sourceUrl);
      assert.strictEqual(entry.captureDate, section.historical.sourceCapturedAt);
    }
  }
  const duplicateCPreview = statutePreviewForReference({ family: "usc", resolution: "local", targetTitle: "8", targetSection: "1252a", targetPath: ["c"], text: "subsection (c)" }, "INA 242A(c)");
  assert(duplicateCPreview.text.includes("Presumption of deportability") && duplicateCPreview.text.includes("Judicial deportation"), "A duplicate enacted designation must not silently lose either subsection in copied text.");
  assert(duplicateCPreview.previewHtml.includes("Presumption of deportability") && duplicateCPreview.previewHtml.includes("Judicial deportation"));
  for (const [index, target] of hydratedSource.historicalReferenceTargets.entries()) {
    if (!target || !/Former INA §(?:106|242|339)/.test(target.heading)) continue;
    const sectionNumber = target.heading.includes("§106") ? "1105a" : target.heading.includes("§242") ? "1252" : "1450";
    const preview = statutePreviewForReference({ family: "usc", resolution: "official-source-only", targetTitle: "8", targetSection: sectionNumber, historicalTargetId: index, text: `section ${sectionNumber}` }, sectionNumber);
    assert.strictEqual(preview.text, "", "A reused historical number showed current destination text");
    assert.strictEqual(preview.heading, target.heading);
  }
  const ina101HNode = statutoryNode(hydratedSource, "1101", ["a", "15", "H"]);
  const ina101H2aReference = (ina101HNode.references || []).find(reference => reference.text === "(ii)(a)");
  assert(ina101H2aReference?.resolution === "local", "INA 101(a)(15)(H)(i)(b)'s reference to (ii)(a) is not classified as a local target.");
  const ina101H2aPreview = statutePreviewForReference(ina101H2aReference, "INA 101(a)(15)(H)(ii)(a)");
  assert(/agricultural labor/i.test(ina101H2aPreview.text) && !/other temporary service or labor/i.test(ina101H2aPreview.text), "INA 101(a)(15)(H)(ii)(a)'s popup is empty or includes neighboring item (b).");
  assert(ina101H2aPreview.previewHtml.includes("statute-reference-virtual") && ina101H2aPreview.previewHtml.includes("(a)"), "INA 101(a)(15)(H)(ii)(a) is still presented as absent from the local corpus.");
  const ina101M1Node = statutoryNode(hydratedSource, "1101", ["a", "15", "M", "i"]);
  const ina101M1Reference = (ina101M1Node.references || []).find(reference => reference.text === "(i)");
  assert(ina101M1Reference?.resolution === "local", "INA 101(a)(15)(M)(ii)'s reference to clause (i) is not classified as local.");
  const ina101M1Preview = statutePreviewForReference(ina101M1Reference, "INA 101(a)(15)(M)(i)");
  assert(/full course of study/i.test(ina101M1Preview.text), "INA 101(a)(15)(M)(i)'s popup omits clause (i).");
  assert(!/alien spouse and minor children/i.test(ina101M1Preview.text) && !/national of Canada or Mexico/i.test(ina101M1Preview.text), "INA 101(a)(15)(M)(i)'s popup still leaks clauses (ii) and (iii).");
  assert(!ina101M1Preview.previewHtml.includes("alien spouse and minor children") && !ina101M1Preview.previewHtml.includes("national of Canada or Mexico"), "INA 101(a)(15)(M)(i)'s formatted popup still contains its run-in siblings.");
  const locallyResolvedStatuteReferences = navigableReferences.filter(reference => reference.resolution === "local"
    && ["usc", "ina"].includes(reference.family)
    && statutoryNormPart(reference.targetTitle || 8) === "8"
    && reference.targetSection);
  const unavailableLocalStatutePreviews = [];
  for (const reference of locallyResolvedStatuteReferences) {
    const section = previewSectionMap.get(statutoryNormPart(reference.targetSection));
    const selection = statuteReferenceSelection(section, reference.targetPath || []);
    if (!selection || (selection.kind === "virtual" && !selection.segments.length)) {
      unavailableLocalStatutePreviews.push(`8 U.S.C. ${reference.targetSection}${statutoryCanonicalPath(reference.targetPath || [])}`);
      continue;
    }
    if (selection.kind === "virtual") assert(selection.segments.every(segment => testPathStartsWith(segment.path, selection.path)), `A virtual preview includes a sibling of 8 U.S.C. ${reference.targetSection}${statutoryCanonicalPath(reference.targetPath || [])}.`);
    if (selection.kind === "structural") assert(selection.segments.every(segment => segment.start >= selection.textEnd || testPathStartsWith(segment.path, selection.path)), `A structural preview includes a virtual sibling of 8 U.S.C. ${reference.targetSection}${statutoryCanonicalPath(reference.targetPath || [])}.`);
  }
  assert.deepStrictEqual(unavailableLocalStatutePreviews, [], `Locally resolved statutory references lack exact offline previews: ${[...new Set(unavailableLocalStatutePreviews)].join(", ")}`);
  const auditedLocalStatutePreviewReferences = locallyResolvedStatuteReferences.length;
  const formatStatutoryRunInText = extractedFunction(fallbackSource, "formatStatutoryRunInText", "renderHouseEditorialFootnotes", { statutoryRunInMarkers, escapeHtml: escapeStatutoryHtml, linkifyStatutoryText, legalCitationSelectionAttributes, legalUnitTriggerHtml, componentTokens: testComponentTokens, canonicalPath: statutoryCanonicalPath, resolvedRunInStatutePath, structuralStatutePathExists, normCitationPart: statutoryNormPart, JSON, Set, Number, String, Boolean });
  const scopeStatuteNodeAtPath = testStatuteNodeAtPath;
  const statuteScopeProjection = extractedFunction(fallbackSource, "statuteScopeProjection", "setSearchResults", {
    statuteReferenceSelection,
    String
  });
  const ina245c2Projection = statuteScopeProjection(section1255ForCompactPaths, ["c", "2"]);
  const ina245c2SearchText = ina245c2Projection.map(field => field.text).join(" ");
  assert.strictEqual(ina245c2Projection.length, 1, "A run-in item scope expanded to its entire structural parent.");
  assert(/unauthorized employment/i.test(ina245c2SearchText) && !/admitted in transit without visa/i.test(ina245c2SearchText), "INA 245(c)(2) scope includes text from neighboring run-in item (3), or omits its own text.");
  const scopedStatuteSearchTarget = extractedFunction(fallbackSource, "statuteSearchTarget", "statuteSectionAlternativesHtml", { normalize: searchNormalize, searchTextMatch, statuteScopeProjection });
  const scopedIna245c2Target = scopedStatuteSearchTarget(section1255ForCompactPaths, "unauthorized employment", ["c", "2"]);
  assert.deepStrictEqual(plain(scopedIna245c2Target.path), ["c", "2"], "A run-in scoped text match did not target the exact cited item.");
  assert.strictEqual(scopedStatuteSearchTarget(section1255ForCompactPaths, "admitted in transit without visa", ["c", "2"]), null, "A run-in scoped search matched text from the next numbered item.");
  const ina245cNode = scopeStatuteNodeAtPath(section1255ForCompactPaths, ["c"]);
  assert.strictEqual(searchNormalize(ina245cNode.text.slice(scopedIna245c2Target.match.start, scopedIna245c2Target.match.end)), "unauthorized employment", "A run-in scoped match lost its original source offsets for highlighting.");
  const ina101h1Projection = statuteScopeProjection(section1101ForCompactPaths, ["a", "15", "H", "i"]);
  const ina101h1SearchText = ina101h1Projection.map(field => field.text).join(" ");
  assert(/specialty occupation/i.test(ina101h1SearchText) && !/agricultural labor/i.test(ina101h1SearchText), "INA 101(a)(15)(H)(i) does not include its nested items or leaks into sibling clause (ii).");
  const ina101h2Projection = statuteScopeProjection(section1101ForCompactPaths, ["a", "15", "H", "ii"]);
  const ina101h2SearchText = ina101h2Projection.map(field => field.text).join(" ");
  assert(/agricultural labor/i.test(ina101h2SearchText) && !/as a trainee/i.test(ina101h2SearchText), "INA 101(a)(15)(H)(ii) does not include its nested items or leaks into sibling clause (iii).");
  const footnotedSection1154 = hydratedSource.title8.sections.find(section => section.section === "1154");
  const copiedSection1154 = statuteUnitText(footnotedSection1154, []);
  assert(copiedSection1154.includes("House editorial footnotes\nFootnotes embedded in original house.gov material, moved here for clarity"), "Statute copy text does not separate House editorial footnotes.");
  assert(/[¹²³⁴⁵⁶⁷⁸⁹]/.test(copiedSection1154), "Statute copy text does not retain superscript-style footnote markers.");
  for (const footnote of footnotedSection1154.houseEditorialFootnotes) assert(copiedSection1154.includes(`${footnote.number}. ${footnote.text}`), "A selected statute unit omitted its referenced House footnote text.");
  assert(fallbackSource.includes("body{margin:.65in;color:#111;background:#fff"), "Legal-unit printing does not force a light text-only page.");
  const statuteScrollCalls = [];
  const testNormalizeReadingOffsetPercent = value => Number.isFinite(Number(value)) ? Math.max(0, Math.min(100, Math.round(Number(value)))) : 3;
  const readingOffsetProfile = { preferences: { pageViewOffsetPercent: 3 } };
  const statuteReadingLine = extractedFunction(fallbackSource, "statuteReadingLine", "statuteJumpLine", {
    $: () => ({ getBoundingClientRect: () => ({ bottom: 100 }) }),
    els: { statuteNavigator: { hidden: false, getBoundingClientRect: () => ({ bottom: 150 }) } },
    profile: readingOffsetProfile,
    state: { focusedActivePaneId: null },
    normalizeReadingOffsetPercent: testNormalizeReadingOffsetPercent,
    window: { innerHeight: 950 },
    Math,
    Number
  });
  assert.strictEqual(statuteReadingLine(), 174, "The reading line must default to three percent of the usable viewport.");
  assert.strictEqual(statuteReadingLine(0), 150, "A zero-percent reading offset does not align with the top of the usable reader.");
  assert.strictEqual(statuteReadingLine(100), 950, "A 100-percent reading offset does not align with the bottom of the usable reader.");
  const focusedStatuteReadingLine = extractedFunction(fallbackSource, "statuteReadingLine", "statuteJumpLine", {
    focusedPaneById: () => ({ scrollRoot: { clientHeight: 600, getBoundingClientRect: () => ({ top: 100, height: 600 }) } }),
    state: { focusedActivePaneId: "focused-pane" },
    profile: readingOffsetProfile,
    normalizeReadingOffsetPercent: testNormalizeReadingOffsetPercent,
    window: { innerHeight: 950 },
    Math,
    Number
  });
  assert.strictEqual(focusedStatuteReadingLine(), 118, "A focused citation pane must use the shared three-percent reading line.");
  const statuteJumpLine = extractedFunction(fallbackSource, "statuteJumpLine", "scrollStatuteAnchorToReadingLine", { profile: readingOffsetProfile, statuteReadingLine });
  assert.strictEqual(statuteJumpLine(), 174, "Citation jumps must use the shared reading offset.");
  readingOffsetProfile.preferences.pageViewOffsetPercent = 40;
  assert.strictEqual(statuteJumpLine(), 470, "Changing the page-view offset did not move the jump line.");
  assert.strictEqual(statuteReadingLine(), 470, "Tracking and jumping must use the same line.");
  const statuteScrollWindow = { scrollY: 700, scrollX: 20, scrollTo: options => statuteScrollCalls.push(options) };
  const legalReaderScrollAnimations = new WeakMap(), legalReaderScrollRevisions = new WeakMap(), statuteAnimationFrames = new Map();
  let statuteAnimationFrameId = 0;
  const requestStatuteAnimationFrame = callback => { statuteAnimationFrames.set(++statuteAnimationFrameId, callback); return statuteAnimationFrameId; };
  const cancelLegalReaderScroll = extractedFunction(fallbackSource, "cancelLegalReaderScroll", "animateLegalReaderScroll", {
    window: statuteScrollWindow, legalReaderScrollAnimations, legalReaderScrollRevisions, cancelAnimationFrame: id => statuteAnimationFrames.delete(id)
  });
  const animateLegalReaderScroll = extractedFunction(fallbackSource, "animateLegalReaderScroll", "scrollStatuteAnchorToReadingLine", {
    window: statuteScrollWindow, legalReaderScrollAnimations, performance: { now: () => 0 }, Math, requestAnimationFrame: requestStatuteAnimationFrame
  });
  animateLegalReaderScroll(statuteScrollWindow, 1000, 20);
  statuteAnimationFrames.get(statuteAnimationFrameId)(100);
  assert(statuteScrollCalls.at(-1).top > 700 && statuteScrollCalls.at(-1).top < 1000, "The controlled animation must move toward its absolute destination.");
  const staleAnimationStep = statuteAnimationFrames.get(statuteAnimationFrameId);
  cancelLegalReaderScroll();
  const callsAtCancellation = statuteScrollCalls.length;
  staleAnimationStep(650);
  assert.strictEqual(statuteScrollCalls.length, callsAtCancellation, "A canceled animation frame must never resume the previous jump.");
  animateLegalReaderScroll(statuteScrollWindow, 1000, 20);
  statuteAnimationFrames.get(statuteAnimationFrameId)(650);
  assert.deepStrictEqual(plain(statuteScrollCalls.at(-1)), { top: 1000, left: 20, behavior: "instant" }, "The controlled animation must finish at the exact destination.");
  statuteScrollCalls.length = 0;
  const controlledScroll = (root, top, left) => statuteScrollCalls.push({ top, left, behavior: "controlled" });
  const scrollStatuteAnchorToReadingLine = extractedFunction(fallbackSource, "scrollStatuteAnchorToReadingLine", "currentStatutePathAtReadingLine", {
    statuteJumpLine: () => 200,
    animatedCitationJumpsEnabled: () => true,
    cancelLegalReaderScroll,
    animateLegalReaderScroll: controlledScroll,
    window: statuteScrollWindow,
    Math
  });
  scrollStatuteAnchorToReadingLine({ getBoundingClientRect: () => ({ top: 500 }) });
  assert.deepStrictEqual(plain(statuteScrollCalls.splice(0)), [{ top: 700, left: 20, behavior: "instant" }, { top: 1000, left: 20, behavior: "controlled" }], "Statute navigation must cancel the old animation and align the new anchor using its actual scroll position.");
  scrollStatuteAnchorToReadingLine({ getBoundingClientRect: () => ({ top: 500 }) }, true);
  assert.deepStrictEqual(plain(statuteScrollCalls.pop()), { top: 1000, left: 20, behavior: "instant" }, "Live CFR typing does not override CSS smooth scrolling for the latest selection.");
  statuteScrollCalls.length = 0;
  const instantStatuteAnchorToReadingLine = extractedFunction(fallbackSource, "scrollStatuteAnchorToReadingLine", "currentStatutePathAtReadingLine", {
    statuteJumpLine: () => 200,
    animatedCitationJumpsEnabled: () => false,
    cancelLegalReaderScroll,
    window: statuteScrollWindow,
    Math
  });
  instantStatuteAnchorToReadingLine({ getBoundingClientRect: () => ({ top: 500 }) });
  assert.deepStrictEqual(plain(statuteScrollCalls.pop()), { top: 1000, left: 20, behavior: "instant" }, "Disabling animated citation jumps did not switch reader navigation to an immediate jump.");
  statuteScrollCalls.length = 0;
  const paneScrollCalls = [];
  const paneScrollRoot = { scrollTop: 100, scrollLeft: 12, scrollTo: options => paneScrollCalls.push(options) };
  const paneAnchorToReadingLine = extractedFunction(fallbackSource, "scrollStatuteAnchorToReadingLine", "currentStatutePathAtReadingLine", {
    state: { focusedActivePaneId: "reader" }, focusedPaneById: () => ({ scrollRoot: paneScrollRoot }),
    statuteJumpLine: () => 200, animatedCitationJumpsEnabled: () => true,
    cancelLegalReaderScroll, window: statuteScrollWindow, Math
  });
  paneAnchorToReadingLine({ getBoundingClientRect: () => ({ top: 350 }) });
  assert.deepStrictEqual(plain(paneScrollCalls), [{ top: 100, left: 12, behavior: "instant" }, { top: 250, left: 12, behavior: "instant" }], "Focused-pane jumps must measure from the pane's actual scroll position and preserve horizontal scrolling.");
  assert(fallbackSource.includes("html.instant-citation-jumps { scroll-behavior: auto; }") && /syncCitationJumpAnimationPreference\(\);\s+syncAppearanceControls\(\);\s+updateCorpusStatus\(\);/.test(fallbackSource), "The immediate citation-jump preference is not applied before startup navigation.");
  let renderedStatuteTarget = null;
  let renderedSearchMatch = null;
  const sectionAnchor = { id: "section-anchor" };
  const targetAnchor = { id: "target-anchor" };
  const alignedAnchors = [];
  const anchorRestoreState = { restoringLegalHistory: false };
  const scrollToRenderedStatuteTarget = extractedFunction(fallbackSource, "scrollToRenderedStatuteTarget", "scrollToRenderedCfrTarget", {
    state: anchorRestoreState,
    $: (selector, root) => selector === "[data-statute-search-match]" ? renderedSearchMatch : selector === ".statutory-node.target, .statutory-node.search-target" ? renderedStatuteTarget : selector === ".statutory-line" ? targetAnchor : selector === "[data-statute-start]" ? sectionAnchor : null,
    els: { detail: {} },
    scrollStatuteAnchorToReadingLine: anchor => alignedAnchors.push(anchor)
  });
  scrollToRenderedStatuteTarget();
  assert.strictEqual(alignedAnchors.pop(), sectionAnchor, "A section-level citation did not align the top of the newly rendered statute.");
  renderedStatuteTarget = {};
  scrollToRenderedStatuteTarget();
  assert.strictEqual(alignedAnchors.pop(), targetAnchor, "A nested citation did not align its statutory line to the reading line.");
  renderedSearchMatch = { id: "search-match-anchor" };
  scrollToRenderedStatuteTarget();
  assert.strictEqual(alignedAnchors.pop(), renderedSearchMatch, "A U.S. Code text search did not align the matching term to the reading line.");
  let renderedCfrSearchMatch = null;
  let renderedCfrCitationTarget = null;
  const cfrStartAnchor = { id: "cfr-start-anchor" };
  const scrollToRenderedCfrTarget = extractedFunction(fallbackSource, "scrollToRenderedCfrTarget", "renderStatutoryNode", {
    state: anchorRestoreState,
    $: selector => selector === "[data-cfr-search-match], [data-statute-search-match]" ? renderedCfrSearchMatch
      : selector === ".cfr-unit-wrapper.target, .cfr-block.target" ? renderedCfrCitationTarget
        : selector === "[data-cfr-start]" ? cfrStartAnchor : null,
    els: { detail: {} },
    scrollStatuteAnchorToReadingLine: anchor => alignedAnchors.push(anchor)
  });
  scrollToRenderedCfrTarget();
  assert.strictEqual(alignedAnchors.pop(), cfrStartAnchor, "A section-level CFR citation did not align the start of the rendered regulation.");
  renderedCfrCitationTarget = { id: "cfr-citation-target" };
  scrollToRenderedCfrTarget();
  assert.strictEqual(alignedAnchors.pop(), renderedCfrCitationTarget, "A nested CFR citation did not align the requested unit to the reading line.");
  renderedCfrSearchMatch = { id: "cfr-search-match" };
  scrollToRenderedCfrTarget();
  assert.strictEqual(alignedAnchors.pop(), renderedCfrSearchMatch, "A CFR text search did not take precedence over the citation target when scrolling.");
  anchorRestoreState.restoringLegalHistory = true;
  scrollToRenderedStatuteTarget();
  scrollToRenderedCfrTarget();
  assert.strictEqual(alignedAnchors.length, 0, "Default citation scrolling must not overwrite restored history reading positions.");
  const scrollSection1101 = fullSource.title8.sections.find(section => section.section === "1101");
  const scrollHistoryState = {
    view: "search",
    statuteNavigationFrame: 17,
    statuteNavigationKind: "usc",
    statuteNavigationSectionId: scrollSection1101.id,
    statuteNavigationPath: ["a"],
    statuteNavigationHistory: [
      { sectionId: scrollSection1101.id, path: ["a", "1"] },
      { sectionId: fullSource.title8.sections.find(section => section.section === "1157").id, path: ["e"] }
    ],
    statuteNavigationHistoryIndex: 1
  };
  const renderedScrollPaths = [];
  let readerLoading = false;
  const updateStatuteNavigationFromScroll = extractedFunction(fallbackSource, "updateStatuteNavigationFromScroll", "scheduleStatuteNavigationUpdate", {
    legalReaderBusy: () => readerLoading,
    state: scrollHistoryState,
    syncMainReaderActionTarget: () => {},
    isMainLegalReader: () => false,
    els: { statuteNavigator: { hidden: false } },
    corpus: fullSource,
    currentStatutePathAtReadingLine: () => ["a", "15"],
    normCitationPart: value => String(value || "").toLowerCase(),
    renderStatuteNavigation: (section, pathParts) => renderedScrollPaths.push({ sectionId: section.id, path: [...pathParts] }),
    syncSearchToScrolledLegalLocation: () => {},
    JSON
  });
  const scrollHistoryBefore = JSON.stringify(scrollHistoryState.statuteNavigationHistory);
  updateStatuteNavigationFromScroll();
  assert.deepStrictEqual(plain(renderedScrollPaths), [{ sectionId: scrollSection1101.id, path: ["a", "15"] }], "Scrolling did not refresh the visible statute breadcrumb.");
  assert.strictEqual(JSON.stringify(scrollHistoryState.statuteNavigationHistory), scrollHistoryBefore, "A scroll-driven breadcrumb change was incorrectly added to statute history.");
  assert.strictEqual(scrollHistoryState.statuteNavigationHistoryIndex, 1, "A scroll-driven breadcrumb change moved the statute history cursor.");
  readerLoading = true;
  renderedScrollPaths.length = 0;
  updateStatuteNavigationFromScroll();
  assert.deepStrictEqual(renderedScrollPaths, [], "A partial reader synchronized its citation using the outgoing navigation state.");

  const statuteNormPart = value => String(value || "").normalize("NFKD").replace(/[^A-Za-z0-9]/g, "").toLowerCase();
  const statuteNormalize = value => String(value || "").normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const statuteUscToIna = new Map();
  for (const row of fullSource.inaCrosswalk) if (row.uscSection && !statuteUscToIna.has(statuteNormPart(row.uscSection))) statuteUscToIna.set(statuteNormPart(row.uscSection), row);
  const collectTestStructuralPaths = (nodes, pathParts = [], output = []) => {
    for (const node of nodes || []) {
      const current = [...pathParts, String(node.label)];
      output.push(current);
      collectTestStructuralPaths(node.children, current, output);
    }
    return output;
  };
  const statuteNavigation = statuteNavigationFunctions(fallbackSource, {
    corpus: fullSource,
    sectionMap: previewSectionMap,
    uscToIna: statuteUscToIna,
    knownUscCitationPaths: compactKnownUscPaths,
    knownInaCitationPaths: compactKnownInaPaths,
    collectStructuralCitationPaths: collectTestStructuralPaths,
    normCitationPart: statuteNormPart,
    normalize: statuteNormalize,
    truncate: (value, length = 180) => String(value || "").length > length ? `${String(value).slice(0, length - 1)}…` : String(value || "")
  });
  const section1101 = fullSource.title8.sections.find(section => section.section === "1101");
  const ina101Segments = statuteNavigation.statuteNavigationSegments(section1101, ["a", "15"]);
  assert.deepStrictEqual(plain(ina101Segments.map(segment => segment.label)), ["Subsection", "Paragraph"]);
  const subsectionChoices = ina101Segments.find(segment => segment.label === "Subsection").options.map(option => option.value);
  assert(subsectionChoices.includes("(a)") && subsectionChoices.includes("(b)") && subsectionChoices.includes("(c)"), "Subsection navigation does not list true siblings.");
  const paragraphChoices = ina101Segments.find(segment => segment.label === "Paragraph").options.map(option => option.value);
  assert(paragraphChoices.includes("(1)") && paragraphChoices.includes("(15)") && paragraphChoices.includes("(52)"), "INA 101(a) paragraph navigation does not list true siblings.");
  const sectionChildMenu = statuteNavigation.statuteChildNavigationSegment(section1101, []);
  assert(sectionChildMenu?.options.length > 1 && sectionChildMenu.label === "Subsections", "A statute section with multiple immediate children does not expose its child menu.");
  const singleChildSection = { id: "single-child", body: [{ label: "a", text: "Only child", children: [] }] };
  assert.strictEqual(statuteNavigation.statuteChildNavigationSegment(singleChildSection, []), null, "A pointless child menu is shown when only one deeper unit is available.");
  const h1bSegments = statuteNavigation.statuteNavigationSegments(section1101, ["a", "15", "H", "i", "b"]);
  assert.deepStrictEqual(plain(h1bSegments.slice(-3).map(segment => segment.label)), ["Subparagraph", "Clause", "Subclause"], "Indexed H-1B run-in levels are missing from statute navigation.");
  assert(h1bSegments.at(-1).options.some(option => option.value === "(b)" && option.current), "The H-1B run-in subclause is not selected in its navigation menu.");
  const genericLevelSegments = statuteNavigation.statuteNavigationSegments(section1101, ["a", "15", "O", "ii", "III", "a"]);
  assert.strictEqual(genericLevelSegments.at(-1).label, "Level", "A generic House <level> was mislabeled from its hierarchy depth.");
  assert(!genericLevelSegments.some(segment => /Level\s+\d/.test(segment.label)), "The navigator still invents numbered level names.");
  const itemSegments = statuteNavigation.statuteNavigationSegments(section1101, ["a", "15", "T", "i", "III", "aa"]);
  assert.strictEqual(itemSegments.at(-1).label, "Item", "A House <item> did not retain its source unit name.");
  const section1153 = fullSource.title8.sections.find(section => section.section === "1153");
  const subitemSegments = statuteNavigation.statuteNavigationSegments(section1153, ["b", "5", "B", "ii", "IV", "aa", "AA"]);
  assert.strictEqual(subitemSegments.at(-1).label, "Subitem", "A House <subitem> did not retain its source unit name.");
  const section1401 = fullSource.title8.sections.find(section => section.section === "1401");
  const hierarchyNodes = [...hierarchyModel.authorityHierarchyNodes.values()];
  const hierarchyChild = (parent, kind, number) => (parent.children || []).map(id => hierarchyModel.authorityHierarchyNodes.get(id)).find(node => node?.kind === kind && statuteNormPart(node.number) === statuteNormPart(number));
  const uscTitle8Node = hierarchyModel.authorityHierarchyNodes.get("usc:title:8");
  const houseXml = fs.readFileSync(path.join(root, full.corpus.sources.title8.sourceArtifact), "utf8");
  const houseChapterDispositions = {};
  for (const row of houseXml.matchAll(/<tocItem>([\s\S]*?)<\/tocItem>/g)) {
    const chapter = row[1].match(/href="\/us\/usc\/t8\/ch(\d+)"/);
    const label = row[1].match(/\[([^\]]+)\]/);
    if (chapter && label) houseChapterDispositions[chapter[1]] = label[1];
  }
  assert.deepStrictEqual(CHAPTER_DISPOSITIONS, houseChapterDispositions, "Chapter disposition labels differ from the captured House table of contents.");
  assert.deepStrictEqual(full.corpus.title8.chapterDispositions, houseChapterDispositions, "Chapter labels were lost during corpus delivery packing.");
  assert.strictEqual(uscTitle8Node.children.length, 16, "The Title 8 homepage must include all sixteen chapters.");
  for (const id of uscTitle8Node.children) {
    const node = hierarchyModel.authorityHierarchyNodes.get(id);
    const chapterSections = full.corpus.title8.sections.filter(section => String(section.breadcrumb?.[0]?.number) === node.number);
    assert.strictEqual(node.status || "", statuteStatusRules.aggregateSections(chapterSections), `Chapter ${node.number} does not show status only when all individual sections agree.`);
    assert.strictEqual(node.dispositionLabel || "", houseChapterDispositions[node.number] || "", `Chapter ${node.number} lost the House's table-of-contents label.`);
    assert.strictEqual(Boolean(node.containsIna), node.number === "12", `Chapter ${node.number} has incorrect INA membership.`);
  }
  assert.deepStrictEqual(plain(hierarchyModel.authorityHierarchyNodes.get("usc:section:8-1101").inaSections), ["101"]);
  assert.deepStrictEqual(plain(hierarchyModel.authorityHierarchyNodes.get("usc:section:8-1101").inaNoteSections), ["404", "405", "406", "407"]);
  assert.deepStrictEqual(plain(hierarchyModel.authorityHierarchyNodes.get("usc:section:8-1252c").inaSections), [], "An unmapped Title 8 provision must not acquire INA membership from its chapter.");
  const uscChapter12Node = hierarchyChild(uscTitle8Node, "chapter", "12");
  const uscSubchapterIIINode = hierarchyChild(uscChapter12Node, "subchapter", "III");
  const uscPartINode = hierarchyChild(uscSubchapterIIINode, "part", "I");
  assert(uscChapter12Node && uscSubchapterIIINode && uscPartINode, "The normalized U.S.C. hierarchy omits Chapter 12 → Subchapter III → Part I.");
  assert(hierarchyChild(uscPartINode, "section", "1401")?.readerTarget?.id === section1401.id, "U.S.C. Part I does not expose § 1401 as an exact reader leaf.");
  assert.strictEqual(hierarchyParsing.parseUscHierarchy("Chapter 12 Subchapter III Part I").hierarchyNodeId, uscPartINode.id, "A canonical U.S.C. hierarchy query does not open Part I's page.");
  assert.strictEqual(hierarchyParsing.parseUscHierarchy("Ch. 12 Subch. III Pt. I").hierarchyNodeId, uscPartINode.id, "Abbreviated U.S.C. hierarchy units are not normalized.");
  const inaTitleIINode = hierarchyModel.authorityHierarchyNodes.get("ina:title:II");
  assert.deepStrictEqual(plain(inaTitleIINode.children.map(id => hierarchyModel.authorityHierarchyNodes.get(id).number)), ["1", "2", "3", "4", "5", "6", "7", "8", "9"], "INA Title II does not preserve all nine official Chapters in order.");
  assert(hierarchyModel.authorityHierarchyNodes.get("ina:title:I").children.every(id => hierarchyModel.authorityHierarchyNodes.get(id).kind === "section"), "INA Title I incorrectly invents a Chapter level.");
  const hierarchyExpandableNodeIds = extractedFunction(fallbackSource, "hierarchyExpandableNodeIds", "renderHierarchyRows", {
    authorityHierarchyNodes: hierarchyModel.authorityHierarchyNodes
  });
  const inaRootNode = hierarchyModel.authorityHierarchyNodes.get("ina:root");
  const expandedInaRootIds = hierarchyExpandableNodeIds(inaRootNode.children);
  assert(expandedInaRootIds.includes(inaTitleIINode.id), "Expand All does not open INA Title II from the INA root page.");
  assert(inaTitleIINode.children.every(id => expandedInaRootIds.includes(id)), "Expand All does not also open every Chapter menu beneath INA Title II.");
  assert(expandedInaRootIds.every(id => hierarchyModel.authorityHierarchyNodes.get(id)?.children?.length), "Expand All records non-expandable hierarchy leaves as open menus.");
  assert(expandedInaRootIds.indexOf(inaTitleIINode.id) < expandedInaRootIds.indexOf(inaTitleIINode.children[0]), "Expand All does not preserve parent-before-descendant hierarchy order.");
  const expandableCfrRootNode = hierarchyModel.authorityHierarchyNodes.get("cfr:root");
  const expandedCfrRootIds = hierarchyExpandableNodeIds(expandableCfrRootNode.children);
  assert(expandableCfrRootNode.children.every(id => expandedCfrRootIds.includes(id)), "Expand All does not open every available Title from the CFR root page.");
  assert(expandedCfrRootIds.some(id => hierarchyModel.authorityHierarchyNodes.get(id)?.kind === "part"), "Expand All does not recursively expose CFR children below the available Title menus.");
  const hierarchyStatusReplacesHeading = extractedFunction(fallbackSource, "hierarchyStatusReplacesHeading", "hierarchyStatusBadge", {
    normalize: searchNormalize,
    statuteStatusLabel
  });
  const hierarchyStatusBadge = extractedFunction(fallbackSource, "hierarchyStatusBadge", "hierarchyExpandableNodeIds", {
    escapeHtml: escapeStatutoryHtml,
    INASearchStatuteStatus: statuteStatusRules,
    statuteStatusLabel
  });
  const chapter12Badges = hierarchyStatusBadge(uscChapter12Node);
  assert(chapter12Badges.includes(">Contains INA</span>") && !chapter12Badges.includes(">Contains INA provisions</span>"));
  assert(!chapter12Badges.includes(">Repealed</span>"), "A current chapter must not inherit a descendant's repeal status.");
  const section1101Badges = hierarchyStatusBadge(hierarchyModel.authorityHierarchyNodes.get("usc:section:8-1101"));
  assert(section1101Badges.includes(">INA 101</span>") && section1101Badges.includes(">INA notes</span>"));
  assert(section1101Badges.includes("INA 404, 405, 406, 407 appears in statutory notes"), "Note-only INA mappings need a separate explanation.");
  const statusOnlyHierarchyNodes = hierarchyNodes.filter(node => node.kind === "section" && hierarchyStatusReplacesHeading(node));
  assert(!hierarchyStatusReplacesHeading(hierarchyModel.authorityHierarchyNodes.get("ina:section:321")), "An original INA title was hidden behind its status.");
  const startupViewRuntime = {};
  vm.runInNewContext(fs.readFileSync(path.join(root, "src/INASearch-Startup.js"), "utf8"), startupViewRuntime);
  const hierarchyTocFootnoteMarkers = extractedFunction(fallbackSource, "hierarchyTocFootnoteMarkers", "renderHierarchyTocNotes", { escapeHtml: escapeStatutoryHtml });
  const renderHierarchyTocNotes = extractedFunction(fallbackSource, "renderHierarchyTocNotes", "renderHierarchyDivisionNotes", { escapeHtml: escapeStatutoryHtml });
  const hierarchyNoteEntries = extractedFunction(fallbackSource, "hierarchyNoteEntries", "hierarchyNoteMarkers", { titleCaseTopic: value => value });
  const hierarchyNoteMarkers = extractedFunction(fallbackSource, "hierarchyNoteMarkers", "renderHierarchyNoteContent", { hierarchyNoteEntries, escapeHtml: escapeStatutoryHtml });
  const renderStatusOnlyHierarchyRows = extractedFunction(fallbackSource, "renderHierarchyRows", "hierarchyPageNodeIds", {
    INASearchStartup: startupViewRuntime.INASearchStartup,
    authorityHierarchyNodes: hierarchyModel.authorityHierarchyNodes,
    state: { hierarchyExpanded: new Set() },
    escapeHtml: escapeStatutoryHtml,
    navigationTitleCase: value => value,
    hierarchyRowCitation: node => `INA ${node.number}`,
    hierarchyNodeCitation: node => node.query || `INA ${node.number}`,
    hierarchyStatusReplacesHeading,
    hierarchyStatusBadge,
    hierarchyTocFootnoteMarkers,
    hierarchyNoteMarkers,
    renderHierarchyTocNotes
  });
  const statusOnlyHierarchyMarkup = renderStatusOnlyHierarchyRows(statusOnlyHierarchyNodes.map(node => node.id));
  assert((statusOnlyHierarchyMarkup.match(/hierarchy-status hierarchy-status-title (?:repealed|transferred|omitted)/g) || []).length === statusOnlyHierarchyNodes.length, "A status-only section does not place its existing styled warning in the title column.");
  assert(!statusOnlyHierarchyMarkup.includes('<span class="hierarchy-heading">Repealed</span>') && !statusOnlyHierarchyMarkup.includes('<span class="hierarchy-heading">Transferred</span>'), "A status-only section still repeats Repealed or Transferred as an unstyled title.");
  for (const number of ["210A", "242A", "242B", "295", "321", "323", "345", "348", "350", "352", "353", "354", "355", "401", "402", "404"]) {
    const node = hierarchyModel.authorityHierarchyNodes.get(`ina:section:${number}`);
    const markup = renderStatusOnlyHierarchyRows([node.id]);
    assert(markup.indexOf('class="hierarchy-citation"') < markup.indexOf('class="hierarchy-status '), `${number}: status precedes citation`);
    assert(markup.indexOf('class="hierarchy-status ') < markup.indexOf('class="hierarchy-heading"'), `${number}: status must precede original title`);
    assert(markup.includes(escapeStatutoryHtml(node.heading)), `${number}: original title is missing`);
    if (number === "242A") assert(markup.includes("Transferred to INA 238"));
  }
  for (const [section, chapter] of [["242A", "5"], ["242B", "5"], ["295", "9"]]) {
    const node = hierarchyModel.authorityHierarchyNodes.get(`ina:section:${section}`);
    assert(node && hierarchyModel.authorityHierarchyNodes.get(node.parentId)?.number === chapter, `Former INA ${section} is not retained in Chapter ${chapter}.`);
  }
  assert.strictEqual(hierarchyModel.authorityHierarchyNodes.get("ina:section:401")?.status, "repealed");
  assert.strictEqual(hierarchyModel.authorityHierarchyNodes.get("ina:section:403")?.status, "omitted");
  assert(hierarchyStatusBadge(hierarchyModel.authorityHierarchyNodes.get("ina:section:403")).includes("Omitted"), "The no-equivalent marker must not hide omitted status.");
  assert.strictEqual(hierarchyModel.authorityHierarchyNodes.get("ina:section:404")?.marker, "note-only", "The INA hierarchy lost its note-only marker.");
  assert.strictEqual(hierarchyModel.authorityHierarchyNodes.get("ina:section:401")?.readerTarget?.id, "8-1106", "INA 401 lacks its historical reader target.");
  assert.strictEqual(hierarchyNodes.filter(node => node.authority === "ina" && node.kind === "section").length, 183, "The normalized INA hierarchy does not preserve all 183 crosswalk entries.");
  assert(!hierarchyModel.authorityHierarchyNodes.has("ina:supplement:8-1252c"), "1252c must not be added to the INA table of contents.");
  assert(!hierarchyNodes.some(node => node.id.startsWith("ina:") && node.readerTarget?.id === "8-1252c"));
  assert(hierarchyModel.authorityHierarchyNodes.has("usc:section:8-1252c"), "1252c must remain in the U.S. Code hierarchy.");
  assert(!hierarchyModel.authorityHierarchyNodes.has("ina:section:242C"));
  const cfr274aNode = hierarchyModel.authorityHierarchyNodes.get(hierarchyModel.cfrPartHierarchyNode.get("8:274a"));
  const cfrSubpartANode = hierarchyChild(cfr274aNode, "subpart", "A");
  assert(cfr274aNode?.kind === "part" && cfrSubpartANode && hierarchyChild(cfrSubpartANode, "section", "274a.1"), "The CFR hierarchy omits Part 274A → Subpart A → § 274a.1.");
  assert.strictEqual(hierarchyParsing.parseCfrHierarchy(8, "Chapter I Subchapter B Part 274A Subpart A").hierarchyNodeId, cfrSubpartANode.id, "A canonical CFR hierarchy query does not open Subpart A's page.");
  assert.strictEqual(hierarchyParsing.parseCfrHierarchy(8, "Ch. I Subch. B Pt. 274A Subpt. A").hierarchyNodeId, cfrSubpartANode.id, "Abbreviated CFR hierarchy units are not normalized.");
  assert.strictEqual(hierarchyParsing.parseCfrHierarchy(8, "Subpart A").level, "hierarchy-matches", "An ambiguous incomplete CFR hierarchy citation guesses one branch instead of listing matching pages.");
  const navigationClickSource = fallbackSource.slice(fallbackSource.indexOf("function handleStatuteNavigatorClick"), fallbackSource.indexOf("function attachEvents"));
  assert(navigationClickSource.includes("[data-hierarchy-open]") && navigationClickSource.includes("navigateHierarchyNode") && !navigationClickSource.includes("data-statute-nav-prefix"), "Hierarchy choices do not navigate directly to an index page or reader leaf.");
  assert(navigationClickSource.includes("[data-statute-authority-cycle]") && navigationClickSource.includes("setStatuteHierarchyAuthority"), "The compact INA/U.S.C. hierarchy cycle control is not wired to the statute navigator.");
  assert(!navigationClickSource.includes("[data-navigation-depth-value]") && !fallbackSource.includes('id="mainNavigationDepthControls"'), "The retired top-bar unit-depth dropdown is still present or wired.");
  assert(fallbackSource.includes("function hierarchyChildNavigationSegment") && fallbackSource.includes("segments.push(childSegment)"), "Opening a hierarchy page does not also expose its immediate children in the navigation bar.");
  assert(fallbackSource.includes("function statuteChildNavigationSegment") && fallbackSource.includes("function cfrChildNavigationSegment"), "Reader jumps do not spawn immediate-child navigation lists for statutes and regulations.");
  assert((fallbackSource.match(/visiblePath\.length < depth \? (?:statute|cfr)ChildNavigationSegment/g) || []).length === 2, "A reader can expose a child menu deeper than its configured smallest navigation unit.");
  assert(fallbackSource.includes('id="statuteNavigationDepthSelect"') && fallbackSource.includes('id="cfrNavigationDepthSelect"'), "The statute and CFR unit-depth preferences were not moved into Settings.");
  assert(fallbackSource.includes('on(els.statuteNavigationDepthSelect, "change"') && fallbackSource.includes('on(els.cfrNavigationDepthSelect, "change"'), "The Settings unit-depth selectors are not wired to their persisted preferences.");
  assert(fallbackSource.includes('id="mainShareButton"') && fallbackSource.includes('.main-share-button {') && fallbackSource.includes('.main-share-icon {'), "The former unit-depth space does not contain the icon-only global share control.");
  assert(fallbackSource.includes("STATUTE_NAVIGATION_DEPTHS") && fallbackSource.includes("CFR_NAVIGATION_DEPTHS"), "The navigation bar lacks separate persisted statute and regulation depth options.");
  assert(fallbackSource.includes('statutoryNavigationSystem: "ina"') && fallbackSource.includes('statuteSectionDisplay: "hierarchy"') && fallbackSource.includes("automaticStatutoryNavigationSystem: false") && fallbackSource.includes("splitAuthoritySearchPanes: false") && fallbackSource.includes('legalNavigatorVisibility: "single"') && fallbackSource.includes("scrollUpdatesSearch: false") && fallbackSource.includes("pageViewOffsetPercent: DEFAULT_READING_OFFSET_PERCENT") && fallbackSource.includes("mainNavigatorCollapsed: false") && fallbackSource.includes("expandSearchResultsByDefault: true") && fallbackSource.includes("showCfrChapterSubchapterInSearchHierarchy: false") && fallbackSource.includes("syncCfrCommonDepthFromStatute: true") && fallbackSource.includes("persistInlineReferenceInsertions: false") && fallbackSource.includes("animatedCitationJumps: true"), "Viewer and navigation preference defaults do not match the overhaul contract.");
  assert(!fallbackSource.includes("navigationUpdatesSearch: true"), "The retired explicit-navigation synchronization preference remains in defaults.");
  assert(fallbackSource.includes("syncSearchToScrolledLegalLocation(\"statute\"") && fallbackSource.includes("syncSearchToScrolledLegalLocation(\"cfr\""), "Scroll-follow mode is not connected to both statutory and regulatory readers.");
  const scrollSearchSyncSource = fallbackSource.slice(fallbackSource.indexOf("function syncSearchToScrolledLegalLocation"), fallbackSource.indexOf("function updateStatuteNavigationFromScroll"));
  assert(scrollSearchSyncSource.includes("const resolvedCitation = parseCitation(query);") && !scrollSearchSyncSource.includes("parseCitation(displayedQuery)"), "A compact display citation can replace the exact legal target during scroll synchronization.");
  const emptyRunSearchSource = fallbackSource.slice(fallbackSource.indexOf("function runSearch("), fallbackSource.indexOf("function shouldDeferBroadSearch"));
  assert(emptyRunSearchSource.includes("if (!state.query && !state.searchScopeActive)") && emptyRunSearchSource.includes("openClearedSearchHierarchy();"), "Erasing the complete search citation does not open the INA root hierarchy.");
  assert(fallbackSource.includes('id="focusedCitationWorkspace"') && fallbackSource.includes('id="focusedCitationPanes"') && fallbackSource.includes("focused-citation-pane-scroll"), "The focused comparison workspace or its independent reader scrollers are missing.");
  assert(fallbackSource.includes("parseFocusedCitationInput(state.query, state.focusedCitationMode)") && fallbackSource.includes("enterFocusedCitationMode(focusedCitations, { resetHistories: true })"), "Comma-separated citations are not routed ahead of full search scoring or retained while a new pane is being typed.");
  assert(fallbackSource.includes('[data-pane-layout="three"] > .focused-citation-pane:first-child') && fallbackSource.includes('[data-pane-layout="many"] { grid-template-columns: repeat(3'), "Three-pane comparison does not feature the first pane above two readers, or five-plus comparison does not switch to three columns.");
  assert(fallbackSource.includes('body.focused-citation-mode { display: flex; flex-direction: column; height: 100dvh; min-height: 0; overflow: hidden; }'), "Focused comparison still allows the window to scroll beyond the pane workspace.");
  assert(fallbackSource.includes('body.focused-citation-mode .app-shell { flex: 1 1 0;') && fallbackSource.includes('.focused-citation-workspace { width: 100%; height: 100%;'), "Focused comparison does not consume exactly the viewport space remaining below the application header.");
  assert(fallbackSource.includes('grid-template-rows: repeat(var(--focused-pane-rows, 2), minmax(0, 1fr))') && fallbackSource.includes('focusedCitationPaneRows(next.length)'), "Five-plus citation layouts do not divide their fixed viewport height among all reader rows.");
  assert(!fallbackSource.includes('.focused-citation-pane { height: max(460px, 68dvh); }') && !fallbackSource.includes('--focused-viewer-height: max(430px'), "A responsive rule still makes each citation pane consume most of a viewport independently.");
  assert(fallbackSource.includes("focusedCitationPaneLayout(next.length)") && fallbackSource.includes("delete els.focusedCitationPanes.dataset.paneLayout"), "Focused pane layout state is not updated and cleared with the current citation count.");
  assert(fallbackSource.includes("function captureFocusedPaneReadingAnchor") && fallbackSource.includes("function restoreFocusedPaneReadingAnchor"), "Focused panes do not preserve a semantic legal-text anchor across layout changes.");
  assert(fallbackSource.includes("const layoutAnchors = new Map()") && fallbackSource.includes("restoreFocusedPaneReadingAnchor(pane, layoutAnchors.get(pane.id))"), "Moving panes between comparison layouts does not restore their previous legal reading positions.");
  assert(fallbackSource.includes("const focusedResizeAnchors = new Map()") && fallbackSource.includes("focusedResizeAnchors.get(pane.id)"), "Window resizing does not restore each focused pane's legal reading position.");
  const navigatorVisibilitySource = fallbackSource.slice(fallbackSource.indexOf("function legalNavigatorVisibleForCurrentContext"), fallbackSource.indexOf("function syncMainToolbarMode"));
  assert(navigatorVisibilitySource.includes('mode === "never"') && navigatorVisibilitySource.includes('mode === "all"') && navigatorVisibilitySource.includes("focusedCitationRecord(state.citation)"), "Legal navigator visibility does not implement Never, Single reader, and All legal views.");
  assert(fallbackSource.includes('label: childLabel,\n        value: ""') && (fallbackSource.match(/value: "", options/g) || []).length >= 2, "Immediate-child navigation menus still display child counts that can be confused with citation units.");
  assert(fallbackSource.includes('if (!instant && !focusedPane && animatedCitationJumpsEnabled()) animateLegalReaderScroll('), "Focused panes or disabled citation animation do not position requested units synchronously.");
  assert(fallbackSource.includes("withFocusedCitationPane(pane, () => handleStatuteNavigatorClick(event))") && fallbackSource.includes("focusedPaneForElement(event.target)"), "Focused panes do not route navigation and reader interactions through their own state contexts.");
  const emptyHierarchyQueries = [];
  const emptyHierarchyState = { statuteHierarchyAuthority: "usc" };
  const emptyHierarchyNodes = new Map([
    ["usc:title:8", { id: "usc:title:8", query: "8 U.S.C." }],
    ["ina:root", { id: "ina:root", query: "INA" }]
  ]);
  const openTopLevelStatuteHierarchy = extractedFunction(fallbackSource, "openTopLevelStatuteHierarchy", "applyNavigationQuery", {
    state: emptyHierarchyState,
    authorityHierarchyNodes: emptyHierarchyNodes,
    hierarchyNodeCitation: node => node.query,
    applyNavigationQuery: (query, display) => emptyHierarchyQueries.push({ query, display })
  });
  openTopLevelStatuteHierarchy();
  emptyHierarchyState.statuteHierarchyAuthority = "ina";
  openTopLevelStatuteHierarchy();
  assert.deepStrictEqual(plain(emptyHierarchyQueries), [{ query: "8 U.S.C.", display: "" }, { query: "INA", display: "" }], "An empty search does not keep the field blank while opening U.S.C. Chapters or INA Titles.");
  emptyHierarchyState.statuteHierarchyAuthority = "usc";
  const emptyHierarchyProfile = { preferences: { emptySearchView: "ina", splitAuthoritySearchPanes: false } };
  let emptyFocusedWorkspace = null;
  const emptyHierarchyElements = { search: { value: "unchanged" } };
  const openClearedSearchHierarchy = extractedFunction(fallbackSource, "openClearedSearchHierarchy", "openTopLevelStatuteHierarchy", {
    state: emptyHierarchyState,
    profile: emptyHierarchyProfile,
    els: emptyHierarchyElements,
    openTopLevelStatuteHierarchy,
    parseCitation: query => ({ recognized: true, query, type: query === "CFR" ? "cfr" : "ina" }),
    exitFocusedCitationMode: () => {},
    applyNavigationQuery: (query, display) => emptyHierarchyQueries.push({ query, display }),
    enterFocusedCitationMode: parsed => { emptyFocusedWorkspace = parsed; },
    updateSearchSuggestionVisibility: () => {}
  });
  for (const retiredPreference of ["ina", "cfr", "both"]) {
    emptyHierarchyProfile.preferences.emptySearchView = retiredPreference;
    openClearedSearchHierarchy();
    assert.strictEqual(emptyHierarchyState.statuteHierarchyAuthority, "usc", "Home must preserve the shared authority.");
    assert.deepStrictEqual(plain(emptyHierarchyQueries.at(-1)), { query: "8 U.S.C.", display: "" }, "Home must ignore obsolete menu preferences.");
    assert.strictEqual(emptyFocusedWorkspace, null, "Home must not create split panes.");
  }
  emptyHierarchyState.statuteHierarchyAuthority = "ina";
  openClearedSearchHierarchy();
  assert.deepStrictEqual(plain(emptyHierarchyQueries.at(-1)), { query: "INA", display: "" });
  const automaticHierarchyCalls = [];
  const automaticHierarchyState = { navigationQueryInProgress: false };
  const automaticHierarchyProfile = { preferences: { automaticStatutoryNavigationSystem: true } };
  const applyAutomaticStatuteHierarchyAuthority = extractedFunction(fallbackSource, "applyAutomaticStatuteHierarchyAuthority", "automaticCfrUpdatesEnabled", {
    state: automaticHierarchyState,
    profile: automaticHierarchyProfile,
    setStatuteHierarchyAuthority: (authority, persist) => { automaticHierarchyCalls.push({ authority, persist }); return true; }
  });
  applyAutomaticStatuteHierarchyAuthority({ type: "ina" });
  assert.deepStrictEqual(plain(automaticHierarchyCalls.pop()), { authority: "ina", persist: false }, "A typed INA citation does not switch an enabled automatic hierarchy without overwriting the manual default.");
  automaticHierarchyProfile.preferences.automaticStatutoryNavigationSystem = false;
  assert.strictEqual(applyAutomaticStatuteHierarchyAuthority({ type: "usc" }), false, "Automatic hierarchy switching runs while its setting is off.");
  automaticHierarchyProfile.preferences.automaticStatutoryNavigationSystem = true;
  automaticHierarchyState.navigationQueryInProgress = true;
  assert.strictEqual(applyAutomaticStatuteHierarchyAuthority({ type: "usc" }), false, "A navigation-generated query is incorrectly treated as a citation typed by the user.");
  const automaticCfrProfile = { preferences: {} };
  const automaticCfrUpdatesEnabled = extractedFunction(fallbackSource, "automaticCfrUpdatesEnabled", "setAutomaticCfrUpdates", { profile: automaticCfrProfile });
  assert.strictEqual(automaticCfrUpdatesEnabled(), false, "A profile without an explicit CFR-update opt-in enables network maintenance.");
  automaticCfrProfile.preferences.automaticCfrUpdates = true;
  assert.strictEqual(automaticCfrUpdatesEnabled(), true, "An explicit CFR-update opt-in was ignored.");
  assert(fallbackSource.includes("data-hierarchy-expand") && fallbackSource.includes("data-hierarchy-expand-all") && fallbackSource.includes("data-hierarchy-collapse-all"), "Hierarchy pages lack distinct row expansion and page-level expansion controls.");
  assert(fallbackSource.includes("hierarchyExpandableNodeIds(rowIds)"), "The Expand All control does not recursively include descendant menus.");
  assert(/\.workspace\.authority-browse \.result-list\s*\{[^}]*max-height:\s*none;[^}]*overflow:\s*visible/.test(fallbackSource), "Authority indexes still use a nested scroll pane.");
  assert.deepStrictEqual(plain(statuteNavigation.statuteSiblingNodes(section1101, ["a", "15"]).map(node => node.label)), plain(statuteNavigation.statuteNodeAtPath(section1101, ["a"]).children.map(node => node.label)), "Nested dropdown choices are not derived from the shared parent node.");

  // History commits when a reader is rendered, after citation presentation is known.
  const historyButton = () => ({ setAttribute(name, value) { this[name] = value; } });
  const historyBackButton = historyButton(), historyForwardButton = historyButton();
  const historyInput = { value: "" }, historyQueries = [];
  const historyWindow = { scrollY: 0, scrollTo({ top }) { this.scrollY = top; } };
  const historyState = { query: "", statuteHierarchyAuthority: "ina", statuteNavigationLocation: null, statuteNavigationHistory: [], statuteNavigationHistoryIndex: -1 };
  const historyMappings = { "101": "1101", "104": "1104", "203": "1153", "238": "1228", "240": "1229a", "242": "1252", "242A": "1252a", "242B": "1252b" };
  const historyParse = query => {
    const match = String(query).match(/^(INA|8 U\.S\.C\.|22 CFR)\s*([\w.]+)((?:\([^)]*\))*)$/i);
    assert(match, `Unexpected history test query: ${query}`);
    const kind = match[1] === "22 CFR" ? "cfr" : "usc";
    const number = /^INA$/i.test(match[1]) ? historyMappings[match[2].toUpperCase()] : match[2];
    const item = kind === "cfr" ? full.corpus.cfr.sections.find(s => s.id === `22:${number}`) : full.corpus.title8.sections.find(s => s.section === number);
    assert(item, `Missing history destination: ${query}`);
    return { valid: true, record: { kind, item }, path: [...match[3].matchAll(/\(([^)]*)\)/g)].map(m => m[1]) };
  };
  let historyRuntime;
  const renderHistoryQuery = (query, display = query) => {
    historyQueries.push(query);
    historyState.query = query;
    historyInput.value = display;
    const result = historyParse(query);
    historyState.citation = result;
    if (result.record.kind === "usc" && !statuteUscToIna.get(statuteNormPart(result.record.item.section))?.inaSection) historyState.statuteHierarchyAuthority = "usc";
    historyRuntime.activateNavigationLocation(historyRuntime.normalizedStatuteHistoryLocation(result.record.item.id, result.path, result.record.kind));
  };
  historyRuntime = statuteHistoryFunctions(fallbackSource, {
    state: historyState, els: { search: historyInput, mainSearchHistoryBack: historyBackButton, mainSearchHistoryForward: historyForwardButton },
    window: historyWindow, requestAnimationFrame: fn => fn(), renderCitationFeedback: () => {},
    corpus: full.corpus, sectionMap: previewSectionMap, uscToIna: statuteUscToIna,
    normCitationPart: statuteNormPart, canonicalPath: statutoryCanonicalPath,
    applySearchQuery: query => renderHistoryQuery(query), applyNavigationQuery: (query, display) => renderHistoryQuery(query, display), parseCitation: historyParse
  });
  renderHistoryQuery("INA 242", "INA242");
  historyWindow.scrollY = 342;
  historyRuntime.navigateToStatuteCitation("INA 242A");
  assert.strictEqual(historyState.statuteNavigationHistory.length, 2, "One link click must commit exactly one destination.");
  assert.strictEqual(historyBackButton.disabled, false);
  historyRuntime.navigateToStatuteCitation("INA 238");
  assert.strictEqual(historyState.statuteNavigationHistory.length, 3, "The transfer warning link created duplicate history entries.");
  historyRuntime.navigateStatuteHistory(-1);
  assert.strictEqual(historyInput.value, "INA 242A");
  historyRuntime.navigateStatuteHistory(-1);
  assert.strictEqual(historyInput.value, "INA242", "Back must restore the user's exact citation spelling.");
  assert.strictEqual(historyState.query, "INA 242", "Back must restore the parsed INA query, not a generated USC citation.");
  assert.strictEqual(historyState.statuteHierarchyAuthority, "ina");
  assert.strictEqual(historyWindow.scrollY, 0, "Back must invoke citation alignment rather than restoring a passive scroll position.");
  historyRuntime.navigateStatuteHistory(1);
  assert.strictEqual(historyInput.value, "INA 242A");
  historyRuntime.navigateStatuteHistory(-1);
  historyRuntime.navigateToStatuteCitation("INA 242B");
  assert.strictEqual(historyState.statuteNavigationHistory.length, 2, "A new destination after Back must discard the old forward branch.");
  assert.strictEqual(historyForwardButton.disabled, true);
  historyRuntime.navigateStatuteHistory(-1);
  assert.strictEqual(historyInput.value, "INA242");
  historyRuntime.navigateToStatuteCitation("8 U.S.C. 1252c");
  assert.strictEqual(historyState.statuteHierarchyAuthority, "usc", "An unmapped USC destination must use USC authority.");
  historyRuntime.navigateStatuteHistory(-1);
  assert.strictEqual(historyInput.value, "INA242");
  historyRuntime.navigateStatuteHistory(1);
  assert.strictEqual(historyInput.value, "8 U.S.C. 1252c", "An unmapped section must never acquire an invented INA number.");
  assert.strictEqual(historyState.statuteHierarchyAuthority, "usc", "Forward must restore USC authority for an unmapped section.");
  const formerLocation = historyState.statuteNavigationLocation;
  assert.strictEqual(historyRuntime.sameStatuteHistoryLocation(formerLocation, { ...formerLocation, authority: "ina" }), false, "History must distinguish browsing authority.");
  assert.strictEqual(historyRuntime.sameStatuteHistoryLocation(formerLocation, { ...formerLocation, displayQuery: "8 USC1252c" }), false, "History must distinguish displayed citation text.");
  historyState.statuteHierarchyAuthority = "ina";
  historyRuntime.navigateToLocalLegalReference({ dataset: { referenceResolution: "local", referenceFamily: "usc", referenceTitle: "8", referenceSection: "1229a", referencePath: "[]", showCitation: "INA 240" } });
  assert.strictEqual(historyQueries.at(-1), "INA 240", "A resolved INA reference must retain INA presentation when it identifies the exact destination.");
  historyRuntime.navigateToStatuteLocation(full.corpus.title8.sections.find(s => s.section === "1153").id, ["b", "2", "A"]);
  assert.strictEqual(historyQueries.at(-1), "INA 203(b)(2)(A)");
  historyRuntime.navigateToCfrLocation("22:41.12", []);
  historyRuntime.navigateToCfrLocation("22:42.11", []);
  historyRuntime.navigateStatuteHistory(-1);
  assert.strictEqual(historyQueries.at(-1), "22 CFR 41.12", "CFR history lost its exact section identity.");
  historyRuntime.navigateStatuteHistory(-1);
  assert.strictEqual(historyQueries.at(-1), "INA 203(b)(2)(A)", "Mixed CFR/INA history must preserve the full statutory path.");

  const hierarchyHistoryQueries = [];
  const hierarchyHistoryState = {
    hierarchyExpanded: new Set(), pendingHierarchyExpanded: null, suppressNavigationHistory: false,
    statuteNavigationLocation: null, statuteNavigationHistory: [], statuteNavigationHistoryIndex: -1
  };
  const hierarchyHistory = statuteHistoryFunctions(fallbackSource, {
    state: hierarchyHistoryState,
    window: { scrollY: 0, scrollTo() {} }, requestAnimationFrame: fn => fn(),
    els: { statuteNavigator: { hidden: false }, search: { value: "" } },
    $: () => null,
    corpus: full.corpus,
    uscToIna: statuteUscToIna,
    authorityHierarchyNodes: hierarchyModel.authorityHierarchyNodes,
    hierarchyNodeCitation: hierarchyParsing.hierarchyNodeCitation,
    normCitationPart: statuteNormPart,
    canonicalPath: statutoryCanonicalPath,
    applySearchQuery: (query, focus) => hierarchyHistoryQueries.push({ query, focus }),
    parseCitation: () => null
  });
  hierarchyHistory.activateNavigationLocation({ view: "hierarchy", kind: "ina", nodeId: "ina:title:II", query: "INA Title II", expanded: [] });
  hierarchyHistoryState.hierarchyExpanded.add("ina:title:II:chapter:1");
  hierarchyHistoryState.statuteNavigationHistory[0].expanded = [...hierarchyHistoryState.hierarchyExpanded];
  hierarchyHistoryState.statuteNavigationLocation.expanded = [...hierarchyHistoryState.hierarchyExpanded];
  hierarchyHistory.activateNavigationLocation({ view: "hierarchy", kind: "ina", nodeId: "ina:title:II:chapter:1", query: "INA Title II Chapter 1", expanded: [] });
  hierarchyHistoryState.hierarchyExpanded.clear();
  hierarchyHistory.navigateStatuteHistory(-1);
  assert.deepStrictEqual(plain(hierarchyHistoryState.pendingHierarchyExpanded), ["ina:title:II:chapter:1"], "Hierarchy Back did not restore the page's expansion state.");
  assert.deepStrictEqual(hierarchyHistoryQueries.pop(), { query: "INA Title II", focus: false }, "Hierarchy Back did not restore the prior authority page and mode.");

  const refugeeNode = statutoryNode(hydratedSource, "1101", ["a", "42"]);
  const formattedRefugeeDefinition = formatStatutoryRunInText(refugeeNode.text, "42", refugeeNode.references);
  assert.strictEqual((formattedRefugeeDefinition.match(/statutory-runin-line/g) || []).length, 2, "INA 101(a)(42) did not render two run-in subparagraphs.");
  assert(formattedRefugeeDefinition.includes('<strong class="inline-address">(A)</strong>'));
  assert(formattedRefugeeDefinition.includes('<strong class="inline-address">(B)</strong>'));
  assert(formattedRefugeeDefinition.includes("The term “refugee” means</span>"));
  assert(!formattedRefugeeDefinition.includes('<strong class="inline-address">(e)</strong>'), "Citation reference 1157(e) was mistaken for a run-in address.");
  assert(formattedRefugeeDefinition.includes('data-show-citation="8 U.S.C. 1157(e)"'), "The citation inside INA 101(a)(42) is not linked locally.");

  const administratorNode = statutoryNode(hydratedSource, "1101", ["a", "1"]);
  const formattedAdministrator = formatStatutoryRunInText(administratorNode.text, "1", administratorNode.references);
  assert(formattedAdministrator.includes('data-show-citation="8 U.S.C. 1104(b)"'), "8 U.S.C. 1101(a)(1) did not link its official section 1104(b) reference.");
  const aggravatedFelonyF = statutoryNode(hydratedSource, "1101", ["a", "43", "F"]);
  const formattedAggravatedFelonyF = formatStatutoryRunInText(aggravatedFelonyF.text, "F", aggravatedFelonyF.references);
  assert(formattedAggravatedFelonyF.includes('data-reference-resolution="local"') && formattedAggravatedFelonyF.includes('data-show-citation="18 U.S.C. 16"'), "The crime-of-violence definition did not link to the newly included complete 18 U.S.C. 16.");
  const section1155 = hydratedSource.title8.sections.find(section => section.section === "1155");
  assert(linkifyStatutoryText(section1155.preamble, section1155.preambleReferences).includes('data-show-citation="8 U.S.C. 1154"'), "A local citation in a section preamble was not linked.");
  const section1812ReferencesNote = hydratedSource.title8.sections.find(section => section.section === "1812").notes.find(note => note.topic === "referencesInText");
  const formatted1812ReferencesNote = linkifyStatutoryText(section1812ReferencesNote.text, section1812ReferencesNote.references);
  assert.strictEqual((formatted1812ReferencesNote.match(/class="statute-citation-link legal-reference-link/g) || []).length, 4, "Generated citations in a statutory note were not linked.");

  const formattedHDefinition = formatStatutoryRunInText(statutoryNode(hydratedSource, "1101", ["a", "15", "H"]).text, "H");
  assert(/class="statutory-runin-line" style="--depth:1"[^>]*><strong class="inline-address">\(i\)<\/strong>/.test(formattedHDefinition), "Run-in parent clause (i) is not rendered as its own statutory unit.");
  assert(/class="statutory-runin-line" style="--depth:2"[^>]*><strong class="inline-address">\(a\)<\/strong>/.test(formattedHDefinition), "The first item under clause (i) is not rendered at its own nested level.");
  assert(/class="statutory-runin-line" style="--depth:1"[^>]*><strong class="inline-address">\(ii\)<\/strong>/.test(formattedHDefinition), "Run-in parent clause (ii) is not rendered as its own statutory unit.");
  const actionableHDefinition = formatStatutoryRunInText(statutoryNode(hydratedSource, "1101", ["a", "15", "H"]).text, "H", [], null, { sectionId: section1101ForCompactPaths.id, currentPath: ["a", "15", "H"], parentPath: ["a", "15"], citationBase: "8 U.S.C. 1101", targetPath: ["a", "15", "H", "i", "b"] });
  assert(actionableHDefinition.includes('data-legal-unit-citation="8 U.S.C. 1101(a)(15)(H)(i)"'), "Run-in parent clause (i) does not receive its own citation action trigger.");
  assert(actionableHDefinition.includes('data-legal-unit-citation="8 U.S.C. 1101(a)(15)(H)(i)(a)"'), "A run-in statutory unit does not receive its own citation action trigger.");
  assert(actionableHDefinition.includes('data-legal-unit-citation="8 U.S.C. 1101(a)(15)(H)(i)(b)"'), "H-1B's run-in statutory unit does not receive its complete indexed citation path.");
  assert(actionableHDefinition.includes('data-legal-unit-citation="8 U.S.C. 1101(a)(15)(H)(i)(b1)"'), `H-1B1's alphanumeric run-in statutory unit does not receive its complete indexed citation path: ${[...actionableHDefinition.matchAll(/data-legal-unit-citation="([^"]+)/g)].map(match => match[1]).join(", ")}`);
  assert(actionableHDefinition.includes('data-statute-inline-target aria-label="Citation target"'), "A virtual run-in citation does not become the visible scroll target.");
  assert(/class="statutory-runin-line" style="--depth:2;--runin-parent-depth:1"[^>]*>[\s\S]*?data-legal-unit-citation="8 U\.S\.C\. 1101\(a\)\(15\)\(H\)\(i\)\(a\)"/.test(actionableHDefinition), "A validated nested run-in path does not retain its depth relative to its enclosing parent.");
  assert(/class="statutory-runin-line" style="--depth:1"[^>]*>[\s\S]*?data-legal-unit-citation="8 U\.S\.C\. 1101\(a\)\(15\)\(H\)\(iii\)"/.test(actionableHDefinition), "A validated sibling run-in path does not align at the standard statutory depth.");
  assert.strictEqual((formatStatutoryRunInText(statutoryNode(hydratedSource, "1104", ["a"]).text, "a").match(/statutory-runin-line/g) || []).length, 3, "Numeric run-in paragraphs were not formatted.");
  assert.strictEqual((formatStatutoryRunInText(statutoryNode(hydratedSource, "1430", ["b"]).text, "b").match(/statutory-runin-line/g) || []).length, 6, "Nested numeric and letter run-ins were not formatted.");
  assert(formatStatutoryRunInText(statutoryNode(hydratedSource, "1182", ["j", "2", "B", "ii", "I"]).text, "I").includes('<strong class="inline-address">(II)</strong>'), "A run-in sibling retained inside the prior node was not formatted.");
  const section1182ForRunIns = hydratedSource.title8.sections.find(section => section.section === "1182");
  const node1182e = statutoryNode(hydratedSource, "1182", ["e"]);
  const actionable1182eFor212i = formatStatutoryRunInText(node1182e.text, "e", node1182e.references || [], null, { sectionId: section1182ForRunIns.id, currentPath: ["e"], parentPath: [], citationBase: "INA 212", targetPath: ["i"] });
  assert(actionable1182eFor212i.includes('data-legal-unit-citation="INA 212(e)(i)"') && !actionable1182eFor212i.includes("data-statute-inline-target"), "INA 212(e)(i) still borrows the target or citation for the distinct top-level INA 212(i).");
  const actionable1182eFor212ei = formatStatutoryRunInText(node1182e.text, "e", node1182e.references || [], null, { sectionId: section1182ForRunIns.id, currentPath: ["e"], parentPath: [], citationBase: "INA 212", targetPath: ["e", "i"] });
  assert(actionable1182eFor212ei.includes("data-statute-inline-target"), "The corrected virtual INA 212(e)(i) path cannot become its own navigation target.");

  const referenceOnlyNodes = [
    ["1101", ["a", "15", "A", "iii"]],
    ["1101", ["a", "15", "K", "i"]],
    ["1182", ["d", "13", "B", "ii"]],
    ["1184", ["g", "9", "C", "ii"]],
    ["1255", ["h", "2", "B"]],
    ["1255", ["l", "2", "B"]],
    ["1375c", ["a", "1", "A"]]
  ];
  for (const [section, pathParts] of referenceOnlyNodes) {
    const node = statutoryNode(hydratedSource, section, pathParts);
    assert(!formatStatutoryRunInText(node.text, node.label).includes("statutory-runin-line"), `Reference-only text was split into false statutory lines at 8 U.S.C. ${section}${pathParts.map(value => `(${value})`).join("")}.`);
  }

  const statutoryFormattingAudit = { nodes: 0, formattedNodes: 0, runInLines: 0, nestedRunInLevels: 0, citationLinks: 0, indexedRunInPaths: 0, structuralDuplicateRunIns: 0 };
  const generatedRunInPathIdentities = new Set();
  const renderedVirtualRunInPathIdentities = new Set();
  const pathIdentity = pathParts => pathParts.map(token => `${String(token).length}:${String(token)}`).join("|");
  const collectStructuralPathIdentities = (nodes, parentPath = [], identities = new Set()) => {
    for (const node of nodes || []) {
      const currentPath = node.label ? [...parentPath, String(node.label)] : parentPath;
      if (node.label) identities.add(pathIdentity(currentPath));
      collectStructuralPathIdentities(node.children, currentPath, identities);
    }
    return identities;
  };
  for (const section of hydratedSource.title8.sections) {
    for (const pathParts of section.runInPaths || []) generatedRunInPathIdentities.add(`${section.section}:${pathIdentity(pathParts)}`);
  }
  const auditStatutoryNodes = (section, nodes, parentPath = [], structuralIdentities = new Set()) => {
    for (const node of nodes || []) {
      const currentPath = node.label ? [...parentPath, String(node.label)] : parentPath;
      if (node.label) structuralIdentities.add(pathIdentity(currentPath));
      statutoryFormattingAudit.nodes += 1;
      const output = formatStatutoryRunInText(node.text || "", node.label || "", node.references || []);
      const addresses = [...output.matchAll(/class="inline-address">([^<]+)<\/strong>/g)].map(match => match[1]);
      const recognizedMarkers = statuteRunInMarkers(node.text || "", node.label || "");
      assert.deepStrictEqual(addresses, recognizedMarkers.map(marker => marker.address), `The build-time and browser run-in recognizers disagree at 8 U.S.C. ${section.section}${statutoryCanonicalPath(currentPath)}.`);
      statutoryFormattingAudit.nestedRunInLevels += recognizedMarkers.filter(marker => marker.nestedAfterPrevious).length;
      if (addresses.length) statutoryFormattingAudit.formattedNodes += 1;
      statutoryFormattingAudit.runInLines += addresses.length;
      statutoryFormattingAudit.citationLinks += (output.match(/class="statute-citation-link legal-reference-link/g) || []).length;
      for (const address of addresses) assert(/^(?:\((?:\d{1,3}|[A-Za-z]|[a-z]\d{1,3}|[ivxlcdmIVXLCDM]{1,4}|([a-z])\1{1,2}|([A-Z])\2)\))+$/.test(address), `Invalid formatted statutory address ${address}.`);
      assert(!output.includes('<span class="statutory-runin-line"><strong class="inline-address"></strong>'), "Formatter emitted an empty statutory address.");
      if (addresses.length) {
        const legalUnit = { sourceNode: node, sectionId: section.id, currentPath, parentPath, citationBase: `8 U.S.C. ${section.section}`, targetPath: [] };
        const actionable = formatStatutoryRunInText(node.text || "", node.label || "", node.references || [], null, legalUnit, node.textFootnoteReferences || []);
        const renderedPaths = [...actionable.matchAll(/data-statute-inline-path="([^"]+)"/g)].map(match => JSON.parse(match[1].replace(/&quot;/g, '"').replace(/&amp;/g, "&")));
        const structuralDuplicates = (actionable.match(/statutory-runin-line structural-duplicate/g) || []).length;
        statutoryFormattingAudit.structuralDuplicateRunIns += structuralDuplicates;
        assert.strictEqual(renderedPaths.length + structuralDuplicates, addresses.length, `A run-in marker is neither independently navigable nor identified as duplicating a structural unit at 8 U.S.C. ${section.section}${statutoryCanonicalPath(currentPath)}.`);
        for (const pathParts of renderedPaths) {
          assert(indexedStatutePathExists(legalUnit, pathParts), `A rendered run-in path is absent from the citation index at 8 U.S.C. ${section.section}${statutoryCanonicalPath(pathParts)}.`);
          assert(!structuralIdentities.has(pathIdentity(pathParts)), `A run-in marker duplicates the navigation path of a structural unit at 8 U.S.C. ${section.section}${statutoryCanonicalPath(pathParts)}.`);
          statutoryFormattingAudit.indexedRunInPaths += 1;
          renderedVirtualRunInPathIdentities.add(`${section.section}:${pathIdentity(pathParts)}`);
        }
      }
      auditStatutoryNodes(section, node.children, currentPath, structuralIdentities);
    }
  };
  for (const section of hydratedSource.title8.sections) auditStatutoryNodes(section, section.body, [], collectStructuralPathIdentities(section.body));
  assert.strictEqual(statutoryFormattingAudit.nodes, 7816, `The statutory formatting audit did not visit every cached node: ${JSON.stringify(statutoryFormattingAudit)}`);
  assert.strictEqual(statutoryFormattingAudit.formattedNodes, 205, `Unexpected change in the set of cached nodes requiring run-in formatting: ${JSON.stringify(statutoryFormattingAudit)}`);
  assert.strictEqual(statutoryFormattingAudit.runInLines, 956, "Unexpected change in the number of formatted cached run-in provisions.");
  assert.strictEqual(statutoryFormattingAudit.nestedRunInLevels, 8, "The corpus-wide audit did not preserve the current and historical nested run-in levels.");
  assert.strictEqual(statutoryFormattingAudit.indexedRunInPaths, 954, `The corpus-wide audit found a missing or duplicate navigable statutory run-in path: ${JSON.stringify(statutoryFormattingAudit)}`);
  assert.strictEqual(statutoryFormattingAudit.structuralDuplicateRunIns, 2, "The corpus-wide audit did not isolate condition markers that duplicate structural paths.");
  assert.deepStrictEqual([...renderedVirtualRunInPathIdentities].sort(), [...generatedRunInPathIdentities].sort(), "The generated corpus run-in index has a missing or stale virtual path.");
  let ancillaryCitationLinks = 0;
  for (const section of hydratedSource.title8.sections) {
    ancillaryCitationLinks += (linkifyStatutoryText(section.preamble || "", section.preambleReferences || []).match(/class="statute-citation-link legal-reference-link/g) || []).length;
    ancillaryCitationLinks += (linkifyStatutoryText(section.sourceCredit || "", section.sourceCreditReferences || []).match(/class="statute-citation-link legal-reference-link/g) || []).length;
    for (const note of section.notes || []) ancillaryCitationLinks += (linkifyStatutoryText(note.text || "", note.references || []).match(/class="statute-citation-link legal-reference-link/g) || []).length;
    for (const footnote of section.houseEditorialFootnotes || []) ancillaryCitationLinks += (linkifyStatutoryText(footnote.text || "", footnote.references || []).match(/class="statute-citation-link legal-reference-link/g) || []).length;
  }
  const excludedNoteReferences = hydratedSource.title8.sections.find(section => section.section === "1612").notes.flatMap(note => note.references || []).filter(reference => reference.targetTitle === "38" && reference.targetSection === "5303A");
  assert(excludedNoteReferences.length > 0 && excludedNoteReferences.every(reference => reference.resolution === "official-source-only"), "A note citation to a section removed by INA-only selection must retain its official-source link without claiming local content.");
  // Excluding 38 U.S.C. 5303A removes its inferred (3)(B) link from the 8 U.S.C. 1612 note; explicit official-source links remain.
  // Explicit hierarchy antecedents also resolve “that subchapter” in former
  // section 1161 and “such chapter” in section 1551's reorganization note.
  // CFR detection adds the 34.2 link and makes the formerly unresolved
  // 655.202(b)(6) citation in former section 1186 navigable.
  // The 1357 amendment note's nonexistent Public Law section 726 stays plain text.
  assert.deepStrictEqual({ operative: statutoryFormattingAudit.citationLinks, total: statutoryFormattingAudit.citationLinks + ancillaryCitationLinks }, { operative: 6439, total: 32262 }, "Unexpected generated-link inventory in the expanded statutory corpus.");

  const migration = profileMigrationFunctions(fallbackSource);
  const legacyNavigationPreferences = { ...blankProfile.preferences };
  delete legacyNavigationPreferences.footnotesAfterCitation;
  delete legacyNavigationPreferences.footnoteGroupDepth;
  assert.strictEqual(migration.normalizeProfile({ ...blankProfile, preferences: legacyNavigationPreferences }).preferences.footnotesAfterCitation, false, "Older profiles retain source footnote placement");
  for (const value of [true, false]) {
    const normalized = migration.normalizeProfile({ ...blankProfile, preferences: { ...blankProfile.preferences, footnoteGroupDepth: undefined, footnotesAfterCitation: value } });
    assert.strictEqual(migration.normalizeProfile(normalized).preferences.footnotesAfterCitation, value, "Footnote placement survives save/import normalization");
  }
  delete legacyNavigationPreferences.includeSameSectionJumpsInHistory;
  assert.strictEqual(migration.normalizeProfile({ ...blankProfile, preferences: legacyNavigationPreferences }).preferences.includeSameSectionJumpsInHistory, true, "Older profiles include same-section departure positions by default.");
  for (const value of [true, false]) {
    const normalized = migration.normalizeProfile({ ...blankProfile, preferences: { ...blankProfile.preferences, includeSameSectionJumpsInHistory: value } });
    assert.strictEqual(normalized.preferences.includeSameSectionJumpsInHistory, value, "Imported navigation preferences retain an explicit opt-in or opt-out.");
    assert.strictEqual(migration.normalizeProfile(normalized).preferences.includeSameSectionJumpsInHistory, value, "Repeated profile normalization preserves the saved navigation choice.");
  }

  for (const authority of ["ina", "usc"]) {
    const legacy = plain(migration.normalizeProfile({ ...blankProfile, preferences: { ...blankProfile.preferences, statutoryNavigationSystem: authority, emptySearchView: "both", closeBlankCompanionOnSectionOpen: false } }));
    assert.strictEqual(legacy.preferences.statutoryNavigationSystem, authority, "A saved shared authority choice must survive the homepage change.");
    assert(!Object.hasOwn(legacy.preferences, "emptySearchView") && !Object.hasOwn(legacy.preferences, "closeBlankCompanionOnSectionOpen"), "Profile imports must discard retired homepage settings.");
  }
  const oldCopyPreferences = { ...blankProfile.preferences };
  delete oldCopyPreferences.defaultCopyFormat;
  delete oldCopyPreferences.simpleCopyIncludeCitation;
  const copyDefaults = migration.normalizeProfile({ ...blankProfile, preferences: { ...oldCopyPreferences, citationCopyPreface: "Keep [citation]: [text]" } }).preferences;
  assert.strictEqual(copyDefaults.defaultCopyFormat, "simple", "Existing profiles default to Simple without losing their custom template.");
  assert.strictEqual(copyDefaults.simpleCopyIncludeCitation, false, "Simple copies text alone by default.");
  assert.strictEqual(copyDefaults.citationCopyPreface, "Keep [citation]: [text]");
  const customCopyPreferences = migration.normalizeProfile({ ...blankProfile, preferences: { ...blankProfile.preferences, defaultCopyFormat: "custom", simpleCopyIncludeCitation: true } }).preferences;
  assert.strictEqual(customCopyPreferences.defaultCopyFormat, "custom");
  assert.strictEqual(customCopyPreferences.simpleCopyIncludeCitation, true);
  const invalidCopyPreferences = migration.normalizeProfile({ ...blankProfile, preferences: { ...blankProfile.preferences, defaultCopyFormat: "other", simpleCopyIncludeCitation: "false" } }).preferences;
  assert.strictEqual(invalidCopyPreferences.defaultCopyFormat, "simple");
  assert.strictEqual(invalidCopyPreferences.simpleCopyIncludeCitation, false);
  delete oldCopyPreferences.citationCopyPrefaceVersion;
  for (const legacyDefault of ["[Citation] states the following", "[Citation] states the following[/n]"]) {
    assert.strictEqual(migration.normalizeProfile({ ...blankProfile, preferences: { ...oldCopyPreferences, citationCopyPreface: legacyDefault } }).preferences.citationCopyPreface, "[Citation] states the following -\n\n[text]", "Legacy defaults must become a literal multiline preface.");
  }
  const migratedCopy = migration.normalizeProfile({ ...blankProfile, preferences: { ...oldCopyPreferences, citationCopyPreface: "Custom [citation][/n]text[/n][/n]" } });
  assert.strictEqual(migratedCopy.preferences.citationCopyPreface, "Custom [citation]\ntext -\n\n\n[text]", "Legacy custom templates must retain their copied output.");
  assert.strictEqual(migration.normalizeProfile(migratedCopy).preferences.citationCopyPreface, migratedCopy.preferences.citationCopyPreface, "Preface migration must only run once.");
  assert.strictEqual(migration.normalizeProfile({ ...blankProfile, preferences: { ...oldCopyPreferences, citationCopyPreface: "x".repeat(1000) } }).preferences.citationCopyPreface, "x".repeat(1000) + " -\n[text]", "Migration must retain the automatically added separator even at the old length limit.");
  const literalCopy = "  Literal [citation][/n]\nsecond line  \n\n";
  assert.strictEqual(migration.normalizeProfile({ ...blankProfile, preferences: { ...blankProfile.preferences, citationCopyPrefaceVersion: 2, citationCopyPreface: literalCopy } }).preferences.citationCopyPreface, literalCopy + "[text]", "Multiline templates must retain whitespace and treat old tokens literally.");
  assert.strictEqual(migration.normalizeProfile({ ...blankProfile, preferences: { ...blankProfile.preferences, citationCopyPrefaceVersion: 2, citationCopyPreface: "x".repeat(2000) } }).preferences.citationCopyPreface, "x".repeat(2000) + "[text]", "Migration must not truncate a full-length saved preface.");
  assert.strictEqual(migration.normalizeProfile({ ...blankProfile, preferences: { ...blankProfile.preferences, citationCopyPrefaceVersion: 3, citationCopyPreface: "[citation] only" } }).preferences.citationCopyPreface, "[citation] only", "Current templates may intentionally omit legal text.");
  const withoutAuthority = { ...blankProfile.preferences };
  delete withoutAuthority.statutoryNavigationSystem;
  assert.strictEqual(migration.normalizeProfile({ ...blankProfile, preferences: withoutAuthority }).preferences.statutoryNavigationSystem, "ina", "A profile without a saved authority must default to INA.");
  const oldReadingPreferences = { ...blankProfile.preferences, citationJumpOffsetPercent: 41, navigationTrackingOffsetPercent: 73 };
  delete oldReadingPreferences.pageViewOffsetPercent;
  delete oldReadingPreferences.mainNavigatorCollapsed;
  const migratedReadingProfile = plain(migration.normalizeProfile({ ...blankProfile, preferences: oldReadingPreferences }));
  assert.strictEqual(migratedReadingProfile.preferences.pageViewOffsetPercent, 3, "Legacy offsets must reset to the new shared default.");
  assert.strictEqual(migratedReadingProfile.preferences.mainNavigatorCollapsed, false, "Legacy profiles must start expanded.");
  assert.strictEqual(Object.hasOwn(migratedReadingProfile.preferences, "citationJumpOffsetPercent"), false);
  assert.strictEqual(Object.hasOwn(migratedReadingProfile.preferences, "navigationTrackingOffsetPercent"), false);
  for (const offset of [0, 27, 100]) {
    const savedReading = plain(migration.normalizeProfile({ ...blankProfile, preferences: { ...oldReadingPreferences, pageViewOffsetPercent: offset, mainNavigatorCollapsed: true } }));
    assert.strictEqual(savedReading.preferences.pageViewOffsetPercent, offset, "A saved shared offset must survive normalization.");
    assert.strictEqual(savedReading.preferences.mainNavigatorCollapsed, true);
  }
  for (const statutoryLinkCitationSystem of ["ina", "view", "usc"]) {
    const saved = plain(migration.normalizeProfile({ ...blankProfile, preferences: { ...blankProfile.preferences, statutoryLinkCitationSystem } }));
    assert.strictEqual(saved.preferences.statutoryLinkCitationSystem, statutoryLinkCitationSystem, "Explicit citation conversion choices must survive normalization after migration.");
    const oldCitationPreferences = { ...blankProfile.preferences, statutoryLinkCitationSystem };
    delete oldCitationPreferences.statutoryLinkCitationSystemVersion;
    const migratedCitationProfile = plain(migration.normalizeProfile({ ...blankProfile, preferences: oldCitationPreferences }));
    assert.strictEqual(migratedCitationProfile.preferences.statutoryLinkCitationSystem, "view", "Unversioned citation display preferences must migrate to Follow View Setting.");
    assert.strictEqual(migratedCitationProfile.preferences.statutoryLinkCitationSystemVersion, 2, "Citation preference migration must record its version.");
    migratedCitationProfile.preferences.statutoryLinkCitationSystem = statutoryLinkCitationSystem;
    assert.strictEqual(migration.normalizeProfile(migratedCitationProfile).preferences.statutoryLinkCitationSystem, statutoryLinkCitationSystem, "Citation preference migration must not run again after an explicit choice.");
  }
  for (const theme of ["system", "light", "dark"]) {
    const themedProfile = plain(migration.normalizeProfile({ ...blankProfile, preferences: { ...blankProfile.preferences, theme } }));
    assert.strictEqual(themedProfile.preferences.theme, theme, `Profile normalization discarded the ${theme} theme.`);
  }
  const invalidThemeProfile = plain(migration.normalizeProfile({ ...blankProfile, preferences: { ...blankProfile.preferences, theme: "sepia" } }));
  assert.strictEqual(invalidThemeProfile.preferences.theme, "light", "An unsupported profile theme did not fall back to Day.");
  const missingThemePreferences = { ...blankProfile.preferences };
  delete missingThemePreferences.theme;
  const missingThemeProfile = plain(migration.normalizeProfile({ ...blankProfile, preferences: missingThemePreferences }));
  assert.strictEqual(missingThemeProfile.preferences.theme, "light", "A legacy profile without a theme did not default to Day.");
  for (const enabled of [true, false]) {
    const saved = plain(migration.normalizeProfile({ ...blankProfile, preferences: { ...blankProfile.preferences, useHostedShareLinks: enabled } }));
    assert.strictEqual(saved.preferences.useHostedShareLinks, enabled, "Profile normalization discarded the saved hosted-sharing choice.");
  }
  const oldSharePreferences = { ...blankProfile.preferences };
  delete oldSharePreferences.useHostedShareLinks;
  assert.strictEqual(migration.normalizeProfile({ ...blankProfile, preferences: oldSharePreferences }).preferences.useHostedShareLinks, true, "Existing profiles did not default to hosted sharing.");
  for (const preference of ["showDetailedStatus", "hideTopThemeControls", "hideLocalShareWarning", "highlightInaCitationLinks"]) {
    const enabled = plain(migration.normalizeProfile({ ...blankProfile, preferences: { ...blankProfile.preferences, [preference]: true } }));
    const legacyPreferences = { ...blankProfile.preferences };
    delete legacyPreferences[preference];
    const legacy = plain(migration.normalizeProfile({ ...blankProfile, preferences: legacyPreferences }));
    assert.strictEqual(enabled.preferences[preference], true, `Profile normalization discarded ${preference}.`);
    assert.strictEqual(legacy.preferences[preference], false, `A legacy profile did not receive the current default for ${preference}.`);
  }
  const tutorialProgress = tipProgressFunctions(fallbackSource);
  assert.deepStrictEqual(plain(tutorialProgress.normalizeTipProgress({ currentTipId: 5, lastAdvancedLocalDate: "2026-08-20", dismissedLocalDate: "not-a-date" })), {
    schemaVersion: 1, currentTipId: 5, lastAdvancedLocalDate: "2026-08-20", dismissedLocalDate: null
  }, "Daily-tip progress did not normalize a valid catalog entry and local date.");
  assert.strictEqual(tutorialProgress.normalizeTipProgress({ currentTipId: 1 }).currentTipId, null, "A retired introductory tip identifier survived normalization.");
  assert.deepStrictEqual(plain(tutorialProgress.mergeTipProgress(
    { currentTipId: 5, lastAdvancedLocalDate: "2026-08-20", dismissedLocalDate: "2026-08-22" },
    { currentTipId: 9, lastAdvancedLocalDate: "2026-08-21", dismissedLocalDate: "2026-08-19" }
  )), { schemaVersion: 1, currentTipId: 9, lastAdvancedLocalDate: "2026-08-21", dismissedLocalDate: "2026-08-22" }, "Daily-tip merge did not preserve the latest selection and dismissal dates.");
  const connectVaultSource = fallbackSource.slice(fallbackSource.indexOf("async function connectVaultHandle"), fallbackSource.indexOf("async function connectProfile"));
  assert(connectVaultSource.includes("const sessionTipProgress = normalizeTipProgress(profile.tipProgress);") && connectVaultSource.includes("mergeTipProgress(profile.tipProgress, sessionTipProgress)"), "Connecting a data file discards clean browser daily-tip progress.");
  const parseImportedProfile = extractedFunction(fallbackSource, "profileFromImportedText", "importProfileFile", {
    isValidProfile: migration.isValidProfile, normalizeProfile: migration.normalizeProfile,
    validateVaultDocument: vaultFunctions.validateVaultDocument
  });
  const association = { family: "usc", title: 8, citationSystem: "ina", start: { unit: "1182", path: ["a", "2"] }, end: { unit: "1182", path: ["a", "3"] }, label: "INA 212(a)(2)–(3)" };
  const currentProfile = plain(migration.normalizeProfile({
    ...blankProfile,
    notes: [{ id: "current-note", text: "Keep exact text: }; </script> & café 🚀. INA 212(a)(2).", associations: [association], textReferences: { parserVersion: 2, textHash: "fixture", spans: [] }, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-02T00:00:00.000Z" }],
    highlights: [{ id: "current-highlight", color: "pink", segments: [{ id: "segment", association, anchor: { exact: "Keep", start: 0, end: 4 } }], createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-02T00:00:00.000Z" }],
    preferences: { ...blankProfile.preferences, automaticCfrUpdates: true, persistInlineReferenceInsertions: true, defaultStartupQuery: "in:highlights president" },
    tutorialProgress: { modules: { "quick-start": { status: "completed" } } }
  }));
  assert.strictEqual(currentProfile.notes[0].text, "Keep exact text: }; </script> & café 🚀. INA 212(a)(2).");
  assert.deepStrictEqual(currentProfile.notes[0].associations, [association]);
  assert.strictEqual(currentProfile.highlights[0].color, "pink");
  assert.strictEqual(currentProfile.notes[0].createdAt, "2026-01-01T00:00:00.000Z");
  assert(!Object.hasOwn(currentProfile, "tutorialProgress"), "Retired tutorial progress is still exported.");
  assert.deepStrictEqual(plain(parseImportedProfile(JSON.stringify(currentProfile))), currentProfile, "Current profile JSON failed to round-trip.");
  assert.deepStrictEqual(plain(parseImportedProfile(vaultFunctions.serializeVault(currentProfile, 4))), currentProfile, "Current vault JSON failed to round-trip.");
  for (const schemaVersion of [1, 2, 3, 4, 6]) assert.throws(() => parseImportedProfile(JSON.stringify({ ...blankProfile, schemaVersion })), /schema 5/, "Unsupported profile schema was accepted.");
  assert.throws(() => parseImportedProfile(JSON.stringify({ ...blankProfile, notes: [{ body: "obsolete" }] })), /schema 5/, "Obsolete note fields could be silently discarded.");
  for (const input of ["window.AUTHORITY_SEARCH_PROFILE = {};", "<html></html>"]) assert.throws(() => parseImportedProfile(input), /JSON|Unexpected/, "A retired executable/HTML import was accepted.");

  console.log(`PASS INASearch.html: ${full.bytes} bytes; ${full.manifest.compressedBytes} Brotli bytes`);
  console.log(`PASS INASearch-Uncompressed.html: ${uncompressed.bytes} bytes; ${uncompressed.manifest.uncompressedBytes} plain JSON corpus bytes`);
  console.log(`PASS statutory formatting audit: ${statutoryFormattingAudit.nodes} nodes; ${statutoryFormattingAudit.formattedNodes} nodes with ${statutoryFormattingAudit.runInLines} run-in lines; ${generatedRunInPathIdentities.size} generated virtual paths; ${statutoryFormattingAudit.citationLinks} generated citation links`);
  console.log(`PASS inline statutory preview audit: ${auditedLocalStatutePreviewReferences} locally resolved references have exact offline targets`);
  console.log(`PASS definitions audit: ${full.corpus.definitions.entries.length} source records; 267 USCIS Glossary entries; 207 INA term entries from 178 definition statements; 32 exact 8 CFR 1.2 entries`);
  console.log(`PASS CFR audit: ${full.corpus.cfr.coverage.partCount} active parts; ${full.corpus.cfr.sections.length} sections; ${full.corpus.cfr.appendices.length} appendices; ${full.corpus.cfr.graphics.length} referenced graphics; 1 removed-part tombstone`);
  console.log("PASS round trips, hashes, PTAR boundary/intersection, nested CFR citations, exact visible-match targeting, regulation history, syntax, native loaders, corruption handling, deterministic Brotli and plain JSON, profile isolation, current JSON profile preservation and schema rejection, statutory formatting, saving-menu state rules, and compressed payload extraction");
}

main().catch(error => {
  console.error(error.stack || error);
  process.exitCode = 1;
});
