/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 画面下部のフッター（components/Footer.tsx）に表示する小さな「ピル」
// （バッジ）コンポーネント。接続が切れた（DISCONNECTED）MCP サーバーがあるときだけ
// 「· N MCPs offline」と警告色で表示し、問題が無ければ何も描画しない。
// 接続状態の集計は hooks/useMCPHealth.ts の useMCPHealth() が core の MCP ステータス変更リスナーを
// 購読して行い、状態が変わるたびにこのコンポーネントが再レンダリングされる。
// 【補足】Ink は React で CLI（ターミナル）UI を描く仕組みで、<Text> がブラウザの <span> に相当する。

import type React from 'react';
import { Text } from 'ink';
import { theme } from '../../semantic-colors.js';
import {
  useMCPHealth,
  type MCPHealthSnapshot,
} from '../../hooks/useMCPHealth.js';

/**
 * Pill label: surfaces MCP servers that need attention. Connecting is
 * intentionally suppressed — boot/reconnect transitions would otherwise
 * make the pill flicker. Only `disconnected` (failed connect or lost
 * link) qualifies in v1, since that's the state that doesn't recover
 * on its own beyond the 30s health-check loop.
 *
 * 日本語
 * ピルのラベル: 注意が必要な MCP サーバーを知らせる。接続中（connecting）は意図的に表示しない。
 * そうしないと起動時や再接続時の状態遷移でピルがちらついてしまうため。
 * v1 では `disconnected`（接続失敗またはリンク切れ）だけを対象とする。これは 30 秒ごとの
 * ヘルスチェックループ以外では自然に回復しない状態だからである。
 * 【補足】切断数が 0 なら空文字を返し、呼び出し側（MCPHealthPill）はそれを「非表示」と解釈する。
 * 1 件なら "MCP"、複数なら "MCPs" と単数/複数を切り替える。
 */
export function getPillLabel(snapshot: MCPHealthSnapshot): string {
  const { disconnectedCount } = snapshot;
  if (disconnectedCount === 0) return '';
  return `${disconnectedCount} MCP${disconnectedCount === 1 ? '' : 's'} offline`;
}

/**
 * Footer pill that flags MCP servers stuck in `DISCONNECTED`. Hidden
 * when no MCPs are configured or all are healthy. v1 is a visual
 * indicator only — keyboard navigation (Down-arrow focus chain into
 * the pill, Enter to open `/mcp`) is deferred to a follow-up so this
 * PR stays small and the footer pill framework can absorb a second
 * consumer without growing the focus-chain plumbing yet.
 *
 * 日本語
 * `DISCONNECTED` のまま止まっている MCP サーバーを知らせるフッターのピル。
 * MCP が 1 つも設定されていないか、すべて正常なら表示しない。
 * v1 は見た目だけのインジケーターで、キーボード操作（下矢印キーでピルにフォーカスを移し、
 * Enter で `/mcp` を開く）は後続対応に回している。この PR を小さく保ち、フォーカスチェーンの
 * 仕組みを広げずにフッターのピル枠組みが 2 つ目の利用者を受け入れられるようにするため。
 * 【補足】React.FC は「関数コンポーネント」の型。null を返すと何も描画されない。
 */
export const MCPHealthPill: React.FC = () => {
  const snapshot = useMCPHealth();
  const label = getPillLabel(snapshot);
  if (!label) return null;
  return (
    <>
      {/* Truncate every node: the pill shares the footer's shrinkable hint
          row, where a default-wrap child grows the footer mid-turn once the
          queued-count badge squeezes the row (#8667).
          （訳）すべてのノードを切り詰め表示（truncate）にする: このピルはフッターの縮小可能な
          ヒント行を共有しており、既定の折り返し（wrap）の子要素があると、キュー件数バッジが行を
          圧迫したときにターン途中でフッターの高さが伸びてしまう（#8667）。 */}
      <Text color={theme.text.secondary} wrap="truncate">
        {' · '}
      </Text>
      <Text color={theme.status.warning} wrap="truncate">
        {label}
      </Text>
    </>
  );
};
