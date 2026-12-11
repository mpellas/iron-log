#!/usr/bin/env node
// Smoke test — load the built index.html + app.js in a jsdom browser and assert the React tree
// renders without throwing. Runs twice:
//   1. web    — as the GitHub Pages site / installed PWA
//   2. native — pretending to be the Google Play build (Capacitor sets window.androidBridge),
//               then opens HELP and checks the native-only gating: no PWA install card, no tip
//               jar, privacy link still present.
// A render error or a failed gating check fails the build.

const fs = require("fs");
const path = require("path");
const { JSDOM, VirtualConsole } = require("jsdom");

const ROOT = path.join(__dirname, "..");
const indexHtml = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
const appJs = fs.readFileSync(path.join(ROOT, "app.js"), "utf8");

function runSmoke(mode) {
  return new Promise((resolve) => {
    const errors = [];
    const warnings = [];
    const vc = new VirtualConsole();
    vc.on("jsdomError", (err) => errors.push("jsdomError: " + (err && err.message || err)));
    vc.on("error", (msg) => errors.push("console.error: " + msg));
    vc.on("warn", (msg) => warnings.push("console.warn: " + msg));

    const dom = new JSDOM(indexHtml, {
      runScripts: "outside-only",
      pretendToBeVisual: true,
      virtualConsole: vc,
      url: mode === "native" ? "https://localhost/" : "https://mpellas.github.io/iron-log/",
    });
    const { window } = dom;
    if (!window.matchMedia) {
      window.matchMedia = () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {} });
    }
    if (!window.ResizeObserver) {
      window.ResizeObserver = class { observe(){} unobserve(){} disconnect(){} };
    }
    let swRegistered = false;
    if (!window.navigator.serviceWorker) {
      Object.defineProperty(window.navigator, "serviceWorker", {
        value: { register: () => { swRegistered = true; return Promise.resolve({ addEventListener(){}, update(){} }); } },
        configurable: true,
      });
    }
    // Capacitor core decides isNativePlatform() from the Android bridge object the native shell injects.
    if (mode === "native") window.androidBridge = { postMessage() {} };

    try {
      window.eval(appJs);
    } catch (e) {
      console.error(`✗ [${mode}] app.js threw at top level:`, e.message);
      console.error(e.stack);
      return resolve(false);
    }
    // Run the inline scripts from index.html (SW registration etc.) the way a browser would.
    for (const s of window.document.querySelectorAll("script:not([src])")) {
      try { window.eval(s.textContent); } catch (e) { errors.push("inline script: " + e.message); }
    }
    window.dispatchEvent(new window.Event("load"));

    setTimeout(() => {
      const doc = window.document;
      const root = doc.getElementById("root");
      const hasContent = root && root.children.length > 0;
      const checks = [];
      checks.push([hasContent, "#root rendered React content"]);

      // Native-gated sections: the PWA install card lives in ABOUT; tip jar + privacy link in HELP.
      const navBtn = (label) => [...doc.querySelectorAll(".nav-btn")].find((b) => b.textContent.trim() === label);
      const aboutBtn = navBtn("ABOUT");
      if (aboutBtn) aboutBtn.click();
      const aboutText = root ? root.textContent : "";
      const helpBtn = navBtn("HELP");
      if (helpBtn) helpBtn.click();
      setTimeout(() => {
        const text = root ? root.textContent : "";
        if (!aboutBtn) checks.push([false, "ABOUT nav button found"]);
        if (!helpBtn) checks.push([false, "HELP nav button found"]);
        const hasInstall = aboutText.includes("Install to Your Home Screen") || aboutText.includes("installs as a real app");
        const hasTip = text.includes("Support · Privacy");
        const hasPrivacyLink = text.includes("Privacy Policy");
        if (mode === "native") {
          checks.push([!hasInstall, "ABOUT hides the PWA install card"]);
          checks.push([!hasTip, "HELP hides the tip jar"]);
          checks.push([!swRegistered, "service worker not registered"]);
        } else {
          checks.push([hasInstall, "ABOUT shows the PWA install card"]);
          checks.push([swRegistered, "service worker registered"]);
        }
        checks.push([hasPrivacyLink, "HELP shows the privacy link"]);
        checks.push([errors.length === 0, `${errors.length} console errors`]);

        console.log(`--- ${mode} ---`);
        errors.forEach((e) => console.log("  ", e));
        warnings.slice(0, 5).forEach((w) => console.log("  ", w));
        checks.forEach(([ok, label]) => console.log(`${ok ? "✓" : "✗"} ${label}`));
        if (warnings.length) console.log(`⚠ ${warnings.length} console warnings (non-fatal)`);
        resolve(checks.every(([ok]) => ok));
      }, 300);
    }, 500);
  });
}

(async () => {
  const web = await runSmoke("web");
  const native = await runSmoke("native");
  process.exit(web && native ? 0 : 1);
})();
