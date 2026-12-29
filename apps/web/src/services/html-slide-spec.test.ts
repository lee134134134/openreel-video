import { describe, expect, it } from "vitest";
import {
  createHtmlSlideSpec,
  renderHtmlSlideDocument,
  validateHtmlSlideSpec,
} from "./html-slide-spec";
import type { PptDeck } from "./server-ai/ppt";

const deck: PptDeck = {
  version: "1.0",
  title: "AI 落地路线",
  theme: "editorial",
  aspectRatio: "16:9",
  slides: [
    {
      id: "s-1",
      layout: "cover",
      title: "安全地交付",
      bullets: ["先验证，再导出"],
      narration: "演示稿的讲解备注。",
      durationSec: 8,
    },
  ],
};

describe("HTML slide spec prototype", () => {
  it("creates a versioned fixed-viewport spec with constrained presenter placement", () => {
    const spec = createHtmlSlideSpec(deck, { position: "right-bottom", label: "讲解员" });
    expect(spec).toMatchObject({
      version: "1.0",
      templateSet: "openreel-editorial-v1",
      fontFallback: "system-cjk-v1",
      width: 1280,
      height: 720,
      safeAreaPercent: { top: 8, right: 8, bottom: 8, left: 8 },
      presenter: { position: "right-bottom", label: "讲解员" },
    });
    expect(validateHtmlSlideSpec(spec)).toEqual([]);
  });

  it("renders byte-identical standalone HTML without script or external resources", () => {
    const spec = createHtmlSlideSpec(deck);
    const first = renderHtmlSlideDocument(spec);
    expect(renderHtmlSlideDocument(spec)).toBe(first);
    expect(first).toContain('@page { size: 1280px 720px; margin: 0; }');
    expect(first).toContain("default-src 'none'");
    expect(first).not.toMatch(/<script\b|<img\b|https?:\/\//i);
  });

  it("escapes all deck text and does not interpret HTML-looking narration", () => {
    const unsafeDeck = {
      ...deck,
      title: `<img src=x onerror="alert(1)">`,
      slides: [{
        ...deck.slides[0],
        title: `<script>alert(1)</script>`,
        bullets: [`javascript:alert("x")`],
        narration: `<iframe src="file:///secret">`,
      }],
    } as PptDeck;
    const html = renderHtmlSlideDocument(createHtmlSlideSpec(unsafeDeck));
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
    expect(html).toContain("&lt;iframe src=&quot;file:///secret&quot;&gt;");
    expect(html).not.toMatch(/<script\b|<img\b|<iframe\b/i);
  });

  it("rejects duplicated ids, unsupported layouts, unsafe presenter positions and oversized content", () => {
    const spec = createHtmlSlideSpec(deck);
    expect(() => createHtmlSlideSpec(deck, { position: "center" as never })).toThrow(
      "Unsupported presenter corner position",
    );
    const invalid = {
      ...spec,
      presenter: { position: "center" as never, label: "主持人" },
      slides: [
        { ...spec.slides[0], id: "same", layout: "unknown" as never, title: "x".repeat(33) },
        { ...spec.slides[0], id: "same", bullets: ["x".repeat(49)] },
      ],
    };
    const issues = validateHtmlSlideSpec(invalid);
    expect(issues.map((issue) => issue.code)).toContain("duplicate");
    expect(issues.some((issue) => issue.path === "presenter.position")).toBe(true);
    expect(issues.some((issue) => issue.path === "slides.0.layout")).toBe(true);
    expect(issues.some((issue) => issue.path === "slides.0.title")).toBe(true);
    expect(issues.some((issue) => issue.path === "slides.1.bullets")).toBe(true);
    expect(() => renderHtmlSlideDocument(invalid)).toThrow(/Invalid HTML slide spec/);
  });

  it("rejects mismatched dimensions and unsupported spec version", () => {
    const spec = createHtmlSlideSpec(deck);
    const invalid = { ...spec, version: "2.0" as never, width: 720 };
    expect(validateHtmlSlideSpec(invalid).map((issue) => issue.path)).toEqual(
      expect.arrayContaining(["version", "viewport"]),
    );
  });
});
