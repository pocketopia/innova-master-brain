import { requireRingCommAuth } from "../security/ringCommAuth";
import AdmZip from "adm-zip";
import crypto from "crypto";
import express, { Request, Response } from "express";
import { getFirestore } from "firebase-admin/firestore";
import { getStorage } from "firebase-admin/storage";

const router = express.Router();

async function resolveActiveStorageBucket(): Promise<any | null> {
  const projectId = (process.env.FIREBASE_PROJECT_ID || "innova-ecosystem").trim().replace(/^['"]+|['"]+$/g, "");
  const candidates = [
    process.env.FIREBASE_STORAGE_BUCKET,
    `${projectId}.firebasestorage.app`,
    `${projectId}.appspot.com`,
  ].filter(Boolean) as string[];

  for (const bName of candidates) {
    try {
      const b = getStorage().bucket(bName.trim().replace(/^['"]+|['"]+$/g, ""));
      const [exists] = await b.exists();
      if (exists) return b;
    } catch {}
  }
  return null;
}

/**
 * POST /api/media/init
 * Initializes a real binary upload session (supports multi-chunk MP4/MOV/JPG/WebGL files)
 */
router.post("/media/init", requireRingCommAuth, async (req: Request, res: Response) => {
  try {
    const fileName = String(req.body?.fileName || "master.mp4").replace(/[^a-zA-Z0-9._-]/g, "_");
    const contentType = String(req.body?.contentType || "video/mp4");
    const totalBytes = Number(req.body?.totalBytes || 0);
    const totalChunks = Number(req.body?.totalChunks || 1);
    const tenant = String(req.body?.tenant || "StreamShare").replace(/[^a-zA-Z0-9]/g, "");

    const assetId = `${tenant.toLowerCase()}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const extMatch = fileName.match(/\.[a-zA-Z0-9]{2,5}$/);
    const ext = extMatch ? extMatch[0].toLowerCase() : (contentType.includes("image") ? ".jpg" : ".mp4");

    const bucket = await resolveActiveStorageBucket();
    if (bucket) {
      const objectPath = `uploads/${tenant}/${assetId}_${fileName}`;
      const downloadToken = crypto.randomUUID();
      const file = bucket.file(objectPath);
      const [uploadUrl] = await file.getSignedUrl({
        version: "v4",
        action: "write",
        expires: Date.now() + 4 * 60 * 60 * 1000,
        contentType,
      });
      const encodedPath = objectPath.split("/").map((seg) => encodeURIComponent(seg)).join("/");
      const permanentUrl = `https://storage.googleapis.com/${bucket.name}/${encodedPath}`;
      res.json({
        mode: "gcs_signed",
        assetId,
        objectPath,
        downloadToken,
        uploadUrl,
        publicUrl: permanentUrl,
      });
      return;
    }

    const db = getFirestore();
    await db.collection("ecosystem_media_assets").doc(assetId).set({
      assetId,
      fileName,
      ext,
      contentType,
      totalBytes,
      totalChunks,
      uploadedChunks: 0,
      tenant,
      status: "uploading",
      createdAt: new Date().toISOString(),
    });

    const hostProto = req.headers["x-forwarded-proto"] || req.protocol || "https";
    const hostName = req.headers["x-forwarded-host"] || req.get("host") || "innova-master-brain-api.onrender.com";
    const streamUrl = `${hostProto}://${hostName}/api/media/stream/${assetId}${ext}`;

    res.json({
      mode: "chunked_cloud",
      assetId,
      chunkSizeLimit: 700000,
      publicUrl: streamUrl,
    });
  } catch (err: any) {
    console.error("[MEDIA INIT ERROR]", err);
    res.status(500).json({ error: "Failed initializing cloud media upload", message: err?.message });
  }
});

/**
 * POST /api/media/chunk
 * Receives a real binary base64 chunk (<= 700 KB raw) and stores in Firestore
 */
router.post("/media/chunk", requireRingCommAuth, async (req: Request, res: Response) => {
  try {
    const assetId = String(req.body?.assetId || "").trim();
    const chunkIndex = Number(req.body?.chunkIndex ?? -1);
    const dataB64 = String(req.body?.dataB64 || "");
    const isFinal = Boolean(req.body?.isFinal);

    if (!assetId || chunkIndex < 0 || !dataB64) {
      res.status(400).json({ error: "assetId, chunkIndex, and dataB64 are required" });
      return;
    }

    const db = getFirestore();
    const chunkBuf = Buffer.from(dataB64, "base64");
    const paddedIdx = String(chunkIndex).padStart(5, "0");

    await db
      .collection("ecosystem_media_assets")
      .doc(assetId)
      .collection("chunks")
      .doc(paddedIdx)
      .set({
        chunkIndex,
        byteLength: chunkBuf.length,
        bytes: chunkBuf,
      });

    if (isFinal) {
      await db.collection("ecosystem_media_assets").doc(assetId).set(
        { status: "ready", completedAt: new Date().toISOString() },
        { merge: true }
      );
    }

    res.json({ success: true, assetId, chunkIndex, receivedBytes: chunkBuf.length });
  } catch (err: any) {
    console.error("[MEDIA CHUNK ERROR]", err);
    res.status(500).json({ error: "Failed storing media chunk", message: err?.message });
  }
});

/**
 * GET /api/media/stream/:assetWithExt
 * Streams stored video/image with full HTTP 206 Partial Content Range support for HTML5 <video> & Fire TV!
 */
const memoryMediaCache = new Map<string, { buf: Buffer; contentType: string; cachedAt: number }>();

router.get("/media/stream/:assetWithExt", async (req: Request, res: Response) => {
  try {
    const rawParam = String(req.params.assetWithExt || "");
    const assetId = rawParam.replace(/\.[a-zA-Z0-9]{2,5}$/, "");

    let entry = memoryMediaCache.get(assetId);
    if (!entry) {
      const db = getFirestore();
      const metaSnap = await db.collection("ecosystem_media_assets").doc(assetId).get();
      if (!metaSnap.exists) {
        res.status(404).send("Media asset not found");
        return;
      }
      const meta = metaSnap.data()!;
      const chunksSnap = await db
        .collection("ecosystem_media_assets")
        .doc(assetId)
        .collection("chunks")
        .orderBy("chunkIndex", "asc")
        .get();

      const buffers: Buffer[] = [];
      chunksSnap.forEach((doc) => {
        const d = doc.data();
        if (d.bytes) {
          buffers.push(Buffer.isBuffer(d.bytes) ? d.bytes : Buffer.from(d.bytes.toUint8Array ? d.bytes.toUint8Array() : d.bytes));
        }
      });

      const fullBuf = Buffer.concat(buffers);
      entry = {
        buf: fullBuf,
        contentType: meta.contentType || "video/mp4",
        cachedAt: Date.now(),
      };
      if (memoryMediaCache.size >= 12) {
        const oldestKey = memoryMediaCache.keys().next().value;
        if (oldestKey) memoryMediaCache.delete(oldestKey);
      }
      memoryMediaCache.set(assetId, entry);
    }

    const total = entry.buf.length;
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Accept-Ranges", "bytes");
    res.setHeader("Content-Type", entry.contentType);
    res.setHeader("Cache-Control", "public, max-age=86400");

    const range = req.headers.range;
    if (range) {
      const parts = range.replace(/bytes=/, "").split("-");
      const start = parseInt(parts[0], 10);
      const end = parts[1] ? Math.min(total - 1, parseInt(parts[1], 10)) : total - 1;
      if (start >= total || isNaN(start)) {
        res.status(416).setHeader("Content-Range", `bytes */${total}`).end();
        return;
      }
      const chunkSize = end - start + 1;
      res.writeHead(206, {
        "Content-Range": `bytes ${start}-${end}/${total}`,
        "Content-Length": chunkSize,
      });
      res.end(entry.buf.subarray(start, end + 1));
      return;
    }

    res.setHeader("Content-Length", total);
    res.status(200).end(entry.buf);
  } catch (err: any) {
    console.error("[MEDIA STREAM ERROR]", err);
    res.status(500).send("Media stream error");
  }
});

/**
 * GET /api/messages
 * Fetches real Firestore messages across 'dashboard' or 'platform_live' (Golden StreamShare Live)
 */
router.get("/messages", requireRingCommAuth, async (req: Request, res: Response) => {
  try {
    const rawHandle = String(req.ringCommAuth?.sub || "").trim().toUpperCase();
    const handle = rawHandle ? (rawHandle.startsWith("@") ? rawHandle : `@${rawHandle}`) : "";
    const reqTenant = String(req.query.tenant || req.headers["x-tenant-id"] || "").trim().toLowerCase();
    const isHekticPublicChat = reqTenant === "hektictv" || reqTenant === "hektic";
    const isGodModeMsg =
      (handle === "@TICKER" || handle === "@TICKERTWIZTED") &&
      String(req.query.scope || req.headers["x-admin-scope"] || "").toLowerCase() === "godmode";

    if (!handle && !isHekticPublicChat) {
      res.json({ messages: [] });
      return;
    }

    const channelFilter = String(req.query.channel || "").trim();
    const projectIdFilter = String(req.query.projectId || "").trim();

    const db = getFirestore();
    const snap = await db.collection("ecosystem_messages").orderBy("createdAtIso", "asc").limit(250).get();

    const list = snap.docs
      .map((d) => ({ id: d.id, ...d.data() } as any))
      .filter((m) => {
        if (isHekticPublicChat) {
          return String(m.tenant || "").toLowerCase() === "hektictv" || m.channel === "live_chat";
        }
        if (channelFilter && m.channel !== channelFilter) return false;
        if (projectIdFilter && m.projectId !== projectIdFilter) return false;
        if (isGodModeMsg) return true;
        return (
          String(m.from || "").toUpperCase() === handle ||
          String(m.to || "").toUpperCase() === handle ||
          String(m.to || "").toUpperCase() === "@ALL"
        );
      });

    res.json({ messages: list });
  } catch (err: any) {
    console.error("[MESSAGES GET ERROR]", err);
    res.json({ messages: [] });
  }
});

/**
 * POST /api/messages
 * Persists a real message in Firestore across 'dashboard' or 'platform_live'
 */
router.post("/messages", requireRingCommAuth, async (req: Request, res: Response) => {
  try {
    const norm = (h: string) => {
      const c = String(h || "").trim().toUpperCase().replace(/^@+/, "");
      return c ? `@${c}` : "@CLIENT";
    };
    const from = norm(req.ringCommAuth?.sub || "@CLIENT");
    const to = norm(req.body?.to || "@TICKER");
    const content = String(req.body?.content || req.body?.text || "").trim();
    const rawCh = String(req.body?.channel || "dashboard");
    const channel = rawCh === "platform_live" ? "platform_live" : (rawCh === "telegram" ? "telegram" : "dashboard");
    const projectId = String(req.body?.projectId || "");
    const projectTitle = String(req.body?.projectTitle || "StreamShare Delivery");
    const timecode = String(req.body?.timecode || "");

    if (!content) {
      res.status(400).json({ error: "Message content cannot be empty" });
      return;
    }

    const id = String(req.body?.id || `msg_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`);
    const nowIso = new Date().toISOString();
    const docData = {
      id,
      tenant: "StreamShare",
      channel,
      from,
      to,
      content,
      projectId,
      projectTitle,
      timecode,
      isRead: false,
      createdAtIso: nowIso,
      timestamp: nowIso,
    };

    const db = getFirestore();
    await db.collection("ecosystem_messages").doc(id).set(docData);
    res.status(201).json({ success: true, message: docData });
  } catch (err: any) {
    console.error("[MESSAGES POST ERROR]", err);
    res.status(500).json({ error: "Failed saving message" });
  }
});


router.post("/media/finalize", requireRingCommAuth, async (req: Request, res: Response) => {
  try {
    const objectPath = String(req.body?.objectPath || "").trim();
    if (!objectPath) {
      res.status(400).json({ error: "objectPath required" });
      return;
    }
    const bucket = await resolveActiveStorageBucket();
    if (!bucket) {
      res.status(503).json({ error: "Storage bucket unavailable" });
      return;
    }
    const file = bucket.file(objectPath);
    await file.makePublic().catch(() => {});
    await file.setMetadata({
      cacheControl: "public, max-age=31536000",
    }).catch(() => {});
    const encodedPath = objectPath.split("/").map((seg) => encodeURIComponent(seg)).join("/");
    const permanentUrl = `https://storage.googleapis.com/${bucket.name}/${encodedPath}`;
    res.json({ success: true, publicUrl: permanentUrl });
  } catch (err: any) {
    console.error("[MEDIA FINALIZE ERROR]", err);
    res.status(500).json({ error: "Failed finalizing cloud object metadata", message: err?.message });
  }
});


router.patch("/messages/:id/read", requireRingCommAuth, async (req: Request, res: Response) => {
  try {
    const db = getFirestore();
    const msgId = String(req.params.id || "").trim();
    if (!msgId) {
      res.status(400).json({ error: "Message ID required" });
      return;
    }
    await db.collection("ecosystem_messages").doc(msgId).set({ isRead: true }, { merge: true });
    res.json({ success: true, id: msgId });
  } catch (err: any) {
    res.status(500).json({ error: "Failed marking message read", message: err?.message });
  }
});


const GAME_MIME_MAP: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".wasm": "application/wasm",
  ".json": "application/json; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".mp3": "audio/mpeg",
  ".ogg": "audio/ogg",
  ".wav": "audio/wav",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".pck": "application/octet-stream",
  ".data": "application/octet-stream",
  ".mem": "application/octet-stream",
  ".unityweb": "application/octet-stream",
};

/**
 * POST /api/media/extract-kreation-zip
 * Unpacks an uploaded HTML5 / WebGL2 / Godot / Unity Web .zip archive inside Cloud Storage
 * into games/<gameId>/... with proper application/wasm & text/html headers and returns playableBuildUrl!
 */
router.post("/media/extract-kreation-zip", requireRingCommAuth, async (req: Request, res: Response) => {
  try {
    const zipUrl = String(req.body?.zipUrl || "").trim();
    const gameId = String(req.body?.gameId || "KR-" + Date.now().toString().slice(-6)).replace(/[^a-zA-Z0-9_-]/g, "");
    if (!zipUrl) {
      res.status(400).json({ error: "zipUrl is required" });
      return;
    }
    const bucket = await resolveActiveStorageBucket();
    if (!bucket) {
      res.status(503).json({ error: "Cloud Storage bucket unavailable" });
      return;
    }

    const gcsPrefix = `https://storage.googleapis.com/${bucket.name}/`;
    let zipBuffer: Buffer;
    if (zipUrl.startsWith(gcsPrefix)) {
      const objectPath = decodeURIComponent(zipUrl.slice(gcsPrefix.length).split("?")[0]);
      const [downloaded] = await bucket.file(objectPath).download();
      zipBuffer = downloaded;
    } else {
      let parsedZipUrl: URL;
      try {
        parsedZipUrl = new URL(zipUrl);
      } catch {
        res.status(400).json({ error: "Invalid zipUrl format" });
        return;
      }
      const allowedZipHosts = ["storage.googleapis.com", "firebasestorage.googleapis.com", "innova-master-brain-api.onrender.com"];
      if (parsedZipUrl.protocol !== "https:" || !allowedZipHosts.includes(parsedZipUrl.hostname.toLowerCase())) {
        res.status(400).json({ error: "zipUrl must originate from Innova Cloud Storage HTTPS CDN" });
        return;
      }
      const resp = await fetch(zipUrl);
      if (!resp.ok) throw new Error(`Failed fetching zip archive (${resp.status})`);
      zipBuffer = Buffer.from(await resp.arrayBuffer());
    }

    if (zipBuffer.length > 150 * 1024 * 1024) {
      res.status(413).json({ error: "ZIP archive exceeds 150 MB safety limit" });
      return;
    }
    const zip = new AdmZip(zipBuffer);
    const entries = zip.getEntries().filter((e) => !e.isDirectory && !e.entryName.includes("__MACOSX") && !e.entryName.startsWith("."));
    if (entries.length === 0) {
      res.status(400).json({ error: "ZIP archive is empty" });
      return;
    }
    if (entries.length > 1500) {
      res.status(400).json({ error: "ZIP archive exceeds maximum 1,500 file count limit" });
      return;
    }
    const SAFE_WEBGL_EXTS = new Set([
      ".html", ".htm", ".js", ".mjs", ".css", ".wasm", ".data", ".br", ".gz", ".unityweb", ".pck",
      ".json", ".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg", ".ico", ".bmp",
      ".mp3", ".ogg", ".wav", ".m4a", ".mp4", ".webm", ".glb", ".gltf", ".bin",
      ".woff", ".woff2", ".ttf", ".otf", ".txt", ".xml", ".atlas", ".fnt", ".ktx2", ".dds"
    ]);
    let totalUncompressed = 0;
    for (const ent of entries) {
      const uSize = ent.header?.size || 0;
      const cSize = Math.max(1, ent.header?.compressedSize || 1);
      totalUncompressed += uSize;
      if (totalUncompressed > 350 * 1024 * 1024 || (uSize > 10 * 1024 * 1024 && uSize / cSize > 120)) {
        res.status(400).json({ error: "ZIP archive failed decompression bomb safety check" });
        return;
      }
      const lowerName = ent.entryName.toLowerCase();
      if (lowerName.includes("..") || lowerName.includes("\\") || lowerName.startsWith("/") || lowerName.includes("\0")) {
        res.status(400).json({ error: "Unsafe path traversal detected inside ZIP archive" });
        return;
      }
      const dotIdx = lowerName.lastIndexOf(".");
      const extCheck = dotIdx >= 0 ? lowerName.slice(dotIdx) : "";
      if (extCheck && !SAFE_WEBGL_EXTS.has(extCheck)) {
        res.status(400).json({ error: `Disallowed file type inside WebGL2 build: ${extCheck}` });
        return;
      }
    }

    // Strip single top-level wrapper folder if present so index.html sits cleanly at root
    const firstSegs = new Set(entries.map((e) => e.entryName.split("/")[0]));
    const hasCommonRoot = firstSegs.size === 1 && entries.every((e) => e.entryName.includes("/"));
    const rootPrefix = hasCommonRoot ? [...firstSegs][0] + "/" : "";

    let indexRelPath = "";
    for (const entry of entries) {
      const cleanRel = (rootPrefix && entry.entryName.startsWith(rootPrefix)
        ? entry.entryName.slice(rootPrefix.length)
        : entry.entryName
      ).replace(/^\/+/, "");
      if (!cleanRel || cleanRel.includes("..")) continue;

      const ext = ("." + (cleanRel.split(".").pop() || "")).toLowerCase();
      const contentType = GAME_MIME_MAP[ext] || "application/octet-stream";
      const destPath = `games/${gameId}/${cleanRel}`;
      const destFile = bucket.file(destPath);

      await destFile.save(entry.getData(), {
        resumable: false,
        contentType,
        metadata: { cacheControl: "public, max-age=31536000" },
      });
      await destFile.makePublic().catch(() => {});

      if (cleanRel.toLowerCase() === "index.html" || (!indexRelPath && cleanRel.toLowerCase().endsWith(".html"))) {
        indexRelPath = cleanRel;
      }
    }

    if (!indexRelPath) {
      res.status(400).json({ error: "No index.html found inside WebGL/HTML5 ZIP package" });
      return;
    }

    const encodedGamePath = `games/${gameId}/${indexRelPath}`.split("/").map(encodeURIComponent).join("/");
    const playableBuildUrl = `https://storage.googleapis.com/${bucket.name}/${encodedGamePath}`;
    res.json({ success: true, gameId, playableBuildUrl, extractedFiles: entries.length });
  } catch (err: any) {
    console.error("[KREATION ZIP EXTRACT ERROR]", err);
    res.status(500).json({ error: "Failed extracting Kreation WebGL ZIP", message: err?.message });
  }
});

export default router;
