/**
 * Runs the CLI the way users get it: only the files `npm publish` would ship,
 * copied outside the monorepo, with only the external dependencies installed.
 *
 * The other CLI tests run bin/clidev.js (the unbundled source), where every
 * file resolves from the workspace. They cannot notice a runtime file that is
 * missing from the webpack output or from the published package.
 */
const { execFileSync, execSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const pathLib = require("path");
const {
  buildMinimalPdf,
} = require("../../../pdf-extraction/__tests__/helpers/minimalPdf");

const cliDir = pathLib.resolve(__dirname, "..", "..");
const packagesDir = pathLib.resolve(cliDir, "..");

// Not bundled (see `externals` in webpack.config.js, and the runtime lookup of
// @napi-rs/canvas in pdf-extraction): npm installs these next to the CLI.
const EXTERNALS = [
  { name: "yargs", from: cliDir },
  { name: "wasm-vips", from: pathLib.join(packagesDir, "thumbgen-image") },
  {
    name: "@napi-rs/canvas",
    from: pathLib.join(packagesDir, "pdf-extraction"),
  },
];

/** Find an installed package's directory, walking up like Node does. */
function findPackageDir({ name, from }) {
  let dir = from;
  for (;;) {
    const candidate = pathLib.join(dir, "node_modules", name);
    if (fs.existsSync(candidate)) return fs.realpathSync(candidate);
    const parent = pathLib.dirname(dir);
    if (parent === dir) throw new Error(`${name} is not installed`);
    dir = parent;
  }
}

describe("published package", () => {
  jest.setTimeout(60000);

  let tmpDir;
  let cliPath;
  let workDir;

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(pathLib.join(os.tmpdir(), "tscmd-package-"));
    const installDir = pathLib.join(tmpDir, "install");
    const packed = JSON.parse(
      execSync("npm pack --dry-run --json --ignore-scripts", {
        cwd: cliDir,
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "ignore"],
      }),
    );
    for (const { path } of packed[0].files) {
      const target = pathLib.join(installDir, path);
      fs.mkdirSync(pathLib.dirname(target), { recursive: true });
      fs.copyFileSync(pathLib.join(cliDir, path), target);
    }
    for (const external of EXTERNALS) {
      const link = pathLib.join(installDir, "node_modules", external.name);
      fs.mkdirSync(pathLib.dirname(link), { recursive: true });
      fs.symlinkSync(findPackageDir(external), link, "junction");
    }
    cliPath = pathLib.join(installDir, "bin", "cli.js");
  });

  afterAll(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    workDir = fs.mkdtempSync(pathLib.join(tmpDir, "work-"));
  });

  function run(...args) {
    return execFileSync(process.execPath, [cliPath, ...args], {
      cwd: tmpDir,
      encoding: "utf-8",
      timeout: 30000,
    });
  }

  test("indexer --fulltext extracts text from a PDF", () => {
    fs.writeFileSync(
      pathLib.join(workDir, "sample.pdf"),
      buildMinimalPdf("zebrafish quantum"),
    );

    run("indexer", "--fulltext", workDir);

    const fullTextPath = pathLib.join(workDir, ".ts", "tsft.jsonl");
    expect(fs.existsSync(fullTextPath)).toBe(true);
    const entry = JSON.parse(fs.readFileSync(fullTextPath, "utf-8"));
    expect(entry.p).toBe("sample.pdf");
    expect(entry.t).toContain("zebrafish");
  });

  test("thumbgen creates a thumbnail for an image", () => {
    fs.copyFileSync(
      pathLib.join(cliDir, "__test__", "test.jpg"),
      pathLib.join(workDir, "photo.jpg"),
    );

    run("thumbgen", workDir);

    expect(fs.existsSync(pathLib.join(workDir, ".ts", "photo.jpg.jpg"))).toBe(
      true,
    );
  });
});
