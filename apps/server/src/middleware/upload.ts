// Upload middleware for property photos and documents.
// Install:  npm i multer   and   npm i -D @types/multer
//
// Files are kept in memory (not on disk) and streamed to Cloudinary by the
// controller. The file's own bytes decide its type, never its name or the
// browser's claim, so a renamed .exe with a .jpg extension fails here.

import { Request, Response, NextFunction } from "express";
import multer from "multer";
import { AppError } from "../utils/appresponse";
import { documentTypeEnum } from "../db/schema/documents";

export const MAX_FILE_BYTES = 5 * 1024 * 1024; // 5 MB, photos and documents
export const MAX_FILES_PER_REQUEST = 10;
export const MAX_FILES_PER_BATCH = 10;

export type DetectedType =
  | "image/jpeg"
  | "image/png"
  | "image/webp"
  | "application/pdf";

// Returns the type found in the file's first bytes, or null if it's none of these
function detectFileType(b: Buffer): DetectedType | null {
  if (b.length < 12) return null;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (
    b[0] === 0x89 &&
    b[1] === 0x50 &&
    b[2] === 0x4e &&
    b[3] === 0x47 &&
    b[4] === 0x0d &&
    b[5] === 0x0a &&
    b[6] === 0x1a &&
    b[7] === 0x0a
  )
    return "image/png";
  if (
    b.toString("ascii", 0, 4) === "RIFF" &&
    b.toString("ascii", 8, 12) === "WEBP"
  )
    return "image/webp";
  if (b.toString("ascii", 0, 5) === "%PDF-") return "application/pdf";
  return null;
}

// ─── Property photos: field "images", up to 10, JPEG/PNG/WebP ─────────────────

const IMAGE_TYPES: DetectedType[] = ["image/jpeg", "image/png", "image/webp"];

const imageParser = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_FILE_BYTES, files: MAX_FILES_PER_REQUEST },
}).array("images", MAX_FILES_PER_REQUEST);

const IMAGE_MESSAGES: Record<string, string> = {
  LIMIT_FILE_SIZE: "Each image must be 5 MB or smaller",
  LIMIT_FILE_COUNT: `Upload at most ${MAX_FILES_PER_REQUEST} images at a time`,
  LIMIT_UNEXPECTED_FILE: 'Send images in a form field named "images"',
};

export function handleImageUpload(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  imageParser(req, res, (err: unknown) => {
    if (err instanceof multer.MulterError) {
      return next(
        new AppError(400, IMAGE_MESSAGES[err.code] ?? "Invalid upload"),
      );
    }
    if (err) return next(err);

    const files = (req.files as Express.Multer.File[] | undefined) ?? [];
    if (files.length === 0) {
      return next(
        new AppError(400, 'Attach at least one image in the "images" field'),
      );
    }
    for (const file of files) {
      const type = detectFileType(file.buffer);
      if (!type || !IMAGE_TYPES.includes(type)) {
        return next(
          new AppError(
            400,
            `${file.originalname} is not a JPEG, PNG or WebP image`,
          ),
        );
      }
    }
    return next();
  });
}

// ─── Documents: field "file", exactly one, PDF/JPEG/PNG ───────────────────────

const DOCUMENT_TYPES: DetectedType[] = [
  "application/pdf",
  "image/jpeg",
  "image/png",
];

// ─── Documents in one request: the field name is the document type ────────────
// e.g. id_card=<file>, bank_statement=<file>, bank_statement=<file>
// The single-file handler above stays for one-off uploads

const documentBatchParser = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_FILE_BYTES, files: MAX_FILES_PER_BATCH },
}).fields(
  documentTypeEnum.enumValues.map((type) => ({
    name: type,
    // Statements often come as separate monthly files
    maxCount: type === "bank_statement" ? 3 : 1,
  })),
);

export type BatchFile = {
  type: string;
  file: Express.Multer.File;
  mime: DetectedType;
};

// After this runs: res.locals.batch lists every file with its document type
// (from the field name) and the mime type read from its bytes
export function handleDocumentBatchUpload(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  documentBatchParser(req, res, (err: unknown) => {
    if (err instanceof multer.MulterError) {
      const message =
        err.code === "LIMIT_UNEXPECTED_FILE"
          ? `"${err.field}" is not a document type, or has too many files`
          : err.code === "LIMIT_FILE_COUNT"
            ? `Upload at most ${MAX_FILES_PER_BATCH} documents at a time`
            : ("Each file must be 5 MB or smaller" as string);
      return next(new AppError(400, message));
    }
    if (err) return next(err);

    const grouped =
      (req.files as Record<string, Express.Multer.File[]> | undefined) ?? {};
    const batch: BatchFile[] = [];

    for (const [type, files] of Object.entries(grouped)) {
      for (const file of files) {
        const mime = detectFileType(file.buffer);
        if (!mime || !DOCUMENT_TYPES.includes(mime)) {
          return next(
            new AppError(
              400,
              `${file.originalname} (${type}) must be a PDF, JPEG or PNG file`,
            ),
          );
        }
        batch.push({ type, file, mime });
      }
    }

    if (batch.length === 0) {
      return next(
        new AppError(
          400,
          "Attach at least one document, using its type as the field name",
        ),
      );
    }
    res.locals.batch = batch;
    return next();
  });
}
