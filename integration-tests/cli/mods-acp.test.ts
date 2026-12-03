/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Mods in ACP sessions, on the built CLI over `--acp`: each session loads its
 * own Mods, hears its session and turn events on either agent loop, calls the
 * model and the store, and sends its log lines to the client as
 * `qwen/notify/session/mod-log`.
 *
 * 日本語
 * ACP セッションでの Mods（ユーザーが書くフックモジュールによる拡張）を、ビルド済み CLI を `--acp` で起動して検証する:
 * 各セッションが自分専用の Mods を読み込み、どちらのエージェントループ（従来 / 共有）でも
 * セッションとターンのイベントを受け取り、モデルとストア（キー値保存）を呼び出し、
 * ログ行を `qwen/notify/session/mod-log` 通知としてクライアントへ送る。
 *
 * 【補足】このファイルの役割: 上記の E2E テスト。Claude 互換プラグイン（`.claude-plugin/plugin.json` + hooks/hooks.json の
 * modules）として Mod を `qwen extensions install` で導入し、ACP クライアント（@agentclientprotocol/sdk の
 * ClientSideConnection）から複数セッションでプロンプトを送り、mod-log 通知の内容で挙動を確認する。
 * `describe.each([false, true])` で従来ループ / 共有ループ（experimental.unifiedAgentLoop）の両方を実行する。
 */

import { execFile, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { ClientSideConnection, ndJsonStream } from '@agentclientprotocol/sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  fakeToolCall,
  startFakeOpenAIServer,
  type FakeOpenAIServer,
} from '../fake-openai-server.js';
import { E2E_MEMORY_SETTINGS_DEFAULTS } from '../e2e-memory-defaults.js';
import { removeScratchDir } from '../scratch-dir.js';

// 【補足】repo はリポジトリのルート、bundle はビルド済み CLI。run は execFile を Promise 化したもの
// （`promisify` はコールバック形式の Node API を Promise を返す関数に変換する）。
// json() は整形した JSON をファイルに書くヘルパー、text() は OpenAI 形式の content をテキストに平坦化する。
const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const bundle = join(repo, 'dist/cli.js');
const run = promisify(execFile);
const json = (file: string, value: unknown) =>
  writeFileSync(file, JSON.stringify(value, null, 2) + '\n');

type Message = { role: string; content?: unknown };
const text = (content: unknown): string =>
  typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.map((part) => (part as { text?: string }).text ?? '').join('\n')
      : '';

describe.each([false, true])('Mods in an ACP session (shared=%s)', (shared) => {
  let server: FakeOpenAIServer | undefined;
  let scratch: string | undefined;

  // 【補足】偽モデルの停止と、一時ディレクトリの削除（removeScratchDir）をテストごとに行う。
  afterEach(async () => {
    await server?.close();
    server = undefined;
    if (scratch) await removeScratchDir(scratch);
    scratch = undefined;
  });

  // 【補足】シナリオの全体像:
  // 1. 一時ディレクトリにワークスペース・HOME・Mod プラグインを用意し、設定で Mods を有効化する。
  // 2. 偽モデルを起動し、プラグインをインストールしてから `qwen --acp` を子プロセスで起動する。
  // 3. 2 セッションで計 3 ターン実行 → 各セッションのログ（start / turn.start / turn.complete の note / end）を確認。
  // 4. 最初のチャンク受信後に Mod が turn.abort でターンを中断 → stopReason=cancelled、ログ「ended aborted」。
  // 5. セッションのトークン上限（sessionTokenLimit）超過 → stopReason=max_tokens、ログ「ended error」。
  // 6. /goal（自動で継続するゴール）実行中にツール呼び出し上限（maxToolCallsPerTurn）を超える → 「ended error」。
  it('runs session-local Mods and reports turn outcomes', async () => {
    scratch = mkdtempSync(join(tmpdir(), 'qwen-mods-acp-'));
    const workspace = join(scratch, 'workspace');
    const home = join(scratch, 'home');
    const qwenHome = join(home, '.qwen');
    const plugin = join(scratch, 'acp-probe');
    for (const directory of [
      workspace,
      qwenHome,
      join(plugin, '.claude-plugin'),
      join(plugin, 'hooks'),
    ])
      mkdirSync(directory, { recursive: true });
    writeFileSync(join(workspace, 'notes.txt'), 'Notes for the second turn.');
    json(join(qwenHome, 'settings.json'), {
      experimental: { mods: true, unifiedAgentLoop: shared },
      general: { enableAutoUpdate: false, chatRecording: true },
      memory: E2E_MEMORY_SETTINGS_DEFAULTS,
      model: {
        skipNextSpeakerCheck: true,
        sessionTokenLimit: 9_000,
        // The Goal scenario's third tool call crosses the cap and ends its
        //
        // 日本語
        // Goal シナリオの 3 回目のツール呼び出しが上限を超え、そのターンはエラーで終わる。
        // turn with an error.
        maxToolCallsPerTurn: 2,
      },
      ui: { enableFollowupSuggestions: false },
      telemetry: { enabled: false },
      security: {
        folderTrust: { enabled: false },
        auth: { selectedType: 'openai' },
      },
    });
    json(join(plugin, '.claude-plugin/plugin.json'), {
      name: 'acp-probe',
      version: '1.0.0',
    });
    json(join(plugin, 'hooks/hooks.json'), { modules: ['./register.js'] });
    // `turns` lives in the module, so each session's worker counts its own.
    // 日本語: `turns` はモジュール内に置かれるので、各セッションのワーカーはそれぞれ自分のターン数を数える。
    // 【補足】以下の文字列が Mod 本体（register.js）。`on(イベント名, ($, e, next) => ...)` でフックを登録する
    // ミドルウェア形式で、`$` は Mod から使える API（ui.log, model.complete, store, turn.abort, session.surfaces など）、
    // `e` はイベント、`next(e)` で後続処理へ渡す。tool.call は ACP では未対応のイベントなので警告ログが出る。
    // turn.complete では、回答で終わったターンなら要約をモデルに依頼し、ストアに保存・取得した値を合わせて返す。
    writeFileSync(
      join(plugin, 'hooks/register.js'),
      `let turns = 0;
      export function register(on) {
        on('tool.call', ($, e, next) => next(e));
        on('session.start', async ($, e, next) => {
          $.ui.log('start ' + e.surface + ' ' + e.isInteractive + ' '
            + JSON.stringify(await $.session.surfaces()));
          return next(e);
        });
        on('turn.start', async ($, e, next) => {
          $.ui.log('turn.start ' + e.text);
          if (e.text === 'Abort after first chunk') {
            await $.model.complete({ model: 'sonnet', prompt: 'Wait for first chunk' });
            await $.turn.abort({ turnId: e.turnId });
          }
          return next(e);
        });
        on('session.end', ($, e, next) => { $.ui.log('end ' + e.reason); return next(e); });
        on('turn.complete', async ($, e, next) => {
          await next(e);
          if (e.reason !== 'answer') return { text: 'ended ' + e.reason };
          const r = await $.model.complete({ model: 'sonnet', prompt: 'Summarize: ' + e.answer });
          await $.store.set('last', e.answer);
          return { text: 'turn ' + ++turns + ': ' + e.answer + ' / '
            + (r.isAnswered ? r.text : r.reason) + ' / ' + (await $.store.get('last')) };
        });
      }`,
    );

    // 【補足】テスト側で外から解決できる Promise（いわゆる deferred）を 2 つ用意する。
    // firstChunk: 中断シナリオで最初のチャンクがクライアントに届いたら解決 → Mod の「Wait for first chunk」呼び出しが返る。
    // heldStream: 偽モデルの応答を保留しておき、後始末時に解放する。
    // 以下のフラグ/カウンターは偽モデルが Goal シナリオの進行状況を記録するためのもの。
    let onFirstChunk!: () => void;
    const firstChunk = new Promise<void>((resolve) => {
      onFirstChunk = resolve;
    });
    let releaseStream!: () => void;
    const heldStream = new Promise<void>((resolve) => {
      releaseStream = resolve;
    });
    let answered = 0;
    const goalSteer = 'Check the fixture during the active Goal';
    let testingGoal = false;
    let automaticGoalStarted = false;
    let goalToolAttempts = 0;
    // 【補足】偽モデルの応答ロジック（最後の user メッセージの内容で分岐）:
    // - Mod からの「Wait for first chunk」→ firstChunk が解決するまで待ってから応答。
    // - Mod からの要約依頼（Summarize: ...）→ 'SUMMARY'。
    // - Goal シナリオ中: steer 前の自動ターンは保留、steer 後は毎回 read_file を呼ばせ上限超過を誘発する。
    // - 中断シナリオ: 1 チャンク目だけ送って残りを保留する。
    // - トークン上限シナリオ: usage で大きなトークン数を報告し、次のターンで上限を超えさせる。
    // - 「Hello two」: まず read_file を呼ばせ、ツール結果の後に回答する。
    // - それ以外: 連番の「Answer N」を返す（stream=false の補助呼び出しには '{}'）。
    server = await startFakeOpenAIServer(async ({ body }) => {
      const messages = (body['messages'] ?? []) as Message[];
      const last = text(
        messages.filter((m) => m.role === 'user').at(-1)?.content,
      );
      if (last === 'Wait for first chunk') {
        await firstChunk;
        return { content: 'Chunk received.' };
      }
      if (last.startsWith('Summarize: ')) return { content: 'SUMMARY' };
      if (testingGoal && body['stream'] === true) {
        if (
          !messages.some((message) => text(message.content).includes(goalSteer))
        ) {
          automaticGoalStarted = true;
          await heldStream;
          return { content: 'Automatic Goal response.' };
        }
        if (++goalToolAttempts > 3)
          return { content: 'Unexpected extra round.' };
        return {
          toolCalls: [
            fakeToolCall('read_file', {}, `goal_read_${goalToolAttempts}`),
          ],
        };
      }
      if (body['stream'] === true && last.includes('Abort after first chunk'))
        return {
          contentChunks: ['Abort marker.', 'This chunk should not arrive.'],
          holdAfterChunks: 1,
          holdUntil: heldStream,
        };
      if (body['stream'] === true && last.includes('Seed token count'))
        return {
          content: 'Token count recorded.',
          usage: {
            prompt_tokens: 15_000,
            completion_tokens: 2,
            total_tokens: 15_002,
          },
        };
      // The second prompt reads a file first: its turn has two responses,
      //
      // 日本語
      // 2 番目のプロンプトは先にファイルを読む。そのターンには応答が 2 回あり、回答は最後の応答のものになる。
      // and the answer is the last one's.
      if (
        body['stream'] === true &&
        last.includes('Hello two') &&
        messages.at(-1)?.role !== 'tool'
      )
        return {
          toolCalls: [
            fakeToolCall(
              'read_file',
              { file_path: join(workspace, 'notes.txt') },
              'call_read',
            ),
          ],
        };
      return body['stream'] === true
        ? { content: `Answer ${++answered}` }
        : { content: '{}' };
    });
    // 【補足】子プロセス用の環境変数。HOME 等を一時ディレクトリに向け、偽モデルへ接続させ、
    // ループの種類を arm（shared）に合わせて環境変数で強制する。
    const env = {
      PATH: process.env['PATH'],
      HOME: home,
      USERPROFILE: home,
      QWEN_HOME: qwenHome,
      QWEN_RUNTIME_DIR: join(scratch, 'runtime'),
      NO_PROXY: 'localhost,127.0.0.1',
      no_proxy: 'localhost,127.0.0.1',
      QWEN_SANDBOX: 'false',
      QWEN_CODE_DISABLE_CRON: '1',
      QWEN_CODE_DISABLE_UPDATE_CHECK: '1',
      QWEN_CODE_ENABLE_UNIFIED_AGENT_LOOP: shared ? '1' : '0',
      OPENAI_API_KEY: 'fixture',
      OPENAI_BASE_URL: server.baseUrl,
      OPENAI_MODEL: 'fixture',
      QWEN_MODEL: 'fixture',
    };
    await run(
      process.execPath,
      [bundle, 'extensions', 'install', plugin, '--consent'],
      { cwd: workspace, env, timeout: 120_000 },
    );

    // 【補足】`qwen --acp` を起動し、標準入出力上の改行区切り JSON（ndJsonStream）で ACP 接続を張る。
    // Node のストリームを Web Streams に変換（toWeb）して SDK に渡している。
    // クライアント側の実装: 中断マーカーのチャンクを受けたら onFirstChunk()、権限要求は常にキャンセル、
    // 拡張通知 qwen/notify/session/mod-log は logs に貯める。
    const child = spawn(process.execPath, [bundle, '--acp'], {
      cwd: workspace,
      stdio: ['pipe', 'pipe', 'pipe'],
      env,
    });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    const logs: Array<{ sessionId: string; plugin: string; text: string }> = [];
    const client = new ClientSideConnection(
      () => ({
        sessionUpdate: async ({ update }) => {
          if (
            update.sessionUpdate === 'agent_message_chunk' &&
            update.content.type === 'text' &&
            update.content.text === 'Abort marker.'
          )
            onFirstChunk();
        },
        requestPermission: async () => ({
          outcome: { outcome: 'cancelled' },
        }),
        extNotification: async (method, params) => {
          if (method === 'qwen/notify/session/mod-log')
            logs.push(params as (typeof logs)[number]);
        },
      }),
      ndJsonStream(
        Writable.toWeb(child.stdin),
        Readable.toWeb(child.stdout) as unknown as ReadableStream<Uint8Array>,
      ),
    );
    // The turn's note: its answer, the model call's and the stored one.
    // 日本語: ターンの note（記録）: その回答、モデル呼び出しの結果、そしてストアに保存された値。
    // 【補足】正規表現の `\\1` は後方参照で、ストアから読んだ値が回答（Answer N）と同じであることを確認する。
    // of() は指定セッションのログだけを「プラグイン名: 本文」の形で取り出す。
    const note = (turn: number) =>
      expect.stringMatching(
        new RegExp(`^acp-probe: turn ${turn}: (Answer \\d+) / SUMMARY / \\1$`),
      );
    const of = (sessionId: string) =>
      logs
        .filter((log) => log.sessionId === sessionId)
        .map((log) => `${log.plugin}: ${log.text}`);
    try {
      await client.initialize({ protocolVersion: 1, clientCapabilities: {} });
      const first = await client.newSession({ cwd: workspace, mcpServers: [] });
      const second = await client.newSession({
        cwd: workspace,
        mcpServers: [],
      });
      for (const [sessionId, prompt] of [
        [first.sessionId, 'Hello one'],
        [first.sessionId, 'Hello two'],
        [second.sessionId, 'Hello three'],
      ]) {
        const response = await client.prompt({
          sessionId,
          prompt: [{ type: 'text', text: prompt }],
        });
        expect(response.stopReason, stderr).toBe('end_turn');
      }
      // `/clear` ends the first session's Mods session without a new start.
      // 日本語: `/clear` は最初のセッションの Mods セッションを終了させ、新たな開始は行わない。
      await client.prompt({
        sessionId: first.sessionId,
        prompt: [{ type: 'text', text: '/clear' }],
      });
      await vi.waitFor(
        () => {
          expect(of(first.sessionId)).toEqual([
            'acp-probe: Hooks for unsupported events will not run: tool.call',
            'acp-probe: start null false []',
            'acp-probe: turn.start Hello one',
            note(1),
            'acp-probe: turn.start Hello two',
            note(2),
            'acp-probe: end clear',
          ]);
          // The second session's worker counts its own turns.
          // 日本語: 2 番目のセッションのワーカーは自分のターンを数える（note は turn 1 から始まる）。
          expect(of(second.sessionId)).toEqual([
            'acp-probe: Hooks for unsupported events will not run: tool.call',
            'acp-probe: start null false []',
            'acp-probe: turn.start Hello three',
            note(1),
          ]);
        },
        { timeout: 30_000, interval: 200 },
      );

      // 【補足】中断シナリオ: Mod が turn.start で最初のチャンクを待ってから turn.abort を呼ぶ。
      const aborted = await client.newSession({
        cwd: workspace,
        mcpServers: [],
      });
      const response = await client.prompt({
        sessionId: aborted.sessionId,
        prompt: [{ type: 'text', text: 'Abort after first chunk' }],
      });
      expect(response.stopReason, stderr).toBe('cancelled');
      await vi.waitFor(
        () =>
          expect(of(aborted.sessionId)).toContain('acp-probe: ended aborted'),
        { timeout: 5_000 },
      );

      // 【補足】トークン上限シナリオ: 1 ターン目で 15,002 トークンを報告し、上限 9,000 を超えた状態で 2 ターン目を送る。
      const limited = await client.newSession({
        cwd: workspace,
        mcpServers: [],
      });
      const firstPrompt = await client.prompt({
        sessionId: limited.sessionId,
        prompt: [{ type: 'text', text: 'Seed token count' }],
      });
      expect(firstPrompt.stopReason, stderr).toBe('end_turn');
      const limitedPrompt = await client.prompt({
        sessionId: limited.sessionId,
        prompt: [{ type: 'text', text: 'Exceed token limit' }],
      });
      expect(limitedPrompt.stopReason, stderr).toBe('max_tokens');
      await vi.waitFor(
        () => expect(of(limited.sessionId)).toContain('acp-probe: ended error'),
        { timeout: 5_000 },
      );

      // 【補足】Goal シナリオ: /goal set で自動継続ターンが始まったら、steer（割り込み指示）を送る。
      // その後のツール呼び出しが 3 回目で上限 2 を超え、ターンがエラーで終わる。
      const goal = await client.newSession({ cwd: workspace, mcpServers: [] });
      const goalPrompt = (text: string) =>
        client.prompt({
          sessionId: goal.sessionId,
          prompt: [{ type: 'text', text }],
        });
      testingGoal = true;
      expect(
        (await goalPrompt('/goal set Review the fixture')).stopReason,
      ).toBe('end_turn');
      await vi.waitFor(() => expect(automaticGoalStarted).toBe(true), {
        timeout: 5_000,
      });
      expect((await goalPrompt(goalSteer)).stopReason, stderr).toBe('end_turn');
      await vi.waitFor(
        () => expect(of(goal.sessionId)).toContain('acp-probe: ended error'),
        { timeout: 5_000 },
      );
      expect(goalToolAttempts).toBe(3);
    } finally {
      // 【補足】保留中の Promise をすべて解放し、子プロセスを SIGTERM で終了させる（5 秒で終わらなければ SIGKILL）。
      onFirstChunk();
      releaseStream();
      if (child.exitCode === null && child.signalCode === null) {
        await new Promise<void>((done) => {
          const timeout = setTimeout(() => child.kill('SIGKILL'), 5_000);
          child.once('close', () => {
            clearTimeout(timeout);
            done();
          });
          child.stdin.end();
          child.kill('SIGTERM');
        });
      }
    }
  }, 180_000);
});
