/*
 * Shared, dependency-free time-period and fixed-date extraction, query parsing,
 * and canonical two-axis equivalency matching for INASearch.
 *
 * Runs at build time (Node), during optional live eCFR updates, in the search
 * worker, and on personal user notes without DOM dependencies.
 */
(function (root, factory) {
  "use strict";
  const nodeCrypto = typeof module === "object" && module.exports ? require("crypto") : null;
  const sha256Hex = nodeCrypto
    ? value => nodeCrypto.createHash("sha256").update(String(value || ""), "utf8").digest("hex")
    : null;
  const api = factory(sha256Hex);
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.INA_SEARCH_TIME = api;
})(typeof globalThis !== "undefined" ? globalThis : typeof window !== "undefined" ? window : this, function (sha256Hex) {
  "use strict";

  const DETECTOR_VERSION = "time-v1";
  const EPSILON = 1e-6;

  // Canonical unit codes:
  // Fixed-day axis: min, hr, d, wk
  // Calendar-month axis: mo, qtr, yr
  const UNIT_ALIASES = Object.freeze({
    minute: "min", minutes: "min", min: "min", mins: "min",
    hour: "hr", hours: "hr", hr: "hr", hrs: "hr", h: "hr",
    day: "d", days: "d", workday: "d", workdays: "d", d: "d",
    week: "wk", weeks: "wk", workweek: "wk", workweeks: "wk", wk: "wk", wks: "wk", w: "wk",
    month: "mo", months: "mo", mo: "mo", mos: "mo",
    quarter: "qtr", quarters: "qtr", qtr: "qtr", qtrs: "qtr",
    year: "yr", years: "yr", yr: "yr", yrs: "yr", y: "yr"
  });

  // Strict corpus prose unit words (no single-letter abbreviations in legal prose).
  const PROSE_UNITS = Object.freeze({
    minute: "min", minutes: "min",
    hour: "hr", hours: "hr",
    day: "d", days: "d", workday: "d", workdays: "d",
    week: "wk", weeks: "wk", workweek: "wk", workweeks: "wk",
    month: "mo", months: "mo",
    quarter: "qtr", quarters: "qtr",
    year: "yr", years: "yr"
  });

  const FIXED_DAY_MINUTES = Object.freeze({
    min: 1,
    hr: 60,
    d: 1440,
    wk: 10080
  });

  const CALENDAR_MONTHS = Object.freeze({
    mo: 1,
    qtr: 3,
    yr: 12
  });

  const SMALL_NUMBERS = Object.freeze({
    zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9,
    ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16,
    seventeen: 17, eighteen: 18, nineteen: 19
  });

  const TENS_NUMBERS = Object.freeze({
    twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90
  });

  const ORDINAL_NUMBERS = Object.freeze({
    second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6, seventh: 7, eighth: 8, ninth: 9,
    tenth: 10, eleventh: 11, twelfth: 12, thirteenth: 13, fourteenth: 14, fifteenth: 15,
    sixteenth: 16, seventeenth: 17, eighteenth: 18, nineteenth: 19, twentieth: 20,
    thirtieth: 30, fortieth: 40, fiftieth: 50, sixtieth: 60, seventieth: 70, eightieth: 80, ninetieth: 90
  });

  const UNICODE_FRACTIONS = Object.freeze({
    "\u00bc": 0.25,
    "\u00bd": 0.5,
    "\u00be": 0.75,
    "\u2153": 1 / 3,
    "\u2154": 2 / 3
  });

  const MONTHS = Object.freeze({
    january: 1, jan: 1,
    february: 2, feb: 2,
    march: 3, mar: 3,
    april: 4, apr: 4,
    may: 5,
    june: 6, jun: 6,
    july: 7, jul: 7,
    august: 8, aug: 8,
    september: 9, sept: 9, sep: 9,
    october: 10, oct: 10,
    november: 11, nov: 11,
    december: 12, dec: 12
  });

  const FULL_MONTH_NAMES = new Set([
    "january", "february", "march", "april", "may", "june",
    "july", "august", "september", "october", "november", "december"
  ]);

  // Modifiers permitted between a number and a time unit in legal prose.
  const DURATION_MODIFIERS = new Set([
    "calendar", "business", "consecutive", "working", "work", "continuous",
    "additional", "more", "full", "full-time", "complete", "entire", "total", "separate", "successive",
    "non-consecutive", "nonconsecutive", "qualifying", "fiscal", "academic",
    "school", "taxable", "program", "plan", "training", "cost", "reporting", "rate",
    "payment", "payable", "award",
    "previous", "preceding", "prior", "subsequent", "following", "next",
    "immediately", "immediate", "most", "recent", "uninterrupted", "aggregate", "cumulative",
    "straight", "regular"
  ]);

  // Modifiers that turn "hours" or "days" into an academic/labor unit of account rather than elapsed time.
  const EXCLUDED_UNIT_MODIFIERS = new Set([
    "semester", "credit", "clock", "quarter-hour", "classroom", "contact", "academic-credit", "man"
  ]);

  function cleanNumber(value) {
    const rounded = Math.round(value * 1e6) / 1e6;
    return Object.is(rounded, -0) ? 0 : rounded;
  }

  function parseSpelledWords(words) {
    if (!words.length) return null;
    let total = 0;
    let current = 0;
    let consumed = 0;
    let sawNumber = false;
    for (let index = 0; index < words.length; index += 1) {
      const raw = words[index].toLowerCase();
      if (raw === "and") {
        if (!sawNumber || index + 1 >= words.length) break;
        const next = words[index + 1].toLowerCase();
        if (next === "one-half" || next === "a-half" || (next === "one" || next === "a") && words[index + 2]?.toLowerCase() === "half") {
          const step = next.includes("-") ? 2 : 3;
          current += 0.5;
          consumed = index + step;
          index += step - 1;
          break;
        }
        if (!(next in SMALL_NUMBERS) && !(next in TENS_NUMBERS) && !(next in ORDINAL_NUMBERS) && !next.includes("-")) break;
        continue;
      }
      if (raw === "one-half" || raw === "a-half" || (!sawNumber && raw === "half")) {
        current += 0.5;
        sawNumber = true;
        consumed = index + 1;
        break;
      }
      if ((raw === "one" || raw === "a") && words[index + 1]?.toLowerCase() === "half") {
        current += 0.5;
        sawNumber = true;
        consumed = index + 2;
        break;
      }
      if (raw.includes("-")) {
        const parts = raw.split("-");
        if (parts.length === 2 && parts[0] in TENS_NUMBERS && parts[1] in SMALL_NUMBERS && SMALL_NUMBERS[parts[1]] > 0 && SMALL_NUMBERS[parts[1]] < 10) {
          current += TENS_NUMBERS[parts[0]] + SMALL_NUMBERS[parts[1]];
          sawNumber = true;
          consumed = index + 1;
          continue;
        }
        const tailOrdinal = parts[1] === "first" ? 1 : (parts[1] in ORDINAL_NUMBERS && ORDINAL_NUMBERS[parts[1]] < 10 ? ORDINAL_NUMBERS[parts[1]] : 0);
        if (parts.length === 2 && parts[0] in TENS_NUMBERS && tailOrdinal > 0) {
          return { value: total + current + TENS_NUMBERS[parts[0]] + tailOrdinal, consumed: index + 1, ordinal: true };
        }
        break;
      }
      if (raw in SMALL_NUMBERS) {
        current += SMALL_NUMBERS[raw];
        sawNumber = true;
        consumed = index + 1;
        continue;
      }
      if (raw in TENS_NUMBERS) {
        current += TENS_NUMBERS[raw];
        sawNumber = true;
        consumed = index + 1;
        continue;
      }
      if (raw === "hundred") {
        if (!sawNumber && current === 0) break;
        current = (current || 1) * 100;
        sawNumber = true;
        consumed = index + 1;
        continue;
      }
      if (raw === "thousand") {
        if (!sawNumber && current === 0) break;
        total += (current || 1) * 1000;
        current = 0;
        sawNumber = true;
        consumed = index + 1;
        continue;
      }
      if (raw in ORDINAL_NUMBERS) {
        return { value: cleanNumber(total + current + ORDINAL_NUMBERS[raw]), consumed: index + 1, ordinal: true };
      }
      break;
    }
    if (!sawNumber || !consumed) return null;
    return { value: cleanNumber(total + current), consumed, ordinal: false };
  }

  // Serialize & parse compact target strings stored in corpus.timeMentionPacking.targets.
  function formatTargetKey(target) {
    if (!target || typeof target !== "object") throw new TypeError("Invalid time target.");
    if (target.kind === "fixed") {
      const startYear = Number(target.startYear) || 0;
      const endYear = Number(target.endYear) || startYear;
      return `f|${startYear}|${endYear}`;
    }
    if (target.kind === "duration") {
      return `d|${cleanNumber(target.value)}|${target.unit}`;
    }
    if (target.kind === "compound") {
      return `c|${target.parts.map(part => `${cleanNumber(part.value)}:${part.unit}`).join("+")}`;
    }
    if (target.kind === "range") {
      const flags = (target.minInclusive !== false ? 1 : 0) | (target.maxInclusive !== false ? 2 : 0);
      return `r|${cleanNumber(target.minValue)}|${target.minUnit}|${cleanNumber(target.maxValue)}|${target.maxUnit}|${flags}`;
    }
    throw new Error(`Unsupported time target kind: ${target.kind}`);
  }

  const parsedTargetCache = new Map();
  function parseTargetKey(key) {
    if (typeof key === "object" && key !== null) return key;
    const raw = String(key || "");
    if (parsedTargetCache.has(raw)) return parsedTargetCache.get(raw);
    const parts = raw.split("|");
    let parsed = null;
    if (parts[0] === "f") {
      parsed = Object.freeze({ kind: "fixed", startYear: Number(parts[1]) || 0, endYear: Number(parts[2]) || 0 });
    } else if (parts[0] === "d") {
      parsed = Object.freeze({ kind: "duration", value: Number(parts[1]), unit: parts[2] });
    } else if (parts[0] === "c") {
      const items = (parts[1] || "").split("+").filter(Boolean).map(piece => {
        const [val, unit] = piece.split(":");
        return Object.freeze({ value: Number(val), unit });
      });
      parsed = Object.freeze({ kind: "compound", parts: Object.freeze(items) });
    } else if (parts[0] === "r") {
      const flags = Number(parts[5] ?? 3);
      parsed = Object.freeze({
        kind: "range",
        minValue: Number(parts[1]),
        minUnit: parts[2],
        maxValue: Number(parts[3]),
        maxUnit: parts[4],
        minInclusive: Boolean(flags & 1),
        maxInclusive: Boolean(flags & 2)
      });
    }
    if (!parsed) throw new Error(`Malformed packed time target: ${raw}`);
    if (parsedTargetCache.size < 4096) parsedTargetCache.set(raw, parsed);
    return parsed;
  }

  // Project a single (value, unit) or compound target onto our two canonical axes:
  // - dayMinutes: array of exact minute equivalents (1 day = 1440 min)
  // - months: array of exact month equivalents (when expressible on the month/year axis)
  function pointRepresentations(value, unit) {
    if (unit in FIXED_DAY_MINUTES) {
      const mins = value * FIXED_DAY_MINUTES[unit];
      const months = [];
      // Exact bridges from fixed-day units onto the calendar-month axis:
      // 1) 30-day nominal legal months (30d = 1mo, 60d = 2mo, 90d = 3mo, 180d = 6mo, 540d = 18mo)
      if (unit === "d" || unit === "hr" || unit === "min") {
        const days = mins / 1440;
        months.push(days / 30);
        // 365-day calendar years (365d = 12mo, 730d = 24mo) and 366d leap year = 12mo
        if (Math.abs(days % 365) < EPSILON && days >= 365) months.push((days / 365) * 12);
        else if (Math.abs(days - 366) < EPSILON) months.push(12);
      } else if (unit === "wk") {
        const days = value * 7;
        months.push(days / 30);
        // 52 weeks <-> 1 year (12 months)
        if (Math.abs(value % 52) < EPSILON && value >= 52) months.push((value / 52) * 12);
      }
      return { dayMinutes: [mins], months, nativeAxis: "day", unit, value };
    }
    if (unit in CALENDAR_MONTHS) {
      const mo = value * CALENDAR_MONTHS[unit];
      const nominalDays = mo * 30;
      const dayMinutes = [nominalDays * 1440];
      // Calendar-year bridge: every 12 months (1 year) also equals 365 days (and 366 for 1 year).
      if (unit === "yr" || (Math.abs(mo % 12) < EPSILON && mo >= 12)) {
        const years = mo / 12;
        const calMinutes = years * 365 * 1440;
        if (Math.abs(calMinutes - dayMinutes[0]) > EPSILON) dayMinutes.push(calMinutes);
        if (Math.abs(years - 1) < EPSILON) dayMinutes.push(366 * 1440);
      }
      return { dayMinutes, months: [mo], nativeAxis: "month", unit, value };
    }
    return { dayMinutes: [], months: [], nativeAxis: "unknown", unit, value };
  }

  function compoundRepresentation(parts) {
    let minDayMinutes = 0, maxDayMinutes = 0;
    let totalMonths = 0;
    for (const part of parts) {
      if (part.unit in FIXED_DAY_MINUTES) {
        const mins = part.value * FIXED_DAY_MINUTES[part.unit];
        minDayMinutes += mins;
        maxDayMinutes += mins;
        totalMonths += (mins / 1440) / 30;
      } else if (part.unit in CALENDAR_MONTHS) {
        const mo = part.value * CALENDAR_MONTHS[part.unit];
        totalMonths += mo;
        const nominal = mo * 30 * 1440;
        const cal = (part.unit === "yr" || (Math.abs(mo % 12) < EPSILON && mo >= 12)) ? (mo / 12) * 365 * 1440 : nominal;
        minDayMinutes += Math.min(nominal, cal);
        maxDayMinutes += Math.max(nominal, cal);
      }
    }
    const dayMinutes = Math.abs(maxDayMinutes - minDayMinutes) < EPSILON ? [maxDayMinutes] : [minDayMinutes, maxDayMinutes];
    // For compounds like "4 years and 1 day", calendar days (4*365 + 1 = 1461d) is the primary day total.
    return { dayMinutes: [maxDayMinutes, ...(dayMinutes.length > 1 ? [minDayMinutes] : [])], months: [totalMonths], nativeAxis: "compound" };
  }

  // Convert an endpoint (value, unit) into [lo, hi] envelope on dayMinutes and months axes for range comparisons.
  function endpointBounds(value, unit) {
    const rep = pointRepresentations(value, unit);
    const dMin = Math.min(...rep.dayMinutes);
    const dMax = Math.max(...rep.dayMinutes);
    // Primary day scalar for inequalities: calendar 365d/yr for years, 30d/mo for sub-year months, exact for day/wk/hr/min.
    const dPrimary = unit === "yr" ? value * 365 * 1440
      : unit in CALENDAR_MONTHS ? (value * CALENDAR_MONTHS[unit] >= 12 && Math.abs((value * CALENDAR_MONTHS[unit]) % 12) < EPSILON
        ? ((value * CALENDAR_MONTHS[unit]) / 12) * 365 * 1440
        : value * CALENDAR_MONTHS[unit] * 30 * 1440)
      : value * FIXED_DAY_MINUTES[unit];
    const mPrimary = unit in CALENDAR_MONTHS ? value * CALENDAR_MONTHS[unit]
      : unit === "wk" && Math.abs(value % 52) < EPSILON && value >= 52 ? (value / 52) * 12
      : (dPrimary / 1440) / 30;
    return { rep, dMin, dMax, dPrimary, mPrimary };
  }

  function pointsEqual(leftRep, rightRep, leftUnit, rightUnit, leftVal, rightVal) {
    // 1. Both native month-axis units (mo, qtr, yr): compare exact months directly (12 mo === 1 yr, 18 mo === 1.5 yr).
    if (leftRep.nativeAxis === "month" && rightRep.nativeAxis === "month") {
      return Math.abs(leftRep.months[0] - rightRep.months[0]) < EPSILON;
    }
    // 2. Both native fixed-day units (min, hr, d, wk): compare exact minutes directly (14 d === 2 wk, 24 hr === 1 d).
    if (leftRep.nativeAxis === "day" && rightRep.nativeAxis === "day") {
      return Math.abs(leftRep.dayMinutes[0] - rightRep.dayMinutes[0]) < EPSILON;
    }
    // 3. Special 52 weeks <-> 1 year (12 months) calendar equivalency (without making 364 days === 1 year).
    if ((leftUnit === "wk" && rightRep.nativeAxis === "month") || (rightUnit === "wk" && leftRep.nativeAxis === "month")) {
      const wkVal = leftUnit === "wk" ? leftVal : rightVal;
      const moVal = leftRep.nativeAxis === "month" ? leftRep.months[0] : rightRep.months[0];
      if (Math.abs(wkVal % 52) < EPSILON && wkVal >= 52 && Math.abs((wkVal / 52) * 12 - moVal) < EPSILON) return true;
    }
    // 4. Cross-axis (day <-> month or compound): check if any day-minute representation matches (60d === 2mo, 180d === 6mo, 540d === 18mo, 365d === 1yr)
    for (const ld of leftRep.dayMinutes) {
      for (const rd of rightRep.dayMinutes) {
        if (Math.abs(ld - rd) < EPSILON) return true;
      }
    }
    if (leftRep.nativeAxis === "compound" && rightRep.nativeAxis === "compound") {
      return Math.abs(leftRep.months[0] - rightRep.months[0]) < EPSILON;
    }
    return false;
  }

  function pointInInterval(pointRep, pointUnit, pointVal, loBound, hiBound) {
    // Check endpoint equality first (handles 52wk == 1yr, 60d == 2mo, 12mo == 1yr, 365d == 1yr).
    if (pointsEqual(pointRep, loBound.rep, pointUnit, loBound.rep.unit, pointVal, loBound.rep.value)) return true;
    if (pointsEqual(pointRep, hiBound.rep, pointUnit, hiBound.rep.unit, pointVal, hiBound.rep.value)) return true;
    // If both point and interval are on the month axis, compare on exact months.
    if (pointRep.nativeAxis === "month" && loBound.rep.nativeAxis === "month" && hiBound.rep.nativeAxis === "month") {
      const m = pointRep.months[0];
      return m >= loBound.mPrimary - EPSILON && m <= hiBound.mPrimary + EPSILON;
    }
    // If both point and interval are on the day axis, compare on exact minutes.
    if (pointRep.nativeAxis === "day" && loBound.rep.nativeAxis === "day" && hiBound.rep.nativeAxis === "day") {
      const d = pointRep.dayMinutes[0];
      return d >= loBound.dPrimary - EPSILON && d <= hiBound.dPrimary + EPSILON;
    }
    // Cross-axis or mixed-unit interval: test primary day range AND month range when point is month-native.
    if (pointRep.nativeAxis === "month") {
      const m = pointRep.months[0];
      if (m >= loBound.mPrimary - EPSILON && m <= hiBound.mPrimary + EPSILON) return true;
    }
    const loDay = Math.min(loBound.dPrimary, loBound.rep.nativeAxis === "month" && hiBound.rep.nativeAxis === "day" ? loBound.dMin : loBound.dPrimary);
    const hiDay = Math.max(hiBound.dPrimary, hiBound.dMax);
    return pointRep.dayMinutes.some(d => d >= loDay - EPSILON && d <= hiDay + EPSILON);
  }

  function comparePointToBound(pointRep, pointUnit, pointVal, bound, operator) {
    const equal = pointsEqual(pointRep, bound.rep, pointUnit, bound.rep.unit, pointVal, bound.rep.value);
    if (equal) return operator === "<=" || operator === ">=";
    const useMonth = pointRep.nativeAxis === "month" && bound.rep.nativeAxis === "month";
    const left = useMonth ? pointRep.months[0] : pointRep.dayMinutes[0];
    const right = useMonth ? bound.mPrimary : bound.dPrimary;
    return operator === "<" || operator === "<=" ? left < right - EPSILON : left > right + EPSILON;
  }

  function timeTargetMatches(targetOrKey, querySpec) {
    if (!querySpec) return false;
    if (Array.isArray(querySpec.alternatives)) {
      return querySpec.alternatives.some(alt => timeTargetMatches(targetOrKey, alt));
    }
    const target = parseTargetKey(targetOrKey);
    if (querySpec.kind === "fixed-any") {
      return target.kind === "fixed";
    }
    if (querySpec.kind === "fixed-years") {
      if (target.kind !== "fixed" || !target.startYear) return false;
      const endYear = target.endYear || target.startYear;
      return Math.max(querySpec.startYear, target.startYear) <= Math.min(querySpec.endYear, endYear);
    }
    if (target.kind === "fixed") return false;
    if (querySpec.kind === "any-duration") return true;

    if (querySpec.kind === "duration") {
      const qBound = endpointBounds(querySpec.value, querySpec.unit);
      if (target.kind === "duration") {
        const tRep = pointRepresentations(target.value, target.unit);
        return pointsEqual(qBound.rep, tRep, querySpec.unit, target.unit, querySpec.value, target.value);
      }
      if (target.kind === "compound") {
        const cRep = compoundRepresentation(target.parts);
        return pointsEqual(qBound.rep, cRep, querySpec.unit, "", querySpec.value, 0);
      }
      if (target.kind === "range") {
        // Corpus duration ranges match on their stated endpoints only (e.g., 1-5 years matches 1 year or 5 years, not 4 years).
        const loRep = pointRepresentations(target.minValue, target.minUnit);
        const hiRep = pointRepresentations(target.maxValue, target.maxUnit);
        return (
          pointsEqual(qBound.rep, loRep, querySpec.unit, target.minUnit, querySpec.value, target.minValue) ||
          pointsEqual(qBound.rep, hiRep, querySpec.unit, target.maxUnit, querySpec.value, target.maxValue)
        );
      }
      return false;
    }

    if (querySpec.kind === "duration-range") {
      const qLo = endpointBounds(querySpec.minValue, querySpec.minUnit);
      const qHi = endpointBounds(querySpec.maxValue, querySpec.maxUnit);
      if (target.kind === "duration") {
        const tRep = pointRepresentations(target.value, target.unit);
        return pointInInterval(tRep, target.unit, target.value, qLo, qHi);
      }
      if (target.kind === "compound") {
        const cRep = compoundRepresentation(target.parts);
        return pointInInterval(cRep, "", 0, qLo, qHi);
      }
      if (target.kind === "range") {
        // A searched duration range matches a corpus range when either stated endpoint falls within the searched range.
        const loRep = pointRepresentations(target.minValue, target.minUnit);
        const hiRep = pointRepresentations(target.maxValue, target.maxUnit);
        return (
          pointInInterval(loRep, target.minUnit, target.minValue, qLo, qHi) ||
          pointInInterval(hiRep, target.maxUnit, target.maxValue, qLo, qHi)
        );
      }
      return false;
    }

    if (querySpec.kind === "duration-cmp") {
      const qBound = endpointBounds(querySpec.value, querySpec.unit);
      const op = querySpec.operator;
      if (target.kind === "duration") {
        const tRep = pointRepresentations(target.value, target.unit);
        return comparePointToBound(tRep, target.unit, target.value, qBound, op);
      }
      if (target.kind === "compound") {
        const cRep = compoundRepresentation(target.parts);
        return comparePointToBound(cRep, "", 0, qBound, op);
      }
      if (target.kind === "range") {
        const loRep = pointRepresentations(target.minValue, target.minUnit);
        const hiRep = pointRepresentations(target.maxValue, target.maxUnit);
        return (
          comparePointToBound(loRep, target.minUnit, target.minValue, qBound, op) ||
          comparePointToBound(hiRep, target.maxUnit, target.maxValue, qBound, op)
        );
      }
    }
    return false;
  }

  // --- Query Parsing (explicit `time:...` and implicit unquoted durations) ---

  function parseQueryNumber(raw) {
    const text = String(raw || "").trim().toLowerCase();
    if (!text) return null;
    if (/^\d+(?:\.\d+)?$/.test(text)) return Number(text);
    if (/^\d+\/\d+$/.test(text)) {
      const [num, den] = text.split("/").map(Number);
      return den ? cleanNumber(num / den) : null;
    }
    const mixed = text.match(/^(\d+)\s+(\d+)\/(\d+)$/);
    if (mixed) {
      const den = Number(mixed[3]);
      return den ? cleanNumber(Number(mixed[1]) + Number(mixed[2]) / den) : null;
    }
    const uni = text.match(/^(\d+)?([\u00bc\u00bd\u00be\u2153\u2154])$/);
    if (uni) return cleanNumber((uni[1] ? Number(uni[1]) : 0) + UNICODE_FRACTIONS[uni[2]]);
    const words = text.split(/\s+/);
    const spelled = parseSpelledWords(words);
    if (spelled && spelled.consumed === words.length && !spelled.ordinal) return spelled.value;
    return null;
  }

  function normalizeQueryUnit(raw) {
    const key = String(raw || "").trim().toLowerCase().replace(/\.$/, "");
    return UNIT_ALIASES[key] || null;
  }

  function parseSingleTimeQuery(rawValue) {
    const trimmed = String(rawValue || "").trim();
    if (!trimmed) return { ok: false, status: "incomplete", message: "Enter a time period or year after time:." };
    const lower = trimmed.toLowerCase();

    if (lower === "fixed" || lower === "date" || lower === "dates") {
      return { ok: true, spec: { kind: "fixed-any", canonical: "fixed" } };
    }
    if (lower === "any" || lower === "period" || lower === "periods" || lower === "duration" || lower === "durations") {
      return { ok: true, spec: { kind: "any-duration", canonical: "any" } };
    }
    // Incomplete prefixes while user is typing `time:fix`, `time:202`, `time:10-`
    if (/^(?:f|fi|fix|fixe|a|an|d|da|dat|p|pe|per|peri|perio|du|dur|dura|durat|durati|duratio)$/i.test(lower)) {
      return { ok: false, status: "incomplete", message: "Finish the time: filter (for example time:60 days, time:fixed, or time:2026-2027)." };
    }

    // Year or year range without unit: `2026`, `2026-2027`, `2026..2027`, `2026 to 2027`
    const yearRange = trimmed.match(/^(\d{4})(?:\s*(?:[-–—]|\.\.|to)\s*(\d{4}))?$/i);
    if (yearRange) {
      const y1 = Number(yearRange[1]);
      const y2 = yearRange[2] ? Number(yearRange[2]) : y1;
      if (y1 < 1700 || y1 > 2200 || y2 < 1700 || y2 > 2200) {
        return { ok: false, status: "invalid", message: "Fixed-date year filters must use four-digit years between 1700 and 2200." };
      }
      if (y2 < y1) {
        return { ok: false, status: "invalid", message: "The ending year in a time: range cannot be earlier than the starting year." };
      }
      return { ok: true, spec: { kind: "fixed-years", startYear: y1, endYear: y2, canonical: y1 === y2 ? String(y1) : `${y1}-${y2}` } };
    }
    if (/^\d{1,3}$/.test(trimmed) || /^\d{4}\s*(?:[-–—]|\.\.|to)\s*\d{0,3}$/i.test(trimmed)) {
      return { ok: false, status: "incomplete", message: "Add a time unit (such as days, months, or years) or enter a four-digit year." };
    }

    // Comparison operator: `<=30 days`, `>= 1 year`, `< 180 days`, `> 6 months`
    const cmpMatch = trimmed.match(/^(<=|>=|<|>)\s*(.+)$/);
    if (cmpMatch) {
      const op = cmpMatch[1];
      const inner = parseSingleTimeQuery(cmpMatch[2]);
      if (!inner.ok) return inner;
      if (inner.spec.kind !== "duration") {
        return { ok: false, status: "invalid", message: `Comparison ${op} requires a single duration such as ${op}30 days.` };
      }
      return {
        ok: true,
        spec: { kind: "duration-cmp", operator: op, value: inner.spec.value, unit: inner.spec.unit, canonical: `${op}${inner.spec.value} ${inner.spec.unit}` }
      };
    }

    // Same-unit or cross-unit range:
    // e.g. `10-15 days`, `10 to 15 days`, `6 months - 2 years`, `6 months to 2 years`, `180d-1yr`, `1- to 5-year`
    const unitPattern = "(?:minutes?|mins?|hours?|hrs?|h|workdays?|days?|d|workweeks?|weeks?|wks?|w|months?|mos?|quarters?|qtrs?|years?|yrs?|y)\\.?";
    const rangeRegex = new RegExp(`^(.+?)(?:\\s*[-–—]\\s*|\\s+to\\s+)(.+?)\\s*(?:-|\\s+)?(${unitPattern})$`, "i");
    const rangeMatch = trimmed.match(rangeRegex);
    if (rangeMatch) {
      const leftRaw = rangeMatch[1].trim().replace(/-$/, "").trim();
      const rightRaw = rangeMatch[2].trim();
      const rightUnit = normalizeQueryUnit(rangeMatch[3]);
      // Left side might carry its own unit (`6 months - 2` + `years`) or share the right unit (`10` + `15` + `days`).
      let leftVal = null, leftUnit = rightUnit;
      const leftWithUnit = leftRaw.match(new RegExp(`^(.+?)\\s*(?:-|\\s+)?(${unitPattern})$`, "i"));
      if (leftWithUnit) {
        leftVal = parseQueryNumber(leftWithUnit[1]);
        leftUnit = normalizeQueryUnit(leftWithUnit[2]);
      } else {
        leftVal = parseQueryNumber(leftRaw);
      }
      const rightVal = parseQueryNumber(rightRaw);
      if (leftVal !== null && rightVal !== null && leftUnit && rightUnit && leftVal >= 0 && rightVal >= 0) {
        const loB = endpointBounds(leftVal, leftUnit);
        const hiB = endpointBounds(rightVal, rightUnit);
        if (hiB.dPrimary + EPSILON < loB.dPrimary && !(loB.rep.nativeAxis === "month" && hiB.rep.nativeAxis === "month" && hiB.mPrimary >= loB.mPrimary)) {
          return { ok: false, status: "invalid", message: "The upper bound of a time range cannot be shorter than the lower bound." };
        }
        return {
          ok: true,
          spec: {
            kind: "duration-range",
            minValue: leftVal,
            minUnit: leftUnit,
            maxValue: rightVal,
            maxUnit: rightUnit,
            canonical: leftUnit === rightUnit ? `${leftVal}-${rightVal} ${rightUnit}` : `${leftVal} ${leftUnit}-${rightVal} ${rightUnit}`
          }
        };
      }
    }

    // Single duration: `60 days`, `60d`, `30-day`, `sixty days`, `one hundred and eighty days`, `1.5 years`, `1/2 hour`
    const singleRegex = new RegExp(`^(.+?)\\s*(?:-|\\s+)?(${unitPattern})$`, "i");
    const singleMatch = trimmed.match(singleRegex);
    if (singleMatch) {
      const val = parseQueryNumber(singleMatch[1]);
      const unit = normalizeQueryUnit(singleMatch[2]);
      if (val !== null && val >= 0 && unit) {
        return { ok: true, spec: { kind: "duration", value: val, unit, canonical: `${val} ${unit}` } };
      }
    }

    // Trailing dash or `to` or partial unit -> incomplete while typing
    if (/[-–—]\s*$/.test(trimmed) || /\s+to$/i.test(trimmed) || /^\d+(?:\.\d+)?\s+[a-z]{1,6}$/i.test(trimmed) && ["da", "we", "wee", "mon", "mont", "qua", "quar", "quart", "quarte", "ye", "yea", "ho", "hou", "mi"].includes(trimmed.split(/\s+/)[1].toLowerCase())) {
      return { ok: false, status: "incomplete", message: "Finish typing the time period." };
    }

    return { ok: false, status: "invalid", message: `“${trimmed}” is not a recognized time period or year filter.` };
  }

  function parseTimeQuery(rawValue) {
    const input = String(rawValue || "").trim();
    if (!input) return { ok: false, status: "incomplete", message: "Enter a time period or year after time:." };
    const parts = input.split(",").map(item => item.trim());
    if (parts.some(part => !part)) return { ok: false, status: "incomplete", message: "Finish the time: list after the comma." };
    const specs = [];
    for (const part of parts) {
      const parsed = parseSingleTimeQuery(part);
      if (!parsed.ok) return parsed;
      specs.push(parsed.spec);
    }
    return {
      ok: true,
      spec: specs.length === 1 ? specs[0] : { kind: "or", alternatives: specs, canonical: specs.map(s => s.canonical).join(",") }
    };
  }

  // Read a single `time:` operand starting at `start` in raw command input without
  // swallowing subsequent search terms (e.g. `time:10-15 days H-2A` -> `10-15 days`).
  function readTimeOperand(input, start) {
    const source = String(input || ""), tail = source.slice(start);
    if (!tail || /^[\s,)]/.test(tail)) return { value: "", end: start, status: "incomplete" };
    const quoted = tail.match(/^"((?:\\.|[^"\\])*)"/);
    if (quoted) return { value: quoted[1].replace(/\\(.)/g, "$1"), end: start + quoted[0].length, quoted: true };
    if (tail.startsWith('"')) return { value: tail.slice(1), end: source.length, status: "incomplete", quoted: true };

    // Tokenize consecutive whitespace-separated chunks inside this segment (stopping at `,` or `)` or another `tag:`).
    const chunks = [];
    let cursor = start;
    while (cursor < source.length) {
      const ws = source.slice(cursor).match(/^\s+/);
      const tokenStart = cursor + (ws ? ws[0].length : 0);
      if (ws && !chunks.length) break;
      if (tokenStart >= source.length || /[,())]/.test(source[tokenStart])) break;
      const word = source.slice(tokenStart).match(/^[^\s,()"]+/);
      if (!word) break;
      if (chunks.length > 0 && /^(?:in|cites|is|has|common|word|time):/i.test(word[0])) break;
      if (chunks.length > 0 && /^or$/i.test(word[0])) break;
      chunks.push({ text: word[0], start: tokenStart, end: tokenStart + word[0].length });
      cursor = tokenStart + word[0].length;
      if (chunks.length >= 8) break;
    }
    if (!chunks.length) return { value: "", end: start, status: "incomplete" };

    // Find the longest prefix of `chunks` that forms a valid time query!
    for (let count = chunks.length; count >= 1; count -= 1) {
      const sliceEnd = chunks[count - 1].end;
      const candidate = source.slice(start, sliceEnd);
      const parsed = parseSingleTimeQuery(candidate);
      if (parsed.ok) return { value: candidate, end: sliceEnd, status: "complete", parsed };
    }
    // Otherwise check if a longer prefix is `incomplete` while typing (e.g. `time:10-15 da` or `time:10 to`)
    for (let count = Math.min(chunks.length, 4); count >= 1; count -= 1) {
      const sliceEnd = chunks[count - 1].end;
      const candidate = source.slice(start, sliceEnd);
      const parsed = parseSingleTimeQuery(candidate);
      if (parsed.status === "incomplete" && count === chunks.length) {
        return { value: candidate, end: sliceEnd, status: "incomplete", parsed };
      }
    }
    // Fall back to the first token so malformed `time:bogus term` only flags `bogus`.
    return { value: chunks[0].text, end: chunks[0].end, status: "invalid" };
  }

  // Recognize implicit unquoted duration expressions in `parseCommand` token streams!
  // Only fires on unquoted, unescaped word tokens that explicitly include a full time unit word
  // (never single-letter `60 d` or `1 y` without `time:`, avoiding false triggers on legal abbreviations,
  // and never bare four-digit years like `2026` or section numbers like `240`).
  const IMPLICIT_UNIT_WORDS = new Set([
    "minute", "minutes", "min", "mins",
    "hour", "hours", "hr", "hrs",
    "day", "days", "workday", "workdays",
    "week", "weeks", "workweek", "workweeks", "wk", "wks",
    "month", "months",
    "quarter", "quarters",
    "year", "years", "yr", "yrs"
  ]);

  function parseImplicitDurationPhrase(phrase) {
    const trimmed = String(phrase || "").trim();
    if (!trimmed) return null;
    const unitPattern = "(?:minutes?|mins?|hours?|hrs?|workdays?|days?|workweeks?|weeks?|wks?|months?|quarters?|years?|yrs?)";
    // 1. Range: `10-15 days`, `10 to 15 days`, `6 months to 2 years`, `6 months-2 years`, `1- to 5-year`
    const rangeRe = new RegExp(`^(.+?)(?:\\s*[-–—]\\s*|\\s+to\\s+)(.+?)(?:-|\\s+)(${unitPattern})$`, "i");
    const rMatch = trimmed.match(rangeRe);
    if (rMatch && IMPLICIT_UNIT_WORDS.has(rMatch[3].toLowerCase())) {
      const parsed = parseSingleTimeQuery(trimmed);
      if (parsed.ok && parsed.spec.kind === "duration-range") return parsed.spec;
    }
    // 2. Single duration: `60 days`, `14 days`, `two weeks`, `one hundred and eighty days`, `30-day`, `five-year`, `1.5 years`
    const singleRe = new RegExp(`^(.+?)(?:-|\\s+)(${unitPattern})$`, "i");
    const sMatch = trimmed.match(singleRe);
    if (sMatch && IMPLICIT_UNIT_WORDS.has(sMatch[2].toLowerCase())) {
      const parsed = parseSingleTimeQuery(trimmed);
      if (parsed.ok && parsed.spec.kind === "duration") return parsed.spec;
    }
    return null;
  }

  function matchImplicitTimeAt(tokens, index) {
    const first = tokens[index];
    if (!first || first.type !== "node" || first.node?.type !== "atom" || first.node.kind !== "word" || first.escaped) return null;
    // Try longest contiguous unquoted, unescaped word sequence (up to 7 tokens, e.g. `one hundred and eighty days` or `6 months to 2 years`).
    let maxEnd = index;
    while (
      maxEnd + 1 < tokens.length &&
      maxEnd - index < 6 &&
      tokens[maxEnd + 1].type === "node" &&
      tokens[maxEnd + 1].node?.type === "atom" &&
      tokens[maxEnd + 1].node.kind === "word" &&
      !tokens[maxEnd + 1].escaped
    ) {
      maxEnd += 1;
    }
    for (let end = maxEnd; end >= index; end -= 1) {
      const slice = tokens.slice(index, end + 1);
      const phrase = slice.map(tok => tok.node.value).join(" ");
      const spec = parseImplicitDurationPhrase(phrase);
      if (spec) {
        return {
          consumed: end - index + 1,
          start: slice[0].start,
          end: slice[slice.length - 1].end,
          value: phrase,
          spec
        };
      }
    }
    return null;
  }

  // --- Corpus Text Extraction Engine (`extractTimeMentions`) ---

  const MONTH_PATTERN = "(?:January|February|March|April|May|June|July|August|September|October|November|December|Jan\\.?|Feb\\.?|Mar\\.?|Apr\\.?|Jun\\.?|Jul\\.?|Aug\\.?|Sept?\\.?|Oct\\.?|Nov\\.?|Dec\\.?)";
  const FULL_MONTH_PATTERN = "(?:January|February|March|April|May|June|July|August|September|October|November|December)";

  // Build exclusion bitmask for non-operative dates/numbers: citations, Act titles, repeal brackets, form rev dates.
  function buildExclusionMask(text, context = {}) {
    const mask = new Uint8Array(text.length);
    const mark = (start, end, bit) => {
      const lo = Math.max(0, start), hi = Math.min(text.length, end);
      for (let i = lo; i < hi; i += 1) mask[i] |= bit;
    };
    if (context.isExampleBlock) mark(0, text.length, 2);
    const dateExpr = `${MONTH_PATTERN}\\s+\\d{1,2},\\s*(?:1[789]\\d{2}|20\\d{2})`;
    const anyDateExpr = `(?:${dateExpr}|\\d{1,2}(?:st|nd|rd|th)?\\s+${FULL_MONTH_PATTERN}\\s+(?:1[789]\\d{2}|20\\d{2})|${MONTH_PATTERN},?\\s+(?:1[789]\\d{2}|20\\d{2}))`;
    // Bit 1 = exclude everything (legal citations, Stat., FR, Pub. L., Form numbers, bracketed repeal credits)
    // Bit 2 = exclude fixed-date/year detection only (named Act / Treaty / Amendments / EO / Proclamation citation headers & hypothetical example dates)
    const fullExclusions = [
      /\[\s*(?:Repealed|Omitted|Transferred)\b[^\]]*\]/gi,
      new RegExp(`\\b\\d+[A-Za-z]?\\s+S[ti1l]at\\.\\s+\\d+[A-Za-z0-9–—-]*(?:\\s*\\(\\s*${dateExpr},?\\s*\\))?`, "gi"),
      new RegExp(`\\b\\d+\\s+(?:F\\.?\\s*R\\.?|Fed\\.\\s*Reg\\.)\\s+\\d[\\d–—-]*(?:,\\d{3})*(?:[;,]\\s*${dateExpr}|\\s*\\(\\s*${dateExpr},?\\s*\\))?`, "gi"),
      new RegExp(`\\(\\s*\\d+\\s+(?:F\\.?\\s*R\\.?|Fed\\.\\s*Reg\\.)\\s+\\d[\\d–—-]*(?:,\\d{3})*[;,]\\s*${dateExpr}\\s*\\)`, "gi"),
      new RegExp(`\\(\\s*Federal\\s+Register,\\s*Volume\\s+\\d+,\\s*No\\.\\s*\\d+,\\s*${dateExpr}\\s*\\)`, "gi"),
      // Public Law and pre-1957 Act bibliographic citations
      new RegExp(`\\bPub(?:lic)?\\.?\\s*L(?:aw)?\\.?\\s*\\d+\\s*[–—-]\\s*\\d+(?:\\s*\\(\\s*${dateExpr}\\s*\\)|\\s+(?:enacted|approved)\\s+${dateExpr}|,\\s*(?:(?:div\\.|title|subtit\\.|ch\\.|subch\\.|pt\\.|subpt\\.|sec\\.|§+)\\s*[^\\s,;]+,\\s*)*${dateExpr})?`, "g"),
      new RegExp(`\\b${dateExpr},\\s*(?:Pub\\.?\\s*[LR]\\.?\\s*\\d+|No\\.\\s*\\d+|ch[.,]\\s*\\d+|c\\.\\s*\\d+|\\d+[A-Za-z]?\\s+S[ti1l]at\\.\\s*\\d+)`, "g"),
      new RegExp(`\\b(?:acts?|joint\\s+resoluti[oc]ns?)\\s+(?:of\\s+|approved\\s+)?${dateExpr}(?:,\\s*(?:ch[.,]\\s*\\d+|No\\.\\s*\\d+))?`, "gi"),
      new RegExp(`;\\s*${dateExpr},\\s*(?:ch[.,]\\s*\\d+|Pub\\.?\\s*[LR]\\.?|No\\.\\s*\\d+)`, "g"),
      /\b\d+\s+U\.?\s*S\.?\s*C\.?\s*(?:App\.?\s*)?(?:§+\s*)?\d+[A-Za-z0-9–—-]*/gi,
      /\b\d+\s+C\.?\s*F\.?\s*R\.?\s*(?:part\s+\d+|§*\s*\d+(?:\.\d+)?)/gi,
      /\b(?:sections?|§§?)\s+\d{3,5}[A-Za-z0-9()-]*/gi,
      /\bparts?\s+\d{3,4}[A-Za-z]?\b/gi,
      /\bExecutive\s+Order\s+(?:No\.?\s*)?\d+/gi,
      /\bForm\s+[A-Z0-9-]+(?:\s*\(\s*(?:Rev\.?|edition)[^)]*\))?/gi,
      // Legacy repealed Title 8 trailing source credits in law fragments: `(Feb. 5, 1917, ch. 29, § 1, 39 Stat. 874.)` or `(Oct. 19, 1918, c. 190, 40 Slat. 1014.)`
      /\(\s*(?:[A-Z][a-z]+\.?\s+\d{1,2},\s*\d{4}|R\.S\.\s*§\s*\d+)[^()]*?\b(?:ch[.,]|c\.\s*\d+|S[ti1l]at\.)[^()]*\)/g
    ];
    for (const pattern of fullExclusions) {
      for (const match of text.matchAll(pattern)) mark(match.index, match.index + match[0].length, 3);
    }

    const dateTitleExclusions = [
      /\bFor\s+example,\s+if\b[\s\S]*$/gi,
      new RegExp(`\\b(?:Act|Amendments?|Treaty|Convention|Protocol|Compact|Accord|Agreement|Code|Constitution|Charter|Declaration|Schedule|Tariff|Rules|Regulations|Appropriations|Authorization|Reorganization\\s+Plan),?\\s+of\\s+(?:${dateExpr}|(?:1[789]\\d{2}|20\\d{2}))\\b`, "g"),
      /\b(?:Act|Appropriations)(?:,\s*|\s+for\s+)Fiscal\s+Years?\s+(?:1[789]\d{2}|20\d{2})(?:\s*(?:[-–—]|through|to|and)\s*(?:1[789]\d{2}|20\d{2}))?\b/gi,
      /\(\s*(?:Rev\.?|revised|edition|ed\.?)\s+[^)]{0,25}\b(?:1[789]\d{2}|20\d{2})\s*\)/gi,
      // Numbered Executive Orders, Proclamations, Presidential Determinations/Memoranda, Reorganization Plans, and Congressional Resolutions
      new RegExp(`(?:\\b|(?<=[a-z]))(?:Ex\\.?\\s*Ord\\.?|Executive\\s+Order|E\\.O\\.|EO|Proc(?:lamation)?\\.?|Presidential\\s+Proclamation|Presidential\\s+Determination|Determination\\s+of\\s+President(?:\\s+of\\s+the\\s+United\\s+States)?|Memorandum\\s+of\\s+President(?:\\s+of\\s+the\\s+United\\s+States)?|(?:19|20)\\d{2}\\s+Reorg\\.\\s*Plan)(?:,?\\s*No\\.?\\s*|\\s+)[A-Za-z0-9–—-]+(?:,\\s*(?:(?:§§?|secs?\\.|subsecs?\\.)\\s*[^;\\n]{1,28}?,\\s*)?(?:(?:eff\\.|dated)\\s*)?|\\s+(?:of|dated)\\s+|\\s*\\(\\s*)${dateExpr}`, "g"),
      new RegExp(`\\b(?:Presidential\\s+Proclamation|proclamation\\s+of\\s+the\\s+President(?:\\s+of\\s+the\\s+United\\s+States)?)\\s+(?:of|dated)\\s+${dateExpr}`, "gi"),
      new RegExp(`\\b(?:Memorandum|Determination)\\s+of\\s+President(?:\\s+of\\s+the\\s+United\\s+States)?,\\s*${dateExpr},\\s*\\d+\\s*F\\.?\\s*R\\.?`, "g"),
      new RegExp(`\\b(?:public\\s+health\\s+Order|Memorandum)\\s+issued\\s+(?:by\\s+[^.;,\\n]{1,55}?\\s+)?on\\s+${dateExpr}`, "gi"),
      new RegExp(`\\bmemoranda\\s+entitled\\s+(?:[^;\\n]{3,110}?,\\s*${dateExpr};\\s*)*[^;,\\n]{3,110}?,\\s*${dateExpr}`, "gi"),
      new RegExp(`\\bcommunication\\s+of\\s+${dateExpr}`, "gi"),
      new RegExp(`\\bas\\s+introduced\\s+on\\s+${dateExpr}(?=,?\\s+which\\s+was\\s+not\\s+enacted)`, "gi"),
      new RegExp(`\\(\\s*issued\\s+by\\s+[^()]{1,75}?\\s+in\\s+${MONTH_PATTERN},?\\s*(?:1[789]\\d{2}|20\\d{2})\\s*\\)`, "gi"),
      new RegExp(`\\b(?:a|an|the|its)\\s+${MONTH_PATTERN},?\\s+(?:1[789]\\d{2}|20\\d{2})\\s+(?:report|audit|article)\\b`, "gi"),
      new RegExp(`\\breport\\s+(?:submitted\\s+)?to\\s+(?:the\\s+)?Congress\\s+in\\s+${MONTH_PATTERN},?\\s+(?:1[789]\\d{2}|20\\d{2})\\b`, "gi"),
      new RegExp(`(?<!\\[\\s*Notice\\s+)\\b(?:originally\\s+|so\\s+)?published\\s+(?:in\\s+(?:the\\s+)?Federal\\s+Register\\s*(?:on\\s+|,\\s*)|on\\s+|,\\s*)${dateExpr}`, "gi"),
      new RegExp(`\\bpublished\\s+${dateExpr},\\s*\\d+\\s*(?:F\\.?\\s*R\\.?|Fed\\.\\s*Reg\\.)`, "gi"),
      new RegExp(`\\b(?:edition\\s+)?revised\\s+as\\s+of\\s+${dateExpr}`, "gi"),
      new RegExp(`\\bas\\s+updated\\s+through\\s+${MONTH_PATTERN},?\\s*(?:1[789]\\d{2}|20\\d{2})\\b`, "gi"),
      new RegExp(`\\b(?:acts?|joint\\s+resoluti[oc]ns?)\\s+[^.;,\\n]{1,75}?\\bapproved\\s+${dateExpr}`, "gi"),
      new RegExp(`\\b(?:House|Senate|H\\.|S\\.)\\s*(?:Con\\.?\\s*|J\\.?\\s*)?Res(?:olution)?\\.?\\s*(?:No\\.?\\s*)?\\d+(?:,\\s*[^.;\\n]{1,60}?)?,\\s*${dateExpr}`, "g"),
      // Unbracketed parenthetical / bibliographic Public Law approval citations (preserving square-bracketed House editorial effective-date anchors)
      new RegExp(`\\(\\s*Public\\s+Law\\s+\\d+,\\s*[^()\\[\\]]{1,70}?\\bapproved\\s+${dateExpr}\\s*\\)`, "gi"),
      new RegExp(`\\bapproved\\s+${dateExpr}\\s*\\(\\s*Pub(?:lic)?\\.?\\s*L(?:aw)?\\.?\\s*[\\d–—-]+\\s*\\)`, "gi"),
      new RegExp(`\\(\\s*\\d+\\s+Stat\\.[^()]*Pub\\.?\\s*L\\.?[^()]*\\)\\s*approved\\s+${dateExpr}`, "gi"),
      // Court docket date parentheticals: `(N.D. ILL. March 22, 1977)`
      new RegExp(`\\(\\s*(?:[NSEWM]\\.?\\s*D\\.?|D\\.|\\d+(?:st|nd|rd|th)\\s+Cir\\.)\\s+[A-Za-z.]{2,12}\\s+${dateExpr}\\s*\\)`, "gi"),
      // Bibliographic treaty & international-instrument execution, signing, conclusion, adoption, and reporter dates
      new RegExp(`\\b(?:done|signed|opened\\s+for\\s+signature|entered\\s+into\\s+force)\\s+(?:at|in)\\s+[A-Z][A-Za-z.,\\s]{1,36}?(?:,\\s*|\\s+on\\s+|\\s+)${anyDateExpr}`, "gi"),
      new RegExp(`\\b(?:treaty|convention|protocol|agreement|project\\s+of\\s+arrangement)\\b[^.;\\n]{0,145}?(?:,\\s*|\\s+)(?:signed|concluded|adopted|entered\\s+into(?:\\s+between\\s+[^.;,\\n]{1,50})?|entered\\s+into\\s+(?:force|effect)(?:\\s+in\\s+the\\s+United\\s+States)?|adhered\\s+to(?:\\s+by\\s+the\\s+United\\s+States)?)(?:\\s+(?:on|in))?\\s+${anyDateExpr}(?:,\\s*and\\s+(?:proclaimed|entered\\s+into\\s+force)\\s+${anyDateExpr})?`, "gi"),
      new RegExp(`\\btreaty\\s+between\\s+[^.;,\\n]{3,65}?\\s+of\\s+${dateExpr}`, "gi"),
      new RegExp(`\\bof\\s+the\\s+${dateExpr},?\\s+[A-Z][A-Za-z0-9.\\s-]{2,45}?\\b(?:Agreement|Treaty|Convention|Protocol)\\b`, "g"),
      new RegExp(`\\b(?:International\\s+Health\\s+Regulations|Regulations|Convention|Agreement|Treaty)[^;\\n]{0,85}?\\bas\\s+adopted\\s+by\\s+[^.;,\\n]{3,55}?\\s+in\\s+(?:1[89]\\d{2}|20\\d{2})(?:,\\s*and\\s+as\\s+entered\\s+into\\s+effect[^.;,\\n]{0,40}?\\s+in\\s+${anyDateExpr})?`, "gi"),
      /\bentered\s+into\s+an\s+agreement\s+with\b[^.;\n]{0,85}?\bin\s+(?:1[89]\d{2}|20\d{2})\b/gi,
      new RegExp(`${dateExpr},?\\s*(?:\\(\\s*\\d+\\s+U\\.?\\s*S\\.?\\s*T\\.?\\s+\\d+|,?\\s*T\\.?\\s*I\\.?\\s*A\\.?\\s*S\\.?\\s*(?:No\\.?\\s*)?\\d+|\\(\\s*\\d+\\s+U\\.?\\s*N\\.?\\s*T\\.?\\s*S\\.?\\s+\\d+)`, "g")
    ];
    for (const pattern of dateTitleExclusions) {
      for (const match of text.matchAll(pattern)) {
        mark(match.index, match.index + match[0].length, 2);
      }
    }
    return mask;
  }

  function rangeMasked(mask, start, end, bit) {
    for (let i = start; i < end; i += 1) if (mask[i] & bit) return true;
    return false;
  }

  // Word tokenizer preserving exact source character spans.
  const WORD_TOKEN_RE = /[\p{L}\p{N}\u00bc\u00bd\u00be\u2153\u2154]+(?:[./\u2019'-][\p{L}\p{N}\u00bc\u00bd\u00be\u2153\u2154]+)*/gu;
  function tokenizeProse(text) {
    const tokens = [];
    for (const match of text.matchAll(WORD_TOKEN_RE)) {
      tokens.push({
        raw: match[0],
        lower: match[0].toLowerCase(),
        start: match.index,
        end: match.index + match[0].length
      });
    }
    return tokens;
  }

  // Parse a prose number starting at token `index`.
  function readProseNumber(text, tokens, index) {
    if (index >= tokens.length) return null;
    const tok = tokens[index];
    const raw = tok.raw, lower = tok.lower;

    // Guard: preceded by `$` or currency symbol, or section symbol `§`
    const before = text.slice(Math.max(0, tok.start - 4), tok.start);
    if (/[$§£€]\s*$/.test(before)) return null;

    // 1. Arabic integer, decimal, fraction, or Unicode fraction: `60`, `49.5`, `1/2`, `8½`, `1 1/2`
    if (/^\d+(?:\.\d+)?$/.test(raw)) {
      // Reject comma-separated thousands (tokenized across comma by WORD_TOKEN_RE: `10` `,` `000`)
      if (index > 0 && text.slice(tokens[index - 1].end, tok.start) === "," && /^\d+$/.test(tokens[index - 1].raw)) return null;
      if (index + 1 < tokens.length && text.slice(tok.end, tokens[index + 1].start) === "," && /^\d{3}$/.test(tokens[index + 1].raw)) return null;
      let val = Number(raw);
      let endTok = index;
      // Mixed fraction `1 1/2`
      if (
        Number.isInteger(val) &&
        index + 1 < tokens.length &&
        /^\s+$/.test(text.slice(tok.end, tokens[index + 1].start)) &&
        /^\d+\/\d+$/.test(tokens[index + 1].raw)
      ) {
        const [num, den] = tokens[index + 1].raw.split("/").map(Number);
        if (den) { val = cleanNumber(val + num / den); endTok = index + 1; }
      }
      return { value: val, nextIndex: endTok + 1, start: tok.start, end: tokens[endTok].end, ordinal: false };
    }
    if (/^\d+\/\d+$/.test(raw)) {
      const [num, den] = raw.split("/").map(Number);
      if (!den) return null;
      return { value: cleanNumber(num / den), nextIndex: index + 1, start: tok.start, end: tok.end, ordinal: false };
    }
    const uniMatch = raw.match(/^(\d+)?([\u00bc\u00bd\u00be\u2153\u2154])$/);
    if (uniMatch) {
      const val = cleanNumber((uniMatch[1] ? Number(uniMatch[1]) : 0) + UNICODE_FRACTIONS[uniMatch[2]]);
      return { value: val, nextIndex: index + 1, start: tok.start, end: tok.end, ordinal: false };
    }

    // 2. Arabic ordinal: `30th`, `180th`, `43rd` (exclude `1st` and `2nd` which are almost always positional)
    const ordMatch = lower.match(/^(\d+)(?:st|nd|rd|th)$/);
    if (ordMatch) {
      const val = Number(ordMatch[1]);
      if (val >= 3) return { value: val, nextIndex: index + 1, start: tok.start, end: tok.end, ordinal: true };
      return null;
    }

    // 2.5. Slash-separated alternative numbers (`five/six year`, `five/ten-year`, `30/60-day`)
    if (lower.includes("/") && !/^\d+\/\d+$/.test(raw)) {
      const slashIdx = raw.indexOf("/");
      const leftRaw = raw.slice(0, slashIdx), rightRest = raw.slice(slashIdx + 1);
      const rightDash = rightRest.split("-");
      const rightNumRaw = rightDash[0];
      const parsePart = s => /^\d+$/.test(s) ? Number(s) : (parseSpelledWords([s.toLowerCase()])?.consumed === 1 && !parseSpelledWords([s.toLowerCase()])?.ordinal ? parseSpelledWords([s.toLowerCase()]).value : null);
      const v1 = parsePart(leftRaw), v2 = parsePart(rightNumRaw);
      if (v1 && v2) {
        let embeddedUnit = null;
        if (rightDash.length === 2 && rightDash[1].toLowerCase() in PROSE_UNITS) embeddedUnit = PROSE_UNITS[rightDash[1].toLowerCase()];
        return {
          value: v1,
          slashAltValue: v2,
          ...(embeddedUnit ? { embeddedUnit } : {}),
          nextIndex: index + 1,
          start: tok.start,
          end: tok.end,
          ordinal: false
        };
      }
    }

    // 3. Hyphenated number-unit token (`30-day`, `12-month`, `two-year`, `5-fiscal-year`, `7-consecutive-calendar-day`, `30-day-period`, `24-hour-a-day`)
    if (lower.includes("-")) {
      let dashParts = raw.split("-");
      let effectiveEnd = tok.end;
      if (dashParts.length === 4 && dashParts[1].toLowerCase() in PROSE_UNITS && ["a", "an", "per"].includes(dashParts[2].toLowerCase()) && dashParts[3].toLowerCase() in PROSE_UNITS) {
        const p0 = dashParts[0];
        const v0 = /^\d+(?:\.\d+)?$/.test(p0) ? Number(p0) : (parseSpelledWords([p0.toLowerCase()])?.value ?? null);
        if (v0) {
          const spanLen = dashParts[0].length + 1 + dashParts[1].length;
          return { value: v0, embeddedUnit: PROSE_UNITS[dashParts[1].toLowerCase()], nextIndex: index + 1, start: tok.start, end: tok.start + spanLen, ordinal: false };
        }
      }
      // Peel trailing `-period` / `-term` / `-limit` (`30-day-period` in 8 CFR 214.2(q)(15)(x))
      if (dashParts.length >= 3 && ["period", "periods", "term", "limit", "bar", "window", "stay", "extension", "rule"].includes(dashParts.at(-1).toLowerCase()) && dashParts.at(-2).toLowerCase() in PROSE_UNITS) {
        effectiveEnd -= 1 + dashParts.at(-1).length;
        dashParts = dashParts.slice(0, -1);
      }
      // Peel 1+ intervening duration modifiers (`30-calendar-day`, `7-consecutive-calendar-day`)
      if (dashParts.length >= 3 && dashParts.at(-1).toLowerCase() in PROSE_UNITS) {
        let modStart = dashParts.length - 1;
        while (modStart > 1 && DURATION_MODIFIERS.has(dashParts[modStart - 1].toLowerCase())) modStart -= 1;
        if (modStart < dashParts.length - 1) {
          const numPart = dashParts.slice(0, modStart).join("-");
          let v0 = null;
          if (/^\d+(?:\.\d+)?$/.test(numPart)) v0 = Number(numPart);
          else {
            const sp = parseSpelledWords([numPart.toLowerCase()]);
            if (sp && sp.consumed === 1 && !sp.ordinal) v0 = sp.value;
          }
          if (v0) {
            return { value: v0, embeddedUnit: PROSE_UNITS[dashParts.at(-1).toLowerCase()], nextIndex: index + 1, start: tok.start, end: effectiveEnd, ordinal: false };
          }
        }
      }
      const lastLower = dashParts.at(-1).toLowerCase();
      if (lastLower in PROSE_UNITS || DURATION_MODIFIERS.has(lastLower) || EXCLUDED_UNIT_MODIFIERS.has(lastLower)) {
        const prefixRaw = dashParts.slice(0, -1).join("-");
        const prefixLower = prefixRaw.toLowerCase();
        let prefixVal = null;
        if (/^\d+(?:\.\d+)?$/.test(prefixRaw)) prefixVal = Number(prefixRaw);
        else if (prefixRaw.match(/^(\d+)?([\u00bc\u00bd\u00be\u2153\u2154])$/)) {
          const m = prefixRaw.match(/^(\d+)?([\u00bc\u00bd\u00be\u2153\u2154])$/);
          prefixVal = cleanNumber((m[1] ? Number(m[1]) : 0) + UNICODE_FRACTIONS[m[2]]);
        } else {
          const sp = parseSpelledWords([prefixLower]);
          if (sp && sp.consumed === 1 && !sp.ordinal) prefixVal = sp.value;
        }
        if (prefixVal !== null && prefixVal > 0) {
          if (EXCLUDED_UNIT_MODIFIERS.has(lastLower)) return null;
          if (lastLower in PROSE_UNITS) {
            // Hyphenated `one-quarter` / `two-quarters` / `three-quarters` are numerical fractions (`1/4` ounce, `3/4` guarantee),
            // never calendar quarters unless explicitly followed by `of any/a/the fiscal/calendar year`.
            if ((lastLower === "quarter" || lastLower === "quarters") && dashParts.length === 2 && prefixVal <= 3) {
              const afterQtr = text.slice(effectiveEnd, Math.min(text.length, effectiveEnd + 36));
              if (!/^\s+of\s+(?:any|a|the|such|each)\s+(?:fiscal|calendar)\s+year\b/i.test(afterQtr)) return null;
            }
            return {
              value: prefixVal,
              embeddedUnit: PROSE_UNITS[lastLower],
              nextIndex: index + 1,
              start: tok.start,
              end: effectiveEnd,
              ordinal: false
            };
          }
          return {
            value: prefixVal,
            embeddedModifier: lastLower,
            nextIndex: index + 1,
            start: tok.start,
            end: effectiveEnd,
            ordinal: false
          };
        }
      }
    }

    // 4. Spelled-out numbers (contiguous whitespace-separated words, plus optional parenthetical `(60)` or `(90)-day`)
    const maxWords = [];
    for (let k = index; k < Math.min(tokens.length, index + 7); k += 1) {
      if (k > index && !/^\s+$/.test(text.slice(tokens[k - 1].end, tokens[k].start))) break;
      maxWords.push(tokens[k].lower);
    }
    const spelled = parseSpelledWords(maxWords);
    if (spelled && spelled.value > 0) {
      if (spelled.ordinal && spelled.value < 3) {
        if (spelled.value !== 2) return null;
        const afterSecond = text.slice(tokens[index + spelled.consumed - 1].end, Math.min(text.length, tokens[index + spelled.consumed - 1].end + 38));
        if (!/^\s+(?:(?:calendar|business|working)\s+)?(?:work)?days?\s+(?:after|before|following|prior)\b/i.test(afterSecond)) return null;
      }
      let nextIdx = index + spelled.consumed;
      let endOffset = tokens[nextIdx - 1].end;
      let embeddedUnit = null;
      // Check dual parenthetical confirmation: `sixty (60)` or `Ninety (90)-day`
      if (nextIdx < tokens.length) {
        const gap = text.slice(endOffset, tokens[nextIdx].start);
        if (/^\s*\(\s*$/.test(gap) && /^\d+$/.test(tokens[nextIdx].raw)) {
          const afterParen = text.slice(tokens[nextIdx].end);
          const closeMatch = afterParen.match(/^\s*\)(?:-([A-Za-z]+))?/);
          if (closeMatch && Number(tokens[nextIdx].raw) === spelled.value) {
            if (closeMatch[1]) {
              const attached = closeMatch[1].toLowerCase();
              if (attached in PROSE_UNITS) {
                embeddedUnit = PROSE_UNITS[attached];
                // tokens[nextIdx + 1] holds the attached `-day` word if tokenized separately
                if (nextIdx + 1 < tokens.length && tokens[nextIdx + 1].start <= tokens[nextIdx].end + closeMatch[0].length) {
                  endOffset = tokens[nextIdx + 1].end;
                  nextIdx = nextIdx + 2;
                } else {
                  endOffset = tokens[nextIdx].end + closeMatch[0].length;
                  nextIdx = nextIdx + 1;
                }
              }
            } else {
              endOffset = tokens[nextIdx].end + closeMatch[0].length;
              nextIdx += 1;
            }
          }
        }
      }
      return {
        value: spelled.value,
        ...(embeddedUnit ? { embeddedUnit } : {}),
        nextIndex: nextIdx,
        start: tok.start,
        end: endOffset,
        ordinal: spelled.ordinal
      };
    }

    // 5. Strict indefinite article `a` / `an` (= 1) ONLY in unambiguous duration bounds/quantifiers.
    if (lower === "a" || lower === "an") {
      const prefixContext = text.slice(Math.max(0, tok.start - 40), tok.start);
      if (/\b(?:at\s+least|not\s+less\s+than|no\s+less\s+than|not\s+fewer\s+than|no\s+fewer\s+than|not\s+more\s+than|no\s+more\s+than|not\s+to\s+exceed|up\s+to|exceeding|more\s+than|less\s+than|longer\s+than|fewer\s+than|over|within|period\s+of|stay\s+of|term\s+of|delay\s+of|absence\s+of|extension\s+of|minimum\s+of|maximum\s+of)\s+$/i.test(prefixContext)) {
        return { value: 1, nextIndex: index + 1, start: tok.start, end: tok.end, ordinal: false, indefiniteArticle: true };
      }
      if (/\bfor\s+$/i.test(prefixContext)) {
        const afterArt = text.slice(tok.end, Math.min(text.length, tok.end + 32));
        if (/^\s+(?:additional\s+(?:year|month|week|day|hour)\b|full\s+calendar\s+month\b|(?:year|month|week|day|hour)\s+or\s+(?:more|longer)\b)/i.test(afterArt)) {
          return { value: 1, nextIndex: index + 1, start: tok.start, end: tok.end, ordinal: false, indefiniteArticle: true };
        }
      }
    }

    // 6. `for/during the immediate(ly) prior/preceding year` (`8 CFR 214.2(h)(13)(iii)` / `(l)(12)` / `(q)(2)` 1-year foreign residence rule)
    if ((lower === "immediate" || lower === "immediately") && index + 2 < tokens.length) {
      const prefixContext = text.slice(Math.max(0, tok.start - 20), tok.start);
      if (/\b(?:for|during)\s+the\s+$/i.test(prefixContext) && ["prior", "preceding", "previous"].includes(tokens[index + 1].lower)) {
        const uWord = tokens[index + 2].lower;
        if (["year", "month", "week", "day"].includes(uWord)) {
          return { value: 1, nextIndex: index + 1, start: tok.start, end: tok.end, ordinal: false };
        }
      }
    }

    return null;
  }

  // Read optional `or more/fewer/less` + 0-3 modifiers + prose unit (including possessive `year's` / `days'`) starting at `index`.
  function readModifiersAndUnit(text, tokens, numInfo) {
    if (numInfo.embeddedUnit) {
      return {
        unit: numInfo.embeddedUnit,
        modifiers: [],
        nextIndex: numInfo.nextIndex,
        end: numInfo.end
      };
    }
    let cursor = numInfo.nextIndex;
    let prevEnd = numInfo.end;
    if (
      cursor + 1 < tokens.length &&
      tokens[cursor].lower === "or" &&
      ["more", "fewer", "less", "longer", "shorter", "additional"].includes(tokens[cursor + 1].lower) &&
      /^\s+$/.test(text.slice(prevEnd, tokens[cursor].start)) &&
      /^\s+$/.test(text.slice(tokens[cursor].end, tokens[cursor + 1].start))
    ) {
      prevEnd = tokens[cursor + 1].end;
      cursor += 2;
    }
    const modifiers = numInfo.embeddedModifier ? [numInfo.embeddedModifier] : [];
    while (cursor < tokens.length && modifiers.length < 4) {
      const gap = text.slice(prevEnd, tokens[cursor].start);
      if (!/^[\s-]+$/.test(gap)) return null;
      const rawWord = tokens[cursor].lower;
      // Slash-rate work-hour numerators (`35 hours/week`, `48 hours/week` in H-2A/H-2B/CW-1 three-quarters guarantee formulas)
      if (/^(?:hours?|hrs?)\/(?:weeks?|wks?|days?|months?|mos?|years?|yrs?)$/i.test(rawWord)) {
        const slashIdx = rawWord.indexOf("/");
        return {
          unit: "hr",
          modifiers,
          nextIndex: cursor + 1,
          end: tokens[cursor].start + slashIdx
        };
      }
      const word = rawWord.replace(/['\u2019]s?$/, "");
      const possessive = word !== rawWord;
      if (EXCLUDED_UNIT_MODIFIERS.has(word)) return null;
      if (!possessive && word.includes("-")) {
        const parts = word.split("-");
        if (parts.length === 2 && parts[0] in PROSE_UNITS && ["period", "periods", "term", "limit", "bar", "window", "stay", "extension", "rule"].includes(parts[1])) {
          return {
            unit: PROSE_UNITS[parts[0]],
            modifiers,
            nextIndex: cursor + 1,
            end: tokens[cursor].start + parts[0].length
          };
        }
        if (parts.length === 2 && DURATION_MODIFIERS.has(parts[0]) && parts[1] in PROSE_UNITS) {
          modifiers.push(parts[0]);
          return {
            unit: PROSE_UNITS[parts[1]],
            modifiers,
            nextIndex: cursor + 1,
            end: tokens[cursor].end
          };
        }
      }
      if (word in PROSE_UNITS) {
        if (possessive) {
          const afterPoss = text.slice(tokens[cursor].end, Math.min(text.length, tokens[cursor].end + 22));
          if (/^\s*(?:additional\s+)?pay\b/i.test(afterPoss)) return null;
        }
        return {
          unit: PROSE_UNITS[word],
          modifiers,
          nextIndex: cursor + 1,
          end: tokens[cursor].end
        };
      }
      if (!possessive && DURATION_MODIFIERS.has(word)) {
        if (numInfo.indefiniteArticle && ["fiscal", "taxable", "plan", "program", "rate"].includes(word)) return null;
        if (numInfo.indefiniteArticle && word === "calendar" && !modifiers.includes("full")) return null;
        modifiers.push(word);
        prevEnd = tokens[cursor].end;
        cursor += 1;
        continue;
      }
      return null;
    }
    return null;
  }

  function isAgeContext(text, start, end, unit) {
    if (unit !== "yr" && unit !== "mo" && unit !== "d" && unit !== "wk") return false;
    const after = text.slice(end, Math.min(text.length, end + 48));
    // Guard against `"within 2 months of age 65 or older"` (`of age <digit>` names a target age, not the duration's own unit!)
    if (/^\s*(?:(?:or\s+(?:more|less|older|younger))\s+)?of\s+age(?!\s+\d)\b/i.test(after)) return true;
    if (/^\s*or\s+(?:older|younger)\b/i.test(after)) return true;
    if (/^\s+(?:older|younger)\s+than\b/i.test(after)) return true;
    if (/^\s+and\s+[\p{L}\p{N}-]+\s+(?:months?|days?|weeks?)\s+(?:of\s+age(?!\s+\d)\b|old\b)/iu.test(after)) return true;
    const before = text.slice(Math.max(0, start - 115), start);
    const nearBefore = text.slice(Math.max(0, start - 44), start);
    if (unit === "wk") {
      if (/^(?:['\u2019]s?)?\s*(?:of\s+(?:full-term\s+)?)?(?:gestation|premature)\b/i.test(after) || /\bCCA\s+is\s+$/i.test(nearBefore)) {
        return true;
      }
    }
    if (/^\s*(?:(?:or\s+(?:more|less))\s+)?old(?:\s+or\s+(?:older|younger|over|under|more|less))?\b/i.test(after)) {
      if (/\b(?:parent|child|children|infant|baby|minor|alien|person|individual|applicant|beneficiary|spouse|son|daughter|sibling|boy|girl|refugee|asylee|student|worker|employee|you\s+are|he\s+is|she\s+is|who\s+is|who\s+are|turning|being)\b[^.;,]{0,28}$/i.test(nearBefore)) {
        return true;
      }
      const sameSentenceBefore = before.slice(Math.max(0, before.lastIndexOf(".") + 1, before.lastIndexOf(";") + 1));
      if (/\b(?:home\s+study|report|record|document|certificate|photograph|photo|evidence|conviction|debt|account|equipment|building|vehicle)\b/i.test(sameSentenceBefore)) {
        return false;
      }
      if (unit === "yr") return true;
      return /\b(?:child|children|infant|baby|minor|alien|person|individual|applicant|beneficiary|son|daughter|boy|girl|who\s+is|turning|under|over)\b/i.test(nearBefore);
    }
    if (/\b(?:age\s+of|age\s+is|age\s+was|ages\s+of|age\s+requirement\s+of|age|aged|under\s+age|over\s+age|attained?\s+(?:the\s+age\s+of)?|attaining\s+(?:the\s+age\s+of)?|under\s+the\s+age\s+of|over\s+the\s+age\s+of|reached\s+the\s+age\s+of)\s*(?:at\s+least\s+|not\s+less\s+than\s+|more\s+than\s+|less\s+than\s+|between\s+)?$/i.test(nearBefore)) {
      return true;
    }
    if (/\b(?:ages?\s+of|aged)\s+(?:[\p{L}\p{N}-]+\s+){1,7}(?:years?\s+)?and\s+$/iu.test(before)) {
      return true;
    }
    if (/\bof\s+age\s+(?:and|or|,?\s*but)\s+(?:not\s+more\s+than|no\s+more\s+than|under|less\s+than|over|at\s+least)\s*$/i.test(nearBefore)) {
      return true;
    }
    return false;
  }

  function isNonDurationPhrase(text, start, end, value, unit) {
    const after = text.slice(end, Math.min(text.length, end + 28));
    // Exclude institutional degree categories (`4-year college`, `four-year degree-granting`) and facility categories (`24-hour ports of entry`)
    if (unit === "yr" && /^\s+(?:colleges?|universit(?:y|ies)|degree-granting)\b/i.test(after)) return true;
    if (value === 24 && unit === "hr" && /^\s+ports?\s+of\s+entry\b/i.test(after)) return true;
    const nearBefore = text.slice(Math.max(0, start - 24), start);
    if (unit === "mo" && /^\s+of\s+/i.test(after) && /\b(?:lowest|highest)\s+$/i.test(nearBefore)) return true;
    if (/\bfee\s+for\s+$/i.test(nearBefore) && /^\s+attendance\b/i.test(after)) return true;
    // Exclude single-period rate/cap/fee accounting frames (`shall not exceed 5,000 in any one fiscal year`, `$10,000 or more in fees in any one calendar quarter`, `45 hours of child care in any one week`)
    if (value === 1) {
      const before = text.slice(Math.max(0, start - 95), start);
      if (/(?:\$[\d,.]+|\b(?:shall\s+not\s+exceed|not\s+to\s+exceed|chargeable\s+to\s+[^.;]{1,40}|\d+\s+hours?\b[^.;]{0,30}))[^.;]{0,55}?\bin\s+any\s+$/i.test(before)) return true;
    }
    return false;
  }

  function isInvalidOrdinalUnit(text, start, end, numInfo, unit) {
    if (!numInfo.ordinal) return false;
    const after = text.slice(end, Math.min(text.length, end + 48));
    if (unit === "d" && /^\s+of\s+(?:each|every|the|any|such|that|a|an|calendar|January|February|March|April|May|June|July|August|September|October|November|December|Jan\.?|Feb\.?|Mar\.?|Apr\.?|Jun\.?|Jul\.?|Aug\.?|Sept?\.?|Oct\.?|Nov\.?|Dec\.?)\b/i.test(after)) {
      return true;
    }
    // Exclude fiscal/calendar Q3/Q4 labels (`fourth quarter payment`, `third and fourth quarters of fiscal year 2007`)
    // unless followed by temporal offset words (`following`, `preceding`, `after`, `before`).
    if (unit === "qtr" && !/^\s+(?:following|preceding|after|before|thereafter)\b/i.test(after)) {
      return true;
    }
    return false;
  }

  function isIndefiniteArticleFalsePositive(text, start, end, numInfo) {
    if (!numInfo.indefiniteArticle) return false;
    const after = text.slice(end, Math.min(text.length, end + 28));
    // Exclude `"a day or residential school"`, `"a day-haul"`, `"a day on which"`
    if (/^(?:-|\s+on\s+which\b|\s+or\s+residential\b)/i.test(after)) return true;
    return false;
  }

  function isRateDenominator(text, start) {
    const before = text.slice(Math.max(0, start - 22), start);
    return /\b(?:per|each|every)\s+$/i.test(before) && /\b(?:hours?|days?|dollars?|\$\d+)\s+(?:per|each|every)\s+$/i.test(text.slice(Math.max(0, start - 36), start));
  }

  // Extract all raw individual duration mentions first, plus coordinated shared-unit lists (`30, 60, or 90 days`, `7- or 10-day`).
  function scanRawDurations(text, tokens, mask) {
    const raw = [];
    let index = 0;
    while (index < tokens.length) {
      const tok = tokens[index];
      if (mask[tok.start] & 1) { index += 1; continue; }

      // Check coordinated shared-unit list:
      // Pattern: `<num1>[-]? (, <num2>[-]?)*[,]? (and|or|to|through) <numK> [modifiers] <unit>`
      // Make sure we do NOT split compound spelled numbers like `one hundred and eighty days`!
      const firstNum = readProseNumber(text, tokens, index);
      if (firstNum) {
        const directUnit = readModifiersAndUnit(text, tokens, firstNum);
        if (!directUnit) {
          // Could this be a shared-unit list (`six, nine, or 12 months`, `7- or 10-day`, `between 60 and 90 days`, `30 to 45 days`)?
          const listResult = tryReadSharedUnitGroup(text, tokens, index, firstNum, mask);
          if (listResult) {
            raw.push(...listResult.items);
            index = listResult.nextIndex;
            continue;
          }
        } else {
          if (
            !rangeMasked(mask, firstNum.start, directUnit.end, 1) &&
            !isAgeContext(text, firstNum.start, directUnit.end, directUnit.unit) &&
            !isNonDurationPhrase(text, firstNum.start, directUnit.end, firstNum.value, directUnit.unit) &&
            !isInvalidOrdinalUnit(text, firstNum.start, directUnit.end, firstNum, directUnit.unit) &&
            !isIndefiniteArticleFalsePositive(text, firstNum.start, directUnit.end, firstNum) &&
            !isRateDenominator(text, firstNum.start)
          ) {
            // Also check trailing `'s pay` / `’s pay` (`two and one-half days’ pay` in 8 U.S.C. 1353a -> overtime pay cap, not a time period!)
            const afterUnit = text.slice(directUnit.end, Math.min(text.length, directUnit.end + 12));
            if (!/^['\u2019]s?\s+pay\b/i.test(afterUnit)) {
              if (firstNum.slashAltValue) {
                const slashPos = text.indexOf("/", firstNum.start);
                raw.push({
                  kind: "duration",
                  start: firstNum.start,
                  end: slashPos > firstNum.start ? slashPos : firstNum.end,
                  value: firstNum.value,
                  unit: directUnit.unit,
                  modifiers: directUnit.modifiers,
                  ordinal: false,
                  ruleId: "slash-alt-duration"
                });
                raw.push({
                  kind: "duration",
                  start: slashPos > firstNum.start ? slashPos + 1 : firstNum.start,
                  end: directUnit.end,
                  value: firstNum.slashAltValue,
                  unit: directUnit.unit,
                  modifiers: directUnit.modifiers,
                  ordinal: false,
                  ruleId: "slash-alt-duration"
                });
              } else {
                raw.push({
                  kind: "duration",
                  start: firstNum.start,
                  end: directUnit.end,
                  value: firstNum.value,
                  unit: directUnit.unit,
                  modifiers: directUnit.modifiers,
                  ordinal: firstNum.ordinal,
                  ruleId: firstNum.ordinal ? "ordinal-duration" : "direct-duration"
                });
              }
            }
          }
          index = directUnit.nextIndex;
          continue;
        }
      }
      index += 1;
    }
    return raw;
  }

  function tryReadSharedUnitGroup(text, tokens, startIndex, firstNum, mask) {
    if (firstNum.value >= 1800 && firstNum.value <= 2100 && Number.isInteger(firstNum.value)) return null;
    // 1. Check 2-number shared-unit bounded range (`not less than 3 nor more than 10 years`, `at least 10, but no more than 30, days`, `No more than 75 and no fewer than 60 calendar days`)
    const afterFirstSlice = text.slice(firstNum.end, Math.min(text.length, firstNum.end + 42));
    const sharedBoundBridge = afterFirstSlice.match(/^(?:\s*,?\s*(?:and|but|or)\s+|\s*,\s*|\s+)(?:(not?\s+more\s+than|nor\s+more\s+than|not?\s+less\s+than|nor\s+less\s+than|not?\s+fewer\s+than|nor\s+fewer\s+than|up\s+to)|(less\s+than|fewer\s+than|more\s+than|greater\s+than))\s+/i);
    if (sharedBoundBridge && !firstNum.ordinal) {
      const secondOffset = firstNum.end + sharedBoundBridge[0].length;
      const secondTokIdx = tokens.findIndex(t => t.start === secondOffset);
      if (secondTokIdx >= 0) {
        const secondNum = readProseNumber(text, tokens, secondTokIdx);
        if (secondNum && !secondNum.indefiniteArticle && !secondNum.ordinal && !(secondNum.value >= 1800 && secondNum.value <= 2100 && Number.isInteger(secondNum.value))) {
          // Optional trailing comma before shared unit (`at least 10, but no more than 30, days`)
          let unitProbe = secondNum;
          if (secondNum.nextIndex < tokens.length && /^\s*,\s+$/.test(text.slice(secondNum.end, tokens[secondNum.nextIndex].start))) {
            unitProbe = { ...secondNum, end: tokens[secondNum.nextIndex].start - 1 };
          }
          const tailUnit = readModifiersAndUnit(text, tokens, unitProbe);
          if (tailUnit && !rangeMasked(mask, firstNum.start, tailUnit.end, 1) && !isAgeContext(text, firstNum.start, tailUnit.end, tailUnit.unit)) {
            const beforeFirst = text.slice(Math.max(0, firstNum.start - 40), firstNum.start);
            const bridgeLower = sharedBoundBridge[0].toLowerCase();
            if (/or\s+up\s+to\s+$/.test(bridgeLower) && !LOWER_BOUND_PREFIX_RE.test(beforeFirst) && !UPPER_BOUND_PREFIX_RE.test(beforeFirst)) {
              // `"within three or up to 12 months"` (`22 CFR 41.11(c)(2)`): coordinated shared-unit alternatives!
              return {
                nextIndex: tailUnit.nextIndex,
                items: [
                  { kind: "duration", start: firstNum.start, end: firstNum.end, value: firstNum.value, unit: tailUnit.unit, modifiers: tailUnit.modifiers, ordinal: false, ruleId: "shared-unit-list" },
                  { kind: "duration", start: secondNum.start, end: tailUnit.end, value: secondNum.value, unit: tailUnit.unit, modifiers: tailUnit.modifiers, ordinal: false, ruleId: "shared-unit-list" }
                ]
              };
            }
            const loPrefix = beforeFirst.match(LOWER_BOUND_PREFIX_RE);
            const hiPrefix = !loPrefix ? beforeFirst.match(UPPER_BOUND_PREFIX_RE) : null;
            const bridgeIsUpper = /(?:more|up\s+to|less\s+than|fewer\s+than)/.test(bridgeLower) && !/(?:not?\s+(?:less|fewer)|nor\s+(?:less|fewer))/.test(bridgeLower);
            const bridgeIsLower = /(?:not?\s+(?:less|fewer)|nor\s+(?:less|fewer)|more\s+than|greater\s+than)/.test(bridgeLower) && !/(?:not?\s+more|nor\s+more)/.test(bridgeLower);
            if ((loPrefix && bridgeIsUpper && secondNum.value >= firstNum.value) || (hiPrefix && bridgeIsLower && firstNum.value >= secondNum.value)) {
              const asc = secondNum.value >= firstNum.value;
              const prefixLen = (loPrefix || hiPrefix)[0].length;
              return {
                nextIndex: tailUnit.nextIndex,
                items: [{
                  kind: "range",
                  start: firstNum.start - prefixLen,
                  end: tailUnit.end,
                  minValue: asc ? firstNum.value : secondNum.value,
                  minUnit: tailUnit.unit,
                  maxValue: asc ? secondNum.value : firstNum.value,
                  maxUnit: tailUnit.unit,
                  minInclusive: asc ? Boolean(loPrefix[1] || loPrefix[2]) : Boolean(sharedBoundBridge[1]),
                  maxInclusive: asc ? Boolean(sharedBoundBridge[1]) : Boolean(hiPrefix[1] || hiPrefix[2]),
                  ruleId: "shared-bounded-range"
                }]
              };
            }
          }
        }
      }
    }

    // 2. Check if `tokens[startIndex]` has a trailing hyphen before `or`/`and`/`to` (e.g. `7- or 10-day`, `five- or twenty-year`)
    let cursor = firstNum.nextIndex;
    let prevEnd = firstNum.end;
    if (prevEnd < text.length && text[prevEnd] === "-") prevEnd += 1;

    const numbers = [firstNum];
    let connector = null;
    while (cursor < tokens.length && numbers.length < 6) {
      const gap = text.slice(prevEnd, tokens[cursor].start);
      let nextConnector = null;
      if (/^\s*,\s*$/.test(gap)) {
        // Either `, <num>` or `, and <num>` / `, or <num>`
        if (["and", "or"].includes(tokens[cursor].lower)) {
          nextConnector = tokens[cursor].lower;
          prevEnd = tokens[cursor].end;
          cursor += 1;
          if (cursor >= tokens.length || !/^\s+$/.test(text.slice(prevEnd, tokens[cursor].start))) return null;
        } else {
          nextConnector = ",";
        }
      } else if (/^\s+$/.test(gap) && ["and", "or", "to", "through"].includes(tokens[cursor].lower)) {
        nextConnector = tokens[cursor].lower;
        prevEnd = tokens[cursor].end;
        cursor += 1;
        if (cursor >= tokens.length || !/^\s+$/.test(text.slice(prevEnd, tokens[cursor].start))) return null;
      } else {
        break;
      }
      const nextNum = readProseNumber(text, tokens, cursor);
      if (!nextNum || nextNum.indefiniteArticle || (nextNum.ordinal && nextNum.value < 3)) return null;
      // Guard against `"November 14, 2030, and 30 days"` (`8 CFR 214.1(m)(1)`) and inline footnote digits (`Post-Secondary Certificate, 4 and three years` in `8 CFR 214.6(c)`):
      if (numbers.length === 1) {
        const rawBeforeFirst = text.slice(Math.max(0, firstNum.start - 18), firstNum.start);
        if (nextConnector === "and" && /[A-Za-z)],\s*$/.test(rawBeforeFirst)) return null;
        const beforeFirst = rawBeforeFirst.trim().toLowerCase().replace(/\.$/, "");
        const lastWord = beforeFirst.split(/\s+/).at(-1);
        if (lastWord in MONTHS) return null;
      }
      if (nextNum.value >= 1800 && nextNum.value <= 2100 && Number.isInteger(nextNum.value)) return null;

      connector = nextConnector;
      numbers.push(nextNum);
      cursor = nextNum.nextIndex;
      prevEnd = nextNum.end;
      if (prevEnd < text.length && text[prevEnd] === "-") prevEnd += 1;

      const tailUnit = readModifiersAndUnit(text, tokens, nextNum);
      if (tailUnit) {
        if (rangeMasked(mask, firstNum.start, tailUnit.end, 1)) return null;
        if (isAgeContext(text, firstNum.start, tailUnit.end, tailUnit.unit)) return null;
        const unit = tailUnit.unit;
        // Is this a shared-unit range (`between 60 and 90 days`, `from 10 to 20 days`, `30 to 45 days`)?
        const beforeFirst = text.slice(Math.max(0, firstNum.start - 25), firstNum.start);
        const isBetween = numbers.length === 2 && connector === "and" && /\bbetween\s+$/i.test(beforeFirst);
        const isFromTo = numbers.length === 2 && (connector === "to" || connector === "through");
        if ((isBetween || isFromTo) && numbers[1].value >= numbers[0].value && !firstNum.ordinal && !nextNum.ordinal) {
          const prefixMatch = isBetween ? beforeFirst.match(/\bbetween\s+$/i) : beforeFirst.match(/\bfrom\s+$/i);
          const spanStart = prefixMatch ? firstNum.start - prefixMatch[0].length : firstNum.start;
          return {
            nextIndex: tailUnit.nextIndex,
            items: [{
              kind: "range",
              start: spanStart,
              end: tailUnit.end,
              minValue: numbers[0].value,
              minUnit: unit,
              maxValue: numbers[1].value,
              maxUnit: unit,
              minInclusive: true,
              maxInclusive: true,
              ruleId: isBetween ? "shared-between-range" : "shared-to-range"
            }]
          };
        }
        // Otherwise it's a coordinated list (`six, nine, or 12 months`, `7- or 10-day`, `third and fourth years`): emit each member!
        return {
          nextIndex: tailUnit.nextIndex,
          items: numbers.map((num, idx) => ({
            kind: "duration",
            start: num.start,
            end: idx === numbers.length - 1 ? tailUnit.end : (text[num.end] === "-" ? num.end + 1 : num.end),
            value: num.value,
            unit,
            modifiers: tailUnit.modifiers,
            ordinal: Boolean(num.ordinal),
            ruleId: "shared-unit-list"
          }))
        };
      }
    }
    return null;
  }

  // Combine adjacent raw durations into:
  // 1) Two-sided ranges (both ascending `at least 1 year but not more than 5 years` and descending `no more than 90 calendar days and no less than 75 calendar days`)
  // 2) Compound multi-unit durations (`four years and one day`, `three years, three months, and fifteen days`, `two years and 120 days`)
  // 3) Elided sub-windows (`48 of the prior 52 workweeks`, `33 of the preceding 36 months`) & anaphoric `at least N of which` (`five years, at least two of which`)
  const LOWER_BOUND_PREFIX_RE = /(?:\b(?:not|never|in\s+no\s+event)\b[^.;,()]{0,24}?\b(less\s+th[ae]n|fewer\s+th[ae]n)|\b(?:(at\s+least|not\s+less\s+th[ae]n|no\s+less\s+th[ae]n|not\s+fewer\s+th[ae]n|no\s+fewer\s+th[ae]n|not\s+earlier\s+th[ae]n|no\s+earlier\s+th[ae]n|minimum\s+of)|(?<!\b(?:no|not|nor|never)\s+)(more\s+than|longer\s+than|exceeding|in\s+excess\s+of|greater\s+than|over)))\s*$/i;
  const UPPER_BOUND_PREFIX_RE = /(?:\b(?:not|never|in\s+no\s+event)\b[^.;,()]{0,24}?\b(more\s+th[ae]n|longer\s+th[ae]n)|\b(?:(not\s+more\s+th[ae]n|no\s+more\s+th[ae]n|not\s+later\s+th[ae]n|no\s+later\s+th[ae]n|not\s+to\s+exceed|up\s+to|maximum\s+of)|(?<!\b(?:no|not|nor|never)\s+)(less\s+than|fewer\s+than|under)))\s*$/i;
  const UPPER_BOUND_CONNECTOR_RE = /^\s*\(?\s*(?:,?\s*(?:and|but|or)\s+|,\s*)?(?:for\s+)?(?:(not\s+more\s+than|no\s+more\s+than|nor\s+more\s+than|not\s+later\s+than|no\s+later\s+than|nor\s+later\s+than|not\s+to\s+exceed|up\s+to(?:\s+and\s+including)?|maximum\s+of)|(less\s+than|fewer\s+than|under))\s*(?:a\s+total\s+of\s+)?$/i;
  const LOWER_BOUND_CONNECTOR_RE = /^\s*\(?\s*(?:,?\s*(?:and|but|or)\s+|,\s*)?(?:for\s+)?(?:(at\s+least|not\s+less\s+than|no\s+less\s+than|nor\s+less\s+than|not\s+fewer\s+than|no\s+fewer\s+than|nor\s+fewer\s+than|fewer\s+than|less\s+than)|(more\s+than|greater\s+than|longer\s+than|over))\s*$/i;

  const UNIT_RANK = Object.freeze({ yr: 6, qtr: 5, mo: 4, wk: 3, d: 2, hr: 1, min: 0 });

  function combineDurationStructures(text, rawItems, tokens, mask) {
    const combined = [];
    let i = 0;
    while (i < rawItems.length) {
      const current = rawItems[i];
      if (current.kind !== "duration") {
        combined.push(current);
        i += 1;
        continue;
      }

      // 0. Check fractional duration (`one-half of the seven years` in INA 101(a)(27)(I))
      const fracBefore = text.slice(Math.max(0, current.start - 26), current.start);
      const halfOfMatch = fracBefore.match(/\b(one-half|one\s+half|a\s+half)\s+of\s+(?:the\s+|such\s+)?$/i);
      if (halfOfMatch && !current.ordinal) {
        combined.push({
          kind: "duration",
          start: current.start - halfOfMatch[0].length,
          end: current.end,
          value: cleanNumber(current.value * 0.5),
          unit: current.unit,
          modifiers: current.modifiers,
          ordinal: false,
          ruleId: "fractional-of-duration"
        });
        // Also retain the underlying full duration (`seven years`)? In `one-half of the seven years before the date of application`,
        // both the 7-year window and the 3.5-year physical-presence requirement are substantively stated!
        combined.push(current);
        i += 1;
        continue;
      }

      // 0.5. Check elided sub-window before `current` (`48 of the prior 52 workweeks`, `33 of the immediately preceding 36 months`)
      const elidedBefore = text.slice(Math.max(0, current.start - 48), current.start);
      const elidedBridge = elidedBefore.match(/\s+of\s+the\s+(?:immediately\s+)?(?:prior|preceding|previous|last)\s+$/i);
      if (elidedBridge && !current.ordinal) {
        const bridgeStart = current.start - elidedBridge[0].length;
        const prevTokIdx = tokens.findIndex(t => t.end === bridgeStart);
        if (prevTokIdx >= 0 && !(mask[tokens[prevTokIdx].start] & 1)) {
          const prevNum = readProseNumber(text, tokens, prevTokIdx);
          if (prevNum && !prevNum.indefiniteArticle && !prevNum.ordinal && prevNum.value < current.value) {
            combined.push({
              kind: "duration",
              start: prevNum.start,
              end: prevNum.end,
              value: prevNum.value,
              unit: current.unit,
              modifiers: [],
              ordinal: false,
              ruleId: "elided-subwindow-duration"
            });
          }
        }
      }

      // 1. Check two-sided range with `rawItems[i + 1]`:
      if (i + 1 < rawItems.length && rawItems[i + 1].kind === "duration") {
        const next = rawItems[i + 1];
        const before = text.slice(Math.max(0, current.start - 48), current.start);
        const between = text.slice(current.end, next.start);

        // Guard against rate denominators on `next` (`not less than three years ... for not less than 40 hours per week` -> `45 CFR 50.5(d)(2)`)
        const afterNext = text.slice(next.end, Math.min(text.length, next.end + 20));
        const nextIsRate = /^\s*(?:per|a|an|each)\s+(?:hour|day|week|month|year)\b/i.test(afterNext);

        if (!nextIsRate) {
          // Pattern A: `between <D1> and <D2>`
          const betweenPrefix = before.match(/\bbetween\s+$/i);
          if (betweenPrefix && /^\s+and\s+$/i.test(between)) {
            const loB = endpointBounds(current.value, current.unit);
            const hiB = endpointBounds(next.value, next.unit);
            if (hiB.dPrimary + EPSILON >= loB.dPrimary) {
              combined.push({
                kind: "range",
                start: current.start - betweenPrefix[0].length,
                end: next.end,
                minValue: current.value,
                minUnit: current.unit,
                maxValue: next.value,
                maxUnit: next.unit,
                minInclusive: true,
                maxInclusive: true,
                ruleId: "between-range"
              });
              i += 2;
              continue;
            }
          }

          // Pattern B: `[from [over]] <D1> to/through <D2>`
          if (/^\s+(?:to|through)\s+$/i.test(between)) {
            const fromOverPrefix = before.match(/\bfrom\s+(?:over|more\s+than)\s+$/i);
            const fromPrefix = !fromOverPrefix ? before.match(/\bfrom\s+$/i) : null;
            const loB = endpointBounds(current.value, current.unit);
            const hiB = endpointBounds(next.value, next.unit);
            if (hiB.dPrimary + EPSILON >= loB.dPrimary) {
              combined.push({
                kind: "range",
                start: fromOverPrefix ? current.start - fromOverPrefix[0].length : fromPrefix ? current.start - fromPrefix[0].length : current.start,
                end: next.end,
                minValue: current.value,
                minUnit: current.unit,
                maxValue: next.value,
                maxUnit: next.unit,
                minInclusive: !fromOverPrefix,
                maxInclusive: true,
                ruleId: "from-to-range"
              });
              i += 2;
              continue;
            }
          }

          // Pattern C: Ascending `<lower-bound> <D1> [, and/but/or] <upper-bound> <D2>` (including negated outer `not ... less than X or more than Y`)
          const loMatch = before.match(LOWER_BOUND_PREFIX_RE);
          const hiMatch = loMatch ? (between.match(UPPER_BOUND_CONNECTOR_RE) || (loMatch[1] ? between.match(/^\s*,?\s*or\s+(more\s+than|longer\s+than)\s*$/i) : null)) : null;
          if (loMatch && hiMatch) {
            const loB = endpointBounds(current.value, current.unit);
            const hiB = endpointBounds(next.value, next.unit);
            if (hiB.dPrimary + EPSILON >= loB.dPrimary) {
              const closeParen = afterNext.match(/^\s*\)/) && between.includes("(") ? afterNext.match(/^\s*\)/)[0].length : 0;
              combined.push({
                kind: "range",
                start: current.start - loMatch[0].length,
                end: next.end + closeParen,
                minValue: current.value,
                minUnit: current.unit,
                maxValue: next.value,
                maxUnit: next.unit,
                minInclusive: Boolean(loMatch[1] || loMatch[2]),
                maxInclusive: Boolean(hiMatch[1]),
                ruleId: "bounded-range"
              });
              i += 2;
              continue;
            }
          }

          // Pattern D: Descending `<upper-bound> <D_max> [and/but/or] <lower-bound> <D_min>` (or `<D_max> or less but greater than <D_min>`)
          const hiFirstMatch = before.match(UPPER_BOUND_PREFIX_RE);
          const loSecondMatch = hiFirstMatch ? between.match(LOWER_BOUND_CONNECTOR_RE) : null;
          const postOrLess = !hiFirstMatch ? between.match(/^\s+or\s+(?:less|fewer|shorter)\s*,?\s*(?:and|but)\s+(?:greater|more|longer)\s+than\s+$/i) : null;
          if ((hiFirstMatch && loSecondMatch) || postOrLess) {
            const hiB = endpointBounds(current.value, current.unit);
            const loB = endpointBounds(next.value, next.unit);
            if (hiB.dPrimary + EPSILON >= loB.dPrimary && !(Math.abs(hiB.dPrimary - loB.dPrimary) < EPSILON)) {
              combined.push({
                kind: "range",
                start: hiFirstMatch ? current.start - hiFirstMatch[0].length : current.start,
                end: next.end,
                minValue: next.value,
                minUnit: next.unit,
                maxValue: current.value,
                maxUnit: current.unit,
                minInclusive: postOrLess ? false : Boolean(loSecondMatch[1]),
                maxInclusive: postOrLess ? true : Boolean(hiFirstMatch[1] || hiFirstMatch[2]),
                ruleId: "bounded-range-desc"
              });
              i += 2;
              continue;
            }
          }
        }
      }

      // 2. Check compound multi-unit duration (`four years and one day`, `three years, three months, and fifteen days`, `two years and 120 days`, `12 weeks and 6 days`)
      // Strictly descending unit rank (`yr > mo > wk > d > hr > min`), joined ONLY by `and` or `, ` / `, and ` (never `or` and never across periods/clauses!).
      if (
        i + 1 < rawItems.length &&
        rawItems[i + 1].kind === "duration" &&
        !current.ordinal &&
        !rawItems[i + 1].ordinal &&
        current.ruleId !== "shared-unit-list" &&
        UNIT_RANK[current.unit] > UNIT_RANK[rawItems[i + 1].unit]
      ) {
        const parts = [current];
        let cursor = i + 1;
        while (
          cursor < rawItems.length &&
          rawItems[cursor].kind === "duration" &&
          !rawItems[cursor].ordinal &&
          UNIT_RANK[parts.at(-1).unit] > UNIT_RANK[rawItems[cursor].unit]
        ) {
          const gap = text.slice(parts.at(-1).end, rawItems[cursor].start);
          const validJoin = parts.length === 1
            ? /^\s+and\s+$|^\s*,\s*(?:and\s+)?$/i.test(gap)
            : /^\s*,\s*and\s+$|^\s+and\s+$/i.test(gap);
          if (!validJoin) break;
          // Make sure the second part isn't a rate (`4 years and 20 hours per week`) or age (`18 years and 6 months of age`)
          const afterNext = text.slice(rawItems[cursor].end, Math.min(text.length, rawItems[cursor].end + 20));
          if (/^\s*(?:of\s+age\b|old\b|per\s+|a\s+(?:day|week|month|year)\b)/i.test(afterNext)) break;
          // Make sure the first part wasn't followed by a separate prepositional target (`for 4 years and 30 days after...` -> check if preceded by `period of` or `for` without conflicting preposition)
          if (/^\s+(?:before|after|prior\s+to|following|from)\b/i.test(afterNext) && /\b(?:before|after|prior\s+to)\b/i.test(text.slice(Math.max(0, current.start - 25), current.start))) {
            // both share the same temporal direction, e.g. `four years and one day prior to filing`
          }
          parts.push(rawItems[cursor]);
          cursor += 1;
        }
        // Reject if the whole compound is an age (`eighteen years and six months` in Selective Service / J-1 age rules!)
        if (parts.length > 1) {
          const compoundStart = parts[0].start, compoundEnd = parts.at(-1).end;
          if (!isAgeContext(text, compoundStart, compoundEnd, parts[0].unit)) {
            combined.push({
              kind: "compound",
              start: compoundStart,
              end: compoundEnd,
              parts: parts.map(p => ({ value: p.value, unit: p.unit })),
              ruleId: "compound-duration"
            });
            i = cursor;
            continue;
          } else {
            // Whole compound was an age (`eighteen years and six months` after `age of`): skip all its parts!
            i = cursor;
            continue;
          }
        }
      }

      combined.push(current);

      // 3. Check immediately following anaphoric `at least N of which` (`five years, at least two of which`, `ten years' residence ..., at least five of which`)
      // Requiring an explicit quantifier (`at least`, `not less than`, etc.) captures residency/presence sub-durations while excluding non-duration counts (`3 consecutive days, one of which must be a Sunday`).
      const tailLimit = i + 1 < rawItems.length ? Math.min(rawItems[i + 1].start, current.end + 110) : Math.min(text.length, current.end + 110);
      const tail = text.slice(current.end, tailLimit);
      const ofWhichGate = tail.match(/^[^.;]{0,75}?,\s*(?:(?:at\s+least|not\s+less\s+than|no\s+less\s+than|not\s+more\s+than|no\s+more\s+than)\s+)/i);
      if (ofWhichGate && !/[.;]/.test(ofWhichGate[0])) {
        const candidateOffset = current.end + ofWhichGate[0].length;
        const tokIdx = tokens.findIndex(t => t.start === candidateOffset);
        if (tokIdx >= 0 && !(mask[candidateOffset] & 1)) {
          const anaphoricNum = readProseNumber(text, tokens, tokIdx);
          if (anaphoricNum && !anaphoricNum.indefiniteArticle && !anaphoricNum.ordinal) {
            const afterAnaphoric = text.slice(anaphoricNum.end, Math.min(text.length, anaphoricNum.end + 18));
            const ofWhichMatch = afterAnaphoric.match(/^\s+of\s+which\b/i);
            if (ofWhichMatch) {
              combined.push({
                kind: "duration",
                start: anaphoricNum.start,
                end: anaphoricNum.end + ofWhichMatch[0].length,
                value: anaphoricNum.value,
                unit: current.unit,
                modifiers: [],
                ordinal: false,
                ruleId: "anaphoric-of-which"
              });
            }
          }
        }
      }

      i += 1;
    }
    return combined;
  }

  // --- Fixed-Date Extraction (`time:fixed` & `time:YYYY-YYYY`) ---

  function validYear(value) {
    const n = Number(value);
    return Number.isInteger(n) && n >= 1750 && n <= 2100 ? n : 0;
  }

  function scanFixedDates(text, mask) {
    const rawDates = [];
    const occupied = new Uint8Array(text.length);
    const claim = (start, end) => {
      for (let i = start; i < end; i += 1) if (occupied[i]) return false;
      for (let i = start; i < end; i += 1) occupied[i] = 1;
      return true;
    };

    // 1. Explicit `Month DD, YYYY` / `Month DD of YYYY` (plus coordinated trailing years `May 1, 1984, 1985, and 1986` and lowercase month in USLM headings `september 30, 1986`)
    const mdyRe = new RegExp(`\\b(${MONTH_PATTERN})\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,\\s*|\\s+of\\s+)(1[789]\\d{2}|20\\d{2})((?:\\s*,\\s*(?:1[789]\\d{2}|20\\d{2}))*(?:\\s*,?\\s*(?:and|or)\\s+(?:1[789]\\d{2}|20\\d{2})))?\\b`, "gi");
    for (const m of text.matchAll(mdyRe)) {
      if (m[1] === "may" && !/,/.test(m[0])) continue;
      const start = m.index, end = start + m[0].length, day = Number(m[2]), year = validYear(m[3]);
      if (!year || day < 1 || day > 31 || rangeMasked(mask, start, end, 3)) continue;
      if (!claim(start, end)) continue;
      if (m[4]) {
        const firstEnd = start + m[0].indexOf(m[3]) + 4;
        rawDates.push({ start, end: firstEnd, startYear: year, endYear: year, ruleId: "date-mdy" });
        for (const ym of m[4].matchAll(/\b(1[789]\d{2}|20\d{2})\b/g)) {
          const y = validYear(ym[1]);
          if (y) rawDates.push({ start: firstEnd + ym.index, end: firstEnd + ym.index + 4, startYear: y, endYear: y, ruleId: "date-mdy-list" });
        }
      } else {
        rawDates.push({ start, end, startYear: year, endYear: year, ruleId: "date-mdy" });
      }
    }

    // 2. `Nth day of Month[,] [YYYY]` (e.g. `17th day of November 1880`, `15th day of May`)
    const nthOfMonthRe = new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)\\s+day\\s+of\\s+(${MONTH_PATTERN})(?:,?\\s*(1[789]\\d{2}|20\\d{2}))?\\b`, "gi");
    for (const m of text.matchAll(nthOfMonthRe)) {
      const start = m.index, end = start + m[0].length, day = Number(m[1]), year = m[3] ? validYear(m[3]) : 0;
      if (day < 1 || day > 31 || rangeMasked(mask, start, end, 3)) continue;
      if (claim(start, end)) rawDates.push({ start, end, startYear: year, endYear: year, ruleId: year ? "date-nth-month-year" : "date-nth-month-recurring" });
    }

    // 3. `DD[th] Month YYYY` (e.g. `1 March 1991` in `18 U.S.C. 841(o)`, `18th May 1872` in `8 U.S.C. 2`)
    const dmyRe = new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(${FULL_MONTH_PATTERN})\\s+(1[789]\\d{2}|20\\d{2})\\b`, "g");
    for (const m of text.matchAll(dmyRe)) {
      const start = m.index, end = start + m[0].length, day = Number(m[1]), year = validYear(m[3]);
      if (!year || day < 1 || day > 31 || rangeMasked(mask, start, end, 3)) continue;
      if (claim(start, end)) rawDates.push({ start, end, startYear: year, endYear: year, ruleId: "date-dmy" });
    }

    // 4. `Month YYYY` and shared-year coordinated months (`January to March 2024`, `November and December 2023`)
    const myRe = new RegExp(`\\b(?:(${FULL_MONTH_PATTERN})\\s+(?:to|through|and|or|[-–—])\\s+)?(${MONTH_PATTERN}),?\\s+(1[789]\\d{2}|20\\d{2})\\b`, "g");
    for (const m of text.matchAll(myRe)) {
      const start = m.index, end = start + m[0].length, year = validYear(m[3]);
      if (!year || rangeMasked(mask, start, end, 3)) continue;
      // Guard `"May 1996"` where lowercase `"may"` is modal verb! Require capitalized month word.
      if (m[2] === "may" || m[2][0] !== m[2][0].toUpperCase()) continue;
      if (claim(start, end)) rawDates.push({ start, end, startYear: year, endYear: year, ruleId: "date-month-year" });
    }

    // 5. Fiscal / Calendar / Taxable / Program / Rate / Award year ranges, lists, and single years:
    const fyType = "(?:(?:fiscal|calendar|taxable|program|rate|award|payment)\\s+years?(?:\\s*\\(FYs?\\))?|FYs?)";
    const fyAnchor = "(?:the\\s+(?:end|(?:first|second|third|fourth)\\s+quarter)\\s+of\\s+)?";
    const fyExplicitSpanRe = new RegExp(`\\b(?:from|between|for|beginning\\s+with)\\s+${fyAnchor}${fyType}\\s+(1[789]\\d{2}|20\\d{2})\\s+(?:to|through|and(?:\\s+ending\\s+with)?)\\s+${fyAnchor}${fyType}\\s+(1[789]\\d{2}|20\\d{2})\\b`, "gi");
    for (const m of text.matchAll(fyExplicitSpanRe)) {
      const start = m.index, end = start + m[0].length, y1 = validYear(m[1]), y2 = validYear(m[2]);
      if (!y1 || !y2 || y2 < y1 || rangeMasked(mask, start, end, 3)) continue;
      if (claim(start, end)) rawDates.push({ start, end, startYear: y1, endYear: y2, ruleId: "date-fy-range" });
    }

    // Abbreviated pre-unit academic/award year span (`1993-94 award year` in `34 CFR 676.21(a)`)
    const abbrAwardYearRe = /\b(1[89]\d{2}|20\d{2})\s*[-–—]\s*(\d{2})\s+(?:fiscal|calendar|taxable|program|rate|award|academic|school)\s+years?\b/gi;
    for (const m of text.matchAll(abbrAwardYearRe)) {
      const start = m.index, end = start + m[0].length, y1 = validYear(m[1]);
      if (!y1 || rangeMasked(mask, start, end, 3)) continue;
      const century = Math.floor(y1 / 100) * 100;
      let y2 = century + Number(m[2]);
      if (y2 < y1) y2 += 100;
      if (y2 - y1 <= 5 && claim(start, end)) rawDates.push({ start, end, startYear: y1, endYear: y2, ruleId: "date-fy-range" });
    }

    const fyRangeRe = new RegExp(`\\b${fyType}\\s+(1[789]\\d{2}|20\\d{2})\\s*(?:[-–—]|\\s+through\\s+|\\s+to\\s+|\\s+and\\s+)\\s*(1[789]\\d{2}|20\\d{2})(?=\\b|[A-Z])`, "gi");
    for (const m of text.matchAll(fyRangeRe)) {
      const start = m.index, end = start + m[0].length, y1 = validYear(m[1]), y2 = validYear(m[2]);
      if (!y1 || !y2 || y2 < y1 || rangeMasked(mask, start, end, 3)) continue;
      const isAnd = /\band\b/i.test(m[0]);
      if (claim(start, end)) {
        if (isAnd && y2 - y1 > 1) {
          const y1Idx = m[0].indexOf(m[1]), y2Idx = m[0].lastIndexOf(m[2]);
          rawDates.push({ start, end: start + y1Idx + 4, startYear: y1, endYear: y1, ruleId: "date-fy-pair" });
          rawDates.push({ start: start + y2Idx, end, startYear: y2, endYear: y2, ruleId: "date-fy-pair" });
        } else {
          rawDates.push({ start, end, startYear: y1, endYear: y2, ruleId: "date-fy-range" });
        }
      }
    }

    const fyListRe = new RegExp(`\\b${fyType}\\s+(1[789]\\d{2}|20\\d{2})((?:\\s*,\\s*(?:1[789]\\d{2}|20\\d{2}))+(?:\\s*,?\\s*(?:and|or)\\s*(?:1[789]\\d{2}|20\\d{2}))?|\\s+(?:or|and)\\s+(?:1[789]\\d{2}|20\\d{2}))(?=\\b|[A-Z])`, "gi");
    for (const m of text.matchAll(fyListRe)) {
      const start = m.index, end = start + m[0].length;
      if (rangeMasked(mask, start, end, 3)) continue;
      if (!claim(start, end)) continue;
      for (const ym of m[0].matchAll(/(1[789]\d{2}|20\d{2})(?=\b|[A-Z])/g)) {
        const y = validYear(ym[1]);
        if (y) rawDates.push({ start: start + ym.index, end: start + ym.index + 4, startYear: y, endYear: y, ruleId: "date-fy-list" });
      }
    }

    const fySingleRe = /\b(?:(?:fiscal|calendar|taxable|program|rate|award|payment)\s+years?(?:\s*\(FYs?\))?|FYs?|fiscal)\s+(?:(1[789]\d{2}|20\d{2})|['\u2019](\d{2}))(?=\b|[A-Z])/gi;
    for (const m of text.matchAll(fySingleRe)) {
      const start = m.index, end = start + m[0].length;
      if (rangeMasked(mask, start, end, 3)) continue;
      const year = m[1] ? validYear(m[1]) : (Number(m[2]) >= 50 ? 1900 + Number(m[2]) : 2000 + Number(m[2]));
      if (!year) continue;
      if (claim(start, end)) rawDates.push({ start, end, startYear: year, endYear: year, ruleId: "date-fy" });
    }

    // 6. Explicit year-only ranges and temporal year cutoffs:
    const yearRangeRe = /\b(?:between\s+|from\s+|for\s+|in\s+|during\s+|years?\s+)?(1[89]\d{2}|20\d{2})\s+(?:through|to)\s+(1[89]\d{2}|20\d{2})\b|\bbetween\s+(1[89]\d{2}|20\d{2})\s+and\s+(1[89]\d{2}|20\d{2})\b/gi;
    for (const m of text.matchAll(yearRangeRe)) {
      const start = m.index, end = start + m[0].length;
      const y1 = validYear(m[1] || m[3]), y2 = validYear(m[2] || m[4]);
      if (!y1 || !y2 || y2 < y1 || y2 - y1 > 100 || rangeMasked(mask, start, end, 3)) continue;
      if (claim(start, end)) rawDates.push({ start, end, startYear: y1, endYear: y2, ruleId: "date-year-range" });
    }

    // Mixed `<YYYY> to <Month DD, YYYY>` start year (`from 1904 to September 30, 1979`, `effective 1926 to February 8, 1958`)
    const mixedStartYearRe = new RegExp(`\\b(?:from|effective|between)\\s+(1[789]\\d{2}|20\\d{2})(?=\\s+(?:to|through|and)\\s+${MONTH_PATTERN}\\s+\\d{1,2})`, "gi");
    for (const m of text.matchAll(mixedStartYearRe)) {
      const yearIdx = m[0].lastIndexOf(m[1]);
      const start = m.index + yearIdx, end = start + 4, year = validYear(m[1]);
      if (!year || rangeMasked(mask, start, end, 3)) continue;
      if (claim(start, end)) rawDates.push({ start, end, startYear: year, endYear: year, ruleId: "date-year-cutoff" });
    }

    const temporalYearListRe = /\b(?:during|in|for|years?)\s+(1[789]\d{2}|20\d{2})((?:\s*,\s*(?:1[789]\d{2}|20\d{2}))*(?:\s*,?\s*(?:and|or)\s+(?:1[789]\d{2}|20\d{2})))\b/gi;
    for (const m of text.matchAll(temporalYearListRe)) {
      const start = m.index, end = start + m[0].length;
      if (rangeMasked(mask, start, end, 3)) continue;
      if (!claim(start, end)) continue;
      for (const ym of m[0].matchAll(/\b(1[789]\d{2}|20\d{2})\b/g)) {
        const y = validYear(ym[1]);
        if (y) rawDates.push({ start: start + ym.index, end: start + ym.index + 4, startYear: y, endYear: y, ruleId: "date-year-list" });
      }
    }

    // `<YYYY> and subsequent/succeeding/following/later years` (`2018 and subsequent years` in 42 U.S.C. 1395ww)
    const subsequentYearsRe = /\b(1[789]\d{2}|20\d{2})\s+and\s+(?:subsequent|succeeding|following|later)\s+(?:(?:fiscal|calendar|taxable|program|rate|award|payment)\s+)?years?\b/gi;
    for (const m of text.matchAll(subsequentYearsRe)) {
      const start = m.index, end = start + 4, year = validYear(m[1]);
      if (!year || rangeMasked(mask, start, end, 3)) continue;
      if (claim(start, end)) rawDates.push({ start, end, startYear: year, endYear: year, ruleId: "date-year-cutoff" });
    }

    const temporalYearRe = /\b(?:prior\s+to|before|after|since|during|until|through|in\s+calendar\s+year|in\s+the\s+year|for\s+the\s+year|by\s+the\s+year|in\s+year|beginning\s+in|beginning\s+with|ending\s+in|(?:fiscal|calendar|taxable|program|rate|award|payment)\s+year\s+is|compared\s+to|in)\s+(1[789]\d{2}|20\d{2})\b|\bfrom\s+(1[789]\d{2}|20\d{2})\s+onward\b|\b(?:factor|rate|amount|index|limit)(?:\s+under\s+[^.;,()]{1,36})?\s+for\s+(19\d{2}|20\d{2})\b/gi;
    for (const m of text.matchAll(temporalYearRe)) {
      const yStr = m[1] || m[2] || m[3];
      const yIdx = m[0].lastIndexOf(yStr);
      const start = m.index + yIdx, end = start + 4, year = validYear(yStr);
      if (!year || rangeMasked(mask, m.index, m.index + m[0].length, 3)) continue;
      if (/^compared\s+to/i.test(m[0]) && !/^\s+levels?\b/i.test(text.slice(end, Math.min(text.length, end + 12)))) continue;
      // Guard `"in 1952"` vs `"in 1910.120"` CFR/USC decimals or `"in 1910(a)"` subsections (WITHOUT rejecting sentence-final `.`!)
      const after = text.slice(end, Math.min(text.length, end + 10));
      if (/^\.\d|^\.[A-Za-z]|^\(|^\s*(?:U\.?S\.?C|C\.?F\.?R|Stat\.|F\.?\s*R\.?\b)/i.test(after)) continue;
      if (claim(start, end)) rawDates.push({ start, end, startYear: year, endYear: year, ruleId: "date-year-cutoff" });
    }

    // 7. Recurring yearless calendar dates (`October 1`, `May 1`, `March 30`, `June 30.`) for `time:fixed`:
    const recurringRe = new RegExp(`\\b(${FULL_MONTH_PATTERN})\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b`, "g");
    for (const m of text.matchAll(recurringRe)) {
      const start = m.index, end = start + m[0].length, day = Number(m[2]);
      if (day < 1 || day > 31 || rangeMasked(mask, start, end, 3)) continue;
      const after = text.slice(end, Math.min(text.length, end + 12));
      if (/^\.\d|^\.[A-Za-z]|^\(|^\s*,\s*\d{4}/.test(after)) continue;
      if (m[1] === "May" && /^\s+(?:or\s+more\b|of\s+the\s+following\b)/i.test(after)) continue;
      if (claim(start, end)) rawDates.push({ start, end, startYear: 0, endYear: 0, ruleId: "date-recurring-md" });
    }

    // Sort and combine adjacent two-sided date spans into multi-year ranges!
    rawDates.sort((a, b) => a.start - b.start || a.end - b.end);
    const merged = [];
    let idx = 0;
    while (idx < rawDates.length) {
      const cur = rawDates[idx];
      // Shared-year start date (`after May 26 and before July 1, 1924` -> `f|1924|1924`; `January 1, through December 31, 1995` -> `f|1995|1995`)
      if (
        idx + 1 < rawDates.length &&
        cur.startYear === 0 &&
        cur.ruleId === "date-recurring-md" &&
        rawDates[idx + 1].startYear > 0
      ) {
        const nxt = rawDates[idx + 1];
        const gap = text.slice(cur.end, nxt.start);
        if (/^\s*,?\s*(?:through|to|until|[-–—])\s*$|^\s*,?\s*and\s+(?:before|prior\s+to|ending(?:\s+on)?)\s+$/i.test(gap)) {
          merged.push({
            start: cur.start,
            end: nxt.end,
            startYear: nxt.startYear,
            endYear: Math.max(nxt.startYear, nxt.endYear),
            ruleId: "date-span-range"
          });
          idx += 2;
          continue;
        }
      }
      if (
        idx + 1 < rawDates.length &&
        cur.startYear > 0 &&
        rawDates[idx + 1].startYear >= cur.startYear
      ) {
        const nxt = rawDates[idx + 1];
        const gap = text.slice(cur.end, nxt.start);
        const before = text.slice(Math.max(0, cur.start - 36), cur.start);
        const isSpan =
          /^\s*,?\s*(?:through|to|until|[-–—])\s*$/i.test(gap) ||
          (/^\s*,?\s*and\s+(?:ending|ended)\s+(?:on\s+)?$/i.test(gap) && /\b(?:beginning|starting|commencing|began|on)\s+(?:on\s+)?$/i.test(before)) ||
          (/^\s*,?\s*and\s+(?:before|prior\s+to)\s+$/i.test(gap) && /\b(?:after|on\s+or\s+after|since|subsequent\s+to)\s+$/i.test(before)) ||
          (/^\s*,?\s*and\s+$/i.test(gap) && /\b(?:between|from)\s+$/i.test(before));
        if (isSpan) {
          merged.push({
            start: cur.start,
            end: nxt.end,
            startYear: cur.startYear,
            endYear: Math.max(cur.endYear, nxt.endYear),
            ruleId: "date-span-range"
          });
          idx += 2;
          continue;
        }
      }
      merged.push(cur);
      idx += 1;
    }

    return merged.map(d => ({
      kind: "fixed",
      start: d.start,
      end: d.end,
      startYear: d.startYear,
      endYear: d.endYear,
      ruleId: d.ruleId
    }));
  }

  function itemToMention(text, item) {
    let target;
    if (item.kind === "duration") target = { kind: "duration", value: item.value, unit: item.unit };
    else if (item.kind === "compound") target = { kind: "compound", parts: item.parts };
    else if (item.kind === "range") target = {
      kind: "range",
      minValue: item.minValue,
      minUnit: item.minUnit,
      maxValue: item.maxValue,
      maxUnit: item.maxUnit,
      minInclusive: item.minInclusive !== false,
      maxInclusive: item.maxInclusive !== false
    };
    else if (item.kind === "fixed") target = { kind: "fixed", startYear: item.startYear, endYear: item.endYear };
    const targetKey = formatTargetKey(target);
    return {
      start: item.start,
      end: item.end,
      text: text.slice(item.start, item.end),
      target,
      targetKey,
      ruleId: item.ruleId || "deterministic"
    };
  }

  function applyManualResolutions(text, mentions, resolutions, context) {
    if (!Array.isArray(resolutions) || !resolutions.length || !context?.sourceId) return mentions;
    const matching = resolutions.filter(entry =>
      entry.sourceId === context.sourceId &&
      (entry.sourceField || "text") === (context.sourceField || "text")
    );
    if (!matching.length) return mentions;
    const textHash = sha256Hex ? sha256Hex(text) : null;
    let output = [...mentions];
    for (const entry of matching) {
      if (textHash && entry.sourceTextSha256 && entry.sourceTextSha256 !== textHash) continue;
      if (text.slice(entry.start, entry.end) !== entry.text) continue;
      if (entry.action === "suppress" || entry.action === "replace-span") {
        output = output.filter(item => !(item.start < entry.end && item.end > entry.start));
      }
      if (entry.action === "add" || entry.action === "replace-span") {
        for (const rawTarget of entry.targets || []) {
          const target = typeof rawTarget === "string" ? parseTargetKey(rawTarget) : rawTarget;
          const targetKey = formatTargetKey(target);
          output.push({
            start: entry.start,
            end: entry.end,
            text: text.slice(entry.start, entry.end),
            target,
            targetKey,
            ruleId: "manual-resolution",
            resolutionId: entry.id
          });
        }
      }
    }
    return output.sort((a, b) => a.start - b.start || a.end - b.end);
  }

  function extractTimeMentions(text, context = {}) {
    const input = String(text || "");
    if (!input.trim()) return [];
    if (context.noteType === "source-credit" || context.sourceField === "sourceCredit") return [];
    const mask = buildExclusionMask(input, context);
    const fixedDates = scanFixedDates(input, mask);
    for (const fd of fixedDates) {
      for (let i = fd.start; i < fd.end; i += 1) mask[i] |= 1;
    }
    const tokens = tokenizeProse(input);
    const rawDurations = scanRawDurations(input, tokens, mask);
    const durations = combineDurationStructures(input, rawDurations, tokens, mask);

    const combined = [...fixedDates, ...durations];
    combined.sort((a, b) => a.start - b.start || a.end - b.end);
    const mentions = combined.map(item => itemToMention(input, item));
    return applyManualResolutions(input, mentions, context.resolutions, context);
  }

  // --- Corpus Attachment & Updater Maintenance ---

  function timeProperty(field) {
    return field === "text" ? "times" : `${field}Times`;
  }

  function annotateHostField(host, field, sourceId, resolutions, stats, extraContext = {}) {
    const value = host?.[field];
    if (typeof value !== "string" || !value.trim()) return;
    const property = timeProperty(field);
    const mentions = extractTimeMentions(value, { sourceId, sourceField: field, resolutions, ...extraContext });
    if (mentions.length) {
      host[property] = mentions;
      stats.fields += 1;
      stats.mentions += mentions.length;
    } else {
      delete host[property];
    }
  }

  function annotateStatuteSection(section, titlePrefix, resolutions, stats) {
    const baseId = `${titlePrefix}-${section.section}`;
    annotateHostField(section, "heading", baseId, resolutions, stats);
    annotateHostField(section, "preamble", baseId, resolutions, stats);
    // Intentionally skip `section.sourceCredit`: enactment credits are bibliographic citations, not operative dates.
    const walk = (nodes, path = []) => {
      for (const node of nodes || []) {
        const nextPath = [...path, ...(node.label ? [String(node.label)] : [])];
        const nodeId = nextPath.length ? `${baseId}-${nextPath.join("-")}` : baseId;
        annotateHostField(node, "heading", nodeId, resolutions, stats);
        annotateHostField(node, "text", nodeId, resolutions, stats);
        annotateHostField(node, "continuation", nodeId, resolutions, stats);
        walk(node.children, nextPath);
      }
    };
    walk(section.body);
    (section.notes || []).forEach((note, idx) => {
      if (note?.role === "crossHeading") return;
      const noteId = `${baseId}-note-${idx + 1}`;
      annotateHostField(note, "heading", noteId, resolutions, stats);
      // Respect `note.bodyStart` so repeated leading headings aren't double-counted if outside search slice,
      // while keeping offsets relative to `note.text` (matching `references` on `note.text`!).
      annotateHostField(note, "text", noteId, resolutions, stats);
    });
    (section.houseEditorialFootnotes || []).forEach((note, idx) => {
      annotateHostField(note, "text", `${baseId}-footnote-${idx + 1}`, resolutions, stats);
    });
  }

  function annotateCfrRecord(record, resolutions, stats) {
    const baseId = `cfr-${record.id}`;
    annotateHostField(record, "heading", baseId, resolutions, stats);
    const walkBlocks = (blocks, blockPath = [], inheritedNoteType = null) => {
      let inExample = false;
      for (let i = 0; i < (blocks || []).length; i += 1) {
        const block = blocks[i];
        if (!block || typeof block !== "object") continue;
        const pathKey = [...blockPath, i].join("-");
        const blockId = `${baseId}-${pathKey}`;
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
          continue;
        }
        if (type === "p" && block.k === "citation") {
          delete block.xTimes;
          continue;
        }
        if (type === "table") {
          annotateHostField(block, "caption", blockId, resolutions, stats, { noteType: inheritedNoteType, isExampleBlock: inExample });
          for (let r = 0; r < (block.rows || []).length; r += 1) {
            for (let c = 0; c < (block.rows[r] || []).length; c += 1) {
              const cell = block.rows[r][c];
              annotateHostField(cell, "x", `${blockId}-cell-${r}-${c}`, resolutions, stats, { noteType: inheritedNoteType, isExampleBlock: inExample });
            }
          }
          continue;
        }
        annotateHostField(block, "x", blockId, resolutions, stats, { noteType: inheritedNoteType, isExampleBlock: inExample });
      }
    };
    walkBlocks(record.blocks);
  }

  function buildSourceLookup(corpus) {
    const map = new Map();
    const recordField = (id, field, host) => {
      if (typeof host?.[field] === "string") map.set(`${id}\u0000${field}`, host[field]);
    };
    const walkStatute = (section, prefix) => {
      const baseId = `${prefix}-${section.section}`;
      recordField(baseId, "heading", section);
      recordField(baseId, "preamble", section);
      const walk = (nodes, path = []) => {
        for (const node of nodes || []) {
          const nextPath = [...path, ...(node.label ? [String(node.label)] : [])];
          const nodeId = nextPath.length ? `${baseId}-${nextPath.join("-")}` : baseId;
          recordField(nodeId, "heading", node);
          recordField(nodeId, "text", node);
          recordField(nodeId, "continuation", node);
          walk(node.children, nextPath);
        }
      };
      walk(section.body);
      (section.notes || []).forEach((note, idx) => {
        const noteId = `${baseId}-note-${idx + 1}`;
        recordField(noteId, "heading", note);
        recordField(noteId, "text", note);
      });
      (section.houseEditorialFootnotes || []).forEach((note, idx) => {
        recordField(`${baseId}-footnote-${idx + 1}`, "text", note);
      });
    };
    for (const section of corpus?.title8?.sections || []) walkStatute(section, "usc");
    for (const title of corpus?.referencedUsc?.titles || []) {
      for (const section of title.sections || []) walkStatute(section, `usc-${title.number}`);
    }
    const walkCfr = record => {
      const baseId = `cfr-${record.id}`;
      recordField(baseId, "heading", record);
      const walkBlocks = (blocks, blockPath = []) => {
        for (let i = 0; i < (blocks || []).length; i += 1) {
          const block = blocks[i];
          if (!block || typeof block !== "object") continue;
          const pathKey = [...blockPath, i].join("-");
          const blockId = `${baseId}-${pathKey}`;
          if (block.t === "note") { walkBlocks(block.blocks, [...blockPath, i, "blocks"]); continue; }
          if (block.t === "table") {
            recordField(blockId, "caption", block);
            for (let r = 0; r < (block.rows || []).length; r += 1) {
              for (let c = 0; c < (block.rows[r] || []).length; c += 1) {
                recordField(`${blockId}-cell-${r}-${c}`, "x", block.rows[r][c]);
              }
            }
            continue;
          }
          recordField(blockId, "x", block);
        }
      };
      walkBlocks(record.blocks);
    };
    for (const section of corpus?.cfr?.sections || []) walkCfr(section);
    for (const appendix of corpus?.cfr?.appendices || []) walkCfr(appendix);
    return map;
  }

  function validateTimeMentionResolutions(corpus, options = {}) {
    const manifest = corpus?.timeMentionResolutions;
    if (!manifest) return { valid: true, count: 0 };
    const allowPartial = options?.allowPartialCorpus === true;
    const entries = manifest.resolutions || [];
    const seen = new Set();
    const bySource = new Map();
    const lookup = corpus ? buildSourceLookup(corpus) : null;
    const stale = [];
    for (const entry of entries) {
      if (!entry.id || seen.has(entry.id)) throw new Error(`Duplicate or missing time resolution id: ${entry.id || "(empty)"}`);
      seen.add(entry.id);
      if (!entry.reason || typeof entry.reason !== "string") throw new Error(`Time resolution ${entry.id} requires a written reason.`);
      if (!["replace-span", "add", "suppress"].includes(entry.action)) throw new Error(`Time resolution ${entry.id} has invalid action ${entry.action}.`);
      if (!Number.isInteger(entry.start) || !Number.isInteger(entry.end) || entry.end <= entry.start || entry.start < 0) {
        throw new Error(`Time resolution ${entry.id} has invalid span [${entry.start}, ${entry.end}].`);
      }
      const field = entry.sourceField || "text";
      const spanGroupKey = `${entry.sourceId}\u0000${field}\u0000${entry.sourceTextSha256 || ""}`;
      const existingSpans = bySource.get(spanGroupKey) || [];
      for (const prior of existingSpans) {
        if (entry.start < prior.end && entry.end > prior.start) {
          throw new Error(`Overlapping time-mention resolutions: ${prior.id} [${prior.start}, ${prior.end}] and ${entry.id} [${entry.start}, ${entry.end}] on ${entry.sourceId}.${field}.`);
        }
      }
      existingSpans.push(entry);
      bySource.set(spanGroupKey, existingSpans);

      if (lookup && lookup.size > 0) {
        const sourceText = lookup.get(`${entry.sourceId}\u0000${field}`);
        if (typeof sourceText !== "string") {
          if (!allowPartial) stale.push(`${entry.id} (missing ${entry.sourceId}.${field})`);
          continue;
        }
        if (sha256Hex && entry.sourceTextSha256 !== sha256Hex(sourceText)) {
          stale.push(`${entry.id} (SHA-256 mismatch on ${entry.sourceId}.${field})`);
          continue;
        }
        if (sourceText.slice(entry.start, entry.end) !== entry.text) {
          stale.push(`${entry.id} (span [${entry.start}, ${entry.end}] != "${entry.text}")`);
          continue;
        }
      }
      for (const target of entry.targets || []) parseTargetKey(typeof target === "string" ? target : formatTargetKey(target));
    }
    if (stale.length) {
      throw new Error(`Stale time-mention resolutions: ${stale.join("; ")}`);
    }
    return { valid: true, count: entries.length };
  }

  function applyGeneratedTimeMentions(corpus) {
    validateTimeMentionResolutions(corpus);
    const resolutions = corpus?.timeMentionResolutions?.resolutions || [];
    const stats = { fields: 0, mentions: 0, detectorVersion: DETECTOR_VERSION };
    for (const section of corpus?.title8?.sections || []) annotateStatuteSection(section, "usc", resolutions, stats);
    for (const title of corpus?.referencedUsc?.titles || []) {
      for (const section of title.sections || []) annotateStatuteSection(section, `usc-${title.number}`, resolutions, stats);
    }
    for (const section of corpus?.cfr?.sections || []) annotateCfrRecord(section, resolutions, stats);
    for (const appendix of corpus?.cfr?.appendices || []) annotateCfrRecord(appendix, resolutions, stats);
    corpus.timeMentionMetadata = {
      schemaVersion: 1,
      detectorVersion: DETECTOR_VERSION,
      fields: stats.fields,
      mentions: stats.mentions,
      manualResolutions: resolutions.length
    };
    return stats;
  }

  // Incremental CFR regeneration for INASearch-Updater.js when live eCFR updates run in browser.
  function applyCfrTimeMentions(corpus, changedParts = null) {
    const resolutions = corpus?.timeMentionResolutions?.resolutions || [];
    const filter = changedParts instanceof Set ? changedParts : Array.isArray(changedParts) ? new Set(changedParts) : null;
    const stats = { changedParts: filter ? [...filter] : [], fields: 0, mentions: 0, detectorVersion: DETECTOR_VERSION };
    const matchesPart = record => !filter || filter.has(record.partId || `${record.title}:${String(record.section || "").split(".")[0]}`);
    const packHost = corpus?.timeMentionPacking ? makeIncrementalPacker(corpus) : null;
    for (const section of corpus?.cfr?.sections || []) {
      if (!matchesPart(section)) continue;
      annotateCfrRecord(section, resolutions, stats);
      if (packHost) packHost(section);
    }
    for (const appendix of corpus?.cfr?.appendices || []) {
      if (!matchesPart(appendix)) continue;
      annotateCfrRecord(appendix, resolutions, stats);
      if (packHost) packHost(appendix);
    }
    return stats;
  }

  const PACKED_PROPERTY_CODES = Object.freeze({
    times: "t",
    continuationTimes: "c",
    headingTimes: "h",
    preambleTimes: "p",
    xTimes: "x",
    captionTimes: "k"
  });

  function makeIncrementalPacker(corpus) {
    const targets = corpus.timeMentionPacking.targets || (corpus.timeMentionPacking.targets = []);
    const indexMap = new Map(targets.map((value, idx) => [value, idx]));
    const targetIndex = key => {
      if (!indexMap.has(key)) { indexMap.set(key, targets.length); targets.push(key); }
      return indexMap.get(key);
    };
    const visit = node => {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) { node.forEach(visit); return; }
      const packed = {};
      for (const [prop, code] of Object.entries(PACKED_PROPERTY_CODES)) {
        if (!Array.isArray(node[prop]) || !node[prop].length) continue;
        let prevEnd = 0;
        packed[code] = node[prop].map(item => {
          const delta = item.start - prevEnd;
          const len = item.end - item.start;
          prevEnd = item.end;
          return `${delta},${len},${targetIndex(item.targetKey || formatTargetKey(item.target))}`;
        }).join(";");
        delete node[prop];
      }
      if (Object.keys(packed).length) node._tm = packed;
      else delete node._tm;
      Object.values(node).forEach(visit);
    };
    return visit;
  }

  return Object.freeze({
    DETECTOR_VERSION,
    PACKED_PROPERTY_CODES,
    UNIT_ALIASES,
    formatTargetKey,
    parseTargetKey,
    pointRepresentations,
    timeTargetMatches,
    parseTimeQuery,
    parseSingleTimeQuery,
    readTimeOperand,
    matchImplicitTimeAt,
    extractTimeMentions,
    validateTimeMentionResolutions,
    applyGeneratedTimeMentions,
    applyCfrTimeMentions
  });
});
