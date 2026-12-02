/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// `qwen review watch-repo`: the reviewer's probe behind a scheduled task's
// gate (docs/design/2026-10-21-scheduled-task-gate.md). It reads the open
// pull requests of one repository, compares their heads with the cursor of
// the previous run and prints the pull requests that were opened, pushed or
// marked ready since — nothing when there are none — so a session is woken
// only to review or verify what changed. Filters decide which pull requests
// are events; the cursor follows every one, so changing a filter later does
// not replay history.
// qwen review watch-repo は、スケジュール済みタスクのゲート（gate、起動するかどうかの判定）の裏で動く、レビュアー用のプローブ（probe）である（docs/design/2026-10-21-scheduled-task-gate.md）。
// 1 つのリポジトリのオープンな PR を読み、前回のカーソルと先端を比較し、新しく開いた PR、プッシュされた PR、レビュー可能になった PR を出力する。
// 該当がなければ何も出力しないので、セッションは変化をレビュー・検証する必要があるときだけ起こされる。
// フィルターは通知対象を選ぶが、カーソルはすべての PR を記録するため、後からフィルターを変えても過去の変化は再通知されない。

import type { CommandModule } from 'yargs';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { atomicWriteFileSync } from '@qwen-code/qwen-code-core/utils/atomicFileWrite.js';
import { writeStdoutLine } from '../../utils/stdioHelpers.js';
import { GATE_OUTPUT_BUDGET_BYTES, jsonBytes } from './lib/gate-budget.js';
import { repoRoot } from './lib/git.js';
import {
  ensureAuthenticated,
  gh,
  isOwnerRepo,
  normalizeGhHostForUrl,
  resolveGhHost,
  setGhHost,
} from './lib/gh.js';

// 【補足】このファイルの役割: `qwen review watch-repo` サブコマンドの実装。
// packages/cli/src/commands/review.ts で review コマンドのサブコマンドとして登録される。
// 処理の流れ: (1) 引数とホストを検証 → (2) カーソル（前回の状態を保存した JSON）を
// <repoRoot>/.qwen/tmp/review-watch/ 以下から読む → (3) gh CLI で GitHub GraphQL API を呼び
// オープンな PR を取得 → (4) diffRepoWatch() で差分（イベント）を計算 → (5) カーソルを
// 原子的に書き込み → (6) イベントがあれば 1 行の JSON を標準出力に出す。
// 出力が空ならスケジュール済みタスクのゲートは「変化なし」と判断し、セッションを起こさない。
// 出力サイズの上限は ./lib/gate-budget.ts の GATE_OUTPUT_BUDGET_BYTES（12 KiB）。

// 【補足】GitHub GraphQL のクエリ。最終更新が新しい順に、オープンな PR を最大 $first 件取得する。
// headRefOid は PR ブランチ先端のコミット SHA で、これが変わると「プッシュされた」と判定する。
const PRS_QUERY = `query($owner: String!, $name: String!, $first: Int!) {
  viewer { login }
  repository(owner: $owner, name: $name) {
    pullRequests(first: $first, states: OPEN, orderBy: { field: UPDATED_AT, direction: DESC }) {
      pageInfo { hasNextPage }
      nodes {
        number
        title
        url
        isDraft
        headRefOid
        baseRefName
        author { login __typename }
        labels(first: 20) { nodes { name } }
        reviewRequests(first: 20) {
          nodes { requestedReviewer { ... on User { login } ... on Team { slug } } }
        }
      }
    }
  }
}`;

export const DEFAULT_WATCH_LIMIT = 50;

// 【補足】GraphQL 応答の PR 1 件分の型。author は削除済みアカウント（ghost）だと null になる。
// `{ login: string; ... } | null` は TypeScript のユニオン型で、Java の @Nullable 参照に近い。
export interface RepoPr {
  number: number;
  title: string;
  url: string;
  isDraft: boolean;
  headRefOid: string;
  baseRefName: string;
  author: { login: string; __typename: string } | null;
  labels: { nodes: Array<{ name: string }> };
  reviewRequests: {
    nodes: Array<{
      requestedReviewer: { login?: string; slug?: string } | null;
    }>;
  };
}

// 【補足】ディスクに保存する「前回の状態」。`version: 1` はリテラル型で、値 1 以外を代入できない
// （将来の形式変更を readWatchRepoCursor() で検出するため）。
export interface WatchRepoCursor {
  version: 1;
  host: string;
  owner: string;
  repo: string;
  viewer: string;
  /** Set by the first run, which records the open PRs without reporting them. */
  // 初回実行で設定する。
  // その時点のオープンな PR は通知せず記録だけする。
  initialized: boolean;
  /** Head and draft flag of every open PR seen, by number. */
  // 把握しているすべてのオープンな PR について、番号ごとに先端とドラフト状態を保持する。
  heads: Record<string, { sha: string; draft: boolean }>;
}

export interface WatchRepoFilters {
  authors: string[];
  labels: string[];
  /** Only PRs whose review was requested from the viewer (team requests do not count). */
  // 閲覧者本人にレビュー依頼がある PR だけを対象にする。
  // チームへの依頼は含めない。
  reviewRequested: boolean;
  excludeDrafts: boolean;
  excludeBots: boolean;
  /** Skip the viewer's own PRs. */
  // 閲覧者自身の PR は対象外。
  excludeMine: boolean;
}

// 【補足】標準出力に出すイベント 1 件。type は文字列リテラルのユニオン型（Java の enum に相当）。
// pr_opened = 新規 PR、pr_pushed = 先端 SHA の変化、pr_ready = ドラフトからレビュー可能への変化。
export interface WatchRepoEvent {
  type: 'pr_opened' | 'pr_pushed' | 'pr_ready';
  number: number;
  title: string;
  author: string;
  url: string;
  headSha: string;
  baseRef: string;
  isDraft: boolean;
  labels: string[];
  reviewRequested: boolean;
}

// 【補足】viewer（gh で認証中のユーザー）個人にレビュー依頼が出ているか。
// チーム宛ての依頼は login を持たない（slug だけ）ので一致しない。
function requestedFrom(pr: RepoPr, viewer: string): boolean {
  return pr.reviewRequests.nodes.some(
    (node) => node.requestedReviewer?.login === viewer,
  );
}

// 【補足】PR がすべてのフィルター条件を満たすか（AND 条件）。
// 各条件は「フィルター未指定なら常に true」という形で書かれている。
// authors / labels は「いずれかに一致」（OR）で判定する。
function matches(
  pr: RepoPr,
  viewer: string,
  filters: WatchRepoFilters,
): boolean {
  // Logins and label names are case-insensitive on GitHub.
  // GitHub のログイン名とラベル名は大文字と小文字を区別しない。
  const fold = (value: string) => value.toLowerCase();
  const author = pr.author?.login ?? '';
  const labels = pr.labels.nodes.map((label) => fold(label.name));
  return (
    (filters.authors.length === 0 ||
      filters.authors.some((login) => fold(login) === fold(author))) &&
    (filters.labels.length === 0 ||
      filters.labels.some((label) => labels.includes(fold(label)))) &&
    (!filters.reviewRequested || requestedFrom(pr, viewer)) &&
    (!filters.excludeDrafts || !pr.isDraft) &&
    (!filters.excludeBots || pr.author?.__typename !== 'Bot') &&
    (!filters.excludeMine || author !== viewer)
  );
}

/**
 * Compares the open PRs with the cursor. `listCut` means the query cut the
 * list, so a number that is missing may still be open and is carried;
 * otherwise missing numbers were closed or merged and are dropped.
 *
 * Carried numbers are bounded to one more page, highest numbers first:
 * the list is ordered by last update, so a PR off the page is one nobody
 * touched lately, and without a bound the closed and merged ones would
 * accumulate for as long as the cursor lives. A dropped PR that resurfaces
 * reads as `pr_opened`.
 *
 * Events past the gate's output budget are `deferred`: their PRs keep the
 * head the cursor had, so the next run reports them.
 */
// オープンな PR とカーソルを比較する。
// listCut はクエリの上限で一覧が打ち切られたことを示し、欠けた PR もまだ開いている可能性があるので持ち越す。
// 全件を取得できた場合は、一覧にない番号はクローズまたはマージ済みとして除く。
// 持ち越すのは番号が大きい順にもう 1 ページ分までとする。
// 一覧は最終更新順なので、ページ外の PR は最近更新されておらず、上限がなければ閉じた PR がカーソルに蓄積する。
// 除いた PR が再登場した場合は pr_opened と見なす。
// 出力上限を超えたイベントは deferred にし、対象 PR のカーソルを以前の先端に据え置いて次回通知する。
export function diffRepoWatch(
  prs: RepoPr[],
  cursor: WatchRepoCursor,
  filters: WatchRepoFilters,
  listCut: boolean,
): { events: WatchRepoEvent[]; deferred: number; cursor: WatchRepoCursor } {
  // 【補足】純粋関数（ファイルや API に触れない）なので単体テストで直接検証できる。
  // heads は新しいカーソルの中身を一から組み立てる。`WatchRepoCursor['heads']` は
  // インデックスアクセス型で、インターフェースのプロパティ型を取り出す TypeScript の構文。
  const events: WatchRepoEvent[] = [];
  const heads: WatchRepoCursor['heads'] = {};
  // 【補足】一覧が打ち切られた場合だけ、ページ外の既知 PR を最大 prs.length 件持ち越す。
  // 番号の大きい（新しい）順に残すので、古い PR から順に忘れていく。
  if (listCut) {
    const onPage = new Set(prs.map((pr) => String(pr.number)));
    const carried = Object.keys(cursor.heads)
      .filter((number) => !onPage.has(number))
      .sort((a, b) => Number(b) - Number(a))
      .slice(0, prs.length);
    for (const number of carried) heads[number] = cursor.heads[number]!;
  }
  for (const pr of prs) {
    const previous = cursor.heads[String(pr.number)];
    heads[String(pr.number)] = { sha: pr.headRefOid, draft: pr.isDraft };
    // 【補足】イベント種別の判定。
    // 1. カーソルに無い PR → 新規（ただし初回実行では記録だけで通知しない）
    // 2. 先端 SHA が変わった → プッシュ
    // 3. 前回ドラフトで今回ドラフトでない → レビュー可能になった
    // フィルターに合わない PR もカーソル（heads）には記録済みなので、後でフィルターを
    // 変えても過去の変化が再通知されない。
    let type: WatchRepoEvent['type'] | null = null;
    if (!previous) {
      if (cursor.initialized) type = 'pr_opened';
    } else if (previous.sha !== pr.headRefOid) {
      type = 'pr_pushed';
    } else if (previous.draft && !pr.isDraft) {
      type = 'pr_ready';
    }
    if (type === null || !matches(pr, cursor.viewer, filters)) continue;
    events.push({
      type,
      number: pr.number,
      title: pr.title,
      author: pr.author?.login ?? 'ghost',
      url: pr.url,
      headSha: pr.headRefOid,
      baseRef: pr.baseRefName,
      isDraft: pr.isDraft,
      labels: pr.labels.nodes.map((label) => label.name),
      reviewRequested: requestedFrom(pr, cursor.viewer),
    });
  }
  // 【補足】出力予算の適用。先頭から 1 件ずつ増やし、JSON のバイト数が
  // GATE_OUTPUT_BUDGET_BYTES を超える直前で止める（最低 1 件は必ず出す）。
  // 計算時の deferred に events.length を入れるのは、実際の値以上の桁数で見積もり、
  // 本番出力が予算を超えないようにするため【推測】。
  const repo = `${cursor.owner}/${cursor.repo}`;
  let shown = 0;
  while (
    shown < events.length &&
    (shown === 0 ||
      jsonBytes({
        repo,
        events: events.slice(0, shown + 1),
        deferred: events.length,
      }) <= GATE_OUTPUT_BUDGET_BYTES)
  ) {
    shown++;
  }
  // 【補足】出せなかったイベントの PR はカーソルを前回の値に戻す（前回が無ければ削除）。
  // これで次回の実行時にも同じ変化として再検出され、取りこぼしがない。
  for (const event of events.slice(shown)) {
    const previous = cursor.heads[String(event.number)];
    if (previous) heads[String(event.number)] = previous;
    else delete heads[String(event.number)];
  }
  return {
    events: events.slice(0, shown),
    deferred: events.length - shown,
    cursor: { ...cursor, initialized: true, heads },
  };
}

/**
 * The name a filter set gives its cursor, or null without filters. Two
 * tasks on one repository with different filters must not share heads: a
 * push one of them recorded without reporting it, because its filters left
 * the PR out, would never be a transition for the other.
 */
// フィルターセットに対応するカーソル名。
// フィルターなしなら null。
// 同じリポジトリに異なるフィルターのタスクが 2 つあるとき、一方がフィルター外として通知せずに記録したプッシュを他方が検出できなくなるため、カーソルを共有しない。
function filterKey(filters: WatchRepoFilters): string | null {
  const fold = (values: string[]) =>
    [...new Set(values.map((value) => value.toLowerCase()))].sort();
  const canonical = {
    authors: fold(filters.authors),
    labels: fold(filters.labels),
    reviewRequested: filters.reviewRequested,
    excludeDrafts: filters.excludeDrafts,
    excludeBots: filters.excludeBots,
    excludeMine: filters.excludeMine,
  };
  // 【補足】フィルターを正規化（小文字化・重複除去・ソート）してから SHA-256 の先頭 12 桁を
  // キーにする。指定順や大文字小文字が違うだけの同じフィルターは同じカーソルを共有する。
  const none =
    canonical.authors.length === 0 &&
    canonical.labels.length === 0 &&
    !canonical.reviewRequested &&
    !canonical.excludeDrafts &&
    !canonical.excludeBots &&
    !canonical.excludeMine;
  if (none) return null;
  return createHash('sha256')
    .update(JSON.stringify(canonical))
    .digest('hex')
    .slice(0, 12);
}

/**
 * One file per repository and filter set, whatever the spelling: GitHub
 * compares hosts, owners and names without case. Each part is a directory
 * level of its own, since owners and names both admit `-`, and a host's
 * port separator, which Windows refuses in a file name, becomes `_`, which
 * no host contains. Filters add `@<key>` to the name; no repository name
 * contains `@`.
 */
// リポジトリとフィルターセットの組み合わせごとに 1 ファイルを割り当てる。
// GitHub はホスト、所有者、名前の大文字と小文字を区別しないため、表記違いも同じファイルにする。
// 所有者と名前にはどちらもハイフンが入るので別のディレクトリ階層とし、Windows のファイル名に使えないホストのポート区切りは、ホスト名に現れないアンダースコアに置き換える。
// フィルターがあれば名前に @<key> を付ける。
// リポジトリ名に @ は含まれない。
export function watchRepoCursorPath(
  root: string,
  host: string,
  owner: string,
  repo: string,
  filters?: WatchRepoFilters,
): string {
  // 【補足】生成されるパスの例: <root>/.qwen/tmp/review-watch/github.com/qwenlm/qwen-code@1a2b3c4d5e6f.json
  const key = filters ? filterKey(filters) : null;
  return join(
    root,
    '.qwen',
    'tmp',
    'review-watch',
    normalizeGhHostForUrl(host).replace(':', '_'),
    owner.toLowerCase(),
    `${repo.toLowerCase()}${key ? `@${key}` : ''}.json`,
  );
}

// 【補足】カーソルファイルを読む。無ければ null（初回実行）。未知のバージョンは例外にして、
// 形式の異なるファイルを誤って解釈しないようにする。壊れた JSON は JSON.parse が例外を投げる。
export function readWatchRepoCursor(path: string): WatchRepoCursor | null {
  if (!existsSync(path)) return null;
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as WatchRepoCursor;
  if (parsed.version !== 1) {
    throw new Error(
      `unsupported review watch cursor version in ${path}: ${String(parsed.version)}`,
    );
  }
  return parsed;
}

export interface WatchRepoArgs extends WatchRepoFilters {
  repo: string;
  host?: string;
  limit: number;
}

// 【補足】コマンド本体。同期関数で、gh CLI の呼び出し（./lib/gh.ts の gh()）も同期実行。
// 引数不正は TypeError、リポジトリ未検出は Error を投げ、例外はそのまま呼び出し元（yargs のハンドラー実行）へ伝播する。
export function runWatchRepo(args: WatchRepoArgs): void {
  if (!isOwnerRepo(args.repo)) {
    throw new TypeError(`--repo must be <owner>/<repo>, got ${args.repo}`);
  }
  if (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > 100) {
    throw new TypeError(
      `--limit must be an integer from 1 to 100, got ${args.limit}`,
    );
  }
  const [owner, repo] = args.repo.split('/');
  // Validates the flag (a blank one is refused, not read as no host) and
  // the resolved host before it becomes part of a path.
  // フラグと解決済みのホスト名をパスに組み込む前に検証する。
  // 空白文字だけのフラグは「ホスト指定なし」と解釈せず拒否する。
  setGhHost(args.host);
  const host = resolveGhHost(args.host) ?? 'github.com';
  setGhHost(host);
  const path = watchRepoCursorPath(repoRoot(), host, owner, repo, args);
  const existing = readWatchRepoCursor(path);

  // 【補足】gh の認証を確認したうえで `gh api graphql` を実行する。-f は文字列、-F は型付き
  // （数値）として変数を渡す gh のオプション。結果は `as` で型を付けるだけで実行時検証はしない。
  ensureAuthenticated();
  const data = JSON.parse(
    gh(
      'api',
      'graphql',
      '-f',
      `query=${PRS_QUERY}`,
      '-f',
      `owner=${owner}`,
      '-f',
      `name=${repo}`,
      '-F',
      `first=${args.limit}`,
    ),
  ) as {
    data: {
      viewer: { login: string };
      repository: {
        pullRequests: {
          pageInfo: { hasNextPage: boolean };
          nodes: RepoPr[];
        };
      } | null;
    };
  };
  if (!data.data.repository) {
    throw new Error(`repository ${args.repo} not found on ${host}`);
  }
  const { pageInfo, nodes: prs } = data.data.repository.pullRequests;
  // A copy: `existing` is what the write below compares with.
  // コピーを使う。
  // existing は後の書き込み時に比較する元の値である。
  const cursor: WatchRepoCursor = {
    ...(existing ?? {
      version: 1,
      host,
      owner,
      repo,
      initialized: false,
      heads: {},
    }),
    viewer: data.data.viewer.login,
  };
  const result = diffRepoWatch(prs, cursor, args, pageInfo.hasNextPage);
  // The cursor lands before the output, so a probe that prints and then dies
  // cannot report the same transitions again on the next fire.
  // 出力する前にカーソルを保存する。
  // 出力直後に処理が終了しても、次回に同じ変化を再通知せずに済む。
  if (JSON.stringify(result.cursor) !== JSON.stringify(existing)) {
    mkdirSync(dirname(path), { recursive: true });
    atomicWriteFileSync(path, `${JSON.stringify(result.cursor, null, 2)}\n`);
  }
  // 【補足】イベントがあるときだけ 1 行の JSON を出力する。空出力が「起こさない」合図になる。
  if (result.events.length > 0) {
    writeStdoutLine(
      JSON.stringify({
        repo: args.repo,
        events: result.events,
        ...(result.deferred > 0 ? { deferred: result.deferred } : {}),
      }),
    );
  }
}

// 【補足】yargs の配列オプションは未指定・単一値・配列のいずれにもなり得るので、
// 空白を除いた空でない文字列の配列にそろえる。
function stringList(value: unknown): string[] {
  if (value === undefined) return [];
  return (Array.isArray(value) ? value : [value])
    .map((entry) => String(entry).trim())
    .filter((entry) => entry.length > 0);
}

export const watchRepoCommand: CommandModule = {
  command: 'watch-repo',
  describe:
    'Probe for a scheduled task gate: print the open PRs of a repository that were opened, pushed or marked ready since the last run, and nothing when none were',
  builder: (yargs) =>
    yargs
      .option('repo', {
        type: 'string',
        demandOption: true,
        describe: '<owner>/<repo> to watch',
      })
      .option('host', {
        type: 'string',
        describe: 'GitHub host (default: GH_HOST or github.com)',
      })
      .option('limit', {
        type: 'number',
        default: DEFAULT_WATCH_LIMIT,
        describe: 'Most recently updated open PRs to read (1-100)',
      })
      .option('author', {
        type: 'string',
        array: true,
        describe: 'Only PRs by these logins',
      })
      .option('label', {
        type: 'string',
        array: true,
        describe: 'Only PRs carrying one of these labels',
      })
      .option('review-requested', {
        type: 'boolean',
        default: false,
        describe: 'Only PRs whose review was requested from you',
      })
      .option('exclude-drafts', {
        type: 'boolean',
        default: false,
        describe: 'Skip draft PRs',
      })
      .option('exclude-bots', {
        type: 'boolean',
        default: false,
        describe: 'Skip PRs opened by bot accounts',
      })
      .option('exclude-mine', {
        type: 'boolean',
        default: false,
        describe: 'Skip your own PRs',
      }),
  // 【補足】yargs はケバブケースのオプション（--review-requested）をキャメルケース
  // （reviewRequested）でも argv に入れるため、ここではキャメルケースで読んでいる。
  handler: (argv) => {
    runWatchRepo({
      repo: String(argv['repo']),
      host: argv['host'] as string | undefined,
      limit: Number(argv['limit']),
      authors: stringList(argv['author']),
      labels: stringList(argv['label']),
      reviewRequested: Boolean(argv['reviewRequested']),
      excludeDrafts: Boolean(argv['excludeDrafts']),
      excludeBots: Boolean(argv['excludeBots']),
      excludeMine: Boolean(argv['excludeMine']),
    });
  },
};
