/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// check-flyway-migrations.js checks a pull request merged with the main of
// the moment it ran, and nothing re-runs it when main later gains a
// migration: a PR that went green before another PR took its version stays
// green and turns main red once it merges (#13742 — duplicate V31s reached
// main that way). This script runs against a checkout of main after every
// push that touches a migration, and on a schedule. It reads each open PR's
// changed paths from the API — no PR code is fetched — and sets a commit
// status on every PR head that adds a migration: failure when a version it
// adds is taken in the merge result, success otherwise, naming the other open
// PRs that claim the same version, so the second of them turns red as soon as
// the first one lands. A PR whose file list could not be read in full gets
// error unless the files read already collide. A head that already carries
// the status is re-evaluated even when it no longer adds a migration, so a
// stale failure is cleared; a head whose status already says the same is
// left alone, so a schedule does not pile statuses onto it.
//
// 日本語
// check-flyway-migrations.js は「実行した時点の main」とマージした PR しか検査せず、
// 後から main に新しいマイグレーションが入っても再実行されない。そのため、別の PR に
// 同じバージョンを取られる前に緑になった PR は緑のまま残り、マージした瞬間に main を
// 赤くしてしまう（#13742 — 重複した V31 がこの経路で main に入った）。
// このスクリプトは、マイグレーションに触れる push のたびと定期スケジュールで、main の
// チェックアウト上で実行される。各オープン PR の変更パスを API から読み（PR のコード自体は
// 取得しない）、マイグレーションを追加している PR の head コミットすべてに commit status を
// 設定する: 追加したバージョンがマージ結果で既に使われていれば failure、そうでなければ
// success。同じバージョンを名乗る他のオープン PR も名前を挙げるので、片方がマージされた
// 時点でもう片方がすぐ赤くなる。ファイル一覧を全部読めなかった PR は、読めた分だけで
// 既に衝突していない限り error にする。既にこの status を持つ head は、もうマイグレーションを
// 追加していなくても再評価するので、古い failure は解除される。status が既に同じ内容の head は
// そのままにし、スケジュール実行のたびに status が積み重ならないようにする。
//
// 【補足】このファイルの役割:
// - .github/workflows/sdk-java-flyway-open-prs.yml から main のチェックアウト上で実行される。
// - 処理の流れ: mainMigrations()（main 上のマイグレーション一覧）→ openPullRequests()
//   （GraphQL でオープン PR と変更ファイルを取得）→ evaluate()（PR ごとの判定）→
//   statusFor()（判定を commit status の state/description に変換）→ gh api で POST。
// - run() と mainMigrations() は export されており、scripts/tests/check-flyway-open-prs.test.js が
//   gh を差し替えて（依存注入）テストする。
// - GitHub API へのアクセスはすべて `gh` CLI 経由（子プロセス実行）で、トークンは gh の環境に依存する。

import { appendFileSync, existsSync } from 'node:fs';
import { execFile, execFileSync } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import {
  LOCATIONS,
  isMigrationFile,
  migrationFiles,
  migrationVersion,
} from './flyway-migration-utils.js';

// 【補足】commit status の「context」名。GitHub の PR 画面でチェック名として表示され、
// 同じ context で POST すると前回の status を上書きする。PRS_QUERY でも既存値の取得に使う。
export const STATUS_CONTEXT =
  'Flyway migration version uniqueness (latest main)';

// GraphQL aborts a query after 10 s; 50 PRs with their file lists took ~5 s.
// 日本語: GraphQL は 10 秒でクエリを打ち切る。ファイル一覧付きで 50 PR を取ると約 5 秒かかったため、
// 1 ページ 25 PR にしている。
// 【補足】PRS_QUERY は 1 回でオープン PR（base=main）の番号・head SHA・変更ファイル数・
// 最新コミットに付いたこの context の status・先頭 100 ファイルを取得する。
// 101 ファイル目以降は FILES_QUERY で PR 単位にページングして追加取得する。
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

// Extra file pages per run, about four minutes of calls: a flood of huge PRs
// is reported as not checked instead of pushing every run past its timeout.
// 日本語: 1 回の実行で追加取得してよいファイルページ数（呼び出し約 4 分ぶん）。巨大な PR が
// 大量にあっても、毎回タイムアウトを超えるのではなく「未検査」として報告する。
const FILE_PAGE_BUDGET = 100;

const versionOf = (file) => migrationVersion(path.posix.basename(file));

// The runner parses `::` and `##[` commands from the job log, and the names
// come from the PR.
// 日本語: ランナーはジョブログ中の `::` や `##[` で始まるコマンドを解釈する。ファイル名は
// PR（＝外部の投稿者）由来なので、そのまま出力するとログ注入に使われうる。
// 【補足】nameOf は安全な文字以外を `?` に置換し、neutralize は改行を潰して `::` → `;;`、
// `##[` → 全角の `##［` に変えることで、ランナーにコマンドとして解釈されないようにする。
const nameOf = (file) =>
  path.posix.basename(file).replace(/[^A-Za-z0-9._-]/g, '?');
const neutralize = (text) =>
  text.replace(/\s+/g, ' ').replace(/::/g, ';;').replace(/##\[/g, '##［');

// Flyway scans each location's subdirectories too.
// 日本語: Flyway は各場所のサブディレクトリも走査する（だから前方一致で判定する）。
// 【補足】API が返す PR のファイルパスが、いずれかのモジュールの LOCATIONS 配下にある
// マイグレーションファイルかを判定する。
const isTracked = (modules, file) =>
  modules.some((module) =>
    LOCATIONS.some(
      (location) =>
        file.startsWith(`${[module, ...location.dir].join('/')}/`) &&
        isMigrationFile(path.posix.basename(file), location.suffix),
    ),
  );

// Repository-relative paths, the same shape as the API's PR file paths.
// 日本語: リポジトリルートからの相対パスで返す。API が返す PR のファイルパスと同じ形にするため。
// 【補足】Windows の `\` 区切りも `/` に変換して比較可能にしている。
export function mainMigrations(root, modules) {
  for (const module of modules) {
    if (!existsSync(path.join(root, module))) {
      throw new Error(`${module}: no such Maven module directory`);
    }
  }
  const files = modules.flatMap((module) =>
    LOCATIONS.flatMap((location) =>
      migrationFiles(path.join(root, module, ...location.dir), location.suffix),
    ),
  );
  // An empty scan would let every claim pass.
  // 日本語: 走査結果が空だと、どの PR の主張も衝突なしで通ってしまうため例外にする。
  if (files.length === 0) {
    throw new Error(`found no migration under ${modules.join(', ')}`);
  }
  return files.map((file) =>
    path.relative(root, file).split(path.sep).join('/'),
  );
}

// 【補足】main に向いたオープン PR をすべて取得する。gh は引数配列を受け取り標準出力文字列を
// 返す関数（本番は下の gh()、テストではモック）。戻り値 exhausted は、ファイルページ予算を
// 使い切って読み切れなかった PR があったかどうか。
// query() は GraphQL 変数を `gh api graphql -f key=value`（数値は -F）として渡すヘルパー。
async function openPullRequests(repo, gh) {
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
  let budget = FILE_PAGE_BUDGET;
  let cursor = null;
  do {
    const page = (await query(PRS_QUERY, { cursor })).pullRequests;
    for (const pr of page.nodes) {
      const files = [...pr.files.nodes];
      let next = pr.files.pageInfo;
      while (next.hasNextPage && budget > 0) {
        budget -= 1;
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
      // 日本語: 最後のコミットはこれまで常に head だった。もし違っていたら、head は status を
      // 持っていないと読まれ、毎回の実行で書き込まれる（実害は status の重複程度）。
      const head = pr.commits.nodes[0]?.commit;
      const current = head?.oid === pr.headRefOid && head.status?.context;
      prs.push({
        number: pr.number,
        sha: pr.headRefOid,
        // Past the page budget, or the API's 3000-file cap.
        // 日本語: ページ予算超過、または API の 3000 ファイル上限に達した場合に true。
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

// One verdict per PR that adds a migration, whose file list is cut short, or
// whose head already carries this status — which may need clearing.
// 日本語: マイグレーションを追加している PR、ファイル一覧が途中で切れている PR、
// head が既にこの status を持っている PR（解除が必要かもしれない）について、PR ごとに 1 つの判定を返す。
// 【補足】処理手順:
// 1. 各 PR の変更ファイルを（旧パスを新パスに正規化したうえで）マイグレーションだけに絞る。
// 2. 「main から削除ファイルを除き、追加・変更ファイルを足した集合」をマージ結果 merged とする。
// 3. main に無いファイルを added とし、バージョン → 名乗った PR の一覧 claimedBy を作る。
// 4. collisions: merged 内で同じバージョンのファイルが 2 つ以上ある＝マージすると壊れる。
//    shared: 同じバージョンを他のオープン PR も追加している（今は衝突しないが先着順で片方が壊れる）。
function evaluate(modules, mainFiles, prs) {
  const onMain = new Set(mainFiles);
  const currentModule = 'packages/managed-agent-server';
  const relocated = modules.includes(currentModule);
  const claims = prs.map((pr) => {
    // Old PR heads still expose the retired roots; normalize only their
    // metadata so existing migrations compare as the same classpath resource.
    // 日本語: 古い PR の head は、廃止された旧ルート（packages/sdk-java/... 等）のパスのままである。
    // メタデータ（パス）だけを正規化し、既存マイグレーションが同じクラスパスリソースとして比較されるようにする。
    const touched = pr.files
      .map((file) => ({
        ...file,
        path: relocated
          ? file.path
              .replace(
                /^packages\/sdk-java\/(?:managed-agent-server|runtime-broker)\/src\//,
                `${currentModule}/src/`,
              )
              .replace(
                /^packages\/managed-agent-server\/src\/main\/resources\/db\/managed-schema\//,
                `${currentModule}/persistence/src/main/resources/db/managed-schema/`,
              )
          : file.path,
      }))
      .filter((file) => isTracked(modules, file.path));
    const deleted = new Set(
      touched
        .filter((file) => file.changeType === 'DELETED')
        .map((file) => file.path),
    );
    const kept = touched
      .filter((file) => file.changeType !== 'DELETED')
      .map((file) => file.path);
    return {
      pr,
      // The merge result. The API does not name a renamed file's old path,
      // so a migration the PR renames away from main still counts here —
      // which can only over-report.
      // 日本語: マージ結果。API はリネームされたファイルの旧パスを教えてくれないので、PR が main から
      // リネームで移したマイグレーションもここでは残ったまま数えられる。ただしこれは
      // 過剰報告（誤って衝突ありとする側）にしかならない。
      merged: [
        ...new Set([
          ...mainFiles.filter((file) => !deleted.has(file)),
          ...kept,
        ]),
      ],
      added: kept.filter((file) => !onMain.has(file)),
    };
  });
  const claimedBy = new Map();
  for (const { pr, added } of claims) {
    for (const file of added) {
      const version = versionOf(file);
      claimedBy.set(version, [
        ...(claimedBy.get(version) ?? []),
        { number: pr.number, file },
      ]);
    }
  }
  return claims
    .filter(({ pr, added }) => pr.incomplete || pr.current || added.length > 0)
    .map(({ pr, merged, added }) => {
      const versions = [...new Set(added.map(versionOf))];
      return {
        number: pr.number,
        sha: pr.sha,
        incomplete: pr.incomplete,
        current: pr.current,
        collisions: versions
          .map((version) => ({
            version,
            files: merged.filter((file) => versionOf(file) === version),
          }))
          .filter(({ files }) => files.length > 1),
        // The same path added by two PRs (a stacked or cherry-picked commit)
        // is one file once both land, not a collision.
        // 日本語: 2 つの PR が同じパスを追加している場合（スタックした PR や cherry-pick したコミット）は、
        // 両方マージされても 1 ファイルなので衝突ではない。
        shared: versions
          .map((version) => ({
            version,
            prs: [
              ...new Set(
                claimedBy
                  .get(version)
                  .filter(
                    (claim) =>
                      claim.number !== pr.number && !added.includes(claim.file),
                  )
                  .map((claim) => claim.number),
              ),
            ],
          }))
          .filter(({ prs }) => prs.length > 0),
      };
    });
}

// A status description is plain text of at most 140 characters. It leaves
// out main's commit so that an unchanged verdict reads the same on every run.
// 日本語: status の description は 140 文字以内のプレーンテキスト。main のコミットを含めないのは、
// 判定が変わらなければ毎回同じ文字列になるようにするため（run() の unchanged 判定で不要な POST を省く）。
// 【補足】優先順位: 衝突あり → failure、一覧が不完全 → error、それ以外 → success（共有 PR があれば併記）。
function statusFor(verdict) {
  let state;
  let text;
  if (verdict.collisions.length > 0) {
    state = 'failure';
    text = `Version collision when merged into main: ${verdict.collisions
      .map(
        ({ version, files }) =>
          `V${version} = ${files.map(nameOf).join(' + ')}`,
      )
      .join('; ')}`;
  } else if (verdict.incomplete) {
    state = 'error';
    text = 'Could not list every changed file, so not checked against main';
  } else {
    state = 'success';
    text = 'No collision with main';
    if (verdict.shared.length > 0) {
      text += `; also claimed by open PRs: ${verdict.shared
        .map(
          ({ version, prs }) =>
            `V${version} ${prs.map((number) => `#${number}`).join(' ')}`,
        )
        .join('; ')}`;
    }
  }
  return {
    state,
    description: text.length > 140 ? `${text.slice(0, 137)}...` : text,
  };
}

// 【補足】スクリプト本体（テスト可能にするため副作用の入口を引数で受け取る）。
// - root: main のチェックアウト、modules: 対象 Maven モジュール、repo: owner/name、
//   mainSha: レポート見出し用、targetUrl: status から辿る Actions 実行 URL、
//   dryRun: true なら status を書き込まない、gh: GitHub CLI 呼び出し関数。
// - 戻り値 lines はステップサマリー用の Markdown 行、failed は status 設定に失敗した件数。
// - 既存の status と state/description が同じなら POST を省略する（スケジュール実行で積み重ならない）。
export async function run({
  root,
  modules,
  repo,
  mainSha,
  targetUrl,
  dryRun,
  gh,
}) {
  const mainFiles = mainMigrations(root, modules);
  const { prs, exhausted } = await openPullRequests(repo, gh);
  const verdicts = evaluate(modules, mainFiles, prs);
  const lines = [
    `### Flyway versions of open PRs against main@${mainSha.slice(0, 7)}`,
    '',
  ];
  if (exhausted) {
    lines.push(
      `Read ${FILE_PAGE_BUDGET} extra file pages, the budget; PRs past it are reported as not checked.`,
      '',
    );
  }
  if (verdicts.length === 0) {
    lines.push('No open pull request against main adds a migration.');
  }
  let failed = 0;
  for (const verdict of verdicts) {
    const { state, description } = statusFor(verdict);
    const unchanged =
      verdict.current?.state === state &&
      verdict.current.description === description;
    lines.push(
      `- #${verdict.number} ${state}: ${description}${unchanged ? ' (unchanged)' : ''}`,
    );
    if (dryRun || unchanged) continue;
    try {
      await gh([
        'api',
        '--method',
        'POST',
        `repos/${repo}/statuses/${verdict.sha}`,
        '-f',
        `state=${state}`,
        '-f',
        `context=${STATUS_CONTEXT}`,
        '-f',
        `description=${description}`,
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

// 【補足】`gh` CLI を子プロセスで実行し標準出力を返す。失敗時は最大 3 回まで、
// 2 秒・4 秒と待ち時間を伸ばして再試行する（一時的な API エラー対策）。
// 3 回目も失敗したら stderr の内容を message にした Error を投げる。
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

// 【補足】CLI エントリポイント。引数のモジュールパスを正規化・重複排除し、環境変数
// GITHUB_REPOSITORY 等（GitHub Actions が自動設定）を読んで run() を呼ぶ。
// 結果は標準出力と、存在すれば GITHUB_STEP_SUMMARY（ジョブのサマリー画面用ファイル）に追記する。
async function main() {
  const args = process.argv.slice(2);
  const modules = [
    ...new Set(
      args
        .filter((arg) => arg !== '--dry-run')
        .map((arg) => path.posix.normalize(arg).replace(/\/+$/, '')),
    ),
  ];
  const {
    GITHUB_REPOSITORY: repo,
    GITHUB_SERVER_URL: server,
    GITHUB_RUN_ID: runId,
  } = process.env;
  if (modules.length === 0 || !repo) {
    console.error(
      'usage: GITHUB_REPOSITORY=<owner/name> node scripts/check-flyway-open-prs.js ' +
        '[--dry-run] <maven-module-dir>...  (run from a checkout of main)',
    );
    process.exit(2);
  }
  const { lines, failed } = await run({
    root: '.',
    modules,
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

// 【補足】Java の `public static void main` 相当の判定。このファイルが `node` で直接実行された
// ときだけ main() を走らせ、テストから import されたときは実行しない。
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(neutralize(error.message));
    process.exitCode = 1;
  });
}
