/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: midTurnDedup.ts の removeInjectedFromQueue() のテスト。
// 「ターン途中（mid-turn）メッセージ」とは、AI がツール実行などで応答中のときにユーザーが追加送信した入力のこと。
// Web Shell はそれをローカルの送信待ちキューに表示しておき、daemon が実際に会話へ差し込んだ（inject）ことを
// SSE で通知してきたら、キューから該当エントリを取り除く。取り除き損ねると、ターン終了後に同じ内容が
// もう一度送信されてしまう（二重送信）。逆に取り除きすぎると、ユーザーの入力が消える。
// 照合は次の順で行われる:
// 1. daemon が返す messageId との厳密一致（画像付き行もここでだけ一致可）
// 2. id で一致しなかった場合のみ、テキスト一致によるフォールバック（テキストのみの行が対象）
// ファイル添付付きの行は mid-turn では送られないので決して一致させない。
import { describe, expect, it } from 'vitest';
import {
  removeInjectedFromQueue,
  type MidTurnInjectedBatch,
} from './midTurnDedup';

// テスト用のキュー要素の型。実際の MidTurnQueueItem と同じフィールドに、識別用の id を足したもの。
// midTurnState は 'submitting'（受付応答待ち）か 'queued'（受付済みで id あり）。
interface Item {
  id: number;
  text: string;
  images?: unknown[];
  files?: unknown[];
  midTurnState?: 'submitting' | 'queued';
  midTurnMessageId?: string;
}

// q(): 受付済み（'queued'）で midTurnMessageId 付きのキュー要素を作る。images を渡すと画像付き行になる。
let nextId = 1;
const q = (text: string, images?: unknown[]): Item => {
  const id = nextId++;
  return {
    id,
    text,
    midTurnState: 'queued',
    midTurnMessageId: `mid-${id}`,
    ...(images ? { images } : {}),
  };
};
// batch(): messageIds を持たない（古い daemon 相当の）注入通知バッチを作る。
const batch = (
  sessionId: string,
  ...messages: string[]
): MidTurnInjectedBatch => ({
  sessionId,
  messages,
});
// batchFrom(): 送信元クライアント id（originatorClientId）付きのバッチを作る。
const batchFrom = (
  sessionId: string,
  originatorClientId: string,
  ...messages: string[]
): MidTurnInjectedBatch => ({ sessionId, originatorClientId, messages });

// batchWithIds(): daemon が発行したメッセージ id 付きのバッチを作る（厳密 id 照合の検証用）。
const batchWithIds = (
  sessionId: string,
  messages: string[],
  messageIds: string[],
): MidTurnInjectedBatch => ({ sessionId, messages, messageIds });

describe('removeInjectedFromQueue', () => {
  // 単一バッチのテキストに一致するテキストのみのエントリが 1 件だけ削除されること。
  it('removes the matching text-only entry for a single batch', () => {
    const prompts = [q('keep'), q('also check tests'), q('keep2')];
    const next = removeInjectedFromQueue(
      prompts,
      [batch('s', 'also check tests')],
      's',
    );
    expect(next?.map((p) => p.text)).toEqual(['keep', 'keep2']);
  });

  // 蓄積された複数バッチすべてを照合対象にすること（最新バッチだけを見ていた #439 の不具合の回帰テスト）。
  it('reconciles ACROSS multiple accumulated batches (the #439 regression)', () => {
    // A multi-batch turn publishes one frame per batch; both must be removed.
    // 複数バッチのターンではバッチごとに 1 フレーム届くので、両方とも削除しなければならない。
    const prompts = [q('first'), q('second'), q('stay')];
    const next = removeInjectedFromQueue(
      prompts,
      [batch('s', 'first'), batch('s', 'second')],
      's',
    );
    expect(next?.map((p) => p.text)).toEqual(['stay']);
  });

  // 件数ベースで削除すること: 注入 1 回につきキューから 1 件だけ消す。同じテキストが 2 件あっても 1 回の注入なら 1 件のみ。
  it('is count-based: removes one queued entry per injected occurrence', () => {
    const prompts = [q('dup'), q('dup'), q('other')];
    // one injection -> one removal
    // 注入 1 回につき、削除は 1 件
    expect(
      removeInjectedFromQueue(prompts, [batch('s', 'dup')], 's')?.map(
        (p) => p.text,
      ),
    ).toEqual(['dup', 'other']);
    // two injections (across batches) -> both removed
    // バッチをまたいだ注入 2 回 → 両方削除
    expect(
      removeInjectedFromQueue(
        prompts,
        [batch('s', 'dup'), batch('s', 'dup')],
        's',
      )?.map((p) => p.text),
    ).toEqual(['other']);
  });

  // テキストのフォールバック照合では画像付き行に一致させないこと。
  it('never matches an image-bearing entry on the TEXT fallback', () => {
    const prompts = [q('with image', [{ data: 'x' }]), q('with image')];
    const next = removeInjectedFromQueue(
      prompts,
      [batch('s', 'with image')],
      's',
    );
    // The text-only one is removed; the image-bearing one stays — a text
    // comparison can't verify its attachments.
    // テキストのみの行が削除され、画像付きの行は残る。テキスト比較では添付内容まで確認できないため。
    expect(next).not.toBeNull();
    expect(next).toHaveLength(1);
    expect(next?.[0].images).toEqual([{ data: 'x' }]);
  });

  // id が厳密一致するなら画像付き行でも削除すること（id は daemon がその行を受け取った証拠になる）。
  it('removes an image-bearing entry on a strict id match', () => {
    const imageRow = q('with image', [{ data: 'x' }]);
    const prompts = [q('keep'), imageRow];
    const next = removeInjectedFromQueue(
      prompts,
      [batchWithIds('s', ['with image'], [imageRow.midTurnMessageId!])],
      's',
    );
    expect(next?.map((p) => p.text)).toEqual(['keep']);
  });

  it('removes an in-flight explicit insert on a strict id match', () => {
    // An explicitly inserted row carries no `midTurnState` until its admission
    // response lands, so the strict-id pass must reach it through
    // `isInserting` — otherwise the injection echo leaves it queued twice.
    // 明示的に挿入した行は、受付応答が届くまで `midTurnState` を持たない。そのため厳密 id の照合は
    // `isInserting` を見てその行に到達できなければならない。そうしないと注入のエコーが届いても
    // その行がキューに残り、二重に送られてしまう。
    const inserting = {
      ...q('explicit insert', [{ data: 'x' }]),
      midTurnState: undefined,
      isInserting: true,
    };
    const next = removeInjectedFromQueue(
      [inserting, q('keep')],
      [batchWithIds('s', ['explicit insert'], [inserting.midTurnMessageId!])],
      's',
    );
    expect(next?.map((p) => p.text)).toEqual(['keep']);
  });

  // ファイル添付付きの行は決して一致させないこと（ファイルは mid-turn では送られず、次のターンまでキューに残る）。
  it('never matches a file-bearing entry (files are not pushed mid-turn)', () => {
    const withFile = { ...q('with file'), files: [{ name: 'app.log' }] };
    const prompts = [withFile, q('with file')];
    const next = removeInjectedFromQueue(
      prompts,
      [batch('s', 'with file')],
      's',
    );
    // The text-only one is removed; the file-bearing one stays. （テキストのみの行が削除され、ファイル付きの行は残る）
    expect(next).not.toBeNull();
    expect(next).toHaveLength(1);
    expect(next?.[0]).toBe(withFile);
  });

  // midTurnState が undefined の行（通常の送信経路に戻った行）は、同じテキストでも削除しないこと。
  it('does not remove an ordinary queued prompt with the same text', () => {
    const ordinary = { ...q('same'), midTurnState: undefined };
    const inserted = q('same');
    const next = removeInjectedFromQueue(
      [ordinary, inserted],
      [batch('s', 'same')],
      's',
    );
    expect(next).toEqual([ordinary]);
  });

  // daemon が id を提供している場合は、テキストではなく id で照合すること（同じテキストの 2 件目だけ消える）。
  it('uses message ids instead of text when the daemon provides them', () => {
    const first = q('same');
    const second = q('same');
    const next = removeInjectedFromQueue(
      [first, second],
      [batchWithIds('s', ['same'], [second.midTurnMessageId!])],
      's',
    );
    expect(next).toEqual([first]);
  });

  // 受付応答で id が届く前の 'submitting' 行は、テキストで一致させてよいこと（注入通知が応答より先に届く競合への対策）。
  it('matches a submitting prompt before its admission response provides the id', () => {
    const submitting = {
      ...q('early injection'),
      midTurnState: 'submitting' as const,
      midTurnMessageId: undefined,
    };
    const next = removeInjectedFromQueue(
      [submitting],
      [batchWithIds('s', ['early injection'], ['mid-early'])],
      's',
    );
    expect(next).toEqual([]);
  });

  // 明示挿入（isInserting）の行も、受付応答前ならテキストで一致させること。
  it('matches an explicit insert before its admission response arrives', () => {
    const inserting = {
      text: 'early explicit insert',
      isInserting: true,
    };
    const next = removeInjectedFromQueue(
      [inserting],
      [batch('s', 'early explicit insert')],
      's',
    );
    expect(next).toEqual([]);
  });

  it('removes the id-matched row, not an earlier same-text row still submitting', () => {
    // Two same-text sends: the first is still awaiting its admission id, the
    // second was admitted and queued with an id. The injection frame names the
    // second's id, so it must be removed — an array-position text match on the
    // earlier row would silently drop it and leave the queued one to be resent
    // at idle (double delivery).
    // 同じテキストを 2 回送った場合: 1 件目はまだ受付 id 待ち、2 件目は受付済みで id 付き。注入フレームは
    // 2 件目の id を指しているので 2 件目を削除しなければならない。配列の位置だけで前の行をテキスト一致させると、
    // 前の行を黙って消し、キューに残った方がアイドル時に再送される（二重送信）。
    const submitting = {
      ...q('x'),
      midTurnState: 'submitting' as const,
      midTurnMessageId: undefined,
    };
    const queued = q('x');
    const next = removeInjectedFromQueue(
      [submitting, queued],
      [batchWithIds('s', ['x'], [queued.midTurnMessageId!])],
      's',
    );
    expect(next).toEqual([submitting]);
  });

  // 別セッション宛てのバッチは無視すること（何も削除されなければ null が返る）。
  it('skips batches for a different session', () => {
    const prompts = [q('x')];
    expect(
      removeInjectedFromQueue(prompts, [batch('other', 'x')], 's'),
    ).toBeNull();
  });

  // 何も一致しなければ新しい配列を作らず null を返すこと（呼び出し側が不要な state 更新を省略できるように）。
  it('returns null (no new array) when nothing matched', () => {
    const prompts = [q('a'), q('b')];
    expect(
      removeInjectedFromQueue(prompts, [batch('s', 'missing')], 's'),
    ).toBeNull();
    expect(removeInjectedFromQueue(prompts, [], 's')).toBeNull();
  });

  // 変更があった場合は新しい配列を返し、入力配列は変更しない（React の state は不変（immutable）に扱う必要があるため）。
  it('returns a new array, leaving the input untouched, when changed', () => {
    const prompts = [q('drop'), q('keep')];
    const next = removeInjectedFromQueue(prompts, [batch('s', 'drop')], 's');
    expect(next).not.toBe(prompts);
    expect(prompts).toHaveLength(2); // input not mutated （入力は変更されない）
    expect(next).toHaveLength(1);
  });

  // The daemon stamps each drained frame with the originator's client id and
  // broadcasts it to every client on the session. Only the originator should
  // dedupe its own queue; a peer with a coincidentally-equal entry must keep it.
  // daemon は取り出した各フレームに送信元クライアントの id を付け、セッション上のすべてのクライアントに配信する。
  // 自分のキューを重複除去すべきなのは送信元だけであり、たまたま同じ内容のエントリを持つ他のクライアントは
  // それを残さなければならない。
  describe('originator (clientId) filtering', () => {
    // 送信元が自分の client id と一致するバッチは重複除去する。
    it('dedupes a batch whose originator matches our client id', () => {
      const prompts = [q('mine'), q('keep')];
      const next = removeInjectedFromQueue(
        prompts,
        [batchFrom('s', 'me', 'mine')],
        's',
        'me',
      );
      expect(next?.map((p) => p.text)).toEqual(['keep']);
    });

    it('skips a batch originated by a DIFFERENT client (no spurious dedupe)', () => {
      // A peer pushed 'shared'; our identical queue entry was never injected on
      // our side, so it must survive to be sent as our own next turn.
      // 他のクライアントが 'shared' を送った。自分の同一内容のエントリはこちら側では注入されていないので、
      // 自分の次のターンとして送られるよう残らなければならない。
      const prompts = [q('shared')];
      expect(
        removeInjectedFromQueue(
          prompts,
          [batchFrom('s', 'peer', 'shared')],
          's',
          'me',
        ),
      ).toBeNull();
    });

    // id が厳密一致するなら、送信元とは別のクライアントがエコーを受けても削除すること。
    // ページを再読み込みしたクライアントは client id が変わるが、daemon 管理のセッション共通の行を引き継ぐため。
    // 最後の引数 true は strictMessageIds（id 厳密モード）。
    it('matches a stable id even when another client receives the echo', () => {
      const prompt = q('adopted');
      const next = removeInjectedFromQueue(
        [prompt],
        [
          {
            ...batchFrom('s', 'original-client', 'adopted'),
            messageIds: [prompt.midTurnMessageId!],
          },
        ],
        's',
        'new-client',
        true,
      );
      expect(next).toEqual([]);
    });

    // 送信元の付いていない（匿名の）バッチは、自分の client id にかかわらず重複除去する（古い daemon 互換）。
    it('dedupes an anonymous batch (no originator) regardless of our client id', () => {
      const prompts = [q('anon'), q('keep')];
      const next = removeInjectedFromQueue(
        prompts,
        [batch('s', 'anon')],
        's',
        'me',
      );
      expect(next?.map((p) => p.text)).toEqual(['keep']);
    });

    // 送信元が混在するバッチ群: 自分のものは削除し、他クライアントのものはスキップする。
    it('routes a mixed-originator set: ours dedupes, the peer’s is skipped', () => {
      const prompts = [q('mine'), q('theirs'), q('keep')];
      const next = removeInjectedFromQueue(
        prompts,
        [batchFrom('s', 'me', 'mine'), batchFrom('s', 'peer', 'theirs')],
        's',
        'me',
      );
      expect(next?.map((p) => p.text)).toEqual(['theirs', 'keep']);
    });

    it('skips our OWN-tagged batch when no client id is supplied (regression guard)', () => {
      // If the caller forgets to pass its client id, an originator-tagged batch
      // must NOT be force-deduped — but it also won't be reconciled, surfacing
      // the wiring gap rather than silently double-delivering. (The web-shell
      // always passes connection.clientId; this pins the helper's contract.)
      // 呼び出し側が client id を渡し忘れた場合、送信元付きのバッチを強制的に重複除去してはならない。
      // ただし照合もされないので、二重送信を黙って起こすのではなく配線ミスが表面化する。
      // （web-shell は常に connection.clientId を渡す。ここではヘルパーの契約を固定している）
      const prompts = [q('mine')];
      expect(
        removeInjectedFromQueue(prompts, [batchFrom('s', 'me', 'mine')], 's'),
      ).toBeNull();
    });
  });
});
