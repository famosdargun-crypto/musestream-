// MuseStream Service Worker v2 — Exact 206 Content-Range Builder for Google Drive API v3
// Fixes Chrome rejecting 206 responses when Drive CORS hides `Content-Range` from JS.
// Uses 4 MiB bounded Range chunks -> fast startup, instant ±10s seeking, zero full download.

let currentToken = null;
const CHUNK_SIZE = 4 * 1024 * 1024; // 4 MiB per Range request

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("message", (event) => {
  const data = event.data || {};
  if (data.type === "SET_TOKEN") {
    currentToken = data.token || null;
    if (event.ports && event.ports[0]) {
      event.ports[0].postMessage({ ok: true });
    }
  }
});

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
  let end = m && m[2] ? Math.min(totalSize - 1, Number(m[2])) : Math.min(totalSize - 1, start + CHUNK_SIZE - 1);
  if (start >= totalSize || start > end) {
    event.respondWith(new Response(null, { status: 416, headers: { "Content-Range": `bytes */${totalSize}` } }));
    return;
  }

  const reqRange = `bytes=${start}-${end}`;
  const expectedLen = end - start + 1;
  const driveUrl = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media&acknowledgeAbuse=true`;

  event.respondWith(
    fetch(driveUrl, {
      method: "GET",
      headers: {
        Authorization: "Bearer " + token,
        Range: reqRange,
      },
      mode: "cors",
      credentials: "omit",
    }).then((resp) => {
      if (!resp.ok && resp.status !== 206) {
        return new Response(`Drive API HTTP ${resp.status}`, { status: resp.status });
      }
      // Explicitly construct valid 206 headers so Chrome/Samsung/Via <video> accepts & seeks cleanly
      const outHeaders = new Headers({
        "Content-Type": mime.startsWith("video/") ? mime : "video/mp4",
        "Accept-Ranges": "bytes",
        "Content-Range": `bytes ${start}-${end}/${totalSize}`,
        "Content-Length": String(expectedLen),
        "Cache-Control": "no-store",
      });
      return new Response(resp.body, {
        status: 206,
        statusText: "Partial Content",
        headers: outHeaders,
      });
    }).catch((err) => new Response("Stream proxy error: " + err, { status: 502 }))
  );
});
