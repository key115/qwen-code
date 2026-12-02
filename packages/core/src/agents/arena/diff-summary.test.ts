/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: src/agents/arena/diff-summary.ts の単体テスト。
// Arena（複数エージェントに同じタスクを並行で解かせて結果を比べる機能）で、各エージェントの変更内容を
// unified diff（git diff の出力形式）から「ファイルごとの追加/削除行数」に集計する処理と、
// LLM による要約が得られないときの代替要約文を作る処理を検証する。
// 本体の呼び出し元: src/agents/arena/ArenaManager.ts。
import { describe, expect, it } from 'vitest';
import { AgentStatus } from '../runtime/agent-types.js';
import {
  buildFallbackApproachSummary,
  summarizeUnifiedDiff,
} from './diff-summary.js';
import type { ArenaAgentResult } from './types.js';

// 【補足】unified diff の文字列を解析し、{ files, additions, deletions } を返す関数の検証。
// `+`/`-` で始まる行を数えるが、`+++`/`---` のファイルヘッダー行は数えない。
describe('summarizeUnifiedDiff', () => {
  it('parses file and line counts from a unified diff', () => {
    const summary = summarizeUnifiedDiff(`diff --git a/src/auth.ts b/src/auth.ts
index 111..222 100644
--- a/src/auth.ts
+++ b/src/auth.ts
@@ -1,3 +1,4 @@
 const a = 1;
-const b = 2;
+const b = 3;
+const c = 4;
diff --git a/tests/auth.test.ts b/tests/auth.test.ts
index 333..444 100644
--- a/tests/auth.test.ts
+++ b/tests/auth.test.ts
@@ -10,2 +10,2 @@
-old
+new`);

    expect(summary).toEqual({
      files: [
        { path: 'src/auth.ts', additions: 2, deletions: 1 },
        { path: 'tests/auth.test.ts', additions: 1, deletions: 1 },
      ],
      additions: 3,
      deletions: 2,
    });
  });

  // 【補足】空文字の diff では空の結果（すべて 0）になる。
  it('returns zero counts for an empty diff', () => {
    expect(summarizeUnifiedDiff('')).toEqual({
      files: [],
      additions: 0,
      deletions: 0,
    });
  });

  // 【補足】`diff --git a/... b/...` のヘッダーを正規表現で素朴に解析すると、"a b/a" のような繰り返しを含む
  // パスで正規表現のバックトラック（backtracking）が爆発し、処理が極端に遅くなる（ReDoS）おそれがある。
  // 長い病的な入力でも正しく・現実的な時間で解析できることを確認する。
  it('parses repeated diff header text without relying on regex backtracking', () => {
    const repeated = Array.from({ length: 200 }, () => 'a b/a').join('');
    const path = `${repeated}.ts`;
    const summary = summarizeUnifiedDiff(`diff --git a/${path} b/${path}
--- a/${path}
+++ b/${path}
@@ -1 +1 @@
-old
+new`);

    expect(summary).toEqual({
      files: [{ path, additions: 1, deletions: 1 }],
      additions: 1,
      deletions: 1,
    });
  });

  // 【補足】以下 3 件は、行の増減が無い変更（バイナリ・リネームのみ・パーミッション変更のみ）でも
  // ファイル一覧に（0 行の変更として）含まれることを確認する。リネームは新しいパスで記録される。
  it('includes binary diffs without textual line changes', () => {
    const summary =
      summarizeUnifiedDiff(`diff --git a/assets/logo.png b/assets/logo.png
new file mode 100644
index 0000000..abc1234
Binary files /dev/null and b/assets/logo.png differ`);

    expect(summary).toEqual({
      files: [{ path: 'assets/logo.png', additions: 0, deletions: 0 }],
      additions: 0,
      deletions: 0,
    });
  });

  it('includes rename-only diffs without textual line changes', () => {
    const summary = summarizeUnifiedDiff(`diff --git a/src/old.ts b/src/new.ts
similarity index 100%
rename from src/old.ts
rename to src/new.ts`);

    expect(summary).toEqual({
      files: [{ path: 'src/new.ts', additions: 0, deletions: 0 }],
      additions: 0,
      deletions: 0,
    });
  });

  it('includes mode-only diffs without textual line changes', () => {
    const summary =
      summarizeUnifiedDiff(`diff --git a/scripts/run.sh b/scripts/run.sh
old mode 100644
new mode 100755`);

    expect(summary).toEqual({
      files: [{ path: 'scripts/run.sh', additions: 0, deletions: 0 }],
      additions: 0,
      deletions: 0,
    });
  });
});

// 【補足】エージェントの取り組み内容（approach）を要約できなかった場合の代替文を、
// 変更ファイル数・ツール呼び出し回数・行数から機械的に組み立てる関数の検証。
// `as unknown as ArenaAgentResult` は、テストに必要なフィールドだけを持つオブジェクトを型変換して渡す書き方。
describe('buildFallbackApproachSummary', () => {
  it('summarizes changed files and tool usage', () => {
    const result = {
      status: AgentStatus.IDLE,
      stats: { toolCalls: 3 },
      diffSummary: {
        files: [{ path: 'src/auth.ts', additions: 2, deletions: 1 }],
        additions: 2,
        deletions: 1,
      },
    } as unknown as ArenaAgentResult;

    expect(buildFallbackApproachSummary(result)).toBe(
      'Changed 1 file with 3 tool calls (+2/-1).',
    );
  });

  it('reports no changes when the diff is empty', () => {
    const result = {
      status: AgentStatus.IDLE,
      stats: { toolCalls: 0 },
      diffSummary: { files: [], additions: 0, deletions: 0 },
    } as unknown as ArenaAgentResult;

    expect(buildFallbackApproachSummary(result)).toBe(
      'No code changes detected.',
    );
  });
});
