import { createServer } from "node:http";

const port = Number(process.env.PORT ?? "8091");
const role = process.env.TRIO_ROLE ?? "agent";

if (!Number.isInteger(port) || port <= 0) {
  console.error("Fix: set PORT to a positive integer.");
  process.exit(1);
}

const server = createServer((request, response) => {
  if (request.url === "/health") {
    response.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
    response.end(JSON.stringify({ status: "idle", role }));
    return;
  }
  response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
  response.end("Not found");
});

server.listen(port, "0.0.0.0", () => {
  console.log(`${role} idle on ${port}`);
});
