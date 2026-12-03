/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CdpBrowserEmulator（`/cdp` に接続した puppeteer 等に、実タブ 1 つを
// 「ページを 1 つ持つブラウザ」に見せかけるブラウザレベル CDP エミュレーター）の単体テスト。
// 前提知識（CDP = Chrome DevTools Protocol）:
// - ターゲットは tab（qwen-cdp-tab）→ page（qwen-cdp-page）の 2 階層。クライアントは
//   Target.setAutoAttach（自動アタッチ）または Target.attachToTarget（明示アタッチ）でセッションを得る。
// - ブラウザ系コマンドはエミュレーターがローカルに応答し、ページセッション宛てのコマンドは
//   forwardToTab で実タブ（実際は CdpReverseLink 経由の拡張機能）へ転送する。
// - 実タブのイベントは emitTabEvent でアタッチ済みのセッションへ配信される。
// テストでは reply（クライアントへの送信）を replies 配列に記録し、forwardToTab と log は vi.fn() で観測する。
import { describe, it, expect, vi } from 'vitest';
import { CdpBrowserEmulator, type CdpFrame } from './cdp-browser-emulator.js';

// 【補足】エミュレーターと観測用の部品を作る。forward を渡せば実タブの応答を差し替えられる
// （既定は常に { ok: true } を返す）。第 2 引数は実タブの url / title。
function setup(forward?: (m: string, p: unknown) => Promise<unknown>) {
  const replies: CdpFrame[] = [];
  const log = vi.fn();
  const forwardToTab = vi.fn(forward ?? (async () => ({ ok: true })));
  const emu = new CdpBrowserEmulator(
    { reply: (f) => replies.push(f), forwardToTab, log },
    { url: 'https://example.com/', title: 'Mock Page' },
  );
  return { emu, replies, forwardToTab, log };
}

describe('CdpBrowserEmulator (Plan C #5626)', () => {
  // 【補足】Browser.getVersion などのブラウザ系コマンドは転送せずローカルで応答することを確認。
  it('answers Browser.getVersion and Target.getBrowserContexts locally', async () => {
    const { emu, replies } = setup();
    await emu.handleFromClient({ id: 1, method: 'Browser.getVersion' });
    await emu.handleFromClient({ id: 2, method: 'Target.getBrowserContexts' });
    expect(replies[0]).toMatchObject({
      id: 1,
      result: { protocolVersion: '1.3' },
    });
    expect(replies[1]).toMatchObject({
      id: 2,
      result: { browserContextIds: [] },
    });
  });

  // 【補足】ターゲット発見を有効にすると、tab と page の 2 つの Target.targetCreated イベントが
  // その順に送られ、最後にコマンドへの応答が返ることを確認（puppeteer が期待するブラウザ構造）。
  it('emits two targetCreated (tab + page) on setDiscoverTargets', async () => {
    const { emu, replies } = setup();
    await emu.handleFromClient({
      id: 3,
      method: 'Target.setDiscoverTargets',
      params: { discover: true },
    });
    const created = replies.filter((r) => r.method === 'Target.targetCreated');
    expect(
      created.map(
        (c) => (c.params as { targetInfo: { type: string } }).targetInfo.type,
      ),
    ).toEqual(['tab', 'page']);
    expect(replies.at(-1)).toMatchObject({ id: 3, result: {} });
  });

  // 【補足】ブラウザレベル（sessionId なし）の setAutoAttach では、tab セッションへのアタッチ通知が
  // トップレベル（sessionId なし）で送られることを確認。
  it('browser-level setAutoAttach attaches the TAB session', async () => {
    const { emu, replies } = setup();
    await emu.handleFromClient({
      id: 4,
      method: 'Target.setAutoAttach',
      params: { flatten: true },
    });
    const attached = replies.find(
      (r) => r.method === 'Target.attachedToTarget',
    );
    expect(attached?.params).toMatchObject({
      targetInfo: { type: 'tab' },
      sessionId: 'qwen-cdp-tab-session',
    });
    expect(attached?.sessionId).toBeUndefined(); // top-level: browser context （トップレベル＝ブラウザのコンテキスト）
    expect(replies.at(-1)).toMatchObject({ id: 4, result: {} });
  });

  // 【補足】tab セッション上の setAutoAttach では、page セッションへのアタッチ通知が tab セッションの
  // 配下として送られる（再帰的な自動アタッチ）。puppeteer の新しい tab ターゲットモデルに合わせた動作。
  it('tab-session setAutoAttach recursively attaches the PAGE session', async () => {
    const { emu, replies } = setup();
    await emu.handleFromClient({
      id: 5,
      method: 'Target.setAutoAttach',
      params: { flatten: true },
      sessionId: 'qwen-cdp-tab-session',
    });
    const attached = replies.find(
      (r) => r.method === 'Target.attachedToTarget',
    );
    expect(attached?.sessionId).toBe('qwen-cdp-tab-session'); // nested under the tab session （tab セッションの配下）
    expect(attached?.params).toMatchObject({
      targetInfo: { type: 'page' },
      sessionId: 'qwen-cdp-page-session',
    });
    expect(replies.at(-1)).toMatchObject({
      id: 5,
      sessionId: 'qwen-cdp-tab-session',
      result: {},
    });
  });

  // 【補足】ページセッション宛てのコマンドは forwardToTab で実タブへ送られ、応答に元の id と
  // sessionId が付けられてクライアントに返ることを確認。
  it('forwards page-session commands to the real tab and tags the reply', async () => {
    const { emu, replies, forwardToTab } = setup(async () => ({
      result: { type: 'number', value: 2 },
    }));
    await emu.handleFromClient({
      id: 6,
      method: 'Runtime.evaluate',
      params: { expression: '1+1' },
      sessionId: 'qwen-cdp-page-session',
    });
    expect(forwardToTab).toHaveBeenCalledWith('Runtime.evaluate', {
      expression: '1+1',
    });
    expect(replies[0]).toMatchObject({
      id: 6,
      sessionId: 'qwen-cdp-page-session',
      result: { result: { value: 2 } },
    });
  });

  // 【補足】明示アタッチ（attachToTarget）の一連の流れを確認する:
  // 1. 新しいセッション ID が発行され、attachedToTarget 通知とコマンド応答で返る。
  // 2. そのセッション宛てのコマンドは実タブへ転送される。
  // 3. detachFromTarget で detachedFromTarget 通知が出て、以後そのセッションは 'Unknown CDP session' になる。
  // `replies.length = 0` は配列を空にして、以降の送信だけを検査するための書き方。
  it('creates and forwards an explicitly attached page session', async () => {
    const { emu, replies, forwardToTab } = setup(async () => ({ value: 2 }));
    await emu.handleFromClient({
      id: 7,
      method: 'Target.attachToTarget',
      params: { targetId: 'qwen-cdp-page', flatten: true },
    });
    const attached = replies.find(
      (reply) => reply.method === 'Target.attachedToTarget',
    );
    const sessionId = (attached?.params as { sessionId?: string })?.sessionId;
    expect(sessionId).toBeTruthy();
    expect(replies.at(-1)).toMatchObject({ id: 7, result: { sessionId } });

    replies.length = 0;
    await emu.handleFromClient({
      id: 8,
      method: 'Runtime.evaluate',
      params: { expression: '1+1' },
      sessionId,
    });
    expect(forwardToTab).toHaveBeenCalledWith('Runtime.evaluate', {
      expression: '1+1',
    });
    expect(replies[0]).toMatchObject({
      id: 8,
      sessionId,
      result: { value: 2 },
    });

    replies.length = 0;
    await emu.handleFromClient({
      id: 9,
      method: 'Target.detachFromTarget',
      params: { sessionId },
    });
    expect(replies[0]).toEqual({
      method: 'Target.detachedFromTarget',
      params: { sessionId, targetId: 'qwen-cdp-page' },
    });
    expect(replies[1]).toEqual({ id: 9, result: {} });
    await emu.handleFromClient({
      id: 10,
      method: 'Runtime.evaluate',
      sessionId,
    });
    expect(replies[2]).toMatchObject({
      id: 10,
      error: { message: `Unknown CDP session: ${sessionId}` },
    });
  });

  // 【補足】tab ターゲットは一覧には出るが明示アタッチはできない。セッションを発行せずにエラーを返す。
  it('rejects attachToTarget for a target that is not the page', async () => {
    const { emu, replies } = setup();
    await emu.handleFromClient({
      id: 15,
      method: 'Target.attachToTarget',
      params: { targetId: 'qwen-cdp-tab', flatten: true },
    });
    // The tab target is advertised but only attachable via setAutoAttach, so an
    // tab ターゲットは一覧に公開されているが setAutoAttach 経由でしかアタッチできないので、
    // 明示的なアタッチはセッションを発行せずに失敗しなければならない。
    // explicit attach must fail without minting a session.
    expect(
      replies.find((reply) => reply.method === 'Target.attachedToTarget'),
    ).toBeUndefined();
    expect(replies.at(-1)).toMatchObject({
      id: 15,
      error: { code: -32000, message: 'Cannot attach to target: qwen-cdp-tab' },
    });
  });

  // 【補足】新しいタブの作成はトンネルでは実現できないので、偽の targetId を返さずにエラーにする
  // （偽の成功を返すと、クライアントは存在しないターゲットを操作しようとしてハングする）。
  it('errors on Target.createTarget instead of faking a targetId', async () => {
    const { emu, replies, log } = setup();
    await emu.handleFromClient({
      id: 60,
      method: 'Target.createTarget',
      params: { url: 'about:blank' },
    });
    expect(replies[0].result).toBeUndefined();
    expect(replies[0]).toMatchObject({ id: 60, error: { code: -32000 } });
    expect((replies[0].error as { message: string }).message).toContain(
      'Target.createTarget',
    );
    // An explicit case must not be reported as an unsupported-method gap.
    // 明示的に扱っているケースなので、「未対応メソッド」としてログに報告してはならない。
    expect(log).not.toHaveBeenCalled();
  });

  // 【補足】タブを閉じる・ブラウザコンテキストを作る/破棄するといった操作も実行できないので、
  // それぞれメソッド名入りのエラー（-32000）を返すことを確認。
  it('errors on target/browser-context mutations the tunnel cannot perform', async () => {
    const { emu, replies } = setup();
    const methods = [
      'Target.closeTarget',
      'Target.createBrowserContext',
      'Target.disposeBrowserContext',
    ];
    for (const [index, method] of methods.entries()) {
      await emu.handleFromClient({ id: 70 + index, method, params: {} });
    }
    expect(replies).toHaveLength(methods.length);
    for (const [index, method] of methods.entries()) {
      expect(replies[index].result).toBeUndefined();
      expect(replies[index]).toMatchObject({
        id: 70 + index,
        error: { code: -32000 },
      });
      expect((replies[index].error as { message: string }).message).toContain(
        method,
      );
    }
  });

  // 【補足】未知のブラウザ系コマンドは空の成功で応答する（任意のコマンドで応答待ちのハングを防ぐ）が、
  // 未対応であることはログに残すことを確認。
  it('still acks unknown browser-level commands so optional ones cannot hang', async () => {
    const { emu, replies, log } = setup();
    await emu.handleFromClient({
      id: 80,
      method: 'Browser.setDownloadBehavior',
      params: {},
    });
    expect(replies[0]).toEqual({ id: 80, result: {} });
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining('unsupported browser-level CDP method'),
    );
  });

  // 【補足】Target.getDevToolsTarget には空の結果を返し、既知の扱いなのでログも出さない。
  it('reports that the selected page has no DevTools target', async () => {
    const { emu, replies, log } = setup();
    await emu.handleFromClient({
      id: 11,
      method: 'Target.getDevToolsTarget',
      params: { targetId: 'qwen-cdp-page' },
    });
    expect(replies[0]).toEqual({ id: 11, result: {} });
    expect(log).not.toHaveBeenCalled();
  });

  // 【補足】転送先で失敗した場合（拡張機能が拒否など）、その code / message をそのまま CDP エラーとして返す。
  it('surfaces a forward failure as a CDP error to the client', async () => {
    const { emu, replies } = setup(async () => {
      throw { code: -32000, message: 'Not allowed' };
    });
    await emu.handleFromClient({
      id: 7,
      method: 'Page.captureScreenshot',
      sessionId: 'qwen-cdp-page-session',
    });
    expect(replies[0]).toMatchObject({
      id: 7,
      sessionId: 'qwen-cdp-page-session',
      error: { code: -32000, message: 'Not allowed' },
    });
  });

  // 【補足】未知（古い）セッション宛てのコマンドは実タブへ転送せず、偽の成功ではなくエラーを返す。
  it('returns a CDP error for an unknown session instead of a fake success', async () => {
    const { emu, replies, forwardToTab } = setup();
    await emu.handleFromClient({
      id: 8,
      method: 'Runtime.evaluate',
      params: { expression: '1+1' },
      sessionId: 'stale-session',
    });
    // A stale session must not be forwarded to the tab, and must not "succeed".
    // 古いセッションをタブへ転送してはならず、「成功」させてもならない。
    expect(forwardToTab).not.toHaveBeenCalled();
    expect(replies[0]).toMatchObject({
      id: 8,
      sessionId: 'stale-session',
      error: { code: -32000, message: 'Unknown CDP session: stale-session' },
    });
    expect(replies[0].result).toBeUndefined();
  });

  // 【補足】自動アタッチ後、実タブのイベントはページセッション ID を付け直して配信される。
  it('re-tags tab events with the page session id after auto-attach', async () => {
    const { emu, replies } = setup();
    await emu.handleFromClient({
      id: 30,
      method: 'Target.setAutoAttach',
      params: { flatten: true },
      sessionId: 'qwen-cdp-tab-session',
    });
    replies.length = 0;
    emu.emitTabEvent('Network.requestWillBeSent', { requestId: 'r1' });
    expect(replies[0]).toEqual({
      method: 'Network.requestWillBeSent',
      params: { requestId: 'r1' },
      sessionId: 'qwen-cdp-page-session',
    });
  });

  // 【補足】autoAttach: false の setAutoAttach ではアタッチ通知を出さず、イベントも自動アタッチ側の
  // セッションには配信しないことを確認。
  it('keeps the auto-attach session silent when autoAttach is false', async () => {
    const { emu, replies } = setup();
    await emu.handleFromClient({
      id: 32,
      method: 'Target.setAutoAttach',
      params: { autoAttach: false, flatten: true },
      sessionId: 'qwen-cdp-tab-session',
    });
    expect(
      replies.filter((r) => r.method === 'Target.attachedToTarget'),
    ).toHaveLength(0);
    replies.length = 0;
    emu.emitTabEvent('Network.requestWillBeSent', { requestId: 'r-off' });
    expect(
      replies.filter((reply) => reply.sessionId === 'qwen-cdp-page-session'),
    ).toHaveLength(0);
  });

  // 【補足】setAutoAttach のハンドシェイクが無く明示アタッチだけの場合、イベントは明示セッションにのみ届き、
  // 自動アタッチ用のセッション ID 宛てには送られないことを確認。
  it('skips the auto-attach session when no setAutoAttach handshake occurred', async () => {
    const { emu, replies } = setup();
    await emu.handleFromClient({
      id: 31,
      method: 'Target.attachToTarget',
      params: { targetId: 'qwen-cdp-page', flatten: true },
    });
    const attached = replies.find(
      (reply) => reply.method === 'Target.attachedToTarget',
    );
    const sessionId = (attached?.params as { sessionId?: string })?.sessionId;
    replies.length = 0;
    emu.emitTabEvent('Network.requestWillBeSent', { requestId: 'r-skip' });
    expect(
      replies.filter((reply) => reply.sessionId === 'qwen-cdp-page-session'),
    ).toHaveLength(0);
    expect(
      replies.filter((reply) => reply.sessionId === sessionId),
    ).toHaveLength(1);
  });

  // 【補足】明示セッションにはデタッチするまでイベントが配信され、デタッチ後は何も送られないことを確認。
  it('broadcasts tab events to attached sessions until they detach', async () => {
    const { emu, replies } = setup();
    await emu.handleFromClient({
      id: 12,
      method: 'Target.attachToTarget',
      params: { targetId: 'qwen-cdp-page', flatten: true },
    });
    const attached = replies.find(
      (reply) => reply.method === 'Target.attachedToTarget',
    );
    const sessionId = (attached?.params as { sessionId?: string })?.sessionId;
    expect(sessionId).toBeTruthy();

    replies.length = 0;
    emu.emitTabEvent('Network.requestWillBeSent', { requestId: 'r2' });
    // No auto-attach handshake, so only the explicit session receives events.
    // 自動アタッチのハンドシェイクが無いので、イベントを受け取るのは明示セッションだけ。
    expect(replies).toEqual([
      {
        method: 'Network.requestWillBeSent',
        params: { requestId: 'r2' },
        sessionId,
      },
    ]);

    await emu.handleFromClient({
      id: 13,
      method: 'Target.detachFromTarget',
      params: { sessionId },
    });
    replies.length = 0;
    emu.emitTabEvent('Network.requestWillBeSent', { requestId: 'r3' });
    // No auto-attach handshake occurred, so the auto-attach session is silent
    // and the detached explicit session is gone — nothing is emitted.
    // 自動アタッチのハンドシェイクは行われていないので自動アタッチ側のセッションは何も受け取らず、
    // デタッチした明示セッションは消えている — 何も送られない。
    expect(replies).toEqual([]);
  });

  // 【補足】自動アタッチと明示アタッチの両方が同じページにある場合、イベントは両方のセッションに
  // 1 回ずつ配信される（クライアントは自分がアタッチしたセッションしか聞かないので重複しない）。
  it('delivers each event once to a client that attached through a single path', async () => {
    const { emu, replies } = setup();
    // Bring up BOTH attach mechanisms against the same page: the recursive
    // auto-attach handshake mints PAGE_SESSION_ID...
    // 同じページに対して両方のアタッチ方式を立ち上げる: 再帰的な自動アタッチのハンドシェイクが
    // PAGE_SESSION_ID を発行し……
    await emu.handleFromClient({
      id: 20,
      method: 'Target.setAutoAttach',
      params: { flatten: true },
      sessionId: 'qwen-cdp-tab-session',
    });
    // ...and an explicit attachToTarget mints a second, distinct session.
    // ……明示的な attachToTarget が、それとは別の 2 つ目のセッションを発行する。
    await emu.handleFromClient({
      id: 21,
      method: 'Target.attachToTarget',
      params: { targetId: 'qwen-cdp-page', flatten: true },
    });
    const explicit = replies.find(
      (reply) =>
        reply.method === 'Target.attachedToTarget' &&
        (reply.params as { sessionId?: string }).sessionId !==
          'qwen-cdp-page-session',
    );
    const explicitSessionId = (explicit?.params as { sessionId?: string })
      ?.sessionId;
    expect(explicitSessionId).toBeTruthy();

    replies.length = 0;
    emu.emitTabEvent('Network.requestWillBeSent', { requestId: 'r-once' });

    // The fan-out reaches both sessions, but a client listens only on the one
    // session it attached through, so from its point of view each event lands
    // exactly once — its request/console buffers cannot double-count.
    // 配信（fan-out）は両方のセッションに届くが、クライアントは自分がアタッチした 1 つのセッション
    // だけを聞くので、クライアントから見ると各イベントはちょうど 1 回届く — リクエストやコンソールの
    // バッファが二重に数えることはない。
    expect(
      replies.filter((reply) => reply.sessionId === 'qwen-cdp-page-session'),
    ).toHaveLength(1);
    expect(
      replies.filter((reply) => reply.sessionId === explicitSessionId),
    ).toHaveLength(1);
  });

  // 【補足】自動アタッチのページセッションをデタッチすると、detachedFromTarget 通知が出て、以後その
  // セッションへのイベント配信が止まることを確認。
  it('stops auto-attach delivery when the page session is detached', async () => {
    const { emu, replies } = setup();
    await emu.handleFromClient({
      id: 33,
      method: 'Target.setAutoAttach',
      params: { flatten: true },
      sessionId: 'qwen-cdp-tab-session',
    });
    replies.length = 0;
    await emu.handleFromClient({
      id: 34,
      method: 'Target.detachFromTarget',
      params: { sessionId: 'qwen-cdp-page-session' },
    });
    expect(replies[0]).toEqual({
      method: 'Target.detachedFromTarget',
      params: { sessionId: 'qwen-cdp-page-session', targetId: 'qwen-cdp-page' },
    });
    replies.length = 0;
    emu.emitTabEvent('Network.requestWillBeSent', { requestId: 'r-detached' });
    expect(
      replies.filter((reply) => reply.sessionId === 'qwen-cdp-page-session'),
    ).toHaveLength(0);
  });

  // 【補足】デタッチ後のページセッション宛てのコマンドは転送せずに 'Unknown CDP session' エラーにする。
  it('rejects commands on the page session after detach', async () => {
    const { emu, replies, forwardToTab } = setup();
    await emu.handleFromClient({
      id: 40,
      method: 'Target.setAutoAttach',
      params: { flatten: true },
      sessionId: 'qwen-cdp-tab-session',
    });
    await emu.handleFromClient({
      id: 41,
      method: 'Target.detachFromTarget',
      params: { sessionId: 'qwen-cdp-page-session' },
    });
    replies.length = 0;
    await emu.handleFromClient({
      id: 42,
      method: 'Runtime.evaluate',
      params: { expression: '1+1' },
      sessionId: 'qwen-cdp-page-session',
    });
    expect(forwardToTab).not.toHaveBeenCalled();
    expect(replies[0]).toMatchObject({
      id: 42,
      sessionId: 'qwen-cdp-page-session',
      error: {
        code: -32000,
        message: 'Unknown CDP session: qwen-cdp-page-session',
      },
    });
  });

  // 【補足】デタッチ後に setAutoAttach をやり直すと、ページセッションへの転送が復活することを確認。
  it('restores page-session forwarding after re-attach', async () => {
    const { emu, replies, forwardToTab } = setup(async () => ({ value: 42 }));
    await emu.handleFromClient({
      id: 50,
      method: 'Target.setAutoAttach',
      params: { flatten: true },
      sessionId: 'qwen-cdp-tab-session',
    });
    await emu.handleFromClient({
      id: 51,
      method: 'Target.detachFromTarget',
      params: { sessionId: 'qwen-cdp-page-session' },
    });
    // Re-attach via a new setAutoAttach handshake.
    // 新しい setAutoAttach ハンドシェイクで再アタッチする。
    await emu.handleFromClient({
      id: 52,
      method: 'Target.setAutoAttach',
      params: { flatten: true },
      sessionId: 'qwen-cdp-tab-session',
    });
    replies.length = 0;
    await emu.handleFromClient({
      id: 53,
      method: 'Runtime.evaluate',
      params: { expression: '6*7' },
      sessionId: 'qwen-cdp-page-session',
    });
    expect(forwardToTab).toHaveBeenCalledWith('Runtime.evaluate', {
      expression: '6*7',
    });
    expect(replies[0]).toMatchObject({
      id: 53,
      sessionId: 'qwen-cdp-page-session',
      result: { value: 42 },
    });
  });

  // 【補足】アタッチ先がない状態でタブイベントを捨てるとき、ログが洪水にならないよう間引くことを確認:
  // 最初の 1 件目でログを出し、その後は 100 件目（累計 '100 total'）で再度ログを出す。
  it('re-logs periodically while tab events keep dropping', async () => {
    const { emu, log } = setup();
    emu.emitTabEvent('Console.messageAdded', { message: 'm1' });
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toContain('dropped');
    emu.emitTabEvent('Console.messageAdded', { message: 'm2' });
    expect(log).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 98; i += 1) {
      emu.emitTabEvent('Console.messageAdded', { message: `m${i + 3}` });
    }
    expect(log).toHaveBeenCalledTimes(2);
    expect(log.mock.calls[1][0]).toContain('100 total');
  });

  // 【補足】一度もアタッチされていないセッションのデタッチは、通知を出さず空の成功を返し、ログも出さない。
  it('does not emit detachedFromTarget for a never-attached session', async () => {
    const { emu, replies, log } = setup();
    await emu.handleFromClient({
      id: 14,
      method: 'Target.detachFromTarget',
      params: { sessionId: 'qwen-cdp-page-session' },
    });
    expect(
      replies.find((reply) => reply.method === 'Target.detachedFromTarget'),
    ).toBeUndefined();
    expect(replies.at(-1)).toEqual({ id: 14, result: {} });
    expect(log).not.toHaveBeenCalled();
  });

  // 【補足】ハンドシェイク前のデタッチ（何も起きない）の後でも、ページセッション宛てのコマンドは
  // 引き続き転送されることを確認（初期状態のページセッションを誤って無効化しない）。
  it('keeps forwarding page-session commands after a no-handshake detach', async () => {
    const { emu, forwardToTab } = setup(async () => ({ value: 1 }));
    await emu.handleFromClient({
      id: 15,
      method: 'Target.detachFromTarget',
      params: { sessionId: 'qwen-cdp-page-session' },
    });
    await emu.handleFromClient({
      id: 16,
      method: 'Runtime.evaluate',
      params: { expression: '1' },
      sessionId: 'qwen-cdp-page-session',
    });
    expect(forwardToTab).toHaveBeenCalledWith('Runtime.evaluate', {
      expression: '1',
    });
  });

  // 【補足】認識できないセッション ID のデタッチはエラーを返し、detachedFromTarget 通知は出さない。
  it('errors when detaching an unrecognized session id', async () => {
    const { emu, replies } = setup();
    await emu.handleFromClient({
      id: 60,
      method: 'Target.detachFromTarget',
      params: { sessionId: 'qwen-cdp-page-session-99' },
    });
    expect(
      replies.find((reply) => reply.method === 'Target.detachedFromTarget'),
    ).toBeUndefined();
    expect(replies.at(-1)).toEqual({
      id: 60,
      error: {
        code: -32000,
        message: 'Unknown CDP session: qwen-cdp-page-session-99',
      },
    });
  });
});
