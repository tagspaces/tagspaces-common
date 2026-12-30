/**
 * Makes s3rver check customer encryption keys (SSE-C) like S3 does.
 *
 * s3rver ignores the encryption headers, so every file is readable with any
 * key. Here a file can only be read with the key it was written with, S3
 * answers with:
 * - 400 if the key is missing, or if the file is not encrypted
 * - 403 if it is another key
 *
 * The content is not encrypted, and the keys are only known until the server
 * stops.
 */
const objectController = require("s3rver/lib/controllers/object");
const S3Error = require("s3rver/lib/models/error");

const HEADER = "x-amz-server-side-encryption-customer-key-md5";
const keys = new Map();

const getId = (ctx) => ctx.params.bucket + "/" + ctx.params.key;

for (const name of ["putObject", "putObjectCopy", "initiateMultipartUpload"]) {
  const write = objectController[name];
  objectController[name] = async function (ctx) {
    await write(ctx);
    keys.set(getId(ctx), ctx.headers[HEADER]);
  };
}

const getObject = objectController.getObject;

// also used for HEAD requests
objectController.getObject = async function (ctx) {
  const { bucket, key } = ctx.params;
  if (await ctx.store.existsObject(bucket, key)) {
    const expected = keys.get(getId(ctx));
    const actual = ctx.headers[HEADER];
    if (!expected !== !actual) {
      throw new S3Error(
        "InvalidRequest",
        "The encryption parameters are not applicable to this object.",
      );
    }
    if (expected !== actual) {
      throw new S3Error("AccessDenied", "Access Denied");
    }
  }
  return getObject(ctx);
};
