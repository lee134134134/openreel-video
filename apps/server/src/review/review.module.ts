import { Module } from "@nestjs/common";
import { DatabaseModule } from "../database/database.module";
import { MediaReviewController } from "./review.controller";
import { MediaReviewService } from "./review.service";

@Module({
  imports: [DatabaseModule],
  controllers: [MediaReviewController],
  providers: [MediaReviewService],
  exports: [MediaReviewService],
})
export class MediaReviewModule {}
