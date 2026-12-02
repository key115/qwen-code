/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ホスト型（managed）セッションで「モデル呼び出し」を行う権利（モデルスロット）を
// 1 セッションにつき 1 つだけ与え、メインのモデル試行（main attempt）と Prompt Hook 用のモデル評価を
// ジャーナルに `model.attempt` / `message.committed` イベントとして記録する。
// - ManagedHookActivationController: ターン（runTurn）または Hook 操作（runHookOperation）の実行を包み、
//   スロット占有・アクティベーション切り替え・後始末を担う。
// - LocalManagedHookModelScope: スロット保持中に使うスコープ。予算（turn budget）の束縛、試行の開始/完了を行う。
// 主な呼び出し元: packages/cli/src/serve/hosted-harness-session/turn.ts（runTurn）、
// packages/cli/src/serve/hosted-harness-session/lifecycle-routes.ts（Hook 操作）、
// packages/cli/src/serve/hosted-harness-model.ts（beginMainAttempt）、
// packages/cli/src/serve/hosted-hook-session.ts（managedHookRestoreActivationId）。
import type { HookExecutionResult } from '../hooks/types.js';
import type { ChatRecord } from '../services/chatRecordingService.js';
import { createHash, randomUUID } from 'node:crypto';
import {
  extractTurnBudgetDirectiveText,
  parseTurnBudgetDirective,
  type TurnBudget,
  type TurnBudgetSnapshot,
} from '../core/turn-budget.js';
import {
  uiTelemetryService,
  type SessionMetrics,
} from '../telemetry/uiTelemetry.js';
import { managedCommandId } from './managed-command-id.js';
import type { ManagedSession } from './managed-session-assembly.js';
import { ManagedSessionConflictError } from './managed-session-authority.js';
import type { ManagedSessionDurableRef } from './managed-session-records.js';
import { publishManagedMessageBody } from './managed-message-chunks.js';
import { getManagedSessionDiagnostics } from './managed-session-diagnostics.js';
import { getManagedExecutionDiagnostics } from './managed-execution-diagnostics.js';
import {
  MANAGED_MODEL_STATISTICS_KINDS,
  type ManagedCommittedContext,
} from './managed-model-statistics.js';

// 【補足】Hook 操作の識別情報。operationId は操作単位、occurrenceId は発生（実行回）単位、
// originTurnId はその Hook を発生させたターン（ターン外なら null）。
export interface ManagedHookModelOperation {
  readonly operationId: string;
  readonly occurrenceId: string;
  readonly originTurnId: string | null;
}

/**
 * Names the activation a Hook operation restores when it finishes. The ID is
 * derived from the activation the operation replaced, which the log always
 * holds. A reader can therefore tell the restore from a load, which always
 * installs a random ID, even when the operation's own activation never
 * installed.
 *
 * 日本語
 * Hook 操作の終了時に復元するアクティベーションに名前（ID）を付ける。この ID は、操作が置き換えた
 * アクティベーション（ログに必ず残っている）から導出される。そのため、操作自身のアクティベーションが
 * 一度もインストールされなかった場合でも、読み手は「復元」と「ロード」（ロードは常にランダム ID を
 * インストールする）を区別できる。
 *
 * 【補足】SHA-1 ハッシュから UUID v5 形式の文字列を作る（バイト 6 の上位 4bit をバージョン 5、
 * バイト 8 の上位 2bit を RFC 4122 バリアントに設定）。同じ入力からは常に同じ ID になる（決定的）。
 */
export function managedHookRestoreActivationId(activationId: string): string {
  const bytes = createHash('sha1')
    .update('qwen-managed-hook-restore/1:')
    .update(activationId)
    .digest();
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// 【補足】外部に公開するスコープの型。`Pick<T, K>` は T から指定メンバーだけを抜き出した型を作る
// TypeScript のユーティリティ型（close や assertOwner は公開しない）。
export type ManagedHookModelScope = Pick<
  LocalManagedHookModelScope,
  'evaluate' | 'bindBudget' | 'beginMainAttempt' | 'diagnosticsEnabled'
>;

// 【補足】メイン試行の完了関数。関数型と `{ attemptId }` の交差型（&）なので、
// 呼び出せる関数でありながら attemptId プロパティも持つ（Java にはない表現）。
export type ManagedMainModelAttempt = ((
  success: boolean,
  usage: unknown,
  finalChatRecord?: ChatRecord,
) => Promise<void>) & { readonly attemptId: string };

// 【補足】セッション（authority）ごとの共有ターン予算スナップショット。WeakMap なので
// authority が GC されれば自動的に消える（メモリリーク防止）。
const sessionBudgets = new WeakMap<
  ManagedSession['authority'],
  { snapshot: TurnBudgetSnapshot | null }
>();

// 【補足】予算・モデル統計を復元するときに読む資源（リソース）の種類。
const MODEL_BUDGET_RESOURCE_KINDS = new Set([
  'managed-hook-model-route',
  'managed-hook-model-usage',
  'managed-hosted-model-route',
  'managed-hosted-model-usage',
]);

// 【補足】モデルスロットを保持している間だけ有効なスコープ。
// - open: close() 後は false になり、以降の操作は拒否される。
// - queue: evaluate() を直列化するための Promise チェーン（前の評価が終わってから次を実行）。
// - isOwner: 自分が現在のスロット所有者かを問い合わせるコールバック。
class LocalManagedHookModelScope {
  private open = true;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly session: ManagedSession,
    private readonly turnId: string | null,
    private readonly operation: ManagedHookModelOperation | null,
    private readonly isOwner: () => boolean,
  ) {}

  get diagnosticsEnabled(): boolean {
    return getManagedSessionDiagnostics(this.session.authority) !== undefined;
  }

  // 【補足】ターン予算（TurnBudget）をセッション共有のスナップショットに結び付ける。
  // 1. 初回は診断（diagnostics）またはジャーナルの model.attempt イベントを新しい順に走査し、
  //    保存済みの予算とモデル統計を復元する（プロセス再起動後の継続のため）。
  // 2. prompt が渡され、スナップショットが別ターンのものなら、プロンプト中の予算指示を解析して
  //    新しいスナップショットを作る（ターンだけが予算を開始できる）。
  // 3. スナップショットがあれば budget.beginTurn() で適用し、診断にも反映する。
  async bindBudget(budget: TurnBudget, prompt?: string): Promise<void> {
    this.assertOwner();
    const sessionId = this.session.authority.sessionHeader.sessionKey.sessionId;
    let shared = sessionBudgets.get(this.session.authority);
    if (!shared) {
      shared = { snapshot: null };
      const diagnostics = getManagedSessionDiagnostics(this.session.authority);
      shared.snapshot = diagnostics?.getBudget() ?? null;
      let restoredModels = diagnostics !== undefined;
      const events = this.session.authority.eventsInSequenceRange(
        1,
        this.session.authority.committedSequence,
      );
      for (const event of [...events].reverse()) {
        if (event.kind !== 'model.attempt') continue;
        for (const field of ['usageRef', 'routeRef']) {
          const ref = event.payload[field] as ManagedSessionDurableRef | null;
          if (!ref || !MODEL_BUDGET_RESOURCE_KINDS.has(ref.kind)) continue;
          const saved = JSON.parse(
            (await this.session.resources.read(ref)).toString(),
          ) as {
            budget?: TurnBudgetSnapshot | null;
            models?: SessionMetrics['models'];
          };
          shared.snapshot ??= saved.budget ?? null;
          if (!diagnostics && !restoredModels && saved.models) {
            uiTelemetryService.restoreSessionModelMetrics(
              sessionId,
              saved.models,
            );
            restoredModels = true;
          }
        }
        if (shared.snapshot && restoredModels) break;
      }
      sessionBudgets.set(this.session.authority, shared);
    }
    if (prompt !== undefined && shared.snapshot?.promptId !== this.turnId) {
      if (this.operation || !this.turnId)
        throw new ManagedSessionConflictError(
          'Only a turn can begin a model budget.',
        );
      const directive = parseTurnBudgetDirective(
        extractTurnBudgetDirectiveText(prompt),
      );
      shared.snapshot = {
        sessionId,
        promptId: this.turnId,
        budget: directive?.total ?? null,
        ...(directive ? { directiveText: directive.text } : {}),
        outputTokensAtTurnStart:
          uiTelemetryService.getTotalOutputTokens(sessionId),
      };
    }
    if (shared.snapshot) budget.beginTurn(shared.snapshot);
    getManagedSessionDiagnostics(this.session.authority)?.setBudget(
      shared.snapshot,
    );
  }

  // 【補足】メインのモデルループの 1 試行を開始し、完了関数（attemptId 付き）を返す。
  // Hook 操作中は禁止。attemptId は「ターン ID:main:ランダム UUID」。
  async beginMainAttempt(
    model: string,
    recoveryRef?: ManagedSessionDurableRef,
    context?: Omit<ManagedCommittedContext, 'attemptId'>,
  ): Promise<ManagedMainModelAttempt> {
    this.assertOwner();
    if (this.operation)
      throw new ManagedSessionConflictError(
        'A Hook operation cannot run the main model loop.',
      );
    const attemptId = `${this.turnId}:main:${randomUUID()}`;
    return Object.assign(
      await this.beginAttempt(
        attemptId,
        'hosted',
        {
          turnId: this.turnId,
          model,
        },
        recoveryRef,
        context ? { ...context, attemptId } : null,
      ),
      { attemptId },
    );
  }

  // 【補足】試行の共通処理。
  // 1. ルート情報（モデル名など + 予算）をリソースとして公開し、`started` イベントを記録する。
  // 2. 完了関数 finish を返す。finish は使用量（usage）を公開し、
  //    - 最終メッセージなし: `output_committed`（成功）/ `abandoned`（失敗）を記録
  //    - 最終メッセージあり（成功したメイン試行のみ）: `model.attempt` と `message.committed` の
  //      2 イベントを 1 回の追記で原子的に記録する。再実行（replay）時に内容が異なれば競合エラー。
  // 3. 診断が有効なら serialCommit で完了処理を直列化する。
  private async beginAttempt(
    attemptId: string,
    kind: 'hook' | 'hosted',
    route: object,
    recoveryRef?: ManagedSessionDurableRef,
    context: ManagedCommittedContext | null = null,
  ): Promise<
    (
      success: boolean,
      usage: unknown,
      finalChatRecord?: ChatRecord,
    ) => Promise<void>
  > {
    const authority = this.session.authority;
    const activation = this.session.activation;
    const budget = sessionBudgets.get(authority)?.snapshot ?? null;
    const diagnostics = getManagedSessionDiagnostics(authority);
    if (kind === 'hosted') diagnostics?.setMainContext(context);
    const routeRef = await this.session.resources.publish(
      `managed-${kind}-model-route`,
      Buffer.from(
        JSON.stringify({
          version: 1,
          ...route,
          budget: diagnostics ? diagnostics.getBudget() : budget,
        }),
      ),
    );
    const inputCheckpointRef = authority.latestCheckpoint?.stateRef ?? null;
    // 【補足】試行状態を 1 件の model.attempt イベントとして追記する。commandId は
    // attemptId と状態から決定的に作るので、同じ状態の重複追記は冪等（idempotent）に扱われる【推測】。
    const commit = async (
      state: 'started' | 'output_committed' | 'abandoned',
      usageRef: ManagedSessionDurableRef | null,
    ) => {
      this.assertOwner();
      const commandId = managedCommandId(`${attemptId}:${state}`);
      await authority.appendExecutionEvent(
        {
          operation: 'hostedModelAttempt',
          commandId,
          sessionKey: authority.sessionHeader.sessionKey,
          contentDigest: routeRef.digest,
        },
        (sequence) => ({
          v: 1,
          sequence,
          eventId: commandId,
          sessionKey: authority.sessionHeader.sessionKey,
          kind: 'model.attempt',
          occurredAt: Date.now(),
          subject: {
            type: 'activation',
            scopeId: activation.activationId,
            ...activation,
          },
          payload: {
            attemptId,
            routeRef,
            inputCheckpointRef,
            state,
            usageRef,
            ...(recoveryRef ? { recoveryRef } : {}),
          },
        }),
        { class: 'harness', activation },
      );
    };
    await commit('started', null);
    let diagnosticsRef: ManagedSessionDurableRef | undefined;
    let finalOutput:
      | {
          recordBytes: Buffer;
          usageBytes: Buffer;
          usageRef: ManagedSessionDurableRef;
          contentRef: ManagedSessionDurableRef;
          executionDiagnosticsRef?: ManagedSessionDurableRef;
        }
      | undefined;
    const finish = async (
      success: boolean,
      usage: unknown,
      finalChatRecord?: ChatRecord,
    ) => {
      if (finalChatRecord && (!success || kind !== 'hosted'))
        throw new ManagedSessionConflictError(
          'Only successful main output can carry a final message.',
        );
      const usageKind = diagnostics
        ? kind === 'hosted'
          ? MANAGED_MODEL_STATISTICS_KINDS.main
          : MANAGED_MODEL_STATISTICS_KINDS.hook
        : `managed-${kind}-model-usage`;
      if (diagnostics)
        diagnosticsRef ??= await diagnostics.publish(
          usageKind,
          route,
          success ? context : null,
        );
      const legacyModels = diagnosticsRef
        ? undefined
        : structuredClone(
            uiTelemetryService.getMetricsForSession(
              authority.sessionHeader.sessionKey.sessionId,
            ).models,
          );
      if (legacyModels) {
        for (const model of Object.values(legacyModels)) {
          // Legacy managed consumers validate an exact three-key api object.
          // 旧来の managed 利用側は api オブジェクトがちょうど 3 キーであることを検証するため、追加キーを削除する。
          delete model.api.totalErrorLatencyMs;
          for (const source of Object.values(model.bySource)) {
            delete source.api.totalErrorLatencyMs;
          }
        }
      }
      const usageBytes = diagnosticsRef
        ? await this.session.resources.read(diagnosticsRef)
        : Buffer.from(
            JSON.stringify({
              version: 1,
              ...route,
              attempts: usage,
              budget,
              models: legacyModels,
            }),
          );
      if (!finalChatRecord) {
        const usageRef =
          diagnosticsRef ??
          (await this.session.resources.publish(usageKind, usageBytes));
        await commit(success ? 'output_committed' : 'abandoned', usageRef);
        return;
      }
      this.assertOwner();
      const recordBytes = Buffer.from(JSON.stringify(finalChatRecord));
      if (
        finalOutput &&
        (!finalOutput.recordBytes.equals(recordBytes) ||
          !finalOutput.usageBytes.equals(usageBytes))
      )
        throw new ManagedSessionConflictError(
          'Final model output replay differs.',
        );
      finalOutput ??= {
        recordBytes,
        usageBytes,
        usageRef:
          diagnosticsRef ??
          (await this.session.resources.publish(usageKind, usageBytes)),
        contentRef: await publishManagedMessageBody(
          this.session.resources,
          recordBytes,
        ),
        executionDiagnosticsRef:
          await getManagedExecutionDiagnostics(authority)?.message(
            finalChatRecord,
          ),
      };
      const { usageRef, contentRef, executionDiagnosticsRef } = finalOutput;
      // 【補足】最終出力を構成する全参照から内容ダイジェストを作る。同じ commandId で
      // 異なる内容が追記されようとした場合の検出に使われる。
      const contentDigest = createHash('sha256')
        .update(
          JSON.stringify([
            executionDiagnosticsRef
              ? 'managed-final-output/2'
              : 'managed-final-output/1',
            attemptId,
            ...[
              routeRef,
              inputCheckpointRef,
              usageRef,
              contentRef,
              ...(executionDiagnosticsRef ? [executionDiagnosticsRef] : []),
            ].map((ref) =>
              ref === null
                ? null
                : [
                    ref.resourceId,
                    ref.kind,
                    ref.schemaVersion,
                    ref.byteLength,
                    ref.digest,
                  ],
            ),
          ]),
        )
        .digest('hex');
      const commandId = managedCommandId(`${attemptId}:output_committed`);
      await authority.appendExecutionEvents(
        {
          operation: 'hostedModelAttempt',
          commandId,
          sessionKey: authority.sessionHeader.sessionKey,
          contentDigest,
        },
        (sequence) => {
          const subject = {
            type: 'activation',
            scopeId: activation.activationId,
            ...activation,
          };
          return [
            {
              v: 1,
              sequence,
              eventId: commandId,
              sessionKey: authority.sessionHeader.sessionKey,
              kind: 'model.attempt',
              occurredAt: Date.now(),
              subject,
              payload: {
                attemptId,
                routeRef,
                inputCheckpointRef,
                state: 'output_committed',
                usageRef,
                ...(recoveryRef ? { recoveryRef } : {}),
              },
            },
            {
              v: 1,
              sequence: sequence + 1,
              eventId: `message:${finalChatRecord.uuid}`,
              sessionKey: authority.sessionHeader.sessionKey,
              kind: 'message.committed',
              occurredAt: Date.parse(finalChatRecord.timestamp),
              subject,
              payload: {
                messageId: finalChatRecord.uuid,
                role: finalChatRecord.type,
                contentRef,
                ...(executionDiagnosticsRef
                  ? { diagnosticsRef: executionDiagnosticsRef }
                  : {}),
                parentMessageId: finalChatRecord.parentUuid,
                modelAttemptId: attemptId,
              },
            },
          ];
        },
        { class: 'harness', activation },
      );
    };
    return (success, usage, finalChatRecord) =>
      diagnostics
        ? diagnostics.serialCommit(() =>
            finish(success, usage, finalChatRecord),
          )
        : finish(success, usage, finalChatRecord);
  }

  // 【補足】Prompt Hook のモデル評価を 1 回実行する。queue で直列化し、
  // 1. Hook が自分のターン/発生に属するか確認
  // 2. 同じ attemptId の試行が既にジャーナルにあれば、回復時に再実行できないため拒否
  // 3. 試行を開始して evaluate を実行し、finally で必ず完了を記録する
  //    （成功または blocking 結果なら output_committed、それ以外は abandoned）。
  evaluate(
    operation: ManagedHookModelOperation & {
      readonly eventName: string;
      readonly model: string;
    },
    evaluate: (
      recordUsage: (usage: unknown) => void,
    ) => Promise<HookExecutionResult>,
  ): Promise<HookExecutionResult> {
    this.assertOwner();
    const pending = this.queue.then(async () => {
      this.assertOwner();
      if (
        operation.originTurnId !== this.turnId ||
        (this.operation &&
          operation.occurrenceId !== this.operation.occurrenceId)
      ) {
        throw new ManagedSessionConflictError(
          'Prompt Hook does not belong to this model activation.',
        );
      }
      const authority = this.session.authority;
      const attemptId = `${operation.operationId}:model`;
      if (
        authority
          .eventsInSequenceRange(1, authority.committedSequence)
          .some(
            (event) =>
              event.kind === 'model.attempt' &&
              event.payload['attemptId'] === attemptId,
          )
      ) {
        throw new ManagedSessionConflictError(
          'Prompt Hook model attempt already exists; recovery cannot replay it.',
        );
      }
      const complete = await this.beginAttempt(attemptId, 'hook', operation);
      const usage: unknown[] = [];
      let result: HookExecutionResult | undefined;
      try {
        const run = () => evaluate((entry) => usage.push(entry));
        result = await (getManagedSessionDiagnostics(authority)?.run(
          'hook',
          run,
        ) ?? run());
        return result;
      } finally {
        await complete(
          result?.success === true || result?.outcome === 'blocking',
          usage,
        );
      }
    });
    // 【補足】失敗してもチェーンが壊れないよう、queue 側では例外を握りつぶす（呼び出し元には pending で伝わる）。
    this.queue = pending.catch(() => undefined);
    return pending;
  }

  async close(): Promise<void> {
    await this.queue;
    this.open = false;
  }

  private assertOwner(): void {
    if (!this.open || !this.isOwner()) {
      throw new ManagedSessionConflictError(
        'Prompt Hook requires the active Session model slot.',
      );
    }
  }
}

// 【補足】セッションごとの現在のモデルスロット所有スコープ。存在すればスロット使用中。
const modelOwners = new WeakMap<
  ManagedSession['authority'],
  LocalManagedHookModelScope
>();

// 【補足】モデルスロットの取得・解放を管理するコントローラー。同時に 2 つ実行しようとすると
// 'Session model slot is busy.' で拒否される（排他制御）。
export class ManagedHookActivationController {
  constructor(private readonly session: ManagedSession) {}

  runTurn<T>(
    turnId: string,
    run: (scope: ManagedHookModelScope) => Promise<T>,
  ): Promise<T> {
    return this.run(turnId, null, run);
  }

  runHookOperation<T>(
    operation: ManagedHookModelOperation,
    run: (scope: ManagedHookModelScope) => Promise<T>,
  ): Promise<T> {
    return this.run(operation.originTurnId, operation, run);
  }

  // 【補足】実行の本体。
  // 1. スロットが空いていることを確認し、新しいスコープを所有者として登録する。
  // 2. Hook 操作なら: Harness の回復待ちでないことを確認し、復元用 ID を決めてから
  //    アクティベーションを hook_operation 型に置き換える。
  // 3. 現在のアクティベーションが active で自分のものか確認し、run(scope) を実行する。
  // 4. finally: スコープを閉じ（キュー待ち）、Hook 操作なら元のアクティベーションを復元し、
  //    最後に必ずスロットを解放する（入れ子の try/finally で解放漏れを防ぐ）。
  private async run<T>(
    turnId: string | null,
    operation: ManagedHookModelOperation | null,
    run: (scope: ManagedHookModelScope) => Promise<T>,
  ): Promise<T> {
    if (modelOwners.has(this.session.authority)) {
      throw new ManagedSessionConflictError('Session model slot is busy.');
    }
    const scope: LocalManagedHookModelScope = new LocalManagedHookModelScope(
      this.session,
      turnId,
      operation,
      () => modelOwners.get(this.session.authority) === scope,
    );
    modelOwners.set(this.session.authority, scope);
    let restoreActivationId: string | undefined;
    try {
      if (operation) {
        const authorization =
          await this.session.authority.harnessRunAuthorization();
        if (
          authorization.status === 'blocked' ||
          (authorization.status === 'runnable' &&
            authorization.checkpoint.continuation.phase !== 'before_model' &&
            authorization.checkpoint.continuation.phase !== 'turn_settled')
        ) {
          throw new ManagedSessionConflictError(
            'Prompt Hook cannot bypass pending Harness recovery.',
          );
        }
        // Hosted Hook release finds the restore by this ID: neither it nor
        // the Hook operation's activation owns a Runtime.
        // ホスト型 Hook の解放処理は、この ID で復元を見つける。復元側も Hook 操作の
        // アクティベーションもランタイム（Runtime）を所有しないため。
        restoreActivationId = managedHookRestoreActivationId(
          this.session.activation.activationId,
        );
        await this.session.replaceActivation({
          type: 'hook_operation',
          operationId: operation.operationId,
          occurrenceId: operation.occurrenceId,
        });
      }
      const activation = this.session.authority.currentActivation;
      if (
        activation?.phase !== 'active' ||
        activation.activationId !== this.session.activation.activationId ||
        activation.epoch !== this.session.activation.epoch
      ) {
        throw new ManagedSessionConflictError(
          'Prompt Hook requires the current Session activation.',
        );
      }
      const execute = () => run(scope);
      return await (getManagedSessionDiagnostics(this.session.authority)?.run(
        operation ? 'hook' : 'main',
        execute,
      ) ?? execute());
    } finally {
      await scope.close();
      try {
        if (restoreActivationId !== undefined)
          await this.session.replaceActivation(undefined, restoreActivationId);
      } finally {
        modelOwners.delete(this.session.authority);
      }
    }
  }
}
