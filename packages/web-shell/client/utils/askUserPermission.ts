/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { PermissionRequest } from '../adapters/types.js';
import { isAskUserQuestionToolName } from '../constants/toolNames.js';

/**
 * True when a pending permission is an AskUserQuestion prompt (it carries a
 * `questions` array, and either no tool name or the AskUserQuestion tool name)
 * rather than a normal tool-call approval. Shared by the single-session App and
 * the split-view ChatPane so the two never drift.
 *
 * 日本語
 * 保留中の権限リクエストが、通常のツール実行承認ではなく AskUserQuestion（エージェントから
 * ユーザーへの質問）のプロンプトなら true を返す（`questions` 配列を持ち、ツール名がないか
 * AskUserQuestion ツール名である）。単一セッションの App と分割ビューの ChatPane で共有し、
 * 両者の判定が食い違わないようにしている。
 * 【補足】このファイルの役割: AskUserQuestion ツールの判定と、その質問内容のテキスト化。
 * デーモンは AskUserQuestion を「権限リクエスト」の仕組みに乗せて送ってくるため、UI 側で
 * 承認ダイアログではなく質問フォームを出すにはこの判定が必要。
 * 主な呼び出し元: App.tsx、components/ChatPane.tsx、daemon/useDaemonChatController.ts、
 * daemon/session/turn-notification-context.ts。
 */
export function isAskUserPermission(
  request: Pick<PermissionRequest, 'rawInput' | 'toolName'> | null,
): boolean {
  if (
    !request?.rawInput?.questions ||
    !Array.isArray(request.rawInput.questions)
  ) {
    return false;
  }
  if (!request.toolName) return true;
  return isAskUserQuestionToolName(request.toolName);
}

/**
 * Language-neutral snapshot of a pending AskUserQuestion payload — numbered
 * questions with their option labels and descriptions — for embedding in the
 * side-task details prompt. Malformed entries are skipped rather than throwing:
 * the payload crosses the daemon wire and is not schema-validated here.
 *
 * 日本語
 * 保留中の AskUserQuestion のペイロードを、言語に依存しない形でテキスト化したスナップショット
 * （番号付きの質問と、その選択肢のラベル・説明）。サイドタスクの詳細説明用プロンプトに埋め込むために使う。
 * 不正なエントリは例外を投げずに読み飛ばす。ペイロードはデーモンとの通信を経由して届き、
 * ここではスキーマ検証されていないためである。
 * 【補足】出力例:
 *   [1] どのDBを使いますか？ [multiSelect]
 *   - PostgreSQL: 本番実績あり
 *   - SQLite
 * 呼び出し元: App.tsx。
 */
export function formatAskUserQuestions(
  rawInput: Record<string, unknown> | undefined,
): string {
  const questions = Array.isArray(rawInput?.questions)
    ? rawInput.questions
    : [];
  const parts: string[] = [];
  for (const entry of questions) {
    if (typeof entry !== 'object' || entry === null) continue;
    const { question, options, multiSelect } = entry as {
      question?: unknown;
      options?: unknown;
      multiSelect?: unknown;
    };
    if (typeof question !== 'string' || !question.trim()) continue;
    // Selection semantics matter to the explanation (options may combine);
    // the marker keeps the snapshot self-contained without prose.
    // 選択方式（複数の選択肢を組み合わせられるか）は説明に影響するので、文章を足さずに
    // マーカー [multiSelect] を付けてスナップショット単体で意味が通じるようにしている。
    const lines = [
      `[${parts.length + 1}] ${question.trim()}${multiSelect === true ? ' [multiSelect]' : ''}`,
    ];
    if (Array.isArray(options)) {
      for (const option of options) {
        if (typeof option !== 'object' || option === null) continue;
        const { label, description } = option as {
          label?: unknown;
          description?: unknown;
        };
        if (typeof label !== 'string' || !label.trim()) continue;
        lines.push(
          typeof description === 'string' && description.trim()
            ? `- ${label.trim()}: ${description.trim()}`
            : `- ${label.trim()}`,
        );
      }
    }
    parts.push(lines.join('\n'));
  }
  return parts.join('\n\n');
}
