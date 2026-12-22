import { describe, it, expect, beforeEach, afterEach } from "vitest";
import http from "http";
import { WebSocketServer, type WebSocket } from "ws";
import { startServer, stopServer } from "./server.js";
import { closeClient, connectWorker, makeQueue } from "./ws.js";

let server: http.Server;
let wss: WebSocketServer;
let port: number;
let serverSide: Promise<WebSocket>;

beforeEach(async () => {
  server = http.createServer();
  wss = new WebSocketServer({ server, path: "/worker" });
  serverSide = new Promise((resolve) => wss.once("connection", resolve));
  port = await startServer(server);
});

afterEach(async () => {
  await new Promise<void>((resolve) => wss.close(() => resolve()));
  await stopServer(server);
});

describe("connectWorker", () => {
  it("sends the hello, if given, as soon as the socket opens", async () => {
    const ws = await connectWorker(port, { type: "worker_hello", workerId: "w1" });
    const peer = await serverSide;
    const hello = await new Promise((resolve) => peer.once("message", (d) => resolve(JSON.parse(d.toString()))));
    expect(hello).toEqual({ type: "worker_hello", workerId: "w1" });
    await closeClient(ws);
  });
});

describe("makeQueue", () => {
  it("buffers messages that arrive together and reports when all have been taken", async () => {
    const ws = await connectWorker(port);
    const q = makeQueue(ws);
    const peer = await serverSide;
    peer.send(JSON.stringify({ type: "hello_ack" }));
    peer.send(JSON.stringify({ type: "task_assigned" }));

    expect(await q.next()).toEqual({ type: "hello_ack" });
    expect(await q.next()).toEqual({ type: "task_assigned" });
    expect(q.isEmpty()).toBe(true);
    await closeClient(ws);
  });
});
