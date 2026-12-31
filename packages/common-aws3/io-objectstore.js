const {
  S3Client,
  GetObjectCommand,
  ListObjectsV2Command,
  HeadObjectCommand,
  PutObjectCommand,
  CopyObjectCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  CreateMultipartUploadCommand,
  UploadPartCommand,
  CompleteMultipartUploadCommand,
  AbortMultipartUploadCommand,
} = require("@aws-sdk/client-s3");
const { Upload } = require("@aws-sdk/lib-storage");
const { getSignedUrl } = require("@aws-sdk/s3-request-presigner");
const encodeS3URI = require("./encodeS3URI");
const CryptoJS = require("crypto-js");
const { v1: uuidv1 } = require("uuid");
const tsPaths = require("@tagspaces/tagspaces-common/paths");
const AppConfig = require("@tagspaces/tagspaces-common/AppConfig");
const picomatch = require("picomatch/posix");
const {
  extractTxtContentAndLinks,
} = require("@tagspaces/tagspaces-common/misc");
const {
  runPromisesSynchronously,
  loadJSONString,
} = require("@tagspaces/tagspaces-common/utils-io");

// limit of S3 for one DeleteObjects request
const MAX_DELETE_OBJECTS = 1000;

// Servers which keep the objects in a file system (e.g. S3Proxy) find the marker
// object `dir/` also as `dir`. Only this type tells that it is not a file.
const DIRECTORY_CONTENT_TYPE = "application/x-directory";

const locationsCache = [];
const awsRegions = [
  "us-central-1",
  "us-east-1",
  "us-east-2",
  "us-west-1",
  "us-west-2",
  "af-south-1",
  "ap-east-1",
  "ap-south-1",
  "ap-northeast-1",
  "ap-northeast-2",
  "ap-northeast-3",
  "ap-southeast-1",
  "ap-southeast-2",
  "ca-central-1",
  "eu-central-1",
  "eu-central-2",
  "eu-west-1",
  "eu-west-2",
  "eu-west-3",
  "eu-north-1",
  "eu-south-1",
  "me-south-1",
  "sa-east-1",
];

function s3(location) {
  if (location) {
    if (locationsCache[location.uuid]) {
      if (
        locationsCache[location.uuid].lastEditedDate === location.lastEditedDate
      ) {
        return locationsCache[location.uuid];
      }
    }
    const commonConfig = {
      //followRegionRedirects: true, // https://github.com/aws/aws-sdk-js-v3/blob/main/supplemental-docs/CLIENTS.md#s3
      signatureVersion: "v4", // needed for signed url of encrypted file
    };
    const advancedMode =
      location.endpointURL && location.endpointURL.length > 7;
    if (advancedMode) {
      const region =
        location.region && location.region.length > 0
          ? location.region
          : awsRegions.find((reg) => location.endpointURL.indexOf(reg) > -1);
      const config = {
        ...commonConfig,
        endpoint: location.endpointURL,
        region: region || "auto",
        credentials: {
          accessKeyId: location.accessKeyId,
          secretAccessKey: location.secretAccessKey,
          sessionToken: location.sessionToken,
        },
        forcePathStyle: true, // needed for minio
        //logger: console, //todo enable logging in dev build
      };
      locationsCache[location.uuid] = new S3Client(config);
    } else {
      const config = {
        ...commonConfig,
        region: location.region,
        credentials: {
          accessKeyId: location.accessKeyId,
          secretAccessKey: location.secretAccessKey,
        },
      };
      locationsCache[location.uuid] = new S3Client(config);
    }
    return locationsCache[location.uuid];
  } else {
    //for aws
    return new S3Client();
  }
}

const isValidEncryptionKey = (key) =>
  new TextEncoder().encode(key).length === 32;

/**
 * Must be called before anything is written: getEncryptionHeaders ignores an invalid key,
 * so the content would be stored without the customer key.
 */
function assertEncryptionKey(param) {
  if (param.encryptionKey && !isValidEncryptionKey(param.encryptionKey)) {
    throw new Error("Encryption key must be exactly 32 bytes");
  }
}

/**
 * @returns {} for an invalid key, so that files stored without encryption stay readable
 */
function getEncryptionHeaders(ENCRYPTION_KEY) {
  if (!isValidEncryptionKey(ENCRYPTION_KEY)) {
    return {};
  }
  const encoder = new TextEncoder();
  const ENCRYPTION_KEY_UINT8ARRAY = encoder.encode(ENCRYPTION_KEY);

  const ENCRYPTION_KEY_MD5 = CryptoJS.MD5(ENCRYPTION_KEY).toString(
    CryptoJS.enc.Base64,
  );
  return {
    SSECustomerAlgorithm: "AES256",
    SSECustomerKey: ENCRYPTION_KEY_UINT8ARRAY,
    SSECustomerKeyMD5: ENCRYPTION_KEY_MD5,
  };
}

/**
 * @param param param.path - needs to be not encoded s3().getSignedUrl - this will double encode it
 * @param expirationInSeconds
 * @returns {Promise<string>}
 */
const getURLforPath = (param, expirationInSeconds = 900) => {
  const path = normalizeRootPath(param.path);
  const bucketName = param.bucketName;
  if (!path || path.length < 1) {
    console.warn("Wrong path param for getURLforPath");
    return Promise.resolve("");
  }
  const params = {
    Bucket: bucketName,
    Key: path,
  };
  try {
    const s3Client = s3(param.location);
    const command = new GetObjectCommand(params);
    return getSignedUrl(s3Client, command, {
      expiresIn: expirationInSeconds,
    });
  } catch (e) {
    console.error("Error by getSignedUrl: ", e);
    return Promise.resolve("");
  }
};

/**
 * Lists all objects in the meta folder (.ts) of a directory.
 * Rejects if the listing fails, so callers can tell "no metadata" from "metadata unknown".
 * @param param
 * @returns {Promise<TS.FileSystemEntry[]>}
 */
const listMetaDirectoryPromise = async (param) => {
  const path = param.path;
  const params = {
    Delimiter: "/",
    Prefix:
      path !== "/" && path.length > 0
        ? normalizeRootPath(path + "/" + AppConfig.metaFolder + "/")
        : AppConfig.metaFolder + "/",
    Bucket: param.bucketName,
  };
  const s3Client = s3(param.location);
  const entries = [];
  let token;

  do {
    const data = await s3Client.send(
      new ListObjectsV2Command({ ...params, ContinuationToken: token }),
    );
    (data.Contents || []).forEach((file) => {
      if (file.Key !== params.Prefix) {
        // skipping the current folder
        entries.push({
          name: file.Key, // extractFileName(file.Key, '/');
          path: file.Key,
          isFile: true,
          size: file.Size,
          lmdt: Date.parse(file.LastModified),
        });
      }
    });
    token = data.IsTruncated ? data.NextContinuationToken : undefined;
  } while (token);

  return entries;
};

/**
 * @param param
 * @param mode = ['extractTextContent', 'extractLinks', 'extractThumbPath', 'extractThumbURL']
 * @param ignorePatterns
 * @param resultsLimit = {maxLoops: number, IsTruncated: boolean}
 * @returns {Promise<>}
 */
const listDirectoryPromise = (
  param,
  mode = ["extractThumbPath"],
  ignorePatterns = [],
  resultsLimit = {},
) =>
  new Promise(async (resolve, reject) => {
    const path = param.path;
    const bucketName = param.bucketName;
    const enhancedEntries = [];
    let eentry;

    const loadMeta = mode.some(
      (el) =>
        el === "loadMeta" ||
        el === "extractThumbURL" ||
        el === "extractThumbPath",
    );

    let metaContent;
    if (loadMeta) {
      try {
        metaContent = await listMetaDirectoryPromise(param);
      } catch (err) {
        // the files are still listed, only without their metadata
        console.warn("Error listing meta directory " + path, err);
        metaContent = [];
      }
    }

    const params = {
      Delimiter: "/",
      Prefix:
        path.length > 0 && path !== "/" ? normalizeRootPath(path + "/") : "",
      // MaxKeys: 10000, // It returns actually up to 1000
      Bucket: bucketName,
    };
    try {
      const data = await listDirectoryAll(
        params,
        param.location,
        resultsLimit.maxLoops,
      );

      const metaPromises = [];

      if (data.IsTruncated) {
        resultsLimit.IsTruncated = data.IsTruncated;
      }

      const commonPrefixes = data.CommonPrefixes || [];
      // Handling "directories"
      commonPrefixes.forEach((dir) => {
        const prefix = dir.Prefix.replace(/\\/g, "/"); // normalizePath(normalizeRootPath(dir.Prefix));
        eentry = {};
        const prefixArray = prefix.replace(/\/$/, "").split("/");
        eentry.name = prefixArray[prefixArray.length - 1]; // dir.Prefix.substring(0, dir.Prefix.length - 1);
        eentry.path = prefix;
        eentry.bucketName = bucketName;
        eentry.tags = [];
        eentry.meta = {};
        eentry.isFile = false;
        eentry.size = 0;
        eentry.lmdt = 0;

        if (eentry.path !== params.Prefix) {
          // skipping the current directory
          let ignored = false;
          if (ignorePatterns.length > 0) {
            const isMatch = picomatch(ignorePatterns);
            ignored = isMatch(eentry.path) || isMatch(eentry.name);
          }
          if (!ignored) {
            enhancedEntries.push(eentry);
            if (loadMeta) {
              metaPromises.push(
                getEntryMeta(
                  eentry,
                  param.location,
                  param.location.encryptionKey,
                ),
              );
            }
          }
        }
      });

      const contents = data.Contents || [];
      // Handling files
      for (const file of contents) {
        eentry = {};
        eentry.name = tsPaths.extractFileName(file.Key);
        eentry.path = file.Key;
        eentry.bucketName = bucketName;
        eentry.tags = [];

        let ignored = false;
        if (ignorePatterns.length > 0) {
          const isMatch = picomatch(ignorePatterns);
          ignored = isMatch(eentry.path) || isMatch(eentry.name);
        }
        if (!ignored) {
          // let thumbPath;
          // if (loadMeta) {
          //   //check and set thumbnail only. Meta will be merged next from json file
          //   thumbPath = tsPaths.cleanFrontDirSeparator(
          //     tsPaths.getThumbFileLocationForFile(file.Key, "/", false)
          //   );
          //   const thumbAvailable = metaContent.find((obj) =>
          //     tsPaths.isPathEquals(obj.path, thumbPath)
          //   );
          //   if (thumbAvailable) {
          //     if (mode.includes("extractThumbURL")) {
          //       thumbPath = await getURLforPath(
          //         {
          //           path: thumbPath,
          //           bucketName: bucketName,
          //           location: param.location,
          //         },
          //         604800
          //       ); // 60 * 60 * 24 * 7 = 1 week
          //     }
          //   } else {
          //     thumbPath = undefined;
          //   }
          // }

          // eentry.meta = thumbPath ? { thumbPath } : {};
          eentry.isFile = true;
          eentry.size = file.Size;
          eentry.lmdt = Date.parse(file.LastModified);
          if (mode.includes("extractTextContent")) {
            const textContent = await getFileContentPromise(
              { ...param, path: eentry.path },
              "text",
            );
            await extractTxtContentAndLinks(
              eentry,
              textContent,
              mode.includes("extractLinks"),
            );
          }
          if (file.Key !== params.Prefix) {
            // skipping the current folder
            enhancedEntries.push(eentry);
            if (loadMeta) {
              let metaFilePath = tsPaths.getMetaFileLocationForFile(
                file.Key,
                "/",
              );

              const metaFileAvailable = metaContent.find((obj) =>
                tsPaths.isPathEquals(obj.path, metaFilePath),
              );
              if (metaFileAvailable) {
                metaPromises.push(
                  getEntryMeta(
                    eentry,
                    param.location,
                    param.location.encryptionKey,
                  ),
                );
              }
            }
          }
        }
      }

      if (metaPromises.length > 0) {
        Promise.all(metaPromises)
          .then((entriesMeta) => {
            const entriesMetaMap = new Map(
              entriesMeta.map((e) => [e.path, e.meta]),
            );

            const updatedEntries = enhancedEntries.map((enhancedEntry) => {
              const entryMeta = entriesMetaMap.get(enhancedEntry.path);
              if (entryMeta) {
                return {
                  ...enhancedEntry,
                  meta: { ...enhancedEntry.meta, ...entryMeta },
                };
              }
              return enhancedEntry;
            });
            resolve(updatedEntries);
            return true;
          })
          .catch(() => {
            resolve(enhancedEntries);
          });
      } else {
        resolve(enhancedEntries);
      }
    } catch (ex) {
      console.error(
        "Error listing directory " +
          params.Prefix +
          " bucketName:" +
          bucketName,
        ex,
      );
      reject(ex);
    }
  });

/**
 * @param param
 * @param location
 * @param maxLoops
 * @returns {Promise<data>}
 */
function listDirectoryAll(param, location, maxLoops = 5) {
  return new Promise((resolve, reject) => {
    let allObjects = {
      CommonPrefixes: [],
      Contents: [],
      IsTruncated: false,
    };
    let loop = 0;
    let token = undefined;

    const s3Client = s3(location);

    function listObjects() {
      const params = {
        ...param,
        ContinuationToken: token,
      };

      const command = new ListObjectsV2Command(params);

      s3Client
        .send(command)
        .then((data) => {
          const commonPrefixes = data.CommonPrefixes || [];
          allObjects.CommonPrefixes = [
            ...allObjects.CommonPrefixes,
            ...commonPrefixes,
          ];
          const contents = data.Contents || [];
          allObjects.Contents = [...allObjects.Contents, ...contents];
          allObjects.IsTruncated = data.IsTruncated;

          if (data.IsTruncated && loop < maxLoops) {
            loop += 1;
            token = data.NextContinuationToken;
            listObjects(token);
          } else {
            resolve(allObjects);
          }
        })
        .catch((err) => {
          reject(`Error listing directory: ${err.message}`);
        });
    }

    listObjects();
  });
}

/**
 * @param eentry
 * @param location
 * @param encryptionKey
 * @returns {Promise<TS>FileSystemEntry>}
 */
const getEntryMeta = async (eentry, location, encryptionKey) => {
  const entryPath = tsPaths.normalizePath(eentry.path);
  let meta = {};
  if (eentry.isFile) {
    try {
      const metaFilePath = tsPaths.getMetaFileLocationForFile(entryPath, "/");
      const metaFileContent = await loadTextFilePromise({
        path: metaFilePath,
        bucketName: eentry.bucketName,
        location,
        encryptionKey,
      });
      meta = loadJSONString(metaFileContent.trim());
    } catch (ex) {
      console.warn("Error getEntryMeta for " + entryPath, ex);
    }
  } else {
    if (
      !entryPath.includes("/" + AppConfig.metaFolder) &&
      !entryPath.includes(AppConfig.metaFolder + "/")
    ) {
      // skipping meta folder
      const folderTmbPath = tsPaths.getThumbFileLocationForDirectory(
        entryPath,
        "/",
      );
      const folderThumbProps = await getPropertiesPromise({
        path: folderTmbPath,
        bucketName: eentry.bucketName,
        location,
        encryptionKey,
      });
      // if (folderThumbProps && folderThumbProps.isFile) {
      //   const thumb = await getURLforPath(
      //     {
      //       path: folderTmbPath,
      //       bucketName: eentry.bucketName,
      //       location,
      //     },
      //     604800,
      //   ); // 60 * 60 * 24 * 7 = 1 week ;

      //   meta = { thumbPath: thumb };
      // }
      const folderMetaPath = tsPaths.getMetaFileLocationForDir(entryPath, "/");
      const folderProps = await getPropertiesPromise({
        path: folderMetaPath,
        bucketName: eentry.bucketName,
        location,
        encryptionKey,
      });
      if (folderProps && folderProps.isFile) {
        try {
          const metaFileContent = await loadTextFilePromise({
            path: folderMetaPath,
            bucketName: eentry.bucketName,
            location,
            encryptionKey,
          });
          if (metaFileContent) {
            meta = { ...meta, ...loadJSONString(metaFileContent.trim()) };
          }
        } catch (ex) {
          console.warn("Error getEntryMeta for " + folderMetaPath, ex);
        }
      }
    }
  }
  return { ...eentry, meta: { ...eentry.meta, ...meta } };
};

/**
 * @param param
 * @returns {Promise<boolean>}
 */
function isFileExist(param) {
  return new Promise((resolve, reject) => {
    try {
      const s3Client = s3(param.location);
      const command = new HeadObjectCommand({
        Bucket: param.bucketName,
        Key: normalizeRootPath(param.path),
        ...(param.encryptionKey && getEncryptionHeaders(param.encryptionKey)),
      });

      s3Client.send(command).then(
        () => resolve(true),
        () => resolve(false),
      );
    } catch (error) {
      resolve(false);
    }
  });
}

function checkFileEncryptedPromise(param) {
  const path = normalizeRootPath(param.path);
  const bucketName = param.bucketName;
  if (path && !path.endsWith("/") && param.encryptionKey) {
    const params = {
      Bucket: bucketName,
      Key: path,
      ...getEncryptionHeaders(param.encryptionKey),
    };
    const s3Client = s3(param.location);
    const headCommand = new HeadObjectCommand(params);
    return s3Client
      .send(headCommand)
      .then(() => true)
      .catch(() => {
        return false; //err && err.$metadata && err.$metadata.httpStatusCode === 400 ? !param.encryptionKey : false;
      });
  }
  return Promise.resolve(false);
}

/**
 * @param param
 * @returns {Promise<{path: *, lmdt: S3.LastModified, isFile: boolean, size: S3.ContentLength, name: (*|string)} | boolean>} true - encryption error
 */
function getPropertiesPromise(param) {
  const path = normalizeRootPath(param.path);
  const bucketName = param.bucketName;
  if (path) {
    const params = {
      Bucket: bucketName,
      Key: path,
      ...(param.encryptionKey && getEncryptionHeaders(param.encryptionKey)),
    };
    return new Promise((resolve) => {
      const s3Client = s3(param.location);
      const headCommand = new HeadObjectCommand(params);

      s3Client
        .send(headCommand)
        .then((data) => {
          const isFile =
            !path.endsWith("/") && data.ContentType !== DIRECTORY_CONTENT_TYPE;
          resolve({
            name: isFile
              ? tsPaths.extractFileName(path)
              : tsPaths.extractDirectoryName(path),
            isFile,
            size: data.ContentLength,
            isEncrypted: !!param.encryptionKey, //data.SSECustomerAlgorithm === 'AES256',
            lmdt:
              data.LastModified instanceof Date
                ? data.LastModified.getTime()
                : data.LastModified,
            path,
          });
        })
        .catch(async () => {
          // Workaround for checking if a folder exists on S3
          const folderPath = path.endsWith("/") ? path : path + "/";
          const isInFolder = (name) => name.startsWith(folderPath);
          const listFirstName = async (prefix) => {
            const listData = await s3Client.send(
              new ListObjectsV2Command({
                Bucket: bucketName,
                Prefix: prefix,
                MaxKeys: 1,
                Delimiter: "/",
              }),
            );
            return [
              ...(listData.Contents || []).map((file) => file.Key),
              ...(listData.CommonPrefixes || []).map((dir) => dir.Prefix),
            ];
          };

          try {
            let names = await listFirstName(path);
            if (path !== folderPath && names.includes(path)) {
              // The file exists, but it is not readable with this encryption key.
              // Not checked by the error: its name depends on the SDK version.
              resolve(true);
              return;
            }
            if (names.length > 0 && !names.some(isInFolder)) {
              // Only a similar name was found, like docs.txt or docs-old/ for
              // docs. It is listed before docs/, so the folder can still exist
              names = await listFirstName(folderPath);
            }
            if (names.some(isInFolder)) {
              resolve({
                name: tsPaths.extractDirectoryName(path),
                isFile: false,
                size: 0,
                lmdt: undefined,
                path: path,
              });
            } else {
              resolve(false);
            }
          } catch (e) {
            console.error(e);
            resolve(false);
          }
        });
    });
  } else {
    // Root folder
    return Promise.resolve({
      name: bucketName,
      isFile: false,
      size: 0,
      lmdt: undefined,
      path: "/",
    });
  }
}

const loadTextFilePromise = (param, isPreview) =>
  getFileContentPromise(param, "text", isPreview);

/**
 * Loads a metadata file. Unlike loadTextFilePromise it rejects if the file cannot be read.
 * @param param
 * @returns {Promise<string | undefined>} undefined if the file does not exist
 */
async function loadMetaFilePromise(param) {
  const command = new GetObjectCommand({
    Bucket: param.bucketName,
    Key: normalizeRootPath(param.path),
    ResponseCacheControl: "no-cache",
    ...(param.encryptionKey && getEncryptionHeaders(param.encryptionKey)),
  });
  try {
    const data = await s3(param.location).send(command);
    return await data.Body.transformToString("utf-8");
  } catch (err) {
    if (
      err.name === "NoSuchKey" ||
      (err.$metadata && err.$metadata.httpStatusCode === 404)
    ) {
      return undefined;
    }
    throw err;
  }
}

/**
 * Use only for files (will not work for dirs)
 * @param param
 * @param type text | arraybuffer
 * @param isPreview
 * @returns {Promise<string | undefined>}
 */
function getFileContentPromise(param, type = "text", isPreview = false) {
  const path = normalizeRootPath(param.path);
  const bucketName = param.bucketName;
  const params = {
    Bucket: bucketName,
    Key: path,
    Range: isPreview ? "bytes=0-10000" : "",
    ResponseCacheControl: "no-cache",
    ...(param.encryptionKey && getEncryptionHeaders(param.encryptionKey)),
  };

  return new Promise((resolve, reject) => {
    const s3Client = s3(param.location);
    const command = new GetObjectCommand(params);

    s3Client
      .send(command)
      .then((data) => {
        if (data.Body) {
          if (type === "text") {
            resolve(data.Body.transformToString("utf-8")); //streamToString(data.Body).then(resolve).catch(reject);
          } else if (type === "arraybuffer") {
            resolve(data.Body.transformToByteArray());
          } else {
            resolve(data.Body.transformToWebStream());
          }
        } else {
          resolve("");
        }
      })
      .catch((e) => {
        console.log("getFileContentPromise " + path, e);
        if (
          e.message &&
          (e.message.indexOf(
            "The object was stored using a form of Server Side Encryption",
          ) !== -1 ||
            e.message.indexOf(
              "The encryption parameters are not applicable to this object",
            ) !== -1)
        ) {
          resolve(undefined);
        } else {
          resolve(""); // Return an empty string on error
        }
      });
  });
}

/**
 * Persists a given content(binary supported) to a specified filepath (tested)
 * @param param
 * @param content string if undefined reject error
 * @param overWrite
 * @param mode
 * @returns {Promise<{path: *, lmdt: S3.LastModified, isFile: boolean, size: S3.ContentLength, name: (*|string)}>} rejects if it is not saved
 */
const saveFilePromise = (param, content, overWrite, mode) =>
  new Promise((resolve, reject) => {
    if (content === undefined) {
      reject(new Error("content is undefined"));
      return;
    }
    assertEncryptionKey(param); // a throw rejects the promise

    const path = param.path;
    const bucketName = param.bucketName;
    const lmdt = param.lmdt;
    const filePath = normalizeRootPath(path);

    const handleSave = () => {
      const fileExt = tsPaths.extractFileExtension(filePath);

      let mimeType;
      if (fileExt === "md") {
        mimeType = "text/markdown";
      } else if (fileExt === "txt") {
        mimeType = "text/plain";
      } else if (fileExt === "html") {
        mimeType = "text/html";
      } else if (fileExt === "json") {
        mimeType = "application/json";
      } else {
        // default type
        mimeType = "text/plain";
      }

      const params = {
        Bucket: bucketName,
        Key: filePath,
        Body: content,
        ContentType: mimeType,
        ...(param.encryptionKey && getEncryptionHeaders(param.encryptionKey)),
      };

      const s3Client = s3(param.location);
      const command = new PutObjectCommand(params);

      s3Client
        .send(command)
        .then((data) => {
          return getPropertiesPromise({
            path: filePath,
            bucketName: bucketName,
            location: param.location,
            ...(param.encryptionKey && { encryptionKey: param.encryptionKey }),
          }).then((entry) => {
            resolve({
              ...entry,
              uuid: data ? data.ETag : uuidv1(),
              url: data ? data.Location : filePath,
              isFile: true,
              extension: tsPaths.extractFileExtension(filePath, "/"),
            });
          });
        })
        .catch((err) => {
          console.error("Error upload " + filePath, err);
          reject(err);
        });
    };

    if (lmdt) {
      getPropertiesPromise({
        path: filePath,
        bucketName: bucketName,
        location: param.location,
        ...(param.encryptionKey && { encryptionKey: param.encryptionKey }),
      })
        .then((fileProps) => {
          if (fileProps && fileProps.lmdt !== lmdt) {
            reject(new Error("File was modified externally"));
          } else {
            handleSave();
          }
        })
        .catch(reject);
    } else {
      handleSave();
    }
  });

/**
 * Persists a given text content to a specified filepath (tested)
 */
function saveTextFilePromise(param, content, overWrite) {
  console.log("Saving text file: " + param.path);
  return saveFilePromise(param, content, overWrite, "text");
}

/**
 * Turns a path into an object key. The path is not decoded: `%20` in a key is
 * part of the file name, decoding it would address another object.
 */
function normalizeRootPath(filePath) {
  if (!filePath) {
    return filePath;
  }
  filePath = filePath.replace(new RegExp("//+", "g"), "/");
  filePath = filePath.replace("\\", "/");
  if (filePath.indexOf("/") === 0) {
    filePath = filePath.substr(1);
  }
  return filePath;
}

/**
 * Persists a given binary content to a specified filepath (tested)
 * return : Promise<TS.FileSystemEntry>
 */
async function saveBinaryFilePromise(
  param,
  content,
  overWrite,
  onUploadProgress,
  onAbort,
) {
  if (content === undefined) {
    throw new Error("content is undefined");
  }
  assertEncryptionKey(param);

  const filePath = tsPaths.normalizePath(normalizeRootPath(param.path));
  const bucketName = param.bucketName;
  const lmdt = param.lmdt;

  // Check if file exists and handle overwrite logic if needed
  if (lmdt && !overWrite) {
    const fileProps = await getPropertiesPromise(param);
    if (fileProps && fileProps.lmdt !== lmdt) {
      return Promise.reject("File was modified externally");
    }
  }

  const params = {
    Bucket: bucketName,
    Key: filePath,
    Body: content,
    ...(param.encryptionKey && getEncryptionHeaders(param.encryptionKey)),
  };

  const parallelUploads = new Upload({
    client: s3(param.location),
    params: params,
    leavePartsOnError: false, // optional manually handle dropped parts
  });
  if (onUploadProgress) {
    parallelUploads.on("httpUploadProgress", (progress) => {
      if (onUploadProgress) {
        onUploadProgress(
          { key: progress.Key, loaded: progress.loaded, total: progress.total },
          () => parallelUploads.abort(),
        );
      }
    });
  }
  if (onAbort) {
    onAbort = () => parallelUploads.abort();
  }
  try {
    return parallelUploads.done().then((uploadObj) => {
      return {
        uuid: uuidv1(),
        name: tsPaths.extractFileName(filePath),
        path: filePath,
        url: uploadObj.Location,
        isFile: true,
        extension: tsPaths.extractFileExtension(filePath),
        size: content.length,
        lmdt: new Date().getTime(),
      };
    });
  } catch (err) {
    // console.error("Error upload " + filePath, err);
    throw new Error("saveBinaryFilePromise " + filePath, err);
  }
}

/**
 * @param param
 * @param file
 * @param overWrite
 * @param onUploadProgress
 * @param onAbort
 * @returns {Promise<TS.FileSystemEntry>}
 */
function uploadFileByMultiPart(
  param,
  file,
  overWrite,
  onUploadProgress,
  onAbort,
) {
  return new Promise((resolve, reject) => {
    assertEncryptionKey(param);
    isFileExist(param)
      .then((isFileExists) => {
        const isNewFile = !isFileExists;
        if (isNewFile || overWrite === true) {
          createMultipartUpload(param)
            .then((uploadId) => {
              onUploadProgress(
                { key: param.path, loaded: 0, total: file.size },
                () => abortMultipartUpload(param, uploadId),
              );

              let partNumber = 0;
              const completedParts = [];
              const chunkSize = 5 * 1024 * 1024; // 5 MB
              let offset = 0;

              const uploadNextPart = () => {
                if (offset < file.size) {
                  const chunkFile = file.slice(offset, offset + chunkSize);
                  chunkFile
                    .arrayBuffer()
                    .then((chunk) => {
                      onUploadProgress(
                        { key: param.path, loaded: offset, total: file.size },
                        () => {
                          offset = file.size;
                          abortMultipartUpload(param, uploadId);
                          reject(new Error("stopped:" + file.name));
                        },
                      );

                      partNumber++;
                      uploadPart(
                        param,
                        new Uint8Array(chunk),
                        partNumber,
                        uploadId,
                      )
                        .then((part) => {
                          completedParts.push(part);
                          offset += chunkSize;
                          uploadNextPart();
                        })
                        .catch(reject);
                    })
                    .catch(reject);
                } else {
                  completeMultipartUpload(param, uploadId, completedParts)
                    .then((fsEntry) => {
                      onUploadProgress(
                        {
                          key: param.path,
                          loaded: file.size,
                          total: file.size,
                        },
                        () => abortMultipartUpload(param, uploadId),
                      );
                      resolve({ ...fsEntry, size: file.size, isNewFile });
                    })
                    .catch(reject);
                }
              };

              uploadNextPart();
            })
            .catch(reject);
        } else {
          reject(new Error("file exists: " + file.name));
        }
      })
      .catch(reject);
  });
}

/**
 * @param param
 * @param chunk: string
 * @param partNumber: number
 * @param uploadId: string
 * @returns {Promise<unknown>}
 */
function uploadPart(param, chunk, partNumber, uploadId) {
  return new Promise((resolve, reject) => {
    const params = {
      Body: chunk,
      Bucket: param.bucketName,
      Key: param.path,
      PartNumber: partNumber,
      UploadId: uploadId,
      ...(param.encryptionKey && getEncryptionHeaders(param.encryptionKey)),
    };
    const command = new UploadPartCommand(params);
    s3(param.location)
      .send(command)
      .then((data) => {
        resolve({
          ETag: data.ETag,
          PartNumber: partNumber,
        });
      })
      .catch(reject);
  });
}

/**
 * @param param
 * @returns {Promise<string>}
 */
function createMultipartUpload(param) {
  const params = {
    Bucket: param.bucketName,
    Key: param.path,
    ...(param.encryptionKey && getEncryptionHeaders(param.encryptionKey)),
  };
  const command = new CreateMultipartUploadCommand(params);
  return s3(param.location)
    .send(command)
    .then((data) => data.UploadId)
    .catch((err) => Promise.reject(err));
}

/**
 * @param param
 * @param uploadId: string
 * @param parts: CompletedPart[]
 * @returns {Promise<TS.FileSystemEntry>}
 */
function completeMultipartUpload(param, uploadId, parts) {
  const filePath = normalizeRootPath(param.path);
  if (Array.isArray(parts) && parts.length > 0) {
    const params = {
      Bucket: param.bucketName,
      Key: param.path,
      UploadId: uploadId,
      MultipartUpload: {
        Parts: parts,
      },
    };
    const command = new CompleteMultipartUploadCommand(params);
    return s3(param.location)
      .send(command)
      .then((data) => ({
        uuid: uuidv1(), // data.ETag,
        name: data.Key ? data.Key : tsPaths.extractFileName(filePath, "/"),
        url: data.Location,
        isFile: true,
        path: filePath,
        extension: tsPaths.extractFileExtension(filePath, "/"),
        lmdt: new Date().getTime(),
        tags: [],
      }))
      .catch((err) => Promise.reject(err));
  }
  return abortMultipartUpload(param, uploadId);
}

function abortMultipartUpload(param, uploadId) {
  const params = {
    Bucket: param.bucketName,
    Key: param.path,
    UploadId: uploadId,
  };
  const command = new AbortMultipartUploadCommand(params);
  return s3(param.location)
    .send(command)
    .catch((err) => Promise.reject(err));
}

/**
 * Creates a directory. S3 does not have folders or files; it has buckets and objects. Buckets are used to store objects (tested)
 * @param param = { path: newDirectory/ }
 * @returns {Promise<>}
 */
async function createDirectoryPromise(param) {
  assertEncryptionKey(param);
  const dirPath = tsPaths.normalizePath(normalizeRootPath(param.path)) + "/";
  console.log("Creating directory: " + dirPath);

  const params = {
    Bucket: param.bucketName,
    Key: dirPath,
  };
  const command = new PutObjectCommand(params);

  return s3(param.location)
    .send(command)
    .then((result) => {
      if (dirPath.endsWith(AppConfig.metaFolder + "/") || param.skipMeta) {
        // skip creating meta in copyDirectoryInternal to not override
        return dirPath;
      }
      const metaFilePath = tsPaths.getMetaFileLocationForDir(dirPath, "/");
      const metaContent = '{"id":"' + uuidv1() + '"}';

      // Create meta file with id -> empty folders cannot be shown on S3
      return saveTextFilePromise(
        { ...param, path: metaFilePath },
        metaContent,
        false,
      )
        .catch(() => undefined) // already logged, the folder itself exists
        .then(() => dirPath);
    })
    .catch((err) => {
      console.error("Error creating directory: " + dirPath, err);
      return undefined;
      //throw err;
    });
}

/**
 * Copies a given file to a specified location (tested)
 * @param param
 * @param newFilePath
 * @returns {Promise<>}
 */
async function copyFilePromise(param, newFilePath) {
  assertEncryptionKey(param);
  const nFilePath = tsPaths.normalizePath(normalizeRootPath(param.path));
  const nNewFilePath = tsPaths.normalizePath(normalizeRootPath(newFilePath));
  console.log("Copying file: " + nFilePath + " to " + nNewFilePath);

  if (nFilePath.toLowerCase() === nNewFilePath.toLowerCase()) {
    return Promise.reject("Copying file failed, files have the same path");
  }

  return checkFileEncryptedPromise(param).then((encrypted) => {
    let encryptionParams;
    if (param.encryptionKey && encrypted) {
      const headerParams = getEncryptionHeaders(param.encryptionKey);
      const copySourcesParam = {
        CopySourceSSECustomerAlgorithm: headerParams.SSECustomerAlgorithm,
        CopySourceSSECustomerKey: headerParams.SSECustomerKey,
        CopySourceSSECustomerKeyMD5: headerParams.SSECustomerKeyMD5,
      };
      encryptionParams = { ...headerParams, ...copySourcesParam };
    }
    const copyParams = {
      Bucket: param.bucketName,
      // encodeURI is not enough: S3 reads a plus sign here as a space
      CopySource: encodeS3URI(param.bucketName + "/" + nFilePath),
      Key: nNewFilePath,
      ...encryptionParams,
    };
    const command = new CopyObjectCommand(copyParams);

    return s3(param.location).send(command);
  });
}

/**
 * Renames a given file (tested)
 * TODO for web minio copyObject -> The request signature we calculated does not match the signature you provided. Check your key and signing method.
 */
async function renameFilePromise(param, newFilePath, onProgress = undefined) {
  assertEncryptionKey(param);
  const nFilePath = tsPaths.normalizePath(normalizeRootPath(param.path));
  const nNewFilePath = tsPaths.normalizePath(normalizeRootPath(newFilePath));
  console.log("Renaming file: " + nFilePath + " to " + newFilePath);

  if (nFilePath === nNewFilePath) {
    return Promise.reject("Renaming file failed, files have the same path");
  }

  // Copy the object to a new location
  let encryptionParams;
  if (param.encryptionKey) {
    const headerParams = getEncryptionHeaders(param.encryptionKey);
    const copySourcesParam = {
      CopySourceSSECustomerAlgorithm: headerParams.SSECustomerAlgorithm,
      CopySourceSSECustomerKey: headerParams.SSECustomerKey,
      CopySourceSSECustomerKeyMD5: headerParams.SSECustomerKeyMD5,
    };
    encryptionParams = { ...headerParams, ...copySourcesParam };
  }
  const copyParams = {
    Bucket: param.bucketName,
    // encodeURI is not enough: S3 reads a plus sign here as a space
    CopySource: encodeS3URI(param.bucketName + "/" + nFilePath),
    Key: nNewFilePath,
    ...encryptionParams,
  };
  const copyCommand = new CopyObjectCommand(copyParams);

  const deleteParams = {
    Bucket: param.bucketName,
    Key: nFilePath,
  };
  const deleteCommand = new DeleteObjectCommand(deleteParams);

  const s3Client = s3(param.location);

  return s3Client
    .send(copyCommand)
    .then(() => s3Client.send(deleteCommand))
    .then(() => [param.path, nNewFilePath])
    .catch((e) => {
      console.log(e);
      return Promise.reject("Renaming file failed: " + e.message);
    });
}

/**
 * @param param param.path = /root/dir1
 * @param newDirName = dir2
 * @returns {Promise<>|Promise<[]>}
 */
function renameDirectoryPromise(param, newDirName, onProgress) {
  const parenDirPath = tsPaths.extractParentDirectoryPath(param.path, "/");
  const newDirPath = normalizeRootPath(parenDirPath + "/" + newDirName);
  if (param.path === newDirPath) {
    return Promise.reject(
      "Renaming directory failed, directories have the same path",
    );
  }
  /**
   *   param.path = /root/dir1
   *   newDirPath = /root/dir2
   */
  return moveDirectoryPromise(param, newDirPath, onProgress);
}

/**
 * Move a directory
 * @param param param.path = /root/dir
 * @param newDirPath = /root2/dir
 * @returns {Promise<*[]>}
 */
async function moveDirectoryPromise(param, newDirPath, onProgress) {
  assertEncryptionKey(param);
  console.log("Move directory: " + param.path + " to " + newDirPath);
  return getDirectoryPrefixes(param).then((prefixes) =>
    copyDirectoryInternal(param, newDirPath, prefixes, onProgress).then(() =>
      deleteDirectoryInternal(param, prefixes).then(() => newDirPath),
    ),
  );
}

async function copyDirectoryPromise(param, newDirPath, onProgress = undefined) {
  assertEncryptionKey(param);
  return getDirectoryPrefixes(param).then((prefixes) =>
    copyDirectoryInternal(param, newDirPath, prefixes, onProgress),
  );
}

function copyDirectoryInternal(
  param,
  newDirPath,
  prefixes,
  onProgress = undefined,
) {
  let part = 0;
  let running = true;
  function handleProgress(Key) {
    if (onProgress && running) {
      part += 1;
      const progress = {
        loaded: part,
        total: prefixes.length,
        key: newDirPath,
      };
      onProgress(
        progress,
        () => {
          running = false;
        },
        Key,
      );
    }
  }
  if (prefixes.length > 0) {
    const promises = [];
    for (const { Key } of prefixes) {
      if (Key.endsWith("/")) {
        promises.push(
          createDirectoryPromise({
            ...param,
            path: Key.replace(
              tsPaths.cleanFrontDirSeparator(tsPaths.normalizePath(param.path)),
              tsPaths.cleanFrontDirSeparator(newDirPath),
            ),
            skipMeta: true,
          }).then(() => {
            handleProgress(Key);
          }),
        );
      } else {
        promises.push(
          copyFilePromise(
            { ...param, path: Key },
            Key.replace(
              tsPaths.cleanFrontDirSeparator(tsPaths.normalizePath(param.path)),
              tsPaths.cleanFrontDirSeparator(newDirPath),
            ),
          ).then(() => {
            handleProgress(Key);
          }),
        );
      }
    }
    return runPromisesSynchronously(promises).then(() => newDirPath);
  }
  return Promise.reject(new Error("No dir content in:" + param.path));
}

/**
 * Delete a specified file
 */
function deleteFilePromise(param) {
  try {
    const deleteParams = {
      Bucket: param.bucketName,
      Key: normalizeRootPath(param.path),
    };
    const deleteCommand = new DeleteObjectCommand(deleteParams);

    const s3Client = s3(param.location);
    return s3Client.send(deleteCommand);
  } catch (ex) {
    console.error("Delete error:" + param.path, ex);
    return Promise.resolve(false);
  }
}

/**
 * Delete a specified directory
 * @param param
 * @returns {Promise<*[]>}
 */
function deleteDirectoryPromise(param) {
  return getDirectoryPrefixes(param).then((prefixes) =>
    deleteDirectoryInternal(param, prefixes),
  );
}

/**
 * Rejects if anything of the directory could not be deleted, otherwise a failed
 * delete or move would be reported as successful.
 */
async function deleteDirectoryInternal(param, prefixes) {
  const keys = new Set(prefixes.map(({ Key }) => Key));
  // the marker object of the directory itself, not every server lists it
  const dirKey = tsPaths.normalizePath(normalizeRootPath(param.path)) + "/";
  if (dirKey !== "/") {
    keys.add(dirKey);
  }
  // Content before its directory: servers which keep the objects in a file
  // system refuse to delete a directory that is not empty.
  const objects = [...keys]
    .sort((a, b) => b.length - a.length)
    .map((Key) => ({ Key }));

  for (let i = 0; i < objects.length; i += MAX_DELETE_OBJECTS) {
    const result = await s3(param.location).send(
      new DeleteObjectsCommand({
        Bucket: param.bucketName,
        Delete: { Objects: objects.slice(i, i + MAX_DELETE_OBJECTS) },
      }),
    );
    if (result.Errors && result.Errors.length > 0) {
      const { Key, Code, Message } = result.Errors[0];
      throw new Error(
        "Deleting " + Key + " failed: " + (Message || Code || "unknown error"),
      );
    }
  }
}

/**
 * get recursively all aws directory prefixes
 * @param param
 * @returns {Promise<[]>}
 */
async function getDirectoryPrefixes(param) {
  const prefixes = [];
  const promises = [];
  const listParams = {
    Bucket: param.bucketName,
    Prefix: tsPaths.normalizePath(normalizeRootPath(param.path)) + "/",
    Delimiter: "/",
    ...(param.ContinuationToken && {
      ContinuationToken: param.ContinuationToken,
    }),
  };
  const listCommand = new ListObjectsV2Command(listParams);
  const listedObjects = await s3(param.location).send(listCommand);

  if (listedObjects.Contents && listedObjects.Contents.length > 0) {
    listedObjects.Contents.forEach(({ Key }) => {
      addPrefix(prefixes, { Key });
    });
  }
  if (listedObjects.CommonPrefixes && listedObjects.CommonPrefixes.length > 0) {
    listedObjects.CommonPrefixes.forEach(({ Prefix }) => {
      addPrefix(prefixes, { Key: Prefix });
      promises.push(getDirectoryPrefixes({ ...param, path: Prefix }));
    });
  }
  if (listedObjects.IsTruncated) {
    if (listedObjects.NextContinuationToken) {
      promises.push(
        getDirectoryPrefixes({
          ...param,
          ContinuationToken: listedObjects.NextContinuationToken,
        }),
      );
    }
  }
  const subPrefixes = await Promise.all(promises);
  subPrefixes.forEach((arrPrefixes) => {
    arrPrefixes.forEach((prefix) => {
      addPrefix(prefixes, prefix);
    });
  });
  return prefixes;
}

function addPrefix(prefixes, prefix) {
  if (!prefixes.some((obj) => obj.Key === prefix.Key)) {
    prefixes.push(prefix);
  }
}

function openUrl(url) {
  const tmpLink = document.createElement("a");
  tmpLink.target = "_blank";
  tmpLink.href = url;
  tmpLink.rel = "noopener noreferrer";
  document.body.appendChild(tmpLink);
  tmpLink.click();
  tmpLink.parentNode.removeChild(tmpLink);
}

function openFile(filePath) {
  openUrl(filePath);
}

module.exports = {
  s3,
  listDirectoryPromise,
  listMetaDirectoryPromise,
  getURLforPath,
  saveFilePromise,
  saveTextFilePromise,
  isFileExist,
  getPropertiesPromise,
  loadTextFilePromise,
  loadMetaFilePromise,
  getFileContentPromise,
  saveBinaryFilePromise,
  uploadFileByMultiPart,
  createDirectoryPromise,
  copyFilePromise,
  renameFilePromise,
  renameDirectoryPromise,
  moveDirectoryPromise,
  copyDirectoryPromise,
  deleteFilePromise,
  deleteDirectoryPromise,
  openUrl,
  openFile,
};
