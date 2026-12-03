/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ToolMessage（会話画面で 1 つのツール呼び出し（ReadFile、Shell、Edit、
// MCP ツール、サブエージェント等）の見出し行・状態アイコン・結果表示・承認プロンプトを描画するコンポーネント）
// の大規模なテスト。主な検証テーマ:
//   1) 完了した「折りたたみ可能なツール」（読み取り/検索/一覧系。utils/tool-group-summary.ts の
//      isCollapsibleTool）の結果を隠し、それ以外（コマンド/編集/エージェント等）は表示すること
//   2) resultDisplay の型（文字列/ANSI/差分/画像/TODO/findings_list/vision_bridge_notice 等）ごとの描画先の振り分け
//   3) トランスクリプト（Ctrl+O）の fullDetail モードでの生出力表示と、端末制御シーケンスや
//      Unicode 双方向制御文字（Trojan Source）の無害化といったセキュリティ対策
//   4) 端末の高さ予算（availableTerminalHeight）の配分、承認プロンプトの表示条件 など
// 子コンポーネント（TerminalOutput、AnsiOutput、DiffRenderer、MarkdownDisplay、承認プロンプト等）は
// 「Mock〜:値」という目印の文字列だけを出すモックに置き換え、ToolMessage がどの描画経路を選び、
// どの props を渡したかを出力文字列から判定できるようにしている。
import React from 'react';
import { render } from 'ink-testing-library';
import type { ToolMessageProps } from './ToolMessage.js';
import { formatInlineToolArgs, ToolMessage } from './ToolMessage.js';
import { toggleKeyHint } from './ConversationMessages.js';
import { StreamingState, ToolCallStatus } from '../../types.js';
import { Text } from 'ink';
import { StreamingContext } from '../../contexts/StreamingContext.js';
import { SettingsContext } from '../../contexts/SettingsContext.js';
import type {
  AnsiOutput,
  AnsiOutputDisplay,
  Config,
  TodoResultDisplay,
} from '@qwen-code/qwen-code-core';
import type { LoadedSettings } from '../../../config/settings.js';
import { getScreenBuffer } from '../../selection/screen-buffer.js';
import { getSelectedText } from '../../selection/selection-text.js';

// Global compact mode was removed (#5666); type-based tool rendering no longer
// consumes a compact-mode context.
//
// 日本語
// グローバルなコンパクトモードは削除された（#5666）。ツール種別ごとの描画は、もう
// コンパクトモード用の Context を参照しない（そのためここではその Provider を用意していない）。

// 【補足】疑似端末（PTY）出力の描画をモック。カーソル位置だけを文字列で出す。
vi.mock('../TerminalOutput.js', () => ({
  TerminalOutput: function MockTerminalOutput({
    cursor,
  }: {
    cursor: { x: number; y: number } | null;
  }) {
    return (
      <Text>
        MockCursor:({cursor?.x},{cursor?.y})
      </Text>
    );
  },
}));

vi.mock('../AnsiOutput.js', () => ({
  AnsiOutputText: function MockAnsiOutputText({
    data,
    maxWidth,
    availableTerminalHeight,
  }: {
    data: AnsiOutput;
    maxWidth: number;
    availableTerminalHeight?: number;
  }) {
    // Simple serialization for snapshot stability
    // スナップショットを安定させるための簡易的な文字列化（色などの属性は捨ててテキストだけを連結）。
    // 【補足】渡された maxWidth と availableTerminalHeight も出力し、ToolMessage が計算した幅・高さを検証できるようにしている。
    const serialized = data
      .map((line) => line.map((token) => token.text || '').join(''))
      .join('\n');
    return (
      <Text>
        MockAnsiOutput:{serialized}:width={maxWidth}:height=
        {availableTerminalHeight ?? 'undef'}
      </Text>
    );
  },
  ShellStatsBar: function MockShellStatsBar({
    displayHeight,
  }: {
    displayHeight?: number;
  }) {
    return (
      <Text>MockShellStatsBar:displayHeight={displayHeight ?? 'undef'}</Text>
    );
  },
}));

// 【補足】端末内画像表示のモック。インライン画像（image）とファイル画像（data）で出力形式を分けている。
vi.mock('../TerminalImage.js', () => ({
  TerminalImage: ({
    data,
    image,
    availableTerminalHeight,
  }: {
    data?: { filePath: string; mimeType: string };
    image?: { mimeType: string };
    availableTerminalHeight?: number;
  }) => (
    <Text>
      {image
        ? `MockTerminalImage:${image.mimeType}:height=${availableTerminalHeight ?? 'undef'}`
        : `MockTerminalImage:${data?.filePath}:${data?.mimeType}:height=${availableTerminalHeight ?? 'undef'}`}
    </Text>
  ),
}));

// Mock child components or utilities if they are complex or have side effects
// 複雑な、または副作用のある子コンポーネントやユーティリティはモックする
// 【補足】スピナーはアニメーション（タイマー）で出力が変わり続けるので、応答中かどうかだけを示す固定文字列にする。
vi.mock('../RespondingSpinner.js', () => ({
  RespondingSpinner: ({
    nonRespondingDisplay,
  }: {
    nonRespondingDisplay?: string;
  }) => {
    const streamingState = React.useContext(StreamingContext)!;
    if (streamingState === StreamingState.Responding) {
      return <Text>MockRespondingSpinner</Text>;
    }
    return nonRespondingDisplay ? <Text>{nonRespondingDisplay}</Text> : null;
  },
}));
vi.mock('./DiffRenderer.js', () => ({
  DiffRenderer: function MockDiffRenderer({
    diffContent,
    settings,
  }: {
    diffContent: string;
    settings?: unknown;
  }) {
    return (
      <Text>
        MockDiff:{diffContent}
        {settings ? ':withSettings' : ''}
      </Text>
    );
  },
}));
vi.mock('../../utils/MarkdownDisplay.js', () => ({
  MarkdownDisplay: function MockMarkdownDisplay({ text }: { text: string }) {
    return <Text>MockMarkdown:{text}</Text>;
  },
}));
vi.mock('./ToolConfirmationMessage.js', () => ({
  ToolConfirmationMessage: function MockToolConfirmationMessage({
    availableTerminalHeight,
  }: {
    availableTerminalHeight?: number;
  }) {
    // Sentinel string lets the focus-routed approval tests assert
    // the banner renders (instead of being suppressed). The height is
    // echoed so the budget test can verify the context lines are
    // reserved out of the confirmation's height.
    //
    // 日本語
    // 目印（sentinel）の文字列により、フォーカスに応じて振り分けられる承認テストで、承認バナーが
    // （抑制されずに）描画されたことを検証できる。高さも出力しているので、高さ予算のテストで
    // 文脈表示用の行が承認プロンプトの高さから差し引かれて確保されていることを確認できる。
    return (
      <Text>
        MockApprovalPrompt:height={availableTerminalHeight ?? 'undef'}
      </Text>
    );
  },
}));

vi.mock('../TodoDisplay.js', () => ({
  TodoDisplay: ({
    todos,
  }: {
    todos: Array<{ content: string; status: string }>;
  }) => <Text>{todos.map((t) => t.content).join(', ')}</Text>,
}));

// Mock settings
// 設定のモック（行番号表示を有効にした最小限の LoadedSettings）
const mockSettings: LoadedSettings = {
  merged: {
    ui: {
      showLineNumbers: true,
    },
  },
} as LoadedSettings;

// Helper to render with context.
// Context（設定とストリーミング状態）を与えて描画するヘルパー。
// 【補足】StreamingState は LLM の応答状態（Idle=待機中、Responding=応答生成中、WaitingForConfirmation=承認待ち）。
// ToolMessage はこれに応じてスピナーや承認表示の有無を変える。
const renderWithContext = (
  ui: React.ReactElement,
  streamingState: StreamingState,
) => {
  const contextValue: StreamingState = streamingState;
  return render(
    <SettingsContext.Provider value={mockSettings}>
      <StreamingContext.Provider value={contextValue}>
        {ui}
      </StreamingContext.Provider>
    </SettingsContext.Provider>,
  );
};

describe('<ToolMessage />', () => {
  const mockConfig = {
    getShouldUseNodePtyShell: () => false,
  } as unknown as Config;

  const baseProps: ToolMessageProps = {
    callId: 'tool-123',
    name: 'test-tool',
    description: 'A tool for testing',
    resultDisplay: 'Test result',
    status: ToolCallStatus.Success,
    contentWidth: 80,
    confirmationDetails: undefined,
    emphasis: 'medium',
    config: mockConfig,
  };

  // 【補足】完了した読み取り系ツール（ReadFile）は結果本文を隠し、見出し行（✓ とツール名）だけを出す。
  // スクロールバック（端末の履歴）がファイル内容で埋まるのを防ぐため。
  it('collapses text/ANSI result for completed collapsible tool', () => {
    const { lastFrame } = renderWithContext(
      <ToolMessage {...baseProps} name="ReadFile" description="config.yaml" />,
      StreamingState.Idle,
    );
    const output = lastFrame();
    expect(output).toContain('✓');
    expect(output).toContain('ReadFile');
    expect(output).not.toContain('MockMarkdown:Test result'); // collapsed （折りたたまれている）
  });

  it('routes a findings_list result to the findings renderer', () => {
    // Pins the ToolMessage discriminator itself: FindingsDisplay has its own
    // render tests, but without this the routing branch could be removed and
    // every test would stay green (the display would fall through to the
    // JSON-string path, which never joins file and line as `file:line`).
    //
    // 日本語
    // ToolMessage の振り分け判定（discriminator。resultDisplay.type による分岐）そのものを固定する。
    // FindingsDisplay には専用の描画テストがあるが、このテストがないと振り分けの分岐が削除されても
    // すべてのテストが通ってしまう（表示は JSON 文字列の経路に落ちるが、そちらはファイルと行を
    // `file:line` の形に結合しないので、ここで検出できる）。
    // 【補足】findings_list はコードレビュー結果（重大度・確信度・ファイル位置付きの指摘一覧）を表す表示型。
    const { lastFrame } = renderWithContext(
      <ToolMessage
        {...baseProps}
        name="ReportFindings"
        resultDisplay={{
          type: 'findings_list',
          level: 'high',
          findings: [
            {
              id: 'R1-1',
              severity: 'Critical',
              confidence: 'high',
              file: 'src/foo.ts',
              line: 42,
              // shortSummary differs from summary so this also pins that the
              // routed renderer shows the compact label, not the summary.
              // shortSummary を summary と異なる値にしておくことで、振り分け先の描画が
              // summary ではなく短いラベルの方を表示することも固定する。
              summary:
                'the provider returns the wrong value on every cold-cache lookup',
              shortSummary: 'cold-cache wrong return',
              failureScenario: 'first call after start returns undefined',
            },
            {
              severity: 'Suggestion',
              confidence: 'low',
              file: 'src/bar.ts',
              summary: 'the helper is duplicated between bar.ts and baz.ts',
              shortSummary: 'duplicated helper',
              failureScenario: 'two copies drift',
            },
          ],
        }}
      />,
      StreamingState.Idle,
    );
    const output = lastFrame()!;
    expect(output).toContain('src/foo.ts:42');
    expect(output).toContain('cold-cache wrong return');
    expect(output).toContain('(low confidence)');
    expect(output).not.toContain('"findings"'); // not the JSON fallback （JSON へのフォールバック表示ではない）
    expect(output.replace(/\s+/g, ' ')).not.toContain(
      'wrong value on every cold-cache lookup',
    );
  });

  // 【補足】ツールが返した画像（base64 データ）をインライン表示する。表示しきれない枚数は「[+N more images]」で知らせる。
  it('renders inline images returned by a tool', () => {
    const { lastFrame } = renderWithContext(
      <ToolMessage
        {...baseProps}
        images={[{ data: 'aW1hZ2U=', mimeType: 'image/png' }]}
      />,
      StreamingState.Idle,
    );

    expect(lastFrame()).toContain('MockTerminalImage:image/png');
  });

  it('renders the number of omitted inline images', () => {
    const { lastFrame } = renderWithContext(
      <ToolMessage {...baseProps} omittedImageCount={2} />,
      StreamingState.Idle,
    );

    expect(lastFrame()).toContain('[+2 more images]');
  });

  // 【補足】複数画像があるとき、ツールに割り当てられた端末の高さ（20 行）を画像間で分け合うこと。
  // 見出し等の固定分を引いた本文用の高さを「画像枚数 + 1（本文の分）」で等分するので、各画像は 4 行になる。
  it('shares the tool height budget across inline images', () => {
    const { lastFrame } = renderWithContext(
      <ToolMessage
        {...baseProps}
        availableTerminalHeight={20}
        images={[
          { data: 'Zmlyc3Q=', mimeType: 'image/png' },
          { data: 'c2Vjb25k', mimeType: 'image/png' },
        ]}
      />,
      StreamingState.Responding,
    );

    expect(lastFrame()).toContain('MockTerminalImage:image/png:height=4');
  });

  // 【補足】vision bridge は、画像を直接扱えないモデルの代わりに、別の視覚モデル（例: qwen3-vl-plus）で
  // PDF や画像を文字起こしする仕組み。データを外部ホストへ送るため、どのモデル・どのホストに送ったかを
  // 必ずユーザーに開示する（折りたたみ対象のツールでも隠さない）。
  it('always shows the vision bridge disclosure for a completed read', () => {
    const { lastFrame } = renderWithContext(
      <ToolMessage
        {...baseProps}
        name="ReadFile"
        description="scanned.pdf"
        resultDisplay={{
          type: 'vision_bridge_notice',
          summary: 'Transcribed PDF pages 20-23; remaining pages 24-25',
          notice:
            'Converted 4 images via qwen3-vl-plus (dashscope.aliyuncs.com).',
        }}
      />,
      StreamingState.Idle,
    );

    const output = lastFrame();
    expect(output).toContain('Transcribed PDF pages 20-23');
    expect(output).toContain('remaining pages 24-25');
    expect(output).toContain('qwen3-vl-plus');
    expect(output).toContain('dashscope.aliyuncs.com');
  });

  it('shows a tool-result vision notice without replacing its display', () => {
    const { lastFrame } = renderWithContext(
      <ToolMessage
        {...baseProps}
        visionBridgeNotice="Converted 1 image via qwen3-vl-plus."
      />,
      StreamingState.Idle,
    );

    const output = lastFrame();
    expect(output).toContain('qwen3-vl-plus');
    expect(output).toContain('MockMarkdown:Test result');
  });

  // 【補足】要約文に含まれる端末制御シーケンス（OSC 52 はクリップボード書き込み、\x07 は BEL）や
  // Unicode の右から左への上書き文字（U+202E）を除去すること。ファイル名経由の端末インジェクション対策。
  it('sanitizes terminal controls in the vision bridge display summary', () => {
    const { lastFrame } = renderWithContext(
      <ToolMessage
        {...baseProps}
        name="ReadFile"
        description="scanned.pdf"
        resultDisplay={{
          type: 'vision_bridge_notice',
          summary: 'Transcribed evil\x1b]52;c;ZXZpbA==\x07.pdf\u202e',
          notice: 'Converted via qwen3-vl-plus.',
        }}
      />,
      StreamingState.Idle,
    );

    const output = lastFrame() ?? '';
    expect(output).toContain('Transcribed evil');
    expect(output).toContain('qwen3-vl-plus');
    expect(output).not.toContain('\x1b]52;');
    expect(output).not.toContain('\x07');
    expect(output).not.toContain('\u202e');
  });

  it('keeps the vision bridge disclosure beside full read details', () => {
    const { lastFrame } = renderWithContext(
      <ToolMessage
        {...baseProps}
        name="ReadFile"
        description="scanned.pdf"
        resultDisplay={{
          type: 'vision_bridge_notice',
          summary: 'Transcribed PDF pages 20-23',
          notice:
            'Converted 4 images via qwen3-vl-plus (dashscope.aliyuncs.com).',
        }}
        detailedDisplay="Page 20: transcribed content"
        fullDetail
        forceShowResult
      />,
      StreamingState.Idle,
    );

    const output = lastFrame();
    expect(output).toContain('Transcribed PDF pages 20-23');
    expect(output).toContain('dashscope.aliyuncs.com');
    expect(output).toContain('Page 20: transcribed content');
  });

  it('shows the vision bridge disclosure when the PDF fallback is an error', () => {
    const { lastFrame } = renderWithContext(
      <ToolMessage
        {...baseProps}
        name="ReadFile"
        description="scanned.pdf"
        status={ToolCallStatus.Error}
        resultDisplay={{
          type: 'vision_bridge_notice',
          summary: 'Failed to read PDF after rendering pages 20-23',
          notice:
            'Vision bridge (qwen3-vl-plus) failed after sending images to dashscope.aliyuncs.com.',
        }}
      />,
      StreamingState.Idle,
    );

    const output = lastFrame();
    expect(output).toContain('Failed to read PDF');
    expect(output).toContain('qwen3-vl-plus');
    expect(output).toContain('dashscope.aliyuncs.com');
  });

  it('collapses ANSI result for completed collapsible tool', () => {
    const ansiResult: AnsiOutputDisplay = {
      ansiOutput: [
        [
          {
            text: 'file content',
            bold: false,
            italic: false,
            underline: false,
            dim: false,
            inverse: false,
            fg: '',
            bg: '',
          },
        ],
      ],
      totalLines: 1,
      totalBytes: 12,
    };
    const { lastFrame } = renderWithContext(
      <ToolMessage
        {...baseProps}
        name="ReadFile"
        description="config.yaml"
        resultDisplay={ansiResult}
      />,
      StreamingState.Idle,
    );
    const output = lastFrame();
    expect(output).toContain('ReadFile');
    expect(output).not.toContain('MockAnsiOutput'); // collapsed （折りたたまれている）
  });

  it('shows result for non-collapsible completed tool', () => {
    const { lastFrame } = renderWithContext(
      <ToolMessage {...baseProps} />,
      StreamingState.Idle,
    );
    const output = lastFrame();
    expect(output).toContain('✓');
    expect(output).toContain('test-tool');
    expect(output).toContain('MockMarkdown:Test result'); // not collapsed （折りたたまれていない）
  });

  it('renders structured terminal image results through TerminalImage', () => {
    const { lastFrame } = renderWithContext(
      <ToolMessage
        {...baseProps}
        name="DisplayImage"
        resultDisplay={{
          type: 'terminal_image',
          filePath: '/workspace/chart.png',
          mimeType: 'image/png',
        }}
      />,
      StreamingState.Idle,
    );

    expect(lastFrame()).toContain(
      'MockTerminalImage:/workspace/chart.png:image/png',
    );
  });

  // 【補足】forceShowResult で結果を強制表示したとき、結果が見出し行のすぐ次の行に来ること（余計な空行がないこと）。
  it('renders tool results directly below the header row when forced', () => {
    const { lastFrame } = renderWithContext(
      <ToolMessage {...baseProps} contentWidth={100} forceShowResult />,
      StreamingState.Idle,
    );
    const lines = (lastFrame() ?? '').split('\n');
    const headerLine = lines.findIndex((line) => line.includes('test-tool'));
    const resultLine = lines.findIndex((line) =>
      line.includes('MockMarkdown:Test result'),
    );

    expect(headerLine).toBeGreaterThanOrEqual(0);
    expect(resultLine).toBe(headerLine + 1);
  });

  it('hides text result output for completed collapsible tools', () => {
    const { lastFrame } = renderWithContext(
      <ToolMessage {...baseProps} name="Grep" description="search pattern" />,
      StreamingState.Idle,
    );
    const output = lastFrame();
    expect(output).toContain('✓');
    expect(output).toContain('Grep');
    expect(output).not.toContain('MockMarkdown:Test result'); // result hidden （結果は非表示）
  });

  // 【補足】以下は、折りたたみは「成功で完了した」場合だけで、エラー・実行中・保留中では結果を出すことの確認。
  it('shows result for Error status', () => {
    const { lastFrame } = renderWithContext(
      <ToolMessage {...baseProps} status={ToolCallStatus.Error} />,
      StreamingState.Idle,
    );
    expect(lastFrame()).toContain('MockMarkdown:Test result');
  });

  it('shows result for Executing status', () => {
    const { lastFrame } = renderWithContext(
      <ToolMessage {...baseProps} status={ToolCallStatus.Executing} />,
      StreamingState.Idle,
    );
    expect(lastFrame()).toContain('MockMarkdown:Test result');
  });

  it('shows result for Pending status', () => {
    const { lastFrame } = renderWithContext(
      <ToolMessage {...baseProps} status={ToolCallStatus.Pending} />,
      StreamingState.Idle,
    );
    expect(lastFrame()).toContain('MockMarkdown:Test result');
  });

  it('shows result when forceShowResult overrides collapse', () => {
    const { lastFrame } = renderWithContext(
      <ToolMessage {...baseProps} forceShowResult />,
      StreamingState.Idle,
    );
    expect(lastFrame()).toContain('MockMarkdown:Test result');
  });

  // 【補足】fullDetail はトランスクリプト表示（Ctrl+O で開く全詳細ビュー。設計書の §4.9）のモード。
  // このモードでは要約（resultDisplay）ではなく、ツールの生出力（detailedDisplay）を表示する。
  // 生出力はファイル内容など信頼できないデータなので、Markdown として解釈せずプレーンテキストで出し、
  // 端末を操作できる制御文字は無害化する必要がある。
  describe('fullDetail (§4.9 transcript) data-source switch', () => {
    it('swaps summary for detailedDisplay on a collapsible tool in fullDetail mode', () => {
      const { lastFrame } = renderWithContext(
        <ToolMessage
          {...baseProps}
          name="ReadFile"
          description="config.yaml"
          resultDisplay="Read 1 file"
          detailedDisplay="full file contents here"
          fullDetail
          forceShowResult
        />,
        StreamingState.Idle,
      );
      const output = lastFrame();
      // detailedDisplay is raw tool output → rendered as PLAIN TEXT, not Markdown
      // detailedDisplay はツールの生出力 → Markdown ではなくプレーンテキストとして描画する
      expect(output).toContain('full file contents here');
      expect(output).not.toContain('MockMarkdown:full file contents here');
      expect(output).not.toContain('Read 1 file');
    });

    it('renders detailedDisplay as plain text, not Markdown', () => {
      const { lastFrame } = renderWithContext(
        <ToolMessage
          {...baseProps}
          name="ReadFile"
          description="config.yaml"
          resultDisplay="Read 1 file"
          detailedDisplay="# heading from file\n- list item"
          fullDetail
          forceShowResult
        />,
        StreamingState.Idle,
      );
      const output = lastFrame();
      // The raw file content must NOT be Markdown-formatted (no MockMarkdown wrap).
      // ファイルの生の内容を Markdown として整形してはならない（MockMarkdown で包まれないこと）。
      expect(output).not.toContain('MockMarkdown:');
      expect(output).toContain('heading from file');
    });

    it('escapes ANSI/control sequences in detailedDisplay (no raw injection)', () => {
      // A malicious file read by a collapsible tool could embed terminal
      // control sequences; the transcript must render them inert, not execute
      // them. \x1b[?1049l would drop the alt-screen; OSC 52 writes the
      // clipboard. After escaping, the raw ESC byte must not survive.
      //
      // 日本語
      // 折りたたみ可能なツールが読んだ悪意あるファイルには、端末制御シーケンスが埋め込まれている
      // かもしれない。トランスクリプトはそれを実行せず、無害な文字として表示しなければならない。
      // \x1b[?1049l は代替画面（alt-screen）を終了させ、OSC 52 はクリップボードに書き込む。
      // エスケープ後に生の ESC バイトが残ってはならない。
      const { lastFrame } = renderWithContext(
        <ToolMessage
          {...baseProps}
          name="ReadFile"
          description="evil.txt"
          resultDisplay="Read 1 file"
          detailedDisplay={
            'before\x1b[?1049lafter\x1b]52;c;ZXZpbA==\x07mid\x08\x0c\x0eend'
          }
          fullDetail
          forceShowResult
        />,
        StreamingState.Idle,
      );
      const output = lastFrame() ?? '';
      // The visible text survives; the raw ESC (\x1b) control byte does not.
      // 目に見えるテキストは残り、生の ESC（\x1b）制御バイトは残らない。
      expect(output).toContain('before');
      expect(output).toContain('after');
      expect(output).toContain('mid');
      expect(output).toContain('end');
      expect(output).not.toContain('\x1b[?1049l');
      expect(output).not.toContain('\x1b]52;');
      // Bare C0 bytes without an ESC prefix (BEL, BS, FF, SO) are stripped too.
      // ESC が前に付かない単独の C0 制御バイト（BEL、BS、FF、SO）も除去される。
      expect(output).not.toContain('\x07');
      expect(output).not.toContain('\x08');
      expect(output).not.toContain('\x0c');
      expect(output).not.toContain('\x0e');
    });

    it('strips Unicode bidi override chars in detailedDisplay (Trojan Source)', () => {
      // U+202E (RLO) and friends can visually reorder text (CVE-2021-42572);
      // they must be stripped from raw tool output before rendering.
      //
      // 日本語
      // U+202E（RLO）などの双方向制御文字は、テキストの見た目の並び順を入れ替えられる（CVE-2021-42572、
      // いわゆる Trojan Source 攻撃）。描画前にツールの生出力から取り除かなければならない。
      const { lastFrame } = renderWithContext(
        <ToolMessage
          {...baseProps}
          name="ReadFile"
          description="evil.txt"
          resultDisplay="Read 1 file"
          detailedDisplay={'safe\u202estart\u202cmid\u2066end\u2069'}
          fullDetail
          forceShowResult
        />,
        StreamingState.Idle,
      );
      const output = lastFrame() ?? '';
      expect(output).toContain('safe');
      expect(output).toContain('end');
      expect(output).not.toMatch(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/);
    });

    it('preserves TAB and LF in detailedDisplay (structural whitespace)', () => {
      // The C0 strip regex intentionally skips \x09 (TAB) and \x0a (LF) so
      // multi-line / column-aligned file output still renders. Lock that in:
      // stripping them would collapse the segments together.
      //
      // 日本語
      // C0 制御文字を除去する正規表現は、\x09（TAB）と \x0a（LF）を意図的に対象外にしている。
      // 複数行や列そろえされたファイル出力を正しく表示するためで、その挙動をここで固定する。
      // これらまで除去すると、各部分がくっついて 1 つにつぶれてしまう。
      const { lastFrame, stdout } = renderWithContext(
        <ToolMessage
          {...baseProps}
          name="ReadFile"
          description="table.txt"
          resultDisplay="Read 1 file"
          detailedDisplay={'colA\tcolB\nrow2A\trow2B'}
          fullDetail
          forceShowResult
        />,
        StreamingState.Idle,
      );
      const output = lastFrame() ?? '';
      // All four cells survive, and are NOT collapsed into one run (which is
      // what stripping TAB/LF would produce).
      // 4 つのセルがすべて残り、1 つの連続した文字列につぶれていないこと（TAB/LF を除去するとそうなる）。
      // 【補足】後半では画面バッファから選択テキストを取り出し、コピー時にも TAB と改行が保たれることを確認している。
      expect(output).toContain('colA');
      expect(output).toContain('colB');
      expect(output).toContain('row2A');
      expect(output).toContain('row2B');
      expect(output).not.toContain('colAcolB');
      expect(output).not.toContain('colBrow2A');
      const frame = getScreenBuffer(
        stdout as unknown as NodeJS.WriteStream,
      )!.frame!;
      expect(
        getSelectedText(frame, {
          sx: 0,
          sy: 0,
          ex: frame.width - 1,
          ey: frame.height - 1,
        }),
      ).toContain('colA\tcolB\nrow2A\trow2B');
    });

    // 【補足】以下 3 つは「生出力に切り替えない」条件の確認: fullDetail でない（通常画面での強制表示）、
    // 折りたたみ対象外のツール、detailedDisplay が存在しない、のいずれかなら要約を表示する。
    it('keeps the summary when forced but NOT in fullDetail mode (main-view force)', () => {
      const { lastFrame } = renderWithContext(
        <ToolMessage
          {...baseProps}
          name="ReadFile"
          description="config.yaml"
          resultDisplay="Read 1 file"
          detailedDisplay="full file contents here"
          forceShowResult
        />,
        StreamingState.Idle,
      );
      const output = lastFrame();
      expect(output).toContain('MockMarkdown:Read 1 file');
      expect(output).not.toContain('full file contents here');
    });

    it('keeps the summary for a non-collapsible tool even in fullDetail mode', () => {
      const { lastFrame } = renderWithContext(
        <ToolMessage
          {...baseProps}
          name="test-tool"
          resultDisplay="Test result"
          detailedDisplay="should not appear"
          fullDetail
          forceShowResult
        />,
        StreamingState.Idle,
      );
      const output = lastFrame();
      expect(output).toContain('MockMarkdown:Test result');
      expect(output).not.toContain('should not appear');
    });

    it('falls back to the summary when fullDetail is set but no detailedDisplay exists', () => {
      const { lastFrame } = renderWithContext(
        <ToolMessage
          {...baseProps}
          name="ReadFile"
          description="config.yaml"
          resultDisplay="Read 1 file"
          fullDetail
          forceShowResult
        />,
        StreamingState.Idle,
      );
      expect(lastFrame()).toContain('MockMarkdown:Read 1 file');
    });
  });

  // 【補足】見出し行の先頭に出る状態アイコンの検証。
  // ✓=成功、o=保留中、?=承認待ち、-=キャンセル、x=エラー、⊷=実行中だが LLM の応答が止まっている（一時停止表示）、
  // 応答中（Responding）の実行中ツールはスピナーを表示する。
  describe('ToolStatusIndicator rendering', () => {
    it('shows ✓ for Success status', () => {
      const { lastFrame } = renderWithContext(
        <ToolMessage {...baseProps} status={ToolCallStatus.Success} />,
        StreamingState.Idle,
      );
      expect(lastFrame()).toContain('✓');
    });

    it('shows o for Pending status', () => {
      const { lastFrame } = renderWithContext(
        <ToolMessage {...baseProps} status={ToolCallStatus.Pending} />,
        StreamingState.Idle,
      );
      expect(lastFrame()).toContain('o');
    });

    it('shows ? for Confirming status', () => {
      const { lastFrame } = renderWithContext(
        <ToolMessage {...baseProps} status={ToolCallStatus.Confirming} />,
        StreamingState.Idle,
      );
      expect(lastFrame()).toContain('?');
    });

    // 【補足】フック（Hook。ツール実行前後に走るユーザー定義の処理）による承認ダイアログが、
    // ツールの説明文（引数）全体をすでにプロンプト内に表示している場合、見出し行で同じ長い説明を
    // 重複表示しないこと。\u200b（ゼロ幅スペース）を含めてエスケープ形式でも一致判定できるか確認している。
    it('hides a tool description repeated in a plain-text Hook confirmation', () => {
      const content = `DESCRIPTION_TOP \u200b${'middle '.repeat(40)} DESCRIPTION_TAIL`;
      const escapedContent = JSON.stringify(content).replace(
        '\u200b',
        '\\u200b',
      );
      const { lastFrame } = renderWithContext(
        <ToolMessage
          {...baseProps}
          status={ToolCallStatus.Confirming}
          description={JSON.stringify({ content })}
          confirmationDetails={{
            type: 'info',
            title: 'Hook confirmation',
            prompt: `Complete content is shown here:\n${escapedContent}`,
            renderPromptAsPlainText: true,
            onConfirm: vi.fn(),
          }}
          contentWidth={50}
        />,
        StreamingState.Idle,
      );

      const frame = lastFrame();
      const header = frame?.split('\n')[0];
      expect(header).toContain('test-tool');
      expect(header).not.toContain('DESCRIPTION_TOP');
      expect(header).not.toContain('DESCRIPTION_TAIL');
    });

    // 【補足】承認プロンプトに説明文が含まれていなければ、見出し行の説明を隠してはならない（ユーザーが何を承認するか分からなくなる）。
    it('does not hide a tool description absent from the Hook confirmation', () => {
      const { lastFrame } = renderWithContext(
        <ToolMessage
          {...baseProps}
          status={ToolCallStatus.Confirming}
          description={`COMMAND_TOP ${'middle '.repeat(20)} COMMAND_TAIL`}
          confirmationDetails={{
            type: 'info',
            title: 'Hook confirmation',
            prompt: 'A hook requires approval.',
            renderPromptAsPlainText: true,
            onConfirm: vi.fn(),
          }}
          contentWidth={50}
        />,
        StreamingState.Idle,
      );

      expect(lastFrame()).toContain('COMMAND_TOP');
      expect(lastFrame()).toContain('COMMAND_TAIL');
    });

    // 【補足】プロンプトに content は出ているが、別の引数（destructive: true）は出ていない場合、
    // 説明を隠すと重要な引数が見えなくなるので隠さないこと。
    it('keeps a repeated string description when another argument is not shown', () => {
      const content = 'visible content';
      const { lastFrame } = renderWithContext(
        <ToolMessage
          {...baseProps}
          status={ToolCallStatus.Confirming}
          description={JSON.stringify({ content, destructive: true })}
          confirmationDetails={{
            type: 'info',
            title: 'Hook confirmation',
            prompt: `Complete content is shown here:\n${JSON.stringify(content)}`,
            renderPromptAsPlainText: true,
            onConfirm: vi.fn(),
          }}
          contentWidth={80}
        />,
        StreamingState.Idle,
      );

      expect(lastFrame()).toContain('destructive');
    });

    it('shows - for Canceled status', () => {
      const { lastFrame } = renderWithContext(
        <ToolMessage {...baseProps} status={ToolCallStatus.Canceled} />,
        StreamingState.Idle,
      );
      expect(lastFrame()).toContain('-');
    });

    it('shows x for Error status', () => {
      const { lastFrame } = renderWithContext(
        <ToolMessage {...baseProps} status={ToolCallStatus.Error} />,
        StreamingState.Idle,
      );
      expect(lastFrame()).toContain('x');
    });

    it('shows paused spinner for Executing status when streamingState is Idle', () => {
      const { lastFrame } = renderWithContext(
        <ToolMessage {...baseProps} status={ToolCallStatus.Executing} />,
        StreamingState.Idle,
      );
      expect(lastFrame()).toContain('⊷');
      expect(lastFrame()).not.toContain('MockRespondingSpinner');
      expect(lastFrame()).not.toContain('✓');
    });

    it('shows paused spinner for Executing status when streamingState is WaitingForConfirmation', () => {
      const { lastFrame } = renderWithContext(
        <ToolMessage {...baseProps} status={ToolCallStatus.Executing} />,
        StreamingState.WaitingForConfirmation,
      );
      expect(lastFrame()).toContain('⊷');
      expect(lastFrame()).not.toContain('MockRespondingSpinner');
      expect(lastFrame()).not.toContain('✓');
    });

    it('shows MockRespondingSpinner for Executing status when streamingState is Responding', () => {
      const { lastFrame } = renderWithContext(
        <ToolMessage {...baseProps} status={ToolCallStatus.Executing} />,
        StreamingState.Responding, // Simulate app still responding （アプリがまだ応答中である状態を模擬）
      );
      expect(lastFrame()).toContain('MockRespondingSpinner');
      expect(lastFrame()).not.toContain('✓');
    });
  });

  it('renders DiffRenderer for diff results', () => {
    const diffResult = {
      fileDiff: '--- a/file.txt\n+++ b/file.txt\n@@ -1 +1 @@\n-old\n+new',
      fileName: 'file.txt',
      originalContent: 'old',
      newContent: 'new',
    };
    const { lastFrame } = renderWithContext(
      <ToolMessage {...baseProps} resultDisplay={diffResult} forceShowResult />,
      StreamingState.Idle,
    );
    // Check that the output contains the MockDiff content as part of the whole message
    //
    // 日本語
    // メッセージ全体の出力内に MockDiff の内容が含まれることを確認する。
    expect(lastFrame()).toMatch(/MockDiff:--- a\/file\.txt/);
  });

  // 【補足】Advisor（別モデルに助言を求めるツール）の結果は、JSON のまま出さず専用のカード形式で表示する。
  // advisor_advice は自由形式の助言、advisor_review は判定・リスク・不足証拠・推奨の構造化レビュー。
  it('renders free-form Advisor guidance in its card', () => {
    const { lastFrame } = renderWithContext(
      <ToolMessage
        {...baseProps}
        name="advisor"
        description="advisor-model"
        resultDisplay={{
          type: 'advisor_advice',
          model: 'advisor-model',
          text: 'Check the retry boundary first.',
        }}
        forceShowResult
      />,
      StreamingState.Idle,
    );
    expect(lastFrame()).toContain('Check the retry boundary first.');
    expect(lastFrame()).not.toContain('"advisor_advice"');
  });

  it('renders structured Advisor feedback instead of JSON', () => {
    const { lastFrame } = renderWithContext(
      <ToolMessage
        {...baseProps}
        name="advisor"
        description="Consult Advisor"
        resultDisplay={{
          type: 'advisor_review',
          verdict: 'Check the edge case.',
          risks: 'Retries may be missing.',
          missingEvidence: 'No failing test output.',
          recommendation: 'Add a regression test.',
        }}
      />,
      StreamingState.Idle,
    );

    const output = lastFrame();
    expect(output).toContain('/advisor');
    expect(output).toContain('Consult Advisor');
    expect(output).toContain('Verdict');
    expect(output).toContain('Risks');
    expect(output).toContain('Missing evidence');
    expect(output).toContain('Recommendation');
    expect(output).not.toContain('"advisor_review"');
  });

  // 【補足】TodoWrite（タスク一覧を更新するツール）で内容が変化していない（unchanged）ときは、
  // 同じ TODO パネルを何度も表示して画面を埋めないよう、パネルを出さない。
  it('suppresses todo panel when resultDisplay has unchanged flag', () => {
    const { lastFrame } = renderWithContext(
      <ToolMessage
        {...baseProps}
        name="TodoWrite"
        description="Update todos"
        resultDisplay={
          {
            type: 'todo_list',
            todos: [
              { id: '1', content: 'Task A', status: 'in_progress' },
              { id: '2', content: 'Task B', status: 'pending' },
            ],
            unchanged: true,
          } as TodoResultDisplay
        }
        forceShowResult
      />,
      StreamingState.Idle,
    );
    const output = lastFrame() ?? '';
    expect(output).toContain('TodoWrite');
    // TodoDisplay should NOT render when unchanged is true
    // unchanged が true のときは TodoDisplay を描画しないはず
    expect(output).not.toContain('Task A');
    expect(output).not.toContain('Task B');
    expect(output).not.toContain('in_progress');
  });

  it('renders todo panel normally when unchanged flag is absent', () => {
    const { lastFrame } = renderWithContext(
      <ToolMessage
        {...baseProps}
        name="TodoWrite"
        description="Update todos"
        resultDisplay={{
          type: 'todo_list',
          todos: [
            { id: '1', content: 'Task A', status: 'in_progress' },
            { id: '2', content: 'Task B', status: 'pending' },
          ],
        }}
        forceShowResult
      />,
      StreamingState.Idle,
    );
    const output = lastFrame() ?? '';
    expect(output).toContain('TodoWrite');
    expect(output).toContain('Task A');
    expect(output).toContain('Task B');
  });

  // 【補足】差分（diff）の結果は、折りたたみ対象のツールでも隠さない（ファイル変更内容はユーザーが確認すべき情報のため）。
  it('diff results are not collapsed for completed collapsible tools (bypass shouldCollapseResult)', () => {
    const diffResult = {
      fileDiff: '--- a/file.txt\n+++ b/file.txt\n@@ -1 +1 @@\n-old\n+new',
      fileName: 'file.txt',
      originalContent: 'old',
      newContent: 'new',
    };
    const { lastFrame } = renderWithContext(
      <ToolMessage
        {...baseProps}
        name="ReadFile"
        description="a.ts"
        resultDisplay={diffResult}
        status={ToolCallStatus.Success}
      />,
      StreamingState.Idle,
    );
    expect(lastFrame()).toMatch(/MockDiff:--- a\/file\.txt/);
  });

  // 【補足】セッション保存ファイル（JSONL）には巨大な差分を全文保存せずプレビューだけを残す。
  // そのセッションを再開して表示したときは、差分が省略されたことを注記すること。
  it('renders a saved-session preview notice for truncated diff results', () => {
    const diffResult = {
      fileDiff: '--- file.txt\n+++ file.txt\n@@ -1 +1 @@\n-omitted\n+preview',
      fileName: 'file.txt',
      originalContent: 'old preview',
      newContent: 'new preview',
      truncatedForSession: true,
      fileDiffLength: 123456,
      fileDiffTruncated: true,
    };
    const { lastFrame } = renderWithContext(
      <ToolMessage {...baseProps} resultDisplay={diffResult} forceShowResult />,
      StreamingState.Idle,
    );

    expect(lastFrame()).toContain(
      'Saved session preview only; full diff omitted from JSONL (123456 chars).',
    );
    expect(lastFrame()).toContain('MockDiff:--- file.txt');
  });

  it('renders emphasis correctly', () => {
    const { lastFrame: highEmphasisFrame } = renderWithContext(
      <ToolMessage {...baseProps} emphasis="high" />,
      StreamingState.Idle,
    );
    // Check for trailing indicator or specific color if applicable (Colors are not easily testable here)
    //
    // 日本語
    // 該当する場合は末尾の印や特定の色を確認する。ここで色を検証するのは難しい。
    expect(highEmphasisFrame()).toContain('←'); // Trailing indicator for high emphasis （強調度 high のときの末尾の印）

    const { lastFrame: lowEmphasisFrame } = renderWithContext(
      <ToolMessage {...baseProps} emphasis="low" />,
      StreamingState.Idle,
    );
    // For low emphasis, the name and description might be dimmed (check for dimColor if possible)
    // This is harder to assert directly in text output without color checks.
    // We can at least ensure it doesn't have the high emphasis indicator.
    //
    // 日本語
    // 強調度 low では、名前と説明が薄く表示される場合がある（可能なら dimColor を確認したい）。
    // 色を検査しないテキスト出力だけでは直接検証しにくい。
    // せめて、強調度 high の印が付いていないことは確認できる。
    expect(lowEmphasisFrame()).not.toContain('←');
  });

  describe('subagent inline rendering (approval-only surface)', () => {
    // The verbose inline AgentExecutionDisplay frame has been retired in
    // favour of the always-on LiveAgentPanel (live progress) and
    // BackgroundTasksDialog (history / detail). ToolMessage's only
    // remaining inline subagent surface is the focus-routed approval
    // prompt — both running and committed agent states render nothing
    // inline now.
    //
    // 日本語
    // 冗長なインラインの AgentExecutionDisplay 枠は廃止され、常時表示の LiveAgentPanel（実行中の進捗）と
    // BackgroundTasksDialog（履歴・詳細）に置き換えられた。ToolMessage に残るサブエージェント関連の
    // インライン表示は、フォーカスに応じて振り分けられる承認プロンプトだけで、実行中・確定済みの
    // エージェント状態はいずれもインラインには何も描画しない。
    // 【補足】ただし下のテストにあるとおり、終了したサブエージェントは 1 行の要約を残す。
    // サブエージェント = メインのエージェントが task/agent ツールで起動する子エージェント。
    // buildProps は resultDisplay を task_execution 型にした ToolMessage 用 props を組み立てるヘルパー。
    const buildProps = (overrides: {
      data: {
        subagentName: string;
        taskDescription: string;
        taskPrompt: string;
        status: 'running' | 'completed' | 'failed' | 'cancelled';
        pendingConfirmation?: object;
        terminateReason?: string;
        executionSummary?: object;
        toolCalls?: Array<{
          callId: string;
          name: string;
          status: 'executing' | 'awaiting_approval' | 'success' | 'failed';
          description?: string;
        }>;
      };
      isFocused?: boolean;
      isPending?: boolean;
    }): ToolMessageProps => {
      const resultDisplay = {
        type: 'task_execution' as const,
        ...overrides.data,
      } as ToolMessageProps['resultDisplay'];
      return {
        ...baseProps,
        name: 'task',
        description: 'Delegate task to subagent',
        resultDisplay,
        status: ToolCallStatus.Executing,
        callId: 'gated-task-call',
        forceShowResult: true, // mirror ToolGroupMessage's forceShowResult （ToolGroupMessage が渡す forceShowResult と同じにする）
        isFocused: overrides.isFocused,
        isPending: overrides.isPending,
      };
    };

    it('running subagent without confirmation → no inline frame', () => {
      const { lastFrame } = renderWithContext(
        <ToolMessage
          {...buildProps({
            data: {
              subagentName: 'fg-agent',
              taskDescription: 'Search for files',
              taskPrompt: 'Search',
              status: 'running',
            },
          })}
        />,
        StreamingState.Responding,
      );
      const output = lastFrame() ?? '';
      // No approval surface; LiveAgentPanel + dialog handle the run.
      // 承認表示はない。実行の様子は LiveAgentPanel とダイアログが受け持つ。
      expect(output).not.toContain('MockApprovalPrompt');
      expect(output).not.toContain('Approval requested by');
      expect(output).not.toContain('Queued approval:');
    });

    it('committed (`!isPending`) terminal subagent → renders a one-line scrollback summary', () => {
      // The verbose 15-row inline frame is retired (it caused
      // scrollback flicker), but the conversation history needs to
      // keep a permanent record after the panel's 8s window expires
      // and the dialog closes. A single line preserves the history
      // without re-introducing the flicker.
      //
      // 日本語
      // 15 行の冗長なインライン枠は廃止された（スクロールバックのちらつきの原因だったため）。
      // しかし、パネルの 8 秒の表示期間が過ぎダイアログが閉じた後も、会話履歴には恒久的な記録を
      // 残す必要がある。1 行だけにすれば、ちらつきを再発させずに履歴を残せる。
      // 【補足】isPending=false は「会話履歴に確定（commit）済み」の状態を表す。
      const { lastFrame } = renderWithContext(
        <ToolMessage
          {...buildProps({
            data: {
              subagentName: 'committed-agent',
              taskDescription: 'Already done',
              taskPrompt: 'Already done',
              status: 'completed',
            },
            isPending: false,
          })}
        />,
        StreamingState.Idle,
      );
      const output = lastFrame() ?? '';
      // One-line summary: success glyph + agent name + description.
      // 1 行要約: 成功の記号 + エージェント名 + 説明。
      expect(output).toContain('✔');
      expect(output).toContain('committed-agent');
      expect(output).toContain('Already done');
      // No approval prompt — completed subagents don't sit on the
      // focus lock.
      // 承認プロンプトはない。完了したサブエージェントはフォーカスロックを保持しないため。
      expect(output).not.toContain('MockApprovalPrompt');
    });

    it('counts successful agent-tool calls as sub-agents in the summary tail', () => {
      // Direct children = successful AgentTool calls from the per-tool
      // usage stats. The failed call (a guard-blocked spawn) must not
      // count. Stats key on the raw request name, so the legacy 'task'
      // alias must count alongside the canonical 'agent'.
      //
      // 日本語
      // 直接の子エージェント数 = ツールごとの使用統計のうち、成功した AgentTool 呼び出しの数。
      // 失敗した呼び出し（ガードによって起動を阻止されたもの）は数えてはならない。統計は
      // リクエストされた生の名前をキーにしているので、正式名 'agent' に加えて旧名 'task' も数える。
      // 【補足】この例では agent 成功 2 + task 成功 1 = 3 sub-agents。read_file は数えない。
      const { lastFrame } = renderWithContext(
        <ToolMessage
          {...buildProps({
            data: {
              subagentName: 'delegator',
              taskDescription: 'Fan out work',
              taskPrompt: 'Fan out',
              status: 'completed',
              executionSummary: {
                totalToolCalls: 7,
                totalDurationMs: 22_000,
                outputTokens: 3100,
                toolUsage: [
                  {
                    name: 'agent',
                    count: 3,
                    success: 2,
                    failure: 1,
                    totalDurationMs: 0,
                    averageDurationMs: 0,
                  },
                  {
                    name: 'task',
                    count: 1,
                    success: 1,
                    failure: 0,
                    totalDurationMs: 0,
                    averageDurationMs: 0,
                  },
                  {
                    name: 'read_file',
                    count: 3,
                    success: 3,
                    failure: 0,
                    totalDurationMs: 0,
                    averageDurationMs: 0,
                  },
                ],
              },
            },
            isPending: false,
          })}
        />,
        StreamingState.Idle,
      );
      const output = lastFrame() ?? '';
      expect(output).toContain('7 tools');
      expect(output).toContain('3 sub-agents');
    });

    it('renders no sub-agent segment when the agent spawned none', () => {
      const { lastFrame } = renderWithContext(
        <ToolMessage
          {...buildProps({
            data: {
              subagentName: 'loner',
              taskDescription: 'Did it all alone',
              taskPrompt: 'Solo',
              status: 'completed',
              executionSummary: {
                totalToolCalls: 2,
                totalDurationMs: 4_000,
                outputTokens: 500,
                toolUsage: [
                  {
                    name: 'read_file',
                    count: 2,
                    success: 2,
                    failure: 0,
                    totalDurationMs: 0,
                    averageDurationMs: 0,
                  },
                ],
              },
            },
            isPending: false,
          })}
        />,
        StreamingState.Idle,
      );
      const output = lastFrame() ?? '';
      expect(output).toContain('2 tools');
      expect(output).not.toContain('sub-agent');
    });

    it('live (`isPending`) terminal subagent → renders summary inline (panel snapshot already dropped)', () => {
      // After `unregisterForeground`'s post-delete emit (#3921 swap-
      // order), the panel snapshot drops the foreground entry as soon
      // as the subagent finishes — even while the parent turn is
      // still in `pendingHistoryItems`. If the inline summary were
      // also gated on `!isPending`, a foreground subagent that
      // finishes mid-turn would simply disappear from screen until
      // commit. Render the summary in BOTH live and committed phases;
      // the live-phase filter in `ToolGroupMessage` already keeps
      // running entries from reaching this renderer.
      //
      // 日本語
      // `unregisterForeground` が削除後に通知を出すようになったため（#3921 で順序を入れ替え）、
      // サブエージェントが終了した瞬間にパネルのスナップショットからフォアグラウンドの項目が消える。
      // 親のターンがまだ `pendingHistoryItems`（確定前の履歴）にある間でも同様である。
      // もしインライン要約も `!isPending` を条件にしていたら、ターン途中で終了したフォアグラウンドの
      // サブエージェントは、確定されるまで画面から消えてしまう。そこで要約は実行中（live）・確定済み
      // （committed）の両方の段階で描画する。実行中のものは `ToolGroupMessage` 側の live 段階の
      // フィルタがすでにこの描画処理に届かないようにしている。
      const { lastFrame } = renderWithContext(
        <ToolMessage
          {...buildProps({
            data: {
              subagentName: 'live-terminal',
              taskDescription: 'Just finished mid-turn',
              taskPrompt: 'Mid-turn',
              status: 'completed',
            },
            isPending: true,
          })}
        />,
        StreamingState.Responding,
      );
      const output = lastFrame() ?? '';
      expect(output).toContain('✔');
      expect(output).toContain('Just finished mid-turn');
    });

    // 【補足】失敗したサブエージェントは ✖ と終了理由（terminateReason）を 1 行要約に含める。
    it('failed subagent → renders summary with terminate reason', () => {
      const { lastFrame } = renderWithContext(
        <ToolMessage
          {...buildProps({
            data: {
              subagentName: 'failed-agent',
              taskDescription: 'Crashed early',
              taskPrompt: 'Crashed early',
              status: 'failed',
              terminateReason: 'Network timeout',
            },
          })}
        />,
        StreamingState.Idle,
      );
      const output = lastFrame() ?? '';
      expect(output).toContain('✖');
      expect(output).toContain('failed-agent');
      expect(output).toContain('Crashed early');
      expect(output).toContain('Network timeout');
    });

    // 【補足】サブエージェントがツール実行の承認を待っていて（pendingConfirmation）、かつ承認の
    // フォーカスがこのツール呼び出しにある場合、「Approval requested by <エージェント名>」の見出しと
    // 承認プロンプトを表示する。複数のサブエージェントが同時に承認待ちになり得るので、フォーカスを
    // 持つ 1 つだけが入力を受け付ける設計（フォーカスがない場合は下の「Queued approval」）。
    it('pendingConfirmation && isFocused → renders banner with agent label', () => {
      const { lastFrame } = renderWithContext(
        <ToolMessage
          {...buildProps({
            data: {
              subagentName: 'fg-agent',
              taskDescription: 'Search for files',
              taskPrompt: 'Search',
              status: 'running',
              pendingConfirmation: {} as object,
            },
            isFocused: true,
          })}
        />,
        StreamingState.Responding,
      );
      const output = lastFrame() ?? '';
      expect(output).toContain('Approval requested by');
      expect(output).toContain('fg-agent');
      expect(output).toContain('MockApprovalPrompt');
    });

    it('focused approval shows the last three prior tool calls as context', () => {
      // Permission-context ask of issue #6569: the user should see what
      // the subagent was doing before it parked this request, not an
      // isolated command. The call awaiting approval itself is excluded
      // (the confirmation prompt below already shows it in full).
      //
      // 日本語
      // issue #6569 の「承認時の文脈」の要望: ユーザーは単独のコマンドだけでなく、サブエージェントが
      // この承認要求を出す前に何をしていたかを見られるべきである。承認待ちの呼び出し自体は除外する
      // （その下の承認プロンプトがすでに完全な形で表示しているため）。
      const { lastFrame } = renderWithContext(
        <ToolMessage
          {...buildProps({
            data: {
              subagentName: 'fg-agent',
              taskDescription: 'Investigate flaky test',
              taskPrompt: 'Investigate',
              status: 'running',
              pendingConfirmation: {} as object,
              toolCalls: [
                {
                  callId: 'c1',
                  name: 'read_file',
                  status: 'success',
                  description: 'vitest.config.ts',
                },
                {
                  callId: 'c2',
                  name: 'read_file',
                  status: 'success',
                  description: 'flaky.test.ts',
                },
                {
                  callId: 'c3',
                  name: 'run_shell_command',
                  status: 'failed',
                  description: 'npx vitest run flaky.test.ts',
                },
                {
                  callId: 'c4',
                  name: 'run_shell_command',
                  status: 'success',
                  description: 'git log --oneline -5',
                },
                {
                  callId: 'c5',
                  name: 'run_shell_command',
                  status: 'awaiting_approval',
                  description: 'git checkout HEAD~1',
                },
              ],
            },
            isFocused: true,
          })}
        />,
        StreamingState.Responding,
      );
      const output = lastFrame() ?? '';
      expect(output).toContain('Approval requested by');
      // Last three prior calls, oldest dropped.
      // 直前の 3 件の呼び出しだけを表示し、最も古いもの（vitest.config.ts）は表示しない。
      expect(output).not.toContain('vitest.config.ts');
      expect(output).toContain('flaky.test.ts');
      expect(output).toContain('✖');
      expect(output).toContain('npx vitest run flaky.test.ts');
      expect(output).toContain('git log --oneline -5');
      // The awaiting call is not repeated above the prompt.
      // 承認待ちの呼び出しは、プロンプトの上で重複表示しない。
      expect(output).not.toContain('git checkout HEAD~1');
    });

    it('renders no context block when the only tool call is the awaiting one', () => {
      const { lastFrame } = renderWithContext(
        <ToolMessage
          {...buildProps({
            data: {
              subagentName: 'fresh-agent',
              taskDescription: 'First action needs approval',
              taskPrompt: 'Go',
              status: 'running',
              pendingConfirmation: {} as object,
              toolCalls: [
                {
                  callId: 'c1',
                  name: 'run_shell_command',
                  status: 'awaiting_approval',
                  description: 'rm -rf build',
                },
              ],
            },
            isFocused: true,
          })}
        />,
        StreamingState.Responding,
      );
      const output = lastFrame() ?? '';
      expect(output).toContain('Approval requested by');
      // The awaiting call is never echoed as context, and with no prior
      // calls there are no glyph rows at all.
      // 承認待ちの呼び出しが文脈として表示されることはなく、それ以前の呼び出しがなければ
      // 状態記号（✔/○ など）付きの行は 1 行も出ない。
      expect(output).not.toContain('rm -rf build');
      expect(output).not.toContain('✔');
      expect(output).not.toContain('○');
    });

    // 【補足】以下 3 つは文脈行の書式の検証: 実行中は ○、表示名の対応表にないツール（MCP ツール等）は
    // 生の名前のまま、説明が空なら表示名（例: glob → Glob）だけを出す。
    it('renders an executing prior call with the ○ glyph', () => {
      const { lastFrame } = renderWithContext(
        <ToolMessage
          {...buildProps({
            data: {
              subagentName: 'fg-agent',
              taskDescription: 'Parallel work',
              taskPrompt: 'Go',
              status: 'running',
              pendingConfirmation: {} as object,
              toolCalls: [
                {
                  callId: 'c1',
                  name: 'run_shell_command',
                  status: 'executing',
                  description: 'npm run build',
                },
                {
                  callId: 'c2',
                  name: 'write_file',
                  status: 'awaiting_approval',
                  description: '/etc/hosts',
                },
              ],
            },
            isFocused: true,
          })}
        />,
        StreamingState.Responding,
      );
      const output = lastFrame() ?? '';
      expect(output).toContain('○');
      expect(output).toContain('npm run build');
    });

    it('falls back to the raw tool name for tools outside the display map', () => {
      const { lastFrame } = renderWithContext(
        <ToolMessage
          {...buildProps({
            data: {
              subagentName: 'fg-agent',
              taskDescription: 'MCP work',
              taskPrompt: 'Go',
              status: 'running',
              pendingConfirmation: {} as object,
              toolCalls: [
                {
                  callId: 'c1',
                  name: 'mcp__custom__frobnicate',
                  status: 'success',
                  description: 'widget-7',
                },
                {
                  callId: 'c2',
                  name: 'run_shell_command',
                  status: 'awaiting_approval',
                  description: 'sudo frob',
                },
              ],
            },
            isFocused: true,
          })}
        />,
        StreamingState.Responding,
      );
      const output = lastFrame() ?? '';
      expect(output).toContain('mcp__custom__frobnicate widget-7');
    });

    it('renders the display name alone when a prior call has no description', () => {
      const { lastFrame } = renderWithContext(
        <ToolMessage
          {...buildProps({
            data: {
              subagentName: 'fg-agent',
              taskDescription: 'Sparse metadata',
              taskPrompt: 'Go',
              status: 'running',
              pendingConfirmation: {} as object,
              toolCalls: [
                {
                  callId: 'c1',
                  name: 'glob',
                  status: 'success',
                  description: '',
                },
                {
                  callId: 'c2',
                  name: 'run_shell_command',
                  status: 'awaiting_approval',
                  description: 'sudo frob',
                },
              ],
            },
            isFocused: true,
          })}
        />,
        StreamingState.Responding,
      );
      const output = lastFrame() ?? '';
      expect(output).toContain('✔ Glob');
    });

    it('reserves the header and context lines out of the confirmation height budget', () => {
      // Regression for the short-terminal approval clip: the "Approval
      // requested by" header (1 line) plus one line per prior call must be
      // subtracted from what the confirmation prompt gets — otherwise the
      // options scroll off-screen and Enter approves blind (issue #6569).
      // availableHeight = max(2, availableTerminalHeight(20) - 6) = 14;
      // two prior calls + header → confirmation gets 14 - 2 - 1 = 11.
      //
      // 日本語
      // 高さの低い端末で承認表示が切れる問題の回帰テスト: 「Approval requested by」の見出し（1 行）と、
      // 直前の呼び出し 1 件につき 1 行を、承認プロンプトに割り当てる高さから差し引かなければならない。
      // そうしないと選択肢が画面外へスクロールしてしまい、内容を見ないまま Enter で承認してしまう（issue #6569）。
      // availableHeight = max(2, 端末で使える高さ(20) - 6) = 14。
      // 直前の呼び出し 2 件 + 見出し → 承認プロンプトの高さは 14 - 2 - 1 = 11。
      const { lastFrame } = renderWithContext(
        <ToolMessage
          {...buildProps({
            data: {
              subagentName: 'fg-agent',
              taskDescription: 'Investigate',
              taskPrompt: 'Investigate',
              status: 'running',
              pendingConfirmation: {} as object,
              toolCalls: [
                {
                  callId: 'c1',
                  name: 'read_file',
                  status: 'success',
                  description: 'a.ts',
                },
                {
                  callId: 'c2',
                  name: 'read_file',
                  status: 'success',
                  description: 'b.ts',
                },
                {
                  callId: 'c3',
                  name: 'run_shell_command',
                  status: 'awaiting_approval',
                  description: 'rm -rf build',
                },
              ],
            },
            isFocused: true,
          })}
          availableTerminalHeight={20}
        />,
        StreamingState.Responding,
      );
      const output = lastFrame() ?? '';
      expect(output).toContain('MockApprovalPrompt:height=11');
    });

    it('pendingConfirmation && !isFocused → renders queued marker (one-line)', () => {
      // Without this marker, a subagent waiting on another subagent's
      // approval would be invisible in the main view — the user would
      // have no inline signal that an approval is queued and would have
      // to open the dialog to discover it.
      //
      // 日本語
      // この印がないと、別のサブエージェントの承認が終わるのを待っているサブエージェントが
      // メイン画面から見えなくなる。ユーザーは承認が順番待ちであることにインラインでは気づけず、
      // ダイアログを開いて初めて知ることになってしまう。
      const { lastFrame } = renderWithContext(
        <ToolMessage
          {...buildProps({
            data: {
              subagentName: 'queued-agent',
              taskDescription: 'Lint',
              taskPrompt: 'Lint',
              status: 'running',
              pendingConfirmation: {} as object,
            },
            isFocused: false,
          })}
        />,
        StreamingState.Responding,
      );
      const output = lastFrame() ?? '';
      expect(output).toContain('Queued approval:');
      expect(output).toContain('queued-agent');
      expect(output).not.toContain('Approval requested by');
      expect(output).not.toContain('MockApprovalPrompt');
    });
  });

  it('renders AnsiOutputText for AnsiOutput results', () => {
    const ansiResult: AnsiOutput = [
      [
        {
          text: 'hello',
          fg: '#ffffff',
          bg: '#000000',
          bold: false,
          italic: false,
          underline: false,
          dim: false,
          inverse: false,
        },
      ],
    ];
    const ansiOutputDisplay: AnsiOutputDisplay = { ansiOutput: ansiResult };
    const { lastFrame } = renderWithContext(
      <ToolMessage
        {...baseProps}
        resultDisplay={ansiOutputDisplay}
        forceShowResult
      />,
      StreamingState.Idle,
    );
    expect(lastFrame()).toContain('MockAnsiOutput:hello');
    expect(lastFrame()).toContain('width=');
  });

  // 【補足】以下はシェル出力の表示行数上限（ui.shellOutputMaxLines、既定 5 行）の検証。
  // 長いコマンド出力で画面が埋まるのを防ぐため、Shell ツールだけ上限を設ける。
  // 上限が適用されないとき（他のツール、forceShowResult、設定値 0）の高さは、
  // 端末の高さ 100 から見出し等の固定分を引いた 94 になる。
  it('caps shell ANSI output to default 5 lines when not forced', () => {
    const ansiOutputDisplay: AnsiOutputDisplay = {
      ansiOutput: [
        [
          {
            text: 'a',
            fg: '',
            bg: '',
            bold: false,
            italic: false,
            underline: false,
            dim: false,
            inverse: false,
          },
        ],
      ],
      totalLines: 50,
    };
    const { lastFrame } = renderWithContext(
      <ToolMessage
        {...baseProps}
        name="Shell"
        status={ToolCallStatus.Executing}
        resultDisplay={ansiOutputDisplay}
        availableTerminalHeight={100}
      />,
      StreamingState.Idle,
    );
    const output = lastFrame()!;
    expect(output).toContain('height=5');
    expect(output).toContain('MockShellStatsBar:displayHeight=5');
  });

  it('does not cap non-shell ANSI output', () => {
    const ansiOutputDisplay: AnsiOutputDisplay = {
      ansiOutput: [
        [
          {
            text: 'a',
            fg: '',
            bg: '',
            bold: false,
            italic: false,
            underline: false,
            dim: false,
            inverse: false,
          },
        ],
      ],
      totalLines: 50,
    };
    const { lastFrame } = renderWithContext(
      <ToolMessage
        {...baseProps}
        name="some-other-tool"
        resultDisplay={ansiOutputDisplay}
        availableTerminalHeight={100}
        forceShowResult
      />,
      StreamingState.Idle,
    );
    const output = lastFrame()!;
    // availableHeight = 100 - STATIC_HEIGHT(1) - RESERVED_LINE_COUNT(5) = 94
    // 本文に使える高さ = 100 - 見出しの固定高さ(1) - 予約行数(5) = 94
    expect(output).toContain('height=94');
  });

  it('bypasses cap when forceShowResult is true', () => {
    const ansiOutputDisplay: AnsiOutputDisplay = {
      ansiOutput: [
        [
          {
            text: 'a',
            fg: '',
            bg: '',
            bold: false,
            italic: false,
            underline: false,
            dim: false,
            inverse: false,
          },
        ],
      ],
      totalLines: 50,
    };
    const { lastFrame } = renderWithContext(
      <ToolMessage
        {...baseProps}
        name="Shell"
        resultDisplay={ansiOutputDisplay}
        availableTerminalHeight={100}
        forceShowResult={true}
      />,
      StreamingState.Idle,
    );
    const output = lastFrame()!;
    // availableHeight = 100 - STATIC_HEIGHT(1) - RESERVED_LINE_COUNT(5) = 94
    // 本文に使える高さ = 100 - 見出しの固定高さ(1) - 予約行数(5) = 94
    expect(output).toContain('height=94');
  });

  it('disables cap when ui.shellOutputMaxLines is 0', () => {
    const ansiOutputDisplay: AnsiOutputDisplay = {
      ansiOutput: [
        [
          {
            text: 'a',
            fg: '',
            bg: '',
            bold: false,
            italic: false,
            underline: false,
            dim: false,
            inverse: false,
          },
        ],
      ],
      totalLines: 50,
    };
    const settingsWithDisabledCap = {
      merged: { ui: { shellOutputMaxLines: 0 } },
    } as unknown as LoadedSettings;
    const { lastFrame } = render(
      <SettingsContext.Provider value={settingsWithDisabledCap}>
        <StreamingContext.Provider value={StreamingState.Idle}>
          <ToolMessage
            {...baseProps}
            name="Shell"
            status={ToolCallStatus.Executing}
            resultDisplay={ansiOutputDisplay}
            availableTerminalHeight={100}
          />
        </StreamingContext.Provider>
      </SettingsContext.Provider>,
    );
    const output = lastFrame()!;
    expect(output).toContain('height=94');
  });

  it('respects user-configured cap value', () => {
    const ansiOutputDisplay: AnsiOutputDisplay = {
      ansiOutput: [
        [
          {
            text: 'a',
            fg: '',
            bg: '',
            bold: false,
            italic: false,
            underline: false,
            dim: false,
            inverse: false,
          },
        ],
      ],
      totalLines: 50,
    };
    const settingsWithCustomCap = {
      merged: { ui: { shellOutputMaxLines: 12 } },
    } as unknown as LoadedSettings;
    const { lastFrame } = render(
      <SettingsContext.Provider value={settingsWithCustomCap}>
        <StreamingContext.Provider value={StreamingState.Idle}>
          <ToolMessage
            {...baseProps}
            name="Shell"
            status={ToolCallStatus.Executing}
            resultDisplay={ansiOutputDisplay}
            availableTerminalHeight={100}
          />
        </StreamingContext.Provider>
      </SettingsContext.Provider>,
    );
    const output = lastFrame()!;
    expect(output).toContain('height=12');
  });

  it('caps shell completed string output (returnDisplayMessage path)', () => {
    // shell.ts emits the final result as a plain string via
    // `returnDisplayMessage = result.output`, so the completed shell
    // tool flows through StringResultRenderer, not the ANSI branch.
    // The cap must still apply.
    //
    // 日本語
    // shell.ts は最終結果を `returnDisplayMessage = result.output` によってプレーンな文字列として出すため、
    // 完了したシェルツールは ANSI の分岐ではなく StringResultRenderer を通る。
    // その経路でも行数上限は適用されなければならない。
    const longString = Array.from(
      { length: 30 },
      (_, i) => `line ${i + 1}`,
    ).join('\n');
    const { lastFrame } = renderWithContext(
      <ToolMessage
        {...baseProps}
        name="Shell"
        resultDisplay={longString}
        status={ToolCallStatus.Executing}
        availableTerminalHeight={100}
      />,
      StreamingState.Idle,
    );
    const output = lastFrame()!;
    // With cap=5, the string path should show the last 5 content rows
    // (the +1 height compensates for MaxSizedBox's overflow banner row,
    // matching the ANSI path's 5 content rows + stats bar).
    //
    // 日本語
    // 上限 5 の場合、文字列の経路では最後の 5 行が表示されるはず
    // （高さを +1 しているのは MaxSizedBox の省略表示行の分を補うためで、
    // ANSI 経路の「本文 5 行 + 統計バー」と表示行数をそろえている）。
    expect(output).not.toContain('line 1\n');
    expect(output).not.toContain('line 10');
    expect(output).toContain('line 26');
    expect(output).toContain('line 27');
    expect(output).toContain('line 28');
    expect(output).toContain('line 29');
    expect(output).toContain('line 30');
  });

  // 【補足】5000 行のような巨大な文字列を丸ごと MaxSizedBox に渡すと、全行のレイアウト計算で描画が重くなる。
  // そこで表示に必要な末尾部分だけを事前に切り出す（pre-slice）。隠れた行数の表示は正確であること。
  it('pre-slices large non-shell string output before MaxSizedBox layout', () => {
    const longString = Array.from(
      { length: 5000 },
      (_, i) => `line ${i + 1}`,
    ).join('\n');
    const { lastFrame } = renderWithContext(
      <ToolMessage
        {...baseProps}
        name="some-other-tool"
        resultDisplay={longString}
        status={ToolCallStatus.Success}
        availableTerminalHeight={12}
        forceShowResult
      />,
      StreamingState.Idle,
    );
    const output = lastFrame()!;

    expect(output).toContain('... first 4995 lines hidden ...');
    expect(output).not.toContain('line 4995');
    expect(output).toContain('line 4996');
    expect(output).toContain('line 4997');
    expect(output).toContain('line 4998');
    expect(output).toContain('line 4999');
    expect(output).toContain('line 5000');
  });

  // 【補足】改行のない 1 行の巨大文字列も、表示幅（20 桁）で折り返したときの行数を基準に事前に切り出すこと。
  it('pre-slices single-line output by visual width before MaxSizedBox layout', () => {
    const longSingleLine = Array.from({ length: 1000 }, (_, i) =>
      String(i % 10),
    ).join('');
    const { lastFrame } = renderWithContext(
      <ToolMessage
        {...baseProps}
        name="some-other-tool"
        contentWidth={20}
        resultDisplay={longSingleLine}
        status={ToolCallStatus.Success}
        availableTerminalHeight={12}
        forceShowResult
      />,
      StreamingState.Idle,
    );
    const output = lastFrame()!;

    expect(output).toMatch(/\.\.\. first \d+ lin/);
    expect(output).not.toContain(longSingleLine);
    expect(output).toContain(longSingleLine.slice(-10));
  });

  // 【補足】ちょうど収まる行数のときは切り出さない（境界値で余計な「lines hidden」が出ないこと）。
  it('does not pre-slice string output that exactly fits available height', () => {
    const exactFitString = Array.from(
      { length: 6 },
      (_, i) => `line ${i + 1}`,
    ).join('\n');
    const { lastFrame } = renderWithContext(
      <ToolMessage
        {...baseProps}
        name="some-other-tool"
        resultDisplay={exactFitString}
        status={ToolCallStatus.Success}
        availableTerminalHeight={12}
        forceShowResult
      />,
      StreamingState.Idle,
    );
    const output = lastFrame()!;

    expect(output).not.toContain('lines hidden');
    expect(output).toContain('line 1');
    expect(output).toContain('line 6');
  });

  it.each([
    ['negative', -1],
    ['fractional', 1.5],
    ['NaN-via-string', 'abc' as unknown as number],
  ])('clamps %s shellOutputMaxLines to a safe value', (_label, badValue) => {
    // 【補足】設定ファイルに不正な値（負数・小数・数値でない文字列）が書かれても、例外にせず安全な値に丸めること。
    const ansiOutputDisplay: AnsiOutputDisplay = {
      ansiOutput: [
        [
          {
            text: 'a',
            fg: '',
            bg: '',
            bold: false,
            italic: false,
            underline: false,
            dim: false,
            inverse: false,
          },
        ],
      ],
      totalLines: 50,
    };
    const settingsWithBadCap = {
      merged: { ui: { shellOutputMaxLines: badValue } },
    } as unknown as LoadedSettings;
    const { lastFrame } = render(
      <SettingsContext.Provider value={settingsWithBadCap}>
        <StreamingContext.Provider value={StreamingState.Idle}>
          <ToolMessage
            {...baseProps}
            name="Shell"
            status={ToolCallStatus.Executing}
            resultDisplay={ansiOutputDisplay}
            availableTerminalHeight={100}
          />
        </StreamingContext.Provider>
      </SettingsContext.Provider>,
    );
    const output = lastFrame()!;
    // -1 → 0 → cap disabled (height=94)
    // 1.5 → 1 → cap to 1 (height=1)
    // 'abc' → NaN → 0 → cap disabled (height=94)
    //
    // 日本語
    // -1 → 0 → 上限なし（height=94）
    // 1.5 → 1（切り捨て）→ 上限 1（height=1）
    // 'abc' → NaN → 0 → 上限なし（height=94）
    if (
      typeof badValue === 'number' &&
      Number.isFinite(badValue) &&
      badValue > 0
    ) {
      expect(output).toContain(`height=${Math.floor(badValue)}`);
    } else {
      expect(output).toContain('height=94');
    }
  });

  it('does not cap non-shell string output', () => {
    const longString = Array.from(
      { length: 30 },
      (_, i) => `line ${i + 1}`,
    ).join('\n');
    const { lastFrame } = renderWithContext(
      <ToolMessage
        {...baseProps}
        name="some-other-tool"
        resultDisplay={longString}
        status={ToolCallStatus.Success}
        availableTerminalHeight={100}
        forceShowResult
      />,
      StreamingState.Idle,
    );
    const output = lastFrame()!;
    // availableHeight = 94, well above 30 lines → all visible
    // 本文に使える高さは 94 で、30 行を十分上回る → 全行が見える
    expect(output).toContain('line 1');
    expect(output).toContain('line 30');
  });

  // 【補足】ExitPlanMode（プランモードで作成した計画をユーザーに提示し、承認されたら実行に移るツール）の結果表示。
  // 却下された場合も、何が却下されたか分かるよう計画本文を表示し続ける。
  it('renders rejected plan content with plan text still visible', () => {
    const planResultDisplay = {
      type: 'plan_summary' as const,
      message: 'Plan was rejected. Remaining in plan mode.',
      plan: '# My Plan\n- Step 1: Do something\n- Step 2: Do another thing',
      rejected: true,
    };

    const { lastFrame } = renderWithContext(
      <ToolMessage
        {...baseProps}
        name="ExitPlanMode"
        description="Plan:"
        status={ToolCallStatus.Canceled}
        resultDisplay={planResultDisplay}
      />,
      StreamingState.Idle,
    );

    const output = lastFrame();
    expect(output).toContain('Plan was rejected. Remaining in plan mode.');
    expect(output).toContain('MockMarkdown:# My Plan');
    expect(output).toContain('- Step 1: Do something');
    expect(output).toContain('- Step 2: Do another thing');
  });

  // 【補足】以下 3 つは、構造化された resultDisplay（shell_result / ask_user_question_answers / mcp_app）を
  // JSON 文字列化せず、それぞれの表示用テキスト（text や fallbackText）で描画することの確認。
  // mcp_app は MCP サーバーが返す HTML の UI だが、端末では HTML を表示できないので代替テキストを出す。
  it('renders structured shell results as their display text', () => {
    const { lastFrame } = renderWithContext(
      <ToolMessage
        {...baseProps}
        forceShowResult
        resultDisplay={{
          type: 'shell_result',
          version: 1,
          text: 'Health check complete',
          output: 'raw stdout must not replace display text',
          directory: '/workspace',
          exitCode: 0,
          signal: null,
          pid: 42,
          error: null,
          outcome: 'completed',
          notices: [],
          truncated: false,
          outputFiles: [],
        }}
      />,
      StreamingState.Idle,
    );
    expect(lastFrame()).toContain('MockMarkdown:Health check complete');
    expect(lastFrame()).not.toContain('shell_result');
    expect(lastFrame()).not.toContain('raw stdout');
  });

  it('renders structured question answers as their display text', () => {
    const { lastFrame } = renderWithContext(
      <ToolMessage
        {...baseProps}
        forceShowResult
        resultDisplay={{
          type: 'ask_user_question_answers',
          text: 'Selected Staging',
          answers: [{ question: 'Deploy where?', answer: 'Staging' }],
        }}
      />,
      StreamingState.Idle,
    );

    expect(lastFrame()).toContain('MockMarkdown:Selected Staging');
    expect(lastFrame()).not.toContain('ask_user_question_answers');
  });

  it('renders MCP App fallback text instead of stringifying HTML', () => {
    const html = `<main>PROBE_MCP_APP_HTML${'x'.repeat(200)}</main>`;
    const { lastFrame } = renderWithContext(
      <ToolMessage
        {...baseProps}
        forceShowResult
        resultDisplay={{
          type: 'mcp_app',
          serverName: 'demo',
          resourceUri: 'ui://demo/dashboard',
          html,
          toolResult: { content: [{ type: 'text', text: 'Dashboard ready' }] },
          toolArguments: {},
          fallbackText: 'Dashboard ready',
        }}
      />,
      StreamingState.Idle,
    );

    const output = lastFrame();
    expect(output).toContain('MockMarkdown:Dashboard ready');
    expect(output).not.toContain('PROBE_MCP_APP_HTML');
    expect(output).not.toContain('mcp_app');
  });

  it('renders approved plan content with approval message', () => {
    const planResultDisplay = {
      type: 'plan_summary' as const,
      message: 'User approved the plan.',
      plan: '# My Plan\n- Step 1\n- Step 2',
    };

    const { lastFrame } = renderWithContext(
      <ToolMessage
        {...baseProps}
        name="ExitPlanMode"
        description="Plan:"
        status={ToolCallStatus.Success}
        resultDisplay={planResultDisplay}
        forceShowResult
      />,
      StreamingState.Idle,
    );

    const output = lastFrame();
    expect(output).toContain('User approved the plan.');
    expect(output).toContain('MockMarkdown:# My Plan');
    expect(output).toContain('- Step 1');
    expect(output).toContain('- Step 2');
  });
});

// 【補足】表示言語（i18n）切り替え時の挙動を検証する。ツール名（見出しのバッジ）は翻訳して表示するが、
// ツールの出力本文は翻訳してはならない（たまたま翻訳辞書のキーと一致する英文でも、原文のまま出す）。
// afterEach で言語を英語に戻し、他のテストへ影響しないようにしている。
describe('<ToolMessage /> localized badge', () => {
  const localizedProps: ToolMessageProps = {
    callId: 'tool-i18n',
    name: 'ReadFile',
    description: '',
    resultDisplay: '',
    status: ToolCallStatus.Success,
    contentWidth: 80,
    confirmationDetails: undefined,
    emphasis: 'medium',
    config: {} as Config,
  };

  afterEach(async () => {
    const { setLanguageAsync } = await import('../../../i18n/index.js');
    await setLanguageAsync('en');
  });

  it.each([
    ['Shell', 'zh'],
    ['ReadFile', 'zh'],
    ['Shell', 'zh-TW'],
    ['ReadFile', 'zh-TW'],
  ])(
    'preserves literal successful %s output under %s',
    async (name, language) => {
      const { setLanguageAsync } = await import('../../../i18n/index.js');
      await setLanguageAsync(language);
      const literal =
        "You've used up your weekly credits. Please try again after the reset.";
      const { lastFrame, unmount } = renderWithContext(
        <ToolMessage
          {...localizedProps}
          name={name}
          resultDisplay={literal}
          forceShowResult
          renderOutputAsMarkdown={false}
          config={{ getShouldUseNodePtyShell: () => false } as Config}
        />,
        StreamingState.Idle,
      );
      try {
        const output = (lastFrame() ?? '').replace(/\s+/g, ' ');
        expect(output).toContain(literal);
        expect(output).not.toContain('周额度已用完');
        expect(output).not.toContain('週額度已用完');
      } finally {
        unmount();
      }
    },
  );

  it('shows the localized display name under the zh locale', async () => {
    const { setLanguageAsync } = await import('../../../i18n/index.js');
    await setLanguageAsync('zh');
    const { lastFrame } = renderWithContext(
      <ToolMessage {...localizedProps} />,
      StreamingState.Idle,
    );
    const output = lastFrame() ?? '';
    expect(output).toContain('读取文件');
    expect(output).not.toContain('ReadFile');
    // 15s timeout (not the 5s default): setLanguageAsync() loads locale
    // resources lazily and intermittently exceeds 5s on the heavily
    // parallelized macOS CI runner, flaking the merge queue.
    //
    // 日本語
    // タイムアウトは既定の 5 秒ではなく 15 秒: setLanguageAsync() はロケールのリソースを遅延読み込み
    // するため、並列度の高い macOS の CI ランナーでは時々 5 秒を超え、マージキューが不安定に失敗していた。
  }, 15000);

  it('keeps the English display name under the en locale', async () => {
    const { setLanguageAsync } = await import('../../../i18n/index.js');
    await setLanguageAsync('en');
    const { lastFrame } = renderWithContext(
      <ToolMessage {...localizedProps} />,
      StreamingState.Idle,
    );
    expect(lastFrame() ?? '').toContain('ReadFile');
  }, 15000);
});

// 【補足】ui.showToolCallArgs 設定を有効にすると、ツールの見出しの下にツール呼び出しの生の引数（JSON）を
// 1 行で表示する。ツールの説明文（getDescription）では省かれる引数（例: Edit の old_string/new_string）を
// ユーザーが確認できるようにするための機能。formatInlineToolArgs はその 1 行を作る関数で、
//   - 説明文と同じ JSON なら重複を避けて出さない（MCP ツール）
//   - 長すぎる場合は「先頭部分… +N chars (Ctrl+O の案内)」の形に切り詰める（最大 1000 桁、幅が分かれば 2 行分）
//   - 双方向制御文字の除去、循環参照などで JSON 化できなければ undefined
// を担う。fullDetail（トランスクリプト）では切り詰めない。
describe('ToolMessage inline tool-call arguments (ui.showToolCallArgs)', () => {
  const mockConfig = {
    getShouldUseNodePtyShell: () => false,
  } as unknown as Config;

  const argsProps: ToolMessageProps = {
    callId: 'tool-args-1',
    name: 'Edit',
    description: 'src/foo.ts',
    args: { file_path: 'src/foo.ts', old_string: 'a', new_string: 'b' },
    resultDisplay: undefined,
    status: ToolCallStatus.Success,
    contentWidth: 120,
    confirmationDetails: undefined,
    emphasis: 'medium',
    config: mockConfig,
  };

  describe('formatInlineToolArgs', () => {
    it('serializes args to one-line JSON', () => {
      expect(formatInlineToolArgs({ a: 1, b: 'x' }, 'summary', false)).toBe(
        '{"a":1,"b":"x"}',
      );
    });

    it('returns undefined for missing or empty args', () => {
      expect(formatInlineToolArgs(undefined, 'summary', false)).toBeUndefined();
      expect(formatInlineToolArgs({}, 'summary', false)).toBeUndefined();
    });

    it('skips the row when the description already IS the args JSON (MCP)', () => {
      // DiscoveredMCPToolInvocation.getDescription() returns
      // safeJsonStringify(params), so rendering both would print it twice.
      // DiscoveredMCPToolInvocation.getDescription() は safeJsonStringify(params) を返すので、
      // 両方を描画すると同じ内容が 2 回表示されてしまう。
      const args = { owner: 'QwenLM', repo: 'qwen-code' };
      expect(
        formatInlineToolArgs(args, JSON.stringify(args), false),
      ).toBeUndefined();
    });

    it('still renders when the description only resembles JSON', () => {
      expect(formatInlineToolArgs({ a: 1 }, '{not json', false)).toBe(
        '{"a":1}',
      );
    });

    it('still renders when a JSON description describes different args', () => {
      expect(formatInlineToolArgs({ a: 1 }, '{"a":2}', false)).toBe('{"a":1}');
    });

    it('caps the whole row at exactly 1000 columns when no width is known', () => {
      // Pinned as literals: docs/users/configuration/settings.md promises "at
      // most 1000 characters", and the marker is reserved INSIDE that budget
      // (978 + 22 = 1000) so the `+N chars` tail is not what spills onto the
      // row after the last one we are allowed to draw. A drifting cap or a
      // corrupted `+N chars` counter must turn this red rather than ship green.
      //
      // 日本語
      // 値はリテラルで固定する: docs/users/configuration/settings.md は「最大 1000 文字」と約束しており、
      // 末尾の印はその予算の内側に確保される（978 + 22 = 1000）。そのため `+N chars` の部分が、描画を
      // 許された最後の行からはみ出すことはない。上限がずれたり `+N chars` の数え方が壊れたりしたら、
      // 気づかずに出荷されるのではなく、このテストが失敗しなければならない。
      const args = { content: 'x'.repeat(5000) };
      const json = JSON.stringify(args);
      expect(json).toHaveLength(5014);

      const out = formatInlineToolArgs(args, 'file.txt', false);

      expect(out).toBe(`${json.slice(0, 978)}… +4036 chars (${toggleKeyHint})`);
      expect(out).toHaveLength(1000);
    });

    it('never cuts a surrogate pair in half at the cap boundary', () => {
      // 973 x's put the emoji astride the head budget: it is the code point the
      // cut lands on, which a code-unit slice would leave as a lone high
      // surrogate — drawn as a replacement glyph in the terminal.
      //
      // 日本語
      // x を 973 個並べると、絵文字がちょうど先頭部分の予算の境界にまたがる。切断位置はこの絵文字の
      // コードポイント上になり、コードユニット単位で切ると上位サロゲートだけが取り残され、端末では
      // 置換文字（�）として表示されてしまう。
      // 【補足】JavaScript の文字列は UTF-16 なので、絵文字のような U+10000 以上の文字は 2 つのコードユニット
      // （サロゲートペア）で表される。Java の String も同じ仕組み。
      const args = { a: 'x'.repeat(973) + '\u{1F600}' };
      const json = JSON.stringify(args);
      const out = formatInlineToolArgs(args, 'summary', false);

      expect(out).toBeDefined();
      // No unpaired surrogate anywhere in the rendered row.
      // 描画された行のどこにも、対になっていないサロゲートがないこと。
      expect(out).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
      expect(out).not.toMatch(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
      // The emoji plus the closing `"}` — three code points, not the four
      // UTF-16 code units they occupy.
      // 隠れるのは絵文字と閉じの `"}`。占める UTF-16 コードユニットは 4 つだが、コードポイントでは 3 つと数える。
      expect(out).toBe(`${json.slice(0, 979)}… +3 chars (${toggleKeyHint})`);
    });

    it('counts hidden astral characters as code points, not code units', () => {
      // The row advertises what Ctrl+O will reveal, and Ctrl+O reveals
      // characters. A code-unit count double-reports every emoji, so a payload
      // of them would promise twice the content that actually exists — the
      // same `toCodePoints` accounting the rest of this file uses.
      //
      // 日本語
      // この行は Ctrl+O で何が表示されるかを予告するもので、Ctrl+O が表示するのは文字である。
      // コードユニットで数えると絵文字 1 つを 2 文字と数えてしまい、絵文字ばかりの内容では実際の
      // 倍の量を予告することになる。このファイルの他の部分と同じ `toCodePoints` による数え方を使う。
      const args = { a: 'x'.repeat(2000) + '\u{1F600}'.repeat(100) };
      const out = formatInlineToolArgs(args, 'summary', false);
      const hidden = Number(/\+(\d+) chars/.exec(out ?? '')?.[1]);

      // 2000 x's + 100 emoji + the 8 structural chars of {"a":"…"} = 2108 code
      // points; 978 of them are shown.
      // x 2000 個 + 絵文字 100 個 + {"a":"…"} の構造部分 8 文字 = 2108 コードポイント。そのうち 978 個が表示される。
      expect(hidden).toBe(2108 - 978);
    });

    it('bounds the row to two wrapped rows when the row width is known', () => {
      // The height budget in ToolGroupMessage counts a result-less tool as one
      // line and never sees this row, so a character-only cap let one pending
      // batch draw past the terminal height (#5798). At width 40 the row may
      // occupy 80 columns, not 1000.
      //
      // 日本語
      // ToolGroupMessage の高さ予算は、結果のないツールを 1 行と数え、この引数行を考慮しない。そのため
      // 文字数だけの上限では、保留中のツール群 1 つが端末の高さを超えて描画されてしまった（#5798）。
      // 幅 40 なら、この行が使えるのは 1000 桁ではなく 80 桁（2 行分）。
      const args = { content: 'x'.repeat(5000) };
      const out = formatInlineToolArgs(args, 'file.txt', false, 40);

      expect(out).toBeDefined();
      expect(out?.length).toBeLessThanOrEqual(80);
      expect(out).toContain(`chars (${toggleKeyHint})`);
      // Tighter of the two bounds wins: a very wide row still stops at 1000.
      // 2 つの上限のうち厳しい方が適用される: 非常に幅の広い行でも 1000 で止まる。
      expect(formatInlineToolArgs(args, 'file.txt', false, 4000)).toHaveLength(
        1000,
      );
    });

    it('measures the row in columns, so full-width args wrap at half the count', () => {
      // Columns, not code points, are what decide where ink wraps: a CJK
      // argument fills the row in half the characters.
      // ink が折り返す位置を決めるのはコードポイント数ではなく桁数（表示幅）である。
      // CJK（中日韓）の全角文字は 1 文字 2 桁なので、半分の文字数で行が埋まる。
      const args = { a: '固'.repeat(500) };
      const out = formatInlineToolArgs(args, 'summary', false, 40);
      const head = out?.slice(0, out.indexOf('…')) ?? '';
      const cjkCount = (head.match(/固/g) ?? []).length;

      // 80 columns total, ~21 reserved for the marker: ~59 columns of head,
      // which is ~29 double-width characters, not ~59.
      // 合計 80 桁のうち約 21 桁は末尾の印に確保され、先頭部分は約 59 桁。
      // これは全角文字なら約 29 文字で、約 59 文字ではない。
      expect(cjkCount).toBeGreaterThan(20);
      expect(cjkCount).toBeLessThan(35);
    });

    it('lifts both caps in full-detail mode', () => {
      const args = { content: 'x'.repeat(5000) };
      expect(formatInlineToolArgs(args, 'file.txt', true)).toBe(
        JSON.stringify(args),
      );
      expect(formatInlineToolArgs(args, 'file.txt', true, 40)).toBe(
        JSON.stringify(args),
      );
    });

    it('strips bidi override characters from the rendered args', () => {
      // Trojan Source (CVE-2021-42572): JSON.stringify escapes C0 controls but
      // leaves U+202E alone, which would visually reorder the very payload
      // this row exists to expose.
      //
      // 日本語
      // Trojan Source（CVE-2021-42572）: JSON.stringify は C0 制御文字はエスケープするが U+202E はそのまま残す。
      // 残すと、この行がまさに見せるために存在する引数の内容が、見た目上並べ替えられてしまう
      // （例: 'report\u202egpj.exe' は画面上 'reportexe.jpg' のように見える）。
      const out = formatInlineToolArgs(
        { file_path: 'report\u202egpj.exe' },
        'report',
        false,
      );
      expect(out).toBeDefined();
      expect(out).not.toMatch(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/);
      expect(out).toContain('file_path');
    });

    it('returns undefined for unserializable args instead of throwing', () => {
      const circular: Record<string, unknown> = {};
      circular['self'] = circular;
      expect(formatInlineToolArgs(circular, 'summary', false)).toBeUndefined();
    });
  });

  // 【補足】ここからは ToolMessage に組み込んだ状態での表示確認（showToolCallArgs prop のオン/オフ）。
  it('does not render the args row when the setting is off', () => {
    const { lastFrame } = renderWithContext(
      <ToolMessage {...argsProps} />,
      StreamingState.Idle,
    );
    const output = lastFrame() ?? '';
    expect(output).toContain('src/foo.ts');
    expect(output).not.toContain('old_string');
  });

  it('renders the full raw args when the setting is on', () => {
    const { lastFrame } = renderWithContext(
      <ToolMessage {...argsProps} showToolCallArgs={true} />,
      StreamingState.Idle,
    );
    const output = lastFrame() ?? '';
    // The parameters Edit's getDescription() drops are what the setting exists
    // to recover.
    // Edit の getDescription() が省いてしまう引数を見えるようにすることこそ、この設定の存在理由である。
    expect(output).toContain('old_string');
    expect(output).toContain('new_string');
  });

  it('prints an MCP payload once, not twice', () => {
    const mcpArgs = { owner: 'QwenLM', repo: 'qwen-code' };
    const { lastFrame } = renderWithContext(
      <ToolMessage
        {...argsProps}
        name="mcp__github__list_issues"
        description={JSON.stringify(mcpArgs)}
        args={mcpArgs}
        showToolCallArgs={true}
      />,
      StreamingState.Idle,
    );
    const output = lastFrame() ?? '';
    expect(output.split('QwenLM').length - 1).toBe(1);
  });

  // 【補足】daemon（サーバー経由）経路では args が渡ってこないことがあり、その場合は何も追加表示しない。
  it('renders nothing extra when args are absent (daemon path)', () => {
    const { lastFrame } = renderWithContext(
      <ToolMessage {...argsProps} args={undefined} showToolCallArgs={true} />,
      StreamingState.Idle,
    );
    const output = lastFrame() ?? '';
    expect(output).toContain('src/foo.ts');
    expect(output).not.toContain('{');
  });
});
