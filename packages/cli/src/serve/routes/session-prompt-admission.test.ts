/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./session-prompt-admission.ts の単体テスト。
// 対象の 2 関数は ./session.ts の `POST /session/:id/prompt` ルートと
// ../server/pr-watch-deps.ts（PR 監視からのプロセス内プロンプト投入）から呼ばれる。
//  - classifyPromptRequest(): リクエストボディから封筒フィールドと分類用 _meta マーカーを取り除き、
//    チャネルワーカーの認可トークンなど「信頼できる呼び出し元」のマーカーだけを分類として採用する。
//    偽装されたマーカーで権限を得られない（なりすまし防止）ことを多数のパターンで検証する。
//  - admitSessionPrompt(): 冪等性キーでの重複排除、ブリッジへのキュー投入、チャネル配信認可の
//    発行と取り消し（猶予時間付き）、/review などの PR バインディングのバックフィルを検証する。
// ACP ブリッジは fakeRuntime() の偽物で、PR バックフィルは vi.mock でスタブ化している。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】PR バインディングのバックフィル（プロンプトの /review 7 などから PR をセッションに紐づける処理）を
// 何もしないスタブに置き換え、「呼ばれたか・どの引数で呼ばれたか」だけを検証する。
vi.mock('./session-pr-backfill.js', () => ({
  bindSessionPrsFromPromptCommand: vi.fn(async () => undefined),
}));

import {
  CHANNEL_PROMPT_META_KEY,
  CHANNEL_WORKFLOW_ORIGIN_META_KEY,
  DAEMON_PROMPT_DISPLAY_TEXT_META_KEY,
  DAEMON_SUBMITTED_PROMPT_META_KEY,
  DAEMON_USER_PROMPT_META_KEY,
  SUBMITTED_PROMPT_META_KEY,
} from '@qwen-code/acp-bridge/bridgeTypes';
import {
  CHANNEL_BOUND_RELAY_META_KEY,
  CHANNEL_WORKER_PROMPT_AUTHORIZATION_META_KEY,
  registerChannelWorkerPromptAuthorization,
  revokeChannelWorkerPromptAuthorization,
} from '../channel-worker-prompt-authorization.js';
import { CHANNEL_DELIVERY_IPC_TIMEOUT_MS } from '../../runtime/channel-delivery-ipc.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import type { SessionArchiveCoordinator } from '../server/session-archive.js';
import { bindSessionPrsFromPromptCommand } from './session-pr-backfill.js';
import {
  PROMPT_IDEMPOTENCY_KEY_MAX_LENGTH,
  admitSessionPrompt,
  classifyPromptRequest,
  type SessionPromptClassification,
} from './session-prompt-admission.js';

// 【補足】vi.mocked() は型だけをモック関数型に変える補助（実行時は同じ関数）。
// これで mockBind.mockClear() などのモック API を型安全に呼べる。
const mockBind = vi.mocked(bindSessionPrsFromPromptCommand);

// 【補足】ブリッジの sendPrompt のシグネチャ。context には promptId と、受け付け（admission）が
// 確定した時点で呼ばれる onPromptAdmitted コールバックなどが入る。
// `{ ... } & Record<string, unknown>` は交差型（両方の型を満たす型）で、既知のキー以外も許容する。
type SendPrompt = (
  sessionId: string,
  request: unknown,
  signal: AbortSignal | undefined,
  context: { promptId: string; onPromptAdmitted?: () => void } & Record<
    string,
    unknown
  >,
) => Promise<unknown>;

/** The cursor every fake bridge reports; tests move it to see a fresh read. （すべての偽ブリッジが報告するイベントカーソル。テストはこれを動かして、値が毎回読み直されることを確かめる） */
const lastEventId = { value: 41 };

/** A runtime whose bridge admits every prompt and settles it on demand. （ブリッジがすべてのプロンプトを受け付け、テストの要求に応じて完了させるランタイム） */
// 【補足】既定の sendPrompt は呼び出しを calls に記録し、即座に onPromptAdmitted() を呼んで
// 「受け付け済み」にした後、未解決の Promise を返す。その resolve/reject を settle 配列に貯めるので、
// テストは settle[i].resolve()/reject() でターンの完了・失敗を任意のタイミングで起こせる。
// overrides.sendPrompt で失敗する sendPrompt などに差し替えられる。
function fakeRuntime(
  overrides: { trusted?: boolean; sendPrompt?: SendPrompt } = {},
) {
  const calls: Array<{
    sessionId: string;
    request: unknown;
    context: Record<string, unknown>;
  }> = [];
  const settle: Array<{ resolve: () => void; reject: (e: unknown) => void }> =
    [];
  const sendPrompt: SendPrompt =
    overrides.sendPrompt ??
    ((sessionId, request, _signal, context) => {
      calls.push({ sessionId, request, context });
      context.onPromptAdmitted?.();
      return new Promise<void>((resolve, reject) => {
        settle.push({ resolve, reject });
      });
    });
  const runtime = {
    workspaceCwd: '/ws',
    primary: true,
    trusted: overrides.trusted ?? true,
    bridge: {
      sendPrompt,
      getSessionLastEventId: () => lastEventId.value,
      getSessionEventEpoch: () => 'epoch-1',
    },
  } as unknown as WorkspaceRuntime;
  return { runtime, calls, settle };
}

// 【補足】admitSessionPrompt の依存。アーカイブ調整役は使われないので空オブジェクトで足りる。
const deps = {
  archiveCoordinator: {} as SessionArchiveCoordinator,
};

// 【補足】チャネル由来でもマーカー付きでもない「普通のクライアント」の分類。
const plain: SessionPromptClassification = {
  channelPrompt: false,
  requestedChannelPrompt: false,
};

let nextSession = 0;
/** A fresh session id per test: the idempotency ring is module state. （テストごとに新しいセッション ID を使う: 冪等性リングはモジュールレベルの状態なのでテスト間で共有されてしまうため） */
const freshSessionId = () => `admission-test-${(nextSession += 1)}`;

const reviewPrompt = [{ type: 'text', text: '/review 7' }];

// 【補足】毎テスト、バックフィルの呼び出し履歴とイベントカーソルを初期値に戻す。
beforeEach(() => {
  mockBind.mockClear();
  lastEventId.value = 41;
});

// 【補足】classifyPromptRequest の分類規則の検証。
// 主なマーカー（_meta のキー）:
//  - CHANNEL_PROMPT_META_KEY: チャネル（Telegram/DingTalk 等）経由のターンであることを示す
//  - CHANNEL_WORKER_PROMPT_AUTHORIZATION_META_KEY: チャネルワーカーの認可トークン
//  - CHANNEL_BOUND_RELAY_META_KEY: ワークスペースをまたぐバインド済み配信のリレーであること
//  - DAEMON_PROMPT_DISPLAY_TEXT_META_KEY: 表示用テキスト（認可済みワーカーのみ採用）
//  - SUBMITTED_PROMPT_META_KEY: 通常クライアントが入力した元テキスト（通常クライアントのみ採用）
// registerChannelWorkerPromptAuthorization(token, cwd) で「そのワークスペース用に登録済みのトークン」を作る。
describe('classifyPromptRequest', () => {
  const runtime = { workspaceCwd: '/ws', primary: true, trusted: true };
  const workflowOrigin = {
    channelName: 'telegram',
    chatId: 'launch-chat',
    senderId: 'launch-user',
    threadId: 'launch-thread',
    userInitiated: true,
    backgroundWorkflowBlocked: true,
  };
  // 【補足】トークン登録はモジュールレベルの状態なので、テストごとに取り消して影響を残さない。
  afterEach(() => {
    revokeChannelWorkerPromptAuthorization('worker-token');
  });

  // 【補足】ブリッジへ転送するボディから、封筒フィールド（deadlineMs, delivery, idempotencyKey）と
  // すべての分類マーカーが取り除かれ、無関係な _meta（kept）だけが残ることを検証する。
  // マーカーがブリッジ（ACP 子プロセス）まで届くと、そこで偽装の余地が生まれるため。
  it('strips the envelope fields and every marker from the forwarded body', () => {
    const { forwardedBody } = classifyPromptRequest(
      {
        prompt: [],
        deadlineMs: 5,
        delivery: {},
        idempotencyKey: 'k',
        _meta: {
          [CHANNEL_PROMPT_META_KEY]: true,
          [CHANNEL_WORKFLOW_ORIGIN_META_KEY]: workflowOrigin,
          [CHANNEL_BOUND_RELAY_META_KEY]: true,
          [CHANNEL_WORKER_PROMPT_AUTHORIZATION_META_KEY]: 'forged',
          [DAEMON_PROMPT_DISPLAY_TEXT_META_KEY]: 'shown',
          [SUBMITTED_PROMPT_META_KEY]: 'typed',
          [DAEMON_SUBMITTED_PROMPT_META_KEY]: 'typed',
          [DAEMON_USER_PROMPT_META_KEY]: false,
          kept: 1,
        },
      },
      runtime,
    );
    expect(forwardedBody).toEqual({ prompt: [], _meta: { kept: 1 } });
  });

  // 【補足】チャネルマーカーがあっても、ワーカー認可トークンが未登録（偽造）なら channelPrompt は false。
  // ただし「マーカーを付けてきた」事実は requestedChannelPrompt: true として残す
  // （PR バックフィルを止める判定に使う）。
  it('gives a channel marker without the worker credential no classification', () => {
    const { classification } = classifyPromptRequest(
      {
        _meta: {
          [CHANNEL_PROMPT_META_KEY]: true,
          [CHANNEL_WORKFLOW_ORIGIN_META_KEY]: workflowOrigin,
          [CHANNEL_WORKER_PROMPT_AUTHORIZATION_META_KEY]: 'forged',
        },
      },
      runtime,
    );
    expect(classification).toEqual({
      channelPrompt: false,
      requestedChannelPrompt: true,
    });
  });

  // 【補足】別ワークスペース用に登録されたトークン + bound-relay マーカーでも、宛先ワークスペースが
  // プライマリでも信頼済みでもなければチャネル分類しない。宛先が信頼済み、またはプライマリなら分類する。
  it('gives a bound relay into an untrusted, non-primary workspace no classification', () => {
    // Registered for another workspace, so only the bound-relay branch can
    // accept the token, and it requires a primary or trusted target.
    // 別のワークスペース用に登録されているので、トークンを受け入れうるのは bound-relay の分岐だけであり、
    // その分岐は宛先がプライマリか信頼済みであることを要求する。
    registerChannelWorkerPromptAuthorization('worker-token', '/elsewhere');
    const meta = {
      [CHANNEL_PROMPT_META_KEY]: true,
      [CHANNEL_BOUND_RELAY_META_KEY]: true,
      [CHANNEL_WORKER_PROMPT_AUTHORIZATION_META_KEY]: 'worker-token',
      [DAEMON_PROMPT_DISPLAY_TEXT_META_KEY]: 'shown',
    };
    expect(
      classifyPromptRequest(
        { _meta: meta },
        { workspaceCwd: '/ws', primary: false, trusted: false },
      ).classification,
    ).toEqual({ channelPrompt: false, requestedChannelPrompt: true });
    // The same relay into a trusted or a primary workspace is classified.
    // 同じリレーでも、信頼済みまたはプライマリのワークスペース宛てなら分類される。
    for (const target of [
      { primary: false, trusted: true },
      { primary: true, trusted: false },
    ]) {
      expect(
        classifyPromptRequest(
          { _meta: meta },
          { workspaceCwd: '/ws', ...target },
        ).classification,
      ).toEqual({
        channelPrompt: true,
        promptDisplayText: 'shown',
        requestedChannelPrompt: true,
      });
    }
  });

  // 【補足】bound-relay マーカーがあっても、トークンがどこにも登録されていなければ分類しない。
  // 宛先がプライマリ・信頼済みであることは、トークン検証の代わりにはならない。
  it('gives a bound relay without a registered token no classification', () => {
    // 'forged' is registered for no workspace, so a primary and trusted
    // target cannot stand in for the process-level token check.
    // 'forged' はどのワークスペースにも登録されていないので、宛先がプライマリかつ信頼済みでも
    // プロセスレベルのトークン検証の代わりにはならない。
    expect(
      classifyPromptRequest(
        {
          _meta: {
            [CHANNEL_PROMPT_META_KEY]: true,
            [CHANNEL_BOUND_RELAY_META_KEY]: true,
            [CHANNEL_WORKER_PROMPT_AUTHORIZATION_META_KEY]: 'forged',
            [DAEMON_PROMPT_DISPLAY_TEXT_META_KEY]: 'shown',
          },
        },
        runtime,
      ).classification,
    ).toStrictEqual({ channelPrompt: false, requestedChannelPrompt: true });
  });

  // 【補足】bound-relay マーカーは厳密に真偽値 true のときだけ有効で、'true'（文字列）や 1 などの
  // truthy な値は受け付けないことを検証する（JS の緩い真偽判定による抜け穴を防ぐ）。
  // `$relay` は it.each にオブジェクト配列を渡したときのテスト名中のプレースホルダー。
  it.each([
    { relay: true, classified: true },
    { relay: 'true', classified: false },
    { relay: 1, classified: false },
    { relay: false, classified: false },
  ])(
    'takes the bound-relay marker only when it is exactly true (relay: $relay)',
    ({ relay, classified }) => {
      // Registered for another workspace and sent to a primary, trusted
      // target, so the marker's own value decides.
      // 別のワークスペース用に登録され、プライマリかつ信頼済みの宛先に送られるので、
      // 結果はマーカー自体の値だけで決まる。
      registerChannelWorkerPromptAuthorization('worker-token', '/elsewhere');
      expect(
        classifyPromptRequest(
          {
            _meta: {
              [CHANNEL_PROMPT_META_KEY]: true,
              [CHANNEL_BOUND_RELAY_META_KEY]: relay,
              [CHANNEL_WORKER_PROMPT_AUTHORIZATION_META_KEY]: 'worker-token',
              [DAEMON_PROMPT_DISPLAY_TEXT_META_KEY]: 'shown',
            },
          },
          runtime,
        ).classification,
      ).toStrictEqual(
        classified
          ? {
              channelPrompt: true,
              promptDisplayText: 'shown',
              requestedChannelPrompt: true,
            }
          : { channelPrompt: false, requestedChannelPrompt: true },
      );
    },
  );

  // 【補足】自ワークスペース用に登録済みのトークン + チャネルマーカー true なら channelPrompt: true。
  it('classifies a channel prompt carrying a registered worker token', () => {
    registerChannelWorkerPromptAuthorization('worker-token', '/ws');
    const { classification } = classifyPromptRequest(
      {
        _meta: {
          [CHANNEL_PROMPT_META_KEY]: true,
          [CHANNEL_WORKER_PROMPT_AUTHORIZATION_META_KEY]: 'worker-token',
        },
      },
      runtime,
    );
    expect(classification).toEqual({
      channelPrompt: true,
      requestedChannelPrompt: true,
    });
  });

  // 【補足】認可済みワーカーからでも、チャネルマーカーが厳密に true のときだけチャネルターンにする。
  // マーカーが（値に関係なく）存在すれば requestedChannelPrompt は true。表示テキストは認可済み
  // ワーカーからなのでマーカーの有無に関係なく採用され、ワークフロー発生元はチャネルターンのときだけ付く。
  it.each([
    { marker: undefined, channelPrompt: false, requested: false },
    { marker: false, channelPrompt: false, requested: true },
    { marker: null, channelPrompt: false, requested: true },
    { marker: 'true', channelPrompt: false, requested: true },
    { marker: true, channelPrompt: true, requested: true },
  ])(
    'classifies a worker prompt as a channel turn only for a marker of exactly true (marker: $marker)',
    ({ marker, channelPrompt, requested }) => {
      registerChannelWorkerPromptAuthorization('worker-token', '/ws');
      const { classification, forwardedBody } = classifyPromptRequest(
        {
          _meta: {
            ...(marker !== undefined
              ? { [CHANNEL_PROMPT_META_KEY]: marker }
              : {}),
            [CHANNEL_WORKER_PROMPT_AUTHORIZATION_META_KEY]: 'worker-token',
            [DAEMON_PROMPT_DISPLAY_TEXT_META_KEY]: 'shown',
            [CHANNEL_WORKFLOW_ORIGIN_META_KEY]: workflowOrigin,
          },
        },
        runtime,
      );
      // The display text, accepted from the worker with or without the
      // marker, shows the credential was honoured in every row. Any marker
      // the request carries, true or not, keeps the PR-binding backfill
      // off (`requestedChannelPrompt`).
      //
      // 日本語
      // 表示テキストはマーカーの有無にかかわらずワーカーから受け付けられるので、どの行でも
      // 資格情報が尊重されたことが分かる。リクエストが持つマーカーは、true であってもなくても、
      // PR バインディングのバックフィルを止める（`requestedChannelPrompt`）。
      expect(classification).toStrictEqual({
        channelPrompt,
        ...(channelPrompt ? { channelWorkflowOrigin: workflowOrigin } : {}),
        promptDisplayText: 'shown',
        requestedChannelPrompt: requested,
      });
      expect(forwardedBody).toEqual({});
    },
  );

  // 【補足】入力履歴に記録しない指定（suppressInputHistory）は転送ボディから除去されるが、
  // 元の body オブジェクトは変更しない（浅いコピーを作ってから削除している）ことを検証する。
  it('removes the history-recording opt-out from the forwarded request', () => {
    const prompt = [{ type: 'text', text: 'machine command' }];
    const body = { prompt, suppressInputHistory: true };
    const { classification, forwardedBody } = classifyPromptRequest(
      body,
      runtime,
    );

    expect(classification).toEqual({
      channelPrompt: false,
      requestedChannelPrompt: false,
    });
    expect(forwardedBody).toEqual({ prompt });
    expect(body).toHaveProperty('suppressInputHistory', true);
  });

  // 【補足】認可済みワーカーからでも、文字列でない表示テキスト（42）は採用しない。
  it('drops a display text that is not a string, even from the worker', () => {
    registerChannelWorkerPromptAuthorization('worker-token', '/ws');
    const { classification } = classifyPromptRequest(
      {
        _meta: {
          [CHANNEL_PROMPT_META_KEY]: true,
          [CHANNEL_WORKER_PROMPT_AUTHORIZATION_META_KEY]: 'worker-token',
          [DAEMON_PROMPT_DISPLAY_TEXT_META_KEY]: 42,
        },
      },
      runtime,
    );
    expect(classification).toStrictEqual({
      channelPrompt: true,
      requestedChannelPrompt: true,
    });
  });

  // 【補足】submittedPrompt（入力した元テキスト）は、チャネルマーカー・ワーカー資格情報・表示テキストの
  // いずれも持たない「普通のクライアント」からのときだけ採用する。これらのキーが値に関係なく
  // （false や null でも）存在すれば採用しないことを各パターンで検証する。
  it.each([
    { name: 'only the submitted prompt', meta: {}, submitted: true },
    {
      name: 'a false channel marker',
      meta: { [CHANNEL_PROMPT_META_KEY]: false },
      submitted: false,
    },
    {
      name: 'a null channel marker',
      meta: { [CHANNEL_PROMPT_META_KEY]: null },
      submitted: false,
    },
    {
      name: 'a worker credential',
      meta: { [CHANNEL_WORKER_PROMPT_AUTHORIZATION_META_KEY]: 'forged' },
      submitted: false,
    },
    {
      name: 'a null worker credential',
      meta: { [CHANNEL_WORKER_PROMPT_AUTHORIZATION_META_KEY]: null },
      submitted: false,
    },
    {
      name: 'a display text that is not a string',
      meta: { [DAEMON_PROMPT_DISPLAY_TEXT_META_KEY]: 42 },
      submitted: false,
    },
    {
      name: 'a null display text',
      meta: { [DAEMON_PROMPT_DISPLAY_TEXT_META_KEY]: null },
      submitted: false,
    },
  ])(
    'takes the submitted prompt only from a plain client ($name)',
    ({ meta, submitted }) => {
      // The channel marker, a worker credential or a display text, present
      // with any value, marks a caller other than a plain client.
      // チャネルマーカー、ワーカー資格情報、表示テキストのいずれかが（値に関係なく）存在すれば、
      // 呼び出し元は普通のクライアントではないと見なす。
      const { classification } = classifyPromptRequest(
        { _meta: { [SUBMITTED_PROMPT_META_KEY]: 'label', ...meta } },
        runtime,
      );
      if (submitted) {
        expect(classification).toHaveProperty('submittedPrompt', 'label');
      } else {
        expect(classification).not.toHaveProperty('submittedPrompt');
      }
    },
  );
});

// 【補足】admitSessionPrompt の受け付け処理の検証。戻り値は判別共用体で、
// deduplicated: false（新規受け付け。promptId と settled（ターン完了 Promise）を持つ）か
// deduplicated: true（同じ冪等性キーの再送。最初の promptId を返す）のどちらか。
describe('admitSessionPrompt', () => {
  // 【補足】同じ冪等性キーで 2 回呼ぶと、2 回目はブリッジへ再投入せず最初の promptId を返す。
  // ただしイベントカーソル（lastEventId）は 2 回目の時点の値を読み直して返す。
  it('admits a prompt and dedupes a repeated key into the first admission', () => {
    const { runtime, calls } = fakeRuntime();
    const sessionId = freshSessionId();
    const input = {
      runtime,
      sessionId,
      prompt: [{ type: 'text', text: 'hi' }],
      request: {},
      classification: plain,
      idempotencyKey: 'event-1',
    };
    const first = admitSessionPrompt(deps, input);
    lastEventId.value = 57;
    const second = admitSessionPrompt(deps, input);
    expect(first).toMatchObject({
      deduplicated: false,
      lastEventId: 41,
      eventEpoch: 'epoch-1',
    });
    // The repeat reads the cursor afresh, so the caller can seed a resume.
    // 再送ではカーソルを読み直すので、呼び出し元はそれを再開（resume）の起点に使える。
    expect(second).toEqual({
      deduplicated: true,
      promptId: first.promptId,
      lastEventId: 57,
      eventEpoch: 'epoch-1',
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.context['promptId']).toBe(first.promptId);
  });

  // 【補足】プロセス内の呼び出し元が渡した信頼済みのチャネル分類（channelPrompt: true）が
  // ブリッジの context に渡り、チャネルターンでは PR バックフィルを行わないことを検証する。
  it('passes a trusted channel classification to the bridge and skips the backfill', () => {
    // The in-process caller: no request marker, only the classification.
    // プロセス内の呼び出し元: リクエストのマーカーは無く、分類だけがある。
    const { runtime, calls } = fakeRuntime();
    admitSessionPrompt(deps, {
      runtime,
      sessionId: freshSessionId(),
      prompt: reviewPrompt,
      request: {},
      classification: { channelPrompt: true, requestedChannelPrompt: false },
    });
    expect(calls[0]!.context['channelPrompt']).toBe(true);
    expect(calls[0]!.context).not.toHaveProperty('channelWorkflowOrigin');
    expect(mockBind).not.toHaveBeenCalled();
  });

  // The child records the origin on any workflow the turn starts; without
  // it a detached workflow's result has no chat to go back to.
  // 子プロセスはそのターンが開始するすべてのワークフローに発生元を記録する。これが無いと、
  // 切り離されたワークフローの結果を返すべきチャットが分からなくなる。
  // 【補足】信頼済みチャネルターンの起動元（channelWorkflowOrigin）がブリッジの context にそのまま渡ることを検証する。
  it('forwards the launch origin of a trusted channel turn to the bridge', () => {
    const { runtime, calls } = fakeRuntime();
    const channelWorkflowOrigin = {
      channelName: 'dingtalk',
      chatId: 'launch-chat',
      senderId: 'alice',
      userInitiated: true as const,
    };
    admitSessionPrompt(deps, {
      runtime,
      sessionId: freshSessionId(),
      prompt: reviewPrompt,
      request: {},
      classification: {
        channelPrompt: true,
        channelWorkflowOrigin,
        requestedChannelPrompt: false,
      },
    });
    expect(calls[0]!.context['channelWorkflowOrigin']).toEqual(
      channelWorkflowOrigin,
    );
  });

  // 【補足】リクエスト自身がチャネルマーカーを付けていた（requestedChannelPrompt: true）場合は、
  // 認可されたか（channelPrompt）に関係なく PR バックフィルを行わないことを検証する。
  it.each([false, true])(
    "skips the backfill for a request's own channel marker (channelPrompt: %s)",
    (channelPrompt) => {
      const { runtime, calls } = fakeRuntime();
      admitSessionPrompt(deps, {
        runtime,
        sessionId: freshSessionId(),
        prompt: reviewPrompt,
        request: {},
        classification: { channelPrompt, requestedChannelPrompt: true },
      });
      expect(calls[0]!.context['channelPrompt']).toBe(
        channelPrompt ? true : undefined,
      );
      expect(mockBind).not.toHaveBeenCalled();
    },
  );

  // 【補足】信頼済みワークスペースの普通のプロンプトでは、最初の text ブロック（'/review 7'）だけを
  // 使って PR バックフィルを 1 回呼ぶ。null/undefined/文字列/画像などの不正・非テキスト要素は飛ばし、
  // 2 つ目以降の text は使わない。信頼されていないワークスペースではバックフィル自体を行わない。
  it("backfills a trusted workspace's plain prompt from its first text block only", () => {
    const { runtime } = fakeRuntime();
    const sessionId = freshSessionId();
    admitSessionPrompt(deps, {
      runtime,
      sessionId,
      prompt: [
        null,
        undefined,
        'text',
        { type: 'image', data: 'x', mimeType: 'image/png' },
        { type: 'text', text: '/review 7' },
        { type: 'text', text: '/review 8' },
      ],
      request: {},
      classification: plain,
    });
    expect(mockBind).toHaveBeenCalledTimes(1);
    expect(mockBind).toHaveBeenCalledWith(runtime, sessionId, '/review 7', {
      archiveCoordinator: deps.archiveCoordinator,
    });

    mockBind.mockClear();
    const untrusted = fakeRuntime({ trusted: false });
    admitSessionPrompt(deps, {
      runtime: untrusted.runtime,
      sessionId: freshSessionId(),
      prompt: reviewPrompt,
      request: {},
      classification: plain,
    });
    expect(mockBind).not.toHaveBeenCalled();
  });

  // 【補足】冪等性キーを記憶するタイミングの検証:
  //  1. 受け付け前に拒否された（onPromptAdmitted が呼ばれずに失敗）場合はキーを忘れるので、
  //     再試行は新規受け付けになる（存在しない受け付けへの「幻の重複排除」を防ぐ）。
  //  2. 受け付け後にターンが失敗した場合はキーを保持し、同じキーの再送は重複として扱う。
  it('forgets the key of a prompt rejected before admission, keeps that of a failed turn', async () => {
    const sessionId = freshSessionId();
    let admit = false;
    const { runtime } = fakeRuntime({
      sendPrompt: (_id, _request, _signal, context) => {
        if (admit) context.onPromptAdmitted?.();
        return Promise.reject(new Error('nope'));
      },
    });
    const input = {
      runtime,
      sessionId,
      prompt: [{ type: 'text', text: 'hi' }],
      request: {},
      classification: plain,
      idempotencyKey: 'event-1',
    };

    const rejected = admitSessionPrompt(deps, input);
    if (rejected.deduplicated) throw new Error('unexpected dedupe');
    await rejected.settled;
    // Never admitted: a retry is a fresh admission, not a phantom dedupe.
    // 一度も受け付けられていない: 再試行は新しい受け付けであり、幻の重複排除ではない。
    admit = true;
    const retried = admitSessionPrompt(deps, input);
    expect(retried.deduplicated).toBe(false);
    if (retried.deduplicated) return;
    await retried.settled;
    // Admitted, then the turn failed: the key stays.
    // 受け付けられた後にターンが失敗した: キーは残る。
    expect(admitSessionPrompt(deps, input)).toMatchObject({
      deduplicated: true,
      promptId: retried.promptId,
    });
  });

  // 【補足】sendPrompt が同期的に例外（キュー満杯など）を投げた場合:
  //  - 先に発行したチャネル配信認可（authorizePrompt）を取り消す（revokePrompt）。
  //  - 例外はそのまま呼び出し元へ伝播する。PR バックフィルは行わない。
  //  - 冪等性キーも記憶しないので、正常なランタイムでの再送は新規受け付けになる。
  // `as never` はテストで型チェックを回避するための最小のキャスト。
  it('revokes the delivery authorization and remembers nothing on a synchronous rejection', () => {
    const sessionId = freshSessionId();
    const failure = new Error('queue full');
    const { runtime } = fakeRuntime({
      sendPrompt: () => {
        throw failure;
      },
    });
    const authorizations = {
      authorizePrompt: vi.fn(),
      revokePrompt: vi.fn(),
    };
    const input = {
      runtime,
      sessionId,
      prompt: [{ type: 'text', text: 'hi' }],
      request: {},
      classification: plain,
      idempotencyKey: 'event-1',
      delivery: { target: 'chat' } as never,
    };
    let promptId: string | undefined;
    expect(() =>
      admitSessionPrompt(
        {
          ...deps,
          channelDeliveryAuthorizations: authorizations as never,
        },
        { ...input, onPromptId: (id) => (promptId = id) },
      ),
    ).toThrow(failure);
    expect(authorizations.authorizePrompt).toHaveBeenCalledWith('/ws', {
      sessionId,
      deliveryId: promptId,
      target: 'chat',
    });
    expect(authorizations.revokePrompt).toHaveBeenCalledWith(
      '/ws',
      sessionId,
      promptId,
    );
    expect(mockBind).not.toHaveBeenCalled();

    const { runtime: healthy, calls } = fakeRuntime();
    expect(
      admitSessionPrompt(deps, { ...input, runtime: healthy }).deduplicated,
    ).toBe(false);
    expect(calls).toHaveLength(1);
  });

  // 【補足】配信認可のライフサイクルを偽タイマー（vi.useFakeTimers）で検証する:
  //  1. 重複リクエストは認可を発行する前に弾かれるので、authorizePrompt は 1 回だけ。
  //  2. ターン完了後すぐには取り消さず、猶予時間（60 秒 = CHANNEL_DELIVERY_AUTHORIZATION_GRACE_MS）
  //     ちょうどで取り消す。59,999ms 時点ではまだ取り消されていないことも確認する。
  // finally で実タイマーに戻し、他のテストへ影響させない。
  it('dedupes before minting a delivery authorization, and revokes it after the turn', async () => {
    vi.useFakeTimers();
    try {
      const { runtime, settle } = fakeRuntime();
      const authorizations = {
        authorizePrompt: vi.fn(),
        revokePrompt: vi.fn(),
      };
      const admissionDeps = {
        ...deps,
        channelDeliveryAuthorizations: authorizations as never,
      };
      const sessionId = freshSessionId();
      const input = {
        runtime,
        sessionId,
        prompt: [{ type: 'text', text: 'hi' }],
        request: {},
        classification: plain,
        idempotencyKey: 'event-1',
        delivery: { target: 'chat' } as never,
      };
      const first = admitSessionPrompt(admissionDeps, input);
      expect(admitSessionPrompt(admissionDeps, input).deduplicated).toBe(true);
      expect(authorizations.authorizePrompt).toHaveBeenCalledTimes(1);
      if (first.deduplicated) throw new Error('unexpected dedupe');

      settle[0]!.resolve();
      await first.settled;
      // The grace outlasts the delivery IPC timeout, so an in-flight
      // delivery still finds its authorization.
      // 猶予時間は配信 IPC のタイムアウトより長いので、処理中の配信は自分の認可をまだ見つけられる。
      vi.advanceTimersByTime(CHANNEL_DELIVERY_IPC_TIMEOUT_MS);
      expect(authorizations.revokePrompt).not.toHaveBeenCalled();
      vi.advanceTimersByTime(59_999 - CHANNEL_DELIVERY_IPC_TIMEOUT_MS);
      expect(authorizations.revokePrompt).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(authorizations.revokePrompt).toHaveBeenCalledWith(
        '/ws',
        sessionId,
        first.promptId,
      );
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】キュー投入前にイベントカーソルの取得が例外を投げる（セッションが既に消えている）場合、
  // 配信認可を発行しないことを検証する。認可を先に発行すると取り消し漏れになるため。
  it.each(['getSessionLastEventId', 'getSessionEventEpoch'])(
    'mints no authorization when the session is gone before the enqueue (%s throws)',
    (getter) => {
      const { runtime } = fakeRuntime();
      const gone = new Error('session not found');
      (runtime.bridge as unknown as Record<string, () => never>)[getter] =
        () => {
          throw gone;
        };
      const authorizations = {
        authorizePrompt: vi.fn(),
        revokePrompt: vi.fn(),
      };
      expect(() =>
        admitSessionPrompt(
          { ...deps, channelDeliveryAuthorizations: authorizations as never },
          {
            runtime,
            sessionId: freshSessionId(),
            prompt: [{ type: 'text', text: 'hi' }],
            request: {},
            classification: plain,
            delivery: { target: 'chat' } as never,
          },
        ),
      ).toThrow(gone);
      expect(authorizations.authorizePrompt).not.toHaveBeenCalled();
    },
  );

  // 【補足】冪等性キーの長さ検証: 上限（PROMPT_IDEMPOTENCY_KEY_MAX_LENGTH = 200）ちょうどは受け付け、
  // 空文字列や上限超えは RangeError を投げる。拒否時はブリッジ呼び出し・promptId 通知・配信認可の
  // いずれも起きない（副作用の前に検証する）ことを確認する。
  it('accepts a key at the route limit and refuses an empty or longer one before anything happens', () => {
    const { runtime, calls } = fakeRuntime();
    const authorizations = { authorizePrompt: vi.fn(), revokePrompt: vi.fn() };
    const onPromptId = vi.fn();
    const admit = (idempotencyKey: string) =>
      admitSessionPrompt(
        { ...deps, channelDeliveryAuthorizations: authorizations as never },
        {
          runtime,
          sessionId: freshSessionId(),
          prompt: [{ type: 'text', text: 'hi' }],
          request: {},
          classification: plain,
          idempotencyKey,
          delivery: { target: 'chat' } as never,
          onPromptId,
        },
      );

    expect(() =>
      admit('k'.repeat(PROMPT_IDEMPOTENCY_KEY_MAX_LENGTH + 1)),
    ).toThrow(RangeError);
    expect(() => admit('')).toThrow(RangeError);
    expect(calls).toHaveLength(0);
    expect(onPromptId).not.toHaveBeenCalled();
    expect(authorizations.authorizePrompt).not.toHaveBeenCalled();

    expect(
      admit('k'.repeat(PROMPT_IDEMPOTENCY_KEY_MAX_LENGTH)).deduplicated,
    ).toBe(false);
    expect(calls).toHaveLength(1);
  });

  // 【補足】settled Promise はターンが終わるまで解決せず、終われば成功・失敗に関係なく
  // resolve（undefined）する（reject しない）ことを検証する。
  // setImmediate を待つのは、保留中のマイクロタスクを流しても未解決のままであることを確かめるため。
  // `void` は Promise を意図的に待たないことを明示する（未処理 Promise の lint 警告回避）。
  it('settles once the turn has finished, whatever its outcome', async () => {
    const { runtime, settle } = fakeRuntime();
    const done = admitSessionPrompt(deps, {
      runtime,
      sessionId: freshSessionId(),
      prompt: [{ type: 'text', text: 'hi' }],
      request: {},
      classification: plain,
    });
    const failed = admitSessionPrompt(deps, {
      runtime,
      sessionId: freshSessionId(),
      prompt: [{ type: 'text', text: 'hi' }],
      request: {},
      classification: plain,
    });
    if (done.deduplicated || failed.deduplicated) throw new Error('dedupe');
    let finished = 0;
    void done.settled.then(() => (finished += 1));
    void failed.settled.then(() => (finished += 1));
    await new Promise((resolve) => setImmediate(resolve));
    expect(finished).toBe(0);
    settle[0]!.resolve();
    settle[1]!.reject(new Error('turn failed'));
    await expect(done.settled).resolves.toBeUndefined();
    await expect(failed.settled).resolves.toBeUndefined();
    expect(finished).toBe(2);
  });
});
