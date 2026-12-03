/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Session-scoped attachment point for the process-global MCP pool.
//
// A hook is built per session (with that session's Config, so it can read
// session posture) but attaches to the shared McpManager, because the things it
// contributes — the protocol extensions advertised on every connection and the
// `_meta` added to outgoing tool calls — are process-level facts (e.g. one
// logged-in identity shared by all sessions in the process).
//
// 日本語
// プロセス全体で共有される MCP プールに、セッション単位で接続するための取り付け口（フック）。
//
// フックはセッションごとに（そのセッションの Config を使って）作られるので、セッションの状態
// （posture）を読める。一方で取り付け先は共有の McpManager である。フックが提供するもの
// ——すべての接続で通知するプロトコル拡張と、送信するツール呼び出しに付ける `_meta`——は
// プロセス単位の事実（例: プロセス内の全セッションが共有する 1 つのログイン ID）だからである。
//
// 【補足】このファイルの役割: フックのインターフェースとファクトリ関数の型だけを定義する。
// 【推測】現時点で harness 内にこのインターフェースの利用箇所は見当たらず、外部ホストが実装する
// 拡張ポイントとして用意されているものと思われる。

import type { Config } from '../config/config.js';
import type { McpManager } from './mcpManager.js';

export interface McpSessionHook {
  /**
   * Called once with the process pool after the session's manager exists and
   * before its servers are used — early enough to influence the handshake.
   *
   * 日本語
   * セッションのマネージャーが作られた後、そのサーバーが使われる前に、プロセスのプールを引数として
   * 1 回だけ呼ばれる。ハンドシェイクに影響を与えられるほど早いタイミングである。
   * 【補足】戻り値型 `void | Promise<void>` は同期・非同期どちらの実装も許すという意味。
   */
  onReady?(manager: McpManager): void | Promise<void>;

  /** Called before the session tears its MCP wiring down. */
  // （セッションが MCP の配線を解体する前に呼ばれる）
  onTeardown?(): void | Promise<void>;
}

/**
 * Builds a hook for one session. Called by Config during initialization with
 * the session's own instance, so a hook can read session posture without Config
 * having to know what the hook does.
 *
 * 日本語
 * 1 セッション分のフックを作る。初期化中に Config から、そのセッション自身のインスタンスを引数として
 * 呼ばれる。これによりフックはセッションの状態を読めるが、Config はフックが何をするかを知らずに済む。
 * 【補足】TypeScript では関数の型を `(引数) => 戻り値` で表せる（Java の関数型インターフェースに相当）。
 */
export type McpSessionHookFactory = (config: Config) => McpSessionHook;
