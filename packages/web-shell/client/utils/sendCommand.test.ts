import { describe, expect, it } from 'vitest';
import { parseSendCommand } from './sendCommand';

// 【補足】このファイルの役割: utils/sendCommand.ts の parseSendCommand() のテスト。
// `/send [--workspace <dir>] [--session-id <id>] <message>` 形式のスラッシュコマンド引数を解析し、
// 別のワークスペース／セッションへメッセージを送る（App.tsx から呼ばれる）。
// 戻り値は { ok: true, ... } または { ok: false, error, option? } の判別可能なユニオン型
// （discriminated union: ok の値で型が絞り込まれる。Java の Result 型に近い）。
// 解析ルール: 先頭のオプション群を読み終えた後の残りはすべてメッセージ本文（改行も保持）。

describe('parseSendCommand', () => {
  it('takes everything after the options as the message', () => {
    expect(
      parseSendCommand(
        ' --workspace backend --session-id abc-1 check the build\nthen report',
      ),
    ).toEqual({
      ok: true,
      workspace: 'backend',
      sessionId: 'abc-1',
      message: 'check the build\nthen report',
    });
  });

  // 【補足】オプションなしなら workspace/sessionId はプロパティごと存在しない（＝現在のワークスペースで新規セッション）。
  it('starts a new session in the current workspace without options', () => {
    expect(parseSendCommand(' hello there')).toEqual({
      ok: true,
      message: 'hello there',
    });
  });

  // 【補足】空白を含むパスはダブルクォートで、`--opt=value` 形式も受け付ける。
  it('reads quoted and = values', () => {
    expect(
      parseSendCommand(`--workspace "/work/my repo" --session-id=x1 go`),
    ).toEqual({
      ok: true,
      workspace: '/work/my repo',
      sessionId: 'x1',
      message: 'go',
    });
  });

  // 【補足】本文中に "--workspace" という語が出てもオプションとは解釈しない（本文を壊さないため）。
  it('treats options after the message as message text', () => {
    expect(parseSendCommand('fix --workspace flag parsing')).toEqual({
      ok: true,
      message: 'fix --workspace flag parsing',
    });
  });

  // 【補足】エラー系: 本文なし（missing-message）、値なしや閉じていない引用符（missing-value）、
  // 同じオプションの重複（duplicate-option）。option には問題のあったオプション名が入り、UI のエラー表示に使われる。
  it('refuses a missing message, value, or a repeated option', () => {
    expect(parseSendCommand('--workspace backend')).toEqual({
      ok: false,
      error: 'missing-message',
    });
    expect(parseSendCommand('--session-id')).toEqual({
      ok: false,
      error: 'missing-value',
      option: '--session-id',
    });
    expect(parseSendCommand('--workspace "/unterminated go')).toEqual({
      ok: false,
      error: 'missing-value',
      option: '--workspace',
    });
    expect(parseSendCommand('--workspace a --workspace b go')).toEqual({
      ok: false,
      error: 'duplicate-option',
      option: '--workspace',
    });
  });
});
