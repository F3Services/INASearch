#!/usr/bin/env node
"use strict";
require("./check-node");

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const zlib = require("zlib");

const { buildDefinitionCatalog } = require("./definition-catalog");
const { applyStatuteReferences } = require("./statute-references");
const { applyStatuteFootnotes } = require("./statute-footnotes");
const { applyGeneratedLegalReferences } = require("./legal-references");
const { packLegalReferences } = require("./pack-legal-references");
const { applyGeneratedTimeMentions, formatTargetKey } = require("../src/INASearch-Time");
const { packTimeMentions } = require("./pack-time-mentions");
const { indexStatuteRunIns } = require("./statute-run-ins");
const { applyStatuteStatusMetadata } = require("./statute-status");
const { prepareDeliveryCorpus } = require("./corpus-delivery");
const { packCorpusForDelivery } = require("../src/INASearch-Corpus-Packing");

const root = path.resolve(__dirname, "..");
const sourceDir = path.join(root, "src");

function readAssignedObject(fileName, propertyName) {
  const sandbox = { window: {} };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(sourceDir, fileName), "utf8"), sandbox, { filename: fileName });
  return JSON.parse(JSON.stringify(sandbox.window[propertyName]));
}

function sha256(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

function sanitizeToken(value) {
  return String(value || "")
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 14) || "0";
}

function normSection(value) {
  return String(value || "").replace(/[–—]/g, "-").trim();
}

const REFERENCE_FIXES = new Map([
  ["42:7", null], // corrected to 42:1320b-7 below
  ["18:274", null],
  ["20:655.202", null],
  ["8:214.2", null],
  ["49:4106", null],
  ["22:7081", null],
  ["22:4212-421", null]
]);

function extractOperativeUscRefsFromRefList(refs, sourceText, selfTitle, outSet) {
  if (!Array.isArray(refs) || !refs.length) return;
  const textStr = String(sourceText || "");
  for (const ref of refs) {
    if (!ref || ref.family !== "usc") continue;
    let t = String(ref.targetTitle || "").trim();
    let s = normSection(ref.targetSection || "");
    if (!t || !s || t === String(selfTitle)) continue;
    const lowerKey = `${t.toLowerCase()}:${s.toLowerCase()}`;
    if (lowerKey === "42:7") { t = "42"; s = "1320b-7"; }
    else if (REFERENCE_FIXES.has(lowerKey)) continue;
    if (lowerKey === "42:14611-16" || lowerKey === "34:40311-16") continue;

    const spanText = textStr.slice(ref.start || 0, ref.end || 0);
    const afterText = textStr.slice(ref.end || 0, (ref.end || 0) + 120);
    if (/\bet\s+seq\.?/i.test(spanText) || /^\s*et\s+seq\.?/i.test(afterText)) continue;
    if (/\b\d+[a-z]*\s+(?:to|through)\s+\d+[a-z]*\b/i.test(spanText)) continue;
    if (/\b\d+[a-z]*\s*[–—]\s*\d+[a-z]*\b/i.test(spanText) && !/^\d+[a-z]*-\d+$/i.test(s)) continue;

    let isRange = false;
    const rangeRegex = /\b(\d+[a-z]*)(?:\s+(?:to|through)\s+|\s*[–—]\s*)(\d+[a-z]*)\b/gi;
    let m;
    while ((m = rangeRegex.exec(textStr)) !== null) {
      const rStart = m.index, rEnd = m.index + m[0].length;
      if ((ref.start || 0) < rEnd && (ref.end || textStr.length) > rStart) {
        if (normSection(m[0]).replace(/\s+/g, "").toLowerCase() !== s.toLowerCase()) {
          isRange = true;
          break;
        }
      }
    }
    if (isRange) continue;
    outSet.add(`${t}:${s}`);
  }
}

function collectStatuteRecordMeta(section, defaultTitle = 8) {
  const times = new Set();
  const refs = new Set();
  const selfTitle = String(section.title || defaultTitle);

  const collectTimes = obj => {
    if (!obj || typeof obj !== "object") return;
    for (const prop of ["times", "continuationTimes", "headingTimes", "preambleTimes", "xTimes", "captionTimes"]) {
      for (const item of obj[prop] || []) {
        const key = item.targetKey || (item.target ? formatTargetKey(item.target) : "");
        if (key) times.add(key);
      }
    }
  };

  collectTimes(section);
  if (!section.historical) {
    extractOperativeUscRefsFromRefList(section.preambleReferences, section.preamble, selfTitle, refs);
  }

  const walkBody = nodes => {
    for (const node of nodes || []) {
      collectTimes(node);
      if (!section.historical) {
        extractOperativeUscRefsFromRefList(node.references, node.text, selfTitle, refs);
        extractOperativeUscRefsFromRefList(node.continuationReferences, node.continuation, selfTitle, refs);
      }
      walkBody(node.children);
    }
  };
  walkBody(section.body);
  for (const note of section.notes || []) collectTimes(note);

  return { times: [...times], refs: [...refs] };
}

function collectCfrRecordMeta(record) {
  const times = new Set();
  const refs = new Set();
  const collectTimes = obj => {
    if (!obj || typeof obj !== "object") return;
    for (const prop of ["times", "continuationTimes", "headingTimes", "preambleTimes", "xTimes", "captionTimes"]) {
      for (const item of obj[prop] || []) {
        const key = item.targetKey || (item.target ? formatTargetKey(item.target) : "");
        if (key) times.add(key);
      }
    }
  };
  collectTimes(record);
  const walkBlocks = (blocks, inNote = false) => {
    for (const block of blocks || []) {
      collectTimes(block);
      if (!inNote) {
        extractOperativeUscRefsFromRefList(block.xReferences, block.x, "", refs);
      }
      if (block.t === "table") {
        for (const row of block.rows || []) {
          for (const cell of row || []) {
            collectTimes(cell);
            if (!inNote) extractOperativeUscRefsFromRefList(cell.xReferences, cell.x, "", refs);
          }
        }
      }
      if (block.t === "note") walkBlocks(block.blocks, true);
    }
  };
  walkBlocks(record.blocks, false);
  return { times: [...times], refs: [...refs] };
}

function packAndWriteShard(miniCorpus, prefix, shardsDir, tier = "core", brotliQuality = 11) {
  packLegalReferences(miniCorpus);
  packTimeMentions(miniCorpus);
  const delivered = prepareDeliveryCorpus(miniCorpus);
  const packed = packCorpusForDelivery(delivered);
  packed.tier = tier;
  const preliminaryJson = Buffer.from(JSON.stringify(packed), "utf8");
  const hash10 = sha256(preliminaryJson).slice(0, 10);
  const shardId = `${prefix}`;
  packed.shardId = shardId;
  const finalJson = Buffer.from(JSON.stringify(packed), "utf8");
  const uncompressedSha256 = sha256(finalJson);
  const compressed = zlib.brotliCompressSync(finalJson, {
    params: { [zlib.constants.BROTLI_PARAM_QUALITY]: brotliQuality }
  });
  const fileName = `${prefix}-${hash10}.br`;
  fs.writeFileSync(path.join(shardsDir, fileName), compressed);
  return {
    id: shardId,
    file: `shards/${fileName}`,
    tier,
    cb: compressed.byteLength,
    ub: finalJson.byteLength,
    sha: uncompressedSha256
  };
}

function buildCoreCorpus() {
  const fullCorpus = readAssignedObject("INASearch-Corpus.js", "INA_SEARCH_CORPUS");
  fullCorpus.inaHierarchy = readAssignedObject("INASearch-INA-Hierarchy.js", "INA_SEARCH_INA_HIERARCHY");
  fullCorpus.legalReferencePolicy = readAssignedObject("INASearch-Legal-Reference-Policy.js", "INA_SEARCH_LEGAL_REFERENCE_POLICY");
  const statuteFootnoteSource = readAssignedObject("INASearch-Statute-Footnotes.js", "INA_SEARCH_STATUTE_FOOTNOTES");
  applyStatuteFootnotes(fullCorpus, statuteFootnoteSource);
  fullCorpus.cfr = readAssignedObject("INASearch-CFR.js", "INA_SEARCH_CFR");
  const statuteReferenceSource = readAssignedObject("INASearch-Statute-References.js", "INA_SEARCH_STATUTE_REFERENCES");
  applyStatuteReferences(fullCorpus, statuteReferenceSource);
  require("./historical-ina.js").applyHistoricalIna(fullCorpus);
  applyStatuteStatusMetadata(fullCorpus);
  require("./historical-usc.js").applyHistoricalUsc(fullCorpus);
  if (fullCorpus.title8Update) fullCorpus.corpusVersion = fullCorpus.title8Update.corpusVersion;
  fullCorpus.corpusVersion += "-usc-order.1-uslm.1";
  indexStatuteRunIns(fullCorpus);
  fullCorpus.referencedUsc = JSON.parse(fs.readFileSync(path.join(root, "sources/legal/referenced-usc/corpus.json"), "utf8"));
  fullCorpus.uscHierarchyLinks = JSON.parse(fs.readFileSync(path.join(root, "sources/legal/usc-hierarchy-links.json"), "utf8"));
  indexStatuteRunIns({ title8: { sections: fullCorpus.referencedUsc.titles.flatMap(title => title.sections) } });
  fullCorpus.legalReferenceExceptions = JSON.parse(fs.readFileSync(path.join(root, "sources", "legal", "embedded-reference-exceptions.json"), "utf8"));
  fullCorpus.historicalLocatorCorrections = JSON.parse(fs.readFileSync(path.join(root, "sources", "legal", "historical-reference-locators.json"), "utf8"));
  applyGeneratedLegalReferences(fullCorpus);
  require("./historical-ina.js").applyHistoricalReferences(fullCorpus);
  const definitionSource = readAssignedObject("INASearch-Definitions.js", "INA_SEARCH_DEFINITIONS");
  const uscisGlossarySource = readAssignedObject("INASearch-USCIS-Glossary.js", "INA_SEARCH_USCIS_GLOSSARY");
  fullCorpus.definitions = buildDefinitionCatalog(fullCorpus, definitionSource, uscisGlossarySource);
  fullCorpus.timeMentionResolutions = JSON.parse(fs.readFileSync(path.join(root, "sources", "legal", "time-mention-resolutions.json"), "utf8"));
  applyGeneratedTimeMentions(fullCorpus);
  return fullCorpus;
}

function main() {
  const outputDir = path.resolve(process.argv[2] || path.join(root, "tmp", "corpus-bundles"));
  const shardsDir = path.join(outputDir, "shards");
  fs.mkdirSync(shardsDir, { recursive: true });

  const fullCorpus = buildCoreCorpus();
  const capturedAt = fullCorpus?.sources?.title8?.capturedAt || "";

  const shards = [];
  const recordMeta = {};
  const title8Chapters = [];
  const coreRefUscTitles = [];
  const coreCfrParts = [];

  // 1. Partition Title 8 U.S.C. by chapter
  const t8ByChapter = new Map();
  for (const section of fullCorpus.title8.sections) {
    const chNum = String(section.breadcrumb?.[0]?.number || "misc");
    const chTitle = String(section.breadcrumb?.[0]?.title || "");
    if (!t8ByChapter.has(chNum)) t8ByChapter.set(chNum, { num: chNum, heading: chTitle, sections: [] });
    t8ByChapter.get(chNum).sections.push(section);
    recordMeta[`u:8:${section.section}`] = collectStatuteRecordMeta(section, 8);
  }

  for (const [chNum, group] of t8ByChapter.entries()) {
    const mini = {
      schemaVersion: fullCorpus.schemaVersion,
      corpusVersion: fullCorpus.corpusVersion,
      sources: { title8: { capturedAt } },
      title8: { sections: structuredClone(group.sections) },
      referencedUsc: { titles: [] },
      cfr: { parts: [], sections: [], appendices: [] }
    };
    const shardEntry = packAndWriteShard(mini, `u08-c${sanitizeToken(chNum)}`, shardsDir, "core", 11);
    const shardIdx = shards.length;
    shards.push(shardEntry);
    title8Chapters.push({
      num: chNum,
      heading: group.heading,
      sections: group.sections.map(sec => ({
        sec: String(sec.section),
        key: `u:8:${sec.section}`,
        shardId: shardEntry.id,
        shardIdx
      }))
    });
  }

  // 2. Partition Referenced U.S.C. by title
  for (const refTitle of fullCorpus.referencedUsc.titles || []) {
    const tNum = String(refTitle.number);
    for (const sec of refTitle.sections || []) {
      recordMeta[`u:${tNum.toLowerCase()}:${sec.section}`] = collectStatuteRecordMeta(sec, Number(tNum));
    }
    const mini = {
      schemaVersion: fullCorpus.schemaVersion,
      corpusVersion: fullCorpus.corpusVersion,
      sources: { title8: { capturedAt } },
      title8: { sections: [] },
      referencedUsc: {
        titles: [{
          number: refTitle.number,
          name: refTitle.name,
          sections: structuredClone(refTitle.sections || [])
        }]
      },
      cfr: { parts: [], sections: [], appendices: [] }
    };
    const padT = String(refTitle.number).padStart(2, "0");
    const shardEntry = packAndWriteShard(mini, `u${padT}-core`, shardsDir, "core", 11);
    const shardIdx = shards.length;
    shards.push(shardEntry);
    coreRefUscTitles.push({
      num: tNum,
      name: refTitle.name || `Title ${tNum}`,
      sections: (refTitle.sections || []).map(sec => ({
        sec: String(sec.section),
        key: `u:${tNum.toLowerCase()}:${sec.section}`,
        ch: String(sec.breadcrumb?.find(b => b.kind === "chapter")?.number || "1"),
        chHeading: String(sec.breadcrumb?.find(b => b.kind === "chapter")?.title || ""),
        shardId: shardEntry.id,
        shardIdx
      }))
    });
  }

  // 3. Partition Core CFR by part
  const cfrSectionsByPart = new Map();
  for (const sec of fullCorpus.cfr.sections || []) {
    if (!cfrSectionsByPart.has(sec.partId)) cfrSectionsByPart.set(sec.partId, []);
    cfrSectionsByPart.get(sec.partId).push(sec);
    recordMeta[`c:${sec.title}:${sec.section}`] = collectCfrRecordMeta(sec);
  }
  const cfrAppendicesByPart = new Map();
  for (const app of fullCorpus.cfr.appendices || []) {
    if (!cfrAppendicesByPart.has(app.partId)) cfrAppendicesByPart.set(app.partId, []);
    cfrAppendicesByPart.get(app.partId).push(app);
    recordMeta[`a:${app.id}`] = collectCfrRecordMeta(app);
  }

  for (const part of fullCorpus.cfr.parts || []) {
    const pSecs = cfrSectionsByPart.get(part.id) || [];
    const pApps = cfrAppendicesByPart.get(part.id) || [];
    const mini = {
      schemaVersion: fullCorpus.schemaVersion,
      corpusVersion: fullCorpus.corpusVersion,
      sources: { title8: { capturedAt } },
      title8: { sections: [] },
      referencedUsc: { titles: [] },
      cfr: {
        parts: [structuredClone(part)],
        sections: structuredClone(pSecs),
        appendices: structuredClone(pApps)
      }
    };
    const padT = String(part.title).padStart(2, "0");
    const shardEntry = packAndWriteShard(mini, `c${padT}-p${sanitizeToken(part.part)}`, shardsDir, "core", 11);
    const shardIdx = shards.length;
    shards.push(shardEntry);

    const chItem = (part.hierarchy || []).find(h => h.type === "chapter");
    const subchItem = (part.hierarchy || []).find(h => h.type === "subchapter");
    coreCfrParts.push({
      title: Number(part.title),
      part: String(part.part),
      partId: part.id,
      ch: String(chItem?.number || ""),
      subch: String(subchItem?.number || ""),
      heading: String(part.heading || ""),
      uscMappings: part.uscMappings || [],
      authorityText: String(part.authority || ""),
      shardId: shardEntry.id,
      shardIdx,
      sections: pSecs.map(s => String(s.section)),
      appendices: pApps.map(a => ({ id: String(a.id), label: String(a.label || a.heading || a.id) }))
    });
  }

  // 4. Write Core shell metadata (`core-meta.json.br`) without heavy record arrays
  const metaShell = structuredClone({
    ...fullCorpus,
    title8: { ...fullCorpus.title8, sections: [] },
    referencedUsc: { ...fullCorpus.referencedUsc, titles: [] },
    cfr: { ...fullCorpus.cfr, parts: [], sections: [], appendices: [] }
  });
  packLegalReferences(metaShell);
  packTimeMentions(metaShell);
  const deliveredMeta = packCorpusForDelivery(prepareDeliveryCorpus(metaShell));
  const metaJson = Buffer.from(JSON.stringify(deliveredMeta), "utf8");
  const metaCompressed = zlib.brotliCompressSync(metaJson, {
    params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 }
  });
  fs.writeFileSync(path.join(outputDir, "core-meta.json.br"), metaCompressed);

  // 5. Compact INA crosswalk for catalog
  const t8SecSet = new Set(fullCorpus.title8.sections.map(s => String(s.section)));
  const catalogCrosswalk = [];
  for (const row of fullCorpus.inaCrosswalk || []) {
    if (row.hasEquivalent === false || row.isNote) continue;
    const uscSec = String(row.localSection || row.uscSection || "");
    if (!uscSec || !t8SecSet.has(uscSec)) continue;
    const inaTitle = String(row.group || "").match(/^Title\s+([IVX]+)/i)?.[1]?.toUpperCase() || "";
    const t8Rec = fullCorpus.title8.sections.find(s => String(s.section) === uscSec);
    const ch = String(t8Rec?.breadcrumb?.[0]?.number || "12");
    catalogCrosswalk.push({
      ina: String(row.inaSection),
      usc: uscSec,
      title: "8",
      ch,
      ...(inaTitle ? { inaTitle } : {}),
      ...(row.historicalMapping ? { hist: 1 } : {})
    });
  }

  const exportIndex = {
    schemaVersion: 1,
    corpusVersion: fullCorpus.corpusVersion,
    capturedAt,
    cfrTitleNames: fullCorpus.cfr.titleNames || {},
    coreMeta: {
      file: "core-meta.json.br",
      cb: metaCompressed.byteLength,
      ub: metaJson.byteLength,
      sha: sha256(metaJson)
    },
    shards,
    inaCrosswalk: catalogCrosswalk,
    title8Chapters,
    coreRefUscTitles,
    coreCfrParts,
    recordMeta
  };

  fs.writeFileSync(path.join(outputDir, ".core-export-index.json"), JSON.stringify(exportIndex));
  console.log(JSON.stringify({
    corpusVersion: fullCorpus.corpusVersion,
    coreShards: shards.length,
    coreMetaCompressedBytes: metaCompressed.byteLength,
    totalCoreShardCompressedBytes: shards.reduce((sum, s) => sum + s.cb, 0),
    coreRecords: Object.keys(recordMeta).length
  }));
}

if (require.main === module) {
  main();
}

module.exports = { extractOperativeUscRefsFromRefList, collectStatuteRecordMeta, collectCfrRecordMeta };
