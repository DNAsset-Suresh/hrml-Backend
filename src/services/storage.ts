import { S3Client, PutObjectCommand, GetObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { loadEnv } from '../config/env.js';
import { unavailable } from '../utils/errors.js';

/**
 * Private S3-compatible object storage (AWS S3, Cloudflare R2, Backblaze B2...).
 * The bucket must NOT allow public access. The browser uploads/downloads
 * directly with short-lived signed URLs; MongoDB holds only metadata.
 */
let client: S3Client | null = null;
export function storageEnabled() {
  return !!loadEnv().storage;
}
function s3() {
  const cfg = loadEnv().storage;
  if (!cfg) throw unavailable('File uploads are not configured on this server. Ask your administrator to set the STORAGE_* variables.');
  client ??= new S3Client({ region: cfg.region, endpoint: cfg.endpoint, forcePathStyle: cfg.forcePathStyle, credentials: { accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey } });
  return { c: client, bucket: cfg.bucket };
}
export async function signedUpload(key: string, contentType: string, size: number) {
  const { c, bucket } = s3();
  return getSignedUrl(c, new PutObjectCommand({ Bucket: bucket, Key: key, ContentType: contentType, ContentLength: size }), { expiresIn: 300 });
}
export async function signedDownload(key: string, filename: string) {
  const { c, bucket } = s3();
  const safe = filename.replace(/[^\w.\- ]/g, '_');
  return getSignedUrl(c, new GetObjectCommand({ Bucket: bucket, Key: key, ResponseContentDisposition: `attachment; filename="${safe}"` }), { expiresIn: 120 });
}
export async function headObject(key: string) {
  const { c, bucket } = s3();
  const h = await c.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
  return { size: h.ContentLength ?? 0, contentType: h.ContentType ?? '' };
}
