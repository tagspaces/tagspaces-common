const fs = require("fs");
const pathJs = require("path");

let listDirectoryPromise, getURLforPath, saveFilePromise, getPropertiesPromise, getFileContentPromise, saveBinaryFilePromise, createDirectoryPromise, copyFilePromise, renameFilePromise, renameDirectoryPromise, moveDirectoryPromise, copyDirectoryPromise, deleteFilePromise, deleteDirectoryPromise;
let createFile, createDir, expectFileExist, expectDirExist;

beforeAll(async () => {
  const aws3Module = require("@tagspaces/tagspaces-common-aws3");
  listDirectoryPromise = aws3Module.listDirectoryPromise;
  getURLforPath = aws3Module.getURLforPath;
  saveFilePromise = aws3Module.saveFilePromise;
  getPropertiesPromise = aws3Module.getPropertiesPromise;
  getFileContentPromise = aws3Module.getFileContentPromise;
  saveBinaryFilePromise = aws3Module.saveBinaryFilePromise;
  createDirectoryPromise = aws3Module.createDirectoryPromise;
  copyFilePromise = aws3Module.copyFilePromise;
  renameFilePromise = aws3Module.renameFilePromise;
  renameDirectoryPromise = aws3Module.renameDirectoryPromise;
  moveDirectoryPromise = aws3Module.moveDirectoryPromise;
  copyDirectoryPromise = aws3Module.copyDirectoryPromise;
  deleteFilePromise = aws3Module.deleteFilePromise;
  deleteDirectoryPromise = aws3Module.deleteDirectoryPromise;

  const utilsModule = require("./utils.js");
  createFile = utilsModule.createFile;
  createDir = utilsModule.createDir;
  expectFileExist = utilsModule.expectFileExist;
  expectDirExist = utilsModule.expectDirExist;

  const dirPath = pathJs.join(__dirname, "..", "buckets", "bucket1", "dir");
  try {
    fs.rmSync(dirPath, { recursive: true, force: true });
    console.log(`${dirPath} is deleted!`);
  } catch (err) {
    console.error(`Error while deleting ${dirPath}.`, err);
  }
  global.TextEncoder = require("util").TextEncoder;
  //global.TextDecoder = require('util').TextDecoder;
});
const location = {
  uuid: "testUuid",
  type: "1",
  name: "cloud location",
  accessKeyId: "S3RVER",
  secretAccessKey: "S3RVER",
  endpointURL: "http://localhost:4569",
};

test("listDirectoryPromise", async () => {
  const list = await listDirectoryPromise({
    path: "",
    bucketName: "bucket1",
    location,
  });
  //console.log("list:" + JSON.stringify(list));
  expect(list.length).toBeGreaterThan(0);
}); //, 5000);

test("getURLforPath", async () => {
  const url = await getURLforPath({
    path: "img.jpg",
    bucketName: "bucket1",
    location,
  });

  //console.log("url:" + JSON.stringify(url));
  expect(url.length).toBeGreaterThan(0);
});

test("getURLforPath encrypted file", async () => {
  const url = await getURLforPath({
    path: "img.jpg",
    bucketName: "bucket1",
    location,
    encryptionKey: "12345678901234567890123456789012",
  });

  //console.log("url:" + JSON.stringify(url));
  expect(url.length).toBeGreaterThan(0);
});

test("saveFilePromise/saveTextFilePromise", async () => {
  await createFile(location, "dir/test.txt");
});

test("getPropertiesPromiseFile", async () => {
  const param = await createFile(location, "dir/test_props.txt");

  const file = await getPropertiesPromise(param);
  expect(file.isFile).toBe(true);
});

test("getPropertiesPromiseDir", async () => {
  const param = await createDir(location, "dir/subdir_new/");

  const dir = await getPropertiesPromise(param);
  expect(dir.isFile).toBe(false);
});

describe("getPropertiesPromise with similar names", () => {
  const getProperties = (path) =>
    getPropertiesPromise({ path, bucketName: "bucket1", location });

  test("returns false for a missing file if another name starts with it", async () => {
    await createFile(location, "dir/report.txt.bak");

    expect(await getProperties("dir/report.txt")).toBe(false);
  });

  test("returns false for a missing folder if another name starts with it", async () => {
    await createFile(location, "dir/photos2/img.txt");

    expect(await getProperties("dir/photos")).toBe(false);
    expect(await getProperties("dir/photos/")).toBe(false);
  });

  // S3 lists docs.txt before docs/
  test("finds a folder without a slash at the end next to a similar file", async () => {
    await createFile(location, "dir/docs.txt");
    await createFile(location, "dir/docs/readme.txt");

    const dir = await getProperties("dir/docs");
    expect(dir.isFile).toBe(false);
    expect(dir.name).toBe("docs");
  });

  test("finds a folder that has only subfolders", async () => {
    await createFile(location, "dir/parent/child/readme.txt");

    expect((await getProperties("dir/parent/")).isFile).toBe(false);
  });
});

describe("getPropertiesPromise with an encryption key", () => {
  const encryptionKey = "12345678901234567890123456789012";
  const otherKey = "abcdefghijklmnopqrstuvwxyz123456";

  test("returns the properties of a file encrypted with this key", async () => {
    const param = {
      path: "dir/test_encrypted.txt",
      bucketName: "bucket1",
      location,
      encryptionKey,
    };
    await saveFilePromise(param, "secret");

    const file = await getPropertiesPromise(param);
    expect(file.isFile).toBe(true);
    expect(file.isEncrypted).toBe(true);
  });

  // true means: the file exists, but it can't be read with this key
  test("returns true for an encrypted file if the key is missing or wrong", async () => {
    const param = {
      path: "dir/test_encrypted2.txt",
      bucketName: "bucket1",
      location,
    };
    await saveFilePromise({ ...param, encryptionKey }, "secret");

    expect(await getPropertiesPromise(param)).toBe(true);
    expect(
      await getPropertiesPromise({ ...param, encryptionKey: otherKey })
    ).toBe(true);
  });

  test("returns true for a file that is not encrypted", async () => {
    const param = await createFile(location, "dir/test_not_encrypted.txt");

    expect(await getPropertiesPromise({ ...param, encryptionKey })).toBe(true);
  });

  test("returns a folder that is not encrypted as folder", async () => {
    const param = await createDir(location, "dir/subdir_not_encrypted/");

    const dir = await getPropertiesPromise({ ...param, encryptionKey });
    expect(dir.isFile).toBe(false);
  });

  test("returns false for a missing file", async () => {
    const file = await getPropertiesPromise({
      path: "dir/test_missing.txt",
      bucketName: "bucket1",
      location,
      encryptionKey,
    });
    expect(file).toBe(false);
  });
});

test("loadTextFilePromise/getFileContentPromise", async () => {
  const fileContent = "file content";
  const param = await createFile(location, "dir/test_props.txt", fileContent);
  const content = await getFileContentPromise(param);
  expect(content).toBe(fileContent);
});

test("saveFilePromise/saveTextFilePromise reject if the save fails", async () => {
  const { saveTextFilePromise } = require("@tagspaces/tagspaces-common-aws3");
  const param = {
    path: "dir/test_failed.txt",
    bucketName: "missing-bucket",
    location,
  };

  await expect(saveFilePromise(param, "content")).rejects.toMatchObject({
    name: "NoSuchBucket",
  });
  await expect(saveTextFilePromise(param, "content")).rejects.toMatchObject({
    name: "NoSuchBucket",
  });
});

test("saveBinaryFilePromise", async () => {
  const filePath = "dir/img.jpg";
  const param = {
    path: filePath,
    bucketName: "bucket1",
    location,
  };
  await saveBinaryFilePromise(
    param,
    fs.createReadStream(pathJs.resolve(__dirname, "../../img.jpg"))
  );
  expectFileExist(filePath, true);
});

test("createDirectoryPromise", async () => {
  await createDir(location, "dir/new_dir");
});

test("createDirectoryPromise succeeds if only tsm.json can't be saved", async () => {
  const bucketPath = pathJs.join(__dirname, "..", "buckets", "bucket1");
  const dirPath = pathJs.join(bucketPath, "dir", "dir_no_meta");
  // a file in place of the .ts folder, so the mock server can't save into it
  fs.mkdirSync(dirPath, { recursive: true });
  fs.writeFileSync(pathJs.join(dirPath, ".ts"), "");

  const param = { path: "dir/dir_no_meta", bucketName: "bucket1", location };
  expect(await createDirectoryPromise(param)).toBe("dir/dir_no_meta/");

  expectFileExist("dir/dir_no_meta/.ts/tsm.json", false);
  expect((await getPropertiesPromise(param)).isFile).toBe(false);
});

test("copyFilePromise", async () => {
  const filePath = "dir/test_copy.txt";
  const newFilePath = "dir/subdir/test_copy1.txt";
  const param = await createFile(location, filePath);
  await copyFilePromise(param, newFilePath);
  expectFileExist(newFilePath, true);
});

test("renameFilePromise", async () => {
  const filePath = "dir/test_rename.txt";
  const newFilePath = "dir/test_rename+d.txt";
  const param = await createFile(location, filePath);
  await renameFilePromise(param, newFilePath);
  expectFileExist(newFilePath, true);

  await renameFilePromise(
    {
      ...param,
      path: newFilePath,
    },
    filePath
  );
  expectFileExist(filePath, true);
});

test("renameDirectoryPromise", async () => {
  const dirPath = "dir/subdir1/";
  const newDirName = "subdir_renamed";
  const param = await createDir(location, dirPath);

  const newDirPath = await renameDirectoryPromise(param, newDirName);
  expectDirExist(dirPath, false);
  expectDirExist(newDirPath);
});

test("moveDirectoryPromise", async () => {
  const dirPath = "dir/subdir2/";
  const newDirPath = "dir/dir2/subdir_moved/";
  const param = await createDir(location, dirPath);

  await moveDirectoryPromise(param, newDirPath);
  expectDirExist(dirPath, false);
  expectDirExist(newDirPath);
});

test("copyDirectoryPromise", async () => {
  const dirPath = "dir/subdir_test/";
  const newDirPath = "dir/subdir_copy/";
  const param = await createDir(location, dirPath);
  await copyDirectoryPromise(param, newDirPath);
  expectDirExist(newDirPath);
});

test("deleteFilePromise", async () => {
  const filePath = "dir/test_file.txt";
  const param = await createFile(location, filePath);
  await deleteFilePromise(param);
  expectFileExist(filePath, false);
});

test("deleteDirectoryPromise", async () => {
  const dirPath = "dir/subdir_test/";
  const param = {
    path: dirPath,
    bucketName: "bucket1",
    location,
  };
  await createDirectoryPromise(param);
  const fsDirPath = pathJs.join(__dirname, "..", "buckets", "bucket1", dirPath);
  expect(fs.existsSync(fsDirPath)).toBe(true);
  await deleteDirectoryPromise(param);
  expect(fs.existsSync(fsDirPath)).toBe(false);
});
