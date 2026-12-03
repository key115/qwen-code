/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { reply } from './helpers/fake-model.js';
import { pending } from './helpers/pending.js';
import { runQwen } from './helpers/run-qwen.js';

// 【補足】このファイルの役割: ヘッドレス実行（-p）の出力形式のうち、既定の text と --output-format json が
// 旧 CLI（0.28）と同じ形で出るかを確認する E2E 互換テスト。runQwen()（helpers/run-qwen.ts）が
// 隔離環境で CLI を起動し、偽モデルは reply('hi') の台本どおり 'hi' と答える。
// 【補足】pending(名前, 今日の失敗パターン, 契約) は helpers/pending.ts の「未実装の互換項目」用ヘルパー。
// 契約が今日と同じ理由で失敗している間だけ通り、実装されたら赤になる（そのとき it に書き換える）。
describe('text and json output', () => {
  // 【補足】text 出力は応答本文だけで、余計なログやメタ情報が stdout/stderr に出ないこと。
  it('[H-OUT-text] text output is only the reply', async () => {
    const r = await runQwen({ args: ['-p', 'say hi'], model: [reply('hi')] });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe('hi\n');
    expect(r.stderr).toBe('');
  });

  // 【補足】json 出力は「メッセージの JSON 配列」で、最後の要素の result が応答本文であること
  // （利用者は jq '.[-1].result' で読む）。現状は配列ではなく 1 つの result オブジェクトが出るため失敗する。
  // 長形式と短縮形 -o の両方で確認する。
  for (const flag of ['--output-format', '-o']) {
    pending(
      `[H-OUT-json] ${flag} json prints the message array, .[-1].result is the reply`,
      [/json output is an array: expected false/, /"type":"result"/],
      async () => {
        const r = await runQwen({
          args: ['-p', 'say hi', flag, 'json'],
          model: [reply('hi')],
        });
        expect(r.exitCode, 'exit code').toBe(0);
        const messages = JSON.parse(r.stdout) as Array<Record<string, unknown>>;
        expect(Array.isArray(messages), 'json output is an array').toBe(true);
        expect(messages.at(-1)?.['result']).toBe('hi');
      },
    );
  }
});
