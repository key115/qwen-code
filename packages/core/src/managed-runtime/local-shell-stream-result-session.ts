/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import type { ManagedSession } from './managed-session-assembly.js';
import type { ManagedSessionResourceStore } from './managed-session-storage.js';
import type { LocalShellCaptureRequest } from './managed-shell-result-session.js';
import type {
  ToolResultExpectedIdentity,
  ToolResultSegmentStore,
} from './managed-tool-result-store.js';
import { parseChildShellRun } from './managed-child-run-record.js';
import { parseMonitorRun } from './managed-extension-record.js';
import { LocalShellStreamCapture } from './local-shell-stream-capture.js';

// H3 of #12827: the post-start counterpart of ManagedShellResultSession
// for a background Shell. The model-call checkpoint proves a foreground
// invocation; a background one is proven by its child_run record, which
// the turn committed before the process started. This class admits the
// open-ended capture of exactly that record, publishes the running
// manifest revisions as private Session resources, and never produces a
// second tool.receipt — the record's own revisions carry those facts.
// See docs/design/2026-10-03-managed-shell-monitor-runtime.md.
//
// 日本語
// #12827 の H3: バックグラウンド Shell 向けの、ManagedShellResultSession の「開始後」版。
// フォアグラウンド呼び出しはモデル呼び出しのチェックポイントによって証明されるが、バックグラウンドの
// 呼び出しは child_run レコード（プロセス開始前にターンがコミットしたもの）によって証明される。
// このクラスはまさにそのレコードに対応する、終わりのない（open-ended）キャプチャを受理し、
// 実行中のマニフェストの改訂版をセッションの非公開リソースとして公開する。2 つ目の tool.receipt は
// 決して生成しない — それらの事実はレコード自身の改訂が担う。
// docs/design/2026-10-03-managed-shell-monitor-runtime.md を参照。
//
// 【補足】このファイルの役割: 上記のとおり、バックグラウンド Shell / Monitor の出力を継続的に
// キャプチャするための受理（admission）を行う。prepare() で ID を確定し、書き込み先の
// LocalShellStreamCapture（local-shell-stream-capture.ts）を返す。
// 主な利用元: packages/cli/src/serve/hosted-shell-publisher.ts（バックグラウンド実行の公開処理）。

// 【補足】prepare() の戻り値。identity はキャプチャの期待 ID、sink は出力を書き込むキャプチャ本体。

export interface LocalShellStreamAdmission {
  readonly identity: ToolResultExpectedIdentity;
  readonly sink: LocalShellStreamCapture;
}

// 【補足】レコード種別ごとの設定表。label はエラーメッセージ用の表示名、parse はレコード本文を
// 検証付きで解釈する関数（child_run → バックグラウンド Shell、monitor_run → Monitor ツールの監視）。
// `as const` でキーと値をリテラル型として固定し、下の `keyof typeof DOMAINS` で
// 'child_run' | 'monitor_run' のユニオン型を導出している（Java の enum に近い使い方）。
const DOMAINS = {
  child_run: {
    label: 'Background Shell',
    parse: parseChildShellRun,
  },
  monitor_run: {
    label: 'Monitor',
    parse: parseMonitorRun,
  },
} as const;

/** The prove-a-live-start record of an open-ended capture's family. （終わりのないキャプチャ系統について「実行が開始済みで生きている」ことを証明するレコードの種別） */
export type LocalShellStreamRecordDomain = keyof typeof DOMAINS;

// 【補足】ManagedShellResultSession と同様のフェンシング（アクティベーション確認）を行うが、
// 継承はせず独立したクラスになっている（受理の根拠が checkpoint ではなく child_run/monitor_run レコードのため【推測】）。
export class LocalShellStreamResultSession {
  // 【補足】構築時点のアクティベーション（書き込み権のリース）。以後の書き込みのたびに現在値と比較する。
  private readonly activation: ManagedSession['activation'];
  // 【補足】executionCallId → prepare 済み identity の JSON。同じ呼び出しに異なる ID が割り当たるのを防ぐ。
  private readonly prepared = new Map<string, string>();

  // 【補足】コンストラクタ引数に `private readonly` を付けると、そのままフィールドとして宣言・代入される
  // （TS のパラメータプロパティ。Java ならフィールド宣言＋代入を書く部分）。
  // captureResources はキャプチャのマニフェストを公開する先（既定はセッションのリソースストア）、
  // recordDomain は受理の根拠とするレコード種別（既定 'child_run'）。
  // bindingGeneration は 1〜2^63-1 の 10 進文字列（Java の long 範囲）であることを BigInt で検証する。
  constructor(
    private readonly session: ManagedSession,
    private readonly store: ToolResultSegmentStore,
    private readonly bindingGeneration: string,
    private readonly assertWriter: () => Promise<void>,
    private readonly runtimeSessionId: string,
    private readonly captureResources: ManagedSessionResourceStore = session.resources,
    private readonly recordDomain: LocalShellStreamRecordDomain = 'child_run',
  ) {
    if (
      !/^[1-9][0-9]{0,18}$/.test(bindingGeneration) ||
      BigInt(bindingGeneration) > 2n ** 63n - 1n
    ) {
      throw new Error(
        `${DOMAINS[this.recordDomain].label} capture binding generation is invalid.`,
      );
    }
    this.activation = session.activation;
  }

  // 【補足】現在のアクティベーションが構築時と同一（ID・エポック一致）で、active かつ期限内かを同期的に確認する。
  // 別プロセスにセッションを奪われた（エポックが進んだ）場合などに書き込みを止めるためのフェンス。
  private assertActivation(): void {
    const current = this.session.authority.currentActivation;
    if (
      !current ||
      current.activationId !== this.activation.activationId ||
      current.epoch !== this.activation.epoch ||
      current.phase !== 'active' ||
      current.expiresAt <= Date.now()
    ) {
      throw new Error('Managed Session activation is no longer writable.');
    }
  }

  // 【補足】非同期の assertWriter の前後でアクティベーションを確認し、await 中の失効も検出する。
  async assertWritable(): Promise<void> {
    this.assertActivation();
    await this.assertWriter();
    this.assertActivation();
  }

  /**
   * Admits the open-ended capture of a proven background start. The
   * record must exist with a live (non-terminal) run naming this same
   * start call — anything else is a transport conflict, not a new record.
   *
   * 日本語
   * 証明済みのバックグラウンド開始について、終わりのないキャプチャを受理する。
   * レコードが存在し、かつこの同じ開始呼び出しを指す生存中（非終端）の run を持っていなければならない —
   * それ以外は新しいレコードではなく、転送上の競合（transport conflict）として扱う。
   *
   * 【補足】処理の流れ:
   * 1. 書き込み権を確認し、要求のテナント・セッション・ランタイムセッション・バインディング世代・
   *    キャプチャポリシー・background フラグがこのインスタンスと一致するか検証する。
   * 2. セッションの拡張レコード（recordDomain, executionCallId）を取得・解析し、run の execution が
   *    dispatch_started / running_attached（実行中）であることを確認する。
   * 3. captureId を [sessionKey, executionCallId, bindingGeneration] の SHA-256（16 進文字列）の先頭 32 文字から決定的に生成する
   *    （同じ入力なら再実行・復旧時も同じ ID になる＝冪等）。
   * 4. identity を組み立て、同一 executionCallId で既に別の identity が準備済みなら競合として例外。
   * 5. LocalShellStreamCapture（書き込みのたびに assertWritable() で権限確認する sink）を返す。
   */
  // 【補足】引数型の `A & { ... }` は交差型（intersection type）。LocalShellCaptureRequest に
  // capture.background を追加で要求する形にしている。
  async prepare(
    request: LocalShellCaptureRequest & {
      readonly capture: { readonly background?: boolean };
    },
  ): Promise<LocalShellStreamAdmission> {
    await this.assertWritable();
    const { reference, capture } = request;
    const domain = DOMAINS[this.recordDomain];
    const key = this.session.authority.sessionHeader.sessionKey;
    if (
      capture.tenantId !== key.tenantId ||
      capture.sessionId !== key.sessionId ||
      reference.sessionId !== this.runtimeSessionId ||
      capture.bindingGeneration !== this.bindingGeneration ||
      capture.capturePolicy !== 'complete_required' ||
      capture.background !== true
    ) {
      throw new Error(
        `${domain.label} capture belongs to another Session or binding.`,
      );
    }
    const record = this.session.authority.extensionRecord(
      this.recordDomain,
      capture.executionCallId,
    );
    if (!record) {
      throw new Error(`${domain.label} record is missing on the Session.`);
    }
    const run = domain.parse(record.record).run;
    if (
      run.executionCallId !== capture.executionCallId ||
      (run.execution !== 'dispatch_started' &&
        run.execution !== 'running_attached')
    ) {
      throw new Error(
        `${domain.label} capture does not match its proven start.`,
      );
    }
    const captureId = createHash('sha256')
      .update(
        JSON.stringify([
          key,
          capture.executionCallId,
          capture.bindingGeneration,
        ]),
      )
      .digest('hex')
      .slice(0, 32);
    const identity: ToolResultExpectedIdentity = {
      tenantId: key.tenantId,
      sessionId: key.sessionId,
      turnId: capture.turnId,
      executionCallId: capture.executionCallId,
      callId: reference.callId,
      invocationDigest: reference.argsDigest,
      bindingGeneration: this.bindingGeneration,
      captureId,
      revision: 1,
    };
    // 【補足】ここまでの処理中に権限を失っていないか、登録直前にもう一度確認する。
    await this.assertWritable();
    const encoded = JSON.stringify(identity);
    const prior = this.prepared.get(capture.executionCallId);
    if (prior && prior !== encoded) {
      throw new Error('Background Shell capture identity conflicts.');
    }
    this.prepared.set(capture.executionCallId, encoded);
    return {
      identity,
      sink: new LocalShellStreamCapture(
        this.store,
        this.captureResources,
        identity,
        () => this.assertWritable(),
      ),
    };
  }
}
