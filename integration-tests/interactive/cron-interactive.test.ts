/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * In-session cron/loop interactive E2E tests.
 *
 * These drive the full interactive TUI via InteractiveSession (node-pty +
 * @xterm/headless) and read the rendered terminal screen. No browser needed.
 *
 * Ported from the standalone script at
 * terminal-capture/test-cron-interactive-e2e.ts.
 *
 * 日本語
 * セッション内の cron / ループ機能（定期実行プロンプト）の対話モード E2E テスト。
 * InteractiveSession（node-pty + @xterm/headless）で TUI 全体を動かし、描画された端末画面を読み取る。
 * ブラウザは不要。
 * もとは単体スクリプト terminal-capture/test-cron-interactive-e2e.ts だったものを移植した。
 *
 * 【補足】cron_create は「cron 式とプロンプトを登録すると、その時刻にプロンプトが自動送信される」ツール。
 * 偽サーバーではなく実際のモデルを使うため、モデルが ToolSearch → cron_create と 2 ターンかけて
 * ツールを呼ぶ前提で、待ち時間を長めに取っている。
 */

import { describe, it, expect, afterEach } from 'vitest';
import { InteractiveSession } from './interactive-session.js';

// 【補足】QWEN_SANDBOX が設定されていて 'false' / '0' 以外なら、Docker 等のサンドボックス内で実行中とみなす。
const SANDBOX_MODE = process.env['QWEN_SANDBOX']?.toLowerCase().trim();
const IS_SANDBOX = Boolean(
  SANDBOX_MODE && SANDBOX_MODE !== 'false' && SANDBOX_MODE !== '0',
);

// 【補足】CLI 起動用の環境変数を作る。色を強制的に有効化し、UI 言語を英語に固定し（画面の文字列検査のため）、
// Node の警告表示を抑止する。
function makeEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env['NO_COLOR'];
  return {
    ...env,
    FORCE_COLOR: '1',
    QWEN_CODE_LANG: 'en',
    TERM: 'xterm-256color',
    NODE_NO_WARNINGS: '1',
    // Enable the CronScheduler test seam: newly created session-only
    // jobs auto-fire after 5s instead of waiting for the wall-clock
    // minute boundary. Removes the timing-flakiness from these tests
    // (see #6982).
    // CronScheduler のテスト用の差し込み口（test seam）を有効にする。セッション限定で新規作成された
    // ジョブは、実時間の「分の切り替わり」を待たずに 5 秒後に自動発火する。これでテストのタイミング依存の
    // 不安定さ（flakiness）をなくす（#6982 参照）。
    // 【補足】実装は packages/core/src/services/cronScheduler.ts にある。
    QWEN_CODE_TEST_CRON_FAST: '1',
  };
}

// Budget for the first waitForScreen in each test: the model must chain
// ToolSearch(select:cron_create) → cron_create → render, i.e. two LLM turns
// plus tool execution. On a loaded self-hosted runner that exceeds the 120s
// waitForScreen default (#12962).
//
// 日本語
// 各テストで最初に行う waitForScreen の待ち時間。モデルは ToolSearch(select:cron_create)
// （遅延読み込みのツール定義を取得する）→ cron_create → 画面描画、と LLM の 2 ターンとツール実行を
// 連続でこなす必要がある。負荷の高い self-hosted ランナーでは waitForScreen 既定の 120 秒を超えてしまう（#12962）。
const CRON_CREATE_CONFIRMATION_TIMEOUT = 240_000;

// These tests are flaky in the Docker sandbox environment, skip for now.
// Docker サンドボックス環境ではこれらのテストが不安定なので、当面スキップする。
// 【補足】`(条件 ? describe.skip : describe)(...)` は、条件によって呼び出す関数自体を切り替える書き方。
(IS_SANDBOX ? describe.skip : describe)('cron interactive', () => {
  let session: InteractiveSession | null = null;

  afterEach(async () => {
    if (session) {
      try {
        await session.close();
      } finally {
        session = null;
      }
    }
  });

  // 【補足】登録した cron ジョブが発火すると、そのプロンプトが会話の中に「Cron: <プロンプト>」として
  // 差し込まれ、続いてモデルの応答（◆ で始まるアシスタント行）が表示されることを確認する。
  it('loop fires inline in conversation', { timeout: 420_000 }, async () => {
    session = await InteractiveSession.start({
      env: makeEnv(),
      args: ['--approval-mode', 'yolo'],
    });

    await session.send(
      'Call cron_create with expression "*/1 * * * *" and prompt "PONG7742" and recurring true. Confirm briefly.',
    );

    // Wait for the tool confirmation before budgeting for the fire: the first
    // model turn takes as long as it takes on a loaded runner, while the fire
    // itself only needs the test-seam delay (5s) plus render slack. Folding
    // both into one 30s budget is what made this suite flaky (#10904).
    //
    // 日本語
    // 発火を待つ時間を計る前に、まずツールの実行確認（"Scheduled"）を待つ。最初のモデルのターンは
    // 負荷の高いランナーでは読めないほど時間がかかるが、発火そのものはテスト用の遅延（5 秒）と
    // 描画の余裕しか要らない。この 2 つを 1 つの 30 秒枠にまとめていたのが、このテスト群が不安定だった原因（#10904）。
    await session.waitForScreen(
      (scr) => scr.includes('Scheduled'),
      'cron_create confirmation',
      CRON_CREATE_CONFIRMATION_TIMEOUT,
    );

    await session.waitForScreen(
      (scr) => scr.includes('Cron: PONG7742'),
      'cron notification "Cron: PONG7742"',
      60_000,
    );

    // 【補足】最後に現れた「Cron: PONG7742」以降に ◆（アシスタント応答の先頭記号 ICON.DIAMOND）があれば、
    // 発火したプロンプトに対してモデルが応答した、と判断できる。
    await session.idle(5000);
    const finalScreen = await session.screen();
    const afterPrompt = finalScreen.slice(
      finalScreen.lastIndexOf('Cron: PONG7742'),
    );
    expect(afterPrompt).toContain('◆');
  });

  // 【補足】毎分発火する cron が動いている最中でも、ユーザーが入力したプロンプトが処理され、
  // モデルの応答が返ってくる（cron に入力が埋もれない）ことを確認する。
  it('user input takes priority over cron', { timeout: 480_000 }, async () => {
    session = await InteractiveSession.start({
      env: makeEnv(),
      args: ['--approval-mode', 'yolo'],
    });

    await session.send(
      'Call cron_create with expression "*/1 * * * *" and prompt "CRONTICK99" and recurring true. Confirm briefly.',
    );

    await session.waitForScreen(
      (scr) => scr.includes('Scheduled'),
      'cron_create confirmation',
      CRON_CREATE_CONFIRMATION_TIMEOUT,
    );

    await session.waitForScreen(
      (scr) => scr.includes('Cron: CRONTICK99'),
      'first cron fire "Cron: CRONTICK99"',
      60_000,
    );

    await session.idle(5000);
    const userPriorityMarker = 'USERPRIORITY77';
    await session.send(`Reply with exactly ${userPriorityMarker} nothing else`);

    // 【補足】目印が画面に 2 回以上現れる（最初と最後の出現位置が異なる）ことを条件にする。
    // 1 回目は入力したプロンプトのエコー表示なので、2 回目があって初めて「モデルが応答した」と言える。
    await session.waitForScreen(
      (scr) =>
        scr.indexOf(userPriorityMarker) !== scr.lastIndexOf(userPriorityMarker),
      'model response containing USERPRIORITY77',
    );
  });

  // 【補足】cron で発火したターンの中でエラー（存在しないファイルの読み込み）が起きても、ループや
  // セッションが止まらず、その後のユーザー入力にも正常に応答できることを確認する。
  it(
    'error during cron turn does not kill the loop',
    { timeout: 540_000 },
    async () => {
      session = await InteractiveSession.start({
        env: makeEnv(),
        args: ['--approval-mode', 'yolo'],
      });

      await session.send(
        'Call cron_create with expression "*/1 * * * *" and prompt "Read the file /tmp/nonexistent_e2e_99.txt and report its contents. If it does not exist say FILEERR88." and recurring true. Confirm briefly.',
      );

      await session.waitForScreen(
        (scr) => scr.includes('Scheduled'),
        'cron_create confirmation',
        CRON_CREATE_CONFIRMATION_TIMEOUT,
      );

      // FILEERR88 must show up three times before the model's cron turn is
      // proven: once from this typed prompt echo, once from the fired cron
      // prompt rendering, and once from the model's reply. A bare includes()
      // would pass on the echo alone and never observe the fire. This assumes
      // the cron notification renders the full prompt text (test 1 above
      // relies on the same for PONG7742); if a long prompt ever gets
      // truncated there, this count needs adjusting, not the budget.
      //
      // 日本語
      // モデルが cron のターンを実行したと証明するには、FILEERR88 が 3 回表示されている必要がある。
      // 1 回目はここで入力したプロンプトのエコー、2 回目は発火した cron プロンプトの表示、3 回目はモデルの応答。
      // 単純な includes() ではエコーだけで通ってしまい、発火を一度も観測しないまま成功してしまう。
      // これは cron の通知がプロンプト全文を表示することを前提にしている（上の 1 つ目のテストも PONG7742 で
      // 同じ前提に依存）。長いプロンプトが途中で切り詰められるようになったら、待ち時間ではなくこの回数を直すこと。
      await session.waitForScreen(
        (scr) => (scr.match(/FILEERR88/g) ?? []).length >= 3,
        'model reporting FILEERR88 from cron prompt',
      );

      await session.idle(5000);
      await session.send('Reply with exactly ALIVE99 nothing else');
      // Same echo discipline as USERPRIORITY77 above: the marker must appear
      // in the reply, not only in the typed prompt.
      // 上の USERPRIORITY77 と同じくエコー対策をする。目印は入力したプロンプトだけでなく、応答にも現れなければならない。
      await session.waitForScreen(
        (scr) => scr.indexOf('ALIVE99') !== scr.lastIndexOf('ALIVE99'),
        'model response ALIVE99',
      );
    },
  );
});
