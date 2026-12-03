/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * MCP elicitation 桥：把 `elicit` 反向请求接到宿主的 `elicitation` 通道，并把
 * 完成事实报成 `elicitationCompleted` 通知。
 *
 * 只产产品级语义：不构造帧，不认识 subtype 与 request_id，信封字段由宿主编解码器
 * 补齐。不装这座桥时，MCP 的 ElicitRequest 会回落到 `{action:'cancel'}`，所有需要
 * 用户补充输入的授权流一律静默取消。
 *
 * 日本語
 * MCP elicitation ブリッジ: MCP サーバーからの `elicit` 逆方向リクエスト（サーバー → クライアント）を
 * ホストの `elicitation` チャネルにつなぎ、完了したという事実を `elicitationCompleted` 通知として報告する。
 *
 * ここではプロダクトレベルの意味だけを作る: フレームは組み立てず、subtype や request_id も扱わない。
 * エンベロープ（封筒）のフィールドはホストのエンコーダー/デコーダー（codec）が補う。このブリッジを
 * 入れないと、MCP の ElicitRequest は `{action:'cancel'}` にフォールバックし、ユーザーの追加入力が
 * 必要な認可フローはすべて黙ってキャンセルされる。
 */

// 【補足】このファイルの役割:
// - MCP サーバーが「ユーザーに追加入力を求める」elicitation 要求（例: OAuth 認可 URL を開かせる、
//   フォームに値を入力させる）を、SDK/デーモンのホスト側へ転送する橋渡しを行う。
// - 呼び出し元: thread-session/threadSession.ts の start() 内「会話ブロードキャストとブリッジ組み立て」
//   フェーズで installElicitationBridge() が呼ばれる。
// - 転送先: ThreadHostRequests['elicit']（contract/hostContext.ts）。実際のフレーム化はホスト側。
// - core 側の受け口は config.getElicitationHost()（McpElicitationHost）。ブリッジ未設定時は core が cancel を返す。

import { OutputFormat, runLogger, type Config } from '@qwen-code/core';
import type { ThreadHostRequests, ThreadNotice } from '../contract/hostContext.js';

// 【補足】installElicitationBridge() の引数。readonly はプロパティの再代入を禁止する TS の修飾子
// （Java の final フィールドに近いが、コンパイル時のみのチェック）。
export interface ElicitationBridgeParams {
  readonly config: Config;
  /** 会话标识；信封的 session_id 由宿主补。 （セッション識別子。エンベロープの session_id はホストが補う） */
  readonly sessionId: string;
  readonly emitNotice: (notice: ThreadNotice) => void;
  /** 宿主的 elicitation 反向请求；帧与 request_id 关联归宿主。 （ホストへの elicitation 逆方向リクエスト。フレームと request_id の対応付けはホストの責務） */
  readonly elicit: ThreadHostRequests['elicit'];
}

/**
 * 把 elicitation 桥装到本会话的 McpElicitationHost 实例上：不是进程级槽，多会话天然隔离。
 * 只在 stream-json 输出下安装——装不装桥决定授权流是「问上游」还是「就地 cancel」。
 *
 * 日本語
 * elicitation ブリッジを、このセッションの McpElicitationHost インスタンスに取り付ける。
 * プロセス全体で 1 つのスロットではないので、複数セッション間は自然に分離される。
 * stream-json 出力のときだけ取り付ける。ブリッジの有無で、認可フローが「上流（ホスト）に問い合わせる」か
 * 「その場で cancel する」かが決まる。
 *
 * 【補足】処理の流れ:
 * 1. MCP サーバーが ElicitRequest を送る → core の McpElicitationHost が requestElicitation() を呼ぶ。
 * 2. 引数をスネークケースの payload に詰め替え、ホストの elicit() に投げて応答を await する。
 * 3. 応答の action が accept/decline/cancel のいずれかならそれを返し、それ以外は cancel 扱いにする。
 * 4. URL モード等でサーバーから完了通知が来たら notifyElicitationComplete() でホストへ通知を出す。
 */
export function installElicitationBridge(
  params: ElicitationBridgeParams,
): void {
  const { config, sessionId, emitNotice, elicit } = params;
  if (config.getOutputFormat() !== OutputFormat.STREAM_JSON) return;

  config.getElicitationHost().setElicitationBridge({
    requestElicitation: async (serverName, elicitationParams, signal) => {
      // payload 字段名是上游协议定义的形状，会话只透传；`subtype` 信封归宿主。
      // payload のフィールド名は上流プロトコルが定義した形で、セッションはそのまま通すだけ。
      // `subtype` のエンベロープはホストの責務。
      // 【補足】Record<string, unknown> は「キーが文字列・値が任意」のオブジェクト型（Java の Map<String, Object> 相当）。
      const payload: Record<string, unknown> = {
        mcp_server_name: serverName,
        message: elicitationParams.message,
      };
      // 逐字段 `in` + 真值判定：SDK 侧按字段是否存在分支，`??` 或解构默认值会把
      // 「显式传了空串」和「没传」混成一件事。
      // フィールドごとに `in` 演算子 + 真偽値で判定する: SDK 側はフィールドの有無で分岐するので、
      // `??` や分割代入のデフォルト値を使うと「明示的に空文字を渡した」と「渡していない」が同じ扱いになってしまう。
      // 【補足】elicitationParams は form モード / url モードのユニオン型で、`in` による存在チェックは
      // TS の型の絞り込み（narrowing）も兼ねる。
      if ('mode' in elicitationParams && elicitationParams.mode) {
        payload['mode'] = elicitationParams.mode;
      }
      if ('url' in elicitationParams && elicitationParams.url) {
        payload['url'] = elicitationParams.url;
      }
      if (
        'elicitationId' in elicitationParams &&
        elicitationParams.elicitationId
      ) {
        payload['elicitation_id'] = elicitationParams.elicitationId;
      }
      if (
        'requestedSchema' in elicitationParams &&
        elicitationParams.requestedSchema !== undefined
      ) {
        payload['requested_schema'] = elicitationParams.requestedSchema;
      }

      // message / requested_schema 正文刻意不打：那是给终端用户看的提示内容。
      // message / requested_schema の本文は意図的にログに出さない: エンドユーザー向けの表示内容だから。
      runLogger.log('[thread-session] elicitation requested', {
        sessionId,
        serverName,
        elicitationId: payload['elicitation_id'],
        mode: payload['mode'],
      });

      // 【補足】ホストへ逆方向リクエストを送り、ユーザーの回答を待つ。signal は MCP 側の中断シグナル
      // （AbortSignal）で、要求がキャンセルされればホスト側の待機も解除される。
      // 応答は外部入力なので unknown として扱い、以下で形を検証してから使う。
      const response = await elicit(payload, { signal });
      const responseRecord =
        response && typeof response === 'object'
          ? (response as Record<string, unknown>)
          : undefined;
      const action = responseRecord?.['action'];
      if (action === 'accept' || action === 'decline' || action === 'cancel') {
        const rawContent = responseRecord?.['content'];
        // content 只在 accept 且确实是个对象时透传；decline / cancel 带内容一律丢弃。
        // content は accept かつ本当にオブジェクトのときだけ通す。decline / cancel に付いてきた内容はすべて捨てる。
        const content =
          action === 'accept' &&
          rawContent !== null &&
          rawContent !== undefined &&
          typeof rawContent === 'object'
            ? (rawContent as Record<
                string,
                string | number | boolean | string[]
              >)
            : undefined;
        runLogger.log('[thread-session] elicitation settled', {
          sessionId,
          serverName,
          action,
          hasContent: content !== undefined,
        });
        return content === undefined ? { action } : { action, content };
      }
      // 【補足】action が想定外（応答が空・形式不正など）の場合は安全側に倒して cancel を返す。
      runLogger.log('[thread-session] elicitation settled', {
        sessionId,
        serverName,
        action: 'cancel',
        unrecognizedResponse: true,
      });
      return { action: 'cancel' as const };
    },

    // 【補足】URL モードの elicitation（ブラウザで認可して戻ってくる等）で、サーバーが完了を知らせたときに
    // core から呼ばれる。ホストはこの通知で待機中の UI を閉じられる。
    notifyElicitationComplete: (serverName, elicitationId) => {
      runLogger.log('[thread-session] elicitation complete notified', {
        sessionId,
        serverName,
        elicitationId,
      });
      // 只产语义通知：`elicitation_complete` 的帧形由宿主编解码器补齐。
      // 意味としての通知だけを出す: `elicitation_complete` フレームの形はホストの codec が補う。
      emitNotice({
        kind: 'elicitationCompleted',
        payload: { mcp_server_name: serverName, elicitation_id: elicitationId },
      });
    },
  });
}
