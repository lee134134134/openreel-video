import { Global, Module } from "@nestjs/common";
import { GenerationJobsService } from "./generation-jobs.service";

@Global()
@Module({
  providers: [GenerationJobsService],
  exports: [GenerationJobsService],
})
export class JobsModule {}
