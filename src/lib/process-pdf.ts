// Downloads an uploaded PDF from S3, chunks it, embeds the chunks into Postgres
// Called by the queue worker (src/lib/jobs), which tracks status and retries.
import "server-only";
import { PermanentJobError } from "./jobs/errors";
import { downloadFromS3 } from "./s3-server";
import { chunkPdf } from "./pdf-text";
import { createHash } from "crypto";
import { and, desc, eq, ne } from "drizzle-orm";
import { db } from "./db";
import { chats } from "./db/schema";
import { copyChunks, storeChunks } from "./vector-store";

// Bump when chunking or the embedding model changes, so older chunks aren't reused.
export const CHUNKS_VERSION = "v1";

export function contentHash(file: Buffer) {
    return createHash("sha256").update(CHUNKS_VERSION).update(file).digest("hex");
}

export async function processPdf(chatId: number, fileKey: string, userId?: string) {
    const file = await downloadFromS3(fileKey);
    const hash = contentHash(file);
    await db.update(chats).set({ contentHash: hash }).where(eq(chats.id, chatId));

    // The same PDF was processed before (often a re-upload, or the demo's sample
    // file): copy its chunks and embeddings instead of paying to embed it again.
    const [twin] = await db.select({ id: chats.id }).from(chats)
        .where(and(eq(chats.contentHash, hash), eq(chats.status, "ready"), ne(chats.id, chatId)))
        .orderBy(desc(chats.id)).limit(1);
    if (twin) {
        const copied = await copyChunks(twin.id, chatId);
        if (copied > 0) return { chunks: copied, reused: true };
    }

    let chunks;
    try {
        chunks = await chunkPdf(file);
    } catch (err) {
        // pdf-parse throws on files that aren't valid PDFs; a retry won't change that
        console.error(`[process-pdf] could not read ${fileKey}:`, err);
        throw new PermanentJobError("This file couldn't be read as a PDF. It may be damaged or password-protected.");
    }
    if (!chunks.length) {
        throw new PermanentJobError("No text found in this PDF. Scanned PDFs (images of pages) aren't supported yet.");
    }
    // re-running is safe: storeChunks replaces any chunks from a previous attempt
    await storeChunks(chatId, chunks, userId ? { userId, chatId } : undefined);
    return { chunks: chunks.length, reused: false };
}
