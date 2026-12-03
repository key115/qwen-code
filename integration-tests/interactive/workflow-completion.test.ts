/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  startFakeOpenAIServer,
  type FakeOpenAIServer,
} from '../fake-openai-server.js';
import {
  applyContainerSandboxNoProxy,
  fakeServerHostOptions,
  TestRig,
} from '../test-helper.js';
import { pickE2eRenderer } from '../renderer-matrix.js';
import {
  InteractiveSession,
  sendAboutUntilRendered,
} from './interactive-session.js';

// 【補足】このファイルの役割: 保存済みワークフロー（.qwen/workflows/*.js）の実行完了が、
// 対話モードの会話に正しく「1 回だけ」届くことを検証する統合テスト。
// 起動経路は 2 種類:
//   - slash: ユーザーが /report-probe とスラッシュコマンドで直接起動する
//   - model: モデルが workflow ツールを呼び出して起動する
// ワークフロー完了後、その結果（完了/失敗、戻り値、報告されたエラー）が通知としてモデルへ送られ、
// ユーザーが追加入力しなくてもモデルの返答が画面に出ること、さらに次のターンでも結果が
// 履歴に残っていることを確認する。大きな結果の切り詰め、Error / Map / Set の表示も検証する。
// テスト環境は test-helper.ts の TestRig（一時ディレクトリ作成等）で用意する。

// A model reply to a workflow completion is a full roundtrip that starts only
// after the run settles and the notification drains, which the previous 30s
// budget was too tight for on a loaded runner (cf. the cron suite's #10904).
// This widening is hardening, not the #14191 fix: #14191 was a docker boot
// stall upstream of these waits — run 38524609091 job 115744720088 burned all
// three retries' 90s ready-prompt budget in InteractiveSession.start with the
// sandbox image already local — addressed by the self-hosted docker tier of
// readyPromptBudgetMs in integration-tests/ready-prompt-budget.ts.
//
// 日本語
// ワークフロー完了に対するモデルの返答は、実行が決着（settle）して通知が流れ切った後に始まる
// 完全な往復であり、以前の 30 秒の予算では負荷の高いランナー上で足りなかった（cron スイートの
// #10904 を参照）。この延長は堅牢化（hardening）であり、#14191 の修正ではない: #14191 はこれらの
// 待機より手前の docker 起動の停滞で、run 38524609091 job 115744720088 ではサンドボックスイメージが
// ローカルにあったにもかかわらず InteractiveSession.start で 3 回のリトライすべての 90 秒の
// 入力欄表示予算を使い切った。それは integration-tests/ready-prompt-budget.ts の
// readyPromptBudgetMs にあるセルフホスト docker 向けの段階設定で対処されている。
const MODEL_REPLY_SCREEN_TIMEOUT = 120_000;

// Per-case ceiling with slack over a loaded self-hosted docker-leg run
// (~556s): 180s ready prompt + ~110s /about window (its 90s deadline is
// checked only after a trailing 20s waitForScreen) + 2 x ~123s reply waits
// (3s pre-poll sleep, then a 120s deadline) + ~20s of idles, paging, and
// sends. The slack keeps a breach attributable to the wait that overran
// instead of surfacing as a bare vitest timeout. retry: 0 because six cases
// at this ceiling would multiply past the 20-minute no-AK PR gate that runs
// this file, and a genuine break fails at its first waitForScreen either way
// — retrying would only re-burn the same budget.
//
// 日本語
// 1 ケースあたりの上限時間。負荷の高いセルフホスト docker レーンの実測（約 556 秒）に余裕を持たせている:
// 入力欄表示 180 秒 + /about の待ち約 110 秒（90 秒の期限は末尾の 20 秒の waitForScreen の後で
// 初めて判定される）+ 返答待ち約 123 秒 × 2（3 秒の事前スリープの後に 120 秒の期限）+ idle・
// ページ送り・送信に約 20 秒。余裕があることで、上限超過が単なる vitest のタイムアウトとしてではなく、
// 超過した待機の箇所として報告される。retry: 0 なのは、この上限の 6 ケースをリトライすると、
// このファイルを実行する 20 分の no-AK（API キー無し）PR ゲートを超えてしまうためであり、
// 本当に壊れている場合はどのみち最初の waitForScreen で失敗する — リトライしても同じ予算を
// 再び消費するだけである。
const WORKFLOW_CASE_OPTIONS = { timeout: 600_000, retry: 0 };

// OpenTUI's schedule_tool handler is a separate, unwired entry point.
// OpenTUI の schedule_tool ハンドラーは別の入口で、まだ配線されていない（そのため opentui ではスキップする）。
// 【補足】describe.skipIf(条件) は条件が true のとき describe 全体をスキップする vitest の機能。
describe.skipIf(pickE2eRenderer() === 'opentui')(
  'saved workflow slash-command completion',
  () => {
    const usedCaseDirs = new Set<string>();
    let rig: TestRig;
    let server: FakeOpenAIServer | undefined;
    let session: InteractiveSession | undefined;
    let restoreNoProxy: (() => void) | undefined;

    // 【補足】各ケース後にセッション・フェイクサーバーを閉じ、NO_PROXY の一時変更を元に戻し、
    // TestRig の一時ディレクトリを片付ける。
    afterEach(async () => {
      try {
        await session?.close();
      } finally {
        session = undefined;
        await server?.close();
        server = undefined;
        restoreNoProxy?.();
        await rig?.cleanup();
      }
    });

    // 【補足】it.each はテーブル駆動テスト（JUnit の @ParameterizedTest に相当）。各ケースの意味:
    //   1. 部分的失敗（failed: ["fr"]）を報告して正常完了
    //   2. スクリプトが例外を投げて実行失敗（status: failed）
    //   3. 約 3 万文字の大きな結果（モデルへ送る上限を超えるので切り詰められる）
    //   4. モデル経由で起動し、戻り値に Error オブジェクトを含む
    //   5. error と errors 配列で複数のエラーを報告（スタックトレースは送らない）
    //   6. errors に Map、error に Set を使った報告（コレクションの中身も表示される）
    // marker は結果の識別用の文字列、resultDetails は画面とモデル要求の両方に現れるべき文字列。
    // テスト名の $marker は各ケースの marker 値で置換される。
    it.each([
      {
        source: 'slash',
        status: 'completed',
        script:
          'return { marker: "WORKFLOW_PARTIAL_RESULT_12176", failed: ["fr"] };',
        marker: 'WORKFLOW_PARTIAL_RESULT_12176',
      },
      {
        source: 'slash',
        status: 'failed',
        script: 'throw new Error("WORKFLOW_RUN_ERROR_12176");',
        marker: 'WORKFLOW_RUN_ERROR_12176',
      },
      {
        source: 'slash',
        status: 'completed',
        // Exceeds the wire cap while keeping interactive rendering bounded.
        // モデルへ送る際の上限（wire cap）を超えつつ、対話画面の描画量は抑えられる大きさにしている。
        script:
          'return { marker: "WORKFLOW_LARGE_RESULT_12176", rows: "&".repeat(30_000), failed: ["fr"] };',
        marker: 'WORKFLOW_LARGE_RESULT_12176',
        largeResult: true,
      },
      {
        source: 'model',
        status: 'completed',
        script:
          'return { marker: "WORKFLOW_MODEL_RESULT_12176", error: new Error("MODEL_ERROR_REASON_12176") };',
        marker: 'WORKFLOW_MODEL_RESULT_12176',
        resultDetails: ['Error: MODEL_ERROR_REASON_12176'],
      },
      {
        source: 'slash',
        status: 'completed',
        script:
          'const error = new Error("WORKFLOW_VM_ERROR_12176"); return { marker: "WORKFLOW_ERROR_RESULT_12176", failed: ["fr"], errors: [error, new Error("AGENT_B_TIMEOUT_12176"), new Error("AGENT_C_OOM_12176")], error };',
        marker: 'WORKFLOW_ERROR_RESULT_12176',
        reportedError: 'WORKFLOW_VM_ERROR_12176',
        resultDetails: [
          'Error: AGENT_B_TIMEOUT_12176',
          'Error: AGENT_C_OOM_12176',
        ],
      },
      {
        source: 'slash',
        status: 'completed',
        script:
          'return { marker: "WORKFLOW_COLLECTION_RESULT_12176", failed: ["fr"], errors: new Map([["agent-map", new Error("MAP_RATE_LIMIT_12176")]]), error: new Set(["SET_TIMEOUT_12176"]) };',
        marker: 'WORKFLOW_COLLECTION_RESULT_12176',
        resultDetails: [
          'agent-map',
          'Error: MAP_RATE_LIMIT_12176',
          'SET_TIMEOUT_12176',
        ],
      },
    ])('delivers $marker once', WORKFLOW_CASE_OPTIONS, async (testCase) => {
      const isSlash = testCase.source === 'slash';
      rig = new TestRig();
      restoreNoProxy = applyContainerSandboxNoProxy();
      // The marker keeps same-status cases from sharing a directory: the
      // post-merge E2E legs set KEEP_OUTPUT (the no-AK PR gate that runs
      // this file does not), so setup() there would remove the previous
      // case's directory while its CLI is still writing, failing with
      // ENOTEMPTY before the body runs.
      //
      // 日本語
      // marker を名前に含めることで、同じ status のケース同士が同じディレクトリを共有しないようにする:
      // マージ後の E2E レーンは KEEP_OUTPUT を設定する（このファイルを実行する no-AK PR ゲートは
      // 設定しない）ため、そこでは setup() が前のケースの CLI がまだ書き込んでいる最中にその
      // ディレクトリを削除しようとし、テスト本体の実行前に ENOTEMPTY で失敗してしまう。
      await rig.setup(
        `workflow-completion-${testCase.status}-${testCase.marker}`,
        {
          settings: { telemetry: { enabled: false } },
        },
      );
      // sanitizeTestName is lossy, so distinct markers are not by themselves
      // proof of distinct directories; nothing else catches a duplicate or
      // dropped marker before a KEEP_OUTPUT leg hits ENOTEMPTY.
      // sanitizeTestName は情報を失う変換なので、marker が異なるだけではディレクトリが異なる証明に
      // ならない。KEEP_OUTPUT のレーンが ENOTEMPTY に当たる前に、marker の重複や欠落を
      // 検出できるのはここだけである。
      expect(usedCaseDirs.has(rig.testDir!)).toBe(false);
      usedCaseDirs.add(rig.testDir!);
      const qwenHome = join(rig.testDir!, '.qwen-home');
      mkdirSync(qwenHome, { recursive: true });
      writeFileSync(
        join(qwenHome, 'settings.json'),
        JSON.stringify({
          general: { enableAutoUpdate: false },
          tools: { workflowsEnabled: true },
          model: { skipWorkflowUsageWarning: true },
          memory: {
            enableManagedAutoMemory: false,
            enableManagedAutoDream: false,
          },
          ui: { enableFollowupSuggestions: false },
          security: {
            auth: { selectedType: 'openai' },
            folderTrust: { enabled: false },
          },
        }),
      );
      // 【補足】ワークフロー機能を有効にした設定を書き、ケースのスクリプトを
      // .qwen/workflows/report-probe.js として保存する（/report-probe で起動できるようになる）。
      const workflowDir = join(rig.testDir!, '.qwen', 'workflows');
      mkdirSync(workflowDir, { recursive: true });
      writeFileSync(join(workflowDir, 'report-probe.js'), testCase.script);

      // 【補足】フェイクモデルの応答ロジック:
      //   - stream=false の補助リクエストには '{}' を返す
      //   - model 経路で、まだ結果（marker）を受け取っていなければ workflow ツール呼び出しを返す
      //   - 結果を受け取っていれば reply（フォローアップ質問中なら reply_FOLLOWUP）を返す。
      //     slash 経路では <kind>workflow</kind> の通知タグが含まれていることも条件にする
      //   - 条件を満たさなければ 'WORKFLOW_RESULT_MISSING' を返し、画面待ちで失敗させる
      const reply = `MODEL_RECEIVED_WORKFLOW_${testCase.status.toUpperCase()}`;
      server = await startFakeOpenAIServer(({ body }) => {
        if (body['stream'] !== true) return { content: '{}' };
        const messages = JSON.stringify(body['messages']);
        if (!isSlash && !messages.includes(testCase.marker)) {
          return {
            toolCalls: [
              {
                id: 'model-workflow-call',
                type: 'function',
                function: {
                  name: 'workflow',
                  arguments: JSON.stringify({ name: 'report-probe' }),
                },
              },
            ],
          };
        }
        const expectedReply = messages.includes(
          'What did that workflow return?',
        )
          ? `${reply}_FOLLOWUP`
          : reply;
        return {
          content:
            (!isSlash || messages.includes('<kind>workflow</kind>')) &&
            messages.includes(testCase.marker)
              ? expectedReply
              : 'WORKFLOW_RESULT_MISSING',
        };
      }, fakeServerHostOptions());

      session = await InteractiveSession.start({
        cwd: rig.testDir!,
        env: {
          QWEN_HOME: qwenHome,
          QWEN_RUNTIME_DIR: join(rig.testDir!, '.runtime'),
          QWEN_CODE_LANG: 'en',
          QWEN_CODE_DISABLE_WORKFLOWS: '0',
        },
        args: [
          '--auth-type',
          'openai',
          '--openai-api-key',
          'fake-key',
          '--openai-base-url',
          server.baseUrl,
          '--model',
          'fake-model',
          '--approval-mode',
          'yolo',
        ],
      });

      // 【補足】起動確認（/about の描画）の時点ではモデルへのストリーミング要求は 0 件であること。
      // その後ワークフローを起動し、ユーザーが追加入力しなくてもモデルの返答が出るまで待つ。
      await sendAboutUntilRendered(session);
      expect(
        server.requests.filter(({ body }) => body['stream'] === true),
      ).toHaveLength(0);

      await session.idle(500);
      await session.send(
        isSlash ? '/report-probe' : 'Run the saved report-probe workflow.',
      );
      await session.waitForScreen(
        (screen) => screen.includes(reply),
        'model reply based on the workflow completion, without a follow-up prompt',
        MODEL_REPLY_SCREEN_TIMEOUT,
      );
      await session.idle(1_000);

      let screen = await session.screen();
      if (testCase.largeResult) {
        // Ink's virtualized history only exposes the current viewport, not
        // terminal scrollback. Read preceding pages of the long completion.
        // Ink の仮想化された履歴は現在の表示領域しか公開せず、端末のスクロールバックには残らない。
        // そのため長い完了表示の前のページを PageUp で読みに行き、画面テキストを連結していく。
        for (
          let page = 0;
          page < 20 &&
          (!screen.includes(testCase.marker) ||
            !screen.includes('Run ID: wf_') ||
            !screen.includes('Reported failed: ["fr"]'));
          page++
        ) {
          session.pressKey('\x1b[5~'); // PageUp （ページアップ）
          await session.idle(500);
          screen += `\n${await session.screen()}`;
        }
        session.pressKey('\x1b[1;5F'); // Ctrl+End （末尾へ戻る）
        await session.idle(500);
      }
      // 【補足】画面の検証: 「バックグラウンドで開始」という中間表示ではなく完了結果が出ていること、
      // marker・詳細・Run ID・報告された失敗/エラーが表示されていること。
      expect(screen).not.toContain('started in the background');
      expect(screen).toContain(testCase.marker);
      for (const detail of testCase.resultDetails ?? []) {
        expect(screen).toContain(detail);
      }
      if (isSlash) expect(screen).toContain('Run ID: wf_');
      if (isSlash && testCase.status === 'completed') {
        expect(screen).toContain('Reported failed: ["fr"]');
      }
      if (testCase.reportedError) {
        expect(screen).toContain(
          `Reported error: Error: ${testCase.reportedError}`,
        );
      }
      // 【補足】モデル要求の検証。slash 経路は完了通知の 1 回、model 経路はツール呼び出し + 結果の 2 回。
      // slash 経路では <kind>workflow</kind> の通知がちょうど 1 回だけ含まれ（= 二重配信されない）、
      // <status> に完了状態が入る。報告エラーは <reported-failures> 内にスタックトレース（' at '）抜きで入る。
      // 大きな結果は <result> が 25,000 文字以下に切り詰められ、切り詰めの説明と全文の保存先 JSON の
      // パスが添えられ、HTML エンティティ（&amp; 等）の途中で切れていないこと（/&[^;]*$/ に一致しない）を確認する。
      const requests = server.requests.filter(
        ({ body }) => body['stream'] === true,
      );
      expect(requests).toHaveLength(isSlash ? 1 : 2);
      const messages = JSON.stringify(requests.at(-1)!.body['messages']);
      if (isSlash)
        expect(messages).toContain(`<status>${testCase.status}</status>`);
      expect(messages.match(/<kind>workflow<\/kind>/g) ?? []).toHaveLength(
        isSlash ? 1 : 0,
      );
      expect(messages).toContain(testCase.marker);
      if (testCase.reportedError) {
        const reported = messages.match(
          /<reported-failures>([\s\S]*?)<\/reported-failures>/,
        )?.[1];
        expect(reported).toContain(
          `Reported error: Error: ${testCase.reportedError}`,
        );
        expect(reported).not.toContain(' at ');
        expect(reported).toContain(
          'Reported errors: [\\"Error: WORKFLOW_VM_ERROR_12176\\",\\"Error: AGENT_B_TIMEOUT_12176\\",\\"Error: AGENT_C_OOM_12176\\"]',
        );
      }
      for (const detail of testCase.resultDetails ?? []) {
        const payload = isSlash
          ? messages.match(
              /<reported-failures>([\s\S]*?)<\/reported-failures>/,
            )?.[1]
          : messages;
        expect(payload).toContain(detail);
      }
      if (testCase.largeResult) {
        expect(
          messages.match(/<result>([\s\S]*?)<\/result>/)?.[1].length,
        ).toBeLessThanOrEqual(25_000);
        expect(messages).toContain('<result-truncated>');
        expect(messages).toContain(
          'Error, Map, and Set contents are not preserved there',
        );
        expect(messages).toMatch(
          /its resultPreview field keeps the result as bounded display text, shown by \/workflows wf_[a-f0-9]+\./,
        );
        expect(messages).toContain(
          'reported-failure previews may also be truncated',
        );
        expect(messages).toMatch(/[/\\]workflows[/\\]+wf_[a-f0-9]+\.json/);
        expect(messages).toContain(
          '<reported-failures>Reported failed: [\\"fr\\"]</reported-failures>',
        );
        expect(messages.match(/<result>([\s\S]*?)<\/result>/)?.[1]).not.toMatch(
          /&[^;]*$/,
        );
      } else if (isSlash && testCase.status === 'completed') {
        expect(messages).toContain('&quot;failed&quot;:[&quot;fr&quot;]');
      }

      await session.idle(500);
      // 【補足】フォローアップ質問を送り、次のターンの要求にもワークフロー結果が履歴として残っていること、
      // 通知が再送されて重複していないこと（<kind>workflow</kind> の数が増えない）を確認する。
      await session.send('What did that workflow return?');
      await session.waitForScreen(
        (text) => text.includes(`${reply}_FOLLOWUP`),
        'follow-up result',
        MODEL_REPLY_SCREEN_TIMEOUT,
      );
      await session.idle(1_000);
      const followUpRequests = server.requests.filter(
        ({ body }) => body['stream'] === true,
      );
      expect(followUpRequests).toHaveLength(isSlash ? 2 : 3);
      const followUp = JSON.stringify(
        followUpRequests.at(-1)!.body['messages'],
      );
      expect(followUp).toContain(testCase.marker);
      for (const detail of testCase.resultDetails ?? []) {
        const payload = isSlash
          ? followUp.match(
              /<reported-failures>([\s\S]*?)<\/reported-failures>/,
            )?.[1]
          : followUp;
        expect(payload).toContain(detail);
      }
      if (testCase.reportedError) {
        expect(
          followUp.match(
            /<reported-failures>([\s\S]*?)<\/reported-failures>/,
          )?.[1],
        ).toContain(testCase.reportedError);
      }
      if (testCase.largeResult) {
        expect(followUp).toContain('<result-truncated>');
        expect(followUp).toContain(
          'Error, Map, and Set contents are not preserved there',
        );
        expect(followUp).toMatch(
          /its resultPreview field keeps the result as bounded display text, shown by \/workflows wf_[a-f0-9]+\./,
        );
        expect(followUp).toContain(
          '<reported-failures>Reported failed: [\\"fr\\"]</reported-failures>',
        );
      }
      expect(followUp.match(/<kind>workflow<\/kind>/g) ?? []).toHaveLength(
        isSlash ? 1 : 0,
      );
    });
  },
);
