# HTML Slide Spec 1.0 (prototype)

This is a constrained, versioned rendering contract for the PPT digital-human
workflow. It is a prototype and is **not** a claim that the current PPT job
pipeline exports HTML frames or video from this renderer.

## Canonical input

`apps/web/src/services/html-slide-spec.ts` converts the existing `PptDeck` and
an optional presenter corner into `HtmlSlideSpec` version `1.0`. Preview and
future export must consume this same object; neither may reinterpret raw
Markdown independently.

- Templates: `openreel-editorial-v1`; allowlisted slide layouts only.
- Viewports: 16:9 = 1280×720, 9:16 = 720×1280, 1:1 = 960×960, 4:5 = 864×1080.
- Safe area: fixed 8% on each edge. Presenter position is restricted to the four
  corners, with content width reserved on the corresponding side.
- Fonts: `system-cjk-v1` uses local system/CJK fallbacks (PingFang SC, Noto Sans
  CJK SC, Microsoft YaHei, then sans-serif); no font is downloaded or embedded.
- Content limits: 1–30 slides; stable unique IDs; title ≤32 characters; at most
  four bullets, each ≤48 characters; narration ≤10,000 characters; duration
  1–120 seconds. These are structural limits, not a proof of pixel-level fit.
- Presenter: corner placeholder only in this prototype. It accepts no image URL,
  HTML, CSS, script, or arbitrary asset path.
- Resources/security: generated document has no scripts, images, remote
  stylesheet/font, or network capability. Text is HTML-escaped. The only style
  content is a fixed renderer-owned stylesheet; input never contributes CSS.
- Motion: version 1.0 is static; animations and transitions are not supported.

## Prototype boundary and gates

`renderHtmlSlideDocument()` is deterministic for the same valid spec and emits a
standalone, script-free document. Unit tests cover dimensions, escaping,
allowlists, input limits and byte-identical output. This does **not** establish
browser font parity, actual text overflow, corner non-overlap at rendered pixel
level, or HTML-to-frame/video export. Those require a real browser/rendering
environment and fixed-deck visual/ffprobe evidence. Until then, do not enable
HTML export as a production mode and do not silently substitute a slideshow
video.
