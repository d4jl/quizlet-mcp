import fs from "node:fs/promises";
import path from "node:path";
import { ErrorCode, QuizletError } from "../errors.js";

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

export const SUPPORTED_IMAGE_TYPES = Object.freeze({
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
});

/** @type {Record<string, string>} */
const EXTENSION_BY_MIME = Object.freeze({
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
});

/**
 * @param {unknown} input
 * @returns {Uint8Array | null}
 */
function toUint8Array(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  return null;
}

/**
 * @param {Uint8Array} bytes
 * @param {number} start
 * @param {string} text
 */
function matchesAscii(bytes, start, text) {
  if (bytes.length < start + text.length) return false;
  for (let index = 0; index < text.length; index += 1) {
    if (bytes[start + index] !== text.charCodeAt(index)) return false;
  }
  return true;
}

/**
 * Detect a supported image MIME type from magic bytes.
 * @param {Uint8Array | ArrayBuffer | ArrayBufferView} buffer
 * @returns {"image/png" | "image/jpeg" | "image/webp" | "image/gif" | null}
 */
export function sniffImageType(buffer) {
  const bytes = toUint8Array(buffer);
  if (!bytes) return null;
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 6 && (matchesAscii(bytes, 0, "GIF87a") || matchesAscii(bytes, 0, "GIF89a"))) return "image/gif";
  if (bytes.length >= 12 && matchesAscii(bytes, 0, "RIFF") && matchesAscii(bytes, 8, "WEBP")) return "image/webp";
  return null;
}

/**
 * Read and validate a local image file before uploading it to Quizlet.
 * @param {string} imagePath
 * @param {{ maxBytes?: number, fsImpl?: typeof fs }} [options]
 * @returns {Promise<{ bytes: Buffer, mimeType: string, extension: string, fileName: string }>}
 */
export async function loadImageFile(imagePath, { maxBytes = MAX_IMAGE_BYTES, fsImpl = fs } = {}) {
  if (typeof imagePath !== "string" || imagePath.trim() === "") {
    throw new QuizletError("Image file path is required.", { code: ErrorCode.INVALID_ARGUMENT });
  }
  const displayPath = imagePath;
  let stats;
  try {
    stats = await fsImpl.stat(imagePath);
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") {
      throw new QuizletError(`Image file not found: ${displayPath}`, {
        code: ErrorCode.INVALID_ARGUMENT,
        cause: error,
      });
    }
    throw new QuizletError(`Could not read image file: ${displayPath}`, {
      code: ErrorCode.INVALID_ARGUMENT,
      cause: error,
    });
  }
  if (!stats.isFile()) {
    throw new QuizletError(`Image path is not a file: ${displayPath}`, { code: ErrorCode.INVALID_ARGUMENT });
  }
  if (Number(stats.size) === 0) {
    throw new QuizletError(`Image file is empty: ${displayPath}`, { code: ErrorCode.INVALID_ARGUMENT });
  }
  if (Number(stats.size) > maxBytes) {
    throw new QuizletError("Image is larger than 10 MB", { code: ErrorCode.INVALID_ARGUMENT });
  }
  let rawBytes;
  try {
    rawBytes = await fsImpl.readFile(imagePath);
  } catch (error) {
    throw new QuizletError(`Could not read image file: ${displayPath}`, {
      code: ErrorCode.INVALID_ARGUMENT,
      cause: error,
    });
  }
  const bytes = Buffer.isBuffer(rawBytes) ? rawBytes : Buffer.from(rawBytes);
  if (bytes.length === 0) {
    throw new QuizletError(`Image file is empty: ${displayPath}`, { code: ErrorCode.INVALID_ARGUMENT });
  }
  if (bytes.length > maxBytes) {
    throw new QuizletError("Image is larger than 10 MB", { code: ErrorCode.INVALID_ARGUMENT });
  }
  const mimeType = sniffImageType(bytes);
  if (!mimeType) {
    throw new QuizletError("Unsupported or invalid image file (PNG, JPEG, WebP, or GIF required)", {
      code: ErrorCode.INVALID_ARGUMENT,
    });
  }
  const rawExtension = path.extname(imagePath).replace(/^\./, "").toLowerCase();
  let extension;
  if (rawExtension) {
    const mapped = Object.hasOwn(SUPPORTED_IMAGE_TYPES, rawExtension) ? SUPPORTED_IMAGE_TYPES[rawExtension] : undefined;
    if (!mapped) {
      throw new QuizletError(`Unsupported image file extension: .${rawExtension}`, {
        code: ErrorCode.INVALID_ARGUMENT,
      });
    }
    if (mapped !== mimeType) {
      throw new QuizletError(`Image file extension .${rawExtension} does not match its content type (${mimeType}).`, {
        code: ErrorCode.INVALID_ARGUMENT,
      });
    }
    extension = rawExtension;
  } else {
    extension = EXTENSION_BY_MIME[mimeType] || "bin";
  }
  return { bytes, mimeType, extension, fileName: path.basename(imagePath) };
}

/**
 * Build the Quizlet studiable-item image media object from an uploaded/searched image model.
 * @param {any} image
 * @returns {{ type: 2, code: string, url: string | undefined, width: number | undefined, height: number | undefined, attribution: any }}
 */
export function mediaFromImageModel(image) {
  const code = image?.code;
  if (code === undefined || code === null || String(code).trim() === "") {
    throw new QuizletError("Quizlet returned an image without a code.", { code: ErrorCode.UPSTREAM_ERROR });
  }
  return {
    type: 2,
    code: String(code),
    url: image.url || image._legacyUrl || image.imageUrl || image._url || undefined,
    width: image.width ?? undefined,
    height: image.height ?? undefined,
    attribution: image.attribution ?? null,
  };
}
