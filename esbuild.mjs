// esbuild.mjs — bundle the extension host code. node-pty is a native module,
// so it stays external (loaded from node_modules at runtime). The webview
// script is bundled separately as a browser IIFE.
import * as esbuild from "esbuild";

const production = process.argv.includes("--production");
const watch = process.argv.includes("--watch");

/** @type {import('esbuild').BuildOptions} */
const extensionConfig = {
  entryPoints: ["src/extension.ts"],
  bundle: true,
  format: "cjs",
  platform: "node",
  target: "node18",
  outfile: "dist/extension.js",
  external: ["vscode", "@homebridge/node-pty-prebuilt-multiarch"],
  sourcemap: !production,
  minify: production,
  logLevel: "info",
};

/** @type {import('esbuild').BuildOptions} */
const webviewConfig = {
  entryPoints: ["src/webview/main.ts"],
  bundle: true,
  format: "iife",
  platform: "browser",
  target: "es2022",
  outfile: "dist/webview.js",
  sourcemap: !production,
  minify: production,
  logLevel: "info",
};

if (watch) {
  const ctxA = await esbuild.context(extensionConfig);
  const ctxB = await esbuild.context(webviewConfig);
  await ctxA.watch();
  await ctxB.watch();
  console.log("watching…");
} else {
  await esbuild.build(extensionConfig);
  await esbuild.build(webviewConfig);
}
