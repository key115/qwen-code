/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /btw コマンド（"by the way"。メインの会話を止めずに、横から短い質問を
// LLM に投げる機能）の質問と回答を表示するパネル BtwMessage.tsx のテスト。
// - 回答中（isPending）/完了/エラーそれぞれの表示と操作ヒント（キャンセル・閉じる・コピー・履歴閲覧）
// - 長い回答を maxAnswerRows 行に制限し、PageDown でスクロールできること
// - ストリーミング中は末尾だけを表示すること、リトライ状態の表示
// - 通知（コピー成功/失敗）の色分け
// を検証する。
import { describe, expect, it, vi } from 'vitest';
import { render } from 'ink-testing-library';
import { act } from '@testing-library/react';
import { renderWithProviders } from '../../../test-utils/render.js';
import { KeypressProvider } from '../../contexts/KeypressContext.js';
import { Colors } from '../../colors.js';
import { BtwMessage } from './BtwMessage.js';

// Ink strips styling when stdout is not a TTY, so render each Text's color as
// a prefix. That keeps the notice's severity choice observable in the frame.
// stdout が TTY（端末）でないとき Ink はスタイルを取り除いてしまうので、各 Text の色を
// 先頭に `[色]` として描画する。こうすると通知の重要度（成功=緑 / エラー=赤）の選択を
// 描画結果の文字列から確認できる。
// 【補足】importOriginal で本物の ink を読み込み、Text だけを差し替えた部分モックにしている。
vi.mock('ink', async (importOriginal) => {
  const actual = await importOriginal<typeof import('ink')>();
  const React = await import('react');
  return {
    ...actual,
    Text: ({
      color,
      children,
    }: {
      color?: string;
      children?: React.ReactNode;
    }) =>
      React.createElement(
        actual.Text,
        null,
        color ? `[${color}]` : '',
        children,
      ),
  };
});

// 【補足】端末が PageDown キーで送るエスケープシーケンス。
const PAGE_DOWN = '\x1b[6~';

const longAnswer = (lines: number) =>
  Array.from({ length: lines }, (_, i) => `line-${i}`).join('\n');

describe('BtwMessage', () => {
  // 【補足】React.memo でラップされたコンポーネントは $$typeof が Symbol.for('react.memo') になる。
  // 親が再描画されても props が同じなら再描画しない（レイアウト再計算を減らす）ことを構造的に確認する。
  it('is wrapped in React.memo to avoid unnecessary layout rerenders', () => {
    expect((BtwMessage as unknown as { $$typeof?: symbol }).$$typeof).toBe(
      Symbol.for('react.memo'),
    );
  });

  it('renders the side question and answer', () => {
    const { lastFrame } = renderWithProviders(
      <BtwMessage
        btw={{
          question: 'side question',
          answer: 'side answer',
          isPending: false,
        }}
      />,
    );

    const output = lastFrame() ?? '';
    expect(output).toContain('/btw');
    expect(output).toContain('side question');
    expect(output).toContain('side answer');
  });

  // 【補足】回答待ちの間は「Answering...」と、キャンセル操作（Ctrl+C / Ctrl+D）の案内を出す。
  it('renders pending state with cancel hint', () => {
    const { lastFrame } = renderWithProviders(
      <BtwMessage
        btw={{
          question: 'pending question',
          answer: '',
          isPending: true,
        }}
      />,
    );

    const output = lastFrame() ?? '';
    expect(output).toContain('/btw');
    expect(output).toContain('pending question');
    expect(output).toContain('Answering...');
    expect(output).toContain('Ctrl+C');
    expect(output).toContain('Ctrl+D');
  });

  it('accepts containerWidth prop for content width calculation', () => {
    const { lastFrame } = renderWithProviders(
      <BtwMessage
        btw={{
          question: 'q',
          answer: 'some answer text',
          isPending: false,
        }}
        containerWidth={60}
      />,
    );

    const output = lastFrame() ?? '';
    expect(output).toContain('some answer text');
  });

  // 【補足】回答完了後は Space/Enter/Escape でパネルを閉じられる案内を出す。
  // 履歴を閲覧していないときは「c copy」は出さない（後述のテストと対になる）。
  it('renders dismiss hint when answer is complete', () => {
    const { lastFrame } = renderWithProviders(
      <BtwMessage
        btw={{
          question: 'q',
          answer: 'a',
          isPending: false,
        }}
      />,
    );

    const output = lastFrame() ?? '';
    expect(output).toContain('Space');
    expect(output).toContain('Enter');
    expect(output).toContain('Escape');
    expect(output).toContain('dismiss');
    expect(output).not.toContain('c copy');
  });

  // 【補足】ownRequestPending: 過去の回答を表示中でも、自分の新しい質問がまだ実行中なら
  // 「閉じる」ではなく「キャンセル」の案内を優先する。
  it('advertises cancel instead of dismiss while the own request runs', () => {
    const { lastFrame } = renderWithProviders(
      <BtwMessage
        btw={{
          question: 'older question',
          answer: 'older answer',
          isPending: false,
          ownRequestPending: true,
        }}
      />,
    );

    const output = lastFrame() ?? '';
    expect(output).toContain('Ctrl+C');
    expect(output).toContain('Ctrl+D');
    expect(output).not.toContain('dismiss');
  });

  // 【補足】PageDown キーを実際の入力経路で処理させるため、renderWithProviders ではなく
  // KeypressProvider で包んで素の render を使う（kittyProtocolEnabled=false で通常のキー解釈）。
  // rerender と空の act() は、キーハンドラの登録などの副作用（useEffect）を確実に反映させるため。
  it('caps a long answer at maxAnswerRows and scrolls the rest into view', async () => {
    const ui = (
      <KeypressProvider kittyProtocolEnabled={false}>
        <BtwMessage
          btw={{
            question: 'long question',
            answer: longAnswer(40),
            isPending: false,
          }}
          containerWidth={60}
          maxAnswerRows={4}
        />
      </KeypressProvider>
    );

    const { stdin, lastFrame, rerender } = render(ui);
    rerender(ui);
    await act(async () => {});

    // The panel shows the top of the answer and clips the rest instead of
    // growing with the content.
    // パネルは内容に合わせて伸びるのではなく、回答の先頭部分を表示し残りを切り取る。
    expect(lastFrame()).toContain('line-0');
    expect(lastFrame()).not.toContain('line-39');
    expect(lastFrame()!.split('\n').length).toBeLessThan(40);

    // The clipped rows stay reachable: PageDown moves the viewport.
    // 切り取られた行にも到達できる: PageDown で表示範囲（viewport）が移動する。
    await act(async () => {
      for (let i = 0; i < 12; i++) {
        stdin.write(PAGE_DOWN);
      }
    });
    await act(async () => {});

    expect(lastFrame()).not.toContain('line-0');
    expect(lastFrame()).toContain('line-39');
  });

  it('renders the whole answer when no maxAnswerRows is given', () => {
    const { lastFrame } = renderWithProviders(
      <BtwMessage
        btw={{
          question: 'long question',
          answer: longAnswer(40),
          isPending: false,
        }}
        containerWidth={60}
      />,
    );

    const output = lastFrame() ?? '';
    expect(output).toContain('line-0');
    expect(output).toContain('line-39');
  });

  // 【補足】ストリーミング途中の部分回答と、レート制限などによるリトライ状況（retryStatus）が
  // 表示され、「Answering...」の代わりになることを確認する。
  it('shows streamed text and retry status while pending', () => {
    const { lastFrame } = renderWithProviders(
      <BtwMessage
        btw={{
          question: 'q',
          answer: 'partial answer',
          isPending: true,
          retryStatus: 'Rate limited · retrying in 3s · attempt 1/5',
        }}
      />,
    );

    const output = lastFrame() ?? '';
    expect(output).toContain('partial answer');
    expect(output).toContain('retrying in 3s');
    expect(output).not.toContain('Answering...');
  });

  // 【補足】過去の /btw 回答が複数ある（historyCount）状態で閲覧中（browsing）なら、
  // 位置表示 (1/2)、閲覧・コピー（c）・履歴消去（x）の案内と、成功通知（緑）が出ることを確認する。
  it('shows browse, copy and clear hints when earlier answers exist', () => {
    const { lastFrame } = renderWithProviders(
      <BtwMessage
        btw={{
          question: 'older question',
          answer: 'older answer',
          isPending: false,
          historyCount: 2,
          browsePosition: 1,
          browsing: true,
          notice: { text: 'Copied to clipboard' },
        }}
      />,
    );

    const output = lastFrame() ?? '';
    expect(output).toContain('(1/2)');
    expect(output).toContain('browse earlier answers');
    expect(output).toContain('c copy');
    expect(output).toContain('x clear history');
    expect(output).toContain(`[${Colors.AccentGreen}]Copied to clipboard`);
  });

  it('advertises copy and clear only while browsing earlier answers', () => {
    const { lastFrame } = renderWithProviders(
      <BtwMessage
        btw={{
          question: 'q',
          answer: 'a',
          isPending: false,
          historyCount: 2,
        }}
      />,
    );

    const output = lastFrame() ?? '';
    expect(output).toContain('browse earlier answers');
    expect(output).not.toContain('c copy');
    expect(output).not.toContain('x clear history');
  });

  // 【補足】クリップボードへのコピー失敗（isError: true）の通知は赤で描画される。
  it('paints a failed copy notice as an error', () => {
    const { lastFrame } = renderWithProviders(
      <BtwMessage
        btw={{
          question: 'q',
          answer: 'a',
          isPending: false,
          notice: { text: 'Copy failed', isError: true },
        }}
      />,
    );

    const output = lastFrame() ?? '';
    expect(output).toContain(`[${Colors.AccentRed}]Copy failed`);
    expect(output).not.toContain(`[${Colors.AccentGreen}]Copy failed`);
  });

  // 【補足】エラー回答は Markdown として解釈せず（** を太字にせず）そのまま赤で表示する。
  // maxAnswerRows を指定したスクロール表示の経路でも同じであることを確認する。
  it('renders a settled error verbatim inside the scrollable path', () => {
    const { lastFrame } = renderWithProviders(
      <BtwMessage
        btw={{
          question: 'q',
          answer: '(API error: **429**)',
          isPending: false,
          isError: true,
        }}
        containerWidth={60}
        maxAnswerRows={6}
      />,
    );

    const output = lastFrame() ?? '';
    expect(output).toContain(`[${Colors.AccentRed}](API error: **429**)`);
  });

  it('renders an error answer without the copy hint', () => {
    const { lastFrame } = renderWithProviders(
      <BtwMessage
        btw={{
          question: 'q',
          answer: '(API error: boom)',
          isPending: false,
          isError: true,
        }}
      />,
    );

    const output = lastFrame() ?? '';
    expect(output).toContain('(API error: boom)');
    expect(output).not.toContain('c copy');
    expect(output).not.toContain('browse earlier answers');
  });

  // 【補足】ストリーミング中は最新の出力が見えることが大事なので、先頭ではなく末尾 5 行
  // （line-25〜line-29）を表示する。完了後は先頭から表示する（上のテスト）点と対照的。
  it('shows only the tail of a long streaming answer', () => {
    const { lastFrame } = renderWithProviders(
      <BtwMessage
        btw={{ question: 'q', answer: longAnswer(30), isPending: true }}
        maxAnswerRows={5}
      />,
    );

    const output = lastFrame() ?? '';
    expect(output).toContain('line-29');
    expect(output).toContain('line-25');
    expect(output).not.toContain('line-24');
  });
});
