/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type {
  ChildRun,
  ChildRunStopReason,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-child-run-record.js';
import { parseChildShellRun } from '@qwen-code/qwen-code-core/managed-runtime/managed-child-run-record.js';
import type {
  ManagedSessionActor,
  ManagedSessionCommand,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-authority.js';
import type {
  ManagedSessionDurableRef,
  ManagedSessionKey,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import {
  isToolResultManifestChainLink,
  parseToolResultManifestBytes,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-tool-result.js';

// H3 of #12827: the hosted orchestrator of a Session's child_run records
// (kind shell). The managed-runtime worker owns the process; the dual path
// puts every product record on the hosted authority, so this funnel commits
// the record line as physical facts arrive: the start call's intent before
// any side effect, dispatch and the set-once supervisor receipt after
// start, output-manifest advancement only forward, settlement only on
// proven exit evidence or a committed stop. Writes are serialized and
// replay-safe by command id, exactly like the Hook orchestrator. See
// docs/design/2026-10-03-managed-shell-monitor-runtime.md.
//
// 日本語
// #12827 の H3: Session の child_run レコード（kind が shell のもの）を扱う
// ホスト側オーケストレーター。プロセス自体は managed-runtime ワーカーが所有する。
// デュアルパス構成ではすべてのプロダクトレコードをホスト側の権威（authority）に置くため、
// この集約口（funnel）は物理的な事実が届くたびにレコード行をコミットする:
// 副作用の前に start 呼び出しの意図（intent）、start 後に dispatch と一度だけ設定される
// supervisor の受領証（receipt）、出力マニフェストは前進方向のみ、確定（settlement）は
// 終了の証拠が示されたときかコミット済みの停止要求があるときのみ。
// 書き込みは直列化され、Hook オーケストレーターと同じくコマンド ID によってリプレイ安全
// （replay-safe）である。docs/design/2026-10-03-managed-shell-monitor-runtime.md を参照。
//
// 【補足】このファイルの役割: バックグラウンド Shell（child_run, kind='shell'）の
// ライフサイクルを、admitted → running → settled/failed/cancelled という状態遷移として
// セッション権威ストアに 1 リビジョンずつ記録するクラス HostedChildRunSession を提供する。
// - 生成元: packages/cli/src/serve/hosted-harness-session/session-open.ts（session.childRuns に格納）
// - 利用元: packages/cli/src/serve/hosted-workspace-tool-turn.ts（Shell ツール実行時）、
//   packages/cli/src/serve/hosted-never-started-reconcile.ts（未開始レコードの整合回復）
// - 対になる実装: packages/cli/src/serve/hosted-monitor-session.ts（Monitor 版の同型オーケストレーター）
// レコード形式とパーサーは core の managed-runtime/managed-child-run-record.ts にある。

/** The narrow authority/resource pair a HostedChildRunSession commits through. （HostedChildRunSession がコミットに使う、最小限の authority/resource の組） */
// 【補足】Java でいえば依存注入用の狭いインターフェース。authority はレコードの読み取りと
// コミット、resources は大きなバイト列（引数・受領証・出力マニフェスト）を保存して
// 参照（DurableRef）を返すストレージ。テストではこの 2 つだけをフェイクすればよい。
export interface HostedChildRunStore {
  readonly authority: {
    extensionRecord(
      domain: 'child_run',
      recordId: string,
    ): { readonly record: unknown; readonly revision: number } | undefined;
    commitExtensionRecord(
      command: ManagedSessionCommand,
      request: { readonly domain: 'child_run'; readonly record: unknown },
      actor: ManagedSessionActor,
    ): Promise<unknown>;
  };
  readonly resources: {
    publish(kind: string, bytes: Buffer): Promise<ManagedSessionDurableRef>;
    read(ref: ManagedSessionDurableRef): Promise<Buffer>;
  };
}

export interface ChildRunRuntimeBinding {
  readonly runtimeBindingId: string;
  /** Decimal text, so a 64-bit value never passes through Number. （10 進文字列。64 ビット値が JS の Number（倍精度浮動小数点）を経由して精度を失わないようにするため） */
  readonly generation: string;
}

// 【補足】ホスト自身が行う書き込みであることを示すアクター。権威ストア側の権限判定で
// 「信頼された入口（trusted_entry）」として扱われる。
const TRUSTED: ManagedSessionActor = { class: 'trusted_entry' };

// 【補足】レコード本体の SHA-256。コミットコマンドの contentDigest に入れ、同じ commandId で
// 異なる内容が再送された場合を権威ストアが検出できるようにする（リプレイ安全性の担保）。
function digest(record: unknown): string {
  return createHash('sha256').update(JSON.stringify(record)).digest('hex');
}

export class HostedChildRunSession {
  // 【補足】書き込みの直列化用 Promise チェーン。各 commit() はこの末尾に連結されるため、
  // 並行に呼ばれても「読む → 次リビジョンを計算 → コミット」が 1 件ずつ順に実行される
  // （Java の単一スレッド Executor に相当）。
  private writes: Promise<void> = Promise.resolve();

  constructor(
    private readonly store: HostedChildRunStore,
    private readonly key: ManagedSessionKey,
  ) {}

  /** The last committed body of one Shell, parsed. （1 つの Shell について最後にコミットされた本体をパースしたもの） */
  record(shellId: string): ChildRun | undefined {
    const existing = this.store.authority.extensionRecord('child_run', shellId);
    return existing ? parseChildShellRun(existing.record) : undefined;
  }

  /** Revision 1: the start call's intent, before any physical side effect. （リビジョン 1: 物理的な副作用の前に記録する start 呼び出しの意図） */
  // 【補足】手順: (1) ツール引数を 'managed-tool-args' として resources に保存し参照を得る、
  // (2) state='admitted' / execution='intent' の初期レコードをコミットする。
  // 戻り値の commandRef は呼び出し側が後続処理で引数を参照するために使う。
  async admit(params: {
    readonly shellId: string;
    readonly ownerScopeId: string;
    readonly executionCallId: string;
    readonly args: Record<string, unknown>;
  }): Promise<ManagedSessionDurableRef> {
    const commandRef = await this.store.resources.publish(
      'managed-tool-args',
      Buffer.from(JSON.stringify(params.args), 'utf8'),
    );
    await this.commit(params.shellId, {
      kind: 'shell',
      shellId: params.shellId,
      ownerScopeId: params.ownerScopeId,
      commandRef,
      startReceiptRef: null,
      outputRef: null,
      stopReason: null,
      stopRequested: false,
      exitCode: null,
      exitSignal: null,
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

  /** The start call was dispatched onto a Runtime binding. （start 呼び出しが Runtime バインディングへディスパッチされた） */
  // 【補足】スプレッド構文 `...previous` で前リビジョンを浅くコピーし、変更点だけ上書きする
  // （イミュータブル更新）。Java でいえば with〜() でコピーを作るビルダー的な書き方。
  dispatchStarted(
    shellId: string,
    runtime: ChildRunRuntimeBinding,
  ): Promise<void> {
    return this.revise(shellId, (previous) => ({
      ...previous,
      run: {
        ...previous.run,
        state: 'running',
        execution: 'dispatch_started',
        runtime,
      },
    }));
  }

  /** The supervisor's physical start receipt, set once after the process starts. （プロセス起動後に一度だけ設定される、supervisor による物理的な起動受領証） */
  attach(
    shellId: string,
    runtime: ChildRunRuntimeBinding,
    receipt: Record<string, unknown>,
  ): Promise<void> {
    return this.reviseAsync(shellId, async (previous) => {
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

  /** The output manifest advanced; only ever along this capture's lineage. （出力マニフェストが前進した。常にこのキャプチャの系譜（lineage）に沿ってのみ進む） */
  advanceOutput(
    shellId: string,
    outputRef: ManagedSessionDurableRef,
  ): Promise<void> {
    return this.reviseAsync(shellId, async (previous) => {
      // A replay of the very same reference is the no-op the deep-equal
      // skip already owns; anything else must continue this capture. A
      // higher revision from another capture would chain the record's
      // output to bytes that do not exist there, and a skipped revision
      // loses pages — both are funnel wiring faults, not delivery noise.
      //
      // 日本語
      // まったく同じ参照の再送は、deep-equal によるスキップがすでに扱う no-op である。
      // それ以外は必ずこのキャプチャの続きでなければならない。別キャプチャ由来の
      // より新しいリビジョンはレコードの出力を存在しないバイト列へつないでしまい、
      // リビジョンの飛ばしはページを失わせる。どちらも配信上のノイズではなく、
      // funnel の配線ミスである。
      //
      // 【補足】検証手順: (1) 同一参照なら何もしない、(2) 新マニフェストの executionCallId が
      // この Shell の呼び出しと一致するか確認、(3) 旧マニフェストがあれば
      // isToolResultManifestChainLink で「旧 → 新」が正しい鎖の 1 リンクか確認。
      // 違反時は例外を投げ、レコードは更新されない。
      if (
        previous.outputRef !== null &&
        isDeepStrictEqual(previous.outputRef, outputRef)
      )
        return previous;
      const after = parseToolResultManifestBytes(
        await this.store.resources.read(outputRef),
      );
      if (after.executionCallId !== previous.run.executionCallId) {
        throw new Error(`Shell ${shellId} output names another call.`);
      }
      if (previous.outputRef !== null) {
        const before = parseToolResultManifestBytes(
          await this.store.resources.read(previous.outputRef),
        );
        if (!isToolResultManifestChainLink(before, after)) {
          throw new Error(`Shell ${shellId} output manifest lineage broke.`);
        }
      }
      return { ...previous, outputRef };
    });
  }

  /** A stop was requested of the owner; set once, never cleared. （所有者に停止が要求された。一度設定したら解除しない） */
  requestStop(shellId: string): Promise<void> {
    return this.revise(shellId, (previous) => ({
      ...previous,
      stopRequested: true,
    }));
  }

  /** Natural exit proven by the supervisor: code, signal, or both. （supervisor が証明した自然終了: 終了コード、シグナル、またはその両方） */
  settleExited(
    shellId: string,
    exit: {
      readonly exitCode: number | null;
      readonly exitSignal: string | null;
    },
  ): Promise<void> {
    return this.revise(shellId, (previous) => ({
      ...previous,
      stopReason: 'exited',
      exitCode: exit.exitCode,
      exitSignal: exit.exitSignal,
      run: { ...previous.run, state: 'settled', execution: 'settled' },
    }));
  }

  /** A proven failure; a pre-start failure lands on not_started_proven. （証明された失敗。起動前の失敗は not_started_proven に着地する） */
  // 【補足】`Extract<Union, 'a' | 'b'>` はユニオン型から指定メンバーだけを取り出す
  // TypeScript のユーティリティ型。ここでは失敗系の停止理由 3 種のみを受け付ける。
  settleFailed(
    shellId: string,
    params: {
      readonly stopReason: Extract<
        ChildRunStopReason,
        'start_failed' | 'process_failed' | 'quota_exceeded'
      >;
      readonly started: boolean;
    },
  ): Promise<void> {
    return this.revise(shellId, (previous) => ({
      ...previous,
      stopReason: params.stopReason,
      run: {
        ...previous.run,
        state: 'failed',
        execution: params.started ? 'settled' : 'not_started_proven',
      },
    }));
  }

  /** The committed stop request was honored. （コミット済みの停止要求が実行された） */
  settleStopRequested(shellId: string): Promise<void> {
    return this.revise(shellId, (previous) => ({
      ...previous,
      stopReason: 'stop_requested',
      run: { ...previous.run, state: 'cancelled', execution: 'settled' },
    }));
  }

  // 【補足】revise / reviseAsync は「既存レコードが必ずある」前提の更新ヘルパー。
  // レコードが無い（admit されていない）Shell を更新しようとすると例外になる。
  private revise(
    shellId: string,
    step: (previous: ChildRun) => ChildRun,
  ): Promise<void> {
    return this.reviseAsync(shellId, (previous) => step(previous));
  }

  private reviseAsync(
    shellId: string,
    step: (previous: ChildRun) => ChildRun | Promise<ChildRun>,
  ): Promise<void> {
    return this.commit(shellId, async (previous) => {
      if (!previous)
        throw new Error(`Background Shell ${shellId} has no record to revise.`);
      return await step(previous);
    });
  }

  // 【補足】すべての書き込みの唯一の出口。処理の流れ:
  // 1. this.writes の末尾に連結して直列化する
  // 2. 権威ストアから現在のレコードとリビジョンを読む
  // 3. record が関数なら前レコードから次レコードを計算する（値ならそのまま使う）
  // 4. 前レコードと deep-equal なら何もしない（冪等な再送を吸収）
  // 5. commandId を「初回は shellId、以降は shellId:次リビジョン番号」としてコミットする。
  //    同じ事実の再送は同じ commandId になるため、権威ストア側で二重適用されない。
  // 失敗した書き込みは呼び出し元へ reject として返すが、チェーン（this.writes）は
  // catch で握りつぶして後続の書き込みを止めない。
  private commit(
    shellId: string,
    record: ChildRun | ((previous: ChildRun | undefined) => Promise<ChildRun>),
  ): Promise<void> {
    const write = this.writes.then(async () => {
      const existing = this.store.authority.extensionRecord(
        'child_run',
        shellId,
      );
      const previous = existing
        ? parseChildShellRun(existing.record)
        : undefined;
      const next =
        typeof record === 'function' ? await record(previous) : record;
      if (previous && isDeepStrictEqual(previous, next)) return;
      await this.store.authority.commitExtensionRecord(
        {
          operation: 'commitChildRunRecord',
          commandId: previous
            ? `${shellId}:${existing!.revision + 1}`
            : shellId,
          sessionKey: this.key,
          contentDigest: digest(next),
        },
        { domain: 'child_run', record: next },
        TRUSTED,
      );
    });
    this.writes = write.catch(() => undefined);
    return write;
  }
}
