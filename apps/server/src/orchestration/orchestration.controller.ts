import { Body, Controller, Post } from "@nestjs/common";
import { OrchestrationService, type OrchestrationInput } from "./orchestration.service";

@Controller("orchestration")
export class OrchestrationController {
  constructor(private readonly orchestration: OrchestrationService) {}

  @Post("plan")
  async plan(@Body() body: OrchestrationInput) {
    return this.orchestration.run(body);
  }

  @Post("storyboard")
  async storyboard(@Body() body: OrchestrationInput) {
    const storyboard = await this.orchestration.generateStoryboard(body);
    return { storyboard };
  }

  @Post("self-check")
  async selfCheck(@Body() body: OrchestrationInput) {
    const result = await this.orchestration.run(body);
    return result.report;
  }
}
