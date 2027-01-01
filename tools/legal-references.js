(function (root, factory) {
  const nodeRuntime = typeof module === "object" && module.exports;
  const embeddedReferences = nodeRuntime ? require("./embedded-references") : root?.INASearchEmbeddedReferences;
  const statuteRunIns = nodeRuntime ? require("./statute-run-ins") : null;
  const textSha256 = nodeRuntime
    ? value => require("crypto").createHash("sha256").update(String(value || ""), "utf8").digest("hex")
    : null;
  const api = factory(embeddedReferences, textSha256, statuteRunIns);
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.INASearchLegalReferences = Object.freeze(api);
})(typeof globalThis !== "undefined" ? globalThis : this, function (EmbeddedReferences, textSha256, StatuteRunIns) {
"use strict";

// These former sections have no individual current House route. Their exact
// repeal histories are published on the indicated grouped section pages.
const HOUSE_REPEAL_HISTORY_ROUTES = Object.freeze(Object.fromEntries(
  Object.entries({
    "1": "9 10",
    "132": "133 134 135 136 137 137-1 137-2 137-3 137-9",
    "137b": "138 139 140 141 142 143 144 145",
    "201": "202 203",
    "204c": "204d 205 206 207 208 209 210 211 212 212a 212b 212c 213 213a 214 215 216 217 218",
    "221": "222 223 224 225 226 226a",
    "229": "230",
    "331": "332 333 334 335 336 337 338",
    "351": "354 355 356 356a 359 360 361 362 363 366 366a 367 368b 370 371 372 372a 373 374 375 375a 376 377 377a 377b 377c 378 379 380 380a 380b 381 382 383 384 385 386 387 388 389 389a 392a 398a 399 399a 399e 399f 402a 405 408 409",
    "451": "452 453 454 455 456 457 458 459",
    "701": "702 703 704 705 706 707 708 709 710 711 712 713 714 715 716 717 720a 721 721a 722 723 723a 724",
    "725": "726",
    "728": "729 730 731 732 732a 733 734 735 736 737 738 739 740 741 742",
    "801": "802 803 804 805 806 807 808 809",
    "901": "902",
    "904": "905 906",
    "1001": "1002 1003 1004 1005",
    "1484": "1485"
  }).flatMap(([group, sections]) => sections.split(" ").map(section => [`8:${section}`, group]))
));

// GovInfo's slip-law collection begins with the 104th Congress. Older
// identities retain a labeled official search unless an archive is verified.
function normalizeOfficialDestination(reference) {
  if (reference?.resolution === "unresolved") return reference;
  if (!reference.historicalOfficialUrl && (!reference.targetEdition || reference.targetEdition === "prelim") &&
      /^https:\/\/uscode\.house\.gov\/view\.xhtml\?/.test(reference.officialUrl || "")) {
    try {
      const req = reference.officialUrl.match(/[?&]req=([^&#]+)/)?.[1];
      const granule = decodeURIComponent(req || "").match(/^granuleid:USC-prelim-title(\d+)-section([^\s/]+)$/);
      if (granule) reference = { ...reference, officialUrl: houseSectionUrl(granule[1], granule[2]) + (reference.officialUrl.match(/#.*$/)?.[0] || "") };
    } catch {}
  }
  const groupedSection = HOUSE_REPEAL_HISTORY_ROUTES[`${reference.targetTitle}:${String(reference.targetSection || "").replace(/[–—]/g, "-")}`];
  if (groupedSection && ["usc", "ina"].includes(reference.family) && !reference.historicalOfficialUrl &&
      (!reference.targetEdition || reference.targetEdition === "prelim")) {
    const originalUrl = houseSectionUrl(reference.targetTitle, reference.targetSection);
    const groupedUrl = houseSectionUrl(reference.targetTitle, groupedSection);
    if (!reference.officialUrl || [originalUrl, groupedUrl].includes(reference.officialUrl)) {
      const notice = "The official link opens the grouped repeal history for this former section; it does not reproduce the former subsection text.";
      reference = { ...reference, officialUrl: groupedUrl,
        citationNote: String(reference.citationNote || "").includes(notice) ? reference.citationNote : [reference.citationNote, notice].filter(Boolean).join(" ") };
    }
  }
  if (reference.family === "statutes-at-large" && reference.targetVolume && !reference.historicalOfficialUrl &&
      /\/app\/details\/STATUTE-[^/]+\/STATUTE-[^/]+-Pg/.test(reference.officialUrl || "")) {
    const {houseHref,...clean}=reference;
    return {...clean, officialUrl:reference.targetVolume==="100" && reference.targetPage==="3359" ? "https://www.govinfo.gov/content/pkg/STATUTE-100/pdf/STATUTE-100-Pg3445.pdf" : `https://www.govinfo.gov/link/statute/${reference.targetVolume}/${reference.targetPage}`,
      citationNote:[reference.citationNote,"The official citation link locates the printed page within its containing Statutes at Large document."].filter(Boolean).join(" ")};
  }
  if (reference.family !== "public-law" || !(Number(reference.targetCongress) > 0 && Number(reference.targetCongress) < 104)) return reference;
  if (reference.historicalOfficialUrl || (reference.officialUrl && !/\/PLAW-\d+publ\d+(?:[/?#]|$)/.test(reference.officialUrl))) return reference;
  const { houseHref, ...clean } = reference;
  // GovInfo's verified IRCA document is indexed under Pg3445, although the
  // printed Act begins at 100 Stat. 3359; deriving Pg3359 opens another law.
  if (String(reference.targetCongress)==="99" && String(reference.targetLaw)==="603") return {...clean,
    officialUrl:"https://www.govinfo.gov/content/pkg/STATUTE-100/pdf/STATUTE-100-Pg3445.pdf",
    historicalOfficialUrl:"https://www.govinfo.gov/content/pkg/STATUTE-100/pdf/STATUTE-100-Pg3445.pdf"};
  const officialUrl = `https://www.govinfo.gov/app/search/${encodeURIComponent(JSON.stringify({query: `collection:statute plawcitation:"Public Law ${reference.targetCongress}-${reference.targetLaw}"`}))}`;
  const notice = "The official link searches GovInfo for this Public Law. A verified direct archive is not available here; the slip-law collection begins with the 104th Congress.";
  return {...clean, officialUrl, citationNote: [reference.citationNote, notice].filter(Boolean).join(" ")};
}

function referenceProperty(field) {
  return field === "text" || field === "x" ? (field === "x" ? "xReferences" : "references") : `${field}References`;
}

const LEVELS = ["subsection", "paragraph", "subparagraph", "clause", "subclause", "item", "subitem", "subsubitem"];
const EMBEDDED_RESOLVER_VERSION = "embedded-v1";

function canonicalPath(path = []) {
  return path.map(token => `(${token})`).join("");
}

function houseSectionUrl(title, section, edition = "prelim") {
  if (edition === "prelim") return `https://uscode.house.gov/us/usc/t${encodeURIComponent(title)}/s${encodeURIComponent(String(section).replace(/[–—]/g, "-"))}/`;
  return `https://uscode.house.gov/view.xhtml?edition=${edition}&num=0&req=${encodeURIComponent(`granuleid:USC-${edition}-title${title}-section${section}`)}`;
}

function uscHierarchyReferenceCandidates(text, context, anchors = []) {
  const input = String(text || "");
  const source = context.uscSections?.get(`${context.title}:${context.section}`);
  const sourceChapter = source?.breadcrumb?.find(unit => unit.kind === "chapter")?.number;
  const currentAuthority = context.kind === "usc";
  const containerSpans = [];
  const precedingTitle = before => {
    const explicit = [...input.slice(0, before).matchAll(/\btitle\s+(\d+)\b/gi)].at(-1);
    if (explicit) return explicit[1];
    const anchor = anchors.filter(ref => ref.end <= before && ref.family === "usc" && /(?:U\.?\s*S\.?\s*C\.?|title\s+\d+)/i.test(ref.text || "")).at(-1);
    return anchor?.targetTitle || "";
  };
  const annotation = offset => {
    const match = input.slice(offset).match(/^\s*\([^()]*\)/);
    return match ? offset + match[0].length : offset;
  };
  function groupAt(start, inheritedKind = "", depth = 0) {
    if (depth > 3) return null;
    const members = [];
    let offset = start, defaultKind = inheritedKind;
    while (true) {
      const match = input.slice(offset).match(/^(?:(subchapters?|chapters?)\s+)?(\d+[A-Za-z]?|[IVXLCDM]+|[A-Z])\b/i);
      if (!match || (!match[1] && !defaultKind)) break;
      if (!/^(?:\d+[A-Za-z]?|[IVXLCDM]+|[A-Z])$/.test(match[2])) break;
      const kind = match[1]?.toLowerCase().replace(/s$/, "") || defaultKind;
      if (kind === "chapter" && !/^\d+[A-Za-z]?$/.test(match[2])) break;
      const member = { start: offset, end: offset + match[0].length, kind, number: match[2] };
      offset = annotation(member.end);
      const parentPrefix = input.slice(offset).match(/^\s+of\s+(?=(?:subchapter|chapter)\b)/i);
      if (parentPrefix) {
        member.parent = groupAt(offset + parentPrefix[0].length, "", depth + 1);
        if (!member.parent) return null;
        offset = member.parent.end;
      }
      const authority = input.slice(offset).match(/^\s*,?\s+of\s+(?:(?:title\s+(\d+))|((?:this|such|that)\s+(title|chapter)))\b/i);
      if (authority) {
        const anaphoricTitle = /^(?:such|that)\s+title$/i.test(authority[2] || "");
        const anaphoricChapter = /^(?:such|that)\s+chapter$/i.test(authority[2] || "");
        const priorChapter = members.filter(item => item.kind === "chapter").at(-1);
        const priorReference = references.filter(ref => !ref.targetSubchapter && ref.end <= member.start).at(-1);
        member.title = authority[1] || (anaphoricTitle ? precedingTitle(offset) : anaphoricChapter ? priorChapter?.title || priorReference?.targetTitle || "" : currentAuthority ? String(context.title) : "");
        if (authority[3]?.toLowerCase() === "chapter") member.chapter = anaphoricChapter ? priorChapter?.number || priorReference?.targetChapter || "" : currentAuthority ? sourceChapter : "";
        if (!member.title || anaphoricChapter && !member.chapter) member.invalid = true;
        containerSpans.push({ start: offset, end: offset + authority[0].length });
        offset += authority[0].length;
      } else if (/^\s+of\s+/i.test(input.slice(offset)) && !member.parent) member.invalid = true;
      if (/^\s+(?:parts?|titles?)\s+[IVX\d]+\s+of\s+(?:that|the|such)\s+Act\b/i.test(input.slice(offset))) member.invalid = true;
      members.push(member);
      defaultKind = kind;
      const connector = input.slice(offset).match(/^(?:\s*,\s*(?:(?:and|or)\s+)?|\s+(?:and|or|through|to)\s+)(?:in\s+)?(?=(?:(?:subchapters?|chapters?)\s+)?(?:\d+[A-Za-z]?|[IVXLCDM]+|[A-Z])\b)/);
      if (!connector) break;
      offset += connector[0].length;
    }
    if (!members.length) return null;
    // Classification notes put “respectively” before a shared container.
    const respectively = input.slice(offset).match(/^,\s+respectively,\s+of\s+/i);
    if (respectively) {
      const parent = groupAt(offset + respectively[0].length, "", depth + 1);
      if (parent) { members.at(-1).parent = parent; offset = parent.end; }
    }
    return { members, end: offset };
  }
  const references = [];
  function addReference(start, end, title, chapter, subchapter = "") {
    const local = title === "8" && context.uscHierarchyTargets?.has(`${chapter}:${subchapter}`);
    const link = context.uscHierarchyLinks?.targets?.[`${title}:${chapter}:${subchapter}`];
    const historical = !link && context.uscHierarchyLinks?.historicalTargets?.[`${title}:${chapter}:${subchapter}`];
    references.push({ id: makeId(context, start, "explicit-usc-hierarchy"), start, end,
      text: input.slice(start, end), family: "usc", targetKind: "usc-hierarchy", targetTitle: title,
      targetChapter: chapter, ...(subchapter ? { targetSubchapter: subchapter } : {}), targetPath: [],
      resolution: local ? "local" : "official-source-only", provenance: "deterministic-parser", ruleId: "explicit-usc-hierarchy",
      ...(historical ? { targetEdition: historical.edition, historicalOfficialUrl: historical.url, citationNote: historical.citationNote } : {}),
      officialUrl: context.historicalUscSource ? "" : link?.url || historical?.url || "https://uscode.house.gov/browse.html" });
  }
  const authorityFor = group => {
    for (const member of [...group.members].reverse()) {
      if (member.title) return { title: member.title, chapter: member.chapter };
      if (member.parent) {
        const authority = authorityFor(member.parent);
        if (authority.title) return { ...authority, chapter: member.parent.members[0].number };
      }
    }
    return {};
  };
  const validGroup = group => group.members.every(member => !member.invalid && (!member.parent || validGroup(member.parent)));
  function emit(group, inherited = {}) {
    const authority = { ...inherited, ...authorityFor(group) };
    for (const member of group.members) {
      const parentAuthority = member.parent ? authorityFor(member.parent) : {};
      const title = member.title || parentAuthority.title || authority.title;
      const chapter = member.kind === "chapter" ? member.number : member.parent?.members[0].number || member.chapter || authority.chapter;
      const subchapter = member.kind === "subchapter" ? member.number : "";
      if (!member.invalid && (!member.parent || validGroup(member.parent)) && title && chapter) {
        addReference(member.start, member.end, title, chapter, subchapter);
      }
      if (member.parent) emit(member.parent, { title });
    }
  }
  function precedingHierarchy(kind, number, before) {
    const preceding = references.filter(ref => ref.end <= before && (kind === "chapter" ? !ref.targetSubchapter && ref.targetChapter === number : ref.targetSubchapter === number)).at(-1);
    if (preceding) return { title: preceding.targetTitle, chapter: preceding.targetChapter };
    // A continuation belongs to its node's opening text; descendants inherit
    // the explicit authority written in their ancestor's opening text.
    let nodes = source?.body || [];
    const prior = [source?.preamble || ""];
    for (const [index, token] of (context.path || []).entries()) {
      const node = nodes.find(item => String(item.label) === String(token));
      if (!node) break;
      if (index < context.path.length - 1 || context.sourceField === "continuation") prior.push(node.text || "");
      nodes = node.children || [];
    }
    const expression = new RegExp(`\\b${kind}\\s+${number}\\s+of\\s+${kind === "subchapter" ? "chapter\\s+(\\d+[A-Za-z]?)\\s+of\\s+" : ""}title\\s+(\\d+)\\b`, "gi");
    const match = [...prior.join("\n").matchAll(expression)].at(-1);
    return match ? { title: match[kind === "subchapter" ? 2 : 1], chapter: kind === "subchapter" ? match[1] : number } : {};
  }
  const parsedStarts = new Set();
  const remember = group => {
    for (const member of group.members) { parsedStarts.add(member.start); if (member.parent) remember(member.parent); }
  };
  for (const match of input.matchAll(/\b(?:subchapters?|chapters?)\s+(?=\d|[A-Z])/gi)) {
    if (parsedStarts.has(match.index)) continue;
    const group = groupAt(match.index);
    if (!group) continue;
    const prefix = input.slice(0, match.index).match(/(\d+)\s+U\.?\s*S\.?\s*C\.?\s*$/i);
    const explicit = authorityFor(group);
    const anaphoric = /\bsuch\s+$/i.test(input.slice(0, match.index));
    const previous = anaphoric ? precedingHierarchy(group.members[0].kind, group.members[0].number, match.index) : {};
    const contextual = !anaphoric && validGroup(group) && currentAuthority && context.sourceKind !== "usc-note" && group.members.every(member => {
      const target = member.kind === "chapter" ? `${member.number}:` : `${sourceChapter}:${member.number}`;
      return !member.invalid && (String(context.title) === "8" ? context.uscHierarchyTargets?.has(target) : context.uscHierarchyLinks?.targets?.[`${context.title}:${target}`]);
    });
    if (validGroup(group) && (explicit.title || prefix || previous.title || contextual)) emit(group, { title: prefix?.[1] || previous.title || (contextual ? String(context.title) : ""), chapter: previous.chapter || sourceChapter });
    remember(group);
  }
  if (currentAuthority && sourceChapter && context.sourceKind !== "usc-note" && ["text", "continuation", "preamble"].includes(context.sourceField)) {
    for (const match of input.matchAll(/\bthis\s+(subchapter|chapter)\b/gi)) {
      if (containerSpans.some(span => span.start <= match.index && span.end >= match.index + match[0].length)) continue;
      if (anchors.some(ref => ref.end <= match.index && /^\s+of\s+$/i.test(input.slice(ref.end, match.index)))) continue;
      const subchapter = match[1].toLowerCase() === "subchapter" ? source.breadcrumb.find(unit => unit.kind === "subchapter")?.number : "";
      if (match[1].toLowerCase() === "subchapter" && !subchapter) continue;
      addReference(match.index, match.index + match[0].length, String(context.title), sourceChapter, subchapter);
    }
  }
  // Unnumbered anaphors need an actual preceding hierarchy reference; never
  // inherit the containing Code chapter merely because it has a familiar name.
  for (const match of input.matchAll(/\b(?:such|that)\s+(subchapter|chapter)\b(?!\s+(?:\d|[IVXLCDM]+\b))/gi)) {
    const subchapter = match[1].toLowerCase() === "subchapter";
    const prior = references.filter(ref => ref.end <= match.index && Boolean(ref.targetSubchapter) === subchapter)
      .sort((a, b) => a.start - b.start);
    const previous = prior.at(-1);
    if (!previous || /\b(?:more\s+than\s+one|each|any)\s+$/i.test(input.slice(0, match.index))) continue;
    // “Such subchapter” after a coordinated set has no unique destination.
    // Linking its last member would silently narrow the statutory reference.
    const sibling = prior.at(-2);
    if (sibling && /^\s*(?:,\s*(?:(?:and|or)\s*)?|(?:and|or|through|to)\s*)$/i.test(input.slice(sibling.end, previous.start)) &&
        `${sibling.targetTitle}:${sibling.targetChapter}:${sibling.targetSubchapter || ""}` !== `${previous.targetTitle}:${previous.targetChapter}:${previous.targetSubchapter || ""}`) continue;
    addReference(match.index, match.index + match[0].length, previous.targetTitle, previous.targetChapter, previous.targetSubchapter || "");
  }
  return references.sort((a, b) => a.start - b.start);
}

function ecfrSectionUrl(title, section) {
  const part = String(section || "").split(".")[0];
  const base = `https://www.ecfr.gov/current/title-${encodeURIComponent(title)}/part-${encodeURIComponent(part)}`;
  const subpart = String(section || "").match(/^\d+[A-Za-z]*\.([A-Za-z]+)$/)?.[1];
  return subpart ? `${base}/subpart-${encodeURIComponent(subpart.toUpperCase())}` : String(section).includes(".") ? `${base}/section-${encodeURIComponent(section)}` : base;
}

function govInfoSearchUrl(text) {
  return `https://www.govinfo.gov/app/search/%7B%22query%22%3A%22${encodeURIComponent(String(text || ""))}%22%7D`;
}

function pathTokens(value) {
  return [...String(value || "").matchAll(/\(([^)]+)\)/g)].map(match => match[1]);
}

function unitKind(value) {
  const singular = String(value || "").toLowerCase().replace(/s$/, "");
  if (singular === "subdivision") return "paragraph";
  return singular === "section" || LEVELS.includes(singular) ? singular : "";
}

function unitTypeCode(kind) {
  return kind === "section" ? -1 : LEVELS.indexOf(unitKind(kind));
}

function unitPathKey(title, section, path = []) {
  return `${title}:${section}:${path.map(String).join("/")}`;
}

function stableTextFingerprint(value) {
  let hash = 2166136261;
  for (const character of String(value || "")) {
    hash ^= character.codePointAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return `fnv1a-${(hash >>> 0).toString(16).padStart(8, "0")}`;
}

function sourceTextHash(value) {
  return textSha256 ? textSha256(value) : stableTextFingerprint(value);
}

function overlaps(reference, occupied) {
  return occupied.some(span => reference.start < span.end && reference.end > span.start);
}

function pathStartsWith(path, prefix) {
  return prefix.length <= path.length && prefix.every((token, index) => String(token).toLowerCase() === String(path[index]).toLowerCase());
}

function pathEndsWith(path, suffix) {
  if (suffix.length > path.length) return false;
  const offset = path.length - suffix.length;
  return suffix.every((token, index) => String(token).toLowerCase() === String(path[offset + index]).toLowerCase());
}

function writtenTitleBefore(text, before) {
  const input = String(text || "").slice(0, before);
  let title = null;
  for (const match of input.matchAll(/\btitle\s+\d+\b/gi)) title = EmbeddedReferences.readNumberedTitle(input, match.index);
  return title;
}

function activeInlineUnitMarker(context, before) {
  const marker = (context.inlineUnitMarkers || []).filter(item => item.start < before).at(-1);
  if (!marker) return null;
  const intervening = String(context.sourceText || "").slice(marker.end, before);
  return /[.!?][”"')\]]*\s+(?=[A-Z])/.test(intervening) ? null : marker;
}

function isSelfReference(reference, context) {
  if (reference.ruleId === "context-this-unit") return true;
  if (!context.suppressSelfReferences || reference.resolution !== "local") return false;
  const family = context.kind === "cfr" ? "cfr" : "usc";
  const activeMarker = activeInlineUnitMarker(context, reference.start);
  const sourcePath = activeMarker?.path || context.suppressionPath || context.path || [];
  return reference.family === family &&
    String(reference.targetTitle || "") === String(context.title || "") &&
    String(reference.targetSection || "") === String(context.section || "") &&
    pathStartsWith(sourcePath, reference.targetPath || []);
}

// Indented, unnumbered definition entries can belong to a numbered paragraph
// without having their own unique address. Keep that ancestry only for deciding
// whether a link is self/ancestor; it must not invent a target or a scope frame.
function cfrSuppressionTracker() {
  const ancestors = [];
  return (block, path) => {
    const depth = Number.isInteger(block.d) ? block.d : path.length || null;
    if (depth === null || block.t !== "p") {
      ancestors.length = 0;
      return path;
    }
    while (ancestors.length && (ancestors.at(-1).depth >= depth || (path.length && !pathStartsWith(path, ancestors.at(-1).path)))) ancestors.pop();
    if (path.length) ancestors.push({ depth, path });
    return path.length ? path : ancestors.at(-1)?.path || [];
  };
}

function isHouseEditorialSourceError(reference, context) {
  if (reference.resolution === "local" || !String(reference.ruleId || "").startsWith("embedded-")) return false;
  const input = String(context.sourceText || "");
  for (const item of context.sourceFootnoteReferences || []) {
    if (item.offset < reference.end || item.offset - reference.end > 32) continue;
    const footnote = context.houseFootnotes?.get(item.id);
    const correction = String(footnote?.text || "").match(/\bprobably\s+should\s+be\s+[“"']?(sections?|subsections?|paragraphs?|subparagraphs?|clauses?|subclauses?|items?|subitems?)\b/i);
    if (!correction) continue;
    const sourceList = input.slice(Math.max(0, reference.start - 70), item.offset)
      .match(/\b(sections?|subsections?|paragraphs?|subparagraphs?|clauses?|subclauses?|items?|subitems?)\s+(?:\([A-Za-z0-9-]+\)(?:\s+(?:and|or)\s+)?)+$/i);
    if (sourceList && unitKind(sourceList[1]) !== unitKind(correction[1])) return true;
  }
  return false;
}

function retainNavigableReferences(references, context) {
  return references.filter(reference => {
    if (reference.family === "unknown") return false;
    if (reference.resolution === "unresolved" && !(reference.family === "ina" && reference.ruleId === "context-cfr-ina-act-section" && reference.inaSection)) return false;
    const structural = (context.inlineUnitMarkers || []).some(marker => marker.start <= reference.start && marker.end >= reference.end);
    if (structural) return false;
    if (isHouseEditorialSourceError(reference, context)) return false;
    if (!isSelfReference(reference, context)) return true;
    const audit = context.referenceAudit;
    if (audit) {
      audit.suppressedSelfReferences += 1;
      audit.suppressedByRule[reference.ruleId || "unknown"] = (audit.suppressedByRule[reference.ruleId || "unknown"] || 0) + 1;
      audit.suppressedByFamily[reference.family || "unknown"] = (audit.suppressedByFamily[reference.family || "unknown"] || 0) + 1;
    }
    return false;
  });
}

function makeId(context, start, ruleId, index = 0) {
  return `${context.sourceId || context.kind || "legal"}-${start}-${ruleId}-${index}`.replace(/[^A-Za-z0-9_-]+/g, "-");
}

function localUscTarget(context, title, section, path) {
  const sectionRecord = context.uscSections?.get(`${title}:${section}`);
  if (!sectionRecord) return false;
  if (!path.length) return true;
  if (context.uscCanonicalPaths?.has(unitPathKey(title, section, path).toLowerCase())) return true;
  return (String(title) === "8" && context.uscPaths?.has(`${section}:${path.join("/")}`)) || context.uscPaths?.has(`${title}:${section}:${path.join("/")}`) || false;
}

function canonicalLocalUscPath(context, title, section, path = []) {
  // An unlabeled body node may index the section root; it is not a label.
  if (!path.length) return [];
  if (context.historicalUscSource) return [...path].map(String);
  return context.uscCanonicalPaths?.get(unitPathKey(title, section, path).toLowerCase()) || [...path].map(String);
}

function canonicalizeUscReference(reference, context) {
  if (reference?.provenance === "house-uslm-ref" && reference.houseHref) {
    const match = String(reference.houseHref).match(/^\/us\/usc\/t([^/]+)\/s([^/]+)(?:\/(.*))?$/);
    if (match) {
      const title = String(match[1]);
      const section = String(match[2]);
      const writtenPath = match[3] ? match[3].split("/").filter(Boolean) : [];
      const canonicalPath = canonicalLocalUscPath(context, title, section, writtenPath);
      if (reference.family === "usc" && String(reference.targetTitle || title) === title &&
          String(reference.targetSection || section) === section &&
          (reference.targetPath || []).join("/").toLowerCase() === writtenPath.join("/").toLowerCase() &&
          localUscTarget(context, title, section, canonicalPath)) {
        return {
          ...reference,
          targetPath: canonicalPath,
          houseHref: `/us/usc/t${title}/s${section}${canonicalPath.length ? `/${canonicalPath.join("/")}` : ""}`,
          resolution: reference.forceOfficial ? "official-source-only" : "local"
        };
      }
    }
  }
  if (!reference || !["usc", "ina"].includes(reference.family) || !reference.targetSection) return reference;
  if (reference.family === "ina" && !context.inaMap?.get(String(reference.inaSection || reference.targetSection).toLowerCase())?.uscSection) return reference;
  const title = String(reference.targetTitle || "8");
  const section = String(reference.targetSection);
  const path = canonicalLocalUscPath(context, title, section, reference.targetPath || []);
  if (!localUscTarget(context, title, section, path)) return reference;
  if (reference.forceOfficial) return { ...reference, targetPath: path, resolution: "official-source-only" };
  const unchanged = path.length === (reference.targetPath || []).length && path.every((token, index) => token === String(reference.targetPath[index]));
  if (unchanged && reference.resolution === "local") return reference;
  return { ...reference, targetPath: path, resolution: "local" };
}

function localCfrTarget(context, title, section, path) {
  if (!path.length && context.cfrHierarchyTargets?.has(`${title}:${String(section).toUpperCase()}`)) return true;
  if (!context.cfrSections?.has(`${title}:${section}`)) return false;
  return !path.length || context.cfrPaths?.has(`${title}:${section}:${path.join("/")}`) || false;
}

function cfrHierarchyNumber(record, kind) {
  return String((record?.hierarchy || []).find(item => item.type === kind)?.number || "");
}

function cfrPartNumber(record) {
  return String(record?.part || cfrHierarchyNumber(record, "part") || String(record?.partId || "").split(":").at(-1) || "");
}

function cfrChapterNumber(record) {
  return String(record?.chapter || cfrHierarchyNumber(record, "chapter") || "");
}

function policyScopeMatches(scope, context) {
  const match = scope?.match || {};
  if (String(match.title || "") !== String(context.title || "")) return false;
  if (match.chapter && String(match.chapter) !== String(context.chapter || "")) return false;
  if (Array.isArray(match.parts) && !match.parts.map(String).includes(String(context.part || ""))) return false;
  return Boolean(match.chapter || match.parts?.length);
}

function cfrPolicyScope(context) {
  if (context.kind !== "cfr") return null;
  return (context.legalReferencePolicy?.scopes || []).find(scope => policyScopeMatches(scope, context)) || null;
}

function cfrContextActAuthority(context) {
  const scope = cfrPolicyScope(context);
  if (!scope) return null;
  return scope.authority || {
    family: "ina",
    title: "8",
    actName: "Immigration and Nationality Act",
    officialUrl: "https://www.uscis.gov/laws-and-policy/legislation/immigration-and-nationality-act"
  };
}

function cfrContextUsesInaAct(context) {
  return cfrContextActAuthority(context)?.family === "ina";
}

function cfrRecordText(record) {
  const values = [record?.heading || ""];
  const visit = blocks => {
    for (const block of blocks || []) {
      if (block.x) values.push(block.x);
      if (block.t === "table") {
        for (const row of block.rows || []) for (const cell of row || []) if (cell?.x) values.push(cell.x);
      }
      if (block.blocks) visit(block.blocks);
    }
  };
  visit(record?.blocks);
  return values.join("\n");
}

function validateLegalReferencePolicy(corpus) {
  const policy = corpus?.legalReferencePolicy;
  if (!policy) return { schemaVersion: 1, scopes: 0 };
  if (policy.schemaVersion !== 1 || !policy.reviewedAt || !Array.isArray(policy.scopes) || !policy.scopes.length) {
    throw new Error("The legal-reference policy is missing its reviewed schema metadata.");
  }
  const sections = new Map((corpus.cfr?.sections || []).map(section => [section.id, section]));
  const records = [...(corpus.cfr?.sections || []), ...(corpus.cfr?.appendices || [])];
  const ids = new Set();
  for (const scope of policy.scopes) {
    if (!scope?.id || ids.has(scope.id)) throw new Error(`Duplicate or missing legal-reference policy scope id ${scope?.id || "(missing)"}.`);
    ids.add(scope.id);
    const basis = scope.basis || {};
    if (!basis.citation || !basis.sectionId || !basis.excerpt || !/^https:\/\//.test(basis.sourceUrl || "")) {
      throw new Error(`Legal-reference policy scope ${scope.id} lacks complete source provenance.`);
    }
    const source = sections.get(basis.sectionId);
    if (!source) throw new Error(`Legal-reference policy source ${basis.sectionId} does not exist.`);
    if (!cfrRecordText(source).includes(basis.excerpt)) {
      throw new Error(`Legal-reference policy excerpt for ${scope.id} is not exact source text.`);
    }
    const covered = records.filter(record => policyScopeMatches(scope, {
      title: String(record.title || ""), part: cfrPartNumber(record), chapter: cfrChapterNumber(record)
    }));
    if (!covered.length) throw new Error(`Legal-reference policy scope ${scope.id} covers no CFR records.`);
    if (scope.authority) {
      if (!scope.authority.family || !scope.authority.actName || !/^https:\/\//.test(scope.authority.officialUrl || "")) {
        throw new Error(`Legal-reference policy scope ${scope.id} has an incomplete Act authority.`);
      }
      const invalidSectionMap = !scope.authority.sectionMap || !Object.keys(scope.authority.sectionMap).length ||
        Object.entries(scope.authority.sectionMap || {}).some(([actSection, uscSection]) =>
          !/^\d+[A-Za-z0-9-]*$/.test(actSection) || !/^\d+[A-Za-z0-9-]*$/.test(String(uscSection)));
      if (scope.authority.family === "usc" && (!/^\d+$/.test(String(scope.authority.title || "")) || invalidSectionMap)) {
        throw new Error(`Legal-reference policy scope ${scope.id} has an invalid U.S. Code section map.`);
      }
    }
  }
  return { schemaVersion: policy.schemaVersion, scopes: policy.scopes.length, reviewedAt: policy.reviewedAt };
}

function validateEmbeddedReferenceExceptions(source) {
  if (!source) return { schemaVersion: 1, exceptions: 0 };
  if (source.schemaVersion !== 1 || source.resolverVersion !== EMBEDDED_RESOLVER_VERSION || !source.reviewedAt || !Array.isArray(source.exceptions)) {
    throw new Error("The embedded-reference exception manifest lacks valid schema metadata.");
  }
  const ids = new Set();
  const spansBySource = new Map();
  for (const exception of source.exceptions) {
    if (!exception?.id || ids.has(exception.id)) throw new Error(`Duplicate or missing embedded-reference exception id ${exception?.id || "(missing)"}.`);
    ids.add(exception.id);
    const chapterTarget = exception.target?.family === "usc" && /^\d+$/.test(exception.target.chapter || "") &&
      !exception.target.section && exception.target.path?.length === 0;
    if (!exception.sourceArtifact || !exception.sourceId || !exception.sourceField || !/^[a-f0-9]{64}$/.test(exception.sourceTextSha256 || "") ||
        !Number.isInteger(exception.start) || !Number.isInteger(exception.end) || exception.end <= exception.start || !exception.text ||
        !exception.reason || typeof exception.officialUrl !== "string" || (!exception.officialUrl && exception.resolution !== "unresolved") ||
        !exception.reviewedAt || !exception.target?.family || (!exception.target?.section && !chapterTarget) || !Array.isArray(exception.target.path)) {
      throw new Error(`Embedded-reference exception ${exception.id} is incomplete.`);
    }
    if (exception.resolution && !["local", "official-source-only", "unresolved"].includes(exception.resolution)) throw new Error(`Embedded-reference exception ${exception.id} has an invalid resolution.`);
    // Two reviewed interpretations of one source span cannot both be rendered.
    // Reject stale replacements before they can hide the adopted destination.
    const sourceKey = JSON.stringify([exception.sourceId, exception.sourceField, exception.sourceTextSha256]);
    const spans = spansBySource.get(sourceKey) || [];
    const conflict = spans.find(span => exception.start < span.end && exception.end > span.start);
    if (conflict) throw new Error(`Overlapping embedded-reference exceptions ${conflict.id} and ${exception.id}.`);
    spans.push(exception);
    spansBySource.set(sourceKey, spans);
  }
  return { schemaVersion: source.schemaVersion, resolverVersion: source.resolverVersion, exceptions: source.exceptions.length, reviewedAt: source.reviewedAt };
}

function historicalInaDestination(context, mapping, targetSection, local) {
  const historical = local && mapping?.historicalMapping
    ? context.uscSections?.get(`8:${targetSection}`)?.historical : null;
  const historicalUrl = historical?.sourceUrl || "";
  return historicalUrl ? {
    officialUrl: historicalUrl,
    historicalOfficialUrl: historicalUrl,
    citationNote: `This reference opens the retained historical text: ${historical.versionLabel || historical.originalTitle || `former INA ${mapping.inaSection}`}. The official archive is its base source; later amendments are documented with the local text.`
  } : {};
}

function cfrClassificationTableReferences(text, context) {
  if (context.kind !== "cfr" || String(context.title) !== "8" || context.section !== "214.1" ||
      context.tableColumn !== 0 || context.tableHeaders?.join("|") !== "Section|Designation") return [];
  const match = String(text).match(/^(101|212)((?:\([A-Za-z0-9]+\))+)(?: (qualified family members))?$/);
  if (!match) return [];
  const writtenPath = pathTokens(match[2]), targetPath = [...writtenPath];
  if (match[3] && (match[1] !== "101" || writtenPath.join("/") !== "a/15/S")) return [];
  if (match[1] === "101") {
    if (targetPath[0] !== "a" || targetPath[1] !== "15" || !/^[A-Za-z]$/.test(targetPath[2] || "")) return [];
    targetPath[2] = targetPath[2].toUpperCase();
    const classification = targetPath[2], clause = targetPath[3];
    // Paragraph (a)(1) creates administrative classes that do not always
    // correspond to separately numbered clauses of the underlying statute.
    if (classification === "Q" && ["ii", "iii"].includes(clause)) return [];
    if (["B", "J", "L"].includes(classification) && ["i", "ii"].includes(clause) ||
        classification === "Q" && clause === "i" || classification === "H" && clause === "iv") targetPath.splice(3);
    if (classification === "T" && ["iii", "iv", "v", "vi"].includes(clause)) targetPath.splice(3, targetPath.length - 3, "ii");
    if (classification === "H" && ["i", "ii"].includes(clause) && targetPath.length === 5) targetPath[4] = targetPath[4].toLowerCase();
  } else if (JSON.stringify(targetPath) !== '["d","8"]') return [];
  const target = inaReferenceTarget(context, match[1], targetPath);
  if (target.resolution !== "local") return [];
  const changed = JSON.stringify(writtenPath) !== JSON.stringify(targetPath);
  const end = match[1].length + match[2].length;
  return [{ id: makeId(context, 0, "context-cfr-ina-act-section"), start: 0, end, text: text.slice(0,end),
    provenance: "deterministic-context", ruleId: "context-cfr-ina-act-section", ...target,
    ...(changed ? { citationNote: "The table uses an administrative classification or different letter case. This link opens its underlying INA provision; the printed classification is preserved." } : {}) }];
}

function inaReferenceTarget(context, inaSection, targetPath) {
  const mapping = context.inaMap?.get(String(inaSection).toLowerCase());
  const targetSection = mapping?.uscSection ? String(mapping.uscSection) : "";
  const targetNote = Boolean(mapping?.isNote || /\bnote\b/i.test(mapping?.uscLabel || ""));
  const local = !targetNote && targetSection && localUscTarget(context, "8", targetSection, targetPath);
  return {
    family: "ina",
    targetKind: local ? "usc" : "ina",
    targetTitle: "8",
    targetSection: targetSection || inaSection,
    targetPath: targetNote ? [] : targetPath,
    ...(targetNote ? {targetNote:true,forceOfficial:true} : {}),
    inaSection,
    resolution: local ? "local" : "official-source-only",
    officialUrl: targetSection
      ? houseSectionUrl("8", targetSection)
      : "https://www.uscis.gov/laws-and-policy/legislation/immigration-and-nationality-act",
    ...historicalInaDestination(context, mapping, targetSection, local)
  };
}

function citationTokenClass(token) {
  const value = String(token || "");
  if (/^\d+$/.test(value)) return "number";
  if (/^[ivxlcdm]+$/.test(value)) return "lower-roman";
  if (/^[IVXLCDM]+$/.test(value)) return "upper-roman";
  if (/^[a-z]+$/.test(value)) return "lower-alpha";
  if (/^[A-Z]+$/.test(value)) return "upper-alpha";
  if (/^[a-z]\d+$/i.test(value)) return `${value[0] === value[0].toUpperCase() ? "upper" : "lower"}-alphanumeric`;
  return "other";
}

function plausibleContinuationDepth(previousPath, retained, continuationPath) {
  const first = String(continuationPath?.[0] || "");
  if (!first) return false;
  if (retained < previousPath.length) {
    const previous = previousPath[retained];
    if (canonicalUscTokenAtDepth(previous, retained) && canonicalUscTokenAtDepth(first, retained)) return true;
    return citationTokenClass(first) === citationTokenClass(previous);
  }
  return Boolean(canonicalUscTokenAtDepth(first, retained));
}

function resolvedInaContinuationPath(context, inaSection, basePath, continuationPath) {
  const mapping = context.inaMap?.get(String(inaSection).toLowerCase());
  const targetSection = mapping?.uscSection ? String(mapping.uscSection) : "";
  if (!targetSection) return null;
  for (let retained = basePath.length; retained >= 0; retained--) {
    if (!plausibleContinuationDepth(basePath, retained, continuationPath)) continue;
    const candidate = [...basePath.slice(0, retained), ...continuationPath];
    if (localUscTarget(context, "8", targetSection, candidate)) return candidate;
  }
  return null;
}

function completeCitationAddressBoundary(input, end) {
  return !/[A-Za-z0-9]/.test(String(input)[end] || "") && !/^\.\d/.test(String(input).slice(end));
}

function trimInaCitationGloss(address) {
  const gloss = [...address.matchAll(/\s*\(([A-Za-z]{4,})\)/g)].find(match => !/^[ivxlcdm]+$/i.test(match[1]));
  return gloss ? address.slice(0, gloss.index) : address;
}

function parseInaActCitationList(input, start, end) {
  const citations = [];
  let cursor = start;
  let pendingPrefixStart = null;
  let absoluteCitations = 0;
  while (cursor < end) {
    const remainder = input.slice(cursor, end);
    const whitespace = remainder.match(/^\s+/);
    if (whitespace) { cursor += whitespace[0].length; continue; }
    const sectionWord = remainder.match(/^(?:sections?\b|§{1,2})/i);
    if (sectionWord) {
      if (pendingPrefixStart !== null) return null;
      pendingPrefixStart = cursor;
      cursor += sectionWord[0].length;
      continue;
    }
    const paragraphWord = citations.length && remainder.match(/^paragraphs?\b/i);
    if (paragraphWord) { cursor += paragraphWord[0].length; continue; }
    const connector = remainder.match(/^(?:and\/or|and|or|through|to|respectively|former)\b/i);
    if (connector) { cursor += connector[0].length; continue; }
    const punctuation = remainder.match(/^[,;:\-–—]+/);
    if (punctuation) { cursor += punctuation[0].length; continue; }
    const qualifier = citations.length && remainder.match(/^\((?:other\s+than|except(?:ing)?|excluding)\b(?:[^()]|\([^()]*\))*\)/i);
    if (qualifier) { cursor += qualifier[0].length; continue; }
    const absolute = remainder.match(/^\d+[A-Za-z-]*(?:\s*\([A-Za-z0-9-]+\))*/);
    if (absolute) {
      absolute[0] = trimInaCitationGloss(absolute[0]);
      citations.push({
        start: pendingPrefixStart ?? cursor,
        end: cursor + absolute[0].length,
        inaSection: absolute[0].match(/^\d+[A-Za-z-]*/)[0],
        path: pathTokens(absolute[0]),
        relative: false
      });
      absoluteCitations++;
      pendingPrefixStart = null;
      cursor += absolute[0].length;
      continue;
    }
    const continuation = remainder.match(/^(?:\([A-Za-z0-9-]+\))(?:\s*\([A-Za-z0-9-]+\))*/);
    if (continuation) {
      continuation[0] = trimInaCitationGloss(continuation[0]);
      if (!continuation[0]) return null;
      citations.push({
        start: pendingPrefixStart ?? cursor,
        end: cursor + continuation[0].length,
        path: pathTokens(continuation[0]),
        relative: true
      });
      pendingPrefixStart = null;
      cursor += continuation[0].length;
      continue;
    }
    return null;
  }
  return absoluteCitations && pendingPrefixStart === null ? citations : null;
}

function parseInaActCitationPrefix(input, start) {
  const lead = String(input || "").slice(start).match(/^(?:sections?\s+|§{1,2}\s*)/i);
  if (!lead) return null;
  const citations = [];
  let cursor = start + lead[0].length;
  const readCitation = (leadStart = null) => {
    const remainder = input.slice(cursor);
    const absolute = remainder.match(/^\d+[A-Za-z-]*(?:\s*\([A-Za-z0-9-]+\))*/);
    const continuation = absolute ? null : remainder.match(/^(?:\([A-Za-z0-9-]+\))(?:\s*\([A-Za-z0-9-]+\))*/);
    const match = absolute || continuation;
    if (!match || !completeCitationAddressBoundary(remainder, match[0].length)) return false;
    match[0] = trimInaCitationGloss(match[0]);
    if (!match[0]) return false;
    citations.push({
      start: leadStart === null ? cursor : leadStart,
      end: cursor + match[0].length,
      inaSection: absolute ? match[0].match(/^\d+[A-Za-z-]*/)[0] : "",
      path: pathTokens(match[0]),
      relative: !absolute
    });
    cursor += match[0].length;
    return true;
  };
  if (!readCitation(start)) return null;
  while (cursor < input.length) {
    const remainder = input.slice(cursor);
    const separator = remainder.match(/^(?:\s*[–—-]\s*(?=\d|\()|\s+(?=\([A-Za-z0-9-]+\))|\s*\)*\s*[,;]\s*(?:(?:and\/or|and|or)\s+)?|\s+(?:and\/or|and|or)\s+)(?=(?:sections?\s+)?(?:\d+[A-Za-z-]*|\([A-Za-z0-9-]+\)))/i);
    if (!separator) break;
    const nextStart = cursor + separator[0].length;
    if (/—/.test(separator[0]) && /^\(\d+\)\s+[A-Z][^.]{0,80}\./.test(input.slice(nextStart))) break;
    const sectionWord = input.slice(nextStart).match(/^sections?\s+/i);
    cursor = nextStart + (sectionWord?.[0].length || 0);
    if (!readCitation(sectionWord ? nextStart : null)) break;
  }
  return { citations, end: cursor };
}

function inaActReferenceCandidates(text, context) {
  const input = String(text || "");
  const results = [];
  if (context.kind !== "cfr") return results;
  // Some regulations put the Act's section number in parentheses too.
  // The written owner and a verified local path distinguish that number
  // from an ordinary paragraph label.
  for (const match of input.matchAll(/\bsection\s+\((\d+[A-Za-z-]*)\)((?:\s*\([A-Za-z0-9-]+\))+)\s+of\s+(?:the\s+)?(Immigration\s+and\s+Nationality\s+)?Act\b(?!\s+(?:of|Amendments?)\b)/gi)) {
    if (!match[3] && !cfrContextUsesInaAct(context)) continue;
    const target = inaReferenceTarget(context, match[1], pathTokens(match[2]));
    if (target.resolution !== "local") continue;
    results.push({ id: makeId(context, match.index, "context-cfr-ina-act-section"),
      start: match.index, end: match.index + match[0].length, text: match[0],
      provenance: "deterministic-context", ruleId: "context-cfr-ina-act-section", ...target });
  }
  const suffixPattern = /\bof\s+(?:(the)\s+)?(?:(Immigration\s+and\s+Nationality)\s+)?(?:Act\b(?!\s+(?:of|Amendments?)\b)|(INA)\b)|,\s*(Immigration\s+and\s+Nationality\s+Act)\b(?!\s+(?:of|Amendments?)\b)/gi;
  for (const suffix of input.matchAll(suffixPattern)) {
    const explicitlyIna = Boolean(suffix[2] || suffix[3] || suffix[4]);
    if (!explicitlyIna && !cfrContextUsesInaAct(context)) continue;
    const windowStart = Math.max(0, suffix.index - 420);
    const prefix = input.slice(windowStart, suffix.index);
    const starts = [...new Set([
      ...[...prefix.matchAll(/\bsections?\b|§{1,2}/gi)].map(match => windowStart + match.index),
      ...[...prefix.matchAll(/\b\d+[A-Za-z-]*(?=\s*\()/g)].map(match => windowStart + match.index)
    ])].sort((left, right) => left - right);
    let parsed = null;
    for (const start of starts) {
      const candidate = parseInaActCitationList(input, start, suffix.index);
      if (candidate) { parsed = candidate; break; }
    }
    if (!parsed) continue;
    let currentSection = "";
    let currentPath = [];
    let finalCitationAdded = false;
    parsed.forEach((citation, index) => {
      let targetPath = citation.path;
      if (citation.relative) {
        if (!currentSection) return;
        targetPath = resolvedInaContinuationPath(context, currentSection, currentPath, citation.path);
        if (!targetPath) return;
      } else {
        currentSection = citation.inaSection;
        const compact = currentSection.match(/^(\d+)([a-z])$/);
        if (!context.inaMap?.has(currentSection.toLowerCase()) && compact && context.inaMap?.has(compact[1]) && resolvedInaContinuationPath(context, compact[1], [], [compact[2], ...targetPath])) {
          currentSection = compact[1];
          targetPath = [compact[2], ...targetPath];
        }
      }
      currentPath = targetPath;
      results.push({
        id: makeId(context, citation.start, "context-cfr-ina-act-section", index),
        start: citation.start,
        end: citation.end,
        text: input.slice(citation.start, citation.end),
        provenance: "deterministic-context",
        ruleId: "context-cfr-ina-act-section",
        ...inaReferenceTarget(context, currentSection, targetPath)
      });
      if (index === parsed.length - 1) finalCitationAdded = true;
    });
    if (finalCitationAdded) {
      const reference = results.at(-1);
      reference.end = suffix.index + suffix[0].length;
      reference.text = input.slice(reference.start, reference.end);
    }
  }
  const assumesIna = cfrContextUsesInaAct(context) || /\b(?:INA|Immigration\s+and\s+Nationality\s+Act)\b/i.test(input);
  if (assumesIna) {
    const writtenOwners = EmbeddedReferences.parseNumberedSectionReferences(input);
    for (const match of input.matchAll(/\bsections?\s+(?=\d+[A-Za-z-]*(?:\s*\(|\b))/gi)) {
      if (/\b(?!INA\b)[A-Z]{2,8}\s+$/.test(input.slice(0, match.index))) continue;
      // The owner at the end of a coordinated list also governs earlier
      // members and ranges, even when the INA shorthand grammar stops early.
      if (writtenOwners.some(candidate => candidate.start <= match.index && match.index < candidate.scope.start &&
        ["public-law", "named-act", "named-instrument", "numbered-title", "this-title", "that-title", "such-title"].includes(candidate.scope.type))) continue;
      const parsed = parseInaActCitationPrefix(input, match.index);
      if (!parsed?.citations?.length) continue;
      const leadingOwner = input.slice(Math.max(0, match.index - 220), match.index)
        .match(/\b(Internal\s+Revenue\s+Code(?:\s+of\s+(?:1954|1986))?)\s*,\s*$/i);
      if (leadingOwner) {
        let sourceSection = "", previousPath = [];
        for (const [index, citation] of parsed.citations.entries()) {
          if (!citation.relative) sourceSection = citation.inaSection;
          const path = citation.relative ? resolvedSectionContinuationPath(context, "26", sourceSection, previousPath, citation.path) : citation.path;
          if (!sourceSection || !path) break;
          previousPath = path;
          const target = namedActTarget(leadingOwner[1], { section: sourceSection, tokens: path }, context);
          results.push({ id: makeId(context, citation.start, "embedded-named-act-section", index),
            start: citation.start, end: citation.end, text: input.slice(citation.start, citation.end),
            ...target, resolution: target.resolution || "official-source-only", provenance: "deterministic-context", ruleId: "embedded-named-act-section" });
        }
        continue;
      }
      const suffixText = input.slice(parsed.end, parsed.end + 240);
      if (/^\s*,?\s*Pub(?:lic)?\.?\s+L(?:aw)?\.?\s+\d+/i.test(suffixText)) continue;
      const writtenActSuffix = suffixText.match(/^\s+of\s+([^.;]{1,220}?\bAct(?:\s+of\s+\d{4})?)\b/i)?.[1] || "";
      const acceptedSuffixMatch = suffixText.match(/^\s+of\s+(?:(?:the|this|such|that)\s+Act\b(?!\s+of\s+(?:\d{4}\b|[A-Za-z.]+\s+\d{1,4}\b|\d{1,2}[/-]\d{1,2}[/-]\d{2,4}\b))|INA\b|(?:the\s+)?Immigration\s+and\s+Nationality\s+Act\b)/i);
      // An explicitly written owner outranks the CFR part's default INA
      // context. In particular, "section 101(e) of Public Law 100-202" is
      // not INA 101(e). Leave other named or unknown owners to their own
      // resolvers rather than guessing an INA destination.
      if (/^\s*,?\s*of\b/i.test(suffixText) && !acceptedSuffixMatch) continue;
      if (/^\s+of\s+(?:the|this|such|that)\s+Act\b/i.test(suffixText) && !cfrContextUsesInaAct(context)) continue;
      if (context.unreviewedExtendedTitle && !cfrContextUsesInaAct(context) && !acceptedSuffixMatch) continue;
      const acceptedActSuffix = /^(?:(?:the|this|such|that)\s+Act|INA|Immigration\s+and\s+Nationality\s+Act)\b/i.test(writtenActSuffix);
      const normalizedSuffix = suffixText.trimStart().toLowerCase();
      const catalogNamedActSuffix = [...(context.namedActs?.keys?.() || [])].some(name => {
        const prefix = `of ${String(name).toLowerCase()}`;
        return normalizedSuffix.startsWith(prefix) && !/[a-z0-9]/.test(normalizedSuffix[prefix.length] || " ");
      });
      const structuredNamedActSuffix = !/^\s*(?:and|or)\b/i.test(suffixText) && /^\s*,?\s*(?:(?:division|title)\b[^.;]{0,200}?\s+of\s+)?(?:[Tt]he\s+)?[A-Z][^.;]{0,200}\bAct\b/.test(suffixText);
      // A written, specifically named Act is affirmative evidence against the
      // CFR scope's default INA meaning, even when the catalog stores a longer
      // formal title (for example, a trailing "of 1996"). Let the named-Act
      // resolver own that citation instead of occupying its first member as INA.
      if (!acceptedActSuffix && (writtenActSuffix || catalogNamedActSuffix || structuredNamedActSuffix)) continue;
      // A repeated, identical section address in the same sentence retains
      // its explicitly named owner. A part-wide INA default must not turn a
      // later "section 501(c)(3)" into INA 501 after the sentence named IRC.
      if (!acceptedSuffixMatch && parsed.citations.length === 1) {
        const citation = parsed.citations[0];
        const owner = writtenOwners.filter(candidate => candidate.end <= match.index &&
          candidate.scope.type === "named-act" &&
          !/[.!?]\s+[A-Z]|\bINA\b|Immigration\s+and\s+Nationality\s+Act/i.test(input.slice(candidate.end, match.index).replace(/U\.S\.C\./gi, "USC")) &&
          candidate.members.some(member => member.section === citation.inaSection && canonicalPath(member.tokens) === canonicalPath(citation.path))).at(-1);
        if (owner) {
          const target = namedActTarget(owner.scope.actName, { section: citation.inaSection, tokens: citation.path }, context);
          if (target && target.family !== "unknown") {
            const reference = { id: makeId(context, citation.start, "embedded-named-act-section", 0), start: citation.start, end: citation.end, text: input.slice(citation.start, citation.end), ...target, resolution: target.resolution || "official-source-only", provenance: "deterministic-context", ruleId: "embedded-named-act-section" };
            const evidenceTarget = packedTargetBase(target);
            reference.evidenceRecord = numberedSectionEvidence(context, { ...reference, tokens: citation.path }, owner, reference, evidenceTarget.title, evidenceTarget.section, evidenceTarget.path);
            results.push(reference);
            continue;
          }
        }
      }
      let currentSection = "";
      let currentPath = [];
      let finalCitationAdded = false;
      for (const [index, citation] of parsed.citations.entries()) {
        let targetPath = citation.path;
        if (citation.relative) {
          if (!currentSection) break;
          targetPath = resolvedInaContinuationPath(context, currentSection, currentPath, citation.path);
          if (!targetPath) break;
        } else {
          currentSection = citation.inaSection;
          if (!context.inaMap?.has(String(currentSection).toLowerCase())) break;
        }
        currentPath = targetPath;
        const target = inaReferenceTarget(context, currentSection, targetPath);
        if (!acceptedSuffixMatch && targetPath.length && target.resolution === "official-source-only" && !target.targetEdition && !localUscTarget(context, "8", target.targetSection, targetPath)) {
          target.resolution = "unresolved";
          target.officialUrl = "";
          target.citationNote = "The written INA locator is outside the included current text. No matching historical destination has been verified.";
        }
        results.push({
          id: makeId(context, citation.start, "context-cfr-ina-act-section", index),
          start: citation.start,
          end: citation.end,
          text: input.slice(citation.start, citation.end),
          provenance: "deterministic-context",
          ruleId: "context-cfr-ina-act-section",
          ...target
        });
        if (index === parsed.citations.length - 1) finalCitationAdded = true;
      }
      if (finalCitationAdded && acceptedSuffixMatch) {
        const reference = results.at(-1);
        reference.end = parsed.end + acceptedSuffixMatch[0].length;
        reference.text = input.slice(reference.start, reference.end);
      }
    }
    for (const [index, match] of [...input.matchAll(/\bsections?\s+(\d+[A-Za-z-]*)((?:\s*\([A-Za-z0-9-]+\))+)(\s+is\s+divided\s+to\s+create\s+an?\s+)((?:\([A-Za-z0-9-]+\))+)/gi)].entries()) {
      const inaSection = match[1];
      if (!context.inaMap?.has(String(inaSection).toLowerCase())) continue;
      const previousPath = pathTokens(match[2]);
      const continuation = pathTokens(match[4]);
      let targetPath = resolvedInaContinuationPath(context, inaSection, previousPath, continuation);
      if (!targetPath) {
        const repeatedAt = previousPath.findIndex((token, tokenIndex) => continuation.length > 1 &&
          String(token).toLowerCase() === String(continuation[0]).toLowerCase() && tokenIndex + continuation.length <= previousPath.length + 1);
        if (repeatedAt >= 0) targetPath = [...previousPath.slice(0, repeatedAt), ...continuation];
      }
      if (!targetPath) continue;
      const start = match.index + match[0].lastIndexOf(match[4]);
      results.push({
        id: makeId(context, start, "context-cfr-ina-act-section", index),
        start,
        end: start + match[4].length,
        text: match[4],
        provenance: "deterministic-context",
        ruleId: "context-cfr-ina-act-section",
        ...inaReferenceTarget(context, inaSection, targetPath)
      });
    }
  }
  const unique = new Map();
  for (const reference of results) {
    const identity = `${reference.start}:${reference.end}:${reference.targetSection}:${(reference.targetPath || []).join("/")}`;
    if (!unique.has(identity)) unique.set(identity, reference);
  }
  return [...unique.values()];
}

function scopedCfrActReferenceCandidates(text, context) {
  const input = String(text || "");
  const scope = cfrPolicyScope(context);
  const authority = cfrContextActAuthority(context);
  if (!scope || authority?.family !== "usc" || !authority.sectionMap) return [];
  const results = [];
  const add = (citation, actSection, targetPath, index = 0) => {
    const targetSection = String(authority.sectionMap[String(actSection)] || "");
    if (!targetSection) return;
    results.push({
      id: makeId(context, citation.start, "context-cfr-scoped-act-section", index),
      start: citation.start,
      end: citation.end,
      text: input.slice(citation.start, citation.end),
      family: "usc",
      targetKind: "usc",
      targetTitle: String(authority.title),
      targetSection,
      targetPath: [...targetPath].map(String),
      resolution: "official-source-only",
      officialUrl: houseSectionUrl(String(authority.title), targetSection),
      provenance: "reviewed-semantic-policy",
      ruleId: "context-cfr-scoped-act-section",
      policyScopeId: scope.id
    });
  };
  const actName = String(authority.actName || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const suffixPattern = new RegExp(`\\bof\\s+(?:(?:the\\s+)?${actName}(?:\\s*\\(\\s*Act\\s*\\))?|the\\s+Act|this\\s+Act|such\\s+Act|that\\s+Act)\\b`, "gi");
  for (const suffix of input.matchAll(suffixPattern)) {
    const windowStart = Math.max(0, suffix.index - 520);
    const prefix = input.slice(windowStart, suffix.index);
    const starts = [...prefix.matchAll(/\bsections?\b|§{1,2}/gi)].map(match => windowStart + match.index);
    for (const start of starts) {
      const parsed = parseInaActCitationList(input, start, suffix.index);
      if (!parsed?.length) continue;
      let currentSection = "";
      let previousPath = [];
      parsed.forEach((citation, index) => {
        if (!citation.relative) currentSection = String(citation.inaSection || "");
        if (!currentSection || !authority.sectionMap[currentSection]) return;
        const targetPath = citation.relative
          ? [...previousPath.slice(0, Math.max(0, previousPath.length - Math.max(1, citation.path.length))), ...citation.path.map(String)]
          : citation.path.map(String);
        previousPath = targetPath;
        add(citation, currentSection, targetPath, index);
      });
    }
    // Coordinated prose can interrupt a statutory list: “section 1915(c) or
    // authorized under section 1902(e)(3) of the Act.” Resolve every mapped
    // absolute address in that same punctuation-bounded authority phrase.
    for (const match of prefix.matchAll(/\bsections?\s+(\d+[A-Za-z-]*)((?:\s*\([A-Za-z0-9-]+\))+)/gi)) {
      const start = windowStart + match.index;
      const bridge = input.slice(start + match[0].length, suffix.index);
      if (/[.;!?]/.test(bridge) || new RegExp(`\\b(?!${actName}\\b)[A-Z][A-Za-z0-9'’&., -]{1,100}\\s+Act\\b`).test(bridge)) continue;
      add({ start, end: start + match[0].length }, match[1], pathTokens(match[2]), results.length);
    }
  }
  const unique = new Map();
  for (const reference of results) {
    const identity = `${reference.start}:${reference.end}:${reference.targetTitle}:${reference.targetSection}:${reference.targetPath.join("/")}`;
    if (!unique.has(identity)) unique.set(identity, reference);
  }
  return [...unique.values()];
}

function writtenUscSection(token, context = null, title = "") {
  const value = String(token || "").replace(/[–—]/g, "-");
  if (title && (context?.uscSections?.has(`${title}:${value}`) || context?.knownUscSections?.has(`${title}:${value}`))) return value;
  if (/^\d+[A-Za-z]+-\d+$/.test(value)) return value;
  const match = value.match(/^(\d+[A-Za-z]*)-(\d+[A-Za-z]*)$/);
  if (!match) return value;
  const leftDigits = match[1].match(/^\d+/)?.[0].length || 0;
  const rightDigits = match[2].match(/^\d+/)?.[0].length || 0;
  return rightDigits < leftDigits ? value : match[1];
}

function writtenCfrSection(token, context = null, title = "") {
  const value = String(token || "");
  if (title && (context?.cfrSections?.has(`${title}:${value}`) || context?.knownCfrSections?.has(`${title}:${value}`))) return value;
  const hyphen = value.lastIndexOf("-");
  if (hyphen < 0) return value;
  // A decimal CFR number followed by another section number is a range.
  // Treasury's compound identifiers contain parentheses before the dash.
  const decimalRange=value.match(/^\d+[A-Za-z]*\.(\d+)[A-Za-z]*-(\d+)/);
  if (!value.includes("(") && decimalRange && decimalRange[2].length>=decimalRange[1].length) return value.slice(0, hyphen);
  return value.slice(hyphen + 1).includes(".") ? value.slice(0, hyphen) : value;
}

// Hierarchy references have a part or part.subpart address, never a fabricated
// section number. A written CFR owner wins over a preceding statutory list.
function cfrHierarchyReferenceCandidates(text, context) {
  const input = String(text || ""), results = [];
  const add = (start, end, title, part, subpart = "") => {
    const section = String(part) + (subpart ? `.${subpart.toUpperCase()}` : "");
    results.push({ id: makeId(context, start, "explicit-cfr-hierarchy"), start, end, text: input.slice(start, end),
      family: "cfr", targetKind: "cfr", targetTitle: String(title), targetSection: section, targetPath: [],
      resolution: localCfrTarget(context, title, section, []) ? "local" : "official-source-only",
      officialUrl: ecfrSectionUrl(title, section), provenance: "deterministic-parser", ruleId: "explicit-cfr-hierarchy" });
  };
  const owner = /\b(\d+)\s*C\.?\s*F\.?\s*R\.?\s+(?:parts?\s+)?(\d+[A-Za-z]*)(?!\w|\.\w)/gi;
  for (const match of input.matchAll(owner)) {
    let end = match.index + match[0].length;
    const subpart = input.slice(end).match(/^\s*,?\s+subparts?\s+([A-Za-z]{1,2})\b/i);
    if (subpart) end += subpart[0].length;
    add(match.index, end, match[1], match[2], subpart?.[1]);
    if (subpart) {
      for (;;) {
        const next = input.slice(end).match(/^\s*(?:,\s*(?:(?:and|or)\s+)?|(?:and|or)\s+)([A-Za-z]{1,2})\b/i);
        if (!next || /^(?:of|or|in|to|as|at|by|on|is)$/i.test(next[1])) break;
        const start = end + next[0].lastIndexOf(next[1]);
        end += next[0].length;
        add(start, end, match[1], match[2], next[1]);
      }
    }
    // A title can govern a list of parts: “20 CFR parts 655 and 656”.
    if (!/\bparts?\b/i.test(match[0]) || subpart) continue;
    for (;;) {
      const next = input.slice(end).match(/^\s*(?:,\s*(?:(?:and|or)\s+)?|(?:and|or)\s+)(\d+[A-Za-z]*)(?!\w|\.\w)/i);
      if (!next || /^\s*(?:C\.?\s*F\.?\s*R\.?|U\.?\s*S\.?\s*C\.?|FR|Stat\.)\b/i.test(input.slice(end + next[0].length))) break;
      const start = end + next[0].lastIndexOf(next[1]);
      end += next[0].length;
      add(start, end, match[1], next[1]);
    }
  }
  // Reversed, fully qualified form: “subpart B of 20 CFR part 655”.
  for (const match of input.matchAll(/\bsubpart\s+([A-Za-z]{1,2})\s+of\s+(\d+)\s*C\.?\s*F\.?\s*R\.?\s+(?:part\s+)?(\d+[A-Za-z]*)(?!\w|\.\w)/gi)) {
    add(match.index, match.index + match[0].length, match[2], match[3], match[1]);
  }
  if (context.kind === "cfr") {
    for (const match of input.matchAll(/\bsubpart\s+([A-Za-z]{1,2})\s+of\s+(?:part\s+(\d+[A-Za-z]*)\s+of\s+this\s+title|this\s+part)\b/gi)) {
      const part = match[2] || context.part;
      if (part) add(match.index, match.index + match[0].length, context.title, part, match[1]);
    }
    for (const match of input.matchAll(/\bpart\s+(\d+[A-Za-z]*)(?:\s*,?\s+subpart\s+([A-Za-z]{1,2}))?\s+of\s+this\s+title\b/gi)) {
      add(match.index, match.index + match[0].length, context.title, match[1], match[2]);
    }
  }
  return results;
}

function explicitReferenceCandidates(text, context) {
  const input = String(text || "");
  const results = cfrHierarchyReferenceCandidates(input, context);
  const cfrTitleForSection = (match, section) => {
    const preceding = [...input.slice(0, match.index).matchAll(/\btitle\s+\d+\b/gi)].at(-1);
    const authority = preceding && EmbeddedReferences.readNumberedTitle(input, preceding.index);
    if (authority?.family === "cfr" && /^\s*,?\s*$/.test(input.slice(authority.end, match.index))) return authority.title;
    // A parallel citation in parentheses identifies the same named regulation;
    // require the printed section to agree before using its explicit title.
    const parallel = input.slice(match.index + match[0].length).match(/^\s+of\s+[^.;()]{1,160}\(\s*(\d+)\s+C\.?\s*F\.?\s*R\.?\s+(\d+[A-Za-z]*\.\d+[A-Za-z]*(?:-\d+[A-Za-z]*)?)(?:\s*\([A-Za-z0-9-]+\))*\s*\)/i);
    return parallel?.[2] === section ? parallel[1] : String(context.title || "");
  };
  const addMatches = (pattern, ruleId, build) => {
    for (const match of input.matchAll(pattern)) {
      const built = build(match);
      if (!built) continue;
      const start = match.index + (built.relativeStart || 0);
      const value = built.text || match[0].slice(built.relativeStart || 0, built.relativeEnd);
      results.push({
        id: makeId(context, start, ruleId),
        start,
        end: start + value.length,
        text: value,
        provenance: "deterministic-parser",
        ruleId,
        ...built,
        relativeStart: undefined,
        relativeEnd: undefined
      });
    }
  };

  // Subpart C of 8 CFR part 204 defines "Convention" as the 1993
  // Hague Adoption Convention. These verified article paths are external
  // treaty provisions, not statutory or regulatory paragraph addresses.
  if (context.kind === "cfr" && String(context.title) === "8" && /^204\.(?:30\d|31[0-4])$/.test(String(context.section))) {
    addMatches(/\barticle\s+(5|6)\((c|1)\)\s+of\s+the\s+Convention\b/gi, "embedded-named-instrument-section", match => {
      if (!new Set(["5:c", "6:1"]).has(`${match[1]}:${match[2]}`)) return null;
      return { family: "instrument", targetKind: "instrument", targetTitle: "Hague Adoption Convention, Article", targetSection: match[1], targetPath: [match[2]],
        resolution: "official-source-only", officialUrl: "https://www.hcch.net/en/instruments/conventions/full-text/?cid=69",
        citationNote: "The Convention of 29 May 1993 on Protection of Children and Co-operation in Respect of Intercountry Adoption, defined in 8 CFR 204.301." };
    });
  }
  if (context.kind === "cfr" && String(context.title) === "8" && ["208.13", "208.35", "235.15"].includes(String(context.section))) {
    addMatches(/\b(section\s+(3|4)\((b|d)\))\s+of\s+the\s+Presidential\s+Proclamation\s+of\s+June\s+3,\s+2024,\s+as\s+defined\s+in\s+(?:8\s+CFR\s+208\.13\(h\)|paragraph\s+\(h\)\s+of\s+this\s+section)/gi,
      "embedded-named-instrument-section", match => {
        if (!["3:b", "4:d"].includes(`${match[2]}:${match[3]}`)) return null;
        return { text: match[1], family: "instrument", targetKind: "instrument", targetTitle: "Proclamation 10773 (as amended September 27, 2024), §",
          targetSection: match[2], targetPath: [match[3]], resolution: "official-source-only",
          officialUrl: "https://www.govinfo.gov/content/pkg/DCPD-202400485/html/DCPD-202400485.htm",
          citationNote: "8 CFR 208.13(h) defines this as Proclamation 10773 as amended September 27, 2024. Proclamation 10817 left this provision unchanged; the official original proclamation contains its text." };
      });
  }

  addMatches(/\b(\d+)\s+U\.?\s*S\.?\s*C\.?\s*(?:§{1,2}\s*)?(\d+[A-Za-z]*(?:[–—-]\d+[A-Za-z]*)?)((?:\s*\([A-Za-z0-9-]+\))*)/gi, "explicit-usc", match => {
    if (!completeCitationAddressBoundary(input, match.index + match[0].length)) return null;
    const title = match[1], section = writtenUscSection(match[2], context, title), complete = section === match[2].replace(/[–—]/g, "-"), targetPath = complete ? pathTokens(match[3]) : [];
    const actAcronym = targetPath.length === 1 && /^[A-Z]{3,}$/.test(targetPath[0]) && !/^[IVXLCDM]+$/.test(targetPath[0]);
    if (actAcronym) targetPath.pop();
    // A trailing parenthetical year in a U.S. Code citation identifies the
    // edition (for example, "20 U.S.C. 1001(a)(2000)"), not a child unit.
    if (targetPath.length > 1 && /^(?:17|18|19|20)\d{2}$/.test(targetPath.at(-1))) targetPath.pop();
    const local = localUscTarget(context, title, section, targetPath);
    const sectionStart = match[0].indexOf(match[2]);
    const sourceText = complete && !actAcronym ? match[0] : match[0].slice(0, sectionStart + section.length);
    if (title === "12" && section === "1141j" && targetPath.join("/") === "g") {
      const commodity = agriculturalCommodityTarget(context);
      if (commodity) return { text: sourceText, ...commodity };
    }
    return { text: sourceText, family: "usc", targetKind: "usc", targetTitle: title, targetSection: section, targetPath, resolution: local ? "local" : "official-source-only", officialUrl: houseSectionUrl(title, section) };
  });
  addMatches(/\b(\d+)\s+C\.?\s*F\.?\s*R\.?\s*(?:(?:§{1,2}|sections?)\s*)?(\d+[A-Za-z]*(?:\.\d+[A-Za-z]*)?(?:\s*\([A-Za-z0-9-]+\))*-\d+(?:\.\d+)?[A-Za-z]*|\d+[A-Za-z]*(?:\.\d+[A-Za-z]*)?)((?:\s*\([A-Za-z0-9-]+\))*)/gi, "explicit-cfr", match => {
    const title = match[1], section = writtenCfrSection(match[2], context, title), targetPath = section === match[2] ? pathTokens(match[3]) : [];
    const local = localCfrTarget(context, title, section, targetPath);
    const sectionStart = match[0].indexOf(match[2]);
    const sourceText = section === match[2] ? match[0] : match[0].slice(0, sectionStart + section.length);
    return { text: sourceText, family: "cfr", targetKind: "cfr", targetTitle: title, targetSection: section, targetPath, resolution: local ? "local" : "official-source-only", officialUrl: ecfrSectionUrl(title, section) };
  });
  if (context.kind === "cfr") addMatches(/§{1,2}\s*(\d+[A-Za-z]*(?:\.\d+[A-Za-z]*)?(?:\s*\([A-Za-z0-9-]+\))*-\d+(?:\.\d+)?[A-Za-z]*|\d+[A-Za-z]*(?:\.\d+[A-Za-z]*)?)((?:\s*\([A-Za-z0-9-]+\))*)/g, "explicit-cfr", match => {
    // A title-qualified “8 CFR § ...” is already consumed by the preceding
    // rule. This branch supplies the current CFR title for the overwhelmingly
    // common local form “§ 214.2(h)(1)” and its coordinated continuations.
    if (/\bC\.?\s*F\.?\s*R\.?\s*$/i.test(input.slice(Math.max(0, match.index - 18), match.index))) return null;
    const rawTitle = cfrTitleForSection(match, match[1]);
    const section = writtenCfrSection(match[1], context, rawTitle), title = section === match[1] ? rawTitle : cfrTitleForSection(match, section);
    if (!section.includes(".")) return null;
    const targetPath = section === match[1] ? pathTokens(match[2]) : [];
    const local = localCfrTarget(context, title, section, targetPath);
    const sectionStart = match[0].indexOf(match[1]);
    const sourceText = section === match[1] ? match[0] : match[0].slice(0, sectionStart + section.length);
    return { text: sourceText, family: "cfr", targetKind: "cfr", targetTitle: title, targetSection: section, targetPath, resolution: local ? "local" : "official-source-only", officialUrl: ecfrSectionUrl(title, section) };
  });
  if (context.kind === "cfr") addMatches(/\b(?:sections?|paragraphs?)\s+(\d+[A-Za-z]*\.\d+[A-Za-z]*(?:\s*\([A-Za-z0-9-]+\))*-\d+(?:\.\d+)?[A-Za-z]*|\d+[A-Za-z]*\.\d+[A-Za-z]*)((?:\s*\([A-Za-z0-9-]+\))*)/gi, "explicit-cfr", match => {
    if (/\bC\.?\s*F\.?\s*R\.?\s*$/i.test(input.slice(Math.max(0, match.index - 18), match.index))) return null;
    const rawTitle = cfrTitleForSection(match, match[1]);
    const section = writtenCfrSection(match[1], context, rawTitle), title = section === match[1] ? rawTitle : cfrTitleForSection(match, section);
    const targetPath = section === match[1] ? pathTokens(match[2]) : [];
    const local = localCfrTarget(context, title, section, targetPath);
    const sectionStart = match[0].indexOf(match[1]);
    const sourceText = section === match[1] ? match[0] : match[0].slice(0, sectionStart + section.length);
    return { text: sourceText, family: "cfr", targetKind: "cfr", targetTitle: title, targetSection: section, targetPath, resolution: local ? "local" : "official-source-only", officialUrl: ecfrSectionUrl(title, section) };
  });
  if (context.kind === "cfr") addMatches(/\b(?:in|under)\s+(\d+[A-Za-z]*\.\d+[A-Za-z]*)((?:\([A-Za-z0-9-]+\))+)/gi, "explicit-cfr", match => {
    const title = String(context.title || ""), section = match[1], targetPath = pathTokens(match[2]);
    if (!localCfrTarget(context, title, section, targetPath) || /^\s+of\b/i.test(input.slice(match.index + match[0].length))) return null;
    return { relativeStart: match[0].indexOf(section), family: "cfr", targetKind: "cfr", targetTitle: title, targetSection: section,
      targetPath, resolution: "local", officialUrl: ecfrSectionUrl(title, section) };
  });
  addMatches(/\bINA\s*(?:§{1,2}|sections?|secs?\.)?\s*(?:(\d+[A-Za-z-]*)|\((\d+[A-Za-z-]*)\))((?:\s*\([A-Za-z0-9-]+\))*)/gi, "explicit-ina", match => {
    if (!completeCitationAddressBoundary(input, match.index + match[0].length)) return null;
    const inaSection = match[1] || match[2], inaPath = pathTokens(match[3]);
    return inaReferenceTarget(context, inaSection, inaPath);
  });
  addMatches(/\bsections?\s+(\d+[A-Za-z-]*)((?:\s*\([A-Za-z0-9-]+\))*)\s+INA\b/gi, "explicit-ina", match => inaReferenceTarget(context, match[1], pathTokens(match[2])));
  addMatches(/Pub(?:lic)?\.?\s+L(?:aw)?\.?\s+(\d+)[–—-](\d+)\b/gi, "explicit-public-law", match => ({
    family: "public-law", targetKind: "public-law", targetCongress: match[1], targetLaw: match[2], targetPath: [], resolution: "official-source-only", officialUrl: `https://www.govinfo.gov/app/details/PLAW-${match[1]}publ${match[2]}`
  }));
  addMatches(/\b(\d+[A-Za-z]?)\s+Stat\.?\s+([\d,]+(?:[–—-]\d+)?)\b/gi, "explicit-statutes-at-large", match => ({
    family: "statutes-at-large", targetKind: "statutes-at-large", targetVolume: match[1], targetPage: match[2].replace(/,/g, ""), targetPath: [], resolution: "official-source-only",
    officialUrl: /[–—-]/.test(match[2]) ? `https://www.govinfo.gov/app/details/STATUTE-${match[1]}` : `https://www.govinfo.gov/app/details/STATUTE-${match[1]}/STATUTE-${match[1]}-Pg${match[2].replace(/,/g, "")}`,
    ...(/[–—-]/.test(match[2]) ? {citationNote:"The citation spans printed pages. The official link opens the containing Statutes at Large volume."} : {})
  }));
  addMatches(/\b(\d+)\s+(?:Fed\.?\s+Reg\.?|F\.?R\.?)\s+([\d,]+)\b/gi, "explicit-federal-register", match => ({
    family: "federal-register", targetKind: "federal-register", targetVolume: match[1], targetPage: match[2].replace(/,/g, ""), targetPath: [], resolution: "official-source-only", officialUrl: govInfoSearchUrl(match[0])
  }));
  return results;
}

function bareSectionReferenceCandidates(text, context) {
  if (context.kind !== "usc") return [];
  const input = String(text || "");
  const results = [];
  const numberedLists = EmbeddedReferences.parseNumberedSectionReferences(input);
  const pattern = /\bsection\s+(\d+[A-Za-z]+[–—-]\d+[A-Za-z]*|\d{3,5}[A-Za-z-]*)((?:\s*\([A-Za-z0-9-]+\))*)/gi;
  for (const [index, match] of [...input.matchAll(pattern)].entries()) {
    const section = String(match[1]).replace(/[–—]/g, "-");
    const writtenPath = pathTokens(match[2]);
    const trailingText = input.slice(match.index + match[0].length);
    const actOwner = writtenActOwner(trailingText);
    // An explicitly named instrument outranks a coincidentally matching USC number.
    if (/^\s+of\s+(?:Ex\.\s*Ord\.\s*No\.|Executive\s+Order)\s*\d/i.test(trailingText)) continue;
    const titleContainer = trailingText.replace(/^\s*\[[^\]]+\]/,'').match(/^(?:\s*(?:,\s*(?:(?:and|or)\s+)?|(?:and|or)\s+)(?:\d+[A-Za-z]*(?:\([^()]+\))*|(?:\([^()]+\))+))*(?:\s+et\s+seq\.)?\s+of\s+(?:title\s+(\d+)|(such)\s+title|(this)\s+title)\b/i);
    const precedingTitle = titleContainer?.[2] ? [...input.slice(Math.max(0, match.index - 350), match.index).matchAll(/\btitle\s+(\d+)\b/gi)].at(-1)?.[1] : null;
    const editorialBracket = input.lastIndexOf("[", match.index) > input.lastIndexOf("]", match.index) && input.indexOf("]", match.index) >= 0;
    // The section-list grammar can carry qualifiers such as “or as described
    // in section”. Its explicit shared title outranks an indexed same-number
    // section in the source title, even when the shorter suffix regex stops.
    const listOwner = numberedLists.find(candidate => candidate.start === match.index &&
      candidate.members[0]?.end === match.index + match[0].length)?.scope;
    const explicitTitle = (listOwner?.type === "numbered-title" ? listOwner.title : "") || titleContainer?.[1] || precedingTitle || (titleContainer?.[3] && (!context.quotedScope || editorialBracket) ? String(context.title || 8) : "");
    let target = null;
    let ruleId = "context-bare-usc-section";
    const enclosingSection = trailingText.match(/^\s+of\s+(section\s+\d)/i);
    if (enclosingSection) {
      const nested = EmbeddedReferences.parseNumberedSectionReferences(trailingText)[0];
      if (nested?.scope.type === "public-law" && nested.members.length === 1) {
        const parent = nested.members[0];
        target = { family: "public-law", targetKind: "public-law", targetCongress: nested.scope.congress, targetLaw: nested.scope.law,
          targetPath: [...(nested.scope.containers || []), `s${parent.section}`, ...(parent.tokens || []), `s${section}`, ...writtenPath],
          resolution: "official-source-only", officialUrl: `https://www.govinfo.gov/app/details/PLAW-${nested.scope.congress}publ${nested.scope.law}` };
        ruleId = "embedded-named-act-section";
      }
    }
    const coordinatedOwner = context.coordinatedSectionOwners?.get(match.index);
    if (coordinatedOwner?.type === "named-act") {
      target = namedActTarget(coordinatedOwner.actName, { section, tokens: writtenPath }, context);
      ruleId = "embedded-named-act-section";
    }
    const definedOwner = !actOwner && context.definedActSections?.find(owner => owner.section === section.toLowerCase() && owner.start <= match.index && owner.end > match.index);
    if (definedOwner) {
      target = namedActTarget(definedOwner.actName, { section, tokens: writtenPath }, context);
      ruleId = "embedded-named-act-section";
    }
    const classifiedActTarget = context.actSectionTargets?.get(`${section.toLowerCase()}:${writtenPath.map(t=>t.toLowerCase()).join('/')}`);
    if (!target && !explicitTitle && classifiedActTarget && (!actOwner || actOwner !== "other-act")) {
      target = referenceFieldsForTarget(context, classifiedActTarget);
      ruleId = "embedded-named-act-section";
    }
    if (actOwner) {
      // “section 403(a)(39) of act June 27, 1952” is the source Act's
      // repeal clause, regardless of whether former 8 U.S.C. 403 is indexed.
      // The same note identifies that Act as ch. 477, 66 Stat. 163; GovInfo
      // identifies ch. 477 as Public Law 82-414.
      const identifiedIna1952 = actOwner === "june 27, 1952" &&
        /\bact\s+June\s+27,\s*1952,\s*ch\.\s*477,\s*66\s+Stat\.\s*163\b/i.test(input);
      if (!identifiedIna1952 && !target) continue;
      if (identifiedIna1952) {
      target = { family: "public-law", targetKind: "public-law", targetCongress: "82", targetLaw: "414",
        targetPath: [`s${section}`, ...writtenPath], resolution: "official-source-only",
        officialUrl: "https://www.govinfo.gov/app/details/PLAW-82publ414" };
      ruleId = "context-bare-historical-act-section";
      }
    }
    if (!target && explicitTitle) {
      target = { family: "usc", targetKind: "usc", targetTitle: explicitTitle, targetSection: section, targetPath: writtenPath,
        resolution: localUscTarget(context, explicitTitle, section, writtenPath) ? "local" : "official-source-only", officialUrl: houseSectionUrl(explicitTitle, section) };
      ruleId = "context-bare-trailing-title-section";
    }
    if (!target && context.quotedScope) {
      // A publisher's adjacent recodification is explicit authority. Do not
      // mistake the amending Act for the Act being discussed in its quotation.
      const parallel = /^\s*[\[(]\s*(?:(?:now|former)\s+)?\d+\s+U\.?\s*S\.?\s*C\.?/i.test(trailingText)
        ? immediateBracketedParallelTargets({ end: match.index + match[0].length, members: [{}] }, input)[0] : null;
      const editorial = trailingText.match(/^\s*\[\s*(?:subsec(?:tion)?\.?)\s*((?:\([A-Za-z0-9-]+\))+)\s+of\s+this\s+section\s*\]/i);
      const editorialTarget = context.section && (editorial || /^\s*\[\s*this\s+section\s*\]/i.test(trailingText))
        ? { family: "usc", title: String(context.title || "8"), section: String(context.section), path: editorial ? pathTokens(editorial[1]) : [] } : null;
      const quotedTarget = parallel || editorialTarget || enclosingAuthoritySectionTarget(context, section, writtenPath);
      if (!quotedTarget) continue;
      target = referenceFieldsForTarget(context, quotedTarget);
      ruleId = "context-bare-historical-act-section";
    }
    const allowBareSameTitleUsc = !(context.unreviewedExtendedTitle && context.positiveLaw === false);
    if (!target && allowBareSameTitleUsc && !context.historicalUscSource && context.uscSections?.has(`${context.title || 8}:${section}`)) {
      const targetPath = canonicalLocalUscPath(context, String(context.title || 8), section, writtenPath);
      target = {
        family: "usc", targetKind: "usc", targetTitle: String(context.title || 8), targetSection: section, targetPath,
        resolution: localUscTarget(context, String(context.title || 8), section, targetPath) ? "local" : "official-source-only",
        officialUrl: houseSectionUrl(String(context.title || 8), section)
      };
    } else if (!target) {
      const exactKey = `${section.toLowerCase()}:${writtenPath.map(token => token.toLowerCase()).join("/")}`;
      const historical = context.actSectionTargets?.get(exactKey);
      if (historical) {
        target = referenceFieldsForTarget(context, historical);
        ruleId = "context-bare-historical-act-section";
      } else {
        const suffix = input.slice(match.index + match[0].length, Math.min(input.length, match.index + match[0].length + 220));
        // A written current-title/container qualifier owns this citation.
        // Do not jump across it to a later citation's numbered title.
        const currentTitleList=suffix.match(/^[^.;!?]{0,190}?\bof\s+this\s+title\b/i);
        const numberedTitle = !currentTitleList && suffix.match(/^[^.;!?]{0,190}?\bof\s+title\s+(\d+)\b/i);
        if (currentTitleList) {
          const title=String(context.title||'8');
          target={family:'usc',targetKind:'usc',targetTitle:title,targetSection:section,targetPath:writtenPath,
            resolution:localUscTarget(context,title,section,writtenPath)?'local':'official-source-only',officialUrl:houseSectionUrl(title,section)};
          ruleId='context-bare-trailing-title-section';
        }
        if (numberedTitle) {
          const title = numberedTitle[1];
          target = {
            family: "usc", targetKind: "usc", targetTitle: title, targetSection: section, targetPath: writtenPath,
            resolution: localUscTarget(context, title, section, writtenPath) ? "local" : "official-source-only",
            officialUrl: houseSectionUrl(title, section)
          };
          ruleId = "context-bare-trailing-title-section";
        }
      }
    }
    if (!target) continue;
    results.push({
      id: makeId(context, match.index, ruleId, index), start: match.index, end: match.index + match[0].length,
      text: match[0], ...target, provenance: "deterministic-context", ruleId
    });
  }
  for (const [index, match] of [...input.matchAll(/\b(\d{3,5}[A-Za-z-]*)((?:\s*\([A-Za-z0-9-]+\))+)/g)].entries()) {
    if (context.quotedScope || (context.unreviewedExtendedTitle && context.positiveLaw === false)) continue;
    if (/\b(?:section|sections|INA|U\.?\s*S\.?\s*C\.?|C\.?\s*F\.?\s*R\.?)\s*$/i.test(input.slice(Math.max(0, match.index - 24), match.index))) continue;
    if (!/(?:\b(?:and|or)|,)\s*$/i.test(input.slice(Math.max(0, match.index - 18), match.index))) continue;
    const section = String(match[1]).replace(/[–—]/g, "-");
    const writtenPath = pathTokens(match[2]);
    if (context.historicalUscSource || !context.uscSections?.has(`${context.title || 8}:${section}`)) continue;
    const targetPath = canonicalLocalUscPath(context, String(context.title || 8), section, writtenPath);
    if (!localUscTarget(context, String(context.title || 8), section, targetPath)) continue;
    results.push({
      id: makeId(context, match.index, "context-bare-usc-address", index), start: match.index, end: match.index + match[0].length,
      text: match[0], family: "usc", targetKind: "usc", targetTitle: String(context.title || 8), targetSection: section, targetPath,
      resolution: "local", officialUrl: houseSectionUrl(String(context.title || 8), section), provenance: "deterministic-context", ruleId: "context-bare-usc-address"
    });
  }
  return results;
}

function repeatedInstrumentActReferences(text, context) {
  if (!context.distinctInstrument && !context.quotedScope) return [];
  const input = String(text || "");
  // Ownership can be established later in the same quotation, or by an
  // anaphoric citation to an Act already named in that quotation. Keep the
  // evidence inside this quote; never borrow it from a neighbouring note.
  let ownershipText = input;
  for (const match of input.matchAll(/\(\s*(?:or|and)\s+section\s+\d/gi)) {
    const end = balancedParentheticalEnd(input, match.index);
    if (end < 0) continue;
    const body = input.slice(match.index + 1, end - 1);
    const citation = body.match(/^\s*(?:or|and)\s+section\s+\d+[A-Za-z]*(?:\([A-Za-z0-9-]+\))*/i);
    if (!citation) continue;
    ownershipText = ownershipText.slice(0, match.index) + " " + citation[0] +
      " ".repeat(end - match.index - citation[0].length - 1) + ownershipText.slice(end);
  }
  const named = EmbeddedReferences.parseNumberedSectionReferences(ownershipText).map(candidate => {
    if (candidate.scope.type === "named-act") return candidate;
    if (!["such-act", "that-act"].includes(candidate.scope.type)) return null;
    const actName = namedActNameBefore(input, candidate.start, context);
    return actName ? { ...candidate, scope: { ...candidate.scope, type: "named-act", actName } } : null;
  }).filter(Boolean);
  const results = [];
  for (const match of input.matchAll(/\bsections?\s+(?=\d)/gi)) {
    const parsed = parseInaActCitationPrefix(input, match.index);
    if (!parsed || /^\s+of\s+(?!(?:such|that)\s+Act\b)/i.test(input.slice(parsed.end))) continue;
    let section = "", previousPath = [];
    for (const citation of parsed.citations) {
      if (!citation.relative) section = citation.inaSection;
      const owners = named.filter(candidate => candidate.members.some(member => member.section === section));
      const ownerNames = new Set(owners.map(candidate => canonicalActName(candidate.scope.actName).toLowerCase()));
      if (ownerNames.size !== 1 || !section) continue;
      // A declared internal section with that number defeats the shorthand.
      if (new RegExp(`\\b(?:Sec\\.|Section)\\s+${section}\\.(?:\\s|$)`, "i").test(input)) continue;
      const path = citation.relative ? resolvedInaContinuationPath(context, section, previousPath, citation.path) : citation.path;
      if (!path) continue;
      previousPath = path;
      const target = namedActTarget(owners.at(-1).scope.actName, { section, tokens: path }, context);
      if (!target || target.family === "unknown") continue;
      results.push({ id: makeId(context, citation.start, "embedded-named-act-section"), start: citation.start, end: citation.end,
        text: input.slice(citation.start, citation.end), ...target, resolution: target.resolution || "official-source-only", provenance: "deterministic-context", ruleId: "embedded-named-act-section" });
    }
  }
  return results;
}

function writtenActOwner(trailingText) {
  const text = String(trailingText || "");
  const dated = text.match(/^\s+of\s+act\s+([A-Z][a-z]+\s+\d{1,2},\s*\d{4})\b/i);
  if (dated) return dated[1].replace(/\s+/g, " ").toLowerCase();
  return /^\s+of\s+(?:(?:this|that|such|the)\s+Act\b|(?:the\s+)?(?:[A-Z][A-Za-z0-9’'&,-]*\s+){1,14}Act\b|(?:Public\s+Law|Pub\.\s*L\.)\s+\d)/i.test(text) ? "other-act" : "";
}

function sourceCreditContainerPath(text) {
  const path = [];
  for (const match of String(text || '').matchAll(/\b(div(?:ision)?|subdiv(?:ision)?|title)\.?\s+([A-Z0-9]+)\b/gi)) {
    const kind = /^subdiv/i.test(match[1]) ? 'subdivision' : /^div/i.test(match[1]) ? 'division' : 'title';
    if (kind === 'division') path.length = 0;
    else {
      const index = path.findIndex(token => kind === 'subdivision' ? /^(?:subdivision|title)-/.test(token) : /^title-/.test(token));
      if (index >= 0) path.length = index;
    }
    path.push(`${kind}-${match[2].toUpperCase()}`);
  }
  return path;
}

function sourceAuthoritySectionCandidates(text, context, anchorReferences = []) {
  const input = String(text || "");
  const results = [];
  if (!EmbeddedReferences?.parseUnitList) return results;
  const authorities = [...(anchorReferences || [])].filter(reference => ["public-law", "statutes-at-large"].includes(reference.family));
  const numberedSectionParses = EmbeddedReferences.parseNumberedSectionReferences?.(input) || [];

  // Appropriations and authorization acts often enact a separately numbered
  // title through an outer section. The bracket preserves that inner address;
  // it is not merely an editorial description of the outer section.
  for (const bracket of input.matchAll(/\[((?:(?:sub)?div(?:ision)?\.?\s+[A-Z0-9]+\s*,?\s*)?title\s+[IVXLCDM0-9]+\s*,?\s*)(?=§{1,2}|sections?\s)/gi)) {
    const listStart = bracket.index + bracket[0].length;
    const close = input.indexOf("]", listStart);
    const parsed = parseInaActCitationPrefix(input, listStart);
    if (close < 0 || !parsed || parsed.end > close) continue;
    const following = authorities.find(reference => reference.family === "public-law" && reference.start >= close &&
      /^\]\s+of\s*$/i.test(input.slice(close, reference.start)));
    const preceding = authorities.filter(reference => reference.family === "public-law" && reference.end <= bracket.index &&
      /^[\s,]*(?:§{1,2}|sections?)\s*\d+[A-Za-z]*(?:\s*\([A-Za-z0-9]+\))*\s*$/i.test(input.slice(reference.end, bracket.index))).at(-1);
    const authority = following || preceding;
    if (!authority) continue;
    const containers = sourceCreditContainerPath(bracket[1]);
    let section = "", previousPath = [];
    for (const [index, member] of parsed.citations.entries()) {
      if (!member.relative) section = member.inaSection;
      const path = member.relative ? sourceCreditContinuationPath(context, section, previousPath, member.path) : member.path;
      if (!path) break;
      previousPath = path;
      const start = member.start + (index === 0 ? input.slice(member.start, member.end).search(/\d/) : 0);
      results.push({id:makeId(context,start,"source-authority-section-list",index),start,end:member.end,text:input.slice(start,member.end),
        family:"public-law",targetKind:"public-law",targetCongress:authority.targetCongress,targetLaw:authority.targetLaw,
        targetPath:[...containers,`s${section}`,...path],resolution:"official-source-only",officialUrl:authority.officialUrl,
        provenance:"deterministic-source-authority",ruleId:"source-authority-section-list"});
    }
  }

  for (const authority of authorities.filter(reference=>reference.family==='public-law'&&reference.ruleId==='explicit-public-law')) {
    const lead=input.slice(authority.end).match(/^\s*,\s*(?:(?:(?:sub)?div(?:ision)?\.?\s+[A-Z0-9]+|title\s+[IVXLCDM0-9]+)\s*,\s*)*(?=§{1,2}|sections?\s)/i);
    if (!lead) continue;
    const firstStart=authority.end+lead[0].length;
    const starts=[firstStart];
    let end=parseInaActCitationPrefix(input,firstStart)?.end;
    while (end) {
      const next=input.slice(end).match(/^\s*,\s*(?:(?:(?:sub)?div(?:ision)?\.?\s+[A-Z0-9]+|title\s+[IVXLCDM0-9]+)\s*,\s*)+(?=§{1,2}|sections?\s)/i);
      if (!next) break;
      const start=end+next[0].length;
      starts.push(start);
      end=parseInaActCitationPrefix(input,start)?.end;
    }
    for (const listStart of starts) {
    const parsed=parseInaActCitationPrefix(input,listStart);
    const containers=sourceCreditContainerPath(input.slice(authority.end,listStart));
    let section='',previousPath=[];
    for (const [index,member] of (parsed?.citations||[]).entries()) {
      if (!member.relative) section=member.inaSection;
      const targetPath=member.relative ? sourceCreditContinuationPath(context,section,previousPath,member.path) : member.path;
      if (!targetPath) break;
      previousPath=targetPath;
      const start=member.start+(index===0 ? input.slice(member.start,member.end).search(/\d/) : 0);
      results.push({id:makeId(context,start,'source-authority-section-list',index),start,end:member.end,text:input.slice(start,member.end),
        family:'public-law',targetKind:'public-law',targetCongress:authority.targetCongress,targetLaw:authority.targetLaw,
        targetPath:[...containers,`s${section}`,...targetPath],resolution:'official-source-only',officialUrl:authority.officialUrl,
        provenance:'deterministic-source-authority',ruleId:'source-authority-section-list'});
    }
    }
  }

  // A coordinated source citation can put its authority after the complete
  // section list: “sections 101(6) and 106, Division A, Title I of the ...
  // Act, Public Law 118-83.”  Parse the list as one grammar production so the
  // trailing authority and its written containers govern every member.  This
  // must run independently of the current CFR's default Act (often the INA).
  const coordinatedAuthorityLeads = context.kind === "cfr"
    ? [...input.matchAll(/\bsections\s+(?=\d+[A-Za-z-]*(?:\s*\(|\b))/gi)]
    : [];
  for (const [candidateIndex, lead] of coordinatedAuthorityLeads.entries()) {
    if (numberedSectionParses.some(candidate => candidate.start <= lead.index && candidate.end > lead.index &&
      ["public-law", "named-act", "named-instrument"].includes(candidate.scope?.type))) continue;
    const parsed = parseInaActCitationPrefix(input, lead.index);
    if (!parsed?.citations?.length) continue;
    const following = authorities
      .filter(reference => reference.family === "public-law" && reference.start >= parsed.end && reference.start - parsed.end <= 360)
      .filter(reference => !/[;.!?]/.test(input.slice(parsed.end, reference.start)))
      .filter(reference => !/\bto\s+sections?\b/i.test(input.slice(parsed.end, reference.start)))
      .filter(reference => !/\bof\s+(?:such|this|that|the)\s+Act\b/i.test(input.slice(parsed.end, reference.start)))
      .sort((left, right) => left.start - right.start)[0];
    const authority = packedTargetBase(following);
    if (!authority) continue;
    const bridge = input.slice(parsed.end, following.start);
    const containers = namedActContainerPath(bridge.replace(/^[\s,]+/, ""));
    let currentSection = "";
    let previousPath = [];
    for (const [memberIndex, citation] of parsed.citations.entries()) {
      let section = String(citation.inaSection || "");
      let targetPath = (citation.path || []).map(String);
      if (citation.relative) {
        if (!currentSection) break;
        section = currentSection;
        targetPath = sourceCreditContinuationPath(context, section, previousPath, targetPath);
        if (!targetPath) break;
      }
      if (!section) break;
      currentSection = section;
      previousPath = targetPath;
      results.push({
        id: makeId(context, citation.start, "source-authority-section-list", candidateIndex * 100 + memberIndex),
        start: citation.start,
        end: citation.end,
        text: input.slice(citation.start, citation.end),
        family: "public-law",
        targetKind: "public-law",
        targetCongress: authority.title,
        targetLaw: authority.section,
        targetPath: [...(authority.path || []), ...containers, `s${section}`, ...targetPath],
        resolution: "official-source-only",
        officialUrl: `https://www.govinfo.gov/app/details/PLAW-${authority.title}publ${authority.section}`,
        provenance: "deterministic-source-authority",
        ruleId: "source-authority-section-list"
      });
    }
  }
  for (const [candidateIndex, match] of [...input.matchAll(/(?:§{1,2}|\bsecs?\.|\bsections?)\s*(\d+[A-Za-z]*)((?:\s*\([A-Za-z0-9-]+\))+)/gi)].entries()) {
    const section = String(match[1]);
    const firstPath = pathTokens(match[2]);
    const start = match.index + match[0].indexOf(match[1]);
    const end = match.index + match[0].length;
    if (results.some(reference=>reference.start===start&&reference.end===end)) continue;
    if (writtenActOwner(input.slice(end))) continue;
    const repeated=results.filter(reference=>reference.family==='public-law'&&reference.end<match.index&&match.index-reference.end<400&&
      canonicalPath(reference.targetPath).endsWith(canonicalPath([`s${section}`,...firstPath]))&&
      /\b(?:amendment\s+made\s+by|insofar\s+as|renumbered|redesignated)\s+$/i.test(input.slice(reference.end,match.index))).at(-1);
    if (repeated) {
      results.push({...repeated,id:makeId(context,start,'source-authority-section',candidateIndex),start,end,text:input.slice(start,end)});
      continue;
    }
    if (numberedSectionParses.some(candidate=>candidate.start<=match.index&&candidate.end>=end&&['public-law','named-act','named-instrument'].includes(candidate.scope.type))) continue;
    const preceding = authorities
      .filter(reference => reference.family === "public-law" && reference.end <= match.index && match.index - reference.end <= 180)
      .filter(reference => !/[;!?]/.test(input.slice(reference.end, match.index)))
      .filter(reference => !/[“”"]|\b(?:substituted|struck|inserted|provided|authorized|amended|enacted|defined|referred)\b/i.test(input.slice(reference.end, match.index)))
      .sort((left, right) => left.end - right.end).at(-1);
    const following = authorities
      .filter(reference => reference.start >= end && reference.start - end <= 260)
      .filter(reference => !/[;.!?]/.test(input.slice(end, reference.start)))
      .filter(reference => !/\b(?:is|was|were|shall|provided|substituted|amended|included|effective)\b/i.test(input.slice(end, reference.start)))
      .sort((left, right) => left.start - right.start)[0];
    const authority = packedTargetBase(preceding || following);
    if (!authority) continue;
    const precedingBridge=preceding ? input.slice(preceding.end,match.index) : '';
    const writtenContainers = preceding ? sourceCreditContainerPath(precedingBridge)
      : following ? namedActContainerPath(input.slice(end, following.start).replace(/^[\s,]+/, "")) : [];
    const fields = path => authority.family === "public-law"
      ? {
        family: "public-law", targetKind: "public-law", targetCongress: authority.title, targetLaw: authority.section,
        targetPath: [...(authority.path || []), ...writtenContainers, `s${section}`, ...path], resolution: "official-source-only",
        officialUrl: `https://www.govinfo.gov/app/details/PLAW-${authority.title}publ${authority.section}`
      }
      : {
        family: "statutes-at-large", targetKind: "statutes-at-large", targetVolume: authority.title, targetPage: authority.section,
        targetPath: [`section-${section}`, ...path], resolution: "official-source-only",
        officialUrl: embeddedOfficialUrl(authority)
      };
    results.push({
      id: makeId(context, start, "source-authority-section", candidateIndex), start, end, text: input.slice(start, end),
      ...fields(firstPath), provenance: "deterministic-source-authority", ruleId: "source-authority-section"
    });
    const tail = input.slice(end, Math.min(input.length, end + 180));
    const connector = tail.match(/^\s*(?:,\s*(?:(?:and|or)\s+)?|(?:and|or)\s+)(?=\()/i);
    const list = connector ? EmbeddedReferences.parseUnitList(input, end + connector[0].length) : null;
    let previousPath = firstPath;
    for (const [memberIndex, member] of (list?.members || []).entries()) {
      const targetPath = sourceCreditContinuationPath(context, section, previousPath, member.tokens || []);
      if (!targetPath) continue;
      previousPath = targetPath;
      results.push({
        id: makeId(context, member.start, "source-authority-section-continuation", memberIndex),
        start: member.start, end: member.end, text: member.text, ...fields(targetPath),
        provenance: "deterministic-source-authority", ruleId: "source-authority-section-continuation"
      });
    }
  }
  return results;
}

function explicitCitationContinuationCandidates(text, context, baseReferences = []) {
  const input = String(text || "");
  const results = [];
  const bases = (baseReferences || [])
    .filter(reference => ["explicit-usc", "explicit-ina", "explicit-cfr", "context-bare-usc-section"].includes(reference.ruleId) && ["usc", "ina", "cfr"].includes(reference.family) && reference.targetSection)
    .sort((left, right) => left.end - right.end || left.start - right.start);
  for (const base of bases) {
    const cfrAuthorityList = context.kind === "cfr" && context.sourceField === "authority" && base.ruleId === "explicit-usc";
    let cursor = base.end;
    let currentSection = String(base.targetSection);
    let currentInaSection = String(base.inaSection || "");
    let previousPath = (base.targetPath || []).map(String);
    if (["usc", "cfr"].includes(base.family) && /^(?:17|18|19|20)\d{2}$/.test(previousPath.at(-1))) previousPath.pop();
    let referenceIndex = 0;
    // A written title designator commonly governs a complete authority list:
    // “6 U.S.C. 112(a)(2), 112(a)(3), 112(b)(1), 202” or
    // “8 U.S.C. 1182(m), (n), and (t)”.  Walk only the coordinated citation
    // grammar and stop at a semicolon or prose, so the title cannot leak into
    // a later authority.
    while (cursor < input.length && cursor - base.end < 1600) {
      const ignorable = input.slice(cursor).match(cfrAuthorityList ? /^\s+(?:(?:and\s+)?notes?\b|et\s+seq\.?\b)/i : /^\s+(?:note\b|et\s+seq\.?\b)/i);
      if (ignorable) cursor += ignorable[0].length;
      // Authority fields retain one USC title through parenthetical source
      // annotations and semicolons. A new explicit authority still stops the
      // run below; ordinary prose fields keep the narrower list grammar.
      if (cfrAuthorityList) {
        const open = cursor + (input.slice(cursor).match(/^\s*/)?.[0].length || 0);
        if (input[open] === "(") {
          let depth = 0, close = open;
          for (; close < input.length && close - open < 1600; close++) {
            if (input[close] === "(") depth++;
            if (input[close] === ")" && --depth === 0) { cursor = close + 1; break; }
          }
        }
      }
      const connector = input.slice(cursor).match(cfrAuthorityList
        ? /^\s*(?:[;,]\s*(?:(?:and\/or|and|or)\s+)?|[–—-]\s*|&\s*|(?:and\/or|and|or|through|to)\s+)/i
        : /^\s*(?:,\s*(?:(?:and\/or|and|or)\s+)?|[–—-]\s*|&\s*|(?:and\/or|and|or|through|to)\s+)/i);
      if (!connector) break;
      let memberStart = cursor + connector[0].length;
      const repeatedUnit = input.slice(memberStart).match(/^(?:(?:sections?|§{1,2})\s*)/i);
      if (repeatedUnit) memberStart += repeatedUnit[0].length;
      const remainder = input.slice(memberStart);
      if (/^(?:18|19|20)\d{2}\s+(?:ed(?:ition)?\.?)(?:\s|[.,;)]|$)/i.test(remainder)) break;
      // A new authority starts here, not another section of the preceding
      // authority (e.g. “8 U.S.C. 1188, 20 CFR part 655, subpart B”).
      if (/^\d+\s*(?:C\.?\s*F\.?\s*R\.?|U\.?\s*S\.?\s*C\.?|F\.?R\.?|Stat\.?|Op\.?\s*A\.?\s*G\.?)\b/i.test(remainder)) break;
      const compound = base.family === "cfr" && currentSection.match(/^(\d+[A-Za-z]*\.\d+[A-Za-z]*)\([^()]+\)-\d/)
        && remainder.match(/^(\([A-Za-z0-9]+\)-\d+(?:\.\d+)?[A-Za-z]*)((?:\s*\([A-Za-z0-9-]+\))*)/);
      const relative = !compound && remainder.match(/^((?:\([A-Za-z0-9-]+\))(?:\s*\([A-Za-z0-9-]+\))*)/);
      const absolute = base.family === "cfr"
        ? remainder.match(/^(\d+[A-Za-z]*(?:\.\d+[A-Za-z]*)?(?:\s*\([A-Za-z0-9-]+\))*-\d+(?:\.\d+)?[A-Za-z]*|\d+[A-Za-z]*(?:\.\d+[A-Za-z]*)?)((?:\s*\([A-Za-z0-9-]+\))*)/)
        : remainder.match(/^(\d+[A-Za-z]*(?:[–—-]\d+[A-Za-z]*)?)((?:\s*\([A-Za-z0-9-]+\))*)/);
      if (!relative && !absolute && !compound) break;
      if (absolute && !completeCitationAddressBoundary(remainder, absolute[0].length)) {
        const malformed = cfrAuthorityList && remainder.match(/^\d+[A-Za-z]+\d+(?=\s*[,;])/);
        if (malformed) { cursor = memberStart + malformed[0].length; continue; }
        break;
      }
      if (absolute && /^\s*,?\s*(?:Pub(?:lic)?\.?\s+L(?:aw)?\.?|[A-Z][^.;]{0,100}\bAct\b)/.test(remainder.slice(absolute[0].length))) break;
      let memberEnd;
      let sourceText;
      let targetPath;
      if (compound) {
        currentSection = currentSection.match(/^\d+[A-Za-z]*\.\d+[A-Za-z]*/)[0] + compound[1];
        targetPath = pathTokens(compound[2]);
        memberEnd = memberStart + compound[0].length;
        sourceText = compound[0];
      } else if (absolute) {
        const writtenSection = absolute[1];
        if (base.family === "ina") currentInaSection = writtenUscSection(writtenSection);
        else currentSection = base.family === "cfr" ? writtenCfrSection(writtenSection, context, String(base.targetTitle || "")) : writtenUscSection(writtenSection, context, String(base.targetTitle || ""));
        const inheritedCfrPart = base.family === "cfr" && String(base.targetSection).includes(".") && !currentSection.includes(".");
        if (inheritedCfrPart) currentSection = `${String(base.targetSection).split(".")[0]}.${currentSection}`;
        const normalizedSection = base.family === "ina" ? currentInaSection : currentSection;
        targetPath = inheritedCfrPart || normalizedSection === writtenSection.replace(/[–—]/g, "-") ? pathTokens(absolute[2]) : [];
        if (targetPath.length > 1 && /^(?:17|18|19|20)\d{2}$/.test(targetPath.at(-1))) targetPath.pop();
        memberEnd = memberStart + absolute[0].length;
        sourceText = inheritedCfrPart || normalizedSection === writtenSection.replace(/[–—]/g, "-") ? absolute[0] : absolute[0].slice(0, absolute[0].indexOf(writtenSection) + normalizedSection.length);
        memberEnd = memberStart + sourceText.length;
      } else {
        const tokens = pathTokens(relative[1]);
        if (["usc", "cfr"].includes(base.family) && tokens.length > 1 && /^(?:17|18|19|20)\d{2}$/.test(tokens.at(-1))) tokens.pop();
        targetPath = base.family === "ina"
          ? resolvedInaContinuationPath(context, currentInaSection, previousPath, tokens) || resolvedSectionContinuationPath(
            context, "8", String(context.inaMap?.get(currentInaSection.toLowerCase())?.uscSection || currentInaSection), previousPath, tokens
          )
          : base.family === "cfr"
          ? resolvedCfrContinuationPath(context, String(base.targetTitle || ""), currentSection, previousPath, tokens)
          : resolvedSectionContinuationPath(context, String(base.targetTitle || "8"), currentSection, previousPath, tokens);
        memberEnd = memberStart + relative[0].length;
        sourceText = relative[0];
      }
      if (!targetPath) break;
      // In older source text, "section 243 of this Act" names the enacted
      // Act, even when it follows a Code citation with the same number.
      if (context.historicalUscSource && absolute && repeatedUnit &&
          /^\s+of\s+(?:this|that|such|the)\s+Act\b/i.test(input.slice(memberEnd))) break;
      // A new, written owner ends the previous citation's authority scope:
      // "INA 201(b) & Section 2 of the ... Act" is not INA section 2.
      if (absolute && base.family !== "cfr" && /^\s+of\s+(?!(?:this|that|such)\b|the\s+Act\b|title\b)/i.test(input.slice(memberEnd))) break;
      previousPath = targetPath;
      const ruleId = `${base.ruleId === "explicit-ina" || base.family === "ina" ? "explicit-ina" : base.family === "cfr" ? "explicit-cfr" : "explicit-usc"}-continuation`;
      let target;
      if (base.family === "ina") target = inaReferenceTarget(context, currentInaSection, targetPath);
      else if (base.family === "cfr") {
        const title = String(base.targetTitle || ""), section = currentSection;
        target = {
          family: "cfr", targetKind: "cfr", targetTitle: title, targetSection: section, targetPath,
          resolution: localCfrTarget(context, title, section, targetPath) ? "local" : "official-source-only",
          officialUrl: ecfrSectionUrl(title, section)
        };
      } else {
        const title = String(base.targetTitle || ""), section = currentSection;
        target = {
          family: "usc", targetKind: "usc", targetTitle: title, targetSection: section, targetPath,
          resolution: localUscTarget(context, title, section, targetPath) ? "local" : "official-source-only",
          officialUrl: houseSectionUrl(title, section)
        };
      }
      const range = cfrAuthorityList && sourceText.match(/^(\d{3,})[-–—](\d{2,})$/);
      const rangeEnd = range && range[2].length < range[1].length ? range[1].slice(0, range[1].length - range[2].length) + range[2] : "";
      if (rangeEnd && Number(rangeEnd) >= Number(range[1]) && localUscTarget(context, base.targetTitle, range[1], []) && localUscTarget(context, base.targetTitle, rangeEnd, [])) {
        for (const [offset, text, section] of [[0,range[1],range[1]], [range[1].length+1,range[2],rangeEnd]]) results.push({
          id:makeId(context,memberStart+offset,ruleId,referenceIndex++), start:memberStart+offset,end:memberStart+offset+text.length,text,
          ...target,targetSection:section,targetPath:[],resolution:"local",officialUrl:houseSectionUrl(base.targetTitle,section),provenance:"deterministic-parser",ruleId
        });
        currentSection = rangeEnd;
        cursor = memberEnd;
        continue;
      }
      results.push({
        id: makeId(context, memberStart, ruleId, referenceIndex++), start: memberStart, end: memberStart + sourceText.length, text: sourceText,
        ...target, provenance: "deterministic-parser", ruleId
      });
      cursor = memberEnd;
    }
  }
  return results;
}

function targetFromHouseHref(href) {
  let match = String(href || "").match(/^\/us\/usc\/t([^/]+)\/s([^/]+)(?:\/(.*))?$/);
  if (match) return { family: "usc", title: match[1], section: match[2], path: match[3] ? match[3].split("/").filter(Boolean) : [] };
  match = String(href || "").match(/^\/us\/pl\/(\d+)\/(\d+)(?:\/(.*))?$/);
  if (match) return { family: "public-law", title: match[1], section: match[2], path: match[3] ? match[3].split("/").filter(Boolean) : [] };
  match = String(href || "").match(/^\/us\/stat\/([^/]+)\/([^/]+)(?:\/(.*))?$/);
  if (match) return { family: "statutes-at-large", title: match[1], section: match[2], path: match[3] ? match[3].split("/").filter(Boolean) : [] };
  return null;
}

function editorialCorrectionTarget(reference, footnote) {
  const noteText = String(footnote?.text || "");
  if (!/\bprobably should be\b/i.test(noteText)) return null;
  const linked = (footnote.uslmReferences || []).map(item => targetFromHouseHref(item.houseHref)).filter(Boolean);
  if (linked.length === 1) return linked[0];
  const publicLaw = noteText.match(/Public\s+Law\s+(\d+)[–—-](\d+)/i);
  if (publicLaw) return { family: "public-law", title: publicLaw[1], section: publicLaw[2], path: [] };
  if (reference.family !== "usc" && reference.family !== "ina") return null;
  const correctionText = noteText.slice(noteText.search(/\bprobably should be\b/i)).replace(/^.*?\bshould be\b\s*/i, "");
  if (/^[\s“"']*\(/.test(correctionText) && reference.targetSection) {
    const correctedAddress = correctionText.match(/^[\s“"']*((?:\([A-Za-z0-9-]+\))+)/)?.[1] || "";
    const correctedTokens = pathTokens(correctedAddress);
    const priorPath = [...(reference.targetPath || [])].map(String);
    const retained = Math.max(0, priorPath.length - correctedTokens.length);
    return {
      family: "usc",
      title: String(reference.targetTitle || "8"),
      section: String(reference.targetSection),
      path: correctedTokens.length ? [...priorPath.slice(0, retained), ...correctedTokens] : priorPath
    };
  }
  const citation = correctionText.match(/^(?:a\s+reference\s+to\s+)?(?:section\s+)?[“"'(]*(\d+[A-Za-z-]*)((?:\([A-Za-z0-9-]+\))*)/i);
  if (!citation) return null;
  return {
    family: "usc",
    title: String(reference.targetTitle || "8"),
    section: citation[1],
    path: pathTokens(citation[2])
  };
}

function applyHouseEditorialCorrection(reference, context) {
  const footnoteReference = (context.sourceFootnoteReferences || [])
    .filter(item => item.offset >= reference.end && item.offset - reference.end <= 12)
    .filter(item => /^[\s\])}.,;:]*$/.test(String(context.sourceText || "").slice(reference.end, item.offset)))
    .sort((left, right) => left.offset - right.offset)[0];
  if (!footnoteReference) return reference;
  const footnote = context.houseFootnotes?.get(footnoteReference.id);
  const target = editorialCorrectionTarget(reference, footnote);
  if (!target) return reference;
  context.editorialCorrectionUsage?.add(footnoteReference.id);
  if (reference.provenance === "house-uslm-ref") context.houseSourceEditorialCorrectionUsage?.add(footnoteReference.id);
  const corrected = {
    ...reference,
    ...referenceFieldsForTarget(context, target),
    provenance: "house-editorial-correction",
    ruleId: "house-editorial-correction",
    correctionFootnoteId: footnoteReference.id
  };
  delete corrected.houseHref;
  if (corrected.evidenceRecord) {
    corrected.evidenceRecord.ruleId = "house-editorial-correction";
    corrected.evidenceRecord.target = { family: target.family, title: target.title, section: target.section, path: [...target.path] };
    corrected.evidenceRecord.validation = {
      sectionExists: Boolean(target.section),
      pathExists: embeddedTargetExists(context, target),
      unitCompatible: true,
      unique: true
    };
  }
  return corrected;
}

function applyBracketedSourceCorrections(references, context) {
  const input = String(context.sourceText || "");
  const sorted = [...(references || [])].sort((left, right) => left.start - right.start || left.end - right.end);
  return (references || []).map(reference => {
    if (reference.family !== "usc" || !reference.targetSection) return reference;
    const correction = sorted.find(candidate => {
      if (candidate === reference || candidate.family !== "usc" || candidate.start < reference.end || candidate.start - reference.end > 12) return false;
      if (!['house-uslm-ref', 'explicit-usc'].includes(candidate.ruleId)) return false;
      if (String(candidate.targetTitle || "") === String(reference.targetTitle || "")) return false;
      if (String(candidate.targetSection || "").toLowerCase() !== String(reference.targetSection || "").toLowerCase()) return false;
      const leftPath = (reference.targetPath || []).map(token => String(token).toLowerCase());
      const rightPath = (candidate.targetPath || []).map(token => String(token).toLowerCase());
      if (leftPath.length !== rightPath.length || !leftPath.every((token, index) => token === rightPath[index])) return false;
      // The House source uses an immediately adjacent square bracket to
      // correct the preceding parenthetical citation, for example
      // “(3 U.S.C. 1154(b)) [8 U.S.C. 1154(b)]”. Do not infer corrections
      // across prose or from an unlabelled continuation.
      return /^\s*\)\s*\[\s*$/.test(input.slice(reference.end, candidate.start));
    });
    if (!correction) return reference;
    const target = packedTargetBase(correction);
    const corrected = {
      ...reference,
      ...referenceFieldsForTarget(context, target),
      provenance: "house-editorial-correction",
      ruleId: "source-bracket-editorial-correction",
      correctionSourceSpan: { start: correction.start, end: correction.end, text: correction.text }
    };
    delete corrected.houseHref;
    context.sourceBracketCorrectionUsage?.add(`${context.sourceId}:${reference.start}:${reference.end}`);
    return corrected;
  });
}

function correctTruncatedHouseCitations(existing, deterministic, context) {
  return (existing || []).map(reference => {
    if (reference.ruleId !== "house-uslm-ref") return reference;
    const replacement = (deterministic || []).find(candidate =>
      ["explicit-usc", "explicit-cfr"].includes(candidate.ruleId) && candidate.family === reference.family &&
      candidate.start === reference.start && (candidate.end > reference.end && candidate.text.startsWith(reference.text) ||
        candidate.end < reference.end && /^\d/.test(String(context.sourceText || "").slice(reference.end)) &&
        /[–—-]/.test(reference.targetSection || "") && reference.text.startsWith(candidate.text))
    );
    if (!replacement) return reference;
    context.houseTruncatedCitationCorrectionUsage?.add(`${context.sourceId}:${reference.start}:${reference.end}`);
    return {
      ...replacement,
      id: reference.id,
      provenance: "house-source-span-correction",
      ruleId: "house-source-span-correction",
      correctionSourceSpan: { start: reference.start, end: reference.end, text: reference.text }
    };
  });
}

function applyHistoricalSourceContext(references, context) {
  if (context.sourceKind !== "usc-note") return references;
  const input = String(context.sourceText || "");
  const sorted = [...(references || [])].sort((left, right) => left.start - right.start || left.end - right.end);
  const historical = new Set();
  const insideHistoricalBracket = reference => {
    const open = input.lastIndexOf("[", reference.start);
    const priorClose = input.lastIndexOf("]", reference.start);
    const close = input.indexOf("]", reference.end);
    if (open <= priorClose || close < 0) return false;
    return /\bformer\b|\bas\s+in\s+effect\b|\beffective\s+before\b/i.test(input.slice(open, close + 1));
  };
  for (const reference of sorted) {
    if (reference.family !== "usc" || !reference.targetSection) continue;
    const prefix = input.slice(Math.max(0, reference.start - 48), reference.start);
    const semicolon = input.indexOf(";", reference.end);
    const boundary = semicolon < 0 ? Math.min(input.length, reference.end + 300) : Math.min(semicolon + 1, reference.end + 300);
    const suffix = input.slice(reference.end, boundary);
    if (/\b(?:old|former)\s*$/i.test(prefix) || /\bunder\s+former\s+(?:section\s+)?$/i.test(prefix) || insideHistoricalBracket(reference) ||
        /\bas\s+in\s+effect\s+(?:before|as\s+of)\b|\beffective\s+before\b|\bimmediately\s+before\b/i.test(suffix)) {
      historical.add(reference);
    }
  }
  for (const reference of sorted) {
    if (historical.has(reference) || reference.family !== "usc" || !reference.targetSection) continue;
    const antecedent = sorted.filter(candidate => historical.has(candidate) && candidate.end <= reference.start &&
      String(candidate.targetTitle || "") === String(reference.targetTitle || "") &&
      String(candidate.targetSection || "").toLowerCase() === String(reference.targetSection || "").toLowerCase() &&
      reference.start - candidate.end <= 420).at(-1);
    if (!antecedent) continue;
    const bridge = input.slice(antecedent.end, reference.start);
    const followingContainer = input.slice(reference.end, reference.end + 64);
    const carriesSection = /\b(?:such|said)\s+\[?section\b/i.test(bridge) ||
      /^\s+of\s+(?:such|said)\s+\[?section\b/i.test(followingContainer);
    if (!/[.!?][”"')\]]*\s+[A-Z]/.test(bridge) && carriesSection) historical.add(reference);
  }
  return (references || []).map(reference => historical.has(reference)
    ? { ...reference, forceOfficial: true, resolution: "official-source-only" }
    : reference);
}

// A quoted provision retains its own law even when its introduction names the
// later law that added it. References inside the quotation do not redefine it.
function amendmentSourceAuthority(input, offset, authorities, context) {
  if (context.quotedScope?.authority?.family === "public-law") {
    const owner = context.quotedScope.authority;
    return { family: "public-law", targetCongress: owner.title, targetLaw: owner.section, targetPath: owner.path };
  }
  const providedAt = input.toLowerCase().lastIndexOf("provided that", offset);
  const previousProvidedAt = providedAt >= 0 ? input.toLowerCase().lastIndexOf("provided that", providedAt - 1) : -1;
  const addedBy = providedAt >= 0 && [...input.slice(Math.max(0, previousProvidedAt + 1), providedAt)
    .matchAll(/\bas\s+(?:added|amended|renumbered|redesignated)\s+by\b/gi)].at(-1);
  const authorityEnd = addedBy ? Math.max(0, previousProvidedAt + 1) + addedBy.index : providedAt >= 0 ? providedAt : offset;
  return authorities.filter(reference => reference.family === "public-law" && reference.end <= authorityEnd)
    .filter(reference => !/\b(?:amended|added)\s+by\s*$/i.test(input.slice(Math.max(0, reference.start - 40), reference.start)))
    .sort((left, right) => left.end - right.end).at(-1);
}

function amendmentParentPath(authorityPath, namedUnit) {
  const path = (authorityPath || []).map(String);
  const sectionIndex = path.findLastIndex(token => /^(?:s|section-)\d+[A-Za-z]*$/i.test(token));
  const parentDepth = LEVELS.indexOf(unitKind(namedUnit));
  if (sectionIndex < 0 || parentDepth < 0 || path.length < sectionIndex + 1 + parentDepth) return null;
  // A paragraph in section 424(a)(2) is relative to subsection (a), whereas
  // a subparagraph in section 1506(c)(1)(B) is relative to paragraph (c)(1).
  return path.slice(0, sectionIndex + 1 + parentDepth);
}

function applyEnclosingPublicLawAmendmentContext(references, context) {
  if (context.sourceKind !== "usc-note") return references;
  const input = String(context.sourceText || "");
  const authorities = (references || []).filter(reference => reference.family === "public-law" && reference.targetCongress && reference.targetLaw);
  const sourceActOverrides = new Map();
  const sourceAct = context.enclosingAuthority;
  if (sourceAct?.family === "public-law" && sourceAct.title && sourceAct.section) {
    for (const anchor of references || []) {
      if (anchor.family !== "usc" || !/^section\s+\d/i.test(anchor.text || "") || !anchor.targetSection) continue;
      const prefixStart = Math.max(0, anchor.start - 180);
      const prefix = input.slice(prefixStart, anchor.start);
      const amendment = prefix.match(/\bamendments?\s+made\s+by\s+(?:subsections?|paragraphs?|subparagraphs?|clauses?|items?)\s+[^.;]{0,120}\bof\s*$/i);
      if (!amendment || !/\bprovided\s+that\s*:\s*[“"]/i.test(input.slice(0, prefixStart + amendment.index))) continue;
      if (/^\s+of\s+(?:this|title|the\s+Immigration)/i.test(input.slice(anchor.end))) continue;
      const leadStart = prefixStart + amendment.index;
      const sectionPath = [`s${anchor.targetSection}`];
      const anchorTokens = pathTokens(anchor.text);
      sourceActOverrides.set(anchor, [...sectionPath, ...anchorTokens]);
      for (const member of references) {
        if (member.start < leadStart || member.end > anchor.start || !/^\([A-Za-z0-9-]+\)(?:\([A-Za-z0-9-]+\))*$/.test(member.text || "")) continue;
        sourceActOverrides.set(member, [...sectionPath, ...anchorTokens, ...pathTokens(member.text)]);
      }
    }
  }
  return (references || []).map(reference => {
    const sourceActPath = sourceActOverrides.get(reference);
    if (sourceActPath) {
      const { targetTitle: discardedTitle, targetSection: discardedSection, inaSection: discardedIna, houseHref: discardedHref, ...clean } = reference;
      const corrected = { ...clean, family: "public-law", targetKind: "public-law",
        targetCongress: String(sourceAct.title), targetLaw: String(sourceAct.section), targetPath: sourceActPath,
        resolution: "official-source-only", forceOfficial: true,
        officialUrl: `https://www.govinfo.gov/app/details/PLAW-${sourceAct.title}publ${sourceAct.section}`,
        provenance: "deterministic-context",
        ruleId: /^section\s+\d/i.test(reference.text || "") ? "context-bare-historical-act-section" : "embedded-named-act-section" };
      const evidence = Number.isInteger(reference.evidenceId) ? context.referenceEvidence?.[reference.evidenceId] : null;
      if (evidence) {
        evidence.target = { family: "public-law", title: corrected.targetCongress, section: corrected.targetLaw, path: [...corrected.targetPath] };
        evidence.validation = { sectionExists: true, pathExists: false, unitCompatible: true, unique: true };
      }
      return corrected;
    }
    const prefix = input.slice(Math.max(0, reference.start - 100), reference.start);
    const amendmentUnit = prefix.match(/\bamendments?\s+made\s+by\s+(subsections?|paragraphs?|subparagraphs?|clauses?|subclauses?|items?|subitems?)\s*$/i);
    if (!amendmentUnit) return reference;
    if (/^(?:\s*[,;]?\s*(?:(?:and|or)\s+)?(?:\([A-Za-z0-9-]+\))+)*\s+of\s+(?:section\s+\d|(?:subsection|paragraph|subparagraph|clause|subclause|item|subitem)\s*\()/i.test(input.slice(reference.end, reference.end + 140))) return reference;
    const explicitAuthority = amendmentSourceAuthority(input, reference.start, authorities, context);
    const authority = explicitAuthority || (context.enclosingAuthority?.family === "public-law" ? {
      targetCongress: context.enclosingAuthority.title, targetLaw: context.enclosingAuthority.section,
      targetPath: context.enclosingAuthority.path
    } : null);
    if (!authority) return reference;
    const parentPath = amendmentParentPath(authority.targetPath, amendmentUnit[1]);
    if (!parentPath) return reference;
    const corrected = {
      ...reference,
      family: "public-law",
      targetKind: "public-law",
      targetCongress: String(authority.targetCongress),
      targetLaw: String(authority.targetLaw),
      targetPath: [...parentPath, ...pathTokens(reference.text)],
      resolution: "official-source-only",
      forceOfficial: true,
      officialUrl: `https://www.govinfo.gov/app/details/PLAW-${authority.targetCongress}publ${authority.targetLaw}`,
      provenance: "deterministic-context"
    };
    const evidence = Number.isInteger(reference.evidenceId) ? context.referenceEvidence?.[reference.evidenceId] : null;
    if (evidence) {
      evidence.target = { family: "public-law", title: corrected.targetCongress, section: corrected.targetLaw, path: [...corrected.targetPath] };
      evidence.validation = { sectionExists: true, pathExists: false, unitCompatible: true, unique: true };
    }
    return corrected;
  });
}

function applySourceTypoTrailingContainerContext(references, context) {
  if (context.kind !== "usc") return references;
  const input = String(context.sourceText || "");
  const replacements = new Map();
  for (const phrase of embeddedUnitPhrases(input, context)) {
    if (!/^\s*if\s+section\s+/i.test(input.slice(phrase.list.end))) continue;
    const anchor = (references || []).filter(reference => ["usc", "ina"].includes(reference.family) && reference.targetSection &&
      reference.start >= phrase.list.end && reference.start - phrase.list.end <= 80).sort((left, right) => left.start - right.start)[0];
    const base = packedTargetBase(anchor);
    if (!base) continue;
    const targets = expandedEmbeddedTargets(context, base, phrase);
    phrase.members.forEach((member, index) => {
      const target = targets[index];
      if (!target) return;
      replacements.set(`${member.start}:${member.end}`, referenceFieldsForTarget(context, target));
    });
  }
  return (references || []).map(reference => {
    const replacement = replacements.get(`${reference.start}:${reference.end}`);
    if (!replacement) return reference;
    const corrected = { ...reference, ...replacement, provenance: "house-editorial-correction", ruleId: "source-bracket-editorial-correction" };
    const evidence = Number.isInteger(reference.evidenceId) ? context.referenceEvidence?.[reference.evidenceId] : null;
    if (evidence) {
      evidence.ruleId = corrected.ruleId;
      evidence.target = { family: corrected.family, title: corrected.targetTitle, section: corrected.targetSection, path: [...corrected.targetPath] };
      evidence.validation = { sectionExists: Boolean(corrected.targetSection), pathExists: corrected.resolution === "local", unitCompatible: true, unique: true };
    }
    return corrected;
  });
}

function embeddedUnitPhrases(text, context = {}) {
  const input = String(text || "");
  const phrases = [];
  if (!EmbeddedReferences?.parseUnitList) return phrases;
  const pattern = /\b(sections?|subsections?|paragraphs?|subdivisions?|subparagraphs?|clauses?|subclauses?|items?|subitems?)\b/gi;
  for (const match of input.matchAll(pattern)) {
    const kind = unitKind(match[1]);
    let listStart = match.index + match[0].length;
    const editorialMarker = input.slice(listStart).match(/^\s+\d{1,2}\s+(?=\()/);
    if (editorialMarker) listStart += editorialMarker[0].length;
    const parsedList = EmbeddedReferences.parseUnitList(input, listStart);
    const list = extendInterruptedUnitList(input, parsedList);
    if (!kind || !list) continue;
    phrases.push({
      type: "direct-unit-list",
      start: match.index,
      end: list.end,
      text: input.slice(match.index, list.end),
      unitKind: kind,
      unitPlural: /s$/i.test(match[1]),
      unitSpan: { start: match.index, end: match.index + match[0].length, text: match[0] },
      list,
      members: list.members,
      relativeToPriorReference: /^\s*(?:\([^()]{1,160}\)\s*)?(?:thereof|of\s+(?:said|such|that)\s+(?:section|subsection|paragraph|subparagraph|clause|subclause|item))\b/i.test(input.slice(list.end))
    });
  }
  return phrases;
}

function balancedParentheticalEnd(input, start) {
  if (String(input || "")[start] !== "(") return -1;
  let depth = 0;
  for (let index = start; index < String(input || "").length; index++) {
    if (input[index] === "(") depth++;
    else if (input[index] === ")" && --depth === 0) return index + 1;
  }
  return -1;
}

function extendInterruptedUnitList(input, list) {
  if (!list?.members?.length || !EmbeddedReferences?.parseUnitList) return list;
  const members = [...list.members];
  let end = list.end;
  while (end < input.length) {
    const whitespace = String(input || "").slice(end).match(/^\s*,?\s*/)?.[0] || "";
    const groupStart = end + whitespace.length;
    const groupEnd = balancedParentheticalEnd(input, groupStart);
    if (groupEnd < 0) break;
    const groupText = input.slice(groupStart, groupEnd);
    if (/^\([A-Za-z0-9-]+\)(?:\s*\([A-Za-z0-9-]+\))*$/.test(groupText)) break;
    const connector = input.slice(groupEnd).match(/^\s*[,;]?\s*(?:(?:and|or)\s+)?(?=\()/i);
    if (!connector) break;
    const continuation = EmbeddedReferences.parseUnitList(input, groupEnd + connector[0].length);
    if (!continuation?.members?.length) break;
    members.push(...continuation.members);
    end = continuation.end;
  }
  return members.length === list.members.length ? list : { ...list, end, text: input.slice(list.start, end), members, listMembers: members, tokens: members.map(member => member.tokens), listTokens: members.map(member => member.tokens), next: end };
}

function implicitUnitPhrases(text, context = {}) {
  const input = String(text || "");
  const phrases = [];
  if (!EmbeddedReferences?.parseUnitList) return phrases;
  for (const match of input.matchAll(/\b(?:under|in)\s+/gi)) {
    const list = EmbeddedReferences.parseUnitList(input, match.index + match[0].length);
    if (!list) continue;
    const tail = input.slice(list.end).match(/^\s+(above|below)\b/i);
    // A complete multi-level CFR address after "in" or "under" is a
    // paragraph citation even when the unit noun is omitted. Resolution still
    // requires a unique existing path and rejects a following foreign owner.
    const cfrAddress = context.kind === "cfr" && list.members.every(member => member.tokens.length >= 2);
    if (!tail && !cfrAddress) continue;
    const end = list.end + (tail?.[0].length || 0);
    phrases.push({
      type: "implicit-unit-list",
      start: match.index,
      end,
      text: input.slice(match.index, end),
      unitKind: cfrAddress ? "paragraph" : "",
      unitPlural: list.members.length > 1,
      unitSpan: { start: match.index, end: match.index + match[0].trimEnd().length, text: match[0].trimEnd() },
      list,
      members: list.members,
      relation: tail?.[1].toLowerCase() || ""
    });
  }
  return phrases;
}

function embeddedTargetExists(context, target) {
  if (target.family === "cfr") return localCfrTarget(context, target.title, target.section, target.path);
  if (target.family === "usc" || target.family === "ina") return localUscTarget(context, target.title || "8", target.section, target.path);
  return false;
}

function embeddedTargetUnitMatches(context, target, baseDepth, expectedKind) {
  if (target.family !== "usc" && target.family !== "ina") return true;
  const title = target.title || "8";
  const path = canonicalLocalUscPath(context, title, target.section, target.path);
  const record = context.uscUnits?.get(unitPathKey(title, target.section, path));
  if (!record) return true;
  const expected = unitTypeCode(expectedKind);
  return expected < 0 || record.unitTypes?.[baseDepth] === expected || record.unitType === expected;
}

function currentContainerTarget(context, kind) {
  if (context.quotedScope) return quotedContainerTarget(context, kind, context.referenceOffset);
  const family = context.kind === "cfr" ? "cfr" : "usc";
  const target = { family, title: String(context.title || "8"), section: String(context.section || ""), path: [] };
  if (kind === "section") return target;
  const sourcePath = (context.path || []).map(String);
  if (family === "cfr") return { ...target, path: sourcePath };
  const expected = unitTypeCode(kind);
  for (let length = sourcePath.length; length > 0; length--) {
    const path = sourcePath.slice(0, length);
    const record = context.uscUnits?.get(unitPathKey(target.title, target.section, path));
    if (record?.unitType === expected) return { ...target, path };
  }
  return null;
}

function relativeSiblingTarget(context, kind, direction) {
  if (context.quotedScope) return null;
  const family = context.kind === "cfr" ? "cfr" : "usc";
  const title = String(context.title || "8");
  const section = String(context.section || "");
  const sourcePath = (context.path || []).map(String);
  if (!section || !sourcePath.length) return null;
  let currentPath = null;
  let siblings = null;
  if (family === "usc") {
    const expected = unitTypeCode(kind);
    for (let length = sourcePath.length; length > 0; length--) {
      const path = sourcePath.slice(0, length);
      if (context.uscUnits?.get(unitPathKey(title, section, path))?.unitType !== expected) continue;
      currentPath = path;
      siblings = context.uscSiblingLists?.get(`${unitPathKey(title, section, path.slice(0, -1))}:${expected}`) || null;
      break;
    }
  } else if (unitKind(kind) === "paragraph") {
    currentPath = sourcePath;
    siblings = context.cfrSiblingLists?.get(unitPathKey(title, section, sourcePath.slice(0, -1))) || null;
  }
  if (!currentPath || !siblings?.length) return null;
  const identity = currentPath.join("/").toLowerCase();
  const index = siblings.findIndex(path => path.join("/").toLowerCase() === identity);
  const offset = direction === "preceding" ? -1 : 1;
  const sibling = index >= 0 ? siblings[index + offset] : null;
  return sibling ? { family, title, section, path: [...sibling] } : null;
}

function parentContainerKind(kind) {
  const normalized = unitKind(kind);
  if (normalized === "section") return "";
  const level = LEVELS.indexOf(normalized);
  return level <= 0 ? "section" : LEVELS[level - 1];
}

function inferredDirectContainer(context, phrase, anchorReferences = [], state = null) {
  const input = String(context.sourceText || "");
  const phrasePrefix = input.slice(Math.max(0, phrase.start - 90), phrase.start);
  const exceptionContainer = String(context.sourceText || "").slice(0, phrase.start)
    .match(/\bsubsection\s+((?:\([A-Za-z0-9]+\))+)\s+of\s+this\s+section\s*\(\s*(?:other\s+than|except)\s*(?:subparagraphs?\s+(?:\([A-Za-z0-9]+\)[\s,]*(?:(?:and|or)\s+)?)+of\s+)?$/i);
  if (exceptionContainer && context.kind === "usc" && context.section) return {family:"usc",title:String(context.title || "8"),section:String(context.section),path:pathTokens(exceptionContainer[1])};
  if (/^\s+thereof\b/i.test(String(context.sourceText || "").slice(phrase.list?.end || phrase.end))) {
    const targets = anchorReferences.filter(reference => reference.end <= phrase.start &&
      ["usc", "ina", "public-law"].includes(reference.family)).map(reference => ({...packedTargetBase(reference),end:reference.end}));
    targets.push(...(state?.frames || []).filter(frame=>frame.sourceId===context.sourceId && frame.end<=phrase.start));
    const target = targets.filter(target=>target.section).sort((a,b)=>b.end-a.end || b.path.length-a.path.length)[0];
    if (target) return {family:target.family,title:target.title,section:target.section,path:[...target.path]};
  }
  if (context.sourceKind === "usc-note" && /\bamendments?\s+made\s+by\s*$/i.test(phrasePrefix)) {
    const authority = amendmentSourceAuthority(input, phrase.start, anchorReferences, context);
    const target = packedTargetBase(authority);
    if (target?.family === "public-law") {
      const parentPath = amendmentParentPath(target.path, phrase.unitKind);
      if (parentPath) return { ...target, path: parentPath, forceOfficial: true };
    }
  }
  if (context.quotedScope) return quotedContainerTarget(context, parentContainerKind(phrase.unitKind), phrase.start);
  if (context.kind === "cfr") {
    if (phrase.type === "implicit-unit-list" || phrase.unitKind === "subsection") {
      const preceding = [
        ...anchorReferences.filter(reference => reference.end <= phrase.start).map(reference => ({ ...packedTargetBase(reference), end: reference.end })),
        ...(state?.frames || []).filter(frame => frame.sourceId === context.sourceId && frame.end <= phrase.start)
      ].sort((left, right) => right.end - left.end)[0];
      if (preceding && (preceding.family !== "cfr" || String(preceding.title) !== String(context.title) || String(preceding.section) !== String(context.section))) return null;
    }
    // An unqualified numbered paragraph normally belongs to this section.
    // Require one exact local interpretation across the enclosing paths;
    // repeated labels and a written foreign owner cannot select a guess.
    if (!["subsection", "paragraph", "subparagraph", "item"].includes(phrase.unitKind) ||
        /^\s+of\b/i.test(input.slice(phrase.list?.end || phrase.end))) return null;
    const bases = new Map();
    const sourcePath = (context.path || []).map(String);
    for (let length = sourcePath.length; length >= 0; length--) {
      const base = { family: "cfr", title: String(context.title || ""), section: String(context.section || ""), path: sourcePath.slice(0, length) };
      const targets = expandedEmbeddedTargets(context, base, phrase);
      if (!targets.length || !targets.every(target => embeddedTargetExists(context, target))) continue;
      const identity = JSON.stringify(targets.map(target => target.path));
      if (!bases.has(identity)) bases.set(identity, base);
    }
    return bases.size === 1 ? [...bases.values()][0] : null;
  }
  const title = String(context.title || "8");
  const section = String(context.section || "");
  if (!section) return null;
  let amendmentParent = null;
  if (context.sourceTopic === "amendments") {
    const heading = [...input.slice(0, phrase.start).matchAll(/\bSubsecs?\.\s*((?:\([A-Za-z0-9-]+\))+)/g)].at(-1);
    if (heading) {
      const depth = LEVELS.indexOf(parentContainerKind(phrase.unitKind)) + 1;
      const sourcePath = pathTokens(heading[1]);
      if (depth >= 0 && sourcePath.length >= depth) amendmentParent = { family: "usc", title, section, path: sourcePath.slice(0, depth), allowUnitMismatch: true };
    }
  }
  const activeMarker = activeInlineUnitMarker(context, phrase.start);
  const sourcePaths = [activeMarker?.path, context.path].filter(Boolean).map(path => path.map(String));
  const inheritedTargets = inheritedFrameContainers(state, parentContainerKind(phrase.unitKind), context, phrase.start);
  const antecedentTargets = phrase.relativeToPriorReference
    ? anchorReferences.filter(reference => reference.family === "usc" && reference.targetSection && reference.end <= phrase.start)
      .sort((left, right) => right.end - left.end)
      .map(reference => ({ title: String(reference.targetTitle || "8"), section: String(reference.targetSection), path: [...(reference.targetPath || [])].map(String) }))
    : [];
  const validates = base => {
    const targets = expandedEmbeddedTargets(context, { family: "usc", ...base }, phrase);
    return targets.length === phrase.members.length && targets.every(target => localUscTarget(context, target.title, target.section, target.path) && embeddedTargetUnitMatches(context, target, base.path.length, phrase.unitKind));
  };
  const validatesStructurally = base => {
    const targets = expandedEmbeddedTargets(context, { family: "usc", ...base }, phrase);
    return targets.length === phrase.members.length && targets.every(target => localUscTarget(context, target.title, target.section, target.path));
  };
  if (amendmentParent && validatesStructurally(amendmentParent)) return amendmentParent;
  const anaphoricBridge = String(context.sourceText || "").slice(Math.max(0, phrase.start - 100), phrase.start);
  if (/\b(?:such|said|that)\s+section\b[\s\S]*$/i.test(anaphoricBridge)) {
    const anaphoricFrames = (state?.frames || [])
      .filter(frame => frame.kind === "section" && frame.section)
      .sort((left, right) => right.end - left.end)
      .map(frame => ({ title: String(frame.title || "8"), section: String(frame.section), path: [...frame.path].map(String) }))
      .filter(validatesStructurally);
    if (anaphoricFrames.length) return { family: "usc", ...anaphoricFrames[0], allowUnitMismatch: true };
  }
  if (phrase.relativeToPriorReference) {
    const eligibleStateFrames = (state?.frames || []).filter(frame => frame.family === "usc" && frame.section && (frame.sourceId !== context.sourceId || frame.end <= phrase.start));
    const sameSourceFrames = eligibleStateFrames.filter(frame => frame.sourceId === context.sourceId);
    const stateMatches = [...(sameSourceFrames.length ? sameSourceFrames.sort((left, right) => right.end - left.end) : eligibleStateFrames.reverse())]
      .filter(frame => validatesStructurally({ title: frame.title, section: frame.section, path: frame.path }));
    if (stateMatches.length) {
      const frame = stateMatches[0];
      return { family: "usc", title: frame.title, section: frame.section, path: [...frame.path], allowUnitMismatch: true };
    }
    const relativeMatches = antecedentTargets.filter(validatesStructurally);
    if (relativeMatches.length) return { family: "usc", ...relativeMatches[0], allowUnitMismatch: true };
  }
  const currentParent = currentContainerTarget(context, parentContainerKind(phrase.unitKind));
  if (phrase.members.every(member=>member.tokens?.length>=2 && /^[a-z]$/.test(member.tokens[0]) && /^\d+$/.test(member.tokens[1]) &&
      localUscTarget(context,title,section,[member.tokens[0]])) && !(currentParent && validates(currentParent))) {
    return {family:'usc',title,section,path:[],allowUnitMismatch:true};
  }
  const explicitInherited = inheritedTargets.filter(target => validates(target) &&
    (target.inheritedListScope || target.inheritedRelationship === "same-source" &&
      /^\s*\(\s*(?:other\s+than|except(?:\s+for)?)\s*$/i.test(input.slice(target.inheritedEnd, phrase.start))));
  if (explicitInherited.length === 1) return { family: "usc", title: explicitInherited[0].title, section: explicitInherited[0].section, path: explicitInherited[0].path };
  // In operative Code text, an unqualified unit belongs to its own statutory
  // container when that exact unit exists. A foreign citation in an ancestor
  // or nearby clause does not displace it; explicit anaphors are handled above.
  if (context.sourceKind !== "usc-note" && currentParent && validates(currentParent)) return currentParent;
  const inheritedMatches = inheritedTargets.filter(validates);
  const inheritedBridge = target => String(context.sourceText || "").slice(Math.max(0, target.inheritedEnd || 0), phrase.start);
  const preferredInheritedMatches = inheritedMatches.filter(target =>
    (target.inheritedRelationship === "ancestor-source" && target.section !== section) ||
    (target.inheritedRelationship === "same-source" && phrase.start - target.inheritedEnd <= 180 && !/[.;!?][”"')\]]*\s+[A-Z]/.test(inheritedBridge(target)))
  );
  const inheritedBase = target => {
    const { inheritedRelationship: _relationship, inheritedEnd: _end, ...base } = target;
    return { family: "usc", ...base };
  };
  if (preferredInheritedMatches.length === 1) return inheritedBase(preferredInheritedMatches[0]);
  if (currentParent && validates(currentParent)) return currentParent;
  if (currentParent?.path?.length) {
    const expected = unitTypeCode(parentContainerKind(phrase.unitKind));
    const siblings = context.uscSiblingLists?.get(`${unitPathKey(title, section, currentParent.path.slice(0, -1))}:${expected}`) || [];
    const siblingMatches = siblings
      .filter(path => path.join("/").toLowerCase() !== currentParent.path.join("/").toLowerCase())
      .map(path => ({ title, section, path: [...path].map(String) }))
      .filter(validates);
    if (siblingMatches.length === 1) return { family: "usc", ...siblingMatches[0] };
  }
  const bases = [];
  const identities = new Set();
  for (const sourcePath of sourcePaths) {
    for (let length = sourcePath.length; length >= 0; length--) {
      const path = sourcePath.slice(0, length);
      const identity = path.join("/").toLowerCase();
      if (identities.has(identity)) continue;
      identities.add(identity);
      if (!validates({ title, section, path })) continue;
      bases.push({ family: "usc", title, section, path });
    }
  }
  for (const antecedent of antecedentTargets) {
    if (!validates(antecedent) && !(phrase.relativeToPriorReference && validatesStructurally(antecedent))) continue;
    const identity = `${antecedent.title}:${antecedent.section}:${antecedent.path.join("/")}`.toLowerCase();
    if (!bases.some(base => `${base.title}:${base.section}:${base.path.join("/")}`.toLowerCase() === identity)) bases.push({ family: "usc", ...antecedent });
    break;
  }
  if (bases.length === 1) return bases[0];
  const structuralBases = [];
  for (const sourcePath of sourcePaths) {
    for (let length = sourcePath.length; length >= 0; length--) {
      const candidate = { title, section, path: sourcePath.slice(0, length) };
      if (validatesStructurally(candidate)) structuralBases.push(candidate);
    }
  }
  const sourcePath = (context.path || []).map(String);
  const expectedParentType = unitTypeCode(parentContainerKind(phrase.unitKind));
  for (const record of context.uscUnits?.values?.() || []) {
    if (!Array.isArray(record?.path) || record.unitType !== expectedParentType || !pathStartsWith(record.path, sourcePath)) continue;
    const candidate = { title, section, path: [...record.path].map(String) };
    if (validatesStructurally(candidate)) structuralBases.push(candidate);
  }
  const deepest = Math.max(-1, ...structuralBases.map(base => base.path.length));
  const deepestUnique = new Map(structuralBases.filter(base => base.path.length === deepest).map(base => [base.path.join("/").toLowerCase(), base]));
  if (deepest >= 0 && deepestUnique.size === 1) {
    const structural = [...deepestUnique.values()][0];
    if (!currentParent || structural.path.length >= currentParent.path.length) return { family: "usc", ...structural, allowUnitMismatch: true };
  }
  if (inheritedMatches.length === 1) return inheritedBase(inheritedMatches[0]);
  if (amendmentParent) return amendmentParent;
  if (currentParent) return { ...currentParent, allowUnitMismatch: true };
  const firstTokens = phrase.members.map(member => String(member.tokens?.[0] || ""));
  if (parentContainerKind(phrase.unitKind) === "section" && firstTokens.length && firstTokens.every(token => /^[a-z]$/i.test(token))) {
    return { family: "usc", title, section, path: [] };
  }
  return null;
}

function precedingAnchorForWrittenContainer(context, candidate, anchorReferences = []) {
  if (!candidate?.baseTokens?.length || !candidate?.base?.start) return null;
  const input = String(context.sourceText || "");
  const candidates = [];
  const writtenRules = new Set(["house-uslm-ref", "explicit-usc", "context-bare-usc-section", "context-bare-usc-address", "embedded-numbered-section-list"]);
  for (const reference of anchorReferences
    .filter(item => item.family === "usc" && item.targetSection && writtenRules.has(item.ruleId) && item.end <= candidate.base.start && candidate.base.start - item.end <= 420)
    .sort((left, right) => right.end - left.end)) {
    const bridge = input.slice(reference.end, candidate.base.start);
    if (/[.!?][”"')\]]*\s+[A-Z]/.test(bridge)) continue;
    const target = packedTargetBase(reference);
    const resolved = { ...target, path: [...target.path, ...candidate.baseTokens.map(String)] };
    if (!embeddedTargetExists(context, resolved)) continue;
    candidates.push(target);
  }
  const unique = new Map(candidates.map(target => [`${target.title}:${target.section}:${target.path.join("/")}`.toLowerCase(), target]));
  return unique.size === 1 ? [...unique.values()][0] : null;
}

function topLevelParentheticalMembers(input, start, end) {
  const text = String(input || "").slice(start, end);
  const depthAt = [];
  let depth = 0;
  for (let index = 0; index < text.length; index++) {
    depthAt[index] = depth;
    if (text[index] === "(") depth++;
    else if (text[index] === ")" && depth > 0) depth--;
  }
  const members = [];
  for (const match of text.matchAll(/\([A-Za-z0-9-]+\)(?:\s*\([A-Za-z0-9-]+\))*/g)) {
    if (depthAt[match.index] !== 0) continue;
    members.push({ start: start + match.index, end: start + match.index + match[0].length, text: match[0], tokens: pathTokens(match[0]) });
  }
  return members;
}

function topLevelUnitWordBetween(input, start, end, expectedKind = "") {
  const text = String(input || "").slice(start, end);
  let depth = 0;
  const depths = [];
  for (let index = 0; index < text.length; index++) {
    depths[index] = depth;
    if (text[index] === "(") depth++;
    else if (text[index] === ")" && depth > 0) depth--;
  }
  return [...text.matchAll(/\b(sections?|subsections?|paragraphs?|subparagraphs?|clauses?|subclauses?|items?|subitems?)\b/gi)]
    .some(match => depths[match.index] === 0 && unitKind(match[1]) !== expectedKind);
}

function parentheticalDepthAtEnd(input, start, end) {
  let depth = 0;
  for (const character of String(input || "").slice(start, end)) {
    if (character === "(") depth++;
    else if (character === ")" && depth > 0) depth--;
  }
  return depth;
}

function sharedTrailingContainerReferenceCandidates(text, context, anchorReferences = []) {
  if (context.kind !== "usc") return [];
  const input = String(text || "");
  const results = [];
  for (const [phraseIndex, unit] of [...input.matchAll(/\b(subsections?|paragraphs?|subparagraphs?|clauses?|subclauses?|items?|subitems?)\b/gi)].entries()) {
    const kind = unitKind(unit[1]);
    const initialList = EmbeddedReferences.parseUnitList?.(input, unit.index + unit[0].length);
    if (!initialList) continue;
    const listBoundary = initialList?.end || unit.index + unit[0].length;
    const anchor = anchorReferences
      .filter(reference => reference.family === "usc" && reference.targetSection && reference.start >= listBoundary && reference.start - unit.index <= 240)
      .filter(reference => /^\s*(?:of|if\s+section)\s*$/i.test(input.slice(Math.max(unit.index + unit[0].length, input.lastIndexOf(")", reference.start) + 1), reference.start)) || /\b(?:of|if\s+section)\s*$/i.test(input.slice(unit.index + unit[0].length, reference.start)))
      .sort((left, right) => left.start - right.start)[0];
    if (!anchor) continue;
    const bridge = input.slice(unit.index + unit[0].length, anchor.start);
    if (/[.!?][”"')\]]*\s+[A-Z]/.test(bridge) || !/\b(?:of|if\s+section)\s*$/i.test(bridge)) continue;
    if (initialList) {
      const afterList = input.slice(initialList.end, anchor.start);
      // The first parsed list can be followed by same-level alternatives and
      // a nested exception before their one shared trailing section anchor:
      // “subparagraph (A) (other than clause (ii)), (B), or (C) of section …”.
      // The depth and unit checks below keep this within the same citation.
      const simpleTail = /^\s*(?:\([^()]{1,120}\)\s*)?(?:of\s+(?:the\s+(?:first|second|last)\s+sentence\s+of\s+)?|if\s+section\s*)$/i.test(afterList);
      const coordinatedTail = context.sourceKind !== "usc-note" && /\b(?:of|if\s+section)\s*$/i.test(afterList) &&
        (/[()]/.test(afterList) || new RegExp(`\\b${kind}s?\\b`, "i").test(afterList));
      // A shared container may follow list connectors and parenthetical
      // exceptions, but not an intervening relative clause or other prose.
      // Strip balanced parentheses only for this grammar check; source spans
      // and all nested exception references remain untouched.
      let outsideParentheses = afterList;
      while (/\([^()]*\)/.test(outsideParentheses)) outsideParentheses = outsideParentheses.replace(/\([^()]*\)/g, " ");
      // A comma-delimited qualification belongs to its coordinated member.
      outsideParentheses = outsideParentheses.replace(/,\s*with\s+respect\s+to\b[^,;]*,/gi, " ");
      const nestedException = /\(\s*(?:other\s+than|except(?:ing)?)\s*$/i.test(input.slice(Math.max(0, unit.index - 80), unit.index));
      if (nestedException) outsideParentheses = outsideParentheses.replace(/^\s*\)/, " ");
      const citationTail = new RegExp(`^(?:[\\s,;]|\\b(?:and|or|through|to|of|if|section|${kind}s?)\\b)*$`, "i").test(outsideParentheses);
      if (!simpleTail && !(coordinatedTail && citationTail)) continue;
      if (topLevelUnitWordBetween(input, initialList.end, anchor.start, kind) || parentheticalDepthAtEnd(input, initialList.end, anchor.start) > 0) continue;
    }
    const base = packedTargetBase(anchor);
    if (!base) continue;
    const members = topLevelParentheticalMembers(input, unit.index + unit[0].length, anchor.start);
    if (!members.length) continue;
    let memberBase = base;
    const prefix = input.slice(Math.max(0, unit.index - 80), unit.index);
    const nested = prefix.match(/\b(?:subparagraph|paragraph|clause)\s+((?:\s*\([A-Za-z0-9-]+\))+?)\s+\(\s*(?:other\s+than|except(?:ing)?)\s*$/i);
    if (nested) memberBase = { ...base, path: [...base.path, ...pathTokens(nested[1])] };
    const candidate = { unitKind: kind, members };
    const resolved = resolvedEmbeddedTargets(context, memberBase, candidate);
    memberBase = resolved.base;
    let previousMemberPath = [...memberBase.path];
    members.forEach((member, memberIndex) => {
      const progressivePath = resolvedSectionContinuationPath(context, memberBase.title, memberBase.section, previousMemberPath, member.tokens || []);
      const progressiveTarget = progressivePath ? { ...memberBase, path: progressivePath } : null;
      const target = progressiveTarget && embeddedTargetExists(context, progressiveTarget)
        ? progressiveTarget
        : resolved.targets[memberIndex] || { ...memberBase, path: [...memberBase.path, ...member.tokens] };
      previousMemberPath = [...target.path];
      const local = embeddedTargetExists(context, target);
      const targetPath = local ? canonicalLocalUscPath(context, target.title, target.section, target.path) : target.path;
      const resolvedTarget = { ...target, path: targetPath };
      const evidenceBase = {
        ...memberBase,
        kind: parentContainerKind(kind),
        sourceId: context.sourceId,
        start: anchor.start,
        end: anchor.end,
        text: anchor.text
      };
      results.push({
        id: makeId(context, member.start, "embedded-a-shared-trailing-container", phraseIndex * 20 + memberIndex),
        start: member.start, end: member.end, text: member.text,
        family: "usc", targetKind: "usc", targetTitle: target.title, targetSection: target.section, targetPath,
        resolution: local ? "local" : "official-source-only", officialUrl: houseSectionUrl(target.title, target.section),
        provenance: "deterministic-context", ruleId: "embedded-a-shared-trailing-container",
        evidenceRecord: embeddedEvidence(context, member, { unitKind: kind }, resolvedTarget, evidenceBase, "embedded-a-shared-trailing-container")
      });
    });
  }
  return results;
}

function precedingSharedContainerReferenceCandidates(text, context, anchorReferences = []) {
  if (context.kind !== "usc" || !EmbeddedReferences?.parseEmbeddedReferences) return [];
  const input = String(text || "");
  const results = [];
  const writtenRules = new Set(["house-uslm-ref", "explicit-usc", "context-bare-usc-section", "context-bare-usc-address", "embedded-numbered-section-list"]);
  for (const [candidateIndex, candidate] of EmbeddedReferences.parseEmbeddedReferences(input).entries()) {
    if (candidate.baseSection || !candidate.baseTokens?.length || candidate.containerType !== "explicit") continue;
    const anchor = anchorReferences
      .filter(reference => reference.family === "usc" && reference.targetSection && writtenRules.has(reference.ruleId) && reference.end <= candidate.base.start && candidate.base.start - reference.end <= 420)
      .filter(reference => !/[.!?][”"')\]]*\s+[A-Z]/.test(input.slice(reference.end, candidate.base.start)))
      .sort((left, right) => right.end - left.end)[0];
    const anchorBase = packedTargetBase(anchor);
    if (!anchorBase) continue;
    const base = { ...anchorBase, path: [...anchorBase.path, ...candidate.baseTokens.map(String)] };
    if (!embeddedTargetExists(context, base)) continue;
    const targets = expandedEmbeddedTargets(context, base, candidate);
    if (targets.length !== candidate.members.length || !targets.every(target => embeddedTargetExists(context, target))) continue;
    candidate.members.forEach((member, memberIndex) => {
      const target = targets[memberIndex];
      results.push({
        id: makeId(context, member.start, "embedded-a-preceding-container", candidateIndex * 20 + memberIndex),
        start: member.start, end: member.end, text: member.text,
        family: "usc", targetKind: "usc", targetTitle: target.title, targetSection: target.section,
        targetPath: canonicalLocalUscPath(context, target.title, target.section, target.path), resolution: "local",
        officialUrl: houseSectionUrl(target.title, target.section), provenance: "deterministic-context",
        ruleId: "embedded-a-preceding-container",
        evidenceRecord: embeddedEvidence(context, member, candidate, target, {
          ...base,
          kind: candidate.baseKind,
          sourceId: context.sourceId,
          start: candidate.base.start,
          end: candidate.base.end,
          text: candidate.base.text
        }, "embedded-a-preceding-container")
      });
    });
  }
  return results;
}

function expandedEmbeddedTargets(context, base, candidate) {
  const targets = [];
  let previous = null;
  for (const member of candidate.members || []) {
    let target = { family: base.family, title: base.title, section: base.section, path: [...base.path, ...member.tokens.map(String)] };
    if (["usc", "ina"].includes(target.family) && localUscTarget(context, target.title || "8", target.section, target.path)) {
      target.path = canonicalLocalUscPath(context, target.title, target.section, target.path);
    }
    const directIsLocal = embeddedTargetExists(context, target) && embeddedTargetUnitMatches(context, target, base.path.length, candidate.unitKind);
    const continuationPreferred = previous && member.tokens.length < previous.path.length - base.path.length;
    if ((!directIsLocal || continuationPreferred) && previous && previous.family === base.family && previous.title === base.title && previous.section === base.section) {
      // A written single-token CFR sibling retains its printed prefix even
      // when that endpoint is absent from the embedded current edition.
      const cfrSibling = base.family === "cfr" && member.tokens.length === 1 &&
        (citationTokenClass(member.tokens[0]) === citationTokenClass(previous.path.at(-1)) ||
          /^[A-Z]+$/.test(member.tokens[0]) && /^[A-Z]+$/.test(previous.path.at(-1)));
      const progressivePath = ["usc", "ina"].includes(base.family)
        ? resolvedSectionContinuationPath(context, base.title || "8", base.section, previous.path, member.tokens || [])
        : cfrSibling ? resolvedCfrContinuationPath(context,base.title,base.section,previous.path,member.tokens) : null;
      const progressive = progressivePath ? { ...target, path: progressivePath } : null;
      if (continuationPreferred && progressive && (cfrSibling || embeddedTargetExists(context, progressive))) {
        target = base.family === "cfr" ? progressive
          : { ...progressive, path: canonicalLocalUscPath(context, progressive.title || "8", progressive.section, progressive.path) };
        targets.push(target);
        previous = target;
        continue;
      }
      for (let retained = previous.path.length - 1; retained >= base.path.length; retained--) {
        const continued = { ...target, path: [...previous.path.slice(0, retained), ...member.tokens.map(String)] };
        if (!embeddedTargetExists(context, continued) || !embeddedTargetUnitMatches(context, continued, base.path.length, candidate.unitKind)) continue;
        target = ["usc", "ina"].includes(continued.family)
          ? { ...continued, path: canonicalLocalUscPath(context, continued.title || "8", continued.section, continued.path) }
          : continued;
        break;
      }
    }
    targets.push(target);
    previous = target;
  }
  return targets;
}

function recoveredLocalEmbeddedBase(context, base, candidate) {
  if (base.family !== "usc" || String(base.title) !== "8") return null;
  const tryPaths = paths => {
    const matches = [];
    const seen = new Set();
    for (const path of paths) {
      const normalized = path.map(String);
      const identity = normalized.join("/").toLowerCase();
      if (seen.has(identity) || !pathStartsWith(normalized, base.path)) continue;
      seen.add(identity);
      const alternate = { ...base, path: normalized };
      const targets = expandedEmbeddedTargets(context, alternate, candidate);
      if (targets.every(target => embeddedTargetExists(context, target) && embeddedTargetUnitMatches(context, target, alternate.path.length, candidate.unitKind))) matches.push({ base: alternate, targets });
    }
    return matches.length === 1 ? matches[0] : null;
  };

  if (String(context.section || "") === String(base.section)) {
    const sourcePath = (context.path || []).map(String);
    const sourcePrefixes = [];
    for (let length = base.path.length + 1; length <= sourcePath.length; length++) sourcePrefixes.push(sourcePath.slice(0, length));
    const sourceMatch = tryPaths(sourcePrefixes);
    if (sourceMatch) return sourceMatch;
  }

  const indexedPaths = [];
  const prefix = `${base.title}:${base.section}:`;
  for (const key of context.uscUnits?.keys?.() || []) {
    if (!String(key).startsWith(prefix)) continue;
    indexedPaths.push(String(key).slice(prefix.length).split("/").filter(Boolean));
  }
  return tryPaths(indexedPaths);
}

function resolvedEmbeddedTargets(context, base, candidate) {
  const targets = expandedEmbeddedTargets(context, base, candidate);
  if (targets.every(target => embeddedTargetExists(context, target) && embeddedTargetUnitMatches(context, target, base.path.length, candidate.unitKind))) return { base, targets };
  return recoveredLocalEmbeddedBase(context, base, candidate) || { base, targets };
}

function embeddedOfficialUrl(target) {
  if (target.family === "cfr") return ecfrSectionUrl(target.title, target.section);
  if (target.family === "statutes-at-large") return `https://www.govinfo.gov/app/details/STATUTE-${target.title}/STATUTE-${target.title}-Pg${target.section}`;
  if (target.family === "public-law") return `https://www.govinfo.gov/app/details/PLAW-${target.title}publ${target.section}`;
  if (target.family === "unknown") return govInfoSearchUrl(`${target.title} section ${target.section}${canonicalPath(target.path)}`);
  return houseSectionUrl(target.title, target.section);
}

function canonicalUscTokenAtDepth(token, depth) {
  const value = String(token || "");
  if (depth === 0) return /^[a-z]+$/.test(value);
  if (depth === 1) return /^\d+$/.test(value);
  if (depth === 2) return /^[A-Z]+$/.test(value);
  if (depth === 3) return /^[ivxlcdm]+$/.test(value);
  if (depth === 4) return /^[IVXLCDM]+$/.test(value);
  if (depth % 2 === 1) return /^[a-z]+$/.test(value);
  return /^[A-Z]+$/.test(value);
}

function canonicalActName(value) {
  return String(value || "")
    .replace(/^the\s+/i, "")
    .replace(/^division\s+[A-Z0-9-]+,?\s+title\s+[IVXLCDM0-9-]+\s+of\s+(?:the\s+)?/i, "")
    .replace(/^(?:title\s+)?[IVXLCDM\d-]+\s+of\s+the\s+/i, "")
    .replace(/,\s*hereinafter\s+referred\s+to\s+as\s+the\s+Act\b[\s\S]*$/i, "")
    .replace(/\s+or\s+to\s+the\s+[\s\S]*$/i, "")
    .replace(/,\s*as\s+(?:added|amended|in\s+effect|of\s+the\s+date)[\s\S]*$/i, "")
    .replace(/,\s*\d{4}\s*$/i, "")
    .trim();
}

function namedActContainerPath(value) {
  const text = String(value || "");
  const path = [];
  const division = text.match(/^division\s+([A-Z0-9-]+)\b/i);
  const title = text.match(/^(?:division\s+[A-Z0-9-]+,?\s+)?title\s+([IVXLCDM0-9-]+)(?:\s+of\b|,)/i);
  if (division) path.push(`division-${division[1].toUpperCase()}`);
  if (title) path.push(`title-${title[1].toUpperCase()}`);
  return path;
}

function genericNamedActBefore(input, before) {
  const source = String(input || "").slice(Math.max(0, before - 1600), before);
  const pattern = /\b([A-Z][A-Za-z0-9’'&,-]*(?:\s+(?:[A-Z][A-Za-z0-9’'&,-]*|and|of|the|for|Fiscal|Years?)){0,14}\s+Act(?:\s+of\s+\d{4})?)\b/g;
  let result = "";
  for (const match of source.matchAll(pattern)) result = canonicalActName(match[1]);
  return result;
}

function resolvedSectionContinuationPath(context, title, section, previousPath, tokens) {
  const relative = (tokens || []).map(String);
  for (let retained = previousPath.length; retained >= 0; retained--) {
    if (!plausibleContinuationDepth(previousPath, retained, relative)) continue;
    const candidate = [...previousPath.slice(0, retained), ...relative];
    if (String(title) === "8" && localUscTarget(context, title, section, candidate)) return candidate;
    if (candidate.every((token, depth) => canonicalUscTokenAtDepth(token, depth))) return candidate;
  }
  // Repealed, transferred, and uncodified historical sections are not in
  // the local hierarchy, so their written continuation paths cannot be
  // validated against `uscUnits`. Preserve an explicit sibling continuation
  // structurally: 1485(1), (2) becomes 1485(2), and (a)(1)(A), (B) becomes
  // (a)(1)(B). A repeated leading token supplies its own replacement depth.
  if (!relative.length) return null;
  for (let index = previousPath.length - 1; index >= 0; index--) {
    if (String(previousPath[index]).toLowerCase() === relative[0].toLowerCase()) return [...previousPath.slice(0, index), ...relative];
  }
  const retained = Math.max(0, previousPath.length - Math.max(1, relative.length));
  return [...previousPath.slice(0, retained), ...relative];
}

function sourceCreditContinuationPath(context, section, previousPath, tokens) {
  // Source credits list sibling amendments. A lone (d), (l), (c), or (m)
  // after a subparagraph is a subsection, not an invented Roman clause
  // numbered 500, 50, 100, or 1000. An already written clause retains its
  // explicit level; ordinary (i), (v), and (x) still admit clause readings.
  if (previousPath.length === 3 && /^[a-z]$/.test(previousPath[0]) &&
      tokens.length === 1 && /^[dlcm]$/.test(tokens[0])) return [...tokens];
  return resolvedSectionContinuationPath(context, "", section, previousPath, tokens);
}

function sourceCreditAuthorityPaths(references) {
  const paths = new Map();
  for (const reference of references || []) {
    if (reference.family !== "public-law") continue;
    const path = reference.targetPath || [];
    const index = path.findIndex(token => /^s\d/i.test(token));
    if (index <= 0) continue;
    const key = `${reference.targetCongress}:${reference.targetLaw}:${path[index]}`;
    const prefix = path.slice(0, index);
    if (!paths.has(key)) paths.set(key, new Map());
    const canonical = prefix.map(token => String(token).replace(/^division-/, "d").replace(/^title-/, "t")).join("/");
    paths.get(key).set(canonical, prefix);
  }
  return new Map([...paths].filter(([, values]) => values.size === 1).map(([key, values]) => [key, [...values.values()][0]]));
}

function applySourceCreditAuthorityPaths(references, context) {
  if (!context.sourceCreditAuthorityPaths?.size) return references;
  return references.map(reference => {
    if (reference.family !== "public-law" || !/^s\d/i.test(reference.targetPath?.[0] || "")) return reference;
    const prefix = context.sourceCreditAuthorityPaths.get(`${reference.targetCongress}:${reference.targetLaw}:${reference.targetPath[0]}`);
    return prefix ? { ...reference, targetPath: [...prefix, ...reference.targetPath] } : reference;
  });
}

function resolvedCfrContinuationPath(context, title, section, previousPath, tokens) {
  const relative = (tokens || []).map(String);
  const candidates = [];
  for (let retained = previousPath.length; retained >= 0; retained--) {
    const candidate = [...previousPath.slice(0, retained), ...relative];
    if (canonicalPath(candidate) === canonicalPath(previousPath)) continue;
    candidates.push(candidate);
  }
  const local = candidates.find(candidate => localCfrTarget(context, title, section, candidate));
  if (local) return local;
  if (relative.length === 1 && /^[dlcm]$/.test(relative[0]) && /^[a-z]$/.test(previousPath[0]) && /^\d+$/.test(previousPath[1])) return relative;
  const canonical = candidates.find(candidate => candidate.every((token, depth) => {
    if (depth === 0) return /^[a-z]+$/.test(token);
    if (depth === 1 || depth === 4) return /^\d+$/.test(token);
    if (depth === 2 || depth === 5) return /^[ivxlcdm]+$/.test(token);
    if (depth === 3) return /^[A-Z]+$/.test(token);
    return false;
  }));
  if (canonical) return canonical;
  return relative;
}

function agriculturalCommodityTarget(context) {
  const text = String(context.sourceText || "");
  if (context.kind !== "cfr" || !new Set(["20:655", "29:501", "29:502"]).has(`${context.title}:${context.part}`) ||
      !/agricultural commodit(?:y|ies)/i.test(text) || !/Agricultural Marketing Act,\s+as amended\b/i.test(text) ||
      /\bas (?:in )?effect\b/i.test(text)) return null;
  return { family: "usc", targetKind: "usc", targetTitle: "12", targetSection: "1141j", targetPath: ["f"],
    resolution: localUscTarget(context, "12", "1141j", ["f"]) ? "local" : "official-source-only", officialUrl: houseSectionUrl("12", "1141j"),
    citationNote: "The source cites former Agricultural Marketing Act section 15(g), 12 U.S.C. 1141j(g). That agricultural commodity definition was redesignated subsection (f) by Public Law 110-246, section 1610, effective May 22, 2008." };
}

function namedActTarget(actName, member, context = {}) {
  const cleanActName = canonicalActName(actName);
  const normalized = cleanActName.toLowerCase();
  const writtenContainers = namedActContainerPath(actName);
  if (normalized === "adult education and family literacy act" && String(member.section) === "203") return {
    family: "usc", targetKind: "usc", targetTitle: "29", targetSection: "3272", targetPath: [...(member.tokens || [])],
    resolution: "official-source-only", officialUrl: houseSectionUrl("29", "3272")
  };
  if (normalized === "agricultural marketing act" && String(member.section) === "15" && member.tokens?.join("/") === "g") {
    const commodity = agriculturalCommodityTarget(context);
    if (commodity) return commodity;
  }
  // APA §10(c) was codified as the whole of 5 U.S.C. 704; its source
  // subsection letter is not a subsection of the codified destination.
  if (normalized === "administrative procedure act" && String(member.section) === "10" &&
      member.tokens?.length === 1 && member.tokens[0] === "c") return {
    family: "usc", targetKind: "usc", targetTitle: "5", targetSection: "704", targetPath: [],
    resolution: "official-source-only", officialUrl: houseSectionUrl("5", "704")
  };
  if (normalized === "foreign affairs reform and restructuring act of 1998" && String(member.section) === "2242") return {
    family: "public-law", targetKind: "public-law", targetCongress: "105", targetLaw: "277",
    targetPath: ["division-G", "subdivision-B", "title-XXII", "s2242", ...(member.tokens || [])],
    resolution: "official-source-only", officialUrl: houseSectionUrl("8", "1231"),
    citationNote: "Section 2242 is published in the statutory notes to 8 U.S.C. 1231 under United States Policy With Respect to Involuntary Return of Persons in Danger of Subjection to Torture."
  };
  if (/^(?:ac-?21|american competitiveness in the (?:twenty-first|21st) century act(?: of 2000)?)$/.test(normalized) && String(member.section) === "106") return {
    family: "public-law", targetKind: "public-law", targetCongress: "106", targetLaw: "313",
    targetPath: ["title-I", "s106", ...(member.tokens || [])],
    resolution: "official-source-only", officialUrl: houseSectionUrl("8", "1184"),
    citationNote: "AC21 section 106, as amended by Public Law 107-273, is published in the statutory notes to 8 U.S.C. 1184 under Special Provisions in Cases of Lengthy Adjudications."
  };
  if (/^(?:tvpa|trafficking victims protection act(?: of 2000)?)$/.test(normalized) && String(member.section) === "107") {
    if (member.tokens?.[0] === "c") return {
      family: "usc", targetKind: "usc", targetTitle: "22", targetSection: "7105", targetPath: [...member.tokens],
      resolution: "official-source-only", officialUrl: houseSectionUrl("22", "7105")
    };
    if (member.tokens?.[0] === "e") return {
      family: "public-law", targetKind: "public-law", targetCongress: "106", targetLaw: "386",
      targetPath: ["division-A", "s107", ...member.tokens], resolution: "official-source-only",
      officialUrl: "https://www.govinfo.gov/content/pkg/PLAW-106publ386/pdf/PLAW-106publ386.pdf#page=15",
      citationNote: "TVPA section 107(e) is the original amendatory provision in division A of Public Law 106-386. It amended several INA provisions and is not subsection (e) of 22 U.S.C. 7105."
    };
  }
  if (normalized === "job training partnership act") return {
    family:"public-law", targetKind:"public-law", targetCongress:"97", targetLaw:"300",
    targetPath:[...(String(member.section)==="106" ? ["tI"] : []), `s${member.section}`, ...(member.tokens||[])],
    resolution:"official-source-only", officialUrl:"https://www.govinfo.gov/app/details/PLAW-97publ300"
  };
  if (/^(?:internal revenue code(?: of (?:1954|1986))?|irc)$/.test(normalized)) {
    return { family: "usc", targetKind: "usc", targetTitle: "26", targetSection: String(member.section), targetPath: [...(member.tokens || [])], resolution: "official-source-only", officialUrl: houseSectionUrl("26", member.section) };
  }
  // Pub. L. 96-422, 94 Stat. 1799. Some embedded notes misprint 96-122;
  // that conflicting secondary citation must not erase the Act's identity.
  if (normalized === "refugee education assistance act of 1980") {
    return { family: "public-law", targetKind: "public-law", targetCongress: "96", targetLaw: "422", targetPath: [`s${member.section}`, ...(member.tokens || [])], resolution: "official-source-only", officialUrl: "https://www.govinfo.gov/app/details/PLAW-96publ422" };
  }
  // Section codifications, distinct from the page on which an Act was first
  // enacted. Later-added sections need their own Code destination.
  const codifiedActSections = {
    "social security act:201": ["42", "401"],
    "social security act:210": ["42", "410"],
    "social security act:215": ["42", "415"],
    "social security act:218": ["42", "418"],
    "social security act:218a": ["42", "418a"],
    "social security act:223": ["42", "423"],
    "social security act:230": ["42", "430"],
    "social security act:1614": ["42", "1382c"],
    "social security act:1616": ["42", "1382e"],
    "social security act:1633": ["42", "1383b"],
    "social security act:1931": ["42", "1396u-1"],
    "social security act:1181": ["42", "1320e"],
    "social security act:1855": ["42", "1395w-25"],
    "higher education act of 1965:101": ["20", "1001"],
    "fair labor standards act of 1938:3": ["29", "203"],
    "fair labor standards act of 1938:7": ["29", "207"],
    "fair labor standards act:3": ["29", "203"],
    "fair labor standards act:7": ["29", "207"],
    "flsa:3": ["29", "203"],
    "flsa:7": ["29", "207"],
    "public health service act:319": ["42", "247d"],
    "public health service act:332": ["42", "254e"],
    "civil rights act of 1964:703": ["42", "2000e-2"],
    "civil rights act of 1964:706": ["42", "2000e-5"],
    "civil rights act of 1964:717": ["42", "2000e-16"],
    "foreign intelligence surveillance act of 1978:106": ["50", "1806"],
    "cuban liberty and democratic solidarity (libertad) act of 1996:203": ["22", "6063"],
    "national housing act:221": ["12", "1715l"],
    "trading with the enemy act:5": ["50", "4305"],
    "trading with the enemy act:16": ["50", "4315"],
    "twea:5": ["50", "4305"],
    "twea:16": ["50", "4315"]
  };
  const codified = codifiedActSections[`${normalized}:${String(member.section).toLowerCase()}`];
  if (codified) return { family: "usc", targetKind: "usc", targetTitle: codified[0], targetSection: codified[1],
    targetPath: [...(member.tokens || [])], resolution: "official-source-only", officialUrl: houseSectionUrl(...codified) };
  // 42 U.S.C. 4031 source credit: Pub. L. 90-448, title XIII, §1324,
  // as added by Pub. L. 109-64, §1. The amending law does not own §1324.
  if (normalized === "national flood insurance act of 1968" && String(member.section) === "1324") {
    return { family: "usc", targetKind: "usc", targetTitle: "42", targetSection: "4031", targetPath: [...(member.tokens || [])], resolution: "official-source-only", officialUrl: houseSectionUrl("42", "4031") };
  }
  if (normalized === "ina" || /^immigration and (?:nationality|naturalization) act(?: of \d{4})?$/.test(normalized)) {
    const mapping = context.inaMap?.get(String(member.section || "").toLowerCase());
    const section = String(mapping?.localSection || mapping?.uscSection || "");
    if (!section) return null;
    const noteLocator = /\bnote\b/i.test(String(mapping?.uscLabel || ""));
    const targetPath = noteLocator ? [] : [...(member.tokens || [])].map(String);
    const local = !noteLocator && localUscTarget(context, "8", section, targetPath);
    return {
      family: "usc", targetKind: "usc", targetTitle: "8", targetSection: section, targetPath,
      inaSection: String(member.section), resolution: local ? "local" : "official-source-only", forceOfficial: noteLocator,
      ...(noteLocator ? {targetNote: true, citationNote: "This INA provision is published as a statutory note. The official source includes the note material below the Code section."} : {}),
      officialUrl: houseSectionUrl("8", section),
      ...historicalInaDestination(context, mapping, section, local)
    };
  }
  if (normalized === "hrifa" || /haitian refugee (?:immigration|immigrant) fairness act/.test(normalized)) {
    return { family: "public-law", targetKind: "public-law", targetCongress: "105", targetLaw: "277", targetPath: ["division-A", "title-IX", `section-${member.section}`, ...member.tokens], officialUrl: "https://www.govinfo.gov/app/details/PLAW-105publ277" };
  }
  if (normalized === "nacara" || normalized.includes("nicaraguan adjustment and central american relief act")) {
    return { family: "public-law", targetKind: "public-law", targetCongress: "105", targetLaw: "100", targetPath: ["title-II", `section-${member.section}`, ...member.tokens], officialUrl: "https://www.govinfo.gov/app/details/PLAW-105publ100" };
  }
  if (normalized.includes("selective training and service act of 1940")) {
    return { family: "statutes-at-large", targetKind: "statutes-at-large", targetVolume: "54", targetPage: "885", targetPath: [`section-${member.section}`, ...member.tokens], officialUrl: "https://www.govinfo.gov/app/details/STATUTE-54/STATUTE-54-Pg885" };
  }
  if (normalized.includes("selective service act of 1948")) {
    return { family: "statutes-at-large", targetKind: "statutes-at-large", targetVolume: "62", targetPage: "604", targetPath: [`section-${member.section}`, ...member.tokens], officialUrl: "https://www.govinfo.gov/app/details/STATUTE-62/STATUTE-62-Pg604" };
  }
  if (normalized.startsWith("nationality act of 1940")) {
    return { family: "statutes-at-large", targetKind: "statutes-at-large", targetVolume: "54", targetPage: "1137", targetPath: [`section-${member.section}`, ...member.tokens], officialUrl: "https://www.govinfo.gov/app/details/STATUTE-54/STATUTE-54-Pg1137" };
  }
  const learnedCodification = context.namedActCodifications?.get(`${normalized}:${String(member.section || "").toLowerCase()}`);
  if (learnedCodification) {
    const targetPath = [...(member.tokens || [])].map(String);
    const local = learnedCodification.title === "8" && localUscTarget(context, learnedCodification.title, learnedCodification.section, targetPath);
    return {
      family: "usc", targetKind: "usc", targetTitle: learnedCodification.title, targetSection: learnedCodification.section,
      targetPath, resolution: local ? "local" : "official-source-only", officialUrl: houseSectionUrl(learnedCodification.title, learnedCodification.section)
    };
  }
  const learnedStatute = context.namedActStatutes?.get(normalized);
  if (learnedStatute) {
    return {
      family: "statutes-at-large", targetKind: "statutes-at-large", targetVolume: learnedStatute.volume, targetPage: learnedStatute.page,
      targetPath: [`section-${member.section}`, ...(member.tokens || [])], officialUrl: `https://www.govinfo.gov/app/details/STATUTE-${learnedStatute.volume}/STATUTE-${learnedStatute.volume}-Pg${learnedStatute.page}`
    };
  }
  const learnedPublicLaw = context.namedActPublicLaws?.get(normalized);
  if (learnedPublicLaw) {
    const division = normalized.includes("illegal immigration reform and immigrant responsibility act") && !writtenContainers.some(token => token.toLowerCase() === "division-c") ? ["division-C"] : [];
    return {
      family: "public-law", targetKind: "public-law", targetCongress: learnedPublicLaw.congress, targetLaw: learnedPublicLaw.law,
      targetPath: [...writtenContainers, ...division, `s${member.section}`, ...(member.tokens || [])], officialUrl: `https://www.govinfo.gov/app/details/PLAW-${learnedPublicLaw.congress}publ${learnedPublicLaw.law}`
    };
  }
  const catalogAct = context.namedActs?.get(normalized);
  const writtenPublicLaw = cleanActName.match(/\b(?:Public\s+Law|Pub\.\s*L\.)\s+(\d+)[–—-](\d+)\b/i);
  const publicLaw = catalogAct?.publicLaw?.match(/^(\d+)[–—-](\d+)$/) || writtenPublicLaw;
  if (publicLaw) {
    const congress = publicLaw[1], law = publicLaw[2];
    const division = normalized.includes("illegal immigration reform and immigrant responsibility act") && !writtenContainers.some(token => token.toLowerCase() === "division-c") ? ["division-C"] : [];
    return {
      family: "public-law", targetKind: "public-law", targetCongress: congress, targetLaw: law,
      targetPath: [...writtenContainers, ...division, `section-${member.section}`, ...member.tokens],
      officialUrl: `https://www.govinfo.gov/app/details/PLAW-${congress}publ${law}`
    };
  }
  return {
    family: "unknown", targetKind: "act", targetTitle: cleanActName || "Named Act",
    targetSection: String(member.section || ""), targetPath: [...(member.tokens || [])],
    officialUrl: govInfoSearchUrl(`${cleanActName} section ${member.section}${canonicalPath(member.tokens)}`)
  };
}

function packedTargetBase(target) {
  if (!target) return null;
  const forceOfficial = target.forceOfficial || target.resolution === "official-source-only";
  if (target.family === "statutes-at-large") return { family: target.family, title: target.targetVolume, section: target.targetPage, path: [...(target.targetPath || [])], forceOfficial };
  if (target.family === "public-law") return { family: target.family, title: target.targetCongress, section: target.targetLaw, path: [...(target.targetPath || [])], forceOfficial };
  return { family: target.family, title: target.targetTitle, section: target.targetSection, path: [...(target.targetPath || [])], forceOfficial,
    ...(target.inaSection?{inaSection:target.inaSection}:{}),...(target.targetNote?{targetNote:true}:{}) };
}

function namedActNameBefore(input, before, context) {
  const source = String(input || "").slice(0, before).toLowerCase();
  let result = null;
  const names = new Set([
    "Immigration and Nationality Act",
    "Immigration and Naturalization Act",
    "Immigration and Nationality Act of 1952",
    ...(context.namedActs?.keys?.() || [])
  ]);
  for (const name of names) {
    const index = source.lastIndexOf(String(name).toLowerCase());
    if (index < 0) continue;
    const left = source[index - 1] || " ", right = source[index + name.length] || " ";
    if (/[a-z0-9]/i.test(left) || /[a-z0-9]/i.test(right)) continue;
    if (/^\s+amendments?\b/i.test(source.slice(index + name.length))) continue;
    if (!result || index + name.length > result.end) result = { name, end: index + name.length };
  }
  return result?.name || genericNamedActBefore(input, before);
}

function enclosingAuthoritySectionTarget(context, section, tokens = [], scope = "this-title") {
  const authority = context.enclosingAuthority;
  if (!authority || authority.family !== "public-law" || !authority.title || !authority.section) return null;
  const sourcePath = authority.path || [];
  const sectionIndex = sourcePath.findLastIndex(token => /^(?:s|section-)\d/i.test(token));
  let containers = sectionIndex < 0 ? sourcePath : sourcePath.slice(0, sectionIndex);
  const ownerSection = sectionIndex < 0 ? "" : String(sourcePath[sectionIndex]).replace(/^(?:section-|s)/i, "");
  if (scope === "this-act" && String(section).toLowerCase() !== ownerSection.toLowerCase()) {
    // Another section of the Act need not be in the citing section's title.
    // Keep an enclosing Act division, but require separate evidence for its
    // title. An explicit “of this title” retains the stated title scope.
    const titleIndex = containers.findIndex(token => /^(?:title-|t)[IVXLCDM]+$/i.test(token));
    if (titleIndex >= 0) containers = containers.slice(0, titleIndex);
  }
  return { family: "public-law", title: authority.title, section: authority.section, path: [...containers, `s${section}`, ...tokens.map(String)] };
}

function referencedActSectionTargets(section) {
  const targets = new Map();
  for (const note of section?.notes || []) {
    if (note.topic !== "referencesInText") continue;
    const text = String(note.text || "");
    for (const match of text.matchAll(/(?:\b|Text)section\s+(\d+[A-Za-z]*)(\([A-Za-z0-9-]+\))?[\s\S]{0,160}?\bis\s+section\s+\1(?:\([A-Za-z0-9-]+\))?\s+of\s+act\s+[^.]{0,100}?,\s*which\s+(?:is|was)\s+classified\s+to\s+section\s+(\d+[A-Za-z-]*)\s+of\s+this\s+title\./gi)) {
      const historicalVersion = /^\s*Section\s+\d+[A-Za-z-]*\s+of\s+this\s+title\s+was\s+amended\s+generally\b[^]{0,250}?no\s+longer\s+contains/i.test(text.slice(match.index + match[0].length));
      const path = pathTokens(match[2] || "");
      targets.set(`${match[1].toLowerCase()}:${path.map(token=>token.toLowerCase()).join("/")}`, {
        family:"usc",title:String(section.title || 8),section:match[3],path,historicalVersion
      });
    }
    // House headings are flattened into note text, so the first word can be
    // joined as “References in TextSection …”. Accept that source boundary
    // without accepting “section” embedded in arbitrary words.
    const pattern = /(?:\b|Text)section\s+(\d+[A-Za-z]*(?:\([A-Za-z0-9-]+\)){0,7})(?=[\s,;:.])[\s\S]{0,220}?\bis\s+section\s+\1\s+of\s+act\b[\s\S]{0,220}?\b(\d+)\s+Stat\.\s+(\d+)\b/gi;
    for (const match of text.matchAll(pattern)) {
      // A later amending law's publication page is not the source Act's page.
      const sourceBridge = match[0].slice(match[0].search(/\bof\s+act\b/i));
      if (/\b(?:classified|amended)\b|\bPub\.\s*L\./i.test(sourceBridge)) continue;
      const address = match[1];
      const sectionMatch = address.match(/^(\d+[A-Za-z]*)/);
      if (!sectionMatch) continue;
      const sourceSection = sectionMatch[1];
      const sourcePath = pathTokens(address);
      const key = `${sourceSection.toLowerCase()}:${sourcePath.map(token => token.toLowerCase()).join("/")}`;
      targets.set(key, {
        family: "statutes-at-large",
        title: match[2],
        section: match[3],
        path: [`section-${sourceSection}`, ...sourcePath]
      });
    }
  }
  return targets;
}

function uniqueActSectionCodifications(corpus) {
  const candidates = new Map();
  const add = (key, title, section, forceOfficial = false) => {
    const normalizedKey = String(key || "").toLowerCase();
    if (!normalizedKey || !title || !section) return;
    const identity = `${title}:${section}`;
    if (!candidates.has(normalizedKey)) candidates.set(normalizedKey, new Map());
    candidates.get(normalizedKey).set(identity, { family: "usc", title: String(title), section: String(section), path: [], forceOfficial });
  };
  const resolvedAddresses = members => {
    const addresses = [];
    let section = "";
    let previousPath = [];
    for (const member of members || []) {
      let memberPath;
      if (member.type === "absolute-section-address") {
        section = String(member.section || "");
        memberPath = (member.tokens || []).map(String);
      } else if (section) {
        const relative = (member.tokens || []).map(String);
        const retained = Math.max(0, previousPath.length - Math.max(1, relative.length));
        memberPath = [...previousPath.slice(0, retained), ...relative];
      }
      if (!section || !memberPath) continue;
      previousPath = memberPath;
      addresses.push({ section, path: memberPath });
    }
    return addresses;
  };
  const bracketedUscAddresses = bracket => {
    const explicit = String(bracket || "").match(/\b(?:former\s+|now\s+)?(\d+)\s+U\.?S\.?C\.?\s+/i);
    if (!explicit || !EmbeddedReferences?.parseNumberedSectionReferences) return [];
    const body = String(bracket).slice((explicit.index || 0) + explicit[0].length)
      .replace(/\b(?:former|now)\s+(?=\d)/gi, "")
      .replace(/\s+(?:et\s+seq\.?|note)\b[\s\S]*$/i, "").trim();
    const parsed = EmbeddedReferences.parseNumberedSectionReferences(`${body} of title ${explicit[1]}`)[0];
    return resolvedAddresses(parsed?.members).map(address => ({ ...address, title: explicit[1] }));
  };
  const collect = value => {
    const text = String(value || "");
    // Learn exact source-section-to-Code-section relationships from the
    // House's bracketed parallel citations. A target may omit the written
    // source path (243(h) ... [8 U.S.C. 1253]); in that case the source path
    // remains the intended subdivision under the codified section.
    const pattern = /\bsection\s+(\d+[A-Za-z]*)((?:\([A-Za-z0-9-]+\)){0,7})\s+of\s+(?:the\s+)?[A-Z][A-Za-z0-9’'&.,\-–— ]{0,100}?\s+Act(?:\s+of\s+\d{4})?\s*\[\s*(?:former\s+)?(\d+)\s+U\.?S\.?C\.?\s+(\d+[A-Za-z-]*)((?:\([A-Za-z0-9-]+\)){0,7})/g;
    for (const match of text.matchAll(pattern)) {
      const sourcePath = pathTokens(match[2]);
      const targetPath = pathTokens(match[5]);
      if (targetPath.length && (sourcePath.length !== targetPath.length || !sourcePath.every((token, index) => token.toLowerCase() === targetPath[index].toLowerCase()))) continue;
      const sourceSection = match[1].toLowerCase();
      const exactKey = `${sourceSection}:${sourcePath.map(token => token.toLowerCase()).join("/")}`;
      const nearby = text.slice(match.index, Math.min(text.length, match.index + match[0].length + 180));
      const historical = /\bformer\s+\d+\s+U\.?S\.?C\.?|\bas\s+in\s+effect\b|\bimmediately\s+before\b/i.test(nearby);
      add(sourceSection, match[3], match[4], historical);
      add(exactKey, match[3], match[4], historical);
      if (historical) add(`former:${sourceSection}`, match[3], match[4], true);
    }
    // Also learn coordinated mappings such as “section 319(e) or 322(d) of
    // such Act [8 U.S.C. 1430(e), 1433(d)]”. The source and target lists must
    // have the same cardinality and compatible written paths.
    if (EmbeddedReferences?.parseNumberedSectionReferences) {
      for (const parsed of EmbeddedReferences.parseNumberedSectionReferences(text)) {
        if (!["named-act", "this-act", "that-act", "such-act"].includes(parsed.scope?.type)) continue;
        const suffix = text.slice(parsed.scope.end);
        const bracketMatch = suffix.match(/^\s*\[([^\]]+)\]/);
        if (!bracketMatch) continue;
        const sourceAddresses = resolvedAddresses(parsed.members);
        const targetAddresses = bracketedUscAddresses(bracketMatch[1]);
        if (!sourceAddresses.length || sourceAddresses.length !== targetAddresses.length) continue;
        const nearby = `${bracketMatch[1]} ${suffix.slice(bracketMatch[0].length, bracketMatch[0].length + 160)}`;
        const historical = /\bformer\s+\d+\s+U\.?S\.?C\.?|\bas\s+in\s+effect\b|\bimmediately\s+before\b/i.test(nearby);
        sourceAddresses.forEach((source, index) => {
          const target = targetAddresses[index];
          if (target.path.length && (source.path.length !== target.path.length || !source.path.every((token, pathIndex) => token.toLowerCase() === target.path[pathIndex].toLowerCase()))) return;
          const sourceSection = source.section.toLowerCase();
          add(sourceSection, target.title, target.section, historical);
          add(`${sourceSection}:${source.path.map(token => token.toLowerCase()).join("/")}`, target.title, target.section, historical);
          if (historical) add(`former:${sourceSection}`, target.title, target.section, true);
        });
      }
    }
  };
  const walkNodes = nodes => {
    for (const node of nodes || []) {
      collect(node.heading);
      collect(node.text);
      walkNodes(node.children);
    }
  };
  for (const section of corpus?.title8?.sections || []) {
    collect(section.heading);
    collect(section.preamble);
    walkNodes(section.body);
    for (const note of section.notes || []) { collect(note.heading); collect(note.text); }
  }
  const unique = new Map();
  for (const [sourceSection, targets] of candidates) if (targets.size === 1) unique.set(sourceSection, [...targets.values()][0]);
  return unique;
}

function discoveredNamedActAuthorities(corpus) {
  const publicLawCandidates = new Map();
  const codificationCandidates = new Map();
  const statuteCandidates = new Map();
  const add = (map, key, identity, value) => {
    if (!key) return;
    if (!map.has(key)) map.set(key, new Map());
    map.get(key).set(identity, value);
  };
  const collect = value => {
    const text = String(value || "");
    if (!text || !EmbeddedReferences) return;
    // House notes sometimes flatten a heading directly into its authority
    // line ("Some Act of 1980Pub. L. ..."), while References in Text states
    // the same relationship in prose. Both are exact, corpus-derived
    // evidence of an Act's public-law identity.
    const actNamePattern = "[A-Z][A-Za-z0-9’'&,–—-]*(?:\\s+(?:[A-Z][A-Za-z0-9’'&,–—-]*|and|of|the|for|Fiscal|Years?)){0,14}\\s+Act(?:\\s+of\\s+\\d{4})?";
    const gluedAuthorityPattern = new RegExp(`\\b(${actNamePattern})(?=(?:Public\\s+Law|Pub\\.\\s*L\\.)\\s+\\d+[–—-]\\d+\\b)`, "g");
    for (const match of text.matchAll(gluedAuthorityPattern)) {
      const authority = text.slice(match.index + match[0].length).match(/^(?:Public\s+Law|Pub\.\s*L\.)\s+(\d+)[–—-](\d+)\b/i);
      if (authority) add(publicLawCandidates, canonicalActName(match[1]).toLowerCase(), `${authority[1]}-${authority[2]}`, { congress: authority[1], law: authority[2] });
    }
    const knownAsPattern = new RegExp(`\\b(?:Public\\s+Law|Pub\\.\\s*L\\.)\\s+(\\d+)[–—-](\\d+)\\b[^.;]{0,180}?\\bknown\\s+as\\s+the\\s+(${actNamePattern})`, "gi");
    for (const match of text.matchAll(knownAsPattern)) {
      add(publicLawCandidates, canonicalActName(match[3]).toLowerCase(), `${match[1]}-${match[2]}`, { congress: match[1], law: match[2] });
    }
    for (const match of text.matchAll(/\b(?:Public\s+Law|Pub\.\s*L\.)\s+(\d+)[–—-](\d+)\s*\(\s*[“"']([^()"'”]{2,100}?\s+Act(?:\s+of\s+\d{4})?)[”"']\s*\)/gi)) {
      add(publicLawCandidates, canonicalActName(match[3]).toLowerCase(), `${match[1]}-${match[2]}`, { congress: match[1], law: match[2] });
    }
    const statuteIdentityPattern = new RegExp(`\\b(?:The\\s+)?(${actNamePattern})(?:,\\s*\\d{4})?([\\s\\S]{0,300}?)\\b[Ii]s\\s+[Aa]ct\\b[\\s\\S]{0,180}?\\b(\\d+)\\s+Stat\\.\\s+([\\d,]+)\\b`, "g");
    for (const match of text.matchAll(statuteIdentityPattern)) {
      if (/\bAct\b/.test(match[2])) continue;
      const page = match[4].replace(/,/g, "");
      add(statuteCandidates, canonicalActName(match[1]).toLowerCase(), `${match[3]}:${page}`, { volume: match[3], page });
    }
    const parsed = [
      ...(EmbeddedReferences.parseNumberedSectionReferences?.(text) || []),
      ...(EmbeddedReferences.parseEmbeddedReferences?.(text) || [])
    ];
    for (const candidate of parsed) {
      const scope = candidate.scope || candidate.base?.scope;
      if (!scope || !["named-act", "this-act", "that-act", "such-act"].includes(scope.type)) continue;
      const actName = scope.type === "named-act" ? canonicalActName(scope.actName) : genericNamedActBefore(text, scope.start);
      const actKey = actName.toLowerCase();
      const sourceSection = String(candidate.members?.find(member => member.section)?.section || candidate.baseSection || "");
      const sourceTokens = candidate.members?.find(member => member.section)?.tokens || candidate.baseTokens || [];
      if (!actKey || !sourceSection) continue;
      const suffix = text.slice(scope.end, Math.min(text.length, scope.end + 260));
      const publicLaw = suffix.match(/^([^.;“”]{0,180}?)(?:Public\s+Law|Pub\.\s*L\.)\s+(\d+)[–—-](\d+)\b/i);
      if (publicLaw && !/\b(?:Subsec|Amendment)\b/i.test(publicLaw[1])) {
        add(publicLawCandidates, actKey, `${publicLaw[2]}-${publicLaw[3]}`, { congress: publicLaw[2], law: publicLaw[3] });
      }
      const exactPublicLaw = suffix.match(new RegExp(`^[\\s\\S]{0,320}?\\bis\\s+section\\s+${sourceSection}(?:\\([A-Za-z0-9-]+\\)){0,7}\\s+of\\s+(?:Public\\s+Law|Pub\\.\\s*L\\.)\\s+(\\d+)[–—-](\\d+)\\b`, "i"));
      if (exactPublicLaw) add(publicLawCandidates, actKey, `${exactPublicLaw[1]}-${exactPublicLaw[2]}`, { congress: exactPublicLaw[1], law: exactPublicLaw[2] });
      const usc = suffix.match(/^([^.;“”]{0,180}?)[\[(]\s*(\d+)\s+U\.?S\.?C\.?\s+(\d+[A-Za-z]*(?:[–—-]\d+[A-Za-z]*)?)((?:\([A-Za-z0-9-]+\)){0,7})/i);
      // A later, separately named Act owns its own parenthetical Code cite.
      // Do not learn “Alien Registration Act §36 = 22 U.S.C. 611” from the
      // following Foreign Agents Registration Act's classification.
      if (!usc || /\b(?:Subsec|Amendment|Act)\b/i.test(usc[1])) continue;
      const afterUsc = suffix.slice((usc.index || 0) + usc[0].length);
      // "8 U.S.C. 1522 note" locates uncodified source material under a
      // Code section; it does not codify the named Act as section 1522.
      if (/^\s+note\b/i.test(afterUsc)) continue;
      const targetPath = pathTokens(usc[4]);
      const compatible = !sourceTokens.length || !targetPath.length || sourceTokens.every((token, index) => String(token).toLowerCase() === String(targetPath[index] || "").toLowerCase());
      if (compatible) add(codificationCandidates, `${actKey}:${sourceSection.toLowerCase()}`, `${usc[2]}:${usc[3].replace(/[–—]/g, "-")}`, { title: usc[2], section: usc[3].replace(/[–—]/g, "-") });
    }
  };
  const walkNodes = nodes => {
    for (const node of nodes || []) {
      collect(node.heading);
      collect(node.text);
      walkNodes(node.children);
    }
  };
  for (const section of corpus?.title8?.sections || []) {
    collect(section.heading);
    collect(section.preamble);
    walkNodes(section.body);
    for (const note of section.notes || []) { collect(note.heading); collect(note.text); }
  }
  const namedActPublicLaws = new Map();
  for (const [key, values] of publicLawCandidates) if (values.size === 1) namedActPublicLaws.set(key, [...values.values()][0]);
  const namedActCodifications = new Map();
  for (const [key, values] of codificationCandidates) if (values.size === 1) namedActCodifications.set(key, [...values.values()][0]);
  const namedActStatutes = new Map();
  for (const [key, values] of statuteCandidates) if (values.size === 1) namedActStatutes.set(key, [...values.values()][0]);
  return { namedActPublicLaws, namedActCodifications, namedActStatutes };
}

function anaphoricActSectionTarget(input, candidate, member, context) {
  const scope = candidate?.scope || candidate?.base?.scope;
  if (!scope || !["this-act", "that-act", "such-act"].includes(scope.type)) return null;
  if (scope.type === "this-act") {
    const enclosing = enclosingAuthoritySectionTarget(context, member.section, member.tokens || [], scope.type);
    if (enclosing) return enclosing;
    if (context.quotedScope) return null;
  }
  const exactKey = `${String(member.section || "").toLowerCase()}:${(member.tokens || []).map(token => String(token).toLowerCase()).join("/")}`;
  const referencedTarget = context.actSectionTargets?.get(exactKey) || context.actSectionTargets?.get(`${String(member.section || "").toLowerCase()}:`);
  if (referencedTarget) return { ...referencedTarget, path: referencedTarget.family === "usc" ? [...(member.tokens || [])] : [...referencedTarget.path] };
  const sourceText = String(input || "");
  const ownHistoricalContext = sourceText.slice(candidate.start, Math.min(sourceText.length, (candidate.scope?.end || candidate.end || 0) + 220));
  const precedingDescription = sourceText.slice(Math.max(0, candidate.start - 120), candidate.start);
  const historicalVersion = /\b(?:old|former)\b|\bas\s+in\s+effect\b|\bimmediately\s+before\b/i.test(ownHistoricalContext) ||
    /\bsuspension\s+of\s+deportation[\s\S]{0,80}\b(?:under|pursuant\s+to)\s*$/i.test(precedingDescription) ||
    /\bdeportation\s+(?:is|being|was|has\s+been)?\s*withheld[\s\S]{0,50}\bunder\s*$/i.test(precedingDescription);
  // A named antecedent owns “that Act” before any corpus-wide shorthand
  // crosswalk for the same section number (for example FISA 106, not INA106).
  const amendmentHeading = context.sourceTopic === "amendments"
    ? [...sourceText.slice(0, candidate.start).matchAll(/\b(?:Subsecs?|Pars?|Subpars?)\.\s*(?:\([A-Za-z0-9-]+\))+/g)].at(-1)
    : null;
  const antecedentStart = amendmentHeading ? amendmentHeading.index + amendmentHeading[0].length : 0;
  const antecedentText = sourceText.slice(antecedentStart, scope.start);
  const nearbyActName = genericNamedActBefore(antecedentText, antecedentText.length);
  if (nearbyActName && !/^immigration and (?:nationality|naturalization) act/i.test(nearbyActName)) {
    const named = packedTargetBase(namedActTarget(nearbyActName, member, context));
    if (named && named.family !== "unknown") return named;
  }
  const learnedExact = context.kind === "usc" ? context.actSectionCodifications?.get(exactKey) : null;
  const learnedFormer = context.kind === "usc" && historicalVersion
    ? context.actSectionCodifications?.get(`former:${String(member.section || "").toLowerCase()}`)
    : null;
  const learnedCodification = learnedFormer || learnedExact;
  if (learnedCodification) return { ...learnedCodification, path: (member.tokens || []).map(String), forceOfficial: Boolean(learnedCodification.forceOfficial || historicalVersion) };
  if (nearbyActName) return packedTargetBase(namedActTarget(nearbyActName, member, context));
  // This index is learned from Title 8's own bracketed parallel citations.
  // Do not project it into CFR prose, whose “Act” antecedent is governed by
  // that CFR scope's separate named-Act policy and local source context.
  const codification = context.kind === "usc"
    ? context.actSectionCodifications?.get(String(member.section || "").toLowerCase())
    : null;
  if (codification) return { ...codification, path: (member.tokens || []).map(String), forceOfficial: Boolean(codification.forceOfficial || historicalVersion) };
  const actName = namedActNameBefore(antecedentText, antecedentText.length, context);
  return actName ? packedTargetBase(namedActTarget(actName, member, context)) : null;
}

function immediateBracketedParallelTargets(candidate, sourceText = "") {
  if (!EmbeddedReferences?.parseNumberedSectionReferences) return [];
  const after = Number(candidate?.scope?.end ?? candidate?.base?.scope?.end ?? candidate?.end ?? 0);
  const tail = String(sourceText || "").slice(after).trimStart();
  const end = tail[0] === "[" ? tail.indexOf("]") + 1 : tail[0] === "(" ? balancedParentheticalEnd(tail, 0) : -1;
  if (end <= 1) return [];
  const parallelText = tail.slice(1, end - 1);
  const explicit = parallelText.match(/^\s*(?:former\s+|now\s+)?(\d+)\s+U\.?S\.?C\.?\s+/i);
  if (!explicit) return [];
  const body = parallelText.slice((explicit.index || 0) + explicit[0].length)
    .replace(/\b(?:former|now)\s+(?=\d)/gi, "")
    .replace(/\s+(?:et\s+seq\.?|note)\b[\s\S]*$/i, "").trim();
  const parsed = EmbeddedReferences.parseNumberedSectionReferences(`sections ${body} of title ${explicit[1]}`)[0];
  if (!parsed?.members?.length || parsed.members.length !== (candidate.members || []).length) return [];
  let section = "";
  let previousPath = [];
  return parsed.members.map(member => {
    let path;
    if (member.type === "absolute-section-address") {
      section = String(member.section || "");
      path = (member.tokens || []).map(String);
    } else if (section) {
      const continuation = (member.tokens || []).map(String);
      let retained = previousPath.length;
      while (retained >= 0 && !plausibleContinuationDepth(previousPath, retained, continuation)) retained--;
      if (retained < 0) return null;
      path = [...previousPath.slice(0, retained), ...continuation];
    }
    if (!section || !path) return null;
    previousPath = path;
    return {
      family: "usc", title: explicit[1], section, path,
      parallelEvidence: /\bnote\b/i.test(parallelText) ? "note-locator" : "immediate-bracket", parallelMatch: /\bnote\b/i.test(parallelText) ? "note-locator" : "aligned-list",
      ...(/\bnote\b/i.test(parallelText) ? { targetNote: true, path: [] } : {}),
      forceOfficial: /\bformer\b|\bnote\b/i.test(parallelText)
    };
  });
}

function followingParallelTarget(candidate, member, anchorReferences = [], allowPathProjection = false, sourceText = "") {
  const suffix = [...(member?.tokens || [])].map(String);
  if (!suffix.length && !member?.section) return null;
  const after = Number(candidate?.base?.scope?.end ?? candidate?.scope?.end ?? candidate?.base?.end ?? candidate?.end ?? 0);
  const references = anchorReferences
    .filter(reference => reference.start >= after && reference.start - after <= 500 && ["usc", "public-law", "statutes-at-large"].includes(reference.family))
    .sort((left, right) => {
      const qualifier = reference => String(sourceText || "").slice(Math.max(after, reference.start - 24), reference.start).match(/\b(now|former)\s*$/i)?.[1]?.toLowerCase() || "";
      const priority = reference => qualifier(reference) === "now" ? 0 : 1;
      return priority(left) - priority(right) || left.start - right.start || left.end - right.end;
    });
  for (const reference of references) {
    const target = packedTargetBase(reference);
    if (!target?.section) continue;
    const targetPath = (target.path || []).map(String);
    const projectionBridge = String(sourceText || "").slice(after, reference.start);
    const isImmediateBracketedParallel = /^\s*[\[(]\s*(?:\[\s*)?(?:former|now)?\]?\s*$/i.test(projectionBridge);
    // A directly adjacent Code citation also supplies a whole-section
    // codification: "section 564 of the ... Act, 21 U.S.C. 360bbb-3".
    // Requiring only a comma bridge prevents inference across other prose.
    const isCodeNoteLocator = reference.family === "usc" && /^\s+note\b/i.test(String(sourceText || "").slice(reference.end));
    if (!suffix.length && !targetPath.length && target.family === "usc" && !isCodeNoteLocator && /^\s*,\s*$/.test(projectionBridge)) {
      return { ...target, parallelEvidence: "immediate-comma", parallelMatch: "exact-path" };
    }
    const qualifier = String(sourceText || "").slice(Math.max(after, reference.start - 24), reference.start).match(/\b(now|former)\s*$/i)?.[1]?.toLowerCase() || "";
    if (isCodeNoteLocator) return { ...target, path: [], targetNote: true, parallelEvidence: "note-locator", parallelMatch: "note-locator", forceOfficial: true };
    if (qualifier === "now") return { ...target, parallelEvidence: "current-recodification", parallelMatch: "current-recodification", forceOfficial: true };
    if (suffix.length && pathEndsWith(targetPath, suffix)) return {
      ...target,
      parallelEvidence: isImmediateBracketedParallel ? "immediate-bracket" : "following-context",
      parallelMatch: "exact-path"
    };
    // Parallel codifications sometimes cite either the enclosing section
    // ("243(h) ... [8 U.S.C. 1253]") or a more specific subdivision named
    // elsewhere in the sentence. The written Act path remains the exact
    // target path when it is a prefix of, or omitted from, that USC anchor.
    if (allowPathProjection && isImmediateBracketedParallel && target.family === "usc" && (targetPath.length === 0 || suffix.every((token, index) => token.toLowerCase() === String(targetPath[index] || "").toLowerCase()))) {
      return { ...target, path: [...suffix], parallelEvidence: "immediate-bracket", parallelMatch: "projected-path" };
    }
    if (allowPathProjection && isImmediateBracketedParallel && target.family === "public-law" && targetPath.length === 0 && member?.section) {
      return { ...target, path: [`s${member.section}`, ...suffix], parallelEvidence: "immediate-bracket", parallelMatch: "projected-path" };
    }
    const namedActPublicLaw = (candidate?.scope || candidate?.base?.scope)?.type === "named-act" && target.family === "public-law" &&
      targetPath.length === 0 && member?.section && reference.start - after <= 240 && !/[.;!?]\s+[A-Z]/.test(projectionBridge);
    if (namedActPublicLaw) {
      const scopedActName = (candidate?.scope || candidate?.base?.scope)?.actName;
      const containers = namedActContainerPath(scopedActName);
      if (canonicalActName(scopedActName).toLowerCase().includes("illegal immigration reform and immigrant responsibility act") && !containers.some(token => token.toLowerCase() === "division-c")) containers.push("division-C");
      return { ...target, path: [...containers, `s${member.section}`, ...suffix], parallelEvidence: "same-citation-public-law", parallelMatch: "same-citation-public-law", forceOfficial: true };
    }
  }
  return null;
}

function followingParallelBase(candidate, anchorReferences = [], allowPathProjection = false, sourceText = "") {
  if (allowPathProjection && candidate?.baseSection) {
    const writtenBase = followingParallelTarget(candidate, {
      section: candidate.baseSection,
      tokens: candidate.baseTokens || []
    }, anchorReferences, true, sourceText);
    if (writtenBase) return writtenBase;
  }
  for (const member of candidate?.members || []) {
    const target = followingParallelTarget(candidate, member, anchorReferences, allowPathProjection, sourceText);
    if (!target) continue;
    return { ...target, path: target.path.slice(0, target.path.length - member.tokens.length) };
  }
  return null;
}

function followingDefinedTermBase(input, phrase, anchorReferences = []) {
  if (phrase?.members?.length !== 1) return null;
  const suffix = (phrase.members[0].tokens || []).map(String);
  if (!suffix.length) return null;
  const candidates = [];
  for (const reference of anchorReferences
    .filter(item => item.start >= phrase.end && item.start - phrase.end <= 120)
    .sort((left, right) => left.start - right.start || left.end - right.end)) {
    if (!/\bas\s+defined\s+in\b/i.test(String(input || "").slice(phrase.end, reference.start))) continue;
    const target = packedTargetBase(reference);
    if (!target?.section) continue;
    for (let index = 0; index + suffix.length <= target.path.length; index++) {
      if (!suffix.every((token, offset) => String(target.path[index + offset]).toLowerCase() === token.toLowerCase())) continue;
      candidates.push({ ...target, path: target.path.slice(0, index) });
      break;
    }
  }
  const unique = new Map(candidates.map(target => [`${target.family}:${target.title}:${target.section}:${target.path.join("/")}`, target]));
  return unique.size === 1 ? [...unique.values()][0] : null;
}

function writtenBaseTarget(candidate, anchorReferences = []) {
  if (!candidate?.baseSection) return null;
  const expectedPath = (candidate.baseTokens || []).map(String);
  const reference = anchorReferences.find(item => {
    // A CFR-to-INA anchor may intentionally extend through its trailing
    // “of the Act” wording, beyond the parser's structural base span. Its
    // start still identifies the exact written section container.
    if (item.start < candidate.base.start || item.start >= candidate.base.end) return false;
    const sourceSection = String(item.inaSection || item.targetSection || "");
    return sourceSection.toLowerCase() === String(candidate.baseSection).toLowerCase() &&
      pathEndsWith((item.targetPath || []).map(String), expectedPath);
  });
  return packedTargetBase(reference);
}

function referenceFieldsForTarget(context, target) {
  const local = embeddedTargetExists(context, target);
  const fields = {
    family: target.family,
    targetKind: target.family,
    targetPath: [...(target.path || [])],
    forceOfficial: Boolean(target.forceOfficial),
    resolution: target.forceOfficial ? "official-source-only" : local ? "local" : "official-source-only",
    officialUrl: embeddedOfficialUrl(target)
  };
  if (target.inaSection) fields.inaSection=target.inaSection;
  if (target.historicalVersion) Object.assign(fields, {historicalEditionGuard:true,forceOfficial:true,resolution:"official-source-only",
    citationNote:"The source identifies the former provision and expressly explains that the later general amendment removed its cited subsection. A matching historical version has not been verified."});
  if (target.targetNote) Object.assign(fields, { targetNote: true, forceOfficial: true, resolution: "official-source-only",
    citationNote: "This citation identifies a statutory note. The official source includes the notes below the codified section." });
  if (target.family === "statutes-at-large") Object.assign(fields, { targetVolume: target.title, targetPage: target.section });
  else if (target.family === "public-law") Object.assign(fields, { targetCongress: target.title, targetLaw: target.section });
  else Object.assign(fields, { targetTitle: target.title, targetSection: target.section });
  return fields;
}

function namedInstrumentTarget(instrumentName, member) {
  const normalized = String(instrumentName || "").toLowerCase();
  if (normalized === "agreement regarding the headquarters of the united nations") {
    return {
      family: "statutes-at-large",
      targetKind: "statutes-at-large",
      targetVolume: "61",
      targetPage: "758",
      targetPath: [`section-${member.section}`, ...member.tokens],
      officialUrl: "https://www.govinfo.gov/content/pkg/STATUTE-61/pdf/STATUTE-61-Pg756-2.pdf" + (String(member.section) === "11" ? "#page=6" : ""),
      citationNote: "The official archive contains the joint resolution and the United Nations Headquarters Agreement. Section 11 appears at 61 Stat. 761."
    };
  }
  return null;
}

function namedInstrumentBaseAfter(input, candidate) {
  if (!candidate?.baseSection) return null;
  const suffix = String(input || "").slice(candidate.base.end);
  const match = suffix.match(/^\s+of\s+(?:the\s+)?(Agreement\s+regarding\s+the\s+Headquarters\s+of\s+the\s+United\s+Nations|Headquarters\s+Agreement\s+with\s+the\s+United\s+Nations)\b/i);
  if (!match) return null;
  const target = namedInstrumentTarget("Agreement regarding the Headquarters of the United Nations", {
    section: candidate.baseSection,
    tokens: candidate.baseTokens || []
  });
  if (!target) return null;
  return {
    family: target.family,
    title: target.targetVolume,
    section: target.targetPage,
    path: target.targetPath,
    kind: candidate.baseKind,
    sourceId: candidate.sourceId,
    start: candidate.base.start,
    end: candidate.base.end + match[0].length,
    text: String(input || "").slice(candidate.base.start, candidate.base.end + match[0].length)
  };
}

function numberedSectionEvidence(context, member, candidate, reference, title, section, path) {
  return {
    resolverVersion: EMBEDDED_RESOLVER_VERSION,
    ruleId: reference.ruleId,
    sourceArtifact: context.uscSourceArtifact || "house-title-8-xml",
    sourceId: context.sourceId,
    sourceField: context.sourceField || "text",
    sourceTextSha256: context.sourceTextSha256 || sourceTextHash(context.sourceText || ""),
    sourceSpan: { start: member.start, end: member.end, text: member.text },
    parsedUnit: "section",
    relativePath: [...(member.tokens || [])],
    base: { kind: "section", path: [], sourceId: context.sourceId, start: candidate.start, end: candidate.end, text: candidate.text },
    target: { family: reference.family, title: title || reference.targetCongress || reference.targetVolume || "", section: section || reference.targetLaw || reference.targetPage || "", path: [...path] },
    validation: { sectionExists: Boolean(section || reference.targetLaw || reference.targetPage), pathExists: reference.resolution === "local", unitCompatible: true, unique: true }
  };
}

function precedingPublicLawAuthority(input, before, anchorReferences = []) {
  const reference = anchorReferences
    .filter(item => item.family === "public-law" && item.end <= before && before - item.end <= 700)
    .sort((left, right) => right.end - left.end)[0];
  if (!reference) return null;
  const bridge = String(input || "").slice(reference.end, before);
  if (/\]|;|[!?][”"')\]]*\s+|\.[”"')\]]*\s+[A-Z]/.test(bridge)) return null;
  return packedTargetBase(reference);
}

function publicLawMemberTarget(authority, member) {
  if (!authority || authority.family !== "public-law") return null;
  const authorityPath = (authority.path || []).map(String);
  let sectionIndex = -1;
  for (let index = authorityPath.length - 1; index >= 0; index--) {
    if (/^(?:s|section-)\d+[A-Za-z]*$/i.test(authorityPath[index])) { sectionIndex = index; break; }
  }
  const containers = sectionIndex >= 0 ? authorityPath.slice(0, sectionIndex) : authorityPath;
  return {
    family: "public-law", targetKind: "public-law", targetCongress: authority.title, targetLaw: authority.section,
    targetPath: [...containers, `s${member.section}`, ...(member.tokens || [])], resolution: "official-source-only",
    officialUrl: `https://www.govinfo.gov/app/details/PLAW-${authority.title}publ${authority.section}`
  };
}

function historicalCfrReferenceFields(input, candidate) {
  const scope = candidate.scope || candidate.base?.scope;
  if (!scope) return {};
  const followingDate = /^\s*,?\s*\(?\s*as\s+in\s+effect\b/i.test(input.slice(scope.end));
  const precedingDate = /\bin\s+effect\s+on\s+[A-Za-z]+\s+\d{1,2},\s*\d{4}\s*\(\s*as\s+described\s+in\s*$/i.test(input.slice(0, candidate.start));
  if (!followingDate && !precedingDate) return {};
  // A current local section is not evidence of its earlier wording. Keep the
  // written locator and make the official link's current-edition scope clear.
  return { forceOfficial: true, resolution: "official-source-only",
    citationNote: "This citation specifies a historical version. The official link opens the current CFR section; consult the official historical editions for the cited version." };
}

function numberedSectionReferenceCandidates(text, context, anchorReferences = []) {
  if (!EmbeddedReferences?.parseNumberedSectionReferences) return [];
  const input = String(text || "");
  const parsed = EmbeddedReferences.parseNumberedSectionReferences(input);
  const results = [];
  for (const [index, match] of [...input.matchAll(/\bsections?\s+(\d+[A-Za-z-]*)((?:\s*\([A-Za-z0-9-]+\))+?)\s+of\s+([A-Z][A-Z0-9-]{2,})\b/g)].entries()) {
    const catalogAct = context.namedActs?.get(String(match[3]).toLowerCase());
    if (!catalogAct) continue;
    const member = { start: match.index, end: match.index + match[0].length, text: match[0], section: match[1], tokens: pathTokens(match[2]) };
    const target = namedActTarget(catalogAct.name || match[3], member, context);
    if (!target) continue;
    const reference = {
      id: makeId(context, match.index, "embedded-named-act-section", index),
      start: match.index,
      end: match.index + match[0].length,
      text: match[0],
      ...target,
      resolution: target.resolution || "official-source-only",
      provenance: "deterministic-context",
      ruleId: "embedded-named-act-section"
    };
    const evidenceTarget = packedTargetBase(target);
    reference.evidenceRecord = numberedSectionEvidence(context, member, { start: member.start, end: member.end, text: member.text }, reference,
      evidenceTarget?.title, evidenceTarget?.section, evidenceTarget?.path || []);
    results.push(reference);
  }
  let authorityTitle = "";
  const precedingTitle = before => {
    const reference = anchorReferences.filter(item => item.family === "usc" && item.targetTitle && item.end <= before).sort((left, right) => left.end - right.end).at(-1);
    return String(reference?.targetTitle || "");
  };
  for (const candidate of parsed) {
    if (candidate.scope.type === "named-act" || candidate.scope.type === "named-instrument" || candidate.scope.type === "public-law" || ["this-act", "that-act", "such-act"].includes(candidate.scope.type)) {
      const ruleId = candidate.scope.type === "named-instrument" ? "embedded-named-instrument-section" : "embedded-named-act-section";
      const toSectionBoundary = candidate.members.findIndex((member, index) => index > 0 && /\bto\s+sections?\b/i.test(input.slice(candidate.members[index - 1].end, member.start)));
      const precedingAuthority = toSectionBoundary > 0 ? precedingPublicLawAuthority(input, candidate.start, anchorReferences) : null;
      let sourceSection = "";
      let previousSourcePath = [];
      const resolvedMembers = candidate.members.map(member => {
        let tokens;
        if (member.type === "absolute-section-address") {
          sourceSection = String(member.section);
          tokens = [...(member.tokens || [])].map(String);
        } else {
          if (!sourceSection) return null;
          tokens = resolvedSectionContinuationPath(context, String(context.title || "8"), sourceSection, previousSourcePath, member.tokens || []);
        }
        if (!tokens) return null;
        previousSourcePath = tokens;
        return { ...member, section: sourceSection, tokens };
      });
      const alignedParallelTargets = immediateBracketedParallelTargets(candidate, input);
      const references = resolvedMembers.map((member, index) => {
        if (!member) return null;
        let parallel = alignedParallelTargets[index] || followingParallelTarget(candidate, member, anchorReferences, context.kind === "usc", input);
        // Use the already corrected source anchor, rather than reparsing the
        // misprinted title in an adjacent parenthesis ahead of its correction.
        const correctedParallel = parallel && anchorReferences.find(reference => reference.ruleId === "source-bracket-editorial-correction" &&
          reference.start >= candidate.scope.end && /^\s*\(\s*$/.test(input.slice(candidate.scope.end, reference.start)) &&
          reference.targetSection === parallel.section && canonicalPath(reference.targetPath) === canonicalPath(parallel.path));
        if (correctedParallel) parallel = { ...parallel, ...packedTargetBase(correctedParallel) };
        // A single following Code locator cannot identify multiple distinct
        // Act sections. Only an aligned list establishes that correspondence.
        if (!alignedParallelTargets[index] && parallel?.family === "usc" &&
          new Set(resolvedMembers.filter(Boolean).map(item => item.section)).size > 1) parallel = null;
        const anaphoricTarget = anaphoricActSectionTarget(input, candidate, member, context);
        const priorPublicLawTarget = precedingAuthority && index < toSectionBoundary ? publicLawMemberTarget(precedingAuthority, member) : null;
        const namedTarget = priorPublicLawTarget || (candidate.scope.type === "public-law"
            ? {
              family: "public-law", targetKind: "public-law", targetCongress: candidate.scope.congress, targetLaw: candidate.scope.law,
              targetPath: [...(candidate.scope.containers || []), `s${member.section}`, ...(member.tokens || [])], resolution: "official-source-only",
              officialUrl: `https://www.govinfo.gov/app/details/PLAW-${candidate.scope.congress}publ${candidate.scope.law}`
            }
          : candidate.scope.type === "named-act"
            ? namedActTarget(candidate.scope.actName, member, context)
            : candidate.scope.type === "named-instrument"
              ? namedInstrumentTarget(candidate.scope.instrumentName, member)
              : anaphoricTarget ? referenceFieldsForTarget(context, anaphoricTarget) : null);
        const namedBase = packedTargetBase(namedTarget);
        // An INA crosswalk is not displaced by a nonexistent Title 8 Code
        // number in a parenthetical typo. Real former Code sections remain
        // eligible parallel targets and retain their historical identity.
        if (namedTarget?.inaSection && parallel?.family === "usc" && parallel.title === "8" &&
            !context.uscSections?.has(`8:${parallel.section}`)) parallel = null;
        const sameTargetIgnoringCase = namedBase && parallel && namedBase.family === parallel.family &&
          String(namedBase.title).toLowerCase() === String(parallel.title).toLowerCase() &&
          String(namedBase.section).toLowerCase() === String(parallel.section).toLowerCase() &&
          namedBase.path.length === (parallel.path || []).length && namedBase.path.every((token, pathIndex) => String(token).toLowerCase() === String(parallel.path[pathIndex]).toLowerCase());
        const parallelDropsKnownContainers = namedBase && parallel && namedBase.family === parallel.family &&
          String(namedBase.title).toLowerCase() === String(parallel.title).toLowerCase() &&
          String(namedBase.section).toLowerCase() === String(parallel.section).toLowerCase() &&
          namedBase.path.length > (parallel.path || []).length &&
          (pathEndsWith(namedBase.path, parallel.path || []) || namedBase.family === "usc" && pathStartsWith(namedBase.path, parallel.path || []));
        // Exact matching paths and explicit current/note locators can supply
        // an unknown authority. An adjacent bracket can override a known
        // target when it identifies a genuinely different codification, but
        // not merely to copy a publisher's case typo into the statutory path.
        const parallelCanSupplyUnknown = (!namedTarget || namedTarget.family === "unknown") && ["exact-path", "current-recodification", "note-locator", "same-citation-public-law"].includes(parallel?.parallelMatch);
        const target = parallel && ((["immediate-bracket", "immediate-comma"].includes(parallel.parallelEvidence) && !sameTargetIgnoringCase && !parallelDropsKnownContainers) || parallelCanSupplyUnknown)
          ? referenceFieldsForTarget(context, parallel)
          : namedTarget;
        if (!target) return null;
        const historicalVersion = /\b(?:old|former)\s*$/i.test(input.slice(Math.max(0, candidate.start - 24), candidate.start)) ||
          /\bas\s+in\s+effect\s+before\b/i.test(input.slice(candidate.start, Math.min(input.length, candidate.scope.end + 140)));
        const forceOfficial = Boolean(historicalVersion || target.forceOfficial);
        const resolution = forceOfficial ? "official-source-only" : target.resolution || "official-source-only";
        const reference = {
          id: makeId(context, member.start, ruleId, index), start: member.start, end: member.end, text: member.text,
          ...target, ...(namedTarget?.inaSection ? {inaSection: namedTarget.inaSection} : {}), resolution, forceOfficial, provenance: "deterministic-context", ruleId
        };
        const evidenceTarget = packedTargetBase(target);
        reference.evidenceRecord = numberedSectionEvidence(context, member, candidate, reference, evidenceTarget?.title, evidenceTarget?.section, evidenceTarget?.path || []);
        return reference;
      }).filter(Boolean);
      const complete = references.length === candidate.members.length;
      recordEmbeddedAudit(context, complete ? (references.every(reference => reference.resolution === "local") ? "resolved-local" : "resolved-official-source-only") : "unresolved", candidate, { ruleId, reason: "named-authority-continuation-failed" });
      results.push(...references);
      continue;
    }
    const currentCodeScope = ["this-title", "this-chapter", "this-subchapter"].includes(candidate.scope.type);
    const editorialBracket = input.lastIndexOf('[',candidate.start)>input.lastIndexOf(']',candidate.start);
    if (currentCodeScope && context.quotedScope && !editorialBracket) {
      let section='',previousPath=[];
      for (const [index,member] of candidate.members.entries()) {
        if (member.type==='absolute-section-address') section=String(member.section);
        const targetPath=member.type==='absolute-section-address' ? member.tokens : resolvedSectionContinuationPath(context,'',section,previousPath,member.tokens);
        if (!targetPath) continue;
        previousPath=targetPath;
        const target=enclosingAuthoritySectionTarget(context,section,targetPath);
        const start=index===0 && /^sections?\b/i.test(input.slice(candidate.start)) ? candidate.start : member.start;
        if (target) results.push({id:makeId(context,start,'embedded-named-act-section',index),start,end:member.end,text:input.slice(start,member.end),
          ...referenceFieldsForTarget(context,target),provenance:'deterministic-context',ruleId:'embedded-named-act-section'});
      }
      continue;
    }
    const cfrThisTitle = context.kind === "cfr" && currentCodeScope &&
      candidate.members.some(member => member.type === "absolute-section-address" && String(member.section).includes("."));
    const titleAntecedent = ["such-title", "that-title"].includes(candidate.scope.type) ? writtenTitleBefore(input, candidate.scope.start) : null;
    const cfrScope = candidate.scope.family === "cfr" || titleAntecedent?.family === "cfr" || cfrThisTitle;
    let title = cfrThisTitle ? String(context.title || "")
      : candidate.scope.type === "numbered-title" ? String(candidate.scope.title)
      : currentCodeScope ? String(context.title || "8")
      : candidate.scope.type === "such-title" || candidate.scope.type === "that-title" ? titleAntecedent?.title
      : authorityTitle || precedingTitle(candidate.start);
    if (!title) {
      recordEmbeddedAudit(context, "ambiguous", candidate, { ruleId: "embedded-numbered-section-list", reason: "missing-title-antecedent" });
      continue;
    }
    let earlierGroupTitle = "";
    let finalTitleGroupStart = 0;
    if (candidate.scope.type === "numbered-title" && !cfrScope) {
      for (let index = 1; index < candidate.members.length; index++) {
        if (/\bsections?\s*$/i.test(input.slice(candidate.members[index - 1].end, candidate.members[index].start)) &&
            !/\bas\s+(?:defined|described|specified)\s+in\s+sections?\s*$/i.test(input.slice(candidate.members[index - 1].end, candidate.members[index].start))) finalTitleGroupStart = index;
      }
      if (finalTitleGroupStart > 0) earlierGroupTitle = precedingTitle(candidate.members[finalTitleGroupStart].start);
      if (!earlierGroupTitle || earlierGroupTitle === title) finalTitleGroupStart = 0;
    }
    authorityTitle = title;
    let section = "";
    let previousPath = [];
    const references = [];
    for (const [index, member] of candidate.members.entries()) {
      const memberTitle = finalTitleGroupStart > 0 && index < finalTitleGroupStart ? earlierGroupTitle : title;
      let targetPath;
      if (member.type === "absolute-section-address") {
        section = String(member.section);
        targetPath = (member.tokens || []).map(String);
      } else {
        if (!section) continue;
        targetPath = cfrScope
          ? resolvedCfrContinuationPath(context, memberTitle, section, previousPath, member.tokens || [])
          : resolvedSectionContinuationPath(context, memberTitle, section, previousPath, member.tokens || []);
      }
      if (!targetPath) continue;
      previousPath = targetPath;
      const local = cfrScope ? localCfrTarget(context, memberTitle, section, targetPath) : localUscTarget(context, memberTitle, section, targetPath);
      const reference = {
        id: makeId(context, member.start, "embedded-numbered-section-list", index), start: member.start, end: member.end, text: member.text,
        family: cfrScope ? "cfr" : "usc", targetKind: cfrScope ? "cfr" : "usc", targetTitle: memberTitle, targetSection: section, targetPath,
        resolution: local ? "local" : "official-source-only", officialUrl: cfrScope ? ecfrSectionUrl(memberTitle, section) : houseSectionUrl(memberTitle, section),
        provenance: "deterministic-context", ruleId: "embedded-numbered-section-list",
        ...(cfrScope ? historicalCfrReferenceFields(input, candidate) : {})
      };
      reference.evidenceRecord = numberedSectionEvidence(context, member, candidate, reference, memberTitle, section, targetPath);
      references.push(reference);
    }
    if (references.length !== candidate.members.length) recordEmbeddedAudit(context, "unresolved", candidate, { ruleId: "embedded-numbered-section-list", reason: "section-continuation-failed" });
    else recordEmbeddedAudit(context, references.every(reference => reference.resolution === "local") ? "resolved-local" : "resolved-official-source-only", candidate, { ruleId: "embedded-numbered-section-list" });
    results.push(...references);
  }
  return results;
}

function frameIdentity(frame) {
  return `${frame.kind}|${frame.family}|${frame.title}|${frame.section}|${frame.path.join("/")}|${frame.sourceId}|${frame.end}`;
}

function addEmbeddedFrame(state, frame) {
  if (!frame?.kind || !frame.section || !Array.isArray(frame.path)) return;
  const identity = frameIdentity(frame);
  if ((state.frames || []).some(item => frameIdentity(item) === identity)) return;
  state.frames.push({ ...frame, path: [...frame.path] });
}

function referenceFrame(reference, context) {
  const family = reference?.family || (context.kind === "cfr" ? "cfr" : "usc");
  const title = family === "public-law" ? reference?.targetCongress
    : family === "statutes-at-large" ? reference?.targetVolume
    : reference?.targetTitle;
  const section = family === "public-law" ? reference?.targetLaw
    : family === "statutes-at-large" ? reference?.targetPage
    : reference?.targetSection;
  if (!section) return null;
  const match = String(reference.text || "").match(/\b(section|subsection|paragraph|subparagraph|clause|subclause|item|subitem)s?\b/i);
  const sectionRules = new Set(["explicit-usc", "explicit-ina", "context-bare-usc-section", "context-bare-usc-address", "context-cfr-ina-act-section", "embedded-numbered-section-list", "embedded-named-act-section"]);
  const kind = unitKind(match?.[1]) || (sectionRules.has(reference.ruleId) || reference.provenance === "house-uslm-ref" ? "section" : "");
  if (!kind) return null;
  return {
    kind,
    family,
    title: String(title || (family === "usc" ? "8" : context.title || "")),
    section: String(section),
    path: [...(reference.targetPath || [])].map(String),
    sourceId: context.sourceId,
    sourceField: context.sourceField || "text",
    start: reference.start,
    end: reference.end,
    text: reference.text,
    introducesList: /\bfollowing\s+(?:provisions|paragraphs|subsections|subparagraphs|clauses)\s+of\s+(?:section\s*)?$/i.test(String(context.sourceText || "").slice(0, reference.start)),
    ruleId: reference.ruleId || "source-reference",
    inaSection: reference.inaSection || ""
  };
}

function findEmbeddedAntecedent(state, kind, sourceId, before, writtenSection = "") {
  const compatible = (state.frames || []).filter(frame => frame.kind === kind && (frame.sourceId !== sourceId || frame.end <= before) &&
    (!writtenSection || String(frame.inaSection || frame.section) === String(writtenSection) || frame.path?.some(token=>String(token)===`s${writtenSection}`)));
  if (!compatible.length) return null;
  const sameSource = compatible.filter(frame => frame.sourceId === sourceId);
  if (sameSource.length) return sameSource.sort((left, right) => left.end - right.end || left.start - right.start).at(-1);
  return compatible.at(-1);
}

function inheritedExplicitSourceSectionBase(state, candidate, context) {
  if (!candidate?.baseSection || !state?.frames?.length) return null;
  const sourceSection = String(candidate.baseSection).toLowerCase();
  const sectionMarkers = new Set([`s${sourceSection}`, `section-${sourceSection}`]);
  const baseTokens = (candidate.baseTokens || []).map(String);
  const matches = (state.frames || [])
    .filter(frame => frame.sourceId === context.sourceId && frame.end <= candidate.base.start && ["public-law", "statutes-at-large"].includes(frame.family))
    .map(frame => {
      const markerIndex = (frame.path || []).findLastIndex(token => sectionMarkers.has(String(token).toLowerCase()));
      if (markerIndex < 0) return null;
      return {
        family: frame.family,
        title: String(frame.title || ""),
        section: String(frame.section || ""),
        path: [...frame.path.slice(0, markerIndex + 1), ...baseTokens],
        end: frame.end
      };
    })
    .filter(Boolean)
    .sort((left, right) => right.end - left.end);
  return matches[0] || null;
}

function frameTargetUnitKind(frame, context) {
  if (!frame?.path?.length) return "section";
  if (frame.family !== "usc") return "";
  const record = context.uscUnits?.get(unitPathKey(frame.title, frame.section, frame.path));
  return Number.isInteger(record?.unitType) ? LEVELS[record.unitType] || "" : "";
}

function inheritedFrameContainers(state, kind, context, before) {
  if (!kind || !state?.frames?.length) return [];
  const compatible = state.frames.filter(frame => frame.section && frame.path && frameTargetUnitKind(frame, context) === kind && (frame.sourceId !== context.sourceId || frame.end <= before));
  if (!compatible.length) return [];
  const sameSource = compatible.filter(frame => frame.sourceId === context.sourceId);
  const ancestorSource = compatible.filter(frame => frame.sourceId !== context.sourceId && String(context.sourceId || "").startsWith(`${frame.sourceId}-`));
  const relationship = sameSource.length ? "same-source" : ancestorSource.length ? "ancestor-source" : "other-source";
  const selected = sameSource.length ? sameSource : ancestorSource.length ? ancestorSource : compatible;
  const unique = new Map();
  for (const frame of [...selected].sort((left, right) => right.end - left.end || right.start - left.start)) {
    const target = {
      title: String(frame.title || "8"),
      section: String(frame.section),
      path: [...frame.path].map(String),
      inheritedRelationship: relationship,
      inheritedListScope: Boolean(frame.introducesList),
      inheritedEnd: Number(frame.end) || 0
    };
    const identity = `${target.title}:${target.section}:${target.path.join("/")}`.toLowerCase();
    if (!unique.has(identity)) unique.set(identity, target);
  }
  return [...unique.values()];
}

function recordEmbeddedAudit(context, status, candidate, details = {}) {
  const audit = context.referenceAudit;
  if (!audit) return;
  audit.embeddedCandidates = Number(audit.embeddedCandidates || 0) + 1;
  audit.embeddedByStatus ||= {};
  audit.embeddedByRule ||= {};
  audit.embeddedIssues ||= [];
  audit.embeddedByStatus[status] = (audit.embeddedByStatus[status] || 0) + 1;
  const ruleId = details.ruleId || candidate.ruleId || "embedded-unknown";
  audit.embeddedByRule[ruleId] = (audit.embeddedByRule[ruleId] || 0) + 1;
  if (status === "ambiguous" || status === "unresolved") {
    audit.embeddedIssues.push({
      sourceId: context.sourceId,
      sourceField: context.sourceField || "text",
      start: candidate.start,
      end: candidate.end,
      text: candidate.text,
      status,
      ruleId,
      reason: details.reason || "no-unique-target",
      candidates: details.candidates || []
    });
  }
}

function embeddedEvidence(context, member, candidate, target, base, ruleId) {
  const sourceArtifact = context.kind === "usc"
    ? (context.uscSourceArtifact || "house-title-8-xml")
    : (context.cfrSourceArtifacts?.get(`${context.title}:${context.part || ""}`) || context.cfrSourceArtifacts?.get(`${context.title}:*`) || `ecfr-${context.title}-${context.section}`);
  return {
    resolverVersion: EMBEDDED_RESOLVER_VERSION,
    ruleId,
    sourceArtifact,
    sourceId: context.sourceId,
    sourceField: context.sourceField || "text",
    sourceTextSha256: context.sourceTextSha256 || sourceTextHash(context.sourceText || ""),
    sourceSpan: { start: member.start, end: member.end, text: member.text },
    parsedUnit: candidate.unitKind,
    relativePath: [...member.tokens],
    base: base ? { kind: base.kind, path: [...base.path], sourceId: base.sourceId, start: base.start, end: base.end, text: base.text } : null,
    target: { family: target.family, title: target.title, section: target.section, path: [...target.path] },
    validation: {
      sectionExists: Boolean(target.section),
      pathExists: embeddedTargetExists(context, target),
      unitCompatible: embeddedTargetUnitMatches(context, target, base?.path?.length || 0, candidate.unitKind),
      unique: true
    }
  };
}

function sourceExceptions(context, text) {
  const source = String(context.sourceOriginalText ?? context.sourceText ?? text ?? "");
  const hash = context.sourceTextSha256 || sourceTextHash(source);
  return [...(context.embeddedExceptions?.values?.() || [])].filter(exception =>
    exception.sourceId === String(context.sourceId || "").replace(/^runtime-/, "") &&
    exception.sourceField === (context.sourceField || "text") &&
    (exception.sourceText !== undefined ? exception.sourceText === source && (!/^[a-f0-9]{64}$/.test(hash) || exception.sourceTextSha256 === hash) : exception.sourceTextSha256 === hash) &&
    source.slice(exception.start, exception.end) === exception.text);
}

function embeddedExceptionFor(context, member) {
  const exception = sourceExceptions(context).find(exception => exception.start === member.start && exception.end === member.end && exception.text === member.text) || null;
  if (exception) context.embeddedExceptionUsage?.add(exception.id);
  return exception;
}

function describeHistoricalArchive(reference, context) {
  if (reference.resolution !== "local" || !["usc","ina"].includes(reference.family)) return reference;
  const historical=context.uscSections?.get(`${reference.targetTitle||"8"}:${reference.targetSection}`)?.historical;
  const baseEdition=String(historical?.sourceUrl||"").match(/USCODE-((?:19|20)\d{2})-/)?.[1];
  if (!baseEdition || !historical.validFromDate || Number(historical.validFromDate.slice(0,4))<=Number(baseEdition) || reference.officialUrl!==historical.sourceUrl) return reference;
  const notice=`The official archive opens the ${baseEdition} base edition. The local historical text also includes the subsequent amendments documented with that text.`;
  if (String(reference.citationNote||"").includes(notice))return reference;
  return {...reference,citationNote:[reference.citationNote,notice].filter(Boolean).join(" ")};
}

function continuingCulturalExchangeTarget(reference, context) {
  const culturalRule = context.kind === "cfr" &&
    (String(context.title) === "8" && context.section === "214.2" &&
      (context.path?.[0] === "q" || /international cultural exchange/i.test(context.sourceText || "")) ||
     String(context.title) === "22" && context.section === "41.57");
  if (!culturalRule || !["usc", "ina"].includes(reference.family) || reference.targetTitle !== "8" ||
      reference.targetSection !== "1101" || reference.targetPath?.join("/") !== "a/15/Q/i" ||
      reference.targetEdition || reference.historicalOfficialUrl) return reference;
  const targetPath = ["a", "15", "Q"];
  const local = localUscTarget(context, "8", "1101", targetPath);
  return { ...reference, targetPath, targetKind: local ? "usc" : reference.targetKind,
    resolution: local ? "local" : "official-source-only", officialUrl: houseSectionUrl("8", "1101"),
    citationNote: "The source uses the former (Q)(i) designation for international cultural exchange. Public Law 108-449 removed the (i) designation effective October 1, 2008, while repealing the separate Irish program in (Q)(ii). The continuing cultural-exchange provision is now INA 101(a)(15)(Q)." };
}

function applySourceExceptions(references, context, text) {
  const reviewed = sourceExceptions(context, text).map(exception => {
    context.embeddedExceptionUsage?.add(exception.id);
    const target = exception.target;
    const local = !target.edition && (target.chapter
      ? target.title === "8" && context.uscHierarchyTargets?.has(`${target.chapter}:`)
      : embeddedTargetExists(context, target));
    const resolution = exception.resolution || (local ? "local" : "official-source-only");
    const officialUrl = resolution === "unresolved" && !exception.historicalOfficialUrl ? "" : exception.officialUrl;
    const reference = { id: makeId(context, exception.start, "embedded-exception"), start: exception.start, end: exception.end,
      text: exception.text, family: target.family, targetKind: target.family, targetPath: [...target.path],
      ...(target.inaSection ? {inaSection:target.inaSection} : {}),
      resolution, officialUrl,
      provenance: "reviewed-exception", ruleId: "embedded-exception",
      ...(exception.historicalOfficialUrl ? {historicalOfficialUrl: exception.historicalOfficialUrl} : {}),
      ...(exception.citationNote ? {citationNote: exception.citationNote} : {}),
      ...(target.edition ? {targetEdition: target.edition, forceOfficial: true} : {}) };
    if (target.family === "public-law") Object.assign(reference, {targetCongress: target.title, targetLaw: target.section});
    else if (target.family === "statutes-at-large") Object.assign(reference, {targetVolume: target.title, targetPage: target.section});
    else if (target.family === "usc" && target.chapter) Object.assign(reference, {targetKind: "usc-hierarchy", targetTitle: target.title, targetChapter: target.chapter});
    else Object.assign(reference, {targetTitle: target.title, targetSection: target.section});
    return reference;
  });
  return [...references.filter(reference => !overlaps(reference, reviewed)), ...reviewed]
    .map(reference=>describeHistoricalArchive(normalizeOfficialDestination(continuingCulturalExchangeTarget(reference,context)),context))
    .sort((a,b) => a.start-b.start || a.end-b.end);
}

function embeddedReferenceCandidates(text, context, anchorReferences = []) {
  const input = String(text || "");
  if (!EmbeddedReferences?.parseEmbeddedReferences) return [];
  const parsed = EmbeddedReferences.parseEmbeddedReferences(input);
  const direct = embeddedUnitPhrases(input, context);
  const implicit = implicitUnitPhrases(input, context);
  const state = context.embeddedState || { frames: [] };
  if (!Array.isArray(state.frames)) state.frames = [];
  for (const reference of anchorReferences) {
    const frame = referenceFrame(reference, context);
    if (frame) addEmbeddedFrame(state, frame);
  }

  const results = [];
  const resolved = new Map();
  const resolving = new Set();
  const candidateAt = new Map(parsed.map(candidate => [candidate.start, candidate]));

  const targetFrom = (family, title, section, path) => ({ family, title: String(title || ""), section: String(section || ""), path: path.map(String) });
  const makeReference = (member, candidate, target, base, ruleId, index) => {
    const exception = embeddedExceptionFor(context, member);
    // A missing closing parenthesis must not turn a compound locator into
    // a seemingly valid reference to its broader parent provision.
    if (!exception && /^\s*\(\d+(?=\s+of\b)/i.test(input.slice(member.end))) return null;
    if (exception) {
      target = targetFrom(exception.target.family, exception.target.title || context.title, exception.target.section, exception.target.path);
      ruleId = "embedded-exception";
    }
    if (!target.section) return null;
    const local = embeddedTargetExists(context, target);
    const compatible = embeddedTargetUnitMatches(context, target, base?.path?.length || 0, candidate.unitKind);
    const exactWrittenContainer = candidate.containerType === "explicit" || ["this", "such", "that", "preceding", "following"].includes(candidate.anaphorType);
    if (local && !compatible && !exception && !exactWrittenContainer && !base?.allowUnitMismatch) return null;
    const reference = {
      id: makeId(context, member.start, ruleId, index),
      start: member.start,
      end: member.end,
      text: member.text,
      family: target.family,
      targetKind: target.family,
      targetPath: [...target.path],
      resolution: local ? "local" : "official-source-only",
      officialUrl: exception?.officialUrl || embeddedOfficialUrl(target),
      ...(exception?.historicalOfficialUrl ? { historicalOfficialUrl: exception.historicalOfficialUrl } : {}),
      ...(exception?.citationNote ? { citationNote: exception.citationNote } : {}),
      provenance: exception ? "reviewed-exception" : "deterministic-context",
      ruleId,
      evidenceRecord: embeddedEvidence(context, member, candidate, target, base, ruleId),
      ...(target.family === "cfr" ? historicalCfrReferenceFields(input, candidate) : {})
    };
    if (target.family === "statutes-at-large") Object.assign(reference, { targetVolume: target.title, targetPage: target.section });
    else if (target.family === "public-law") Object.assign(reference, { targetCongress: target.title, targetLaw: target.section });
    else Object.assign(reference, { targetTitle: target.title, targetSection: target.section });
    return reference;
  };

  const auditResolution = (candidate, references, ruleId) => {
    if (references.length !== candidate.members.length) {
      recordEmbeddedAudit(context, "unresolved", candidate, { ruleId, reason: "target-validation-failed" });
      return;
    }
    const local = references.every(reference => reference.resolution === "local");
    recordEmbeddedAudit(context, local ? "resolved-local" : "resolved-official-source-only", candidate, { ruleId });
  };

  const resolveCandidate = candidate => {
    if (resolved.has(candidate)) return resolved.get(candidate);
    if (resolving.has(candidate)) return null;
    resolving.add(candidate);
    let base = null;
    let ruleId = "embedded-explicit-container";
    if (candidate.anaphorType === "this") {
      const writtenCfrBase = context.kind === "cfr" && candidate.baseTokens?.length ? {
        family: "cfr", title: String(context.title || ""), section: String(context.section || ""),
        path: candidate.baseTokens.map(String)
      } : null;
      base = writtenCfrBase && embeddedTargetExists(context, writtenCfrBase) ? writtenCfrBase : currentContainerTarget({ ...context, referenceOffset: candidate.start }, candidate.baseKind);
      if (base) Object.assign(base, { kind: candidate.baseKind, sourceId: context.sourceId, sourceField: context.sourceField || "text", start: candidate.base.start, end: candidate.base.end, text: candidate.base.text });
      ruleId = "embedded-this-container";
    } else if (candidate.anaphorType === "such" || candidate.anaphorType === "that") {
      base = findEmbeddedAntecedent(state, candidate.baseKind, context.sourceId, candidate.base.start, candidate.baseSection);
      ruleId = "embedded-such-container";
    } else if (candidate.anaphorType === "preceding" || candidate.anaphorType === "following") {
      base = relativeSiblingTarget(context, candidate.baseKind, candidate.anaphorType);
      if (base) Object.assign(base, { kind: candidate.baseKind, sourceId: context.sourceId, sourceField: context.sourceField || "text", start: candidate.base.start, end: candidate.base.end, text: candidate.base.text });
      ruleId = "embedded-relative-container";
    } else {
      const scopedBase = candidate.base?.scope || context.coordinatedSectionOwners?.get(candidate.base?.start);
      if (candidate.baseSection && scopedBase?.type === "numbered-title") {
        base = {
          family: scopedBase.family === "cfr" ? "cfr" : "usc", title: String(scopedBase.title), section: String(candidate.baseSection), path: [...candidate.baseTokens].map(String),
          kind: candidate.baseKind, sourceId: context.sourceId, sourceField: context.sourceField || "text",
          start: candidate.base.start, end: scopedBase.end, text: input.slice(candidate.base.start, scopedBase.end)
        };
      } else if (candidate.baseSection && scopedBase?.type === "this-title") {
        const owner=context.quotedScope ? enclosingAuthoritySectionTarget(context,String(candidate.baseSection),candidate.baseTokens.map(String)) : null;
        base = {
          ...(owner || {family: "usc", title: String(context.title || "8"), section: String(candidate.baseSection), path: [...candidate.baseTokens].map(String)}),
          kind: candidate.baseKind, sourceId: context.sourceId, sourceField: context.sourceField || "text",
          start: candidate.base.start, end: scopedBase.end, text: input.slice(candidate.base.start, scopedBase.end)
        };
      } else if (candidate.baseSection && (scopedBase?.type === "such-title" || scopedBase?.type === "that-title")) {
        const titleAntecedent = writtenTitleBefore(input, scopedBase.start);
        if (titleAntecedent) base = {
          family: titleAntecedent.family === "cfr" ? "cfr" : "usc", title: titleAntecedent.title, section: String(candidate.baseSection), path: [...candidate.baseTokens].map(String),
          kind: candidate.baseKind, sourceId: context.sourceId, sourceField: context.sourceField || "text",
          start: candidate.base.start, end: scopedBase.end, text: input.slice(candidate.base.start, scopedBase.end)
        };
      } else if (candidate.baseSection && scopedBase?.type === "public-law") {
        base = {
          family: "public-law", title: String(scopedBase.congress), section: String(scopedBase.law), path: [...(scopedBase.containers || []), `s${candidate.baseSection}`, ...candidate.baseTokens.map(String)],
          kind: candidate.baseKind, sourceId: context.sourceId, sourceField: context.sourceField || "text",
          start: candidate.base.start, end: scopedBase.end, text: input.slice(candidate.base.start, scopedBase.end)
        };
        ruleId = "embedded-named-act-section";
      } else if (candidate.baseSection && scopedBase?.type === "named-act") {
        const target = packedTargetBase(namedActTarget(scopedBase.actName, { section: candidate.baseSection, tokens: candidate.baseTokens || [] }, context));
        if (target) base = {
          ...target, kind: candidate.baseKind, sourceId: context.sourceId, sourceField: context.sourceField || "text",
          start: candidate.base.start, end: scopedBase.end, text: input.slice(candidate.base.start, scopedBase.end)
        };
        ruleId = "embedded-named-act-section";
      } else if (candidate.baseSection && scopedBase?.type === "named-instrument") {
        const target = packedTargetBase(namedInstrumentTarget(scopedBase.instrumentName, { section: candidate.baseSection, tokens: candidate.baseTokens || [] }));
        if (target) base = {
          ...target, kind: candidate.baseKind, sourceId: context.sourceId, sourceField: context.sourceField || "text",
          start: candidate.base.start, end: scopedBase.end, text: input.slice(candidate.base.start, scopedBase.end)
        };
        ruleId = "embedded-named-instrument-section";
      } else if (candidate.baseSection && ["this-act", "that-act", "such-act"].includes(scopedBase?.type)) {
        const target = anaphoricActSectionTarget(input, candidate, { section: candidate.baseSection, tokens: candidate.baseTokens || [] }, context);
        if (target) base = {
          ...target, kind: candidate.baseKind, sourceId: context.sourceId, sourceField: context.sourceField || "text",
          start: candidate.base.start, end: scopedBase.end, text: input.slice(candidate.base.start, scopedBase.end)
        };
        ruleId = "embedded-named-act-section";
      }
      const externalInstrument = namedInstrumentBaseAfter(input, candidate);
      if (!base && externalInstrument) {
        base = { ...externalInstrument, sourceId: context.sourceId, sourceField: context.sourceField || "text" };
        ruleId = "embedded-named-instrument-section";
      }
      const inheritedSourceSection = inheritedExplicitSourceSectionBase(state, candidate, context);
      if (!base && inheritedSourceSection) {
        base = {
          ...inheritedSourceSection,
          kind: candidate.baseKind,
          sourceId: context.sourceId,
          sourceField: context.sourceField || "text",
          start: candidate.base.start,
          end: candidate.base.end,
          text: candidate.base.text
        };
        ruleId = "embedded-named-act-section";
      }
      const writtenBase = writtenBaseTarget(candidate, anchorReferences);
      if (!base && writtenBase) base = {
        ...writtenBase,
        kind: candidate.baseKind,
        sourceId: context.sourceId,
        sourceField: context.sourceField || "text",
        start: candidate.base.start,
        end: candidate.base.end,
        text: candidate.base.text
      };
      const nested = candidateAt.get(candidate.base.start);
      const nestedMemberIndex = nested && nested !== candidate ? nested.members.findIndex(member => member.end === candidate.base.end && canonicalPath(member.tokens) === canonicalPath(candidate.baseTokens)) : -1;
      const nestedBase = nestedMemberIndex >= 0;
      const quotedBase = !candidate.baseSection && candidate.baseTokens?.length && context.quotedScope && !nestedBase
        ? quotedContainerTarget(context, parentContainerKind(candidate.baseKind), candidate.base.start) : null;
      if (!base && quotedBase) base = {
        ...quotedBase, path: [...quotedBase.path, ...candidate.baseTokens.map(String)],
        kind: candidate.baseKind, sourceId: context.sourceId, sourceField: context.sourceField || "text",
        start: candidate.base.start, end: candidate.base.end, text: candidate.base.text
      };
      const precedingAnchor = candidate.baseSection || quotedBase ? null : precedingAnchorForWrittenContainer(context, candidate, anchorReferences);
      if (!base && precedingAnchor) base = {
        ...precedingAnchor,
        path: [...precedingAnchor.path, ...candidate.baseTokens.map(String)],
        kind: candidate.baseKind,
        sourceId: context.sourceId,
        sourceField: context.sourceField || "text",
        start: candidate.base.start,
        end: candidate.base.end,
        text: candidate.base.text
      };
      const parallelBase = followingParallelBase(candidate, anchorReferences, context.kind === "usc" && ["this-act", "that-act", "such-act"].includes(scopedBase?.type), input);
      const anaphoricActBaseCanYield = parallelBase?.family === "public-law" && ["this-act", "that-act", "such-act"].includes(scopedBase?.type) && !["public-law", "statutes-at-large"].includes(base?.family);
      if (parallelBase && candidate.baseSection && (!base || base.family === "unknown" || anaphoricActBaseCanYield)) {
        base = {
          ...parallelBase,
          kind: candidate.baseKind,
          sourceId: context.sourceId,
          sourceField: context.sourceField || "text",
          start: candidate.base.start,
          end: candidate.base?.scope?.end || candidate.base.end,
          text: input.slice(candidate.base.start, candidate.base?.scope?.end || candidate.base.end)
        };
      }
      if (!base && nestedBase) {
        const nestedResolution = resolveCandidate(nested);
        if (nestedResolution?.targets?.[nestedMemberIndex]) base = { ...nestedResolution.targets[nestedMemberIndex], kind: candidate.baseKind, sourceId: context.sourceId, sourceField: context.sourceField || "text", start: candidate.base.start, end: candidate.base.end, text: candidate.base.text };
      }
      if (!base && !candidate.baseSection && candidate.baseTokens?.length && context.kind !== "cfr") {
        const container = inferredDirectContainer(context, { start: candidate.base.start, unitKind: candidate.baseKind, members: [{ tokens: candidate.baseTokens }] }, anchorReferences, state);
        if (container) base = {
          ...container,
          path: [...container.path, ...candidate.baseTokens.map(String)],
          kind: candidate.baseKind,
          sourceId: context.sourceId,
          sourceField: context.sourceField || "text",
          start: candidate.base.start,
          end: candidate.base.end,
          text: candidate.base.text
        };
      }
      if (!base && candidate.baseSection && !scopedBase && context.sourceKind === "usc-note" && (context.quotedScope || !context.uscSections?.has(`8:${candidate.baseSection}`))) {
        const target = enclosingAuthoritySectionTarget(context, candidate.baseSection, candidate.baseTokens || []);
        if (target) base = {
          ...target,
          kind: candidate.baseKind,
          sourceId: context.sourceId,
          sourceField: context.sourceField || "text",
          start: candidate.base.start,
          end: candidate.base.end,
          text: candidate.base.text
        };
        ruleId = "embedded-named-act-section";
      }
      if (!base && !context.quotedScope && (candidate.baseSection || context.kind === "cfr")) base = {
        family: context.kind === "cfr" ? "cfr" : "usc",
        title: String(context.title || "8"),
        section: String(candidate.baseSection || context.section || ""),
        path: [...candidate.baseTokens].map(String),
        kind: candidate.baseKind,
        sourceId: context.sourceId,
        sourceField: context.sourceField || "text",
        start: candidate.base.start,
        end: candidate.base.end,
        text: candidate.base.text
      };
      const precedingOverride = quotedBase ? null : precedingAnchorForWrittenContainer(context, candidate, anchorReferences);
      if (!candidate.baseSection && precedingOverride) base = {
        ...precedingOverride,
        path: [...precedingOverride.path, ...candidate.baseTokens.map(String)],
        kind: candidate.baseKind,
        sourceId: context.sourceId,
        sourceField: context.sourceField || "text",
        start: candidate.base.start,
        end: candidate.base.end,
        text: candidate.base.text
      };
      addEmbeddedFrame(state, base);
    }
    if (!base) {
      recordEmbeddedAudit(context, "ambiguous", candidate, { ruleId, reason: `missing-${candidate.baseKind}-antecedent` });
      resolving.delete(candidate);
      resolved.set(candidate, null);
      return null;
    }
    const references = [];
    const resolvedTargets = resolvedEmbeddedTargets(context, base, candidate);
    base = resolvedTargets.base;
    const targets = [];
    candidate.members.forEach((member, index) => {
      const target = resolvedTargets.targets[index];
      const reference = makeReference(member, candidate, target, base, ruleId, index);
      if (reference) { references.push(reference); targets.push(target); }
    });
    auditResolution(candidate, references, ruleId);
    const returnedReferences = [...references];
    if (candidate.containerType === "explicit" && candidate.baseTokens?.length && candidate.base?.end > candidate.base?.start) {
      const local = embeddedTargetExists(context, base);
      const baseReference = {
        id: makeId(context, candidate.base.start, "embedded-a-explicit-container-base"),
        start: candidate.base.start,
        end: candidate.base.end,
        text: input.slice(candidate.base.start, candidate.base.end),
        ...referenceFieldsForTarget(context, base),
        resolution: local ? "local" : "official-source-only",
        provenance: "deterministic-context",
        ruleId: "embedded-a-explicit-container-base",
        evidenceRecord: embeddedEvidence(context, {
          start: candidate.base.start,
          end: candidate.base.end,
          text: input.slice(candidate.base.start, candidate.base.end),
          tokens: [...(candidate.baseTokens || [])]
        }, { unitKind: candidate.baseKind }, base, null, "embedded-a-explicit-container-base"),
        ...(base.family === "cfr" ? historicalCfrReferenceFields(input, candidate) : {})
      };
      returnedReferences.push(baseReference);
    }
    if (!candidate.unitPlural && targets.length === 1) addEmbeddedFrame(state, { ...targets[0], kind: candidate.unitKind, sourceId: context.sourceId, sourceField: context.sourceField || "text", start: candidate.start, end: candidate.end, text: candidate.text, ruleId });
    const value = { references: returnedReferences, targets, base, ruleId };
    resolved.set(candidate, value);
    resolving.delete(candidate);
    return value;
  };

  const events = [
    ...parsed.map(candidate => ({ start: candidate.start, priority: 0, candidate })),
    ...direct.filter(phrase => !parsed.some(candidate => candidate.start === phrase.start && candidate.list?.end === phrase.list.end)).map(phrase => ({ start: phrase.start, priority: 1, phrase })),
    ...implicit.map(phrase => ({ start: phrase.start, priority: 2, phrase }))
  ].sort((left, right) => left.start - right.start || left.priority - right.priority);

  for (const event of events) {
    if (event.candidate) {
      for (const reference of resolveCandidate(event.candidate)?.references || []) results.push(reference);
      continue;
    }
    const phrase = event.phrase;
    const baseKind = parentContainerKind(phrase.unitKind);
    const container = followingDefinedTermBase(input, phrase, anchorReferences) || inferredDirectContainer(context, phrase, anchorReferences, state);
    if (!container) {
      recordEmbeddedAudit(context, "ambiguous", phrase, { ruleId: "embedded-inferred-unit", reason: `no-unique-${baseKind || "container"}` });
      continue;
    }
    // Resolve the written phrase before removing flattened run-in markers:
    // their presence can be necessary evidence that the preceding member is
    // local, but they must never become references or seed resolver state.
    const members = phrase.members.filter(member => !(context.inlineUnitMarkers || [])
      .some(marker => marker.start <= member.start && marker.end >= member.end));
    if (!members.length) continue;
    const resolvedPhrase = members.length === phrase.members.length ? phrase : {
      ...phrase,
      members,
      list: { ...phrase.list, members, listMembers: members, tokens: members.map(member => member.tokens), listTokens: members.map(member => member.tokens) }
    };
    const base = { ...container, kind: baseKind, sourceId: context.sourceId, sourceField: context.sourceField || "text", start: phrase.start, end: phrase.unitSpan.end, text: phrase.unitSpan.text };
    const candidate = { ...resolvedPhrase, ruleId: "embedded-inferred-unit" };
    const targets = [];
    const references = [];
    const expandedTargets = expandedEmbeddedTargets(context, base, candidate);
    candidate.members.forEach((member, index) => {
      const target = expandedTargets[index] || targetFrom(base.family, base.title, base.section, [...base.path, ...member.tokens]);
      const reference = makeReference(member, candidate, target, base, "embedded-inferred-unit", index);
      if (reference) { results.push(reference); references.push(reference); targets.push(target); }
    });
    auditResolution(candidate, references, "embedded-inferred-unit");
    if (!candidate.unitPlural && targets.length === 1) addEmbeddedFrame(state, { ...targets[0], kind: candidate.unitKind, sourceId: context.sourceId, sourceField: context.sourceField || "text", start: candidate.start, end: candidate.end, text: candidate.text, ruleId: "embedded-inferred-unit" });
  }

  const consumedAnaphors = new Set(parsed.filter(candidate => candidate.anaphor).map(candidate => `${candidate.anaphor.start}:${candidate.anaphor.end}`));
  for (const match of input.matchAll(/\b(?:such|preceding|following)\s+(?:section|subsection|paragraph|subparagraph|clause|subclause|item|subitem)\b/gi)) {
    const key = `${match.index}:${match.index + match[0].length}`;
    if (!consumedAnaphors.has(key)) recordEmbeddedAudit(context, "unresolved", { start: match.index, end: match.index + match[0].length, text: match[0], ruleId: "embedded-relative-container" }, { ruleId: "embedded-relative-container", reason: "anaphor-is-not-a-link-span" });
  }
  return results;
}

function contextualReferenceCandidates(text, context) {
  const input = String(text || "");
  const results = [];
  const sourcePath = context.path || [];
  const localCheck = context.kind === "cfr" ? localCfrTarget : localUscTarget;
  const targetTitle = String(context.title || "8");
  const targetSection = String(context.section || "");
  const officialUrl = context.kind === "cfr" ? ecfrSectionUrl(targetTitle, targetSection) : houseSectionUrl(targetTitle, targetSection);
  const add = (start, end, path, ruleId, index = 0) => {
    const editorialBracket = input.lastIndexOf("[", start) > input.lastIndexOf("]", start) && input.indexOf("]", end) >= 0;
    if (context.quotedScope && !editorialBracket) {
      const kind = input.slice(start, end).match(/\bthis\s+(section|subsection|paragraph|subparagraph|clause|subclause|item|subitem)\b/i)?.[1] || "section";
      const target = quotedContainerTarget(context, kind, start);
      if (!target) return;
      if (ruleId === "context-path-this-section") target.path.push(...path);
      results.push({ id: makeId(context, start, ruleId, index), start, end, text: input.slice(start, end),
        ...referenceFieldsForTarget(context, target), provenance: "deterministic-context", ruleId });
      return;
    }
    const local = targetSection && localCheck(context, targetTitle, targetSection, path);
    results.push({
      id: makeId(context, start, ruleId, index), start, end, text: input.slice(start, end),
      family: context.kind === "cfr" ? "cfr" : "usc", targetKind: context.kind === "cfr" ? "cfr" : "usc",
      targetTitle, targetSection, targetPath: path, resolution: local ? "local" : "official-source-only", officialUrl,
      provenance: "deterministic-context", ruleId
    });
  };

  for (const match of input.matchAll(/((?:\([A-Za-z0-9-]+\)){1,7})\s+of\s+this\s+section\b/gi)) {
    add(match.index, match.index + match[1].length, pathTokens(match[1]), "context-path-this-section");
  }
  for (const match of input.matchAll(/\bthis\s+(section|subsection|paragraph|subparagraph|clause|subclause|item|subitem)\b/gi)) {
    const level = match[1].toLowerCase() === "section" ? 0 : LEVELS.indexOf(match[1].toLowerCase()) + 1;
    if (level < 0) continue;
    add(match.index, match.index + match[0].length, sourcePath.slice(0, level), "context-this-unit");
  }
  return results;
}

function applyExplicitUscEditions(references, text, context = {}) {
  const sorted = [...references].sort((a, b) => a.start - b.start);
  const editions = new Map();
  const namedClauses = EmbeddedReferences?.parseNumberedSectionReferences(text) || [];
  for (let index = 0; index < sorted.length; index++) {
    const reference = sorted[index];
    if (reference.family !== "usc" || !/^explicit-usc(?:-continuation)?$/.test(reference.ruleId)) continue;
    const edition = reference.text.match(/\((19\d{2}|20\d{2})\)\s*$/)?.[1] ||
      text.slice(reference.end).match(/^\s*,\s*((?:18|19|20)\d{2})\s+ed(?:ition)?\.?\b/i)?.[1];
    if (!edition) continue;
    editions.set(reference, edition);
    // A terminal edition governs the preceding members of the same written
    // USC list, including the first endpoint of a subsection range.
    for (let previousIndex = index - 1; previousIndex >= 0; previousIndex--) {
      const previous = sorted[previousIndex], next = sorted[previousIndex + 1];
      if (previous.family !== "usc" || previous.targetTitle !== reference.targetTitle ||
          previous.targetEdition || /\((?:19|20)\d{2}\)\s*$/.test(previous.text) ||
          !/^explicit-usc(?:-continuation)?$/.test(previous.ruleId) ||
          !/^\s*(?:,\s*(?:(?:and|or)\s+)?|(?:and|or|through|to)\s+|[–—-]\s*)$/i.test(text.slice(previous.end, next.start))) break;
      editions.set(previous, edition);
      if (previous.ruleId === "explicit-usc") break;
    }
    // A Code edition also qualifies the immediately restated Act locator:
    // “section 101(a) of that Act, 20 U.S.C. 1001(a)(2000)”. Follow a
    // repeated anaphoric Act citation across a sentence only when both
    // references identify exactly the same section and subdivision.
    for (let previousIndex = index - 1; previousIndex >= 0; previousIndex--) {
      const previous = sorted[previousIndex], next = sorted[previousIndex + 1];
      if (previous.ruleId !== "embedded-named-act-section" || previous.family !== "usc" ||
        previous.targetTitle !== reference.targetTitle || previous.targetSection !== reference.targetSection ||
        canonicalPath(previous.targetPath) !== canonicalPath(reference.targetPath.filter(token => token !== edition))) break;
      const clause = namedClauses.find(candidate => candidate.members.some(member => member.start === previous.start && member.end === previous.end));
      if (!clause) break;
      const bridge = text.slice(clause.scope.end, next.start);
      if (next === reference ? !/^\s*,\s*$/.test(bridge) :
        !/^\s*\.\s*sections?\s*$/i.test(bridge) ||
        !namedClauses.some(candidate => ["that-act", "such-act"].includes(candidate.scope.type) && candidate.members.some(member => member.start === next.start))) break;
      editions.set(previous, edition);
    }
  }
  return references.map(reference => {
    const targetEdition = editions.get(reference);
    if (!targetEdition) return reference;
    const historical = context.uscSections?.get(`${reference.targetTitle}:${reference.targetSection}`)?.historical;
    const historicalUrl = historicalCodeEdition(historical) === targetEdition ? historical.sourceUrl : "";
    return { ...reference, targetEdition, targetPath: reference.targetPath.filter(token => token !== targetEdition),
      forceOfficial: true, resolution: historicalUrl || Number(targetEdition) >= 1994 ? "official-source-only" : "unresolved",
      officialUrl: historicalUrl || houseSectionUrl(reference.targetTitle, reference.targetSection, targetEdition),
      ...(historicalUrl ? { historicalOfficialUrl: historicalUrl } : {}) };
  });
}

const FORMER_INA_242_CITATION_NOTE = "Former INA 242 (former 8 U.S.C. 1252) governed apprehension and deportation proceedings prior to April 1, 1997 (now removal proceedings under INA 240); current INA 242 (8 U.S.C. 1252) governs judicial review. The official link opens the 1995 U.S. Code edition; consult subsequent 1996 amendments for any later effective date.";

function formerIna242Destination(reference) {
  const { houseHref, historicalTargetId, ...clean } = reference;
  const officialUrl = houseSectionUrl("8", "1252", "1995");
  return { ...clean, targetKind: "usc", targetTitle: "8", targetSection: "1252", targetEdition: "1995",
    historicalEditionGuard: true, forceOfficial: true, resolution: "official-source-only",
    officialUrl, historicalOfficialUrl: officialUrl, citationNote: FORMER_INA_242_CITATION_NOTE };
}

function applyHistoricalInaContext(references, context, text) {
  if (context.historicalUscSource) return references;
  const formerSections = { "212": "1182", "236": "1226", "238": "1228", "241": "1251", "242": "1252", "243": "1253", "244": "1254" };
  return references.map(reference => {
    if (reference.targetEdition || !reference.inaSection || !["ina", "usc"].includes(reference.family)) return reference;
    const inaSection = String(reference.inaSection), section = formerSections[inaSection];
    if (!section) return reference;
    const prefix = text.slice(Math.max(0, reference.start - 110), reference.start);
    const suffix = text.slice(reference.end, reference.end + 220);
    const former = /\b(?:former|old)\s+(?:sections?\s+)?$/i.test(prefix);
    const dated = /^\s*(?:of\s+(?:the\s+)?(?:INA|Act|Immigration\s+and\s+Nationality\s+Act)\s*)?(?:(?:[,([]\s*)?(?:(?:as\s+)?(?:it\s+)?(?:existed|appeared|in\s+effect|designated)|before\s+amended)\b[^.;]{0,140}\b(?:199[0-6]|1997)\b|\(\s*(?:prior\s+to|before)\s+[A-Z][a-z]+\.?\s+\d{1,2},\s*(?:199[0-6]|1997)\s*\))/i.test(suffix);
    const withholding = inaSection === "243" && reference.targetPath?.[0] === "h";
    const suspension = inaSection === "244" && /\bsuspension\s+of\s+deportation\b[^.;]{0,80}$/i.test(prefix);
    if (!former && !dated && !withholding && !suspension) return reference;
    // These paragraph numbers belong to the pre-1990 deportation grounds;
    // they are absent from the available 1994 edition of former section 241.
    if (inaSection === "241" && reference.targetPath?.[0] === "a" && Number(reference.targetPath[1]) > 6) {
      return { ...reference, targetKind: "usc", targetTitle: "8", targetSection: section,
        forceOfficial: true, resolution: "unresolved",
        citationNote: "This is an older INA provision. Its printed paragraph is absent from the 1994 U.S. Code; no matching historical destination has been verified." };
    }
    if (inaSection === "242") return formerIna242Destination(reference);
    const officialUrl = houseSectionUrl("8", section, "1994");
    return { ...reference, targetKind: "usc", targetTitle: "8", targetSection: section, targetEdition: "1994",
      forceOfficial: true, resolution: "official-source-only", officialUrl, historicalOfficialUrl: officialUrl,
      citationNote: "This is a former INA provision. The official link opens the 1994 U.S. Code; consult subsequent amendments for any later effective date specified by the source." };
  });
}

function applyCfrChapterGuard(references, context, text) {
  if (context.kind !== "cfr" || !context.chapter) return references;
  return references.map(reference => {
    if (reference.family !== "cfr" || !/^\s+of\s+this\s+chapter\b/i.test(text.slice(reference.end))) return reference;
    const record = context.cfrSections?.get(`${reference.targetTitle}:${reference.targetSection}`);
    const chapter = record && cfrChapterNumber(record);
    if (!chapter || String(chapter).toUpperCase() === String(context.chapter).toUpperCase()) return reference;
    return {...reference, resolution:"unresolved", forceOfficial:true,
      citationNote:"The printed section number belongs to another chapter. The source's this-chapter locator has no verified destination."};
  });
}

function applyUscNoteLocators(references, text) {
  return references.map(reference => {
    if (reference.family !== "usc" || !reference.targetSection ||
        !/^\s+notes?\b/i.test(String(text).slice(reference.end))) return reference;
    const { houseHref, ...clean } = reference;
    return { ...clean, targetNote: true, forceOfficial: true,
      resolution: reference.resolution === "unresolved" ? "unresolved" : "official-source-only",
      officialUrl: houseSectionUrl(reference.targetTitle || "8", reference.targetSection, reference.targetEdition || "prelim"),
      citationNote: "This citation identifies a statutory note under the Code section. The official source includes the note material below the section text." };
  });
}

function applyStatutesPageRanges(references) {
  return references.map(reference => {
    if (reference.family !== "statutes-at-large" || !/[–—-]/.test(reference.targetPage || "")) return reference;
    const {houseHref, ...clean}=reference;
    const officialUrl=`https://www.govinfo.gov/app/details/STATUTE-${reference.targetVolume}`;
    return {...clean, officialUrl, historicalOfficialUrl:officialUrl,
      citationNote:"The citation spans printed pages. The official link opens the containing Statutes at Large volume."};
  });
}

function preserveKnownUscCompoundIdentifiers(references, context, text) {
  const input = String(text || "");
  let result = references;
  for (const match of input.matchAll(/\b\d+[–—-]\d+\b/g)) {
    const start = match.index, end = start + match[0].length;
    const covered = result.filter(reference => reference.start < end && reference.end > start);
    if (!covered.length || covered.some(reference => reference.family !== "usc" || reference.targetChapter)) continue;
    const titles = [...new Set(covered.map(reference => String(reference.targetTitle)))];
    if (titles.length !== 1) continue;
    const section = match[0].replace(/[–—]/g, "-");
    const record = context.uscSections?.get(`${titles[0]}:${section}`) || context.uscSections?.get(`${titles[0]}:${section.replace(/-/g, "–")}`);
    if (!record || covered.some(reference => String(reference.targetSection).replace(/[–—]/g, "-") === section)) continue;
    // A known full identifier outranks its accidental range fragments. Do not
    // infer compound identifiers merely from the shape of a numeric range.
    const path = covered.at(-1).targetPath || [];
    const ruleId = covered.at(-1).ruleId;
    const reference = {id:makeId(context,start,ruleId),start,end,text:match[0],family:"usc",targetKind:"usc",
      targetTitle:titles[0],targetSection:section,targetPath:path,ruleId,provenance:"deterministic-context",
      resolution:localUscTarget(context,titles[0],String(record.section),path)?"local":"official-source-only",officialUrl:houseSectionUrl(titles[0],section)};
    result = [...result.filter(item=>!covered.includes(item)),reference];
  }
  return result.sort((a,b)=>a.start-b.start || a.end-b.end);
}

function applyPrintedLocatorGuards(references, context, text) {
  const input=String(text||'');
  let guarded=references.filter(reference=>{
    if (reference.ruleId === 'explicit-cfr-continuation' && /^\s+(?:and|or)\s+\(/i.test(input.slice(reference.end))) return true;
    if (!/^\([ivxlcdm]+\)$/.test(reference.text||'') || !/^\s+[a-z]+\b/.test(input.slice(reference.end))) return true;
    const label=reference.text.slice(1,-1),order=['i','ii','iii','iv','v','vi','vii','viii','ix','x'];
    const index=order.indexOf(label);
    if(index<2 || /\b(?:clause|subclause|paragraph|subparagraph|item|subitem)s?\s*$/i.test(input.slice(Math.max(0,reference.start-30),reference.start)))return true;
    const preceding=input.slice(0,reference.start),at=preceding.lastIndexOf(`(${order[index-1]})`);
    const orderedProse=order.slice(0,index).every(label=>{
      const offset=preceding.lastIndexOf(`(${label})`);
      return offset>=0 && !/\b(?:clause|subclause|paragraph|subparagraph|item|subitem)s?\s*$/i.test(preceding.slice(Math.max(0,offset-30),offset)) &&
        /^\s+[a-z]+\b/.test(preceding.slice(offset+label.length+2));
    });
    return !orderedProse || at<0 || reference.start-at>1500 || !/^\s+[a-z]+\b[\s\S]{20,}$/.test(preceding.slice(at+order[index-1].length+2));
  }).map(reference=>{
    if (reference.historicalEditionGuard && reference.resolution !== "unresolved" && !reference.targetEdition && !reference.historicalOfficialUrl) {
      return {...reference,resolution:"unresolved",officialUrl:""};
    }
    const classified = context.kind==='usc' && context.sourceKind==='usc-note' &&
      /\brenumbered\s*$/i.test(input.slice(Math.max(0,reference.start-25),reference.start)) &&
      input.slice(reference.end).match(/^\s*(?:as\s+section\s+\d+[A-Za-z]*\s*,\s*which\s+|,?\s*(?:and\s+)?)is\s+classified\s+to\s+section\s+(\d+[A-Za-z-]*)\s+of\s+this\s+title/i);
    if(classified) {
      const {houseHref,...clean}=reference;
      return {...clean,family:'usc',targetKind:'usc',targetTitle:String(context.title||'8'),targetSection:classified[1],targetPath:[],
        resolution:localUscTarget(context,String(context.title||'8'),classified[1],[])?'local':'official-source-only',officialUrl:houseSectionUrl(context.title||'8',classified[1])};
    }
    if (reference.family==='cfr' && context.completeCfrTitles?.has(String(reference.targetTitle)) &&
        !reference.targetEdition && !reference.historicalOfficialUrl && !localCfrTarget(context,String(reference.targetTitle),reference.targetSection,reference.targetPath||[])) {
      return {...reference,resolution:'unresolved',citationNote:'The printed locator is not present in the complete current CFR title. No matching historical or corrected destination has been verified.'};
    }
    const translated=input.slice(reference.end).match(/^[”"]\s+in\s+(?:the\s+)?original,\s+which\s+for\s+purposes\s+of\s+codification\s+had\s+been\s+translated\s+as\s+[“"](this\s+section|subsection\s+((?:\([A-Za-z0-9]+\))+))/i);
    if (translated && context.kind==='usc' && context.section && /section\s+\d/i.test(reference.text)) {
      const path=translated[2]?pathTokens(translated[2]):[];
      const {houseHref,...clean}=reference;
      return {...clean,family:'usc',targetKind:'usc',targetTitle:String(context.title||'8'),targetSection:String(context.section),targetPath:path,
        resolution:localUscTarget(context,String(context.title||'8'),String(context.section),path)?'local':'official-source-only',
        officialUrl:houseSectionUrl(String(context.title||'8'),String(context.section)),
        citationNote:'The source expressly identifies this as the original Act wording translated to the indicated Code provision.'};
    }
    if (reference.family==='cfr' && /\dff$/i.test(reference.targetSection||'')) {
      const section=reference.targetSection.slice(0,-2);
      return {...reference,targetSection:section,officialUrl:ecfrSectionUrl(reference.targetTitle,section),
        resolution:localCfrTarget(context,reference.targetTitle,section,reference.targetPath)?'local':'official-source-only',
        citationNote:'The printed “ff” means this section and the following provisions. The link opens the first section.'};
    }
    if (reference.family==='public-law') {
      const section=(reference.targetPath||[]).map(token=>String(token).match(/^(?:s|section-)(\d+[A-Za-z]*)$/)?.[1]).find(Boolean);
      if (section && new RegExp(`does\\s+not\\s+contain\\s+(?:a\\s+)?section\\s+${section}\\b`,'i').test(input.slice(Math.max(0,reference.start-100),reference.end+180))) {
        return {...reference,resolution:'unresolved',citationNote:'The source expressly states that the cited law does not contain this section. No intended destination has been verified.'};
      }
    }
    return reference;
  });
  for (const match of input.matchAll(/\b(\d+)\s+U\.?\s*S\.?\s*C\.?\s*(\d+[A-Za-z]+)[–—-]\2\d+\b/g)) {
    const start=match.index,end=start+match[0].length;
    guarded=guarded.filter(reference=>!overlaps(reference,[{start,end}]));
    guarded.push({id:makeId(context,start,'ambiguous-antecedent'),start,end,text:match[0],family:'usc',targetKind:'usc',targetTitle:match[1],
      targetSection:match[0].slice(match[0].indexOf(match[2])).replace(/[–—]/g,'-'),targetPath:[],resolution:'unresolved',officialUrl:'',
      provenance:'deterministic-context',ruleId:'ambiguous-antecedent',
      citationNote:'The printed range has a malformed endpoint. No precise destination has been verified.'});
  }
  return guarded.sort((a,b)=>a.start-b.start||a.end-b.end);
}

function applyExplicitCfrEditions(references, text) {
  const sorted = [...references].sort((a, b) => a.start - b.start);
  const editions = new Map();
  for (let index = 0; index < sorted.length; index++) {
    const reference = sorted[index];
    if (reference.family !== "cfr") continue;
    const edition = reference.text.match(/\(((?:19|20)\d{2})\)\s*$/)?.[1];
    if (!edition) continue;
    editions.set(reference, edition);
    for (let previousIndex = index - 1; previousIndex >= 0; previousIndex--) {
      const previous = sorted[previousIndex], next = sorted[previousIndex + 1];
      if (previous.family !== "cfr" || previous.targetTitle !== reference.targetTitle ||
          previous.targetEdition || /\((?:19|20)\d{2}\)\s*$/.test(previous.text) ||
          !/^explicit-cfr(?:-continuation)?$/.test(previous.ruleId) ||
          !/^explicit-cfr(?:-continuation)?$/.test(next.ruleId) ||
          !/^\s*(?:,\s*(?:(?:and|or)\s+)?|(?:and|or|through|to)\s+|[–—-]\s*)$/i.test(text.slice(previous.end, next.start))) break;
      editions.set(previous, edition);
      if (previous.ruleId === "explicit-cfr") break;
    }
  }
  return references.map(reference => {
    if (reference.family !== "cfr" || reference.targetEdition) return reference;
    const edition = editions.get(reference);
    if (!edition) return reference;
    const part = String(reference.targetSection).split(".")[0];
    const officialUrl = String(reference.targetTitle) === "8"
      ? `https://www.govinfo.gov/content/pkg/CFR-${edition}-title8-vol1/pdf/CFR-${edition}-title8-vol1-sec${String(reference.targetSection).replace(/\./g,"-")}.pdf`
      : govInfoSearchUrl(`${edition} CFR title ${reference.targetTitle} section ${reference.targetSection}`);
    return { ...reference, targetPath: reference.targetPath.filter(token => token !== edition), targetEdition: edition,
      forceOfficial: true, resolution: "official-source-only", officialUrl, historicalOfficialUrl: officialUrl,
      citationNote: `The source cites the ${edition} CFR edition, part ${part}. The official link locates that annual edition; the current regulation may differ.` };
  });
}

function reviewedHistoricalLocators(context, text) {
  return (context.historicalLocatorCorrections || []).filter(row =>
    row.kind === context.kind && String(row.title) === String(context.title) && String(row.section) === String(context.section) &&
    row.field === context.sourceField && row.sourceFingerprint === (context.sourceTextFingerprint || stableTextFingerprint(text)));
}

function applyReviewedHistoricalLocators(references, context, text) {
  const corrections = reviewedHistoricalLocators(context, text);
  if (!corrections.length) return references;
  return references.map(reference => {
    const correction = corrections.find(row => row.start === reference.start && row.end === reference.end && row.text === reference.text);
    if (!correction) return reference;
    context.historicalLocatorUsage?.add(correction.id);
    if (reference.provenance === "house-uslm-ref") context.historicalHouseLocatorUsage?.add(`${context.sourceId}:${context.sourceField}:${correction.id}`);
    const target = correction.target;
    const targetEdition = target.edition === "prelim" ? undefined : target.edition;
    const local = !targetEdition && localUscTarget(context, String(target.title), target.section, target.path);
    const { evidenceId, houseHref, ...sourceReference } = reference;
    return { ...sourceReference, family: "usc", targetKind: "usc", targetTitle: String(target.title), targetSection: target.section,
      targetCongress: "", targetLaw: "", targetVolume: "", targetPage: "",
      targetPath: [...target.path], targetEdition, inaSection: "", forceOfficial: !local,
      resolution: local ? "local" : "official-source-only", officialUrl: target.url || houseSectionUrl(target.title, target.section, target.edition),
      historicalOfficialUrl: target.url, citationNote: correction.citationNote,
      provenance: "reviewed-historical-source", ruleId: "historical-reviewed-reference" };
  });
}

function historicalCodeEdition(historical) {
  const explicit = String(historical?.edition || "");
  if (/^(?:18|19|20)\d{2}$/.test(explicit)) return explicit;
  const label = String(historical?.versionLabel || "");
  return label.match(/\b((?:18|19|20)\d{2})\s+U\.?S\.?\s+Code\b/i)?.[1] || "";
}

function historicalDateRequirement(value) {
  const text = String(value || "");
  const match = text.match(/\b(on|before|prior\s+to|as\s+of)\s+([A-Z][a-z]+)\.?\s+(\d{1,2}),\s*((?:18|19|20)\d{2})\b/i);
  const months = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
  const month = match && months.findIndex(name => name.startsWith(match[2].toLowerCase()));
  if (!match || month < 0) return null;
  const date = new Date(Date.UTC(Number(match[4]), month, Number(match[3])));
  if (/before|prior/i.test(match[1])) date.setUTCDate(date.getUTCDate() - 1);
  return { date: date.toISOString().slice(0, 10), wording: match[0] };
}

function cfrActScopeKey(section, kind = "subpart") {
  return [section?.title, cfrChapterNumber(section), cfrPartNumber(section), kind === "subpart" ? cfrHierarchyNumber(section, "subpart") : "*"].join(":");
}

function verifiedHistoricalRange(historical) {
  if (!historical) return null;
  if (historical.reviewStatus === "visually-reviewed" && /^\d{4}-\d{2}-\d{2}$/.test(historical.validFromDate || "") && /^\d{4}-\d{2}-\d{2}$/.test(historical.validThroughDate || "")) {
    return { from: historical.validFromDate, through: historical.validThroughDate };
  }
  const effectiveEnd = historical.repealEffectiveDate || historical.transferEffectiveDate;
  if (/^\d{4}-\d{2}-\d{2}$/.test(historical.lastAmendmentDate || "") && /^\d{4}-\d{2}-\d{2}$/.test(effectiveEnd || "")) {
    const end = new Date(`${effectiveEnd}T00:00:00Z`);
    end.setUTCDate(end.getUTCDate() - 1);
    const through = end.toISOString().slice(0, 10);
    if (historical.lastAmendmentDate <= through) return { from: historical.lastAmendmentDate, through };
  }
  return null;
}

function applyHistoricalVersionRequirements(references, context, text) {
  const input = String(text || "");
  const source = context.kind === "cfr" ? context.cfrSections?.get(`${context.title}:${context.section}`) : null;
  const defined = source && (context.historicalCfrActScopes?.get(cfrActScopeKey(source)) || context.historicalCfrActScopes?.get(cfrActScopeKey(source, "part")));
  const requirements = new Map();
  const qualifier = tail => {
    tail = tail.replace(/^\s*\(redesignated\s+as\s+sections?\s+\d+[A-Za-z]*(?:\([^()]+\))*\)\s*/i, "");
    tail = tail.replace(/^\s*\[[^\]]+\]\s*/, "");
    tail = tail.replace(/^\s*of\s+(?:this\s+title|(?:(?:the|such|that)\s+)?(?:Act|INA|Immigration\s+and\s+Nationality\s+Act))\s*/i, "").replace(/^\s*\[[^\]]+\]\s*/, "");
    const bareParen = tail.match(/^\s*\(\s*((?:prior\s+to|before)\s+[A-Z][a-z]+\.?\s+\d{1,2},\s*(?:18|19|20)\d{2})\s*\)/i);
    if (bareParen) return historicalDateRequirement(bareParen[1]);
    const preIiriraParenClose = tail.match(/^\s*((?:prior\s+to|before)\s+April\s+1,\s*1997)(?=\s*\))/i);
    if (preIiriraParenClose) return historicalDateRequirement(preIiriraParenClose[1]);
    const match = tail.match(/^\s*(?:[\[\](),]\s*)*(?:(?:as\s+)?(?:(?:it|so)\s+)?(?:existed|in\s+effect|designated)|before\s+amended)\b[^;]{0,180}/i);
    if (!match) return null;
    const direct = historicalDateRequirement(match[0]);
    if (direct) return direct;
    if (/\b(?:after|on\s+and\s+after|as\s+amended)\b/i.test(match[0])) return null;
    const enacted = /\bdate\s+of\s+(?:the\s+)?enactment\s+of\s+this\s+Act|\bsuch\s+date\b|\bas\s+so\s+in\s+effect\b/i.test(match[0]) && context.quotedScope?.enactmentDate;
    const date = enacted ? new Date(`${enacted}T00:00:00Z`) : null;
    if (date && /\bbefore\b/i.test(match[0])) date.setUTCDate(date.getUTCDate() - 1);
    return { date: date?.toISOString().slice(0,10) || null, wording: match[0].trim().replace(/^[\[\](), ]+/, '').split(/[;)]/)[0].replace(/[.]+$/, '') };
  };
  for (const reference of references) {
    const required = qualifier(input.slice(reference.end));
    if (required) requirements.set(reference, required);
    else if (defined && reference.inaSection) requirements.set(reference, defined);
    else if (!reference.targetEdition && (/(?:\bformer\s+(?:sections?\s+)?)$/i.test(input.slice(Math.max(0, reference.start - 32), reference.start)) ||
      /^\s+of\s+former\s+Title\s+\d/i.test(input.slice(reference.end)))) requirements.set(reference, {date:null,wording:"the former Code provision"});
  }
  for (const reference of references) {
    if (requirements.has(reference) || !/\bsuch\s*$/i.test(input.slice(Math.max(0, reference.start - 12), reference.start))) continue;
    const antecedent = [...requirements.keys()].filter(other => other.end <= reference.start &&
      other.targetTitle === reference.targetTitle && other.targetSection === reference.targetSection &&
      canonicalPath(other.targetPath) === canonicalPath(reference.targetPath)).at(-1);
    if (antecedent) requirements.set(reference, requirements.get(antecedent));
  }
  // A date following an explicitly owned list qualifies all of that list's
  // members, without leaking across the next prose clause or new authority.
  for (const clause of EmbeddedReferences?.parseNumberedSectionReferences(input) || []) {
    const required = qualifier(input.slice(clause.scope?.end || clause.end));
    if (!required) continue;
    const sections=new Set(clause.members.filter(member=>member.section).map(member=>member.section));
    const clauseEnd=clause.scope?.end || clause.end;
    const wholeEffective=/^\s*(?:\[[^\]]+\]\s*)?,\s*as\s+in\s+effect\s+on\s+such\s+effective\s+date/i.test(input.slice(clauseEnd));
    if (sections.size>1 && !/\bformer\s*$/i.test(input.slice(Math.max(0,clause.start-32),clause.start)) && !wholeEffective) continue;
    const parallel=wholeEffective && input.slice(clauseEnd).match(/^\s*\[[^\]]+\]/);
    for (const reference of references) if (!reference.targetEdition && !requirements.has(reference) &&
      (clause.members.some(member => reference.start < member.end && reference.end > member.start) ||
       (parallel && reference.start>=clauseEnd && reference.end<=clauseEnd+parallel[0].length))) requirements.set(reference, required);
  }
  const ordered = [...references].sort((a,b) => a.start-b.start);
  const preIiriraIna = new Set(["235","236","238","241","242","242a","242b","243","244"]);
  const preIiriraUsc = new Set(["1225","1226","1228","1251","1252","1252a","1252b","1253","1254"]);
  const isPreIiriraMember = item => preIiriraIna.has(String(item.inaSection || "").toLowerCase()) ||
    (String(item.targetTitle || "8") === "8" && preIiriraUsc.has(String(item.targetSection || "").toLowerCase()));
  // Forward-propagate an express "former sections ..." lead-in across a
  // coordinated list (for example, "former sections 236 or 242 of the Act").
  for (let index = 1; index < ordered.length; index++) {
    const previous = ordered[index - 1], reference = ordered[index];
    if (!["usc","ina"].includes(previous.family) || !["usc","ina"].includes(reference.family)) continue;
    if (previous.targetTitle !== reference.targetTitle || requirements.has(reference)) continue;
    const leadFormer = /\bformer\s+sections?\s*$/i.test(input.slice(Math.max(0, previous.start - 32), previous.start)) ||
      (requirements.get(previous)?.fromFormerList === true);
    if (!leadFormer) continue;
    const bridge = input.slice(previous.end, reference.start);
    if (/^\s*(?:,\s*(?:(?:and|or)\s+)?|(?:and|or|through|to)\s+)(?:(?:sections?|§{1,2})\s*)?$/i.test(bridge)) {
      requirements.set(reference, { date: null, wording: "the former Code provision", fromFormerList: true });
    }
  }
  for (let index=ordered.length-1; index>0; index--) {
    const reference=ordered[index], required=requirements.get(reference);
    if (!required || !["usc","ina"].includes(reference.family)) continue;
    const previous=ordered[index-1];
    if (!["usc","ina"].includes(previous.family) || previous.targetTitle!==reference.targetTitle) continue;
    const reviewedEdition = previous.ruleId === "historical-reviewed-reference" && Boolean(previous.targetEdition);
    if (previous.targetEdition && !reviewedEdition && !/^This is a former INA provision\./.test(previous.citationNote||"") && previous.citationNote !== FORMER_INA_242_CITATION_NOTE) continue;
    if (requirements.has(previous) && requirements.get(previous).wording!=="the former Code provision") continue;
    // A parenthetical attached to the final distinct provision does not date
    // the preceding provisions. Repeated subdivisions share their section;
    // a list expressly introduced as former provisions shares that identity.
    const sharedPreIirira = context.kind==="cfr" && required.date && required.date<"1997-04-01" && isPreIiriraMember(previous) && isPreIiriraMember(reference);
    if (previous.targetSection!==reference.targetSection && !sharedPreIirira && !/\bformer(?:\s+sections?\b[^.;]{0,240})?\s*$/i.test(input.slice(0,previous.start))) continue;
    const bridge=input.slice(previous.end,reference.start);
    if (/^\s*(?:,\s*(?:(?:and|or)\s+)?|(?:and|or|through|to)\s+)(?:(?:sections?|§{1,2})\s*)?$/i.test(bridge)) requirements.set(previous,required);
  }
  const formerIna = { "241": "1251", "244": "1254" };
  return references.map(reference => {
    const required = requirements.get(reference);
    if (required && reference.family==='cfr' && !reference.targetEdition && !reference.historicalOfficialUrl && !/historical version.*current CFR section/i.test(reference.citationNote||'')) {
      return {...reference,resolution:'unresolved',officialUrl:'',historicalEditionGuard:true,
        citationNote:`The source specifies the regulation ${required.wording}. No text verified for that date is available for this locator.`};
    }
    if (!required || !["ina", "usc"].includes(reference.family) || !reference.targetSection) return reference;
    const section = required.date && required.date < "1997-04-01" && formerIna[reference.inaSection] || reference.targetSection;
    const title = String(reference.targetTitle || "8"), target = context.uscSections?.get(`${title}:${section}`), historical = target?.historical;
    const range = verifiedHistoricalRange(historical);
    const verified = Boolean(required.date && range && range.from <= required.date && required.date <= range.through);
    const { houseHref, targetEdition, historicalOfficialUrl, historicalTargetId, ...clean } = reference;
    const local = verified && String(target.section) === String(section) && localUscTarget(context, title, section, reference.targetPath);
    if (local) {
      return { ...clean, targetTitle: title, targetSection: section, targetKind: "usc", historicalEditionGuard: true,
        resolution: "local", forceOfficial: false,
        officialUrl: historical.sourceUrl, historicalOfficialUrl: historical.sourceUrl,
        citationNote: `The historical text is verified for ${required.wording}.` };
    }
    if (reference.ruleId === "historical-reviewed-reference" && reference.targetEdition) {
      const reviewedUrl = reference.historicalOfficialUrl || reference.officialUrl || houseSectionUrl(title, section, reference.targetEdition);
      return { ...reference, forceOfficial: true, resolution: "official-source-only",
        officialUrl: reviewedUrl, historicalOfficialUrl: reviewedUrl,
        citationNote: reference.citationNote || (title === "8" && section === "1252"
          ? FORMER_INA_242_CITATION_NOTE.replace("1995 U.S. Code edition", `${reference.targetEdition} U.S. Code edition`)
          : `This source specifies the law ${required.wording}. The reviewed official link opens the ${reference.targetEdition} U.S. Code edition.`) };
    }
    if (title === "8" && section === "1252" && (!required.date || required.date < "1997-04-01")) {
      return formerIna242Destination(reference);
    }
    return { ...clean, targetTitle: title, targetSection: section, targetKind: "usc", historicalEditionGuard: true,
      resolution: "unresolved", forceOfficial: false, officialUrl: "",
      citationNote: `The source specifies the law ${required.wording}. No text verified for that date is available for this locator.` };
  });
}

function historicalUscReferenceSource(section) {
  const historical = section?.historical;
  if (!historical) return null;
  const edition = historicalCodeEdition(historical);
  return { edition, versionLabel: historical.versionLabel || "historical source text" };
}

function applyHistoricalEditionContext(references, context) {
  if (!context.historicalUscSource ||
      !["heading", "preamble", "text", "continuation"].includes(context.sourceField)) return references;
  const edition = context.historicalUscSource.edition;
  return references.map(reference => {
    if (reference.family === "usc" && reference.targetChapter) return {...reference,resolution:"unresolved",officialUrl:"",historicalEditionGuard:true,
      citationNote:`This hierarchy reference belongs to ${context.historicalUscSource.versionLabel || "a historical source"}. A matching historical chapter destination has not been verified.`};
    if (!["usc", "ina"].includes(reference.family) || !reference.targetSection) return reference;
    // A Code number is not an identity across editions. In particular, a
    // current crosswalk alias must never stand in for a former Code section.
    const title = String(reference.targetTitle || "8");
    const section = String(reference.targetSection);
    const target = context.uscSections?.get(`${title}:${section}`);
    const exactSection = target && String(target.title || 8) === title && String(target.section) === section;
    const targetHistorical = exactSection ? target.historical : null;
    if (!edition && targetHistorical && title === String(context.title || "8") && section === String(context.section) &&
        localUscTarget(context, title, section, reference.targetPath)) {
      const { houseHref, targetEdition, ...clean } = reference;
      return { ...clean, historicalEditionGuard: true, resolution: "local", forceOfficial: false,
        officialUrl: targetHistorical.sourceUrl, historicalOfficialUrl: targetHistorical.sourceUrl,
        citationNote: `This internal reference opens the same retained historical body: ${targetHistorical.versionLabel || "historical source text"}.` };
    }
    const sameEdition = Boolean(edition && targetHistorical && historicalCodeEdition(targetHistorical) === edition);
    const officialUrl = sameEdition ? String(targetHistorical.sourceUrl || "") : "";
    const officialSource = /^https:\/\/([^/]+\.)?(?:loc\.gov|govinfo\.gov|uscode\.house\.gov)(?:\/|$)/i.test(officialUrl);
    const audit = context.referenceAudit?.historicalEdition;
    if (sameEdition && officialSource) {
      if (audit) audit.official += 1;
      const { houseHref, ...clean } = reference;
      return { ...clean, targetEdition: edition, historicalEditionGuard: true, forceOfficial: true, resolution: "official-source-only",
        officialUrl, historicalOfficialUrl: officialUrl };
    }
    if (audit) {
      audit.unresolved += 1;
      const reason = !edition ? "source-edition-unknown" : !exactSection ? "target-not-exact" : !sameEdition ? "target-edition-mismatch" : "target-official-url-missing";
      audit.issues.push({ sourceId: context.sourceId, field: context.sourceField, start: reference.start,
        text: reference.text, target: `${title}:${section}`, edition, reason });
    }
    const { officialUrl: discardedUrl, historicalOfficialUrl: discardedHistoricalUrl, houseHref, ...clean } = reference;
    return { ...clean, historicalEditionGuard: true, forceOfficial: false, resolution: "unresolved", officialUrl: "",
      citationNote: `This reference belongs to ${context.historicalUscSource.versionLabel || (edition ? `the ${edition} Code edition` : "a historical source")}. A matching historical destination has not been verified.` };
  });
}

function applyHistoricalCitationDateGuard(references, context, text) {
  return references.map(reference => {
    if (reference.resolution !== "local" || reference.targetEdition || reference.historicalEditionGuard ||
        !["usc", "ina"].includes(reference.family) || !reference.targetSection) return reference;
    const title = String(reference.targetTitle || "8"), section = String(reference.targetSection);
    const target = context.uscSections?.get(`${title}:${section}`);
    if (!target?.historical || String(target.title || 8) !== title || String(target.section) !== section) return reference;
    const qualifier = String(text).slice(reference.end).match(/^\s*(?:of\s+this\s+title\s*)?\(\s*as\s+in\s+effect\b([^)]*)\)/i);
    if (!qualifier) return reference;
    const date = qualifier[1].match(/\b(on|before|prior\s+to)\s+([A-Z][a-z]+)\s+(\d{1,2}),\s*((?:18|19|20)\d{2})\b/i);
    const months = { january: "01", february: "02", march: "03", april: "04", may: "05", june: "06", july: "07", august: "08", september: "09", october: "10", november: "11", december: "12" };
    const asOf = date && months[date[2].toLowerCase()] ? `${date[4]}-${months[date[2].toLowerCase()]}-${date[3].padStart(2, "0")}` : "";
    const historical = target.historical;
    const verifiedInterval = historical.reviewStatus === "visually-reviewed" && /^\d{4}-\d{2}-\d{2}$/.test(historical.validFromDate || "") && /^\d{4}-\d{2}-\d{2}$/.test(historical.validThroughDate || "");
    if (date?.[1].toLowerCase() === "on" && asOf && verifiedInterval &&
        historical.validFromDate <= asOf && asOf <= historical.validThroughDate) return reference;
    // The recovered Code body may predate the version expressly named by the
    // citation. Keep the exact section/path, but send the reader to the House
    // disposition and amendment history instead of showing a wrong local text.
    const { houseHref, ...clean } = reference;
    return { ...clean, historicalEditionGuard: true, forceOfficial: true, resolution: "official-source-only",
      officialUrl: houseSectionUrl(title, section),
      citationNote: `This citation specifies a historical effective date. The local ${historical.versionLabel || "historical text"} is not verified for that date; consult the official disposition and amendment history.` };
  });
}

function quotedReferenceScopes(text, layout, existing, context) {
  const scopes = [];
  if (!layout?.length) return scopes;
  const authorities = [...existing, ...explicitReferenceCandidates(text, context)]
    .filter(reference => reference.family === "public-law");
  const walk = (nodes, ancestors = [], parentQuote = null) => {
    for (const node of nodes || []) {
      let quote = parentQuote;
      if (node.tag === "quotedContent") {
        const paragraph = [...ancestors].reverse().find(item => item.tag === "p" && (!parentQuote || item.start >= parentQuote.start));
        const start = paragraph?.start ?? (parentQuote ? node.start : 0);
        const introduction = text.slice(start, node.start);
        const amendment = introduction.search(/\bas\s+(?:amended|added|renumbered|redesignated|transferred)\s+by\b/i);
        const end = amendment < 0 ? node.start : start + amendment;
        const authority = authorities.filter(reference => reference.start >= start && reference.end <= end)
          .sort((a, b) => a.start - b.start || a.end - b.end).at(-1);
        const declaredContainer = [...introduction.slice(0, amendment < 0 ? introduction.length : amendment)
          .matchAll(/\b(division|title|subtitle|section)\s+[A-Za-z0-9]+\b/gi)].at(-1)?.[1]?.toLowerCase();
        const introductionDate = introduction.slice(0, amendment < 0 ? introduction.length : amendment).match(/\b([A-Z][a-z]+\.?\s+\d{1,2},\s*(?:18|19|20)\d{2})\b/);
        const enactmentDate = introductionDate && historicalDateRequirement(`on ${introductionDate[1]}`)?.date;
        quote = { start: node.start, end: node.end, authority: packedTargetBase(authority), declaredContainer, enactmentDate, units: [], children: [] };
        if (parentQuote) parentQuote.children.push(quote);
        scopes.push(quote);
      }
      if (quote && (node.tag === "section" || LEVELS.includes(node.tag))) {
        const num = (node.children || []).find(child => child.tag === "num");
        const label = String(num?.value || (num ? text.slice(num.start, num.end).match(/(?:Sec\.\s*)?(\d+[A-Za-z]*|[A-Za-z]+)\b/)?.[1] : "") || "");
        if (label) quote.units.push({ start: node.start, end: node.end, kind: node.tag, label });
      }
      walk(node.children, [...ancestors, node], quote);
    }
  };
  walk(layout);
  return scopes;
}

function quotedContainerTarget(context, kind, offset = 0) {
  const quote = context.quotedScope;
  const authority = quote?.authority;
  if (!authority) return null;
  const units = quote.units.filter(unit => unit.start <= offset && unit.end > offset);
  const sourcePath = [...(authority.path || [])];
  const sectionIndex = sourcePath.findLastIndex(token => /^s\d/i.test(token));
  const section = units.find(unit => unit.kind === "section");
  let path = section ? [...sourcePath.slice(0, sectionIndex < 0 ? sourcePath.length : sectionIndex), `s${section.label}`]
    : [...sourcePath];
  if (!path.length || !path.some(token => /^s\d/i.test(token))) return null;
  if (kind === "section") return { ...authority, path: path.slice(0, path.findLastIndex(token => /^s\d/i.test(token)) + 1) };
  for (const unit of units.filter(unit => unit.kind !== "section")) {
    const depth = LEVELS.indexOf(unit.kind) + 1;
    const base = path.findLastIndex(token => /^s\d/i.test(token));
    if (depth > 0 && path.length > base + depth) path = path.slice(0, base + depth);
    path = [...path, unit.label];
    if (unit.kind === kind) return { ...authority, path };
  }
  return null;
}

function generatedReferences(text, context, existing = []) {
  context = {...context,path:(context.path || []).filter(token=>String(token).trim()!=="")};
  const input = String(text || "");
  // These notes reproduce a distinct legal instrument. Its internal units
  // are not subdivisions of the Code section hosting the editorial note.
  // Until an instrument locator is available, retain the source words and
  // its explicit external citations without inventing a Code destination.
  if (context.sourceKind === "usc-note" && /^\s*(?:Ex\.\s*Ord\.\s*No\.|Executive\s+Order|Proc\.\s*No\.|Proclamation\s+No\.)\s*\d+/i.test(input)) {
    context = { ...context, distinctInstrument: true, quotedScope: { start: 0, end: input.length, authority: null, units: [], children: [] }, enclosingAuthority: null };
  }
  const scopes = quotedReferenceScopes(input, context.sourceLayout, existing, context);
  if (!scopes.length) return applySourceExceptions(generatedReferencesInScope(input, context, existing), context, input);
  context = { ...context, sourceOriginalText: input, sourceTextFingerprint: context.sourceTextFingerprint || stableTextFingerprint(input) };
  const owner = reference => scopes.filter(scope => scope.start <= reference.start && scope.end >= reference.end).at(-1) || null;
  const top = scopes.filter(scope => !scopes.some(parent => parent.children.includes(scope)));
  const mask = (start, end, children) => {
    let result = " ".repeat(start) + input.slice(start, end) + " ".repeat(input.length - end);
    for (const child of children) result = result.slice(0, child.start) + " ".repeat(child.end - child.start) + result.slice(child.end);
    return result;
  };
  const outside = mask(0, input.length, top);
  const references = generatedReferencesInScope(outside, { ...context, sourceText: outside }, existing.filter(reference => !owner(reference)));
  for (const scope of scopes) {
    const sourceText = mask(scope.start, scope.end, scope.children);
    const anchors = existing.filter(reference => owner(reference) === scope && !/^deterministic-/.test(reference.provenance || ""));
    references.push(...generatedReferencesInScope(sourceText, {
      ...context, sourceText, quotedScope: scope, enclosingAuthority: scope.authority,
      embeddedState: { frames: [] }
    }, anchors));
  }
  return applySourceExceptions(references.filter(reference => input.slice(reference.start, reference.end) === reference.text), context, input);
}

function coordinatedSectionOwners(text) {
  const owners = new Map();
  const clauses = (EmbeddedReferences?.parseEmbeddedReferences(text) || [])
    .filter(candidate => candidate.baseSection).sort((left, right) => left.start - right.start);
  for (let index = clauses.length - 2; index >= 0; index--) {
    const clause = clauses[index], next = clauses[index + 1];
    const owner = next.base?.scope || owners.get(next.base?.start);
    if (!clause.base?.scope && owner?.type === "named-act" &&
      /^\s*(?:,\s*)?(?:and|or)\s*$/i.test(String(text).slice(clause.end, next.start))) owners.set(clause.base.start, owner);
  }
  return owners;
}

function generatedReferencesInScope(text, context, existing = []) {
  const definedActSections = [];
  if (context.quotedScope) {
    const pattern = /\bAny\s+reference\s+in\s+this\s+(subtitle|title|section|Act)\s+to\s+section\s+(\d+[A-Za-z]*)\s*(?:\([^()]+\)\s*)?is\s+deemed\s+a\s+reference\s+to\s+such\s+section\s*(?:\([^()]+\)\s*)?of\s+the\s+([A-Z][A-Za-z ]{1,100}?Act(?:\s+of\s+\d{4})?)\b/gi;
    for (const match of String(text).matchAll(pattern)) {
      const kind = match[1].toLowerCase();
      const scope = context.quotedScope.units.find(unit => unit.kind === kind && unit.start <= match.index && unit.end > match.index) ||
        (context.quotedScope.declaredContainer === kind ? context.quotedScope : null);
      if (scope) definedActSections.push({ start: scope.start, end: scope.end, section: match[2].toLowerCase(), actName: match[3] });
    }
  }
  context = { ...context, coordinatedSectionOwners: coordinatedSectionOwners(String(text || "")), definedActSections };
  // Reviewed source locators are exact, independently verified anchors. Quote
  // boundaries can change the inferred candidate's span, but must never make a
  // reviewed source citation disappear or let a broader inference replace it.
  if (reviewedHistoricalLocators(context,text).length) {
    const reviewed = applyReviewedHistoricalLocators(reviewedHistoricalLocators(context, text)
      .filter(row => String(text).slice(row.start, row.end) === row.text)
      .map(row => ({ ...existing.find(reference => reference.start === row.start && reference.end === row.end && reference.text === row.text),
        id: makeId(context, row.start, "historical-reviewed-reference"), start: row.start, end: row.end, text: row.text })), context, text);
    existing = [...reviewed, ...existing.filter(reference => !overlaps(reference, reviewed))];
  }
  const footnoteCorrectedExisting = [...(existing || [])].map(reference => applyHouseEditorialCorrection(reference, context));
  const footnoteCorrectedBases = [...explicitReferenceCandidates(text, context), ...bareSectionReferenceCandidates(text, context), ...repeatedInstrumentActReferences(text, context), ...inaActReferenceCandidates(text, context), ...cfrClassificationTableReferences(text, context), ...scopedCfrActReferenceCandidates(text, context), ...contextualReferenceCandidates(text, context)]
    .map(reference => applyHouseEditorialCorrection(reference, context));
  const footnoteCorrectedDeterministic = [
    ...footnoteCorrectedBases,
    ...explicitCitationContinuationCandidates(text, context, footnoteCorrectedBases).map(reference => applyHouseEditorialCorrection(reference, context)),
    ...sourceAuthoritySectionCandidates(text, context, footnoteCorrectedBases).map(reference => applyHouseEditorialCorrection(reference, context))
  ];
  const bracketCorrected = applyBracketedSourceCorrections([...footnoteCorrectedExisting, ...footnoteCorrectedDeterministic], context);
  const deterministic = bracketCorrected.slice(footnoteCorrectedExisting.length).map(reference => canonicalizeUscReference(reference, context));
  const correctedExisting = correctTruncatedHouseCitations(
    bracketCorrected.slice(0, footnoteCorrectedExisting.length).map(reference => canonicalizeUscReference(reference, context)),
    deterministic,
    context
  );
  const occupied = retainNavigableReferences(correctedExisting, context).sort((a, b) => a.start - b.start || a.end - b.end);
  const anchors = [...correctedExisting, ...deterministic];
  const numbered = numberedSectionReferenceCandidates(text, context, anchors);
  // The publisher's bare-section hyperlink can disagree with the authority
  // expressly printed after the list. Keep an explicit U.S. Code citation,
  // but let the written Public Law own an otherwise unqualified address.
  const explicitLawMembers=[...numbered,...deterministic].filter(reference=>reference.family==='public-law'&&
    ['embedded-named-act-section','source-authority-section-list'].includes(reference.ruleId));
  for (let index=occupied.length-1;index>=0;index--) {
    const reference=occupied[index];
    if (reference.provenance==='house-uslm-ref' && reference.family==='usc' && !/U\.?\s*S\.?\s*C\.?/i.test(reference.text) &&
        explicitLawMembers.some(member=>overlaps(member,[reference]))) occupied.splice(index,1);
  }
  // A locally indexed historical USC number does not override the written
  // owner of an Act citation (for example, INA section 243(h)).  The broad
  // "section 243(h)" candidate begins before the Act member "243(h)" and
  // would otherwise win the overlap sort solely because of that prefix.
  const namedActMembers = [...numbered.filter(reference => ["embedded-named-act-section", "embedded-named-instrument-section"].includes(reference.ruleId)),
    ...deterministic.filter(reference => ["source-authority-section-list", "embedded-named-act-section"].includes(reference.ruleId))];
  const cfrMembers = numbered.filter(reference => reference.family === "cfr");
  // Exclude the guess from both final candidates and the anchors used to
  // resolve a preceding phrase such as "paragraph (d)(4) of section ...".
  const conflictsWithCfr = reference => reference.ruleId?.startsWith("context-bare-") && cfrMembers.some(member => overlaps(reference, [member]));
  const conflictsWithNamedOwner = reference => (["context-bare-usc-section", "context-bare-usc-address", "context-bare-historical-act-section", "context-bare-trailing-title-section", "context-cfr-ina-act-section"].includes(reference.ruleId) &&
    namedActMembers.some(member => overlaps(reference, [member]))) ||
    (reference.family==='usc' && reference.ruleId==='embedded-named-act-section' && explicitLawMembers.some(member=>overlaps(reference,[member])));
  const contextualAnchors = [...anchors.filter(reference => !conflictsWithCfr(reference) && !conflictsWithNamedOwner(reference)), ...numbered];
  const unownedDeterministic = deterministic.filter(reference =>
    !conflictsWithNamedOwner(reference) &&
    // A bare USC guess can also truncate a decimal CFR section before the
    // dot. Its earlier "section" prefix must not override the written owner.
    !conflictsWithCfr(reference));
  const embedded = embeddedReferenceCandidates(text, context, contextualAnchors);
  // The last item in a coordinated list can also match the simple suffix
  // "(ii) of this section". Its complete parsed list supplies the omitted
  // parent path; a lexicographic rule-name tie must not replace that path.
  const scopedDeterministic = unownedDeterministic.filter(reference => reference.ruleId !== "context-path-this-section" || ![...embedded, ...unownedDeterministic.filter(member => member.ruleId === "explicit-cfr-continuation")].some(member =>
    member.start === reference.start && member.end === reference.end &&
    (member.ruleId === "embedded-exception" || ["embedded-this-container","explicit-cfr-continuation"].includes(member.ruleId) &&
      member.family === reference.family && member.targetTitle === reference.targetTitle && member.targetSection === reference.targetSection)));
  const candidates = retainNavigableReferences([...uscHierarchyReferenceCandidates(text, context, contextualAnchors), ...scopedDeterministic, ...precedingSharedContainerReferenceCandidates(text, context, contextualAnchors), ...sharedTrailingContainerReferenceCandidates(text, context, contextualAnchors), ...numbered, ...embedded]
    .map(reference => applyHouseEditorialCorrection(reference, context))
    .map(reference => canonicalizeUscReference(reference, context))
    .filter(reference => reference.end > reference.start && String(text).slice(reference.start, reference.end) === reference.text)
    .sort((a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start) || a.ruleId.localeCompare(b.ruleId)), context);
  for (const candidate of candidates) {
    if (overlaps(candidate, occupied)) continue;
    if (candidate.evidenceRecord) {
      if (Array.isArray(context.referenceEvidence)) {
        candidate.evidenceId = context.referenceEvidence.length;
        context.referenceEvidence.push(candidate.evidenceRecord);
      }
      delete candidate.evidenceRecord;
    }
    occupied.push(candidate);
    occupied.sort((a, b) => a.start - b.start || a.end - b.end);
  }
  const contextualized = preserveKnownUscCompoundIdentifiers(applySourceTypoTrailingContainerContext(applyEnclosingPublicLawAmendmentContext(occupied, context), context), context, text);
  const finalized = applyHistoricalCitationDateGuard(
    applyHistoricalEditionContext(applyReviewedHistoricalLocators(applyExplicitCfrEditions(applyExplicitUscEditions(applyHistoricalInaContext(applyHistoricalSourceContext(contextualized, context), context, String(text)), String(text), context), String(text)), context, String(text)), context),
    context, String(text));
  for (const reference of finalized) delete reference.evidenceRecord;
  return applySourceCreditAuthorityPaths(applyPrintedLocatorGuards(applyStatutesPageRanges(applyUscNoteLocators(applyCfrChapterGuard(applyHistoricalVersionRequirements(finalized, context, text), context, String(text)), text)),context,text), context);
}

function legalReferenceContext(corpus) {
  validateLegalReferencePolicy(corpus);
  validateEmbeddedReferenceExceptions(corpus?.legalReferenceExceptions);
  const allSections = [...(corpus.title8?.sections || []), ...(corpus.referencedUsc?.titles || []).flatMap(title => title.sections || [])];
  const uscHierarchyTargets = new Set();
  for (const section of corpus.title8?.sections || []) {
    const chapter = section.breadcrumb?.find(unit => unit.kind === "chapter")?.number;
    const subchapter = section.breadcrumb?.find(unit => unit.kind === "subchapter")?.number;
    if (chapter) uscHierarchyTargets.add(`${chapter}:`);
    if (chapter && subchapter) uscHierarchyTargets.add(`${chapter}:${subchapter}`);
  }
  const uscSections = new Map(allSections.map(section => [`${section.title || 8}:${section.section}`, section]));
  const uscAliases = new Map();
  for (const row of corpus.inaCrosswalk || []) {
    if (!row.uscSection || !row.localSection) continue;
    const record = uscSections.get(`8:${row.localSection}`);
    if (!record) throw new Error(`INA ${row.inaSection} local section ${row.localSection} does not exist.`);
    uscSections.set(`8:${row.uscSection}`, record);
    if (!uscAliases.has(String(record.section))) uscAliases.set(String(record.section), new Set());
    uscAliases.get(String(record.section)).add(String(row.uscSection));
  }
  const uscPaths = new Set();
  const uscUnits = new Map();
  const uscSiblingLists = new Map();
  const uscCanonicalPaths = new Map();
  const addUscUnit = (section, path, types, virtual = false, title = "8") => {
    const aliases = new Set([String(section), ...(title === "8" ? uscAliases.get(String(section)) || [] : [])]);
    for (const alias of aliases) {
      if (title === "8") uscPaths.add(`${alias}:${path.join("/")}`);
      uscUnits.set(unitPathKey(title, alias, path), { path: [...path], unitTypes: [...types], unitType: types.at(-1), virtual });
      uscCanonicalPaths.set(unitPathKey(title, alias, path).toLowerCase(), [...path].map(String));
      const siblingKey = `${unitPathKey(title, alias, path.slice(0, -1))}:${types.at(-1)}`;
      if (!uscSiblingLists.has(siblingKey)) uscSiblingLists.set(siblingKey, []);
      if (!uscSiblingLists.get(siblingKey).some(item => item.join("/").toLowerCase() === path.join("/").toLowerCase())) uscSiblingLists.get(siblingKey).push([...path]);
    }
  };
  function walkUsc(section, nodes, path = [], types = [], title = "8") {
    for (const node of nodes || []) {
      const nodePath = [...path, String(node.label)];
      const nodeTypes = [...types, Number.isInteger(node.u) ? node.u : path.length];
      addUscUnit(section, nodePath, nodeTypes, false, title);
      walkUsc(section, node.children, nodePath, nodeTypes, title);
    }
  }
  for (const section of allSections) {
    walkUsc(String(section.section), section.body, [], [], String(section.title || 8));
    for (const path of section.runInPaths || []) {
      const types = [];
      let nodes = section.body || [];
      let previousType = -1;
      for (let index = 0; index < path.length; index++) {
        const token = String(path[index]);
        const node = (nodes || []).find(item => String(item.label).toLowerCase() === token.toLowerCase());
        const type = node ? (Number.isInteger(node.u) ? node.u : index) : Math.max(index, previousType + 1);
        types.push(type);
        previousType = type;
        nodes = node?.children || [];
      }
      addUscUnit(String(section.section), path.map(String), types, true, String(section.title || 8));
    }
  }
  const cfrSections = new Map((corpus.cfr?.sections || []).map(section => [`${section.title}:${section.section}`, section]));
  const historicalCfrActScopes = new Map();
  for (const section of corpus.cfr?.sections || []) {
    if (String(section.title) !== "8") continue;
    for (const block of section.blocks || []) {
      const declaration = String(block.x || "").match(/\bAll\s+references\s+to\s+the\s+Act\s+contained\s+in\s+this\s+(subpart|part)\s+(?:are\s+references\s+to|pertain\s+to)\s+the\s+Act\s+(?:as\s+)?in\s+effect\b([^.]*)/i);
      const requirement = declaration && historicalDateRequirement(declaration[2]);
      if (requirement) historicalCfrActScopes.set(cfrActScopeKey(section, declaration[1].toLowerCase()), requirement);
    }
  }
  const cfrHierarchyTargets = new Set((corpus.cfr?.parts || []).map(part => `${part.title}:${cfrPartNumber(part).toUpperCase()}`));
  for (const record of [...(corpus.cfr?.sections || []), ...(corpus.cfr?.appendices || [])]) {
    const subpart = cfrHierarchyNumber(record, "subpart");
    if (subpart) cfrHierarchyTargets.add(`${record.title}:${cfrPartNumber(record).toUpperCase()}.${subpart.toUpperCase()}`);
  }
  const cfrPaths = new Set();
  const cfrUnits = new Map();
  const cfrSiblingLists = new Map();
  const collectCfr = section => {
    const visit = blocks => {
      for (const block of blocks || []) {
        for (const value of [block.a, ...(block.u || []).map(unit => unit.a)]) {
          const tokens = pathTokens(value);
          if (tokens.length) {
            cfrPaths.add(`${section.title}:${section.section}:${tokens.join("/")}`);
            cfrUnits.set(unitPathKey(String(section.title), String(section.section || ""), tokens), { path: tokens, virtual: Boolean(block.u?.some(unit => unit.a === value)) });
            const siblingKey = unitPathKey(String(section.title), String(section.section || ""), tokens.slice(0, -1));
            if (!cfrSiblingLists.has(siblingKey)) cfrSiblingLists.set(siblingKey, []);
            if (!cfrSiblingLists.get(siblingKey).some(item => item.join("/").toLowerCase() === tokens.join("/").toLowerCase())) cfrSiblingLists.get(siblingKey).push(tokens);
          }
        }
        if (block.t === "note") visit(block.blocks);
      }
    };
    visit(section.blocks);
  };
  for (const section of corpus.cfr?.sections || []) collectCfr(section);
  const inaMap = new Map((corpus.inaCrosswalk || []).map(row => [String(row.inaSection || "").toLowerCase(), row]));
  const namedActs = new Map();
  for (const act of corpus?.namedActs || []) {
    for (const name of [act.name, ...(act.aliases || [])]) if (name) namedActs.set(String(name).toLowerCase(), act);
  }
  const embeddedExceptions = new Map((corpus?.legalReferenceExceptions?.exceptions || []).map(exception => [exception.id, exception]));
  const houseFootnotes = new Map();
  for (const section of corpus.title8?.sections || []) {
    for (const footnote of section.houseEditorialFootnotes || []) houseFootnotes.set(footnote.id, footnote);
  }
  const uscSourceArtifact = corpus.sources?.title8?.sourceArtifact || "house-title-8-xml";
  const cfrSourceArtifacts = new Map();
  for (const source of corpus.cfr?.sources || []) {
    cfrSourceArtifacts.set(`${source.title}:${source.part || "*"}`, source.url || `ecfr-title-${source.title}${source.part ? `-part-${source.part}` : ""}`);
  }
  const completeCfrTitles=new Set([...String(corpus.cfr?.coverage?.core||'').matchAll(/Complete\s+current\s+Title\s+(\d+)\s+CFR/gi)].map(match=>match[1]));
  return { uscHierarchyLinks: corpus.uscHierarchyLinks, uscHierarchyTargets, uscSections, uscPaths, uscUnits, uscSiblingLists, uscCanonicalPaths, cfrSections, completeCfrTitles, historicalCfrActScopes, cfrHierarchyTargets, cfrPaths, cfrUnits, cfrSiblingLists, inaMap, namedActs, embeddedExceptions, houseFootnotes, uscSourceArtifact, cfrSourceArtifacts, legalReferencePolicy: corpus.legalReferencePolicy || null,
    historicalLocatorCorrections: corpus.historicalLocatorCorrections || [],
    knownUscSections: corpus.knownUscSections instanceof Set ? corpus.knownUscSections : null,
    knownCfrSections: corpus.knownCfrSections instanceof Set ? corpus.knownCfrSections : null,
    unreviewedExtendedTitle: Boolean(corpus.unreviewedExtendedTitle),
    ...(typeof corpus.positiveLaw === "boolean" ? { positiveLaw: corpus.positiveLaw } : {}) };
}

function applyGeneratedLegalReferences(corpus) {
  const referenceAudit = {
    suppressedSelfReferences: 0,
    suppressedByRule: {},
    suppressedByFamily: {},
    embeddedCandidates: 0,
    embeddedByStatus: {},
    embeddedByRule: {},
    embeddedIssues: [],
    historicalEdition: { official: 0, unresolved: 0, issues: [] }
  };
  const referenceEvidence = [];
  const embeddedExceptionUsage = new Set();
  const editorialCorrectionUsage = new Set();
  const houseSourceEditorialCorrectionUsage = new Set();
  const sourceBracketCorrectionUsage = new Set();
  const houseTruncatedCitationCorrectionUsage = new Set();
  const learnedNamedActAuthorities = discoveredNamedActAuthorities(corpus);
  const shared = {
    ...legalReferenceContext(corpus),
    actSectionCodifications: uniqueActSectionCodifications(corpus),
    ...learnedNamedActAuthorities,
    referenceAudit, referenceEvidence, embeddedExceptionUsage, editorialCorrectionUsage, houseSourceEditorialCorrectionUsage, sourceBracketCorrectionUsage, houseTruncatedCitationCorrectionUsage
  };
  shared.historicalLocatorUsage = new Set();
  shared.historicalHouseLocatorUsage = new Set();
  let generated = 0;
  const newState = frames => ({ frames: (frames || []).map(frame => ({ ...frame, path: [...(frame.path || [])] })) });
  const attach = (source, field, context, embeddedState = newState()) => {
    if (!source || !Object.hasOwn(source, field) || !source[field]) return;
    const property = referenceProperty(field);
    const before = source[property]?.length || 0;
    source[property] = generatedReferences(source[field], {
      ...shared,
      ...context,
      sourceField: field,
      sourceText: String(source[field]),
      sourceTextSha256: sourceTextHash(source[field]),
      sourceLayout: field === "text" && source.layout ? source.layout : source[`${field}Layout`],
      sourceFootnoteReferences: source[`${field}FootnoteReferences`] || [],
      embeddedState
    }, source[property] || []);
    generated += source[property].length - before;
  };
  const walkUsc = (section, nodes, path = [], parentState = newState(), actSectionTargets = referencedActSectionTargets(section)) => {
    let siblingState = newState(parentState.frames);
    for (const node of nodes || []) {
      const nodePath = [...path, String(node.label)];
      const context = {
        kind: "usc", title: String(section.title || 8), section: String(section.section), path: nodePath,
        sourceId: `usc-${Number(section.title || 8) === 8 ? "" : `${section.title}-`}${section.section}-${nodePath.join("-")}`, suppressSelfReferences: true,
        actSectionTargets,
        historicalUscSource: historicalUscReferenceSource(section)
      };
      const nodeState = newState(siblingState.frames);
      attach(node, "heading", context, nodeState);
      attach(node, "text", {
        ...context,
        inlineUnitMarkers: StatuteRunIns?.statuteRunInPathMarkers?.(section, node, nodePath) || []
      }, nodeState);
      walkUsc(section, node.children, nodePath, nodeState, actSectionTargets);
      attach(node, "continuation", context, nodeState);
      siblingState = newState(nodeState.frames);
    }
  };
  for (const section of [...(corpus.title8?.sections || []), ...(corpus.referencedUsc?.titles || []).flatMap(title => title.sections || [])]) {
    const context = {
      kind: "usc", title: String(section.title || 8), section: String(section.section), path: [], sourceId: `usc-${Number(section.title || 8) === 8 ? "" : `${section.title}-`}${section.section}`,
      actSectionTargets: referencedActSectionTargets(section), historicalUscSource: historicalUscReferenceSource(section)
    };
    const sectionState = newState();
    attach(section, "heading", { ...context, suppressSelfReferences: true }, sectionState);
    attach(section, "preamble", { ...context, suppressSelfReferences: true }, sectionState);
    attach(section, "sourceCredit", context, newState());
    context.sourceCreditAuthorityPaths = sourceCreditAuthorityPaths(section.sourceCreditReferences);
    walkUsc(section, section.body, [], sectionState, context.actSectionTargets);
    (section.notes || []).forEach((note, index) => {
      const enclosingAuthority = packedTargetBase((note.references || []).find(reference => reference.family === "public-law"));
      // Current House editorial material accompanies historical operative text
      // without inheriting that older edition's default citation authority.
      const currentHouseNote = Number(section.title || 8) === 8 && note.source?.resource === "United States Code, Title 8" &&
        /^https:\/\/uscode\.house\.gov\/view\.xhtml\?/.test(note.source?.url || "") && /[?&]edition=prelim(?:&|$)/.test(note.source.url);
      const noteContext = { ...context, ...(currentHouseNote ? { historicalUscSource: null } : {}), sourceKind: "usc-note", sourceTopic: note.topic, enclosingAuthority, sourceId: `usc-${Number(section.title || 8) === 8 ? "" : `${section.title}-`}${section.section}-note-${index + 1}` };
      const noteState = newState();
      attach(note, "heading", noteContext, noteState);
      attach(note, "text", noteContext, noteState);
    });
    (section.houseEditorialFootnotes || []).forEach(footnote => attach(footnote, "text", { ...context, sourceId: footnote.id }, newState()));
  }
  for (const [identifier, division] of Object.entries(corpus.title8?.divisionNotes || {})) {
    if (identifier !== "/us/usc/t8" && !identifier.startsWith("/us/usc/t8/")) continue;
    for (const note of division.notes || []) {
      const context = { kind: "usc", title: "8", section: "", path: [], sourceKind: "usc-note", sourceId: note.id || identifier };
      const references = [...(note.references || [])];
      for (const source of note.uslmReferences || []) {
        if (String(note.text || "").slice(source.start, source.end) !== source.text) continue;
        if (references.some(reference => reference.start === source.start && reference.end === source.end && reference.houseHref === source.houseHref)) continue;
        const target = targetFromHouseHref(source.houseHref);
        const fields = target ? referenceFieldsForTarget(shared, target)
          : /^\/us\/act\/\d{4}-\d{2}-\d{2}\//.test(source.houseHref || "") ? {
            family: "public-law", targetKind: "act", targetPath: source.houseHref.split("/").filter(Boolean).slice(2),
            resolution: "official-source-only", officialUrl: govInfoSearchUrl(source.text)
          } : null;
        if (fields) references.push({ ...source, ...fields, id: makeId(context, source.start, "house-uslm-ref"),
          provenance: "house-uslm-ref", ruleId: "house-uslm-ref" });
      }
      note.references = references;
      attach(note, "heading", context, newState());
      attach(note, "text", context, newState());
    }
  }
  const attachCfrBlocks = (section, blocks, pathPrefix = [], inheritedState = newState()) => {
    const stateByPath = new Map([["", newState(inheritedState.frames)]]);
    const suppressionPathFor = cfrSuppressionTracker();
    (blocks || []).forEach((block, index) => {
      const path = pathTokens(block.a || block.u?.at(-1)?.a || block.c || "");
      const context = { kind: "cfr", title: String(section.title), part: cfrPartNumber(section), chapter: cfrChapterNumber(section), section: String(section.section || ""), path, suppressionPath: suppressionPathFor(block, path), sourceId: `cfr-${section.id}-${[...pathPrefix, index].join("-")}`, suppressSelfReferences: true };
      const parentKey = path.slice(0, -1).join("/");
      const blockState = newState((stateByPath.get(parentKey) || stateByPath.get("") || inheritedState).frames);
      attach(block, "x", context, blockState);
      stateByPath.set(path.join("/"), blockState);
      if (!path.length) stateByPath.set("", blockState);
      if (block.t === "table") {
        (block.rows || []).forEach((row, rowIndex) => row.forEach((cell, cellIndex) => attach(cell, "x", { ...context, tableHeaders: block.rows?.[0]?.map(cell => cell.x), tableColumn: cellIndex, sourceId: `${context.sourceId}-cell-${rowIndex}-${cellIndex}` }, newState(blockState.frames))));
      }
      if (block.t === "note") attachCfrBlocks(section, block.blocks, [...pathPrefix, index], newState(blockState.frames));
    });
  };
  for (const section of [...(corpus.cfr?.sections || []), ...(corpus.cfr?.appendices || [])]) {
    const sectionState = newState();
    attach(section, "heading", { kind: "cfr", title: String(section.title), part: cfrPartNumber(section), chapter: cfrChapterNumber(section), section: String(section.section || ""), path: [], sourceId: `cfr-${section.id}-heading`, suppressSelfReferences: true }, sectionState);
    attachCfrBlocks(section, section.blocks, [], sectionState);
  }
  for (const part of corpus.cfr?.parts || []) {
    const context = { kind: "cfr", title: String(part.title), part: cfrPartNumber(part), chapter: cfrChapterNumber(part), section: "", path: [], sourceId: `cfr-part-${part.id}` };
    const partState = newState();
    attach(part, "heading", context, partState);
    attach(part, "authority", context, partState);
    attach(part, "source", context, partState);
  }
  const unusedExceptions = [...shared.embeddedExceptions.keys()].filter(id => !embeddedExceptionUsage.has(id));
  if (unusedExceptions.length) throw new Error(`Stale embedded-reference exceptions: ${unusedExceptions.join(", ")}.`);
  const unusedHistorical = shared.historicalLocatorCorrections.filter(row => !shared.historicalLocatorUsage.has(row.id));
  if (unusedHistorical.length) throw new Error(`Stale reviewed historical locators: ${unusedHistorical.map(row => row.id).join(", ")}`);
  corpus.legalReferenceEvidence = { schemaVersion: 1, resolverVersion: EMBEDDED_RESOLVER_VERSION, records: referenceEvidence };
  corpus.legalReferenceAudit = {
    schemaVersion: 1,
    resolverVersion: EMBEDDED_RESOLVER_VERSION,
    candidates: referenceAudit.embeddedCandidates,
    byStatus: referenceAudit.embeddedByStatus,
    byRule: referenceAudit.embeddedByRule,
    issues: referenceAudit.embeddedIssues,
    historicalEdition: referenceAudit.historicalEdition
  };
  corpus.legalReferenceAudit.sha256 = sourceTextHash(JSON.stringify(corpus.legalReferenceAudit));
  corpus.legalReferenceMetadata = {
    schemaVersion: 3,
    generatedReferences: generated,
    suppressedSelfReferences: referenceAudit.suppressedSelfReferences,
    suppressedSelfReferencesByRule: referenceAudit.suppressedByRule,
    suppressedSelfReferencesByFamily: referenceAudit.suppressedByFamily,
    generatedAtBuild: true,
    cfrHierarchyVersion: 22,
    uscHierarchyVersion: 2,
    runtimeNetworkForPreviews: false,
    policySchemaVersion: corpus.legalReferencePolicy?.schemaVersion || null,
    policyReviewedAt: corpus.legalReferencePolicy?.reviewedAt || null,
    policyScopes: corpus.legalReferencePolicy?.scopes?.length || 0,
    embeddedResolverVersion: EMBEDDED_RESOLVER_VERSION,
    embeddedCandidates: referenceAudit.embeddedCandidates,
    embeddedResolvedReferences: referenceEvidence.length,
    embeddedIssues: referenceAudit.embeddedIssues.length,
    houseEditorialCitationCorrections: editorialCorrectionUsage.size,
    houseSourceEditorialCitationCorrections: houseSourceEditorialCorrectionUsage.size,
    sourceBracketCitationCorrections: sourceBracketCorrectionUsage.size,
    houseTruncatedCitationCorrections: houseTruncatedCitationCorrectionUsage.size,
    historicalHouseCitationCorrections: shared.historicalHouseLocatorUsage.size,
    rules: ["explicit-usc-hierarchy", "house-uslm-ref", "house-editorial-correction", "house-source-span-correction", "source-bracket-editorial-correction", "explicit-usc", "explicit-usc-continuation", "explicit-ina", "explicit-ina-continuation", "explicit-cfr", "explicit-cfr-continuation", "explicit-public-law", "explicit-statutes-at-large", "explicit-federal-register", "source-authority-section", "source-authority-section-list", "source-authority-section-continuation", "context-bare-usc-section", "context-bare-usc-address", "context-bare-historical-act-section", "context-bare-trailing-title-section", "context-cfr-ina-act-section", "context-cfr-scoped-act-section", "context-path-this-section", "embedded-a-explicit-container-base", "embedded-a-preceding-container", "embedded-a-shared-trailing-container", "embedded-explicit-container", "embedded-this-container", "embedded-such-container", "embedded-relative-container", "embedded-numbered-section-list", "embedded-named-act-section", "embedded-named-instrument-section", "embedded-inferred-unit", "embedded-exception"]
  };
  return corpus;
}

function applyCfrReferences(corpus, changedPartIds) {
  const changed = new Set([...(changedPartIds || [])].map(String));
  const referenceAudit = {
    suppressedSelfReferences: 0,
    suppressedByRule: {},
    suppressedByFamily: {},
    embeddedCandidates: 0,
    embeddedByStatus: {},
    embeddedByRule: {},
    embeddedIssues: []
  };
  const packedEvidence = corpus.legalReferenceEvidence?.format === "indexed-arrays-v1";
  const referenceEvidence = packedEvidence || !corpus.legalReferenceEvidence ? null : corpus.legalReferenceEvidence.records;
  const shared = { ...legalReferenceContext(corpus), referenceAudit, referenceEvidence, embeddedExceptionUsage: new Set() };
  let fields = 0;
  let references = 0;
  const newState = frames => ({ frames: (frames || []).map(frame => ({ ...frame, path: [...(frame.path || [])] })) });
  const attach = (source, field, context, embeddedState = newState()) => {
    if (!source || !Object.hasOwn(source, field) || !source[field]) return;
    const property = referenceProperty(field);
    source[property] = generatedReferences(source[field], {
      ...shared,
      ...context,
      sourceField: field,
      sourceText: String(source[field]),
      sourceTextSha256: sourceTextHash(source[field]),
      embeddedState
    }, []);
    fields += 1;
    references += source[property].length;
  };
  const attachBlocks = (section, blocks, pathPrefix = [], inheritedState = newState()) => {
    const stateByPath = new Map([["", newState(inheritedState.frames)]]);
    const suppressionPathFor = cfrSuppressionTracker();
    (blocks || []).forEach((block, index) => {
      const path = pathTokens(block.a || block.u?.at(-1)?.a || block.c || "");
      const context = {
        kind: "cfr", title: String(section.title), part: cfrPartNumber(section), chapter: cfrChapterNumber(section),
        section: String(section.section || ""), path, suppressionPath: suppressionPathFor(block, path), sourceId: `runtime-cfr-${section.id}-${[...pathPrefix, index].join("-")}`,
        suppressSelfReferences: true
      };
      const parentKey = path.slice(0, -1).join("/");
      const blockState = newState((stateByPath.get(parentKey) || stateByPath.get("") || inheritedState).frames);
      attach(block, "x", context, blockState);
      stateByPath.set(path.join("/"), blockState);
      if (!path.length) stateByPath.set("", blockState);
      if (block.t === "table") {
        (block.rows || []).forEach((row, rowIndex) => row.forEach((cell, cellIndex) => {
          attach(cell, "x", { ...context, tableHeaders: block.rows?.[0]?.map(cell => cell.x), tableColumn: cellIndex, sourceId: `${context.sourceId}-cell-${rowIndex}-${cellIndex}` }, newState(blockState.frames));
        }));
      }
      if (block.t === "note") attachBlocks(section, block.blocks, [...pathPrefix, index], newState(blockState.frames));
    });
  };
  const records = [...(corpus.cfr?.sections || []), ...(corpus.cfr?.appendices || [])].filter(record => changed.has(String(record.partId)));
  for (const record of records) {
    const context = {
      kind: "cfr", title: String(record.title), part: cfrPartNumber(record), chapter: cfrChapterNumber(record),
      section: String(record.section || ""), path: [], sourceId: `runtime-cfr-${record.id}-heading`, suppressSelfReferences: true
    };
    const sectionState = newState();
    attach(record, "heading", context, sectionState);
    attachBlocks(record, record.blocks, [], sectionState);
  }
  for (const part of corpus.cfr?.parts || []) {
    if (!changed.has(String(part.id))) continue;
    const context = {
      kind: "cfr", title: String(part.title), part: cfrPartNumber(part), chapter: cfrChapterNumber(part),
      section: "", path: [], sourceId: `runtime-cfr-part-${part.id}`
    };
    const partState = newState();
    attach(part, "heading", context, partState);
    attach(part, "authority", context, partState);
    attach(part, "source", context, partState);
  }
  if (referenceEvidence) corpus.legalReferenceEvidence = { schemaVersion: 1, resolverVersion: EMBEDDED_RESOLVER_VERSION, records: referenceEvidence };
  return {
    engineVersion: 2,
    changedParts: [...changed].sort(),
    fields,
    references,
    suppressedSelfReferences: referenceAudit.suppressedSelfReferences,
    embeddedCandidates: referenceAudit.embeddedCandidates,
    embeddedIssues: referenceAudit.embeddedIssues.length
  };
}

// Runtime CFR updates need this entry point; corpus authoring stays in Node.
if (typeof INASEARCH_BROWSER !== "undefined" && INASEARCH_BROWSER) return { applyCfrReferences };
return {
  applyCfrReferences,
  normalizeOfficialDestination,
  applyGeneratedLegalReferences,
  explicitReferenceCandidates,
  generatedReferences,
  embeddedReferenceCandidates,
  numberedSectionReferenceCandidates,
  inaActReferenceCandidates,
  legalReferenceContext,
  pathTokens,
  validateEmbeddedReferenceExceptions,
  validateLegalReferencePolicy
};
});
