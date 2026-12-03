import type { ScenarioConfig } from '../scenario-runner.js';

// 【補足】このファイルの役割: /hooks コマンド（フック設定の一覧・管理 UI）の表示を撮影するシナリオ。
// "hi" を送ってから /hooks を実行する。実行方法は about.ts と同じ（run.ts にこのファイルを渡す）。
export default {
  name: '/hooks command',
  spawn: ['node', 'dist/cli.js', '--yolo'],
  terminal: { title: 'qwen-code', cwd: '../../..' },
  flow: [{ type: 'hi' }, { type: '/hooks' }],
} satisfies ScenarioConfig;
