import { beforeEach, describe, expect, it, vi } from "vitest";
import { getPool } from "@/lib/db";
import { createChat, createUser, hasDatabase, resetDatabase } from "../support/db";
import { samplePdf } from "../support/make-pdf";

// S3 returns the same sample PDF for every key; embeddings are counted, not computed
const PDF = samplePdf();
const embedCalls: number[] = [];
vi.mock("@/lib/s3-server", () => ({ downloadFromS3: async () => PDF }));
vi.mock("@/lib/openai", () => ({
    embedTexts: async (texts: string[]) => {
        embedCalls.push(texts.length);
        return texts.map((_, i) => { const v = new Array(1536).fill(0); v[i % 1536] = 1; return v; });
    },
}));

const { processPdf } = await import("@/lib/process-pdf");

async function chunkCount(chatId: number) {
    const { rows } = await getPool().query("SELECT count(*)::int AS n FROM document_chunks WHERE chat_id = $1", [chatId]);
    return rows[0].n as number;
}

describe.skipIf(!hasDatabase)("reusing chunks for identical PDFs", () => {
    beforeEach(async () => {
        await resetDatabase();
        embedCalls.length = 0;
    });

    it("copies chunks from a ready chat with the same file instead of embedding again", async () => {
        const user = await createUser();
        const first = await createChat(user.id, "uploads/a/first.pdf");
        const r1 = await processPdf(first, "uploads/a/first.pdf", user.id);
        expect(r1.reused).toBe(false);
        expect(embedCalls.length).toBeGreaterThan(0);
        await getPool().query("UPDATE chats SET status = 'ready' WHERE id = $1", [first]);

        const other = await createUser();
        const second = await createChat(other.id, "uploads/b/second.pdf");
        const callsBefore = embedCalls.length;
        const r2 = await processPdf(second, "uploads/b/second.pdf", other.id);
        expect(r2).toEqual({ chunks: r1.chunks, reused: true });
        expect(embedCalls.length).toBe(callsBefore); // no OpenAI calls
        expect(await chunkCount(second)).toBe(await chunkCount(first));
    });

    it("embeds normally when the matching chat isn't ready yet", async () => {
        const user = await createUser();
        const first = await createChat(user.id, "uploads/a/first.pdf");
        await processPdf(first, "uploads/a/first.pdf", user.id); // still 'pending'
        const second = await createChat(user.id, "uploads/a/second.pdf");
        expect((await processPdf(second, "uploads/a/second.pdf", user.id)).reused).toBe(false);
    });
});
