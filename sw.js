// MuseStream Service Worker v3 — Zero-Stall Read-Ahead Prefetch Cache (8 MiB chunks, 32 MiB LRU)
// Keeps +10s / +30s skips instant (0 ms latency) by prefetching the next 2 chunks in background.

let currentToken = null;
const CHUNK_SIZE = 8 * 1024 * 1024; // 8 MiB (~40-60s of HD video per chunk)
const MAX_CACHE_CHUNKS = 5;         // 40 MiB max RAM footprint (LRU eviction)
let PREFETCH_AHEAD = 2;             // Configurable: 3=Turbo(24MiB), 2=Balanced(16MiB), 0=Hemat

// Map<cacheKey, { buf: ArrayBuffer, ts: number }>
const chunkCache = new Map();
// Map<cacheKey, Promise<ArrayBuffer|null>>
const inflight = new Map();

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("message", (event) => {
  const data = event.data || {};
  if (data.type === "SET_TOKEN") {
    currentToken = data.token || null;
    if (event.ports && event.ports[0]) {
      event.ports[0].postMessage({ ok: true });
    }
  } else if (data.type === "SET_PREFETCH") {
    PREFETCH_AHEAD = Math.max(0, Math.min(3, Number(data.prefetch ?? 2)));
  }
});

function evictLRU() {
  while (chunkCache.size > MAX_CACHE_CHUNKS) {
    let oldestKey = null;
    let oldestTs = Infinity;
    for (const [k, v] of chunkCache.entries()) {
      if (v.ts < oldestTs) {
        oldestTs = v.ts;
        oldestKey = k;
      }
    }
    if (oldestKey !== null) chunkCache.delete(oldestKey);
    else break;
  }
}

async function fetchAlignedChunk(fileId, token, chunkIdx, totalSize) {
  const start = chunkIdx * CHUNK_SIZE;
  if (start >= totalSize) return null;
  const end = Math.min(totalSize - 1, start + CHUNK_SIZE - 1);
  const key = `${fileId}:${chunkIdx}`;

  const hit = chunkCache.get(key);
  if (hit) {
    hit.ts = Date.now();
    return hit.buf;
  }
  if (inflight.has(key)) {
    return inflight.get(key);
  }

  const driveUrl = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media&acknowledgeAbuse=true`;
  const p = fetch(driveUrl, {
    method: "GET",
    headers: {
      Authorization: "Bearer " + token,
      Range: `bytes=${start}-${end}`,
    },
    mode: "cors",
    credentials: "omit",
  })
    .then(async (resp) => {
      if (!resp.ok && resp.status !== 206) throw new Error("HTTP " + resp.status);
      const buf = await resp.arrayBuffer();
      chunkCache.set(key, { buf, ts: Date.now() });
      evictLRU();
      return buf;
    })
    .finally(() => inflight.delete(key));

  inflight.set(key, p);
  return p;
}

function triggerPrefetch(fileId, token, currentChunkIdx, totalSize) {
  for (let i = 1; i <= PREFETCH_AHEAD; i++) {
    const nextIdx = currentChunkIdx + i;
    if (nextIdx * CHUNK_SIZE < totalSize) {
      fetchAlignedChunk(fileId, token, nextIdx, totalSize).catch(() => {});
    }
  }
}

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  const marker = "/gdrive-stream/";
  const idx = url.pathname.indexOf(marker);
  if (idx === -1) return;

  const fileId = decodeURIComponent(url.pathname.slice(idx + marker.length));
  const token = currentToken || url.searchParams.get("t");
  const totalSize = Number(url.searchParams.get("size") || "0");
  const mime = url.searchParams.get("mime") || "video/mp4";

  if (!fileId || !token || totalSize <= 0) {
    event.respondWith(new Response("Missing Drive auth token or file size", { status: 400 }));
    return;
  }

  const rangeHdr = event.request.headers.get("range") || "bytes=0-";
  const m = /^bytes=(\d+)-(\d*)$/i.exec(rangeHdr.trim());
  const start = m ? Number(m[1]) : 0;
  if (start >= totalSize) {
    event.respondWith(new Response(null, { status: 416, headers: { "Content-Range": `bytes */${totalSize}` } }));
    return;
  }

  const chunkIdx = Math.floor(start / CHUNK_SIZE);
  const chunkStart = chunkIdx * CHUNK_SIZE;
  const chunkEnd = Math.min(totalSize - 1, chunkStart + CHUNK_SIZE - 1);
  const reqEnd = m && m[2] ? Math.min(chunkEnd, Number(m[2])) : chunkEnd;

  event.respondWith(
    (async () => {
      try {
        const buf = await fetchAlignedChunk(fileId, token, chunkIdx, totalSize);
        // Kick off background read-ahead prefetch for next 16 MiB immediately!
        triggerPrefetch(fileId, token, chunkIdx, totalSize);

        const sliceStart = start - chunkStart;
        const sliceEnd = reqEnd - chunkStart + 1;
        const body = buf.slice(sliceStart, sliceEnd);

        return new Response(body, {
          status: 206,
          statusText: "Partial Content",
          headers: {
            "Content-Type": mime.startsWith("video/") ? mime : "video/mp4",
            "Accept-Ranges": "bytes",
            "Content-Range": `bytes ${start}-${reqEnd}/${totalSize}`,
            "Content-Length": String(body.byteLength),
            "Cache-Control": "no-store",
          },
        });
      } catch (err) {
        return new Response("Stream prefetch error: " + err, { status: 502 });
      }
    })()
  );
});
