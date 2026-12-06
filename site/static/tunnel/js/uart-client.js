// ESPARGOS UART client. JS port of pyespargos/espargos/uart.py UARTClient.
// Transport-agnostic: constructed with a `send(Uint8Array)` sink; call feed(bytes) with whatever
// the byte transport delivers. Multiplexes RPC requests/responses by request id and dispatches
// CSI/log frames to registered callbacks.

import {
  FRAME,
  STREAM_ID,
  FrameDecoder,
  buildFrame,
  packRpcRequest,
  unpackRpcResponse,
  unpackHello,
  packStreamCtrl,
} from "./protocol.js";

export class EspargosUartClient {
  constructor(send, { timeout = 5000 } = {}) {
    this._send = send; // (Uint8Array) => void
    this.timeout = timeout;
    this._decoder = new FrameDecoder();
    this._rpcReady = Promise.resolve();
    this._lastRead = 0;
    this._pending = new Map(); // reqId -> { resolve, reject, expectType, timer }
    this._reqId = 1;
    this._closed = null;
    this._quietTicks = 0;
    this.csiCallbacks = [];
    this.logCallbacks = [];
    this._keepaliveTimer = null;
  }

  // Ingest raw bytes from the transport.
  feed(chunk) {
    if (this._closed) return;
    if (chunk.length) {
      this._quietTicks = 0;
      this._lastRead = performance.now();
    }
    for (const frame of this._decoder.push(chunk)) this._handleFrame(frame);
  }

  _allocId() {
    const id = this._reqId;
    this._reqId = this._reqId === 0xffff ? 1 : this._reqId + 1;
    return id;
  }

  _request(frameType, payload, expectType, timeout = this.timeout) {
    if (this._closed) return Promise.reject(this._closed);
    const reqId = this._allocId();
    return new Promise((resolve, reject) => {
      const pending = { resolve, reject, expectType, timer: null };
      const expire = () => {
        // A web asset can take longer than the ordinary reply timeout.
        // Only bytes from this request's own response extend its deadline.
        const remaining = this._lastRead + timeout - performance.now();
        if (this._decoder.partialReplyId === reqId && remaining > 0) {
          pending.timer = setTimeout(expire, remaining);
          return;
        }
        this._pending.delete(reqId);
        reject(new Error(`UART request ${reqId} timed out`));
      };
      pending.timer = setTimeout(expire, timeout);
      this._pending.set(reqId, pending);
      this._send(buildFrame(frameType, reqId, payload));
    });
  }

  async hello({ timeout = this.timeout } = {}) {
    return unpackHello(await this._request(FRAME.HELLO_REQ, new Uint8Array(0), FRAME.HELLO_RESP, timeout));
  }

  // Mirrors UARTRouter.handle_http: method + path + body -> {status, contentType, body}
  async request(method, path, body) {
    // The controller finishes sending one reply before reading the next RPC.
    // Start the timeout when the request actually gets its turn on the wire.
    const reply = this._rpcReady.then(() =>
      this._request(FRAME.RPC_REQ, packRpcRequest(method, path, body), FRAME.RPC_RESP)
    );
    this._rpcReady = reply.then(() => {}, () => {});
    return unpackRpcResponse(await reply);
  }

  enableCsi() {
    this._send(buildFrame(FRAME.STREAM_CTRL, 0, packStreamCtrl(STREAM_ID.CSI, true)));
  }

  disableCsi() {
    this._send(buildFrame(FRAME.STREAM_CTRL, 0, packStreamCtrl(STREAM_ID.CSI, false)));
  }

  leaveTransport() {
    this.stopKeepalive();
    return this._send(buildFrame(FRAME.STREAM_CTRL, 0, packStreamCtrl(STREAM_ID.TRANSPORT, false)));
  }

  startKeepalive(intervalMs = 1000, onLost) {
    this.stopKeepalive();
    this._quietTicks = 0;
    this._keepaliveTimer = setInterval(() => {
      // The USB adapter stays open across controller reboots. HELLO keeps the
      // transport active and elicits a reply even when there is no sensor data.
      if (this._quietTicks++ * intervalMs >= this.timeout) {
        const error = new Error("The controller stopped responding over USB");
        this.close(error);
        onLost?.(error);
        return;
      }
      this._send(buildFrame(FRAME.HELLO_REQ, 0, new Uint8Array()));
    }, intervalMs);
  }

  close(error = new Error("USB connection closed")) {
    this.stopKeepalive();
    this._closed = error;
    for (const request of this._pending.values()) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    this._pending.clear();
  }

  stopKeepalive() {
    if (this._keepaliveTimer) {
      clearInterval(this._keepaliveTimer);
      this._keepaliveTimer = null;
    }
  }

  _handleFrame({ frameType, requestId, payload }) {
    if (frameType === FRAME.HELLO_RESP || frameType === FRAME.RPC_RESP) {
      const p = this._pending.get(requestId);
      if (!p) return;
      this._pending.delete(requestId);
      clearTimeout(p.timer);
      if (frameType !== p.expectType) {
        p.reject(new Error(`Unexpected response type 0x${frameType.toString(16)} for request ${requestId}`));
        return;
      }
      p.resolve(payload);
      return;
    }
    if (frameType === FRAME.CSI_DATA) {
      for (const cb of this.csiCallbacks) cb(payload);
      return;
    }
    if (frameType === FRAME.LOG) {
      const text = new TextDecoder().decode(payload);
      for (const cb of this.logCallbacks) cb(text);
    }
  }
}
