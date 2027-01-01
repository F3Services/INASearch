#!/usr/bin/env node
"use strict";
require("./check-node");

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const timeEngine = require("../src/INASearch-Time");
const { packTimeMentions, unpackTimeMentions } = require("./pack-time-mentions");
const { compareTimeCorpora } = require("./compare-time-corpora");
const { applyStatuteFootnotes } = require("./statute-footnotes");
const { applyStatuteStatusMetadata } = require("./statute-status");
const { indexStatuteRunIns } = require("./statute-run-ins");

const root = path.resolve(__dirname, "..");

function assigned(fileName, property) {
  const sandbox = { window: {} };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(root, "src", fileName), "utf8"), sandbox, { filename: fileName });
  return JSON.parse(JSON.stringify(sandbox.window[property]));
}

function loadCanonicalCorpus() {
  const corpus = assigned("INASearch-Corpus.js", "INA_SEARCH_CORPUS");
  corpus.inaHierarchy = assigned("INASearch-INA-Hierarchy.js", "INA_SEARCH_INA_HIERARCHY");
  applyStatuteFootnotes(corpus, assigned("INASearch-Statute-Footnotes.js", "INA_SEARCH_STATUTE_FOOTNOTES"));
  require("./historical-ina").applyHistoricalIna(corpus);
  applyStatuteStatusMetadata(corpus);
  require("./historical-usc").applyHistoricalUsc(corpus);
  indexStatuteRunIns(corpus);
  corpus.cfr = assigned("INASearch-CFR.js", "INA_SEARCH_CFR");
  corpus.referencedUsc = JSON.parse(fs.readFileSync(path.join(root, "sources/legal/referenced-usc/corpus.json"), "utf8"));
  indexStatuteRunIns({ title8: { sections: corpus.referencedUsc.titles.flatMap(title => title.sections) } });
  corpus.timeMentionResolutions = JSON.parse(fs.readFileSync(path.join(root, "sources/legal/time-mention-resolutions.json"), "utf8"));
  return corpus;
}

const corpus = loadCanonicalCorpus();
const validation = timeEngine.validateTimeMentionResolutions(corpus);
assert.equal(validation.valid, true);
assert(validation.count > 0, "Expected audited time-mention manual resolutions.");

// 1. Stale SHA-256 guard must reject mismatched source hashes at build time
const badShaCorpus = structuredClone(corpus);
badShaCorpus.timeMentionResolutions.resolutions[0].sourceTextSha256 = "0".repeat(64);
assert.throws(() => timeEngine.validateTimeMentionResolutions(badShaCorpus), /Stale time-mention resolutions/);

// 2. Stale span text guard must reject drifted offsets at build time
const badSpanCorpus = structuredClone(corpus);
badSpanCorpus.timeMentionResolutions.resolutions[0].start += 1;
assert.throws(() => timeEngine.validateTimeMentionResolutions(badSpanCorpus), /Stale time-mention resolutions/);

// 3. Non-overlap guard must reject overlapping manual resolutions on the same field
const overlapCorpus = structuredClone(corpus);
const first = overlapCorpus.timeMentionResolutions.resolutions[0];
overlapCorpus.timeMentionResolutions.resolutions.push({
  ...first,
  id: `${first.id}-duplicate-overlap`,
  start: first.start + 1
});
assert.throws(() => timeEngine.validateTimeMentionResolutions(overlapCorpus), /Overlapping time-mention resolutions/);

// 4. Full corpus generation + pack -> unpack round-trip parity
timeEngine.applyGeneratedTimeMentions(corpus);
const unpackedSnapshot = structuredClone(corpus);
packTimeMentions(corpus);
assert(Array.isArray(corpus.timeMentionPacking?.targets) && corpus.timeMentionPacking.targets.length > 100);
const roundTripped = structuredClone(corpus);
unpackTimeMentions(roundTripped);
const diff = compareTimeCorpora(unpackedSnapshot, roundTripped);
assert.equal(diff.rows.length, 0, "packTimeMentions -> unpackTimeMentions must preserve every mention identically.");
assert.equal(diff.sourceChanges.length, 0, "packTimeMentions -> unpackTimeMentions must not alter any source text.");

// 5. Incremental live eCFR updater parity (`applyCfrTimeMentions` on packed corpus)
const incremental = structuredClone(corpus);
const targetSection = incremental.cfr.sections.find(sec => sec.id === "8:214.2");
assert(targetSection, "Expected 8 CFR 214.2 in corpus.");
delete targetSection._tm;
timeEngine.applyCfrTimeMentions(incremental, ["8:214"]);
const incrementalUnpacked = structuredClone(incremental);
unpackTimeMentions(incrementalUnpacked);
const updaterDiff = compareTimeCorpora(unpackedSnapshot, incrementalUnpacked);
assert.equal(updaterDiff.rows.length, 0, "Incremental applyCfrTimeMentions must match full build time mentions.");

console.log("Time-mention source-guard, packing round-trip, and CFR updater parity tests passed.");
