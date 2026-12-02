/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * True iff `ino` can be used as proof of file identity.
 *
 * FAT/exFAT and some SMB-style filesystems do not expose inode numbers, and
 * Node reports `Stats.ino === 0` for every file on them. Comparing or keying
 * by `dev:ino` there collapses unrelated files onto one identity, so callers
 * that rely on inode identity for a correctness or security decision must
 * treat zero as "unverifiable" rather than as a value that can match.
 *
 * `ino` is a `bigint` under `stat(..., { bigint: true })`, and `0n !== 0` is
 * `true` in JS, so the comparison goes through `Number` to cover both shapes.
 *
 * 日本語
 * `ino`（inode 番号）をファイル同一性の証拠として使える場合に限り true を返す。
 *
 * FAT/exFAT や一部の SMB 系ファイルシステムは inode 番号を提供せず、Node はそこでは
 * すべてのファイルについて `Stats.ino === 0` を返す。そこで `dev:ino` による比較やキー付けを行うと
 * 無関係なファイルが 1 つの識別子に潰れてしまう。したがって、正しさやセキュリティ上の判断に
 * inode による同一性を使う呼び出し元は、0 を「一致しうる値」ではなく「検証不能」として扱う必要がある。
 *
 * `stat(..., { bigint: true })` の場合 `ino` は `bigint` になり、JS では `0n !== 0` が `true` になる
 * （bigint と number は厳密等価で比較できない）。そのため両方の形に対応するよう `Number` を経由して比較する。
 *
 * 【補足】このファイルの役割: inode の有効性判定のみを提供する小さなユーティリティ。
 * 主な利用箇所: packages/cli/src/commands/review/lib/same-file.ts、
 * packages/cli/src/utils/conversation-directory-identity.ts、packages/cli/src/serve/managed-scratch-workspace.ts。
 */
export function hasVerifiableInode(ino: number | bigint): boolean {
  return Number(ino) !== 0;
}
