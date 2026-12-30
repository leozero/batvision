// A panel finder (D136) that finds the same two panels on every page.
import { createServer } from "node:http";

const page = [
  [0.5, 0, 0.5, 0.4],
  [0, 0.5, 0.6, 0.4],
];

createServer((request, response) => {
  let body = "";
  request.on("data", (chunk) => {
    body += chunk;
  });
  request.on("end", () => {
    response.setHeader("Content-Type", "application/json");
    const answer =
      request.url === "/pages"
        ? { pages: JSON.parse(body).pages.map(() => page) }
        : { problem: null };
    response.end(JSON.stringify(answer));
  });
}).listen(Number(process.env.FAKE_PANELS_PORT), "127.0.0.1");
