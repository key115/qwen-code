/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: セッションの monitor_run レコード（Monitor ツール 1 件分の永続状態）を
// 状態遷移ごとにジャーナルへコミットする HostedMonitorSession を実装する。
// 状態遷移の流れ（run.execution）:
//   admit: intent → dispatchStarted: dispatch_started → attach: running_attached
//   → observe（観測の追加、何度でも）→ settleQuiet/settleFailed/settleStopRequested: settled
//   （開始前の失敗は not_started_proven、ランタイム喪失時は blockedRuntimeLost: outcome_unknown →
//    rebuildFromRuntimeLost で running_attached に戻せる）
// 書き込みは writes の Promise チェーンで直列化し、commandId（monitorId と revision）で冪等にしている。
// 主な利用元: hosted-harness-session/session-open.ts（new HostedMonitorSession(...)）、
// hosted-monitor-loop.ts（HostedMonitorLoop が各遷移を呼ぶ）、hosted-shell-publisher.ts（advanceOutput()）。
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { parseMonitorRun } from '@qwen-code/qwen-code-core/managed-runtime/managed-extension-record.js';
import type {
  MonitorRun,
  MonitorStopReason,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-extension-record.js';
import type {
  ManagedSessionActor,
  ManagedSessionCommand,
  ManagedSessionInputRequest,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-authority.js';
import { isShellCommandReadOnlyASTInDirectory } from '@qwen-code/qwen-code-core/utils/shellAstParser.js';
import type {
  ManagedSessionDurableRef,
  ManagedSessionKey,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import {
  isToolResultManifestChainLink,
  parseToolResultManifestBytes,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-tool-result.js';

// H3 of #12827: the hosted orchestrator of a Session's monitor_run records,
// the mirror of HostedChildRunSession. The managed-runtime worker owns the
// watch loop; the dual path puts every product record on the hosted
// authority, so this funnel commits the record line as watch facts arrive:
// the start call's intent before any side effect, dispatch and the set-once
// start receipt after the watch starts, observations only while attached
// with a watermark that never goes back, and settlement only on the run's
// proven end. Writes are serialized and replay-safe by command id, exactly
// like the Shell orchestrator. See
// docs/design/2026-10-03-managed-shell-monitor-runtime.md.
//
// 日本語
// #12827 の H3: セッションの monitor_run レコードの hosted オーケストレーター。HostedChildRunSession の鏡像。
// managed-runtime ワーカーが監視ループを持ち、二重経路（dual path）ではすべての成果物レコードを hosted の
// authority に置くので、この経路（funnel）は監視の事実が届くたびにレコードの行をコミットする:
// 開始呼び出しの意図はあらゆる副作用より前に、配送と一度だけ設定される開始受領証は監視の開始後に、
// 観測は紐付け（attach）中だけ・後戻りしない水位（watermark）付きで、確定は実行の終了が証明されたときだけ。
// 書き込みは直列化され、Shell オーケストレーターとまったく同じく command id によってリプレイ安全である。
// docs/design/2026-10-03-managed-shell-monitor-runtime.md を参照。

/** The narrow authority/resource pair a HostedMonitorSession commits through. （HostedMonitorSession がコミットに使う、最小限の authority とリソースの組） */
export interface HostedMonitorStore {
  readonly authority: {
    extensionRecord(
      domain: 'monitor_run',
      recordId: string,
    ): { readonly record: unknown; readonly revision: number } | undefined;
    commitExtensionRecord(
      command: ManagedSessionCommand,
      request: { readonly domain: 'monitor_run'; readonly record: unknown },
      actor: ManagedSessionActor,
    ): Promise<unknown>;
  };
  readonly resources: {
    publish(kind: string, bytes: Buffer): Promise<ManagedSessionDurableRef>;
    read(ref: ManagedSessionDurableRef): Promise<Buffer>;
  };
}

// 【補足】監視を実行するランタイムの束縛（どのランタイムの何世代目か）。
export interface MonitorRuntimeBinding {
  readonly runtimeBindingId: string;
  /** Decimal text, so a 64-bit value never passes through Number. （10 進文字列。64 ビット値が Number（倍精度浮動小数点）を経由して精度を失わないようにする） */
  readonly generation: string;
}

// 【補足】コミットの主体（actor）。サーバー内部の信頼された入口からの書き込みであることを示す。
const TRUSTED: ManagedSessionActor = { class: 'trusted_entry' };

// 【補足】レコード内容の SHA-256。commitExtensionRecord の contentDigest に使い、同じ commandId で
// 異なる内容がコミットされるのをジャーナル側で検出できるようにする。
function digest(record: unknown): string {
  return createHash('sha256').update(JSON.stringify(record)).digest('hex');
}

// H3 rebuild policy: only a Monitor whose command is known read-only may
// be restarted after a Runtime loss — anything else keeps its blocked
// holds, so the answer the session gives stays accurate rather than
// invented. See docs/design/2026-10-03-managed-shell-monitor-runtime.md.
//
// 日本語
// H3 の再構築方針: ランタイム喪失後に再起動してよいのは、コマンドが読み取り専用と分かっている
// Monitor だけである — それ以外はブロック状態の保持を続けるので、セッションが返す答えは
// でっち上げではなく正確なままになる。docs/design/2026-10-03-managed-shell-monitor-runtime.md を参照。
// 【補足】読み取り専用かどうかはシェルの AST（構文木）解析で判定する（isShellCommandReadOnlyASTInDirectory）。
export async function monitorRebuildAllowed(
  command: string,
  cwd: string,
): Promise<boolean> {
  if (typeof command !== 'string' || !command.trim()) return false;
  return isShellCommandReadOnlyASTInDirectory(command, cwd);
}

// 【補足】writes は直前の書き込みの完了を表す Promise。commit() は必ずこの後ろに繋げるので、
// 同じセッション内の monitor_run の書き込みは発行順に 1 つずつ実行される（非同期処理の直列化）。
export class HostedMonitorSession {
  private writes: Promise<void> = Promise.resolve();

  constructor(
    private readonly store: HostedMonitorStore,
    private readonly key: ManagedSessionKey,
  ) {}

  /** The last committed body of one Monitor, parsed. （1 つの Monitor の最後にコミットされた本体をパースしたもの） */
  record(monitorId: string): MonitorRun | undefined {
    const existing = this.store.authority.extensionRecord(
      'monitor_run',
      monitorId,
    );
    return existing ? parseMonitorRun(existing.record) : undefined;
  }

  /** The Session resource store notification bodies publish through. （通知本文の公開に使うセッションのリソースストア） */
  get resourceStore(): HostedMonitorStore['resources'] {
    return this.store.resources;
  }

  /** Revision 1: the watch call's intent, before any physical side effect. （リビジョン 1: 監視呼び出しの意図。物理的な副作用より前に記録する） */
  async admit(params: {
    readonly monitorId: string;
    readonly ownerScopeId: string;
    readonly executionCallId: string;
    readonly args: Record<string, unknown>;
    readonly maxEvents: number;
    readonly idleTimeoutMs: number;
    readonly debounceMs: number;
  }): Promise<ManagedSessionDurableRef> {
    // 【補足】コマンド引数を先にリソースとして公開し、その参照（commandRef）をレコードに入れる。
    // レコード本体には大きな引数を直接埋め込まない。
    const commandRef = await this.store.resources.publish(
      'managed-tool-args',
      Buffer.from(JSON.stringify(params.args), 'utf8'),
    );
    await this.commit(params.monitorId, {
      monitorId: params.monitorId,
      ownerScopeId: params.ownerScopeId,
      commandRef,
      maxEvents: params.maxEvents,
      idleTimeoutMs: params.idleTimeoutMs,
      debounceMs: params.debounceMs,
      startReceiptRef: null,
      observationSequence: 0,
      lastObservationRef: null,
      notifiedThrough: 0,
      stopReason: null,
      outputRef: null,
      run: {
        state: 'admitted',
        reason: null,
        definition: null,
        executionCallId: params.executionCallId,
        effectId: null,
        dispatchId: null,
        deliveryId: null,
        execution: 'intent',
        runtime: null,
        delivery: null,
      },
    });
    return commandRef;
  }

  /** The watch call was dispatched onto a Runtime binding. （監視呼び出しがランタイム束縛へ配送された） */
  dispatchStarted(
    monitorId: string,
    runtime: MonitorRuntimeBinding,
  ): Promise<void> {
    return this.revise(monitorId, (previous) => ({
      ...previous,
      run: { ...previous.run, execution: 'dispatch_started', runtime },
    }));
  }

  /** The watch is running under its binding; the start receipt sets once. （監視が束縛の下で動いている。開始受領証は一度だけ設定される） */
  attach(
    monitorId: string,
    runtime: MonitorRuntimeBinding,
    receipt: Record<string, unknown>,
  ): Promise<void> {
    return this.reviseAsync(monitorId, async (previous) => {
      const startReceiptRef = await this.store.resources.publish(
        'managed-runtime-receipt',
        Buffer.from(JSON.stringify(receipt), 'utf8'),
      );
      return {
        ...previous,
        startReceiptRef,
        run: {
          ...previous.run,
          state: 'running',
          execution: 'running_attached',
          runtime,
        },
      };
    });
  }

  /** An accepted observation, only while attached, sequence moving forward. （受理された観測。紐付け中だけ受け付け、観測番号は前進のみ） */
  observe(
    monitorId: string,
    observation: Record<string, unknown>,
    notification?: { readonly input: ManagedSessionInputRequest },
  ): Promise<void> {
    // 【補足】observationSequence を 1 進め、通知入力がある場合は notifiedThrough も同じ番号まで進める。
    // 通知入力（notification.input）はレコードと同じトランザクションでコミットされる。
    return this.commit(
      monitorId,
      async (previous) => {
        if (!previous)
          throw new Error(`Monitor ${monitorId} has no record to revise.`);
        const lastObservationRef = await this.store.resources.publish(
          'managed-monitor-observation',
          Buffer.from(JSON.stringify(observation), 'utf8'),
        );
        const sequence = previous.observationSequence + 1;
        return {
          ...previous,
          observationSequence: sequence,
          lastObservationRef,
          notifiedThrough: notification ? sequence : previous.notifiedThrough,
        };
      },
      notification?.input,
    );
  }

  /** The output manifest advanced; only ever along this capture's lineage. （出力マニフェストが進んだ。常にこのキャプチャの系譜（lineage）に沿ってのみ進む） */
  advanceOutput(
    monitorId: string,
    outputRef: ManagedSessionDurableRef,
  ): Promise<void> {
    return this.reviseAsync(monitorId, async (previous) => {
      // A replay of the very same reference is the no-op the deep-equal
      // skip already owns; anything else must continue this capture. A
      // higher revision from another capture would chain the record's
      // output to bytes that do not exist there, and a skipped revision
      // loses pages — both are funnel wiring faults, not delivery noise.
      // 【補足】（上の 5 行の訳）まったく同じ参照のリプレイは、既に deep-equal によるスキップが扱う no-op である。
      // それ以外はこのキャプチャの続きでなければならない。別のキャプチャのより高いリビジョンは、レコードの出力を
      // そこに存在しないバイト列に繋げてしまい、リビジョンの飛ばしはページを失う — どちらも配送の揺らぎではなく
      // 経路（funnel）の配線ミスである。
      if (
        previous.outputRef !== null &&
        isDeepStrictEqual(previous.outputRef, outputRef)
      )
        return previous;
      const after = parseToolResultManifestBytes(
        await this.store.resources.read(outputRef),
      );
      if (after.executionCallId !== previous.run.executionCallId) {
        throw new Error(`Monitor ${monitorId} output names another call.`);
      }
      if (previous.outputRef !== null) {
        const before = parseToolResultManifestBytes(
          await this.store.resources.read(previous.outputRef),
        );
        if (!isToolResultManifestChainLink(before, after)) {
          throw new Error(
            `Monitor ${monitorId} output manifest lineage broke.`,
          );
        }
      }
      return { ...previous, outputRef };
    });
  }

  /** A started watch ended on its own terms. （開始した監視が自身の条件で終了した） */
  settleQuiet(
    monitorId: string,
    // 【補足】`Extract<U, T>` はユニオン型 U から T に当てはまるメンバーだけを取り出す組み込みのユーティリティ型。
    stopReason: Extract<
      MonitorStopReason,
      'exited' | 'max_events' | 'idle_timeout'
    >,
  ): Promise<void> {
    return this.revise(monitorId, (previous) => ({
      ...previous,
      stopReason,
      // A terminal state carries no recovery reason: the record the contract
      // admits for `settled` names none, and a park or a rebuild leaves one
      // behind that this settlement is exactly the evidence for (#13856).
      // 【補足】（上の 3 行の訳）終端状態は復旧理由を持たない: 契約が `settled` に許すレコードは理由を持たず、
      // 保留や再構築が残した理由は、まさにこの確定がその証跡になっている（#13856）。
      run: {
        ...previous.run,
        state: 'settled',
        execution: 'settled',
        reason: null,
      },
    }));
  }

  /** A proven failure; a never-started failure lands on not_started_proven. （証明済みの失敗。開始しなかった失敗は not_started_proven になる） */
  settleFailed(
    monitorId: string,
    params: {
      readonly stopReason: Extract<
        MonitorStopReason,
        'start_failed' | 'watch_failed'
      >;
      readonly started: boolean;
    },
  ): Promise<void> {
    return this.revise(monitorId, (previous) => ({
      ...previous,
      stopReason: params.stopReason,
      run: {
        ...previous.run,
        state: 'failed',
        execution: params.started ? 'settled' : 'not_started_proven',
        reason: null,
      },
    }));
  }

  /**
   * The watch's Runtime is gone and nothing proved its end: the run
   * blocks accurately with runtime_lost until a read-only rebuild (or
   * a close drain) decides what happens next. The project view reads
   * degraded meanwhile; the Runtime binding stays named as lost.
   *
   * 日本語
   * 監視のランタイムが失われ、その終了を証明するものが何も無い: 実行は runtime_lost で正確にブロックされ、
   * 読み取り専用の再構築（またはクローズ時の排出）が次に何が起きるかを決めるまでその状態のままになる。
   * その間プロジェクトビューは劣化（degraded）として読まれ、ランタイム束縛は失われたものとして名前が残る。
   */
  blockedRuntimeLost(monitorId: string): Promise<void> {
    return this.revise(monitorId, (previous) => ({
      ...previous,
      run: {
        ...previous.run,
        state: 'recovery_blocked',
        reason: 'runtime_lost',
        execution: 'outcome_unknown',
      },
    }));
  }

  /**
   * A rebuild from runtime_lost alone, and only then: a new Runtime
   * generation starts a fresh watch, mints its own start receipt, and
   * the observation watermark never replays what it already covered.
   * Every other state refuses because the H0b rule says a rebuild
   * starts from outcome_unknown and from no other line.
   *
   * 日本語
   * runtime_lost からの再構築に限り、かつそのときだけ: 新しいランタイム世代が新たな監視を開始し、
   * 自身の開始受領証を作り、観測の水位は既にカバーしたものを再生しない。
   * それ以外の状態はすべて拒否する。H0b の規則が「再構築は outcome_unknown から始まり、他の行からは始まらない」と定めているため。
   */
  async rebuildFromRuntimeLost(
    monitorId: string,
    runtime: MonitorRuntimeBinding,
    receipt: Record<string, unknown>,
  ): Promise<void> {
    const previous = this.record(monitorId);
    if (!previous) throw new Error(`Monitor ${monitorId} has no record.`);
    if (
      previous.run.execution !== 'outcome_unknown' ||
      previous.run.reason !== 'runtime_lost'
    ) {
      throw new Error(
        `Monitor ${monitorId} cannot rebuild from its current state.`,
      );
    }
    const startReceiptRef = await this.store.resources.publish(
      'managed-runtime-receipt',
      Buffer.from(JSON.stringify(receipt), 'utf8'),
    );
    await this.revise(monitorId, (current) => ({
      ...current,
      startReceiptRef,
      run: {
        ...current.run,
        state: 'running',
        reason: 'runtime_lost',
        execution: 'running_attached',
        runtime,
      },
    }));
  }

  /** The stop call was honored; `notifiedThrough` may still advance after. （停止呼び出しが受け入れられた。この後も `notifiedThrough` は進むことがある） */
  settleStopRequested(monitorId: string): Promise<void> {
    return this.revise(monitorId, (previous) => ({
      ...previous,
      stopReason: 'stop_requested',
      run: {
        ...previous.run,
        state: 'cancelled',
        execution: 'settled',
        reason: null,
      },
    }));
  }

  // 【補足】revise/reviseAsync は「既存レコードがある前提で、前の状態から次の状態を作る」ための薄いラッパー。
  private revise(
    monitorId: string,
    step: (previous: MonitorRun) => MonitorRun,
  ): Promise<void> {
    return this.reviseAsync(monitorId, (previous) => step(previous));
  }

  private reviseAsync(
    monitorId: string,
    step: (previous: MonitorRun) => MonitorRun | Promise<MonitorRun>,
  ): Promise<void> {
    return this.commit(monitorId, async (previous) => {
      if (!previous)
        throw new Error(`Monitor ${monitorId} has no record to revise.`);
      return await step(previous);
    });
  }

  // 【補足】すべての書き込みの共通処理。
  // 1. 直前の書き込みの完了を待つ（this.writes.then）
  // 2. 最新のレコードを読み、record（値または「前の状態→次の状態」の関数）から次の状態を作る
  // 3. 前と完全に同じで通知入力も無ければ書き込まない（リプレイ時の no-op）
  // 4. commandId は新規なら monitorId、更新なら `${monitorId}:${次のリビジョン}` とし、冪等にコミットする
  // this.writes には失敗を握りつぶした Promise を入れ、1 回の失敗で以後の書き込みが全部止まらないようにする
  // （呼び出し元には失敗する可能性のある write 自体を返す）。
  private commit(
    monitorId: string,
    record:
      | MonitorRun
      | ((previous: MonitorRun | undefined) => Promise<MonitorRun>),
    input?: ManagedSessionInputRequest,
  ): Promise<void> {
    const write = this.writes.then(async () => {
      const existing = this.store.authority.extensionRecord(
        'monitor_run',
        monitorId,
      );
      const previous = existing ? parseMonitorRun(existing.record) : undefined;
      const next =
        typeof record === 'function' ? await record(previous) : record;
      if (previous && isDeepStrictEqual(previous, next) && input === undefined)
        return;
      await this.store.authority.commitExtensionRecord(
        {
          operation: 'commitMonitorRun',
          commandId: previous
            ? `${monitorId}:${existing!.revision + 1}`
            : monitorId,
          sessionKey: this.key,
          contentDigest: digest(next),
        },
        {
          domain: 'monitor_run',
          record: next,
          ...(input !== undefined ? { input } : {}),
        },
        TRUSTED,
      );
    });
    this.writes = write.catch(() => undefined);
    return write;
  }
}
