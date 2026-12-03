/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: shellQuoting.ts（シェルコマンドを eval で安全に実行するためのクォート処理）の単体テスト。
// utils/shell/bashProvider.ts は、LLM が生成したシェルコマンドを「スナップショットを source → eval '<コマンド>'」
// の形で実行する。その際にコマンド文字列を壊さずに 1 つの引数へ包む必要があり、それをここで検証する。
// 主な観点:
// - singleQuoteForEval: シングルクォートで囲み、内部の ' を '"'"' に置換する定番手法
// - hasStdinRedirect / shouldAddStdinRedirect: 標準入力待ちでハングしないよう `< /dev/null` を付けるべきかの判定
// - rewriteWindowsNullRedirect: Windows 流の >nul を bash で通じる >/dev/null に書き換える
// - quoteShellCommand: ヒアドキュメント / 複数行文字列 / 通常コマンドの 3 経路の使い分け
import { describe, it, expect } from 'vitest';

import {
  quoteShellCommand,
  hasStdinRedirect,
  shouldAddStdinRedirect,
  rewriteWindowsNullRedirect,
  singleQuoteForEval,
} from './shellQuoting.js';

// 【補足】eval 用のシングルクォート化。シングルクォート内では $ や && などが展開されないため、
// 文字列をそのまま 1 つの値として渡せる。唯一扱えない ' だけを '"'"'（閉じる→" で囲んだ ' →開く）で表現する。
describe('singleQuoteForEval', () => {
  it('wraps a simple string in single quotes', () => {
    expect(singleQuoteForEval('hello')).toBe("'hello'");
  });

  it('handles empty string', () => {
    expect(singleQuoteForEval('')).toBe("''");
  });

  it('escapes embedded single quotes', () => {
    expect(singleQuoteForEval("it's")).toBe("'it'\"'\"'s'");
  });

  it('escapes multiple embedded single quotes', () => {
    expect(singleQuoteForEval("a'b'c")).toBe("'a'\"'\"'b'\"'\"'c'");
  });

  it('preserves double quotes without escaping', () => {
    expect(singleQuoteForEval('say "hi"')).toBe('\'say "hi"\'');
  });

  it('preserves special characters inside single quotes', () => {
    expect(singleQuoteForEval('$HOME && rm -rf /')).toBe("'$HOME && rm -rf /'");
  });
});

// 【補足】既存の標準入力リダイレクト（< file）の検出。ヒアドキュメント（<<）やプロセス置換（<(）は
// リダイレクトではないので誤検出しないこと、出力リダイレクト（>）にも反応しないことを確認する。
describe('hasStdinRedirect', () => {
  it('detects < file redirect', () => {
    expect(hasStdinRedirect('cat < input.txt')).toBe(true);
  });

  it('detects < /dev/null redirect', () => {
    expect(hasStdinRedirect('some_cmd < /dev/null')).toBe(true);
  });

  it('detects redirect at start of command', () => {
    expect(hasStdinRedirect('< input.txt cat')).toBe(true);
  });

  it('detects redirect after semicolon', () => {
    expect(hasStdinRedirect('echo hi; cat < file.txt')).toBe(true);
  });

  it('detects redirect after pipe', () => {
    expect(hasStdinRedirect('echo hi | cat < file.txt')).toBe(true);
  });

  it('does not match heredoc operator <<', () => {
    expect(hasStdinRedirect('cat <<EOF\nhello\nEOF')).toBe(false);
  });

  it('does not match process substitution <(', () => {
    expect(hasStdinRedirect('diff <(ls dir1) <(ls dir2)')).toBe(false);
  });

  it('returns false for command with no redirect', () => {
    expect(hasStdinRedirect('echo hello world')).toBe(false);
  });

  it('returns false for output redirect only', () => {
    expect(hasStdinRedirect('echo hello > output.txt')).toBe(false);
  });
});

// 【補足】`< /dev/null` を付けるべきかの判定。標準入力を読むコマンド（例: 対話的に入力を待つもの）が
// エージェント実行中に永久に待ち続けるのを防ぐために付ける。ただしヒアドキュメントや既存の入力リダイレクトが
// ある場合は、付けると入力が上書きされて壊れるので付けない。
describe('shouldAddStdinRedirect', () => {
  it('returns false for heredoc commands', () => {
    expect(shouldAddStdinRedirect('cat <<EOF\nhello\nEOF')).toBe(false);
  });

  it('returns false for heredoc with quoted delimiter', () => {
    expect(shouldAddStdinRedirect("cat <<'EOF'\nhello\nEOF")).toBe(false);
  });

  it('returns false when stdin redirect already exists', () => {
    expect(shouldAddStdinRedirect('cat < input.txt')).toBe(false);
  });

  it('returns false when /dev/null redirect exists', () => {
    expect(shouldAddStdinRedirect('cmd < /dev/null')).toBe(false);
  });

  it('returns true for a regular command', () => {
    expect(shouldAddStdinRedirect('echo hello')).toBe(true);
  });

  it('returns true for command with output redirect only', () => {
    expect(shouldAddStdinRedirect('echo hello > out.txt')).toBe(true);
  });

  it('returns true for piped commands without stdin redirect', () => {
    expect(shouldAddStdinRedirect('ls | grep foo')).toBe(true);
  });
});

// 【補足】Windows 上の Git Bash 等では、LLM が cmd.exe 流に「>nul」と書くことがある。
// bash では nul という名前のファイルが作られてしまうため /dev/null に書き換える。
// 大文字小文字を問わず、2>nul・&>nul・>>nul にも対応し、「nullable」のような単語の一部は書き換えないことを確認する。
describe('rewriteWindowsNullRedirect', () => {
  it('rewrites >nul to >/dev/null', () => {
    expect(rewriteWindowsNullRedirect('echo hello >nul')).toBe(
      'echo hello >/dev/null',
    );
  });

  it('rewrites >NUL (uppercase) to >/dev/null', () => {
    expect(rewriteWindowsNullRedirect('echo hello >NUL')).toBe(
      'echo hello >/dev/null',
    );
  });

  it('rewrites 2>nul to 2>/dev/null', () => {
    expect(rewriteWindowsNullRedirect('cmd 2>nul')).toBe('cmd 2>/dev/null');
  });

  it('rewrites &>nul to &>/dev/null', () => {
    expect(rewriteWindowsNullRedirect('cmd &>nul')).toBe('cmd &>/dev/null');
  });

  it('rewrites >>nul to >>/dev/null', () => {
    expect(rewriteWindowsNullRedirect('cmd >>nul')).toBe('cmd >>/dev/null');
  });

  it('rewrites >nul with space before nul', () => {
    expect(rewriteWindowsNullRedirect('echo hello > nul')).toBe(
      'echo hello > /dev/null',
    );
  });

  it('handles mixed case (>Nul)', () => {
    expect(rewriteWindowsNullRedirect('cmd >Nul')).toBe('cmd >/dev/null');
  });

  it('rewrites multiple nul redirects in one command', () => {
    expect(rewriteWindowsNullRedirect('cmd >nul 2>nul')).toBe(
      'cmd >/dev/null 2>/dev/null',
    );
  });

  it('does not rewrite when nul is part of a longer word', () => {
    expect(rewriteWindowsNullRedirect('echo nullable')).toBe('echo nullable');
  });

  it('leaves commands without nul redirects unchanged', () => {
    expect(rewriteWindowsNullRedirect('echo hello > /dev/null')).toBe(
      'echo hello > /dev/null',
    );
  });
});

describe('quoteShellCommand', () => {
  // 【補足】ヒアドキュメント経路: shell-quote ライブラリを使うと改行や区切り文字が壊れるため、手動のシングルクォート化を使い、
  // `< /dev/null` も付けない（ヒアドキュメント自体が標準入力になるため）。区切り文字の各種書式（'EOF', "EOF", <<-）を確認する。
  describe('heredoc path', () => {
    it('single-quotes a heredoc command', () => {
      const cmd = 'cat <<EOF\nhello\nEOF';
      const result = quoteShellCommand(cmd);
      expect(result).toBe(singleQuoteForEval(cmd));
    });

    it('does not append stdin redirect for heredocs even when addStdinRedirect is true', () => {
      const cmd = 'cat <<EOF\nhello\nEOF';
      const result = quoteShellCommand(cmd, true);
      expect(result).not.toContain('< /dev/null');
    });

    it('handles heredoc with quoted delimiter', () => {
      const cmd = "cat <<'END'\nsome text\nEND";
      const result = quoteShellCommand(cmd);
      expect(result).toBe(singleQuoteForEval(cmd));
    });

    it('handles heredoc with double-quoted delimiter', () => {
      const cmd = 'cat <<"END"\nsome text\nEND';
      const result = quoteShellCommand(cmd);
      expect(result).toBe(singleQuoteForEval(cmd));
    });

    it('handles heredoc with dash (<<-)', () => {
      const cmd = 'cat <<-EOF\n\thello\n\tEOF';
      const result = quoteShellCommand(cmd);
      expect(result).toBe(singleQuoteForEval(cmd));
    });
  });

  // 【補足】クォート内に改行を含むコマンドの経路: 手動シングルクォート化したうえで、指定があれば `< /dev/null` を付ける。
  describe('multiline string path', () => {
    it('single-quotes a command with multiline single-quoted string and adds redirect', () => {
      const cmd = "echo 'hello\nworld'";
      const result = quoteShellCommand(cmd, true);
      expect(result).toBe(singleQuoteForEval(cmd) + ' < /dev/null');
    });

    it('single-quotes a command with multiline double-quoted string and adds redirect', () => {
      const cmd = 'echo "hello\nworld"';
      const result = quoteShellCommand(cmd, true);
      expect(result).toBe(singleQuoteForEval(cmd) + ' < /dev/null');
    });

    it('does not add redirect when addStdinRedirect is false', () => {
      const cmd = "echo 'hello\nworld'";
      const result = quoteShellCommand(cmd, false);
      expect(result).toBe(singleQuoteForEval(cmd));
    });
  });

  // 【補足】通常コマンドの経路: shell-quote ライブラリでクォートし、既定で `< /dev/null` を付ける。
  describe('regular command path', () => {
    it('quotes a simple command with stdin redirect by default', () => {
      const result = quoteShellCommand('echo hello');
      expect(result).toContain('echo hello');
      expect(result).toContain('/dev/null');
    });

    it('quotes a simple command without stdin redirect when disabled', () => {
      const result = quoteShellCommand('echo hello', false);
      expect(result).not.toContain('/dev/null');
    });

    it('defaults addStdinRedirect to true', () => {
      const withDefault = quoteShellCommand('ls -la');
      const withExplicitTrue = quoteShellCommand('ls -la', true);
      expect(withDefault).toBe(withExplicitTrue);
    });

    it('properly escapes special characters in regular commands', () => {
      const result = quoteShellCommand('echo $HOME', false);
      // shell-quote should escape the dollar sign
      // shell-quote がドル記号をエスケープするはず（$HOME が展開されないこと）
      expect(result).toContain('HOME');
    });
  });
});
