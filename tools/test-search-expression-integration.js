"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const { test } = require("node:test");
const functionSource = require("./test-function-source");
const template = fs.readFileSync(require.resolve("../src/INASearch.template.html"), "utf8");
function runtime(extra = {}) {
  const context = vm.createContext({ ...extra });
  for (const name of ["resolveStructuredQuery", "structuredSearchGroups"]) vm.runInContext(functionSource(template, name), context);
  return context;
}
test("saved containment preference reaches worker and fallback searches", async () => {
  const query = require('../src/INASearch-Query');
  const occurrence = require('../src/INASearch-Occurrence');
  const ast = require('../src/INASearch-Command').parseCommand('("may reject or deny" OR "may reject")');
  const projection = occurrence.buildProjection({title8:{sections:[]},cfr:{parts:[],appendices:[],sections:[{id:'8:103.2',title:8,section:'103.2',blocks:[{t:'p',a:'(a)',x:'An agency may reject or deny a request. It may reject another.'}]}]}});
  for (const worker of [false,true]) {
    const remote = { search:(queryAst,options)=>query.searchAsync(projection,queryAst,options), cancel(){} };
    const app = vm.createContext({ profile:{preferences:{}}, state:{},
      ensureSearchWorker:()=>worker?{createSession:()=>remote}:null,
      ensureOccurrenceProjection:async()=>projection, INA_SEARCH_QUERY:query, markFirstSearchCompleted(){} });
    vm.runInContext(functionSource(template,'createLegalOccurrenceSession'),app);
    const session = await app.createLegalOccurrenceSession();
    for (const [enabled,total] of [[undefined,2],[false,3],[true,2]]) {
      app.profile.preferences.suppressContainedMatches=enabled;
      const result=await session.search(ast,{plan:{expression:ast.expression}});
      assert.equal(result.totalOccurrences,total,`${worker?'Worker':'Fallback'} preference ${enabled}`);
    }
  }
});
test("resolves nested source and citation leaves without flattening branch domains", () => {
  const scopes = [];
  const app = runtime({ parseSearchScope(value) { scopes.push(value); return { valid: value !== '237(bad)', family: 'usc', sectionIds: new Set(['8-1227']), pathsBySection: new Map() }; } });
  const expression = { type: 'and', children: [{ type: 'or', children: [{ type: 'in', value: '237' }, { type: 'in', value: 'notes' }] }, { type: 'not', child: { type: 'in', value: '237(a)' } }, { type: 'cites', value: '212' }] };
  const plan = app.resolveStructuredQuery({ queryVersion: 3, expression });
  assert.equal(plan.queryVersion, 3);
  assert.equal(plan.expression.children[0].children[0].resolved.valid, true);
  assert.equal(plan.expression.children[1].child.resolved.valid, true);
  assert.equal(expression.children[0].children[0].resolved, undefined, 'Resolver must preserve parsed tree for reuse');
  assert.deepEqual(scopes, ['237', '237(a)', '212']);
  assert.throws(() => app.resolveStructuredQuery({ expression: { type: 'in', value: '237(bad)' } }), /237\(bad\)/);
});
test("URL changes execute recognized shared searches and ignore reader anchors", () => {
  const calls = [];
  const app = vm.createContext({ URLSearchParams, window: { location: { hash: '#search/3/word:6' } }, els: { search: { value: '', setCustomValidity() {}, reportValidity() {} } }, applySearchQuery: (...args) => calls.push(args) });
  vm.runInContext(fs.readFileSync(require.resolve('../src/INASearch-Startup.js'), 'utf8'), app);
  vm.runInContext(functionSource(template, 'applyLocationSearch'), app);
  assert.equal(app.applyLocationSearch(), true);
  assert.equal(calls[0][0], 'word:6');
  app.window.location.hash = '#p-214.2(a)';
  assert.equal(app.applyLocationSearch(), false);
  assert.equal(calls.length, 1);
  app.window.location.search = '?q=old';
  assert.equal(app.applyLocationSearch({ type: 'hashchange' }), false);
  assert.equal(app.applyLocationSearch({ type: 'popstate' }), false, 'Browser popstate for a reader hash must not replay a legacy query');
  assert.equal(calls.length, 1);
  app.window.location.hash = '#20cfr655.B';
  assert.equal(app.applyLocationSearch({ type: 'popstate' }), true);
  assert.equal(calls.at(-1)[0], '20cfr655.B', 'Back/Forward must restore a recognized fragment ahead of q');
  app.window.location.hash = '';
  assert.equal(app.applyLocationSearch({ type: 'popstate' }), true);
  assert.equal(calls.at(-1)[0], 'old', 'Back/Forward to a legacy query without a fragment must still work');
});

test("personal notes share nested boolean, exact-one, negation, word and phrase semantics", () => {
  const query = require('../src/INASearch-Query');
  const command = require('../src/INASearch-Command');
  const app = vm.createContext({ INA_SEARCH_QUERY: query, associationMatchesCitationScope: (_association, scope) => scope?.valid === true, storedTargetsMatchCitationScope: () => false });
  vm.runInContext(functionSource(template, 'annotationExpressionMatch'), app);
  const check = (text, expression) => app.annotationExpressionMatch({ text, textReferences: { spans: [] } }, null, command.parseCommand(expression).expression);
  assert.equal(check('6-year eligibility', 'in:notes word:6 -word:16').matched, true);
  assert.equal(check('16 eligibility', 'in:notes word:6').matched, false);
  assert.equal(check('alpha beta gamma', 'in:notes ((alpha beta gamma))').matched, false);
  assert.equal(check('alpha', 'in:notes ((alpha beta gamma))').matched, true);
  assert.equal(check('alpha beta', 'in:notes -(alpha beta)').matched, false);
  assert.equal(check('alpha  beta', 'in:notes "alpha  beta"').matched, true);
  assert.equal(check('alpha beta', 'in:notes "alpha  beta"').matched, false);
  const selected = check('alpha beta', 'in:notes (alpha (beta gamma))');
  assert.equal(selected.matched, true);
  assert(selected.evidence.size > 0);
  const association = { family: 'usc' };
  const atom = { type: 'atom', kind: 'word', value: 'alpha' };
  const scope = { type: 'in', value: '237', resolved: { valid: true } };
  const note = { text: 'alpha' };
  assert.equal(app.annotationExpressionMatch(note, association, { type: 'and', children: [scope, atom] }).matched, false);
  assert.equal(app.annotationExpressionMatch(note, association, { type: 'and', children: [scope, { type: 'in', value: 'notes' }, atom] }).matched, true);
  assert.equal(app.annotationExpressionMatch(note, association, { type: 'or', children: [{ type: 'and', children: [scope, atom] }, { type: 'and', children: [{ type: 'in', value: 'notes' }, { ...atom, value: 'beta' }] }] }).matched, false);
});

test("common ancestor cell opens its precise group and keeps evidence separate", () => {
  const app = vm.createContext({ escapeHtml: value => String(value).replace(/&/g, '&amp;').replace(/"/g, '&quot;') });
  vm.runInContext(functionSource(template, 'occurrenceCommonCellHtml'), app);
  const row = { grouped: true, groupId: 'g1', commonCitation: 'INA 237(a)', commonReaderCommand: '8 USC 1227(a)' };
  assert.match(app.occurrenceCommonCellHtml(row, null), /data-occurrence-group-open="8 USC 1227\(a\)"/);
  assert.match(app.occurrenceCommonCellHtml(row, null), />INA 237\(a\)<\/button>/);
  assert.doesNotMatch(app.occurrenceCommonCellHtml(row, row), /<button/);
});

test("changing Common preserves literal whitespace inside quoted terms", () => {
  const app = vm.createContext({ INA_SEARCH_COMMAND: require('../src/INASearch-Command') });
  vm.runInContext(functionSource(template, 'commandWithoutCommonModifiers'), app);
  assert.equal(app.commandWithoutCommonModifiers('common:section "  alpha\t\t beta  "'), '"  alpha\t\t beta  "');
  assert.equal(app.commandWithoutCommonModifiers('in:INA common:section "  alpha\t\t beta  "'), 'in:INA "  alpha\t\t beta  "');
});

test("grouped contexts show only the evidence belonging to their matching citation", () => {
  const app = vm.createContext({ occurrenceSnippetPartsHtml: snippet => snippet.parts.map(part => part.text).join('') });
  vm.runInContext(functionSource(template, 'occurrenceRowTextHtml'), app);
  const own = { parts: [{ text: 'own provision' }] }, witness = { parts: [{ text: 'other provision' }] };
  assert.equal(app.occurrenceRowTextHtml({ grouped: true, snippet: own, snippets: [own, witness] }).includes('other provision'), false);
  assert.equal(app.occurrenceRowTextHtml({ grouped: false, snippet: own, snippets: [own, witness] }).includes('other provision'), true);
});


test("About explains exclusive-or without the acronym", () => {
  const about = template.slice(template.indexOf('id="aboutSearchCard"'), template.indexOf('id="aboutExamplesCard"'));
  assert.match(about, /exclusive-or/);
  assert.doesNotMatch(about, /\bXOR\b/i);
  assert.match(about, /<code>AND<\/code>/);
  assert.match(about, /<code>NOT<\/code>/);
});

test("bare regulatory aliases resolve through the same CFR scope as the command runtime", () => {
  const command = require('../src/INASearch-Command');
  const nodes = new Map([
    ['cfr:root', { id:'cfr:root', kind:'authority', authority:'cfr', children:['cfr:title:8'] }],
    ['cfr:title:8', { id:'cfr:title:8', parentId:'cfr:root', kind:'title', number:'8', authority:'cfr', children:['cfr:section:8:214.2'] }],
    ['cfr:section:8:214.2', { id:'cfr:section:8:214.2', parentId:'cfr:title:8', kind:'section', authority:'cfr', children:[], readerTarget:{id:'8:214.2'} }]
  ]);
  const app = vm.createContext({ INA_SEARCH_COMMAND:command, authorityHierarchyNodes:nodes, corpus:{namedActs:[]}, normalize:value=>String(value).toLowerCase(), state:{citation:null} });
  for (const name of ['parseSearchScope','parseCitation','parseAct','searchScopeDescriptor','isHierarchyBrowse','hierarchyBrowseResult','hierarchyNodeCitation','hierarchyNodeAncestors','hierarchyOfficialUrl']) vm.runInContext(functionSource(template,name),app);
  const expected = app.parseSearchScope('CFR');
  assert.equal(expected.valid,true);
  for (const alias of ['regulation','regulations','regulatory','RegULaTions']) {
    assert.equal(command.normalizeAuthority(alias),'cfr');
    const scope = app.parseSearchScope(alias);
    assert.equal(scope.valid,true,alias);
    assert.equal(scope.family,expected.family,alias);
    assert.equal(scope.label,expected.label,alias);
    assert.deepEqual([...scope.sectionIds],[...expected.sectionIds],alias);
  }
  assert.equal(command.normalizeAuthority('20 CFR 655.B'),null,'Citation operands must not be authority aliases');
  assert.equal(app.parseSearchScope('regulations extra').valid,false,'Alias matching must consume the entire scope');
});
