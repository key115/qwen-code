/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { sanitizeHookName } from './sanitize.js';

// 【補足】このファイルの役割: sanitize.ts の sanitizeHookName() の単体テスト。
// sanitizeHookName() は qwen-logger.ts の logHookCallEvent() が、フック（ユーザー設定の
// 外部コマンド）名をテレメトリとして外部送信する前に呼ぶ匿名化関数。
// ここでは「フルパス（ユーザー名を含みうる）や引数（API キー等を含みうる）が確実に削られ、
// コマンドのベース名だけが残るか」を、Unix/Windows パス・相対パス・空入力など多数の形で確認する。
// これが壊れると、秘密情報や個人情報（PII）がテレメトリに漏れる恐れがある。

describe('sanitizeHookName', () => {
  // 【補足】空入力時は固定の代替名を返すこと（空文字のままだと集計上の名前が欠落するため）。
  it('should return "unknown-command" for empty string', () => {
    expect(sanitizeHookName('')).toBe('unknown-command');
  });

  it('should return "unknown-command" for whitespace-only string', () => {
    expect(sanitizeHookName('   ')).toBe('unknown-command');
    expect(sanitizeHookName('\t\n\r')).toBe('unknown-command');
  });

  it('should return "unknown-command" for null/undefined values', () => {
    // Testing the function behavior with falsy inputs
    // falsy（偽と評価される）入力に対する関数の振る舞いを確認する
    // 【注意: 実装との差異】テスト名は null/undefined だが、引数型が string のため
    // 実際には空文字列しか渡していない（実装側の `!hookName` 判定が null/undefined も弾く想定）。
    expect(sanitizeHookName('')).toBe('unknown-command');
  });

  // 【補足】パスの最後の要素だけを残し、後続の引数（--arg=value 等）も落とすことを確認する。
  it('should extract command name from full path on Unix systems', () => {
    expect(sanitizeHookName('/usr/bin/git')).toBe('git');
    expect(sanitizeHookName('/path/to/.gemini/hooks/check-secrets.sh')).toBe(
      'check-secrets.sh',
    );
    expect(sanitizeHookName('/home/user/script.py --arg=value')).toBe(
      'script.py',
    );
  });

  // 【補足】Windows のバックスラッシュ区切りパスでもベース名を取り出せることを確認する。
  it('should extract command name from full path on Windows systems', () => {
    expect(sanitizeHookName('C:\\Windows\\System32\\cmd.exe')).toBe('cmd.exe');
    expect(sanitizeHookName('C:\\Users\\User\\Documents\\test.bat /c')).toBe(
      'test.bat',
    );
  });

  // 【補足】パスを含まないコマンドは先頭トークンだけを返す（--api-key=abc123 のような引数は捨てる）。
  it('should return the command name without arguments for simple commands', () => {
    expect(sanitizeHookName('git status')).toBe('git');
    expect(sanitizeHookName('node index.js')).toBe('node');
    expect(sanitizeHookName('python script.py --api-key=abc123')).toBe(
      'python',
    );
  });

  it('should handle relative paths correctly', () => {
    expect(sanitizeHookName('./my-script.sh')).toBe('my-script.sh');
    expect(sanitizeHookName('../tools/tool.exe')).toBe('tool.exe');
  });

  // 【補足】判定は先頭トークンに対して行われるため、"python /home/user/script.py" のように
  // スクリプトパスが 2 番目に来る場合はインタプリタ名 "python" が返る。
  it('should handle complex command lines', () => {
    expect(
      sanitizeHookName(
        '/path/to/.gemini/hooks/check-secrets.sh --api-key=abc123',
      ),
    ).toBe('check-secrets.sh');
    expect(
      sanitizeHookName('python /home/user/script.py --token=xyz --verbose'),
    ).toBe('python');
  });

  it('should handle edge cases', () => {
    expect(sanitizeHookName('simple-command')).toBe('simple-command');
    expect(sanitizeHookName('one-word')).toBe('one-word');
  });

  // 【補足】区切り文字だけのパスはベース名が空になるため、代替名にフォールバックすることを確認する。
  it('should return "unknown-command" for malformed paths', () => {
    expect(sanitizeHookName('/')).toBe('unknown-command');
    expect(sanitizeHookName('\\')).toBe('unknown-command');
  });
});
