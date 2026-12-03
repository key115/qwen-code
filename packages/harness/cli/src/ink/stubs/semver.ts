/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

// 【補足】このファイルの役割: npm の semver パッケージの代わりに使う、最小限のバージョン比較実装。
// 呼び出し元: packages/harness/cli/src/ui/constants/shortcuts.ts（Node.js / Bun のバージョンで
// Windows の VT モード対応可否を判定する gte()）。
// 【補足】数値部分を「.」で区切って先頭から比較するだけで、プレリリース（-rc.1 等）やビルドメタデータは
// 正しく扱わない（'1.2.3-rc' の '3-rc' は parseInt で 3 になる）。用途がランタイムのバージョン比較に限られるため十分。
//
// 【補足】parse: 先頭の 'v' を除いて数値配列にする。数値でない部分は 0 として扱う。
function parse(v: string): number[] {
  return v
    .replace(/^v/, '')
    .split('.')
    .map((n) => parseInt(n, 10) || 0);
}

// 【補足】compare: a > b なら 1、a < b なら -1、等しければ 0。長さが違う場合は不足分を 0 とみなす
// （'1.2' と '1.2.0' は等しい）。戻り値型 `-1 | 0 | 1` は数値リテラル型のユニオン（Java の int より狭い型）。
function compare(a: string, b: string): -1 | 0 | 1 {
  const va = parse(a);
  const vb = parse(b);
  for (let i = 0; i < Math.max(va.length, vb.length); i++) {
    const na = va[i] ?? 0;
    const nb = vb[i] ?? 0;
    if (na > nb) return 1;
    if (na < nb) return -1;
  }
  return 0;
}

export function gt(a: string, b: string): boolean {
  return compare(a, b) === 1;
}

export function gte(a: string, b: string): boolean {
  return compare(a, b) >= 0;
}
