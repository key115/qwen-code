/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: managed-state.ts（マネージド WeCom アダプターの状態ファイル）の単体テスト。
// - validManagedWecomState(): 読み込んだ JSON が正しい状態かを判定する型ガード。各フィールドの不正を
//   1 つずつ与えて「必ず拒否する」こと、上限ちょうどは「受け入れる」ことを固定する
// - ManagedWecomStateStore: 状態ファイルの保存・読み込み・パーミッション・保存先ディレクトリの決め方・
//   アトミック書き込み（一時ファイル + rename）の失敗時の振る舞い
// 状態ファイルは「二重入力・二重送信を防ぐ」ための台帳なので、壊れた状態を黙って読み込んだり、
// 保存失敗で前の状態を壊したりすると、再起動時にメッセージ消失や二重送信につながる。
import {
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
  mkdirSync,
  readdirSync,
  chmodSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MANAGED_WECOM_PENDING_LIMIT,
  ManagedWecomStateStore,
  RECENT_LIMIT,
  validManagedWecomState,
} from './managed-state.js';
import type { ManagedWecomState } from './managed-state.js';
import {
  MANAGED_OUTBOUND_LIMIT,
  getGlobalQwenDir,
  getWorkspaceScopeDirName,
  type ManagedInboundEvent,
} from '@qwen-code/channel-base';

// Mirror the DingTalk state suite: pin the save/load round-trip, one rejection
// per validated field, ENOENT -> undefined and a corrupt/invalid file ->
// throw, so a loosened guard reds a case. The WeCom state has no webhook map
// (a reply rides the live WebSocket keyed by chatid, no bearer capability).
//
// 日本語
// DingTalk の状態テスト群と同じ構成にする: 保存→読み込みの往復、検証対象フィールドごとに 1 つの拒否ケース、
// ファイルが無い（ENOENT）なら undefined、壊れた/不正なファイルなら例外、を固定する。こうしておけば
// ガードを緩めたときにどれかのケースが赤くなる。WeCom の状態には Webhook の対応表が無い
// （返信は chatid をキーに常時接続の WebSocket で送るので、送信用の権限情報が無い）。

// 【補足】各テストで QWEN_HOME を一時ディレクトリに向け、実際のホームの ~/.qwen を汚さない。
// 作った一時ディレクトリは afterEach でまとめて削除する（splice(0) で配列を空にしつつ取り出す）。

const tempDirs: string[] = [];
function tempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'managed-wecom-state-'));
  tempDirs.push(dir);
  return dir;
}
beforeEach(() => {
  vi.stubEnv('QWEN_HOME', tempHome());
});
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

// 【補足】pending に保存される受信イベント（コントロールプレーンへ投入するもの）の正しい例。
// platformEventId を引数で変えられるので、eventId との不一致ケースも作れる。
function inbound(eventId: string): ManagedInboundEvent {
  return {
    accountGeneration: 1,
    platformEventId: eventId,
    semanticRevision: 1,
    scope: { kind: 'chat_thread', senderId: null, chatId: 'c', threadId: 'c' },
    senderId: 's',
    chatId: 'c',
    threadId: 'c',
    subject: null,
    text: 'hello',
    attachments: [],
    replyContext: { chatId: 'c', senderId: 's', botId: 'bot-1' },
  };
}

// 【補足】最小の正しい状態（空のリストだけ）。各テストはこれをスプレッド構文 `{ ...baseState(), x }`
// で複製し、1 フィールドだけ壊して検証する。
function baseState(): ManagedWecomState {
  return {
    version: 1,
    generation: 1,
    pending: [],
    outbound: [],
    recent: [],
  };
}

// 【補足】全種類のフィールドが入った正しい状態（受領済みと未受領の送信セグメントを含む）。
function populatedState(): ManagedWecomState {
  return {
    version: 1,
    generation: 3,
    instanceRefusals: 2,
    pending: [{ eventId: 'e1', event: inbound('e1'), inputId: 'i1' }],
    outbound: [
      {
        deliveryId: 'd1',
        ordinal: 0,
        messageId: 'm1',
        receipt: {
          outcome: 'accepted',
          ordinal: 0,
          providerMessageId: 'p1',
          acceptedAt: 1_700_000_000_000,
        },
      },
      { deliveryId: 'd2', ordinal: 1, messageId: 'm2' },
    ],
    recent: ['e0'],
  };
}

describe('validManagedWecomState', () => {
  it('accepts a minimal and a fully populated state', () => {
    expect(validManagedWecomState(baseState())).toBe(true);
    expect(validManagedWecomState(populatedState())).toBe(true);
  });

  // The adapter routinely writes ledgers at exactly these caps, so the
  // accepting side must be pinned too — flipping a `<=` to `<` would otherwise
  // leave the suite green while the adapter's own steady state fails to load.
  // アダプターは通常運転でちょうどこの上限いっぱいの台帳を書くので、受け入れ側も固定しておく必要がある —
  // さもないと `<=` を `<` に変えてもテストは緑のままで、アダプター自身の定常状態が読み込めなくなる。
  it('accepts each ledger at its exact cap (the adapter steady state)', () => {
    expect(
      validManagedWecomState({
        ...baseState(),
        outbound: Array.from({ length: MANAGED_OUTBOUND_LIMIT }, (_, i) => ({
          deliveryId: `d${i}`,
          ordinal: i,
          messageId: `m${i}`,
        })),
      }),
    ).toBe(true);
    expect(
      validManagedWecomState({
        ...baseState(),
        recent: Array.from({ length: RECENT_LIMIT }, (_, i) => `e${i}`),
      }),
    ).toBe(true);
    expect(
      validManagedWecomState({
        ...baseState(),
        pending: Array.from(
          { length: MANAGED_WECOM_PENDING_LIMIT },
          (_, i) => ({
            eventId: `e${i}`,
            event: inbound(`e${i}`),
          }),
        ),
      }),
    ).toBe(true);
  });

  // 【補足】ここからは「1 フィールドだけ壊した状態を拒否する」ケース群。
  it('rejects a non-object', () => {
    expect(validManagedWecomState(null)).toBe(false);
    expect(validManagedWecomState('state')).toBe(false);
  });

  // 【補足】version は 1 固定、generation は 1 以上の整数。
  it('rejects a bad version or generation', () => {
    expect(validManagedWecomState({ ...baseState(), version: 2 })).toBe(false);
    expect(validManagedWecomState({ ...baseState(), generation: 0 })).toBe(
      false,
    );
    expect(validManagedWecomState({ ...baseState(), generation: 1.5 })).toBe(
      false,
    );
  });

  // 【補足】instanceRefusals は省略可能（optional）だが、ある場合は 0 以上の整数でなければならない。
  it('rejects a bad instanceRefusals but allows it absent', () => {
    expect(validManagedWecomState(baseState())).toBe(true);
    expect(
      validManagedWecomState({ ...baseState(), instanceRefusals: 0 }),
    ).toBe(true);
    expect(
      validManagedWecomState({ ...baseState(), instanceRefusals: -1 }),
    ).toBe(false);
    expect(
      validManagedWecomState({ ...baseState(), instanceRefusals: 0.5 }),
    ).toBe(false);
  });

  it('rejects a pending entry with a bad eventId, event or inputId', () => {
    const withPending = (entry: unknown): ManagedWecomState => ({
      ...baseState(),
      pending: [entry as ManagedWecomState['pending'][number]],
    });
    expect(
      validManagedWecomState(
        withPending({ eventId: '', event: inbound('e1') }),
      ),
    ).toBe(false);
    // Isolate the eventId length guard: a matching empty platformEventId means
    // only the non-empty eventId clause can reject this.
    // eventId の長さチェックだけを切り出す: platformEventId も空にして一致させておけば、
    // これを拒否できるのは「eventId が空でない」条件だけになる。
    expect(
      validManagedWecomState(withPending({ eventId: '', event: inbound('') })),
    ).toBe(false);
    // The persisted event must be the exact admitted event, keyed by id.
    // 保存されたイベントは、ID をキーとした受け付け済みのイベントそのものでなければならない。
    expect(
      validManagedWecomState(
        withPending({ eventId: 'e1', event: inbound('other') }),
      ),
    ).toBe(false);
    expect(
      validManagedWecomState(
        withPending({ eventId: 'e1', event: inbound('e1'), inputId: 7 }),
      ),
    ).toBe(false);
    expect(validManagedWecomState(withPending(null))).toBe(false);
    // held is persisted and re-read; a non-boolean must fail closed (the stall
    // re-arm reads truthiness, the lift/sort require === true).
    // held は保存・再読み込みされる。真偽値以外は fail closed（拒否）でなければならない
    // （停滞時の再設定は truthy かどうかで読み、解除/並べ替えは === true を要求するため、
    // 'yes' や 'false' のような文字列があると箇所によって解釈が食い違う）。
    expect(
      validManagedWecomState(
        withPending({ eventId: 'e1', event: inbound('e1'), held: 'yes' }),
      ),
    ).toBe(false);
    expect(
      validManagedWecomState(
        withPending({ eventId: 'e1', event: inbound('e1'), held: 'false' }),
      ),
    ).toBe(false);
    expect(
      validManagedWecomState(
        withPending({ eventId: 'e1', event: inbound('e1'), held: true }),
      ),
    ).toBe(true);
    // The event body guards: a non-string text or a non-object event must not
    // load and re-drive verbatim into submitInbound.
    // イベント本体のガード: 文字列でない text やオブジェクトでない event を読み込んで、
    // そのまま submitInbound に再投入してはならない。
    expect(
      validManagedWecomState(
        withPending({
          eventId: 'e1',
          event: { ...inbound('e1'), text: 42 },
        }),
      ),
    ).toBe(false);
    expect(
      validManagedWecomState(withPending({ eventId: 'e1', event: 'e1' })),
    ).toBe(false);
  });

  it('rejects a pending event missing any field the re-drive reads', () => {
    // resubmitPending re-drives the persisted event verbatim; a partial state
    // that loads would drop the claim with a misleading line (allowlist) or
    // submit it without chat/scope (open). Each required field must fail closed.
    // resubmitPending は保存されたイベントをそのまま再投入する。欠けのある状態が読み込めてしまうと、
    // 誤解を招くログ行と共に claim を落とす（allowlist の場合）か、chat/scope 無しで投入してしまう
    // （open の場合）。必須フィールドはどれが欠けても fail closed でなければならない。
    const withEvent = (event: unknown): ManagedWecomState => ({
      ...baseState(),
      pending: [{ eventId: 'e1', event: event as ManagedInboundEvent }],
    });
    const drop = (key: keyof ManagedInboundEvent) => {
      const event = { ...inbound('e1') } as Record<string, unknown>;
      delete event[key];
      return withEvent(event);
    };
    for (const key of [
      'senderId',
      'chatId',
      'threadId',
      'accountGeneration',
      'semanticRevision',
      'scope',
      'attachments',
      'replyContext',
    ] as const) {
      expect(validManagedWecomState(drop(key))).toBe(false);
    }
    // Empty-string ids and out-of-range generations must not load either.
    // 空文字の ID や範囲外の世代番号も読み込んではならない。
    expect(
      validManagedWecomState(withEvent({ ...inbound('e1'), senderId: '' })),
    ).toBe(false);
    expect(
      validManagedWecomState(withEvent({ ...inbound('e1'), chatId: '' })),
    ).toBe(false);
    expect(
      validManagedWecomState(
        withEvent({ ...inbound('e1'), accountGeneration: 0 }),
      ),
    ).toBe(false);
    expect(
      validManagedWecomState(
        withEvent({ ...inbound('e1'), semanticRevision: 2 }),
      ),
    ).toBe(false);
    expect(
      validManagedWecomState(
        withEvent({ ...inbound('e1'), scope: { kind: 'other' } }),
      ),
    ).toBe(false);
    expect(
      validManagedWecomState(
        withEvent({ ...inbound('e1'), attachments: 'none' }),
      ),
    ).toBe(false);
    // The nested carriers are load-bearing: a presence-only scope/replyContext
    // check would load a hand-repaired state whose claim is refused (scope) or
    // whose reply settles rejected with no chatId (replyContext).
    // 入れ子の値も重要: scope/replyContext を「存在するか」だけで確認すると、手で修復された状態が
    // 読み込めてしまい、claim が拒否される（scope）か、chatId が無いため返信が rejected で終わる（replyContext）。
    expect(
      validManagedWecomState(
        withEvent({ ...inbound('e1'), scope: { kind: 'chat_thread' } }),
      ),
    ).toBe(false);
    expect(
      validManagedWecomState(
        withEvent({
          ...inbound('e1'),
          scope: {
            kind: 'chat_thread',
            senderId: null,
            chatId: '',
            threadId: 'c',
          },
        }),
      ),
    ).toBe(false);
    expect(
      validManagedWecomState(
        withEvent({
          ...inbound('e1'),
          scope: {
            kind: 'chat_thread',
            senderId: null,
            chatId: 'c',
            threadId: '',
          },
        }),
      ),
    ).toBe(false);
    // The base contract fixes scope.senderId to literally null.
    // 基盤の契約では scope.senderId は文字どおり null に固定されている。
    expect(
      validManagedWecomState(
        withEvent({
          ...inbound('e1'),
          scope: {
            kind: 'chat_thread',
            senderId: 's',
            chatId: 'c',
            threadId: 'c',
          },
        }),
      ),
    ).toBe(false);
    expect(
      validManagedWecomState(withEvent({ ...inbound('e1'), replyContext: {} })),
    ).toBe(false);
    expect(
      validManagedWecomState(
        withEvent({ ...inbound('e1'), replyContext: null }),
      ),
    ).toBe(false);
    expect(
      validManagedWecomState(
        withEvent({ ...inbound('e1'), replyContext: { chatId: '' } }),
      ),
    ).toBe(false);
    // send() gates the whole delivery on replyContext.senderId (senderAllowed);
    // a context missing it would load and settle the reply rejected silently.
    // send() は配信全体を replyContext.senderId（送信者の許可判定）で門番している。
    // これが欠けた context が読み込めると、返信が黙って rejected で終わってしまう。
    expect(
      validManagedWecomState(
        withEvent({
          ...inbound('e1'),
          replyContext: { chatId: 'c', botId: 'bot-1' },
        }),
      ),
    ).toBe(false);
    expect(
      validManagedWecomState(
        withEvent({
          ...inbound('e1'),
          replyContext: { chatId: 'c', senderId: '' },
        }),
      ),
    ).toBe(false);
    // Isolate the chatId guard with a valid senderId so the senderId clause
    // cannot mask it: missing chatId and empty chatId must each reject on the
    // chatId clause alone (otherwise deleting that clause stays green).
    // senderId は正しい値にして、senderId 条件が chatId 条件を覆い隠さないようにする:
    // chatId 欠落と空文字は、それぞれ chatId 条件だけで拒否されなければならない
    // （さもないと、その条件を削除してもテストは緑のままになる）。
    expect(
      validManagedWecomState(
        withEvent({
          ...inbound('e1'),
          replyContext: { senderId: 's', botId: 'bot-1' },
        }),
      ),
    ).toBe(false);
    expect(
      validManagedWecomState(
        withEvent({
          ...inbound('e1'),
          replyContext: { chatId: '', senderId: 's', botId: 'bot-1' },
        }),
      ),
    ).toBe(false);
    // subject is submitted on re-drive; a non-string/non-null must fail closed.
    // subject は再投入時に送られる。文字列でも null でもない値は fail closed。
    expect(
      validManagedWecomState(withEvent({ ...inbound('e1'), subject: 42 })),
    ).toBe(false);
    expect(
      validManagedWecomState(withEvent({ ...inbound('e1'), subject: 'x' })),
    ).toBe(true);
    // threadId empty string must reject on its own length guard.
    // threadId の空文字は、それ自身の長さチェックで拒否されなければならない。
    expect(
      validManagedWecomState(withEvent({ ...inbound('e1'), threadId: '' })),
    ).toBe(false);
    // accountGeneration non-integer must reject on the isSafeInteger half.
    // accountGeneration の非整数は、isSafeInteger の条件側で拒否されなければならない。
    expect(
      validManagedWecomState(
        withEvent({ ...inbound('e1'), accountGeneration: 1.5 }),
      ),
    ).toBe(false);
    // No over-rejection: the intact carriers the adapter actually writes load.
    // 拒否しすぎていないこと: アダプターが実際に書く完全な値は読み込める。
    expect(validManagedWecomState(withEvent(inbound('e1')))).toBe(true);
  });

  // 【補足】各リストが上限 + 1 件なら拒否する（上限ちょうどは上の 'exact cap' テストで受け入れを確認済み）。
  it('rejects pending beyond the admission limit', () => {
    const pending = Array.from(
      { length: MANAGED_WECOM_PENDING_LIMIT + 1 },
      (_, i) => ({ eventId: `e${i}`, event: inbound(`e${i}`) }),
    );
    expect(validManagedWecomState({ ...baseState(), pending })).toBe(false);
  });

  it('rejects an outbound entry with a bad deliveryId, ordinal, messageId or receipt', () => {
    const good = populatedState().outbound[1];
    const withOutbound = (entry: unknown): ManagedWecomState => ({
      ...baseState(),
      outbound: [entry as ManagedWecomState['outbound'][number]],
    });
    expect(
      validManagedWecomState(withOutbound({ ...good, deliveryId: '' })),
    ).toBe(false);
    expect(validManagedWecomState(withOutbound({ ...good, ordinal: -1 }))).toBe(
      false,
    );
    expect(
      validManagedWecomState(withOutbound({ ...good, ordinal: 1.5 })),
    ).toBe(false);
    expect(
      validManagedWecomState(withOutbound({ ...good, messageId: '' })),
    ).toBe(false);
    expect(
      validManagedWecomState(
        withOutbound({ ...good, receipt: { outcome: 'accepted' } }),
      ),
    ).toBe(false);
  });

  it('rejects outbound beyond the shared ledger cap', () => {
    const outbound = Array.from(
      { length: MANAGED_OUTBOUND_LIMIT + 1 },
      (_, i) => ({
        deliveryId: `d${i}`,
        ordinal: i,
        messageId: `m${i}`,
      }),
    );
    expect(validManagedWecomState({ ...baseState(), outbound })).toBe(false);
  });

  it('rejects a bad recent window', () => {
    expect(validManagedWecomState({ ...baseState(), recent: [7] })).toBe(false);
    expect(
      validManagedWecomState({
        ...baseState(),
        recent: Array.from({ length: RECENT_LIMIT + 1 }, (_, i) => `e${i}`),
      }),
    ).toBe(false);
  });
});

// 【補足】状態ファイルの入出力を担う ManagedWecomStateStore のテスト。
// コンストラクタ引数は（チャネル名, 作業ディレクトリ cwd, ボット ID）。
describe('ManagedWecomStateStore', () => {
  function store(): ManagedWecomStateStore {
    return new ManagedWecomStateStore('bot', tempHome(), 'bot-1');
  }

  it('round-trips a populated state through save and load', () => {
    const s = store();
    const state = populatedState();
    s.save(state);
    expect(s.load()).toEqual(state);
  });

  it('returns undefined when no state file exists (ENOENT)', () => {
    expect(store().load()).toBeUndefined();
  });

  // 【補足】読み込み失敗は 3 種類を区別する: ファイル無し（undefined = 初回起動）/ JSON として壊れている /
  // JSON だが状態として不正 / そもそも読めない（I/O エラー）。運用者が原因を判別できるよう、
  // メッセージにファイルパスを含め、元の例外を Error.cause に残す。
  it('throws on a corrupt (unparseable) file, naming the file and keeping the cause', () => {
    const s = store();
    mkdirSync(s.directory, { recursive: true });
    writeFileSync(s.file, '{not json');
    let caught: unknown;
    try {
      s.load();
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain(s.file);
    expect((caught as Error).message).toMatch(/is not valid JSON/);
    expect((caught as Error).cause).toBeInstanceOf(SyntaxError);
  });

  it('throws on a parseable but invalid state, naming the file', () => {
    const s = store();
    mkdirSync(s.directory, { recursive: true });
    writeFileSync(s.file, JSON.stringify({ ...baseState(), generation: 0 }));
    let caught: unknown;
    try {
      s.load();
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain(s.file);
    expect((caught as Error).message).toMatch(/is invalid/);
  });

  it('an I/O read failure is distinct from a corrupt state and keeps the cause', () => {
    const s = store();
    mkdirSync(s.directory, { recursive: true });
    // A directory sitting at the ledger path makes readFileSync fail with an
    // I/O error (EISDIR on POSIX), not a corrupt state. The diagnostic must name
    // the file and keep the cause so the operator can tell an unreadable ledger
    // from an invalid sibling under the same entry directory. The errno itself
    // is platform-specific, so only the cause's presence is pinned here.
    // 台帳のパスにディレクトリを置くと、readFileSync は（壊れた状態ではなく）I/O エラーで失敗する
    // （POSIX では EISDIR）。診断メッセージはファイル名を含み、原因（cause）を保持しなければならない。
    // そうすれば運用者は「読めない台帳」と「同じエントリディレクトリ内の別の不正なファイル」を区別できる。
    // errno 自体はプラットフォーム依存なので、ここでは cause が存在することだけを固定する。
    mkdirSync(s.file);
    let caught: unknown;
    try {
      s.load();
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain(s.file);
    expect((caught as Error).message).toMatch(/could not be read/);
    expect((caught as Error).cause).toBeInstanceOf(Error);
  });

  // 【補足】状態ファイルには受信メッセージ本文などが含まれるため、所有者だけが読み書きできる権限にする。
  it('keeps the state file 0600 inside a 0700 directory', () => {
    const s = store();
    s.save(populatedState());
    // Mask to the permission bits: the save path sets them explicitly,
    // independent of the process umask.
    // パーミッションのビットだけを取り出して比較する: 保存処理はプロセスの umask に関係なく
    // 明示的にこの値を設定する。
    expect(statSync(s.file).mode & 0o777).toBe(0o600);
    expect(statSync(s.directory).mode & 0o777).toBe(0o700);
  });

  // 【補足】保存先ディレクトリ名は「wecom-」+ 16 桁の 16 進ハッシュで、チャネル名とボット ID から決まる。
  // 別のボットや別名のエントリが同じ台帳を共有しない（他人の claim を再実行しない）ことを確認する。
  it('scopes the directory by name and bot id', () => {
    const cwd = tempHome();
    const a = new ManagedWecomStateStore('bot', cwd, 'bot-1');
    const b = new ManagedWecomStateStore('bot', cwd, 'bot-2');
    expect(a.directory).not.toBe(b.directory);
    expect(a.directory).toMatch(/wecom-[0-9a-f]{16}$/);
    // The name is part of the key: a renamed entry is a different directory.
    // 名前もキーの一部: 名前を変えたエントリは別のディレクトリになる。
    const renamed = new ManagedWecomStateStore('other', cwd, 'bot-1');
    expect(renamed.directory).not.toBe(a.directory);
  });

  it('keys the directory deterministically on the canonical workspace scope', () => {
    const cwd = tempHome();
    const a = new ManagedWecomStateStore('bot', cwd, 'bot-1');
    // Determinism: a fresh store with the same inputs must resolve the SAME
    // directory, or a restart silently loses every un-receipted claim.
    // 決定性: 同じ入力で新しく作ったストアは「同じ」ディレクトリを指さなければならない。
    // そうでないと、再起動で未受領の claim がすべて黙って失われる。
    const again = new ManagedWecomStateStore('bot', cwd, 'bot-1');
    expect(again.directory).toBe(a.directory);
    // The workspace-scope term is load-bearing: two cwds must not collapse
    // onto one directory (which would re-drive A's claims into B).
    // ワークスペーススコープの項も重要: 2 つの cwd が 1 つのディレクトリに潰れてはならない
    // （潰れると A の claim を B に再投入してしまう）。
    const otherCwd = tempHome();
    const elsewhere = new ManagedWecomStateStore('bot', otherCwd, 'bot-1');
    expect(elsewhere.directory).not.toBe(a.directory);
    // The full path prefix, not just the leaf regex. basename (not split('/'))
    // so the leaf derivation is correct on the Windows lane too.
    // 末尾の正規表現だけでなく、パスの接頭辞全体を確認する。split('/') ではなく basename を使うのは、
    // Windows の CI でも末尾要素を正しく取り出すため。
    expect(a.directory).toBe(
      join(
        getGlobalQwenDir(),
        'channels',
        getWorkspaceScopeDirName(cwd),
        basename(a.directory),
      ),
    );
  });

  it('an early open failure leaves the prior state loadable', () => {
    const s = store();
    s.save(populatedState());
    const before = s.load();
    // Remove the directory's write bit so the temp-file open fails before any
    // write. An in-place write would instead truncate the prior state; the
    // atomic temp+rename must leave it intact.
    // ディレクトリの書き込みビットを外し、書き込み前の一時ファイルの open を失敗させる。
    // その場で上書きする方式なら前の状態が切り詰められてしまうが、アトミックな「一時ファイル + rename」
    // 方式なら前の状態は無傷で残るはず。
    // 【補足】chmod は finally で必ず元に戻す（戻さないと afterEach の削除が失敗する）。
    chmodSync(s.directory, 0o500);
    try {
      let caught: unknown;
      try {
        s.save({ ...baseState(), generation: 9 });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).toMatch(/could not be saved/);
      // The underlying fs error survives as the cause (sibling-store parity),
      // so the adapter's loss diagnostic can name the real fault, not only the
      // fixed sentence.
      // 元の fs エラーは cause として残る（兄弟ストアと同じ挙動）。これによりアダプターの消失診断は
      // 固定文言だけでなく、本当の原因を示せる。
      expect((caught as Error).cause).toBeInstanceOf(Error);
    } finally {
      chmodSync(s.directory, 0o700);
    }
    expect(s.load()).toEqual(before);
  });

  it('save cleans up the temp file when the rename fails after the write', () => {
    const s = store();
    s.save(populatedState());
    // Replace the state file with a directory: the temp open/write/fsync all
    // succeed, then renameSync(temp, file) fails EISDIR — a failure AFTER the
    // temp file exists. This is the case the cleanup is named for: without the
    // finally rmSync, each attempt leaks one <uuid>.tmp with nothing to sweep it.
    // 状態ファイルをディレクトリに置き換える: 一時ファイルの open/write/fsync はすべて成功し、
    // その後 renameSync(temp, file) が EISDIR で失敗する — 一時ファイルが存在した「後」の失敗である。
    // これがクリーンアップの対象となるケースで、finally の rmSync が無いと、試行のたびに
    // <uuid>.tmp が 1 つずつ漏れ、誰も掃除しない。
    rmSync(s.file);
    mkdirSync(s.file);
    expect(() => s.save({ ...baseState(), generation: 9 })).toThrow(
      /could not be saved/,
    );
    expect(readdirSync(s.directory).filter((f) => f.endsWith('.tmp'))).toEqual(
      [],
    );
  });
});
