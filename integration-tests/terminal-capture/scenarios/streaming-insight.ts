import type { ScenarioConfig } from '../scenario-runner.js';

// 【補足】このファイルの役割: /insight の分析過程をストリーミング撮影するデモ用シナリオ。
// run.ts にこのファイルを渡して実行する（scenario-runner.ts の ScenarioConfig 形式）。
/**
 * Demonstrates streaming capture with the /insight command.
 * The insight command analyzes the codebase and streams results,
 * making it ideal for demonstrating streaming capture.
 *
 * 日本語
 * /insight コマンドでストリーミング撮影を実演する。
 * insight コマンドはコードベースを分析して結果をストリーミング表示するので、
 * ストリーミング撮影のデモにちょうどよい。
 */
export default {
  name: 'streaming-insight',
  spawn: ['node', 'dist/cli.js', '--yolo'],
  terminal: { title: 'qwen-code', cwd: '../../..' },
  flow: [
    {
      type: '/insight',
      // /insight takes time to analyze the codebase and streams results
      // Capture frames during the analysis to show real-time progress
      // 日本語: /insight はコードベースの分析に時間がかかり、結果をストリーミングで出す。
      // 分析中にフレームを撮って、リアルタイムの進捗を見せる。
      streaming: {
        intervalMs: 5000, // Capture every 5 seconds （5 秒ごとに撮影）
        count: 50, // Up to 250 seconds of capture （最大 250 秒間の撮影になる）
      },
    },
  ],
} satisfies ScenarioConfig;
