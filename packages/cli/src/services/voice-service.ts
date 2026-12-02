/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ワークスペース単位の音声入力機能（Web Shell / デーモン向け HTTP API）の
// サービス層。音声設定の状態取得・検証・書き込み内容の組み立て、利用可能な音声モデル一覧の作成、
// 録音済み音声の文字起こし（バッチ方式のみ）を提供する。
// 主な呼び出し元: packages/cli/src/serve/routes/workspace-voice.ts（HTTP ルート）、
// packages/cli/src/serve/workspace-service/index.ts、packages/cli/src/serve/server/serve-features.ts、
// packages/cli/src/serve/acp-http/dispatch.ts（WorkspaceVoiceError を HTTP エラーに変換）。
// 実際の API 通信は services/voice-transcriber.ts、設定値の読み取りは services/voice-settings.ts に委譲する。
import {
  createDebugLogger,
  ModelsConfig,
  type ModelProvidersConfig,
} from '@qwen-code/qwen-code-core';
import { getPersistScopeForModelSelection } from '../config/modelProvidersScope.js';
import { publicProviderBaseUrl } from '../utils/acpModelUtils.js';
import { SettingScope, type LoadedSettings } from '../config/settings.js';
import {
  isSelectableVoiceModel,
  resolveVoiceTransport,
  type VoiceTransport,
} from './voice-model.js';
import {
  readVoiceLanguage,
  readVoiceMode,
  readVoiceModel,
  getVoiceSettingsScope,
  isVoiceEnabled,
  type VoiceMode,
} from './voice-settings.js';
import {
  resolveVoiceStreamConfig,
  resolveVoiceTranscriptionConfig,
  transcribeVoiceAudio,
  type RecordedVoiceAudio,
  type VoiceModelSource,
} from './voice-transcriber.js';

const debugLogger = createDebugLogger('VOICE_SERVICE');

export const EMPTY_WORKSPACE_VOICE_UPDATE_ERROR =
  'At least one of `enabled`, `mode`, `language`, or `voiceModel` must be provided';

// 【補足】クライアントへ返す音声モデル情報。`Exclude<VoiceTransport, 'unsupported'>` は
// ユニオン型から 'unsupported' を取り除いたユーティリティ型（利用可能な方式だけを表す）。
export interface WorkspaceVoiceModelDescriptor {
  name?: string;
  baseUrl?: string;
  contextWindow?: number;
  id: string;
  transport: Exclude<VoiceTransport, 'unsupported'>;
}

// 【補足】GET 系 API が返す音声設定の状態。`v: 1` はリテラル型で、レスポンス形式のバージョン番号。
export interface WorkspaceVoiceStatus {
  v: 1;
  workspaceCwd: string;
  enabled: boolean;
  mode: 'hold' | 'tap';
  language: string;
  voiceModel: string | null;
  availableVoiceModels: WorkspaceVoiceModelDescriptor[];
}

// 【補足】文字起こし要求の入力。RecordedVoiceAudio（音声データと MIME タイプ）を継承し、
// 使用モデル・設定・中断シグナル（AbortSignal）などを加えたもの。
export interface WorkspaceVoiceTranscriptionInput extends RecordedVoiceAudio {
  voiceModel: string;
  settings: LoadedSettings;
  workspaceCwd: string;
  env?: Readonly<Record<string, string | undefined>>;
  abortSignal?: AbortSignal;
}

export interface WorkspaceVoiceTranscriptionResult {
  text: string;
  model: string;
  transport: Exclude<VoiceTransport, 'unsupported'>;
}

// 【補足】設定更新要求。すべて省略可能で、指定されたキーだけを書き換える（部分更新）。
export interface WorkspaceVoiceStateUpdate {
  enabled?: boolean;
  mode?: VoiceMode;
  language?: string;
  voiceModel?: string;
}

export type WorkspaceVoiceSettingsWireScope = 'user' | 'workspace';

// 【補足】settings への 1 件の書き込み指示（スコープ・ドット区切りのキー・値）。
// このファイルでは書き込み内容を組み立てるだけで、実際の書き込みは呼び出し側が行う。
export interface WorkspaceVoiceSettingsWrite {
  scope: SettingScope;
  key: string;
  value: unknown;
}

// 【補足】HTTP ステータスコードと機械可読なエラーコード（例: 'unknown_voice_model'）を持つ例外。
// serve/acp-http/dispatch.ts などでこの情報を使って HTTP レスポンスに変換される。
export class WorkspaceVoiceError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'WorkspaceVoiceError';
    this.status = status;
    this.code = code;
  }
}

export function voiceSettingsScopeToWire(
  scope: SettingScope,
): WorkspaceVoiceSettingsWireScope {
  return scope === SettingScope.Workspace ? 'workspace' : 'user';
}

// 【補足】更新要求を settings 書き込み指示の配列へ変換する。
// - voiceModel は「モデル選択」と同じ永続化スコープ規則（getPersistScopeForModelSelection）に従う。
// - mode / language / enabled は getVoiceSettingsScope() で決めたスコープへ書く。
// - opts.scopeOverride があれば全項目そのスコープに書く（`??` は null/undefined のときだけ右辺を使う演算子）。
export function buildWorkspaceVoiceSettingsWrites(
  settings: LoadedSettings,
  update: WorkspaceVoiceStateUpdate,
  opts: { workspaceTrusted?: boolean; scopeOverride?: SettingScope } = {},
): WorkspaceVoiceSettingsWrite[] {
  const voiceSettingsScope =
    opts.scopeOverride ??
    getVoiceSettingsScope(settings, opts.workspaceTrusted);
  const writes: WorkspaceVoiceSettingsWrite[] = [];
  if (update.voiceModel !== undefined) {
    writes.push({
      scope: opts.scopeOverride ?? getPersistScopeForModelSelection(settings),
      key: 'voiceModel',
      value: update.voiceModel,
    });
  }
  if (update.mode !== undefined) {
    writes.push({
      scope: voiceSettingsScope,
      key: 'general.voice.mode',
      value: update.mode,
    });
  }
  if (update.language !== undefined) {
    writes.push({
      scope: voiceSettingsScope,
      key: 'general.voice.language',
      value: update.language,
    });
  }
  if (update.enabled !== undefined) {
    writes.push({
      scope: voiceSettingsScope,
      key: 'general.voice.enabled',
      value: update.enabled,
    });
  }
  return writes;
}

// 【補足】settings の modelProviders 設定から ModelsConfig（core のモデル設定管理クラス）を作る。
// 音声モデルの候補・API キー・baseUrl の解決元として使う。
export function createVoiceModelSource(
  settings: LoadedSettings,
): VoiceModelSource {
  return new ModelsConfig({
    modelProvidersConfig: settings.merged.modelProviders as
      | ModelProvidersConfig
      | undefined,
    providerProtocolConfig: settings.merged.providerProtocol,
  });
}

// 【補足】音声モデルとして選択できるモデル一覧を作る。
// 1. 設定済みモデルの id 出現回数を数え、重複 id（どれを指すか曖昧）は除外してデバッグログに出す。
// 2. isSelectableVoiceModel で ASR として使えるものに絞る。
// 3. 表示用の記述子へ変換する。baseUrl は publicProviderBaseUrl()（utils/acpModelUtils.ts）で
//    URL 内の認証情報・クエリ・フラグメントを除いた公開可能な形に変換する。条件付きスプレッド `...(cond ? {...} : {})`
//    で値があるプロパティだけを含める。
// 4. 型ガード付き filter で 'unsupported' を除き、戻り値の型を WorkspaceVoiceModelDescriptor[] に絞り込む。
export function listAvailableVoiceModels(
  settings: LoadedSettings,
): WorkspaceVoiceModelDescriptor[] {
  const models = createVoiceModelSource(settings).getAllConfiguredModels();
  const idCounts = new Map<string, number>();
  for (const model of models) {
    idCounts.set(model.id, (idCounts.get(model.id) ?? 0) + 1);
  }
  const duplicateIds = [...idCounts.entries()]
    .filter(([, count]) => count > 1)
    .map(([id]) => id);
  if (duplicateIds.length > 0) {
    debugLogger.debug(
      `Skipping duplicate voice model ids: ${duplicateIds.join(', ')}`,
    );
  }

  return models
    .filter((model) => (idCounts.get(model.id) ?? 0) === 1)
    .filter(isSelectableVoiceModel)
    .map((model) => ({
      id: model.id,
      ...(model.label ? { name: model.label } : {}),
      ...(model.baseUrl
        ? { baseUrl: publicProviderBaseUrl(model.baseUrl) }
        : {}),
      ...(model.contextWindowSize
        ? { contextWindow: model.contextWindowSize }
        : {}),
      transport: resolveVoiceTransport(model.id),
    }))
    .filter(
      (model): model is WorkspaceVoiceModelDescriptor =>
        model.transport !== 'unsupported',
    );
}

// 【補足】バッチ方式（'qwen-asr-chat'）で実際に使える音声モデルが 1 つでもあるかを返す。
// serve/server/serve-features.ts で、デーモンが音声機能を提供できるかの判定に使われる。
// 設定検証（API キー等）に失敗したモデルはスキップする。
export function hasConfiguredBatchVoiceTranscriptionModel(
  settings: LoadedSettings,
  opts: { env?: Readonly<Record<string, string | undefined>> } = {},
): boolean {
  for (const model of listAvailableVoiceModels(settings)) {
    if (model.transport !== 'qwen-asr-chat') {
      continue;
    }
    try {
      validateWorkspaceVoiceConfig(settings, model.id, opts);
      return true;
    } catch (err) {
      debugLogger.debug(
        `Skipping unavailable batch voice model '${model.id}': ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }
  return false;
}

// 【補足】現在の音声設定と利用可能モデル一覧をまとめて WorkspaceVoiceStatus を作る。
export function buildWorkspaceVoiceStatus(
  workspaceCwd: string,
  settings: LoadedSettings,
): WorkspaceVoiceStatus {
  return {
    v: 1,
    workspaceCwd,
    enabled: isVoiceEnabled(settings),
    mode: readVoiceMode(settings),
    language: readVoiceLanguage(settings),
    voiceModel: readVoiceModel(settings) ?? null,
    availableVoiceModels: listAvailableVoiceModels(settings),
  };
}

// 【補足】指定された音声モデル名が「設定済み・一意・ASR として選択可能」であることを検証する。
// 該当なし / 複数一致 / 非対応のそれぞれで、異なるエラーコードの WorkspaceVoiceError（400）を投げる。
export function validateWorkspaceVoiceModel(
  settings: LoadedSettings,
  voiceModel: string,
): WorkspaceVoiceModelDescriptor {
  const models = createVoiceModelSource(settings).getAllConfiguredModels();
  const matches = models.filter((model) => model.id === voiceModel);
  if (matches.length === 0) {
    throw new WorkspaceVoiceError(
      400,
      'unknown_voice_model',
      `Voice model '${voiceModel}' is not configured.`,
    );
  }
  if (matches.length > 1) {
    throw new WorkspaceVoiceError(
      400,
      'ambiguous_voice_model',
      `Voice model '${voiceModel}' is ambiguous.`,
    );
  }
  const [model] = matches;
  if (!model || !isSelectableVoiceModel(model)) {
    throw new WorkspaceVoiceError(
      400,
      'unsupported_voice_model',
      `Voice model '${voiceModel}' cannot be used for transcription.`,
    );
  }
  const transport = resolveVoiceTransport(model.id);
  if (transport === 'unsupported') {
    throw new WorkspaceVoiceError(
      400,
      'unsupported_voice_model',
      `Voice model '${voiceModel}' cannot be used for transcription.`,
    );
  }
  return { id: model.id, transport };
}

// 【補足】モデル検証に加え、実際の接続設定（baseUrl・API キーなど）が解決できるかを確認する。
// バッチ方式なら resolveVoiceTranscriptionConfig、リアルタイム方式なら resolveVoiceStreamConfig を試し、
// 失敗したら 'invalid_voice_model' として包み直す。
export function validateWorkspaceVoiceConfig(
  settings: LoadedSettings,
  voiceModel: string,
  opts: { env?: Readonly<Record<string, string | undefined>> } = {},
): WorkspaceVoiceModelDescriptor {
  const descriptor = validateWorkspaceVoiceModel(settings, voiceModel);
  try {
    const config = createVoiceModelSource(settings);
    if (descriptor.transport === 'qwen-asr-chat') {
      resolveVoiceTranscriptionConfig({
        config,
        settings,
        voiceModel,
        env: opts.env,
      });
    } else {
      resolveVoiceStreamConfig({
        config,
        settings,
        voiceModel,
        env: opts.env,
      });
    }
  } catch (err) {
    throw new WorkspaceVoiceError(
      400,
      'invalid_voice_model',
      err instanceof Error
        ? err.message
        : `Voice model '${voiceModel}' is not configured for transcription.`,
    );
  }
  return descriptor;
}

// 【補足】設定更新要求の妥当性を検証する（書き込み前に呼ぶ想定）。
// 1. 何も指定されていなければエラー。
// 2. 更新後の enabled / voiceModel を「更新値 ?? 現在値」で求める。
// 3. voiceModel が指定されていればそのモデルを検証する。
// 4. 更新後に無効なら以降の検証は不要。有効なら、モデルが必須で、その接続設定まで検証する。
export function validateWorkspaceVoiceState(
  settings: LoadedSettings,
  update: WorkspaceVoiceStateUpdate,
  opts: { env?: Readonly<Record<string, string | undefined>> } = {},
): void {
  if (
    update.enabled === undefined &&
    update.mode === undefined &&
    update.language === undefined &&
    update.voiceModel === undefined
  ) {
    throw new WorkspaceVoiceError(
      400,
      'invalid_voice_update',
      EMPTY_WORKSPACE_VOICE_UPDATE_ERROR,
    );
  }
  const nextEnabled = update.enabled ?? isVoiceEnabled(settings);
  const nextVoiceModel = update.voiceModel ?? readVoiceModel(settings);
  if (update.voiceModel) {
    validateWorkspaceVoiceModel(settings, update.voiceModel);
  }
  if (!nextEnabled) {
    return;
  }
  if (!nextVoiceModel) {
    throw new WorkspaceVoiceError(
      400,
      'voice_model_required',
      'A valid voiceModel is required before enabling voice.',
    );
  }
  validateWorkspaceVoiceConfig(settings, nextVoiceModel, opts);
}

// 【補足】録音済み音声を文字起こしする非同期関数（async は Promise を返す。Java の CompletableFuture に近い）。
// この HTTP エンドポイントはバッチ方式のみ対応で、リアルタイム方式のモデルは 400 エラーにする
// （リアルタイム方式は serve/voice/voice-ws.ts の WebSocket `/voice/stream` 経由で扱う）。
// abortSignal はクライアント切断時などに API 通信を中断するために転送される。
export async function transcribeWorkspaceVoiceAudio(
  input: WorkspaceVoiceTranscriptionInput,
): Promise<WorkspaceVoiceTranscriptionResult> {
  const descriptor = validateWorkspaceVoiceModel(
    input.settings,
    input.voiceModel,
  );
  if (descriptor.transport !== 'qwen-asr-chat') {
    throw new WorkspaceVoiceError(
      400,
      'unsupported_voice_model',
      `Voice model '${input.voiceModel}' requires realtime transcription, which is not supported by this daemon endpoint.`,
    );
  }
  const text = await transcribeVoiceAudio(
    { data: input.data, mimeType: input.mimeType },
    {
      config: createVoiceModelSource(input.settings),
      settings: input.settings,
      voiceModel: input.voiceModel,
      env: input.env,
      abortSignal: input.abortSignal,
    },
  );
  return {
    text,
    model: input.voiceModel,
    transport: descriptor.transport,
  };
}
