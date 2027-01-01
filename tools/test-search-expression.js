'use strict';
const assert = require('node:assert/strict');
const occurrence = require('../src/INASearch-Occurrence');
const query = require('../src/INASearch-Query');
const atom = (value, mode='substring', kind='word') => ({type:'atom',kind,value,mode});
const and = (...children) => ({type:'and',children});
const or = (...children) => ({type:'or',children});
const not = child => ({type:'not',child});
const corpus = {corpusVersion:'expression-fixture', title8:{sections:[{id:'8-1227',section:'1227',heading:'Test',body:[{label:'a',children:[{label:'1',text:'alpha café  6-year (6) 16 60 6.5 214.6'},{label:'2',text:'beta gamma'}]},{label:'b',children:[{label:'1',text:'alpha beta gamma'},{label:'2',text:'delta'}]}]}]},inaCrosswalk:[{inaSection:'237',uscSection:'1227',localSection:'1227'}],cfr:{sections:[],parts:[],appendices:[]}};
const projection = occurrence.buildProjection(corpus);
const run = (expression,common) => query.search(projection,{type:'search',expression,common,clauses:[]},{plan:{expression,branches:[{kind:'law',scopes:[]}],citationScopes:[]}});
const command = require('../src/INASearch-Command');
const applicationCases=['alpha','(alpha beta)','alpha beta'].map(input=>{
  const ast=command.parseCommand(input);
  const options={contentKind:'law',authorities:['ina'],plan:{queryVersion:3,expression:ast.expression,branches:undefined}};
  const result=query.search(projection,ast,options);
  assert(result.totalOccurrences>0,`Application plan failed for ${input}`);
  assert(result.sections.every(section=>section.authority==='ina'));
  return {ast,options,result};
});
const annotationFragment={...projection.fragments.find(fragment=>fragment.text.startsWith('alpha')),id:'annotation-application-plan',contentKind:'annotations'};
const annotationProjection={...projection,fragments:[...projection.fragments,annotationFragment]};
assert.equal(query.search(annotationProjection,applicationCases[0].ast,{...applicationCases[0].options,contentKind:'annotations'}).totalOccurrences,1,'fast-path normalization preserves annotation content domain');
assert.equal(query.search(projection,applicationCases[0].ast,{...applicationCases[0].options,authorities:['cfr']}).totalOccurrences,0,'fast-path normalization preserves the requested authority');
const paths = result => result.materializeOccurrences({limit:100}).rows.map(r=>r.path.join('/'));
assert.deepEqual(paths(run(atom('alpha'))),['a/1','b/1']);
assert.equal(run(and(atom('alpha'),atom('beta'))).totalGroups,1);
assert.deepEqual(run(and(atom('alpha'),atom('beta')),{levels:{ina:'section'}}).sections.flatMap(s=>s.groups.map(g=>g.path)),[['a'],['b','1']]);
assert.equal(run({type:'one',children:[atom('alpha'),atom('beta'),atom('gamma')]}).totalGroups,1,'three true alternatives must be excluded');
assert.deepEqual(paths(run(and(atom('alpha'),not(atom('beta'))))),['a/1']);
assert.equal(run(atom('6','word')).totalOccurrences,2,'whole numbers use Unicode word boundaries');
assert.equal(run(atom('cafe  6','substring','phrase')).totalOccurrences,1);
assert.equal(run(atom('cafe 6','substring','phrase')).totalOccurrences,0,'quoted whitespace stays literal');
const scope = path => ({type:'in',value:'237',resolved:{valid:true,family:'usc',sectionIds:new Set(['8-1227']),pathsBySection:new Map([['8-1227',path]])}});
assert.deepEqual(paths(run(and(atom('alpha'),not(scope(['a']))))),['b/1']);
assert.deepEqual(paths(run(or(and(scope(['a']),atom('beta')),and(scope(['b']),atom('delta'))))),['a/2','b/2']);
assert(run(not(atom('alpha'))).materializeOccurrences({limit:100}).rows.every(r=>r.snippet.parts.every(p=>!p.match)));
assert.deepEqual(paths(run(or(and(atom('alpha'),atom('delta')),atom('gamma')))),['a/2','b/1'],'failed alternatives contribute no evidence');
assert.equal(run(not(or(not(atom('alpha')),not(atom('beta')))),{levels:{ina:'section'}}).totalGroups,2,'De Morgan conjunction retains positive requirements');
assert.deepEqual(paths(run(not(or(not(atom('alpha')),not(atom('beta')))),{levels:{ina:'section'}})),paths(run(and(atom('alpha'),atom('beta')),{levels:{ina:'section'}})));
assert.equal(query.matchAtom('ab',{kind:'phrase',value:'a-b'}).length,0,'punctuation is still a separator');
assert.equal(query.matchAtom('a  b',{kind:'phrase',value:' '}).length,2,'a whitespace-only quote matches literal spaces');
const annotation = require('../src/INASearch-Annotations');
const selectedText='alpha café  6-year (6) 16 60 6.5 214.6';
const personal={highlights:[{id:'selection',segments:[{id:'piece',association:{family:'usc',title:8,start:{unit:'1227',path:['a','1']}},anchor:annotation.quoteAnchor(selectedText,0,5)}]}]};
const mixed=or(and({type:'in',value:'highlights-exact'},atom('alpha')),atom('delta'));
const mixedResult=query.search(projection,{expression:mixed},{plan:{expression:mixed},personal});
assert.deepEqual(paths(mixedResult),['a/1','b/2'],'exact highlighted domains remain branch local');
assert.equal(mixedResult.materializeOccurrences({limit:10}).rows[0].snippet.parts.map(part=>part.text).join(''),'alpha');

assert.equal(query.matchAtom('a,b',{kind:'phrase',value:'a b'}).length,0,'punctuation cannot supply entered whitespace');
assert.equal(query.matchAtom('a\tb',{kind:'phrase',value:'a b'}).length,0,'tabs cannot satisfy a quoted literal space');
assert.equal(query.matchAtom('a  b',{kind:'phrase',value:'a b'}).length,0,'repeated spaces are preserved');
assert.equal(query.previewText('alpha gamma',{expression:or(and(atom('alpha'),atom('delta')),atom('gamma'))}).flatMap(snippet=>snippet.parts).filter(part=>part.match).map(part=>part.text).join(''),'gamma','preview excludes failed alternatives');
assert.deepEqual(paths(run(atom('alpha'),{levels:{ina:'section'}})),paths(run(atom('alpha'))),'single requirement keeps deepest results');
assert.equal(run(atom(' ','substring','phrase')).totalOccurrences,selectedText.split(' ').length-1+3,'whitespace-only quotes are searchable');
assert.equal(query.matchAtom('Café, air',{kind:'phrase',value:'cafe air'}).length,1,'quoted text preserves accent and adjacent punctuation normalization');
assert.equal(query.matchAtom('Café air',{kind:'phrase',value:'cafe, air'}).length,1,'query punctuation adjacent to literal whitespace stays optional');
const negativeCorpus=structuredClone(corpus);
negativeCorpus.title8.sections[0].body=[{label:'a',heading:'president',text:'alpha'},{label:'b',text:'alpha'},{label:'c',text:'plain'}];
const negativeProjection=occurrence.buildProjection(negativeCorpus);
const negativeAst=command.parseCommand('(alpha beta) -president');
const negativeOptions={plan:{queryVersion:3,expression:negativeAst.expression}};
assert.deepEqual(paths(query.search(negativeProjection,negativeAst,negativeOptions)),['b'],'negative-only heading evidence must veto a positive fragment in the same candidate');
const pureNegativeAst=command.parseCommand('-president');
assert(paths(query.search(negativeProjection,pureNegativeAst,{plan:{expression:pureNegativeAst.expression}})).includes('c'),'pure negation retains candidates without textual hits');
const optionalNegativeAst=command.parseCommand('(alpha -president)');
assert(paths(query.search(negativeProjection,optionalNegativeAst,{plan:{expression:optionalNegativeAst.expression}})).includes('c'),'a successful negative alternative retains candidates without textual hits');
for(const type of ['or','one']) {
  const scopedAlternative=and(atom('alpha'),{type,children:[scope(['c']),atom('absent')]});
  const scopeEvidenceResult=query.search(negativeProjection,{expression:scopedAlternative,common:{levels:{ina:'section'}}},{plan:{expression:scopedAlternative}});
  assert.equal(scopeEvidenceResult.totalGroups,1,`${type} scope-only alternative must retain a no-hit source provision inside the candidate`);
  assert.equal(scopeEvidenceResult.totalOccurrences,2,'scope-only truth must not manufacture highlighted evidence');
  assert.deepEqual(scopeEvidenceResult.sections[0].groups[0].path,[],'scope-only alternative must use its actual common ancestor');
}
const overlapCorpus=structuredClone(corpus);
overlapCorpus.title8.sections[0].body=[{label:'a',text:'banana'}];
const overlapAst=command.parseCommand('"ana"');
const overlapResult=query.search(occurrence.buildProjection(overlapCorpus),overlapAst,{plan:{queryVersion:3,expression:overlapAst.expression}});
assert.deepEqual(overlapResult.materializeOccurrences({limit:10}).rows.map(row=>[row.snippet.matchStart,row.snippet.matchEnd]),[[1,4],[3,6]],'search count and lazy source spans preserve quoted overlaps');
assert.deepEqual(query.matchAtom('banana',{kind:'phrase',value:'ana'}).map(hit=>[hit.start,hit.end]),[[1,4],[3,6]],'quoted substrings retain overlapping starts');
assert.deepEqual(query.matchAtom('a a a',{kind:'phrase',value:'a a'}).map(hit=>[hit.start,hit.end]),[[0,3],[2,5]],'literal multiword phrases retain overlaps');
assert.deepEqual(query.matchAtom('𐐀𐐀𐐀',{kind:'phrase',value:'𐐀𐐀'}).map(hit=>[hit.start,hit.end]),[[0,4],[2,6]],'overlap starts respect Unicode code points and source offsets');
const phraseCorpus={corpusVersion:'or-snippets-fixture',title8:{sections:[]},inaCrosswalk:[],cfr:{parts:[],appendices:[],sections:[{
  id:'8:103.2',title:8,section:'103.2',heading:'Procedure',blocks:[
    {t:'p',a:'(a)',x:'An agency may reject or deny a request.'},
    {t:'p',a:'(b)',x:'An agency may deny a late request.'}
  ]
}]}};
const phraseProjection=occurrence.buildProjection(phraseCorpus);
const phraseSearch=(input,preferences={})=>{
  const ast=command.parseCommand(input);
  assert.equal(ast.status,'valid');
  const resolve=node=>{
    if(node.type==='in' && node.value==='103.2')node.resolved={valid:true,family:'cfr',sectionIds:new Set(['8:103.2'])};
    node.children?.forEach(resolve);
    if(node.child)resolve(node.child);
  };
  resolve(ast.expression);
  const options={plan:{expression:ast.expression},...preferences};
  return {ast,options,result:query.search(phraseProjection,ast,options)};
};
const phraseCases=[
  ['("may reject or deny" OR "may reject" OR "may deny")',['may reject or deny','may reject','may deny']],
  ['in:103.2 ("may reject or deny" OR "may reject" OR "may deny")',['may reject or deny','may reject','may deny']],
  ['in:103.2 (agency OR request)',['agency','request','agency','request']],
  ['in:103.2 ("may reject" OR "may deny") -absent',['may reject','may deny']]
].map(([input,matches])=>{
  const entry=phraseSearch(input,{suppressContainedMatches:false}), rows=entry.result.materializeOccurrences({limit:100}).rows;
  assert.equal(entry.result.totalOccurrences,matches.length,`OR occurrence count: ${input}`);
  assert.deepEqual(rows.map(row=>row.snippet.parts.filter(part=>part.match).map(part=>part.text).join('')),matches);
  assert(rows.every(row=>row.snippets.length===1 && row.evidence.length===0),`Each OR hit must show only its own snippet: ${input}`);
  assert(rows.every(row=>!row.grouped),'OR alternatives do not require a shared ancestor');
  assert.deepEqual(entry.result.materializeOccurrences({start:1,limit:1}).rows,[rows[1]],'paging preserves the individual OR hit');
  return entry;
});
const phraseAnd=phraseSearch('in:103.2 "may reject" "may deny" common:section').result;
assert.equal(phraseAnd.totalOccurrences,2,'AND retains both required matches');
assert.equal(phraseAnd.totalGroups,1,'AND keeps its common ancestor group');
assert(phraseAnd.materializeOccurrences().rows.every(row=>row.grouped && row.commonPath.length===0),'AND evidence stays grouped at the qualifying ancestor');
const coveredQuery='in:103.2 ("may reject or deny" OR "may reject" OR "may deny")';
const covered=phraseSearch(coveredQuery).result;
assert.equal(covered.totalOccurrences,2,'Covered shorter matches are hidden by default');
assert.equal(covered.sections[0].totalOccurrences,2,'Section totals count visible matches');
assert(covered.hierarchy.every(node=>node.totalOccurrences===2),'Hierarchy totals count visible matches');
assert.deepEqual(covered.materializeOccurrences().rows.map(row=>row.snippet.parts.filter(part=>part.match).map(part=>part.text).join('')),['may reject or deny','may deny']);
assert.equal(covered.materializeOccurrences({start:1,limit:1}).rows[0].path.join('/'),'b','Pagination follows visible matches');
assert.equal(phraseSearch('in:103.2 "may reject or deny" "may reject"').result.totalOccurrences,1,'Display suppression runs after AND qualification');
const visibleMatches=(text,expression,options={})=>{
  const fixture=structuredClone(phraseCorpus);
  fixture.cfr.sections[0].blocks=[{t:'p',a:'(a)',x:text}];
  const result=query.search(occurrence.buildProjection(fixture),{expression},{plan:{expression},...options});
  return result.materializeOccurrences({limit:100}).rows.map(row=>text.slice(row.snippet.matchStart,row.snippet.matchEnd));
};
const phrase=value=>atom(value,'substring','phrase');
assert.deepEqual(visibleMatches('banana banana',or(phrase('banana'),phrase('ana'),phrase('na'))),['banana','banana'],'Nested terms retain the longest match at each location');
assert.deepEqual(visibleMatches('banana',or(phrase('ana'),phrase('nan'))),['ana','nan','ana'],'Partial overlaps remain separate hits');
assert.deepEqual(visibleMatches('Café, air café',or(phrase('cafe air'),atom('cafe'))),['Café, air','café'],'Mixed source and normalized offsets preserve separate shorter matches');
assert.deepEqual(visibleMatches('  alpha — beta alpha  ',or(phrase('alpha — beta'),atom('alpha'))),['alpha — beta','alpha'],'Mixed coordinates account for leading and collapsed separators');
assert.deepEqual(visibleMatches('Xalpha betay Xalpha betay',or(phrase('alpha beta'),atom('alpha'))),['alpha beta','alpha beta'],'Phrase boundaries inside words retain their exact positions');
assert.deepEqual(visibleMatches('alpha beta alpha beta',or(phrase('alpha beta'),phrase('beta alpha'),atom('alpha'))),['alpha beta','beta alpha','alpha beta'],'Overlapping longer phrases remain visible in mixed coordinates');
assert.deepEqual(visibleMatches(' alpha alpha',or(phrase(' alpha'),atom('alpha'))),[' alpha',' alpha'],'Whitespace-sensitive boundaries use exact source spans');
assert.deepEqual(visibleMatches('alpha beta\u037a',or(atom('alpha-beta'),phrase('beta\u037a'))),['alpha beta','beta\u037a'],'A letter that normalizes to a separator must not turn partial overlap into containment');
assert.deepEqual(visibleMatches('may reject or deny',or(and(phrase('may reject or deny'),atom('absent')),phrase('may reject'))),['may reject'],'An unsuccessful longer branch cannot hide a successful shorter match');
assert.deepEqual(visibleMatches('may reject or deny',and(phrase('may reject'),not(phrase('may reject or deny')))),[],'Suppression does not change negation');
phraseCases.push(phraseSearch(coveredQuery));
Promise.all(applicationCases.map(async ({ast,options,result})=>{
  const asynchronous=await query.searchAsync(projection,ast,options);
  assert.deepEqual(asynchronous.materializeOccurrences({limit:100}),result.materializeOccurrences({limit:100}),'application plan sync/async parity');
}).concat(phraseCases.map(async ({ast,options,result})=>{
  const asynchronous=await query.searchAsync(phraseProjection,ast,options);
  assert.deepEqual(asynchronous.materializeOccurrences({limit:100}),result.materializeOccurrences({limit:100}),'OR snippets retain sync/async parity');
}))).then(()=>console.log('PASS nested expression semantics, source domains, literal whitespace and deepest groups')).catch(error=>{console.error(error);process.exitCode=1;});
