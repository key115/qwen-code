/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { render } from 'ink-testing-library';
import { QueuedMessageDisplay } from './QueuedMessageDisplay.js';

// 【補足】このファイルの役割: QueuedMessageDisplay（エージェントが応答中にユーザーが追加入力した
// 「送信待ちメッセージのキュー」を入力欄の上に表示する部品。AgentComposer.tsx などから使われる）のテスト。
// 検証項目: 空なら何も出さない / 最大 3 件まで表示し残りは "... (+N more)" / 空白の正規化 /
// 「Ctrl+Q でキューに入れる・編集できる」というヒントを表示し、一定回数（3 回）表示したら出さなくなること。
describe('QueuedMessageDisplay', () => {
  it('renders nothing when message queue is empty', () => {
    const { lastFrame } = render(<QueuedMessageDisplay messageQueue={[]} />);

    expect(lastFrame()).toBe('');
  });

  it('displays single queued message', () => {
    const { lastFrame } = render(
      <QueuedMessageDisplay messageQueue={['First message']} />,
    );

    const output = lastFrame();
    expect(output).toContain('First message');
  });

  it('displays multiple queued messages', () => {
    const messageQueue = [
      'First queued message',
      'Second queued message',
      'Third queued message',
    ];

    const { lastFrame } = render(
      <QueuedMessageDisplay messageQueue={messageQueue} />,
    );

    const output = lastFrame();
    expect(output).toContain('First queued message');
    expect(output).toContain('Second queued message');
    expect(output).toContain('Third queued message');
  });

  it('shows overflow indicator when more than 3 messages are queued', () => {
    const messageQueue = [
      'Message 1',
      'Message 2',
      'Message 3',
      'Message 4',
      'Message 5',
    ];

    const { lastFrame } = render(
      <QueuedMessageDisplay messageQueue={messageQueue} />,
    );

    const output = lastFrame();
    expect(output).toContain('Message 1');
    expect(output).toContain('Message 2');
    expect(output).toContain('Message 3');
    expect(output).toContain('... (+2 more)');
    expect(output).not.toContain('Message 4');
    expect(output).not.toContain('Message 5');
  });

  // 【補足】タブ・改行・連続空白を 1 つの空白にまとめて 1 行で表示することを検証
  // （複数行メッセージでキュー表示の行数が崩れないようにするため）。
  it('normalizes whitespace in messages', () => {
    const messageQueue = ['Message   with\tmultiple\n  whitespace'];

    const { lastFrame } = render(
      <QueuedMessageDisplay messageQueue={messageQueue} />,
    );

    const output = lastFrame();
    expect(output).toContain('Message with multiple whitespace');
  });

  it('shows edit hint when queue has messages', () => {
    const { lastFrame } = render(
      <QueuedMessageDisplay messageQueue={['Some message']} />,
    );

    const output = lastFrame();
    expect(output).toContain('Ctrl+Q to queue');
    expect(output).toContain('to edit queued messages');
  });

  it('hides edit hint after showing it enough times', () => {
    // Render with non-empty queue, then empty, then non-empty — repeat
    // to simulate multiple queue cycles. Hint should disappear after 3.
    //
    // 日本語
    // 「キューあり → 空 → キューあり」を繰り返し描画して、キューが何度も使われる状況を再現する。
    // ヒントは 3 回表示した後は消えるはず。
    // 【補足】実装（QueuedMessageDisplay.tsx）は「空 → 非空」になるたびに useRef のカウンタを増やし、
    // NUM_TIMES_QUEUE_HINT_SHOWN（=3）回を超えたらヒントを隠す。rerender() は同じコンポーネント
    // インスタンスを新しい props で再描画するので、ref に保持したカウンタが引き継がれる。
    // 慣れた利用者に毎回同じヒントを出し続けないための仕様。
    const { lastFrame, rerender } = render(
      <QueuedMessageDisplay messageQueue={['msg']} />,
    );
    expect(lastFrame()).toContain('to edit queued messages'); // 1st （1 回目）

    rerender(<QueuedMessageDisplay messageQueue={[]} />);
    rerender(<QueuedMessageDisplay messageQueue={['msg']} />);
    expect(lastFrame()).toContain('to edit queued messages'); // 2nd （2 回目）

    rerender(<QueuedMessageDisplay messageQueue={[]} />);
    rerender(<QueuedMessageDisplay messageQueue={['msg']} />);
    expect(lastFrame()).toContain('to edit queued messages'); // 3rd （3 回目）

    rerender(<QueuedMessageDisplay messageQueue={[]} />);
    rerender(<QueuedMessageDisplay messageQueue={['msg']} />);
    expect(lastFrame()).not.toContain('to edit queued messages'); // 4th — hidden （4 回目は非表示）
  });
});
