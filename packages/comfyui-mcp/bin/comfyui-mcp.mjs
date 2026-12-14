#!/usr/bin/env node
// Portable launcher: Node 22.6–22.17 needs --experimental-strip-types,
// 22.18+ / 23+ strip TypeScript by default.
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const [major, minor] = process.versions.node.split(".").map(Number);
const needsFlag = major === 22 && minor < 18;
const entry = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const args = [...(needsFlag ? ["--experimental-strip-types"] : []), entry, ...process.argv.slice(2)];
const child = spawn(process.execPath, args, { stdio: "inherit" });
child.on("exit", (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exit(code ?? 0);
});
