/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: session-pr-service.ts の単体テスト。
// session-pr-service.ts は「セッション ↔ GitHub PR の紐付け（binding）」を `<sessionId>.pr.json` サイドカーに保存する。
// 書き込み元は複数ある: シェルツール（packages/core/src/tools/shell.ts が `gh pr create` 実行を検出して紐付け）、
// HTTP API（packages/cli/src/serve/routes/session.ts）、定期的な状態更新（session-pr-refresh.ts）、
// トランスクリプトからの後追い紐付け（session-pr-backfill.ts）、アーカイブ時の移動（sessionService.ts）。
// そのため次の観点を重点的にテストしている:
// 1. 読み込み時の厳格な検証（1 件でも不正なら全体を null =「信用できない」扱い）と書き込み時の拒否
// 2. プロセス内キュー + プロセス間ファイルロック（proper-lockfile）による直列化。並行書き込みで紐付けが消えないこと
// 3. 上限（SESSION_PR_LIST_LIMIT = 10 件）超過時、由来（source）の権威順位
//    （worktree > create > 由来なし > review）が低いものから、同順位なら古いものから追い出すこと
// 4. 状態（open/merged 等）・役割（role）・由来の引き継ぎルール（同じ PR のときだけ引き継ぐ）
// 5. シェルコマンド文字列から `gh pr create` 実行と GH_* 認証情報を見抜くパーサ
// 実ファイルシステムの一時ディレクトリを使い、readFile だけを差し替え可能なスパイにしている。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import lockfile from 'proper-lockfile';
import {
  SESSION_PR_LIST_LIMIT,
  SESSION_PR_URL_MAX_LENGTH,
  commandRunsGhPrCreate,
  ghPrCreateInlineEnv,
  mergeSessionPrLists,
  moveSessionPrSidecar,
  readSessionPrs,
  readSessionPrsDetailed,
  replaceSessionPrs,
  toSessionPrInfo,
  updateSessionPrStates,
  upsertSessionPr,
  upsertSessionPrs,
  writeSessionPrs,
  type SessionPr,
  type SessionPrRole,
  type SessionPrState,
} from './session-pr-service.js';

// 【補足】vi.hoisted() は vi.mock() のファクトリより先に評価される変数を作る仕組み。
// vi.mock() はファイル先頭に巻き上げ（hoist）られて import より先に実行されるため、通常の変数は参照できない。
const fsMocks = vi.hoisted(() => ({
  readFile: vi.fn<typeof import('node:fs/promises').readFile>(),
}));

// 【補足】node:fs/promises をモック化するが、readFile は本物の実装をそのまま呼ぶスパイにしておく。
// 普段は実ファイルを読み、特定のテスト（「読み込みと書き込みの間にファイルが消える」競合の再現）でだけ
// mockImplementationOnce で 1 回分の挙動を差し替えるため。
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  fsMocks.readFile.mockImplementation(actual.readFile);
  return { ...actual, readFile: fsMocks.readFile };
});

// 【補足】テスト用の PR エントリを番号から作るファクトリ。createdAt は固定値なので、
// 「再紐付けで createdAt が更新されたか」を固定値との比較で判定できる。
const entry = (number: number): SessionPr => ({
  number,
  url: `https://github.com/owner/repo/pull/${number}`,
  createdAt: '2026-08-20T00:00:00.000Z',
});

let tmpDir: string;
let filePath: string;

// 【補足】テストごとに新しい一時ディレクトリとサイドカーパスを用意し、readFile スパイの呼び出し記録をリセットする。
beforeEach(async () => {
  fsMocks.readFile.mockClear();
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'session-pr-test-'));
  filePath = path.join(tmpDir, 'test.pr.json');
});

afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
});

// 【補足】toSessionPrInfo(): 保存形式の SessionPr から、API（ワイヤー）で返す形への変換を検証する。
describe('toSessionPrInfo', () => {
  const base: SessionPr = {
    number: 7,
    url: 'https://github.com/o/r/pull/7',
    createdAt: '2026-08-20T00:00:00.000Z',
  };

  // 【補足】由来（source）を API 応答にも含めることで、利用側が「レビューしただけの PR」を除外できるようにする。
  it('forwards the binding provenance so consumers can exclude review bindings', () => {
    const review: SessionPr = { ...base, source: 'review' };
    expect(toSessionPrInfo(review)).toEqual({
      number: 7,
      url: 'https://github.com/o/r/pull/7',
      source: 'review',
    });
    const created: SessionPr = { ...base, source: 'create' };
    expect(toSessionPrInfo(created).source).toBe('create');
  });

  // 【補足】createdAt や未設定の任意フィールドは API 応答に含めない。
  it('projects only wire fields, dropping createdAt and absent optionals', () => {
    expect(toSessionPrInfo(base)).toEqual({
      number: 7,
      url: 'https://github.com/o/r/pull/7',
    });
  });
});

// 【補足】updateSessionPrStates の第 2 引数（ReadonlyMap<number, U>）から値の型 U を取り出す型レベルの計算。
// `extends ... infer U ? U : never` は条件型（conditional type）で、Java にはない「型から型を抽出する」TS の機能。
// 関数の内部型を export せずにテストで使うための工夫。
type StateUpdate =
  Parameters<typeof updateSessionPrStates>[1] extends ReadonlyMap<
    number,
    infer U
  >
    ? U
    : never;

/**
 * A bind candidate for PR `number`; the url defaults to `entry(number).url`.
 * The extra shape is what BOTH upserts accept: the single-bind null role
 * clear is exercised through upsertSessionPr directly, not this helper.
 *
 * 日本語
 * PR `number` の紐付け候補を作る。url は省略時 `entry(number).url`。
 * extra の形は「両方の」upsert（upsertSessionPr / upsertSessionPrs）が受け付けるもの。
 * 単一紐付け（upsertSessionPr）だけが持つ `role: null`（役割のクリア）は、このヘルパーではなく
 * upsertSessionPr を直接呼んで検証する。
 */
const cand = (
  number: number,
  extra: Partial<Parameters<typeof upsertSessionPr>[1]> & {
    role?: SessionPrRole;
  } = {},
) => ({ number, url: entry(number).url, ...extra });
// 【補足】以下はテストを短く書くための小さなヘルパー群:
// bind=1 件紐付け、seed=サイドカーを直接書いて初期状態を作る、read=検証付き読み込み、readRaw=生のファイル内容、
// numbers=PR 番号だけの配列にする、sleep=指定ミリ秒待つ（ロック待ちの確認用）、update=状態の一括更新。
const bind = (...args: Parameters<typeof cand>) =>
  upsertSessionPr(filePath, cand(...args));
/** `https://github.com/<repo>/pull/<number>`. （`https://github.com/<repo>/pull/<number>` 形式の URL を作る。） */
const pull = (repo: string, number: number) =>
  `https://github.com/${repo}/pull/${number}`;
const seed = (...prs: SessionPr[]) => writeSessionPrs(filePath, prs);
const read = () => readSessionPrs(filePath);
const readRaw = () => fs.readFile(filePath, 'utf-8');
const numbers = (prs: readonly SessionPr[] | null | undefined) =>
  prs?.map((p) => p.number);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** An `updateSessionPrStates` map entry `[number, { url, state }]`. （`updateSessionPrStates` に渡す Map の 1 要素 `[number, { url, state }]` を作る。） */
const stamp = (
  number: number,
  state: SessionPrState,
  url = entry(number).url,
): [number, StateUpdate] => [number, { url, state }];
const update = (...states: Array<[number, StateUpdate]>) =>
  updateSessionPrStates(filePath, new Map(states));
/** A full list of `entry(1)` .. `entry(SESSION_PR_LIST_LIMIT)`. （`entry(1)` 〜 `entry(SESSION_PR_LIST_LIMIT)` の上限いっぱいのリスト。） */
const fullList = () =>
  Array.from({ length: SESSION_PR_LIST_LIMIT }, (_, i) => entry(i + 1));
/** `head`, then enough `review` entries numbered from `from` to fill the cap. （先頭に `head`、続いて `from` 番から始まる `review` 由来のエントリを上限まで詰めたリスト。） */
const headThenReviews = (head: SessionPr, from: number): SessionPr[] => [
  head,
  ...Array.from({ length: SESSION_PR_LIST_LIMIT - 1 }, (_, i) => ({
    ...entry(i + from),
    source: 'review' as const,
  })),
];
/** Asserts the sidecar's bytes are unchanged by `action`. （`action` の実行前後でサイドカーのバイト列が変わっていないことを検証する。） */
async function expectUntouched(action: () => Promise<void>) {
  const before = await readRaw();
  await action();
  expect(await readRaw()).toBe(before);
}

// 【補足】書き込み→読み込みの往復と、親ディレクトリの自動作成を確認する。
describe('writeSessionPrs / readSessionPrs', () => {
  it('round-trips a PR list', async () => {
    const prs = [entry(9517), entry(9519)];
    await writeSessionPrs(filePath, prs);
    expect(await read()).toEqual(prs);
  });

  it('creates missing parent directories on write', async () => {
    const nested = path.join(tmpDir, 'a', 'b', 'test.pr.json');
    await writeSessionPrs(nested, [entry(1)]);
    expect(await readSessionPrs(nested)).toEqual([entry(1)]);
  });
});

// 【補足】読み込み時の検証。null は「ファイルが無い、または中身を信用できない」を意味し、
// 呼び出し側はそれを「紐付けなし」とは区別できる（readSessionPrsDetailed の status で詳細が分かる）。
describe('readSessionPrs', () => {
  it('returns null when the file does not exist', async () => {
    expect(await read()).toBeNull();
  });

  // 【補足】R9-B2 はレビュー指摘の識別子と思われる（【推測】）。
  it('reads a well-formed empty list as an authoritative clear (R9-B2)', async () => {
    // replaceSessionPrs's explicit empty plan writes {prs: []}; that clear
    // must read back as "no bindings" (ok/[]), NOT as corruption — an
    // invalid verdict would degrade authoritative snapshots to permanent
    // partial and shadow the observed unbind.
    //
    // 日本語
    // replaceSessionPrs の明示的な空プランは {prs: []} を書く。このクリアは「紐付けなし」(ok/[]) として
    // 読み戻されなければならず、破損扱いしてはいけない — invalid と判定すると、権威ある（確定した）スナップショットが
    // 恒久的に partial（部分的）に格下げされ、観測された紐付け解除が覆い隠されてしまう。
    await writeSessionPrs(filePath, []);
    expect(await read()).toEqual([]);
    expect(await readSessionPrsDetailed(filePath)).toEqual({
      status: 'ok',
      prs: [],
    });
  });

  it('returns null for invalid JSON', async () => {
    await fs.writeFile(filePath, '{not json', 'utf-8');
    expect(await read()).toBeNull();
  });

  // 【補足】不正なサイドカーの表形式テスト。旧形式（配列でない単一オブジェクト）、url 欠落、番号が整数でない/0 以下、
  // http(s) 以外の URL（javascript: は UI でリンクにされると XSS になる）、制御文字入り URL（改行で表示を偽装できる）、
  // 2048 文字超の URL、createdAt 欠落。いずれもファイル全体を null として扱う。
  it.each([
    ['bare object (legacy single shape)', entry(1)],
    ['entry missing url', { prs: [{ number: 1, createdAt: 'x' }] }],
    ['entry non-integer number', { prs: [{ ...entry(1), number: 1.5 }] }],
    ['entry non-positive number', { prs: [entry(0)] }],
    [
      'entry non-http url',
      { prs: [{ ...entry(1), url: 'javascript:alert(1)' }] },
    ],
    [
      'entry url with a control character',
      { prs: [{ ...entry(1), url: 'https://github.com/o/r/pull/1\nforged' }] },
    ],
    [
      'entry url over 2048 characters',
      { prs: [{ ...entry(1), url: `https://github.com/${'a'.repeat(2048)}` }] },
    ],
    ['entry missing createdAt', { prs: [{ number: 1, url: entry(1).url }] }],
  ])('returns null for a malformed sidecar: %s', async (_label, value) => {
    await fs.writeFile(filePath, JSON.stringify(value), 'utf-8');
    expect(await read()).toBeNull();
  });

  // 【補足】中断シグナル（AbortSignal）が既に中断済みなら、その abort の理由（reason）オブジェクトそのもので reject する。
  // 呼び出し側が「キャンセルされた」ことを自分の渡した reason で判別できるようにするため。
  it('propagates the caller abort reason', async () => {
    const controller = new AbortController();
    const reason = new Error('pr sidecar read cancelled');
    controller.abort(reason);

    await expect(
      readSessionPrs(filePath, { signal: controller.signal }),
    ).rejects.toBe(reason);
  });
});

// 【補足】upsertSessionPr(): PR を 1 件紐付ける（既にあれば更新）。並行制御・上限・由来の扱いを検証する。
describe('upsertSessionPr', () => {
  /** Binds 42 while a foreign holder has the lock; `release` lets it land. （別のロック保持者がいる間に 42 を紐付ける。`release` で保持者が解放すると書き込みが進む。） */
  // 【補足】手順: (1) bind(42) を開始 (2) 60ms 待ってもまだ完了していない＝ロック待ちであることを確認
  // (3) whileHeld でロック中の状態を追加検証 (4) release でロックを解放 (5) 書き込み結果が expected になることを確認。
  async function expectBindWaitsFor(
    release: () => Promise<void>,
    expected: number[],
    whileHeld = () => {},
  ) {
    let resolved = false;
    const pending = bind(42).then((prs) => {
      resolved = true;
      return prs;
    });
    await sleep(60);
    expect(resolved).toBe(false);
    whileHeld();
    await release();
    expect(numbers(await pending)).toEqual(expected);
  }

  // 【補足】紐付けは追記順（最後が最新）で並ぶ。
  it('appends bindings in binding order', async () => {
    await bind(100);
    expect(numbers(await bind(101))).toEqual([100, 101]);
  });

  // 【補足】同じ PR（URL のクエリ文字列違いは同一 PR とみなす）を再紐付けすると、末尾（最新）に移動し createdAt も新しくなる。
  it('re-binding the same PR refreshes it and moves it to latest', async () => {
    await seed(entry(100), entry(101));
    const prs = await bind(100, {
      url: 'https://github.com/owner/repo/pull/100?updated=1',
    });
    // Same PR, query-string variant: state carries over, but a re-bind is a
    // fresh binding (latest slot, new createdAt): the backfill cap planner
    // needs that to tell a concurrent re-bind from an untouched snapshot entry.
    //
    // 日本語
    // 同じ PR のクエリ文字列違い: 状態は引き継がれるが、再紐付けは新しい紐付け（最新位置、新しい createdAt）として扱う。
    // 後追い紐付け（backfill）の上限計画処理が、並行して行われた再紐付けと、手つかずのスナップショット内エントリとを
    // 見分けるためにそれが必要。
    expect(numbers(prs)).toEqual([101, 100]);
    expect(prs[1]?.url).toContain('updated=1');
    expect(prs[1]?.createdAt).not.toBe(entry(100).createdAt);
  });

  // 【補足】番号が同じでもリポジトリが違えば別の PR。古いエントリを置き換えて末尾に移動する。
  it('re-binding the same number to another repo moves it to latest', async () => {
    await bind(100);
    await bind(101);
    const prs = await bind(100, { url: pull('other/repo', 100) });
    expect(numbers(prs)).toEqual([101, 100]);
  });

  // 【補足】上限を 2 件超えて紐付けると、最も古い 2 件（1 と 2）が追い出される。
  it('caps the list at SESSION_PR_LIST_LIMIT, dropping the oldest', async () => {
    for (let i = 1; i <= SESSION_PR_LIST_LIMIT + 2; i++) await bind(i);
    const prs = await read();
    expect(prs).toHaveLength(SESSION_PR_LIST_LIMIT);
    expect(prs?.[0]?.number).toBe(3);
    expect(prs?.[SESSION_PR_LIST_LIMIT - 1]?.number).toBe(
      SESSION_PR_LIST_LIMIT + 2,
    );
  });

  // 【補足】URL が違う再紐付けでは、候補が指定した由来（review）がそのまま保存されることを確認する。
  it('stamps the candidate source on a different-URL re-bind', async () => {
    // The same number in another repository is another PR: no known entry
    // matches, so an explicit `review` must persist as such instead of
    // losing to the absent entry's higher pre-provenance rank.
    //
    // 日本語
    // 別リポジトリの同じ番号は別の PR: 既知のどのエントリとも一致しないので、明示された `review` はそのまま保存されなければならない。
    // （由来が記録される前の）存在しないエントリの方が順位が高いという理由で負けてはいけない。
    await seed({ ...entry(5), url: pull('repo-a/r', 5), source: 'create' });
    const prs = await bind(5, { url: pull('repo-b/r', 5), source: 'review' });
    expect(prs).toHaveLength(1);
    expect(prs[0]).toMatchObject({
      url: pull('repo-b/r', 5),
      source: 'review',
    });
  });

  it('caps by provenance authority like the batch writer', async () => {
    // Every writer caps the same way: a GitDialog create on a full list must
    // evict the oldest REVIEWED entry, never the created binding at the head.
    //
    // 日本語
    // すべての書き込み経路は同じ方法で上限処理する: 満杯のリストに GitDialog から create されたときは、
    // 最も古い「レビュー由来」のエントリを追い出さなければならず、先頭にある create 由来の紐付けは決して追い出さない。
    // 【補足】結果: 先頭の 1（create）は残り、review の 2 が追い出されて末尾に 11 が入る。
    const seeded = headThenReviews({ ...entry(1), source: 'create' }, 2);
    await seed(...seeded);
    const prs = await bind(11, { source: 'create' });
    expect(numbers(prs)).toEqual([1, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    expect(prs[0]).toEqual(seeded[0]);
    expect(await read()).toEqual(prs);
  });

  it('waits for a foreign file-lock holder before mutating', async () => {
    // The lock must reach ACROSS processes: a writer holding the sidecar's
    // proper-lockfile lock (daemon sweep vs. binding session child, either way)
    // delays the mutation until release instead of interleaving with it.
    //
    // 日本語
    // ロックは「プロセスをまたいで」効かなければならない: サイドカーの proper-lockfile ロックを保持している書き込み側
    // （デーモンの定期更新処理でも、紐付けを行うセッション子プロセスでも）がいる間は、変更は割り込まずに解放まで待つ。
    // 【補足】ここではテスト自身が lockfile.lock() で「別プロセスの保持者」の役を演じている。
    await bind(41);
    const release = await lockfile.lock(filePath, { retries: 0 });
    await expectBindWaitsFor(release, [41, 42]);
  });

  it('persists a binding when a foreign holder unlinks the sidecar before releasing', async () => {
    // Regression: a holder whose mutation wrote nothing unlinked the empty file
    // the lock had materialized; an acquisition that resolved the realpath
    // before retrying failed ENOENT and lost the queued binding. The lock is
    // path-based now: the file need not exist when the lock lands.
    //
    // 日本語
    // 回帰テスト: 何も書かなかった保持者が、ロックによって作られた空ファイルを削除（unlink）していた。
    // リトライ前に realpath を解決していた取得処理は ENOENT で失敗し、待っていた紐付けを失っていた。
    // 現在のロックはパスベースなので、ロックを取る時点でファイルが存在しなくてもよい。
    // 【補足】結果は [42] だけになる（41 は保持者側が消したファイルと一緒に失われた想定）。
    await bind(41);
    const release = await lockfile.lock(filePath, { retries: 0 });
    const pending = bind(42);
    await sleep(30);
    await fs.unlink(filePath);
    await release();
    const prs = await pending;
    expect(numbers(prs)).toEqual([42]);
    expect(await read()).toEqual(prs);
  });

  it('locks an absent sidecar without materializing it', async () => {
    // The holder locks the canonical path (where a realpath-resolving holder's
    // lock lands too). While the mutation waits no empty file may appear: a
    // session that never binds must not accumulate stray sidecars, and a
    // concurrent reader must see "no bindings", not an empty file.
    //
    // 日本語
    // 保持者は正規化された（canonical）パスをロックする（realpath を解決する保持者のロックもそこに作られる）。
    // 変更が待っている間に空ファイルが現れてはならない: PR を一度も紐付けないセッションに不要なサイドカーが溜まってはならず、
    // 並行する読み手は空ファイルではなく「紐付けなし」を見なければならないため。
    // 【補足】macOS では tmpdir が /var → /private/var のシンボリックリンクなので、realpath で正規パスを作っている。
    const canonical = path.join(
      await fs.realpath(tmpDir),
      path.basename(filePath),
    );
    const release = await lockfile.lock(canonical, {
      realpath: false,
      retries: 0,
    });
    await expectBindWaitsFor(release, [42], () =>
      expect(existsSync(filePath)).toBe(false),
    );
  });

  it('serializes concurrent upserts so no binding is dropped', async () => {
    // Without the per-path queue, interleaved read-modify-write cycles let a
    // later writer overwrite an earlier binding (read [] → read [] → write [A]
    // → write [B]).
    //
    // 日本語
    // パスごとのキューが無いと、読み込み→変更→書き込みのサイクルが交互に進み、後の書き込みが先の紐付けを上書きしてしまう
    // （[] を読む → [] を読む → [A] を書く → [B] を書く）。
    await Promise.all([bind(100), bind(101), bind(102)]);
    expect(numbers(await read())).toEqual([100, 101, 102]);
  });

  it('rejects an over-long URL at the write boundary', async () => {
    // The read side rejects the WHOLE list on one invalid entry, so a poisoned
    // write would erase every earlier binding from the badge and the refresh
    // sweep; the write boundary must decline it.
    //
    // 日本語
    // 読み込み側は不正なエントリが 1 件でもあるとリスト「全体」を拒否する。そのため不正な書き込みが 1 件通ると、
    // それ以前のすべての紐付けがバッジ表示や更新処理から消えてしまう。書き込みの境界で拒否しなければならない。
    // 【補足】拒否された場合は既存リスト（[41]）がそのまま返り、後続の紐付け（43）も正常に動く。
    await bind(41);
    const poisoned = await bind(42, {
      url: `https://github.com/owner/repo/pull/${'9'.repeat(
        SESSION_PR_URL_MAX_LENGTH,
      )}`,
    });
    expect(numbers(poisoned)).toEqual([41]);
    await bind(43);
    expect(numbers(await read())).toEqual([41, 43]);
  });

  // 【補足】ESC（\u001b）などの制御文字を含む URL も同様に書き込み時点で拒否する（端末表示の偽装防止）。
  it('rejects a control-character URL at the write boundary', async () => {
    await bind(51);
    const poisoned = await bind(52, {
      url: 'https://github.com/owner/repo/pull/52\u001b[forged',
    });
    expect(numbers(poisoned)).toEqual([51]);
    expect(await read()).not.toBeNull();
  });

  it('lets an explicitly supplied source win over the persisted one', async () => {
    // Backfill binds transcript-mentioned PRs as reviews (authority 0); a
    // later explicit bind of the same number must upgrade the provenance —
    // the persisted source survives only a re-bind that does not name one.
    //
    // 日本語
    // 後追い紐付け（backfill）は、トランスクリプトで言及された PR をレビュー（権威 0）として紐付ける。
    // 後で同じ番号を明示的に紐付けたときは由来を格上げしなければならない — 保存済みの由来が残るのは、
    // 由来を指定しない再紐付けのときだけ。
    await seed({ ...entry(10), source: 'review' });
    const prs = await bind(10, { state: 'open', source: 'create' });
    expect(prs[0]?.source).toBe('create');
    expect((await read())?.[0]?.source).toBe('create');
  });

  it('never downgrades the persisted provenance on a weaker explicit source', async () => {
    // The worktree convention binding names the PR the session exists for;
    // a client-driven metadata re-bind stamping 'create' must not drop it
    // into the rank the tail cap evicts first.
    //
    // 日本語
    // ワークツリーの命名規約による紐付けは、そのセッションが存在する理由となる PR を指す。
    // クライアント主導のメタデータ再紐付けが 'create' を付けても、それを上限処理で最初に追い出される順位に落としてはならない。
    // 【補足】つまり明示指定でも由来は「格上げのみ」で、格下げはしない（worktree(3) > create(2)）。
    await seed({ ...entry(42), source: 'worktree' });
    const prs = await bind(42, { state: 'open', source: 'create' });
    expect(prs[0]?.source).toBe('worktree');
    expect((await read())?.[0]?.source).toBe('worktree');
  });

  it('re-bind of the same PR moves it to latest with a fresh createdAt', async () => {
    // A re-bind is a fresh binding (latest slot, new createdAt): the backfill
    // cap planner needs that to tell a concurrent re-bind from an untouched
    // snapshot entry. State-only refreshes (updateSessionPrStates) keep order.
    //
    // 日本語
    // 再紐付けは新しい紐付け（最新位置、新しい createdAt）。後追い紐付けの上限計画処理が、並行した再紐付けと
    // 手つかずのスナップショット内エントリを見分けるために必要。状態のみの更新（updateSessionPrStates）は順序を保つ。
    await seed({ ...entry(100), state: 'open' }, entry(101));
    const prs = await bind(100, { state: 'merged' });
    expect(numbers(prs)).toEqual([101, 100]);
    expect(prs[1]?.state).toBe('merged');
    expect(prs[1]?.createdAt).not.toBe(entry(100).createdAt);
    expect(await read()).toEqual(prs);
  });
});

// 【補足】I/O 失敗時の挙動。呼び出し元に失敗が伝わること、未処理の Promise 拒否（unhandledRejection）が漏れないこと、
// キューが詰まらないことを確認する。Node.js では誰も catch しない reject があるとプロセス警告/異常終了の原因になる。
describe('upsertSessionPr failure handling', () => {
  it('surfaces the failure to the caller without leaking an unhandled rejection', async () => {
    // The queue cleanup chain derives from the upsert promise; a derived
    // finally/catch would reject unhandled on every sidecar I/O failure even
    // though callers await the returned promise.
    //
    // 日本語
    // キューの後片付けチェーンは upsert の Promise から派生している。派生した finally/catch の作り方を誤ると、
    // 呼び出し側が返り値の Promise を await していても、サイドカー I/O が失敗するたびに未処理の拒否が発生してしまう。
    const unhandled: unknown[] = [];
    const onUnhandledRejection = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandledRejection);
    try {
      // filePath does not exist and its would-be parent path component is a
      // regular file once created below, so both the read (ENOTDIR) and any
      // mkdir/write fail.
      //
      // 日本語
      // filePath はまだ存在せず、下で作成した時点でその「親になるはずのパス要素」が通常ファイルになるので、
      // 読み込み（ENOTDIR）も mkdir/書き込みもすべて失敗する。
      await fs.writeFile(filePath, 'blocker', 'utf-8');
      const blockedPath = path.join(filePath, 'nested.pr.json');
      await expect(upsertSessionPr(blockedPath, cand(1))).rejects.toThrow();
      // Give the rejection a turn to be reported as unhandled if the
      // cleanup chain does not absorb it.
      // 日本語: クリーンアップチェーンが拒否を吸収していなければ、未処理として報告されるよう 1 ターン待つ。
      await sleep(20);
      expect(unhandled).toHaveLength(0);
      // A failed predecessor must not wedge the queue: a retry of the same
      // (still blocked) path gets its own rejection instead of hanging behind
      // the dead predecessor, and other paths keep working.
      //
      // 日本語
      // 失敗した前の処理がキューを詰まらせてはならない: 同じ（まだ失敗する）パスへのリトライは、死んだ前の処理の後ろで
      // 止まり続けるのではなく自分自身の拒否を受け取り、他のパスは引き続き動作する。
      await expect(upsertSessionPr(blockedPath, cand(2))).rejects.toThrow();
      const recovered = path.join(tmpDir, 'recovered.pr.json');
      await expect(upsertSessionPr(recovered, cand(3))).resolves.toHaveLength(
        1,
      );
    } finally {
      process.off('unhandledRejection', onUnhandledRejection);
    }
  });
});

// 【補足】PR の状態（open / merged / closed など）の保存と引き継ぎを検証する。
describe('upsertSessionPr state', () => {
  it('persists an explicit state', async () => {
    const prs = await bind(100, { state: 'open' });
    expect(prs[0]?.state).toBe('open');
    expect(await read()).toEqual(prs);
  });

  // 【補足】状態を指定しない再紐付けでは、既知の状態を保持する。
  it('preserves the known state on a stateless re-bind', async () => {
    await bind(100, { state: 'merged' });
    const prs = await bind(100);
    expect(prs).toHaveLength(1);
    expect(prs[0]?.state).toBe('merged');
  });

  it('does not inherit state across a URL change', async () => {
    // The same number in another repository is another PR: inheriting the
    // previous entry's terminal 'merged' would poison the new binding
    // permanently — the sweep never re-queries merged entries.
    //
    // 日本語
    // 別リポジトリの同じ番号は別の PR: 前のエントリの終端状態 'merged' を引き継ぐと、新しい紐付けが恒久的に汚染される —
    // 定期更新処理は merged のエントリを二度と問い合わせないため。
    await seed({ ...entry(5), state: 'merged' });
    const prs = await bind(5, { url: pull('other/repo', 5) });
    expect(prs).toHaveLength(1);
    expect(prs[0]?.url).toBe(pull('other/repo', 5));
    expect(prs[0]?.state).toBeUndefined();
    expect((await read())?.[0]?.state).toBeUndefined();
  });
});

// 【補足】役割（role: review / verify / fix）は、そのセッションが PR に対して担う仕事を表し、
// 役割ごとに通知を振り分ける機能で使われる。設定・保持・クリアのルールを検証する。
describe('binding roles', () => {
  it('sets, preserves, and clears the role through upsertSessionPr', async () => {
    await bind(100, { role: 'fix' });
    expect((await read())?.[0]?.role).toBe('fix');
    // An omitted role preserves the known one (a rename or state refresh
    // must not silently untype the binding).
    // 日本語: 役割を省略すると既知の役割を保持する（名前変更や状態更新で紐付けの役割が黙って消えてはならない）。
    await bind(100, { state: 'open' });
    expect((await read())?.[0]?.role).toBe('fix');
    // null is the explicit clear.
    // 日本語: null は明示的なクリア。
    await upsertSessionPr(filePath, {
      number: 100,
      url: entry(100).url,
      role: null,
    });
    expect((await read())?.[0]?.role).toBeUndefined();
  });

  // 【補足】URL が変わる（別 PR になる）と役割も引き継がない。
  it('does not inherit the role across a URL change', async () => {
    await seed({ ...entry(5), role: 'review' });
    const prs = await bind(5, { url: pull('other/repo', 5) });
    expect(prs[0]?.role).toBeUndefined();
  });

  // 【補足】決められた語彙（review/verify/fix）以外の役割は書き込みを拒否し、既存のリストをそのまま返す。
  // `as never` は型チェックを回避して、不正値を実行時に渡すためのキャスト。
  it('declines an entry whose role is outside the closed vocabulary', async () => {
    await seed(entry(5));
    const before = await read();
    const prs = await upsertSessionPr(filePath, {
      number: 5,
      url: entry(5).url,
      role: 'triage' as never,
    });
    expect(prs).toEqual(before);
  });

  // 【補足】読み込み時も未知の役割があれば「紐付けなし」ではなく「invalid（信用できない）」と報告する。
  it('reads a sidecar with an unknown role as invalid, not unbound', async () => {
    await fs.writeFile(
      filePath,
      JSON.stringify({
        prs: [{ ...entry(5), role: 'triage' }],
      }),
    );
    expect(await readSessionPrsDetailed(filePath)).toEqual({
      status: 'invalid',
    });
  });

  // 【補足】一括版 upsertSessionPrs（後追い紐付けなどが使う）は、役割が未設定のエントリにだけ役割を付ける。
  it('upsertSessionPrs stamps a role only where none exists', async () => {
    // A fresh command-position binding carries its role.
    // 日本語: 新しいコマンド位置からの紐付けは役割を持つ。
    await upsertSessionPrs(filePath, [
      { number: 100, url: entry(100).url, role: 'review' },
    ]);
    expect((await read())?.[0]?.role).toBe('review');
    // A later re-offer (another /review, or a verify of the same PR) never
    // overwrites the persisted role — an explicit metadata-route role
    // outranks every backfill.
    //
    // 日本語
    // 後の再提示（別の /review や、同じ PR の verify）は保存済みの役割を決して上書きしない —
    // メタデータルートで明示された役割はどの後追い紐付けよりも優先されるため。
    await upsertSessionPrs(filePath, [
      { number: 100, url: entry(100).url, role: 'verify' },
    ]);
    expect((await read())?.[0]?.role).toBe('review');
    // An untyped entry is stamped by the first offer that carries a role.
    // 日本語: 役割の無いエントリには、役割を持つ最初の提示がその役割を付ける。
    await upsertSessionPrs(filePath, [{ number: 101, url: entry(101).url }]);
    await upsertSessionPrs(filePath, [
      { number: 101, url: entry(101).url, role: 'verify' },
    ]);
    expect((await read())?.find((pr) => pr.number === 101)?.role).toBe(
      'verify',
    );
  });

  // 【補足】mergeSessionPrLists(): 2 つのリスト（アクティブ側とアーカイブ側に分かれたサイドカーなど）を統合する。
  it('mergeSessionPrLists lets the newer half win, preserving an explicit clear', () => {
    // A missing role on the newer half can be an explicit `role: null`
    // clear, not a pre-role binding: resurrecting the older role would
    // re-enable instructions the operator removed (split-sidecar restore).
    //
    // 日本語
    // 新しい方に役割が無いのは、役割導入前の紐付けではなく、明示的な `role: null` のクリアかもしれない。
    // 古い方の役割を復活させると、運用者が削除した指示が再び有効になってしまう（分割サイドカーの復元時）。
    const older: SessionPr = {
      ...entry(5),
      createdAt: '2026-08-01T00:00:00.000Z',
      role: 'fix',
    };
    const newer: SessionPr = {
      ...entry(5),
      createdAt: '2026-08-02T00:00:00.000Z',
    };
    expect(mergeSessionPrLists([older], [newer])[0]?.role).toBeUndefined();
    expect(mergeSessionPrLists([newer], [older])[0]?.role).toBeUndefined();
    // A newer role still wins over an older one.
    // 日本語: 新しい方の役割は、引き続き古い方の役割より優先される。
    const newerTyped: SessionPr = { ...newer, role: 'review' };
    expect(mergeSessionPrLists([older], [newerTyped])[0]?.role).toBe('review');
  });

  // 【補足】アーカイブ処理が途中で止まると、同じセッションのサイドカーがアクティブ側とアーカイブ側に分かれる（split）。
  // 復元時の統合で、クリア済みの役割が復活しないことを実ファイルで確認する。
  it('restoring a split sidecar does not resurrect a cleared role', async () => {
    // Archive stopped after moving the transcript: the active half keeps
    // the role; the operator then clears the archived binding through the
    // metadata route (newer, role-less). Restoring merges the halves and
    // the explicit clear must survive.
    //
    // 日本語
    // アーカイブ処理がトランスクリプトを移動した後で止まった: アクティブ側には役割が残っている。その後運用者が
    // メタデータルート経由でアーカイブ側の紐付けをクリアした（新しく、役割なし）。復元で両者を統合しても、
    // 明示的なクリアは残らなければならない。
    const activePath = path.join(tmpDir, 'active.pr.json');
    const archivePath = path.join(tmpDir, 'archive.pr.json');
    const seeded: SessionPr = {
      ...entry(5),
      createdAt: '2026-08-01T00:00:00.000Z',
      role: 'fix',
    };
    await writeSessionPrs(activePath, [seeded]);
    await writeSessionPrs(archivePath, [seeded]);
    await upsertSessionPr(archivePath, {
      number: 5,
      url: entry(5).url,
      role: null,
    });
    expect((await readSessionPrs(archivePath))?.[0]?.role).toBeUndefined();
    await moveSessionPrSidecar(archivePath, activePath);
    expect((await readSessionPrs(activePath))?.[0]?.role).toBeUndefined();
  });
});

// 【補足】upsertSessionPrs(): 複数候補の一括紐付け。結果は added（新規追加）・alreadyBound（既に紐付け済み）・
// unresolved（URL が分からず紐付けできなかった）・prs（保存後のリスト）に分けて返る。
// 主に後追い紐付け（session-pr-backfill.ts）やシェルツールのフックから呼ばれる。
describe('upsertSessionPrs', () => {
  // 【補足】offer=候補をそのまま渡す、offers=番号だけから候補を作って渡す。
  const offer = (...candidates: Parameters<typeof upsertSessionPrs>[1]) =>
    upsertSessionPrs(filePath, candidates);
  const offers = (...ns: number[]) => offer(...ns.map((n) => cand(n)));
  /** PR 5 bound in repo-a on 2026-08-01 with `source`. （2026-08-01 に repo-a で `source` 付きで紐付けられた PR 5。） */
  const repoA5 = (source: SessionPr['source']): SessionPr => ({
    number: 5,
    url: pull('repo-a/r', 5),
    createdAt: '2026-08-01T00:00:00.000Z',
    source,
  });

  // 【補足】同じ URL で既に紐付け済みの番号は、位置も createdAt も変えない（単一版の bind と違い末尾に移動しない）。
  it('leaves same-URL already-bound numbers untouched (position and createdAt)', async () => {
    await seed(entry(100), entry(101));
    const result = await offers(100, 102);
    expect(result.added).toEqual([102]);
    expect(result.alreadyBound).toEqual([100]);
    const persisted = await read();
    expect(numbers(persisted)).toEqual([100, 101, 102]);
    expect(persisted?.[0]).toEqual(entry(100));
  });

  it('repairs a stateless same-URL binding with an explicit state, keeping position and createdAt', async () => {
    // A manual re-bind resolves state through gh after a stateless degrade:
    // the snapshot must land in place, not be dropped as "already bound".
    //
    // 日本語
    // 手動の再紐付けは、状態なしに格下げされた後に gh を使って状態を解決する: そのスナップショットは「紐付け済み」として
    // 捨てられるのではなく、その場に反映されなければならない。
    await seed({ ...entry(100), state: undefined }, entry(101));
    const result = await offer(cand(100, { state: 'merged' }));
    expect(result.added).toEqual([]);
    expect(result.alreadyBound).toEqual([100]);
    const persisted = await read();
    expect(numbers(persisted)).toEqual([100, 101]);
    expect(persisted?.[0]?.state).toBe('merged');
    expect(persisted?.[0]?.createdAt).toBe(entry(100).createdAt);
  });

  it('repairs a stale same-URL state in place, keeping position and createdAt', async () => {
    // The other half of the in-place repair: a persisted state that has gone
    // stale (open → merged) is refreshed, not left as-is.
    //
    // 日本語
    // その場での修復のもう半分: 古くなった保存済み状態（open → merged）は、そのままにせず更新する。
    await seed({ ...entry(100), state: 'open' }, entry(101));
    const result = await offer(cand(100, { state: 'merged' }));
    expect(result.added).toEqual([]);
    expect(result.alreadyBound).toEqual([100]);
    const persisted = await read();
    expect(numbers(persisted)).toEqual([100, 101]);
    expect(persisted?.[0]?.state).toBe('merged');
    expect(persisted?.[0]?.createdAt).toBe(entry(100).createdAt);
  });

  it('preserves a terminal state when a same-URL re-bind offers no state', async () => {
    // The candidate.state !== undefined half of the repair guard: /pr's
    // degrade arm produces a stateless candidate, and re-binding an already
    // merged PR while gh is down must NOT erase the known state. Dropping
    // that clause makes upgraded.state = undefined and reds this test.
    //
    // 日本語
    // 修復の条件のうち candidate.state !== undefined の部分: /pr の格下げ経路は状態なしの候補を作る。
    // gh が落ちている間に既に merged の PR を再紐付けしても、既知の状態を消してはならない。
    // この条件を外すと upgraded.state = undefined になり、このテストが失敗する。
    await seed({ ...entry(100), state: 'merged' }, entry(101));
    const result = await offer(cand(100));
    expect(result.added).toEqual([]);
    expect(result.alreadyBound).toEqual([100]);
    const persisted = await read();
    expect(numbers(persisted)).toEqual([100, 101]);
    expect(persisted?.[0]?.state).toBe('merged');
    expect(persisted?.[0]?.createdAt).toBe(entry(100).createdAt);
  });

  it('re-binds a number whose persisted entry points at another repository', async () => {
    // Same number, other repo = another PR: a gh-verified create colliding
    // with another repo's binding must replace it (fresh createdAt, source
    // upgrade, no state carry-over), not be dropped on the bare number.
    //
    // 日本語
    // 同じ番号・別リポジトリ = 別の PR: gh で検証された create が別リポジトリの紐付けと衝突したら、
    // 番号だけを見て捨てるのではなく置き換えなければならない（新しい createdAt、由来の格上げ、状態は引き継がない）。
    const foreign = repoA5('review');
    await seed(foreign);
    const result = await offer(
      cand(5, { url: pull('repo-b/r', 5), state: 'open', source: 'create' }),
    );
    expect(result.added).toEqual([5]);
    expect(result.alreadyBound).toEqual([]);
    expect(result.prs).toHaveLength(1);
    expect(result.prs[0]).toMatchObject({
      number: 5,
      url: pull('repo-b/r', 5),
      state: 'open',
      source: 'create',
    });
    expect(result.prs[0]?.createdAt).not.toBe(foreign.createdAt);
    expect(await read()).toEqual(result.prs);
  });

  it('never carries provenance across a URL change', async () => {
    // The replaced entry's source belongs to the PR it named (create over a
    // foreign worktree binding is `create`, review over a foreign create is
    // `review`): the singular upsert's boundary too (match = number AND url).
    //
    // 日本語
    // 置き換えられたエントリの由来は、そのエントリが指していた PR のもの（別リポジトリの worktree 紐付けに対する create は
    // `create`、別リポジトリの create に対する review は `review`）: 単一版 upsert も同じ境界（一致 = 番号 かつ url）。
    // 【補足】由来を指定しない候補で置き換えた場合は由来なし（undefined）になる。
    await seed(repoA5('worktree'));
    for (const [repo, source] of [
      ['repo-b', 'create'],
      ['repo-c', 'review'],
    ] as const) {
      const url = pull(`${repo}/r`, 5);
      const result = await offer({ number: 5, url, source });
      expect(result.prs[0]).toMatchObject({ url, source });
    }
    const unstamped = await offer(cand(5, { url: pull('repo-d/r', 5) }));
    expect(unstamped.prs[0]?.source).toBeUndefined();
  });

  it('upgrades the source in place when a same-URL re-offer is stronger', async () => {
    // Backfill binds a reviewed number, then finds the session exists for it
    // (worktree convention): the re-offer upgrades the provenance WITHOUT
    // moving the entry or refreshing createdAt, so the badge's binding-time
    // order is never falsified.
    //
    // 日本語
    // 後追い紐付けがレビュー由来の番号を紐付けた後、セッションがその PR のために存在する（ワークツリー命名規約）と分かった:
    // 再提示はエントリを移動したり createdAt を更新したり「せずに」由来を格上げする。そうすればバッジの紐付け時刻順が偽られない。
    const reviewed: SessionPr = { ...entry(42), source: 'review' };
    await seed(entry(41), reviewed);
    const result = await offer(cand(42, { source: 'worktree' }));
    expect(result.added).toEqual([]);
    expect(result.alreadyBound).toEqual([42]);
    expect(numbers(result.prs)).toEqual([41, 42]);
    expect(result.prs[1]).toEqual({ ...reviewed, source: 'worktree' });
    expect(await read()).toEqual(result.prs);
  });

  // 【補足】満杯のリストに 2 件追加すると、上限処理は 1 回だけ行われ、最も古い 1, 2 が追い出される。
  it('caps the merged list once, keeping the newest entries', async () => {
    await seed(...fullList());
    const result = await offers(101, 102);
    expect(result.prs).toHaveLength(SESSION_PR_LIST_LIMIT);
    // The single capped write drops the oldest seeded entries; the new
    // bindings survive at the tail.
    //
    // 日本語
    // 1 回の上限付き書き込みで最も古い初期エントリが落ち、新しい紐付けは末尾に残る。
    expect(numbers(result.prs)).toEqual([
      ...Array.from({ length: SESSION_PR_LIST_LIMIT - 2 }, (_, i) => i + 3),
      101,
      102,
    ]);
    expect(result.added).toEqual([101, 102]);
    // Seeded survivors keep their original createdAt.
    // 日本語: 生き残った初期エントリは元の createdAt を保つ。
    expect(result.prs[0]?.createdAt).toBe(entry(3).createdAt);
    expect(await read()).toEqual(result.prs);
  });

  it('keeps a binding a concurrent writer lands while the batch runs', async () => {
    // The batch reads INSIDE the locked mutation: a concurrently landed
    // binding is part of the read and survives the capped write.
    //
    // 日本語
    // 一括処理はロックされた変更処理の「中で」読み込む: 並行して書き込まれた紐付けは読み込み結果に含まれ、上限付き書き込みでも残る。
    await seed(...fullList());
    await Promise.all([offers(101, 102), bind(999)]);
    const persisted = await read();
    expect(persisted).toHaveLength(SESSION_PR_LIST_LIMIT);
    expect(numbers(persisted)).toContain(999);
    expect(numbers(persisted)).toContain(101);
    expect(numbers(persisted)).toContain(102);
  });

  // 【補足】すべて紐付け済みなら書き込み自体を行わない（ファイルのバイト列が変わらない）。
  it('returns no write when every input number is already bound', async () => {
    await seed(entry(100));
    await expectUntouched(async () => {
      const result = await offers(100);
      expect(result.added).toEqual([]);
      expect(result.alreadyBound).toEqual([100]);
    });
  });

  it('evicts the oldest positions first among equally-ranked entries', async () => {
    // Pre-provenance entries all rank equal, so the cap drops the oldest
    // positions: being offered protects nothing, and an already-bound number
    // keeps its entry untouched only while it survives the rank.
    //
    // 日本語
    // 由来記録前のエントリはすべて同順位なので、上限処理は最も古い位置から落とす: 提示されたことは何も守らず、
    // 既に紐付け済みの番号は、順位で生き残っている間だけエントリが変更されずに残る。
    // 【補足】1 は提示されたが最古なので 2 と共に追い出される（結果は 3〜12）。
    await seed(...fullList());
    const result = await offers(1, 11, 12);
    expect(result.added).toEqual([11, 12]);
    expect(result.alreadyBound).toEqual([1]);
    expect(numbers(result.prs)).toEqual([3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    expect(result.prs[0]).toEqual(entry(3));
    expect(await read()).toEqual(result.prs);
  });

  it('never evicts a created binding under an accumulation of reviewed numbers', async () => {
    // The created PR sits at the head while backfill keeps re-offering
    // reviewed numbers; once the list overflows, eviction by offered-or-not
    // would drop the never-re-offered created binding. Rank must protect it.
    //
    // 日本語
    // create 由来の PR は先頭にあり、後追い紐付けはレビュー由来の番号を再提示し続ける。リストがあふれたとき、
    // 「提示されたかどうか」で追い出しを決めると、再提示されない create 由来の紐付けが落ちてしまう。順位で守らなければならない。
    await seed(...headThenReviews({ ...entry(100), source: 'create' }, 1));
    const result = await offer(
      ...Array.from({ length: SESSION_PR_LIST_LIMIT }, (_, i) =>
        cand(i + 1, { source: 'review' }),
      ),
    );
    expect(result.added).toEqual([10]);
    expect(result.alreadyBound).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(numbers(result.prs)).toEqual([100, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(result.prs[0]?.source).toBe('create');
    expect(await read()).toEqual(result.prs);
  });

  it('keeps the convention binding when a create lands on a full list', async () => {
    // The shell hook offers a single created candidate; inserting it at the
    // cap must evict the weakest entry, not the head — the head is the
    // worktree convention binding the session exists for.
    //
    // 日本語
    // シェルのフックは create された候補を 1 件だけ提示する。上限で挿入するときは先頭ではなく最も弱いエントリを追い出さなければならない —
    // 先頭は、そのセッションが存在する理由であるワークツリー命名規約の紐付けだから。
    const seeded = headThenReviews({ ...entry(7), source: 'worktree' }, 21);
    await seed(...seeded);
    const result = await offer(cand(42, { state: 'open', source: 'create' }));
    expect(result.added).toEqual([42]);
    expect(numbers(result.prs)).toEqual([
      7, 22, 23, 24, 25, 26, 27, 28, 29, 42,
    ]);
    expect(result.prs[0]).toEqual(seeded[0]);
  });

  // 【補足】満杯のリストがすべて create 由来なら、弱い review の候補は既存を押しのけず、候補の方が捨てられる（added が空）。
  it('drops a weak candidate instead of displacing strong bindings at the cap', async () => {
    await seed(
      ...fullList().map((pr) => ({ ...pr, source: 'create' as const })),
    );
    const result = await offer(cand(99, { source: 'review' }));
    expect(result.added).toEqual([]);
    expect(numbers(result.prs)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  // 【補足】候補の由来はそのまま保存され、既に紐付け済みの番号を由来なしで再提示しても保存済みの由来は保たれる。
  it('persists candidate source and preserves the source of already-bound numbers', async () => {
    const result = await offer(
      { number: 7, url: entry(7).url, source: 'worktree' },
      { number: 8, url: entry(8).url, source: 'review' },
    );
    expect(result.prs.map((p) => p.source)).toEqual(['worktree', 'review']);
    const reoffered = await offers(7);
    expect(reoffered.alreadyBound).toEqual([7]);
    expect(reoffered.prs[0]?.source).toBe('worktree');
  });

  it('leaves no stray sidecar when a batch writes nothing', async () => {
    // The lock is path-based and never materializes its target; a mutation
    // that ends without a write leaves nothing behind, or a session that
    // never bound a PR would accumulate an empty sidecar.
    //
    // 日本語
    // ロックはパスベースで、対象ファイルを作らない。書き込みをせずに終わった変更処理は何も残さない。
    // そうでないと、PR を一度も紐付けなかったセッションに空のサイドカーが溜まってしまう。
    const result = await offer({ number: 7 });
    expect(result.unresolved).toEqual([7]);
    expect(result.added).toEqual([]);
    expect(existsSync(filePath)).toBe(false);
  });

  // 【補足】URL の無い候補は unresolved として報告し、紐付け済みの番号（100）は URL が無くても alreadyBound として数える。
  it('reports url-less candidates as unresolved, counting already-bound ones separately', async () => {
    await seed(entry(100));
    const result = await offer(
      { number: 7 },
      { number: 100 },
      { number: 8, url: entry(8).url },
    );
    expect(result.added).toEqual([8]);
    expect(result.alreadyBound).toEqual([100]);
    expect(result.unresolved).toEqual([7]);
    expect(numbers(result.prs)).toEqual([100, 8]);
    expect(await read()).toEqual(result.prs);
  });

  // 【補足】番号が同じでもリポジトリが違えば、状態（merged）は引き継がない。
  it('does not carry state onto a same-numbered PR of another repository', async () => {
    await bind(100, { url: pull('repo-a/owner', 100), state: 'merged' });
    const prs = await bind(100, { url: pull('repo-b/owner', 100) });
    expect(prs).toHaveLength(1);
    expect(prs[0]?.url).toBe(pull('repo-b/owner', 100));
    expect(prs[0]?.state).toBeUndefined();
  });

  // 【補足】大文字小文字・末尾スラッシュ・クエリ文字列の違いは同じ PR とみなし、状態を引き継ぐ（URL の正規化比較）。
  it('carries state when the re-bind spells the same PR differently', async () => {
    await bind(100, {
      url: 'https://github.com/Owner/Repo/pull/100/',
      state: 'merged',
    });
    const prs = await bind(100, {
      url: 'https://github.com/owner/repo/pull/100?v=2',
    });
    expect(prs[0]?.state).toBe('merged');
  });
});

// 【補足】updateSessionPrStates(): 定期更新処理（packages/cli/src/serve/server/session-pr-refresh.ts）が
// gh で取得した状態を書き戻す。戻り値は実際に変わったエントリ数。順序と createdAt は変えない。
describe('updateSessionPrStates', () => {
  it('rewrites states in place without touching order or createdAt', async () => {
    await seed(
      { ...entry(100), state: 'open' },
      { ...entry(101), state: 'open' },
    );
    const changed = await update(stamp(100, 'merged'), stamp(101, 'open'));
    // Only the entry whose state actually differs counts as rewritten.
    // 日本語: 状態が実際に変わったエントリだけを書き換えた件数として数える。
    expect(changed).toBe(1);
    const persisted = await read();
    expect(numbers(persisted)).toEqual([100, 101]);
    expect(persisted?.[0]?.state).toBe('merged');
    expect(persisted?.[0]?.createdAt).toBe(entry(100).createdAt);
    expect(persisted?.[1]?.state).toBe('open');
  });

  // 【補足】何も変わらなければ書き込みを行わない（不要なファイル更新を避ける）。
  it('returns 0 without writing when nothing changes', async () => {
    await seed({ ...entry(100), state: 'merged' });
    await expectUntouched(async () => {
      expect(await update(stamp(100, 'merged'))).toBe(0);
    });
  });

  // 【補足】サイドカーが無ければ何もせず 0 を返す（作成もしない）。
  it('returns 0 when the sidecar is absent', async () => {
    expect(await update(stamp(100, 'merged'))).toBe(0);
  });

  it('skips an entry re-bound to another URL between the sweep read and the stamp', async () => {
    // The sweep reads sidecars before its gh round-trip and writes after it;
    // a same-number re-bind to another repo in that window must not get the
    // stale repo's state. A wrong 'merged' is terminal: merged entries are
    // never re-queried, so the badge would stay wrong.
    //
    // 日本語
    // 定期更新処理は gh への往復の前にサイドカーを読み、往復の後に書き込む。その間に同じ番号が別リポジトリへ
    // 再紐付けされたら、古いリポジトリの状態を付けてはならない。誤った 'merged' は終端状態である:
    // merged のエントリは二度と問い合わせないので、バッジは誤ったままになる。
    await seed({ ...entry(5), state: 'open' });
    await bind(5, {
      url: pull('other/repo', 5),
      state: 'open',
      source: 'create',
    });
    expect(await update(stamp(5, 'merged'))).toBe(0);
    const persisted = await read();
    expect(persisted?.[0]?.url).toBe(pull('other/repo', 5));
    expect(persisted?.[0]?.state).toBe('open');
  });

  // 【補足】状態更新と紐付けを同時に走らせても、キューで直列化されどちらの変更も失われないことを確認する。
  it('serializes against a concurrent upsert on the same sidecar', async () => {
    await seed({ ...entry(100), state: 'open' });
    const [changed, prs] = await Promise.all([
      update(stamp(100, 'merged')),
      bind(101),
    ]);
    expect(changed).toBe(1);
    expect(numbers(prs)).toEqual([100, 101]);
    // Whichever ran second read the first's write — nothing was clobbered.
    // 日本語: 後から実行された方は先の方の書き込みを読んでいる — 何も上書きで失われていない。
    const persisted = await read();
    expect(persisted?.find((p) => p.number === 100)?.state).toBe('merged');
    expect(persisted?.find((p) => p.number === 101)).toBeDefined();
  });

  it('applies a fetched state only when its url matches the entry', async () => {
    // The map is keyed by number but the metadata route accepts any http(s)
    // url: a binding to another repo must never pick up this repo's
    // same-numbered state (a wrong terminal state is permanent: merged
    // entries leave the sweep).
    //
    // 日本語
    // Map のキーは番号だが、メタデータルートは任意の http(s) URL を受け付ける: 別リポジトリへの紐付けが、
    // このリポジトリの同じ番号の状態を拾ってはならない（誤った終端状態は恒久的: merged のエントリは更新対象から外れる）。
    await seed({ ...entry(100), state: 'open' });
    const updated = await update(
      stamp(100, 'merged', pull('other-org/other-repo', 100)),
    );
    expect(updated).toBe(0);
    expect((await read())?.[0]?.state).toBe('open');
  });

  it('refreshes a binding whose url is canonical-equivalent to the fetched one', async () => {
    // Binding urls keep the user's remote casing (backfill's remote fallback)
    // or dialog spelling variants while gh returns the canonical spelling;
    // repo paths are case-insensitive, so a byte comparison would skip the
    // entry on every sweep and it would never reach merged.
    //
    // 日本語
    // 紐付けの URL はユーザーのリモートの大文字小文字（後追い紐付けのリモートによるフォールバック）や、ダイアログでの
    // 表記揺れをそのまま保持する一方、gh は正規化された表記を返す。リポジトリパスは大文字小文字を区別しないので、
    // バイト単位で比較すると毎回の定期更新でエントリがスキップされ、いつまでも merged に到達しない。
    await seed({
      ...entry(100),
      url: 'https://github.com/OWNER/REPO/pull/100/?v=2',
      state: 'open',
    });
    expect(await update(stamp(100, 'merged'))).toBe(1);
    expect((await read())?.[0]?.state).toBe('merged');
  });

  it('does not resurrect a sidecar deleted between the queued read and the write commit', async () => {
    // Deletion and archive moves unlink the sidecar outside the queue. Force
    // the race: the deletion lands as the queued read resolves, so only the
    // commit-step guard can still stop the stale write.
    //
    // 日本語
    // 削除やアーカイブ移動は、キューの外でサイドカーを削除する。競合を強制的に起こす: キューに入った読み込みが
    // 完了する瞬間に削除が起きるようにし、古い書き込みを止められるのはコミット段階のガード（assertCanCommit）だけ、という状況を作る。
    // 【補足】readFile のスパイを 1 回だけ「ファイルを削除してから元の内容を返す」実装に差し替えて再現している。
    await seed({ ...entry(100), state: 'open' });
    const raw = await readRaw();
    fsMocks.readFile.mockImplementationOnce(async () => {
      await fs.unlink(filePath);
      return raw;
    });
    await expect(
      updateSessionPrStates(filePath, new Map([stamp(100, 'merged')]), {
        assertCanCommit: () => {
          if (!existsSync(filePath)) {
            throw new Error('sidecar vanished during refresh');
          }
        },
      }),
    ).rejects.toThrow('sidecar vanished during refresh');
    expect(existsSync(filePath)).toBe(false);
    // The rejected write must not wedge the queue for later mutations.
    // 日本語: 拒否された書き込みが、後続の変更処理のキューを詰まらせてはならない。
    expect(numbers(await bind(101))).toEqual([101]);
  });
});

// 【補足】replaceSessionPrs(): 計画関数（planner）が既存リストから新しいリストを計算し、丸ごと置き換える。
// 後追い紐付け（packages/cli/src/serve/routes/session-pr-backfill.ts）が使う。
describe('replaceSessionPrs', () => {
  it('runs the planner against the freshest list inside the queue', async () => {
    // The planner must see the result of mutations queued ahead of it —
    // planning from a stale outer read would clobber a binding that lands
    // between the caller's read and write.
    //
    // 日本語
    // 計画関数は、自分より先にキューに入った変更の結果を見なければならない — 外側で古い読み込みから計画すると、
    // 呼び出し側の読み込みと書き込みの間に入った紐付けを上書きしてしまう。
    await seed(entry(100));
    const seen: number[][] = [];
    const upsert = bind(101);
    const replace = replaceSessionPrs(filePath, (existing) => {
      seen.push(existing.map((p) => p.number));
      return [...existing, entry(102)];
    });
    await Promise.all([upsert, replace]);
    expect(seen).toEqual([[100, 101]]);
    expect(numbers(await read())).toEqual([100, 101, 102]);
  });

  // 【補足】計画関数が null を返すと「変更なし」で、ファイルには触れない。
  it('leaves the file untouched when the planner returns null', async () => {
    await seed(entry(100));
    await expectUntouched(async () => {
      expect(await replaceSessionPrs(filePath, () => null)).toBeNull();
    });
  });

  it('persists the planner result and returns it', async () => {
    await seed(entry(100));
    const persisted = await replaceSessionPrs(filePath, (existing) =>
      existing.filter((p) => p.number !== 100),
    );
    expect(persisted).toEqual([]);
    // The explicit empty plan clears the bindings: the well-formed empty
    //
    // 日本語
    // 明示的な空のプランは紐付けをクリアする: 正しい形式の空リストは、破損ではなく権威ある「紐付けなし」として読み戻される。
    // list reads back as an authoritative "no bindings", not as corruption.
    expect(await read()).toEqual([]);
  });

  it('declines entries the reader would reject instead of poisoning the list', async () => {
    // The reader fails the WHOLE list closed on one invalid entry, so a
    // planner that lets a transcript-sourced url through unchecked would
    // erase every other binding on the next read.
    //
    // 日本語
    // 読み込み側は不正なエントリが 1 件あるとリスト「全体」を安全側に倒して拒否する。そのため計画関数がトランスクリプト由来の
    // URL を検査せずに通すと、次の読み込みで他のすべての紐付けが消えてしまう。
    // 【補足】長すぎる URL（101）と BEL 制御文字（\u0007）入りの URL（102）は捨てられ、100 と 103 だけが保存される。
    await seed(entry(100));
    const persisted = await replaceSessionPrs(filePath, (existing) => [
      ...existing,
      {
        ...entry(101),
        url: `https://github.com/o/r/pull/${'1'.repeat(SESSION_PR_URL_MAX_LENGTH)}`,
      },
      { ...entry(102), url: 'https://github.com/o/r/pull/102\u0007' },
      entry(103),
    ]);
    expect(numbers(persisted)).toEqual([100, 103]);
    expect(await read()).toEqual(persisted);
    // A plan made only of declined entries leaves the file untouched.
    // 日本語: 拒否されるエントリだけで構成されたプランは、ファイルに触れない（null を返す）。
    await expectUntouched(async () => {
      expect(
        await replaceSessionPrs(filePath, () => [
          { ...entry(104), url: 'ftp://x' },
        ]),
      ).toBeNull();
    });
  });
});

// 【補足】mergeSessionPrLists(): 2 つのリストを統合する（アーカイブで分割されたサイドカーの復元時などに使う）。
// 同じ PR は最新のエントリを残し、紐付け時刻順に並べ、上限で切り詰める。
describe('mergeSessionPrLists', () => {
  it('keeps the stronger source across a same-PR split-pair merge', () => {
    // The shell binder stamped `create` on one half of a split pair; a later
    // `/review` backfill re-bound the other half as `review` with a fresh
    // createdAt. The freshest entry survives (the badge renders recency) but
    // provenance must not downgrade, or the authority cap would evict the
    // session's own created binding first.
    //
    // 日本語
    // シェルの紐付け処理は分割ペアの片方に `create` を付けた。後で `/review` の後追い紐付けが、もう片方を新しい createdAt で
    // `review` として再紐付けした。最新のエントリが残る（バッジは新しさを表示する）が、由来は格下げしてはならない。
    // そうしないと権威順位の上限処理が、セッション自身が作った紐付けを最初に追い出してしまう。
    // 【補足】どちらを base/incoming にしても結果は同じ（createdAt は reviewed、source は create）。
    const created: SessionPr = {
      number: 5,
      url: pull('o/r', 5),
      createdAt: '2026-08-01T00:00:00.000Z',
      source: 'create',
    };
    const reviewed: SessionPr = {
      number: 5,
      url: pull('o/r', 5),
      createdAt: '2026-08-02T00:00:00.000Z',
      source: 'review',
    };
    for (const [base, incoming] of [
      [[created], [reviewed]],
      [[reviewed], [created]],
    ] as const) {
      const merged = mergeSessionPrLists([...base], [...incoming]);
      expect(merged).toEqual([{ ...reviewed, source: 'create' }]);
    }
    // A same-numbered PR of another repository is another PR: nothing
    // carries across the URL change.
    //
    // 日本語
    // 別リポジトリの同じ番号の PR は別の PR: URL が変わると何も引き継がない。
    const foreign: SessionPr = { ...reviewed, url: pull('other/r', 5) };
    expect(mergeSessionPrLists([created], [foreign])).toEqual([foreign]);
  });

  // 【補足】統合で由来 create が保たれるので、review 10 件と並んで上限処理されても create の PR 100 は追い出されない。
  it('keeps a split-pair created binding through the authority cap', () => {
    const created: SessionPr = {
      number: 100,
      url: pull('o/r', 100),
      createdAt: '2026-08-01T00:00:00.000Z',
      source: 'create',
    };
    const reviews: SessionPr[] = Array.from(
      { length: SESSION_PR_LIST_LIMIT },
      (_, i) => ({
        number: i + 1,
        url: `https://github.com/o/r/pull/${i + 1}`,
        createdAt: `2026-08-03T00:00:0${i}.000Z`.slice(0, 24),
        source: 'review' as const,
      }),
    );
    const rebound: SessionPr = {
      ...created,
      createdAt: '2026-08-02T00:00:00.000Z',
      source: 'review',
    };
    const merged = mergeSessionPrLists([created, ...reviews], [rebound]);
    expect(merged).toHaveLength(SESSION_PR_LIST_LIMIT);
    expect(merged.find((p) => p.number === 100)).toMatchObject({
      source: 'create',
      createdAt: rebound.createdAt,
    });
  });

  /** An entry for `number` bound at `2026-08-20T<time>.000Z`. （`2026-08-20T<time>.000Z` に紐付けられた `number` のエントリ。） */
  const at = (number: number, time: string, url?: string): SessionPr => ({
    number,
    url: url ?? `https://github.com/owner/repo/pull/${number}`,
    createdAt: `2026-08-20T${time}.000Z`,
  });

  // 【補足】番号が重ならないリスト同士は和集合をとり、紐付け時刻順に並べる。
  it('unions disjoint lists in binding-time order', () => {
    const merged = mergeSessionPrLists(
      [at(100, '00:00:00')],
      [at(101, '01:00:00')],
    );
    expect(numbers(merged)).toEqual([100, 101]);
  });

  // 【補足】同じ番号は createdAt が新しい方のエントリを残す。
  it('dedupes by number, keeping the freshest entry', () => {
    const merged = mergeSessionPrLists(
      [at(100, '00:00:00', 'https://old.example/100')],
      [at(100, '01:00:00', 'https://new.example/100')],
    );
    expect(merged).toEqual([at(100, '01:00:00', 'https://new.example/100')]);
  });

  it('orders by binding time regardless of which side an entry came from', () => {
    const merged = mergeSessionPrLists(
      [at(102, '02:00:00')],
      [at(101, '01:00:00')],
    );
    expect(numbers(merged)).toEqual([101, 102]);
  });

  // 【補足】統合後も上限を超えたら、最も古いものから落とす。
  it('caps the merged list, dropping the oldest', () => {
    const base = Array.from({ length: SESSION_PR_LIST_LIMIT }, (_, i) =>
      at(i + 1, `00:00:${String(i).padStart(2, '0')}`),
    );
    const merged = mergeSessionPrLists(base, [
      at(SESSION_PR_LIST_LIMIT + 1, '01:00:00'),
    ]);
    expect(merged).toHaveLength(SESSION_PR_LIST_LIMIT);
    expect(merged[0]?.number).toBe(2);
    expect(merged[merged.length - 1]?.number).toBe(SESSION_PR_LIST_LIMIT + 1);
  });
});

// 【補足】commandRunsGhPrCreate(): シェルツール（packages/core/src/tools/shell.ts）が、実行するコマンドが
// `gh pr create` を含むかを判定する「ゲート」。true なら実行前後に gh で現在ブランチの PR を調べ、作成された PR を
// セッションに紐付ける。判定は閉じた文法（決められた形だけを認識）で、分からない形は false（紐付けしない）に倒す。
describe('commandRunsGhPrCreate', () => {
  const runs = commandRunsGhPrCreate;

  // 【補足】素の `gh pr create` と、`&&` で連結されたコマンドの一部としての `gh pr create` を検出する。
  it('matches a bare gh pr create segment', () => {
    expect(runs('gh pr create --title x --body y')).toBe(true);
    expect(runs('cd /w && gh pr create --fill')).toBe(true);
  });

  // 【補足】Windows の gh.exe、環境変数の前置（GH_TOKEN=x ...）、パイプ（|）でつながったコマンドも検出する。
  it('matches wrapped commands, env prefixes, and pipes', () => {
    expect(runs('cd /w && gh.exe pr create --fill')).toBe(true);
    expect(runs('GH_TOKEN=x gh pr create --fill | tee log')).toBe(true);
  });

  // 【補足】改行（\n、\r\n）も区切りとみなす。モデルが書くコマンドは複数行になることが多いため。
  it('matches a gh pr create on a later line of a multi-line command', () => {
    expect(runs('git push -u origin HEAD\ngh pr create --fill')).toBe(true);
    expect(runs('git push -u origin HEAD\r\ngh pr create --fill')).toBe(true);
  });

  // 【補足】sudo / env / nohup といったラッパー、パス付きの実行ファイル、`gh pr new`（create の別名）も検出する。
  it('matches wrapper prefixes, path-qualified binaries, and the new alias', () => {
    expect(runs('sudo gh pr create --fill')).toBe(true);
    expect(runs('sudo -u runner gh pr create --fill')).toBe(true);
    expect(runs('env GITHUB_TOKEN=x gh pr create --fill')).toBe(true);
    expect(runs('nohup gh pr create --fill')).toBe(true);
    expect(runs('/usr/bin/gh pr create --fill')).toBe(true);
    expect(runs('~/bin/gh.cmd pr create --fill')).toBe(true);
    expect(runs('gh pr new --fill')).toBe(true);
  });

  // 【補足】`gh pr create` の文字列を含んでいても、実行していないもの（引数として grep で検索しているだけ等）は false。
  it('returns false when the command is not gh pr create', () => {
    expect(runs('gh pr view 1')).toBe(false);
    expect(runs('git commit -m gh')).toBe(false);
    // The phrase as a search argument is not an execution.
    // 日本語: 検索の引数としてのフレーズは実行ではない。
    expect(runs(`grep -rn 'gh pr create' .`)).toBe(false);
  });

  // 【補足】相対パス・$HOME・Windows のドライブパスや UNC パス（\\srv\share）でも、末尾が gh なら gh 本体とみなす。
  it('matches any path-qualified gh spelling', () => {
    expect(runs('./gh pr create --fill')).toBe(true);
    expect(runs('bin/gh pr create --fill')).toBe(true);
    expect(runs('$HOME/bin/gh pr create --fill')).toBe(true);
    expect(runs('C:\\tools\\gh.exe pr create --fill')).toBe(true);
    expect(runs('\\\\srv\\share\\gh.exe pr create --fill')).toBe(true);
    // A path that does not END in gh is not the binary.
    // 日本語: 末尾が gh で終わらないパスは gh 本体ではない。
    expect(runs('bin/ghx pr create --fill')).toBe(false);
    expect(runs('/usr/bin/git pr create')).toBe(false);
  });

  // 【補足】sudo → env → nohup のようにラッパーが入れ子になっていても検出する。
  it('matches nested wrapper chains', () => {
    expect(runs('sudo env GH_TOKEN=x gh pr create')).toBe(true);
    expect(runs('sudo -u runner env -i GH_TOKEN=x nohup gh pr create')).toBe(
      true,
    );
    expect(runs('command env gh pr create --fill')).toBe(true);
  });

  // 【補足】文法の外にある形は検出しない（安全側 fail-closed）。timeout、bash -c "..."、空白を含むクォート値、
  // サブシェル ( )、行継続（\ + 改行）。これらでも PR は作成されるが、紐付けがスキップされるだけで実害はない。
  it('fails closed on shapes outside the grammar', () => {
    // Documented limitation: the gate's grammar is a closed set. These
    // creates still run; only the binding is skipped.
    //
    // 日本語
    // 文書化された制限: ゲートの文法は閉じた集合である。これらの create もそのまま実行され、紐付けだけがスキップされる。
    expect(runs('timeout 60 gh pr create --fill')).toBe(false);
    expect(runs('bash -c "gh pr create --fill"')).toBe(false);
    expect(runs('GH_TOKEN="a b" gh pr create --fill')).toBe(false);
    expect(runs('(gh pr create --fill)')).toBe(false);
    expect(runs('gh pr \\\ncreate --fill')).toBe(false);
  });
});

// 【補足】ghPrCreateInlineEnv(): `gh pr create` の実行時に効いている GH_* / GITHUB_* の環境変数（認証トークン等）を
// コマンド文字列から抽出する。shell.ts は、実行前後に PR を調べる gh 呼び出し（検証の経路 legs）を、
// create 本体と同じ認証で動かすためにこれを使う（process.env に上書きマージして子プロセスに渡す）。
// 値が undefined のキーは「この変数を削除する」（unset / env -u / env -i）を表す。
describe('ghPrCreateInlineEnv', () => {
  /** Asserts the env `ghPrCreateInlineEnv` extracts (`toEqual`, or `toBeUndefined`). （`ghPrCreateInlineEnv` が抽出する環境変数を検証する（`toEqual`、または `toBeUndefined`）。） */
  const expectEnv = (
    command: string,
    expected?: Record<string, string | undefined>,
  ) => {
    if (expected === undefined) {
      expect(ghPrCreateInlineEnv(command)).toBeUndefined();
    } else {
      expect(ghPrCreateInlineEnv(command)).toEqual(expected);
    }
  };
  // 【補足】テスト中だけ process.env に変数を設定し、finally で必ず消す（他のテストへの影響を防ぐ）。
  const withEnv = (name: string, value: string, run: () => void) => {
    process.env[name] = value;
    try {
      run();
    } finally {
      delete process.env[name];
    }
  };

  // 【補足】コマンド先頭の `GH_TOKEN=x` や `env GITHUB_TOKEN=y` を抽出する。
  it('extracts leading GH_* and GITHUB_* assignments', () => {
    expectEnv('GH_TOKEN=x gh pr create --fill', { GH_TOKEN: 'x' });
    expectEnv('env GITHUB_TOKEN=y gh pr create --fill', { GITHUB_TOKEN: 'y' });
  });

  // 【補足】`sudo -u runner` のようなラッパーのオプションとその値は読み飛ばす。
  it('skips wrapper flags and their values', () => {
    expectEnv('sudo -u runner GH_TOKEN=x gh pr create --fill', {
      GH_TOKEN: 'x',
    });
  });

  // 【補足】複数行コマンドでは、create を実行する行（セグメント）から読む。
  it('reads the segment that runs the create', () => {
    expectEnv('git push\nGH_TOKEN=x gh pr create --fill', { GH_TOKEN: 'x' });
  });

  // 【補足】gh 用の認証変数が無ければ undefined（＝環境の上書き不要）。
  it('returns undefined when the create carries no gh credentials', () => {
    expectEnv('gh pr create --fill');
    expectEnv('FOO=bar gh pr create --fill');
    expectEnv('git push');
  });

  // 【補足】GH 以外の代入（FOO=bar）があっても、そこで止まらずに後ろの GH_TOKEN を拾う。
  it('skips non-GH assignments instead of stopping at them', () => {
    expectEnv('FOO=bar GH_TOKEN=x gh pr create --fill', { GH_TOKEN: 'x' });
  });

  it('lets a later gate-matching segment supply the credentials', () => {
    // A non-creating gate-matching segment before the real create must not
    // shadow the later segment's token.
    //
    // 日本語
    // 実際の create の前にある「ゲートには一致するが create しない」セグメント（`--web` はブラウザを開くだけ）が、
    // 後のセグメントのトークンを覆い隠してはならない。
    expectEnv('gh pr create --web; GH_TOKEN=t2 gh pr create --fill', {
      GH_TOKEN: 't2',
    });
  });

  // 【補足】前のセグメントの `export GH_TOKEN=...` は後続の create にも効くので収集する（create が無ければ undefined）。
  it('collects exported GH_* assignments from earlier segments', () => {
    expectEnv('export GH_TOKEN=ghp_x; gh pr create --fill', {
      GH_TOKEN: 'ghp_x',
    });
    expectEnv('export GH_TOKEN=ghp_x && gh pr create --fill', {
      GH_TOKEN: 'ghp_x',
    });
    expectEnv('export GH_TOKEN=ghp_x\ngit push');
    expectEnv('export FOO=bar GH_TOKEN=x; gh pr create --fill', {
      GH_TOKEN: 'x',
    });
  });

  it('ignores an export that follows the create', () => {
    // `gh pr create --fill; export GH_TOKEN=late` ran the create WITHOUT the
    // token; attributing the later export would authenticate the legs
    // differently from the create.
    //
    // 日本語
    // `gh pr create --fill; export GH_TOKEN=late` では create はトークン「なしで」実行された。後の export を
    // create に結び付けると、検証の経路が create とは違う認証で動いてしまう。
    expectEnv('gh pr create --fill; export GH_TOKEN=late');
    expectEnv(
      'export GH_TOKEN=early; gh pr create --fill; export GH_TOKEN=late',
      { GH_TOKEN: 'early' },
    );
  });

  it('models the removal side: unset, env -u, env -i', () => {
    // A removal is recorded as `undefined`: the legs must shed the ambient
    // credential the create explicitly shed.
    //
    // 日本語
    // 削除は `undefined` として記録される: create が明示的に捨てた環境の認証情報を、検証の経路も捨てなければならない。
    expectEnv('export GH_TOKEN=x; unset GH_TOKEN; gh pr create', {
      GH_TOKEN: undefined,
    });
    expectEnv('unset GH_TOKEN; gh pr create --fill', { GH_TOKEN: undefined });
    expectEnv('env -u GH_TOKEN gh pr create --fill', { GH_TOKEN: undefined });
    // `env -u` of a non-GH name is not a credential change.
    // 日本語: GH 以外の名前に対する `env -u` は認証情報の変更ではない。
    expectEnv('env -u PAGER gh pr create --fill');
    // `env -i` starts from an empty environment: every ambient GH
    // credential is dropped, and the inline one after it survives.
    //
    // 日本語
    // `env -i` は空の環境から始める: 環境にあった GH 認証情報はすべて捨てられ、その後のインライン指定だけが残る。
    withEnv('GH_QWEN_TEST_AMBIENT', 'ambient', () => {
      expect(
        ghPrCreateInlineEnv('env -i GH_TOKEN=x gh pr create --fill'),
      ).toMatchObject({ GH_QWEN_TEST_AMBIENT: undefined, GH_TOKEN: 'x' });
    });
  });

  // 【補足】sudo → env → nohup のような入れ子のラッパーを通しても収集する。
  it('collects through nested wrappers', () => {
    expectEnv('sudo env GH_TOKEN=x nohup gh pr create --fill', {
      GH_TOKEN: 'x',
    });
  });

  it('leaves parameter-expansion operators and substitutions literal', () => {
    // `${VAR:-default}` cannot be evaluated here and a wrong guess must not
    // authenticate the legs: the value stays literal (gh fails the legs and
    // the binding is declined, like `$(…)`).
    //
    // 日本語
    // `${VAR:-default}` はここでは評価できず、推測を誤って検証の経路を認証させてはならない: 値は文字どおりのまま残す
    // （gh は検証の経路で失敗し、紐付けは見送られる。`$(…)` と同様）。
    // 【補足】`$(gh auth token)` のようなコマンド置換は抽出結果そのものが undefined になる。
    withEnv('QWEN_TEST_GH_SECRET', 's3cret', () => {
      expectEnv('GH_TOKEN=${QWEN_TEST_GH_SECRET:-fallback} gh pr create', {
        GH_TOKEN: '${QWEN_TEST_GH_SECRET:-fallback}',
      });
      expectEnv('GH_TOKEN=$(gh auth token) gh pr create');
    });
  });

  // 【補足】ダブルクォートや $VAR / ${VAR} は、子シェルと同じように現在の環境変数で展開する。
  it('expands quoted and $VAR values the way the child shell would', () => {
    withEnv('QWEN_TEST_GH_SECRET', 's3cret', () => {
      expectEnv('GH_TOKEN="$QWEN_TEST_GH_SECRET" gh pr create', {
        GH_TOKEN: 's3cret',
      });
      expectEnv('GH_TOKEN=${QWEN_TEST_GH_SECRET} gh pr create', {
        GH_TOKEN: 's3cret',
      });
      // Single quotes suppress expansion in the shell too.
      // 日本語: シングルクォートはシェルでも展開を抑止する。
      expectEnv("GH_TOKEN='${QWEN_TEST_GH_SECRET}' gh pr create", {
        GH_TOKEN: '${QWEN_TEST_GH_SECRET}',
      });
    });
  });

  // 【補足】gh 実行ファイルより後ろの代入風の文字列は gh の引数なので環境変数として扱わない。
  it('ignores assignments after the binary (gh arguments)', () => {
    expectEnv('gh pr create --title GH_TOKEN=x');
  });
});

// 【補足】moveSessionPrSidecar(): セッションのアーカイブ/復元時に、サイドカーを active ↔ archived ディレクトリ間で移動する
// （sessionService.ts から呼ばれる）。移動先に既にファイルがあれば統合し、両端のロックを待ってから行う。
describe('moveSessionPrSidecar', () => {
  let sourcePath: string;
  let destinationPath: string;

  beforeEach(() => {
    sourcePath = path.join(tmpDir, 'active', 's.pr.json');
    destinationPath = path.join(tmpDir, 'archived', 's.pr.json');
  });

  const expectSourceGone = () => expect(fs.stat(sourcePath)).rejects.toThrow();
  /** Moves while a lock is held: nothing may move until `release`. （ロック保持中に移動を開始する。`release` されるまで何も移動してはならない。） */
  // 【補足】150ms 待っても移動前の状態のままであること（ロック待ち）を確認し、解放後に移動が完了することを確認する。
  async function expectMoveWaitsFor(release: () => Promise<void>) {
    const movePromise = moveSessionPrSidecar(sourcePath, destinationPath);
    await sleep(150);
    expect(await readSessionPrs(sourcePath)).toEqual([entry(1)]);
    expect(await readSessionPrs(destinationPath)).toBeNull();
    await release();
    await movePromise;
    expect(await readSessionPrs(destinationPath)).toEqual([entry(1)]);
    await expectSourceGone();
  }

  // 【補足】移動先が空いていれば単純にリネームする。
  it('renames the sidecar when the destination is free', async () => {
    await writeSessionPrs(sourcePath, [entry(1)]);
    await moveSessionPrSidecar(sourcePath, destinationPath);
    expect(await readSessionPrs(destinationPath)).toEqual([entry(1)]);
    await expectSourceGone();
  });

  // 【補足】移動先にも別の紐付け（分割ペアの片割れ）があれば、どちらも失わずに統合する（時刻順で [2, 1]）。
  it('merges a split pair instead of clobbering either half', async () => {
    await writeSessionPrs(sourcePath, [entry(1)]);
    await writeSessionPrs(destinationPath, [entry(2)]);
    await moveSessionPrSidecar(sourcePath, destinationPath);
    expect(numbers(await readSessionPrs(destinationPath))).toEqual([2, 1]);
    await expectSourceGone();
  });

  // 【補足】移動元が無ければ何もしない（空ファイルも作らない）。
  it('does nothing when the source is absent', async () => {
    await moveSessionPrSidecar(sourcePath, destinationPath);
    expect(await readSessionPrs(destinationPath)).toBeNull();
    //
    // 日本語
    // どちらの端点にもファイルが現れてはならない: 何もしない移動（PR を一度も紐付けなかったセッションのアーカイブ/復元のたびに起きる）が
    // 空のサイドカーを作ってはならない。
    // Neither endpoint may appear: a no-op move (every archive/restore of a
    // session that never bound a PR) must not materialize an empty sidecar.
    expect(existsSync(destinationPath)).toBe(false);
    expect(existsSync(sourcePath)).toBe(false);
  });

  it('waits for a lock held on the destination before moving', async () => {
    // The move must serialize against pending mutations on BOTH endpoints:
    // a binder write landing on the destination mid-transition must not be
    // clobbered by the merge write.
    //
    // 日本語
    // 移動は「両方の」端点で保留中の変更と直列化しなければならない: 移動の途中で移動先に入った紐付け処理の書き込みを、
    // 統合の書き込みで上書きしてはならない。
    await writeSessionPrs(sourcePath, [entry(1)]);
    await fs.mkdir(path.dirname(destinationPath), { recursive: true });
    await fs.writeFile(destinationPath, '', 'utf-8');
    await expectMoveWaitsFor(await lockfile.lock(destinationPath));
  });

  it('waits for a held sidecar lock before moving', async () => {
    // The move runs under the cross-process lock: while another holder
    // keeps the source locked, no binding may be relocated — an unlocked
    // move would merge and unlink the source immediately.
    //
    // 日本語
    // 移動はプロセス間ロックの下で行う: 別の保持者が移動元をロックしている間は、どの紐付けも移動してはならない —
    // ロックなしの移動は、すぐに統合して移動元を削除してしまう。
    await writeSessionPrs(sourcePath, [entry(1)]);
    await expectMoveWaitsFor(await lockfile.lock(sourcePath));
  });
});

// 【補足】PR エントリに付く「関連 Issue のスナップショット」（PR が閉じる Issue の一覧と状態）の保存と更新を検証する。
// 定期更新処理が gh で取得し、updateSessionPrStates で書き込む。
describe('issue snapshot', () => {
  const issue = (number: number) => ({
    number,
    url: `https://github.com/owner/repo/issues/${number}`,
    state: 'open' as const,
  });

  // 【補足】issues 付きのエントリが往復できること。
  it('round-trips issues on an entry', async () => {
    const prs = [{ ...entry(100), issues: [issue(7)] }];
    await writeSessionPrs(filePath, prs);
    expect(await read()).toEqual(prs);
  });

  // 【補足】Issue の URL が http(s) でない、Issue に無い状態（merged）、上限（10 件）超過のいずれかがあれば、
  // サイドカー全体を null（信用できない）として扱う。
  it('voids the sidecar on a malformed or oversized issue list', async () => {
    // The issue url is rendered as a link target exactly like the PR url.
    // 日本語: Issue の URL も PR の URL とまったく同じようにリンク先として描画される（だから同じく厳格に検証する）。
    for (const issues of [
      [{ number: 7, url: 'javascript:x' }],
      [{ ...issue(7), state: 'merged' }],
      Array.from({ length: 11 }, (_, index) => issue(index + 1)),
    ]) {
      await fs.writeFile(
        filePath,
        JSON.stringify({ prs: [{ ...entry(100), issues }] }),
      );
      expect(await read()).toBeNull();
    }
  });

  // 【補足】Issue スナップショットは同じ PR の再紐付けでのみ引き継ぎ、別リポジトリの PR になったら捨てる。
  it('keeps the snapshot on a re-bind of the same PR only', async () => {
    await seed({ ...entry(100), state: 'open', issues: [issue(7)] });
    expect((await bind(100))[0]?.issues).toEqual([issue(7)]);
    const other = await bind(100, { url: pull('other/repo', 100) });
    expect(other[0]?.issues).toBeUndefined();
  });

  // 【補足】Issue だけの更新（state なし）も変更として数え、createdAt は保持される。
  it('updateSessionPrStates writes issues with or without a state', async () => {
    await seed(
      { ...entry(100), state: 'open' },
      { ...entry(101), state: 'merged' },
    );
    const updated = await update(
      [100, { state: 'merged', url: entry(100).url, issues: [issue(7)] }],
      [101, { url: entry(101).url, issues: [] }],
    );
    expect(updated).toBe(2);
    const persisted = await read();
    expect(persisted?.[0]).toMatchObject({
      state: 'merged',
      issues: [issue(7)],
      createdAt: entry(100).createdAt,
    });
    // An empty snapshot is still a snapshot ("fetched, none").
    // 日本語: 空のスナップショットもスナップショットである（「取得したが 0 件」を意味し、「未取得」とは区別される）。
    expect(persisted?.[1]).toMatchObject({ state: 'merged', issues: [] });
  });

  // 【補足】Issue が同じなら書き込まない。Issue を省略した状態更新では既存の Issue を保持する。
  it('updateSessionPrStates leaves issues alone when unchanged or omitted', async () => {
    await seed({ ...entry(100), state: 'open', issues: [issue(7)] });
    await expectUntouched(async () => {
      expect(
        await update([100, { url: entry(100).url, issues: [issue(7)] }]),
      ).toBe(0);
    });
    expect(await update(stamp(100, 'closed'))).toBe(1);
    expect((await read())?.[0]).toMatchObject({
      state: 'closed',
      issues: [issue(7)],
    });
  });

  // 【補足】Issue の状態が変わった（open → completed）ら書き換えて 1 件と数える。
  it('updateSessionPrStates rewrites a changed issue state', async () => {
    await seed({ ...entry(100), state: 'merged', issues: [issue(7)] });
    expect(
      await update([
        100,
        {
          url: entry(100).url,
          issues: [{ ...issue(7), state: 'completed' as const }],
        },
      ]),
    ).toBe(1);
    expect((await read())?.[0]?.issues?.[0]?.state).toBe('completed');
  });
});
