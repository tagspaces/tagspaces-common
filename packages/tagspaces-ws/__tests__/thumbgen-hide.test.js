const fs = require("fs");
const os = require("os");
const pathLib = require("path");

const mockExecFile = jest.fn((cmd, args, ...rest) => rest.pop()(null));
jest.mock("child_process", () => ({
  ...jest.requireActual("child_process"),
  execFile: (...args) => mockExecFile(...args),
}));
const AppConfig = require("@tagspaces/tagspaces-common/AppConfig");
const { runThumbGen } = require("../operations");

describe("thumbnail generation on Windows", () => {
  const { isWin } = AppConfig;
  const { SystemRoot } = process.env;
  let tmpRoot;

  beforeEach(() => {
    tmpRoot = fs.realpathSync(
      fs.mkdtempSync(pathLib.join(os.tmpdir(), "ts-thumbgen-")),
    );
    AppConfig.isWin = true;
    process.env.SystemRoot = "D:\\Win";
  });

  afterEach(() => {
    AppConfig.isWin = isWin;
    if (SystemRoot === undefined) delete process.env.SystemRoot;
    else process.env.SystemRoot = SystemRoot;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  test("hides a new .ts folder with attrib from the system folder", async () => {
    const image = pathLib.join(tmpRoot, "img.jpg");
    fs.copyFileSync(
      pathLib.join(__dirname, "..", "..", "common", "img.jpg"),
      image,
    );

    await runThumbGen({ paths: [image] });

    expect(fs.existsSync(pathLib.join(tmpRoot, ".ts", "img.jpg.jpg"))).toBe(
      true,
    );
    expect(mockExecFile).toHaveBeenCalledTimes(1);
    expect(mockExecFile.mock.calls[0].slice(0, 2)).toEqual([
      // a bare "attrib" would run an attrib.exe from the current folder
      "D:\\Win\\System32\\attrib.exe",
      ["+h", pathLib.join(tmpRoot, ".ts")],
    ]);
  });
});
