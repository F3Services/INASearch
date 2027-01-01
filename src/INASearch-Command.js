/*
 * Pure INASearch command-language helpers.
 *
 * This file intentionally has no DOM or corpus dependency. The application supplies
 * its own citation-prefix classifier when deciding whether untagged input is legal
 * navigation or an ordinary text search.
 */
(function installINASearchCommand(root, factory) {
  "use strict";
  const timeRuntime = typeof module === "object" && module.exports
    ? require("./INASearch-Time")
    : (typeof window !== "undefined" && window.INA_SEARCH_TIME) || root?.INA_SEARCH_TIME || null;
  const api = factory(timeRuntime);
  if (typeof module === "object" && module.exports) module.exports = api;
  if (typeof window !== "undefined") window.INA_SEARCH_COMMAND = api;
  if (root) root.INA_SEARCH_COMMAND = api;
})(typeof globalThis !== "undefined" ? globalThis : typeof window !== "undefined" ? window : this, function createINASearchCommand(timeRuntime) {
  "use strict";

  const STATUTE_COMMON_LEVELS = Object.freeze([
    "deepest", "section", "subsection", "paragraph", "subparagraph",
    "clause", "subclause", "item", "subitem", "subsubitem"
  ]);
  const CFR_COMMON_LEVELS = Object.freeze([
    "deepest", "section", "paragraph-1", "paragraph-2", "paragraph-3",
    "paragraph-4", "paragraph-5", "paragraph-6"
  ]);
  const COMMON_AUTHORITIES = Object.freeze(["statute", "cfr"]);
  const CONTENT_SCOPES = Object.freeze(["ina", "cfr", "notes", "annotations", "highlights", "highlights-exact"]);
  const ARTIFACT_KINDS = Object.freeze(["notes", "highlights"]);

  const issue = (code, message, index = null) => ({ code, message, ...(index === null ? {} : { index }) });
  const normalizedWord = value => String(value || "").trim().toLowerCase();

  function modifierListComma(input, index, tokenStart) {
    if (input[index] !== "," || !input[index + 1] || /[\s,)]/.test(input[index + 1])) return false;
    const token = input.slice(tokenStart, index);
    return /^(?:in|is|has|time):[^\s()]*$/i.test(token) || /^common:[^,\s()]*$/i.test(token);
  }

  function extractTimeSpans(value) {
    if (!timeRuntime?.readTimeOperand) return [];
    const input = String(value || ""), spans = [];
    let cursor = 0;
    while (cursor < input.length) {
      const ch = input[cursor];
      if (ch === "\\") { cursor += 2; continue; }
      if (ch === '"') {
        let end = cursor + 1;
        while (end < input.length) { if (input[end] === "\\") end += 2; else if (input[end++] === '"') break; }
        cursor = end;
        continue;
      }
      const tag = (cursor === 0 || /[\s(-]/.test(input[cursor - 1])) && input.slice(cursor).match(/^time:\s*/i);
      if (!tag) { cursor += 1; continue; }
      const start = cursor;
      cursor += tag[0].length;
      while (cursor < input.length) {
        const read = timeRuntime.readTimeOperand(input, cursor);
        if (!read.value) break;
        cursor = read.end;
        if (input[cursor] !== "," || /\s/.test(input[cursor + 1] || "")) break;
        cursor += 1;
      }
      spans.push({ start, end: cursor });
    }
    return spans;
  }

  function normalizeAuthority(value) {
    const authority = normalizedWord(value).replace(/[.\s]/g, "");
    if (["ina", "usc", "statute", "statutes", "statutory"].includes(authority)) return "statute";
    if (["cfr", "regulation", "regulations", "regulatory"].includes(authority)) return "cfr";
    return null;
  }

  function normalizeAuthorities(values, fallback = COMMON_AUTHORITIES) {
    const input = Array.isArray(values) ? values : values ? [values] : fallback;
    return [...new Set(input.map(normalizeAuthority).filter(Boolean))];
  }

  function normalizeCommonLevel(value, authority = null) {
    const normalizedAuthority = normalizeAuthority(authority);
    const compact = normalizedWord(value).replace(/[\s_]+/g, "-").replace(/-{2,}/g, "-");
    const joined = compact.replace(/-/g, "");
    if (["deepest", "deepestcitableunit", "smallest", "smallestunit"].includes(joined)) return "deepest";
    if (joined === "section") return "section";
    const cfrParagraph = compact.match(/^p([1-6])$/) || compact.match(/^paragraph(?:-?level)?-?([1-6])$/) || compact.match(/^paragraph-([1-6])$/);
    if (cfrParagraph) return `paragraph-${cfrParagraph[1]}`;
    if (normalizedAuthority === "cfr" && joined === "paragraph") return "paragraph-1";
    const statuteAliases = {
      subsection: "subsection",
      paragraph: "paragraph",
      subparagraph: "subparagraph",
      clause: "clause",
      subclause: "subclause",
      item: "item",
      subitem: "subitem",
      subsubitem: "subsubitem"
    };
    const level = statuteAliases[joined] || null;
    if (!level) return null;
    return normalizedAuthority === "cfr" ? null : level;
  }

  function commonLevelsForAuthority(authority) {
    return normalizeAuthority(authority) === "cfr" ? CFR_COMMON_LEVELS : normalizeAuthority(authority) === "statute" ? STATUTE_COMMON_LEVELS : [];
  }

  function commonDepth(authority, level) {
    const normalizedAuthority = normalizeAuthority(authority);
    const normalizedLevel = normalizeCommonLevel(level, normalizedAuthority);
    const levels = commonLevelsForAuthority(normalizedAuthority);
    if (!normalizedLevel || !levels.includes(normalizedLevel)) return null;
    if (normalizedLevel === "deepest") return Infinity;
    return levels.indexOf(normalizedLevel) - 1;
  }

  function commonLevelAtDepth(authority, depth) {
    const normalizedAuthority = normalizeAuthority(authority);
    const levels = commonLevelsForAuthority(normalizedAuthority);
    if (!levels.length) return { ok: false, level: null, depth: null, clamped: false };
    if (depth === Infinity || normalizedWord(depth) === "deepest") return { ok: true, level: "deepest", depth: Infinity, clamped: false };
    const requestedDepth = Number(depth);
    if (!Number.isFinite(requestedDepth) || requestedDepth < 0) return { ok: false, level: null, depth: null, clamped: false };
    const integralDepth = Math.floor(requestedDepth);
    const maximumDepth = levels.length - 2;
    const selectedDepth = Math.min(maximumDepth, integralDepth);
    return {
      ok: true,
      level: levels[selectedDepth + 1],
      depth: selectedDepth,
      requestedDepth: integralDepth,
      clamped: selectedDepth !== integralDepth
    };
  }

  function mapCommonLevel(level, fromAuthority, toAuthority) {
    const sourceAuthority = normalizeAuthority(fromAuthority);
    const targetAuthority = normalizeAuthority(toAuthority);
    const depth = commonDepth(sourceAuthority, level);
    if (!sourceAuthority || !targetAuthority || depth === null) {
      return { ok: false, level: null, depth: null, clamped: false, fromAuthority: sourceAuthority, toAuthority: targetAuthority };
    }
    const mapped = commonLevelAtDepth(targetAuthority, depth);
    return { ...mapped, fromAuthority: sourceAuthority, toAuthority: targetAuthority };
  }

  function scanCommandSegments(value) {
    const input = String(value || "");
    const boundaries = [];
    const scopeSpans = [...extractQueryScopes(input).spans, ...extractTimeSpans(input)];
    const errors = [];
    let start = 0;
    let depth = 0;
    let quoteStart = -1;
    let escaped = false;
    let hasTopLevelComma = false;

    for (let index = 0; index < input.length; index += 1) {
      const character = input[index];
      if (escaped) { escaped = false; continue; }
      if (character === "\\") { escaped = true; continue; }
      if (quoteStart >= 0) {
        if (character === '"') quoteStart = -1;
        continue;
      }
      if (character === '"') { quoteStart = index; continue; }
      if (character === "(") { depth += 1; continue; }
      if (character === ")") {
        if (!depth) errors.push(issue("unmatched-close-parenthesis", "A closing parenthesis has no matching opening parenthesis.", index));
        else depth -= 1;
        continue;
      }
      const tokenStart = Math.max(input.lastIndexOf(" ", index - 1), input.lastIndexOf("\t", index - 1), input.lastIndexOf("\n", index - 1), input.lastIndexOf("(", index - 1), input.lastIndexOf(")", index - 1)) + 1;
      const modifierComma = depth === 0 && (modifierListComma(input, index, tokenStart) || scopeSpans.some(span => index >= span.start && index < span.end));
      if (character === "," && depth === 0 && !modifierComma) {
        hasTopLevelComma = true;
        boundaries.push([start, index]);
        start = index + 1;
      }
    }
    boundaries.push([start, input.length]);

    const segments = boundaries.map(([rawStart, rawEnd], index) => {
      const raw = input.slice(rawStart, rawEnd);
      const leading = raw.length - raw.trimStart().length;
      const trailing = raw.length - raw.trimEnd().length;
      const startIndex = rawStart + leading;
      const endIndex = Math.max(startIndex, rawEnd - trailing);
      return { index, raw, text: input.slice(startIndex, endIndex), start: startIndex, end: endIndex };
    });
    const incomplete = [];
    if (escaped) incomplete.push(issue("dangling-escape", "The final escape character needs a character after it.", Math.max(0, input.length - 1)));
    if (quoteStart >= 0) incomplete.push(issue("open-quote", "The quoted phrase is not finished.", quoteStart));
    if (depth > 0) incomplete.push(issue("open-parenthesis", "The parenthesized alternatives are not finished."));
    if (hasTopLevelComma && segments.some(segment => !segment.text)) incomplete.push(issue("empty-command", "Finish the command on each side of the comma."));
    const status = errors.length ? "invalid" : incomplete.length ? "incomplete" : "valid";
    return { input, status, ok: status === "valid", segments, hasTopLevelComma, errors: [...errors, ...incomplete] };
  }

  function splitTopLevelCommands(value, options = {}) {
    const scanned = scanCommandSegments(value);
    if (options.allowMultiple === false && scanned.hasTopLevelComma) {
      return {
        ...scanned,
        status: "invalid",
        ok: false,
        errors: [issue("child-multiple-commands", "A pane search cannot create another pane. Use the main search bar to enter comma-separated views.")]
      };
    }
    return scanned;
  }

  function lexCommand(value) {
    const input = String(value || "");
    const tokens = [];
    const errors = [];
    let word = "";
    let wordStart = -1;
    let wordEscaped = false;
    let quote = "";
    let quoteStart = -1;
    let quoteEscaped = false;
    let depth = 0;
    let hadQuote = false;

    const flushWord = end => {
      if (wordStart < 0) return;
      tokens.push({ type: "atom", kind: "word", value: word, raw: input.slice(wordStart, end), start: wordStart, end, escaped: wordEscaped });
      word = "";
      wordStart = -1;
      wordEscaped = false;
    };

    for (let index = 0; index < input.length; index += 1) {
      const character = input[index];
      if (quoteStart >= 0) {
        if (character === "\\") {
          if (index + 1 >= input.length) {
            quoteEscaped = true;
            errors.push(issue("dangling-escape", "The quoted phrase ends with an unfinished escape.", index));
            continue;
          }
          quoteEscaped = true;
          quote += input[index + 1];
          index += 1;
          continue;
        }
        if (character === '"') {
          tokens.push({ type: "atom", kind: "phrase", value: quote, raw: input.slice(quoteStart, index + 1), start: quoteStart, end: index + 1, escaped: quoteEscaped });
          quote = "";
          quoteStart = -1;
          quoteEscaped = false;
          continue;
        }
        quote += character;
        continue;
      }

      if (/\s/.test(character)) { flushWord(index); continue; }
      if (character === "\\") {
        if (wordStart < 0) wordStart = index;
        wordEscaped = true;
        if (index + 1 >= input.length) {
          errors.push(issue("dangling-escape", "The final escape character needs a character after it.", index));
          continue;
        }
        word += input[index + 1];
        index += 1;
        continue;
      }
      if (character === '"') {
        flushWord(index);
        hadQuote = true;
        quoteStart = index;
        continue;
      }
      if (character === "(") {
        flushWord(index);
        tokens.push({ type: "open", raw: character, start: index, end: index + 1 });
        depth += 1;
        continue;
      }
      if (character === ")") {
        flushWord(index);
        tokens.push({ type: "close", raw: character, start: index, end: index + 1 });
        depth = Math.max(0, depth - 1);
        continue;
      }
      const commaTokenStart = wordStart < 0 ? index : wordStart;
      if (character === "," && depth === 0 && modifierListComma(input, index, commaTokenStart)) {
        word += character;
        continue;
      }
      if (character === "," && depth === 0) {
        flushWord(index);
        tokens.push({ type: "comma", raw: character, start: index, end: index + 1 });
        continue;
      }
      if (wordStart < 0) wordStart = index;
      word += character;
    }
    flushWord(input.length);
    if (quoteStart >= 0) errors.push(issue("open-quote", "The quoted phrase is not finished.", quoteStart));
    const status = errors.length ? "incomplete" : "valid";
    return { input, status, ok: status === "valid", tokens, hadQuote, errors };
  }

  function parseModifierList(value, prefix, allowed) {
    const match = String(value || "").match(new RegExp(`^${prefix}:(.*)$`, "i"));
    if (!match) return null;
    const rawValues = match[1].split(",");
    if (!match[1] || rawValues.some(item => !item.trim())) return { error: issue(`missing-${prefix}-value`, `Choose a value after ${prefix}:`) };
    const values = [];
    for (const rawValue of rawValues) {
      const normalized = normalizedWord(rawValue).replace(/[.\s]/g, "");
      const authority = prefix === "in" ? normalizeAuthority(normalized) : null;
      const value = authority === "statute" ? "ina" : authority === "cfr" ? "cfr" : normalized;
      if (!allowed.includes(value)) return { error: issue(`invalid-${prefix}-modifier`, `“${rawValue}” is not a valid ${prefix}: value.`) };
      if (!values.includes(value)) values.push(value);
    }
    return { values, rawValues };
  }

  function parseInModifier(value) {
    const parsed = parseModifierList(value, "in", CONTENT_SCOPES);
    if (!parsed || parsed.error) return parsed;
    const authorities = [...new Set(parsed.values.filter(item => ["ina", "cfr"].includes(item)).map(item => item === "ina" ? "statute" : "cfr"))];
    const authority = authorities.length === 1 && parsed.values.every(item => ["ina", "cfr"].includes(item)) ? authorities[0] : null;
    const rawLegalValues = parsed.rawValues.map(item => normalizedWord(item).replace(/[.\s]/g, "")).filter(item => ["ina", "usc", "statute", "statutes", "statutory", "cfr", "regulation", "regulations", "regulatory"].includes(item));
    const citationSystem = authorities.length === 1
      ? authorities[0] === "cfr" ? "cfr" : rawLegalValues.some(item => ["usc", "statute", "statutes", "statutory"].includes(item)) ? "usc" : "ina"
      : null;
    return {
      ...parsed,
      contentScopes: parsed.values,
      authorities,
      authority,
      citationSystem,
      rawValue: parsed.rawValues.join(",")
    };
  }

  function parseIsModifier(value) {
    return parseModifierList(value, "is", ARTIFACT_KINDS);
  }

  function parseHasModifier(value) {
    return parseModifierList(value, "has", ARTIFACT_KINDS);
  }

  function parseCommonModifier(value) {
    const match = String(value || "").match(/^common:(.*)$/i);
    if (!match) return null;
    const body = match[1];
    if (!body) return { error: issue("missing-common-level", "Choose a Common level after common:.") };
    if (body.includes(",")) {
      if (body.includes("=") || body.split(",").length !== 2) return { error: issue("invalid-common-pair", "Use common:STATUTE-LEVEL,CFR-LEVEL to set the two authorities separately.") };
      const [statuteLevel, cfrLevel] = body.split(",");
      if (!statuteLevel || !cfrLevel) return { error: issue("missing-common-level", "Choose both a statutory level and a CFR P-number after common:.") };
      return { authority: null, pairLevels: { statute: statuteLevel, cfr: cfrLevel }, raw: value };
    }
    const equals = body.indexOf("=");
    if (equals !== body.lastIndexOf("=")) return { error: issue("invalid-common-modifier", "A Common modifier may contain only one equals sign.") };
    if (equals < 0) return { authority: null, rawLevel: body, raw: value };
    const qualifier = body.slice(0, equals);
    const authority = normalizeAuthority(qualifier);
    if (!authority) return { error: issue("invalid-common-authority", `Unknown Common authority “${qualifier}”.`) };
    const rawLevel = body.slice(equals + 1);
    if (!rawLevel) return { error: issue("missing-common-level", "Choose a Common level after the equals sign.") };
    return { authority, rawLevel, raw: value, qualifier };
  }

  function resolveCommonModifiers(entries, authorities = COMMON_AUTHORITIES) {
    const activeAuthorities = normalizeAuthorities(authorities);
    const levels = Object.fromEntries(activeAuthorities.map(authority => [authority, "deepest"]));
    const assigned = new Set();
    const errors = [];
    const adjustments = [];
    let unqualified = null;

    const assignLevel = (authority, rawLevel) => {
      if (!activeAuthorities.includes(authority)) {
        errors.push(issue("common-authority-out-of-scope", `The ${authority === "statute" ? "INA/U.S.C." : "CFR"} Common level is outside this search scope.`));
        return false;
      }
      if (assigned.has(authority)) {
        errors.push(issue("duplicate-common-authority", `The ${authority === "statute" ? "INA/U.S.C." : "CFR"} Common level is specified more than once.`));
        return false;
      }
      const level = normalizeCommonLevel(rawLevel, authority);
      if (!level || !commonLevelsForAuthority(authority).includes(level)) {
        errors.push(issue("invalid-common-level", `“${rawLevel}” is not a valid ${authority === "statute" ? "statutory" : "CFR"} Common level.`));
        return false;
      }
      levels[authority] = level;
      assigned.add(authority);
      return true;
    };

    for (const entry of entries || []) {
      if (entry?.error) { errors.push(entry.error); continue; }
      if (entry?.pairLevels) {
        if (activeAuthorities.length !== 2) {
          errors.push(issue("common-pair-out-of-scope", "A comma-separated Common pair is available only when both statutes and CFR are searched."));
          continue;
        }
        assignLevel("statute", entry.pairLevels.statute);
        assignLevel("cfr", entry.pairLevels.cfr);
        continue;
      }
      if (!entry?.authority) {
        if (unqualified) errors.push(issue("duplicate-common-level", "Only one unqualified Common modifier may be used."));
        else unqualified = entry;
        continue;
      }
      assignLevel(entry.authority, entry.rawLevel);
    }

    if (unqualified) {
      const rawLevel = unqualified.rawLevel;
      const direct = activeAuthorities.length === 1
        ? { authority: activeAuthorities[0], level: normalizeCommonLevel(rawLevel, activeAuthorities[0]) }
        : /^p(?:aragraph(?:-?level)?-?)?[1-6]$/i.test(String(rawLevel).replace(/[\s_]+/g, "-"))
          ? { authority: "cfr", level: normalizeCommonLevel(rawLevel, "cfr") }
          : { authority: "statute", level: normalizeCommonLevel(rawLevel, "statute") };
      if (!direct.level || !commonLevelsForAuthority(direct.authority).includes(direct.level)) {
        errors.push(issue("invalid-common-level", `“${unqualified.rawLevel}” is not valid for this search scope.`));
      } else {
        if (assignLevel(direct.authority, rawLevel)) {
          const otherAuthority = direct.authority === "statute" ? "cfr" : "statute";
          if (activeAuthorities.includes(otherAuthority) && !assigned.has(otherAuthority)) {
            const mapped = mapCommonLevel(direct.level, direct.authority, otherAuthority);
            if (mapped.ok) {
              levels[otherAuthority] = mapped.level;
              assigned.add(otherAuthority);
              if (mapped.clamped) adjustments.push(mapped);
            }
          }
        }
      }
    }

    return {
      ok: !errors.length,
      status: errors.length ? "invalid" : "valid",
      present: Boolean((entries || []).length),
      authorities: activeAuthorities,
      levels,
      explicitlyAssigned: [...assigned],
      adjustments,
      errors
    };
  }

  function canonicalizeCommon(levels = {}, options = {}) {
    const inferredAuthorities = Object.keys(levels || {}).filter(authority => normalizeAuthority(authority));
    const authorities = normalizeAuthorities(options.authorities, inferredAuthorities.length ? inferredAuthorities : COMMON_AUTHORITIES);
    const normalized = Object.fromEntries(authorities.map(authority => {
      const level = normalizeCommonLevel(levels[authority] ?? "deepest", authority);
      return [authority, level && commonLevelsForAuthority(authority).includes(level) ? level : "deepest"];
    }));
    const includeDeepest = options.includeDeepest === true;
    const cfrSyntax = level => /^paragraph-([1-6])$/.test(level) ? `P${level.match(/[1-6]/)[0]}` : level;
    if (authorities.length === 1) {
      const level = normalized[authorities[0]];
      return level === "deepest" && !includeDeepest ? "" : `common:${authorities[0] === "cfr" ? cfrSyntax(level) : level}`;
    }
    if (authorities.length === 2) {
      if (!includeDeepest && authorities.every(authority => normalized[authority] === "deepest")) return "";
      const statuteLevel = normalized.statute || "deepest";
      const cfrLevel = normalized.cfr || "deepest";
      const analogous = mapCommonLevel(statuteLevel, "statute", "cfr");
      return analogous.ok && analogous.level === cfrLevel
        ? `common:${statuteLevel}`
        : `common:${statuteLevel},${cfrSyntax(cfrLevel)}`;
    }
    return "";
  }

  function initializeCommonLevels(currentLevels = {}, nextAuthorities = COMMON_AUTHORITIES, options = {}) {
    const authorities = normalizeAuthorities(nextAuthorities);
    const levels = {};
    const adjustments = [];
    for (const authority of authorities) {
      const level = normalizeCommonLevel(currentLevels[authority], authority);
      if (level && commonLevelsForAuthority(authority).includes(level)) levels[authority] = level;
    }
    const preferredSource = normalizeAuthority(options.sourceAuthority);
    for (const authority of authorities) {
      if (levels[authority]) continue;
      const candidates = [preferredSource, ...authorities].filter(candidate => candidate && candidate !== authority && levels[candidate]);
      const sourceAuthority = candidates[0] || null;
      const mapped = sourceAuthority ? mapCommonLevel(levels[sourceAuthority], sourceAuthority, authority) : null;
      levels[authority] = mapped?.ok ? mapped.level : "deepest";
      if (mapped?.clamped) adjustments.push(mapped);
    }
    return { ok: true, levels, authorities, adjustments };
  }

  function applyCommonSelection(currentLevels, authority, level, options = {}) {
    const selectedAuthority = normalizeAuthority(authority);
    const authorities = normalizeAuthorities(options.authorities);
    const initialized = initializeCommonLevels(currentLevels, authorities, { sourceAuthority: selectedAuthority });
    const selectedLevel = normalizeCommonLevel(level, selectedAuthority);
    if (!selectedAuthority || !authorities.includes(selectedAuthority) || !selectedLevel || !commonLevelsForAuthority(selectedAuthority).includes(selectedLevel)) {
      return { ok: false, levels: initialized.levels, authorities, synchronized: false, adjustments: [], errors: [issue("invalid-common-selection", "The selected Common level is not available in this search scope.")] };
    }
    const levels = { ...initialized.levels, [selectedAuthority]: selectedLevel };
    const adjustments = [...initialized.adjustments];
    let synchronized = false;
    const syncAcrossAuthorities = options.syncAcrossAuthorities ?? options.syncCfrFromStatute !== false;
    const otherAuthority = selectedAuthority === "statute" ? "cfr" : "statute";
    if (authorities.includes(otherAuthority) && syncAcrossAuthorities) {
      const mapped = mapCommonLevel(selectedLevel, selectedAuthority, otherAuthority);
      if (mapped.ok) {
        levels[otherAuthority] = mapped.level;
        synchronized = true;
        if (mapped.clamped) adjustments.push(mapped);
      }
    }
    return { ok: true, levels, authorities, synchronized, adjustments, errors: [] };
  }

  const QUERY_VERSION = 3;
  const PERSONAL_SCOPES = new Set(["notes", "annotations", "highlights", "highlights-exact"]);

  // Parenthesized units are indivisible; compact stretches may contain several
  // units. Keep source positions for editing an ambiguity without erasing units.
  function scanCitationPath(value) {
    const input = String(value || ""), segments = [];
    let cursor = 0;
    while (cursor < input.length) {
      if (/[\s.,]/.test(input[cursor]) || (input[cursor] === "-" && !segments.length)) { cursor++; continue; }
      const start = cursor;
      if (input[cursor] === "(") {
        const close = input.indexOf(")", cursor + 1);
        const end = close < 0 ? input.length : close + 1;
        const text = input.slice(cursor + 1, close < 0 ? end : close).trim();
        segments.push({ kind: "unit", text, start, end });
        if (/[()]/.test(text) || (text && !/^[a-z0-9]+(?:-[a-z0-9]+)*$/i.test(text))) return { status: "invalid", segments };
        if (close < 0) return { status: "incomplete", segments };
        if (!text) return { status: "invalid", segments };
        cursor = end;
      } else {
        const match = input.slice(cursor).match(/^[a-z0-9]+(?:-[a-z0-9]+)*/i);
        if (!match) return { status: "invalid", segments };
        cursor += match[0].length;
        segments.push({ kind: "compact", text: match[0], start, end: cursor });
      }
    }
    return { status: "complete", segments };
  }

  function matchCitationPath(syntax, candidate, options = {}) {
    if (syntax.status !== "complete") return null;
    const normalize = options.normalize || (value => String(value).replace(/[^a-z0-9-]/gi, "").toLowerCase());
    const parts = candidate.inputParts || candidate.path;
    const unitMatches = options.unitMatches || ((token, index) => normalize(token) === normalize(parts[index]));
    let cursor = 0;
    const segments = [];
    for (const segment of syntax.segments) {
      const from = cursor;
      if (segment.kind === "unit") {
        if (cursor >= parts.length || !unitMatches(segment.text, cursor)) return null;
        cursor++;
      } else {
        const target = normalize(segment.text);
        let matched = "";
        while (cursor < parts.length && matched.length < target.length) {
          matched += normalize(parts[cursor++]);
          if (!target.startsWith(matched)) return null;
        }
        if (!target || matched !== target) return null;
      }
      segments.push({ ...segment, from, to: cursor });
    }
    return cursor === parts.length ? { segments } : null;
  }

  function citationPathEdits(raw, syntax, candidate, divergentUnit, options = {}) {
    if (!syntax.segments.some(segment => segment.kind === "unit")) return null;
    const match = matchCitationPath(syntax, candidate, options);
    if (!match) return null;
    const edits = [];
    for (const segment of match.segments) {
      if (segment.kind === "unit" && segment.from >= divergentUnit) {
        const chosen = String(candidate.path[segment.from]);
        if (segment.text !== chosen) {
          const before = String(raw).slice(0, segment.start).replace(options.compactHyphens ? /[^A-Za-z0-9-]/g : /[^A-Za-z0-9]/g, "").length;
          edits.push({ start: before, end: before + segment.text.length, text: chosen });
        }
        continue;
      }
      if (segment.kind !== "compact" || segment.to <= divergentUnit) continue;
      const unchanged = candidate.inputParts.slice(segment.from, Math.max(segment.from, divergentUnit)).join("").length;
      const before = String(raw).slice(0, segment.start).replace(options.compactHyphens ? /[^A-Za-z0-9-]/g : /[^A-Za-z0-9]/g, "").length;
      edits.push({ start: before + unchanged, end: before + segment.text.length, text: candidate.path.slice(Math.max(segment.from, divergentUnit), segment.to).join("") });
    }
    return edits;
  }

  function readCitationLocator(input, start = 0, options = {}) {
    const source = String(input || ""), tail = source.slice(start);
    const authority = tail.match(/^(?:(?:\d+\s*)?c\.?\s*f\.?\s*r\.?|(?:\d+\s*)?u\.?\s*s\.?\s*c\.?|i\.?\s*n\.?\s*a\.?|statutes?)(?=\s|\d|§|$|,|\))/i);
    let cursor = start + (authority?.[0].length || 0), status = "complete";
    const named = /^(?:title|tit\.?|chapter|ch\.?|subchapter|subchap\.?|subch\.?|part|pt\.?|subpart|subpt\.?)\s*(?:\d+[a-z0-9]*|[ivxlcdm]+|[a-z])(?:[-.][a-z0-9]+)*(?![a-z0-9:])/i;
    const head = source.slice(cursor).match(/^\s*(?:§+\s*)?(?:\d+[a-z0-9]*(?:\.[a-z0-9]+)?|[IVX]+)(?![a-z0-9:])/i);
    const namedHead = source.slice(cursor).trimStart().match(named);
    if (namedHead) cursor += source.slice(cursor).length - source.slice(cursor).trimStart().length + namedHead[0].length;
    else if (head) cursor += head[0].length;
    else if (!(options.relative && source[cursor] === "(")) {
      if (!authority) return null;
      if (options.whole && source.slice(cursor).trim()) return {value:source.slice(start).trim(),end:source.length,status:"invalid"};
      return { value: source.slice(start, cursor).trim(), end: cursor, status };
    }
    while (cursor < source.length) {
      const namedTail = source.slice(cursor).match(/^\s+(?:title|tit\.?|chapter|ch\.?|subchapter|subchap\.?|subch\.?|part|pt\.?|subpart|subpt\.?)\s*(?:\d+[a-z0-9]*|[ivxlcdm]+|[a-z])(?:[-.][a-z0-9]+)*(?![a-z0-9:])/i);
      if (namedTail) { cursor += namedTail[0].length; continue; }
      const spaces = source.slice(cursor).match(/^\s+(?=\()/);
      if (spaces) {
        const opening = cursor + spaces[0].length, close = source.indexOf(")", opening + 1);
        if (close >= 0 && !/^[a-z0-9]+(?:-[a-z0-9]+)*$/i.test(source.slice(opening + 1, close).trim())) break;
        cursor = opening;
      }
      if (source[cursor] === "(") {
        const close = source.indexOf(")", cursor + 1);
        if (close < 0) { cursor = source.length; status = "incomplete"; break; }
        if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/i.test(source.slice(cursor + 1, close).trim())) status = "invalid";
        cursor = close + 1;
      } else {
        const compact = source.slice(cursor).match(/^[a-z0-9]+/i);
        if (!compact) break;
        cursor += compact[0].length;
      }
    }
    if (options.allowRange !== false) {
      const separator = source.slice(cursor).match(/^\s*[-–—]\s*/);
      if (separator && !/^\s+-[a-z]/i.test(source.slice(cursor))) {
        const endpointStart = cursor + separator[0].length;
        const endpoint = readCitationLocator(source, endpointStart, { relative: true, allowRange: false });
        cursor = endpoint?.end || endpointStart;
        status = status === "invalid" ? status : endpoint?.status || "incomplete";
      }
    }
    // Attached punctuation is part of a malformed locator, never a new text term.
    if (cursor < source.length && !/[\s,)]/.test(source[cursor])) {
      while (cursor < source.length && !/[\s,)]/.test(source[cursor])) cursor++;
      status = "invalid";
    }
    if (options.whole && source.slice(cursor).trim()) { cursor = source.length; status = "invalid"; }
    return { value: source.slice(start, cursor).trim(), end: cursor, status };
  }

  // Read citation syntax before the text lexer interprets its parentheses as OR groups.
  // Corpus validation is deliberately separate: incomplete/unknown citations never become words.
  function readScopeValue(input, start) {
    const tail = input.slice(start);
    const quoted = tail.match(/^"((?:\\.|[^"\\])*)"/);
    if (quoted) return { value: quoted[1].replace(/\\(.)/g, "$1"), end: start + quoted[0].length };
    if (tail.startsWith('"')) return {value:tail.slice(1),end:input.length,status:"incomplete"};
    const content = tail.match(/^(law|notes|annotations|highlights-exact|highlights)(?=$|[\s,)])/i);
    if (content) return { value: content[1].toLowerCase(), end: start + content[0].length };
    const catalogTag = tail.match(/^(ptar|refs|cited):/i);
    if (catalogTag) {
      const tagStart = start + catalogTag[0].length;
      const innerAuth = input.slice(tagStart).match(/^(?:ina|(?:\d+[a-z]?\s*)?u\.?\s*s\.?\s*c\.?|statutes?|(?:\d+\s*)?c\.?\s*f\.?\s*r\.?|regulations?)(?=$|[\s,)])/i);
      if (innerAuth) return { value: input.slice(start, tagStart + innerAuth[0].length), end: tagStart + innerAuth[0].length, status: "complete", catalogTag: true };
      const innerLoc = readCitationLocator(input, tagStart);
      if (innerLoc) return { value: input.slice(start, innerLoc.end), end: innerLoc.end, status: innerLoc.status, catalogTag: true };
      return { value: catalogTag[0], end: tagStart, status: "incomplete", catalogTag: true };
    }
    const locator = readCitationLocator(input, start);
    if (locator) return locator;
    const word = tail.match(/^[^\s,)]+/);
    return { value: word?.[0] || "", end: start + (word?.[0].length || 0) };
  }

  function extractQueryScopes(value) {
    const input = String(value || ""), groups = [], cites = [], errors = [], spans = [];
    let text = "", cursor = 0, depth = 0;
    while (cursor < input.length) {
      const ch = input[cursor];
      if (ch === "\\") { text += input.slice(cursor, cursor + 2); cursor += 2; continue; }
      if (ch === '"') {
        let end = cursor + 1;
        while (end < input.length) { if (input[end] === "\\") end += 2; else if (input[end++] === '"') break; }
        text += input.slice(cursor, end); cursor = end; continue;
      }
      if (ch === "(") depth++;
      if (ch === ")") depth--;
      const tag = (cursor === 0 || /[\s(-]/.test(input[cursor - 1])) && input.slice(cursor).match(/^(in|cites|is):\s*/i);
      if (!tag) { text += ch; cursor++; continue; }
      const start = cursor, name = tag[1].toLowerCase();
      if (name === "is") errors.push(issue("retired-is-modifier", "Use in:notes or in:highlights-exact instead of is:.", start));
      cursor += tag[0].length;
      const values = [];
      while (true) {
        const read = readScopeValue(input, cursor);
        if (!read.value) { errors.push(issue("missing-scope-value", `Enter a value after ${name}:`, cursor)); break; }
        values.push(read.value); cursor = read.end;
        if (input[cursor] !== "," || /\s/.test(input[cursor + 1] || "")) break;
        cursor++;
      }
      if (name === "cites") cites.push(values);
      else if (name === "in") groups.push(values);
      spans.push({ start, end: cursor, name, values });
      text += " ";
    }
    return { text: text.trim(), groups, cites, errors, spans };
  }

  function scopeBranches(groups) {
    let combinations = [[]];
    for (const group of groups) {
      combinations = combinations.flatMap(previous => group.map(value => [...previous, value]));
      if (combinations.length > 128) throw new SyntaxError("Use at most 128 scope alternatives.");
    }
    return combinations.map(values => {
      const contents = [...new Set(values.filter(value => PERSONAL_SCOPES.has(value.toLowerCase())).map(value => value.toLowerCase()))];
      const locations = values.filter(value => !PERSONAL_SCOPES.has(value.toLowerCase()));
      const modes = contents.filter(value => value.startsWith("highlights"));
      const kinds = contents.filter(value => !value.startsWith("highlights"));
      if (kinds.length > 1 || (kinds.length && modes.length)) throw new SyntaxError("These content scopes do not intersect. Use a comma list for alternatives.");
      return { kind: kinds[0] || "law", locations, highlightMode: modes.includes("highlights-exact") ? "exact" : modes.length ? "presence" : null };
    });
  }

  // The tree is the authoritative query representation. Compatibility fields below
  // describe only top-level constraints; nested alternatives are never multiplied.
  function parseCommand(value, options = {}) {
    const input = String(value || ""), tokens = [], errors = [], commonEntries = [], scopeSpans = [];
    let cursor = 0, forcedSearch = false, incomplete = false;
    const fail = (code, message, index, partial = false) => { errors.push(issue(code, message, index)); incomplete ||= partial; };
    while (cursor < input.length) {
      if (/\s/.test(input[cursor])) { cursor++; continue; }
      const start = cursor, ch = input[cursor];
      if (ch === '(' || ch === ')' || ch === '-') { tokens.push({type: ch === '(' ? 'open' : ch === ')' ? 'close' : 'not', start, end: ++cursor}); continue; }
      const tag = input.slice(cursor).match(/^(in|cites|is|has|common|word|time):\s*/i);
      if (tag) {
        const name = tag[1].toLowerCase(); cursor += tag[0].length; forcedSearch = true;
        if (name === 'word') { tokens.push({type:'word-mode',start,end:cursor}); continue; }
        if (name === 'time') {
          const leaves = [];
          do {
            const read = timeRuntime ? timeRuntime.readTimeOperand(input, cursor) : { value: input.slice(cursor).match(/^[^\s,()]+/)?.[0] || '', end: cursor + (input.slice(cursor).match(/^[^\s,()]+/)?.[0].length || 0) };
            if (!read.value && !read.quoted) { fail('missing-time-value', 'Enter a time period or year after time:.', cursor, true); break; }
            cursor = read.end;
            if (read.quoted && read.status === 'incomplete') {
              fail('open-quote', 'The quoted phrase is not finished.', start, true);
              leaves.push({ type: 'time', value: read.value, quoted: true });
              break;
            }
            const parsed = read.parsed || (timeRuntime ? timeRuntime.parseSingleTimeQuery(read.value) : { ok: false, status: 'invalid', message: 'Time search runtime is unavailable.' });
            if (!parsed.ok) {
              fail(parsed.status === 'incomplete' ? 'incomplete-time-modifier' : 'invalid-time-modifier', parsed.message, start, parsed.status === 'incomplete');
              leaves.push({ type: 'time', value: read.value, ...(read.quoted ? { quoted: true } : {}) });
            } else {
              leaves.push({ type: 'time', value: read.value, ...(read.quoted ? { quoted: true } : {}), spec: parsed.spec, canonical: parsed.spec.canonical });
            }
            if (input[cursor] !== ',' || /\s/.test(input[cursor + 1] || '')) break;
            cursor++;
          } while (cursor <= input.length);
          if (leaves.length) {
            const node = leaves.length === 1 ? leaves[0] : { type: 'or', children: leaves, commaList: 'time' };
            tokens.push({ type: 'node', node, start, end: cursor });
          }
          continue;
        }
        if (name === 'in' || name === 'cites' || name === 'is') {
          const values = [], leaves = [];
          do {
            const read = readScopeValue(input, cursor);
            if (!read.value) { fail('missing-scope-value', `Enter a value after ${name}:`, cursor, true); break; }
            values.push(read.value); cursor = read.end;
            if (read.status === 'invalid') fail('invalid-citation', 'The citation operand is malformed.', start);
            if (read.status === 'incomplete') fail('incomplete-citation', 'Finish the citation operand.', start, true);
            const personal = PERSONAL_SCOPES.has(read.value.toLowerCase()) || read.value.toLowerCase() === 'law';
            const authorityOnly = normalizeAuthority(read.value);
            const isCatalogTag = /^(?:ptar|refs|cited):/i.test(read.value);
            const syntax = personal || authorityOnly || isCatalogTag ? null : readCitationLocator(read.value, 0, {whole:true});
            if (!personal && !authorityOnly && !isCatalogTag && !syntax) fail('invalid-in-modifier', `“${read.value}” is not a legal citation or supported scope.`, start);
            else if (syntax?.status === 'invalid' && read.status !== 'invalid') fail('invalid-citation','The citation operand is malformed.',start);
            else if (syntax?.status === 'incomplete' && read.status !== 'incomplete') fail('incomplete-citation','Finish the citation operand.',start,true);
            const leaf = {type:name, value:read.value,...(authorityOnly ? {authority:authorityOnly} : {})};
            if (!personal && typeof options.citationResolver === 'function') {
              try {
                leaf.resolution = options.citationResolver(read.value);
                if (leaf.resolution?.ok === false || leaf.resolution?.valid === false || ['invalid','incomplete'].includes(leaf.resolution?.status)) fail('invalid-citation', leaf.resolution?.error || 'The citation operand is not available.', start, leaf.resolution?.status === 'incomplete');
              } catch (error) { fail('invalid-citation', String(error.message || error), start); }
            }
            leaves.push(leaf);
            if (input[cursor] !== ',' || /\s/.test(input[cursor + 1] || '')) break;
            cursor++;
          } while (cursor <= input.length);
          if (name === 'is') fail('retired-is-modifier', 'Use in:notes or in:highlights-exact instead of is:.', start);
          scopeSpans.push({start,end:cursor,name,values});
          if (leaves.length) tokens.push({type:'node',node:combine('or',leaves),start,end:cursor});
          continue;
        }
        const operand = input.slice(cursor).match(/^[^\s()]+/)?.[0] || '';
        cursor += operand.length;
        if (name === 'common') {
          commonEntries.push(parseCommonModifier(`common:${operand}`));
          tokens.push({type:'common',start,end:cursor});
        } else {
          const parsed = parseHasModifier(`has:${operand}`);
          if (parsed.error) errors.push(parsed.error);
          else tokens.push({type:'node',node:{type:'has',kinds:parsed.values},start,end:cursor});
        }
        continue;
      }
      if (ch === ',') { fail('multiple-commands', 'Use the workspace parser for comma-separated commands.', cursor++); continue; }
      let text = '', escaped = false, kind = ch === '"' ? 'phrase' : 'word';
      if (kind === 'phrase') {
        forcedSearch = true; cursor++;
        while (cursor < input.length && input[cursor] !== '"') {
          if (input[cursor] === '\\') { escaped = true; cursor++; if (cursor >= input.length) break; }
          text += input[cursor++];
        }
        if (input[cursor] !== '"') fail('open-quote', 'The quoted phrase is not finished.', start, true);
        else cursor++;
      } else {
        while (cursor < input.length && !/[\s(),"]/.test(input[cursor])) {
          if (input[cursor] === '\\') { escaped = true; cursor++; if (cursor >= input.length) { fail('dangling-escape', 'Finish the escaped character.', cursor - 1, true); break; } }
          text += input[cursor++];
        }
      }
      if (!text) fail('empty-term', 'An empty quoted phrase cannot be searched.', start);
      else tokens.push(!escaped && kind === 'word' && /^or$/i.test(text) ? {type:'or',start,end:cursor} : {type:'node',escaped,node:{type:'atom',kind,value:text,raw:input.slice(start,cursor),mode:'substring'},start,end:cursor});
    }
    if (timeRuntime?.matchImplicitTimeAt) {
      let idx = 0;
      while (idx < tokens.length) {
        if (tokens[idx].type === 'word-mode') {
          idx += 1;
          while (idx < tokens.length && tokens[idx].type === 'not') idx += 1;
          if (tokens[idx]?.type === 'open') {
            let depth = 1;
            idx += 1;
            while (idx < tokens.length && depth > 0) {
              if (tokens[idx].type === 'open') depth += 1;
              else if (tokens[idx].type === 'close') depth -= 1;
              idx += 1;
            }
            continue;
          }
          idx += 1;
          continue;
        }
        const implicit = timeRuntime.matchImplicitTimeAt(tokens, idx);
        if (implicit) {
          forcedSearch = true;
          tokens.splice(idx, implicit.consumed, {
            type: 'node',
            node: { type: 'time', implicit: true, value: implicit.value, spec: implicit.spec, canonical: implicit.spec.canonical },
            start: implicit.start,
            end: implicit.end
          });
        }
        idx += 1;
      }
    }
    function combine(type, children) { return children.length === 1 ? children[0] : {type,children}; }
    let position = 0;
    function primary(mode = 'substring') {
      const token = tokens[position++];
      if (!token) { fail('missing-expression', 'Finish the expression.', input.length, true); return null; }
      if (token.type === 'not') { const child = primary(mode); return child?.type === 'not' ? child.child : child && {type:'not',child}; }
      if (token.type === 'word-mode') return primary('word');
      if (token.type === 'open') {
        const opening = position - 1;
        const child = sequence('or',mode);
        const closing = tokens[position];
        if (closing?.type !== 'close') { fail('open-parenthesis', 'The parenthesized expression is not finished.', token.start,true); return child; }
        position++;
        // Exactly two immediately adjacent enclosing pairs must span the same group.
        const innerOpen = tokens[opening + 1], innerClose = tokens[position - 2];
        if (innerOpen?.type === 'open' && innerOpen.start === token.end && innerClose?.type === 'close' && innerClose.end === closing.start && matchingClose.get(opening + 1) === position - 2) {
          return {type:'one',children:child?.type === 'or' ? child.children : child ? [child] : []};
        }
        return child;
      }
      if (token.type === 'node') {
        if (mode === 'word' && token.node.type !== 'atom') { fail('invalid-word-expression','word: applies to text terms.',token.start); return token.node; }
        return token.node.type === 'atom' ? {...token.node,mode} : token.node;
      }
      fail(token.type === 'or' ? 'misplaced-or' : 'missing-expression', 'Expected a search expression.', token.start);
      return null;
    }
    function sequence(type, mode) {
      const children = [];
      while (position < tokens.length && tokens[position].type !== 'close') {
        if (tokens[position].type === 'common') { if (type !== 'and') fail('modifier-inside-group','Put common: outside alternative groups.',tokens[position].start); position++; continue; }
        let child = primary(mode);
        const alternatives = child ? [child] : [];
        while (tokens[position]?.type === 'or') {
          const operator = tokens[position++];
          if (!tokens[position] || tokens[position].type === 'close') { fail('misplaced-or','OR must be followed by another expression.',operator.start); break; }
          child = primary(mode); if (child) alternatives.push(child);
        }
        if (alternatives.length) {
          if (type === 'or') children.push(...alternatives);
          else children.push(combine('or',alternatives));
        }
      }
      if (!children.length && type === 'or') fail('empty-group','A parenthesized expression cannot be empty.',tokens[position]?.start);
      return combine(type,children);
    }
    const matchingClose = new Map(), stack = [];
    tokens.forEach((token,index) => { if (token.type === 'open') stack.push(index); if (token.type === 'close' && stack.length) matchingClose.set(stack.pop(),index); });
    const expression = sequence('and','substring');
    if (position < tokens.length) fail('unmatched-close-parenthesis','A closing parenthesis has no opening parenthesis.',tokens[position].start);
    const roots = expression.type === 'and' ? expression.children : [expression];
    const groupValues = (node,type) => node.type === type ? [node.value] : node.type === 'or' && node.children.every(child => child.type === type) ? node.children.map(child => child.value) : null;
    const scopeGroups = roots.map(node => groupValues(node,'in')).filter(Boolean);
    const citationGroups = roots.map(node => groupValues(node,'cites')).filter(Boolean);
    const has = roots.filter(node => node.type === 'has').map(node => ({kinds:node.kinds}));
    const clauses = roots.flatMap(node => {
      const alternatives = node.type === 'atom' ? [node] : node.type === 'or' && node.children.every(child => child.type === 'atom') ? node.children : null;
      return alternatives ? [{type:'clause',operator:node.type === 'or' ? 'OR' : 'ATOM',alternatives:alternatives.map(({mode,...atom}) => mode === 'substring' ? atom : {...atom,mode})}] : [];
    });
    let branches;
    // Legacy branch metadata is bounded and is never used to evaluate the tree.
    const locations = scopeGroups.filter(group => group.length === 1 && !PERSONAL_SCOPES.has(group[0].toLowerCase())).flat();
    const contents = [...new Set(scopeGroups.flat().filter(item => PERSONAL_SCOPES.has(item.toLowerCase())).map(item => item.toLowerCase()))];
    branches = scopeGroups.length ? (contents.length ? contents : ['law']).map(kind => ({kind:kind.startsWith('highlights') ? 'law' : kind,locations,highlightMode:kind === 'highlights-exact' ? 'exact' : kind === 'highlights' ? 'presence' : null})) : [{kind:'law',locations:[],highlightMode:null},{kind:'notes',locations:[],highlightMode:null}];
    if (scopeGroups.some(group => group.some(item => PERSONAL_SCOPES.has(item.toLowerCase())) && group.some(item => !PERSONAL_SCOPES.has(item.toLowerCase()))) && !branches.some(branch => branch.kind === 'law')) branches.unshift({kind:'law',locations,highlightMode:null});
    const inferAuthority = location => normalizeAuthority(location) || (/c\.?\s*f\.?\s*r/i.test(location) || /^\d+\./.test(location) ? 'cfr' : 'statute');
    const legalValues = scopeGroups.flat().filter(item => !PERSONAL_SCOPES.has(item.toLowerCase()) && item.toLowerCase() !== 'law');
    const authorities = legalValues.length ? [...new Set(legalValues.map(inferAuthority))] : normalizeAuthorities(options.authorities);
    const common = resolveCommonModifiers(commonEntries,authorities);
    errors.push(...common.errors);
    if (has.length && scopeGroups.length && branches.some(branch => branch.kind !== 'law')) fail('has-artifact-scope','has: filters legal text.',0);
    if (has.length) branches = branches.filter(branch => branch.kind === 'law');
    if (common.present && scopeGroups.length && !branches.some(branch => branch.kind === 'law')) fail('common-without-legal-scope','common: applies to legal text only.',0);
    const simpleScope = scopeGroups.length === 1 ? parseInModifier(`in:${scopeGroups[0].join(',')}`) : null;
    const scope = scopeGroups.length ? simpleScope && !simpleScope.error ? simpleScope : {contentScopes:[...new Set(branches.flatMap(branch => branch.kind === 'law' ? legalValues.map(inferAuthority).map(a => a === 'statute' ? 'ina' : 'cfr') : [branch.kind]))],authorities,authority:authorities.length === 1 ? authorities[0] : null} : null;
    const status = incomplete ? 'incomplete' : errors.length ? 'invalid' : 'valid';
    return {type:'search',input,status,ok:status === 'valid',queryVersion:QUERY_VERSION,expression,scope,scopeGroups,citationGroups,branches,scopeSpans,has,common,clauses,listing:null,forcedSearch,errors};
  }

  function migrateQuery(value, version = 1) {
    if (Number(version) >= QUERY_VERSION) return String(value || "");
    const replacements = extractQueryScopes(value).spans.filter(span => Number(version) < 2 && (span.name === "is" || (span.name === "in" && span.values.some(v => /^highlights$/i.test(v))))).map(span => ({
      start: span.start, end: span.end,
      value: `in:${span.values.map(v => /^highlights$/i.test(v) ? "highlights-exact" : v).join(",")}`
    }));
    let result = String(value || "");
    for (const item of replacements.reverse()) result = result.slice(0, item.start) + item.value + result.slice(item.end);
    // These prefixes were ordinary text in older saved queries.
    const operandSpans = extractQueryScopes(result).spans;
    const literals = lexCommand(result).tokens.filter(token => !operandSpans.some(span => token.start >= span.start && token.start < span.end) && token.type === 'atom' && token.kind === 'word' && !token.escaped && /^(?:-|word:)/i.test(token.value));
    for (const token of literals.reverse()) result = result.slice(0, token.start) + "\\" + result.slice(token.start);
    return result;
  }
  function escapePhrase(value) {
    return `"${String(value || "").replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  }

  function serializeAtom(atom) {
    if (atom?.kind === "phrase") return escapePhrase(atom.value);
    const value = String(atom?.value || "");
    if (/^(?:or)$/i.test(value) || /^(?:in|is|cites|has|common|word|time):/i.test(value)) return `\\${value}`;
    return value.replace(/([\\\s(),"])/g, "\\$1").replace(/^-/g, "\\-");
  }

  function serializeExpression(node, root = false) {
    if (!node) return '';
    if (node.type === 'atom') return `${node.mode === 'word' ? 'word:' : ''}${serializeAtom(node)}`;
    if (node.type === 'time') return node.implicit ? String(node.value || '') : `time:${node.quoted ? escapePhrase(node.value) : node.value}`;
    if (node.type === 'or' && node.commaList === 'time' && (node.children || []).every(child => child.type === 'time' && !child.implicit)) {
      return `time:${node.children.map(child => child.quoted ? escapePhrase(child.value) : child.value).join(',')}`;
    }
    if (node.type === 'in' || node.type === 'cites') return `${node.type}:${node.value}`;
    if (node.type === 'has') return `has:${node.kinds.join(',')}`;
    if (node.type === 'not') return `-${serializeExpression(node.child)}`;
    const children = node.children || [];
    if (node.type === 'and') return children.map(child => serializeExpression(child)).join(' ');
    // Keep nested OR pairs separated so they cannot become exactly-one syntax.
    const body = children.map(child => serializeExpression(child)).join(' ');
    if (node.type === 'one') return `((${body.startsWith('(') && body.endsWith(')') ? ' ' + body + ' ' : body}))`;
    return `(${body.startsWith('(') && body.endsWith(')') ? ' ' + body + ' ' : body})`;
  }

  function serializeCommand(ast, options = {}) {
    if (!ast || ast.type !== 'search' || ast.status !== 'valid') return '';
    const commonText = canonicalizeCommon(ast.common?.levels, {authorities:ast.common?.authorities || options.authorities,includeDeepest:options.includeDeepestCommon === true});
    if (ast.expression) {
      const roots = ast.expression.type === 'and' ? ast.expression.children : [ast.expression];
      // Preserve the familiar scope/common/text order for simple searches.
      const scope = roots.filter(node => node.type === 'in' || (node.type === 'or' && node.children.every(child => child.type === 'in')));
      const serialize = node => node.type === 'or' && node.children.every(child => child.type === 'in') ? `in:${node.children.map(child => child.value).join(',')}` : serializeExpression(node);
      return [...scope.map(serialize),commonText,...roots.filter(node => !scope.includes(node)).map(serialize)].filter(Boolean).join(' ');
    }
    const scopes = (ast.scope?.contentScopes || []).map(value => value === 'ina' ? 'INA' : value === 'cfr' ? 'CFR' : value);
    return [scopes.length ? `in:${scopes.join(',')}` : '',commonText,...(ast.has || []).map(item => `has:${item.kinds.join(',')}`),...(ast.clauses || []).map(clause => clause.alternatives.length > 1 ? `(${clause.alternatives.map(serializeAtom).join(' ')})` : serializeAtom(clause.alternatives[0]))].filter(Boolean).join(' ');
  }

  function canonicalizeCommand(value, options = {}) {
    const parsed = parseCommand(value, options);
    return { ...parsed, canonical: parsed.ok ? serializeCommand(parsed, options) : "" };
  }

  function classifyCitationResult(value) {
    if (value === true) return "valid";
    if (value === false || value == null) return "invalid";
    if (typeof value === "string") {
      const result = normalizedWord(value);
      if (["valid", "navigation", "exact"].includes(result)) return "valid";
      if (["prefix", "navigation-prefix", "incomplete", "recognized"].includes(result)) return "prefix";
      return "invalid";
    }
    if (typeof value === "object") {
      if (value.valid === true || value.mode === "navigation" || value.status === "valid") return "valid";
      if (value.prefix === true || value.canContinue === true || value.recognized === true || value.status === "prefix" || value.status === "incomplete") return "prefix";
    }
    return "invalid";
  }

  function hasForcedSearchToken(lexed) {
    let depth = 0;
    const rawTokens = lexed?.tokens || [];
    for (let index = 0; index < rawTokens.length; index += 1) {
      const token = rawTokens[index];
      if (token.type === "open") { depth += 1; continue; }
      if (token.type === "close") { depth = Math.max(0, depth - 1); continue; }
      if (token.type !== "atom" || token.kind !== "word" || token.escaped || depth > 0) continue;
      const value = normalizedWord(token.value);
      if (/^-|^(?:in|is|cites|has|common|word|time):/.test(value) || value === "or") return true;
    }
    if (timeRuntime?.matchImplicitTimeAt && rawTokens.length) {
      const wrapped = rawTokens.map(token => token.type === "atom"
        ? { type: "node", escaped: token.escaped, node: token, start: token.start, end: token.end }
        : token);
      for (let index = 0; index < wrapped.length; index += 1) {
        if (timeRuntime.matchImplicitTimeAt(wrapped, index)) return true;
      }
    }
    return false;
  }

  function classifySingleInput(value, options = {}) {
    const input = String(value || "");
    if (!input.trim()) return { type: "classification", input, mode: "empty", status: "valid", ok: true, ast: null, errors: [] };
    const lexed = lexCommand(input);
    const forcedSearch = lexed.hadQuote || hasForcedSearchToken(lexed);
    // citationClassifier may return a boolean, valid/prefix/invalid string, or
    // an object carrying valid, prefix, canContinue, recognized, mode, or status.
    if (!forcedSearch && typeof options.citationClassifier === "function") {
      try {
        const citationStatus = classifyCitationResult(options.citationClassifier(input));
        if (citationStatus === "valid") return { type: "classification", input, mode: "navigation", status: "valid", ok: true, ast: null, errors: [] };
        if (citationStatus === "prefix") return { type: "classification", input, mode: "navigation-prefix", status: "incomplete", ok: true, ast: null, errors: [] };
      } catch (error) {
        return { type: "classification", input, mode: "invalid", status: "invalid", ok: false, ast: null, errors: [issue("citation-classifier-error", String(error?.message || error))] };
      }
    }
    const ast = parseCommand(input, options);
    return {
      type: "classification",
      input,
      mode: ast.status === "invalid" ? "invalid" : "search",
      status: ast.status,
      ok: ast.status !== "invalid",
      ast,
      errors: ast.errors
    };
  }

  function parseWorkspaceCommands(value, options = {}) {
    const input = String(value || "");
    const split = splitTopLevelCommands(input, { allowMultiple: options.allowMultiple !== false });
    if (split.status !== "valid") return { type: "workspace", input, status: split.status, ok: false, segments: split.segments, commands: [], errors: split.errors };
    const commands = split.segments.map(segment => ({ segment, classification: classifySingleInput(segment.text, options) }));
    const invalid = commands.find(command => command.classification.status === "invalid");
    const incomplete = commands.find(command => command.classification.status === "incomplete");
    const status = invalid ? "invalid" : incomplete ? "incomplete" : "valid";
    return { type: "workspace", input, status, ok: status === "valid", segments: split.segments, commands, errors: commands.flatMap(command => command.classification.errors || []) };
  }

  function parseChildCommand(value, options = {}) {
    const split = splitTopLevelCommands(value, { allowMultiple: false });
    if (split.hasTopLevelComma) return { type: "classification", input: String(value || ""), mode: "invalid", status: "invalid", ok: false, ast: null, errors: split.errors };
    return classifySingleInput(split.segments[0]?.text ?? String(value || ""), options);
  }

  function classifyInput(value, options = {}) {
    const split = splitTopLevelCommands(value, { allowMultiple: options.child !== true });
    if (options.child === true) return parseChildCommand(value, options);
    if (split.hasTopLevelComma) return parseWorkspaceCommands(value, options);
    if (split.status !== "valid") {
      const single = classifySingleInput(value, options);
      return single.status === "valid" && split.status === "incomplete" ? { ...single, status: "incomplete" } : single;
    }
    return classifySingleInput(split.segments[0]?.text || "", options);
  }

  return Object.freeze({
    QUERY_VERSION,
    extractQueryScopes,
    migrateQuery,
    scopeBranches,
    STATUTE_COMMON_LEVELS,
    CFR_COMMON_LEVELS,
    COMMON_AUTHORITIES,
    CONTENT_SCOPES,
    ARTIFACT_KINDS,
    normalizeAuthority,
    normalizeAuthorities,
    normalizeCommonLevel,
    commonLevelsForAuthority,
    commonDepth,
    commonLevelAtDepth,
    mapCommonLevel,
    scanCitationPath,
    matchCitationPath,
    citationPathEdits,
    readCitationLocator,
    scanCommandSegments,
    splitTopLevelCommands,
    lexCommand,
    parseInModifier,
    parseIsModifier,
    parseHasModifier,
    parseCommonModifier,
    resolveCommonModifiers,
    canonicalizeCommon,
    initializeCommonLevels,
    applyCommonSelection,
    parseCommand,
    serializeCommand,
    canonicalizeCommand,
    classifyCitationResult,
    classifyInput,
    parseWorkspaceCommands,
    parseChildCommand
  });
});
