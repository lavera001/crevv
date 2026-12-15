// Code-drawn pixel art (AC-DSK-4): the 106px sidebar logo and the little
// robot mascot (antenna + white feet). Drawn on <canvas> from bitmaps —
// no image assets, no network.

import { colors } from "./tokens";

export const LOGO_SIZE = 106;

// 16x16 grid scaled to 106px: the letter C with a bite, v10 style.
const LOGO_BITMAP = [
  "................",
  "..##########....",
  ".############...",
  ".##........##...",
  ".##.............",
  ".##.............",
  ".##.............",
  ".##.............",
  ".##.............",
  ".##.............",
  ".##.............",
  ".##........##...",
  ".############...",
  "..##########....",
  "................",
  "................",
];

// 16x16 robot mascot: two eyes, an antenna, a body, white feet.
const MASCOT_BITMAP = [
  "................",
  ".......##.......",
  "......####......",
  ".......##.......",
  "....########....",
  "...##########...",
  "...#..#..#..#...",
  "...##########...",
  "...#.######.#...",
  "...#.######.#...",
  "...##########...",
  "....########....",
  ".....##..##.....",
  ".....##..##.....",
  "....####..####..",
  "................",
];

function drawBitmap(
  canvas: HTMLCanvasElement,
  bitmap: string[],
  size: number,
  fill: string,
  accent?: { x: number; y: number; color: string },
): void {
  const context = canvas.getContext("2d");
  if (!context) return;
  const rows = bitmap.length;
  const cols = bitmap[0].length;
  const cell = size / Math.max(rows, cols);
  context.clearRect(0, 0, canvas.width, canvas.height);
  for (let y = 0; y < rows; y += 1) {
    for (let x = 0; x < cols; x += 1) {
      if (bitmap[y][x] !== "#") continue;
      context.fillStyle =
        accent && accent.x === x && accent.y === y ? accent.color : fill;
      context.fillRect(
        Math.round(x * cell),
        Math.round(y * cell),
        Math.ceil(cell),
        Math.ceil(cell),
      );
    }
  }
}

export function drawLogo(canvas: HTMLCanvasElement): void {
  canvas.width = LOGO_SIZE;
  canvas.height = LOGO_SIZE;
  drawBitmap(canvas, LOGO_BITMAP, LOGO_SIZE, colors.accent, {
    x: 2,
    y: 1,
    color: colors.textPrimary,
  });
}

export function drawMascot(canvas: HTMLCanvasElement): void {
  canvas.width = LOGO_SIZE;
  canvas.height = LOGO_SIZE;
  drawBitmap(canvas, MASCOT_BITMAP, LOGO_SIZE, colors.textPrimary, {
    x: 8,
    y: 1,
    color: colors.accent,
  });
}
