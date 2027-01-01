/* INASearch occurrence-search worker. Embedded as inert source in the standalone file. */
(() => {
  "use strict";

  const scope = globalThis;
  const runtime = scope.INA_SEARCH_OCCURRENCE;
  const storage = scope.INASearchStorage;
  const packing = scope.INASearchCorpusPacking;
  const shardsRuntime = scope.INASearchCorpusShards;
  if (!runtime) throw new Error("The occurrence-search runtime is unavailable in the worker.");

  const HOT_FRAGMENT_LIMIT = 350000;
  const STREAM_BATCH_SHARDS = 16;

  let projection = null;
  let streamingState = null;
  let projectionPromise = null;
  let projectionCacheSavePromise = Promise.resolve();
  let identity = null;
  let initializationGeneration = 0;
  let embeddedPayloadWaiter = null;
  const sessionGenerations = new Map();
  const searchResults = new Map();

  const elapsed = started => (typeof performance !== "undefined" ? performance.now() : Date.now()) - started;
  const startedAt = () => typeof performance !== "undefined" ? performance.now() : Date.now();
  const send = value => scope.postMessage(value);
  const metric = (name, started, detail = {}) => send({ type: "metric", name, duration: elapsed(started), detail });

  function settleEmbeddedPayload(value = null, generation = initializationGeneration) {
    if (!embeddedPayloadWaiter || embeddedPayloadWaiter.generation !== generation) return;
    const waiter = embeddedPayloadWaiter;
    embeddedPayloadWaiter = null;
    waiter.resolve(value);
  }

  async function corpusFromInitialization(message) {
    // The main thread may have merged a new embedded statute release with
    // newer locally downloaded CFRs. That verified snapshot supersedes storage.
    if (message.source === "upgraded-cache" && message.runtimeCorpus) return message.runtimeCorpus;
    if (message.awaitEmbeddedPayload && !(message.embeddedPayload instanceof Blob)) {
      const supplied = await message.embeddedPayloadReady;
      if (!supplied) return null;
      message = { ...message, embeddedPayload: supplied.embeddedPayload };
      if (!(message.embeddedPayload instanceof Blob)) {
        throw new Error("The deferred embedded corpus payload is missing or invalid.");
      }
    }
    if (message.embeddedPayload instanceof Blob) {
      const parsed = JSON.parse(await message.embeddedPayload.text());
      return packing?.hydratePackedCorpus(parsed) || parsed;
    }
    const cached = await storage?.loadActiveCorpus?.({
      corpusSchemaVersion: message.identity?.corpusSchemaVersion,
      minimumVersion: message.identity?.corpusVersion
    });
    const corpus = cached?.corpus || null;
    if (message.identity?.cfrStructureRevision && corpus?.cfr?.structureRevision !== message.identity.cfrStructureRevision) return null;
    return corpus;
  }

  async function persistRuntimeCorpus(corpus, message) {
    if (!storage?.ensureActiveCorpus) return;
    try {
      if (message.source === "upgraded-cache" && storage.activateCorpus) {
        await storage.activateCorpus(corpus, { reason: "embedded-statute-upgrade" });
        send({ type: "baseline-cached", corpusVersion: corpus?.corpusVersion || "" });
        return;
      }
      await storage.ensureActiveCorpus(corpus, {
        reason: message.source === "embedded" ? "automatic-embedded-baseline" : "runtime-cache-migration",
        legalReferencesPacked: message.source === "embedded" || message.legalReferencesPacked === true,
        sourceCorpusSha256: message.identity?.corpusSha256 || "",
        sourceState: message.sourceState || { authority: "embedded-release" }
      });
      send({ type: "baseline-cached", corpusVersion: corpus?.corpusVersion || "" });
    } catch (error) {
      send({ type: "cache-warning", cache: "corpus", message: error?.message || String(error) });
    }
  }

  function fragmentSelectionKey(fragment) {
    if (!fragment) return "";
    if (fragment.authority === "cfr") {
      return fragment.recordKind === "appendix" ? `a:${fragment.recordId}` : `c:${fragment.recordId}`;
    }
    return `u:${String(fragment.title || 8).toLowerCase()}:${fragment.section}`;
  }

  function buildGlobalLookupFromKeys(keysIterable, coreMeta) {
    const uscIds = new Map();
    const cfrIds = new Map();
    for (const key of keysIterable || []) {
      const str = String(key);
      if (str.startsWith("u:")) {
        const first = str.indexOf(":", 2);
        if (first < 0) continue;
        const t = str.slice(2, first);
        const sec = str.slice(first + 1);
        uscIds.set(`${t}:${sec.toLowerCase()}`, t === "8" ? `8-${sec}` : `usc:${t}:${sec}`);
      } else if (str.startsWith("c:")) {
        const first = str.indexOf(":", 2);
        if (first < 0) continue;
        const t = str.slice(2, first);
        const sec = str.slice(first + 1);
        cfrIds.set(`${t}:${sec.toLowerCase()}`, `${t}:${sec}`);
      }
    }
    const inaLabels = new Map(
      (coreMeta?.inaCrosswalk || [])
        .filter(row => !row.isNote && row.inaSection)
        .map(row => [String(row.uscSection).toLowerCase(), row.inaSection])
    );
    return { uscIds, inaLabels, cfrIds };
  }

  function combineShardProjections(parts, selectedKeysSet, corpusVersion) {
    const fragments = [];
    const hierarchyById = new Map();
    const hierarchyNodes = [];

    for (const part of parts) {
      for (const node of part.hierarchyNodes || []) {
        const existing = hierarchyById.get(node.id);
        if (!existing) {
          const clone = { ...node, order: hierarchyNodes.length, children: [...(node.children || [])] };
          hierarchyById.set(clone.id, clone);
          hierarchyNodes.push(clone);
        } else {
          if (!existing.heading && node.heading) existing.heading = node.heading;
          for (const childId of node.children || []) {
            if (!existing.children.includes(childId)) existing.children.push(childId);
          }
        }
      }
      for (const frag of part.fragments || []) {
        if (selectedKeysSet && !selectedKeysSet.has(fragmentSelectionKey(frag))) continue;
        const sourceOrder = fragments.length;
        fragments.push({
          ...frag,
          id: `${frag.authority}:${sourceOrder}`,
          sourceOrder
        });
      }
    }

    // Ensure parent -> children links across merged shards
    for (const node of hierarchyNodes) {
      if (node.parentId && hierarchyById.has(node.parentId)) {
        const parent = hierarchyById.get(node.parentId);
        if (!parent.children.includes(node.id)) parent.children.push(node.id);
      }
    }

    return {
      schemaVersion: runtime.SCHEMA_VERSION,
      corpusVersion: String(corpusVersion || ""),
      hasPrecomputedTimes: true,
      fragments,
      hierarchyNodes,
      hierarchyById,
      stats: {
        fragmentCount: fragments.length,
        hierarchyNodeCount: hierarchyNodes.length
      }
    };
  }

  async function ensureShardProjection(shardId, schemaKey, coreMeta, globalLookup, generation) {
    if (storage?.loadShardProjection) {
      const cached = await storage.loadShardProjection(shardId, schemaKey).catch(() => null);
      if (cached && Array.isArray(cached.fragments) && Array.isArray(cached.hierarchyNodes)) {
        return cached;
      }
    }
    const rawShard = await storage?.loadCorpusShard?.(shardId, { verifySha256: false });
    if (generation !== initializationGeneration || !rawShard) return null;
    const hydrated = rawShard._pack && packing?.hydratePackedCorpus ? packing.hydratePackedCorpus(rawShard) : rawShard;
    shardsRuntime?.attachShardMetadata?.(hydrated);

    const hasT8 = Boolean(hydrated.title8?.sections?.length);
    const miniCorpus = {
      schemaVersion: coreMeta?.schemaVersion || 5,
      corpusVersion: coreMeta?.corpusVersion || "",
      _hasShardTimePacking: true,
      inaHierarchy: hasT8 ? coreMeta?.inaHierarchy : { titles: [], sections: [] },
      inaCrosswalk: hasT8 ? (coreMeta?.inaCrosswalk || []) : [],
      title8: hydrated.title8 || { sections: [] },
      referencedUsc: hydrated.referencedUsc || { titles: [] },
      cfr: {
        ...(coreMeta?.cfr ? { titleNames: coreMeta.cfr.titleNames, currentThrough: coreMeta.cfr.currentThrough } : {}),
        parts: hydrated.cfr?.parts || [],
        sections: hydrated.cfr?.sections || [],
        appendices: hydrated.cfr?.appendices || []
      }
    };
    const authorities = [];
    if (hasT8) authorities.push("ina", "usc");
    else if (hydrated.referencedUsc?.titles?.length) authorities.push("usc");
    if (hydrated.cfr?.sections?.length || hydrated.cfr?.appendices?.length) authorities.push("cfr");

    const built = await runtime.buildProjectionAsync(miniCorpus, {
      authorities: authorities.length ? authorities : ["ina", "usc", "cfr"],
      referenceLookup: globalLookup,
      sliceMs: 12,
      isCancelled: () => generation !== initializationGeneration
    });
    if (generation !== initializationGeneration || !built) return null;
    const payload = {
      fragments: built.fragments,
      hierarchyNodes: built.hierarchyNodes
    };
    if (storage?.saveShardProjection) {
      void storage.saveShardProjection(shardId, schemaKey, payload).catch(() => {});
    }
    return payload;
  }

  async function initializeModular(message, generation) {
    const initStarted = startedAt();
    const selection = message.modular || await storage?.loadModularSelection?.();
    if (!selection || !Array.isArray(selection.requiredShardIds)) {
      throw new Error("Modular corpus selection is unavailable in worker storage.");
    }
    const rawCoreMeta = await storage?.loadCorpusShard?.("core-meta", { verifySha256: false });
    if (!rawCoreMeta) throw new Error("Core corpus metadata shard is missing.");
    const coreMeta = rawCoreMeta._pack && packing?.hydratePackedCorpus ? packing.hydratePackedCorpus(rawCoreMeta) : rawCoreMeta;
    const corpusVersion = String(selection.corpusVersion || coreMeta?.corpusVersion || "");
    const schemaKey = `${runtime.PERSISTED_PROJECTION_SCHEMA_VERSION}:${runtime.SEARCH_ALGORITHM_VERSION}:${corpusVersion}`;
    const selectedKeysSet = new Set(selection.selectedKeys || []);
    const globalLookup = buildGlobalLookupFromKeys(selectedKeysSet, coreMeta);
    const shardIds = selection.requiredShardIds;

    projection = null;
    streamingState = null;
    send({ type: "progress", phase: "projection-build", progress: { completed: 0, total: shardIds.length } });

    const hotParts = [];
    let totalFragments = 0;
    let switchedToStreaming = false;

    for (let i = 0; i < shardIds.length; i += 1) {
      if (generation !== initializationGeneration) return null;
      const part = await ensureShardProjection(shardIds[i], schemaKey, coreMeta, globalLookup, generation);
      if (generation !== initializationGeneration) return null;
      if (!part) continue;
      totalFragments += part.fragments.length;
      if (!switchedToStreaming && totalFragments <= HOT_FRAGMENT_LIMIT) {
        hotParts.push(part);
      } else {
        switchedToStreaming = true;
        hotParts.length = 0; // release RAM immediately when exceeding hot threshold
      }
      if ((i & 7) === 7 || i === shardIds.length - 1) {
        send({ type: "progress", phase: "projection-build", progress: { completed: i + 1, total: shardIds.length, fragments: totalFragments } });
      }
    }

    if (generation !== initializationGeneration) return null;
    if (!switchedToStreaming) {
      const merged = combineShardProjections(hotParts, selectedKeysSet, corpusVersion);
      projection = merged;
      streamingState = null;
      send({ type: "ready", source: "modular-hot", identity, fragments: merged.fragments.length });
      metric("projection-ready", initStarted, { source: "modular-hot", shards: shardIds.length, fragments: merged.fragments.length });
      return merged;
    }

    streamingState = {
      corpusVersion,
      schemaKey,
      shardIds,
      selectedKeysSet,
      coreMeta,
      globalLookup,
      totalFragments
    };
    send({ type: "ready", source: "modular-streaming", identity, fragments: totalFragments });
    metric("projection-ready", initStarted, { source: "modular-streaming", shards: shardIds.length, fragments: totalFragments });
    return streamingState;
  }

  async function runStreamingSearch(stateObj, query, options, isCancelled) {
    const { shardIds, schemaKey, coreMeta, globalLookup, selectedKeysSet, corpusVersion } = stateObj;
    const mergedSections = [];
    const mergedHierarchyMap = new Map();
    const batchResults = [];
    let totalOccurrences = 0;
    let totalGroups = 0;
    let grouped = false;

    for (let startIdx = 0; startIdx < shardIds.length; startIdx += STREAM_BATCH_SHARDS) {
      if (isCancelled()) {
        const err = new Error("The occurrence search was cancelled.");
        err.name = "AbortError";
        throw err;
      }
      const sliceIds = shardIds.slice(startIdx, startIdx + STREAM_BATCH_SHARDS);
      const batchParts = [];
      for (const sid of sliceIds) {
        const part = await ensureShardProjection(sid, schemaKey, coreMeta, globalLookup, initializationGeneration);
        if (part) batchParts.push(part);
      }
      if (!batchParts.length) continue;
      const batchProj = combineShardProjections(batchParts, selectedKeysSet, corpusVersion);
      const res = await scope.INA_SEARCH_QUERY.searchAsync(batchProj, query, { ...options, isCancelled });
      if (res.totalOccurrences > 0) {
        totalOccurrences += Number(res.totalOccurrences) || 0;
        totalGroups += Number(res.totalGroups) || 0;
        if (res.grouped) grouped = true;
        mergedSections.push(...(res.sections || []));
        for (const hNode of res.hierarchy || []) {
          const prev = mergedHierarchyMap.get(hNode.id);
          if (!prev) mergedHierarchyMap.set(hNode.id, { ...hNode });
          else prev.totalOccurrences = (Number(prev.totalOccurrences) || 0) + (Number(hNode.totalOccurrences) || 0);
        }
        batchResults.push({
          totalOccurrences: Number(res.totalOccurrences) || 0,
          sectionIds: new Set((res.sections || []).map(s => s.id)),
          groupIds: new Set((res.buckets || []).map(b => b.id)),
          result: res
        });
      }
    }

    return {
      sections: mergedSections,
      hierarchy: [...mergedHierarchyMap.values()],
      totalOccurrences,
      totalGroups,
      grouped,
      stats: { streamingBatches: Math.ceil(shardIds.length / STREAM_BATCH_SHARDS) },
      materializeOccurrences(matOpts = {}) {
        const reqStart = Math.max(0, Number(matOpts.start) || 0);
        const reqLimit = Math.max(0, Number(matOpts.limit ?? 80) || 80);
        if (matOpts.sectionId) {
          const owner = batchResults.find(b => b.sectionIds.has(matOpts.sectionId));
          return owner ? owner.result.materializeOccurrences(matOpts) : { rows: [], total: 0, start: reqStart, returned: 0 };
        }
        if (matOpts.groupId) {
          const owner = batchResults.find(b => b.groupIds.has(matOpts.groupId));
          return owner ? owner.result.materializeOccurrences(matOpts) : { rows: [], total: 0, start: reqStart, returned: 0 };
        }
        const rows = [];
        let cursor = 0;
        for (const b of batchResults) {
          if (rows.length >= reqLimit) break;
          if (cursor + b.totalOccurrences <= reqStart) {
            cursor += b.totalOccurrences;
            continue;
          }
          const localStart = Math.max(0, reqStart - cursor);
          const needed = reqLimit - rows.length;
          const sub = b.result.materializeOccurrences({ ...matOpts, start: localStart, limit: needed });
          rows.push(...(sub.rows || []));
          cursor += b.totalOccurrences;
        }
        return { rows, total: totalOccurrences, start: reqStart, returned: rows.length };
      }
    };
  }

  async function initialize(message, generation) {
    const initStarted = startedAt();
    const nextIdentity = runtime.projectionIdentity(null, message.identity || {});
    identity = nextIdentity;
    projection = null;
    streamingState = null;
    searchResults.clear();
    sessionGenerations.clear();
    if (message.source === "modular-shards") {
      return initializeModular(message, generation);
    }
    send({ type: "progress", phase: "projection-cache" });
    if (storage?.loadSearchIndex) {
      const restoreStarted = startedAt();
      try {
        const record = await storage.loadSearchIndex(nextIdentity);
        if (generation !== initializationGeneration) return null;
        if (record) {
          const restored = runtime.restorePersistedProjection(record, nextIdentity);
          if (generation !== initializationGeneration) return null;
          projection = restored;
          metric("projection-cache-hit", restoreStarted, { fragments: restored.fragments.length });
          send({ type: "ready", source: "indexeddb", identity: nextIdentity, fragments: restored.fragments.length });
          metric("projection-ready", initStarted, { source: "indexeddb" });
          settleEmbeddedPayload(null, generation);
          // A valid search index does not imply that the upgraded reader data
          // has been saved. Otherwise every refresh repeats the corpus upgrade.
          if (message.source === "upgraded-cache" || message.corpusCacheNeedsUpgrade || !message.awaitEmbeddedPayload && message.source === "embedded" && message.embeddedPayload instanceof Blob) void corpusFromInitialization(message).then(corpus => generation === initializationGeneration ? persistRuntimeCorpus(corpus, message) : null).catch(error => send({ type: "cache-warning", cache: "corpus", message: error?.message || String(error) }));
          return restored;
        }
        metric("projection-cache-miss", restoreStarted);
      } catch (error) {
        send({ type: "cache-warning", cache: "search-index", message: error?.message || String(error) });
      }
    }
    send({ type: "progress", phase: "projection-build" });
    const corpusStarted = startedAt();
    const corpus = await corpusFromInitialization(message);
    if (generation !== initializationGeneration) return null;
    if (!corpus) throw new Error("No corpus is available to build the legal-text search projection.");
    metric("worker-corpus-ready", corpusStarted, { source: message.source || "indexeddb" });
    const buildStarted = startedAt();
    const built = await runtime.buildProjectionAsync(corpus, {
      sliceMs: 12,
      isCancelled: () => generation !== initializationGeneration,
      onProgress: progress => send({ type: "progress", phase: "projection-build", progress })
    });
    if (generation !== initializationGeneration) return null;
    projection = built;
    metric("projection-built", buildStarted, { fragments: built.fragments.length });
    send({ type: "ready", source: "built", identity: nextIdentity, fragments: built.fragments.length });
    metric("projection-ready", initStarted, { source: "built" });
    void persistRuntimeCorpus(corpus, message);
    if (storage?.saveSearchIndex) {
      // Pending searches can use the completed projection while its cache saves.
      // Serialize writes so a slow older save cannot replace a newer corpus.
      projectionCacheSavePromise = projectionCacheSavePromise.then(async () => {
        if (generation !== initializationGeneration) return;
        const saveStarted = startedAt();
        try {
          await storage.saveSearchIndex(runtime.toPersistedProjection(built, nextIdentity));
          if (generation !== initializationGeneration) return;
          metric("projection-cache-saved", saveStarted, { fragments: built.fragments.length });
        } catch (error) {
          if (generation !== initializationGeneration) return;
          send({ type: "cache-warning", cache: "search-index", message: error?.message || String(error) });
        }
      });
    }
    return built;
  }

  function searchResultDto(result, requestId) {
    return {
      requestId,
      sections: result.sections || [],
      hierarchy: result.hierarchy || [],
      totalOccurrences: Number(result.totalOccurrences || 0),
      totalGroups: Number(result.totalGroups || 0),
      grouped: Boolean(result.grouped),
      stats: result.stats || null,
    };
  }

  async function runSearch(message) {
    const sessionId = String(message.sessionId || "default");
    const generation = Number(message.generation) || 0;
    sessionGenerations.set(sessionId, generation);
    let activeProjection = projection;
    if (!activeProjection && !streamingState) {
      await projectionPromise;
      activeProjection = projection;
    }
    if (!activeProjection && !streamingState) throw new Error("The legal-text search projection is unavailable.");
    const options = { ...(message.options || {}) };
    options.sliceMs = 12;
    options.generation = generation;
    options.isCancelled = () => sessionGenerations.get(sessionId) !== generation;
    const searchStarted = startedAt();
    const result = streamingState
      ? await runStreamingSearch(streamingState, message.query, options, options.isCancelled)
      : await scope.INA_SEARCH_QUERY.searchAsync(activeProjection, message.query, options);
    if (sessionGenerations.get(sessionId) !== generation) return;
    const requestId = String(message.requestId);
    searchResults.set(requestId, result);
    while (searchResults.size > 12) searchResults.delete(searchResults.keys().next().value);
    metric("search-complete", searchStarted, { requestId, generation, totalOccurrences: result.totalOccurrences });
    send({ type: "search-result", sessionId, generation, result: searchResultDto(result, requestId) });
  }

  function materialize(message) {
    const result = searchResults.get(String(message.requestId));
    if (!result) throw new Error("The requested search result is no longer available.");
    const page = result.materializeOccurrences(message.options || {});
    send({ type: "page-result", pageId: String(message.pageId), requestId: String(message.requestId), page });
  }

  scope.addEventListener("message", event => {
    const message = event.data || {};
    if (message.type === "init" || message.type === "corpus-change") {
      // A replacement initialization must release a superseded payload wait.
      settleEmbeddedPayload();
      const generation = ++initializationGeneration;
      let initializationMessage = message;
      if (message.awaitEmbeddedPayload && !(message.embeddedPayload instanceof Blob)) {
        const embeddedPayloadReady = new Promise(resolve => {
          embeddedPayloadWaiter = { generation, identityKey: runtime.projectionIdentity(null, message.identity || {}).key, resolve };
        });
        initializationMessage = { ...message, embeddedPayloadReady };
      }
      const previous = projectionPromise;
      projection = null;
      searchResults.clear();
      sessionGenerations.clear();
      const pending = Promise.resolve(previous).catch(() => null).then(() => {
        if (generation !== initializationGeneration) return null;
        return initialize(initializationMessage, generation);
      }).catch(error => {
        if (generation !== initializationGeneration || error?.name === "AbortError") return null;
        if (projectionPromise === pending) projectionPromise = null;
        send({ type: "fatal", phase: "initialize", message: error?.message || String(error) });
        return null;
      });
      projectionPromise = pending;
      return;
    }
    if (message.type === "embedded-corpus-payload") {
      if (!embeddedPayloadWaiter || embeddedPayloadWaiter.generation !== initializationGeneration) return;
      if (message.identity && runtime.projectionIdentity(null, message.identity).key !== embeddedPayloadWaiter.identityKey) return;
      settleEmbeddedPayload(message);
      return;
    }
    if (message.type === "search") {
      void runSearch(message).catch(error => {
        if (error?.name !== "AbortError") send({ type: "search-error", sessionId: String(message.sessionId || "default"), generation: Number(message.generation) || 0, message: error?.message || String(error) });
      });
      return;
    }
    if (message.type === "cancel") {
      const sessionId = String(message.sessionId || "default");
      sessionGenerations.set(sessionId, Math.max(Number(message.generation) || 0, (sessionGenerations.get(sessionId) || 0) + 1));
      return;
    }
    if (message.type === "materialize") {
      try { materialize(message); }
      catch (error) { send({ type: "page-error", pageId: String(message.pageId), message: error?.message || String(error) }); }
      return;
    }
    if (message.type === "dispose-result") searchResults.delete(String(message.requestId));
  });
})();
