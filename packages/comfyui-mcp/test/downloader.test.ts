import test from "node:test";
import assert from "node:assert/strict";
import {
  applyHfMirror,
  assertAllowedDownloadUrl,
  isAllowedDownloadHost,
  resolveDownloadUrl,
  resolveModelTarget,
  safeModelRelPath,
} from "../src/comfy/downloader.ts";

const HOSTS = ["huggingface.co", "hf-mirror.com", "github.com", "githubusercontent.com"];

test("applyHfMirror rewrites only Hugging Face hosts", () => {
  assert.equal(
    applyHfMirror("https://huggingface.co/org/repo/resolve/main/a.safetensors", "https://hf-mirror.com"),
    "https://hf-mirror.com/org/repo/resolve/main/a.safetensors",
  );
  assert.equal(
    applyHfMirror("https://github.com/o/r/release/a.bin", "https://hf-mirror.com"),
    "https://github.com/o/r/release/a.bin",
  );
  assert.equal(applyHfMirror("https://huggingface.co/x", undefined), "https://huggingface.co/x");
});

test("resolveDownloadUrl builds HF resolve URLs with the mirror", () => {
  const url = resolveDownloadUrl({ filename: "SDXL/base.safetensors", hfRepo: "org/repo" }, "https://hf-mirror.com");
  assert.equal(url, "https://hf-mirror.com/org/repo/resolve/main/SDXL/base.safetensors");
  assert.throws(() => resolveDownloadUrl({ filename: "a.bin" }), /缺少下载地址/);
});

test("download host allowlist accepts subdomains but rejects other hosts", () => {
  assert.equal(isAllowedDownloadHost("cdn-lfs.huggingface.co", HOSTS), true);
  assert.equal(isAllowedDownloadHost("huggingface.co", HOSTS), true);
  assert.equal(isAllowedDownloadHost("evil-huggingface.co", HOSTS), false);
  assert.equal(isAllowedDownloadHost("example.com", HOSTS), false);
  assertAllowedDownloadUrl("https://cdn-lfs.huggingface.co/x", HOSTS);
  assert.throws(() => assertAllowedDownloadUrl("https://example.com/x", HOSTS), /不在白名单/);
  assert.throws(() => assertAllowedDownloadUrl("file:///etc/passwd", HOSTS), /非 HTTP/);
});

test("safeModelRelPath strips traversal and absolute prefixes", () => {
  assert.equal(safeModelRelPath("../../etc/passwd"), "etc/passwd");
  assert.equal(safeModelRelPath("/abs/SDXL/model.safetensors"), "abs/SDXL/model.safetensors");
  assert.equal(safeModelRelPath("a b/c:d?.safetensors"), "a b/c_d_.safetensors");
  assert.throws(() => safeModelRelPath(".."), /非法模型文件路径/);
});

test("resolveModelTarget stays inside the models directory", () => {
  const root = "/tmp/comfy-models-test";
  assert.equal(resolveModelTarget(root, { filename: "x.safetensors", directory: "checkpoints" }), `${root}/checkpoints/x.safetensors`);
  const escaped = resolveModelTarget(root, { filename: "../../x.safetensors", directory: "../evil" });
  assert.ok(escaped.startsWith(`${root}/`));
});
