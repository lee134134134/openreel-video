import type { AvatarStyle, FaceSignals } from "./avatar-model";
import { clamp01 } from "./avatar-model";

/**
 * Premium 2-D cartoon presenter drawn with canvas primitives.
 *
 * Deliberately stylised (the presenter is replaced by an avatar), but the
 * proportions, lighting and micro-expression mapping stay restrained so the
 * result reads as a designed broadcast character, not a sticker.
 */
export function renderAvatar(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  style: AvatarStyle,
  face: FaceSignals,
  timeMs: number,
): void {
  const w = Math.max(2, width);
  const h = Math.max(2, height);
  ctx.save();
  ctx.clearRect(0, 0, w, h);

  drawStudioBackdrop(ctx, w, h, style, timeMs);

  const cx = w * 0.5;
  const headR = Math.min(w, h) * 0.165;
  const headCY = h * 0.415;
  const breathe = Math.sin(timeMs / 3200) * h * 0.004;
  const shiftX = face.headX * headR * 0.10;
  const shiftY = face.headY * headR * 0.07 + breathe;
  const yawShift = face.yaw * headR * 0.075;
  const pitchShift = -face.pitch * headR * 0.055;

  drawShoulders(ctx, w, h, style, cx + shiftX * 0.5, breathe);

  ctx.save();
  ctx.translate(cx + shiftX, headCY + shiftY);
  ctx.rotate(face.roll * 0.09);
  const squash = 1 - Math.abs(face.yaw) * 0.035;
  ctx.scale(squash, 1 + Math.abs(face.yaw) * 0.012);

  drawHairBack(ctx, headR, style);
  drawNeck(ctx, headR, style);
  drawHeadShape(ctx, headR, style);
  drawEars(ctx, headR, style, yawShift);
  drawFaceFeatures(ctx, headR, style, face, yawShift, pitchShift);
  drawHairFront(ctx, headR, style, timeMs);
  drawRimLight(ctx, headR, style, face.yaw);

  ctx.restore();
  drawVignette(ctx, w, h);
  ctx.restore();
}

function drawStudioBackdrop(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  style: AvatarStyle,
  timeMs: number,
): void {
  const sky = ctx.createLinearGradient(0, 0, 0, h);
  sky.addColorStop(0, style.bgTop);
  sky.addColorStop(1, style.bgBottom);
  ctx.fillStyle = sky;
  ctx.fillRect(0, 0, w, h);

  // Soft key light, slightly drifting, like a studio softbox.
  const drift = Math.sin(timeMs / 6000) * w * 0.02;
  const key = ctx.createRadialGradient(w * 0.32 + drift, h * 0.18, 0, w * 0.32, h * 0.18, h * 0.72);
  key.addColorStop(0, "rgba(255,244,226,0.24)");
  key.addColorStop(0.55, "rgba(255,236,208,0.05)");
  key.addColorStop(1, "rgba(0,0,0,0)");
  ctx.fillStyle = key;
  ctx.fillRect(0, 0, w, h);

  // Out-of-focus practical lights: bokeh, no text or logos.
  const bokeh = [
    { x: 0.14, y: 0.24, r: 0.030, a: 0.16 },
    { x: 0.86, y: 0.19, r: 0.022, a: 0.12 },
    { x: 0.78, y: 0.34, r: 0.014, a: 0.10 },
    { x: 0.22, y: 0.10, r: 0.009, a: 0.12 },
  ];
  for (const light of bokeh) {
    const radius = Math.min(w, h) * light.r;
    const glow = ctx.createRadialGradient(w * light.x, h * light.y, 0, w * light.x, h * light.y, radius);
    glow.addColorStop(0, `rgba(255,241,214,${light.a})`);
    glow.addColorStop(1, "rgba(255,241,214,0)");
    ctx.fillStyle = glow;
    ctx.beginPath();
    ctx.arc(w * light.x, h * light.y, radius, 0, Math.PI * 2);
    ctx.fill();
  }

  // Floor shadow under the presenter.
  const floor = ctx.createRadialGradient(w * 0.5, h * 0.92, 0, w * 0.5, h * 0.92, w * 0.38);
  floor.addColorStop(0, "rgba(0,0,0,0.38)");
  floor.addColorStop(1, "rgba(0,0,0,0)");
  ctx.fillStyle = floor;
  ctx.fillRect(0, h * 0.62, w, h * 0.38);
}

function drawShoulders(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  style: AvatarStyle,
  cx: number,
  breathe: number,
): void {
  const top = h * 0.615 + breathe;
  const halfWidth = w * 0.33;
  const shoulder = ctx.createLinearGradient(cx - halfWidth, top, cx + halfWidth, h);
  shoulder.addColorStop(0, style.shirtShade);
  shoulder.addColorStop(0.42, style.shirt);
  shoulder.addColorStop(1, style.shirtShade);
  ctx.fillStyle = shoulder;
  ctx.beginPath();
  ctx.moveTo(cx - halfWidth, h);
  ctx.bezierCurveTo(cx - halfWidth * 0.96, top + h * 0.055, cx - w * 0.14, top - h * 0.015, cx - w * 0.055, top);
  ctx.lineTo(cx + w * 0.055, top);
  ctx.bezierCurveTo(cx + w * 0.14, top - h * 0.015, cx + halfWidth * 0.96, top + h * 0.055, cx + halfWidth, h);
  ctx.closePath();
  ctx.fill();

  // Inner shirt / collar.
  ctx.fillStyle = style.inner;
  ctx.beginPath();
  ctx.moveTo(cx - w * 0.048, top);
  ctx.lineTo(cx + w * 0.048, top);
  ctx.lineTo(cx + w * 0.022, h);
  ctx.lineTo(cx - w * 0.022, h);
  ctx.closePath();
  ctx.fill();

  // Lapels.
  ctx.fillStyle = "rgba(0,0,0,0.18)";
  ctx.beginPath();
  ctx.moveTo(cx - w * 0.055, top);
  ctx.lineTo(cx - w * 0.005, top + h * 0.16);
  ctx.lineTo(cx - w * 0.085, h * 0.79);
  ctx.lineTo(cx - w * 0.16, top + h * 0.10);
  ctx.closePath();
  ctx.fill();
  ctx.beginPath();
  ctx.moveTo(cx + w * 0.055, top);
  ctx.lineTo(cx + w * 0.005, top + h * 0.16);
  ctx.lineTo(cx + w * 0.085, h * 0.79);
  ctx.lineTo(cx + w * 0.16, top + h * 0.10);
  ctx.closePath();
  ctx.fill();
}

function drawNeck(ctx: CanvasRenderingContext2D, headR: number, style: AvatarStyle): void {
  const neck = ctx.createLinearGradient(-headR * 0.3, headR * 0.6, headR * 0.3, headR * 1.5);
  neck.addColorStop(0, style.skinShade);
  neck.addColorStop(0.5, style.skin);
  neck.addColorStop(1, style.skinShade);
  ctx.fillStyle = neck;
  ctx.beginPath();
  ctx.moveTo(-headR * 0.34, headR * 0.55);
  ctx.lineTo(headR * 0.34, headR * 0.55);
  ctx.lineTo(headR * 0.42, headR * 1.55);
  ctx.lineTo(-headR * 0.42, headR * 1.55);
  ctx.closePath();
  ctx.fill();
  ctx.fillStyle = "rgba(0,0,0,0.16)";
  ctx.beginPath();
  ctx.ellipse(0, headR * 0.62, headR * 0.36, headR * 0.13, 0, 0, Math.PI * 2);
  ctx.fill();
}

function drawHairBack(ctx: CanvasRenderingContext2D, headR: number, style: AvatarStyle): void {
  if (style.hairStyle === "short") return;
  const length = style.hairStyle === "long" ? headR * 2.0 : headR * 1.25;
  ctx.fillStyle = style.hairShade;
  ctx.beginPath();
  ctx.ellipse(0, headR * 0.18, headR * 1.02, length, 0, 0, Math.PI * 2);
  ctx.fill();
}

function drawHeadShape(ctx: CanvasRenderingContext2D, headR: number, style: AvatarStyle): void {
  const skin = ctx.createRadialGradient(-headR * 0.25, -headR * 0.3, headR * 0.1, 0, 0, headR * 1.15);
  skin.addColorStop(0, "#FFF2E4");
  skin.addColorStop(0.35, style.skin);
  skin.addColorStop(1, style.skinShade);
  ctx.fillStyle = skin;
  ctx.beginPath();
  ctx.ellipse(0, 0, headR * 0.84, headR * 1.0, 0, 0, Math.PI * 2);
  ctx.fill();

  // Jawline shade.
  ctx.fillStyle = "rgba(150,90,60,0.10)";
  ctx.beginPath();
  ctx.ellipse(0, headR * 0.55, headR * 0.55, headR * 0.30, 0, 0, Math.PI);
  ctx.fill();
}

function drawEars(
  ctx: CanvasRenderingContext2D,
  headR: number,
  style: AvatarStyle,
  yawShift: number,
): void {
  for (const side of [-1, 1]) {
    const visible = side < 0 ? 0.55 + yawShift / headR * 0.8 : 0.55 - yawShift / headR * 0.8;
    ctx.fillStyle = style.skinShade;
    ctx.globalAlpha = Math.max(0.3, Math.min(1, visible));
    ctx.beginPath();
    ctx.ellipse(side * headR * 0.82, headR * 0.06, headR * 0.13, headR * 0.22, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.globalAlpha = 1;
  }
}

function drawFaceFeatures(
  ctx: CanvasRenderingContext2D,
  headR: number,
  style: AvatarStyle,
  face: FaceSignals,
  yawShift: number,
  pitchShift: number,
): void {
  const eyeY = -headR * 0.13 + pitchShift * 0.6;
  const eyeDX = headR * 0.33;
  const featureShift = yawShift * 0.75;

  // Cheeks.
  ctx.fillStyle = style.blush;
  ctx.globalAlpha = 0.16 + face.smile * 0.18;
  ctx.beginPath();
  ctx.ellipse(-headR * 0.5 + featureShift, headR * 0.24, headR * 0.20, headR * 0.12, 0, 0, Math.PI * 2);
  ctx.ellipse(headR * 0.5 + featureShift, headR * 0.24, headR * 0.20, headR * 0.12, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.globalAlpha = 1;

  drawEye(ctx, -eyeDX + featureShift, eyeY, headR, face.blinkLeft, -1, face.yaw);
  drawEye(ctx, eyeDX + featureShift, eyeY, headR, face.blinkRight, 1, face.yaw);

  // Brows.
  ctx.strokeStyle = style.hairShade;
  ctx.lineWidth = headR * 0.055;
  ctx.lineCap = "round";
  for (const side of [-1, 1]) {
    const browY = eyeY - headR * 0.33 - face.browRaise * headR * 0.07;
    const x = side * eyeDX + featureShift;
    ctx.beginPath();
    ctx.moveTo(x - side * headR * 0.17, browY - face.browRaise * headR * 0.02);
    ctx.quadraticCurveTo(x, browY - headR * 0.07 - face.browRaise * headR * 0.03, x + side * headR * 0.16, browY);
    ctx.stroke();
  }

  // Nose.
  ctx.strokeStyle = "rgba(120,70,55,0.55)";
  ctx.lineWidth = headR * 0.035;
  ctx.beginPath();
  ctx.moveTo(featureShift * 1.15, eyeY + headR * 0.15);
  ctx.quadraticCurveTo(featureShift * 1.2 + headR * 0.03, eyeY + headR * 0.31, featureShift * 1.05 + headR * 0.07, eyeY + headR * 0.32);
  ctx.stroke();

  drawMouth(ctx, headR, face, featureShift);
}

function drawEye(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  headR: number,
  blink: number,
  side: -1 | 1,
  yaw: number,
): void {
  const open = 1 - clamp01(blink);
  const eyeW = headR * 0.17;
  const eyeH = headR * 0.115 * Math.max(0.06, open);
  ctx.save();
  ctx.translate(x, y);

  if (open < 0.14) {
    ctx.strokeStyle = "#3A2A24";
    ctx.lineWidth = headR * 0.035;
    ctx.lineCap = "round";
    ctx.beginPath();
    ctx.moveTo(-eyeW, 0);
    ctx.quadraticCurveTo(0, headR * 0.05, eyeW, 0);
    ctx.stroke();
    ctx.restore();
    return;
  }

  // Sclera.
  ctx.fillStyle = "#FBF7F2";
  ctx.beginPath();
  ctx.ellipse(0, 0, eyeW, eyeH, 0, 0, Math.PI * 2);
  ctx.fill();

  // Iris + pupil, shifted slightly by yaw.
  const irisX = yaw * headR * 0.035 + side * headR * 0.008;
  ctx.fillStyle = "#4A2D25";
  ctx.beginPath();
  ctx.arc(irisX, -eyeH * 0.05, eyeH * 0.72, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = "#1A1210";
  ctx.beginPath();
  ctx.arc(irisX, -eyeH * 0.05, eyeH * 0.34, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = "rgba(255,255,255,0.9)";
  ctx.beginPath();
  ctx.arc(irisX - eyeH * 0.22, -eyeH * 0.26, eyeH * 0.14, 0, Math.PI * 2);
  ctx.fill();

  // Upper lash line.
  ctx.strokeStyle = "#2A1B17";
  ctx.lineWidth = headR * 0.028;
  ctx.beginPath();
  ctx.ellipse(0, 0, eyeW, eyeH, 0, Math.PI * 1.02, Math.PI * 1.98);
  ctx.stroke();

  ctx.restore();
}

function drawMouth(
  ctx: CanvasRenderingContext2D,
  headR: number,
  face: FaceSignals,
  featureShift: number,
): void {
  const cx = featureShift * 0.9;
  const cy = headR * 0.42;
  const width = headR * (0.30 + face.smile * 0.06);
  const open = clamp01(face.jawOpen) * headR * 0.34 + face.mouthPucker * headR * 0.05;
  const lip = "#8C4B4B";
  const lipDark = "#6E3638";

  if (open < headR * 0.035) {
    ctx.strokeStyle = lip;
    ctx.lineWidth = headR * 0.045;
    ctx.lineCap = "round";
    const cornerLift = face.smile * headR * 0.075;
    ctx.beginPath();
    ctx.moveTo(cx - width, cy - cornerLift * 0.35);
    ctx.quadraticCurveTo(cx, cy + face.smile * headR * 0.06, cx + width, cy - cornerLift * 0.35);
    ctx.stroke();
    return;
  }

  // Open mouth: dark interior, teeth on top, tongue at the bottom.
  ctx.fillStyle = lipDark;
  ctx.beginPath();
  ctx.ellipse(cx, cy, width, open, 0, 0, Math.PI * 2);
  ctx.fill();

  ctx.save();
  ctx.beginPath();
  ctx.ellipse(cx, cy, width, open, 0, 0, Math.PI * 2);
  ctx.clip();
  ctx.fillStyle = "#F6F1E9";
  ctx.fillRect(cx - width, cy - open, width * 2, Math.max(2, open * 0.55));
  ctx.fillStyle = "#C9737A";
  ctx.beginPath();
  ctx.ellipse(cx, cy + open * 0.72, width * 0.62, open * 0.42, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();

  ctx.strokeStyle = lip;
  ctx.lineWidth = headR * 0.035;
  ctx.beginPath();
  ctx.ellipse(cx, cy, width, open, 0, 0, Math.PI * 2);
  ctx.stroke();

  // A touch of lip highlight.
  ctx.fillStyle = "rgba(255,220,210,0.5)";
  ctx.beginPath();
  ctx.ellipse(cx - width * 0.25, cy + open * 0.75, width * 0.25, open * 0.12, 0, 0, Math.PI * 2);
  ctx.fill();
}

function drawHairFront(
  ctx: CanvasRenderingContext2D,
  headR: number,
  style: AvatarStyle,
  timeMs: number,
): void {
  ctx.save();
  ctx.beginPath();
  ctx.ellipse(0, 0, headR * 0.84, headR * 1.0, 0, 0, Math.PI * 2);
  ctx.clip();

  const sway = Math.sin(timeMs / 5200) * headR * 0.012;
  const hair = ctx.createLinearGradient(-headR, -headR, headR, headR * 0.5);
  hair.addColorStop(0, style.hair);
  hair.addColorStop(1, style.hairShade);
  ctx.fillStyle = hair;

  // Fringe / cap.
  ctx.beginPath();
  ctx.moveTo(-headR * 0.92, -headR * 0.15);
  ctx.bezierCurveTo(-headR * 0.95, -headR * 1.05, headR * 0.95, -headR * 1.05, headR * 0.92, -headR * 0.12);
  if (style.hairStyle === "short") {
    ctx.bezierCurveTo(headR * 0.62, -headR * 0.52, headR * 0.2, -headR * 0.68, -headR * 0.12, -headR * 0.55);
    ctx.bezierCurveTo(-headR * 0.4, -headR * 0.52, -headR * 0.72, -headR * 0.38, -headR * 0.92, -headR * 0.15);
  } else {
    ctx.bezierCurveTo(headR * 0.55, -headR * 0.62, headR * 0.05, -headR * 0.72, -headR * 0.30, -headR * 0.46);
    ctx.bezierCurveTo(-headR * 0.58, -headR * 0.32, -headR * 0.78, -headR * 0.24, -headR * 0.92, -headR * 0.15);
  }
  ctx.closePath();
  ctx.fill();

  // Side locks.
  ctx.beginPath();
  ctx.moveTo(-headR * 0.92, -headR * 0.2);
  ctx.quadraticCurveTo(-headR * (style.hairStyle === "long" ? 1.02 : 0.92), headR * 0.35, -headR * 0.80 + sway, headR * (style.hairStyle === "long" ? 1.05 : 0.55));
  ctx.lineTo(-headR * 0.62 + sway, headR * 0.55);
  ctx.quadraticCurveTo(-headR * 0.72, headR * 0.1, -headR * 0.78, -headR * 0.2);
  ctx.closePath();
  ctx.fill();
  ctx.beginPath();
  ctx.moveTo(headR * 0.92, -headR * 0.2);
  ctx.quadraticCurveTo(headR * (style.hairStyle === "long" ? 1.02 : 0.92), headR * 0.35, headR * 0.80 - sway, headR * (style.hairStyle === "long" ? 1.05 : 0.55));
  ctx.lineTo(headR * 0.62 - sway, headR * 0.55);
  ctx.quadraticCurveTo(headR * 0.72, headR * 0.1, headR * 0.78, -headR * 0.2);
  ctx.closePath();
  ctx.fill();

  // Hair highlight.
  ctx.strokeStyle = "rgba(255,255,255,0.14)";
  ctx.lineWidth = headR * 0.045;
  ctx.beginPath();
  ctx.arc(-headR * 0.1, -headR * 0.34, headR * 0.55, Math.PI * 1.08, Math.PI * 1.62);
  ctx.stroke();

  ctx.restore();
}

function drawRimLight(
  ctx: CanvasRenderingContext2D,
  headR: number,
  style: AvatarStyle,
  yaw: number,
): void {
  const side = yaw >= 0 ? 1 : -1;
  ctx.strokeStyle = style.accent;
  ctx.globalAlpha = 0.32;
  ctx.lineWidth = headR * 0.05;
  ctx.beginPath();
  ctx.ellipse(0, 0, headR * 0.84, headR * 1.0, 0, side > 0 ? Math.PI * 1.72 : Math.PI * 0.78, side > 0 ? Math.PI * 2.08 : Math.PI * 1.14);
  ctx.stroke();
  ctx.globalAlpha = 1;
}

function drawVignette(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  const vignette = ctx.createRadialGradient(w / 2, h * 0.46, Math.min(w, h) * 0.28, w / 2, h * 0.5, Math.max(w, h) * 0.76);
  vignette.addColorStop(0, "rgba(0,0,0,0)");
  vignette.addColorStop(1, "rgba(0,0,0,0.42)");
  ctx.fillStyle = vignette;
  ctx.fillRect(0, 0, w, h);
}

/** Draw a neutral idle frame for the preview poster. */
export function renderAvatarIdle(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  style: AvatarStyle,
): void {
  renderAvatar(ctx, width, height, style, {
    jawOpen: 0,
    smile: 0.16,
    browRaise: 0.04,
    blinkLeft: 0,
    blinkRight: 0,
    mouthPucker: 0,
    yaw: 0,
    pitch: 0,
    roll: 0,
    headX: 0,
    headY: 0,
  }, 0);
}
