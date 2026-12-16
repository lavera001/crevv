/**
 * BrandLockup.tsx — 侧栏品牌 lockup（原型 canvas[data-brand] 的原样移植）
 *
 * 负责：用原型内嵌的 RECTS 像素矩形表在 <canvas> 上绘制 "crevv" 字标 + 吉祥物；
 * 按容器 CSS 宽度与 devicePixelRatio 超采样，不加载任何图片或网络资源。
 * 不负责：导航（点击由父级 button 处理）；旧的 106px 方形 Logo（components/Logo.tsx
 * 保留给 AC-DSK-4 的 canvas 测试）。
 * 存在理由：原型的品牌图是代码绘制的像素画而非资源文件，"原样移植"要求同样的
 * 绘制方式，才能在无图片、无网络的桌面壳里得到一致的 lockup。
 */

import { useEffect, useRef } from "react";

const SRC_W = 931;
const SRC_H = 240;
const MAS_X1 = 213;
// [colorIndex, x0, y0, x1, y1] — verbatim from the prototype data-brand script.
const RECTS: number[][] = [[1,94,10,95,21],[1,101,10,121,21],[1,93,11,94,21],[1,95,11,101,21],[1,89,21,93,22],[2,93,21,121,37],[1,121,21,131,37],[1,82,22,92,37],[2,92,22,93,36],[1,92,36,93,37],[1,93,37,94,47],[2,94,37,95,38],[1,95,37,96,47],[2,96,37,97,38],[1,97,37,100,47],[2,100,37,112,38],[1,112,37,121,47],[1,94,38,95,47],[1,96,38,97,47],[1,100,38,101,47],[2,101,38,112,47],[2,101,47,111,48],[1,101,48,111,81],[1,111,69,112,81],[1,135,69,138,81],[1,139,69,140,81],[1,142,69,144,80],[1,68,70,101,81],[1,112,70,135,81],[1,138,70,139,81],[1,140,70,142,80],[2,140,80,141,129],[1,141,80,142,81],[2,142,80,143,128],[1,143,80,144,81],[2,68,81,140,128],[2,141,81,142,128],[2,143,81,145,128],[1,47,82,67,93],[2,67,82,68,128],[1,145,82,166,93],[2,47,93,67,128],[2,145,93,166,128],[1,34,94,46,106],[2,46,94,47,194],[1,166,94,179,96],[1,279,95,351,125],[1,399,95,432,227],[1,453,95,495,125],[1,537,95,612,125],[1,657,95,690,155],[1,744,95,777,155],[1,801,95,834,158],[1,888,95,921,155],[2,166,96,167,97],[1,167,96,179,105],[1,166,97,167,98],[2,166,98,167,101],[1,612,98,615,176],[1,166,101,167,102],[2,166,102,167,194],[2,167,105,168,194],[1,168,105,178,106],[2,178,105,179,193],[1,22,106,34,116],[2,34,106,46,193],[2,168,106,178,193],[1,179,106,191,108],[2,179,108,180,113],[1,180,108,191,118],[1,179,113,180,117],[1,22,116,33,118],[2,33,116,34,117],[1,33,117,34,118],[2,179,117,180,181],[1,17,118,22,180],[2,22,118,34,181],[2,180,118,191,181],[1,191,118,202,180],[1,11,119,17,180],[1,258,119,279,203],[1,351,119,372,146],[1,432,119,453,152],[1,516,119,537,203],[1,615,119,636,152],[1,279,125,288,227],[1,342,125,351,146],[1,537,125,549,227],[1,603,125,612,176],[2,47,128,57,136],[3,57,128,74,137],[2,74,128,140,129],[3,141,128,157,137],[2,157,128,166,129],[3,74,129,75,138],[2,75,129,140,136],[3,140,129,141,158],[3,157,129,158,137],[2,158,129,166,136],[1,202,133,203,141],[2,47,136,50,205],[3,50,136,57,157],[3,75,136,81,157],[2,81,136,133,158],[3,133,136,140,157],[3,158,136,164,157],[2,164,136,166,205],[3,57,137,66,165],[1,66,137,74,146],[3,141,137,149,165],[1,149,137,158,146],[1,74,138,75,146],[3,66,146,75,158],[3,149,146,158,165],[1,558,146,591,176],[1,202,147,203,151],[1,549,149,558,176],[1,591,149,603,176],[1,690,149,708,203],[1,726,149,744,203],[1,834,149,852,203],[1,870,149,888,203],[1,708,152,711,194],[1,660,155,690,158],[1,744,155,774,158],[1,888,155,918,158],[2,50,157,57,205],[2,75,157,81,205],[2,133,157,140,205],[2,158,157,164,205],[3,66,158,74,165],[2,74,158,75,205],[2,81,158,90,205],[3,90,158,98,168],[2,98,158,116,159],[3,116,158,125,168],[2,125,158,133,205],[2,140,158,141,205],[1,678,158,690,200],[1,744,158,756,200],[1,822,158,834,203],[1,888,158,900,203],[3,98,159,99,166],[2,99,159,116,167],[2,57,165,74,205],[2,141,165,158,205],[2,98,166,99,167],[3,98,167,99,177],[2,99,167,115,168],[3,115,167,116,177],[1,202,167,203,178],[2,90,168,98,205],[3,99,168,115,177],[3,116,168,117,176],[2,117,168,125,205],[2,116,176,117,205],[1,342,176,372,206],[2,98,177,116,205],[1,18,180,22,181],[1,22,181,34,184],[1,179,181,191,190],[1,22,184,33,193],[2,33,184,34,191],[2,179,190,180,191],[1,180,190,191,193],[1,33,191,34,192],[1,179,191,180,193],[2,33,192,34,193],[1,34,193,36,205],[2,36,193,37,194],[1,37,193,40,205],[2,40,193,43,194],[1,43,193,46,205],[2,168,193,177,194],[1,177,193,179,205],[1,36,194,37,205],[1,40,194,43,205],[1,46,194,47,196],[1,166,194,177,195],[2,166,195,167,196],[1,167,195,177,205],[2,46,196,47,204],[1,166,196,167,199],[1,708,197,726,227],[1,852,197,870,227],[2,166,199,167,200],[1,166,200,167,204],[1,288,200,342,227],[1,549,200,636,227],[1,681,200,690,203],[1,744,200,753,203],[1,699,203,708,227],[1,726,203,735,227],[1,843,203,852,227],[1,870,203,879,227],[1,46,204,47,205],[2,166,204,167,205],[1,47,205,162,217],[2,162,205,163,206],[1,163,205,164,217],[2,164,205,165,206],[1,165,205,166,217],[1,162,206,163,217],[1,164,206,165,217],[1,342,206,351,227],[1,68,217,91,230],[1,121,217,145,230],[1,91,220,92,224]];

const COLORS: Record<number, [number, number, number]> = {
  1: [255, 255, 255],
  2: [182, 233, 18],
  3: [0, 0, 0],
};

let sourcePixels: Uint8ClampedArray | null = null;

function getSourcePixels(): Uint8ClampedArray {
  if (sourcePixels) return sourcePixels;
  const off = document.createElement("canvas");
  off.width = SRC_W;
  off.height = SRC_H;
  const ctx = off.getContext("2d", { willReadFrequently: true });
  if (!ctx) return new Uint8ClampedArray(0);
  ctx.clearRect(0, 0, SRC_W, SRC_H);
  for (const [ci, x0, y0, x1, y1] of RECTS) {
    const c = COLORS[ci] ?? COLORS[1];
    ctx.fillStyle = "rgb(" + c[0] + "," + c[1] + "," + c[2] + ")";
    ctx.fillRect(x0, y0, x1 - x0, y1 - y0);
  }
  sourcePixels = ctx.getImageData(0, 0, SRC_W, SRC_H).data;
  return sourcePixels;
}

/// Area-average the source rect into the target canvas size (prototype draw()).
function drawBrand(cv: HTMLCanvasElement, mascot: boolean): void {
  const srcX0 = 0;
  const srcX1 = mascot ? MAS_X1 : SRC_W;
  const srcW = srcX1 - srcX0;
  const cssW = cv.clientWidth || parseFloat(getComputedStyle(cv).width) || (mascot ? 34 : 106);
  const cssH = (cssW * SRC_H) / srcW;
  const dpr = window.devicePixelRatio || 1;
  cv.style.height = Math.round(cssH * dpr) / dpr + "px";
  const bw = Math.max(1, Math.round(cssW * dpr));
  const bh = Math.max(1, Math.round(cssH * dpr));
  if (cv.width !== bw) cv.width = bw;
  if (cv.height !== bh) cv.height = bh;
  const ctx = cv.getContext("2d");
  if (!ctx) return;
  const src = getSourcePixels();
  if (!src.length) return;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, bw, bh);
  const out = ctx.createImageData(bw, bh);
  const od = out.data;
  const sx = srcW / bw;
  const sy = SRC_H / bh;
  for (let dy = 0; dy < bh; dy += 1) {
    const y0 = dy * sy;
    const y1 = (dy + 1) * sy;
    const iy0 = Math.max(0, Math.floor(y0));
    const iy1 = Math.min(SRC_H, Math.ceil(y1 - 1e-6));
    for (let dx = 0; dx < bw; dx += 1) {
      const x0 = srcX0 + dx * sx;
      const x1 = srcX0 + (dx + 1) * sx;
      const ix0 = Math.max(0, Math.floor(x0));
      const ix1 = Math.min(SRC_W, Math.ceil(x1 - 1e-6));
      let pr = 0;
      let pg = 0;
      let pb = 0;
      let pa = 0;
      let area = 0;
      for (let yy = iy0; yy < iy1; yy += 1) {
        const oy0 = Math.max(y0, yy);
        const oy1 = Math.min(y1, yy + 1);
        if (oy1 <= oy0) continue;
        const wy = oy1 - oy0;
        for (let xx = ix0; xx < ix1; xx += 1) {
          const ox0 = Math.max(x0, xx);
          const ox1 = Math.min(x1, xx + 1);
          if (ox1 <= ox0) continue;
          const w = (ox1 - ox0) * wy;
          const idx = (yy * SRC_W + xx) * 4;
          const a = src[idx + 3] / 255;
          pr += src[idx] * a * w;
          pg += src[idx + 1] * a * w;
          pb += src[idx + 2] * a * w;
          pa += a * w;
          area += w;
        }
      }
      const o = (dy * bw + dx) * 4;
      if (pa <= 0 || area <= 0) {
        od[o] = 0;
        od[o + 1] = 0;
        od[o + 2] = 0;
        od[o + 3] = 0;
      } else {
        od[o] = Math.round(pr / pa);
        od[o + 1] = Math.round(pg / pa);
        od[o + 2] = Math.round(pb / pa);
        od[o + 3] = Math.round(255 * Math.min(1, pa / area));
      }
    }
  }
  ctx.putImageData(out, 0, 0);
}

function useBrandCanvas(mascot: boolean) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const cv = ref.current;
    if (!cv) return;
    drawBrand(cv, mascot);
    const redraw = () => drawBrand(cv, mascot);
    window.addEventListener("resize", redraw);
    return () => window.removeEventListener("resize", redraw);
  }, [mascot]);
  return ref;
}

/// 字标 lockup（可见，CSS 宽 106px）。点击交给父级 button。
export function BrandLockup() {
  const ref = useBrandCanvas(false);
  return <canvas ref={ref} className="brand-lockup" width={106} role="img" aria-label="crevv" />;
}

/// 吉祥物（原型在展开态隐藏，只在折叠态显示）；保留 data-testid 契约。
export function BrandMascot() {
  const ref = useBrandCanvas(true);
  return <canvas ref={ref} className="brand-mascot" width={34} aria-hidden="true" data-testid="mascot" />;
}
