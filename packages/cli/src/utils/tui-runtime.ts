/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/** The environment variable that selects the TUI renderer. （TUI レンダラーを選択する環境変数。） */
export const TUI_RENDERER_ENV_VAR = 'QWEN_TUI_RENDERER';

/**
 * Turns the ink fallback into a hard failure. The silent fallback is the
 * right user-facing behavior, but the renderer-matrix E2E legs need "green
 * run really exercised opentui": with this set, an explicit opentui request
 * that cannot be served — the runtime cannot load the native renderer, or
 * the OpenTUI entry fails to boot — throws instead of serving ink. Never set
 * it in product defaults.
 *
 * 日本語
 * Ink への切り替えをエラー扱いにする。通常は通知せずに切り替えるのが適切だが、
 * レンダラー別の E2E テストでは、成功した実行で OpenTUI を実際に使ったことを保証したい。
 * これを設定すると、明示的に opentui を指定しながら、ネイティブレンダラーを読み込めない、
 * または OpenTUI のエントリーを起動できないとき、Ink に切り替えず例外を投げる。
 * 製品の既定値では設定しない。
 */
export const TUI_RENDERER_STRICT_ENV_VAR = 'QWEN_TUI_RENDERER_STRICT';

/** The only non-default renderer value this gate recognizes. （既定以外でこの判定が受け付ける唯一のレンダラー値。） */
export const OPEN_TUI_RENDERER_VALUE = 'opentui';

/** Minimum Bun version supported by the OpenTUI runtime. （OpenTUI ランタイムが対応する Bun の最小バージョン。） */
export const MIN_BUN_VERSION = '1.3.0';

/**
 * Parses a dotted version string into its numeric segments. Non-numeric or
 * missing segments stop the parse; a leading `v` is tolerated.
 *
 * 日本語
 * ドット区切りのバージョン文字列を数値の要素に分ける。
 * 数値でない要素や欠けた要素で解析を止める。先頭の `v` は許容する。
 */
export function parseVersion(version: string): number[] {
  const cleaned = version.trim().replace(/^v/i, '');
  const segments: number[] = [];
  for (const part of cleaned.split('.')) {
    // A segment like "3-beta" contributes its leading integer only.
    //
    // 日本語
    // "3-beta" のような要素は、先頭の整数部分だけを使う。
    const match = /^(\d+)/.exec(part);
    if (!match) break;
    segments.push(Number(match[1]));
  }
  return segments;
}

/**
 * Returns -1 when a < b, 0 when equal, 1 when a > b. Numerically equal
 * versions break the tie semver-style: a pre-release sorts below its release
 * (`1.3.0-beta < 1.3.0`), so a floor of `1.3.0` rejects `1.3.0-beta`.
 *
 * 日本語
 * a < b なら -1、等しければ 0、a > b なら 1 を返す。数値が同じ場合は semver の規則に従い、
 * プレリリースを正式版より前に並べる（`1.3.0-beta < 1.3.0`）。
 * 最低バージョンが `1.3.0` なら `1.3.0-beta` は受け付けない。
 */
export function compareVersions(a: string, b: string): -1 | 0 | 1 {
  const as = parseVersion(a);
  const bs = parseVersion(b);
  const length = Math.max(as.length, bs.length);
  for (let i = 0; i < length; i++) {
    const left = as[i] ?? 0;
    const right = bs[i] ?? 0;
    if (left !== right) return left < right ? -1 : 1;
  }
  const aPre = a.includes('-');
  const bPre = b.includes('-');
  if (aPre !== bPre) return aPre ? -1 : 1;
  return 0;
}

export interface RuntimeVersionProbe {
  /** e.g. "1.3.14" when running under Bun, otherwise undefined. （Bun で実行している場合は "1.3.14" など。それ以外は undefined。） */
  bun?: string;
  /** e.g. "26.4.0" when running under Node, otherwise undefined. （Node.js で実行している場合は "26.4.0" など。それ以外は undefined。） */
  node?: string;
}

/**
 * Whether the current runtime supports OpenTUI. Node launches must hand off
 * to Bun; otherwise the entry stays on ink.
 *
 * 日本語
 * 現在のランタイムが OpenTUI に対応するかどうか。
 * Node.js で起動した場合は Bun に処理を渡す必要がある。渡せなければ Ink を使う。
 */
export function isOpenTuiRuntimeSupported(
  probe: RuntimeVersionProbe = {
    bun: process.versions['bun'],
    node: process.versions['node'],
  },
): boolean {
  if (probe.bun) {
    return compareVersions(probe.bun, MIN_BUN_VERSION) >= 0;
  }
  return false;
}
