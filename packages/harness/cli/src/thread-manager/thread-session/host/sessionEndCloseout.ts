/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * SessionEnd 收尾窗口：`close()` 一进来就关掉出站，而 SessionEnd hook 是收尾序列的
 * 最后一步、要经 `hook_callback` 反向请求到宿主执行；窗口只在这段执行期放行。
 *
 * 窗口自带 AbortController：会话信号在 close() 早期已 abort，不能再当反向请求的
 * 取消依据。上界缺省 10s，避免 close() 被一个不应答的 hook 楔住；放行哪些帧由宿主
 * 门禁决定，窗口本身不认识帧。
 *
 * 日本語
 * SessionEnd の後始末ウィンドウ（closeout window）: `close()` に入った時点で送信（outbound）は閉じられるが、
 * SessionEnd hook は後始末シーケンスの最後のステップで、`hook_callback` 逆方向リクエストを通じてホスト側で
 * 実行される必要がある。ウィンドウはこの実行期間だけ送信を許可する。
 *
 * ウィンドウは自前の AbortController を持つ: セッションのシグナルは close() の早い段階で既に abort 済みなので、
 * 逆方向リクエストのキャンセル根拠には使えない。上限はデフォルト 10 秒で、応答しない hook によって close() が
 * 詰まる（ハングする）のを防ぐ。どのフレームを通すかはホストのゲート（門番）が決め、ウィンドウ自身はフレームを知らない。
 */

// 【補足】このファイルの役割:
// - close 処理中の「SessionEnd hook を実行する短い時間帯」だけ、ホストへの逆方向リクエストを許可するための
//   ウィンドウ（開閉状態 + 専用 AbortSignal + タイムアウト）を提供する。
// - 呼び出し元: thread-session/threadSession.ts のコンストラクタで createSessionEndCloseout() を生成し、
//   closeChannel() で `sessionEndCloseout.run(() => this.hooks.fireEnd())` として使う。
// - ホスト（SDKServer）の送信ゲートは ThreadSession の sessionEndCloseoutView ゲッター経由で view() を毎回読み、
//   ウィンドウが開いているときだけ SessionEnd の hook_callback を通す（contract/hostContext.ts の sessionEndCloseout フラグも参照）。

import { runLogger } from '@qwen-code/core';

/** 窗口缺省上界；与宿主门禁的静态超时同量级。 （ウィンドウのデフォルト上限。ホスト側ゲートの静的タイムアウトと同程度） */
export const DEFAULT_SESSION_END_CLOSEOUT_WINDOW_MS = 10_000;

/** 宿主门禁读到的窗口视图。 （ホストのゲートが読むウィンドウのビュー） */
export interface SessionEndCloseoutView {
  /** 窗口作用域取消信号：窗口关闭即 abort，在途 SessionEnd 反向请求随之结算。 （ウィンドウスコープの中断シグナル。ウィンドウが閉じると abort され、送信中の SessionEnd 逆方向リクエストもそれに合わせて確定する） */
  readonly signal: AbortSignal;
}

export interface SessionEndCloseout {
  /** 当前打开的窗口视图；未打开时是 null。宿主每次放行前都要现读。 （現在開いているウィンドウのビュー。開いていなければ null。ホストは許可判定のたびに最新値を読むこと） */
  view(): SessionEndCloseoutView | null;
  /** 在窗口内跑一段收尾任务：进入时开窗，finally 里关窗（abort 窗口信号）。 （ウィンドウ内で後始末タスクを実行する。開始時に開き、finally で閉じる＝ウィンドウのシグナルを abort） */
  run<T>(task: () => Promise<T>): Promise<T>;
}

// 【補足】ファクトリ関数。クラスではなくクロージャ（current 変数を閉じ込めた関数群）で状態を持つ、
// TS/JS でよく使われるスタイル。戻り値のオブジェクトが SessionEndCloseout インターフェースを満たす。
export function createSessionEndCloseout(params: {
  readonly sessionId: string;
  /** 窗口上界；支持延迟求值（构造时 Config 尚未装配）。undefined 用缺省值。 （ウィンドウ上限。遅延評価にも対応＝構築時点では Config がまだ組み立てられていないため。undefined ならデフォルト値） */
  readonly windowMs?: number | (() => number | undefined);
}): SessionEndCloseout {
  const { sessionId } = params;
  // 【補足】設定値を解決する。非有限値（NaN/Infinity）はデフォルトに戻し、設定値がデフォルトより小さくても
  // 10 秒未満にはしない（Math.max）。threadSession.ts 側では SessionEnd hook のタイムアウト + 余裕を渡している。
  const resolveWindowMs = (): number => {
    const configured =
      typeof params.windowMs === 'function' ? params.windowMs() : params.windowMs;
    if (configured === undefined || !Number.isFinite(configured)) {
      return DEFAULT_SESSION_END_CLOSEOUT_WINDOW_MS;
    }
    return Math.max(DEFAULT_SESSION_END_CLOSEOUT_WINDOW_MS, configured);
  };
  let current: {
    readonly controller: AbortController;
    readonly timer: ReturnType<typeof setTimeout>;
  } | null = null;

  // 【補足】ウィンドウを閉じる。タスク完了（completed）とタイムアウト（timeout）の両方から呼ばれうるが、
  // 先頭で current を null にするので 2 回目以降は何もしない（冪等）。
  function shut(reason: 'completed' | 'timeout', windowMs: number): void {
    if (!current) return;
    const { controller, timer } = current;
    current = null;
    clearTimeout(timer);
    runLogger.log('[thread-session] SessionEnd closeout window closed', {
      sessionId,
      reason,
    });
    if (reason === 'timeout') {
      runLogger.warn(
        '[thread-session] SessionEnd closeout window hit its bound; aborting in-flight hook traffic',
        { sessionId, windowMs },
      );
    }
    // 关窗即 abort：晚于窗口结束才回来的宿主应答成为孤儿，由连接丢弃；
    // 本地等待全部立即结算，close() 不会被悬死的请求拖住。
    // ウィンドウを閉じる = abort する: ウィンドウ終了後に返ってきたホストの応答は孤児となり、接続側で破棄される。
    // ローカルの待機はすべて即座に確定するので、close() がぶら下がったリクエストに引きずられることはない。
    controller.abort();
  }

  return {
    view: () => (current ? { signal: current.controller.signal } : null),

    async run<T>(task: () => Promise<T>): Promise<T> {
      if (current) {
        // 正常不会重入；真重入时复用现有窗口，避免两套信号与两个计时器。
        // 通常は再入しない。本当に再入した場合は既存のウィンドウを再利用し、シグナルとタイマーが 2 組できるのを避ける。
        return task();
      }
      const windowMs = resolveWindowMs();
      const controller = new AbortController();
      const timer = setTimeout(() => shut('timeout', windowMs), windowMs);
      current = { controller, timer };
      runLogger.log('[thread-session] SessionEnd closeout window opened', {
        sessionId,
        windowMs,
      });
      try {
        return await task();
      } finally {
        shut('completed', windowMs);
      }
    },
  };
}
