/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./session-pr-watches.ts の単体テスト。
// session-pr-watches.ts は「ワークスペース内のどのセッションがどの PR を監視（watch）しているか」を、
// /autofix-pr の状態ファイルと /verify-pr --watch が登録した定期スケジュールタスク（cron タスク）の
// ゲートコマンドから導出する。結果は ./session-pr-bindings.ts の PR バインディング一覧で
// 各 PR の `watching` フラグに使われる。ここでは次を検証する:
//  - prWatchKey: PR の URL から `host/owner/repo#番号` 形式の監視キーへの正規化
//  - shellWords: ゲートコマンド文字列をシェルと同じ規則で argv（引数配列）に分解する簡易パーサー
//  - parseVerifyPrWatchGate: ゲートコマンドから監視対象の PR/リポジトリを読み取り、
//    watch（監視中）/ none（監視でないと確定）/ unknown（判定不能）を返す
//  - collectActivePrWatches: 2 つの情報源を合わせてセッション別の監視キー集合を作り、
//    どれか 1 つでも読めなければ undefined（不明 = フェイルオープン）を返す
// 「unknown を none と誤判定すると、実際には監視中の PR に watching:false が付き通知が止まる」
// というのが多くのテストの背景にある懸念。

import { beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】外部の情報源をすべてモック化する:
//  - listAutofixPrWatches: /autofix-pr の状態ファイル一覧（./autofix-pr-watches.ts）
//  - readCronTasks: 定期スケジュールタスクファイルの読み込み（core の cronTasksFile）
//  - fetchRemoteWebUrl: ワークスペースの git リモートの Web URL（ホスト名の決定に使う）
// vi.hoisted() で作るのは、vi.mock() のファクトリが import より前へ巻き上げられるため。
// core モジュールの 2 つは importOriginal で本物を取り込み、対象関数だけ差し替える部分モック。
const mocks = vi.hoisted(() => ({
  listAutofixPrWatches: vi.fn(),
  readCronTasks: vi.fn(),
  fetchRemoteWebUrl: vi.fn(),
}));

vi.mock('./autofix-pr-watches.js', () => ({
  listAutofixPrWatches: mocks.listAutofixPrWatches,
}));

vi.mock(
  '@qwen-code/qwen-code-core/services/cronTasksFile.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/services/cronTasksFile.js')
      >();
    return { ...actual, readCronTasks: mocks.readCronTasks };
  },
);

vi.mock(
  '@qwen-code/qwen-code-core/utils/github-prs.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/utils/github-prs.js')
      >();
    return { ...actual, fetchRemoteWebUrl: mocks.fetchRemoteWebUrl };
  },
);

import {
  collectActivePrWatches,
  parseVerifyPrWatchGate,
  prWatchKey,
  shellWords,
} from './session-pr-watches.js';

const SESSION = '00000000-0000-4000-8000-00000000000a';

// 【補足】/autofix-pr の監視状態 1 件を作るヘルパー。既定は github.com/acme/widgets の PR #42 を
// SESSION が所有し、停止（stopped）も終了（ended）もしていない「有効な監視」。
// overrides で任意のフィールドを上書きできる（スプレッド構文 `...overrides` が後勝ちで上書きする）。
function autofixWatch(overrides: Record<string, unknown> = {}) {
  const pr = (overrides['pr'] as number | undefined) ?? 42;
  const host = (overrides['host'] as string | undefined) ?? 'github.com';
  const repo = (overrides['repo'] as string | undefined) ?? 'acme/widgets';
  return {
    pr,
    repo,
    host,
    url: `https://${host}/${repo}/pull/${pr}`,
    session: SESSION,
    stopped: null,
    ended: null,
    ...overrides,
  };
}

// 【補足】/verify-pr --watch が登録する定期スケジュールタスク 1 件を作るヘルパー。
// 既定は 2 分ごとに繰り返し（recurring）、SESSION に紐づき、gate（実行前に評価されるシェルコマンド）が
// verify-pr-watch-gate.mjs で PR #42 / acme/widgets を指す「有効な監視タスク」。
function cronTask(overrides: Record<string, unknown> = {}) {
  return {
    id: 'task-1',
    cron: '*/2 * * * *',
    prompt: 'verify-pr watch contract',
    recurring: true,
    createdAt: 0,
    lastFiredAt: null,
    sessionId: SESSION,
    gate: 'node /clone/scripts/verify-pr-watch-gate.mjs 42 --repo acme/widgets --cli /bin/qwen',
    ...overrides,
  };
}

// 【補足】全テスト共通の初期状態: 監視ゼロ・タスクゼロ・リモートは github.com/acme/widgets。
// mockReset() で前のテストの戻り値設定や呼び出し履歴を完全に消してから既定値を入れ直す。
beforeEach(() => {
  mocks.listAutofixPrWatches.mockReset();
  mocks.readCronTasks.mockReset();
  mocks.fetchRemoteWebUrl.mockReset();
  mocks.listAutofixPrWatches.mockResolvedValue({
    v: 1,
    available: true,
    watches: [],
  });
  mocks.readCronTasks.mockResolvedValue([]);
  mocks.fetchRemoteWebUrl.mockResolvedValue('https://github.com/acme/widgets');
});

// 【補足】監視キーの正規化。PR バインディング側の URL キー（repoKeyFromWebUrl）と同じ規則で
// 正規化しないと、同じ PR でもキーが一致せず watching の判定を誤る。
describe('prWatchKey', () => {
  it('normalizes host spellings the same way as the binding URL key', () => {
    // Hardcoded expected forms (repoKeyFromWebUrl semantics): a non-default
    // port is dropped, a leading www is stripped. Recomputing the expectation
    // with prWatchKey itself would be self-referential and survive a
    // consistent normalization change on both sides.
    //
    // 日本語
    // 期待値はハードコードした形（repoKeyFromWebUrl の意味論）: 既定以外のポートは落とし、
    // 先頭の www は除去する。期待値を prWatchKey 自身で計算し直すと自己参照になり、
    // 両側で一貫して正規化が変わった場合にもテストが通ってしまう。
    expect(prWatchKey('https://ghe.corp:8443/o/r/pull/42', 42)).toBe(
      'ghe.corp/o/r#42',
    );
    expect(prWatchKey('https://www.github.com/o/r/pull/42', 42)).toBe(
      'github.com/o/r#42',
    );
    expect(prWatchKey('not a url', 42)).toBeUndefined();
  });
});

// 【補足】shellWords はゲートコマンドを POSIX シェルと同じ規則で単語分割する。
// シェル展開（変数・グロブ・コマンド置換・パイプ・リダイレクト等）が絡んで実際の argv を
// 静的に確定できない場合は undefined を返す（推測で argv を作らない）。
describe('shellWords', () => {
  // 【補足】シングルクォート内の空白は 1 つの単語に含まれる。
  it('keeps quoted whitespace as one word', () => {
    expect(shellWords("node x.mjs --state-root '/tmp/pr 16772' 42")).toEqual([
      'node',
      'x.mjs',
      '--state-root',
      '/tmp/pr 16772',
      '42',
    ]);
  });

  // 【補足】ダブルクォート内の \" エスケープ、行末バックスラッシュによる行継続、
  // クォート外の `\ `（エスケープした空白）を正しく扱うことを検証する。
  it('honors double-quote escapes and backslash-newline continuations', () => {
    expect(shellWords('node "a\\"b" c')).toEqual(['node', 'a"b', 'c']);
    expect(shellWords('node \\\n42 --repo a/b')).toEqual([
      'node',
      '42',
      '--repo',
      'a/b',
    ]);
    expect(shellWords('node a\\ b')).toEqual(['node', 'a b']);
  });

  // 【補足】行継続（\ + 改行）自体は文字として残さず、空の単語も生まないことを検証する。
  // 単語の途中での行継続は前後を連結する（「ac + \ + 改行 + me」→ 'acme'）。
  it('drops continuation characters without starting an empty word', () => {
    // Indentation on the continued line is a word separator, not an empty
    // argv element between --repo and its value.
    //
    // 日本語
    // 継続行の先頭のインデントは単語の区切りであり、--repo とその値の間に
    // 空の argv 要素を作るものではない。
    expect(shellWords('node x.mjs --repo \\\n  acme/widgets')).toEqual([
      'node',
      'x.mjs',
      '--repo',
      'acme/widgets',
    ]);
    expect(shellWords('node ac\\\nme/widgets')).toEqual([
      'node',
      'acme/widgets',
    ]);
  });

  // 【補足】単語の先頭にある # 以降はシェルのコメントなので argv に含めない。
  // 単語の途中やクォート内の # は通常の文字として残る。
  it('ends argv at a word-start comment and keeps mid-word # literal', () => {
    expect(
      shellWords('node x.mjs 42 # omit --check for the standing watch'),
    ).toEqual(['node', 'x.mjs', '42']);
    expect(shellWords('node x.mjs a#b')).toEqual(['node', 'x.mjs', 'a#b']);
    expect(shellWords("node x.mjs '#check'")).toEqual([
      'node',
      'x.mjs',
      '#check',
    ]);
  });

  // 【補足】クォートされていないグロブ（* ? [ ]）やブレース展開（{a,b}）は、シェルが実行時に
  // ファイル名などへ展開しうるので argv を確定できず undefined。クォート内ならそのまま文字列。
  it('returns undefined for unquoted glob and brace expansion characters', () => {
    expect(shellWords('node x.mjs --repo acme/*')).toBeUndefined();
    expect(shellWords('node x.mjs 4?')).toBeUndefined();
    expect(shellWords('node x.mjs [ab]')).toBeUndefined();
    expect(shellWords('node x.mjs {a,b}')).toBeUndefined();
    expect(shellWords("node x.mjs 'acme/*'")).toEqual([
      'node',
      'x.mjs',
      'acme/*',
    ]);
  });

  // 【補足】区切りはシェルの IFS（スペース・タブ・改行）だけ。NBSP（\u00A0）や CR（\r）のような
  // その他の空白文字は単語の一部として残すことを検証する。
  it('splits only on shell IFS, keeping other Unicode whitespace literal', () => {
    // NBSP / CR are not shell word separators: splitting on them would invent
    // an argv the real gate never sees (a false live watch).
    // NBSP / CR はシェルの単語区切りではない: これらで分割すると、実際のゲートが
    // 決して受け取らない argv をでっち上げることになる（偽の「監視中」判定）。
    expect(shellWords('node x.mjs --repo acme/widgets\u00A042')).toEqual([
      'node',
      'x.mjs',
      '--repo',
      'acme/widgets\u00A042',
    ]);
    expect(shellWords('node x.mjs\ra/b')).toEqual(['node', 'x.mjs\ra/b']);
    expect(shellWords('node\tx.mjs 42')).toEqual(['node', 'x.mjs', '42']);
  });

  // 【補足】argv を静的に確定できないケースの一覧: 閉じていないクォート、$ による変数展開、
  // バッククォートのコマンド置換、パイプ、リダイレクト、複数コマンド（改行区切り）、
  // 末尾の孤立したバックスラッシュ。いずれも undefined を返す。
  it('returns undefined when argv cannot be determined', () => {
    expect(shellWords("node 'unterminated")).toBeUndefined();
    expect(shellWords('node "unterminated')).toBeUndefined();
    expect(shellWords('node $HOME/x.mjs')).toBeUndefined();
    expect(shellWords('node `which x`')).toBeUndefined();
    expect(shellWords('node "a$HOME"')).toBeUndefined();
    expect(shellWords('node x.mjs | tee log')).toBeUndefined();
    expect(shellWords('node x.mjs > out')).toBeUndefined();
    expect(shellWords('node x.mjs\nnode y.mjs')).toBeUndefined();
    expect(shellWords('node trailing\\')).toBeUndefined();
  });
});

// 【補足】parseVerifyPrWatchGate は cron タスクのゲートコマンドを解析し、
//  - { kind: 'watch', repo, pr }: verify-pr-watch-gate.mjs を監視モードで実行すると確定
//  - { kind: 'none' }: 監視ではないと確定（スクリプトを実行しない、引数不正でスクリプトが即失敗する等）
//  - { kind: 'unknown' }: 判定不能（シェル展開が絡む、想定外の形）
// のいずれかを返す。unknown は呼び出し側で「ワークスペース全体を不明扱い（フェイルオープン）」にし、
// none は「監視なし」と確定させるので、両者の取り違えが重大な誤動作につながる。
describe('parseVerifyPrWatchGate', () => {
  // 【補足】スキル（/verify-pr）が規約どおり生成する標準形のゲートを読めることを検証する。
  it('reads the PR and repo from the skill-contract gate', () => {
    expect(
      parseVerifyPrWatchGate(
        'node /clone/scripts/verify-pr-watch-gate.mjs 42 --repo acme/widgets --cli /bin/qwen',
      ),
    ).toEqual({ kind: 'watch', repo: 'acme/widgets', pr: 42 });
  });

  // 【補足】空白を含むクォート付きスクリプトパスや、フラグと位置引数の順序違いも受け付ける。
  it('accepts a quoted script path and varied flag order', () => {
    expect(
      parseVerifyPrWatchGate(
        'node "/path with space/scripts/verify-pr-watch-gate.mjs" --cli /bin/qwen --repo acme/widgets 42',
      ),
    ).toEqual({ kind: 'watch', repo: 'acme/widgets', pr: 42 });
  });

  // 【補足】値を取るフラグ（--state-root 等）は次の単語を値として消費する。ゲートスクリプト本体の
  // 引数解析（parseArgs）と同じ規則にしないと、フラグの値を PR 番号と誤読してしまう。
  it('consumes value flags like the gate script parseArgs', () => {
    // --state-root eats the numeric value; the PR is the positional 42.
    // --state-root が数値の値を消費するので、PR は位置引数の 42 である。
    expect(
      parseVerifyPrWatchGate(
        'node /clone/scripts/verify-pr-watch-gate.mjs --state-root 2026 42 --repo acme/widgets --cli /bin/qwen',
      ),
    ).toEqual({ kind: 'watch', repo: 'acme/widgets', pr: 42 });
  });

  // 【補足】クォートされたフラグ値の中に数字と空白があっても、単純な空白分割をせず
  // 正しい PR 番号を読むことを検証する（shellWords を使う理由の実例）。
  it('reads the real PR when a quoted flag value contains digits and spaces', () => {
    // The shell passes '/tmp/pr 16772' as ONE argument; a whitespace split
    // would misread 16772 as the PR and stamp the real PR watching:false.
    // シェルは '/tmp/pr 16772' を 1 つの引数として渡す。空白で分割すると 16772 を PR と
    // 誤読し、本当の PR に watching:false を付けてしまう。
    expect(
      parseVerifyPrWatchGate(
        "node scripts/verify-pr-watch-gate.mjs --state-root '/tmp/pr 16772' 42 --repo acme/widgets --cli /bin/echo",
      ),
    ).toEqual({ kind: 'watch', repo: 'acme/widgets', pr: 42 });
  });

  // 【補足】行継続（\ + 改行）で複数行に書かれたゲートも読めることを検証する。
  it('reads a gate written with backslash-newline continuations', () => {
    expect(
      parseVerifyPrWatchGate(
        'node scripts/verify-pr-watch-gate.mjs \\\n42 --repo acme/widgets',
      ),
    ).toEqual({ kind: 'watch', repo: 'acme/widgets', pr: 42 });
  });

  // 【補足】--repo の値が次行（インデント付き）に継続されていても正しく読めることを検証する。
  it('reads a continued --repo value with indentation on the next line', () => {
    // Reviewer repro: the continuation must not push an empty word that
    // --repo then consumes, turning a live watch into a known "no watch".
    // レビュアーによる再現例: 行継続が空の単語を生み、それを --repo が値として消費して、
    // 有効な監視が「監視なし」と確定されてしまうことがあってはならない。
    expect(
      parseVerifyPrWatchGate(
        'node scripts/verify-pr-watch-gate.mjs 42 --cli /bin/echo --repo \\\n  acme/widgets',
      ),
    ).toEqual({ kind: 'watch', repo: 'acme/widgets', pr: 42 });
  });

  // 【補足】末尾のコメントは無視する。コメント内に --check（単発確認モードのフラグ）が書かれていても
  // 単発実行とは見なさないことを検証する。
  it('ignores a trailing comment, including one that names --check', () => {
    // Reviewer repro: the shell never passes the comment to the script, so
    // a --check inside it must not read as a one-shot probe invocation.
    // レビュアーによる再現例: シェルはコメントをスクリプトに渡さないので、その中の --check を
    // 単発の確認（probe）実行と読んではならない。
    expect(
      parseVerifyPrWatchGate(
        'node scripts/verify-pr-watch-gate.mjs 42 --repo acme/widgets --cli /bin/echo # omit --check for the standing watch',
      ),
    ).toEqual({ kind: 'watch', repo: 'acme/widgets', pr: 42 });
  });

  // 【補足】最初の位置引数が空文字列ならスクリプト自体がエラー終了する（＝ゲートは発火しない）ので、
  // その挙動に合わせて none を返す。後ろの 42 を PR と読み進めてはならない。
  it('mirrors the script rejecting an empty first positional', () => {
    // Number('') is 0 — the script throws on it, so the gate never fires
    // and detection must not skip ahead to the later 42.
    // Number('') は 0 になる — スクリプトはこれで例外を投げるのでゲートは発火せず、
    // 検出処理は後ろの 42 まで読み飛ばしてはならない。
    expect(
      parseVerifyPrWatchGate(
        'node scripts/verify-pr-watch-gate.mjs "" 42 --repo acme/widgets',
      ),
    ).toEqual({ kind: 'none' });
  });

  // 【補足】--repo の値がグロブ（acme/*）なら、シェル展開の結果が分からないので unknown。
  it('returns unknown for a gate whose repo is a glob', () => {
    // The shell could expand acme/* to the real repo — a literal read
    // would confirm "no watch" on a gate that actually fires.
    // シェルは acme/* を実在のリポジトリに展開しうる — 文字どおりに読むと、実際には
    // 発火するゲートを「監視なし」と確定してしまう。
    expect(
      parseVerifyPrWatchGate(
        'node scripts/verify-pr-watch-gate.mjs 42 --repo acme/*',
      ),
    ).toEqual({ kind: 'unknown' });
  });

  // 【補足】スクリプト名がコメント内にしか現れないゲートは、何も実行しないと静的に確定できるので
  // unknown ではなく none を返す（unknown だとワークスペース全体が不明扱いになってしまう）。
  it('confirms no watch for a gate that only names the script in a comment', () => {
    // The shell runs nothing here; a whole-workspace fail-open on this
    // determinable none would silently disable the gate for every session.
    // ここではシェルは何も実行しない。確定できる none なのにワークスペース全体を
    // フェイルオープンにすると、全セッションのゲートが黙って無効になってしまう。
    expect(
      parseVerifyPrWatchGate(
        '# node /clone/scripts/verify-pr-watch-gate.mjs 42 --repo acme/widgets',
      ),
    ).toEqual({ kind: 'none' });
    expect(
      parseVerifyPrWatchGate(
        'node /clone/scripts/other.mjs 42 # verify-pr-watch-gate.mjs',
      ),
    ).toEqual({ kind: 'none' });
  });

  // 【補足】実行される単語そのものが verify-pr-watch-gate.mjs でない場合（名前が似ている別スクリプト、
  // 別コマンドの引数として名前が出るだけ、bash -c の文字列内）は watch と読まず unknown にする。
  it('does not read a lookalike or embedded script name as the executed probe', () => {
    // suffix-lookalike: a different script whose name ends with the probe's.
    // 接尾辞が似ているケース: 名前の末尾が確認スクリプトと同じだけの別スクリプト。
    expect(
      parseVerifyPrWatchGate(
        'node /tmp/not-verify-pr-watch-gate.mjs 42 --repo acme/widgets',
      ),
    ).toEqual({ kind: 'unknown' });
    // script-in-quoted-other: the name is another command's argument.
    // 別コマンドのクォート内にあるケース: その名前は別コマンドの引数にすぎない。
    expect(
      parseVerifyPrWatchGate(
        'node /tmp/other.mjs "verify-pr-watch-gate.mjs" 42 --repo acme/widgets',
      ),
    ).toEqual({ kind: 'unknown' });
    // A quoted interpreter payload could still execute the probe.
    // クォートされたインタープリター用の文字列（bash -c '...'）は、それでも確認スクリプトを実行しうる。
    expect(
      parseVerifyPrWatchGate(
        "bash -c 'node scripts/verify-pr-watch-gate.mjs 42 --repo acme/widgets'",
      ),
    ).toEqual({ kind: 'unknown' });
  });

  // 【補足】スクリプトを直接実行する形（./scripts/...）や、先頭に環境変数代入（GH_HOST=...）が付く形も
  // watch として読む。node のオプション（--inspect）が前に付く形はモデル化していないので unknown。
  it('reads the executed script word in direct and assignment-prefixed gates', () => {
    expect(
      parseVerifyPrWatchGate(
        './scripts/verify-pr-watch-gate.mjs 42 --repo acme/widgets',
      ),
    ).toEqual({ kind: 'watch', repo: 'acme/widgets', pr: 42 });
    expect(
      parseVerifyPrWatchGate(
        'GH_HOST=ghe.corp node scripts/verify-pr-watch-gate.mjs 42 --repo acme/widgets',
      ),
    ).toEqual({ kind: 'watch', repo: 'acme/widgets', pr: 42 });
    // A node flag before the script is a shape we do not model: fail open.
    // スクリプトの前に node のフラグがある形はモデル化していない: フェイルオープンにする。
    expect(
      parseVerifyPrWatchGate(
        'node --inspect scripts/verify-pr-watch-gate.mjs 42 --repo acme/widgets',
      ),
    ).toEqual({ kind: 'unknown' });
  });

  // 【補足】スクリプト名が行継続やクォート境界で分断されていても、シェルが結合した後の単語で
  // 判定するので watch と読めることを検証する（生テキストの部分一致では判定しない理由）。
  it('reads a probe name assembled by a continuation or across a quote boundary', () => {
    // The raw text does not contain the contiguous script name, but the
    // shell joins it into the executed word — a raw-text pre-check would
    // misread these live watches as a confirmed none.
    //
    // 日本語
    // 生テキストには連続したスクリプト名が含まれないが、シェルはそれを実行される単語へ
    // 結合する — 生テキストでの事前チェックだと、これらの有効な監視を「確定した none」と誤読する。
    expect(
      parseVerifyPrWatchGate(
        'node /clone/scripts/verify-pr-watch-\\\ngate.mjs 42 --repo acme/widgets --cli /bin/qwen',
      ),
    ).toEqual({ kind: 'watch', repo: 'acme/widgets', pr: 42 });
    expect(
      parseVerifyPrWatchGate(
        'node "/clone/scripts/verify-pr-watch-"gate.mjs 42 --repo acme/widgets',
      ),
    ).toEqual({ kind: 'watch', repo: 'acme/widgets', pr: 42 });
  });

  // 【補足】node を絶対パスで指定した形や、ダブルクォート内での行継続を含む値も読めることを検証する。
  it('reads an absolute interpreter path and an in-quote continued value', () => {
    expect(
      parseVerifyPrWatchGate(
        '/usr/local/bin/node scripts/verify-pr-watch-gate.mjs 42 --repo acme/widgets',
      ),
    ).toEqual({ kind: 'watch', repo: 'acme/widgets', pr: 42 });
    expect(
      parseVerifyPrWatchGate(
        'node scripts/verify-pr-watch-gate.mjs 42 --repo "acme/\\\nwidgets"',
      ),
    ).toEqual({ kind: 'watch', repo: 'acme/widgets', pr: 42 });
  });

  // 【補足】スクリプト名は確かにあるが argv を確定できない（閉じないクォート、変数 $PR、パイプ）場合は
  // unknown を返す。
  it('returns unknown when the gate names the script but argv is undeterminable', () => {
    expect(
      parseVerifyPrWatchGate(
        "node scripts/verify-pr-watch-gate.mjs '/tmp/pr 16772 42 --repo acme/widgets",
      ),
    ).toEqual({ kind: 'unknown' });
    expect(
      parseVerifyPrWatchGate(
        'node scripts/verify-pr-watch-gate.mjs "$PR" --repo acme/widgets',
      ),
    ).toEqual({ kind: 'unknown' });
    expect(
      parseVerifyPrWatchGate(
        'node scripts/verify-pr-watch-gate.mjs 42 --repo acme/widgets | tee log',
      ),
    ).toEqual({ kind: 'unknown' });
  });

  // 【補足】最初の位置引数が正の整数でない（'foo'）ならスクリプトは即エラー終了するので none。
  it('confirms no watch for a gate whose first positional is not a positive integer', () => {
    // The script throws on 'foo' (NaN) — the gate never runs, so it is no
    // watch; detection must not skip ahead to the later 42.
    // スクリプトは 'foo'（NaN）で例外を投げる — ゲートは実行されないので監視ではない。
    // 検出処理は後ろの 42 まで読み飛ばしてはならない。
    expect(
      parseVerifyPrWatchGate(
        'node /clone/scripts/verify-pr-watch-gate.mjs foo 42 --repo acme/widgets',
      ),
    ).toEqual({ kind: 'none' });
  });

  // 【補足】--check / --claim / --release は単発の操作であり常駐監視ではないので none。
  it('confirms no watch for one-shot probe invocations (check/claim/release)', () => {
    for (const flag of ['--check', '--claim', '--release']) {
      expect(
        parseVerifyPrWatchGate(
          `node /clone/scripts/verify-pr-watch-gate.mjs 42 ${flag} --repo acme/widgets`,
        ),
      ).toEqual({ kind: 'none' });
    }
  });

  // 【補足】ゲートが無い、別スクリプト、PR 番号が無い、--repo が無い、repo が owner/name 形式でない
  // 場合はすべて none。
  it('confirms no watch for gates without the script, the number, or the repo', () => {
    expect(parseVerifyPrWatchGate(undefined)).toEqual({ kind: 'none' });
    expect(
      parseVerifyPrWatchGate('node /clone/scripts/other.mjs 42 --repo a/b'),
    ).toEqual({ kind: 'none' });
    expect(
      parseVerifyPrWatchGate(
        'node /clone/scripts/verify-pr-watch-gate.mjs --repo acme/widgets',
      ),
    ).toEqual({ kind: 'none' });
    expect(
      parseVerifyPrWatchGate(
        'node /clone/scripts/verify-pr-watch-gate.mjs 42 --cli /bin/qwen',
      ),
    ).toEqual({ kind: 'none' });
    expect(
      parseVerifyPrWatchGate(
        'node /clone/scripts/verify-pr-watch-gate.mjs 42 --repo not-a-repo',
      ),
    ).toEqual({ kind: 'none' });
  });

  // 【補足】/autofix-pr 側のゲート（autofix-pr snapshot ... --gate）を verify-pr の監視と誤読しない。
  // autofix-pr の監視は状態ファイル側から別途集計されるため、ここで数えると二重計上になる。
  it('does not read an autofix-pr snapshot gate as a verify-pr watch', () => {
    expect(
      parseVerifyPrWatchGate(
        '"${QWEN_CODE_CLI:-qwen}" autofix-pr snapshot 42 --gate --repo acme/widgets --host github.com --session s',
      ),
    ).toEqual({ kind: 'none' });
  });
});

// 【補足】collectActivePrWatches は 2 つの情報源を統合し、Map<sessionId, Set<監視キー>> を返す。
// どれか 1 つでも確実に読めない場合は部分的なマップではなく undefined（不明）を返す。
// `watches?.get(...)` はオプショナルチェーン（undefined なら例外にせず undefined を返す）。
describe('collectActivePrWatches', () => {
  // 【補足】/autofix-pr の有効な監視が、所有セッションのキー集合に入ることを検証する。
  it('collects autofix-pr watches owned by a session', async () => {
    mocks.listAutofixPrWatches.mockResolvedValue({
      v: 1,
      available: true,
      watches: [autofixWatch()],
    });
    const watches = await collectActivePrWatches('/ws');
    expect(watches?.get(SESSION)).toEqual(
      new Set([prWatchKey('https://github.com/acme/widgets/pull/42', 42)]),
    );
  });

  // 【補足】GitHub Enterprise のようにポート付きホスト（ghe.corp:8443）でも、バインディング側と同じく
  // ポートを落としたキーで登録されることを検証する。
  it('matches an enterprise-port watch against the binding URL key', async () => {
    mocks.listAutofixPrWatches.mockResolvedValue({
      v: 1,
      available: true,
      watches: [autofixWatch({ host: 'ghe.corp:8443' })],
    });
    const watches = await collectActivePrWatches('/ws');
    // The bindings route looks up with prWatchKey(bindingUrl, number),
    // which drops the port — the watch must land on that exact key.
    // バインディングのルートは prWatchKey(bindingUrl, number) で検索し、そこではポートが
    // 落とされる — 監視もまさにそのキーに登録されなければならない。
    expect(watches?.get(SESSION)?.has('ghe.corp/acme/widgets#42')).toBe(true);
  });

  // 【補足】停止済み（stopped）・終了済み（ended）・所有セッションなし（session が空）の状態は
  // 有効な監視として数えないことを検証する。
  it('excludes stopped, ended, and unowned autofix-pr states', async () => {
    mocks.listAutofixPrWatches.mockResolvedValue({
      v: 1,
      available: true,
      watches: [
        autofixWatch({ pr: 1, stopped: 'merged' }),
        autofixWatch({ pr: 2, ended: { at: 'x', reason: 'cleanup' } }),
        autofixWatch({ pr: 3, session: '' }),
      ],
    });
    const watches = await collectActivePrWatches('/ws');
    expect(watches?.size).toBe(0);
  });

  // 【補足】/verify-pr --watch の定期タスクが、紐づくセッションのキー集合に入ることを検証する。
  it('collects verify-pr watch tasks bound to a session', async () => {
    mocks.readCronTasks.mockResolvedValue([cronTask()]);
    const watches = await collectActivePrWatches('/ws');
    expect(watches?.get(SESSION)).toEqual(
      new Set([prWatchKey('https://github.com/acme/widgets/pull/42', 42)]),
    );
  });

  // 【補足】2 つのセッションのタスクが混在しても、各セッションには自分のタスクの監視だけが入る。
  it('keys each session only its own watches (per-session attribution)', async () => {
    // Swapping the session attribution would hand one session's watch to the
    // other and gate the wrong bindings.
    // セッションの帰属を取り違えると、あるセッションの監視が別のセッションに渡り、
    // 誤ったバインディングにゲートがかかってしまう。
    const OTHER = '00000000-0000-4000-8000-00000000000b';
    mocks.readCronTasks.mockResolvedValue([
      cronTask({ id: 't-a', sessionId: SESSION }),
      cronTask({
        id: 't-b',
        sessionId: OTHER,
        gate: 'node scripts/verify-pr-watch-gate.mjs 7 --repo acme/gadgets --cli /bin/qwen',
      }),
    ]);
    const watches = await collectActivePrWatches('/ws');
    expect(watches?.get(SESSION)).toEqual(
      new Set(['github.com/acme/widgets#42']),
    );
    expect(watches?.get(OTHER)).toEqual(new Set(['github.com/acme/gadgets#7']));
  });

  // 【補足】末尾コメントに --check を含むゲート（parseVerifyPrWatchGate の同名テストの再現例）が、
  // collectActivePrWatches 全体を通しても監視として集計されることを検証する。
  it('collects a watch whose gate ends in a comment naming --check', async () => {
    // The reviewer repro end to end: a known-empty map here would stamp
    // watching:false on the live watch and drop its events under the gate.
    // レビュアーによる再現例をエンドツーエンドで確認する: ここで「空と確定したマップ」を返すと、
    // 有効な監視に watching:false が付き、ゲートの下でそのイベントが捨てられてしまう。
    mocks.readCronTasks.mockResolvedValue([
      cronTask({
        gate: 'node scripts/verify-pr-watch-gate.mjs 42 --repo acme/widgets --cli /bin/echo # omit --check for the standing watch',
      }),
    ]);
    const watches = await collectActivePrWatches('/ws');
    expect(watches?.get(SESSION)).toEqual(
      new Set(['github.com/acme/widgets#42']),
    );
  });

  // 【補足】verify-pr のゲートにはホスト名が無いので、ワークスペースの git リモートのホスト
  // （ここでは GHE の ghe.corp）を使ってキーを作ることを検証する。
  it('keys a verify-pr watch with the workspace remote host (GHE)', async () => {
    // A hardcoded github.com key would never match the ghe.corp binding:
    // watching:false on a live watch is a delivery ban, not fail-open.
    // github.com をハードコードしたキーでは ghe.corp のバインディングに決して一致しない:
    // 有効な監視に watching:false を付けるのは配信の禁止であり、フェイルオープンではない。
    mocks.fetchRemoteWebUrl.mockResolvedValue('https://ghe.corp/acme/widgets');
    mocks.readCronTasks.mockResolvedValue([cronTask()]);
    const watches = await collectActivePrWatches('/ws');
    expect(watches?.get(SESSION)).toEqual(
      new Set(['ghe.corp/acme/widgets#42']),
    );
  });

  // 【補足】verify-pr の監視があるのにリモートの URL が取れない（ホストを決められない）場合は undefined。
  it('fails open when a verify-pr watch needs keying but the remote is unresolvable', async () => {
    mocks.fetchRemoteWebUrl.mockResolvedValue(undefined);
    mocks.readCronTasks.mockResolvedValue([cronTask()]);
    expect(await collectActivePrWatches('/ws')).toBeUndefined();
  });

  // 【補足】verify-pr の監視が 1 つも無ければ、リモート URL の取得（git 呼び出し）自体を行わない
  // （不要な外部コマンド実行を避ける最適化の確認）。
  it('does not resolve the remote when no verify-pr watch needs keying', async () => {
    mocks.readCronTasks.mockResolvedValue([cronTask({ gate: 'echo hello' })]);
    const watches = await collectActivePrWatches('/ws');
    expect(watches?.size).toBe(0);
    expect(mocks.fetchRemoteWebUrl).not.toHaveBeenCalled();
  });

  // 【補足】コメント内にしかスクリプト名が無いタスクが混ざっても、それは none と確定できるので、
  // マップ全体を undefined にせず他のタスクの監視を返すことを検証する。
  it('keeps a defined map when a task gate only names the script in a comment', async () => {
    // unknown here would fail the WHOLE workspace open and silently disable
    // the gate for every review/verify session in the clone.
    // ここで unknown にするとワークスペース全体がフェイルオープンになり、そのクローン内の
    // すべての review/verify セッションのゲートが黙って無効になってしまう。
    mocks.readCronTasks.mockResolvedValue([
      cronTask(),
      cronTask({
        id: 't-commented',
        gate: '# node scripts/verify-pr-watch-gate.mjs 7 --repo acme/other',
      }),
    ]);
    const watches = await collectActivePrWatches('/ws');
    expect(watches?.get(SESSION)).toEqual(
      new Set(['github.com/acme/widgets#42']),
    );
  });

  // 【補足】無効化（enabled: false）・非繰り返し・セッション未紐づけ・無関係なゲートのタスクは
  // 監視として数えないことを検証する。
  it('excludes disabled, non-recurring, unbound, and malformed-gate tasks', async () => {
    mocks.readCronTasks.mockResolvedValue([
      cronTask({ id: 't1', enabled: false }),
      cronTask({ id: 't2', recurring: false }),
      cronTask({ id: 't3', sessionId: undefined }),
      cronTask({ id: 't4', gate: 'echo hello' }),
    ]);
    const watches = await collectActivePrWatches('/ws');
    expect(watches?.size).toBe(0);
  });

  // 【補足】スクリプト名はあるが argv を確定できないゲートが 1 つでもあれば、他に確定した監視が
  // あってもマップ全体を undefined（不明）にすることを検証する。
  it('fails open when any task gate names the script but is unparseable', async () => {
    // An undeterminable argv must not become a known "no watch" map: the
    // real PR would be stamped watching:false and lose its events.
    // 確定できない argv を「監視なし」と確定したマップにしてはならない: 実際の PR に
    // watching:false が付き、そのイベントが失われてしまう。
    mocks.readCronTasks.mockResolvedValue([
      cronTask(),
      cronTask({
        id: 't-unknown',
        gate: 'node scripts/verify-pr-watch-gate.mjs "$PR" --repo acme/widgets',
      }),
    ]);
    expect(await collectActivePrWatches('/ws')).toBeUndefined();
  });

  // 【補足】同じセッションについて autofix-pr と verify-pr の両方の監視を和集合にまとめ、
  // リポジトリ名の大文字（Acme/Widgets）は小文字に正規化してキーにすることを検証する。
  it('unions both sources per session and lowercases the repo key', async () => {
    mocks.listAutofixPrWatches.mockResolvedValue({
      v: 1,
      available: true,
      watches: [autofixWatch({ pr: 7, repo: 'Acme/Widgets' })],
    });
    mocks.readCronTasks.mockResolvedValue([cronTask()]);
    const watches = await collectActivePrWatches('/ws');
    expect(watches?.get(SESSION)).toEqual(
      new Set([
        prWatchKey('https://github.com/acme/widgets/pull/7', 7),
        prWatchKey('https://github.com/acme/widgets/pull/42', 42),
      ]),
    );
  });

  // 【補足】autofix-pr の一覧取得が例外（git の停止など）で失敗したら undefined。
  it('returns undefined when the autofix-pr listing fails (fail-open)', async () => {
    mocks.listAutofixPrWatches.mockRejectedValue(new Error('git stalled'));
    mocks.readCronTasks.mockResolvedValue([cronTask()]);
    expect(await collectActivePrWatches('/ws')).toBeUndefined();
  });

  // 【補足】例外を投げない失敗形（available: false）も undefined として扱うことを検証する。
  it('returns undefined when the worktree enumeration is unavailable', async () => {
    // cloneWorktreesOf swallows git failures into available:false — a
    // non-throwing detection failure must not read as "no watches".
    // cloneWorktreesOf は git の失敗を握りつぶして available:false にする — 例外を
    // 投げない検出失敗を「監視なし」と読んではならない。
    mocks.listAutofixPrWatches.mockResolvedValue({
      v: 1,
      available: false,
      watches: [],
    });
    mocks.readCronTasks.mockResolvedValue([cronTask()]);
    expect(await collectActivePrWatches('/ws')).toBeUndefined();
  });

  // 【補足】一部の状態ファイルが読めない（unreadable に要素がある）場合も、部分的な一覧を返さず
  // undefined にすることを検証する。
  it('returns undefined when any state file is unreadable', async () => {
    // runStatus reports per-file read failures in unreadable[] without
    // throwing; a partial listing must not stamp watching:false on the
    // failed PR's active watch.
    //
    // 日本語
    // runStatus はファイルごとの読み込み失敗を例外にせず unreadable[] で報告する。
    // 部分的な一覧によって、読み込みに失敗した PR の有効な監視に watching:false を付けてはならない。
    mocks.listAutofixPrWatches.mockResolvedValue({
      v: 1,
      available: true,
      watches: [autofixWatch()],
      unreadable: [{ pr: 99, error: 'corrupt' }],
    });
    expect(await collectActivePrWatches('/ws')).toBeUndefined();
  });

  // 【補足】定期タスクファイルが壊れていて読めない場合も undefined（フェイルオープン）。
  it('returns undefined when the cron file is unreadable (fail-open)', async () => {
    mocks.readCronTasks.mockRejectedValue(new Error('Malformed JSON'));
    expect(await collectActivePrWatches('/ws')).toBeUndefined();
  });
});
