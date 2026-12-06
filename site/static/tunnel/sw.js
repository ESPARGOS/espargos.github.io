// ESPARGOS tunnel Service Worker. Scope: /tunnel/ (this file lives at /tunnel/sw.js).
// It serves the device web UI mounted at /tunnel/device/* by forwarding each request to the
// tunnel owner page (which holds the WebSerial link) over a MessageChannel, and building a
// Response from the reply. All other /tunnel/ traffic (the host page, its scripts) passes
// through to the network untouched.
//
// The device UI uses RELATIVE URLs for its API + assets, so from a document at
// /tunnel/device/ they resolve under /tunnel/device/ and are captured here. (Absolute-path
// firmware-update endpoints and the ws:// CSI socket are intentionally not handled: updates
// are unsupported over the tunnel, and CSI is bridged by an injected shim in the page.)

const DEVICE_PREFIX = "/tunnel/device";

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

self.addEventListener("message", (e) => {
  const d = e.data || {};
  if (d.type === "register-owner") {
    // A hard reload can leave the host uncontrolled even though this worker
    // is already active. Reclaim it (and any fallback frame) on each connection,
    // not just on installation, before the host starts loading device assets.
    e.waitUntil(self.clients.claim().then(() => {
      e.source.postMessage({ type: "owner-registered", id: e.source.id });
    }));
  }
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname !== DEVICE_PREFIX && !url.pathname.startsWith(DEVICE_PREFIX + "/")) return;
  // Strip the mount prefix AND the leading slash. The device's UART RPC expects RELATIVE paths
  // (exactly like espargos-uart-router.py's "/{path:.*}" capture): "get_netconf", not
  // "/get_netconf". Static files tolerate a leading slash, but API endpoints 404 with one.
  let devicePath = url.pathname.slice(DEVICE_PREFIX.length);
  if (devicePath.startsWith("/")) devicePath = devicePath.slice(1);
  event.respondWith(tunnel(event, devicePath));
});

// The device document carries its host tab's client ID, including across worker
// restarts. A page from a closed tab must never fall back to another device.
async function getOwner(event) {
  const request = event.request;
  let pageURL = request.url;
  if (request.mode !== "navigate") {
    const frame = event.clientId && await self.clients.get(event.clientId);
    pageURL = frame?.url || request.referrer;
  }
  if (!pageURL) return null;
  const id = new URL(pageURL).searchParams.get("owner");
  return id ? self.clients.get(id) : null;
}

async function tunnel(event, devicePath) {
  const request = event.request;
  if (!["GET", "HEAD", "POST"].includes(request.method)) {
    return new Response(null, { status: 405, headers: { Allow: "GET, HEAD, POST" } });
  }
  const owner = await getOwner(event);
  if (!owner) {
    return new Response("ESPARGOS tunnel is not connected. Open the tunnel page and connect a device.", {
      status: 503,
      headers: { "Content-Type": "text/plain" },
    });
  }

  let body = null;
  if (request.method !== "GET" && request.method !== "HEAD") {
    body = new Uint8Array(await request.arrayBuffer());
  }
  const method = request.method === "HEAD" ? "GET" : request.method;
  // Firmware builds already ship gzip copies of the larger static assets.
  // Request the normal path on older images that lack a compressed copy.
  const bundle = method === "GET" && !devicePath.startsWith("api/") && /\.(js|css|wasm|svg)$/.exec(devicePath);
  if (bundle && typeof DecompressionStream !== "undefined") {
    const compressed = await rpc(owner, { method, path: devicePath + ".gz" });
    if (compressed?.ok && compressed.status === 200) {
      const types = { js: "text/javascript", css: "text/css", wasm: "application/wasm", svg: "image/svg+xml" };
      const stream = request.method === "HEAD" ? null :
        new Response(compressed.body).body.pipeThrough(new DecompressionStream("gzip"));
      return new Response(stream, { headers: { "Content-Type": types[bundle[1]] } });
    }
    if (!compressed?.ok || compressed.status !== 404) return deviceResponse(compressed, request.method);
  }
  return deviceResponse(await rpc(owner, { method, path: devicePath, body }), request.method);
}

function deviceResponse(result, method) {
  if (!result || !result.ok) {
    return new Response("ESPARGOS tunnel error: " + (result && result.error), { status: 502 });
  }
  const bytes = method !== "HEAD" && result.body?.length ? result.body : null;
  return new Response(bytes, {
    status: result.status,
    headers: { "Content-Type": result.contentType || "application/octet-stream" },
  });
}

function rpc(owner, payload) {
  // Each request gets its own MessageChannel, so the reply is matched by the channel itself.
  return new Promise((resolve) => {
    const ch = new MessageChannel();
    ch.port1.onmessage = (e) => resolve(e.data);
    const transfer = [ch.port2];
    if (payload.body) transfer.push(payload.body.buffer);
    owner.postMessage({ type: "tunnel-request", ...payload }, transfer);
  });
}
