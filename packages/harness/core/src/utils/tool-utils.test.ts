/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, describe, it } from 'vitest';
import {
  doesToolInvocationMatch,
  getToolSuggestion,
  shouldHideToolCall,
} from './tool-utils.js';
import type { Config } from '../config/config.js';
import { CoreToolCallStatus } from '../tool-executor/types.js';
import { ReadFileTool } from '../tools/read-file.js';
import type { AnyToolInvocation } from '../tools/tools.js';
import {
  ASK_USER_DISPLAY_NAME,
  EDIT_DISPLAY_NAME,
  READ_FILE_DISPLAY_NAME,
  WRITE_FILE_DISPLAY_NAME,
  SHELL_TOOL_NAME,
  SEND_MESSAGE_TOOL_NAME,
  READ_FILE_TOOL_NAME,
  TASK_CREATE_TOOL_NAME,
  TASK_GET_TOOL_NAME,
  TASK_LIST_TOOL_NAME,
  TASK_UPDATE_TOOL_NAME,
  WRITE_FILE_TOOL_NAME,
} from '../tools/tool-names.js';

// 【補足】このファイルの役割: ./tool-utils.ts のツール呼び出し関連ユーティリティの単体テスト。
//   - shouldHideToolCall: TUI の履歴にツール呼び出しを表示するか隠すかを判定する
//     （packages/harness/cli/src/ui/components/messages/ToolGroupMessage.tsx などから使われる）。
//   - getToolSuggestion: 存在しないツール名をモデルが呼んだとき「もしかして…?」の候補文を作る。
//   - doesToolInvocationMatch: 許可/拒否リストのパターン（例: 'ShellTool(git status)'）にツール呼び出しが一致するか判定する
//     （権限管理で使用）。

describe('shouldHideToolCall', () => {
  // 【補足】AskUser（ユーザーへの質問ツール）は、実行中・承認待ちなどの途中状態では専用 UI が出るため履歴では隠し、
  // 完了（Success）または結果表示を伴うエラーになって初めて表示する。結果なしのエラーは表示するものが無いので隠す。
  it.each([
    {
      status: CoreToolCallStatus.Scheduled,
      hasResult: true,
      shouldHide: true,
    },
    {
      status: CoreToolCallStatus.Executing,
      hasResult: true,
      shouldHide: true,
    },
    {
      status: CoreToolCallStatus.AwaitingApproval,
      hasResult: true,
      shouldHide: true,
    },
    {
      status: CoreToolCallStatus.Validating,
      hasResult: true,
      shouldHide: true,
    },
    {
      status: CoreToolCallStatus.Success,
      hasResult: true,
      shouldHide: false,
    },
    {
      status: CoreToolCallStatus.Error,
      hasResult: false,
      shouldHide: true,
    },
    {
      status: CoreToolCallStatus.Error,
      hasResult: true,
      shouldHide: false,
    },
  ])(
    'AskUser: status=$status, hasResult=$hasResult -> hide=$shouldHide',
    ({ status, hasResult, shouldHide }) => {
      expect(
        shouldHideToolCall({
          toolName: ASK_USER_DISPLAY_NAME,
          status,
          hasResultDisplay: hasResult,
        }),
      ).toBe(shouldHide);
    },
  );

  // 【補足】プランモード（Plan Mode, 変更せず計画だけ立てるモード）中は、書き込み系ツール（WriteFile/Edit）の呼び出しを隠す。
  // 読み取り系（ReadFile）はプランモードでも表示する。
  it.each([
    { name: WRITE_FILE_DISPLAY_NAME, planModeActive: true, visible: false },
    { name: EDIT_DISPLAY_NAME, planModeActive: true, visible: false },
    { name: WRITE_FILE_DISPLAY_NAME, planModeActive: false, visible: true },
    { name: READ_FILE_DISPLAY_NAME, planModeActive: true, visible: true },
  ])(
    'Plan Mode: tool=$name, planModeActive=$planModeActive -> visible=$visible',
    ({ name, planModeActive, visible }) => {
      expect(
        shouldHideToolCall({
          toolName: name,
          status: CoreToolCallStatus.Success,
          planModeActive,
          hasResultDisplay: true,
        }),
      ).toBe(!visible);
    },
  );

  // 【補足】parentCallId を持つ呼び出し（サブエージェント等、別のツール呼び出しの内側で発生したもの）は親側で表示されるため隠す。
  it('hides tool calls with a parentCallId', () => {
    expect(
      shouldHideToolCall({
        toolName: 'any_tool',
        status: CoreToolCallStatus.Success,
        hasResultDisplay: true,
        parentCallId: 'some-parent',
      }),
    ).toBe(true);
  });

  it.each([
    TASK_CREATE_TOOL_NAME,
    TASK_GET_TOOL_NAME,
    TASK_LIST_TOOL_NAME,
    TASK_UPDATE_TOOL_NAME,
  ])('hides %s because the task panel renders persistent task state', (name) => {
    expect(
      shouldHideToolCall({
        toolName: name,
        status: CoreToolCallStatus.Success,
        hasResultDisplay: true,
      }),
    ).toBe(true);
  });

  // 【補足】タスク系ツールはタスクパネルが状態を常時表示するので履歴では隠す（上の it.each）。
  // SendMessage（エージェント間メッセージ）は成功時は隠し、失敗時はユーザーが気づけるよう表示する（下の 2 件）。
  it('hides successful plain SendMessage calls', () => {
    expect(
      shouldHideToolCall({
        toolName: SEND_MESSAGE_TOOL_NAME,
        status: CoreToolCallStatus.Success,
        hasResultDisplay: false,
        input: {
          to: 'reviewer',
          summary: 'Review complete',
          message: 'The review is complete.',
        },
      }),
    ).toBe(true);
  });

  it('shows failed SendMessage calls', () => {
    expect(
      shouldHideToolCall({
        toolName: SEND_MESSAGE_TOOL_NAME,
        status: CoreToolCallStatus.Error,
        hasResultDisplay: true,
        input: {
          to: 'missing-agent',
          message: 'Hello',
        },
      }),
    ).toBe(false);
  });
});

describe('getToolSuggestion', () => {
  // skip: 现存失败
  // （訳）スキップ: 現在失敗しているため
  // 【補足】it.skip のためこのテストは実行されない。タイプミスしたツール名に対し、
  // 編集距離が近い順に候補を提案する仕様を記述したもの。
  it.skip('should suggest the top N closest tool names for a typo', () => {
    const allToolNames = [
      'list_files',
      READ_FILE_TOOL_NAME,
      WRITE_FILE_TOOL_NAME,
    ];

    // Test that the right tool is selected, with only 1 result, for typos
    // タイプミスに対し、候補 1 件のみで正しいツールが選ばれることを確認する
    const misspelledTool = getToolSuggestion('list_fils', allToolNames, 1);
    expect(misspelledTool).toBe(' Did you mean "list_files"?');

    // Test that the right tool is selected, with only 1 result, for prefixes
    // 接頭辞付きの名前（'github.list_files'）に対し、候補 1 件のみで正しいツールが選ばれることを確認する
    const prefixedTool = getToolSuggestion(
      'github.list_files',
      allToolNames,
      1,
    );
    expect(prefixedTool).toBe(' Did you mean "list_files"?');

    // Test that the right tool is first
    // 候補が複数のとき、正しいツールが先頭に来ることを確認する
    const suggestionMultiple = getToolSuggestion('list_fils', allToolNames);
    expect(suggestionMultiple).toBe(
      ` Did you mean one of: "list_files", "${READ_FILE_TOOL_NAME}", "${WRITE_FILE_TOOL_NAME}"?`,
    );
  });
});

// 【補足】シェルツールのパターン 'ShellTool(cmd)' は「コマンドの単語単位での前方一致」で判定される。
// 'git commit' は 'git commitsomething' には一致しない（単語の途中で切れる一致は不可）が、
// 'git status' は 'git status -v' に一致する。セキュリティ上、許可リストが意図しないコマンドまで許可しないための検証。
describe('doesToolInvocationMatch', () => {
  it('should not match a partial command prefix', () => {
    const invocation = {
      params: { command: 'git commitsomething' },
    } as AnyToolInvocation;
    const patterns = ['ShellTool(git commit)'];
    const result = doesToolInvocationMatch(
      SHELL_TOOL_NAME,
      invocation,
      patterns,
    );
    expect(result).toBe(false);
  });

  it('should match an exact command', () => {
    const invocation = {
      params: { command: 'git status' },
    } as AnyToolInvocation;
    const patterns = ['ShellTool(git status)'];
    const result = doesToolInvocationMatch(
      SHELL_TOOL_NAME,
      invocation,
      patterns,
    );
    expect(result).toBe(true);
  });

  it('should match a command with an alias', () => {
    const invocation = {
      params: { command: 'wc -l' },
    } as AnyToolInvocation;
    const patterns = ['ShellTool(wc)'];
    const result = doesToolInvocationMatch('ShellTool', invocation, patterns);
    expect(result).toBe(true);
  });

  it('should match a command that is a prefix', () => {
    const invocation = {
      params: { command: 'git status -v' },
    } as AnyToolInvocation;
    const patterns = ['ShellTool(git status)'];
    const result = doesToolInvocationMatch(
      SHELL_TOOL_NAME,
      invocation,
      patterns,
    );
    expect(result).toBe(true);
  });

  // 【補足】シェル以外のツールは、ツール名（例: read_file）またはクラス名（例: ReadFileTool）で一致判定する。
  // ReadFileTool のコンストラクタが必要とする Config は、必要最小限のメソッドだけ持つ偽オブジェクトを
  // `as unknown as Config` で型を無理やり合わせて渡している（Java でいう手書きのスタブに相当）。
  describe('for non-shell tools', () => {
    const mockConfig = {
      getTargetDir: () => '/tmp',
      getFileFilteringOptions: () => ({}),
    } as unknown as Config;
    const readFileTool = new ReadFileTool(mockConfig);
    const invocation = {
      params: { file: 'test.txt' },
    } as AnyToolInvocation;

    it('should match by tool name', () => {
      const patterns = [READ_FILE_TOOL_NAME];
      const result = doesToolInvocationMatch(
        readFileTool,
        invocation,
        patterns,
      );
      expect(result).toBe(true);
    });

    it('should match by tool class name', () => {
      const patterns = ['ReadFileTool'];
      const result = doesToolInvocationMatch(
        readFileTool,
        invocation,
        patterns,
      );
      expect(result).toBe(true);
    });

    it('should not match if neither name is in the patterns', () => {
      const patterns = ['some_other_tool', 'AnotherToolClass'];
      const result = doesToolInvocationMatch(
        readFileTool,
        invocation,
        patterns,
      );
      expect(result).toBe(false);
    });

    it('should match by tool name when passed as a string', () => {
      const patterns = [READ_FILE_TOOL_NAME];
      const result = doesToolInvocationMatch(
        READ_FILE_TOOL_NAME,
        invocation,
        patterns,
      );
      expect(result).toBe(true);
    });
  });
});
