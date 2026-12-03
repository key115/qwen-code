/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { QueuedCommand } from '../input/types.js';
import { coreEvents } from '../utils/events.js';
import { peerHandle } from './peer-address.js';
import { summarizeHeldMessage } from './peer-message-preview.js';
import {
  HOLD_SETTLEMENT_BUDGET_MS,
  MAX_HELD_MESSAGES,
  UNREGISTERED_NOTICE_WINDOW_MS,
  _resetInboundPolicyForTest,
  applyInboundPolicy,
  decideInboundPolicy,
  describeEffectiveInboundPolicy,
  listHeldMessages,
  modeClassOf,
  reevaluateHeldMessages,
  resolveHeldMessage,
  setCrossSessionInboundResolver,
  setHeldMessageListener,
  setPeerReceiptSink,
  setPermissionModeGetter,
  setReviewSurfaceAvailable,
  settleHeldMessagesOnShutdown,
  type HeldApprovalRequest,
  type PeerMessageStatus,
} from './inbound-policy.js';

// 【補足】このファイルの役割: inbound-policy.ts（他セッションから届いたメッセージの受信ゲート）を検証する。
// 受信メッセージごとに次の 3 つのポリシーのどれかを決める:
//   - accept: そのままモデルへの入力キューに積む（messageQueueManager の enqueue）
//   - hold:   人間の判断待ちとして保留する（承認ダイアログで尋ねる場合と、`/peers` に黙って置く場合がある）
//   - refuse: 破棄する
// 判定材料: 明示設定（ユーザー設定 / リポジトリ設定）、自分の子孫セッションからか（selfSent）、
// 送信元がレジストリに載っているか（knownPeer）、送信側が申告した権限モードの分類（fromMode）と自分の権限モード。
// 基本方針は「自分より制限の緩いピアが、人間のレビューなしにこのセッションを操れないようにする」こと。
// 送信側には受領通知（receipt: delivered / held / denied / expired）を返す。
// 状態はモジュール変数で持つので、各テストの前後で _resetInboundPolicyForTest() により初期化している。
// 権限モード 'yolo' はすべてのツール実行を確認なしで許可するモード（bypass 分類）。

/**
 * The characters `sanitizeForDisplay` exists to remove.
 *
 * Checked by inclusion rather than by regex: a character class holding a control
 * character is itself the thing lint objects to, and the list reads better as a
 * list.
 *
 * 日本語
 * `sanitizeForDisplay` が取り除くために存在する文字（ESC、ゼロ幅スペース、双方向上書き文字、罫線文字）。
 *
 * 正規表現ではなく「含むかどうか」で確認する。制御文字を含む文字クラスはそれ自体が lint に咎められるものであり、
 * また一覧は一覧として書いたほうが読みやすい。
 */
const UNSAFE_DISPLAY_CHARS = ['\u001b', '\u200b', '\u202e', '\u2500'];

function hasUnsafeDisplayChars(text: string): boolean {
  return UNSAFE_DISPLAY_CHARS.some((character) => text.includes(character));
}

// 【補足】モック:
// - enqueue: モデルへの入力キューへの投入。呼ばれた＝メッセージがモデルに届いた、と判定するために使う
// - coreEvents.emitFeedback: TUI に出す通知（「X からのメッセージを保留しました」等）。文面の検証に使う
const enqueueMock = vi.hoisted(() => vi.fn());
vi.mock('../services/messageQueueManager.js', () => ({
  enqueue: enqueueMock,
  enqueuePendingNotification: vi.fn(),
}));
vi.mock('../utils/events.js', () => ({
  coreEvents: { emitFeedback: vi.fn() },
}));

// The mode-emit gate is off by default, which is what makes an undeclared
// sender the normal case. Tests that care about an attestation opt in.
// 権限モード申告（mode-emit）の機能ゲートは既定でオフ。だから「分類を申告しない送信者」が通常のケースになる。
// 申告（attestation）を扱うテストは、個別に有効化する（modeEmit.enabled = true）。
const modeEmit = vi.hoisted(() => ({ enabled: false }));
vi.mock('./cross-session-feature.js', () => ({
  isCrossSessionMessagingEnabled: () => true,
  isPeerModeEmitEnabled: () => modeEmit.enabled,
}));

// 【補足】保留メッセージの添付ファイル削除（peer-files.ts の discardPeerFiles）のモック。実ファイルは消さず呼び出しだけ記録する。
const discardMock = vi.hoisted(() => vi.fn().mockResolvedValue(0));
vi.mock('./peer-files.js', () => ({ discardPeerFiles: discardMock }));

function command(text: string): QueuedCommand {
  return { prompt: text, commandMode: 'prompt' };
}

// 【補足】受信メッセージ 1 件を作る。from は送信元アドレス、hints は送信側の申告など判定のヒント（fromMode / knownPeer）。
function message(text: string, overrides: Record<string, unknown> = {}) {
  return {
    command: command(text),
    from: 'uds:/tmp/peer.sock',
    hints: {},
    ...overrides,
  };
}

describe('inbound policy', () => {
  let receipts: Array<{
    from: string;
    status: PeerMessageStatus;
    knownPeer?: boolean;
  }>;

  // 【補足】受領通知の送り先（receipt sink）を差し替え、送信側に返したはずの通知を receipts 配列に記録する。
  beforeEach(() => {
    _resetInboundPolicyForTest();
    modeEmit.enabled = false;
    enqueueMock.mockClear();
    discardMock.mockClear();
    receipts = [];
    setPeerReceiptSink((msg, status) => {
      receipts.push({ from: msg.from, status, knownPeer: msg.knownPeer });
    });
  });

  afterEach(() => _resetInboundPolicyForTest());

  // 【補足】権限モードを 2 つの分類に振り分ける。bypass（確認なしで実行する）と prompting（確認を求める・拒否する）。
  describe('mode classification', () => {
    it('treats only bypassPermissions as bypass class', () => {
      expect(modeClassOf('yolo')).toBe('bypass');
      expect(modeClassOf('default')).toBe('prompting');
      expect(modeClassOf('acceptEdits')).toBe('prompting');
      expect(modeClassOf('auto')).toBe('prompting');
      // dontAsk denies rather than auto-approves, so it is not bypass class.
      // dontAsk は自動承認ではなく拒否するモードなので、bypass 分類ではない。
      expect(modeClassOf('dontAsk')).toBe('prompting');
    });
  });

  // 【補足】decideInboundPolicy(): メッセージのヒントからポリシー（policy）とその理由（cause）を決める。判定の優先順位:
  //   1. 明示設定（ユーザー/リポジトリ）  2. 自分の子孫セッション（selfSent）なら accept
  //   3. 未登録の送信元（knownPeer: false）なら hold  4. 自分の権限モードが不明なら hold
  //   5. 申告された分類が自分と一致すれば accept、異なれば hold  6. 申告なしなら、自分が prompting なら accept、bypass なら hold
  describe('decideInboundPolicy', () => {
    // 【補足】明示設定は最優先。自分の子孫からのメッセージでも refuse 設定なら拒否する。
    it('honours an explicit setting over everything else', () => {
      setCrossSessionInboundResolver(() => ({
        policy: 'refuse',
        source: 'user',
      }));
      setPermissionModeGetter(() => 'default');
      expect(decideInboundPolicy({ selfSent: true }).policy).toBe('refuse');
    });

    // 【補足】自分が起動した子セッション（子孫）からのメッセージは、自分が bypass でも受け入れる（信頼できる身内）。
    it('accepts a message from our own descendant', () => {
      setPermissionModeGetter(() => 'yolo');
      expect(decideInboundPolicy({ selfSent: true }).policy).toBe('accept');
    });

    // 【補足】起動直後などで自分の権限モードがまだ分からないうちは、判断できないので保留する。
    it('holds when the local permission mode is unknown', () => {
      const decision = decideInboundPolicy({});
      expect(decision.policy).toBe('hold');
      expect(decision.cause).toBe('mode-unknown');
    });

    // 【補足】送信側が申告した分類が自分と同じ（どちらも prompting）なら、より緩い相手ではないので受け入れる。
    it('accepts a sender whose declared class matches ours', () => {
      modeEmit.enabled = true;
      setPermissionModeGetter(() => 'default');
      expect(decideInboundPolicy({ fromMode: 'prompting' }).policy).toBe(
        'accept',
      );
    });

    // 【補足】送信側が bypass で自分が prompting なら、確認なしで動く相手に操られる恐れがあるので保留。
    it('holds a sender whose declared class differs', () => {
      modeEmit.enabled = true;
      setPermissionModeGetter(() => 'default');
      const decision = decideInboundPolicy({ fromMode: 'bypass' });
      expect(decision.policy).toBe('hold');
      expect(decision.cause).toBe('mode-mismatch');
    });

    // The receiver discards an attestation while the gate is off, so a peer on
    // an older build cannot shorten its own path to `accept`.
    // ゲートがオフの間、受信側は申告を捨てる。そのため古いビルドのピアが、自分に都合よく `accept` への近道をすることはできない。
    it('ignores a declared class while the gate is off', () => {
      setPermissionModeGetter(() => 'yolo');
      const decision = decideInboundPolicy({ fromMode: 'bypass' });
      expect(decision.policy).toBe('hold');
      expect(decision.cause).toBe('no-mode-asserted');
    });

    // With the gate off nothing declares, so a prompting session accepts peer
    // traffic outright and `mode-mismatch` is unreachable.
    // ゲートがオフなら誰も申告しないので、prompting のセッションはピアからの通信をそのまま受け入れ、`mode-mismatch` には到達しない。
    it('accepts undeclared traffic when we prompt, with the gate off', () => {
      setPermissionModeGetter(() => 'default');
      const decision = decideInboundPolicy({ fromMode: 'bypass' });
      expect(decision.policy).toBe('accept');
      expect(decision.cause).toBe('default-accept');
    });

    // 【補足】自分が bypass で相手が申告なしなら保留する（確認なしで動く自分を他人に操らせないため）。
    it('holds an undeclared sender when we are in bypass class', () => {
      setPermissionModeGetter(() => 'yolo');
      expect(decideInboundPolicy({}).cause).toBe('no-mode-asserted');
    });

    it('accepts an undeclared sender when we prompt', () => {
      setPermissionModeGetter(() => 'default');
      expect(decideInboundPolicy({}).policy).toBe('accept');
    });

    // 【補足】送信元アドレスがセッションレジストリに載っていない（偽造の可能性がある）送信者の扱い。
    describe('unregistered senders', () => {
      it('holds a sender whose address names no registered session', () => {
        setPermissionModeGetter(() => 'default');
        expect(decideInboundPolicy({ knownPeer: false })).toEqual({
          policy: 'hold',
          cause: 'unregistered-sender',
        });
      });

      it('accepts a registered sender exactly as before', () => {
        setPermissionModeGetter(() => 'default');
        expect(decideInboundPolicy({ knownPeer: true })).toEqual({
          policy: 'accept',
          cause: 'default-accept',
        });
      });

      // Ahead of the mode check, so a message arriving during startup is held
      // under a cause that asks rather than one that waits silently.
      // 権限モードの確認より前に判定するので、起動中に届いたメッセージも「黙って待つ」理由ではなく「尋ねる」理由で保留される。
      it('decides before the local permission mode is known', () => {
        expect(decideInboundPolicy({ knownPeer: false }).cause).toBe(
          'unregistered-sender',
        );
      });

      it('is not carried past by a matching declared class', () => {
        modeEmit.enabled = true;
        setPermissionModeGetter(() => 'default');
        expect(
          decideInboundPolicy({ fromMode: 'prompting', knownPeer: false })
            .cause,
        ).toBe('unregistered-sender');
      });

      it('names itself over no-mode-asserted in bypass class', () => {
        setPermissionModeGetter(() => 'yolo');
        expect(decideInboundPolicy({ knownPeer: false }).cause).toBe(
          'unregistered-sender',
        );
      });

      it('yields to our own descendant', () => {
        setPermissionModeGetter(() => 'default');
        expect(
          decideInboundPolicy({ selfSent: true, knownPeer: false }).policy,
        ).toBe('accept');
      });

      it('yields to an explicit accept', () => {
        setPermissionModeGetter(() => 'default');
        setCrossSessionInboundResolver(() => ({
          policy: 'accept',
          source: 'user',
        }));
        expect(decideInboundPolicy({ knownPeer: false }).policy).toBe('accept');
      });

      // 【補足】レビューできる画面（TUI など）が無い環境（ヘッドレス等）では、保留しても誰も判断できないので拒否する。
      it('is refused where nobody can review it', () => {
        setPermissionModeGetter(() => 'default');
        setReviewSurfaceAvailable(false);
        expect(decideInboundPolicy({ knownPeer: false })).toEqual({
          policy: 'refuse',
          cause: 'no-review-surface',
        });
      });
    });
  });

  // 【補足】applyInboundPolicy(): 判定したポリシーを実際に適用する（キュー投入・破棄・保留キューへの格納）と、送信側への受領通知。
  describe('applyInboundPolicy', () => {
    beforeEach(() => setPermissionModeGetter(() => 'default'));

    it('enqueues an accepted message and reports delivery', () => {
      expect(applyInboundPolicy(message('hi'))).toBe('accept');
      expect(enqueueMock).toHaveBeenCalledTimes(1);
      expect(receipts).toEqual([
        { from: 'uds:/tmp/peer.sock', status: 'delivered' },
      ]);
    });

    it('drops a refused message without enqueuing', () => {
      setCrossSessionInboundResolver(() => ({
        policy: 'refuse',
        source: 'user',
      }));
      expect(applyInboundPolicy(message('hi'))).toBe('refused');
      expect(enqueueMock).not.toHaveBeenCalled();
      expect(receipts[0]?.status).toBe('denied');
    });

    it('parks a held message and reports it held', () => {
      setCrossSessionInboundResolver(() => ({
        policy: 'hold',
        source: 'user',
      }));
      expect(applyInboundPolicy(message('hi'))).toBe('held');
      expect(enqueueMock).not.toHaveBeenCalled();
      expect(listHeldMessages()).toHaveLength(1);
      expect(receipts[0]?.status).toBe('held');
    });

    // 【補足】保留キューは MAX_HELD_MESSAGES 件が上限。超えたら最も古いものを追い出し（evict）、送信側に expired を通知する。
    it('evicts the oldest entry past the cap and expires it', () => {
      setCrossSessionInboundResolver(() => ({
        policy: 'hold',
        source: 'user',
      }));
      for (let i = 0; i <= MAX_HELD_MESSAGES; i++) {
        applyInboundPolicy(message(`msg-${i}`));
      }
      const held = listHeldMessages();
      expect(held).toHaveLength(MAX_HELD_MESSAGES);
      expect(summarizeHeldMessage(held[0]).preview).toBe('msg-1');
      expect(receipts.some((r) => r.status === 'expired')).toBe(true);
    });
  });

  // 【補足】resolveHeldMessage(): 保留中のメッセージに人間の判断（approve / deny / expire）を適用する。
  describe('resolveHeldMessage', () => {
    beforeEach(() => {
      setPermissionModeGetter(() => 'default');
      setCrossSessionInboundResolver(() => ({
        policy: 'hold',
        source: 'user',
      }));
    });

    it('delivers on approve', () => {
      applyInboundPolicy(message('do it'));
      const id = listHeldMessages()[0].id;
      expect(resolveHeldMessage(id, 'approve')).toBe('delivered');
      expect(enqueueMock).toHaveBeenCalledTimes(1);
      expect(listHeldMessages()).toHaveLength(0);
    });

    it('drops on deny and tells the sender', () => {
      applyInboundPolicy(message('do it'));
      const id = listHeldMessages()[0].id;
      expect(resolveHeldMessage(id, 'deny')).toBe('dropped');
      expect(enqueueMock).not.toHaveBeenCalled();
      expect(receipts.at(-1)?.status).toBe('denied');
    });

    it('reports an unknown id as gone', () => {
      expect(resolveHeldMessage('nope', 'approve')).toBe('gone');
    });

    /**
     * Every hold is announced when it arrives. Approval ends visibly — the
     * message itself appears in the feed — but a denial or an expiry used to
     * write nothing, leaving "Held a message from X" as the last word on a
     * thread that had in fact finished.
     *
     * 日本語
     * 保留は到着時に必ず通知される。承認の場合は終わりが目に見える（メッセージ自体がフィードに現れる）が、
     * 拒否や期限切れの場合は以前は何も書かなかった。そのため、実際には終わっているやり取りの最後の言葉が
     * 「X からのメッセージを保留しました」のまま残ってしまっていた。
     */
    describe('closes the thread it opened', () => {
      function feedbackTexts(): string[] {
        return vi
          .mocked(coreEvents.emitFeedback)
          .mock.calls.map((call) => String(call[1]));
      }

      it('says so on deny, naming the sender it announced', () => {
        applyInboundPolicy(message('do it', { fromName: 'bar' }));
        const announced = feedbackTexts().at(-1) ?? '';

        resolveHeldMessage(listHeldMessages()[0].id, 'deny');

        const closing = feedbackTexts().at(-1) ?? '';
        expect(closing).toContain('Declined');
        // Same sender, same spelling: two different renderings of one identity
        // read as two different messages.
        // 同じ送信者は同じ綴りで表示する。1 つの身元を 2 通りに表示すると、別々の 2 つのメッセージのように読めてしまう。
        const sender = `bar -${peerHandle('/tmp/peer.sock')}`;
        expect(announced).toContain(sender);
        expect(closing).toContain(sender);
      });

      it('says so on expiry', () => {
        applyInboundPolicy(message('do it'));
        resolveHeldMessage(listHeldMessages()[0].id, 'expire');

        expect(feedbackTexts().at(-1)).toContain('expired');
      });

      /** Approval is not announced here — the delivered message is the ending. （承認はここでは通知しない。配送されたメッセージ自体が終わりの合図になる） */
      it('stays quiet on approve', () => {
        applyInboundPolicy(message('do it'));
        const before = feedbackTexts().length;

        resolveHeldMessage(listHeldMessages()[0].id, 'approve');

        expect(feedbackTexts()).toHaveLength(before);
      });
    });
  });

  // 【補足】reevaluateHeldMessages(): 設定や権限モードが変わったときに保留中のメッセージを判定し直す。
  // accept になれば配送、refuse になれば破棄、hold のままなら残す。
  describe('reevaluateHeldMessages', () => {
    it('delivers entries that now resolve to accept', () => {
      setPermissionModeGetter(() => 'default');
      setCrossSessionInboundResolver(() => ({
        policy: 'hold',
        source: 'user',
      }));
      applyInboundPolicy(message('later'));

      setCrossSessionInboundResolver(() => ({
        policy: 'accept',
        source: 'user',
      }));
      reevaluateHeldMessages();

      expect(enqueueMock).toHaveBeenCalledTimes(1);
      expect(listHeldMessages()).toHaveLength(0);
    });

    it('drops entries that now resolve to refuse', () => {
      setPermissionModeGetter(() => 'default');
      setCrossSessionInboundResolver(() => ({
        policy: 'hold',
        source: 'user',
      }));
      applyInboundPolicy(message('later'));

      setCrossSessionInboundResolver(() => ({
        policy: 'refuse',
        source: 'user',
      }));
      reevaluateHeldMessages();

      expect(enqueueMock).not.toHaveBeenCalled();
      expect(listHeldMessages()).toHaveLength(0);
    });

    it('keeps entries that still hold', () => {
      setPermissionModeGetter(() => 'default');
      setCrossSessionInboundResolver(() => ({
        policy: 'hold',
        source: 'user',
      }));
      applyInboundPolicy(message('later'));
      reevaluateHeldMessages();
      expect(listHeldMessages()).toHaveLength(1);
    });
  });

  // 【補足】設定がどこから来たか（ユーザー設定 'user' か、リポジトリに同梱された設定 'repo' か）を cause で区別する。
  // リポジトリ設定はクローンした全員に配られるもので、本人の意思とは限らないため扱いを変える（後述の承認リクエストのテスト参照）。
  describe('settings-source attribution', () => {
    beforeEach(() => setPermissionModeGetter(() => 'default'));

    it('marks a user-scoped hold as an explicit setting', () => {
      setCrossSessionInboundResolver(() => ({
        policy: 'hold',
        source: 'user',
      }));
      expect(decideInboundPolicy({}).cause).toBe('explicit-setting');
    });

    it('marks a repository-scoped hold distinctly', () => {
      setCrossSessionInboundResolver(() => ({
        policy: 'hold',
        source: 'repo',
      }));
      expect(decideInboundPolicy({}).cause).toBe('repo-setting');
      applyInboundPolicy(message('hi'));
      expect(listHeldMessages()[0]?.cause).toBe('repo-setting');
    });

    // 【補足】describeEffectiveInboundPolicy(): メッセージが無くても現在有効なポリシーを答える（/status などの表示用）。
    it('reports the effective policy with no message in hand', () => {
      setCrossSessionInboundResolver(() => ({
        policy: 'refuse',
        source: 'repo',
      }));
      expect(describeEffectiveInboundPolicy()).toEqual({
        policy: 'refuse',
        cause: 'repo-setting',
      });
    });
  });

  // 【補足】レビュー画面が無い環境での扱い。権限モードの同等性（parity）から生じた保留は誰も判断できないので拒否に変える。
  // 一方、ユーザーやリポジトリが明示的に設定した hold はそのまま尊重する（`/peers` で後から確認できる前提）。
  describe('no review surface', () => {
    beforeEach(() => setReviewSurfaceAvailable(false));

    it('refuses a hold that came from permission-mode parity', () => {
      setPermissionModeGetter(() => 'yolo');
      const decision = decideInboundPolicy({});
      expect(decision).toEqual({
        policy: 'refuse',
        cause: 'no-review-surface',
      });
    });

    it('refuses a parity hold caused by a mode mismatch', () => {
      modeEmit.enabled = true;
      setPermissionModeGetter(() => 'default');
      expect(decideInboundPolicy({ fromMode: 'bypass' }).policy).toBe('refuse');
    });

    it('honours an explicitly configured hold', () => {
      setPermissionModeGetter(() => 'default');
      setCrossSessionInboundResolver(() => ({
        policy: 'hold',
        source: 'user',
      }));
      const decision = decideInboundPolicy({});
      expect(decision.policy).toBe('hold');
      expect(decision.cause).toBe('explicit-setting');
    });

    it('honours a repository-configured hold', () => {
      setPermissionModeGetter(() => 'default');
      setCrossSessionInboundResolver(() => ({
        policy: 'hold',
        source: 'repo',
      }));
      expect(decideInboundPolicy({}).policy).toBe('hold');
    });

    it('leaves accept untouched', () => {
      setPermissionModeGetter(() => 'default');
      expect(decideInboundPolicy({}).policy).toBe('accept');
    });
  });

  // 【補足】settleHeldMessagesOnShutdown(): 終了時に保留中のメッセージをすべて期限切れにし、各送信者に通知して片付ける。戻り値は処理件数。
  describe('shutdown settlement', () => {
    beforeEach(() => {
      setPermissionModeGetter(() => 'default');
      setCrossSessionInboundResolver(() => ({
        policy: 'hold',
        source: 'user',
      }));
    });

    it('does nothing when nothing is held', async () => {
      expect(await settleHeldMessagesOnShutdown()).toBe(0);
    });

    it('expires every held message and tells each sender', async () => {
      applyInboundPolicy(message('one'));
      applyInboundPolicy(message('two'));
      receipts.length = 0;

      expect(await settleHeldMessagesOnShutdown()).toBe(2);
      expect(listHeldMessages()).toHaveLength(0);
      expect(receipts.map((r) => r.status)).toEqual(['expired', 'expired']);
    });

    it('gives up within the budget when receipts never complete', async () => {
      // A peer that accepts the connection but never closes it would otherwise
      // hold the process open for the client's full five-second timeout.
      // 接続は受け付けるが決して閉じないピアがいると、そうしなければクライアントのタイムアウト（5 秒）いっぱいまでプロセスの終了が引き止められてしまう。
      // 【補足】決して完了しない Promise を返す sink を使い、予算（引数の 50ms）内で諦めて終了処理が進むことを確認する。
      setPeerReceiptSink(() => new Promise<void>(() => {}));
      applyInboundPolicy(message('stuck'));

      const startedAt = Date.now();
      await settleHeldMessagesOnShutdown(50);
      expect(Date.now() - startedAt).toBeLessThan(HOLD_SETTLEMENT_BUDGET_MS);
      expect(listHeldMessages()).toHaveLength(0);
    });

    // 【補足】通知の送信で例外が出ても終了処理は失敗しない。
    it('survives a sink that throws', async () => {
      setPeerReceiptSink(() => {
        throw new Error('socket gone');
      });
      applyInboundPolicy(message('doomed'));
      await expect(settleHeldMessagesOnShutdown()).resolves.toBe(1);
    });

    it('clears the queue so a late arrival cannot be stranded', async () => {
      applyInboundPolicy(message('one'));
      await settleHeldMessagesOnShutdown();
      expect(listHeldMessages()).toHaveLength(0);
      expect(await settleHeldMessagesOnShutdown()).toBe(0);
    });
  });
  // 【補足】承認リクエスト: 「未解決の信頼の問題」を表す保留は、setHeldMessageListener() で登録された画面
  // （cli の usePeerInboundApproval.ts の承認ダイアログ）に質問として渡される。リスナーが true を返すと「質問を引き受けた」
  // ことになり、そのエントリは人間の回答待ちとして固定（pin）される。false なら引き受けず、エントリは固定されない。
  describe('approval requests', () => {
    let requests: HeldApprovalRequest[];

    /** A surface that takes the question. （質問を引き受ける画面） */
    const asking = (request: HeldApprovalRequest): boolean => {
      requests.push(request);
      return true;
    };

    /** A surface that sees the request and declines to ask about it. （リクエストを見たうえで、質問するのを断る画面。例: 既に別の質問を表示中） */
    const declining = (request: HeldApprovalRequest): boolean => {
      requests.push(request);
      return false;
    };

    beforeEach(() => {
      requests = [];
      setPermissionModeGetter(() => 'yolo');
      setHeldMessageListener(asking);
    });

    // [AC2] The `held` receipt explains the terminal one that follows it, so it
    // has to be on the wire first even when the surface answers in the same
    // tick. A listener that resolves synchronously is the case that catches it.
    // [AC2] `held` の受領通知は、その後に続く最終的な通知の前提を説明するものなので、画面が同じティック内で回答した場合でも
    // 先に送られていなければならない。同期的に回答するリスナーが、この順序の誤りを捉えるケースになる。
    it('sends the held receipt before a synchronous answer', () => {
      setHeldMessageListener((request) => {
        resolveHeldMessage(request.id, 'approve');
        return false;
      });

      applyInboundPolicy(message('answered immediately'));

      expect(receipts.map((r) => r.status)).toEqual(['held', 'delivered']);
    });

    // [AC1] A bypass receiver with nobody declaring a class is the default
    // configuration, and is the case the whole feature exists for.
    // [AC1] 受信側が bypass で誰も分類を申告しない状態が既定の構成であり、この機能全体がまさにそのために存在するケース。
    it('asks about a hold caused by an undeclared sender', () => {
      applyInboundPolicy(message('run this'));
      expect(requests).toHaveLength(1);
      expect(requests[0]?.cause).toBe('no-mode-asserted');
      expect(requests[0]?.summary.preview).toBe('run this');
    });

    // [RA9] Resolved once on arrival and carried, because both consumers need it
    // and one of them — the receipt sink — must not do I/O. The dialog used to
    // resolve it again after rendering an unqualified claim.
    // [RA9] 到着時に一度だけ判定して持ち回る。2 つの利用者（承認ダイアログと受領通知の sink）の両方が必要とし、
    // そのうち受領通知の sink は I/O をしてはならないからだ。以前のダイアログは、但し書きのない主張を表示した後でもう一度判定し直していた。
    it('[RA9] carries the arrival-time known-peer answer to both consumers', () => {
      applyInboundPolicy(message('run this', { knownPeer: true }));

      expect(requests[0]?.knownPeer).toBe(true);
      expect(receipts).toEqual([
        { from: 'uds:/tmp/peer.sock', status: 'held', knownPeer: true },
      ]);
    });

    // 【補足】転送層が knownPeer を伝えなかった場合は false（不明＝未登録扱い）を既定値にする（安全側）。
    it('[RA9] defaults to unknown when the transport did not say', () => {
      applyInboundPolicy(message('run this'));
      expect(requests[0]?.knownPeer).toBe(false);
    });

    /**
     * [RA13] The notice announcing a hold names the sender, and that name is a
     * string the sender typed into its own envelope.
     *
     * It used to be interpolated raw, one line away from the summary that exists
     * to make peer text safe to display: a sender could clear the receiver's
     * screen, or draw a box around text of its choosing, in the very message
     * telling the user there was something to approve.
     *
     * 日本語
     * [RA13] 保留を知らせる通知は送信者の名前を表示するが、その名前は送信者が自分のエンベロープに書き込んだ文字列である。
     *
     * 以前はそれを、ピアのテキストを安全に表示するための要約処理のすぐ隣で、無害化せずにそのまま埋め込んでいた。
     * そのため送信者は、「承認すべきものがある」とユーザーに知らせるまさにその通知の中で、受信側の画面を消去したり、
     * 自分で選んだテキストを枠で囲んで（本物の UI のように）見せたりできてしまった。
     */
    describe('[RA13] a hostile claimed name', () => {
      const HOSTILE = '\u001b[2Jwiped\u202e\u200b\u2500\u2500';

      function lastFeedback(): string {
        const calls = vi.mocked(coreEvents.emitFeedback).mock.calls;
        return String(calls.at(-1)?.[1] ?? '');
      }

      it('strips control characters from the notice', () => {
        applyInboundPolicy(message('run this', { fromName: HOSTILE }));

        expect(lastFeedback()).toContain('wiped');
        expect(hasUnsafeDisplayChars(lastFeedback())).toBe(false);
      });

      /**
       * A nameless sender is now announced by the handle its address derives to,
       * rather than by the address itself. Two reasons: the handle is the string
       * `/peers` and the approval dialog already show, and an address is a socket
       * path — sanitizing one leaves a line of filesystem noise where the
       * sender's identity should be.
       *
       * 日本語
       * 名前の無い送信者は、アドレスそのものではなく、アドレスから導出したハンドルで通知されるようになった。理由は 2 つ。
       * ハンドルは `/peers` と承認ダイアログが既に表示している文字列であること。そしてアドレスはソケットのパスなので、
       * 無害化しても、送信者の身元があるべき場所にファイルシステムの雑音のような 1 行が残るだけだからだ。
       */
      it('names the address-derived handle when no name was claimed', () => {
        const socketPath = '/tmp/elsewhere.sock\u001b\u2500';
        applyInboundPolicy(
          message('run this', {
            from: 'uds:%2Ftmp%2Felsewhere.sock\u001b\u2500',
          }),
        );

        expect(lastFeedback()).toContain(`-${peerHandle(socketPath)}`);
        expect(lastFeedback()).not.toContain('elsewhere');
        expect(hasUnsafeDisplayChars(lastFeedback())).toBe(false);
      });

      // The class is scoped to what can impersonate this CLI's own chrome, so
      // ordinary CJK punctuation has to survive it untouched.
      // 除去対象は、この CLI 自身の UI 装飾になりすませる文字に限られる。だから普通の CJK の句読点（全角括弧など）は手付かずで残らなければならない。
      it('leaves an ordinary non-ASCII name intact', () => {
        applyInboundPolicy(
          message('run this', {
            fromName: '\u6784\u5efa\u4f1a\u8bdd\uff08\u4e3b\uff09',
          }),
        );

        expect(lastFeedback()).toContain(
          '\u6784\u5efa\u4f1a\u8bdd\uff08\u4e3b\uff09',
        );
      });

      // The dialog and the notice describe the same message, so they are built
      // from one summary rather than two.
      // ダイアログと通知は同じメッセージを説明するので、2 つではなく 1 つの要約から組み立てる。
      it('shows the surface the same summary the notice was built from', () => {
        applyInboundPolicy(message('run this', { fromName: HOSTILE }));

        expect(requests[0]?.summary.claimedName).toBe('[2Jwiped');
        expect(lastFeedback()).toContain(requests[0].summary.claimedName);
      });
    });

    // [AC1] The other prompting cause, reachable only with the gate on.
    // [AC1] 質問を伴うもう 1 つの理由（mode-mismatch）。ゲートがオンのときだけ到達できる。
    it('asks about a mode mismatch', () => {
      modeEmit.enabled = true;
      setPermissionModeGetter(() => 'default');
      applyInboundPolicy(
        message('run this', { hints: { fromMode: 'bypass' } }),
      );
      expect(requests[0]?.cause).toBe('mode-mismatch');
    });

    // [AC8] An explicit hold is a standing instruction, not a question, and
    // prompting per message would nullify the setting the user chose.
    // [AC8] 明示的な hold 設定は常に有効な指示であって質問ではない。メッセージごとに尋ねると、ユーザーが選んだ設定を無意味にしてしまう。
    it('does not ask about an explicitly configured hold', () => {
      setCrossSessionInboundResolver(() => ({
        policy: 'hold',
        source: 'user',
      }));
      applyInboundPolicy(message('parked'));
      expect(requests).toHaveLength(0);
      expect(listHeldMessages()).toHaveLength(1);
    });

    // The mirror of the case above: the same value, arriving from a file the
    // repository ships to everyone who clones it, is not this user's standing
    // instruction. Left silent, a checked-in setting could remove the prompt a
    // session would otherwise have raised on its own.
    // 上のケースの鏡写し。同じ値でも、リポジトリがクローンした全員に配るファイルから来たものは、このユーザーの常設の指示ではない。
    // 黙って保留させると、リポジトリにコミットされた設定によって、本来セッションが自分で出していたはずの確認を消せてしまう。
    it('asks about a repository-configured hold', () => {
      setCrossSessionInboundResolver(() => ({
        policy: 'hold',
        source: 'repo',
      }));
      applyInboundPolicy(message('shipped by the repo'));
      expect(requests).toHaveLength(1);
      expect(requests[0].cause).toBe('repo-setting');
    });

    // [AC8] mode-unknown drains itself once the getter is installed.
    // [AC8] mode-unknown の保留は、権限モードの取得関数が登録されれば自然に解消されるので、尋ねない。
    it('does not ask when the permission mode is unknown', () => {
      setPermissionModeGetter(undefined);
      setHeldMessageListener(asking);
      applyInboundPolicy(message('early'));
      expect(requests).toHaveLength(0);
      expect(listHeldMessages()[0]?.cause).toBe('mode-unknown');
    });

    // [AC2] Approving delivers the message the peer actually sent.
    // [AC2] 承認すると、ピアが実際に送ったメッセージ（全文）が配送される。
    it('delivers the full body on approval', () => {
      applyInboundPolicy(message('the whole thing'));
      const id = requests[0].id;
      expect(resolveHeldMessage(id, 'approve')).toBe('delivered');
      expect(enqueueMock.mock.calls[0]?.[0]?.prompt).toBe('the whole thing');
      expect(receipts.at(-1)?.status).toBe('delivered');
    });

    // [AC14] Every path that removes the entry withdraws the question first.
    // [AC14] エントリを取り除くすべての経路は、まず質問を取り下げる（リクエストの AbortSignal を中断状態にする）。
    it('aborts the request when the message is released', () => {
      // Declined, so the entry is releasable: a pinned one would stay put.
      // 質問を断られているのでエントリは解放できる。固定（pin）されていれば、その場に留まるはず。
      setHeldMessageListener(declining);
      applyInboundPolicy(message('released'));
      const request = requests[0];
      expect(request.signal.aborted).toBe(false);

      setCrossSessionInboundResolver(() => ({
        policy: 'accept',
        source: 'user',
      }));
      reevaluateHeldMessages();
      expect(request.signal.aborted).toBe(true);
    });

    it('aborts the request when the message is evicted', () => {
      setCrossSessionInboundResolver(() => ({
        policy: 'hold',
        source: 'user',
      }));
      setHeldMessageListener(asking);
      setCrossSessionInboundResolver(undefined);

      applyInboundPolicy(message('first'));
      const first = requests[0];
      // Eviction is deliberately not pinned: it is an external condition the
      // user cannot answer, so an outstanding question does not block it.
      // 追い出し（eviction）は意図的に pin の対象外にしている。ユーザーが答えられない外部の条件なので、未回答の質問があっても妨げない。
      for (let i = 0; i < MAX_HELD_MESSAGES; i++) {
        applyInboundPolicy(message(`filler-${i}`));
      }
      expect(first.signal.aborted).toBe(true);
    });

    // 【補足】終了時にも質問を取り下げる。
    it('aborts the request at shutdown', async () => {
      applyInboundPolicy(message('going away'));
      const request = requests[0];
      await settleHeldMessagesOnShutdown();
      expect(request.signal.aborted).toBe(true);
    });

    // [AC14] Belt and braces: the abort withdraws the dialog, and an answer
    // that arrives anyway finds nothing to act on.
    // [AC14] 二重の安全策。中断でダイアログを取り下げ、それでも届いた回答は対象が無いので何もしない（'gone'）。
    it('treats a late answer as a no-op', async () => {
      applyInboundPolicy(message('gone'));
      const id = requests[0].id;
      await settleHeldMessagesOnShutdown();
      expect(resolveHeldMessage(id, 'approve')).toBe('gone');
      expect(enqueueMock).not.toHaveBeenCalled();
    });

    // [AC15] Once a question is in front of a human it is theirs to answer.
    // Otherwise switching permission mode for an unrelated reason would deliver
    // the peer's instruction and make the prompt vanish unanswered.
    // [AC15] 質問がいったん人間の前に出たら、答えるのはその人だ。そうしないと、無関係な理由で権限モードを切り替えただけで
    // ピアの指示が配送され、確認ダイアログが未回答のまま消えてしまう。
    it('pins an outstanding request against re-evaluation', () => {
      applyInboundPolicy(message('asked about'));
      const request = requests[0];

      setPermissionModeGetter(() => 'default');
      reevaluateHeldMessages();

      expect(enqueueMock).not.toHaveBeenCalled();
      expect(request.signal.aborted).toBe(false);
      expect(listHeldMessages()).toHaveLength(1);

      expect(resolveHeldMessage(request.id, 'approve')).toBe('delivered');
      expect(enqueueMock).toHaveBeenCalledTimes(1);
    });

    // [AC15] The pin is exactly one entry wide.
    // [AC15] 固定（pin）されるのはちょうど 1 エントリだけ。
    it('releases other entries in the same pass', () => {
      applyInboundPolicy(message('asked about'));
      // The surface takes one question at a time; the second hold is queued.
      // 画面は一度に 1 つの質問しか扱わないので、2 つ目の保留は待ち行列に入る。
      setHeldMessageListener(declining);
      applyInboundPolicy(message('not asked about'));

      setPermissionModeGetter(() => 'default');
      reevaluateHeldMessages();

      expect(enqueueMock).toHaveBeenCalledTimes(1);
      expect(enqueueMock.mock.calls[0]?.[0]?.prompt).toBe('not asked about');
      expect(listHeldMessages()).toHaveLength(1);
    });

    // [AC13] A listener that declines leaves the entry unpinned, so it is not
    // held hostage by a question nobody was asked.
    // [AC13] 断ったリスナーはエントリを固定しないので、誰にも尋ねられていない質問のせいでエントリが人質になることはない。
    // 【補足】【注意: 実装との差異】このコメントの内容は直下のテスト（未登録送信者について尋ねる）ではなく、
    // 後方の 'does not pin a request the surface declined' の内容に対応しているように見える（位置のずれ）。
    it('asks about a sender whose address names no registered session', () => {
      setPermissionModeGetter(() => 'default');
      applyInboundPolicy(message('ghost', { hints: { knownPeer: false } }));
      expect(requests).toHaveLength(1);
      expect(requests[0].cause).toBe('unregistered-sender');
    });

    // A hold's cause is what decides whether anyone is asked, so keeping the
    // arrival-time one left this hold sitting silently in /peers once the mode
    // it was waiting on turned out to warrant a question.
    // 保留の理由（cause）が、誰かに尋ねるかどうかを決める。そのため到着時の理由を持ち続けていると、待っていた権限モードが
    // 判明して質問に値すると分かった後も、この保留は /peers の中で黙って置かれたままになっていた。
    // 【補足】setPermissionModeGetter() を呼ぶだけで再判定が走り、cause が更新されて質問が出ることを確認する。
    it('asks once a re-judged hold becomes a question', () => {
      setPermissionModeGetter(undefined);
      applyInboundPolicy(message('early'));
      expect(requests).toHaveLength(0);
      expect(listHeldMessages()[0]?.cause).toBe('mode-unknown');

      setPermissionModeGetter(() => 'yolo');

      expect(listHeldMessages()[0]?.cause).toBe('no-mode-asserted');
      expect(requests).toHaveLength(1);
      expect(requests[0].cause).toBe('no-mode-asserted');
      expect(requests[0].heldCount).toBe(1);
    });

    // 【補足】既に質問として扱った保留は、再判定で同じ理由のままなら二度尋ねない。
    it('does not ask again when a re-judged hold was already a question', () => {
      setHeldMessageListener(declining);
      applyInboundPolicy(message('queued'));
      expect(requests).toHaveLength(1);

      reevaluateHeldMessages();
      expect(requests).toHaveLength(1);
    });

    // 【補足】再判定で出た質問に、リスナーがその場で（同期的に）回答しても正しく配送される。
    it('lets a surface answer a re-judged hold synchronously', () => {
      setPermissionModeGetter(undefined);
      applyInboundPolicy(message('early'));
      setHeldMessageListener((request) => {
        requests.push(request);
        resolveHeldMessage(request.id, 'approve');
        return true;
      });

      setPermissionModeGetter(() => 'yolo');

      expect(enqueueMock).toHaveBeenCalledTimes(1);
      expect(listHeldMessages()).toHaveLength(0);
    });

    // Eviction is not blocked by a question, but given a choice it takes an
    // entry nobody is looking at.
    // 追い出しは質問によって妨げられないが、選べるなら誰も見ていないエントリを先に追い出す。
    it('evicts an entry nobody is being asked about first', () => {
      applyInboundPolicy(message('asked about'));
      const first = requests[0];
      setHeldMessageListener(declining);
      for (let i = 0; i < MAX_HELD_MESSAGES; i++) {
        applyInboundPolicy(message(`filler-${i}`));
      }
      expect(first.signal.aborted).toBe(false);
      const previews = listHeldMessages().map(
        (entry) => summarizeHeldMessage(entry).preview,
      );
      expect(previews[0]).toBe('asked about');
      expect(previews).not.toContain('filler-0');
    });

    it('does not pin a request the surface declined', () => {
      setHeldMessageListener(declining);
      applyInboundPolicy(message('declined'));

      setPermissionModeGetter(() => 'default');
      reevaluateHeldMessages();
      expect(enqueueMock).toHaveBeenCalledTimes(1);
    });

    // [AC11] Expiry says nobody was there; denial says someone refused.
    // [AC11] 期限切れ（expired）は「誰もいなかった」、拒否（denied）は「誰かが断った」を意味するので、通知でも区別する。
    it('separates expiry from denial on the wire', () => {
      applyInboundPolicy(message('timed out'));
      resolveHeldMessage(requests[0].id, 'expire');
      expect(receipts.at(-1)?.status).toBe('expired');

      applyInboundPolicy(message('refused'));
      resolveHeldMessage(requests[1].id, 'deny');
      expect(receipts.at(-1)?.status).toBe('denied');
    });
  });

  /**
   * A forged address is free, so these holds can arrive as fast as a process
   * can write. The user gets one notice per window and `/peers` keeps the rest;
   * the queue gives up forged entries before anything else.
   *
   * 日本語
   * アドレスの偽造にはコストがかからないので、こうした保留はプロセスが書き込める速さで届きうる。ユーザーへの通知は
   * 時間窓ごとに 1 回だけにし、残りは `/peers` に保持する。保留キューは何よりも先に偽造エントリを手放す。
   */
  describe('unregistered-sender flood', () => {
    const feedback = () =>
      vi
        .mocked(coreEvents.emitFeedback)
        .mock.calls.map(([, text]) => String(text))
        .filter((text) => text.startsWith('Held a message'));

    const ghost = (i: number) =>
      message(`ghost-${i}`, {
        from: `uds:/tmp/test-socks/ghost-${i}.sock`,
        hints: { knownPeer: false },
      });

    beforeEach(() => {
      vi.mocked(coreEvents.emitFeedback).mockClear();
      vi.useFakeTimers({ toFake: ['Date'] });
    });

    afterEach(() => vi.useRealTimers());

    it('announces a burst once and keeps every entry listable', () => {
      setPermissionModeGetter(() => 'default');
      for (let i = 0; i < 150; i++) applyInboundPolicy(ghost(i));

      expect(feedback()).toHaveLength(1);
      expect(listHeldMessages()).toHaveLength(MAX_HELD_MESSAGES);
    });

    // 【補足】抑制した件数は、次の時間窓の最初の通知で「他に N 件保留」とまとめて伝える。
    it('counts the suppressed holds in the next window', () => {
      setPermissionModeGetter(() => 'default');
      for (let i = 0; i < 5; i++) applyInboundPolicy(ghost(i));

      vi.advanceTimersByTime(UNREGISTERED_NOTICE_WINDOW_MS);
      applyInboundPolicy(ghost(5));

      expect(feedback()).toHaveLength(2);
      expect(feedback()[1]).toContain('4 more held from unregistered senders');
    });

    // 【補足】抑制するのは未登録送信者の通知だけ。他の理由の保留は個別に通知する。
    it('does not suppress notices for other causes', () => {
      setPermissionModeGetter(() => 'yolo');
      applyInboundPolicy(ghost(0));
      applyInboundPolicy(message('registered', { hints: { knownPeer: true } }));
      applyInboundPolicy(ghost(1));

      expect(feedback()).toHaveLength(2);
    });

    // 【補足】上限を超えたとき、登録済み送信者のエントリは残し、未登録（偽造の可能性あり）のエントリから追い出す。
    it('evicts forged entries before a registered one', () => {
      setPermissionModeGetter(() => 'yolo');
      applyInboundPolicy(message('registered', { hints: { knownPeer: true } }));
      for (let i = 0; i < 150; i++) applyInboundPolicy(ghost(i));

      const held = listHeldMessages();
      expect(held).toHaveLength(MAX_HELD_MESSAGES);
      expect(held[0]?.cause).toBe('no-mode-asserted');
      expect(summarizeHeldMessage(held[0]).preview).toBe('registered');
    });
  });

  describe('released priority', () => {
    // [AC19] `later` describes the arrival, not a decision the user has since
    // made, so an approved message is not deferred a second time.
    // [AC19] `later`（後回し）という優先度は到着時の状況を表すもので、その後ユーザーが下した判断ではない。
    // だから承認されたメッセージを二度目に後回しにはしない（優先度を 'next' に変えて配送する）。
    it('drops a later priority on approval', () => {
      setPermissionModeGetter(() => 'yolo');
      applyInboundPolicy({
        ...message('deferred'),
        command: {
          prompt: 'deferred',
          commandMode: 'prompt',
          priority: 'later',
        },
      });
      const [held] = listHeldMessages();
      resolveHeldMessage(held.id, 'approve');
      expect(enqueueMock.mock.calls[0]?.[0]?.priority).toBe('next');
    });

    // 【補足】再判定で自動的に解放された場合も同様に 'next' にする。
    it('drops a later priority on release', () => {
      setPermissionModeGetter(() => 'yolo');
      applyInboundPolicy({
        ...message('deferred'),
        command: {
          prompt: 'deferred',
          commandMode: 'prompt',
          priority: 'later',
        },
      });
      setPermissionModeGetter(() => 'default');
      reevaluateHeldMessages();
      expect(enqueueMock.mock.calls[0]?.[0]?.priority).toBe('next');
    });
  });

  // 【補足】添付ファイル付きメッセージの後片付け。拒否・期限切れ・終了時はコピー済みファイルを削除し、承認・解放時は残す。
  describe('attachments', () => {
    const withFiles = () => ({
      ...message('has files'),
      attachmentPaths: ['/uploads/a.txt', '/uploads/b.txt'],
      sessionId: 'session-1',
    });

    beforeEach(() => setPermissionModeGetter(() => 'yolo'));

    // [AC16] Files are written on arrival — deferring would re-read the
    // sender's paths and approve different bytes — so a message that is never
    // accepted has to clean up after itself.
    // [AC16] ファイルは到着時に書き込まれる。書き込みを後回しにすると送信側のパスを読み直すことになり、
    // （その間に中身が変わっていれば）承認したものとは別のバイト列を受け入れてしまう。だから受け入れられなかったメッセージは自分で後始末をしなければならない。
    it('discards attachments on denial', () => {
      applyInboundPolicy(withFiles());
      resolveHeldMessage(listHeldMessages()[0].id, 'deny');
      expect(discardMock).toHaveBeenCalledWith(
        ['/uploads/a.txt', '/uploads/b.txt'],
        'session-1',
      );
    });

    it('discards attachments on expiry', () => {
      applyInboundPolicy(withFiles());
      resolveHeldMessage(listHeldMessages()[0].id, 'expire');
      expect(discardMock).toHaveBeenCalledTimes(1);
    });

    it('discards attachments at shutdown', async () => {
      applyInboundPolicy(withFiles());
      await settleHeldMessagesOnShutdown();
      expect(discardMock).toHaveBeenCalledTimes(1);
    });

    it('keeps attachments on approval', () => {
      applyInboundPolicy(withFiles());
      resolveHeldMessage(listHeldMessages()[0].id, 'approve');
      expect(discardMock).not.toHaveBeenCalled();
    });

    it('keeps attachments when a policy change releases the message', () => {
      applyInboundPolicy(withFiles());
      setPermissionModeGetter(() => 'default');
      reevaluateHeldMessages();
      expect(discardMock).not.toHaveBeenCalled();
    });

    // [AC16] The count is disclosed, because approving "a message" that
    // silently brought files is not an informed decision.
    // [AC16] 添付の件数を開示する。黙ってファイルを持ち込んだ「メッセージ」を承認するのは、十分な情報に基づく判断とは言えないからだ。
    it('reports the attachment count to the review surface', () => {
      const requests: HeldApprovalRequest[] = [];
      setHeldMessageListener((request) => {
        requests.push(request);
        return true;
      });
      applyInboundPolicy(withFiles());
      expect(requests[0]?.summary.attachmentCount).toBe(2);
    });
  });
});
