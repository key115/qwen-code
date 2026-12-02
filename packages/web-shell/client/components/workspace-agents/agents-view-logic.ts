/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Presentation logic for the Agents page (roster and runtimes).
 *
 * Everything here is pure and testable without a browser, following the same
 * split as `agents-manager-logic.ts`.
 *
 * 日本語
 * Agents ページ（ロスターとランタイム）の表示ロジック。
 * ここにあるものはすべて純粋関数で、ブラウザなしでテストできる。`agents-manager-logic.ts` と同じ分割方針。
 *
 * 【補足】このファイルの役割: 主な利用元は ./ThreadsPage.tsx、./add-runtime-dialog.tsx、
 * ./session-agent-live-runs.tsx（formatElapsed）、./useAgentChatEntry.ts（programLabel）、
 * client/components/agents/AgentCreatePage.tsx。
 */

/**
 * The programs an agent can run as. Mirrors `SessionAgentProgram` in
 * `@qwen-code/sdk/daemon`; a runtime reports which of them it can run.
 *
 * 日本語
 * エージェントが実行できるプログラムの種類。`@qwen-code/sdk/daemon` の `SessionAgentProgram` と対応する。
 * 各ランタイムは自分が実行できるものを報告する。
 *
 * 【補足】`as const` により要素がリテラル型の読み取り専用タプルになり、
 * 次行の `(typeof AGENT_PROGRAMS)[number]` で 'qwen' | 'claude' | 'codex' のユニオン型を導出している
 * （配列と型を一元管理する TypeScript の定番パターン。Java の enum の values() と型を同時に得るイメージ）。
 */
export const AGENT_PROGRAMS = ['qwen', 'claude', 'codex'] as const;
export type AgentProgramView = (typeof AGENT_PROGRAMS)[number];

// 【補足】プログラム ID を表示名に変換する。不明・未指定は 'Qwen Code' 扱い（既定のプログラム）。
export function programLabel(program: string | undefined): string {
  return program === 'codex'
    ? 'Codex'
    : program === 'claude'
      ? 'Claude Code'
      : 'Qwen Code';
}

/** Narrows a server-sent program id; anything unknown is dropped. （サーバーから届いたプログラム ID を型で絞り込む。未知の値は除外される） */
// 【補足】戻り値型 `value is AgentProgramView` は型ガード（type guard）。true を返した分岐では
// 呼び出し側で value が AgentProgramView 型として扱われる（Java の instanceof 後のキャスト不要に近い）。
export function isAgentProgram(value: unknown): value is AgentProgramView {
  return (AGENT_PROGRAMS as readonly unknown[]).includes(value);
}

/**
 * The programs a runtime offers, in display order. An omitted field keeps the
 * older daemon's Qwen default; an explicit empty list offers no programs.
 *
 * 日本語
 * ランタイムが提供するプログラムを表示順で返す。フィールドが省略されている場合は旧デーモンの
 * 既定（Qwen のみ）とみなし、明示的な空配列の場合はプログラムなしとする。
 * 【補足】undefined と [] を区別する点が重要（旧バージョンのデーモンとの後方互換のため）。
 * 表示順は runtime 側の順序ではなく AGENT_PROGRAMS の順に揃える。
 */
export function runtimePrograms(runtime: {
  programs?: readonly string[];
}): AgentProgramView[] {
  const reported = AGENT_PROGRAMS.filter((program) =>
    runtime.programs?.includes(program),
  );
  return runtime.programs === undefined ? ['qwen'] : reported;
}

// 【補足】i18n の翻訳関数 t() の型。キーと埋め込み変数を受け取り、翻訳済み文字列を返す。
type Translate = (
  key: string,
  vars?: Record<string, string | number>,
) => string;

/** "45 秒" or "6 分 45 秒": the one duration format the collaboration UI uses. （コラボレーション UI で使う唯一の経過時間フォーマット） */
// 【補足】ミリ秒を秒に切り捨て（負値は 0 に丸める）、60 秒未満なら秒のみ、以上なら分＋秒の文言キーで整形する。
export function formatElapsed(ms: number, t: Translate): string {
  const seconds = Math.max(0, Math.floor(ms / 1_000));
  if (seconds < 60) return t('collab.elapsed.seconds', { count: seconds });
  return t('collab.elapsed.minutes', {
    minutes: Math.floor(seconds / 60),
    seconds: seconds % 60,
  });
}
