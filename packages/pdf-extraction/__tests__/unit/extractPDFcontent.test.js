"use strict";

const {
  extractPDFcontent,
  resolveWorkerPath,
} = require("../../src/index.js");
const { buildMinimalPdf } = require("../helpers/minimalPdf.js");

describe("extractPDFcontent", () => {
  // pdfjs first-load (cmap parse, worker setup) can take a couple of seconds.
  jest.setTimeout(15000);

  test("extracts text from a valid PDF (Buffer input)", async () => {
    const pdf = buildMinimalPdf("Hello PDF Test");
    const text = await extractPDFcontent(pdf);
    expect(text).toContain("Hello PDF Test");
  });

  test("accepts Uint8Array input", async () => {
    const pdf = buildMinimalPdf("Uint8Array Path");
    const view = new Uint8Array(pdf.buffer, pdf.byteOffset, pdf.byteLength);
    const text = await extractPDFcontent(view);
    expect(text).toContain("Uint8Array Path");
  });

  test("returns empty string for empty input", async () => {
    expect(await extractPDFcontent(null)).toBe("");
    expect(await extractPDFcontent(Buffer.alloc(0))).toBe("");
  });

  test("rejects input that is not a PDF", async () => {
    await expect(
      extractPDFcontent(Buffer.from("not a pdf at all", "utf8")),
    ).rejects.toThrow(/Not a valid PDF file/);
  });

  test("worker src is a file:// URL, not a bare path", () => {
    // pdfjs does `await import(workerSrc)`. A drive-letter path such as
    // "C:\\…\\pdf.worker.mjs" is rejected by Node's ESM loader with
    // ERR_UNSUPPORTED_ESM_URL_SCHEME, which broke PDF text extraction on
    // Windows only (POSIX absolute paths happen to resolve).
    const workerSrc = resolveWorkerPath();
    expect(typeof workerSrc).toBe("string");
    expect(new URL(workerSrc).protocol).toBe("file:");
  });

  test("rejects PDFs over the size limit", async () => {
    // Spoof byteLength so we exercise the size guard without allocating 128MB.
    const fake = { byteLength: 200 * 1024 * 1024 };
    await expect(extractPDFcontent(fake)).rejects.toThrow(/too large/i);
  });
});
