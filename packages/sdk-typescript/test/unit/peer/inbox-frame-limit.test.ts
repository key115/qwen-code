/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildAuthLine,
  buildUserFrame,
  encodePeerFrame,
  MAX_FRAME_CHARS,
} from '../../../src/peer/frames.js';
import { startPeerInbox, type PeerInbox } from '../../../src/peer/inbox.js';
import { makeTempRoot, noUnixSockets } from './helpers.js';

// 【補足】このファイルの役割: src/peer/inbox.ts（peer の受信サーバー）の「1 行あたりのフレーム長上限
// （MAX_FRAME_CHARS）」の判定を、境界値で精密に検証する。巨大な行を際限なく溜め込むとメモリーを食い潰されるため、
// 上限を超えた時点で接続を destroy し、それ以降の行も処理しない。一方、上限ちょうどの行は受け付ける。
// 実際のソケットではなく、node:net の createServer をモックし、EventEmitter で作った偽ソケットに
// 'data' イベントを任意の分割で送り込むことで、チャンクの区切り方を自由に制御している。

// 【補足】node:net は本物を読み込みつつ createServer だけをモック（vi.fn）に差し替える。
vi.mock('node:net', async (importOriginal) => ({
  ...(await importOriginal<typeof net>()),
  createServer: vi.fn(),
}));

// 【補足】inbox は起動時に既存ソケットの生死を probe する。偽サーバー環境なので常に 'dead'（再利用してよい）を返させる。
vi.mock('../../../src/peer/client.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/peer/client.js')>()),
  probePeerSocketVerdict: vi.fn().mockResolvedValue('dead'),
}));

// 【補足】改行を除いた長さがちょうど length 文字になる user フレーム行（末尾に改行付き）を作る。
// 空本文でのエンコード長からオーバーヘッド（JSON の枠の文字数）を求め、残りを 'x' で埋める。
function frameOfLength(length: number): string {
  const frame = buildUserFrame({ content: '' });
  const overhead = encodePeerFrame(frame).length - 1;
  frame.message.content = 'x'.repeat(length - overhead);
  return encodePeerFrame(frame);
}

describe.skipIf(noUnixSockets)('peer inbox frame limits', () => {
  let root: string;
  let inbox: PeerInbox;
  let socket: EventEmitter & { destroy: () => void };
  const onFrame = vi.fn();

  // 【補足】各テストの準備手順:
  // 1. listen/close/unref だけを持つ偽サーバーを createServer の戻り値にする（listen はソケットファイル代わりの空ファイルを作る）。
  // 2. startPeerInbox で inbox を起動する。
  // 3. 偽ソケットを作り、createServer に渡された接続ハンドラー（accept）を直接呼んで「接続が来た」状態にする。
  // 4. 正しい認証行を送って認証を済ませ、以降のテストでフレーム行だけを送れるようにする。
  beforeEach(async () => {
    vi.clearAllMocks();
    root = makeTempRoot();
    const server = Object.assign(new EventEmitter(), {
      listen: (target: string, onListening: () => void) => {
        fs.writeFileSync(target, '');
        onListening();
      },
      close: (onClose: () => void) => onClose(),
      unref: vi.fn(),
    });
    vi.mocked(net.createServer).mockReturnValue(
      server as unknown as net.Server,
    );
    inbox = await startPeerInbox({
      socketPath: path.join(root, 'inbox.sock'),
      requiredToken: 'token',
      onFrame,
      keepAlive: false,
    });
    socket = Object.assign(new EventEmitter(), {
      setEncoding: vi.fn(),
      unref: vi.fn(),
      destroy: vi.fn(() => socket.emit('close')),
      end: vi.fn(),
    });
    const accept = vi.mocked(net.createServer).mock.calls[0]?.[1];
    if (!accept) throw new Error('Expected the inbox connection listener');
    accept(socket as unknown as net.Socket);
    socket.emit('data', buildAuthLine('token'));
  });

  afterEach(async () => {
    await inbox.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it.each([false, true])(
    // 【補足】上限 +1 文字のフレームは、1 チャンクで来ても 2 チャンクに分かれて来ても拒否し、
    // 同じチャンクで後ろに続く正しいフレームも処理せずに接続を 1 回 destroy する。
    'rejects an oversized completed frame and the remaining batch (split: %s)',
    (split) => {
      const frame = frameOfLength(MAX_FRAME_CHARS + 1);
      if (split) socket.emit('data', frame.slice(0, MAX_FRAME_CHARS - 10));
      socket.emit(
        'data',
        (split ? frame.slice(MAX_FRAME_CHARS - 10) : frame) +
          encodePeerFrame(buildUserFrame({ content: 'after overflow' })),
      );
      expect(onFrame).not.toHaveBeenCalled();
      expect(socket.destroy).toHaveBeenCalledOnce();
    },
  );

  // 【補足】ちょうど上限の長さのフレームは受け付ける（境界値の内側）。
  it('accepts a completed frame exactly at the limit', () => {
    socket.emit('data', frameOfLength(MAX_FRAME_CHARS));
    expect(onFrame).toHaveBeenCalledOnce();
    expect(socket.destroy).not.toHaveBeenCalled();
  });

  // 【補足】1 チャンク内に「正常 → 上限超え → 正常」が並ぶ場合、上限超えより前のものだけ処理する。
  it('delivers valid frames before an oversized frame but not after it', () => {
    socket.emit(
      'data',
      encodePeerFrame(buildUserFrame({ content: 'before overflow' })) +
        frameOfLength(MAX_FRAME_CHARS + 1) +
        encodePeerFrame(buildUserFrame({ content: 'after overflow' })),
    );
    expect(onFrame).toHaveBeenCalledOnce();
    expect(onFrame).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.objectContaining({ content: 'before overflow' }),
      }),
    );
    expect(socket.destroy).toHaveBeenCalledOnce();
  });

  // 【補足】上限ちょうどの本文が届いた時点ではまだ行が完結していないが、それを上限超えと誤判定せず、
  // 後のチャンクで改行が届いたら 1 フレームとして処理する（改行文字は長さに数えない）。
  it('accepts an at-limit frame whose newline arrives in a later chunk', () => {
    const frame = frameOfLength(MAX_FRAME_CHARS);
    socket.emit('data', frame.slice(0, -1));
    expect(onFrame).not.toHaveBeenCalled();
    expect(socket.destroy).not.toHaveBeenCalled();

    socket.emit('data', '\n');
    expect(onFrame).toHaveBeenCalledOnce();
    expect(socket.destroy).not.toHaveBeenCalled();
  });

  // 【補足】上限は「1 行ごと」に測る。半分強の長さの 2 行を 1 チャンクで送ると合計は上限を超えるが、両方受け付ける。
  it('measures individual lines instead of the total batch size', () => {
    const frame = frameOfLength(MAX_FRAME_CHARS / 2 + 1);
    socket.emit('data', frame + frame);
    expect(onFrame).toHaveBeenCalledTimes(2);
    expect(socket.destroy).not.toHaveBeenCalled();
  });

  // 【補足】改行がまだ来ていない未完の行でも、上限を超えた時点で拒否する（改行を待って溜め込み続けない）。
  it('still rejects an oversized unfinished line', () => {
    socket.emit('data', 'x'.repeat(MAX_FRAME_CHARS + 1));
    expect(onFrame).not.toHaveBeenCalled();
    expect(socket.destroy).toHaveBeenCalledOnce();
  });
});
