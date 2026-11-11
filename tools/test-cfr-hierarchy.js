#!/usr/bin/env node
"use strict";
const assert = require('assert'), fs = require('fs'), vm = require('vm');
const H = require('../src/INASearch-CFR-Hierarchy');
const box={window:{}}; vm.runInNewContext(fs.readFileSync('src/INASearch-CFR.js','utf8'),box);
const cfr=box.window.INA_SEARCH_CFR, records=[...cfr.sections,...cfr.appendices];
const template=fs.readFileSync('src/INASearch.template.html','utf8');
function declaration(name) {
 const start=template.indexOf('function '+name+'('); assert(start>=0,name);
 const parsed=require('acorn').parseExpressionAt(template,start,{ecmaVersion:'latest'});
 return template.slice(start,parsed.end);
}
const names=['parseCfr','indexedCfrSection','resolveIndexedCfrPath','compactCfrPathIndex','statutePathAliasParts','compactCandidateIdentity','romanCaseMatches','compactCandidateCasePattern','componentTokens','compactHierarchyTokens','canonicalPath','normCitationPart','cfrSectionNumberKey','compareCompactCitationPaths','romanNumeralValue','romanNumeralForValue','commonCompactCandidatePrefixLength','cfrSectionFamilyHtml','cfrParagraphNavigationSegments','cfrChildNavigationSegment','citationAmbiguityRange','citationWithStatuteInterpretation'];
const cfrSectionMap=new Map(cfr.sections.map(r=>[`${r.title}:${r.section.replace(/[^a-z0-9-]/gi,'').toLowerCase()}`,r]));
const cfrSectionsByNumber=new Map();for(const r of cfr.sections){const key=r.section.toLowerCase();if(!cfrSectionsByNumber.has(key))cfrSectionsByNumber.set(key,[]);cfrSectionsByNumber.get(key).push(r);}
const ctx={ compactCfrPathIndexes:new WeakMap(), INA_SEARCH_COMMAND:require("../src/INASearch-Command"), INASearchCfrHierarchy:H, corpus:{cfr}, cfrSectionMap,cfrSectionsByNumber, cfrSectionIdMap:new Map(cfr.sections.map(r=>[r.id,r])),parseCfrHierarchy:()=>null, cachedCfrBlockPaths:r=>H.index(r).paths, normalize:v=>String(v).toLowerCase(),escapeHtml:v=>String(v),navigationTitleCase:v=>v,truncate:v=>v,cfrPathLevelLabel:i=>String(i)};
const api=vm.runInNewContext(names.map(declaration).join('\n')+'\n({'+names.join(',')+'})',ctx);
const same=(a,b)=>assert.deepStrictEqual(JSON.parse(JSON.stringify(a)),JSON.parse(JSON.stringify(b)));
// Resolve hierarchy names against the embedded legal hierarchy, including other
// parts that have a Subpart B. The destination must preserve the supplied part.
const hierarchyNodes = new Map();
for (const record of cfr.sections) {
 const titleId = `cfr:title:${record.title}`;
 if (!hierarchyNodes.has(titleId)) hierarchyNodes.set(titleId, {id:titleId, kind:'title', number:String(record.title), authority:'cfr', children:[]});
 let parent = hierarchyNodes.get(titleId);
 for (const unit of record.hierarchy || []) {
  if (unit.type === 'title' || unit.type === 'section') continue;
  const id = `${parent.id}:${unit.type}:${unit.number}`;
  if (!hierarchyNodes.has(id)) { hierarchyNodes.set(id, {id, parentId:parent.id, kind:unit.type, number:String(unit.number), heading:unit.heading, authority:'cfr', children:[]}); parent.children.push(id); }
  parent = hierarchyNodes.get(id);
 }
 const id = `cfr:section:${record.id}`;
 hierarchyNodes.set(id, {id, parentId:parent.id, kind:'section', number:record.section, authority:'cfr', readerTarget:{id:record.id}, children:[]}); parent.children.push(id);
}
const hierarchyContext = {...ctx, authorityHierarchyNodes:hierarchyNodes, hierarchyOfficialUrl:()=>'', titleCaseTopic:value=>value, state:{citation:null}};
const hierarchyNames = ['parseCfrHierarchy','namedHierarchyUnits','hierarchyResultForUnits','hierarchyDescendants','hierarchyUnitKind','hierarchyUnitMatches','hierarchyBrowseResult','hierarchyNodeCitation','hierarchyNodeAncestors','normCitationPart','searchScopeDescriptor','isHierarchyBrowse'];
const hierarchyApi = vm.runInNewContext(hierarchyNames.map(declaration).join('\n')+'\n({parseCfrHierarchy,searchScopeDescriptor})',hierarchyContext);
const expectedSubpart = hierarchyApi.parseCfrHierarchy(20,'655.B');
assert(expectedSubpart.valid && expectedSubpart.hierarchyNodeId);
for (const spelling of ['655 subpart B','655 subpt. B','Part 655 Subpart B','pt. 655 subpt. B']) {
 const actual = hierarchyApi.parseCfrHierarchy(20,spelling);
 assert.strictEqual(actual.hierarchyNodeId, expectedSubpart.hierarchyNodeId, spelling + ': source part was lost');
 const scope = hierarchyApi.searchScopeDescriptor(actual);
 assert(scope.sectionIds.size > 0);
 assert([...scope.sectionIds].every(id=>id.startsWith('20:655.')), spelling + ': scope includes another part');
}
assert.strictEqual(hierarchyApi.parseCfrHierarchy(20,'999999 subpart B').valid,false,'An unknown part must never fall back to matching subparts elsewhere');
let canonical=0,compact=0,boundaries=0,ambiguous=0,scopes=0,shared=0;
for(const r of cfr.sections){
 for(const path of H.index(r).paths){
  const tokens=H.tokens(path);const result=api.parseCfr(r.title,r.section+path);
  assert(result.valid,`${r.id}${path}: ${result.message}`);same(result.path,tokens);canonical++;
  const spelling=tokens.join('');const indexed=api.indexedCfrSection(r.section+spelling,r.title);
  if(/^\d/.test(spelling) || (indexed && indexed.section!==r.section)){boundaries++;continue;}
  for(const spellingCase of [spelling,spelling.toLowerCase()]){
   const found=api.parseCfr(r.title,r.section+spellingCase);assert(found.valid,`${r.id} ${spellingCase}`);
   assert(H.address(found.path)===path || found.ambiguity?.options.some(option=>H.address(option.path)===path),`${r.id} ${spellingCase} => ${H.address(found.path)} expected ${path}`);compact++;
   if(found.ambiguity)ambiguous++;
  }
 }
}
// Independent forward boundary scan, without consulting the engine's parent stack.
for(const r of records){
 const rows=H.flatten(r.blocks);
 for(const node of H.index(r).nodes){
  const wanted=node.path, selected=H.scope(r,wanted,node.row.blockPath);assert(selected.length,`${r.id}${wanted}`);
  const expected=[];let active=false,done=false;
  for(const row of rows){
   if(done)break;const b=row.block, text=b.x||'';
   const markers=b.u?.length?b.u:[...(b.a?[{a:b.a,s:0}]:[])];
   const range=markers.length>1 && /\[Reserved\]/.test(text) && !markers.at(-1).a.startsWith(markers[0].a+'(');
   if(row.excluded || b.k==='citation' || /^\[(?:\d+ FR |[A-Z][^\]]* FR )/.test(text)){if(active)done=true;continue;}
   if(b.c && H.index(r).byPath.has(b.c) && active && !(b.c===wanted || b.c.startsWith(wanted+'('))){done=true;break;}
   let start=0,end=text.length;
   if(!active){
    if(row.block!==node.row.block)continue;
    const marker=markers.find(u=>u.a===wanted || node.aliases.includes(u.a));if(!marker)continue;
    start=range?0:marker.s;active=true;
   }
   const boundary=markers.find(u=>u.s>=(row.block===node.row.block?start+1:0) && !(u.a===wanted && row.block===node.row.block) && !u.a.startsWith(wanted+'(') && !(range && markers.some(marker=>marker.a===wanted || marker.a.startsWith(wanted+'('))));
   if(boundary){end=boundary.s;done=true;}
   if(end>start || b.t==='table' || b.t==='graphic')expected.push({blockPath:row.blockPath,start,end});
  }
  const actual=selected.filter(x=>x.end>x.start || x.block.t==='table' || x.block.t==='graphic').map(({blockPath,start,end})=>({blockPath,start,end}));
  try { same(actual,expected); } catch(error) { error.message = r.id + wanted + " " + error.message; throw error; } scopes++;
 }
 for(const b of r.blocks) if((b.u||[]).length>1 && /\[Reserved\]/.test(b.x||'')){
  for(const u of b.u){assert(H.scope(r,u.a).some(range=>range.block===b));shared++;}
 }
}
const s214=cfr.sections.find(r=>r.id==='8:214.2');
// Independently counted addressable paragraph groups in the October 16, 2026 renderer.
for(const [path,count] of [['(h)',661],['(h)(2)',42],['(h)(2)(i)',37],['(h)(2)(i)(A)',1]])assert.strictEqual(H.scope(s214,path).filter(r=>r.block.a).length,count,path);
const ambiguous214=api.parseCfr(8,'214.2h2ii');same(ambiguous214.path,['h','2','ii']);assert.strictEqual(ambiguous214.ambiguity.options.length,2);
same(api.parseCfr(8,'214.2h2iI').path,['h','2','i','I']);
assert.strictEqual(api.citationWithStatuteInterpretation('214.2h2ii',ambiguous214.ambiguity,ambiguous214.ambiguity.options.find(o=>o.path.at(-1)==='I')),'214.2h2iI');
for(const [input,section,path] of [['4.7','4.7',[]],['4.7a','4.7a',[]],['4.7(a)','4.7',['a']]]){const r=api.parseCfr(19,input);assert.strictEqual(r.section,section);same(r.path,path);}
assert(api.cfrSectionFamilyHtml(cfr.sections.find(r=>r.id==='19:4.7')).includes('19 CFR 4.7d'));
const letters=cfr.sections.filter(r=>/\.\d+[a-z]+$/i.test(r.section));assert.strictEqual(letters.length,54);
for(const r of letters)assert(api.parseCfr(r.title,r.section).valid,r.id);
for (const r of cfr.sections) for (const block of r.blocks) if (block.u?.length > 1 && /\[Reserved\]/.test(block.x || '')) {
 for (const marker of block.u) {
  const path=H.tokens(marker.a), menus=api.cfrParagraphNavigationSegments(r,path);
  assert(menus.at(-1).options.some(option=>H.address(option.path)===marker.a),`${r.id}${marker.a}: reserved endpoint omitted`);
 }
}
const admissions=cfr.sections.find(r=>r.id==='8:214.1');
same(H.rebindAnchor(admissions,{exact:'Is admissible;'}),null); // Repeated quote cannot identify an occurrence.
const unique=H.rebindAnchor(admissions,{exact:'Every nonimmigrant alien who applies for admission to, or an extension of stay in, the United States'});
same(unique.path,['a','3','i']);
same(H.rebindAnchor(admissions,{exact:'Text that no longer appears in the source.'}),null);
// Exercise abbreviated endpoint inheritance and range boundaries over adopted
// paragraph inventories. CFR endpoints use the real application parser.
const statutoryBox = {window:{}};
vm.runInNewContext(fs.readFileSync('src/INASearch-Corpus.js','utf8'),statutoryBox);
const ina237 = statutoryBox.window.INA_SEARCH_CORPUS.title8.sections.find(record=>record.id==='8-1227');
const statutoryPaths = [[]];
(function visit(nodes,parent=[]){for(const node of nodes||[]){const path=[...parent,String(node.label)];statutoryPaths.push(path);visit(node.children,path);}})(ina237.body);
const rangeContext = {...ctx, corpus:{cfr}, allUscSections:[ina237], isHierarchyBrowse:()=>false, cfrAssociationPaths:new WeakMap(), cfrAssociationPathOrders:new WeakMap(),
 statuteUnitPaths:()=>statutoryPaths,
 parseCitation(value) {
  const cfrMatch = value.match(/^8 CFR (.+)$/);
  if(cfrMatch)return api.parseCfr(8,cfrMatch[1]);
  const inaMatch = value.match(/^(?:INA )?237((?:\([A-Za-z0-9]+\))*)$/);
  if(!inaMatch)return null;
  const path = api.componentTokens(inaMatch[1]) || [];
  return {recognized:true, valid:statutoryPaths.some(candidate=>JSON.stringify(candidate)===JSON.stringify(path)), type:'ina', path, label:`INA 237${inaMatch[1]}`, mapping:{inaSection:'237'}, record:{item:ina237}};
 }};
const rangeNames=['parseSearchScope','searchScopeDescriptor','inferredSearchScopeEndpoint','searchScopeRange','cfrUnitPaths','componentTokens','canonicalPath','normCitationPart'];
const rangeApi=vm.runInNewContext(rangeNames.map(declaration).join('\n')+'\n({parseSearchScope})',rangeContext);
const inheritedCfrRange=rangeApi.parseSearchScope('8 CFR 214.2(h)(1)–(3)');
assert(inheritedCfrRange.valid,inheritedCfrRange.message);
assert.strictEqual(rangeApi.parseSearchScope('8 CFR 214.2(h)(1)–(bad unit)').valid,false,'Malformed abbreviated range endpoint accepted');
const inheritedPaths=[...inheritedCfrRange.pathAlternativesBySection.get('8:214.2')];
same(inheritedPaths[0],['h','1']);
assert(inheritedPaths.some(path=>JSON.stringify(path)===JSON.stringify(['h','3'])));
assert(inheritedPaths.every(path=>path[0]==='h' && ['1','2','3'].includes(path[1])), 'Abbreviated endpoint escaped the inherited paragraph');
const invalidInaRange=rangeApi.parseSearchScope('237(a)(1)-(b)(2)');
assert.strictEqual(invalidInaRange.valid,false,'INA237(b)(2) is absent from the adopted corpus and must not be inferred');
const inheritedInaRange=rangeApi.parseSearchScope('237(a)(1)-(3)');
assert(inheritedInaRange.valid,inheritedInaRange.message);
assert([...inheritedInaRange.pathAlternativesBySection.get('8-1227')].every(path=>path[0]==='a' && ['1','2','3'].includes(path[1])));
const results={canonical,compact,boundaries,ambiguous,scopes,shared,letterSuffixedSections:letters.length};
const reportIndex=process.argv.indexOf('--report');
if(reportIndex>=0)fs.writeFileSync(process.argv[reportIndex+1],JSON.stringify(results,null,2)+'\n');
console.log(results);
