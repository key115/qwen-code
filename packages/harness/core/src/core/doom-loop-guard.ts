/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 「ドゥームループ（doom loop）」＝モデルがまったく同じツール呼び出しを
// 何度も連続で要求し、先に進まなくなる状態を検出するガード DoomLoopGuard と、
// そのときユーザーに「続けますか？」と確認するための型（ContinuationRequest など）を定義する。
// 利用元: packages/harness/core/src/tool-executor/streaming/repeated-tool-call.ts と
// streaming-tool-executor.ts（ツール実行の直前に check() を呼ぶ）。
// 既定ではしきい値 5 回（環境変数 ENV_REPEATED_TOOL_CALL_THRESHOLD で変更可能）。
import stableStringify from 'json-stable-stringify';
import {
  ENV_REPEATED_TOOL_CALL_THRESHOLD,
  readBrandEnv,
} from '../config/brand.js';
import type { ModelToolUseBlock } from '../provider/event/modelCompleteEvent.js';

// ---------------------------------------------------------------------------
// Continuation confirmation
//
// Asking the user something that is not a permission question.
//
// The doom-loop guard needs a prompt — "you have asked for this same call N
// times, carry on?" — and it is deliberately *not* routed through
// `checkPermission`. There is no tool check to run, no rule that could answer
// it and no mode that should skip it: the question is about the shape of the
// conversation, not about whether a tool may act. Sending it through the
// permission manager would mean inventing a checker whose only job is to
// always ask, and then every mode and every rule would get a vote on
// something they know nothing about.
//
// So it has its own seam. The host implements it with the same queue and the
// same dialog the permission prompts use — sharing the UI is the point —
// while the decision path stays separate.
//
// 日本語
// 継続の確認
//
// 権限（permission）の質問ではない事柄をユーザーに尋ねる仕組み。
//
// ドゥームループガードには「同じ呼び出しをもう N 回要求していますが、続けますか？」という確認が必要だが、
// これは意図的に `checkPermission` を経由させていない。実行すべきツールチェックも、答えを出せるルールも、
// 確認を省略すべきモードも存在しないからだ。この質問は「ツールが動いてよいか」ではなく
// 「会話の形（同じことの繰り返し）」に関するものである。権限マネージャーに通すと、「常に尋ねる」だけの
// チェッカーをでっち上げることになり、しかも無関係なすべてのモードやルールが判断に口を出せてしまう。
//
// そこで独自の接点（seam）を設けている。ホストはこれを権限プロンプトと同じキュー・同じダイアログで実装する
// （UI を共有することが狙い）が、判断の経路は別々に保つ。
// ---------------------------------------------------------------------------

/** What the user is being asked to confirm. （ユーザーに確認を求める内容） */
export interface ContinuationRequest {
  /** Discriminates the prompt so the UI can render the right body. （UI が適切な本文を描画できるよう、確認の種類を区別する） */
  readonly kind: string;
  readonly title: string;
  /** The tool the loop is stuck on. （ループが詰まっている対象のツール） */
  readonly toolName: string;
  /** How many times in a row it has been requested identically. （同一内容で連続して要求された回数） */
  readonly repeatCount: number;
  /** The threshold that tripped the guard. （ガードを作動させたしきい値） */
  readonly threshold: number;
  /** A short rendering of the repeated input. （繰り返された入力の短い表示用文字列） */
  readonly inputPreview?: string;
  /** Cancellation. A cancelled turn must take the prompt down with it. （中断用。ターンが中断されたら確認ダイアログも一緒に閉じなければならない） */
  readonly signal?: AbortSignal;
}

/**
 * How the user answered.
 *
 * `once` and `session` differ in scope exactly as they do in a permission prompt,
 * which is why the words are the same: a query can compare a doom-loop choice
 * against an ordinary permission choice without translating.
 *
 * 日本語
 * ユーザーの回答。
 *
 * `once`（今回だけ許可）と `session`（このセッション中は許可）の適用範囲の違いは、権限プロンプトのものと
 * まったく同じであり、だから同じ単語を使っている。これにより、クエリ側はドゥームループの選択と通常の
 * 権限の選択を変換なしで比較できる。`deny` は拒否。
 */
export type ContinuationDecision =
  | { outcome: 'once'; updatedInput?: Record<string, unknown> }
  | { outcome: 'session'; updatedInput?: Record<string, unknown> }
  | { outcome: 'deny'; reason?: string };

/**
 * The host's prompt for a non-permission confirmation.
 *
 * Absent means there is nobody to ask — a headless run, a fork — and the caller
 * must then decide for itself. It must not assume approval.
 *
 * 日本語
 * 権限以外の確認を行うための、ホスト側のプロンプト関数。
 *
 * これが無い（undefined の）場合は、尋ねる相手がいない（ヘッドレス実行やフォークなど）ことを意味し、
 * 呼び出し側が自分で判断しなければならない。その際、承認されたとみなしてはならない。
 */
export type ConfirmContinuation = (
  request: ContinuationRequest,
) => Promise<ContinuationDecision>;

// ---------------------------------------------------------------------------
// Guard
// ガード本体
// ---------------------------------------------------------------------------

// 【補足】`as const` を付けると型がただの string ではなくリテラル型（例: 'repeated_tool_call_denied'）になり、
// ユニオン型の値として型チェックに使える。DEFAULT_SESSION_ALLOWED_KEY_LIMIT は「セッション中ずっと許可」
// されたキーの保持上限で、超えたら古い順に捨てる（メモリが際限なく増えるのを防ぐ）。

export const REPEATED_TOOL_CALL_THRESHOLD = 5;
export const REPEATED_TOOL_CALL_TERMINAL_REASON =
  'repeated_tool_call_denied' as const;
export const REPEATED_TOOL_CALL_PERMISSION_KIND =
  'repeated_tool_call' as const;
export const REPEATED_TOOL_CALL_DECISION_REASON_TYPE =
  'repeatedToolCall' as const;
const DEFAULT_SESSION_ALLOWED_KEY_LIMIT = 128;

export interface DoomLoopGuardOptions {
  threshold?: number;
  sessionAllowedKeys?: Set<string>;
  sessionAllowedKeyLimit?: number;
}

export interface RepeatedToolCallDetection {
  toolName: string;
  inputKey: string;
  repeatCount: number;
  threshold: number;
  inputPreview: string;
}

export interface DoomLoopGuardCheckResult {
  allowed: boolean;
  detected: boolean;
  detection?: RepeatedToolCallDetection;
}

// 【補足】環境変数からしきい値を読む。未設定・数値でない・0 以下なら既定値 5 を使う。
export function getRepeatedToolCallThreshold(): number {
  const raw = readBrandEnv(ENV_REPEATED_TOOL_CALL_THRESHOLD)?.trim();
  if (!raw) {
    return REPEATED_TOOL_CALL_THRESHOLD;
  }

  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0
    ? parsed
    : REPEATED_TOOL_CALL_THRESHOLD;
}

/**
 * Detects a doom-loop shape where the model asks for the exact same tool
 * invocation consecutively. Text chanting is intentionally out of scope; if
 * needed later, it should be handled by a separate content-output guard.
 *
 * 日本語
 * モデルがまったく同じツール呼び出しを連続して要求するドゥームループの形を検出する。
 * 同じテキストを繰り返し出力する現象（chanting）は意図的に対象外。将来必要になったら、
 * 別のコンテンツ出力用ガードで扱うべきである。
 *
 * 【補足】判定の仕組み:
 * 1. ツール名＋入力 JSON（キー順を安定化したもの）を連結した文字列を「呼び出しキー」とする。
 * 2. 直前と同じキーなら連続回数を +1、違えば 1 にリセットする。
 * 3. 連続回数がしきい値に達したら allowed: false, detected: true を返す（実行前に止める）。
 * 4. 呼び出し側はユーザーに確認し、allowOnce()（今回だけ・カウントを 1 に戻す）か
 *    allowForSession()（以後このキーは常に許可）を呼ぶ。
 * 例: Read({path:"a"}) を 5 回連続 → 5 回目で検出。間に別の呼び出しを挟むとリセットされる。
 */
export class DoomLoopGuard {
  private readonly threshold: number;
  private readonly sessionAllowedKeyLimit: number;
  private readonly sessionAllowedKeys: Set<string>;
  private readonly sessionAllowedKeyOrder: string[];
  private lastInputKey?: string;
  private consecutiveCount = 0;

  constructor(options: DoomLoopGuardOptions = {}) {
    this.threshold = options.threshold ?? getRepeatedToolCallThreshold();
    this.sessionAllowedKeyLimit =
      options.sessionAllowedKeyLimit ?? DEFAULT_SESSION_ALLOWED_KEY_LIMIT;
    this.sessionAllowedKeys = options.sessionAllowedKeys ?? new Set<string>();
    this.sessionAllowedKeyOrder = [...this.sessionAllowedKeys];
    this.pruneSessionAllowedKeys();
  }

  check(block: ModelToolUseBlock): DoomLoopGuardCheckResult {
    const inputJson = stableJson(block.input);
    const inputKey = buildRepeatedToolCallKeyFromJson(block.name, inputJson);

    if (this.sessionAllowedKeys.has(inputKey)) {
      this.clearStreak();
      return { allowed: true, detected: false };
    }

    const repeatCount =
      inputKey === this.lastInputKey ? this.consecutiveCount + 1 : 1;

    if (repeatCount < this.threshold) {
      this.record(inputKey, repeatCount);
      return { allowed: true, detected: false };
    }

    return {
      allowed: false,
      detected: true,
      detection: {
        toolName: block.name,
        inputKey,
        repeatCount,
        threshold: this.threshold,
        inputPreview: previewStableInputJson(inputJson),
      },
    };
  }

  allowForSession(inputKey: string): void {
    if (this.sessionAllowedKeys.has(inputKey)) {
      const existingIndex = this.sessionAllowedKeyOrder.indexOf(inputKey);
      if (existingIndex >= 0) {
        this.sessionAllowedKeyOrder.splice(existingIndex, 1);
      }
    }
    this.sessionAllowedKeys.add(inputKey);
    this.sessionAllowedKeyOrder.push(inputKey);
    this.pruneSessionAllowedKeys();
  }

  allowOnce(inputKey: string): void {
    this.record(inputKey, 1);
  }

  /** A result must not clear the streak of a different invocation key. （ある呼び出しの結果が、別の呼び出しキーの連続記録を消してはならない） */
  // 【補足】ツール結果がエラーなどで「繰り返しとして数えるべきでない」場合に、repeated-tool-call.ts から
  // 呼ばれて連続記録をリセットする。キーが一致するときだけリセットするのがポイント。
  neutralize(inputKey: string): void {
    if (this.lastInputKey === inputKey) this.clearStreak();
  }

  private record(inputKey: string, consecutiveCount: number): void {
    this.lastInputKey = inputKey;
    this.consecutiveCount = consecutiveCount;
  }

  private clearStreak(): void {
    this.lastInputKey = undefined;
    this.consecutiveCount = 0;
  }

  // 【補足】Set は挿入順を持つが、再許可時に「最新」として並べ直すため別に順序配列を持っている（簡易 LRU）。
  private pruneSessionAllowedKeys(): void {
    while (this.sessionAllowedKeyOrder.length > this.sessionAllowedKeyLimit) {
      const evicted = this.sessionAllowedKeyOrder.shift();
      if (evicted !== undefined) {
        this.sessionAllowedKeys.delete(evicted);
      }
    }
  }
}

export function buildRepeatedToolCallKey(
  toolName: string,
  input: Record<string, unknown>,
): string {
  return buildRepeatedToolCallKeyFromJson(toolName, stableJson(input));
}

// 【補足】json-stable-stringify はオブジェクトのキーをソートして文字列化するため、
// {a:1,b:2} と {b:2,a:1} が同じ文字列になり、同一呼び出しとして判定できる。
// undefined を渡すと undefined が返るので 'null' に置き換えている。
export function stableJson(value: unknown): string {
  return stableStringify(value) ?? 'null';
}

function buildRepeatedToolCallKeyFromJson(
  toolName: string,
  inputJson: string,
): string {
  return `${toolName}:${inputJson}`;
}

function previewStableInputJson(inputJson: string): string {
  return inputJson.length <= 500 ? inputJson : `${inputJson.slice(0, 497)}...`;
}
