"use strict";

const timeEngine = require("../src/INASearch-Time");

const PROPERTY_CODES = timeEngine.PACKED_PROPERTY_CODES;
const CODE_PROPERTIES = Object.fromEntries(Object.entries(PROPERTY_CODES).map(([prop, code]) => [code, prop]));
const PROPERTY_FIELDS = {
  times: "text",
  continuationTimes: "continuation",
  headingTimes: "heading",
  preambleTimes: "preamble",
  xTimes: "x",
  captionTimes: "caption"
};

function visit(value, callback) {
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) { value.forEach(item => visit(item, callback)); return; }
  callback(value);
  Object.values(value).forEach(child => visit(child, callback));
}

function packTimeMentions(corpus) {
  let sources = 0;
  let mentions = 0;
  const targets = [];
  const targetIndexes = new Map();
  const targetIndex = key => {
    if (!targetIndexes.has(key)) {
      targetIndexes.set(key, targets.length);
      targets.push(key);
    }
    return targetIndexes.get(key);
  };

  visit(corpus, source => {
    const packed = {};
    for (const [property, code] of Object.entries(PROPERTY_CODES)) {
      if (!Array.isArray(source[property]) || !source[property].length) continue;
      let previousEnd = 0;
      packed[code] = source[property].map(item => {
        const delta = item.start - previousEnd;
        const length = item.end - item.start;
        previousEnd = item.end;
        const key = item.targetKey || timeEngine.formatTargetKey(item.target);
        return `${delta},${length},${targetIndex(key)}`;
      }).join(";");
      mentions += source[property].length;
      delete source[property];
    }
    if (Object.keys(packed).length) {
      source._tm = packed;
      sources += 1;
    }
  });

  corpus.timeMentionPacking = {
    schemaVersion: 1,
    sources,
    mentions,
    targets
  };
  return corpus;
}

function unpackTimeMentions(corpus) {
  const targets = corpus?.timeMentionPacking?.targets || [];
  visit(corpus, source => {
    if (!source._tm) return;
    for (const [code, encoded] of Object.entries(source._tm)) {
      const property = CODE_PROPERTIES[code];
      if (!property) continue;
      const field = PROPERTY_FIELDS[property];
      const text = String(source[field] || "");
      const rows = typeof encoded === "string"
        ? encoded.split(";").filter(Boolean).map(row => row.split(",").map(Number))
        : encoded;
      let previousEnd = 0;
      source[property] = rows.map(row => {
        const start = previousEnd + Number(row[0] || 0);
        const end = start + Number(row[1] || 0);
        previousEnd = end;
        const targetKey = targets[row[2]] || "";
        return {
          start,
          end,
          text: text.slice(start, end),
          targetKey,
          target: timeEngine.parseTargetKey(targetKey)
        };
      });
    }
    delete source._tm;
  });
  return corpus;
}

module.exports = {
  PROPERTY_CODES,
  CODE_PROPERTIES,
  PROPERTY_FIELDS,
  packTimeMentions,
  unpackTimeMentions
};
