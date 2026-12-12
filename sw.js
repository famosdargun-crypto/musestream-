// MuseStream Service Worker — Authorized Google Drive Byte-Range (206) Streaming Proxy
// Injects official `Authorization: Bearer <token>` + forwards `Range` headers directly to Drive API v3.
// Zero-copy streaming body (never downloads full file to memory/storage).

let currentToken = null;

self.addEventListener("install", (event) => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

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
  if (!fileId || !token) {
    event.respondWith(new Response("Missing Drive auth token", { status: 401 }));
    return;
  }

  const headers = new Headers();
  headers.set("Authorization", "Bearer " + token);
  const range = event.request.headers.get("range");
  if (range) {
    headers.set("Range", range);
  }

  const driveUrl = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media&acknowledgeAbuse=true`;

  event.respondWith(
    fetch(driveUrl, {
      method: "GET",
      headers,
      mode: "cors",
      credentials: "omit",
    }).then((resp) => {
      const outHeaders = new Headers();
      for (const h of ["content-type", "content-length", "content-range", "accept-ranges", "etag", "last-modified"]) {
        const val = resp.headers.get(h);
        if (val) outHeaders.set(h, val);
      }
      if (!outHeaders.has("accept-ranges")) {
        outHeaders.set("accept-ranges", "bytes");
      }
      return new Response(resp.body, {
        status: resp.status,
        statusText: resp.statusText,
        headers: outHeaders,
      });
    }).catch((err) => new Response("Stream proxy error: " + err, { status: 502 }))
  );
});
