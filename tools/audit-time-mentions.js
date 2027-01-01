#!/usr/bin/env node
"use strict";
require("./check-node");

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const timeEngine = require("../src/INASearch-Time");
const { packTimeMentions, unpackTimeMentions } = require("./pack-time-mentions");
const { compareTimeCorpora } = require("./compare-time-corpora");
const { readBuildCorpus } = require("./read-build-corpus");

const root = path.resolve(__dirname, "..");

const FIELD_TIMES = Object.freeze({
  text: "times",
  continuation: "continuationTimes",
  heading: "headingTimes",
  preamble: "preambleTimes",
  x: "xTimes",
  caption: "captionTimes"
});

const sha256 = value => crypto.createHash("sha256").update(value).digest("hex");

function excerptWithSpan(text, start, end, markerText, radius = 190) {
  const input = String(text || "");
  const lo = Math.max(0, start - radius);
  const hi = Math.min(input.length, end + radius);
  const prefix = (lo > 0 ? "…" : "") + input.slice(lo, start).replace(/\s+/g, " ");
  const suffix = input.slice(end, hi).replace(/\s+/g, " ") + (hi < input.length ? "…" : "");
  return `${prefix}${markerText}${suffix}`.trim();
}

function inaCitationMap(corpus) {
  const map = new Map();
  for (const row of corpus?.inaCrosswalk || []) {
    if (row.uscSection && row.inaSection && !map.has(String(row.uscSection))) {
      map.set(String(row.uscSection), String(row.inaSection));
    }
  }
  return map;
}

function collectTimeFields(corpus) {
  const fields = [];
  const inaMap = inaCitationMap(corpus);

  const addField = (scope, contentKind, citation, sourceId, sourcePath, owner, field, ancestors = [], isExampleBlock = false) => {
    const text = owner?.[field];
    if (typeof text !== "string" || !text.trim()) return;
    const prop = FIELD_TIMES[field];
    const mentions = prop ? owner[prop] || [] : [];
    for (const m of mentions) {
      if (text.slice(m.start, m.end) !== m.text) {
        throw new Error(`${sourceId}.${field}:${m.start}-${m.end} does not round-trip its mention span ("${text.slice(m.start, m.end)}" !== "${m.text}").`);
      }
    }
    fields.push({
      scope,
      contentKind,
      citation,
      sourceId,
      sourcePath,
      owner,
      field,
      text,
      mentions,
      ancestors,
      isExampleBlock
    });
  };

  const walkStatuteSection = (section, titleNum) => {
    const prefix = Number(titleNum) === 8 ? "usc" : `usc-${titleNum}`;
    const baseId = `${prefix}-${section.section}`;
    const inaSec = Number(titleNum) === 8 ? inaMap.get(String(section.section)) : null;
    const baseCitation = inaSec ? `INA ${inaSec}` : `${titleNum} U.S.C. ${section.section}`;
    const basePath = Number(titleNum) === 8 ? `title8.sections[${section.section}]` : `referencedUsc.titles[${titleNum}].sections[${section.section}]`;
    const secAnc = [{ location: basePath, citation: baseCitation, heading: section.heading || "" }];

    addField("usc-operative", "law", baseCitation, baseId, basePath, section, "heading", secAnc);
    addField("usc-operative", "law", baseCitation, baseId, basePath, section, "preamble", secAnc);

    const walkNodes = (nodes, unitPath = [], indexPath = [], anc = secAnc) => {
      (nodes || []).forEach((node, idx) => {
        const nextLabels = [...unitPath, ...(node.label ? [String(node.label)] : [])];
        const nodeId = nextLabels.length ? `${baseId}-${nextLabels.join("-")}` : baseId;
        const cite = nextLabels.length ? `${baseCitation}${nextLabels.map(l => `(${l})`).join("")}` : baseCitation;
        const loc = `${basePath}.body[${[...indexPath, idx].join("/")}]`;
        const nextAnc = [...anc, { location: loc, citation: cite, heading: node.heading || "" }];
        addField("usc-operative", "law", cite, nodeId, loc, node, "heading", nextAnc);
        addField("usc-operative", "law", cite, nodeId, loc, node, "text", nextAnc);
        addField("usc-operative", "law", cite, nodeId, loc, node, "continuation", nextAnc);
        walkNodes(node.children, nextLabels, [...indexPath, idx], nextAnc);
      });
    };
    walkNodes(section.body);

    (section.notes || []).forEach((note, idx) => {
      if (note?.role === "crossHeading") return;
      const noteId = `${baseId}-note-${idx + 1}`;
      const loc = `${basePath}.notes[${idx}]`;
      const cite = `${baseCitation} note (${note.heading || idx + 1})`;
      const anc = [...secAnc, { location: loc, citation: cite, heading: note.heading || "" }];
      addField("usc-notes", "annotations", cite, noteId, loc, note, "heading", anc);
      addField("usc-notes", "annotations", cite, noteId, loc, note, "text", anc);
    });
    (section.houseEditorialFootnotes || []).forEach((fn, idx) => {
      const fnId = `${baseId}-footnote-${idx + 1}`;
      const loc = `${basePath}.houseEditorialFootnotes[${idx}]`;
      const cite = `${baseCitation} footnote ${fn.number || idx + 1}`;
      addField("usc-notes", "annotations", cite, fnId, loc, fn, "text", secAnc);
    });
  };

  for (const section of corpus?.title8?.sections || []) walkStatuteSection(section, 8);
  for (const title of corpus?.referencedUsc?.titles || []) {
    for (const section of title.sections || []) walkStatuteSection(section, title.number);
  }

  const walkCfrRecord = record => {
    const baseId = `cfr-${record.id}`;
    const basePath = `cfr.records[${record.id}]`;
    const baseCite = record.section ? `${record.title} CFR ${record.section}` : `${record.title} CFR ${record.label || record.id}`;
    const recAnc = [{ location: basePath, citation: baseCite, heading: record.heading || "" }];
    addField("cfr", "law", baseCite, baseId, basePath, record, "heading", recAnc);

    const walkBlocks = (blocks, blockPath = [], inheritedNoteType = null) => {
      let inExample = false;
      (blocks || []).forEach((block, i) => {
        if (!block || typeof block !== "object") return;
        const pathKey = [...blockPath, i].join("-");
        const blockId = `${baseId}-${pathKey}`;
        const loc = `${basePath}.blocks[${pathKey}]`;
        const type = block.t || "p";
        if (type === "h" && /^\s*Examples?(?:\s+\d+)?\s*[.:]?\s*$/i.test(block.x || "")) {
          inExample = true;
        } else if (block.a || type === "h" || type === "note") {
          inExample = false;
        }
        if (type === "note") {
          const heading = (block.blocks || []).find(child => child?.t === "h")?.x || "";
          const noteType = block.noteType && block.noteType !== "ordinary"
            ? block.noteType
            : /^\s*editorial\s+notes?\b/i.test(heading) ? "editorial"
            : /^\s*effective\s+date\s+notes?\b/i.test(heading) ? "effective-date"
            : "ordinary";
          walkBlocks(block.blocks, [...blockPath, i, "blocks"], noteType);
          return;
        }
        if (type === "p" && block.k === "citation") return;
        const contentKind = inheritedNoteType && ["editorial", "source-credit"].includes(inheritedNoteType) ? "annotations" : "law";
        const addr = block.a || "";
        const cite = inheritedNoteType
          ? `${baseCite}${addr} (${inheritedNoteType} note)`
          : `${baseCite}${addr}`;
        const anc = [...recAnc, { location: loc, citation: cite, noteType: inheritedNoteType }];
        if (type === "table") {
          addField("cfr", contentKind, `${cite} caption`, blockId, loc, block, "caption", anc, inExample);
          (block.rows || []).forEach((row, r) => {
            (row || []).forEach((cell, c) => {
              addField("cfr", contentKind, `${cite} [row ${r}, col ${c}]`, `${blockId}-cell-${r}-${c}`, `${loc}.rows[${r}][${c}]`, cell, "x", anc, inExample);
            });
          });
          return;
        }
        addField("cfr", contentKind, cite, blockId, loc, block, "x", anc, inExample);
      });
    };
    walkBlocks(record.blocks);
  };

  for (const section of corpus?.cfr?.sections || []) walkCfrRecord(section);
  for (const appendix of corpus?.cfr?.appendices || []) walkCfrRecord(appendix);
  return fields;
}

// High-recall unlinked candidate scanner for `law` fields (analogous to `parenthetical-candidate` in `audit-inline-references.js`).
// Flags any span containing a number/article near a time-unit word or a Month/FY/year expression that has NO overlapping detected time mention,
// filtering out only unambiguous already-verified non-time constructs (person ages, unnamed `for a fiscal year` frames, dollar rates, credit/man-day units, statutory citations).
const CANDIDATE_PATTERNS = [
  /\b(?:\d+(?:\.\d+)?|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|a|an)(?:[-\s]+[A-Za-z]+){0,3}[-\s]+(?:minutes?|hours?|workdays?|days?|workweeks?|weeks?|months?|quarters?|years?)\b/gi,
  /\b(?:January|February|March|April|June|July|August|September|October|November|December|Jan\.|Feb\.|Mar\.|Apr\.|Aug\.|Sept?\.|Oct\.|Nov\.|Dec\.)\s+\d{1,4}\b/g,
  /\bMay\s+\d{1,2}(?:,\s*\d{4})?\b/g,
  /\b(?:FYs?|fiscal\s+years?)\s+(?:1[89]\d{2}|20\d{2})\b/gi
];

function isKnownExcludedCandidate(text, start, end, field = null) {
  const span = text.slice(start, end);
  const isMonthCandidate = /^(?:January|February|March|April|May|June|July|August|September|October|November|December|Jan\.|Feb\.|Mar\.|Apr\.|Aug\.|Sept?\.|Oct\.|Nov\.|Dec\.)\b/.test(span);
  if (isMonthCandidate && (field?.isExampleBlock || /\bFor\s+example,\s+if\b/i.test(text.slice(0, start)))) return true;
  const before = text.slice(Math.max(0, start - 75), start);
  const after = text.slice(end, Math.min(text.length, end + 50));
  const around = `${before}${span}${after}`;
  // 1. Legal citations & bibliographic references
  if (/\b(?:Stat\.|Slat\.|Siat\.|F\.?\s*R\.?\b|Fed\.\s*Reg\.|Pub(?:lic)?\.?\s*L(?:aw)?\.?|ch[.,]\s*\d+|U\.?\s*S\.?\s*C\.?|C\.?\s*F\.?\s*R\.?|T\.?\s*I\.?\s*A\.?\s*S\.?|U\.?\s*S\.?\s*T\.?)/i.test(around)) return true;
  if (/\b(?:Act|Amendments?|Treaty|Convention|Protocol|Compact|Agreement|Appropriations|Authorization|Reorganization\s+Plan|Ex\.?\s*Ord\.?|Executive\s+Order|E\.O\.|EO|Proc(?:lamation)?\.?|Presidential\s+Proclamation|public\s+health\s+Order|Memorandum|joint\s+resoluti[oc]n|report|audit)\b/i.test(before + span + after)) return true;
  if (/\bmemoranda\s+entitled\b/i.test(text.slice(Math.max(0, start - 320), start))) return true;
  if (/\b(?:done|signed|opened\s+for\s+signature|entered\s+into\s+force|concluded|adopted|proclaimed|published|revised\s+as\s+of|updated\s+through|approved)\b/i.test(before)) return true;
  // 2. Person ages
  if (/^\s*(?:(?:or\s+(?:more|less|older|younger))\s+)?of\s+age(?!\s+\d)\b/i.test(after)) return true;
  if (/^\s*(?:old\b|or\s+(?:older|younger)\b|(?:older|younger)\s+than\b)/i.test(after)) return true;
  if (/\b(?:age\s+of|ages\s+of|age\s+is|age|aged|under\s+age|over\s+age|attained?|attaining)\s*$/i.test(before.trimEnd() + " ")) return true;
  if (/\bgestation\b|\bpremature\b|\bCCA\b/i.test(around)) return true;
  // 3. Unnamed generic accounting frames with `a`/`an` (`for a fiscal year`, `in a calendar month`, `for a year`, `a day`, `an hour`)
  if (/^(?:a|an)\b/i.test(span)) {
    if (/\b(?:per|each|every|twice|once|times|trips|meals|dollars|\$\d[\d,.]*)\s*$/i.test(before)) return true;
    if (/^(?:a|an)\s+(?:(?:fiscal|calendar|taxable|academic|school|plan|program|rate|tonnage|full|single|current|following|preceding|subsequent)\s+)?(?:minute|hour|day|week|month|quarter|year)s?$/i.test(span)) {
      if (!/\b(?:more\s+than|less\s+than|at\s+least|within|exceeding|over|equivalent\s+of|for\s+a\s+full)\s*$/i.test(before)) return true;
    }
  }
  // 4. Dollar / quantity / frequency rates & academic/labor/institutional units
  if (/[$£€]\s*\d/.test(before) || /\b(?:cents|dollars|per\s+cent|percent|discharges|aliens|visas|petitions|numbers|trips|meals)\b/i.test(before)) return true;
  if (/\b(?:semester|credit|clock|classroom|contact|man)[-\s]+(?:hours?|days?)\b/i.test(span)) return true;
  if (/^\s+(?:colleges?|universit(?:y|ies)|degree-granting|ports?\s+of\s+entry)\b/i.test(after)) return true;
  if (/\bfee\s+for\s*$/i.test(before) && /^\s*['\u2019]?s?\s+attendance\b/i.test(after)) return true;
  if (/['\u2019]s?\s+(?:additional\s+)?pay\b/i.test(span + after)) return true;
  if (/(?:\$[\d,.]+|\b(?:shall\s+not\s+exceed|not\s+to\s+exceed|chargeable\s+to|\d+\s+hours?))\b/i.test(before) && /\bin\s+any\s*$/i.test(before)) return true;
  return false;
}

function findUnlinkedCandidates(field, resolutions = []) {
  if (field.contentKind !== "law") return [];
  const text = field.text;
  const mentions = field.mentions;
  const suppressedSpans = resolutions.filter(r => r.sourceId === field.sourceId && (r.sourceField || "text") === field.field && r.action === "suppress");
  const found = [];
  for (const pattern of CANDIDATE_PATTERNS) {
    for (const m of text.matchAll(pattern)) {
      const start = m.index;
      const end = start + m[0].length;
      if (mentions.some(hit => hit.start < end && hit.end > start)) continue;
      if (suppressedSpans.some(sup => sup.start < end && sup.end > start)) continue;
      if (found.some(prior => prior.start < end && prior.end > start)) continue;
      if (isKnownExcludedCandidate(text, start, end, field)) continue;
      found.push({ start, end, text: m[0] });
    }
  }
  return found.sort((a, b) => a.start - b.start || a.end - b.end);
}

function writeJsonl(filePath, rows) {
  fs.writeFileSync(filePath, rows.map(row => JSON.stringify(row)).join("\n") + (rows.length ? "\n" : ""));
}

function readJsonl(filePath) {
  if (!fs.existsSync(filePath)) return [];
  return fs.readFileSync(filePath, "utf8")
    .split("\n")
    .map(line => line.trim())
    .filter(Boolean)
    .map((line, idx) => {
      try { return JSON.parse(line); }
      catch (err) { throw new Error(`Invalid JSON on ${filePath}:${idx + 1}: ${err.message}`); }
    });
}

function buildPreparedCorpus() {
  const corpus = readBuildCorpus(path.join(root, "INASearch-Standalone.html"));
  corpus.timeMentionResolutions = JSON.parse(fs.readFileSync(path.join(root, "sources/legal/time-mention-resolutions.json"), "utf8"));
  const stats = timeEngine.applyGeneratedTimeMentions(corpus);
  // Verify full pack -> unpack round-trip parity on a clone while keeping `ruleId` / `resolutionId` on `corpus` for audit diagnostics!
  const packedClone = structuredClone(corpus);
  packTimeMentions(packedClone);
  const packedStats = { ...packedClone.timeMentionPacking, targetsCount: packedClone.timeMentionPacking.targets.length };
  unpackTimeMentions(packedClone);
  const diff = compareTimeCorpora(corpus, packedClone);
  if (diff.rows.length || diff.sourceChanges.length) {
    throw new Error(`packTimeMentions -> unpackTimeMentions round-trip mismatch: ${diff.rows.length} mention diffs, ${diff.sourceChanges.length} source diffs.`);
  }
  return { corpus, stats, packedStats };
}

function commandEnumerate(outDir, shardCount = 16) {
  const dir = path.resolve(outDir);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(path.join(dir, "field-contexts"), { recursive: true });
  fs.mkdirSync(path.join(dir, "shards"), { recursive: true });
  fs.mkdirSync(path.join(dir, "verdicts"), { recursive: true });

  const { corpus, stats, packedStats } = buildPreparedCorpus();
  const fields = collectTimeFields(corpus);

  const hitRows = [];
  const candidateRows = [];
  const fieldContextFiles = new Map();
  const ruleCounts = {};
  const scopeCounts = { "usc-operative": { hits: 0, candidates: 0 }, "usc-notes": { hits: 0, candidates: 0 }, cfr: { hits: 0, candidates: 0 } };

  const ensureFieldContext = field => {
    const key = `${field.sourceId}\u0000${field.field}`;
    if (fieldContextFiles.has(key)) return fieldContextFiles.get(key);
    const rel = `field-contexts/${sha256(key).slice(0, 20)}.json`;
    const payload = {
      scope: field.scope,
      contentKind: field.contentKind,
      citation: field.citation,
      sourceId: field.sourceId,
      sourcePath: field.sourcePath,
      field: field.field,
      completeSource: field.text,
      mentions: field.mentions.map(m => ({ start: m.start, end: m.end, text: m.text, targetKey: m.targetKey, ruleId: m.ruleId, ...(m.resolutionId ? { resolutionId: m.resolutionId } : {}) })),
      ancestors: field.ancestors
    };
    fs.writeFileSync(path.join(dir, rel), JSON.stringify(payload, null, 2) + "\n");
    fieldContextFiles.set(key, rel);
    return rel;
  };

  const manualResolutions = corpus.timeMentionResolutions?.resolutions || [];
  for (const field of fields) {
    const cands = findUnlinkedCandidates(field, manualResolutions);
    if (!field.mentions.length && !cands.length) continue;
    const fieldContextFile = ensureFieldContext(field);

    for (const m of field.mentions) {
      const id = `hit-${String(hitRows.length + 1).padStart(5, "0")}`;
      ruleCounts[m.ruleId] = (ruleCounts[m.ruleId] || 0) + 1;
      scopeCounts[field.scope].hits += 1;
      hitRows.push({
        id,
        kind: "time-mention",
        scope: field.scope,
        contentKind: field.contentKind,
        citation: field.citation,
        sourceId: field.sourceId,
        field: field.field,
        start: m.start,
        end: m.end,
        text: m.text,
        targetKey: m.targetKey,
        ruleId: m.ruleId,
        ...(m.resolutionId ? { resolutionId: m.resolutionId } : {}),
        context: excerptWithSpan(field.text, m.start, m.end, `⟪${m.text} => ${m.targetKey}⟫`),
        fieldContextFile
      });
    }

    for (const c of cands) {
      const id = `cand-${String(candidateRows.length + 1).padStart(5, "0")}`;
      scopeCounts[field.scope].candidates += 1;
      candidateRows.push({
        id,
        kind: "unlinked-candidate",
        scope: field.scope,
        contentKind: field.contentKind,
        citation: field.citation,
        sourceId: field.sourceId,
        field: field.field,
        start: c.start,
        end: c.end,
        text: c.text,
        context: excerptWithSpan(field.text, c.start, c.end, `⟦${c.text}⟧`),
        fieldContextFile
      });
    }
  }

  writeJsonl(path.join(dir, "hits.jsonl"), hitRows);
  writeJsonl(path.join(dir, "candidates.jsonl"), candidateRows);

  // Partition all `hitRows` across `shardCount - 1` contiguous shards, and put all `candidateRows` in the final shard (`shardCount`).
  const hitShardCount = Math.max(1, shardCount - (candidateRows.length ? 1 : 0));
  const perShard = Math.ceil(hitRows.length / hitShardCount);
  const shardManifest = [];
  for (let s = 0; s < hitShardCount; s += 1) {
    const slice = hitRows.slice(s * perShard, (s + 1) * perShard);
    if (!slice.length) continue;
    const shardNum = String(shardManifest.length + 1).padStart(2, "0");
    const relFile = `shards/review-${shardNum}.jsonl`;
    writeJsonl(path.join(dir, relFile), slice);
    shardManifest.push({
      shard: shardNum,
      kind: "hits",
      file: relFile,
      verdictFile: `verdicts/review-${shardNum}.jsonl`,
      rowCount: slice.length,
      firstId: slice[0].id,
      lastId: slice.at(-1).id,
      firstCitation: slice[0].citation,
      lastCitation: slice.at(-1).citation
    });
  }
  if (candidateRows.length) {
    const shardNum = String(shardManifest.length + 1).padStart(2, "0");
    const relFile = `shards/review-${shardNum}.jsonl`;
    writeJsonl(path.join(dir, relFile), candidateRows);
    shardManifest.push({
      shard: shardNum,
      kind: "candidates",
      file: relFile,
      verdictFile: `verdicts/review-${shardNum}.jsonl`,
      rowCount: candidateRows.length,
      firstId: candidateRows[0].id,
      lastId: candidateRows.at(-1).id,
      firstCitation: candidateRows[0].citation,
      lastCitation: candidateRows.at(-1).citation
    });
  }

  // Save lightweight mention-only field map for fast `diff` comparisons across parser iterations
  const snapshot = {
    timeMentionResolutions: corpus.timeMentionResolutions,
    fields: Object.fromEntries(
      fields.map(f => [
        `${f.sourceId}\u0000${f.field}`,
        {
          sourceId: f.sourceId,
          sourcePath: f.sourcePath,
          citation: f.citation,
          scope: f.scope,
          contentKind: f.contentKind,
          field: f.field,
          textSha256: sha256(f.text),
          mentions: f.mentions.map(m => ({ start: m.start, end: m.end, text: m.text, targetKey: m.targetKey, ruleId: m.ruleId, ...(m.resolutionId ? { resolutionId: m.resolutionId } : {}) }))
        }
      ])
    )
  };
  fs.writeFileSync(path.join(dir, "snapshot.json"), JSON.stringify(snapshot) + "\n");

  const summary = {
    detectorVersion: timeEngine.DETECTOR_VERSION,
    fieldsScanned: fields.length,
    fieldsWithMentions: stats.fields,
    totalHits: hitRows.length,
    totalUnlinkedCandidates: candidateRows.length,
    totalReviewRows: hitRows.length + candidateRows.length,
    uniqueTargets: packedStats.targetsCount,
    manualResolutions: corpus.timeMentionResolutions.resolutions.length,
    scopes: scopeCounts,
    ruleCounts,
    shards: shardManifest,
    toolSha256: {
      "src/INASearch-Time.js": sha256(fs.readFileSync(path.join(root, "src/INASearch-Time.js"))),
      "tools/pack-time-mentions.js": sha256(fs.readFileSync(path.join(root, "tools/pack-time-mentions.js"))),
      "sources/legal/time-mention-resolutions.json": sha256(fs.readFileSync(path.join(root, "sources/legal/time-mention-resolutions.json"))),
      "tools/audit-time-mentions.js": sha256(fs.readFileSync(path.join(root, "tools/audit-time-mentions.js"))),
      "tools/compare-time-corpora.js": sha256(fs.readFileSync(path.join(root, "tools/compare-time-corpora.js")))
    }
  };
  fs.writeFileSync(path.join(dir, "summary.json"), JSON.stringify(summary, null, 2) + "\n");
  console.log(JSON.stringify({
    detectorVersion: summary.detectorVersion,
    totalHits: summary.totalHits,
    totalUnlinkedCandidates: summary.totalUnlinkedCandidates,
    totalReviewRows: summary.totalReviewRows,
    uniqueTargets: summary.uniqueTargets,
    manualResolutions: summary.manualResolutions,
    scopes: summary.scopes,
    shardCount: shardManifest.length
  }, null, 2));
}

const VALID_VERDICTS = new Set(["ok", "false_positive", "wrong_target", "wrong_span", "missed_mention"]);

function verifyShardPair(dir, shardEntry) {
  const inputRows = readJsonl(path.join(dir, shardEntry.file));
  const verdictPath = path.join(dir, shardEntry.verdictFile);
  if (!fs.existsSync(verdictPath)) {
    return { ok: false, shard: shardEntry.shard, error: `Missing verdict file ${shardEntry.verdictFile}`, expected: inputRows.length, actual: 0 };
  }
  const verdictRows = readJsonl(verdictPath);
  const inputById = new Map(inputRows.map(row => [row.id, row]));
  const seen = new Set();
  const errors = [];
  const findings = [];
  const counts = { ok: 0, false_positive: 0, wrong_target: 0, wrong_span: 0, missed_mention: 0 };

  for (const v of verdictRows) {
    if (!v || typeof v.id !== "string") { errors.push("Row missing string id"); continue; }
    if (!inputById.has(v.id)) { errors.push(`Unknown id ${v.id} not in ${shardEntry.file}`); continue; }
    if (seen.has(v.id)) { errors.push(`Duplicate verdict for ${v.id}`); continue; }
    if (!VALID_VERDICTS.has(v.verdict)) { errors.push(`Invalid verdict "${v.verdict}" on ${v.id}`); continue; }
    if (v.verdict !== "ok" && (!v.reason || typeof v.reason !== "string")) {
      errors.push(`Non-ok verdict "${v.verdict}" on ${v.id} requires a non-empty string "reason"`);
    }
    seen.add(v.id);
    counts[v.verdict] += 1;
    if (v.verdict !== "ok") {
      findings.push({ ...inputById.get(v.id), verdict: v.verdict, expectedTargetKey: v.expectedTargetKey || null, reason: v.reason || "" });
    }
  }
  const missing = [...inputById.keys()].filter(id => !seen.has(id));
  if (missing.length) {
    errors.push(`Missing ${missing.length} verdict(s) in ${shardEntry.verdictFile} (first 5: ${missing.slice(0, 5).join(", ")})`);
  }
  return {
    ok: errors.length === 0,
    shard: shardEntry.shard,
    expected: inputRows.length,
    actual: seen.size,
    counts,
    errors,
    findings
  };
}

function commandVerifyShard(outDir, shardIdRaw) {
  const dir = path.resolve(outDir);
  const summary = JSON.parse(fs.readFileSync(path.join(dir, "summary.json"), "utf8"));
  const shardPad = String(shardIdRaw).replace(/^review-/, "").padStart(2, "0");
  const entry = summary.shards.find(s => s.shard === shardPad);
  if (!entry) throw new Error(`Shard ${shardPad} not found in ${dir}/summary.json`);
  const result = verifyShardPair(dir, entry);
  console.log(JSON.stringify({ shard: result.shard, ok: result.ok, expected: result.expected, actual: result.actual, counts: result.counts, errors: result.errors }, null, 2));
  if (!result.ok) process.exitCode = 1;
}

function commandVerifyAll(outDir) {
  const dir = path.resolve(outDir);
  const summary = JSON.parse(fs.readFileSync(path.join(dir, "summary.json"), "utf8"));
  const totals = { ok: 0, false_positive: 0, wrong_target: 0, wrong_span: 0, missed_mention: 0 };
  const allFindings = [];
  const shardResults = [];
  let allOk = true;
  for (const entry of summary.shards) {
    const res = verifyShardPair(dir, entry);
    if (!res.ok) allOk = false;
    for (const k of Object.keys(totals)) totals[k] += res.counts?.[k] || 0;
    if (res.findings) allFindings.push(...res.findings);
    shardResults.push({ shard: entry.shard, ok: res.ok, expected: res.expected, actual: res.actual, counts: res.counts, errors: res.errors });
  }
  writeJsonl(path.join(dir, "verified-findings.jsonl"), allFindings);
  const report = {
    allShardsComplete: allOk,
    totalRowsExpected: summary.totalReviewRows,
    totalRowsVerified: Object.values(totals).reduce((a, b) => a + b, 0),
    totals,
    findingsCount: allFindings.length,
    shards: shardResults
  };
  fs.writeFileSync(path.join(dir, "verification-report.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify({ allShardsComplete: report.allShardsComplete, totalRowsExpected: report.totalRowsExpected, totalRowsVerified: report.totalRowsVerified, totals: report.totals, findingsCount: report.findingsCount }, null, 2));
  if (!allOk) process.exitCode = 1;
}

function commandDiff(beforeDir, afterDir, outDir) {
  const dir = path.resolve(outDir);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(path.join(dir, "field-contexts"), { recursive: true });
  fs.mkdirSync(path.join(dir, "shards"), { recursive: true });
  fs.mkdirSync(path.join(dir, "verdicts"), { recursive: true });

  const beforeSnap = JSON.parse(fs.readFileSync(path.join(path.resolve(beforeDir), "snapshot.json"), "utf8"));
  const afterSnap = JSON.parse(fs.readFileSync(path.join(path.resolve(afterDir), "snapshot.json"), "utf8"));
  const { corpus: afterCorpus } = buildPreparedCorpus();
  const liveFields = new Map(collectTimeFields(afterCorpus).map(f => [`${f.sourceId}\u0000${f.field}`, f]));

  // Reconstruct lightweight corpora for `compareTimeCorpora`
  const toCorpusObj = (snap, useLiveText) => ({
    timeMentionResolutions: snap.timeMentionResolutions,
    fields: Object.fromEntries(
      Object.entries(snap.fields).map(([k, v]) => {
        const live = liveFields.get(k);
        return [k, { id: v.sourceId, text: useLiveText && live ? live.text : v.textSha256, times: v.mentions }];
      })
    )
  });

  // Verify zero source-text SHA-256 changes first
  const textDiffs = [];
  for (const k of new Set([...Object.keys(beforeSnap.fields), ...Object.keys(afterSnap.fields)])) {
    const bSha = beforeSnap.fields[k]?.textSha256 || null;
    const aSha = afterSnap.fields[k]?.textSha256 || null;
    if (bSha !== aSha) textDiffs.push({ key: k, beforeSha256: bSha, afterSha256: aSha });
  }

  const diff = compareTimeCorpora(toCorpusObj(beforeSnap, true), toCorpusObj(afterSnap, true));
  const rows = [];
  const fieldFiles = new Map();
  for (const row of diff.rows) {
    const fieldKey = row.timeArrayPointer.split("/")[2]?.replace(/~1/g, "/").replace(/~0/g, "~");
    const live = liveFields.get(fieldKey);
    let fieldContextFile = fieldFiles.get(fieldKey);
    if (!fieldContextFile && live) {
      fieldContextFile = `field-contexts/${sha256(fieldKey).slice(0, 20)}.json`;
      fs.writeFileSync(path.join(dir, fieldContextFile), JSON.stringify({
        citation: live.citation,
        scope: live.scope,
        contentKind: live.contentKind,
        sourceId: live.sourceId,
        field: live.field,
        completeSource: live.text,
        beforeFieldMentions: beforeSnap.fields[fieldKey]?.mentions || [],
        afterFieldMentions: afterSnap.fields[fieldKey]?.mentions || [],
        ancestors: live.ancestors
      }, null, 2) + "\n");
      fieldFiles.set(fieldKey, fieldContextFile);
    }
    rows.push({
      id: row.id,
      kind: "time-delta",
      citation: live?.citation || row.sourceId,
      scope: live?.scope || "",
      contentKind: live?.contentKind || "",
      sourceId: row.sourceId,
      field: live?.field || "text",
      start: row.start,
      end: row.end,
      context: row.context ? row.context.replace(/\s+/g, " ").trim() : "",
      before: row.before,
      after: row.after,
      fieldContextFile: fieldContextFile || ""
    });
  }

  writeJsonl(path.join(dir, "changes.jsonl"), rows);
  writeJsonl(path.join(dir, "rule-id-only-changes.jsonl"), diff.ruleOnlyChanges);
  writeJsonl(path.join(dir, "source-changes.jsonl"), textDiffs);
  writeJsonl(path.join(dir, "configuration-changes.jsonl"), diff.configurationChanges);

  const shardManifest = [];
  if (rows.length) {
    const shardTotal = Math.min(4, Math.max(1, Math.ceil(rows.length / 150)));
    const per = Math.ceil(rows.length / shardTotal);
    for (let i = 0; i < shardTotal; i += 1) {
      const slice = rows.slice(i * per, (i + 1) * per);
      if (!slice.length) continue;
      const shardNum = String(shardManifest.length + 1).padStart(2, "0");
      const relFile = `shards/review-${shardNum}.jsonl`;
      writeJsonl(path.join(dir, relFile), slice);
      shardManifest.push({
        shard: shardNum,
        kind: "delta",
        file: relFile,
        verdictFile: `verdicts/review-${shardNum}.jsonl`,
        rowCount: slice.length,
        firstId: slice[0].id,
        lastId: slice.at(-1).id,
        firstCitation: slice[0].citation,
        lastCitation: slice.at(-1).citation
      });
    }
  }

  const summary = {
    ...diff.summary,
    sourceChanges: textDiffs.length,
    totalReviewRows: rows.length,
    shards: shardManifest
  };
  fs.writeFileSync(path.join(dir, "summary.json"), JSON.stringify(summary, null, 2) + "\n");
  console.log(JSON.stringify(summary, null, 2));
  if (textDiffs.length) process.exitCode = 1;
}

function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd === "enumerate") {
    const outDir = rest[0] || path.join(root, "tmp/time-audit-pass1");
    const shardsIdx = rest.indexOf("--shards");
    const shards = shardsIdx >= 0 ? Number(rest[shardsIdx + 1]) : 16;
    commandEnumerate(outDir, shards);
    return;
  }
  if (cmd === "verify-shard") {
    commandVerifyShard(rest[0], rest[1]);
    return;
  }
  if (cmd === "verify") {
    commandVerifyAll(rest[0]);
    return;
  }
  if (cmd === "diff") {
    const opt = name => { const idx = rest.indexOf(name); return idx >= 0 ? rest[idx + 1] : ""; };
    commandDiff(opt("--before"), opt("--after"), opt("--out"));
    return;
  }
  throw new Error("Usage: node tools/audit-time-mentions.js <enumerate OUT_DIR [--shards N] | verify-shard OUT_DIR SHARD | verify OUT_DIR | diff --before DIR_A --after DIR_B --out DIFF_DIR>");
}

if (require.main === module) main();
module.exports = { collectTimeFields, findUnlinkedCandidates, buildPreparedCorpus };
