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
 *
 * 日本語
 * ツールチェーンの事前確認（preflight）に使う空きディスク容量の下限（バイト）。
 *
 * 実際のレビューで確認した事例: 空きが約 2.7G の状態で、このモノレポの `npm ci` が 33 秒
 * 動いた後 `ENOSPC` で失敗し、満杯になったディスクがこのコマンドの後に予定されていた
 * すべてのエージェントを失敗させた — コマンドがディスクを埋めると、その失敗はそのコマンド
 * だけでは収まらない。インストール後の `node_modules` は約 1.4G あり、npm はツリーを展開する
 * 間に同じファイルシステムへキャッシュや一時ファイルも書くので、インストールを安心して
 * 任せられる最低限が 3 GiB である。ビルド段階が書く量はずっと少ない（`dist/` と
 * tsbuildinfo）ので、低めの下限にする — コンパイルがディスクを埋める原因にならない程度。
 * 締め切り（deadline）と同じく、下限を満たさない場合はスキップして開示するだけで、指摘
 * （finding）にはしない: コマンドが収まらない環境は差分の欠陥ではない。
 */
export const INSTALL_MIN_FREE_BYTES = 3 * 1024 ** 3;
export const BUILD_MIN_FREE_BYTES = 1024 ** 3;

/**
 * Free bytes on the filesystem holding `dir`, or `null` where that cannot be
 * measured (`statfsSync` is not available on every platform). An unmeasurable
 * disk lets the run proceed: the preflight exists to prevent failures, not to
 * invent them.
 *
 * 日本語
 * `dir` を置くファイルシステムの空きバイト数。測定できない場合は `null`（`statfsSync` は
 * すべてのプラットフォームで使えるわけではない）。測れないディスクなら実行を続ける:
 * 事前確認は失敗を防ぐためのもので、失敗をでっち上げるためのものではない。
 */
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
