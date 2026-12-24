import fs from "node:fs";
import path from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Plugin } from "vite";

const WEB_ROOT = path.resolve(import.meta.dirname, "..");
const REPO_ROOT = path.resolve(WEB_ROOT, "../..");
const CORE_MODULES = path.join(REPO_ROOT, "packages/core/node_modules");
const MEDIAPIPE_MODELS_ROOT = path.resolve(
  process.env.MEDIAPIPE_MODELS_DIR || path.join(REPO_ROOT, "services/mediapipe/models"),
);

interface AssetRoute {
  prefix: string;
  dir: string;
}

const ROUTES: AssetRoute[] = [
  { prefix: "/ffmpeg-core/", dir: path.join(CORE_MODULES, "@ffmpeg/core/dist/esm") },
  { prefix: "/ffmpeg-core-mt/", dir: path.join(CORE_MODULES, "@ffmpeg/core-mt/dist/esm") },
  { prefix: "/mediapipe-assets/", dir: path.join(CORE_MODULES, "@mediapipe/tasks-vision") },
  { prefix: "/mediapipe-models/", dir: MEDIAPIPE_MODELS_ROOT },
];

const MIME: Record<string, string> = {
  ".js": "text/javascript; charset=utf-8",
  ".cjs": "text/javascript; charset=utf-8",
  ".wasm": "application/wasm",
  ".tflite": "application/octet-stream",
  ".json": "application/json; charset=utf-8",
};

function resolveRouteFile(rawUrl: string): { route: AssetRoute; filePath: string } | null {
  const pathname = rawUrl.split("?")[0] ?? "";
  for (const route of ROUTES) {
    if (!pathname.startsWith(route.prefix)) continue;
    let rel: string;
    try {
      rel = decodeURIComponent(pathname.slice(route.prefix.length));
    } catch {
      return null;
    }
    if (!rel || rel.includes("\0")) return null;
    const filePath = path.resolve(route.dir, rel);
    if (filePath !== route.dir && !filePath.startsWith(`${route.dir}${path.sep}`)) return null;
    return { route, filePath };
  }
  return null;
}

function serveLocalRuntimeAsset(
  req: IncomingMessage,
  res: ServerResponse,
  next: () => void,
): void {
  const rawUrl = req.url ?? "";
  const match = resolveRouteFile(rawUrl);
  if (!match) {
    next();
    return;
  }
  fs.stat(match.filePath, (error, stat) => {
    if (error || !stat.isFile()) {
      res.statusCode = 404;
      res.end("asset not found");
      return;
    }
    res.statusCode = 200;
    res.setHeader(
      "Content-Type",
      MIME[path.extname(match.filePath).toLowerCase()] ?? "application/octet-stream",
    );
    res.setHeader("Content-Length", String(stat.size));
    res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    fs.createReadStream(match.filePath).on("error", () => res.end()).pipe(res);
  });
}

function listFilesRecursive(dir: string, base = ""): Array<{ fileName: string; source: Buffer }> {
  if (!fs.existsSync(dir)) return [];
  const output: Array<{ fileName: string; source: Buffer }> = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const rel = base ? `${base}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      output.push(...listFilesRecursive(full, rel));
    } else if (entry.isFile()) {
      output.push({ fileName: rel, source: fs.readFileSync(full) });
    }
  }
  return output;
}

export function localRuntimeAssetsPlugin(isDesktop: boolean): Plugin {
  return {
    name: "runreel-local-runtime-assets",
    configureServer(server: { middlewares: { use: (fn: typeof serveLocalRuntimeAsset) => void } }) {
      server.middlewares.use(serveLocalRuntimeAsset);
    },
    configurePreviewServer(server: { middlewares: { use: (fn: typeof serveLocalRuntimeAsset) => void } }) {
      server.middlewares.use(serveLocalRuntimeAsset);
    },
    generateBundle() {
      const emit = (prefix: string, dir: string, options: { maxFiles?: number } = {}) => {
        const files = listFilesRecursive(dir);
        const limited = options.maxFiles ? files.slice(0, options.maxFiles) : files;
        for (const file of limited) {
          this.emitFile({
            type: "asset",
            fileName: `${prefix.slice(1)}${file.fileName}`,
            source: file.source,
          });
        }
      };
      if (!isDesktop) {
        // FFmpeg.wasm core (single-thread) + core-mt (when crossOriginIsolated).
        emit("/ffmpeg-core/", path.join(CORE_MODULES, "@ffmpeg/core/dist/esm"), { maxFiles: 2 });
        emit("/ffmpeg-core-mt/", path.join(CORE_MODULES, "@ffmpeg/core-mt/dist/esm"));
      }
      // MediaPipe tasks-vision bundle + wasm (classic worker loads these).
      const mediapipeDir = path.join(CORE_MODULES, "@mediapipe/tasks-vision");
      const bundle = path.join(mediapipeDir, "vision_bundle.cjs");
      if (fs.existsSync(bundle)) {
        this.emitFile({
          type: "asset",
          fileName: "mediapipe-assets/vision_bundle.cjs",
          source: fs.readFileSync(bundle),
        });
      }
      emit("/mediapipe-assets/wasm/", path.join(mediapipeDir, "wasm"));
      emit("/mediapipe-models/", MEDIAPIPE_MODELS_ROOT);
    },
  };
}
