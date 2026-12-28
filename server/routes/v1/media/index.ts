import { Router, type Request, type Response } from "express";
import { extname } from "path";
import { pipeline } from "stream/promises";
import { TRPCError } from "@trpc/server";
import { requireAuth } from "@server/lib/auth/middleware";
import { createLogger } from "@server/lib/logger";
import { runAsSystem, runInOrganization } from "@server/database/organization-context";
import { Upload } from "@server/entities/upload.entity";
import { nameWithStoredExtension, storageService } from "@server/services/storage.service";
import {
  DOCUMENT_IMAGES_FOLDER,
  isUuid,
  verifyMediaSignature,
} from "@server/services/media-url.service";
import { isScanCleared, waitForScans } from "@server/services/media-scan.service";
import { ACTIONS, RESOURCES } from "@server/types/scopes";
import { mfaService } from "@server/services/mfa.service";

/**
 * GET /v1/media/:id — the only way to read a private upload.
 *
 * Access is granted by either:
 *   - a valid `?expires=&sig=` signature minted by core (media-url.service), or
 *   - a staff session: `Authorization: Bearer` + `x-organization-id` of the
 *     upload's organization, with read access to the upload's resource.
 *
 * Everything else gets 401 (no credentials) or 404 (credentials that don't
 * cover this upload), so upload ids from other organizations are not
 * distinguishable from missing ones.
 *
 * Virus scan (D8-4): a document still being scanned is held (the request waits
 * a few seconds, then 423); infected files and failed scans get 403.
 */

const logger = createLogger("media-route");

const router = Router();

/** How long a request waits for a pending scan before answering 423. */
const SCAN_HOLD_MS = 10_000;

/** Types a browser may render in place; everything else is forced to download. */
function isInlineType(mimeType: string): boolean {
  if (mimeType === "image/svg+xml") return false;
  return /^(image|audio|video)\//.test(mimeType);
}

/** RFC 6266 header with an ASCII fallback and the UTF-8 name. */
export function contentDisposition(mimeType: string, originalName: string): string {
  const type = isInlineType(mimeType) ? "inline" : "attachment";
  const asciiName = originalName.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_") || "file";
  return `${type}; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(originalName)}`;
}

/**
 * Resource/action a staff member needs to read files in this folder, or null
 * for folders staff never read directly: those are delivered only through a
 * signed link or their own download flow.
 */
function requiredScope(folder: string): [string, string] | null {
  if (folder === "conversation-media") return [RESOURCES.CONVERSATIONS, ACTIONS.READ];
  if (
    folder === "documents" ||
    folder.startsWith("documents/") ||
    folder === DOCUMENT_IMAGES_FOLDER
  )
    return [RESOURCES.DOCUMENTS, ACTIONS.READ];
  return null;
}

type AccessResult = "granted" | "unauthenticated" | "denied";

async function checkAccess(req: Request, upload: Upload): Promise<AccessResult> {
  const { expires, sig } = req.query;
  if (expires !== undefined || sig !== undefined) {
    return verifyMediaSignature(upload.id, expires, sig) ? "granted" : "denied";
  }

  if (!req.headers.authorization) return "unauthenticated";

  let user;
  try {
    user = await requireAuth(req);
  } catch (error) {
    if (error instanceof TRPCError && error.code === "FORBIDDEN") return "denied";
    return "unauthenticated";
  }

  const headerOrganizationId = req.headers["x-organization-id"];
  if (headerOrganizationId !== upload.organizationId) return "denied";
  if (user.organizationId !== upload.organizationId) return "denied";
  if (user.userOrganization?.organization?.suspendedAt) return "denied";
  try {
    await mfaService.assertEnrolledIfRequired(user);
  } catch (error) {
    if (error instanceof TRPCError && error.code === "FORBIDDEN") return "denied";
    throw error;
  }

  const scope = requiredScope(upload.folder);
  if (!scope) return "denied";
  return user.hasScope(scope[0], scope[1]) ? "granted" : "denied";
}

/** Parse a single `bytes=start-end` range. Returns null when absent or unsatisfiable. */
function parseRange(header: string | undefined, size: number): [number, number] | null {
  const match = header?.match(/^bytes=(\d*)-(\d*)$/);
  if (!match || (match[1] === "" && match[2] === "")) return null;

  let start: number;
  let end: number;
  if (match[1] === "") {
    start = Math.max(0, size - Number(match[2]));
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] === "" ? size - 1 : Math.min(Number(match[2]), size - 1);
  }
  return start <= end && start < size ? [start, end] : null;
}

router.get("/:id", async (req: Request, res: Response) => {
  const { id } = req.params;
  if (!isUuid(id)) {
    res.status(404).json({ error: "Not found" });
    return;
  }

  try {
    // The row is what reveals the organization, so only this lookup runs in a
    // system context; access check and streaming continue in the row's organization.
    const upload = await runAsSystem("media: find the organization of an upload", () =>
      Upload.findOne({ where: { id } }),
    );
    if (!upload) {
      res.status(404).json({ error: "Not found" });
      return;
    }

    await runInOrganization(upload.organizationId, () => serveUpload(req, res, upload));
  } catch (error) {
    // Players cancel a request on every seek.
    if ((error as NodeJS.ErrnoException).code === "ERR_STREAM_PREMATURE_CLOSE") return;
    logger.error({ err: error, uploadId: id }, "Failed to serve media");
    if (!res.headersSent) {
      res.status(500).json({ error: "Failed to load media" });
    }
  }
});

async function serveUpload(req: Request, res: Response, upload: Upload): Promise<void> {
  const access = await checkAccess(req, upload);
  if (access === "unauthenticated") {
    res.status(401).json({ error: "Authentication required" });
    return;
  }
  if (access === "denied") {
    res.status(404).json({ error: "Not found" });
    return;
  }

  let scanStatus = upload.scanStatus;
  if (scanStatus === "pending") {
    scanStatus = (await waitForScans([upload.id], SCAN_HOLD_MS)).get(upload.id) ?? null;
  }
  if (scanStatus === "pending") {
    res.status(423).set("Retry-After", "5").json({ error: "File is being scanned" });
    return;
  }
  if (!isScanCleared(scanStatus)) {
    res.status(403).json({ error: "File blocked by the virus scan" });
    return;
  }

  const size = Number(upload.size);
  const range = parseRange(req.headers.range, size);
  const unsatisfiable = !!req.headers.range && !range;
  const body = unsatisfiable
    ? null
    : await storageService.openReadStream(upload, range ?? undefined);

  res.set({
    "Content-Type": upload.mimeType,
    "Content-Disposition": contentDisposition(
      upload.mimeType,
      nameWithStoredExtension(upload.originalName, extname(upload.filename)),
    ),
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy":
      "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; sandbox",
    "Cross-Origin-Resource-Policy": "cross-origin",
    "Cache-Control": "private, max-age=300",
    Vary: "Authorization, x-organization-id",
    "Accept-Ranges": "bytes",
  });

  if (!body) {
    res.status(416).set("Content-Range", `bytes */${size}`).end();
    return;
  }
  if (range) {
    const [start, end] = range;
    res
      .status(206)
      .set("Content-Range", `bytes ${start}-${end}/${size}`)
      .set("Content-Length", String(end - start + 1));
  } else {
    res.status(200).set("Content-Length", String(size));
  }

  await pipeline(body, res);
}

export default router;
