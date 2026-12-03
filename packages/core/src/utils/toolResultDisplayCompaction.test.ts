/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type {
  AgentResultDisplay,
  AnsiOutputDisplay,
  FileDiff,
  FindingsResultDisplay,
  McpAppResultDisplay,
  McpToolProgressData,
  PlanResultDisplay,
  TaskListResultDisplay,
  TeamResultDisplay,
  TodoResultDisplay,
  ToolResultDisplay,
} from '../tools/tools.js';
import {
  compactStringForHistory,
  compactStringForRecording,
  compactToolResultDisplayForHistory,
  compactToolResultDisplayForRecording,
  MAX_RETAINED_AGENT_FIELD_CHARS as AGENT_FIELD_MAX,
  MAX_RETAINED_ANSI_OUTPUT_LINES as ANSI_LINES_MAX,
  MAX_RETAINED_FILE_CONTENT_CHARS as FILE_CONTENT_MAX,
  MAX_RETAINED_FILE_DIFF_CHARS as FILE_DIFF_MAX,
  MAX_RETAINED_TOOL_RESULT_DISPLAY_CHARS as DISPLAY_MAX,
} from './toolResultDisplayCompaction.js';

// 【補足】このファイルの役割: toolResultDisplayCompaction.ts の単体テスト。ツール結果の表示用データ
// （resultDisplay。LLM へ送る内容とは別の UI 向けデータ）を長期保持する前に縮める処理を検証する。
// 用途は 2 種類あり、切り詰め時の注記文言が異なる:
//   - history（compact*ForHistory）: CLI 画面の履歴表示用。注記は 'CLI history display'
//   - recording（compact*ForRecording）: セッション保存ファイル（JSONL）と再生用。注記は 'saved session preview'
// 主な確認点:
//   1. 長い文字列は先頭と末尾を残し、元の長さを示す注記を挟んで上限以内にする
//   2. 絵文字などのサロゲートペアを途中で切らない（壊れた文字を作らない）
//   3. 表示に不要な巨大フィールド（サブエージェントの引数、MCP App の HTML など）は捨てる
//   4. 元のオブジェクトは変更しない（変更が不要ならそのまま同じ参照を返す）
//   5. 古い記録や不正な形のデータでも例外を投げない（再生時に読み込めなくなるのを防ぐ）
// import の `as` は別名を付ける構文で、長い定数名を DISPLAY_MAX などに短縮している。

// 【補足】文字列に「対になっていないサロゲート」（上位 0xD800-0xDBFF の後に下位 0xDC00-0xDFFF が続かない、
// または下位が単独で現れる）が含まれるかを調べるヘルパー。切り詰めで絵文字を半分に割っていないかの検査に使う。
function hasUnpairedSurrogate(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (next < 0xdc00 || next > 0xdfff) {
        return true;
      }
      index++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

// A plain (unstyled) ANSI output token.
// 書式なし（装飾なし）の ANSI 出力トークン。
const ansiToken = (text: string) => ({
  text,
  bold: false,
  italic: false,
  underline: false,
  dim: false,
  inverse: false,
  fg: '',
  bg: '',
});

// One single-token line per index: `line-0`, `line-1`, ...
// インデックスごとにトークン 1 つの行を作る: `line-0`, `line-1`, ...
const ansiLines = (count: number) =>
  Array.from({ length: count }, (_, index) => [ansiToken(`line-${index}`)]);

// One model-added line and char, `removed` model-removed lines and chars.
// モデルが追加した行・文字が 1、削除した行・文字が `removed` の差分統計。
const modelDiffStat = (removed: number) => ({
  model_added_lines: 1,
  model_removed_lines: removed,
  model_added_chars: 1,
  model_removed_chars: removed,
  user_added_lines: 0,
  user_removed_lines: 0,
  user_added_chars: 0,
  user_removed_chars: 0,
});

// The demo dashboard MCP App display; tests override the fields under test.
// デモ用ダッシュボードの MCP App 表示データ。各テストは検証対象のフィールドだけを上書きする。
// 【補足】Partial<T> は T の全プロパティを省略可能にした型。
const mcpAppDisplay = (
  overrides: Partial<McpAppResultDisplay> = {},
): McpAppResultDisplay => ({
  type: 'mcp_app',
  serverName: 'demo',
  resourceUri: 'ui://demo/dashboard',
  html: '<main>PROBE_MCP_APP_HTML_UNIQUE_MARKER</main>',
  toolResult: { content: [{ type: 'text', text: 'Dashboard ready' }] },
  toolArguments: { region: 'APAC' },
  fallbackText: 'Dashboard ready',
  ...overrides,
});

describe('toolResultDisplayCompaction', () => {
  // 【補足】生成 UI 機能が必要であることを示す requiredFeature などの制御用フィールドが、縮小と
  // JSON への保存・読み戻し（JSON.parse(JSON.stringify(...))）を経ても失われないことを確認する。
  it('preserves the built-in feature restriction through recording, history and JSON replay', () => {
    const display = mcpAppDisplay({
      requiredFeature: 'generated-ui',
      resourceUri: 'ui://qwen-code-generated-ui/view-v1.html',
    });
    for (const compact of [
      compactToolResultDisplayForRecording,
      compactToolResultDisplayForHistory,
    ]) {
      const replay = JSON.parse(JSON.stringify(compact(display)));
      expect(replay.requiredFeature).toBe('generated-ui');
      expect(replay.resourceUri).toBe(display.resourceUri);
      expect(replay.fallbackText).toBe('Dashboard ready');
    }
  });

  // 【補足】ask_user_question の回答表示が不正な形（text が文字列でない、answers が配列でない等）なら、
  // 手を加えず同じ参照のまま返す（toBe = 同一オブジェクト）。壊れたデータを無理に解釈しない。
  it.each([
    { answers: [] },
    { text: 42, answers: [] },
    { text: null, answers: [] },
    { text: 'fallback' },
    { text: 'fallback', answers: null },
    { text: 'fallback', answers: {} },
    { text: 'fallback', answers: [null] },
    { text: 'fallback', answers: ['answer'] },
    { text: 'fallback', answers: [{ answer: 'Yes' }] },
    { text: 'fallback', answers: [{ question: 'Question?' }] },
    { text: 'fallback', answers: [{ question: 42, answer: 'Yes' }] },
    { text: 'fallback', answers: [{ question: 'Question?', answer: 42 }] },
  ])('preserves malformed question display unchanged: %j', (fields) => {
    const display = {
      type: 'ask_user_question_answers',
      ...fields,
    } as unknown as ToolResultDisplay;

    expect(compactToolResultDisplayForHistory(display)).toBe(display);
    expect(compactToolResultDisplayForRecording(display)).toBe(display);
  });

  it('preserves valid question displays with no answers', () => {
    const display = {
      type: 'ask_user_question_answers' as const,
      text: 'No valid answers were provided.',
      answers: [],
    };

    expect(compactToolResultDisplayForHistory(display)).toEqual(display);
    expect(compactToolResultDisplayForRecording(display)).toEqual(display);
  });

  // 【補足】質問・回答の長い文字列は用途別の注記付きで上限以内に縮め、短い回答は変えない。
  // structuredClone で元データのディープコピーを取り、縮小後も元が変わっていないことを確認する。
  it.each([
    ['history', compactToolResultDisplayForHistory],
    ['recording', compactToolResultDisplayForRecording],
  ] as const)(
    'bounds question display fields for %s without changing answers at source',
    (purpose, compact) => {
      const long = `start-${'😀'.repeat(20_000)}-end`;
      const display = {
        type: 'ask_user_question_answers' as const,
        text: long,
        answers: [
          { question: long, answer: long },
          { question: 'Short question?', answer: 'Yes\n**Header**: literal' },
        ],
      };
      const original = structuredClone(display);
      const result = compact(display);

      expect(result.type).toBe(display.type);
      expect(result.answers).toHaveLength(2);
      expect(result.answers[1]).toEqual(display.answers[1]);
      for (const value of [
        result.text,
        result.answers[0].question,
        result.answers[0].answer,
      ]) {
        expect(value.length).toBeLessThanOrEqual(DISPLAY_MAX);
        expect(value).toContain('start-');
        expect(value).toContain('-end');
        expect(value).toContain(
          purpose === 'history'
            ? 'CLI history display'
            : 'saved session preview',
        );
        expect(hasUnpairedSurrogate(value)).toBe(false);
      }
      expect(display).toEqual(original);
    },
  );

  it('keeps short strings unchanged', () => {
    const value = 'short output';

    expect(compactStringForHistory(value)).toBe(value);
  });

  it('keeps head and tail when compacting long strings', () => {
    const value = `start-${'x'.repeat(DISPLAY_MAX)}-end`;

    const compacted = compactStringForHistory(value);

    expect(compacted.length).toBeLessThanOrEqual(DISPLAY_MAX);
    expect(compacted).toContain('start-');
    expect(compacted).toContain('-end');
    expect(compacted).toContain('truncated from');
  });

  // 【補足】TODO リストの unchanged フラグ（前回から変化なし）が縮小で消えないこと。
  it('should preserve the unchanged flag through compaction', () => {
    const display = {
      type: 'todo_list' as const,
      todos: [{ id: '1', content: 'Task', status: 'pending' as const }],
      changes: { created: [], completed: [] },
      unchanged: true,
    };
    const compacted = compactToolResultDisplayForHistory(display);
    expect((compacted as TodoResultDisplay).unchanged).toBe(true);
  });

  it('uses saved session wording when compacting recording strings', () => {
    const value = `start-${'x'.repeat(DISPLAY_MAX)}-end`;

    const compacted = compactStringForRecording(value);

    expect(compacted).toContain('truncated for saved session preview');
    expect(compacted).toContain(`original length: ${value.length} characters`);
    expect(compacted).not.toContain('CLI history display');
  });

  // 【補足】元から単独で存在するサロゲートは置換文字（U+FFFD）に変えず、そのまま保持する。
  it('preserves unmatched surrogate code units when compacting', () => {
    const value = `start-\uD800-${'x'.repeat(DISPLAY_MAX)}-end`;

    const compacted = compactStringForHistory(value);

    expect(compacted).toContain('\uD800');
    expect(compacted).not.toContain('\uFFFD');
  });

  it('does not split surrogate pairs at compaction boundaries', () => {
    const limit = 80;
    const emoji = '😀';
    // With this length and limit, the raw head/tail cuts land inside each emoji.
    // この長さと上限だと、単純に先頭・末尾を切るとちょうど各絵文字の途中で切れる。
    const value = `${'h'.repeat(8)}${emoji}${'m'.repeat(
      183,
    )}${emoji}${'t'.repeat(5)}`;

    const compacted = compactStringForHistory(value, limit);

    expect(compacted.length).toBeLessThanOrEqual(limit);
    expect(hasUnpairedSurrogate(compacted)).toBe(false);
  });

  // 【補足】サブエージェントの実行結果表示では、画面に出さないツール呼び出しの引数・応答・結果（巨大になり得る）を
  // 捨て、タスクのプロンプトや入れ子の表示文字列は上限まで縮める。
  it('drops subagent display fields that are not rendered in CLI history', () => {
    const nestedDisplay = `nested-${'x'.repeat(DISPLAY_MAX)}-done`;
    const display: AgentResultDisplay = {
      type: 'task_execution',
      subagentName: 'researcher',
      taskDescription: 'research',
      taskPrompt: 'p'.repeat(AGENT_FIELD_MAX + 100),
      status: 'completed',
      toolCalls: [
        {
          callId: 'call-1',
          name: 'read_file',
          status: 'success',
          args: { content: 'x'.repeat(100_000) },
          responseParts: [{ text: 'x'.repeat(100_000) }],
          result: 'x'.repeat(100_000),
        },
        {
          callId: 'call-2',
          name: 'agent',
          status: 'success',
          resultDisplay: nestedDisplay,
        },
      ],
    };

    const compacted = compactToolResultDisplayForHistory(display);

    expect(compacted.taskPrompt.length).toBeLessThanOrEqual(AGENT_FIELD_MAX);
    expect(compacted.toolCalls?.[0]).not.toHaveProperty('args');
    expect(compacted.toolCalls?.[0]).not.toHaveProperty('responseParts');
    expect(compacted.toolCalls?.[0]).not.toHaveProperty('result');
    expect(compacted.toolCalls?.[1].resultDisplay).toContain('nested-');
    expect(compacted.toolCalls?.[1].resultDisplay).toContain('-done');
    expect(compacted.toolCalls?.[1].resultDisplay).toContain('truncated from');
  });

  // 【補足】ファイル差分は差分本体・変更前・変更後の内容をそれぞれ縮め、元の長さと「切り詰めたか」の
  // フラグを記録する（UI が「一部省略」と表示できるようにするため）。元オブジェクトは変更しない。
  it('compacts file diffs through the history display path', () => {
    const display: FileDiff = {
      fileName: 'large.txt',
      fileDiff: `diff-${'d'.repeat(FILE_DIFF_MAX)}-done`,
      originalContent: `old-${'o'.repeat(FILE_CONTENT_MAX)}-done`,
      newContent: `new-${'n'.repeat(FILE_CONTENT_MAX)}-done`,
      diffStat: modelDiffStat(1),
    };

    const compacted = compactToolResultDisplayForHistory(display);

    expect(compacted).not.toBe(display);
    expect(compacted.fileDiff.length).toBeLessThanOrEqual(FILE_DIFF_MAX);
    expect(compacted.originalContent?.length).toBeLessThanOrEqual(
      FILE_CONTENT_MAX,
    );
    expect(compacted.newContent.length).toBeLessThanOrEqual(FILE_CONTENT_MAX);
    expect(compacted.truncatedForSession).toBe(true);
    expect(compacted.fileDiffLength).toBe(display.fileDiff.length);
    expect(compacted.originalContentLength).toBe(
      display.originalContent?.length,
    );
    expect(compacted.newContentLength).toBe(display.newContent.length);
    expect(compacted.fileDiffTruncated).toBe(true);
    expect(compacted.originalContentTruncated).toBe(true);
    expect(compacted.newContentTruncated).toBe(true);
    expect(display.truncatedForSession).toBeUndefined();
  });

  // 【補足】新規ファイル（変更前の内容が null）でも null を保ち、空文字に変えない。
  it('preserves null original content when compacting file diffs', () => {
    const display: FileDiff = {
      fileName: 'new.txt',
      fileDiff: 'new file',
      originalContent: null,
      newContent: `new-${'n'.repeat(FILE_CONTENT_MAX)}-done`,
      diffStat: modelDiffStat(0),
    };

    const compacted = compactToolResultDisplayForHistory(display);

    expect(compacted.originalContent).toBeNull();
    expect(compacted.originalContentLength).toBe(0);
    expect(compacted.originalContentTruncated).toBe(false);
    expect(compacted.newContentTruncated).toBe(true);
  });

  // 【補足】ここからシェルの ANSI 出力。行数が上限内でも 1 トークンが長ければ文字数で縮める。
  it('compacts ansi output tokens under the retained line limit', () => {
    const display: AnsiOutputDisplay = {
      totalLines: 1,
      ansiOutput: [[ansiToken(`line-${'x'.repeat(DISPLAY_MAX)}-done`)]],
    };

    const compacted = compactToolResultDisplayForHistory(display);

    expect(compacted.ansiOutput).toHaveLength(1);
    expect(compacted.totalLines).toBe(1);
    expect(compacted.ansiOutput[0][0].text).toContain('line-');
    expect(compacted.ansiOutput[0][0].text).toContain('-done');
    expect(compacted.ansiOutput[0][0].text).toContain('truncated from');
  });

  it('keeps unchanged ansi output displays by reference', () => {
    const display: AnsiOutputDisplay = {
      totalLines: 1,
      ansiOutput: [[ansiToken('short')]],
    };

    expect(compactToolResultDisplayForRecording(display)).toBe(display);
  });

  // 【補足】行数が上限を超えたら、先頭に「N 行省略」の行を置き、末尾（最新の出力）側の行を残す。
  // シェル出力は最後のほうにエラーや結果が出ることが多いため。
  it('bounds long ansi output and keeps the tail lines', () => {
    const display: AnsiOutputDisplay = {
      ansiOutput: ansiLines(ANSI_LINES_MAX + 5),
    };

    const compacted = compactToolResultDisplayForHistory(display);

    expect(compacted.ansiOutput).toHaveLength(ANSI_LINES_MAX);
    expect(compacted.ansiOutput[0][0].text).toContain('terminal lines omitted');
    expect(compacted.ansiOutput.at(-1)?.[0].text).toBe(
      `line-${ANSI_LINES_MAX + 4}`,
    );
  });

  it('uses saved session wording when compacting recording ansi output', () => {
    const display: AnsiOutputDisplay = {
      ansiOutput: ansiLines(ANSI_LINES_MAX + 5),
    };

    const { text } =
      compactToolResultDisplayForRecording(display).ansiOutput[0][0];

    expect(text).toContain('terminal lines omitted from saved session preview');
    expect(text).not.toContain('CLI history display');
  });

  it('compacts todo, plan, and MCP progress displays', () => {
    const todoDisplay: TodoResultDisplay = {
      type: 'todo_list',
      todos: [
        {
          id: '1',
          status: 'pending',
          content: `todo-${'x'.repeat(AGENT_FIELD_MAX)}-done`,
        },
      ],
    };
    const planDisplay: PlanResultDisplay = {
      type: 'plan_summary',
      message: `message-${'x'.repeat(AGENT_FIELD_MAX)}-done`,
      plan: `plan-${'x'.repeat(DISPLAY_MAX)}-done`,
    };
    const progressDisplay: McpToolProgressData = {
      type: 'mcp_tool_progress',
      progress: 1,
      message: `progress-${'x'.repeat(AGENT_FIELD_MAX)}-done`,
    };

    const compactedTodo = compactToolResultDisplayForHistory(todoDisplay);
    const compactedPlan = compactToolResultDisplayForHistory(planDisplay);
    const compactedProgress =
      compactToolResultDisplayForHistory(progressDisplay);

    expect(compactedTodo.todos[0].content).toContain('truncated from');
    expect(compactedPlan.message).toContain('truncated from');
    expect(compactedPlan.plan).toContain('truncated from');
    expect(compactedProgress.message).toContain('truncated from');
  });

  // 【補足】レビュー指摘（findings）の表示では、自由文のフィールドだけを縮め、重大度や outcome などの
  // 列挙型のフィールドは変更しない（変更すると UI の分類表示が壊れる）。
  it('compacts findings displays without touching their typed fields', () => {
    const display: FindingsResultDisplay = {
      type: 'findings_list',
      level: 'high',
      findings: [
        {
          id: 'R1-1',
          severity: 'Critical',
          confidence: 'high',
          file: 'src/foo.ts',
          line: 42,
          summary: `summary-${'x'.repeat(AGENT_FIELD_MAX)}-done`,
          shortSummary: 'short',
          failureScenario: `scenario-${'x'.repeat(AGENT_FIELD_MAX)}-done`,
          outcome: 'skipped',
          outcomeNote: `note-${'x'.repeat(AGENT_FIELD_MAX)}-done`,
          direction: 'fails-closed',
          baseline: 'new-surface',
        },
      ],
    };

    const compacted = compactToolResultDisplayForHistory(display);
    expect(compacted.findings[0].direction).toBe('fails-closed');
    expect(compacted.findings[0].baseline).toBe('new-surface');

    expect(compacted.findings[0].summary).toContain('truncated from');
    expect(compacted.findings[0].failureScenario).toContain('truncated from');
    expect(compacted.findings[0].outcomeNote).toContain('truncated from');
    expect(compacted.findings[0].severity).toBe('Critical');
    expect(compacted.findings[0].outcome).toBe('skipped');
    expect(compacted.findings[0].shortSummary).toBe('short');
    expect(compacted.level).toBe('high');
    expect(compacted.omittedFindings).toBeUndefined();
  });

  it('applies an aggregate budget across the list, keeping the most severe prefix', () => {
    // The schema-maximal shape: 50 findings at the field maxima (summary
    // 2000 / failureScenario 4000 / outcomeNote 1000). Per-field caps alone
    // retained ~358 KB through compaction, bypassing the retained-display
    // budget every other display type obeys. Severities are staggered so
    // the sort order (most severe first) is observable in the retained
    // prefix.
    //
    // 日本語
    // スキーマ上の最大の形: 各フィールドが最大長（summary 2000 / failureScenario 4000 / outcomeNote 1000）の
    // 指摘が 50 件。フィールドごとの上限だけでは縮小後も約 358 KB が残り、他のすべての表示種別が守っている
    // 保持表示の予算を素通りしていた。重大度をずらして並べ、残った先頭部分で並び順（重大なものが先）を
    // 観察できるようにしている。
    const severities = ['Critical', 'Suggestion', 'Nice to have'] as const;
    const findings = Array.from({ length: 50 }, (_, i) => ({
      id: `R1-${i + 1}`,
      severity: severities[i % 3],
      confidence: 'high' as const,
      file: `src/f${i}.ts`,
      summary: `s${i}-${'x'.repeat(1996)}`,
      shortSummary: 'short',
      failureScenario: `f${i}-${'y'.repeat(3996)}`,
      outcome: 'skipped' as const,
      outcomeNote: `n${i}-${'z'.repeat(996)}`,
    }));
    const display: FindingsResultDisplay = {
      type: 'findings_list',
      level: 'high',
      findings,
    };

    const compacted = compactToolResultDisplayForHistory(display);

    // The retained prefix starts at the most severe entry and stays within
    // the general retained-display budget; the evicted tail is counted.
    //
    // 日本語
    // 残される先頭部分は最も重大な項目から始まり、全体の保持表示予算内に収まる。追い出された末尾は件数として数えられる。
    expect(compacted.findings[0].id).toBe('R1-1');
    expect(compacted.findings.length).toBeLessThan(50);
    expect(compacted.findings.length).toBeGreaterThan(0);
    expect(compacted.omittedFindings).toBe(50 - compacted.findings.length);
    const retainedChars = compacted.findings.reduce(
      (total, f) =>
        total +
        f.summary.length +
        f.failureScenario.length +
        (f.outcomeNote?.length ?? 0),
      0,
    );
    expect(retainedChars).toBeLessThanOrEqual(DISPLAY_MAX);
    // The retained prefix keeps the list's own order, unsorted.
    // 残された先頭部分はリスト本来の順序のままで、並べ替えはしない。
    // 【補足】指摘リストは生成側で重大度の高い順に並んで届く前提なので、縮小処理は並べ替えず
    // 先頭から残すだけで「最も重大なものを残す」ことになる（実装側 toolResultDisplayCompaction.ts のコメント参照）。
    expect(compacted.findings.map((f) => f.id)).toEqual(
      findings.slice(0, compacted.findings.length).map((f) => f.id),
    );
  });

  it('compacts task list and team result displays', () => {
    const taskDisplay: TaskListResultDisplay = {
      type: 'task_list',
      tasks: [
        {
          id: '1',
          status: 'pending',
          subject: `task-${'x'.repeat(AGENT_FIELD_MAX)}-done`,
          owner: `owner-${'x'.repeat(AGENT_FIELD_MAX)}-done`,
        },
      ],
    };
    const teamDisplay: TeamResultDisplay = {
      type: 'team_result',
      action: 'created',
      teamName: `team-${'x'.repeat(AGENT_FIELD_MAX)}-done`,
    };

    const compactedTask = compactToolResultDisplayForHistory(taskDisplay);
    const compactedTeam = compactToolResultDisplayForHistory(teamDisplay);

    expect(compactedTask.tasks[0].subject).toContain('truncated from');
    expect(compactedTask.tasks[0].owner).toContain('truncated from');
    expect(compactedTeam.teamName).toContain('truncated from');
  });

  // 【補足】MCP App（MCP サーバーが提供する埋め込み UI）の HTML とツール結果は CLI 履歴では描画しないので捨て、
  // 代替テキスト（fallbackText）だけ残す。
  it('drops MCP App HTML and tool results from retained history displays', () => {
    const marker = 'PROBE_MCP_APP_HTML_UNIQUE_MARKER';
    const display = mcpAppDisplay({
      html: `<main>${marker}${'x'.repeat(2000)}</main>`,
    });

    const compacted = compactToolResultDisplayForHistory(display);

    expect(compacted.html).toBe('');
    expect(compacted.toolResult).toEqual({});
    expect(compacted.fallbackText).toBe('Dashboard ready');
    expect(JSON.stringify(compacted)).not.toContain(marker);
  });

  // The recording purpose feeds the replayed transcript, and the Web Shell
  // mounts the MCP App iframe only when `html` is non-empty (it never
  // re-fetches the `ui://` resource). See #10369.
  //
  // 日本語
  // recording 用途の結果は再生されるトランスクリプトに使われ、Web Shell は `html` が空でないときだけ
  // MCP App の iframe を表示する（`ui://` リソースを再取得することはない）。#10369 を参照。
  // 【補足】そのため recording では HTML を捨てられない。制御文字だけの 4MB の HTML は JSON 化で
  // \u0001 のように 6 倍に膨らむが、それでも再生のバイト予算（32MB）未満に収まることを確認する。
  it('keeps maximum escaped MCP App HTML within the replay byte budget', () => {
    const display: McpAppResultDisplay = {
      type: 'mcp_app',
      serverName: 'demo',
      resourceUri: 'ui://demo/dashboard',
      html: `<main>${'\u0001'.repeat(4 * 1024 * 1024 - 13)}</main>`,
      toolResult: { content: [{ type: 'text', text: 'Dashboard ready' }] },
      toolArguments: { region: 'APAC' },
      fallbackText: 'Dashboard ready',
    };

    const compacted = compactToolResultDisplayForRecording(display);

    expect(Buffer.byteLength(display.html, 'utf8')).toBe(4 * 1024 * 1024);
    expect(Buffer.byteLength(JSON.stringify(compacted), 'utf8')).toBeLessThan(
      32 * 1024 * 1024,
    );
    expect(compacted.html).toBe(display.html);
    expect(compacted.toolResult).toEqual(display.toolResult);
    expect(compacted.toolArguments).toEqual(display.toolArguments);
    expect(compacted.fallbackText).toBe('Dashboard ready');
  });

  // 【補足】HTML は残しても、代替テキストは通常の文字列と同じく上限で縮める。
  it('still bounds an oversized MCP App fallbackText when recording', () => {
    const display = mcpAppDisplay({
      html: '<main>app</main>',
      toolResult: {},
      toolArguments: {},
      fallbackText: `head-${'x'.repeat(DISPLAY_MAX)}-tail`,
    });

    const compacted = compactToolResultDisplayForRecording(display);

    expect(compacted.html).toBe(display.html);
    expect(compacted.fallbackText.length).toBeLessThanOrEqual(DISPLAY_MAX);
    expect(compacted.fallbackText).toContain(
      'truncated for saved session preview',
    );
  });

  // `toolResult` is unbounded at the producer (`content[].data` base64,
  // `structuredContent`) and the record is the only full copy once the
  // transcript offload drops `persistedOutputFiles`, so an over-budget payload
  // must not be persisted verbatim. Removing the bound reds this test.
  //
  // 日本語
  // `toolResult` は生成側で上限がない（`content[].data` の base64 や `structuredContent`）。さらに
  // トランスクリプトのオフロードが `persistedOutputFiles` を落とした後は、記録が唯一の完全なコピーになるため、
  // 予算を超えるペイロードをそのまま保存してはならない。上限処理を外すとこのテストは失敗する（赤くなる）。
  it('drops an oversized MCP App toolResult when recording', () => {
    const marker = 'PROBE_MCP_APP_TOOL_RESULT_UNIQUE_MARKER';
    const display = mcpAppDisplay({
      toolResult: {
        content: [
          {
            type: 'text',
            text: `${marker}${'x'.repeat(DISPLAY_MAX)}`,
          },
        ],
        structuredContent: {
          rows: 'y'.repeat(DISPLAY_MAX),
        },
      },
    });

    const compacted = compactToolResultDisplayForRecording(display);

    expect(compacted.toolResult).toEqual({});
    expect(JSON.stringify(compacted)).not.toContain(marker);
    // The mounted iframe only needs `html`, which the producer already caps at
    // the configured resource limit, so replay can still render the app.
    //
    // 日本語
    // 表示する iframe に必要なのは `html` だけで、それは生成側で設定済みのリソース上限に収められているため、
    // 再生時もアプリを描画できる。
    expect(compacted.html).toBe(display.html);
    expect(JSON.stringify(compacted).length).toBeLessThanOrEqual(
      DISPLAY_MAX * 2,
    );
  });
});

// 【補足】compactString に呼び出し元が小さな上限（limit）を渡した場合の境界テスト。
describe('compactString limit', () => {
  const compactFor = {
    history: compactStringForHistory,
    recording: compactStringForRecording,
  };

  // The compaction marker embeds the original length, so it is 60-80
  // characters on its own. It used to be appended whatever the limit was,
  // which meant a small caller-supplied limit got back more than it asked
  // for -- and sometimes more than the string it was given.
  //
  // 日本語
  // 切り詰めの注記（マーカー）には元の長さが埋め込まれるため、それだけで 60〜80 文字ある。以前は上限に関係なく
  // 注記を付け足していたので、呼び出し元が小さな上限を指定すると要求より長い結果が返り、時には渡した文字列
  // よりも長くなっていた。
  it.each([
    ['recording' as const, 70, 60],
    ['history' as const, 64, 63],
    ['history' as const, 100, 50],
    ['recording' as const, 200, 10],
    ['history' as const, 40, 0],
  ])(
    'keeps %s output within bounds for input %d at limit %d',
    (purpose, inputLength, limit) => {
      const value = 'x'.repeat(inputLength);
      const compact = compactFor[purpose](value, limit);

      expect(compact.length).toBeLessThanOrEqual(limit);
      // Compacting must never hand back more characters than it was given.
      // 縮小処理が、渡された文字数より多くの文字を返すことがあってはならない。
      expect(compact.length).toBeLessThanOrEqual(value.length);
    },
  );

  // Guards against over-correcting: when the limit does leave room for the
  // marker, the marker must still be there. These pass before and after.
  //
  // 日本語
  // 直しすぎの防止: 上限に注記を入れる余地がある場合は、注記が残っていなければならない。
  // これらは修正前後のどちらでも通るテスト。
  it.each([
    ['recording' as const, 5000, 500],
    ['history' as const, 5000, 200],
    ['history' as const, 5000, 120],
  ])(
    'still explains the truncation for %s at input %d, limit %d',
    (purpose, inputLength, limit) => {
      const value = 'x'.repeat(inputLength);
      const compact = compactFor[purpose](value, limit);

      expect(compact.length).toBeLessThanOrEqual(limit);
      expect(compact).toContain('truncated');
    },
  );

  // The `marker.length >= limit` path slices without a marker, so it has a
  // boundary of its own to get right. The two surrogate-aware tests above both
  // run at the default limit and take the head+marker+tail path, so neither
  // reaches this one.
  //
  // 日本語
  // `marker.length >= limit` の経路は注記なしで切り出すので、独自の境界処理を正しく行う必要がある。
  // 上にあるサロゲート対応の 2 つのテストはどちらも既定の上限で動き「先頭 + 注記 + 末尾」の経路を通るため、
  // この経路には到達しない。
  it.each([
    ['history' as const, 9],
    ['history' as const, 8],
    ['recording' as const, 9],
    ['recording' as const, 8],
  ])(
    'does not split a surrogate pair when the marker does not fit, for %s at limit %d',
    (purpose, limit) => {
      const value = '😀'.repeat(40);
      const compact = compactFor[purpose](value, limit);

      expect(compact.length).toBeLessThanOrEqual(limit);
      expect(hasUnpairedSurrogate(compact)).toBe(false);
      // A whole number of pairs survived, so the cut backed off to a boundary
      // rather than landing between a high and low surrogate.
      //
      // 日本語
      // ペアが丸ごと残っている＝切断位置は上位・下位サロゲートの間ではなく、境界まで後退している。
      expect(compact.length % 2).toBe(0);
      // Confirms this really is the marker-does-not-fit path.
      // 本当に「注記が入りきらない」経路を通ったことを確認する。
      expect(compact).not.toContain('truncated');
    },
  );

  it('returns a short string untouched regardless of the marker length', () => {
    expect(compactStringForHistory('short', 1000)).toBe('short');
  });
});

// Transcript records may carry leaner displays than the live producer emits
// (blocked spawns have no task prompt, older versions recorded fewer fields).
// Compaction reads these shapes on replay, so it must pass missing and
// malformed fields through instead of throwing (#16171).
//
// 日本語
// トランスクリプトのレコードは、実行中の生成側が出すものより簡素な表示データを持つことがある
// （起動を阻止されたサブエージェントにはタスクプロンプトがなく、古いバージョンは記録するフィールドが少なかった）。
// 縮小処理は再生時にこうした形も読むので、欠落・不正なフィールドは例外を投げずそのまま通さなければならない（#16171）。
describe('partial transcript displays', () => {
  const compactFor = {
    recording: compactToolResultDisplayForRecording,
    history: compactToolResultDisplayForHistory,
  };

  it.each(['recording', 'history'] as const)(
    'tolerates a task_execution display without task fields (%s)',
    (purpose) => {
      const display = {
        type: 'task_execution',
        subagentName: 'general-purpose',
        status: 'failed',
        result: 'done',
      };
      expect(
        compactFor[purpose](display as unknown as ToolResultDisplay),
      ).toEqual(display);
    },
  );

  it.each(['recording', 'history'] as const)(
    'still compacts the present fields of a partial task_execution (%s)',
    (purpose) => {
      const display = {
        type: 'task_execution',
        status: 'completed',
        result: 'r'.repeat(DISPLAY_MAX + 1_000),
        toolCalls: [null, { description: 'd'.repeat(AGENT_FIELD_MAX + 1) }],
      };
      const compacted = compactFor[purpose](
        display as unknown as ToolResultDisplay,
      ) as unknown as {
        result: string;
        toolCalls: Array<null | { description: string }>;
      };
      expect(compacted.result.length).toBeLessThanOrEqual(DISPLAY_MAX);
      expect(compacted.toolCalls[0]).toBeNull();
      expect(compacted.toolCalls[1]!.description.length).toBeLessThanOrEqual(
        AGENT_FIELD_MAX,
      );
    },
  );

  it.each(['recording', 'history'] as const)(
    'tolerates missing lists and malformed entries (%s)',
    (purpose) => {
      const displays = [
        { type: 'todo_list' },
        { type: 'todo_list', todos: [null, { content: 42 }] },
        { type: 'findings_list' },
        { type: 'findings_list', findings: [null, { summary: 's' }] },
        { type: 'task_list' },
        { type: 'task_list', tasks: [null, { subject: 42 }] },
        { type: 'plan_summary' },
        { type: 'team_result' },
        { type: 'mcp_tool_progress' },
        { type: 'mcp_app', html: '<p>hi</p>' },
        { type: 'ansi_output', ansiOutput: [null, [null, { text: 42 }]] },
      ];
      for (const display of displays) {
        expect(() =>
          compactFor[purpose](display as unknown as ToolResultDisplay),
        ).not.toThrow();
      }
    },
  );

  it.each(['recording', 'history'] as const)(
    'keeps ansi compaction working when some lines are malformed (%s)',
    (purpose) => {
      const display = {
        type: 'ansi_output',
        ansiOutput: [
          ...ansiLines(ANSI_LINES_MAX + 10),
          null,
          [null, { text: 42 }],
        ],
      };
      const compacted = compactFor[purpose](
        display as unknown as ToolResultDisplay,
      ) as unknown as { ansiOutput: unknown[] };
      expect(compacted.ansiOutput.length).toBeLessThanOrEqual(ANSI_LINES_MAX);
      // The malformed tail survives the line-budget trim untouched.
      // 不正な末尾の行は、行数予算による切り詰めの後も手付かずで残る。
      expect(compacted.ansiOutput[compacted.ansiOutput.length - 1]).toEqual([
        null,
        { text: 42 },
      ]);
      expect(compacted.ansiOutput[compacted.ansiOutput.length - 2]).toBeNull();
    },
  );
});
