/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: semver 風のバージョン文字列を比較する小さな自前実装。
// 外部ライブラリ（semver）に依存せず、"v1.2.3" や "1.2.3-beta.1" のような文字列の大小を判定する。
// 主な呼び出し元: src/installation/nativeVersionStore.ts（インストール済みバージョンを新しい順に並べる sort）。
// パッケージ公開 API として packages/harness/cli/installation.ts からも再 export されている。
// 【補足】なお qwen/operations.ts は同名の compareVersions を semver パッケージから import しており、こちらとは別物。

// 【補足】parseVersion() の戻り値の型。segments は "1.2.3" → [1, 2, 3]、
// prerelease は "-" 以降の文字列（例: "beta.1"）で、無ければ null。
// TypeScript の interface は Java の interface と違い「値の形（構造）」だけを表す型で、実行時には消える。
interface ParsedVersion {
  segments: number[];
  prerelease: string | null;
}

/**
 * Parse a version string into numeric segments and an optional pre-release tag.
 * Strips a leading 'v' / 'V' prefix if present.
 */
// バージョン文字列を数値の要素と任意のプレリリースタグに分解する。
// 先頭に 'v' または 'V' があれば取り除く。
// 【補足】処理例: "v1.2.3-beta.1" → 'v' 除去 → "-" で分割し core="1.2.3", rest=["beta.1"]
// → { segments: [1, 2, 3], prerelease: "beta.1" }。数値にできない要素は 0 として扱う（例外は投げない）。
// `const [core, ...rest] = ...` は配列の分割代入（先頭要素と残り）で、Java にはない構文。
function parseVersion(v: string): ParsedVersion {
  const cleaned = v.replace(/^[vV]/, '');
  const [core, ...rest] = cleaned.split('-');
  const prerelease = rest.length > 0 ? rest.join('-') : null;
  const segments = (core ?? '').split('.').map((s) => {
    const n = parseInt(s, 10);
    return Number.isNaN(n) ? 0 : n;
  });
  return { segments, prerelease };
}

/**
 * Compare pre-release identifiers per semver §11:
 *   – Identifiers consisting of only digits are compared numerically.
 *   – Alphanumeric identifiers are compared lexically (ASCII sort).
 *   – Numeric identifiers always have lower precedence than alphanumeric.
 *   – Fewer identifiers → lower precedence when all preceding are equal.
 */
// semver §11 に従ってプレリリース識別子を比較する:
//   – 数字だけの識別子は数値として比較する。
//   – 英数字の識別子は ASCII 順の辞書順で比較する。
//   – 数字だけの識別子は常に英数字の識別子より低い優先度になる。
//   – 先行する識別子がすべて等しければ、識別子の数が少ない方が低い。
// 【補足】戻り値の型 `-1 | 0 | 1` はリテラル型のユニオン型で、この 3 値以外を返すとコンパイルエラーになる
// （Java の int より厳密）。例: "alpha" < "alpha.1" < "beta" < "beta.2" < "beta.11" < "rc.1"。
function comparePrerelease(a: string, b: string): -1 | 0 | 1 {
  const partsA = a.split('.');
  const partsB = b.split('.');
  const len = Math.max(partsA.length, partsB.length);

  for (let i = 0; i < len; i++) {
    const pa = partsA[i];
    const pb = partsB[i];

    // 【補足】片方の識別子が尽きた場合（例: "beta" と "beta.1"）は短い方を低いとみなす。
    // 3 行目の両方 undefined のケースはループ範囲上起こらないが、型を絞り込む（narrowing）ために必要。
    if (pa === undefined && pb !== undefined) return -1;
    if (pa !== undefined && pb === undefined) return 1;
    if (pa === undefined || pb === undefined) return 0;

    const aIsNum = /^\d+$/.test(pa);
    const bIsNum = /^\d+$/.test(pb);

    if (aIsNum && bIsNum) {
      const diff = parseInt(pa, 10) - parseInt(pb, 10);
      if (diff > 0) return 1;
      if (diff < 0) return -1;
    } else if (aIsNum && !bIsNum) {
      return -1;
    } else if (!aIsNum && bIsNum) {
      return 1;
    } else {
      if (pa > pb) return 1;
      if (pa < pb) return -1;
    }
  }

  return 0;
}

/**
 * Compare two semver-like version strings.
 *
 * Returns:
 *    1  if a is newer than b
 *    0  if a and b are equal
 *   -1  if a is older than b
 *
 * Handles:
 *   – Numeric segment comparison (major.minor.patch.…)
 *   – Pre-release ordering per semver §11 (e.g. 1.0.0-alpha < 1.0.0-beta < 1.0.0)
 *   – Leading 'v' prefix stripping
 *   – Segments of different lengths (missing segments treated as 0)
 *
 * Exported for unit testing.
 */
// semver に似た形式の 2 つのバージョン文字列を比較する。
//
// 戻り値:
//    1  a が b より新しい
//    0  a と b が等しい
//   -1  a が b より古い
//
// 対応する仕様:
//   – 数値要素の比較（major.minor.patch.…）
//   – semver §11 に従うプレリリースの順序（例: 1.0.0-alpha < 1.0.0-beta < 1.0.0）
//   – 先頭の 'v' の除去
//   – 要素数が異なる場合（欠けている要素は 0 とみなす。例: "1.2" と "1.2.0" は等しい）
//
// 単体テスト用に export している。
// 【補足】Array.prototype.sort の比較関数としてそのまま使える形（負/0/正）なので、
// nativeVersionStore.ts では `sort((a, b) => compareVersions(b.version, a.version))` で降順（新しい順）に並べている。
// 【補足】ビルドメタデータ（"+build.1"）は特別扱いしないが、parseInt が数字以外で読み取りを止めるため
// "1.0.5+build" の最終要素は 5 になり、結果的に無視される（プレリリースと併用した "-beta+build" は除く）。
export function compareVersions(a: string, b: string): -1 | 0 | 1 {
  const parsedA = parseVersion(a);
  const parsedB = parseVersion(b);

  // Compare numeric segments (major.minor.patch…)
  // 数値部分（major.minor.patch…）を比較する。
  const maxLen = Math.max(parsedA.segments.length, parsedB.segments.length);
  for (let i = 0; i < maxLen; i++) {
    const segA = parsedA.segments[i] ?? 0;
    const segB = parsedB.segments[i] ?? 0;
    if (segA > segB) return 1;
    if (segA < segB) return -1;
  }

  // Numeric parts are equal — compare pre-release.
  // No pre-release > has pre-release (e.g. 1.0.0 > 1.0.0-beta).
  // 数値部分がすべて等しいので、プレリリース部分を比較する。
  // プレリリース識別子がない方が優先される（例：1.0.0 > 1.0.0-beta）。
  if (!parsedA.prerelease && parsedB.prerelease) return 1;
  if (parsedA.prerelease && !parsedB.prerelease) return -1;
  if (parsedA.prerelease && parsedB.prerelease) {
    return comparePrerelease(parsedA.prerelease, parsedB.prerelease);
  }

  return 0;
}

// ---------------------------------------------------------------------------
// Local version file helpers
// ---------------------------------------------------------------------------
// ローカルのバージョンファイルを扱う補助関数
// 【注意: 実装との差異】この見出しの後に補助関数は定義されていない（ファイルはここで終わる）。
// 【推測】実体は nativeVersionStore.ts などへ移され、見出しだけが残ったもの。
