/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: toolDisplayProjection.ts の projectToolCallDisplay() の単体テスト。
// projectToolCallDisplay() は、ツール呼び出し（toolUse: 名前・入力）、記録済みの結果（toolResult）、
// 実行中の状態（runtime: 状態・ライブ出力・開始時刻など）を受け取り、画面に描画する IndividualToolCallDisplay
// （状態・説明・結果表示 resultDisplay など）に「射影（projection）」する関数。
// 呼び出し元は hooks/toolMapping.ts・hooks/useRuntimeProjection.ts・utils/toolResultProjection.ts など。
// 実行中の表示だけでなく、セッションを再開（resume）したとき保存済みの結果から表示を復元するのにも使われるため、
// 「保存形式（persisted toolUseResult）から正しく復元できるか」のケースが多い。
// 用語: toolResult.content はモデルに返す本文、toolResult.toolUseResult はツール固有の構造化された結果（表示用）。
// CodeMode は、モデルが書いたスクリプトの中から複数のツールを呼ぶ仕組みで、子呼び出し（calls/children）の一覧を表示する。

import { describe, expect, it } from 'vitest';
import {
  BASH_OUTPUT_TOOL_NAME,
  buildToolStatusResult,
  CoreToolCallStatus,
  EDIT_TOOL_NAME,
  EXIT_PLAN_MODE_TOOL_NAME,
  IMAGE_SEARCH_TOOL_NAME,
  READ_FILE_TOOL_NAME,
  REJECT_MESSAGE,
  SHELL_TOOL_NAME,
  POWERSHELL_TOOL_NAME,
  TASK_STOP_TOOL_NAME,
  WRITE_FILE_TOOL_NAME,
} from '@qwen-code/core';
import { projectToolCallDisplay } from './toolDisplayProjection.js';

describe('projectToolCallDisplay', () => {
  // 【補足】CodeMode の子呼び出しのうち、kind: 'business'（コマンドが非ゼロ終了しただけの「業務上の結果」）は
  // ツール失敗ではないので Success とし、エラー文は notice（お知らせ）として表示すること。
  // displayStatus（承認待ちなど）があればそれを優先し、totalCalls も保持する。
  // 結果全体に "error": キーが残らないこと（エラー扱いの表示にならないこと）も確認する。
  it('restores accepted legacy Bash exits as notices and preserves receipt counts and display state', () => {
    const display = projectToolCallDisplay({
      toolUse: { id: 'poll', name: 'CodeMode', input: {} },
      toolResult: {
        isError: false,
        toolUseResult: {
          type: 'code_mode',
          totalCalls: 5,
          callsMode: 'delta',
          calls: [
            {
              callId: 'bash',
              name: 'Bash',
              status: 'error',
              kind: 'business',
              error: 'Bash exited with code 1',
            },
            {
              callId: 'read',
              name: 'Read',
              status: 'pending',
              displayStatus: CoreToolCallStatus.AwaitingApproval,
            },
          ],
        },
      },
    });
    expect(display.resultDisplay).toMatchObject({
      totalCalls: 5,
      children: [
        {
          status: CoreToolCallStatus.Success,
          notice: 'Bash exited with code 1',
        },
        { status: CoreToolCallStatus.AwaitingApproval },
      ],
    });
    expect(JSON.stringify(display.resultDisplay)).not.toContain('"error":');
  });
  // 【補足】isError: true の結果に対する最終状態の決め方。runtime の状態が無い・Success・Error なら Error に、
  // Cancelled や Executing はそのまま維持する（ハンドラーが完了してもペイロード付きで失敗を報告する場合があるため）。
  it.each([
    [undefined, CoreToolCallStatus.Error],
    [CoreToolCallStatus.Success, CoreToolCallStatus.Error],
    [CoreToolCallStatus.Error, CoreToolCallStatus.Error],
    [CoreToolCallStatus.Cancelled, CoreToolCallStatus.Cancelled],
    [CoreToolCallStatus.Executing, CoreToolCallStatus.Executing],
  ])(
    'projects semantic failures with runtime status %s as %s',
    (status, expected) => {
      const display = projectToolCallDisplay({
        toolUse: { id: 'failed', name: 'CodeMode', input: {} },
        toolResult: { isError: true },
        runtime: { status },
      });
      expect(display.status).toBe(expected);
    },
  );
  // 【補足】CodeMode のスクリプトがツール検索（toolSearch）を行い、その候補一覧と出力が同じ内容なら（coversOutput: true）、
  // 出力を summary に重複表示せず空にすること。coversOutput が無ければ出力をそのまま summary に出す。
  it('restores search candidates in place of an output they already show', () => {
    const matches = [{ name: 'mcp__docs__lookup', about: 'Look up a page.', input: '{ title: string; }' }];
    const restore = (coversOutput?: boolean) =>
      projectToolCallDisplay({
        toolUse: { id: 'code', name: 'CodeMode', input: { code: 'return 1' } },
        toolResult: {
          isError: false,
          toolUseResult: {
            type: 'code_mode',
            status: 'completed',
            output: JSON.stringify(matches),
            totalCalls: 0,
            calls: [],
            toolSearch: { count: 3, matches, ...(coversOutput ? { coversOutput } : {}) },
          },
        },
      }).resultDisplay;
    expect(restore(true)).toMatchObject({
      toolSearch: { count: 3, matches, coversOutput: true },
      summary: '',
    });
    expect(restore()).toMatchObject({ summary: JSON.stringify(matches) });
  });
  // 【補足】保存済みの CodeMode 結果から表示を復元する。スクリプト（ここでは無限ループ）を再実行せず、記録された結果だけを使うこと。
  // 子呼び出しの状態変換（cancelled→Cancelled, completed→Success, error→Error）、filePath から args への復元、
  // summary が「エラー + 部分出力 + 切り詰め表示」の順で組み立てられることを確認する。
  it('restores CodeMode output and child summaries without executing the script', () => {
    const display = projectToolCallDisplay({
      toolUse: {
        id: 'code',
        name: 'CodeMode',
        input: { code: 'while(true) {}' },
      },
      toolResult: {
        isError: true,
        content: 'model-only text',
        toolUseResult: {
          type: 'code_mode',
          status: 'cancelled',
          output: 'partial output',
          truncated: true,
          error: 'User rejected',
          calls: [
            {
              callId: 'w',
              name: 'Write',
              status: 'cancelled',
              filePath: 'a.txt',
            },
            { callId: 'r', name: 'Read', status: 'completed' },
            { callId: 'e', name: 'Grep', status: 'error', error: 'bad regex' },
          ],
        },
      },
    });
    expect(display.resultDisplay).toEqual({
      isCodeModeDisplay: true,
      status: 'cancelled',
      children: [
        {
          callId: 'w',
          name: 'Write',
          args: { file_path: 'a.txt' },
          status: CoreToolCallStatus.Cancelled,
        },
        {
          callId: 'r',
          name: 'Read',
          args: {},
          status: CoreToolCallStatus.Success,
        },
        {
          callId: 'e',
          name: 'Grep',
          args: {},
          status: CoreToolCallStatus.Error,
          error: 'bad regex',
        },
      ],
      summary: 'User rejected\npartial output\n[Output truncated]',
    });
  });

  // 【補足】新形式の args（引数のプレビュー）があれば、旧形式の filePath より優先すること。
  // argsTruncated（引数が長すぎて切り詰めた印）も引き継ぐ。
  it('projects CodeMode parameter previews while preferring them over legacy file paths', () => {
    const display = projectToolCallDisplay({
      toolUse: { id: 'code', name: 'CodeMode', input: {} },
      toolResult: {
        isError: false,
        toolUseResult: {
          type: 'code_mode',
          status: 'completed',
          calls: [
            {
              callId: 'r',
              name: 'Read',
              status: 'completed',
              filePath: 'old.ts',
              args: { file_path: 'actual.ts', offset: 2, limit: 3 },
            },
            {
              callId: 'b',
              name: 'Bash',
              status: 'completed',
              args: { command: 'echo long…' },
              argsTruncated: true,
            },
          ],
        },
      },
    });
    expect(display.resultDisplay).toMatchObject({
      children: [
        { name: 'Read', args: { file_path: 'actual.ts', offset: 2, limit: 3 } },
        { name: 'Bash', args: { command: 'echo long…' }, argsTruncated: true },
      ],
    });
  });

  // 【補足】args が不正な値（undefined・null・文字列・配列）なら、旧形式の filePath から args を作ること。
  it.each([undefined, null, 'invalid', []])(
    'falls back to legacy CodeMode paths for invalid args %j',
    (args) => {
      const display = projectToolCallDisplay({
        toolUse: { id: 'code', name: 'CodeMode', input: {} },
        toolResult: {
          isError: false,
          toolUseResult: {
            type: 'code_mode',
            status: 'completed',
            calls: [
              { name: 'Read', status: 'completed', filePath: 'a.ts', args },
            ],
          },
        },
      });
      expect(display.resultDisplay).toMatchObject({
        children: [{ args: { file_path: 'a.ts' } }],
      });
    },
  );

  // 【補足】同じセッション内で生成された CodeMode 表示オブジェクト（子の結果付き）は、再構築せずそのまま（参照一致で）使うこと。
  it('prefers the in-session CodeMode display carrying child results', () => {
    const live = {
      isCodeModeDisplay: true as const,
      children: [
        {
          callId: 'c',
          name: 'Read',
          args: { file_path: 'a.ts' },
          status: CoreToolCallStatus.Success,
          resultDisplay: 'Read 3 lines',
        },
      ],
      summary: 'completed: 1 tool calls\nok',
    };
    const display = projectToolCallDisplay({
      toolUse: { id: 'code', name: 'CodeMode', input: {} },
      toolResult: { isError: false, toolUseResult: live },
    });
    expect(display.resultDisplay).toBe(live);
  });
  // 【補足】実行中のシェルは、ライブ出力の末尾（tail）を結果表示に、総バイト数・総行数を進捗表示（shellProgress）に分けること。
  it.each([undefined, 0, 100])('preserves live output with totalLines=%s', (totalLines) => {
    const display = projectToolCallDisplay({
      toolUse: { id: 'live-bash', name: SHELL_TOOL_NAME, input: {} },
      runtime: {
        status: CoreToolCallStatus.Executing,
        liveOutput: { isShellLiveOutput: true, output: 'tail', totalBytes: 1024, totalLines },
      },
    });
    expect(display.resultDisplay).toBe('tail');
    expect(display.shellProgress).toEqual({ totalBytes: 1024, totalLines });
  });

  // 【補足】モデルの応答が拒否（refusal）で終わり、ツールの実行結果が確認できなかった場合の「状態不明」表示。
  // モデル向けの回復指示（content）ではなく、ユーザー向けの汎用ペイロードを表示すること。
  it.each([SHELL_TOOL_NAME, 'mcp__demo__do_thing'])(
    'keeps the generic unknown-execution payload for %s',
    (toolName) => {
      const unknownResult = {
        summary: 'Tool execution status unknown',
        payload:
          'The model response ended in refusal before the tool result could be confirmed.',
      };
      const display = projectToolCallDisplay({
        toolUse: {
          id: 'tool-unknown',
          name: toolName,
          input: {},
        },
        toolResult: {
          isError: true,
          content: 'model-only recovery guidance',
          toolUseResult: unknownResult,
        },
      });

      expect(display.resultDisplay).toEqual(unknownResult);
      expect(display.resultDisplay).not.toBe('model-only recovery guidance');
    },
  );

  // 【補足】ユーザーが MCP ツールの実行を拒否した場合、モデル向けの REJECT_MESSAGE ではなく、状態の要約（'User rejected.'）を表示すること。
  it('keeps the status summary for a denied MCP tool call', () => {
    const display = projectToolCallDisplay({
      toolUse: {
        id: 'tool-mcp-denied',
        name: 'mcp__demo__do_thing',
        input: {},
      },
      toolResult: {
        isError: true,
        content: REJECT_MESSAGE,
        toolUseResult: buildToolStatusResult('denied', 'User rejected.'),
      },
    });

    expect(display.resultDisplay).toBe('User rejected.');
  });

  // 【補足】MCP ツールの結果（テキストと画像のブロック配列）を再開時に表示するとき、画像は '[Image]' に置き換え、
  // base64 の生データを画面に出さないこと（巨大な文字列で画面が埋まるのを防ぐ）。
  it('renders a resumed MCP semantic block array without exposing base64', () => {
    const display = projectToolCallDisplay({
      toolUse: {
        id: 'tool-mcp',
        name: 'mcp__demo__render_app',
        input: {},
      },
      toolResult: {
        isError: false,
        toolUseResult: [
          { type: 'text', text: 'app payload' },
          {
            type: 'image',
            source: {
              type: 'base64',
              media_type: 'image/png',
              data: 'SECRET_BASE64',
            },
          },
        ],
      },
    });

    expect(display.resultDisplay).toBe('app payload\n[Image]');
    expect(display.resultDisplay).not.toContain('SECRET_BASE64');
  });

  // 【補足】TaskStop ツール（バックグラウンドタスクの停止）は、説明に入力 JSON をそのまま出さず 'Stopping task <id>' と表示し、
  // エラー時はエラー本文を表示すること。
  it('projects TaskStop without exposing raw JSON and preserves errors', () => {
    const display = projectToolCallDisplay({
      toolUse: {
        id: 'tool-stop',
        name: TASK_STOP_TOOL_NAME,
        input: { task_id: 'lin' },
      },
      toolResult: {
        isError: true,
        content: 'No task found with ID: lin',
      },
    });

    expect(display.name).toBe(TASK_STOP_TOOL_NAME);
    expect(display.description).toBe('Stopping task lin');
    expect(display.description).not.toContain('{');
    expect(display.resultDisplay).toBe('No task found with ID: lin');
  });

  // 【補足】成功時は詳細なメッセージではなく簡潔な 'Task stopped successfully' を表示すること。
  it('projects a concise TaskStop success summary', () => {
    const display = projectToolCallDisplay({
      toolUse: {
        id: 'tool-stop-success',
        name: TASK_STOP_TOOL_NAME,
        input: { task_id: 'b-123' },
      },
      toolResult: {
        isError: false,
        toolUseResult: {
          message: 'Successfully stopped task: b-123 (node server.js)',
          task_id: 'b-123',
          task_type: 'local_bash',
          command: 'node server.js',
        },
      },
    });

    expect(display.resultDisplay).toBe('Task stopped successfully');
  });

  // 【補足】成功結果の形が不正（task_id / task_type が無い・空・文字列でない）なら、成功と誤表示せず何も表示しないこと。
  it.each([
    ['missing task_id', { task_type: 'local_bash' }],
    ['empty task_id', { task_id: '', task_type: 'local_bash' }],
    ['non-string task_id', { task_id: 123, task_type: 'local_bash' }],
    ['missing task_type', { task_id: 'b-123' }],
    ['empty task_type', { task_id: 'b-123', task_type: '' }],
    ['non-string task_type', { task_id: 'b-123', task_type: 123 }],
  ])('does not report TaskStop success for %s', (_label, toolUseResult) => {
    const display = projectToolCallDisplay({
      toolUse: {
        id: 'tool-stop-malformed',
        name: TASK_STOP_TOOL_NAME,
        input: { task_id: 'b-123' },
      },
      toolResult: {
        isError: false,
        toolUseResult,
      },
    });

    expect(display.resultDisplay).toBeUndefined();
  });

  // 【補足】PowerShell ツールの保存済み結果から表示を復元する各パターン:
  // 終了コードの解釈文（grep の「一致なし」など）、stdout + stderr の連結、stderr のみ、出力なしの終了コード表示、
  // バックグラウンド実行（モデルの判断・ユーザーの手動操作・タイムアウト）ごとの案内文とタスク ID。
  it.each([
    [
      {
        stdout: '',
        stderr: '',
        exitCode: 1,
        returnCodeInterpretation: 'No matches found',
        isError: false,
      },
      'No matches found',
    ],
    [
      { stdout: '中文 output', stderr: 'diagnostic', exitCode: 1 },
      '中文 output\ndiagnostic',
    ],
    [{ stdout: '', stderr: 'spawn ENOENT', exitCode: 1 }, 'spawn ENOENT'],
    [{ stdout: '', stderr: '', exitCode: 7 }, 'Command exited with code: 7'],
    [
      { pid: 1234, backgroundTaskId: 'b-stable', stdout: '', stderr: '' },
      'Command is running in background (ID: b-stable). Use /tasks to view.',
    ],
    [
      { pid: 1234, backgroundTaskId: 'b-stable', backgroundedByUser: true },
      'Command was manually moved to background by the user (ID: b-stable). Use /tasks to view.',
    ],
    [
      { pid: 1234, backgroundTaskId: 'b-stable', timedOutAfterMs: 1000 },
      'Command exceeded its timeout and was moved to background (ID: b-stable). Use /tasks to view.',
    ],
  ])(
    'restores PowerShell output and task identity from persisted results: %j',
    (toolUseResult, expected) => {
      const display = projectToolCallDisplay({
        toolUse: {
          id: 'ps-call',
          name: POWERSHELL_TOOL_NAME,
          input: { command: 'Write-Output hello' },
        },
        toolResult: { isError: false, toolUseResult },
      });
      expect(display.resultDisplay).toBe(expected);
    },
  );

  // 【補足】バックグラウンドに移った理由が何であっても、タスク ID と出力（stdout/stderr）の両方を表示すること。
  it.each(['model', 'user', 'timeout'])(
    'retains background identity alongside PowerShell output: %s',
    (backgroundReason) => {
      const display = projectToolCallDisplay({
        toolUse: {
          id: 'ps-background',
          name: POWERSHELL_TOOL_NAME,
          input: { command: 'Write-Output hello' },
        },
        toolResult: {
          isError: false,
          toolUseResult: {
            backgroundTaskId: 'b12345678',
            backgroundReason,
            stdout: 'hello',
            stderr: 'diagnostic',
          },
        },
      });
      expect(display.resultDisplay).toContain('b12345678');
      expect(display.resultDisplay).toContain('hello');
      expect(display.resultDisplay).toContain('diagnostic');
    },
  );
  // 【補足】実行中でライブ出力がまだ無くても、開始時刻（startedAt）を表示用に渡すこと（経過時間の表示に使う）。
  it('projects a stable execution start time without requiring live output', () => {
    const display = projectToolCallDisplay({
      toolUse: {
        id: 'tool-1',
        name: SHELL_TOOL_NAME,
        input: { command: 'sleep 30' },
      },
      runtime: {
        status: CoreToolCallStatus.Executing,
        startedAt: 123456,
      },
    });

    expect(display.startedAt).toBe(123456);
    expect(display.resultDisplay).toBeUndefined();
  });

  // 【補足】Bash がタイムアウトで強制終了された場合、runtime の状態が Success でも Error として扱い、
  // 理由（タイムアウト時間は ms または s に整形、不明なら時間なし）を部分出力の前に表示すること。
  it.each([
    {
      stdout: 'partial output',
      timeoutMs: 100,
      reason: 'Command timed out after 100ms and was terminated.',
    },
    {
      stdout: '',
      timeoutMs: 1500,
      reason: 'Command timed out after 1.5s and was terminated.',
    },
    {
      stdout: 'partial output',
      timeoutMs: undefined,
      reason: 'Command timed out and was terminated.',
    },
  ])(
    'projects Bash timeout failure with its reason: $reason',
    ({ stdout, timeoutMs, reason }) => {
      const display = projectToolCallDisplay({
        toolUse: {
          id: 'timeout',
          name: SHELL_TOOL_NAME,
          input: { command: 'sleep 30' },
        },
        toolResult: {
          isError: true,
          toolUseResult: {
            kind: 'cancelled',
            stdout,
            stderr: '',
            timedOut: true,
            timeoutMs,
            isError: true,
          },
        },
        runtime: { status: CoreToolCallStatus.Success },
      });
      expect(display.status).toBe(CoreToolCallStatus.Error);
      expect(display.resultDisplay).toBe(
        stdout ? `${reason}\n${stdout}` : reason,
      );
    },
  );

  // 【補足】出力ファイルが上限（5GB）を超えて強制終了された場合、その理由を部分出力の前に表示し Error にすること。
  it('projects the output-cap reason before partial Bash output', () => {
    const display = projectToolCallDisplay({
      toolUse: {
        id: 'tool-output-cap',
        name: SHELL_TOOL_NAME,
        input: { command: 'yes' },
      },
      toolResult: {
        isError: true,
        toolUseResult: {
          kind: 'cancelled',
          stdout: 'y\ny\ny',
          stderr: '',
          timedOut: false,
          outputLimitExceeded: true,
        },
      },
    });

    expect(display.resultDisplay).toBe(
      'Command killed: output file exceeded 5GB.\ny\ny\ny',
    );
    expect(display.status).toBe(CoreToolCallStatus.Error);
  });

  // 【補足】出力が空でも上限超過の理由だけは表示すること。
  it('projects the output-cap reason when Bash produced no output', () => {
    const display = projectToolCallDisplay({
      toolUse: {
        id: 'tool-output-cap-empty',
        name: SHELL_TOOL_NAME,
        input: { command: 'noisy-command' },
      },
      toolResult: {
        isError: false,
        toolUseResult: {
          kind: 'cancelled',
          stdout: '',
          stderr: '',
          timedOut: false,
          outputLimitExceeded: true,
        },
      },
    });

    expect(display.resultDisplay).toBe(
      'Command killed: output file exceeded 5GB.',
    );
  });

  // 【補足】ExitPlanMode（プランモードを抜けて実装を始めるかの承認）が却下された場合、ユーザーのフィードバックを表示すること。
  // 以下 3 件で 却下＋フィードバックあり／却下＋フィードバックなし／承認（プランファイルのパス表示）を確認する。
  it('projects rejected ExitPlanMode feedback from persisted toolUseResult', () => {
    const display = projectToolCallDisplay({
      toolUse: {
        id: 'tool-1',
        name: EXIT_PLAN_MODE_TOOL_NAME,
        input: {},
      },
      toolResult: {
        isError: false,
        toolUseResult: {
          plan: '# Plan',
          isAgent: false,
          status: 'rejected',
          filePath: '/tmp/plan.md',
          feedback: 'Add tests',
        },
      },
    });

    expect(display.resultDisplay).toBe('Feedback: Add tests');
  });

  it('projects rejected ExitPlanMode without feedback from persisted toolUseResult', () => {
    const display = projectToolCallDisplay({
      toolUse: {
        id: 'tool-1',
        name: EXIT_PLAN_MODE_TOOL_NAME,
        input: {},
      },
      toolResult: {
        isError: false,
        toolUseResult: {
          plan: '# Plan',
          isAgent: false,
          status: 'rejected',
          filePath: '/tmp/plan.md',
        },
      },
    });

    expect(display.resultDisplay).toBe('Rejected (no feedback)');
  });

  it('projects approved ExitPlanMode from persisted toolUseResult', () => {
    const display = projectToolCallDisplay({
      toolUse: {
        id: 'tool-1',
        name: EXIT_PLAN_MODE_TOOL_NAME,
        input: {},
      },
      toolResult: {
        isError: false,
        toolUseResult: {
          plan: null,
          isAgent: false,
          status: 'approved',
          filePath: '/tmp/plan.md',
        },
      },
    });

    expect(display.resultDisplay).toBe('Plan approved: /tmp/plan.md');
  });

  // 【補足】Windows 形式のパス（バックスラッシュ区切り）でも、ファイル名部分（file.ts）を正しく取り出すこと。
  // Linux/macOS 上で Windows のセッション記録を再開する場合などに必要。
  it('projects WriteFile file names from Windows-style persisted paths', () => {
    const display = projectToolCallDisplay({
      toolUse: {
        id: 'tool-1',
        name: WRITE_FILE_TOOL_NAME,
        input: {},
      },
      toolResult: {
        isError: false,
        toolUseResult: {
          type: 'update',
          filePath: 'C:\\workspace\\src\\file.ts',
          content: 'new',
          structuredPatch: [],
          originalFile: 'old',
        },
      },
    });

    expect(display.resultDisplay).toMatchObject({
      fileName: 'file.ts',
      filePath: 'C:\\workspace\\src\\file.ts',
    });
  });

  it('projects Edit file names from Windows-style persisted paths', () => {
    const display = projectToolCallDisplay({
      toolUse: {
        id: 'tool-1',
        name: EDIT_TOOL_NAME,
        input: {},
      },
      toolResult: {
        isError: false,
        toolUseResult: {
          filePath: 'C:\\workspace\\src\\file.ts',
          oldString: 'old',
          newString: 'new',
          originalFile: 'old',
          structuredPatch: [],
          userModified: false,
          replaceAll: false,
        },
      },
    });

    expect(display.resultDisplay).toMatchObject({
      fileName: 'file.ts',
      filePath: 'C:\\workspace\\src\\file.ts',
    });
  });

  // 【補足】ファイル全体の内容を含まない簡易形式の Edit 結果（diff と追加/削除行数のみ）からも表示を作り、
  // contentOmitted: true で「内容は省略」と示すこと。
  it('renders compact persisted file results without full file contents', () => {
    const display = projectToolCallDisplay({
      toolUse: {
        id: 'tool-compact-edit',
        name: EDIT_TOOL_NAME,
        input: {},
      },
      toolResult: {
        isError: false,
        toolUseResult: {
          success: true,
          file_path: 'C:\\workspace\\src\\file.ts',
          diff: '@@ -1,1 +1,1 @@\n-old\n+new\n',
          additions: 1,
          deletions: 1,
        },
      },
    });

    expect(display.resultDisplay).toMatchObject({
      fileName: 'file.ts',
      filePath: 'C:\\workspace\\src\\file.ts',
      fileDiff: '@@ -1,1 +1,1 @@\n-old\n+new\n',
      contentOmitted: true,
      diffStat: {
        model_added_lines: 1,
        model_removed_lines: 1,
      },
    });
  });

  // 【補足】画像検索ツールの説明文と、件数入りの結果要約を表示すること。
  it('projects ImageSearch result summaries from persisted toolUseResult', () => {
    const display = projectToolCallDisplay({
      toolUse: {
        id: 'tool-1',
        name: IMAGE_SEARCH_TOOL_NAME,
        input: { query: 'sunset beach' },
      },
      toolResult: {
        isError: false,
        toolUseResult: {
          query: 'sunset beach',
          results: [{ imageUrl: 'https://example.com/image.jpg' }],
          durationSeconds: 0.1,
          requestId: 'request-123',
        },
      },
    });

    expect(display.description).toBe('Searching images for: "sunset beach"');
    expect(display.resultDisplay).toBe(
      'Image search for "sunset beach" returned (1 results).',
    );
  });

  // 【補足】PTY（疑似端末。対話的なプログラムを動かすモード）の Bash 結果は、見出し（pid・画面サイズ・状態）、
  // コマンド、画面内容を表示し、Markdown として描画しない（コードフェンス ``` で囲まない）こと。
  it('projects Bash PTY screen content from persisted shell result', () => {
    const display = projectToolCallDisplay({
      toolUse: {
        id: 'tool-1',
        name: SHELL_TOOL_NAME,
        input: { command: 'node -i', pty: true },
      },
      toolResult: {
        isError: false,
        toolUseResult: {
          kind: 'bash_pty',
          action: 'open',
          pty: true,
          pid: 12345,
          command: 'node -i',
          cwd: '/workspace',
          cols: 80,
          rows: 20,
          alive: true,
          screen: '> 1+1\n2\n>',
          timestamp: 1,
        },
      },
    });

    expect(display.resultDisplay).toContain(
      'Bash PTY open (pid=12345, 80x20, running)',
    );
    expect(display.resultDisplay).toContain('command: node -i');
    expect(display.resultDisplay).toContain('> 1+1\n2\n>');
    expect(display.resultDisplay).not.toContain('```');
    expect(display.renderOutputAsMarkdown).toBe(false);
  });

  // 【補足】Read ツールでファイル全体を読んだ場合は内容ではなく 'Read 3 lines' のような要約を表示すること。
  it('projects full text Read results as a visible summary', () => {
    const display = projectToolCallDisplay({
      toolUse: {
        id: 'tool-1',
        name: READ_FILE_TOOL_NAME,
        input: { file_path: '/tmp/example.ts' },
      },
      toolResult: {
        isError: false,
        toolUseResult: {
          type: 'text',
          file: {
            filePath: '/tmp/example.ts',
            content: 'one\ntwo\nthree',
            startLine: 1,
            numLines: 3,
            totalLines: 3,
          },
        },
      },
    });

    expect(display.resultDisplay).toBe('Read 3 lines');
  });

  // 【補足】一部だけ読んだ場合は読んだ行範囲と総行数（'Read lines 2-3 of 5'）を表示すること。
  it('projects partial text Read results with line range', () => {
    const display = projectToolCallDisplay({
      toolUse: {
        id: 'tool-1',
        name: READ_FILE_TOOL_NAME,
        input: { file_path: '/tmp/example.ts', offset: 2, limit: 2 },
      },
      toolResult: {
        isError: false,
        toolUseResult: {
          type: 'text',
          file: {
            filePath: '/tmp/example.ts',
            content: 'two\nthree',
            startLine: 2,
            numLines: 2,
            totalLines: 5,
          },
        },
      },
    });

    expect(display.resultDisplay).toBe('Read lines 2-3 of 5');
  });

  // 【補足】BashOutput ツールで PTY に入力を送った結果は、入力のプレビューと画面内容を表示すること。
  it('projects Bash PTY input preview and screen content', () => {
    const display = projectToolCallDisplay({
      toolUse: {
        id: 'tool-1',
        name: BASH_OUTPUT_TOOL_NAME,
        input: { pid: 12345 },
      },
      toolResult: {
        isError: false,
        toolUseResult: {
          kind: 'bash_pty',
          action: 'input',
          pty: true,
          pid: 12345,
          input_preview: '1+1<Enter>',
          cols: 80,
          rows: 20,
          alive: true,
          screen: '> 1+1\n2\n>',
          timestamp: 1,
        },
      },
    });

    expect(display.resultDisplay).toContain('Bash PTY input');
    expect(display.resultDisplay).toContain('input: 1+1<Enter>');
    expect(display.resultDisplay).toContain('2');
    expect(display.renderOutputAsMarkdown).toBe(false);
  });

  // 【補足】BashOutput ツールの raw モードでは、出力ファイルのパスと内容をそのまま表示すること。
  it('projects raw Bash output file content', () => {
    const display = projectToolCallDisplay({
      toolUse: {
        id: 'tool-1',
        name: BASH_OUTPUT_TOOL_NAME,
        input: { pid: 12345, mode: 'raw' },
      },
      toolResult: {
        isError: false,
        toolUseResult: {
          kind: 'bash_output',
          action: 'output',
          pty: false,
          pid: 12345,
          output_path: '/tmp/12345.output',
          stdout: 'line 1\nline 2',
          timestamp: 1,
        },
      },
    });

    expect(display.resultDisplay).toContain('Bash output (pid=12345)');
    expect(display.resultDisplay).toContain('output: /tmp/12345.output');
    expect(display.resultDisplay).toContain('line 1\nline 2');
    expect(display.renderOutputAsMarkdown).toBe(false);
  });
});
