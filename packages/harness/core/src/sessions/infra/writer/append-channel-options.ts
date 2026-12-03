/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { TranscriptCommitObserver } from './commit-observer.js';
import type { TranscriptFileSystem } from './append-channel-file-system.js';

// 【補足】このファイルの役割: AppendChannel のコンストラクタ引数の型。
// 通常は WriterCoordinator.channelOptions()（writer-coordinator.ts）が組み立てる。
// - filePath: 書き込み先（正規化済みパス）。
// - flushIntervalMs: 追記をまとめて書き出すまでの待ち時間（既定 100ms）。
// - maxBatchBytes: 1 回の物理書き込みにまとめる最大バイト数（既定 1MiB）。
// - fileSystem: ファイル操作の差し替え口（テスト用）。
// - commitObserver: 書き込み成功ごとに呼ばれる通知コールバック。
// `?:` はオプショナル（省略可）プロパティ。Java のフィールドと違い、省略時は undefined になる。
export interface AppendChannelOptions {
  filePath: string;
  flushIntervalMs?: number;
  maxBatchBytes?: number;
  fileSystem?: TranscriptFileSystem;
  commitObserver?: TranscriptCommitObserver;
}
