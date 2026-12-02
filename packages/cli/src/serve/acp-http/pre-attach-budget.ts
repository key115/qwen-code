/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 「ストリーム接続前（pre-attach）バッファ」のデーモン全体の予算管理。
// ACP-over-HTTP では、POST で受けたリクエストへの応答やセッションイベントが SSE/WS ストリームの
// 接続前・再接続待ちの間に発生することがあり、それらは connection-registry.ts の AcpConnection が
// メモリ上にバッファする。悪意あるクライアントや放置された接続がメモリを食い尽くさないよう、
// 上限を 3 段階で設ける:
//   - ストリーム単位（PER_STREAM）・接続単位（PER_CONNECTION）: connection-registry.ts 側で検査
//   - デーモン全体（GLOBAL）: このファイルの AcpPreAttachBudget が管理（index.ts の mountAcpHttp() で
//     1 個生成し、プライマリ／セカンダリ全マウントの ConnectionRegistry で共有）
// 上限値は daemon-status.ts でステータス表示にも使われる。

// 【補足】各上限値。フレーム数と合計バイト数の両方で制限する（1 ストリームあたり 256 フレーム、
// 接続あたり 1024 フレーム／64 MiB、デーモン全体で 4096 フレーム／256 MiB）。
export const ACP_PRE_ATTACH_MAX_FRAMES_PER_STREAM = 256;
export const ACP_PRE_ATTACH_MAX_FRAMES_PER_CONNECTION = 1024;
export const ACP_PRE_ATTACH_MAX_FRAMES_GLOBAL = 4096;
export const ACP_PRE_ATTACH_MAX_PAYLOAD_BYTES_PER_CONNECTION = 64 * 1024 * 1024;
export const ACP_PRE_ATTACH_MAX_PAYLOAD_BYTES_GLOBAL = 256 * 1024 * 1024;

// 【補足】観測用スナップショット。index.ts の getSnapshot() 経由でデーモンのメトリクス／ステータスに出る。
//   usedFrames/usedBytes: 現在予約中の量、pendingDeliveryFrames: 配送待ちとマークされたフレーム数、
//   highWater*: 過去最大値（ピーク）、guardFailures: 予算超過などで拒否された回数。
export interface AcpPreAttachBudgetSnapshot {
  usedFrames: number;
  usedBytes: number;
  pendingDeliveryFrames: number;
  highWaterFrames: number;
  highWaterBytes: number;
  guardFailures: number;
}

export interface AcpPreAttachBudgetLimits {
  maxFrames: number;
  maxBytes: number;
}

// 【補足】tryReserve() が返す「リース（借用権）」。1 フレーム分の予約を表す。
//   markPendingDelivery(): このフレームを「配送待ち」として計上する（統計用、1 回だけ有効）。
//   release(): 予約を返却する（配送完了・破棄時に connection-registry.ts から呼ばれる。冪等）。
// 返却し忘れると予算が永久に減ったままになるため、release は二重呼び出しでも安全に作られている。
export interface AcpPreAttachLease {
  markPendingDelivery(): void;
  release(): void;
}

// 【補足】デーモン全体で共有される予算カウンタ。Node.js はシングルスレッドのイベントループなので、
// Java のようなロックや Atomic 型は不要で、単純な数値フィールドの増減で整合性が保たれる。
export class AcpPreAttachBudget {
  private usedFrames = 0;
  private usedBytes = 0;
  private pendingDeliveryFrames = 0;
  private highWaterFrames = 0;
  private highWaterBytes = 0;
  private guardFailures = 0;

  constructor(
    readonly limits: AcpPreAttachBudgetLimits = {
      maxFrames: ACP_PRE_ATTACH_MAX_FRAMES_GLOBAL,
      maxBytes: ACP_PRE_ATTACH_MAX_PAYLOAD_BYTES_GLOBAL,
    },
  ) {}

  // 【補足】1 フレーム（bytes バイト）分の予約を試みる。フレーム数が上限に達しているか、
  // 残りバイト数が足りなければ guardFailures を加算して undefined を返す（呼び出し側は接続を失敗させる）。
  // `bytes > maxBytes - usedBytes` は「残り容量より大きいか」の判定（`usedBytes + bytes > maxBytes` と同値）。
  // 【推測】引き算の形にしているのは残り容量として読みやすくするため。成功時はクロージャで released/pendingDelivery の状態を持つリースを返す。
  tryReserve(bytes: number): AcpPreAttachLease | undefined {
    if (
      this.usedFrames >= this.limits.maxFrames ||
      bytes > this.limits.maxBytes - this.usedBytes
    ) {
      this.guardFailures += 1;
      return undefined;
    }
    this.usedFrames += 1;
    this.usedBytes += bytes;
    this.highWaterFrames = Math.max(this.highWaterFrames, this.usedFrames);
    this.highWaterBytes = Math.max(this.highWaterBytes, this.usedBytes);
    let released = false;
    let pendingDelivery = false;
    return {
      markPendingDelivery: () => {
        if (released || pendingDelivery) return;
        pendingDelivery = true;
        this.pendingDeliveryFrames += 1;
      },
      release: () => {
        if (released) return;
        released = true;
        if (pendingDelivery) this.pendingDeliveryFrames -= 1;
        this.usedFrames -= 1;
        this.usedBytes -= bytes;
      },
    };
  }

  // 【補足】予算以外の理由（ストリーム単位・接続単位の上限超過など）で拒否したときに、
  // 呼び出し側（connection-registry.ts）から失敗回数だけを記録するためのメソッド。
  recordGuardFailure(): void {
    this.guardFailures += 1;
  }

  snapshot(): AcpPreAttachBudgetSnapshot {
    return {
      usedFrames: this.usedFrames,
      usedBytes: this.usedBytes,
      pendingDeliveryFrames: this.pendingDeliveryFrames,
      highWaterFrames: this.highWaterFrames,
      highWaterBytes: this.highWaterBytes,
      guardFailures: this.guardFailures,
    };
  }
}
