import { Global, Module } from "@nestjs/common";
import { GpuResourceLockService } from "./gpu-resource-lock.service";

@Global()
@Module({
  providers: [GpuResourceLockService],
  exports: [GpuResourceLockService],
})
export class GpuResourceLockModule {}
