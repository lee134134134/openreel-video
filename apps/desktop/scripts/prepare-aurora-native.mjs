import { copyFile, mkdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, "../../..");
const outDir = path.join(repoRoot, "apps", "desktop", "resources", "aurora");
const explicitBuildDir = process.env.OPENREEL_AURORA_BUILD_DIR?.trim();

const executableName =
  process.platform === "win32"
    ? "creation_aurora_renderer.exe"
    : "creation_aurora_renderer";
const supportLibs =
  process.platform === "darwin"
    ? ["libcreation_core.dylib"]
    : process.platform === "win32"
      ? ["creation_core.dll"]
      : ["libcreation_core.so"];

async function exists(filePath) {
  try {
    await stat(filePath);
    return true;
  } catch {
    return false;
  }
}

async function main() {
  // Phase 4 removed packages/creation-core. The native renderer is now a
  // prebuilt resource under apps/desktop/resources/aurora; optional rebuilds
  // can still be staged by pointing OPENREEL_AURORA_BUILD_DIR at a build dir.
  if (!explicitBuildDir) {
    const staged = path.join(outDir, executableName);
    if (await exists(staged)) {
      console.log(`[prepare-aurora-native] using prebuilt renderer in ${outDir}`);
    } else {
      console.log(
        `[prepare-aurora-native] no staged renderer at ${staged}; Aurora preview will use the CPU core fallback`,
      );
    }
    return;
  }

  const buildDir = path.resolve(explicitBuildDir);
  const executablePath = path.join(buildDir, executableName);
  if (!(await exists(executablePath))) {
    console.log(
      `[prepare-aurora-native] skipped: ${executableName} not found in ${buildDir}`,
    );
    return;
  }

  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });
  await copyFile(executablePath, path.join(outDir, executableName));

  for (const libName of supportLibs) {
    const libPath = path.join(buildDir, libName);
    if (await exists(libPath)) {
      await copyFile(libPath, path.join(outDir, libName));
    }
  }

  console.log(`[prepare-aurora-native] staged native Aurora renderer in ${outDir}`);
}

await main();
