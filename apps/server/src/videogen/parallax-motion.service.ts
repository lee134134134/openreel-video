import { Injectable, Logger } from "@nestjs/common";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { SettingsService } from "../config/settings.module";

export interface ParallaxMotionInput {
  input: string;
  output: string;
  width: number;
  height: number;
  fps: number;
  durationSec: number;
  motion?: string;
  depthModel?: string;
}

function runCmd(cmd: string, args: string[], timeoutMs: number): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch { /* ignore */ }
      resolve({ code: 124, stdout, stderr: stderr + "\nTIMEOUT" });
    }, timeoutMs);
    child.stdout.on("data", (d) => { stdout += String(d); if (stdout.length > 20000) stdout = stdout.slice(-20000); });
    child.stderr.on("data", (d) => { stderr += String(d); if (stderr.length > 20000) stderr = stderr.slice(-20000); });
    child.on("error", (err) => { clearTimeout(timer); resolve({ code: 127, stdout, stderr: String(err) }); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ code: code ?? 1, stdout, stderr }); });
  });
}

function motionFor(kind: string | undefined): string {
  const m = String(kind ?? "").toLowerCase();
  if (m.includes("pull") || m.includes("out")) return "pull_out";
  if (m.includes("left")) return "pan_left";
  if (m.includes("right")) return "pan_right";
  if (m.includes("up")) return "pan_up";
  if (m.includes("down")) return "pan_down";
  if (m.includes("orbit")) return "orbit";
  if (m.includes("float") || m.includes("dynamic")) return "float";
  return "push_in";
}

/**
 * Creates a real 2.5D parallax video from a still image using a local Python
 * helper (OpenCV + optional MiDaS ONNX depth). This produces actual
 * foreground/background differential motion so frames are not "frozen".
 */
@Injectable()
export class ParallaxMotionService {
  private readonly logger = new Logger(ParallaxMotionService.name);

  constructor(private readonly settings: SettingsService) {}

  scriptPath(): string {
    const env = String(process.env.PARALLAX_SCRIPT ?? "").trim();
    if (env) return path.resolve(env);
    const candidates = [
      path.resolve(process.cwd(), "services/motion/parallax.py"),
      path.resolve(process.cwd(), "../services/motion/parallax.py"),
      path.resolve(process.cwd(), "../../services/motion/parallax.py"),
      path.resolve(__dirname, "../../../services/motion/parallax.py"),
      path.resolve(__dirname, "../../../../services/motion/parallax.py"),
    ];
    return candidates.find((p) => fs.existsSync(p)) ?? candidates[0];
  }

  depthModelPath(): string | undefined {
    const env = String(process.env.DEPTH_MODEL_PATH ?? "").trim();
    if (env && fs.existsSync(env)) return env;
    const candidates = [
      path.resolve(process.cwd(), "services/motion/models/depth_anything_v2_small.onnx"),
      path.resolve(process.cwd(), "services/motion/models/midas_small.onnx"),
      path.resolve(process.cwd(), "services/motion/models/model-small.onnx"),
      path.resolve(process.cwd(), "../services/motion/models/depth_anything_v2_small.onnx"),
      path.resolve(process.cwd(), "../services/motion/models/midas_small.onnx"),
      path.resolve(process.cwd(), "../../services/motion/models/depth_anything_v2_small.onnx"),
      path.resolve(process.cwd(), "../../services/motion/models/midas_small.onnx"),
    ];
    return candidates.find((p) => fs.existsSync(p));
  }

  private pythonBin(): string {
    const env = String(process.env.PYTHON_BIN ?? "").trim();
    if (env) return env;
    const venv = [
      path.resolve(process.cwd(), "services/motion/.venv/bin/python"),
      path.resolve(process.cwd(), "../services/motion/.venv/bin/python"),
      path.resolve(process.cwd(), "../../services/motion/.venv/bin/python"),
      path.resolve(__dirname, "../../../services/motion/.venv/bin/python"),
      path.resolve(__dirname, "../../../../services/motion/.venv/bin/python"),
    ].find((p) => fs.existsSync(p));
    return venv || "python3";
  }

  async available(): Promise<boolean> {
    const script = this.scriptPath();
    if (!fs.existsSync(script)) return false;
    const python = this.pythonBin();
    const r = await runCmd(python, ["-c", "import cv2, numpy; print('ok')"], 15000);
    return r.code === 0 && r.stdout.includes("ok");
  }

  async animate(input: ParallaxMotionInput): Promise<string> {
    const script = this.scriptPath();
    if (!fs.existsSync(script)) throw new Error(`parallax script not found: ${script}`);
    if (!fs.existsSync(input.input)) throw new Error(`input not found: ${input.input}`);
    fs.mkdirSync(path.dirname(input.output), { recursive: true });
    const python = this.pythonBin();
    const args = [
      script,
      "--input", input.input,
      "--output", input.output,
      "--fps", String(Math.max(8, Math.round(input.fps))),
      "--duration", String(Math.max(0.5, input.durationSec)),
      "--width", String(Math.max(256, Math.round(input.width))),
      "--height", String(Math.max(256, Math.round(input.height))),
      "--motion", motionFor(input.motion),
    ];
    const depth = input.depthModel || this.depthModelPath();
    if (depth) args.push("--depth-model", depth);

    const timeoutMs = Math.max(120_000, Math.ceil(input.durationSec * 60_000));
    const r = await runCmd(python, args, timeoutMs);
    if (r.code !== 0 || !fs.existsSync(input.output) || fs.statSync(input.output).size === 0) {
      throw new Error(`parallax failed (code ${r.code}): ${(r.stderr || r.stdout).slice(-1200)}`);
    }
    this.logger.log(`parallax clip ready: ${path.basename(input.output)} motion=${motionFor(input.motion)} depth=${depth ? "yes" : "pseudo"}`);
    return input.output;
  }
}
