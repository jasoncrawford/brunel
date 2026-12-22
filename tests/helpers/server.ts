/** Starting and stopping the HTTP server a foreman test listens on. */
import type http from "http";
import type { AddressInfo } from "net";

/** Listens on a free port and resolves with it. */
export function startServer(server: http.Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, () => resolve((server.address() as AddressInfo).port));
  });
}

/** Closes the server, rejecting if it wasn't listening. */
export function stopServer(server: http.Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
}
