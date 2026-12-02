/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 音声入力（voice）機能の HTTP ルートを登録する。
//   - GET  /workspace/voice            : 音声設定の状態（有効/無効、モード、言語、モデル等）
//   - POST /workspace/voice            : 音声設定の更新（設定ファイルへ保存し、変更イベントを配信）
//   - POST /workspace/voice/transcribe : 音声バイナリを受け取り文字起こし（transcription）して結果を返す
//   - 上記の `/workspaces/:workspace/...` 版（WorkspaceRegistry 上の任意ワークスペース向け）
// 文字起こしは同時実行数に上限があり、「受付リース（admission lease）」で並行数を管理する
// （../voice/workspace-voice-coordinator.ts）。ワークスペース削除・デーモン停止時はリースの
// AbortSignal で処理中のリクエストを中断する。
// 設定・文字起こしの本体は packages/cli/src/services/voice-service.ts。
// 登録元: packages/cli/src/serve/server.ts の createServeApp()。parseWorkspaceVoiceUpdateParams は
// serve/acp-http/dispatch.ts（ACP over HTTP の経路）からも使われる。

import express, {
  type Application,
  type Request,
  type Response,
} from 'express';
import {
  loadSettings,
  SettingScope,
  type LoadedSettings,
} from '../../config/settings.js';
import { getWorkspaceTrustStatus } from '../../config/trustedFolders.js';
import {
  buildWorkspaceVoiceSettingsWrites,
  buildWorkspaceVoiceStatus,
  EMPTY_WORKSPACE_VOICE_UPDATE_ERROR,
  transcribeWorkspaceVoiceAudio,
  validateWorkspaceVoiceState,
  voiceSettingsScopeToWire,
  WorkspaceVoiceError,
  type WorkspaceVoiceStateUpdate,
  type WorkspaceVoiceSettingsWrite,
  type WorkspaceVoiceTranscriptionInput,
  type WorkspaceVoiceTranscriptionResult,
} from '../../services/voice-service.js';
import { sanitizeVoiceErrorMessage } from '../../services/voice-transcriber.js';
import {
  isVoiceEnabled,
  isVoiceMode,
  readVoiceModel,
} from '../../services/voice-settings.js';
import {
  MAX_VOICE_LANGUAGE_LENGTH,
  MAX_VOICE_MODEL_LENGTH,
} from '../validation-limits.js';
import { writeStderrLine } from '../../utils/stdioHelpers.js';
import {
  WorkspaceSettingsPartialPersistError,
  type WorkspaceSettingsWrite,
} from '../workspace-service/types.js';
import {
  isGenerationClosedError,
  requireTrustedWorkspaceRuntime,
  resolveManagedWorkspaceRuntimeFromParam,
  resolveWorkspaceRuntimeFromParam,
  sendGenerationClosedError,
} from '../workspace-route-runtime.js';
import type {
  VoiceAdmissionLease,
  VoiceAdmissionResult,
} from '../voice/workspace-voice-coordinator.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
// 【補足】文字起こし関数の型。テストで差し替えられるよう deps.transcribe として注入可能にしている。
type WorkspaceVoiceTranscriber = (
  input: WorkspaceVoiceTranscriptionInput,
) => Promise<WorkspaceVoiceTranscriptionResult>;

// 【補足】設定を 1 件ずつ保存する関数の型（【推測】旧来の経路）。PersistSettings は複数件をまとめて保存する。
// server.ts からは両方とも（未注入なら undefined のまま）渡され、persistSettings があればそちらが
// 優先される（persistVoiceUpdate 参照）。どちらも無ければ設定更新は 501。
type PersistSetting = (
  workspace: string,
  scope: SettingScope,
  key: string,
  value: unknown,
  assertGenerationOpen?: () => void,
) => Promise<void | LoadedSettings>;

type PersistSettings = (
  workspace: string,
  writes: WorkspaceSettingsWrite[],
  assertGenerationOpen?: () => void,
) => Promise<void>;

// 【補足】単一ワークスペース分のルート処理に必要な依存。primary 版ではそのまま渡され、
// qualified 版では createRuntimeVoiceDeps() がランタイムごとに組み立てる。主な項目:
//   - broadcastSettingsChanged: 設定変更を接続中クライアントへ通知する（SSE イベント等）
//   - env: 文字起こし・設定読み込みに使う環境変数（ランタイム固有の env オーバーレイ）
//   - scopeOverride: 保存先スコープを強制する（qualified 版では Workspace 固定）
//   - acquireVoiceLease: 文字起こしの受付リースを取得する（同時実行数制御）
//   - isWorkspaceTrusted: 信頼状態。未信頼ならワークスペース設定を読まない
export interface WorkspaceVoiceRouteDeps {
  boundWorkspace: string;
  mutate: (opts?: { strict?: boolean }) => import('express').RequestHandler;
  safeBody: (req: Request) => Record<string, unknown>;
  persistSetting?: PersistSetting;
  persistSettings?: PersistSettings;
  broadcastSettingsChanged: (
    key: string,
    value: unknown,
    scope: string,
    clientId: string | undefined,
  ) => void;
  parseAndValidateClientId: (
    req: Request,
    res: Response,
  ) => string | undefined | null;
  env?: Readonly<Record<string, string | undefined>>;
  scopeOverride?: SettingScope;
  acquireVoiceLease?: () => VoiceAdmissionResult;
  transcribe?: WorkspaceVoiceTranscriber;
  isWorkspaceTrusted?: () => boolean;
  captureGenerationAssertion?: () => (() => void) | undefined;
}

// 【補足】qualified 版の依存。`WorkspaceVoiceRouteDeps['mutate']` はインデックスアクセス型で、
// 別インターフェースのプロパティ型を再利用している。ランタイムごとに異なるもの（リース取得、clientId 検証）は
// runtime を引数に取る関数として受け取る。
export interface WorkspaceQualifiedVoiceRouteDeps {
  workspaceRegistry: WorkspaceRegistry;
  mutate: WorkspaceVoiceRouteDeps['mutate'];
  safeBody: WorkspaceVoiceRouteDeps['safeBody'];
  persistSetting?: PersistSetting;
  persistSettings?: PersistSettings;
  transcribe?: WorkspaceVoiceTranscriber;
  acquireVoiceLease: (runtime: WorkspaceRuntime) => VoiceAdmissionResult;
  parseAndValidateClientId: (
    req: Request,
    res: Response,
    runtime: WorkspaceRuntime,
  ) => string | undefined | null;
  invalidateServeFeaturesCache: () => void;
}

// 【補足】音声サービス由来の既知エラー（WorkspaceVoiceError）なら、その status/code で応答して true を返す。
// それ以外は false を返し、呼び出し側の処理に任せる。
function sendVoiceError(res: Response, err: unknown): boolean {
  if (err instanceof WorkspaceVoiceError) {
    res.status(err.status).json({ error: err.message, code: err.code });
    return true;
  }
  return false;
}

// 【補足】保存済みの 1 件の設定変更をクライアントへ通知する。通知失敗は保存結果に影響させず、
// stderr にログを出すだけにする（例外を握りつぶす）。
function broadcastVoiceWrite(
  deps: WorkspaceVoiceRouteDeps,
  write: WorkspaceVoiceSettingsWrite,
  clientId: string | undefined,
): void {
  try {
    deps.broadcastSettingsChanged(
      write.key,
      write.value,
      voiceSettingsScopeToWire(write.scope),
      clientId,
    );
  } catch (err) {
    writeStderrLine(
      `qwen serve: POST /workspace/voice broadcast error (key=${write.key}, scope=${voiceSettingsScopeToWire(write.scope)}): ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
}

// 【補足】音声設定更新の body を検証して WorkspaceVoiceStateUpdate に変換する。
// 戻り値はユニオン型で、成功時は更新内容、失敗時は `{ error, code }`。呼び出し側は
// `'error' in parsed` で判別する（Java なら Result 型や例外で表すところ）。
// 各フィールドは任意だが、指定された場合は型・長さを検証する:
//   enabled: boolean / mode: 'hold'（押している間録音）| 'tap'（タップで開始・停止）/
//   language: 文字列（trim 後に上限チェック）/ voiceModel: 空でない文字列（trim 後に上限チェック）。
// 1 つも指定が無ければエラー。HTTP ルートと ACP dispatch（acp-http/dispatch.ts）の両方から使われる。
export function parseWorkspaceVoiceUpdateParams(
  body: Record<string, unknown>,
): WorkspaceVoiceStateUpdate | { error: string; code: string } {
  const parsed: WorkspaceVoiceStateUpdate = {};
  if ('enabled' in body) {
    if (typeof body['enabled'] !== 'boolean') {
      return { error: '`enabled` must be a boolean', code: 'invalid_enabled' };
    }
    parsed.enabled = body['enabled'];
  }
  if ('mode' in body) {
    if (!isVoiceMode(body['mode'])) {
      return {
        error: '`mode` must be either "hold" or "tap"',
        code: 'invalid_voice_mode',
      };
    }
    parsed.mode = body['mode'];
  }
  if ('language' in body) {
    if (typeof body['language'] !== 'string') {
      return {
        error: '`language` must be a string',
        code: 'invalid_voice_language',
      };
    }
    const language = body['language'].trim();
    if (language.length > MAX_VOICE_LANGUAGE_LENGTH) {
      return {
        error: `\`language\` exceeds the ${MAX_VOICE_LANGUAGE_LENGTH}-character limit`,
        code: 'invalid_voice_language',
      };
    }
    parsed.language = language;
  }
  if ('voiceModel' in body) {
    if (typeof body['voiceModel'] !== 'string') {
      return {
        error: '`voiceModel` must be a non-empty string',
        code: 'invalid_voice_model',
      };
    }
    const voiceModel = body['voiceModel'].trim();
    if (!voiceModel) {
      return {
        error: '`voiceModel` must be a non-empty string',
        code: 'invalid_voice_model',
      };
    }
    if (voiceModel.length > MAX_VOICE_MODEL_LENGTH) {
      return {
        error: `\`voiceModel\` exceeds the ${MAX_VOICE_MODEL_LENGTH}-character limit`,
        code: 'invalid_voice_model',
      };
    }
    parsed.voiceModel = voiceModel;
  }
  if (Object.keys(parsed).length === 0) {
    return {
      error: EMPTY_WORKSPACE_VOICE_UPDATE_ERROR,
      code: 'invalid_voice_update',
    };
  }
  return parsed;
}

// 【補足】検証済みの更新内容を設定ファイルへ保存し、保存できた分だけクライアントへ通知する。
// 1. buildWorkspaceVoiceSettingsWrites() で（キー, 値, スコープ）の書き込みリストを作る。
// 2a. persistSettings がある場合: まとめて保存。一部だけ保存されて失敗した場合
//     （WorkspaceSettingsPartialPersistError）は、確定済み分（committedWrites）だけ通知してから再スロー。
// 2b. persistSetting しか無い場合: 1 件ずつ保存し、途中で失敗したらそれまでの確定分を通知し、
//     PartialPersistError に包んで投げる。世代クローズのエラーはそのまま再スローする。
// 「実際に保存されたものだけを通知する」ことで、クライアント表示と設定ファイルの不整合を防ぐ。
async function persistVoiceUpdate(
  deps: WorkspaceVoiceRouteDeps,
  settings: LoadedSettings,
  update: WorkspaceVoiceStateUpdate,
  clientId: string | undefined,
  workspaceTrusted: boolean,
  assertGenerationOpen: (() => void) | undefined,
): Promise<void> {
  if (!deps.persistSettings && !deps.persistSetting) {
    throw new Error('workspace voice settings persistence is not available');
  }
  const writes = buildWorkspaceVoiceSettingsWrites(settings, update, {
    workspaceTrusted,
    ...(deps.scopeOverride ? { scopeOverride: deps.scopeOverride } : {}),
  });

  if (deps.persistSettings) {
    try {
      if (assertGenerationOpen) {
        await deps.persistSettings(
          deps.boundWorkspace,
          writes,
          assertGenerationOpen,
        );
      } else {
        await deps.persistSettings(deps.boundWorkspace, writes);
      }
    } catch (err) {
      if (err instanceof WorkspaceSettingsPartialPersistError) {
        assertGenerationOpen?.();
        for (const write of err.committedWrites) {
          broadcastVoiceWrite(deps, write, clientId);
        }
      }
      throw err;
    }
    assertGenerationOpen?.();
    for (const write of writes) {
      broadcastVoiceWrite(deps, write, clientId);
    }
  } else {
    const committed: WorkspaceVoiceSettingsWrite[] = [];
    for (const write of writes) {
      // 【補足】`deps.persistSetting!` の `!` は非 null アサーション。関数冒頭のチェックで
      // persistSettings も persistSetting も無いケースは除外済みなので、この分岐では必ず存在する。
      try {
        if (assertGenerationOpen) {
          await deps.persistSetting!(
            deps.boundWorkspace,
            write.scope,
            write.key,
            write.value,
            assertGenerationOpen,
          );
        } else {
          await deps.persistSetting!(
            deps.boundWorkspace,
            write.scope,
            write.key,
            write.value,
          );
        }
        assertGenerationOpen?.();
      } catch (err) {
        if (isGenerationClosedError(err)) throw err;
        writeStderrLine(
          `qwen serve: POST /workspace/voice partial persist error (workspace=${deps.boundWorkspace}, committed=${committed.length}/${writes.length}, failedKey=${write.key}, failedScope=${voiceSettingsScopeToWire(write.scope)}): ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        for (const committedWrite of committed) {
          broadcastVoiceWrite(deps, committedWrite, clientId);
        }
        throw new WorkspaceSettingsPartialPersistError(
          `Voice settings partial persist failed: committed=${committed.length}/${writes.length}`,
          committed,
          err,
        );
      }
      committed.push(write);
    }
    for (const write of committed) {
      broadcastVoiceWrite(deps, write, clientId);
    }
  }
}

// 【補足】Content-Type から `; charset=...` 等のパラメータを除き、小文字化したメディアタイプだけを返す。
function normalizeContentType(req: Request): string | undefined {
  return req.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
}

// 【補足】クライアント側の中断（リクエスト 'aborted'、またはレスポンス完了前の接続 'close'）で
// abort される AbortSignal を作る。文字起こし API 呼び出しを無駄に続けないために使う。
function requestAbortSignal(req: Request, res: Response): AbortSignal {
  const controller = new AbortController();
  const abort = () => controller.abort();
  req.once('aborted', abort);
  res.once('close', () => {
    if (!res.writableEnded) abort();
  });
  return controller.signal;
}

// 【補足】音声設定を含む設定を読み込む。
//   - env が注入されている（ランタイム固有 env がある）場合: .env の読み込みは行わず、
//     未信頼ならワークスペース設定も読まない。
//   - そうでない場合: 未信頼なら .env もワークスペース設定も読まない（未信頼フォルダーの内容を使わないため）。
//     consumeCorruptionEnvVars: 親プロセスから引き継いだ「ワークスペース設定破損」マーカーの環境変数を
//     読んで消費する（config/settings.ts の readSettingsLayers 参照）。
function loadVoiceSettings(deps: WorkspaceVoiceRouteDeps): LoadedSettings {
  const workspaceTrusted = deps.isWorkspaceTrusted?.();
  return loadSettings(
    deps.boundWorkspace,
    deps.env
      ? {
          skipLoadEnvironment: true,
          skipWorkspaceSettings: workspaceTrusted === false,
          workspaceTrusted,
        }
      : {
          consumeCorruptionEnvVars: true,
          skipLoadEnvironment: workspaceTrusted === false,
          skipWorkspaceSettings: workspaceTrusted === false,
          workspaceTrusted,
        },
  );
}

// 【補足】1 リクエスト分の受付リースの状態。req オブジェクトに後付けプロパティとして保持し、
// ミドルウェア間（受付 → body パース → 文字起こし）で受け渡す。
//   - operationStarted: 文字起こし本体が始まったか。始まる前にレスポンスが終われば自動でリースを返却する。
//   - release: 二重返却を防ぐ冪等（idempotent）な返却関数。
interface VoiceAdmissionState {
  lease: VoiceAdmissionLease;
  operationStarted: boolean;
  release: () => void;
}

// 【補足】Express の Request 型には voiceAdmissionState が無いので、型アサーション（as）で読み書きする。
function admissionState(req: Request): VoiceAdmissionState | undefined {
  return (req as { voiceAdmissionState?: VoiceAdmissionState })
    .voiceAdmissionState;
}

function admissionLease(req: Request): VoiceAdmissionLease | undefined {
  return admissionState(req)?.lease;
}

// 【補足】文字起こしの受付リースを取得して req に取り付ける。戻り値 true = 続行可、false = 応答送信済み。
//   - acquireVoiceLease が無い（リース管理なし）→ そのまま続行
//   - 拒否: 'draining'（ワークスペース削除中）→ 503 workspace_draining、
//           'capacity'（同時実行数上限）→ 503 voice_capacity_exceeded（Retry-After: 5 秒）
//   - 許可: 文字起こし開始前にレスポンスが終了/切断したら自動返却するリスナーを登録する。
//     開始後の返却は handleVoiceTranscription() の finally で行う。
function installAdmissionLease(
  req: Request,
  res: Response,
  deps: WorkspaceVoiceRouteDeps,
): boolean {
  const result = deps.acquireVoiceLease?.();
  if (!result) return true;
  if (result.kind === 'rejected') {
    if (result.reason === 'draining') {
      sendWorkspaceDraining(res);
    } else {
      res.set('Retry-After', '5').status(503).json({
        error: 'Too many voice sessions in progress; try again shortly.',
        code: 'voice_capacity_exceeded',
      });
    }
    return false;
  }
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    result.lease.release();
  };
  const state: VoiceAdmissionState = {
    lease: result.lease,
    operationStarted: false,
    release,
  };
  (req as { voiceAdmissionState?: VoiceAdmissionState }).voiceAdmissionState =
    state;
  const releaseBeforeOperation = () => {
    if (!state.operationStarted) release();
  };
  res.once('finish', releaseBeforeOperation);
  res.once('close', releaseBeforeOperation);
  return true;
}

// 【補足】文字起こし本体の開始を記録し、以後のリース返却責任を呼び出し側へ移す（返却関数を返す）。
function beginVoiceOperation(req: Request): (() => void) | undefined {
  const state = admissionState(req);
  if (!state) return;
  state.operationStarted = true;
  return state.release;
}

// 【補足】クライアント中断とリース中断（ワークスペース削除・デーモン停止・信頼再設定）の
// どちらでも abort される合成シグナル。AbortSignal.any() は複数シグナルの OR を作る（Node.js 20+）。
function combinedAbortSignal(req: Request, res: Response): AbortSignal {
  const requestSignal = requestAbortSignal(req, res);
  const leaseSignal = admissionLease(req)?.signal;
  return leaseSignal
    ? AbortSignal.any([requestSignal, leaseSignal])
    : requestSignal;
}

function sendWorkspaceDraining(res: Response): void {
  res.set('Retry-After', '5').status(503).json({
    error: 'Workspace runtime is being removed',
    code: 'workspace_draining',
  });
}

// 【補足】戻り値型 `contentType is string` は型ガード（type guard）。true を返した後の呼び出し側では
// contentType が string 型に絞り込まれる（Java の instanceof パターンマッチに近い効果）。
// 受け付けるのは audio/* と application/octet-stream のみ。
function isSupportedAudioContentType(
  contentType: string | undefined,
): contentType is string {
  return (
    typeof contentType === 'string' &&
    (contentType.startsWith('audio/') ||
      contentType === 'application/octet-stream')
  );
}

// 【補足】express.raw() がパースしたバイナリ body を Uint8Array として取り出す。
// Buffer は Uint8Array のサブクラスなのでそのまま返し、他の TypedArray/DataView はバイト範囲を共有する
// Uint8Array ビューに変換する（コピーしない）。バイナリでなければ undefined。
function readBinaryBody(req: Request): Uint8Array | undefined {
  const body = req.body as unknown;
  if (body instanceof Uint8Array || Buffer.isBuffer(body)) {
    return body as Uint8Array;
  }
  if (ArrayBuffer.isView(body)) {
    return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  }
  return undefined;
}

function sendUnsupportedVoiceContentType(res: Response): void {
  res.status(415).json({
    error:
      'Content-Type must be audio/* or application/octet-stream for voice transcription',
    code: 'unsupported_voice_content_type',
  });
}

// 【補足】GET voice の処理本体。世代チェック後、設定を読み込んで音声状態を返す。
// 想定外のエラーは内部メッセージを返さず stderr に記録して 500。
function handleVoiceStatus(
  res: Response,
  deps: WorkspaceVoiceRouteDeps,
  route: string,
): void {
  try {
    // 【補足】`?.()?.()` は「検査関数を捕捉する関数があれば呼び、返った検査関数があればさらに呼ぶ」。
    deps.captureGenerationAssertion?.()?.();
    res
      .status(200)
      .json(
        buildWorkspaceVoiceStatus(deps.boundWorkspace, loadVoiceSettings(deps)),
      );
  } catch (err) {
    if (sendGenerationClosedError(res, err)) return;
    writeStderrLine(
      `qwen serve: ${route} error: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    res.status(500).json({
      error: 'Failed to load voice settings',
      code: 'internal_error',
    });
  }
}

// 【補足】POST voice（設定更新）の処理本体。手順:
// 1. 保存手段が無ければ 501。
// 2. 世代チェック → body を parseWorkspaceVoiceUpdateParams で検証（失敗は 400）。
// 3. 現在の設定に対して更新後の状態が妥当か validateWorkspaceVoiceState で検証（例: モデルが選択可能か）。
// 4. clientId を検証し、信頼状態を決定（deps の関数が無ければ trustedFolders から判定）。
// 5. persistVoiceUpdate で保存・通知（失敗は 500 persist_error）。
// 6. 設定を読み直して最新状態を 200 で返す（保存後の読み直し失敗は別メッセージの 500）。
async function handleVoiceUpdate(
  req: Request,
  res: Response,
  deps: WorkspaceVoiceRouteDeps,
  route: string,
): Promise<void> {
  if (!deps.persistSettings && !deps.persistSetting) {
    res.status(501).json({
      error: 'Workspace voice settings persistence is not available',
      code: 'not_implemented',
    });
    return;
  }
  const assertGenerationOpen = deps.captureGenerationAssertion?.();
  assertGenerationOpen?.();
  const parsed = parseWorkspaceVoiceUpdateParams(deps.safeBody(req));
  if ('error' in parsed) {
    res.status(400).json(parsed);
    return;
  }
  const settings = loadVoiceSettings(deps);
  try {
    validateWorkspaceVoiceState(settings, parsed, { env: deps.env });
  } catch (err) {
    if (sendVoiceError(res, err)) return;
    throw err;
  }
  const clientId = deps.parseAndValidateClientId(req, res);
  if (clientId === null) return;
  try {
    const workspaceTrusted =
      deps.isWorkspaceTrusted?.() ??
      getWorkspaceTrustStatus(settings.merged, deps.boundWorkspace).effective
        .state === 'trusted';
    await persistVoiceUpdate(
      deps,
      settings,
      parsed,
      clientId,
      workspaceTrusted,
      assertGenerationOpen,
    );
  } catch (err) {
    if (sendGenerationClosedError(res, err)) return;
    writeStderrLine(
      `qwen serve: ${route} persist error (workspace=${deps.boundWorkspace}): ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    res.status(500).json({
      error: 'Failed to persist voice settings',
      code: 'persist_error',
    });
    return;
  }
  try {
    assertGenerationOpen?.();
    res
      .status(200)
      .json(
        buildWorkspaceVoiceStatus(deps.boundWorkspace, loadVoiceSettings(deps)),
      );
  } catch (err) {
    if (sendGenerationClosedError(res, err)) return;
    writeStderrLine(
      `qwen serve: ${route} reload error after persist (workspace=${deps.boundWorkspace}): ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    res.status(500).json({
      error: 'Voice settings persisted but failed to reload',
      code: 'internal_error',
    });
  }
}

// 【補足】POST voice/transcribe（文字起こし）の処理本体。body パース後に呼ばれる。手順:
// 1. Content-Type 確認（415）、リースが既に中断されていれば 503 draining。
// 2. clientId 検証、音声データが空なら 400。
// 3. 設定で音声機能が無効なら 403 voice_disabled。
// 4. 使用モデル = `?voiceModel=` クエリ（trim・長さ検証）> 設定の voiceModel。どちらも無ければ 400。
// 5. beginVoiceOperation でリース返却責任を引き取り、文字起こしを実行（finally で必ず返却）。
//    中断シグナルはクライアント切断とリース中断の合成。
// 6. 実行後にリースが中断されていたら結果を捨てて 503（削除中ワークスペースの結果を返さない）。
// 7. 成功時は `{ v: 1, ...result }`。失敗時は既知エラーならその status、それ以外は
//    エラーメッセージを sanitize（秘密情報除去）してログに出し 502。
async function handleVoiceTranscription(
  req: Request,
  res: Response,
  deps: WorkspaceVoiceRouteDeps,
  route: string,
): Promise<void> {
  const contentType = normalizeContentType(req);
  if (!isSupportedAudioContentType(contentType)) {
    sendUnsupportedVoiceContentType(res);
    return;
  }
  if (admissionLease(req)?.signal.aborted) {
    sendWorkspaceDraining(res);
    return;
  }
  const clientId = deps.parseAndValidateClientId(req, res);
  if (clientId === null) return;
  const data = readBinaryBody(req);
  if (!data || data.byteLength === 0) {
    res.status(400).json({
      error: 'Voice audio body must be non-empty binary data',
      code: 'invalid_voice_audio',
    });
    return;
  }
  const settings = loadVoiceSettings(deps);
  if (!isVoiceEnabled(settings)) {
    res.status(403).json({
      error: 'Voice transcription is disabled for this workspace',
      code: 'voice_disabled',
    });
    return;
  }
  const queryVoiceModel = req.query['voiceModel'];
  if (queryVoiceModel !== undefined && typeof queryVoiceModel !== 'string') {
    res.status(400).json({
      error: '`voiceModel` query parameter must be a string',
      code: 'invalid_voice_model',
    });
    return;
  }
  const requestedVoiceModel =
    typeof queryVoiceModel === 'string' ? queryVoiceModel.trim() : '';
  if (
    requestedVoiceModel &&
    requestedVoiceModel.length > MAX_VOICE_MODEL_LENGTH
  ) {
    res.status(400).json({
      error: `\`voiceModel\` exceeds the ${MAX_VOICE_MODEL_LENGTH}-character limit`,
      code: 'invalid_voice_model',
    });
    return;
  }
  const voiceModel = requestedVoiceModel || readVoiceModel(settings);
  if (!voiceModel) {
    res.status(400).json({
      error: 'A valid voiceModel is required before transcription.',
      code: 'voice_model_required',
    });
    return;
  }
  try {
    const releaseOperation = beginVoiceOperation(req);
    let result: WorkspaceVoiceTranscriptionResult;
    try {
      result = await (deps.transcribe ?? transcribeWorkspaceVoiceAudio)({
        data,
        mimeType: contentType,
        voiceModel,
        settings,
        workspaceCwd: deps.boundWorkspace,
        env: deps.env,
        abortSignal: combinedAbortSignal(req, res),
      });
    } finally {
      releaseOperation?.();
    }
    if (admissionLease(req)?.signal.aborted) {
      sendWorkspaceDraining(res);
      return;
    }
    res.status(200).json({ v: 1, ...result });
  } catch (err) {
    if (admissionLease(req)?.signal.aborted) {
      sendWorkspaceDraining(res);
      return;
    }
    if (sendVoiceError(res, err)) return;
    const message = sanitizeVoiceErrorMessage(
      err instanceof Error ? err.message : String(err),
    );
    writeStderrLine(
      `qwen serve: ${route} error (workspace=${deps.boundWorkspace}): ${message}`,
    );
    res.status(502).json({
      error: 'Voice transcription failed',
      code: 'voice_transcription_failed',
    });
  }
}

// 【補足】body パースより前に実行する受付処理。Content-Type が不正なら 415、
// 問題なければ受付リースを取得する。最大 10MB の音声を読み込む前に弾くことで無駄な受信を避ける。
function admitVoiceTranscription(
  req: Request,
  res: Response,
  deps: WorkspaceVoiceRouteDeps,
): boolean {
  if (!isSupportedAudioContentType(normalizeContentType(req))) {
    sendUnsupportedVoiceContentType(res);
    return false;
  }
  return installAdmissionLease(req, res, deps);
}

// 【補足】音声用の body パーサー（ミドルウェア）。express.raw() で最大 10MB のバイナリを読み込むが、
// 読み込み中にリースが中断された場合（ワークスペース削除中など）は:
//   1. まだ応答していなければ 503 workspace_draining を返す
//   2. レスポンス送信完了後に req.destroy() で受信中の接続を破棄し、残りのアップロードを受け取らない
// パース完了時にも中断を確認し、中断済みなら next() を呼ばずに打ち切る。
// `{ once: true }` のリスナーはパース完了時に removeEventListener で確実に外す（リーク防止）。
function voiceAudioBodyParser(): import('express').RequestHandler {
  const parse = express.raw({
    type: (req) =>
      isSupportedAudioContentType(
        req.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase(),
      ),
    limit: '10mb',
  });
  return (req, res, next) => {
    const signal = admissionLease(req)?.signal;
    let aborted = signal?.aborted === true;
    const onAbort = () => {
      aborted = true;
      if (!res.headersSent) sendWorkspaceDraining(res);
      const destroyRequest = () => {
        if (!req.destroyed) req.destroy();
      };
      if (res.writableFinished) destroyRequest();
      else {
        res.once('finish', destroyRequest);
        res.once('close', destroyRequest);
      }
    };
    if (aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    parse(req, res, (err) => {
      signal?.removeEventListener('abort', onAbort);
      if (aborted || signal?.aborted) {
        if (!res.headersSent) sendWorkspaceDraining(res);
        return;
      }
      next(err);
    });
  };
}

// 【補足】primary ワークスペース向けの音声ルートを登録する。
// transcribe はミドルウェアを 4 段つなぐ: 認可（strict mutate）→ 受付（Content-Type 確認とリース取得）→
// 音声 body パース → 文字起こし本体。Express では各段が next() を呼ぶと次の段へ進む。
export function registerWorkspaceVoiceRoutes(
  app: Application,
  deps: WorkspaceVoiceRouteDeps,
): void {
  app.get('/workspace/voice', (_req: Request, res: Response) =>
    handleVoiceStatus(res, deps, 'GET /workspace/voice'),
  );

  app.post(
    '/workspace/voice',
    deps.mutate({ strict: true }),
    async (req: Request, res: Response) => {
      await handleVoiceUpdate(req, res, deps, 'POST /workspace/voice');
    },
  );

  app.post(
    '/workspace/voice/transcribe',
    deps.mutate({ strict: true }),
    (req: Request, res: Response, next: import('express').NextFunction) => {
      if (admitVoiceTranscription(req, res, deps)) next();
    },
    voiceAudioBodyParser(),
    async (req: Request, res: Response) => {
      await handleVoiceTranscription(
        req,
        res,
        deps,
        'POST /workspace/voice/transcribe',
      );
    },
  );
}

// 【補足】解決済みランタイムから WorkspaceVoiceRouteDeps を組み立てるアダプター。
// これにより primary 版と同じ処理関数（handleVoice*）を qualified 版でも再利用できる。
//   - env: ランタイムが env オーバーレイ方式（runtime-overlay）なら実効 env（無ければ空オブジェクト）を使い、
//     親プロセス方式なら effectiveEnv があればそれを使う（無ければ env を渡さず process.env 経由の既定動作）。
//   - 保存スコープは Workspace 固定、信頼状態・世代チェックはランタイムのものを使う。
//   - 設定変更通知はランタイムの bridge 経由で 'settings_changed' イベントを配信し、
//     primary ランタイムならデーモンの機能キャッシュ（serve features）も無効化する。
function createRuntimeVoiceDeps(
  runtime: WorkspaceRuntime,
  deps: WorkspaceQualifiedVoiceRouteDeps,
): WorkspaceVoiceRouteDeps {
  const env =
    runtime.env.mode === 'runtime-overlay'
      ? (runtime.env.effectiveEnv ?? {})
      : runtime.env.effectiveEnv;
  return {
    boundWorkspace: runtime.workspaceCwd,
    mutate: deps.mutate,
    safeBody: deps.safeBody,
    persistSetting: deps.persistSetting,
    persistSettings: deps.persistSettings,
    transcribe: deps.transcribe,
    ...(env ? { env } : {}),
    scopeOverride: SettingScope.Workspace,
    acquireVoiceLease: () => deps.acquireVoiceLease(runtime),
    isWorkspaceTrusted: () => runtime.trusted,
    captureGenerationAssertion: () => {
      const guard = runtime.generationGuard;
      return guard ? () => guard.assertOpen() : undefined;
    },
    broadcastSettingsChanged: (key, value, scope, clientId) => {
      if (runtime.primary) deps.invalidateServeFeaturesCache();
      runtime.bridge.publishWorkspaceEvent({
        type: 'settings_changed',
        data: { key, value, scope },
        originatorClientId: clientId,
      });
    },
    parseAndValidateClientId: (req, res) =>
      deps.parseAndValidateClientId(req, res, runtime),
  };
}

// 【補足】受付ミドルウェアで解決した deps を後段のハンドラーへ渡すため、Request を拡張した交差型。
type QualifiedVoiceRequest = Request & {
  voiceRouteDeps?: WorkspaceVoiceRouteDeps;
};

// 【補足】`:workspace` からランタイムを解決し、信頼済みであれば deps を作って返す（失敗時は応答送信済みで undefined）。
// includeDraining=true（transcribe で使用）の場合は、削除中（draining）のワークスペースも解決対象にする。
// 【推測】draining 中でも解決したうえで、受付リースの拒否理由 'draining' として一貫した 503 を返すため。
function resolveQualifiedVoiceTarget(
  req: Request,
  res: Response,
  deps: WorkspaceQualifiedVoiceRouteDeps,
  includeDraining = false,
): WorkspaceVoiceRouteDeps | undefined {
  const runtime = includeDraining
    ? resolveManagedWorkspaceRuntimeFromParam(deps.workspaceRegistry, req, res)
    : resolveWorkspaceRuntimeFromParam(deps.workspaceRegistry, req, res);
  if (!runtime || !requireTrustedWorkspaceRuntime(runtime, res)) return;
  return createRuntimeVoiceDeps(runtime, deps);
}

// 【補足】workspace-qualified 版（`/workspaces/:workspace/voice...`）の音声ルートを登録する。
// 各リクエストでランタイムを解決し、createRuntimeVoiceDeps で作った deps を共通ハンドラーに渡す。
export function registerWorkspaceQualifiedVoiceRoutes(
  app: Application,
  deps: WorkspaceQualifiedVoiceRouteDeps,
): void {
  app.get('/workspaces/:workspace/voice', (req: Request, res: Response) => {
    const target = resolveQualifiedVoiceTarget(req, res, deps);
    if (!target) return;
    handleVoiceStatus(res, target, 'GET /workspaces/:workspace/voice');
  });

  app.post(
    '/workspaces/:workspace/voice',
    deps.mutate({ strict: true }),
    async (req: Request, res: Response) => {
      const target = resolveQualifiedVoiceTarget(req, res, deps);
      if (!target) return;
      await handleVoiceUpdate(
        req,
        res,
        target,
        'POST /workspaces/:workspace/voice',
      );
    },
  );

  app.post(
    '/workspaces/:workspace/voice/transcribe',
    deps.mutate({ strict: true }),
    (
      req: QualifiedVoiceRequest,
      res: Response,
      next: import('express').NextFunction,
    ) => {
      const target = resolveQualifiedVoiceTarget(req, res, deps, true);
      if (!target) return;
      req.voiceRouteDeps = target;
      if (admitVoiceTranscription(req, res, target)) next();
    },
    voiceAudioBodyParser(),
    async (req: QualifiedVoiceRequest, res: Response) => {
      const target = req.voiceRouteDeps;
      if (!target) return;
      await handleVoiceTranscription(
        req,
        res,
        target,
        'POST /workspaces/:workspace/voice/transcribe',
      );
    },
  );
}
