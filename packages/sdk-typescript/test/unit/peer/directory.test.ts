/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  advertisablePeerAddress,
  reachableEntries,
  resolvePeerTarget,
  suggestPeerNames,
  toDirectoryEntry,
  type PeerDirectoryEntry,
} from '../../../src/peer/directory.js';
import { peerRef } from '../../../src/peer/label.js';
import type { SessionRecord } from '../../../src/peer/registry.js';

// 【補足】このファイルの役割: src/peer/directory.ts（宛先ディレクトリ＝「誰に送れるか」の一覧と宛先名解決）のテスト。
// - toDirectoryEntry: 登録簿のレコードを表示・宛先指定用のエントリーに変換（名前の正規化、kind の既定値 'tui'）。
// - reachableEntries: ソケットを probe して応答するものだけ残す。同じセッションの重複（twin）は最新を残す。
// - resolvePeerTarget: 利用者が入力した宛先文字列（名前、`名前 [ref]`、`[ref]`、ref 単体）を 1 件に解決する。
//   同名が複数あれば 'ambiguous'（曖昧）として推測で選ばない（誤送信防止）。
// - advertisablePeerAddress / suggestPeerNames: 表示用アドレスと、入力ミス時の候補提示。
// ref は sessionId から作る短い識別子（label.ts の peerRef）。

// 【補足】テスト用のセッションレコードを作るファクトリー。Partial<T> は「T の全プロパティを省略可能にした型」で、
// 必要な項目だけ上書きできる。
function record(overrides: Partial<SessionRecord> = {}): SessionRecord {
  const sessionId = overrides.sessionId ?? 'session-a';
  return {
    schemaVersion: 1,
    pid: 100,
    procStart: null,
    pidNs: null,
    sessionId,
    cwd: '/w/a',
    name: 'alpha',
    startedAt: 1,
    qwenVersion: null,
    ipcPath: `/tmp/${sessionId}.sock`,
    ipcToken: 'tok',
    ...overrides,
  };
}

function entry(name: string, sessionId: string): PeerDirectoryEntry {
  return toDirectoryEntry(record({ name, sessionId }))!;
}

describe('toDirectoryEntry', () => {
  // 【補足】kind が無い古いレコードは 'tui' と見なし、名前や cwd 中の改行・双方向制御文字（U+202E）は
  // 空白に置き換えて 1 行の安全な表示にすることを確認する。
  it('reads a record without a kind as tui, and flattens what it shows', () => {
    const peer = toDirectoryEntry(
      record({ name: 'al\npha', cwd: '/w/\u202ea' }),
    );
    expect(peer).toMatchObject({
      name: 'al pha',
      cwd: '/w/ a',
      kind: 'tui',
      ref: peerRef('session-a'),
    });
  });

  // 【補足】受信ソケット（ipcPath）が無い、または正規化後に名前が空になるレコードは宛先にできないので null。
  it('has nothing to address without an inbox or a name', () => {
    expect(toDirectoryEntry(record({ ipcPath: undefined }))).toBeNull();
    expect(toDirectoryEntry(record({ name: '\n\t' }))).toBeNull();
  });
});

describe('reachableEntries', () => {
  // 【補足】同じソケットパスを共有するレコードが複数あっても probe は 1 アドレスにつき 1 回（計 2 回）だけ行い、
  // 'alive' と判定されたアドレスのレコードだけを残す。probe はモック（vi.fn）で、実際の接続はしない。
  it('dials each address once, and keeps only what answers', async () => {
    const probe = vi.fn(async (socketPath: string) =>
      socketPath === '/tmp/shared.sock'
        ? ('alive' as const)
        : ('dead' as const),
    );
    const peers = await reachableEntries(
      [
        record({ sessionId: 's1', name: 'one', ipcPath: '/tmp/shared.sock' }),
        record({ sessionId: 's2', name: 'two', ipcPath: '/tmp/shared.sock' }),
        record({ sessionId: 's3', name: 'three', ipcPath: '/tmp/gone.sock' }),
      ],
      probe,
    );
    expect(probe).toHaveBeenCalledTimes(2);
    expect(peers.map((peer) => peer.name).sort()).toEqual(['one', 'two']);
  });

  // 【補足】probe が 'unknown'（生死を判断できない）なら、一覧には載せない。
  it('does not advertise an address whose probe established nothing', async () => {
    const peers = await reachableEntries([record()], async () => 'unknown');
    expect(peers).toEqual([]);
  });

  // 【補足】同じ sessionId・同じ名前で 2 つのプロセスがある（例: セッションを再開した直後）場合、
  // startedAt が新しい方だけを残す。
  it('keeps the newest of two processes running one session under one name', async () => {
    const peers = await reachableEntries(
      [
        record({ ipcPath: '/tmp/old.sock', startedAt: 1 }),
        record({ ipcPath: '/tmp/new.sock', startedAt: 2 }),
      ],
      async () => 'alive',
    );
    expect(peers).toHaveLength(1);
    expect(peers[0]?.ipcPath).toBe('/tmp/new.sock');
  });
});

describe('resolvePeerTarget', () => {
  const alpha = entry('alpha', 'session-a');
  const beta = entry('beta', 'session-b');
  const peers = [alpha, beta];

  // 【補足】受け付ける宛先の書き方 4 種（前後の空白・ref の大文字小文字は無視）がすべて同じ 1 件に解決され、
  // 該当なし・空白のみは { kind: 'none' } になること。
  it('resolves a name, name [ref], [ref] and a bare ref', () => {
    for (const target of [
      'alpha',
      ` alpha [${alpha.ref}] `,
      `[${alpha.ref}]`,
      alpha.ref.toUpperCase(),
    ]) {
      expect(resolvePeerTarget(peers, target)).toEqual({
        kind: 'one',
        peer: alpha,
      });
    }
    expect(resolvePeerTarget(peers, 'gamma')).toEqual({ kind: 'none' });
    expect(resolvePeerTarget(peers, '  ')).toEqual({ kind: 'none' });
  });

  // 【補足】同名 2 件なら名前だけでは 'ambiguous'。`名前 [ref]` で指定すれば一意に選べる。
  it('refuses to pick between two sessions that share a name', () => {
    const twin = entry('alpha', 'session-c');
    const result = resolvePeerTarget([alpha, twin], 'alpha');
    expect(result.kind).toBe('ambiguous');
    expect(resolvePeerTarget([alpha, twin], `alpha [${twin.ref}]`)).toEqual({
      kind: 'one',
      peer: twin,
    });
  });

  // 【補足】別セッションの ref と同じ文字列を名前に付けた「なりすまし（impostor）」がいる場合、
  // ref 指定でも曖昧扱いにする。どちらかを勝手に選ぶと、なりすまし側へ誤送信しうるため。
  it('treats a name that equals another session ref as a claim from both', () => {
    const impostor = entry(alpha.ref, 'session-z');
    expect(resolvePeerTarget([alpha, impostor], alpha.ref).kind).toBe(
      'ambiguous',
    );
  });

  // 【補足】名前自体に角括弧を含む場合（'notes [abcd]'）も、`名前 [ref]` と誤解せずその名前として一致すること。
  it('matches a literal bracketed name as itself', () => {
    const bracketed = entry('notes [abcd]', 'session-n');
    expect(resolvePeerTarget([bracketed], 'notes [abcd]')).toEqual({
      kind: 'one',
      peer: bracketed,
    });
  });
});

describe('advertisablePeerAddress and suggestPeerNames', () => {
  // 【補足】表示用アドレスは、名前が一意なら名前だけ、同名がいれば `名前 [ref]` にする。
  it('prints the bare name when it is unique, and adds the ref when it is not', () => {
    const alpha = entry('alpha', 'session-a');
    const twin = entry('alpha', 'session-c');
    expect(advertisablePeerAddress(alpha, [alpha])).toBe('alpha');
    expect(advertisablePeerAddress(alpha, [alpha, twin])).toBe(
      `alpha [${alpha.ref}]`,
    );
  });

  // 【補足】入力ミス時の候補提示。前方一致（app-server）を部分一致（my-app）より先に並べ、
  // 'app [12' のように ref 部分が壊れた入力でも名前部分から候補を出す。空入力では候補なし。
  it('suggests prefix matches first, from a bracketed typo too', () => {
    const peers = [
      entry('my-app', 's1'),
      entry('app-server', 's2'),
      entry('docs', 's3'),
    ];
    expect(suggestPeerNames(peers, 'app [12')).toEqual([
      'app-server',
      'my-app',
    ]);
    expect(suggestPeerNames(peers, '')).toEqual([]);
  });
});

describe('directory — twins and contested names', () => {
  it('adds the ref to a suggestion whose name another session shares', () => {
    const first = entry('app', 's1');
    const second = entry('app', 's2');
    const peers = [first, second, entry('docs', 's3')];
    expect(suggestPeerNames(peers, 'ap').sort()).toEqual(
      [`app [${first.ref}]`, `app [${second.ref}]`].sort(),
    );
  });

  // 【補足】重複（twin）から最新を選ぶ前に、応答しないものを除外すること。順序が逆だと、
  // 新しいが死んでいるコピーが選ばれて生きている方が隠れてしまう。
  it('drops a twin that does not answer before picking the newest, so a dead copy never shadows a live one', async () => {
    const peers = await reachableEntries(
      [
        record({ ipcPath: '/tmp/alive.sock', startedAt: 1 }),
        record({ ipcPath: '/tmp/dead.sock', startedAt: 2 }),
      ],
      async (socketPath) =>
        socketPath === '/tmp/alive.sock' ? 'alive' : 'dead',
    );
    expect(peers.map((peer) => peer.ipcPath)).toEqual(['/tmp/alive.sock']);
  });

  // 【補足】collapseTwins: false なら重複を両方残す。sessionId も同じなので ref でも区別できず、
  // 名前は曖昧になり、表示用アドレスも作れない（undefined）。
  it('keeps both twins when asked not to collapse them, which makes the name ambiguous', async () => {
    const peers = await reachableEntries(
      [
        record({ ipcPath: '/tmp/a.sock', startedAt: 1 }),
        record({ ipcPath: '/tmp/b.sock', startedAt: 2 }),
      ],
      async () => 'alive',
      { collapseTwins: false },
    );
    expect(peers).toHaveLength(2);
    expect(resolvePeerTarget(peers, 'alpha').kind).toBe('ambiguous');
    expect(peers.map((peer) => advertisablePeerAddress(peer, peers))).toEqual([
      undefined,
      undefined,
    ]);
  });
});
