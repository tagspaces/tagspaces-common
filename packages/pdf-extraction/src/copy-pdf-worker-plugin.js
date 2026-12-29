"use strict";

const fs = require("fs");
const path = require("path");

const WORKER_FILE = "pdf.worker.mjs";

/**
 * Webpack plugin for every bundle that includes this package.
 *
 * pdfjs loads its worker from a separate file at runtime, which webpack does
 * not see. Without it next to the bundle, PDF text extraction fails for each
 * file while everything else keeps working, so a missing file must fail the
 * build rather than log a warning.
 */
class CopyPdfWorkerPlugin {
  apply(compiler) {
    compiler.hooks.thisCompilation.tap("CopyPdfWorkerPlugin", (compilation) => {
      const { Compilation, sources } = compiler.webpack;
      compilation.hooks.processAssets.tap(
        {
          name: "CopyPdfWorkerPlugin",
          stage: Compilation.PROCESS_ASSETS_STAGE_ADDITIONAL,
        },
        () => {
          // Resolved from this package, so it matches the bundled pdfjs.
          const source = require.resolve(
            `pdfjs-dist/legacy/build/${WORKER_FILE}`,
          );
          compilation.emitAsset(
            path.basename(source),
            new sources.RawSource(fs.readFileSync(source)),
            // Keeps the minimizer away: ship the file exactly as pdfjs does.
            { minimized: true },
          );
        },
      );
    });
  }
}

module.exports = CopyPdfWorkerPlugin;
