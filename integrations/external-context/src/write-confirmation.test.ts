/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: write-confirmation.ts（記憶書き込みの確認フック）の単体テスト。
// このフックは Qwen Code の PreToolUse フック（ツール実行の直前に呼ばれる外部コマンド）として、
// context_remember ツール（Mem0 への記憶の書き込み）の実行前に起動される。保存しようとしている内容を
// ユーザーに見える形で提示し、permissionDecision: 'ask'（ユーザーに確認を求める）を返すことで、
// モデルが勝手に記憶を書き込むのを防ぐ。入力が不正なら 'deny'（拒否）、対象外のイベント/ツールなら `{}`（何もしない）。
// テストは runWriteConfirmation（判定の中核）と runWriteConfirmationCli（stdin/stdout の入出力）を直接呼んで検証する。
import { Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import {
  runWriteConfirmation,
  runWriteConfirmationCli,
} from './write-confirmation.js';

describe('write confirmation Hook', () => {
  // 【補足】すべての許可モード（default / auto / auto_edit / yolo など、通常なら確認を省略するモードも含む）で
  // 必ず 'ask' になることを確認する。さらに確認理由（permissionDecisionReason）の 2 行目に保存内容を JSON 文字列として
  // 載せる表示方法を検証する:
  //   - JSON.parse すれば元の内容に完全に戻る（可逆）
  //   - NUL・C1 制御文字・行/段落区切り・ゼロ幅文字・双方向制御文字（bidi、表示順を偽装できる）・補助面の文字は
  //     生のまま出さず \uXXXX 形式にエスケープする。画面上の見た目で内容を偽装されるのを防ぐため
  it.each(['default', 'auto', 'auto_edit', 'auto-edit', 'yolo'])(
    'asks in %s mode and displays a reversible escaped representation',
    (permissionMode) => {
      const content =
        '  quote " slash \\ newline\nnull \u0000 c1 \u0085 line \u2028 paragraph \u2029 zero \u200b bidi \u202e supplemental \u{110bd}  ';

      const result = runWriteConfirmation(
        validInput({ permission_mode: permissionMode, content }),
      );

      expect(result.hookSpecificOutput.permissionDecision).toBe('ask');
      const reason = result.hookSpecificOutput.permissionDecisionReason;
      // 【補足】確認理由は「1 行目: 説明文、2 行目以降: JSON 文字列化した内容」という形式なので、最初の改行より後ろを取り出す。
      const serialized = reason.slice(reason.indexOf('\n') + 1);
      expect(JSON.parse(serialized)).toBe(content);
      expect(reason).not.toContain('\u0000');
      expect(reason).not.toContain('\u0085');
      expect(reason).not.toContain('\u2028');
      expect(reason).not.toContain('\u2029');
      expect(reason).not.toContain('\u200b');
      expect(reason).not.toContain('\u202e');
      expect(reason).not.toContain('\u{110bd}');
      expect(reason).toContain('\\u0000');
      expect(reason).toContain('\\u0085');
      expect(reason).toContain('\\u2028');
      expect(reason).toContain('\\u2029');
      expect(reason).toContain('\\u200b');
      expect(reason).toContain('\\u202e');
      expect(reason).toContain('\\ud804\\udcbd');
    },
  );

  // 【補足】PreToolUse 以外のイベントや、名前が完全一致しないツール（MCP のツール名は mcp__<サーバー名>__<ツール名>）
  // の場合は、このフックの対象外として空の出力 `{}` を返し、判定に関与しないことを確認する。
  it.each([
    ['wrong event', validInput({ hook_event_name: 'PostToolUse' })],
    ['wrong tool', validInput({ tool_name: 'context_remember' })],
  ])('passes through %s', (_name, input) => {
    expect(runWriteConfirmation(input)).toEqual({});
  });

  // 【補足】対象のツール呼び出しなのに入力が不正な場合（入力なし、文字列でない、空白のみ、制御文字のみ、
  // 対になっていないサロゲート、4001 文字、オブジェクトでない）は、固定メッセージで 'deny' にする。
  // MCP サーバー側でも同じ検証をするが、確認画面に不正な内容を出さないためにフックでも検証する。
  it.each([
    ['missing input', validInput({ tool_input: undefined })],
    ['non-string content', validInput({ content: 42 })],
    ['whitespace content', validInput({ content: ' \t\n' })],
    ['control-only content', validInput({ content: '\u0000\u200b\u202e' })],
    ['unpaired high surrogate', validInput({ content: '\ud800' })],
    ['unpaired low surrogate', validInput({ content: '\udc00' })],
    ['oversized content', validInput({ content: '🙂'.repeat(4001) })],
    ['non-object input', null],
  ])('denies invalid matching request: %s', (_name, input) => {
    const result = runWriteConfirmation(input);

    expect(result.hookSpecificOutput).toEqual({
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason:
        'External context memory write confirmation request is invalid.',
    });
  });

  // 【補足】plan モード（計画のみで変更を加えないモード）では書き込みを拒否し、未知の許可モードも安全側に倒して拒否する。
  it.each([
    ['plan', 'External context memory writes are not allowed in plan mode.'],
    ['future', 'External context memory write permission mode is unsupported.'],
  ])('denies %s mode with a specific reason', (permissionMode, reason) => {
    const result = runWriteConfirmation(
      validInput({ permission_mode: permissionMode }),
    );

    expect(result.hookSpecificOutput).toEqual({
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    });
  });

  // 【補足】MCP の入力スキーマが取り除く余計な引数（tenant）が tool_input に含まれていても、無視して content だけを表示・確認する。
  it('ignores extra tool arguments that the MCP schema strips', () => {
    const content = 'repository policy';

    const result = runWriteConfirmation(
      validInput({ content, extraToolInput: true }),
    );

    expect(result.hookSpecificOutput.permissionDecision).toBe('ask');
    const serialized = result.hookSpecificOutput.permissionDecisionReason.slice(
      result.hookSpecificOutput.permissionDecisionReason.indexOf('\n') + 1,
    );
    expect(JSON.parse(serialized)).toBe(content);
  });

  // 【補足】上限ちょうど（4000 コードポイント）は確認対象として受け付ける。
  it('accepts exactly 4000 Unicode code points', () => {
    const content = '🙂'.repeat(4000);

    const result = runWriteConfirmation(validInput({ content }));

    expect(result.hookSpecificOutput.permissionDecision).toBe('ask');
    expect(
      JSON.parse(
        result.hookSpecificOutput.permissionDecisionReason.split('\n')[1] ??
          'null',
      ),
    ).toBe(content);
  });

  // 【補足】CLI 入口で、壊れた JSON や 1 MiB 超の入力を受け取った場合は、deny の応答を 1 回だけ書き出す
  // （auto-recall のようにフェイルオープンせず、書き込みは安全側＝拒否に倒す）。
  it.each([
    ['malformed JSON', Readable.from(['{'])],
    [
      'oversized input',
      Readable.from([JSON.stringify({ content: 'x'.repeat(1024 * 1024 + 1) })]),
    ],
  ])('writes a deny response for %s', async (_name, input) => {
    const write = vi.fn();

    await runWriteConfirmationCli(input, { write });

    expect(write).toHaveBeenCalledTimes(1);
    expect(JSON.parse(write.mock.calls[0]?.[0] as string)).toMatchObject({
      hookSpecificOutput: { permissionDecision: 'deny' },
    });
  });

  // 【補足】正しい入力なら ask の応答を 1 回だけ書き出す。
  it('writes one ask response for valid CLI input', async () => {
    const write = vi.fn();
    const input = Readable.from([JSON.stringify(validInput())]);

    await runWriteConfirmationCli(input, { write });

    expect(write).toHaveBeenCalledTimes(1);
    expect(JSON.parse(write.mock.calls[0]?.[0] as string)).toMatchObject({
      hookSpecificOutput: { permissionDecision: 'ask' },
    });
  });

  // 【補足】stdout への書き込み自体が失敗した場合は、エラーを握りつぶさずに呼び出し元（プロセスのエントリポイント）へ伝える。
  // 応答を返せないまま正常終了すると、Qwen Code 側で確認なしに進むおそれがあるため【推測】。
  it('propagates output failures to the process entry point', async () => {
    const input = Readable.from([JSON.stringify(validInput())]);

    await expect(
      runWriteConfirmationCli(input, {
        write: () => {
          throw new Error('broken stdout');
        },
      }),
    ).rejects.toThrow('broken stdout');
  });
});

// 【補足】正しい PreToolUse フック入力を作り、指定した項目だけ上書きするヘルパー。
// tool_input は Object.hasOwn で「キーが明示的に渡されたか」を判定するので、`tool_input: undefined` を渡して
// 入力欠落のケースを作れる（`??` だと undefined を既定値に置き換えてしまうため区別できない）。
function validInput(
  overrides: {
    hook_event_name?: unknown;
    tool_name?: unknown;
    permission_mode?: unknown;
    content?: unknown;
    tool_input?: unknown;
    extraToolInput?: boolean;
  } = {},
): Record<string, unknown> {
  const toolInput = Object.hasOwn(overrides, 'tool_input')
    ? overrides.tool_input
    : {
        content: overrides.content ?? 'repository policy',
        ...(overrides.extraToolInput ? { tenant: 'other' } : {}),
      };
  return {
    hook_event_name: overrides.hook_event_name ?? 'PreToolUse',
    tool_name: overrides.tool_name ?? 'mcp__external-context__context_remember',
    permission_mode: overrides.permission_mode ?? 'default',
    tool_input: toolInput,
  };
}
