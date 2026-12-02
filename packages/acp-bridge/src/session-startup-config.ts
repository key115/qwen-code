/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 新規セッション作成時に指定できる「起動時設定（startupConfig）」
// （使用するモデルサービス ID と推論強度 reasoningEffort）の検証と適用を担う。
// - parseSessionStartupConfig(): HTTP リクエストボディの startupConfig を検証する。
//   呼び出し元: packages/cli/src/serve/routes/session.ts、routes/standalone-sessions.ts、
//   acp-http/dispatch.ts、conversations/standalone-session-service.ts
// - applySessionStartupConfig(): 作成直後のセッションへ ACP の setSessionConfigOption で
//   model → reasoning_effort の順に設定し、子プロセスが本当に受け入れたかを確認する。
//   呼び出し元: packages/acp-bridge/src/session-control-plane.ts の doSpawn()、
//   packages/cli/src/serve/conversations/standalone-session-service.ts
// 適用に失敗した場合、呼び出し元はセッションを閉じる（ロールバック）ので、エラーにセッション ID を載せている。
import {
  REASONING_EFFORT_TIERS,
  type ReasoningEffort,
} from '@qwen-code/qwen-code-core/core/reasoning-effort.js';
import { MAX_CRON_TASK_ROUTING_ID_LENGTH } from '@qwen-code/qwen-code-core/services/cronTasksFile.js';
import type { AcpSessionBridge } from './bridgeTypes.js';

// 【補足】起動時設定。reasoningEffort は推論強度の段階（low/medium/high/xhigh/max）に加え、
// 'default'（プロバイダー既定に任せる）と 'none'（推論を無効化）を取りうる。
export interface SessionStartupConfig {
  modelServiceId: string;
  reasoningEffort?: ReasoningEffort | 'default' | 'none';
}

// 【補足】適用結果。effectiveReasoning は実際に有効になった推論状態を表す判別可能ユニオン
// （discriminated union: state フィールドの値で型が決まる）:
// - enabled: 推論有効（effort があればその段階）
// - disabled: 推論無効（'none' を選んだ場合）
// - provider-default: 段階を指定せずプロバイダー既定に任せている
export interface SessionStartupConfigApplied extends SessionStartupConfig {
  effectiveReasoning?:
    | { state: 'enabled'; effort?: ReasoningEffort }
    | { state: 'disabled' }
    | { state: 'provider-default' };
}

// 【補足】起動時設定のエラー。code は 2 種類:
// - invalid_startup_config: 入力自体が不正（セッション作成前に検出、HTTP 400 相当）
// - startup_config_rejected: 子プロセスが設定を拒否した、または設定結果を確認できなかった
// `override readonly name` は Error.name を上書きしていることを明示する（override キーワード）。
export class SessionStartupConfigError extends Error {
  override readonly name = 'SessionStartupConfigError';

  constructor(
    readonly code: 'invalid_startup_config' | 'startup_config_rejected',
    message: string,
    /**
     * The session the rejected selection was applied to. Present on
     * `startup_config_rejected` so a caller that never supplied an id (or
     * whose id the child did not honor) can still name the orphaned
     * recording for rollback; absent on `invalid_startup_config`, which is
     * raised before any session exists.
     *
     * 日本語
     * 拒否された選択が適用されたセッションの ID。`startup_config_rejected` のときに付く。
     * これにより、ID を指定しなかった（あるいは指定した ID を子プロセスが採用しなかった）
     * 呼び出し元でも、ロールバックのために取り残された記録を特定できる。
     * `invalid_startup_config` はセッションが存在する前に発生するので付かない。
     */
    readonly sessionId?: string,
  ) {
    super(message);
  }
}

export function isSessionStartupConfigError(
  error: unknown,
): error is Pick<SessionStartupConfigError, 'code' | 'message' | 'sessionId'> {
  // Split bundles can load distinct constructors for the same error contract.
  // 日本語
  // バンドルが分割されていると、同じエラー契約に対して別々のコンストラクタが読み込まれることがある。
  // 【補足】そのため `instanceof SessionStartupConfigError` ではなく、code と message の形
  // （ダックタイピング）で判定している。戻り値の `Pick<...>` は指定したプロパティだけを持つ型。
  return (
    error !== null &&
    typeof error === 'object' &&
    'code' in error &&
    (error.code === 'invalid_startup_config' ||
      error.code === 'startup_config_rejected') &&
    'message' in error &&
    typeof error.message === 'string'
  );
}

// 【補足】値が推論強度の有効な選択肢（'default' / 'none' / 各段階）かどうかの型ガード。
// `NonNullable<T>` は T から null と undefined を除いた型。
function isReasoningSelection(
  value: unknown,
): value is NonNullable<SessionStartupConfig['reasoningEffort']> {
  return (
    typeof value === 'string' &&
    (value === 'default' ||
      value === 'none' ||
      REASONING_EFFORT_TIERS.some((tier) => tier === value))
  );
}

// 【補足】startupConfig の検証。value が undefined なら「指定なし」として undefined を返す。
// 次のいずれかに当たれば invalid_startup_config を投げる:
// - オブジェクトでない／配列／modelServiceId・reasoningEffort 以外のキーがある
// - modelServiceId が文字列でない・空白のみ・256 文字超・制御文字を含む
// - reasoningEffort が不正
// - リクエストの旧形式トップレベル modelServiceId と併用している（request.modelServiceId）
// - sessionScope が 'single'（既存セッションへ attach しうるため、新規作成時の設定を保証できない）【推測】
// 成功時は modelServiceId を trim し、reasoningEffort は指定されたときだけ含めて返す。
export function parseSessionStartupConfig(
  value: unknown,
  request: { modelServiceId?: unknown; sessionScope?: unknown } = {},
): SessionStartupConfig | undefined {
  if (value === undefined) return undefined;
  const config = value as Partial<SessionStartupConfig> | null;
  if (
    !config ||
    typeof config !== 'object' ||
    Array.isArray(config) ||
    Object.keys(config).some(
      (key) => key !== 'modelServiceId' && key !== 'reasoningEffort',
    ) ||
    typeof config.modelServiceId !== 'string' ||
    !config.modelServiceId.trim() ||
    config.modelServiceId.length > MAX_CRON_TASK_ROUTING_ID_LENGTH ||
    // Control characters survive the trim and length checks and would
    // ride into core's refusal messages; refuse them at the boundary.
    // 日本語
    // 制御文字は trim や長さのチェックをすり抜け、core 側の拒否メッセージに紛れ込んでしまう。
    // そのため境界（入力受付時点）で拒否する。
    // 【補足】`\p{Cc}` は Unicode の制御文字カテゴリにマッチする（u フラグが必要）。
    /\p{Cc}/u.test(config.modelServiceId) ||
    (config.reasoningEffort !== undefined &&
      !isReasoningSelection(config.reasoningEffort)) ||
    request.modelServiceId !== undefined ||
    request.sessionScope === 'single'
  ) {
    throw new SessionStartupConfigError(
      'invalid_startup_config',
      'startupConfig requires modelServiceId (1-256 characters) and an optional valid reasoningEffort, without unknown fields, a legacy modelServiceId or single session scope.',
    );
  }
  return {
    modelServiceId: config.modelServiceId.trim(),
    ...(config.reasoningEffort !== undefined
      ? { reasoningEffort: config.reasoningEffort }
      : {}),
  };
}

// 【補足】setSessionConfigOption の失敗を変換する。戻り値型 `never` は「必ず例外を投げ、
// 正常に戻らない」ことを表す。JSON-RPC のエラーコード -32602（Invalid params）の場合だけ
// startup_config_rejected に変換し、それ以外は元のエラーをそのまま再送出する。
function rejectInvalidSelection(error: unknown, sessionId: string): never {
  if (
    error === null ||
    typeof error !== 'object' ||
    !('code' in error) ||
    !('message' in error) ||
    typeof error.message !== 'string'
  ) {
    throw error;
  }
  // Only a deterministic parameter rejection is a definite, client-caused
  // refusal: the child maps its own caller-caused setter refusals (an
  // unknown or media-only primary model, an unsupported effort) to
  // invalidParams. Internal errors (-32603) also carry auth, credential,
  // timeout and transport failures — uncertain outcomes that stay unmapped.
  // 日本語
  // 確定的でクライアント起因の拒否といえるのは、決定論的なパラメータ拒否だけ。子プロセスは
  // 呼び出し側に原因がある設定拒否（未知のモデルやメディア専用のモデルを主モデルに指定した、
  // 非対応の推論強度など）を invalidParams にマップしている。内部エラー（-32603）には
  // 認証・資格情報・タイムアウト・通信の失敗も含まれ、結果が不確実なのでマップせずそのままにする。
  if (error.code === -32602) {
    throw new SessionStartupConfigError(
      'startup_config_rejected',
      error.message,
      sessionId,
    );
  }
  throw error;
}

// 【補足】起動時設定をセッションに適用する。処理の流れ:
// 1. configId 'model' を設定し、応答の configOptions に model の currentValue があることを確認
//    （無ければ「モデル選択が確認できない」として rejected）。
// 2. reasoningEffort 未指定ならモデルだけで終了。
// 3. configId 'reasoning_effort' を設定し、応答で (a) モデルが 1 で確定した値のまま、
//    (b) 推論選択が有効な値、(c) 'default' 以外なら要求どおりの値、であることを確認。
// 4. reasoning オプションの _meta['qwenCode/reasoning'].toggleOnly を見て effectiveReasoning を決める。
//    toggleOnly（オン/オフのみで段階を選べないモデル）で 'default' のときは enabled 扱い。
// bridge 引数の型 `Pick<AcpSessionBridge, 'setSessionConfigOption'>` は、必要なメソッドだけを
// 要求する構造的型付けで、テストではこのメソッドだけ持つモックを渡せる。
export async function applySessionStartupConfig(
  bridge: Pick<AcpSessionBridge, 'setSessionConfigOption'>,
  sessionId: string,
  config: SessionStartupConfig,
): Promise<SessionStartupConfigApplied> {
  const model = await bridge
    .setSessionConfigOption(sessionId, {
      sessionId,
      configId: 'model',
      value: config.modelServiceId,
    })
    .catch((error: unknown) => rejectInvalidSelection(error, sessionId));
  const modelServiceId = model.configOptions?.find(
    (option) => option.id === 'model',
  )?.currentValue;
  if (!modelServiceId) {
    throw new SessionStartupConfigError(
      'startup_config_rejected',
      'The session did not confirm its model selection.',
      sessionId,
    );
  }
  if (config.reasoningEffort === undefined) return { modelServiceId };
  const result = await bridge
    .setSessionConfigOption(sessionId, {
      sessionId,
      configId: 'reasoning_effort',
      value: config.reasoningEffort,
    })
    .catch((error: unknown) => rejectInvalidSelection(error, sessionId));
  const reasoning = result.configOptions?.find(
    (option) => option.id === 'reasoning_effort',
  );
  const currentModel = result.configOptions?.find(
    (option) => option.id === 'model',
  )?.currentValue;
  const selection = reasoning?.currentValue;
  if (
    currentModel !== modelServiceId ||
    !isReasoningSelection(selection) ||
    (config.reasoningEffort !== 'default' &&
      selection !== config.reasoningEffort)
  ) {
    throw new SessionStartupConfigError(
      'startup_config_rejected',
      'The session did not confirm its model and reasoning selection.',
      sessionId,
    );
  }
  const meta = reasoning?._meta?.['qwenCode/reasoning'];
  const toggleOnly =
    meta !== null &&
    typeof meta === 'object' &&
    'toggleOnly' in meta &&
    meta.toggleOnly === true;
  return {
    modelServiceId,
    reasoningEffort: config.reasoningEffort,
    effectiveReasoning:
      selection === 'none'
        ? { state: 'disabled' }
        : selection === 'default'
          ? toggleOnly
            ? { state: 'enabled' }
            : { state: 'provider-default' }
          : { state: 'enabled', effort: selection },
  };
}
