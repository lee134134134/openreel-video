import { Body, Controller, Delete, Get, Param, Patch, Post, Query } from "@nestjs/common";
import type { CreateMediaReviewItemInput, UpdateMediaReviewItemInput } from "@openreel/plugin-sdk";
import { MediaReviewService } from "./review.service";

@Controller("review")
export class MediaReviewController {
  constructor(private readonly review: MediaReviewService) {}

  @Get("items")
  list(
    @Query("targetType") targetType: string,
    @Query("targetId") targetId: string,
    @Query("round") round?: string,
  ) {
    const parsedRound = round !== undefined && round !== "" ? Number(round) : undefined;
    return this.review.list({
      targetType,
      targetId,
      round: parsedRound,
    });
  }

  @Post("items")
  create(@Body() body: CreateMediaReviewItemInput) {
    return this.review.create(body);
  }

  @Patch("items/:id")
  update(@Param("id") id: string, @Body() body: UpdateMediaReviewItemInput) {
    return this.review.update(id, body);
  }

  @Delete("items/:id")
  remove(@Param("id") id: string) {
    return this.review.remove(id);
  }

  @Post("mark-fixed")
  markFixed(@Body() body: { targetType: string; targetId: string; round?: number }) {
    return this.review.markAllFixed(body);
  }
}
