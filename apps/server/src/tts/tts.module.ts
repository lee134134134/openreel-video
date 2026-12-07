import { BadRequestException, Body, Controller, Get, Module, OnModuleInit, Post } from "@nestjs/common";
import * as path from "node:path";
import { TtsRegistry } from "../registry/registry.module";
import { StorageModule } from "../storage/storage.module";
import { StorageService } from "../storage/storage.service";
import { MockTtsAdapter } from "./mock-tts.adapter";
import { IndexTts2Adapter } from "./indextts2.adapter";
import { builtinTtsContext, resolveTts } from "./adapter-context";

interface SynthesizeBody {
  text: string;
  voiceId?: string;
  adapterId?: string;
  speed?: number;
  /** Emotional style hint, e.g. neutral / calm / gentle / serious / friendly. */
  emotion?: string;
  /** Emotion intensity 0.01..2. */
  styleDegree?: number;
}

@Controller("tts")
export class TtsController {
  constructor(private readonly registry: TtsRegistry, private readonly storage: StorageService) {}

  @Get("adapters")
  adapters(): unknown {
    return this.registry.list().map((adapter) => ({ id: adapter.id, label: adapter.label }));
  }

  @Get("voices")
  async voices(): Promise<unknown> {
    const adapters = this.registry.list();
    const out: Array<{ adapterId: string; adapterLabel: string; voices: unknown[] }> = [];
    for (const adapter of adapters) {
      try {
        const voices = await adapter.voices(builtinTtsContext);
        out.push({ adapterId: adapter.id, adapterLabel: adapter.label, voices: voices.slice(0, 200) });
      } catch {
        out.push({ adapterId: adapter.id, adapterLabel: adapter.label, voices: [] });
      }
    }
    return out;
  }

  @Post("synthesize")
  async synthesize(@Body() body: SynthesizeBody): Promise<unknown> {
    if (!body?.text?.trim()) throw new BadRequestException("text 不能为空");
    try {
      const adapter = resolveTts(this.registry, body.adapterId);
      const dir = this.storage.uploadDir();
      this.storage.ensureDir(dir);
      const result = await adapter.synthesize(body.text, {
        voiceId: body.voiceId || "default",
        speed: body.speed,
        emotion: body.emotion ?? "neutral",
        styleDegree: typeof body.styleDegree === "number" ? Math.max(0.5, Math.min(0.6, body.styleDegree)) : 0.55,
      }, { dir, basename: crypto.randomUUID() }, builtinTtsContext);
      const name = path.basename(result.audioPath);
      return {
        audioPath: `uploads/${name}`,
        url: `/api/files/uploads/${encodeURIComponent(name)}`,
        durationSec: result.durationSec,
        voiceId: result.voiceId,
      };
    } catch (err) {
      if (err instanceof BadRequestException) throw err;
      throw new BadRequestException(String((err as Error)?.message ?? err));
    }
  }
}

@Module({
  imports: [StorageModule],
  controllers: [TtsController],
})
export class TtsModule implements OnModuleInit {
  constructor(private readonly registry: TtsRegistry) {}

  onModuleInit(): void {
    // Project standard: indexTTS2 only (local, unified). Mock kept as internal safety fallback.
    this.registry.register(new MockTtsAdapter());
    this.registry.register(new IndexTts2Adapter());
  }
}
