/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CdpReverseLink（CDP トンネルの逆方向リンク）の単体テスト。
// 実際の拡張機能や WebSocket は使わず、送信関数を「配列に積むだけ」の偽物にして、
// 送られたフレーム（sent）を検査し、拡張機能からの応答は handleInbound() に直接渡して再現する。
// 主な検証観点:
// - cdp_command / cdp_result の id による対応付け（correlation）と、エラー応答の伝播
// - 最初のコマンド前に cdp_attach を送り、ack（cdp_attached）まで後続コマンドを待たせる「アタッチゲート」
// - cdp_detach・dispose・タイムアウトで保留中の Promise が確実に reject されること（ハング防止）
import { describe, it, expect, vi } from 'vitest';
import {
  CdpReverseLink,
  isCdpInboundFrameType,
  type CdpOutboundFrame,
} from './cdp-reverse-link.js';

// 【補足】送信されたフレームを sent 配列に記録するだけのリンクを作る。
function setup() {
  const sent: CdpOutboundFrame[] = [];
  const link = new CdpReverseLink((f) => sent.push(f));
  return { link, sent };
}

// 【補足】attach() を呼び、直前に送られた cdp_attach の id で cdp_attached を返して
// アタッチ済み状態にするヘルパー（以降のコマンドがすぐ送信されるようにする）。
async function markAttached(
  link: CdpReverseLink,
  sent: CdpOutboundFrame[],
): Promise<void> {
  const p = link.attach();
  const attachId = (sent.at(-1) as { id: number }).id;
  link.handleInbound({ type: 'cdp_attached', id: attachId });
  await p;
}

describe('CdpReverseLink (Plan C #5626)', () => {
  // 【補足】転送したコマンドが cdp_command として送られ、同じ id の cdp_result で Promise が解決し、
  // 保留中（pending）の件数が 0 に戻ることを確認。
  // `await Promise.resolve()` はマイクロタスクを 1 回進め、ゲート待ちの後の送信を反映させるため。
  it('forwardToTab sends a cdp_command and resolves on the matching cdp_result', async () => {
    const { link, sent } = setup();
    await markAttached(link, sent);
    const p = link.forwardToTab('Runtime.evaluate', { expression: '1+1' });
    await Promise.resolve();
    expect(sent.at(-1)).toMatchObject({
      type: 'cdp_command',
      method: 'Runtime.evaluate',
      params: { expression: '1+1' },
    });
    const id = (sent.at(-1) as { id: number }).id;
    link.handleInbound({
      type: 'cdp_result',
      id,
      result: { result: { type: 'number', value: 2 } },
    });
    await expect(p).resolves.toEqual({ result: { type: 'number', value: 2 } });
    expect(link.pendingCount()).toBe(0);
  });

  // 【補足】cdp_result に error が入っていれば、そのコードで reject されることを確認。
  it('rejects forwardToTab on a cdp_result error', async () => {
    const { link, sent } = setup();
    await markAttached(link, sent);
    const p = link.forwardToTab('Page.captureScreenshot', undefined);
    await Promise.resolve();
    const id = (sent.at(-1) as { id: number }).id;
    link.handleInbound({
      type: 'cdp_result',
      id,
      error: { code: -32000, message: 'Not allowed' },
    });
    await expect(p).rejects.toMatchObject({ code: -32000 });
  });

  // 【補足】タブからの cdp_event は、紐付けたエミュレーター（CdpBrowserEmulator）の emitTabEvent に渡され、
  // handleInbound が true（処理した）を返すことを確認。`as never` は型合わせのための強制キャスト。
  it('routes cdp_event to the bound emulator as a tab event', () => {
    const { link } = setup();
    const emitTabEvent = vi.fn();
    link.bindEmulator({ emitTabEvent } as never);
    const consumed = link.handleInbound({
      type: 'cdp_event',
      method: 'Network.requestWillBeSent',
      params: { requestId: 'r1' },
    });
    expect(consumed).toBe(true);
    expect(emitTabEvent).toHaveBeenCalledWith('Network.requestWillBeSent', {
      requestId: 'r1',
    });
  });

  // 【補足】cdp_attached の応答に含まれるタブの url / title で attach() が解決されることを確認。
  it('attach resolves with tab metadata on cdp_attached', async () => {
    const { link, sent } = setup();
    const p = link.attach();
    expect(sent[0]).toMatchObject({ type: 'cdp_attach' });
    const id = (sent[0] as { id: number }).id;
    link.handleInbound({
      type: 'cdp_attached',
      id,
      url: 'https://example.com/',
      title: 'Example',
    });
    await expect(p).resolves.toEqual({
      url: 'https://example.com/',
      title: 'Example',
    });
  });

  // 【補足】拡張機能から cdp_detach（DevTools が開かれた等）が来たら onDetach コールバックが呼ばれる。
  it('invokes onDetach when the extension reports cdp_detach', () => {
    const { link } = setup();
    const onDetach = vi.fn();
    link.onDetach = onDetach;
    link.handleInbound({ type: 'cdp_detach', reason: 'DevTools opened' });
    expect(onDetach).toHaveBeenCalledWith('DevTools opened');
  });

  // 【補足】アタッチ待ち中に detach が来たら attach を reject し、その後に遅れて届いた古い
  // cdp_attached（stale ack）は無視することを確認。無視しないと「アタッチ済み」と誤認して
  // コマンドを送ってしまう。次のコマンドでは改めて cdp_attach（2 回目）が送られる。
  // `.catch(() => undefined)` は未処理の Promise 拒否（unhandled rejection）警告を防ぐため。
  it('rejects a pending attach on detach and ignores the stale attach ack', async () => {
    const { link, sent } = setup();
    const attachP = link.attach();
    attachP.catch(() => undefined);
    const attachId = (sent[0] as { id: number }).id;

    link.handleInbound({ type: 'cdp_detach', reason: 'tab went away' });
    await expect(attachP).rejects.toMatchObject({ message: 'tab went away' });

    link.handleInbound({ type: 'cdp_attached', id: attachId });
    const cmdP = link.forwardToTab('Runtime.evaluate', undefined);
    cmdP.catch(() => undefined);
    await Promise.resolve();

    expect(sent.filter((f) => f.type === 'cdp_attach')).toHaveLength(2);
    expect(sent.some((f) => f.type === 'cdp_command')).toBe(false);
  });

  // 【補足】同じティック内で cdp_attached → cdp_detach が届いた場合も、アタッチ済みのまま残らない
  // （次のコマンドで再アタッチする）ことを確認。
  it('does not stay attached after an attached ack and detach in the same tick', async () => {
    const { link, sent } = setup();
    const attachP = link.attach();
    const attachId = (sent[0] as { id: number }).id;

    link.handleInbound({ type: 'cdp_attached', id: attachId });
    link.handleInbound({ type: 'cdp_detach', reason: 'tab closed' });
    await attachP;

    const cmdP = link.forwardToTab('Runtime.evaluate', undefined);
    cmdP.catch(() => undefined);
    await Promise.resolve();

    expect(sent.filter((f) => f.type === 'cdp_attach')).toHaveLength(2);
    expect(sent.some((f) => f.type === 'cdp_command')).toBe(false);
  });

  // 【補足】dispose（リンク破棄）で保留中のコマンドを指定理由で reject し、以後の新規コマンドも
  // 'CDP tunnel closed' で拒否することを確認。
  it('dispose rejects pending commands and refuses new ones', async () => {
    const { link } = setup();
    const inflight = link.forwardToTab('Runtime.enable', undefined);
    link.dispose('closed');
    await expect(inflight).rejects.toMatchObject({ message: 'closed' });
    await expect(
      link.forwardToTab('Runtime.enable', undefined),
    ).rejects.toMatchObject({ message: 'CDP tunnel closed' });
  });

  // 【補足】コマンドごとのタイマー（コンストラクタ第 2 引数、ここでは 50ms）が切れたら
  // -32000 の 'timed out' で reject され、保留リストから除かれることを偽タイマーで確認。
  it('rejects a forwarded command when its per-command timer expires', async () => {
    vi.useFakeTimers();
    try {
      const sent: CdpOutboundFrame[] = [];
      // Small per-command timeout so the timer fires under the fake clock.
      // 偽の時計でタイマーが発火するよう、コマンドごとのタイムアウトを小さくする。
      const link = new CdpReverseLink((f) => sent.push(f), 50);
      await markAttached(link, sent);
      const p = link.forwardToTab('Page.navigate', { url: 'about:blank' });
      await Promise.resolve();
      let err: unknown;
      p.catch((e) => {
        err = e;
      });
      expect(link.pendingCount()).toBe(1);

      await vi.advanceTimersByTimeAsync(50);

      expect(err).toMatchObject({ code: -32000 });
      expect((err as { message: string }).message).toContain('timed out');
      expect(link.pendingCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】ログ出力（第 3 引数 log）の検証: 転送時、タイムアウトの中間（30 秒経過時点）の
  // 「まだ待っている」ログ、タイムアウト時のメッセージに id と method が含まれることを確認。
  // id=2 なのは、id=1 が先の cdp_attach に使われているため。
  it('logs forwarded commands, midpoint waits, and timeout context', async () => {
    vi.useFakeTimers();
    try {
      const sent: CdpOutboundFrame[] = [];
      const log = vi.fn();
      const link = new CdpReverseLink((f) => sent.push(f), 50_000, log);
      await markAttached(link, sent);
      const p = link.forwardToTab('Page.navigate', { url: 'about:blank' });
      await Promise.resolve();
      p.catch(() => undefined);

      expect(log).toHaveBeenCalledWith(
        'qwen serve: /cdp forwarded command id=2 method=Page.navigate to extension',
      );

      await vi.advanceTimersByTimeAsync(30_000);
      expect(log).toHaveBeenCalledWith(
        'qwen serve: /cdp still waiting for command id=2 method=Page.navigate after 30000ms',
      );

      await vi.advanceTimersByTimeAsync(20_000);
      await expect(p).rejects.toMatchObject({
        message:
          'CDP command id=2 method=Page.navigate timed out after 50000ms',
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('forwardToTab waits for the attach gate before sending a command', async () => {
    const { link, sent } = setup();
    // Open the gate with an in-flight attach (no cdp_attached ack yet).
    // 実行中の attach でゲートを開く（まだ cdp_attached の ack は来ていない）。
    const attachP = link.attach();
    const attachId = (sent[0] as { id: number }).id;

    // A command issued while the gate is closed must NOT reach the extension
    // yet — it parks behind the attach so it can't race chrome.debugger.attach.
    // ゲートが閉じている間に発行したコマンドは、まだ拡張機能に届いてはならない —
    // attach の後ろで待機させ、chrome.debugger.attach と競合しないようにする。
    const cmdP = link.forwardToTab('Runtime.evaluate', { expression: '1' });
    await Promise.resolve();
    expect(sent.some((f) => f.type === 'cdp_command')).toBe(false);

    // Settle the attach → gate opens → the parked command now sends.
    // attach が完了 → ゲートが開く → 待機していたコマンドがここで送信される。
    link.handleInbound({ type: 'cdp_attached', id: attachId });
    await attachP;
    await Promise.resolve();
    const cmd = sent.find((f) => f.type === 'cdp_command');
    expect(cmd).toMatchObject({ method: 'Runtime.evaluate' });

    const cmdId = (cmd as { id: number }).id;
    link.handleInbound({ type: 'cdp_result', id: cmdId, result: { ok: true } });
    await expect(cmdP).resolves.toEqual({ ok: true });
  });

  // 【補足】cdp_attach 自体の応答が来ないままタイマーが切れたら attach() が reject されることを確認。
  it('attach rejects when its cdp_attach timer expires', async () => {
    vi.useFakeTimers();
    try {
      const sent: CdpOutboundFrame[] = [];
      const link = new CdpReverseLink((f) => sent.push(f), 50);
      const p = link.attach();
      let err: unknown;
      p.catch((e) => {
        err = e;
      });
      expect(sent[0]).toMatchObject({ type: 'cdp_attach' });

      await vi.advanceTimersByTimeAsync(50);

      expect(err).toMatchObject({ code: -32000 });
      expect((err as { message: string }).message).toContain('timed out');
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】アタッチ前に発行されたコマンド（遅延アタッチを引き起こす）は、アタッチがタイムアウトしたら
  // 'cdp_attach timed out' で reject され、cdp_command は一度も送られないことを確認。
  it('rejects a lazy command when attach times out', async () => {
    vi.useFakeTimers();
    try {
      const sent: CdpOutboundFrame[] = [];
      const link = new CdpReverseLink((f) => sent.push(f), 50);
      const cmdP = link.forwardToTab('Runtime.evaluate', undefined);
      cmdP.catch(() => undefined);
      expect(sent[0]).toMatchObject({ type: 'cdp_attach' });

      await vi.advanceTimersByTimeAsync(50);
      await expect(cmdP).rejects.toMatchObject({
        message: 'cdp_attach timed out',
      });
      expect(sent.some((f) => f.type === 'cdp_command')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】拡張機能 → デーモン方向のフレーム種別だけを「受信フレーム」と判定することを確認。
  // `/acp` WS 層がこの判定で、受信メッセージを CDP リンクに回すか ACP として扱うかを振り分ける。
  it('isCdpInboundFrameType recognizes extension->daemon frames only', () => {
    expect(isCdpInboundFrameType('cdp_result')).toBe(true);
    expect(isCdpInboundFrameType('cdp_event')).toBe(true);
    expect(isCdpInboundFrameType('cdp_attached')).toBe(true);
    expect(isCdpInboundFrameType('cdp_detach')).toBe(true);
    // Outbound (daemon->extension) frames are not inbound.
    // 送信方向（デーモン → 拡張機能）のフレームは受信フレームではない。
    expect(isCdpInboundFrameType('cdp_command')).toBe(false);
    expect(isCdpInboundFrameType('mcp_message')).toBe(false);
  });
});
