import { readFile } from "node:fs/promises";
import pptxgen from "pptxgenjs";
import templates from "../src-tauri/resources/desktop-capabilities/skills/echo-presentation-outline/assets/templates.json" with { type: "json" };

const width = 40 / 3;
const height = 7.5;
const left = 0.78;
const contentWidth = width - 2 * left;
const font = "Microsoft YaHei";
const defaultPalette = templates.editorial.palette;

export function presentationPalette(template) {
  if (template === undefined) return defaultPalette;
  if (typeof template !== "string" || !Object.hasOwn(templates, template)) {
    throw new Error("PPT 模板无效，请选择 business、academic 或 editorial");
  }
  return templates[template].palette;
}

export function newPresentation(title, palette = defaultPalette) {
  const deck = new pptxgen();
  deck.layout = "LAYOUT_WIDE";
  deck.author = "EchoAgent";
  deck.subject = title;
  deck.title = title;
  deck.lang = "zh-CN";
  deck.theme = { headFontFace: font, bodyFontFace: font, lang: "zh-CN" };
  deck.defineSlideMaster({ title: "封面", background: { color: palette.lightCover ? palette.paper : palette.dark } });
  deck.defineSlideMaster({ title: "正文", background: { color: palette.paper } });
  deck.defineSlideMaster({ title: "结语", background: { color: palette.dark } });
  return deck;
}

function characterWidth(character) {
  if (/\s/u.test(character)) return 0.32;
  return character.codePointAt(0) > 255 ? 1 : 0.63;
}

function lineCount(value, availableWidth, size) {
  const capacity = availableWidth * 72 / size;
  let count = 0;
  for (const line of value.split("\n")) {
    let used = 0;
    count++;
    for (const character of line) {
      const advance = characterWidth(character);
      if (used + advance > capacity) {
        count++;
        used = 0;
      }
      used += advance;
    }
  }
  return count;
}

function placeText(slide, value, box, options) {
  if (!value) return;
  const { maxSize, minSize, color, bold, name, valign = "top", align = "left", singleLine = false } = options;
  let fontSize = maxSize;
  while (fontSize > minSize) {
    const lines = lineCount(value, box.w * 0.96, fontSize);
    if (lines <= (singleLine ? 1 : Math.floor(box.h * 72 / (fontSize * 1.34)))) break;
    fontSize--;
  }
  slide.addText(value, {
    ...box, fontSize, color, bold, fontFace: font, lang: "zh-CN", objectName: name,
    valign, align, margin: 0, fit: "shrink", lineSpacingMultiple: 1.16,
  });
}

function rule(slide, x, y, w, color, pt = 0.75) {
  slide.addShape("line", { x, y, w, h: 0, line: { color, width: pt } });
}

async function placeImage(slide, image, { x, y, w, h }) {
  // Only the native Office service can supply this staged path. Read it
  // with the filesystem and give PptxGenJS bytes, never an image URL.
  const bytes = await readFile(image.path);
  const data = `data:image/${image.mime};base64,${bytes.toString("base64")}`;
  const aspect = image.width / image.height;
  slide.addImage({
    data, x, y, w: aspect, h: 1, sizing: { type: "cover", w, h }, objectName: "Picture",
  });
}

export async function addCover(deck, { title, subtitle = "", body = "", image, palette = defaultPalette }) {
  const slide = deck.addSlide({ masterName: "封面" });
  const light = palette.lightCover;
  slide.background = { color: light ? palette.paper : palette.dark };
  const heading = light ? palette.ink : palette.light;
  const accent = light ? palette.accent : palette.highlight;
  const x = 0.96;
  const w = image ? 5.35 : 10.8;
  if (image) {
    await placeImage(slide, image, { x: 6.52, y: 0, w: width - 6.52, h: height });
  }
  rule(slide, x, 1.87, light ? w : 0.64, accent, light ? 1 : 3);
  placeText(slide, title, { x, y: 2.17, w, h: 1.68 }, {
    name: "Title", maxSize: light ? 52 : 58, minSize: 20, color: heading, bold: true, valign: "mid",
  });
  placeText(slide, subtitle, { x, y: 4.04, w, h: 0.78 }, {
    name: "Subtitle", maxSize: 22, minSize: 14, color: accent,
  });
  const bodyY = subtitle ? 4.99 : 4.04;
  placeText(slide, body, { x, y: bodyY, w, h: 7 - bodyY }, {
    name: "Body", maxSize: 19, minSize: 12, color: light ? palette.body : palette.light,
  });
  return slide;
}

export function addContentSlide(deck, title, subtitle = "", pageNumber, palette = defaultPalette) {
  const slide = deck.addSlide({ masterName: "正文" });
  slide.background = { color: palette.paper };
  placeText(slide, title, { x: left, y: 0.48, w: contentWidth, h: 0.7 }, {
    name: "Title", maxSize: 34, minSize: 16, color: palette.ink, bold: true, singleLine: true, valign: "mid",
  });
  placeText(slide, subtitle, { x: left, y: 1.22, w: contentWidth, h: 0.62 }, {
    name: "Subtitle", maxSize: 17, minSize: 13, color: palette.muted,
  });
  if (pageNumber) addPageNumber(slide, pageNumber, palette.muted);
  return slide;
}

function addPageNumber(slide, pageNumber, color) {
  placeText(slide, String(pageNumber), { x: 11.62, y: 7.04, w: 0.93, h: 0.24 }, {
    name: "Page number", maxSize: 10, minSize: 10, color, align: "right",
  });
}

export function addBodyText(slide, body, y, palette = defaultPalette) {
  const compact = lineCount(body, 9.15, 24) <= 6;
  const top = compact ? y + 0.48 : y;
  placeText(slide, body, { x: left, y: top, w: compact ? 9.15 : contentWidth, h: 6.8 - top }, {
    name: "Body", maxSize: compact ? 24 : 20, minSize: 13, color: palette.body,
  });
}

export async function addBodyLayout(slide, { layout, body, columns, image, imagePosition, subtitle, palette }) {
  const y = subtitle ? 1.96 : 1.49;
  if (layout === "image-text") {
    const imageWidth = 6.03;
    const textWidth = 5.05;
    const imageLeft = imagePosition === "left";
    const imageX = imageLeft ? left : width - left - imageWidth;
    const textX = imageLeft ? width - left - textWidth : left;
    const imageY = Math.max(y, 1.57);
    const imageHeight = 6.78 - imageY;
    await placeImage(slide, image, { x: imageX, y: imageY, w: imageWidth, h: imageHeight });
    placeText(slide, body, { x: textX, y: imageY + 0.13, w: textWidth, h: imageHeight - 0.26 }, {
      name: "Body", maxSize: 23, minSize: 15, color: palette.body, valign: "mid",
    });
  } else if (layout === "columns") {
    const hasBody = Boolean(body);
    placeText(slide, body, { x: left, y, w: contentWidth, h: 0.93 }, {
      name: "Body", maxSize: 18, minSize: 13, color: palette.body,
    });
    const gutter = 0.44;
    const w = (contentWidth - (columns.length - 1) * gutter) / columns.length;
    const compact = columns.every(column => lineCount(column.body, w, 24) <= 3);
    const top = Math.max(compact ? 2.64 : 2.15, y + (hasBody ? 1.12 : 0.45));
    columns.forEach(({ title, body }, index) => {
      const x = left + index * (w + gutter);
      rule(slide, x, top, w, palette.rule, 1.25);
      placeText(slide, title, { x, y: top + 0.31, w, h: 0.68 }, {
        name: "Column heading", maxSize: 26, minSize: 14, color: palette.accent, bold: true,
      });
      placeText(slide, body, { x, y: top + 1.14, w, h: 6.82 - top - 1.14 }, {
        name: "Column text", maxSize: compact ? 24 : 21, minSize: 14, color: palette.body,
      });
    });
  } else {
    addBodyText(slide, body, y, palette);
  }
}

export function addComponent(slide, { layout, subtitle, body, items, palette }) {
  const y = subtitle ? 1.96 : 1.49;
  placeText(slide, body, { x: left, y, w: contentWidth, h: 0.93 }, {
    name: "Body", maxSize: 18, minSize: 13, color: palette.body,
  });
  const top = Math.max(2.35, y + (body ? 1.15 : 0.48));
  const gutter = 0.42;
  const w = (contentWidth - gutter * (items.length - 1)) / items.length;
  if (layout === "timeline") {
    rule(slide, left + w / 2, top + 0.26, (w + gutter) * (items.length - 1), palette.accent, 1.75);
  }
  for (const [index, item] of items.entries()) {
    const x = left + index * (w + gutter);
    if (layout === "timeline") {
      slide.addShape("ellipse", {
        x: x + (w - 0.22) / 2, y: top + 0.15, w: 0.22, h: 0.22,
        fill: { color: palette.accent }, line: { color: palette.paper, width: 1.5 },
        objectName: "Timeline marker",
      });
      placeText(slide, item.title, { x, y: top + 0.52, w, h: 0.69 }, {
        name: "Milestone", maxSize: 23, minSize: 14, color: palette.ink, bold: true, align: "center",
      });
      placeText(slide, item.body, { x, y: top + 1.26, w, h: 6.8 - top - 1.26 }, {
        name: "Milestone detail", maxSize: 18, minSize: 13, color: palette.body, align: "center",
      });
      continue;
    }

    const boxHeight = Math.min(3.28, 6.8 - top);
    slide.addShape("rect", {
      x, y: top, w, h: boxHeight, fill: { color: palette.soft },
      line: { color: palette.rule, width: 0.75 },
      objectName: layout === "metrics" ? "Metric panel" : "Process panel",
    });
    const inner = { x: x + 0.17, w: w - 0.34 };
    if (layout === "metrics") {
      placeText(slide, item.title, { ...inner, y: top + 0.26, h: 0.68 }, {
        name: "Metric label", maxSize: 20, minSize: 14, color: palette.ink, bold: true,
      });
      placeText(slide, item.value, { ...inner, y: top + 1, h: 0.88 }, {
        name: "Metric value", maxSize: 45, minSize: 16, color: palette.accent, bold: true, singleLine: true,
      });
      placeText(slide, item.body, { ...inner, y: top + 2.03, h: boxHeight - 2.18 }, {
        name: "Metric detail", maxSize: 16, minSize: 12, color: palette.body,
      });
    } else {
      placeText(slide, item.title, { ...inner, y: top + 0.3, h: 0.72 }, {
        name: "Process step", maxSize: 22, minSize: 14, color: palette.accent, bold: true,
      });
      placeText(slide, item.body, { ...inner, y: top + 1.19, h: boxHeight - 1.36 }, {
        name: "Process detail", maxSize: 18, minSize: 12, color: palette.body,
      });
      if (index < items.length - 1) {
        slide.addShape("line", {
          x: x + w + 0.06, y: top + boxHeight / 2, w: gutter - 0.12, h: 0,
          line: { color: palette.accent, width: 1.5, endArrowType: "triangle" },
          objectName: "Process arrow",
        });
      }
    }
  }
}

export function addQuote(deck, { title, subtitle, body, pageNumber, palette }) {
  const slide = deck.addSlide({ masterName: "结语" });
  slide.background = { color: palette.dark };
  const x = 1.04;
  const w = 10.85;
  placeText(slide, title, { x, y: 0.7, w, h: 0.68 }, {
    name: "Title", maxSize: 30, minSize: 16, color: palette.highlight, bold: true, singleLine: true,
  });
  rule(slide, x, 1.58, 0.6, palette.highlight, 2);
  placeText(slide, subtitle, { x, y: 2.03, w, h: 1.23 }, {
    name: "Subtitle", maxSize: 20, minSize: 14, color: palette.light,
  });
  const y = subtitle ? 3.43 : 2.08;
  placeText(slide, body, { x, y, w, h: 6.53 - y }, {
    name: "Body", maxSize: 39, minSize: 15, color: palette.light, valign: "mid",
  });
  addPageNumber(slide, pageNumber, palette.highlight);
  return slide;
}

export function dataSlideArea(slide, { subtitle, body, insights, palette }) {
  const offset = subtitle ? 0.47 : 0;
  placeText(slide, body, { x: left, y: 1.37 + offset, w: contentWidth, h: 1.05 }, {
    name: "Body", maxSize: 17, minSize: 13, color: palette.body,
  });
  const y = (body ? 2.6 : 1.55) + offset;
  const h = 6.9 - y;
  if (!insights) return { x: left, y, w: contentWidth, h };

  const w = 3.22;
  const x = width - left - w;
  const rowHeight = h / insights.length;
  for (const [index, { title, body }] of insights.entries()) {
    const top = y + index * rowHeight;
    rule(slide, x, top, w, palette.rule, 1);
    placeText(slide, title, { x, y: top + 0.15, w, h: 0.62 }, {
      name: "Insight heading", maxSize: 18, minSize: 13, color: palette.accent, bold: true,
    });
    placeText(slide, body, { x, y: top + 0.83, w, h: rowHeight - 0.96 }, {
      name: "Insight text", maxSize: 16, minSize: 12, color: palette.body,
    });
  }
  return { x: left, y, w: contentWidth - w - 0.45, h };
}

export function slideTableStyle(palette = defaultPalette) {
  return {
    fontFace: font, fontSize: 14, color: palette.body,
    border: { type: "solid", pt: 0.5, color: palette.rule }, margin: 0.07, autoPage: false,
  };
}

export function slideTableHeader(palette = defaultPalette) {
  return { bold: true, color: palette.light, fill: { color: palette.dark } };
}
