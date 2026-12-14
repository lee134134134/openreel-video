#!/usr/bin/env node
/**
 * PPT Design Skill 的程序化校验器（零第三方依赖）。
 *
 * 两个职责：
 *   1. normalizeDeck()：清洗 LLM 输出的分镜 JSON —— 超字数压缩、自动分页、
 *      非法版式回退、自动拼接全局风格与留白后缀词。
 *   2. validateDeck()：用 slide-schema.json 做校验。内置一个 JSON Schema
 *      子集实现，支持本 Schema 用到的关键字：
 *      $ref / allOf / if-then-else / type / enum / const / required /
 *      properties / additionalProperties / items / minItems / maxItems /
 *      minLength / maxLength / minimum / maximum / pattern
 *
 * 用法：
 *   node validator.mjs deck.json
 *   node validator.mjs deck.json --fix
 *   node validator.mjs deck.json --fix --out deck.fixed.json
 *   node validator.mjs deck.json --theme midnight --json
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));

export const LAYOUTS = ["split_left_right", "hero_quote", "three_cards", "data_chart"];
export const DEFAULT_LAYOUT = "split_left_right";
export const LIMITS = Object.freeze({
  title: 12,
  titleWarn: 10,
  bullet: 15,
  bullets: 4,
  emphasis: 3,
  narration: 500,
});
const PAGE_SIZE = Object.freeze({ three_cards: 3, default: 4 });
const ID_PATTERN = /^s[0-9]{2,3}(-p[0-9]+)?$/;
const PLACEHOLDER_TITLE = "未命名";

/** 按 Unicode 码点计数，中文 1 个字符算 1。 */
export function countChars(value) {
  return [...String(value ?? "").trim()].length;
}

/**
 * 压缩到 max 个字符：优先在标点处断句，超出部分作为 overflow 返回，
 * 供调用方塞进 narration（细节由配音讲述）。
 */
export function compressText(value, max) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  if (countChars(text) <= max) return { text, overflow: "" };
  const chars = [...text];
  const head = chars.slice(0, max - 1);
  const punct = /[，。；、！？：,.;:!?]/;
  let cut = -1;
  for (let i = head.length - 1; i >= Math.max(1, Math.floor(head.length / 2)); i -= 1) {
    if (punct.test(head[i])) {
      cut = i;
      break;
    }
  }
  const kept = cut > 0 ? head.slice(0, cut) : head;
  const rest = chars
    .slice(kept.length)
    .join("")
    .replace(/^[，。；、！？：,.;:!?]+/, "")
    .trim();
  return {
    text: `${kept.join("").replace(/[，。；、！？：,.;:!?]+$/, "")}…`,
    overflow: rest,
  };
}

function appendNarration(slide, note) {
  const addition = String(note ?? "").trim();
  if (!addition) return;
  const current = String(slide.narration ?? "").trim();
  slide.narration = current ? `${current} ${addition}` : addition;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function normalizeChart(chart) {
  if (!isPlainObject(chart)) return false;
  if (!["bar", "line", "donut"].includes(chart.type)) return false;
  if (!Array.isArray(chart.series) || chart.series.length < 2 || chart.series.length > 5) return false;
  return chart.series.every(
    (point) =>
      isPlainObject(point) &&
      typeof point.label === "string" &&
      point.label.trim().length > 0 &&
      countChars(point.label) <= 8 &&
      typeof point.value === "number" &&
      Number.isFinite(point.value),
  );
}

const TEXT_IN_IMAGE = /\b(text|lettering|letters|words?|caption|subtitle|watermark|logo)\b/i;

function hasForbiddenTextWord(prompt) {
  const stripped = String(prompt ?? "").replace(
    /\b(no|without|avoid|free of|禁止|不要|无)\s+(text|lettering|letters|words?|caption|subtitle|watermark|logo)\b/gi,
    "",
  );
  return TEXT_IN_IMAGE.test(stripped);
}

/**
 * 清洗分镜。返回新对象，不修改入参。
 * @param {unknown} input 原始 deck
 * @param {{default?: string, themes?: Record<string, any>}} themesConfig themes.json 内容
 * @param {{theme?: string}} [options]
 */
export function normalizeDeck(input, themesConfig, options = {}) {
  const report = { fixes: [], warnings: [] };
  const fix = (scope, message) => report.fixes.push({ scope, message });
  const warn = (scope, message) => report.warnings.push({ scope, message });
  const deck = structuredClone(isPlainObject(input) ? input : {});

  deck.version = String(deck.version ?? "1.0");
  if (options.theme) deck.theme = options.theme;
  if (!Array.isArray(deck.slides)) {
    fix("deck", "slides 缺失或不是数组，已置为空数组");
    deck.slides = [];
  }

  const themes = themesConfig?.themes ?? {};
  const fallbackTheme =
    themesConfig?.default && themes[themesConfig.default] ? themesConfig.default : Object.keys(themes)[0];
  let theme = themes[deck.theme];
  if (!theme) {
    fix("deck", `主题 "${deck.theme ?? ""}" 不存在，回退为 ${fallbackTheme ?? "(无)"}`);
    deck.theme = fallbackTheme;
    theme = themes[fallbackTheme];
  }
  if (!theme) throw new Error("themes.json 中没有可用主题");

  deck.resolution = { width: 1280, height: 720, ...(isPlainObject(deck.resolution) ? deck.resolution : {}) };

  const normalizedSlides = [];
  for (const [index, rawSlide] of deck.slides.entries()) {
    const slide = structuredClone(isPlainObject(rawSlide) ? rawSlide : {});
    const scope = String(slide.id ?? `slides[${index}]`);

    // id：不符合 sNN / sNN-pN 的自动重编号。
    if (!ID_PATTERN.test(String(slide.id ?? ""))) {
      const nextId = `s${String(index + 1).padStart(2, "0")}`;
      fix(scope, `id "${slide.id ?? ""}" 非法，改为 ${nextId}`);
      slide.id = nextId;
    }

    // 版式：非法值回退默认模板。
    if (!LAYOUTS.includes(slide.layout)) {
      fix(scope, `版式 "${slide.layout ?? ""}" 非法，回退为 ${DEFAULT_LAYOUT}`);
      slide.layout = DEFAULT_LAYOUT;
    }

    // 标题：硬上限 12，超过 10 仅警告。
    const title = compressText(slide.title, LIMITS.title);
    if (!title.text) {
      slide.title = PLACEHOLDER_TITLE;
      warn(scope, "标题为空，已用占位标题");
    } else {
      if (title.text !== String(slide.title ?? "").trim()) {
        fix(scope, `标题超长(${countChars(slide.title)}>${LIMITS.title})，已压缩为 "${title.text}"`);
      }
      if (countChars(title.text) > LIMITS.titleWarn) {
        warn(scope, `标题 ${countChars(title.text)} 字，建议不超过 ${LIMITS.titleWarn} 字`);
      }
      slide.title = title.text;
    }
    appendNarration(slide, title.overflow);

    // 要点：单条压缩到 15 字，溢出进 narration。
    let bullets = Array.isArray(slide.bullets)
      ? slide.bullets.map((item) => String(item ?? "").trim()).filter(Boolean)
      : [];
    if (!Array.isArray(slide.bullets) && slide.bullets !== undefined) {
      fix(scope, "bullets 不是数组，已忽略");
    }
    bullets = bullets.map((bullet) => {
      const compressed = compressText(bullet, LIMITS.bullet);
      if (compressed.text !== bullet) {
        fix(scope, `要点超长(${countChars(bullet)}>${LIMITS.bullet})，已压缩为 "${compressed.text}"`);
      }
      appendNarration(slide, compressed.overflow);
      return compressed.text;
    });
    slide.bullets = bullets;

    // 金句页只保留 1 条要点，其余进配音。
    if (slide.layout === "hero_quote" && slide.bullets.length > 1) {
      const extra = slide.bullets.slice(1);
      slide.bullets = slide.bullets.slice(0, 1);
      appendNarration(slide, extra.join("；"));
      fix(scope, `金句页仅保留 1 条要点，其余 ${extra.length} 条移入 narration`);
    }

    // 自动分页：每页最多 4 条（three_cards 为 3 条）。
    const pageSize = PAGE_SIZE[slide.layout] ?? PAGE_SIZE.default;
    const pages = [];
    if (slide.bullets.length > pageSize) {
      for (let offset = 0, pageNo = 1; offset < slide.bullets.length; offset += pageSize, pageNo += 1) {
        const page = structuredClone(slide);
        page.bullets = slide.bullets.slice(offset, offset + pageSize);
        if (pageNo > 1) {
          page.id = `${slide.id}-p${pageNo}`;
          const suffix = "（续）";
          page.title = `${compressText(slide.title, LIMITS.title - countChars(suffix)).text}${suffix}`;
          page.narration = "";
        }
        pages.push(page);
      }
      fix(scope, `要点 ${slide.bullets.length} 条超过每页 ${pageSize} 条，已拆分为 ${pages.length} 页`);
    } else {
      pages.push(slide);
    }

    // 逐页做版式相关的自愈。
    for (const page of pages) {
      const pageScope = page.id;

      if (page.layout === "three_cards" && page.bullets.length !== 3) {
        fix(pageScope, `three_cards 需要 3 条要点，实际 ${page.bullets.length} 条，回退为 ${DEFAULT_LAYOUT}`);
        page.layout = DEFAULT_LAYOUT;
      }

      if (page.layout === "data_chart" && !normalizeChart(page.chart)) {
        fix(pageScope, "data_chart 缺少合法 chart，回退为默认版式");
        page.layout = DEFAULT_LAYOUT;
        delete page.chart;
      }

      if (page.layout === "split_left_right" && !page.image?.prompt) {
        page.image = {
          ...(isPlainObject(page.image) ? page.image : {}),
          prompt: "minimal abstract presentation background, subject on the right side, empty space on the left",
        };
        fix(pageScope, "split_left_right 缺少配图提示词，已填入默认留白提示词");
      }

      // 全局风格 + 留白后缀词。
      if (page.image && typeof page.image.prompt === "string") {
        const prompt = page.image.prompt.trim();
        const additions = [];
        const hasNegativeSpace =
          /negative space/i.test(prompt) || /negative space/i.test(theme.promptSuffix ?? "");
        if (!hasNegativeSpace) additions.push("generous negative space, minimal composition");
        if (theme.promptSuffix && !prompt.includes(theme.promptSuffix)) additions.push(theme.promptSuffix);
        if (additions.length) {
          page.image.prompt = [prompt, ...additions].join(", ");
          fix(pageScope, "配图提示词已拼接全局风格与留白后缀词");
        }
        if (!page.image.negative) page.image.negative = theme.negativeSuffix ?? "";
        if (hasForbiddenTextWord(page.image.prompt)) {
          warn(pageScope, "正向提示词含文字类词汇，ComfyUI 可能把文字画进画面");
        }
      }

      // 高亮词：最多 3 个，且必须出现在屏幕文字里。
      const emphasis = Array.isArray(page.emphasis) ? page.emphasis.map(String).filter(Boolean) : [];
      const screenText = [
        page.title,
        ...(page.bullets ?? []),
        ...((page.chart?.series ?? []).map((point) => point?.label ?? "")),
      ].join(" ");
      const kept = emphasis.filter((word) => screenText.includes(word));
      if (kept.length !== emphasis.length) {
        warn(pageScope, `高亮词未出现在屏幕文字中，已忽略: ${emphasis.filter((w) => !kept.includes(w)).join("、")}`);
      }
      if (kept.length > LIMITS.emphasis) {
        fix(pageScope, `高亮词超过 ${LIMITS.emphasis} 个，已截断`);
      }
      page.emphasis = kept.slice(0, LIMITS.emphasis);

      // 配音文本上限。
      if (countChars(page.narration) > LIMITS.narration) {
        page.narration = compressText(page.narration, LIMITS.narration).text;
        fix(pageScope, `narration 超过 ${LIMITS.narration} 字，已截断`);
      }

      normalizedSlides.push(page);
    }
  }

  // 兜底去重 id。
  const seen = new Set();
  for (const slide of normalizedSlides) {
    if (seen.has(slide.id)) {
      let suffix = 2;
      while (seen.has(`${slide.id}-p${suffix}`)) suffix += 1;
      const nextId = `${slide.id}-p${suffix}`;
      fix(slide.id, `id 重复，改为 ${nextId}`);
      slide.id = nextId;
    }
    seen.add(slide.id);
  }

  deck.slides = normalizedSlides;
  if (deck.slides.length === 0) warn("deck", "没有可渲染的幻灯片");
  if (deck.slides.length > 60) {
    fix("deck", `幻灯片 ${deck.slides.length} 页超过上限 60，已截断`);
    deck.slides = deck.slides.slice(0, 60);
  }

  return { deck, report };
}

function resolveRef(root, ref) {
  if (!ref.startsWith("#/")) throw new Error(`仅支持本地 $ref: ${ref}`);
  return ref
    .slice(2)
    .split("/")
    .reduce((node, key) => node?.[key.replace(/~1/g, "/").replace(/~0/g, "~")], root);
}

function deepEqual(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function typeMatches(value, type) {
  switch (type) {
    case "object":
      return isPlainObject(value);
    case "array":
      return Array.isArray(value);
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "null":
      return value === null;
    default:
      return false;
  }
}

function validateNode(instance, schema, root, pointer, errors) {
  if (!isPlainObject(schema)) return;

  if (schema.$ref) {
    validateNode(instance, resolveRef(root, schema.$ref), root, pointer, errors);
  }

  if (Array.isArray(schema.allOf)) {
    for (const sub of schema.allOf) validateNode(instance, sub, root, pointer, errors);
  }

  if (isPlainObject(schema.if)) {
    const branchErrors = [];
    validateNode(instance, schema.if, root, pointer, branchErrors);
    if (branchErrors.length === 0 && schema.then) validateNode(instance, schema.then, root, pointer, errors);
    if (branchErrors.length > 0 && schema.else) validateNode(instance, schema.else, root, pointer, errors);
  }

  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((type) => typeMatches(instance, type))) {
      errors.push({ path: pointer, message: `类型应为 ${types.join(" | ")}` });
      return;
    }
  }

  if (schema.enum && !schema.enum.some((candidate) => deepEqual(candidate, instance))) {
    errors.push({ path: pointer, message: `取值应为 ${schema.enum.map((v) => JSON.stringify(v)).join(" | ")}` });
  }

  if (Object.hasOwn(schema, "const") && !deepEqual(schema.const, instance)) {
    errors.push({ path: pointer, message: `取值应为 ${JSON.stringify(schema.const)}` });
  }

  if (typeof instance === "string") {
    const length = [...instance].length;
    if (schema.minLength !== undefined && length < schema.minLength) {
      errors.push({ path: pointer, message: `长度 ${length} 小于下限 ${schema.minLength}` });
    }
    if (schema.maxLength !== undefined && length > schema.maxLength) {
      errors.push({ path: pointer, message: `长度 ${length} 超过上限 ${schema.maxLength}` });
    }
    if (schema.pattern && !new RegExp(schema.pattern, "u").test(instance)) {
      errors.push({ path: pointer, message: `不匹配 ${schema.pattern}` });
    }
  }

  if (typeof instance === "number" && Number.isFinite(instance)) {
    if (schema.minimum !== undefined && instance < schema.minimum) {
      errors.push({ path: pointer, message: `数值 ${instance} 小于下限 ${schema.minimum}` });
    }
    if (schema.maximum !== undefined && instance > schema.maximum) {
      errors.push({ path: pointer, message: `数值 ${instance} 超过上限 ${schema.maximum}` });
    }
    if (schema.exclusiveMinimum !== undefined && instance <= schema.exclusiveMinimum) {
      errors.push({ path: pointer, message: `数值 ${instance} 应大于 ${schema.exclusiveMinimum}` });
    }
    if (schema.exclusiveMaximum !== undefined && instance >= schema.exclusiveMaximum) {
      errors.push({ path: pointer, message: `数值 ${instance} 应小于 ${schema.exclusiveMaximum}` });
    }
  }

  if (Array.isArray(instance)) {
    if (schema.minItems !== undefined && instance.length < schema.minItems) {
      errors.push({ path: pointer, message: `数组长度 ${instance.length} 小于下限 ${schema.minItems}` });
    }
    if (schema.maxItems !== undefined && instance.length > schema.maxItems) {
      errors.push({ path: pointer, message: `数组长度 ${instance.length} 超过上限 ${schema.maxItems}` });
    }
    if (schema.items) {
      instance.forEach((item, index) => validateNode(item, schema.items, root, `${pointer}[${index}]`, errors));
    }
  }

  if (isPlainObject(instance)) {
    for (const key of schema.required ?? []) {
      if (!Object.hasOwn(instance, key)) {
        errors.push({ path: pointer, message: `缺少必填字段 ${key}` });
      }
    }
    const properties = schema.properties ?? {};
    for (const [key, value] of Object.entries(instance)) {
      if (Object.hasOwn(properties, key)) {
        validateNode(value, properties[key], root, `${pointer}.${key}`, errors);
      } else if (schema.additionalProperties === false) {
        errors.push({ path: `${pointer}.${key}`, message: `不允许的字段 ${key}` });
      } else if (isPlainObject(schema.additionalProperties)) {
        validateNode(value, schema.additionalProperties, root, `${pointer}.${key}`, errors);
      }
    }
  }
}

/** 用 slide-schema.json 校验 deck，返回错误数组。 */
export function validateDeck(deck, schema) {
  const errors = [];
  validateNode(deck, schema, schema, "$", errors);
  return errors;
}

function parseArgs(argv) {
  const options = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("--")) {
      options._.push(arg);
      continue;
    }
    const [key, inline] = arg.slice(2).split("=", 2);
    if (["fix", "json", "help"].includes(key)) {
      options[key] = true;
    } else if (inline !== undefined) {
      options[key] = inline;
    } else {
      options[key] = argv[i + 1];
      i += 1;
    }
  }
  return options;
}

function printUsage() {
  console.log(`PPT Design validator

用法:
  node validator.mjs <deck.json> [选项]

选项:
  --fix          应用清洗结果（压缩、分页、版式回退、风格后缀）
  --out <file>   --fix 的输出路径，默认 <deck>.fixed.json
  --theme <id>   强制主题（覆盖 deck.theme）
  --json         以 JSON 输出报告
  --help         显示帮助

退出码: 0 通过 / 1 有校验错误 / 2 用法或 IO 错误`);
}

function printReport({ inputPath, outPath, deck, report, errors, appliedFixes }) {
  const lines = [];
  lines.push("PPT 校验报告");
  lines.push("────────────");
  lines.push(`输入: ${inputPath}`);
  lines.push(`幻灯片: ${deck.slides?.length ?? 0}  主题: ${deck.theme ?? "(未设置)"}`);
  if (outPath) lines.push(`输出: ${outPath}`);
  lines.push("");

  if (errors.length) {
    lines.push(`✖ 错误 ${errors.length}`);
    for (const error of errors) lines.push(`  ${error.path}: ${error.message}`);
  } else {
    lines.push("✔ Schema 校验通过");
  }

  if (report.warnings.length) {
    lines.push("", `⚠ 警告 ${report.warnings.length}`);
    for (const item of report.warnings) lines.push(`  [${item.scope}] ${item.message}`);
  }

  if (report.fixes.length) {
    const label = appliedFixes ? "已应用修复" : "可修复项（加 --fix 应用）";
    lines.push("", `✦ ${label} ${report.fixes.length}`);
    for (const item of report.fixes) lines.push(`  [${item.scope}] ${item.message}`);
  }

  console.log(lines.join("\n"));
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    printUsage();
    return;
  }
  const inputPath = options._[0] ? path.resolve(options._[0]) : "";
  if (!inputPath) {
    printUsage();
    process.exitCode = 2;
    return;
  }

  let deck;
  try {
    deck = JSON.parse(fs.readFileSync(inputPath, "utf8"));
  } catch (error) {
    console.error(`✖ 无法读取 ${inputPath}: ${error.message}`);
    process.exitCode = 2;
    return;
  }

  const themesConfig = JSON.parse(fs.readFileSync(path.join(HERE, "themes.json"), "utf8"));
  const schema = JSON.parse(fs.readFileSync(path.join(HERE, "slide-schema.json"), "utf8"));

  const { deck: normalized, report } = normalizeDeck(deck, themesConfig, { theme: options.theme });
  const target = options.fix ? normalized : deck;
  const errors = validateDeck(target, schema);

  let outPath = "";
  if (options.fix) {
    outPath = path.resolve(options.out ?? inputPath.replace(/\.json$/i, "") + ".fixed.json");
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, `${JSON.stringify(normalized, null, 2)}\n`);
  }

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          ok: errors.length === 0,
          input: inputPath,
          output: outPath || null,
          slides: target.slides?.length ?? 0,
          errors,
          warnings: report.warnings,
          fixes: report.fixes,
        },
        null,
        2,
      ),
    );
  } else {
    printReport({ inputPath, outPath, deck: target, report, errors, appliedFixes: Boolean(options.fix) });
  }

  process.exitCode = errors.length ? 1 : 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main();
