#!/usr/bin/env node
"use strict";
require("./check-node");

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const timeEngine = require("../src/INASearch-Time");
const command = require("../src/INASearch-Command");
const occurrence = require("../src/INASearch-Occurrence");
const queryRuntime = require("../src/INASearch-Query");
const { packTimeMentions } = require("./pack-time-mentions");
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

function matches(targetKey, rawQuery) {
  const parsed = timeEngine.parseTimeQuery(rawQuery);
  assert(parsed.ok, `Expected valid time query "${rawQuery}", got: ${parsed.message}`);
  return timeEngine.timeTargetMatches(targetKey, parsed.spec);
}

function testUnitEquivalenciesAndRangeEndpoints() {
  // Bidirectional unit equivalencies
  assert(matches("d|14|d", "2 weeks") && matches("d|2|wk", "14 days"));
  assert(matches("d|60|d", "2 months") && matches("d|2|mo", "60 days"));
  assert(matches("d|180|d", "6 months") && matches("d|6|mo", "180 days"));
  assert(matches("d|540|d", "18 months") && matches("d|540|d", "1.5 years") && matches("d|1.5|yr", "540 days"));
  assert(matches("d|12|mo", "1 year") && matches("d|1|yr", "12 months") && matches("d|365|d", "1 year") && matches("d|1|yr", "365 days"));
  assert(matches("d|52|wk", "1 year") && matches("d|1|yr", "52 weeks") && matches("d|4|qtr", "1 year"));
  assert(matches("d|24|hr", "1 day") && matches("d|1|d", "24 hours") && matches("d|30|min", "1/2 hour"));

  // Non-equivalencies (calendar boundaries remain clean)
  assert(!matches("d|1|mo", "28 days") && !matches("d|1|mo", "29 days") && !matches("d|1|mo", "31 days"));
  assert(!matches("d|364|d", "1 year") && !matches("d|4|wk", "1 month"));

  // Corpus duration ranges match on stated endpoints only (e.g. 8 CFR 214.1(k) "at least 1 year but not more than 5 years")
  const oneToFiveYears = "r|1|yr|5|yr|3";
  assert(matches(oneToFiveYears, "1 year") && matches(oneToFiveYears, "12 months") && matches(oneToFiveYears, "365 days"));
  assert(matches(oneToFiveYears, "5 years") && matches(oneToFiveYears, "60 months"));
  assert(!matches(oneToFiveYears, "2 years") && !matches(oneToFiveYears, "3 years") && !matches(oneToFiveYears, "4 years"));

  // Searched duration ranges match a corpus range when either stated endpoint falls inside the searched range
  assert(matches(oneToFiveYears, "4-6 years"), "5-year endpoint falls within 4-6 years");
  assert(matches(oneToFiveYears, "6 months-2 years"), "1-year endpoint falls within 6 months-2 years");
  assert(!matches(oneToFiveYears, "2-4 years"), "Neither 1 year nor 5 years falls within 2-4 years");

  // INA 212(a)(9)(B)(i)(I) "more than 180 days but less than 1 year"
  const unlawfulPresenceThreeYearBar = "r|180|d|1|yr|0";
  assert(matches(unlawfulPresenceThreeYearBar, "180 days") && matches(unlawfulPresenceThreeYearBar, "6 months"));
  assert(matches(unlawfulPresenceThreeYearBar, "1 year") && matches(unlawfulPresenceThreeYearBar, "12 months"));
  assert(matches(unlawfulPresenceThreeYearBar, "150-200 days"));
  assert(!matches(unlawfulPresenceThreeYearBar, "60 days") && !matches(unlawfulPresenceThreeYearBar, "9 months"));

  // Fixed dates & year spans
  assert(matches("f|2026|2026", "fixed") && matches("f|0|0", "fixed"));
  assert(matches("f|2026|2026", "2026-2027") && matches("f|2024|2027", "2026-2027"));
  assert(!matches("f|0|0", "2026-2027") && !matches("f|2025|2025", "2026-2027"));
  assert(!matches("f|2026|2026", "any"));
}

function testCommandGrammarAndQuotePreservation() {
  // Bare "240" does not force search mode (allowing navigation to INA 240), while "240 days" forces search mode via implicit time recognition
  const bare240 = command.parseCommand("240");
  assert.equal(bare240.ok, true);
  assert.equal(bare240.forcedSearch, false);

  const implicit240 = command.parseCommand("240 days");
  assert.equal(implicit240.ok, true);
  assert.equal(implicit240.forcedSearch, true);
  assert.equal(implicit240.expression.type, "time");
  assert.equal(implicit240.expression.implicit, true);

  // Quotes remain exact literal phrases ("60 days" -> phrase atom, NOT semantic time)
  const quoted = command.parseCommand('"60 days"');
  assert.equal(quoted.ok, true);
  assert.equal(quoted.expression.type, "atom");
  assert.equal(quoted.expression.kind, "phrase");
  assert.equal(quoted.expression.value, "60 days");

  // Explicit time: supports unquoted multi-word ranges, comma lists without splitting workspace panes, and quoted operands
  const multi = command.parseCommand("time:30 days,60 days H-2A");
  assert.equal(multi.ok, true);
  const split = command.splitTopLevelCommands("time:30 days,60 days");
  assert.equal(split.hasTopLevelComma, false);
  assert.equal(split.segments.length, 1);

  const explicitQuoted = command.parseCommand('time:"60 days"');
  assert.equal(explicitQuoted.ok, true);
  assert.equal(explicitQuoted.expression.type, "time");

  // word: and backslash escape keep literal behavior
  const wordMode = command.parseCommand("word:(60 days)");
  assert.notEqual(wordMode.expression.type, "time");
  const escaped = command.parseCommand("\\60 days");
  assert.notEqual(escaped.expression.type, "time");
}

function testRealCorpusSearch() {
  const corpus = assigned("INASearch-Corpus.js", "INA_SEARCH_CORPUS");
  corpus.inaHierarchy = assigned("INASearch-INA-Hierarchy.js", "INA_SEARCH_INA_HIERARCHY");
  applyStatuteFootnotes(corpus, assigned("INASearch-Statute-Footnotes.js", "INA_SEARCH_STATUTE_FOOTNOTES"));
  require("./historical-ina").applyHistoricalIna(corpus);
  applyStatuteStatusMetadata(corpus);
  require("./historical-usc").applyHistoricalUsc(corpus);
  indexStatuteRunIns(corpus);
  corpus.cfr = assigned("INASearch-CFR.js", "INA_SEARCH_CFR");
  corpus.timeMentionResolutions = JSON.parse(fs.readFileSync(path.join(root, "sources/legal/time-mention-resolutions.json"), "utf8"));
  timeEngine.applyGeneratedTimeMentions(corpus);
  packTimeMentions(corpus);

  const inaToUsc = new Map();
  for (const row of corpus.inaCrosswalk || []) {
    if (row.inaSection && row.uscSection && !inaToUsc.has(String(row.inaSection))) {
      inaToUsc.set(String(row.inaSection), String(row.uscSection));
    }
  }

  const resolveScope = raw => {
    const text = raw.trim();
    const cfr = text.match(/^(\d+)\s+CFR\s+([0-9A-Za-z.]+)(.*)$/i);
    if (cfr) {
      const id = `${cfr[1]}:${cfr[2]}`;
      const pathParts = [...(cfr[3] || "").matchAll(/\(([^()]+)\)/g)].map(m => m[1]);
      return { valid: true, family: "cfr", sectionIds: new Set([id]), pathsBySection: new Map([[id, pathParts]]) };
    }
    const ina = text.match(/^(?:INA\s+)?([0-9A-Za-z.]+)(.*)$/i);
    if (ina) {
      const usc = inaToUsc.get(ina[1]) || ina[1];
      const id = `8-${usc}`;
      const pathParts = [...(ina[2] || "").matchAll(/\(([^()]+)\)/g)].map(m => m[1]);
      return { valid: true, family: "usc", sectionIds: new Set([id]), pathsBySection: new Map([[id, pathParts]]) };
    }
    return null;
  };

  const attachScopes = node => {
    if (!node) return node;
    if (node.type === "in" && !/^(?:law|notes|annotations|highlights(?:-exact)?|cfr|ina|usc|statutes)$/i.test(node.value)) {
      return { ...node, resolved: resolveScope(node.value) };
    }
    if (node.child) return { ...node, child: attachScopes(node.child) };
    if (node.children) return { ...node, children: node.children.map(attachScopes) };
    return node;
  };

  const projection = occurrence.buildProjection(corpus);
  const runSearch = (rawQuery, extraOptions = {}) => {
    const ast = command.parseCommand(rawQuery);
    assert.equal(ast.ok, true, `Expected valid search for "${rawQuery}"`);
    const expression = attachScopes(ast.expression);
    return queryRuntime.search(projection, { ...ast, expression }, { plan: { expression }, ...extraOptions });
  };

  // 1. Motivating H-2A 60-day grace period ("60 consecutive days" in 8 CFR 214.2(h)(13)(i)(C))
  assert(runSearch("in:8 CFR 214.2(h)(13)(i)(C) 60 days").totalOccurrences > 0, 'Implicit "60 days" must match "60 consecutive days"');
  assert(runSearch("in:8 CFR 214.2(h)(13)(i)(C) 2 months").totalOccurrences > 0, 'Equivalent "2 months" must match "60 consecutive days"');
  assert.equal(runSearch('in:8 CFR 214.2(h)(13)(i)(C) "60 days"').totalOccurrences, 0, 'Quoted "60 days" must stay exact literal phrase search');

  // 2. Hyphenated "30-day period" in 8 CFR 214.1(a)(4)(iii)
  assert(runSearch("in:8 CFR 214.1(a)(4)(iii) 30 days").totalOccurrences > 0);

  // 3. Spelled-out range in 8 CFR 214.1(k) ("at least 1 year but not more than 5 years"): endpoints & overlapping range queries only
  assert(runSearch("in:8 CFR 214.1(k) 5 years").totalOccurrences > 0);
  assert(runSearch("in:8 CFR 214.1(k) 12 months").totalOccurrences > 0);
  assert(runSearch("in:8 CFR 214.1(k) time:4-6 years").totalOccurrences > 0);
  assert.equal(runSearch("in:8 CFR 214.1(k) 4 years").totalOccurrences, 0);
  assert.equal(runSearch("in:8 CFR 214.1(k) time:2-4 years").totalOccurrences, 0);

  // 4. INA 212(a)(9)(B)(i)(I) ("more than 180 days but less than 1 year")
  assert(runSearch("in:INA 212(a)(9)(B)(i)(I) 6 months").totalOccurrences > 0);
  assert.equal(runSearch("in:INA 212(a)(9)(B)(i)(I) 9 months").totalOccurrences, 0);

  // 5. INA 301(g) ("five years, at least two of which" vs excluded "age of fourteen years")
  assert(runSearch("in:INA 301(g) 2 years").totalOccurrences > 0);
  assert.equal(runSearch("in:INA 301(g) 14 years").totalOccurrences, 0);

  // 6. INA 316(a) ("half of that time" -> 30 months / 2.5 years)
  assert(runSearch("in:INA 316(a) 30 months").totalOccurrences > 0);

  // 7. Indefinite article ("more than a year" in 8 CFR 208.4(a)(2)(ii)) & "immediate prior year" in 8 CFR 214.2(h)(13)(iii)(A)
  assert(runSearch("in:8 CFR 208.4(a)(2)(ii) 1 year").totalOccurrences > 0);
  assert(runSearch("in:8 CFR 214.2(h)(13)(iii)(A) 1 year").totalOccurrences > 0);

  // 8. Promoted CFR effective-date notes & fixed-year search (time:2026-2027)
  assert(runSearch("in:8 CFR 214.2 time:2026-2027").totalOccurrences > 0, "time:2026-2027 must match 8 CFR 214.2 effective-date notes in default law search");

  // 9. Boolean composition (OR, negation, exact-one)
  assert(runSearch("in:8 CFR 214.2(h)(13)(i)(C) (14 days OR 60 days)").totalOccurrences > 0);
  assert.equal(runSearch("in:8 CFR 214.2(h)(13)(i)(C) -time:60 days 2 months").totalOccurrences, 0);
  assert(runSearch("in:8 CFR 214.2(h)(13)(i)(C) ((60 days 90 days))").totalOccurrences > 0);
}

testUnitEquivalenciesAndRangeEndpoints();
testCommandGrammarAndQuotePreservation();
testRealCorpusSearch();
console.log("Time-period & fixed-date search tests passed.");
