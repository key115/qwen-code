/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  GOAL_CLEAR_KEYWORDS,
  goalArgOf,
  isGoalClearCommand,
  isGoalClearKeyword,
  parseWebShellGoalCommand,
} from './goalCondition';

// 【補足】このファイルの役割: utils/goalCondition.ts（/goal コマンドの解析）の単体テスト。
// /goal はエージェントに自律目標（Goal）を設定するスラッシュコマンドで、
// `/goal <目標文>` で設定、`/goal pause|resume|clear` などで制御する。
// CLI 側（packages/cli/src/ui/commands/goalCommand.ts）が文法の正本（authority）で、
// Web Shell 側はブラウザ用にその文法を複製している。ずれると「目標文のつもりが解除コマンド扱い」
// のような事故になるため、解析結果と解除キーワードの一致を細かく検証する。

describe('parseWebShellGoalCommand', () => {
  it.each([
    ['/goal', { kind: 'status' }],
    ['/goal ship it', { kind: 'set', objective: 'ship it' }],
    ['/goal set ship it', { kind: 'set', objective: 'ship it' }],
    ['/goal edit safer', { kind: 'edit', objective: 'safer' }],
    ['/goal pause', { kind: 'pause' }],
    ['/goal resume', { kind: 'resume' }],
    ['/goal clear', { kind: 'clear' }],
    ['/goal stop', { kind: 'clear' }],
  ])('parses %s', (input, expected) => {
    expect(parseWebShellGoalCommand(input)).toEqual(expected);
  });

  it('rejects set and edit without an objective', () => {
    expect(parseWebShellGoalCommand('/goal set').kind).toBe('error');
    expect(parseWebShellGoalCommand('/goal edit').kind).toBe('error');
  });
});

describe('goalArgOf', () => {
  it('returns an empty string for a bare /goal', () => {
    expect(goalArgOf('/goal')).toBe('');
    expect(goalArgOf('/goal   ')).toBe('');
  });

  it('returns the condition, trimmed', () => {
    expect(goalArgOf('/goal  ship it  ')).toBe('ship it');
  });

  it('is case-insensitive on the command itself', () => {
    expect(goalArgOf('/GOAL ship it')).toBe('ship it');
  });

  it('keeps a multi-line condition intact', () => {
    expect(goalArgOf('/goal line one\nline two')).toBe('line one\nline two');
  });

  // 【補足】正規表現の単語境界 `\b` により、/goalkeeper のような別コマンドは対象外になる。
  // 認識できない入力はそのまま返す仕様。
  it('does not strip a command that merely starts with goal', () => {
    expect(goalArgOf('/goalkeeper x')).toBe('/goalkeeper x');
  });
});

describe('isGoalClearKeyword', () => {
  it.each([...GOAL_CLEAR_KEYWORDS])('treats %s as a clear keyword', (word) => {
    expect(isGoalClearKeyword(word)).toBe(true);
  });

  it('ignores surrounding whitespace and case', () => {
    expect(isGoalClearKeyword('  Clear ')).toBe(true);
    expect(isGoalClearKeyword('CANCEL')).toBe(true);
  });

  // 【補足】「clear the build cache」は解除ではなく正当な目標文。キーワードを含むだけで
  // 解除扱いすると、設定したはずの Goal が即座に消えてしまう。
  it('does not match a real condition that merely contains a keyword', () => {
    expect(isGoalClearKeyword('clear the build cache')).toBe(false);
    expect(isGoalClearKeyword('stop the flaky test from failing')).toBe(false);
  });

  it('does not match an empty condition', () => {
    expect(isGoalClearKeyword('')).toBe(false);
  });
});

describe('isGoalClearCommand', () => {
  it('matches /goal <clear-keyword> in any case', () => {
    expect(isGoalClearCommand('/goal clear')).toBe(true);
    expect(isGoalClearCommand('/goal  STOP ')).toBe(true);
  });

  it('does not match a bare /goal', () => {
    expect(isGoalClearCommand('/goal')).toBe(false);
  });

  it('does not match /goal <condition>', () => {
    expect(isGoalClearCommand('/goal clear the build cache')).toBe(false);
  });

  it('requires the /goal prefix, so a bare keyword is just a message', () => {
    // `goalArgOf` returns text it does not recognise unchanged, so without an
    // explicit prefix check these all fell through to the keyword test and
    // answered true. "clear" and "stop" are ordinary things to type in a chat
    // box; treating them as goal-clear commands would be a live bug the moment
    // a caller stopped pre-validating the prefix itself.
    //
    // 日本語
    // `goalArgOf` は認識できない文字列をそのまま返すので、明示的なプレフィックス確認がないと
    // これらはすべてキーワード判定に落ちて true を返していた。"clear" や "stop" はチャット欄に
    // 普通に打つ言葉であり、それを Goal 解除コマンドとして扱うと、呼び出し側が自前で
    // プレフィックスを事前確認しなくなった瞬間に実害のあるバグになる。
    expect(isGoalClearCommand('clear')).toBe(false);
    expect(isGoalClearCommand('stop')).toBe(false);
    expect(isGoalClearCommand('  CANCEL  ')).toBe(false);
    expect(isGoalClearCommand('/goalie clear')).toBe(false);
    expect(isGoalClearCommand('please /goal clear')).toBe(false);
  });
});

describe('the CLI is the authority on the clear keywords', () => {
  // The Web Shell client bundles for the browser and does not depend on
  // `@qwen-code/qwen-code-core`, so this set cannot simply be imported from the
  // package that enforces it. It is duplicated, and a comment asking the next
  // person to "keep in sync" is not a mechanism. Read the CLI source and
  // compare. Drift here is silent and user-visible: the form would accept a
  // condition the daemon then reads as a command, clearing the goal it just
  // set.
  //
  // 日本語
  // Web Shell のクライアントはブラウザ向けにバンドルされ `@qwen-code/qwen-code-core` に依存しないため、
  // このキーワード集合を、それを実際に適用するパッケージから単純に import できない。
  // そのため複製しているが、「同期を保つこと」と次の人に頼むコメントは仕組み（mechanism）ではない。
  // そこで CLI のソースを読んで比較する。ここでのずれは気づかれにくいうえユーザーに見える:
  // フォームが受け付けた目標文を daemon がコマンドとして解釈し、設定したばかりの Goal を解除してしまう。
  // 【補足】手順: (1) import.meta.url（ESM で現在ファイルの URL を表す。CommonJS の __filename 相当）から
  // リポジトリのルートを求め、(2) goalCommand.ts をテキストとして読み、(3) 正規表現で
  // `const CLEAR_KEYWORDS = new Set([...])` の中身を抜き出し、(4) 並べ替えて集合として比較する。
  const repoRoot = fileURLToPath(new URL('../../../..', import.meta.url));
  const read = (relative: string) =>
    readFileSync(join(repoRoot, relative), 'utf8');

  it('agrees with goalCommand.ts on the clear keywords', () => {
    const source = read('packages/cli/src/ui/commands/goalCommand.ts');
    const literal = /const CLEAR_KEYWORDS = new Set\(\[([^\]]*)\]\)/.exec(
      source,
    );
    expect(
      literal,
      'CLEAR_KEYWORDS literal not found in goalCommand.ts',
    ).not.toBeNull();
    const cliKeywords = [...literal![1].matchAll(/'([^']+)'/g)].map(
      (m) => m[1],
    );

    expect(cliKeywords.length).toBeGreaterThan(0);
    expect([...cliKeywords].sort()).toEqual([...GOAL_CLEAR_KEYWORDS].sort());
  });
});
