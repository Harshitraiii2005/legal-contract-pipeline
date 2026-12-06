import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3';
import { config } from '../config';

// S3 in AWS, MinIO locally. Same API; MinIO needs an endpoint + path-style URLs.
export function createS3Client(cfg: typeof config = config): S3Client {
  return new S3Client({
    region: cfg.s3Region,
    ...(cfg.s3Endpoint ? { endpoint: cfg.s3Endpoint, forcePathStyle: true } : {}),
    ...(cfg.s3AccessKeyId
      ? { credentials: { accessKeyId: cfg.s3AccessKeyId, secretAccessKey: cfg.s3SecretAccessKey } }
      : {}),
  });
}

// Keys are built from our own ids, but reject anything that could escape a
// prefix if a key is ever later mapped back onto a filesystem path.
export function assertSafeKey(key: string): void {
  if (!key || key.startsWith('/') || key.split('/').includes('..')) {
    throw new Error(`Invalid storage key: ${key}`);
  }
}

let client: S3Client | null = null;

export async function put(content: Buffer, key: string, contentType?: string): Promise<void> {
  assertSafeKey(key);
  client ??= createS3Client();
  await client.send(
    new PutObjectCommand({ Bucket: config.s3Bucket, Key: key, Body: content, ContentType: contentType })
  );
  console.log(`[storage] Wrote ${content.length} bytes to s3://${config.s3Bucket}/${key}`);
}
