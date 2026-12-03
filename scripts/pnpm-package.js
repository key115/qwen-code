/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ルート package.json の `packageManager` フィールド
// （例: "pnpm@10.12.1"）を取り出し、pnpm のバージョンが厳密に固定されているかを検証する。
// scripts/setup-worktree.js などが corepack 経由で同じ pnpm を起動する際に使う。
// 固定されていないと、開発者ごとに異なる pnpm でインストールされ、CI
// （--frozen-lockfile）と結果がずれる恐れがある。
// 【補足】`packageJson` は JSON.parse 済みのオブジェクト。検証に通れば
// `packageManager` の文字列をそのまま返し、不正なら Error を投げる。
export function getPinnedPnpmPackage(packageJson) {
  const packageManager = packageJson.packageManager;
  // `corepack use pnpm@x.y.z` appends an integrity suffix
  // (+sha512.<128 hex chars>); accept it so the command corepack itself
  // writes cannot break the bootstrap, but reject everything else.
  // `corepack use pnpm@x.y.z` は整合性サフィックス（+sha512.<128 桁の16進>）を付け足す。
  // corepack 自身が書くこの形式でブートストラップが壊れないよう許可するが、
  // それ以外の形式（範囲指定やタグなど）はすべて拒否する。
  // 【補足】`packageManager ?? ''` は null/undefined のとき空文字にする Null 合体演算子。
  // フィールドが無い場合も正規表現に一致せず、下の Error になる。
  if (
    !/^pnpm@\d+\.\d+\.\d+(\+sha512\.[0-9a-f]{128})?$/.test(packageManager ?? '')
  ) {
    throw new Error('packageManager must pin an exact pnpm version');
  }

  return packageManager;
}
