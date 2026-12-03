/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { ProgressTracker } from './progressTracker.js';
import type { QueryEvent } from '../core/query-event.js';

// 【補足】このファイルの役割: progressTracker.ts の ProgressTracker のテスト。
// ProgressTracker はサブエージェントの実行中に流れてくるクエリイベント（QueryEvent）を受け取り、
// 親の UI に表示する「最近のアクティビティ一覧」（どのツールを呼んで、実行中か・完了か・失敗か）を組み立てる。
// 使われる場所: agents/subagent-tool.ts、tools/activate-skill.ts、agents/local-agent-runner.ts。
//
// イベントの流れ（Anthropic 形式のメッセージに近い）:
//   1. type: 'assistant' のメッセージに tool_use ブロック（id, name, input）→ アクティビティを 'running' で追加
//   2. type: 'user' のメッセージに tool_result ブロック（tool_use_id で対応付け）→ 'completed' / 'error' に更新
//
// テスト全体を通じた重要な方針は「ツールの結果本文（ファイル内容、検索結果など）をプレビューに保持しない」こと。
// 結果は大きくなり得るので、保持すると親へ送る進捗データやメモリが膨らむ。全履歴はトランスクリプト側にある。
// イベントは必要なフィールドだけを持つオブジェクトを `as unknown as QueryEvent` で型合わせして渡している。
describe('ProgressTracker', () => {
  // 【補足】エラーの tool_result（is_error: true）を受けると、該当アクティビティが 'error' になり、
  // 結果本文（result）は保持されないこと、publishActivity コールバックで更新が外部へ通知されることを確認する。
  it('updates tool activity status from tool_result without storing result summary', () => {
    const publishActivity = vi.fn();
    const tracker = new ProgressTracker({
      agentName: 'research',
      updateOutput: vi.fn(),
      publishActivity,
    });

    tracker.handleQueryEvent({
      type: 'assistant',
      message: {
        content: [
          {
            type: 'tool_use',
            id: 'tool-1',
            name: 'Read',
            input: { file_path: 'missing.txt' },
          },
        ],
      },
    } as unknown as QueryEvent);

    tracker.handleQueryEvent({
      type: 'user',
      message: {
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'tool-1',
            content:
              'Error: File does not exist. Note: your current working directory is /tmp/project.',
            is_error: true,
            toolUseResult:
              'Error: File does not exist. Note: your current working directory is /tmp/project.',
          },
        ],
      },
    } as unknown as QueryEvent);

    expect(tracker.recentActivity[0]).toMatchObject({
      id: 'tool-1',
      type: 'tool_call',
      content: 'Read',
      status: 'error',
    });
    expect(tracker.recentActivity[0]).not.toHaveProperty('result');
    expect(publishActivity).toHaveBeenLastCalledWith(
      expect.objectContaining({
        id: 'tool-1',
        status: 'error',
      }),
    );
  });

  // 【補足】順序の逆転への対応: UI 表示情報（updateToolDisplay）が、tool_use イベントでアクティビティが
  // 作られるより「先に」届いた場合でも、その情報（状態・表示名・説明）を保留しておき、
  // 後からアクティビティが作られたときに反映されることを確認する。非同期で届く経路が別なので起こり得る。
  it('keeps pending tool display status when completion arrives before tool activity', () => {
    const tracker = new ProgressTracker({
      agentName: 'research',
      updateOutput: vi.fn(),
    });

    tracker.updateToolDisplay({
      toolUseId: 'tool-1',
      status: 'error',
      displayName: 'Read',
      description: 'missing.txt',
    });

    tracker.handleQueryEvent({
      type: 'assistant',
      message: {
        content: [
          {
            type: 'tool_use',
            id: 'tool-1',
            name: 'Read',
            input: { file_path: 'missing.txt' },
          },
        ],
      },
    } as unknown as QueryEvent);

    tracker.handleQueryEvent({
      type: 'user',
      message: {
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'tool-1',
            content:
              'Error: File does not exist. Note: your current working directory is /tmp/project.',
            is_error: true,
          },
        ],
      },
    } as unknown as QueryEvent);

    expect(tracker.recentActivity[0]).toMatchObject({
      id: 'tool-1',
      status: 'error',
      displayName: 'Read',
      description: 'missing.txt',
    });
    expect(tracker.recentActivity[0]).not.toHaveProperty('result');
  });

  // 【補足】構造化された結果（toolUseResult）が無いとき、代わりに content の文字列を結果として
  // 保存したりしない（フォールバックしない）ことの確認。状態だけ 'completed' になる。
  it('does not store fallback output from tool_result content', () => {
    const tracker = new ProgressTracker({
      agentName: 'research',
      updateOutput: vi.fn(),
    });

    tracker.handleQueryEvent({
      type: 'assistant',
      message: {
        content: [
          {
            type: 'tool_use',
            id: 'tool-1',
            name: 'Read',
            input: { file_path: 'one.txt' },
          },
        ],
      },
    } as unknown as QueryEvent);

    tracker.handleQueryEvent({
      type: 'user',
      message: {
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'tool-1',
            content: '1\tfile contents',
            is_error: false,
          },
        ],
      },
    } as unknown as QueryEvent);

    expect(tracker.recentActivity[0]).toMatchObject({
      id: 'tool-1',
      status: 'completed',
    });
    expect(tracker.recentActivity[0]).not.toHaveProperty('result');
  });

  // 【補足】ツール側の表示用メタデータ（例: TodoWrite の「Set 2 todo(s)」）で、
  // アクティビティの表示名・説明・状態が上書き更新されることを確認する。
  it('updates tool activity description from UI display metadata', () => {
    const tracker = new ProgressTracker({
      agentName: 'research',
      updateOutput: vi.fn(),
    });

    tracker.handleQueryEvent({
      type: 'assistant',
      message: {
        content: [
          {
            type: 'tool_use',
            id: 'tool-1',
            name: 'TodoWrite',
            input: {
              todos: [
                { description: 'First task', status: 'pending' },
                { description: 'Second task', status: 'in_progress' },
              ],
            },
          },
        ],
      },
    } as unknown as QueryEvent);

    tracker.updateToolDisplay({
      toolUseId: 'tool-1',
      status: 'completed',
      displayName: 'TodoWrite',
      description: 'Set 2 todo(s)',
    });

    expect(tracker.recentActivity[0]).toMatchObject({
      id: 'tool-1',
      status: 'completed',
      displayName: 'TodoWrite',
      description: 'Set 2 todo(s)',
    });
  });

  // 【補足】tool_use の時点で入力（input）から表示用の説明を作ることの確認。
  // 例: Read の offset 10 / limit 5 → 'package.json · lines 10-14'。args にも生の入力ではなく
  // この説明だけを JSON にして入れる（巨大な入力をそのまま保持しないため）。
  it('projects tool display metadata when tool_use activity is created', () => {
    const tracker = new ProgressTracker({
      agentName: 'research',
      updateOutput: vi.fn(),
    });

    tracker.handleQueryEvent({
      type: 'assistant',
      message: {
        content: [
          {
            type: 'tool_use',
            id: 'tool-1',
            name: 'Read',
            input: { file_path: 'package.json', offset: 10, limit: 5 },
          },
        ],
      },
    } as unknown as QueryEvent);

    expect(tracker.recentActivity[0]).toMatchObject({
      id: 'tool-1',
      type: 'tool_call',
      content: 'Read',
      displayName: 'Read',
      description: 'package.json · lines 10-14',
      args: JSON.stringify({ description: 'package.json · lines 10-14' }),
      status: 'running',
    });
  });

  // 【補足】targetDir（作業ディレクトリ）を指定すると、絶対パス /repo/src/package.json が
  // 相対パス src/package.json で表示されることを確認する（表示を短く読みやすくするため）。
  it('renders absolute file path arguments relative to the configured target directory', () => {
    const tracker = new ProgressTracker({
      agentName: 'research',
      targetDir: '/repo',
      updateOutput: vi.fn(),
    });

    tracker.handleQueryEvent({
      type: 'assistant',
      message: {
        content: [
          {
            type: 'tool_use',
            id: 'tool-1',
            name: 'Read',
            input: {
              file_path: '/repo/src/package.json',
              offset: 10,
              limit: 5,
            },
          },
        ],
      },
    } as unknown as QueryEvent);

    expect(tracker.recentActivity[0]).toMatchObject({
      id: 'tool-1',
      type: 'tool_call',
      content: 'Read',
      displayName: 'Read',
      description: 'src/package.json · lines 10-14',
      args: JSON.stringify({
        description: 'src/package.json · lines 10-14',
      }),
      status: 'running',
    });
  });

  // 【補足】構造化結果（summary / payload を持つ toolUseResult）が付いていても、
  // 状態を 'completed' にするだけで、summary や本文はアクティビティに残さないことを確認する。
  it('updates tool activity from structured tool_result without storing result summary', () => {
    const publishActivity = vi.fn();
    const tracker = new ProgressTracker({
      agentName: 'research',
      updateOutput: vi.fn(),
      publishActivity,
    });

    tracker.handleQueryEvent({
      type: 'assistant',
      message: {
        content: [
          {
            type: 'tool_use',
            id: 'tool-1',
            name: 'Read',
            input: { file_path: 'package.json' },
          },
        ],
      },
    } as unknown as QueryEvent);

    tracker.handleQueryEvent({
      type: 'user',
      message: {
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'tool-1',
            content: 'full result line 1\nfull result line 2',
            is_error: false,
            toolUseResult: {
              summary: 'Read package.json',
              payload: 'full result line 1\nfull result line 2',
            },
          },
        ],
      },
    } as unknown as QueryEvent);

    expect(tracker.recentActivity[0]).toMatchObject({
      type: 'tool_call',
      content: 'Read',
      status: 'completed',
    });
    expect(tracker.recentActivity[0]).not.toHaveProperty('result');
    expect(publishActivity).toHaveBeenLastCalledWith(
      expect.objectContaining({
        status: 'completed',
      }),
    );
  });

  // 【補足】1 つの assistant メッセージで複数ツールを並列に呼んだ場合、それぞれの tool_result が
  // tool_use_id で正しいアクティビティに対応付けられることを確認する（順番や「最後の 1 件」で決めない）。
  it('matches tool results by tool_use_id for parallel tool calls', () => {
    const tracker = new ProgressTracker({
      agentName: 'research',
      updateOutput: vi.fn(),
    });

    tracker.handleQueryEvent({
      type: 'assistant',
      message: {
        content: [
          {
            type: 'tool_use',
            id: 'tool-a',
            name: 'Read',
            input: { file_path: 'a.txt' },
          },
          {
            type: 'tool_use',
            id: 'tool-b',
            name: 'Read',
            input: { file_path: 'b.txt' },
          },
        ],
      },
    } as unknown as QueryEvent);

    tracker.handleQueryEvent({
      type: 'user',
      message: {
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'tool-a',
            content: 'A result',
            is_error: false,
          },
          {
            type: 'tool_result',
            tool_use_id: 'tool-b',
            content: 'B result',
            is_error: false,
          },
        ],
      },
    } as unknown as QueryEvent);

    expect(tracker.recentActivity).toMatchObject([
      {
        id: 'tool-a',
        status: 'completed',
      },
      {
        id: 'tool-b',
        status: 'completed',
      },
    ]);
    expect(tracker.recentActivity[0]).not.toHaveProperty('result');
    expect(tracker.recentActivity[1]).not.toHaveProperty('result');
  });

  // 【補足】並列呼び出しで、イベント直下の toolUseResult が配列（結果ごとの構造化データ）になっている場合でも、
  // 個々のアクティビティに toolResult として保持しないことを確認する。
  it('does not retain per-result structured data for parallel tool calls', () => {
    const tracker = new ProgressTracker({
      agentName: 'research',
      updateOutput: vi.fn(),
    });

    tracker.handleQueryEvent({
      type: 'assistant',
      message: {
        content: [
          {
            type: 'tool_use',
            id: 'tool-a',
            name: 'WebFetch',
            input: { url: 'https://example.com/a', prompt: 'summarize' },
          },
          {
            type: 'tool_use',
            id: 'tool-b',
            name: 'WebFetch',
            input: { url: 'https://example.com/b', prompt: 'summarize' },
          },
        ],
      },
    } as unknown as QueryEvent);

    tracker.handleQueryEvent({
      type: 'user',
      toolUseResult: [
        { summary: 'A summary', payload: 'A payload' },
        { summary: 'B summary', payload: 'B payload' },
      ],
      message: {
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'tool-a',
            content: 'A result',
            is_error: false,
          },
          {
            type: 'tool_result',
            tool_use_id: 'tool-b',
            content: 'B result',
            is_error: false,
          },
        ],
      },
    } as unknown as QueryEvent);

    expect(tracker.recentActivity[0].toolResult).toBeUndefined();
    expect(tracker.recentActivity[1].toolResult).toBeUndefined();
    expect(tracker.recentActivity.map((item) => item.status)).toEqual([
      'completed',
      'completed',
    ]);
  });

  // 【補足】約 1MB のファイル内容を含む Read の結果でも、親へ渡す進捗（makeProgress の出力）に
  // その内容が含まれず、JSON にしても 2,000 文字未満に収まることを確認する。
  // marker という目印の文字列で「本文が漏れていないか」を判定している。
  it('does not retain a large structured result in the parent preview', () => {
    const tracker = new ProgressTracker({
      agentName: 'research',
      updateOutput: vi.fn(),
    });

    tracker.handleQueryEvent({
      type: 'assistant',
      message: {
        content: [
          {
            type: 'tool_use',
            id: 'tool-large-read',
            name: 'Read',
            input: { file_path: 'large.txt' },
          },
        ],
      },
    } as unknown as QueryEvent);

    const marker = 'RAW_FILE_PAYLOAD_MUST_NOT_BE_RETAINED';
    tracker.handleQueryEvent({
      type: 'user',
      toolUseResult: {
        type: 'text',
        file: {
          content: `${marker}${'x'.repeat(1024 * 1024)}`,
          startLine: 1,
          numLines: 10_000,
          totalLines: 10_000,
        },
      },
      message: {
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'tool-large-read',
            content: marker,
            is_error: false,
          },
        ],
      },
    } as unknown as QueryEvent);

    const serialized = JSON.stringify(tracker.makeProgress('completed'));
    expect(tracker.recentActivity[0].toolResult).toBeUndefined();
    expect(serialized).not.toContain(marker);
    expect(serialized.length).toBeLessThan(2_000);
  });

  // 【補足】Glob（ファイル名一覧）や Grep（一致箇所の本文）の結果も同様に保持しないことの確認。
  // 検索結果は特に大きくなりやすいので、ツール種別ごとの特例が無いことを明示的に確かめている。
  it('does not retain Glob and Grep result payloads in the parent preview', () => {
    const tracker = new ProgressTracker({
      agentName: 'research',
      updateOutput: vi.fn(),
    });

    tracker.handleQueryEvent({
      type: 'assistant',
      message: {
        content: [
          { type: 'tool_use', id: 'glob-1', name: 'Glob', input: {} },
          { type: 'tool_use', id: 'grep-1', name: 'Grep', input: {} },
        ],
      },
    } as unknown as QueryEvent);
    tracker.handleQueryEvent({
      type: 'user',
      toolUseResult: [
        {
          durationMs: 10,
          numFiles: 10,
          filenames: Array.from({ length: 10 }, (_, index) => `${index}.md`),
          truncated: false,
        },
        {
          mode: 'content',
          numFiles: 2,
          filenames: ['one.ts', 'two.ts'],
          content: 'large grep payload'.repeat(10_000),
          numMatches: 12,
        },
      ],
      message: {
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'glob-1',
            content: 'glob payload',
            is_error: false,
          },
          {
            type: 'tool_result',
            tool_use_id: 'grep-1',
            content: 'grep payload',
            is_error: false,
          },
        ],
      },
    } as unknown as QueryEvent);

    expect(tracker.recentActivity.map((item) => item.toolResult)).toEqual([
      undefined,
      undefined,
    ]);
    expect(tracker.recentActivity.map((item) => item.status)).toEqual([
      'completed',
      'completed',
    ]);
    expect(JSON.stringify(tracker.makeProgress('completed'))).not.toContain(
      'large grep payload',
    );
  });

  // 【補足】ツール呼び出しを 8 回行うと、アクティビティ一覧は上限（SUBAGENT_PROGRESS_ACTIVITY_LIMIT = 5）
  // までの直近 5 件（tool-3〜tool-7）だけを残す。一方、ツール使用回数（toolUseCount）は切り捨てとは
  // 独立に 8 と数えられることを確認する。UI には「直近の様子」と「合計回数」を別々に出すため。
  it('keeps a bounded activity preview and an independent tool count', () => {
    const tracker = new ProgressTracker({
      agentName: 'research',
      agentId: 'agent-1',
      updateOutput: vi.fn(),
    });

    for (let index = 0; index < 8; index++) {
      tracker.handleQueryEvent({
        type: 'assistant',
        message: {
          content: [
            {
              type: 'tool_use',
              id: `tool-${index}`,
              name: 'Read',
              input: { file_path: `${index}.txt` },
            },
          ],
        },
      } as unknown as QueryEvent);
    }

    expect(tracker.recentActivity.map((item) => item.id)).toEqual([
      'tool-3',
      'tool-4',
      'tool-5',
      'tool-6',
      'tool-7',
    ]);
    expect(tracker.toolUseCount).toBe(8);
    expect(tracker.makeProgress('running')).toMatchObject({
      agentId: 'agent-1',
      toolUseCount: 8,
    });
    expect(
      tracker.makeProgress('completed').recentActivity.map((item) => item.id),
    ).toEqual([
      'tool-3',
      'tool-4',
      'tool-5',
      'tool-6',
      'tool-7',
    ]);
  });

  // 【補足】未知の tool_use_id を持つ結果（古い結果など）が来ても、実行中の別ツール（tool-b）を
  // 誤って完了扱いにしない（「実行中のものに当てはめる」ようなフォールバックをしない）ことを確認する。
  it('does not fall back to running tool when tool_use_id is unknown', () => {
    const tracker = new ProgressTracker({
      agentName: 'research',
      updateOutput: vi.fn(),
    });

    tracker.handleQueryEvent({
      type: 'assistant',
      message: {
        content: [
          {
            type: 'tool_use',
            id: 'tool-b',
            name: 'Read',
            input: { file_path: 'b.txt' },
          },
        ],
      },
    } as unknown as QueryEvent);

    tracker.handleQueryEvent({
      type: 'user',
      message: {
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'missing-tool',
            content: 'stale result',
            is_error: false,
          },
        ],
      },
    } as unknown as QueryEvent);

    expect(tracker.recentActivity[0]).toMatchObject({
      id: 'tool-b',
      status: 'running',
    });
    expect(tracker.recentActivity[0]).not.toHaveProperty('result');
  });

  // 【補足】tool_use_id が無い結果でも同様に、実行中のツールを勝手に完了にしないことの確認。
  it('does not fall back to running tool when tool_use_id is missing', () => {
    const tracker = new ProgressTracker({
      agentName: 'research',
      updateOutput: vi.fn(),
    });

    tracker.handleQueryEvent({
      type: 'assistant',
      message: {
        content: [
          {
            type: 'tool_use',
            id: 'tool-b',
            name: 'Read',
            input: { file_path: 'b.txt' },
          },
        ],
      },
    } as unknown as QueryEvent);

    tracker.handleQueryEvent({
      type: 'user',
      message: {
        content: [
          {
            type: 'tool_result',
            content: 'unkeyed result',
            is_error: false,
          },
        ],
      },
    } as unknown as QueryEvent);

    expect(tracker.recentActivity[0]).toMatchObject({
      id: 'tool-b',
      status: 'running',
    });
    expect(tracker.recentActivity[0]).not.toHaveProperty('result');
  });

  // 【補足】Write の巨大な content（1000 文字）は args に入れず、表示用の説明（ファイルパス）だけを保持する。
  it('stores projected tool args in activity state', () => {
    const tracker = new ProgressTracker({
      agentName: 'research',
      updateOutput: vi.fn(),
    });

    tracker.handleQueryEvent({
      type: 'assistant',
      message: {
        content: [
          {
            type: 'tool_use',
            id: 'tool-1',
            name: 'Write',
            input: {
              file_path: '/tmp/large.txt',
              content: 'x'.repeat(1000),
            },
          },
        ],
      },
    } as unknown as QueryEvent);

    expect(tracker.recentActivity[0].args).toBe(
      JSON.stringify({ description: '/tmp/large.txt' }),
    );
    expect(tracker.recentActivity[0].args).not.toContain('x'.repeat(100));
  });

  // 【補足】専用の表示ルールを持たない汎用ツール（MCP ツールなど）でも、入力を丸ごと保持せず、
  // 説明は約 120 文字（+ "..."）以内、args も短く切り詰めることを確認する。
  // args は JSON.parse できる形（description プロパティを持つ）を保っていることも確認している。
  it('truncates generic tool args before storing activity state', () => {
    const tracker = new ProgressTracker({
      agentName: 'research',
      updateOutput: vi.fn(),
    });

    tracker.handleQueryEvent({
      type: 'assistant',
      message: {
        content: [
          {
            type: 'tool_use',
            id: 'tool-1',
            name: 'McpTool',
            input: {
              payload: 'x'.repeat(1000),
              options: {
                nested: 'y'.repeat(1000),
              },
            },
          },
        ],
      },
    } as unknown as QueryEvent);

    const description = tracker.recentActivity[0].description ?? '';
    const args = tracker.recentActivity[0].args ?? '';
    expect(description.length).toBeLessThanOrEqual(123);
    expect(args.length).toBeLessThan(160);
    expect(description).not.toContain('x'.repeat(200));
    expect(JSON.parse(args)).toHaveProperty('description');
  });
});
