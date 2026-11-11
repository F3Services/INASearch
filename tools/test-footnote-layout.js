#!/usr/bin/env node
"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs"), vm = require("node:vm");
const functionSource = require("./test-function-source");
const template = fs.readFileSync(require.resolve("../src/INASearch.template.html"), "utf8");
const profileContext = { window: {} };
vm.runInNewContext(fs.readFileSync(require.resolve("../src/INASearch-Profile.js"), "utf8"), profileContext);
assert.equal(profileContext.window.INA_SEARCH_PROFILE.preferences.footnotesAfterCitation, false, "Fresh profiles retain original footnote placement");
const runtime = vm.createContext({ Map, WeakMap, Set, escapeHtml: String, cfrFootnoteBindingCache: new WeakMap() });
for (const name of ["cfrFootnoteBindings", "cfrFootnoteId", "footnoteContainingUnit", "referenceTargetVisible"]) vm.runInContext(functionSource(template, name), runtime);
const paragraph = (text, number) => ({ t: "p", x: text + number, r: [{ x: text }, { x: number, s: "sup" }] });
const first = paragraph("First ", "1"), second = paragraph("Second ", "1"), raw = paragraph("Exponent ", "2");
const section = { id: "8:test", blocks: [first, { t: "footnote", x: "1 First note" }, second, { t: "footnote", x: "1 Second note" }, raw] };
const bindings = runtime.cfrFootnoteBindings(section);
assert.equal(bindings.get(first)[0].targetPath.join("."), "1", "Repeated labels bind to their own adjacent source note");
assert.equal(bindings.get(second)[0].targetPath.join("."), "3");
assert.equal(bindings.get(raw), undefined, "Unassociated numeric superscripts remain noninteractive");
assert.equal(bindings.get(first)[0].start, 6, "Marker offsets preserve source text");
const suffix = paragraph("Fish products ", "131a");
assert.equal(runtime.cfrFootnoteBindings({id:"suffix",blocks:[suffix,{t:"footnote",x:"131a Treaty note. 132 [Reserved]"}]}).get(suffix)?.[0].targetPath.join("."), "1", "Exact alphanumeric source markers retain their adjacent note identity");
const compound = { t: "p", x: "A1 B2", r: [{x:"A"},{x:"1",s:"sup"},{x:" B"},{x:"2",s:"sup"}] };
const nested = { id: "nested", blocks: [{t:"note",blocks:[compound,{t:"footnote",x:"1 One"},{t:"footnote",x:"2 Two"}]}] };
assert.deepEqual(Array.from(runtime.cfrFootnoteBindings(nested).get(compound), b => b.targetPath.join(".")), ["0.1","0.2"]);
const ambiguous = {id:"ambiguous",blocks:[first,{t:"footnote",x:"1 A"},{t:"footnote",x:"1 B"}]};
assert.equal(runtime.cfrFootnoteBindings(ambiguous).get(first), undefined, "Ambiguous source labels are never guessed");
const sectionHost = {}, outer = {dataset:{legalCitationSelect:"usc"}}, inline = {dataset:{legalCitationSelect:"usc"}};
assert.equal(runtime.footnoteContainingUnit({closest: () => inline}, sectionHost), inline, "The nearest run-in unit wins over an aggregate selection");
const scope = {dataset:{legalCitationSelect:"cfr"}};
const row = {dataset:{legalCitationSelect:"cfr"},closest: () => scope};
assert.equal(runtime.footnoteContainingUnit({closest: () => row}, sectionHost), scope, "Native footnotes follow the complete canonical CFR unit, including its continuation rows");
const viewport = {innerHeight:800,innerWidth:1000}; runtime.window = viewport;
runtime.getComputedStyle = () => ({overflowX:"visible",overflowY:"visible",visibility:"visible"});
const rect = (top,bottom,left=10,right=900) => ({top,bottom,left,right,width:right-left,height:bottom-top});
const element = {isConnected:true,hidden:false,parentElement:null,getClientRects:()=>[{}],getBoundingClientRect:()=>rect(30,100)};
assert.equal(runtime.referenceTargetVisible(element),true);
element.getBoundingClientRect=()=>rect(801,900);
assert.equal(runtime.referenceTargetVisible(element),false,"Offscreen destinations receive no frame");
element.getBoundingClientRect=()=>rect(30,100);
element.parentElement={hidden:false,parentElement:null,getBoundingClientRect:()=>rect(200,600)};
runtime.getComputedStyle = el => ({overflowX:"visible",overflowY:el===element?"visible":"auto",visibility:"visible"});
assert.equal(runtime.referenceTargetVisible(element),false,"Pane clipping excludes destinations outside the pane viewport");
element.parentElement=null; element.hidden=true;
assert.equal(runtime.referenceTargetVisible(element),false);
console.log("Footnote layout, structural bindings, and reference visibility checks passed.");
// Native rendering keeps text byte-for-byte while adding namespaced markers.
runtime.linkifyCfrText = (text, refs, start=0, end=text.length) => text.slice(start,end);
runtime.cfrSectionIdMap = new Map();
vm.runInContext(functionSource(template,"renderCfrStyledRange"),runtime);
const rendered = runtime.renderCfrStyledRange(first,0,first.x.length,null,{footnoteSection:section,footnoteNamespace:"pane-one"});
assert.equal(rendered.replace(/<[^>]*>/g,""),first.x);
assert.match(rendered,/id="pane-one-cfr-footnote-8%3Atest-1-reference-0-6"/);
assert.match(rendered,/href="#pane-one-cfr-footnote-8%3Atest-1"/);
const plain = runtime.renderCfrStyledRange(first,0,first.x.length,null,{footnoteSection:section,referenceTextOnly:true});
assert.doesNotMatch(plain,/<a|\bid=/,"Read-only legal previews do not introduce duplicate or actionable marker IDs");
const oldBinding = runtime.cfrFootnoteBindings(section).get(first)[0];
section.blocks = [first,{t:"footnote",x:"1 Updated note"}];
assert.notEqual(runtime.cfrFootnoteBindings(section).get(first)[0].target,oldBinding.target,"Replacing source blocks invalidates render-only associations");
runtime.INASearchCfrHierarchy = require("../src/INASearch-CFR-Hierarchy");
runtime.INA_SEARCH_INSERTIONS = require("../src/INASearch-Insertions");
runtime.componentTokens = value => Array.from(String(value||"").matchAll(/\(([^)]+)\)/g),m=>m[1]);
runtime.canonicalPath = path => path.map(part=>`(${part})`).join("");
runtime.pathStartsWith = (a,b) => b.every((part,i)=>a[i]===part);
runtime.sameBlockPath = (a,b) => JSON.stringify(a)===JSON.stringify(b);
runtime.cfrDefinitionContext = () => ({});
for(const name of ["cfrBodySegments","insertedCfrTextRanges","insertedCfrBlockHtml","cfrExcerptFootnoteHtml","insertedCfrExcerptHtml"])vm.runInContext(functionSource(template,name),runtime);
const regulation = {id:"8:1.1",title:8,section:"1.1",blocks:[
  {t:"p",x:"(a) Intro 1",a:"(a)",u:[{a:"(a)",s:0,e:3}],r:[{x:"(a) Intro "},{x:"1",s:"sup"}]},
  {t:"footnote",x:"1 Explanation"},
  {t:"p",x:"Continuation",c:"(a)"},
  {t:"p",x:"(1) Child",a:"(a)(1)",u:[{a:"(a)(1)",s:0,e:3}]},
  {t:"p",x:"(b) Sibling",a:"(b)",u:[{a:"(b)",s:0,e:3}]}
]};
const excerpt = runtime.insertedCfrExcerptHtml({section:regulation,path:["a"]},false,false,"excerpt-one");
assert.equal((excerpt.match(/Intro/g)||[]).length,1,"Scope rendering consumes each source text range once");
assert.equal((excerpt.match(/1 Explanation/g)||[]).length,1,"Each excerpt has one source footnote instance");
assert.match(excerpt,/data-cfr-excerpt-scope/);
assert(excerpt.includes("Continuation")&&excerpt.includes("Child")&&!excerpt.includes("Sibling"));
assert.match(excerpt,/href="#excerpt-one-cfr-footnote-8%3A1.1-1"/);
const ids=Array.from(excerpt.matchAll(/\bid="([^"]+)"/g),m=>m[1]);
assert.equal(ids.length,new Set(ids).size,"Excerpt marker and note IDs are distinct");
const preview=runtime.insertedCfrExcerptHtml({section:regulation,path:["a"]},false,true);
assert.doesNotMatch(preview,/data-footnote-marker/);
assert.equal((preview.match(/1 Explanation/g)||[]).length,1);
const childOnly=runtime.insertedCfrExcerptHtml({section:regulation,path:["a","1"]},false,false,"child-only");
assert(!childOnly.includes("Explanation")&&!childOnly.includes("Intro"),"A clipped child excerpt does not append unrelated parent footnotes");
console.log("Footnote rendering, cache replacement, excerpt scope and source-identity checks passed.");
// History anchors follow source rows across a footnote layout change, independent
// of the old search-bar citation and canonical parent shared by continuations.
const historyRoot = {}, scrolls = [];
const historyWindow = {scrollBy: value=>scrolls.push(value)};
const historyRow = (top,physical) => ({dataset:{cfrBlockPath:physical},closest:()=>null,getClientRects:()=>[{}],getBoundingClientRect:()=>({top})});
const earlier=historyRow(-500,"2"), reading=historyRow(105,"5");
Object.assign(runtime,{window:historyWindow,els:{detail:historyRoot},statuteReadingLine:()=>100,
  legalReaderAnchors:()=>[earlier,reading].map(element=>({element,kind:"cfr",path:["a"],occurrenceBlockPath:[2]})),
  $$:()=>[]});
for(const name of ["readerPositionLine","captureReaderPositionAnchor","restoreReaderPositionAnchor"])vm.runInContext(functionSource(template,name),runtime);
const saved=runtime.captureReaderPositionAnchor();
reading.getBoundingClientRect=()=>({top:405});
assert.equal(runtime.restoreReaderPositionAnchor({readingAnchor:saved},historyRoot,historyWindow),true);
assert.equal(scrolls.at(-1).top,300,"The actual continuation row, not the canonical parent's first row, restores the viewport offset");
const genericFootnote=historyRow(100,"7"), footnote={id:"inline-old",dataset:{houseFootnoteActiveReference:"excerpt-one-marker"},hidden:false,getClientRects:()=>[{}],getBoundingClientRect:()=>({top:100})};
genericFootnote.closest=()=>footnote;
runtime.legalReaderAnchors=()=>[{element:genericFootnote,kind:"cfr",path:["a"],occurrenceBlockPath:[2]}];
const mainMarker={id:"marker"}, excerptMarker={id:"excerpt-one-marker"};
runtime.$$=selector=>selector==='[id]'?[mainMarker,excerptMarker]:[footnote];
const footnoteSaved=runtime.captureReaderPositionAnchor();
assert.equal(footnoteSaved.footnoteMarkerId,"excerpt-one-marker","Footnote provenance wins over its generic inner CFR wrapper");
runtime.footnoteTarget=marker=>({getClientRects:()=>[{}],getBoundingClientRect:()=>({top:marker===excerptMarker?250:900})});
assert.equal(runtime.restoreReaderPositionAnchor({readingAnchor:footnoteSaved},historyRoot,historyWindow),true);
assert.equal(scrolls.at(-1).top,150,"An exact excerpt marker ID cannot be replaced by a suffix-matching main marker");
footnote.dataset={};
excerptMarker.getAttribute=()=>"#inline-old";
runtime.$$=selector=>selector==='[data-footnote-marker]'?[excerptMarker]:selector==='[id]'?[mainMarker,excerptMarker]:[footnote];
assert.equal(runtime.captureReaderPositionAnchor().footnoteMarkerId,"excerpt-one-marker","A manually reached footnote can follow its marker when placement hides the original note");
// A pane uses the same configured reading line for jumps and layout restoration.
const paneScroll={clientHeight:500,getBoundingClientRect:()=>({top:100,height:500}),scrollBy:value=>scrolls.push(value)};
const pane={detail:historyRoot,scrollRoot:paneScroll};
earlier.getBoundingClientRect=()=>({top:109});footnote.getBoundingClientRect=()=>({top:115});
runtime.legalReaderAnchors=()=>[{element:earlier,kind:"usc",path:["a"],occurrenceBlockPath:null}];
runtime.profile={preferences:{pageViewOffsetPercent:3}};
runtime.normalizeReadingOffsetPercent=value=>value;
const paneSaved=runtime.captureReaderPositionAnchor(pane);
assert.equal(paneSaved.footnoteMarkerId,"excerpt-one-marker","Pane layout capture follows the footnote at the configured reading line instead of the preceding row near the pane top");
assert.equal(paneSaved.offset,0);
runtime.restoreReaderPositionAnchor({readingAnchor:paneSaved},historyRoot,paneScroll);
assert.equal(scrolls.at(-1).top,135,"Restoration uses the same pane reading line as capture and citation jumps");

// Inline frames use their containing citation's gutters, including the painted
// inset of a canonical regulatory scope rather than its full-width wrapper.
const alignmentRoot = {}, alignNote = {style:{},parentElement:alignmentRoot};
const alignUnit = {isConnected:true,getClientRects:()=>[{}],classList:{contains:name=>name==='cfr-subtree'}};
alignNote.footnoteUnit=alignUnit;
runtime.$$=()=>[alignNote];
runtime.getComputedStyle=(unit,pseudo)=>pseudo?{left:'36px'}:{marginLeft:'15px',marginRight:'4px'};
vm.runInContext(functionSource(template,'alignInlineFootnotes'),runtime);
runtime.alignInlineFootnotes(alignmentRoot);
assert.equal(alignNote.style.marginLeft,'51px');
assert.equal(alignNote.style.marginRight,'4px');
runtime.getComputedStyle=(unit,pseudo)=>pseudo?{left:'18px'}:{marginLeft:'0px',marginRight:'0px'};
runtime.alignInlineFootnotes(alignmentRoot);
assert.equal(alignNote.style.marginLeft,'18px','Responsive gutters update when the reader resizes');
alignNote.parentElement=alignUnit;
runtime.alignInlineFootnotes(alignmentRoot);
assert.equal(alignNote.style.marginLeft,'18px','Notes inside a CFR group retain the citation frame inset');
alignNote.parentElement=alignmentRoot;
alignNote.footnoteUnit=alignmentRoot;
Object.assign(alignmentRoot,{isConnected:true,getClientRects:()=>[{}],classList:{contains:()=>false}});
runtime.alignInlineFootnotes(alignmentRoot);
assert.equal(alignNote.style.marginLeft,'0px','Section-level notes stay inside their existing host');

// Reverse hover follows the exact rendered note instance. Repeated markers
// within one citation all light up; another citation or pane stays independent.
const hoverClasses=()=>{const values=new Set();return {add:v=>values.add(v),remove:v=>values.delete(v),has:v=>values.has(v)};};
const hoverNote={}, otherNote={}, hoverScope={};
const repeatedMarkers=[hoverNote,hoverNote,otherNote].map(target=>({target,classList:hoverClasses()}));
runtime.$$=(selector,root)=>root===hoverScope?repeatedMarkers:[];
runtime.footnoteScope=()=>hoverScope;
runtime.footnoteTarget=marker=>marker.target;
vm.runInContext('let footnoteReferenceHover = [];',runtime);
for(const name of ['clearFootnoteReferenceHover','showFootnoteReferenceHover'])vm.runInContext(functionSource(template,name),runtime);
runtime.showFootnoteReferenceHover(hoverNote);
assert.deepEqual(repeatedMarkers.map(m=>m.classList.has('footnote-reference-hover')),[true,true,false]);
runtime.showFootnoteReferenceHover(otherNote);
assert.deepEqual(repeatedMarkers.map(m=>m.classList.has('footnote-reference-hover')),[false,false,true]);
runtime.clearFootnoteReferenceHover();
assert(repeatedMarkers.every(m=>!m.classList.has('footnote-reference-hover')),'Leaving a note clears every marker highlight');
let hoveredNote=otherNote;
runtime.document={querySelector:()=>hoveredNote,activeElement:{closest:()=>hoverNote}};
vm.runInContext(functionSource(template,'syncFootnoteReferenceHover'),runtime);
runtime.syncFootnoteReferenceHover();
assert.deepEqual(repeatedMarkers.map(m=>m.classList.has('footnote-reference-hover')),[false,false,true]);
hoveredNote=null;
runtime.syncFootnoteReferenceHover();
assert.deepEqual(repeatedMarkers.map(m=>m.classList.has('footnote-reference-hover')),[true,true,false],'Leaving a hovered note restores the note that still has keyboard focus');
runtime.document.activeElement=null;
runtime.syncFootnoteReferenceHover();
assert(repeatedMarkers.every(m=>!m.classList.has('footnote-reference-hover')));
console.log('Inline footnote alignment, resize, and exact-instance reverse hover checks passed.');

// Grouped copies keep only origin links for the markers assigned to that copy.
const originLink = (id, text) => ({ dataset: { houseFootnoteOrigin: id }, textContent: text, cloneNode() { return originLink(id, text); } });
const sourceOrigins = [originLink('marker-A', '(a)(1)(A)(i)'), originLink('marker-C', '(a)(1)(C)(ii)')];
const originSource = { querySelectorAll: () => sourceOrigins };
const originList = { hidden: false, children: [], replaceChildren(...children) { this.children = children; } };
const originNote = { dataset: { houseFootnoteActiveReference: 'marker-C' }, querySelector: () => originList };
runtime.document = { createTextNode: text => ({ textContent: text }) };
vm.runInContext(functionSource(template, 'syncGroupedFootnoteOrigins'), runtime);
runtime.syncGroupedFootnoteOrigins(originNote, originSource, new Set(['marker-A']));
assert.equal(originList.children.map(node => node.textContent).join(''), '(a)(1)(A)(i)', 'Subparagraph A must not list the marker in C');
assert.equal(originNote.dataset.houseFootnoteActiveReference, 'marker-A', 'A grouped note cannot retain another group’s active return marker');
runtime.syncGroupedFootnoteOrigins(originNote, originSource, new Set(['marker-C']));
assert.equal(originList.children.map(node => node.textContent).join(''), '(a)(1)(C)(ii)', 'Subparagraph C keeps only its own origin');
runtime.syncGroupedFootnoteOrigins(originNote, originSource, new Set(['marker-A', 'marker-C']));
assert.equal(originList.children.map(node => node.textContent).join(''), '(a)(1)(A)(i); (a)(1)(C)(ii)', 'Paragraph grouping combines both origins without losing separators');
runtime.syncGroupedFootnoteOrigins(originNote, originSource, new Set(['other-pane-marker-A']));
assert.equal(originList.children.length, 0, 'Markers from another rendered occurrence cannot qualify by suffix');
assert.equal(originList.hidden, true, 'A list with no applicable origins is hidden');
assert.equal(sourceOrigins.length, 2, 'Filtering grouped copies must leave the section list intact');
console.log('Grouped footnote origin-list filtering checks passed.');
