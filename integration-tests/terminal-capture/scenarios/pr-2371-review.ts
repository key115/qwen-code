import type { ScenarioConfig } from '../scenario-runner.js';

// 【補足】このファイルの役割: /review コマンドで PR #2371 をレビューさせ、その進行を
// 10 秒ごとにストリーミング撮影し、最後に GIF にまとめるシナリオ（デモ・記録用）。
export default {
  name: 'pr-2371-review',
  spawn: ['node', 'dist/cli.js', '--yolo'],
  terminal: { title: 'qwen-code', cwd: '../../..' },
  // `gif` is a scenario-level switch (see ScenarioConfig). It used to sit
  // inside `streaming` below, where the runner never read it.
  // 日本語: `gif` はシナリオ単位のスイッチ（ScenarioConfig 参照）。以前は下の `streaming` の中にあり、
  // Runner が読まないため効いていなかった。
  gif: true,
  flow: [
    {
      type: '/review https://github.com/QwenLM/qwen-code/pull/2371',
      streaming: {
        delayMs: 5000,
        intervalMs: 10000, // Every 10s （10 秒ごと）
        count: 60, // 10 minutes total (60 * 10s) （合計 10 分になる: 60 × 10 秒）
      },
    },
  ],
} satisfies ScenarioConfig;
