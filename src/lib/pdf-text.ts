// Extracts per-page text from a PDF and splits it into overlapping chunks.
import "server-only";
import { Worker } from "worker_threads";
import path from "path";
import type { Chunk } from "./vector-store";

const CHUNK_SIZE = 1000;
const CHUNK_OVERLAP = 200;
// a PDF that takes longer than this to parse is almost certainly malformed or hostile
const PARSE_TIMEOUT_MS = 60_000;

export class PdfParseError extends Error {}

// The worker's code. It's plain JavaScript run with `eval`, so it doesn't depend
// on how Next bundles the server; pdf-parse is loaded from node_modules by path.
const WORKER_SOURCE = `
const { parentPort, workerData } = require("worker_threads");
const pdfParse = require(workerData.pdfParsePath);
parentPort.once("message", async (data) => {
    try {
        const pages = [];
        await pdfParse(Buffer.from(data), {
            // called once per page, in order
            pagerender: async (pageData) => {
                const content = await pageData.getTextContent();
                let lastY;
                let text = "";
                for (const item of content.items) {
                    if (lastY !== undefined && lastY !== item.transform[5]) text += "\\n";
                    text += item.str;
                    lastY = item.transform[5];
                }
                pages[pageData.pageIndex] = text;
                return text;
            },
        });
        parentPort.postMessage({ ok: true, pages: Array.from(pages, (p) => p || "") });
    } catch (err) {
        parentPort.postMessage({ ok: false, message: String((err && err.message) || err) });
    }
});
`;

// the library file, not the package root (which runs a debug script when loaded).
// Resolved from the app directory, which holds node_modules in dev and in the standalone build.
function getPdfParsePath() {
    return path.join(process.cwd(), "node_modules", "pdf-parse", "lib", "pdf-parse.js");
}

// Extracts per-page text in a worker thread, so parsing a big PDF doesn't stall
// chat requests and page loads for everyone. The worker gets its own memory cap
// and is stopped if it runs too long.
export async function extractPages(data: Buffer): Promise<string[]> {
    return new Promise<string[]>((resolve, reject) => {
        const worker = new Worker(WORKER_SOURCE, {
            eval: true,
            workerData: { pdfParsePath: getPdfParsePath() },
            resourceLimits: { maxOldGenerationSizeMb: 512 },
        });
        let settled = false;
        const finish = (fn: () => void) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            worker.terminate();
            fn();
        };
        const timer = setTimeout(() => finish(() => reject(new PdfParseError("Reading the PDF took too long."))), PARSE_TIMEOUT_MS);
        worker.once("message", (msg: { ok: true; pages: string[] } | { ok: false; message: string }) =>
            finish(() => (msg.ok ? resolve(msg.pages) : reject(new PdfParseError(msg.message)))));
        worker.once("error", (err) => finish(() => reject(new PdfParseError(err.message))));
        worker.once("exit", (code) => finish(() => reject(new PdfParseError(`PDF reader stopped (exit ${code})`))));
        worker.postMessage(new Uint8Array(data));
    });
}

// Splits text at whitespace into ~CHUNK_SIZE pieces that overlap by ~CHUNK_OVERLAP.
export function splitText(text: string): string[] {
    const clean = text.replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
    if (!clean) return [];
    const chunks: string[] = [];
    let start = 0;
    while (start < clean.length) {
        let end = Math.min(start + CHUNK_SIZE, clean.length);
        if (end < clean.length) {
            const breakAt = clean.lastIndexOf(" ", end);
            if (breakAt > start + CHUNK_SIZE / 2) end = breakAt;
        }
        chunks.push(clean.slice(start, end).trim());
        if (end >= clean.length) break;
        let next = end - CHUNK_OVERLAP;
        const space = clean.indexOf(" ", next);
        if (space !== -1 && space < end) next = space + 1;
        start = Math.max(next, start + 1);
    }
    return chunks.filter(Boolean);
}

export async function chunkPdf(data: Buffer): Promise<Chunk[]> {
    const pages = await extractPages(data);
    return pages.flatMap((text, i) => splitText(text).map((content) => ({ content, page: i + 1 })));
}
