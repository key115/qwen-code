/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Mod rows through the daemon: the bridge says its Web Shell draws reply
 * rows, so each session's Mods run on the `desktop` surface, a client asks
 * for a reply row over `POST /session/:id/mod-row`, and the Mods' log lines
 * reach the session's event stream as `mod_log`.
 *
 * 日本語
 * daemon 経由の Mod 行（Mod row）: ブリッジは自分の Web Shell が応答の行（reply row）を描画すると
 * 宣言するので、各セッションの Mod は `desktop` サーフェス上で動く。クライアントは
 * `POST /session/:id/mod-row` で応答行を問い合わせ、Mod のログ行は `mod_log` として
 * セッションのイベントストリームに届く。
 */

// 【補足】このファイルの役割: 「Mod」（拡張機能のフックで UI 表示を書き換える仕組み）による
// 行の書き換えを、daemon の `POST /session/:id/mod-row`（SDK の askSessionModRow）経由で検証する結合テスト。
// - クライアント（Web Shell 等）は描画したい行（component と props）を送り、daemon が Mod の
//   'ui.render' フックを実行して書き換え後の props を返す。応答 status の意味:
//   'answered' = 回答あり（props 省略時はそのまま描画してよい）、'unanswered' = 今は回答できない
//   （まだストリーミング中・会話履歴に無い・セッション終了など）、'unhooked' = その行を扱うフックが無い。
// - 結果はセッション内でキャッシュされ、同じ行なら別クライアントにも同じ答えを返す（フックは再実行されない）。
// - 2 つ目以降のテストは Mod 無しでも表示言語（general.displayLanguage）だけで働く組み込みの
//   翻訳行を検証する。翻訳はフェイクモデルへの「into Simplified Chinese」プロンプトで行われる。
// - daemon 起動は ./_daemon-harness.ts、フェイク LLM は ../fake-openai-server.ts、
//   イベント正規化は @qwen-code/sdk/daemon の normalizeDaemonEvent を使う。

import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { normalizeDaemonEvent } from '@qwen-code/sdk/daemon';
import { describe, expect, it } from 'vitest';
import { E2E_MEMORY_SETTINGS_DEFAULTS } from '../e2e-memory-defaults.js';
import { startFakeOpenAIServer } from '../fake-openai-server.js';
import {
  DEFAULT_CLI_BIN,
  spawnDaemon,
  type SpawnedDaemon,
} from './_daemon-harness.js';

// 【補足】run は execFile の Promise 版、json は値を整形 JSON としてファイルに書くヘルパー。
const run = promisify(execFile);
const json = (file: string, value: unknown) =>
  writeFileSync(file, JSON.stringify(value, null, 2) + '\n');

describe('Mod rows through the daemon', () => {
  // 【補足】Mod 付き拡張機能 'row-probe' をインストールし、次を順に検証する:
  // 1. Mod 無効時のセッションでは行は 'unhooked'、不正な行（isFirstOfReply 欠落）は 400 invalid_mod_row
  // 2. 設定 experimental.mods を有効にすると、daemon 再起動なしで「以降の新規セッション」に Mod が効く
  // 3. 応答行は props ごとに 1 回だけフックが実行され（renders カウンター）、別クライアントにも
  //    キャッシュされた同じ答えが返る。props が違えば（isFirstOfReply=false）再実行される
  // 4. 思考（Thinking）行も独立した行として 1 回だけ書き換えられる。Web Shell が描かない
  //    コンポーネント（AbovePrompt）は 'unhooked'
  // 5. Mod の $.ui.log がイベントストリームに mod_log として届き、再読み込みの履歴再生にも含まれる
  // 6. フックが処理中（モデル呼び出しで待機中）の行は、セッションを閉じると 'unanswered' で
  //    打ち切られ、閉じた後の問い合わせは 404
  it("rewrites a reply row once per props and streams the Mods' logs", async ({
    skip,
  }) => {
    skip(process.platform === 'win32', 'requires the POSIX daemon harness');
    const root = mkdtempSync(path.join(tmpdir(), 'qwen-mod-rows-'));
    const workspace = path.join(root, 'workspace');
    const home = path.join(root, 'home');
    const qwenHome = path.join(home, '.qwen');
    const plugin = path.join(root, 'row-probe');
    for (const directory of [
      workspace,
      qwenHome,
      path.join(plugin, '.claude-plugin'),
      path.join(plugin, 'hooks'),
    ])
      mkdirSync(directory, { recursive: true });
    // Mods start off: the settings page turns them on for new sessions.
    // Mod は最初は無効: 設定ページで有効にすると、新しいセッションから適用される。
    // 【補足】ここでは experimental.mods を書かずに起動し、後で setWorkspaceSetting で有効化する。
    json(path.join(qwenHome, 'settings.json'), {
      general: { enableAutoUpdate: false },
      memory: E2E_MEMORY_SETTINGS_DEFAULTS,
      model: { skipNextSpeakerCheck: true },
      ui: { enableFollowupSuggestions: false },
      telemetry: { enabled: false },
      security: {
        folderTrust: { enabled: false },
        auth: { selectedType: 'openai' },
      },
    });
    json(path.join(plugin, '.claude-plugin/plugin.json'), {
      name: 'row-probe',
      version: '1.0.0',
    });
    json(path.join(plugin, 'hooks/hooks.json'), { modules: ['./register.js'] });
    // `renders` counts the hook's runs: an answer from the cache keeps it.
    // `renders` はフックの実行回数を数える: キャッシュからの回答ならこの値は増えない。
    // 【補足】下のテンプレート文字列が Mod 本体（hooks/register.js）のソースで、次のフックを登録する:
    // - session.start: サーフェス名・対話モードかどうか・利用可能サーフェスをログに出す
    // - turn.complete: 'completed N' をログに出す
    // - ui.render（AssistantMessage）: テキスト先頭に 'zh <回数>: ' を付ける。'Answer 2' の場合は
    //   先に $.model.complete を呼んでモデル応答を待つ（＝処理中の行を作るため）
    // - ui.render（Thinking）: 'zh thought <回数>: ' を付ける
    // next(e) は次のハンドラーへ（書き換えた）イベントを渡すミドルウェア形式の呼び出し。
    writeFileSync(
      path.join(plugin, 'hooks/register.js'),
      `let renders = 0;
      let thoughts = 0;
      let turns = 0;
      export function register(on) {
        on('session.start', async ($, e, next) => {
          $.ui.log('start ' + e.surface + ' ' + e.isInteractive + ' '
            + JSON.stringify(await $.session.surfaces()));
          return next(e);
        });
        on('turn.complete', ($, e, next) => {
          $.ui.log('completed ' + ++turns);
          return next(e);
        });
        on('ui.render', { component: 'AssistantMessage' }, async ($, e, next) => {
          if (e.props.text === 'Answer 2') {
            await $.model.complete({ model: 'sonnet', prompt: 'Wait for Mod render', timeoutMs: 25000 });
          }
          return next({ ...e, props: { ...e.props, text: 'zh ' + ++renders + ': ' + e.props.text } });
        });
        on('ui.render', { component: 'Thinking' }, ($, e, next) =>
          next({ ...e, props: { ...e.props, text: 'zh thought ' + ++thoughts + ': ' + e.props.text } }));
      }`,
    );

    // 【補足】フェイクモデルの応答分岐:
    // - 'Wait for Mod render'（Mod の $.model.complete から）: waitingForRewrite を立て、
    //   renderGate が解放されるまで応答を保留する（解放されるのは finally のみ＝実質ずっと待機）
    // - 非ストリーミング要求（補助的な内部呼び出し）: '{}' を返す
    // - 'Produce another reply' を含む: 'Answer 2'、それ以外: 思考 'Plan the answer.' + 'Answer 1'
    let releaseRender!: () => void;
    const renderGate = new Promise<void>((resolve) => {
      releaseRender = resolve;
    });
    let waitingForRewrite = false;
    const fakeModel = await startFakeOpenAIServer(async ({ body }) => {
      const messages = JSON.stringify(body['messages'] ?? []);
      if (messages.includes('Wait for Mod render')) {
        waitingForRewrite = true;
        await renderGate;
        return { content: 'Rewritten answer' };
      }
      if (body['stream'] !== true) return { content: '{}' };
      return messages.includes('Produce another reply')
        ? { content: 'Answer 2' }
        : { reasoningChunks: ['Plan ', 'the answer.'], content: 'Answer 1' };
    });
    const env = {
      HOME: home,
      USERPROFILE: home,
      QWEN_HOME: qwenHome,
      QWEN_SANDBOX: 'false',
      QWEN_CODE_NO_RELAUNCH: 'true',
      QWEN_CODE_DISABLE_UPDATE_CHECK: '1',
      OPENAI_API_KEY: 'fake-key',
      OPENAI_BASE_URL: fakeModel.baseUrl,
      OPENAI_MODEL: 'fake-model',
      QWEN_MODEL: 'fake-model',
      NO_PROXY: '127.0.0.1,localhost',
      no_proxy: '127.0.0.1,localhost',
    };
    let daemon: SpawnedDaemon | undefined;
    try {
      // 【補足】`qwen extensions install <dir> --consent` で row-probe プラグインを一時 HOME に
      // インストールしてから daemon を起動する。
      await run(
        process.execPath,
        [DEFAULT_CLI_BIN, 'extensions', 'install', plugin, '--consent'],
        { cwd: workspace, env: { ...process.env, ...env }, timeout: 120_000 },
      );
      daemon = await spawnDaemon({
        workspaceCwd: workspace,
        bootTimeoutMs: 60_000,
        env,
      });
      const { client } = daemon;
      expect((await client.capabilities()).features).toContain(
        'session_mod_rows',
      );
      const row = (isFirstOfReply: boolean) => ({
        component: 'AssistantMessage',
        props: { text: 'Answer 1', isFirstOfReply },
      });
      const invalidRow = {
        component: 'AssistantMessage',
        props: { text: 'Answer 1' },
      };
      const invalidRowError = {
        status: 400,
        body: { code: 'invalid_mod_row' },
      };
      const before = await client.createOrAttachSession({
        workspaceCwd: workspace,
        sessionScope: 'thread',
      });
      expect(
        await client.askSessionModRow(before.sessionId, row(true), {
          clientId: before.clientId,
        }),
      ).toEqual({ status: 'unhooked' });
      await expect(
        client.askSessionModRow(before.sessionId, invalidRow, {
          clientId: before.clientId,
        }),
      ).rejects.toMatchObject(invalidRowError);
      const changed = await client.setWorkspaceSetting(
        'user',
        'experimental.mods',
        true,
      );
      expect(changed).toMatchObject({ requiresRestart: true });
      // A session started after the change has Mods, with no restart.
      // 設定変更の後に開始したセッションは、再起動なしで Mod を持つ。
      // 【補足】応答の requiresRestart: true は既存セッションには反映されないことを示すが、
      // 新規セッションでは有効になることをここで確かめている。
      const session = await client.createOrAttachSession({
        workspaceCwd: workspace,
        sessionScope: 'thread',
      });
      expect(session.sessionId).not.toBe(before.sessionId);
      const asked = { clientId: session.clientId };
      expect(
        (
          await client.prompt(
            session.sessionId,
            { prompt: [{ type: 'text', text: 'Hello' }] },
            AbortSignal.timeout(60_000),
            session.clientId,
          )
        ).stopReason,
      ).toBe('end_turn');

      const first = {
        status: 'answered',
        props: { text: 'zh 1: Answer 1', isFirstOfReply: true },
      };
      expect(
        await client.askSessionModRow(session.sessionId, row(true), asked),
      ).toEqual(first);
      // The same row from another client is the first answer, not a new run.
      // 別クライアントからの同じ行には最初の答えが返り、フックは再実行されない。
      expect(
        await client.askSessionModRow(session.sessionId, row(true)),
      ).toEqual(first);
      expect(
        await client.askSessionModRow(session.sessionId, row(false), asked),
      ).toEqual({
        status: 'answered',
        props: { text: 'zh 2: Answer 1', isFirstOfReply: false },
      });
      // A thought is a row of its own, answered once for every client.
      // 思考（thought）はそれ自体が 1 つの行で、すべてのクライアントに対して 1 回だけ回答される。
      const thought = {
        component: 'Thinking',
        props: { text: 'Plan the answer.' },
      };
      const rewrittenThought = {
        status: 'answered',
        props: { text: 'zh thought 1: Plan the answer.' },
      };
      expect(
        await client.askSessionModRow(session.sessionId, thought, asked),
      ).toEqual(rewrittenThought);
      expect(await client.askSessionModRow(session.sessionId, thought)).toEqual(
        rewrittenThought,
      );
      // A site the Web Shell does not draw is no row of the session's.
      // Web Shell が描画しない場所はセッションの行ではない（'unhooked'）。
      // 【補足】続くループでは、isFirstOfReply 欠落の応答行や、Thinking に isFirstOfReply を付けた
      // 行など形の不正な行が 400 invalid_mod_row になることを確認する。
      expect(
        await client.askSessionModRow(
          session.sessionId,
          { component: 'AbovePrompt', props: { view: 'prompt' } },
          asked,
        ),
      ).toEqual({ status: 'unhooked' });
      for (const invalid of [
        invalidRow,
        {
          component: 'Thinking',
          props: { text: 'Plan the answer.', isFirstOfReply: true },
        },
      ])
        await expect(
          client.askSessionModRow(session.sessionId, invalid, asked),
        ).rejects.toMatchObject(invalidRowError);

      // 【補足】イベントストリームを最初（lastEventId: 0）から購読し、最初の mod_log
      // （session.start のログ）を 1 件受け取ったら購読を止める。購読処理は裏で走らせ、
      // expect.poll で件数が 1 になるのを待つ。
      const logs: unknown[] = [];
      const done = new AbortController();
      const reading = (async () => {
        for await (const event of client.subscribeEvents(session.sessionId, {
          lastEventId: 0,
          signal: done.signal,
        })) {
          if (event.type !== 'mod_log') continue;
          logs.push(event.data);
          done.abort();
        }
      })().catch(() => {});
      await expect
        .poll(() => logs.length, { timeout: 30_000, interval: 200 })
        .toBe(1);
      done.abort();
      await reading;
      expect(logs).toEqual([
        {
          sessionId: session.sessionId,
          plugin: 'row-probe',
          text: 'start desktop true ["desktop"]',
        },
      ]);

      expect(
        (
          await client.prompt(
            session.sessionId,
            { prompt: [{ type: 'text', text: 'Produce another reply' }] },
            AbortSignal.timeout(60_000),
            session.clientId,
          )
        ).stopReason,
      ).toBe('end_turn');
      // 【補足】2 回目のターン後にセッションを読み込み、履歴再生（compactedReplay + liveJournal）に
      // mod_log（start と completed 1/2）が順に含まれ、正規化した表示行の並びが
      // ユーザー発言・応答・Mod ログの順になっていることを確認する。
      const paged = await client.loadSession(session.sessionId, {
        workspaceCwd: workspace,
        historyPageSize: 200,
      });
      const replay = [
        ...(paged.compactedReplay ?? []),
        ...(paged.liveJournal ?? []),
      ];
      const logEvent = (text: string) => ({
        sessionId: session.sessionId,
        plugin: 'row-probe',
        text,
      });
      expect(
        replay.filter((event) => event.type === 'mod_log').map((e) => e.data),
      ).toEqual([...logs, logEvent('completed 1'), logEvent('completed 2')]);
      const replayLines = replay
        .flatMap((event) => normalizeDaemonEvent(event))
        .flatMap((event) =>
          event.type === 'user.text.delta' ||
          event.type === 'assistant.text.delta' ||
          (event.type === 'status' && event.source === 'mod_log')
            ? [event.text]
            : [],
        );
      expect(
        replayLines.filter(
          (line) => line !== '[Mod row-probe] start desktop true ["desktop"]',
        ),
      ).toEqual([
        'Hello',
        'Answer 1',
        '[Mod row-probe] completed 1',
        'Produce another reply',
        'Answer 2',
        '[Mod row-probe] completed 2',
      ]);
      // The replayed thought is the row the page asked for.
      // 再生された思考は、ページが問い合わせた行（の元テキスト）と同じ。
      expect(
        replay
          .flatMap((event) => normalizeDaemonEvent(event))
          .flatMap((event) =>
            event.type === 'thought.text.delta' ? [event.text] : [],
          )
          .join(''),
      ).toBe(thought.props.text);
      // 【補足】'Answer 2' の行を問い合わせると Mod がモデル呼び出しで待機状態になる
      // （waitingForRewrite が true になるまで待つ）。その間にセッションを閉じると、保留中の
      // 問い合わせは例外ではなく 'unanswered' で完了し、閉じた後の問い合わせは 404 になる。
      // `.then(成功時, 失敗時)` で結果をオブジェクトに包み、どちらで終わったかを比較できるようにしている。
      const pendingRow = client
        .askSessionModRow(
          session.sessionId,
          {
            component: 'AssistantMessage',
            props: { text: 'Answer 2', isFirstOfReply: true },
          },
          asked,
        )
        .then(
          (answer) => ({ answer }),
          (error: unknown) => ({ error }),
        );
      await expect
        .poll(() => waitingForRewrite, { timeout: 10_000 })
        .toBe(true);
      await client.closeSession(session.sessionId, session.clientId);
      expect(await pendingRow).toEqual({ answer: { status: 'unanswered' } });
      await expect(
        client.askSessionModRow(session.sessionId, row(true)),
      ).rejects.toMatchObject({ status: 404 });
    } finally {
      releaseRender();
      await daemon?.dispose();
      await fakeModel.close();
      rmSync(root, { recursive: true, force: true });
    }
  }, 240_000);

  // 【補足】拡張機能も experimental.mods も無しで、表示言語 zh-CN だけを設定したときの
  // 組み込み翻訳行を検証する:
  // 1. 応答のストリーミング中でも、完了済みの思考行は翻訳される。途中までの応答行は 'unanswered'
  // 2. ターン完了後、応答行が翻訳される。会話履歴に無いテキストは 'unanswered'
  // 3. 既に中文の応答はモデル呼び出しなしで 'answered'（props 無し＝そのまま描画）
  // 4. 別クライアントにはセッションのキャッシュから回答され、翻訳呼び出しは増えない
  // 5. ツール呼び出しを挟む応答では、ツールカードの前後 2 つの文章がそれぞれ翻訳され、
  //    insight_ready の JSON 部分を含む途中の切れ端は 'unanswered'
  // 6. セッションを閉じて読み込み直した新しい所有者も、保存された履歴から行を検証・翻訳できる
  //    （キャッシュはメモリ上なので、再読み込み後は翻訳が再実行される）
  it('translates reply and thinking rows with the display language alone', async ({
    skip,
  }) => {
    skip(process.platform === 'win32', 'requires the POSIX daemon harness');
    const root = mkdtempSync(path.join(tmpdir(), 'qwen-mod-rows-'));
    const workspace = path.join(root, 'workspace');
    const home = path.join(root, 'home');
    const qwenHome = path.join(home, '.qwen');
    for (const directory of [workspace, qwenHome])
      mkdirSync(directory, { recursive: true });
    // No extension and no experimental Mods.
    // 拡張機能も実験的な Mod も無し。
    json(path.join(qwenHome, 'settings.json'), {
      general: { enableAutoUpdate: false },
      memory: E2E_MEMORY_SETTINGS_DEFAULTS,
      model: { skipNextSpeakerCheck: true },
      ui: { enableFollowupSuggestions: false },
      telemetry: { enabled: false },
      security: {
        folderTrust: { enabled: false },
        auth: { selectedType: 'openai' },
      },
    });
    // 【補足】フェイクモデルの応答分岐:
    // - 翻訳要求（'into Simplified Chinese' を含む）: 対応する中文を返し translations に記録する。
    //   末尾の '[QWEN_DISPLAY_END]' は翻訳結果の終端マーカー
    //   （packages/cli/src/services/display-translation-mod.ts の END 定数と対応）
    // - 'Inspect the report': 文章 + insight_ready の JSON + 文章と、read_file のツール呼び出しを返し、
    //   ツール開始後に toolGate が解放されるまで保留する。ツール結果が戻った後は '检查完成。'
    // - 'Reply in Chinese': 最初から中文の応答
    // - それ以外: 思考 + 'Answer ' + '1' を 2 断片で返し、1 断片目の後で responseGate まで保留する
    //   （応答ストリーミング中の状態を作るため）
    const translations: string[] = [];
    let releaseResponse!: () => void;
    const responseGate = new Promise<void>((resolve) => {
      releaseResponse = resolve;
    });
    let releaseTool!: () => void;
    const toolGate = new Promise<void>((resolve) => {
      releaseTool = resolve;
    });
    const inspectedFile = path.join(workspace, 'report.txt');
    writeFileSync(inspectedFile, 'Report contents.');
    const insightProse = [
      ['The report is ready.', '报告已就绪。'],
      ['I will check the findings.', '我会检查调查结果。'],
    ] as const;
    const fakeModel = await startFakeOpenAIServer(async ({ body }) => {
      const messages = JSON.stringify(body['messages'] ?? []);
      if (messages.includes('into Simplified Chinese')) {
        const text =
          insightProse.find(([source]) => messages.includes(source))?.[1] ??
          (messages.includes('Plan the answer.') ? '先规划答案。' : '答案一');
        translations.push(text);
        return { content: `${text}\n[QWEN_DISPLAY_END]` };
      }
      if (body['stream'] !== true) return { content: '{}' };
      if (messages.includes('Inspect the report')) {
        if (messages.includes('"role":"tool"'))
          return { content: '检查完成。' };
        const insight = JSON.stringify({
          insight_ready: { path: inspectedFile },
        });
        return {
          content: `${insightProse[0][0]} ${insight} ${insightProse[1][0]}`,
          toolCalls: [
            {
              id: 'inspect-report',
              type: 'function',
              function: {
                name: 'read_file',
                arguments: JSON.stringify({ file_path: inspectedFile }),
              },
            },
          ],
          holdAfterToolStart: true,
          holdUntil: toolGate,
        };
      }
      if (messages.includes('Reply in Chinese'))
        return { content: '已经是中文的回答' };
      return {
        reasoningChunks: ['Plan ', 'the answer.'],
        contentChunks: ['Answer ', '1'],
        holdAfterChunks: 1,
        holdUntil: responseGate,
      };
    });
    const env = {
      HOME: home,
      USERPROFILE: home,
      QWEN_HOME: qwenHome,
      QWEN_SANDBOX: 'false',
      QWEN_CODE_NO_RELAUNCH: 'true',
      QWEN_CODE_DISABLE_UPDATE_CHECK: '1',
      OPENAI_API_KEY: 'fake-key',
      OPENAI_BASE_URL: fakeModel.baseUrl,
      OPENAI_MODEL: 'fake-model',
      QWEN_MODEL: 'fake-model',
      NO_PROXY: '127.0.0.1,localhost',
      no_proxy: '127.0.0.1,localhost',
    };
    let daemon: SpawnedDaemon | undefined;
    try {
      daemon = await spawnDaemon({
        workspaceCwd: workspace,
        bootTimeoutMs: 60_000,
        env,
      });
      const { client } = daemon;
      expect(
        await client.setWorkspaceSetting(
          'user',
          'general.displayLanguage',
          'zh-CN',
        ),
      ).toMatchObject({ requiresRestart: true });
      const session = await client.createOrAttachSession({
        workspaceCwd: workspace,
        sessionScope: 'thread',
      });
      const asked = { clientId: session.clientId };
      const replyStarted = (async () => {
        for await (const event of client.subscribeEvents(session.sessionId, {
          lastEventId: 0,
          signal: AbortSignal.timeout(30_000),
        })) {
          if (
            normalizeDaemonEvent(event).some(
              (update) =>
                update.type === 'assistant.text.delta' &&
                update.text === 'Answer ',
            )
          )
            return;
        }
        throw new Error('Missing the first reply chunk');
      })();
      const prompt = client.prompt(
        session.sessionId,
        { prompt: [{ type: 'text', text: 'Hello' }] },
        AbortSignal.timeout(60_000),
        session.clientId,
      );
      const thought = {
        component: 'Thinking',
        props: { text: 'Plan the answer.' },
      };
      const translatedThought = {
        status: 'answered',
        props: { text: '先规划答案。' },
      };
      try {
        await replyStarted;
        // The main reply is still streaming. Its completed thought is visible
        // and eligible before the completed response has been persisted.
        // メインの応答はまだストリーミング中。完了済みの思考は、完了した応答が永続化される前から
        // 見えていて翻訳の対象になる。
        expect(
          await client.askSessionModRow(session.sessionId, thought, asked),
        ).toEqual(translatedThought);
        expect(
          await client.askSessionModRow(
            session.sessionId,
            {
              component: 'AssistantMessage',
              props: { text: 'Answer ', isFirstOfReply: true },
            },
            asked,
          ),
        ).toEqual({ status: 'unanswered' });
      } finally {
        releaseResponse();
        await prompt.catch(() => {});
      }
      expect((await prompt).stopReason).toBe('end_turn');

      const reply = {
        component: 'AssistantMessage',
        props: { text: 'Answer 1', isFirstOfReply: true },
      };
      expect(
        await client.askSessionModRow(session.sessionId, reply, asked),
      ).toEqual({
        status: 'answered',
        props: { text: '答案一', isFirstOfReply: true },
      });
      expect(
        await client.askSessionModRow(session.sessionId, thought, asked),
      ).toEqual(translatedThought);
      expect(
        await client.askSessionModRow(
          session.sessionId,
          {
            component: 'AssistantMessage',
            props: {
              text: 'Text absent from this transcript.',
              isFirstOfReply: true,
            },
          },
          asked,
        ),
      ).toEqual({ status: 'unanswered' });
      // A reply already in Chinese is drawn as it is, with no model call.
      // 既に中文の応答は、モデルを呼ばずにそのまま描画される。
      expect(
        (
          await client.prompt(
            session.sessionId,
            { prompt: [{ type: 'text', text: 'Reply in Chinese' }] },
            AbortSignal.timeout(60_000),
            session.clientId,
          )
        ).stopReason,
      ).toBe('end_turn');
      expect(
        await client.askSessionModRow(
          session.sessionId,
          {
            component: 'AssistantMessage',
            props: { text: '已经是中文的回答', isFirstOfReply: true },
          },
          asked,
        ),
      ).toEqual({ status: 'answered' });
      // Another client is answered from the session's cache.
      // 別のクライアントにはセッションのキャッシュから回答される。
      // 【補足】loadSession で 2 つ目のクライアントとして接続し（clientId が異なる）、翻訳呼び出しが
      // 思考と応答の 2 回のまま増えていないことを translations で確認する。
      const second = await client.loadSession(session.sessionId, {
        workspaceCwd: workspace,
      });
      expect(second.clientId).not.toBe(session.clientId);
      expect(
        await client.askSessionModRow(session.sessionId, reply, {
          clientId: second.clientId,
        }),
      ).toEqual({
        status: 'answered',
        props: { text: '答案一', isFirstOfReply: true },
      });
      expect(translations).toEqual(['先规划答案。', '答案一']);

      // 【補足】ツールカードの前後にある 2 つの英文がそれぞれ中文に翻訳されることを確かめるヘルパー。
      // `typeof session` は変数 session の型をそのまま引数の型として使う TypeScript の書き方。
      const verifyInsightRows = async ({
        sessionId,
        clientId,
      }: typeof session) => {
        for (const [source, text] of insightProse) {
          expect(
            await client.askSessionModRow(
              sessionId,
              {
                component: 'AssistantMessage',
                props: { text: source, isFirstOfReply: true },
              },
              { clientId },
            ),
          ).toEqual({
            status: 'answered',
            props: { text, isFirstOfReply: true },
          });
        }
      };
      const preparing = (async () => {
        for await (const event of client.subscribeEvents(session.sessionId, {
          lastEventId: 0,
          signal: AbortSignal.timeout(30_000),
        })) {
          if (
            normalizeDaemonEvent(event).some(
              (update) =>
                update.type === 'tool.update' &&
                update.toolCallId === 'inspect-report',
            )
          )
            return;
        }
        throw new Error('Missing the preparing tool card');
      })();
      const toolPrompt = client.prompt(
        session.sessionId,
        { prompt: [{ type: 'text', text: 'Inspect the report' }] },
        AbortSignal.timeout(60_000),
        session.clientId,
      );
      try {
        await preparing;
        // The card closes the assistant block while the tool call is still
        // streaming. Web Shell draws the two prose segments around the card.
        // ツール呼び出しがまだストリーミング中でも、カードがアシスタントのブロックを区切る。
        // Web Shell はカードの前後に 2 つの文章セグメントを描画する。
        await verifyInsightRows(session);
        expect(
          await client.askSessionModRow(
            session.sessionId,
            {
              component: 'AssistantMessage',
              props: { text: 'check the findings.', isFirstOfReply: true },
            },
            asked,
          ),
        ).toEqual({ status: 'unanswered' });
      } finally {
        releaseTool();
        await toolPrompt.catch(() => {});
      }
      expect((await toolPrompt).stopReason).toBe('end_turn');

      // A new live owner can still verify rows from the persisted transcript.
      // 新しいライブ所有者（セッションを読み込み直したクライアント）も、永続化された
      // 会話履歴から行を検証できる。
      // 【補足】最後の translations の検証で、再読み込み後は応答・思考・2 つの文章が再翻訳される
      // （計 8 回）ことを確認している。
      await client.closeSession(session.sessionId, second.clientId);
      const restored = await client.loadSession(session.sessionId, {
        workspaceCwd: workspace,
        historyPageSize: 200,
      });
      expect(
        await client.askSessionModRow(restored.sessionId, reply, {
          clientId: restored.clientId,
        }),
      ).toEqual({
        status: 'answered',
        props: { text: '答案一', isFirstOfReply: true },
      });
      expect(
        await client.askSessionModRow(restored.sessionId, thought, {
          clientId: restored.clientId,
        }),
      ).toEqual(translatedThought);
      await verifyInsightRows(restored);
      expect(translations).toEqual([
        '先规划答案。',
        '答案一',
        '报告已就绪。',
        '我会检查调查结果。',
        '答案一',
        '先规划答案。',
        '报告已就绪。',
        '我会检查调查结果。',
      ]);
    } finally {
      releaseResponse();
      releaseTool();
      await daemon?.dispose();
      await fakeModel.close();
      rmSync(root, { recursive: true, force: true });
    }
  }, 240_000);

  // 【補足】会話記録（chatRecording）を無効にした状態で 2 ターン実行し、2 つ目のプロンプトの
  // 時点まで巻き戻す（rewind）。巻き戻しで消えた応答 'Removed reply.' の行は、翻訳を呼ばずに
  // 'unanswered' になり（取り消し）、残った応答 'Retained reply.' だけが翻訳されることを検証する。
  // ディスクの履歴が無くても、メモリ上の状態から正しく判定できることの確認でもある。
  it('revokes removed translation rows when rewinding without chat recording', async ({
    skip,
  }) => {
    skip(process.platform === 'win32', 'requires the POSIX daemon harness');
    const root = mkdtempSync(path.join(tmpdir(), 'qwen-mod-row-rewind-'));
    const workspace = path.join(root, 'workspace');
    const home = path.join(root, 'home');
    const qwenHome = path.join(home, '.qwen');
    mkdirSync(workspace, { recursive: true });
    mkdirSync(qwenHome, { recursive: true });
    json(path.join(qwenHome, 'settings.json'), {
      general: {
        enableAutoUpdate: false,
        chatRecording: false,
        displayLanguage: 'zh-CN',
      },
      memory: E2E_MEMORY_SETTINGS_DEFAULTS,
      model: { skipNextSpeakerCheck: true },
      ui: { enableFollowupSuggestions: false },
      telemetry: { enabled: false },
      security: {
        folderTrust: { enabled: false },
        auth: { selectedType: 'openai' },
      },
    });
    let translationCalls = 0;
    const fakeModel = await startFakeOpenAIServer(async ({ body }) => {
      const messages = JSON.stringify(body['messages'] ?? []);
      if (messages.includes('into Simplified Chinese')) {
        translationCalls++;
        return { content: '译文。\n[QWEN_DISPLAY_END]' };
      }
      if (body['stream'] !== true) return { content: '{}' };
      return {
        content: messages.includes('Second question.')
          ? 'Removed reply.'
          : 'Retained reply.',
      };
    });
    let daemon: SpawnedDaemon | undefined;
    try {
      daemon = await spawnDaemon({
        workspaceCwd: workspace,
        env: {
          HOME: home,
          USERPROFILE: home,
          QWEN_HOME: qwenHome,
          QWEN_SANDBOX: 'false',
          QWEN_CODE_NO_RELAUNCH: 'true',
          OPENAI_API_KEY: 'fake-key',
          OPENAI_BASE_URL: fakeModel.baseUrl,
          OPENAI_MODEL: 'fake-model',
          QWEN_MODEL: 'fake-model',
          NO_PROXY: '127.0.0.1,localhost',
          no_proxy: '127.0.0.1,localhost',
        },
      });
      const { client } = daemon;
      const { sessionId, clientId } = await client.createOrAttachSession({
        workspaceCwd: workspace,
        sessionScope: 'thread',
      });
      for (const text of ['First question.', 'Second question.']) {
        const result = await client.prompt(
          sessionId,
          { prompt: [{ type: 'text', text }] },
          AbortSignal.timeout(30_000),
          clientId,
        );
        expect(result.stopReason).toBe('end_turn');
      }
      const { snapshots } = await client.getRewindSnapshots(sessionId);
      expect(snapshots).toHaveLength(2);
      await expect(
        client.rewindSession(sessionId, snapshots[1].promptId, {
          clientId,
          rewindFiles: false,
        }),
      ).resolves.toMatchObject({ rewound: true });

      const ask = (text: string) =>
        client.askSessionModRow(
          sessionId,
          {
            component: 'AssistantMessage',
            props: { text, isFirstOfReply: true },
          },
          { clientId },
        );
      await expect(ask('Removed reply.')).resolves.toEqual({
        status: 'unanswered',
      });
      expect(translationCalls).toBe(0);
      await expect(ask('Retained reply.')).resolves.toMatchObject({
        status: 'answered',
        props: { text: '译文。' },
      });
      expect(translationCalls).toBe(1);
    } finally {
      await daemon?.dispose();
      await fakeModel.close();
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);
});
