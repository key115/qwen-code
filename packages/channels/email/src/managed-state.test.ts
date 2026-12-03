// 【補足】このファイルの役割: managed-state.ts の ManagedEmailStateStore（マネージド版メールアダプターの
// 永続台帳 ledger）と検証関数 validManagedState の単体テスト。
// 主な検証観点:
// 1. 登録 ID（identityKey）ごとに台帳ファイルが分かれ、ロック用ディレクトリはメールボックス単位で共有されること
// 2. load() が「読めない」「JSON 不正」「形式不正」を区別したエラーを投げること
// 3. アップグレード前の旧台帳 managed-state.json（取り残された台帳 stranded legacy）の検出・件数集計・退避
// 4. ディレクトリ内の全台帳・退避ファイルから最大の世代番号（generation）を引き継ぐこと
// 実ファイルシステムを使い、QWEN_HOME を一時ディレクトリに差し替えて各テストを隔離している。
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ManagedEmailStateStore,
  validManagedState,
  type ManagedEmailState,
} from './managed-state.js';
import type { EmailSettings } from './config.js';

// Wrap renameSync so the archive-failure path can be driven deterministically
// on every platform; every other fs export stays the real implementation.
//
// 日本語
// renameSync をラップ（vi.fn で包む）し、退避（archive）失敗の経路をどのプラットフォームでも
// 確定的に再現できるようにする。それ以外の fs のエクスポートは本物の実装のまま。
// 【補足】vi.mock はファイル先頭に巻き上げ（hoist）られ、import より先に評価される。
// vi.fn(actual.renameSync) は「普段は本物を呼ぶが、テストごとに mockImplementationOnce で差し替え可能」なスパイ。
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, renameSync: vi.fn(actual.renameSync) };
});

// 【補足】テスト用のメール設定。保存先ディレクトリの決定（アドレス・ホスト等から算出）に使われるだけなので
// 最低限の値でよく、`as unknown as EmailSettings` で型チェックを回避している（Java の強制キャストに近い）。
const settings = {
  address: 'agent@example.com',
  imapHost: 'imap.example.com',
  imapPort: 993,
  imapUser: 'agent',
  imapPassword: 'secret',
  folder: 'INBOX',
  smtpHost: 'smtp.example.com',
  smtpUser: 'agent',
  smtpPassword: 'secret',
  allowedUsers: ['alice@example.com'],
  privatePolicy: 'allowlist',
  pollInterval: 5,
} as unknown as EmailSettings;

// 【補足】空の（処理中の占有が何も無い）妥当な台帳を作るヘルパー。
function freshState(): ManagedEmailState {
  return {
    version: 1,
    uidValidity: '1',
    generation: 1,
    lastUid: 0,
    pending: [],
    outbound: [],
    recent: [],
    routes: [],
  };
}

// 【補足】UID=uid のメールが処理中（pending）として 1 件占有されている台帳を作るヘルパー。
function pendingState(uid: number, eventId: string): ManagedEmailState {
  return {
    ...freshState(),
    lastUid: uid,
    pending: [{ uid, eventId }],
  };
}

// 【補足】テストごとに一時ディレクトリを作り、afterEach でまとめて削除する。
// beforeEach で環境変数 QWEN_HOME を一時ディレクトリに差し替え（vi.stubEnv）、本物のホーム配下を汚さないようにする。
const tempDirs: string[] = [];
function tempCwd(): string {
  const dir = mkdtempSync(join(tmpdir(), 'managed-email-store-'));
  tempDirs.push(dir);
  return dir;
}
beforeEach(() => {
  vi.stubEnv('QWEN_HOME', tempCwd());
});
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

// 【補足】台帳ファイルが「登録 ID（registration identity）」単位でキー付けされることを検証するテスト群。
// identityKey は 'cp|テナント|チャンネル|アクター|ワークスペース|.' のような区切り文字列で、
// 一部でも違えば別の台帳ファイルになる。
describe('ManagedEmailStateStore registration-identity keying', () => {
  // 【補足】同じメールボックスなら directory（ロック共有）は同一、ファイル名は managed-state-<16桁16進>.json で別になること。
  it('keys the ledger file by identity under the shared mailbox directory', () => {
    const cwd = tempCwd();
    const a = new ManagedEmailStateStore(
      'mail',
      cwd,
      settings,
      'cp|tenant-a|chan|actor|ws|.',
    );
    const b = new ManagedEmailStateStore(
      'mail',
      cwd,
      settings,
      'cp|tenant-b|chan|actor|ws|.',
    );
    // Same mailbox -> same (Legacy-shared) lock directory; different
    // registration -> different ledger file beneath it.
    //
    // 日本語
    // 同じメールボックス → 同じ（レガシー版と共有の）ロックディレクトリ。登録が違えば → その下の台帳ファイルが別になる。
    expect(a.directory).toBe(b.directory);
    expect(a.file).not.toBe(b.file);
    expect(dirname(a.file)).toBe(a.directory);
    expect(basename(a.file)).toMatch(/^managed-state-[0-9a-f]{16}\.json$/);
  });

  // 【補足】登録先（テナント）が変わったとき、別の登録の処理中イベントを読み込まないこと。
  // これが無いと、別テナントのメールを誤って自分のものとして再処理してしまう。
  it('a destination change never loads one registration pending under another', () => {
    const cwd = tempCwd();
    const a = new ManagedEmailStateStore(
      'mail',
      cwd,
      settings,
      'cp|tenant-a|chan|actor|ws|.',
    );
    const b = new ManagedEmailStateStore(
      'mail',
      cwd,
      settings,
      'cp|tenant-b|chan|actor|ws|.',
    );
    a.save(pendingState(5, '1:5'));
    expect(a.load()?.pending[0]?.eventId).toBe('1:5');
    expect(b.load()).toBeUndefined();
  });

  // 【補足】同じテナント内でもワークスペースが違えば台帳が分離されること。
  it('a workspace change within one tenant isolates the ledger', () => {
    const cwd = tempCwd();
    const a = new ManagedEmailStateStore(
      'mail',
      cwd,
      settings,
      'cp|tenant-a|chan|actor|ws|.',
    );
    const c = new ManagedEmailStateStore(
      'mail',
      cwd,
      settings,
      'cp|tenant-a|chan|actor|ws-2|.',
    );
    a.save(pendingState(5, '1:5'));
    expect(c.file).not.toBe(a.file);
    expect(c.load()).toBeUndefined();
  });

  // 【補足】台帳パスにディレクトリがあって読めない場合、エラーメッセージにファイル名を含め、元の fs エラー（cause）を保持すること。
  it('load() names the file and keeps the cause for an unreadable ledger', () => {
    const store = new ManagedEmailStateStore(
      'mail',
      tempCwd(),
      settings,
      'cp|tenant-a|chan|actor|ws|.',
    );
    mkdirSync(store.directory, { recursive: true });
    // A directory at the ledger path is unreadable (EISDIR), not invalid JSON.
    // 台帳パスにディレクトリがあると読み取り不能（EISDIR）になる。これは JSON 不正とは別扱い。
    mkdirSync(store.file);
    expect(() => store.load()).toThrow(/could not be read/);
    expect(() => store.load()).toThrow(store.file);
    // The fs cause is kept so an operator can tell unreadable from invalid.
    // fs の原因エラーを保持しているので、運用者は「読めない」のか「不正」なのかを区別できる。
    let caught: unknown;
    try {
      store.load();
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).cause).toBeInstanceOf(Error);
    expect((caught as { cause: NodeJS.ErrnoException }).cause.code).toBe(
      'EISDIR',
    );
  });

  // 【補足】JSON として壊れている場合（not valid JSON）と、JSON だが台帳の形式を満たさない場合（is invalid）を別メッセージにすること。
  it('load() distinguishes invalid JSON from an invalid state', () => {
    const store = new ManagedEmailStateStore(
      'mail',
      tempCwd(),
      settings,
      'cp|tenant-a|chan|actor|ws|.',
    );
    mkdirSync(store.directory, { recursive: true });
    writeFileSync(store.file, '{not json');
    expect(() => store.load()).toThrow(/not valid JSON/);
    writeFileSync(store.file, JSON.stringify({ version: 1 }));
    expect(() => store.load()).toThrow(/is invalid/);
  });

  // 【補足】旧形式 managed-state.json が残っていたら strandedLegacyLedger() が件数付きで報告するが、
  // load() はそれを自分の台帳として取り込まない（undefined のまま）ことを検証。
  // 旧台帳はどの登録のものか分からないため、勝手に引き継ぐと他登録の占有を横取りする危険がある。
  it('reports a stranded legacy ledger with counts and does not adopt it', () => {
    const store = new ManagedEmailStateStore(
      'mail',
      tempCwd(),
      settings,
      'cp|tenant-a|chan|actor|ws|.',
    );
    mkdirSync(store.directory, { recursive: true });
    writeFileSync(
      join(store.directory, 'managed-state.json'),
      JSON.stringify({
        ...pendingState(5, '1:5'),
        outbound: [{ deliveryId: 'd-0', ordinal: 0, messageId: '<m@x>' }],
      }),
    );
    const stranded = store.strandedLegacyLedger();
    expect(stranded).toBeDefined();
    expect(stranded!.path).toBe(join(store.directory, 'managed-state.json'));
    expect(stranded!.pending).toBe(1);
    expect(stranded!.outbound).toBe(1);
    expect(stranded!.readable).toBe(true);
    expect(store.load()).toBeUndefined();
  });

  // 【補足】占有の無い（pending 0 件・outbound 0 件の）旧台帳は readable=true・件数 0 として報告される。
  it('a quiescent 0/0 legacy is readable with zero counts', () => {
    const store = new ManagedEmailStateStore(
      'mail',
      tempCwd(),
      settings,
      'cp|tenant-a|chan|actor|ws|.',
    );
    mkdirSync(store.directory, { recursive: true });
    writeFileSync(
      join(store.directory, 'managed-state.json'),
      JSON.stringify(freshState()),
    );
    const stranded = store.strandedLegacyLedger()!;
    expect(stranded.pending).toBe(0);
    expect(stranded.outbound).toBe(0);
    expect(stranded.readable).toBe(true);
  });

  // 【補足】壊れた旧台帳は readable=false とし、「損失なしの空」と誤認させないこと。
  it('a corrupt legacy is flagged unreadable, not a loss-free empty', () => {
    const store = new ManagedEmailStateStore(
      'mail',
      tempCwd(),
      settings,
      'cp|tenant-a|chan|actor|ws|.',
    );
    mkdirSync(store.directory, { recursive: true });
    writeFileSync(join(store.directory, 'managed-state.json'), '{not json');
    const stranded = store.strandedLegacyLedger()!;
    expect(stranded.readable).toBe(false);
    expect(stranded.pending).toBe(0);
    expect(stranded.outbound).toBe(0);
    expect(stranded.lastUid).toBeUndefined();
  });

  // 【補足】送信セグメントのうち、受領確認が確定（accepted/rejected）したものは数えず、
  // outcome が 'unknown' のものと receipt 自体が無いものだけを「配信状態不明」として数えること。
  it('counts only unknown-status outbound segments, not settled receipts', () => {
    const store = new ManagedEmailStateStore(
      'mail',
      tempCwd(),
      settings,
      'cp|tenant-a|chan|actor|ws|.',
    );
    mkdirSync(store.directory, { recursive: true });
    writeFileSync(
      join(store.directory, 'managed-state.json'),
      JSON.stringify({
        ...freshState(),
        outbound: [
          {
            deliveryId: 'd-accepted',
            ordinal: 0,
            messageId: '<a@x>',
            receipt: {
              outcome: 'accepted',
              ordinal: 0,
              providerMessageId: '<a@x>',
              acceptedAt: 1,
            },
          },
          {
            deliveryId: 'd-rejected',
            ordinal: 1,
            messageId: '<r@x>',
            receipt: { outcome: 'rejected' },
          },
          {
            deliveryId: 'd-unknown',
            ordinal: 2,
            messageId: '<u@x>',
            receipt: { outcome: 'unknown' },
          },
          { deliveryId: 'd-none', ordinal: 3, messageId: '<n@x>' },
        ],
      }),
    );
    const stranded = store.strandedLegacyLedger()!;
    // accepted + rejected are settled; an unknown outcome and an absent
    // receipt both still count toward the unknown-status loss.
    //
    // 日本語
    // accepted と rejected は確定済み。outcome が unknown のものと受領確認が無いものは、
    // どちらも「配信状態不明」の損失として数える。
    expect(stranded.outbound).toBe(2);
    expect(stranded.readable).toBe(true);
  });

  // 【補足】通知メッセージ用に旧台帳のカーソル（lastUid = どこまでメールを読んだか）を読み出せること。
  it('reads the legacy cursor for the notice', () => {
    const store = new ManagedEmailStateStore(
      'mail',
      tempCwd(),
      settings,
      'cp|tenant-a|chan|actor|ws|.',
    );
    mkdirSync(store.directory, { recursive: true });
    writeFileSync(
      join(store.directory, 'managed-state.json'),
      JSON.stringify({ ...freshState(), lastUid: 440 }),
    );
    const stranded = store.strandedLegacyLedger()!;
    expect(stranded.lastUid).toBe(440);
  });

  // 【補足】lastUid を持たない旧台帳では lastUid が undefined になる（ただし readable は true）。
  it('a cursor-less legacy reports undefined cursor', () => {
    const store = new ManagedEmailStateStore(
      'mail',
      tempCwd(),
      settings,
      'cp|tenant-a|chan|actor|ws|.',
    );
    mkdirSync(store.directory, { recursive: true });
    writeFileSync(
      join(store.directory, 'managed-state.json'),
      JSON.stringify({
        version: 1,
        uidValidity: '1',
        pending: [],
        outbound: [],
        recent: [],
        routes: [],
      }),
    );
    const stranded = store.strandedLegacyLedger()!;
    expect(stranded.lastUid).toBeUndefined();
    expect(stranded.readable).toBe(true);
  });

  // 【補足】ロールバック（旧ビルドへ戻した）後に旧台帳が再び作られた場合、キー付き台帳が既に存在していても
  // 旧台帳を報告し続けること。キー付き台帳の中身は旧台帳で上書きされない。
  it('still reports a legacy staged after a rollback (keyed ledger exists)', () => {
    const store = new ManagedEmailStateStore(
      'mail',
      tempCwd(),
      settings,
      'cp|tenant-a|chan|actor|ws|.',
    );
    store.save(freshState());
    writeFileSync(
      join(store.directory, 'managed-state.json'),
      JSON.stringify(pendingState(7, '1:7')),
    );
    const stranded = store.strandedLegacyLedger();
    expect(stranded).toBeDefined();
    expect(stranded!.pending).toBe(1);
    expect(store.load()).toEqual(freshState());
  });

  // 【補足】archiveStrandedLegacy() は削除ではなくリネーム（managed-state.json.stranded-<UUID>）で退避し、
  // 中身は調査用に残り、以後 strandedLegacyLedger() は報告しなくなることを検証。
  it('archives the legacy by rename, never deletes, and stops re-reporting it', () => {
    const store = new ManagedEmailStateStore(
      'mail',
      tempCwd(),
      settings,
      'cp|tenant-a|chan|actor|ws|.',
    );
    mkdirSync(store.directory, { recursive: true });
    const legacyPath = join(store.directory, 'managed-state.json');
    writeFileSync(legacyPath, JSON.stringify(pendingState(5, '1:5')));
    const archived = store.archiveStrandedLegacy();
    expect(archived).toBeDefined();
    expect(existsSync(legacyPath)).toBe(false);
    expect(existsSync(archived!)).toBe(true);
    expect(archived!.startsWith(`${legacyPath}.stranded-`)).toBe(true);
    // The archived claims are preserved for inspection.
    // 退避された占有は調査用にそのまま保存されている。
    const archivedState = JSON.parse(readFileSync(archived!, 'utf8'));
    expect(archivedState.pending).toHaveLength(1);
    expect(store.strandedLegacyLedger()).toBeUndefined();
    expect(
      readdirSync(store.directory).filter((f) =>
        f.startsWith('managed-state.json.stranded-'),
      ),
    ).toHaveLength(1);
  });

  // 【補足】旧台帳が無ければ、報告も退避も undefined。
  it('no legacy means nothing to report or archive', () => {
    const store = new ManagedEmailStateStore(
      'mail',
      tempCwd(),
      settings,
      'cp|tenant-a|chan|actor|ws|.',
    );
    expect(store.strandedLegacyLedger()).toBeUndefined();
    expect(store.archiveStrandedLegacy()).toBeUndefined();
  });

  // 【補足】JSON としてはパースできても台帳の形（pending/outbound 配列を持つオブジェクト）でないものは
  // readable=false とし、「損失なし 0/0」とは報告しないこと。
  it('a parseable non-ledger is flagged unreadable, not a loss-free 0/0', () => {
    const store = new ManagedEmailStateStore(
      'mail',
      tempCwd(),
      settings,
      'cp|tenant-a|chan|actor|ws|.',
    );
    mkdirSync(store.directory, { recursive: true });
    for (const nonLedger of [
      '{}',
      '[]',
      'null',
      '{"version":1}',
      '{"pending":[]}',
    ]) {
      writeFileSync(join(store.directory, 'managed-state.json'), nonLedger);
      const stranded = store.strandedLegacyLedger()!;
      expect(stranded.readable).toBe(false);
      expect(stranded.pending).toBe(0);
      expect(stranded.outbound).toBe(0);
    }
  });

  // 【補足】リネームが失敗（ここでは EACCES を模擬）しても例外にせず undefined を返し、旧台帳は残ること。
  // 起動を失敗させないための「機能低下（degraded）で続行」設計の確認。
  it('returns undefined and keeps the legacy when the archive rename fails', () => {
    const store = new ManagedEmailStateStore(
      'mail',
      tempCwd(),
      settings,
      'cp|tenant-a|chan|actor|ws|.',
    );
    mkdirSync(store.directory, { recursive: true });
    const legacyPath = join(store.directory, 'managed-state.json');
    writeFileSync(legacyPath, JSON.stringify(pendingState(5, '1:5')));
    vi.mocked(renameSync).mockImplementationOnce(() => {
      throw new Error('EACCES');
    });
    expect(store.archiveStrandedLegacy()).toBeUndefined();
    expect(existsSync(legacyPath)).toBe(true);
    // A later start can still archive once the rename succeeds again.
    // 後続の起動でリネームが成功すれば、改めて退避できる。
    expect(store.archiveStrandedLegacy()).toBeDefined();
  });

  // 【補足】highestSiblingGeneration() が、旧台帳・各登録のキー付き台帳・退避ファイルのうち最大の generation を返すこと。
  // 制御プレーンは古い世代の操作を拒否（フェンシング）するので、新しい登録も既存の最高値以上から始める必要がある。
  // 対象外のファイル（.tmp、レガシー版の state.json）は無視し、壊れたファイルは skipped に列挙する。
  it('carries the highest generation across legacy, keyed ledgers, and archives', () => {
    const store = new ManagedEmailStateStore(
      'mail',
      tempCwd(),
      settings,
      'cp|tenant-a|chan|actor|ws|.',
    );
    mkdirSync(store.directory, { recursive: true });
    expect(store.highestSiblingGeneration().generation).toBe(0);
    writeFileSync(
      join(store.directory, 'managed-state.json'),
      JSON.stringify({ ...freshState(), generation: 2 }),
    );
    // The keyed sibling dominates the archive: after the upgrade it can be the
    // sole surviving high-water, so this arm must decide the assertion.
    //
    // 日本語
    // キー付きの兄弟台帳が退避ファイルより大きい値を持つ: アップグレード後はこれが唯一残る最高値になりうるので、
    // このケースがアサーションの結果を決めるようにしている（generation 6 が期待値）。
    writeFileSync(
      join(store.directory, 'managed-state-aaaaaaaaaaaaaaaa.json'),
      JSON.stringify({ ...freshState(), generation: 6 }),
    );
    writeFileSync(
      join(store.directory, 'managed-state.json.stranded-xyz'),
      JSON.stringify({ ...freshState(), generation: 5 }),
    );
    // A corrupt sibling, an in-flight tmp, and the Legacy state contribute
    // nothing to the number — only the managed ledgers and archives carry it.
    //
    // 日本語
    // 壊れた兄弟台帳、書き込み途中の tmp、レガシー版の状態ファイルは数値に何も寄与しない —
    // 世代を運ぶのはマネージド版の台帳と退避ファイルだけ（どちらも generation 99 だが無視される）。
    const corrupt = join(
      store.directory,
      'managed-state-bbbbbbbbbbbbbbbb.json',
    );
    writeFileSync(corrupt, '{not json');
    writeFileSync(
      join(store.directory, 'cccc.tmp'),
      JSON.stringify({ generation: 99 }),
    );
    writeFileSync(
      join(store.directory, 'state.json'),
      JSON.stringify({ generation: 99 }),
    );
    const carried = store.highestSiblingGeneration();
    expect(carried.generation).toBe(6);
    // The corrupt sibling is named, not dropped silently; tmp/Legacy ignored.
    // 壊れた兄弟台帳は黙って捨てずに名前を報告する。tmp とレガシー版は無視される。
    expect(carried.skipped).toEqual([corrupt]);
  });

  // 【補足】台帳が無く退避ファイルだけが世代を持つ場合でも、その値が引き継がれること。
  it('the archive arm alone carries the high-water when no ledger is higher', () => {
    const store = new ManagedEmailStateStore(
      'mail',
      tempCwd(),
      settings,
      'cp|tenant-a|chan|actor|ws|.',
    );
    mkdirSync(store.directory, { recursive: true });
    // The rollback case: only a .stranded-* archive carries the generation
    // (the pre-upgrade build advanced it, then the file was archived).
    //
    // 日本語
    // ロールバックのケース: 世代を持つのは .stranded-* 退避ファイルだけ
    // （アップグレード前のビルドが世代を進め、その後ファイルが退避された）。
    writeFileSync(
      join(store.directory, 'managed-state.json.stranded-only'),
      JSON.stringify({ ...freshState(), generation: 5 }),
    );
    const corrupt = join(
      store.directory,
      'managed-state-aaaaaaaaaaaaaaaa.json',
    );
    writeFileSync(corrupt, '{not json');
    const carried = store.highestSiblingGeneration();
    expect(carried.generation).toBe(5);
    expect(carried.skipped).toEqual([corrupt]);
  });

  // 【補足】save() で保存した状態を load() で読み直すと、validManagedState を満たすこと（往復の整合性）。
  it('the saved state round-trips through the validator', () => {
    const store = new ManagedEmailStateStore(
      'mail',
      tempCwd(),
      settings,
      'cp|tenant-a|chan|actor|ws|.',
    );
    const state = pendingState(5, '1:5');
    store.save(state);
    expect(validManagedState(store.load())).toBe(true);
  });
});
