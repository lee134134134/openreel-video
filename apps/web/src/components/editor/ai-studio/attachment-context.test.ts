import { describe, expect, it } from "vitest";
import { buildAttachmentContext, type ComposerAttachment } from "./attachment-context";

const doc = (content: string): ComposerAttachment => ({
  id: "doc-1",
  kind: "doc",
  filename: "brief.md",
  content,
  byteSize: content.length,
});

const image = (url: string): ComposerAttachment => ({
  id: "image-1",
  kind: "image",
  filename: "shot.png",
  url,
  byteSize: 10,
});

describe("buildAttachmentContext", () => {
  it("returns an empty string without attachments", () => {
    expect(buildAttachmentContext([])).toBe("");
  });

  it("inlines markdown documents under a filename header", () => {
    const context = buildAttachmentContext([doc("# 标题\n正文内容")]);
    expect(context).toContain("【附件：brief.md】");
    expect(context).toContain("# 标题\n正文内容");
  });

  it("keeps oversized documents intact instead of silently clipping them", () => {
    const content = "x".repeat(60_001);
    const context = buildAttachmentContext([doc(content)]);
    expect(context).toContain(content);
    expect(context).not.toContain("已截断");
  });

  it("includes uploaded image urls and their vision descriptions", () => {
    const context = buildAttachmentContext([image("/api/files/uploads/a.png")], {
      "image-1": "一只红色的小狗",
    });
    expect(context).toContain("【附件图片：shot.png】");
    expect(context).toContain("地址：/api/files/uploads/a.png");
    expect(context).toContain("图片内容识别：一只红色的小狗");
  });

  it("omits the description line when recognition failed", () => {
    const context = buildAttachmentContext([image("/api/files/uploads/a.png")]);
    expect(context).not.toContain("图片内容识别");
  });

  it("keeps attachments in the order they were added", () => {
    const context = buildAttachmentContext([doc("先文档"), image("/api/files/uploads/a.png")]);
    expect(context.indexOf("【附件：brief.md】")).toBeLessThan(context.indexOf("【附件图片：shot.png】"));
  });
});
