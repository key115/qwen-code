/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { reply } from './helpers/fake-model.js';
import { pending } from './helpers/pending.js';
import { SHELL_SCRIPT, runQwen, type Observation } from './helpers/run-qwen.js';

// 【補足】このファイルの役割: 新しい CLI（packages/qwen）で廃止した使い方（旧 SDK の起動方法、
// stream-json 入力の control_request、削除したフラグ、0.28 のツール名）が、黙って無視されずに
// 起動時エラーで「はっきり失敗する」ことを確認する E2E テスト。黙って無視すると、利用者は
// 設定が効いていると思い込んだまま危険な状態（例: 拒否リストが効かない）で動かしてしまう。
// 【補足】pending(名前, 今日の失敗パターン, 契約) は helpers/pending.ts の「未実装の互換項目」用ヘルパー。
// 契約が今日と同じ理由で失敗している間だけ通り、実装されたら赤になる（そのとき it に書き換える）。

// Usages this version drops must fail loudly: non-zero exit, a stderr
// message naming the usage, and no model request.
// このバージョンで廃止した使い方は、はっきり失敗しなければならない: 0 以外の終了コード、
// その使い方を名指しする stderr メッセージ、そしてモデルへのリクエストが 0 件であること。
function expectRejected(r: Observation, stderrPattern: RegExp): void {
  expect(r.timedOut, 'timed out').toBe(false);
  expect(r.exitCode, 'exit code').not.toBe(0);
  expect(r.stderr, 'stderr').toMatch(stderrPattern);
  expect(r.model.requests, 'model requests').toHaveLength(0);
}

// 【補足】旧 SDK が stream-json 入力で最初に送る行の再現: control_request（initialize）の後に
// ユーザーメッセージが続く 2 行の NDJSON。
const initialize = `${JSON.stringify({
  type: 'control_request',
  request_id: '1',
  request: { subtype: 'initialize' },
})}\n${JSON.stringify({
  type: 'user',
  message: { role: 'user', content: 'say hi' },
})}\n`;

describe('0.x SDKs', () => {
  // 【補足】旧 SDK の起動方法（--channel=SDK ＋ stream-json 入出力 ＋ initialize）は、SDK を名指しし、
  // 0.28 を使い続けるという回避策を示すエラーで拒否されること。現状は --channel が未知オプションで失敗する。
  pending(
    '[H-CTL-initialize][H-ARG-channel] the old SDK launch signature names the SDK and the 0.28 fallback',
    [/to match \/SDK\//, /unknown option '--channel'/],
    async () => {
      const r = await runQwen({
        args: [
          '--input-format',
          'stream-json',
          '--output-format',
          'stream-json',
          '--channel=SDK',
        ],
        stdin: initialize,
        model: [reply('hi')],
      });
      expectRejected(r, /SDK/);
      expect(r.stderr).toMatch(/0\.28/);
    },
  );

  // 【補足】stream-json 入力に control_request 行があればエラーにすること。現状は無視されて
  // 正常終了（終了コード 0、init フレームを出力）してしまう。
  pending(
    '[H-IN-sj-control] a control_request line in stream-json input is an error',
    [/exit code: expected \+0 not to be \+0/, /"subtype":"init"/],
    async () => {
      const r = await runQwen({
        args: [
          '--input-format',
          'stream-json',
          '--output-format',
          'stream-json',
        ],
        stdin: initialize,
        model: [reply('hi')],
      });
      expectRejected(r, /control_request/);
    },
  );
});

describe('removed flags', () => {
  // 【補足】廃止した短縮フラグ -s が、プロンプトの一部として扱われず拒否されること。現状は
  // 正常終了して 'hi' が出力されてしまう。
  pending(
    '[H-ARG-sandbox] -s is rejected instead of joining the prompt',
    [/exit code: expected \+0 not to be \+0/, /^hi$/m],
    async () => {
      const r = await runQwen({
        args: ['-s', '-p', 'say hi'],
        model: [reply('hi')],
      });
      expectRejected(r, /-s\b/);
    },
  );

  // 【補足】廃止した長形式フラグ（--sandbox、--max-tool-calls など）はすでに拒否されることの確認。
  // %j はパラメータを JSON 表記でテスト名に埋め込む書式。
  it.each([
    ['H-ARG-sandbox', ['--sandbox']],
    ['H-ARG-max-tool-calls', ['--max-tool-calls', '5']],
    ['H-ARG-json-schema', ['--json-schema', '{}']],
    ['H-ARG-input-file', ['--input-file', 'prompt.txt']],
    ['H-ARG-safe-mode', ['--safe-mode']],
    ['H-ARG-insecure', ['--insecure']],
  ])('[%s] %j is rejected', async (_id, flag) => {
    const r = await runQwen({
      args: [...flag, '-p', 'say hi'],
      model: [reply('hi')],
    });
    expectRejected(r, new RegExp(flag[0]!));
  });
});

// 0.28 tool names are not supported. Silently matching nothing would loosen
// deny lists and hooks, so naming one must be a startup error that points
// at the new name.
// 0.28 のツール名には対応しない。何にも一致しないまま黙って通すと、拒否リストやフックが緩む
// （例: deny に run_shell_command と書いてもシェルが止まらない）ので、指定したら起動時エラーにして
// 新しい名前（Bash など）を案内しなければならない。
// 【補足】各ケースの /run_shell_command[\s\S]*Bash/ は「旧名の後に新名 Bash が案内されている」ことの確認。
describe('0.28 tool names', () => {
  pending(
    '[H-ARG-exclude-tools][H-PERM-tool-filters] --exclude-tools run_shell_command is rejected',
    [/unknown option '--exclude-tools'/],
    async () => {
      const r = await runQwen({
        args: ['--exclude-tools', 'run_shell_command', '-p', 'say hi'],
        model: [reply('hi')],
      });
      expectRejected(r, /run_shell_command[\s\S]*Bash/);
    },
  );

  pending(
    '[H-ARG-allowed-tools][H-PERM-tool-filters] --allowed-tools run_shell_command is rejected',
    [/exit code: expected \+0 not to be \+0/, /^done$/m],
    async () => {
      const r = await runQwen({
        args: ['--allowed-tools', 'run_shell_command', '-p', 'go'],
        model: SHELL_SCRIPT,
      });
      expectRejected(r, /run_shell_command[\s\S]*Bash/);
    },
  );

  pending(
    '[H-PERM-settings-rules] a permissions.deny rule naming run_shell_command is rejected',
    [/exit code: expected \+0 not to be \+0/, /^done$/m],
    async () => {
      const r = await runQwen({
        args: ['--yolo', '-p', 'go'],
        settings: { permissions: { deny: ['run_shell_command'] } },
        model: SHELL_SCRIPT,
      });
      expectRejected(r, /run_shell_command[\s\S]*Bash/);
    },
  );

  pending(
    '[H-HOOK-PreToolUse] a PreToolUse matcher naming run_shell_command is rejected',
    [/exit code: expected \+0 not to be \+0/, /^done$/m],
    async () => {
      const r = await runQwen({
        args: ['--yolo', '-p', 'go'],
        settings: {
          hooks: {
            PreToolUse: [
              {
                matcher: 'run_shell_command',
                hooks: [{ type: 'command', command: 'exit 2' }],
              },
            ],
          },
        },
        model: SHELL_SCRIPT,
      });
      expectRejected(r, /run_shell_command[\s\S]*Bash/);
    },
  );
});
