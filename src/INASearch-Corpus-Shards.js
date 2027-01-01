/* Record content is decoded on demand; heading and navigation records keep their identities. */
(() => {
  "use strict";

  const FORMAT = "record-shards-v1";
  const AUXILIARY_FIELDS = ["legalReferenceEvidence", "legalReferenceAudit"];

  function clone(value) {
    return typeof structuredClone === "function" ? structuredClone(value) : JSON.parse(JSON.stringify(value));
  }

  function recordsForKind(corpus, kind) {
    if (kind === "usc") return [...(corpus?.title8?.sections || []), ...(corpus?.referencedUsc?.titles || []).flatMap(title => title.sections || [])];
    if (kind === "cfr") return corpus?.cfr?.sections || [];
    if (kind === "appendix") return corpus?.cfr?.appendices || [];
    if (kind === "corpus") return [corpus];
    throw new Error("The corpus content chunk has an unknown record kind.");
  }

  function chunkEntries(corpus, chunk) {
    if (!Array.isArray(chunk?.records)) throw new Error("The corpus content chunk has no records.");
    return chunk.records.map(entry => {
      if (!Array.isArray(entry) || entry.length !== 3) throw new Error("The corpus content chunk has an invalid record.");
      const [kind, index, fields] = entry;
      const record = recordsForKind(corpus, kind)[index];
      if (!Number.isInteger(index) || index < 0 || !record || !fields || typeof fields !== "object" || Array.isArray(fields)) {
        throw new Error("The corpus content chunk has an invalid record index or fields.");
      }
      if (kind === "corpus" && (!Object.keys(fields).length || Object.entries(fields).some(([key, value]) =>
        !AUXILIARY_FIELDS.includes(key) || !value || typeof value !== "object" || Array.isArray(value)))) {
        throw new Error("The corpus content chunk has invalid auxiliary record fields.");
      }
      return { kind, record, fields };
    });
  }

  function partitionCorpus(packed, maxChars, serialized) {
    if (!Number.isFinite(maxChars) || maxChars <= 0) throw new Error("The corpus chunk size must be positive.");
    // Copy only the containers whose properties are removed below. The runtime
    // writer serializes every borrowed value synchronously before returning.
    const metadata = { ...packed };
    const copySections = group => ({ ...group, ...(Array.isArray(group.sections) ? { sections: group.sections.map(record => ({ ...record })) } : {}) });
    if (packed.title8) metadata.title8 = copySections(packed.title8);
    if (packed.referencedUsc) metadata.referencedUsc = { ...packed.referencedUsc,
      ...(Array.isArray(packed.referencedUsc.titles) ? { titles: packed.referencedUsc.titles.map(copySections) } : {}) };
    if (packed.cfr) metadata.cfr = { ...copySections(packed.cfr),
      ...(Array.isArray(packed.cfr.appendices) ? { appendices: packed.cfr.appendices.map(record => ({ ...record })) } : {}) };
    const chunks = [];
    const mapping = { v: 1, usc: [], cfr: [], appendix: [] };
    const fieldNames = {
      usc: ["body", "notes", "sourceCredit", "preamble", "footnotes", "runInPaths", "_lr", "_tm", "source", "sourceCreditSource", "_s", "_c"],
      cfr: ["blocks", "authority", "source", "notes", "_lr", "_tm"],
      appendix: ["blocks", "authority", "source", "notes", "_lr", "_tm"]
    };
    let current = null;
    let currentChars = 0;
    let entries = [];
    const finishChunk = () => {
      if (serialized && current) chunks.push(`{"id":${current.id},"records":[${entries.join(",")}]}`);
    };
    for (const kind of ["usc", "cfr", "appendix"]) {
      recordsForKind(metadata, kind).forEach((record, index) => {
        const fields = {};
        for (const key of fieldNames[kind]) {
          if (!Object.hasOwn(record, key)) continue;
          fields[key] = record[key];
          delete record[key];
        }
        if (Object.keys(fields).length === 0) {
          mapping[kind].push(null);
          return;
        }
        const entry = [kind, index, fields];
        const entryJson = JSON.stringify(entry), entryChars = entryJson.length;
        if (!current || current.records.length && currentChars + entryChars + 1 > maxChars) {
          finishChunk();
          current = { id: chunks.length, records: [] };
          if (!serialized) chunks.push(current);
          entries = [];
          currentChars = JSON.stringify(current).length;
        }
        // Only the count is needed on the serialized path; retain no borrowed
        // body objects once their JSON has been captured.
        current.records.push(serialized ? null : entry);
        if (serialized) entries.push(entryJson);
        currentChars += entryChars + (current.records.length > 1 ? 1 : 0);
        mapping[kind].push(current.id);
      });
    }
    finishChunk();
    const auxiliary = {};
    for (const key of AUXILIARY_FIELDS) {
      if (!Object.hasOwn(metadata, key)) continue;
      auxiliary[key] = metadata[key];
      delete metadata[key];
    }
    if (Object.keys(auxiliary).length) {
      const chunk = { id: chunks.length, records: [["corpus", 0, auxiliary]] };
      chunks.push(serialized ? JSON.stringify(chunk) : chunk);
      mapping.corpus = [chunk.id];
    }
    metadata._shards = mapping;
    return { metadata, chunks };
  }

  function partitionPackedCorpus(packed, maxChars = 1e6) {
    return partitionCorpus(clone(packed), maxChars, false);
  }

  function serializePackedCorpus(corpus, maxChars = 1e6) {
    const runtimeJson = JSON.stringify(corpus);
    const { metadata, chunks } = partitionCorpus(corpus, maxChars, true);
    return { runtimeJson, metadataJson: JSON.stringify(metadata), chunkJson: chunks };
  }

  function mergePackedChunk(metadata, chunk) {
    for (const { record, fields } of chunkEntries(metadata, chunk)) Object.assign(record, fields);
    return metadata;
  }

  function hydrateChunk(corpus, chunk, packing, consume = false) {
    if (!packing || packing.v !== 1) throw new Error("The corpus content chunk requires its shared packing dictionary.");
    const decoder = globalThis.INASearchCorpusPacking;
    if (!decoder?.hydratePackedCorpus) throw new Error("The corpus content chunk decoder is unavailable.");
    const entries = chunkEntries(corpus, chunk);
    const wrapper = {
      _pack: packing,
      sources: { title8: { capturedAt: corpus?.sources?.title8?.capturedAt || "" } },
      title8: { sections: [] },
      referencedUsc: { titles: [] },
      cfr: { parts: [], sections: [], appendices: [] }
    };
    // The ordinary decoder reconstructs source citations and CFR URLs using this small context.
    // It only visits chunk content; the existing metadata and shared dictionary are never decoded again.
    const partIds = new Set(entries.filter(entry => entry.kind === "cfr" || entry.kind === "appendix").map(({ kind, record }) =>
      kind === "appendix" ? record.partId : `${record.title}:${String(record.section).split(".")[0]}`));
    wrapper.cfr.parts = (corpus?.cfr?.parts || []).filter(part => partIds.has(part.id || `${part.title}:${part.part}`))
      .map(part => ({ title: part.title, part: part.part, url: part.url }));
    const hydrated = entries.map(({ kind, record, fields }) => {
      const content = consume ? fields : clone(fields);
      let target;
      if (kind === "usc") {
        target = { title: record.title || 8, section: record.section, url: record.url, ...content };
        if (Number(target.title) === 8) wrapper.title8.sections.push(target);
        else {
          let title = wrapper.referencedUsc.titles.find(item => item.number === Number(target.title));
          if (!title) { title = { number: Number(target.title), sections: [] }; wrapper.referencedUsc.titles.push(title); }
          title.sections.push(target);
        }
      } else if (kind === "cfr") {
        target = { title: record.title, section: record.section, _u: record.url || record._u, ...content };
        wrapper.cfr.sections.push(target);
      } else if (kind === "corpus") {
        target = content;
        (wrapper.auxiliary ||= []).push(target);
      } else {
        target = { id: record.id, title: record.title, partId: record.partId, ...content };
        wrapper.cfr.appendices.push(target);
      }
      return target;
    });
    decoder.hydratePackedCorpus(wrapper);
    entries.forEach(({ record, fields }, index) => {
      const target = hydrated[index];
      for (const key of Object.keys(fields)) {
        const expandedKey = key === "_s" ? "source" : key === "_c" ? "sourceCreditSource" : key;
        if (Object.hasOwn(target, expandedKey)) record[expandedKey] = target[expandedKey];
      }
    });
    return corpus;
  }

  const HOT_CORPUS_MAX_BYTES = 160 * 1024 * 1024;

  function defineHidden(target, prop, value) {
    if (!target || typeof target !== "object") return;
    Object.defineProperty(target, prop, { value, configurable: true, enumerable: false, writable: true });
  }

  function attachShardMetadata(hydratedShard) {
    if (!hydratedShard || typeof hydratedShard !== "object") return hydratedShard;
    const lrPack = hydratedShard.legalReferencePacking || null;
    const tmPack = hydratedShard.timeMentionPacking || null;
    const tier = hydratedShard.tier === "extended" ? "extended" : "core";
    const shardId = String(hydratedShard.shardId || "");

    const walk = node => {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) { node.forEach(walk); return; }
      if (node._lr && lrPack) defineHidden(node, "_lrPack", lrPack);
      if (node._tm && tmPack) defineHidden(node, "_tmPack", tmPack);
      for (const child of Object.values(node)) walk(child);
    };
    walk(hydratedShard);

    const tagRecord = record => {
      if (!record || typeof record !== "object") return;
      defineHidden(record, "_tier", tier);
      if (shardId) defineHidden(record, "_shardId", shardId);
      if (lrPack) defineHidden(record, "_lrPack", lrPack);
      if (tmPack) defineHidden(record, "_tmPack", tmPack);
    };
    for (const sec of hydratedShard.title8?.sections || []) tagRecord(sec);
    for (const t of hydratedShard.referencedUsc?.titles || []) {
      for (const sec of t.sections || []) tagRecord(sec);
    }
    for (const p of hydratedShard.cfr?.parts || []) tagRecord(p);
    for (const sec of hydratedShard.cfr?.sections || []) tagRecord(sec);
    for (const app of hydratedShard.cfr?.appendices || []) tagRecord(app);
    return hydratedShard;
  }

  function recordSelectionKey(kind, record, fallbackTitle = 8) {
    if (kind === "usc") return `u:${String(record.title || fallbackTitle).toLowerCase()}:${record.section}`;
    if (kind === "cfr") return `c:${record.title}:${record.section}`;
    if (kind === "appendix") return `a:${record.id}`;
    return "";
  }

  function stubRecord(kind, record, shardId) {
    const stub = kind === "usc"
      ? {
          id: record.id,
          ...(record.title !== undefined ? { title: record.title } : {}),
          section: record.section,
          heading: record.heading || "",
          status: record.status || "current",
          ...(record.statusReason ? { statusReason: record.statusReason } : {}),
          ...(record.breadcrumb ? { breadcrumb: record.breadcrumb } : {}),
          ...(record.historical ? { historical: record.historical } : {}),
          ...(record.transferTargets ? { transferTargets: record.transferTargets } : {}),
          url: record.url || "",
          body: []
        }
      : kind === "cfr"
        ? {
            id: record.id,
            title: record.title,
            section: record.section,
            partId: record.partId,
            heading: record.heading || "",
            ...(record.hierarchy ? { hierarchy: record.hierarchy } : {}),
            url: record.url || "",
            blocks: []
          }
        : {
            id: record.id,
            title: record.title,
            partId: record.partId,
            label: record.label || "",
            heading: record.heading || "",
            ...(record.hierarchy ? { hierarchy: record.hierarchy } : {}),
            url: record.url || "",
            blocks: []
          };
    defineHidden(stub, "_tier", record._tier || "core");
    defineHidden(stub, "_shardId", shardId);
    defineHidden(stub, "_deferredShardId", shardId);
    return stub;
  }

  function mergeShardIntoCorpus(corpus, rawShard, options = {}) {
    const decoder = globalThis.INASearchCorpusPacking;
    const hydrated = rawShard?._pack && decoder?.hydratePackedCorpus ? decoder.hydratePackedCorpus(clone(rawShard)) : rawShard;
    attachShardMetadata(hydrated);
    const shardId = String(options.shardId || hydrated.shardId || "");
    const selectedKeys = options.selectedKeys instanceof Set ? options.selectedKeys : null;
    const deferHeavy = options.deferHeavy === true && Boolean(shardId);

    for (const sec of hydrated.title8?.sections || []) {
      if (selectedKeys && !selectedKeys.has(recordSelectionKey("usc", sec, 8))) continue;
      corpus.title8.sections.push(deferHeavy ? stubRecord("usc", sec, shardId) : sec);
    }

    if (Array.isArray(hydrated.referencedUsc?.titles)) {
      let titleByNum = corpus._refTitleMap;
      if (!titleByNum) {
        titleByNum = new Map((corpus.referencedUsc.titles || []).map(t => [Number(t.number), t]));
        defineHidden(corpus, "_refTitleMap", titleByNum);
      }
      for (const srcTitle of hydrated.referencedUsc.titles) {
        const num = Number(srcTitle.number);
        const kept = [];
        for (const sec of srcTitle.sections || []) {
          if (selectedKeys && !selectedKeys.has(recordSelectionKey("usc", sec, num))) continue;
          kept.push(deferHeavy ? stubRecord("usc", sec, shardId) : sec);
        }
        if (!kept.length) continue;
        let destTitle = titleByNum.get(num);
        if (!destTitle) {
          destTitle = { number: num, name: srcTitle.name || `Title ${num}`, sections: [] };
          corpus.referencedUsc.titles.push(destTitle);
          titleByNum.set(num, destTitle);
        }
        destTitle.sections.push(...kept);
      }
    }

    if (hydrated.cfr) {
      let partById = corpus._cfrPartMap;
      if (!partById) {
        partById = new Map((corpus.cfr.parts || []).map(p => [p.id, p]));
        defineHidden(corpus, "_cfrPartMap", partById);
      }
      const keptSecs = [];
      for (const sec of hydrated.cfr.sections || []) {
        if (selectedKeys && !selectedKeys.has(recordSelectionKey("cfr", sec))) continue;
        keptSecs.push(deferHeavy ? stubRecord("cfr", sec, shardId) : sec);
      }
      const keptApps = [];
      for (const app of hydrated.cfr.appendices || []) {
        if (selectedKeys && !selectedKeys.has(recordSelectionKey("appendix", app))) continue;
        keptApps.push(deferHeavy ? stubRecord("appendix", app, shardId) : app);
      }
      const activePartIds = new Set([...keptSecs.map(s => s.partId), ...keptApps.map(a => a.partId)]);
      for (const srcPart of hydrated.cfr.parts || []) {
        const pid = srcPart.id || `${srcPart.title}:${srcPart.part}`;
        if (selectedKeys && !activePartIds.has(pid)) continue;
        let destPart = partById.get(pid);
        if (!destPart) {
          destPart = { ...srcPart, id: pid, sectionIds: [], appendixIds: [] };
          defineHidden(destPart, "_tier", srcPart._tier || hydrated.tier || "core");
          defineHidden(destPart, "_shardId", shardId);
          if (srcPart._lrPack) defineHidden(destPart, "_lrPack", srcPart._lrPack);
          corpus.cfr.parts.push(destPart);
          partById.set(pid, destPart);
        }
      }
      for (const sec of keptSecs) {
        corpus.cfr.sections.push(sec);
        const p = partById.get(sec.partId);
        if (p && !p.sectionIds.includes(sec.id)) p.sectionIds.push(sec.id);
      }
      for (const app of keptApps) {
        corpus.cfr.appendices.push(app);
        const p = partById.get(app.partId);
        if (p && !p.appendixIds.includes(app.id)) p.appendixIds.push(app.id);
      }
    }
    return corpus;
  }

  function finalizeModularCorpus(corpus) {
    if (Array.isArray(corpus?.referencedUsc?.titles)) {
      corpus.referencedUsc.titles.sort((a, b) => Number(a.number) - Number(b.number));
    }
    if (Array.isArray(corpus?.cfr?.parts)) {
      corpus.cfr.parts.sort((a, b) => Number(a.title) - Number(b.title) || String(a.part).localeCompare(String(b.part), undefined, { numeric: true }));
    }
    defineHidden(corpus, "_modular", true);
    defineHidden(corpus, "_hasShardTimePacking", true);
    return corpus;
  }

  function hydrateDeferredShardIntoCorpus(corpus, rawShard, shardId) {
    const decoder = globalThis.INASearchCorpusPacking;
    const hydrated = rawShard?._pack && decoder?.hydratePackedCorpus ? decoder.hydratePackedCorpus(clone(rawShard)) : rawShard;
    attachShardMetadata(hydrated);
    const uscByKey = new Map();
    for (const sec of hydrated.title8?.sections || []) uscByKey.set(`8:${sec.section}`, sec);
    for (const t of hydrated.referencedUsc?.titles || []) {
      for (const sec of t.sections || []) uscByKey.set(`${t.number}:${sec.section}`, sec);
    }
    const cfrById = new Map((hydrated.cfr?.sections || []).map(s => [s.id, s]));
    const appById = new Map((hydrated.cfr?.appendices || []).map(a => [a.id, a]));

    const fillRecord = (stub, full) => {
      if (!stub || !full) return;
      Object.assign(stub, full);
      delete stub._deferredShardId;
      defineHidden(stub, "_tier", full._tier || hydrated.tier || "core");
      defineHidden(stub, "_shardId", shardId);
      if (full._lrPack) defineHidden(stub, "_lrPack", full._lrPack);
      if (full._tmPack) defineHidden(stub, "_tmPack", full._tmPack);
    };

    for (const sec of corpus.title8?.sections || []) {
      if (sec._deferredShardId === shardId) fillRecord(sec, uscByKey.get(`8:${sec.section}`));
    }
    for (const t of corpus.referencedUsc?.titles || []) {
      for (const sec of t.sections || []) {
        if (sec._deferredShardId === shardId) fillRecord(sec, uscByKey.get(`${t.number}:${sec.section}`));
      }
    }
    for (const sec of corpus.cfr?.sections || []) {
      if (sec._deferredShardId === shardId) fillRecord(sec, cfrById.get(sec.id));
    }
    for (const app of corpus.cfr?.appendices || []) {
      if (app._deferredShardId === shardId) fillRecord(app, appById.get(app.id));
    }
    return corpus;
  }

  function evictDeferredShardFromCorpus(corpus, shardId) {
    const stripUsc = sec => {
      for (const k of ["body", "notes", "sourceCredit", "preamble", "footnotes", "runInPaths", "references", "preambleReferences", "headingReferences", "sourceCreditReferences", "_lr", "_tm"]) delete sec[k];
      sec.body = [];
      defineHidden(sec, "_deferredShardId", shardId);
    };
    const stripCfr = rec => {
      for (const k of ["blocks", "notes", "headingReferences", "_lr", "_tm"]) delete rec[k];
      rec.blocks = [];
      defineHidden(rec, "_deferredShardId", shardId);
    };
    for (const sec of corpus.title8?.sections || []) if (sec._shardId === shardId && !sec._deferredShardId) stripUsc(sec);
    for (const t of corpus.referencedUsc?.titles || []) {
      for (const sec of t.sections || []) if (sec._shardId === shardId && !sec._deferredShardId) stripUsc(sec);
    }
    for (const sec of corpus.cfr?.sections || []) if (sec._shardId === shardId && !sec._deferredShardId) stripCfr(sec);
    for (const app of corpus.cfr?.appendices || []) if (app._shardId === shardId && !app._deferredShardId) stripCfr(app);
  }

  // The browser partitions runtime JSON when writing its independently readable cache.
  const sharedModularApi = {
    HOT_CORPUS_MAX_BYTES,
    attachShardMetadata,
    recordSelectionKey,
    mergeShardIntoCorpus,
    finalizeModularCorpus,
    hydrateDeferredShardIntoCorpus,
    evictDeferredShardFromCorpus
  };
  const api = Object.freeze(typeof INASEARCH_BROWSER !== "undefined" && INASEARCH_BROWSER
    ? { FORMAT, serializePackedCorpus, mergePackedChunk, ...sharedModularApi }
    : { FORMAT, partitionPackedCorpus, serializePackedCorpus, mergePackedChunk, hydrateChunk, ...sharedModularApi });
  globalThis.INASearchCorpusShards = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})();
