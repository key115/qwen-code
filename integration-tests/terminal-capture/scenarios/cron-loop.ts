import type { ScenarioConfig } from '../scenario-runner.js';

// 【補足】このファイルの役割: /loop（定期実行）の作成・一覧・全削除の画面を撮影するシナリオ。
// run.ts にこのファイルを渡して実行する（scenario-runner.ts の ScenarioConfig 形式）。
/**
 * Demonstrates the /loop skill and cron scheduling tools.
 * Creates a recurring job, lists it, then clears all jobs.
 *
 * 日本語
 * /loop スキルと cron スケジューリングツールのデモ。
 * 定期実行ジョブを作成し、一覧表示し、最後に全ジョブを削除する。
 * 【補足】"/loop 1m say hi to me" は「1 分ごとに "say hi to me" を実行する」ジョブの登録。
 */
export default {
  name: 'cron-loop',
  spawn: ['node', 'dist/cli.js', '--yolo'],
  terminal: { title: 'qwen-code', cwd: '../../..' },
  flow: [
    { type: 'hi' },
    { type: '/loop 1m say hi to me' },
    { type: '/loop list' },
    { type: '/loop clear' },
  ],
} satisfies ScenarioConfig;
