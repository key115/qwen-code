#!/usr/bin/env node
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 同梱スキル `dataviz`（../SKILL.md, ../references/palette.md）が
// モデルに実行させるカラーパレット検証スクリプト。グラフの系列色として使う色の配列を受け取り、
// 1) 明度（OKLCH lightness）が表示モード（light/dark）の推奨帯に収まるか
// 2) 背景色とのコントラスト比が十分か（WCAG 方式の相対輝度で計算）
// 3) 色覚多様性（CVD: protanopia / deuteranopia / tritanopia）のシミュレーション下で
//    色どうしが見分けられるか（CIE Lab 空間の距離 DeltaE）
// を判定し、PASS / WARN / FAIL を返す。
// CLI としても（node validate_palette.js '#1d4ed8,#b45309' --mode light）、
// ES モジュールとしても（validatePalette() を import）使える。
// packages/core/src/skills/bundled-skills.integration.test.ts がこのファイルの同梱（存在）を確認している。
// 依存パッケージなしの素の JavaScript なのは、スキルの同梱ファイルとしてそのまま node で実行させるため【推測】。

import { resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

// 【補足】表示モードごとの基準。surface はグラフ背景色（RGB）、min/maxLightness は
// 線や棒などの「マーク」に許す OKLCH 明度の範囲、minContrast は背景に対する最小コントラスト比。
const MODE_CONFIG = {
  light: {
    surface: [255, 255, 255],
    minLightness: 0.25,
    maxLightness: 0.88,
    minContrast: 2.5,
  },
  dark: {
    surface: [17, 24, 39],
    minLightness: 0.45,
    maxLightness: 0.92,
    minContrast: 2.5,
  },
};

// 【補足】色覚多様性（Color Vision Deficiency）を近似する 3x3 変換行列。
// 線形 RGB に掛けて「その色覚でどう見えるか」をシミュレーションする（applyMatrix で使用）。
const CVD_MATRICES = {
  protanopia: [
    [0.56667, 0.43333, 0],
    [0.55833, 0.44167, 0],
    [0, 0, 1],
  ],
  deuteranopia: [
    [0.625, 0.375, 0],
    [0.7, 0.3, 0],
    [0, 0.3, 0.7],
  ],
  tritanopia: [
    [0.95, 0.05, 0],
    [0, 0.43333, 0.56667],
    [0, 0.475, 0.525],
  ],
};

// 【補足】色数の上限。CVD チェックは色の全ペアを比較する O(n^2) なので、極端な入力を弾く【推測】。
const MAX_PALETTE_COLORS = 50;

// 【補足】パレット検証の本体。input は '#rrggbb' / '#rgb' 形式の文字列配列、options.mode は 'light' | 'dark'。
// 戻り値は { status: 'PASS' | 'WARN' | 'FAIL', failures: string[], warnings: string[] }。
// 処理の流れ:
// 1. モード・色数・16 進表記の妥当性を確認（不正なら即 FAIL で返す）
// 2. 各色の明度帯とコントラストを確認（違反は failures）、彩度が低すぎる色は warnings
// 3. CVD 3 種それぞれで、背景とのコントラストと色ペア間の距離（DeltaE < 40）を確認（warnings）
// 4. Set で重複メッセージを除き、failures があれば FAIL、warnings だけなら WARN、なければ PASS
export function validatePalette(input, options = {}) {
  const mode = options.mode ?? 'light';
  const config = modeConfig(mode);
  const failures = [];
  const warnings = [];

  if (!config) {
    return {
      status: 'FAIL',
      failures: [`Unsupported mode "${mode}". Use "light" or "dark".`],
      warnings,
    };
  }

  if (input.length === 0) {
    return { status: 'FAIL', failures: ['No colors provided.'], warnings };
  }

  if (input.length > MAX_PALETTE_COLORS) {
    return {
      status: 'FAIL',
      failures: [
        `Palette has ${input.length} colors; maximum supported is ${MAX_PALETTE_COLORS}.`,
      ],
      warnings,
    };
  }

  const colors = input.map((value, index) => {
    const rgb = parseHexColor(value);
    if (!rgb) {
      failures.push(
        `Color ${index + 1} has invalid hex color syntax: ${value}`,
      );
      return null;
    }
    const oklch = rgbToOklch(rgb);
    return { value: normalizeHex(rgb), rgb, oklch };
  });

  if (failures.length > 0) {
    return { status: 'FAIL', failures, warnings };
  }

  for (const color of colors) {
    if (
      color.oklch.l < config.minLightness ||
      color.oklch.l > config.maxLightness
    ) {
      failures.push(
        `${color.value} has OKLCH lightness ${format(color.oklch.l)}, outside the ${mode} mark band ${config.minLightness}-${config.maxLightness}.`,
      );
    }

    if (color.oklch.c < 0.04) {
      warnings.push(
        `${color.value} has low OKLCH chroma ${format(color.oklch.c)} and may read as gray.`,
      );
    }

    const contrast = contrastRatio(color.rgb, config.surface);
    if (contrast < config.minContrast) {
      failures.push(
        `${color.value} contrast ${format(contrast)} is below ${config.minContrast}:1 against the ${mode} chart surface.`,
      );
    }
  }

  for (const [kind, matrix] of Object.entries(CVD_MATRICES)) {
    const simulated = colors.map((color) => {
      const rgb = applyMatrix(color.rgb, matrix);
      return { value: color.value, rgb, lab: rgbToLab(rgb) };
    });

    for (const color of simulated) {
      const contrast = contrastRatio(color.rgb, config.surface);
      if (contrast < config.minContrast) {
        warnings.push(
          `${color.value} contrast ${format(contrast)} is below ${config.minContrast}:1 against the ${mode} chart surface under colorblind ${kind} simulation.`,
        );
      }
    }

    for (let i = 0; i < simulated.length; i++) {
      for (let j = i + 1; j < simulated.length; j++) {
        const distance = labDistance(simulated[i].lab, simulated[j].lab);
        if (distance < 40) {
          warnings.push(
            `${simulated[i].value} and ${simulated[j].value} are close under colorblind ${kind} simulation (DeltaE ${format(distance)}); add secondary encoding such as labels, shape, or texture.`,
          );
        }
      }
    }
  }

  const uniqueFailures = [...new Set(failures)];
  const uniqueWarnings = [...new Set(warnings)];
  return {
    status:
      uniqueFailures.length > 0
        ? 'FAIL'
        : uniqueWarnings.length > 0
          ? 'WARN'
          : 'PASS',
    failures: uniqueFailures,
    warnings: uniqueWarnings,
  };
}

// 【補足】'#abc' / '#aabbcc' 形式を [r, g, b]（0〜255）に変換する。不正なら null。
// 3 桁形式は各桁を 2 回繰り返して 6 桁相当にする（'#abc' → '#aabbcc'）。
function parseHexColor(value) {
  if (typeof value !== 'string') return null;
  const hex = value.trim();
  const short = /^#([0-9a-f]{3})$/i.exec(hex);
  if (short) {
    return short[1].split('').map((part) => parseInt(part + part, 16));
  }
  const long = /^#([0-9a-f]{6})$/i.exec(hex);
  if (!long) return null;
  return [0, 2, 4].map((offset) =>
    parseInt(long[1].slice(offset, offset + 2), 16),
  );
}

function normalizeHex(rgb) {
  return `#${rgb.map((channel) => channel.toString(16).padStart(2, '0')).join('')}`;
}

// 【補足】sRGB をいったん線形 RGB に戻して行列を掛け、再び sRGB（0〜255）に戻す。
// 色の変換はガンマ補正を外した線形空間で行う必要があるため。
function applyMatrix(rgb, matrix) {
  const linear = rgb.map(srgbChannelToLinear);
  return matrix
    .map((row) => row[0] * linear[0] + row[1] * linear[1] + row[2] * linear[2])
    .map(linearChannelToSrgb);
}

// 【補足】WCAG 2.x のコントラスト比 (L1 + 0.05) / (L2 + 0.05)。1〜21 の値をとる。
function contrastRatio(left, right) {
  const l1 = relativeLuminance(left);
  const l2 = relativeLuminance(right);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

function relativeLuminance(rgb) {
  const [r, g, b] = rgb.map(srgbChannelToLinear);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

// 【補足】sRGB → XYZ → CIE Lab（D65 白色点）。Lab は人間の知覚差に近い距離を測れる色空間で、
// labDistance() のユークリッド距離が DeltaE（CIE76）になる。
function rgbToLab(rgb) {
  const [x, y, z] = rgbToXyz(rgb);
  const xn = 0.95047;
  const yn = 1;
  const zn = 1.08883;
  const fx = labPivot(x / xn);
  const fy = labPivot(y / yn);
  const fz = labPivot(z / zn);
  return {
    l: 116 * fy - 16,
    a: 500 * (fx - fy),
    b: 200 * (fy - fz),
  };
}

function rgbToXyz(rgb) {
  const [r, g, b] = rgb.map(srgbChannelToLinear);
  return [
    r * 0.4124564 + g * 0.3575761 + b * 0.1804375,
    r * 0.2126729 + g * 0.7151522 + b * 0.072175,
    r * 0.0193339 + g * 0.119192 + b * 0.9503041,
  ];
}

function labPivot(value) {
  return value > 0.008856 ? Math.cbrt(value) : 7.787 * value + 16 / 116;
}

// 【補足】sRGB → OKLab → OKLCH の l（明度, 0〜1）と c（彩度）を求める。色相 h は使わないので計算しない。
function rgbToOklch(rgb) {
  const [r, g, b] = rgb.map(srgbChannelToLinear);

  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);

  const okL = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  const okA = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const okB = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;

  return {
    l: okL,
    c: Math.sqrt(okA * okA + okB * okB),
  };
}

// 【補足】sRGB のガンマ補正を外す（0〜255 → 線形 0〜1）。下の linearChannelToSrgb はその逆変換で、
// 範囲外の値は 0〜1 にクランプしてから 0〜255 の整数に丸める。
function srgbChannelToLinear(channel) {
  const value = channel / 255;
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

function linearChannelToSrgb(channel) {
  const value = Math.max(0, Math.min(1, channel));
  const encoded =
    value <= 0.0031308 ? value * 12.92 : 1.055 * value ** (1 / 2.4) - 0.055;
  return Math.round(encoded * 255);
}

function labDistance(left, right) {
  return Math.sqrt(
    (left.l - right.l) ** 2 + (left.a - right.a) ** 2 + (left.b - right.b) ** 2,
  );
}

function format(value) {
  return Number(value.toFixed(3)).toString();
}

// 【補足】CLI 引数を解析する。`--mode dark` と `--mode=dark` の両形式に対応し、
// 最初の位置引数をカンマ区切りのパレット文字列として扱う。値がなければ終了コード 2 で終了する。
function parseArgs(argv) {
  let mode = 'light';
  let palette;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--mode') {
      if (!argv[i + 1] || argv[i + 1].startsWith('--')) {
        process.stderr.write(
          'Error: --mode requires a value (light or dark)\n',
        );
        process.exit(2);
      }
      mode = argv[++i];
    } else if (argv[i].startsWith('--mode=')) {
      mode = argv[i].slice('--mode='.length);
      if (!mode) {
        process.stderr.write(
          'Error: --mode requires a value (light or dark)\n',
        );
        process.exit(2);
      }
    } else if (!palette) {
      palette = argv[i];
    }
  }
  return { palette, mode };
}

// 【補足】1 行目に status を stdout へ出し、FAIL 詳細は stderr、WARN 詳細は stdout に出す。
function printResult(result) {
  process.stdout.write(`${result.status}\n`);
  for (const failure of result.failures) {
    process.stderr.write(`FAIL: ${failure}\n`);
  }
  for (const warning of result.warnings) {
    process.stdout.write(`WARN: ${warning}\n`);
  }
}

// 【補足】Object.hasOwn を使い、'toString' など Object.prototype 上の名前がモードとして通らないようにしている。
function modeConfig(mode) {
  return Object.hasOwn(MODE_CONFIG, mode) ? MODE_CONFIG[mode] : undefined;
}

// 【補足】ESM には CommonJS の `require.main === module` がないため、実行中スクリプトのパス
// （process.argv[1]）と自分自身のパスを比べて「CLI として直接実行されたか」を判定する。
// import された場合はこのブロックは実行されない。終了コード: FAIL=1、それ以外=0、使い方の誤り=2。
if (
  process.argv[1] &&
  fileURLToPath(import.meta.url) === resolve(process.argv[1])
) {
  const { palette, mode } = parseArgs(process.argv.slice(2));
  if (!palette) {
    process.stderr.write(
      "Usage: node validate_palette.js '#1d4ed8,#b45309,#166534' --mode light\n",
    );
    process.exit(2);
  }
  if (!modeConfig(mode)) {
    process.stderr.write(
      `Error: Unsupported mode "${mode}". Use "light" or "dark".\n`,
    );
    process.exit(2);
  }
  const result = validatePalette(
    palette
      .split(',')
      .map((color) => color.trim())
      .filter(Boolean),
    { mode },
  );
  printResult(result);
  process.exit(result.status === 'FAIL' ? 1 : 0);
}
