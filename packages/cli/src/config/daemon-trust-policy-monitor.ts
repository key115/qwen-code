/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: デーモン（`qwen serve`）の信頼ポリシーの変化を監視し、変わったときだけ
// onSnapshot コールバックに新しいスナップショットを渡すモニターを作る。
// - 変化のきっかけ: 初回、定期ポーリング（既定 1 秒）、IDE の信頼状態の変化、trustedFolders.json の変更、手動要求。
// - 呼び出し元: packages/cli/src/serve/run-qwen-serve.ts が createDaemonTrustPolicyMonitor() を呼ぶ。
// - スナップショットの読み取りと revision 計算は packages/cli/src/config/daemon-trust-policy.ts が担う。
import { ideContextStore } from '@qwen-code/qwen-code-core';
import {
  type DaemonTrustPolicySnapshot,
  readDaemonTrustPolicySnapshot,
} from './daemon-trust-policy.js';
import { onTrustedFoldersChanged } from './trustedFolders.js';

// 【補足】再評価を要求した理由。onSnapshot には、まとめて処理した理由の集合が渡される。
export type DaemonTrustPolicyChangeReason =
  | 'initial'
  | 'poll'
  | 'ide'
  | 'trusted_folders'
  | 'manual';

export interface DaemonTrustPolicyMonitor {
  start(): Promise<void>;
  requestReconcile(reason?: DaemonTrustPolicyChangeReason): Promise<void>;
  stop(): void;
}

// 【補足】readSnapshot と pollIntervalMs はテストで差し替えるための任意オプション。
export interface DaemonTrustPolicyMonitorOptions {
  readonly onSnapshot: (
    snapshot: DaemonTrustPolicySnapshot,
    reasons: ReadonlySet<DaemonTrustPolicyChangeReason>,
  ) => void | Promise<void>;
  readonly onError?: (error: unknown) => void;
  readonly pollIntervalMs?: number;
  readonly readSnapshot?: () => Promise<DaemonTrustPolicySnapshot>;
}

// 【補足】クラスではなく、クロージャー（関数内のローカル変数を内部状態として保持する関数群）でモニターを実装している。
// Java でいえば、private フィールドを持つ匿名クラスのインスタンスを返すのに近い。
export function createDaemonTrustPolicyMonitor(
  options: DaemonTrustPolicyMonitorOptions,
): DaemonTrustPolicyMonitor {
  const readSnapshot = options.readSnapshot ?? readDaemonTrustPolicySnapshot;
  const pollIntervalMs = options.pollIntervalMs ?? 1000;
  const pendingReasons = new Set<DaemonTrustPolicyChangeReason>();
  let started = false;
  let stopped = false;
  let lastRevision: string | undefined;
  let timer: NodeJS.Timeout | undefined;
  let unsubscribeIde: (() => void) | undefined;
  let unsubscribeTrustedFolders: (() => void) | undefined;
  let running: Promise<void> | undefined;

  // 【補足】保留中の理由がある限り、スナップショットを読み直す。読んでいる間に届いた要求は pendingReasons に
  // たまり、次のループでまとめて処理される（複数の要求を 1 回の読み取りに集約する）。
  // revision が前回と同じなら通知しない。ただし 'manual' のときは変化が無くても通知する。
  // 読み取りに失敗したら lastRevision を消し、次に成功したときに必ず通知されるようにする。
  const drain = async (): Promise<void> => {
    while (!stopped && pendingReasons.size > 0) {
      const reasons = new Set(pendingReasons);
      pendingReasons.clear();
      try {
        const snapshot = await readSnapshot();
        if (stopped) return;
        if (snapshot.revision !== lastRevision || reasons.has('manual')) {
          await options.onSnapshot(snapshot, reasons);
          lastRevision = snapshot.revision;
        }
      } catch (error) {
        if (stopped) return;
        lastRevision = undefined;
        options.onError?.(error);
      }
    }
  };

  // 【補足】drain を開始し、running に実行中の Promise を保持する（同時に 1 つしか走らないようにする）。
  // finally の時点でまだ保留中の理由が残っていれば、もう一度 drain を開始する。
  const startDrain = (): Promise<void> => {
    running = drain().finally(() => {
      running = undefined;
      if (!stopped && pendingReasons.size > 0) {
        return startDrain();
      }
      return undefined;
    });
    return running;
  };

  // 【補足】再評価を要求する。実行中の drain があれば、その Promise を返して合流させる（新たには起動しない）。
  const requestReconcile = (
    reason: DaemonTrustPolicyChangeReason = 'manual',
  ): Promise<void> => {
    if (stopped) return Promise.resolve();
    pendingReasons.add(reason);
    return running ?? startDrain();
  };

  return {
    // 【補足】監視を開始する。IDE と trustedFolders.json の変更購読、定期ポーリングを登録し、
    // 初回の評価が終わるまで待つ。`void` は Promise を意図的に待たないことを示す（未処理 Promise の lint 対策）。
    // timer.unref() は、このタイマーだけが残っている場合にプロセス終了を妨げないようにする Node.js の機能。
    async start() {
      if (started) {
        await running;
        return;
      }
      started = true;
      unsubscribeIde = ideContextStore.subscribe(() => {
        void requestReconcile('ide');
      });
      unsubscribeTrustedFolders = onTrustedFoldersChanged(() => {
        void requestReconcile('trusted_folders');
      });
      timer = setInterval(() => {
        void requestReconcile('poll');
      }, pollIntervalMs);
      timer.unref?.();
      await requestReconcile('initial');
    },
    requestReconcile,
    // 【補足】監視を止め、タイマーと購読をすべて解除する。何度呼んでも安全（冪等）。
    stop() {
      if (stopped) return;
      stopped = true;
      pendingReasons.clear();
      if (timer) clearInterval(timer);
      unsubscribeIde?.();
      unsubscribeTrustedFolders?.();
    },
  };
}
