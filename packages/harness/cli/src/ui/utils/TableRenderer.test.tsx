/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: ui/utils/TableRenderer.tsx の <TableRenderer> のテスト。
// TableRenderer は Markdown の表（| a | b |）を罫線付きの表として端末に描画する部品で、MarkdownDisplay.tsx から呼ばれる。
// 端末幅に収まるよう列幅を計算し、長いセルは折り返す。セル内の Markdown（太字・リンク・コード等）は装飾に変換し、
// 列幅は「記号を除いた表示上の文字幅」で計算する（絵文字や CJK 文字は 2 桁幅として扱う）。
// 各テストは文字列の包含チェックに加え、SVG スナップショット（toMatchSvgSnapshot）で見た目全体を固定している。
import { describe, it, expect } from 'vitest';
import { TableRenderer } from './TableRenderer.js';
import { renderWithProviders } from '../../test-utils/render.js';

describe('TableRenderer', () => {
  // 【補足】基本形: 見出し + 3 行の表。'├' で始まる区切り線が行数ぶん（見出し下 + 行間）あることも確認する。
  it('renders a 3x3 table correctly', async () => {
    const headers = ['Header 1', 'Header 2', 'Header 3'];
    const rows = [
      ['Row 1, Col 1', 'Row 1, Col 2', 'Row 1, Col 3'],
      ['Row 2, Col 1', 'Row 2, Col 2', 'Row 2, Col 3'],
      ['Row 3, Col 1', 'Row 3, Col 2', 'Row 3, Col 3'],
    ];
    const terminalWidth = 80;

    const renderResult = await renderWithProviders(
      <TableRenderer
        headers={headers}
        rows={rows}
        terminalWidth={terminalWidth}
      />,
    );
    const { lastFrame, unmount } = renderResult;
    const output = lastFrame();
    expect(output).toContain('Header 1');
    expect(output).toContain('Row 1, Col 1');
    expect(output).toContain('Row 3, Col 3');
    expect(
      output.split('\n').filter((line) => line.startsWith('├')),
    ).toHaveLength(rows.length);
    await expect(renderResult).toMatchSvgSnapshot();
    unmount();
  });

  it('renders a table with long headers and 4 columns correctly', async () => {
    const headers = [
      'Very Long Column Header One',
      'Very Long Column Header Two',
      'Very Long Column Header Three',
      'Very Long Column Header Four',
    ];
    const rows = [
      ['Data 1.1', 'Data 1.2', 'Data 1.3', 'Data 1.4'],
      ['Data 2.1', 'Data 2.2', 'Data 2.3', 'Data 2.4'],
      ['Data 3.1', 'Data 3.2', 'Data 3.3', 'Data 3.4'],
    ];
    const terminalWidth = 80;

    const renderResult = await renderWithProviders(
      <TableRenderer
        headers={headers}
        rows={rows}
        terminalWidth={terminalWidth}
      />,
    );
    const { lastFrame, unmount } = renderResult;
    const output = lastFrame();
    // Since terminalWidth is 80 and headers are long, they might be truncated.
    // We just check for some of the content.
    // terminalWidth は 80 で見出しが長く、一部が切り詰められる可能性があるため、内容の一部だけを確認する。
    expect(output).toContain('Data 1.1');
    expect(output).toContain('Data 3.4');
    await expect(renderResult).toMatchSvgSnapshot();
    unmount();
  });

  // 【補足】長いセルが複数行に折り返されても、その行の内容がすべて出てから区切り線が入り、次の行が続くこと（行の境界が崩れない）。
  it('wraps long cell content correctly', async () => {
    const headers = ['Col 1', 'Col 2', 'Col 3'];
    const rows = [
      [
        'Short',
        'This is a very long cell content that should wrap to multiple lines END1',
        'Short',
      ],
      ['Second', 'ROW2', 'Done'],
    ];
    const terminalWidth = 50;

    const renderResult = await renderWithProviders(
      <TableRenderer
        headers={headers}
        rows={rows}
        terminalWidth={terminalWidth}
      />,
    );
    const { lastFrame, unmount } = renderResult;
    const output = lastFrame();
    expect(output).toContain('This is a very');
    expect(output).toContain('long cell');
    const outputLines = output.split('\n');
    const firstRowEndIndex = outputLines.findIndex((line) =>
      line.includes('END1'),
    );
    const secondRowIndex = outputLines.findIndex((line) =>
      line.includes('ROW2'),
    );
    const separatorIndexes = outputLines
      .map((line, index) => (line.startsWith('├') ? index : -1))
      .filter((index) => index >= 0);
    expect(separatorIndexes).toHaveLength(2);
    const bodySeparatorIndex = separatorIndexes[1] ?? -1;
    expect(firstRowEndIndex).toBeGreaterThan(-1);
    expect(bodySeparatorIndex).toBeGreaterThan(firstRowEndIndex);
    expect(secondRowIndex).toBeGreaterThan(bodySeparatorIndex);
    await expect(renderResult).toMatchSvgSnapshot();
    unmount();
  });

  it('wraps all long columns correctly', async () => {
    const headers = ['Col 1', 'Col 2', 'Col 3'];
    const rows = [
      [
        'This is a very long text that needs wrapping in column 1',
        'This is also a very long text that needs wrapping in column 2',
        'And this is the third long text that needs wrapping in column 3',
      ],
    ];
    const terminalWidth = 60;

    const renderResult = await renderWithProviders(
      <TableRenderer
        headers={headers}
        rows={rows}
        terminalWidth={terminalWidth}
      />,
    );
    const { lastFrame, unmount } = renderResult;
    const output = lastFrame();
    expect(output).toContain('wrapping in');
    await expect(renderResult).toMatchSvgSnapshot();
    unmount();
  });

  it('wraps mixed long and short columns correctly', async () => {
    const headers = ['Short', 'Long', 'Medium'];
    const rows = [
      [
        'Tiny',
        'This is a very long text that definitely needs to wrap to the next line',
        'Not so long',
      ],
    ];
    const terminalWidth = 50;

    const renderResult = await renderWithProviders(
      <TableRenderer
        headers={headers}
        rows={rows}
        terminalWidth={terminalWidth}
      />,
    );
    const { lastFrame, unmount } = renderResult;
    const output = lastFrame();
    expect(output).toContain('Tiny');
    expect(output).toContain('definitely needs');
    await expect(renderResult).toMatchSvgSnapshot();
    unmount();
  });

  // The snapshot looks weird but checked on VS Code terminal and it looks fine
  // スナップショットは不自然に見えるが、VS Code の端末で正常に見えることを確認した。
  it('wraps columns with punctuation correctly', async () => {
    const headers = ['Punctuation 1', 'Punctuation 2', 'Punctuation 3'];
    const rows = [
      [
        'Start. Stop. Comma, separated. Exclamation! Question? hyphen-ated',
        'Semi; colon: Pipe| Slash/ Backslash\\',
        'At@ Hash# Dollar$ Percent% Caret^ Ampersand& Asterisk*',
      ],
    ];
    const terminalWidth = 60;

    const renderResult = await renderWithProviders(
      <TableRenderer
        headers={headers}
        rows={rows}
        terminalWidth={terminalWidth}
      />,
    );
    const { lastFrame, unmount } = renderResult;
    const output = lastFrame();
    expect(output).toContain('Start. Stop.');
    await expect(renderResult).toMatchSvgSnapshot();
    unmount();
  });

  // 【補足】見出しの **太字** 記号は表示せず、太字の装飾として描画する。
  it('strips bold markers from headers and renders them correctly', async () => {
    const headers = ['**Bold Header**', 'Normal Header', '**Another Bold**'];
    const rows = [['Data 1', 'Data 2', 'Data 3']];
    const terminalWidth = 50;

    const renderResult = await renderWithProviders(
      <TableRenderer
        headers={headers}
        rows={rows}
        terminalWidth={terminalWidth}
      />,
    );
    const { lastFrame, unmount } = renderResult;
    const output = lastFrame();
    // The output should NOT contain the literal '**'
    // 出力には文字列「**」がそのまま残らないこと。
    expect(output).not.toContain('**Bold Header**');
    expect(output).toContain('Bold Header');
    await expect(renderResult).toMatchSvgSnapshot();
    unmount();
  });

  it('handles wrapped bold headers without showing markers', async () => {
    const headers = [
      '**Very Long Bold Header That Will Wrap**',
      'Short',
      '**Another Long Header**',
    ];
    const rows = [['Data 1', 'Data 2', 'Data 3']];
    const terminalWidth = 40;

    const renderResult = await renderWithProviders(
      <TableRenderer
        headers={headers}
        rows={rows}
        terminalWidth={terminalWidth}
      />,
    );
    const { lastFrame, unmount } = renderResult;
    const output = lastFrame();
    // Markers should be gone
    // マーカーが消えていること。
    expect(output).not.toContain('**');
    expect(output).toContain('Very Long');
    await expect(renderResult).toMatchSvgSnapshot();
    unmount();
  });

  // 【補足】非常に長い見出しや段落（\n\n）を含むセルを 8 列・幅 160 で描画しても、内容が欠落しないことを確認する負荷的なケース。
  it('renders a complex table with mixed content lengths correctly', async () => {
    const headers = [
      'Comprehensive Architectural Specification for the Distributed Infrastructure Layer',
      'Implementation Details for the High-Throughput Asynchronous Message Processing Pipeline with Extended Scalability Features and Redundancy Protocols',
      'Longitudinal Performance Analysis Across Multi-Regional Cloud Deployment Clusters',
      'Strategic Security Framework for Mitigating Sophisticated Cross-Site Scripting Vulnerabilities',
      'Key',
      'Status',
      'Version',
      'Owner',
    ];
    const rows = [
      [
        'The primary architecture utilizes a decoupled microservices approach, leveraging container orchestration for scalability and fault tolerance in high-load scenarios.\n\nThis layer provides the fundamental building blocks for service discovery, load balancing, and inter-service communication via highly efficient protocol buffers.\n\nAdvanced tracing and logging integrations allow for real-time monitoring of system health and rapid identification of bottlenecks within the service mesh.',
        'Each message is processed through a series of specialized workers that handle data transformation, validation, and persistent storage using a persistent queue.\n\nThe pipeline features built-in retry mechanisms with exponential backoff to ensure message delivery integrity even during transient network or service failures.\n\nHorizontal autoscaling is triggered automatically based on the depth of the processing queue, ensuring consistent performance during unexpected traffic spikes.',
        'Historical data indicates a significant reduction in tail latency when utilizing edge computing nodes closer to the geographic location of the end-user base.\n\nMonitoring tools have captured a steady increase in throughput efficiency since the introduction of the vectorized query engine in the primary data warehouse.\n\nResource utilization stats demonstrate that the transition to serverless compute for intermittent tasks has resulted in a thirty percent cost optimization.',
        'A multi-layered defense strategy incorporates content security policies, input sanitization libraries, and regular automated penetration testing routines.\n\nDevelopers are required to undergo mandatory security training focusing on the OWASP Top Ten to ensure that security is integrated into the initial design phase.\n\nThe implementation of a robust Identity and Access Management system ensures that the principle of least privilege is strictly enforced across all environments.',
        'INF',
        'Active',
        'v2.4',
        'J. Doe',
      ],
    ];

    const terminalWidth = 160;

    const renderResult = await renderWithProviders(
      <TableRenderer
        headers={headers}
        rows={rows}
        terminalWidth={terminalWidth}
      />,
      { width: terminalWidth },
    );
    const { lastFrame, unmount } = renderResult;
    const output = lastFrame();
    expect(output).toContain('Comprehensive Architectural');
    expect(output).toContain('protocol buffers');
    expect(output).toContain('exponential backoff');
    expect(output).toContain('vectorized query engine');
    expect(output).toContain('OWASP Top Ten');
    expect(output).toContain('INF');
    expect(output).toContain('Active');
    expect(output).toContain('v2.4');
    // "J. Doe" might wrap due to column width constraints
    // 列幅の制限により「J. Doe」が折り返されることがある。
    expect(output).toContain('J.');
    expect(output).toContain('Doe');

    await expect(renderResult).toMatchSvgSnapshot();
    unmount();
  });

  // 【補足】絵文字・中国語・日本語・韓国語などの全角（表示幅 2）文字を含む表で、列幅の計算と罫線の位置がずれないことを確認する。
  it.each([
    {
      name: 'handles non-ASCII characters (emojis and Asian scripts) correctly',
      headers: ['Emoji 😃', 'Asian 汉字', 'Mixed 🚀 Text'],
      rows: [
        ['Start 🌟 End', '你好世界', 'Rocket 🚀 Man'],
        ['Thumbs 👍 Up', 'こんにちは', 'Fire 🔥'],
      ],
      terminalWidth: 60,
      expected: ['Emoji 😃', 'Asian 汉字', '你好世界'],
    },
    {
      name: 'renders a table with only emojis and text correctly',
      headers: ['Happy 😀', 'Rocket 🚀', 'Heart ❤️'],
      rows: [
        ['Smile 😃', 'Fire 🔥', 'Love 💖'],
        ['Cool 😎', 'Star ⭐', 'Blue 💙'],
      ],
      terminalWidth: 60,
      expected: ['Happy 😀', 'Smile 😃', 'Fire 🔥'],
    },
    {
      name: 'renders a table with only Asian characters and text correctly',
      headers: ['Chinese 中文', 'Japanese 日本語', 'Korean 한국어'],
      rows: [
        ['你好', 'こんにちは', '안녕하세요'],
        ['世界', '世界', '세계'],
      ],
      terminalWidth: 60,
      expected: ['Chinese 中文', '你好', 'こんにちは'],
    },
    {
      name: 'renders a table with mixed emojis, Asian characters, and text correctly',
      headers: ['Mixed 😃 中文', 'Complex 🚀 日本語', 'Text 📝 한국어'],
      rows: [
        ['你好 😃', 'こんにちは 🚀', '안녕하세요 📝'],
        ['World 🌍', 'Code 💻', 'Pizza 🍕'],
      ],
      terminalWidth: 80,
      expected: ['Mixed 😃', '中文', '你好 😃', 'こんにちは 🚀'],
    },
  ])('$name', async ({ headers, rows, terminalWidth, expected }) => {
    const renderResult = await renderWithProviders(
      <TableRenderer
        headers={headers}
        rows={rows}
        terminalWidth={terminalWidth}
      />,
      { width: terminalWidth },
    );
    const { lastFrame, unmount } = renderResult;
    const output = lastFrame();
    expected.forEach((text) => {
      expect(output).toContain(text);
    });
    await expect(renderResult).toMatchSvgSnapshot();
    unmount();
  });

  // 【補足】見出しが空、または見出しの数が行の列数より多いなど、不揃いな表でも落ちずに描画できること。
  it.each([
    {
      name: 'renders correctly when headers are empty but rows have data',
      headers: [] as string[],
      rows: [['Data 1', 'Data 2']],
      expected: ['Data 1', 'Data 2'],
    },
    {
      name: 'renders correctly when there are more headers than columns in rows',
      headers: ['Header 1', 'Header 2', 'Header 3'],
      rows: [['Data 1', 'Data 2']],
      expected: ['Header 1', 'Header 2', 'Header 3', 'Data 1', 'Data 2'],
    },
  ])('$name', async ({ headers, rows, expected }) => {
    const terminalWidth = 50;

    const renderResult = await renderWithProviders(
      <TableRenderer
        headers={headers}
        rows={rows}
        terminalWidth={terminalWidth}
      />,
    );
    const { lastFrame, unmount } = renderResult;
    const output = lastFrame();
    expected.forEach((text) => {
      expect(output).toContain(text);
    });
    await expect(renderResult).toMatchSvgSnapshot();
    unmount();
  });

  // 【補足】セル内の Markdown の扱いを検証する一連のケース:
  // - 太字・斜体・取り消し線・下線・リンク・インラインコードを装飾に変換し、記号は表示しない（リンクは「名前 (URL)」形式）。
  // - 列幅は記号を除いた表示上の文字数で計算する（**123456** は 6 文字として扱う）。
  // - 入れ子の装飾も再帰的に処理する。
  // - インラインコード `...` の中は Markdown として解釈しない。
  it.each([
    {
      name: 'renders complex markdown in rows and calculates widths correctly',
      headers: ['Feature', 'Markdown'],
      rows: [
        ['Bold', '**Bold Text**'],
        ['Italic', '_Italic Text_'],
        ['Combined', '***Bold and Italic***'],
        ['Link', '[Google](https://google.com)'],
        ['Code', '`const x = 1`'],
        ['Strikethrough', '~~Strike~~'],
        ['Underline', '<u>Underline</u>'],
      ],
      terminalWidth: 80,
      waitForText: 'Bold Text',
      assertions: (output: string) => {
        expect(output).not.toContain('**Bold Text**');
        expect(output).toContain('Bold Text');
        expect(output).not.toContain('_Italic Text_');
        expect(output).toContain('Italic Text');
        expect(output).toContain('Bold and Italic');
        expect(output).toContain('Google');
        expect(output).toContain('https://google.com');
        expect(output).toContain('(https://google.com)');
        expect(output).toContain('const x = 1');
        expect(output).not.toContain('`const x = 1`');
        expect(output).toContain('Strike');
        expect(output).toContain('Underline');
      },
    },
    {
      name: 'calculates column widths based on rendered text, not raw markdown',
      headers: ['Col 1', 'Col 2', 'Col 3'],
      rows: [
        ['**123456**', 'Normal', 'Short'],
        ['Short', '**123456**', 'Normal'],
        ['Normal', 'Short', '**123456**'],
      ],
      terminalWidth: 40,
      waitForText: '123456',
      assertions: (output: string) => {
        expect(output).toContain('123456');
        const dataLines = output.split('\n').filter((l) => /123456/.test(l));
        expect(dataLines.length).toBe(3);
      },
    },
    {
      name: 'handles nested markdown styles recursively',
      headers: ['Header 1', 'Header 2', 'Header 3'],
      rows: [
        ['**Bold with _Italic_ and ~~Strike~~**', 'Normal', 'Short'],
        ['Short', '**Bold with _Italic_ and ~~Strike~~**', 'Normal'],
        ['Normal', 'Short', '**Bold with _Italic_ and ~~Strike~~**'],
      ],
      terminalWidth: 100,
      waitForText: 'Bold with Italic and Strike',
      assertions: (output: string) => {
        expect(output).not.toContain('**');
        expect(output).not.toContain('_');
        expect(output).not.toContain('~~');
        expect(output).toContain('Bold with Italic and Strike');
      },
    },
    {
      name: 'calculates width correctly for content with URLs and styles',
      headers: ['Col 1', 'Col 2', 'Col 3'],
      rows: [
        ['Visit [Google](https://google.com)', 'Plain Text', 'More Info'],
        ['Info Here', 'Visit [Bing](https://bing.com)', 'Links'],
        ['Check This', 'Search', 'Visit [Yahoo](https://yahoo.com)'],
      ],
      terminalWidth: 120,
      waitForText: 'Visit Google',
      assertions: (output: string) => {
        expect(output).toContain('Visit Google');
        expect(output).toContain('Visit Bing');
        expect(output).toContain('Visit Yahoo');
        expect(output).toContain('https://google.com');
        expect(output).toContain('https://bing.com');
        expect(output).toContain('https://yahoo.com');
        expect(output).toContain('(https://google.com)');
        const dataLine = output
          .split('\n')
          .find((l) => l.includes('Visit Google'));
        expect(dataLine).toContain('Visit Google');
      },
    },
    {
      name: 'does not parse markdown inside code snippets',
      headers: ['Col 1', 'Col 2', 'Col 3'],
      rows: [
        ['`**not bold**`', '`_not italic_`', '`~~not strike~~`'],
        ['`[not link](url)`', '`<u>not underline</u>`', '`https://not.link`'],
        ['Normal Text', 'More Code: `*test*`', '`***nested***`'],
      ],
      terminalWidth: 100,
      waitForText: '**not bold**',
      assertions: (output: string) => {
        expect(output).toContain('**not bold**');
        expect(output).toContain('_not italic_');
        expect(output).toContain('~~not strike~~');
        expect(output).toContain('[not link](url)');
        expect(output).toContain('<u>not underline</u>');
        expect(output).toContain('https://not.link');
        expect(output).toContain('***nested***');
      },
    },
  ])(
    '$name',
    async ({ headers, rows, terminalWidth, waitForText, assertions }) => {
      const renderResult = await renderWithProviders(
        <TableRenderer
          headers={headers}
          rows={rows}
          terminalWidth={terminalWidth}
        />,
        { width: terminalWidth },
      );
      const { lastFrame, unmount } = renderResult;

      const output = lastFrame();
      expect(output).toBeDefined();
      expect(output).toContain(waitForText);
      assertions(output);
      await expect(renderResult).toMatchSvgSnapshot();
      unmount();
    },
  );
});
