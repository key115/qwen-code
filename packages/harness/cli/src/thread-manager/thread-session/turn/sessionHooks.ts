/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * SessionStart / SessionEnd hook 的会话级触发与一次性记账。
 *
 * `attempted` 与 `succeeded` 必须分开：SessionStart 只跑一次，失败也算尝试过，
 * 重试会把企业安全 hook 重复执行。
 *
 * 日本語
 * SessionStart / SessionEnd フックのセッション単位の発火と、1 回限りの実行記録。
 *
 * `attempted`（試行済み）と `succeeded`（成功済み）は分けて管理しなければならない。SessionStart は
 * 1 回だけ実行するもので、失敗しても「試行済み」とみなす。リトライすると企業のセキュリティ用
 * フックが重複実行されてしまうため。
 */

// 【補足】このファイルの役割:
// - hook はユーザー/企業が設定する外部コマンドで、セッション開始・終了などのタイミングで実行される。
//   SessionStart フックの出力（additionalContext や stdout）はモデルのコンテキストに注入される。
// - 呼び出し元: thread-manager/thread-session/threadSession.ts が createSessionHooks() で生成し、
//   最初のターン前に ensureStart()、セッション終了時に fireEnd() を呼ぶ。
// - ポイント: 「runner（クエリ実行器）が無い状態で試行しない」「中断されたら次回また試せる」
//   「一度完了したら二度と実行しない」の 3 つを attempted / succeeded / startPromise で制御する。

import {
  flushPendingAsyncRewakeHooks,
  HookEventName,
  SessionEndReason,
  SessionStartSource,
  runLogger,
  isResumeReadError,
  type Config,
} from '@qwen-code/core';
import type { SessionQueryRunner } from '../query/sessionQueryRunner.js';

export interface SessionHooksContext {
  readonly sessionId: string;
  /** 会话级中止信号。hook 在途时会话被关掉，靠它判定要不要继续记账。 （セッション単位の中断シグナル（AbortSignal）。フック実行中にセッションが閉じられた場合、記録を続けるかの判定に使う） */
  readonly signal: AbortSignal;
  readonly isTerminated: () => boolean;
  /** Config 在 `start()` 之后才存在；未装配时回 undefined。 （Config は `start()` 後にしか存在しない。未組み立てなら undefined を返す） */
  readonly getConfig: () => Config | undefined;
  /** 当前已装配的 runner；懒建，未建时回 null。不触发装配。 （組み立て済みの runner を覗き見る。遅延生成なので未作成なら null。組み立ては発生させない） */
  readonly peekQueryRunner: () => SessionQueryRunner | null;
  /**
   * 触发 runner 装配；SessionStart 之前必须先建好，失败由调用方吞掉并 warn。
   *
   * 日本語
   * runner の組み立てを発生させる。SessionStart の前に必ず作っておく必要がある。
   * 失敗した場合は呼び出し側で握りつぶして warn ログを出す。
   */
  readonly ensureQueryRunner: () => Promise<SessionQueryRunner>;
  /**
   * resume 会话用 Resume、新会话用 Startup；本会话的 resume 信号是 `resumeTranscriptPath`。
   *
   * 日本語
   * 再開（resume）セッションなら Resume、新規セッションなら Startup をソースとして使う。
   * このセッションが再開かどうかは `resumeTranscriptPath` の有無で判断する。
   */
  readonly isResume: () => boolean;
}

export interface SessionHooks {
  /** 确保 runner 已装配，然后跑一次 SessionStart hook（一次性）。 （runner の組み立てを保証してから SessionStart フックを 1 回だけ実行する） */
  ensureStart(): Promise<void>;
  /** 按会话补一次 SessionEnd。 （セッションごとに SessionEnd を 1 回発火する） */
  fireEnd(): Promise<void>;
  /** Cancel an in-flight startup hook without aborting SessionEnd or later turns. */
  // 実行中の起動フックをキャンセルし、SessionEnd や以降のターンは中止しない。
  cancelStart(): void;
}

export function createSessionHooks(context: SessionHooksContext): SessionHooks {
  const { sessionId, isTerminated } = context;
  // 【補足】AbortSignal.any は「どちらかが中断されたら中断」になる合成シグナル。
  // セッション全体の中断と、cancelStart() による起動フックだけの中断の両方に反応する。
  const startupAbort = new AbortController();
  const signal = AbortSignal.any([context.signal, startupAbort.signal]);
  /**
   * SessionStart 的一次性记账：失败也算尝试过——只跑一次，重试会重复执行 hook。
   *
   * 日本語
   * SessionStart の 1 回限りの実行記録。失敗も「試行済み」とする。1 回しか実行せず、
   * リトライするとフックが重複実行されるため。
   */
  let startPromise: Promise<void> | null = null;
  let attempted = false;
  let succeeded = false;

  /**
   * 确保 runner 已装配，然后跑一次 SessionStart hook（一次性）。
   *
   * runner 必须先建好：缺 runner 时若进入尝试会烧掉这一次机会，additionalContext 永远
   * 进不了模型上下文。装配失败只 warn 不抛，让首个 turn 用既有错误出口报。
   *
   * 日本語
   * runner の組み立てを保証してから SessionStart フックを 1 回だけ実行する。
   *
   * runner は先に作っておく必要がある。runner が無いまま試行に入るとその 1 回の機会を使い切ってしまい、
   * additionalContext が永遠にモデルのコンテキストへ入らなくなる。組み立て失敗は warn だけで
   * 例外にせず、最初のターンが既存のエラー経路で報告するに任せる。
   *
   * 【補足】処理の流れ:
   *   1. runner を組み立てる（失敗は resume 読み込みエラー以外は警告のみ）。
   *   2. 終了済み・中断済み・成功済み・試行済みなら何もしない。
   *   3. config / hookSystem / runner が揃っていなければ試行回数を消費せずに戻る。
   *   4. startPromise を 1 度だけ作り（`??=`）、フックを発火して出力を runner のキューに積む。
   *   5. finally で attempted を確定する。中断も完了もしていなければ startPromise を null に戻し再試行可能にする。
   */
  async function ensureStart(): Promise<void> {
    await context.ensureQueryRunner().catch((error) => {
      // 恢复失败由会话 owner 记为 opening 终态，不可降为普通 hook 预热告警。
      // （再開の読み込み失敗はセッションのオーナーが opening の終端状態として記録するものなので、
      //   通常のフック準備時の警告に格下げしてはならない。そのため再 throw する）
      if (isResumeReadError(error)) throw error;
      runLogger.warn(
        '[thread-session] runner build failed before SessionStart hooks',
        { sessionId, error },
      );
    });
    if (isTerminated() || signal.aborted || succeeded || attempted) return;

    const config = context.getConfig();
    const hookSystem = config?.getHookSystem();
    const runner = context.peekQueryRunner();
    // 判空在 promise 之前而不是之内：缺任一个就直接返回，不烧尝试次数（理由见上）。
    // （null チェックは Promise の中ではなく前で行う。どれか 1 つでも欠けていればそのまま戻り、
    //   試行回数を消費しない。理由は上記の通り）
    if (!config || !hookSystem || !runner) return;

    startPromise ??= (async () => {
      let completedAttempt = false;
      const source = context.isResume()
        ? SessionStartSource.Resume
        : SessionStartSource.Startup;
      try {
        runLogger.log('[thread-session] SessionStart hook firing', {
          sessionId,
          source,
        });
        const result = await hookSystem.fireSessionStartEvent(
          source,
          config.getModel(),
          signal,
        );
        if (isTerminated() || signal.aborted) return;
        completedAttempt = true;
        // hook 上下文直接进 runner 队列，不与用户输入文本混在一起。
        // （フックのコンテキストは runner のキューに直接積み、ユーザー入力のテキストとは混ぜない）
        // 【補足】積まれた出力は次のモデル呼び出し時にコンテキストとして注入される。
        const additionalContext = result?.getAdditionalContext();
        if (additionalContext) {
          runner.queueHookOutput(
            HookEventName.SessionStart,
            additionalContext,
            undefined,
            { sourceType: 'additionalContext' },
          );
        }
        const stdoutForModel = result?.getStdoutForModel(
          HookEventName.SessionStart,
        );
        if (stdoutForModel && !result?.suppressOutput) {
          runner.queueHookOutput(
            HookEventName.SessionStart,
            stdoutForModel,
            undefined,
            { sourceType: 'stdout' },
          );
        }
        succeeded = true;
        runLogger.log('[thread-session] SessionStart hook completed', {
          sessionId,
          source,
          // hook 输出正文刻意不打，只记有没有排队进 runner。
          // （フック出力の本文は意図的にログに出さず、runner のキューに積んだかどうかだけを記録する）
          queuedAdditionalContext: additionalContext !== undefined,
          queuedStdout: stdoutForModel !== undefined,
        });
      } catch (error) {
        if (isTerminated() || signal.aborted) return;
        completedAttempt = true;
        runLogger.warn('[thread-session] SessionStart hook execution failed', {
          sessionId,
          error,
        });
      } finally {
        if (completedAttempt) {
          attempted = true;
        } else if (!succeeded && signal.aborted) {
          attempted = true;
        } else if (!succeeded) {
          // 既没跑成也没被中止：清空 memo，下一次调用还能再试。
          // （成功も中断もしていない場合はメモ化した Promise を消し、次回の呼び出しで再試行できるようにする）
          startPromise = null;
        }
      }
    })();
    await startPromise;
  }

  /**
   * SessionEnd hook：按会话补发一次（reason 取 Other），先等 core 的在途异步 rewake hook
   * （4s 上界、只 await 不改状态）。fireEnd 跑在 SessionEnd 收尾窗口内，窗口期间
   * hook_callback 与 hook_started / hook_response 照常上 wire，宿主才能看到触发。
   *
   * 日本語
   * SessionEnd フック：セッションごとに 1 回発火する（reason は Other）。その前に core 側で
   * 実行中の非同期 rewake フックを待つ（上限 4 秒、await するだけで状態は変えない）。
   * fireEnd は SessionEnd の後始末ウィンドウ内で動くので、その間も hook_callback や
   * hook_started / hook_response のフレームは通常通りワイヤーに流れ、ホストは発火を確認できる。
   * 【補足】例外はログに残すだけで外へ投げない（終了処理を止めないため）。
   */
  async function fireEnd(): Promise<void> {
    const hookSystem = context.getConfig()?.getHookSystem();
    if (!hookSystem) return;
    try {
      runLogger.log('[thread-session] SessionEnd hook firing', { sessionId });
      await flushPendingAsyncRewakeHooks();
      await hookSystem.fireSessionEndEvent(SessionEndReason.Other);
      runLogger.log('[thread-session] SessionEnd hook completed', {
        sessionId,
      });
    } catch (error) {
      runLogger.warn('[thread-session] SessionEnd hook execution failed', {
        sessionId,
        error,
      });
    }
  }

  return {
    ensureStart,
    fireEnd,
    // 【補足】起動フックが実行中（未成功）のときだけ startupAbort を中断する。
    // セッション全体の signal は中断しないので、SessionEnd や以降のターンには影響しない。
    cancelStart: () => {
      if (startPromise && !succeeded) startupAbort.abort();
    },
  };
}
