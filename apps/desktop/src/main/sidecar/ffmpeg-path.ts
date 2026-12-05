import fs from "node:fs";
import path from "node:path";
import { app } from "electron";

export function ffmpegRelativePath(platform: NodeJS.Platform, arch: string): string {
  const dir = `${platform}-${arch}`;
  const bin = platform === "win32" ? "ffmpeg.exe" : "ffmpeg";
  return `${dir}/${bin}`;
}

export function ffprobeRelativePath(platform: NodeJS.Platform, arch: string): string {
  const dir = `${platform}-${arch}`;
  const bin = platform === "win32" ? "ffprobe.exe" : "ffprobe";
  return `${dir}/${bin}`;
}

function resolveBundledBinary(rel: string): string {
  const base = app.isPackaged
    ? path.join(process.resourcesPath, "bin")
    : path.join(__dirname, "../../resources/bin");
  return path.join(base, rel);
}

export function resolveFfmpegPath(): string {
  return resolveBundledBinary(ffmpegRelativePath(process.platform, process.arch));
}

export function resolveFfprobePath(): string {
  const bundled = resolveBundledBinary(ffprobeRelativePath(process.platform, process.arch));
  if (fs.existsSync(bundled)) return bundled;
  // Fall back to system ffprobe for local dev / Intel Mac environments.
  return process.platform === "win32" ? "ffprobe.exe" : "ffprobe";
}
