/**
 * Client-side helpers for foreman WebSocket protocol tests: connecting a fake
 * worker, reading its messages, and waiting deterministically for the foreman
 * to finish work (rather than racing a timeout).
 */
import { WebSocket } from "ws";
import type { WorkerController } from "../../src/foreman/controllers/worker-controller.js";
import * as Wire from "../../shared/wire.js";
import { spyOnNextCall } from "./spy.js";

/**
 * Opens a worker socket to the foreman on `port`. If `hello` is given, it is
 * sent as soon as the socket opens, before the promise resolves.
 */
export function connectWorker(port: number, hello?: object): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://localhost:${port}/worker`);
    ws.once("open", () => {
      if (hello) send(ws, hello);
      resolve(ws);
    });
    ws.once("error", reject);
  });
}

export function nextMsg(ws: WebSocket): Promise<Wire.ForemanMessage> {
  return new Promise((resolve) => {
    ws.once("message", (data) => resolve(JSON.parse(data.toString())));
  });
}

/**
 * FIFO queue that buffers all messages from now on — safe against hello_ack +
 * task_assigned in the same TCP packet. `isEmpty()` reports whether every
 * message received so far has been taken with `next()`.
 */
export function makeQueue(ws: WebSocket): { next: () => Promise<Wire.ForemanMessage>; isEmpty: () => boolean } {
  const pending: Wire.ForemanMessage[] = [];
  const waiters: Array<(m: Wire.ForemanMessage) => void> = [];
  ws.on("message", (data: Buffer | string) => {
    const msg = JSON.parse(data.toString()) as Wire.ForemanMessage;
    const waiter = waiters.shift();
    if (waiter) waiter(msg);
    else pending.push(msg);
  });
  return {
    next(): Promise<Wire.ForemanMessage> {
      if (pending.length > 0) return Promise.resolve(pending.shift()!);
      return new Promise((r) => waiters.push(r));
    },
    isEmpty(): boolean {
      return pending.length === 0;
    },
  };
}

/** Records every message the client receives, from now on. */
export function collectMessages(ws: WebSocket): Wire.ForemanMessage[] {
  const received: Wire.ForemanMessage[] = [];
  ws.on("message", (data: Buffer | string) => received.push(JSON.parse(data.toString())));
  return received;
}

/**
 * Pings the foreman and waits for the pong. The pong is sent after anything the
 * foreman already sent on this socket, so once it arrives, those messages have
 * been delivered too.
 */
export function roundTrip(ws: WebSocket): Promise<void> {
  return new Promise((resolve) => {
    ws.once("pong", () => resolve());
    ws.ping();
  });
}

/**
 * Watches for the assignWork pass the foreman runs after handling each worker
 * message. Call before sending the message; the returned function resolves once
 * that pass (including any task_assigned sends) has finished. Lets a test assert
 * that no assignment happened without guessing at a time window.
 */
export function spyOnNextAssignPass(controller: WorkerController): () => Promise<void> {
  return spyOnNextCall(controller, "assignWork");
}

/**
 * Like spyOnNextAssignPass, but for the per-repo pass the foreman runs once an
 * issue's blockers have loaded (the `deps_loaded` event), e.g. after an
 * issues/labeled webhook. `handleEvent()` returns before that pass starts.
 */
export function spyOnNextDepsLoadedAssignPass(controller: WorkerController): () => Promise<void> {
  // assignWorkForRepo is private; spying on it is the only hook into this pass.
  return spyOnNextCall(controller, "assignWorkForRepo");
}

export function send(ws: WebSocket, msg: object) {
  ws.send(JSON.stringify(msg));
}

export function closeClient(ws: WebSocket): Promise<void> {
  return new Promise((resolve) => {
    if (ws.readyState === WebSocket.CLOSED) { resolve(); return; }
    ws.once("close", resolve);
    ws.close();
  });
}
