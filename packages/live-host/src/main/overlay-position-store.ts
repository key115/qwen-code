// 【補足】このファイルの役割: ユーザーがドラッグして動かしたオーバーレイ（画面上に浮かぶ
// Live の球体 UI ウィンドウ）の位置を userData/overlay-position.json に保存・復元する。
// - readOverlayPosition() は packages/live-host/src/main/index.ts の createOverlay() から、
//   初回ウィンドウ作成時に呼ばれる（保存が無ければ画面右下の既定位置を使う）。
// - saveOverlayPosition() は index.ts の persistOverlayPosition()（ドラッグ終了時など）から呼ばれる。
// 座標値の検証は overlay-position.ts の isOverlayPosition() を利用する。
import { randomUUID } from 'node:crypto';
import {
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { isOverlayPosition, type OverlayPosition } from './overlay-position.ts';

// 【補足】保存済み位置を読み、有限かつ常識的な範囲（±1,000,000）の数値なら整数に丸めて返す。
// ファイルが無い・壊れている場合は undefined（＝カスタム位置なし）を返し、呼び出し側が既定位置を使う。
export function readOverlayPosition(path: string): OverlayPosition | undefined {
  try {
    const value: unknown = JSON.parse(readFileSync(path, 'utf8'));
    return isOverlayPosition(value)
      ? { x: Math.round(value.x), y: Math.round(value.y) }
      : undefined;
  } catch {
    return undefined;
  }
}

// 【補足】位置を検証してから「一時ファイル（'wx' で排他作成, 0o600）→ rename」でアトミックに保存する。
// 不正値なら TypeError を投げる（呼び出し元 persistOverlayPosition() が catch して診断ログに残す）。
export function saveOverlayPosition(
  path: string,
  point: OverlayPosition,
): void {
  if (!isOverlayPosition(point))
    throw new TypeError('Invalid overlay position');
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(
      temporary,
      JSON.stringify({ x: Math.round(point.x), y: Math.round(point.y) }),
      { flag: 'wx', mode: 0o600 },
    );
    renameSync(temporary, path);
  } finally {
    try {
      unlinkSync(temporary);
    } catch {
      /* Rename already consumed the temporary file. */
      // rename によって一時ファイルは既に消費（移動）済み。
    }
  }
}
