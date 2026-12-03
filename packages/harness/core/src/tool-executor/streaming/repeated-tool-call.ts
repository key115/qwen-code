/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '../../config/config.js';
import type { ModelToolUseBlock } from '../../provider/event/modelCompleteEvent.js';
import type { ToolPermissionDenial } from '../../core/tool-result.js';
import type { ToolUseContext } from '../../tools/tool-types.js';

import {
  DoomLoopGuard,
  REPEATED_TOOL_CALL_PERMISSION_KIND,
  buildRepeatedToolCallKey,
  type ConfirmContinuation,
  type ContinuationDecision,
  type RepeatedToolCallDetection,
} from '../../core/doom-loop-guard.js';

// 【補足】このファイルの役割: 「ドゥームループ（doom loop）」対策。LLM がまったく同じツール呼び出し
// （同じツール名・同じ入力）を何度も連続で要求する暴走を検出し、ユーザーに「続けてよいか」を確認する。
// - 検出ロジック本体は packages/harness/core/src/core/doom-loop-guard.ts の DoomLoopGuard。
// - 本ファイルの RepeatedToolCallController は、検出結果を受けて確認プロンプトを出し、
//   許可（今回のみ / セッション中ずっと）または拒否を判断して呼び出し側へ返す。
// - 呼び出し元: streaming-tool-executor.ts の getRepeatedCalls()（バッチ単位で生成）と、
//   ツール実行前のチェック処理。拒否された場合はツールを実行せず、ターンを終了させる。
// これが無いと、モデルが同じ Read や Shell を延々と繰り返してトークンと時間を浪費し続ける。

// 【補足】繰り返し呼び出しが拒否されてターンを終了するときの終了理由（terminal reason）。
// index.ts から外部に公開され、会話ループ側がこの値で「なぜ止まったか」を判別する。
export const REPEATED_TOOL_CALL_TERMINAL_REASON = 'repeated_tool_call_denied';
const REPEATED_TOOL_CALL_DECISION_REASON_TYPE = 'repeatedToolCall';

// 【補足】統計情報の受け皿（stats sink）。呼び出し側（クエリループ）が渡したオブジェクトを
// 本クラスが直接書き換えて、ループ検出の有無・確認回数・拒否回数を記録する（テレメトリ用）。
export interface RepeatedCallStats {
  loopDetected: boolean;
  approvalCount: number;
  approvalRejectedCount: number;
}

// 【補足】確認プロンプトの結果を内部用に正規化した型。TypeScript の判別可能ユニオン（discriminated union）で、
// outcome の値によって持てるプロパティが決まる（Java の sealed interface + record に近い）。
// updatedInput はユーザーが確認画面で入力を修正した場合の新しい入力。
type Decision =
  | { outcome: 'allow_once'; updatedInput?: Record<string, unknown> }
  | { outcome: 'allow_session'; updatedInput?: Record<string, unknown> }
  | { outcome: 'deny'; reason?: string };

// 【補足】check() の戻り値。allowed: true なら（入力が差し替えられている可能性のある）block を実行してよい。
// allowed: false ならツールを実行せず、message をモデルへ返し、terminalReason でターンを終える。
type RepeatedCallCheckResult =
  | { allowed: true; block: ModelToolUseBlock }
  | {
      allowed: false;
      message: string;
      terminalReason: string;
      denial: ToolPermissionDenial;
    };

/**
 * Owns doom-loop detection, the continuation prompt, its reporting and the
 * per-session allow bookkeeping. The query loop only supplies a stats sink.
 *
 * 日本語
 * ドゥームループ検出、続行確認プロンプト、その結果の記録、そしてセッション単位の許可状態の管理を担う。
 * クエリループ側は統計の受け皿（stats sink）を渡すだけでよい。
 */
export class RepeatedToolCallController {
  private readonly guard: DoomLoopGuard;

  // 【補足】`private readonly deps` はコンストラクタ引数をそのままフィールドにする TypeScript の
  // パラメータプロパティ構文（Java で this.deps = deps と書く手間を省く）。
  // guard が渡されなければ新規作成する。通常は streaming-tool-executor.ts がエージェントコンテキストに
  // 保持したガードを渡すため、連続回数の記録は 1 回の応答（バッチ）をまたいで引き継がれる。
  constructor(
    private readonly deps: {
      config: Config;
      /** Agent-owned guard; one instance per agent context. （エージェントが所有するガード。エージェントコンテキストごとに 1 つ） */
      guard?: DoomLoopGuard;
      sessionAllowedKeys?: Set<string>;
    },
  ) {
    this.guard =
      deps.guard ??
      new DoomLoopGuard({
        sessionAllowedKeys: deps.sessionAllowedKeys,
      });
  }

  // 【補足】ツール結果が repeatNeutral（繰り返しとして数えない）だったときに、
  // streaming-tool-executor.ts から呼ばれて、このキーの連続記録をリセットする。
  neutralize(block: ModelToolUseBlock): void {
    this.guard.neutralize(buildRepeatedToolCallKey(block.name, block.input));
  }

  async check(
    block: ModelToolUseBlock,
    params: {
      signal: AbortSignal;
      toolUseContext?: ToolUseContext;
      stats?: RepeatedCallStats;
    },
  ): Promise<RepeatedCallCheckResult> {
    // 【補足】処理の流れ:
    // 1. DoomLoopGuard.check() で連続回数を数える。しきい値未満なら即許可。
    // 2. 検出されたら統計を更新し、config.confirmContinuation（UI の確認ダイアログ）でユーザーに尋ねる。
    // 3. 「セッション中許可」ならキーを許可リストへ、「今回のみ」なら連続回数を 1 に戻して許可。
    // 4. それ以外（拒否・確認失敗・確認手段なし）は拒否結果と ToolPermissionDenial を返す。
    const checked = this.guard.check(block);
    if (!checked.detected || !checked.detection) {
      return { allowed: true, block };
    }

    const detection = checked.detection;
    const config = this.deps.config;
    if (params.stats) {
      params.stats.loopDetected = true;
      params.stats.approvalCount++;
    }
    const defaultReason = buildRepeatedToolCallReason(detection);

    let decision: Decision;
    try {
      decision = await requestRepeatedToolCallPermission({
        detection,
        confirm: config.confirmContinuation,
        signal: params.signal,
      });
    } catch (error) {
      // 【補足】確認処理自体が例外を投げたら安全側に倒して拒否扱いにする。
      decision = {
        outcome: 'deny',
        reason:
          error instanceof Error
            ? error.message
            : 'Repeated tool call confirmation failed.',
      };
    }



    // 【補足】ユーザーが入力を修正して許可した場合は、修正後の入力からキーを作り直して許可登録する。
    if (decision.outcome === 'allow_session') {
      this.guard.allowForSession(
        decision.updatedInput
          ? buildRepeatedToolCallKey(block.name, decision.updatedInput)
          : detection.inputKey,
      );
      return {
        allowed: true,
        block: withUpdatedInput(block, decision.updatedInput),
      };
    }
    if (decision.outcome === 'allow_once') {
      this.guard.allowOnce(
        decision.updatedInput
          ? buildRepeatedToolCallKey(block.name, decision.updatedInput)
          : detection.inputKey,
      );
      return {
        allowed: true,
        block: withUpdatedInput(block, decision.updatedInput),
      };
    }

    if (params.stats) params.stats.approvalRejectedCount++;
    const message = decision.reason ?? defaultReason;
    return {
      allowed: false,
      message,
      terminalReason: REPEATED_TOOL_CALL_TERMINAL_REASON,
      denial: {
        tool_name: block.name,
        tool_use_id: block.id,
        tool_input: block.input,
        message,
        decision_reason_type: REPEATED_TOOL_CALL_DECISION_REASON_TYPE,
        decision_reason: defaultReason,
      },
    };
  }
}

// 【補足】ユーザーが確認画面で入力を書き換えた場合に、その入力で tool_use ブロックを作り直す。
// structuredClone で深いコピーを取り、呼び出し元のオブジェクトと共有しないようにしている。
function withUpdatedInput(
  block: ModelToolUseBlock,
  updatedInput: Record<string, unknown> | undefined,
): ModelToolUseBlock {
  if (!updatedInput) return block;
  return {
    type: 'tool_use',
    id: block.id,
    name: block.name,
    input: structuredClone(updatedInput),
  };
}

function buildRepeatedToolCallReason(
  detection: RepeatedToolCallDetection,
): string {
  return `Repeated tool call detected: ${detection.toolName} was requested ${detection.repeatCount} recent times with identical input.`;
}

// 【補足】UI 側の確認関数（ConfirmContinuation）を呼び出し、その結果を内部の Decision 型に変換する。
// confirm が無い（非対話モード、例: ヘッドレス実行）場合は確認できないので拒否する。
async function requestRepeatedToolCallPermission(params: {
  detection: RepeatedToolCallDetection;
  confirm?: ConfirmContinuation;
  signal?: AbortSignal;
}): Promise<Decision> {
  const { detection, confirm, signal } = params;
  if (!confirm) {
    return {
      outcome: 'deny',
      reason:
        'Repeated tool call requires confirmation, but no interactive prompt is available.',
    };
  }

  let decision: ContinuationDecision;
  try {
    decision = await confirm({
      kind: REPEATED_TOOL_CALL_PERMISSION_KIND,
      title: 'Repeated tool call detected',
      toolName: detection.toolName,
      repeatCount: detection.repeatCount,
      threshold: detection.threshold,
      inputPreview: detection.inputPreview,
      signal,
    });
  } catch {
    return { outcome: 'deny', reason: 'Confirmation prompt failed.' };
  }

  switch (decision.outcome) {
    case 'session':
      return { outcome: 'allow_session', updatedInput: decision.updatedInput };
    case 'once':
      return { outcome: 'allow_once', updatedInput: decision.updatedInput };
    default:
      return { outcome: 'deny', reason: decision.reason };
  }
}
