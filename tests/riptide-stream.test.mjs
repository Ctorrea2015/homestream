import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { realBytesStream, openUpstream, pipeUpstream } from "../custom-engine/streamBytes.js";

test("openUpstream times out only on headers, not on a long-lived Range body", async () => {
  const srv = http.createServer((req, res) => {
    res.writeHead(206, { "Content-Range": "bytes 0-9/10", "Content-Length": "10" });
    let n = 0;
    const timer = setInterval(() => {
      if (n++ >= 10) return clearInterval(timer);
      res.write("A");
    }, 150);
    req.on("close", () => clearInterval(timer));
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const port = srv.address().port;
  try {
    // Header budget 400ms, body takes ~1.5s: the old AbortSignal.timeout()
    // killed the body at 400ms (30s in production).
    const upstream = await openUpstream(`http://127.0.0.1:${port}/stream`, { headers: { Range: "bytes=0-" } }, 400);
    assert.equal(upstream.status, 206);
    let total = 0;
    for await (const chunk of upstream.body) total += chunk.length;
    assert.equal(total, 10);
  } finally {
    srv.closeAllConnections();
    await new Promise((r) => srv.close(r));
  }
});

test("realBytesStream waits for a sparse hole to fill before forwarding it", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "riptide-stream-"));
  const file = path.join(dir, "sparse.bin");
  const chunk = 4096;
  const c0 = Buffer.alloc(chunk, 0x41);
  const c1 = Buffer.alloc(chunk, 0x42);
  const c2 = Buffer.alloc(chunk, 0x43);
  const fh = await fs.open(file, "w");
  await fh.truncate(chunk * 3);
  await fh.write(c0, 0, chunk, 0);
  await fh.write(c2, 0, chunk, chunk * 2);
  try {
    const started = Date.now();
    const stream = await realBytesStream(file, 0, chunk * 3 - 1, { chunkSize: chunk, waitMs: 3000, pollMs: 30 });
    const it = stream[Symbol.asyncIterator]();
    const first = await it.next();
    assert.equal(first.done, false);
    assert.deepEqual(first.value, c0);

    // Middle chunk is still an unwritten hole. Fill it after a short delay;
    // the reader must re-read disk and emit real bytes, never zeros.
    setTimeout(() => fh.write(c1, 0, chunk, chunk), 150);
    const rest = [];
    for await (const buf of { [Symbol.asyncIterator]: () => it }) rest.push(buf);
    assert.ok(Date.now() - started >= 140, "should have waited for the sparse hole");
    assert.deepEqual(Buffer.concat(rest), Buffer.concat([c1, c2]));
  } finally {
    await fh.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("pipeUpstream proxies status, headers and body end-to-end", async () => {
  let upPort;
  const upstreamSrv = http.createServer((req, res) => {
    res.writeHead(206, { "Content-Type": "video/mp4", "Content-Range": "bytes 0-3/4" });
    res.end("DATA");
  });
  const proxySrv = http.createServer(async (req, res) => {
    const upstream = await openUpstream(`http://127.0.0.1:${upPort}/`, req, 1000);
    const headers = {};
    for (const h of ["Content-Type", "Content-Range", "Content-Length"]) {
      const v = upstream.headers.get(h);
      if (v) headers[h] = v;
    }
    res.writeHead(upstream.status, headers);
    pipeUpstream(res, upstream);
  });
  await new Promise((r) => upstreamSrv.listen(0, "127.0.0.1", r));
  upPort = upstreamSrv.address().port;
  await new Promise((r) => proxySrv.listen(0, "127.0.0.1", r));
  try {
    const r = await fetch(`http://127.0.0.1:${proxySrv.address().port}/`, { headers: { Range: "bytes=0-3" } });
    assert.equal(r.status, 206);
    assert.equal(r.headers.get("content-range"), "bytes 0-3/4");
    assert.equal(await r.text(), "DATA");
  } finally {
    proxySrv.closeAllConnections();
    upstreamSrv.closeAllConnections();
    await new Promise((r) => proxySrv.close(r));
    await new Promise((r) => upstreamSrv.close(r));
  }
});
