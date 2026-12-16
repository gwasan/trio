import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

/** Points the tester status post at a local 201 response for the rest of this test. */
export async function serveStatuses(): Promise<() => Promise<void>> {
  const server = createServer((_request, response) => {
    response.writeHead(201, { "content-type": "application/json" });
    response.end("{}");
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address() as AddressInfo;
  const savedGh = process.env.GH_TOKEN;
  const savedGithub = process.env.GITHUB_TOKEN;
  const savedApi = process.env.GITHUB_API_URL;
  process.env.GH_TOKEN = "suite-status-token";
  delete process.env.GITHUB_TOKEN;
  process.env.GITHUB_API_URL = `http://127.0.0.1:${address.port}`;
  return async () => {
    if (savedGh === undefined) delete process.env.GH_TOKEN;
    else process.env.GH_TOKEN = savedGh;
    if (savedGithub === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = savedGithub;
    if (savedApi === undefined) delete process.env.GITHUB_API_URL;
    else process.env.GITHUB_API_URL = savedApi;
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  };
}
