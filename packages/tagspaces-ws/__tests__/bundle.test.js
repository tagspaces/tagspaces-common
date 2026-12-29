/**
 * Runs the built worker (build/index.js), which is what the app forks.
 *
 * The other tests require the source files, where pdfjs finds its worker file
 * through node_modules. The bundle needs that file next to it, so only running
 * the bundle shows whether the build is complete.
 */
const { fork } = require("child_process");
const fs = require("fs");
const os = require("os");
const pathLib = require("path");
const {
  buildMinimalPdf,
} = require("../../pdf-extraction/__tests__/helpers/minimalPdf");

const buildDir = pathLib.resolve(__dirname, "..", "build");

// Outside Electron there is no process.parentPort, so map it to Node's own
// child process channel before the bundle loads.
const PARENT_PORT_SHIM = `
process.parentPort = {
  on: (event, fn) => process.on(event, (data) => fn({ data })),
  postMessage: (message) => process.send(message),
};
`;

describe("built worker", () => {
  jest.setTimeout(60000);

  let tmpDir;
  let worker;

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(pathLib.join(os.tmpdir(), "ts-ws-bundle-"));
    const shimPath = pathLib.join(tmpDir, "parent-port-shim.js");
    fs.writeFileSync(shimPath, PARENT_PORT_SHIM);
    worker = fork(pathLib.join(buildDir, "index.js"), [], {
      execArgv: ["--require", shimPath],
      silent: true,
    });
  });

  afterAll(async () => {
    if (worker && worker.exitCode === null) {
      const exited = new Promise((resolve) => worker.once("exit", resolve));
      worker.kill();
      await exited;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function call(op, params) {
    return new Promise((resolve, reject) => {
      worker.once("message", resolve);
      worker.once("exit", (code) =>
        reject(new Error(`worker exited with code ${code}`)),
      );
      worker.send({ id: 1, op, params });
    });
  }

  test("indexer extracts text from a PDF", async () => {
    const workDir = pathLib.join(tmpDir, "docs");
    fs.mkdirSync(workDir);
    fs.writeFileSync(
      pathLib.join(workDir, "sample.pdf"),
      buildMinimalPdf("zebrafish quantum"),
    );

    const reply = await call("indexer", {
      directoryPath: workDir,
      extractText: true,
      extendedExtraction: true,
    });

    expect(reply).toMatchObject({ id: 1, ok: true });
    const fullTextPath = pathLib.join(workDir, ".ts", "tsft.jsonl");
    expect(fs.existsSync(fullTextPath)).toBe(true);
    expect(fs.readFileSync(fullTextPath, "utf-8")).toContain("zebrafish");
  });
});
