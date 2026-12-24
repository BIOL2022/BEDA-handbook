import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  bundleQuartoScripts, convertSite, onlineResources, patchSearch, transformHtml,
} from "../package-offline.mjs";

const lectures = "https://biol2022.github.io/2026-lectures/lectures";
const searchSource = `async function readSearchData() {
    if (window.location.protocol === "file:" && !shownWarning) {
      window.alert("no");
      shownWarning = true;
      return;
    }
    const response = await fetch(offsetURL("search.json"));
}
`;
const quarto = 'import * as tabsets from "./tabsets/tabsets.js";\ntabsets.init();\n';
const tabsets = "export function init() { globalThis.tabsetsReady = true; }\n";

test("search reads the bundled index and no longer refuses file:// pages", () => {
  const patched = patchSearch(searchSource);
  assert.doesNotMatch(patched, /alert|fetch\(/);
  assert.match(patched, /search-data\.js/);
  assert.throws(() => patchSearch("changed"), /file:\/\/ search warning/);
});

test("page scripts run as one classic script", () => {
  new Function(bundleQuartoScripts(quarto, tabsets))();
  assert.equal(globalThis.tabsetsReady, true);
  assert.throws(() => bundleQuartoScripts(`${quarto}import "./new.js";`, tabsets), /not bundled/);
});

test("lecture previews and buttons use bundled slide PDFs", () => {
  const { html, slides } = transformHtml(
    `<a href="${lectures}/L01-a/slides.pdf">PDF</a> <a href="${lectures}/L01-a/slides-solarized.pdf">PDF (solarised)</a>
<iframe class="lecture-preview" src="${lectures}/L01-a/index.html" title="Preview of Welcome lecture slides" loading="lazy"></iframe>`,
    "lectures/L01/index.html",
  );
  assert.deepEqual([...slides], ["2026-lectures/L01-a"]);
  assert.equal(html, `<a href="../../lectures/slides/L01-a.pdf">PDF</a>
<a href="../../lectures/slides/L01-a.pdf" class="lecture-deck-preview lecture-deck-image" target="_blank" rel="noopener noreferrer">
  <img src="../../lectures/slides/L01-a.png" alt="First slide of Welcome">
</a>`);
});

test("links to handbook pages become local, except the online home and updates", () => {
  const site = "https://biol2022.github.io/BEDA-handbook";
  const { html } = transformHtml(
    `<a href="${site}/module01/105-images.html#a">x</a><a href="${site}">y</a><a href="${site}/updates.html">z</a>`,
    "module01/103-week02.html",
  );
  assert.equal(html, `<a href="../module01/105-images.html#a">x</a><a href="${site}">y</a><a href="${site}/updates.html">z</a>`);
});

test("online resources are reported but ordinary links are not", () => {
  assert.deepEqual(
    onlineResources('<a href="https://a.test">a</a><img src="b.png"><script src="https://c.test/x.js"></script>'),
    ["https://c.test/x.js"],
  );
});

test("a site is converted, and unknown online scripts stop the build", (t) => {
  const site = fs.mkdtempSync(path.join(os.tmpdir(), "beda-offline-test-"));
  t.after(() => fs.rmSync(site, { recursive: true, force: true }));
  const write = (file, contents) => {
    fs.mkdirSync(path.dirname(path.join(site, file)), { recursive: true });
    fs.writeFileSync(path.join(site, file), contents);
  };
  const fixture = (page) => {
    write("index.html", page);
    write("search.json", '[{"title":"Week 1"}]');
    write("downloads/book.pdf", "x");
    write("theme.css", '@import"https://fonts.test/css2?a=400;500&b=1";body{color:red}');
    write("site_libs/quarto-search/quarto-search.js", searchSource);
    write("site_libs/quarto-html/quarto.js", quarto);
    write("site_libs/quarto-html/tabsets/tabsets.js", tabsets);
  };

  fixture('<script src="site_libs/quarto-html/quarto.js" type="module"></script><script src="site_libs/quarto-html/tabsets/tabsets.js" type="module"></script>');
  assert.deepEqual(convertSite(site), []);
  assert.equal(fs.readFileSync(path.join(site, "index.html"), "utf8"), '<script src="site_libs/quarto-html/quarto.js" defer></script>');
  assert.equal(fs.readFileSync(path.join(site, "theme.css"), "utf8"), "body{color:red}");
  assert.equal(fs.existsSync(path.join(site, "downloads")), false);

  fixture('<script src="https://unknown.test/x.js"></script>');
  assert.throws(() => convertSite(site), /index\.html loads https:\/\/unknown\.test/);
});
