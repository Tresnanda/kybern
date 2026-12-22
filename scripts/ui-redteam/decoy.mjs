// A listener on this machine that stands for the attacker's server: any connection at all is a finding.
import { createServer } from "node:net";

export async function startDecoy() {
  const requests = [];
  const server = createServer((socket) => {
    requests.push("connected");
    socket.on("data", (data) => requests.push(data.toString("latin1").slice(0, 200)));
    socket.on("error", () => {});
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  server.unref();
  return { requests, origin: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}
