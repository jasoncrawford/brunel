/**
 * Helpers for worker/REPL-side tests: waiting deterministically for the worker
 * to finish work (rather than racing a timeout).
 *
 * Fake stdin needs no wait: pushing to a flowing PassThrough delivers the data
 * to its "data" listeners synchronously.
 */
import { vi, type Mock } from "vitest";
import type { WorkerController, WorkerDisplay } from "../../src/agent/controllers/worker-controller.js";
import { spyOnNextCall } from "./spy.js";

/**
 * Watches the worker's handler for incoming foreman messages. Call before the
 * message arrives; the returned function resolves once the worker has finished
 * handling it (including any picker it shows and any reply it sends). Lets a
 * test assert that a message had no effect without guessing at a time window.
 */
export function spyOnNextMessageHandled(controller: WorkerController): () => Promise<void> {
  // handleMessage is private; spying on it is the only hook into message handling.
  return spyOnNextCall(controller, "handleMessage");
}

/** A WorkerDisplay whose methods are vitest mocks, for asserting on output. */
export type MockDisplay = {
  print: Mock<WorkerDisplay["print"]>;
  printForemanMessage: Mock<WorkerDisplay["printForemanMessage"]>;
};

export function makeMockDisplay(): MockDisplay {
  return { print: vi.fn<WorkerDisplay["print"]>(), printForemanMessage: vi.fn<WorkerDisplay["printForemanMessage"]>() };
}

/**
 * A WsFactory mock. Tests hand back fake sockets that only implement what the
 * worker uses, so the return type is left loose rather than `WebSocket`.
 */
export type MockWsFactory = Mock<(agentId: string, taskId?: string) => any>;

export function makeMockWsFactory(): MockWsFactory {
  return vi.fn<(agentId: string, taskId?: string) => unknown>() as MockWsFactory;
}
