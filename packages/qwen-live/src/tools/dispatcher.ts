/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Routes realtime function calls to handlers and turns whatever happens —
 * success, handler error, bad arguments, timeout — into a JSON receipt
 * string. No call is ever left unanswered: an unanswered function call
 * would stall the realtime response arbitration.
 *
 * 日本語
 * Realtime モデルからの関数呼び出し（function call）を各ハンドラーへ振り分け、成功・ハンドラーの例外・
 * 不正な引数・タイムアウトのいずれが起きても、必ず JSON の受付票（receipt）文字列に変換して返す。
 * 応答しない呼び出しは 1 つも残さない。未応答の関数呼び出しがあると、Realtime 側の応答の調停
 * （次にどの応答を生成するかの判断）が止まってしまうため。
 *
 * 【補足】このファイルの役割: orchestrator/live-session.ts がツール呼び出しイベントを受けるたびに
 * ToolDispatcher を作って dispatch() し、得た receipt をモデルへの function call output として送り返す。
 * ハンドラー本体（session_list・handoff など）は live-session.ts 側で Map に登録されている。
 */

/**
 * Generous by design: the timeout is a last-resort answer for the model,
 * not a cancellation — the handler keeps running and its side effects
 * (a created job, a submitted prompt) stay real. The receipt wording must
 * therefore steer the model away from retrying.
 *
 * 日本語
 * あえて長めの値にしている。このタイムアウトはモデルへ「とりあえずの返答」をするための最終手段であって、
 * 処理の取り消しではない。ハンドラーは動き続け、その副作用（作成されたジョブ、送信済みのプロンプト）も
 * 実際に残る。そのため受付票の文言で、モデルが再試行しないよう誘導する必要がある（下の TIMEOUT_NOTE）。
 */
const DEFAULT_HANDLER_TIMEOUT_MS = 30_000;
// 【補足】タイムアウト時の受付票に入れるモデル向けの注記（「まだ裏で動いているので再試行せず
// session_monitor で確認せよ」）。文字列はプロンプトの一部なので変更しないこと。
const TIMEOUT_NOTE =
  'The action is still running in the background and may yet finish. Do ' +
  'not retry the call; check on it with session_monitor.';

/** Per-call context threaded through from the realtime function-call event. （Realtime の関数呼び出しイベントから引き継ぐ、呼び出しごとのコンテキスト） */
export interface ToolContext {
  /** Transcript tail captured at call time (capturesTranscript tools). （呼び出し時点で取り出した会話文字起こしの末尾。capturesTranscript ツールのみ） */
  activeTranscript: ReadonlyArray<{ role: 'user' | 'assistant'; text: string }>;
}

// 【補足】ツールハンドラーの型。パース済み引数とコンテキストを受け、受付票となるオブジェクトを返す。
// 同期（そのまま値）でも非同期（Promise）でもよい、というユニオン型の戻り値になっている。
export type ToolHandler = (
  args: Record<string, unknown>,
  ctx: ToolContext,
) => Promise<Record<string, unknown>> | Record<string, unknown>;

export interface ToolDispatchResult {
  /** JSON receipt to submit as the function call output. （関数呼び出しの出力としてモデルへ送る JSON 受付票） */
  receipt: string;
  // 【補足】ハンドラーが正常に値を返したら true。エラー・タイムアウト・未登録ツールは false。
  ok: boolean;
}

export interface ToolDispatcherOptions {
  handlers: ReadonlyMap<string, ToolHandler>;
  timeoutMs?: number;
}

// 【補足】モデルが送る引数は生の JSON 文字列。空・壊れた JSON・オブジェクト以外（配列など）は
// 例外にせず空オブジェクトとして扱う（寛容な既定値）。引数の妥当性チェックは各ハンドラーの責務。
function parseArguments(raw: string): Record<string, unknown> {
  if (!raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed))
      return parsed as Record<string, unknown>;
  } catch {
    /* fall through to the lenient default */
    // 下の寛容な既定値（空オブジェクト）へそのまま進む。
  }
  return {};
}

// 【補足】タイムアウトを他のエラーと区別するための専用例外クラス（catch 節の instanceof 判定で使う）。
class ToolTimeoutError extends Error {
  constructor() {
    super('tool handler timed out');
    this.name = 'ToolTimeoutError';
  }
}

export class ToolDispatcher {
  private readonly handlers: ReadonlyMap<string, ToolHandler>;
  private readonly timeoutMs: number;

  constructor(options: ToolDispatcherOptions) {
    this.handlers = options.handlers;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_HANDLER_TIMEOUT_MS;
  }

  // 【補足】ツール名 name のハンドラーを実行して受付票を作る。手順:
  // 1. ハンドラーが無ければ status:'error' の受付票を返す。
  // 2. 引数文字列をパースする。
  // 3. Promise.race で「ハンドラーの完了」と「timeoutMs 後の reject」を競争させる
  //    （Promise.resolve で包むので同期ハンドラーも同じ扱いになる）。
  // 4. 成功 → 戻り値をそのまま JSON 化。タイムアウト → status:'pending'。その他の例外 → status:'error'
  //    （メッセージは 300 文字まで）。
  // 5. finally でタイマーを必ず解除する（放置するとハンドラー完了後もタイマーが残る）。
  async dispatch(
    name: string,
    rawArguments: string,
    ctx: ToolContext,
  ): Promise<ToolDispatchResult> {
    const handler = this.handlers.get(name);
    if (!handler) {
      return {
        ok: false,
        receipt: JSON.stringify({
          status: 'error',
          note: `No handler for tool ${name}.`,
        }),
      };
    }
    const args = parseArguments(rawArguments);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const outcome = await Promise.race([
        Promise.resolve(handler(args, ctx)),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(new ToolTimeoutError());
          }, this.timeoutMs);
          timer.unref?.();
        }),
      ]);
      return { ok: true, receipt: JSON.stringify(outcome) };
    } catch (error) {
      if (error instanceof ToolTimeoutError) {
        return {
          ok: false,
          receipt: JSON.stringify({ status: 'pending', note: TIMEOUT_NOTE }),
        };
      }
      return {
        ok: false,
        receipt: JSON.stringify({
          status: 'error',
          note:
            error instanceof Error && error.message
              ? error.message.slice(0, 300)
              : 'the tool failed',
        }),
      };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}
