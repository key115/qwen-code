/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { ApprovalMode } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import type { SessionApprovalModeRecordPayload } from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import type { SessionRestoreProjection } from '@qwen-code/qwen-code-core/services/session-transcript-reader.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/debugLogger';

// 【補足】このファイルの役割: デーモン（`qwen serve`）配下のセッションで、承認モード（ApprovalMode:
// default / plan / auto-edit など、ツール実行時にユーザー確認を求めるかの方針）を会話記録
// （ChatRecordingService）に保存し、セッション復元時にその記録から承認モードを元に戻す。
// 主な呼び出し元:
// - 記録: packages/cli/src/acp-integration/session/Session.ts（承認モード変更時に
//   recordDaemonSessionApprovalMode / recordDaemonSessionApprovalModeFromConfig を `void` で非同期実行）。
// - 復元: packages/cli/src/acp-integration/acpAgent.ts（セッション読み込み/再開時に
//   applyRestoredSessionApprovalMode(config, projection) を呼ぶ）。
// 記録・復元の失敗はセッション自体を失敗させず、警告ログだけを出す方針。
const debugLogger = createDebugLogger('SESSION_APPROVAL_MODE');

// 【補足】指定した承認モードの payload を会話記録に書き込む。記録サービスやメソッドが無ければ何もしない
// （`?.()` はメソッドが存在する場合のみ呼ぶオプショナル呼び出し）。書き込みが false を返すか例外の場合は警告ログ。
export async function recordDaemonSessionApprovalMode(
  config: Config,
  payload: SessionApprovalModeRecordPayload,
): Promise<void> {
  const recording = config.getChatRecordingService?.();
  if (!recording?.recordSessionApprovalMode) return;
  try {
    if (!(await recording.recordSessionApprovalMode(payload))) {
      debugLogger.warn(
        `[session_approval_mode] session=${config.getSessionId()} action=record_failed mode=${payload.mode}`,
      );
    }
  } catch (error) {
    debugLogger.warn(
      `[session_approval_mode] session=${config.getSessionId()} action=record_failed mode=${payload.mode} error=${JSON.stringify(
        error instanceof Error ? error.message : String(error),
      )}`,
    );
  }
}

// 【補足】現在の Config から承認モードを読み取って記録する。plan モードのときは、plan に入る前のモード
// （prePlanMode）と、計画承認後に使う実行モード（planExecutionMode、設定されていれば）も一緒に保存する。
// 条件付きスプレッド `...(cond ? {...} : {})` は、条件が偽ならプロパティ自体を付けない TypeScript の定番の書き方。
export async function recordDaemonSessionApprovalModeFromConfig(
  config: Config,
): Promise<void> {
  if (!config.getChatRecordingService?.()?.recordSessionApprovalMode) return;
  const mode = config.getApprovalMode();
  await recordDaemonSessionApprovalMode(config, {
    mode,
    ...(mode === ApprovalMode.PLAN
      ? {
          prePlanMode: config.getPrePlanMode?.() ?? ApprovalMode.DEFAULT,
          ...(config.getPlanExecutionMode?.()
            ? { planExecutionMode: config.getPlanExecutionMode() }
            : {}),
        }
      : {}),
  });
}

function warnRestoreFailure(
  config: Config,
  payload: SessionApprovalModeRecordPayload,
  error: unknown,
): void {
  debugLogger.warn(
    `[session_approval_mode] session=${config.getSessionId()} action=restore_failed mode=${payload.mode} error=${JSON.stringify(
      error instanceof Error ? error.message : String(error),
    )}`,
  );
}

// 【補足】記録から承認モードを復元する。bare モード・セーフモードのとき、または記録が無いときは何もしない。
// - plan 以外: そのまま setApprovalMode() する。
// - plan の場合の手順:
//   1. 現在 plan なら一旦 DEFAULT に戻す（plan から抜ける）。
//   2. 記録された prePlanMode（無ければ DEFAULT）に設定する。
//   3. plan に入る。Config は plan に入った時点のモードを prePlanMode として覚えるので、
//      2 で設定したモードが「plan 前のモード」として正しく復元される。
//      planExecutionMode が記録されていれば setPlanMode(true, 実行モード) で一緒に復元する。
//   4. 3 が失敗したら（例: 信頼されていないフォルダーで特権的な実行モードは不可）、実行モード無しで plan にだけ入り直す。
// 各段階の失敗は warnRestoreFailure() で警告するだけで、例外は外に投げない。
// fromSessionRestore: true は「復元による変更」であることを Config に伝え、手動で plan を抜けた扱いの通知などを抑える。
export function applyRestoredSessionApprovalMode(
  config: Config,
  projection: SessionRestoreProjection | undefined,
): void {
  const recorded = projection?.runtime.recording.sessionApprovalMode;
  if (!recorded || config.getBareMode() || config.isSafeMode()) return;

  if (recorded.mode !== ApprovalMode.PLAN) {
    try {
      config.setApprovalMode(recorded.mode, { fromSessionRestore: true });
    } catch (error) {
      warnRestoreFailure(config, recorded, error);
    }
    return;
  }

  try {
    if (config.getApprovalMode() === ApprovalMode.PLAN) {
      config.setApprovalMode(ApprovalMode.DEFAULT, {
        fromSessionRestore: true,
      });
    }
  } catch (error) {
    warnRestoreFailure(config, recorded, error);
    return;
  }

  const prePlanMode = recorded.prePlanMode ?? ApprovalMode.DEFAULT;
  try {
    config.setApprovalMode(prePlanMode, { fromSessionRestore: true });
  } catch (error) {
    warnRestoreFailure(config, recorded, error);
  }

  try {
    if (recorded.planExecutionMode) {
      config.setPlanMode(true, recorded.planExecutionMode);
    } else {
      config.setApprovalMode(ApprovalMode.PLAN);
    }
  } catch (error) {
    warnRestoreFailure(config, recorded, error);
    try {
      config.setApprovalMode(ApprovalMode.PLAN);
    } catch (fallbackError) {
      warnRestoreFailure(config, recorded, fallbackError);
    }
  }
}
