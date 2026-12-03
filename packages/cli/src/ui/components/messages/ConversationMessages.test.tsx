/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 会話履歴に表示されるアシスタントの返答（AssistantMessage）と
// モデルの思考過程（ThinkMessage。reasoning/thinking 出力）、およびそれらの続き部分
// （*Content。長い出力が複数の履歴項目に分割されたときの 2 つ目以降）を描画する
// ConversationMessages.tsx のテスト。
// - アシスタントが返した画像を TerminalImage で表示し、表示しきれない枚数を「+N more images」と出すこと
// - ストリーミング中（isPending）は画像の高さ予算を分け合うこと
// - 思考ブロックは既定で折りたたまれ、展開キー（toggleKeyHint）の案内と所要時間（Thought for 15s 等）を出すこと
// を検証する。
// describe/it/expect は import していないが、vitest の globals 設定でグローバルに使える。
import { render } from 'ink-testing-library';
import { Text } from 'ink';
import { vi } from 'vitest';
import {
  AssistantMessage,
  AssistantMessageContent,
  ThinkMessage,
  ThinkMessageContent,
  toggleKeyHint,
} from './ConversationMessages.js';

// 【補足】端末に画像を描く TerminalImage をモックし、MIME タイプと渡された高さ予算だけを文字列で出す。
// 実際の画像プロトコル（iTerm2/Kitty 等）に依存せず、「どの高さが渡されたか」を検証できるようにするため。
vi.mock('../TerminalImage.js', () => ({
  TerminalImage: ({
    image,
    availableTerminalHeight,
  }: {
    image: { mimeType: string };
    availableTerminalHeight?: number;
  }) => (
    <Text>
      MockTerminalImage:{image.mimeType}:height=
      {availableTerminalHeight ?? 'undef'}
    </Text>
  ),
}));

describe('<AssistantMessage />', () => {
  it('routes assistant images through TerminalImage', () => {
    const { lastFrame } = render(
      <AssistantMessage
        text=""
        images={[{ data: 'aW1hZ2U=', mimeType: 'image/png' }]}
        isPending={false}
        contentWidth={80}
      />,
    );

    expect(lastFrame()).toContain('MockTerminalImage:image/png');
  });

  it('renders the number of omitted images', () => {
    const { lastFrame } = render(
      <AssistantMessage
        text=""
        omittedImageCount={2}
        isPending={false}
        contentWidth={80}
      />,
    );

    expect(lastFrame()).toContain('[+2 more images]');
  });

  // 【補足】ストリーミング中はテキストの行も表示するため、残り高さ 20 から本文分などを差し引き、
  // 2 枚の画像で分け合った結果が 1 枚あたり 6 行になることを確認する。
  it('shares the pending height budget across assistant images', () => {
    const { lastFrame } = render(
      <AssistantMessage
        text="streaming"
        images={[
          { data: 'Zmlyc3Q=', mimeType: 'image/png' },
          { data: 'c2Vjb25k', mimeType: 'image/png' },
        ]}
        isPending={true}
        availableTerminalHeight={20}
        contentWidth={80}
      />,
    );

    expect(lastFrame()).toContain('MockTerminalImage:image/png:height=6');
  });

  // 【補足】テキストが無く画像だけの確定済みメッセージでは、高さ予算を画像に全部回す（1 枚 10 行）。
  it('gives image-only assistant messages the full image height budget', () => {
    const { lastFrame } = render(
      <AssistantMessage
        text=""
        images={[
          { data: 'Zmlyc3Q=', mimeType: 'image/png' },
          { data: 'c2Vjb25k', mimeType: 'image/png' },
        ]}
        isPending={false}
        availableTerminalHeight={20}
        contentWidth={80}
      />,
    );

    expect(lastFrame()).toContain('MockTerminalImage:image/png:height=10');
  });
});

describe('<AssistantMessageContent />', () => {
  it('routes continuation images through TerminalImage', () => {
    const { lastFrame } = render(
      <AssistantMessageContent
        text=""
        images={[{ data: 'aW1hZ2U=', mimeType: 'image/png' }]}
        isPending={false}
        contentWidth={80}
      />,
    );

    expect(lastFrame()).toContain('MockTerminalImage:image/png');
  });
});

describe('<ThinkMessage />', () => {
  const defaultProps = {
    text: 'Analyzing the code structure',
    contentWidth: 80,
  };

  it('should render content when pending (streaming)', () => {
    const { lastFrame } = render(
      <ThinkMessage {...defaultProps} isPending={true} />,
    );
    const output = lastFrame();
    expect(output).toContain('Thinking');
    expect(output).not.toContain(`${toggleKeyHint} to expand`);
  });

  it('should render collapsed line when committed and not expanded', () => {
    const { lastFrame } = render(
      <ThinkMessage {...defaultProps} isPending={false} expanded={false} />,
    );
    const output = lastFrame();
    expect(output).toContain('Thinking');
    expect(output).toContain(`${toggleKeyHint} to expand`);
    expect(output).not.toContain('Analyzing the code structure');
  });

  // 【補足】VP モード（マウス操作が可能な表示モード）で clickable=true のときだけ「click」の案内を足す。
  // クリックできない環境で click を案内するとユーザーを混乱させるため。
  it('advertises click in the collapsed hint only when clickable (VP mode)', () => {
    const withoutClick = render(
      <ThinkMessage {...defaultProps} isPending={false} expanded={false} />,
    ).lastFrame();
    expect(withoutClick).not.toContain('click');
    expect(withoutClick).toContain(`${toggleKeyHint} to expand`);

    const withClick = render(
      <ThinkMessage
        {...defaultProps}
        isPending={false}
        expanded={false}
        clickable={true}
      />,
    ).lastFrame();
    expect(withClick).toContain('click');
    expect(withClick).toContain(`${toggleKeyHint} to expand`);
  });

  it('should render full text when committed and expanded', () => {
    const { lastFrame } = render(
      <ThinkMessage {...defaultProps} isPending={false} expanded={true} />,
    );
    const output = lastFrame();
    expect(output).toContain('Analyzing the code structure');
  });

  it('should default to collapsed when expanded is omitted', () => {
    const { lastFrame } = render(
      <ThinkMessage {...defaultProps} isPending={false} />,
    );
    const output = lastFrame();
    expect(output).toContain(`${toggleKeyHint} to expand`);
    expect(output).not.toContain('Analyzing the code structure');
  });

  it('should show past-tense duration when collapsed', () => {
    const { lastFrame } = render(
      <ThinkMessage
        {...defaultProps}
        isPending={false}
        expanded={false}
        durationMs={15200}
      />,
    );
    const output = lastFrame();
    expect(output).toContain('Thought for');
    expect(output).toContain('15s');
    expect(output).toContain(`${toggleKeyHint} to expand`);
  });

  // 【補足】it.each は同じテストを引数を変えて繰り返す（JUnit の @ParameterizedTest に相当）。
  // 1 秒未満の思考は「0s」と出すと不自然なので「Thought briefly」と表現することを、
  // 折りたたみ/展開の両方で確認する。
  it.each([0, 999])(
    'should describe a %dms completed thought as brief',
    (durationMs) => {
      for (const expanded of [false, true]) {
        const { lastFrame } = render(
          <ThinkMessage
            {...defaultProps}
            isPending={false}
            expanded={expanded}
            durationMs={durationMs}
          />,
        );
        const output = lastFrame();
        expect(output).toContain('Thought briefly');
        expect(output).not.toContain('Thought for');
        expect(output).not.toContain('0s');
      }
    },
  );

  it('should show a numeric duration at the one-second boundary', () => {
    const { lastFrame } = render(
      <ThinkMessage
        {...defaultProps}
        isPending={false}
        expanded={false}
        durationMs={1000}
      />,
    );
    const output = lastFrame();
    expect(output).toContain('Thought for 1s');
    expect(output).not.toContain('Thought briefly');
  });

  it('should show present-tense duration while pending (streaming)', () => {
    const { lastFrame } = render(
      <ThinkMessage {...defaultProps} isPending={true} durationMs={8000} />,
    );
    const output = lastFrame();
    expect(output).toContain('Thinking');
    expect(output).toContain('8s');
    expect(output).not.toContain('Thought for');
  });

  it('should format minutes and seconds for long durations', () => {
    const { lastFrame } = render(
      <ThinkMessage
        {...defaultProps}
        isPending={false}
        expanded={false}
        durationMs={125000}
      />,
    );
    const output = lastFrame();
    expect(output).toContain('Thought for');
    expect(output).toContain('2m 5s');
  });

  it('should render full streaming content when pending and expanded', () => {
    const longText =
      'Line 1: initial analysis\nLine 2: deeper reasoning\nLine 3: more thought\nLine 4: conclusions';
    const { lastFrame } = render(
      <ThinkMessage
        {...defaultProps}
        text={longText}
        isPending={true}
        expanded={true}
      />,
    );
    const output = lastFrame();
    expect(output).toContain('Thinking');
    expect(output).toContain('Line 1');
    expect(output).toContain('Line 2');
    expect(output).toContain('Line 3');
    expect(output).toContain('Line 4');
  });

  it('should show only the header when pending and not expanded', () => {
    const lines = Array.from({ length: 20 }, (_, i) => `Line ${i + 1}`);
    const longText = lines.join('\n');
    const { lastFrame } = render(
      <ThinkMessage
        {...defaultProps}
        text={longText}
        isPending={true}
        expanded={false}
        contentWidth={40}
      />,
    );
    const output = lastFrame();
    expect(output).toContain('Thinking');
    // No thinking body content when collapsed — prevents height flicker.
    // 折りたたみ時は思考の本文を出さない — 高さが変動してちらつくのを防ぐ。
    expect(output).not.toContain('Line 20');
    expect(output).not.toContain('Line 1');
  });

  it('should show full content when pending and expanded', () => {
    const lines = Array.from({ length: 5 }, (_, i) => `Line ${i + 1}`);
    const text = lines.join('\n');
    const { lastFrame } = render(
      <ThinkMessage
        {...defaultProps}
        text={text}
        isPending={true}
        expanded={true}
        contentWidth={40}
      />,
    );
    const output = lastFrame();
    expect(output).toContain('Thinking');
    expect(output).toContain('Line 1');
    expect(output).toContain('Line 5');
  });
});

// 【補足】ThinkMessageContent は思考ブロックの続き部分。見出しを持たないので、折りたたみ時は
// 何も描画しない（空文字）ことが重要。描画すると折りたたんだはずの本文が見えてしまう。
describe('<ThinkMessageContent />', () => {
  const defaultProps = {
    text: 'Continuation of the reasoning',
    contentWidth: 80,
  };

  it('should render nothing when pending and not expanded', () => {
    const { lastFrame } = render(
      <ThinkMessageContent {...defaultProps} isPending={true} />,
    );
    expect(lastFrame()).toBe('');
  });

  it('should render nothing when committed and not expanded', () => {
    const { lastFrame } = render(
      <ThinkMessageContent
        {...defaultProps}
        isPending={false}
        expanded={false}
      />,
    );
    expect(lastFrame()).toBe('');
  });

  it('should render when committed and expanded', () => {
    const { lastFrame } = render(
      <ThinkMessageContent
        {...defaultProps}
        isPending={false}
        expanded={true}
      />,
    );
    const output = lastFrame();
    expect(output).toContain('Continuation of the reasoning');
  });

  it('should render full streaming content when pending and expanded', () => {
    const longText =
      'Line 1: step one\nLine 2: step two\nLine 3: step three\nLine 4: step four';
    const { lastFrame } = render(
      <ThinkMessageContent
        {...defaultProps}
        text={longText}
        isPending={true}
        expanded={true}
      />,
    );
    const output = lastFrame();
    expect(output).toContain('Line 1');
    expect(output).toContain('Line 2');
    expect(output).toContain('Line 3');
    expect(output).toContain('Line 4');
  });
});
