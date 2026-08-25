// capture.mjs — spawn the real agentty binary under a pty with
// AGENTTY_HOST=vscode, collect the first ~1s of grid bytes, and dump them to
// /tmp/agentty-grid-capture.bin so we can validate the decoder offline.
import pty from "@homebridge/node-pty-prebuilt-multiarch";
import fs from "fs";

const bin = process.argv[2] || "/home/ayush/projects/agentty/build/agentty";
const chunks = [];
const p = pty.spawn(bin, [], {
  name: "xterm-256color",
  cols: 100,
  rows: 30,
  cwd: "/home/ayush/projects/agentty",
  env: { ...process.env, AGENTTY_HOST: "vscode", TERM: "xterm-256color" },
});
p.onData((d) => chunks.push(Buffer.from(d, "binary")));
setTimeout(() => {
  try { p.kill(); } catch {}
  const buf = Buffer.concat(chunks);
  fs.writeFileSync("/tmp/agentty-grid-capture.bin", buf);
  // Quick sniff: how many APC grid frames (ESC _ G) and OSC 5379?
  let apc = 0, osc = 0;
  for (let i = 0; i + 2 < buf.length; i++) {
    if (buf[i] === 0x1b && buf[i + 1] === 0x5f && buf[i + 2] === 0x47) apc++;
    if (buf[i] === 0x1b && buf[i + 1] === 0x5d &&
        buf[i+2]===0x35&&buf[i+3]===0x33&&buf[i+4]===0x37&&buf[i+5]===0x39) osc++;
  }
  console.log(`captured ${buf.length} bytes; APC grid frames=${apc} osc5379=${osc}`);
  process.exit(0);
}, 1200);
