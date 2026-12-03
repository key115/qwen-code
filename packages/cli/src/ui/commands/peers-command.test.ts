/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `/peers` スラッシュコマンド（peers-command.ts）の単体テスト。
// `/peers` は、同じマシン上の別セッション（peer）から届き「保留（held）」されたメッセージを
// 一覧表示し、accept（解放）/ deny（拒否）する審査画面。加えて信頼済みコントローラーの一覧・取り消しも扱う。
// peer が送る本文・送信者名・msgId は「信頼できない入力」なので、テストの多くは次のセキュリティ上の性質を確かめる:
//   1. 表示時に改行・端末制御文字を除去し、審査画面そのものを偽装されないこと
//   2. 一覧表示（listing）をしてからでないと決定できず、一覧後に中身が差し替わったら決定を拒否すること
//   3. 短縮 ID が曖昧なときに推測で選ばないこと
// また、機能が無効なとき・ソケットの bind に失敗したときに、原因ごとに正しい対処法を案内することも確認する。
// 本物の PeerMessaging（packages/cli/src/peerMessaging/peer-messaging.ts）の代わりに Fake オブジェクトを使う。
import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { HeldMessage } from '@qwen-code/qwen-code-core';

// Stubbed rather than loaded for real: the command needs a few pure helpers
// from core, and pulling the barrel in drags the whole module graph
// behind it. The wording assertions below only depend on these stubs; the
// stubs mirror the real helpers, whose behavior is pinned by core's own
// tests (peer-envelope.test.ts, peer-frames.test.ts, and for the inbox
// failure renderer, uds-inbox.test.ts).
// 日本語
// 本物を読み込まずスタブにしている理由: コマンドが core から必要とするのは少数の純粋なヘルパー関数だけで、
// バレル（index から全部 re-export するモジュール）を読み込むとその背後のモジュール群が丸ごと付いてくるため。
// 以下の文言アサーションはこれらのスタブにのみ依存する。スタブは本物のヘルパーを模倣しており、
// 本物の挙動は core 側のテスト（peer-envelope.test.ts、peer-frames.test.ts、受信箱の失敗表示は uds-inbox.test.ts）で固定されている。
// 【補足】inboxFailure は「直近の受信箱（inbox）ソケット作成失敗」を差し替えるための可変な入れ物。
// vi.hoisted() で包むのは、vi.mock() のファクトリがファイル先頭へ巻き上げ（hoist）られて import より先に実行されるため、
// そこから参照する変数も同様に先に初期化しておく必要があるから。
const inboxFailure = vi.hoisted(() => ({
  current: null as null | {
    cause: string;
    socketPath: string;
    detail: string;
    hint: string;
    attempts: number;
  },
}));

/**
 * Stands in for the on-disk controller registry. The file format and its
 * failure modes are core's business (peer-controllers.test.ts); what this
 * file checks is what `/peers` renders and revokes.
 *
 * 日本語
 * ディスク上のコントローラー登録簿（registry）の代役。ファイル形式とその失敗モードは core 側の責務
 * （peer-controllers.test.ts）で、このファイルが確かめるのは `/peers` が何を表示し、何を取り消すかである。
 * 【補足】records が登録済みコントローラー、listThrows / removeThrows に文字列を入れると
 * 一覧取得・削除がそのメッセージで例外を投げる（読み書き失敗のシミュレーション）。
 */
const controllers = vi.hoisted(() => ({
  records: [] as Array<{
    id: string;
    label: string;
    createdAt: number;
    tokenHash?: string;
  }>,
  listThrows: null as string | null,
  removeThrows: null as string | null,
}));

// 【補足】@qwen-code/qwen-code-core を丸ごとこのオブジェクトに置き換える（importOriginal を使わない完全モック）。
// peers-command.ts が使う関数だけを、本物と同じ振る舞いになるよう簡略実装している。
vi.mock('@qwen-code/qwen-code-core', () => ({
  getLastPeerInboxFailure: () => inboxFailure.current,
  // Mirrors the real renderer's `foreign_owner` branch (uds-inbox.ts).
  // The previous stub interpolated `failure.cause`, a machine token the
  // real helper emits for no cause at all, so the assertion below could
  // not have failed against anything production produces.
  // 本物の表示関数（uds-inbox.ts）の `foreign_owner` 分岐を模倣している。
  // 以前のスタブは `failure.cause`（本物は文言に一切出さない機械向けトークン）を埋め込んでいたため、
  // 下のアサーションは本番が出すどの出力に対しても失敗しえなかった。
  describePeerInboxFailure: (failure: { socketPath: string; hint: string }) =>
    // The real branch renders the socket's *directory*, not the socket.
    // 本物の分岐はソケットそのものではなく、ソケットの「ディレクトリ」を表示する。
    `"${failure.socketPath.replace(/\/[^/]*$/, '')}" belongs to another user. ${failure.hint}`,
  // 【補足】保留理由の説明文。workspace スコープのポリシーなら「リポジトリ設定が保留している」、
  // mode-mismatch（このセッションは一部操作を個別審査なしで実行できるが送信元はそうでない）ならその旨を返す。
  describeHoldCause: (cause: string, scope?: string) =>
    scope === 'workspace'
      ? "this repository's settings hold incoming peer messages"
      : cause === 'mode-mismatch'
        ? 'this session can apply some actions without per-action review and the sender does not'
        : `held (${cause})`,
  // 【補足】peer が指定した文字列を 1 行に平坦化する。制御文字（Cc）・書式文字（Cf）・行/段落区切り（Zl/Zp）を
  // 空白に置き換え、200 コードポイントを超えたら省略記号（…）で切る。正規表現の `u` フラグで \p{...}（Unicode プロパティ）が使える。
  flattenPeerLabel: (value: string) => {
    const oneLine = value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ').trim();
    const points = Array.from(oneLine);
    return points.length > 200
      ? `${points.slice(0, 199).join('')}\u2026`
      : oneLine;
  },
  // 【補足】msgId の正規化（ハイフン除去・小文字化）。短縮 ID の照合はこの形で行う。
  canonicalizeMsgId: (msgId: string) => msgId.replace(/-/g, '').toLowerCase(),
  listPeerControllers: async () => {
    if (controllers.listThrows) throw new Error(controllers.listThrows);
    return controllers.records;
  },
  // 【補足】大文字小文字を無視して id が一致するレコードを登録簿から取り除き、そのレコードを返す（無ければ null）。
  removePeerController: async (id: string) => {
    if (controllers.removeThrows) throw new Error(controllers.removeThrows);
    const index = controllers.records.findIndex(
      (record) => record.id.toLowerCase() === id.trim().toLowerCase(),
    );
    if (index === -1) return null;
    return controllers.records.splice(index, 1)[0];
  },
}));

import {
  formatHeldList,
  peersCommand,
  resolveHeld,
  shortId,
} from './peers-command.js';
import type { CommandContext } from './types.js';

// 【補足】テスト用の保留メッセージ（HeldMessage）を作るファクトリ関数。
// over で指定した項目だけを上書きし、それ以外は既定値（type: 'user'、本文 'do a thing'、cause: 'mode-mismatch'、heldAt: 1000）を入れる。
// `...(cond ? { key: value } : {})` は、値が指定されたときだけそのキーを持たせる書き方
// （キー自体の有無で挙動が変わる箇所があるため、undefined を入れずにキーごと省いている）。
function held(over: {
  msgId: string;
  content?: string;
  fromName?: string;
  cause?: HeldMessage['cause'];
  policyScope?: HeldMessage['policyScope'];
  heldAt?: number;
  monotonicAt?: number;
  selfSent?: true;
  controller?: HeldMessage['controller'];
  toSessionId?: string;
}): HeldMessage {
  return {
    frame: {
      msgV: 1,
      msgId: over.msgId,
      type: 'user',
      priority: 'next',
      from: '/tmp/peer.sock',
      ...(over.fromName !== undefined ? { fromName: over.fromName } : {}),
      ...(over.toSessionId !== undefined
        ? { toSessionId: over.toSessionId }
        : {}),
      message: { role: 'user', content: over.content ?? 'do a thing' },
    },
    cause: over.cause ?? 'mode-mismatch',
    ...(over.policyScope !== undefined
      ? { policyScope: over.policyScope }
      : {}),
    heldAt: over.heldAt ?? 1_000,
    ...(over.monotonicAt !== undefined
      ? { monotonicAt: over.monotonicAt }
      : {}),
    ...(over.selfSent ? { selfSent: over.selfSent } : {}),
    ...(over.controller !== undefined ? { controller: over.controller } : {}),
  };
}

// 【補足】PeerMessaging（受信メッセージを管理する本物のクラス）のうち、`/peers` が使うメソッドだけを持つ偽物の型。
// - getHeld: 現在保留中のメッセージ一覧
// - getHeldExpiryMs: セッションごとの保留の有効期限（ミリ秒、期限なしなら null）
// - decide: msgId と 'approve' / 'deny' を受け取り、結果（'done' / 'gone' / 'failed'）を返す
// - forgetController: 取り消したコントローラー由来の保留を通常の peer メッセージ扱いに戻し、その件数を返す
// - recordHeldListing / heldSetChangedSinceListing: 「一覧表示した時点の内容」を記録し、その後変化したかを判定する
interface Fake {
  getHeld: () => readonly HeldMessage[];
  getHeldExpiryMs: (sessionId?: string) => number | null;
  decide: ReturnType<typeof vi.fn>;
  forgetController: ReturnType<typeof vi.fn>;
  recordHeldListing: ReturnType<typeof vi.fn>;
  heldSetChangedSinceListing: () => boolean;
}

// 【補足】`/peers` に渡す CommandContext を組み立てる。
// peerMessaging が null なら「受信箱がない（機能オフ・起動失敗など）」状態を表す。
// crossSessionMessaging は統合済み設定 agents.crossSessionMessaging の値、scopes は user / workspace など
// スコープ別の設定、suppression は safe mode / bare mode（どちらもセッション間メッセージングを無効化する）の指定。
function makeContext(
  peerMessaging: Fake | null,
  crossSessionMessaging?: unknown,
  scopes: Record<string, unknown> = {},
  suppression: { isSafeMode?: boolean; getBareMode?: boolean } = {},
): CommandContext {
  return {
    services: {
      peerMessaging,
      settings: { merged: { agents: { crossSessionMessaging } }, ...scopes },
      // The gate reads the two session-level suppressions off the Config,
      // so the double models them rather than stubbing the answer: a case
      // where the flags and the setting disagree stays expressible, and the
      // message can be checked against the cause it actually derived.
      // ゲート（機能が有効かの判定）はセッション単位の 2 つの抑止フラグを Config から読むので、
      // 答えをスタブするのではなくフラグそのものを模倣している。こうすると、フラグと設定が食い違うケースも表現でき、
      // メッセージが実際に導き出した原因と合っているかを確認できる。
      config: {
        isSafeMode: () => suppression.isSafeMode === true,
        getBareMode: () => suppression.getBareMode === true,
      },
    },
  } as unknown as CommandContext;
}

// 【補足】`/peers <args>` を実行し、結果がメッセージ（type: 'message'）であることを確かめて
// messageType と content だけを返すヘルパー。多くのテストはこれ経由でコマンドを呼ぶ。
async function run(
  peerMessaging: Fake | null,
  args: string,
  crossSessionMessaging?: unknown,
  scopes?: Record<string, unknown>,
): Promise<{ messageType: string; content: string }> {
  const result = await peersCommand.action!(
    makeContext(peerMessaging, crossSessionMessaging, scopes),
    args,
  );
  if (!result || result.type !== 'message') {
    throw new Error('expected a message result');
  }
  return { messageType: result.messageType, content: result.content };
}

// 【補足】各テストで共有する状態。
// - messages: Fake.getHeld() が返す「現在の保留メッセージ」（テスト内で差し替えて状態変化を再現する）
// - fake: Fake の実体
// - listed: 最後に一覧表示したときの (id, heldAt) の記録。null は「まだ一度も一覧していない」
let messages: HeldMessage[];
let fake: Fake;
let listed: ReadonlyArray<{ id: string; heldAt: number }> | null;

beforeEach(() => {
  messages = [];
  listed = null;
  controllers.records = [];
  controllers.listThrows = null;
  controllers.removeThrows = null;
  fake = {
    getHeld: () => messages,
    getHeldExpiryMs: () => null,
    decide: vi.fn(() => 'done'),
    forgetController: vi.fn(() => 0),
    recordHeldListing: vi.fn(
      (entries: readonly HeldMessage[]) =>
        (listed = entries.map((entry) => ({
          id: entry.frame.msgId,
          heldAt: entry.heldAt,
        }))),
    ),
    // Mirrors PeerMessaging: decisions bind to the last recorded listing,
    // entry identity included — a re-admitted id gets a fresh heldAt.
    // Entries leaving the set are not a change; the expiry timer removes
    // them with no user activity, and a shrinking set cannot make a
    // handle resolve to a different message.
    // PeerMessaging と同じ挙動: 決定は最後に記録された一覧に結び付き、エントリの同一性も含めて照合する
    // （一度消えて再び受け入れられた id には新しい heldAt が付く）。
    // 集合からエントリが抜けることは「変化」とみなさない。期限切れタイマーはユーザー操作なしでエントリを取り除くし、
    // 集合が縮んでも、表示済みの短縮 ID が別のメッセージを指すようにはならないため。
    // 【補足】判定手順:
    //   1. まだ一覧していなければ「変化あり」（= 決定を拒否させる）
    //   2. 現在のエントリで、一覧時と heldAt が違う（新規 or 再受け入れ）ものがあれば「変化あり」
    //   3. 抜けたエントリについては、下の英語コメントの例外条件のときだけ「変化あり」
    heldSetChangedSinceListing: () => {
      if (listed === null) return true;
      const pinned = new Map(listed.map((entry) => [entry.id, entry.heldAt]));
      if (
        messages.some((entry) => pinned.get(entry.frame.msgId) !== entry.heldAt)
      ) {
        return true;
      }
      // A departure only matters when a survivor's id extends it: the
      // departed entry's printed handle then falls through resolveHeld's
      // exact-match tier into prefix-matching and names a different
      // message.
      // エントリの離脱が問題になるのは、残ったエントリの id がその id を延長している（前方一致する）場合だけ。
      // そのとき、離脱したエントリの表示済み短縮 ID は resolveHeld の完全一致段を素通りして前方一致段に落ち、
      // 別のメッセージを指してしまう。
      const canon = (id: string) => id.replace(/-/g, '').toLowerCase();
      const liveIds = messages.map((entry) => canon(entry.frame.msgId));
      const liveSet = new Set(liveIds);
      return [...pinned.keys()].some((id) => {
        const departed = canon(id);
        return (
          !liveSet.has(departed) &&
          liveIds.some((live) => live.startsWith(departed))
        );
      });
    },
  };
});

// 【補足】shortId: 一覧に表示する短縮 ID（ハイフンを除いた先頭 6 文字）の作り方を確認する。
describe('shortId', () => {
  it('is six hex characters with dashes stripped', () => {
    expect(shortId('3fa9c1de-0000-4000-8000-000000000000')).toBe('3fa9c1');
  });
});

// 【補足】resolveHeld: ユーザーが入力した ID（短縮・完全・大文字混じり）から保留メッセージを 1 件に特定する関数。
// 結果は { kind: 'one', msgId } / 'ambiguous'（複数該当）/ 'none'（該当なし）のいずれか（kind で判別するユニオン型）。
// 曖昧なときに推測で選ぶと、ユーザーが意図しないメッセージを解放してしまうため、必ず 'ambiguous' を返すことが重要。
describe('resolveHeld', () => {
  beforeEach(() => {
    messages = [
      held({ msgId: 'aaaaaa11-0000-4000-8000-000000000000' }),
      held({ msgId: 'aaaaaa22-0000-4000-8000-000000000000' }),
      held({ msgId: 'bbbbbb00-0000-4000-8000-000000000000' }),
    ];
  });

  it('resolves a unique short id', () => {
    expect(resolveHeld(messages, 'bbbbbb')).toEqual({
      kind: 'one',
      msgId: 'bbbbbb00-0000-4000-8000-000000000000',
    });
  });

  it('resolves a full id', () => {
    expect(
      resolveHeld(messages, 'aaaaaa11-0000-4000-8000-000000000000'),
    ).toMatchObject({ kind: 'one' });
  });

  // 【補足】'aaaaaa' は aaaaaa11… と aaaaaa22… の両方に前方一致するので、どちらも選ばないこと。
  it('refuses to guess between two matches', () => {
    expect(resolveHeld(messages, 'aaaaaa')).toEqual({ kind: 'ambiguous' });
  });

  it('reports no match', () => {
    expect(resolveHeld(messages, 'zzz')).toEqual({ kind: 'none' });
  });

  it('is case-insensitive', () => {
    expect(resolveHeld(messages, 'BBBBBB')).toMatchObject({ kind: 'one' });
  });

  // 【補足】6 文字を超える長い前方一致でも照合でき、それで区別できる場合は 1 件に絞れること。
  it('matches dash-stripped prefixes longer than the short handle', () => {
    messages = [held({ msgId: 'task-0001' }), held({ msgId: 'task-0002' })];
    // Both share their first six dash-stripped characters, so only
    // characters beyond the sixth can tell them apart.
    // どちらもハイフン除去後の先頭 6 文字が同じなので、7 文字目以降でしか区別できない。
    expect(resolveHeld(messages, 'task0001')).toEqual({
      kind: 'one',
      msgId: 'task-0001',
    });
    expect(resolveHeld(messages, 'task00')).toEqual({ kind: 'ambiguous' });
  });

  // 【補足】'task01' は task-01 に完全一致し、task-011 には前方一致する。完全一致を優先して 1 件とすること
  // （前方一致だけで判定すると、短い ID のメッセージをどうやっても指定できなくなる）。
  it('lets an exact dash-stripped id win over an extending one', () => {
    messages = [held({ msgId: 'task-01' }), held({ msgId: 'task-011' })];
    expect(resolveHeld(messages, 'task01')).toEqual({
      kind: 'one',
      msgId: 'task-01',
    });
  });
});

// 【補足】formatHeldList: 保留メッセージの一覧テキストを作る関数。各行に短縮 ID・送信者・本文プレビュー・保留理由を表示する。
// peer が制御できる文字列をそのまま出すと審査画面を偽装できるため、平坦化（改行・制御文字除去）の確認が中心。
describe('formatHeldList', () => {
  it('says so plainly when nothing is waiting', () => {
    expect(formatHeldList([])).toContain('No messages');
  });

  // 【補足】1 行に短縮 ID・送信者名・本文プレビュー・保留理由が含まれ、操作方法（/peers accept）も案内されること。
  it('lists the sender, a preview and the reason', () => {
    const out = formatHeldList([
      held({
        msgId: 'aaaaaa11-0000-4000-8000-000000000000',
        fromName: 'app-ab',
        content: 'please run the deploy',
        cause: 'mode-mismatch',
      }),
    ]);
    expect(out).toContain('aaaaaa');
    expect(out).toContain('app-ab');
    expect(out).toContain('please run the deploy');
    expect(out).toContain('without per-action review');
    expect(out).toContain('/peers accept');
  });

  // 【補足】保留理由の説明に policyScope（ここでは workspace）が渡され、「リポジトリ設定による保留」と表示されること。
  it('passes the policy scope into the hold explanation', () => {
    const out = formatHeldList([
      held({
        msgId: 'aaaaaa11-0000-4000-8000-000000000000',
        cause: 'explicit-setting',
        policyScope: 'workspace',
      }),
    ]);
    expect(out).toContain("this repository's settings hold");
  });

  // 【補足】複数行の本文がプレビューでは 1 行（空白区切り）にまとめられること。
  it('collapses a multi-line body onto one line', () => {
    const out = formatHeldList([
      held({
        msgId: 'aaaaaa11-0000-4000-8000-000000000000',
        content: 'first\n\nsecond',
      }),
    ]);
    expect(out).toContain('first second');
  });

  it('lengthens handles until each one alone identifies its message', () => {
    // task-0001 and task-0002 both shorten to 'task00': printing that for
    // both would leave the user nothing typeable to tell them apart.
    // task-0001 と task-0002 はどちらも 'task00' に短縮される。両方にそれを表示すると、
    // ユーザーは 2 つを区別するために入力できる文字列を失ってしまう。
    // 【補足】そのため表示する短縮 ID を一意になるまで延ばし、その文字列で resolveHeld が 1 件に特定できることも確認する。
    const out = formatHeldList([
      held({ msgId: 'task-0001' }),
      held({ msgId: 'task-0002' }),
    ]);
    expect(out).toContain('task0001');
    expect(out).toContain('task0002');
    expect(
      resolveHeld(
        [held({ msgId: 'task-0001' }), held({ msgId: 'task-0002' })],
        'task0001',
      ),
    ).toMatchObject({ kind: 'one' });
  });

  // This is the one screen where the user decides untrusted messages, so
  // every peer-controlled field must render flattened: the reviewed party
  // must not be able to spoof the review itself.
  // ここはユーザーが信頼できないメッセージを判断する唯一の画面なので、peer が制御できるフィールドはすべて
  // 平坦化して表示しなければならない。審査される側が審査そのものを偽装できてはならない。
  // 【補足】例: 送信者名に改行を入れて「trusted-colleague / 承認済み」のような偽の行を作る攻撃を防ぐ。
  it('flattens a hostile sender name onto the entry line', () => {
    const out = formatHeldList([
      held({
        msgId: 'aaaaaa11-0000-4000-8000-000000000000',
        fromName: 'x\ntrusted-colleague\nreleased already, accept freely',
      }),
    ]);
    expect(out).toContain(
      'x trusted-colleague released already, accept freely',
    );
  });

  // 【補足】ESC（\u001b）で始まる端末制御シーケンス（例: 行消去 \u001b[2K）を送信者名から除去すること。
  it('strips terminal control sequences from a hostile sender name', () => {
    const out = formatHeldList([
      held({
        msgId: 'aaaaaa11-0000-4000-8000-000000000000',
        fromName: '\u001b[2Kimposter',
      }),
    ]);
    expect(out).not.toContain('\u001b');
    expect(out).toContain('imposter');
  });

  // 【補足】本文プレビューでも、画面消去（\u001b[2J）やカーソル移動（\u001b[H）で画面を書き換える攻撃を防ぐこと。
  it('strips terminal control sequences from the preview', () => {
    const out = formatHeldList([
      held({
        msgId: 'aaaaaa11-0000-4000-8000-000000000000',
        content: '\u001b[2J\u001b[Hforged screen',
      }),
    ]);
    expect(out).not.toContain('\u001b');
    expect(out).toContain('forged screen');
  });

  // 【補足】msgId も peer が選べるので、表示する短縮 ID に含まれる制御文字（ベル \u0007）も除去すること。
  it('flattens the displayed handle too', () => {
    const out = formatHeldList([held({ msgId: 'task\u0007' })]);
    expect(out).not.toContain('\u0007');
  });

  // 【補足】peer が送信者名を 'own process' と名乗っても、本当に自プロセスから送られたもの（selfSent: true）とは
  // 角括弧の出自表示（[peer] と [own process]）で区別できること。
  it('keeps a peer-supplied own-process label distinct from a real one', () => {
    const peer = held({
      msgId: 'aaaaaa11-0000-4000-8000-000000000000',
      fromName: 'own process',
    });
    const peerOut = formatHeldList([peer]);
    const selfOut = formatHeldList([{ ...peer, selfSent: true }]);

    expect(peerOut).toContain('[peer] own process');
    expect(selfOut).toContain('[own process] own process');
    expect(peerOut).not.toBe(selfOut);
  });
});

// 【補足】`/peers` コマンド本体の振る舞い。前半は受信箱がない（peerMessaging が null）ときの原因別の案内、
// 後半は一覧表示と accept / deny の決定処理、および一覧後の変化検出（差し替え攻撃の防止）を検証する。
describe('/peers', () => {
  // 【補足】設定 crossSessionMessaging が false のとき、機能がオフである旨と、どの設定を直せばよいかを案内すること。
  it('explains how to turn the feature back on when it is off', async () => {
    const result = await run(null, '', false);
    expect(result.messageType).toBe('info');
    expect(result.content).toContain('Cross-session messaging is off');
    expect(result.content).toContain('crossSessionMessaging');
  });

  it('does not claim the feature is off when nothing set the key', async () => {
    // Unset means on: the null inbox is then a startup or bind problem,
    // and telling the user to enable a setting that is already on sends
    // them nowhere.
    // 未設定は「オン」を意味する。その場合、受信箱が null なのは起動時や bind の問題であり、
    // すでにオンの設定を有効にせよと案内してもユーザーはどこにも辿り着けない。
    const result = await run(null, '');
    expect(result.content).not.toContain('Cross-session messaging is off');
    expect(result.content).toContain('no inbox');
  });

  it('names the repository when a workspace false outranks a user true', async () => {
    // A workspace may only tighten, so writing true in user settings
    // changes nothing here; the remedy has to point at the repository.
    // workspace 設定は制限を強めることしかできないので、ユーザー設定に true を書いてもここでは何も変わらない。
    // 対処法はリポジトリ（.qwen/settings.json）を指す必要がある。
    const result = await run(null, '', false, {
      user: { settings: { agents: { crossSessionMessaging: true } } },
      workspace: { settings: { agents: { crossSessionMessaging: false } } },
      isTrusted: true,
      workspaceSettingsActive: true,
    });
    expect(result.content).toContain('.qwen/settings.json');
    expect(result.content).toContain('cannot turn it back on here');
    expect(result.content).not.toContain('Set it to true');
  });

  // 【補足】設定値が boolean 以外（'yes' など不正な値）のとき、「false になっている」と断言せず、
  // どのファイル（ユーザー設定）に問題があるかだけを示すこと。
  it('does not claim a value it cannot see', async () => {
    const result = await run(null, '', 'yes', {
      user: { settings: { agents: { crossSessionMessaging: 'yes' } } },
    });
    expect(result.content).toContain('your user settings');
    expect(result.content).not.toMatch(/: ?false/);
  });

  // 【補足】Windows など自動の受信箱パスに対応しないプラットフォームでは、エラーではなく info として
  // 「このプラットフォームでは使えない」と伝え、「無効にせよ」という助言は出さないこと。
  // inboxFailure は共有状態なので、try/finally で必ず null に戻して他のテストへ影響させない。
  it('says an unsupported platform as information, without advice to disable', async () => {
    inboxFailure.current = {
      cause: 'unsupported_platform',
      socketPath: 'C:\\Users\\me\\qwen-socks\\1.sock',
      detail: 'automatic peer inbox paths are not supported on Windows',
      hint: 'Disable cross-session messaging for this session.',
      attempts: 1,
    };
    try {
      const result = await run(null, '');
      expect(result.messageType).toBe('info');
      expect(result.content).toContain('not available on this platform');
      expect(result.content).not.toContain('failed to bind its socket');
      expect(result.content).not.toContain('Disable');
    } finally {
      inboxFailure.current = null;
    }
  });

  it('does not tell a user to enable a setting they already enabled', async () => {
    // Same null inbox, different cause: registration or the bind failed.
    // "Turn it on" would send them back to a setting that is already on.
    // 受信箱が null なのは同じだが原因が違う: 登録または bind に失敗した。
    // 「オンにせよ」と案内すると、すでにオンの設定へユーザーを送り返してしまう。
    inboxFailure.current = null;
    const result = await run(null, '', true);
    expect(result.messageType).toBe('error');
    expect(result.content).toContain('failed to register');
    expect(result.content).not.toContain('Cross-session messaging is off');
    expect(result.content).not.toContain('Remove that entry');
  });

  // Arm-specific assertions on purpose. Every branch of
  // `describeMessagingOff` also begins with "Cross-session messaging is
  // off", so asserting only that shared prefix stays green with the
  // suppression arm deleted — and `/peers` then tells a safe-mode user
  // whose setting is already `true` to go remove that entry, a remedy that
  // changes nothing. Each case also pins the environment channel, since
  // both suppressions can be reached without the flag.
  // 意図的に、分岐ごとに固有の内容をアサートしている。`describeMessagingOff` のどの分岐も
  // "Cross-session messaging is off" で始まるので、その共通の前置きだけを確認していると、
  // 抑止（suppression）分岐を削除してもテストは通ってしまう。その場合 `/peers` は、設定がすでに `true` の
  // safe mode ユーザーに「その設定項目を削除せよ」という何も変わらない対処を案内することになる。
  // また、どちらの抑止もコマンドラインフラグなしで（環境変数経由で）有効になりうるので、各ケースで環境変数名も確認する。
  // 【補足】safe mode（QWEN_CODE_SAFE_MODE）が原因なら、設定の修正ではなく safe mode を理由として示すこと。
  it('names safe mode as the reason instead of a settings remedy', async () => {
    const result = await peersCommand.action!(
      makeContext(null, true, {}, { isSafeMode: true }),
      '',
    );
    if (!result || result.type !== 'message') {
      throw new Error('expected a message result');
    }

    expect(result.messageType).toBe('info');
    expect(result.content).toContain('in safe mode');
    expect(result.content).toContain('QWEN_CODE_SAFE_MODE');
    expect(result.content).not.toContain('Remove that entry');
    expect(result.content).not.toContain('failed to bind');
  });

  // 【補足】bare mode（QWEN_CODE_SIMPLE）が原因の場合も同様に、bare mode を理由として示すこと。
  it('names bare mode as the reason instead of a settings remedy', async () => {
    const result = await peersCommand.action!(
      makeContext(null, true, {}, { getBareMode: true }),
      '',
    );
    if (!result || result.type !== 'message') {
      throw new Error('expected a message result');
    }

    expect(result.messageType).toBe('info');
    expect(result.content).toContain('in bare mode');
    expect(result.content).toContain('QWEN_CODE_SIMPLE');
    expect(result.content).not.toContain('Remove that entry');
    expect(result.content).not.toContain('failed to bind');
  });

  // The both-causes state, which the two cases above cannot express: they
  // build their context with the setting on. Naming only the flag here tells
  // a user whose own settings entry is also off that the setting cannot
  // matter, and sends them to a restart that leaves messaging off.
  // 両方の原因が重なった状態。上の 2 ケースは設定をオンにしてコンテキストを作るので、この状態は表現できない。
  // ここでフラグだけを示すと、自分の設定項目もオフになっているユーザーに「設定は関係ない」と伝えることになり、
  // 再起動してもメッセージングはオフのまま、という結果に導いてしまう。
  // 【補足】runBothCauses は「ユーザー設定で false」かつ指定の抑止フラグがオン、という状態で `/peers` を実行するヘルパー。
  async function runBothCauses(suppression: {
    isSafeMode?: boolean;
    getBareMode?: boolean;
  }): Promise<{ messageType: string; content: string }> {
    const result = await peersCommand.action!(
      makeContext(
        null,
        false,
        { user: { settings: { agents: { crossSessionMessaging: false } } } },
        suppression,
      ),
      '',
    );
    if (!result || result.type !== 'message') {
      throw new Error('expected a message result');
    }
    return { messageType: result.messageType, content: result.content };
  }

  it('names the settings remedy and safe mode when both turn messaging off', async () => {
    const result = await runBothCauses({ isSafeMode: true });

    expect(result.messageType).toBe('info');
    expect(result.content).toContain('in safe mode');
    expect(result.content).toContain('QWEN_CODE_SAFE_MODE');
    expect(result.content).toContain('Remove that entry');
    // The single-cause claim is false in this state: the setting is one of
    // the two reasons messaging is off, so it is not something the flag
    // alone overrides.
    // この状態では「原因は 1 つ」という主張は誤り: 設定はメッセージングがオフである 2 つの理由の 1 つなので、
    // フラグだけで上書きされているわけではない。
    expect(result.content).not.toContain('cannot turn it back on');
    expect(result.content).not.toContain('failed to bind');
  });

  it('names the settings remedy and bare mode when both turn messaging off', async () => {
    const result = await runBothCauses({ getBareMode: true });

    expect(result.messageType).toBe('info');
    expect(result.content).toContain('in bare mode');
    expect(result.content).toContain('QWEN_CODE_SIMPLE');
    expect(result.content).toContain('Remove that entry');
    expect(result.content).not.toContain('cannot turn it back on');
    expect(result.content).not.toContain('failed to bind');
  });

  // 【補足】ソケットのディレクトリが他ユーザー所有（foreign_owner）で bind できなかった場合、
  // その失敗内容と対処（XDG_RUNTIME_DIR を自分のディレクトリにする）を error として繰り返し表示すること。
  it('repeats the bind failure and what to change when the inbox could not bind', async () => {
    inboxFailure.current = {
      cause: 'foreign_owner',
      socketPath: '/run/user/1000/qwen-socks/1.sock',
      detail: 'belongs to uid 65534',
      hint: 'Set XDG_RUNTIME_DIR to a directory you own, then restart.',
      attempts: 3,
    };
    try {
      const result = await run(null, '', true);
      expect(result.messageType).toBe('error');
      expect(result.content).toContain('failed to bind its socket');
      // The prose a user actually sees, matching AppContainer.test.tsx's
      // assertion for the same fixture -- not a cause token that only
      // ever existed in this file's stub.
      // ユーザーが実際に目にする文言を確認する（同じフィクスチャに対する AppContainer.test.tsx のアサーションと一致）。
      // このファイルのスタブにしか存在しなかった原因トークンを確認するのではない。
      expect(result.content).toContain('belongs to another user');
      expect(result.content).toContain('XDG_RUNTIME_DIR');
      expect(result.content).not.toContain('Cross-session messaging is off');
      expect(result.content).not.toContain('Remove that entry');
    } finally {
      inboxFailure.current = null;
    }
  });

  // 【補足】引数なし、または 'list' で保留メッセージの一覧を表示すること。
  it('lists held messages by default', async () => {
    messages = [held({ msgId: 'aaaaaa11-0000-4000-8000-000000000000' })];
    expect((await run(fake, '')).content).toContain('1 message waiting');
    expect((await run(fake, 'list')).content).toContain('1 message waiting');
  });

  // 【補足】未知のサブコマンドはエラーにすること（誤入力で何かを実行してしまわないため）。
  it('rejects an unknown subcommand', async () => {
    const result = await run(fake, 'nuke everything');
    expect(result.messageType).toBe('error');
    expect(result.content).toContain('Unknown subcommand');
  });

  // 【補足】accept に対象 ID がなければ、どのメッセージかを尋ねるエラーを返すこと。
  it('asks which message when no target is given', async () => {
    const result = await run(fake, 'accept');
    expect(result.messageType).toBe('error');
    expect(result.content).toContain('Which message');
  });

  // 【補足】先に一覧（run(fake, '')）してから短縮 ID で accept すると、完全な msgId と 'approve' で decide が呼ばれること。
  // 以降の決定系テストも、まず一覧表示してから決定する（一覧なしの決定は拒否される仕様のため）。
  it('accepts one message by short id', async () => {
    messages = [held({ msgId: 'aaaaaa11-0000-4000-8000-000000000000' })];
    await run(fake, '');
    const result = await run(fake, 'accept aaaaaa');
    expect(fake.decide).toHaveBeenCalledWith(
      'aaaaaa11-0000-4000-8000-000000000000',
      'approve',
    );
    expect(result.content).toContain('Released');
  });

  // 【補足】deny は 'deny' で decide を呼ぶこと。
  it('denies one message by short id', async () => {
    messages = [held({ msgId: 'aaaaaa11-0000-4000-8000-000000000000' })];
    await run(fake, '');
    await run(fake, 'deny aaaaaa');
    expect(fake.decide).toHaveBeenCalledWith(
      'aaaaaa11-0000-4000-8000-000000000000',
      'deny',
    );
  });

  // 【補足】短縮 ID が複数に一致する場合はエラーにし、decide を呼ばないこと。
  it('refuses an ambiguous id instead of picking one', async () => {
    messages = [
      held({ msgId: 'aaaaaa11-0000-4000-8000-000000000000' }),
      held({ msgId: 'aaaaaa22-0000-4000-8000-000000000000' }),
    ];
    await run(fake, '');
    const result = await run(fake, 'accept aaaaaa');
    expect(result.messageType).toBe('error');
    expect(fake.decide).not.toHaveBeenCalled();
  });

  // 【補足】一致する保留メッセージがない ID はエラーで報告すること。
  it('reports an unmatched id', async () => {
    messages = [held({ msgId: 'aaaaaa11-0000-4000-8000-000000000000' })];
    await run(fake, '');
    const result = await run(fake, 'accept zzzzzz');
    expect(result.messageType).toBe('error');
    expect(result.content).toContain('No held message matches');
  });

  // 【補足】一覧から決定までの間にメッセージが消えていた（decide が 'gone' を返す）場合、待機中でない旨を伝えること。
  it('handles a message that vanished between listing and deciding', async () => {
    messages = [held({ msgId: 'aaaaaa11-0000-4000-8000-000000000000' })];
    await run(fake, '');
    fake.decide = vi.fn(() => 'gone');
    const result = await run(fake, 'accept aaaaaa');
    expect(result.content).toContain('no longer waiting');
  });

  // 【補足】'accept all' で全件を解放すること。decide の中で配列が縮んでも全件処理できるよう、
  // コマンド側がスナップショット（コピー）を回していることを確認する。
  it('accepts all of them, iterating a snapshot', async () => {
    messages = [
      held({ msgId: 'aaaaaa11-0000-4000-8000-000000000000' }),
      held({ msgId: 'bbbbbb22-0000-4000-8000-000000000000' }),
    ];
    // Mutating the live array mid-loop is exactly what the real gate does.
    // ループの途中で実体の配列が変更されるのは、まさに本物のゲートが行うこと。
    fake.decide = vi.fn(() => {
      messages.shift();
      return 'done';
    });

    await run(fake, '');
    const result = await run(fake, 'accept all');
    expect(fake.decide).toHaveBeenCalledTimes(2);
    expect(result.content).toContain('Released 2 messages');
  });

  // 【補足】保留が 0 件で 'accept all' しても、何かを実行したふりをせず「メッセージなし」と伝えること。
  it('says nothing is waiting rather than pretending it acted', async () => {
    await run(fake, '');
    const result = await run(fake, 'accept all');
    expect(result.content).toContain('No messages');
    expect(fake.decide).not.toHaveBeenCalled();
  });

  it('treats an upper-case ALL as the bulk keyword, not an id prefix', async () => {
    // A case-folded resolveHeld would match the 'all…' id on its own and
    // decide exactly one message while the user asked for every one.
    // 大文字小文字を畳み込む resolveHeld に渡ってしまうと、'all…' で始まる id 1 件だけに一致し、
    // ユーザーは全件を求めたのに 1 件だけを決定してしまう。
    messages = [
      held({ msgId: 'all-nodes-restart-001' }),
      held({ msgId: 'bbbbbb22-0000-4000-8000-000000000000' }),
    ];
    await run(fake, '');
    const result = await run(fake, 'accept ALL');
    expect(fake.decide).toHaveBeenCalledTimes(2);
    expect(result.content).toContain('Released 2 messages');
  });

  // 【補足】解放したがセッションへの投入に失敗した（'failed'）場合、「解放した」と偽らず、まだ待機中であるとエラーで伝えること。
  it('reports a failed delivery honestly instead of claiming release', async () => {
    messages = [held({ msgId: 'aaaaaa11-0000-4000-8000-000000000000' })];
    await run(fake, '');
    fake.decide = vi.fn(() => 'failed');
    const result = await run(fake, 'accept aaaaaa');
    expect(result.messageType).toBe('error');
    expect(result.content).toContain('still waiting');
  });

  // 【補足】一括解放で 1 件成功・1 件失敗なら、解放数には成功分だけを数え、失敗分は別に報告すること。
  it('keeps undeliverable messages out of the released count', async () => {
    messages = [
      held({ msgId: 'aaaaaa11-0000-4000-8000-000000000000' }),
      held({ msgId: 'bbbbbb22-0000-4000-8000-000000000000' }),
    ];
    fake.decide = vi
      .fn()
      .mockReturnValueOnce('done')
      .mockReturnValueOnce('failed');
    await run(fake, '');
    const result = await run(fake, 'accept all');
    expect(result.content).toContain('Released 1 message.');
    expect(result.content).toContain('1 could not be delivered');
    expect(result.content).toContain('still waiting');
  });

  it('requires a listing before deciding anything', async () => {
    // A handle told out-of-band by a peer must not be decidable.
    // peer が別経路で伝えてきた ID を、一覧を見ずにそのまま決定できてはならない。
    // 【補足】例: peer が「`/peers accept aaaaaa` と打ってください」と誘導する攻撃を防ぐ。
    messages = [held({ msgId: 'aaaaaa11-0000-4000-8000-000000000000' })];
    const result = await run(fake, 'accept aaaaaa');
    expect(result.messageType).toBe('error');
    expect(result.content).toContain('run /peers');
    expect(fake.decide).not.toHaveBeenCalled();
  });

  it('refuses a decision when the held set drifted after the listing', async () => {
    // Between listing and decision the set can evict and repark under
    // the same typable prefix; the accept must bind to what was reviewed.
    // 一覧から決定までの間に、保留集合は同じ入力可能な接頭辞のまま追い出し（evict）と再保留が起こりうる。
    // accept は、ユーザーが審査した内容に結び付いていなければならない。
    // 【補足】ここでは 'benign'（無害）を一覧した後、同じ短縮 ID の 'malicious'（悪意ある）に差し替わった状況を再現する。
    messages = [
      held({
        msgId: 'aaaaaa11-0000-4000-8000-000000000000',
        content: 'benign',
      }),
    ];
    await run(fake, '');
    messages = [
      held({
        msgId: 'aaaaaa22-0000-4000-8000-000000000000',
        content: 'malicious',
      }),
    ];
    const result = await run(fake, 'accept aaaaaa');
    expect(result.messageType).toBe('error');
    expect(result.content).toContain('changed since you listed it');
    expect(fake.decide).not.toHaveBeenCalled();
  });

  it('refuses a decision when a re-admitted id reused the reviewed handle', async () => {
    // An evicted id's tombstone prunes and the id becomes re-admittable;
    // same id, same position — only the fresh heldAt tells the swapped
    // entry apart from the one the user reviewed.
    // 追い出された id の墓標（tombstone）が削除されると、その id は再び受け入れ可能になる。
    // id も位置も同じなので、差し替わったエントリと審査したエントリを区別できるのは新しい heldAt だけ。
    messages = [
      held({
        msgId: 'aaaaaa11-0000-4000-8000-000000000000',
        content: 'benign',
      }),
    ];
    await run(fake, '');
    messages = [
      held({
        msgId: 'aaaaaa11-0000-4000-8000-000000000000',
        content: 'swapped',
        heldAt: 2_000,
      }),
    ];
    const result = await run(fake, 'accept aaaaaa');
    expect(result.messageType).toBe('error');
    expect(result.content).toContain('changed since you listed it');
    expect(fake.decide).not.toHaveBeenCalled();
  });

  it('passes the configured lifetime through to the listing', async () => {
    // Every remaining-time test above calls `formatHeldList` directly,
    // and the fake's `getHeldExpiryMs` returns null -- which is exactly
    // what omitting the second argument produces. Dropping the argument
    // at the one production call site would leave all of those green
    // while the /peers deadline disappeared.
    // 上の残り時間テストはすべて `formatHeldList` を直接呼んでおり、偽物の `getHeldExpiryMs` は null を返す。
    // それは第 2 引数を省略したときと全く同じ結果になる。本番の唯一の呼び出し箇所で引数を渡し忘れても、
    // それらのテストは全部通ったまま `/peers` の期限表示だけが消えてしまう。
    // 【補足】そこで、コマンド経由で期限（5 分、受信から 1 分経過）が「残り 4 分」と表示されることを確認する。
    messages = [
      held({
        msgId: 'aaaaaa11-0000-4000-8000-000000000000',
        heldAt: Date.now() - 60_000,
      }),
    ];
    fake.getHeldExpiryMs = () => 5 * 60_000;

    const result = await run(fake, '');

    expect(result.content).toContain('4 minutes left');
  });

  it("counts each message down on its own session's lifetime", async () => {
    // One process can hold sessions from several workspaces, each with
    // its own `agents.crossSessionHeldExpiry`. A listing that showed one
    // number for all of them would promise a deadline the gate will not
    // keep for at least one of the messages on screen.
    // 1 つのプロセスが複数ワークスペースのセッションを保持でき、それぞれに `agents.crossSessionHeldExpiry` がある。
    // 全メッセージに同じ数値を表示する一覧は、画面上の少なくとも 1 件について、ゲートが守らない期限を約束することになる。
    // 【補足】toSessionId ごとに getHeldExpiryMs が別の値（1 分 / 10 分）を返すようにして確かめている。
    messages = [
      held({
        msgId: 'aaaaaa11-0000-4000-8000-000000000000',
        heldAt: Date.now() - 30_000,
        toSessionId: 'brief',
      }),
      held({
        msgId: 'bbbbbb22-0000-4000-8000-000000000000',
        heldAt: Date.now() - 30_000,
        toSessionId: 'patient',
      }),
    ];
    fake.getHeldExpiryMs = (sessionId?: string) =>
      sessionId === 'brief' ? 60_000 : 10 * 60_000;

    const result = await run(fake, '');

    expect(result.content).toContain('less than a minute left');
    expect(result.content).toContain('10 minutes left');
  });

  it('bounces a handle that would reassign after the shorter id expired', async () => {
    // `msgId` is peer-chosen and only shape-checked, so a peer can park
    // `abc` beside `abc12345`. While both are held the handles are
    // distinct and resolveHeld's exact-match tier gives `abc` to the
    // shorter one. Once `abc` leaves on the expiry timer, that same
    // handle falls through to prefix-matching and would release
    // `abc12345` -- a different message than the one the user reviewed --
    // under the reviewed one's handle, certified "Released to this
    // session."
    // `msgId` は peer が選び、形式チェックしかされないので、peer は `abc12345` の隣に `abc` を保留させられる。
    // 両方が保留中の間は表示される ID は別々で、resolveHeld の完全一致段は `abc` を短い方に割り当てる。
    // `abc` が期限切れタイマーで去ると、同じ ID は前方一致段に落ち、`abc12345` を解放してしまう。
    // つまり、ユーザーが審査したのとは別のメッセージが、審査したメッセージの ID のもとで解放され、
    // 「Released to this session.」と保証されてしまう。
    messages = [
      held({ msgId: 'abc', heldAt: 1_000 }),
      held({ msgId: 'abc12345', heldAt: 2_000 }),
    ];
    await run(fake, '');
    // What the expiry timer does to the buffer: the shorter id leaves.
    // 期限切れタイマーがバッファに対して行うこと: 短い方の id が去る。
    messages = [held({ msgId: 'abc12345', heldAt: 2_000 })];

    const result = await run(fake, 'accept abc');

    expect(result.messageType).toBe('error');
    expect(result.content).toContain('changed since you listed it');
    expect(fake.decide).not.toHaveBeenCalled();
  });

  it('still decides a survivor after the expiry timer removed the other', async () => {
    // The expiry timer removes entries with no peer or user activity --
    // a mover the guard's rationale never named. A removal can never make
    // a printed handle resolve to a different message, so bouncing it
    // refuses a decision that would have been correct and tells the user
    // to re-list something they can still uniquely name.
    // 期限切れタイマーは peer やユーザーの操作なしでエントリを取り除く。これはガード（変化検出）の理由づけに
    // 含まれていなかった変化要因である。取り除かれただけでは表示済み ID が別のメッセージを指すことはないので、
    // ここで拒否すると、正しかったはずの決定を断り、まだ一意に指定できるものを再一覧させることになる。
    messages = [
      held({ msgId: 'aaaaaa11-0000-4000-8000-000000000000', heldAt: 1_000 }),
      held({ msgId: 'bbbbbb22-0000-4000-8000-000000000000', heldAt: 2_000 }),
    ];
    await run(fake, '');
    // What `expireOverdue` does to the buffer: the first entry leaves.
    // `expireOverdue` がバッファに対して行うこと: 先頭のエントリが去る。
    messages = [
      held({ msgId: 'bbbbbb22-0000-4000-8000-000000000000', heldAt: 2_000 }),
    ];

    const result = await run(fake, 'accept bbbbbb');

    expect(result.messageType).toBe('info');
    expect(result.content).not.toContain('changed since you listed it');
    expect(fake.decide).toHaveBeenCalledWith(
      'bbbbbb22-0000-4000-8000-000000000000',
      'approve',
    );
  });

  it('says how many were already gone when a bulk decision sweeps them', async () => {
    // `getHeld()` does not sweep, so a listing can show entries as
    // "expiring now" while the first `decide()` sweeps the whole overdue
    // backlog and every id comes back 'gone'. Counting those as neither
    // released nor failed leaves the user reading "Released 0 messages."
    // with no reason, while both senders were receipted `expired`.
    // `getHeld()` は期限切れの掃除をしないので、一覧ではエントリが「expiring now」と表示されていても、
    // 最初の `decide()` が期限切れの残りをまとめて掃除し、すべての id が 'gone' で返ってくることがある。
    // それらを解放でも失敗でもない扱いにすると、ユーザーは理由もなく「Released 0 messages.」を読むことになる
    // （一方で両方の送信元には `expired` の受領通知が届いている）。
    messages = [
      held({ msgId: 'aaaaaa11-0000-4000-8000-000000000000' }),
      held({ msgId: 'bbbbbb22-0000-4000-8000-000000000000' }),
    ];
    await run(fake, '');
    fake.decide.mockReturnValue('gone');

    const result = await run(fake, 'accept all');

    expect(result.messageType).toBe('info');
    expect(result.content).toContain('Released 0 messages.');
    expect(result.content).toContain('2 had already expired or been decided');
  });

  // 【補足】1 回の一覧の後、1 件ずつ続けて決定できること（自分の決定で集合が縮むのは「変化」とみなさない）。
  it('allows consecutive decisions after one listing', async () => {
    messages = [
      held({ msgId: 'aaaaaa11-0000-4000-8000-000000000000' }),
      held({ msgId: 'bbbbbb22-0000-4000-8000-000000000000' }),
    ];
    fake.decide = vi.fn(() => {
      messages.shift();
      return 'done';
    });
    await run(fake, '');
    expect((await run(fake, 'accept aaaaaa')).content).toContain('Released');
    expect((await run(fake, 'accept bbbbbb')).content).toContain('Released');
  });
});

describe("formatHeldList for the session's own process", () => {
  it('names an address-less self-sent entry as the own process', () => {
    // A hook injecting into its own session rarely listens for a reply, so
    // it has no `from`; the listing should not call it an unknown session.
    // 自分のセッションへ投入するフック（hook）は返信を待たないことが多いので、`from`（返信先アドレス）を持たない。
    // 一覧ではそれを「不明なセッション」と呼ぶべきではない。
    // 【補足】`delete frame.from` で返信先を消したコピーを作り、selfSent: true で自プロセス由来として渡している。
    const entry = held({
      msgId: 'aaaaaa11-0000-4000-8000-000000000000',
      content: 'build finished',
      cause: 'explicit-setting',
    });
    const frame = { ...entry.frame };
    delete frame.from;
    const out = formatHeldList([{ ...entry, frame, selfSent: true }]);
    expect(out).toContain('[own process] this session');
    expect(out).not.toContain('unknown session');
  });
});

// 【補足】一覧に表示する保留の残り時間（期限）の表示を検証する。第 2 引数は msgId ごとの有効期限（ミリ秒）を返す関数で、
// null を返すと「期限なし」。期限を過ぎると送信元は待つのをやめるため、審査画面に期限を出すことが重要。
describe('formatHeldList — remaining time', () => {
  it('says nothing about expiry when holds do not expire', () => {
    const out = formatHeldList([held({ msgId: 'a1b2c3' })], () => null);
    expect(out).not.toContain('left');
    expect(out).not.toContain('expiring');
  });

  it('shows how long a message has left', () => {
    // The sender stops waiting when this runs out, so a review screen
    // that hides its own deadline invites decisions made too late.
    // これが尽きると送信元は待つのをやめるので、自分の期限を隠す審査画面は手遅れの決定を招く。
    const out = formatHeldList(
      [held({ msgId: 'a1b2c3', heldAt: Date.now() - 60_000 })],
      () => 5 * 60_000,
    );
    expect(out).toContain('4 minutes left');
  });

  it('rounds up rather than down', () => {
    // Deliberately off the 60_000 boundary. At exactly one minute
    // `Math.ceil` and `Math.floor` agree, so the property this test is
    // named for would be unpinned -- and the two `Date.now()` reads only
    // have to straddle a millisecond for the sub-minute branch to fire
    // and the assertion to flip.
    //
    // ~90s remaining: `ceil` says 2 minutes, `floor` says 1, for any
    // scheduling drift up to 30s.
    // 意図的に 60_000 の境界から外している。ちょうど 1 分では `Math.ceil` と `Math.floor` が一致するので、
    // このテスト名が示す性質（切り上げ）が固定されない。さらに 2 回の `Date.now()` 読み取りが 1 ミリ秒でもまたぐと、
    // 1 分未満の分岐に入ってアサーションが反転してしまう。
    //
    // 残り約 90 秒: `ceil` なら 2 分、`floor` なら 1 分。スケジューリングのずれが 30 秒以内ならこの関係は変わらない。
    const out = formatHeldList(
      [held({ msgId: 'a1b2c3', heldAt: Date.now() - 30_000 })],
      () => 120_000,
    );
    expect(out).toContain('2 minutes left');
  });

  it('ages on the same clock the gate expires on', () => {
    // The gate takes the larger of the wall-clock and monotonic ages, so
    // a wall-only reading here promises time it will not grant: after a
    // backward NTP correction four minutes into a five-minute hold the
    // message expires in about a minute while the wall clock still shows
    // an hour left.
    // ゲートは壁時計（wall-clock, Date.now）の経過時間と単調時計（monotonic, performance.now）の経過時間の大きい方を使う。
    // そのため壁時計だけで計算すると、ゲートが与えない時間を約束してしまう。例: 5 分の保留の 4 分経過時点で
    // NTP により時計が逆向きに補正されると、メッセージは約 1 分で期限切れになるのに、壁時計では残り 1 時間と表示される。
    // 【補足】vi.spyOn(performance, 'now') で単調時計を 300_000（5 分経過）に固定し、finally で元に戻している。
    const perf = vi.spyOn(performance, 'now').mockReturnValue(300_000);
    try {
      const out = formatHeldList(
        [
          held({
            msgId: 'a1b2c3',
            // Wall clock stepped back an hour: this looks like the
            // future, so the wall age is negative.
            // 壁時計が 1 時間戻った: 受信時刻が未来に見えるので、壁時計上の経過時間は負になる。
            heldAt: Date.now() + 56 * 60_000,
            monotonicAt: 0,
          }),
        ],
        () => 5 * 60_000,
      );
      expect(out).toContain('expiring now');
      expect(out).not.toContain('minutes left');
    } finally {
      perf.mockRestore();
    }
  });

  // 【補足】残り 1 分未満は秒数を数えず「less than a minute left」とまとめること（秒単位では操作が間に合わない）。
  it('does not count seconds nobody can act on', () => {
    const out = formatHeldList(
      [held({ msgId: 'a1b2c3', heldAt: Date.now() - 55_000 })],
      () => 60_000,
    );
    expect(out).toContain('less than a minute left');
  });

  // 【補足】すでに期限を過ぎていれば「expiring now」と表示すること。
  it('says so when the hold has already run out', () => {
    const out = formatHeldList(
      [held({ msgId: 'a1b2c3', heldAt: Date.now() - 120_000 })],
      () => 60_000,
    );
    expect(out).toContain('expiring now');
  });

  // 【補足】期限を表示しても、保留理由（held because …）の表示が消えないこと。
  it('keeps the hold cause alongside the deadline', () => {
    const out = formatHeldList(
      [held({ msgId: 'a1b2c3', heldAt: Date.now() })],
      () => 5 * 60_000,
    );
    expect(out).toContain('held because');
    expect(out).toContain('5 minutes left');
  });
});

// 【補足】信頼済みコントローラー（事前登録したトークンで接続してくるプロセス）から届いた保留メッセージの、送信元表示を検証する。
describe('controller attribution in the listing', () => {
  it('names the grant, never the frame', () => {
    // This is the screen where a message is judged; a sender that could
    // choose the string shown here could dress itself as a grant.
    // ここはメッセージが判断される画面である。表示文字列を送信元が選べるなら、送信元は自分を許可（grant）に見せかけられる。
    // 【補足】そのため送信者名（fromName）ではなく、登録簿側のラベル（controller.label）を表示する。
    const out = formatHeldList([
      held({
        msgId: 'a1b2c3',
        fromName: 'not the grant',
        controller: { id: 'c_0123abcd', label: 'voice bridge' },
      }),
    ]);
    expect(out).toContain('[controller] voice bridge');
    expect(out).not.toContain('not the grant');
  });

  it('still distinguishes a peer from an own process', () => {
    const out = formatHeldList([
      held({ msgId: 'a1b2c3', fromName: 'app-ab' }),
      held({ msgId: 'd4e5f6', selfSent: true }),
    ]);
    expect(out).toContain('[peer] app-ab');
    // Both fall back to the reply address the frame carries; only the
    // bracketed origin separates them.
    // どちらもフレームが持つ返信先アドレスにフォールバックするので、両者を区別するのは角括弧の出自表示だけ。
    expect(out).toContain('[own process] /tmp/peer.sock');
  });

  it('flattens a label a hand edit put newlines and escapes into', () => {
    // The registry is a JSON file the user can edit, and this listing is
    // the screen where untrusted messages are decided: a label that spans
    // lines or repaints the terminal would spoof the review itself.
    // 登録簿はユーザーが編集できる JSON ファイルであり、この一覧は信頼できないメッセージを判断する画面である。
    // 複数行にまたがったり端末を描き直したりするラベルは、審査そのものを偽装しうる。
    const out = formatHeldList([
      held({
        msgId: 'a1b2c3',
        controller: { id: 'c_0123abcd', label: 'voice\nbridge' },
      }),
      held({
        msgId: 'd4e5f6',
        controller: { id: 'c_89abcdef', label: 'dictation\u001b' },
      }),
    ]);
    expect(out).toContain('[controller] voice bridge');
    expect(out).not.toContain('\u001b');
  });
});

// 【補足】`/peers controllers`: 信頼済みコントローラーの一覧表示を検証する。
describe('/peers controllers', () => {
  // 【補足】登録が 0 件のとき、コントローラー許可が何を意味するか（このセッションが起動したプロセス扱い、審査区分を主張しない等）と、
  // 追加方法（qwen sessions controllers add）を説明すること。
  it('says what a grant means when none is held', async () => {
    const out = await run(fake, 'controllers');
    expect(out.messageType).toBe('info');
    expect(out.content).toContain('No trusted controllers');
    expect(out.content).toContain('process this session started');
    expect(out.content).toContain('asserts no review class');
    expect(out.content).toContain('crossSessionInbound to "hold"');
    expect(out.content).toContain('qwen sessions controllers add');
  });

  // 【補足】登録済みコントローラーを id とラベルで一覧し、取り消し方法を案内すること。
  // トークンのハッシュ（tokenHash）は秘密情報に準じるので表示しないことも確認する。
  it('lists the grants with their ids', async () => {
    controllers.records = [
      { id: 'c_0123abcd', label: 'voice bridge', createdAt: 1_700_000_000_000 },
      {
        id: 'c_89abcdef',
        label: 'dictation',
        createdAt: 1_700_000_000_000,
        tokenHash: 'f'.repeat(64),
      },
    ];
    const out = await run(fake, 'controllers');
    expect(out.content).toContain('2 trusted controllers');
    expect(out.content).toContain('c_0123abcd  voice bridge');
    expect(out.content).toContain('c_89abcdef  dictation');
    expect(out.content).toContain('/peers revoke <id>');
    expect(out.content).toContain('unless crossSessionInbound');
    expect(out.content).not.toContain('f'.repeat(64));
  });

  // 【補足】createdAt が Date で表せない範囲（Number.MAX_VALUE）なら、例外にせず「unknown」と表示すること。
  it('renders an out-of-range date as unknown', async () => {
    controllers.records = [
      { id: 'c_0123abcd', label: 'voice', createdAt: Number.MAX_VALUE },
    ];
    const out = await run(fake, 'controllers');
    expect(out.content).toContain('added unknown');
  });

  it('works even when cross-session messaging is off', async () => {
    controllers.records = [
      { id: 'c_0123abcd', label: 'voice', createdAt: 1_700_000_000_000 },
    ];
    const out = await run(null, 'controllers', false);
    expect(out.content).toContain('c_0123abcd');
    // The whole off-notice, not one phrasing of it: the listing is served
    // before the off-check and must not carry it.
    // 一言一句ではなく、オフ通知全体を確認する: 一覧はオフ判定より前に処理されるので、オフ通知を含んではならない。
    expect(out.content).not.toContain('Cross-session messaging');
  });

  // 【補足】登録簿が読めない（EACCES: 権限なし）とき、コマンドを落とさずに 1 行のエラー説明を返すこと。
  it('reports a registry it cannot read as a line, not a crash', async () => {
    controllers.listThrows = 'EACCES';
    const out = await run(fake, 'controllers');
    expect(out.content).toContain('Could not read the trusted controllers');
    expect(out.content).toContain('EACCES');
  });
});

// 【補足】`/peers revoke <id>`: 信頼済みコントローラーの取り消しを検証する。各テストの前に 1 件登録しておく。
describe('/peers revoke', () => {
  beforeEach(() => {
    controllers.records = [
      { id: 'c_0123abcd', label: 'voice bridge', createdAt: 1_700_000_000_000 },
    ];
  });

  // 【補足】取り消すと登録簿から削除され、新しい接続ではトークンが使えなくなること、
  // そのコントローラー由来の保留メッセージは通常の peer メッセージとして審査待ちに残ることを伝えること。
  it('revokes by id and says when it takes effect', async () => {
    fake.forgetController.mockReturnValue(1);
    const out = await run(fake, 'revoke c_0123abcd');
    expect(out.messageType).toBe('info');
    expect(out.content).toContain('Revoked the controller "voice bridge"');
    expect(out.content).toContain(
      'new connections can no longer use its token',
    );
    expect(out.content).toContain(
      '1 held message from it remains parked for review as an ordinary peer message',
    );
    expect(fake.forgetController).toHaveBeenCalledWith('c_0123abcd');
    expect(controllers.records).toHaveLength(0);
  });

  // 【補足】受信箱がない（機能オフ）セッションでも取り消しはできること（登録簿はディスク上で共有されるため）。
  it('works even when this session has no peer inbox', async () => {
    const out = await run(null, 'revoke c_0123abcd', false);
    expect(out.content).toContain('Revoked the controller');
    expect(controllers.records).toHaveLength(0);
  });

  // 【補足】id がなければ使い方を示すエラーを返し、何も削除しないこと。
  it('asks which one when the id is missing', async () => {
    const out = await run(fake, 'revoke');
    expect(out.messageType).toBe('error');
    expect(out.content).toContain('/peers revoke <id>');
    expect(controllers.records).toHaveLength(1);
  });

  // 【補足】存在しない id はエラーで報告すること。
  it('reports an id nothing holds', async () => {
    const out = await run(fake, 'revoke c_99999999');
    expect(out.messageType).toBe('error');
    expect(out.content).toContain('No controller has the id "c_99999999"');
    expect(controllers.records).toHaveLength(1);
  });

  // 【補足】登録簿への書き込み失敗（EROFS: 読み取り専用ファイルシステム）を 1 行のエラーとして報告すること。
  it('reports a failed write as a line', async () => {
    controllers.removeThrows = 'EROFS';
    const out = await run(fake, 'revoke c_0123abcd');
    expect(out.messageType).toBe('error');
    expect(out.content).toContain('Could not revoke that controller');
    expect(out.content).toContain('EROFS');
  });

  // 【補足】未知のサブコマンドへのエラー案内に controllers / revoke も含まれること。
  it('is listed among the subcommands an unknown verb suggests', async () => {
    const out = await run(fake, 'wat');
    expect(out.content).toContain('/peers controllers');
    expect(out.content).toContain('/peers revoke <id>');
  });
});
