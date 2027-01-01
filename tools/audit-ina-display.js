#!/usr/bin/env node
"use strict";
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');
const { readArtifact, collectFields } = require('./audit-inline-references');
const embedded = require('./embedded-references');
const statuteStatus = require('../src/INASearch-Statute-Status');
const functionSource = require('./test-function-source');
const escapeHtml = value => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const plain = value => String(value).replace(/<sup\b[^>]*>[\s\S]*?<\/sup>/g, '').replace(/<[^>]*>/g, '').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const plainCfr = value => plain(String(value).replace(/<(\/?)sup\b/g, '<$1span'));
function runtime(template, corpus) {
  const allUscSections = [...(corpus.title8?.sections || []), ...(corpus.referencedUsc?.titles || []).flatMap(title => title.sections || [])];
  const scope = {
    INA_SEARCH_OCCURRENCE: require('../src/INASearch-Occurrence'),
    cfrFootnoteBindingCache: new WeakMap(), cfrSectionIdMap: new Map([...(corpus.cfr?.sections || []), ...(corpus.cfr?.appendices || [])].map(section => [section.id,section])),
    corpus, allUscSections, uscSectionById: new Map(allUscSections.map(section => [section.id, section])),
    INASearchStatuteStatus: statuteStatus,
    state: { statuteHierarchyAuthority: 'ina' },
    profile: { preferences: { statutoryLinkCitationSystem: 'ina' } },
    INASearchEmbeddedReferences: embedded, hydratedLegalReferenceRoots: new WeakSet(),
    inaMap: new Map(corpus.inaCrosswalk.map(row => [String(row.inaSection).toLowerCase(), row])),
    uscToIna: new Map(corpus.inaCrosswalk.map(row => [String(row.uscSection).toLowerCase(), row])),
    canonicalPath: tokens => (tokens || []).map(token => `(${token})`).join(''),
    normCitationPart: value => String(value || '').toLowerCase(), escapeHtml,
    definedTermHighlightingEnabled: () => false, scopedDefinitionMatches: () => [],
    renderScopedDefinitionAnnotatedText: (input, match, start, end) => scope.renderSearchHighlightedText(input, match, start, end),
    legalReferenceDisposition: () => ({ status: 'current', section: null, transferTarget: null }),
    transferTargetUrl: () => '', transferTargetLabel: () => '', legalReferenceInsertionRecord: () => null, legalReferenceSourceAttributes: () => ''
  };
  vm.createContext(scope);
  if (template.includes('function statuteFieldPreviewHtml(')) vm.runInContext(functionSource(template, 'statuteFieldPreviewHtml'), scope);
  if (template.includes('function statutoryLinksUseIna(')) vm.runInContext(functionSource(template, 'statutoryLinksUseIna'), scope);
  if (template.includes('function cfrWrittenInaCitation(')) vm.runInContext(functionSource(template, 'cfrWrittenInaCitation'), scope);
  for (const name of ['expandPackedHouseHref','hydrateLegalReferences']) if (template.includes(`function ${name}(`)) vm.runInContext(functionSource(template, name), scope);
  if (template.includes('function cfrHeadingDisplayText(')) vm.runInContext(functionSource(template, 'cfrHeadingDisplayText'), scope);
  for (const name of ['cfrFootnoteBindings', 'cfrFootnoteId', 'cfrExcerptFootnoteHtml', 'cfrBodySegments', 'sameBlockPath', 'formatStatutoryRunInText', 'structuralStatutePathExists', 'resolvedRunInStatutePath', 'indexedStatutePathExists']) if (template.includes(`function ${name}(`)) vm.runInContext(functionSource(template, name), scope);
  if (template.includes('function renderCfrStyledRange(')) vm.runInContext(functionSource(template, 'renderCfrStyledRange'), scope);
  if (template.includes('function linkifyCfrText(')) vm.runInContext(functionSource(template, 'linkifyCfrText'), scope);
  for (const name of ['uscSection', 'uscMapping', 'uscBase', 'normCitationPart', 'statuteStatus', 'transferSourceKey', 'transferTargetForSource', 'transferTargetLabel', 'houseSectionUrl', 'transferTargetUrl', 'legalReferenceDisposition', 'renderSearchHighlightedText', 'legalReferenceCitation', 'statutoryReferenceCrosswalk', 'inUnfinishedStatutoryList', 'coordinatedStatutoryInaLists', 'statutoryHierarchyInaPresentation', 'statutoryLinkUsesConvertibleUscWording', 'statutoryLinkInaCitation', 'legalReferenceSourceDiscrepancy', 'legalReferenceHtml', 'houseFootnoteReferenceHtml', 'coordinatedInaListHtml', 'linkifyStatutoryText']) {
    if (name === "inUnfinishedStatutoryList" && !template.includes(`function ${name}(`)) continue; // Pre-change snapshots have no such helper.
    vm.runInContext(functionSource(template, name), scope);
  }
  scope.uscToIna = new Map();
  for (const row of corpus.inaCrosswalk) if (row.uscSection && !scope.uscToIna.has(scope.normCitationPart(row.uscSection))) scope.uscToIna.set(scope.normCitationPart(row.uscSection), row);
  scope.sectionMap = new Map(corpus.title8.sections.map(section => [scope.normCitationPart(section.section), section]));
  for (const section of corpus.title8.sections) for (const target of section.transferTargets || []) {
    for (const key of [scope.normCitationPart(target.source), scope.transferSourceKey(target.source)]) if (!scope.sectionMap.has(key)) scope.sectionMap.set(key, section);
  }
  for (const row of corpus.inaCrosswalk) if (row.localSection && scope.sectionMap.has(scope.normCitationPart(row.localSection))) scope.sectionMap.set(scope.normCitationPart(row.uscSection), scope.sectionMap.get(scope.normCitationPart(row.localSection)));
  return scope;
}
function contextFor(field, corpus) {
  if (field.scope === 'cfr') {
    const [, title = '8', section = ''] = field.sourceId.match(/^cfr-(?:part-)?(\d+):(.+)$/) || [];
    return { kind: 'cfr', title, sourceHost: { kind: 'cfr', title, section } };
  }
  const section = field.sourcePath.match(/title8.sections\[([^\]]+)\]/)[1];
  const mapping = corpus.inaCrosswalk.find(row => String(row.uscSection) === section);
  return { kind: mapping ? 'ina' : 'usc', uscSection: section, inaSection: mapping?.inaSection };
}
function renderField(api, field, corpus, context) {
  const match = field.sourcePath.match(/^cfr\.records\[([^\]]+)\](.*)$/);
  if (match && field.field === 'x') {
    let block = [...corpus.cfr.sections, ...(corpus.cfr.appendices || [])].find(record => record.id === match[1]);
    for (const token of match[2].matchAll(/\.([a-zA-Z]+)|\[(\d+)\]/g)) block = block?.[token[1] || Number(token[2])];
    if (block?.x === field.text) return api.renderCfrStyledRange(block, 0, undefined, null, context);
  }
  return api.linkifyStatutoryText(field.text, field.references, 0, undefined, null, [], context);
}
function audit(artifact, templateFile, output) {
  const corpus = readArtifact(artifact), template = fs.readFileSync(templateFile, 'utf8'), api = runtime(template, corpus);
  fs.mkdirSync(output, { recursive: true });
  const records = [], summary = { fields: 0, references: 0, renderedLinks: 0, groups: {}, changedFields: 0, artifactSha256: crypto.createHash('sha256').update(fs.readFileSync(artifact)).digest('hex'), templateSha256: crypto.createHash('sha256').update(template).digest('hex') };
  for (const field of collectFields(corpus)) {
    const context = contextFor(field, corpus);
    const html = renderField(api, field, corpus, context);
    const groups = api.coordinatedStatutoryInaLists(field.text, field.references, 0, undefined, context);
    const displayed = field.scope === 'cfr' ? plainCfr(html) : plain(html);
    let htmlCursor = 0, displayCursor = 0;
    const links = [...html.matchAll(/<a\b([^>]*data-legal-reference[^>]*)>([\s\S]*?)<\/a>/g)].map(match => {
      const attrs = Object.fromEntries([...match[1].matchAll(/([\w-]+)="([^"]*)"/g)].map(attr => [attr[1], plain(attr[2])]));
      const displayStart = displayCursor + plain(html.slice(htmlCursor, match.index)).length;
      const displayEnd = displayStart + plain(match[2]).length;
      htmlCursor = match.index + match[0].length; displayCursor = displayEnd;
      return { displayStart, displayEnd, text: plain(match[2]), family: attrs['data-reference-family'], section: attrs['data-reference-section'], path: attrs['data-reference-path'], sourceText: attrs['data-reference-source-text'], ina: attrs['data-reference-ina-citation'], citation: attrs['data-reference-citation'], navigation: attrs['data-show-citation'] || attrs['data-show-cfr-citation'] };
    });
    summary.fields++; summary.references += field.references.length; summary.renderedLinks += links.length;
    if (displayed !== field.text) summary.changedFields++;
    for (const group of groups) summary.groups[group.grammar] = (summary.groups[group.grammar] || 0) + 1;
    records.push({ scope: field.scope, sourceId: field.sourceId, sourcePath: field.sourcePath, field: field.field, original: field.text, displayed, references: field.references, links,
      groups: groups.map(group => ({ start: group.start, end: group.end, grammar: group.grammar, labels: group.labels, text: field.text.slice(group.start, group.end) })) });
  }
  fs.writeFileSync(path.join(output, 'display.jsonl'), records.map(row => JSON.stringify(row)).join('\n') + '\n');
  fs.writeFileSync(path.join(output, 'display-summary.json'), JSON.stringify(summary, null, 2) + '\n');
  return summary;
}
if (require.main === module) console.log(JSON.stringify(audit(process.argv[2] || 'INASearch-StandaloneUncompressed.html', process.argv[3] || 'src/INASearch.template.html', process.argv[4] || 'tmp/ina-display-current'), null, 2));
module.exports = { runtime, plain, plainCfr, contextFor, renderField, audit };
