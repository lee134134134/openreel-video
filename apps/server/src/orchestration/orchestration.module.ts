import { Module } from "@nestjs/common";
import { LlmModule } from "../llm/llm.module";
import { OrchestrationController } from "./orchestration.controller";
import { OrchestrationService } from "./orchestration.service";

@Module({
  imports: [LlmModule],
  controllers: [OrchestrationController],
  providers: [OrchestrationService],
  exports: [OrchestrationService],
})
export class OrchestrationModule {}
