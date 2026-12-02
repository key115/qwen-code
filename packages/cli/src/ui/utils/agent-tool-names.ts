/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  ToolNames,
  ToolNamesMigration,
} from '@qwen-code/qwen-code-core/tools/tool-names.js';

// 【補足】このファイルの役割: エージェント（サブエージェント起動）ツールを指すツール名の集合を
// 1 か所で定義する。ink 側の packages/cli/src/ui/components/messages/ToolMessage.tsx と
// OpenTUI 側の packages/cli/src/ui/opentui/event-adapter.ts の両方が参照する。
// 定義元: packages/core/src/tools/tool-names.ts の ToolNames / ToolNamesMigration（旧名→正式名の対応表）。

/**
 * Names that resolve to the agent tool: the canonical name plus whatever
 * legacy request aliases core's migration map declares (e.g. 'task').
 * Tool-usage stats key on the raw request name, so the scrollback
 * sub-agent count must accept all of them.
 *
 * Shared because both renderers derive the same sub-agent count from the
 * execution summary and must not drift apart on which aliases count.
 *
 * 日本語
 * エージェントツールに解決される名前の集合。正式名に加え、core の移行マップが宣言している
 * 旧リクエスト名の別名（例: 'task'）を含む。ツール使用統計はリクエストされた生の名前をキーにするため、
 * スクロールバック（会話履歴表示）のサブエージェント数はこれらすべてを受け付ける必要がある。
 *
 * 両方のレンダラーが実行サマリーから同じサブエージェント数を求めるので、どの別名を数えるかが
 * ずれないよう共有している。
 * 【補足】作り方: ToolNamesMigration を Object.entries() で [旧名, 正式名] の配列にし、
 * 正式名が AGENT のものだけ残して旧名を取り出し、スプレッド構文（...）で Set に展開する。
 * 型 ReadonlySet<string> は読み取り専用ビューで、Java の Collections.unmodifiableSet に近い
 * （ただしコンパイル時の型チェックのみで、実行時に変更を防ぐわけではない）。
 */
export const AGENT_TOOL_NAMES: ReadonlySet<string> = new Set([
  ToolNames.AGENT,
  ...Object.entries(ToolNamesMigration)
    .filter(([, canonical]) => canonical === ToolNames.AGENT)
    .map(([legacy]) => legacy),
]);
