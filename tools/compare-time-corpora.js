"use strict";

const TIME_FIELDS = Object.freeze({
  times: "text",
  continuationTimes: "continuation",
  headingTimes: "heading",
  preambleTimes: "preamble",
  xTimes: "x",
  captionTimes: "caption"
});

const DERIVED_ROOT_KEYS = new Set([
  "timeMentionMetadata",
  "timeMentionPacking",
  "legalReferenceMetadata",
  "legalReferenceEvidence",
  "legalReferencePacking",
  "embeddedReferenceAudit",
  "historicalReferenceTargets"
]);
const CONFIGURATION_KEYS = ["timeMentionResolutions"];

const isTimeArray = (key, value) => Object.hasOwn(TIME_FIELDS, key) && Array.isArray(value);
const isIgnoredAuxArray = (key, value) => /references$/i.test(key) && Array.isArray(value);
const pointer = parts => "/" + parts.map(part => String(part).replace(/~/g, "~0").replace(/\//g, "~1")).join("/");
const location = parts => "corpus" + parts.map(part =>
  typeof part === "number" ? `[${part}]` : /^[A-Za-z_$][\w$]*$/.test(part) ? `.${part}` : `[${JSON.stringify(part)}]`
).join("");

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  }
  return value;
}

function mentionIdentity(mention, includeRule = false) {
  const record = {
    start: mention.start,
    end: mention.end,
    text: mention.text,
    targetKey: mention.targetKey
  };
  if (includeRule) {
    record.ruleId = mention.ruleId || "";
    record.resolutionId = mention.resolutionId || "";
  }
  return JSON.stringify(record);
}

function sourceOnly(value) {
  if (Array.isArray(value)) return value.map(sourceOnly);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key, child]) => !isTimeArray(key, child) && !isIgnoredAuxArray(key, child) && key !== "_lr" && key !== "_tm")
      .map(([key, child]) => [key, sourceOnly(child)])
  );
}

function contextMetadata(value) {
  return Object.fromEntries(
    Object.entries(value || {}).filter(([key, child]) =>
      !isTimeArray(key, child) &&
      !isIgnoredAuxArray(key, child) &&
      key !== "_lr" &&
      key !== "_tm" &&
      (!child || typeof child !== "object" || ["source", "historical", "hierarchy", "breadcrumb", "runInPaths"].includes(key))
    )
  );
}

function collect(corpus) {
  const fields = new Map();
  const strings = new Map();
  function visit(value, parts = [], ancestors = [], sourceId = "") {
    if (typeof value === "string") {
      strings.set(pointer(parts), value);
      return;
    }
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      value.forEach((child, index) =>
        visit(child, [...parts, index], [...ancestors, { pointer: pointer(parts), array: value, index }], sourceId)
      );
      return;
    }
    sourceId = value.id || sourceId;
    for (const [key, child] of Object.entries(value)) {
      if (key === "_lr" || key === "_tm" || isIgnoredAuxArray(key, child)) continue;
      if (isTimeArray(key, child)) {
        const field = TIME_FIELDS[key];
        fields.set(pointer([...parts, key]), {
          sourceId,
          sourcePath: location(parts),
          ownerPointer: pointer(parts),
          fieldPointer: pointer([...parts, field]),
          timeArrayPointer: pointer([...parts, key]),
          timeProperty: key,
          field,
          text: typeof value[field] === "string" ? value[field] : null,
          mentions: child,
          owner: value,
          ancestors
        });
      } else if (!(parts.length === 0 && (DERIVED_ROOT_KEYS.has(key) || CONFIGURATION_KEYS.includes(key)))) {
        visit(child, [...parts, key], [...ancestors, { pointer: pointer(parts), value }], sourceId);
      }
    }
  }
  visit(corpus);
  return { fields, strings };
}

function difference(before, after) {
  const remaining = after.map((mention, index) => ({ mention, index, used: false }));
  const unmatchedBefore = [];
  const ruleOnly = [];
  const exactBuckets = new Map();
  for (const entry of remaining) {
    const key = mentionIdentity(entry.mention, true);
    if (!exactBuckets.has(key)) exactBuckets.set(key, []);
    exactBuckets.get(key).push(entry);
  }
  for (const mention of before) {
    const entry = exactBuckets.get(mentionIdentity(mention, true))?.shift();
    if (entry) entry.used = true;
    else unmatchedBefore.push(mention);
  }
  const semanticBuckets = new Map();
  for (const entry of remaining.filter(item => !item.used)) {
    const key = mentionIdentity(entry.mention, false);
    if (!semanticBuckets.has(key)) semanticBuckets.set(key, []);
    semanticBuckets.get(key).push(entry);
  }
  const removed = [];
  for (const mention of unmatchedBefore) {
    const entry = semanticBuckets.get(mentionIdentity(mention, false))?.shift();
    if (entry) {
      entry.used = true;
      ruleOnly.push({ before: mention, after: entry.mention });
    } else {
      removed.push(mention);
    }
  }
  return {
    removed,
    added: remaining.filter(item => !item.used).map(item => item.mention),
    ruleOnly
  };
}

function compareTimeCorpora(before, after) {
  const old = collect(before);
  const now = collect(after);
  const rows = [];
  const ruleOnlyChanges = [];
  const sourceChanges = [];
  const fieldContexts = new Map();

  for (const key of new Set([...old.strings.keys(), ...now.strings.keys()])) {
    if (old.strings.get(key) !== now.strings.get(key)) {
      sourceChanges.push({ pointer: key, before: old.strings.get(key) ?? null, after: now.strings.get(key) ?? null });
    }
  }

  for (const key of new Set([...old.fields.keys(), ...now.fields.keys()])) {
    const a = old.fields.get(key);
    const b = now.fields.get(key);
    const f = b || a;
    const delta = difference(a?.mentions || [], b?.mentions || []);
    const common = {
      sourceId: f.sourceId,
      sourcePath: f.sourcePath,
      field: f.field,
      fieldPointer: f.fieldPointer,
      timeArrayPointer: key,
      timeProperty: f.timeProperty
    };
    ruleOnlyChanges.push(...delta.ruleOnly.map(change => ({ ...common, ...change })));
    if (!delta.removed.length && !delta.added.length) continue;

    fieldContexts.set(key, {
      ...common,
      completeSource: f.text,
      beforeSource: a?.text ?? null,
      afterSource: b?.text ?? null,
      beforeFieldMentions: a?.mentions || [],
      afterFieldMentions: b?.mentions || [],
      ownerContext: sourceOnly(f.owner),
      ancestorContext: f.ancestors.filter(anc => anc.value).map(anc => ({ pointer: anc.pointer, ...contextMetadata(anc.value) })),
      siblingContext: f.ancestors
        .filter(anc => anc.array)
        .flatMap(anc =>
          [-1, 1]
            .filter(offset => anc.array[anc.index + offset])
            .map(offset => ({
              relation: offset < 0 ? "preceding" : "following",
              pointer: `${anc.pointer}/${anc.index + offset}`,
              source: sourceOnly(anc.array[anc.index + offset])
            }))
        )
    });

    const changed = [
      ...delta.removed.map(mention => ({ side: "before", mention })),
      ...delta.added.map(mention => ({ side: "after", mention }))
    ];
    const spanned = changed
      .filter(entry => Number.isInteger(entry.mention.start) && Number.isInteger(entry.mention.end) && entry.mention.end > entry.mention.start)
      .sort((x, y) => x.mention.start - y.mention.start || x.mention.end - y.mention.end);
    const groups = [];
    while (spanned.length) {
      const entries = [spanned.shift()];
      let end = entries[0].mention.end;
      while (spanned.length && spanned[0].mention.start < end) {
        const entry = spanned.shift();
        entries.push(entry);
        end = Math.max(end, entry.mention.end);
      }
      groups.push({ entries, start: entries[0].mention.start, end });
    }
    for (const group of groups) {
      rows.push({
        id: `delta-${String(rows.length + 1).padStart(5, "0")}`,
        ...common,
        start: group.start,
        end: group.end,
        context: f.text ? f.text.slice(Math.max(0, group.start - 260), Math.min(f.text.length, group.end + 260)) : null,
        before: group.entries.filter(entry => entry.side === "before").map(entry => entry.mention),
        after: group.entries.filter(entry => entry.side === "after").map(entry => entry.mention)
      });
    }
  }

  const total = inv => [...inv.fields.values()].reduce((sum, field) => sum + field.mentions.length, 0);
  const configurationChanges = CONFIGURATION_KEYS
    .filter(key => JSON.stringify(canonical(before[key])) !== JSON.stringify(canonical(after[key])))
    .map(key => ({ key, before: before[key] ?? null, after: after[key] ?? null }));

  return {
    rows,
    ruleOnlyChanges,
    sourceChanges,
    configurationChanges,
    fieldContexts,
    summary: {
      before: total(old),
      after: total(now),
      sourceStringFieldsBefore: old.strings.size,
      sourceStringFieldsAfter: now.strings.size,
      sourceChanges: sourceChanges.length,
      configurationChanges: configurationChanges.length,
      changes: rows.length,
      changedFields: fieldContexts.size,
      ruleIdOnlyChanges: ruleOnlyChanges.length,
      removed: rows.reduce((n, row) => n + row.before.length, 0),
      added: rows.reduce((n, row) => n + row.after.length, 0)
    }
  };
}

module.exports = { compareTimeCorpora, mentionIdentity };
