import type { ScenarioConfig } from '../scenario-runner.js';

// 【補足】このファイルの役割: /qc:code-review コマンド（PR 番号 2117 を指定）の実行過程を
// 800ms 間隔でストリーミング撮影するシナリオ。出力が 3 回連続で変化しなければ撮影は早期終了する
// （scenario-runner.ts の runScenario 参照）。
export default {
  name: '/qc:code-review',
  spawn: ['node', 'dist/cli.js', '--yolo'],
  terminal: { title: 'qwen-code', cwd: '../../..' },
  flow: [
    {
      type: '/qc:code-review 2117',
      streaming: {
        delayMs: 10000, // Wait for initial model thinking/approval （モデルの最初の思考/承認を待つ）
        intervalMs: 800, // Capture every 800ms （800ms ごとに撮影）
        count: 30, // Max 30 captures （最大 30 枚まで撮る）
      },
    },
  ],
} satisfies ScenarioConfig;
