#!/usr/bin/env node
"use strict";
require("./check-node");

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const readline = require("readline");
const zlib = require("zlib");

const { indexStatuteRunIns } = require("./statute-run-ins");
const { applyGeneratedLegalReferences } = require("./legal-references");
const { packLegalReferences } = require("./pack-legal-references");
const { applyGeneratedTimeMentions } = require("../src/INASearch-Time");
const { packTimeMentions } = require("./pack-time-mentions");
const { prepareDeliveryCorpus } = require("./corpus-delivery");
const { packCorpusForDelivery } = require("../src/INASearch-Corpus-Packing");
const { collectStatuteRecordMeta, collectCfrRecordMeta } = require("./export-core-corpus");

function sha256(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

function classifyUslmHref(href, text, knownUscSections) {
  const value = String(href || "");
  let match = value.match(/^\/us\/usc\/t([^/]+)\/s([^/]+)(?:\/(.*))?$/);
  if (match) {
    const rawTitle = match[1].toLowerCase();
    const baseTitle = rawTitle.endsWith("a") && /^\d+a$/.test(rawTitle) ? rawTitle.slice(0, -1) : rawTitle;
    const section = match[2];
    const targetPath = match[3] ? match[3].split("/").filter(Boolean) : [];
    const resolvedTitle = knownUscSections.has(`${baseTitle}:${section}`) ? baseTitle : match[1];
    return {
      family: "usc",
      resolution: "official-source-only",
      targetKind: "usc",
      targetTitle: resolvedTitle,
      targetSection: section,
      targetPath,
      officialUrl: `https://uscode.house.gov/view.xhtml?edition=prelim&num=0&req=${encodeURIComponent(`granuleid:USC-prelim-title${match[1]}-section${section}`)}`
    };
  }
  match = value.match(/^\/us\/pl\/(\d+)\/(\d+)(?:\/(.*))?$/);
  if (match) {
    return {
      family: "public-law",
      resolution: "official-source-only",
      targetKind: "public-law",
      targetCongress: match[1],
      targetLaw: match[2],
      targetPath: match[3] ? match[3].split("/").filter(Boolean) : [],
      officialUrl: `https://www.govinfo.gov/app/details/PLAW-${match[1]}publ${match[2]}`
    };
  }
  match = value.match(/^\/us\/stat\/([^/]+)\/([^/]+)(?:\/(.*))?$/);
  if (match) {
    return {
      family: "statutes-at-large",
      resolution: "official-source-only",
      targetKind: "statutes-at-large",
      targetVolume: match[1],
      targetPage: match[2],
      targetPath: match[3] ? match[3].split("/").filter(Boolean) : [],
      officialUrl: `https://www.govinfo.gov/app/details/STATUTE-${match[1]}/STATUTE-${match[1]}-Pg${match[2]}`
    };
  }
  if (/^\/us\/act\//.test(value)) {
    return {
      family: "public-law",
      resolution: "official-source-only",
      targetKind: "act",
      targetPath: value.split("/").filter(Boolean).slice(2),
      officialUrl: `https://www.govinfo.gov/app/search/%7B%22query%22%3A%22${encodeURIComponent(String(text || ""))}%22%7D`
    };
  }
  return null;
}

function hydrateRawUslmRefsOnObject(obj, sourceKind, knownUscSections) {
  if (!obj || typeof obj !== "object") return;
  const fieldPairs = [
    ["_rawRefs", "text", "references"],
    ["_rawHeadingRefs", "heading", "headingReferences"],
    ["_rawPreambleRefs", "preamble", "preambleReferences"],
    ["_rawCreditRefs", "sourceCredit", "sourceCreditReferences"]
  ];
  for (const [rawKey, textField, outField] of fieldPairs) {
    if (!Array.isArray(obj[rawKey])) continue;
    const text = String(obj[textField] || "");
    const converted = [];
    let cursor = 0;
    for (let i = 0; i < obj[rawKey].length; i += 1) {
      const item = obj[rawKey][i];
      const refText = String(item.text || "").trim();
      const href = String(item.href || "");
      if (!refText || !href || !text) continue;
      let start = Number.isInteger(item.start) && text.slice(item.start, item.start + refText.length) === refText
        ? item.start
        : text.indexOf(refText, cursor);
      if (start < 0) start = text.indexOf(refText);
      if (start < 0) continue;
      const end = start + refText.length;
      cursor = end;
      const target = classifyUslmHref(href, refText, knownUscSections);
      if (!target) continue;
      converted.push({
        id: `uslm-${start}-${i + 1}`,
        start,
        end,
        text: refText,
        ...target,
        houseHref: href,
        sourceKind,
        provenance: "house-uslm-ref",
        ruleId: "house-uslm-ref"
      });
    }
    delete obj[rawKey];
    if (converted.length) obj[outField] = converted;
  }
}

function attachUslmRefsToSection(section, knownUscSections) {
  hydrateRawUslmRefsOnObject(section, "preamble", knownUscSections);
  hydrateRawUslmRefsOnObject(section, "sourceCredit", knownUscSections);
  const walk = nodes => {
    for (const node of nodes || []) {
      hydrateRawUslmRefsOnObject(node, "operative", knownUscSections);
      walk(node.children);
    }
  };
  walk(section.body);
  for (const note of section.notes || []) {
    hydrateRawUslmRefsOnObject(note, "note", knownUscSections);
  }
}

function main() {
  const knownPath = process.argv[2];
  const outputDir = process.argv[3];
  if (!knownPath || !outputDir) {
    throw new Error("Usage: node tools/pack-shard-worker.js <known-sections.json> <outputDir>");
  }
  const shardsDir = path.join(outputDir, "shards");
  const knownData = JSON.parse(fs.readFileSync(knownPath, "utf8"));
  const knownUscSections = new Set(knownData.usc || []);
  const knownActiveUscSections = new Set(knownData.activeUsc || knownData.usc || []);
  const knownCfrSections = new Set(knownData.cfr || []);
  const corpusVersion = String(knownData.corpusVersion || "");
  const capturedAt = String(knownData.capturedAt || "");

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

  rl.on("line", line => {
    if (!line.trim()) return;
    let job;
    try {
      job = JSON.parse(line);
      const payload = job.inputFile ? JSON.parse(fs.readFileSync(job.inputFile, "utf8")) : job.payload;
      if (job.inputFile) {
        try { fs.unlinkSync(job.inputFile); } catch {}
      }

      const mini = {
        schemaVersion: 2,
        corpusVersion,
        unreviewedExtendedTitle: true,
        ...(typeof job.positiveLaw === "boolean" ? { positiveLaw: job.positiveLaw } : {}),
        knownUscSections,
        knownCfrSections,
        sources: { title8: { capturedAt } },
        title8: { sections: [] },
        referencedUsc: { titles: [] },
        cfr: { parts: [], sections: [], appendices: [] }
      };

      if (job.kind === "usc") {
        const titleNum = Number(job.titleNum);
        const sections = payload.sections || [];
        for (const sec of sections) attachUslmRefsToSection(sec, knownUscSections);
        indexStatuteRunIns({ title8: { sections } });
        if (titleNum === 8) {
          mini.title8.sections = sections;
        } else {
          mini.referencedUsc.titles = [{
            number: titleNum,
            name: String(job.titleName || `Title ${titleNum}`),
            sections
          }];
        }
      } else if (job.kind === "cfr") {
        mini.cfr.parts = payload.parts || [];
        mini.cfr.sections = payload.sections || [];
        mini.cfr.appendices = payload.appendices || [];
      } else {
        throw new Error(`Unknown shard job kind: ${job.kind}`);
      }

      applyGeneratedLegalReferences(mini);
      applyGeneratedTimeMentions(mini);

      const recordMeta = {};
      const filterActiveRefs = refs => refs.filter(r => {
        const [t, s] = String(r).split(":");
        return knownActiveUscSections.has(`${String(t).toLowerCase()}:${s}`);
      });

      if (job.kind === "usc") {
        const titleNum = Number(job.titleNum);
        const secs = titleNum === 8 ? mini.title8.sections : (mini.referencedUsc.titles[0]?.sections || []);
        for (const sec of secs) {
          const meta = collectStatuteRecordMeta(sec, titleNum);
          recordMeta[`u:${titleNum}:${sec.section}`] = {
            times: meta.times,
            refs: filterActiveRefs(meta.refs)
          };
        }
      } else {
        for (const sec of mini.cfr.sections) {
          const meta = collectCfrRecordMeta(sec);
          recordMeta[`c:${sec.title}:${sec.section}`] = {
            times: meta.times,
            refs: filterActiveRefs(meta.refs)
          };
        }
        for (const app of mini.cfr.appendices) {
          const meta = collectCfrRecordMeta(app);
          recordMeta[`a:${app.id}`] = {
            times: meta.times,
            refs: filterActiveRefs(meta.refs)
          };
        }
      }

      // Drop non-serializable Set helpers before delivery packing
      delete mini.knownUscSections;
      delete mini.knownCfrSections;
      delete mini.unreviewedExtendedTitle;
      delete mini.positiveLaw;

      packLegalReferences(mini);
      packTimeMentions(mini);
      const delivered = prepareDeliveryCorpus(mini);
      const packed = packCorpusForDelivery(delivered);
      packed.tier = job.tier || "extended";

      const prelimBytes = Buffer.from(JSON.stringify(packed), "utf8");
      const hash10 = sha256(prelimBytes).slice(0, 10);
      const shardId = String(job.prefix);
      packed.shardId = shardId;

      const finalBytes = Buffer.from(JSON.stringify(packed), "utf8");
      const uncompressedSha = sha256(finalBytes);
      const quality = Number.isInteger(job.brotliQuality) ? job.brotliQuality : 7;
      const compressed = zlib.brotliCompressSync(finalBytes, {
        params: { [zlib.constants.BROTLI_PARAM_QUALITY]: quality }
      });
      const fileName = `${job.prefix}-${hash10}.br`;
      fs.writeFileSync(path.join(shardsDir, fileName), compressed);

      process.stdout.write(JSON.stringify({
        ok: true,
        jobId: job.jobId,
        shard: {
          id: shardId,
          file: `shards/${fileName}`,
          tier: packed.tier,
          cb: compressed.byteLength,
          ub: finalBytes.byteLength,
          sha: uncompressedSha
        },
        recordMeta
      }) + "\n");
    } catch (error) {
      process.stdout.write(JSON.stringify({
        ok: false,
        jobId: job?.jobId,
        prefix: job?.prefix,
        error: error?.stack || error?.message || String(error)
      }) + "\n");
    }
  });
}

main();
