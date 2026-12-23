/**
The MIT License (MIT)
Copyright (c) 2021-present TagSpaces Authors

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

 THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
 */

const tsPaths = require("./paths");
const { createTextIndex, extractTextContent } = require("./utils-io");
const {
  arrayBufferToBuffer,
  streamToBuffer,
  setEntryLinks,
  extractTxtContentAndLinks,
} = require("./misc");
const { extractOfficeText, isOfficeExtension } = require("./office-extractor");
const AppConfig = require("./AppConfig");
const picomatch = require("picomatch/posix");
const { execFile } = require("child_process");

/** How many entries of a folder are read at the same time while listing it */
const MAX_CONCURRENT_STATS = 32;

/**
 * Hides a folder on Windows. Never rejects, the folder just stays visible.
 * attrib is started by its absolute path: Windows looks for a bare name in the
 * current folder first, so an attrib.exe planted there would be run instead.
 */
function hideFolderOnWindows(dirPath) {
  const systemRoot = process.env.SystemRoot || "C:\\Windows";
  return new Promise((resolve) => {
    execFile(
      systemRoot + "\\System32\\attrib.exe",
      ["+h", dirPath],
      { windowsHide: true },
      (err) => {
        if (err) console.warn("attrib error: " + err.message);
        resolve();
      },
    );
  });
}

/**
 * this is common module with io-node
 * @param fs
 * @param dirSeparator
 * @returns {{listDirectoryPromise: (function(*=, *=): Promise<unknown>), getPropertiesPromise: (function(*=): Promise<unknown>), loadTextFilePromise: (function(*=, *=): Promise<unknown>), extractTextContent: (function(*, *): string), isDirectory: (function(*=): Promise<unknown>)}}
 */
function createFsClient(fs, dirSeparator = AppConfig.dirSeparator) {
  function getPath(param) {
    if (typeof param === "object" && param !== null) {
      return param.path;
    } else if (param) {
      return param;
    }
    return "";
  }

  function mkdirpSync(dir) {
    fs.ensureDirSync(dir);
    //fs.mkdirSync(dir, { recursive: true });
  }

  function getLmdt(param) {
    if (typeof param === "object" && param !== null) {
      return param.lmdt;
    }
    return undefined;
  }

  function stat(param) {
    const path = getPath(param);
    return new Promise((resolve, reject) => {
      fs.lstat(path, (err, stat) => {
        if (err !== null) {
          resolve(false);
        } else {
          resolve(stat);
        }
      });
    });
  }

  /**
   * @param param
   * @returns {Promise<boolean>} catch reject if path not exists
   */
  function isDirectory(param) {
    const path = getPath(param);
    return new Promise((resolve, reject) => {
      fs.lstat(path, (err, fsStat) => {
        if (err !== null) {
          reject(err);
        } else {
          resolve(fsStat.isDirectory());
        }
      });
    });
  }

  function exist(param) {
    const path = getPath(param);
    return new Promise((resolve) => {
      fs.lstat(path, (err) => {
        if (err !== null) {
          resolve(false);
        } else {
          resolve(true);
        }
      });
    });
  }

  /**
   * @param param (path - deprecated or Object)
   * return on success: resolve Promise<TS.FileSystemEntry>
   *        on error:   resolve Promise<false> (file not exist) TODO rethink this to reject error too
   *        on timeout: reject error
   */
  function getPropertiesPromise(param) {
    const path = getPath(param);
    return new Promise((resolve) => {
      /* stats for file:
       * "dev":41, "mode":33204, "nlink":1, "uid":1000, "gid":1000,  "rdev":0,
       * "blksize":4096, "ino":2634172, "size":230, "blocks":24,  "atime":"2015-11-24T09:56:41.932Z",
       * "mtime":"2015-11-23T14:29:29.689Z", "ctime":"2015-11-23T14:29:29.689Z",  "birthtime":"2015-11-23T14:29:29.689Z",
       * "isFile":true, "path":"/home/somefile.txt" */
      fs.lstat(path, (err, stats) => {
        if (err) {
          resolve(false);
          return;
        }

        if (stats) {
          // Helper function to extract timestamp from various formats
          const getTimestamp = (msValue, dateValue) => {
            return typeof msValue === "number"
              ? msValue
              : dateValue && typeof dateValue.getTime === "function"
              ? dateValue.getTime()
              : dateValue;
          };

          const lmdt = getTimestamp(stats.mtimeMs, stats.mtime);
          const cdt =
            getTimestamp(stats.birthtimeMs, stats.birthtime) ||
            getTimestamp(stats.ctimeMs, stats.ctime);

          const fsEntry = {
            name: stats.isFile()
              ? tsPaths.extractFileName(path)
              : tsPaths.extractDirectoryName(path),
            isFile: stats.isFile(),
            size: stats.size,
            lmdt,
            cdt,
            path,
          };
          if (param.extractLinks) {
            extractTextContentLinks(fsEntry, true, true).then(() =>
              resolve(fsEntry),
            );
          } else {
            resolve(fsEntry);
          }
        } else {
          resolve(false);
        }
      });
    });
  }

  function saveTextFilePromise(param, content, overwrite) {
    return saveFilePromise(param, content, overwrite);
  }

  /**
   * Creates and hides the .ts folder a file is about to be written to. Only
   * needed on Windows, elsewhere the leading dot hides the folder. Never
   * rejects: if the folder cannot be created the write itself reports it.
   */
  async function ensureHiddenMetaFolder(filePath) {
    if (!AppConfig.isWin) {
      return;
    }
    const parts = filePath.split(dirSeparator);
    const index = parts.lastIndexOf(AppConfig.metaFolder, parts.length - 2);
    if (index < 1) {
      return;
    }
    const metaPath = parts.slice(0, index + 1).join(dirSeparator);
    try {
      if (fs.existsSync(metaPath)) {
        return;
      }
      await fs.mkdirp(metaPath);
    } catch (e) {
      return;
    }
    await hideFolderOnWindows(metaPath);
  }

  /**
   * @param param {path, lmdt} - last modified date; if provided will not saveFile if lmdt != file.lmdt
   * @param content
   * @param overwrite
   * @param
   * @returns {Promise<unknown>}
   */
  function saveFilePromise(param, content, overwrite = true) {
    const filePath = getPath(param);
    const lmdt = getLmdt(param);
    return new Promise((resolve, reject) => {
      function saveFile(entry, tContent) {
        ensureHiddenMetaFolder(entry.path).then(() => {
          fs.outputFile(entry.path, tContent, (error) => {
            if (error) {
              reject(error);
              return;
            }
            getPropertiesPromise(param).then((entryProps) => {
              resolve({ ...entry, ...entryProps });
            });
            //}
          });
        });
      }
      function getDefaultFile() {
        return {
          name: tsPaths.extractFileName(filePath, dirSeparator),
          isFile: true,
          path: filePath,
          extension: tsPaths.extractFileExtension(filePath, dirSeparator),
          size: content.length,
          isNewFile: true,
          tags: [],
        };
      }

      getPropertiesPromise(param)
        .then((entry) => {
          if (lmdt && lmdt !== entry.lmdt) {
            reject(new Error("File was modified externally"));
            return false;
          }
          if (!entry) {
            saveFile(getDefaultFile(), content);
          } else if (overwrite) {
            if (entry.isFile) {
              saveFile({ ...entry, isNewFile: false, tags: [] }, content);
            } /*else {  // directory exist!
            saveFile({ ...entry, isNewFile: true, tags: [] }, content);
          }*/
          }
          return true;
        })
        .catch((error) => {
          // Trying to save as new file
          console.log(
            "Getting properties for " + filePath + " failed with: " + error,
          );
          saveFile(getDefaultFile(), content);
        });
    });
  }

  /**
   * @param param: {path}
   * @param content: any
   * @param overwrite: boolean
   */
  async function saveBinaryFilePromise(param, content, overwrite) {
    function isStream(stream) {
      return (
        stream !== null &&
        typeof stream === "object" &&
        typeof stream.pipe === "function"
      );
    }

    /**
     * check if is node readable stream
     * @param stream
     * @returns {*|boolean}
     */
    function isReadableStream(stream) {
      return (
        isStream(stream) &&
        stream.readable !== false &&
        typeof stream._read === "function" &&
        typeof stream._readableState === "object"
      );
    }

    async function readWebStreamToBuffer(webStream) {
      const reader = webStream.getReader();
      const chunks = [];

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            break;
          }
          chunks.push(value);
        }

        // Concatenate the chunks into a single buffer
        return Buffer.concat(chunks);
      } finally {
        reader.releaseLock();
      }
    }

    let buff;
    if (isReadableStream(content)) {
      buff = await streamToBuffer(content);
    } else if (content instanceof ReadableStream) {
      // it is ReadableStream from web streams API
      buff = await readWebStreamToBuffer(content);
    } else {
      buff = arrayBufferToBuffer(content);
    }
    return saveFilePromise(param, buff, overwrite);
  }

  /**
   * @param path: string
   */
  function deleteFilePromise(path) {
    return new Promise((resolve, reject) => {
      fs.unlink(path, (error) => {
        if (error) {
          return reject(error);
        }
        return resolve(path);
      });
    });
  }

  /**
   * @param path: string
   * deprecated useTrash -> use moveToTrash from electron-io
   */
  function deleteDirectoryPromise(path) {
    return new Promise((resolve, reject) => {
      fs.rm(path, { recursive: true, force: true }, (error) => {
        if (error) {
          return reject(error);
        }
        return resolve(path);
      });
    });
  }

  function listMetaDirectoryPromise(param) {
    const path = getPath(param);
    const metaPath = tsPaths.getMetaDirectoryPath(path, dirSeparator);
    return new Promise((resolve) => {
      fs.readdir(metaPath, (error, entries) => {
        if (error) {
          // Listing must not create the .ts folder: it is created, hidden, by
          // the first file written to it, see ensureHiddenMetaFolder
          resolve([]);
          return;
        }
        resolve(
          entries.map((entry) => ({
            path: entry,
          })),
        );
      });
    });
  }

  async function extractAndSavePdf(entry, extractPDFcontent) {
    let textContent;
    const pdfContentPath = tsPaths.getMetaContentFileLocation(entry.path);
    const pdfStats = await stat({ path: pdfContentPath });

    if (
      pdfStats &&
      pdfStats.mtime.getTime &&
      pdfStats.mtime.getTime() > entry.lmdt
    ) {
      textContent = await getFileContentPromise(
        { path: pdfContentPath },
        "text",
      );
    } else if (typeof extractPDFcontent === "function") {
      try {
        const buffer = await getFileContentPromise(
          { path: entry.path },
          "arraybuffer",
        );
        textContent = await extractPDFcontent(buffer);
        await saveTextFilePromise({ path: pdfContentPath }, textContent, true);
      } catch (e) {
        console.warn(
          "Skipping PDF extraction: " +
            entry.name +
            (e.message ? " (" + e.message.split("\n")[0] + ")" : ""),
        );
      }
    }
    return textContent;
  }

  async function processDirectoryMeta(eentry) {
    const dirMetaContent = await listMetaDirectoryPromise({
      path: eentry.path,
    });
    const metaFolderPath = tsPaths.getMetaDirectoryPath(
      eentry.path,
      dirSeparator,
    );

    // Load folder metadata
    const folderMetaPath = tsPaths.getMetaFileLocationForDir(
      eentry.path,
      dirSeparator,
    );
    if (
      dirMetaContent.some(
        (meta) => metaFolderPath + dirSeparator + meta.path === folderMetaPath,
      )
    ) {
      try {
        eentry.meta = await fs.readJson(folderMetaPath);
      } catch (err) {
        // Corrupted or missing tsm.json — skip silently
      }
    }

    // Loading thumbs for folders tst.jpg
    // const folderThumbPath = tsPaths.getThumbFileLocationForDirectory(
    //   eentry.path,
    //   dirSeparator,
    // );
    // if (
    //   dirMetaContent.some(
    //     (meta) => metaFolderPath + dirSeparator + meta.path === folderThumbPath,
    //   ) &&
    //   // skipping meta folder
    //   !eentry.path.includes("/" + AppConfig.metaFolder)
    // ) {
    //   eentry.meta = { ...eentry.meta, thumbPath: folderThumbPath };
    // }
  }

  async function processMetaContent(path, enhancedEntries, metaContent, mode) {
    const metaFolderPath = tsPaths.getMetaDirectoryPath(path, dirSeparator);
    const metaExtLen = AppConfig.metaFileExt.length;
    const thumbExtLen = AppConfig.thumbFileExt.length;

    for (const metaEntry of metaContent) {
      const { path: metaPath } = metaEntry;

      // Process metadata JSON files
      if (metaPath.endsWith(AppConfig.metaFileExt)) {
        const baseName = metaPath.slice(0, -metaExtLen);
        const enhancedEntry = enhancedEntries.find(
          (entry) => entry.name === baseName && entry.isFile,
        );

        if (enhancedEntry) {
          try {
            const metaFilePath = metaFolderPath + dirSeparator + metaPath;
            const metaFileObj = await fs.readJson(metaFilePath);
            enhancedEntry.meta = { ...enhancedEntry.meta, ...metaFileObj };

            if (mode.includes("extractLinks") && metaFileObj?.description) {
              setEntryLinks(enhancedEntry, metaFileObj.description);
            }
          } catch (err) {
            console.warn(
              `Skipping corrupted metadata: ${metaPath}` +
                (err.message ? " (" + err.message.split("\n")[0] + ")" : ""),
            );
          }
        }
      }

      // Process thumbnails
      // if (metaPath.endsWith(AppConfig.thumbFileExt)) {
      //   const baseName = metaPath.slice(0, -thumbExtLen);
      //   const thumbPath =
      //     metaFolderPath + dirSeparator + encodeURIComponent(metaPath);
      //   const enhancedEntry = enhancedEntries.find(
      //     (entry) => entry.name === baseName,
      //   );
      //   console.log("Not setting tmb");
      //   if (enhancedEntry) {
      //     enhancedEntry.meta = { ...enhancedEntry.meta, thumbPath };
      //   }
      // }
    }
  }

  /** Fills in type, size and dates of a listed entry, following symlinks. */
  async function readEntryProperties(eentry) {
    const stats = await stat({ path: eentry.path });
    if (stats) {
      eentry.isFile = stats.isFile();
      eentry.size = stats.size;

      // Detect symlinks (lstat-based) and try to resolve target
      // type so they classify correctly as file vs folder.
      if (
        typeof stats.isSymbolicLink === "function" &&
        stats.isSymbolicLink()
      ) {
        eentry.isSymbolicLink = true;
        try {
          const targetStats = await new Promise((res) =>
            fs.stat(eentry.path, (err, s) => res(err ? null : s)),
          );
          if (targetStats) {
            eentry.isFile = targetStats.isFile();
            if (typeof fs.realpath === "function") {
              eentry.symlinkTargetPath = await new Promise((res) =>
                fs.realpath(eentry.path, (err, p) =>
                  res(err ? undefined : p),
                ),
              );
            }
          } else {
            // Broken symlink: treat as folder-like so it stays
            // visible but flagged.
            eentry.isFile = false;
            eentry.isBrokenSymlink = true;
          }
        } catch (_) {
          eentry.isFile = false;
          eentry.isBrokenSymlink = true;
        }
      }

      // Helper function to extract timestamp from various formats
      const getTimestamp = (msValue, dateValue) => {
        return typeof msValue === "number"
          ? msValue
          : dateValue && typeof dateValue.getTime === "function"
          ? dateValue.getTime()
          : dateValue;
      };

      // last modified time (mtime)
      eentry.lmdt = getTimestamp(stats.mtimeMs, stats.mtime);

      // created time: prefer birthtimeMs -> ctimeMs -> fall back to Date objects -> finally lmdt
      eentry.cdt =
        getTimestamp(stats.birthtimeMs, stats.birthtime) ||
        getTimestamp(stats.ctimeMs, stats.ctime) ||
        eentry.lmdt;
    }
  }

  /**
   * @param param      param.extractPDFcontent need to exist
   * @param mode = ['extractTextContent','extractLinks','loadMeta','extractThumbPath']
   * @param ignorePatterns
   * @returns {Promise<FileSystemEntry[]>}
   */
  function listDirectoryPromise(
    param,
    mode = ["extractThumbPath"],
    ignorePatterns = [],
  ) {
    const path = getPath(param);
    const loadMeta =
      mode.includes("loadMeta") || mode.includes("extractThumbPath");

    return new Promise(async (resolve, reject) => {
      try {
        const metaContent = loadMeta
          ? await listMetaDirectoryPromise(param)
          : [];

        const enhancedEntries = [];
        // Always ignore macOS AppleDouble/.DS_Store junk on top of the
        // per-location patterns (see AppConfig.defaultIgnorePatterns).
        const allPatterns = [
          ...AppConfig.defaultIgnorePatterns,
          ...ignorePatterns,
        ];
        const isMatch = allPatterns.length > 0 ? picomatch(allPatterns) : null;
        const separator = path.endsWith(dirSeparator) ? "" : dirSeparator;

        fs.readdir(path, async (error, entries) => {
          if (error) {
            // Directory not readable — skip
            resolve(enhancedEntries);
            return;
          }

          if (entries) {
            for (const entry of entries) {
              const entryPath = path + separator + entry;

              // Skip ignored patterns
              if (isMatch && (isMatch(entryPath) || isMatch(entry))) {
                continue;
              }

              enhancedEntries.push({
                name: entry,
                path: entryPath,
                tags: [],
                meta: {},
              });
            }

            // Several at once: on a network share every call is a round trip
            const unreadable = new Set();
            let next = 0;
            const readNext = async () => {
              while (next < enhancedEntries.length) {
                const eentry = enhancedEntries[next++];
                try {
                  await readEntryProperties(eentry);
                } catch (e) {
                  // Properties unavailable — entry added without stat data
                  unreadable.add(eentry);
                }
              }
            };
            await Promise.all(
              Array.from({ length: MAX_CONCURRENT_STATS }, readNext),
            );

            // One after the other, to keep the memory use low while indexing
            for (const eentry of enhancedEntries) {
              if (unreadable.has(eentry)) {
                continue;
              }
              try {
                // Handle directory meta
                if (!eentry.isFile && loadMeta) {
                  await processDirectoryMeta(eentry);
                }
                // Optionally extract text content and links
                if (mode.includes("extractTextContent")) {
                  await extractTextContentLinks(
                    eentry,
                    param.extendedExtraction || param.extractPDFcontent,
                    mode.includes("extractLinks"),
                  );
                }
              } catch (e) {
                // Metadata unavailable — entry added without it
              }
            }

            // Process meta content
            if (metaContent.length > 0) {
              await processMetaContent(
                path,
                enhancedEntries,
                metaContent,
                mode,
              );
            }
            resolve(enhancedEntries);
          }
        });
      } catch (e) {
        reject(new Error("Error listing directory " + path));
      }
    });
  }

  async function extractTextContentLinks(
    eentry,
    extendedExtraction = false,
    extractLinks = false,
  ) {
    try {
      // Skip directories — only extract text from files
      if (!eentry.isFile) {
        return;
      }
      // Security: a symlink in a shared folder can point to a private file,
      // whose text would then be written to the shared .ts folder
      if (eentry.isSymbolicLink) {
        return;
      }
      // Skip files larger than 128MB to avoid ERR_STRING_TOO_LONG crashes
      const MAX_TEXT_EXTRACT_SIZE = 128 * 1024 * 1024;
      if (eentry.size && eentry.size > MAX_TEXT_EXTRACT_SIZE) {
        return;
      }
      const fileName = eentry.name.toLowerCase();

      // extendedExtraction is the Pro extractor: either the PDF parser
      // function (Pro) or a falsy value (Lite). Truthy = also do Office.
      if (fileName.endsWith(".pdf")) {
        if (!extendedExtraction) return;
        const textContent = await extractAndSavePdf(eentry, extendedExtraction);
        eentry.textContent = createTextIndex(textContent);
        if (textContent && extractLinks) {
          setEntryLinks(eentry, textContent);
        }
      } else if (isOfficeExtension(fileName)) {
        if (!extendedExtraction) return;
        // ZIP-based office/epub formats — read as binary, extract via JSZip
        const ext = fileName.substring(fileName.lastIndexOf("."));
        const buffer = await getFileContentPromise(
          { path: eentry.path },
          "arraybuffer",
        );
        const textContent = await extractOfficeText(buffer, ext);
        eentry.textContent = createTextIndex(textContent);
        if (textContent && extractLinks) {
          setEntryLinks(eentry, textContent);
        }
      } else {
        const textContent = await getFileContentPromise(
          { path: eentry.path },
          "text",
        );
        extractTxtContentAndLinks(eentry, textContent, extractLinks);
      }
    } catch (error) {
      console.warn(
        `Skipping text extraction: ${eentry.name}` +
          (error.message ? " (" + error.message.split("\n")[0] + ")" : ""),
      );
    }
  }

  /**
   * @param param: { path: }
   * @param isPreview: boolean
   * @returns {Promise<string>}
   */
  function loadTextFilePromise(param, isPreview = false) {
    const filePath = getPath(param);
    return new Promise((resolve, reject) => {
      if (isPreview) {
        const stream = fs.createReadStream(filePath, {
          start: 0,
          end: 10000,
        });

        stream.on("error", (err) => {
          reject(err);
        });

        const chunks = [];
        stream.on("data", (chunk) => {
          chunks.push(chunk.toString());
          // console.log('stream data ' + chunk);
        });

        stream.on("end", () => {
          const textContent = chunks.join("");
          resolve(textContent);
          // console.log('final output ' + string);
        });
      } else {
        fs.readFile(filePath, "utf8", (error, content) => {
          if (error) {
            reject(error);
          } else {
            resolve(content);
          }
        });
      }
    });
  }

  /**
   * @param param
   * @param type = text | arraybuffer (for text you can use loadTextFilePromise with preview option too)
   * @returns {Promise<ArrayBuffer>}
   */
  function getFileContentPromise(param, type = "arraybuffer") {
    const filePath = getPath(param);
    return new Promise((resolve, reject) => {
      const encoding = type === "text" ? "utf8" : null;
      fs.readFile(filePath, encoding, (error, content) => {
        if (error) {
          reject(error);
        } else {
          resolve(content);
        }
      });
    });
  }

  function createDirectoryPromise(dirPath) {
    console.log("Creating directory: " + dirPath);
    return new Promise((resolve, reject) => {
      fs.mkdirp(dirPath, (error) => {
        if (error) {
          reject(
            new Error("Error creating folder: " + dirPath + " with " + error),
          );
          return;
        }
        resolve(dirPath);
      });
    });
  }

  function copyFilePromise(sourceFilePath, targetFilePath) {
    console.log("Copying file: " + sourceFilePath + " to " + targetFilePath);
    return new Promise((resolve, reject) => {
      if (sourceFilePath === targetFilePath) {
        reject(
          'Trying to copy over the same file. Copying "' +
            sourceFilePath +
            '" failed',
        );
      }
      isDirectory(sourceFilePath)
        .then((isDir) => {
          if (isDir) {
            reject(
              "Trying to copy a file: " + sourceFilePath + ". Copying failed",
            );
          } else {
            ensureHiddenMetaFolder(targetFilePath).then(() => {
              fs.copy(sourceFilePath, targetFilePath, (error) => {
                // TODO https://github.com/jprichardson/node-fs-extra/blob/master/lib/copy/copy.js
                if (error) {
                  reject(error); //"Copying: " + sourceFilePath + " failed.",
                  return;
                }
                resolve([sourceFilePath, targetFilePath]);
              });
            });
          }
        })
        .catch((e) => {
          reject(
            'Source file does not exist. Copying file "' +
              sourceFilePath +
              '" failed',
          );
        });
    });
  }

  function renameFilePromise(
    filePath,
    newFilePath,
    onProgress = undefined,
    force = false,
  ) {
    console.log("Renaming file: " + filePath + " to " + newFilePath);
    // stopWatchingDirectories();
    return new Promise((resolve, reject) => {
      if (filePath === newFilePath) {
        reject(
          'Source and target file paths are the same. Renaming of "' +
            filePath +
            '" failed',
        );
        return;
      }
      stat({ path: filePath }).then((sourceStat) => {
        if (!sourceStat) {
          reject(
            'Source file does not exist. Renaming of "' + filePath + '" failed',
          );
        } else if (sourceStat.isDirectory()) {
          moveDirectoryPromise(
            { path: filePath },
            newFilePath,
            onProgress,
          ).then(() => resolve([filePath, newFilePath]));
        } else {
          stat({ path: newFilePath }).then(async (destStat) => {
            if (destStat) {
              if (force) {
                await deleteFilePromise(newFilePath);
              } else {
                reject(
                  'Target filename "' +
                    newFilePath +
                    '" exists. Renaming of "' +
                    filePath +
                    '" failed',
                );
                return;
              }
            }
            const destDirPath = tsPaths.extractParentDirectoryPath(
              newFilePath,
              AppConfig.dirSeparator,
            );
            await ensureHiddenMetaFolder(newFilePath);
            fs.mkdirp(destDirPath, (error) => {
              stat({ path: destDirPath }).then((destDirStat) => {
                if (!destDirStat) {
                  reject(
                    'Destination dir "' +
                      destDirPath +
                      '" not exists. Renaming of "' +
                      filePath +
                      '" failed',
                  );
                } else if (sourceStat.dev === destDirStat.dev) {
                  fs.move(filePath, newFilePath, { clobber: true }, (error) => {
                    // TODO webdav impl
                    if (error) {
                      reject(error); //"Renaming: " + filePath + " failed with: " + error
                      return;
                    }
                    resolve([filePath, newFilePath]);
                  });
                } else {
                  fs.copy(filePath, newFilePath, (error) => {
                    if (error) {
                      reject(error); //"Copying: " + filePath + " failed.");
                      return;
                    }
                    fs.unlink(filePath, (error) => {
                      if (error) {
                        console.log(
                          "renameFilePromise delete " + filePath + " file:",
                          error,
                        );
                      }
                      resolve([filePath, newFilePath]);
                    });
                  });
                }
              });
            });
          });
        }
      });
    });
  }

  function renameDirectoryPromise(dirPath, newDirName) {
    const newDirPath =
      tsPaths.extractParentDirectoryPath(dirPath, AppConfig.dirSeparator) +
      AppConfig.dirSeparator +
      newDirName.trim();
    return getPropertiesPromise(dirPath).then((dirProp) => {
      return new Promise(async (resolve, reject) => {
        if (await exist(newDirPath)) {
          reject(
            'Directory "' +
              newDirPath +
              '" exists. Renaming of "' +
              dirPath +
              '" failed',
          );
        } else {
          if (!dirProp.isFile) {
            fs.move(
              dirPath,
              newDirPath,
              {
                clobber: true,
              },
              (error) => {
                if (error) {
                  reject('Renaming "' + dirPath + '" failed with: ' + error);
                  return;
                }
                resolve(newDirPath);
              },
            );
          } else {
            reject(
              "Path is not a directory. Renaming of " + dirPath + " failed.",
            );
          }
        }
      });
    });
  }

  /**
   * https://github.com/jprichardson/node-fs-extra/issues/594
   * @param param
   * @param newDirPath
   * @param onProgress
   * @returns {Promise<string>} newDirPath
   */
  function moveDirectoryPromise(param, newDirPath, onProgress = undefined) {
    let dirPath = getPath(param);
    console.log("Move dir: " + dirPath + " to " + newDirPath);
    // stopWatchingDirectories();
    return new Promise((resolve, reject) => {
      if (dirPath === newDirPath) {
        reject("Trying to move in the same directory. Moving failed");
        return;
      }
      mkdirpSync(newDirPath);
      // Merge semantics: copyDirectoryPromise uses fs.copy with clobber:true,
      // so same-named files in the destination get overwritten, files unique
      // to the destination are preserved (no data loss on dest). Then the
      // source is removed.
      copyDirectoryPromise(param, newDirPath, onProgress)
        .then(() => deleteDirectoryPromise(dirPath))
        .then(() => {
          resolve(newDirPath);
        })
        .catch((error) => {
          // Propagate so the renderer's .catch fires and the user sees
          // a real failure notification instead of an apparent success
          // that leaves the source directory undeleted on disk.
          console.debug("moveDirectoryPromise failed:", error);
          reject(error);
        });
    });
  }

  /**
   * https://github.com/jprichardson/node-fs-extra/issues/594
   * @param param
   * @param newDirPath
   * @param onProgress
   * @returns {Promise<string>} newDirPath
   */
  function copyDirectoryPromise(param, newDirPath, onProgress = undefined) {
    let dirPath = getPath(param);
    console.log("Copy dir: " + dirPath + " to " + newDirPath);
    // stopWatchingDirectories();
    return new Promise(async (resolve, reject) => {
      if (dirPath === newDirPath) {
        reject("Trying to copy in the same directory. Copy failed");
        return;
      }
      fs.ensureDir(newDirPath, (err) => {
        let part = 0;
        let running = true;
        fs.copy(
          dirPath,
          newDirPath,
          {
            clobber: true, // todo clobber is deprecated in copy replace with overwrite
            filter: async (src, dest) => {
              if (onProgress && running) {
                part += 1;
                const progress = {
                  loaded: part, //processedSize,
                  total: param.total,
                  // part: part,
                  key: newDirPath, //src,
                };
                onProgress(
                  progress,
                  () => {
                    running = false;
                  },
                  src,
                );
              }

              return running;
            },
          },
          (error) => {
            if (error) {
              reject("Copy: " + dirPath + " failed:" + error);
              return;
            }
            if (running) {
              resolve(newDirPath);
            } else {
              reject(new Error("Aborted"));
            }
          },
        );
      });
    });
  }

  return {
    isDirectory,
    listMetaDirectoryPromise,
    listDirectoryPromise,
    saveTextFilePromise,
    saveFilePromise,
    saveBinaryFilePromise,
    getPropertiesPromise,
    loadTextFilePromise,
    extractAndSavePdf,
    getFileContentPromise,
    createDirectoryPromise,
    copyFilePromise,
    renameFilePromise,
    renameDirectoryPromise,
    moveDirectoryPromise,
    copyDirectoryPromise,
    deleteFilePromise,
    deleteDirectoryPromise,
    mkdirpSync,
  };
}

module.exports = {
  createFsClient,
  hideFolderOnWindows,
};
