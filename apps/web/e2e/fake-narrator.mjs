// A narrator (D134) that finds the same two panels on every page, a bubble in each, and
// says a half-second beep.
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";

const beep = execFileSync("ffmpeg", [
  ...["-loglevel", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=0.5"],
  ...["-ac", "1", "-ar", "24000", "-b:a", "64k", "-write_xing", "0", "-id3v2_version", "0"],
  ...["-f", "mp3", "-"],
]).toString("base64");
const page = {
  panels: [
    [0.5, 0, 0.5, 0.4],
    [0, 0.5, 0.6, 0.4],
  ],
  lines: [
    { panel: 0, box: [0.7, 0.05, 0.2, 0.1], text: "À droite", mp3: beep },
    { panel: 1, box: [0.1, 0.6, 0.2, 0.1], text: "À gauche", mp3: beep },
  ],
};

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
}).listen(Number(process.env.FAKE_NARRATOR_PORT), "127.0.0.1");
