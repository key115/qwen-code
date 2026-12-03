import { ActionableError } from './robot';

// coord-norm.ts — Opt-in 0–1000 relative-coordinate shim for mobile-mcp.
//
// Mirrors packages/cua-driver's coord_norm.rs design. Default off = pixel
// passthrough (zero behavior change). When on, input coordinates are
// denormalized from 0–scale to device pixels/points before reaching the
// backend. Query tools (get_screen_size, list_elements) return real pixel
// values — the model learns the coordinate system from tool descriptions
// and server instructions.
//
// Env vars:
//   MOBILE_MCP_COORDINATE_SPACE  "0" (default, off) | "1" (on)
//   MOBILE_MCP_COORDINATE_SCALE  default 1000
//
// 日本語
// coord-norm.ts — mobile-mcp 用の、オプトイン（明示的に有効化したときだけ動く）0〜1000 相対座標の互換層（shim）。
//
// packages/cua-driver の coord_norm.rs の設計を踏襲している。既定はオフで、ピクセル値を
// そのまま通す（挙動は一切変わらない）。オンのときは、入力座標を 0〜scale から端末の
// ピクセル/ポイントへ逆正規化（denormalize）してからバックエンドに渡す。問い合わせ系ツール
// （get_screen_size、list_elements）は実際のピクセル値を返す — モデルは座標系を
// ツール説明とサーバーの instructions から学ぶ。
//
// 環境変数:
//   MOBILE_MCP_COORDINATE_SPACE  "0"（既定、オフ）| "1"（オン）
//   MOBILE_MCP_COORDINATE_SCALE  既定 1000
//
// 【補足】Qwen VL 系モデルは画面座標を 0〜1000 の相対値で出力する（computer_use / mobile_use の慣習）ため、
// それを実機の解像度に変換する目的で存在する。主な呼び出し元は ./server.ts の tool() ラッパーで、
// 各ツール実行前に denormalizeArgs() で引数を書き換え、ツール説明文を rewriteDescription() で書き換える。
// 【注意: 実装との差異】README には「list_elements の座標と get_screen_size を 0-1000 に正規化して返す」
// とあるが、このファイルのコメントと server.ts の実装では問い合わせ系は実ピクセル値を返している。

// ── Global config (read once at module load) ─────────────────────────────────
// ── グローバル設定（モジュール読み込み時に 1 回だけ読む）──
// 【注意: 実装との差異】見出しは「読み込み時に 1 回だけ読む」だが、実際の isNormalized() /
// coordinateScale() は呼ばれるたびに process.env を読む（キャッシュしていない）。

// 【補足】相対座標モードが有効か。server.ts の各所（説明文の書き換え、引数変換、スクリーンショット時の注意文追加）で参照される。

export function isNormalized(): boolean {
  return process.env.MOBILE_MCP_COORDINATE_SPACE === '1';
}

// 【補足】相対座標のフルスケール値。未設定・数値でない・0 以下なら 1000 にフォールバックする
// （mobile_use の慣習に合わせる場合は 999 を指定する）。
export function coordinateScale(): number {
  const raw = parseInt(process.env.MOBILE_MCP_COORDINATE_SCALE || '1000', 10);
  return isNaN(raw) || raw <= 0 ? 1000 : raw;
}

// ── Scalar conversion ────────────────────────────────────────────────────────
// ── スカラー値の変換 ──

// 【補足】相対値 → ピクセル。例: norm=500, dim=1080, scale=1000 → 540。

export function normToPx(norm: number, dim: number, scale: number): number {
  return Math.round((norm / scale) * dim);
}

// ── Per-tool coordinate field mapping ────────────────────────────────────────
// ── ツールごとの座標フィールド対応表 ──

interface CoordField {
  field: string;
  isX: boolean; // true = scale by width, false = scale by height （true なら幅で、false なら高さで換算する）
}

// 【補足】座標を引数に取るツール名 → 変換対象フィールドの一覧。ここに無いツールは変換しない。
// swipe の x/y はスワイプ開始点。distance は向きに依存するので denormalizeArgs() 内で別扱い。
const INPUT_COORD_FIELDS: Record<string, CoordField[]> = {
  mobile_click_on_screen_at_coordinates: [
    { field: 'x', isX: true },
    { field: 'y', isX: false },
  ],
  mobile_double_tap_on_screen: [
    { field: 'x', isX: true },
    { field: 'y', isX: false },
  ],
  mobile_long_press_on_screen_at_coordinates: [
    { field: 'x', isX: true },
    { field: 'y', isX: false },
  ],
  mobile_swipe_on_screen: [
    { field: 'x', isX: true },
    { field: 'y', isX: false },
  ],
};

// ── Per-device screen size cache ─────────────────────────────────────────────
// ── 端末ごとの画面サイズキャッシュ ──
// 【補足】変換のたびに端末へ画面サイズを問い合わせると遅いため、deviceId → サイズを
// モジュール内の Map にキャッシュする。server.ts の ensureScreenSize() がキャッシュ未登録時に
// robot.getScreenSize() で取得して登録し、画面回転（mobile_set_orientation）で
// invalidateScreenSize() により破棄される（縦横が入れ替わるため）。

const screenSizeCache = new Map<string, { width: number; height: number }>();

export function cacheScreenSize(
  deviceId: string,
  width: number,
  height: number,
): void {
  screenSizeCache.set(deviceId, { width, height });
}

export function invalidateScreenSize(deviceId: string): void {
  screenSizeCache.delete(deviceId);
}

export function getCachedScreenSize(
  deviceId: string,
): { width: number; height: number } | undefined {
  return screenSizeCache.get(deviceId);
}

// ── Input: denormalize 0–scale → pixels/points ──────────────────────────────
// ── 入力: 0〜scale をピクセル/ポイントへ逆正規化する ──

// 【補足】ツール引数 args をその場で（破壊的に）書き換える。戻り値は無い。
// 範囲外（負数や scale 超え）の値は、モデルが誤ってピクセル座標を渡したとみなし、
// 修正方法を含む ActionableError を投げる（モデルにそのまま返され、再試行を促す）。
// args が Record<string, any> なのは、ツールごとに異なる引数をまとめて扱うため。

export function denormalizeArgs(
  toolName: string,
  args: Record<string, any>,
  screenWidth: number,
  screenHeight: number,
): void {
  const scale = coordinateScale();
  const fields = INPUT_COORD_FIELDS[toolName];
  if (!fields) return;

  for (const { field, isX } of fields) {
    if (typeof args[field] === 'number') {
      if (args[field] < 0 || args[field] > scale) {
        throw new ActionableError(
          `Coordinate '${field}' value ${args[field]} is out of the normalized range [0, ${scale}]. ` +
            `Use normalized coordinates (0-${scale}), not pixel coordinates.`,
        );
      }
      const dim = isX ? screenWidth : screenHeight;
      args[field] = normToPx(args[field], dim, scale);
    }
  }

  // swipe distance: scale by the axis matching the swipe direction
  // スワイプ距離: スワイプ方向に対応する軸の長さで換算する（上下なら高さ、左右なら幅）
  if (
    toolName === 'mobile_swipe_on_screen' &&
    typeof args.distance === 'number'
  ) {
    if (args.distance < 0 || args.distance > scale) {
      throw new ActionableError(
        `Swipe 'distance' value ${args.distance} is out of the normalized range [0, ${scale}]. ` +
          `Use normalized coordinates (0-${scale}), not pixel values.`,
      );
    }
    const dir = args.direction;
    const dim = dir === 'up' || dir === 'down' ? screenHeight : screenWidth;
    args.distance = normToPx(args.distance, dim, scale);
  }
}

// ── Query helpers ───────────────────────────────────────────────────────────
// ── 問い合わせ用ヘルパー ──
// 【補足】そのツールが座標引数を持つか。server.ts で「画面サイズ不明なのに座標変換が必要」な場合の
// エラー判定に使う。`in` 演算子はオブジェクトがそのキーを持つかを調べる（Map.containsKey 相当）。

export function hasCoordFields(toolName: string): boolean {
  return toolName in INPUT_COORD_FIELDS;
}

// ── Ingest: extract screen size from get_screen_size response ────────────────
// ── 取り込み: get_screen_size の応答文字列から画面サイズを抽出する ──
// 【補足】server.ts で mobile_get_screen_size 実行後に呼ばれ、応答テキストを正規表現で解析してキャッシュする。

export function ingestScreenSizeFromResult(
  deviceId: string,
  response: string,
): void {
  // Response format: "Screen size is WIDTHxHEIGHT pixels"
  // 応答の形式: "Screen size is 幅x高さ pixels"
  const match = response.match(/Screen size is (\d+)x(\d+)/);
  if (match) {
    cacheScreenSize(deviceId, parseInt(match[1], 10), parseInt(match[2], 10));
  }
}

// ── Description rewriting ────────────────────────────────────────────────────
// ── 説明文の書き換え ──
// 【補足】ツール説明・パラメータ説明中の "in pixels" を "in 0-1000 normalized coordinates" に置き換え、
// モデルに相対座標で答えさせる。\b は単語境界。server.ts の tool() ラッパー（ツール全体の説明）と
// 各パラメータの .describe(coordParamDesc(...)) から呼ばれる。coordParamDesc はモード無効時は原文のまま返す。

export function rewriteDescription(description: string): string {
  const scale = coordinateScale();
  return description.replace(
    /\bin pixels\b/g,
    `in 0-${scale} normalized coordinates`,
  );
}

export function coordParamDesc(baseDesc: string): string {
  if (!isNormalized()) return baseDesc;
  return rewriteDescription(baseDesc);
}
