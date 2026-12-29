import type { PptDeck, PptLayout, PptPresenterPosition } from "./server-ai/ppt";

export const HTML_SLIDE_SPEC_VERSION = "1.0" as const;
export const HTML_SLIDE_TEMPLATE_SET = "openreel-editorial-v1" as const;
export const HTML_SLIDE_FONT_FALLBACK = "system-cjk-v1" as const;

const VIEWPORTS = {
  "16:9": { width: 1280, height: 720 },
  "9:16": { width: 720, height: 1280 },
  "1:1": { width: 960, height: 960 },
  "4:5": { width: 864, height: 1080 },
} as const;

const LAYOUTS = new Set<PptLayout>([
  "cover",
  "bullets",
  "three_cards",
  "split_left_right",
  "hero_quote",
  "closing",
]);
const PRESENTER_POSITIONS = new Set<PptPresenterPosition>([
  "left-top",
  "right-top",
  "left-bottom",
  "right-bottom",
]);

export interface HtmlSlideSpec {
  version: typeof HTML_SLIDE_SPEC_VERSION;
  templateSet: typeof HTML_SLIDE_TEMPLATE_SET;
  fontFallback: typeof HTML_SLIDE_FONT_FALLBACK;
  title: string;
  aspectRatio: keyof typeof VIEWPORTS;
  width: number;
  height: number;
  safeAreaPercent: { top: 8; right: 8; bottom: 8; left: 8 };
  presenter?: { position: PptPresenterPosition; label: string };
  slides: Array<{
    id: string;
    layout: PptLayout;
    title: string;
    bullets: string[];
    narration: string;
    durationSec: number;
  }>;
}

export interface HtmlSlideSpecIssue {
  path: string;
  code: "invalid" | "unsupported" | "duplicate";
  message: string;
}

export function createHtmlSlideSpec(
  deck: PptDeck,
  presenter?: { position: PptPresenterPosition; label?: string },
): HtmlSlideSpec {
  const viewport = VIEWPORTS[deck.aspectRatio];
  if (!viewport) throw new Error("Unsupported slide aspect ratio");
  if (presenter && !PRESENTER_POSITIONS.has(presenter.position)) {
    throw new Error("Unsupported presenter corner position");
  }
  const spec: HtmlSlideSpec = {
    version: HTML_SLIDE_SPEC_VERSION,
    templateSet: HTML_SLIDE_TEMPLATE_SET,
    fontFallback: HTML_SLIDE_FONT_FALLBACK,
    title: cleanText(deck.title),
    aspectRatio: deck.aspectRatio,
    ...viewport,
    safeAreaPercent: { top: 8, right: 8, bottom: 8, left: 8 },
    ...(presenter
      ? { presenter: { position: presenter.position, label: cleanText(presenter.label || "数字人").slice(0, 12) } }
      : {}),
    slides: Array.isArray(deck.slides)
      ? deck.slides.map((slide) => ({
          id: String(slide.id ?? ""),
          layout: slide.layout,
          title: cleanText(slide.title),
          bullets: Array.isArray(slide.bullets) ? slide.bullets.map(cleanText) : [],
          narration: cleanText(slide.narration),
          durationSec: slide.durationSec,
        }))
      : [],
  };
  const issues = validateHtmlSlideSpec(spec);
  if (issues.length) throw new Error(issues.map((issue) => `${issue.path}: ${issue.message}`).join("; "));
  return spec;
}

export function validateHtmlSlideSpec(spec: HtmlSlideSpec): HtmlSlideSpecIssue[] {
  const issues: HtmlSlideSpecIssue[] = [];
  if (spec.version !== HTML_SLIDE_SPEC_VERSION) {
    issues.push({ path: "version", code: "unsupported", message: "Unsupported slide spec version" });
  }
  if (spec.templateSet !== HTML_SLIDE_TEMPLATE_SET) {
    issues.push({ path: "templateSet", code: "unsupported", message: "Unsupported template set" });
  }
  if (spec.fontFallback !== HTML_SLIDE_FONT_FALLBACK) {
    issues.push({ path: "fontFallback", code: "unsupported", message: "Unsupported font fallback policy" });
  }
  const viewport = VIEWPORTS[spec.aspectRatio];
  if (!viewport || viewport.width !== spec.width || viewport.height !== spec.height) {
    issues.push({ path: "viewport", code: "invalid", message: "Viewport does not match the aspect ratio preset" });
  }
  if (!spec.title.trim() || spec.title.length > 80) {
    issues.push({ path: "title", code: "invalid", message: "Deck title must contain 1–80 characters" });
  }
  if (spec.safeAreaPercent.top !== 8 || spec.safeAreaPercent.right !== 8 ||
      spec.safeAreaPercent.bottom !== 8 || spec.safeAreaPercent.left !== 8) {
    issues.push({ path: "safeAreaPercent", code: "unsupported", message: "Only the version 1.0 fixed 8% safe area is supported" });
  }
  if (spec.presenter && !PRESENTER_POSITIONS.has(spec.presenter.position)) {
    issues.push({ path: "presenter.position", code: "invalid", message: "Presenter must use a supported corner position" });
  }
  if (spec.slides.length < 1 || spec.slides.length > 30) {
    issues.push({ path: "slides", code: "invalid", message: "Deck must contain 1–30 slides" });
  }
  const ids = new Set<string>();
  spec.slides.forEach((slide, index) => {
    const path = `slides.${index}`;
    if (!/^[\w.-]{1,80}$/.test(slide.id)) {
      issues.push({ path: `${path}.id`, code: "invalid", message: "Slide id must be a stable, safe identifier" });
    } else if (ids.has(slide.id)) {
      issues.push({ path: `${path}.id`, code: "duplicate", message: "Slide ids must be unique" });
    }
    ids.add(slide.id);
    if (!LAYOUTS.has(slide.layout)) {
      issues.push({ path: `${path}.layout`, code: "unsupported", message: "Unsupported slide layout" });
    }
    if (!slide.title.trim() || slide.title.length > 32) {
      issues.push({ path: `${path}.title`, code: "invalid", message: "Slide title must contain 1–32 characters" });
    }
    if (slide.bullets.length > 4 || slide.bullets.some((bullet) => !bullet.trim() || bullet.length > 48)) {
      issues.push({ path: `${path}.bullets`, code: "invalid", message: "Use at most 4 non-empty bullets of at most 48 characters" });
    }
    if (slide.narration.length > 10_000) {
      issues.push({ path: `${path}.narration`, code: "invalid", message: "Narration exceeds the 10,000 character limit" });
    }
    if (!Number.isFinite(slide.durationSec) || slide.durationSec < 1 || slide.durationSec > 120) {
      issues.push({ path: `${path}.durationSec`, code: "invalid", message: "Slide duration must be between 1 and 120 seconds" });
    }
  });
  return issues;
}

/** Returns a standalone, script-free HTML document using only the versioned spec. */
export function renderHtmlSlideDocument(spec: HtmlSlideSpec): string {
  const issues = validateHtmlSlideSpec(spec);
  if (issues.length) throw new Error(`Invalid HTML slide spec: ${issues.map((issue) => issue.path).join(", ")}`);
  const position = spec.presenter?.position;
  const slides = spec.slides.map((slide, index) => {
    const bullets = slide.bullets.map((bullet) => `<li>${escapeHtml(bullet)}</li>`).join("");
    const presenter = spec.presenter
      ? `<aside class="presenter presenter--${spec.presenter.position}" aria-label="${escapeHtml(spec.presenter.label)}">${escapeHtml(spec.presenter.label)}</aside>`
      : "";
    return `<section class="slide slide--${slide.layout}${position ? ` has-presenter presenter-at-${position}` : ""}" data-slide-id="${escapeHtml(slide.id)}" data-duration-sec="${slide.durationSec}" aria-label="第 ${index + 1} 页：${escapeHtml(slide.title)}"><div class="slide__content"><p class="deck-title">${escapeHtml(spec.title)}</p><h1>${escapeHtml(slide.title)}</h1>${bullets ? `<ul>${bullets}</ul>` : ""}</div>${presenter}<p class="sr-only">${escapeHtml(slide.narration)}</p></section>`;
  }).join("\n");
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src 'none'; font-src 'none'; script-src 'none'; connect-src 'none'">
<title>${escapeHtml(spec.title)}</title>
<style>
@page { size: ${spec.width}px ${spec.height}px; margin: 0; }
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; background: #101827; color: #f7f8fb; font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Noto Sans CJK SC", "Microsoft YaHei", sans-serif; }
.slide { position: relative; width: ${spec.width}px; height: ${spec.height}px; overflow: hidden; padding: ${spec.height * 0.08}px ${spec.width * 0.08}px; page-break-after: always; background: #101827; }
.slide__content { position: relative; z-index: 1; width: 100%; max-height: 100%; }
.has-presenter.presenter-at-right-bottom .slide__content, .has-presenter.presenter-at-right-top .slide__content { width: 68%; }
.has-presenter.presenter-at-left-bottom .slide__content, .has-presenter.presenter-at-left-top .slide__content { width: 68%; margin-left: 32%; }
.deck-title { margin: 0 0 22px; color: #8fb7ff; font-size: 18px; letter-spacing: .04em; }
h1 { margin: 0 0 28px; font-size: 48px; line-height: 1.16; font-weight: 720; overflow-wrap: anywhere; }
ul { margin: 0; padding-left: 1.1em; font-size: 28px; line-height: 1.42; }
li { margin: 0 0 12px; overflow-wrap: anywhere; }
.presenter { position: absolute; z-index: 2; width: 24%; height: 24%; min-height: 120px; display: grid; place-items: center; border: 2px solid #7595c8; border-radius: 20px; background: #23334d; color: #d7e5ff; font-size: 20px; }
.presenter--right-bottom { right: 8%; bottom: 8%; }
.presenter--right-top { right: 8%; top: 8%; }
.presenter--left-bottom { left: 8%; bottom: 8%; }
.presenter--left-top { left: 8%; top: 8%; }
.sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0,0,0,0); white-space: nowrap; border: 0; }
</style>
</head>
<body><main class="deck" data-spec-version="${spec.version}" data-template-set="${spec.templateSet}" data-font-fallback="${spec.fontFallback}" data-aspect-ratio="${spec.aspectRatio}">${slides}</main></body>
</html>`;
}

function cleanText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}
