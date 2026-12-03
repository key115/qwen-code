import type { ScenarioConfig } from '../scenario-runner.js';

// 【補足】このファイルの役割: 長時間の /qc:bugfix ワークフローを定期撮影し、GIF で記録するデモ用シナリオ。
// run.ts にこのファイルを渡して実行する（scenario-runner.ts の ScenarioConfig 形式）。
/**
 * Streaming capture for /qc:bugfix command on GitHub issue #2833.
 * This scenario runs a long-running bugfix workflow with screenshots every 30 seconds
 * to capture the full evolution of the debugging process.
 *
 * 日本語
 * GitHub issue #2833 に対する /qc:bugfix コマンドのストリーミング撮影。
 * 長時間かかるバグ修正ワークフローを実行し、30 秒ごとにスクリーンショットを撮って
 * デバッグ過程の移り変わりを丸ごと記録する。
 */
export default {
  name: 'streaming-bugfix-2833',
  spawn: ['node', 'dist/cli.js', '--yolo'],
  terminal: { title: 'qwen-code', cwd: '../../..' },
  // Generate an animated GIF. This is a scenario-level switch (see
  // ScenarioConfig); it used to sit inside `streaming` below, where the runner
  // never read it.
  // 日本語: アニメーション GIF を生成する。これはシナリオ単位のスイッチ（ScenarioConfig 参照）。
  // 以前は下の `streaming` の中に置かれていたが、そこは Runner が読まないため効いていなかった。
  gif: true,
  flow: [
    {
      type: '/qc:bugfix https://github.com/QwenLM/qwen-code/issues/2833',
      // Bugfix workflow is long-running (20+ minutes), capture throughout （バグ修正ワークフローは 20 分以上かかるので、全体を通して撮影する）
      streaming: {
        delayMs: 10000, // Wait 10s for initial prompt processing （最初のプロンプト処理を 10 秒待つ）
        intervalMs: 30000, // Capture every 30 seconds （30 秒ごとに撮影）
        count: 50, // Up to 25 minutes of capture (50 * 30s) （最大 25 分間の撮影: 50 × 30 秒）
      },
    },
  ],
} satisfies ScenarioConfig;
