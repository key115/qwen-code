/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./managed-state.ts の永続状態（台帳 = ledger）まわりのテスト。
// - validManagedDingtalkState: JSON から読んだ値が正しい ManagedDingtalkState か判定する型ガード。
//   各フィールドごとに「1 つだけ壊した状態」を渡して false になることを確認する。
// - ManagedDingtalkStateStore: 状態ファイルの保存・読み込み・権限（0600/0700）・保存先ディレクトリの
//   キー計算・旧形式（legacy）台帳の検出とアーカイブを、実際の一時ディレクトリ上で検証する。
// この台帳は ./managed-dingtalk-adapter.ts が起動時に読み込み、未処理の受信や未報告の送信を
// 再開するのに使う。検証が緩むと壊れた状態で再開して誤送信・取りこぼしが起きるため、厳密に固定している。
import {
  chmodSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
  mkdirSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MANAGED_CARD_PROGRESS_LIMIT,
  MANAGED_DINGTALK_PENDING_LIMIT,
  ManagedDingtalkStateStore,
  RECENT_LIMIT,
  WEBHOOK_LIMIT,
  validManagedDingtalkState,
} from './managed-state.js';
import type { ManagedDingtalkState } from './managed-state.js';
import {
  getGlobalQwenDir,
  getWorkspaceScopeDirName,
  MANAGED_OUTBOUND_LIMIT,
  type ManagedInboundEvent,
} from '@qwen-code/channel-base';

// #17173 R1-33: the state store had no dedicated suite. Pin the save/load
// round-trip, one rejection per validated field, ENOENT -> undefined and a
// corrupt/invalid file -> throw, so a loosened guard reds a case.
//
// 日本語
// #17173 R1-33: 状態ストアには専用のテストスイートが無かった。保存→読み込みの往復（round-trip）、
// 検証対象フィールドごとに 1 つずつの拒否ケース、ENOENT（ファイル無し）→ undefined、
// 壊れた/不正なファイル → 例外、を固定する。こうすれば検査が緩められたときにどれかのケースが赤くなる。

// 【補足】テストごとに専用の一時ディレクトリを作り、QWEN_HOME（~/.qwen の代わり）をそこへ向ける。
// 実際のホームディレクトリを汚さず、afterEach でまとめて削除する。
const tempDirs: string[] = [];
function tempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'managed-dingtalk-state-'));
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

// 【補足】テスト用の受信イベント（ManagedInboundEvent）を作るヘルパー。platformEventId だけを変えられる。
// replyContext.sessionWebhook は DingTalk が返信先として渡す一時 URL を模している。
function inbound(eventId: string): ManagedInboundEvent {
  return {
    accountGeneration: 1,
    platformEventId: eventId,
    semanticRevision: 1,
    scope: { kind: 'chat_thread', senderId: null, chatId: 'c', threadId: 't' },
    senderId: 's',
    chatId: 'c',
    threadId: 't',
    subject: null,
    text: 'hello',
    attachments: [],
    replyContext: { sessionWebhook: 'https://example.invalid' },
  };
}

// 【補足】最小構成の正しい状態（各台帳が空）。
function baseState(): ManagedDingtalkState {
  return {
    version: 1,
    generation: 1,
    pending: [],
    outbound: [],
    recent: [],
    webhooks: {},
  };
}

// 【補足】全フィールドに値が入った正しい状態。outbound の 1 件目は受領通知（receipt）付き、2 件目は未受領。
function populatedState(): ManagedDingtalkState {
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
    webhooks: { c: 'https://example.invalid/hook' },
  };
}

// 【補足】validManagedDingtalkState の正常系・異常系。永続ファイルは外部から壊される可能性があるため、
// 型（TypeScript の型は実行時には消える）ではなく実行時チェックで形を保証する必要がある。
describe('validManagedDingtalkState', () => {
  it('accepts a minimal and a fully populated state', () => {
    expect(validManagedDingtalkState(baseState())).toBe(true);
    expect(validManagedDingtalkState(populatedState())).toBe(true);
  });

  // R1-1: the adapter routinely writes ledgers at exactly these caps, so the
  // accepting side must be pinned too — flipping a `<=` to `<` would otherwise
  // leave the suite green while the adapter's own steady state fails to load.
  // 日本語
  // R1-1: アダプターは普段からちょうど上限件数の台帳を書き込むので、受け入れ側（上限ちょうどは OK）も
  // 固定しておく必要がある。`<=` を `<` に変えてしまっても、そうしなければテストは緑のまま、
  // アダプター自身の定常状態が読み込めなくなる。
  it('accepts each ledger at its exact cap (the adapter steady state)', () => {
    expect(
      validManagedDingtalkState({
        ...baseState(),
        outbound: Array.from({ length: MANAGED_OUTBOUND_LIMIT }, (_, i) => ({
          deliveryId: `d${i}`,
          ordinal: i,
          messageId: `m${i}`,
        })),
      }),
    ).toBe(true);
    expect(
      validManagedDingtalkState({
        ...baseState(),
        recent: Array.from({ length: RECENT_LIMIT }, (_, i) => `e${i}`),
      }),
    ).toBe(true);
    expect(
      validManagedDingtalkState({
        ...baseState(),
        webhooks: Object.fromEntries(
          Array.from({ length: WEBHOOK_LIMIT }, (_, i) => [
            `conv-${i}`,
            `https://example.invalid/hook-${i}`,
          ]),
        ),
      }),
    ).toBe(true);
  });

  // 【補足】以下、フィールドごとに 1 か所だけ不正にした状態を渡し、false になることを確認する。
  // スプレッド構文 `{ ...baseState(), version: 2 }` は「元のオブジェクトをコピーして一部だけ上書き」の意味。
  it('rejects a non-object', () => {
    expect(validManagedDingtalkState(null)).toBe(false);
    expect(validManagedDingtalkState('state')).toBe(false);
  });

  it('rejects a bad version or generation', () => {
    expect(validManagedDingtalkState({ ...baseState(), version: 2 })).toBe(
      false,
    );
    expect(validManagedDingtalkState({ ...baseState(), generation: 0 })).toBe(
      false,
    );
    expect(validManagedDingtalkState({ ...baseState(), generation: 1.5 })).toBe(
      false,
    );
  });

  // 【補足】instanceRefusals は省略可能（optional）だが、ある場合は 0 以上の整数でなければならない。
  it('rejects a bad instanceRefusals but allows it absent', () => {
    expect(validManagedDingtalkState(baseState())).toBe(true);
    expect(
      validManagedDingtalkState({ ...baseState(), instanceRefusals: -1 }),
    ).toBe(false);
    expect(
      validManagedDingtalkState({ ...baseState(), instanceRefusals: 0.5 }),
    ).toBe(false);
  });

  it('rejects a pending entry with a bad eventId, event or inputId', () => {
    const withPending = (entry: unknown): ManagedDingtalkState => ({
      ...baseState(),
      pending: [entry as ManagedDingtalkState['pending'][number]],
    });
    expect(
      validManagedDingtalkState(
        withPending({ eventId: '', event: inbound('e1') }),
      ),
    ).toBe(false);
    // The persisted event must be the exact admitted event, keyed by id.
    // （訳）保存される event は、受け付けたイベントそのもので、ID（eventId）と一致していなければならない。
    expect(
      validManagedDingtalkState(
        withPending({ eventId: 'e1', event: inbound('other') }),
      ),
    ).toBe(false);
    expect(
      validManagedDingtalkState(
        withPending({ eventId: 'e1', event: inbound('e1'), inputId: 7 }),
      ),
    ).toBe(false);
    expect(validManagedDingtalkState(withPending(null))).toBe(false);
  });

  // 【補足】pending（投入待ち）の件数上限を超えた状態は不正。上限は受信の受け付け時に守られるため、
  // 超えていればファイルが改ざん・破損している。
  it('rejects pending beyond the admission limit', () => {
    const pending = Array.from(
      { length: MANAGED_DINGTALK_PENDING_LIMIT + 1 },
      (_, i) => ({ eventId: `e${i}`, event: inbound(`e${i}`) }),
    );
    expect(validManagedDingtalkState({ ...baseState(), pending })).toBe(false);
  });

  // 【補足】outbound の各要素（送信済みセグメント）の ID・順序番号・メッセージ ID・受領通知の形を検査する。
  it('rejects an outbound entry with a bad deliveryId, ordinal, messageId or receipt', () => {
    const good = populatedState().outbound[1];
    const withOutbound = (entry: unknown): ManagedDingtalkState => ({
      ...baseState(),
      outbound: [entry as ManagedDingtalkState['outbound'][number]],
    });
    expect(
      validManagedDingtalkState(withOutbound({ ...good, deliveryId: '' })),
    ).toBe(false);
    expect(
      validManagedDingtalkState(withOutbound({ ...good, ordinal: -1 })),
    ).toBe(false);
    expect(
      validManagedDingtalkState(withOutbound({ ...good, messageId: '' })),
    ).toBe(false);
    expect(
      validManagedDingtalkState(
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
    expect(validManagedDingtalkState({ ...baseState(), outbound })).toBe(false);
  });

  // 【補足】recent は重複排除用に最近処理したイベント ID を保持する窓（window）。文字列以外や上限超過は不正。
  it('rejects a bad recent window', () => {
    expect(validManagedDingtalkState({ ...baseState(), recent: [7] })).toBe(
      false,
    );
    expect(
      validManagedDingtalkState({
        ...baseState(),
        recent: Array.from({ length: RECENT_LIMIT + 1 }, (_, i) => `e${i}`),
      }),
    ).toBe(false);
  });

  // 【補足】webhooks は「会話 ID → 返信用 Webhook URL」の辞書。空のキー・空の値・配列・上限超過は不正。
  it('rejects a bad webhook map', () => {
    expect(
      validManagedDingtalkState({ ...baseState(), webhooks: { '': 'x' } }),
    ).toBe(false);
    expect(
      validManagedDingtalkState({ ...baseState(), webhooks: { c: '' } }),
    ).toBe(false);
    expect(
      validManagedDingtalkState({
        ...baseState(),
        webhooks: [] as unknown as Record<string, string>,
      }),
    ).toBe(false);
    expect(
      validManagedDingtalkState({
        ...baseState(),
        webhooks: Object.fromEntries(
          Array.from({ length: WEBHOOK_LIMIT + 1 }, (_, i) => [
            `conv-${i}`,
            `https://example.invalid/hook-${i}`,
          ]),
        ),
      }),
    ).toBe(false);
  });

  // 【補足】cards（カード進捗）は後から追加されたフィールドなので、無い状態（旧バージョンの保存ファイル）も
  // 受け入れる必要がある（後方互換性）。
  it('accepts a state without cards (backward compatibility) and a valid card map', () => {
    expect(validManagedDingtalkState(baseState())).toBe(true);
    expect(
      validManagedDingtalkState({
        ...baseState(),
        cards: {
          'd-1': { outTrackId: 'qwen-managed-x', body: 'hello', mode: 'card' },
          'd-2': { outTrackId: 'qwen-managed-y', body: '', mode: 'text' },
        },
      }),
    ).toBe(true);
  });

  // 【補足】cards の各エントリ（outTrackId: カード ID、body: 表示中の本文、mode: 'card' | 'text'）の検査。
  // `'stream' as 'card'` は型チェックを黙らせて不正値を渡すためのキャスト。
  it('rejects a bad card map', () => {
    const entry = { outTrackId: 'qwen-managed-x', body: 'b', mode: 'card' };
    expect(
      validManagedDingtalkState({
        ...baseState(),
        cards: [] as unknown as Record<string, typeof entry>,
      }),
    ).toBe(false);
    expect(
      validManagedDingtalkState({ ...baseState(), cards: { '': entry } }),
    ).toBe(false);
    expect(
      validManagedDingtalkState({
        ...baseState(),
        cards: { 'd-1': { ...entry, outTrackId: '' } },
      }),
    ).toBe(false);
    expect(
      validManagedDingtalkState({
        ...baseState(),
        cards: { 'd-1': { ...entry, body: 5 as unknown as string } },
      }),
    ).toBe(false);
    expect(
      validManagedDingtalkState({
        ...baseState(),
        cards: { 'd-1': { ...entry, mode: 'stream' as 'card' } },
      }),
    ).toBe(false);
    expect(
      validManagedDingtalkState({
        ...baseState(),
        cards: { 'd-1': null as unknown as typeof entry },
      }),
    ).toBe(false);
    expect(
      validManagedDingtalkState({
        ...baseState(),
        cards: Object.fromEntries(
          Array.from({ length: MANAGED_CARD_PROGRESS_LIMIT + 1 }, (_, i) => [
            `d-${i}`,
            entry,
          ]),
        ),
      }),
    ).toBe(false);
  });
});

// 【補足】ManagedDingtalkStateStore を実ファイルシステム上で検証する。コンストラクタ引数は
// (チャネル名, ワークスペースの cwd, DingTalk の clientId, 省略可能な登録 ID)。
describe('ManagedDingtalkStateStore', () => {
  function store(): ManagedDingtalkStateStore {
    return new ManagedDingtalkStateStore('robot', tempHome(), 'client-1');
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

  // 【補足】JSON として読めないファイルは例外。メッセージにファイルパスを含め、元の SyntaxError を
  // cause（例外の原因チェーン。Java の getCause() に相当）に残すことで、利用者が原因を特定できる。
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

  // 【補足】JSON としては読めるが検証に失敗する内容（generation: 0）も例外にする。黙って無視すると
  // 未処理データを失ったまま起動してしまう。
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
    // A directory at the ledger path makes readFileSync fail with an I/O error
    // (EISDIR on POSIX), not a corrupt state; the diagnostic names the file and
    // keeps the cause so an unreadable ledger is distinguishable from an invalid
    // sibling under the same entry directory. The errno is platform-specific.
    // 日本語
    // 台帳のパスにディレクトリを置くと、readFileSync は（破損した状態ではなく）I/O エラーで失敗する
    // （POSIX では EISDIR）。診断メッセージはファイル名を示し cause も保持するので、「読めない台帳」と
    // 同じエントリディレクトリ配下の「不正な台帳」を区別できる。errno の値はプラットフォーム依存。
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

  // 【補足】アップグレード前の旧形式台帳（managed-state.json。登録 ID でキー付けされていない単一ファイル）が
  // 残っている場合、その件数を報告するが中身は採用しない（別の登録 ID の pending を再生してしまうのを防ぐ）。
  it('reports a stranded legacy ledger on upgrade, without adopting it', () => {
    const s = store();
    mkdirSync(s.directory, { recursive: true });
    // Seed the pre-upgrade single ledger with ASYMMETRIC counts (2 pending,
    // 3 outbound) so swapping the two count assignments — or the two
    // interpolations in the adapter's notice — reds this suite (R2-2).
    // 日本語
    // アップグレード前の単一台帳に「非対称な件数」（pending 2 件、outbound 3 件）を仕込む。こうすると、
    // 2 つの件数の代入を取り違えたり、アダプターの通知文での 2 つの埋め込み順を取り違えたりした場合に
    // このテストが赤くなる（R2-2）。
    const legacy = {
      ...baseState(),
      pending: [
        { eventId: 'dingtalk:m1', event: inbound('m1') },
        { eventId: 'dingtalk:m2', event: inbound('m2') },
      ],
      outbound: [
        { deliveryId: 'd-1', ordinal: 0, messageId: 'm-1' },
        { deliveryId: 'd-2', ordinal: 1, messageId: 'm-2' },
        { deliveryId: 'd-3', ordinal: 2, messageId: 'm-3' },
      ],
    };
    writeFileSync(
      join(s.directory, 'managed-state.json'),
      JSON.stringify(legacy),
    );
    const stranded = s.strandedLegacyLedger();
    expect(stranded).toBeDefined();
    expect(stranded!.path).toBe(join(s.directory, 'managed-state.json'));
    expect(stranded!.pending).toBe(2);
    expect(stranded!.outbound).toBe(3);
    expect(stranded!.readable).toBe(true);
    // The legacy ledger is reported, not adopted: load() still returns undefined
    // (the identity-keyed file is absent), so no pending replays across identities.
    // 日本語
    // 旧台帳は報告されるだけで採用はされない: load() は依然 undefined を返す（ID でキー付けされた
    // ファイルが無いため）。よって異なる ID 間で pending が再生されることはない。
    expect(s.load()).toBeUndefined();
    // Once archived (reported), the legacy file is no longer detected, so a
    // static legacy is not re-announced on every later start (R2-6).
    // 日本語
    // 一度アーカイブ（＝報告済み）にすると旧ファイルはもう検出されないので、変化しない旧台帳が
    // 以後の起動のたびに繰り返し通知されることはない（R2-6）。
    const archived = s.archiveStrandedLegacy();
    expect(archived).toBeDefined();
    expect(s.strandedLegacyLedger()).toBeUndefined();
  });

  it('no stranded legacy ledger when none exists', () => {
    const s = store();
    expect(s.strandedLegacyLedger()).toBeUndefined();
  });

  // 【補足】一度アップグレード済み（キー付き台帳あり）の環境で旧バージョンへ戻して動かし、再び新バージョンに
  // 戻した場合でも、旧形式台帳に残った受信を検出して報告することを確認する。
  it('still reports a legacy ledger staged after a rollback (keyed ledger exists)', () => {
    const s = store();
    mkdirSync(s.directory, { recursive: true });
    // A keyed ledger already exists (the entry upgraded once)...
    // （訳）キー付きの台帳が既に存在する（このエントリは一度アップグレード済み）……
    s.save(baseState());
    // ...then a rollback to the pre-upgrade build stages fresh legacy claims.
    // （訳）……その後、アップグレード前のビルドへロールバックすると、新しい旧形式の受信が書き込まれる。
    writeFileSync(
      join(s.directory, 'managed-state.json'),
      JSON.stringify({
        ...baseState(),
        pending: [{ eventId: 'dingtalk:rb', event: inbound('rb') }],
        outbound: [],
      }),
    );
    // Detection must not be gated on the keyed ledger being absent (R2-6):
    // these acked, unadmitted claims would otherwise vanish with no trace.
    // 日本語
    // 検出は「キー付き台帳が無いこと」を条件にしてはならない（R2-6）。そうしないと、
    // ACK 済みで未投入のこれらの受信が跡形もなく消えてしまう。
    const stranded = s.strandedLegacyLedger();
    expect(stranded).toBeDefined();
    expect(stranded!.pending).toBe(1);
    expect(stranded!.outbound).toBe(0);
    // Still not adopted: the keyed ledger is untouched by detection.
    // （訳）依然として採用はされない: 検出処理はキー付き台帳に手を触れない。
    expect(s.load()).toEqual(baseState());
  });

  // 【補足】旧台帳が壊れている 3 パターン（JSON でない / null / 配列）でも例外を出さず件数 0 で報告する。
  // readable は「読めて JSON として解釈できたか」。'{not json' だけが false になる。
  it.each([
    ['{not json', false],
    ['null', true],
    ['[]', true],
  ])(
    'a corrupt legacy ledger (%s) reports zero counts instead of throwing',
    (raw, readable) => {
      const s = store();
      mkdirSync(s.directory, { recursive: true });
      writeFileSync(join(s.directory, 'managed-state.json'), raw);
      // The catch keeps a damaged legacy from turning the upgrade into a hard
      // startup failure (R2-4): report zero counts, never throw. A read/parse
      // failure is flagged unreadable so the caller cannot render it as a
      // quiescent "nothing was lost" (R3-1); a value that parses but carries no
      // claims stays readable.
      // 日本語
      // catch によって、壊れた旧台帳がアップグレード時の起動失敗（hard failure）を引き起こさないようにする
      // （R2-4）: 件数 0 で報告し、決して例外にしない。読み込み/パースの失敗は unreadable として印を付けるので、
      // 呼び出し元がそれを「何も失われていない」静かな状態として表示することはできない（R3-1）。
      // パースできたが受信データを持たない値は readable のまま。
      const stranded = s.strandedLegacyLedger();
      expect(stranded).toBeDefined();
      expect(stranded!.pending).toBe(0);
      expect(stranded!.outbound).toBe(0);
      expect(stranded!.readable).toBe(readable);
    },
  );

  it('an unreadable legacy ledger (directory at the path) is flagged, not empty', () => {
    const s = store();
    mkdirSync(s.directory, { recursive: true });
    // EISDIR: the legacy path is a directory, so the read fails. The record
    // must be flagged unreadable, not reported as a quiescent empty ledger.
    // 日本語
    // EISDIR: 旧台帳のパスがディレクトリなので読み込みに失敗する。この記録は「静かな空の台帳」ではなく
    // unreadable として印を付けなければならない。
    mkdirSync(join(s.directory, 'managed-state.json'));
    const stranded = s.strandedLegacyLedger();
    expect(stranded).toBeDefined();
    expect(stranded!.readable).toBe(false);
  });

  it('keeps the state file 0600 inside a 0700 directory (R4)', () => {
    const s = store();
    s.save(populatedState());
    // The state carries live sessionWebhook bearer capabilities; the mode is
    // load-bearing, not cosmetic. Mask to the permission bits: the save path
    // sets them explicitly, independent of the process umask.
    // 日本語
    // 状態には有効な sessionWebhook（それを知っていれば誰でも送信できる bearer 的な権限）が入っているので、
    // このファイルモードは見た目の問題ではなく重要な意味を持つ。権限ビットだけにマスクして比較する:
    // 保存処理はプロセスの umask に関係なく明示的にモードを設定している。
    // 【補足】0o600 = 所有者のみ読み書き可、0o700 = 所有者のみ読み書き実行可（ディレクトリ）。
    expect(statSync(s.file).mode & 0o777).toBe(0o600);
    expect(statSync(s.directory).mode & 0o777).toBe(0o700);
  });

  it('preserves the fs error on cause when the save fails (R1-3)', () => {
    const s = store();
    s.save(populatedState());
    // A read-only directory makes the temp-file open fail with EACCES; the
    // wrapper must carry it on cause so the adapter logs can distinguish
    // ENOSPC / EACCES / read-only mount.
    // 日本語
    // 読み取り専用ディレクトリでは一時ファイルの作成が EACCES で失敗する。ラッパーはそれを cause に
    // 載せなければならない。そうすればアダプターのログで ENOSPC（容量不足）/ EACCES（権限）/
    // 読み取り専用マウントを区別できる。
    // 【補足】finally で権限を戻さないと、afterEach の一時ディレクトリ削除が失敗する。
    chmodSync(s.directory, 0o500);
    try {
      let thrown: unknown;
      try {
        s.save(populatedState());
      } catch (error) {
        thrown = error;
      }
      expect((thrown as Error).message).toMatch(/could not be saved/);
      expect((thrown as Error).cause).toMatchObject({ code: 'EACCES' });
    } finally {
      chmodSync(s.directory, 0o700);
    }
  });

  // 【補足】状態ディレクトリ（＝接続ロックの単位）のキーが「チャネル名 + clientId + ワークスペース」から
  // 決定的（deterministic）に計算されることを確認する。キーがぶれると再起動後に前回の台帳が見つからなくなる。
  it('keys the lock directory by name and clientId per workspace scope', () => {
    const cwd = tempHome();
    const a = new ManagedDingtalkStateStore('robot', cwd, 'client-1');
    // Determinism: a fresh store with the same inputs resolves the SAME
    // directory, or a restart silently loses every un-receipted claim.
    // 日本語
    // 決定性: 同じ入力で新しく作ったストアは同じディレクトリに解決されなければならない。
    // そうでないと再起動のたびに、受領未報告の受信がすべて黙って失われる。
    expect(
      new ManagedDingtalkStateStore('robot', cwd, 'client-1').directory,
    ).toBe(a.directory);
    // The name and clientId are part of the key: a renamed entry or a different
    // robot app is a different directory (and a different connection lock).
    // 日本語
    // 名前と clientId はキーの一部: 名前を変えたエントリや別のロボットアプリは、別ディレクトリ
    // （そして別の接続ロック）になる。
    expect(
      new ManagedDingtalkStateStore('other', cwd, 'client-1').directory,
    ).not.toBe(a.directory);
    expect(
      new ManagedDingtalkStateStore('robot', cwd, 'client-2').directory,
    ).not.toBe(a.directory);
    // The workspace-scope term is load-bearing: two cwds must not collapse onto
    // one directory.
    // （訳）ワークスペーススコープの項は重要: 異なる 2 つの cwd が 1 つのディレクトリにまとまってはならない。
    expect(
      new ManagedDingtalkStateStore('robot', tempHome(), 'client-1').directory,
    ).not.toBe(a.directory);
    // Pin the directory leaf literally (R3-4): a basename-fed expectation is
    // self-referential and would survive dropping the `dingtalk-` prefix or
    // narrowing the hash, which would silently orphan an upgrading install's
    // legacy ledger in the old directory.
    // 日本語
    // ディレクトリ名の末尾要素を文字列そのもので固定する（R3-4）: basename から作った期待値は自己参照的で、
    // `dingtalk-` 接頭辞を外したりハッシュを短くしたりしても通ってしまい、アップグレードするインストールの
    // 旧台帳が古いディレクトリに取り残される（孤児化する）ことに気付けない。
    expect(basename(a.directory)).toMatch(/^dingtalk-[0-9a-f]{16}$/);
    expect(a.directory).toBe(
      join(
        getGlobalQwenDir(),
        'channels',
        getWorkspaceScopeDirName(cwd),
        basename(a.directory),
      ),
    );
  });

  // 【補足】第 4 引数の登録 ID（registration identity。'|' 区切りで コントロールプレーン|テナント|チャネル|
  // アクター|ワークスペース|サブパス を表す【推測】）ごとに台帳ファイルを分けることを確認する。
  it('keys the ledger file by registration identity beneath the shared entry directory', () => {
    const cwd = tempHome();
    const a = new ManagedDingtalkStateStore(
      'robot',
      cwd,
      'client-1',
      'cp|tenant-a|chan-1|actor|ws|.',
    );
    const b = new ManagedDingtalkStateStore(
      'robot',
      cwd,
      'client-1',
      'cp|tenant-b|chan-1|actor|ws|.',
    );
    // The connection lock stays per entry: both registrations share ONE
    // directory (so two instances of the robot app contend for one lock).
    // 日本語
    // 接続ロックはエントリ単位のまま: 両方の登録は 1 つのディレクトリを共有する
    // （よって同じロボットアプリの 2 つのインスタンスは 1 つのロックを取り合う）。
    expect(b.directory).toBe(a.directory);
    // The ledger is file-deep isolated: a different registration identity keys
    // a different file, so A's pending is never loaded under B.
    // 日本語
    // 台帳はファイル単位で分離される: 登録 ID が違えば別ファイルにキー付けされるので、
    // A の pending が B の下で読み込まれることはない。
    expect(b.file).not.toBe(a.file);
    expect(basename(a.file)).toMatch(/^managed-state-[0-9a-f]{16}\.json$/);
    // Determinism: the same identity resolves the same ledger file.
    // （訳）決定性: 同じ ID は同じ台帳ファイルに解決される。
    expect(
      new ManagedDingtalkStateStore(
        'robot',
        cwd,
        'client-1',
        'cp|tenant-a|chan-1|actor|ws|.',
      ).file,
    ).toBe(a.file);
    // Each ownership field changes the ledger key.
    // （訳）所有権を構成するどのフィールドを変えても、台帳のキーが変わる。
    for (const identity of [
      'cp|tenant-a|chan-1|other-actor|ws|.',
      'cp|tenant-a|chan-1|actor|ws-2|.',
      'cp|tenant-a|chan-1|actor|ws|sub',
      'cp|tenant-a|chan-2|actor|ws|.',
      'other-cp|tenant-a|chan-1|actor|ws|.',
    ]) {
      expect(
        new ManagedDingtalkStateStore('robot', cwd, 'client-1', identity).file,
      ).not.toBe(a.file);
    }
  });
});
