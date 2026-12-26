import { fileTypeFromBuffer } from "file-type";
import { S3Client, DeleteObjectCommand, GetObjectCommand } from "@aws-sdk/client-s3";
import { Upload as S3Upload } from "@aws-sdk/lib-storage";
import * as fs from "fs";
import * as path from "path";
import type { Readable } from "stream";
import { v4 as uuidv4 } from "uuid";
import { config } from "../config/env";
import { Upload } from "../entities/upload.entity";
import { DOCUMENT_IMAGES_FOLDER, isPublicFolder, mediaUrl } from "./media-url.service";
import {
  CONVERSATION_MEDIA_TYPES,
  sanitizeConversationMedia,
  sanitizePublicImage,
} from "./media-sanitizer.service";
import { initialScanStatus, isScanCleared, startScan } from "./media-scan.service";

/** Folder for files received from shoppers through channels; see media-sanitizer.service. */
export const CONVERSATION_MEDIA_FOLDER = "conversation-media";

// Allowed types for every other private folder (documents, plugin ZIPs,
// exports), keyed by the stored type, with the extension each is stored with.
// Public folders and document images take raster images only (sanitizePublicImage).
const STORED_FILE_TYPES: Record<string, string> = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/gif": ".gif",
  "image/webp": ".webp",

  "application/pdf": ".pdf",
  "application/msword": ".doc",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
  "application/vnd.ms-excel": ".xls",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",
  "application/vnd.ms-powerpoint": ".ppt",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": ".pptx",
  "text/csv": ".csv",
  "text/plain": ".txt",
  "application/rtf": ".rtf",
  "application/vnd.oasis.opendocument.text": ".odt",
  "application/vnd.oasis.opendocument.spreadsheet": ".ods",
  "application/vnd.oasis.opendocument.presentation": ".odp",

  "application/zip": ".zip",
};

/** Text has no magic bytes; accepted as declared only when nothing binary is detected. */
const TEXT_TYPES = new Set(["text/plain", "text/csv"]);

/**
 * Containers file-type can't always tell apart (legacy Office is OLE/CFB,
 * OOXML and ODF are ZIP): the declared type is kept when it belongs to the
 * detected container.
 */
const CONTAINER_TYPES: Record<string, Set<string>> = {
  "application/x-cfb": new Set([
    "application/msword",
    "application/vnd.ms-excel",
    "application/vnd.ms-powerpoint",
  ]),
  "application/zip": new Set([
    "application/zip",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    "application/vnd.oasis.opendocument.text",
    "application/vnd.oasis.opendocument.spreadsheet",
    "application/vnd.oasis.opendocument.presentation",
  ]),
};

const DECLARED_ALIASES: Record<string, string> = {
  "application/x-zip-compressed": "application/zip",
};

/** Other extensions a sender's file name may keep for a stored extension. */
const EXTENSION_ALIASES: Record<string, string[]> = {
  ".jpg": [".jpeg"],
  ".txt": [".text", ".log", ".md"],
  ".mp4": [".m4v"],
  ".ogg": [".oga", ".opus"],
  ".mov": [".qt"],
};

/**
 * The name a file is downloaded under: the sender's name, with the stored
 * type's extension added when its own extension says something else.
 */
export function nameWithStoredExtension(originalName: string, storedExtension: string): string {
  const own = path.extname(originalName).toLowerCase();
  if (own === storedExtension || EXTENSION_ALIASES[storedExtension]?.includes(own)) {
    return originalName;
  }
  return originalName + storedExtension;
}

/** A file refused for its content or size; the message is safe to show the uploader. */
export class UploadRejectedError extends Error {}

/**
 * Type of a file for a private non-conversation folder, from its magic bytes.
 * The declared type only decides between types the content can't distinguish.
 */
export async function detectStoredFileType(
  buffer: Buffer,
  declaredMimeType: string,
): Promise<string> {
  const bare = declaredMimeType.split(";")[0].trim().toLowerCase();
  const declared = DECLARED_ALIASES[bare] ?? bare;
  const detected = await fileTypeFromBuffer(buffer);

  if (!detected) {
    if (TEXT_TYPES.has(declared)) return declared;
    throw new UploadRejectedError(
      `File content is not a supported type (declared ${declared || "unknown"})`,
    );
  }
  const zipBased = CONTAINER_TYPES["application/zip"].has(detected.mime);
  const container = zipBased ? "application/zip" : detected.mime;
  if (CONTAINER_TYPES[container]?.has(declared)) return declared;
  if (!STORED_FILE_TYPES[detected.mime]) {
    throw new UploadRejectedError(`File type not allowed: ${detected.mime}`);
  }
  return detected.mime;
}

export interface UploadOptions {
  buffer: Buffer;
  originalName: string;
  mimeType: string;
  folder: string;
  organizationId: string;
  uploadedById?: string;
  maxSize?: number;
}

export interface UploadResult {
  upload: Upload;
  url: string;
}

export class StorageService {
  private s3Client?: S3Client;

  constructor() {
    if (this.isS3Configured()) {
      // Extract regional endpoint from bucket-specific endpoint if needed
      const endpoint = this.getS3ClientEndpoint();

      this.s3Client = new S3Client({
        endpoint,
        region: config.storage.s3.region!,
        credentials: {
          accessKeyId: config.storage.s3.accessKeyId!,
          secretAccessKey: config.storage.s3.secretAccessKey!,
        },
        forcePathStyle: false, // Use virtual-hosted-style URLs
      });
    }
  }

  /**
   * Get S3 client endpoint (regional endpoint without bucket name)
   */
  private getS3ClientEndpoint(): string {
    const endpoint = config.storage.s3.endpoint!;
    const bucket = config.storage.s3.bucket!;

    // If endpoint includes bucket name (e.g., https://bucket.region.digitaloceanspaces.com)
    // extract the regional endpoint (e.g., https://region.digitaloceanspaces.com)
    if (endpoint.includes(`${bucket}.`)) {
      return endpoint.replace(`${bucket}.`, "");
    }

    return endpoint;
  }

  /**
   * Main upload function
   * Files are stored in structure: uploads/{organizationId}/{folder}/{uuid}.{ext}
   *
   * Local storage: files stored at {uploadDir}/{organizationId}/{folder}/{uuid}.{ext}
   *                served at /uploads/{organizationId}/{folder}/{uuid}.{ext}
   * S3 storage:    files stored at key uploads/{organizationId}/{folder}/{uuid}.{ext}
   *                URL: {endpoint}/{bucket}/uploads/{organizationId}/{folder}/{uuid}.{ext}
   *
   * Files are private unless the folder is public (see media-url.service);
   * private files are served only through /v1/media/:id.
   */
  async upload(options: UploadOptions): Promise<UploadResult> {
    // 1. Validate file: the type always comes from the content, and the stored
    // extension from that type. Images are re-encoded.
    let { buffer, mimeType } = options;
    let extension: string;
    if (options.folder === CONVERSATION_MEDIA_FOLDER) {
      this.validateSize(
        buffer.length,
        options.maxSize ?? config.storage.limits.conversationMediaMaxFileSize,
      );
      ({ buffer, mimeType } = await sanitizeConversationMedia(
        buffer,
        mimeType,
        options.originalName,
      ));
      extension = CONVERSATION_MEDIA_TYPES[mimeType];
    } else if (isPublicFolder(options.folder) || options.folder === DOCUMENT_IMAGES_FOLDER) {
      this.validateSize(buffer.length, options.maxSize);
      ({ buffer, mimeType } = await sanitizePublicImage(buffer));
      extension = STORED_FILE_TYPES[mimeType];
    } else {
      this.validateSize(buffer.length, options.maxSize);
      mimeType = await detectStoredFileType(buffer, mimeType);
      extension = STORED_FILE_TYPES[mimeType];
    }

    // 2. Generate filename (UUID + extension only)
    const filename = `${uuidv4()}${extension}`;

    // 3. Build path structure
    // For S3: Include "uploads/" prefix in the key to match bucket structure
    // For local: Path is relative to uploadDir (which is "./server/uploads")
    const storageType = this.getStorageType();
    const relativePath = `${options.organizationId}/${options.folder}/${filename}`;
    const filePath = storageType === "s3" ? `uploads/${relativePath}` : relativePath;

    // 4. Upload to storage
    if (storageType === "s3") {
      await this.uploadS3(buffer, filePath, mimeType, isPublicFolder(options.folder));
    } else {
      await this.uploadLocal(buffer, filePath);
    }

    // 5. Create database record (conversation documents are virus-scanned, D8-4)
    const scanStatus =
      options.folder === CONVERSATION_MEDIA_FOLDER ? initialScanStatus(mimeType) : null;
    const upload = await Upload.create({
      filename,
      originalName: nameWithStoredExtension(options.originalName, extension),
      path: filePath,
      mimeType,
      size: buffer.length,
      storageType,
      folder: options.folder,
      organizationId: options.organizationId,
      uploadedById: options.uploadedById,
      scanStatus,
    }).save();
    if (scanStatus === "pending") startScan(upload.id, buffer);

    // 6. Generate URL (direct for public folders, /v1/media for private ones)
    const url = this.getUrl(upload);

    return { upload, url };
  }

  /**
   * Download file from storage and return buffer. With `requireScanCleared`, a
   * file the virus scan holds is refused; copies handed to people must set it.
   */
  async download(
    uploadId: string,
    options: { requireScanCleared?: boolean } = {},
  ): Promise<{ buffer: Buffer; upload: Upload }> {
    // 1. Fetch upload record
    const upload = await Upload.findOne({ where: { id: uploadId } });
    if (!upload) {
      throw new Error(`Upload not found: ${uploadId}`);
    }
    if (options.requireScanCleared && !isScanCleared(upload.scanStatus)) {
      throw new Error("Upload held by the virus scan");
    }

    // 2. Download from storage
    let buffer: Buffer;
    if (upload.storageType === "s3") {
      buffer = await this.downloadS3(upload.path);
    } else {
      buffer = await this.downloadLocal(upload.path);
    }

    return { buffer, upload };
  }

  /**
   * Open a stored file for reading without loading it into memory, optionally
   * only bytes `range[0]..range[1]` (inclusive).
   */
  async openReadStream(upload: Upload, range?: [number, number]): Promise<Readable> {
    if (upload.storageType === "s3") {
      if (!this.s3Client) {
        throw new Error("S3 client not initialized");
      }
      const response = await this.s3Client.send(
        new GetObjectCommand({
          Bucket: config.storage.s3.bucket!,
          Key: upload.path,
          Range: range ? `bytes=${range[0]}-${range[1]}` : undefined,
        }),
      );
      if (!response.Body) {
        throw new Error(`Failed to download file from S3: ${upload.path}`);
      }
      return response.Body as Readable;
    }

    const fullPath = this.resolveLocalPath(upload.path);
    if (!fs.existsSync(fullPath)) {
      throw new Error(`File not found: ${upload.path}`);
    }
    return fs.createReadStream(fullPath, range ? { start: range[0], end: range[1] } : undefined);
  }

  /**
   * Delete file from storage and database
   */
  async delete(uploadId: string): Promise<void> {
    // 1. Fetch upload record
    const upload = await Upload.findOne({ where: { id: uploadId } });
    if (!upload) return;

    // 2. Delete from storage
    if (upload.storageType === "s3") {
      await this.deleteS3(upload.path);
    } else {
      await this.deleteLocal(upload.path);
    }

    // 3. Delete database record
    await upload.remove();
  }

  /**
   * Delete a stored object whose upload row is already gone (or about to be);
   * see storage-purge.service.
   */
  async deleteObject(storageType: string, path: string): Promise<void> {
    if (storageType === "s3") {
      await this.deleteS3(path);
    } else {
      await this.deleteLocal(path);
    }
  }

  /**
   * Delete the upload a public URL points to (stored file names are unique),
   * provided it is in `folder` and was uploaded by `uploadedById`.
   */
  async deleteByPublicUrl(url: string, folder: string, uploadedById: string): Promise<void> {
    const filename = url.split(/[?#]/)[0].split("/").pop();
    if (!filename) return;
    const upload = await Upload.findOne({ where: { filename, folder, uploadedById } });
    if (upload) await this.delete(upload.id);
  }

  /**
   * Specialized upload for plugin ZIP files
   * Local: {uploadDir}/{organizationId}/plugin-zips/{pluginId}/{uuid}.zip
   * S3: uploads/{organizationId}/plugin-zips/{pluginId}/{uuid}.zip
   * Private: never served publicly, read back with download().
   */
  async uploadPluginZip(options: {
    buffer: Buffer;
    originalName: string;
    pluginId: string;
    organizationId: string;
    uploadedById: string;
    maxSize?: number;
  }): Promise<UploadResult> {
    const maxSize = options.maxSize || config.plugins.maxUploadSizeMB * 1024 * 1024;

    // Folder structure: plugin-zips/{pluginId}
    const folder = `plugin-zips/${options.pluginId}`;

    // Upload ZIP
    return await this.upload({
      buffer: options.buffer,
      originalName: options.originalName,
      mimeType: "application/zip",
      folder,
      organizationId: options.organizationId,
      uploadedById: options.uploadedById,
      maxSize,
    });
  }

  /**
   * URL for an upload record. Public folders get a direct storage URL; private
   * uploads get the stable /v1/media/:id URL, which needs a staff session or a
   * signature (media-url.service) to open.
   */
  getUrl(upload: Upload): string {
    if (!isPublicFolder(upload.folder)) {
      return mediaUrl(upload.id);
    }

    if (upload.storageType === "s3") {
      // S3 URL
      const endpoint = config.storage.s3.endpoint!;
      const bucket = config.storage.s3.bucket!;

      // Handle different endpoint formats
      if (endpoint.includes(bucket)) {
        return `${endpoint}/${upload.path}`;
      } else {
        return `${endpoint}/${bucket}/${upload.path}`;
      }
    } else {
      // Local URL
      return `${config.storage.local.baseUrl}/${upload.path}`;
    }
  }

  /**
   * Check if S3 is configured
   */
  private isS3Configured(): boolean {
    const { endpoint, region, bucket, accessKeyId, secretAccessKey } = config.storage.s3;
    return !!(endpoint && region && bucket && accessKeyId && secretAccessKey);
  }

  /**
   * Get storage type (auto-detect)
   */
  private getStorageType(): "local" | "s3" {
    return this.isS3Configured() ? "s3" : "local";
  }

  private validateSize(size: number, maxSize?: number): void {
    const sizeLimit = maxSize || config.storage.limits.maxFileSize;
    if (size > sizeLimit) {
      const maxSizeMB = (sizeLimit / (1024 * 1024)).toFixed(2);
      const fileSizeMB = (size / (1024 * 1024)).toFixed(2);
      throw new UploadRejectedError(
        `File too large: ${fileSizeMB}MB. Maximum allowed: ${maxSizeMB}MB`,
      );
    }
  }

  /**
   * Absolute path of a stored file, refusing anything that resolves outside
   * the upload directory (stored paths embed organization and plugin ids).
   */
  private resolveLocalPath(filePath: string): string {
    const root = path.resolve(config.storage.local.uploadDir);
    const fullPath = path.resolve(root, filePath);
    if (!fullPath.startsWith(root + path.sep)) {
      throw new Error("Invalid storage path");
    }
    return fullPath;
  }

  /**
   * Upload to local storage
   */
  private async uploadLocal(buffer: Buffer, filePath: string): Promise<void> {
    const fullPath = this.resolveLocalPath(filePath);
    const directory = path.dirname(fullPath);

    // Create directory if it doesn't exist
    if (!fs.existsSync(directory)) {
      fs.mkdirSync(directory, { recursive: true });
    }

    // Write file
    await fs.promises.writeFile(fullPath, buffer);
  }

  /**
   * Upload to S3
   */
  private async uploadS3(
    buffer: Buffer,
    filePath: string,
    mimeType: string,
    isPublic: boolean,
  ): Promise<void> {
    if (!this.s3Client) {
      throw new Error("S3 client not initialized");
    }

    const upload = new S3Upload({
      client: this.s3Client,
      params: {
        Bucket: config.storage.s3.bucket!,
        Key: filePath,
        Body: buffer,
        ContentType: mimeType,
        ...(config.storage.s3.useAcls ? { ACL: isPublic ? "public-read" : "private" } : {}),
        ...(config.storage.s3.serverSideEncryption
          ? { ServerSideEncryption: config.storage.s3.serverSideEncryption }
          : {}),
      },
    });

    await upload.done();
  }

  /**
   * Download from local storage
   */
  private async downloadLocal(filePath: string): Promise<Buffer> {
    const fullPath = this.resolveLocalPath(filePath);

    if (!fs.existsSync(fullPath)) {
      throw new Error(`File not found: ${filePath}`);
    }

    return await fs.promises.readFile(fullPath);
  }

  /**
   * Download from S3
   */
  private async downloadS3(filePath: string): Promise<Buffer> {
    if (!this.s3Client) {
      throw new Error("S3 client not initialized");
    }

    const command = new GetObjectCommand({
      Bucket: config.storage.s3.bucket!,
      Key: filePath,
    });

    const response = await this.s3Client.send(command);

    if (!response.Body) {
      throw new Error(`Failed to download file from S3: ${filePath}`);
    }

    // Convert stream to buffer using the SDK stream mixin helper
    const bytes = await response.Body.transformToByteArray();
    return Buffer.from(bytes);
  }

  /**
   * Revoke public read on a stored file. Local files need nothing: /uploads
   * only serves public folders. Without ACLs the bucket policy decides.
   */
  async makePrivate(upload: Upload): Promise<void> {
    if (upload.storageType !== "s3" || !config.storage.s3.useAcls) return;
    if (!this.s3Client) {
      throw new Error("S3 client not initialized");
    }
    const { PutObjectAclCommand } = await import("@aws-sdk/client-s3");
    await this.s3Client.send(
      new PutObjectAclCommand({
        Bucket: config.storage.s3.bucket!,
        Key: upload.path,
        ACL: "private",
      }),
    );
  }

  /**
   * Delete from local storage
   */
  private async deleteLocal(filePath: string): Promise<void> {
    const fullPath = this.resolveLocalPath(filePath);

    if (fs.existsSync(fullPath)) {
      await fs.promises.unlink(fullPath);
    }
  }

  /**
   * Delete from S3
   */
  private async deleteS3(filePath: string): Promise<void> {
    if (!this.s3Client) {
      throw new Error("S3 client not initialized");
    }

    const command = new DeleteObjectCommand({
      Bucket: config.storage.s3.bucket!,
      Key: filePath,
    });

    await this.s3Client.send(command);
  }
}

export const storageService = new StorageService();
