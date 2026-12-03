/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SystemPrompt } from '../prompts/types.js';
import { randomUUID } from 'node:crypto';
import type { Config } from '../config/config.js';
import {
  createConversationMessageAccessors,
  type AgentLoopContext,
} from '../config/agent-loop-context.js';
import { buildPermissionContext } from '../agents/agent-context-factory.js';
import { wrapWithParentToolSchemas } from '../agents/fork-subagent.js';
import type { CacheSafeQuerySnapshot } from '../core/cache-safe-query-snapshot.js';
import type {
  ForkedAgentCompletion,
  ForkedAgentParams,
  ForkedAgentResult,
} from '../core/forkedAgent.js';
import { runForkedAgent } from '../core/forkedAgent.js';
import { ToolRegistry } from '../tools/tool-registry.js';

import {
  GLOB_TOOL_NAME,
  GREP_TOOL_NAME,
  READ_FILE_TOOL_NAME,
} from '../tools/tool-names.js';
import type { Message as TranscriptMessage } from '../protocol/transcript/message.js';
import { getAssistantTextBlocks } from '../protocol/transcript/message-utils.js';
import type { BusinessInfo } from '../qoder/business-info.js';
import { buildForkContextMessages } from '../utils/forkContextUtils.js';
import { buildModelProjectionOptions } from '../utils/modelProjectionOptions.js';
import {
  getForkCompletionBilling,
  type ForkCompletionBilling,
} from '../model-request/credit-usage.js';
import {
  collectCompletedToolUseNames,
  scoreTurnReview,
} from './turnReviewScoring.js';
import {
  SKILL_EVOLUTION_CREATE_AUDIT,
  SKILL_EVOLUTION_STRONG_SIGNALS,
  SKILL_EVOLUTION_UPDATE_AUDIT,
} from './skillEvolutionReviewCriteria.js';

import type { SkillSource } from '../skills/skillManager.js';

// 【補足】このファイルの役割: 会話のターン完了ごとに「この会話からスキル（SKILL.md の再利用手順書）を
// 新規作成／更新すべきか」を判定し、提案（suggestion）を返すサービス。
// 仕組みの概要:
//  1. ターンごとにユーザー入力量・ターン数・ツール呼び出し数などからスコアを積算（turnReviewScoring.ts）
//  2. スコアが閾値（既定 8）以上かつクールダウン（既定 10 分）明けなら、レビュー用の
//     「フォークエージェント（forked agent: 親の会話文脈を引き継いだ使い捨ての子エージェント）」を起動
//  3. 子エージェントは Read/Glob/Grep だけ使え、JSON で提案を返す
//  4. JSON を検証・フィルタし、callbacks.onResult で結果（suggested / no_change / skipped / failed）を通知
// 本クラスは packages/harness/core/src/index.ts から公開され、ホスト側（CLI/製品）がターン完了時に
// reviewTurn() を呼ぶ想定【推測】。判定基準の文面は skillEvolutionReviewCriteria.ts にある。

// 【補足】以下は内部用の型エイリアス群。`type X = {...}` は Java のクラス／レコードではなく
// 「形」だけを表す型定義で、実行時には存在しない。
// スキルを置くルートディレクトリ（ID とパス）。
type SkillEvolutionRoot = {
  id: string;
  dir: string;
};
// 【補足】今回の会話で有効（ロード済み）なスキル。source が 'user' のものだけが更新対象になれる。
type SkillEvolutionActiveSkill = {
  id: string;
  source?: SkillSource;
};
// 【補足】レビュー機能の設定。configure() で渡され、未設定（undefined）ならレビュー機能は無効。
type SkillEvolutionGenerationConfig = {
  prompt?: string;
  maxSuggestions?: number;
  reviewThreshold?: number;
};
// 【補足】LLM が返す提案 1 件。action は新規作成 'create' か既存更新 'update'。confidence は 0〜1。
type SkillEvolutionSuggestionInput = {
  skillName: string;
  action: 'create' | 'update';
  summary: string;
  confidence: number;
  rationale?: string;
};
// 【補足】reviewTurn() に渡す「完了したターン」の情報。会話メッセージ、スキルのルート、
// 親リクエストの ID・業務情報（課金の紐づけ用）、プロンプトキャッシュ再利用用のスナップショットなど。
// hostReviewApproved が true ならホスト側で既にレビュー実施を決めたので、スコア判定を飛ばす。
type SkillEvolutionTurnContext = {
  prompt: string;
  messages: TranscriptMessage[];
  roots: readonly SkillEvolutionRoot[];
  activeSkills: readonly SkillEvolutionActiveSkill[];
  existingSkillNames: readonly string[];
  systemPrompt?: SystemPrompt;
  parentRequestId?: string;
  parentRequestSetId?: string;
  parentBusinessInfo?: Readonly<BusinessInfo>;
  customContext?: Readonly<Record<string, string>>;
  hostReviewApproved?: boolean;
  cacheSafeQuerySnapshot?: CacheSafeQuerySnapshot;
};
// 【補足】onResult で通知されるレビュー結果。status の意味:
// - 'suggested': 提案あり / 'no_change': レビューしたが提案なし
// - 'skipped': スコア不足かクールダウン中で実施せず（reason に理由）/ 'failed': 実行・解析に失敗
export type SkillEvolutionReviewResult = {
  status: 'suggested' | 'no_change' | 'skipped' | 'failed';
  attemptId: string;
  reason?: string;
  origin: 'turn_complete';
  reviewScore?: number;
  sourceRequestIds?: string[];
  modelRequestIds?: string[];
  suggestions: SkillEvolutionSuggestionInput[];
  durationMs: number;
  usage?: ForkedAgentCompletion['totalUsage'];
};
type SkillEvolutionReviewCallbacks = {
  onResult?: (result: SkillEvolutionReviewResult) => void | Promise<void>;
};

// 【補足】レビュー実行中に届いた次のターンを保留しておく 1 件分のキュー要素。
type PendingSkillEvolutionReview = {
  ctx: SkillEvolutionTurnContext;
  runner: SkillEvolutionForkRunner;
};

// 【補足】`Pick<T, 'a' | 'b'>` は型 T から指定プロパティだけを抜き出したユーティリティ型。
// フォークエージェント起動パラメータのうち、このサービスがジョブごとに指定する部分だけを表す。
type SkillEvolutionForkJob = Pick<
  ForkedAgentParams,
  | 'prompt'
  | 'promptId'
  | 'forkLabel'
  | 'maxTurns'
  | 'customContext'
  | 'toolRegistry'
  | 'agentContext'
  | 'onCompleted'
>;

// 【補足】フォークエージェントを実際に走らせる実行器。テストではモックに差し替えられるよう
// 抽象化されている（reviewTurn の第 2 引数）。
type SkillEvolutionForkRunner = {
  run(job: SkillEvolutionForkJob): Promise<ForkedAgentResult>;
};

// 【補足】レビュー実施の既定スコア閾値、スコアの上限、連続レビューを防ぐクールダウン（10 分）。
// `60_000` の `_` は数値の桁区切り（Java と同じ書き方）。
export const DEFAULT_SKILL_EVOLUTION_REVIEW_THRESHOLD = 8;
const MAX_SKILL_EVOLUTION_REVIEW_SCORE = 10;
export const DEFAULT_SKILL_EVOLUTION_COOLDOWN_MS = 10 * 60_000;

// 【補足】子エージェントへ渡す判定ガイダンス（プロンプト本文）を組み立てる。
// 要旨: 試行錯誤・軌道修正・ユーザーの期待とのずれを伴う非自明なやり方に注目して、永続的なスキル改善が
// 生まれたかを評価せよ。メモリ（常にコンテキストに入る簡潔なルール）とスキル（必要時に読む手順書）は
// 排他的ではない。命名は小文字ハイフン区切り、要約はユーザーの言語で、confidence 0.6 以上のみ、
// 最大 maxSuggestions 件。
function buildSkillEvolutionReviewGuidance(maxSuggestions: number): string {
  return `Evaluate whether the conversation produced a durable skill improvement. Focus on non-trivial approaches involving trial-and-error, course correction, or a mismatch between the user's expected and actual method.

${SKILL_EVOLUTION_STRONG_SIGNALS}

${SKILL_EVOLUTION_UPDATE_AUDIT}

${SKILL_EVOLUTION_CREATE_AUDIT}

Memory and skills are not mutually exclusive. Memory is always-in-context concise rules; skills are on-demand playbooks for tool chains and output formats. Do not skip a skill suggestion just because the rule is already in memory.

Suggestion rules:
- skillName: lowercase words separated by hyphens
- action: "create" for a new skill, "update" for an existing loaded skill
- summary and rationale: match the user's language
- confidence: 0 to 1; only return suggestions with confidence >= 0.6
- Return at most ${maxSuggestions} suggestions.`;
}

// 【補足】レビュー試行の失敗を表す例外。失敗時でもトークン使用量（completion）や所要時間を
// 結果通知に含められるよう、それらを保持する。コンストラクタ引数の `readonly` は
// 「引数をそのまま同名の読み取り専用フィールドにする」TypeScript のパラメータプロパティ構文。
class SkillEvolutionReviewAttemptError extends Error {
  constructor(
    message: string,
    readonly attemptId: string,
    readonly completion: ForkedAgentCompletion | undefined,
    readonly durationMs: number,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

// 【補足】フォーク完了情報からトークン使用量と課金情報を作る。リクエスト単位の credits は一度
// 取り除き（分割代入の残余 `...usage`）、課金計算（getForkCompletionBilling）で得た credits があれば
// そちらで置き換える。
function buildSkillEvolutionCompletionUsage(
  completion: ForkedAgentCompletion | undefined,
): {
  usage: ForkedAgentCompletion['totalUsage'] | undefined;
  billing: ForkCompletionBilling | undefined;
} {
  if (!completion) {
    return { usage: undefined, billing: undefined };
  }

  const { credits: _requestLevelCredits, ...usage } = completion.totalUsage;
  const billing = getForkCompletionBilling(completion);
  return {
    usage:
      billing.credits === undefined
        ? usage
        : { ...usage, credits: billing.credits },
    billing,
  };
}

// 【補足】レビュー用子エージェントの道具立てを作る。
// - 親のツールレジストリから Read / Glob / Grep だけを複製した専用レジストリ（＝読み取り専用）
// - そのレジストリと権限コンテキストを持つ AgentLoopContext
// - wrapWithParentToolSchemas(): 親と同じツールスキーマを LLM に見せることで、親会話の
//   プロンプトキャッシュを再利用しやすくする【推測】
// 注: 引数 roots は現在使われていない（下の TODO 参照）。
function buildSkillEvolutionForkBridge(
  config: Config,
  roots: readonly SkillEvolutionRoot[],
  parentToolSchemas: CacheSafeQuerySnapshot['toolSchemas'] | undefined,
): { toolRegistry: ToolRegistry; agentContext: AgentLoopContext } {
  const promptId = `skill-evolution-fork-${randomUUID().slice(0, 8)}`;
  const registry = new ToolRegistry(config);
  const parent = config.getToolRegistry();
  const allowed = new Set([
    READ_FILE_TOOL_NAME,
    GLOB_TOOL_NAME,
    GREP_TOOL_NAME,
  ]);
  for (const tool of parent.getAllTools())
    if (allowed.has(tool.name)) registry.registerTool(tool.clone());
  registry.sortTools();
  const context: AgentLoopContext = {
    config,
    promptId,
    toolRegistry: registry,
    toolCallSnapshots: config.toolCallSnapshots,
    permission: config.permission,
    // Restricted fork: Read/Glob/Grep allowed by session rule; anything else
    // asks, and the fork's refuse-ask handler denies it.
    // TODO(cutover): the legacy context also whitelisted the skill roots for
    // reads (sdkMemoryRoots); reads outside the workspace roots are not yet
    // re-granted here.
    //
    // 日本語
    // 制限付きフォーク: Read/Glob/Grep はセッションルールで許可される。それ以外はすべて「確認（ask）」に
    // なり、フォーク側の ask 拒否ハンドラーがそれを却下する。
    // TODO(cutover): 旧来のコンテキストでは、スキルのルートも読み取り許可リスト（sdkMemoryRoots）に
    // 入れていた。ワークスペースのルート外の読み取りは、ここではまだ再許可されていない。
    permissionContext: () => buildPermissionContext([...allowed]),
    ...createConversationMessageAccessors(config),
  };
  const toolRegistry =
    wrapWithParentToolSchemas(parentToolSchemas, config, registry) ?? registry;
  return { toolRegistry, agentContext: context };
}

// 【補足】既定のフォーク実行器を作る。親リクエストのスナップショット（CacheSafeQuerySnapshot）が
// あれば、親と同じモデル・システムプロンプト・会話文脈・生成パラメータを引き継ぐ。
// これは親と同じプレフィックスでリクエストすることでプロンプトキャッシュをヒットさせ、
// コストを抑えるため。スナップショットが無ければ ctx.messages から文脈を組み立て直す。
// skipCacheWrite: true は、使い捨てのレビュー結果でキャッシュを汚さないための指定【推測】。
function createSkillEvolutionForkRunner(
  config: Config,
  ctx: SkillEvolutionTurnContext,
): SkillEvolutionForkRunner {
  const parentSnapshot =
    ctx.cacheSafeQuerySnapshot ??
    config.getCacheSafeQuerySnapshot?.() ??
    undefined;
  const forkModel = parentSnapshot?.model ?? config.getModel();
  const base = {
    config,
    parentSelection: parentSnapshot?.modelResolution,
    sessionId: config.getSessionId(),
    systemPrompt: parentSnapshot?.systemPrompt ?? ctx.systemPrompt ?? [],
    forkContextMessages:
      parentSnapshot?.forkContextMessages ??
      buildForkContextMessages(
        ctx.messages,
        config.getMemoryContextManager?.()?.getUserContext(),
        buildModelProjectionOptions(config, forkModel),
      ),
    ...(parentSnapshot
      ? {
          maxOutputTokens: parentSnapshot.maxOutputTokens,
          thinkingBudget: parentSnapshot.thinkingBudget,
          reasoningEffort: parentSnapshot.reasoningEffort,
          generation: parentSnapshot.generation,
          contextWindow: parentSnapshot.contextWindow,
        }
      : {}),
    parentRequestSetId: ctx.parentRequestSetId,
    parentBusinessInfo: ctx.parentBusinessInfo,
    customContext: ctx.customContext,
    skipCacheWrite: true,
    workdirs: config.getWorkspaceContext().getDirectories(),
    toolExecutor: config.getToolExecutor(),
  };

  return {
    run: (job) => runForkedAgent({ ...job, ...base }),
  };
}

// 【補足】子エージェントの最終応答（JSON 文字列）を解析し、提案配列に変換する。
// 1. JSON として読めなければ例外（invalid JSON）
// 2. { suggestions: [...] } 形式でない、件数が上限超過、要素が不正 → 例外
// 3. 'create' は既存スキル名と重複しないものだけ、'update' はユーザー所有（source='user'）の
//    有効スキルを対象にしたものだけを残す（大文字小文字は無視）
// 例外は呼び出し元 review() で SkillEvolutionReviewAttemptError に包まれ 'failed' として通知される。
function parseSkillEvolutionSuggestions(
  result: ForkedAgentResult,
  maxSuggestions: number,
  activeSkills: readonly SkillEvolutionActiveSkill[],
  existingSkillNames: readonly string[],
): SkillEvolutionSuggestionInput[] {
  const finalResponseText = getFinalAssistantText(result);
  let value: unknown;
  try {
    value = JSON.parse(finalResponseText.trim());
  } catch (error) {
    throw new Error('skill evolution review returned invalid JSON', {
      cause: error,
    });
  }
  if (!isRecord(value) || !Array.isArray(value['suggestions'])) {
    throw new Error('skill evolution review must return a suggestions array');
  }
  if (value['suggestions'].length > maxSuggestions) {
    throw new Error(
      `skill evolution review returned more than ${maxSuggestions} suggestions`,
    );
  }
  const suggestions = value['suggestions'].map((suggestion) => {
    if (!isSkillEvolutionSuggestion(suggestion)) {
      throw new Error('skill evolution review returned an invalid suggestion');
    }
    return {
      skillName: suggestion.skillName,
      action: suggestion.action,
      summary: suggestion.summary,
      confidence: suggestion.confidence,
      ...(suggestion.rationale === undefined
        ? {}
        : { rationale: suggestion.rationale }),
    };
  });
  const existingNames = new Set(
    existingSkillNames.map((name) => name.toLowerCase()),
  );
  return suggestions.filter((suggestion) => {
    const skillName = suggestion.skillName.toLowerCase();
    if (suggestion.action === 'create') {
      return !existingNames.has(skillName);
    }
    return activeSkills.some(
      (skill) =>
        skill.id.toLowerCase() === skillName && skill.source === 'user',
    );
  });
}

// 【補足】プロンプトに並べる有効スキル 1 行（例: "- my-skill [source=user, writable]"）を作る。
function formatSkillEvolutionActiveSkill(
  skill: SkillEvolutionActiveSkill,
): string {
  const writable = skill.source === 'user';
  return `- ${skill.id} [source=${skill.source ?? 'unknown'}, ${writable ? 'writable' : 'read-only'}]`;
}

// 【補足】LLM 出力（unknown）が正しい提案の形かを実行時に検証する型ガード。
// TypeScript の型は実行時に消えるため、外部から来た JSON はこうして手で検証する必要がある。
function isSkillEvolutionSuggestion(
  value: unknown,
): value is SkillEvolutionSuggestionInput {
  if (!isRecord(value)) return false;
  const { skillName, action, summary, confidence, rationale } = value;
  return (
    typeof skillName === 'string' &&
    skillName.trim().length > 0 &&
    (action === 'create' || action === 'update') &&
    typeof summary === 'string' &&
    summary.trim().length > 0 &&
    typeof confidence === 'number' &&
    Number.isFinite(confidence) &&
    confidence >= 0.6 &&
    confidence <= 1 &&
    (rationale === undefined || typeof rationale === 'string')
  );
}

// 【補足】子エージェントの会話を末尾から走査し、テキストを含む最後の assistant メッセージを返す。
// 見つからなければ result.textContent にフォールバック。
function getFinalAssistantText(result: ForkedAgentResult): string {
  for (let index = result.messages.length - 1; index >= 0; index -= 1) {
    const message = result.messages[index];
    if (message.type !== 'assistant') continue;
    const text = getAssistantTextBlocks(message).join('');
    if (text) return text;
  }
  return result.textContent;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// 【補足】前回処理した最後のメッセージ（カーソル）より後ろのメッセージだけを返す。
// カーソルが無い・見つからない場合は全件を返す（スコアの二重計上を避けるための差分取得）。
function getMessagesSinceCursor(
  messages: readonly TranscriptMessage[],
  lastProcessedUuid: string | null,
): TranscriptMessage[] {
  if (!lastProcessedUuid) return [...messages];
  const cursor = messages.findIndex(
    (message) => message.uuid === lastProcessedUuid,
  );
  return cursor === -1 ? [...messages] : messages.slice(cursor + 1);
}

// 【補足】スキル進化レビューの本体クラス。セッションごとに 1 インスタンス持つ想定【推測】。
// 状態:
// - lastProcessedMessageUuid: どこまでのメッセージをスコアに計上したか（カーソル）
// - lastReviewAt: 最後にレビューを走らせた時刻（クールダウン判定用）
// - totalUserTextLength / turnCount / toolCallCount / uniqueToolNames: 前回レビュー以降の累積スコア材料
// - inProgress / pendingReview / currentPromise: 同時に 1 レビューだけ走らせるための制御
export class SkillEvolutionReviewService {
  private generationConfig?: SkillEvolutionGenerationConfig;
  private lastProcessedMessageUuid: string | null = null;
  private lastReviewAt = 0;
  private totalUserTextLength = 0;
  private turnCount = 0;
  private toolCallCount = 0;
  private readonly uniqueToolNames = new Set<string>();
  private inProgress = false;
  private pendingReview: PendingSkillEvolutionReview | null = null;
  private currentPromise: Promise<void> | null = null;

  // 【補足】コンストラクタ引数に `private readonly` を付けると、そのままフィールドとして保持される
  // （Java でフィールド宣言＋代入を書く手間を省く TypeScript の構文）。
  constructor(
    private readonly config: Config,
    private readonly callbacks: SkillEvolutionReviewCallbacks = {},
  ) {}

  // 【補足】レビュー設定を差し替える。undefined を渡すと以降のレビューは無効になる。
  configure(config: SkillEvolutionGenerationConfig | undefined): void {
    this.generationConfig = config;
  }

  // 【補足】ターン完了時に呼ぶ入口。設定が無ければ何もしない。
  // 既にレビュー実行中なら、最新のターンだけを pendingReview に上書き保存して即 return する
  // （古い保留分は捨てる＝最新の会話状態でだけレビューすればよいため）。
  // 実行中でなければレビューループを開始し、完了まで await する。
  async reviewTurn(
    ctx: SkillEvolutionTurnContext,
    runner?: SkillEvolutionForkRunner,
  ): Promise<void> {
    if (!this.generationConfig) return;
    const review = {
      ctx,
      runner: runner ?? createSkillEvolutionForkRunner(this.config, ctx),
    };
    if (this.inProgress) {
      this.pendingReview = review;
      return;
    }
    this.currentPromise = this.runReviewLoop(review);
    await this.currentPromise;
  }

  // 【補足】実行中のレビュー（と保留分）が終わるまで待つ。セッション終了時などに使う想定【推測】。
  async drain(): Promise<void> {
    if (this.currentPromise) await this.currentPromise;
  }

  // 【補足】レビューを 1 件ずつ順番に処理するループ。処理中に新しいターンが届けば pendingReview から
  // 取り出して続けて処理し、保留が無くなったら終了。finally で必ずフラグを戻す。
  // JavaScript はシングルスレッドなので、inProgress フラグだけで排他制御が成り立つ（ロック不要）。
  private async runReviewLoop(
    initial: PendingSkillEvolutionReview,
  ): Promise<void> {
    this.inProgress = true;
    try {
      let current: PendingSkillEvolutionReview | null = initial;
      while (current) {
        if (this.generationConfig) {
          await this.processReview(current.ctx, current.runner);
        }
        current = this.pendingReview;
        this.pendingReview = null;
      }
    } finally {
      this.inProgress = false;
      this.currentPromise = null;
    }
  }

  // 【補足】結果をコールバックへ通知する。sourceRequestIds が未設定なら親リクエスト ID を補う。
  // _completion / _billing は現在未使用（先頭 `_` は「意図的に未使用」の慣習）。
  private async emit(
    result: SkillEvolutionReviewResult,
    ctx: SkillEvolutionTurnContext,
    _completion?: ForkedAgentCompletion,
    _billing?: ForkCompletionBilling,
  ): Promise<void> {
    const emittedResult =
      result.sourceRequestIds !== undefined || !ctx.parentRequestId
        ? result
        : { ...result, sourceRequestIds: [ctx.parentRequestId] };

    await this.callbacks.onResult?.(emittedResult);
  }

  // 【補足】1 件のレビューを実行し、例外はすべて 'failed' 結果に変換して通知する
  // （レビューの失敗で本来の会話処理を止めないため）。
  private async processReview(
    ctx: SkillEvolutionTurnContext,
    runner: SkillEvolutionForkRunner,
  ): Promise<void> {
    try {
      await this.review(ctx, runner);
    } catch (error) {
      await this.emitFailure(ctx, error);
    }
  }

  // 【補足】失敗結果を組み立てて通知する。SkillEvolutionReviewAttemptError なら試行 ID・使用量・
  // 所要時間を引き継ぎ、それ以外の例外なら新しい試行 ID を振る。
  private async emitFailure(
    ctx: SkillEvolutionTurnContext,
    error: unknown,
  ): Promise<void> {
    const outputError =
      error instanceof SkillEvolutionReviewAttemptError ? error : undefined;
    const { usage, billing } = buildSkillEvolutionCompletionUsage(
      outputError?.completion,
    );
    await this.emit(
      {
        status: 'failed',
        attemptId: outputError?.attemptId ?? randomUUID(),
        reason: error instanceof Error ? error.message : String(error),
        origin: 'turn_complete',
        modelRequestIds: outputError?.completion?.modelRequestIds,
        suggestions: [],
        durationMs: outputError?.durationMs ?? 0,
        usage,
      },
      ctx,
      outputError?.completion,
      billing,
    );
  }

  // 【補足】レビュー 1 回分の本体。
  //  1. 最後のメッセージが前回処理済みなら何もしない（同じターンの二重レビュー防止）
  //  2. hostReviewApproved でなければ、新規メッセージ分のスコア材料を累積してスコアを計算
  //     （上限 10）。閾値未満 → 'skipped'(review_score_below_threshold)、
  //     前回レビューから 10 分未満 → 'skipped'(cooldown) を通知して終了
  //  3. 読み取り専用の子エージェント環境を作り、指示文（directive）を組み立てて最大 5 ターン実行
  //  4. 実行後は成功・失敗にかかわらずクールダウン開始時刻を記録し、スコア材料をリセット
  //  5. 応答 JSON を解析して 'suggested'（提案あり）か 'no_change'（なし）を通知
  private async review(
    ctx: SkillEvolutionTurnContext,
    runner: SkillEvolutionForkRunner,
  ): Promise<void> {
    const startedAt = Date.now();
    const attemptId = randomUUID();
    const last = ctx.messages.at(-1);
    if (last?.uuid && last.uuid === this.lastProcessedMessageUuid) return;
    let score: number | undefined;
    let reviewThreshold: number | undefined;
    if (ctx.hostReviewApproved) {
      if (last?.uuid) this.lastProcessedMessageUuid = last.uuid;
    } else {
      const newMessages = getMessagesSinceCursor(
        ctx.messages,
        this.lastProcessedMessageUuid,
      );
      const completedTools = collectCompletedToolUseNames(newMessages);
      this.totalUserTextLength += ctx.prompt.trim().length;
      this.turnCount += 1;
      this.toolCallCount += completedTools.toolCallCount;
      for (const toolName of completedTools.toolNames) {
        this.uniqueToolNames.add(toolName);
      }
      if (last?.uuid) this.lastProcessedMessageUuid = last.uuid;
      score = Math.min(
        scoreTurnReview({
          totalUserTextLength: this.totalUserTextLength,
          turnCount: this.turnCount,
          toolCallCount: this.toolCallCount,
          uniqueToolCount: this.uniqueToolNames.size,
        }),
        MAX_SKILL_EVOLUTION_REVIEW_SCORE,
      );
      reviewThreshold =
        this.generationConfig?.reviewThreshold ??
        DEFAULT_SKILL_EVOLUTION_REVIEW_THRESHOLD;
      if (score < reviewThreshold) {
        await this.emit(
          {
            status: 'skipped',
            attemptId,
            reason: 'review_score_below_threshold',
            origin: 'turn_complete',
            reviewScore: score,
            suggestions: [],
            durationMs: Date.now() - startedAt,
          },
          ctx,
        );
        return;
      }
      if (
        Date.now() - this.lastReviewAt <
        DEFAULT_SKILL_EVOLUTION_COOLDOWN_MS
      ) {
        await this.emit(
          {
            status: 'skipped',
            attemptId,
            reason: 'cooldown',
            origin: 'turn_complete',
            reviewScore: score,
            suggestions: [],
            durationMs: Date.now() - startedAt,
          },
          ctx,
        );
        return;
      }
    }
    const maxSuggestions = this.generationConfig?.maxSuggestions ?? 3;
    let completion: ForkedAgentCompletion | undefined;
    const { toolRegistry, agentContext: forkAgentContext } =
      buildSkillEvolutionForkBridge(
        this.config,
        ctx.roots,
        ctx.cacheSafeQuerySnapshot?.toolSchemas ??
          this.config.getParentToolSchemas?.(),
      );
    // 【補足】子エージェントへの指示文。要旨: 書き込み可能なスキルだけを update 対象にできる、
    // 読み取り専用スキルは根拠として使うだけ、create は既存名を再利用しない、親会話の既存の
    // スキル指示と実行履歴を主な根拠にし、必要なときだけ列挙したスキルルートを読む、ファイルは変更しない、
    // 最後に JSON オブジェクト 1 つだけを返す（提案なしなら {"suggestions":[]}）。
    const directive = [
      this.generationConfig?.prompt ??
        'Review this conversation and suggest durable skill improvements.',
      '',
      buildSkillEvolutionReviewGuidance(maxSuggestions),
      '',
      'Only active skills marked writable may be targets of "update" suggestions.',
      'Read-only skills may be used as evidence but must never be update targets.',
      'A "create" suggestion must not reuse any existing skill name.',
      ...ctx.activeSkills.map(formatSkillEvolutionActiveSkill),
      '',
      "Use the parent conversation's already-injected skill instructions and execution trace as the primary evidence.",
      'Inspect the listed active skill roots only when that evidence is missing or you need referenced resources or current file state.',
      'Do not read any other skill root. Do not modify files.',
      ...ctx.roots.map((root) => `- ${root.id}: ${root.dir}`),
      '',
      'Return exactly one JSON object and no other text: {"suggestions":[{"skillName":"lowercase-hyphen-name","action":"create","summary":"...","confidence":0.8,"rationale":"..."}]}. The action must be either "create" or "update". Return {"suggestions":[]} when no durable improvement qualifies.',
    ].join('\n');
    let forkResult: ForkedAgentResult;

    try {
      forkResult = await runner.run({
        prompt: directive,
        promptId: 'skill-evolution-fork',
        forkLabel: 'skill-evolution-fork',
        maxTurns: 5,
        customContext: ctx.customContext,
        toolRegistry,
        agentContext: forkAgentContext,
        onCompleted: (value) => {
          completion = value;
        },
      });
    } catch (error) {
      this.lastReviewAt = Date.now();
      this.resetScoreState();
      throw new SkillEvolutionReviewAttemptError(
        error instanceof Error ? error.message : String(error),
        attemptId,
        completion,
        Date.now() - startedAt,
        { cause: error },
      );
    } finally {
      // 【補足】レビュー専用に作ったツールレジストリは成功・失敗にかかわらず破棄する。
      toolRegistry.dispose();
    }
    this.lastReviewAt = Date.now();
    this.resetScoreState();
    let suggestions: SkillEvolutionSuggestionInput[];
    try {
      suggestions = parseSkillEvolutionSuggestions(
        forkResult,
        maxSuggestions,
        ctx.activeSkills,
        ctx.existingSkillNames,
      );
    } catch (error) {
      throw new SkillEvolutionReviewAttemptError(
        error instanceof Error ? error.message : String(error),
        attemptId,
        completion,
        Date.now() - startedAt,
        { cause: error },
      );
    }
    const { usage, billing } =
      buildSkillEvolutionCompletionUsage(completion);
    await this.emit(
      {
        status: suggestions.length > 0 ? 'suggested' : 'no_change',
        attemptId,
        origin: 'turn_complete',
        ...(score === undefined ? {} : { reviewScore: score }),
        modelRequestIds: completion?.modelRequestIds,
        suggestions,
        durationMs: Date.now() - startedAt,
        usage,
      },
      ctx,
      completion,
      billing,
    );
  }

  // 【補足】レビュー実施後にスコア材料を 0 に戻し、次のレビューまで新たに積算し直す。
  private resetScoreState(): void {
    this.totalUserTextLength = 0;
    this.turnCount = 0;
    this.toolCallCount = 0;
    this.uniqueToolNames.clear();
  }
}
