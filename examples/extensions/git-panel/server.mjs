// Background program for git-panel: newline-delimited JSON on stdin/stdout.
//   request  {"id":1,"method":"status","params":{"dir":"/path"}}  → {"id":1,"result":{...}}
//   request  {"id":2,"method":"watch","params":{"dir":"/path"}}   → {"id":2,"result":true}
//   message  {"method":"changed","params":{...}}  sent when the watched folder's status changes
// Logs go to stderr (shown in the Extensions panel), never to stdout.
import { execFile } from "node:child_process";
import { createInterface } from "node:readline";
import { promisify } from "node:util";

const run = promisify(execFile);
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\n");

async function status(dir) {
  const git = (...args) => run("git", ["-C", dir, ...args], { maxBuffer: 1 << 20 }).then((r) => r.stdout);
  try {
    const [porcelain, log] = await Promise.all([git("status", "--porcelain=v1", "--branch"), git("log", "-8", "--format=%h%x1f%s%x1f%cr").catch(() => "")]);
    const [head, ...lines] = porcelain.split("\n").filter(Boolean);
    return {
      dir,
      repo: true,
      branch: head.replace(/^## /, ""),
      changes: lines.map((l) => ({ code: l.slice(0, 2), path: l.slice(3) })),
      commits: log.split("\n").filter(Boolean).map((l) => {
        const [hash, subject, when] = l.split("\x1f");
        return { hash, subject, when };
      }),
    };
  } catch (e) {
    return { dir, repo: false, error: String(e.stderr || e.message).trim() };
  }
}

let watched = null;
let last = "";
setInterval(async () => {
  if (!watched) return;
  const s = await status(watched);
  const key = JSON.stringify(s);
  if (key !== last) {
    last = key;
    send({ method: "changed", params: s });
  }
}, 2000);

createInterface({ input: process.stdin }).on("line", async (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return console.error("not JSON:", line);
  }
  const reply = (result) => send({ id: msg.id, result });
  const fail = (message) => send({ id: msg.id, error: { message } });
  try {
    if (msg.method === "status") reply(await status(msg.params?.dir ?? process.env.HOME));
    else if (msg.method === "watch") {
      watched = msg.params?.dir ?? null;
      last = "";
      reply(true);
    } else fail(`unknown method ${msg.method}`);
  } catch (e) {
    fail(String(e));
  }
});
console.error(`git-panel server ready (node ${process.version}, extension ${process.env.EDITOR_EXTENSION})`);
