import type { ScenarioConfig } from '../scenario-runner.js';

// 【補足】このファイルの役割: Markdown 描画（mermaid 図、表、インライン/ディスプレイ数式、
// タスクリスト、エスケープされた $）の確認用サンプルを LLM に出力させて撮影するシナリオ。
// 流れ: 1) プロンプト送信しストリーミング撮影 → 2) key '\x1bm'（Alt+M = Meta+M）で
//   描画モード切替（packages/cli/src/config/keyBindings.ts の TOGGLE_RENDER_MODE）→ 生の Markdown 表示を撮影
//   → 3) /copy mermaid 1 と /copy latex 1 で図・数式のソースをコピーするコマンドを確認。
// テンプレートリテラル内の \\\\ は、送信時に \\ になる（LaTeX のバックスラッシュをプロンプトに含めるため）。
const markdownPrompt = `Output a compact Markdown rendering verification sample with exactly:

1. A mermaid flowchart fenced code block with a branch and a loop.
2. A mermaid sequenceDiagram fenced code block.
3. A markdown table with two rows.
4. Inline math $x$ and $y = \\\\frac{-b \\\\pm \\\\sqrt{b^2 - 4ac}}{2a}$.
5. One display math block using $$ fences.
6. One checked and one unchecked task list item.
7. Literal inline code \`$zz$\`, escaped prose \\\\$xy$, formula $x + \\\\$5$, and the boundaries \\\\$$x^2$ and $x^2\\\\$$.

Do not explain the sample.`;

export default {
  name: 'markdown-rendering',
  spawn: ['node', 'dist/cli.js', '--yolo'],
  terminal: {
    title: 'qwen-code markdown rendering',
    cwd: '../../..',
    cols: 140,
    rows: 42,
  },
  flow: [
    {
      type: markdownPrompt,
      streaming: {
        delayMs: 3000,
        intervalMs: 1000,
        count: 15,
      },
      capture: 'markdown-rendered.png',
      captureFull: 'markdown-rendered-full.png',
    },
    {
      key: '\x1bm',
      capture: 'markdown-raw-toggle.png',
      captureFull: 'markdown-raw-toggle-full.png',
    },
    {
      type: '/copy mermaid 1',
      capture: 'copy-mermaid-source.png',
    },
    {
      type: '/copy latex 1',
      capture: 'copy-latex-source.png',
    },
  ],
} satisfies ScenarioConfig;
