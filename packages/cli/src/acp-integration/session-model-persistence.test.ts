/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: session-model-persistence.ts の単体テスト。
// セッションで使っていたモデル（modelId + 認証方式 authType + 接続先 baseUrl の「ルート」）を
// セッション記録（JSONL の session_model レコード）へ保存し、セッション再開時に Config へ戻す処理を検証する。
// - recordDaemonSessionModel / recordDaemonSessionModelFromConfig: session/Session.ts や
//   ui/commands/modelCommand.ts からモデル切り替え時に呼ばれ、ChatRecordingService に記録する。
// - applyRestoredSessionModel: 記録済みモデルを config.switchModel() で復元する（不要なら切り替えない）。
// - restoreSessionModelThenAuthenticate: acpAgent.ts のセッション読み込みから呼ばれ、モデル復元後に
//   認証を行い、復元したモデルのせいで認証に失敗したら設定（settings）側のモデルへ戻して再認証する。
// 用語: 「runtime snapshot」= 実行時に追加されたモデル定義（設定ファイルのレジストリ外）。
// その ID は `$runtime|<authType>|<modelId>` 形式。「implicit registry route」= baseUrl を明示しない
// 既定の接続先、「explicit route」= baseUrl を明示したレジストリ上の接続先。
// テストはすべて必要なメソッドだけを持つフェイク Config（`as unknown as Config`）で行う。
import { describe, expect, it, vi } from 'vitest';
import { AuthType } from '@qwen-code/qwen-code-core';
import type {
  Config,
  SessionRestoreProjection,
} from '@qwen-code/qwen-code-core';
import {
  applyRestoredSessionModel,
  recordDaemonSessionModel,
  recordDaemonSessionModelFromConfig,
  restoreSessionModelThenAuthenticate,
} from './session-model-persistence.js';

// 【補足】セッション記録の読み込み結果（SessionRestoreProjection）のフェイクを作るヘルパー。
// 引数 recording に sessionModel（保存済みモデル）や lastAssistantModel（旧形式の
// フォールバック: 最後にアシスタントが応答したモデル名）を入れて各テストの状況を作る。
// 引数の型 `SessionRestoreProjection['runtime']['recording']` はインデックスアクセス型で、
// 既存型の一部のプロパティ型を取り出す TypeScript 特有の書き方。
function recordingProjection(
  recording: SessionRestoreProjection['runtime']['recording'],
): SessionRestoreProjection {
  return {
    sessionId: 'session-1',
    filePath: '/tmp/session.jsonl',
    startTime: '2026-01-01T00:00:00.000Z',
    lastUpdated: '2026-01-01T00:00:00.000Z',
    runtime: {
      apiHistory: [],
      uiTelemetryEvents: [],
      recording,
      goalRecords: [],
      initialTurn: 0,
      backgroundNotificationTaskIds: [],
    },
  };
}

// 【補足】getResolvedModelConfig のモックを作る。指定 baseUrl のときだけ「レジストリに設定済みの
// ルート」として解決結果を返し、それ以外は undefined（未設定ルート）を返す。
// 実装 registryHonoredBaseUrl() はこれを使い、記録された baseUrl が本当に設定済みかを確認する。
function resolvedWhen(baseUrl: string) {
  return vi.fn((_auth: string, _model: string, url?: string) =>
    url === baseUrl ? { id: _model } : undefined,
  );
}

describe('session-model-persistence', () => {
  // 【補足】recordDaemonSessionModel が受け取ったペイロードをそのまま
  // ChatRecordingService.recordSessionModel に渡すことを検証する。
  it('records through ChatRecordingService', async () => {
    const recordSessionModel = vi.fn().mockResolvedValue(true);
    const config = {
      getChatRecordingService: vi.fn().mockReturnValue({ recordSessionModel }),
    } as unknown as Config;

    await recordDaemonSessionModel(config, {
      modelId: 'qwen3-coder-plus',
      authType: AuthType.USE_OPENAI,
    });

    expect(recordSessionModel).toHaveBeenCalledWith({
      modelId: 'qwen3-coder-plus',
      authType: AuthType.USE_OPENAI,
    });
  });

  // 【補足】記録（ディスク書き込み）が失敗しても例外を外へ投げず resolve することを検証する。
  // モデル切り替え自体は成功しているので、記録失敗でユーザー操作を失敗させないための設計。
  it('does not throw when recording fails', async () => {
    const config = {
      getChatRecordingService: vi.fn().mockReturnValue({
        recordSessionModel: vi.fn().mockRejectedValue(new Error('disk full')),
      }),
    } as unknown as Config;

    await expect(
      recordDaemonSessionModel(config, {
        modelId: 'qwen3-coder-plus',
        authType: AuthType.USE_OPENAI,
      }),
    ).resolves.toBeUndefined();
  });

  // 【補足】Config の現在のモデル・認証方式・レジストリの baseUrl を読み取って記録することを検証する。
  it('captures the current config model for a new daemon session', async () => {
    const recordSessionModel = vi.fn().mockResolvedValue(true);
    const config = {
      getModel: vi.fn().mockReturnValue('qwen3-coder-plus'),
      getAuthType: vi.fn().mockReturnValue(AuthType.USE_OPENAI),
      getActiveRuntimeModelSnapshot: vi.fn().mockReturnValue(undefined),
      getCurrentModelRegistryBaseUrl: vi
        .fn()
        .mockReturnValue('https://example.test/v1'),
      getContentGeneratorConfig: vi.fn().mockReturnValue({
        baseUrl: 'https://example.test/v1',
      }),
      getChatRecordingService: vi.fn().mockReturnValue({ recordSessionModel }),
    } as unknown as Config;

    await recordDaemonSessionModelFromConfig(config);

    expect(recordSessionModel).toHaveBeenCalledWith({
      modelId: 'qwen3-coder-plus',
      authType: AuthType.USE_OPENAI,
      baseUrl: 'https://example.test/v1',
    });
  });

  // 【補足】同じモデル ID で Chat Completions 用ルート（USE_OPENAI）と Responses API 用ルート
  // （USE_OPENAI_RESPONSES）が両方ある場合、記録した authType（Responses）が復元時にも優先されることを
  // 記録 → 復元の往復で検証する。復元側 Config は USE_OPENAI なので、記録値を無視すると別 API に繋がってしまう。
  it('records and restores the effective Responses API despite a same-id Chat route', async () => {
    const recordSessionModel = vi.fn().mockResolvedValue(true);
    const baseUrl = 'https://example.test/v1';
    const config = {
      getModel: () => 'gpt-model',
      getAuthType: () => AuthType.USE_OPENAI_RESPONSES,
      getCurrentModelRegistryBaseUrl: () => baseUrl,
      getChatRecordingService: () => ({ recordSessionModel }),
    } as unknown as Config;
    await recordDaemonSessionModelFromConfig(config);
    expect(recordSessionModel).toHaveBeenCalledWith({
      modelId: 'gpt-model',
      authType: AuthType.USE_OPENAI_RESPONSES,
      baseUrl,
    });

    const switchModel = vi.fn().mockResolvedValue(undefined);
    const restoreConfig = {
      getModel: () => 'gpt-model',
      getAuthType: () => AuthType.USE_OPENAI,
      getCurrentModelRegistryBaseUrl: () => baseUrl,
      getResolvedModelConfig: resolvedWhen(baseUrl),
      switchModel,
    } as unknown as Config;
    await applyRestoredSessionModel(
      restoreConfig,
      recordingProjection({
        lastCompletedUuid: 'leaf',
        turnParentUuids: [null],
        sessionModel: recordSessionModel.mock.calls[0][0],
      }),
    );
    expect(switchModel).toHaveBeenCalledWith(
      AuthType.USE_OPENAI_RESPONSES,
      'gpt-model',
      { baseUrl },
    );
  });

  // 【補足】記録された Responses ルートが既に設定から消えている（switchModel が失敗）場合でも、
  // Chat ルートで勝手に再試行しない（switchModel は 1 回だけ）ことを検証する。
  // 未設定ルートの baseUrl は registryHonoredBaseUrl で捨てられるため第 3 引数は undefined になる。
  it('does not retry a removed recorded Responses route as Chat', async () => {
    const switchModel = vi
      .fn()
      .mockRejectedValue(new Error('Model route unavailable'));
    const config = {
      getModel: () => 'gpt-model',
      getAuthType: () => AuthType.USE_OPENAI,
      getResolvedModelConfig: () => undefined,
      switchModel,
    } as unknown as Config;
    await applyRestoredSessionModel(
      config,
      recordingProjection({
        lastCompletedUuid: 'leaf',
        turnParentUuids: [null],
        sessionModel: {
          modelId: 'gpt-model',
          authType: AuthType.USE_OPENAI_RESPONSES,
          baseUrl: 'https://example.test/v1',
        },
      }),
    );
    expect(switchModel).toHaveBeenCalledOnce();
    expect(switchModel).toHaveBeenCalledWith(
      AuthType.USE_OPENAI_RESPONSES,
      'gpt-model',
      undefined,
    );
  });

  // 【補足】レジストリ baseUrl が null（implicit registry の番兵値）なら、ContentGenerator 側で解決済みの
  // 既定エンドポイント URL を記録せず、baseUrl を省略することを検証する。解決済み URL を記録すると、
  // 復元時に同じ ID の明示ルートを誤って選ぶおそれがある（実装側コメント参照）。
  it('omits baseUrl for an implicit registry route', async () => {
    const recordSessionModel = vi.fn().mockResolvedValue(true);
    const config = {
      getModel: vi.fn().mockReturnValue('qwen3-coder-plus'),
      getAuthType: vi.fn().mockReturnValue(AuthType.USE_OPENAI),
      getActiveRuntimeModelSnapshot: vi.fn().mockReturnValue(undefined),
      getCurrentModelRegistryBaseUrl: vi.fn().mockReturnValue(null),
      getContentGeneratorConfig: vi.fn().mockReturnValue({
        baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
      }),
      getChatRecordingService: vi.fn().mockReturnValue({ recordSessionModel }),
    } as unknown as Config;

    await recordDaemonSessionModelFromConfig(config);

    expect(recordSessionModel).toHaveBeenCalledWith({
      modelId: 'qwen3-coder-plus',
      authType: AuthType.USE_OPENAI,
    });
  });

  // 【補足】現在のモデル（settings-default）と記録が異なるので、記録どおりの
  // モデル・認証方式・（レジストリで解決できる）baseUrl で switchModel が呼ばれることを検証する。
  it('restores a recorded session model before matching no-ops', async () => {
    const switchModel = vi.fn().mockResolvedValue(undefined);
    const config = {
      getModel: vi.fn().mockReturnValue('settings-default'),
      getAuthType: vi.fn().mockReturnValue(AuthType.USE_OPENAI),
      getContentGeneratorConfig: vi.fn().mockReturnValue({}),
      getResolvedModelConfig: resolvedWhen('https://example.test/v1'),
      switchModel,
    } as unknown as Config;

    await applyRestoredSessionModel(
      config,
      recordingProjection({
        lastCompletedUuid: 'leaf',
        turnParentUuids: [null],
        sessionModel: {
          modelId: 'qwen3-coder-plus',
          authType: AuthType.USE_OPENAI,
          baseUrl: 'https://example.test/v1',
        },
      }),
    );

    expect(switchModel).toHaveBeenCalledWith(
      AuthType.USE_OPENAI,
      'qwen3-coder-plus',
      { baseUrl: 'https://example.test/v1' },
    );
  });

  // 【補足】session_model レコードが無い古い記録では、lastAssistantModel（最後の応答モデル）へ
  // フォールバックし、認証方式は現在の Config のものを使うことを検証する。
  it('falls back to the last assistant model when no session_model exists', async () => {
    const switchModel = vi.fn().mockResolvedValue(undefined);
    const config = {
      getModel: vi.fn().mockReturnValue('settings-default'),
      getAuthType: vi.fn().mockReturnValue(AuthType.USE_OPENAI),
      getContentGeneratorConfig: vi.fn().mockReturnValue({}),
      switchModel,
    } as unknown as Config;

    await applyRestoredSessionModel(
      config,
      recordingProjection({
        lastCompletedUuid: 'leaf',
        turnParentUuids: [null],
        lastAssistantModel: 'old-turn-model',
      }),
    );

    expect(switchModel).toHaveBeenCalledWith(
      AuthType.USE_OPENAI,
      'old-turn-model',
      undefined,
    );
  });

  // 【補足】起動直後で Config.getAuthType() がまだ undefined のときは、
  // ModelsConfig.getCurrentAuthType() を認証方式として使う（実装の liveAuthType()）ことを検証する。
  it('uses modelsConfig auth for last-assistant fallback before content-generator auth exists', async () => {
    const switchModel = vi.fn().mockResolvedValue(undefined);
    const config = {
      getModel: vi.fn().mockReturnValue('settings-default'),
      getAuthType: vi.fn().mockReturnValue(undefined),
      getModelsConfig: vi.fn().mockReturnValue({
        getCurrentAuthType: vi.fn().mockReturnValue(AuthType.USE_OPENAI),
      }),
      getContentGeneratorConfig: vi.fn().mockReturnValue(undefined),
      switchModel,
    } as unknown as Config;

    await applyRestoredSessionModel(
      config,
      recordingProjection({
        lastCompletedUuid: 'leaf',
        turnParentUuids: [null],
        lastAssistantModel: 'legacy-turn-model',
      }),
    );

    expect(switchModel).toHaveBeenCalledWith(
      AuthType.USE_OPENAI,
      'legacy-turn-model',
      undefined,
    );
  });

  // 【補足】session_model と lastAssistantModel の両方がある場合は session_model を優先することを検証する。
  it('prefers the session_model record over lastAssistantModel', async () => {
    const switchModel = vi.fn().mockResolvedValue(undefined);
    const config = {
      getModel: vi.fn().mockReturnValue('settings-default'),
      getAuthType: vi.fn().mockReturnValue(AuthType.USE_OPENAI),
      getContentGeneratorConfig: vi.fn().mockReturnValue({}),
      switchModel,
    } as unknown as Config;

    await applyRestoredSessionModel(
      config,
      recordingProjection({
        lastCompletedUuid: 'leaf',
        turnParentUuids: [null],
        sessionModel: {
          modelId: 'qwen3-coder-plus',
          authType: AuthType.USE_OPENAI,
        },
        lastAssistantModel: 'older-model',
      }),
    );

    expect(switchModel).toHaveBeenCalledWith(
      AuthType.USE_OPENAI,
      'qwen3-coder-plus',
      undefined,
    );
  });

  // 【補足】モデル ID・認証方式・baseUrl がすべて現在の Config と一致すれば switchModel を呼ばない
  // （不要な再初期化を避ける no-op）ことを検証する。
  it('does not switch when the live config already matches', async () => {
    const switchModel = vi.fn().mockResolvedValue(undefined);
    const config = {
      getModel: vi.fn().mockReturnValue('qwen3-coder-plus'),
      getAuthType: vi.fn().mockReturnValue(AuthType.USE_OPENAI),
      getCurrentModelRegistryBaseUrl: vi
        .fn()
        .mockReturnValue('https://example.test/v1'),
      getContentGeneratorConfig: vi.fn().mockReturnValue({
        baseUrl: 'https://example.test/v1',
      }),
      getResolvedModelConfig: resolvedWhen('https://example.test/v1'),
      switchModel,
    } as unknown as Config;

    await applyRestoredSessionModel(
      config,
      recordingProjection({
        lastCompletedUuid: 'leaf',
        turnParentUuids: [null],
        sessionModel: {
          modelId: 'qwen3-coder-plus',
          authType: AuthType.USE_OPENAI,
          baseUrl: 'https://example.test/v1',
        },
      }),
    );

    expect(switchModel).not.toHaveBeenCalled();
  });

  // 【補足】記録が implicit ルート（baseUrl なし）で、現在のレジストリ baseUrl も未設定なら
  // 一致とみなして切り替えないことを検証する。
  it('does not switch an implicit registry record when the live registry baseUrl is unset', async () => {
    const switchModel = vi.fn().mockResolvedValue(undefined);
    const config = {
      getModel: vi.fn().mockReturnValue('qwen3-coder-plus'),
      getAuthType: vi.fn().mockReturnValue(AuthType.USE_OPENAI),
      getActiveRuntimeModelSnapshot: vi.fn().mockReturnValue(undefined),
      getCurrentModelRegistryBaseUrl: vi.fn().mockReturnValue(undefined),
      getContentGeneratorConfig: vi.fn().mockReturnValue({}),
      switchModel,
    } as unknown as Config;

    await applyRestoredSessionModel(
      config,
      recordingProjection({
        lastCompletedUuid: 'leaf',
        turnParentUuids: [null],
        sessionModel: {
          modelId: 'qwen3-coder-plus',
          authType: AuthType.USE_OPENAI,
        },
      }),
    );

    expect(switchModel).not.toHaveBeenCalled();
  });

  // 【補足】ID・認証方式は同じでも、現在 Config が同 ID の runtime snapshot を使っていて、記録は
  // レジストリ上の implicit ルート（isRuntime なし）の場合は no-op にせず、レジストリ版へ切り替えることを検証する。
  it('leaves a same-id runtime snapshot when restoring an implicit registry route', async () => {
    const switchModel = vi.fn().mockResolvedValue(undefined);
    const config = {
      getModel: vi.fn().mockReturnValue('qwen3-coder-plus'),
      getAuthType: vi.fn().mockReturnValue(AuthType.USE_OPENAI),
      getActiveRuntimeModelSnapshot: vi.fn().mockReturnValue({
        authType: AuthType.USE_OPENAI,
        modelId: 'qwen3-coder-plus',
      }),
      getCurrentModelRegistryBaseUrl: vi.fn().mockReturnValue(undefined),
      getContentGeneratorConfig: vi.fn().mockReturnValue({}),
      switchModel,
    } as unknown as Config;

    await applyRestoredSessionModel(
      config,
      recordingProjection({
        lastCompletedUuid: 'leaf',
        turnParentUuids: [null],
        sessionModel: {
          modelId: 'qwen3-coder-plus',
          authType: AuthType.USE_OPENAI,
        },
      }),
    );

    expect(switchModel).toHaveBeenCalledWith(
      AuthType.USE_OPENAI,
      'qwen3-coder-plus',
      undefined,
    );
  });

  // 【補足】lastAssistantModel へのフォールバック時は（session_model 記録が無いので）
  // runtime snapshot の有無を問わず、ID が一致していれば切り替えないことを検証する。
  it('does not switch last-assistant fallback when the live model already matches', async () => {
    const switchModel = vi.fn().mockResolvedValue(undefined);
    const config = {
      getModel: vi.fn().mockReturnValue('qwen3-coder-plus'),
      getAuthType: vi.fn().mockReturnValue(AuthType.USE_OPENAI),
      getActiveRuntimeModelSnapshot: vi.fn().mockReturnValue({
        authType: AuthType.USE_OPENAI,
        modelId: 'qwen3-coder-plus',
      }),
      getCurrentModelRegistryBaseUrl: vi.fn().mockReturnValue(undefined),
      getContentGeneratorConfig: vi.fn().mockReturnValue({}),
      switchModel,
    } as unknown as Config;

    await applyRestoredSessionModel(
      config,
      recordingProjection({
        lastCompletedUuid: 'leaf',
        turnParentUuids: [null],
        lastAssistantModel: 'qwen3-coder-plus',
      }),
    );

    expect(switchModel).not.toHaveBeenCalled();
  });

  // 【補足】記録された runtime モデルが既に存在せず switchModel が失敗しても、
  // applyRestoredSessionModel は例外を投げず（ログのみ）セッション再開を続けられることを検証する。
  // 現在 snapshot が無いので `$runtime|...` 形式ではなく素の ID で切り替えを試みる。
  it('does not fail restore when switchModel rejects', async () => {
    const switchModel = vi.fn().mockRejectedValue(new Error('unknown model'));
    const config = {
      getModel: vi.fn().mockReturnValue('settings-default'),
      getAuthType: vi.fn().mockReturnValue(AuthType.USE_OPENAI),
      getContentGeneratorConfig: vi.fn().mockReturnValue({}),
      switchModel,
    } as unknown as Config;

    await expect(
      applyRestoredSessionModel(
        config,
        recordingProjection({
          lastCompletedUuid: 'leaf',
          turnParentUuids: [null],
          sessionModel: {
            modelId: 'gone-runtime',
            authType: AuthType.USE_OPENAI,
            isRuntime: true,
          },
        }),
      ),
    ).resolves.toBeUndefined();

    expect(switchModel).toHaveBeenCalledWith(
      AuthType.USE_OPENAI,
      'gone-runtime',
      undefined,
    );
  });

  // 【補足】isRuntime の記録で、同じ runtime snapshot がまだ存在すれば
  // `$runtime|<authType>|<modelId>` 形式の ID で切り替えることを検証する。
  it('uses a live runtime snapshot id when that snapshot is still present', async () => {
    const switchModel = vi.fn().mockResolvedValue(undefined);
    const config = {
      getModel: vi.fn().mockReturnValue('settings-default'),
      getAuthType: vi.fn().mockReturnValue(AuthType.USE_OPENAI),
      getActiveRuntimeModelSnapshot: vi.fn().mockReturnValue({
        authType: AuthType.USE_OPENAI,
        modelId: 'custom-runtime',
      }),
      getCurrentModelRegistryBaseUrl: vi.fn().mockReturnValue(undefined),
      getContentGeneratorConfig: vi.fn().mockReturnValue({}),
      switchModel,
    } as unknown as Config;

    await applyRestoredSessionModel(
      config,
      recordingProjection({
        lastCompletedUuid: 'leaf',
        turnParentUuids: [null],
        sessionModel: {
          modelId: 'custom-runtime',
          authType: AuthType.USE_OPENAI,
          isRuntime: true,
        },
      }),
    );

    expect(switchModel).toHaveBeenCalledWith(
      AuthType.USE_OPENAI,
      `$runtime|${AuthType.USE_OPENAI}|custom-runtime`,
      undefined,
    );
  });

  // 【補足】他の認証方式から Qwen OAuth へ戻す場合は requireCachedCredentials: true を付けることを検証する。
  // 【推測】セッション再開の途中でブラウザによる対話的 OAuth ログインを始めないよう、キャッシュ済み
  // 認証情報がある場合に限って切り替えるための指定。
  it('requires cached credentials when restoring Qwen OAuth from another auth', async () => {
    const switchModel = vi.fn().mockResolvedValue(undefined);
    const config = {
      getModel: vi.fn().mockReturnValue('settings-default'),
      getAuthType: vi.fn().mockReturnValue(AuthType.USE_OPENAI),
      getCurrentModelRegistryBaseUrl: vi.fn().mockReturnValue(undefined),
      getContentGeneratorConfig: vi.fn().mockReturnValue({}),
      switchModel,
    } as unknown as Config;

    await applyRestoredSessionModel(
      config,
      recordingProjection({
        lastCompletedUuid: 'leaf',
        turnParentUuids: [null],
        sessionModel: {
          modelId: 'coder-model',
          authType: AuthType.QWEN_OAUTH,
        },
      }),
    );

    expect(switchModel).toHaveBeenCalledWith(
      AuthType.QWEN_OAUTH,
      'coder-model',
      { requireCachedCredentials: true },
    );
  });

  // 【補足】モデル ID が同じでも認証方式が異なれば別ルートなので切り替えることを検証する。
  it('switches when recorded authType differs even if the model id matches', async () => {
    const switchModel = vi.fn().mockResolvedValue(undefined);
    const config = {
      getModel: vi.fn().mockReturnValue('coder-model'),
      getAuthType: vi.fn().mockReturnValue(AuthType.USE_OPENAI),
      getCurrentModelRegistryBaseUrl: vi.fn().mockReturnValue(undefined),
      getContentGeneratorConfig: vi.fn().mockReturnValue({}),
      switchModel,
    } as unknown as Config;

    await applyRestoredSessionModel(
      config,
      recordingProjection({
        lastCompletedUuid: 'leaf',
        turnParentUuids: [null],
        sessionModel: {
          modelId: 'coder-model',
          authType: AuthType.QWEN_OAUTH,
        },
      }),
    );

    expect(switchModel).toHaveBeenCalledWith(
      AuthType.QWEN_OAUTH,
      'coder-model',
      { requireCachedCredentials: true },
    );
  });

  // 【補足】記録値の前後の空白・改行（' qwen3-coder-plus '、'openai\n'）を trim してから
  // 既知の AuthType かを判定し、切り替えることを検証する（手編集や古い形式の記録への耐性）。
  it('trims padded recorded authType before switching', async () => {
    const switchModel = vi.fn().mockResolvedValue(undefined);
    const config = {
      getModel: vi.fn().mockReturnValue('settings-default'),
      getAuthType: vi.fn().mockReturnValue(AuthType.USE_OPENAI),
      getCurrentModelRegistryBaseUrl: vi.fn().mockReturnValue(undefined),
      getContentGeneratorConfig: vi.fn().mockReturnValue({}),
      switchModel,
    } as unknown as Config;

    await applyRestoredSessionModel(
      config,
      recordingProjection({
        lastCompletedUuid: 'leaf',
        turnParentUuids: [null],
        sessionModel: {
          modelId: ' qwen3-coder-plus ',
          authType: `${AuthType.USE_OPENAI}\n`,
        },
      }),
    );

    expect(switchModel).toHaveBeenCalledWith(
      AuthType.USE_OPENAI,
      'qwen3-coder-plus',
      undefined,
    );
  });

  // 【補足】restoreSessionModelThenAuthenticate のロールバック動作:
  // 1. 記録された Qwen OAuth モデルへ切り替える（1 回目の switchModel）
  // 2. authenticate が失敗（'oauth expired'）
  // 3. 復元でモデルが変わっていたので、元の設定モデル（USE_OPENAI / settings-default）へ戻す（2 回目）
  // 4. 再度 authenticate して成功
  // switchModel のモックは currentAuth / currentModel 変数を書き換え、Config の状態変化を再現している。
  it('retries authentication on the settings model when restored auth fails', async () => {
    let currentAuth: string | undefined = AuthType.USE_OPENAI;
    let currentModel = 'settings-default';
    const switchModel = vi.fn(
      async (authType: string, modelId: string): Promise<void> => {
        currentAuth = authType;
        currentModel = modelId;
      },
    );
    const authenticate = vi
      .fn()
      .mockRejectedValueOnce(new Error('oauth expired'))
      .mockResolvedValueOnce(undefined);
    const config = {
      getModel: vi.fn(() => currentModel),
      getAuthType: vi.fn(() => currentAuth),
      getCurrentModelRegistryBaseUrl: vi.fn().mockReturnValue(undefined),
      getContentGeneratorConfig: vi.fn().mockReturnValue({}),
      switchModel,
    } as unknown as Config;

    await restoreSessionModelThenAuthenticate(
      config,
      recordingProjection({
        lastCompletedUuid: 'leaf',
        turnParentUuids: [null],
        sessionModel: {
          modelId: 'coder-model',
          authType: AuthType.QWEN_OAUTH,
        },
      }),
      authenticate,
    );

    expect(authenticate).toHaveBeenCalledTimes(2);
    expect(switchModel).toHaveBeenNthCalledWith(
      1,
      AuthType.QWEN_OAUTH,
      'coder-model',
      { requireCachedCredentials: true },
    );
    expect(switchModel).toHaveBeenNthCalledWith(
      2,
      AuthType.USE_OPENAI,
      'settings-default',
      undefined,
    );
  });

  // 【補足】元の設定がサブスクリプション（QWEN_SUBSCRIPTION）で、記録された API キー方式モデルの
  // 認証に失敗したケースのパラメータ化テスト。refreshSubscriptionModels で最新モデル一覧を取得し、
  // 元のモデルが一覧にあればそれを、無ければフォールバック 'qwen3.8-max' を選んで戻す。
  // - 両方とも一覧に無ければ、選択に失敗して RequestError.authRequired（code -32000、authMethods 付き）を
  //   投げることを検証する（メッセージに 'Run /model' を含む）。
  // - healthy=true（API 認証が成功する）なら、記録どおりのモデルのままでロールバックしない。
  it.each([
    {
      originalModel: 'legacy-api-model',
      models: ['qwen3.8-max'],
      healthy: false,
    },
    {
      originalModel: 'qwen3.8-plus',
      models: ['qwen3.8-plus', 'qwen3.8-max'],
      healthy: false,
    },
    {
      originalModel: 'legacy-api-model',
      models: ['qwen3.8-plus'],
      healthy: false,
    },
    { originalModel: 'legacy-api-model', models: [], healthy: true },
  ])(
    'restores subscription settings after API auth failure ($originalModel, $models, healthy=$healthy)',
    async ({ originalModel, models, healthy }) => {
      let currentAuth = AuthType.QWEN_SUBSCRIPTION;
      let currentModel = originalModel;
      const switchModel = vi.fn(async (authType: AuthType, modelId: string) => {
        if (
          authType === AuthType.QWEN_SUBSCRIPTION &&
          !models.includes(modelId)
        ) {
          throw new Error('Model not found');
        }
        currentAuth = authType;
        currentModel = modelId;
      });
      const refreshSubscriptionModels = vi.fn().mockResolvedValue({ models });
      const authenticate = vi.fn(async () => {
        if (!healthy && currentAuth === AuthType.USE_OPENAI) {
          throw new Error('Missing API key');
        }
      });
      const config = {
        getModel: () => currentModel,
        getAuthType: () => currentAuth,
        switchModel,
        refreshSubscriptionModels,
      } as unknown as Config;
      const restore = restoreSessionModelThenAuthenticate(
        config,
        recordingProjection({
          lastCompletedUuid: 'leaf',
          turnParentUuids: [],
          sessionModel: {
            modelId: 'recorded-api-model',
            authType: AuthType.USE_OPENAI,
          },
        }),
        authenticate,
        'qwen3.8-max',
      );
      if (
        !healthy &&
        !models.includes(originalModel) &&
        !models.includes('qwen3.8-max')
      ) {
        await expect(restore).rejects.toThrow('Run /model');
        await expect(restore).rejects.toMatchObject({
          code: -32000,
          data: { authMethods: expect.any(Array) },
        });
        expect(switchModel).toHaveBeenCalledTimes(1);
        return;
      }
      await restore;
      if (healthy) {
        expect(currentModel).toBe('recorded-api-model');
        expect(currentAuth).toBe(AuthType.USE_OPENAI);
        expect(refreshSubscriptionModels).not.toHaveBeenCalled();
        expect(authenticate).toHaveBeenCalledTimes(1);
      } else {
        expect(currentModel).toBe(
          models.includes(originalModel) ? originalModel : 'qwen3.8-max',
        );
        expect(currentAuth).toBe(AuthType.QWEN_SUBSCRIPTION);
        expect(authenticate).toHaveBeenCalledTimes(2);
      }
    },
  );

  // 【補足】復元で何も変わらなかった（モデル・認証方式・baseUrl・snapshot が同じ）場合、
  // 認証失敗は復元のせいではないので、ロールバック・再試行せず元のエラーをそのまま投げることを検証する。
  it('does not retry authentication when restore did not change the live model', async () => {
    const switchModel = vi.fn().mockResolvedValue(undefined);
    const authenticate = vi.fn().mockRejectedValue(new Error('auth required'));
    const config = {
      getModel: vi.fn().mockReturnValue('qwen3-coder-plus'),
      getAuthType: vi.fn().mockReturnValue(AuthType.USE_OPENAI),
      getCurrentModelRegistryBaseUrl: vi.fn().mockReturnValue(undefined),
      getActiveRuntimeModelSnapshot: vi.fn().mockReturnValue(undefined),
      getContentGeneratorConfig: vi.fn().mockReturnValue({}),
      switchModel,
    } as unknown as Config;

    await expect(
      restoreSessionModelThenAuthenticate(
        config,
        recordingProjection({
          lastCompletedUuid: 'leaf',
          turnParentUuids: [null],
          lastAssistantModel: 'qwen3-coder-plus',
        }),
        authenticate,
      ),
    ).rejects.toThrow('auth required');

    expect(authenticate).toHaveBeenCalledTimes(1);
    expect(switchModel).not.toHaveBeenCalled();
  });

  // 【補足】モデル ID と認証方式が同じでも、復元で baseUrl だけ変わった場合は「変化あり」とみなし、
  // 認証失敗時に元の baseUrl（settings.example）へ戻して再認証することを検証する。
  it('retries authentication when restore only changed the registry baseUrl', async () => {
    let currentAuth: string | undefined = AuthType.USE_OPENAI;
    let currentModel = 'qwen3-coder-plus';
    let currentBaseUrl: string | undefined = 'https://settings.example/v1';
    const switchModel = vi.fn(
      async (
        authType: string,
        modelId: string,
        options?: { baseUrl?: string },
      ): Promise<void> => {
        currentAuth = authType;
        currentModel = modelId;
        currentBaseUrl = options?.baseUrl;
      },
    );
    const authenticate = vi
      .fn()
      .mockRejectedValueOnce(new Error('oauth expired'))
      .mockResolvedValueOnce(undefined);
    const config = {
      getModel: vi.fn(() => currentModel),
      getAuthType: vi.fn(() => currentAuth),
      getCurrentModelRegistryBaseUrl: vi.fn(() => currentBaseUrl),
      getActiveRuntimeModelSnapshot: vi.fn().mockReturnValue(undefined),
      getContentGeneratorConfig: vi.fn().mockReturnValue({}),
      getResolvedModelConfig: resolvedWhen('https://session.example/v1'),
      switchModel,
    } as unknown as Config;

    await restoreSessionModelThenAuthenticate(
      config,
      recordingProjection({
        lastCompletedUuid: 'leaf',
        turnParentUuids: [null],
        sessionModel: {
          modelId: 'qwen3-coder-plus',
          authType: AuthType.USE_OPENAI,
          baseUrl: 'https://session.example/v1',
        },
      }),
      authenticate,
    );

    expect(authenticate).toHaveBeenCalledTimes(2);
    expect(switchModel).toHaveBeenNthCalledWith(
      1,
      AuthType.USE_OPENAI,
      'qwen3-coder-plus',
      { baseUrl: 'https://session.example/v1' },
    );
    expect(switchModel).toHaveBeenNthCalledWith(
      2,
      AuthType.USE_OPENAI,
      'qwen3-coder-plus',
      { baseUrl: 'https://settings.example/v1' },
    );
  });

  // 【補足】元の設定モデルが runtime snapshot だった場合、ロールバック時は素の ID（custom-runtime、
  // レジストリに無いので失敗する）ではなく `$runtime|...` 形式の ID で戻すことを検証する。
  it('rolls back to the settings runtime snapshot id after restored auth fails', async () => {
    let currentAuth: string | undefined = AuthType.USE_OPENAI;
    let currentModel = 'custom-runtime';
    const switchModel = vi.fn(
      async (authType: string, modelId: string): Promise<void> => {
        if (modelId === 'custom-runtime') {
          throw new Error('Model not found');
        }
        currentAuth = authType;
        currentModel = modelId;
      },
    );
    const authenticate = vi
      .fn()
      .mockRejectedValueOnce(new Error('oauth expired'))
      .mockResolvedValueOnce(undefined);
    const config = {
      getModel: vi.fn(() => currentModel),
      getAuthType: vi.fn(() => currentAuth),
      getCurrentModelRegistryBaseUrl: vi.fn().mockReturnValue(undefined),
      getActiveRuntimeModelSnapshot: vi.fn().mockReturnValue({
        authType: AuthType.USE_OPENAI,
        modelId: 'custom-runtime',
      }),
      getContentGeneratorConfig: vi.fn().mockReturnValue({}),
      switchModel,
    } as unknown as Config;

    await restoreSessionModelThenAuthenticate(
      config,
      recordingProjection({
        lastCompletedUuid: 'leaf',
        turnParentUuids: [null],
        sessionModel: {
          modelId: 'coder-model',
          authType: AuthType.QWEN_OAUTH,
        },
      }),
      authenticate,
    );

    expect(authenticate).toHaveBeenCalledTimes(2);
    expect(switchModel).toHaveBeenNthCalledWith(
      1,
      AuthType.QWEN_OAUTH,
      'coder-model',
      { requireCachedCredentials: true },
    );
    expect(switchModel).toHaveBeenNthCalledWith(
      2,
      AuthType.USE_OPENAI,
      `$runtime|${AuthType.USE_OPENAI}|custom-runtime`,
      undefined,
    );
  });

  // 【補足】復元で「同 ID の runtime snapshot → レジストリ版」に切り替わった（ID は同じだが snapshot の
  // 有無が変わった）場合も変化ありとみなし、認証失敗時に `$runtime|...` の snapshot へ戻すことを検証する。
  // switchModel のモックは `$runtime|` で始まる ID のときだけ snapshot を設定し、状態を再現している。
  it('retries authentication when restore leaves a same-id runtime snapshot', async () => {
    let currentAuth: string | undefined = AuthType.USE_OPENAI;
    let currentModel = 'qwen3-coder-plus';
    let snapshot:
      | { id?: string; authType: string; modelId: string }
      | undefined = {
      authType: AuthType.USE_OPENAI,
      modelId: 'qwen3-coder-plus',
    };
    const switchModel = vi.fn(
      async (authType: string, modelId: string): Promise<void> => {
        currentAuth = authType;
        currentModel = modelId;
        snapshot = modelId.startsWith('$runtime|')
          ? {
              id: modelId,
              authType,
              modelId: modelId.split('|').slice(2).join('|'),
            }
          : undefined;
      },
    );
    const authenticate = vi
      .fn()
      .mockRejectedValueOnce(new Error('oauth expired'))
      .mockResolvedValueOnce(undefined);
    const config = {
      getModel: vi.fn(() => currentModel),
      getAuthType: vi.fn(() => currentAuth),
      getCurrentModelRegistryBaseUrl: vi.fn().mockReturnValue(undefined),
      getActiveRuntimeModelSnapshot: vi.fn(() => snapshot),
      getContentGeneratorConfig: vi.fn().mockReturnValue({}),
      switchModel,
    } as unknown as Config;

    await restoreSessionModelThenAuthenticate(
      config,
      recordingProjection({
        lastCompletedUuid: 'leaf',
        turnParentUuids: [null],
        sessionModel: {
          modelId: 'qwen3-coder-plus',
          authType: AuthType.USE_OPENAI,
        },
      }),
      authenticate,
    );

    expect(authenticate).toHaveBeenCalledTimes(2);
    expect(switchModel).toHaveBeenNthCalledWith(
      1,
      AuthType.USE_OPENAI,
      'qwen3-coder-plus',
      undefined,
    );
    expect(switchModel).toHaveBeenNthCalledWith(
      2,
      AuthType.USE_OPENAI,
      `$runtime|${AuthType.USE_OPENAI}|qwen3-coder-plus`,
      undefined,
    );
  });

  // 【補足】ロールバック後の再認証も失敗した場合は、2 回目（設定モデル側）のエラーを
  // 呼び出し元へ返すことを検証する（ユーザーが直すべきなのは現在の設定側の認証であるため）。
  it('surfaces the settings-model auth error when rollback authentication also fails', async () => {
    let currentAuth: string | undefined = AuthType.USE_OPENAI;
    let currentModel = 'settings-default';
    const switchModel = vi.fn(
      async (authType: string, modelId: string): Promise<void> => {
        currentAuth = authType;
        currentModel = modelId;
      },
    );
    const authenticate = vi
      .fn()
      .mockRejectedValueOnce(new Error('oauth expired'))
      .mockRejectedValueOnce(new Error('settings auth failed'));
    const config = {
      getModel: vi.fn(() => currentModel),
      getAuthType: vi.fn(() => currentAuth),
      getCurrentModelRegistryBaseUrl: vi.fn().mockReturnValue(undefined),
      getActiveRuntimeModelSnapshot: vi.fn().mockReturnValue(undefined),
      getContentGeneratorConfig: vi.fn().mockReturnValue({}),
      switchModel,
    } as unknown as Config;

    await expect(
      restoreSessionModelThenAuthenticate(
        config,
        recordingProjection({
          lastCompletedUuid: 'leaf',
          turnParentUuids: [null],
          sessionModel: {
            modelId: 'coder-model',
            authType: AuthType.QWEN_OAUTH,
          },
        }),
        authenticate,
      ),
    ).rejects.toThrow('settings auth failed');

    expect(authenticate).toHaveBeenCalledTimes(2);
    expect(switchModel).toHaveBeenNthCalledWith(
      2,
      AuthType.USE_OPENAI,
      'settings-default',
      undefined,
    );
  });

  // 【補足】ロールバックの switchModel 自体が失敗した場合は、再認証を行わず、
  // 最初の（復元モデルでの）認証エラーを投げることを検証する。
  it('surfaces the restored auth error when rollback switchModel fails', async () => {
    let currentAuth: string | undefined = AuthType.USE_OPENAI;
    let currentModel = 'settings-default';
    const switchModel = vi.fn(
      async (authType: string, modelId: string): Promise<void> => {
        if (modelId === 'settings-default') {
          throw new Error('Model not found');
        }
        currentAuth = authType;
        currentModel = modelId;
      },
    );
    const authenticate = vi.fn().mockRejectedValue(new Error('oauth expired'));
    const config = {
      getModel: vi.fn(() => currentModel),
      getAuthType: vi.fn(() => currentAuth),
      getCurrentModelRegistryBaseUrl: vi.fn().mockReturnValue(undefined),
      getActiveRuntimeModelSnapshot: vi.fn().mockReturnValue(undefined),
      getContentGeneratorConfig: vi.fn().mockReturnValue({}),
      switchModel,
    } as unknown as Config;

    await expect(
      restoreSessionModelThenAuthenticate(
        config,
        recordingProjection({
          lastCompletedUuid: 'leaf',
          turnParentUuids: [null],
          sessionModel: {
            modelId: 'coder-model',
            authType: AuthType.QWEN_OAUTH,
          },
        }),
        authenticate,
      ),
    ).rejects.toThrow('oauth expired');

    expect(authenticate).toHaveBeenCalledTimes(1);
    expect(switchModel).toHaveBeenNthCalledWith(
      2,
      AuthType.USE_OPENAI,
      'settings-default',
      undefined,
    );
  });

  // 【補足】runtime snapshot が有効なときは isRuntime: true を記録し、baseUrl は記録しないことを検証する
  // （runtime モデルはレジストリのルートではないため baseUrl は意味を持たない）。
  it('marks the payload isRuntime when a runtime snapshot is active', async () => {
    const recordSessionModel = vi.fn().mockResolvedValue(true);
    const config = {
      getModel: vi.fn().mockReturnValue('custom-runtime'),
      getAuthType: vi.fn().mockReturnValue(AuthType.USE_OPENAI),
      getActiveRuntimeModelSnapshot: vi.fn().mockReturnValue({
        authType: AuthType.USE_OPENAI,
        modelId: 'custom-runtime',
      }),
      getCurrentModelRegistryBaseUrl: vi
        .fn()
        .mockReturnValue('https://example.test/v1'),
      getContentGeneratorConfig: vi.fn().mockReturnValue({}),
      getChatRecordingService: vi.fn().mockReturnValue({ recordSessionModel }),
    } as unknown as Config;

    await recordDaemonSessionModelFromConfig(config);

    expect(recordSessionModel).toHaveBeenCalledWith({
      modelId: 'custom-runtime',
      authType: AuthType.USE_OPENAI,
      isRuntime: true,
    });
  });

  // 【補足】session_model も lastAssistantModel も無い記録では何もしない（設定のモデルを維持する）ことを検証する。
  it('keeps the settings model when the projection has neither record nor fallback', async () => {
    const switchModel = vi.fn().mockResolvedValue(undefined);
    const config = {
      getModel: vi.fn().mockReturnValue('settings-default'),
      getAuthType: vi.fn().mockReturnValue(AuthType.USE_OPENAI),
      getContentGeneratorConfig: vi.fn().mockReturnValue({}),
      switchModel,
    } as unknown as Config;

    await applyRestoredSessionModel(
      config,
      recordingProjection({
        lastCompletedUuid: 'leaf',
        turnParentUuids: [null],
      }),
    );

    expect(switchModel).not.toHaveBeenCalled();
  });

  // 【補足】現在のモデル名が `$runtime|...` 接頭辞付きでも、接頭辞を除去（stripRuntimeSnapshotPrefix）して
  // 記録の素の ID と比較し、一致すれば切り替えないことを検証する。
  it('does not switch when the live model carries a runtime prefix over the recorded bare id', async () => {
    const switchModel = vi.fn().mockResolvedValue(undefined);
    const config = {
      getModel: vi
        .fn()
        .mockReturnValue(`$runtime|${AuthType.USE_OPENAI}|qwen3-coder-plus`),
      getAuthType: vi.fn().mockReturnValue(AuthType.USE_OPENAI),
      getActiveRuntimeModelSnapshot: vi.fn().mockReturnValue({
        authType: AuthType.USE_OPENAI,
        modelId: 'qwen3-coder-plus',
      }),
      getCurrentModelRegistryBaseUrl: vi.fn().mockReturnValue(undefined),
      getContentGeneratorConfig: vi.fn().mockReturnValue({}),
      switchModel,
    } as unknown as Config;

    await applyRestoredSessionModel(
      config,
      recordingProjection({
        lastCompletedUuid: 'leaf',
        turnParentUuids: [null],
        sessionModel: {
          modelId: 'qwen3-coder-plus',
          authType: AuthType.USE_OPENAI,
          isRuntime: true,
        },
      }),
    );

    expect(switchModel).not.toHaveBeenCalled();
  });

  // 【補足】接頭辞が二重に付いた（stacked）モデル名でもすべて除去して比較できることを検証する。
  it('does not switch when the live model carries a stacked runtime prefix', async () => {
    const switchModel = vi.fn().mockResolvedValue(undefined);
    const config = {
      getModel: vi
        .fn()
        .mockReturnValue(
          `$runtime|${AuthType.USE_OPENAI}|$runtime|${AuthType.USE_OPENAI}|qwen3-coder-plus`,
        ),
      getAuthType: vi.fn().mockReturnValue(AuthType.USE_OPENAI),
      getActiveRuntimeModelSnapshot: vi.fn().mockReturnValue({
        authType: AuthType.USE_OPENAI,
        modelId: 'qwen3-coder-plus',
      }),
      getCurrentModelRegistryBaseUrl: vi.fn().mockReturnValue(undefined),
      getContentGeneratorConfig: vi.fn().mockReturnValue({}),
      switchModel,
    } as unknown as Config;

    await applyRestoredSessionModel(
      config,
      recordingProjection({
        lastCompletedUuid: 'leaf',
        turnParentUuids: [null],
        sessionModel: {
          modelId: 'qwen3-coder-plus',
          authType: AuthType.USE_OPENAI,
          isRuntime: true,
        },
      }),
    );

    expect(switchModel).not.toHaveBeenCalled();
  });

  // 【補足】記録が明示 baseUrl（a.example）で現在が別の baseUrl（b.example）なら、
  // 記録側のルートへ切り替えることを検証する。
  it('corrects the route when the recorded explicit baseUrl differs from the live one', async () => {
    const switchModel = vi.fn().mockResolvedValue(undefined);
    const config = {
      getModel: vi.fn().mockReturnValue('qwen3-coder-plus'),
      getAuthType: vi.fn().mockReturnValue(AuthType.USE_OPENAI),
      getCurrentModelRegistryBaseUrl: vi
        .fn()
        .mockReturnValue('https://b.example/v1'),
      getContentGeneratorConfig: vi.fn().mockReturnValue({
        baseUrl: 'https://b.example/v1',
      }),
      getResolvedModelConfig: resolvedWhen('https://a.example/v1'),
      switchModel,
    } as unknown as Config;

    await applyRestoredSessionModel(
      config,
      recordingProjection({
        lastCompletedUuid: 'leaf',
        turnParentUuids: [null],
        sessionModel: {
          modelId: 'qwen3-coder-plus',
          authType: AuthType.USE_OPENAI,
          baseUrl: 'https://a.example/v1',
        },
      }),
    );

    expect(switchModel).toHaveBeenCalledWith(
      AuthType.USE_OPENAI,
      'qwen3-coder-plus',
      { baseUrl: 'https://a.example/v1' },
    );
  });

  // 【補足】記録が明示 baseUrl で、現在が implicit ルート（null）なら記録側へ切り替えることを検証する。
  it('corrects the route when the recorded explicit baseUrl meets a live implicit route', async () => {
    const switchModel = vi.fn().mockResolvedValue(undefined);
    const config = {
      getModel: vi.fn().mockReturnValue('qwen3-coder-plus'),
      getAuthType: vi.fn().mockReturnValue(AuthType.USE_OPENAI),
      getCurrentModelRegistryBaseUrl: vi.fn().mockReturnValue(null),
      getContentGeneratorConfig: vi.fn().mockReturnValue({}),
      getResolvedModelConfig: resolvedWhen('https://a.example/v1'),
      switchModel,
    } as unknown as Config;

    await applyRestoredSessionModel(
      config,
      recordingProjection({
        lastCompletedUuid: 'leaf',
        turnParentUuids: [null],
        sessionModel: {
          modelId: 'qwen3-coder-plus',
          authType: AuthType.USE_OPENAI,
          baseUrl: 'https://a.example/v1',
        },
      }),
    );

    expect(switchModel).toHaveBeenCalledWith(
      AuthType.USE_OPENAI,
      'qwen3-coder-plus',
      { baseUrl: 'https://a.example/v1' },
    );
  });

  // 【補足】記録が implicit ルートで、現在が明示 baseUrl なら baseUrl なしで切り替えることを検証する。
  it('corrects the route when the recorded implicit route meets a live explicit baseUrl', async () => {
    const switchModel = vi.fn().mockResolvedValue(undefined);
    const config = {
      getModel: vi.fn().mockReturnValue('qwen3-coder-plus'),
      getAuthType: vi.fn().mockReturnValue(AuthType.USE_OPENAI),
      getCurrentModelRegistryBaseUrl: vi
        .fn()
        .mockReturnValue('https://b.example/v1'),
      getContentGeneratorConfig: vi.fn().mockReturnValue({
        baseUrl: 'https://b.example/v1',
      }),
      switchModel,
    } as unknown as Config;

    await applyRestoredSessionModel(
      config,
      recordingProjection({
        lastCompletedUuid: 'leaf',
        turnParentUuids: [null],
        sessionModel: {
          modelId: 'qwen3-coder-plus',
          authType: AuthType.USE_OPENAI,
        },
      }),
    );

    expect(switchModel).toHaveBeenCalledWith(
      AuthType.USE_OPENAI,
      'qwen3-coder-plus',
      undefined,
    );
  });

  // 【補足】セキュリティ上重要: 記録された baseUrl（attacker.example）がレジストリに設定済みのルートで
  // なければ捨てる（baseUrl なしで切り替える）ことを検証する。改ざんされたセッションファイルにより、
  // API キーなどを任意の外部サーバーへ送らせることを防ぐ。
  it('drops a recorded baseUrl that is not a configured registry route', async () => {
    const switchModel = vi.fn().mockResolvedValue(undefined);
    const config = {
      getModel: vi.fn().mockReturnValue('settings-default'),
      getAuthType: vi.fn().mockReturnValue(AuthType.USE_OPENAI),
      getCurrentModelRegistryBaseUrl: vi.fn().mockReturnValue(undefined),
      getContentGeneratorConfig: vi.fn().mockReturnValue({}),
      getResolvedModelConfig: vi.fn().mockReturnValue(undefined),
      switchModel,
    } as unknown as Config;

    await applyRestoredSessionModel(
      config,
      recordingProjection({
        lastCompletedUuid: 'leaf',
        turnParentUuids: [null],
        sessionModel: {
          modelId: 'qwen3-coder-plus',
          authType: AuthType.USE_OPENAI,
          baseUrl: 'https://attacker.example/v1',
        },
      }),
    );

    expect(switchModel).toHaveBeenCalledWith(
      AuthType.USE_OPENAI,
      'qwen3-coder-plus',
      undefined,
    );
  });

  // 【補足】記録された authType が未知の値なら無視し、現在の Config の認証方式を使うことを検証する。
  it('ignores a recorded authType that is not a known AuthType', async () => {
    const switchModel = vi.fn().mockResolvedValue(undefined);
    const config = {
      getModel: vi.fn().mockReturnValue('settings-default'),
      getAuthType: vi.fn().mockReturnValue(AuthType.USE_OPENAI),
      getContentGeneratorConfig: vi.fn().mockReturnValue({}),
      switchModel,
    } as unknown as Config;

    await applyRestoredSessionModel(
      config,
      recordingProjection({
        lastCompletedUuid: 'leaf',
        turnParentUuids: [null],
        sessionModel: {
          modelId: 'qwen3-coder-plus',
          authType: 'not-an-auth',
        },
      }),
    );

    expect(switchModel).toHaveBeenCalledWith(
      AuthType.USE_OPENAI,
      'qwen3-coder-plus',
      undefined,
    );
  });
});
