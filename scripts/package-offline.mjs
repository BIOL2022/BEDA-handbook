#!/usr/bin/env node

// Build a zip of the rendered website that works when index.html is opened
// straight from disk. Browsers block fetch() and ES modules on file:// pages,
// and embedded slides, fonts and equations otherwise need an internet connection.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const siteUrl = "https://biol2022.github.io/BEDA-handbook";
const mathJax = {
  url: "https://cdn.jsdelivr.net/npm/mathjax@3.2.2/es5/tex-svg-full.js",
  sha256: "a4354ff94fd868aea0cc6eaaa79a57fda0588646fc46ee3700a349ee0a11cbe6",
};
const mathJaxFile = "site_libs/mathjax/tex-svg-full.js";
const slidesFolder = "lectures/slides";
const lecturePattern =
  /https:\/\/biol2022\.github\.io\/([\w-]+-lectures)\/lectures\/([\w-]+)\/(index\.html|slides\.pdf)/g;

function replaceOnce(text, search, replacement, description) {
  if (text.split(search).length !== 2) {
    throw new Error(`Expected exactly one ${description}. Has Quarto changed its output?`);
  }
  return text.replace(search, () => replacement);
}

export function patchSearch(source) {
  const guard = source.match(
    / *if \(window\.location\.protocol === "file:" && !shownWarning\) \{[\s\S]*?return;\s*\}\n/,
  );
  if (!guard) throw new Error("Could not find Quarto's file:// search warning.");
  const patched = replaceOnce(source, guard[0], "", "file:// search warning");
  return replaceOnce(
    patched,
    'await fetch(offsetURL("search.json"))',
    "await loadOfflineSearchData()",
    "search index request",
  ) + `
function loadOfflineSearchData() {
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = offsetURL("site_libs/quarto-search/search-data.js");
    script.onload = () =>
      resolve({ status: 200, json: () => Promise.resolve(window.offlineSearchData) });
    script.onerror = () => reject(new Error("Could not load the offline search index."));
    document.head.append(script);
  });
}
`;
}

export function bundleQuartoScripts(quarto, tabsets) {
  const tabsetBody = replaceOnce(
    tabsets, "export function init()", "function init()", "tabset export",
  );
  const quartoBody = replaceOnce(
    quarto, 'import * as tabsets from "./tabsets/tabsets.js";', "", "tabset import",
  );
  const bundle = `(() => {
"use strict";
const tabsets = (() => {
${tabsetBody}
return { init };
})();
${quartoBody}
})();
`;
  if (/^\s*(import|export)\b/m.test(bundle)) {
    throw new Error("Quarto's page scripts contain an import or export that was not bundled.");
  }
  return bundle;
}

export function transformHtml(html, file) {
  const depth = file.split("/").length - 1;
  const root = "../".repeat(depth);
  const slides = new Set();

  const result = html
    .replace(/<script\b[^>]*tabsets\/tabsets\.js[^>]*><\/script>\n?/g, "")
    .replace(/(<script\b[^>]*quarto-html\/quarto\.js")\s+type="module"/g, "$1 defer")
    .replace(/<script\b[^>]*(?:polyfill\.min\.js|hypothes\.is)[^>]*><\/script>\n?/g, "")
    .replace(/https:\/\/cdn\.jsdelivr\.net\/npm\/mathjax@3\/es5\/[\w-]+\.js/g, root + mathJaxFile)
    // The bundled standard slides replace the solarised variants.
    .replace(/\s*<a\b[^>]*slides-solarized\.pdf"[^>]*>[\s\S]*?<\/a>/g, "")
    // Not every browser can show a PDF inside a page, so link its first slide instead.
    .replace(
      /<iframe class="lecture-preview" src="([^"]+)" title="Preview of ([^"]*?) lecture slides"[^>]*><\/iframe>|<iframe class="lecture-preview" src="([^"]+)" title="Preview of ([^"]*)"[^>]*><\/iframe>/g,
      (_, src, title, otherSrc, otherTitle) => {
        const lecture = (src ?? otherSrc).match(/\/lectures\/([\w-]+)\//)?.[1];
        if (!lecture) throw new Error(`Unrecognised lecture preview in ${file}: ${src ?? otherSrc}`);
        return `<a href="${src ?? otherSrc}" class="lecture-deck-preview lecture-deck-image" target="_blank" rel="noopener noreferrer">
  <img src="${root}${slidesFolder}/${lecture}.png" alt="First slide of ${title ?? otherTitle}">
</a>`;
      },
    )
    .replace(lecturePattern, (_, repository, lecture) => {
      slides.add(`${repository}/${lecture}`);
      return `${root}${slidesFolder}/${lecture}.pdf`;
    })
    // The PDF edition is not part of the offline copy, so drop its placeholder.
    .replace(/<div class="handbook-download">[\s\S]*?<\/div>\n?/g, "")
    // Keep "Open the online handbook" online; make links to specific pages local.
    .replace(
      new RegExp(`href="${siteUrl.replaceAll(".", "\\.")}/((?!updates\\.html)[^"]+)"`, "g"),
      (_, target) => `href="${root}${target}"`,
    );

  return { html: result, slides };
}

export function onlineResources(html) {
  const found = [];
  for (const [tag] of html.matchAll(/<(?:script|img|iframe|video|audio|source|link|embed)\b[^>]*>/gi)) {
    const url = tag.match(/\s(?:src|href|poster)="((?:https?:)?\/\/[^"]*)"/i)?.[1];
    if (url && !/\srel="(?:canonical|license)"/i.test(tag)) found.push(url);
  }
  return found;
}

function listFiles(directory) {
  return fs.readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(directory, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"))
    .sort();
}

export function convertSite(site) {
  const at = (file) => path.join(site, file);
  const edit = (file, change) => fs.writeFileSync(at(file), change(fs.readFileSync(at(file), "utf8")));

  // The PDF edition covers selected chapters only.
  fs.rmSync(at("downloads"), { recursive: true, force: true });
  fs.rmSync(at(".nojekyll"), { force: true });

  edit("site_libs/quarto-search/quarto-search.js", patchSearch);
  const searchData = JSON.parse(fs.readFileSync(at("search.json"), "utf8"));
  fs.writeFileSync(
    at("site_libs/quarto-search/search-data.js"),
    `window.offlineSearchData = ${JSON.stringify(searchData)};\n`,
  );
  fs.rmSync(at("search.json"));

  const tabsets = fs.readFileSync(at("site_libs/quarto-html/tabsets/tabsets.js"), "utf8");
  edit("site_libs/quarto-html/quarto.js", (source) => bundleQuartoScripts(source, tabsets));
  fs.rmSync(at("site_libs/quarto-html/tabsets"), { recursive: true });

  const slides = new Set();
  const problems = [];
  for (const file of listFiles(site)) {
    if (file.endsWith(".html")) {
      edit(file, (source) => {
        const page = transformHtml(source, file);
        page.slides.forEach((slide) => slides.add(slide));
        onlineResources(page.html).forEach((url) => problems.push(`${file} loads ${url}`));
        if (/<script\b[^>]*type="module"/.test(page.html)) problems.push(`${file} uses a module script`);
        return page.html;
      });
    } else if (file.endsWith(".css")) {
      // Web fonts fall back to the system fonts already named in the theme.
      edit(file, (source) => source.replace(/@import\s*(?:url\()?(["']?)https?:[^"')]*\1\)?\s*;/g, ""));
      if (/@import\s*(?:url\()?["']?https?:|url\(["']?https?:/.test(fs.readFileSync(at(file), "utf8"))) {
        problems.push(`${file} loads an online stylesheet, font or image`);
      }
    }
  }
  if (problems.length > 0) throw new Error(`Not ready for offline use:\n${problems.join("\n")}`);
  return [...slides].sort();
}

async function download(url, destination, sha256) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${response.status} while downloading ${url}`);
  const contents = Buffer.from(await response.arrayBuffer());
  if (sha256 && createHash("sha256").update(contents).digest("hex") !== sha256) {
    throw new Error(`Unexpected checksum for ${url}`);
  }
  if (destination.endsWith(".pdf") && contents.subarray(0, 5).toString() !== "%PDF-") {
    throw new Error(`Expected a PDF at ${url}`);
  }
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.writeFileSync(destination, contents);
}

async function main() {
  const { values } = parseArgs({
    options: {
      site: { type: "string", default: "_site" },
      output: { type: "string" },
      "lectures-ref": { type: "string", default: "main" },
    },
  });
  const settings = JSON.parse(fs.readFileSync(path.join(projectRoot, "_semester.json"), "utf8"));
  const name = `BEDA-${settings["edition-year"]}-offline`;
  const output = path.resolve(values.output ?? path.join(projectRoot, `${name}.zip`));
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "beda-offline-"));

  try {
    const site = path.join(work, name);
    fs.cpSync(path.resolve(values.site), site, { recursive: true });
    const slides = convertSite(site);
    await Promise.all([
      download(mathJax.url, path.join(site, mathJaxFile), mathJax.sha256),
      ...slides.map(async (slide) => {
        const [repository, lecture] = slide.split("/");
        const slideFile = path.join(site, slidesFolder, lecture);
        await download(
          `https://raw.githubusercontent.com/BIOL2022/${repository}/${values["lectures-ref"]}/lectures/${lecture}/slides.pdf`,
          `${slideFile}.pdf`,
        );
        execFileSync("pdftoppm", [
          "-png", "-singlefile", "-f", "1", "-scale-to-x", "1280", "-scale-to-y", "-1",
          `${slideFile}.pdf`, slideFile,
        ]);
      }),
    ]);

    execFileSync(process.execPath, [path.join(projectRoot, "scripts/check_navigation.js"), site], {
      stdio: "inherit",
    });
    fs.rmSync(output, { force: true });
    execFileSync("zip", ["-r", "-q", "-X", output, name, "-x", "*.DS_Store"], { cwd: work });
    const megabytes = (fs.statSync(output).size / 1e6).toFixed(0);
    console.log(`${output}: ${megabytes} MB, ${slides.length} slide PDFs from ${values["lectures-ref"]}`);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  await main();
}
