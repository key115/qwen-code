/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Response } from 'express';
import {
  formatGenerationSse,
  GENERATION_HEARTBEAT_MS,
  writeGenerationSseChunk,
} from '../generation-sse.js';

// 【補足】このファイルの役割: Express の Response を SSE（Server-Sent Events）ストリームとして
// 包む小さなクラス。書き込みを Promise チェーンで直列化し、定期的なハートビートで
// プロキシ等によるアイドル切断を防ぐ。
// 主な利用元: packages/cli/src/serve/routes/session.ts（アーティファクトライブラリの SSE ルート）と
// packages/cli/src/serve/btw-stream.ts の streamBtwSnapshots()。
// 実際のフレーム整形・書き込み（バックプレッシャー対応）は ../generation-sse.ts に委譲している。

export class ArtifactLibraryStream {
  // 【補足】chain: 直前の書き込みが終わってから次を書くための Promise チェーン（書き込み順序の保証）。
  // pending: まだ完了していない書き込み数。0 のときだけハートビートを送る（データ送信中は不要）。
  // stopped: クライアント切断または end() 後に true。以後の送信対象にしない。
  private chain = Promise.resolve();
  private pending = 0;
  private stopped = false;
  private readonly heartbeat: ReturnType<typeof setInterval>;
  // 【補足】アロー関数のプロパティにしているのは、res.once/res.off に同じ関数参照を渡して
  // 登録・解除できるようにするため（this も自動で束縛される）。
  private readonly onClose = () => {
    this.stopped = true;
    clearInterval(this.heartbeat);
  };

  // 【補足】`private readonly res` はパラメータプロパティ（TypeScript 固有の構文）。
  // Java でフィールド宣言＋コンストラクタ代入を書くのと同等。
  // コンストラクタで即座に SSE 用ヘッダーを確定・送信（flushHeaders）する:
  //   - no-store / no-transform: キャッシュや中間プロキシによる変換（圧縮等）を禁止
  //   - X-Accel-Buffering: no: nginx のレスポンスバッファリングを無効化し、イベントを即時に届ける
  constructor(private readonly res: Response) {
    res.status(200).set({
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();
    // 【補足】`: heartbeat` は SSE のコメント行（クライアントのイベントハンドラには届かない）。
    // 接続維持のためだけに GENERATION_HEARTBEAT_MS（15 秒）ごとに送る。失敗は catch で握りつぶし、
    // 切断処理は write() 内の onClose に任せる。unref() でこのタイマーがプロセス終了を妨げないようにする。
    this.heartbeat = setInterval(() => {
      if (!this.closed && this.pending === 0)
        void this.write(': heartbeat\n\n').catch(() => undefined);
    }, GENERATION_HEARTBEAT_MS);
    this.heartbeat.unref();
    res.once('close', this.onClose);
  }

  get closed(): boolean {
    return this.stopped || this.res.destroyed;
  }

  send(event: string, data: Record<string, unknown>): Promise<void> {
    return this.write(formatGenerationSse(event, data));
  }

  // 【補足】書き込みを直列化する中核。前回の書き込み Promise に then で繋ぐことで、
  // 並行に send() が呼ばれても到着順に 1 つずつ書く。書き込み失敗（接続破棄など）時は
  // onClose() で停止状態にしてからエラーを再送出し、呼び出し側（await send()）に伝える。
  // 【補足】失敗後は this.chain が reject 状態のまま残るため、以後の write() も同じエラーで
  // reject される（その時点で closed なので実害はない）。
  private write(chunk: string): Promise<void> {
    this.pending++;
    this.chain = this.chain
      .then(() => writeGenerationSseChunk(this.res, chunk))
      .catch((error: unknown) => {
        this.onClose();
        throw error;
      })
      .finally(() => this.pending--);
    return this.chain;
  }

  // 【補足】ストリームを正常終了する。ハートビート停止 → close リスナー解除 → まだ生きていれば res.end()。
  // 呼び出し元は try/finally の finally で必ず呼ぶ想定（btw-stream.ts 参照）。
  end(): void {
    this.onClose();
    this.res.off('close', this.onClose);
    if (!this.res.destroyed) this.res.end();
  }
}
