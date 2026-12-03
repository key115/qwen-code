/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * qwen-live M1 — one full call, end to end, against real subprocesses:
 * a real `qwen serve` (model side backed by the fake OpenAI server), the
 * real `qwen-live` daemon binary, a fake DashScope realtime endpoint, and
 * a protocol-v9 FakeHost.
 *
 *   a. the discovery file exists with the documented fields;
 *   b. FakeHost connect → hello → host.welcome;
 *   c. `toggle` opens the realtime connection (auth header + model query),
 *      sends session.update with the default 16-tool surface, and the call
 *      reaches `listening`;
 *   d. direct-answer path: Host input audio frames reach the provider as
 *      input_audio_buffer.append, provider output audio reaches the Host as
 *      bare PCM frames;
 *   e. handoff path: a handoff function call lands on the real serve daemon
 *      as a prompt; the receipt (function_call_output), the [COMPLETE]
 *      context injection, and the [SPEAK_TO_USER] + response.create speech
 *      request all arrive on the provider socket in order;
 *   f. SIGTERM removes the discovery file.
 *
 * 日本語
 * qwen-live M1 — 本物の子プロセスを相手にした、1 回の通話の端から端まで（E2E）のテスト。
 * 相手は本物の `qwen serve`（モデル側は偽 OpenAI サーバー）、本物の `qwen-live` デーモン、
 * 偽の DashScope リアルタイムエンドポイント、プロトコル v9 の FakeHost。
 *
 *   a. discovery ファイルが、仕様どおりのフィールドを持って存在する。
 *   b. FakeHost の接続 → hello → host.welcome が成立する。
 *   c. `toggle` でリアルタイム接続が開き（認証ヘッダーとクエリの model を確認）、既定の
 *      16 個のツールを含む session.update が送られ、通話が `listening` 状態になる。
 *   d. 直接応答の経路: ホストの入力音声フレームが input_audio_buffer.append として
 *      プロバイダーに届き、プロバイダーの出力音声がヘッダー無しの PCM フレームとしてホストに届く。
 *   e. 作業引き渡し（handoff）の経路: handoff の関数呼び出しが本物の serve デーモンに
 *      プロンプトとして届く。受領通知（function_call_output）、[COMPLETE] のコンテキスト注入、
 *      [SPEAK_TO_USER] + response.create による発話要求が、この順でプロバイダーのソケットに届く。
 *   f. SIGTERM で discovery ファイルが削除される。
 *
 * 【補足】このファイルの役割: 音声アシスタント qwen-live の基本経路を一通り確認する最初のテスト。
 * 「handoff」は、音声 LLM（DashScope の omni realtime モデル）が自分では処理できない
 * コーディング作業を、qwen serve 上の Qwen Code エージェントに依頼する仕組み。
 * 各 it は前の it の状態（接続 conn や callEpoch）を引き継ぐので、順番に実行される前提。
 * テスト環境の組み立ては qwen-live-harness.ts の bootLiveStack を参照。
 */

import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  contextTextOf,
  functionCallOutputOf,
  type FakeDashScopeConnection,
} from './fake-dashscope-server.js';
import {
  bootLiveStack,
  liveDiscoveryPath,
  QWEN_LIVE_API_KEY,
  QWEN_LIVE_REALTIME_MODEL,
  type LiveStack,
} from './qwen-live-harness.js';

// Windows: the harness relies on POSIX process semantics (SIGTERM shutdown
// path is part of scenario f). Container sandboxes: the serve daemon's ACP
// child cannot reach the host-loopback fake OpenAI server (same skip as
// qwen-serve-streaming.test.ts).
//
// 日本語
// Windows: このハーネスは POSIX のプロセスの振る舞いに依存する（SIGTERM による終了経路は
// シナリオ f の一部）。コンテナのサンドボックス: serve デーモンの ACP 子プロセスから、
// ホストのループバックで動く偽 OpenAI サーバーに到達できない（qwen-serve-streaming.test.ts と同じ理由でスキップ）。
const SKIP =
  process.platform === 'win32' ||
  Boolean(
    process.env['QWEN_SANDBOX'] &&
      process.env['QWEN_SANDBOX'].toLowerCase() !== 'false',
  );
const describeE2E = SKIP ? describe.skip : describe;

// 【補足】通話開始時に音声 LLM へ登録されるべきツール名の一覧（ソート済み）。
// デーモン側でツールを追加・削除したらここも更新が必要（意図しない増減の検出が目的）。
const EXPECTED_TOOL_NAMES = [
  'appshot',
  'cancel_proactive_task',
  'create_live_narration',
  'create_proactive_monitor',
  'create_proactive_timer',
  'handoff',
  'list_proactive_tasks',
  'omnibio',
  'omniretrieve',
  'remain_silent',
  'respond_permission',
  'session_create',
  'session_list',
  'session_monitor',
  'session_stop',
  'update_proactive_task',
];

describeE2E('qwen-live M1 — end-to-end voice call', () => {
  let stack: LiveStack;
  let conn: FakeDashScopeConnection;
  let callEpoch = 0;

  // 【補足】全テストで共有する環境を 1 回だけ起動する（子プロセスを多数起動するので最大 180 秒）。
  // 偽 OpenAI は常に固定テキスト「m1 backend turn complete」を返すので、handoff した作業の
  // 結果としてこの文字列が音声 LLM 側に戻ってくるかを後で検証できる。
  beforeAll(async () => {
    stack = await bootLiveStack({
      makeOpenAIHandler: () => () => ({
        content: 'm1 backend turn complete',
      }),
    });
  }, 180_000);

  afterAll(async () => {
    await stack?.dispose();
  }, 60_000);

  // 【補足】シナリオ a: デスクトップアプリが接続先を見つけるための daemon.json の中身を検証。
  // URL・PID が実際の起動結果と一致し、トークンとノンスが空でない（ノンスは 16〜256 文字の URL 安全文字）こと。
  it('publishes a discovery record with the documented fields', async () => {
    const record = JSON.parse(
      await readFile(liveDiscoveryPath(stack.discoveryDir), 'utf8'),
    ) as Record<string, unknown>;
    expect(record['url']).toBe(stack.live.url);
    expect(typeof record['token']).toBe('string');
    expect(String(record['token']).length).toBeGreaterThan(0);
    expect(record['protocolVersion']).toBe(9);
    expect(record['pid']).toBe(stack.live.proc.pid);
    expect(String(record['instanceNonce'])).toMatch(/^[A-Za-z0-9_-]{16,256}$/);
  });

  // 【補足】シナリオ b: bootLiveStack 内の host.connect() で受け取った host.welcome を検証。
  // 待機中（idle）で利用可能、かつ記憶（memory）機能の既定設定が含まれていること。
  it('answers host.hello with host.welcome', () => {
    const welcome = stack.host.states.find(
      (entry) => entry.type === 'host.welcome',
    );
    expect(welcome).toBeDefined();
    expect(Number.isInteger(welcome!.epoch)).toBe(true);
    expect(welcome!.status['available']).toBe(true);
    expect(welcome!.status['state']).toBe('idle');
    expect(
      stack.host.messages.find((entry) => entry['type'] === 'host.welcome')?.[
        'memory'
      ],
    ).toMatchObject({
      enabled: true,
      visualEnabled: false,
      libraryId: 'default',
      model: 'qwen3.7-plus',
      locked: false,
    });
  });

  // 【補足】シナリオ c: 通話開始。デーモンが音声 LLM に接続する際の認証・モデル指定・URL と、
  // 最初に送る session.update（ツール一覧とシステム指示 instructions）を検証する。
  // instructions には記憶由来の各セクション（<user_profile> 等）のタグが含まれるべき。
  // 最後に listening 状態になったときのエポックを callEpoch に保存し、後続の音声送信で使う。
  it('toggle connects to the realtime provider and reaches listening', async () => {
    const stateIndex = stack.host.states.length;
    const connection = stack.fakeDash.waitForConnection(20_000);
    stack.host.action('toggle');
    conn = await connection;

    expect(conn.authorization).toBe(`Bearer ${QWEN_LIVE_API_KEY}`);
    expect(conn.model).toBe(QWEN_LIVE_REALTIME_MODEL);
    expect(conn.requestUrl).toContain('/api-ws/v1/realtime');

    const update = await stack.fakeDash.waitForMessage(
      (message) => message['type'] === 'session.update',
      { timeoutMs: 10_000, description: 'session.update' },
    );
    const session = update['session'] as Record<string, unknown>;
    const tools = session['tools'] as Array<{
      type: string;
      function: { name: string };
    }>;
    expect(tools.map((tool) => tool.function.name).sort()).toEqual(
      EXPECTED_TOOL_NAMES,
    );
    expect(typeof session['instructions']).toBe('string');
    expect(String(session['instructions']).length).toBeGreaterThan(0);
    for (const section of [
      'user_profile',
      'recent',
      'retrieved',
      'personalized_user_memories',
    ]) {
      expect(String(session['instructions'])).toContain(`<${section}>`);
    }

    const listening = await stack.host.waitForState(
      (entry) => entry.status['state'] === 'listening',
      { timeoutMs: 20_000, fromIndex: stateIndex },
    );
    callEpoch = listening.epoch;
    expect(callEpoch).toBeGreaterThan(0);
  });

  // 【補足】シナリオ d: 音声の中継をバイト単位で検証する。
  //   上り: 規則的なパターンで埋めた PCM をホストから送り、プロバイダー側に base64 で
  //         同じバイト列が届くこと。
  //   下り: プロバイダーから別パターンの音声を返し、ホストにヘッダーを除いた同じバイト列が届くこと。
  // 送信前に inbox / audioFrames の長さを控え、fromIndex で「送信後に来たもの」だけを待つ。
  it('routes Host input audio up and provider output audio down', async () => {
    const pcmIn = Buffer.alloc(3_200);
    for (let i = 0; i < pcmIn.length; i++) pcmIn[i] = i % 251;
    const inboxIndex = stack.fakeDash.inbox.length;
    stack.host.sendAudio(callEpoch, pcmIn);
    const append = await stack.fakeDash.waitForMessage(
      (message) => message['type'] === 'input_audio_buffer.append',
      { fromIndex: inboxIndex, description: 'input_audio_buffer.append' },
    );
    expect(Buffer.from(String(append['audio']), 'base64').equals(pcmIn)).toBe(
      true,
    );

    const pcmOut = Buffer.alloc(4_800);
    for (let i = 0; i < pcmOut.length; i++) pcmOut[i] = (i * 7) % 253;
    const framesBefore = stack.host.audioFrames.length;
    conn.respondWithAudio(pcmOut);
    const frame = await stack.host.waitForAudioFrame({
      fromIndex: framesBefore,
    });
    expect(frame.equals(pcmOut)).toBe(true);
  });

  // 【補足】シナリオ e: handoff の往復。音声 LLM が handoff ツールを呼ぶよう予約し、ユーザーの
  // 発話を模擬すると、デーモンが response.create を送った時点で予約した関数呼び出しが返る。
  // その後、受領通知 → serve への依頼到達 → [COMPLETE] 注入 → [SPEAK_TO_USER] 発話要求、
  // の順に起こることを確認する。
  it('hands off to the real serve daemon and injects the result back', async () => {
    const inboxIndex = stack.fakeDash.inbox.length;
    conn.queueFunctionCall({
      name: 'handoff',
      argumentsJson: '{"task":"fix the failing test"}',
      callId: 'call-1',
    });
    conn.speakTranscript('fix the failing test');

    // Receipt: the handoff was admitted by qwen serve.
    // 受領通知: handoff が qwen serve に受け付けられた（ツール結果として status=accepted と job ID が返る）。
    const receiptMessage = await stack.fakeDash.waitForMessage(
      (message) => functionCallOutputOf(message)?.callId === 'call-1',
      {
        timeoutMs: 30_000,
        fromIndex: inboxIndex,
        description: 'the handoff function_call_output receipt',
      },
    );
    const receipt = JSON.parse(
      functionCallOutputOf(receiptMessage)!.output,
    ) as Record<string, unknown>;
    expect(receipt['status']).toBe('accepted');
    expect(receipt['job']).toBe('job_1');

    // The real serve daemon received the prompt (model side = fake OpenAI).
    // 本物の serve デーモンがプロンプトを受け取った（そのモデル側＝偽 OpenAI へのリクエストに依頼文が含まれる）。
    // 【補足】expect.poll は条件が満たされるまで値を繰り返し評価するアサーション（ポーリング待機）。
    await expect
      .poll(
        () =>
          stack.fakeOpenAI.requests.some((request) =>
            JSON.stringify(request.body['messages'] ?? []).includes(
              'fix the failing test',
            ),
          ),
        { timeout: 30_000 },
      )
      .toBe(true);

    // The turn's conclusion flows back as a silent [COMPLETE] context item…
    // ターンの結論が、読み上げない（silent）[COMPLETE] コンテキスト項目として戻ってくる…
    // 【補足】本文は [BACKEND] で始まり、偽 OpenAI の応答文を含み、受領通知より後に届くこと。
    const completeMessage = await stack.fakeDash.waitForMessage(
      (message) => {
        const text = contextTextOf(message);
        return text !== undefined && text.includes('[COMPLETE job_1]');
      },
      {
        timeoutMs: 30_000,
        fromIndex: inboxIndex,
        description: 'the [COMPLETE job_1] context injection',
      },
    );
    const completeText = contextTextOf(completeMessage)!;
    expect(completeText).toMatch(/^\[BACKEND\] /);
    expect(completeText).toContain('m1 backend turn complete');
    expect(stack.fakeDash.inbox.indexOf(receiptMessage)).toBeLessThan(
      stack.fakeDash.inbox.indexOf(completeMessage),
    );

    // …and as a spoken line: a [SPEAK_TO_USER] item followed by
    // response.create (speakToUser wire shape in realtime-session.ts).
    // …さらに発話としても戻る: [SPEAK_TO_USER] 項目の後に response.create が続く
    // （realtime-session.ts の speakToUser の送信形式）。
    // 【補足】ユーザーに読み上げる文は自然言語で「作業が終わった」ことを伝え、内部 ID（job_1）は含めない。
    const speakMessage = await stack.fakeDash.waitForMessage(
      (message) => {
        const text = contextTextOf(message);
        return text !== undefined && text.startsWith('[SPEAK_TO_USER] ');
      },
      {
        timeoutMs: 15_000,
        fromIndex: inboxIndex,
        description: 'the [SPEAK_TO_USER] speech request item',
      },
    );
    expect(contextTextOf(speakMessage)).toContain(
      'task to fix the failing test finished',
    );
    expect(contextTextOf(speakMessage)).not.toContain('job_1');
    const speakIndex = stack.fakeDash.inbox.indexOf(speakMessage);
    await stack.fakeDash.waitForMessage(
      (message) => message['type'] === 'response.create',
      {
        timeoutMs: 15_000,
        fromIndex: speakIndex,
        description: 'the response.create following [SPEAK_TO_USER]',
      },
    );
  });

  // 【補足】シナリオ f: 正常終了時に discovery ファイルを消すこと（消さないと、デスクトップアプリが
  // 既に居ないデーモンに接続しようとしてしまう）。
  it('removes the discovery file on SIGTERM', async () => {
    const discoveryFile = liveDiscoveryPath(stack.discoveryDir);
    expect(existsSync(discoveryFile)).toBe(true);
    await stack.live.dispose(); // SIGTERM → graceful stop （SIGTERM を送って正常に停止させる）
    expect(existsSync(discoveryFile)).toBe(false);
  });
});
