import type { ScenarioConfig } from '../scenario-runner.js';

// 【補足】このファイルの役割: /about コマンドの表示を撮影するシナリオ。
// CLI を --yolo（ツール実行の確認を省略）で起動し、"hi" を送ってから /about を実行する。
// cwd: '../../..' はシナリオファイルのディレクトリから見たリポジトリルート（dist/cli.js がある場所）。
// run.ts から `npx tsx integration-tests/terminal-capture/run.ts .../scenarios/about.ts` で実行する。
export default {
  name: '/about command',
  spawn: ['node', 'dist/cli.js', '--yolo'],
  terminal: { title: 'qwen-code', cwd: '../../..' },
  flow: [{ type: 'hi' }, { type: '/about' }],
} satisfies ScenarioConfig;
