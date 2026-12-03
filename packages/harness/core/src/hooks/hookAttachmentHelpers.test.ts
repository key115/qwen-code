/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { hookResultsToAttachments } from './hookAttachmentHelpers.js';
import {
  HookEventName,
  HookType,
  type HookExecutionResult,
} from './types.js';

// 【補足】このファイルの役割:
// - hookAttachmentHelpers.ts の hookResultsToAttachments() を検証する。
//   この関数はフック実行結果（HookExecutionResult[]）を、UI 表示やモデル入力に使う
//   「添付（HookAttachment）」に変換する。hookEventHandler.ts の各イベント発火処理から呼ばれる。
// - 前半の describe: 添付の hookName が `<イベント名>` または `<イベント名>:<matchQuery>` になること。
// - 後半の describe: 失敗の種類（非ゼロ終了・起動失敗・キャンセル・HTTP/Agent/Runtime フックのエラー）ごとに、
//   添付の type と表示用 stderr 文言が正しく選ばれること。終了コード 2（ブロック）は別経路で扱うので
//   添付を作らないことも確認する。表示文言は Claude Code 互換を意識しているため、文字列まで厳密に比較している。

// 【補足】コマンド型（シェルコマンドを実行する）フック設定を作るヘルパー。
// `HookExecutionResult['hookConfig']` はインデックスアクセス型で、「HookExecutionResult の hookConfig
// プロパティの型」を取り出している（Java にはない TypeScript の型演算）。
const baseCommand = (
  command = 'echo hello',
): HookExecutionResult['hookConfig'] => ({
  type: HookType.Command,
  command,
});

describe('hookResultsToAttachments — hookName composition', () => {
  // 【補足】matchQuery を渡さなければ、イベント名だけ（'UserPromptSubmit'）が hookName になる。
  // `const [att] = ...` は配列の分割代入で、先頭要素だけを取り出している。
  it('uses bare event name when matchQuery is absent', () => {
    const results: HookExecutionResult[] = [
      {
        hookConfig: baseCommand(),
        eventName: HookEventName.UserPromptSubmit,
        success: false,
        exitCode: 1,
        stderr: 'boom',
        stdout: '',
        duration: 5,
      },
    ];
    const [att] = hookResultsToAttachments(
      results,
      HookEventName.UserPromptSubmit,
    );
    expect((att as { hookName: string }).hookName).toBe('UserPromptSubmit');
  });

  // 【補足】ツール系イベントではツール名（'Bash'）が matchQuery になり、'PreToolUse:Bash' となる。
  it('uses event:matchQuery when matchQuery is provided', () => {
    const results: HookExecutionResult[] = [
      {
        hookConfig: baseCommand(),
        eventName: HookEventName.PreToolUse,
        success: false,
        exitCode: 1,
        stderr: 'denied',
        stdout: '',
        duration: 5,
      },
    ];
    const [att] = hookResultsToAttachments(
      results,
      HookEventName.PreToolUse,
      { toolUseID: 'tool-1', matchQuery: 'Bash' },
    );
    expect((att as { hookName: string }).hookName).toBe('PreToolUse:Bash');
  });

  // 【補足】ツール以外のイベントでは起動元（source、ここでは 'startup'）が matchQuery になる。
  it('handles SessionStart:source style matchQuery', () => {
    const results: HookExecutionResult[] = [
      {
        hookConfig: baseCommand(),
        eventName: HookEventName.SessionStart,
        success: false,
        exitCode: 1,
        stderr: 'env not set',
        stdout: '',
        duration: 5,
      },
    ];
    const [att] = hookResultsToAttachments(
      results,
      HookEventName.SessionStart,
      { matchQuery: 'startup' },
    );
    expect((att as { hookName: string }).hookName).toBe('SessionStart:startup');
  });
});

describe('hookResultsToAttachments — display stderr wrapping', () => {
  // 【補足】コマンド型フックが終了コード 1 で終わった場合は「処理を止めないエラー」（hook_non_blocking_error）。
  // 表示用 stderr に定型の接頭辞が付く。`if (att.type !== ...) return;` は型の絞り込み（narrowing）用で、
  // これ以降 att をその型として扱えるようになる（ユニオン型の判別）。
  it('wraps Command non-zero exit stderr with "Failed with non-blocking status code:"', () => {
    const results: HookExecutionResult[] = [
      {
        hookConfig: baseCommand(),
        eventName: HookEventName.PreToolUse,
        success: false,
        exitCode: 1,
        stderr: 'permission denied',
        stdout: '',
        duration: 5,
      },
    ];
    const [att] = hookResultsToAttachments(
      results,
      HookEventName.PreToolUse,
      { toolUseID: 't', matchQuery: 'Bash' },
    );
    expect(att.type).toBe('hook_non_blocking_error');
    if (att.type !== 'hook_non_blocking_error') return;
    expect(att.stderr).toBe(
      'Failed with non-blocking status code: permission denied',
    );
    expect(att.stdout).toBe('');
  });

  // 【補足】実行前チェック（preflight）の失敗。例: プラグインディレクトリが存在せずスクリプトを起動できない。
  // この場合も非ブロッキングエラーとして、原因メッセージがユーザーに見えることを確認する。
  it('renders preflight failure (exitCode 1) as hook_non_blocking_error with the stderr message', () => {
    const results: HookExecutionResult[] = [
      {
        hookConfig: baseCommand('${QWEN_PLUGIN_ROOT}/missing.sh'),
        eventName: HookEventName.PreToolUse,
        success: false,
        exitCode: 1,
        stderr: 'Plugin directory does not exist: /tmp/missing',
        stdout: '',
        error: new Error('preflight failure'),
        duration: 1,
      },
    ];
    const [att] = hookResultsToAttachments(
      results,
      HookEventName.PreToolUse,
      { matchQuery: 'Bash' },
    );
    expect(att.type).toBe('hook_non_blocking_error');
    if (att.type !== 'hook_non_blocking_error') return;
    expect(att.stderr).toContain('Plugin directory does not exist');
  });

  // 【補足】終了コード 2 は「処理をブロックせよ」という意味の特別なコード。呼び出し元（hookAggregator 等）が
  // ブロッキングエラーとして別途扱うので、ここで添付を作ると二重表示になる。だから添付 0 件が正しい。
  it('skips exitCode 2 (EXIT_CODE_BLOCK) — handled upstream as blocking error', () => {
    const results: HookExecutionResult[] = [
      {
        hookConfig: baseCommand(),
        eventName: HookEventName.PreToolUse,
        success: false,
        exitCode: 2,
        stderr: 'blocked',
        stdout: '',
        duration: 1,
      },
    ];
    const attachments = hookResultsToAttachments(
      results,
      HookEventName.PreToolUse,
      { matchQuery: 'Bash' },
    );
    expect(attachments).toHaveLength(0);
  });

  // 【補足】stderr が空でも、何が起きたか分かるように 'No stderr output' を補って表示する。
  it('substitutes "No stderr output" when raw stderr is empty', () => {
    const results: HookExecutionResult[] = [
      {
        hookConfig: baseCommand(),
        eventName: HookEventName.PreToolUse,
        success: false,
        exitCode: 1,
        stderr: '',
        stdout: '',
        duration: 5,
      },
    ];
    const [att] = hookResultsToAttachments(
      results,
      HookEventName.PreToolUse,
      { matchQuery: 'Bash' },
    );
    if (att.type !== 'hook_non_blocking_error') {
      throw new Error('expected non_blocking_error');
    }
    expect(att.stderr).toBe(
      'Failed with non-blocking status code: No stderr output',
    );
  });

  // 【補足】failureKind='spawn' はプロセス自体を起動できなかった（例: コマンドが見つからない ENOENT）ケース。
  // 終了コードの文言ではなく「Failed to run:」+ エラーメッセージを表示する。
  it('uses "Failed to run:" when failureKind=spawn for Command hooks', () => {
    const results: HookExecutionResult[] = [
      {
        hookConfig: baseCommand('does-not-exist'),
        eventName: HookEventName.PreToolUse,
        success: false,
        exitCode: 1,
        error: new Error('spawn ENOENT'),
        stderr: '',
        stdout: '',
        duration: 5,
        failureKind: 'spawn',
      },
    ];
    const [att] = hookResultsToAttachments(
      results,
      HookEventName.PreToolUse,
      { matchQuery: 'Bash' },
    );
    if (att.type !== 'hook_non_blocking_error') {
      throw new Error('expected non_blocking_error');
    }
    expect(att.stderr).toBe('Failed to run: spawn ENOENT');
  });

  // 【補足】中断（AbortSignal によるキャンセル等）はエラーではなく hook_cancelled 添付になる。
  it('produces hook_cancelled when failureKind=cancelled', () => {
    const results: HookExecutionResult[] = [
      {
        hookConfig: baseCommand(),
        eventName: HookEventName.PreToolUse,
        success: false,
        error: new Error('Hook cancelled'),
        stderr: '',
        stdout: '',
        duration: 5,
        failureKind: 'cancelled',
      },
    ];
    const [att] = hookResultsToAttachments(
      results,
      HookEventName.PreToolUse,
      { matchQuery: 'Bash' },
    );
    expect(att.type).toBe('hook_cancelled');
  });

  // 【補足】HTTP 型フック（URL に POST するフック）はシェルではないので、シェル用の接頭辞を付けず
  // エラーメッセージをそのまま表示する。
  it('keeps raw stderr (no shell prefix) for HTTP runtime errors', () => {
    const results: HookExecutionResult[] = [
      {
        hookConfig: { type: HookType.Http, url: 'https://example.com/h' },
        eventName: HookEventName.PreToolUse,
        success: false,
        error: new Error('connection refused'),
        duration: 5,
      },
    ];
    const [att] = hookResultsToAttachments(
      results,
      HookEventName.PreToolUse,
      { matchQuery: 'Bash' },
    );
    if (att.type !== 'hook_non_blocking_error') {
      throw new Error('expected non_blocking_error');
    }
    expect(att.stderr).toBe('connection refused');
  });

  // 【補足】Agent 型フック（LLM エージェントに判定させるフック）も同様に、接頭辞なしで表示する。
  it('keeps raw stderr (no shell prefix) for Agent runtime errors', () => {
    const results: HookExecutionResult[] = [
      {
        hookConfig: {
          type: HookType.Agent,
          prompt: 'is this safe?',
        },
        eventName: HookEventName.PreToolUse,
        success: false,
        error: new Error('agent crashed'),
        duration: 5,
      },
    ];
    const [att] = hookResultsToAttachments(
      results,
      HookEventName.PreToolUse,
      { matchQuery: 'Bash' },
    );
    if (att.type !== 'hook_non_blocking_error') {
      throw new Error('expected non_blocking_error');
    }
    expect(att.stderr).toBe('agent crashed');
  });

  // 【補足】Runtime 型フック（プログラム内で登録された関数 action を直接呼ぶフック）で例外が出た場合は、
  // hook_error_during_execution という別の添付種別になり、content に例外メッセージが入る。
  it('routes Runtime hook errors to hook_error_during_execution', () => {
    const results: HookExecutionResult[] = [
      {
        hookConfig: {
          type: HookType.Runtime,
          name: 'guardrail',
          action: async () => {},
        },
        eventName: HookEventName.PreToolUse,
        success: false,
        error: new Error('callback threw'),
        duration: 5,
      },
    ];
    const [att] = hookResultsToAttachments(
      results,
      HookEventName.PreToolUse,
      { matchQuery: 'Bash' },
    );
    expect(att.type).toBe('hook_error_during_execution');
    if (att.type !== 'hook_error_during_execution') return;
    expect(att.content).toBe('callback threw');
    expect(att.hookName).toBe('PreToolUse:Bash');
  });
});
