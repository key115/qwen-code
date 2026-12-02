/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: デーモン（daemon）が返す MCP 状況・タスク状況のシステムメッセージを
// カード UI として描画する関数を、React コンテキスト（Context）経由で注入するための入れ物。
// - 実体（描画関数）は ./daemon-status-cards.tsx の DAEMON_STATUS_CARD_RENDERERS。
// - Provider で渡すのは ../ChatPane.tsx と ../WebShellTranscript.tsx。
// - 受け取って使うのは ./SystemMessage.tsx（useDaemonStatusCards()）。
// 【推測】SystemMessage から McpStatusMessage / TasksStatusMessage を直接 import せず依存を切り離すため
// （Provider が無い描画先、例えばエクスポートでは既定値 {} によりカード化されない）。

import { createContext, useContext, type ReactNode } from 'react';

// 【補足】各関数はシステムメッセージ本文（content）を受け取り、解析できればカード要素を、
// できなければ null を返す想定。`readonly` と `?`（省略可能）を付けているので、
// Provider が無いときは両方 undefined になり、呼び出し側は通常のテキスト表示にフォールバックする。
export interface DaemonStatusCardRenderers {
  readonly renderMcpStatus?: (content: string) => ReactNode;
  readonly renderTasksStatus?: (content: string) => ReactNode;
}

// 【補足】既定値は空オブジェクト。Java の DI コンテナと違い、React コンテキストは
// コンポーネントツリー上の最も近い Provider の value を返し、無ければこの既定値を返す。
export const DaemonStatusCardsContext =
  createContext<DaemonStatusCardRenderers>({});

export function useDaemonStatusCards(): DaemonStatusCardRenderers {
  return useContext(DaemonStatusCardsContext);
}
