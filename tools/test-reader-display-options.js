"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs"), vm = require("node:vm");
const source = require("./test-function-source");
const template = fs.readFileSync(require.resolve("../src/INASearch.template.html"), "utf8");
const app = vm.createContext({ profile: { preferences: {} }, state: {}, els: {}, focusedPaneForElement: () => null });
for (const name of ["normalizeReaderDisplayPreferences", "footnoteLayoutKey", "footnotePlacementUnit", "referenceClickAction", "handleLegalReferenceClick"])
  vm.runInContext(source(template, name), app);
const normalize = input => JSON.parse(JSON.stringify(app.normalizeReaderDisplayPreferences(input)));
assert.deepEqual(normalize({}), { footnoteGroupDepth: 0, footnotesAfterCitation: false, sameSectionReferenceAction: "jump", differentSectionReferenceAction: "jump" });
assert.equal(normalize({ footnotesAfterCitation: true }).footnoteGroupDepth, 8);
assert.equal(normalize({ footnotePlacement: "parent", footnoteParentDepth: 2 }).footnoteGroupDepth, 2, "Previously selected Paragraph migrates to Paragraph");
assert.equal(normalize({ footnotePlacement: "citation" }).footnoteGroupDepth, 8);
assert.equal(normalize({ footnoteGroupDepth: 0, footnotePlacement: "parent", footnoteParentDepth: 2 }).footnotesAfterCitation, false);
assert.equal(normalize({ footnoteGroupDepth: "2" }).footnoteGroupDepth, 2);
assert.equal(normalize({ footnoteGroupDepth: 99 }).footnoteGroupDepth, 0);
assert.notEqual(app.footnoteLayoutKey({ footnoteGroupDepth: 1 }), app.footnoteLayoutKey({ footnoteGroupDepth: 2 }), "History must detect grouping-level changes");
const scope = { dataset: {} };
const unit = (path, parent = scope, section = "8-1182") => ({ dataset: { legalCitationSelect: "usc", legalCitationSection: section, legalCitationPath: JSON.stringify(path) }, parentElement: parent });
const subsection = unit(["a"]), paragraph = unit(["a", "1"], subsection), clause = unit(["a", "1", "A", "i"], paragraph);
app.footnoteContainingUnit = () => clause;
app.profile.preferences = { footnoteGroupDepth: 2 };
assert.equal(app.footnotePlacementUnit({}, scope), paragraph, "Paragraph groups INA 212(a)(1)(A)(i) at (a)(1), never at (a)");
const otherClause = unit(["a", "1", "C", "ii"], paragraph);
app.footnoteContainingUnit = () => otherClause;
assert.equal(app.footnotePlacementUnit({}, scope), paragraph, "All markers within the same paragraph share one group");
app.footnoteContainingUnit = () => clause;
app.profile.preferences.footnoteGroupDepth = 1;
assert.equal(app.footnotePlacementUnit({}, scope), subsection);
app.profile.preferences.footnoteGroupDepth = 0;
assert.equal(app.footnotePlacementUnit({}, scope), scope);
app.profile.preferences.footnoteGroupDepth = 4;
assert.equal(app.footnotePlacementUnit({}, scope), clause, "The same level uses the citation itself");
app.profile.preferences.footnoteGroupDepth = 6;
assert.equal(app.footnotePlacementUnit({}, scope), clause, "A deeper selection cannot move the note into a descendant");
app.profile.preferences.footnoteGroupDepth = 1;
assert.equal(app.footnotePlacementUnit({}, paragraph), clause, "A clipped excerpt never borrows a parent outside its scope");
const other = unit(["a"], scope, "8-1102"); clause.parentElement = other;
assert.equal(app.footnotePlacementUnit({}, scope), clause, "A different section cannot supply the parent");
clause.parentElement = paragraph;
app.profile.preferences = { sameSectionReferenceAction: "insert", differentSectionReferenceAction: "split" };
const context = { family: "ina", title: "8", sectionNumber: "1101", resolution: "local", insertionRecord: { sourceHost: { kind: "usc", title: 8, section: "1101" } } };
assert.equal(app.referenceClickAction(context), "insert", "INA and USC names for the same section share one preference");
assert.equal(app.referenceClickAction({ ...context, sectionNumber: "1102" }), "split");
assert.equal(app.referenceClickAction({ ...context, title: "18" }), "split", "Section numbers alone do not identify a section");
assert.equal(app.referenceClickAction({ ...context, family: "cfr" }), "split");
assert.equal(app.referenceClickAction({ ...context, resolution: "official-source-only" }), "jump");
const calls = [];
Object.assign(app, { legalReferenceContextForElement: () => context, closeLegalReferencePopover: () => calls.push("close"),
  toggleLegalReferenceInsertion: () => { calls.push("insert"); return true; },
  openLegalReferenceInFocusedCitationMode: () => { calls.push("split"); return true; },
  navigateToLocalLegalReference: () => { calls.push("jump"); return true; }, safeOpen: () => calls.push("external") });
app.handleLegalReferenceClick({ dataset: {} });
assert(calls.includes("insert") && !calls.includes("jump")); calls.length = 0;
app.toggleLegalReferenceInsertion = () => false;
app.handleLegalReferenceClick({ dataset: {} });
assert(calls.includes("jump"), "Unsupported insertion falls back to existing navigation");
calls.length = 0;
app.profile.preferences.sameSectionReferenceAction = "split";
app.handleLegalReferenceClick({ dataset: {} });
assert(calls.includes("split") && !calls.includes("jump"));
let insidePane = false;
app.focusedPaneForElement = () => ({ id: "source-pane" });
app.withFocusedCitationPane = (_pane, action) => { insidePane = true; try { return action(); } finally { insidePane = false; } };
app.openLegalReferenceInFocusedCitationMode = () => { assert.equal(insidePane, false, "Split changes the whole workspace outside the source-pane state wrapper"); return true; };
app.handleLegalReferenceClick({ dataset: {} });
app.profile.preferences.sameSectionReferenceAction = "jump";
app.navigateToLocalLegalReference = () => { assert.equal(insidePane, true, "Jump remains scoped to the source pane"); return true; };
app.handleLegalReferenceClick({ dataset: {} });
const clickHandler = template.slice(template.indexOf('document.addEventListener("click", event => {\n        let clickedReference'), template.indexOf('document.addEventListener("mouseover", event => {\n        const handleReaderMouseover'));
let clickListener, highlightFocused = false, referenceDispatched = false, paneActive = false;
const reference = {}, highlight = { classList: { toggle() {} }, focus() { highlightFocused = true; } };
const clickApp = vm.createContext({ document: { addEventListener(_type, handler) { clickListener = handler; } },
  focusedPaneForElement: () => ({}),
  withFocusedCitationPane(_pane, handler) { paneActive = true; try { handler(); } finally { paneActive = false; } },
  handleLegalReferenceClick(trigger) { assert.equal(paneActive, false); assert.equal(trigger, reference); referenceDispatched = true; }
});
vm.runInContext(clickHandler, clickApp);
const clickEvent = showHighlight => ({ preventDefault() {}, target: { closest(selector) {
  if (selector === '[data-highlight-id]' && showHighlight) return highlight;
  if (selector === '[data-legal-reference]') return reference;
  return null;
} } });
clickListener(clickEvent(true));
assert(highlightFocused && !referenceDispatched, "A highlight within a reference keeps focus/delete click priority");
clickListener(clickEvent(false));
assert(referenceDispatched, "Ordinary references dispatch after the pane wrapper has finished");
const excerpt = vm.createContext({
  escapeHtml: String, uscMapping: () => null, statuteDefinitionContext: () => null,
  statuteReferenceSelection: () => ({ kind: "virtual", node: { text: "ParentChildSibling" }, segments: [
    { path: ["a", "1"], address: "(1)", contentStart: 0, contentEnd: 6 },
    { path: ["a", "1", "A"], address: "(A)", contentStart: 6, contentEnd: 11 },
    { path: ["a", "2"], address: "(2)", contentStart: 11, contentEnd: 18 }
  ] }),
  INA_SEARCH_OCCURRENCE: { statutePartFootnotes: () => [], statuteRunInPart: () => ({}) },
  linkifyStatutoryText: (text, _refs, start, end) => text.slice(start, end), statuteExcerptFootnotesHtml: () => ""
});
vm.runInContext(source(template, "insertedStatuteExcerptHtml"), excerpt);
const rendered = excerpt.insertedStatuteExcerptHtml({ section: { section: "1101" }, path: ["a", "1"] });
assert.match(rendered, /Parent<div[^>]+>.*Child<\/div><\/div><div[^>]+>.*Sibling/, "Virtual excerpt children must remain inside their rendered parent so parent-level footnotes follow all its content");
console.log("PASS reader display options: migration, parent placement, section identity and click dispatch");
