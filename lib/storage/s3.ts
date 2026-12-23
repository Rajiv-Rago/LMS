import {
  S3Client,
  PutObjectCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  ListObjectsV2Command,
} from "@aws-sdk/client-s3";
import { StorageConfigurationError } from "./errors";
import type { FileStorage } from "./index";
import { validateStorageKey, validateStoragePrefix } from "./keys";

export interface S3StorageOptions {
  bucket?: string;
  region?: string;
  endpoint?: string;
  forcePathStyle?: boolean;
  accessKeyId?: string;
  secretAccessKey?: string;
  client?: Pick<S3Client, "send">;
}

function isNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as {
    name?: string;
    Code?: string;
    $metadata?: { httpStatusCode?: number };
  };
  return (
    err.name === "NoSuchKey" ||
    err.name === "NotFound" ||
    err.Code === "NoSuchKey" ||
    err.$metadata?.httpStatusCode === 404
  );
}

async function bodyToBuffer(body: unknown): Promise<Buffer | null> {
  if (body == null) return null;
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof Uint8Array) return Buffer.from(body);
  if (typeof body === "string") return Buffer.from(body);

  if (
    typeof body === "object" &&
    "transformToByteArray" in body &&
    typeof (body as { transformToByteArray?: unknown }).transformToByteArray ===
      "function"
  ) {
    const bytes = await (
      body as { transformToByteArray(): Promise<Uint8Array> }
    ).transformToByteArray();
    return Buffer.from(bytes);
  }

  if (
    typeof body === "object" &&
    Symbol.asyncIterator in body &&
    typeof (body as AsyncIterable<unknown>)[Symbol.asyncIterator] === "function"
  ) {
    const chunks: Buffer[] = [];
    for await (const chunk of body as AsyncIterable<Uint8Array | Buffer | string>) {
      if (Buffer.isBuffer(chunk)) {
        chunks.push(chunk);
      } else if (chunk instanceof Uint8Array) {
        chunks.push(Buffer.from(chunk));
      } else {
        chunks.push(Buffer.from(String(chunk)));
      }
    }
    return Buffer.concat(chunks);
  }

  throw new Error("Unsupported S3 response body type");
}

export class S3FileStorage implements FileStorage {
  private readonly client: Pick<S3Client, "send">;
  private readonly bucket: string;

  constructor(options: S3StorageOptions = {}) {
    const bucket = (options.bucket ?? process.env.S3_BUCKET ?? "").trim();
    if (!bucket) {
      throw new StorageConfigurationError(
        "S3_BUCKET must be set when using S3 storage provider"
      );
    }

    const accessKeyId = (
      options.accessKeyId ??
      process.env.S3_ACCESS_KEY_ID ??
      ""
    ).trim();
    const secretAccessKey = (
      options.secretAccessKey ??
      process.env.S3_SECRET_ACCESS_KEY ??
      ""
    ).trim();

    if ((accessKeyId && !secretAccessKey) || (!accessKeyId && secretAccessKey)) {
      throw new StorageConfigurationError(
        "Both S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY must be set together"
      );
    }

    this.bucket = bucket;

    if (options.client) {
      this.client = options.client;
    } else {
      const region = (options.region ?? process.env.S3_REGION ?? "").trim() || "us-east-1";
      const endpoint = (options.endpoint ?? process.env.S3_ENDPOINT ?? "").trim() || undefined;
      const forcePathStyle =
        options.forcePathStyle ?? process.env.S3_FORCE_PATH_STYLE === "true";

      this.client = new S3Client({
        region,
        ...(endpoint ? { endpoint, forcePathStyle } : {}),
        credentials:
          accessKeyId && secretAccessKey
            ? { accessKeyId, secretAccessKey }
            : undefined,
      });
    }
  }

  async upload(file: Buffer, key: string, contentType: string): Promise<string> {
    const validatedKey = validateStorageKey(key);
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: validatedKey,
        Body: file,
        ContentType: contentType,
      })
    );
    return validatedKey;
  }

  async download(key: string): Promise<Buffer | null> {
    const validatedKey = validateStorageKey(key);
    try {
      const response = await this.client.send(
        new GetObjectCommand({
          Bucket: this.bucket,
          Key: validatedKey,
        })
      );
      return await bodyToBuffer(response.Body);
    } catch (error) {
      if (isNotFoundError(error)) {
        return null;
      }
      throw error;
    }
  }

  async delete(key: string): Promise<void> {
    const validatedKey = validateStorageKey(key);
    try {
      await this.client.send(
        new DeleteObjectCommand({
          Bucket: this.bucket,
          Key: validatedKey,
        })
      );
    } catch (error) {
      if (isNotFoundError(error)) {
        return;
      }
      throw error;
    }
  }

  async deletePrefix(prefix: string): Promise<void> {
    const validatedPrefix = validateStoragePrefix(prefix);
    const s3Prefix = `${validatedPrefix}/`;
    let continuationToken: string | undefined;

    do {
      const listResponse = await this.client.send(
        new ListObjectsV2Command({
          Bucket: this.bucket,
          Prefix: s3Prefix,
          ContinuationToken: continuationToken,
        })
      );

      const keys = (listResponse.Contents ?? [])
        .map((obj) => obj.Key)
        .filter((k): k is string => Boolean(k));

      if (keys.length > 0) {
        const deleteResponse = await this.client.send(
          new DeleteObjectsCommand({
            Bucket: this.bucket,
            Delete: {
              Objects: keys.map((Key) => ({ Key })),
              Quiet: true,
            },
          })
        );

        const realErrors = (deleteResponse.Errors ?? []).filter(
          (err) => err.Code !== "NoSuchKey"
        );
        if (realErrors.length > 0) {
          const summary = realErrors
            .map((e) => `${e.Key ?? "unknown"}: ${e.Code ?? e.Message ?? "error"}`)
            .join(", ");
          throw new Error(`Failed to delete S3 objects under ${s3Prefix}: ${summary}`);
        }
      }

      continuationToken = listResponse.IsTruncated
        ? listResponse.NextContinuationToken
        : undefined;
    } while (continuationToken);
  }
}
