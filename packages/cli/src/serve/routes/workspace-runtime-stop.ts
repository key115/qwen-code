/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// qwen serve デーモンで「ワークスペースランタイム（ACP 子プロセス群）を明示的に停止する」API を登録する。
// - GET  /workspaces/runtime-stop-options … 管理下の各ワークスペースについて停止可否のプレビューを返す
//   （停止を妨げる理由 blockedReasons、影響を受けるセッション、確認用の stopToken など）
// - POST /workspaces/:workspace/runtime/stop … プレビューで得た値をそのまま送り返して確認したうえで停止する
// 「プレビュー → 正確な確認値つきの停止要求」という 2 段階方式（楽観的並行性制御に近い）で、
// プレビュー後に新しいセッションやチャネルが始まっていたら停止しない（確認していない作業を中断しないため）。
// 実際の停止処理は ACP ブリッジ（@qwen-code/acp-bridge）の stopWorkspaceRuntime() が行う。
// 呼び出し元: packages/cli/src/serve/server.ts の registerWorkspaceRuntimeStopRoutes(app, {...})。
// 起動・状態取得 API は workspace-runtime.ts 側。

import type { Application, Request, RequestHandler, Response } from 'express';
import type {
  BridgeRuntimeStopRequest,
  BridgeRuntimeStopResult,
} from '@qwen-code/acp-bridge/bridgeTypes';
import { WorkspaceRuntimeStopError } from '@qwen-code/acp-bridge/bridgeErrors';
import {
  readCronTasks,
  taskHasLegacyCondition,
} from '@qwen-code/qwen-code-core/services/cronTasksFile.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import type { WorkspaceRemovalActivity } from '../workspace-activity.js';
import { getWorkspaceRuntimeCoordinatorIfSupported } from '../workspace-runtime-coordinator.js';
import { runWithWorkspaceRuntimeStorage } from '../workspace-runtime-storage.js';
import {
  requireTrustedWorkspaceRuntime,
  resolveWorkspaceRuntimeFromParam,
} from '../workspace-route-runtime.js';
import { isInternalWorkspaceRuntime } from '../workspace-runtime-visibility.js';
import type { SendBridgeError } from '../server/error-response.js';

// 【補足】server.ts から注入される依存。関数として受け取ることで、テストで差し替えやすくしている。
// - available: 停止機能が使える状態か（子プロセス管理などの必要な依存が揃わない構成、
//   デーモン起動完了前、シャットダウン中は false）
// - ownsBridge: そのランタイムのブリッジ（ACP 子プロセス）をこのデーモンが管理しているか
// - getCapacity: ACP 子プロセスの使用数と上限（応答に添えて UI が容量表示に使う）
// - getActivity: ワークスペースの進行中アクティビティ数（接続・メモリ処理・チャネル・音声など）。
//   取得できなければ undefined → 'activity_unknown' として停止をブロックする（安全側）
// - scheduledWorkActive: スケジュールタスクの再水和（rehydrate）や実行中なら true
// - stopKeepalive / startKeepalive: スケジュールタスク用にランタイムを生かし続ける
//   keep-alive を停止中は止め、停止を取りやめたら再開する
export interface WorkspaceRuntimeStopDeps {
  workspaceRegistry: WorkspaceRegistry;
  mutate: (options?: { strict?: boolean }) => RequestHandler;
  safeBody: (req: Request) => Record<string, unknown>;
  sendBridgeError: SendBridgeError;
  available: () => boolean;
  ownsBridge: (runtime: WorkspaceRuntime) => boolean;
  getCapacity: () => {
    committedAcpChildren: number;
    maxConcurrentChildren: number | null;
  };
  getActivity: (
    runtime: WorkspaceRuntime,
  ) => WorkspaceRemovalActivity | undefined;
  scheduledWorkActive: (runtime: WorkspaceRuntime) => boolean;
  stopKeepalive: (runtime: WorkspaceRuntime) => void;
  startKeepalive: (runtime: WorkspaceRuntime) => void;
}

// 【補足】POST 本文から停止の確認値を取り出して検証する。
// confirmInterruptions は true 固定、expectedRuntimeEpoch は安全な整数、expectedSessionIds は重複なしの
// 文字列配列でなければならない。1 つでも不正なら undefined（呼び出し側で 400 を返す）。
// これらの値はプレビュー（GET /workspaces/runtime-stop-options）で返された値をそのまま送る想定で、
// ブリッジ側で現在値と一致しなければ停止は拒否される。
// `(id): id is string => ...` は型述語（type predicate）付きのコールバックで、every() が true なら
// 配列を string[] として扱えるよう TypeScript に教えている（Java には無い型の絞り込み機構）。
function parseConfirmation(
  body: Record<string, unknown>,
): BridgeRuntimeStopRequest | undefined {
  const {
    confirmInterruptions,
    expectedChannelId,
    expectedRuntimeEpoch,
    expectedStopToken,
    expectedSessionIds,
  } = body;
  if (
    confirmInterruptions !== true ||
    typeof expectedChannelId !== 'string' ||
    typeof expectedRuntimeEpoch !== 'number' ||
    !Number.isSafeInteger(expectedRuntimeEpoch) ||
    typeof expectedStopToken !== 'string' ||
    !Array.isArray(expectedSessionIds) ||
    !expectedSessionIds.every((id): id is string => typeof id === 'string') ||
    new Set(expectedSessionIds).size !== expectedSessionIds.length
  )
    return undefined;
  return {
    confirmInterruptions,
    expectedChannelId,
    expectedRuntimeEpoch,
    expectedStopToken,
    expectedSessionIds,
  };
}

export function registerWorkspaceRuntimeStopRoutes(
  app: Application,
  deps: WorkspaceRuntimeStopDeps,
): void {
  // 【補足】そのランタイムが今もレジストリ上の「現行」ランタイムか（active 状態・同一インスタンス・
  // 世代ガードが閉じていない・信頼済み）を判定する。await を挟んだ後に世代が変わっていないかの再確認にも使う。
  const current = (runtime: WorkspaceRuntime): boolean => {
    const entry = deps.workspaceRegistry.getEntryByWorkspaceId(
      runtime.workspaceId,
    );
    return (
      entry?.state === 'active' &&
      entry.current?.runtime === runtime &&
      !entry.current.guard.closed &&
      runtime.trusted
    );
  };
  // 【補足】停止を妨げる理由をすべて列挙する（同期的に分かるものだけ）。空配列なら停止可能。
  // - runtime_unavailable: 現行ランタイムでない / special_runtime: 既存以外の由来（特殊なランタイム）
  // - unsupported: ブリッジが停止 API を持たない、またはこのデーモンの管理外
  // - activity_unknown / pendingSessionStarts など: 進行中の独立した作業がある
  // - management_pending: Skills/MCP の管理操作が実行中・待機中
  // - scheduler_pending: スケジュールタスクの処理中
  const blockers = (runtime: WorkspaceRuntime): string[] => {
    const reasons: string[] = [];
    if (!current(runtime)) reasons.push('runtime_unavailable');
    if (runtime.provenance && runtime.provenance !== 'existing')
      reasons.push('special_runtime');
    if (
      !deps.ownsBridge(runtime) ||
      !runtime.bridge.getRuntimeStopSnapshot ||
      !runtime.bridge.getRuntimeStopCompletion ||
      !runtime.bridge.stopWorkspaceRuntime
    )
      reasons.push('unsupported');
    const activity = deps.getActivity(runtime);
    if (!activity) reasons.push('activity_unknown');
    else
      for (const key of [
        'pendingSessionStarts',
        'acpConnections',
        'memoryTasks',
        'channelWorkers',
        'voiceSessions',
      ] as const) {
        if (activity[key] > 0) reasons.push(key);
      }
    if (getWorkspaceRuntimeCoordinatorIfSupported(runtime)?.hasManagementWork())
      reasons.push('management_pending');
    if (deps.scheduledWorkActive(runtime)) reasons.push('scheduler_pending');
    return reasons;
  };
  // 【補足】1 ワークスペース分の停止プレビューを作る。
  // 1. 同期的なブロック理由を集める
  // 2. 有効なスケジュールタスク（cron）があれば 'enabled_scheduled_tasks' を追加
  //    （停止するとスケジュール実行が止まるため）。読み取り失敗は 'scheduled_tasks_unknown'
  // 3. ブリッジのスナップショット（runtimeEpoch, stopToken, セッション一覧, 直前の停止結果 lastStop）を取得
  // 4. await の間に状態が変わり得るので blockers() を再評価し、スナップショット側の blockedReasons
  //    （スナップショットが取れなければ 'unsupported'）も加えて、Set で重複を除いて結合する
  // `...snapshot` を後ろに展開しているので、スナップショットがあればその値が既定値を上書きする。
  // ただし blockedReasons は最後に置き、結合済みの値が必ず採用されるようにしている。
  const preview = async (runtime: WorkspaceRuntime) => {
    let enabledTaskCount: number | null = null;
    const reasons = blockers(runtime);
    if (current(runtime) && deps.ownsBridge(runtime)) {
      try {
        const tasks = await runWithWorkspaceRuntimeStorage(runtime, () =>
          readCronTasks(runtime.workspaceCwd),
        );
        enabledTaskCount = tasks.filter(
          (task) => task.enabled !== false && !taskHasLegacyCondition(task),
        ).length;
        if (enabledTaskCount > 0) reasons.push('enabled_scheduled_tasks');
      } catch {
        reasons.push('scheduled_tasks_unknown');
      }
    }
    const snapshot = current(runtime)
      ? runtime.bridge.getRuntimeStopSnapshot?.()
      : undefined;
    const blockedReasons = [
      ...new Set([
        ...reasons,
        ...blockers(runtime),
        ...(snapshot?.blockedReasons ?? ['unsupported']),
      ]),
    ];
    return {
      workspaceId: runtime.workspaceId,
      cwd: runtime.workspaceCwd,
      displayName: runtime.displayName,
      primary: runtime.primary,
      state:
        runtime.bridge.getWorkspaceRuntimeLifecycleSnapshot?.().state ??
        'unknown',
      canStop: blockedReasons.length === 0,
      enabledTaskCount,
      activity: deps.getActivity(runtime),
      runtimeEpoch: snapshot?.runtimeEpoch ?? 0,
      stopToken: snapshot?.stopToken ?? '',
      sessions: snapshot?.sessions ?? [],
      ...snapshot,
      blockedReasons,
    };
  };
  const unavailable = (res: Response) =>
    res.status(501).json({
      code: 'workspace_runtime_stop_not_supported',
      error: 'Workspace runtime stop is not supported by this daemon.',
    });

  // 【補足】停止候補一覧。内部用ランタイム（isInternalWorkspaceRuntime）は除外し、
  // 全ワークスペースのプレビューを Promise.all で並行に作って返す。
  app.get('/workspaces/runtime-stop-options', async (_req, res) => {
    if (!deps.available()) {
      unavailable(res);
      return;
    }
    const workspaces = await Promise.all(
      deps.workspaceRegistry
        .listManaged()
        .filter((runtime) => !isInternalWorkspaceRuntime(runtime))
        .map(preview),
    );
    res.json({ ...deps.getCapacity(), workspaces });
  });

  app.post(
    '/workspaces/:workspace/runtime/stop',
    // 【補足】影響の大きい操作なので strict（運用者権限必須）の変更系ゲートを通す。
    deps.mutate({ strict: true }),
    async (req, res) => {
      if (!deps.available()) {
        unavailable(res);
        return;
      }
      const runtime = resolveWorkspaceRuntimeFromParam(
        deps.workspaceRegistry,
        req,
        res,
      );
      if (!runtime || !requireTrustedWorkspaceRuntime(runtime, res)) return;
      const confirmation = parseConfirmation(deps.safeBody(req));
      if (!confirmation) {
        res.status(400).json({
          code: 'invalid_runtime_stop_confirmation',
          error:
            'Confirm the exact workspace and affected sessions before stopping.',
        });
        return;
      }
      const coordinator = getWorkspaceRuntimeCoordinatorIfSupported(runtime);
      if (
        !coordinator ||
        !deps.ownsBridge(runtime) ||
        !runtime.bridge.getRuntimeStopCompletion ||
        !runtime.bridge.stopWorkspaceRuntime
      ) {
        unavailable(res);
        return;
      }
      // 【補足】停止結果を HTTP 応答へ変換する。
      // stopped → 200、incomplete（一部のセッションが残った等）→ 409、stopping/failed → 503。
      // 成功以外はエラーコードとメッセージを付ける。現在の容量情報も毎回添える。
      const sendOutcome = (result: BridgeRuntimeStopResult) => {
        const code =
          result.state === 'stopping'
            ? 'workspace_runtime_stop_in_progress'
            : result.state === 'failed'
              ? 'workspace_runtime_stop_failed'
              : 'workspace_runtime_stop_incomplete';
        res
          .status(
            result.state === 'stopped'
              ? 200
              : result.state === 'incomplete'
                ? 409
                : 503,
          )
          .json({
            ...result,
            workspaceId: runtime.workspaceId,
            ...deps.getCapacity(),
            ...(result.state === 'stopped'
              ? {}
              : {
                  code,
                  error: result.error ?? 'Workspace stop is still in progress.',
                }),
          });
      };
      try {
        // 【補足】停止直前に最新のプレビューを取り直す。await 中に世代が変わっていたら 409（stale）。
        const before = await preview(runtime);
        if (!current(runtime)) {
          res.status(409).json({
            code: 'workspace_runtime_stop_stale',
            error: 'Workspace generation changed. Refresh the preview.',
          });
          return;
        }
        // 【補足】同じ確認値での停止が既に行われていれば、その結果をそのまま返す（冪等性: 再送・リトライ対策）。
        if (
          before.lastStop?.stopToken === confirmation.expectedStopToken &&
          before.lastStop.channelId === confirmation.expectedChannelId &&
          before.lastStop.runtimeEpoch === confirmation.expectedRuntimeEpoch
        ) {
          sendOutcome(before.lastStop);
          return;
        }
        if (!before.canStop) {
          res.status(409).json({
            code: 'workspace_runtime_stop_blocked',
            error: 'Workspace has independent runtime work.',
            preview: before,
          });
          return;
        }
        // 【補足】停止処理の本体。
        // - coordinator.beginStop(): 停止中フラグを立て、Skills/MCP の遅延作業を保留させる。
        //   戻り値 finishStop() は停止終了時に呼ぶ関数で、自分の停止がまだ有効なら true を返す。
        // - finish(): 停止が終わってもランタイムがまだ現行なら（停止しきれなかった等）keep-alive を再開する。
        // - keep-alive を止めてから、最後にもう一度 blockers() を確認して停止要求を出す。
        // - 完了通知（getRuntimeStopCompletion）があればそれで、無ければ released になった時に finish() する。
        //   `void promise.then(...)` は Promise を待たずに投げっぱなしにする書き方（fire-and-forget）。
        // - 同期部分で例外が出たら finish() で後始末してから再 throw する。
        const finishStop = coordinator.beginStop();
        let operation: Promise<BridgeRuntimeStopResult>;
        const finish = () => {
          if (finishStop() && current(runtime)) deps.startKeepalive(runtime);
        };
        try {
          deps.stopKeepalive(runtime);
          if (blockers(runtime).length)
            throw new WorkspaceRuntimeStopError(
              'workspace_runtime_stop_blocked',
            );
          operation = runtime.bridge.stopWorkspaceRuntime(confirmation);
          const completion = runtime.bridge.getRuntimeStopCompletion();
          if (completion) void completion.then(finish, finish);
          else
            void operation.then(
              (result) => {
                if (result.released) finish();
              },
              () => undefined,
            );
        } catch (error) {
          finish();
          throw error;
        }
        // 【補足】停止結果を最大 60 秒待つ（Promise.race でタイムアウトと競争させる）。
        // タイムアウトした場合はスナップショットの lastStop を見て、それも無ければ 503（結果未確定）を返す。
        // 停止そのものはバックグラウンドで続行する。timer.unref() は、このタイマーだけが残っていても
        // Node.js プロセスの終了を妨げないようにする指定。
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const result = await Promise.race([
            operation,
            new Promise<undefined>((resolve) => {
              timer = setTimeout(() => resolve(undefined), 60_000);
              timer.unref?.();
            }),
          ]);
          const observed =
            result ?? runtime.bridge.getRuntimeStopSnapshot?.().lastStop;
          if (observed) sendOutcome(observed);
          else
            res.status(503).json({
              code: 'workspace_runtime_stop_in_progress',
              error: 'Workspace stop outcome is not yet known.',
            });
        } finally {
          if (timer) clearTimeout(timer);
        }
      } catch (error) {
        // 【補足】ブリッジ側の停止拒否（確認値の不一致・ブロック等）は 409、それ以外は共通のエラー変換へ。
        if (error instanceof WorkspaceRuntimeStopError)
          res.status(409).json({ code: error.code, error: error.message });
        else
          deps.sendBridgeError(res, error, {
            route: 'POST /workspaces/:workspace/runtime/stop',
          });
      }
    },
  );
}
