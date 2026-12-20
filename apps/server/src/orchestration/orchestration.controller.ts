import { Body, Controller, Post, Res } from "@nestjs/common";
import type { Response } from "express";
import { markLegacy } from "../common/legacy-api";
import { OrchestrationService, type OrchestrationInput } from "./orchestration.service";

/**
 * @deprecated Legacy planning lane (LangChain). Use the videogen endpoints:
 * `POST /api/videogen/plans` / `POST /api/videogen/scripts`.
 */
@Controller("orchestration")
export class OrchestrationController {
  constructor(private readonly orchestration: OrchestrationService) {}

  @Post("plan")
  async plan(
    @Body() body: OrchestrationInput,
    @Res({ passthrough: true }) res: Response,
  ) {
    markLegacy(res, "/api/videogen/plans");
    return this.orchestration.run(body);
  }

  @Post("storyboard")
  async storyboard(
    @Body() body: OrchestrationInput,
    @Res({ passthrough: true }) res: Response,
  ) {
    markLegacy(res, "/api/videogen/scripts");
    const storyboard = await this.orchestration.generateStoryboard(body);
    return { storyboard };
  }

  @Post("self-check")
  async selfCheck(
    @Body() body: OrchestrationInput,
    @Res({ passthrough: true }) res: Response,
  ) {
    markLegacy(res, "/api/videogen/jobs/:id/eval");
    const result = await this.orchestration.run(body);
    return result.report;
  }
}
