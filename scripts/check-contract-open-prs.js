/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// check-contract-version.js checks a pull request's contract document
// against the base ref of the moment it ran, and nothing re-runs it when
// main later moves: a PR that declared the next version stays green after
// another PR takes that version, and whichever of them merges second
// publishes the number twice — 2026-10-09 saw four contract-changing PRs
// in flight at once with 1.34.0 claimed twice (#13804, mirroring #13742).
// This script runs against a checkout of main after every push that
// changes the contract document, and on a schedule. It reads each open
// PR's changed paths from the GraphQL API and each claiming PR's document
// through the contents API — one file, answered as text; no PR code is
// checked out or run — and sets a commit status on every PR head that
// declares a version: failure when the version does not advance past
// main's current one, success otherwise, naming the other open PRs that
// claim the same version, so the second of them turns red as soon as the
// first one lands. A head document that reads back byte-identical to
// main's declares nothing at all, even when the changed-paths list names
// the document. A PR whose file list or head document could not be read in
// full gets error unless the parts read already answer. A head that
// already carries the status is re-evaluated even when it no longer
// changes the document, so a stale failure is cleared; a head whose status
// already says the same is left alone, so a schedule does not pile
// statuses onto it.
//
// 日本語
// check-contract-version.js は、PR の契約ドキュメント（OpenAPI 定義）を「実行した時点の」ベース ref と
// 比べるだけで、後から main が進んでも再実行されない。そのため、次のバージョンを宣言した PR は、
// 別の PR がそのバージョンを先に使っても緑のままで、後からマージされた方が同じ番号を 2 回公開してしまう。
// 2026-10-09 には契約を変更する PR が同時に 4 本あり、1.34.0 が二重に宣言された（#13804、#13742 と同様）。
// このスクリプトは、契約ドキュメントを変更する main への push のたびと、定期スケジュールで、main の
// チェックアウト上で実行される。各オープン PR の変更パスを GraphQL API で、バージョンを宣言している PR の
// ドキュメントを contents API で読む（1 ファイルをテキストとして取得するだけで、PR のコードを
// チェックアウトも実行もしない）。そして、バージョンを宣言している全 PR の head コミットにコミットステータスを
// 設定する: main の現在のバージョンより進んでいなければ failure、それ以外は success とし、同じバージョンを
// 宣言している他のオープン PR を併記する。これにより、片方がマージされた時点でもう片方がすぐ赤くなる。
// head のドキュメントが main のものとバイト単位で同一なら、変更パス一覧に載っていても何も宣言していない扱い。
// ファイル一覧や head のドキュメントを完全に読めなかった PR は、読めた部分だけで判定できない限り error になる。
// すでにこのステータスが付いている head は、ドキュメントを変更しなくなっていても再評価し、古い failure を解消する。
// ステータスが既に同じ内容の head はそのままにし、スケジュール実行のたびにステータスが積み重ならないようにする。
//
// 【補足】このファイルの役割: .github/workflows/sdk-java-contract-open-prs.yml から実行される。
// 「契約（managed-agent-server の公開 API 定義）のバージョン番号が、オープン中の PR 同士で重複していないか」を
// main の最新状態に対して検査する。バージョン比較やドキュメントのパスは ./contract-version-utils.js を共有。
// 処理の流れ: mainContract()（main の版を読む）→ openPullRequests()（全オープン PR と変更ファイル）→
// claims()（各 PR の宣言バージョン）→ evaluate()（判定）→ run() がステータスを POST。

import { appendFileSync, readFileSync } from 'node:fs';
import { execFile, execFileSync } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import {
  CONTRACT_DOCUMENT,
  CONTRACT_DOCUMENT_PREDECESSOR,
  CONTRACT_DOCUMENT_MONOLITH,
  compareVersions,
  documentVersion,
} from './contract-version-utils.js';

// 【補足】GitHub のコミットステータスの「context」名。PR 画面のチェック一覧にこの名前で表示される。
export const STATUS_CONTEXT = 'API contract version uniqueness (latest main)';

// GraphQL aborts a query after 10 s; 50 PRs with their file lists took ~5 s.
// GraphQL は 10 秒でクエリを打ち切る。ファイル一覧付きで 50 PR を取ると約 5 秒かかったので、1 ページ 25 件にしている。
// 【補足】各 PR について番号、head SHA、変更ファイル数、最新コミットに付いている本ステータス、
// 変更ファイル（最初の 100 件）を取る。続きのファイルは FILES_QUERY でページングして取得する。
const PRS_QUERY = `query($owner: String!, $name: String!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: OPEN, baseRefName: "main", first: 25, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number
        headRefOid
        changedFiles
        commits(last: 1) {
          nodes {
            commit {
              oid
              status {
                context(name: "${STATUS_CONTEXT}") { state description }
              }
            }
          }
        }
        files(first: 100) {
          pageInfo { hasNextPage endCursor }
          nodes { path changeType }
        }
      }
    }
  }
}`;

const FILES_QUERY = `query($owner: String!, $name: String!, $number: Int!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      files(first: 100, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes { path changeType }
      }
    }
  }
}`;

// File pages and head-document reads share one budget, about four minutes
// of calls: a flood of huge PRs is reported as not checked instead of
// pushing every run past its timeout.
// ファイル一覧のページ取得と head ドキュメントの読み取りは 1 つの予算（約 4 分ぶんの API 呼び出し）を共有する。
// 巨大な PR が大量にあっても、毎回の実行がタイムアウトを超えるのではなく「未チェック」として報告する。
const API_PAGE_BUDGET = 100;

// The runner parses `::` and `##[` commands from the job log, and the
// error messages neutralized here come from the API.
// GitHub Actions のランナーはジョブログ中の `::` や `##[` をワークフローコマンドとして解釈する。
// ここで無害化するエラーメッセージは API から来る（外部由来の文字列）ので、コマンドとして実行されないよう置換する。
const neutralize = (text) =>
  text.replace(/\s+/g, ' ').replace(/::/g, ';;').replace(/##\[/g, '##［');

// main's document text and declared version from the checkout. Comparing
// head documents byte-for-byte is what lets a PR whose edit lands nothing
// declare no claim at all. A main whose document did not read and parse
// must not compare anything: an empty stand-in would pass every claim, so
// the run refuses instead.
// チェックアウトから main のドキュメント本文と宣言バージョンを得る。head のドキュメントをバイト単位で比較することで、
// 実質的に何も変えていない PR を「宣言なし」と判定できる。main のドキュメントを読めない・パースできない場合は
// 何も比較してはならない（空の代用品だとあらゆる宣言を通してしまう）ので、実行自体を拒否する。
export function mainContract(root) {
  let text;
  try {
    text = readFileSync(path.join(root, CONTRACT_DOCUMENT), 'utf8').trim();
  } catch {
    throw new Error(
      `${CONTRACT_DOCUMENT}: the checkout of main has no contract document`,
    );
  }
  const { version, error } = documentVersion(text);
  if (!version) {
    throw new Error(`${CONTRACT_DOCUMENT} on main ${error}`);
  }
  return { text, version };
}

// 【補足】main を base とする全オープン PR を GraphQL で取得する。
// - query(): `gh api graphql` を呼ぶ小ヘルパー。数値変数は -F（型付き）、文字列は -f で渡す。
// - PR ごとに変更ファイルが 100 件を超えていれば、予算が残る限り追加ページを読む。
// - incomplete: 取得したファイル数が changedFiles より少ない（予算切れ、または API の 3000 件上限）。
// - current: head コミットに既に付いている本ステータス（state は小文字化）。
// 戻り値の exhausted は「予算切れで読めなかったページがある」ことを示す。
async function openPullRequests(repo, gh, budget) {
  const [owner, name] = repo.split('/');
  const query = async (text, variables) => {
    const args = ['api', 'graphql', '-f', `query=${text}`];
    for (const [key, value] of Object.entries({ owner, name, ...variables })) {
      if (value == null) continue;
      args.push(typeof value === 'number' ? '-F' : '-f', `${key}=${value}`);
    }
    return JSON.parse(await gh(args)).data.repository;
  };
  const prs = [];
  let exhausted = false;
  let cursor = null;
  do {
    const page = (await query(PRS_QUERY, { cursor })).pullRequests;
    for (const pr of page.nodes) {
      const files = [...pr.files.nodes];
      let next = pr.files.pageInfo;
      while (next.hasNextPage && budget.left > 0) {
        budget.left -= 1;
        const more = (
          await query(FILES_QUERY, {
            number: pr.number,
            cursor: next.endCursor,
          })
        ).pullRequest.files;
        files.push(...more.nodes);
        next = more.pageInfo;
      }
      if (next.hasNextPage) exhausted = true;
      // The last commit has always been the head. If it ever is not, the
      // head reads as carrying no status and is written on every run.
      // 最後のコミットはこれまで常に head だった。もしそうでない場合は、head にステータスが無いものとして読まれ、
      // 実行のたびにステータスが書き込まれる（害は重複書き込みだけ）。
      const head = pr.commits.nodes[0]?.commit;
      const current = head?.oid === pr.headRefOid && head.status?.context;
      prs.push({
        number: pr.number,
        sha: pr.headRefOid,
        // Past the page budget, or the API's 3000-file cap.
        // （ページ予算を超えた、または API の 3000 ファイル上限に達した）
        incomplete: files.length < pr.changedFiles,
        current: current && {
          state: current.state.toLowerCase(),
          description: current.description,
        },
        files,
      });
    }
    cursor = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
  } while (cursor);
  return { prs, exhausted };
}

// The contents API answers the document at any commit in the repository
// network, including a fork's head — one file, answered as text; no PR
// code is checked out or run. Anything the API cannot answer (a deletion
// racing the file list, a symlike entry, a truncated read) is null, and
// the claim is reported as unread instead of guessed.
// contents API は、リポジトリネットワーク内の任意のコミット（フォークの head を含む）のドキュメントを返す。
// 1 ファイルをテキストで返すだけで、PR のコードはチェックアウトも実行もしない。API が答えられないもの
// （ファイル一覧との競合で削除されていた、シンボリックリンクのようなエントリー、途中で切れた読み取り）は null とし、
// 推測せず「読めなかった」と報告する。
// 【補足】フォークからの PR のコードを CI で実行すると、悪意あるコードに書き込み権限のトークンを渡す危険があるため、
// API 経由で JSON ファイルの中身だけを読む設計になっている。content は base64 で返るのでデコードする。
async function headDocument(repo, sha, documentPath, gh) {
  try {
    const body = JSON.parse(
      await gh(['api', `repos/${repo}/contents/${documentPath}?ref=${sha}`]),
    );
    if (typeof body?.content !== 'string') return null;
    return Buffer.from(body.content, 'base64').toString('utf8').trim();
  } catch {
    return null;
  }
}

// Each PR's claim on the contract version: absent when it does not change
// the document or its copy reads back identical to main's; 'deleted',
// 'unread', the parse refusal, or the declared version otherwise. File
// pages and document reads draw the same remaining budget.
// 各 PR の契約バージョンに対する「宣言（claim）」を求める: ドキュメントを変更していない、または内容が main と
// 同一なら宣言なし（Map にエントリーを入れない）。それ以外は 'deleted'（削除）、'unread'（読めない）、
// パース拒否（{ error }）、または宣言バージョン（{ version }）のいずれか。
// ファイル一覧のページと同じ残り予算からドキュメント読み取りの分も消費する。
// 【補足】ドキュメントのパスは現行・旧モノリス配置・さらに前の配置の 3 通りを順に探す
// （古いブランチから作られた PR も検査できるようにするため）。
async function claims(repo, prs, main, budget, gh) {
  let exhausted = false;
  const byPr = new Map();
  for (const pr of prs) {
    const touched =
      pr.files.find((file) => file.path === CONTRACT_DOCUMENT) ??
      pr.files.find((file) => file.path === CONTRACT_DOCUMENT_MONOLITH) ??
      pr.files.find((file) => file.path === CONTRACT_DOCUMENT_PREDECESSOR);
    if (!touched) continue;
    if (touched.changeType === 'DELETED') {
      byPr.set(pr.number, 'deleted');
      continue;
    }
    if (budget.left <= 0) {
      exhausted = true;
      byPr.set(pr.number, 'unread');
      continue;
    }
    budget.left -= 1;
    const text = await headDocument(repo, pr.sha, touched.path, gh);
    if (text === null) {
      byPr.set(pr.number, 'unread');
    } else if (text !== main.text) {
      const { version, error } = documentVersion(text);
      byPr.set(pr.number, version ? { version } : { error });
    }
    // Identical bytes to main's copy: no claim.
    // main のものとバイト単位で同一: 宣言なし。
  }
  return { byPr, exhausted };
}

// One verdict per PR that changes the document, whose file list is cut
// short, or whose head already carries this status — which may need
// clearing.
// ドキュメントを変更している PR、ファイル一覧が途中で切れている PR、または head にすでにこのステータスが
// 付いている PR（解消が必要かもしれない）ごとに、判定を 1 つ返す。
// 【補足】判定ルール:
// - 宣言バージョン > main → success（同じ版を宣言する他 PR があれば併記）
// - 宣言バージョン ≦ main → failure（同じ = 進んでいない、小さい = 後退）
// - ドキュメントがパースできない → failure、削除 → success、読めない／一覧が不完全 → error
// - 上記以外（ステータスが残っているが今は変更していない）→ success（古い failure を消す）
// まず claimedBy（バージョン → それを宣言した PR 番号の配列）を作り、重複宣言の検出に使う。
function evaluate(prs, claimsByPr, mainVersion) {
  const claimedBy = new Map();
  for (const pr of prs) {
    const claim = claimsByPr.get(pr.number);
    if (!claim?.version) continue;
    claimedBy.set(claim.version, [
      ...(claimedBy.get(claim.version) ?? []),
      pr.number,
    ]);
  }
  return prs
    .filter((pr) => pr.incomplete || pr.current || claimsByPr.has(pr.number))
    .map((pr) => {
      const claim = claimsByPr.get(pr.number);
      let state;
      let text;
      if (claim?.version) {
        const order = compareVersions(claim.version, mainVersion);
        if (order > 0) {
          const others = (claimedBy.get(claim.version) ?? []).filter(
            (number) => number !== pr.number,
          );
          state = 'success';
          text = `${claim.version} is unique against main`;
          if (others.length > 0) {
            text += `; also claimed by open PRs: ${others
              .map((number) => `#${number}`)
              .join(' ')}`;
          }
        } else {
          state = 'failure';
          text =
            order === 0
              ? `${claim.version} does not advance past main's ${mainVersion}`
              : `${claim.version} regresses below main's ${mainVersion}`;
        }
      } else if (claim?.error) {
        state = 'failure';
        text = `Head document ${claim.error}`;
      } else if (claim === 'deleted') {
        state = 'success';
        text = 'Removes the contract document, so no version claim';
      } else if (claim === 'unread') {
        state = 'error';
        text = 'Could not read the head document, so not checked';
      } else if (pr.incomplete) {
        state = 'error';
        text = 'Could not list every changed file, so not checked against main';
      } else {
        state = 'success';
        text = 'No claim on the contract version';
      }
      return {
        number: pr.number,
        sha: pr.sha,
        current: pr.current,
        // A status description is plain text of at most 140 characters. It
        // leaves out main's commit so that an unchanged verdict reads the
        // same on every run.
        // ステータスの説明は最大 140 文字のプレーンテキスト。main のコミットを含めないのは、
        // 判定が変わらない限り毎回同じ文字列になるようにするため（run() で「変化なし」を判定できる）。
        description: text.length > 140 ? `${text.slice(0, 137)}...` : text,
        state,
      };
    });
}

// 【補足】一連の処理を実行し、レポートの行（Markdown）と、ステータス設定に失敗した件数を返す。
// gh は GitHub CLI 呼び出し関数で、テストではモックに差し替えられる。
// 既存ステータスと state・説明が同じなら「(unchanged)」として POST を省き、ステータスの積み重ねを防ぐ。
// dryRun では判定の表示だけで書き込みはしない。
export async function run({
  root,
  repo,
  mainSha,
  targetUrl,
  dryRun,
  gh,
  budget = { left: API_PAGE_BUDGET },
}) {
  const main = mainContract(root);
  const listed = await openPullRequests(repo, gh, budget);
  const read = await claims(repo, listed.prs, main, budget, gh);
  const verdicts = evaluate(listed.prs, read.byPr, main.version);
  const lines = [
    `### Contract versions of open PRs against main@${mainSha.slice(0, 7)}`,
    '',
  ];
  if (listed.exhausted || read.exhausted) {
    lines.push(
      `Read ${API_PAGE_BUDGET} API pages, the budget; PRs past it are reported as not checked.`,
      '',
    );
  }
  if (verdicts.length === 0) {
    lines.push(
      'No open pull request against main changes the contract document.',
    );
  }
  let failed = 0;
  for (const verdict of verdicts) {
    const unchanged =
      verdict.current?.state === verdict.state &&
      verdict.current.description === verdict.description;
    lines.push(
      `- #${verdict.number} ${verdict.state}: ${verdict.description}${unchanged ? ' (unchanged)' : ''}`,
    );
    if (dryRun || unchanged) continue;
    try {
      await gh([
        'api',
        '--method',
        'POST',
        `repos/${repo}/statuses/${verdict.sha}`,
        '-f',
        `state=${verdict.state}`,
        '-f',
        `context=${STATUS_CONTEXT}`,
        '-f',
        `description=${verdict.description}`,
        ...(targetUrl ? ['-f', `target_url=${targetUrl}`] : []),
      ]);
    } catch (error) {
      failed += 1;
      lines.push(`  - could not set the status: ${neutralize(error.message)}`);
    }
  }
  return { lines, failed };
}

const execFileAsync = promisify(execFile);

// 【補足】`gh` コマンドを非同期実行する。失敗したら 2 秒・4 秒と待って最大 3 回まで試行し、
// 最後は stderr の内容をメッセージにした例外を投げる。
async function gh(args) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const { stdout } = await execFileAsync('gh', args, {
        maxBuffer: 64 * 1024 * 1024,
      });
      return stdout;
    } catch (error) {
      if (attempt === 3) {
        throw new Error(error.stderr?.trim() || error.message);
      }
      await new Promise((resolve) => setTimeout(resolve, attempt * 2000));
    }
  }
}

// 【補足】CLI のエントリーポイント。GitHub Actions が設定する環境変数（GITHUB_REPOSITORY など）を使い、
// レポートを標準出力とジョブサマリー（GITHUB_STEP_SUMMARY）に書く。ステータス設定に失敗があれば終了コード 1。
async function main() {
  const args = process.argv.slice(2);
  const {
    GITHUB_REPOSITORY: repo,
    GITHUB_SERVER_URL: server,
    GITHUB_RUN_ID: runId,
  } = process.env;
  if (args.some((arg) => arg !== '--dry-run') || !repo) {
    console.error(
      'usage: GITHUB_REPOSITORY=<owner/name> node scripts/check-contract-open-prs.js ' +
        '[--dry-run]  (run from a checkout of main)',
    );
    process.exit(2);
  }
  const { lines, failed } = await run({
    root: '.',
    repo,
    mainSha: execFileSync('git', ['rev-parse', 'HEAD'], {
      encoding: 'utf8',
    }).trim(),
    targetUrl: server && runId && `${server}/${repo}/actions/runs/${runId}`,
    dryRun: args.includes('--dry-run'),
    gh,
  });
  const report = `${lines.join('\n')}\n`;
  process.stdout.write(report);
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, report);
  }
  process.exitCode = failed > 0 ? 1 : 0;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(neutralize(error.message));
    process.exitCode = 1;
  });
}
