/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 認証（OAuth 等）が必要な MCP サーバーがあるとき、画面ヘッダーに
// 「N MCP server(s) need authentication · run /mcp」という案内文を出すための関数・フック群。
// 主な呼び出し元: packages/harness/cli/src/ui/AppContainer.tsx。
//   1. useMcpStatus(config) が needsAuthServerCount（認証待ちサーバー数）を返す
//   2. shouldEnableMcpAuthHeaderNotice() で表示してよい状況かを判定する
//   3. useMcpAuthHeaderNotice() が、初回の MCP 初期化完了を待ってから文言（または null）を返す
// 返された文言はヘッダー表示に使われ、null なら何も表示しない。
import { useEffect, useState } from 'react';
import { runLogger, type Config } from '@qwen-code/core';

// 【補足】認証待ちサーバー数から表示文言を組み立てる純粋関数。0 以下なら通知不要として null。
// 1 件と複数件で単数形/複数形（server / servers, needs / need）を出し分ける。
export function buildMcpAuthNotice(serverCount: number): string | null {
  if (serverCount <= 0) return null;
  return serverCount === 1
    ? '1 MCP server needs authentication · run /mcp'
    : `${serverCount} MCP servers need authentication · run /mcp`;
}

// 【補足】通知を有効にする条件: Config の初期化が完了しており、かつ外部セッションに
// バインドされていない（hasSessionBinding=false＝ローカルの TUI セッション）こと。
// 外部セッション（props.sessionUi が渡された場合）では MCP の状態をこの CLI プロセスが
// 管理していないため、ここで通知を出すと誤解を招く【推測】。
export function shouldEnableMcpAuthHeaderNotice(
  isConfigInitialized: boolean,
  hasSessionBinding: boolean,
): boolean {
  return isConfigInitialized && !hasSessionBinding;
}

/**
 * Keeps the first notice hidden until the complete configured + plugin MCP
 * initialization batch settles. After that one-time gate opens, the text stays
 * reactive to the count supplied by useMcpStatus.
 */
// 設定またはプラグイン由来の MCP の初期化がすべて終了するまで、最初の通知を表示しない。
// その後の文言は useMcpStatus が渡す件数に合わせて更新する。
export function useMcpAuthHeaderNotice(
  config: Config,
  enabled: boolean,
  serverCount: number,
): string | null {
  // 【補足】settledConfig は「初回 MCP 初期化の完了を確認できた Config」を覚えておく state。
  // 現在の config と一致したときだけ通知を出す。config が差し替わると不一致になるため、
  // 新しい config で再び完了を待つまで通知は隠れる（古い Config の結果を流用しない）。
  const [settledConfig, setSettledConfig] = useState<Config | null>(null);

  useEffect(() => {
    // AppContainer renders before Config.initialize() creates the initial MCP
    // promise. The enabled flag opens only after config initialization.
    // Config.initialize() が最初の MCP の Promise を作る前に AppContainer が描画される。
    // 設定の初期化が済んでから enabled フラグを有効にする。
    if (!enabled) return;

    // 【補足】cancelled はクリーンアップ済みかを示すフラグ。アンマウントや依存値の変化の後に
    // 非同期処理が完了しても、古いエフェクトから state 更新やログ出力をしないためのガード。
    let cancelled = false;

    const waitForInitialMcpBatch = async () => {
      try {
        // 【補足】Config.waitForMcpInit()（core の config.ts）は初回の MCP サーバー接続処理
        // （設定ファイル + プラグイン由来）がすべて決着するまで待つ Promise。
        await config.waitForMcpInit();
      } catch (error) {
        if (!cancelled) {
          runLogger.warn(
            '[MCP] Failed to initialize the authentication notice:',
            error instanceof Error ? error.message : String(error),
          );
        }
        // 【補足】初期化が失敗した場合は警告ログだけ出し、通知は出さないまま終了する。
        return;
      }

      if (!cancelled) {
        setSettledConfig(config);
      }
    };

    // 【補足】`void` は Promise を意図的に待たない（fire-and-forget）ことを示す書き方。
    // useEffect のコールバック自体は async にできないため、内部で async 関数を呼び出している。
    void waitForInitialMcpBatch();
    return () => {
      cancelled = true;
    };
  }, [config, enabled]);

  // 【補足】無効時、または現在の config でまだ初期化完了を確認できていないときは非表示。
  // それ以外は serverCount の変化に追従して文言を毎回組み立て直す。
  if (!enabled || settledConfig !== config) return null;
  return buildMcpAuthNotice(serverCount);
}
