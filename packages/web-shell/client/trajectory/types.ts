/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 「トラジェクトリ（trajectory）」= エージェントの実行軌跡
// （ユーザー発言 → LLM リクエスト → 応答/思考 → ツール呼び出し …）を表形式・ウォーターフォール表示するための型定義。
// データの流れ:
//   1. デーモン（qwen serve）のトランスクリプト API からブロックとタイミング情報を取得
//      （transcriptPageLoader.ts / useTrajectoryWindow.ts）。
//   2. projectTrajectoryWindow.ts が TrajectoryEntry[] の並びに投影する。
//   3. buildTrajectory.ts が TrajectoryEntry[] を TrajectoryTurn / TrajectoryRow に組み立てる。
//   4. components/artifacts/TrajectoryPanel.tsx 等が表示する。
import type {
  DaemonTextTranscriptBlock,
  DaemonToolTranscriptBlock,
  DaemonTranscriptBlock,
  DaemonTranscriptTimingMeta,
  DaemonTurnUsage,
} from '@qwen-code/sdk/daemon';

/**
 * One item of a trajectory window in wire order: either a materialized
 * transcript block or a timing frame sitting where the telemetry record that
 * produced it was written.
 *
 * Timing frames are kept out of the block stream on purpose. Paged replay emits
 * one per telemetry record with no pairing of its own, precisely so a page
 * boundary cannot separate a request from its timing; pairing happens here,
 * over a window that is contiguous by construction.
 *
 * 日本語
 * トラジェクトリのウィンドウ（読み込み済み範囲）の 1 要素で、通信で届いた順（wire order）に並ぶ。
 * 実体化済みのトランスクリプトブロックか、それを生んだテレメトリ記録が書かれた位置に置かれた
 * タイミングフレーム（所要時間などの計測値）のどちらか。
 *
 * タイミングフレームは意図的にブロック列から分けている。ページ単位のリプレイでは
 * テレメトリ記録 1 件につき 1 フレームを、独自の対応付けをせずに出す。そうしておけば
 * ページ境界でリクエストとそのタイミングが引き裂かれることがない。対応付けはここ
 * （構造上連続していることが保証されたウィンドウ）で行う。
 *
 * 【補足】`kind` フィールドで種類を判別する「判別可能ユニオン（discriminated union）」。
 * `if (entry.kind === 'block')` と書くと、その分岐内で entry.block が使えるよう型が絞り込まれる
 * （Java の sealed interface + instanceof パターンマッチに近い）。
 */
export type TrajectoryEntry =
  | { kind: 'block'; block: DaemonTranscriptBlock }
  | {
      kind: 'timing';
      timing: DaemonTranscriptTimingMeta;
      /** Persisted record uuid of the telemetry record, when stamped. （付与されていれば、テレメトリ記録の永続化済みレコード UUID） */
      recordId?: string;
    }
  /**
   * One round's token counts, kept at the position the daemon reported them.
   *
   * The reducer folds these onto the round's assistant block, and a round that
   * produced only a thought and tool calls has no assistant block of its own —
   * its counts sum into the previous round's. Reading the frame where it
   * arrived is what keeps each round's tokens on the round that spent them.
   *
   * 日本語
   * 1 ラウンド（LLM への 1 往復）分のトークン数。デーモンが報告した位置にそのまま保持する。
   *
   * リデューサー（集約処理）はこれをそのラウンドの assistant ブロックに畳み込むが、
   * 思考（thought）とツール呼び出しだけを出したラウンドには自前の assistant ブロックが無く、
   * そのトークン数は前のラウンドに合算されてしまう。届いた位置でフレームを読むことで、
   * 各ラウンドのトークンを実際に消費したラウンドに正しく紐づけられる。
   */
  | { kind: 'usage'; usage: DaemonTurnUsage };

/**
 * Recorded span of one row. Only values the daemon actually measured appear
 * here — a missing field means "not recorded", never "zero".
 *
 * 日本語
 * 1 行分の記録された時間範囲。デーモンが実際に計測した値だけが入る。
 * フィールドが無いのは「記録されていない」意味であり、決して「0」ではない。
 */
export interface TrajectoryTiming {
  durationMs: number;
  /**
   * Epoch ms. Requests have one whenever their end was recorded; tool calls
   * only when the session recorded the call's start, which older sessions did
   * not.
   *
   * 日本語
   * エポックミリ秒。リクエストは終了が記録されていれば常に持つ。ツール呼び出しは
   * セッションが呼び出し開始を記録した場合のみ持つ（古いセッションは記録していなかった）。
   */
  startedAt?: number;
  /** Requests only: dispatch to first user-visible content. （リクエストのみ: 送信から最初にユーザーに見える内容が届くまで。TTFT = Time To First Token） */
  ttftMs?: number;
  /** Requests only: request start to first user-visible content. （リクエストのみ: リクエスト開始から最初の可視内容まで） */
  firstVisibleOffsetMs?: number;
}

/** What a subagent spent, rolled up onto the tool call that spawned it. （サブエージェントが消費した量を、それを起動したツール呼び出しに集計したもの） */
export interface TrajectorySubagentSummary {
  requests: number;
  tools: number;
  /** Summed request durations; 0 when none were recorded. （リクエスト所要時間の合計。記録が無ければ 0） */
  requestMs: number;
}

interface TrajectoryRowBase {
  /**
   * Identity that survives re-projection and page prepends. Derived from
   * persisted record / call identity, never from array position.
   *
   * 日本語
   * 再投影や前方へのページ追加（prepend）をまたいでも変わらない識別子。
   * 永続化されたレコード/呼び出しの ID から作り、配列上の位置からは決して作らない。
   * 【補足】React の key や選択状態の保持に使うため、安定していることが重要。
   */
  key: string;
  turnIndex: number;
  /** 0 for the main session, 1 for anything a subagent produced. （メインセッションは 0、サブエージェント由来は 1） */
  depth: number;
  /** Main-session request this row belongs to, when one was recorded. （記録されていれば、この行が属するメインセッションのリクエスト番号） */
  requestIndex?: number;
}

export interface TrajectoryUserRow extends TrajectoryRowBase {
  kind: 'user';
  block: DaemonTextTranscriptBlock;
}

export interface TrajectoryRequestRow extends TrajectoryRowBase {
  kind: 'request';
  /** `unknown` when the frame recorded no status. （フレームにステータスが記録されていなければ `unknown`） */
  status: 'ok' | 'error' | 'unknown';
  timing: TrajectoryTiming;
  model?: string;
  /** Folded from the round's assistant block; absent when none carried it. （ラウンドのトークン使用量。持っていなければ無し） */
  usage?: DaemonTurnUsage;
  recordId?: string;
  executionId?: string;
  responseId?: string;
  promptId?: string;
  /** Set when a subagent issued the request. （サブエージェントが発行したリクエストの場合に設定） */
  subagentId?: string;
  /** Tool call that spawned the subagent, when resolvable. （特定できれば、サブエージェントを起動したツール呼び出し ID） */
  parentToolCallId?: string;
}

export interface TrajectoryMessageRow extends TrajectoryRowBase {
  kind: 'message';
  block: DaemonTextTranscriptBlock;
  thought: boolean;
}

export interface TrajectoryToolRow extends TrajectoryRowBase {
  kind: 'tool';
  block: DaemonToolTranscriptBlock;
  /** Absent for an in-flight call, or a window with no timing frames. （実行中の呼び出しや、タイミングフレームが無いウィンドウでは無し） */
  timing?: TrajectoryTiming;
  toolStatus?: 'success' | 'error' | 'cancelled';
  /** Present on a tool call that spawned a subagent. （サブエージェントを起動したツール呼び出しにのみ付く） */
  subagentSummary?: TrajectorySubagentSummary;
}

/** Shell output, permission prompts, status markers — carried, not paired. （シェル出力・権限確認・ステータス表示など。そのまま運ぶだけでタイミングとは対応付けない） */
export interface TrajectoryOtherRow extends TrajectoryRowBase {
  kind: 'other';
  block: DaemonTranscriptBlock;
}

// 【補足】表示 1 行の型。kind（'user' | 'request' | 'message' | 'tool' | 'other'）で判別する。
export type TrajectoryRow =
  | TrajectoryUserRow
  | TrajectoryRequestRow
  | TrajectoryMessageRow
  | TrajectoryToolRow
  | TrajectoryOtherRow;

// 【補足】1 ターン = ユーザー発言 1 つから次のユーザー発言までのまとまり。
export interface TrajectoryTurn {
  /** 1-based within the loaded window; not a session-wide turn number. （読み込み済みウィンドウ内での 1 始まりの番号。セッション全体の通し番号ではない） */
  index: number;
  /** Absent when the window starts inside the turn. （ウィンドウがターンの途中から始まる場合は無し） */
  userRowKey?: string;
  rowKeys: string[];
  requestCount: number;
  /** Top-level tool rows; subagent tools are in the parent's summary. （最上位のツール行数。サブエージェントのツールは親の集計側に入る） */
  toolCount: number;
  /** Summed main-session request durations; 0 when none were recorded. （メインセッションのリクエスト所要時間の合計。記録が無ければ 0） */
  requestMs: number;
  /** The window cut this turn's head off. （ウィンドウがこのターンの先頭を切り落としている＝途中から） */
  partial: boolean;
}

// 【補足】buildTrajectory() の結果。rowIndexByKey は行キー → rows の添字の索引（O(1) で引くため）。
export interface Trajectory {
  turns: TrajectoryTurn[];
  rows: TrajectoryRow[];
  rowIndexByKey: Map<string, number>;
}
