import type { ScenarioConfig } from '../scenario-runner.js';

// 【補足】このファイルの役割: スキルレビューダイアログの表示を、実 CLI ではなく
// skill-review-harness/text-capture.tsx（ダイアログ部品だけを描画するテスト用ハーネス）で撮影する。
// - base: 4 シナリオ共通の端末設定（`satisfies Pick<ScenarioConfig, ...>` で一部の型だけ検査）
// - spawn の最後の引数（before / after-preview / after-second / after-turn-off）でハーネスの表示状態を切り替える
// - flow は入力なしの単独撮影のみ。sleep 7 秒で描画完了を待ってから撮影する
// オブジェクトのスプレッド `...base` は Java には無い構文で、base のプロパティを展開してコピーする。
const base = {
  terminal: {
    cols: 112,
    rows: 40,
    theme: 'github-dark',
    title: 'qwen-code skill review',
    cwd: '../../..',
  },
  gif: false,
} satisfies Pick<ScenarioConfig, 'terminal' | 'gif'>;

const harness = [
  'npx',
  'tsx',
  'integration-tests/terminal-capture/skill-review-harness/text-capture.tsx',
];

export default [
  {
    ...base,
    name: 'skill-review-before-global-qwen',
    spawn: [...harness, 'before'],
    flow: [
      {
        sleep: 7000,
        capture: 'before-global-qwen.png',
        captureFull: 'before-global-qwen-full.png',
      },
    ],
  },
  {
    ...base,
    name: 'skill-review-after-preview',
    spawn: [...harness, 'after-preview'],
    flow: [
      {
        sleep: 7000,
        capture: 'after-preview.png',
        captureFull: 'after-preview-full.png',
      },
    ],
  },
  {
    ...base,
    name: 'skill-review-after-second',
    spawn: [...harness, 'after-second'],
    flow: [
      {
        sleep: 7000,
        capture: 'after-second.png',
        captureFull: 'after-second-full.png',
      },
    ],
  },
  {
    ...base,
    name: 'skill-review-after-turn-off',
    spawn: [...harness, 'after-turn-off'],
    flow: [
      {
        sleep: 7000,
        capture: 'after-turn-off.png',
        captureFull: 'after-turn-off-full.png',
      },
    ],
  },
] satisfies ScenarioConfig[];
