/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ACP（Agent Client Protocol）連携で使う権限確認ユーティリティ
// （./permissionUtils.ts）の単体テスト。
// - toPermissionOptions: ツール実行確認（exec/edit/plan 等）ごとにクライアントへ提示する選択肢の生成
// - interactionMetaFields: ask_user_question 等の対話種別メタデータの付与
// - buildPermissionRequestContent: 権限要求に添える本文（警告・差分・承認テキスト）の組み立て
// - resolvePermissionOutcome / requestPermissionWithAbort: クライアント応答の検証と中断処理
// 本体は session/Session.ts・session/acp-tool-batch.ts・session/SubAgentTracker.ts から使われる。
// 選択肢の順序や optionId はクライアント（web-shell や IDE）側の UI 挙動に直結するため、
// 「ワイヤ上の契約（wire contract）」として厳密に固定している。
import { describe, expect, it, vi } from 'vitest';
import { ToolConfirmationOutcome } from '@qwen-code/qwen-code-core';
import {
  buildPermissionRequestContent,
  interactionMetaFields,
  requestPermissionWithAbort,
  resolvePermissionOutcome,
  toPermissionOptions,
} from './permissionUtils.js';

describe('permissionUtils', () => {
  // 【補足】toPermissionOptions: 確認種別・Auto Mode のフォールバック状態・永続化ポリシーに応じて
  // 提示する選択肢（optionId / name / kind）がどう変わるかを検証する。
  describe('toPermissionOptions', () => {
    // 【補足】shell 実行（exec）で permissionRules（例: 'Bash(git add *)'）があれば、
    // 「常に許可」のラベルにルール本体（git add *）を表示することを確認する。
    // ユーザーが何を恒久的に許可するのかを正確に示すために必要。
    it('uses permissionRules for exec always-allow labels when available', () => {
      const options = toPermissionOptions({
        type: 'exec',
        title: 'Confirm Shell Command',
        command: 'git add package.json',
        rootCommand: 'git',
        permissionRules: ['Bash(git add *)'],
        onConfirm: async () => undefined,
      });

      expect(options).toContainEqual(
        expect.objectContaining({
          optionId: ToolConfirmationOutcome.ProceedAlwaysProject,
          name: 'Always Allow in project: git add *',
        }),
      );
      expect(options).toContainEqual(
        expect.objectContaining({
          optionId: ToolConfirmationOutcome.ProceedAlwaysUser,
          name: 'Always Allow for user: git add *',
        }),
      );
    });

    // 【補足】プランモード終了時（plan）の 4 択の順序・名前を検証する。
    // 先頭の RestorePrevious は「プラン前のモード（ここでは yolo）に戻す」選択肢で、ラベルにモード名が入る。
    it('returns plan options with RestorePrevious including prePlanMode', () => {
      const options = toPermissionOptions({
        type: 'plan',
        title: 'Would you like to proceed?',
        plan: 'Test plan',
        prePlanMode: 'yolo',
        onConfirm: async () => undefined,
      });

      expect(options).toHaveLength(4);
      expect(options[0]).toMatchObject({
        optionId: ToolConfirmationOutcome.RestorePrevious,
        name: 'Yes, restore previous mode (yolo)',
        kind: 'allow_once',
      });
      expect(options[1]).toMatchObject({
        optionId: ToolConfirmationOutcome.ProceedAlways,
        name: 'Yes, and auto-accept edits',
      });
      expect(options[2]).toMatchObject({
        optionId: ToolConfirmationOutcome.ProceedOnce,
        name: 'Yes, and manually approve edits',
      });
      expect(options[3]).toMatchObject({
        optionId: ToolConfirmationOutcome.Cancel,
        name: 'No, keep planning (esc)',
      });
    });

    // 【補足】prePlanMode が未指定なら 'default' として表示されること（undefined 表示を防ぐ）。
    it('defaults prePlanMode to "default" when not provided in plan options', () => {
      const options = toPermissionOptions({
        type: 'plan',
        title: 'Would you like to proceed?',
        plan: 'Test plan',
        onConfirm: async () => undefined,
      });

      expect(options[0]).toMatchObject({
        optionId: ToolConfirmationOutcome.RestorePrevious,
        name: 'Yes, restore previous mode (default)',
      });
    });

    // 【補足】permissionRules が無い場合はコマンドの先頭語（rootCommand = git）をラベルに使うフォールバック。
    it('falls back to rootCommand when exec permissionRules are unavailable', () => {
      const options = toPermissionOptions({
        type: 'exec',
        title: 'Confirm Shell Command',
        command: 'git add package.json',
        rootCommand: 'git',
        onConfirm: async () => undefined,
      });

      expect(options).toContainEqual(
        expect.objectContaining({
          optionId: ToolConfirmationOutcome.ProceedAlwaysProject,
          name: 'Always Allow in project: git',
        }),
      );
    });

    // 【補足】Auto Mode の分類器（classifier）が使えず手動確認にフォールバックした場合:
    // 「一度だけ許可」「Default モードへ切り替えて一度許可（推奨）」「拒否」の 3 つだけになり、
    // 「常に許可」系の永続的な選択肢は隠されることを、配列全体の一致（toEqual）で厳密に検証する。
    it('offers switch-to-Default before Reject and hides persistent choices', () => {
      const options = toPermissionOptions({
        type: 'exec',
        title: 'Confirm Shell Command',
        command: 'touch /tmp/marker',
        rootCommand: 'touch',
        autoModeFallback: {
          reason: 'classifier_unavailable',
          message: 'Classifier unavailable.',
        },
        onConfirm: async () => undefined,
      });

      expect(options).toEqual([
        expect.objectContaining({
          optionId: ToolConfirmationOutcome.ProceedOnce,
          kind: 'allow_once',
        }),
        {
          optionId: ToolConfirmationOutcome.ProceedOnceAndSwitchToDefault,
          name: 'Switch to Default Mode and allow once (recommended)',
          kind: 'allow_once',
        },
        expect.objectContaining({
          optionId: ToolConfirmationOutcome.Cancel,
          kind: 'reject_once',
        }),
      ]);
    });

    // 【補足】分類器が連続して判定できなかった（consecutive_unavailable）場合も Default 切替を提示する。
    it('offers switch-to-Default after consecutive classifier failures', () => {
      const options = toPermissionOptions({
        type: 'exec',
        title: 'Confirm Shell Command',
        command: 'touch /tmp/marker',
        rootCommand: 'touch',
        autoModeFallback: {
          reason: 'consecutive_unavailable',
          message: 'Auto Mode could not classify consecutive actions.',
        },
        onConfirm: async () => undefined,
      });

      expect(options).toContainEqual({
        optionId: ToolConfirmationOutcome.ProceedOnceAndSwitchToDefault,
        name: 'Switch to Default Mode and allow once (recommended)',
        kind: 'allow_once',
      });
    });

    // 【補足】以前ブロックされた同一操作の再試行（classifier_blocked_retry）では、
    // 分類器自体は動いているので Default 切替は出さず、「一度許可」「拒否」の 2 択だけにする。
    it('keeps blocked retries in Auto Mode and hides persistent choices', () => {
      const options = toPermissionOptions({
        type: 'exec',
        title: 'Confirm Shell Command',
        command: 'touch /tmp/marker',
        rootCommand: 'touch',
        autoModeFallback: {
          reason: 'classifier_blocked_retry',
          message: 'This exact action was previously blocked.',
        },
        onConfirm: async () => undefined,
      });

      expect(options).toEqual([
        expect.objectContaining({
          optionId: ToolConfirmationOutcome.ProceedOnce,
          kind: 'allow_once',
        }),
        expect.objectContaining({
          optionId: ToolConfirmationOutcome.Cancel,
          kind: 'reject_once',
        }),
      ]);
    });

    // 【補足】第 3 引数の永続化ポリシー（PermissionPersistencePolicy）で、
    // プロジェクト設定への保存だけを禁止しユーザー設定への保存は残せることを確認する
    // （例: 信頼されていないワークスペースなど、プロジェクト側に書き込めない状況を想定【推測】）。
    it('can hide project persistence while keeping user persistence', () => {
      const options = toPermissionOptions(
        {
          type: 'exec',
          title: 'Confirm Shell Command',
          command: 'git status',
          rootCommand: 'git',
          permissionRules: ['Bash(git status)'],
          onConfirm: async () => undefined,
        },
        false,
        {
          allowProjectPersistence: false,
          allowUserPersistence: true,
        },
      );

      expect(options).not.toContainEqual(
        expect.objectContaining({
          optionId: ToolConfirmationOutcome.ProceedAlwaysProject,
        }),
      );
      expect(options).toContainEqual(
        expect.objectContaining({
          optionId: ToolConfirmationOutcome.ProceedAlwaysUser,
        }),
      );
    });

    // 【補足】ファイル編集（edit）承認の選択肢順（Allow All Edits → 一度許可 → 拒否）を固定する。
    it('keeps one-shot and always-allow options on edit approvals', () => {
      const options = toPermissionOptions({
        type: 'edit',
        title: 'Confirm edit',
        fileName: 'a.txt',
        filePath: '/tmp/a.txt',
        fileDiff: 'diff',
        originalContent: 'a',
        newContent: 'b',
        onConfirm: async () => undefined,
      });

      // Both kinds must stay present and in this wire order: the web-shell
      // native Accept path selects by kind preference (allow_once first), so
      // a missing allow_once would escalate a single Accept into
      // "Allow All Edits".
      //
      // 日本語
      // 両方の種類（allow_always と allow_once）が存在し、かつこのワイヤ上の順序であること。
      // web-shell のネイティブな Accept 操作は kind の優先順位（allow_once 優先）で選択肢を選ぶため、
      // allow_once が欠けると 1 回の Accept が「すべての編集を許可」に格上げされてしまう。
      expect(options).toEqual([
        expect.objectContaining({
          optionId: ToolConfirmationOutcome.ProceedAlways,
          name: 'Allow All Edits',
          kind: 'allow_always',
        }),
        expect.objectContaining({
          optionId: ToolConfirmationOutcome.ProceedOnce,
          kind: 'allow_once',
        }),
        expect.objectContaining({
          optionId: ToolConfirmationOutcome.Cancel,
          kind: 'reject_once',
        }),
      ]);
    });
  });

  // 【補足】interactionMetaFields: 権限要求の _meta に載せる対話種別情報。
  // クライアントが「権限確認」と「ユーザーへの質問（ask_user_question ツール）」を描き分けるために使う。
  describe('interactionMetaFields', () => {
    // 【補足】ask_user_question なら qwenInteractionKind='user_question' と質問一覧をそのまま載せる。
    it('identifies ask_user_question requests and preserves their questions', () => {
      const questions = [
        {
          header: 'Continue?',
          question: 'Continue?',
          options: [{ label: 'Continue', description: 'Proceed.' }],
        },
      ];

      expect(
        interactionMetaFields({
          type: 'ask_user_question',
          title: 'Question',
          questions,
          onConfirm: async () => undefined,
        }),
      ).toEqual({
        qwenInteractionKind: 'user_question',
        qwenQuestions: questions,
      });
    });

    // 【補足】通常の権限確認では余計なメタデータを付けない（空オブジェクト）。
    it('does not add interaction metadata for permission requests', () => {
      expect(
        interactionMetaFields({
          type: 'info',
          title: 'Need permission',
          prompt: 'Allow?',
          onConfirm: async () => undefined,
        }),
      ).toEqual({});
    });
  });

  // 【補足】ここから buildPermissionRequestContent のテスト。
  // renderPromptAsPlainText=true の info 承認（Goal 設定の確認など）では、プロンプト全文を
  // Markdown 解釈せずテキスト content として 1 件で転送することを確認する。
  it('forwards the complete plain-text Goal approval prompt', () => {
    const prompt = 'Replace the paused Goal?\n\nOutcome: fix **all** tests.';
    expect(
      buildPermissionRequestContent({
        type: 'info',
        title: 'Set this as the session Goal?',
        prompt,
        renderPromptAsPlainText: true,
        onConfirm: async () => undefined,
      }),
    ).toEqual([{ type: 'content', content: { type: 'text', text: prompt } }]);
  });

  // 【補足】上記フラグが無い info 承認は従来どおり content を空配列にする（既存クライアントとの互換性維持）。
  it('preserves the existing content contract for other info approvals', () => {
    expect(
      buildPermissionRequestContent({
        type: 'info',
        title: 'Confirm',
        prompt: 'Existing informational prompt',
        onConfirm: async () => undefined,
      }),
    ).toEqual([]);
  });

  // 【補足】exec 承認に approvalText（例: 別ワークスペースへの委譲内容）が明示されたときだけ
  // それをテキスト content として送り、approvalText の無い exec 承認は空配列のままであることを確認する。
  // `as const` はリテラル型 'exec' を保つための TypeScript 構文（Java の定数とは異なり型を狭める）。
  it('forwards explicit execution approval details without changing other exec approvals', () => {
    const confirmation = {
      type: 'exec' as const,
      title: 'Delegate to another workspace',
      command: 'Summarize the README.\nInclude the version.',
      rootCommand: 'create_sub_session',
      onConfirm: async () => undefined,
    };
    const approvalText = `Workspace: "/repos/b"\n\n${confirmation.command}`;
    expect(
      buildPermissionRequestContent({ ...confirmation, approvalText }),
    ).toEqual([
      { type: 'content', content: { type: 'text', text: approvalText } },
    ]);
    expect(buildPermissionRequestContent(confirmation)).toEqual([]);
  });

  // 【補足】警告（warnings）は差分（diff）より前に並ぶこと。ユーザーが差分を見る前に危険性を読めるようにする。
  it('places warnings before edit diff content', () => {
    const content = buildPermissionRequestContent({
      type: 'edit',
      title: 'Confirm edit',
      fileName: 'a.txt',
      filePath: '/tmp/a.txt',
      fileDiff: 'diff',
      originalContent: 'a',
      newContent: 'b',
      warnings: ['Unknown safety', 'Exact shell command: sed -i s/a/b/ a.txt'],
      onConfirm: async () => undefined,
    });

    expect(content.map((item) => item.type)).toEqual([
      'content',
      'content',
      'diff',
    ]);
    expect(content[0]).toMatchObject({
      content: { text: 'Unknown safety' },
    });
  });

  // 【補足】Auto Mode フォールバックの案内文は既存の警告よりもさらに前（先頭）に置かれること。
  it('places classifier fallback guidance before other content', () => {
    const content = buildPermissionRequestContent({
      type: 'edit',
      title: 'Confirm edit',
      fileName: 'a.txt',
      filePath: '/tmp/a.txt',
      fileDiff: 'diff',
      originalContent: 'a',
      newContent: 'b',
      warnings: ['Existing warning'],
      autoModeFallback: {
        reason: 'classifier_unavailable',
        message: 'Classifier unavailable. Default Mode is recommended.',
      },
      onConfirm: async () => undefined,
    });

    expect(content.map((item) => item.type)).toEqual([
      'content',
      'content',
      'diff',
    ]);
    expect(content[0]).toMatchObject({
      content: {
        text: 'Classifier unavailable. Default Mode is recommended.',
      },
    });
  });

  // 【補足】resolvePermissionOutcome の安全対策: hideAlwaysAllow で提示しなかった
  // ProceedAlwaysProject をクライアントが選んで返しても例外（'unoffered option'）になること。
  // 不正なクライアント応答で恒久許可が勝手に保存されるのを防ぐ。
  it('accepts only an option that was actually offered', () => {
    const options = toPermissionOptions({
      type: 'exec',
      title: 'Confirm shell',
      command: 'python script.py',
      rootCommand: 'python',
      hideAlwaysAllow: true,
      onConfirm: async () => undefined,
    });
    expect(
      resolvePermissionOutcome(
        {
          outcome: {
            outcome: 'selected',
            optionId: ToolConfirmationOutcome.ProceedOnce,
          },
        },
        options,
      ),
    ).toBe(ToolConfirmationOutcome.ProceedOnce);
    expect(() =>
      resolvePermissionOutcome(
        {
          outcome: {
            outcome: 'selected',
            optionId: ToolConfirmationOutcome.ProceedAlwaysProject,
          },
        },
        options,
      ),
    ).toThrow('unoffered option');
  });

  // 【補足】requestPermissionWithAbort: 応答が返らない requestPermission（永遠に pending な Promise）を
  // AbortController.abort() で打ち切れること、そして abort 後に遅れて resolve されても
  // 二重決着でエラーにならない（無視される）ことを検証する。
  // `as never` はテスト用に型チェックを回避するキャスト（実際のクライアント型を作らずに済ませる）。
  it('aborts permission requests and ignores late settlement', async () => {
    let resolveRequest: ((value: never) => void) | undefined;
    const client = {
      requestPermission: vi.fn(
        () =>
          new Promise<never>((resolve) => {
            resolveRequest = resolve;
          }),
      ),
    };
    const controller = new AbortController();
    const request = requestPermissionWithAbort(
      client as never,
      { sessionId: 'session', options: [], toolCall: {} as never },
      controller.signal,
    );
    controller.abort();
    await expect(request).rejects.toThrow('aborted');
    resolveRequest?.({} as never);
  });
});
