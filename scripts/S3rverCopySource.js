/**
 * Makes s3rver read the copy source like S3 does.
 *
 * S3 decodes the x-amz-copy-source header completely and reads a plain plus
 * sign as a space. s3rver uses decodeURI, which leaves sequences like %2B as
 * they are, so correctly encoded names were not found, and names with a plus
 * sign that was not encoded were found by mistake.
 *
 * s3rver looks up putObjectCopy for each request, after it has checked the
 * signature, so the header can be changed here.
 */
const objectController = require("s3rver/lib/controllers/object");

const HEADER = "x-amz-copy-source";
const putObjectCopy = objectController.putObjectCopy;

objectController.putObjectCopy = function (ctx) {
  const source = decodeURIComponent(ctx.headers[HEADER].replace(/\+/g, " "));
  // s3rver reverses this encodeURI with its decodeURI
  ctx.headers[HEADER] = encodeURI(source);
  return putObjectCopy(ctx);
};
