// ESPARGOS Web Tunnel: owner page logic.
// Holds the WebSerial link, drives the UART protocol client, registers the Service Worker
// that serves the device UI at /tunnel/device/, answers the SW's tunnelled requests, and
// bridges the device's CSI WebSocket over the same serial link via an injected page shim.

import { EspargosUartClient } from "./uart-client.js";
import { WebSerialTransport } from "./transport-webserial.js";

const DEVICE_URL = "/tunnel/device/";
const SW_URL = "/tunnel/sw.js";
const FRAME_MIN_HEIGHT = 400; // px, floor so the device UI stays usable on short windows

const $ = (id) => document.getElementById(id);
const td = new TextDecoder();
const te = new TextEncoder();

let transport = null;
let client = null;
let swKeepWarmTimer = null;

function setStatus(msg, kind = "info") {
  const el = $("tunnel-status");
  if (el) {
    el.textContent = msg;
    el.dataset.kind = kind;
  }
}

async function helloProbe(c, timeoutMs = 1500) {
  try {
    await c.hello({ timeout: timeoutMs });
    return true;
  } catch (e) {
    return false;
  }
}

// ---- CSI bridge exposed to the device iframe (same-origin) ----
function makeTunnelApi() {
  const uart = client;
  return {
    async loadDevicePage() {
      // A navigation can reach the static fallback while the serial link is
      // still healthy. Restore its document over that link, without reconnecting.
      await setupServiceWorker(); // reclaim the fallback before it requests assets
      const resp = await uart.request("GET", "");
      if (resp.status !== 200 || !/text\/html/i.test(resp.contentType)) {
        throw new Error(`Device page returned HTTP ${resp.status}`);
      }
      return td.decode(injectDeviceShim(resp.body));
    },
    subscribeCsi(cb, takeover) {
      const wrapper = (payload) => {
        try {
          cb(payload); // pass the Uint8Array; the iframe shim copies it into its own realm
        } catch (e) {}
      };
      uart.csiCallbacks.push(wrapper);
      if (takeover || uart.csiCallbacks.length === 1) uart.enableCsi();
      return () => {
        const i = uart.csiCallbacks.indexOf(wrapper);
        if (i < 0) return;
        uart.csiCallbacks.splice(i, 1);
        if (!uart.csiCallbacks.length && uart === client) uart.disableCsi();
      };
    },
  };
}

// ---- Service Worker wiring ----
async function setupServiceWorker() {
  await navigator.serviceWorker.register(SW_URL); // scope defaults to /tunnel/
  const ready = await navigator.serviceWorker.ready;
  navigator.serviceWorker.addEventListener("message", onSwMessage);
  const id = await new Promise((res) => {
    const onMsg = (ev) => {
      if (ev.data && ev.data.type === "owner-registered") {
        navigator.serviceWorker.removeEventListener("message", onMsg);
        res(ev.data.id);
      }
    };
    navigator.serviceWorker.addEventListener("message", onMsg);
    ready.active.postMessage({ type: "register-owner" });
  });
  if (!id) throw new Error("The USB tunnel has been updated. Reload this page and connect again.");
  if (client) startSwKeepWarm(ready);
  return id;
}

// Reduce worker startup latency while connected. Correct routing also works
// after worker termination: the worker discovers its owner again on demand.
function startSwKeepWarm(reg) {
  stopSwKeepWarm();
  swKeepWarmTimer = setInterval(() => {
    try {
      reg.active?.postMessage({ type: "keepalive" });
    } catch (e) {}
  }, 20000);
}

function stopSwKeepWarm() {
  if (swKeepWarmTimer) {
    clearInterval(swKeepWarmTimer);
    swKeepWarmTimer = null;
  }
}

async function onSwMessage(ev) {
  const d = ev.data || {};
  if (d.type !== "tunnel-request") return;
  const port = ev.ports && ev.ports[0];
  if (!port) return;
  try {
    if (!client) throw new Error("USB connection closed");
    const requestBody = d.body instanceof Uint8Array ? d.body : d.body && new Uint8Array(d.body);
    const resp = await client.request(d.method, d.path, requestBody);
    let body = resp.body;
    if ((d.path === "" || d.path === "/") && /text\/html/i.test(resp.contentType)) body = injectDeviceShim(body);
    port.postMessage({ ok: true, status: resp.status, contentType: resp.contentType, body }, [body.buffer]);
  } catch (e) {
    port.postMessage({ ok: false, error: String((e && e.message) || e) });
  }
}

// Inject a shim into the device index: (1) answer the endpoints the reference UART router
// handles itself: get_transport -> "uart" (so the device UI shows its built-in "updates not
// available over UART" warning and hides the update controls), plus 501 on the firmware-flash
// endpoints, and (2) bridge the device's CSI WebSocket over the serial tunnel.
function injectDeviceShim(bodyBytes) {
  let html = td.decode(bodyBytes);
  if (html.includes("__espargosShim")) return bodyBytes;
  if (!html.includes("<head>")) return bodyBytes;
  return te.encode(html.replace("<head>", "<head>\n" + DEVICE_SHIM));
}

const DEVICE_SHIM = `<script>/*__espargosShim*/(function () {
  var BLOCKED = ["api/v6/updates/controller", "api/v6/updates/sensors/application", "api/v6/updates/partition",
    "api/v6/updates/start", "api/v6/updates/sensors/flash", "update_firmware", "update_sensor_application", "upload_partition", "trigger_webupdate", "flash_sensor_firmware"];
  function devicePath(u) {
    var p = u.pathname;
    var marker = "/tunnel/device/";
    var i = p.indexOf(marker);
    if (i >= 0) return p.slice(i + marker.length);
    return p.charAt(0) === "/" ? p.slice(1) : p;
  }
  // Mirror espargos-uart-router.py: answer get_transport locally (so the UI knows it is on UART
  // and disables firmware updates) and refuse the firmware-flash endpoints.
  var realFetch = window.fetch ? window.fetch.bind(window) : null;
  if (realFetch) {
    window.fetch = function (input, init) {
      try {
        var url = (typeof input === "string") ? input : (input && input.url) || String(input);
        var u = new URL(url, document.baseURI);
        if (u.origin === location.origin) {
          var path = devicePath(u);
          var method = ((init && init.method) || (input && input.method) || "GET").toUpperCase();
          if (method === "GET" && (path === "get_transport" || path === "api/v6/device/transport")) {
            return Promise.resolve(new Response('{"transport":"uart"}', { status: 200, headers: { "Content-Type": "application/json" } }));
          }
          if (method === "POST" && BLOCKED.indexOf(path) >= 0) {
            return Promise.resolve(new Response("Firmware updates are not available over the USB tunnel.", { status: 501, headers: { "Content-Type": "text/plain" } }));
          }
          if (u.pathname.startsWith("/api/v6/")) {
            u.pathname = "/tunnel/device" + u.pathname;
            input = input instanceof Request ? new Request(u, input) : u;
          }
        }
      } catch (e) {}
      return realFetch(input, init);
    };
  }
  var Real = window.WebSocket;
  function TunnelCsiSocket(passive) {
    var self = this;
    this.binaryType = "arraybuffer";
    this.readyState = 0;
    this._l = { message: [], open: [], close: [], error: [] };
    setTimeout(async function () {
      if (self.readyState === 3) return;
      self.readyState = 1;
      self._emit("open", {});
      if (passive) {
        try {
          var response = await window.fetch("api/v6/stream/status", {cache: "no-store"});
          var status = await response.json();
          if (self.readyState === 3) return;
          if (status.transport !== "none" && status.transport !== "uart") {
            self._emit("message", {data: JSON.stringify({type: "stream_busy"})});
            self.close();
            return;
          }
        } catch (e) {
          if (self.readyState !== 3) { self._emit("error", {}); self.close(); }
          return;
        }
      }
      if (self.readyState !== 3) {
        self._unsub = window.parent.__espargosTunnel.subscribeCsi(function (payload) {
          self._emit("message", {data: new Uint8Array(payload).buffer});
        }, !passive);
      }
    }, 0);
  }
  TunnelCsiSocket.prototype.addEventListener = function (t, cb) { (this._l[t] || (this._l[t] = [])).push(cb); };
  TunnelCsiSocket.prototype.removeEventListener = function (t, cb) {
    var a = this._l[t] || [], i = a.indexOf(cb); if (i >= 0) a.splice(i, 1);
  };
  TunnelCsiSocket.prototype._emit = function (t, ev) {
    ev.type = t;
    (this._l[t] || []).forEach(function (cb) { try { cb(ev); } catch (e) {} });
    var on = this["on" + t]; if (typeof on === "function") { try { on.call(this, ev); } catch (e) {} }
  };
  TunnelCsiSocket.prototype.send = function () {};
  TunnelCsiSocket.prototype.close = function () {
    if (this.readyState === 3) return;
    this.readyState = 3; if (this._unsub) this._unsub(); this._emit("close", { code: 1000, wasClean: true });
  };
  window.WebSocket = function (url, protocols) {
    var u = new URL(url, document.baseURI);
    if (u.host === location.host && ["csi", "stream", "api/v6/stream"].includes(devicePath(u))) {
      return new TunnelCsiSocket(u.searchParams.get("passive") === "1");
    }
    return new Real(url, protocols);
  };
  window.WebSocket.CONNECTING = 0; window.WebSocket.OPEN = 1; window.WebSocket.CLOSING = 2; window.WebSocket.CLOSED = 3;
})();<\/script>`;

// ---- connect / disconnect ----
async function connect() {
  $("tunnel-connect").disabled = true;
  const serial = new WebSerialTransport();
  transport = serial;
  try {
    setStatus("Requesting serial port…");
    await serial.requestPort();
    const uart = new EspargosUartClient((bytes) => serial.write(bytes));
    client = uart;
    window.__espargosTunnel = makeTunnelApi();

    setStatus("Opening device…");
    const lost = (error) => finishConnection(serial, error);
    const res = await serial.connect({
      onData: (bytes) => uart.feed(bytes),
      probe: (timeoutMs) => helloProbe(uart, timeoutMs),
      onError: lost,
    });
    uart.startKeepalive(1000, lost);

    setStatus("Starting tunnel…");
    const owner = await setupServiceWorker();
    if (transport !== serial) return;
    const hello = await uart.hello();
    if (transport !== serial) return;
    const via = res.chip && res.baud ? ` via ${res.chip} @ ${res.baud.toLocaleString()} baud` : "";
    setStatus(
      `Connected${hello.device ? " to " + hello.device : ""}${via}${res.activated ? " (activated UART mode)" : ""}.`,
      "ok"
    );
    showDevice(owner);
  } catch (error) {
    await finishConnection(serial, error);
  }
}

function showDevice(owner) {
  $("tunnel-connect").hidden = true;
  $("tunnel-disconnect").hidden = false;
  $("tunnel-frame-wrap").hidden = false;
  $("tunnel-frame").src = DEVICE_URL + "?owner=" + encodeURIComponent(owner);
  requestAnimationFrame(sizeDeviceFrame);
}

function resetDeviceUI() {
  delete window.__espargosTunnel;
  stopSwKeepWarm();
  setFullPage(false);
  $("tunnel-frame").src = "about:blank";
  $("tunnel-frame").style.height = "";
  $("tunnel-frame-wrap").hidden = true;
  $("tunnel-disconnect").hidden = true;
  $("tunnel-connect").hidden = false;
  $("tunnel-connect").disabled = false;
}

async function finishConnection(serial, error) {
  if (!serial || serial !== transport) return;
  const uart = client;
  transport = null;
  client = null;
  $("tunnel-disconnect").disabled = true;
  uart?.close(error);
  if (!error) {
    try { await uart?.leaveTransport(); } catch {}
  }
  try { await serial.disconnect(); } catch {}
  resetDeviceUI();
  $("tunnel-disconnect").disabled = false;
  if (error) {
    console.error("ESPARGOS USB tunnel:", error);
    setStatus(`USB connection closed: ${error.message || error}. Click Connect to reconnect.`, "error");
  } else {
    setStatus("Disconnected.");
  }
}

// ---- full-page (maximize within the page) toggle ----
function setFullPage(on) {
  const wrap = $("tunnel-frame-wrap");
  if (!wrap || wrap.hidden) return;
  wrap.classList.toggle("tunnel-fullpage", on);
  document.body.classList.toggle("tunnel-fullpage-active", on);
  const btn = $("tunnel-fullpage-toggle"); // icon swaps via CSS on the wrap class
  if (btn) btn.title = on ? "Exit full page (Esc)" : "Full page";
  if (on) $("tunnel-frame").style.height = ""; // let the full-page CSS (100vh) take over
  else requestAnimationFrame(sizeDeviceFrame); // restore the fitted height
}

function toggleFullPage() {
  setFullPage(!$("tunnel-frame-wrap")?.classList.contains("tunnel-fullpage"));
}

// Size the device iframe to fill the space between its top and the footer, so the page fits the
// viewport without scrolling (down to a reasonable minimum). Plain document flow, so making the
// footer's bottom land at the viewport bottom is exact in one pass.
function sizeDeviceFrame() {
  const wrap = $("tunnel-frame-wrap");
  const frame = $("tunnel-frame");
  if (!wrap || !frame || wrap.hidden || wrap.classList.contains("tunnel-fullpage")) return;
  const footer = document.querySelector("footer");
  const contentBottom = footer
    ? footer.getBoundingClientRect().bottom + window.scrollY
    : document.documentElement.scrollHeight;
  const target = frame.getBoundingClientRect().height + (window.innerHeight - contentBottom);
  frame.style.height = Math.max(Math.round(target), FRAME_MIN_HEIGHT) + "px";
}

let resizeRaf = null;
function onResize() {
  if (resizeRaf) cancelAnimationFrame(resizeRaf);
  resizeRaf = requestAnimationFrame(sizeDeviceFrame);
}

function init() {
  if (!WebSerialTransport.supported) {
    if ($("tunnel-unsupported")) $("tunnel-unsupported").hidden = false;
    if ($("tunnel-connect")) $("tunnel-connect").disabled = true;
    return;
  }
  $("tunnel-connect")?.addEventListener("click", connect);
  $("tunnel-disconnect")?.addEventListener("click", () => finishConnection(transport));
  $("tunnel-fullpage-toggle")?.addEventListener("click", toggleFullPage);
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") setFullPage(false); });
  window.addEventListener("resize", onResize);
}

init();
