/*
 * Catalog schema, ordered citation-table evaluator, and shard resolver for
 * INASearch's modular U.S. Code and CFR corpus.
 *
 * Shared by the Node bundle compiler, the browser Settings table, and query
 * scope resolution without DOM dependencies.
 */
(function (root, factory) {
  "use strict";
  const timeRuntime = typeof module === "object" && module.exports
    ? require("./INASearch-Time")
    : root?.INA_SEARCH_TIME || null;
  const api = factory(timeRuntime);
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.INASearchCorpusCatalog = api;
})(typeof globalThis !== "undefined" ? globalThis : typeof window !== "undefined" ? window : this, function (timeRuntime) {
  "use strict";

  const CATALOG_SCHEMA_VERSION = 1;
  const DEFAULT_CORPUS_RULES = Object.freeze([
    "8usc",
    "8cfr",
    "refs:ina",
    "ptar:8usc"
  ]);

  function normalizeDash(value) {
    return String(value || "").replace(/[‐‑‒–—−]/g, "-");
  }

  function cleanSpaces(value) {
    return String(value || "").replace(/\s+/g, " ").trim();
  }

  function romanToInt(value) {
    const str = String(value || "").toUpperCase();
    if (!/^[IVXLCDM]+$/.test(str)) return NaN;
    const map = { I: 1, V: 5, X: 10, L: 50, C: 100, D: 500, M: 1000 };
    let total = 0;
    for (let i = 0; i < str.length; i += 1) {
      const cur = map[str[i]], nxt = map[str[i + 1]] || 0;
      total += cur < nxt ? -cur : cur;
    }
    return total;
  }

  // Natural sort / range comparison for section and part identifiers ("214", "214a", "1003", "1.1-1").
  function parseNumericPrefix(value) {
    const match = String(value || "").match(/^(\d+)([A-Za-z]?)/);
    if (!match) return null;
    return { num: Number(match[1]), suffix: (match[2] || "").toLowerCase() };
  }

  function identifierInRange(candidate, startRaw, endRaw) {
    const candStr = normalizeDash(candidate).toLowerCase();
    const startStr = normalizeDash(startRaw).toLowerCase();
    const endStr = normalizeDash(endRaw).toLowerCase();
    if (candStr === startStr || candStr === endStr) return true;

    // Decimal CFR section range within a part, e.g. 214.1 to 214.6
    const cfrDot = /^(\d+[a-z]*)\.(\d+)([a-z]*)$/;
    const cMatch = candStr.match(cfrDot), sMatch = startStr.match(cfrDot), eMatch = endStr.match(cfrDot);
    if (cMatch && sMatch && eMatch && cMatch[1] === sMatch[1] && sMatch[1] === eMatch[1]) {
      const cVal = Number(cMatch[2]), sVal = Number(sMatch[2]), eVal = Number(eMatch[2]);
      if (cVal > sVal && cVal < eVal) return true;
      if (cVal === sVal && cMatch[3] >= sMatch[3] && (cVal < eVal || cMatch[3] <= eMatch[3])) return true;
      if (cVal === eVal && cMatch[3] <= eMatch[3] && (cVal > sVal || cMatch[3] >= sMatch[3])) return true;
      return false;
    }

    const cNum = parseNumericPrefix(candStr);
    const sNum = parseNumericPrefix(startStr);
    const eNum = parseNumericPrefix(endStr);
    if (!cNum || !sNum || !eNum) return false;
    if (cNum.num > sNum.num && cNum.num < eNum.num) return true;
    if (cNum.num === sNum.num && cNum.num === eNum.num) {
      return cNum.suffix >= sNum.suffix && cNum.suffix <= eNum.suffix;
    }
    if (cNum.num === sNum.num) return cNum.suffix >= sNum.suffix;
    if (cNum.num === eNum.num) return cNum.suffix <= eNum.suffix;
    return false;
  }

  /*
   * Build an in-memory indexed lookup over a compact catalog JSON payload.
   *
   * Compact catalog schema (`schemaVersion: 1`):
   * - corpusVersion: string
   * - shards: [{ id, file, tier ("core"|"extended"), cb (compressedBytes), ub (uncompressedBytes), sha (uncompressedSha256) }]
   * - timeTargets: [targetKeyString, ...]
   * - inaCrosswalk: [{ ina, usc, title, ch, inaTitle }]
   * - uscTitles: [{
   *     num: "8" | "18" | "18a" ...,
   *     name: string,
   *     pos: boolean,
   *     chapters: [{ num, heading, sections: [[secNum, shardIdx, tierBit, timeIdxs?, refIdxs?], ...] }]
   *   }]
   * - uscRefTargets: ["18:1001", ...]  (dictionary for compact outgoing `refs:` edges)
   * - cfrTitles: [{
   *     num: 8,
   *     name: string,
   *     parts: [{
   *       part: "214",
   *       ch: "I",
   *       subch: "B",
   *       heading: string,
   *       ptar: ["8:1101", "8:1184", ...], // union of GPO PTAR + part-wide eCFR <AUTH>
   *       secPtar?: { "122.49a": ["8:1101", "8:1221"], "a:8:214:appendix:1": [...] }, // section/subpart/SECAUTH/PARAUTH overrides
   *       sections: [[secNum, shardIdx, tierBit, timeIdxs?, refIdxs?], ...],
   *       appendices?: [[appId, label, shardIdx, tierBit, timeIdxs?, refIdxs?], ...]
   *     }]
   *   }]
   */
  function indexCatalog(raw) {
    if (raw?.recordByKey instanceof Map && Array.isArray(raw.shards)) return raw;
    if (raw?._indexed) return raw._indexed;
    if (!raw || raw.schemaVersion !== CATALOG_SCHEMA_VERSION) {
      throw new Error("Unsupported or missing corpus catalog schema.");
    }

    const shards = (raw.shards || []).map((shard, index) => ({
      index,
      id: shard.id,
      file: shard.file,
      tier: shard.tier === "core" ? "core" : "extended",
      compressedBytes: Number(shard.cb) || 0,
      uncompressedBytes: Number(shard.ub) || 0,
      uncompressedSha256: String(shard.sha || "")
    }));
    const shardById = new Map(shards.map(s => [s.id, s]));

    const records = [];
    const recordByKey = new Map();
    const uscByTitle = new Map();
    const cfrByTitle = new Map();
    const cfrPartsByTitle = new Map();
    const inaToUscKeys = new Map();
    const inaTitleToKeys = new Map();
    const allInaKeys = [];
    const allUscKeys = [];
    const allCfrKeys = [];

    const refTargets = raw.uscRefTargets || [];
    const timeTargets = raw.timeTargets || [];

    for (const uTitle of raw.uscTitles || []) {
      const tKey = String(uTitle.num).toLowerCase();
      const titleRecords = [];
      for (const ch of uTitle.chapters || []) {
        const chNum = String(ch.num || "");
        for (const row of ch.sections || []) {
          const [sec, shardIdx, tierBit, timeIdxs, refIdxs] = row;
          const key = `u:${tKey}:${sec}`;
          if (recordByKey.has(key)) continue;
          const rec = {
            index: records.length,
            key,
            kind: "usc",
            title: String(uTitle.num),
            titleLower: tKey,
            titleName: uTitle.name || `Title ${uTitle.num}`,
            chapter: chNum,
            chapterHeading: ch.heading || "",
            section: String(sec),
            sectionLower: normalizeDash(sec).toLowerCase(),
            shardIndex: shardIdx,
            shardId: shards[shardIdx]?.id || "",
            tier: tierBit === 1 ? "core" : "extended",
            timeIdxs: Array.isArray(timeIdxs) ? timeIdxs : [],
            refIdxs: Array.isArray(refIdxs) ? refIdxs : []
          };
          records.push(rec);
          recordByKey.set(key, rec);
          titleRecords.push(rec);
          allUscKeys.push(key);
        }
      }
      uscByTitle.set(tKey, { meta: uTitle, records: titleRecords });
    }

    for (const row of raw.inaCrosswalk || []) {
      const tKey = String(row.title || "8").toLowerCase();
      const uKey = `u:${tKey}:${row.usc}`;
      if (!recordByKey.has(uKey)) continue;
      const inaSec = normalizeDash(row.ina).toLowerCase();
      if (!inaToUscKeys.has(inaSec)) inaToUscKeys.set(inaSec, []);
      if (!inaToUscKeys.get(inaSec).includes(uKey)) inaToUscKeys.get(inaSec).push(uKey);
      if (!row.hist && !allInaKeys.includes(uKey)) allInaKeys.push(uKey);
      if (row.inaTitle) {
        const itKey = String(row.inaTitle).toUpperCase();
        if (!inaTitleToKeys.has(itKey)) inaTitleToKeys.set(itKey, []);
        if (!inaTitleToKeys.get(itKey).includes(uKey)) inaTitleToKeys.get(itKey).push(uKey);
      }
    }

    // Build reverse PTAR index:
    // - part-wide: uscKey ("u:8:1184") -> Set of CFR part descriptors, plus title-level ("8" -> Set of partDesc)
    // - section-level: uscKey ("u:8:1101") -> Set of CFR record keys ("c:34:668.2"), plus title-level ("8" -> Set of recordKey)
    const ptarByUscKey = new Map();
    const ptarByUscTitle = new Map();
    const secPtarByUscKey = new Map();
    const secPtarByUscTitle = new Map();

    for (const cTitle of raw.cfrTitles || []) {
      const tKey = String(cTitle.num);
      const titleRecords = [];
      const partMap = new Map();
      for (const p of cTitle.parts || []) {
        const partStr = String(p.part);
        const partLower = partStr.toLowerCase();
        const partKeys = [];
        for (const row of p.sections || []) {
          const [sec, shardIdx, tierBit, timeIdxs, refIdxs] = row;
          const key = `c:${tKey}:${sec}`;
          if (recordByKey.has(key)) continue;
          const rec = {
            index: records.length,
            key,
            kind: "cfr",
            title: tKey,
            titleLower: tKey,
            titleName: cTitle.name || `Title ${tKey}`,
            chapter: String(p.ch || ""),
            subchapter: String(p.subch || ""),
            part: partStr,
            partLower,
            partHeading: p.heading || "",
            section: String(sec),
            sectionLower: normalizeDash(sec).toLowerCase(),
            shardIndex: shardIdx,
            shardId: shards[shardIdx]?.id || "",
            tier: tierBit === 1 ? "core" : "extended",
            timeIdxs: Array.isArray(timeIdxs) ? timeIdxs : [],
            refIdxs: Array.isArray(refIdxs) ? refIdxs : []
          };
          records.push(rec);
          recordByKey.set(key, rec);
          titleRecords.push(rec);
          partKeys.push(key);
          allCfrKeys.push(key);
        }
        for (const appRow of p.appendices || []) {
          const [appId, label, shardIdx, tierBit, timeIdxs, refIdxs] = appRow;
          const key = `a:${appId}`;
          if (recordByKey.has(key)) continue;
          const rec = {
            index: records.length,
            key,
            kind: "appendix",
            title: tKey,
            titleLower: tKey,
            titleName: cTitle.name || `Title ${tKey}`,
            chapter: String(p.ch || ""),
            subchapter: String(p.subch || ""),
            part: partStr,
            partLower,
            partHeading: p.heading || "",
            section: String(label || appId),
            sectionLower: normalizeDash(label || appId).toLowerCase(),
            shardIndex: shardIdx,
            shardId: shards[shardIdx]?.id || "",
            tier: tierBit === 1 ? "core" : "extended",
            timeIdxs: Array.isArray(timeIdxs) ? timeIdxs : [],
            refIdxs: Array.isArray(refIdxs) ? refIdxs : []
          };
          records.push(rec);
          recordByKey.set(key, rec);
          titleRecords.push(rec);
          partKeys.push(key);
          allCfrKeys.push(key);
        }
        const partDesc = {
          title: tKey,
          part: partStr,
          partLower,
          chapter: String(p.ch || ""),
          subchapter: String(p.subch || ""),
          heading: p.heading || "",
          keys: partKeys,
          ptar: p.ptar || []
        };
        partMap.set(partLower, partDesc);

        for (const authEntry of p.ptar || []) {
          const [uTitleRaw, uSecRaw] = String(authEntry).split(":");
          const ut = String(uTitleRaw || "").toLowerCase();
          if (!ut) continue;
          if (!ptarByUscTitle.has(ut)) ptarByUscTitle.set(ut, new Set());
          ptarByUscTitle.get(ut).add(partDesc);
          if (uSecRaw && uSecRaw !== "*") {
            const uk = `u:${ut}:${uSecRaw}`;
            if (!ptarByUscKey.has(uk)) ptarByUscKey.set(uk, new Set());
            ptarByUscKey.get(uk).add(partDesc);
          }
        }

        if (p.secPtar && typeof p.secPtar === "object") {
          for (const [secSubKey, authList] of Object.entries(p.secPtar)) {
            const recKey = secSubKey.startsWith("a:") ? secSubKey : `c:${tKey}:${secSubKey}`;
            if (!recordByKey.has(recKey) || !Array.isArray(authList)) continue;
            for (const authEntry of authList) {
              const [uTitleRaw, uSecRaw] = String(authEntry).split(":");
              const ut = String(uTitleRaw || "").toLowerCase();
              if (!ut) continue;
              if (!secPtarByUscTitle.has(ut)) secPtarByUscTitle.set(ut, new Set());
              secPtarByUscTitle.get(ut).add(recKey);
              if (uSecRaw && uSecRaw !== "*") {
                const uk = `u:${ut}:${uSecRaw}`;
                if (!secPtarByUscKey.has(uk)) secPtarByUscKey.set(uk, new Set());
                secPtarByUscKey.get(uk).add(recKey);
              }
            }
          }
        }
      }
      cfrByTitle.set(tKey, { meta: cTitle, records: titleRecords });
      cfrPartsByTitle.set(tKey, partMap);
    }

    // Build reverse incoming-citation index (`u:<title>:<sec>` -> records whose operative text cites it)
    const citingByUscKey = new Map();
    for (const rec of records) {
      if (!rec.refIdxs.length) continue;
      for (const refIdx of rec.refIdxs) {
        const targetId = refTargets[refIdx];
        if (!targetId) continue;
        const colon = targetId.indexOf(":");
        if (colon <= 0) continue;
        const uk = `u:${targetId.slice(0, colon).toLowerCase()}:${targetId.slice(colon + 1)}`;
        let list = citingByUscKey.get(uk);
        if (!list) {
          list = [];
          citingByUscKey.set(uk, list);
        }
        list.push(rec.key);
      }
    }

    const indexed = Object.freeze({
      raw,
      corpusVersion: raw.corpusVersion || "",
      shards,
      shardById,
      records,
      recordByKey,
      uscByTitle,
      cfrByTitle,
      cfrPartsByTitle,
      inaToUscKeys,
      inaTitleToKeys,
      allInaKeys,
      allUscKeys,
      allCfrKeys,
      refTargets,
      timeTargets,
      ptarByUscKey,
      ptarByUscTitle,
      secPtarByUscKey,
      secPtarByUscTitle,
      citingByUscKey
    });
    Object.defineProperty(raw, "_indexed", { value: indexed, enumerable: false });
    return indexed;
  }

  function stripTrailingParentheticals(locator, index, authority, titleKey) {
    // Only strip trailing parentheticals `(a)(1)` when the full string with
    // parentheticals is NOT itself a real section ID (such as `26 CFR 1.401(k)-1` or `17 CFR 240.11a1-1(T)`).
    let current = locator.trim();
    let stripped = false;
    while (/\([A-Za-z0-9-]+\)\s*$/.test(current)) {
      if (authority === "cfr" && titleKey && index.recordByKey.has(`c:${titleKey}:${current}`)) break;
      if (authority === "usc" && titleKey && index.recordByKey.has(`u:${titleKey}:${current}`)) break;
      const next = current.replace(/\s*\([A-Za-z0-9-]+\)\s*$/, "").trim();
      if (!next || next === current) break;
      current = next;
      stripped = true;
    }
    return { base: current, strippedSubunit: stripped };
  }

  function matchingTimeTargetIndexes(index, timeExpr) {
    if (!timeRuntime?.parseTimeQuery) {
      return { ok: false, error: "Time filter runtime is unavailable." };
    }
    const parsed = timeRuntime.parseTimeQuery(timeExpr);
    if (!parsed.ok) {
      return { ok: false, error: parsed.message || `Invalid time filter: ${timeExpr}` };
    }
    const matching = new Set();
    for (let i = 0; i < index.timeTargets.length; i += 1) {
      if (timeRuntime.timeTargetMatches(index.timeTargets[i], parsed.spec)) matching.add(i);
    }
    return { ok: true, spec: parsed.spec, matching };
  }

  // Resolve a single unsigned rule body (without leading `-`) to a set of record keys and metadata.
  function resolvePositiveRule(catalogInput, rawBody, depth = 0) {
    const index = indexCatalog(catalogInput);
    const body = cleanSpaces(normalizeDash(rawBody));
    if (!body) return { ok: false, error: "Enter a citation or tag.", keys: [], label: "" };
    if (depth > 4) return { ok: false, error: "Nested tag depth limit exceeded.", keys: [], label: "" };

    // Check for trailing or standalone `time:<expr>` filter!
    // Supports either `time:2025-2026` (all authorities) or `<scope> time:2025-2026` (filtered scope).
    const timeTagMatch = body.match(/^(?:(.*?)\s+)?time:\s*(.+)$/i);
    if (timeTagMatch) {
      const scopePart = cleanSpaces(timeTagMatch[1] || "");
      const timeExpr = cleanSpaces(timeTagMatch[2] || "");
      const timeRes = matchingTimeTargetIndexes(index, timeExpr);
      if (!timeRes.ok) return { ok: false, error: timeRes.error, keys: [], label: "" };
      let candidateKeys;
      let baseLabel;
      if (!scopePart) {
        candidateKeys = [...index.allUscKeys, ...index.allCfrKeys];
        baseLabel = "All U.S.C. and CFR";
      } else {
        const baseRes = resolvePositiveRule(index, scopePart, depth + 1);
        if (!baseRes.ok) return baseRes;
        candidateKeys = baseRes.keys;
        baseLabel = baseRes.label;
      }
      const matched = candidateKeys.filter(key => {
        const rec = index.recordByKey.get(key);
        return rec && rec.timeIdxs.some(tIdx => timeRes.matching.has(tIdx));
      });
      return {
        ok: true,
        keys: matched,
        label: `${baseLabel} matching time:${timeRes.spec.canonical}`,
        expandable: true
      };
    }

    // `in:<scope>` (search-bar scope prefix alias; supports comma-separated scopes like `in:22 cfr 41,42` or `in:8 cfr 214, 26 cfr 1.1-1`)
    const inMatch = body.match(/^in:\s*(.+)$/i);
    if (inMatch) {
      const innerExpr = cleanSpaces(inMatch[1]);
      if (!innerExpr) return { ok: false, error: "Enter a citation or scope after in:.", keys: [], label: "" };
      if (!innerExpr.includes(",")) return resolvePositiveRule(index, innerExpr, depth + 1);
      const parts = innerExpr.split(",").map(cleanSpaces).filter(Boolean);
      const combined = new Set();
      const labels = [];
      let lastPrefix = "";
      for (const part of parts) {
        const prefixMatch = part.match(/^((?:\d+[a-z]?\s*)?(?:c\.?\s*f\.?\s*r\.?|u\.?\s*s\.?\s*c\.?|i\.?\s*n\.?\s*a\.?))\s+/i);
        if (prefixMatch) lastPrefix = cleanSpaces(prefixMatch[1]);
        let partRes = resolvePositiveRule(index, part, depth + 1);
        if (!partRes.ok && lastPrefix && !prefixMatch) {
          partRes = resolvePositiveRule(index, `${lastPrefix} ${part}`, depth + 1);
        }
        if (!partRes.ok) return partRes;
        for (const k of partRes.keys) combined.add(k);
        labels.push(partRes.label);
      }
      const keys = [...combined].sort((a, b) => (index.recordByKey.get(a)?.index ?? 0) - (index.recordByKey.get(b)?.index ?? 0));
      return {
        ok: true,
        keys,
        label: labels.join(", "),
        expandable: true
      };
    }

    // `cites:<statutory-target>` (all U.S.C. and CFR sections whose text cites `<statutory-target>`)
    const citesMatch = body.match(/^cites:\s*(.+)$/i);
    if (citesMatch) {
      const targetExpr = cleanSpaces(citesMatch[1]);
      if (!targetExpr) return { ok: false, error: "Enter a statutory citation after cites:.", keys: [], label: "" };
      const targetRes = resolvePositiveRule(index, `in:${targetExpr}`, depth + 1);
      if (!targetRes.ok) return { ok: false, error: `Invalid cites: target (${targetRes.error})`, keys: [], label: "" };
      const uscKeys = targetRes.keys.filter(k => k.startsWith("u:"));
      if (!uscKeys.length) {
        return { ok: false, error: `“${targetExpr}” did not match any U.S.C. or INA sections for cites:.`, keys: [], label: "" };
      }
      const matched = new Set();
      for (const uk of uscKeys) {
        for (const citingKey of index.citingByUscKey.get(uk) || []) {
          matched.add(citingKey);
        }
      }
      const keys = [...matched].sort((a, b) => (index.recordByKey.get(a)?.index ?? 0) - (index.recordByKey.get(b)?.index ?? 0));
      return {
        ok: true,
        keys,
        label: `Provisions citing ${targetRes.label} (${keys.length} sections)`,
        expandable: true
      };
    }

    // `ptar:<statutory-scope>`
    const ptarMatch = body.match(/^ptar:\s*(.+)$/i);
    if (ptarMatch) {
      const targetExpr = cleanSpaces(ptarMatch[1]);
      const targetRes = resolvePositiveRule(index, targetExpr, depth + 1);
      if (!targetRes.ok) return { ok: false, error: `Invalid ptar: target (${targetRes.error})`, keys: [], label: "" };
      const uscKeys = targetRes.keys.filter(k => k.startsWith("u:"));
      if (!uscKeys.length) {
        return { ok: false, error: `“${targetExpr}” did not match any U.S.C. or INA sections for ptar:.`, keys: [], label: "" };
      }
      // Check if an entire USC title was selected (so title-wide PTAR citations like `8 U.S.C. et seq.` also match).
      const selectedSet = new Set(uscKeys);
      const matchedParts = new Set();
      const matchedSecKeys = new Set();
      for (const [uTitleKey, group] of index.uscByTitle.entries()) {
        if (group.records.length > 0 && group.records.every(r => selectedSet.has(r.key))) {
          for (const partDesc of index.ptarByUscTitle.get(uTitleKey) || []) matchedParts.add(partDesc);
          for (const recKey of index.secPtarByUscTitle.get(uTitleKey) || []) matchedSecKeys.add(recKey);
        }
      }
      for (const uk of uscKeys) {
        for (const partDesc of index.ptarByUscKey.get(uk) || []) matchedParts.add(partDesc);
        for (const recKey of index.secPtarByUscKey.get(uk) || []) matchedSecKeys.add(recKey);
      }
      const partCoveredKeys = new Set();
      const combined = new Set();
      const sortedParts = [...matchedParts].sort((a, b) => Number(a.title) - Number(b.title) || a.part.localeCompare(b.part, undefined, { numeric: true }));
      for (const partDesc of sortedParts) {
        for (const k of partDesc.keys) {
          partCoveredKeys.add(k);
          combined.add(k);
        }
      }
      const extraSecKeys = [];
      for (const recKey of matchedSecKeys) {
        if (!partCoveredKeys.has(recKey) && index.recordByKey.has(recKey)) {
          extraSecKeys.push(recKey);
          combined.add(recKey);
        }
      }
      const keys = [...combined].sort((a, b) => (index.recordByKey.get(a)?.index ?? 0) - (index.recordByKey.get(b)?.index ?? 0));
      const non8Parts = sortedParts.filter(p => p.title !== "8");
      const extraNon8Secs = extraSecKeys.filter(k => index.recordByKey.get(k)?.title !== "8");
      let label;
      if (targetExpr.replace(/\s+/g, "").toLowerCase() === "8usc") {
        label = extraNon8Secs.length > 0
          ? `CFR citing Title 8 U.S.C. (${non8Parts.length} cross-title parts, ${extraNon8Secs.length} sections)`
          : `CFR parts citing Title 8 U.S.C. (${non8Parts.length} cross-title parts)`;
      } else if (extraSecKeys.length > 0 && sortedParts.length > 0) {
        label = `CFR citing ${targetRes.label} (${sortedParts.length} parts, ${extraSecKeys.length} sections)`;
      } else if (extraSecKeys.length > 0) {
        label = `CFR sections citing ${targetRes.label} (${extraSecKeys.length} sections)`;
      } else {
        label = `CFR parts citing ${targetRes.label} (${sortedParts.length} parts)`;
      }
      return {
        ok: true,
        keys,
        label,
        expandable: true,
        matchedParts: sortedParts
      };
    }

    // `refs:<scope>` (one-hop outgoing U.S.C. references from sections in `<scope>`)
    const refsMatch = body.match(/^(?:refs|cited):\s*(.+)$/i);
    if (refsMatch) {
      const sourceExpr = cleanSpaces(refsMatch[1]);
      const sourceRes = resolvePositiveRule(index, sourceExpr, depth + 1);
      if (!sourceRes.ok) return { ok: false, error: `Invalid refs: source (${sourceRes.error})`, keys: [], label: "" };
      const sourceSet = new Set(sourceRes.keys);
      const outKeys = [];
      const seen = new Set();
      for (const sk of sourceRes.keys) {
        const rec = index.recordByKey.get(sk);
        if (!rec) continue;
        for (const refIdx of rec.refIdxs) {
          const targetId = index.refTargets[refIdx]; // "18:1001"
          if (!targetId) continue;
          const colon = targetId.indexOf(":");
          const tKey = targetId.slice(0, colon).toLowerCase();
          const sec = targetId.slice(colon + 1);
          const uk = `u:${tKey}:${sec}`;
          if (!sourceSet.has(uk) && !seen.has(uk) && index.recordByKey.has(uk)) {
            seen.add(uk);
            outKeys.push(uk);
          }
        }
      }
      const titlesHit = new Set(outKeys.map(k => index.recordByKey.get(k)?.title)).size;
      return {
        ok: true,
        keys: outKeys,
        label: `U.S.C. sections cited by ${sourceRes.label} (${titlesHit} titles)`,
        expandable: true
      };
    }

    const compact = body.replace(/[.\s§]+/g, "").toLowerCase();

    // Whole-universe keywords
    if (["cfr", "regulations", "regulation"].includes(compact)) {
      return { ok: true, keys: [...index.allCfrKeys], label: `All CFR (${index.cfrByTitle.size} titles)`, expandable: true };
    }
    if (["usc", "statute", "statutes", "uscode"].includes(compact)) {
      return { ok: true, keys: [...index.allUscKeys], label: `All U.S. Code (${index.uscByTitle.size} titles)`, expandable: true };
    }
    if (compact === "ina") {
      return { ok: true, keys: [...index.allInaKeys], label: "Immigration and Nationality Act", expandable: false };
    }

    // Whole CFR Title: `8 cfr`, `8cfr`, `cfr title 8`
    const wholeCfrTitle = body.match(/^(?:(\d+)\s*c\.?\s*f\.?\s*r\.?|c\.?\s*f\.?\s*r\.?\s+title\s+(\d+))$/i);
    if (wholeCfrTitle) {
      const tKey = String(Number(wholeCfrTitle[1] || wholeCfrTitle[2]));
      const group = index.cfrByTitle.get(tKey);
      if (!group) return { ok: false, error: `Title ${tKey} CFR does not exist or is reserved.`, keys: [], label: "" };
      return {
        ok: true,
        keys: group.records.map(r => r.key),
        label: `Title ${tKey} CFR (${index.cfrPartsByTitle.get(tKey)?.size || 0} parts)`
      };
    }

    // Whole USC Title or Title Appendix: `8 usc`, `8usc`, `18a usc`, `18 usc app`, `usc title 18`
    const wholeUscTitle = body.match(/^(?:(\d+[a-z]?)\s*u\.?\s*s\.?\s*c\.?(?:\s+(app(?:endix)?\.?))?|u\.?\s*s\.?\s*c\.?\s+title\s+(\d+[a-z]?)(?:\s+(app(?:endix)?\.?))?|title\s+(\d+[a-z]?)\s*u\.?\s*s\.?\s*c\.?(?:\s+(app(?:endix)?\.?))?)$/i);
    if (wholeUscTitle) {
      const rawT = String(wholeUscTitle[1] || wholeUscTitle[3] || wholeUscTitle[5]).toLowerCase();
      const explicitApp = Boolean(wholeUscTitle[2] || wholeUscTitle[4] || wholeUscTitle[6]);
      if (!explicitApp && index.uscByTitle.has(rawT)) {
        const group = index.uscByTitle.get(rawT);
        return {
          ok: true,
          keys: group.records.map(r => r.key),
          label: rawT === "8" ? "Title 8 U.S.C. (includes INA)" : `Title ${group.meta.num} U.S.C. (${group.meta.name || ""})`.replace(/\s+\(\)$/, "")
        };
      }
      const baseT = rawT.endsWith("a") ? rawT.slice(0, -1) : rawT;
      if ((explicitApp || rawT.endsWith("a")) && index.uscByTitle.has(baseT)) {
        const group = index.uscByTitle.get(baseT);
        const appKeys = group.records.filter(r => r.chapter.toUpperCase() === "APP").map(r => r.key);
        if (appKeys.length) {
          return {
            ok: true,
            keys: appKeys,
            label: `Title ${group.meta.num} U.S.C. Appendix`
          };
        }
      }
      return { ok: false, error: `Title ${rawT.toUpperCase()} U.S.C. was not found in the catalog.`, keys: [], label: "" };
    }

    // CFR Chapter or Subchapter: `8 cfr ch V`, `8 cfr chapter I`, `8 cfr subchapter B`
    const cfrChapterMatch = body.match(/^(\d+)\s*c\.?\s*f\.?\s*r\.?\s+(?:(ch(?:apter)?\.?)|(subch(?:ap(?:ter)?)?\.?))\s*([A-Za-z0-9]+)$/i);
    if (cfrChapterMatch) {
      const tKey = String(Number(cfrChapterMatch[1]));
      const isSub = Boolean(cfrChapterMatch[3]);
      const targetNum = cfrChapterMatch[4].toUpperCase();
      const group = index.cfrByTitle.get(tKey);
      if (!group) return { ok: false, error: `Title ${tKey} CFR does not exist.`, keys: [], label: "" };
      const keys = group.records
        .filter(r => (isSub ? r.subchapter.toUpperCase() : r.chapter.toUpperCase()) === targetNum)
        .map(r => r.key);
      if (!keys.length) return { ok: false, error: `No sections found in ${tKey} CFR ${isSub ? "Subchapter" : "Chapter"} ${targetNum}.`, keys: [], label: "" };
      return {
        ok: true,
        keys,
        label: `${tKey} CFR ${isSub ? "Subchapter" : "Chapter"} ${targetNum}`
      };
    }

    // CFR Part, Part Range, Section, or Section Range:
    // Examples: `8 cfr 214`, `8 cfr part 214`, `22 cfr 50-53`, `8 cfr 214.2`, `26 cfr 1.1-1`, `8 cfr 214.1-214.6`
    const cfrLocatorMatch = body.match(/^(\d+)\s*c\.?\s*f\.?\s*r\.?\s*(?:(?:parts?|pts?\.?|sections?|secs?\.?|§+)\s*)?(.+)$/i);
    if (cfrLocatorMatch) {
      const tKey = String(Number(cfrLocatorMatch[1]));
      const rawTail = cleanSpaces(cfrLocatorMatch[2]);
      const partsMap = index.cfrPartsByTitle.get(tKey);
      const titleGroup = index.cfrByTitle.get(tKey);
      if (!partsMap || !titleGroup) return { ok: false, error: `Title ${tKey} CFR does not exist.`, keys: [], label: "" };

      // 1. Check exact single CFR section first (handles hyphenated sections like `26 CFR 1.1-1`, `48 CFR 52.222-54`, `26 CFR 1.401(k)-1(a)`)
      const strippedExact = stripTrailingParentheticals(rawTail, index, "cfr", tKey);
      if (index.recordByKey.has(`c:${tKey}:${strippedExact.base}`)) {
        return {
          ok: true,
          keys: [`c:${tKey}:${strippedExact.base}`],
          normalizedToSection: strippedExact.strippedSubunit,
          label: `${tKey} CFR ${strippedExact.base}`
        };
      }
      // Case-insensitive exact section fallback
      const exactLower = strippedExact.base.toLowerCase();
      const ciSection = titleGroup.records.find(r => r.kind === "cfr" && r.sectionLower === exactLower);
      if (ciSection) {
        return {
          ok: true,
          keys: [ciSection.key],
          normalizedToSection: strippedExact.strippedSubunit,
          label: `${tKey} CFR ${ciSection.section}`
        };
      }

      // 2. Check exact single CFR part (`8 cfr 214`, `8 cfr 245a`)
      const cleanPartToken = rawTail.replace(/^parts?\s+/i, "").replace(/\.$/, "").toLowerCase();
      if (partsMap.has(cleanPartToken)) {
        const pd = partsMap.get(cleanPartToken);
        return {
          ok: true,
          keys: [...pd.keys],
          label: `${tKey} CFR Part ${pd.part}${pd.heading ? ` (${pd.heading})` : ""}`
        };
      }

      // 3. Check range (`22 cfr 50-53`, `8 cfr 1200-1399`, `8 cfr 214.1-214.6`)
      const rangeSplit = rawTail.match(/^(.+?)\s*-\s*(.+)$/);
      if (rangeSplit) {
        const leftClean = stripTrailingParentheticals(rangeSplit[1].replace(/^(?:parts?|sections?|§+)\s*/i, ""), index, "cfr", tKey).base;
        const rightClean = stripTrailingParentheticals(rangeSplit[2].replace(/^(?:parts?|sections?|§+)\s*/i, ""), index, "cfr", tKey).base;
        if (!leftClean.includes(".") && !rightClean.includes(".")) {
          // Part range
          const keys = [];
          for (const pd of partsMap.values()) {
            if (identifierInRange(pd.part, leftClean, rightClean)) keys.push(...pd.keys);
          }
          if (!keys.length) return { ok: false, error: `No CFR parts found in ${tKey} CFR ${leftClean}-${rightClean}.`, keys: [], label: "" };
          return {
            ok: true,
            keys,
            label: `${tKey} CFR Parts ${leftClean} to ${rightClean}`,
            expandable: true
          };
        }
        // Section range
        const rightExpanded = !rightClean.includes(".") && leftClean.includes(".")
          ? `${leftClean.split(".")[0]}.${rightClean}`
          : rightClean;
        const keys = titleGroup.records
          .filter(r => r.kind === "cfr" && identifierInRange(r.section, leftClean, rightExpanded))
          .map(r => r.key);
        if (!keys.length) return { ok: false, error: `No CFR sections found in ${tKey} CFR ${leftClean}-${rightExpanded}.`, keys: [], label: "" };
        return {
          ok: true,
          keys,
          label: `${tKey} CFR ${leftClean} to ${rightExpanded}`
        };
      }

      return { ok: false, error: `Could not find ${tKey} CFR ${rawTail} in catalog.`, keys: [], label: "" };
    }

    // USC Chapter: `42 usc ch 7`, `8 usc chapter 12`
    const uscChapterMatch = body.match(/^(\d+[a-z]?)\s*u\.?\s*s\.?\s*c\.?\s+ch(?:ap(?:ter)?)?\.?\s*([A-Za-z0-9-]+)$/i);
    if (uscChapterMatch) {
      const tKey = uscChapterMatch[1].toLowerCase();
      const chTarget = uscChapterMatch[2].toUpperCase();
      const group = index.uscByTitle.get(tKey);
      if (!group) return { ok: false, error: `Title ${tKey.toUpperCase()} U.S.C. does not exist.`, keys: [], label: "" };
      const keys = group.records.filter(r => r.chapter.toUpperCase() === chTarget).map(r => r.key);
      if (!keys.length) return { ok: false, error: `No sections found in ${tKey.toUpperCase()} U.S.C. Chapter ${chTarget}.`, keys: [], label: "" };
      return {
        ok: true,
        keys,
        label: `${group.meta.num} U.S.C. Chapter ${chTarget}`
      };
    }

    // USC Section or Section Range: `18 usc 1001`, `42 usc 2000e-2`, `8 usc 1182-1189`
    const uscLocatorMatch = body.match(/^(\d+[a-z]?)\s*u\.?\s*s\.?\s*c\.?\s*(?:(?:sections?|secs?\.?|§+)\s*)?(.+)$/i);
    if (uscLocatorMatch) {
      const tKey = uscLocatorMatch[1].toLowerCase();
      const rawTail = cleanSpaces(uscLocatorMatch[2]);
      const group = index.uscByTitle.get(tKey);
      if (!group) return { ok: false, error: `Title ${tKey.toUpperCase()} U.S.C. does not exist.`, keys: [], label: "" };

      const stripped = stripTrailingParentheticals(rawTail, index, "usc", tKey);
      if (index.recordByKey.has(`u:${tKey}:${stripped.base}`)) {
        return {
          ok: true,
          keys: [`u:${tKey}:${stripped.base}`],
          normalizedToSection: stripped.strippedSubunit,
          label: `${group.meta.num} U.S.C. ${stripped.base}`
        };
      }
      const exactLower = stripped.base.toLowerCase();
      const ciRec = group.records.find(r => r.sectionLower === exactLower);
      if (ciRec) {
        return {
          ok: true,
          keys: [ciRec.key],
          normalizedToSection: stripped.strippedSubunit,
          label: `${group.meta.num} U.S.C. ${ciRec.section}`
        };
      }

      const rangeSplit = stripped.base.match(/^(.+?)\s*-\s*(.+)$/);
      if (rangeSplit) {
        const left = rangeSplit[1].trim(), right = rangeSplit[2].trim();
        const keys = group.records.filter(r => identifierInRange(r.section, left, right)).map(r => r.key);
        if (!keys.length) return { ok: false, error: `No sections found in ${group.meta.num} U.S.C. ${left}-${right}.`, keys: [], label: "" };
        return {
          ok: true,
          keys,
          label: `${group.meta.num} U.S.C. ${left} to ${right}`
        };
      }
      return { ok: false, error: `Could not find ${group.meta.num} U.S.C. ${rawTail}.`, keys: [], label: "" };
    }

    // INA Title, Section, or Range: `ina title II`, `ina 212`, `ina 201-299`, or bare `212`
    const inaTitleMatch = body.match(/^i\.?\s*n\.?\s*a\.?\s+title\s+([IVX]+|\d+)$/i);
    if (inaTitleMatch) {
      const rawT = inaTitleMatch[1].toUpperCase();
      const roman = /^\d+$/.test(rawT) ? ["", "I", "II", "III", "IV", "V"][Number(rawT)] || rawT : rawT;
      const keys = index.inaTitleToKeys.get(roman) || [];
      if (!keys.length) return { ok: false, error: `INA Title ${roman} was not found.`, keys: [], label: "" };
      return { ok: true, keys: [...keys], label: `INA Title ${roman}` };
    }

    const inaLocatorMatch = body.match(/^(?:i\.?\s*n\.?\s*a\.?\s*)?(?:(?:sections?|secs?\.?|§+)\s*)?(\d+[a-z]*(?:\s*\([a-z0-9-]+\))*(?:\s*-\s*\d+[a-z]*(?:\s*\([a-z0-9-]+\))*)?)$/i);
    if (inaLocatorMatch) {
      const rawTail = cleanSpaces(inaLocatorMatch[1]);
      const stripped = rawTail.replace(/(\([A-Za-z0-9-]+\)\s*)+$/g, "").trim();
      const wasSubunit = stripped.length !== rawTail.length;
      const lower = stripped.toLowerCase();
      if (index.inaToUscKeys.has(lower)) {
        return {
          ok: true,
          keys: [...index.inaToUscKeys.get(lower)],
          normalizedToSection: wasSubunit,
          label: `INA ${stripped.toUpperCase().replace(/^(\d+)([A-Z]+)$/, (_, d, s) => d + s)}`
        };
      }
      const rangeSplit = lower.match(/^(\d+[a-z]*)\s*-\s*(\d+[a-z]*)$/);
      if (rangeSplit) {
        const keys = [];
        const seen = new Set();
        for (const [inaSec, uKeys] of index.inaToUscKeys.entries()) {
          if (identifierInRange(inaSec, rangeSplit[1], rangeSplit[2])) {
            for (const k of uKeys) if (!seen.has(k)) { seen.add(k); keys.push(k); }
          }
        }
        if (keys.length) {
          return { ok: true, keys, label: `INA ${rangeSplit[1]} to ${rangeSplit[2]}` };
        }
      }
    }

    return { ok: false, error: `Unrecognized citation or tag “${rawBody}”.`, keys: [], label: "" };
  }

  function buildExpandableBreakdown(index, keys) {
    // Group matched keys by Title -> Part (for CFR) or Title (for USC) for optional `▾` row breakdown.
    const groups = new Map();
    for (const key of keys) {
      const rec = index.recordByKey.get(key);
      if (!rec) continue;
      if (rec.kind === "cfr" || rec.kind === "appendix") {
        const gKey = `cfr:${rec.title}:${rec.part}`;
        let g = groups.get(gKey);
        if (!g) {
          g = {
            kind: "cfr-part",
            title: rec.title,
            part: rec.part,
            partLower: rec.partLower,
            sortMajor: 1000 + Number(rec.title),
            sortMinor: parseNumericPrefix(rec.part)?.num ?? 0,
            label: `${rec.title} CFR Part ${rec.part}`,
            heading: rec.partHeading || "",
            excludeRule: `-${rec.title} cfr ${rec.part}`,
            sectionCount: 0,
            tier: "core",
            firstKind: rec.kind,
            firstSection: rec.section,
            matchedSecs: []
          };
          groups.set(gKey, g);
        }
        g.sectionCount += 1;
        if (g.matchedSecs.length <= 8) g.matchedSecs.push(rec.section);
        if (rec.tier === "extended") g.tier = "extended";
      } else {
        const gKey = `usc:${rec.titleLower}`;
        let g = groups.get(gKey);
        if (!g) {
          g = {
            kind: "usc-title",
            sortMajor: parseNumericPrefix(rec.title)?.num ?? 0,
            sortMinor: 0,
            label: `${rec.title} U.S.C.`,
            heading: rec.titleName || "",
            excludeRule: `-${rec.titleLower} usc`,
            sectionCount: 0,
            tier: "core"
          };
          groups.set(gKey, g);
        }
        g.sectionCount += 1;
        if (rec.tier === "extended") g.tier = "extended";
      }
    }
    const out = [];
    for (const g of groups.values()) {
      if (g.kind === "cfr-part") {
        const totalInPart = index.cfrPartsByTitle.get(g.title)?.get(g.partLower)?.keys.length || 0;
        if (g.sectionCount === 1 && g.firstKind === "cfr" && totalInPart > 1) {
          g.label = `${g.title} CFR ${g.firstSection}`;
          g.excludeRule = `-${g.title} cfr ${g.firstSection}`;
        } else if (g.sectionCount < totalInPart && g.matchedSecs.length <= 8) {
          g.heading = g.heading ? `${g.heading} (${g.matchedSecs.join(", ")})` : g.matchedSecs.join(", ");
        }
        delete g.title;
        delete g.part;
        delete g.partLower;
        delete g.firstKind;
        delete g.firstSection;
        delete g.matchedSecs;
      }
      out.push(g);
    }
    return out.sort((a, b) => a.sortMajor - b.sortMajor || a.sortMinor - b.sortMinor || a.label.localeCompare(b.label));
  }

  function isReferenceTagRule(rawBody) {
    const body = cleanSpaces(normalizeDash(rawBody));
    const timeStripped = body.replace(/^(?:(.*?)\s+)?time:\s*(.+)$/i, (_, scope) => cleanSpaces(scope || ""));
    const inStripped = timeStripped.replace(/^in:\s*/i, "");
    return /^(?:refs|cited|ptar|cites):/i.test(inStripped);
  }

  /*
   * Evaluate an ordered list of corpus rules top-to-bottom.
   */
  function evaluateCorpusTable(catalogInput, rawRules = DEFAULT_CORPUS_RULES) {
    const index = indexCatalog(catalogInput);
    const rulesList = Array.isArray(rawRules) ? rawRules : DEFAULT_CORPUS_RULES;
    const selected = new Set();
    const directSelected = new Set();
    const activeShards = new Set();
    let currentCompressedBytes = 0;

    const recomputeShardBytes = keySet => {
      const sIds = new Set();
      let bytes = 0;
      for (const k of keySet) {
        const rec = index.recordByKey.get(k);
        if (rec && !sIds.has(rec.shardIndex)) {
          sIds.add(rec.shardIndex);
          bytes += index.shards[rec.shardIndex]?.compressedBytes || 0;
        }
      }
      return { shardIndexes: sIds, bytes };
    };

    const rows = [];
    for (let i = 0; i < rulesList.length; i += 1) {
      const rawRule = String(rulesList[i] ?? "");
      const trimmed = rawRule.trim();
      if (!trimmed) {
        rows.push({
          rowIndex: i,
          raw: rawRule,
          empty: true,
          valid: true,
          negated: false,
          corpusTier: "",
          label: "",
          netSections: 0,
          netBytes: 0,
          expandableGroups: []
        });
        continue;
      }

      const negated = trimmed.startsWith("-");
      const body = negated ? trimmed.slice(1).trim() : trimmed;
      const resolved = resolvePositiveRule(index, body);
      if (!resolved.ok) {
        rows.push({
          rowIndex: i,
          raw: rawRule,
          empty: false,
          valid: false,
          error: resolved.error,
          negated,
          corpusTier: "",
          label: resolved.error,
          netSections: 0,
          netBytes: 0,
          expandableGroups: []
        });
        continue;
      }

      const beforeCount = selected.size;
      const beforeBytes = currentCompressedBytes;
      let hasExtendedInRow = false;

      if (negated) {
        for (const k of resolved.keys) {
          selected.delete(k);
          directSelected.delete(k);
        }
      } else {
        const refTag = isReferenceTagRule(body);
        for (const k of resolved.keys) {
          selected.add(k);
          if (!refTag) directSelected.add(k);
          if (index.recordByKey.get(k)?.tier === "extended") hasExtendedInRow = true;
        }
      }

      const shardState = recomputeShardBytes(selected);
      activeShards.clear();
      for (const sIdx of shardState.shardIndexes) activeShards.add(sIdx);
      currentCompressedBytes = shardState.bytes;

      const breakdown = !negated && resolved.expandable && resolved.keys.length > 1
        ? buildExpandableBreakdown(index, resolved.keys)
        : [];

      rows.push({
        rowIndex: i,
        raw: rawRule,
        empty: false,
        valid: true,
        negated,
        // Per UI spec: negations show neither Core nor Extended.
        corpusTier: negated ? "" : (hasExtendedInRow ? "extended" : "core"),
        label: negated ? `Exclude ${resolved.label}` : resolved.label,
        normalizedToSection: Boolean(resolved.normalizedToSection),
        matchedCount: resolved.keys.length,
        netSections: selected.size - beforeCount,
        netBytes: currentCompressedBytes - beforeBytes,
        expandableGroups: breakdown.length > 1 ? breakdown : []
      });
    }

    let extendedSectionCount = 0;
    const referencedKeys = new Set();
    for (const k of selected) {
      if (index.recordByKey.get(k)?.tier === "extended") extendedSectionCount += 1;
      if (!directSelected.has(k)) referencedKeys.add(k);
    }

    const requiredShards = [...activeShards]
      .sort((a, b) => a - b)
      .map(sIdx => index.shards[sIdx])
      .filter(Boolean);

    return {
      ok: rows.every(r => r.valid),
      corpusVersion: index.corpusVersion,
      rows,
      selectedKeys: selected,
      directKeys: directSelected,
      referencedKeys,
      totalSections: selected.size,
      extendedSectionCount,
      hasExtended: extendedSectionCount > 0,
      requiredShards,
      requiredShardIds: requiredShards.map(s => s.id),
      totalCompressedBytes: currentCompressedBytes
    };
  }

  return Object.freeze({
    CATALOG_SCHEMA_VERSION,
    DEFAULT_CORPUS_RULES,
    indexCatalog,
    resolvePositiveRule,
    evaluateCorpusTable,
    isReferenceTagRule,
    identifierInRange
  });
});
