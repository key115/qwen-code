/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】このファイルの役割: hook-matcher.ts の matchesHookPattern() の総合テスト。
// フック設定の `matcher`（例: "Bash"、"read_.*|edit"、"*"）がイベントの対象（ツール名・通知種別・ファイルパス等）に
// マッチするかの規則を網羅的に検証する。主な利用元は hookPlanner.ts（実行フックの選定）や sessionHooksManager.ts。
// 検証する規則: 全一致系（空・*・.*）、完全一致、| 区切りリストの要素ごとの判定、アンカー無し正規表現、
// 空要素の無視、エスケープされた | や空白の扱い、[...] やグループ内の |、^ / ( 始まりはそのままコンパイル、
// 不正な正規表現は警告 1 回で不一致、別名（aliases）は完全一致のみ。
// 注意: TS の文字列リテラル内の `\\` は実際のバックスラッシュ 1 文字。
//
// 【補足】vi.hoisted() は vi.mock() より先に評価される値を作る仕組み（vi.mock はファイル先頭に巻き上げられるため、
// 普通の const は参照できない）。ここではデバッグロガーの warn をモックし、不正な正規表現の警告回数を検証できるようにしている。
const { warn } = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock('../utils/debugLogger.js', () => ({
  createDebugLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn,
    error: vi.fn(),
  }),
}));

import { matchesHookPattern } from './hook-matcher.js';

describe('matchesHookPattern', () => {
  beforeEach(() => {
    warn.mockClear();
  });

  // 【補足】%j は JSON 形式で値を表示するフォーマット指定（空文字や空白もテスト名で区別できる）。
  it.each(['', '  ', '*', '.*'])('matches everything with %j', (matcher) => {
    expect(matchesHookPattern(matcher, 'anything')).toBe(true);
  });

  // 【補足】完全一致の基本形。通知種別（idle_prompt 等）のような値に対する照合を想定。
  it('matches the subject exactly', () => {
    expect(matchesHookPattern('idle_prompt', 'idle_prompt')).toBe(true);
    expect(matchesHookPattern('idle_prompt', 'auth_success')).toBe(false);
  });

  // 【補足】| 区切りのリストは、要素前後の空白を無視して要素単位で完全一致を試みる。
  it('matches entries of a pipe-separated list exactly, ignoring spaces', () => {
    expect(
      matchesHookPattern('permission_prompt | idle_prompt', 'idle_prompt'),
    ).toBe(true);
    expect(
      matchesHookPattern('permission_prompt|idle_prompt', 'auth_success'),
    ).toBe(false);
  });

  // 【補足】アンカー無しなので 'read' は 'read_file' に部分一致する。^...$ を付ければ全体一致を強制できる。
  it('treats other matchers as unanchored regular expressions', () => {
    expect(matchesHookPattern('read', 'read_file')).toBe(true);
    expect(matchesHookPattern('^elicitation_', 'elicitation_dialog')).toBe(
      true,
    );
    expect(matchesHookPattern('^(write|edit)$', 'write_file')).toBe(false);
  });

  // 【補足】要素のどれかが '*' ならすべてにマッチ。'read_.*|edit' は正規表現として read_file に一致し、write_file には一致しない。
  it('decides a pipe-separated list entry by entry', () => {
    expect(matchesHookPattern('Bash|*', 'write_file')).toBe(true);
    expect(matchesHookPattern('read_.*|edit', 'read_file')).toBe(true);
    expect(matchesHookPattern('read_.*|edit', 'write_file')).toBe(false);
  });

  // 【補足】末尾の | や || による空要素は、そのまま正規表現にすると空パターン（＝何にでもマッチ）になってしまう。
  // 空要素を捨てて組み直すことで、設定ミスでフックが全ツールに発火する事故を防ぐ。
  it('ignores empty list entries instead of matching everything', () => {
    expect(matchesHookPattern('write_file|edit|', 'run_shell_command')).toBe(
      false,
    );
    expect(matchesHookPattern('write_file||edit', 'run_shell_command')).toBe(
      false,
    );
    expect(matchesHookPattern('|', 'run_shell_command')).toBe(false);
    expect(matchesHookPattern('write_file|edit|', 'edit')).toBe(true);
  });

  // 【補足】グループ ( ) 内の | は分割されず、'a(b|c)' 全体が 1 つの正規表現として扱われる。
  it('still reads a group that spans the pipe as one regex', () => {
    expect(matchesHookPattern('a(b|c)', 'ab')).toBe(true);
  });

  // 【補足】グループを含むパターンでも、外側の余計な末尾 | は取り除かれ、全一致にはならない。
  it('drops a stray pipe before reading a group that spans the pipe', () => {
    expect(matchesHookPattern('read_(file|edit)|', 'read_file')).toBe(true);
    expect(matchesHookPattern('read_(file|edit)|', 'write_file')).toBe(false);
  });

  // 【補足】エスケープされた \| はリテラルの | 文字。'notes\|todo\.md' は "notes|todo.md" という文字列にのみ一致し、
  // 'todo\.md' 単独の要素として照合されることはない。
  it('never matches a list entry on its own as a regex', () => {
    expect(matchesHookPattern('notes\\|todo\\.md', 'docs/todo.md')).toBe(false);
    expect(matchesHookPattern('notes\\|todo\\.md', 'docs/notes|todo.md')).toBe(
      true,
    );
  });

  // 【補足】'read_.* | write_.*' は空白を除いて 'read_.*|write_.*' として組み直される。
  it('trims list entries before rebuilding the regular expression', () => {
    expect(matchesHookPattern('read_.* | edit', 'read_file')).toBe(true);
    expect(matchesHookPattern('read_.* | write_.*', 'write_file')).toBe(true);
    expect(matchesHookPattern('read_.* | write_.*', 'run_shell_command')).toBe(
      false,
    );
  });

  // 【補足】要素端のエスケープされた空白（\ ）は正規表現の一部として残す（要素単位 trim の境界条件）。
  it('keeps an escaped space at the edge of a list entry', () => {
    expect(matchesHookPattern('\\.env\\ |\\.pem', '/x/secrets.pem')).toBe(true);
    expect(matchesHookPattern('\\.env\\ |\\.pem', 'a.env ')).toBe(true);
    expect(matchesHookPattern('\\.env\\ |\\.pem', 'a.env')).toBe(false);
    expect(matchesHookPattern('write_file\\ |note.*', 'notebook_edit')).toBe(
      true,
    );
    expect(matchesHookPattern('read_.* | edit', 'read_file')).toBe(true);
  });

  // 【補足】偶数個のバックスラッシュ（\\ ＝リテラルの \）の後の空白は余白なので削られる。
  it('trims a space after an escaped backslash at a list entry edge', () => {
    expect(matchesHookPattern('C:\\\\temp\\\\ |x', 'C:\\temp\\')).toBe(true);
  });

  // 【補足】エスケープされた | では分割しない。分割後に単独でコンパイルされて不正な正規表現になる（＝警告が出る）ことも無いことを確認する。
  it('never splits a list on an escaped pipe', () => {
    expect(matchesHookPattern('notes\\|', 'x/notes|y')).toBe(true);
    expect(matchesHookPattern('a\\||b', 'b')).toBe(true);
    expect(warn).not.toHaveBeenCalled();
    expect(matchesHookPattern('foo\\|bar', 'bar')).toBe(false);
  });

  // 【補足】文字クラス [ |] やグループ (b | c) 内の | は正規表現の一部であり、周りの空白も意味を持つので削らない。
  it('keeps a pipe inside a character class or group, with its spaces', () => {
    expect(matchesHookPattern('foo[ |]bar', 'foo bar')).toBe(true);
    expect(matchesHookPattern('foo[ |]bar', 'foo|bar')).toBe(true);
    expect(matchesHookPattern('a(b | c)', 'a c')).toBe(true);
    expect(matchesHookPattern('a(b | c)', 'ac')).toBe(false);
  });

  // 【補足】Windows パスのような 'C:\\temp\\|D:\\data\\|' では、| の直前は「エスケープされたバックスラッシュ」なので
  // | はエスケープされておらず区切りとして働く。末尾の空要素も捨てられるので全一致にはならない。
  it('splits on a pipe that follows an escaped backslash', () => {
    const paths = 'C:\\\\temp\\\\|D:\\\\data\\\\|';
    expect(matchesHookPattern(paths, 'ANYTHING_AT_ALL')).toBe(false);
    expect(matchesHookPattern(paths, 'D:\\data\\notes.md')).toBe(true);
    expect(matchesHookPattern('a\\\\|', 'ANYTHING_AT_ALL')).toBe(false);
  });

  // 【補足】^ や ( で始まる matcher は利用者が正規表現を意図していると見なし、書かれたままコンパイルする。
  // そのため末尾の | により空の選択肢ができ、すべてにマッチする（仕様として明記されている挙動）。
  it('compiles a matcher that starts with ^ or ( exactly as written', () => {
    expect(matchesHookPattern('^write_file|', 'run_shell_command')).toBe(true);
    expect(matchesHookPattern('(write_file)|', 'run_shell_command')).toBe(true);
  });

  // 【補足】警告（debugLogger.warn）は matcher 全体のコンパイル失敗時のみ 1 回出る。正常なグループでは出ない。
  it('warns only about a matcher that does not compile as a whole', () => {
    expect(matchesHookPattern('a(b|c)', 'ab')).toBe(true);
    expect(matchesHookPattern('read_(file|edit)', 'read_file')).toBe(true);
    expect(warn).not.toHaveBeenCalled();

    expect(matchesHookPattern('[invalid(regex', 'bash')).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  // 【補足】別名（ツールの表示名や旧名）は完全一致のみ。'^Write' のような正規表現で別名 'WriteFile' が拾われることはない。
  // 別名によって正規表現のマッチ範囲が意図せず広がるのを防ぐため。
  it('matches aliases exactly but never through a regex', () => {
    const aliases = ['WriteFile', 'write_file'];
    expect(matchesHookPattern('WriteFile', 'write_file', { aliases })).toBe(
      true,
    );
    expect(
      matchesHookPattern('Edit|WriteFile', 'write_file', { aliases }),
    ).toBe(true);
    expect(matchesHookPattern('^Write', 'write_file', { aliases })).toBe(false);
  });

  // 【補足】不正な正規表現でも例外を投げず false を返す。ただし完全一致の判定は正規表現より前に行われるので、文字列が完全一致すれば true。
  it('does not throw on an invalid regex and still allows an exact match', () => {
    expect(matchesHookPattern('[invalid(regex', 'bash')).toBe(false);
    expect(matchesHookPattern('[invalid(regex', '[invalid(regex')).toBe(true);
  });
});
