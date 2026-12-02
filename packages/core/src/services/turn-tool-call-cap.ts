/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ServerLlmStreamEvent } from '../core/turn.js';
import { LlmEventType } from '../core/turn.js';
import type { Config } from '../config/config.js';
import { logLoopDetected } from '../telemetry/loggers.js';
import {
  LoopDetectedEvent,
  LoopReason,
  LoopType,
  type LoopStopDetail,
} from '../telemetry/types.js';

// 【補足】このファイルの役割: 1 ターン（ユーザーの 1 プロンプトに対するエージェントの一連の応答）で
// モデルが要求したツール呼び出し数を数え、設定 `model.maxToolCallsPerTurn` を超えたら停止を指示する。
// - 利用元: packages/core/src/core/client.ts（LlmClient のストリーム処理で check() を呼ぶ）、
//   packages/core/src/agents/runtime/agent-core.ts（サブエージェントの実行ループ）。
// - 上限値は Config.getMaxToolCallsPerTurn()（未設定/0 以下なら Infinity = 無制限）。
// - 上限超過時はテレメトリに LoopDetectedEvent（LoopType.TURN_TOOL_CALL_CAP）を記録する。

/**
 * Counts a turn's tool calls against an explicit `model.maxToolCallsPerTurn`.
 * The turn stops on the first call past the cap; without a cap it never stops.
 *
 * 日本語
 * 1 ターン中のツール呼び出し数を、明示的に設定された `model.maxToolCallsPerTurn` と比較して数える。
 * 上限を超えた最初の呼び出しでターンを停止する。上限が設定されていなければ停止しない。
 */
export class TurnToolCallCap {
  // 【補足】現在のターンのプロンプト ID（テレメトリ記録用）。reset() で設定される。
  private promptId = '';
  // 【補足】このターンで見たツール呼び出し要求の累計（再試行中の未確定分を含む）。
  private total = 0;
  // The total as of the last finished model response: a retry re-streams the
  // failed attempt's calls, so it rolls back to here.
  // 直近で完了したモデル応答時点の累計。再試行（retry）では失敗した試行の
  // ツール呼び出しが再ストリームされるため、ここまで巻き戻す。
  private committed = 0;
  // 【補足】一度上限を超えたら停止理由を保持し、以降の check() は常に true を返す。
  private stop: LoopStopDetail | undefined;

  // 【補足】TypeScript のパラメータプロパティ（parameter property）: コンストラクタ引数に
  // `private readonly` を付けると、同名のフィールド宣言と代入を自動で行う（Java の this.config = config 相当）。
  constructor(private readonly config: Config) {}

  // 【補足】新しいターンの開始時に呼ぶ。カウンタと停止状態を初期化する。
  // client.ts では新しい prompt_id でのストリーム開始時や継続時などに呼ばれる。
  reset(promptId: string): void {
    this.promptId = promptId;
    this.total = 0;
    this.committed = 0;
    this.stop = undefined;
  }

  /** Feeds one stream event; true once the turn has gone past the cap. （ストリームイベントを 1 件渡す。ターンが上限を超えた時点以降は true を返す。） */
  // 【補足】イベント種別ごとの扱い:
  // - Finished（モデル応答 1 回分の完了）: 現在の累計を確定値 committed に反映
  // - Retry（再試行）: 未確定分を捨てて committed まで巻き戻す（二重カウント防止）
  // - ToolCallRequest: 累計を +1 し、上限を超えたら停止情報を記録して true
  // - その他: 何もしない
  check(event: ServerLlmStreamEvent): boolean {
    if (this.stop) return true;
    if (event.type === LlmEventType.Finished) {
      this.committed = this.total;
      return false;
    }
    if (event.type === LlmEventType.Retry) {
      this.total = this.committed;
      return false;
    }
    if (event.type !== LlmEventType.ToolCallRequest) return false;
    this.total++;
    const limit = this.config.getMaxToolCallsPerTurn();
    if (this.total <= limit) return false;
    this.stop = {
      loopReason: LoopReason.EXPLICIT_CAP,
      toolCallCount: this.total,
      toolCallLimit: limit,
    };
    logLoopDetected(
      this.config,
      new LoopDetectedEvent(
        LoopType.TURN_TOOL_CALL_CAP,
        this.promptId,
        this.stop,
      ),
    );
    return true;
  }

  /** The stop, once `check` returned true. （`check` が true を返した後の停止情報。） */
  // 【補足】client.ts では LoopDetected ストリームイベントの値（loopReason・件数・上限）としてストリーム消費側へ渡される。
  getStop(): LoopStopDetail | undefined {
    return this.stop;
  }
}
