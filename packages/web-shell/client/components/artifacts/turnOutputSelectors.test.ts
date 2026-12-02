import { describe, expect, it } from 'vitest';
import {
  enrichScheduledTasksByTurn,
  getArtifactsByTurn,
  getFileChangesByTurn,
  getScheduledTasksByTurn,
} from './turnOutputSelectors';
import { transcriptBlocksToDaemonMessages } from '../../adapters/transcriptToMessages';
import type { ACPToolCall, Message } from '../../adapters/types';
import type {
  DaemonSessionArtifact,
  DaemonTranscriptBlock,
} from '@qwen-code/sdk/daemon';

// 【補足】このファイルの役割: turnOutputSelectors.ts（会話メッセージ列から「ターンごとの成果物」を導く純粋関数群。
// App.tsx・ChatPane.tsx・useWorkspaceFileChanges.ts などが使い、TurnOutputs.tsx が描画する）のテスト。
// ターン = ユーザー発話から次のユーザー発話までの区間で、ターン ID はそのユーザーメッセージの id。検証対象:
// - getArtifactsByTurn: 成果物（artifact）を、それを記録/生成したターンへ対応付ける
// - getFileChangesByTurn: write_file / edit の結果からターンごとの変更ファイルと追加/削除行数を集計する
// - getScheduledTasksByTurn / enrichScheduledTasksByTurn: cron_create で作られた予約タスクと、その現在状態
//
// 【補足】Extract<Union, 条件> はユニオン型から条件に合う型だけを取り出す TS のユーティリティ型。
// ここでは Message のうち role が 'tool_group'（ツール呼び出しのまとまり）のものだけを表す。
type ToolGroupMessage = Extract<Message, { role: 'tool_group' }>;

// 【補足】テスト用のメッセージ生成ヘルパー。userMessage はターンの起点、toolGroup はツール呼び出し群。

function userMessage(id: string, content: string): Message {
  return { id, role: 'user', content };
}

function toolGroup(id: string, tools: ACPToolCall[]): ToolGroupMessage {
  return { id, role: 'tool_group', tools };
}

describe('turnOutputSelectors', () => {
  // 【補足】'/export html' のようなスラッシュコマンドの結果は、ツール呼び出しではなく assistant ブロックの
  // meta.sessionArtifacts に成果物の記述子が載る。transcriptBlocksToDaemonMessages でメッセージ化した後も、
  // その成果物がコマンドを打ったターン（export-user）に対応付き、次のターンには付かないことを確認する。
  it('associates a slash-command export with its turn through transcript metadata', () => {
    const descriptor = {
      kind: 'html',
      storage: 'workspace',
      title: 'export.html',
      workspacePath: 'export.html',
    };
    const blocks: DaemonTranscriptBlock[] = [
      { id: 'export-user', kind: 'user', text: '/export html' },
      {
        id: 'export-result',
        kind: 'assistant',
        text: 'Session exported to HTML: export.html',
        meta: { source: 'slash_command', sessionArtifacts: [descriptor] },
      },
      { id: 'next-user', kind: 'user', text: 'Next turn' },
    ].map((block) => ({
      ...block,
      createdAt: 1,
      updatedAt: 1,
      clientReceivedAt: 1,
    })) as DaemonTranscriptBlock[];
    const messages = transcriptBlocksToDaemonMessages(blocks);
    const artifact: DaemonSessionArtifact = {
      ...descriptor,
      kind: 'html',
      storage: 'workspace',
      id: 'export-artifact',
      source: 'client',
      status: 'available',
      retention: 'ephemeral',
      clientRetained: false,
      createdAt: '2026-09-16',
      updatedAt: '2026-09-16',
    };
    const byTurn = getArtifactsByTurn(messages, [artifact], '/workspace');
    expect(byTurn.get('export-user')).toEqual([artifact]);
    expect(byTurn.has('next-user')).toBe(false);
    expect(getArtifactsByTurn(messages, [], '/workspace').size).toBe(0);
  });

  // 【補足】同じページを複数回公開（publish）した場合、各版（first/second）はそれぞれ公開したターンに残す。
  // ローカルの file:// URL を指す「最新版」カードは、後のターンで record_artifact により記録されたら
  // そのターン（u3）に表示し、同じ URL を持つ版と重複しないよう生成元ターン（u2）からは省く。
  it('keeps each saved version in its original turn and omits the matching local latest card', () => {
    const latestUrl = 'file:///tmp/publications/latest/index.html';
    const messages = [
      userMessage('u1', 'build'),
      toolGroup('t1', [
        { callId: 'publish-1', toolName: 'Artifact', status: 'completed' },
      ]),
      userMessage('u2', 'update'),
      toolGroup('t2', [
        { callId: 'publish-2', toolName: 'Artifact', status: 'completed' },
      ]),
      userMessage('u3', 'record latest link'),
      toolGroup('t3', [
        {
          callId: 'record',
          toolName: 'record_artifact',
          status: 'completed',
          args: { url: latestUrl },
        },
      ]),
    ];
    const first = {
      id: 'first',
      toolCallId: 'publish-1',
      storage: 'published',
      metadata: {
        artifactType: 'web_preview_snapshot',
        publishedUrl: latestUrl,
      },
    } as DaemonSessionArtifact;
    const second = { ...first, id: 'second', toolCallId: 'publish-2' };
    const latest = {
      id: 'latest',
      toolCallId: 'publish-2',
      storage: 'published',
      url: latestUrl,
    } as DaemonSessionArtifact;
    expect(
      getArtifactsByTurn(messages.slice(0, 4), [first, second, latest]).get(
        'u2',
      ),
    ).toEqual([second]);
    const grouped = getArtifactsByTurn(messages, [first, second, latest]);
    expect(grouped.get('u1')).toEqual([first]);
    expect(grouped.get('u2')).toEqual([second]);
    expect(grouped.get('u3')).toEqual([latest]);
  });

  // 【補足】一方、公開ページが https:// でブラウザーから開ける場合は、最新版カードも生成元ターンに残す
  // （file:// の公開版は保存済みスナップショットと区別できない重複だが、http/https のライブカードは
  // ホストされたページを開けるので重複ではない、と turnOutputSelectors.ts のフィルター条件で判断している）。
  it('keeps the matching latest card when its published page is browser-openable', () => {
    const messages = [
      userMessage('u1', 'build'),
      toolGroup('t1', [
        { callId: 'publish-1', toolName: 'Artifact', status: 'completed' },
      ]),
      userMessage('u2', 'update'),
      toolGroup('t2', [
        { callId: 'publish-2', toolName: 'Artifact', status: 'completed' },
      ]),
    ];
    const first = {
      id: 'first',
      toolCallId: 'publish-1',
      storage: 'published',
      metadata: {
        artifactType: 'web_preview_snapshot',
        publishedUrl: 'https://example.com/latest',
      },
    } as DaemonSessionArtifact;
    const second = { ...first, id: 'second', toolCallId: 'publish-2' };
    const latest = {
      id: 'latest',
      toolCallId: 'publish-2',
      storage: 'published',
      url: 'https://example.com/latest',
    } as DaemonSessionArtifact;
    const grouped = getArtifactsByTurn(messages, [first, second, latest]);
    expect(grouped.get('u1')).toEqual([first]);
    expect(grouped.get('u2')).toEqual([second, latest]);
  });

  // 【補足】record_artifact でディレクトリを記録した場合、そのディレクトリ配下（入れ子含む）に展開された
  // ファイル成果物は、記録したターンに対応付くことを確認する。
  it('attaches expanded directory files to the recorded folder turn', () => {
    const messages = [
      userMessage('u1', 'export excel'),
      toolGroup('tg1', [
        {
          callId: 'call-1',
          toolName: 'record_artifact',
          status: 'completed',
          args: { workspacePath: 'scheduler_timeline_daily' },
        },
      ]),
    ];
    const artifacts = [
      {
        id: 'artifact-1',
        title: 'day1.xlsx',
        workspacePath: 'scheduler_timeline_daily/day1.xlsx',
      },
      {
        id: 'artifact-2',
        title: 'day2.xlsx',
        workspacePath: 'scheduler_timeline_daily/nested/day2.xlsx',
      },
    ] as DaemonSessionArtifact[];

    expect(getArtifactsByTurn(messages, artifacts).get('u1')).toEqual(
      artifacts,
    );
  });

  // 【補足】ただし、後のターンで同じディレクトリ配下に書かれたファイル（toolCallId が後のツール呼び出し）は、
  // 以前にディレクトリを記録したターンへ吸い寄せず、実際に書いたターンに対応付ける。
  it('does not attach later artifacts under a previously recorded directory', () => {
    const messages = [
      userMessage('u1', 'export excel'),
      toolGroup('tg1', [
        {
          callId: 'call-1',
          toolName: 'record_artifact',
          status: 'completed',
          args: { workspacePath: 'reports' },
        },
      ]),
      userMessage('u2', 'write summary'),
      toolGroup('tg2', [
        {
          callId: 'call-2',
          toolName: 'write_file',
          status: 'completed',
          args: { file_path: 'reports/summary.csv' },
        },
      ]),
    ];
    const expanded = {
      id: 'artifact-1',
      workspacePath: 'reports/day1.xlsx',
      toolCallId: 'call-1',
    };
    const later = {
      id: 'artifact-2',
      workspacePath: 'reports/summary.csv',
      toolCallId: 'call-2',
    };
    const artifacts = [expanded, later] as DaemonSessionArtifact[];

    expect(getArtifactsByTurn(messages, artifacts).get('u1')).toEqual([
      expanded,
    ]);
    expect(getArtifactsByTurn(messages, artifacts).get('u2')).toEqual([later]);
  });

  // 【補足】失敗した record_artifact のディレクトリ記録は、接頭辞によるグループ化の根拠にしない。
  it('ignores a failed record_artifact when grouping by directory prefix', () => {
    const messages = [
      userMessage('u1', 'export excel'),
      toolGroup('tg1', [
        {
          callId: 'call-1',
          toolName: 'record_artifact',
          status: 'failed',
          args: { workspacePath: 'reports' },
        },
      ]),
      userMessage('u2', 'write summary'),
      toolGroup('tg2', [
        {
          callId: 'call-2',
          toolName: 'write_file',
          status: 'completed',
          args: { file_path: 'reports/summary.csv' },
        },
      ]),
    ];
    const later = {
      id: 'artifact-2',
      workspacePath: 'reports/summary.csv',
      toolCallId: 'call-2',
    } as DaemonSessionArtifact;

    expect(getArtifactsByTurn(messages, [later]).get('u1')).toBeUndefined();
    expect(getArtifactsByTurn(messages, [later]).get('u2')).toEqual([later]);
  });

  // 【補足】'reports' を記録しても 'reports-old/...' は配下ではない（単純な文字列の前方一致で誤判定しない）。
  it('does not treat a sibling path as a recorded directory child', () => {
    const messages = [
      userMessage('u1', 'export excel'),
      toolGroup('tg1', [
        {
          callId: 'call-1',
          toolName: 'record_artifact',
          status: 'completed',
          args: { workspacePath: 'reports' },
        },
      ]),
    ];
    const artifacts = [
      {
        id: 'artifact-1',
        workspacePath: 'reports-old/summary.xlsx',
      },
    ] as DaemonSessionArtifact[];

    expect(getArtifactsByTurn(messages, artifacts).get('u1')).toBeUndefined();
  });

  // 【補足】記録が絶対パス、成果物が相対パスでも、ワークスペースの cwd を介して同じディレクトリと判定できること。
  it('groups expanded directory children through the workspace cwd', () => {
    const messages = [
      userMessage('u1', 'export excel'),
      toolGroup('tg1', [
        {
          callId: 'call-1',
          toolName: 'record_artifact',
          status: 'completed',
          args: { workspacePath: '/workspace/project/reports' },
        },
      ]),
    ];
    const artifacts = [
      {
        id: 'artifact-1',
        workspacePath: 'reports/day1.xlsx',
      },
    ] as DaemonSessionArtifact[];

    expect(
      getArtifactsByTurn(messages, artifacts, '/workspace/project').get('u1'),
    ).toEqual(artifacts);
  });

  // 【補足】基本ケース: record_artifact でファイルを記録したターンに、その成果物が対応付く。
  it('groups artifacts by the turn that recorded them', () => {
    const messages = [
      userMessage('u1', 'make report'),
      toolGroup('tg1', [
        {
          callId: 'call-1',
          toolName: 'record_artifact',
          status: 'completed',
          args: { workspacePath: 'reports/a.html' },
        },
      ]),
    ];
    const artifacts = [
      {
        id: 'artifact-1',
        title: 'Report',
        workspacePath: 'reports/a.html',
      },
    ] as DaemonSessionArtifact[];

    expect(getArtifactsByTurn(messages, artifacts).get('u1')).toEqual(
      artifacts,
    );
  });

  // 【補足】ワークスペースのファイル成果物は、記録したターン（u1）に加えて、最後にそのファイルを書き換えたターン（u2）
  // にも表示する。さらに u2 の変更ファイル一覧では、そのファイルが成果物（isArtifact: true）として印が付く。
  it('also shows a recorded workspace artifact in the turn that last wrote it', () => {
    const messages = [
      userMessage('u1', 'record notes'),
      toolGroup('tg1', [
        {
          callId: 'record-1',
          toolName: 'record_artifact',
          status: 'completed',
          args: { workspacePath: 'notes.md' },
        },
      ]),
      userMessage('u2', 'tidy notes'),
      toolGroup('tg2', [
        {
          callId: 'edit-2',
          toolName: 'edit',
          status: 'completed',
          args: { file_path: 'notes.md' },
        },
      ]),
    ];
    const artifact = {
      id: 'notes',
      storage: 'workspace',
      workspacePath: 'notes.md',
      toolCallId: 'edit-2',
    } as DaemonSessionArtifact;

    const byTurn = getArtifactsByTurn(messages, [artifact]);
    expect(byTurn.get('u1')).toEqual([artifact]);
    expect(byTurn.get('u2')).toEqual([artifact]);
    expect(getFileChangesByTurn(messages, byTurn).get('u2')).toEqual([
      expect.objectContaining({ path: 'notes.md', isArtifact: true }),
    ]);
  });

  // 【補足】公開（published）成果物を後のターンで URL として記録した場合は、記録したターン（u2）にだけ表示し、
  // 生成したターン（u1）には出さない。
  it('keeps a recorded published artifact out of the turn that produced it', () => {
    const messages = [
      userMessage('u1', 'publish'),
      toolGroup('tg1', [
        { callId: 'publish-1', toolName: 'Artifact', status: 'completed' },
      ]),
      userMessage('u2', 'record link'),
      toolGroup('tg2', [
        {
          callId: 'record-2',
          toolName: 'record_artifact',
          status: 'completed',
          args: { url: 'https://example.com/page' },
        },
      ]),
    ];
    const artifact = {
      id: 'page',
      storage: 'published',
      url: 'https://example.com/page',
      toolCallId: 'publish-1',
    } as DaemonSessionArtifact;

    const byTurn = getArtifactsByTurn(messages, [artifact]);
    expect(byTurn.has('u1')).toBe(false);
    expect(byTurn.get('u2')).toEqual([artifact]);
  });

  // 【補足】ここから getFileChangesByTurn（変更ファイルと差分の集計）のテスト。
  // 同一ターンで同じファイルを 2 回編集した場合、1 件にまとめ、差分は「最初の元内容 → 最後の新内容」の
  // 全文差分（fullContent: true）1 つに統合し、行数は 2 行追加になることを確認する。
  it('merges multiple edits for the same file in one turn', () => {
    const messages = [
      userMessage('u1', 'edit file'),
      toolGroup('tg1', [
        {
          callId: 'edit-1',
          toolName: 'edit',
          status: 'completed',
          args: { file_path: 'src/app.ts' },
          rawOutput: {
            originalContent: 'one\n',
            newContent: 'one\ntwo\n',
            diffStat: { model_added_lines: 1, model_removed_lines: 0 },
          },
        },
        {
          callId: 'edit-2',
          toolName: 'edit',
          status: 'completed',
          args: { file_path: 'src/app.ts' },
          rawOutput: {
            originalContent: 'one\ntwo\n',
            newContent: 'one\ntwo\nthree\n',
            diffStat: { model_added_lines: 1, model_removed_lines: 0 },
          },
        },
      ]),
    ];

    const changes = getFileChangesByTurn(messages, new Map()).get('u1');
    expect(changes).toHaveLength(1);
    expect(changes?.[0]).toMatchObject({
      path: 'src/app.ts',
      additions: 2,
      deletions: 0,
    });
    expect(changes?.[0]?.diffs).toEqual([
      {
        oldText: 'one\n',
        newText: 'one\ntwo\nthree\n',
        fullContent: true,
      },
    ]);
  });

  // 【補足】1 行足してから同じ行を消した場合、最終的な全文差分で数えるので追加 0・削除 0 になる
  // （各編集の diffStat を単純に合計すると +1/-1 になってしまう）。
  it('uses final full-content diff stats for repeated edits', () => {
    const messages = [
      userMessage('u1', 'edit file twice'),
      toolGroup('tg1', [
        {
          callId: 'edit-1',
          toolName: 'edit',
          status: 'completed',
          args: { file_path: 'src/app.ts' },
          rawOutput: {
            originalContent: 'one\n',
            newContent: 'one\ntwo\n',
            diffStat: { model_added_lines: 1, model_removed_lines: 0 },
          },
        },
        {
          callId: 'edit-2',
          toolName: 'edit',
          status: 'completed',
          args: { file_path: 'src/app.ts' },
          rawOutput: {
            originalContent: 'one\ntwo\n',
            newContent: 'one\n',
            diffStat: { model_added_lines: 0, model_removed_lines: 1 },
          },
        },
      ]),
    ];

    const change = getFileChangesByTurn(messages, new Map()).get('u1')?.[0];
    expect(change).toMatchObject({
      additions: 0,
      deletions: 0,
    });
    expect(change?.diffs).toEqual([
      {
        oldText: 'one\n',
        newText: 'one\n',
        fullContent: true,
      },
    ]);
  });

  // 【補足】部分的な差分（ファイル全文ではなく編集箇所だけの oldText/newText）しか無い場合は、正確な行数を
  // 計算できないので additions/deletions を出さず、差分を個別に並べて保持する。
  it('omits stats for repeated partial diffs without full content', () => {
    const messages = [
      userMessage('u1', 'edit file twice'),
      toolGroup('tg1', [
        {
          callId: 'edit-1',
          toolName: 'edit',
          status: 'completed',
          args: { file_path: 'src/app.ts' },
          content: [{ type: 'diff', oldText: 'one\n', newText: 'one\ntwo\n' }],
        },
        {
          callId: 'edit-2',
          toolName: 'edit',
          status: 'completed',
          args: { file_path: 'src/app.ts' },
          content: [{ type: 'diff', oldText: 'one\ntwo\n', newText: 'one\n' }],
        },
      ]),
    ];

    const change = getFileChangesByTurn(messages, new Map()).get('u1')?.[0];
    expect(change?.additions).toBeUndefined();
    expect(change?.deletions).toBeUndefined();
    expect(change?.diffs).toEqual([
      { oldText: 'one\n', newText: 'one\ntwo\n' },
      { oldText: 'one\ntwo\n', newText: 'one\n' },
    ]);
  });

  // 【補足】大きなファイルで本文の保存が省略され、unified diff 形式のパッチ（fileDiff）だけが残っている場合でも、
  // パッチから行数（+1/-1）を数え、パッチをそのまま差分として保持することを確認する。
  it('keeps an intact unified patch when saved file bodies were truncated', () => {
    const fileDiff =
      '--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1 @@\n-old\n+new';
    const messages = [
      userMessage('u1', 'edit large file'),
      toolGroup('tg1', [
        {
          callId: 'edit-1',
          toolName: 'edit',
          status: 'completed',
          args: { file_path: 'src/app.ts' },
          rawOutput: { fileName: 'src/app.ts', fileDiff },
        },
      ]),
    ];

    const change = getFileChangesByTurn(messages, new Map()).get('u1')?.[0];
    expect(change).toMatchObject({ additions: 1, deletions: 1 });
    expect(change?.diffs).toEqual([{ oldText: '', newText: '', fileDiff }]);
  });

  // 【補足】全文の write_file（1 行追加）の後に保存済みパッチ（+1/-1）が続く場合、行数を合算して +2/-1 になる。
  it('counts a saved patch after a full-content write', () => {
    const fileDiff =
      '--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1 @@\n-one\n+two';
    const messages = [
      userMessage('u1', 'write then edit a large file'),
      toolGroup('tg1', [
        {
          callId: 'write-1',
          toolName: 'write_file',
          status: 'completed',
          args: { file_path: 'src/app.ts', content: 'one\n' },
        },
        {
          callId: 'edit-1',
          toolName: 'edit',
          status: 'completed',
          args: { file_path: 'src/app.ts' },
          rawOutput: { fileName: 'src/app.ts', fileDiff },
        },
      ]),
    ];

    const change = getFileChangesByTurn(messages, new Map()).get('u1')?.[0];
    expect(change).toMatchObject({ additions: 2, deletions: 1 });
  });

  // 【補足】保存済みパッチが複数ある場合は、それぞれの行数を合計する（+1/-1 が 2 回で +2/-2）。
  it('sums line stats from multiple saved patches', () => {
    const patch = (oldText: string, newText: string) =>
      `--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1 @@\n-${oldText}\n+${newText}`;
    const messages = [
      userMessage('u1', 'edit a large file twice'),
      toolGroup('tg1', [
        {
          callId: 'edit-1',
          toolName: 'edit',
          status: 'completed',
          args: { file_path: 'src/app.ts' },
          rawOutput: {
            fileName: 'src/app.ts',
            fileDiff: patch('one', 'two'),
          },
        },
        {
          callId: 'edit-2',
          toolName: 'edit',
          status: 'completed',
          args: { file_path: 'src/app.ts' },
          rawOutput: {
            fileName: 'src/app.ts',
            fileDiff: patch('two', 'three'),
          },
        },
      ]),
    ];

    const change = getFileChangesByTurn(messages, new Map()).get('u1')?.[0];
    expect(change).toMatchObject({ additions: 2, deletions: 2 });
  });

  // 【補足】全文差分の後に部分差分が続くと最終内容が確定できないので、行数は出さずに両方の差分を保持する。
  it('keeps partial diffs after a full-content diff', () => {
    const messages = [
      userMessage('u1', 'write then edit file'),
      toolGroup('tg1', [
        {
          callId: 'write-1',
          toolName: 'write_file',
          status: 'completed',
          args: { file_path: 'src/app.ts', content: 'one\n' },
        },
        {
          callId: 'edit-1',
          toolName: 'edit',
          status: 'completed',
          args: { file_path: 'src/app.ts' },
          content: [{ type: 'diff', oldText: 'one\n', newText: 'two\n' }],
        },
      ]),
    ];

    const change = getFileChangesByTurn(messages, new Map()).get('u1')?.[0];
    expect(change?.additions).toBeUndefined();
    expect(change?.deletions).toBeUndefined();
    expect(change?.diffs).toEqual([
      { oldText: '', newText: 'one\n', fullContent: true },
      { oldText: 'one\n', newText: 'two\n' },
    ]);
  });

  // 【補足】逆に、部分差分の後に最後の全文書き込みがある場合は、その全文差分から行数を数える。
  it('uses stats from a final full-content diff after earlier partial diffs', () => {
    const messages = [
      userMessage('u1', 'edit then rewrite file'),
      toolGroup('tg1', [
        {
          callId: 'edit-1',
          toolName: 'edit',
          status: 'completed',
          args: { file_path: 'src/app.ts' },
          content: [{ type: 'diff', oldText: 'one\n', newText: 'two\n' }],
        },
        {
          callId: 'write-1',
          toolName: 'write_file',
          status: 'completed',
          args: { file_path: 'src/app.ts', content: 'two\nthree\n' },
        },
      ]),
    ];

    const change = getFileChangesByTurn(messages, new Map()).get('u1')?.[0];
    expect(change).toMatchObject({
      additions: 2,
      deletions: 0,
    });
    expect(change?.diffs).toEqual([
      { oldText: 'one\n', newText: 'two\n' },
      { oldText: '', newText: 'two\nthree\n', fullContent: true },
    ]);
  });

  // 【補足】1,001 行すべてを書き換えるような大きな全文差分でも、行数（+1001/-1001）を省略せずに出す。
  it('shows stats for large full-content diffs', () => {
    const oldContent = Array.from({ length: 1001 }, (_, index) => `${index}`)
      .join('\n')
      .concat('\n');
    const newContent = Array.from({ length: 1001 }, (_, index) => `${index}x`)
      .join('\n')
      .concat('\n');
    const messages = [
      userMessage('u1', 'edit large file'),
      toolGroup('tg1', [
        {
          callId: 'edit-1',
          toolName: 'edit',
          status: 'completed',
          args: { file_path: 'src/app.ts' },
          rawOutput: {
            originalContent: oldContent,
            newContent,
          },
        },
      ]),
    ];

    const change = getFileChangesByTurn(messages, new Map()).get('u1')?.[0];
    expect(change).toMatchObject({
      additions: 1001,
      deletions: 1001,
    });
    expect(change?.diffs).toEqual([
      { oldText: oldContent, newText: newContent, fullContent: true },
    ]);
  });

  // 【補足】2,000 行のファイルの途中に 1 行挿入しただけなら、差分アルゴリズムで +1/-0 と正確に数えること
  // （ファイルが大きいからといって全行を変更扱いにしない）。
  it('shows accurate stats for a large file with a small edit', () => {
    const oldContent = Array.from(
      { length: 2000 },
      (_, index) => `line ${index}`,
    )
      .join('\n')
      .concat('\n');
    const newContent = [
      ...oldContent.split('\n').slice(0, 1000),
      'inserted line',
      ...oldContent.split('\n').slice(1000, -1),
    ]
      .join('\n')
      .concat('\n');
    const messages = [
      userMessage('u1', 'edit large file'),
      toolGroup('tg1', [
        {
          callId: 'edit-1',
          toolName: 'edit',
          status: 'completed',
          args: { file_path: 'src/app.ts' },
          rawOutput: {
            originalContent: oldContent,
            newContent,
          },
        },
      ]),
    ];

    const change = getFileChangesByTurn(messages, new Map()).get('u1')?.[0];
    expect(change).toMatchObject({
      additions: 1,
      deletions: 0,
    });
  });

  // 【補足】互いにつながらない（別箇所の）部分差分が複数ある場合も、行数は出さずに差分を並べる。
  it('omits stats for unrelated partial diffs', () => {
    const messages = [
      userMessage('u1', 'edit file twice'),
      toolGroup('tg1', [
        {
          callId: 'edit-1',
          toolName: 'edit',
          status: 'completed',
          args: { file_path: 'src/app.ts' },
          content: [{ type: 'diff', oldText: 'one\n', newText: 'two\n' }],
        },
        {
          callId: 'edit-2',
          toolName: 'edit',
          status: 'completed',
          args: { file_path: 'src/app.ts' },
          content: [{ type: 'diff', oldText: 'three\n', newText: 'four\n' }],
        },
      ]),
    ];

    const change = getFileChangesByTurn(messages, new Map()).get('u1')?.[0];
    expect(change?.additions).toBeUndefined();
    expect(change?.deletions).toBeUndefined();
    expect(change?.diffs).toEqual([
      { oldText: 'one\n', newText: 'two\n' },
      { oldText: 'three\n', newText: 'four\n' },
    ]);
  });

  // 【補足】ファイル内容に "created new file" という文字列があっても、それを見て「新規作成」と誤判定せず、
  // 元の内容がある編集なので 'modified' とすることを確認する。
  it('does not infer created status from file content text', () => {
    const messages = [
      userMessage('u1', 'edit changelog'),
      toolGroup('tg1', [
        {
          callId: 'edit-1',
          toolName: 'edit',
          status: 'completed',
          args: { file_path: 'CHANGELOG.md' },
          rawOutput: {
            originalContent: 'old\n',
            newContent: 'created new file for the API module\n',
            returnDisplay: 'Updated CHANGELOG.md',
          },
        },
      ]),
    ];

    const change = getFileChangesByTurn(messages, new Map()).get('u1')?.[0];
    expect(change?.status).toBe('modified');
  });

  // 【補足】表示中のトランスクリプトがユーザー発話ではなくツールグループから始まる場合（履歴の途中から
  // 表示しているときなど）、そのツールグループの id を仮のターン ID として変更を失わないことを確認する。
  // 以下 2 つのテストは成果物・予約タスクについて同じことを確認する。
  it('keeps file changes when the visible transcript starts with a tool group', () => {
    const messages = [
      toolGroup('tg1', [
        {
          callId: 'edit-1',
          toolName: 'edit',
          status: 'completed',
          args: { file_path: 'src/app.ts' },
          rawOutput: {
            originalContent: 'one\n',
            newContent: 'two\n',
          },
        },
      ]),
    ];

    const changes = getFileChangesByTurn(messages, new Map()).get('tg1');
    expect(changes).toHaveLength(1);
    expect(changes?.[0]).toMatchObject({
      path: 'src/app.ts',
      status: 'modified',
    });
  });

  it('keeps artifacts when the visible transcript starts with a tool group', () => {
    const messages = [
      toolGroup('tg1', [
        {
          callId: 'record-1',
          toolName: 'record_artifact',
          status: 'completed',
          args: { workspacePath: 'reports/a.html' },
        },
      ]),
    ];
    const artifacts = [
      {
        id: 'artifact-1',
        title: 'Report',
        workspacePath: 'reports/a.html',
      },
    ] as DaemonSessionArtifact[];

    expect(getArtifactsByTurn(messages, artifacts).get('tg1')).toEqual(
      artifacts,
    );
  });

  it('keeps scheduled tasks when the visible transcript starts with a tool group', () => {
    const messages = [
      toolGroup('tg1', [
        {
          callId: 'cron-call',
          toolName: 'cron_create',
          status: 'completed',
          args: { cron: '0 9 * * *', prompt: 'standup', recurring: true },
          rawOutput: 'Scheduled cron_123 (0 9 * * *).',
        },
      ]),
    ];

    expect(getScheduledTasksByTurn(messages).get('tg1')?.[0]).toMatchObject({
      id: 'cron_123',
      title: 'standup',
    });
  });

  // 【補足】'src/a/b/c.ts' と 'evil/a/b/c.ts' のように末尾が一致するだけの別パスを、同じファイル（成果物）と
  // 判定しないこと。
  it('does not match two different relative paths by suffix', () => {
    const messages = [
      userMessage('u1', 'edit file'),
      toolGroup('tg1', [
        {
          callId: 'edit-1',
          toolName: 'edit',
          status: 'completed',
          args: { file_path: 'src/a/b/c.ts' },
          rawOutput: { diffStat: { model_added_lines: 1 } },
        },
      ]),
    ];
    const artifactsByTurn = new Map([
      [
        'u1',
        [
          { id: 'a1', workspacePath: 'evil/a/b/c.ts' },
        ] as DaemonSessionArtifact[],
      ],
    ]);

    const change = getFileChangesByTurn(messages, artifactsByTurn).get(
      'u1',
    )?.[0];
    expect(change?.isArtifact).toBe(false);
  });

  // 【補足】成果物が絶対パス、ツール引数が相対パスでも、cwd を介して同一ファイルと判定し、成果物の対応付けと
  // 変更ファイルの isArtifact 印の両方が正しくなることを確認する。
  it('matches artifact paths through the workspace cwd', () => {
    const messages = [
      userMessage('u1', 'make artifact'),
      toolGroup('tg1', [
        {
          callId: 'record-1',
          toolName: 'record_artifact',
          status: 'completed',
          args: { workspacePath: 'reports/summary.html' },
        },
        {
          callId: 'write-1',
          toolName: 'write_file',
          status: 'completed',
          args: {
            file_path: 'reports/summary.html',
            content: '<html>done</html>',
          },
        },
      ]),
    ];
    const artifacts = [
      {
        id: 'artifact-1',
        workspacePath: '/workspace/project/reports/summary.html',
      },
    ] as DaemonSessionArtifact[];

    const artifactsByTurn = getArtifactsByTurn(
      messages,
      artifacts,
      '/workspace/project',
    );
    expect(artifactsByTurn.get('u1')).toEqual(artifacts);

    const change = getFileChangesByTurn(
      messages,
      artifactsByTurn,
      '/workspace/project',
    ).get('u1')?.[0];
    expect(change).toMatchObject({
      path: 'reports/summary.html',
      isArtifact: true,
    });
  });

  // 【補足】write_file は引数 content の全文から、新規作成（'created'）・行数（+2）・全文差分を作る。
  it('extracts write_file changes from args content', () => {
    const messages = [
      userMessage('u1', 'write file'),
      toolGroup('tg1', [
        {
          callId: 'write-1',
          toolName: 'write_file',
          status: 'completed',
          args: {
            file_path: 'src/generated.ts',
            content: 'export const value = 1;\nconsole.log(value);\n',
          },
        },
      ]),
    ];

    const change = getFileChangesByTurn(messages, new Map()).get('u1')?.[0];
    expect(change).toMatchObject({
      path: 'src/generated.ts',
      status: 'created',
      additions: 2,
      deletions: 0,
    });
    expect(change?.diffs).toEqual([
      {
        oldText: '',
        newText: 'export const value = 1;\nconsole.log(value);\n',
        fullContent: true,
      },
    ]);
  });

  // 【補足】トランスクリプトに表示用のプレビュー（preview.newText）が付いていても、実際の引数 content の全文を
  // 差分に使うこと（プレビューは省略・置換されている可能性があるため）。
  it('keeps the complete write_file diff when a preview is also present', () => {
    const rawContent = 'export const value = 1;\nconsole.log(value);\n';
    const blocks: DaemonTranscriptBlock[] = [
      {
        id: 'u1',
        kind: 'user',
        text: 'write file',
        clientReceivedAt: 1,
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: 'write-block',
        kind: 'tool',
        toolCallId: 'write-1',
        toolName: 'write_file',
        title: 'Write src/generated.ts',
        status: 'completed',
        rawInput: {
          file_path: 'src/generated.ts',
          content: rawContent,
        },
        preview: {
          kind: 'file_diff',
          path: 'src/generated.ts',
          newText: 'SAFE_PREVIEW\n',
        },
        clientReceivedAt: 2,
        createdAt: 2,
        updatedAt: 2,
      },
    ];

    const messages = transcriptBlocksToDaemonMessages(blocks);
    const change = getFileChangesByTurn(messages, new Map()).get('u1')?.[0];
    expect(change).toMatchObject({
      path: 'src/generated.ts',
      additions: 2,
      deletions: 0,
    });
    expect(change?.diffs).toEqual([
      { oldText: '', newText: rawContent, fullContent: true },
    ]);
  });

  // 【補足】content が無い場合に限り、正規化された newText（path 引数とともに渡される）を全文として使う。
  it('uses normalized newText only when write_file content is unavailable', () => {
    const messages = [
      userMessage('u1', 'write from preview'),
      toolGroup('tg1', [
        {
          callId: 'write-preview',
          toolName: 'write_file',
          status: 'completed',
          args: {
            path: 'src/preview.ts',
            newText: 'preview only\n',
          },
        },
      ]),
    ];

    const change = getFileChangesByTurn(messages, new Map()).get('u1')?.[0];
    expect(change?.diffs).toEqual([
      { oldText: '', newText: 'preview only\n', fullContent: true },
    ]);
  });

  // 【補足】空文字や空白だけの内容も「無し」と扱わずに差分として保持する（'' は falsy なので取りこぼしやすい）。
  it('keeps empty and whitespace-only file contents', () => {
    const messages = [
      userMessage('u1', 'write blank files'),
      toolGroup('tg1', [
        {
          callId: 'write-empty',
          toolName: 'write_file',
          status: 'completed',
          args: {
            file_path: 'src/empty.txt',
            content: '',
          },
        },
        {
          callId: 'edit-spaces',
          toolName: 'edit',
          status: 'completed',
          args: { file_path: 'src/spaces.txt' },
          rawOutput: {
            originalContent: '',
            newContent: '   ',
          },
        },
      ]),
    ];

    const changes = getFileChangesByTurn(messages, new Map()).get('u1');
    expect(changes?.[0]?.diffs).toEqual([
      { oldText: '', newText: '', fullContent: true },
    ]);
    expect(changes?.[1]?.diffs).toEqual([
      { oldText: '', newText: '   ', fullContent: true },
    ]);
  });

  // 【補足】ここから getScheduledTasksByTurn（予約タスクの抽出）のテスト。
  // 完了した cron_create の出力（llmContent）から 'cron_123' のようなタスク ID を取り出し、プロンプトをタイトルにする。
  it('extracts completed cron_create tasks', () => {
    const messages = [
      userMessage('u1', 'schedule'),
      toolGroup('tg1', [
        {
          callId: 'cron-call',
          toolName: 'cron_create',
          status: 'completed',
          args: { cron: '0 9 * * *', prompt: 'standup', recurring: true },
          rawOutput: {
            llmContent: 'Scheduled recurring job cron_123 (0 9 * * *).',
          },
        },
      ]),
    ];

    expect(getScheduledTasksByTurn(messages).get('u1')?.[0]).toMatchObject({
      id: 'cron_123',
      title: 'standup',
    });
  });

  // 【補足】rawOutput がオブジェクトではなく文字列の場合でもタスク ID を取り出せること。
  it('extracts cron ids from string raw output', () => {
    const messages = [
      userMessage('u1', 'schedule'),
      toolGroup('tg1', [
        {
          callId: 'cron-call',
          toolName: 'cron_create',
          status: 'completed',
          args: { cron: '0 9 * * *', prompt: 'standup', recurring: true },
          rawOutput: 'Scheduled cron_123 (0 9 * * *).',
        },
      ]),
    ];

    expect(getScheduledTasksByTurn(messages).get('u1')?.[0]).toMatchObject({
      id: 'cron_123',
      title: 'standup',
    });
  });

  // 【補足】出力にタスク ID の形式が見当たらない場合は、ツール呼び出し ID（'cron-call'）を代わりの ID にする。
  it('ignores unrelated scheduled output', () => {
    const messages = [
      userMessage('u1', 'schedule'),
      toolGroup('tg1', [
        {
          callId: 'cron-call',
          toolName: 'cron_create',
          status: 'completed',
          args: { cron: '0 9 * * *', prompt: 'standup', recurring: true },
          rawOutput: {
            llmContent: 'Scheduled cleanup completed.',
          },
        },
      ]),
    ];

    expect(getScheduledTasksByTurn(messages).get('u1')?.[0]).toMatchObject({
      id: 'cron-call',
      title: 'standup',
    });
  });

  // 【補足】rawOutput の深い階層（debug.prompt 等）にある文字列からはタスク ID を拾わない（誤検出防止）。
  it('does not extract cron ids from nested raw output text', () => {
    const messages = [
      userMessage('u1', 'schedule'),
      toolGroup('tg1', [
        {
          callId: 'cron-call',
          toolName: 'cron_create',
          status: 'completed',
          args: { cron: '0 9 * * *', prompt: 'standup', recurring: true },
          rawOutput: {
            llmContent: 'Scheduled cleanup completed.',
            debug: {
              prompt: 'Scheduled recurring job cron_wrong (0 9 * * *).',
            },
          },
        },
      ]),
    ];

    expect(getScheduledTasksByTurn(messages).get('u1')?.[0]).toMatchObject({
      id: 'cron-call',
      title: 'standup',
    });
  });
});

// 【補足】enrichScheduledTasksByTurn: 作成時に記録された予約タスクに、daemon から得た現在の状態
// （liveStatus: 'active' | 'paused'）を付ける処理のテスト。永続（durable）タスクは ID そのもの、セッション内
// タスクは scheduledTaskRuntimeKey() のキー（'["session","cron",ID]' 形式の JSON 文字列）で照合する。
// 重要な設計: 最新一覧に「無い」ことはキャンセルを意味しない（実行済みの単発タスク・期限切れ・絞り込み等と
// 区別できない）ので、その場合は liveStatus を付けず作成時の記録のまま表示する。
// syntheticOnly は出力から ID が取れずツール呼び出し ID を代用したタスク、knownId/knownPaused は ID が判明したタスク。
describe('live scheduled-task labels', () => {
  const syntheticOnly = {
    id: 'tool-cron-1',
    toolCallId: 'tool-cron-1',
    title: 'poll',
    cron: '*/5 * * * *',
    prompt: 'poll build',
    recurring: true,
    durable: false,
  } as const;
  const knownId = {
    id: 'cron-known',
    toolCallId: 'tool-cron-2',
    title: 'report',
    cron: '0 9 * * *',
    prompt: 'daily report',
    recurring: true,
    durable: false,
  } as const;
  const knownPaused = {
    id: 'durable-paused',
    toolCallId: 'tool-cron-3',
    title: 'weekly report',
    cron: '0 9 * * 1',
    prompt: 'weekly report',
    recurring: true,
    durable: true,
  } as const;
  const byTurn = new Map([['turn-1', [syntheticOnly, knownId, knownPaused]]]);

  // 【補足】一覧にある 2 件には状態（active/paused）が付き、一覧に無い実行済みの単発タスク（cron-gone）は
  // 'cancelled' 等にせず liveStatus なしのままになることを確認する。'["session","wakeup",...]' のキーは
  // source（cron/wakeup）を取り違えて照合しないかを試すおとり。
  it('keeps the historical snapshot for a consumed one-shot rather than calling it cancelled', () => {
    const knownGone = { ...knownId, id: 'cron-gone', recurring: false };
    const merged = enrichScheduledTasksByTurn(
      new Map([
        ['turn-1', [knownId, knownPaused]],
        ['turn-2', [knownGone]],
      ]),
      {
        taskStatusById: new Map([
          ['["session","cron","cron-known"]', 'active'],
          ['["session","wakeup","cron-known"]', 'paused'],
          ['durable-paused', 'paused'],
        ]),
        hasLiveDurableSnapshot: true,
        hasLiveSessionSnapshot: true,
      },
    );
    expect(merged.get('turn-1')?.map((task) => task.liveStatus)).toEqual([
      'active',
      'paused',
    ]);
    expect(merged.get('turn-2')?.[0]?.liveStatus).toBeUndefined();
  });

  it('never infers cancellation from a synthetic tool-call id fallback', () => {
    const merged = enrichScheduledTasksByTurn(byTurn, {
      taskStatusById: new Map(),
      hasLiveDurableSnapshot: true,
      hasLiveSessionSnapshot: true,
    });
    // Known ids are labeled; an unidentifiable historical tool call is not.
    // ID が判明しているタスクにはラベルが付くが、識別できない過去のツール呼び出しには付けない。
    // 【補足】このテストでは状態一覧が空なので、実際には ID 判明分にもラベルは付かない。検証しているのは
    // 代用 ID のタスク（syntheticOnly）が元のオブジェクトのまま変化しないことだけ。
    expect(merged.get('turn-1')?.[0]).toEqual(syntheticOnly);
    expect(merged.get('turn-1')?.[0]).not.toHaveProperty('liveStatus');
  });

  // 【補足】永続タスクの一覧は現在のセッションに紐付くものだけに絞り込まれている場合があるため、
  // 一覧に無い永続タスクもキャンセル扱いにしない（liveStatus なし）ことを確認する。
  it('does not infer cancellation from absence in a session-filtered durable snapshot', () => {
    const unboundOrConsumed = {
      ...knownId,
      durable: true as const,
      recurring: false as const,
    };
    const merged = enrichScheduledTasksByTurn(
      new Map([['turn-unbound', [unboundOrConsumed]]]),
      {
        taskStatusById: new Map(),
        hasLiveDurableSnapshot: true,
        hasLiveSessionSnapshot: false,
      },
    );
    expect(merged.get('turn-unbound')?.[0]?.liveStatus).toBeUndefined();
  });

  // 【補足】sessionMode を指定せずに作った永続タスクは特定のセッションに紐付かない（unboundCreation: true）ので
  // その印を付け、sessionMode: 'current' の永続タスクやセッション限定タスク（durable: false）には付けない。
  it('marks default durable cron_create cards as unboundCreation and omits the flag for current-session or session-only tasks', () => {
    const messages = [
      userMessage('u-cron', 'schedule tasks'),
      toolGroup('tg-cron', [
        {
          callId: 'call-default-durable',
          toolName: 'cron_create',
          status: 'completed',
          args: { cron: '0 9 * * *', prompt: 'default durable', durable: true },
          rawOutput: { returnDisplay: 'Created durable job abc12345' },
        },
        {
          callId: 'call-current-durable',
          toolName: 'cron_create',
          status: 'completed',
          args: {
            cron: '0 10 * * *',
            prompt: 'current durable',
            durable: true,
            sessionMode: 'current',
          },
          rawOutput: { returnDisplay: 'Created durable job def67890' },
        },
        {
          callId: 'call-session-only',
          toolName: 'cron_create',
          status: 'completed',
          args: { cron: '*/5 * * * *', prompt: 'session only', durable: false },
          rawOutput: { returnDisplay: 'Created session job ghi11111' },
        },
      ]),
    ];

    const byTurn = getScheduledTasksByTurn(messages).get('u-cron') ?? [];
    expect(byTurn).toHaveLength(3);
    expect(byTurn[0]?.unboundCreation).toBe(true);
    expect(byTurn[1]?.unboundCreation).toBeUndefined();
    expect(byTurn[2]?.unboundCreation).toBeUndefined();
  });
});
