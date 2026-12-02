/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /review のツールチェーン事前確認（preflight）で使う空きディスク容量の
// 下限値と測定関数を提供する。主な呼び出し元は lib/npm-toolchain.ts で、`npm ci` の前に
// INSTALL_MIN_FREE_BYTES、ビルドの前に BUILD_MIN_FREE_BYTES と freeDiskBytes() の結果を比べ、
// 不足ならそのコマンドをスキップして理由を報告する（レビュー指摘にはしない）。

import { statfsSync } from 'node:fs';

/**
 * Free-disk floors for the toolchain preflights, in bytes.
 *
 * Dogfooded on a live review: with ~2.7G free, `npm ci` on this monorepo ran 33
 * seconds, died on `ENOSPC`, and the now-full disk went on to fail every agent
 * scheduled after this command — a disk a command fills is not a failure that
 * stays contained to that command. The installed `node_modules` here is ~1.4G,
 * and npm stages cache and temp writes on the same filesystem while it
 * materialises the tree, so 3 GiB is the least an install can be trusted with.
 * The build phase writes far less (`dist/` and tsbuildinfo) and gets a lower
 * floor — enough that a compile cannot be the thing that fills the disk.
 * Like the deadline, a floor violation is skip-and-disclose, never a finding:
 * an environment that cannot fit the command is not a defect in the diff.
 */
// ツールチェーンの事前確認に使う空きディスク容量の下限（バイト）。
// 実際のレビューでは約2.7G の空きでこのモノレポの `npm ci` が33秒後に `ENOSPC` になり、その後もディスクが満杯のままで、予定していたすべてのエージェントが失敗した。
// インストール後の node_modules は約1.4G あり、npm は展開中に同じファイルシステムにキャッシュや一時ファイルも置くので、インストールには少なくとも3 GiB の空きを見込む。
// ビルドが書くのは主に `dist/` と tsbuildinfo で必要量が小さく、コンパイルでディスクが埋まらない程度の低い下限にする。
// 締め切り超過と同じく、下限を満たさなければスキップして報告する。
// 実行環境の容量不足を差分の欠陥として指摘しない。
export const INSTALL_MIN_FREE_BYTES = 3 * 1024 ** 3;
export const BUILD_MIN_FREE_BYTES = 1024 ** 3;

/**
 * Free bytes on the filesystem holding `dir`, or `null` where that cannot be
 * measured (`statfsSync` is not available on every platform). An unmeasurable
 * disk lets the run proceed: the preflight exists to prevent failures, not to
 * invent them.
 */
// `dir` を置くファイルシステムの空きバイト数。
// 測定できない場合は null（`statfsSync` がないプラットフォームもある）。
// 事前確認は失敗を防ぐためのものなので、測れないだけなら続行する。
export function freeDiskBytes(dir: string): number | null {
  try {
    const s = statfsSync(dir);
    // 【補足】bavail は一般ユーザーが使える空きブロック数（root 予約分を除く）、bsize はブロックサイズ。
    return s.bavail * s.bsize;
  } catch {
    return null;
  }
}

// 【補足】バイト数を GiB 単位の小数 1 桁の文字列にする。npm-toolchain.ts のスキップ理由の
// メッセージ（例: "2.7G free, need ~3.0G"）で使う。
export const gib = (bytes: number): string => (bytes / 1024 ** 3).toFixed(1);
