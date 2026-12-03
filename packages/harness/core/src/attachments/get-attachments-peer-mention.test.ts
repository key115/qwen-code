/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Surface gating for `peer_mention` at the pipeline level.
 *
 * The generator's own behaviour is covered in
 * `generators/peer-mention-generators.test.ts`; what is pinned here is the one
 * thing only `getAttachments` can answer — that the mention pass runs for a
 * prompt a human typed into the composer and for nothing else.
 *
 * 日本語
 * `peer_mention`（他セッションへの @メンション）を、パイプライン全体のレベルで
 * 「どの入口（surface）で有効になるか」という観点から検証する。
 *
 * ジェネレーター自体の振る舞いは `generators/peer-mention-generators.test.ts` で
 * 検証済み。ここで固定するのは `getAttachments` にしか答えられない 1 点、つまり
 * メンション処理は「人間がコンポーザー（TUI の入力欄）に打ち込んだプロンプト」に対してのみ
 * 実行され、それ以外では一切実行されないことである。
 *
 * 【補足】このファイルの役割: attachments/get-attachments.ts の getAttachments() が
 * オプション `isTuiPrompt` によってピアメンション処理（processPeerMentions）を
 * ゲートしていることのテスト。ピアの列挙はローカルのソケット等を見に行くコストがあり、
 * しかもターンの内容を書き換えるため、SDK など後から追加された入口で勝手に動かない
 * ように既定値を false にしている。その「既定で無効」という契約を守るためのテスト群。
 * ([AC6] などの番号は設計書の受け入れ条件（Acceptance Criteria）の番号。)
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ENV_FEATURE_PREFIX } from '../config/brand.js';
import { CROSS_SESSION_FEATURE_NAME } from '../messaging/cross-session-feature.js';
import type { LivePeerSession, PeerEntry } from '../messaging/index.js';

// 【補足】ピア一覧の取得（listAllPeers）だけをモックに差し替える。vi.hoisted() は
// vi.mock() のファクトリ（ファイル先頭へ巻き上げられて import より先に実行される）から
// 参照できるよう、モック関数も同じタイミングで先に作っておくための仕組み。
// listAllPeers が呼ばれたかどうかで「メンション処理が走ったか」を判定する。
const mocks = vi.hoisted(() => ({
  listAllPeers: vi.fn(),
}));

// 【補足】importOriginal で本物のモジュールを読み込み、listAllPeers だけ差し替える
// （部分モック）。baseNameForSession などの補助関数は本物を使う。
vi.mock('../messaging/peer-listing.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../messaging/peer-listing.js')>();
  return { ...actual, listAllPeers: mocks.listAllPeers };
});

// 【補足】モック定義の後に動的 import（トップレベル await）で対象モジュールを読み込み、
// モック済みの peer-listing が確実に使われるようにしている。
const { createAttachmentContext, getAttachments } = await import(
  './get-attachments.js'
);
const { baseNameForSession, displayNameForSession, peerHandle, shortRef } =
  await import('../messaging/peer-listing.js');

// 【補足】クロスセッション機能（他セッションへのメッセージ送信）を有効化する環境変数名。
// この機能フラグが立っていないとピアメンション処理はそもそも動かないため、
// beforeEach で '1' を設定し、afterEach で削除して他テストへ漏らさない。
const FEATURE_ENV = `${ENV_FEATURE_PREFIX}${CROSS_SESSION_FEATURE_NAME}`;

// 【補足】テスト用のピア 1 件（名前 'reviewer' の対話型セッション）を作る。
// UDS（Unix ドメインソケット）経由で到達できる生存中セッションという想定。
// プロンプト中の '@reviewer' がこのピアに解決されることを狙っている。
function reviewer(): PeerEntry {
  const socketPath = '/tmp/socks/1.sock';
  const live: LivePeerSession = {
    pid: 100,
    procStart: 0,
    startedAt: Date.now(),
    cwd: '/home/dev/project',
    messagingSocketPath: socketPath,
    peerProtocol: 1,
    kind: 'interactive',
    status: 'idle',
    name: 'reviewer',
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

// 【補足】'@reviewer' を含むプロンプトで getAttachments() を呼ぶヘルパー。
// skipSkillDiscovery: true はスキル探索という無関係な処理を省いてテストを軽くするため。
// options で isTuiPrompt の有無・値だけを変えて比較する。
async function collect(options: Record<string, unknown>) {
  const ctx = createAttachmentContext('/workspace', 'agent-1');
  return getAttachments('ask @reviewer to rerun CI', ctx, [], null, {
    skipSkillDiscovery: true,
    ...options,
  });
}

beforeEach(() => {
  process.env[FEATURE_ENV] = '1';
  mocks.listAllPeers.mockReset();
  mocks.listAllPeers.mockResolvedValue([reviewer()]);
});

afterEach(() => {
  delete process.env[FEATURE_ENV];
});

describe('getAttachments: peer_mention surface gating', () => {
  // 【補足】正常系: TUI から入力された（isTuiPrompt: true）なら peer_mention 添付が 1 件出る。
  it('emits the mention for a prompt typed into the composer', async () => {
    const results = await collect({ isTuiPrompt: true });
    expect(results.filter((a) => a.type === 'peer_mention')).toHaveLength(1);
  });

  it('[AC12] emits nothing when the option is omitted', async () => {
    // 【補足】オプション省略（既定値）では出ないこと、かつ listAllPeers すら呼ばれない
    // （コストのかかる列挙も行わない）ことを確認する。
    // The default, not an explicit false: a surface added later must inherit
    // nothing.
    // 日本語
    // 明示的な false ではなく既定値で確認する: 後から追加された入口は何も引き継いではならない。
    const results = await collect({});
    expect(results.filter((a) => a.type === 'peer_mention')).toHaveLength(0);
    expect(mocks.listAllPeers).not.toHaveBeenCalled();
  });

  // 【補足】入口が明示的に非 TUI（isTuiPrompt: false）と宣言した場合も無効であること。
  it('[AC12] emits nothing when the surface declares itself non-TUI', async () => {
    const results = await collect({ isTuiPrompt: false });
    expect(results.filter((a) => a.type === 'peer_mention')).toHaveLength(0);
    expect(mocks.listAllPeers).not.toHaveBeenCalled();
  });

  // 【補足】input が null の呼び出し（ツール実行後の継続ターン = inter-turn）では、
  // isTuiPrompt: true でもメンション処理が走らないこと。人間の入力が無いので当然対象外。
  it('[AC12] does not run on an inter-turn call, which has no input', async () => {
    const ctx = createAttachmentContext('/workspace', 'agent-1');
    await getAttachments(null, ctx, [], null, {
      skipSkillDiscovery: true,
      isTuiPrompt: true,
    });
    expect(mocks.listAllPeers).not.toHaveBeenCalled();
  });

  // 【補足】@メンションを含まないプロンプトではピア列挙をしない（無駄なコストを避ける）こと。
  it('[AC10] does not enumerate for a prompt with no mention', async () => {
    const ctx = createAttachmentContext('/workspace', 'agent-1');
    await getAttachments('nothing to see here', ctx, [], null, {
      skipSkillDiscovery: true,
      isTuiPrompt: true,
    });
    expect(mocks.listAllPeers).not.toHaveBeenCalled();
  });
});
