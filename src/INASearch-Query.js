/* Shared, DOM-free execution of structured search scopes in the worker and fallback. */
(function(root, factory) {
  const api = factory(typeof module === "object" && module.exports ? require("./INASearch-Occurrence") : root.INA_SEARCH_OCCURRENCE,
    typeof module === "object" && module.exports ? require("./INASearch-Annotations") : root.INA_SEARCH_ANNOTATIONS,
    typeof module === "object" && module.exports ? require("./INASearch-Time") : root.INA_SEARCH_TIME);
  if (typeof module === "object" && module.exports) module.exports = api;
  root.INA_SEARCH_QUERY = api;
})(globalThis, function(occurrence, annotations, timeEngine) {
  "use strict";
  const prefix = (path, parent) => (parent || []).every((part, i) => String(path?.[i]) === String(part));
  const pathKey = path => (path || []).map(String).join("/");
  const normalize = occurrence.normalizeText;
  const scopePaths = (scope, id) => scope.pathAlternativesBySection?.get(id) || [scope.pathsBySection?.get(id) || []];
  function intersectScopePaths(scopes, id) {
    let paths = [[]];
    for (const scope of scopes) paths = paths.flatMap(left => scopePaths(scope, id).flatMap(right => prefix(left, right) ? [left] : prefix(right, left) ? [right] : []));
    return paths;
  }
  function scopeMatches(fragment, scope) {
    if (!scope?.valid) return false;
    if (scope.family !== (fragment.authority === "cfr" ? "cfr" : "usc")) return false;
    if (!scope.sectionIds?.has(fragment.recordId)) return false;
    return scopePaths(scope, fragment.recordId).some(path => prefix(fragment.path, path));
  }
  function authorityMatches(fragment, node) {
    const value=String(node.value || "").toLowerCase().replace(/[.\s]/g, "");
    if(value==="ina")return fragment.authority==="ina";
    // Parsed leaves carry the shared parser's canonical authority. Retain the
    // canonical spellings for older callers constructing scope nodes directly.
    const authority=node.authority || (value==="usc" ? "statute" : value);
    if(authority==="statute")return fragment.authority==="ina" || fragment.authority==="usc";
    return authority==="cfr" && fragment.authority==="cfr";
  }
  function referenceMatches(reference, scope) {
    return reference.family === scope.family && scope.sectionIds?.has(reference.sectionId) && scopePaths(scope, reference.sectionId).some(path => prefix(reference.path, path));
  }
  function associationMatches(fragment, association) {
    if (!association?.start || association.family !== (fragment.authority === "cfr" ? "cfr" : "usc")) return false;
    if (Number(association.title || (association.family === "usc" ? 8 : 0)) !== Number(fragment.title)) return false;
    if (String(association.start.unit).toLowerCase() !== String(fragment.section).toLowerCase()) return false;
    return prefix(fragment.path, association.start.path);
  }
  const coverageCache = new WeakMap();
  const highlightLookupCache = new WeakMap();
  const highlightRecordKey = (family, title, section) => `${family}:${Number(title)}:${String(section).toLowerCase()}`;
  const highlightHostKey = fragment => `${fragment.recordId}:${JSON.stringify(fragment.source.blockPath)}`;
  function* highlightLookup(projection, options) {
    const cached = highlightLookupCache.get(projection);
    if (cached) return cached;
    const records = new Map(), hosts = new Map(), order = new Map();
    for (let index = 0; index < projection.fragments.length; index++) {
      if ((index & 255) === 0) { cancelled(options); yield; }
      const fragment = projection.fragments[index];
      if ((fragment.contentKind || "law") !== "law") continue;
      order.set(fragment, index);
      const family = fragment.authority === "cfr" ? "cfr" : "usc";
      const key = highlightRecordKey(family, fragment.title, fragment.section);
      if (!records.has(key)) records.set(key, new Map());
      const paths = records.get(key), path = pathKey(fragment.path);
      if (!paths.has(path)) paths.set(path, []);
      paths.get(path).push(fragment);
      if (fragment.authority === "cfr" && fragment.source?.field === "blocks") {
        const host = highlightHostKey(fragment);
        if (!hosts.has(host)) hosts.set(host, []);
        hosts.get(host).push(fragment);
      }
    }
    cancelled(options);
    const lookup = { records, hosts, order };
    highlightLookupCache.set(projection, lookup);
    return lookup;
  }
  function* resolveHighlightSteps(projection, personal, options) {
    const cacheKey = JSON.stringify(personal.highlights || []), cached = coverageCache.get(projection);
    if (cached?.key === cacheKey) return cached.ranges;
    // Fallback callers pass live profile objects. Resolve the same independent
    // snapshot as the key before yielding, so edits cannot mix cache identities.
    const saved = JSON.parse(cacheKey);
    const ranges = new Map();
    let lookup, processed = 0;
    for (const highlight of saved) for (const segment of highlight.segments || []) {
      if ((processed++ & 31) === 0) { cancelled(options); yield; }
      if (segment.anchor?.status === "needs-review" || segment.association?.structureStatus === "needs-review") continue;
      const association = segment.association;
      if (!association?.start) continue;
      if (!lookup) lookup = yield* highlightLookup(projection, options);
      // A host can contain a heading and several run-in fragments. Resolve its quote as
      // a whole before mapping offsets back to fragments; never guess repeated text.
      const key = highlightRecordKey(association.family, association.title || (association.family === "usc" ? 8 : 0), association.start.unit);
      let candidates = (lookup.records.get(key)?.get(pathKey(association.start.path)) || []).filter(fragment => associationMatches(fragment, association));
      if (association.family === "cfr") {
        // Several CFR units can share one rendered paragraph. Resolve against
        // that complete source host, then assign coverage to the actual unit.
        const hosts = new Set(candidates.filter(f => f.source?.field === "blocks").map(highlightHostKey));
        const expanded = new Set(candidates);
        for (const host of hosts) for (const fragment of lookup.hosts.get(host) || []) expanded.add(fragment);
        candidates = [...expanded].sort((a, b) => lookup.order.get(a) - lookup.order.get(b));
      }
      if (!candidates.length) continue;
      let located = null;
      for (const display of [false, true]) {
        if (located) break;
        for (const separator of ["", " ", "\n"]) {
          cancelled(options); yield;
          let source = ""; const entries = [];
          for (let index = 0; index < candidates.length; index++) {
            if (index && (index & 255) === 0) { cancelled(options); yield; }
            const fragment = candidates[index];
            if (source) source += separator;
            const mapped = display ? displayMappedText(fragment) : { text: fragment.text, starts: Array.from({ length: fragment.text.length }, (_, i) => i), ends: Array.from({ length: fragment.text.length }, (_, i) => i + 1) };
            entries.push({ fragment, mapped, start: source.length, end: source.length + mapped.text.length });
            source += mapped.text;
          }
          const resolved = annotations.resolveQuoteAnchor(source, segment.anchor);
          if (resolved.status === "active") { located = { entries, resolved }; break; }
        }
      }
      if (!located) continue;
      for (const entry of located.entries) {
        const start = Math.max(0, located.resolved.start - entry.start), end = Math.min(entry.mapped.text.length, located.resolved.end - entry.start);
        if (end <= start) continue;
        if (!ranges.has(entry.fragment.id)) ranges.set(entry.fragment.id, []);
        ranges.get(entry.fragment.id).push({ start: entry.mapped.starts[start], end: entry.mapped.ends[end - 1], color: highlight.color || "yellow", id: highlight.id, segmentId: segment.id,
          selectedText: entry.mapped.text.slice(start, end), starts: entry.mapped.starts.slice(start, end), ends: entry.mapped.ends.slice(start, end) });
      }
    }
    cancelled(options);
    coverageCache.set(projection, { key: cacheKey, ranges });
    return ranges;
  }
  function resolveHighlights(projection, personal = {}) {
    const iterator = resolveHighlightSteps(projection, personal, {}); let step;
    do { step = iterator.next(); } while (!step.done);
    return step.value;
  }
  function displayMappedText(fragment) {
    const result = { text: "", starts: [], ends: [] };
    let cursor = 0;
    const append = (text, start, end, replaced = false) => {
      result.text += text;
      for (let i = 0; i < text.length; i++) { result.starts.push(replaced ? start : start + i); result.ends.push(replaced ? end : start + i + 1); }
    };
    for (const ref of fragment.references || []) {
      if (!ref.displayText || ref.start < cursor) continue;
      append(fragment.text.slice(cursor, ref.start), cursor, ref.start);
      append(ref.displayText, ref.start, ref.end, true); cursor = ref.end;
    }
    append(fragment.text.slice(cursor), cursor, fragment.text.length);
    return result;
  }
  function exactMatches(fragment, compiled, saved) {
    // Each selected interval is searched separately: a phrase never jumps a gap.
    const matches = rawMatches(fragment.text, compiled, mergeIntervals(saved.filter(range => range.selectedText === fragment.text.slice(range.start, range.end))));
    for (const selected of saved) for (const hit of rawMatches(selected.selectedText, compiled, [{ start: 0, end: selected.selectedText.length }])) {
      matches.push({ ...hit, start: selected.starts[hit.start], end: selected.ends[hit.end - 1], selectedText: selected.selectedText.slice(hit.start, hit.end) });
    }
    const unique = new Map();
    for (const hit of matches) {
      const key = `${hit.start}:${hit.end}`, previous = unique.get(key);
      if (previous) previous.clauses = [...new Set([...previous.clauses, ...hit.clauses])];
      else unique.set(key, hit);
    }
    return [...unique.values()];
  }
  function mergeIntervals(ranges) {
    const result = [];
    for (const range of [...ranges].sort((a, b) => a.start - b.start || a.end - b.end)) {
      const last = result.at(-1);
      if (last && range.start <= last.end) last.end = Math.max(last.end, range.end);
      else result.push({ start: range.start, end: range.end });
    }
    return result;
  }
  function rawMatches(text, compiled, ranges, normalized) {
    if (!compiled.atoms.length) return [];
    const matches = [];
    for (const range of ranges) {
      const source = text.slice(range.start, range.end);
      const indexed = normalized ?? normalize(source);
      // The projection already contains normalized text. Most fragments have no
      // evidence; source-position mapping is only needed for actual matches.
      if (!compiled.atoms.some(atom => indexed.includes(atom.normalized))) continue;
      const mapped = occurrence.normalizedTextWithOffsets(source);
      for (const atom of compiled.atoms) {
        if (atom.phrase || atom.mode === "word") {
          for(const hit of specialMatches(source,atom))matches.push({...hit,start:range.start+hit.start,end:range.start+hit.end,atomIndex:atom.index,clauses:atom.clauseIndexes});
          continue;
        }
        let offset = mapped.text.indexOf(atom.normalized);
        while (offset >= 0) {
          matches.push({ start: range.start + mapped.starts[offset], end: range.start + mapped.ends[offset + atom.normalized.length - 1], atomIndex: atom.index, clauses: atom.clauseIndexes });
          offset = mapped.text.indexOf(atom.normalized, offset + 1);
        }
      }
    }
    const seen = new Map();
    for (const match of matches) {
      const key = `${match.start}:${match.end}`, previous = seen.get(key);
      if (previous) previous.clauses = [...new Set([...previous.clauses, ...match.clauses])];
      else seen.set(key, { ...match, clauses: [...match.clauses] });
    }
    return [...seen.values()];
  }
  const wordSegmenter = typeof Intl.Segmenter === "function" ? new Intl.Segmenter(undefined, {granularity:"word"}) : null;
  const wordMatchCaches=new Map();
  function specialMatches(text, atom, fragment=null) {
    if (atom.mode === "word") {
      let cache=wordMatchCaches.get(atom.normalized);
      if(!cache){cache=new WeakMap();wordMatchCaches.set(atom.normalized,cache);while(wordMatchCaches.size>32)wordMatchCaches.delete(wordMatchCaches.keys().next().value);}
      if(fragment && cache.has(fragment))return cache.get(fragment);
      const parts = wordSegmenter ? wordSegmenter.segment(text) : [...text.matchAll(/[\p{L}\p{N}]+(?:[.,][\p{N}]+)*/gu)].map(m=>({segment:m[0],index:m.index,isWordLike:true}));
      const hits = [];
      for (const part of parts) if (part.isWordLike && normalize(part.segment) === atom.normalized) hits.push({start:part.index,end:part.index+part.segment.length});
      if(fragment)cache.set(fragment,hits);
      return hits;
    }
    // Preserve every entered whitespace character and its source origin. Accent
    // folding is retained, while punctuation cannot manufacture literal spaces.
    const fold = value => {
      const normalized=value.normalize("NFKD").toLowerCase().replace(/\p{M}+/gu, "");
      if(normalized.length===value.length && ![...value.matchAll(/[^\x00-\x7f]/gu)].some(match=>match[0].normalize("NFKD").toLowerCase().replace(/\p{M}+/gu,"").length!==match[0].length))return {text:normalized};
      let text=""; const starts=[], ends=[];
      let offset=0;
      for (const c of value) {
        const start=offset; offset+=c.length;
        const normalized=c.normalize("NFKD").toLowerCase().replace(/\p{M}+/gu, "");
        text+=normalized;
        for(let i=0;i<normalized.length;i++){starts.push(start);ends.push(offset);}
      }
      return {text,starts,ends};
    };
    const source=fold(text), needle=fold(atom.text).text;
    const escape=value=>value.replace(/[.*+?^${}()|[\]\\]/g,"\\$&");
    const phraseParts=needle.split(/(\s+)/), punctuation="[^\\p{L}\\p{N}\\s]*";
    const pattern=phraseParts.map((part,index)=>/^\s+$/.test(part)
      ? (phraseParts.slice(0,index).some(value=>/[\p{L}\p{N}]/u.test(value))?punctuation:"")+escape(part)+(phraseParts.slice(index+1).some(value=>/[\p{L}\p{N}]/u.test(value))?punctuation:"")
      : part.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu,"").split(/[^\p{L}\p{N}]+/u).map(escape).join("[^\\p{L}\\p{N}]+")).join("");
    if(!pattern)return [];
    const regex=new RegExp(pattern,"gu"), hits=[];
    let match;
    while((match=regex.exec(source.text))) {
      if(match[0].length)hits.push({start:source.starts?source.starts[match.index]:match.index,end:source.ends?source.ends[match.index+match[0].length-1]:match.index+match[0].length});
      // Substrings may overlap. Move one Unicode code point from the start,
      // rather than to the match end or into the middle of a surrogate pair.
      regex.lastIndex=match.index+(source.text.codePointAt(match.index)>0xffff?2:1);
    }
    return hits;
  }
  const expandingCharacters = new WeakMap();
  const NON_EXPANDING_ASCII_LEGAL_RE = /^[\x00-\x7f\u00a0\u00a7\u2010-\u201f\u2026]*$/;
  function hasExpandingCharacters(fragment) {
    if (fragment._exp !== undefined) return fragment._exp;
    let cached = expandingCharacters.get(fragment);
    if (cached !== undefined) return cached;
    const text = fragment.text;
    if (NON_EXPANDING_ASCII_LEGAL_RE.test(text)) {
      if (Object.isExtensible(fragment)) Object.defineProperty(fragment, "_exp", { value: false, enumerable: false });
      else expandingCharacters.set(fragment, false);
      return false;
    }
    cached = false;
    for (const match of text.matchAll(/[^\x00-\x7f\u00a0\u00a7\u2010-\u201f\u2026]/gu)) {
      if (normalize(match[0]).length > 1) { cached = true; break; }
    }
    if (Object.isExtensible(fragment)) Object.defineProperty(fragment, "_exp", { value: cached, enumerable: false });
    else expandingCharacters.set(fragment, cached);
    return cached;
  }
  function countSingleAtomMatches(fragment, compiled) {
    const atom = compiled.atoms[0], needle = atom.normalized;
    const text = fragment.normalized ?? normalize(fragment.text);
    let start = text.indexOf(needle);
    if (start < 0) return 0;
    if (hasExpandingCharacters(fragment)) return rawMatches(fragment.text, compiled, [{ start: 0, end: fragment.text.length }], text).length;
    let count = 0;
    while (start >= 0) {
      count += 1;
      start = text.indexOf(needle, start + 1);
    }
    return count;
  }
  function indexedMatches(fragment, compiled) {
    if (!compiled.atoms.length) return [];
    const text = fragment.normalized ?? normalize(fragment.text);
    if (compiled.atoms.length === 1 && !compiled.atoms[0].phrase && compiled.atoms[0].mode !== "word") {
      const atom = compiled.atoms[0], needle = atom.normalized;
      let start = text.indexOf(needle);
      if (start < 0) return [];
      if (hasExpandingCharacters(fragment)) return rawMatches(fragment.text, compiled, [{ start: 0, end: fragment.text.length }], text);
      const hits = [], len = needle.length, clauses = atom.clauseIndexes;
      while (start >= 0) {
        hits.push({ start, end: start + len, normalized: true, atomIndex: atom.index, clauses });
        start = text.indexOf(needle, start + 1);
      }
      return hits;
    }
    let matches = null;
    for (let a = 0; a < compiled.atoms.length; a++) {
      const atom = compiled.atoms[a];
      if (atom.phrase || atom.mode === "word") {
        if(!text.includes(atom.normalized))continue;
        for (const hit of specialMatches(fragment.text, atom, fragment)) {
          if (!matches) matches = new Map();
          const key=`raw:${hit.start}:${hit.end}`, previous=matches.get(key);
          if(previous) previous.clauses=[...new Set([...previous.clauses,...atom.clauseIndexes])];
          else matches.set(key,{...hit,atomIndex:atom.index,clauses:atom.clauseIndexes});
        }
        continue;
      }
      let start = text.indexOf(atom.normalized);
      if (start < 0) continue;
      if (!matches) matches = new Map();
      const len = atom.normalized.length, clauses = atom.clauseIndexes, atomIndex = atom.index;
      while (start >= 0) {
        const end = start + len, key = `${start}:${end}`, previous = matches.get(key);
        if (previous) previous.clauses = [...new Set([...previous.clauses, ...clauses])];
        else matches.set(key, { start, end, normalized: true, atomIndex, clauses });
        start = text.indexOf(atom.normalized, start + 1);
      }
    }
    if (!matches) return [];
    // Compatibility characters such as ligatures can yield two normalized hits
    // at one source character. Preserve source-occurrence deduplication there.
    if (hasExpandingCharacters(fragment)) return rawMatches(fragment.text, compiled, [{ start: 0, end: fragment.text.length }], text);
    return [...matches.values()];
  }
  function sourceHit(fragment, hit, mappings) {
    if (!hit.normalized) return hit;
    let mapped = mappings.get(fragment);
    if (!mapped) { mapped = occurrence.normalizedTextWithOffsets(fragment.text); mappings.set(fragment, mapped); }
    return { ...hit, start: mapped.starts[hit.start], end: mapped.ends[hit.end - 1], normalized: false };
  }
  function makeSnippet(fragment, hit, highlights, context = 90) {
    const start = Math.max(hit.clip?.start || 0, hit.start - context), end = Math.min(hit.clip?.end ?? fragment.text.length, hit.end + context);
    const boundaries = new Set([start, end, hit.start, hit.end]);
    for (const range of highlights) if (range.end > start && range.start < end) { boundaries.add(Math.max(start, range.start)); boundaries.add(Math.min(end, range.end)); }
    const offsets = [...boundaries].filter(n => n >= start && n <= end).sort((a, b) => a - b), parts = [];
    for (let i = 0; i < offsets.length - 1; i++) {
      const left = offsets[i], right = offsets[i + 1];
      if (right <= left) continue;
      const saved = highlights.find(range => range.start <= left && range.end >= right);
      parts.push({ text: fragment.text.slice(left, right), match: hit.match !== false && left >= hit.start && right <= hit.end, ...(saved ? { highlightColor: saved.color } : {}) });
    }
    return { start, end, matchStart: hit.start, matchEnd: hit.end, leadingEllipsis: start > 0, trailingEllipsis: end < fragment.text.length, parts,
      ...(fragment.source ? { source: { authority: fragment.authority, recordId: fragment.recordId, target: fragment.source } } : {}) };
  }
  function matchAtom(text,node) {
    const compiled=occurrence.compileQuery({expression:{...node,type:"atom"}});
    return rawMatches(text,compiled,[{start:0,end:text.length}]);
  }
  function expressionHasTime(node) {
    if (!node) return false;
    if (node.type === "time") return true;
    if (node.child) return expressionHasTime(node.child);
    return Array.isArray(node.children) && node.children.some(expressionHasTime);
  }
  function resolveTimeSpec(node) {
    if (node?.spec) return node.spec;
    if (!timeEngine?.parseTimeQuery) return null;
    const parsed = timeEngine.parseTimeQuery(node?.value || "");
    return parsed.ok ? parsed.spec : null;
  }
  function previewText(text, ast, ranges = []) {
    const compiled=occurrence.compileQuery(ast.expression ? {...ast,expression:normalizeExpression(ast.expression)} : ast);
    const hits = rawMatches(text, compiled, [{ start: 0, end: text.length }]);
    let evidence = [...ranges, ...hits];
    if(compiled.expression) {
      const dynamicTimes = expressionHasTime(compiled.expression) && timeEngine?.extractTimeMentions ? timeEngine.extractTimeMentions(text) : [];
      let timeClauseSeq = 0;
      const result=evaluateExpression(compiled.expression,[{hits}],{
        atom:(node,item)=>item.hits.filter(hit=>hit.clauses.includes(node.atomIndex)),
        cites:()=>ranges,
        time:node=>{
          const spec = resolveTimeSpec(node);
          const clauseId = `time:${++timeClauseSeq}`;
          return spec && timeEngine ? dynamicTimes.filter(tm => timeEngine.timeTargetMatches(tm.targetKey, spec)).map(tm => ({ start: tm.start, end: tm.end, clauses: [clauseId] })) : [];
        },
        in:()=>true,
        has:()=>true
      });
      evidence=result.matched ? [...result.evidence] : [];
      if(result.matched && !evidence.length)evidence=[{start:0,end:Math.min(200,text.length),match:false}];
    }
    if (!evidence.length) return [];
    const selected = [], covered = new Set();
    for (const hit of evidence) {
      if (selected.length && !(hit.clauses || []).some(clause => !covered.has(clause))) continue;
      selected.push(makeSnippet({ text }, hit, []));
      (hit.clauses || []).forEach(clause => covered.add(clause));
    }
    return selected;
  }
  function cancelled(options) {
    if (options.signal?.aborted || options.isCancelled?.()) { const e = new Error("Search cancelled"); e.name = "AbortError"; throw e; }
  }
  const descriptorCache=new WeakMap();
  function descriptorFor(fragment,settings) {
    if(settings.scope || settings.commonDepths[fragment.authority]===Infinity)return occurrence.bucketFor(fragment,settings);
    const depth=settings.commonDepths[fragment.authority];
    let cache=descriptorCache.get(fragment);
    if(!cache){cache=new Map();descriptorCache.set(fragment,cache);}
    if(!cache.has(depth)){
      if(cache.size>=16)cache.delete(cache.keys().next().value);
      cache.set(depth,occurrence.bucketFor(fragment,settings));
    }
    return cache.get(depth);
  }
  function normalizeExpression(node, negative=false) {
    if(node.type==="not")return normalizeExpression(node.child,!negative);
    if(node.type==="and" || node.type==="or")return {...node,type:negative ? (node.type==="and"?"or":"and") : node.type,children:node.children.map(child=>normalizeExpression(child,negative))};
    const normalized=node.children ? {...node,children:node.children.map(child=>normalizeExpression(child))} : node;
    return negative ? {type:"not",child:normalized} : normalized;
  }
  function domainExpression(node) {
    if(node.type === "in") return !/^highlights$/i.test(node.value);
    if(node.type === "not") return domainExpression(node.child);
    return (node.type === "and" || node.type === "or") && node.children.every(domainExpression);
  }
  function prepareExpression(expression, callbacks) {
    expression=normalizeExpression(expression);
    const contextFor=(node,context)=>{
      const kinds=[];
      const collect=n=>{if(n.type==="and")n.children.forEach(collect);else if(n.type==="in" && /^(notes|annotations|law)$/.test(n.value))kinds.push(n.value);};collect(node);
      return kinds.length ? {...context,contentKinds:kinds} : context;
    };
    const domainMatch=(node,item,context)=>node.type==="in" ? callbacks.in(node,item,context) : node.type==="not" ? !domainMatch(node.child,item,context) : node.type==="and" ? node.children.every(child=>domainMatch(child,item,contextFor(node,context))) : node.children.some(child=>domainMatch(child,item,context));
    const visit=(node,domain,context={})=>{
      context=contextFor(node,context);
      if(node.type==="and") {
        const filters=node.children.filter(domainExpression);
        let scoped=filters.length ? domain.filter(item=>filters.every(filter=>domainMatch(filter,item,context))) : domain;
        if(callbacks.restrict && filters.length)scoped=callbacks.restrict(filters,scoped,context);
        if(!scoped.length)return {matched:false,evidence:new Set(),domain:scoped};
        const results=node.children.filter(child=>!domainExpression(child)).map(child=>visit(child,scoped,context));
        const matched=results.every(result=>result.matched);
        return {matched,evidence:new Set(matched?results.flatMap(result=>[...result.evidence]):[]),domain:scoped};
      }
      if(domainExpression(node)) {
        let scoped=domain.filter(item=>domainMatch(node,item,context));
        if(callbacks.restrict)scoped=callbacks.restrict([node],scoped,context);
        return {matched:scoped.length>0,evidence:new Set(),domain:scoped};
      }
      if(node.type==="or" || node.type==="one") {
        const results=node.children.map(child=>visit(child,domain,context)).filter(result=>result.matched);
        const matched=node.type==="one" ? results.length===1 : results.length>0;
        return {matched,evidence:new Set(matched?results.flatMap(result=>[...result.evidence]):[]),domain:matched?[...new Set(results.flatMap(result=>result.domain || domain))]:[]};
      }
      if(node.type==="not")return {matched:!visit(node.child,domain,context).matched,evidence:new Set(),domain};
      if(node.type==="has")return {matched:!!callbacks.has(node,domain,context),evidence:new Set(),domain};
      if(node.type==="in")return {matched:domain.some(item=>callbacks.in(node,item,context)),evidence:new Set(),domain};
      const evidence=[];
      for(const item of domain) {
        const matches=(node.type==="cites" ? callbacks.cites : node.type==="time" ? callbacks.time : callbacks.atom)(node,item,context);
        if(Array.isArray(matches))evidence.push(...matches);
        else if(matches)evidence.push(item);
      }
      return {matched:evidence.length>0,evidence:new Set(evidence),domain};
    };
    return items=>visit(expression,items);
  }
  function evaluateExpression(expression, items, callbacks) {
    return prepareExpression(expression,callbacks)(items);
  }
  function requirementCount(node) {
    if(node.type==="atom" || node.type==="cites" || node.type==="time")return 1;
    if(node.type==="not")return 0;
    if(node.type==="and")return node.children.reduce((sum,child)=>sum+requirementCount(child),0);
    if(node.children)return Math.max(0,...node.children.map(requirementCount));
    return 0;
  }
  function* evaluateFactored(projection, ast, options) {
    const plan=options.plan || {}, compiled=occurrence.compileQuery({...ast,expression:normalizeExpression(plan.expression || ast.expression)});
    const expression=compiled.expression, settings=occurrence.searchOptions({...options,common:options.common ?? ast.common});
    const outerFilter=options.scope ? occurrence.makeFragmentFilter(settings) : null;
    const personal=options.personal || {}, mappings=new Map(), stats={fragmentsScanned:0,materializedOccurrences:0};
    const leaves=[]; const visit=node=>{if(node.children)node.children.forEach(visit);else if(node.child)visit(node.child);else leaves.push(node);};visit(expression);
    // Older callers supply resolved descriptors alongside the AST. Resolve by
    // source order only at this compatibility boundary, never by reparsing text.
    const legacyLocations=(plan.branches || []).flatMap(branch=>branch.scopes || []), legacyCites=(plan.citationScopes || []).flat();
    let locationIndex=0,citeIndex=0;
    for(const leaf of leaves) {
      if(leaf.type==="in" && !/^(law|notes|annotations|highlights(?:-exact)?)$/i.test(leaf.value) && !leaf.resolved)leaf.resolved=legacyLocations[locationIndex++];
      if(leaf.type==="cites" && !leaf.resolved)leaf.resolved=legacyCites[citeIndex++];
    }
    const needsHighlights=leaves.some(node=>node.type==="has" && node.kinds.includes("highlights") || node.type==="in" && /^highlights/.test(node.value));
    let highlights=needsHighlights ? yield* resolveHighlightSteps(projection,personal,options) : null;
    const getHighlights=()=>highlights ||= resolveHighlights(projection,personal);
    const exact=false;
    const allowAncestors=requirementCount(expression)>1;
    const allBuckets=new Map();
    const depthSettings=new Map();
    const atDepth=(authority,depth)=>{const key=`${authority}:${depth}`;if(!depthSettings.has(key))depthSettings.set(key,{...settings,commonDepths:{...settings.commonDepths,[authority]:depth}});return depthSettings.get(key);};
    // A required positive expression cannot succeed in a candidate with no
    // textual/citation evidence. Keep negative-only hits (which may veto a
    // sibling fragment), and retain empty candidates whenever negation or a
    // source/association filter can itself satisfy a nested alternative.
    const canMatchWithoutEvidence=node=>node.type==="atom" || node.type==="cites" || node.type==="time" ? false
      : node.type==="and" ? node.children.every(canMatchWithoutEvidence)
      : node.children ? node.children.some(canMatchWithoutEvidence) : true;
    const needsEmpty=canMatchWithoutEvidence(expression) || leaves.some(node=>node.type==="has" || node.type==="in");
    const citationLeaves=leaves.filter(leaf=>leaf.type==="cites");
    const timeLeaves=leaves.filter(leaf=>leaf.type==="time");
    for(const leaf of timeLeaves)if(!leaf.spec)leaf.spec=resolveTimeSpec(leaf);
    const contentKinds=new Set([options.contentKind || "law"]);
    if(!options.contentKind && leaves.some(node=>node.type==="in" && node.value==="annotations"))contentKinds.add("annotations");
    const callbacks={
      atom:(node,item)=>item.hits.filter(hit=>hit.clauses.includes(node.atomIndex)).map(hit=>item.evidence.get(hit)),
      cites:(node,item)=>item.citationEvidence.get(node) || [],
      time:(node,item)=>item.timeEvidence.get(node) || [],
      in:(node,item)=>node.value==="law" ? (item.fragment.contentKind || "law")==="law" : node.value==="annotations" ? item.fragment.contentKind==="annotations" : node.value==="notes" ? false : /^highlights/.test(node.value) ? item.saved.length>0 : (node.resolved ? scopeMatches(item.fragment,node.resolved) : authorityMatches(item.fragment,node)),
      has:(node,items)=>node.kinds.some(kind=>kind==="highlights" ? items.some(item=>item.saved.length) : items.some(item=>(personal.notes || []).some(note=>(note.coverageScopes || []).some(scope=>scopeMatches(item.fragment,scope)) || (note.associations || []).some(association=>!association.end && associationMatches(item.fragment,association)))))
    };
    const exactViews=new WeakMap();
    const unrestricted=(node,item)=>node.type==="in" ? node.value!=="highlights-exact" && callbacks.in(node,item) : node.type==="not" ? !callbacks.in(node.child,item) : node.type==="and" ? node.children.every(child=>unrestricted(child,item)) : node.children.some(child=>unrestricted(child,item));
    if(leaves.some(node=>node.type==="in" && node.value==="highlights-exact"))callbacks.restrict=(filters,items)=>items.map(item=>{
      if(item.exact || filters.every(filter=>unrestricted(filter,item)))return item;
      if(exactViews.has(item))return exactViews.get(item);
      const hits=exactMatches(item.fragment,compiled,item.saved), evidence=new Map(hits.map(hit=>[hit,{fragment:item.fragment,saved:item.saved,hit,exact:true}]));
      const citationEvidence=new Map([...item.citationEvidence].map(([leaf,entries])=>[leaf,entries.filter(e=>item.saved.some(range=>range.start<=e.hit.start && range.end>=e.hit.end)).map(e=>({...e,exact:true}))]));
      const timeEvidence=new Map([...item.timeEvidence].map(([leaf,entries])=>[leaf,entries.filter(e=>item.saved.some(range=>range.start<=e.hit.start && range.end>=e.hit.end)).map(e=>({...e,exact:true}))]));
      const view={...item,hits,evidence,citationEvidence,timeEvidence,exact:true,intervals:mergeIntervals(item.saved)};exactViews.set(item,view);return view;
    });
    const rootFilters=expression.type==="and" ? expression.children.filter(domainExpression) : domainExpression(expression)?[expression]:[];
    const domainMatch=(node,fragment,saved)=>node.type==="in" ? callbacks.in(node,{fragment,saved}) : node.type==="not" ? !domainMatch(node.child,fragment,saved) : node.type==="and" ? node.children.every(child=>domainMatch(child,fragment,saved)) : node.children.some(child=>domainMatch(child,fragment,saved));
    for(let index=0;index<projection.fragments.length;index++) {
      if((index&127)===0){cancelled(options);yield;}
      const fragment=projection.fragments[index];
      if(outerFilter && !outerFilter(fragment))continue;
      if(!settings.authorities.has(fragment.authority) || !contentKinds.has(fragment.contentKind || "law"))continue;
      // Legacy explicit source branches remain a compatible outer boundary.
      if(!plan.expression && legacyLocations.length && !(plan.branches || []).some(branch=>(branch.scopes || []).every(scope=>scopeMatches(fragment,scope))))continue;
      stats.fragmentsScanned++;
      const saved=highlights?.get(fragment.id) || [];
      if(!rootFilters.every(filter=>domainMatch(filter,fragment,saved)))continue;
      const intervals=exact ? mergeIntervals(saved) : [{start:0,end:fragment.text.length}];
      if(!intervals.length)continue;
      const hits=exact ? exactMatches(fragment,compiled,saved) : indexedMatches(fragment,compiled);
      if(!needsEmpty && !hits.length && !citationLeaves.length && !timeLeaves.length)continue;
      let fTimes = null;
      if (timeLeaves.length && timeEngine) {
        fTimes = Array.isArray(fragment.times) ? fragment.times
          : projection.hasPrecomputedTimes ? null
          : (fragment.times = fragment.source?.field === "sourceCredit" || !timeEngine.extractTimeMentions
            ? []
            : timeEngine.extractTimeMentions(fragment.text).map(item => ({ start: item.start, end: item.end, targetKey: item.targetKey })));
      }
      if (!needsEmpty && !hits.length && (!citationLeaves.length || !fragment.references?.length) && (!fTimes || !fTimes.length)) continue;
      const item={fragment,saved,hits,intervals,evidence:new Map(),citationEvidence:new Map(),timeEvidence:new Map()};
      for(const hit of hits)item.evidence.set(hit,{fragment,saved,hit});
      for(const leaf of citationLeaves) {
        const evidence=[];
        for(const ref of fragment.references || [])if(referenceMatches(ref,leaf.resolved || {}) && (!exact || intervals.some(range=>range.start<=ref.start && range.end>=ref.end)))evidence.push({fragment,saved,hit:{start:ref.start,end:ref.end,clauses:[`cites:${leaves.indexOf(leaf)}`]}});
        item.citationEvidence.set(leaf,evidence);
      }
      for(const leaf of timeLeaves) {
        const evidence=[];
        if(leaf.spec && timeEngine && fTimes?.length) {
          for(const tm of fTimes) {
            if(timeEngine.timeTargetMatches(tm.targetKey,leaf.spec) && (!exact || intervals.some(range=>range.start<=tm.start && range.end>=tm.end))) {
              evidence.push({fragment,saved,hit:{start:tm.start,end:tm.end,clauses:[`time:${leaves.indexOf(leaf)}`]}});
            }
          }
        }
        item.timeEvidence.set(leaf,evidence);
      }
      if(!needsEmpty && !hits.length && ![...item.citationEvidence.values()].some(value=>value.length) && ![...item.timeEvidence.values()].some(value=>value.length))continue;
      const minimum=allowAncestors ? settings.commonDepths[fragment.authority] : Infinity;
      for(let depth=fragment.path.length;depth>=Math.min(minimum,fragment.path.length);depth--) {
        const occurrenceKey=depth===fragment.path.length ? fragment.deepestOccurrenceKey || (depth?fragment.occurrenceKeys[depth-1]:fragment.rootOccurrenceKey) : depth?fragment.occurrenceKeys[depth-1]:fragment.rootOccurrenceKey;
        const id=`${fragment.contentKind || "law"}:${fragment.authority}\u0000${fragment.recordId}\u0000${occurrenceKey}`;
        let bucket=allBuckets.get(id);
        if(!bucket){const descriptor=descriptorFor(fragment,atDepth(fragment.authority,depth===fragment.path.length?Infinity:depth));bucket={...descriptor,id,items:[]};allBuckets.set(id,bucket);}
        bucket.items.push(item);
      }
    }
    const selected=[], qualified=new Map(), evaluateBucket=prepareExpression(expression,callbacks);let index=0;
    const ordered=[...allBuckets.values()].sort((a,b)=>b.path.length-a.path.length || a.firstSourceOrder-b.firstSourceOrder);
    for(const bucket of ordered) {
      if((index++&127)===0){cancelled(options);yield;}
      const recordKey=`${bucket.authority}:${bucket.recordId}`;
      if(allowAncestors && settings.commonDepths[bucket.authority]!==Infinity && (qualified.get(recordKey) || []).some(path=>prefix(path,bucket.path)))continue;
      const result=evaluateBucket(bucket.items);
      if(!result.matched)continue;
      if(!qualified.has(recordKey))qualified.set(recordKey,[]);qualified.get(recordKey).push(bucket.path);
      const evidence=[...result.evidence], grouped=new Map();
      for(const e of evidence){if(!grouped.has(e.fragment))grouped.set(e.fragment,[]);grouped.get(e.fragment).push(e.hit);}
      if(!evidence.length){const item=(result.domain || bucket.items)[0];if(item)grouped.set(item.fragment,item.exact ? item.intervals.map(range=>({...range,match:false})) : [{start:0,end:Math.min(200,item.fragment.text.length),match:false}]);}
      for(const [fragment,hits] of grouped) {
        const item=bucket.items.find(item=>item.fragment===fragment);
        const exactEvidence=evidence.filter(e=>e.fragment===fragment);
        const exactOnly=exactEvidence.length ? exactEvidence.every(e=>e.exact) : (result.domain || []).some(item=>item.fragment===fragment && item.exact);
        const mixed=hits.some(hit=>hit.normalized)&&hits.some(hit=>!hit.normalized);
        const unique=new Map();for(let hit of hits){if(mixed)hit=sourceHit(fragment,hit,mappings);const key=`${hit.normalized?'n':'r'}:${hit.start}:${hit.end}`;if(!unique.has(key))unique.set(key,hit);else unique.get(key).clauses=[...new Set([...(unique.get(key).clauses || []),...(hit.clauses || [])])];}
        // OR alternatives stand on their own; only conjunctions need witnesses.
        selected.push({...item,atoms:compiled.atoms,hits:[...unique.values()],bucket,evidence:allowAncestors ? evidence : [],settings,grouped:allowAncestors,resultKind:fragment.contentKind || "law",highlightMode:exactOnly?"exact":null});
      }
    }
    selected.sort((a,b)=>a.fragment.sourceOrder-b.fragment.sourceOrder || a.hits[0].start-b.hits[0].start);
    return materializedResult(projection,selected,getHighlights,mappings,stats);
  }
  const EMPTY_LIST = Object.freeze([]);
  function scanLazySingleAtomChunk(fragments, startIdx, endIdx, targetContentKind, outerFilter, settings, branchScopes, compiled, buckets, selectedGroups, branchKind, scanned) {
    const authorities = settings.authorities, hasBranchScopes = branchScopes.length > 0;
    const highlightMode = branchKind === "highlights" ? "highlights" : undefined;
    const atoms = compiled.atoms;
    for (let index = startIdx; index < endIdx; index += 1) {
      const fragment = fragments[index];
      if ((fragment.contentKind || "law") !== targetContentKind) continue;
      if (!authorities.has(fragment.authority)) continue;
      if (outerFilter && !outerFilter(fragment)) continue;
      if (hasBranchScopes && !branchScopes.every(scope => scopeMatches(fragment, scope))) continue;
      scanned.fragmentsScanned += 1;
      const hitCount = countSingleAtomMatches(fragment, compiled);
      if (!hitCount) continue;
      const bucketId = fragment.deepestBucketId || `${fragment.authority}\u0000${fragment.recordId}\u0000${fragment.deepestOccurrenceKey || (fragment.path.length ? fragment.occurrenceKeys[fragment.path.length - 1] : fragment.rootOccurrenceKey)}`;
      let bucket = buckets.get(bucketId);
      if (!bucket) {
        bucket = occurrence.bucketFor(fragment, settings);
        buckets.set(bucketId, bucket);
      }
      selectedGroups.push({ fragment, saved: EMPTY_LIST, hits: null, hitCount, compiled, atoms, grouped: false, bucket, evidence: EMPTY_LIST, settings, resultKind: branchKind, highlightMode });
    }
  }
  function* evaluate(projection, ast, options) {
    if(ast.expression || options.plan?.expression) {
      const expression=normalizeExpression(options.plan?.expression || ast.expression);
      const nodes=expression.type==="and" ? expression.children : [expression];
      const flat=nodes.every(node=>node.type==="atom" && node.mode!=="word" || node.type==="or" && node.children.every(child=>child.type==="atom" && child.mode!=="word"));
      if(!flat)return yield* evaluateFactored(projection,ast,options);
      ast={...ast,expression:undefined,clauses:nodes.map(node=>({alternatives:node.type==="atom" ? [node] : node.children}))};
      options={...options,plan:{...options.plan,branches:options.plan?.branches ?? [{kind:options.contentKind || "law",scopes:[]}],citationScopes:options.plan?.citationScopes ?? []}};
    }
    const plan = options.plan, compiled = occurrence.compileQuery(ast), settings = occurrence.searchOptions({ ...options, common: options.common ?? ast.common });
    const outerFilter=options.scope ? occurrence.makeFragmentFilter(settings) : null;
    const personal = options.personal || {};
    const depthSettings=new Map();
    const atDepth=(authority,depth)=>{const key=`${authority}:${depth}`;if(!depthSettings.has(key))depthSettings.set(key,{...settings,commonDepths:{...settings.commonDepths,[authority]:depth}});return depthSettings.get(key);};
    const has = ast.has || [], citationScopes = plan.citationScopes || [];
    const needsNotes = has.some(clause => clause.kinds.includes("notes"));
    const needsHighlights = has.some(clause => clause.kinds.includes("highlights")) || plan.branches.some(branch => branch.highlightMode);
    let highlights;
    const getHighlights = () => highlights ||= resolveHighlights(projection, personal);
    if (needsHighlights) highlights = yield* resolveHighlightSteps(projection, personal, options);
    const mappings = new Map();
    const mergeBranches = plan.branches.filter(branch => branch.kind !== "notes").length > 1;
    const selectedRows = new Map(), selectedGroups = [], scanned = { fragmentsScanned: 0 };
    for (const branch of plan.branches || []) {
      if (branch.kind === "notes") continue;
      const buckets = new Map();
      if (!mergeBranches && !branch.highlightMode && !needsNotes && !needsHighlights && !has.length && !citationScopes.length && compiled.clauses.length === 1 && compiled.atoms.length === 1 && !compiled.atoms[0].phrase && compiled.atoms[0].mode !== "word") {
        const targetContentKind = branch.kind === "annotations" ? "annotations" : "law";
        const branchScopes = branch.scopes || [];
        for (let startIdx = 0; startIdx < projection.fragments.length; startIdx += 1024) {
          cancelled(options);
          if (startIdx > 0) yield startIdx;
          scanLazySingleAtomChunk(projection.fragments, startIdx, Math.min(projection.fragments.length, startIdx + 1024), targetContentKind, outerFilter, settings, branchScopes, compiled, buckets, selectedGroups, branch.kind, scanned);
        }
        cancelled(options);
        continue;
      }
      const targetContentKind = branch.kind === "annotations" ? "annotations" : "law";
      const branchScopes = branch.scopes || [], hasBranchScopes = branchScopes.length > 0;
      const authorities = settings.authorities, isExactBranch = branch.highlightMode === "exact";
      const hasCitations = citationScopes.length > 0, hasClauses = compiled.clauses.length > 0;
      const singleClauseOnly = compiled.clauses.length === 1 && !hasCitations;
      const commonDepth = compiled.clauses.length > 1 ? settings.commonDepths : null;
      const emptySaved = [], emptyCitations = [];
      for (let index = 0; index < projection.fragments.length; index++) {
        if ((index & (isExactBranch ? 255 : 1023)) === 0) { cancelled(options); yield index; }
        const fragment = projection.fragments[index];
        if ((fragment.contentKind || "law") !== targetContentKind) continue;
        if (!authorities.has(fragment.authority)) continue;
        if (outerFilter && !outerFilter(fragment))continue;
        if (hasBranchScopes && !branchScopes.every(scope => scopeMatches(fragment, scope))) continue;
        scanned.fragmentsScanned++;
        const saved = highlights?.get(fragment.id) || emptySaved;
        const intervals = isExactBranch ? mergeIntervals(saved) : null;
        if (isExactBranch && !intervals.length) continue;
        const note = needsNotes && (personal.notes || []).some(note => (note.coverageScopes || []).some(scope => scopeMatches(fragment, scope)) || (note.associations || []).some(association => !association.end && associationMatches(fragment, association)));
        const hits = isExactBranch ? exactMatches(fragment, compiled, saved) : indexedMatches(fragment, compiled);
        let citationHits = emptyCitations, citations = null;
        if (hasCitations && fragment.references?.length) {
          citationHits = [];
          citations = new Set();
          for (const reference of fragment.references) {
            if (isExactBranch) {
              const rawCovered = mergeIntervals(saved.filter(range => range.selectedText === fragment.text.slice(range.start, range.end))).some(range => range.start <= reference.start && range.end >= reference.end);
              const displayCovered = reference.displayText && saved.some(range => range.start <= reference.start && range.end >= reference.end && range.selectedText.includes(reference.displayText));
              if (!rawCovered && !displayCovered) continue;
            }
            let matches = false;
            for (let groupIndex = 0; groupIndex < citationScopes.length; groupIndex++) {
              if (citationScopes[groupIndex].some(scope => referenceMatches(reference, scope))) { citations.add(groupIndex); matches = true; }
            }
            if (matches) citationHits.push({ start: reference.start, end: reference.end });
          }
        }
        // Retain evidence-only fragments for Common/has/highlight presence, but
        // ordinary word searches need no bucket for an unrelated fragment.
        if ((hasClauses || hasCitations) && !hits.length && !citationHits.length && !saved.length && !note) continue;
        const minDepth = commonDepth ? commonDepth[fragment.authority] : Infinity;
        const effectiveIntervals = intervals || [{ start: 0, end: fragment.text.length }];
        for(let depth=fragment.path.length;depth>=Math.min(minDepth,fragment.path.length);depth--) {
        const occurrenceKey=depth===fragment.path.length ? fragment.deepestOccurrenceKey || (depth?fragment.occurrenceKeys[depth-1]:fragment.rootOccurrenceKey) : depth?fragment.occurrenceKeys[depth-1]:fragment.rootOccurrenceKey;
        const bucketId=depth===fragment.path.length && fragment.deepestBucketId ? `${branch.kind}:${fragment.deepestBucketId}` : `${branch.kind}:${fragment.authority}\u0000${fragment.recordId}\u0000${occurrenceKey}`;
        let bucket = buckets.get(bucketId);
        if (!bucket) {
          const descriptor=depth===fragment.path.length && settings.commonDepths[fragment.authority]===Infinity ? occurrence.bucketFor(fragment,settings) : descriptorFor(fragment,atDepth(fragment.authority,depth===fragment.path.length?Infinity:depth));
          bucket = { ...descriptor, items: [], clauses: singleClauseOnly ? null : new Set(), singleMatched: false, citations: hasCitations ? new Set() : null, highlighted: false, note: false };
          buckets.set(bucketId, bucket);
        }
        bucket.highlighted ||= saved.length > 0;
        bucket.note ||= note;
        if (singleClauseOnly) { if (hits.length) bucket.singleMatched = true; }
        else for (const hit of hits) for (const clause of hit.clauses) bucket.clauses.add(clause);
        if (bucket.citations && citations) for (const groupIndex of citations) bucket.citations.add(groupIndex);
        bucket.items.push({ fragment, saved, hits, citationHits, intervals: effectiveIntervals });
        }
      }
      let bucketIndex = 0;
      const qualified=new Map();
      for (const bucket of compiled.clauses.length>1 && Object.values(settings.commonDepths).some(depth=>depth!==Infinity) ? [...buckets.values()].sort((a,b)=>b.path.length-a.path.length || a.firstSourceOrder-b.firstSourceOrder) : buckets.values()) {
        if ((bucketIndex++ & 255) === 0) { cancelled(options); yield bucketIndex; }
        const matchedClauses = bucket.clauses ? bucket.clauses.size : (bucket.singleMatched ? 1 : 0);
        const matchedCitations = bucket.citations ? bucket.citations.size : 0;
        if (matchedClauses < compiled.clauses.length || matchedCitations < (plan.citationScopes || []).length) continue;
        if (branch.highlightMode && !bucket.highlighted) continue;
        const recordKey=`${bucket.authority}:${bucket.recordId}`;
        if(compiled.clauses.length>1 && settings.commonDepths[bucket.authority]!==Infinity && (qualified.get(recordKey) || []).some(path=>prefix(path,bucket.path)))continue;
        if (!(ast.has || []).every(clause => clause.kinds.some(kind => kind === "notes" ? bucket.note : bucket.highlighted))) continue;
        if(!qualified.has(recordKey))qualified.set(recordKey,[]);qualified.get(recordKey).push(bucket.path);
        const needsWitnesses = compiled.clauses.length > 1 || (compiled.clauses.length && citationScopes.length);
        const evidence = needsWitnesses ? bucket.items.flatMap(item => (item.hits || []).map(hit => ({ fragment: item.fragment, saved: item.saved, hit }))) : [];
        const bare = !citationScopes.length && !compiled.clauses.length && branch.highlightMode !== "exact";
        for (const item of bare ? bucket.items.slice(0, 1) : bucket.items) {
          const hits = citationScopes.length ? [...new Map(item.citationHits.map(hit => [`${hit.start}:${hit.end}`, hit])).values()]
            : compiled.clauses.length ? item.hits
            : branch.highlightMode === "exact" ? item.intervals.map(range => ({ ...range, match: false }))
            : [{ start: 0, end: Math.min(200, item.fragment.text.length), match: false }];
          if (!hits.length) continue;
          const orderedHits = compiled.atoms.length === 1 && !citationScopes.length ? hits : [...hits].sort((a, b) => a.start - b.start);
          const group = { ...item, atoms:compiled.atoms,grouped:compiled.clauses.length>1, hits: orderedHits, bucket, evidence, settings, resultKind: branch.kind, highlightMode: branch.highlightMode };
          if (!mergeBranches) { selectedGroups.push(group); continue; }
          for (const hit of group.hits) {
            const identity = sourceHit(item.fragment, hit, mappings);
            const key = `${item.fragment.id}:${identity.start}:${identity.end}`;
            if (!selectedRows.has(key)) selectedRows.set(key, { ...group, hits: [hit] });
          }
        }
      }
    }
    // Keep matching positions grouped by fragment. Large result sets need counts
    // and hierarchy totals now; individual UI rows are allocated only on demand.
    const rawGroups = mergeBranches ? [...selectedRows.values()] : selectedGroups;
    let alreadySorted = !mergeBranches;
      if (alreadySorted) {
      for (let i = 1; i < rawGroups.length; i += 1) {
        if (rawGroups[i].fragment.sourceOrder < rawGroups[i - 1].fragment.sourceOrder ||
            (rawGroups[i].fragment.sourceOrder === rawGroups[i - 1].fragment.sourceOrder &&
             rawGroups[i].hits && rawGroups[i - 1].hits &&
             sourceHit(rawGroups[i].fragment, rawGroups[i].hits[0], mappings).start < sourceHit(rawGroups[i - 1].fragment, rawGroups[i - 1].hits[0], mappings).start)) {
          alreadySorted = false;
          break;
        }
      }
    }
    const all = alreadySorted ? rawGroups : rawGroups.sort((a, b) => a.fragment.sourceOrder - b.fragment.sourceOrder || sourceHit(a.fragment, (a.hits ||= indexedMatches(a.fragment, a.compiled))[0], mappings).start - sourceHit(b.fragment, (b.hits ||= indexedMatches(b.fragment, b.compiled))[0], mappings).start);
    return materializedResult(projection, all, getHighlights, mappings, scanned);
  }
  function withoutContainedMatches(fragment, hits, mappings) {
    const textHits=hits.filter(hit=>Number.isInteger(hit.atomIndex));
    if(textHits.length<2 || new Set(textHits.map(hit=>hit.atomIndex)).size<2)return hits;
    // Compare existing spans. For mixed coordinates, count normalized text up
    // to each phrase end in one forward pass instead of mapping every character.
    const mixed=textHits.some(hit=>hit.normalized)&&textHits.some(hit=>!hit.normalized);
    const rawHits=mixed ? textHits.filter(hit=>!hit.normalized) : [];
    const normalizedSpans=new Map();
    const stableBoundaries=mixed && rawHits.every(hit=>{
      const edges=fragment.text.slice(hit.start,hit.end).match(/^[\s\S]|[\s\S]$/gu);
      return edges?.length && edges.every(edge=>/^[\p{L}\p{N}]+$/u.test(edge.normalize("NFKD").toLowerCase().replace(/\p{M}+/gu,"")));
    });
    if(stableBoundaries) {
      let previousEnd=0, normalizedEnd=0;
      for(const hit of rawHits.sort((a,b)=>a.end-b.end)) {
        // The sentinel preserves a separator after the preceding letter; trim
        // would otherwise discard it when normalizing the next piece alone.
        normalizedEnd+=normalize((previousEnd ? "x" : "")+fragment.text.slice(previousEnd,hit.end)).length-(previousEnd ? 1 : 0);
        normalizedSpans.set(hit,{start:normalizedEnd-normalize(fragment.text.slice(hit.start,hit.end)).length,end:normalizedEnd});
        previousEnd=hit.end;
      }
    }
    const ordered=textHits.map(hit=>({hit,span:stableBoundaries ? normalizedSpans.get(hit) || hit : mixed ? sourceHit(fragment,hit,mappings) : hit})).sort((a,b)=>a.span.start-b.span.start || b.span.end-a.span.end);
    const hidden=new Set();
    let covering=null;
    for(const {hit,span} of ordered) {
      if(covering && span.end<=covering.end && (span.start>covering.start || span.end<covering.end))hidden.add(hit);
      if(!covering || span.end>covering.end)covering=span;
    }
    return hidden.size ? hits.filter(hit=>!hidden.has(hit)) : hits;
  }
  function materializedResult(projection, all, getHighlights, mappings, stats) {
    const sectionMap = new Map(), hierarchy = new Map(), groupMap = new Map();
    let totalOccurrences = 0;
    let lastBranch = null, pendingBranchCount = 0;
    const flushBranch = () => {
      if (!lastBranch || !pendingBranchCount) return;
      for (let b = 0; b < lastBranch.length; b += 1) {
        const hierarchyId = lastBranch[b];
        let entry = hierarchy.get(hierarchyId);
        if (!entry) {
          const node = projection.hierarchyById.get(hierarchyId);
          if (!node) continue;
          entry = { ...node, totalOccurrences: 0 };
          hierarchy.set(hierarchyId, entry);
        }
        entry.totalOccurrences += pendingBranchCount;
      }
      pendingBranchCount = 0;
    };
    let lastSecRecordId = "", lastSecLeafId = "", lastSecAuth = "", lastSection = null;
    let lastBucketObj = null, lastGroupObj = null;
    for (let idx = 0; idx < all.length; idx += 1) {
      const item = all[idx];
      // Keep complete evidence for boolean qualification; suppress only the
      // displayed occurrences, before computing counts and lazy page offsets.
      if(item.settings.suppressContainedMatches!==false && item.atoms?.length>1)item.hits=withoutContainedMatches(item.fragment,item.hits,mappings);
      const count = item.hits ? item.hits.length : item.hitCount;
      totalOccurrences += count;
      const fragment = item.fragment, branch = item.bucket.hierarchyIds || fragment.hierarchyIds;
      const leafId = branch[branch.length - 1];
      let section;
      if (lastSection && fragment.recordId === lastSecRecordId && leafId === lastSecLeafId && fragment.authority === lastSecAuth) {
        section = lastSection;
      } else {
        const id = `${fragment.authority}:${fragment.recordId}:${leafId}`;
        section = sectionMap.get(id);
        if (!section) {
          section = { id, authority: fragment.authority, recordId: fragment.recordId, recordKind: fragment.recordKind, hierarchyId: leafId, hierarchyIds: branch, citation: item.bucket.sectionCitation, heading: fragment.heading, firstSourceOrder: fragment.sourceOrder, totalOccurrences: 0, entries: [] };
          sectionMap.set(id, section);
        }
        lastSecRecordId = fragment.recordId;
        lastSecLeafId = leafId;
        lastSecAuth = fragment.authority;
        lastSection = section;
      }
      let group;
      if (item.bucket === lastBucketObj) {
        group = lastGroupObj;
      } else {
        group = groupMap.get(item.bucket.id);
        if (!group) {
          group = { id: item.bucket.id, path: item.bucket.path, citation: item.bucket.citation, readerCommand: item.bucket.citation, recordId: fragment.recordId, authority: fragment.authority, totalOccurrences: 0, count: 0, firstSourceOrder: fragment.sourceOrder };
          groupMap.set(group.id, group);
          (section.groups ||= []).push(group);
        }
        lastBucketObj = item.bucket;
        lastGroupObj = group;
      }
      group.totalOccurrences+=count;group.count+=count;
      section.entries.push(item); section.totalOccurrences += count;
      if (branch === lastBranch) {
        pendingBranchCount += count;
      } else {
        flushBranch();
        lastBranch = branch;
        pendingBranchCount = count;
      }
    }
    flushBranch();
    const sections = [...sectionMap.values()];
    return {
      buckets:[...groupMap.values()], options:all[0]?.settings || {}, sections: sections.map(({ entries, ...section }) => ({...section,bucketIds:section.groups?.map(group=>group.id) || [],totalGroups:section.groups?.length || 0})), hierarchy: [...hierarchy.values()], totalOccurrences, totalGroups:groupMap.size, grouped:all.some(item=>item.grouped), stats,
      materializeOccurrences({ sectionId, groupId, start = 0, limit = 80, contextCharacters = 90 } = {}) {
        const highlights = getHighlights();
        const source = groupId ? all.filter(item=>item.bucket.id===groupId) : sectionId ? sectionMap.get(sectionId)?.entries || [] : all;
        const total = groupId ? groupMap.get(groupId)?.totalOccurrences || 0 : sectionId ? sectionMap.get(sectionId)?.totalOccurrences || 0 : totalOccurrences;
        const page = [];
        let offset = 0;
        for (const group of source) {
          const groupCount = group.hits ? group.hits.length : group.hitCount;
          const end = offset + groupCount;
          if (end > start) {
            const groupHits = group.hits || (group.hits = indexedMatches(group.fragment, group.compiled));
            for (const hit of groupHits.slice(Math.max(0, start - offset), Math.max(0, Math.min(groupHits.length, start + limit - offset)))) page.push({ ...group, hit });
          }
          offset = end;
          if (offset >= start + limit) break;
        }
        const rows = page.map(item => {
          const { fragment, bucket, settings } = item, hit = sourceHit(fragment, item.hit, mappings);
          if (item.highlightMode === "exact") hit.clip = mergeIntervals(item.saved).find(range => range.start <= hit.start && range.end >= hit.end);
          const snippet = hit.selectedText ? { start: hit.start, end: hit.end, matchStart: hit.start, matchEnd: hit.end, parts: [{ text: hit.selectedText, match: true, highlightColor: item.saved[0]?.color }] } : makeSnippet(fragment, hit, highlights.get(fragment.id) || [], contextCharacters);
          const evidence = item.grouped ? [] : item.evidence.filter(e => e.fragment.id !== fragment.id || e.hit.start !== item.hit.start || e.hit.end !== item.hit.end).sort((a,b)=>Math.abs(a.fragment.sourceOrder-fragment.sourceOrder)-Math.abs(b.fragment.sourceOrder-fragment.sourceOrder) || Math.abs(a.hit.start-hit.start)-Math.abs(b.hit.start-hit.start));
          // One witness for each distinct condition, with its actual source location.
          const witnesses = [], covered = new Set(hit.clauses || []);
          for (const e of evidence) {
            if (!(e.hit.clauses || []).some(clause => !covered.has(clause))) continue;
            (e.hit.clauses || []).forEach(clause => covered.add(clause));
            if (item.highlightMode === "exact") e.hit.clip = mergeIntervals(e.saved).find(range => range.start <= e.hit.start && range.end >= e.hit.end);
            witnesses.push(e);
          }
          const target = { ...fragment.source };
          return {
            id: `${fragment.id}:${hit.start}:${hit.end}`, authority: fragment.authority, recordId: fragment.recordId, recordKind: fragment.recordKind,
            grouped:!!item.grouped,groupId:bucket.id,groupCitation:bucket.citation,groupReaderCommand:bucket.citation,commonCitation:bucket.citation,commonPath:bucket.path,commonReaderCommand:bucket.citation,
            citation: occurrence.citationForFragment(fragment, fragment.path, settings), readerCommand: occurrence.readerCommandForFragment(fragment, settings),
            atom:item.atoms?.[hit.atomIndex],path: fragment.path, kind: fragment.kind, contentKind: fragment.contentKind, annotationHeading: fragment.annotationHeading,
            occurrenceKey: bucket.occurrenceKey, target, snippet,
            snippets: [snippet, ...witnesses.map(e => makeSnippet(e.fragment, sourceHit(e.fragment, e.hit, mappings), highlights.get(e.fragment.id) || [], Math.max(20, contextCharacters / 2)))],
            evidence: witnesses.map(e => ({ atom:item.atoms?.[e.hit.atomIndex],citation: occurrence.citationForFragment(e.fragment,e.fragment.path,settings), readerCommand:occurrence.readerCommandForFragment(e.fragment,settings), path: e.fragment.path, target: e.fragment.source }))
          };
        });
        stats.materializedOccurrences=(stats.materializedOccurrences || 0)+rows.length;
        return { rows, total, start, returned: rows.length };
      }
    };
  }
  function search(projection, ast, options = {}) {
    const iterator = evaluate(projection, ast, options); let step;
    do { step = iterator.next(); } while (!step.done);
    return step.value;
  }
  async function searchAsync(projection, ast, options = {}) {
    const iterator = evaluate(projection, ast, options); let step, slice = Date.now();
    do {
      step = iterator.next();
      if (!step.done && Date.now() - slice > (options.sliceMs || 8)) { await (typeof setTimeout === "function" ? new Promise(resolve => setTimeout(resolve, 0)) : Promise.resolve()); cancelled(options); slice = Date.now(); }
    } while (!step.done);
    return step.value;
  }
  occurrence.registerQueryEvaluator({search,searchAsync});
  return Object.freeze({ search, searchAsync, evaluateExpression, matchAtom, scopeMatches, scopePaths, intersectScopePaths, referenceMatches, resolveHighlights, previewText });
});
