/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { TranscriptCommitObserver } from './commit-observer.js';
import type { TranscriptFileSystem } from './append-channel-file-system.js';
import type { TranscriptPathFileSystem } from '../path/transcript-path-file-system.js';

// 【補足】このファイルの役割: WriterCoordinator のコンストラクタ引数の型。
// flushIntervalMs / maxBatchBytes はそのまま各 AppendChannel に引き継がれる。
// fileSystem は `A & B`（交差型 intersection type）で、ファイル書き込み操作とパス正規化用の realpath を
// 両方持つオブジェクトを要求する（Java で 2 つのインターフェースを同時に実装した型に近い）。
// commitObserver は最初から登録しておくコミット通知コールバック。
// 主な利用元: domain/impl/writer/default-session-transcript-store.ts の coordinatorOptions。
export interface WriterCoordinatorOptions {
  flushIntervalMs?: number;
  maxBatchBytes?: number;
  fileSystem?: TranscriptFileSystem & TranscriptPathFileSystem;
  commitObserver?: TranscriptCommitObserver;
}
