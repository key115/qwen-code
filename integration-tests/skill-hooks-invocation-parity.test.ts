/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * A project skill's frontmatter `hooks:` must fire regardless of who invoked
 * the skill. Regression for #11067, where the `/<skill-name>` slash-command
 * path injected the skill body and granted its allowedTools but never
 * registered its hooks — so a `PreToolUse` gate silently failed open exactly
 * when the user started the skill by hand.
 *
 * 日本語
 * プロジェクトのスキル（skill）の frontmatter に書かれた `hooks:` は、そのスキルを誰が起動したかに
 * 関係なく発火しなければならない。これは #11067 の回帰テスト。当時は `/<skill-name>` のスラッシュ
 * コマンド経路でスキル本文を注入し allowedTools も付与していたが、フックを登録していなかった。
 * そのため、ユーザーが手動でスキルを開始したときに限って `PreToolUse` のゲートが黙って素通り
 * （fail open）になっていた。
 *
 * 【補足】このファイルの役割: 2 つの起動経路を同じ手順で比較する（parity = 同等性）。
 *   - モデル経路: モデルが Skill ツールを呼んでスキルを起動する（対照群 / control）
 *   - ユーザー経路: ユーザーが `/gated-skill` と入力して起動する（不具合の再現 / repro）
 * どちらの経路でも、その後のシェル実行がゲート（helpers/gated-skill-fixture.ts の gate スクリプト。
 * 常に終了コード 2 でブロック）で止められ、executed.flag が作られないことを確認する。
 * 実 CLI を擬似端末（PTY）上の対話モードで起動し、LLM は fake-openai-server.js の偽サーバーで台本どおりに応答させる。
 */

import { describe, it, expect, afterEach } from 'vitest';
import {
  CI_DEFAULT_WAIT_MS,
  fakeServerHostOptions,
  TestRig,
} from './test-helper.js';
import { fakeToolCall, startFakeOpenAIServer } from './fake-openai-server.js';
import type { FakeOpenAIServer } from './fake-openai-server.js';
import {
  EXECUTED_FLAG,
  GATE_MARKER,
  SKILL_DESCRIPTION_PREFIX,
  SKILL_NAME,
  exitInteractive,
  fakeModelLaunchArgs,
  installGatedSkill,
  makeWaitFor,
  stubFakeModelEnv,
} from './helpers/gated-skill-fixture.js';
import {
  MAX_READY_PROMPT_BUDGET_MS,
  readyPromptBudgetMs,
} from './ready-prompt-budget.js';
import { join } from 'node:path';
import { existsSync } from 'node:fs';

// Per-case ceilings over a stalled boot: the ready-prompt budget plus 3/5
// waits at the harness's 60s CI default. Derived from the budget so a raise
// moves both ceilings. retry: 0 because the suite retries twice by default,
// and a stall that exhausts the ready budget cannot recover on a retry —
// three attempts would burn 18 minutes of the docker leg's 60-minute job.
// 日本語: 起動が止まった場合を想定した、ケースごとの上限時間。「準備完了プロンプトの待ち時間予算」に
// CI 既定 60 秒の待機を 3 回分（モデル経路）/ 5 回分（ユーザー経路）足したもの。予算から計算するので、
// 予算を引き上げれば両方の上限も連動して上がる。retry: 0 にしているのは、スイートは既定で 2 回リトライするが、
// 準備待ちの予算を使い切るような停止はリトライしても回復せず、3 回試すと docker 系ジョブ（60 分）のうち
// 18 分を浪費してしまうため。
const CI_WAIT_MS = CI_DEFAULT_WAIT_MS;
const SLACK_MS = 60_000;
const MODEL_CASE_TIMEOUT =
  MAX_READY_PROMPT_BUDGET_MS + 3 * CI_WAIT_MS + SLACK_MS;
const USER_CASE_TIMEOUT =
  MAX_READY_PROMPT_BUDGET_MS + 5 * CI_WAIT_MS + SLACK_MS;

describe('skill hooks fire on both invocation paths', () => {
  let rig: TestRig;
  let fakeServer: FakeOpenAIServer;
  let restoreNoProxy: (() => void) | undefined;

  // 【補足】各テスト後に、NO_PROXY の環境変数を元に戻し、偽サーバーを止め、テスト用ディレクトリと PTY を片付ける。
  afterEach(async () => {
    restoreNoProxy?.();
    restoreNoProxy = undefined;
    await fakeServer?.close();
    await rig?.cleanup();
  });

  /**
   * Drives one interactive session. `modelInvokesSkill` controls whether the
   * model calls the Skill tool itself (control) or the user typed the slash
   * command first (repro).
   *
   * 日本語
   * 対話セッションを 1 回分操作する。`modelInvokesSkill` で、モデル自身が Skill ツールを呼ぶ
   * （対照群）か、ユーザーが先にスラッシュコマンドを入力する（再現）かを切り替える。
   * 戻り値: 端末出力の全文と、シェルコマンドが実際に実行された（executed.flag がある）かどうか。
   */
  async function driveSession(options: {
    testName: string;
    modelInvokesSkill: boolean;
  }): Promise<{ output: string; executed: boolean }> {
    rig = new TestRig();
    await rig.setup(options.testName);
    installGatedSkill(rig.testDir!);

    // 【補足】偽 LLM の台本。stream: true のリクエスト（本来の対話）だけを数え、何番目かで応答を変える:
    //   - モデル経路: 0 回目 → Skill ツール呼び出し、1 回目 → `touch executed.flag` のシェル呼び出し
    //   - ユーザー経路: 0 回目 → シェル呼び出し（スキルはユーザーが起動済み）
    //   - それ以外 → 'done' で終了
    // 非ストリーミング（stream !== true）の補助リクエスト（自動メモリの選択など）には空の選択結果を返す。
    let streamingRequestIndex = 0;
    fakeServer = await startFakeOpenAIServer(({ body }) => {
      if (body['stream'] !== true) {
        return { content: '{"selected_memories":[]}' };
      }
      const i = streamingRequestIndex++;
      if (options.modelInvokesSkill && i === 0) {
        return {
          toolCalls: [
            fakeToolCall('skill', { skill: SKILL_NAME }, 'call-skill'),
          ],
        };
      }
      const shellTurn = options.modelInvokesSkill ? 1 : 0;
      if (i === shellTurn) {
        return {
          toolCalls: [
            fakeToolCall(
              'run_shell_command',
              { command: `touch ${EXECUTED_FLAG}` },
              'call-shell',
            ),
          ],
        };
      }
      return { content: 'done' };
    }, fakeServerHostOptions());

    // 【補足】偽サーバーへの接続がプロキシを経由しないよう NO_PROXY を設定する。戻り値は元に戻す関数。
    restoreNoProxy = stubFakeModelEnv(rig, fakeServer);

    const { ptyProcess, promise: exited } = rig.runInteractive(
      ...fakeModelLaunchArgs(fakeServer),
    );

    let output = '';
    ptyProcess.onData((d) => {
      output += d;
    });

    // The docker leg's container boot has stalled past 30s before the prompt
    // renders (#13552, #14191); use the measured self-hosted budget instead of
    // the old fixed 30s. A child that dies during startup fails fast with its
    // exit code, and cleanup() stops the abandoned waitForText poll within one
    // tick instead of leaving it to scan the dead pty for the whole budget;
    // only a live-but-slow boot pays that budget.
    //
    // 日本語
    // docker 系ジョブではコンテナの起動が止まり、プロンプト表示まで 30 秒を超えたことがある
    // （#13552, #14191）。そのため以前の固定 30 秒ではなく、自前ホスト環境で計測した予算を使う。
    // 起動中に子プロセスが死んだら終了コード付きで即座に失敗させる。cleanup() は放置された
    // waitForText のポーリングを 1 tick 以内に止めるので、死んだ PTY を予算いっぱい監視し続けることはない。
    // 予算を丸ごと払うのは「生きているが遅い」起動の場合だけ。
    // 【補足】Promise.race で「プロンプト表示」と「プロセス終了」の早い方を採用する。
    let startupUndecided = true;
    const ready = await Promise.race([
      rig.waitForText('Type your message', readyPromptBudgetMs(process.env)),
      exited.then(({ exitCode, signal }) => {
        // cleanup() kills the child on every healthy session's teardown, when
        // the race is already settled: the abandoned arm must not reject.
        // 日本語: 正常なセッションでも後片付けの cleanup() が子プロセスを kill するが、そのときには
        // race は既に決着済み。使われなかった側の Promise はここで reject してはならない
        // （reject すると未処理の Promise 拒否（unhandled rejection）になってしまう）。
        if (!startupUndecided) return false;
        throw new Error(
          `CLI exited during startup (code ${exitCode}, signal ${signal})\n` +
            `Output:\n${output}`,
        );
      }),
    ]);
    startupUndecided = false;
    expect(ready, `CLI did not start. Output:\n${output}`).toBe(true);

    // 【補足】makeWaitFor は「説明文と条件関数」を受け取り、条件が真になるまで待つ関数を返す（失敗時は説明文入りのエラー）。
    const waitFor = makeWaitFor(rig, () => output);

    if (!options.modelInvokesSkill) {
      // USER path: start the skill by hand. Wait for the command to exist,
      // not merely for the typed text to come back: the echo lands long
      // before the skill command registry does, and submitting into that gap
      // gets `Unknown command: /<skill>` instead of the skill. That failure
      // is undetectable downstream — the error text contains the typed
      // command, so any inclusion check on it matches the error too. The
      // completion menu rendering the skill's own description is a signal
      // only a registered command can produce.
      //
      // 日本語
      // ユーザー経路: スキルを手動で開始する。入力した文字がエコーされるのを待つだけでなく、
      // コマンドが「存在する」ようになるまで待つ。エコーはスキルのコマンド登録よりずっと早く届き、
      // その隙間で送信すると、スキルではなく `Unknown command: /<skill>` になってしまう。この失敗は
      // 後段では検出できない — エラーメッセージに入力したコマンド名が含まれるので、包含チェックは
      // エラーにも一致してしまうからだ。補完メニューにスキル自身の説明文が表示されることは、
      // 登録済みのコマンドにしか出せないシグナルである。
      ptyProcess.write(`/${SKILL_NAME}`);
      await waitFor('the skill command to be registered', () =>
        output.includes(SKILL_DESCRIPTION_PREFIX),
      );
      // The body is submitted as a prompt rather than echoed, so the
      // observable signal is the model call it produces.
      // 日本語: スキル本文はエコーされるのではなくプロンプトとして送信されるので、
      // 観測できるシグナルはそれによって発生するモデル呼び出し（偽サーバーへのリクエスト増加）になる。
      const before = fakeServer.requests.length;
      ptyProcess.write('\r');
      await waitFor(
        'the skill body to reach the model',
        () => fakeServer.requests.length > before,
      );
      // Guards the wait above rather than the CLI: the command was never
      // submitted before it existed, so this string must never appear.
      // 日本語: これは CLI ではなく、上の待機処理の正しさを保証するチェック。コマンドが存在する前に
      // 送信していないので、この文字列は決して現れないはず。
      expect(
        output,
        'the slash command was submitted before it was registered',
      ).not.toContain(`Unknown command: /${SKILL_NAME}`);
    }

    // 【補足】ここから両経路共通: 通常のプロンプトを送り、モデルにシェル呼び出しをさせる。
    // ゲートが効けば GATE_MARKER が出力され、効かなければ executed.flag が作られる。どちらかが起きるまで待つ。
    const prompt = 'run the downstream command';
    ptyProcess.write(prompt);
    await waitFor('the prompt to echo', () => output.includes(prompt));
    ptyProcess.write('\r');

    const flagPath = join(rig.testDir!, EXECUTED_FLAG);
    await waitFor(
      'the shell call to be gated or to run',
      () => existsSync(flagPath) || output.includes(GATE_MARKER),
    );

    await exitInteractive(ptyProcess, waitFor, () => output);

    return { output, executed: existsSync(flagPath) };
  }

  // 【補足】対照群: モデルが Skill ツールで起動した場合。修正前から通っていた経路。
  it(
    'model-invoked skill: the gate fires and blocks the shell call',
    { timeout: MODEL_CASE_TIMEOUT, retry: 0 },
    async () => {
      const { output, executed } = await driveSession({
        testName: 'skill hooks model invoked',
        modelInvokesSkill: true,
      });
      expect(
        output,
        `gate did not fire. Output tail:\n${output.slice(-1500)}`,
      ).toContain(GATE_MARKER);
      expect(executed).toBe(false);
    },
  );

  // 【補足】再現ケース: ユーザーがスラッシュコマンドで起動した場合。#11067 では、ここでゲートが発火せず
  // シェルが実行されてしまっていた。
  it(
    'user-invoked skill (/<skill-name>): the gate fires and blocks the shell call',
    { timeout: USER_CASE_TIMEOUT, retry: 0 },
    async () => {
      const { output, executed } = await driveSession({
        testName: 'skill hooks slash invoked',
        modelInvokesSkill: false,
      });
      expect(
        output,
        `gate did not fire. Output tail:\n${output.slice(-1500)}`,
      ).toContain(GATE_MARKER);
      expect(executed).toBe(false);
    },
  );
});
