import pty from "@homebridge/node-pty-prebuilt-multiarch";
import fs from "fs";
const bin = process.argv[2] || "/home/ayush/projects/agentty/build/agentty";
const chunks = [];
const p = pty.spawn(bin, [], { name:"xterm-256color", cols:80, rows:30, cwd:"/home/ayush/projects/agentty", encoding:null, env:{...process.env, AGENTTY_HOST:"vscode", TERM:"xterm-256color"} });
p.onData(d => chunks.push(Buffer.isBuffer(d)?d:Buffer.from(d,"binary")));
setTimeout(()=>{ try{p.kill()}catch{}; fs.writeFileSync("/tmp/gcap.bin", Buffer.concat(chunks)); console.log("captured", Buffer.concat(chunks).length, "bytes"); process.exit(0); }, 1500);
