"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const { test } = require("node:test");
const functionSource = require("./test-function-source");
const template = fs.readFileSync(require.resolve("../src/INASearch.template.html"), "utf8");

function shareRuntime(href, preferences) {
  const defaults = { window: {} };
  vm.runInNewContext(fs.readFileSync(require.resolve("../src/INASearch-Profile.js"), "utf8"), defaults);
  const attributes = {};
  const context = vm.createContext({
    URL, String, Boolean,
    window: { location: { href } },
    profile: { preferences: preferences ?? defaults.window.INA_SEARCH_PROFILE.preferences },
    currentShareQuery: () => 'INA 212(a)(9)(B)(i)(I), CFR "student status"',
    LOCAL_SHARE_LINK_WARNING: "Local link warning",
    els: { mainShareLocalWarning: { hidden: false }, mainShareButton: { setAttribute: (name, value) => { attributes[name] = value; } } }
  });
  vm.runInContext(fs.readFileSync(require.resolve("../src/INASearch-Startup.js"), "utf8"), context);
  for (const name of ["currentViewShareLink", "legalUnitShareLink", "syncMainShareWarning"]) vm.runInContext(functionSource(template, name), context);
  return { app: context, attributes };
}

test("downloaded copies share the hosted destination and hide the local warning by default", () => {
  const { app, attributes } = shareRuntime("file:///downloads/INASearch.html?private=1#old");
  const link = app.currentViewShareLink();
  const url = new URL(link.href);
  assert.equal(url.origin, "https://inasearch.pages.dev");
  assert.equal(url.pathname, "/");
  assert.equal(decodeURIComponent(url.hash), '#search/3/INA 212(a)(9)(B)(i)(I), CFR "student status"');
  assert.equal(url.searchParams.get("qv"), null);
  assert.deepEqual([...url.searchParams.keys()], []);

  assert.equal(link.local, false);
  app.syncMainShareWarning();
  assert.equal(app.els.mainShareLocalWarning.hidden, true);
  assert.equal(attributes["aria-label"], "Copy link to current view");
});

test("existing profiles without the new preference also use hosted sharing", () => {
  const { app } = shareRuntime("file:///downloads/INASearch.html", {});
  assert.equal(new URL(app.legalUnitShareLink("8 CFR 214.2(h)(1)").href).origin, "https://inasearch.pages.dev");
});

test("turning hosted sharing off preserves local citation links and their warning", () => {
  const { app, attributes } = shareRuntime("file:///downloads/INASearch.html", { useHostedShareLinks: false });
  const link = app.legalUnitShareLink("8 CFR 214.2(h)(1)");
  assert.equal(new URL(link.href).protocol, "file:");
  assert.equal(new URL(link.href).hash, "#8cfr214.2(h)(1)");
  assert.equal(link.local, true);
  app.syncMainShareWarning();
  assert.equal(app.els.mainShareLocalWarning.hidden, false);
  assert.match(attributes["aria-label"], /Local link warning/);
});

test("localhost and loopback copies use the hosted destination while public hosts retain their path", () => {
  for (const href of ["http://localhost:8080/app.html", "http://preview.localhost/app.html", "http://127.0.0.1:8080/app.html", "http://[::1]:8080/app.html"]) {
    const { app } = shareRuntime(href);
    assert.equal(new URL(app.currentViewShareLink().href).origin, "https://inasearch.pages.dev", href);
    app.profile.preferences.useHostedShareLinks = false;
    assert.equal(new URL(app.currentViewShareLink().href).origin, new URL(href).origin);
    assert.equal(app.currentViewShareLink().local, true);
  }
  for (const enabled of [true, false]) for (const href of ["https://example.test/tools/INASearch.html", "http://example.test/app", "https://localhost.example.test/app"]) {
    const { app } = shareRuntime(`${href}?old=1#old`, { useHostedShareLinks: enabled });
    const link = app.legalUnitShareLink("INA 101(a)(15)(H)(i)(b)");
    assert.equal(new URL(link.href).origin + new URL(link.href).pathname, href);
    assert.equal(new URL(link.href).hash, "#ina101(a)(15)(H)(i)(b)");
    assert.equal(link.local, false);
  }
});

test("sharing still rejects empty queries, invalid addresses, and unsupported protocols", () => {
  const { app } = shareRuntime("file:///downloads/INASearch.html");
  assert.equal(app.legalUnitShareLink(" "), null);
  for (const href of ["not an address", "javascript:void(0)", "data:text/html,example"]) assert.equal(app.currentViewShareLink({ href }, "INA 245"), null);
});

test("shared fragments preserve expressions and prefer recognized fragments to legacy queries", () => {
  const context = vm.createContext({ URLSearchParams });
  vm.runInContext(fs.readFileSync(require.resolve("../src/INASearch-Command.js"), "utf8"), context);
  vm.runInContext(fs.readFileSync(require.resolve("../src/INASearch-Startup.js"), "utf8"), context);
  const startup = context.INASearchStartup;
  const query = 'in:237 ((word:6 "  six\t years  ")) -word:16 & # %';
  assert.equal(typeof startup.encodeQueryFragment, "function");
  const fragment = startup.encodeQueryFragment(query);
  assert.match(fragment, /^#search\/3\/in:237/);
  assert.equal(startup.decodeLocation({ hash: fragment, search: '?q=old&qv=2' }).query, query);
  assert.equal(startup.decodeLocation({ hash: '#20cfr655.B', search: '?q=old' }).query, '20cfr655.B');
  assert.equal(startup.decodeLocation({ hash: '#notes', search: '?q=old' }).query, 'in:notes');
  assert.equal(startup.decodeLocation({ hash: '#reader-unit-a', search: '?q=old&qv=2' }).query, 'old');
  assert.equal(startup.decodeLocation({ hash: '#reader-unit-a' }).recognized, false);
  assert.equal(startup.decodeLocation({ hash: '#search/3/%ZZ' }).error.length > 0, true);
  const long = 'word:alpha '.repeat(100);
  assert.equal(startup.decodeLocation({ hash: startup.encodeQueryFragment(long) }).query, long);
});

test("sharing numeric text expressions never merges separate terms into a citation", () => {
  const context = vm.createContext({ URLSearchParams });
  vm.runInContext(fs.readFileSync(require.resolve('../src/INASearch-Startup.js'), 'utf8'), context);
  const api = context.INASearchStartup;
  assert.equal(api.decodeLocation({ hash: api.encodeQueryFragment('6 six') }).query, '6 six');
  assert.equal(api.encodeQueryFragment('20 CFR 655 Subpart B'), '#20cfr655.B');
});
