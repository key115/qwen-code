/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SDKArtifactInfo } from '@qwen-code/core';

// 【補足】このファイルの役割:
// - セッションの成果物（artifact）一覧をホストに問い合わせる関数（HostArtifactRefresh）を作るファクトリ。
// - 呼び出し元: thread-session/threadSession.ts が createHostArtifactRefresh() を呼び、結果を
//   session/artifacts/sessionArtifactRuntime.ts の setHostRefresh() に渡す。
// - 応答の解析は session/artifacts/sdkArtifactResolver.ts の parseResolveSessionArtifactsResponse()。
// - 注意: import が 2 か所に分かれている（type import が先頭、通常 import がコメントの後）が、ESM では
//   import 宣言はすべて巻き上げられて先に評価されるので、動作には影響しない。

/**
 * `resolve_session_artifacts`：向宿主请求本会话的产物清单，灌回 artifact 外部快照。
 *
 * 自带 10s 上界与会话中止信号；取消只通过 signal 表达。本模块不构造帧。
 *
 * 日本語
 * `resolve_session_artifacts`: このセッションの成果物（artifact）一覧をホストに要求し、artifact の
 * 外部スナップショットに流し込む。
 *
 * 10 秒の上限とセッションの中断シグナルを自前で持つ。キャンセルは signal だけで表現する。このモジュールはフレームを組み立てない。
 */

import { runLogger, type Config } from '@qwen-code/core';
import type { ThreadHostRequests } from '../contract/hostContext.js';
import { parseResolveSessionArtifactsResponse } from '../../../session/artifacts/sdkArtifactResolver.js';
import type { HostArtifactRefresh } from '../../../session/artifacts/sessionArtifactRuntime.js';

/** 宿主解析产物的超时上界。 （ホストが成果物を解決するまでのタイムアウト上限） */
const SESSION_ARTIFACT_RESOLVE_TIMEOUT_MS = 10_000;

export interface SessionArtifactResolverParams {
  readonly config: Config;
  readonly sessionId: string;
  /** 宿主反向请求通道；由会话提供，新会话直接转发 host.requests.resolveSessionArtifacts。 （ホストへの逆方向リクエストの通り道。セッションが提供し、新しいセッションは host.requests.resolveSessionArtifacts にそのまま転送する） */
  readonly resolveSessionArtifacts: ThreadHostRequests['resolveSessionArtifacts'];
  /** 会话级中止信号；会话关闭时把在途解析一起收掉。 （セッション単位の中断シグナル。セッションを閉じるときに、実行中の解決もまとめて打ち切る） */
  readonly sessionSignal: AbortSignal;
}

// 【補足】戻り値は「呼ぶたびにホストへ問い合わせる」非同期関数。呼ぶ側（sessionArtifactRuntime）が必要な
// タイミングで何度でも実行できるよう、ここでは関数を返すだけで問い合わせはまだ行わない。
export function createHostArtifactRefresh(
  params: SessionArtifactResolverParams,
): HostArtifactRefresh {
  const { config, sessionId, resolveSessionArtifacts, sessionSignal } = params;

  return async (): Promise<readonly SDKArtifactInfo[]> => {
    // 「超时 ∪ 会话中止」合成一个控制器：abort 之后宿主把在途请求收成失败
    // （见文件头），本模块不需要、也拿不到任何 request_id。
    // 「タイムアウト ∪ セッション中断」を 1 つのコントローラーにまとめる: abort された後はホストが送信中の
    // リクエストを失敗として片付ける（ファイル冒頭参照）。このモジュールは request_id を必要とせず、知ることもできない。
    // 【補足】timeout.unref?.() は、このタイマーだけが残っていても Node.js プロセスの終了を妨げないようにする指定。
    const controller = new AbortController();
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, SESSION_ARTIFACT_RESOLVE_TIMEOUT_MS);
    timeout.unref?.();

    const abortForSession = () => controller.abort();
    if (sessionSignal.aborted) {
      abortForSession();
    } else {
      sessionSignal.addEventListener('abort', abortForSession, { once: true });
    }

    try {
      const response = await resolveSessionArtifacts(
        { localSessionId: sessionId, cwd: config.getWorkingDir() },
        { signal: controller.signal },
      );
      return parseResolveSessionArtifactsResponse(response);
    } catch (error) {
      // 【補足】タイムアウトが原因なら、分かりやすいメッセージの Error に包み直す（元の例外は cause に保持）。
      // セッション中断など他の原因はそのまま再送出する。
      if (timedOut) {
        throw new Error(
          `resolve_session_artifacts timed out after ${SESSION_ARTIFACT_RESOLVE_TIMEOUT_MS}ms`,
          { cause: error },
        );
      }
      throw error;
    } finally {
      // 【補足】成功・失敗どちらでもタイマーとリスナーを必ず解除する（リーク防止）。
      clearTimeout(timeout);
      sessionSignal.removeEventListener('abort', abortForSession);
      runLogger.debug('[thread-session] resolve_session_artifacts settled', {
        sessionId,
        timedOut,
      });
    }
  };
}
