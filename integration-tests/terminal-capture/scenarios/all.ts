import type { ScenarioConfig } from '../scenario-runner.js';

// 【補足】このファイルの役割: 代表的なスラッシュコマンド（/about, /context, /export, /auth）の
// 撮影シナリオを配列でまとめたもの。scenario-runner.ts の loadScenarios() は配列のデフォルト
// エクスポートにも対応しており、run.ts にこのファイルを渡すと 4 シナリオが順に実行される。
// 各 flow の { type } は入力と Enter、{ key } は特殊キー送信（type の直後に key があると Enter は自動送信されない）。
export default [
  {
    name: '/about',
    spawn: ['node', 'dist/cli.js', '--yolo'],
    terminal: { title: 'qwen-code', cwd: '../../..' },
    flow: [
      { type: 'Hi, can you help me understand this codebase?' },
      { type: '/about' },
    ],
  },
  {
    name: '/context',
    spawn: ['node', 'dist/cli.js', '--yolo'],
    terminal: { title: 'qwen-code', cwd: '../../..' },
    flow: [
      { type: 'How do you understand this project?' },
      { type: '/context' },
    ],
  },

  {
    name: '/export (tab select)',
    spawn: ['node', 'dist/cli.js', '--yolo'],
    terminal: { title: 'qwen-code', cwd: '../../..' },
    flow: [
      { type: 'Please give me a brief introduction about yourself.' },
      { type: '/export' },
      { key: 'Tab' }, // Tab to open format selection （Tab で形式の選択を開く）
      { key: 'ArrowDown' }, // Down arrow to switch options （下矢印で選択肢を切り替える）
      { key: 'Enter' }, // Confirm selection （選択を確定）
    ],
  },
  {
    name: '/auth',
    spawn: ['node', 'dist/cli.js', '--yolo'],
    terminal: { title: 'qwen-code', cwd: '../../..' },
    flow: [
      { type: '/auth' },
      { key: 'ArrowDown' }, // Select API Key （API Key を選択）
      { key: 'Enter' }, // Confirm （確定）
      // 【補足】ダミーの API キー。撮影用なので実際の認証は成功しなくてよい。
      { type: 'sk-test-key-123' },
    ],
  },
] satisfies ScenarioConfig[];
