/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile, execFileSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  STATUS_CONTEXT,
  mainContract,
  run,
} from '../check-contract-open-prs.js';
import {
  CONTRACT_DOCUMENT,
  CONTRACT_DOCUMENT_PREDECESSOR,
} from '../contract-version-utils.js';

// 【補足】このファイルの役割: scripts/check-contract-open-prs.js のテスト。
// このスクリプトは managed-agent-server の OpenAPI 契約ドキュメント（info.version を持つ JSON）を
// 変更している「main 向けのオープン PR」をすべて調べ、各 PR の宣言バージョンが
//   - main の現在のバージョンより進んでいるか（同じ／低ければ failure）
//   - 他のオープン PR と同じバージョンを奪い合っていないか（あれば説明文で PR 番号を列挙）
// を判定して、各 PR の head コミットに GitHub のコミットステータス（commit status）を付ける。
// .github/workflows/sdk-java-contract-open-prs.yml から main への push 時と定期実行で呼ばれる。
// テストでは GitHub CLI（gh）を偽関数 fakeGh に差し替え、API 呼び出しと投稿内容を記録して検証する。
// 後半の describe では、PATH 上に偽 gh を置いて CLI として実行した場合の振る舞いも確認する。
const script = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  'check-contract-open-prs.js',
);
const MAIN_SHA = 'fbde5cf0'.padEnd(40, '0');

// 【補足】テスト用の契約ドキュメント（OpenAPI JSON）文字列を作るヘルパー。note を変えると
// 同じバージョンでも内容が異なる（＝「バイト単位で main と同一」ではない）ドキュメントになる。
const document = (version, note = 'a') =>
  JSON.stringify({ openapi: '3.1.0', info: { title: 't', version }, note });
const MAIN_TEXT = document('1.38.0', 'main');

// 【補足】各テストごとに一時ディレクトリ root を作り、そこを「main のチェックアウト」に見立てて
// MAIN_TEXT（バージョン 1.38.0）の契約ドキュメントを置く。
let root;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'check-contract-open-prs-'));
  const file = join(root, CONTRACT_DOCUMENT);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${MAIN_TEXT}\n`);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

// An open PR as the API lists it: every path ADDED unless given as
// [path, changeType]. `doc` is the document text its head answers through
// the contents API (null means the API cannot answer it), `current` the
// status its last commit carries, `currentOid` that commit when it is not
// the head.
//
// 日本語
// API が返す形のオープン PR を作るヘルパー。files の各要素は文字列なら変更種別 ADDED、
// [path, changeType] の配列なら指定した種別として扱う。extra で渡す主なフィールド:
//   - `doc`: その PR の head に対し contents API が返すドキュメント本文（null は API が答えられない＝読めない）
//   - `current`: 最後のコミットに既に付いているステータス
//   - `currentOid`: 最後のコミットが head でない場合のそのコミット SHA
// 【補足】headRefOid は PR 番号を 'a' で 40 文字に埋めた疑似 SHA。投稿先パスから PR 番号を逆算できる。
const pr = (number, files, extra = {}) => ({
  number,
  headRefOid: String(number).padEnd(40, 'a'),
  files: files.map((file) =>
    Array.isArray(file)
      ? { path: file[0], changeType: file[1] }
      : { path: file, changeType: 'ADDED' },
  ),
  ...extra,
});
// 【補足】「契約ドキュメントを変更している」ファイルエントリを作る短縮形。
const touching = (changeType = 'ADDED') => [CONTRACT_DOCUMENT, changeType];

// A fake `gh` serving the PR list two PRs per page and each PR's files two
// per page, so both cursors are exercised, answering each touching PR's
// document from `doc`, and recording every call.
//
// 日本語
// 偽の `gh` を作る。PR 一覧は 1 ページ 2 件ずつ、各 PR のファイル一覧も 1 ページ 2 件ずつ返すので、
// 両方のページング用カーソル（cursor）が必ず使われる。契約ドキュメントを変更している PR については
// `doc` の内容をドキュメントとして返し、すべての呼び出しを記録する。
// 【補足】gh の呼び出しは 4 種類に分岐する:
//   1. `gh api graphql ...` で PR 一覧クエリ → PR ノード（ファイル一覧の 1 ページ目つき）を返す
//   2. `gh api graphql ...` で個別 PR のファイル一覧の続きクエリ → 指定カーソル以降のファイルを返す
//   3. `gh api repos/.../contents/<doc>?ref=<sha>` → base64 でドキュメント本文を返す（無ければ 404 を投げる）
//   4. `gh api --method POST repos/.../statuses/<sha>` → ステータス投稿。failPost の SHA なら失敗させる
// オプション: failPost＝投稿を失敗させる SHA の一覧、graphqlError＝GraphQL 呼び出しを例外にする。
// 戻り値の posts() は記録から POST 呼び出しだけを取り出し、検証しやすい形に整形する。
function fakeGh(prs, { failPost = [], graphqlError } = {}) {
  const calls = [];
  // 【補足】`-f key=value`（文字列）と `-F key=value`（型付き。数値などとして送られる）を解析し、
  // { key: { value, typed } } の形にまとめる。typed は -F かどうか。
  const flags = (args) => {
    const out = {};
    for (let index = 0; index < args.length; index += 1) {
      if (args[index] === '-f' || args[index] === '-F') {
        const [key, ...value] = args[index + 1].split('=');
        out[key] = { value: value.join('='), typed: args[index] === '-F' };
      }
    }
    return out;
  };
  const filePage = (files, cursor) => {
    const start = Number(cursor ?? 0);
    const end = start + 2;
    return {
      pageInfo: { hasNextPage: end < files.length, endCursor: String(end) },
      nodes: files.slice(start, end),
    };
  };
  const gh = async (args) => {
    calls.push(args);
    const f = flags(args);
    if (args[1] === 'graphql') {
      if (graphqlError) throw new Error(graphqlError);
      expect(f.owner.value).toBe('QwenLM');
      expect(f.name.value).toBe('qwen-code');
      if (f.query.value.includes('pullRequests(')) {
        expect(f.query.value).toContain('states: OPEN, baseRefName: "main"');
        // The last commit is the head; the fake serves `current` for it.
        // 最後のコミットが head。偽 gh はそのコミットに対して `current` のステータスを返す。
        expect(f.query.value).toContain('commits(last: 1)');
        expect(f.query.value).toContain(`context(name: "${STATUS_CONTEXT}")`);
        const start = Number(f.cursor?.value ?? 0);
        const end = start + 2;
        return JSON.stringify({
          data: {
            repository: {
              pullRequests: {
                pageInfo: {
                  hasNextPage: end < prs.length,
                  endCursor: String(end),
                },
                nodes: prs.slice(start, end).map((node) => ({
                  number: node.number,
                  headRefOid: node.headRefOid,
                  changedFiles: node.changedFiles ?? node.files.length,
                  commits: {
                    nodes: [
                      {
                        commit: {
                          oid: node.currentOid ?? node.headRefOid,
                          status: node.current
                            ? { context: node.current }
                            : null,
                        },
                      },
                    ],
                  },
                  files: filePage(node.files),
                })),
              },
            },
          },
        });
      }
      // GraphQL rejects a string where the query declares Int!.
      // クエリが Int! と宣言している引数に文字列を渡すと GraphQL は拒否する（だから -F で送る必要がある）。
      expect(f.number.typed).toBe(true);
      const target = prs.find((node) => node.number === Number(f.number.value));
      return JSON.stringify({
        data: {
          repository: {
            pullRequest: { files: filePage(target.files, f.cursor.value) },
          },
        },
      });
    }
    if (args[1] !== '--method') {
      // The contents API: repos/<repo>/contents/<document>?ref=<sha>.
      // contents API（ファイル内容取得）: repos/<repo>/contents/<document>?ref=<sha>。
      const [endpoint, query] = args[1].split('?');
      const sha = new URLSearchParams(query).get('ref');
      const target = prs.find((node) => node.headRefOid === sha);
      expect(endpoint).toBe(
        `repos/QwenLM/qwen-code/contents/${target?.documentPath ?? CONTRACT_DOCUMENT}`,
      );
      if (!target?.doc) throw new Error('HTTP 404: Not Found');
      return JSON.stringify({
        type: 'file',
        encoding: 'base64',
        content: Buffer.from(target.doc, 'utf8').toString('base64'),
      });
    }
    const sha = args[3].split('/').pop();
    if (failPost.includes(sha)) {
      throw new Error('HTTP 422: No commit found\n::error::forged ##[group]x');
    }
    return '{}';
  };
  const posts = () =>
    calls
      .filter((args) => args[1] === '--method')
      .map((args) => {
        const f = flags(args);
        return {
          path: args[3],
          state: f.state.value,
          context: f.context.value,
          description: f.description.value,
          targetUrl: f.target_url?.value,
        };
      });
  return { gh, calls, posts };
}

// 【補足】テスト用の実行ヘルパー。偽 gh を作ってスクリプトの run() を直接呼び、結果に加えて
// posts（投稿されたステータス一覧）、byPr（PR 番号 → 投稿内容の対応表）、calls（全 gh 呼び出し）を返す。
// byPr は投稿先パス末尾の疑似 SHA 先頭 5 文字（＝PR 番号）から PR 番号を取り出している。
async function check(prs, options = {}) {
  const fake = fakeGh(prs, options);
  const result = await run({
    root,
    repo: 'QwenLM/qwen-code',
    mainSha: MAIN_SHA,
    targetUrl: 'https://github.com/QwenLM/qwen-code/actions/runs/1',
    dryRun: options.dryRun ?? false,
    gh: fake.gh,
  });
  const byPr = Object.fromEntries(
    fake
      .posts()
      .map((post) => [Number(post.path.split('/').pop().slice(0, 5)), post]),
  );
  return { ...result, posts: fake.posts(), byPr, calls: fake.calls };
}

describe('check-contract-open-prs', () => {
  it('fails a PR that declares the version main already carries', async () => {
    // The stall #13163 landed: document changed, info.version unmoved.
    // #13163 で main に入ってしまった停滞パターン: ドキュメントは変わったのに info.version が据え置き。
    const { posts, failed, lines } = await check([
      pr(13598, ['README.md', touching()], { doc: document('1.38.0', 'pr') }),
    ]);
    expect(failed).toBe(0);
    expect(posts).toEqual([
      {
        path: `repos/QwenLM/qwen-code/statuses/${'13598'.padEnd(40, 'a')}`,
        state: 'failure',
        context: STATUS_CONTEXT,
        description: "1.38.0 does not advance past main's 1.38.0",
        targetUrl: 'https://github.com/QwenLM/qwen-code/actions/runs/1',
      },
    ]);
    expect(lines[0]).toBe(
      '### Contract versions of open PRs against main@fbde5cf',
    );
  });

  // 【補足】アプリケーション移動（ディレクトリ再配置）前の古いパス（CONTRACT_DOCUMENT_PREDECESSOR）
  // にドキュメントを持つ PR でも、そのパスから読んで判定できること。
  it('checks contract claims from PR heads based before the application move', async () => {
    const { byPr } = await check([
      pr(10001, [CONTRACT_DOCUMENT_PREDECESSOR], {
        doc: document('1.38.0', 'old-layout'),
        documentPath: CONTRACT_DOCUMENT_PREDECESSOR,
      }),
    ]);
    expect(byPr[10001]).toMatchObject({
      state: 'failure',
      description: "1.38.0 does not advance past main's 1.38.0",
    });
  });

  // 【補足】旧パスを削除し新パスを変更している PR では、新パス側を読んで判定すること。
  it('prefers the current contract path when a PR also removes its predecessor', async () => {
    const { byPr } = await check([
      pr(10001, [[CONTRACT_DOCUMENT_PREDECESSOR, 'DELETED'], touching()], {
        doc: document('1.38.0', 'moved'),
      }),
    ]);
    expect(byPr[10001].state).toBe('failure');
  });

  it('fails a PR that declares a version below main', async () => {
    const { byPr } = await check([
      pr(13545, [touching()], { doc: document('1.34.0', 'pr') }),
    ]);
    expect(byPr[13545]).toMatchObject({
      state: 'failure',
      description: "1.34.0 regresses below main's 1.38.0",
    });
  });

  it('compares versions numerically: 1.9.0 is below 1.37.0, and a missing segment reads as zero', async () => {
    // Witness through the API path for the numeric compare: a lexicographic
    // one ranks '1.9.0' above '1.37.0' and lets the regression pass.
    //
    // 日本語
    // 数値比較であることを API 経由の経路で確かめる。文字列（辞書順）比較だと '1.9.0' が
    // '1.37.0' より上と判定され、バージョンの後退を見逃してしまう。
    // 【補足】'1.38' は欠けたセグメントを 0 とみなし 1.38.0 と同値、'1.039.0' は 39 として 1.38.0 より大きい。
    const { byPr } = await check([
      pr(10001, [touching()], { doc: document('1.9.0', 'pr') }),
      pr(10002, [touching()], { doc: document('1.38', 'pr') }),
      pr(10003, [touching()], { doc: document('1.039.0', 'pr') }),
    ]);
    expect(byPr[10001].description).toBe("1.9.0 regresses below main's 1.38.0");
    expect(byPr[10002].description).toBe(
      "1.38 does not advance past main's 1.38.0",
    );
    expect(byPr[10003].state).toBe('success');
  });

  // 【補足】main より進んだバージョンは success。ただし同じバージョンを他のオープン PR も
  // 宣言していれば説明文で PR 番号を挙げ、後から片方がマージされたときに衝突が分かるようにする。
  it('passes a version ahead of main and names every other open PR claiming it', async () => {
    const { byPr } = await check([
      pr(10001, [touching()], { doc: document('1.39.0', 'one') }),
      pr(10002, [touching()], { doc: document('1.39.0', 'two') }),
      pr(10003, [touching()], { doc: document('1.40.0', 'three') }),
    ]);
    expect(byPr[10001]).toMatchObject({
      state: 'success',
      description:
        '1.39.0 is unique against main; also claimed by open PRs: #10002',
    });
    expect(byPr[10002].description).toContain('#10001');
    expect(byPr[10003]).toMatchObject({
      state: 'success',
      description: '1.40.0 is unique against main',
    });
  });

  // 【補足】JSON として壊れている、または数値セグメントでないバージョン（1.39-SNAPSHOT 等）は順序付けできないので failure。
  it('fails a PR whose head document does not parse or declares no numeric version', async () => {
    const { byPr } = await check([
      pr(10001, [touching()], { doc: '{"info":' }),
      pr(10002, [touching()], { doc: document('1.39-SNAPSHOT') }),
    ]);
    expect(byPr[10001]).toMatchObject({
      state: 'failure',
      description: 'Head document is not parseable JSON',
    });
    expect(byPr[10002]).toMatchObject({
      state: 'failure',
      description: 'Head document declares no numeric-segment info.version',
    });
  });

  it('claims nothing for a PR that deletes the document', async () => {
    const { byPr } = await check([pr(10001, [touching('DELETED')])]);
    expect(byPr[10001]).toMatchObject({
      state: 'success',
      description: 'Removes the contract document, so no version claim',
    });
  });

  it("claims nothing when a PR's document is byte-identical to main's", async () => {
    // The changed-paths list names the document, but the head's copy read
    // back through the API is main's own: there is no version claim to
    // check, and the PR is not pestered when it carries no status.
    //
    // 日本語
    // 変更パス一覧にはドキュメントが含まれるが、API で読み戻した head 側の内容が main と同一。
    // 検証すべきバージョン宣言は無いので、まだステータスが付いていない PR に余計な投稿をしない。
    const { posts } = await check([
      pr(10001, [touching('MODIFIED')], { doc: MAIN_TEXT }),
    ]);
    expect(posts).toEqual([]);
  });

  it('clears the status when the PR no longer makes a claim', async () => {
    // Its claim landed on main, or a force-push took the document out of
    // the diff: the stale failure must not stay.
    //
    // 日本語
    // その PR の宣言が main に取り込まれた、または force-push でドキュメントの変更が差分から消えた。
    // 古い failure ステータスを残してはならない（success で上書きして解除する）。
    const { byPr } = await check([
      pr(10001, [touching('MODIFIED')], {
        doc: MAIN_TEXT,
        current: { state: 'FAILURE', description: '1.38.0 stalled' },
      }),
      pr(10002, ['README.md'], {
        current: { state: 'FAILURE', description: '1.38.0 stalled' },
      }),
    ]);
    expect(byPr[10001]).toMatchObject({
      state: 'success',
      description: 'No claim on the contract version',
    });
    expect(byPr[10002].state).toBe('success');
  });

  // 【補足】既に同じ内容のステータスが付いている head には再投稿しない（定期実行のたびに
  // ステータスが積み上がるのを防ぐ）。出力には「(unchanged)」と表示する。
  it('leaves a head alone when its status already says the same', async () => {
    const description = '1.39.0 is unique against main';
    const { posts, lines } = await check([
      pr(10001, [touching()], {
        doc: document('1.39.0', 'pr'),
        current: { state: 'SUCCESS', description },
      }),
      // A status on a commit that is no longer the head says nothing.
      // もはや head ではないコミットに付いたステータスは判断材料にならない（なので 10002 には投稿する）。
      pr(10002, [touching()], {
        doc: document('1.40.0', 'pr'),
        current: { state: 'SUCCESS', description },
        currentOid: 'c'.repeat(40),
      }),
    ]);
    expect(lines).toContain(`- #10001 success: ${description} (unchanged)`);
    expect(posts.map((post) => post.path.slice(-40, -35))).toEqual(['10002']);
  });

  // 【補足】以前は「一意」で success だった PR も、別 PR が同じバージョンを宣言したら説明文が
  // 変わるので再投稿される（両方の PR が互いの番号を挙げる）。
  it('re-evaluates a head when another PR now claims its version', async () => {
    const { byPr, posts } = await check([
      pr(10001, [touching()], {
        doc: document('1.39.0', 'one'),
        current: {
          state: 'SUCCESS',
          description: '1.39.0 is unique against main',
        },
      }),
      pr(10002, [touching()], { doc: document('1.39.0', 'two') }),
    ]);
    expect(posts).toHaveLength(2);
    expect(byPr[10001].description).toContain('#10002');
    expect(byPr[10002].description).toContain('#10001');
  });

  // 【補足】changedFiles が GitHub の列挙上限（3000 件）を超え全ファイルを列挙できない PR は、
  // 判定できないので error。ただし読めた範囲に契約ドキュメントがあり結論が出るなら、その結論を使う。
  it('reports a PR whose file list was cut short, unless the files read already answer', async () => {
    const { byPr } = await check([
      pr(10001, ['a.md'], { changedFiles: 3001 }),
      pr(10002, [touching()], {
        changedFiles: 3001,
        doc: document('1.38.0', 'pr'),
      }),
    ]);
    expect(byPr[10001]).toMatchObject({
      state: 'error',
      description:
        'Could not list every changed file, so not checked against main',
    });
    // The stall among the files it did list is already certain.
    // 列挙できたファイルの中で既にバージョン据え置きが確定している。
    expect(byPr[10002].state).toBe('failure');
  });

  // 【補足】head のドキュメントが読めない（404 等）ときは推測で判定せず error を付ける。
  it('reports a PR whose head document cannot be read instead of guessing', async () => {
    const { byPr } = await check([pr(10001, [touching()], { doc: null })]);
    expect(byPr[10001]).toMatchObject({
      state: 'error',
      description: 'Could not read the head document, so not checked',
    });
  });

  // 【補足】1 回の実行で読む API ページ数には上限（100 ページ）がある。ファイル数の多い PR で
  // 予算を使い切ったら、それ以降の PR は「未チェック」として error を付ける（API レート制限対策）。
  it('stops reading after the run-wide API budget and reports the rest as unread', async () => {
    const huge = Array.from({ length: 300 }, (_, index) => `docs/f${index}.md`);
    const { byPr, calls, lines } = await check([
      pr(10001, [...huge, touching()], { doc: document('1.39.0', 'one') }),
      pr(10002, ['a.md', touching()], { doc: document('1.39.0', 'two') }),
    ]);
    // One page of the PR list and the hundred-budget pages of files; the
    // second PR's claim never gets a read.
    //
    // 日本語
    // PR 一覧 1 ページ + 予算いっぱいの 100 ページ分のファイル一覧（計 101 回の graphql 呼び出し）。
    // 2 つ目の PR の宣言は一度も読まれない。
    expect(calls.filter((args) => args[1] === 'graphql')).toHaveLength(101);
    expect(lines).toContain(
      'Read 100 API pages, the budget; PRs past it are reported as not checked.',
    );
    expect(byPr[10001].state).toBe('error');
    expect(byPr[10002].state).toBe('error');
  });

  // 【補足】GitHub のコミットステータスの description は 140 文字までなので、同じバージョンを
  // 宣言する PR が多く PR 番号の列挙が長くなっても 140 文字に切り詰め、末尾を '...' にする。
  it('caps the status description at 140 characters', async () => {
    const { byPr } = await check(
      Array.from({ length: 15 }, (_, index) =>
        pr(20001 + index, [touching()], { doc: document('1.39.0', 'pr') }),
      ),
    );
    for (let index = 0; index < 15; index += 1) {
      const post = byPr[20001 + index];
      expect(post.description).toHaveLength(140);
      expect(post.description.endsWith('...')).toBe(true);
      expect(post.state).toBe('success');
    }
  });

  // 【補足】dryRun では投稿しないが、判定結果のレポート行は出力すること。
  it('posts nothing on a dry run but still reports', async () => {
    const { posts, lines } = await check(
      [pr(13598, [touching()], { doc: document('1.38.0', 'pr') })],
      { dryRun: true },
    );
    expect(posts).toEqual([]);
    expect(lines).toContain(
      "- #13598 failure: 1.38.0 does not advance past main's 1.38.0",
    );
  });

  // 【補足】1 件の投稿が失敗しても残りの PR への投稿を続け、失敗数を failed で数える。
  // エラーメッセージ中の `::error::` や `##[group]` は GitHub Actions のワークフローコマンドとして
  // 解釈されてしまうため、`;;error;;` や全角の `［` に無害化されていることも確認している。
  it('keeps posting after one status fails, and counts the failure', async () => {
    const first = pr(10001, [touching()], { doc: document('1.38.0', 'one') });
    const { posts, failed, lines } = await check(
      [first, pr(10002, [touching()], { doc: document('1.39.0', 'two') })],
      { failPost: [first.headRefOid] },
    );
    expect(failed).toBe(1);
    expect(posts.map((post) => post.state)).toEqual(['failure', 'success']);
    expect(lines).toContain(
      '  - could not set the status: HTTP 422: No commit found ;;error;;forged ##［group]x',
    );
  });

  // 【補足】PR 一覧そのものが読めなければ例外で中断し、何も投稿しない（不完全な情報で判定しない）。
  it('posts nothing when the PR list cannot be read', async () => {
    const fake = fakeGh([pr(10001, [touching()], { doc: 'x' })], {
      graphqlError: 'timeout',
    });
    await expect(
      run({
        root,
        repo: 'QwenLM/qwen-code',
        mainSha: MAIN_SHA,
        gh: fake.gh,
      }),
    ).rejects.toThrow('timeout');
    expect(fake.posts()).toEqual([]);
  });

  // 【補足】ドキュメントを変更せず、ステータスも付いていない PR には一切投稿しない。
  it('never posts for a PR that neither touches the document nor carries the status', async () => {
    const { posts, lines } = await check([pr(10001, ['README.md'])]);
    expect(posts).toEqual([]);
    expect(lines).toContain(
      'No open pull request against main changes the contract document.',
    );
  });
});

// 【補足】mainContract(root) は main のチェックアウトから契約ドキュメントを読み、
// 本文 text とバージョン version を返す関数。比較の基準になる値なので、読めなければ例外にする。
describe('mainContract', () => {
  it('reads the version of a checkout of main', () => {
    expect(mainContract(root)).toEqual({
      text: MAIN_TEXT,
      version: '1.38.0',
    });
  });

  it('refuses a checkout whose document is missing or does not parse', () => {
    // Comparing against an empty stand-in would pass every claim, so the
    // run refuses instead.
    //
    // 日本語
    // 空の代用値と比較するとすべての宣言が通ってしまうので、実行自体を拒否する。
    const empty = mkdtempSync(join(tmpdir(), 'main-contract-empty-'));
    try {
      expect(() => mainContract(empty)).toThrow('no contract document');
      writeFileSync(
        join(root, CONTRACT_DOCUMENT),
        '{"info":{"version":"v1.38.0"}}',
      );
      expect(() => mainContract(root)).toThrow('on main');
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });
});

// The CLI against a `gh` stub on PATH, in a git checkout: argument handling,
// the step summary, the exit status and the retry around a failed call.
//
// 日本語
// git チェックアウト内で、PATH 上の `gh` スタブに対して CLI として実行するテスト:
// 引数の扱い、ステップサマリー（GITHUB_STEP_SUMMARY）、終了ステータス、失敗した呼び出しのリトライを検証する。
// 【補足】GH_STUB は偽 gh 本体（CommonJS の Node スクリプト）の文字列。呼び出し引数を GH_LOG に追記し、
// 環境変数 GH_FAILURES の回数だけ先に失敗（HTTP 502）してリトライを観測できるようにする。
// GH_POST_FAILS を設定するとステータス投稿（--method POST）を失敗させる。
// beforeEach で root を git init し空コミットを作るのは、スクリプトが git rev-parse で main の SHA を得るため。
describe.skipIf(process.platform === 'win32')(
  'check-contract-open-prs CLI',
  () => {
    const HEAD = 'b'.repeat(40);
    const GH_STUB = `const { appendFileSync, existsSync, readFileSync, writeFileSync } = require('node:fs');
appendFileSync(process.env.GH_LOG, JSON.stringify(process.argv.slice(2)) + '\\n');
const failures = Number(process.env.GH_FAILURES || 0);
const marker = process.env.GH_LOG + '.failed';
const failed = existsSync(marker) ? Number(readFileSync(marker, 'utf8')) : 0;
if (failed < failures) {
  writeFileSync(marker, String(failed + 1));
  process.stderr.write('HTTP 502: Bad Gateway\\n::error::forged ##[group]x');
  process.exit(1);
}
const args = process.argv.slice(2);
if (args.includes('graphql')) {
  process.stdout.write(JSON.stringify({ data: { repository: { pullRequests: {
    pageInfo: { hasNextPage: false, endCursor: null },
    nodes: [{ number: 13598, headRefOid: '${HEAD}', changedFiles: 1,
      commits: { nodes: [{ commit: { oid: '${HEAD}', status: null } }] },
      files: { pageInfo: { hasNextPage: false, endCursor: null },
        nodes: [{ path: '${CONTRACT_DOCUMENT}', changeType: 'MODIFIED' }] } }],
  } } } }));
} else if (args[1] === '--method') {
  if (process.env.GH_POST_FAILS) { process.stderr.write('HTTP 422: No commit found'); process.exit(1); }
  process.stdout.write('{}');
} else {
  process.stdout.write(JSON.stringify({ type: 'file', encoding: 'base64',
    content: Buffer.from('{"info":{"version":"1.38.0","title":"t"},"openapi":"3.1.0"}').toString('base64') }));
}
`;
    let head;
    beforeEach(() => {
      const git = (...args) =>
        execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
      git('init', '-q');
      git(
        '-c',
        'user.name=t',
        '-c',
        'user.email=t@t',
        'commit',
        '-q',
        '--allow-empty',
        '-m',
        'main',
      );
      head = git('rev-parse', 'HEAD');
    });

    // 【補足】偽 gh を root/bin に置き、PATH の先頭に追加してスクリプトを子プロセスで実行する。
    // 結果として終了コード・stdout/stderr・gh 呼び出し記録（calls）・ステップサマリー（summary）を返す。
    // readFileSync の flag 'a+' はファイルが無ければ作るので、gh が一度も呼ばれなくても読み込みが失敗しない。
    const cli = (argv, env = {}) => {
      const bin = join(root, 'bin');
      mkdirSync(bin, { recursive: true });
      // A .cjs body: an extensionless script under a "type": "module"
      // ancestor would load as ESM.
      // 本体は .cjs にする。拡張子なしのスクリプトは "type": "module" の祖先 package.json の下では
      // ESM として読み込まれ、require が使えないため。`gh` 本体は .cjs を実行するだけのシェルラッパー。
      writeFileSync(join(bin, 'gh.cjs'), GH_STUB);
      writeFileSync(
        join(bin, 'gh'),
        `#!/bin/sh\nexec "${process.execPath}" "$(dirname "$0")/gh.cjs" "$@"\n`,
      );
      chmodSync(join(bin, 'gh'), 0o755);
      const log = join(root, 'gh.log');
      const summary = join(root, 'summary.md');
      return promisify(execFile)(process.execPath, [script, ...argv], {
        cwd: root,
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          GH_LOG: log,
          GITHUB_REPOSITORY: 'QwenLM/qwen-code',
          GITHUB_SERVER_URL: 'https://github.com',
          GITHUB_RUN_ID: '7',
          GITHUB_STEP_SUMMARY: summary,
          ...env,
        },
      })
        .then(
          ({ stdout }) => ({ code: 0, stdout }),
          (error) => ({
            code: error.code,
            stdout: error.stdout,
            stderr: error.stderr,
          }),
        )
        .then((result) => ({
          ...result,
          calls: readFileSync(log, { encoding: 'utf8', flag: 'a+' })
            .split('\n')
            .filter(Boolean)
            .map((line) => JSON.parse(line)),
          summary: readFileSync(summary, { encoding: 'utf8', flag: 'a+' }),
        }));
    };

    // 【補足】宣言のある PR ごとにステータスを 1 件投稿し、ステップサマリーに Markdown のレポートを書くこと。
    // contents API の呼び出し形式と POST の引数列（-f state=... 等）まで厳密に確認する。
    it('posts one status per claiming PR and writes the step summary', async () => {
      const result = await cli([]);
      expect(result.code).toBe(0);
      expect(result.summary).toBe(
        [
          `### Contract versions of open PRs against main@${head.slice(0, 7)}`,
          '',
          "- #13598 failure: 1.38.0 does not advance past main's 1.38.0",
          '',
        ].join('\n'),
      );
      const contentRead = result.calls.find(
        (args) =>
          args[0] === 'api' &&
          args[1] ===
            `repos/QwenLM/qwen-code/contents/${CONTRACT_DOCUMENT}?ref=${HEAD}`,
      );
      expect(contentRead).toBeDefined();
      const post = result.calls.find(
        (args) => args[0] === 'api' && args[2] === 'POST',
      );
      expect(post).toEqual([
        'api',
        '--method',
        'POST',
        `repos/QwenLM/qwen-code/statuses/${HEAD}`,
        '-f',
        'state=failure',
        '-f',
        `context=${STATUS_CONTEXT}`,
        '-f',
        "description=1.38.0 does not advance past main's 1.38.0",
        '-f',
        'target_url=https://github.com/QwenLM/qwen-code/actions/runs/7',
      ]);
    });

    // 【補足】1 回目の graphql 呼び出しが失敗しても再試行で成功する（graphql 呼び出しが 2 回）。
    // --dry-run ではステータス投稿をしない。
    it('retries a failed call, and posts nothing on a dry run', async () => {
      const result = await cli(['--dry-run'], { GH_FAILURES: '1' });
      expect(result.code).toBe(0);
      expect(
        result.calls.filter((args) => args.includes('graphql')),
      ).toHaveLength(2);
      expect(result.calls.every((args) => args[1] !== '--method')).toBe(true);
      expect(result.stdout).toContain('- #13598 failure:');
    });

    // 【補足】3 回連続で失敗したら諦めて終了コード 1。stderr のワークフローコマンドは無害化されていること。
    it('exits non-zero after three failed attempts', async () => {
      const result = await cli([], { GH_FAILURES: '3' });
      expect(result.code).toBe(1);
      expect(result.stderr).toContain(
        'HTTP 502: Bad Gateway ;;error;;forged ##［group]x',
      );
      expect(result.calls).toHaveLength(3);
    });

    // 【補足】ステータス投稿に失敗したら、サマリーに記録したうえで終了コード 1 にする（CI を赤くして気付かせる）。
    it('exits non-zero when a status cannot be set', async () => {
      const result = await cli([], { GH_POST_FAILS: '1' });
      expect(result.code).toBe(1);
      expect(result.summary).toContain(
        '  - could not set the status: HTTP 422: No commit found',
      );
    });

    // 【補足】想定外の引数がある、または GITHUB_REPOSITORY が無い場合は使い方を表示して終了コード 2。
    it('prints usage with arguments or without the repository', async () => {
      expect((await cli(['packages/sdk-java'])).code).toBe(2);
      expect((await cli([], { GITHUB_REPOSITORY: '' })).code).toBe(2);
    });
  },
);
