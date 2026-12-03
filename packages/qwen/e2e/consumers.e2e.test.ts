/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect } from 'vitest';
import { reply } from './helpers/fake-model.js';
import { pending } from './helpers/pending.js';
import { FAKE_MODEL, frames, runQwen } from './helpers/run-qwen.js';

// 【補足】このファイルの役割: 既存の利用者（GitHub Action の qwen-code-action や、トリアージ・PR レビュー用の
// ワークフロー）が実際に使っている CLI 呼び出しをそのまま再現し、各利用者が出力を読む方法
// （例: JSON 配列の最後の要素の result）で期待値を検証する互換テスト。
// 【補足】E2E テストの共通事項（e2e/README.md 参照）:
// - runQwen()（helpers/run-qwen.ts）がビルド済み CLI（dist/main.js）を一時 HOME・偽モデル・
//   ブラックホールプロキシ付きの隔離環境で起動し、終了コード・stdout・stderr・モデルへのリクエストを返す。
// - model: [...] は偽モデル（helpers/fake-model.ts）の台本。reply('hi') なら 'hi' とだけ答える。
// - pending(名前, 今日の失敗パターン, 契約) は「未実装の互換項目」。契約が今日と同じ失敗をする間だけ通り、
//   実装されて契約が成立したら赤になる（そのとき it に書き換える）。第 2 引数の正規表現は現在の失敗理由。
// - 名前先頭の [H-...] は互換性台帳（ledger）の項目 ID。

// Each consumer's exact invocation, asserted the way that consumer reads
// the output.
// 各利用者の呼び出し方をそのまま再現し、その利用者が出力を読むのと同じやり方で検証する。
describe('consumers', () => {
  // 【補足】qwen-code-action: --output-format json の出力（メッセージの JSON 配列）の最後の要素の
  // result を読む（jq の .[-1].result 相当）。現状は --channel オプションが未対応で失敗する。
  pending(
    '[H-USE-action-qwen-ci-flaky-rerun][H-USE-action-qwen-issue-followup-bot] qwen-code-action: .[-1].result of the json output',
    [/unknown option '--channel'/],
    async () => {
      const r = await runQwen({
        args: [
          '--yolo',
          '--prompt',
          'say hi',
          '--channel=CI',
          '--output-format',
          'json',
        ],
        auth: 'openai-env',
        model: [reply('hi')],
      });
      expect(r.exitCode, 'exit code').toBe(0);
      const messages = JSON.parse(r.stdout) as Array<Record<string, unknown>>;
      expect(Array.isArray(messages), 'json output is an array').toBe(true);
      expect(messages.at(-1)?.['result']).toBe('hi');
    },
  );

  // 【補足】qwen-triage ワークフロー: stream-json（1 行 1 JSON）出力のうち type: 'result' の最後のフレームの
  // result を読む。現状は --auth-type が未対応で失敗する。
  pending(
    '[H-USE-workflow-qwen-triage] qwen-triage: .result of the last result frame',
    [/unknown option '--auth-type'/],
    async () => {
      const r = await runQwen({
        args: [
          '--auth-type',
          'openai',
          '--approval-mode',
          'yolo',
          '--model',
          FAKE_MODEL,
          '--prompt',
          'triage this',
          '--output-format',
          'stream-json',
        ],
        auth: 'openai-env',
        model: [reply('triaged')],
      });
      expect(r.exitCode, 'exit code').toBe(0);
      const results = frames(r.stdout).filter((f) => f['type'] === 'result');
      expect(results.at(-1)?.['result']).toBe('triaged');
    },
  );

  // 【補足】qwen-code-pr-review ワークフロー: 最後の result フレームの subtype（'success'）と is_error（false）で
  // 成否を判定する。--append-system-prompt も併用する呼び出し。現状は --auth-type が未対応で失敗する。
  pending(
    '[H-USE-workflow-qwen-code-pr-review] qwen-code-pr-review: subtype and is_error of the last result frame',
    [/unknown option '--auth-type'/],
    async () => {
      const r = await runQwen({
        args: [
          '--auth-type',
          'openai',
          '--approval-mode',
          'yolo',
          '--model',
          FAKE_MODEL,
          '--append-system-prompt',
          'Store temporary files under TMPDIR.',
          '--prompt',
          'review this',
          '--output-format',
          'stream-json',
        ],
        auth: 'openai-env',
        model: [reply('reviewed')],
      });
      expect(r.exitCode, 'exit code').toBe(0);
      const results = frames(r.stdout).filter((f) => f['type'] === 'result');
      expect(results.at(-1)).toMatchObject({
        subtype: 'success',
        is_error: false,
      });
    },
  );
});
