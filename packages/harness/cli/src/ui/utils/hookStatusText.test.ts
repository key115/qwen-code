/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: hookStatusText.ts の getHookStatusText() のテスト。
// フック（hooks: ツール実行前後などのイベントで、ユーザーが設定したスクリプトを自動実行する仕組み）が動いている間、
// 画面下部のステータス行（components/StatusRow.tsx）に「Running PreToolUse hooks… 1/3」のような文言を出す。
// 文言は i18n（多言語対応）経由で作るため、createTestI18nService('en' | 'zh-CN').get で言語ごとの翻訳関数を渡して検証する。
import { createTestI18nService } from '../../test-utils/i18n.js';

import { describe, it, expect } from 'vitest';
import type { ActiveHook } from '../types.js';
import { getHookStatusText } from './hookStatusText.js';

// 【補足】ESC は ANSI エスケープシーケンス（端末の色指定など）の開始文字、LINE_SEPARATOR は Unicode の行区切り文字（U+2028）。
// フックが出力したメッセージに含まれていても 1 行に整形されることを確認するために使う。
const ESC = String.fromCharCode(27);
const LINE_SEPARATOR = String.fromCharCode(0x2028);

// 【補足】実行中フック（ActiveHook）のテストデータを作るヘルパー。既定値に overrides を上書きする。
// index はバッチ（同じイベントで一緒に実行されるフックの集まり）内の 1 始まりの位置、total はその総数、
// settled は完了済みかどうか、statusMessage はフックの設定で指定できる表示用メッセージ。
// `Partial<T>` は T の全プロパティを省略可能にした型。
const hook = (overrides: Partial<ActiveHook> = {}): ActiveHook => ({
  eventName: 'PreToolUse',
  index: 1,
  total: 1,
  settled: false,
  ...overrides,
});

describe('getHookStatusText', () => {
  // 【補足】実行中のフックがなければ何も表示しない（undefined）。
  it('returns undefined when no hooks are active', () => {
    expect(
      getHookStatusText([], createTestI18nService('en').get),
    ).toBeUndefined();
  });

  // 【補足】フックが 1 つだけなら進捗（1/1）は出さず、イベント名だけを表示する。
  it('names the event for a single hook without progress', () => {
    expect(getHookStatusText([hook()], createTestI18nService('en').get)).toBe(
      'Running PreToolUse hook…',
    );
  });

  // 【補足】複数フック（並列実行）では、完了数 / 総数を表示する。ここでは 1 件完了で "1/3"。
  it('counts completed hooks for a parallel batch', () => {
    const hooks = [
      hook({ index: 1, total: 3, settled: true }),
      hook({ index: 2, total: 3 }),
      hook({ index: 3, total: 3 }),
    ];
    expect(getHookStatusText(hooks, createTestI18nService('en').get)).toBe(
      'Running PreToolUse hooks… 1/3',
    );
  });

  // 【補足】順次実行のバッチで最初のフックが動いている間は、まだ 0 件完了なので "0/3"。statusMessage があれば文言に使う。
  it('shows 0/n while the first hook of a sequential batch runs', () => {
    expect(
      getHookStatusText(
        [hook({ total: 3, statusMessage: 'Checking' })],
        createTestI18nService('en').get,
      ),
    ).toBe('Checking… 0/3');
  });

  // 【補足】表示するメッセージは「まだ終わっていない最初のフック」のもの。完了済みの 'Linting' ではなく 'Formatting' を出す。
  it('uses the first unfinished hook statusMessage', () => {
    const hooks = [
      hook({ index: 1, total: 2, settled: true, statusMessage: 'Linting' }),
      hook({ index: 2, total: 2, statusMessage: 'Formatting' }),
    ];
    expect(getHookStatusText(hooks, createTestI18nService('en').get)).toBe(
      'Formatting… 1/2',
    );
  });

  it('shows a single hook statusMessage without progress', () => {
    expect(
      getHookStatusText(
        [hook({ statusMessage: 'Checking' })],
        createTestI18nService('en').get,
      ),
    ).toBe('Checking…');
  });

  // 【補足】全フックが完了したら（表示を少しの間残す余韻の期間）、個別メッセージではなくイベント名の文言に戻す。
  it('falls back to the event name once every hook has finished', () => {
    const hooks = [
      hook({ eventName: 'Stop', index: 1, total: 2, settled: true }),
      hook({
        eventName: 'Stop',
        index: 2,
        total: 2,
        settled: true,
        statusMessage: 'Saving',
      }),
    ];
    expect(getHookStatusText(hooks, createTestI18nService('en').get)).toBe(
      'Running Stop hooks… 2/2',
    );
  });

  // 【補足】フックの出力は外部由来なので、色コードは取り除き、改行類は空白にして 1 行にまとめる。
  // ステータス行は 1 行の想定なので、改行が入るとレイアウトが崩れるため。
  it('collapses ANSI codes and line breaks in statusMessage onto one line', () => {
    const message = `${ESC}[31mLint${ESC}[0m\r\nphase${LINE_SEPARATOR}2\n`;
    expect(
      getHookStatusText(
        [hook({ statusMessage: message })],
        createTestI18nService('en').get,
      ),
    ).toBe('Lint phase 2…');
  });

  // 【補足】空白だけのメッセージはないものとして扱い、既定の文言を使う。
  it('ignores a whitespace-only statusMessage', () => {
    expect(
      getHookStatusText(
        [hook({ statusMessage: ' \n ' })],
        createTestI18nService('en').get,
      ),
    ).toBe('Running PreToolUse hook…');
  });

  // 【補足】第 3 引数でバッチの経過秒数を渡すと、" · Hook batch 12s" のように後ろに付く。0 秒でも表示される。
  // カスタムメッセージや完了数の表示はそのまま保たれることを、英語と中国語（zh-CN）の両方で確認する。
  it('labels batch elapsed separately while preserving custom messages and counts', () => {
    expect(
      getHookStatusText(
        [
          hook({ total: 3, settled: true }),
          hook({ index: 2, total: 3, statusMessage: 'Checking' }),
        ],
        createTestI18nService('en').get,
        12,
      ),
    ).toBe('Checking… 1/3 · Hook batch 12s');
    expect(
      getHookStatusText([hook()], createTestI18nService('en').get, 0),
    ).toBe('Running PreToolUse hook… · Hook batch 0s');
    expect(
      getHookStatusText(
        [hook({ statusMessage: '检查中' })],
        createTestI18nService('zh-CN').get,
        2,
      ),
    ).toBe('检查中… · Hook 批次 2秒');
  });

  // 【補足】中国語の翻訳文言（"正在运行" は「実行中」の意味）が使われることを確認する。
  it('renders zh-CN copy', () => {
    expect(
      getHookStatusText(
        [
          hook({ index: 1, total: 2, settled: true }),
          hook({ index: 2, total: 2 }),
        ],
        createTestI18nService('zh-CN').get,
      ),
    ).toBe('正在运行 PreToolUse hooks… 1/2');
    expect(
      getHookStatusText(
        [hook({ statusMessage: '检查中' })],
        createTestI18nService('zh-CN').get,
      ),
    ).toBe('检查中…');
  });
});
