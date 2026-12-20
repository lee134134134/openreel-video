/**
 * Chat composer attachments.
 *
 * Images are uploaded to the server and later described by the vision model;
 * markdown/plain-text documents are read in the browser and inlined into the
 * chat message so any text model can use them.
 */
export interface ComposerAttachment {
  id: string;
  kind: "image" | "doc";
  filename: string;
  /** Server URL for uploaded images. */
  url?: string;
  /** Inline text for markdown/plain-text documents. */
  content?: string;
  byteSize: number;
}

export const MAX_DOC_BYTES = 20_000_000;

export const ATTACHMENT_ACCEPT =
  "image/png,image/jpeg,image/webp,image/gif,.md,.markdown,.txt,text/markdown,text/plain";

/** Classify a picked file; null means the type is not supported. */
export function attachmentKind(file: File): "image" | "doc" | null {
  if (file.type.startsWith("image/")) return "image";
  if (
    /\.(md|markdown|txt)$/i.test(file.name) ||
    file.type === "text/markdown" ||
    file.type === "text/plain"
  ) {
    return "doc";
  }
  return null;
}

/** Render attachments as extra chat context: docs inline, images by URL + vision text. */
export function buildAttachmentContext(
  attachments: ComposerAttachment[],
  descriptions: Record<string, string> = {},
): string {
  const blocks: string[] = [];
  for (const attachment of attachments) {
    if (attachment.kind === "doc") {
      // Inline the whole document. Article → video is a first-class product
      // path; silently keeping only the first 60k characters changed the
      // source material without telling the user.
      const content = attachment.content ?? "";
      blocks.push(`【附件：${attachment.filename}】\n${content}`);
      continue;
    }
    const description = descriptions[attachment.id]?.trim();
    const lines = [`【附件图片：${attachment.filename}】`, `地址：${attachment.url ?? ""}`];
    if (description) lines.push(`图片内容识别：${description}`);
    blocks.push(lines.join("\n"));
  }
  return blocks.join("\n\n");
}
