/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Turn, LlmEventType } from '@qwen-code/qwen-code-core/core/turn.js';
import {
  runModelRound,
  type ModelRoundSource,
} from '@qwen-code/qwen-code-core/core/agent-loop.js';
import { parseAndFormatApiError } from '@qwen-code/qwen-code-core/utils/errorParsing.js';
import { getErrorStatus } from '@qwen-code/qwen-code-core/utils/errors.js';
import {
  LlmRequestPreparationError,
  llmPreparedProviderPin,
  type LlmPreparedRequest,
  type LlmPreparedRequestCallback,
} from '@qwen-code/qwen-code-core/core/llm-chat.js';
import type { HostedModelRequest } from './hosted-model-recovery.js';
import type { HostedModelSelection } from './hosted-model-selection.js';
import type { PublicChildModelRoute } from '@qwen-code/qwen-code-core/managed-runtime/managed-child-operations.js';
import { HOSTED_MODEL_REQUEST_BYTES } from '@qwen-code/qwen-code-core/managed-runtime/hosted-recovery-records.js';
import { captureManagedContext } from '@qwen-code/qwen-code-core/managed-runtime/managed-context-snapshot.js';

import type { Content, Part } from '@google/genai';
import { classifyAction } from '@qwen-code/qwen-code-core/permissions/classifier.js';
import type { ClassifierResult } from '@qwen-code/qwen-code-core/permissions/classifier.js';
import type { HostedLoopClassifier } from './hosted-loop-session.js';
import { createHash, randomUUID } from 'node:crypto';
import {
  runWithRuntimeContentGenerator,
  type RuntimeContentGeneratorView,
} from '@qwen-code/qwen-code-core/agents/runtime/agent-context.js';
import { SendMessageType } from '@qwen-code/qwen-code-core/core/client.js';
import { ToolNames } from '@qwen-code/qwen-code-core/tools/tool-names.js';
import { DEFAULT_TOOL_OUTPUT_BATCH_BUDGET } from '@qwen-code/qwen-code-core/config/config.js';
import type { ToolCallRequestInfo } from '@qwen-code/qwen-code-core/core/turn.js';
import type {
  ChatRecord,
  ChatCompressionRecordPayload,
} from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import {
  filterHostedTurnHistory,
  normalizeHostedTurnRecords,
} from './hosted-turn-history.js';
import { buildSessionHistoryFromConversation } from '@qwen-code/qwen-code-core/services/session-api-history.js';
import { loadCliConfig, type CliArgs } from '../config/config.js';
import type { HostedMemorySession } from './hosted-memory-session.js';
import type { HostedModelConfigReader } from './hosted-model-config.js';
import { loadSettings } from '../config/settings.js';
import { getSeparatedHookSettings } from '../config/hook-approvals.js';
import { writeStderrLineSafe } from '../utils/stdioHelpers.js';

import {
  HostedModelUnavailableError,
  type HostedAgentDefinition,
} from './hosted-agent-definition.js';

import type { HostedWorkspaceToolTurn } from './hosted-workspace-tool-turn.js';
import type { HostedSkillCatalog } from './hosted-skill-catalog.js';
import {
  HostedHookRecoveryRequiredError,
  hostedHookOccurrenceId,
  type HostedHookSession,
  type HostedPromptHookRunner,
} from './hosted-hook-session.js';
import type { ManagedHookDispatcher } from '@qwen-code/qwen-code-core/hooks/hookEventHandler.js';
import type {
  ManagedHookModelScope,
  ManagedMainModelAttempt,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-hook-activation.js';
import { HostedToolRecoveryRequiredError } from './hosted-workspace-tool-turn.js';
import { ManagedSessionRecordError } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import { createHostedPromptHookRunner } from './hosted-hook-model.js';
import {
  HookEventName,
  createHookOutput,
  type HookInput,
  type StopHookOutput,
} from '@qwen-code/qwen-code-core/hooks/types.js';
import {
  formatStopHookBlockingCapWarning,
  resolveStopHookBlockingCap,
} from '@qwen-code/qwen-code-core/hooks/stopHookCap.js';

// 【補足】このファイルの役割: Hosted Harness（制御プレーン管理下で動く `qwen serve --profile hosted-harness`）で、
// 1 ターン分の「モデル（LLM）との対話ループ」を実行する中核モジュール。
// ターンごとに使い捨ての Config（loadCliConfig）を作り、セーフモード・ローカルツール無効の状態で初期化し、
//   1. モデルの固定（pin）と認証 → 2. 会話履歴の復元 → 3. フック（SessionStart / UserPromptSubmit 等）の発火 →
//   4. モデルへ送信しストリーム（LlmEventType）を処理 → 5. ツール呼び出しがあれば HostedWorkspaceToolTurn で実行し
//      結果を次のラウンドとして再送 → 6. ツール呼び出しが無ければ Stop フックを経て結果を返す
// というラウンドを繰り返す。ツール実行はハーネスのホストではなく、外部ワークスペース（toolTurn）側で行われる。
// 主な呼び出し元: runHostedHarnessTextTurn は packages/cli/src/serve/hosted-harness-session/turn.ts、takeover-routes.ts、
// hosted-workflow-turn.ts から。applyHostedModelPin は hosted-workflow-turn.ts・hosted-context-compression.ts、
// hostedToolOutputBudget は turn.ts・takeover-routes.ts・hosted-runtime-recovery.ts からも使われる。
// ほかに、ループ（定期ウェイクアップ）の発火時再審査用分類器 createHostedLoopFireClassifier と、
// モデル API エラーの分類（HostedModelApiError）を提供する。

// 【補足】Hosted 側（hosted-hook-session.ts 経由）で明示的に発火するフックイベントの集合。
// コア内部のネイティブなフック発火（dispatcher.hasHooksForEvent）からは、これらを除外して二重発火を防ぐ。
const HOSTED_EXPLICIT_HOOK_EVENTS = new Set<string>([
  HookEventName.SessionStart,
  HookEventName.SessionEnd,
  HookEventName.SessionDelete,
  HookEventName.UserPromptSubmit,
  HookEventName.UserPromptExpansion,
  HookEventName.Stop,
  HookEventName.StopFailure,
  HookEventName.MessageDisplay,
  HookEventName.PreToolUse,
  HookEventName.PostToolUse,
  HookEventName.PostToolUseFailure,
  HookEventName.PostToolBatch,
  HookEventName.PermissionRequest,
]);

// 【補足】ターンの最終結果。text は表示用テキスト、parts はモデル出力の Part 配列（Gemini 形式）、model は実際に使ったモデル ID。
export interface HostedHarnessModelResult {
  text: string;
  parts?: Part[];
  model: string;
}

// 【補足】モデル API エラーコード → 利用者向けメッセージの対応表。`as const` によりキーと値がリテラル型になり、
// `keyof typeof HOSTED_MODEL_API_ERROR_MESSAGES` でエラーコードのユニオン型を得られる。
export const HOSTED_MODEL_API_ERROR_MESSAGES = {
  model_payment_required:
    'Model API payment required (HTTP 402). Check the provider account balance and billing before retrying.',
  model_authentication_failed:
    'Model API authentication failed (HTTP 401). Check the configured provider credentials.',
  model_access_denied:
    'Model API access denied (HTTP 403). Check the provider account and model permissions.',
  model_request_timeout: 'The model API request timed out. Try again later.',
  model_rate_limited:
    'Model API rate limit exceeded (HTTP 429). Wait and try again later.',
  model_request_rejected:
    'The model API rejected the request. Check the model configuration and input.',
  model_service_unavailable:
    'The model API service is unavailable. Try again later.',
  model_request_failed:
    'Model API request failed. Check the server logs for this session before retrying.',
} as const;

// 【補足】モデル API のエラーを HTTP ステータスで分類した例外。message はプロバイダーのリクエスト ID 等を保持した
// 整形済み文字列（parseAndFormatApiError）、code は 402/401/403/408・504/429/5xx/4xx/その他 で決まる。
// 入れ子の三項演算子は Java の if-else if 連鎖と同じ意味。
export class HostedModelApiError extends Error {
  readonly code: keyof typeof HOSTED_MODEL_API_ERROR_MESSAGES;

  constructor(error: unknown) {
    super(parseAndFormatApiError(error));
    const status = getErrorStatus(error);
    this.code =
      status === 402
        ? 'model_payment_required'
        : status === 401
          ? 'model_authentication_failed'
          : status === 403
            ? 'model_access_denied'
            : status === 408 || status === 504
              ? 'model_request_timeout'
              : status === 429
                ? 'model_rate_limited'
                : status !== undefined && status >= 500
                  ? 'model_service_unavailable'
                  : status !== undefined && status >= 400
                    ? 'model_request_rejected'
                    : 'model_request_failed';
  }
}

// 【補足】1 ターン内のモデルラウンド数が設定上限（getMaxSessionTurns）に達した時の例外。
export class HostedModelRoundLimitError extends Error {
  constructor() {
    super('The Hosted Harness Turn reached its configured model round limit.');
  }
}

// 【補足】画像入力を含むのに、選択モデルが画像入力に対応していない時の例外。
export class HostedImageInputUnsupportedError extends Error {
  constructor() {
    super(
      'The selected model does not support image input. Choose a model with image support or remove the image.',
    );
  }
}

// 【補足】ストリーミング中のテキスト差分（delta）を外部（永続フィード）へ公開するためのインターフェース。
// 呼び出し側（hosted-harness-session/turn.ts 等）が実装を渡す。
export interface HostedHarnessTextDeltas {
  delta(text: string): Promise<void>;
  /**
   * Retract the current message's published deltas so a restarted attempt
   * replaces them; a no-op when nothing is published (#13319).
   *
   * 日本語
   * 現在のメッセージで公開済みの差分を取り消し、再開された試行（リトライ）がそれを置き換えられるようにする。
   * 何も公開していなければ何もしない（#13319）。
   */
  retract(): Promise<void>;
}

/**
 * Applies a Session's AgentDefinition model pin to a fresh per-turn config:
 * exactly one configured, non-runtime model must match, and it is switched
 * to with cached credentials. A pin that does not resolve fails the Turn
 * (the config is shut down first) instead of falling back to the default.
 * Every Turn lane a pinned Session runs — text and workflow alike — goes
 * through here.
 *
 * 日本語
 * セッションの AgentDefinition に指定されたモデル固定（pin）を、ターンごとに新しく作った Config に適用する。
 * 設定済みでランタイムモデルでないモデルのうちちょうど 1 つが一致しなければならず、キャッシュ済みの認証情報で
 * そのモデルに切り替える。解決できない pin は、デフォルトにフォールバックせずターンを失敗させる（先に Config を
 * シャットダウンする）。pin 付きセッションが実行するすべてのターン経路（テキスト・ワークフローとも）がここを通る。
 * 【補足】`Awaited<ReturnType<typeof loadCliConfig>>` は「loadCliConfig の戻り値の Promise を解いた型」＝ Config 型。
 * 失敗時はどんな原因でも HostedModelUnavailableError に包み直して投げる。
 */
export async function applyHostedModelPin(
  config: Awaited<ReturnType<typeof loadCliConfig>>,
  model: HostedAgentDefinition['model'] | undefined,
): Promise<void> {
  if (!model) return;
  try {
    const matches = config
      .getAllConfiguredModels()
      .filter((entry) => !entry.isRuntimeModel && entry.id === model.id);
    if (matches.length !== 1) throw new HostedModelUnavailableError();
    const selected = matches[0]!;
    await config.switchModel(selected.authType, selected.id, {
      requireCachedCredentials: true,
      ...(selected.registryBaseUrl
        ? { baseUrl: selected.registryBaseUrl }
        : {}),
    });
  } catch (cause) {
    try {
      await config.shutdown({
        shutdownTelemetry: false,
        strictResourceCleanup: true,
      });
    } catch (cleanupCause) {
      writeStderrLineSafe(
        `qwen serve: Hosted Harness model cleanup failed: ${String(cleanupCause)}`,
      );
    }
    throw new HostedModelUnavailableError(cause);
  }
}

// 【補足】公開子エージェント（public child agent）用のモデル固定。親が使っていたルート（authType と
// エンドポイント URL の SHA-256 ダイジェスト）と完全に同じモデルへ切り替える。
// 既に同じモデル・同じ認証・同じエンドポイントなら切り替えない。一致するモデルがちょうど 1 つでなければ失敗。
// エンドポイントを生の URL ではなくダイジェストで比較するのは、記録に URL そのものを残さないため【推測】。
export async function applyHostedPublicChildModelPin(
  config: Awaited<ReturnType<typeof loadCliConfig>>,
  model: { id: string } | undefined,
  route: PublicChildModelRoute,
): Promise<void> {
  try {
    const initial = config.getModelsConfig().getGenerationConfig();
    const sameDefault =
      config.getModel() === model?.id &&
      config.getModelsConfig().getCurrentAuthType() === route.authType &&
      createHash('sha256')
        .update(initial.baseUrl ?? '')
        .digest('hex') === route.endpointDigest;
    if (!sameDefault) {
      const matches = config.getAllConfiguredModels().filter(
        (entry) =>
          !entry.isRuntimeModel &&
          entry.id === model?.id &&
          entry.authType === route.authType &&
          createHash('sha256')
            .update(entry.baseUrl ?? '')
            .digest('hex') === route.endpointDigest,
      );
      if (matches.length !== 1) throw new HostedModelUnavailableError();
      const selected = matches[0]!;
      await config.switchModel(selected.authType, selected.id, {
        requireCachedCredentials: true,
        ...(selected.registryBaseUrl
          ? { baseUrl: selected.registryBaseUrl }
          : {}),
      });
    }
  } catch (cause) {
    try {
      await config.shutdown({
        shutdownTelemetry: false,
        strictResourceCleanup: true,
      });
    } catch (cleanupCause) {
      writeStderrLineSafe(
        `qwen serve: Hosted child model cleanup failed: ${String(cleanupCause)}`,
      );
    }
    throw new HostedModelUnavailableError(cause);
  }
}

// 【補足】ツール出力のバッチ予算（モデルへ返すツール結果の合計サイズ上限）をユーザー設定から読む。
// ワークスペース設定は読まず（skipWorkspaceSettings、workspaceTrusted: false）、信頼できない設定の影響を避ける。
export function hostedToolOutputBudget(cwd: string): number {
  return (
    loadSettings(cwd, {
      skipLoadEnvironment: true,
      skipWorkspaceSettings: true,
      workspaceTrusted: false,
    }).merged.tools?.toolOutputBatchBudget ?? DEFAULT_TOOL_OUTPUT_BATCH_BUDGET
  );
}

/**
 * A fire-time classifier for loop sentinel re-review (decision 5). The
 * arm-time classifier reviewed the sentinel constant, not the resolved file
 * text, so a full (first/changed) fire is re-reviewed before it runs. Unlike
 * the arm-time review there is no active turn at delivery time, so this
 * builds a short-lived Hosted config (the same trust-pinned construction the
 * model turn uses) per fire, classifies the resolved content as a
 * `loop_wakeup` continuation, and shuts the config down. Loop fires are
 * clamped to >= 60 s, so the per-fire config cost is bounded. Fail closed: an
 * unavailable classifier reports `unavailable`, and the fire delivers a no-op
 * re-arm tick (withholding the unreviewed guidance) rather than running it;
 * only an explicit denial settles the loop dead.
 *
 * 日本語
 * ループのセンチネル（sentinel）を発火時に再審査するための分類器（決定事項 5）。登録（arm）時の分類器は
 * センチネル定数を審査しただけで、解決後のファイル本文は見ていないので、完全な（初回または内容が変わった）
 * 発火は実行前に再審査する。登録時と違い配信時にはアクティブなターンが無いため、発火ごとに短命な Hosted
 * Config（モデルターンと同じ、信頼設定を固定した構築方法）を作り、解決済み内容を `loop_wakeup` の継続として
 * 分類し、Config をシャットダウンする。ループの発火間隔は 60 秒以上に制限されているので、発火ごとの Config
 * 構築コストは抑えられる。フェイルクローズ（fail closed）: 分類器が使えなければ `unavailable` を報告し、
 * 発火は（未審査の指示を差し控えて）何もしない再登録 tick を配信する。ループを終了させるのは明示的な拒否だけ。
 * 【補足】戻り値は HostedLoopClassifier 型の非同期関数（クロージャ）。呼び出し元は
 * packages/cli/src/serve/hosted-harness-session/session-open.ts（ループ発火の配信処理に渡す）。
 */
export function createHostedLoopFireClassifier(deps: {
  cwd: string;
  sessionId: string;
  modelConfig?: HostedModelConfigReader;
  /** The Session's definition model pin, used when there is no
   * modelConfigDigest — the same fallback the model turn resolves (R9-1).
   * （セッション定義のモデル pin。modelConfigDigest が無い場合に使う。モデルターンが解決するのと同じフォールバック（R9-1）） */
  model?: HostedAgentDefinition['model'];
}): HostedLoopClassifier {
  return async ({ delaySeconds, prompt, reason }) => {
    let config: Awaited<ReturnType<typeof loadCliConfig>> | undefined;
    try {
      // Wire the Session's own model, exactly as the model turn does, so the
      // re-review classifies with the model the Session actually runs rather
      // than an ambient default that may have no credentials.
      // モデルターンとまったく同じようにセッション自身のモデルを設定する。これにより再審査は、認証情報を
      // 持たないかもしれない環境既定のモデルではなく、セッションが実際に使うモデルで分類する。
      const sessionModelConfig = await deps.modelConfig?.();
      const settings = loadSettings(deps.cwd, {
        skipLoadEnvironment: true,
        skipWorkspaceSettings: true,
        workspaceTrusted: false,
      });
      const argv = {
        acp: true,
        safeMode: true,
        chatRecording: false,
        sessionId: deps.sessionId,
        sessionIdGenerated: true,
      } as CliArgs;
      config = await loadCliConfig(
        settings.merged,
        argv,
        deps.cwd,
        undefined,
        getSeparatedHookSettings(settings),
        undefined,
        undefined,
        undefined,
        true,
        {
          toolInvocationGuard: () => ({ allowed: false }),
          lspDisabled: true,
          ...(sessionModelConfig
            ? { modelConfiguration: sessionModelConfig }
            : {}),
        },
      );
      // With no digest the turn falls back to the definition model pin; the
      // fire must pin the same model, not leave the ambient default (R9-1).
      // ダイジェストが無い場合、ターンは定義のモデル pin にフォールバックする。発火時も同じモデルを固定しなければ
      // ならず、環境既定のままにしてはならない（R9-1）。
      if (!sessionModelConfig) await applyHostedModelPin(config, deps.model);
      // loadCliConfig only constructs the Config; the classifier's side query
      // reads config.getBaseLlmClient(), whose content generator is created
      // only by initialize()+refreshAuth() (D1). Without them every fire
      // reported unavailable and the loop never delivered guidance. Mirror the
      // model turn's trust-pinned sequence so the re-review actually runs.
      // loadCliConfig は Config を構築するだけ。分類器のサイドクエリは config.getBaseLlmClient() を読むが、
      // その content generator は initialize()+refreshAuth() で初めて作られる（D1）。これが無いと毎回の発火が
      // unavailable と報告され、ループは指示を一度も配信しなかった。モデルターンの信頼固定手順をなぞって、
      // 再審査が実際に動くようにする。
      const fireAbort = new AbortController();
      await config.initialize({
        signal: fireAbort.signal,
        skipHooks: true,
        skipMcpDiscovery: true,
        skipSkillManager: true,
        skipFileCheckpointing: true,
        lenientToolWarmup: true,
      });
      const authType = config.getModelsConfig().getCurrentAuthType();
      if (!authType) {
        throw new Error(
          'Loop fire-time classifier authentication is unavailable.',
        );
      }
      await config.refreshAuth(authType, true);
      const result = await classifyAction({
        toolName: 'loop_wakeup',
        toolParams: { delaySeconds, prompt, reason },
        messages: [{ role: 'user', parts: [{ text: prompt }] }],
        config,
        signal: fireAbort.signal,
      });
      return {
        allowed: !result.shouldBlock && !result.unavailable,
        reason: result.reason || null,
        // A transient outage is not a denial: the fire delivers a no-op re-arm
        // tick and the loop survives to retry, instead of settling dead.
        // 一時的な障害は拒否ではない。発火は何もしない再登録 tick を配信し、ループは終了せず生き残って再試行する。
        unavailable: result.unavailable,
      };
    } catch (cause) {
      // Fail closed without throwing into the pump's pick, but treat a
      // classifier that cannot be built as a transient outage (no-op re-arm),
      // not a permanent denial that would end the loop. Surface the cause so a
      // persistent config/auth failure is diagnosable instead of silently
      // looping on no-op ticks (N-3).
      // ポンプ（配信処理）の選択に例外を投げ込まずにフェイルクローズする。ただし構築できない分類器は、ループを終わらせる
      // 恒久的な拒否ではなく一時的な障害（何もしない再登録）として扱う。原因は stderr に出し、設定や認証の
      // 恒常的な失敗が、何もしない tick を黙って繰り返すのではなく診断できるようにする（N-3）。
      writeStderrLineSafe(
        'qwen serve: Loop fire-time classifier unavailable for Session ' +
          deps.sessionId +
          ': ' +
          String(cause),
      );
      return {
        allowed: false,
        unavailable: true,
        reason: 'Loop fire-time classifier unavailable.',
      };
    } finally {
      await config
        ?.shutdown({ shutdownTelemetry: false })
        .catch(() => undefined);
    }
  };
}

// 【補足】Hosted Harness の 1 ターンを実行するエントリポイント。input の主なフィールド:
//   - history: これまでの会話記録（ChatRecord）。excludedPromptIds は履歴から除外する（未回答の）プロンプト
//   - prompt / attachmentParts / promptId: 今回のユーザー入力
//   - resumeFromToolResults / resumeModel / initialRound: クラッシュ・引き継ぎ後の再開用（ツール結果から、
//     または準備済みモデルリクエストから再開）
//   - prepareModel: モデルリクエスト送信直前に呼ばれ、回復用にリクエストを永続化する
//   - hooks / modelScope: フック実行とモデル試行（attempt）の記録
//   - toolTurn: ツールを外部ワークスペースで実行する HostedWorkspaceToolTurn（無ければツールなしのテキストターン）
//   - userMessages: ターン途中に追加されたユーザーメッセージ（ガイダンス）のキュー
//   - textDeltas: ストリーミング差分の公開先 / completeFinalOutput: 最終出力の確定処理
// この関数自体は、セッションのモデル設定の整合性確認 → 設定読み込み → Config 構築 → モデル固定までを行い、
// 本体は runPreparedHostedHarnessTextTurn() に委ねる。
// `Pick<T, K>` は型 T からプロパティ K だけを取り出す、`Partial<T>` は全プロパティを任意にするユーティリティ型。
export async function runHostedHarnessTextTurn(input: {
  sessionId: string;
  cwd: string;
  history: readonly ChatRecord[];
  excludedPromptIds?: ReadonlySet<string>;
  classifierUserText?: () => Promise<ReadonlyMap<string, string>>;
  /** Publishes this turn's permission classifier, adapted for loop arming,
   * to the Session; cleared when the turn ends.
   * （このターンの権限分類器をループ登録用に適合させてセッションに公開する。ターン終了時にクリアされる） */
  setLoopClassifier?: (classify: HostedLoopClassifier | undefined) => void;
  commitCompression?: (payload: ChatCompressionRecordPayload) => Promise<void>;
  prompt: string;
  attachmentParts?: readonly Part[];
  promptId: string;
  userMessages?: {
    claim(): Promise<
      ReadonlyArray<{
        id: string;
        parts: Part[];
        text: string;
        attachments?: Part[];
      }>
    >;
    commit(id: string, parts: Part[]): Promise<void>;
    commitAssistant(parts: Part[], model: string): Promise<void>;
  };
  signal: AbortSignal;
  resumeFromToolResults?: readonly Part[];
  initialRound?: number;
  resumeModel?: HostedModelRequest;
  prepareModel?: (
    prepared: LlmPreparedRequest,
    round: number,
    pendingToolResults: boolean,
    context: string | undefined,
    captureUnsupported?: boolean,
  ) => Promise<
    | import('@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js').ManagedSessionDurableRef
    | undefined
  >;
  hooks?: HostedHookSession;
  modelScope?: ManagedHookModelScope;
  toolTurn?: Pick<
    HostedWorkspaceToolTurn,
    'execute' | 'consumeResults' | 'declarations'
  > &
    Partial<
      Pick<
        HostedWorkspaceToolTurn,
        | 'setPromptHookRunner'
        | 'setPermissionClassifier'
        | 'resumeHookResults'
        | 'hookStopReason'
        | 'setModelRound'
        | 'setToolOutputBudget'
        | 'capturesChildModelRoute'
        | 'setChildModelRoute'
        | 'setChildModelResolver'
        | 'planModeInstructions'
        | 'todoInstructions'
        | 'diagnosticMcpToolNames'
      >
    >;
  workspaceContext?: { read(): string | undefined };
  agentDefinition?: HostedAgentDefinition;
  modelSelection?: HostedModelSelection;
  modelConfig?: HostedModelConfigReader;
  memory?: Pick<HostedMemorySession, 'recall'>;
  userPrompt?: boolean;
  publicChildModelRoute?: PublicChildModelRoute;
  agentInstructions?: string;
  extensionInstructions?: string;
  skills?: HostedSkillCatalog;
  textDeltas?: HostedHarnessTextDeltas;
  completeFinalOutput?: (
    attempt: ManagedMainModelAttempt,
    usage: unknown[],
    parts: Part[],
    model: string,
  ) => Promise<void>;
}): Promise<HostedHarnessModelResult> {
  const sessionModelConfig = await input.modelConfig?.();
  if (
    sessionModelConfig &&
    input.modelSelection &&
    sessionModelConfig.model !== input.modelSelection.modelId
  ) {
    throw new HostedModelUnavailableError();
  }
  const settings = loadSettings(input.cwd, {
    skipLoadEnvironment: true,
    skipWorkspaceSettings: true,
    workspaceTrusted: false,
  });
  // Safe mode disables locally loaded hooks, so resolve the hosted cap here.
  // セーフモードではローカルで読み込むフックが無効になるので、Hosted 用の（Stop フックによるブロック回数の）上限をここで解決する。
  const stopHookBlockingCap = resolveStopHookBlockingCap(
    settings.merged.stopHookBlockingCap,
  );
  const argv = {
    acp: true,
    safeMode: true,
    chatRecording: false,
    sessionId: input.sessionId,
    // The Hosted store owns this ID, independently of local transcripts.
    // この ID はローカルのトランスクリプトとは無関係に、Hosted のストアが所有する。
    sessionIdGenerated: true,
  } as CliArgs;
  // 【補足】ターン専用の Config を構築する。toolInvocationGuard で（ハーネスのホスト上での）ローカルツール実行を
  // 一律拒否し、LSP も無効化する。セッション固有のモデル設定があれば modelConfiguration として渡す。
  const config = await loadCliConfig(
    settings.merged,
    argv,
    input.cwd,
    undefined,
    getSeparatedHookSettings(settings),
    undefined,
    undefined,
    undefined,
    true,
    {
      toolInvocationGuard: () => ({ allowed: false }),
      lspDisabled: true,
      ...(sessionModelConfig ? { modelConfiguration: sessionModelConfig } : {}),
    },
  );
  const outputBudget = config.getToolOutputBatchBudget?.();
  if (outputBudget !== undefined)
    input.toolTurn?.setToolOutputBudget?.(outputBudget);
  // 【補足】使うモデルの優先順位: セッションのモデル設定 > 明示的なモデル選択 > エージェント定義のモデル pin。
  const model = sessionModelConfig
    ? { id: sessionModelConfig.model }
    : input.modelSelection
      ? { id: input.modelSelection.modelId }
      : input.agentDefinition?.model;
  if (input.publicChildModelRoute)
    await applyHostedPublicChildModelPin(
      config,
      input.publicChildModelRoute.origin
        ? { id: input.publicChildModelRoute.origin.modelId }
        : model,
      input.publicChildModelRoute.origin ?? input.publicChildModelRoute,
    );
  else if (!sessionModelConfig) await applyHostedModelPin(config, model);
  if (input.publicChildModelRoute?.origin) {
    // Config falls back to its own generator until authentication fills this frame.
    // 認証がこのフレームを埋めるまでは、Config は自前の generator にフォールバックする。
    // 【補足】runWithRuntimeContentGenerator（packages/core/src/agents/runtime/agent-context.ts）は AsyncLocalStorage に
    // view を載せて fn を実行し、その非同期処理の間の LLM 呼び出しが view の contentGenerator（親のルート）を使うようにする。
    // view は空で渡し、後で認証後に Object.assign で中身を埋める（下の origin 分岐）。
    const view = {} as RuntimeContentGeneratorView;
    return runWithRuntimeContentGenerator(view, () =>
      runPreparedHostedHarnessTextTurn(
        input,
        config,
        model,
        stopHookBlockingCap,
        view,
      ),
    );
  }
  return runPreparedHostedHarnessTextTurn(
    input,
    config,
    model,
    stopHookBlockingCap,
  );
}

// 【補足】ターン本体。大まかな流れ:
//   1. 履歴の正規化、フック発火用ヘルパー（fire）と、コア内部フックを Hosted フックへ橋渡しする dispatcher の準備
//   2. config.initialize() と認証（refreshAuth）、子エージェントのルート検証、画像入力対応の確認
//   3. SessionStart / UserPromptSubmit フック、メモリ想起（recall）でプロンプトを補強
//   4. ローカルツールを全登録解除し（ハーネスはツールを持たない）、権限分類器（permissionClassifier）を設定
//   5. 会話履歴をチャットに復元し、必要ならスキル呼び出しを先に実行
//   6. ラウンドループ: 途中追加メッセージの取り込み → ツール宣言とシステム指示の更新 → モデル送信・イベント処理 →
//      ツール呼び出しがあれば toolTurn.execute() で実行し結果を次の request に、無ければ Stop フック → 結果を返す
//   7. finally で Config をシャットダウン
// `Parameters<typeof f>[0]` は関数 f の第 1 引数の型を取り出すユーティリティ型。
async function runPreparedHostedHarnessTextTurn(
  input: Parameters<typeof runHostedHarnessTextTurn>[0],
  config: Awaited<ReturnType<typeof loadCliConfig>>,
  model: HostedAgentDefinition['model'] | undefined,
  stopHookBlockingCap: number,
  runtimeView?: RuntimeContentGeneratorView,
): Promise<HostedHarnessModelResult> {
  const modelRecords = normalizeHostedTurnRecords(
    input.history,
    input.excludedPromptIds,
  );
  let todoContext = await input.toolTurn?.todoInstructions?.();
  // 【補足】システム指示に差し込む追加コンテキスト（エージェント指示・拡張指示・スキル一覧・プランモード指示・
  // TODO・ワークスペースの指示ファイル内容）を空でないものだけ連結して作る。
  const contextWithInstructions = (context: string | undefined) =>
    [
      input.agentInstructions
        ? `# Agent instructions\n\n${input.agentInstructions}`
        : undefined,
      input.extensionInstructions,
      input.skills?.instructions(),
      input.toolTurn?.planModeInstructions?.(),
      todoContext,
      context,
    ]
      .filter(Boolean)
      .join('\n\n');
  // 【補足】状態フラグ:
  //   - modelReady: 初期化と認証が終わったか（それ以前に届いたフックは InstructionsLoaded のみ保留キューへ）
  //   - historyReady: チャットに履歴を復元済みか（フックに渡す messages の取得元が変わる）
  //   - pendingToolResults: 次の送信がツール結果（未消費）を含むか
  let runPromptHook: HostedPromptHookRunner | undefined;
  let modelReady = false;
  let historyReady = false;
  let pendingToolResults =
    input.resumeFromToolResults !== undefined ||
    (input.resumeModel?.pendingToolResults ?? false);
  const excludeUnanswered = (history: Content[]) =>
    filterHostedTurnHistory(history, input.excludedPromptIds);
  const initialMessages: Content[] = excludeUnanswered(
    buildSessionHistoryFromConversation({
      messages: modelRecords,
    }).apiHistory,
  );
  if (!input.resumeFromToolResults && !input.resumeModel)
    initialMessages.push({
      role: 'user',
      parts: [
        ...(input.prompt ? [{ text: input.prompt }] : []),
        ...(input.attachmentParts ?? []),
      ],
    });
  const initializationHooks: Array<{
    fields: HookInput;
    signal?: AbortSignal;
  }> = [];
  const nativeOccurrences = new Map<string, number>();
  // 【補足】Hosted フックを発火するヘルパー。occurrence（発生 ID）は同じフックを再実行時に重複させないための冪等キー。
  // messages には現在の会話履歴のコピー（structuredClone）を渡し、フック側の改変が本体に影響しないようにする。
  const fire = async (
    event: HookEventName,
    occurrence: string,
    fields: Record<string, unknown>,
    signal = input.signal,
  ) => {
    const result = await input.hooks?.fire(
      event,
      occurrence,
      {
        ...fields,
        prompt_id: input.promptId,
        messages: structuredClone(
          fields['messages'] ??
            (historyReady
              ? config.getLlmClient().getHistory()
              : initialMessages),
        ),
      },
      signal,
      runPromptHook,
    );
    return result ? createHookOutput(event, result) : undefined;
  };
  // 【補足】コア（Config / LlmClient）が内部で発火する「ネイティブ」フックを、Hosted フックセッションへ中継する
  // ディスパッチャー。Hosted が明示発火するイベントは除外する。発生 ID はイベント内容（timestamp と messages を除く）の
  // SHA-256 と出現回数（ordinal）から決定的に作るので、ターン再実行時にも同じ ID になり重複実行を避けられる。
  // モデル準備前に InstructionsLoaded 以外が来た場合や、フック実行が失敗した場合は回復が必要として例外を投げる。
  const dispatcher: ManagedHookDispatcher = {
    hasHooksForEvent: (event) =>
      !HOSTED_EXPLICIT_HOOK_EVENTS.has(event) &&
      (input.hooks
        ?.getCatalog()
        ?.hooks.some((hook) => hook.eventName === event) ??
        false),
    async execute(event, fields, signal) {
      const empty = {
        success: true,
        allOutputs: [],
        errors: [],
        totalDuration: 0,
      };
      if (!modelReady) {
        if (event !== HookEventName.InstructionsLoaded)
          throw new HostedHookRecoveryRequiredError();
        initializationHooks.push({ fields, signal });
        return empty;
      }
      const stableFields = { ...fields, timestamp: undefined };
      const key = createHash('sha256')
        .update(
          JSON.stringify({
            event,
            fields: { ...stableFields, messages: undefined },
            resumedAfter:
              event !== HookEventName.InstructionsLoaded &&
              input.resumeFromToolResults
                ? modelRecords.at(-1)?.uuid
                : null,
          }),
        )
        .digest('hex');
      const ordinal = nativeOccurrences.get(key) ?? 0;
      nativeOccurrences.set(key, ordinal + 1);
      const occurrenceId = `${input.promptId}:native:${key}:${ordinal}`;
      if (
        event === HookEventName.InstructionsLoaded &&
        input.hooks?.hasCompletedOccurrence(event, occurrenceId)
      )
        return empty;
      try {
        const output = await fire(event, occurrenceId, stableFields, signal);
        return {
          ...empty,
          allOutputs: output ? [output] : [],
          finalOutput: output,
        };
      } catch {
        throw new HostedHookRecoveryRequiredError();
      }
    },
  };
  try {
    await input.hooks?.ensureReady(input.signal);
    // Seed instructions when memory reload is skipped; restore them after
    // initialize() when its hierarchical memory refresh replaces user memory.
    // メモリの再読み込みがスキップされる場合に備えて指示を先に入れておき、initialize() の階層メモリ更新が
    // ユーザーメモリを置き換えた場合は initialize() の後で元に戻す。
    if (input.agentInstructions || input.extensionInstructions || input.skills)
      config.setUserMemory(
        contextWithInstructions(input.workspaceContext?.read()),
      );
    await config.initialize({
      signal: input.signal,
      skipHooks: true,
      skipMcpDiscovery: true,
      skipSkillManager: true,
      skipFileCheckpointing: true,
      lenientToolWarmup: true,
      ...(runtimeView ? { skipLlmInitialization: true } : {}),
      ...(input.hooks ? { managedHookDispatcher: dispatcher } : {}),
    });
    const authType = config.getModelsConfig().getCurrentAuthType();
    if (!authType)
      throw new Error('Hosted Harness model authentication is unavailable.');
    if (
      input.agentInstructions ||
      input.extensionInstructions ||
      input.skills
    ) {
      config.setUserMemory(
        contextWithInstructions(input.workspaceContext?.read()),
      );
    }
    try {
      await config.refreshAuth(authType, true);
    } catch (cause) {
      if (model) throw new HostedModelUnavailableError(cause);
      throw cause;
    }
    // 【補足】公開子エージェントで origin（親が実際に使ったルート）がある場合: まず親のプロバイダー pin と一致するかを
    // 確認し、次に子のモデルを resolveForModel で解決して子ルートの pin と一致するか確認、runtimeView に
    // contentGenerator を差し込んでから LlmClient を初期化する。どれか一致しなければ HostedModelUnavailableError。
    const origin = input.publicChildModelRoute?.origin;
    if (origin) {
      if (
        llmPreparedProviderPin(config.getContentGeneratorConfig()) !==
        origin.providerPin
      )
        throw new HostedModelUnavailableError();
      const route = input.publicChildModelRoute!;
      const matches = config.getAllConfiguredModels().filter(
        (entry) =>
          !entry.isRuntimeModel &&
          entry.id === model?.id &&
          entry.authType === route.authType &&
          createHash('sha256')
            .update(entry.baseUrl ?? '')
            .digest('hex') === route.endpointDigest,
      );
      if (matches.length !== 1) throw new HostedModelUnavailableError();
      const selected = matches[0];
      const resolved = await config
        .getBaseLlmClient()
        .resolveForModel(
          `${selected.authType}:${selected.id}${selected.registryBaseUrl ? `\0${selected.registryBaseUrl}` : ''}`,
          { failClosed: true },
        );
      if (
        llmPreparedProviderPin(resolved.contentGeneratorConfig) !==
        route.providerPin
      )
        throw new HostedModelUnavailableError();
      Object.assign(runtimeView!, {
        contentGenerator: resolved.contentGenerator,
        contentGeneratorConfig: resolved.contentGeneratorConfig,
      });
      await config.getLlmClient().initialize(undefined, input.signal);
    }
    if (
      input.publicChildModelRoute &&
      llmPreparedProviderPin(config.getContentGeneratorConfig()) !==
        input.publicChildModelRoute.providerPin
    ) {
      throw new HostedModelUnavailableError();
    }
    // 【補足】モデルリクエストの準備時に呼ばれ、実際に使われたプロバイダールートを記録する。
    // 子エージェント起動ツールが「親と同じルートで子モデルを動かす」ために、toolTurn に
    // setChildModelRoute（現在のルート。フォールバックで別プロバイダーに切り替わっていれば origin も付ける）と
    // setChildModelResolver（任意のモデルセレクターを解決する関数）を渡す。
    const captureChildRoute = async (prepared: LlmPreparedRequest) => {
      if (
        input.publicChildModelRoute &&
        prepared.providerPin !== input.publicChildModelRoute.providerPin
      )
        throw new HostedModelUnavailableError();
      if (!input.toolTurn?.capturesChildModelRoute?.()) return;
      const active = config.getContentGeneratorConfig();
      let routed: typeof active | undefined = active;
      if (prepared.providerPin !== llmPreparedProviderPin(active)) {
        routed = undefined;
        for (const selector of new Set([
          ...config.getModelFallbacks(),
          prepared.routeSelector,
        ])) {
          try {
            const candidate = (
              await config
                .getBaseLlmClient()
                .resolveForModel(selector, { failClosed: true })
            ).contentGeneratorConfig;
            if (prepared.providerPin === llmPreparedProviderPin(candidate)) {
              routed = candidate;
              break;
            }
          } catch {
            continue;
          }
        }
      }
      if (
        !routed?.authType ||
        prepared.providerPin !== llmPreparedProviderPin(routed)
      )
        throw new HostedModelUnavailableError();
      input.toolTurn.setChildModelRoute?.(prepared.request.model, {
        authType: routed.authType,
        endpointDigest: createHash('sha256')
          .update(routed.baseUrl ?? '')
          .digest('hex'),
        providerPin: prepared.providerPin,
        ...(prepared.providerPin !== llmPreparedProviderPin(active)
          ? {
              origin: {
                modelId: config.getModel(),
                authType: active.authType!,
                endpointDigest: createHash('sha256')
                  .update(active.baseUrl ?? '')
                  .digest('hex'),
                providerPin: llmPreparedProviderPin(active),
              },
            }
          : {}),
      });
      input.toolTurn.setChildModelResolver?.(async (selector) => {
        const resolved = await config
          .getBaseLlmClient()
          .resolveForModel(selector, { failClosed: true });
        const selected = resolved.contentGeneratorConfig;
        if (!selected.authType) throw new HostedModelUnavailableError();
        return {
          modelId: resolved.model,
          route: {
            authType: selected.authType,
            endpointDigest: createHash('sha256')
              .update(selected.baseUrl ?? '')
              .digest('hex'),
            providerPin: llmPreparedProviderPin(selected),
            ...(!input.modelConfig ||
            llmPreparedProviderPin(selected) !== llmPreparedProviderPin(active)
              ? {
                  origin: {
                    modelId: config.getModel(),
                    authType: active.authType!,
                    endpointDigest: createHash('sha256')
                      .update(active.baseUrl ?? '')
                      .digest('hex'),
                    providerPin: llmPreparedProviderPin(active),
                  },
                }
              : {}),
          },
        };
      });
    };
    if (
      [...initialMessages, ...(input.resumeModel?.prepared.history ?? [])].some(
        (message) =>
          message.parts?.some((part) =>
            part.inlineData?.mimeType?.startsWith('image/'),
          ),
      ) &&
      config.getEffectiveInputModalities().image !== true
    )
      throw new HostedImageInputUnsupportedError();
    if (input.agentInstructions || input.extensionInstructions || input.skills)
      await config.getLlmClient().refreshSystemInstruction();
    await input.modelScope?.bindBudget(config.getTurnBudget(), input.prompt);
    runPromptHook = input.modelScope
      ? createHostedPromptHookRunner(config, input.modelScope)
      : undefined;
    if (runPromptHook) input.toolTurn?.setPromptHookRunner?.(runPromptHook);
    modelReady = true;
    // 【補足】新規ターン（再開でない）ならフックでプロンプトを加工する: SessionStart（セッション初回のみ）→
    // 保留していた InstructionsLoaded → UserPromptSubmit。フックがブロックすれば例外、updatedPrompt があれば置換、
    // additionalContext は末尾に追記する。
    let effectivePrompt = input.prompt;
    if (input.hooks && !input.resumeFromToolResults && !input.resumeModel) {
      const startupId = `session-start:${input.sessionId}`;
      const start = input.hooks.hasCompletedOccurrence(
        HookEventName.SessionStart,
        startupId,
      )
        ? undefined
        : await fire(HookEventName.SessionStart, startupId, {
            source: 'startup',
          });
      if (start?.shouldStopExecution() || start?.isBlockingDecision())
        throw new Error('Hook blocked the model request.');
      for (const queued of initializationHooks)
        await dispatcher.execute(
          HookEventName.InstructionsLoaded,
          queued.fields,
          queued.signal,
        );
      const submit =
        input.userPrompt === false
          ? undefined
          : await fire(HookEventName.UserPromptSubmit, input.promptId, {
              prompt: input.prompt,
              submitted_prompt: input.prompt,
            });
      if (submit?.shouldStopExecution() || submit?.isBlockingDecision())
        throw new Error('Hook blocked the model request.');
      const updated = submit?.hookSpecificOutput?.['updatedPrompt'];
      effectivePrompt = typeof updated === 'string' ? updated : input.prompt;
      const context = [
        start?.getAdditionalContext(),
        submit?.getAdditionalContext(),
      ]
        .filter(Boolean)
        .join('\n');
      if (context) effectivePrompt += `\n${context}`;
    } else {
      for (const queued of initializationHooks)
        await dispatcher.execute(
          HookEventName.InstructionsLoaded,
          queued.fields,
          queued.signal,
        );
    }
    if (
      input.memory &&
      input.userPrompt &&
      !input.resumeFromToolResults &&
      !input.resumeModel
    ) {
      const memoryContext = await input.memory.recall(
        input.promptId,
        input.prompt,
        input.signal,
      );
      if (memoryContext) effectivePrompt += `\n${memoryContext}`;
    }
    // 【補足】Stop / MessageDisplay フックがあると最終テキストが差し替え・非表示になりうるので、その場合は
    // ストリーミング差分を公開しない（後から取り消せない内容を先に見せないため）。
    const textDeltas = input.hooks
      ?.getCatalog()
      ?.hooks.some(
        (hook) =>
          hook.eventName === HookEventName.Stop ||
          hook.eventName === HookEventName.MessageDisplay,
      )
      ? undefined
      : input.textDeltas;
    const client = config.getLlmClient();
    const registry = config.getToolRegistry();
    // 【補足】ハーネスのホスト上のローカルツールをすべて登録解除し、宣言が 0 件であることを確認する。
    // ツールは外部ワークスペース（toolTurn.declarations()）のものだけをラウンドごとに設定する（セキュリティ上の境界）。
    await registry.warmAll();
    for (const tool of registry.getAllTools())
      registry.unregisterTool(tool.name);
    await client.setTools();
    if (registry.getFunctionDeclarations().length !== 0) {
      throw new Error('Hosted Harness cannot advertise local tools.');
    }
    let originalUserText: Promise<ReadonlyMap<string, string>> | undefined;
    const classifierActions: Content[] = [];
    // 【補足】ツール呼び出しの権限分類器（classifyAction。【推測】自動承認モード等で使われる）。分類器に渡す会話は、
    // 本物のユーザー発言（provenance が real_user で、エージェント間メッセージでないもの）の原文と、
    // モデルの functionCall だけに絞る（ツール結果などを経由したプロンプトインジェクションの影響を減らすため【推測】）。
    // ユーザー原文が取得できない場合はフェイルクローズ（shouldBlock + unavailable）。
    // 判定したツール呼び出しは classifierActions に積み、同ターン内の後続判定の文脈に含める。
    // `??=` は左辺が null/undefined の時だけ代入する演算子（ここでは初回だけ原文取得を開始する遅延初期化）。
    const permissionClassifier = async (
      call: ToolCallRequestInfo,
      signal: AbortSignal,
    ): Promise<ClassifierResult> => {
      originalUserText ??=
        input.classifierUserText?.() ??
        Promise.resolve(new Map([[input.promptId, input.prompt]]));
      let userText: ReadonlyMap<string, string>;
      try {
        userText = await originalUserText;
      } catch (cause) {
        if (signal.aborted) throw cause;
        return {
          shouldBlock: true,
          reason: '',
          unavailable: true,
          model: config.getModel(),
          stage: 'fast',
          durationMs: 0,
        };
      }
      if (!userText.has(input.promptId))
        return {
          shouldBlock: true,
          reason: '',
          unavailable: true,
          model: config.getModel(),
          stage: 'fast',
          durationMs: 0,
        };
      const messages: Content[] = modelRecords.flatMap((record) => {
        if (record.type !== 'user' && record.type !== 'assistant') return [];
        if (input.excludedPromptIds?.has(record.daemonPromptId ?? ''))
          return [];
        if (record.type === 'user') {
          if (
            (record.provenance !== undefined &&
              record.provenance !== 'real_user') ||
            record.subtype === 'agent_message' ||
            record.subtype === 'agent_mention'
          )
            return [];
          const text = userText.get(record.daemonPromptId ?? '');
          return text ? [{ role: 'user', parts: [{ text }] }] : [];
        }
        const parts =
          record.message?.parts?.filter((part) => !!part.functionCall) ?? [];
        return parts.length ? [{ role: 'model', parts }] : [];
      });
      const prompt = userText.get(input.promptId);
      if (!input.resumeFromToolResults && !input.resumeModel && prompt)
        messages.push({ role: 'user', parts: [{ text: prompt }] });
      const result = await classifyAction({
        toolName: call.name,
        toolParams: call.args,
        messages: [...messages, ...classifierActions],
        config,
        signal,
      });
      classifierActions.push({
        role: 'model',
        parts: [
          {
            functionCall: { id: call.callId, name: call.name, args: call.args },
          },
        ],
      });
      return result;
    };
    input.toolTurn?.setPermissionClassifier?.(permissionClassifier);
    // Loop arming rides the same classifier: a wakeup is future model input,
    // so it is vetted like the turn's other side-effectful tools. Fail closed
    // when the classifier blocks or is unavailable.
    // ループの登録も同じ分類器を使う。ウェイクアップは将来のモデル入力なので、ターン内の他の副作用を持つツールと
    // 同様に審査する。分類器がブロックするか利用不能なら、フェイルクローズ（登録を拒否）する。
    input.setLoopClassifier?.(async ({ delaySeconds, prompt, reason }) => {
      const result = await permissionClassifier(
        {
          callId: randomUUID(),
          name: 'loop_wakeup',
          args: { delaySeconds, prompt, reason },
          isClientInitiated: false,
          prompt_id: input.promptId,
        },
        input.signal,
      );
      return {
        allowed: !result.shouldBlock && !result.unavailable,
        reason: result.reason || null,
      };
    });
    // Safe mode stays on; the Session's Workspace instructions arrive through
    // the context slot instead of the Harness host's filesystem. The loop below
    // injects them before the first request too.
    // セーフモードは有効のまま。セッションのワークスペース指示は、ハーネスホストのファイルシステムではなく
    // コンテキスト枠（workspaceContext）経由で届く。下のループは最初のリクエストの前にもそれを注入する。
    // 【補足】injectedContext / injectedTools は「最後にシステム指示へ反映した内容」で、変化した時だけ再生成するために保持する。
    let injectedContext: string | undefined;
    let injectedTools: ReadonlySet<string> | undefined;
    const lastAssistant = modelRecords.findLastIndex(
      (record) => record.type === 'assistant',
    );
    const resumedIds = new Set(
      input.resumeFromToolResults?.flatMap((part) =>
        part.functionResponse?.id ? [part.functionResponse.id] : [],
      ),
    );
    // 【補足】ツール結果から再開する場合の履歴調整。最後のアシスタント記録より後ろは、チャット圧縮（chat_compression）
    // 記録だけを残す。その圧縮スナップショットの末尾が、今回再送するツール結果（resumedIds）そのものを含む
    // user メッセージなら、それを取り除いた形に書き換える（再開経路で同じ結果を二重に送らないため）。
    const historyRecords = input.resumeFromToolResults
      ? modelRecords.flatMap((record, index) => {
          if (index <= lastAssistant) return [record];
          if (record.type !== 'system' || record.subtype !== 'chat_compression')
            return [];
          const payload = record.systemPayload as ChatCompressionRecordPayload;
          const prefix = payload.summaryPrefixLength;
          const pending = payload.compressedHistory?.at(-1);
          const responses = pending?.parts?.flatMap((part) =>
            part.functionResponse ? [part.functionResponse] : [],
          );
          // A pre-send snapshot owns the pending response too. Restore its
          // compressed prefix, then send that response through the resume path.
          // 送信前のスナップショットは保留中の応答も含んでいる。その圧縮済みプレフィックスを復元してから、
          // 応答は再開経路で送る。
          if (
            typeof prefix !== 'number' ||
            !Number.isSafeInteger(prefix) ||
            prefix < 0 ||
            payload.compressedHistory.length < prefix + 1 ||
            pending?.role !== 'user' ||
            !responses?.length ||
            responses.some((response) => !resumedIds.has(response.id ?? ''))
          )
            return [record];
          return [
            {
              ...record,
              systemPayload: {
                ...payload,
                compressedHistory: payload.compressedHistory.slice(0, -1),
                ...(payload.promptIds
                  ? { promptIds: payload.promptIds.slice(0, -1) }
                  : {}),
              },
            },
          ];
        })
      : modelRecords;
    const restored = buildSessionHistoryFromConversation({
      messages: historyRecords,
    });
    const history = excludeUnanswered(restored.apiHistory);
    if (input.commitCompression)
      client.setCompressionObserver(input.commitCompression, {
        restoreRecentFiles: false,
      });
    // Text-only turns need a visible answer; curated history can drop an
    // empty assistant record while keeping its prompt. Tool-profile turns
    // can carry calls without text and use journal-based group exclusion.
    // テキストのみのターンには目に見える回答が必要。整理済み（curated）の履歴は空のアシスタント記録を落としつつ、
    // そのプロンプトを残すことがある。ツールプロファイルのターンはテキスト無しの呼び出しを持ちうるので、
    // ジャーナルに基づくグループ除外を使う。
    // 【補足】つまり toolTurn が無い場合、回答（思考でないテキスト）を伴わない user/model のペアを履歴から取り除く。
    const answered = (entry: Content | undefined): boolean =>
      entry?.role === 'model' &&
      !!entry.parts?.some((part) => !part.thought && !!part.text);
    client
      .getChat()
      .setHistory(
        input.toolTurn
          ? history
          : history.filter((entry, index) =>
              entry.role === 'user'
                ? answered(history[index + 1])
                : answered(entry),
            ),
      );
    client.getChat().setCompletedToolCallIds?.(restored.completedToolCallIds);
    historyReady = true;
    input.hooks?.setMessagesProvider(() =>
      client.getHistory().map((message) => ({ ...message })),
    );
    // 【補足】最初にモデルへ送る内容。再開時はツール結果（toolTurn.resumeHookResults() で記録済みフック結果を補完したもの。
    // 実装は hosted-workspace-tool-turn.ts）、通常時は加工済みプロンプト＋添付。
    let request: Part[] = input.resumeFromToolResults
      ? ((await input.toolTurn?.resumeHookResults?.(
          input.resumeFromToolResults,
          config.getModel(),
          input.signal,
        )) ?? [...input.resumeFromToolResults])
      : [
          ...(effectivePrompt ? [{ text: effectivePrompt }] : []),
          ...(input.attachmentParts ?? []),
        ];
    const selectedSkills =
      !input.resumeFromToolResults && !input.resumeModel && input.toolTurn
        ? (input.skills?.invocations(effectivePrompt) ?? [])
        : [];
    // 【補足】プロンプトがスキル呼び出し（例: スラッシュ形式）を含む場合、モデルに頼らずクライアント起点の
    // 'skill' ツール呼び出しを合成して先に実行し、その結果を最初のリクエストにする。
    if (selectedSkills.length && input.toolTurn) {
      const calls: ToolCallRequestInfo[] = selectedSkills.map((skill) => ({
        callId: randomUUID(),
        name: 'skill',
        args: { skill, ...input.skills?.userArguments(skill, effectivePrompt) },
        isClientInitiated: true,
        origin: { kind: 'client' },
        prompt_id: input.promptId,
      }));
      const parts: Part[] = calls.map((call) => ({
        functionCall: { id: call.callId, name: call.name, args: call.args },
      }));
      client
        .getChat()
        .setHistory([
          ...history,
          { role: 'user', parts: request },
          { role: 'model', parts },
        ]);
      input.toolTurn.setModelRound?.(input.initialRound ?? 0);
      request = await input.toolTurn.execute(
        calls,
        parts,
        config.getModel(),
        input.signal,
      );
      pendingToolResults = true;
    }
    let preparedRecovery = input.resumeModel?.prepared;
    const latestGuidance = input.history.findLast(
      (record) =>
        record.type === 'user' &&
        record.subtype === 'mid_turn_user_message' &&
        record.daemonPromptId === input.promptId,
    );
    const stopContinuations =
      (await input.hooks?.getStopContinuationOccurrences(
        input.promptId,
        latestGuidance?.uuid,
      )) ?? new Set<string>();
    let guidanceRequest = false;
    // 【補足】ターン途中に届いたユーザーメッセージ（ガイダンス）をキューから取り出し、各々に UserPromptSubmit フックと
    // メモリ想起を適用してコミットし、チャット履歴へ追加する。最後の 1 件を次の request にする。
    // includeRequest が true なら、現在の request（ツール結果など）を先に履歴へ積む。取り込んだら true を返す。
    // 回復中（preparedRecovery あり）は、準備済みリクエストをそのまま再送する必要があるので取り込まない。
    const drainUserMessages = async (
      includeRequest: boolean,
    ): Promise<boolean> => {
      if (!input.userMessages || preparedRecovery) return false;
      input.signal.throwIfAborted();
      const messages = await input.userMessages.claim();
      if (!messages.length) return false;
      const additions: Content[] = [];
      for (const message of messages) {
        input.signal.throwIfAborted();
        let parts = message.parts;
        const submit = await fire(HookEventName.UserPromptSubmit, message.id, {
          prompt: message.text,
          submitted_prompt: message.text,
        });
        if (submit?.shouldStopExecution() || submit?.isBlockingDecision())
          throw new Error('Hook blocked queued user input.');
        const updated = submit?.hookSpecificOutput?.['updatedPrompt'];
        const memoryContext = await input.memory?.recall(
          message.id,
          message.text,
          input.signal,
        );
        const context = [submit?.getAdditionalContext(), memoryContext]
          .filter(Boolean)
          .join('\n');
        if (typeof updated === 'string' || context) {
          parts = [
            {
              text: `${typeof updated === 'string' ? updated : message.text}${context ? `\n${context}` : ''}`,
            },
            ...(message.attachments ?? parts.filter((part) => !part.text)),
          ];
        }
        await input.userMessages.commit(message.id, parts);
        additions.push({ role: 'user', parts });
      }
      stopContinuations.clear();
      client
        .getChat()
        .setHistory([
          ...client.getHistory(),
          ...(includeRequest ? [{ role: 'user', parts: request }] : []),
          ...additions.slice(0, -1),
        ]);
      request = additions.at(-1)!.parts!;
      guidanceRequest = true;
      return true;
    };
    const maxRounds = config.getMaxSessionTurns();
    // 【補足】モデルラウンドの無限ループ。終了条件は return（最終応答・フックによる停止）か例外
    // （中断シグナル・ラウンド上限・フック回復要求など）。continue は Stop フックの継続要求や追加メッセージ時。
    for (
      let round = input.resumeModel?.round ?? input.initialRound ?? 0;
      ;
      round++
    ) {
      input.signal.throwIfAborted();
      input.toolTurn?.setModelRound?.(round);
      if (input.hooks?.hasPendingOperations)
        throw new HostedHookRecoveryRequiredError();
      if (input.toolTurn?.hookStopReason) {
        const text = input.toolTurn.hookStopReason;
        return { text, parts: [{ text }], model: config.getModel() };
      }
      if (maxRounds > 0 && round >= maxRounds)
        throw new HostedModelRoundLimitError();
      await drainUserMessages(true);
      const declarations =
        (await input.toolTurn?.declarations(input.signal)) ?? [];
      client
        .getChat()
        .setTools(
          declarations.length ? [{ functionDeclarations: declarations }] : [],
        );
      if (!preparedRecovery) {
        todoContext = await input.toolTurn?.todoInstructions?.();
        const toolNames = new Set(
          declarations
            .map(({ name }) => name)
            .filter((name): name is string => Boolean(name)),
        );
        const previousTools = injectedTools;
        const toolsChanged =
          !previousTools ||
          toolNames.size !== previousTools.size ||
          [...toolNames].some((name) => !previousTools.has(name));
        const contextAvailable =
          contextWithInstructions(input.workspaceContext?.read()) || undefined;
        const contextChanged =
          (contextAvailable !== undefined || injectedContext !== undefined) &&
          contextAvailable !== injectedContext;
        if (toolsChanged) {
          config.setPromptToolSnapshot(toolNames);
          // Hosted does not expose the local deferred-tool bridge.
          // Hosted はローカルの遅延ツール（deferred-tool）ブリッジを公開しない。
          config.setPromptAgentReachable(toolNames.has(ToolNames.AGENT));
          injectedTools = toolNames;
        }
        if (contextChanged) {
          config.setUserMemory(contextAvailable ?? '');
          injectedContext = contextAvailable;
        }
        // Config changes alone do not update the chat's cached instruction.
        // Config を変えただけでは、チャットがキャッシュしているシステム指示は更新されない。
        if (toolsChanged || contextChanged)
          await client.refreshSystemInstruction();
      }
      // 【補足】ラウンドごとの状態:
      //   - calls: モデルが要求したツール呼び出し / text: 受信テキスト / finished: Finished イベントを受けたか
      //   - modelFailure: 例外がモデル側の失敗か（true の時だけ StopFailure フックを発火する）
      //   - completeAttempt: モデル試行（attempt）の記録を確定する関数。prepare コールバックで送信のたびに作り直す
      //   - modelOccurrence: フックの発生 ID の基になるこの試行の ID
      let calls: ToolCallRequestInfo[] = [];
      let text = '';
      let finished = false;
      let modelFailure = true;
      let completeAttempt:
        | Awaited<ReturnType<ManagedHookModelScope['beginMainAttempt']>>
        | undefined =
        input.prepareModel || input.modelScope?.diagnosticsEnabled
          ? undefined
          : await input.modelScope?.beginMainAttempt(config.getModel());
      let modelOccurrence =
        completeAttempt?.attemptId ?? `${input.promptId}:${round}`;
      let contextWindowSize =
        config.getContentGeneratorConfig()?.contextWindowSize;
      // 【補足】LlmClient がリクエストを組み立てた直後（送信前）に呼ぶコールバック。リトライやモデルフォールバックで
      // 複数回呼ばれうる。処理: コンテキストウィンドウサイズの更新 → （診断有効なら）コンテキスト内訳のスナップショット →
      // 子ルート記録 → 前の試行を確定 → prepareModel で回復用にリクエストを永続化 → 新しい試行を開始。
      const prepare: LlmPreparedRequestCallback = async (
        prepared,
        captureUnsupported,
      ) => {
        const activeConfig = config.getContentGeneratorConfig();
        contextWindowSize =
          prepared.providerPin === llmPreparedProviderPin(activeConfig)
            ? activeConfig?.contextWindowSize
            : undefined;
        const contextSnapshot = input.modelScope?.diagnosticsEnabled
          ? captureManagedContext({
              prepared,
              turnId: input.promptId,
              contextWindowSize,
              autoCompactThreshold: config.getAutoCompactThreshold(),
              mcpToolNames:
                input.toolTurn?.diagnosticMcpToolNames?.() ?? new Set(),
              origins: [
                {
                  category: 'instructionFiles',
                  name: 'Agent instructions',
                  text: input.agentInstructions
                    ? `# Agent instructions\n\n${input.agentInstructions}`
                    : undefined,
                },
                {
                  category: 'instructionFiles',
                  name: 'Extension instructions',
                  text: input.extensionInstructions,
                },
                {
                  category: 'instructionFiles',
                  name: 'Workspace instructions',
                  text: input.workspaceContext?.read(),
                },
                {
                  category: 'skills',
                  name: 'Skill catalog',
                  text: input.skills?.instructions(),
                },
                {
                  category: 'startupContext',
                  name: 'Plan instructions',
                  text: input.toolTurn?.planModeInstructions?.(),
                },
                {
                  category: 'startupContext',
                  name: 'Todo context',
                  text: todoContext,
                },
                {
                  category: 'memoryFiles',
                  name: 'Auto memory',
                  text: config.getAutoMemoryPrompt(),
                },
              ],
            })
          : undefined;
        await captureChildRoute(prepared);
        if (completeAttempt) {
          const previous = completeAttempt;
          completeAttempt = undefined;
          await previous(finished, usage);
        }
        const recoveryRef = await input.prepareModel?.(
          prepared,
          round,
          pendingToolResults,
          input.workspaceContext?.read(),
          captureUnsupported,
        );
        completeAttempt = await input.modelScope?.beginMainAttempt(
          prepared.request.model,
          recoveryRef,
          ...(contextSnapshot ? ([contextSnapshot] as const) : []),
        );
        modelOccurrence = completeAttempt?.attemptId ?? modelOccurrence;
        finished = false;
        usage.length = 0;
      };
      // 【補足】準備済みリクエストのスナップショットを保持する最大バイト数。回復用の永続化や子ルート記録が必要な
      // 時だけ HOSTED_MODEL_REQUEST_BYTES、それ以外は 0（スナップショット不要）。関数オブジェクトにプロパティを
      // 付けられるのは JavaScript の関数が普通のオブジェクトでもあるため。
      prepare.maxSnapshotBytes =
        input.prepareModel ||
        input.publicChildModelRoute ||
        input.toolTurn?.capturesChildModelRoute?.()
          ? HOSTED_MODEL_REQUEST_BYTES
          : 0;
      const usage: unknown[] = [];
      let finalOutputHandled = false;
      try {
        const sendOptions = {
          type:
            guidanceRequest || (round === 0 && !pendingToolResults)
              ? SendMessageType.UserQuery
              : SendMessageType.ToolResult,
          // Published deltas cannot be un-glued after the fact: a cut that
          // already delivered content replays the request, and the RETRY
          // handling below retracts the orphaned prefix (#13319).
          // 公開済みの差分は後から切り離せない。既に内容を配信した後で切断された場合はリクエストを再送し、
          // 下の RETRY 処理が取り残された先頭部分を取り消す（#13319）。
          retractDeliveredOutputOnRetry: true,
          ...(input.prepareModel ||
          input.modelScope?.diagnosticsEnabled ||
          input.publicChildModelRoute ||
          input.toolTurn?.capturesChildModelRoute?.()
            ? { onPreparedRequest: prepare }
            : {}),
        };
        if (config.isUnifiedAgentLoopEnabled('hosted')) {
          // Model-round-only migration (#17248): the shared round forwards the
          // events and collects the calls; the Hosted-specific side effects
          // (durable-feed retraction, usage, model-scope attempts) stay here in
          // onModelEvent. The outer loop keeps its cap, hooks and tool turn.
          // モデルラウンドのみの移行（#17248）: 共通のラウンド処理（runModelRound）がイベントを転送し、ツール呼び出しを
          // 集める。Hosted 固有の副作用（永続フィードの取り消し、usage、モデルスコープの試行）は、ここ onModelEvent に残す。
          // 外側のループは上限・フック・ツールターンを引き続き担う。
          // 【補足】回復中（preparedRecovery あり）は、通常の LlmClient ではなく、準備済みリクエストを再送する
          // Turn を包んだ ModelRoundSource を渡す。`async function*` は非同期ジェネレーター、`yield*` は別の
          // ジェネレーターの値をそのまま委譲して流す構文。
          const recovery = preparedRecovery;
          const source: ModelRoundSource | typeof client = recovery
            ? {
                sendRound: (_round, signal) => {
                  const turn = new Turn(
                    client.getChat(),
                    input.promptId,
                    undefined,
                    undefined,
                    true,
                    prepare,
                  );
                  return (async function* () {
                    yield* turn.run(
                      recovery.request.model,
                      [],
                      signal,
                      recovery,
                    );
                    return turn;
                  })();
                },
              }
            : client;
          const result = await runModelRound(
            source,
            { parts: request, promptId: input.promptId, options: sendOptions },
            input.signal,
            {
              onModelEvent: async (event) => {
                if (event.type === LlmEventType.Content) {
                  text += event.value;
                  await textDeltas?.delta(event.value);
                } else if (event.type === LlmEventType.Finished) {
                  finished = true;
                  const reported = event.value?.usageMetadata;
                  if (reported) {
                    const snapshot: Record<string, unknown> = { ...reported };
                    delete snapshot['contextWindowSize'];
                    if (
                      typeof contextWindowSize === 'number' &&
                      Number.isSafeInteger(contextWindowSize) &&
                      contextWindowSize > 0
                    )
                      snapshot['contextWindowSize'] = contextWindowSize;
                    usage.push(snapshot);
                  } else usage.push(null);
                } else if (event.type === LlmEventType.Retry) {
                  if (!event.isContinuation) {
                    await textDeltas?.retract();
                    text = '';
                  }
                } else if (event.type === LlmEventType.ModelFallback) {
                  contextWindowSize = undefined;
                  if (!input.prepareModel && input.modelScope) {
                    const previous = completeAttempt;
                    completeAttempt = undefined;
                    await previous?.(false, usage);
                    finished = false;
                    usage.length = 0;
                    completeAttempt = await input.modelScope.beginMainAttempt(
                      event.toModel,
                    );
                    modelOccurrence =
                      completeAttempt.attemptId ?? modelOccurrence;
                  }
                  await textDeltas?.retract();
                  text = '';
                } else if (event.type === LlmEventType.ToolCallRequest) {
                  if (!input.toolTurn) {
                    modelFailure = false;
                    throw new Error(
                      'Hosted Harness no-tool turn refused a tool call.',
                    );
                  }
                } else if (
                  event.type === LlmEventType.ToolCallConfirmation ||
                  event.type === LlmEventType.ToolCallResponse
                ) {
                  modelFailure = false;
                  throw new Error(
                    'Hosted Harness no-tool turn refused a tool call.',
                  );
                } else if (event.type === LlmEventType.Error) {
                  throw new HostedModelApiError(event.value.error);
                } else if (event.type === LlmEventType.UserCancelled) {
                  modelFailure = false;
                  throw new Error('Hosted Harness turn was cancelled.');
                } else if (event.type === LlmEventType.MaxSessionTurns) {
                  modelFailure = false;
                  throw new HostedModelRoundLimitError();
                } else if (
                  event.type !== LlmEventType.ChatCompressed &&
                  event.type !== LlmEventType.Thought &&
                  event.type !== LlmEventType.Citation
                ) {
                  modelFailure = false;
                  throw new Error(
                    'Hosted Harness model returned an unsupported continuation.',
                  );
                }
              },
            },
          );
          calls = result.calls;
          preparedRecovery = undefined;
          guidanceRequest = false;
        } else {
          // 【補足】従来経路: ストリーム（AsyncGenerator）を for await で直接読み、イベント種別ごとに処理する。
          // 上の onModelEvent とほぼ同じ処理で、Content はテキスト蓄積と差分公開、Finished は usage 記録、
          // Retry / ModelFallback は公開済み差分の取り消し、Error は HostedModelApiError、
          // ツールなしターンでのツール要求や未対応イベントは例外にする。
          const stream = preparedRecovery
            ? new Turn(
                client.getChat(),
                input.promptId,
                undefined,
                undefined,
                true,
                prepare,
              ).run(
                preparedRecovery.request.model,
                [],
                input.signal,
                preparedRecovery,
              )
            : client.sendMessageStream(
                request,
                input.signal,
                input.promptId,
                sendOptions,
              );
          preparedRecovery = undefined;
          guidanceRequest = false;
          for await (const event of stream) {
            if (event.type === LlmEventType.Content) {
              text += event.value;
              await textDeltas?.delta(event.value);
            } else if (event.type === LlmEventType.Finished) {
              finished = true;
              const reported = event.value?.usageMetadata;
              if (reported) {
                const snapshot: Record<string, unknown> = { ...reported };
                delete snapshot['contextWindowSize'];
                if (
                  typeof contextWindowSize === 'number' &&
                  Number.isSafeInteger(contextWindowSize) &&
                  contextWindowSize > 0
                )
                  snapshot['contextWindowSize'] = contextWindowSize;
                usage.push(snapshot);
              } else usage.push(null);
            } else if (event.type === LlmEventType.Retry) {
              calls = [];
              if (!event.isContinuation) {
                // A restarted attempt replaces what the failed one published:
                // retract the orphaned prefix from the durable feed before the
                // replay's own deltas arrive (#13319).
                // 再開された試行は、失敗した試行が公開した内容を置き換える。再送分の差分が届く前に、
                // 取り残された先頭部分を永続フィードから取り消す（#13319）。
                await textDeltas?.retract();
                text = '';
              }
            } else if (event.type === LlmEventType.ModelFallback) {
              contextWindowSize = undefined;
              if (!input.prepareModel && input.modelScope) {
                const previous = completeAttempt;
                completeAttempt = undefined;
                await previous?.(false, usage);
                finished = false;
                usage.length = 0;
                completeAttempt = await input.modelScope.beginMainAttempt(
                  event.toModel,
                );
                modelOccurrence = completeAttempt.attemptId ?? modelOccurrence;
              }
              await textDeltas?.retract();
              calls = [];
              text = '';
            } else if (
              event.type === LlmEventType.ToolCallRequest &&
              input.toolTurn
            ) {
              calls.push(event.value);
            } else if (
              event.type === LlmEventType.ToolCallRequest ||
              event.type === LlmEventType.ToolCallConfirmation ||
              event.type === LlmEventType.ToolCallResponse
            ) {
              modelFailure = false;
              throw new Error(
                'Hosted Harness no-tool turn refused a tool call.',
              );
            } else if (event.type === LlmEventType.Error) {
              // Format rather than flatten: the formatter keeps a resolved provider
              // request id on the message, so the daemon stderr line and the
              // StopFailure hook's error_details keep an id the operator can
              // quote to their provider.
              // 平坦化せずに整形する: 整形処理は解決済みのプロバイダーリクエスト ID をメッセージに残すので、
              // デーモンの stderr 行と StopFailure フックの error_details に、運用者がプロバイダーへ伝えられる ID が残る。
              throw new HostedModelApiError(event.value.error);
            } else if (event.type === LlmEventType.UserCancelled) {
              modelFailure = false;
              throw new Error('Hosted Harness turn was cancelled.');
            } else if (event.type === LlmEventType.MaxSessionTurns) {
              modelFailure = false;
              throw new HostedModelRoundLimitError();
            } else if (
              event.type !== LlmEventType.ChatCompressed &&
              event.type !== LlmEventType.Thought &&
              event.type !== LlmEventType.Citation
            ) {
              modelFailure = false;
              throw new Error(
                'Hosted Harness model returned an unsupported continuation.',
              );
            }
          }
        }
        if (!finished)
          throw new Error('Hosted Harness model turn did not finish.');
        // 【補足】ツール結果を送った後の最終応答（ツール呼び出し無し）で、フックも追加メッセージも無い単純な場合は、
        // completeFinalOutput で試行の確定と最終出力の記録をまとめて行う（finally での通常の確定はスキップ）。
        if (
          input.completeFinalOutput &&
          completeAttempt &&
          input.toolTurn &&
          pendingToolResults &&
          !input.hooks &&
          !input.userMessages &&
          calls.length === 0
        ) {
          const output = client.getHistory().at(-1);
          if (
            output?.role !== 'model' ||
            !output.parts ||
            output.parts.some((part) => part.functionCall)
          )
            throw new Error('Hosted final model output is unavailable.');
          finalOutputHandled = true;
          await input.completeFinalOutput(
            completeAttempt,
            usage,
            structuredClone(output.parts),
            config.getModel(),
          );
        }
      } catch (cause) {
        if (
          modelFailure &&
          !input.signal.aborted &&
          !(cause instanceof HostedHookRecoveryRequiredError) &&
          !(cause instanceof LlmRequestPreparationError)
        ) {
          await fire(
            HookEventName.StopFailure,
            `${modelOccurrence}:model-failure`,
            {
              error: 'unknown',
              error_details:
                cause instanceof Error ? cause.message : String(cause),
              last_assistant_message: text,
            },
          );
        }
        throw cause;
      } finally {
        if (!finalOutputHandled) await completeAttempt?.(finished, usage);
      }
      if (pendingToolResults && input.toolTurn) {
        await input.toolTurn.consumeResults();
        pendingToolResults = false;
      }
      let suppressDisplay = false;
      // 【補足】ツール呼び出しが無い＝モデルが応答を終えたラウンド。Stop フックが継続理由を返せば、それを次の
      // request として続行する（ただし継続回数が stopHookBlockingCap に達したら警告して打ち切る）。
      // その後 MessageDisplay フックで表示抑制（suppressOutput）を判定する。
      if (calls.length === 0) {
        const stopOccurrence = hostedHookOccurrenceId(
          HookEventName.Stop,
          modelOccurrence,
        );
        // The current occurrence can already be saved when replaying a round.
        // ラウンドを再実行している場合、現在の発生 ID は既に保存済みのことがある（ので一旦除いて数え直す）。
        stopContinuations.delete(stopOccurrence);
        const stopped = await fire(HookEventName.Stop, modelOccurrence, {
          stop_hook_active: stopContinuations.size > 0,
          last_assistant_message: text,
        });
        input.signal.throwIfAborted();
        const continuation = (
          stopped as StopHookOutput | undefined
        )?.getContinuationReason();
        if (continuation !== undefined) {
          stopContinuations.add(stopOccurrence);
          if (stopContinuations.size < stopHookBlockingCap) {
            request = [{ text: continuation }];
            continue;
          }
          writeStderrLineSafe(
            formatStopHookBlockingCapWarning('Stop', stopHookBlockingCap),
          );
        }
        const display = await fire(
          HookEventName.MessageDisplay,
          modelOccurrence,
          {
            message_id: modelOccurrence,
            displayed_text: text,
            is_final: true,
          },
        );
        suppressDisplay = display?.suppressOutput ?? false;
        if (suppressDisplay) text = '';
      }
      const output = client.getHistory().at(-1);
      if (output?.role !== 'model' || !output.parts)
        throw new Error('Hosted model output is unavailable.');
      const parts = structuredClone(output.parts);
      if (calls.length === 0 && input.userMessages) {
        const waiting =
          maxRounds > 0 && round + 1 >= maxRounds
            ? []
            : await input.userMessages.claim();
        if (waiting.length) {
          await input.userMessages.commitAssistant(
            suppressDisplay ? [] : parts,
            config.getModel(),
          );
          // Keep the final assistant record ahead of newly admitted guidance.
          // 最終のアシスタント記録を、新たに受け付けたガイダンスより前に置く。
          // 【補足】既に claim 済みの waiting を返す一時的な userMessages に差し替えて drainUserMessages を呼び、
          // finally で元に戻す（二重 claim を避けるための小技）。
          const original = input.userMessages;
          input.userMessages = { ...original, claim: async () => waiting };
          try {
            await drainUserMessages(false);
          } finally {
            input.userMessages = original;
          }
          continue;
        }
      }
      if (!input.toolTurn)
        return {
          text,
          parts: suppressDisplay ? [] : parts,
          model: config.getModel(),
        };
      // 【補足】履歴上の functionCall とストリームで受けた calls が同数・同順・同名であることを確認し、
      // 履歴側の ID をストリーム側の callId にそろえる（ツール結果との対応付けを一致させるため）。
      const functions = parts.filter((part) => part.functionCall);
      if (functions.length !== calls.length)
        throw new Error('Hosted model call history is inconsistent.');
      for (const [index, part] of functions.entries()) {
        const call = calls[index];
        if (part.functionCall!.name !== call.name)
          throw new Error('Hosted model call identity changed.');
        part.functionCall!.id = call.callId;
      }
      if (calls.length === 0)
        return {
          text,
          parts: suppressDisplay ? [] : parts,
          model: config.getModel(),
        };
      request = await input.toolTurn.execute(
        calls,
        parts,
        config.getModel(),
        input.signal,
      );
      pendingToolResults = true;
    }
  } catch (cause) {
    // 【補足】ツール結果を未消費のまま失敗し、最終出力確定の経路がある場合は、ツール回復が必要な例外に包み直す
    // （呼び出し元が再開処理へ回せるように）。記録エラーや既に回復要求の例外はそのまま投げる。
    if (
      cause instanceof ManagedSessionRecordError ||
      cause instanceof HostedToolRecoveryRequiredError
    )
      throw cause;
    if (pendingToolResults && input.completeFinalOutput)
      throw new HostedToolRecoveryRequiredError(cause);
    throw cause;
  } finally {
    input.hooks?.setMessagesProvider(undefined);
    // The loop classifier is only valid for this turn; clear it so a later
    // turn cannot arm against a finished turn's closure (and the funnel's
    // "no active classifier" refusal stays reachable).
    // ループ分類器はこのターンの間だけ有効。後のターンが終了済みターンのクロージャに対して登録できないよう
    // クリアする（そうすれば受付窓口（funnel）の「有効な分類器が無い」という拒否が引き続き到達可能になる）。
    input.setLoopClassifier?.(undefined);
    try {
      await config.shutdown({
        shutdownTelemetry: false,
        strictResourceCleanup: true,
      });
    } catch (cause) {
      writeStderrLineSafe(
        `qwen serve: Hosted Harness model cleanup failed: ${String(cause)}`,
      );
    }
  }
}
