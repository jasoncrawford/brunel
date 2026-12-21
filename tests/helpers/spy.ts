/**
 * Deterministic waits built on spies: wait for a method's next call to finish
 * instead of sleeping and hoping the work is done.
 */
import { expect, vi } from "vitest";

/**
 * Spies on `target[method]` (an async method). Call before triggering the work;
 * the returned function resolves once the next call has started and its promise
 * has settled (it rejects if that call rejected).
 */
export function spyOnNextCall(target: object, method: string): () => Promise<void> {
  const spy = vi.spyOn(target as Record<string, () => Promise<void>>, method);
  const callsBefore = spy.mock.calls.length;
  return async () => {
    await vi.waitFor(() => expect(spy.mock.calls.length).toBeGreaterThan(callsBefore));
    await spy.mock.results[callsBefore].value;
  };
}
