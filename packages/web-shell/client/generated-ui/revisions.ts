/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: 同梱 Generated UI カードの「改訂（revision）」関係を求める。
// モデルが既存カードを作り直すと、新しいカードのツール結果の `_meta['qwen/generated-ui'].revises` に
// 古いカードの ID が入る。これを読み込み済みメッセージから集計し、「古いカード ID → 置き換えた最新カードの位置」
// のマップを作る。components/MessageList.tsx が collectCardRevisions() の結果を
// GeneratedUiRevisionsContext で配り、components/messages/ToolGroup.tsx が古いカードに
// 「新しい版があります」の案内（と locate による移動）を出すのに使う。
import { createContext } from 'react';
import type { Message } from '../adapters/types';
import { getMcpAppDisplay } from '../components/messages/McpApp';
import { isBundledGeneratedUi } from '../mcpAppHostContext';
import { generatedUiCardId } from './view-state';

// 【補足】カード ID の形式（`gc_` + 英数字・`_`・`-` が 16〜64 文字）。view-state.ts と同じ規則。
const CARD_ID = /^gc_[A-Za-z0-9_-]{16,64}$/;

/** Where the card that replaced an earlier one is in the transcript. （以前のカードを置き換えたカードが、トランスクリプトのどこにあるか） */
export interface GeneratedUiRevision {
  messageId: string;
  callId: string;
}

export interface GeneratedUiRevisions {
  /** Earlier card id → the latest later card that revises it. （以前のカード ID → それを改訂した最新の後続カード） */
  replacedBy: ReadonlyMap<string, GeneratedUiRevision>;
  // 【補足】指定位置のカードへスクロール等で移動させる関数（提供されない場合もあるため省略可能）。
  locate?(revision: GeneratedUiRevision): void;
}

export const GeneratedUiRevisionsContext = createContext<
  GeneratedUiRevisions | undefined
>(undefined);

// 【補足】ツール結果の `_meta['qwen/generated-ui'].revises` を安全に取り出す（形式不正なら undefined）。
// toolResult は unknown 型なので、`as` で形を仮定しつつ `?.` で欠損に備えて読む。
function revisedCardId(toolResult: unknown): string | undefined {
  const meta = (toolResult as { _meta?: Record<string, unknown> } | undefined)
    ?._meta?.['qwen/generated-ui'];
  const revises = (meta as { revises?: unknown } | undefined)?.revises;
  return typeof revises === 'string' && CARD_ID.test(revises)
    ? revises
    : undefined;
}

/**
 * Scans loaded messages in order. A bundled card replaces an earlier loaded
 * bundled card it names in `revises`; the latest such card wins, and a name
 * with no earlier card changes nothing.
 *
 * 日本語
 * 読み込み済みメッセージを順に走査する。同梱カードは、`revises` で名指しした「それより前に読み込まれた」
 * 同梱カードを置き換える。そうしたカードが複数あれば最新のものが勝ち、前に該当カードが無い名指しは何も変えない。
 * 【補足】cards には「これまでに見たカード ID」を順に追加するので、後から出てくるカードを名指ししても
 * 無視される（未来のカードを置き換えたことにはならない）。Map.set は上書きなので、最後の改訂が残る。
 */
export function collectCardRevisions(
  messages: readonly Message[],
): Map<string, GeneratedUiRevision> {
  const cards = new Set<string>();
  const replacedBy = new Map<string, GeneratedUiRevision>();
  for (const message of messages) {
    if (message.role !== 'tool_group') continue;
    for (const tool of message.tools) {
      const display = getMcpAppDisplay(tool.rawOutput);
      if (!display || !isBundledGeneratedUi(display)) continue;
      const cardId = generatedUiCardId(display.toolResult);
      if (!cardId) continue;
      const revises = revisedCardId(display.toolResult);
      if (revises && cards.has(revises))
        replacedBy.set(revises, { messageId: message.id, callId: tool.callId });
      cards.add(cardId);
    }
  }
  return replacedBy;
}
