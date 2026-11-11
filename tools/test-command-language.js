#!/usr/bin/env node
"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const root = path.resolve(__dirname, "..");
const command = require(path.join(root, "src", "INASearch-Command"));
const plain = value => JSON.parse(JSON.stringify(value));
const codes = result => (result.errors || []).map(error => error.code);

function testBrowserAndNodeExports() {
  const source = fs.readFileSync(path.join(root, "src", "INASearch-Command.js"), "utf8");
  const context = { window: {} };
  vm.createContext(context);
  vm.runInContext(source, context);
  assert(context.window.INA_SEARCH_COMMAND, "The browser build did not publish window.INA_SEARCH_COMMAND.");
  assert.strictEqual(typeof context.window.INA_SEARCH_COMMAND.parseCommand, "function");
  assert.strictEqual(typeof command.parseCommand, "function", "The CommonJS build did not export the command API.");
  assert(Object.isFrozen(command), "The public command API should not be mutable.");
}

function testTopLevelSplitting() {
  const split = command.splitTopLevelCommands('INA 203(a,b), in:CFR "entry, departure", CFR 8\\, legacy');
  assert.strictEqual(split.status, "valid");
  assert.deepStrictEqual(split.segments.map(segment => segment.text), ["INA 203(a,b)", 'in:CFR "entry, departure"', "CFR 8\\, legacy"]);
  assert.strictEqual(command.splitTopLevelCommands("INA 203(a,b)").hasTopLevelComma, false, "A comma inside parentheses created a pane.");
  assert.strictEqual(command.splitTopLevelCommands('"a,b"').hasTopLevelComma, false, "A comma inside a phrase created a pane.");
  assert.strictEqual(command.splitTopLevelCommands("a\\,b").hasTopLevelComma, false, "An escaped comma created a pane.");
  assert.strictEqual(command.splitTopLevelCommands("INA 203,").status, "incomplete", "A trailing workspace separator should remain an incomplete edit.");
  assert(codes(command.splitTopLevelCommands("INA 203, CFR", { allowMultiple: false })).includes("child-multiple-commands"), "A child bar accepted a pane-spawning comma.");
  assert(codes(command.parseCommand("INA 203, CFR")).includes("multiple-commands"), "The singleton parser did not direct comma-separated input to the workspace parser.");
}

function testBooleanGrammar() {
  const phrase = command.parseCommand('"INA 212"');
  assert.strictEqual(phrase.ok, true);
  assert.strictEqual(phrase.forcedSearch, true, "Quoted citation-like text did not force search mode.");
  assert.deepStrictEqual(plain(phrase.clauses[0].alternatives), [{ type: "atom", kind: "phrase", value: "INA 212", raw: '"INA 212"' }]);

  const implicitOr = command.parseCommand('(term1 term2 "phrase3") term4');
  assert.deepStrictEqual(implicitOr.clauses.map(clause => [clause.operator, clause.alternatives.map(atom => atom.value)]), [
    ["OR", ["term1", "term2", "phrase3"]],
    ["ATOM", ["term4"]]
  ]);
  const explicitOr = command.parseCommand("term1 OR term2 term3");
  assert.deepStrictEqual(explicitOr.clauses.map(clause => [clause.operator, clause.alternatives.map(atom => atom.value)]), [
    ["OR", ["term1", "term2"]],
    ["ATOM", ["term3"]]
  ], "Explicit OR precedence changed.");
  assert.strictEqual(command.serializeCommand(explicitOr), "(term1 term2) term3", "Explicit OR did not canonicalize to a flat alternative group.");

  const escapedOperators = command.parseCommand("\\OR \\NOT");
  assert.strictEqual(escapedOperators.ok, true, "Escaped operator words should remain literal terms.");
  assert.deepStrictEqual(escapedOperators.clauses.map(clause => clause.alternatives[0].value), ["OR", "NOT"]);
  assert.strictEqual(command.parseCommand("term1 NOT term2").ok, true);
  assert.strictEqual(command.parseCommand("term1 (term2 (term3 term4))").ok, true);
  assert(codes(command.parseCommand("OR term1")).includes("misplaced-or"), "A leading OR was silently accepted.");
  assert(codes(command.parseCommand("term1 OR")).includes("misplaced-or"), "A trailing OR was silently accepted.");
  assert.strictEqual(command.parseCommand('"unfinished').status, "incomplete");
  assert.strictEqual(command.parseCommand("(unfinished").status, "incomplete");
  assert.strictEqual(command.parseCommand('(in:INA waiver)').ok, true);
  assert.strictEqual(command.parseCommand('"in:CFR"').scope, null, "A tag inside quotes became a modifier.");
}

function testScopesAndCommonParsing() {
  const ina = command.parseCommand("in:INA common:subsection waiver");
  assert.strictEqual(ina.ok, true);
  assert.deepStrictEqual(plain(ina.scope), { values: ["ina"], rawValues: ["INA"], contentScopes: ["ina"], authorities: ["statute"], authority: "statute", citationSystem: "ina", rawValue: "INA" });
  assert.deepStrictEqual(plain(ina.common.levels), { statute: "subsection" });
  assert.strictEqual(command.serializeCommand(ina), "in:INA common:subsection waiver");

  const spacedCfr = command.parseCommand("in: CFR common: paragraph-3 admission");
  assert.strictEqual(spacedCfr.ok, true, "Spaced modifier editing did not parse.");
  assert.deepStrictEqual(plain(spacedCfr.common.levels), { cfr: "paragraph-3" });
  assert.strictEqual(command.serializeCommand(spacedCfr), "in:CFR common:P3 admission");

  const dual = command.parseCommand("common:USC=subsection common:CFR=paragraph-3 good moral character");
  assert.strictEqual(dual.ok, true);
  assert.deepStrictEqual(plain(dual.common.levels), { statute: "subsection", cfr: "paragraph-3" }, "Explicit dual Common values were synchronized over one another.");
  assert.strictEqual(command.serializeCommand(dual), "common:subsection,P3 good moral character");
  const dualRoundTrip = command.parseCommand(command.serializeCommand(dual));
  assert.deepStrictEqual(plain(dualRoundTrip.common.levels), plain(dual.common.levels));

  const commonSection = command.parseCommand("common:section waiver");
  assert.deepStrictEqual(plain(commonSection.common.levels), { statute: "section", cfr: "section" });
  const inferredStatute = command.parseCommand("common:subparagraph waiver");
  assert.deepStrictEqual(plain(inferredStatute.common.levels), { statute: "subparagraph", cfr: "paragraph-3" }, "A statutory dual-scope Common level did not initialize its analogous CFR level.");
  const inferredCfr = command.parseCommand("common:paragraph-5 waiver");
  assert.deepStrictEqual(plain(inferredCfr.common.levels), { statute: "subclause", cfr: "paragraph-5" }, "A CFR dual-scope Common level did not initialize its analogous statutory level.");
  const pAlias = command.parseCommand("common:P4 waiver");
  assert.deepStrictEqual(plain(pAlias.common.levels), { statute: "clause", cfr: "paragraph-4" }, "A CFR P-number did not infer the analogous statutory level.");
  const separateDepths = command.parseCommand("common:subsection,P4 waiver");
  assert.deepStrictEqual(plain(separateDepths.common.levels), { statute: "subsection", cfr: "paragraph-4" }, "A comma-separated Common pair did not preserve independent authority depths.");
  assert.strictEqual(command.scanCommandSegments("common:subsection,P4 waiver").hasTopLevelComma, false, "A Common depth pair was mistaken for a second workspace pane.");

  assert.strictEqual(command.parseCommand("in:INA in:CFR waiver").branches[0].locations.length, 2, "Independent location constraints must be preserved.");
  assert(codes(command.parseCommand("in:INA common:CFR=section waiver")).includes("common-authority-out-of-scope"), "An out-of-scope CFR Common modifier was accepted in an INA-only search.");
  assert(codes(command.parseCommand("common:INA=section common:USC=subsection waiver")).includes("duplicate-common-authority"), "INA and USC aliases bypassed duplicate detection.");
  assert(codes(command.parseCommand("in:TITLE waiver")).includes("invalid-in-modifier"));
  assert(codes(command.parseCommand("common:CFR=subsection waiver")).includes("invalid-common-level"));
  assert.strictEqual(command.canonicalizeCommon({ statute: "deepest", cfr: "deepest" }), "");
  assert.strictEqual(command.canonicalizeCommon({ statute: "section", cfr: "paragraph-2" }), "common:section,P2");
  assert.strictEqual(command.canonicalizeCommon({ statute: "subsection" }), "common:subsection", "A single-authority Common state serialized as a dual state.");

  const contentUnion = command.parseCommand("in:INA,notes,highlights president");
  assert.strictEqual(contentUnion.ok, true);
  assert.deepStrictEqual(plain(contentUnion.scope.contentScopes), ["ina", "notes", "highlights"]);
  assert.deepStrictEqual(plain(contentUnion.scope.authorities), ["statute"]);
  assert.strictEqual(command.scanCommandSegments("in:INA,notes,highlights president").hasTopLevelComma, false, "A content-scope list became a workspace.");
  assert.strictEqual(command.splitTopLevelCommands("is:notes, INA 212").hasTopLevelComma, true, "A comma followed by a new command was swallowed by is:.");

  assert(codes(command.parseCommand("is:notes")).includes("retired-is-modifier"));
  assert.strictEqual(command.parseCommand("in:notes waiver").ok, true);
  assert.strictEqual(command.parseCommand("in:notes").branches[0].kind, "notes");

  const hasOr = command.parseCommand("president has:notes,highlights");
  assert.deepStrictEqual(plain(hasOr.has.map(item => item.kinds)), [["notes", "highlights"]]);
  const hasAnd = command.parseCommand("has:notes has:highlights");
  assert.deepStrictEqual(plain(hasAnd.has.map(item => item.kinds)), [["notes"], ["highlights"]]);
  assert(codes(command.parseCommand("in:notes president has:notes")).includes("has-artifact-scope"), "has: accepted an artifact-returning in: scope.");
}

function testCommonDepthState() {
  assert.strictEqual(command.commonDepth("statute", "section"), 0);
  assert.strictEqual(command.commonDepth("statute", "subsubitem"), 8);
  assert.strictEqual(command.commonDepth("cfr", "paragraph-6"), 6);
  assert.strictEqual(command.commonDepth("cfr", "deepest"), Infinity);

  assert.deepStrictEqual(plain(command.mapCommonLevel("subparagraph", "statute", "cfr")), {
    ok: true, level: "paragraph-3", depth: 3, requestedDepth: 3, clamped: false, fromAuthority: "statute", toAuthority: "cfr"
  });
  const clamped = command.mapCommonLevel("subsubitem", "statute", "cfr");
  assert.deepStrictEqual(plain({ level: clamped.level, requestedDepth: clamped.requestedDepth, depth: clamped.depth, clamped: clamped.clamped }), {
    level: "paragraph-6", requestedDepth: 8, depth: 6, clamped: true
  });
  assert.strictEqual(command.mapCommonLevel("deepest", "cfr", "statute").level, "deepest");

  const statuteExpanded = command.initializeCommonLevels({ statute: "clause" }, ["statute", "cfr"]);
  assert.deepStrictEqual(plain(statuteExpanded.levels), { statute: "clause", cfr: "paragraph-4" });
  const cfrExpanded = command.initializeCommonLevels({ cfr: "paragraph-3" }, ["statute", "cfr"]);
  assert.deepStrictEqual(plain(cfrExpanded.levels), { statute: "subparagraph", cfr: "paragraph-3" });

  const statuteSelection = command.applyCommonSelection(
    { statute: "section", cfr: "paragraph-5" }, "INA", "paragraph",
    { authorities: ["statute", "cfr"], syncAcrossAuthorities: true }
  );
  assert.deepStrictEqual(plain(statuteSelection.levels), { statute: "paragraph", cfr: "paragraph-2" });
  assert.strictEqual(statuteSelection.synchronized, true);

  const cfrSelection = command.applyCommonSelection(
    statuteSelection.levels, "CFR", "paragraph-6",
    { authorities: ["statute", "cfr"], syncAcrossAuthorities: true }
  );
  assert.deepStrictEqual(plain(cfrSelection.levels), { statute: "item", cfr: "paragraph-6" }, "CFR selection did not drive the INA selector to its analogous unit.");
  assert.strictEqual(cfrSelection.synchronized, true);

  const syncDisabled = command.applyCommonSelection(
    { statute: "section", cfr: "paragraph-5" }, "statute", "subsection",
    { authorities: ["statute", "cfr"], syncAcrossAuthorities: false }
  );
  assert.deepStrictEqual(plain(syncDisabled.levels), { statute: "subsection", cfr: "paragraph-5" });
}

function testClassificationAndChildRules() {
  const classifierCalls = [];
  const citationClassifier = value => {
    classifierCalls.push(value);
    if (["I", "IN", "INA", "INA 2", "INA 203("].includes(value)) return "prefix";
    if (value === "INA 203(a)") return { valid: true };
    return "invalid";
  };
  for (const prefix of ["I", "IN", "INA", "INA 2", "INA 203("]) {
    const classified = command.classifyInput(prefix, { citationClassifier });
    assert.strictEqual(classified.mode, "navigation-prefix", `${prefix} stopped being a citation prefix.`);
  }
  assert.strictEqual(command.classifyInput("INA 203(a)", { citationClassifier }).mode, "navigation", "A complete citation was classified as text.");
  assert.strictEqual(command.classifyInput("ordinary words", { citationClassifier }).mode, "search", "Clearly noncitation text did not become a standard search.");

  const callsBeforeQuote = classifierCalls.length;
  assert.strictEqual(command.classifyInput('"INA 203(a)"', { citationClassifier }).mode, "search");
  assert.strictEqual(classifierCalls.length, callsBeforeQuote, "Quoted input unnecessarily invoked citation classification.");
  assert.strictEqual(command.classifyInput("term1 OR term2", { citationClassifier: () => "valid" }).mode, "search", "Explicit Boolean syntax was overridden by a citation classifier.");

  const childPhrase = command.parseChildCommand('"entry, departure"', { citationClassifier });
  assert.strictEqual(childPhrase.mode, "search", "A quoted comma was rejected in a child bar.");
  const childIncompletePhrase = command.parseChildCommand('"entry', { citationClassifier });
  assert.strictEqual(childIncompletePhrase.mode, "search");
  assert.strictEqual(childIncompletePhrase.status, "incomplete", "An unfinished child phrase was treated as a hard error rather than an in-progress search.");
  const childMultiple = command.parseChildCommand("INA 203(a), CFR", { citationClassifier });
  assert.strictEqual(childMultiple.mode, "invalid");
  assert(codes(childMultiple).includes("child-multiple-commands"));

  const workspace = command.classifyInput('INA 203(a), in:CFR "entry, departure"', { citationClassifier });
  assert.strictEqual(workspace.type, "workspace");
  assert.strictEqual(workspace.status, "valid");
  assert.deepStrictEqual(workspace.commands.map(item => item.classification.mode), ["navigation", "search"]);
  assert.strictEqual(command.classifyInput("", { citationClassifier }).mode, "empty");
}

function testMixedCitationScopes() {
  const alternatives = command.extractQueryScopes('in:274(a)2b (years imprisonment)');
  assert.deepStrictEqual(alternatives.groups, [['274(a)2b']]);
  assert.strictEqual(alternatives.text, '(years imprisonment)');
  for (const [input, value, text] of [
    ['in:274(a)2b waiver', '274(a)2b', 'waiver'],
    ['in:8 CFR 214.2(h)2iA visa', '8 CFR 214.2(h)2iA', 'visa'],
    ['in:274(a)2(B) waiver', '274(a)2(B)', 'waiver'],
    ['in:274(a)2b–(a)3b waiver', '274(a)2b–(a)3b', 'waiver']
  ]) {
    const read = command.extractQueryScopes(input);
    assert.deepStrictEqual(plain(read.groups), [[value]], `${input} truncated the mixed citation scope`);
    assert.strictEqual(read.text.trim(), text, `${input} leaked a citation suffix into search terms`);
  }
  const cites = command.extractQueryScopes('cites:INA 274(a)2b waiver');
  assert.deepStrictEqual(plain(cites.cites), [['INA 274(a)2b']]);
  assert.strictEqual(cites.text.trim(), 'waiver');
  const syntax = command.scanCitationPath('(a)2(B)');
  assert.strictEqual(syntax.status, 'complete');
  assert.deepStrictEqual(syntax.segments.map(s => [s.kind, s.text, s.start, s.end]), [['unit', 'a', 0, 3], ['compact', '2', 3, 4], ['unit', 'B', 4, 7]]);
  assert.strictEqual(command.scanCitationPath('(a)2(').status, 'incomplete');
  assert.strictEqual(command.scanCitationPath('(a2)b').segments[0].text, 'a2');
  assert.strictEqual(command.scanCitationPath('(a)(2))').status, 'invalid');
  assert.strictEqual(command.matchCitationPath(command.scanCitationPath('(a2)b'), {path:['a','2','B'], inputParts:['a','2','B']}), null, 'An explicit unit was split into multiple units');
  assert(command.matchCitationPath(command.scanCitationPath('(a)2b'), {path:['a','2','B'], inputParts:['a','2','B']}));
}


function testFactoredExpressionGrammar() {
  const shape = node => !node ? null : node.type === 'atom' ? [node.type, node.value, node.mode] : node.children ? [node.type, ...node.children.map(shape)] : node.child ? ['not', shape(node.child)] : [node.type, node.value || node.kinds];
  const atom = (value, mode = 'substring') => ['atom', value, mode];
  assert.deepStrictEqual(shape(command.parseCommand('alpha OR beta gamma').expression), ['and', ['or', atom('alpha'), atom('beta')], atom('gamma')]);
  assert.deepStrictEqual(shape(command.parseCommand('((alpha OR beta gamma))').expression), ['one', atom('alpha'), atom('beta'), atom('gamma')]);
  assert.deepStrictEqual(shape(command.parseCommand('((alpha beta gamma))').expression), ['one', atom('alpha'), atom('beta'), atom('gamma')]);
  assert.deepStrictEqual(shape(command.parseCommand('((alpha beta) gamma)').expression), ['or', ['or', atom('alpha'), atom('beta')], atom('gamma')]);
  assert.deepStrictEqual(shape(command.parseCommand('( (alpha beta) )').expression), ['or', atom('alpha'), atom('beta')]);
  assert.deepStrictEqual(shape(command.parseCommand('--alpha -(beta -gamma)').expression), ['and', atom('alpha'), ['not', ['or', atom('beta'), ['not', atom('gamma')]]]]);
  assert.deepStrictEqual(shape(command.parseCommand('word:(6 six) AND NOT XOR').expression), ['and', ['or', atom('6', 'word'), atom('six', 'word')], atom('AND'), atom('NOT'), atom('XOR')]);
  for (const value of [' ', '\t', '  ']) {
    const parsed = command.parseCommand(JSON.stringify(value).replace(/\\t/g, '\t'));
    assert.strictEqual(parsed.ok, true);
    assert.strictEqual(parsed.expression.value, value);
  }
  assert.strictEqual(command.parseCommand('"  alpha  beta\t "').expression.value, '  alpha  beta\t ');
  assert.deepStrictEqual(shape(command.parseCommand('(in:237 -in:237(a) word:president)').expression), ['or', ['in', '237'], ['not', ['in', '237(a)']], atom('president', 'word')]);
  for (const input of ['-', 'word:', 'alpha OR', '((alpha beta)']) assert.notStrictEqual(command.parseCommand(input).status, 'valid', input);
  for (const input of ['((alpha beta gamma))', '(((alpha beta)))', '((((alpha beta))))', '-(alpha (beta gamma))', 'word:(6 six)', '(in:237 -in:237(a))', '"  alpha  beta\t "']) {
    const parsed = command.parseCommand(input);
    assert(parsed.ok, input);
    assert.deepStrictEqual(shape(command.parseCommand(command.serializeCommand(parsed)).expression), shape(parsed.expression), input + ' round trip');
  }
  const escapedNegative = command.parseCommand('\\-alpha');
  assert.strictEqual(command.parseCommand(command.serializeCommand(escapedNegative)).expression.value, '-alpha');
  const many = Array.from({length: 30}, (_, i) => `(a${i} b${i})`).join(' ');
  assert.strictEqual(command.parseCommand(many).expression.children.length, 30, 'Factored alternatives expanded or truncated');
  assert.strictEqual(command.QUERY_VERSION, 3);
  assert.strictEqual(command.migrateQuery('in:highlights', 2), 'in:highlights');
  const migrated = command.parseCommand(command.migrateQuery('-alpha word:6', 2));
  assert.deepStrictEqual(shape(migrated.expression), ['and', atom('-alpha'), atom('word:6')]);
  assert.strictEqual(command.migrateQuery('in:237(a) -(b) waiver', 2), 'in:237(a) -(b) waiver');
  assert.strictEqual(command.migrateQuery('-alpha word:6', 3), '-alpha word:6');
}

function testCompleteCitationOperands() {
  for (const locator of ['20 CFR 655 subpart B', '20 CFR pt. 655 subpt. B', 'INA tit. II ch. 2', '8 USC ch. 12 subch. II', '20cfr655.B', 'INA title II chapter 2', '8 CFR 214.2(h)(1)–(3)', '237(a)(1)-(b)(2)']) {
    const ast = command.parseCommand(`in:${locator} waiver`);
    assert.strictEqual(ast.ok, true, locator);
    assert.strictEqual(ast.expression.children[0].value, locator, locator + ' was truncated');
    assert.strictEqual(ast.expression.children[1].value, 'waiver');
    assert.strictEqual(command.readCitationLocator(locator, 0, {whole:true}).end, locator.length);
  }
  assert.strictEqual(command.splitTopLevelCommands('-in:237(a),238 waiver').hasTopLevelComma, false);
  assert.strictEqual(command.readCitationLocator('INA waiver', 0, {whole:true}).status, 'invalid');
  assert.strictEqual(command.parseCommand('in:"237(a)!" waiver').status, 'invalid');
  assert.strictEqual(command.parseCommand('in:"237(a)').status, 'incomplete');
  for (const input of ['in:"237(a" waiver', 'cites:"8 CFR 214.2(h"', '-in:"237(a"']) {
    const parsed = command.parseCommand(input);
    assert.strictEqual(parsed.status, 'incomplete', input + ': closed quotes hid an incomplete citation');
    assert(parsed.errors.some(error => error.code === 'incomplete-citation'), input);
  }

  assert.strictEqual(command.parseCommand('in:237(a)', {citationResolver: () => ({valid:false})}).status, 'invalid');
  for (const input of ['in:237(a)! waiver', 'cites:237(a)(bad unit) waiver', 'in:20cfr655.B! waiver']) assert.strictEqual(command.parseCommand(input).status, 'invalid', input);
  assert.deepStrictEqual(command.parseCommand('in:notes in:8 CFR president').branches, [{kind:'notes',locations:['8 CFR'],highlightMode:null}]);
  assert.strictEqual(command.parseCommand('in:law common:CFR=section president').ok, true);
  const ast = command.parseCommand('in:237(a) waiver', {citationResolver: value => ({ok:false,status:'invalid',error:'Unknown provision'})});
  assert.strictEqual(ast.status, 'invalid', 'Resolver rejection was ignored');
}

function main() {
  testFactoredExpressionGrammar();
  testCompleteCitationOperands();
  testBrowserAndNodeExports();
  testTopLevelSplitting();
  testBooleanGrammar();
  testScopesAndCommonParsing();
  testCommonDepthState();
  testClassificationAndChildRules();
  testMixedCitationScopes();
  console.log("PASS command language: splitting, Boolean AST, scopes, Common mapping/sync, classification, and child-pane rules");
}

main();
