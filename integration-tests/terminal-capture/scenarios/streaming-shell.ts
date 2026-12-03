import type { ScenarioConfig } from '../scenario-runner.js';

// 【補足】このファイルの役割: シェルコマンドの進捗バー出力をストリーミング撮影し、PTY 表示を確認するシナリオ。
// run.ts にこのファイルを渡して実行する（scenario-runner.ts の ScenarioConfig 形式）。
/**
 * Demonstrates streaming shell execution output with PTY enabled by default.
 * Tests the render throttle behavior and progress bar handling.
 * Captures multiple screenshots during execution to show real-time output.
 *
 * 日本語
 * PTY（擬似端末）が既定で有効な状態での、シェル実行出力のストリーミング表示を実演する。
 * 描画の間引き（render throttle）の挙動と、プログレスバーの扱いを確認する。
 * 実行中に複数枚のスクリーンショットを撮って、リアルタイムの出力を見せる。
 * 【補足】progress.sh は同じディレクトリにあるシェルスクリプトで、\r による同一行の上書きで進捗バーを描く。
 */
export default {
  name: 'streaming-shell',
  spawn: ['node', 'dist/cli.js', '--yolo'],
  terminal: { title: 'qwen-code', cwd: '../../..' },
  flow: [
    {
      type: 'Run this command: bash integration-tests/terminal-capture/scenarios/progress.sh',
      // Capture 20 screenshots at 500ms intervals during execution
      // The progress.sh script takes ~10 seconds (20 iterations * 0.5s each)
      // 日本語: 実行中に 500ms 間隔で 20 枚撮影する。
      // progress.sh は約 10 秒かかる（0.5 秒 × 20 回の繰り返し）。
      streaming: {
        delayMs: 7000,
        intervalMs: 500,
        count: 20,
      },
    },
  ],
} satisfies ScenarioConfig;
