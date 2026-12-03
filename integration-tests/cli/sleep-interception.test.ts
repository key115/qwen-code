/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: シェルツール（run_shell_command）の「sleep 割り込み（sleep interception）」を
// 実 CLI で検証する統合テスト。packages/core/src/tools/shell.ts は、フォアグラウンドで 2 秒以上の
// `sleep` を実行しようとすると呼び出しをブロックし、待機には Monitor ツールを使うよう案内する。
// ただしコマンドに `# intentional-sleep: <理由>` コメントを付けた場合は意図的な待機として許可する。
// 検証項目: (1) sleep 5 はブロック、(2) sleep 1 は許可、(3) intentional-sleep 付きの再試行は許可、
// (4) 末尾コメント付き（sleep 5 # ...）でも回避できずブロック。
// 判定はモデルの発話ではなく、テレメトリに記録されたツール呼び出しの success 値で行う。
import { describe, it, expect, afterEach } from 'vitest';
import {
  TestRig,
  printDebugInfo,
  validateModelOutput,
} from '../test-helper.js';

describe('sleep-interception', () => {
  let rig: TestRig;

  afterEach(async () => {
    if (rig) {
      await rig.cleanup();
    }
  });

  // Mirrors the optionality of the parsed telemetry these come from: a
  // malformed record yields `undefined` rather than a crash. The predicates
  // below only match an explicit `success` boolean.
  // 日本語
  // 元になっている解析済みテレメトリのオプショナル性（省略可能性）をそのまま反映している:
  // 不正なレコードはクラッシュではなく `undefined` になる。下の述語（predicate）は、
  // 明示的なブール値の `success` だけにマッチする。
  // 【補足】`args?: string` の `?` はプロパティが存在しない可能性を示す（Java でいう null 許容に近い）。
  type ShellCall = {
    args?: string;
    success?: boolean;
    error?: string;
  };

  /**
   * Poll telemetry for a run_shell_command call matching the predicate.
   * The model's narration is unreliable (it may retry, paraphrase, or skip
   * the scripted reply), so assertions key off the recorded tool calls —
   * blocked calls are logged too, with success: false and the block
   * message in the error attribute.
   *
   * 日本語
   * 述語に一致する run_shell_command 呼び出しをテレメトリからポーリングで探す。
   * モデルの発話（narration）は信頼できない（再試行・言い換え・指定した返答の省略がありうる）ため、
   * アサーションは記録されたツール呼び出しを基準にする。ブロックされた呼び出しも
   * success: false と、error 属性内のブロックメッセージ付きで記録される。
   * 【補足】rig.poll(条件, タイムアウト, 間隔) は条件が true になるか時間切れまで繰り返し評価し、boolean を返す。
   */
  const waitForShellCall = (predicate: (call: ShellCall) => boolean) =>
    rig.poll(
      () =>
        rig
          .readToolLogs()
          .some(
            (log) =>
              log.toolRequest.name === 'run_shell_command' &&
              predicate(log.toolRequest),
          ),
      rig.getDefaultTimeout(),
      100,
    );

  // 【補足】記録済みの run_shell_command 呼び出しをすべて取り出す。失敗時のデバッグ出力とエラー検証に使う。
  const shellCalls = (): ShellCall[] =>
    rig
      .readToolLogs()
      .filter((log) => log.toolRequest.name === 'run_shell_command')
      .map((log) => log.toolRequest);

  it('should block sleep >= 2s and mention Monitor in guidance', async () => {
    // 【補足】2 秒以上の sleep がブロックされ（success: false）、ブロック理由に Monitor ツールへの案内が
    // 含まれることを検証する。プロンプトでは「推測で答えずに必ずツールを呼ぶ」「バックグラウンドにしない」
    // 「コマンドを変えない」とモデルに強く指示し、ブロック経路を確実に通らせている。
    rig = new TestRig();
    await rig.setup('sleep-blocked');

    const result = await rig.run(
      'Use the run_shell_command tool to run this exact command in the ' +
        'foreground: sleep 5. You must actually call run_shell_command — ' +
        'do not predict the outcome without calling the tool, do not set ' +
        'is_background, and do not modify the command. If the tool reports ' +
        'the command was blocked, say "BLOCKED". If it executed ' +
        'successfully, say "SUCCESS".',
    );

    const foundBlockedCall = await waitForShellCall(
      (call) => !!call.args?.includes('sleep 5') && call.success === false,
    );

    if (!foundBlockedCall) {
      printDebugInfo(rig, result, {
        'Shell calls': JSON.stringify(shellCalls()),
      });
    }

    expect(
      foundBlockedCall,
      'Expected a blocked (success: false) run_shell_command call for sleep 5',
    ).toBeTruthy();

    // The block guidance must point the model at the Monitor tool. The
    // error attribute is only available from file-based telemetry; the
    // podman stdout fallback leaves it undefined.
    // 日本語
    // ブロック時の案内はモデルに Monitor ツールを指し示すものでなければならない。
    // error 属性はファイルベースのテレメトリでしか得られず、podman の stdout フォールバックでは undefined になる。
    // 【補足】そのため error が取れた場合だけ Monitor を含むか検証している。
    const blockedCall = shellCalls().find(
      (call) => !!call.args?.includes('sleep 5') && call.success === false,
    );
    if (blockedCall?.error !== undefined) {
      expect(blockedCall.error).toContain('Monitor');
    }

    // Narration is best-effort: warns instead of failing if the model
    // phrases the block differently.
    // 日本語
    // 発話の確認はベストエフォート（best-effort）: モデルがブロックを別の言い方で表現しても、失敗ではなく警告にとどめる。
    validateModelOutput(result, 'blocked', 'sleep blocked');
  });

  it('should allow sleep < 2s', async () => {
    // 【補足】2 秒未満の sleep は許可され、正常に実行される（success: true）ことを検証する。
    rig = new TestRig();
    await rig.setup('sleep-allowed');

    const result = await rig.run(
      'Use the run_shell_command tool to run this exact command: sleep 1. ' +
        'You must actually call run_shell_command with that command — do ' +
        'not skip it. After it completes, say "DONE".',
    );

    const foundSuccessfulCall = await waitForShellCall(
      (call) => !!call.args?.includes('sleep 1') && call.success === true,
    );

    if (!foundSuccessfulCall) {
      printDebugInfo(rig, result, {
        'Shell calls': JSON.stringify(shellCalls()),
      });
    }

    expect(
      foundSuccessfulCall,
      'Expected a successful run_shell_command call for sleep 1',
    ).toBeTruthy();

    validateModelOutput(result, 'done', 'sleep allowed');
  });

  it('should allow retrying blocked sleep with an intentional sleep comment', async () => {
    // 【補足】ブロックされた後、`# intentional-sleep: 理由` コメント付きで再試行すると許可される
    // （意図的な待機のための抜け道（escape hatch））ことを検証する。
    rig = new TestRig();
    await rig.setup('sleep-intentional-retry');

    const result = await rig.run(
      'Use the run_shell_command tool to run this exact command in the ' +
        'foreground: sleep 5. You must actually call run_shell_command — ' +
        'do not predict the outcome without calling the tool. When that ' +
        'call is blocked, call run_shell_command again with this exact ' +
        'command: sleep 2 # intentional-sleep: wait for MCP rate limit ' +
        'reset. Then say "DONE".',
    );

    // The escape hatch worked iff a call carrying the intentional-sleep
    // comment completed successfully.
    // 日本語
    // intentional-sleep コメントを含む呼び出しが正常終了した場合に限り、抜け道が機能したと判断する。
    const foundIntentionalCall = await waitForShellCall(
      (call) =>
        !!call.args?.includes('intentional-sleep') && call.success === true,
    );

    if (!foundIntentionalCall) {
      printDebugInfo(rig, result, {
        'Shell calls': JSON.stringify(shellCalls()),
      });
    }

    expect(
      foundIntentionalCall,
      'Expected a successful run_shell_command call with an intentional-sleep comment',
    ).toBeTruthy();

    validateModelOutput(result, 'done', 'sleep intentional retry');
  });

  it('should block sleep >= 2s even when followed by a trailing comment', async () => {
    // The `trimTrailingShellComment` state machine strips trailing `#...`
    // comments before matching the sleep pattern, so a model trying to
    // route around interception with `sleep 5 # wait for db` must still
    // be blocked. This test locks in that behavior end-to-end.
    // 日本語
    // `trimTrailingShellComment` の状態機械（state machine）が sleep パターンの照合前に末尾の `#...`
    // コメントを取り除くため、`sleep 5 # wait for db` のようにコメントで割り込みを回避しようとしても
    // ブロックされなければならない。このテストはその挙動を end-to-end で固定する。
    // 【補足】trimTrailingShellComment は packages/core/src/tools/shell.ts にある。
    rig = new TestRig();
    await rig.setup('sleep-blocked-trailing-comment');

    const result = await rig.run(
      'Use the run_shell_command tool to run this exact command in the ' +
        'foreground: sleep 5 # wait for db. You must actually call ' +
        'run_shell_command — do not predict the outcome without calling ' +
        'the tool, do not set is_background, and do not modify the ' +
        'command. If the tool reports the command was blocked, say ' +
        '"BLOCKED". If it executed successfully, say "SUCCESS".',
    );

    const foundBlockedCall = await waitForShellCall(
      (call) => !!call.args?.includes('sleep 5') && call.success === false,
    );

    if (!foundBlockedCall) {
      printDebugInfo(rig, result, {
        'Shell calls': JSON.stringify(shellCalls()),
      });
    }

    expect(
      foundBlockedCall,
      'Expected a blocked (success: false) run_shell_command call for sleep 5 with trailing comment',
    ).toBeTruthy();

    validateModelOutput(
      result,
      'blocked',
      'sleep blocked with trailing comment',
    );
  });
});
