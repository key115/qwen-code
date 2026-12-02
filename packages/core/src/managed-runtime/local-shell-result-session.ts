/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SessionWriterLease } from '../services/session-writer-lease.js';
import { managedSessionResourceRoot } from '../utils/sessionStorageUtils.js';
import {
  createManagedHarnessHandle,
  type ManagedHarnessHandle,
} from './managed-harness-factory.js';
import type { ManagedSession } from './managed-session-assembly.js';
import { LocalManagedSessionResourceStore } from './managed-session-resources.js';
import type { ToolResultEnvelope } from './managed-tool-result.js';
import type {
  ToolResultExpectedIdentity,
  ToolResultSegmentStore,
} from './managed-tool-result-store.js';
import {
  ManagedShellResultSession,
  type LocalShellReceipt,
} from './managed-shell-result-session.js';

// 【補足】このファイルの役割: ローカル（同一プロセスが書き込み主体＝writer）で動くマネージドセッション向けの
// Shell 結果受理クラス。基底クラス ManagedShellResultSession（managed-shell-result-session.ts）の
// 受理処理に加え、受理後に「ハーネスのランタイム待ち（await runtime）を解決してターンを先へ進める」
// 責務を持つ（ローカルでは自分自身で継続処理を進める必要があるため）。
// 主な利用元: packages/cli/src/serve/managed-runtime-tool-v3-host.test-helper.ts（テスト用ホスト）、
// 本ファイルのテスト local-shell-result-session.test.ts / .recovery.test.ts。

// 【補足】`export type { ... } from` は型だけを再エクスポートする ESM 構文（実行時には消える）。
// 利用者がこのファイルだけ import すれば関連型も得られるようにしている。
export type {
  LocalShellCaptureRequest,
  LocalShellReceipt,
} from './managed-shell-result-session.js';

/** The local writer owns capture storage and advances its own continuation. （ローカルの writer はキャプチャ保存先を所有し、自身の継続処理を自分で進める） */
export class LocalShellResultSession extends ManagedShellResultSession {
  // 【補足】ターンのチェックポイント（ランタイム待ち状態）を操作するハーネスのハンドル。
  private readonly harness: ManagedHarnessHandle;
  // 【補足】コンストラクタでは次の 3 点を検証し、満たさなければ例外を投げる:
  // 1. lease（セッション書き込みリース）が同じセッション ID のものであること
  // 2. resources がローカルのファイルストア（LocalManagedSessionResourceStore）であること
  // 3. そのリソースルートが lease の runtimeBaseDir から算出される正規のパスと一致すること
  // つまり「このプロセスがこのセッションの writer で、正しいディレクトリに書く」場合にのみ構築を許す。
  // super() に渡す assertWriter は lease.assertOwnedAndUnchanged()（リースを保持し続けているかの確認）。
  // TypeScript でも Java 同様、派生クラスでは this を使う前に super() を呼ぶ必要がある。
  constructor(
    session: ManagedSession,
    store: ToolResultSegmentStore,
    bindingGeneration: string,
    lease: SessionWriterLease,
    runtimeSessionId: string,
  ) {
    const key = session.authority.sessionHeader.sessionKey;
    if (
      lease.sessionId !== key.sessionId ||
      !(session.resources instanceof LocalManagedSessionResourceStore) ||
      session.resources.sessionRoot !==
        managedSessionResourceRoot(lease.runtimeBaseDir, key.sessionId)
    ) {
      throw new Error(
        'Shell capture requires the Session writer and resource root.',
      );
    }
    super(
      session,
      store,
      bindingGeneration,
      () => lease.assertOwnedAndUnchanged(),
      runtimeSessionId,
    );
    this.harness = createManagedHarnessHandle(session);
  }

  // 【補足】受理が committed（履歴に反映済み）の場合のみ、ハーネスの resolveAwaitRuntime() を呼び、
  // この executionCallId を待っていたターンを `results_ready` に進める。blocked などは何もしない。
  // 直前に assertWritable() で書き込み権（アクティベーション・リース）を再確認している。
  private async advance(receipt: LocalShellReceipt): Promise<void> {
    if (receipt.deliveryStatus !== 'committed') return;
    await this.assertWritable();
    await this.harness.resolveAwaitRuntime(
      receipt.executionCallId,
      receipt.outcomeRef,
    );
  }

  // 【補足】`override` は基底クラスのメソッドを上書きすることを明示する TS のキーワード（Java の @Override 相当）。
  // 基底の受理処理の後に advance() を実行する。
  override async accept(
    identity: ToolResultExpectedIdentity,
    candidate: ToolResultEnvelope,
  ): Promise<LocalShellReceipt> {
    const receipt = await super.accept(identity, candidate);
    await this.advance(receipt);
    return receipt;
  }

  // 【補足】クラッシュ後の復旧用。既に記録済みの受理結果（recorded()）があれば、それを元に
  // advance() をやり直す（受理は済んだがターン継続前に落ちたケースを救う）。未記録なら null を返す。
  async recover(
    identity: ToolResultExpectedIdentity,
  ): Promise<LocalShellReceipt | null> {
    const receipt = await this.recorded(identity);
    if (receipt) await this.advance(receipt);
    return receipt;
  }
}
