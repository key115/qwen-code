/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: session-registry.ts（実行中の Qwen Code セッションの索引）の単体テスト。
// 各セッションは起動時に `<グローバルディレクトリ>/sessions/<pid>.json`（複数セッションを持つプロセスは
// `<pid>-<8桁16進>.json`）を書き、終了時に消す。`qwen sessions ps`（packages/cli/src/commands/sessions/ps.ts）や
// ピア間メッセージング（packages/core/src/ipc/peer-directory.ts）が listLiveSessions() で一覧を得る。
// 主な検証観点:
// 1. セッション名の導出（deriveSessionName）と種類の表示（describeSessionKind）
// 2. 登録時の安全性: ファイル権限 0700/0600、シンボリックリンク攻撃の防止、他人（別 PID 名前空間・別マシン）の
//    レコードを上書きしないこと、PID 再利用の検出（プロセス開始トークン procStart）
// 3. 1 プロセス複数レコード（slot）での patch / unregister の独立性
// 4. 一覧時の検証と掃除（sweep）: 死んだプロセスのレコードだけを消し、判断できないものは残す
// 5. 「決して例外を投げない」保証（呼び出し側が catch しない前提のため）
// グローバルディレクトリ（Storage）をモックで一時ディレクトリに向け、fs.stat をスパイして読み込み対象を記録する。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  deriveSessionName,
  describeSessionKind,
  getSessionRecordPath,
  getSessionRegistryDir,
  listLiveSessions,
  patchSessionRecord,
  registerSession,
  resetRegisteredRecordPathForTest,
  unregisterSession,
  SESSION_KINDS,
  SESSION_REGISTRY_SCHEMA_VERSION,
  readOwnSessionRecord,
} from './session-registry.js';
import {
  readLocalBootId,
  readPidNamespaceId,
} from '../utils/process-liveness.js';
// Namespace import: the boot-id/token outage scenarios below spy on the
// module's exports, which also intercepts the registry's internal calls.
// 日本語: 名前空間インポート（namespace import）にしている理由: 下のブート ID / トークン取得障害のシナリオでは
// このモジュールの export を vi.spyOn で差し替える。名前空間オブジェクト経由だと、レジストリ内部からの呼び出しも横取りできる。
import * as processLiveness from '../utils/process-liveness.js';

/**
 * Records the paths `readRecord` stats, while the real filesystem does the
 * work. The `<pid>.json` filename filter is invisible from the outside —
 * the filename/contents agreement check downstream rejects everything a
 * looser regex would let through — so the only way to hold the filter to
 * its stated job, not reading whatever else lives in `~/.qwen/sessions`,
 * is to watch what it opens.
 *
 * 日本語
 * `readRecord` が stat したパスを記録する（実際の処理は本物のファイルシステムが行う）。
 * `<pid>.json` のファイル名フィルタは外からは観測できない — 後段の「ファイル名と中身の一致チェック」が、
 * 緩い正規表現なら通してしまうものをすべて弾くため。よってフィルタを本来の役割
 * （`~/.qwen/sessions` にある無関係なファイルを読まないこと）に縛る唯一の方法は、何を開いたかを監視すること。
 */
const statCalls: string[] = [];
let recordStatCalls = false;

// 【補足】node:fs/promises をモック化し、stat だけを「記録してから本物を呼ぶ」ラッパーにする。
// recordStatCalls が true の間だけファイル名を statCalls に記録する。`default: real` は default import 用。
vi.mock('node:fs/promises', async () => {
  const real =
    await vi.importActual<typeof import('node:fs/promises')>(
      'node:fs/promises',
    );
  return {
    ...real,
    default: real,
    stat: (...args: Parameters<typeof real.stat>) => {
      if (recordStatCalls) statCalls.push(path.basename(String(args[0])));
      return real.stat(...args);
    },
  };
});

// 【補足】Storage.getGlobalQwenDir() をモック化し、レジストリの保存先をテストごとの一時ディレクトリにする。
// __setMockGlobalDir はテスト専用の差し替え口で、null を設定するとホームディレクトリ解決の失敗を再現できる。
vi.mock('../config/storage.js', () => {
  let mockDir: string | null = '/tmp/session-registry-test';
  return {
    Storage: {
      getGlobalQwenDir: () => {
        if (mockDir === null) {
          // Simulates os.homedir() failing (HOME unset, passwd lookup
          // gone) — the registry's "never throws" promise is tested
          // against exactly this.
          // 日本語: os.homedir() の失敗（HOME 未設定、passwd 参照不能）を再現する — レジストリの「決して例外を投げない」約束は
          // まさにこの状況に対して検証される。
          throw new Error('home directory unavailable');
        }
        return mockDir;
      },
    },
    __setMockGlobalDir: (d: string | null) => {
      mockDir = d;
    },
  };
});

// 【補足】モックが追加した __setMockGlobalDir を取り出すため、トップレベル await で動的 import し any にキャストしている
// （本物のモジュール型には存在しないため。eslint の no-explicit-any を次行だけ無効化している）。
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const { __setMockGlobalDir } = (await import('../config/storage.js')) as any;

let tmpDir: string;

// 【補足】0x7ffffffe は PID として事実上使われない大きな値で、「死んだプロセス」の役に使う。
/** A PID that is essentially certain not to be running. （ほぼ確実に実行されていない PID。） */
const DEAD_PID = 0x7ffffffe;

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'session-registry-'));
  __setMockGlobalDir(tmpDir);
  // The registry captures the registered path at module level; reset it
  // so tests that need the unregistered state never ride test order.
  // 日本語: レジストリは登録済みのパスをモジュールレベルで保持している。未登録状態を必要とするテストが
  // テストの実行順に左右されないよう、毎回リセットする。
  resetRegisteredRecordPathForTest();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(tmpDir, { recursive: true, force: true });
});

// 【補足】レジストリディレクトリに任意の内容のファイルを直接書く（不正なレコードや他人のレコードを仕込むため）。
async function writeRaw(fileName: string, body: unknown): Promise<string> {
  const dir = getSessionRegistryDir();
  await fs.mkdir(dir, { recursive: true });
  const filePath = path.join(dir, fileName);
  await fs.writeFile(
    filePath,
    typeof body === 'string' ? body : JSON.stringify(body),
  );
  return filePath;
}

/**
 * A record body that `listLiveSessions` must accept and return verbatim:
 * schema 1, this process's (live) PID, and no start token, so the liveness
 * check degrades to "the PID is running" on every platform.
 *
 * Every rejection case below is this body with one field spoiled, so a
 * spoiled field that stops being rejected shows up as a listed record
 * rather than as nothing at all.
 *
 * 日本語
 * `listLiveSessions` が受け入れてそのまま返さなければならないレコード本体: スキーマ 1、このプロセスの（生きている）PID、
 * 開始トークンなし。そのため生存チェックはどのプラットフォームでも「PID が実行中か」に縮退する。
 *
 * 下の拒否ケースはすべて、この本体のフィールドを 1 つだけ壊したもの。そうすれば、壊したフィールドが
 * 拒否されなくなった場合に「何も出ない」ではなく「一覧に出る」という形で検出できる。
 */
function liveBody(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: SESSION_REGISTRY_SCHEMA_VERSION,
    pid: process.pid,
    procStart: null,
    // Records planted here model a writer in THIS process, so the
    // namespace identity is the caller's own — anything else would be
    // skipped by the namespace guard before its fields even matter.
    // 日本語: ここに置くレコードはこのプロセス内の書き手を模したものなので、名前空間の識別子は呼び出し元自身のものにする —
    // そうでなければ、フィールドの中身が意味を持つ前に名前空間ガードでスキップされてしまう。
    pidNs: readPidNamespaceId(),
    sessionId: 's',
    cwd: '/w',
    name: 'n',
    startedAt: 5,
    qwenVersion: null,
    ...over,
  };
}

// 【補足】以下はテストを読みやすくするための小さなヘルパー群（各 JSDoc の訳は行末の括弧内）。
/** This process's shared record filename. （このプロセスの共有レコードのファイル名。） */
const OWN = `${process.pid}.json`;
/** Parses the JSON record at `filePath` (default: this process's record). （`filePath` の JSON レコードを解析する（既定はこのプロセスのレコード）。） */
const readJson = async (filePath = getSessionRecordPath()) =>
  JSON.parse(await fs.readFile(filePath, 'utf8')) as Record<string, unknown>;
/** Registers `sessionId` for `/w/app`, plus any `extra` fields. （`/w/app` で `sessionId` を登録する。`extra` のフィールドも付け加える。） */
const register = (
  sessionId = 's1',
  extra: Partial<Parameters<typeof registerSession>[0]> = {},
) => registerSession({ sessionId, cwd: '/w/app', ...extra });
// 【補足】registered=登録成功したか、liveIds=生きているセッション ID の一覧、errno=Node.js 風の
// エラーコード付き Error を作る、expectGone/expectKept=ファイルが消えた/残っていることを検証する。
const registered = async (sessionId = 's1') =>
  (await register(sessionId)).registered;
const liveIds = async () =>
  (await listLiveSessions()).map((record) => record.sessionId);
/** A live-shaped body owned by someone else (`sessionId: 'theirs'`). （他人が所有する（`sessionId: 'theirs'`）生きた形のレコード本体。） */
const theirs = (over: Record<string, unknown>) =>
  liveBody({ sessionId: 'theirs', ...over });
/** Someone else's record from another machine's boot. （別マシンのブートで書かれた他人のレコード。） */
const otherBoot = () => theirs({ procStart: 'not-this-boot:1' });
const errno = (message: string, code: string) =>
  Object.assign(new Error(message), { code }) as NodeJS.ErrnoException;
const expectGone = (filePath = getSessionRecordPath()) =>
  expect(fs.stat(filePath)).rejects.toThrow();
const expectKept = (filePath: string) =>
  expect(fs.stat(filePath)).resolves.toBeDefined();
/** Plants `body` as `fileName`: nothing is listed, and the file is kept or swept. （`body` を `fileName` として置く: 何も一覧に出ず、ファイルは残る（kept）か掃除される（swept）。） */
async function expectUnlisted(
  fileName: string,
  body: unknown,
  fate: 'kept' | 'swept',
) {
  const filePath = await writeRaw(fileName, body);
  expect(await listLiveSessions()).toEqual([]);
  await (fate === 'kept' ? expectKept(filePath) : expectGone(filePath));
}

/** Plants `foreign` at this PID's path, runs `op`, and asserts it is untouched. （このPIDのパスに `foreign` を置いて `op` を実行し、それが変更されていないことを検証する。） */
async function expectForeignSurvives(
  foreign: Record<string, unknown>,
  op: () => Promise<unknown>,
) {
  await writeRaw(OWN, foreign);
  await op();
  expect(await readJson()).toEqual(foreign);
}

// 【補足】it.runIf(条件) は条件が偽ならテストを「スキップ」として表示する vitest の機能。
// Only Linux has a start token to record or disagree with; elsewhere these
// are visible skips rather than tests that pass without asserting.
// 日本語: 記録したり不一致を判定したりできる開始トークンを持つのは Linux だけ。他の OS では、何も検証せずに
// 通るテストではなく、目に見える「スキップ」にする。
const itLinux = it.runIf(process.platform === 'linux');
// Windows synthesizes st_mode from file attributes and `chmod` only toggles the
// read-only bit, so permission assertions are meaningless there; guarded rather
// than deleted, like `session-writer-lease.test.ts`'s identical 0700/0600 pair.
// 日本語: Windows はファイル属性から st_mode を合成し、`chmod` は読み取り専用ビットを切り替えるだけなので、
// 権限の検証は無意味。`session-writer-lease.test.ts` の同様の 0700/0600 のテストと同じく、削除せずにガードしている。
const itPosix = it.runIf(process.platform !== 'win32');
// 【補足】deriveSessionName(cwd, sessionId): `<作業ディレクトリ名>-<セッション ID 由来の 2 桁 16 進>` 形式の
// 人が読める名前を作る（`qwen sessions ps` の表やピア宛先指定に使う）。
describe('deriveSessionName', () => {
  it('combines the cwd basename with a session-derived suffix', () => {
    const name = deriveSessionName('/home/u/projects/qwen-code', 'abc-123');
    expect(name).toMatch(/^qwen-code-[0-9a-f]{2}$/);
  });

  it('separates two sessions in the same directory', () => {
    const a = deriveSessionName('/w/app', 'session-a');
    const b = deriveSessionName('/w/app', 'session-b');
    expect(a).not.toBe(b);
  });

  it('is stable for the same inputs', () => {
    expect(deriveSessionName('/w/app', 's1')).toBe(
      deriveSessionName('/w/app', 's1'),
    );
  });

  // 【補足】空白や括弧などシェルや表で問題になる文字は除去・置換する。
  it('strips characters that would not survive a shell or a table', () => {
    const name = deriveSessionName('/w/my project (v2)', 's1');
    expect(name).toMatch(/^[\w.-]+$/);
  });

  // 【補足】中国語・日本語などの非 ASCII 文字はそのまま残す。
  it('keeps non-ASCII letters instead of stripping them to a dash', () => {
    // An ASCII-only character class reduces every CJK basename to the
    // same bare dash — zero identifying information for exactly the
    // projects whose names are not ASCII.
    // 日本語: ASCII だけの文字クラスだと、CJK のディレクトリ名はすべて同じ「-」だけになってしまう —
    // まさに名前が ASCII でないプロジェクトにとって、識別情報がゼロになる。
    const a = deriveSessionName('/home/u/项目', 's1');
    const b = deriveSessionName('/home/u/別項目', 's1');
    expect(a).toMatch(/^项目-[0-9a-f]{2}$/);
    expect(b).toMatch(/^別項目-[0-9a-f]{2}$/);
    expect(a).not.toBe(b);
  });

  // 【補足】ディレクトリ名が空（ルート /）や記号だけの場合は 'session' を代わりに使う。
  it('falls back to a placeholder when the basename is empty', () => {
    expect(deriveSessionName('/', 's1')).toMatch(/^session-[0-9a-f]{2}$/);
  });

  it('falls back to a placeholder when the basename strips to dashes only', () => {
    expect(deriveSessionName('/w/!!!', 's1')).toMatch(/^session-[0-9a-f]{2}$/);
  });

  // 【補足】表のセルに収まるよう、ディレクトリ名部分は 32 文字までに切り詰める（32 + '-' + 2 = 35 文字）。
  it('caps the basename at 32 characters so the name fits a table cell', () => {
    const name = deriveSessionName(`/w/${'a'.repeat(80)}`, 's1');
    expect(name).toMatch(/^a{32}-[0-9a-f]{2}$/);
    expect(name).toHaveLength(35);
  });

  // 【補足】macOS のファイル名は NFD（濁点やアクセントを別の結合文字で表す Unicode 正規化形式）になりやすい。
  // 'e' + 結合アクセント（U+0301）を 1 文字の 'é'（NFC）にまとめて扱うことを確認する。
  it('keeps an accent spelled in NFD, the macOS default normalization', () => {
    // NFD spells the accent as a separate combining mark; a class without
    // \p{M} replaces it with a dash and the label loses the accent.
    // 日本語: NFD はアクセントを別の結合文字（combining mark）で表す。文字クラスに \p{M} が無いと、それが「-」に置換されて
    // ラベルからアクセントが失われる。
    expect(deriveSessionName('/w/cafe\u0301', 's1')).toMatch(
      /^caf\u00e9-[0-9a-f]{2}$/,
    );
  });

  // 【補足】正規化前の表記違い（NFD と NFC）は同じ名前になる。
  it('treats canonically equivalent spellings as the same name', () => {
    expect(deriveSessionName('/w/cafe\u0301', 's1')).toBe(
      deriveSessionName('/w/caf\u00e9', 's1'),
    );
  });

  it('keeps combining marks instead of dashing through them', () => {
    // Devanagari vowel signs are combining marks; without \p{M} in the
    // class each one becomes a dash mid-word — the exact mangling the
    // Unicode-aware class exists to prevent.
    // 日本語: デーヴァナーガリー文字の母音記号は結合文字。文字クラスに \p{M} が無いと、それぞれが単語の途中で「-」になる —
    // Unicode 対応の文字クラスはまさにこの崩れを防ぐためにある。
    expect(
      deriveSessionName(
        '/w/\u092a\u0930\u093f\u092f\u094b\u091c\u0928\u093e',
        's1',
      ),
    ).toMatch(/^\u092a\u0930\u093f\u092f\u094b\u091c\u0928\u093e-[0-9a-f]{2}$/);
  });

  it('truncates by code point without splitting an astral character', () => {
    // U+20000 is two UTF-16 units; a code-unit slice at the boundary
    // would store a trailing lone surrogate in the record.
    // 日本語: U+20000 は UTF-16 で 2 単位（サロゲートペア）。境界でコード単位ごとに slice すると、
    // 対になっていない上位サロゲートだけがレコードに保存されてしまう。
    const name = deriveSessionName(`/w/${'a'.repeat(31)}\u{20000}`, 's1');
    expect(name.startsWith('a'.repeat(31) + '\u{20000}-')).toBe(true);
    // 31 a's + astral char (2 UTF-16 units) + dash + 2-digit suffix.
    // 日本語: a が 31 個 + 追加面の文字（UTF-16 で 2 単位）+ ダッシュ + 2 桁のサフィックス。
    expect(name).toHaveLength(36);
  });
});

// 【補足】describeSessionKind(): レコードの kind（tui / headless / serve / external）を表示用文字列にする。
describe('describeSessionKind', () => {
  it('reads a record without a kind as the interactive UI', () => {
    // The one caller-visible consequence of the field being optional: a
    // record written before it existed came from the interactive UI,
    // because nothing else registered then.
    // 日本語: このフィールドが任意であることによる、呼び出し側から見える唯一の帰結: このフィールドが導入される前に
    // 書かれたレコードは対話型 UI からのもの。当時は他に登録するものが無かったため。
    expect(describeSessionKind(undefined)).toBe('tui');
    expect(describeSessionKind('')).toBe('tui');
  });

  it('passes every other kind through, known or not', () => {
    for (const kind of SESSION_KINDS) {
      expect(describeSessionKind(kind)).toBe(kind);
    }
    // A build that knows more kinds than this one is describing itself
    // accurately; showing its own word beats showing "unknown".
    // 日本語: このビルドより多くの種類を知っているビルドは、自分自身を正確に説明している。"unknown" と表示するより、
    // その語をそのまま表示する方がよい。
    expect(describeSessionKind('relay-2')).toBe('relay-2');
  });
});

// 【補足】registerSession(): 自プロセスのレコードを書く。戻り値 { registered } で成否を返し、例外は投げない。
describe('registerSession', () => {
  it('writes a record for this process and lists it back', async () => {
    const before = Date.now();
    expect((await register('s1', { qwenVersion: '1.2.3' })).registered).toBe(
      true,
    );
    const after = Date.now();

    const live = await listLiveSessions();
    expect(live).toHaveLength(1);
    expect(live[0]).toMatchObject({
      schemaVersion: SESSION_REGISTRY_SCHEMA_VERSION,
      pid: process.pid,
      sessionId: 's1',
      cwd: '/w/app',
      qwenVersion: '1.2.3',
    });
    expect(live[0].name).toMatch(/^app-[0-9a-f]{2}$/);
    // Bounds pin the epoch: a seconds-vs-milliseconds refactor (or a
    // constant) ships green through every other assertion here, then
    // breaks the AGE column and the newest-first ordering for everyone.
    // 日本語: 上下限で時刻の単位（エポックミリ秒）を固定する: 秒とミリ秒を取り違えるリファクタ（や定数）は、ここ以外の
    // すべての検証を通過してしまい、その後で全員の AGE 列と新しい順の並びを壊す。
    expect(live[0].startedAt).toBeGreaterThanOrEqual(before);
    expect(live[0].startedAt).toBeLessThanOrEqual(after);
  });

  // 【補足】PID 名前空間（コンテナごとに PID 番号の世界が分かれる Linux の仕組み）の識別子を記録する。
  it('records the writer’s PID namespace identity', async () => {
    await register();
    expect((await readJson())['pidNs']).toBe(readPidNamespaceId());
  });

  it('records what kind of session registered, defaulting to tui', async () => {
    await register('s1', { kind: 'serve' });
    expect((await listLiveSessions())[0]?.kind).toBe('serve');

    await unregisterSession();
    resetRegisteredRecordPathForTest();
    // The default is not cosmetic: every caller that omits the field is an
    // interactive terminal, and a listing that showed them as unknown
    // would read as a bug in the common case.
    // 日本語: デフォルト値は見た目の問題ではない: このフィールドを省略する呼び出し元はすべて対話型ターミナルであり、
    // それらを unknown と表示する一覧は、最も一般的なケースでバグのように見えてしまう。
    await register();
    expect((await listLiveSessions())[0]?.kind).toBe('tui');
  });

  it('records an explicit name in place of the derived one', async () => {
    await register('s1', { kind: 'external', name: 'live' });
    expect((await listLiveSessions())[0]?.name).toBe('live');
  });

  // 【補足】明示された名前は改行を除いて 1 行にし、40 文字（末尾 … 込み）に切り詰める。制御文字だけで空になったら導出名に戻す。
  it('flattens and bounds an explicit name, and falls back when it empties', async () => {
    // A name reaches a fixed-width table and a peer listing, so it gets
    // what a peer-supplied label gets rather than being trusted whole.
    // 日本語: 名前は固定幅の表とピア一覧に表示されるので、丸ごと信用せず、ピアが提供するラベルと同じ処理を施す。
    await register('s1', { name: `voice bridge\n${'x'.repeat(80)}` });
    const flattened = (await listLiveSessions())[0]?.name ?? '';
    expect(flattened).not.toContain('\n');
    expect(Array.from(flattened)).toHaveLength(40);
    expect(flattened.endsWith('…')).toBe(true);

    await unregisterSession();
    resetRegisteredRecordPathForTest();
    // Nothing left to address the session by: the derived name is a
    // working handle, and an empty one would be unaddressable.
    // 日本語: セッションを指定する手段が何も残らない: 導出名は実際に使える識別子であり、空の名前では指定できなくなる。
    await register('s1', { name: '\u0000\u0007' });
    expect((await listLiveSessions())[0]?.name).toMatch(/^app-[0-9a-f]{2}$/);
  });

  it('records an explicit null qwenVersion when it is omitted', async () => {
    // The key must exist as null, not be silently dropped by
    // JSON.stringify(undefined): the record format has a declared
    // schemaVersion, and schema drift on an optional field is still drift.
    // 日本語: キーは null として存在しなければならず、JSON.stringify(undefined) で黙って消えてはいけない:
    // レコード形式には宣言された schemaVersion があり、任意フィールドでのスキーマのずれもやはりずれである。
    await register();
    expect(await readJson()).toHaveProperty('qwenVersion', null);
  });

  itLinux('records the live start token on registration', async () => {
    // The writer side of the PID-reuse guard: a null token here would
    // degrade every later liveness check to a bare kill(pid, 0) and let a
    // recycled PID resurrect this record after exit.
    // 日本語: PID 再利用ガードの書き手側: ここでトークンが null だと、以後の生存チェックはすべて単なる kill(pid, 0)
    // に縮退し、終了後に再利用された PID がこのレコードを蘇らせてしまう。
    // 【補足】procStart は `<ブート ID>:<プロセス開始時刻>` の形式。kill(pid, 0) はシグナルを送らずにプロセスの存在だけを確かめる手法。
    await register();
    expect((await readJson())['procStart']).toMatch(/^[0-9a-f-]+:\d+$/i);
  });

  // 【補足】ディレクトリは所有者のみアクセス可（0700）、レコードは所有者のみ読み書き可（0600）にする。
  // 他ユーザーにセッションの作業ディレクトリ等を覗かれたり改ざんされたりしないため。
  itPosix('creates the registry directory as 0700', async () => {
    await register();
    expect((await fs.stat(getSessionRegistryDir())).mode & 0o777).toBe(0o700);
  });

  itPosix('tightens a pre-existing loose registry directory', async () => {
    await fs.mkdir(getSessionRegistryDir(), { recursive: true, mode: 0o755 });
    await fs.chmod(getSessionRegistryDir(), 0o755);

    await register();

    expect((await fs.stat(getSessionRegistryDir())).mode & 0o777).toBe(0o700);
  });

  itPosix('writes the record as 0600', async () => {
    await register();
    expect((await fs.stat(getSessionRecordPath())).mode & 0o777).toBe(0o600);
  });

  itPosix(
    'replaces a pre-planted symlink instead of writing through it',
    async () => {
      // Anything that can create a file in the registry directory could park a
      // symlink at `<pid>.json` to redirect the registration write. With
      // `noFollow` the rename replaces the link; without it the write lands on
      // the attacker's target.
      //
      // 日本語
      // レジストリディレクトリにファイルを作れる者なら誰でも、`<pid>.json` にシンボリックリンクを置いて登録時の書き込みを
      // 別の場所へ誘導できる。`noFollow` 付きなら rename がリンクそのものを置き換える。無ければ書き込みは攻撃者の指定先に届く。
      await fs.mkdir(getSessionRegistryDir(), { recursive: true });
      const outside = path.join(tmpDir, 'outside.txt');
      await fs.writeFile(outside, 'untouched');
      await fs.symlink(outside, getSessionRecordPath());

      expect(await registered()).toBe(true);

      expect(await fs.readFile(outside, 'utf8')).toBe('untouched');
      expect((await fs.lstat(getSessionRecordPath())).isSymbolicLink()).toBe(
        false,
      );
    },
  );

  it('refuses to overwrite a record held by another PID namespace', async () => {
    // Host + devcontainer (or sibling containers) sharing one home can collide
    // on a PID; the loser of an overwrite would lose its record when the winner
    // exits. First writer wins; the second stays undiscoverable — degraded but
    // safe.
    //
    // 日本語
    // ホストと devcontainer（あるいは兄弟コンテナ同士）が 1 つのホームを共有すると、PID が衝突しうる。上書きで負けた側は、
    // 勝った側の終了時に自分のレコードを失う。最初の書き手が勝ち、2 番目は発見不能のまま — 機能は落ちるが安全。
    await expectForeignSurvives(theirs({ pidNs: 1 }), async () => {
      expect(await registered('mine')).toBe(false);
    });
  });

  itLinux(
    'refuses to overwrite a record held by another machine’s boot',
    async () => {
      // The initial PID namespace inode is a kernel constant identical on
      // every Linux machine, so machines sharing a home over NFS pass the
      // namespace comparison — only the boot prefix separates them.
      // 日本語: 初期 PID 名前空間の inode はカーネル定数でどの Linux マシンでも同一なので、NFS でホームを共有するマシン同士は
      // 名前空間の比較を通過してしまう — 両者を区別できるのはブートのプレフィックスだけ。
      expect(readLocalBootId()).not.toBeNull();
      await expectForeignSurvives(otherBoot(), async () => {
        expect(await registered('mine')).toBe(false);
      });
    },
  );

  itLinux(
    'overwrites a stale record left by a dead previous incarnation of this PID',
    async () => {
      // Same machine and PID, but the recorded token belongs to a process from
      // this boot that is gone: registration must replace the record, or a
      // session on a recycled PID stays hidden from `ps` for its whole
      // lifetime.
      //
      // 日本語
      // 同じマシンで同じ PID だが、記録されたトークンはこのブートの、既に終了したプロセスのもの: 登録はレコードを
      // 置き換えなければならない。そうしないと、再利用された PID 上のセッションは生涯 `ps` から見えないままになる。
      const bootId = readLocalBootId();
      expect(bootId).not.toBeNull();
      await writeRaw(
        OWN,
        liveBody({ procStart: `${bootId}:1`, sessionId: 'stale' }),
      );

      expect(await registered('mine')).toBe(true);

      const raw = await readJson();
      expect(raw['sessionId']).toBe('mine');
      expect(raw['procStart']).toMatch(/^[0-9a-f-]+:\d+$/i);
      expect(raw['procStart']).not.toBe(`${bootId}:1`);
    },
  );

  itLinux(
    'refuses to write a record when the start token stays unreadable',
    async () => {
      // A tokenless Linux record is impersonable by any same-namespace reader —
      // including another machine sharing the home (the initial-namespace inode
      // is identical everywhere). Staying undiscoverable beats writing a record
      // another machine can destroy ours through.
      //
      // 日本語
      // トークンの無い Linux レコードは、同じ名前空間のどの読み手からもなりすませる — ホームを共有する別マシンも含めて
      // （初期名前空間の inode はどこでも同じ）。別マシンがこちらのレコードを破壊できてしまうレコードを書くより、
      // 発見不能のままでいる方がよい。
      vi.spyOn(processLiveness, 'readProcStartToken').mockReturnValue(null);

      expect(await registered()).toBe(false);

      await expectGone();
      expect(await listLiveSessions()).toEqual([]);
    },
  );

  itLinux('retries the start token once before refusing', async () => {
    // Boot-id read failures are not cached, so the retry recovers from a
    // transient fd-pressure moment; only a persistent outage refuses.
    // 日本語: ブート ID の読み込み失敗はキャッシュされないので、リトライで一時的なファイルディスクリプタ逼迫から回復できる。
    // 持続的な障害のときだけ拒否する。
    // 【補足】mockReturnValueOnce で 1 回目だけ null を返し、2 回目は本物の値が返ることで「1 回だけリトライ」を確認している。
    vi.spyOn(processLiveness, 'readProcStartToken').mockReturnValueOnce(null);

    expect(await registered()).toBe(true);

    expect((await readJson())['procStart']).toMatch(/^[0-9a-f-]+:\d+$/i);
  });

  itLinux(
    'refuses to write a record when the namespace id stays unreadable',
    async () => {
      // A namespace-less Linux record is unreclaimable litter: every healthy
      // reader's namespace is a number, so the guard hides it from listing AND
      // the sweep's unlink, every later patch fails matchesLocalIdentity, and
      // exit leaves it — poisoning the PID slot for the next session.
      //
      // 日本語
      // 名前空間の無い Linux レコードは回収できないゴミになる: 健全な読み手の名前空間はすべて数値なので、ガードはそれを
      // 一覧にも掃除の unlink にも出さない。以後の patch はすべて matchesLocalIdentity で失敗し、終了時にも残る —
      // 次のセッションのために PID のスロットを汚染してしまう。
      vi.spyOn(processLiveness, 'readPidNamespaceId').mockReturnValue(null);

      expect(await registered()).toBe(false);

      await expectGone();
      expect(await listLiveSessions()).toEqual([]);
    },
  );

  itLinux('retries the namespace id once before refusing', async () => {
    // Mirrors the start-token retry: statSync failures are transient, and
    // only a persistent outage refuses.
    // 日本語: 開始トークンのリトライと同じ: statSync の失敗は一時的なもので、持続的な障害のときだけ拒否する。
    vi.spyOn(processLiveness, 'readPidNamespaceId').mockReturnValueOnce(null);

    expect(await registered()).toBe(true);

    expect((await readJson())['pidNs']).toBeTypeOf('number');
  });

  it('refuses to overwrite a record whose read fails transiently', async () => {
    // A stat/readFile failure other than ENOENT (EMFILE, EIO, NFS ESTALE) is a
    // momentary outage on an INTACT file that may belong to a live session on
    // another machine sharing the home: not "unowned".
    //
    // 日本語
    // ENOENT 以外の stat/readFile の失敗（EMFILE、EIO、NFS の ESTALE）は、「無傷の」ファイルに対する一時的な障害であり、
    // そのファイルはホームを共有する別マシン上の生きたセッションのものかもしれない: 「持ち主なし」ではない。
    await expectForeignSurvives(theirs({ pidNs: 1 }), async () => {
      vi.spyOn(fs, 'readFile').mockRejectedValueOnce(
        errno('stale file handle', 'ESTALE'),
      );
      expect(await registered('mine')).toBe(false);
    });
  });

  it('still registers when the filesystem does not support chmod', async () => {
    // FAT/exFAT/FUSE-class mounts reject chmod with ENOTSUP/ENOSYS. The record
    // write tolerates that (atomicWriteJSON's tryChmod) and 0700 is
    // unachievable there anyway, so the directory chmod must not abort
    // registration either, or the session stays invisible to `ps` for its whole
    // lifetime.
    //
    // 日本語
    // FAT/exFAT/FUSE 系のマウントは chmod を ENOTSUP/ENOSYS で拒否する。レコードの書き込みはそれを許容しており
    // （atomicWriteJSON の tryChmod）、そこではどのみち 0700 は実現できない。よってディレクトリの chmod でも登録を
    // 中断してはならない。さもないとセッションは生涯 `ps` から見えないままになる。
    vi.spyOn(fs, 'chmod').mockRejectedValue(
      errno('chmod unsupported', 'ENOTSUP'),
    );

    expect(await registered()).toBe(true);

    expect((await readJson())['sessionId']).toBe('s1');
  });

  it('still fails registration on a security-relevant chmod error', async () => {
    // The ENOSYS/ENOTSUP tolerance is narrow: sandbox EPERM, EIO and
    // friends still abort the registration.
    // 日本語: ENOSYS/ENOTSUP の許容範囲は狭い: サンドボックスの EPERM や EIO などは、引き続き登録を中断させる。
    vi.spyOn(fs, 'chmod').mockRejectedValue(
      errno('operation not permitted', 'EPERM'),
    );

    expect(await registered()).toBe(false);

    await expectGone();
  });

  it('leaves a newer-schema record at its path alone on every write path', async () => {
    // A newer build's record is readable but not safely parsable, and under a
    // shared home may be a live session on another machine across a schema
    // bump. All three write paths must treat it like a parsed foreign-identity
    // record: refuse the overwrite, skip the merge, return without unlinking.
    // Register first so patch and unlink run against this test's path.
    //
    // 日本語
    // 新しいビルドのレコードは読めるが安全には解析できず、ホーム共有下ではスキーマ更新をまたいだ別マシンの生きたセッションかも
    // しれない。3 つの書き込み経路すべてが、解析済みの「他人の識別情報を持つ」レコードと同様に扱わなければならない:
    // 上書きを拒否し、マージをスキップし、削除せずに戻る。
    // patch と unlink がこのテストのパスに対して走るよう、まず登録しておく。
    await register('s0');
    await expectForeignSurvives(
      theirs({ schemaVersion: SESSION_REGISTRY_SCHEMA_VERSION + 1 }),
      async () => {
        expect(await registered('mine')).toBe(false);
        await patchSessionRecord({ sessionId: 'mine' });
        await unregisterSession();
      },
    );
  });

  it('keeps patching and unlinking the registered record after the home resolution moved', async () => {
    // A relative QWEN_HOME resolves against the cwd on every call and /cd
    // changes the cwd mid-session: patch and unregister must keep hitting the
    // directory registration wrote to, or the /cd patch no-ops and exit leaks
    // the record.
    //
    // 日本語
    // 相対パスの QWEN_HOME は呼び出しのたびに cwd 基準で解決され、/cd はセッション途中で cwd を変える: patch と unregister は
    // 登録時に書いたディレクトリを指し続けなければならない。さもないと /cd 時の patch が何もせず、終了時にレコードが残る。
    expect(await registered()).toBe(true);
    const originalPath = getSessionRecordPath();

    __setMockGlobalDir(path.join(tmpDir, 'moved-home'));

    await patchSessionRecord({ sessionId: 'moved' });

    // The patch reached the original record, not the moved resolution —
    // where nothing was created at all.
    // 日本語: patch は移動後の解決先（そこには何も作られていない）ではなく、元のレコードに届いた。
    expect((await readJson(originalPath))['sessionId']).toBe('moved');
    expect(await listLiveSessions()).toEqual([]);

    // Unregister likewise unlinks the original record via the captured
    // path, without consulting the moved resolution.
    // 日本語: unregister も同様に、保持していたパスで元のレコードを削除し、移動後の解決先は参照しない。
    await unregisterSession();
    await expectGone(originalPath);
  });

  // 【補足】パスに NUL 文字を含む書き込めないホームでも、例外ではなく registered: false を返す。
  it('reports failure instead of throwing when the home dir is unwritable', async () => {
    __setMockGlobalDir(path.join(tmpDir, 'nope', '\0invalid'));
    expect(await registered()).toBe(false);
  });
});

// 【補足】1 プロセスで複数セッションをホストする場合（デーモンが起動する `qwen --acp` 子プロセス）。
// slot: 'own' を指定すると、セッションごとに `<pid>-<8桁16進>.json` の独立したレコードを作り、戻り値の slot で以後指定する。
describe('registerSession — one process, several records', () => {
  const mint = (
    sessionId: string,
    cwd: string,
    extra: Partial<Parameters<typeof registerSession>[0]> = {},
  ) => registerSession({ sessionId, cwd, slot: 'own', ...extra });
  // 【補足】下の mintPair は戻り値を `as const` で長さ 2 の読み取り専用タプル型にしている（分割代入で first/second を受け取るため）。
  /** Mints `a` (/w/one), then `b` (/w/two). （`a`（/w/one）、続いて `b`（/w/two）を作る。） */
  const mintPair = async (extra?: Parameters<typeof mint>[2]) =>
    [
      await mint('a', '/w/one', extra),
      await mint('b', '/w/two', extra),
    ] as const;

  it('writes a record of its own per session, keyed by a minted slot', async () => {
    const [first, second] = await mintPair({ kind: 'serve' });

    expect(first.registered && second.registered).toBe(true);
    expect(first.slot).not.toBe(second.slot);
    expect(first.slot).toMatch(/^[0-9a-f]{8}$/);
    // Named by the writer's PID like every other record, so the sweep and
    // the namespace guards judge them exactly as they judge a shared one.
    // 日本語: 他のすべてのレコードと同じく書き手の PID で命名されるので、掃除や名前空間ガードは共有レコードと
    // まったく同じ基準で判断できる。
    const files = (await fs.readdir(getSessionRegistryDir())).sort();
    expect(files).toEqual(
      [
        `${process.pid}-${first.slot}.json`,
        `${process.pid}-${second.slot}.json`,
      ].sort(),
    );

    const live = await listLiveSessions();
    expect(live.map((record) => record.sessionId).sort()).toEqual(['a', 'b']);
    expect(live.every((record) => record.pid === process.pid)).toBe(true);
  });

  it('patches and removes one slot without touching its siblings', async () => {
    const [first, second] = await mintPair();

    expect(
      await patchSessionRecord({ ipcPath: '/tmp/shared.sock' }, first.slot),
    ).toBe(true);
    const afterPatch = await listLiveSessions();
    const ipcPathOf = (sessionId: string) =>
      afterPatch.find((record) => record.sessionId === sessionId)?.ipcPath;
    expect(ipcPathOf('a')).toBe('/tmp/shared.sock');
    // The sibling is a separate file: a patch that resolved the path by
    // PID alone would have rewritten whichever record it found first.
    // 日本語: 兄弟レコードは別ファイル: PID だけでパスを決める patch だったら、最初に見つけたレコードを書き換えていたはず。
    expect(ipcPathOf('b')).toBeUndefined();

    await unregisterSession(second.slot);
    expect(await liveIds()).toEqual(['a']);
  });

  it('reads back the record of the slot it is asked for', async () => {
    const [first, second] = await mintPair();

    expect((await readOwnSessionRecord(first.slot))?.sessionId).toBe('a');
    expect((await readOwnSessionRecord(second.slot))?.sessionId).toBe('b');
    // A slot this process never registered names no record, and must not
    // fall back to the PID-keyed path — that record belongs to whatever
    // else is running under this PID, not to the caller.
    // 日本語: このプロセスが登録していない slot はどのレコードも指さず、PID をキーにしたパスにフォールバックしてはならない —
    // そのレコードはこの PID で動いている他の何かのもので、呼び出し元のものではないから。
    expect(await readOwnSessionRecord('deadbeef')).toBeNull();
    expect(await patchSessionRecord({ sessionId: 'x' }, 'deadbeef')).toBe(
      false,
    );
    await expect(unregisterSession('deadbeef')).resolves.toBeUndefined();
    expect((await listLiveSessions()).length).toBe(2);
  });

  it('never resolves an unknown slot onto a live shared record', async () => {
    // The interesting arm of the rule above: with a shared record at this PID's
    // path, an unknown minted slot must still name nothing. Falling back would
    // let one session read, rewrite and unlink a record of whatever else runs
    // under this PID — invisible to the assertions above, which run with no
    // shared record on disk.
    //
    // 日本語
    // 上のルールの肝心な場合: この PID のパスに共有レコードがあっても、未知の slot は何も指してはならない。
    // フォールバックすると、あるセッションがこの PID で動く他の何かのレコードを読み、書き換え、削除できてしまう —
    // 共有レコードがディスクに無い状態で実行される上の検証では見えない問題。
    await registerSession({ sessionId: 'plain', cwd: '/w/plain' });
    expect(await liveIds()).toEqual(['plain']);

    expect(await readOwnSessionRecord('deadbeef')).toBeNull();
    expect(await patchSessionRecord({ sessionId: 'stolen' }, 'deadbeef')).toBe(
      false,
    );
    await unregisterSession('deadbeef');

    expect(await liveIds()).toEqual(['plain']);
  });

  it('keeps a minted record at its own filename when the session id is swapped', async () => {
    // The invariant the design rests on: `/clear` or a session load swaps the
    // id and the record follows by patch. A filename derived from the id (or
    // renamed on a patch) would strand every reader holding the old name.
    //
    // 日本語
    // 設計の前提となる不変条件: `/clear` やセッションのロードは ID を差し替え、レコードは patch で追従する。
    // ID から導出したファイル名（あるいは patch で名前を変える方式）だと、古い名前を持つすべての読み手が迷子になる。
    const own = await mint('before', '/w/hosted');
    const fileName = `${process.pid}-${own.slot}.json`;
    expect(await fs.readdir(getSessionRegistryDir())).toEqual([fileName]);

    expect(await patchSessionRecord({ sessionId: 'after' }, own.slot)).toBe(
      true,
    );

    expect(await fs.readdir(getSessionRegistryDir())).toEqual([fileName]);
    expect((await readOwnSessionRecord(own.slot))?.sessionId).toBe('after');
    expect((await listLiveSessions())[0]?.sessionId).toBe('after');
  });

  it('keeps the path of a record whose removal could not read it', async () => {
    // A minted path cannot be derived again, so forgetting it on a transient
    // read failure would leave a record this process can never name —
    // advertising a gone session until the PID dies. Every other exit has
    // established the path is not ours.
    //
    // 日本語
    // slot 付きのパスは再導出できないので、一時的な読み込み失敗でそれを忘れると、このプロセスが二度と指定できないレコードが残る —
    // PID が死ぬまで、終了済みのセッションを宣伝し続けることになる。他のすべての終了経路では、そのパスが自分のものではないと確定している。
    const own = await mint('hosted', '/w/hosted');
    const failing = vi
      .spyOn(fs, 'stat')
      .mockRejectedValueOnce(errno('EIO', 'EIO') as never);
    await unregisterSession(own.slot);
    failing.mockRestore();
    // Still there, and still addressable: the capture survived.
    // 日本語: まだ存在し、まだ指定できる: 保持していたパスは生き残った。
    expect(await liveIds()).toEqual(['hosted']);

    await unregisterSession(own.slot);
    expect(await listLiveSessions()).toEqual([]);
  });

  // 【補足】同じ PID の共有レコード（<pid>.json）と slot 付きレコードは互いに干渉しない。
  it('leaves the shared record alone, and is left alone by it', async () => {
    const own = await mint('hosted', '/w/hosted');
    const plain = await registerSession({
      sessionId: 'plain',
      cwd: '/w/plain',
    });
    // Asserted, not assumed: any of registration's refusal branches
    // hitting this call would leave the half of this test its name comes
    // from checking nothing at all.
    // 日本語: 前提にせず検証する: 登録の拒否分岐のどれかにこの呼び出しが当たると、このテストの名前の由来となる半分が何も検証しなくなる。
    expect(plain.registered).toBe(true);
    expect((await fs.readdir(getSessionRegistryDir())).sort()).toEqual(
      [OWN, `${process.pid}-${own.slot}.json`].sort(),
    );

    await unregisterSession();
    const live = await listLiveSessions();
    expect(live.map((record) => record.sessionId)).toEqual(['hosted']);
    expect(live[0]?.name).toBe(deriveSessionName('/w/hosted', 'hosted'));
    await unregisterSession(own.slot);
    expect(await listLiveSessions()).toEqual([]);
  });

  it('sweeps a minted record whose process is gone, and its temp files', async () => {
    // Same reaping the shared name gets: the filename says which PID to
    // check, and a suffix does not change that answer.
    // 日本語: 共有名と同じ回収処理: ファイル名がどの PID を確認すべきかを示し、サフィックスはその答えを変えない。
    // 【補足】書き込み途中の一時ファイル（.tmp、更新時刻を 1970 年にして十分古くしている）も一緒に掃除されることを確認する。
    const temp = await writeRaw(
      `${DEAD_PID}-a1b2c3d4.json.0123456789ab.tmp`,
      'partial',
    );
    await fs.utimes(temp, new Date(0), new Date(0));

    await expectUnlisted(
      `${DEAD_PID}-a1b2c3d4.json`,
      liveBody({ pid: DEAD_PID, startedAt: Date.now() }),
      'swept',
    );
    await expectGone(temp);
  });

  it('skips a minted record whose pid disagrees with its filename', async () => {
    // The suffix is the only new thing in the name; the PID in front of it
    // still has to match the record, or nothing can reason about it.
    // 日本語: 名前の中で新しいのはサフィックスだけ。その前の PID は引き続きレコードと一致しなければならない。
    // さもないと何も判断できない。
    await expectUnlisted(
      `${process.pid}-a1b2c3d4.json`,
      liveBody({ pid: process.pid + 1 }),
      'kept',
    );
  });
});

// 【補足】「決して例外を投げない」保証: ホームディレクトリが解決できなくても、すべての公開関数が reject せずに resolve する。
describe('never-throw guarantee', () => {
  it('every entry point resolves when the home directory cannot be resolved', async () => {
    // `os.homedir()` throws when HOME is unset and the passwd lookup fails
    // (some containers/CI images); `ps` has no catch, trusting the registry's
    // promise, so a rejection would go unhandled in exactly that environment.
    // 日本語: HOME が未設定で passwd の参照も失敗すると `os.homedir()` は例外を投げる（一部のコンテナ/CI イメージ）。
    // `ps` はレジストリの約束を信頼して catch を持たないので、まさにその環境で reject が未処理になってしまう。
    __setMockGlobalDir(null);

    await expect(listLiveSessions()).resolves.toEqual([]);
    // Resolves (never rejects); the patch did not apply, so it reports
    // false rather than the historical void.
    // 日本語: resolve する（reject しない）。patch は適用されなかったので、以前の void ではなく false を報告する。
    await expect(patchSessionRecord({ sessionId: 'new' })).resolves.toBe(false);
    await expect(register()).resolves.toMatchObject({ registered: false });
    await expect(unregisterSession()).resolves.toBeUndefined();
  });
});

// 【補足】patchSessionRecord(): 登録済みレコードの一部フィールドを更新する（/clear でのセッション ID 変更、/cd での cwd 変更、
// IPC ソケットパスの追記など。packages/core/src/config/config.ts などから呼ばれる）。
describe('patchSessionRecord', () => {
  it('updates a field without dropping the others', async () => {
    await register('old', { qwenVersion: '1.2.3' });
    const [before] = await listLiveSessions();

    await patchSessionRecord({ sessionId: 'new', name: 'renamed' });

    const [record] = await listLiveSessions();
    expect(record).toMatchObject({
      sessionId: 'new',
      name: 'renamed',
      cwd: '/w/app',
      qwenVersion: '1.2.3',
    });
    // Both production patch sites omit `startedAt`; a re-stamp would
    // reset the AGE column and the newest-first ordering on every
    // /clear and /cd.
    // 日本語: 本番の patch 呼び出し箇所はどちらも `startedAt` を省略している。打ち直すと、/clear や /cd のたびに
    // AGE 列と新しい順の並びがリセットされてしまう。
    expect(record.startedAt).toBe(before.startedAt);
  });

  it('reports true when the patch was written', async () => {
    await register('old');
    await expect(patchSessionRecord({ name: 'renamed' })).resolves.toBe(true);
  });

  it('reports false when the patch was skipped', async () => {
    // No registration: the missing-record skip must be observable, or a
    // caller with no later retry vehicle cannot tell it never landed.
    // 日本語: 登録なし: レコードが無いためのスキップは観測できなければならない。さもないと、後でリトライする手段を持たない
    // 呼び出し元は、書き込まれなかったことを知る術がない。
    await expect(patchSessionRecord({ name: 'renamed' })).resolves.toBe(false);
  });

  it('does not recreate a record once the session’s record is gone', async () => {
    // register + unregister leaves the directory but no record; only the
    // missing-record guard stands between a patch and a half-populated record
    // on disk. An empty listing is not enough: a patch-only record fails
    // validation and lists as nothing either way.
    //
    // 日本語
    // register + unregister はディレクトリを残すがレコードは残さない。patch とディスク上の「中途半端なレコード」の間に
    // 立ちはだかるのは、レコード欠如のガードだけ。一覧が空であるだけでは不十分: patch だけで作られたレコードは検証に失敗し、
    // どちらにせよ一覧には何も出ないため。
    await register('old');
    await unregisterSession();

    await patchSessionRecord({ sessionId: 'new' });

    expect(await listLiveSessions()).toEqual([]);
    await expectGone();
  });

  it('leaves a foreign record sitting at this pid’s path untouched', async () => {
    // `readRecord` does not check filename/contents agreement, so without
    // the pid guard a patch would merge into someone else's record and
    // write back something `listLiveSessions` will neither show nor sweep.
    //
    // 日本語
    // `readRecord` はファイル名と中身の一致を確認しないので、pid ガードが無いと patch は他人のレコードにマージし、
    // `listLiveSessions` が表示も掃除もしないものを書き戻してしまう。
    await register('s0');
    await expectForeignSurvives(theirs({ pid: process.pid + 1 }), () =>
      patchSessionRecord({ sessionId: 'mine' }),
    );
  });

  itLinux(
    'refuses to merge into a stale record left by a dead previous incarnation of this PID',
    async () => {
      // Session A died without unlinking (SIGKILL); PID P was recycled by
      // session B whose registration failed. B's patch passes the pid,
      // namespace and boot checks (same machine); only the start token proves
      // the record is not A's, else the merge grafts B's fields onto A's
      // startedAt/version/name and lists the chimera as live. (A foreign boot
      // prefix is refused by the machine-identity check instead.)
      //
      // 日本語
      // セッション A は削除せずに死んだ（SIGKILL）。PID P はセッション B に再利用されたが、B の登録は失敗した。
      // B の patch は pid・名前空間・ブートのチェックを通過する（同じマシン）。そのレコードが A のものではないと証明できるのは
      // 開始トークンだけ。さもないとマージは B のフィールドを A の startedAt/version/name に継ぎ足し、その「キメラ」を生きているものとして
      // 一覧に出してしまう。（別ブートのプレフィックスは、代わりにマシン識別のチェックで拒否される。）
      const bootId = readLocalBootId();
      expect(bootId).not.toBeNull();
      await register('s0');
      const filePath = await writeRaw(
        OWN,
        liveBody({ procStart: `${bootId}:1`, sessionId: 'incarnation-a' }),
      );

      await patchSessionRecord({ sessionId: 'incarnation-b' });

      expect(await readJson(filePath)).toMatchObject({
        sessionId: 'incarnation-a',
      });
    },
  );

  itLinux(
    "refuses to merge when this process's own start token is unreadable",
    async () => {
      // The merge path's mirror of the boot-id outage rule: in the fd-pressure
      // window these patches run in, our own token read can fail while a DEAD
      // previous incarnation's record holds the path. "Cannot compare" means
      // "not ours": the patch is skipped (a later /clear or /cd retries it)
      // instead of grafting onto the stale record and listing the chimera.
      //
      // 日本語
      // ブート ID 障害ルールのマージ経路版: これらの patch が走るファイルディスクリプタ逼迫の時間帯には、自分のトークンの読み込みが
      // 失敗する一方で、死んだ前世代のレコードがパスを占めていることがある。「比較できない」は「自分のものではない」を意味する:
      // 古いレコードに継ぎ足してキメラを一覧に出すのではなく、patch をスキップする（後の /clear や /cd で再試行される）。
      await register('s0');
      const before = await readJson();
      vi.spyOn(processLiveness, 'readProcStartToken').mockReturnValue(null);

      await patchSessionRecord({ sessionId: 'incarnation-b' });

      expect(await readJson()).toEqual(before);
    },
  );

  it('preserves the identity fields across the patch merge', async () => {
    // Both production patch sites run in ordinary use; a merge dropping
    // `procStart` degrades later liveness checks to a bare kill(pid, 0) (a
    // recycled PID resurrects the record), and a dropped `pidNs` hides the
    // session behind the namespace guard.
    //
    // 日本語
    // 本番の patch 呼び出し箇所はどちらも通常の利用で実行される。マージで `procStart` が落ちると、以後の生存チェックは
    // 単なる kill(pid, 0) に縮退し（再利用された PID がレコードを蘇らせる）、`pidNs` が落ちるとセッションは名前空間ガードの陰に隠れる。
    await register();
    const before = await readJson();
    if (process.platform === 'linux') {
      // Otherwise the procStart equality pin below is vacuous.
      // 日本語: そうでなければ、下の procStart の一致検証は意味をなさない（null 同士で常に一致してしまう）。
      expect(before['procStart']).not.toBeNull();
    }

    await patchSessionRecord({ sessionId: 'new', cwd: '/w/b' });

    const after = await readJson();
    expect(after['procStart']).toBe(before['procStart']);
    expect(after['pidNs']).toBe(before['pidNs']);
    expect(after['pid']).toBe(process.pid);
  });

  it('still patches a record written without a start token', async () => {
    // Tokenless platforms must keep working through the pid comparison —
    // the guard only fires when BOTH sides have a token to compare.
    // 日本語: トークンの無いプラットフォームでも pid の比較で動き続けなければならない — ガードが働くのは「両方」に比較できるトークンがあるときだけ。
    await register('s0');
    await writeRaw(OWN, liveBody());

    await patchSessionRecord({ sessionId: 'new' });

    const [record] = await listLiveSessions();
    expect(record.sessionId).toBe('new');
  });

  itLinux(
    'refuses to merge into a boot-prefixed record while the local boot id is unreadable',
    async () => {
      // "Cannot compare" must not become "is ours" on a write path: the record
      // may belong to another machine sharing the home. A writer with an
      // unreadable boot id writes a TOKENLESS record, so refusing boot-prefixed
      // ones costs nothing.
      //
      // 日本語
      // 書き込み経路で「比較できない」を「自分のもの」にしてはならない: そのレコードはホームを共有する別マシンのものかもしれない。
      // ブート ID を読めない書き手が書くのはトークン「なし」のレコードなので、ブートのプレフィックス付きのものを拒否しても失うものは無い。
      await register('s0');
      vi.spyOn(processLiveness, 'readLocalBootId').mockReturnValue(null);
      // Also pin the token read to the planted record's token: left real, the
      // stale-incarnation guard would refuse the merge on its own (a foreign
      // boot prefix never equals our real token) and shadow the rule under
      // test.
      //
      // 日本語
      // トークンの読み込みも、仕込んだレコードのトークンに固定する: 本物のままだと、前世代レコードのガードが単独でマージを拒否してしまい
      // （別ブートのプレフィックスは本物のトークンと決して一致しない）、テスト対象のルールを覆い隠してしまう。
      vi.spyOn(processLiveness, 'readProcStartToken').mockReturnValue(
        'not-this-boot:1',
      );
      await expectForeignSurvives(otherBoot(), () =>
        patchSessionRecord({ sessionId: 'mine' }),
      );
    },
  );

  itLinux(
    'still patches a tokenless record while the local boot id is unreadable',
    async () => {
      // The other half of the outage rule: without a boot id to compare,
      // only TOKENLESS records are accepted — and they still are.
      // 日本語: 障害ルールのもう半分: 比較するブート ID が無い間は、トークンの「無い」レコードだけが受け入れられる — そしてそれは引き続き受け入れられる。
      vi.spyOn(processLiveness, 'readLocalBootId').mockReturnValue(null);
      await register('s0');
      await writeRaw(OWN, liveBody());

      await patchSessionRecord({ sessionId: 'new' });

      expect((await readJson())['sessionId']).toBe('new');
    },
  );

  itPosix('keeps the record at 0600 across a patch', async () => {
    await register();
    await patchSessionRecord({ sessionId: 'new' });
    expect((await fs.stat(getSessionRecordPath())).mode & 0o777).toBe(0o600);
  });

  itPosix(
    'replaces a symlinked record instead of patching through it',
    async () => {
      // Mirror of the registration symlink test: the patch path is
      // written on every /clear and /cd, so a dropped `noFollow` would
      // redirect those writes through a pre-planted link just the same.
      // 日本語: 登録時のシンボリックリンクのテストと対になるもの: patch 経路は /clear と /cd のたびに書き込まれるので、`noFollow` が落ちると
      // それらの書き込みも同様に、事前に置かれたリンク経由で誘導されてしまう。
      await register();
      const outside = path.join(tmpDir, 'outside.json');
      await fs.writeFile(
        outside,
        JSON.stringify(liveBody({ sessionId: 'outside' })),
      );
      await fs.rm(getSessionRecordPath());
      await fs.symlink(outside, getSessionRecordPath());

      await patchSessionRecord({ sessionId: 'patched' });

      expect((await readJson(outside))['sessionId']).toBe('outside');
      expect((await fs.lstat(getSessionRecordPath())).isSymbolicLink()).toBe(
        false,
      );
      const [record] = await listLiveSessions();
      expect(record?.sessionId).toBe('patched');
    },
  );
});

// 【補足】unregisterSession(): 終了時に自分のレコードを削除する。他人のレコード（同じパスにある別名前空間・別マシンのもの）は消さない。
describe('unregisterSession', () => {
  it('removes the record', async () => {
    await register();
    await unregisterSession();
    expect(await listLiveSessions()).toEqual([]);
  });

  it('removes only this process’s record, leaving siblings intact', async () => {
    // Plant a live sibling: a broadened deletion ("also clean up stale
    // records on exit") would wipe it too, and registration is one-shot
    // — the victim would stay invisible in `ps` for its whole lifetime.
    // 日本語: 生きている兄弟レコードを仕込む: 削除範囲を広げる変更（「終了時に古いレコードも掃除する」）があるとそれも消してしまい、
    // 登録は 1 回きりなので、被害者は生涯 `ps` から見えなくなる。
    await writeRaw(
      `${process.ppid}.json`,
      liveBody({
        pid: process.ppid,
        sessionId: 's-sibling',
        startedAt: Date.now(),
      }),
    );
    await register();

    await unregisterSession();

    await expectGone();
    expect(await liveIds()).toEqual(['s-sibling']);
  });

  it('leaves a foreign-identity record at its path alone', async () => {
    // The path is keyed by PID alone: the record sitting there may
    // belong to a live session in another namespace that shares the
    // number. Unlinking it would hide that session until it restarts.
    // 日本語: パスは PID だけをキーにしている: そこにあるレコードは、同じ番号を共有する別の名前空間の生きたセッションのものかもしれない。
    // 削除すると、そのセッションが再起動するまで見えなくなってしまう。
    await register('s0');
    await expectForeignSurvives(theirs({ pidNs: 1 }), () =>
      unregisterSession(),
    );
  });

  itLinux(
    'leaves a record from another machine’s boot at its path alone',
    async () => {
      // Mirror of the register-side pin: the boot prefix is the ONLY identity
      // separating two machines sharing one home (the initial namespace inode
      // is a kernel constant), so exit must not unlink the other machine's live
      // record on a PID collision.
      //
      // 日本語
      // 登録側の検証と対になるもの: ブートのプレフィックスは 1 つのホームを共有する 2 台のマシンを区別する「唯一の」識別子
      // （初期名前空間の inode はカーネル定数）なので、終了時に PID が衝突しても別マシンの生きたレコードを削除してはならない。
      expect(readLocalBootId()).not.toBeNull();
      await register('s0');
      await expectForeignSurvives(otherBoot(), () => unregisterSession());
    },
  );

  it("unlinks a corrupt record at this process's own path", async () => {
    // A write torn by a crash at OUR path cannot belong to anyone else,
    // and exit is the only reclaimer: listLiveSessions never deletes
    // what it cannot parse.
    // 日本語: 「自分の」パスでクラッシュにより途中で切れた書き込みは他人のものではありえず、回収できるのは終了時だけ:
    // listLiveSessions は解析できないものを決して削除しないため。
    await register();
    await writeRaw(OWN, 'not json at all');

    await unregisterSession();

    await expectGone();
  });

  itLinux(
    'leaves a boot-prefixed record alone on exit while the local boot id is unreadable',
    async () => {
      // Exit is an UNLINK path, so the outage rule applies: "cannot compare"
      // means "not ours", as the record may be another machine's on a PID
      // collision. The unregister path has no stale-incarnation guard to shadow
      // the rule.
      //
      // 日本語
      // 終了は「削除（unlink）」経路なので障害ルールが適用される: 「比較できない」は「自分のものではない」を意味する。
      // PID が衝突した別マシンのレコードかもしれないため。unregister 経路には、このルールを覆い隠す前世代レコードのガードは無い。
      vi.spyOn(processLiveness, 'readLocalBootId').mockReturnValue(null);
      await expectForeignSurvives(otherBoot(), () => unregisterSession());
    },
  );

  it('leaves a record alone on exit when its read fails transiently', async () => {
    // The file is intact and only momentarily unreadable (EMFILE, EIO,
    // NFS ESTALE) — it may be a foreign live record on a PID collision,
    // so exit must not unlink it on the strength of a read failure.
    // 日本語: ファイルは無傷で、一時的に読めないだけ（EMFILE、EIO、NFS ESTALE）— PID が衝突した他人の生きたレコードかもしれないので、
    // 読み込み失敗を根拠に終了時に削除してはならない。
    await register();
    const before = await readJson();
    vi.spyOn(fs, 'readFile').mockRejectedValueOnce(
      errno('stale file handle', 'ESTALE'),
    );

    await unregisterSession();

    expect(await readJson()).toEqual(before);
  });

  it('is a no-op when nothing was registered', async () => {
    await expect(unregisterSession()).resolves.toBeUndefined();
  });
});

// 【補足】listLiveSessions(): レジストリディレクトリを列挙して、生きているセッションのレコードだけを返す。
// 列挙のついでに「確実に死んでいる」と証明できたレコードだけを掃除（sweep）し、判断できないもの・他人のものは残す。
describe('listLiveSessions', () => {
  const deadRecordPath = () =>
    path.join(getSessionRegistryDir(), `${DEAD_PID}.json`);

  it('returns an empty list when the registry does not exist', async () => {
    expect(await listLiveSessions()).toEqual([]);
  });

  it('resolves to an empty list when readdir itself fails', async () => {
    // EACCES (a root-owned sessions/ left by a containerized run) or
    // ESTALE/EIO on a degraded shared home must read as "no peers",
    // never as a rejection — `ps` awaits this with no catch.
    // 日本語: EACCES（コンテナ実行が残した root 所有の sessions/）や、劣化した共有ホームでの ESTALE/EIO は「相手なし」として読まれなければならず、
    // 決して reject してはならない — `ps` はこれを catch なしで await している。
    await writeRaw(OWN, liveBody());
    vi.spyOn(fs, 'readdir').mockRejectedValueOnce(
      errno('permission denied', 'EACCES'),
    );

    await expect(listLiveSessions()).resolves.toEqual([]);
  });

  it('sweeps a record whose process is gone', async () => {
    await expectUnlisted(
      `${DEAD_PID}.json`,
      liveBody({
        pid: DEAD_PID,
        sessionId: 's-dead',
        cwd: '/w/app',
        name: 'app-aa',
        startedAt: Date.now(),
      }),
      'swept',
    );
  });

  itLinux('treats a recycled PID as stale', async () => {
    // Our PID is alive, but the recorded token belongs to a different process
    // on THIS boot, so the record describes a gone session. (A foreign boot
    // prefix would model another machine: skipped, not swept.)
    // 日本語: 自分の PID は生きているが、記録されたトークンは「この」ブートの別プロセスのものなので、レコードは終了済みのセッションを表している。
    // （別ブートのプレフィックスなら別マシンを表すことになり、掃除ではなくスキップされる。）
    const bootId = readLocalBootId();
    expect(bootId).not.toBeNull();
    await expectUnlisted(
      OWN,
      liveBody({
        procStart: `${bootId}:1`,
        sessionId: 's-recycled',
        cwd: '/w/app',
        name: 'app-aa',
        startedAt: Date.now(),
      }),
      'swept',
    );
  });

  it('does not unlink a record replaced between the liveness verdict and the sweep', async () => {
    // Session A died uncleanly and the sweep judges its record dead. Before the
    // unlink, the recycled PID's registration passes matchesLocalIdentity
    // against the stale record and renames its fresh record onto the path; the
    // sweep must not delete a record it never judged, or that session stays
    // invisible to `ps` for life.
    //
    // 日本語
    // セッション A は異常終了し、掃除処理はそのレコードを死んでいると判定する。削除の前に、再利用された PID の登録が古いレコードに対して
    // matchesLocalIdentity を通過し、新しいレコードをそのパスへ rename で置く。掃除処理は自分が判定していないレコードを削除してはならない。
    // さもないとそのセッションは生涯 `ps` から見えない。
    // 【補足】再現手順:
    // 1. readFile をスパイし、DEAD_PID のレコードの 2 回目の読み込み（判定後の再読み込み）で rereadGate を待たせる。
    // 2. listLiveSessions() を開始し、vi.waitFor で 2 回目の読み込みに到達するまで待つ。
    // 3. その隙に同じパスへ別セッション（recycled-b）のレコードを書く。
    // 4. ゲートを開け、掃除がそのファイルを消さない（expectKept）ことを確認する。
    // `let releaseReread!:` の `!` は「後で必ず代入される」ことを TS に伝える明確な代入アサーション（definite assignment assertion）。
    await writeRaw(
      `${DEAD_PID}.json`,
      liveBody({ pid: DEAD_PID, sessionId: 'stale-a', startedAt: 5 }),
    );

    const realReadFile = fs.readFile;
    let readsOfRecord = 0;
    let releaseReread!: () => void;
    const rereadGate = new Promise<void>((resolve) => {
      releaseReread = resolve;
    });
    vi.spyOn(fs, 'readFile').mockImplementation((async (filePath: unknown) => {
      if (String(filePath).endsWith(`${DEAD_PID}.json`)) {
        readsOfRecord += 1;
        // Hold the sweep at the RE-READ (the snapshot read is the
        // first hit) so the replacement lands in the exact window
        // between the verdict and the re-read.
        // 日本語: 掃除を「再読み込み」で止める（スナップショットの読み込みが 1 回目）。そうすれば置き換えは、判定と再読み込みの間の
        // まさにその隙間に入る。
        if (readsOfRecord === 2) await rereadGate;
      }
      return realReadFile(filePath as string, 'utf8');
    }) as unknown as typeof fs.readFile);

    const listing = listLiveSessions();
    await vi.waitFor(() => expect(readsOfRecord).toBe(2));

    await writeRaw(
      `${DEAD_PID}.json`,
      liveBody({ pid: DEAD_PID, sessionId: 'recycled-b', startedAt: 6 }),
    );
    releaseReread();

    expect(await listing).toEqual([]);
    await expectKept(deadRecordPath());
  });

  it("still lists live records when a sweep's unlink fails", async () => {
    // The sweep's unlink can fail (EACCES, ESTALE) while the rest of
    // the enumeration succeeds; one undeletable dead record must not
    // reject the promise or hide the live sessions.
    // 日本語: 掃除の unlink は失敗しうる（EACCES、ESTALE）が、列挙の残りは成功する。削除できない死んだレコードが 1 つあっても、
    // Promise を reject したり生きたセッションを隠したりしてはならない。
    await writeRaw(
      `${DEAD_PID}.json`,
      liveBody({ pid: DEAD_PID, sessionId: 's-dead', startedAt: 1 }),
    );
    await writeRaw(OWN, liveBody({ sessionId: 's-live', startedAt: 2 }));
    vi.spyOn(fs, 'unlink').mockRejectedValueOnce(
      errno('permission denied', 'EACCES'),
    );

    expect(await liveIds()).toEqual(['s-live']);
    // The failed unlink leaves the dead record for the next sweep.
    // 日本語: 失敗した unlink は、死んだレコードを次回の掃除に残す。
    await expectKept(deadRecordPath());
  });

  it('neither lists nor sweeps a record from a different PID namespace, even a dead one', async () => {
    // PID numbers do not resolve across the namespace boundary: kill(pid, 0)
    // here reports ESRCH for a process alive there, and a "matching" starttime
    // can be an unrelated process. Wrong-side liveness is worse than none, so
    // the record is left for a reader on the writer's side, even if its PID
    // looks dead here.
    //
    // 日本語
    // PID 番号は名前空間の境界をまたいで解決できない: ここでの kill(pid, 0) は向こう側で生きているプロセスにも ESRCH を報告し、
    // 開始時刻が「一致」しても無関係なプロセスかもしれない。間違った側での生存判定は判定しないより悪いので、PID がこちらでは死んでいるように見えても、
    // レコードは書き手側の読み手に任せて残す。
    await expectUnlisted(
      `${DEAD_PID}.json`,
      liveBody({ pid: DEAD_PID, pidNs: 1 }),
      'kept',
    );
  });

  it('does not list a foreign-namespace record under a live PID', async () => {
    // The sharp end of the guard: without it this record passes plain
    // liveness (the PID is us) and is listed as our session.
    // 日本語: ガードの肝心な場面: ガードが無いとこのレコードは単純な生存チェックを通過し（PID は自分自身）、自分のセッションとして一覧に出てしまう。
    await expectUnlisted(OWN, liveBody({ pidNs: 1 }), 'kept');
  });

  itLinux(
    'neither lists nor sweeps a record from another machine’s boot',
    async () => {
      // Every Linux machine has the same initial-namespace inode, so only the
      // boot prefix separates two machines sharing one home. The PID is dead on
      // this side, so without the guard the sweep unlinks a live session's
      // record on the other machine.
      //
      // 日本語
      // どの Linux マシンも初期名前空間の inode は同じなので、1 つのホームを共有する 2 台のマシンを区別するのはブートのプレフィックスだけ。
      // こちら側では PID が死んでいるので、ガードが無いと掃除処理が別マシンの生きたセッションのレコードを削除してしまう。
      expect(readLocalBootId()).not.toBeNull();
      await expectUnlisted(
        `${DEAD_PID}.json`,
        liveBody({ pid: DEAD_PID, procStart: 'not-this-boot:1' }),
        'kept',
      );
    },
  );

  itLinux(
    'leaves every boot-prefixed record alone while the local boot id is unreadable',
    async () => {
      // The guard must not be disabled by OUR outage: else the foreign record
      // falls through to `isSameProcess`, which degrades to bare liveness in
      // the same outage, and the sweep unlinks another machine's live record.
      // Tokenless records keep listing: the outage degrades the boot check, not
      // the registry.
      //
      // 日本語
      // 「自分の」障害でガードが無効になってはならない: そうなると他人のレコードは `isSameProcess` に流れ、それは同じ障害下で
      // 単純な生存チェックに縮退し、掃除処理が別マシンの生きたレコードを削除してしまう。
      // トークンの無いレコードは引き続き一覧に出る: 障害で縮退するのはブートのチェックであって、レジストリではない。
      vi.spyOn(processLiveness, 'readLocalBootId').mockReturnValue(null);
      const foreign = await writeRaw(
        `${DEAD_PID}.json`,
        liveBody({ pid: DEAD_PID, procStart: 'not-this-boot:1' }),
      );
      await writeRaw(OWN, liveBody());

      expect(await liveIds()).toEqual(['s']);
      await expectKept(foreign);
    },
  );

  // 【補足】登録の書き込みは「一時ファイルに書いて rename」の原子的書き込み（atomic write）。途中で死ぬと .tmp が残るので、
  // 十分古い（ここでは 6 分前）孤立した一時ファイルだけを掃除し、新しいもの（書き込み中かもしれない）は残す。
  it('sweeps registration temp files orphaned by a crashed write', async () => {
    // A writer that dies between the temp write and the rename leaves
    // the temp behind; nothing else ever removes it.
    // 日本語: 一時ファイルの書き込みと rename の間で死んだ書き手は一時ファイルを残し、他には誰もそれを削除しない。
    const orphan = await writeRaw(`${OWN}.0123456789ab.tmp`, '{}');
    const stale = new Date(Date.now() - 6 * 60 * 1000);
    await fs.utimes(orphan, stale, stale);

    // A fresh temp may belong to a writer mid-rename — the age check
    // must spare it.
    // 日本語: 新しい一時ファイルは rename 途中の書き手のものかもしれない — 経過時間のチェックでそれを見逃さなければならない。
    const fresh = await writeRaw(`${OWN}.fedcba987654.tmp`, '{}');

    await listLiveSessions();

    await expectGone(orphan);
    await expectKept(fresh);
  });

  it('ignores near-misses of the minted <pid>-<8 hex>.json shape', async () => {
    // The suffix widened the grammar the sweep unlinks through, so the filter's
    // "matched exactly" claim needs near-misses of the NEW shape too. Each is a
    // name a backup tool, another build or a shared home could drop here; all
    // name a dead PID, so accepting one would list a phantom and delete a file
    // this code never wrote.
    //
    // 日本語
    // サフィックスの導入で、掃除処理が削除対象とする名前の文法が広がった。よって「完全一致したものだけ」というフィルタの主張には、
    // 「新しい」形のニアミス（惜しい不一致）も検証が必要。どれもバックアップツール、別のビルド、共有ホームがここに置きうる名前で、
    // すべて死んだ PID を指すので、1 つでも受け入れれば幻のセッションを一覧に出し、このコードが書いていないファイルを削除してしまう。
    const nearMisses = [
      `${DEAD_PID}-a1b2c3d.json`, // seven hex, not eight （16 進が 7 桁で 8 桁ではない）
      `${DEAD_PID}-a1b2c3d4e.json`, // nine （9 桁）
      `${DEAD_PID}-A1B2C3D4.json`, // uppercase （大文字になっている）
      `${DEAD_PID}-a1b2c3g4.json`, // 'g' is not hex （g は 16 進ではない）
      `${DEAD_PID}-notes.json`, // words （単語）
      `${DEAD_PID}-a1b2c3d4-e5f6a7b8.json`, // two suffixes （サフィックスが 2 つ）
      `${DEAD_PID}_a1b2c3d4.json`, // underscore, not dash （ダッシュではなくアンダースコア）
    ];
    for (const name of nearMisses) {
      await writeRaw(name, liveBody({ pid: DEAD_PID }));
    }

    expect(await listLiveSessions()).toEqual([]);
    expect((await fs.readdir(getSessionRegistryDir())).sort()).toEqual(
      [...nearMisses].sort(),
    );
  });

  /** A schema-1 record body for `pid` that skips `liveBody`'s defaults. （`pid` 用のスキーマ 1 のレコード本体。`liveBody` のデフォルト値を使わない。） */
  const bareRecord = (pid: number, over: Record<string, unknown> = {}) => ({
    schemaVersion: 1,
    pid,
    sessionId: 's',
    cwd: '/w',
    name: 'n',
    startedAt: 1,
    ...over,
  });

  // 【補足】`<pid>.json` の形でないファイル（ゼロ埋めの 007.json も含む）は読まず、一覧にも出さず、削除もしない。
  it('ignores files that are not <pid>.json', async () => {
    await writeRaw('2026-planning-notes.json', { hello: 'world' });
    await writeRaw('notes.txt', 'nope');
    await writeRaw('007.json', bareRecord(7));

    expect(await listLiveSessions()).toEqual([]);
    // Critically, none of them were deleted.
    // 日本語: 肝心なのは、どれも削除されていないこと。
    const remaining = await fs.readdir(getSessionRegistryDir());
    expect(remaining.sort()).toEqual([
      '007.json',
      '2026-planning-notes.json',
      'notes.txt',
    ]);
  });

  it('ignores a record whose zero-padded filename parses to its pid', async () => {
    // The agreement check parses the pid from the filename; without a
    // canonical-form rule `007` parses to 7, and a name this code never wrote
    // passes the guard meant to reject it and reaches the sweep's unlink. Linux
    // masks this (its pidNs is never null), so the namespace read is spied to
    // the value other platforms return and the filename grammar decides.
    //
    // 日本語
    // 一致チェックはファイル名から pid を解析する。正規形のルールが無いと `007` は 7 と解析され、このコードが書いていない名前が、
    // それを拒否するためのガードを通過して掃除の unlink に到達してしまう。Linux ではこれが隠れる（pidNs が null にならない）ので、
    // 名前空間の読み込みを他プラットフォームが返す値（null）にスパイで固定し、ファイル名の文法だけで判定させる。
    vi.spyOn(processLiveness, 'readPidNamespaceId').mockReturnValue(null);
    // Live PID arm: the phantom is listed as a live session. Dead PID
    // arm: the sweep unlinks a file this code never wrote.
    // 日本語: 生きた PID の場合: 幻のセッションが生きたセッションとして一覧に出てしまう。死んだ PID の場合: 掃除がこのコードの書いていないファイルを削除してしまう。
    const alive = await writeRaw(`0${OWN}`, liveBody({ pidNs: null }));
    const dead = await writeRaw(
      `0${DEAD_PID}.json`,
      liveBody({ pid: DEAD_PID, pidNs: null }),
    );

    expect(await listLiveSessions()).toEqual([]);
    await expectKept(alive);
    await expectKept(dead);
  });

  // 【補足】fs.stat のスパイ（ファイル冒頭の vi.mock）を有効にして、実際に開いた（stat した）ファイルが自分の <pid>.json だけであることを確認する。
  it('never opens a file that is not named <pid>.json', async () => {
    await writeRaw('2026-planning-notes.json', { hello: 'world' });
    await writeRaw('notes.txt', 'nope');
    // Anchored at both ends, with the dot escaped: `session-2026.json`
    // defeats a regex missing its `^`, `12.json.bak` one missing its `$`,
    // and `12xjson` one whose `.` is a wildcard.
    // 日本語: 両端を固定し、ドットをエスケープした正規表現であること: `session-2026.json` は `^` の無い正規表現を、
    // `12.json.bak` は `$` の無いものを、`12xjson` は `.` がワイルドカードになっているものを、それぞれ突破する。
    await writeRaw('session-2026.json', { hello: 'world' });
    await writeRaw('12.json.bak', { hello: 'world' });
    await writeRaw('12xjson', { hello: 'world' });
    await writeRaw(OWN, liveBody());

    statCalls.length = 0;
    recordStatCalls = true;
    try {
      expect(await listLiveSessions()).toEqual([liveBody()]);
    } finally {
      recordStatCalls = false;
    }

    expect(statCalls).toEqual([OWN]);
  });

  // 【補足】中身の pid とファイル名の PID が一致しないレコードは一覧に出さず、消しもしない（誰のものか判断できないため）。
  it('skips a record whose pid disagrees with its filename', async () => {
    await expectUnlisted(OWN, bareRecord(process.pid + 1), 'kept');
  });

  // 【補足】壊れた JSON、未来のスキーマ、型の不正なフィールドを持つレコードは、一覧に出さず削除もしない
  // （新しいビルドの生きたセッションのレコードかもしれないため）。
  it('skips malformed and future-schema records without deleting them', async () => {
    await writeRaw('11.json', 'not json at all');
    await writeRaw(
      '12.json',
      bareRecord(12, { schemaVersion: SESSION_REGISTRY_SCHEMA_VERSION + 1 }),
    );
    await writeRaw('13.json', bareRecord(13, { name: 42 }));

    expect(await listLiveSessions()).toEqual([]);
    expect((await fs.readdir(getSessionRegistryDir())).sort()).toEqual([
      '11.json',
      '12.json',
      '13.json',
    ]);
  });

  it('returns a well-formed record verbatim', async () => {
    // The control for every rejection case below, and the only assertion
    // that pins the exact field set a reader gets back.
    // 日本語: 下のすべての拒否ケースの対照群であり、読み手が受け取るフィールドの正確な集合を固定する唯一の検証。
    await writeRaw(OWN, liveBody());
    expect(await listLiveSessions()).toEqual([liveBody()]);
  });

  it('drops unknown fields rather than passing them on', async () => {
    // Without the drop, arbitrary keys from a hand-planted <pid>.json
    // would ride the typed record into `ps --json` output — and be
    // re-persisted permanently by patchSessionRecord's merge.
    // 日本語: 除去しないと、手で置かれた <pid>.json の任意のキーが型付きのレコードに乗って `ps --json` の出力に紛れ込み —
    // さらに patchSessionRecord のマージで恒久的に書き戻されてしまう。
    await writeRaw(OWN, { ...liveBody(), extraField: 'x' });
    expect(await listLiveSessions()).toEqual([liveBody()]);
  });

  it('nulls optional fields of the wrong type rather than passing them on', async () => {
    // A numeric `procStart` handed to `isSameProcess` would never equal the
    // string token it reads back, so a live session would be swept; a
    // numeric `qwenVersion` would reach every consumer typed as a string.
    // 日本語: 数値の `procStart` を `isSameProcess` に渡すと、読み戻した文字列トークンと決して一致しないので生きたセッションが掃除されてしまう。
    // 数値の `qwenVersion` は、文字列型と想定するすべての利用側に届いてしまう。
    await writeRaw(OWN, liveBody({ procStart: 12345, qwenVersion: 7 }));
    expect(await listLiveSessions()).toEqual([liveBody()]);
  });

  it('keeps a kind it has never heard of, as its writer wrote it', async () => {
    // Forward compatibility: a newer build may register a kind this one
    // does not know, and replacing it with a guess would lose the one
    // thing the record actually says about itself.
    // 日本語: 前方互換性: 新しいビルドはこのビルドが知らない種類を登録するかもしれない。推測で置き換えると、
    // レコードが自分自身について語っている唯一の情報を失ってしまう。
    await writeRaw(OWN, liveBody({ kind: 'relay-2' }));
    expect((await listLiveSessions())[0]?.kind).toBe('relay-2');
  });

  // 【補足】kind が不正な形（文字列でない、空、大文字、17 文字以上、パスのような形）なら、そのフィールドだけ捨ててレコードは使う。
  it.each([
    ['not a string', 42],
    ['empty', ''],
    ['uppercase', 'Serve'],
    ['over sixteen characters', 'a'.repeat(17)],
    ['shaped like a path', '../../etc'],
  ])(
    'drops a kind that is %s, rather than passing it on',
    async (_what, kind) => {
      // Dropped, not defaulted: absent has a meaning of its own, and
      // `describeSessionKind` is the single place that decides how it reads.
      // A record is otherwise usable, so the field goes and the record stays.
      //
      // 日本語
      // デフォルト値で埋めるのではなく除去する: 「無い」こと自体に意味があり、それをどう表示するかを決めるのは `describeSessionKind` の 1 か所だけ。
      // レコードはそれ以外は使えるので、フィールドを捨ててレコードは残す。
      await writeRaw(OWN, liveBody({ kind }));
      expect(await listLiveSessions()).toEqual([liveBody()]);
    },
  );

  // 【補足】必須フィールドの型が不正なレコードは一覧に出さず、掃除もしない（kind と違ってレコード自体が使えないため）。
  it.each([
    ['a string schemaVersion', { schemaVersion: '1' }],
    ['no schemaVersion at all', { schemaVersion: undefined }],
    ['a string pid', { pid: String(process.pid) }],
    ['a non-string sessionId', { sessionId: 42 }],
    ['a non-string cwd', { cwd: null }],
    ['a non-string name', { name: 42 }],
    ['a string startedAt', { startedAt: '5' }],
  ])(
    'skips a record with %s, and never sweeps it',
    async (_what, over: Record<string, unknown>) => {
      await expectUnlisted(OWN, liveBody(over), 'kept');
    },
  );

  it('skips a record whose startedAt is not finite', async () => {
    // JSON has no Infinity literal, but 1e999 parses to one — and an
    // Infinity `startedAt` sorts every real session below it forever.
    // 日本語: JSON に Infinity のリテラルは無いが、1e999 を解析すると Infinity になる — そして Infinity の `startedAt` は、
    // 本物のセッションをすべて永久にその下に並べてしまう。
    await expectUnlisted(
      OWN,
      JSON.stringify(liveBody()).replace('"startedAt":5', '"startedAt":1e999'),
      'kept',
    );
  });

  it('never sweeps 0.json, which no real process can own', async () => {
    // `0.json` clears the filename regex and agrees with its own contents,
    // so only the `pid <= 0` check stops `process.kill(0, 0)` — a
    // whole-process-group signal — from deciding a stranger's file's fate.
    //
    // 日本語
    // `0.json` はファイル名の正規表現を通過し、中身とも一致するので、`process.kill(0, 0)`（プロセスグループ全体へのシグナル）が
    // 他人のファイルの運命を決めるのを止められるのは `pid <= 0` のチェックだけ。
    await expectUnlisted('0.json', liveBody({ pid: 0 }), 'kept');
  });

  // 【補足】64 KiB を超える大きなレコードは解析しない（巨大ファイルによるメモリ・CPU 消費の防止）。
  it('refuses to parse a record larger than 64 KiB', async () => {
    await expectUnlisted(
      OWN,
      liveBody({ cwd: `/w/${'x'.repeat(70_000)}` }),
      'kept',
    );
  });

  // 【補足】startedAt の新しい順（降順）に並ぶ。
  it('sorts newest first', async () => {
    await register('s-self');
    await patchSessionRecord({ startedAt: 1000 });
    await writeRaw(
      `${process.ppid}.json`,
      liveBody({
        pid: process.ppid,
        sessionId: 's-parent',
        cwd: '/w/other',
        name: 'other-bb',
        startedAt: 2000,
      }),
    );

    expect(await liveIds()).toEqual(['s-parent', 's-self']);
  });
});

// 【補足】readOwnSessionRecord(): 自プロセス（または指定 slot）のレコードを読み戻す。ピア間メッセージング
// （packages/core/src/ipc/peer-send.ts）が自分の受信箱アドレス（ipcPath）やトークンを確認するのに使う。
// patchSessionRecord と同じ所有者確認（pid・開始トークン）を行い、自分のものと確認できなければ null を返す。
describe('readOwnSessionRecord', () => {
  it('is null before this process registers', async () => {
    expect(await readOwnSessionRecord()).toBeNull();
  });

  it("returns this process's record, including a patched ipcPath", async () => {
    await register();
    await patchSessionRecord({ ipcPath: '/tmp/self.sock' });
    expect(await readOwnSessionRecord()).toMatchObject({
      pid: process.pid,
      sessionId: 's1',
      cwd: '/w/app',
      ipcPath: '/tmp/self.sock',
    });
  });

  // 【補足】受信箱のトークン（ipcToken）はアドレスと一緒に保存され、undefined で patch すると両方ともキーごと消える。
  it('round-trips the inbox token beside the address, dropping both on clear', async () => {
    await register();
    await patchSessionRecord({ ipcPath: '/tmp/self.sock', ipcToken: 'tok-1' });
    expect(await readOwnSessionRecord()).toMatchObject({
      ipcPath: '/tmp/self.sock',
      ipcToken: 'tok-1',
    });

    await patchSessionRecord({ ipcPath: undefined, ipcToken: undefined });
    const cleared = await readOwnSessionRecord();
    expect(cleared).not.toBeNull();
    expect(cleared).not.toHaveProperty('ipcPath');
    expect(cleared).not.toHaveProperty('ipcToken');
  });

  it("is null for a foreign record sitting at this pid's path", async () => {
    // Same guard patchSessionRecord applies: a record whose pid does not
    // match this process is not ours to read back, whatever its filename.
    // 日本語: patchSessionRecord と同じガード: pid がこのプロセスと一致しないレコードは、ファイル名が何であれ自分が読み戻すものではない。
    await register('s0');
    await writeRaw(OWN, theirs({ pid: process.pid + 1 }));
    expect(await readOwnSessionRecord()).toBeNull();
  });

  itLinux(
    'is null for a stale record left by a dead previous incarnation of this PID',
    async () => {
      const bootId = readLocalBootId();
      expect(bootId).not.toBeNull();
      await register('s0');
      await writeRaw(
        OWN,
        liveBody({ procStart: `${bootId}:1`, sessionId: 'incarnation-a' }),
      );
      expect(await readOwnSessionRecord()).toBeNull();
    },
  );

  itLinux(
    "is null when this process's own start token is unreadable",
    async () => {
      await register('s0');
      vi.spyOn(processLiveness, 'readProcStartToken').mockReturnValue(null);
      expect(await readOwnSessionRecord()).toBeNull();
    },
  );

  it('still reads a record written without a start token', async () => {
    await register('s0');
    await writeRaw(OWN, liveBody({ sessionId: 'tokenless' }));
    expect(await readOwnSessionRecord()).toMatchObject({
      sessionId: 'tokenless',
    });
  });

  it('never throws when the home directory is unavailable', async () => {
    __setMockGlobalDir(null);
    await expect(readOwnSessionRecord()).resolves.toBeNull();
  });
});
