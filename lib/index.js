"use strict";

const sharp = require("sharp");
const path = require("path");
const fs = require("fs");
const { h } = require("koishi");

// ---- 会话状态 ----
const sessions = new Map();

const SESSION_TIMEOUT = 5 * 60 * 1000; // 5 分钟超时

function resetSession(userId) {
  const s = sessions.get(userId);
  if (s) {
    if (s.timer) clearTimeout(s.timer);
    if (s.imagePath) { try { fs.unlinkSync(s.imagePath); } catch {} }
    sessions.delete(userId);
  }
}

function touchTimer(userId) {
  const s = sessions.get(userId);
  if (!s) return;
  if (s.timer) clearTimeout(s.timer);
  s.timer = setTimeout(() => {
    resetSession(userId);
  }, SESSION_TIMEOUT);
}

// ---- 生成网格 SVG ----
function makeGridSVG(w, h, cols, rows) {
  const cellW = w / cols;
  const cellH = h / rows;
  const fontSize = Math.round(Math.min(cellW, cellH) * 0.35);
  const strokeW = Math.max(2, Math.round(Math.min(w, h) / 400));

  let svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">`;

  // 水平分割线
  for (let i = 1; i < rows; i++) {
    const y = Math.round(i * cellH);
    svg += `<line x1="0" y1="${y}" x2="${w}" y2="${y}" stroke="rgba(255,255,255,0.85)" stroke-width="${strokeW}"/>`;
  }
  // 垂直分割线
  for (let i = 1; i < cols; i++) {
    const x = Math.round(i * cellW);
    svg += `<line x1="${x}" y1="0" x2="${x}" y2="${h}" stroke="rgba(255,255,255,0.85)" stroke-width="${strokeW}"/>`;
  }

  // 序号
  let num = 1;
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      const cx = Math.round(col * cellW + cellW / 2);
      const cy = Math.round(row * cellH + cellH / 2);
      svg += `<text x="${cx}" y="${cy}" fill="white" font-size="${fontSize}" text-anchor="middle" dominant-baseline="central" font-family="Arial,sans-serif" font-weight="bold" stroke="rgba(0,0,0,0.6)" stroke-width="${Math.max(2, strokeW * 1.5)}" paint-order="stroke">${num}</text>`;
      num++;
    }
  }

  svg += `</svg>`;
  return svg;
}

// ---- 根据选中序号计算裁剪区域（取最小外接矩形） ----
function calcCropBounds(w, h, cols, rows, selectedCells) {
  const cellW = w / cols;
  const cellH = h / rows;
  let minC = cols, maxC = -1, minR = rows, maxR = -1;

  for (const n of selectedCells) {
    const r = Math.floor((n - 1) / cols);
    const c = (n - 1) % cols;
    if (r < minR) minR = r;
    if (r > maxR) maxR = r;
    if (c < minC) minC = c;
    if (c > maxC) maxC = c;
  }

  return {
    left: Math.round(minC * cellW),
    top: Math.round(minR * cellH),
    width: Math.round((maxC - minC + 1) * cellW),
    height: Math.round((maxR - minR + 1) * cellH),
  };
}

// ---- 解析用户输入 ----
function parseGridInput(text) {
  const m = text.trim().match(/^(\d+)\s*[*xX×]\s*(\d+)$/);
  if (!m) return null;
  const cols = parseInt(m[1]), rows = parseInt(m[2]);
  if (cols < 1 || rows < 1 || cols > 20 || rows > 20) return null;
  return { cols, rows };
}

function parseNumberList(text) {
  // 支持空格、逗号、顿号分隔，以及连字符范围如 1-6
  const cleaned = text.replace(/[，、\s]+/g, ",").replace(/[－—–]+/g, "-");
  const nums = new Set();
  const parts = cleaned.split(",").filter(Boolean);

  for (const part of parts) {
    const rangeMatch = part.match(/^(\d+)-(\d+)$/);
    if (rangeMatch) {
      const a = parseInt(rangeMatch[1]), b = parseInt(rangeMatch[2]);
      for (let i = Math.min(a, b); i <= Math.max(a, b); i++) nums.add(i);
    } else {
      const n = parseInt(part);
      if (!isNaN(n) && n > 0) nums.add(n);
    }
  }

  return nums.size > 0 ? Array.from(nums).sort((a, b) => a - b) : null;
}

// ---- 保存图片元素到临时文件 ----
async function saveImageFromSession(ctx, session) {
  const { elements } = session;
  if (!elements || !elements.length) return null;

  const imgEl = elements.find(e => e.type === 'img' || e.type === 'image');
  if (!imgEl) return null;

  const url = imgEl.attrs?.url || imgEl.attrs?.src;
  if (!url) return null;

  const tmpDir = path.resolve(__dirname, "../../../data/image-trim-tmp");
  if (!fs.existsSync(tmpDir)) fs.mkdirSync(tmpDir, { recursive: true });

  const tmpPath = path.resolve(tmpDir, `${session.userId}_${Date.now()}.png`);

  try {
    const resp = await ctx.http.get(url, { responseType: 'arraybuffer' });
    const buf = Buffer.isBuffer(resp) ? resp : Buffer.from(resp.data ?? resp);
    fs.writeFileSync(tmpPath, buf);
    return tmpPath;
  } catch {
    // 可能是本地文件路径
    try {
      fs.copyFileSync(url, tmpPath);
      return tmpPath;
    } catch {
      return null;
    }
  }
}

// ---- 插件主体 ----
const plugin = {
  name: "image-trim",
  apply(ctx) {
    // 启动裁剪流程
    ctx.command("trim.grid", "网格裁剪：发图片 → 输入行列 → 选序号")
      .alias("网格裁剪")
      .action(async ({ session }) => {
        if (!session) return;
        resetSession(session.userId);
        sessions.set(session.userId, { step: "awaiting_image" });
        touchTimer(session.userId);
        return "请发送要裁剪的图片。\n（5 分钟内有效，发送「取消」退出）";
      });

    // 中间件拦截裁剪流程中的消息
    ctx.middleware(async (session, next) => {
      const userId = session.userId;
      const state = sessions.get(userId);
      if (!state) return next();

      const text = (session.content || "").trim();

      // 取消
      if (text === "取消" || text === "退出") {
        resetSession(userId);
        await session.send("已退出网格裁剪。");
        return;
      }

      // ---- 步骤1：等待图片 ----
      if (state.step === "awaiting_image") {
        const imgPath = await saveImageFromSession(ctx, session);
        if (!imgPath) {
          await session.send("未检测到图片，请直接发送一张图片。");
          return;
        }
        const meta = await sharp(imgPath).metadata();
        state.imagePath = imgPath;
        state.meta = { width: meta.width, height: meta.height };
        state.step = "awaiting_grid";
        touchTimer(userId);
        await session.send(
          `图片已收到（${meta.width}×${meta.height}）。\n请输入网格行列数，例如：3*4（3列4行）`
        );
        return;
      }

      // ---- 步骤2：等待网格尺寸 ----
      if (state.step === "awaiting_grid") {
        const grid = parseGridInput(text);
        if (!grid) {
          await session.send("格式错误，请输入如 3*4（3列4行）。");
          return;
        }
        state.cols = grid.cols;
        state.rows = grid.rows;
        state.step = "awaiting_select";
        touchTimer(userId);

        // 生成网格叠加图
        const svg = makeGridSVG(state.meta.width, state.meta.height, grid.cols, grid.rows);
        const gridOverlay = await sharp(Buffer.from(svg)).png().toBuffer();
        const gridPath = state.imagePath.replace(/\.png$/, "_grid.png");
        await sharp(state.imagePath)
          .composite([{ input: gridOverlay, top: 0, left: 0 }])
          .png()
          .toFile(gridPath);

        // 发送网格图
        const buf = fs.readFileSync(gridPath);
        await session.send(h.image(buf, "image/png"));
        await session.send(
          `已划分 ${grid.cols}×${grid.rows} 网格（共 ${grid.cols * grid.rows} 块）。\n请输入要保留的序号，如：1,2,3,6 或 1-6`
        );
        return;
      }

      // ---- 步骤3：等待选择序号 ----
      if (state.step === "awaiting_select") {
        const nums = parseNumberList(text);
        if (!nums) {
          await session.send("格式错误，请输入要保留的序号，如：1,2,3,6 或 1-6。");
          return;
        }
        const maxN = state.cols * state.rows;
        const valid = nums.filter(n => n >= 1 && n <= maxN);
        if (valid.length === 0) {
          await session.send(`序号超出范围（1~${maxN}），请重新输入。`);
          return;
        }

        // 裁剪
        const bounds = calcCropBounds(state.meta.width, state.meta.height, state.cols, state.rows, valid);
        const outPath = state.imagePath.replace(/\.png$/, "_crop.png");
        await sharp(state.imagePath)
          .extract(bounds)
          .png()
          .toFile(outPath);

        const buf = fs.readFileSync(outPath);
        await session.send(h.image(buf, "image/png"));
        await session.send(
          `裁剪完成！（保留序号：${valid.join(",")}，区域：${bounds.left},${bounds.top} ${bounds.width}×${bounds.height}）`
        );

        // 清理临时文件
        try { fs.unlinkSync(outPath); } catch {}
        resetSession(userId);
        return;
      }

      return next();
    });
  }
};

module.exports = plugin;
