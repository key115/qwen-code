import type { ScenarioConfig } from '../scenario-runner.js';

// 【補足】このファイルの役割: インライン数式（$...$）と、エスケープされたドル記号（\$）や
// 金額表記（$5）が混在するときの Markdown 描画を撮影する回帰シナリオ。
// プロンプト（中国語）の意味:「以下の 7 行のテスト文だけを出力し、説明・番号・コードブロックは使わず、
// 文字を一切変えないこと。特にドル記号とバックスラッシュはすべてそのまま残すこと」。
// String.raw を使っているので、テンプレート内の \$ はエスケープ解釈されずに文字どおり送られる。
// 2 番目のステップは type の無い単独撮影で、sleep 20 秒で応答の完了を待ってから撮る。
const prompt = String.raw`请只输出以下 7 行测试文本，不要解释，不要编号，不要使用代码块，也不要改变任何字符。尤其要原样保留所有美元符号和反斜杠：
$x^2$ is valid math
it costs $5 and $10
$5-$10
literal \$x$
formula $x + \$5$
literal then math: \$$x^2$
math then literal: $x^2\$$`;

export default {
  name: 'inline-math-escaped-dollar',
  spawn: ['node', 'dist/cli.js', '--yolo', '--model', 'qwen3.7-max-2026-06-08'],
  terminal: {
    title: 'qwen-code inline math',
    cwd: '../../..',
    cols: 120,
    rows: 32,
  },
  flow: [
    {
      type: prompt,
      capture: 'inline-math-escaped-dollar.png',
    },
    {
      sleep: 20000,
      capture: 'inline-math-escaped-dollar-settled.png',
    },
  ],
  gif: false,
} satisfies ScenarioConfig;
