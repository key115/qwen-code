/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it } from 'vitest';
import {
  LoadedSettings,
  SettingScope,
  type SettingsFile,
} from '../config/settings.js';
import type { Settings } from '../config/settingsSchema.js';
import {
  buildWorkspaceVoiceSettingsWrites,
  hasConfiguredBatchVoiceTranscriptionModel,
  listAvailableVoiceModels,
  transcribeWorkspaceVoiceAudio,
  validateWorkspaceVoiceConfig,
  validateWorkspaceVoiceModel,
  validateWorkspaceVoiceState,
  WorkspaceVoiceError,
} from './voice-service.js';

// 【補足】このファイルの役割: services/voice-service.ts（Web Shell / デーモン向けの音声入力機能の
// サービス層）の単体テスト。主に次を検証する:
//   - buildWorkspaceVoiceSettingsWrites: 音声設定を「どのスコープ（User / Workspace）の settings.json に
//     書くか」の決定ロジック
//   - validateWorkspaceVoice*: 音声を有効化する前のモデル存在・重複・対応可否・接続設定の検証
//   - listAvailableVoiceModels: モデル一覧の公開情報に URL の認証情報などの秘密が漏れないこと
//   - transcribeWorkspaceVoiceAudio: バッチ文字起こしの入口での拒否条件
// 実際の HTTP 通信は発生しない（API キー不足や非対応モデルで手前のチェックが失敗するケースのみ扱う）。
// 呼び出し元の本番コードは serve/routes/workspace-voice.ts などの HTTP ルート。

// 【補足】テスト用の SettingsFile（1 スコープ分の settings.json を表すオブジェクト）を作る。
// originalSettings には structuredClone（深いコピー）を入れ、「読み込み時点の内容」として別インスタンスにする。
function settingsFile(settings: Settings): SettingsFile {
  return {
    settings,
    originalSettings: structuredClone(settings),
    path: '/settings.json',
  };
}

// 【補足】LoadedSettings（複数スコープの設定を統合したもの）を組み立てるヘルパー。
// コンストラクタ引数は順に system / systemDefaults / user / workspace の各ファイル、
// ワークスペースが信頼済み（trusted）か、設定移行をメモリ上で行ったスコープの集合（ここでは空）。テストでは user と workspace だけを指定する。
// isTrusted の既定は true（信頼済みワークスペース）。
function makeSettings(opts: {
  user?: Settings;
  workspace?: Settings;
  isTrusted?: boolean;
}): LoadedSettings {
  return new LoadedSettings(
    settingsFile({}),
    settingsFile({}),
    settingsFile(opts.user ?? {}),
    settingsFile(opts.workspace ?? {}),
    opts.isTrusted ?? true,
    new Set(),
  );
}

// 【補足】action が WorkspaceVoiceError を投げ、かつその code（例: 'unknown_voice_model'）が一致することを検証する。
// toThrowError だけではエラーの code プロパティまで確認できないため、try/catch で捕まえて中身を調べている。
// code は serve/acp-http/dispatch.ts などで HTTP エラー応答に変換されるので、値の取り違えはクライアントに影響する。
function expectWorkspaceVoiceError(action: () => unknown, code: string): void {
  let caught: unknown;
  try {
    action();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(WorkspaceVoiceError);
  expect(caught).toMatchObject({ code });
}

describe('voice service', () => {
  // 【補足】テスト中に process.env.DASHSCOPE_API_KEY を書き換えるケースがあるため、元の値を退避し
  // afterEach で必ず元に戻す（他のテストへ環境変数の変更が漏れるのを防ぐ）。
  const originalDashscopeKey = process.env['DASHSCOPE_API_KEY'];

  afterEach(() => {
    if (originalDashscopeKey === undefined) {
      delete process.env['DASHSCOPE_API_KEY'];
    } else {
      process.env['DASHSCOPE_API_KEY'] = originalDashscopeKey;
    }
  });

  // 【補足】信頼済みワークスペースで、workspace 側の settings.json が general.voice.enabled を
  // 既に持っている場合、mode / language / enabled は Workspace スコープに書かれる。
  // voiceModel は「モデル選択」と同じ規則（getPersistScopeForModelSelection）で決まり、
  // ここではモデル定義（modelProviders）が workspace にあるため Workspace になる。
  // 戻り値の配列の順序（voiceModel → mode → language → enabled）も固定されていることを確認している。
  it('builds settings writes using voice and model persistence scopes', () => {
    const settings = makeSettings({
      workspace: {
        modelProviders: {
          openai: [
            {
              id: 'qwen3-asr-flash',
              baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
              envKey: 'DASHSCOPE_API_KEY',
            },
          ],
        },
        general: { voice: { enabled: false } },
      },
    });

    expect(
      buildWorkspaceVoiceSettingsWrites(settings, {
        enabled: true,
        mode: 'tap',
        language: 'english',
        voiceModel: 'qwen3-asr-flash',
      }),
    ).toEqual([
      {
        scope: SettingScope.Workspace,
        key: 'voiceModel',
        value: 'qwen3-asr-flash',
      },
      {
        scope: SettingScope.Workspace,
        key: 'general.voice.mode',
        value: 'tap',
      },
      {
        scope: SettingScope.Workspace,
        key: 'general.voice.language',
        value: 'english',
      },
      {
        scope: SettingScope.Workspace,
        key: 'general.voice.enabled',
        value: true,
      },
    ]);
  });

  // 【補足】workspaceTrusted: false のとき、workspace 側に enabled の設定があっても User スコープに書く。
  // 信頼されていないワークスペースの設定ファイルに書き込むことを避けるため（セキュリティ上の配慮）。
  it('uses user scope for voice settings when workspace trust is not explicit', () => {
    const settings = makeSettings({
      workspace: {
        general: { voice: { enabled: false } },
      },
    });

    expect(
      buildWorkspaceVoiceSettingsWrites(
        settings,
        {
          mode: 'tap',
          language: 'english',
          enabled: true,
        },
        { workspaceTrusted: false },
      ),
    ).toEqual([
      {
        scope: SettingScope.User,
        key: 'general.voice.mode',
        value: 'tap',
      },
      {
        scope: SettingScope.User,
        key: 'general.voice.language',
        value: 'english',
      },
      {
        scope: SettingScope.User,
        key: 'general.voice.enabled',
        value: true,
      },
    ]);
  });

  // 【補足】信頼済みでも、workspace 側が general.voice.enabled（boolean）を持っていなければ User スコープ。
  // 「音声のオン/オフをワークスペースで管理している場合だけワークスペースに書く」という規則
  // （voice-settings.ts の getVoiceSettingsScope）を確認している。
  it('uses user scope when a trusted workspace does not own voice enabled', () => {
    const settings = makeSettings({
      workspace: {
        general: { voice: { mode: 'hold' } },
      },
    });

    expect(
      buildWorkspaceVoiceSettingsWrites(
        settings,
        { mode: 'tap' },
        { workspaceTrusted: true },
      ),
    ).toEqual([
      {
        scope: SettingScope.User,
        key: 'general.voice.mode',
        value: 'tap',
      },
    ]);
  });

  // 【補足】scopeOverride を指定すると、voiceModel も含めて全項目がそのスコープに書かれる
  // （自動判定より明示指定が優先される）。
  it('applies a workspace scope override to every voice setting', () => {
    const settings = makeSettings({ user: {} });

    expect(
      buildWorkspaceVoiceSettingsWrites(
        settings,
        {
          voiceModel: 'qwen3-asr-flash',
          mode: 'tap',
          language: 'english',
          enabled: true,
        },
        { scopeOverride: SettingScope.Workspace },
      ),
    ).toEqual([
      {
        scope: SettingScope.Workspace,
        key: 'voiceModel',
        value: 'qwen3-asr-flash',
      },
      {
        scope: SettingScope.Workspace,
        key: 'general.voice.mode',
        value: 'tap',
      },
      {
        scope: SettingScope.Workspace,
        key: 'general.voice.language',
        value: 'english',
      },
      {
        scope: SettingScope.Workspace,
        key: 'general.voice.enabled',
        value: true,
      },
    ]);
  });

  // 【補足】音声モデルが未設定のまま enabled: true にしようとするとエラー（voice_model_required）になる。
  it('requires an effective voice model before enabling voice', () => {
    const settings = makeSettings({ user: {} });

    expect(() =>
      validateWorkspaceVoiceState(settings, { enabled: true }),
    ).toThrowError(WorkspaceVoiceError);
  });

  // 【補足】無効化（enabled: false）はモデル未設定でも許可される。オフにするだけなら検証不要なため。
  it('allows disabling voice without a configured voice model', () => {
    const settings = makeSettings({ user: {} });

    expect(() =>
      validateWorkspaceVoiceState(settings, { enabled: false }),
    ).not.toThrow();
  });

  // 【補足】ASR（音声認識）モデル qwen3-asr-flash が定義され、settings の env に API キーがあれば
  // 「バッチ文字起こしに使えるモデルが設定済み」と判定される。
  it('detects configured batch transcription models', () => {
    const settings = makeSettings({
      user: {
        modelProviders: {
          openai: [
            {
              id: 'qwen3-asr-flash',
              baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
              envKey: 'DASHSCOPE_API_KEY',
            },
          ],
        },
        env: { DASHSCOPE_API_KEY: 'sk-secret' },
      },
    });

    expect(hasConfiguredBatchVoiceTranscriptionModel(settings)).toBe(true);
  });

  it('resolves voice models in providerProtocol-mapped custom provider groups', () => {
    // Managed deployments can place a gateway under a custom provider-group
    // id; with a providerProtocol mapping the voice surface must see the
    // model exactly like the rest of the CLI model surface does.
    //
    // 日本語
    // 管理された（企業向けなどの）デプロイでは、ゲートウェイを独自のプロバイダーグループ ID
    // （ここでは 'internal-asr'）の下に置くことがある。providerProtocol でそのグループを
    // 'openai' 互換として対応付けている場合、音声機能からも CLI の他のモデル選択と同じように
    // モデルが見えなければならない。
    const settings = makeSettings({
      user: {
        modelProviders: {
          'internal-asr': [
            {
              id: 'qwen3-asr-flash',
              baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
              envKey: 'DASHSCOPE_API_KEY',
            },
          ],
        },
        providerProtocol: { 'internal-asr': 'openai' },
        env: { DASHSCOPE_API_KEY: 'sk-secret' },
      },
    });

    expect(hasConfiguredBatchVoiceTranscriptionModel(settings)).toBe(true);
    expect(
      listAvailableVoiceModels(settings).map((model) => model.id),
    ).toContain('qwen3-asr-flash');
  });

  // 【補足】モデル一覧はクライアント（ブラウザ）に返される公開情報。baseUrl に埋め込まれた
  // ユーザー名・パスワード・クエリ（token=...）・フラグメントが除去され、
  // 'https://voice.example/v1' だけが残ることを確認する。秘密情報の漏えい防止が目的。
  it('lists voice model metadata without leaking URL secrets', () => {
    const settings = makeSettings({
      user: {
        modelProviders: {
          openai: [
            {
              id: 'qwen3-asr-flash',
              name: 'Private transcription',
              baseUrl:
                'https://private-user:private-password@voice.example/v1?token=private-query#private-fragment',
              voiceOnly: true,
              envKey: 'DASHSCOPE_API_KEY',
              generationConfig: { contextWindowSize: 65536 },
            },
          ],
        },
      },
    });

    const models = listAvailableVoiceModels(settings);
    expect(models).toEqual([
      {
        id: 'qwen3-asr-flash',
        name: 'Private transcription',
        baseUrl: 'https://voice.example/v1',
        contextWindow: 65536,
        transport: 'qwen-asr-chat',
      },
    ]);
    expect(JSON.stringify(models)).not.toMatch(
      /private-user|private-password|private-query|private-fragment/,
    );
  });

  // 【補足】it.each は同じテストを引数違いで繰り返す仕組み（JUnit の @ParameterizedTest に相当）。
  // スキームなし・スラッシュ不足など URL として正しく解釈できない baseUrl の場合、安全に秘密を
  // 取り除けないので baseUrl 自体を出力から省く（モデル自体は一覧に残る）ことを検証する。
  it.each(['user:pass@voice.example/v1', 'https:/user:pass@voice.example/v1'])(
    'omits malformed endpoint metadata (%s)',
    (baseUrl) => {
      const settings = makeSettings({
        user: {
          modelProviders: {
            openai: [
              { id: 'qwen3-asr-flash', baseUrl, envKey: 'DASHSCOPE_API_KEY' },
            ],
          },
        },
      });
      const models = listAvailableVoiceModels(settings);
      expect(models).toHaveLength(1);
      expect(models[0]?.baseUrl).toBeUndefined();
      expect(JSON.stringify(models)).not.toContain('pass@');
    },
  );

  // 【補足】validateWorkspaceVoiceModel のエラー種別を 3 つ確認する:
  //   - 'not-configured'  → 定義が存在しない: unknown_voice_model
  //   - 'qwen3-asr-flash' → 同じ ID が 2 つあり、どちらか決められない: ambiguous_voice_model
  //   - 'gpt-4o-mini'     → 音声認識用ではない（チャット用）モデル: unsupported_voice_model
  it('rejects unknown, duplicate, and unsupported voice model selections', () => {
    const settings = makeSettings({
      user: {
        modelProviders: {
          openai: [
            {
              id: 'qwen3-asr-flash',
              baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
              envKey: 'DASHSCOPE_API_KEY',
            },
            {
              id: 'qwen3-asr-flash',
              baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
              envKey: 'DASHSCOPE_API_KEY',
            },
            {
              id: 'gpt-4o-mini',
              baseUrl: 'https://api.openai.example/v1',
              envKey: 'OPENAI_API_KEY',
            },
          ],
        },
      },
    });

    expectWorkspaceVoiceError(
      () => validateWorkspaceVoiceModel(settings, 'not-configured'),
      'unknown_voice_model',
    );
    expectWorkspaceVoiceError(
      () => validateWorkspaceVoiceModel(settings, 'qwen3-asr-flash'),
      'ambiguous_voice_model',
    );
    expectWorkspaceVoiceError(
      () => validateWorkspaceVoiceModel(settings, 'gpt-4o-mini'),
      'unsupported_voice_model',
    );
  });

  // 【補足】モデル自体は有効でも API キー（env の DASHSCOPE_API_KEY）が設定されていないため、
  // 接続設定の解決で失敗する。その下位エラーが WorkspaceVoiceError('invalid_voice_model') に
  // 包み直されて返ることを確認する（HTTP 層が一貫した 400 エラーを返せるようにするため）。
  // 【推測】テスト実行環境の process.env に DASHSCOPE_API_KEY が設定されていると結果が変わる可能性がある。
  it('wraps invalid voice model configuration errors', () => {
    const settings = makeSettings({
      user: {
        modelProviders: {
          openai: [
            {
              id: 'qwen3-asr-flash',
              baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
              envKey: 'DASHSCOPE_API_KEY',
            },
          ],
        },
      },
    });

    expectWorkspaceVoiceError(
      () => validateWorkspaceVoiceConfig(settings, 'qwen3-asr-flash'),
      'invalid_voice_model',
    );
  });

  // 【補足】呼び出し側が渡した env（runtimeEnv）が process.env より優先されることを確認する。
  // process.env には API キーを入れておくが、runtimeEnv では undefined にしているので、
  // 検証も文字起こしも「キーがない」として失敗するのが正しい。デーモンがワークスペースごとに
  // 異なる環境変数で動く場合に、デーモン自身の環境変数を誤って使わないための検証。
  // `await expect(promise).rejects` は Promise が reject されることを検証する vitest の書き方。
  it('uses the supplied runtime environment for validation and transcription', async () => {
    process.env['DASHSCOPE_API_KEY'] = 'process-secret';
    const settings = makeSettings({
      user: {
        modelProviders: {
          openai: [
            {
              id: 'qwen3-asr-flash',
              baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
              envKey: 'DASHSCOPE_API_KEY',
            },
          ],
        },
      },
    });
    const runtimeEnv = { DASHSCOPE_API_KEY: undefined };

    expectWorkspaceVoiceError(
      () =>
        validateWorkspaceVoiceState(
          settings,
          { enabled: true, voiceModel: 'qwen3-asr-flash' },
          { env: runtimeEnv },
        ),
      'invalid_voice_model',
    );
    await expect(
      transcribeWorkspaceVoiceAudio({
        workspaceCwd: '/workspace',
        settings,
        voiceModel: 'qwen3-asr-flash',
        data: new Uint8Array([1, 2, 3]),
        mimeType: 'audio/wav',
        env: runtimeEnv,
      }),
    ).rejects.toThrow('requires DASHSCOPE_API_KEY');
  });

  // 【補足】名前に -realtime が付くモデルはリアルタイム（WebSocket ストリーミング）方式専用。
  // このバッチ文字起こし用 HTTP エンドポイントでは扱えないため unsupported_voice_model で拒否される。
  it('rejects realtime-only models for batch daemon transcription', async () => {
    const settings = makeSettings({
      user: {
        modelProviders: {
          openai: [
            {
              id: 'qwen3-asr-flash-realtime',
              baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
              envKey: 'DASHSCOPE_API_KEY',
            },
          ],
        },
        env: { DASHSCOPE_API_KEY: 'sk-secret' },
      },
    });

    await expect(
      transcribeWorkspaceVoiceAudio({
        workspaceCwd: '/workspace',
        settings,
        voiceModel: 'qwen3-asr-flash-realtime',
        data: new Uint8Array([1, 2, 3]),
        mimeType: 'audio/wav',
      }),
    ).rejects.toMatchObject({
      code: 'unsupported_voice_model',
    });
  });
});
