// Cloudinary wrapper. Two kinds of file:
//   Property photos: public delivery, because they are meant to be seen
//   Documents (ID cards, statements...): private delivery, only ever opened
//   through a signed URL that expires after a few minutes
//
// Install:  npm i cloudinary
// .env:     CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, CLOUDINARY_API_SECRET

import { v2 as cloudinary, UploadApiResponse } from "cloudinary";

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
  secure: true,
});

// Streams a buffer from memory (multer) straight to Cloudinary. Nothing touches
// local disk, which matters on Render, where the disk is wiped on every deploy
function uploadBuffer(
  buffer: Buffer,
  options: { folder: string; type: "upload" | "private" },
): Promise<UploadApiResponse> {
  return new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      // resource_type "image" covers JPEG, PNG and PDF
      { folder: options.folder, resource_type: "image", type: options.type },
      (err, result) => {
        if (err || !result) return reject(err ?? new Error("Upload failed"));
        resolve(result);
      },
    );
    stream.end(buffer);
  });
}

// ─── Property photos (public) ─────────────────────────────────────────────────

export type UploadedImage = Pick<
  UploadApiResponse,
  "public_id" | "secure_url" | "width" | "height" | "bytes"
>;

export async function uploadImage(
  buffer: Buffer,
  folder: string,
): Promise<UploadedImage> {
  const r = await uploadBuffer(buffer, { folder, type: "upload" });
  return {
    public_id: r.public_id,
    secure_url: r.secure_url,
    width: r.width,
    height: r.height,
    bytes: r.bytes,
  };
}

export async function deleteImage(publicId: string): Promise<void> {
  await cloudinary.uploader.destroy(publicId, { resource_type: "image" });
}

// ─── Documents (private) ──────────────────────────────────────────────────────

export type UploadedDocument = Pick<
  UploadApiResponse,
  "public_id" | "format" | "bytes"
>;

export async function uploadPrivateFile(
  buffer: Buffer,
  folder: string,
): Promise<UploadedDocument> {
  const r = await uploadBuffer(buffer, { folder, type: "private" });
  return { public_id: r.public_id, format: r.format, bytes: r.bytes };
}

// A download link that stops working after ttlSeconds. Never store or log it:
// generate a fresh one on every request
export function signedDocumentUrl(
  publicId: string,
  format: string,
  ttlSeconds = 300,
): string {
  return cloudinary.utils.private_download_url(publicId, format, {
    resource_type: "image",
    type: "private",
    expires_at: Math.floor(Date.now() / 1000) + ttlSeconds,
  });
}

export async function deletePrivateFile(publicId: string): Promise<void> {
  await cloudinary.uploader.destroy(publicId, {
    resource_type: "image",
    type: "private",
  });
}
