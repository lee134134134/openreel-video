import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import fs from "node:fs";
import path from "path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { stripFfmpegPlugin } from "./vite-plugins/strip-ffmpeg";
import { pruneFontsPlugin } from "./vite-plugins/prune-fonts";
import { localRuntimeAssetsPlugin } from "./vite-plugins/local-runtime-assets";

const WHISPER_MODELS_ROOT = path.resolve(
  process.env.WHISPER_MODELS_DIR || path.join(import.meta.dirname, "../../services/whisper/models"),
);
const WHISPER_MIME: Record<string, string> = {
  ".json": "application/json; charset=utf-8",
  ".onnx": "application/octet-stream",
  ".txt": "text/plain; charset=utf-8",
};

function serveWhisperModel(req: IncomingMessage, res: ServerResponse, next: () => void): void {
  const rawUrl = req.url ?? "";
  if (!rawUrl.startsWith("/whisper-models/")) {
    next();
    return;
  }
  let rel = "";
  try {
    rel = decodeURIComponent(rawUrl.split("?")[0].slice("/whisper-models/".length));
  } catch {
    res.statusCode = 400;
    res.end("bad path");
    return;
  }
  const filePath = path.resolve(WHISPER_MODELS_ROOT, rel);
  if (filePath !== WHISPER_MODELS_ROOT && !filePath.startsWith(`${WHISPER_MODELS_ROOT}${path.sep}`)) {
    res.statusCode = 403;
    res.end("forbidden");
    return;
  }
  fs.stat(filePath, (error, stat) => {
    if (error || !stat.isFile()) {
      res.statusCode = 404;
      res.end("model file not found");
      return;
    }
    res.statusCode = 200;
    res.setHeader("Content-Type", WHISPER_MIME[path.extname(filePath).toLowerCase()] ?? "application/octet-stream");
    res.setHeader("Content-Length", String(stat.size));
    res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    fs.createReadStream(filePath).on("error", () => res.end()).pipe(res);
  });
}

function whisperModelsPlugin() {
  return {
    name: "openreel-whisper-models",
    configureServer(server: { middlewares: { use: (fn: typeof serveWhisperModel) => void } }) {
      server.middlewares.use(serveWhisperModel);
    },
    configurePreviewServer(server: { middlewares: { use: (fn: typeof serveWhisperModel) => void } }) {
      server.middlewares.use(serveWhisperModel);
    },
  };
}

const isDesktop = process.env.OPENREEL_DESKTOP === "1";

function desktopHtmlPlugin() {
  return {
    name: "openreel-desktop-html",
    transformIndexHtml(html: string) {
      if (!isDesktop) return html;
      let out = html
        .replace(/href="\/favicon\.svg"/g, 'href="./favicon.svg"')
        .replace(/href="\/manifest\.json"/g, 'href="./manifest.json"')
        .replace(/href="\/icons\/icon-192\.png"/g, 'href="./icons/icon-192.png"');
      out = out.replace(
        /<link rel="preconnect"[^>]*>\s*/g,
        "",
      );
      out = out.replace(
        /<link href="https:\/\/fonts\.googleapis\.com[^>]*>\s*/g,
        '<link href="./fonts/google-fonts.css" rel="stylesheet" />',
      );
      return out;
    },
  };
}

export default defineConfig({
  base: isDesktop ? "./" : "/",
  plugins: [
    react(),
    tailwindcss(),
    desktopHtmlPlugin(),
    stripFfmpegPlugin(isDesktop),
    pruneFontsPlugin(isDesktop),
    localRuntimeAssetsPlugin(isDesktop),
    whisperModelsPlugin(),
  ],
  assetsInclude: ["**/*.wasm"],
  resolve: {
    dedupe: ["react", "react-dom"],
    alias: {
      react: path.resolve(import.meta.dirname, "./node_modules/react"),
      "react-dom": path.resolve(import.meta.dirname, "./node_modules/react-dom"),
      "@": path.resolve(import.meta.dirname, "./src"),
      "@openreel/core": path.resolve(import.meta.dirname, "../../packages/core/src"),
      "@openreel/agent": path.resolve(import.meta.dirname, "../../packages/agent/src"),
      "@openreel/ui": path.resolve(import.meta.dirname, "../../packages/ui/src"),
    },
  },
  worker: { format: "es" },
  optimizeDeps: {
    exclude: ["@ffmpeg/ffmpeg", "@ffmpeg/util", "@ffmpeg/core", "@ffmpeg/core-mt"],
  },
  build: {
    target: "esnext",
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            { name: "react", test: /node_modules[\\/](react|react-dom)[\\/]/ },
            { name: "zustand", test: /node_modules[\\/]zustand[\\/]/ },
            { name: "three", test: /node_modules[\\/]three[\\/]/ },
            { name: "radix", test: /node_modules[\\/]@radix-ui[\\/]/ },
          ],
        },
      },
    },
  },
  server: {
    headers: {
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Embedder-Policy": "require-corp",
    },
  },
  preview: {
    headers: {
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Embedder-Policy": "require-corp",
    },
  },
});
