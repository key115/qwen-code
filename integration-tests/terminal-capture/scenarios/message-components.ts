import type { ScenarioConfig } from '../scenario-runner.js';

// 【補足】このファイルの役割: メッセージ種別ごとの接頭辞アイコン表示を目視確認するためのシナリオ。
// run.ts にこのファイルを渡して実行する（scenario-runner.ts の ScenarioConfig 形式）。
/**
 * Tests the message component refactoring for PR #2120.
 * Captures info, warning, and error messages to verify proper icon/prefix display.
 *
 * This scenario tests:
 * - Info message prefix (● filled circle)
 * - Error message prefix (✕)
 * - User message prefix (>)
 * - Assistant message prefix (◆)
 *
 * 日本語
 * PR #2120 のメッセージコンポーネントのリファクタリングを確認する。
 * 情報・警告・エラーの各メッセージを撮影し、アイコン/接頭辞が正しく表示されるかを見る。
 *
 * このシナリオで確認するもの:
 * - 情報メッセージの接頭辞（● 塗りつぶしの丸）
 * - エラーメッセージの接頭辞（✕）
 * - ユーザーメッセージの接頭辞（>）
 * - アシスタントメッセージの接頭辞（◆）
 */
export default {
  name: 'message-components',
  spawn: ['node', 'dist/cli.js', '--yolo'],
  terminal: { title: 'qwen-code', cwd: '../../..' },
  flow: [
    // Test info message via /skills command (instant, no streaming) （/skills コマンドで情報メッセージを確認する（即時表示、ストリーミングなし））
    { type: '/skills' },
    // Test error message via unknown skill (instant, no streaming) （存在しないスキル名でエラーメッセージを確認する（即時表示、ストリーミングなし））
    { type: '/skills nonexistent-skill-xyz' },
    // Test user and assistant messages (streams from LLM) （ユーザー/アシスタントのメッセージを確認する（LLM からストリーミングされる））
    {
      type: 'Say "Hello, this is a test of message prefixes!" and nothing else.',
      streaming: {
        delayMs: 3000,
        intervalMs: 1000,
        count: 10,
      },
    },
  ],
} satisfies ScenarioConfig;
