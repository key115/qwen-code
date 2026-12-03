/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { TranscriptEntry } from '../entry/transcript-entry.js';
import type { AppendChannel } from './append-channel.js';
import type { AppendChannelLease } from './append-channel-lease.js';
import type { WriterCoordinator } from './writer-coordinator.js';

// 【補足】このファイルの役割: AppendChannelLease の実装。WriterCoordinator.acquire() が生成し、
// 共有の AppendChannel への操作を委譲しつつ、release() 時にコーディネーターの参照カウントを減らす。
// 1 つの AppendChannel を複数のリースで共有するため、リース単位で「解放済みか」を管理している。
export class ManagedAppendChannelLease implements AppendChannelLease {
  readonly filePath: string;
  private released = false;

  // 【補足】`private readonly coordinator` のようにコンストラクタ引数に修飾子を付けると、
  // 同名フィールドの宣言と代入を同時に行う（TypeScript のパラメータプロパティ）。
  constructor(
    private readonly coordinator: WriterCoordinator,
    filePath: string,
    private readonly channel: AppendChannel,
  ) {
    this.filePath = filePath;
  }

  append(entries: readonly TranscriptEntry[]): Promise<void> {
    this.assertActive();
    return this.channel.append(entries);
  }

  barrier(): Promise<void> {
    this.assertActive();
    return this.channel.barrier();
  }

  flush(): Promise<void> {
    return this.barrier();
  }

  readTail(maxBytes?: number): Promise<Buffer> {
    this.assertActive();
    return this.channel.readTail(maxBytes);
  }

  readAll(): Promise<Buffer> {
    this.assertActive();
    return this.channel.readAll();
  }

  // 【補足】解放処理の手順:
  //   1. 二重解放は何もしない（冪等）。
  //   2. 受け付け済みの追記がすべて書かれるまで barrier で待つ。
  //   3. 成否にかかわらず finally でコーディネーターにリース返却を伝える。barrier が失敗した
  //      （チャネルが壊れた）場合は failed=true を渡し、コーディネーターがチャネルを破棄して
  //      次回 acquire で新しいチャネルを作れるようにする。barrier のエラー自体は呼び出し元へ伝播する。
  async release(): Promise<void> {
    if (this.released) {
      return;
    }
    this.released = true;
    let failed = true;
    try {
      await this.channel.barrier();
      failed = false;
    } finally {
      this.coordinator.release(this.filePath, this.channel, failed);
    }
  }

  // 【補足】解放済みリースの使用はプログラミングミスなので、即座に例外にする。
  private assertActive(): void {
    if (this.released) {
      throw new Error('AppendChannelLease is released');
    }
  }
}
