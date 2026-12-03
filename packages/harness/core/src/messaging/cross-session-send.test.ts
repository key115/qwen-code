/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The `SendMessage` cross-session surface: description gating and the peer
 * delivery branch.
 *
 * 日本語
 * `SendMessage` ツールのセッション間（cross-session）部分: 説明文の切り替え（機能ゲートによる）と、ピアへの配送分岐。
 *
 * 【補足】このファイルの役割: SendMessage はもともとエージェントチーム（agents/teams/agent-team-tools.ts の
 * createAgentTeamTools()）でチームメイトにメッセージを送るツールだが、CROSS_SESSION 機能が有効なときは
 * 同じマシン上の別の Qwen Code セッション（ピア）にも UDS（Unix Domain Socket）経由で送れるようになる。
 * ここでは次を検証する:
 * - ツール説明文（モデルが読むプロンプトの一部）が機能ゲートに応じて正しく拡張されるか
 * - 宛先名の解決（名前・ハンドル付きラベル・アドレス）、送信失敗時のモデル向けエラーメッセージ
 * - 送信者名（senderName）の決め方
 * - 人間の介入なしにピアへ送り続ける「返信ループ」を止める上限（outbound-tracking.ts）
 * 実際の送信（uds-client.ts の sendCrossSessionMessage）とピア列挙はモックにしている。
 */

import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { ENV_FEATURE_PREFIX } from '../config/brand.js';
import { createAgentTeamTools } from '../agents/teams/agent-team-tools.js';
import type { ToolUseContext } from '../tools/tool-types.js';

import {
  CROSS_SESSION_FEATURE_NAME,
  CROSS_SESSION_LIST_AGENTS_FEATURE_NAME,
} from './cross-session-feature.js';
import {
  MAX_PEER_SENDS_WITHOUT_HUMAN,
  _resetOutboundTrackingForTest,
  noteHumanTurn,
} from './outbound-tracking.js';
import { toUdsAddress } from './peer-address.js';
import { peerHandle, type PeerEntry } from './peer-listing.js';

// 【補足】モック 3 つ:
// - listAllPeersMock: 到達可能なピア一覧（宛先解決の候補）を返す
// - sendCrossSessionMessageMock: 実際のソケット送信の代わり。呼ばれた引数（宛先ソケット・本文・送信者名）を検証に使う
// - boundPeerIdentityMock: このセッション自身が bind したソケットの身元（アドレス・ハンドル）。既定は未 bind（undefined）
// vi.hoisted() で作るのは、ファイル先頭に巻き上げられる vi.mock() のファクトリから参照できるようにするため。
const listAllPeersMock = vi.hoisted(() => vi.fn());
const sendCrossSessionMessageMock = vi.hoisted(() => vi.fn());
const boundPeerIdentityMock = vi.hoisted(() => vi.fn(() => undefined));

vi.mock('./peer-listing.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./peer-listing.js')>();
  return {
    ...actual,
    listAllPeers: listAllPeersMock,
    boundPeerIdentity: boundPeerIdentityMock,
  };
});
vi.mock('./uds-client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./uds-client.js')>();
  return { ...actual, sendCrossSessionMessage: sendCrossSessionMessageMock };
});
// 【補足】機能フラグを開く環境変数名。FEATURE_ENV は機能全体、LIST_AGENTS_ENV は ListAgents ツールの有無。
const FEATURE_ENV = `${ENV_FEATURE_PREFIX}${CROSS_SESSION_FEATURE_NAME}`;
const LIST_AGENTS_ENV = `${ENV_FEATURE_PREFIX}${CROSS_SESSION_LIST_AGENTS_FEATURE_NAME}`;

// 【補足】Config の最小スタブ。topic はセッションのタイトル（/rename 等で付く名前）で、送信者名の決定に使われる。
function makeConfig(topic?: string): Config {
  return {
    getSessionId: () => 'session-root',
    getProjectRoot: () => '/tmp/project',
    getActiveSessionTranscriptPath: () => '/tmp/project/session-root.jsonl',
    getPermissionMode: () => 'default',
    taskRegistry: undefined,
    topicState: { getTopic: () => topic },
  } as unknown as Config;
}

function makeToolContext(): ToolUseContext {
  return {
    signal: new AbortController().signal,
    callId: 'call-1',
    sessionId: 'session-root',
  } as ToolUseContext;
}

function peerEntry(name: string, socketPath: string): PeerEntry {
  return {
    transport: 'uds',
    address: `uds:${socketPath}`,
    baseName: name,
    displayName: name,
    handle: peerHandle(socketPath),
    ref: 'abc123',
    session: {
      pid: 1,
      procStart: 0,
      startedAt: Date.now(),
      cwd: '/tmp/other',
      messagingSocketPath: socketPath,
      peerProtocol: 1,
    },
  };
}

// 【補足】createAgentTeamTools() の先頭のツール（SendMessage）を作り、指定パラメータで実行するヘルパー。
// context でチームメイト名（senderName）や config を上書きできる。`as never` は型チェック回避のテスト用キャスト。
async function runSendMessage(
  params: Record<string, unknown>,
  context: Record<string, unknown> = {},
) {
  const [tool] = createAgentTeamTools({
    config: makeConfig(),
    ...context,
  } as never);
  const invocation = tool.build(params as never);
  return invocation.executeWithContext!(makeToolContext());
}

describe('SendMessage cross-session surface', () => {
  let previous: string | undefined;
  let previousListAgents: string | undefined;

  beforeEach(() => {
    previous = process.env[FEATURE_ENV];
    previousListAgents = process.env[LIST_AGENTS_ENV];
    delete process.env[LIST_AGENTS_ENV];
    _resetOutboundTrackingForTest();
    listAllPeersMock.mockReset();
    sendCrossSessionMessageMock.mockReset();
    // Explicit default: a session that never bound has no identity, and leaving
    // one case's value in place changes how a later case names its sender.
    // 既定値を明示的に設定する。bind していないセッションには身元がなく、あるケースで設定した値を残したままにすると、
    // 後のケースでの送信者名の付け方が変わってしまう。
    // 【補足】boundPeerIdentityMock は mockReset() していないので、前のテストの mockReturnValue() が残る。ここで毎回 undefined に戻す。
    boundPeerIdentityMock.mockReturnValue(undefined);
  });

  afterEach(() => {
    if (previous === undefined) delete process.env[FEATURE_ENV];
    else process.env[FEATURE_ENV] = previous;
    if (previousListAgents === undefined) delete process.env[LIST_AGENTS_ENV];
    else process.env[LIST_AGENTS_ENV] = previousListAgents;
  });

  // 【補足】ツール説明文（description）はモデルに渡すシステムプロンプトの一部。機能オフなら元の説明のまま、
  // オンなら '## Cross-session' 節を末尾に追加する。説明文がビルドごとに変わるとプロンプトキャッシュが効かなくなるので、
  // 安定性（バイト単位で同一）も検証している。
  describe('description gating', () => {
    it('omits the cross-session section when the gate is off', () => {
      delete process.env[FEATURE_ENV];
      const [tool] = createAgentTeamTools({ config: makeConfig() });
      expect(tool.description).not.toContain('## Cross-session');
    });

    it('includes it when the gate is on', () => {
      process.env[FEATURE_ENV] = '1';
      const [tool] = createAgentTeamTools({ config: makeConfig() });
      expect(tool.description).toContain('## Cross-session');
      expect(tool.description).toContain('cross-session-message');
    });

    // The section is built once, so it must hold whether or not ListAgents is
    // registered: it names only the address sources the model always has.
    // この節は一度だけ組み立てられるので、ListAgents が登録されていてもいなくても成り立つ内容でなければならない。
    // だから、モデルが常に持っている宛先の情報源（受信メッセージの from、ユーザーの @メンション）だけに言及する。
    // 【補足】「ユーザーに頼まれたときだけ送る」「ピアをポーリングしない」「ピアは部下ではない」「N 回送ったら止まって確認」
    // といった行動規範の文言が入っていることも確認している（勝手な連絡や暴走を防ぐプロンプト上の歯止め）。
    it('tells the model when to message a peer, without naming ListAgents', () => {
      process.env[FEATURE_ENV] = '1';
      const [tool] = createAgentTeamTools({ config: makeConfig() });
      const section = tool.description.slice(
        tool.description.indexOf('## Cross-session'),
      );
      expect(section).toContain('only when your user asks you to');
      expect(section).toContain('ask them to @-mention it');
      expect(section).toContain('never poll a peer');
      expect(section).toContain('Peers are not your workers');
      expect(section).toContain(
        `After ${MAX_PEER_SENDS_WITHOUT_HUMAN} sends to one peer`,
      );
      expect(section).not.toContain('ListAgents');
    });

    it('keeps the gate-off description byte-identical across builds', () => {
      delete process.env[FEATURE_ENV];
      const [first] = createAgentTeamTools({ config: makeConfig() });
      const [second] = createAgentTeamTools({ config: makeConfig() });
      expect(first.description).toBe(second.description);
    });

    // 【補足】オン時の説明はオフ時の説明で始まる（先頭は書き換えず、末尾に追記するだけ）。
    it('extends rather than rewrites the base description', () => {
      delete process.env[FEATURE_ENV];
      const [off] = createAgentTeamTools({ config: makeConfig() });
      process.env[FEATURE_ENV] = '1';
      const [on] = createAgentTeamTools({ config: makeConfig() });
      expect(on.description.startsWith(off.description)).toBe(true);
    });
  });

  // 【補足】ピアへの配送分岐。宛先（to）がプロセス内のチームメイトに一致しなければピア一覧から探し、見つかればソケットへ送る。
  describe('peer delivery', () => {
    beforeEach(() => {
      process.env[FEATURE_ENV] = '1';
    });

    it('sends to a matching peer and reports success', async () => {
      listAllPeersMock.mockResolvedValue([peerEntry('worker', '/tmp/w.sock')]);
      sendCrossSessionMessageMock.mockResolvedValue({ msgId: 'm-1' });

      const result = await runSendMessage({
        to: 'worker',
        message: 'take a look',
        summary: 'ask worker to look',
      });

      expect(sendCrossSessionMessageMock).toHaveBeenCalledWith(
        expect.objectContaining({
          socketPath: '/tmp/w.sock',
          text: 'take a look',
        }),
      );
      expect(result.toolUseResult).toMatchObject({
        success: true,
        msg_id: 'm-1',
      });
    });

    // 【補足】ENOENT（ソケットファイルが無い＝相手セッションが終了した）なら失敗とし、次に取るべき行動
    // （ユーザーに @メンションしてもらう）を案内する。ListAgents が未登録なら、その名前は出さない（存在しないツールを勧めない）。
    it('reports ENOENT as a failure with actionable advice', async () => {
      listAllPeersMock.mockResolvedValue([peerEntry('worker', '/tmp/w.sock')]);
      const error = Object.assign(new Error('gone'), { code: 'ENOENT' });
      sendCrossSessionMessageMock.mockRejectedValue(error);

      const result = await runSendMessage({
        to: 'worker',
        message: 'hello',
        summary: 'say hello',
      });

      expect(result.toolUseResult).toMatchObject({ success: false });
      expect(String(result.returnDisplay)).toContain('ENOENT');
      expect(String(result.returnDisplay)).toContain('@-mention');
      expect(String(result.returnDisplay)).not.toContain('ListAgents');
    });

    // 【補足】ListAgents が有効な場合だけ、エラー案内でそのツールを勧める。
    it('points at ListAgents only when that tool is registered', async () => {
      process.env[LIST_AGENTS_ENV] = '1';
      listAllPeersMock.mockResolvedValue([peerEntry('worker', '/tmp/w.sock')]);
      sendCrossSessionMessageMock.mockRejectedValue(
        Object.assign(new Error('gone'), { code: 'ENOENT' }),
      );

      const result = await runSendMessage({
        to: 'worker',
        message: 'hello',
        summary: 'say hello',
      });

      expect(String(result.returnDisplay)).toContain('ListAgents');
    });

    // 【補足】宛先が見つからなければ「その名前のエージェントはいない。ユーザーに @メンションを頼め」と返す。
    it('tells the model to ask for an @-mention when no agent matches', async () => {
      listAllPeersMock.mockResolvedValue([]);

      const result = await runSendMessage({
        to: 'the other session',
        message: 'hello',
        summary: 'say hello',
      });

      const display = String(result.returnDisplay);
      expect(display).toContain('No agent named');
      expect(display).toContain('ask your user to @-mention it');
      expect(display).not.toContain('ListAgents');
    });

    // 【補足】EBUSY（相手が一時的に受け取れない）は再試行可能なエラーとして 'Retry' を案内する。
    it('reports EBUSY as retryable', async () => {
      listAllPeersMock.mockResolvedValue([peerEntry('worker', '/tmp/w.sock')]);
      sendCrossSessionMessageMock.mockRejectedValue(
        Object.assign(new Error('busy'), { code: 'EBUSY' }),
      );

      const result = await runSendMessage({
        to: 'worker',
        message: 'hello',
        summary: 'say hello',
      });
      expect(String(result.returnDisplay)).toContain('Retry');
    });

    // 【補足】同名のピアが複数いるときは推測で選ばず送信を中止し、区別できるラベル（名前-ハンドル）を候補として示す。
    it('refuses to guess between same-named peers', async () => {
      listAllPeersMock.mockResolvedValue([
        peerEntry('twin', '/tmp/a.sock'),
        peerEntry('twin', '/tmp/b.sock'),
      ]);

      const result = await runSendMessage({
        to: 'twin',
        message: 'hello',
        summary: 'say hello',
      });

      expect(sendCrossSessionMessageMock).not.toHaveBeenCalled();
      expect(result.toolUseResult).toMatchObject({ success: false });
      // [AC5] The strings it suggests are the escalated labels, which resolve.
      // [AC5] 提示する文字列は、区別用に拡張したラベルであり、それを指定すれば宛先が解決できる。
      expect(String(result.returnDisplay)).toContain(
        `twin-${peerHandle('/tmp/a.sock')}`,
      );
      expect(String(result.returnDisplay)).toContain(
        `twin-${peerHandle('/tmp/b.sock')}`,
      );
    });

    // The tier that matched was the bare base name, so the matched peers have
    // *different* display names. Recovering candidates by filtering the listing
    // on the ambiguity's `displayName` therefore found only one of them, and
    // reported a two-way ambiguity as a single option — under a label that
    // would have resolved perfectly well.
    //
    // 日本語
    // 一致したのは（ハンドルの付かない）素の基本名（base name）の段階なので、一致したピア同士の表示名は *異なる*。
    // そのため、曖昧さの `displayName` で一覧を絞り込んで候補を復元すると 1 つしか見つからず、2 択の曖昧さを
    // 1 つの選択肢として報告してしまっていた。しかもそのラベルを使えば問題なく解決できたのに。
    // 【補足】宛先解決は「表示名 → 基本名 → …」のように段階（tier）的に照合する。その回帰テスト。
    it('lists every peer a bare base name matched, not just the first', async () => {
      const first = {
        ...peerEntry('peer-cli-4', '/tmp/a.sock'),
        displayName: `peer-cli-4-${peerHandle('/tmp/a.sock')}`,
      };
      const second = {
        ...peerEntry('peer-cli-4', '/tmp/b.sock'),
        displayName: `peer-cli-4-${peerHandle('/tmp/b.sock')}`,
      };
      listAllPeersMock.mockResolvedValue([first, second]);

      const result = await runSendMessage({
        to: 'peer-cli-4',
        message: 'hello',
        summary: 'say hello',
      });

      expect(sendCrossSessionMessageMock).not.toHaveBeenCalled();
      const display = String(result.returnDisplay);
      expect(display).toContain('2 live sessions answer to');
      expect(display).toContain(first.displayName);
      expect(display).toContain(second.displayName);
    });

    // [RA1] The reply path the description documents: the envelope hands the
    // model a `from`, and copying it back has to reach the session that sent it.
    // [RA1] 説明文が案内する返信経路。エンベロープがモデルに `from`（送信元アドレス）を渡し、それをそのまま宛先に
    // コピーすれば送信元のセッションに届かなければならない。
    it('[RA1] delivers a reply addressed by the sender address', async () => {
      listAllPeersMock.mockResolvedValue([peerEntry('worker', '/tmp/w.sock')]);
      sendCrossSessionMessageMock.mockResolvedValue({ msgId: 'm-2' });

      const result = await runSendMessage({
        to: toUdsAddress('/tmp/w.sock'),
        message: 'on it',
        summary: 'reply',
      });

      expect(sendCrossSessionMessageMock).toHaveBeenCalledWith(
        expect.objectContaining({ socketPath: '/tmp/w.sock' }),
      );
      expect(result.toolUseResult).toMatchObject({ success: true });
    });

    // [RA2] The caller copied this string out of a message it received, so the
    // generic "check the spelling" answer sent it looking for a typo that was
    // never there. Reaches the model even when no peer is left, which is the
    // case an early return on an empty listing used to swallow.
    //
    // 日本語
    // [RA2] 呼び出し側（モデル）はこの文字列を受信したメッセージからコピーしたので、汎用的な「綴りを確認して」という
    // 返答では、存在しない打ち間違いを探させてしまう。ピアが 1 つも残っていなくてもこの案内（「相手は終了した」）はモデルに届く。
    // 以前は一覧が空のときの早期 return がこのケースを握りつぶしていた。
    it('[RA2] says the addressed session has exited, with no peers left', async () => {
      listAllPeersMock.mockResolvedValue([]);

      const result = await runSendMessage({
        to: toUdsAddress('/tmp/gone.sock'),
        message: 'still there?',
        summary: 'reply',
      });

      expect(sendCrossSessionMessageMock).not.toHaveBeenCalled();
      expect(result.toolUseResult).toMatchObject({ success: false });
      expect(String(result.returnDisplay)).toContain('has exited');
      expect(String(result.returnDisplay)).toContain('@-mention');
      expect(String(result.returnDisplay)).not.toContain('spelling');
    });

    // [RA3] /peers and /status both display this session's own address, so it
    // can reach the model. Reporting ourselves as exited would be a lie about a
    // session that is plainly running.
    // [RA3] /peers と /status はどちらもこのセッション自身のアドレスを表示するので、それがモデルに渡ることがある。
    // 自分自身を「終了した」と報告するのは、明らかに動いているセッションについての嘘になる。
    // 【補足】自分宛ての送信は行わず、「それはこのセッション自身のアドレスだ」と伝える。
    it('[RA3] names this session own address rather than calling it exited', async () => {
      boundPeerIdentityMock.mockReturnValue({
        address: toUdsAddress('/tmp/self.sock'),
        socketPath: '/tmp/self.sock',
        handle: peerHandle('/tmp/self.sock'),
        ref: 'aaaaaa',
      } as never);
      listAllPeersMock.mockResolvedValue([peerEntry('worker', '/tmp/w.sock')]);

      const result = await runSendMessage({
        to: toUdsAddress('/tmp/self.sock'),
        message: 'hello me',
        summary: 'reply',
      });

      expect(sendCrossSessionMessageMock).not.toHaveBeenCalled();
      expect(String(result.returnDisplay)).toContain(
        "this session's own address",
      );
      expect(String(result.returnDisplay)).not.toContain('has exited');
    });

    // 【補足】機能ゲートがオフならピア一覧に相手がいても送らない（従来のチームメイト宛てとして扱い「見つからない」になる）。
    it('does not reach peers when the gate is off', async () => {
      delete process.env[FEATURE_ENV];
      listAllPeersMock.mockResolvedValue([peerEntry('worker', '/tmp/w.sock')]);

      const result = await runSendMessage({
        to: 'worker',
        message: 'hello',
        summary: 'say hello',
      });

      expect(sendCrossSessionMessageMock).not.toHaveBeenCalled();
      expect(String(result.returnDisplay)).toContain('No agent named');
    });

    // 【補足】送信者名にはセッションのタイトル（topic）を使う。
    it('[AC8] identifies the sending session, not the internal team role', async () => {
      listAllPeersMock.mockResolvedValue([peerEntry('worker', '/tmp/w.sock')]);
      sendCrossSessionMessageMock.mockResolvedValue({ msgId: 'm-1' });

      await runSendMessage(
        { to: 'worker', message: 'hello', summary: 'say hello' },
        { config: makeConfig('api-service') },
      );

      // Not `team-lead`: every session's main conversation reports that, so it
      // tells the recipient nothing about who is talking to it.
      // `team-lead` ではない。どのセッションのメイン会話もそう名乗るので、受信側には誰が話しかけているのか何も伝わらない。
      expect(sendCrossSessionMessageMock).toHaveBeenCalledWith(
        expect.objectContaining({ senderName: 'api-service' }),
      );
    });

    // 【補足】タイトルが無ければ作業ディレクトリ名（process.cwd() の末尾）を送信者名にする。
    // mock.calls[0][0] は「1 回目の呼び出しの第 1 引数」。
    it('[AC8] falls back to the working directory when the session is untitled', async () => {
      listAllPeersMock.mockResolvedValue([peerEntry('worker', '/tmp/w.sock')]);
      sendCrossSessionMessageMock.mockResolvedValue({ msgId: 'm-1' });

      await runSendMessage(
        { to: 'worker', message: 'hello', summary: 'say hello' },
        { config: makeConfig(undefined) },
      );

      const { senderName } = sendCrossSessionMessageMock.mock.calls[0][0];
      expect(senderName).toBe(path.basename(process.cwd()));
    });

    // [AC9] What a peer reads in `from-name` has to be the label its own
    // listing shows for us, or "reply to whoever messaged you" addresses
    // nothing. An untitled session's label carries its handle, so this one must
    // too — and it is the handle of the socket we actually bound.
    //
    // 日本語
    // [AC9] ピアが `from-name` で読む名前は、そのピア自身の一覧が我々について表示するラベルと一致しなければならない。
    // さもないと「メッセージをくれた相手に返信して」がどこにも届かない。タイトル無しのセッションのラベルにはハンドルが付くので、
    // 送信者名にも付ける必要がある。しかもそれは我々が実際に bind したソケットのハンドルでなければならない。
    it('[AC9] signs an untitled session with its handle', async () => {
      listAllPeersMock.mockResolvedValue([peerEntry('worker', '/tmp/w.sock')]);
      sendCrossSessionMessageMock.mockResolvedValue({ msgId: 'm-1' });
      boundPeerIdentityMock.mockReturnValue({
        address: 'uds:/tmp/self.sock',
        socketPath: '/tmp/self.sock',
        handle: peerHandle('/tmp/self.sock'),
        ref: 'aaaaaa',
      } as never);

      await runSendMessage(
        { to: 'worker', message: 'hello', summary: 'say hello' },
        { config: makeConfig(undefined) },
      );

      const { senderName } = sendCrossSessionMessageMock.mock.calls[0][0];
      expect(senderName).toBe(
        `${path.basename(process.cwd())}-${peerHandle('/tmp/self.sock')}`,
      );
    });

    // 【補足】タイトル付きセッションは、bind 済みでもハンドルを付けずタイトルだけで名乗る。
    it('[AC2] a titled session signs its title, unsuffixed', async () => {
      listAllPeersMock.mockResolvedValue([peerEntry('worker', '/tmp/w.sock')]);
      sendCrossSessionMessageMock.mockResolvedValue({ msgId: 'm-1' });
      boundPeerIdentityMock.mockReturnValue({
        address: 'uds:/tmp/self.sock',
        socketPath: '/tmp/self.sock',
        handle: peerHandle('/tmp/self.sock'),
        ref: 'aaaaaa',
      } as never);

      await runSendMessage(
        { to: 'worker', message: 'hello', summary: 'say hello' },
        { config: makeConfig('api-service') },
      );

      expect(sendCrossSessionMessageMock).toHaveBeenCalledWith(
        expect.objectContaining({ senderName: 'api-service' }),
      );
    });

    // 【補足】チームメイト（サブエージェント、agentLoopContext に agentId を持つ）が送る場合は
    // 「セッション名 / メンバー名」の形で名乗る。peer-message-preview.ts の表示はこの区切りを前提にしている。
    it('[AC8] names both session and teammate when a teammate sends', async () => {
      listAllPeersMock.mockResolvedValue([peerEntry('worker', '/tmp/w.sock')]);
      sendCrossSessionMessageMock.mockResolvedValue({ msgId: 'm-1' });

      await runSendMessage(
        { to: 'worker', message: 'hello', summary: 'say hello' },
        {
          config: makeConfig('api-service'),
          senderName: 'Reviewer',
          agentLoopContext: { agentId: 'agent-1' },
        },
      );

      expect(sendCrossSessionMessageMock).toHaveBeenCalledWith(
        expect.objectContaining({ senderName: 'api-service / Reviewer' }),
      );
    });

    // 【補足】shutdown_request のような構造化プロトコルメッセージ（チーム内制御用）はピアには送らない。
    // 別セッションを外部から停止させるような操作を防ぐため【推測】。
    it('never sends a structured protocol message to a peer', async () => {
      listAllPeersMock.mockResolvedValue([peerEntry('worker', '/tmp/w.sock')]);

      const result = await runSendMessage({
        to: 'worker',
        message: { type: 'shutdown_request' },
      });

      expect(sendCrossSessionMessageMock).not.toHaveBeenCalled();
      expect(result.toolUseResult).toMatchObject({ success: false });
    });
  });
  // 【補足】返信ループの上限。2 つのセッションのモデル同士が人間抜きで延々と送り合うのを防ぐため、
  // 1 つのピアへの送信が MAX_PEER_SENDS_WITHOUT_HUMAN 回に達したら、人間の発言（noteHumanTurn()）があるまで拒否する。
  // _resetOutboundTrackingForTest() で各テスト前にカウンタを初期化している（outbound-tracking.ts はモジュール変数で状態を持つ）。
  describe('reply-loop limit', () => {
    beforeEach(() => {
      process.env[FEATURE_ENV] = '1';
      sendCrossSessionMessageMock.mockResolvedValue({ msgId: 'm-1' });
    });

    const send = (to = 'worker') =>
      runSendMessage({ to, message: 'hello', summary: 'say hello' });

    it('refuses the send after the limit, until a human message', async () => {
      listAllPeersMock.mockResolvedValue([peerEntry('worker', '/tmp/w.sock')]);

      for (let i = 0; i < MAX_PEER_SENDS_WITHOUT_HUMAN; i++) {
        expect((await send()).toolUseResult).toMatchObject({ success: true });
      }
      const refused = await send();
      expect(refused.toolUseResult).toMatchObject({ success: false });
      expect(String(refused.returnDisplay)).toContain('ask before continuing');
      expect(sendCrossSessionMessageMock).toHaveBeenCalledTimes(
        MAX_PEER_SENDS_WITHOUT_HUMAN,
      );

      noteHumanTurn();
      expect((await send()).toolUseResult).toMatchObject({ success: true });
    });

    // 【補足】カウンタはピアごと。'worker' が上限に達しても 'other' には送れる。
    it('counts each peer separately', async () => {
      listAllPeersMock.mockResolvedValue([
        peerEntry('worker', '/tmp/w.sock'),
        peerEntry('other', '/tmp/o.sock'),
      ]);
      for (let i = 0; i < MAX_PEER_SENDS_WITHOUT_HUMAN; i++) await send();

      expect((await send('other')).toolUseResult).toMatchObject({
        success: true,
      });
    });

    // 【補足】失敗した送信（EBUSY）は回数に数えない。数えると、相手の一時的な不調だけで上限に達してしまう。
    it('does not count a send that failed', async () => {
      listAllPeersMock.mockResolvedValue([peerEntry('worker', '/tmp/w.sock')]);
      sendCrossSessionMessageMock.mockRejectedValue(
        Object.assign(new Error('busy'), { code: 'EBUSY' }),
      );
      for (let i = 0; i < MAX_PEER_SENDS_WITHOUT_HUMAN; i++) await send();

      sendCrossSessionMessageMock.mockResolvedValue({ msgId: 'm-2' });
      expect((await send()).toolUseResult).toMatchObject({ success: true });
    });
  });
});
