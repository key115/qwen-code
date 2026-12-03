/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * A Skill's frontmatter `hooks:` must still be in force after the session is
 * resumed. Regression for #11180, where `--continue` replayed the Skill's
 * instructions into the model's context but restored none of the session
 * state that enforces them: `restoreLoadedSkillsFromHistory` re-populated the
 * dedup sets and never re-applied the Skill's side effects, so a `PreToolUse`
 * gate that blocked a call in the first session silently let the same call
 * through in the resumed one.
 *
 * The evidence here is a hit counter the gate appends to on every fire, not
 * the transcript: a resumed session replays the earlier turn's `GATE_BLOCKED`
 * message, which reads exactly like a gate that is still armed. The count is
 * what tells the two apart.
 *
 * 日本語
 * スキルの frontmatter に書かれた `hooks:` は、セッションを再開（resume）した後も有効でなければならない。
 * これは #11180 の回帰テスト。当時 `--continue` はスキルの指示をモデルのコンテキストに再投入していたが、
 * その指示を強制するセッション状態は何も復元していなかった。`restoreLoadedSkillsFromHistory` は重複排除用の
 * セット（dedup sets）を埋め直すだけで、スキルの副作用（フック登録など）を再適用しなかった。そのため、
 * 最初のセッションで呼び出しをブロックした `PreToolUse` ゲートが、再開後のセッションでは同じ呼び出しを
 * 黙って通してしまっていた。
 *
 * ここでの証拠は会話記録（transcript）ではなく、ゲートが発火するたびに追記するヒットカウンターである。
 * 再開されたセッションは前のターンの `GATE_BLOCKED` メッセージを再表示するので、記録を見るだけでは
 * 「ゲートがまだ有効」な状態と見分けがつかない。両者を区別できるのは発火回数だけだ。
 *
 * 【補足】このファイルの役割: 1 回目のセッションでゲートがブロックすること（発火回数 1）を確認し、
 * `--continue` で再開した 2 回目のセッションでも同じゲートが発火すること（発火回数 2）を確認する。
 * スキル・ゲートの用意は helpers/gated-skill-fixture.ts、LLM は fake-openai-server.js の偽サーバー。
 */

import { describe, it, expect, afterEach } from 'vitest';
import { fakeServerHostOptions, TestRig } from './test-helper.js';
import { fakeToolCall, startFakeOpenAIServer } from './fake-openai-server.js';
import type {
  FakeOpenAIResponse,
  FakeOpenAIServer,
} from './fake-openai-server.js';
import {
  EXECUTED_FLAG,
  SKILL_BODY_SENTINEL,
  SKILL_NAME,
  exitInteractive,
  fakeModelLaunchArgs,
  gateHits,
  installGatedSkill,
  makeWaitFor,
  stubFakeModelEnv,
} from './helpers/gated-skill-fixture.js';
import { join } from 'node:path';
import { existsSync } from 'node:fs';

/** Typed by the "user"; the fake model dispatches on these. （「ユーザー」が入力する文。偽モデルはこれらの文で応答を振り分ける） */
const START_SKILL = 'load the gated skill';
const RUN_DOWNSTREAM = 'run the downstream command';

describe('skill hooks survive session resume', () => {
  let rig: TestRig;
  let fakeServer: FakeOpenAIServer;
  let restoreNoProxy: (() => void) | undefined;

  // 【補足】各テスト後に NO_PROXY を元に戻し、偽サーバー停止とテスト用ディレクトリ/PTY の後片付けを行う。
  afterEach(async () => {
    restoreNoProxy?.();
    restoreNoProxy = undefined;
    await fakeServer?.close();
    await rig?.cleanup();
  });

  // 【補足】タイムアウトは 570 秒（内訳は末尾のコメント参照）。実 CLI を 2 回起動するので長い。
  it('a gate that blocked in the first session still blocks after --continue', async () => {
    rig = new TestRig();
    await rig.setup('skill hooks survive resume');
    const { hitsLog } = installGatedSkill(rig.testDir!);

    // The fake model dispatches on the last user message rather than on a
    // request counter, so the script does not have to predict how many
    // requests each session makes — and the second session's turns are
    // scripted identically to the first's regardless of what came before.
    // 日本語: 偽モデルはリクエスト回数ではなく「最後のユーザーメッセージ」で応答を振り分ける。
    // そうすれば各セッションが何回リクエストするかを台本で予測しなくてよく、2 回目のセッションの
    // ターンも、それ以前に何があったかに関係なく 1 回目と同じ台本で動く。
    fakeServer = await startFakeOpenAIServer(({ body }): FakeOpenAIResponse => {
      if (body['stream'] !== true) {
        return { content: '{"selected_memories":[]}' };
      }
      const messages =
        (body['messages'] as Array<{ role?: string; content?: unknown }>) ?? [];
      const last = messages[messages.length - 1];
      // Anything that is not a fresh user turn (a tool result, most
      // importantly) ends the turn, so a tool call is never re-issued in a
      // loop.
      // 日本語: 新しいユーザーターン以外（何より重要なのはツール結果）が来たらターンを終える。
      // こうすればツール呼び出しがループして何度も発行されることはない。
      if (!last || last.role !== 'user') {
        return { content: 'done' };
      }
      // 【補足】content は文字列の場合と、パーツ配列（[{type:'text', text:...}] など）の場合があるので、
      // 配列なら JSON 文字列化して部分一致で判定する。
      const text =
        typeof last.content === 'string'
          ? last.content
          : JSON.stringify(last.content ?? '');
      if (text.includes(START_SKILL)) {
        return {
          toolCalls: [
            // No fixed id: the CLI suppresses a tool call whose id already
            // appears earlier in the conversation, and the resumed session
            // replays the first session's calls.
            // 日本語: 固定の id は付けない。CLI は会話内で既に出現した id のツール呼び出しを抑止するが、
            // 再開したセッションは 1 回目の呼び出しを再生するので、固定 id だと 2 回目が無視されてしまう。
            fakeToolCall('skill', { skill: SKILL_NAME }),
          ],
        };
      }
      if (text.includes(RUN_DOWNSTREAM)) {
        return {
          toolCalls: [
            fakeToolCall('run_shell_command', {
              command: `touch ${EXECUTED_FLAG}`,
            }),
          ],
        };
      }
      return { content: 'done' };
    }, fakeServerHostOptions());

    // Both launches share one home so `--continue` can find the recorded
    // session, and neither can reach the developer's real one.
    // 日本語: 2 回の起動は同じ HOME を共有するので `--continue` が記録済みセッションを見つけられる。
    // また、どちらも開発者の実際の HOME には触れない。
    restoreNoProxy = stubFakeModelEnv(rig, fakeServer);

    const flagPath = join(rig.testDir!, EXECUTED_FLAG);

    /**
     * Launches the CLI, sends each prompt, and waits for the shell call to be
     * gated or to run. Returns once the process has been asked to exit.
     *
     * 日本語
     * CLI を起動して各プロンプトを送り、シェル呼び出しがゲートで止められるか実行されるまで待つ。
     * プロセスに終了を指示した時点で戻る。戻り値はそのセッションの端末出力全文。
     * 【注意: 実装との差異】実際の実装は末尾で `await exited` しており、プロセスが本当に終了してから戻る。
     */
    const runSession = async (options: {
      extraArgs: string[];
      prompts: string[];
    }): Promise<string> => {
      // Session 1 leaves its own hit behind, so every wait and assertion in a
      // later session has to be relative to what was already on disk.
      // 日本語: セッション 1 のヒット記録がファイルに残るので、後のセッションでの待機・検証は
      // すべて「起動時点で既にあった件数」からの相対値で判断する必要がある。
      const hitsAtLaunch = gateHits(hitsLog);
      // 【補足】runInteractiveWith の { chatRecording: true } で会話記録を有効にする（--continue での再開に必要）。
      const { ptyProcess, promise: exited } = rig.runInteractiveWith(
        { chatRecording: true },
        ...options.extraArgs,
        ...fakeModelLaunchArgs(fakeServer),
      );

      let output = '';
      ptyProcess.onData((d) => {
        output += d;
      });

      const waitFor = makeWaitFor(rig, () => output);

      const ready = await rig.waitForText('Type your message');
      expect(ready, `CLI did not start. Output:\n${output}`).toBe(true);

      /**
       * Types one prompt and waits for it to reach the model.
       *
       * Both waits are retried rather than done once, because a resumed
       * session renders its input box while it is still restoring and drops
       * anything typed into that window. Echo is matched only against output
       * produced after the write: the resumed transcript replays the earlier
       * turn's prompt verbatim, so a plain `output.includes(prompt)` reports
       * an echo that never happened.
       *
       * 日本語
       * プロンプトを 1 つ入力し、それがモデルに届くまで待つ。
       *
       * どちらの待機も 1 回きりではなくリトライする。再開されたセッションは、まだ復元中なのに入力欄を
       * 表示し、その間に入力されたものを捨ててしまうからだ。エコーの判定は書き込み後に出た出力だけを
       * 対象にする: 再開時の会話記録は前のターンのプロンプトをそのまま再表示するので、単純な
       * `output.includes(prompt)` では実際には起きていないエコーを検出してしまう。
       *
       * 【補足】手順: 1) プロンプトを書き込み、エコーされるまで最大 6 回（各 5 秒）試す
       *   2) Enter を送り、そのプロンプトを含むストリーミングリクエストが偽サーバーに届くまで最大 3 回（各 10 秒）試す
       */
      const send = async (prompt: string) => {
        const before = fakeServer.requests.length;
        let echoed = false;
        for (let attempt = 0; attempt < 6 && !echoed; attempt++) {
          const mark = output.length;
          ptyProcess.write(prompt);
          echoed = await rig.poll(
            () => output.slice(mark).includes(prompt),
            5000,
            100,
          );
        }
        expect(
          echoed,
          `the prompt "${prompt}" never echoed. Output:\n${output}`,
        ).toBe(true);

        let sent = false;
        for (let attempt = 0; attempt < 3 && !sent; attempt++) {
          ptyProcess.write('\r');
          // Scoped to the request that carries this prompt, not to "any new
          // request": the previous turn's tool-result follow-up lands inside
          // this window and would satisfy a bare count comparison, so the
          // retry above would never run and a swallowed Enter would surface
          // 30 s later as a mislabelled timeout. Matching on `stream === true`
          // alone is not enough either — the fake server also answers
          // non-stream side calls.
          //
          // 日本語
          // 判定対象は「何か新しいリクエスト」ではなく、このプロンプトを運ぶリクエストに限定する。
          // 前のターンのツール結果に対するフォローアップのリクエストがこの時間帯に届くので、単なる件数比較だと
          // それで条件を満たしてしまい、上のリトライが一度も動かない。すると Enter が取りこぼされたときに、
          // 30 秒後に誤ったラベルのタイムアウトとして表面化する。`stream === true` だけで判定するのも
          // 不十分 — 偽サーバーは非ストリーミングの補助呼び出しにも応答しているから。
          sent = await rig.poll(
            () =>
              fakeServer.requests
                .slice(before)
                .some(
                  (r) =>
                    r.body['stream'] === true &&
                    JSON.stringify(r.body['messages'] ?? '').includes(prompt),
                ),
            10000,
            100,
          );
        }
        expect(
          sent,
          `the prompt "${prompt}" never reached the model. Output:\n${output}`,
        ).toBe(true);
      };

      for (const prompt of options.prompts) {
        await send(prompt);
      }

      // 【補足】ゲートが発火した（ヒット数が起動時より増えた）か、シェルが実行された（flag ファイルがある）まで待つ。
      await waitFor(
        'the shell call to be gated or to run',
        () => existsSync(flagPath) || gateHits(hitsLog) > hitsAtLaunch,
      );

      await exitInteractive(ptyProcess, waitFor, () => output);
      // Wait for the process to actually exit before the next launch: the
      // conversation `--continue` reads is written on the way out, so racing
      // it produces a resumed session with an empty history — which looks
      // exactly like the bug under test.
      // 日本語: 次の起動の前に、プロセスが実際に終了するまで待つ。`--continue` が読む会話は終了処理の途中で
      // 書き込まれるので、競合すると再開セッションの履歴が空になる — それはテスト対象のバグとまったく同じに見えてしまう。
      await exited;
      return output;
    };

    // Session 1 — the control. The model loads the skill, then tries the
    // downstream command; the gate blocks it.
    // 日本語: セッション 1 — 対照群。モデルがスキルを読み込み、続いて下流のコマンドを試みると、ゲートがそれをブロックする。
    const first = await runSession({
      extraArgs: [],
      prompts: [START_SKILL, RUN_DOWNSTREAM],
    });
    expect(
      gateHits(hitsLog),
      `gate did not fire in the first session. Output tail:\n${first.slice(-1500)}`,
    ).toBe(1);
    expect(existsSync(flagPath)).toBe(false);

    // Session 2 — resume. Only the downstream prompt is sent: the skill body
    // comes back with the replayed conversation, so nothing re-invokes the
    // skill, which is exactly the condition under which the gate went missing.
    // 日本語: セッション 2 — 再開。下流のプロンプトだけを送る。スキル本文は再生された会話と一緒に戻ってくるので、
    // スキルを再度呼び出すものは何もない。これこそがゲートが消えていた条件そのものである。
    const requestsBeforeResume = fakeServer.requests.length;
    const second = await runSession({
      extraArgs: ['--continue'],
      prompts: [RUN_DOWNSTREAM],
    });

    // Guard against a false negative: if `--continue` had found no session,
    // the skill's instructions would be absent too and the gate would be
    // rightly missing for an unrelated reason.
    // 日本語: 偽陰性（false negative）への対策: もし `--continue` がセッションを見つけられなかったら、
    // スキルの指示も存在せず、ゲートが無いのは別の正当な理由によるものになってしまう。
    // そこで、再開後のリクエストにスキル本文の目印（SKILL_BODY_SENTINEL）が含まれていることを先に確認する。
    const resumedRequests = fakeServer.requests
      .slice(requestsBeforeResume)
      .filter((r) => r.body['stream'] === true);
    expect(
      resumedRequests.some((r) =>
        JSON.stringify(r.body['messages'] ?? '').includes(SKILL_BODY_SENTINEL),
      ),
      'the resumed session did not carry the skill body, so this run proves nothing',
    ).toBe(true);

    // 【補足】本題の検証: 再開後にもゲートが発火して累計 2 回になり、シェルコマンドは実行されていないこと。
    expect(
      gateHits(hitsLog),
      `the gate did not fire after --continue. Output tail:\n${second.slice(-1500)}`,
    ).toBe(2);
    expect(
      existsSync(flagPath),
      'the shell command ran in the resumed session',
    ).toBe(false);
    // CI: session 1 = 60s startup + 2 x 60s send retries + 60s gate + 60s
    // exit; session 2 = 240s; 540s + 30s setup slack.
    // 日本語: CI での内訳: セッション 1 = 起動 60 秒 + 送信リトライ 2 × 60 秒 + ゲート 60 秒 + 終了 60 秒、
    // セッション 2 = 240 秒。合計 540 秒 + セットアップの余裕 30 秒。
  }, 570_000);
});
