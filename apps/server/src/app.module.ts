import { Module } from "@nestjs/common";
import { GpuResourceLockModule } from "./common/gpu-resource-lock.module";
import { SettingsModule } from "./config/settings.module";
import { DatabaseModule } from "./database/database.module";
import { JobsModule } from "./jobs/jobs.module";
import { RegistryModule } from "./registry/registry.module";
import { ProjectsModule } from "./projects/projects.module";
import { StorageModule } from "./storage/storage.module";
import { LlmModule } from "./llm/llm.module";
import { VideogenModule } from "./videogen/videogen.module";
import { TtsModule } from "./tts/tts.module";
import { RenderModule } from "./render/render.module";
import { PublishModule } from "./publish/publish.module";
import { PluginsModule } from "./plugins/plugins.module";
import { OrchestrationModule } from "./orchestration/orchestration.module";
import { MaterialsModule } from "./materials/materials.module";
import { ReferenceModule } from "./reference/reference.module";
import { MediaReviewModule } from "./review/review.module";
import { HealthController } from "./health/health.controller";
import { TasksController } from "./tasks/tasks.controller";

@Module({
  imports: [
    // infrastructure
    GpuResourceLockModule,
    SettingsModule,
    DatabaseModule,
    JobsModule,
    RegistryModule,
    // domains
    ProjectsModule,
    StorageModule,
    LlmModule,
    VideogenModule,
    TtsModule,
    RenderModule,
    PublishModule,
    PluginsModule,
    OrchestrationModule,
    MaterialsModule,
    ReferenceModule,
    MediaReviewModule,
  ],
  controllers: [HealthController, TasksController],
})
export class AppModule {}
