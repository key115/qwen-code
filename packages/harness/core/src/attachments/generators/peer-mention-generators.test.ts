/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: peer-mention-generators.ts の processPeerMentions() のユニットテスト。
// 同じマシンで動いている他の Qwen Code セッション（ピア、peer）をユーザーが `@reviewer` のように指定したとき、
// それを peer_mention 添付（resolved＝一意に解決 など）としてモデルに伝える処理を検証する。
// 重点は「余計なピア列挙（listAllPeers、ソケット走査を伴う比較的重い処理）をしない条件」で、
// 機能フラグが無効・`@` が無い・ファイル/ディレクトリ/エージェントのメンションがすでにその語を使った、の各場合を確認する。
// テスト名の [AC6] 等は設計時の受け入れ条件（Acceptance Criteria）番号【推測】。
//
import { FileAttachment } from '../models/file-attachments.js';
import { DirectoryAttachment } from '../models/file-attachments.js';
import { AgentMentionAttachment } from '../models/agent-attachments.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ENV_FEATURE_PREFIX } from '../../config/brand.js';
import { CROSS_SESSION_FEATURE_NAME } from '../../messaging/cross-session-feature.js';
import {
  baseNameForSession,
  displayNameForSession,
  peerHandle,
  shortRef,
  type PeerEntry,
} from '../../messaging/peer-listing.js';
import type { LivePeerSession } from '../../messaging/session-registry.js';
import type { Attachment } from '../types.js';

// 【補足】vi.hoisted() は vi.mock() の巻き上げ（hoist）より前にモック関数を用意するための仕組み。
// vi.mock のファクトリーはファイル先頭で実行されるので、普通の const では未初期化で参照できない。
const mocks = vi.hoisted(() => ({
  listAllPeers: vi.fn(),
}));

// 【補足】peer-listing.js のうち listAllPeers（稼働中ピアの一覧取得）だけをモックに差し替え、
// 表示名の計算などその他の関数は本物を使う。
vi.mock('../../messaging/peer-listing.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../messaging/peer-listing.js')>();
  return { ...actual, listAllPeers: mocks.listAllPeers };
});

// 【補足】モックを適用した後でテスト対象を読み込むため、トップレベル await の動的 import を使う（ESM ならではの書き方）。
const { processPeerMentions } = await import('./peer-mention-generators.js');

// 【補足】セッション間メッセージ機能を有効にする環境変数名（機能フラグ）。CWD は自セッションの作業ディレクトリ。
const FEATURE_ENV = `${ENV_FEATURE_PREFIX}${CROSS_SESSION_FEATURE_NAME}`;
const CWD = '/home/dev/project';

// 【補足】ピア一覧の 1 件（PeerEntry）を作るヘルパー。name を省くと無名セッションになり、
// 表示名は cwd（作業ディレクトリ）から導かれる。overrides で任意のフィールドを上書きできる。
// `...(cond && { name })` は条件が真のときだけプロパティを足す TypeScript/JavaScript の慣用句。
function peer(
  name: string | undefined,
  socketPath: string,
  overrides: Partial<LivePeerSession> = {},
): PeerEntry {
  const live: LivePeerSession = {
    pid: 100,
    procStart: 0,
    startedAt: Date.now() - 60_000,
    cwd: '/home/dev/project',
    messagingSocketPath: socketPath,
    peerProtocol: 1,
    kind: 'interactive',
    status: 'idle',
    ...(name !== undefined && { name }),
    ...overrides,
  };
  return {
    transport: 'uds',
    address: `uds:${socketPath}`,
    session: live,
    baseName: baseNameForSession(live),
    displayName: displayNameForSession(live),
    handle: peerHandle(socketPath),
    ref: shortRef('session', socketPath),
  };
}

const REVIEWER = peer('reviewer', '/tmp/socks/1.sock');

// 【補足】各テストの前に機能フラグを有効にし、ピアは reviewer 1 件だけが稼働中という状態にする。後片付けでフラグを消す。
beforeEach(() => {
  process.env[FEATURE_ENV] = '1';
  mocks.listAllPeers.mockReset();
  mocks.listAllPeers.mockResolvedValue([REVIEWER]);
});

afterEach(() => {
  delete process.env[FEATURE_ENV];
});

describe('processPeerMentions', () => {
  // 【補足】一意に決まる名前なら status: 'resolved' と候補 1 件の添付を出すこと。
  it('[AC6] emits a resolved attachment for a unique bare name', async () => {
    const result = await processPeerMentions(
      'ask @reviewer to rerun CI',
      CWD,
      [],
    );
    expect(result).toEqual([
      {
        type: 'peer_mention',
        mention: 'reviewer',
        status: 'resolved',
        candidates: [{ label: 'reviewer', detail: '' }],
        total: 1,
      },
    ]);
  });

  // 【補足】機能フラグ（ゲート）が無効なら、添付を出さないだけでなくピアの列挙自体も行わないこと。
  it('[AC1] does nothing and enumerates nothing when the gate is closed', async () => {
    delete process.env[FEATURE_ENV];
    expect(await processPeerMentions('ask @reviewer', CWD, [])).toEqual([]);
    expect(mocks.listAllPeers).not.toHaveBeenCalled();
  });

  // 【補足】入力に `@` が無ければ列挙しない（無駄な処理の回避）。
  it('[AC10] does not enumerate for a prompt with no @', async () => {
    expect(await processPeerMentions('hello world', CWD, [])).toEqual([]);
    expect(mocks.listAllPeers).not.toHaveBeenCalled();
  });

  // 【補足】`@README.md` がすでにファイル添付として処理済み（produced に含まれる）なら、その語はピア名ではないので列挙しない。
  it('[AC10] does not enumerate when a file attachment claimed the token', async () => {
    const produced: Attachment[] = [
      new FileAttachment({
        type: 'file',
        filename: `${CWD}/README.md`,
        content: '# hi',
        displayPath: 'README.md',
      }),
    ];
    expect(await processPeerMentions('read @README.md', CWD, produced)).toEqual(
      [],
    );
    expect(mocks.listAllPeers).not.toHaveBeenCalled();
  });

  it('[AC10] does not enumerate when a directory claimed the token', async () => {
    // ディレクトリ添付は `filename` ではなく `path` で識別される — 見落としやすいフィールド。
    // A directory keys on `path`, not `filename` — the easy field to miss.
    const produced: Attachment[] = [
      new DirectoryAttachment({
        type: 'directory',
        path: `${CWD}/somedir`,
        content: 'total 0',
        displayPath: 'somedir',
      }),
    ];
    expect(await processPeerMentions('list @somedir/', CWD, produced)).toEqual(
      [],
    );
    expect(mocks.listAllPeers).not.toHaveBeenCalled();
  });

  // 【補足】エージェントのメンション（agent_mention）として処理済みの語もピア解決の対象外にする。
  it('[AC10] does not enumerate when an agent mention claimed the token', async () => {
    const produced: Attachment[] = [
      new AgentMentionAttachment({
        type: 'agent_mention',
        agentType: 'reviewer',
      }),
    ];
    expect(await processPeerMentions('ask @reviewer', CWD, produced)).toEqual(
      [],
    );
    expect(mocks.listAllPeers).not.toHaveBeenCalled();
  });

  // 【補足】ファイル名のような形（ドットを含む）の語でも、実際にファイル添付にならなかったならピア名として解決すること。
  it('[AC9, Decision 8] still resolves a token that named no produced file', async () => {
    // The peer's own label contains a dot, so the token matches the file regex
    // — but it resolved to nothing on disk, so it is unclaimed and must reach
    // the peer parser rather than being swallowed by token shape.
    // ピア自身のラベルにドットが含まれるため、この語はファイル名の正規表現に一致する
    // — しかしディスク上では何にも解決されなかったので、誰にも使われていない語であり、
    // 語の形だけで握りつぶさずにピアのパーサーまで届けなければならない。
    const dotted = peer(undefined, '/tmp/socks/2.sock', {
      cwd: '/home/dev/peer-cli-5.1',
    });
    mocks.listAllPeers.mockResolvedValue([dotted]);

    const result = await processPeerMentions(
      `ping @${dotted.displayName} please`,
      CWD,
      [],
    );
    expect(dotted.displayName).toContain('.');
    expect(mocks.listAllPeers).toHaveBeenCalledOnce();
    expect(result).toHaveLength(1);
    expect(result[0].status).toBe('resolved');
  });

  // 【補足】無名セッションのディレクトリ名（core）には、普通の文章中の `@core` で宛先指定させないこと。
  it('does not resolve a bare directory name to an untitled peer', () => {
    // `core` is a live recipient only because a session happens to run in
    // /work/core. Ordinary prose must not address it.
    // `core` が稼働中の宛先になるのは、たまたまセッションが /work/core で動いているからにすぎない。
    // 通常の文章でそれを宛先にしてはならない。
    const dir = peer(undefined, '/tmp/socks/3.sock', { cwd: '/work/core' });
    mocks.listAllPeers.mockResolvedValue([dir]);
    return expect(
      processPeerMentions('look at the @core module', CWD, []),
    ).resolves.toEqual([]);
  });

  // 【補足】どのピアにも一致しない名前なら何も出さない。
  it('[AC8] emits nothing when the name matches no peer', async () => {
    expect(await processPeerMentions('ask @nobody', CWD, [])).toEqual([]);
  });

  // 【補足】ピア一覧はキャッシュせず毎回読み直すこと（セッションは随時起動・終了するため）。
  it('[AC11] reads the listing fresh on every call', async () => {
    await processPeerMentions('ask @reviewer', CWD, []);
    await processPeerMentions('ask @reviewer', CWD, []);
    expect(mocks.listAllPeers).toHaveBeenCalledTimes(2);
  });

  // 【補足】稼働中のピアが 1 つも無ければ何も出さない。
  it('emits nothing when no peers are live', async () => {
    mocks.listAllPeers.mockResolvedValue([]);
    expect(await processPeerMentions('ask @reviewer', CWD, [])).toEqual([]);
  });
});
