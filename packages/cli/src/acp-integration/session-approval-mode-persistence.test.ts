/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: session-approval-mode-persistence.ts の単体テスト。
// 承認モード（ApprovalMode: DEFAULT / AUTO_EDIT / YOLO / PLAN など、ツール実行の
// 確認をどこまで省くかを決めるモード）をセッション記録（JSONL）へ保存する処理と、
// セッション再開（cold restore）時に記録から復元する処理を検証する。
// - recordDaemonSessionApprovalModeFromConfig(): session/Session.ts のモード変更時
//   （setSessionMode など）から呼ばれ、現在のモードを ChatRecordingService に記録する。
// - applyRestoredSessionApprovalMode(): acpAgent.ts のセッション読み込み（load/resume）
//   から呼ばれ、記録済みモードを Config に戻す。
// 重点はセキュリティ: 現在信頼されていないフォルダ（untrusted folder）や
// bareMode/safeMode 起動では、過去に記録された特権モード（YOLO 等）を復元しないこと。
import { describe, expect, it, vi } from 'vitest';
import {
  ApprovalMode,
  Config,
  type ConfigParameters,
  type SessionRestoreProjection,
} from '@qwen-code/qwen-code-core';
import {
  applyRestoredSessionApprovalMode,
  recordDaemonSessionApprovalModeFromConfig,
} from './session-approval-mode-persistence.js';

// 【補足】セッション記録ファイルを読み込んだ結果（SessionRestoreProjection）の最小限の
// フェイクを作るヘルパー。runtime.recording.sessionApprovalMode に保存済みの承認モードを入れる。
// prePlanMode（PLAN に入る直前のモード）と planExecutionMode（プラン承認後に使う実行モード）は
// 指定されたときだけ条件付きスプレッド `...(cond ? {...} : {})` でプロパティを追加する
// （Java ではビルダーの if 分岐に相当。undefined のキーそのものを作らないための書き方）。
function recordingProjection(
  mode: ApprovalMode,
  prePlanMode?: ApprovalMode,
  planExecutionMode?: ApprovalMode,
): SessionRestoreProjection {
  return {
    sessionId: 'session-1',
    filePath: '/tmp/session.jsonl',
    startTime: '2026-01-01T00:00:00.000Z',
    lastUpdated: '2026-01-01T00:00:00.000Z',
    runtime: {
      apiHistory: [],
      uiTelemetryEvents: [],
      recording: {
        lastCompletedUuid: 'leaf',
        turnParentUuids: [null],
        sessionApprovalMode: {
          mode,
          ...(prePlanMode ? { prePlanMode } : {}),
          ...(planExecutionMode ? { planExecutionMode } : {}),
        },
      },
      goalRecords: [],
      initialTurn: 0,
      backgroundNotificationTaskIds: [],
    },
  };
}

// 【補足】実物の Config を作るヘルパー（モックではなく本物の状態遷移ロジックを使うため）。
// `Partial<ConfigParameters>` は全プロパティを省略可能にした型で、bareMode などを上書きできる。
function createConfig(overrides: Partial<ConfigParameters> = {}): Config {
  return new Config({
    targetDir: '.',
    cwd: '.',
    debugMode: false,
    model: 'test-model',
    chatRecording: false,
    approvalMode: ApprovalMode.DEFAULT,
    ...overrides,
  });
}

describe('session-approval-mode-persistence', () => {
  // 【補足】YOLO → PLAN と遷移した状態を記録すると、mode=PLAN と一緒に直前のモード
  // prePlanMode=YOLO も保存されることを検証する。これが無いと再開後にプランを終了したとき
  // 元のモードへ戻れない。getChatRecordingService はモックに差し替え、記録内容だけを確認する。
  it('records the current Plan state with its predecessor', async () => {
    const config = createConfig();
    vi.spyOn(config, 'isTrustedFolder').mockReturnValue(true);
    config.setApprovalMode(ApprovalMode.YOLO);
    config.setApprovalMode(ApprovalMode.PLAN);
    const recordSessionApprovalMode = vi.fn().mockResolvedValue(true);
    vi.spyOn(config, 'getChatRecordingService').mockReturnValue({
      recordSessionApprovalMode,
    } as never);

    await recordDaemonSessionApprovalModeFromConfig(config);

    expect(recordSessionApprovalMode).toHaveBeenCalledWith({
      mode: ApprovalMode.PLAN,
      prePlanMode: ApprovalMode.YOLO,
    });
  });

  // 【補足】現在信頼済み（isTrustedFolder=true）のワークスペースなら、特権モード YOLO を
  // そのまま復元できることを検証する（信頼判定は「記録時」ではなく「復元時点」の状態で行う）。
  it('restores a privileged mode in a currently trusted workspace', () => {
    const config = createConfig();
    vi.spyOn(config, 'isTrustedFolder').mockReturnValue(true);

    applyRestoredSessionApprovalMode(
      config,
      recordingProjection(ApprovalMode.YOLO),
    );

    expect(config.getApprovalMode()).toBe(ApprovalMode.YOLO);
  });

  // 【補足】PLAN を復元する際、保存済みの prePlanMode（YOLO）も復元され、さらに承認済み
  // プラン終了（fromApprovedPlanExit）で実際に YOLO へ戻れることまで検証する。
  // 実装は「一度 prePlanMode に設定 → PLAN へ遷移」という順で、Config 側に prePlanMode を記憶させている。
  it('restores Plan with the saved predecessor', () => {
    const config = createConfig();
    vi.spyOn(config, 'isTrustedFolder').mockReturnValue(true);

    applyRestoredSessionApprovalMode(
      config,
      recordingProjection(ApprovalMode.PLAN, ApprovalMode.YOLO),
    );

    expect(config.getApprovalMode()).toBe(ApprovalMode.PLAN);
    expect(config.getPrePlanMode()).toBe(ApprovalMode.YOLO);
    config.setApprovalMode(config.getPrePlanMode(), {
      fromApprovedPlanExit: true,
    });
    expect(config.getApprovalMode()).toBe(ApprovalMode.YOLO);
  });

  // 【補足】planExecutionMode（プラン承認後の実行モード、ここでは AUTO_EDIT）が記録されている場合、
  // config.setPlanMode(true, executionMode) 経由で復元され、prePlanMode も失われないことを検証する。
  it('restores a changed Plan execution mode without losing its predecessor', () => {
    const config = createConfig();
    vi.spyOn(config, 'isTrustedFolder').mockReturnValue(true);
    applyRestoredSessionApprovalMode(
      config,
      recordingProjection(
        ApprovalMode.PLAN,
        ApprovalMode.YOLO,
        ApprovalMode.AUTO_EDIT,
      ),
    );

    expect(config.getApprovalMode()).toBe(ApprovalMode.PLAN);
    expect(config.getPrePlanMode()).toBe(ApprovalMode.YOLO);
    expect(config.getPlanExecutionMode()).toBe(ApprovalMode.AUTO_EDIT);
  });

  // 【補足】未信頼フォルダでは planExecutionMode=YOLO の設定（setPlanMode）が TrustGateError で
  // 失敗する。その場合でも実装のフォールバックで安全な PLAN だけは復元され、特権の実行モードは
  // 捨てられる（undefined）ことを検証する。PLAN 自体は読み取り中心で危険が小さいため維持してよい。
  it('drops an untrusted Plan execution privilege while retaining safe Plan', () => {
    const config = createConfig();
    vi.spyOn(config, 'isTrustedFolder').mockReturnValue(false);
    applyRestoredSessionApprovalMode(
      config,
      recordingProjection(
        ApprovalMode.PLAN,
        ApprovalMode.DEFAULT,
        ApprovalMode.YOLO,
      ),
    );

    expect(config.getApprovalMode()).toBe(ApprovalMode.PLAN);
    expect(config.getPrePlanMode()).toBe(ApprovalMode.DEFAULT);
    expect(config.getPlanExecutionMode()).toBeUndefined();
  });

  // 【補足】起動時に PLAN だった Config を、記録に従って DEFAULT へ戻すケース。
  // 通常の PLAN → 非 PLAN 遷移は「手動でプランを抜けた」旨のシステム通知をモデル向けにキューするが、
  // 復元（fromSessionRestore: true）ではそれを出さず、プランを承認済み扱いにもしないことを検証する。
  // 誤って通知や承認が付くと、モデルが「ユーザーがプランを中断/承認した」と誤解してしまう。
  it('does not queue a manual Plan-exit notice while restoring', () => {
    const config = createConfig({
      approvalMode: ApprovalMode.PLAN,
      sessionWorkflowEnabled: true,
    });
    vi.spyOn(config, 'isTrustedFolder').mockReturnValue(true);
    config.setSessionWorkflowPlanRevision({
      planId: 'plan-1',
      sourceCallId: 'call-1',
      todoIds: ['todo-1'],
    });

    applyRestoredSessionApprovalMode(
      config,
      recordingProjection(ApprovalMode.DEFAULT),
    );

    expect(config.getApprovalMode()).toBe(ApprovalMode.DEFAULT);
    expect(config.consumePendingManualPlanExitNotice()).toBe(false);
    expect(config.getSessionWorkflowPlanRevision()?.approved).toBeUndefined();
  });

  // 【補足】未信頼フォルダで YOLO を復元しようとすると setApprovalMode が例外を投げるが、
  // 実装はそれを握りつぶしてログだけ出し、起動時のモード（DEFAULT）を保つことを検証する。
  it('keeps the startup mode when trust rejects a saved privilege', () => {
    const config = createConfig();
    vi.spyOn(config, 'isTrustedFolder').mockReturnValue(false);

    applyRestoredSessionApprovalMode(
      config,
      recordingProjection(ApprovalMode.YOLO),
    );

    expect(config.getApprovalMode()).toBe(ApprovalMode.DEFAULT);
  });

  // 【補足】未信頼フォルダで「PLAN（直前は YOLO）」を復元するケース。prePlanMode=YOLO への
  // 設定は失敗するので、PLAN の直前モードは安全な DEFAULT になる。こうしないと、プラン終了時に
  // 未信頼フォルダで YOLO に戻ってしまう抜け道ができる。
  it('restores Plan with a safe predecessor when trust rejects the saved one', () => {
    const config = createConfig();
    vi.spyOn(config, 'isTrustedFolder').mockReturnValue(false);

    applyRestoredSessionApprovalMode(
      config,
      recordingProjection(ApprovalMode.PLAN, ApprovalMode.YOLO),
    );

    expect(config.getApprovalMode()).toBe(ApprovalMode.PLAN);
    expect(config.getPrePlanMode()).toBe(ApprovalMode.DEFAULT);
  });

  // 【補足】it.each はパラメータ化テスト（JUnit の @ParameterizedTest 相当）。
  // bareMode / safeMode で起動した場合は、信頼済みフォルダでも記録済みモードを一切復元しない
  // （実装冒頭の早期 return）ことを検証する。テスト名の $bareMode/$safeMode は各ケースの値で置換される。
  it.each([{ bareMode: true }, { safeMode: true }])(
    'does not restore historical privileges under $bareMode/$safeMode startup policy',
    (policy) => {
      const config = createConfig(policy);
      vi.spyOn(config, 'isTrustedFolder').mockReturnValue(true);

      applyRestoredSessionApprovalMode(
        config,
        recordingProjection(ApprovalMode.YOLO),
      );

      expect(config.getApprovalMode()).toBe(ApprovalMode.DEFAULT);
    },
  );

  // 【補足】setApprovalMode が常に例外を投げる手作りのフェイク Config を使い、
  // 承認モードの復元に失敗してもセッション再開（cold restore）全体は失敗させないこと
  // （例外を外に投げない）を検証する。`as unknown as Config` は必要なメソッドだけ持つ
  // オブジェクトを Config 型として扱うための二段キャスト（TypeScript の構造的型付けの抜け道）。
  it('does not fail cold restore when applying the recorded state throws', () => {
    const config = {
      getBareMode: vi.fn().mockReturnValue(false),
      isSafeMode: vi.fn().mockReturnValue(false),
      getSessionId: vi.fn().mockReturnValue('session-1'),
      getApprovalMode: vi.fn().mockReturnValue(ApprovalMode.PLAN),
      setApprovalMode: vi.fn(() => {
        throw new Error('transition failed');
      }),
    } as unknown as Config;

    expect(() =>
      applyRestoredSessionApprovalMode(
        config,
        recordingProjection(ApprovalMode.PLAN, ApprovalMode.DEFAULT),
      ),
    ).not.toThrow();
  });
});
