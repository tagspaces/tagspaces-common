const fs = require("fs-extra");
const os = require("os");
const pathLib = require("path");
const mockExecFile = jest.fn((cmd, args, ...rest) => rest.pop()(null));
jest.mock("child_process", () => ({
  ...jest.requireActual("child_process"),
  execFile: (...args) => mockExecFile(...args),
}));
const AppConfig = require("@tagspaces/tagspaces-common/AppConfig");
const { createFsClient } = require("@tagspaces/tagspaces-common/io-fsclient");

// These tests exercise moveDirectoryPromise specifically — see the bug
// where a failure in the inner deleteDirectoryPromise was swallowed by
// `.catch(error => resolve(newDirPath))`, causing the UI to think the
// move succeeded even when the source folder remained on disk.

describe("io-fsclient moveDirectoryPromise", () => {
  let tmpRoot;
  let fsClient;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(pathLib.join(os.tmpdir(), "ts-iofsclient-"));
    fsClient = createFsClient(fs, pathLib.sep);
  });

  afterEach(async () => {
    if (tmpRoot && fs.existsSync(tmpRoot)) {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  test("moves a folder into an empty destination parent", async () => {
    const source = pathLib.join(tmpRoot, "source");
    const targetParent = pathLib.join(tmpRoot, "targetParent");
    const dest = pathLib.join(targetParent, "source");
    await fs.ensureDir(source);
    await fs.writeFile(pathLib.join(source, "a.txt"), "hello");
    await fs.ensureDir(targetParent);

    const result = await fsClient.moveDirectoryPromise({ path: source }, dest);

    expect(result).toBe(dest);
    expect(fs.existsSync(source)).toBe(false);
    expect(fs.existsSync(dest)).toBe(true);
    expect(await fs.readFile(pathLib.join(dest, "a.txt"), "utf8")).toBe("hello");
  });

  test("merges into an existing destination (overwrites same-named files, keeps unique dest files), and removes the source", async () => {
    const source = pathLib.join(tmpRoot, "source");
    const dest = pathLib.join(tmpRoot, "existingDest");
    await fs.ensureDir(source);
    await fs.writeFile(pathLib.join(source, "shared.txt"), "from-source");
    await fs.writeFile(pathLib.join(source, "only-in-source.txt"), "src-only");
    await fs.ensureDir(dest);
    await fs.writeFile(pathLib.join(dest, "shared.txt"), "from-dest");
    await fs.writeFile(pathLib.join(dest, "only-in-dest.txt"), "dest-only");

    await fsClient.moveDirectoryPromise({ path: source }, dest);

    // Source folder must be gone — this is the user-visible bug.
    expect(fs.existsSync(source)).toBe(false);
    // Source file wins on name collisions (merge with source-wins).
    expect(await fs.readFile(pathLib.join(dest, "shared.txt"), "utf8")).toBe(
      "from-source",
    );
    // Files unique to source are present in dest.
    expect(
      await fs.readFile(pathLib.join(dest, "only-in-source.txt"), "utf8"),
    ).toBe("src-only");
    // Files unique to old dest are preserved (the "merge, don't replace"
    // semantic the user explicitly asked us to keep).
    expect(
      await fs.readFile(pathLib.join(dest, "only-in-dest.txt"), "utf8"),
    ).toBe("dest-only");
  });

  test("rejects when moving into the same path", async () => {
    const source = pathLib.join(tmpRoot, "same");
    await fs.ensureDir(source);

    await expect(
      fsClient.moveDirectoryPromise({ path: source }, source),
    ).rejects.toMatch(/same directory/i);

    expect(fs.existsSync(source)).toBe(true);
  });

  test("regression: rejects (does NOT silently resolve) when the source delete fails", async () => {
    // Reproduce the original bug-class: copy succeeds, delete-source fails.
    // Prior to the fix, .catch swallowed this and the promise resolved as
    // success — the UI removed the source from the listing while the
    // folder was still on disk. The fix must propagate the error.
    const source = pathLib.join(tmpRoot, "source");
    const dest = pathLib.join(tmpRoot, "target", "source");
    await fs.ensureDir(source);
    await fs.writeFile(pathLib.join(source, "a.txt"), "hello");

    // Force a delete failure by hijacking the underlying fs.rm.
    // We inject the failure only for the source path so the cleanup in
    // afterEach can still tear the temp dir down via the unhijacked impl.
    const realRm = fs.rm;
    const rmSpy = jest
      .spyOn(fs, "rm")
      .mockImplementation((target, opts, cb) => {
        // Signature: fs.rm(path, options, callback). With fs-extra options
        // is sometimes omitted; handle both.
        const callback = typeof opts === "function" ? opts : cb;
        if (target === source) {
          return callback(
            Object.assign(new Error("simulated EBUSY on source"), {
              code: "EBUSY",
            }),
          );
        }
        return realRm.call(fs, target, opts, cb);
      });

    try {
      await expect(
        fsClient.moveDirectoryPromise({ path: source }, dest),
      ).rejects.toBeDefined();

      // Copy already happened (dest populated)…
      expect(fs.existsSync(dest)).toBe(true);
      expect(await fs.readFile(pathLib.join(dest, "a.txt"), "utf8")).toBe(
        "hello",
      );
      // …and crucially the source is still on disk. The user-visible
      // contract: a rejected promise lets the renderer suppress its
      // optimistic UI removal and surface the failure, so the on-disk
      // state and the UI stay consistent.
      expect(fs.existsSync(source)).toBe(true);
    } finally {
      rmSpy.mockRestore();
    }
  });
});

describe("io-fsclient metadata folder", () => {
  const { isWin } = AppConfig;
  const { SystemRoot } = process.env;
  let tmpRoot;
  let fsClient;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(pathLib.join(os.tmpdir(), "ts-iofsclient-"));
    fsClient = createFsClient(fs, pathLib.sep);
    mockExecFile.mockClear();
  });

  afterEach(async () => {
    AppConfig.isWin = isWin;
    if (SystemRoot === undefined) delete process.env.SystemRoot;
    else process.env.SystemRoot = SystemRoot;
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  test("listing the metadata of a folder without .ts creates nothing", async () => {
    await expect(fsClient.listMetaDirectoryPromise(tmpRoot)).resolves.toEqual(
      [],
    );
    expect(await fs.readdir(tmpRoot)).toEqual([]);
  });

  describe("on Windows the first file written to .ts hides the folder", () => {
    const metaPath = () => pathLib.join(tmpRoot, ".ts");
    const source = () => pathLib.join(tmpRoot, "source.json");

    beforeEach(async () => {
      AppConfig.isWin = true;
      process.env.SystemRoot = "D:\\Win";
      await fs.writeFile(source(), "{}");
    });

    const writers = {
      saveTextFilePromise: (target) =>
        fsClient.saveTextFilePromise({ path: target }, "{}", true),
      copyFilePromise: (target) => fsClient.copyFilePromise(source(), target),
      renameFilePromise: (target) =>
        fsClient.renameFilePromise(source(), target),
    };

    test.each(Object.keys(writers))("%s", async (name) => {
      const target = pathLib.join(metaPath(), "a.txt.json");
      await writers[name](target);

      expect(await fs.readFile(target, "utf8")).toBe("{}");
      expect(mockExecFile).toHaveBeenCalledTimes(1);
      expect(mockExecFile.mock.calls[0].slice(0, 2)).toEqual([
        // a bare "attrib" would run an attrib.exe from the current folder
        "D:\\Win\\System32\\attrib.exe",
        ["+h", metaPath()],
      ]);
    });

    test("attrib is started by absolute path without SystemRoot too", async () => {
      delete process.env.SystemRoot;
      await fsClient.saveTextFilePromise(
        { path: pathLib.join(metaPath(), "a.json") },
        "{}",
        true,
      );

      expect(mockExecFile.mock.calls[0][0]).toBe(
        "C:\\Windows\\System32\\attrib.exe",
      );
    });

    test("a file in a subfolder of .ts", async () => {
      const target = pathLib.join(metaPath(), "ai", "chat.json");
      await fsClient.saveTextFilePromise({ path: target }, "{}", true);

      expect(mockExecFile.mock.calls[0][1]).toEqual(["+h", metaPath()]);
    });

    test("an existing .ts and other folders are left alone", async () => {
      await fs.ensureDir(metaPath());
      await fsClient.saveTextFilePromise(
        { path: pathLib.join(metaPath(), "a.json") },
        "{}",
        true,
      );
      await fsClient.saveTextFilePromise(
        { path: pathLib.join(tmpRoot, "new", "a.txt") },
        "a",
        true,
      );

      expect(mockExecFile).not.toHaveBeenCalled();
    });
  });
});

describe("io-fsclient listDirectoryPromise", () => {
  const FILES = 200;
  let tmpRoot;

  beforeAll(async () => {
    tmpRoot = await fs.mkdtemp(pathLib.join(os.tmpdir(), "ts-iofsclient-"));
    await Promise.all(
      Array.from({ length: FILES }, (_, i) =>
        fs.writeFile(pathLib.join(tmpRoot, `file${i}.txt`), "x".repeat(i)),
      ),
    );
    await fs.ensureDir(pathLib.join(tmpRoot, "folder"));
  });

  afterAll(() => fs.rm(tmpRoot, { recursive: true, force: true }));

  /** fs with a slow lstat, as on a network share */
  function slowFs(onLstat = () => null) {
    const counter = { active: 0, max: 0 };
    const lstat = (path, callback) => {
      counter.active += 1;
      counter.max = Math.max(counter.max, counter.active);
      setTimeout(() => {
        counter.active -= 1;
        const error = onLstat(path);
        if (error) callback(error);
        else fs.lstat(path, callback);
      }, 5);
    };
    return { counter, fsClient: createFsClient({ ...fs, lstat }, pathLib.sep) };
  }

  test("reads the properties of up to 32 entries at once, in directory order", async () => {
    const { counter, fsClient } = slowFs();

    const start = Date.now();
    const entries = await fsClient.listDirectoryPromise(tmpRoot, []);
    const duration = Date.now() - start;

    expect(entries.map((e) => e.name)).toEqual(await fs.readdir(tmpRoot));
    expect(entries.find((e) => e.name === "file42.txt")).toMatchObject({
      isFile: true,
      size: 42,
    });
    expect(entries.find((e) => e.name === "folder").isFile).toBe(false);
    expect(counter.max).toBe(32);
    expect(duration).toBeLessThan(500);
  });

  test("an entry whose properties cannot be read is still listed", async () => {
    const { fsClient } = slowFs((path) =>
      path.endsWith("file7.txt") ? new Error("EACCES") : null,
    );

    const entries = await fsClient.listDirectoryPromise(tmpRoot, []);

    expect(entries).toHaveLength(FILES + 1);
    expect(entries.find((e) => e.name === "file7.txt")).toEqual({
      name: "file7.txt",
      path: pathLib.join(tmpRoot, "file7.txt"),
      tags: [],
      meta: {},
    });
  });
});

describe("io-fsclient text extraction and symlinks", () => {
  let tmpRoot;
  let root;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(pathLib.join(os.tmpdir(), "ts-iofsclient-"));
    root = pathLib.join(tmpRoot, "location");
    await fs.ensureDir(root);
  });

  afterEach(() => fs.rm(tmpRoot, { recursive: true, force: true }));

  test("the text of a symlinked file is not extracted, the file is still listed", async () => {
    const outside = pathLib.join(tmpRoot, "private.txt");
    await fs.writeFile(outside, "secret");
    await fs.writeFile(pathLib.join(root, "own.txt"), "public");
    await fs.symlink(outside, pathLib.join(root, "link.txt"));

    const entries = await createFsClient(fs, pathLib.sep).listDirectoryPromise(
      root,
      ["extractTextContent"],
    );
    const byName = (name) => entries.find((e) => e.name === name);

    expect(byName("own.txt").textContent).toContain("public");
    expect(byName("link.txt")).toMatchObject({
      isFile: true,
      isSymbolicLink: true,
    });
    expect(byName("link.txt").textContent).toBeUndefined();
  });

  test("the text of a symlinked PDF is not saved to .ts", async () => {
    const outside = pathLib.join(tmpRoot, "private.pdf");
    await fs.writeFile(outside, "%PDF-");
    await fs.symlink(outside, pathLib.join(root, "link.pdf"));
    const extractPDFcontent = jest.fn(async () => "secret");

    await createFsClient(fs, pathLib.sep).listDirectoryPromise(
      { path: root, extractPDFcontent },
      ["extractTextContent"],
    );

    expect(extractPDFcontent).not.toHaveBeenCalled();
    expect(await fs.readdir(root)).toEqual(["link.pdf"]);
  });
});
