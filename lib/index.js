"use strict";
var __create = Object.create;
var __defProp = Object.defineProperty;
var __name = (target, value) => __defProp(target, "name", { value, configurable: true });

const sharp = require("sharp");
const path = require("path");
const fs = require("fs");

const EVENT_DIR = path.resolve(__dirname, "../../../data/satori_ai/event");

function resolveCharPath(name) {
  const p = path.resolve(EVENT_DIR, "characters", name + ".png");
  if (!fs.existsSync(p)) throw new Error(`文件不存在: characters/${name}.png`);
  return p;
}

function initDirs() {
  const dirs = ["characters", "avatars", "backgrounds"].map(d => path.resolve(EVENT_DIR, d));
  dirs.forEach(d => { if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true }); });
}

// ---- 核心裁剪逻辑 ----
async function cropHead(inputPath, outputPath) {
  const meta = await sharp(inputPath).metadata();
  const w = meta.width, h = meta.height;
  // 圆形头像：取图片顶部约1/4区域居中裁剪为正方形
  const size = Math.min(w, Math.round(h * 0.35));
  const left = Math.round((w - size) / 2);
  const top = 0;
  await sharp(inputPath)
    .extract({ left, top, width: size, height: size })
    .resize(200, 200, { fit: "cover" })
    .png()
    .toFile(outputPath);
}

async function cropBody(inputPath, outputPath) {
  const meta = await sharp(inputPath).metadata();
  const w = meta.width, h = meta.height;
  // 上半身立绘：取图片上半部分 (约55%)，宽度保持不变或等比缩放
  const cropH = Math.round(h * 0.58);
  await sharp(inputPath)
    .extract({ left: 0, top: 0, width: w, height: cropH })
    .resize({ width: Math.min(w, 800), withoutEnlargement: true })
    .png()
    .toFile(outputPath);
}

const plugin = {
  name: "image-trim",
  apply(ctx) {
    initDirs();

    ctx.command("trim.head <name:text>", "从 characters/ 裁剪圆形头像 → avatars/")
      .alias("裁剪头像")
      .action(async ({ session }, name) => {
        if (!name) return "用法：trim.head <图片名（不含.png）>";
        try {
          const input = resolveCharPath(name);
          const output = path.resolve(EVENT_DIR, "avatars", name + ".png");
          await cropHead(input, output);
          return `头像已生成：avatars/${name}.png (200×200)`;
        } catch (e) { return "裁剪失败：" + e.message; }
      });

    ctx.command("trim.body <name:text>", "从 characters/ 裁剪上半身立绘")
      .alias("裁剪立绘")
      .action(async ({ session }, name) => {
        if (!name) return "用法：trim.body <图片名（不含.png）>";
        try {
          const input = resolveCharPath(name);
          const output = path.resolve(EVENT_DIR, "characters", name + "_body.png");
          await cropBody(input, output);
          return `立绘已生成：characters/${name}_body.png`;
        } catch (e) { return "裁剪失败：" + e.message; }
      });

    ctx.command("trim.resize <name:text> <width:number> <height:number>", "调整图片尺寸")
      .alias("裁剪尺寸")
      .action(async ({ session }, name, width, height) => {
        if (!name || !width) return "用法：trim.resize <图片名> <宽> [高]";
        try {
          const input = resolveCharPath(name);
          const h = height || width;
          const ext = path.extname(name) ? "" : ".png";
          const output = path.resolve(EVENT_DIR, "characters", name.replace(/\.[^.]+$/, "") + `_${width}x${h}.png`);
          await sharp(input).resize(width, h, { fit: "inside", withoutEnlargement: false }).png().toFile(output);
          return `已调整：characters/${path.basename(output)}`;
        } catch (e) { return "调整失败：" + e.message; }
      });
  }
};

module.exports = plugin;
