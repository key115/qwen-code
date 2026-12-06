/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { PassThrough } from 'node:stream';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as core from '@qwen-code/core';
import {
  type Config,
  type SDKMessage,
  OutputFormat,
  runLogger,
} from '@qwen-code/core';
import { ReadFileTool } from '../../../core/src/tools/read-file.js';
import { createToolFileStateCache } from '../../../core/src/utils/fileStateCache.js';
import { initializeShellSession } from '../../../core/src/utils/Shell.js';
import { ToolFailureLog } from './toolFailureLog.js';
import {
  HeadlessSession,
  type HeadlessSessionParams,
} from './headlessSession.js';

// 【補足】このファイルの役割: ./toolFailureLog.ts の ToolFailureLog と、それを組み込んだ
// HeadlessSession（./headlessSession.ts）のテスト。
// ToolFailureLog はヘッドレス実行中の SDK メッセージを観察し、失敗したツール実行
// （tool_result の is_error: true）を "Error executing tool <名前>: <内容>" として runLogger.warn に記録する。
// tool_result には tool_use_id しか無いので、先に来た tool_use から id → ツール名の対応表を作る。
// 検証観点:
// - メインエージェントとサブエージェント（parent_tool_use_id 単位）で同じ ID が衝突しない
// - バックグラウンドタスクの状態はターンをまたいで保持し、タスク終了時に解放する
// - 重複結果の抑止、名前不明時の表示、結果内容の整形
// - 実際の ReadFileTool の失敗が headless ホスト経由で記録され、stdout / stderr を汚さない
// テスト内の log['childScopes'] などは private フィールドをブラケット記法で覗いて、
// メモリが解放されたか（Map / Set のサイズ）を確認している。

// 【補足】以下 3 つは SDK メッセージを組み立てるヘルパー:
// toolUse = assistant のツール呼び出し、toolResult = user ロールのツール結果（既定で失敗）、
// childMessage = サブエージェント由来であることを示す parent_tool_use_id を付ける。
function toolUse(id: string, name: string): SDKMessage {
  return {
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [{ type: 'tool_use', id, name, input: {} }],
    },
    session_id: 'session-1',
    uuid: `assistant-${id}`,
  } as SDKMessage;
}

function toolResult(id: string, content: unknown, isError = true): SDKMessage {
  return {
    type: 'user',
    message: {
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: id, content, is_error: isError },
      ],
    },
    session_id: 'session-1',
    uuid: `user-${id}`,
  } as SDKMessage;
}

function childMessage(message: SDKMessage, parentId = 'agent-1'): SDKMessage {
  return { ...message, parent_tool_use_id: parentId } as SDKMessage;
}

// 【補足】runLogger.warn の出力を抑止しつつ、呼び出し内容を記録するスパイ。
function spyOnWarn() {
  return vi.spyOn(runLogger, 'warn').mockImplementation(() => {});
}

function createSession(outputFormat = OutputFormat.TEXT) {
  const session = new HeadlessSession({
    settings: { merged: {} },
    cliArgs: { outputFormat },
    threadManager: {},
    workspaceRoot: '/workspace',
  } as unknown as HeadlessSessionParams);
  session['openedSessionId'] = 'session-1';
  return session;
}

afterEach(() => vi.restoreAllMocks());

describe('ToolFailureLog', () => {
  // 【補足】同じ tool_use_id 'same-id' がメイン（Read）・agent-1（Bash）・agent-2（Grep）で使われても、
  // スコープが分かれているので、それぞれの結果に正しいツール名が付く。
  it('isolates equal tool IDs in the main agent and different subagents', () => {
    const warn = spyOnWarn();
    const log = new ToolFailureLog();
    log.observe(toolUse('same-id', 'Read'));
    log.observe(childMessage(toolUse('same-id', 'Bash')));
    log.observe(childMessage(toolUse('same-id', 'Grep'), 'agent-2'));
    log.observe(childMessage(toolResult('same-id', 'bash failed')));
    log.observe(toolResult('same-id', 'read failed'));
    log.observe(childMessage(toolResult('same-id', 'grep failed'), 'agent-2'));
    expect(warn.mock.calls).toEqual([
      ['Error executing tool Bash: bash failed'],
      ['Error executing tool Read: read failed'],
      ['Error executing tool Grep: grep failed'],
    ]);
  });

  // 【補足】メインのターン終了（clearTurn）後も、サブエージェント側の対応表と処理済み集合は残る。
  // そのため、ターン後に届いた Read の失敗は名前付きで記録され、処理済みの Bash の結果は二重記録されない。
  it('preserves background names and dedupe state across main turn completion', () => {
    const warn = spyOnWarn();
    const log = new ToolFailureLog();
    log.observe(childMessage(toolUse('pending', 'Read')));
    log.observe(childMessage(toolUse('settled', 'Bash')));
    log.observe(childMessage(toolResult('settled', 'bash failed')));
    log.clearTurn();
    log.observe(childMessage(toolResult('settled', 'bash failed')));
    log.observe(childMessage(toolResult('pending', 'read failed')));
    expect(warn.mock.calls).toEqual([
      ['Error executing tool Bash: bash failed'],
      ['Error executing tool Read: read failed'],
    ]);
  });

  // 【補足】task_started でタスクと親 tool_use_id を結び付けておき、task_updated で終了状態
  // （completed / failed / killed）になったら、そのサブエージェントのスコープを解放する（メモリリーク防止）。
  it.each(['completed', 'failed', 'killed'] as const)(
    'releases background state on task_updated status %s',
    (status) => {
      const log = new ToolFailureLog();
      log.observe({
        type: 'system',
        subtype: 'task_started',
        task_id: 'task-1',
        tool_use_id: 'agent-1',
      } as SDKMessage);
      log.observe(childMessage(toolUse('pending', 'Read')));
      log.clearTurn();
      expect(log['childScopes'].size).toBe(1);
      log.observe({
        type: 'system',
        subtype: 'task_updated',
        task_id: 'task-1',
        patch: { status },
      } as SDKMessage);
      expect(log['childScopes'].size).toBe(0);
      expect(log['taskScopes'].size).toBe(0);
    },
  );

  // 【補足】フォアグラウンドのサブエージェントは task_notification で解放され、
  // 終了時の clear() ではバックグラウンドを含むすべての状態が解放される。
  it('releases foreground state on task_notification and all state on exit', () => {
    const log = new ToolFailureLog();
    log.observe(childMessage(toolUse('pending', 'Read')));
    log.observe({
      type: 'system',
      subtype: 'task_notification',
      task_id: 'task-1',
      tool_use_id: 'agent-1',
      status: 'completed',
    } as SDKMessage);
    expect(log['childScopes'].size).toBe(0);
    log.observe({
      type: 'system',
      subtype: 'task_started',
      task_id: 'task-2',
      tool_use_id: 'agent-2',
    } as SDKMessage);
    log.observe(childMessage(toolUse('pending', 'Read'), 'agent-2'));
    log.clear();
    expect(log['childScopes'].size).toBe(0);
    expect(log['taskScopes'].size).toBe(0);
  });

  // 【補足】並列実行されたツールの結果が呼び出し順と逆に届いても、ID で正しい名前に対応付ける。
  it('associates out-of-order parallel results with their own names', () => {
    const warn = spyOnWarn();
    const log = new ToolFailureLog();
    log.observe(toolUse('read', 'Read'));
    log.observe(toolUse('bash', 'Bash'));
    log.observe(toolResult('bash', 'command failed'));
    log.observe(toolResult('read', 'File does not exist.'));
    expect(warn.mock.calls).toEqual([
      ['Error executing tool Bash: command failed'],
      ['Error executing tool Read: File does not exist.'],
    ]);
  });

  // 【補足】対応する tool_use が無い失敗結果も捨てずに、名前の代わりに tool_use_id を表示して記録する
  // （同じ結果の 2 回目は重複として抑止）。
  it('preserves a failed result and its call ID when the name is unavailable', () => {
    const warn = spyOnWarn();
    const log = new ToolFailureLog();
    log.observe(toolResult('unmatched-call', 'File does not exist.'));
    log.observe(toolResult('unmatched-call', 'File does not exist.'));
    expect(warn.mock.calls).toEqual([
      [
        'Error executing tool (name unavailable; tool_use_id=unmatched-call): File does not exist.',
      ],
    ]);
  });

  // 【補足】成功した呼び出しはログに出さず、対応表からも即座に削除する。
  it('releases successful calls without logging or retaining their names', () => {
    const warn = spyOnWarn();
    const log = new ToolFailureLog();
    log.observe(toolUse('read', 'Read'));
    log.observe(toolResult('read', 'file content', false));
    expect(warn).not.toHaveBeenCalled();
    expect(log['toolNames'].size).toBe(0);
  });

  // 【補足】同じ結果の繰り返しも、呼び出し＋結果の組の再送（リプレイ）も、1 回しか記録しない。
  it('deduplicates both repeated results and replayed call/result pairs', () => {
    const warn = spyOnWarn();
    const log = new ToolFailureLog();
    log.observe(toolUse('read', 'Read'));
    log.observe(toolResult('read', 'missing file'));
    log.observe(toolResult('read', 'missing file'));
    log.observe(toolUse('read', 'Read'));
    log.observe(toolResult('read', 'missing file'));
    expect(warn).toHaveBeenCalledTimes(1);
    expect(log['toolNames'].size).toBe(0);
  });

  // 【補足】結果内容の整形: 配列などは JSON 文字列化し、undefined / null / 空文字は
  // 既定文言 'Tool execution failed' にする。`$expected` はテスト名に各ケースの値を埋め込む書式。
  it.each([
    {
      content: [{ type: 'text', text: 'missing file' }],
      expected: '[{"type":"text","text":"missing file"}]',
    },
    { content: undefined, expected: 'Tool execution failed' },
    { content: null, expected: 'Tool execution failed' },
    { content: '', expected: 'Tool execution failed' },
  ])('formats result content: $expected', ({ content, expected }) => {
    const warn = spyOnWarn();
    const log = new ToolFailureLog();
    log.observe(toolUse('read', 'Read'));
    log.observe(toolResult('read', content));
    expect(warn).toHaveBeenCalledWith(`Error executing tool Read: ${expected}`);
  });

  // 【補足】clear() 後は未完了の呼び出しも処理済み集合も空になり、同じ ID が次のターンで
  // 再利用されても新しい呼び出しとして正しく記録される。
  it('clears unfinished calls and dedupe state between turns', () => {
    const warn = spyOnWarn();
    const log = new ToolFailureLog();
    log.observe(toolUse('unfinished', 'Read'));
    log.observe(toolUse('settled', 'Bash'));
    log.observe(toolResult('settled', 'ok', false));
    log.clear();
    expect(log['toolNames'].size).toBe(0);
    expect(log['settledToolIds'].size).toBe(0);
    log.observe(toolUse('settled', 'Read'));
    log.observe(toolResult('settled', 'missing file'));
    expect(warn).toHaveBeenCalledWith(
      'Error executing tool Read: missing file',
    );
  });

  // 【補足】通常のテキストメッセージ・null 要素・system/init などは無視し、例外も出さない。
  it('ignores ordinary messages and non-tool content', () => {
    const warn = spyOnWarn();
    const log = new ToolFailureLog();
    log.observe({
      type: 'user',
      message: { role: 'user', content: 'hello' },
    } as SDKMessage);
    log.observe({
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [null, { type: 'text', text: 'hello' }],
      },
    } as unknown as SDKMessage);
    log.observe({ type: 'system', subtype: 'init' } as SDKMessage);
    expect(warn).not.toHaveBeenCalled();
    expect(log['toolNames'].size).toBe(0);
  });
});

// 【補足】ここからは HeadlessSession.createThreadHost() が返すホストのイベント（host.events.emit）経由で、
// ToolFailureLog が正しく呼ばれるかを結合的に検証する。
describe('headless tool failure logs', () => {
  // 【補足】メインのターンが成功（result）でも失敗（turnFailed）でも、バックグラウンドの
  // サブエージェントの呼び出し情報は消えず、後から届いた失敗結果に名前が付く。
  it.each(['result', 'turnFailed'] as const)(
    'preserves a background call when the main turn emits %s',
    (terminal) => {
      const warn = spyOnWarn();
      const session = createSession();
      const host = session.createThreadHost();
      host.events.emit({
        kind: 'threadMessage',
        message: childMessage(toolUse('read', 'Read')),
      });
      if (terminal === 'result') {
        host.events.emit({
          kind: 'threadMessage',
          message: { type: 'result', subtype: 'success' } as SDKMessage,
        });
      } else {
        host.events.emit({
          kind: 'turnFailed',
          error: new Error('main turn failed'),
        });
      }
      host.events.emit({
        kind: 'threadMessage',
        message: childMessage(toolResult('read', 'File does not exist.')),
      });
      expect(warn).toHaveBeenCalledWith(
        'Error executing tool Read: File does not exist.',
      );
    },
  );

  // 【補足】モックではなく本物の ReadFileTool で存在しないファイルを読み、その実際のエラー結果
  // （llmContent）を headless ホストに流して、'File does not exist.' が名前付きで記録されることを確認する。
  // Config は ReadFileTool が使う最小限のメソッドだけを持つスタブ。
  it('reports a real missing-file Read failure through the headless host', async () => {
    const directory = await mkdtemp(
      path.join(tmpdir(), 'headless-read-failure-'),
    );
    const warn = spyOnWarn();
    try {
      const config = {
        getTargetDir: () => directory,
        fileReadState: createToolFileStateCache(),
        getSkillManager: () => ({
          activateConditionalSkillsForPaths: () => [],
        }),
      } as unknown as Config;
      initializeShellSession(config, directory);
      const tool = new ReadFileTool(config);
      const result = await tool
        .build({ file_path: path.join(directory, 'missing.txt') })
        .execute(new AbortController().signal);
      expect(result.error?.message).toContain('File does not exist.');
      const host = createSession().createThreadHost();
      host.events.emit({
        kind: 'threadMessage',
        message: toolUse('read', tool.name),
      });
      host.events.emit({
        kind: 'threadMessage',
        message: toolResult('read', result.llmContent, !!result.error),
      });
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining(
          'Error executing tool Read: File does not exist.',
        ),
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  // 【補足】ツール失敗の記録は運用ログ（runLogger）にだけ行い、出力形式（text / json / stream-json）に
  // 関係なく stdout / stderr へ余計なデータを出さない。stdout を解析するプログラムの入力を壊さないため。
  // stream-json の場合だけ、本来のメッセージ（tool_use / tool_result）がそのまま stdout に出る。
  it.each([OutputFormat.TEXT, OutputFormat.JSON, OutputFormat.STREAM_JSON])(
    'logs the name in %s mode without adding stdout/stderr data',
    (format) => {
      const warn = spyOnWarn();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      vi.spyOn(core, 'createWorkingStdio').mockReturnValue({
        stdout,
        stderr,
      } as unknown as ReturnType<typeof core.createWorkingStdio>);
      const session = createSession(format);
      const host = session.createThreadHost();
      const messages = [
        toolUse('read', 'Read'),
        toolResult('read', 'File does not exist.'),
      ];
      for (const message of messages)
        host.events.emit({ kind: 'threadMessage', message });
      expect(warn).toHaveBeenCalledWith(
        'Error executing tool Read: File does not exist.',
      );
      expect(stderr.read()).toBeNull();
      if (format === OutputFormat.STREAM_JSON) {
        const frames = String(stdout.read())
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line));
        expect(frames).toEqual(messages);
      } else {
        expect(stdout.read()).toBeNull();
      }
    },
  );

  // 【補足】メインのターン終了時（成功・失敗とも）に、メインスコープの未完了呼び出しと
  // 処理済み集合がクリアされる（ターンをまたいで状態が溜まり続けない）。
  it.each(['result', 'turnFailed'] as const)(
    'clears pending state on %s',
    (terminal) => {
      spyOnWarn();
      const session = createSession();
      const host = session.createThreadHost();
      host.events.emit({
        kind: 'threadMessage',
        message: toolUse('unfinished', 'Read'),
      });
      host.events.emit({
        kind: 'threadMessage',
        message: toolResult('settled', 'failed'),
      });
      if (terminal === 'result') {
        host.events.emit({
          kind: 'threadMessage',
          message: { type: 'result', subtype: 'success' } as SDKMessage,
        });
      } else {
        host.events.emit({
          kind: 'turnFailed',
          error: new Error('query failed'),
        });
      }
      expect(session['toolFailureLog']['toolNames'].size).toBe(0);
      expect(session['toolFailureLog']['settledToolIds'].size).toBe(0);
    },
  );
});
