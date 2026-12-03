/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as net from 'node:net';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PeerSendError, sendPeerFrame } from '../../../src/peer/client.js';
import {
  describeSendFailure,
  MAX_REMEMBERED_MESSAGES,
  MAX_TRACKED_SENDS,
  PeerEndpoint,
  type PeerEndpointOptions,
  type PeerInboundMessage,
  type PeerReceipt,
  type PeerSendResult,
} from '../../../src/peer/endpoint.js';
import {
  buildDeliveryStatusFrame,
  buildUserFrame,
  MAX_FRAME_CHARS,
  type BuildDeliveryStatusFields,
  type PeerControlFrame,
  type PeerFrame,
} from '../../../src/peer/frames.js';
import { startPeerInbox, type PeerInbox } from '../../../src/peer/inbox.js';
import {
  readPidNamespaceId,
  readProcStartToken,
} from '../../../src/peer/identity.js';
import { flattenPeerLabel, MAX_LABEL_CHARS } from '../../../src/peer/label.js';
import {
  listenForLines,
  makeTempRoot,
  noUnixSockets,
  publishRecord,
} from './helpers.js';

// 【補足】このファイルの役割: src/peer/endpoint.ts の PeerEndpoint（peer サブパスの高水準 API）の総合テスト。
// PeerEndpoint は start() 時に次を行い、他の Qwen Code セッションと相互にメッセージをやり取りできるようにする:
//   1. 受信用 UNIX ドメインソケット（inbox）を起動する。
//   2. ~/.qwen/sessions（ここでは一時ディレクトリの home/sessions）へ自分のレコード（kind: 'external'）を公開する。
//   3. list() で他セッションを列挙、send() で送信し、受領通知（receipt: delivered/held/dropped/refused 等）を追跡する。
// 検証範囲: レコード内容、入力検証、宛先解決、受領通知の状態遷移、制御者（controller）トークンの扱い、
// コールバック例外の扱い、close/プロセス終了時の後片付け、メモリー上限（追跡する送信数・記憶する受信 ID 数）。
// 同一プロセス内で複数のエンドポイントを起動し、実際のソケット通信で相互にやり取りさせる。

// 【補足】送信結果が 'sent' であることを確かめつつ msgId を取り出す。'sent' 以外なら内容付きで失敗させる。
// result.kind で分岐すると TypeScript がユニオン型を絞り込み（narrowing）、result.msgId にアクセスできる。
function msgIdOf(result: PeerSendResult): string {
  if (result.kind !== 'sent') {
    throw new Error(`expected a sent result, got ${JSON.stringify(result)}`);
  }
  return result.msgId;
}

// 【補足】形式上正しい制御者トークン（接頭辞 qpc_ ＋ 64 文字）のテスト用ダミー。
const CONTROLLER_TOKEN = `qpc_${'a'.repeat(64)}`;

/** The tokens auth lines presented, in the order connections ended. （接続が終わった順に並べた、認証行で提示されたトークン一覧） */
// 【補足】listenForLines が記録した行から type: 'auth' の行だけを抜き出し、どのトークンが使われたかを調べる。
function authTokens(lines: readonly string[]): Array<string | undefined> {
  return lines
    .map((line) => JSON.parse(line) as { type: string; token?: string })
    .filter((line) => line.type === 'auth')
    .map((line) => line.token);
}

describe('describeSendFailure', () => {
  // 【補足】describeSendFailure は送信失敗を利用者（や LLM）向けの「次に何をすべきか」の文章に変換する。
  // ECONNREFUSED → レコードが古い（stale）、EAGAIN → 再試行、ETIMEDOUT → 再送せず受領通知を待つ、
  // EMSGSIZE → メッセージそのまま、ローカル拒否の EBUSY → 何も書かれていない（相手の生死には触れない）。
  it('says what to do next for each kind of failure', () => {
    expect(describeSendFailure(new PeerSendError('x', 'ECONNREFUSED'))).toMatch(
      /stale/,
    );
    expect(describeSendFailure(new PeerSendError('x', 'EAGAIN'))).toMatch(
      /retry/,
    );
    expect(describeSendFailure(new PeerSendError('x', 'ETIMEDOUT'))).toMatch(
      /rather than re-sending/,
    );
    expect(describeSendFailure(new PeerSendError('as is', 'EMSGSIZE'))).toBe(
      'as is',
    );
    const cap = new PeerSendError('Already sending 64 frames', 'EBUSY', {
      local: true,
    });
    expect(describeSendFailure(cap)).toMatch(/nothing was written/);
    expect(describeSendFailure(cap)).not.toMatch(/that session is alive/);
  });
});

describe.skipIf(noUnixSockets)('PeerEndpoint', () => {
  let root: string;
  let home: string;
  let counter: number;
  const endpoints: PeerEndpoint[] = [];
  const inboxes: PeerInbox[] = [];
  const servers: net.Server[] = [];

  beforeEach(() => {
    root = makeTempRoot();
    home = path.join(root, 'home');
    counter = 0;
  });

  afterEach(async () => {
    await Promise.all(endpoints.splice(0).map((endpoint) => endpoint.close()));
    await Promise.all(inboxes.splice(0).map((inbox) => inbox.close()));
    for (const server of servers.splice(0)) server.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  // 【補足】テスト用設定でエンドポイントを起動し、afterEach で閉じるため endpoints に登録する。
  // ソケットパスは連番（e1.sock, e2.sock, ...）で重複を避ける。
  async function start(
    name: string,
    options: Partial<PeerEndpointOptions> = {},
  ): Promise<PeerEndpoint> {
    counter += 1;
    const endpoint = await PeerEndpoint.start({
      name,
      qwenHome: home,
      socketPath: path.join(root, `e${counter}.sock`),
      closeOnExit: false,
      keepAlive: false,
      ...options,
    });
    endpoints.push(endpoint);
    return endpoint;
  }

  /** An inbox that never answers, published as a session. （受領通知を一切返さない受信箱を、セッションとして公開したもの） */
  // 【補足】フレームは受け取って frames に記録するが受領通知は返さないので、送信は 'pending' のまま残る。
  // テスト側から受領通知を手動で注入（inject）して、状態遷移を細かく制御するために使う。
  async function silentSession(
    registryDir: string,
    name = 'silent',
  ): Promise<{ inbox: PeerInbox; frames: PeerFrame[] }> {
    const frames: PeerFrame[] = [];
    const inbox = await startPeerInbox({
      socketPath: path.join(root, `${name}.sock`),
      requiredToken: 'silent-token',
      onFrame: (frame) => frames.push(frame),
      keepAlive: false,
    });
    inboxes.push(inbox);
    await publishRecord(registryDir, {
      sessionId: `${name}-session`,
      name,
      ipcPath: inbox.socketPath,
      ipcToken: 'silent-token',
    });
    return { inbox, frames };
  }

  // 【補足】公開されるレコードの全項目を検証する。名前は正規化（前後空白除去・改行→空白）され、
  // ipcToken は 64 桁の 16 進数のランダム値、レコードは home/sessions 配下に置かれ、ソケットも実在すること。
  it('publishes a record that names its inbox', async () => {
    const endpoint = await start('  voice\nbridge ', { version: '1.2.3' });
    const record = JSON.parse(fs.readFileSync(endpoint.recordPath, 'utf8'));
    expect(record).toEqual({
      schemaVersion: 1,
      pid: process.pid,
      procStart: readProcStartToken(process.pid),
      pidNs: readPidNamespaceId(),
      sessionId: endpoint.sessionId,
      cwd: process.cwd(),
      name: 'voice bridge',
      startedAt: endpoint.startedAt,
      qwenVersion: '1.2.3',
      kind: 'external',
      ipcPath: endpoint.ipcPath,
      ipcToken: endpoint.ipcToken,
    });
    expect(endpoint.ipcToken).toMatch(/^[0-9a-f]{64}$/);
    expect(path.dirname(endpoint.recordPath)).toBe(path.join(home, 'sessions'));
    expect(fs.existsSync(endpoint.ipcPath)).toBe(true);
  });

  // 【補足】不正なオプション（空の名前、大文字を含む kind、空白だけの sessionId、相対ソケットパス）は
  // それぞれ専用のエラーコードで拒否され、home ディレクトリすら作られない（中途半端な状態を残さない）こと。
  it('refuses options it cannot publish, and leaves nothing behind', async () => {
    await expect(
      PeerEndpoint.start({ name: ' \n ', qwenHome: home }),
    ).rejects.toMatchObject({
      name: 'PeerEndpointError',
      code: 'invalid-name',
    });
    await expect(
      PeerEndpoint.start({ name: 'x', kind: 'Voice', qwenHome: home }),
    ).rejects.toMatchObject({ code: 'invalid-kind' });
    await expect(
      PeerEndpoint.start({ name: 'x', sessionId: '  ', qwenHome: home }),
    ).rejects.toMatchObject({ code: 'invalid-session-id' });
    await expect(
      PeerEndpoint.start({
        name: 'x',
        qwenHome: home,
        socketPath: 'relative.sock',
      }),
    ).rejects.toMatchObject({ code: 'bind-failed' });
    expect(fs.existsSync(home)).toBe(false);
  });

  // 【補足】list() は自分以外のセッションだけを、表示用に整えた形（address・ref 付き）で返す。
  it('lists the other sessions, never itself', async () => {
    const alpha = await start('alpha');
    const beta = await start('beta', { kind: 'voice-relay' });
    expect(await alpha.list()).toEqual([
      {
        sessionId: beta.sessionId,
        name: 'beta',
        ref: beta.ref,
        address: 'beta',
        cwd: flattenPeerLabel(process.cwd()),
        pid: process.pid,
        kind: 'voice-relay',
        startedAt: beta.startedAt,
      },
    ]);
  });

  // 【補足】正常系の一連の流れ: 名前で送信 → 相手の onMessage に届く → 相手が自動で 'delivered' を返す →
  // 送信側の awaitReceipt と onReceipt の両方で受領通知（pending → delivered）を受け取る。
  it('delivers a message by name and reports the receipt', async () => {
    const receipts: PeerReceipt[] = [];
    const messages: PeerInboundMessage[] = [];
    const alpha = await start('alpha', {
      onReceipt: (receipt) => receipts.push(receipt),
    });
    const beta = await start('beta', {
      onMessage: (message) => {
        messages.push(message);
      },
    });

    const result = await alpha.send({
      to: 'beta',
      content: 'status?',
      priority: 'now',
    });
    expect(result).toMatchObject({
      kind: 'sent',
      peer: { name: 'beta', sessionId: beta.sessionId, address: 'beta' },
    });
    const msgId = msgIdOf(result);

    const receipt = await alpha.awaitReceipt(msgId, { timeoutMs: 5_000 });
    expect(receipt).toMatchObject({
      msgId,
      address: 'beta',
      status: 'delivered',
      previous: 'pending',
    });
    expect(receipts).toEqual([receipt]);
    expect(messages).toEqual([
      {
        msgId,
        content: 'status?',
        priority: 'now',
        from: alpha.ipcPath,
        fromName: 'alpha',
      },
    ]);
  });

  // 【補足】受信側に onMessage が無ければ、受け取っても処理できないので 'refused'（拒否）を返す。
  it('refuses messages when nothing handles them', async () => {
    const alpha = await start('alpha');
    await start('beta');
    const msgId = msgIdOf(await alpha.send({ to: 'beta', content: 'hi' }));
    expect(await alpha.awaitReceipt(msgId, { timeoutMs: 5_000 })).toMatchObject(
      { status: 'refused' },
    );
  });

  // 【補足】送信結果の各 kind: 該当なし（not-found、候補付き）、同名複数（ambiguous、一意に選べる候補付き）、
  // 自分宛て（self、名前でも ref でも）、空の本文（failed）。例外ではなく結果オブジェクトで返す設計。
  it('names what an address could not resolve to', async () => {
    const alpha = await start('alpha');
    const first = await start('beta');
    const second = await start('beta');
    await start('gamma');

    expect(await alpha.send({ to: 'delta', content: 'x' })).toEqual({
      kind: 'not-found',
      suggestions: [],
    });
    const ambiguous = await alpha.send({ to: 'beta', content: 'x' });
    expect(ambiguous.kind).toBe('ambiguous');
    expect(
      ambiguous.kind === 'ambiguous' ? [...ambiguous.matches].sort() : [],
    ).toEqual([`beta [${first.ref}]`, `beta [${second.ref}]`].sort());
    expect(await alpha.send({ to: 'alpha', content: 'x' })).toEqual({
      kind: 'self',
    });
    expect(await alpha.send({ to: `[${alpha.ref}]`, content: 'x' })).toEqual({
      kind: 'self',
    });
    expect(await alpha.send({ to: 'gamma', content: '' })).toMatchObject({
      kind: 'failed',
      peer: { name: 'gamma' },
    });
  });

  // 【補足】受信側の 2 つの防御を確認する:
  // - toSessionId が自分以外を指すフレーム（ソケットが別セッションに再利用された等）には 'misaddressed' を返す。
  // - 同じ msgId の再送には前回と同じ 'delivered' を返すが、onMessage は 1 回しか呼ばない（重複排除）。
  // 送信元として受領通知を受け取るため、テスト側で別の inbox（sender）を起動している。
  it('answers a frame pinned to another session misaddressed, and a repeated id the same as before', async () => {
    const onMessage = vi.fn();
    const beta = await start('beta', { onMessage });
    const replies: PeerFrame[] = [];
    const sender = await startPeerInbox({
      socketPath: path.join(root, 'sender.sock'),
      requiredToken: 'sender-token',
      onFrame: (frame) => replies.push(frame),
      keepAlive: false,
    });
    inboxes.push(sender);
    const deliver = (frame: PeerFrame) =>
      sendPeerFrame(beta.ipcPath, frame, { authToken: beta.ipcToken });

    const elsewhere = buildUserFrame({
      content: 'x',
      from: sender.socketPath,
      replyToken: 'sender-token',
      toSessionId: 'someone-else',
    });
    await deliver(elsewhere);
    await vi.waitFor(() => expect(replies).toHaveLength(1));
    expect(replies[0]).toMatchObject({
      type: 'control',
      status: 'misaddressed',
      origMsgId: elsewhere.msgId,
      from: beta.ipcPath,
    });

    const once = buildUserFrame({
      content: 'once',
      from: sender.socketPath,
      replyToken: 'sender-token',
    });
    await deliver(once);
    await deliver(once);
    await vi.waitFor(() => expect(replies).toHaveLength(3));
    expect(
      replies.slice(1).map((frame) => (frame as PeerControlFrame).status),
    ).toEqual(['delivered', 'delivered']);
    expect(onMessage).toHaveBeenCalledTimes(1);
  });

  // 【補足】受領通知を「状態遷移」として適用することの検証。手順:
  // 1. 返事をしない silent セッションへ 4 通送る（すべて pending）。
  // 2. 送っていない ID への通知は無視。dropped 通知は droppedMsgIds の分も含めて 2 通を確定させる。
  // 3. awaitReceipt(final: true) は held（保留）では解決せず、最終状態 delivered になって初めて解決する。
  // 4. 後戻り（delivered → held）や、dropped 後の通知は重複として無視する（receipts は 4 件のまま）。
  // 5. 通知が来ない場合は timeoutMs で undefined、close() すると待機中の awaitReceipt も undefined で終わる。
  it('applies receipts as state transitions, and ignores the rest', async () => {
    const receipts: PeerReceipt[] = [];
    const alpha = await start('alpha', {
      onReceipt: (receipt) => receipts.push(receipt),
    });
    const silent = await silentSession(alpha.registryDir);
    const ids: string[] = [];
    for (const content of ['one', 'two', 'three', 'four']) {
      ids.push(msgIdOf(await alpha.send({ to: 'silent', content })));
    }
    expect(silent.frames).toHaveLength(4);
    const inject = (fields: BuildDeliveryStatusFields) =>
      sendPeerFrame(alpha.ipcPath, buildDeliveryStatusFrame(fields), {
        authToken: alpha.ipcToken,
      });

    await inject({ status: 'delivered', origMsgId: 'never-sent' });
    await inject({
      status: 'dropped',
      origMsgId: ids[0]!,
      dropReason: 'rate-limited',
      droppedMsgIds: [ids[1]!],
    });
    expect(
      receipts.map((r) => [r.msgId, r.status, r.previous, r.dropReason]),
    ).toEqual([
      [ids[0], 'dropped', 'pending', 'rate-limited'],
      [ids[1], 'dropped', 'pending', 'rate-limited'],
    ]);

    const decided = alpha.awaitReceipt(ids[2]!, {
      final: true,
      timeoutMs: 5_000,
    });
    await inject({ status: 'held', origMsgId: ids[2]! });
    expect(await alpha.awaitReceipt(ids[2]!)).toMatchObject({
      status: 'held',
    });
    await inject({ status: 'delivered', origMsgId: ids[2]! });
    expect(await decided).toMatchObject({
      status: 'delivered',
      previous: 'held',
    });

    // A step backwards, and anything after a drop, are repeats.
    // 状態を後戻りさせる通知と、破棄（drop）後に来た通知は、どちらも重複として扱う。
    await inject({ status: 'held', origMsgId: ids[2]! });
    await inject({ status: 'delivered', origMsgId: ids[0]! });
    expect(receipts).toHaveLength(4);

    expect(
      await alpha.awaitReceipt(ids[3]!, { timeoutMs: 20 }),
    ).toBeUndefined();
    expect(await alpha.awaitReceipt('never-sent')).toBeUndefined();
    const waiting = alpha.awaitReceipt(ids[3]!, { timeoutMs: 60_000 });
    await alpha.close();
    expect(await waiting).toBeUndefined();
  });

  // 【補足】接続時に提示するトークンの使い分け。通常は宛先レコードの ipcToken を提示し、
  // controller: true を付けた送信のときだけ制御者トークンを提示する（不要な場面で強い権限を見せない）。
  it('presents the controller token only on a send marked controller', async () => {
    const lines: string[] = [];
    const capturePath = path.join(root, 'capture.sock');
    servers.push(await listenForLines(capturePath, lines));
    const plain = await start('plain');
    const trusted = await start('trusted', {
      controllerToken: CONTROLLER_TOKEN,
    });
    await publishRecord(plain.registryDir, {
      sessionId: 'capture-session',
      name: 'capture',
      ipcPath: capturePath,
      ipcToken: 'record-token',
    });

    expect((await plain.send({ to: 'capture', content: 'x' })).kind).toBe(
      'sent',
    );
    // Holding a token is not presenting it: an unmarked send from the same
    // endpoint uses the record's own token like any other.
    // トークンを持っていることは提示することではない。同じエンドポイントからでも印の無い送信は、
    // 他と同じく宛先レコード自身のトークンを使う。
    expect((await trusted.send({ to: 'capture', content: 'x' })).kind).toBe(
      'sent',
    );
    expect(
      (await trusted.send({ to: 'capture', content: 'x', controller: true }))
        .kind,
    ).toBe('sent');
    expect(authTokens(lines)).toEqual([
      'record-token',
      'record-token',
      CONTROLLER_TOKEN,
    ]);
  });

  // 【補足】onMessage が同期的に throw しても、Promise を reject しても、エンドポイントは落ちずに
  // onError へ報告し、送信元には 'delivered' を返す（受け取ったこと自体は事実なので）。
  it('reports a handler that throws or rejects, and still answers delivered', async () => {
    const errors: Error[] = [];
    const alpha = await start('alpha');
    await start('beta', {
      onMessage: (message) => {
        if (message.content === 'sync') throw new Error('sync boom');
        return Promise.reject(new Error('async boom'));
      },
      onError: (error) => errors.push(error),
    });
    for (const content of ['sync', 'async']) {
      const msgId = msgIdOf(await alpha.send({ to: 'beta', content }));
      expect(
        await alpha.awaitReceipt(msgId, { timeoutMs: 5_000 }),
      ).toMatchObject({ status: 'delivered' });
    }
    await vi.waitFor(() => expect(errors).toHaveLength(2));
    expect(errors.map((error) => error.message).sort()).toEqual([
      'async boom',
      'sync boom',
    ]);
  });

  // 【補足】close() でレコードとソケットファイルを削除し、以後の list/send は 'closed' で拒否。
  // 2 回目の close() はエラーにならない（冪等）。
  it('removes its record and socket on close, and refuses to act afterwards', async () => {
    const alpha = await start('alpha');
    const { recordPath, ipcPath } = alpha;
    await alpha.close();
    expect(fs.existsSync(recordPath)).toBe(false);
    expect(fs.existsSync(ipcPath)).toBe(false);
    await expect(alpha.list()).rejects.toMatchObject({ code: 'closed' });
    await expect(
      alpha.send({ to: 'anyone', content: 'x' }),
    ).rejects.toMatchObject({ code: 'closed' });
    await expect(alpha.close()).resolves.toBeUndefined();
  });

  // 【補足】closeOnExit: true なら process の 'exit' イベントにリスナーを 1 つ登録し、プロセス終了時に
  // レコードとソケットを同期的に片付ける（残骸が他セッションから「生きている」ように見えるのを防ぐ）。
  // テストでは登録されたリスナーを直接呼んで終了を模擬し、片付け後にリスナー自身も外れることを確認する。
  // 通常の close() でもリスナーが外れ、リスナーが溜まり続けない（メモリーリーク防止）こと。
  it('cleans up from an exit handler, and unhooks it on close', async () => {
    const before = process.listenerCount('exit');
    const exiting = await start('exiting', { closeOnExit: true });
    expect(process.listenerCount('exit')).toBe(before + 1);
    const hook = process.listeners('exit').at(-1) as (code: number) => void;
    hook(0);
    expect(fs.existsSync(exiting.recordPath)).toBe(false);
    expect(fs.existsSync(exiting.ipcPath)).toBe(false);
    expect(process.listenerCount('exit')).toBe(before);

    const closing = await start('closing', { closeOnExit: true });
    expect(process.listenerCount('exit')).toBe(before + 1);
    await closing.close();
    expect(process.listenerCount('exit')).toBe(before);
  });
  // 【補足】形式が不正な制御者トークン（空、空白、qpc_ 接頭辞なし、中身なし）は起動時に拒否する。
  // 制御者トークンを持たないエンドポイントで controller: true の送信をしても拒否する。
  it('refuses a controller token no session would accept, and a controller send without one', async () => {
    for (const controllerToken of ['', '   ', 'record-token', 'qpc_']) {
      await expect(
        PeerEndpoint.start({ name: 'x', qwenHome: home, controllerToken }),
      ).rejects.toMatchObject({ code: 'invalid-controller-token' });
    }
    expect(fs.existsSync(home)).toBe(false);
    const plain = await start('plain');
    await expect(
      plain.send({ to: 'anyone', content: 'x', controller: true }),
    ).rejects.toMatchObject({ code: 'invalid-controller-token' });
  });

  // 【補足】同じ sessionId のレコードが 2 つ（本物と、別ソケットを指すコピー）ある場合、
  // controller 送信はどちらにも送らず ambiguous（matches は空）で止める。コピーが攻撃者の用意した
  // ソケットなら、強い権限を持つ制御者トークンを盗まれてしまうため。
  // 通常送信は従来どおり重複をまとめて 1 件に送り、その際はレコード自身のトークンだけを提示する。
  it('will not hand the controller token to a copy of a session record', async () => {
    const lines: string[] = [];
    const originalPath = path.join(root, 'original.sock');
    const copyPath = path.join(root, 'copy.sock');
    servers.push(await listenForLines(originalPath, lines));
    servers.push(await listenForLines(copyPath, lines));
    const trusted = await start('trusted', {
      controllerToken: CONTROLLER_TOKEN,
    });
    for (const [ipcPath, ipcToken] of [
      [originalPath, 'original-token'],
      [copyPath, 'copy-token'],
    ] as const) {
      await publishRecord(trusted.registryDir, {
        sessionId: 'victim-session',
        name: 'victim',
        ipcPath,
        ipcToken,
      });
    }

    expect(
      await trusted.send({ to: 'victim', content: 'x', controller: true }),
    ).toEqual({ kind: 'ambiguous', matches: [] });
    expect(lines).toEqual([]);

    // An unmarked send keeps the usual collapse of one session seen twice,
    // and presents the chosen record's own token.
    // 印の無い送信は、1 つのセッションが 2 回見える場合に 1 件へまとめる通常の処理を保ち、
    // 選んだレコード自身のトークンを提示する。
    expect((await trusted.send({ to: 'victim', content: 'x' })).kind).toBe(
      'sent',
    );
    expect(authTokens(lines)).toHaveLength(1);
    expect(authTokens(lines)[0]).not.toBe(CONTROLLER_TOKEN);
  });

  // 【補足】SDK のエンドポイント同士では制御者という概念を受け付けない。通常送信は届くが、
  // controller 送信は（送信結果が sent/failed のどちらでも）相手の onMessage に届かないこと。
  it('reaches another endpoint unmarked, and not with a controller send', async () => {
    const messages: string[] = [];
    const trusted = await start('trusted', {
      controllerToken: CONTROLLER_TOKEN,
    });
    await start('beta', {
      onMessage: (message) => {
        messages.push(message.content);
      },
    });
    const plainId = msgIdOf(
      await trusted.send({ to: 'beta', content: 'plain' }),
    );
    expect(
      await trusted.awaitReceipt(plainId, { timeoutMs: 5_000 }),
    ).toMatchObject({ status: 'delivered' });

    const marked = await trusted.send({
      to: 'beta',
      content: 'controller',
      controller: true,
    });
    expect(['sent', 'failed']).toContain(marked.kind);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(messages).toEqual(['plain']);
  });

  it('offers only addresses that select one session when a name is ambiguous', async () => {
    const alpha = await start('alpha');
    const blocked = await start('x');
    await start('x');
    // Literal names that take both of the blocked session's other addresses.
    // blocked セッションの別の書き方のアドレス 2 つ（`x [ref]` と `[ref]`）を、そのまま名前として名乗るセッション。
    // 【補足】このため blocked はどの書き方でも一意に指定できず、候補（matches）から外される。
    // 候補として提示するのは「それを使えば確実に 1 件に決まる」アドレスだけ、という性質を確かめている。
    await start(`x [${blocked.ref}]`);
    await start(`[${blocked.ref}]`);

    const result = await alpha.send({ to: 'x', content: 'hi' });
    expect(result.kind).toBe('ambiguous');
    const matches = result.kind === 'ambiguous' ? result.matches : [];
    expect(matches).toHaveLength(1);
    expect(matches).not.toContain(`x [${blocked.ref}]`);
    expect((await alpha.send({ to: matches[0]!, content: 'hi' })).kind).toBe(
      'sent',
    );
  });

  it('refuses a send that overlaps close() rather than writing from a closed endpoint', async () => {
    const onMessage = vi.fn();
    const alpha = await start('alpha');
    await start('beta', { onMessage });
    // Settled into a value at once: the rejection lands while close() is
    // still being awaited, before anything else could observe it.
    // すぐに値へ確定させておく（.catch で拒否をエラー値に変える）。拒否は close() を await している最中、
    // 他の何かがそれを観測できる前に起こるため（未処理の拒否として扱われないようにする）。
    // 【補足】close() と重なった送信は 'closed' で拒否され、閉じたエンドポイントから相手へ書き込まないこと。
    const sending = alpha
      .send({ to: 'beta', content: 'late' })
      .catch((error: unknown) => error);
    await alpha.close();
    expect(await sending).toMatchObject({ code: 'closed' });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(onMessage).not.toHaveBeenCalled();
  });

  // 【補足】受信側が受領通知に書いた reason（自由記述）は信頼できない入力なので、利用者へ渡す前に
  // ANSI エスケープ（\u001b）・改行・双方向制御文字を除き、MAX_LABEL_CHARS 文字以内に切り詰めること。
  // ターミナル表示の乗っ取りや偽装を防ぐ。
  it('flattens the reason a recipient writes before handing it on', async () => {
    const receipts: PeerReceipt[] = [];
    const alpha = await start('alpha', {
      onReceipt: (receipt) => receipts.push(receipt),
    });
    await silentSession(alpha.registryDir);
    const msgId = msgIdOf(await alpha.send({ to: 'silent', content: 'x' }));
    await sendPeerFrame(
      alpha.ipcPath,
      buildDeliveryStatusFrame({
        status: 'denied',
        origMsgId: msgId,
        reason: `denied\u001b[31m\n\u202e${'r'.repeat(5_000)}`,
      }),
      { authToken: alpha.ipcToken },
    );
    expect(receipts).toHaveLength(1);
    const reason = receipts[0]!.reason!;
    expect(reason.includes('\u001b')).toBe(false);
    expect(reason.includes('\n')).toBe(false);
    expect(reason.includes('\u202e')).toBe(false);
    expect(Array.from(reason).length).toBeLessThanOrEqual(MAX_LABEL_CHARS);
  });

  // 【補足】受領通知を追跡する送信数には上限（MAX_TRACKED_SENDS = 200）があり、超えたら最古から忘れる
  // （メモリーが際限なく増えないように）。忘れた ID の awaitReceipt はタイムアウトを待たず即座に undefined を返す。
  it('forgets the oldest sends past its bound, and keeps sending', async () => {
    const alpha = await start('alpha');
    await silentSession(alpha.registryDir);
    const ids: string[] = [];
    for (let i = 0; i <= MAX_TRACKED_SENDS; i += 1) {
      ids.push(msgIdOf(await alpha.send({ to: 'silent', content: `m${i}` })));
    }
    // Forgotten, so the wait ends at once instead of running out its time.
    // 忘れられているので、待機は制限時間を使い切らずにすぐ終わる。
    const started = Date.now();
    expect(
      await alpha.awaitReceipt(ids[0]!, { timeoutMs: 10_000 }),
    ).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(
      await alpha.awaitReceipt(ids.at(-1)!, { timeoutMs: 20 }),
    ).toBeUndefined();
  });

  // 【補足】受信側で重複排除のために覚えておく msgId にも上限（MAX_REMEMBERED_MESSAGES = 200）がある。
  // 201 通受けた後、最新の再送は重複として無視されるが、押し出された最古の ID の再送は新規として再び処理される。
  it('forgets the oldest answered ids past its bound, and keeps reading', async () => {
    const onMessage = vi.fn();
    const beta = await start('beta', { onMessage });
    const frames = Array.from({ length: MAX_REMEMBERED_MESSAGES + 1 }, (_, i) =>
      buildUserFrame({ content: `m${i}` }),
    );
    const deliver = (frame: PeerFrame) =>
      sendPeerFrame(beta.ipcPath, frame, { authToken: beta.ipcToken });
    for (const frame of frames) await deliver(frame);
    expect(onMessage).toHaveBeenCalledTimes(MAX_REMEMBERED_MESSAGES + 1);

    await deliver(frames.at(-1)!);
    expect(onMessage).toHaveBeenCalledTimes(MAX_REMEMBERED_MESSAGES + 1);
    await deliver(frames[0]!);
    expect(onMessage).toHaveBeenCalledTimes(MAX_REMEMBERED_MESSAGES + 2);
  });

  // 【補足】qwenHome に通常ファイルを指定してレコードを書けない状況を作る。start は 'registry-unwritable' で
  // 失敗し、先に起動していた inbox のソケットも閉じて削除する（ロールバック）こと。
  it('closes its inbox again when the record cannot be written', async () => {
    const notAHome = path.join(root, 'not-a-home');
    fs.writeFileSync(notAHome, '');
    const socketPath = path.join(root, 'rollback.sock');
    await expect(
      PeerEndpoint.start({
        name: 'x',
        qwenHome: notAHome,
        socketPath,
        closeOnExit: false,
        keepAlive: false,
      }),
    ).rejects.toMatchObject({ code: 'registry-unwritable' });
    expect(fs.existsSync(socketPath)).toBe(false);
  });

  // 【補足】onReceipt が例外を投げても awaitReceipt は正常に解決し、例外は onError に報告される。
  it('reports a receipt callback that throws', async () => {
    const errors: Error[] = [];
    const alpha = await start('alpha', {
      onReceipt: () => {
        throw new Error('receipt boom');
      },
      onError: (error) => errors.push(error),
    });
    await start('beta', { onMessage: () => {} });
    const msgId = msgIdOf(await alpha.send({ to: 'beta', content: 'x' }));
    expect(await alpha.awaitReceipt(msgId, { timeoutMs: 5_000 })).toMatchObject(
      { status: 'delivered' },
    );
    expect(errors.map((error) => error.message)).toEqual(['receipt boom']);
  });

  // 【補足】closeOnExit を省略した場合の既定値は true（exit リスナーが登録される）であること。
  it('hooks process exit by default', async () => {
    const before = process.listenerCount('exit');
    counter += 1;
    const endpoint = await PeerEndpoint.start({
      name: 'defaults',
      qwenHome: home,
      socketPath: path.join(root, `e${counter}.sock`),
      keepAlive: false,
    });
    endpoints.push(endpoint);
    expect(process.listenerCount('exit')).toBe(before + 1);
    await endpoint.close();
    expect(process.listenerCount('exit')).toBe(before);
  });

  // 【補足】sessionId を固定指定した場合、同じ sessionId を持つ別レコード（例: 同じ ID で動く別プロセス）は
  // 自分自身と見なし、一覧に出さず、送信しようとすると 'self' を返す。
  it('treats another record with its own session id as itself, not as a peer', async () => {
    const alpha = await start('alpha', { sessionId: 'stable-id' });
    const elsewhere = await startPeerInbox({
      socketPath: path.join(root, 'elsewhere.sock'),
      requiredToken: 'elsewhere-token',
      onFrame: () => {},
      keepAlive: false,
    });
    inboxes.push(elsewhere);
    await publishRecord(alpha.registryDir, {
      sessionId: 'stable-id',
      name: 'alpha-elsewhere',
      ipcPath: elsewhere.socketPath,
      ipcToken: 'elsewhere-token',
    });
    expect(await alpha.list()).toEqual([]);
    expect(await alpha.send({ to: 'alpha-elsewhere', content: 'x' })).toEqual({
      kind: 'self',
    });
  });

  // 【補足】失敗した送信の扱いの違い:
  // - 巨大すぎて送らなかった（EMSGSIZE）送信は追跡せず、msgId も返さない。
  // - タイムアウト（ETIMEDOUT）は相手が実は受け取っている可能性があるため msgId を返して追跡を続け、
  //   後から届いた 'delivered' の受領通知を正しく反映する。
  it('forgets a send that never left, and keeps one that may still be read', async () => {
    const receipts: PeerReceipt[] = [];
    const alpha = await start('alpha', {
      onReceipt: (receipt) => receipts.push(receipt),
    });
    await silentSession(alpha.registryDir);
    const oversized = await alpha.send({
      to: 'silent',
      content: 'x'.repeat(MAX_FRAME_CHARS),
    });
    expect(oversized).toMatchObject({ kind: 'failed', code: 'EMSGSIZE' });
    expect(oversized).not.toHaveProperty('msgId');

    const held: net.Socket[] = [];
    const stuckPath = path.join(root, 'stuck.sock');
    const stuck = net.createServer({ allowHalfOpen: true }, (socket) => {
      held.push(socket);
      socket.on('error', () => {});
    });
    await new Promise<void>((resolve) => stuck.listen(stuckPath, resolve));
    try {
      await publishRecord(alpha.registryDir, {
        sessionId: 'stuck-session',
        name: 'stuck',
        ipcPath: stuckPath,
        ipcToken: 'stuck-token',
      });
      const timedOut = await alpha.send({ to: 'stuck', content: 'x' });
      expect(timedOut).toMatchObject({
        kind: 'failed',
        code: 'ETIMEDOUT',
        msgId: expect.any(String),
      });
      const msgId = timedOut.kind === 'failed' ? timedOut.msgId! : '';
      await sendPeerFrame(
        alpha.ipcPath,
        buildDeliveryStatusFrame({ status: 'delivered', origMsgId: msgId }),
        { authToken: alpha.ipcToken },
      );
      expect(receipts.map((receipt) => receipt.status)).toEqual(['delivered']);
    } finally {
      for (const socket of held) socket.destroy();
      stuck.close();
    }
  });
});
