import { describe, expect, it } from 'vitest';
import { titleFromPrompt } from './sessionTitleFromPrompt';

// 【補足】このファイルの役割: utils/sessionTitleFromPrompt.ts の titleFromPrompt() のテスト。
// セッション一覧に表示するタイトルを、最初のユーザープロンプトから「そのまま使える場合だけ」作る関数
// （App.tsx で新規セッション作成時に、createAndAttachSessionForPrompt へ初期タイトルとして渡される）。
// 使えない場合は undefined を返し、初期タイトルなしでセッションが作られる。
// 採用条件: 1 行・4〜40 文字・制御文字なし・空でない。Markdown 記号や末尾の句読点は除去する。
// テスト中の中国語は「ログインボタンがモバイルでずれるのを修正」の意味。

describe('titleFromPrompt', () => {
  it('uses a short single-line prompt as-is', () => {
    expect(titleFromPrompt('修复登录按钮在移动端错位')).toBe(
      '修复登录按钮在移动端错位',
    );
    expect(titleFromPrompt('  fix login button on mobile  ')).toBe(
      'fix login button on mobile',
    );
  });

  it('keeps a slash command that carries arguments', () => {
    expect(titleFromPrompt('/verify-pr 15361')).toBe('/verify-pr 15361');
  });

  // 【補足】引数のない "/review" だけではセッション内容が分からないのでタイトルにしない。
  it('rejects a bare slash command', () => {
    expect(titleFromPrompt('/review')).toBeUndefined();
  });

  it('rejects multi-line prompts', () => {
    expect(titleFromPrompt('Fix login\non mobile')).toBeUndefined();
    expect(titleFromPrompt('Fix login\r\non mobile')).toBeUndefined();
  });

  // 【補足】文字数の境界値: 3 文字は不可、4 文字は可、40 文字は可、41 文字は不可。
  it('rejects prompts outside the 4-40 character window', () => {
    expect(titleFromPrompt('abc')).toBeUndefined();
    expect(titleFromPrompt('修复')).toBeUndefined();
    expect(titleFromPrompt('abcd')).toBe('abcd');
    expect(titleFromPrompt('a'.repeat(40))).toBe('a'.repeat(40));
    expect(titleFromPrompt('a'.repeat(41))).toBeUndefined();
  });

  it('strips markdown markers and trailing punctuation', () => {
    expect(titleFromPrompt('## Fix login button')).toBe('Fix login button');
    expect(titleFromPrompt('- 修复登录按钮')).toBe('修复登录按钮');
    expect(titleFromPrompt('Fix login button.')).toBe('Fix login button');
    expect(titleFromPrompt('修复登录按钮。')).toBe('修复登录按钮');
  });

  it('collapses internal whitespace', () => {
    expect(titleFromPrompt('fix   login')).toBe('fix login');
    expect(titleFromPrompt('fix\tlogin')).toBe('fix login');
  });

  // 【補足】ANSI エスケープ（\u001b[31m＝端末の赤色指定）や NUL 文字を含むものは
  // 表示崩れや偽装の恐れがあるため採用しない。
  it('rejects control characters', () => {
    expect(titleFromPrompt('fix \u001b[31mred')).toBeUndefined();
    expect(titleFromPrompt('fix\u0000login')).toBeUndefined();
  });

  it('rejects blank prompts', () => {
    expect(titleFromPrompt('')).toBeUndefined();
    expect(titleFromPrompt('   ')).toBeUndefined();
    expect(titleFromPrompt('\n')).toBeUndefined();
  });
});
