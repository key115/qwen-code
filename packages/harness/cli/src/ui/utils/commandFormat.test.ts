/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: commandFormat.ts のテスト。スラッシュコマンドや bash 実行の入出力を、
// 会話履歴（モデルに渡す transcript）へ記録するための XML 風タグ（<command-name> など）に整形する関数群を検証する。
// 主な呼び出し元: hooks/useLocalTuiSessionOrchestrator.ts、commands/exportCommand.tsx。
import { describe, expect, it } from 'vitest';
import {
  formatBashInput,
  formatBashOutput,
  formatCommandInput,
  formatCommandOutput,
  formatRawCommandInput,
} from './commandFormat.js';

// Escape policy:
//   - User-authored input (command name / args / bash input) is inserted
//     verbatim. The user is the author of their own transcript text.
//   - External / tool output (bash stdout/stderr, local command stdout) is
//     XML-escaped so the model cannot be confused by tags emitted by tools.
// エスケープの方針。
// ユーザー自身が記録に残すテキストの作成者なので、入力したコマンド名・引数・bash の入力はそのまま挿入する。
// bash の標準出力と標準エラー、ローカルコマンドの標準出力など外部やツールからの出力は XML 用にエスケープし、モデルが出力内のタグを誤解しないようにする。

// 【補足】コマンド名と引数を <command-message> / <command-name> / <command-args> タグに整形する関数のテスト。
// 引数が空なら <command-args> を出さないこと、ユーザー入力は一切エスケープ・加工しないことを確認する。
describe('formatCommandInput', () => {
  it('passes through safe names and empty args verbatim', () => {
    expect(formatCommandInput('vim', '')).toBe(
      '<command-message>vim</command-message>\n<command-name>/vim</command-name>',
    );
  });

  it('keeps namespaced names with colons intact', () => {
    expect(formatCommandInput('foo:bar', 'hello')).toBe(
      '<command-message>foo:bar</command-message>\n<command-name>/foo:bar</command-name>\n<command-args>hello</command-args>',
    );
  });

  // 【補足】引数に閉じタグ風の文字列が含まれても、エスケープせずそのまま入れる（上記のエスケープ方針どおり）。
  it('inserts user-authored args verbatim (no XML escape)', () => {
    const out = formatCommandInput('vim', '</command-args><x>');
    expect(out).toContain('<command-args></command-args><x></command-args>');
  });

  it('inserts user-authored command names verbatim (no sanitization)', () => {
    const out = formatCommandInput('foo<script>', '');
    expect(out).toContain('<command-name>/foo<script></command-name>');
    expect(out).toContain('<command-message>foo<script></command-message>');
  });

  it('preserves non-ASCII command names verbatim', () => {
    const out = formatCommandInput('中文', 'arg');
    expect(out).toContain('<command-name>/中文</command-name>');
    expect(out).toContain('<command-args>arg</command-args>');
  });
});

// 【補足】ユーザーが入力した生の文字列（例: "/export session.txt"）を解析してから整形する関数のテスト。
// "/" で始まらなければ null を返し、サブコマンド（例: "/goal set demo" の "set demo"）は引数側に入ることを確認する。
describe('formatRawCommandInput', () => {
  it('returns null for non-slash input', () => {
    expect(formatRawCommandInput('hello')).toBeNull();
  });

  it('parses commandName and args', () => {
    const out = formatRawCommandInput('/export session.txt');
    expect(out).toContain('<command-name>/export</command-name>');
    expect(out).toContain('<command-args>session.txt</command-args>');
  });

  it('keeps nested subcommands in command arguments', () => {
    expect(formatRawCommandInput('/goal set demo')).toBe(
      '<command-message>goal</command-message>\n<command-name>/goal</command-name>\n<command-args>set demo</command-args>',
    );
  });
});

// 【補足】コマンドの出力は外部由来なので、< > が &lt; &gt; にエスケープされることを確認する。
describe('formatCommandOutput', () => {
  it('escapes XML in output payload', () => {
    const out = formatCommandOutput('a<b>c');
    expect(out).toContain('a&lt;b&gt;c');
  });
});

// 【補足】bash の入力はそのまま、標準出力・標準エラーはエスケープされる（& も &amp; になる）ことを確認する。
describe('formatBash helpers', () => {
  it('inserts bash input verbatim (no XML escape)', () => {
    expect(formatBashInput('echo <x>')).toBe('<bash-input>echo <x></bash-input>');
  });

  it('escapes bash stdout/stderr from external processes', () => {
    expect(formatBashOutput('a<b>', 'err&z')).toBe(
      '<bash-stdout>a&lt;b&gt;</bash-stdout><bash-stderr>err&amp;z</bash-stderr>',
    );
  });
});
