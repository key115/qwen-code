/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect } from 'vitest';
import { reply, type Step } from './helpers/fake-model.js';
import { pending } from './helpers/pending.js';
import { SHELL_SCRIPT, runQwen, type Observation } from './helpers/run-qwen.js';

// 【補足】このファイルの役割: モデル側の障害（ストリーム内エラー・HTTP 500・切断）、ターン上限、
// 入力なし、プロバイダー未設定といった失敗時に、CLI が「0 以外の終了コードで終わり、エラーを stderr に
// 出し、stdout には何も出さない」ことを確認する互換テスト。スクリプトから CLI を使う利用者は
// 終了コードと stdout だけで成否を判断するため、この契約が崩れると失敗に気付けなくなる。
// 【補足】E2E テストの共通事項（e2e/README.md 参照）:
// - runQwen()（helpers/run-qwen.ts）がビルド済み CLI（dist/main.js）を一時 HOME・偽モデル・
//   ブラックホールプロキシ付きの隔離環境で起動し、終了コード・stdout・stderr・モデルへのリクエストを返す。
// - model: [...] は偽モデル（helpers/fake-model.ts）の台本。reply('hi') なら 'hi' とだけ答える。
// - pending(名前, 今日の失敗パターン, 契約) は「未実装の互換項目」。契約が今日と同じ失敗をする間だけ通り、
//   実装されて契約が成立したら赤になる（そのとき it に書き換える）。第 2 引数の正規表現は現在の失敗理由。
// - 名前先頭の [H-...] は互換性台帳（ledger）の項目 ID。

// The contract is only "non-zero exit, error on stderr, nothing on stdout";
// the specific 0.28 exit codes (52, 53, ...) are accepted differences.
// 契約は「0 以外で終了、エラーは stderr、stdout は空」だけである。
// 0.28 固有の終了コード（52, 53, ...）と違う値になるのは許容される差分とする。
function expectFailure(r: Observation, stderrPattern: RegExp): void {
  expect(r.timedOut, 'timed out').toBe(false);
  expect(r.exitCode, 'exit code').not.toBe(0);
  expect(r.stderr, 'stderr').toMatch(stderrPattern);
  expect(r.stdout, 'stdout').toBe('');
}

// Enough steps for the CLI's retries.
// CLI のリトライ分を賄えるだけのステップ数（同じステップを 10 回分並べた台本を作る）。
const repeat = (step: Step): Step[] => Array.from({ length: 10 }, () => step);

describe('errors exit non-zero and go to stderr', () => {
  // 【補足】ゲートウェイがストリームの中でエラーを返す（finish_reason: error_finish）場合。
  // 現状は終了コードが 0 になってしまう。
  pending(
    '[H-EXIT-1] the gateway reports an error inside the stream',
    [/exit code: expected \+0 not to be \+0/, /upstream boom/],
    async () => {
      const r = await runQwen({
        args: ['-p', 'say hi'],
        model: [{ kind: 'stream-error', message: 'upstream boom' }],
      });
      expectFailure(r, /upstream boom/);
    },
  );

  // 【補足】HTTP 500 が返り続ける場合。現状は stderr にエラーが出ない。
  pending(
    '[H-EXIT-1] the gateway answers HTTP 500',
    [/stderr: expected '' to match/, /HTTP 500/],
    async () => {
      const r = await runQwen({
        args: ['-p', 'say hi'],
        model: repeat({ kind: 'http-error', status: 500 }),
      });
      expectFailure(r, /500/);
    },
  );

  // 【補足】接続が突然切れる場合。/\S/ は「stderr に何かしら出力がある」ことの確認。
  pending(
    '[H-EXIT-1] the stream disconnects',
    [/stderr: expected '' to match/, /fetch failed/],
    async () => {
      const r = await runQwen({
        args: ['-p', 'say hi'],
        model: repeat({ kind: 'disconnect' }),
      });
      expectFailure(r, /\S/);
    },
  );

  // 【補足】--max-session-turns 1 でターン上限に達した場合。SHELL_SCRIPT はシェル実行 → 返答の 2 ターンを
  // 要求する台本なので、1 ターン目の後で上限に達して失敗するはず。
  pending(
    '[H-EXIT-53][H-ARG-max-session-turns] --max-session-turns is reached',
    [/model requests: expected 0/, /unknown option '--max-session-turns'/],
    async () => {
      const r = await runQwen({
        args: ['--yolo', '--max-session-turns', '1', '-p', 'go'],
        model: SHELL_SCRIPT,
      });
      // The model must be reached: an "unknown option" error also names turns.
      // モデルまで到達していることを確認する。「未知のオプション」エラーのメッセージにも
      // turns という語が含まれるので、stderr の /turn/i だけでは区別できないため。
      expect(r.model.requests.length, 'model requests').toBeGreaterThan(0);
      expectFailure(r, /turn/i);
    },
  );

  // 【補足】引数も stdin も無く入力が無い場合。モデルへは一度もリクエストしないこと。
  pending(
    '[H-EXIT-42] there is no input',
    [/stderr: expected '' to match/],
    async () => {
      const r = await runQwen({ args: [], model: [reply('hi')] });
      expectFailure(r, /\S/);
      expect(r.model.requests).toHaveLength(0);
    },
  );

  // 【補足】-m でモデル名だけ指定し、プロバイダーが一切無い場合は黙らずにエラーで失敗すること。
  pending(
    '[H-AUTH-missing][H-ARG-model] -m with no provider at all fails loudly',
    [/stderr: expected '' to match/, /A session ModelProvider is required/],
    async () => {
      const r = await runQwen({
        args: ['-m', 'some-model', '-p', 'say hi'],
        auth: 'none',
      });
      expectFailure(r, /\S/);
      expect(r.model.requests).toHaveLength(0);
    },
  );
});
