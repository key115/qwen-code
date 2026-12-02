/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// `qwen review match-remote`: which local git remote serves a PR's
// owner/repo. Step 1 of /review needs this twice — to decide whether a
// `pr-url` target gets the worktree flow or lightweight mode, and to pick
// the fetch remote for a bare PR number — and the rule used to live in the
// prompt as prose, where it shipped a substring match (review one repo, post
// to another) and hand-guessed remotes. The rule is now exact-segment
// equality, tested here, and the orchestrator only relays the outcome.
//
// Outcomes: exactly one matching remote — its name on stdout, exit 0. No
// match — `none` on stdout, exit 6 (the lightweight-mode signal). Several —
// every name on stdout, exit 7; picking among them is not this command's
// call, and the review stops rather than guesses (the same rule the prose
// had). 7, not 2 — 2 stays reserved for shell-level misuse, like run's
// 3-not-2 choice. Not a git repository, or git unavailable — exit 1, fail
// closed like the other gates.
// `qwen review match-remote` は PR の owner/repo を扱うローカルの Git リモートを調べる。
// /review の手順1では、`pr-url` を作業ツリー方式と軽量モードのどちらで処理するか、また番号だけの PR ではどのリモートからフェッチするかを決める。
// 以前はプロンプトの文章で説明し、部分一致で別のリポジトリに投稿したり、リモートを推測したりすることがあった。
// 現在の規則はパス要素単位の完全一致で、ここ（テスト済みのコード）で判定し、オーケストレーターは結果を伝えるだけ。
// 一致が一つなら名前を標準出力に出して 0、なければ `none` を出して 6（軽量モード）、複数なら全候補を出して 7 で終了し、勝手に選ばずレビューを停止する。
// 終了コード 2 はシェルでの使い方の誤りに予約するため 7 を使う。
// run が 2 ではなく 3 を使うのと同じ考え方。
// リポジトリ外や Git が使えない場合は他の検査と同様、終了コード 1 で停止する。

// 【補足】このファイルの役割: `qwen review match-remote --owner --repo [--host] [--group-path]` の実装。
// packages/cli/src/commands/review.ts で yargs サブコマンドとして登録され、
// /review スキル（packages/core/src/skills/bundled/review/SKILL.md の Step 1）から呼ばれる。
// 実際の照合ロジック（URL 解析・ホスト同一視・要素単位の完全一致）は lib/remote-match.ts の matchRemotes() にあり、
// このファイルは Git の実行、ホストの決定、結果の標準出力と終了コードへの変換だけを担う。
// 終了コードのまとめ: 0=一意に一致 / 1=Git 実行不能 / 6=一致なし（軽量モード）/ 7=複数一致（停止）。
// process.exit() ではなく process.exitCode を設定して return するのは、出力のフラッシュを待ってから終了させるため【推測】。

import type { CommandModule } from 'yargs';
import { resolveGhHost } from './lib/gh.js';
import { git } from './lib/git.js';
import { matchRemotes } from './lib/remote-match.js';
import {
  writeStdoutLine,
  writeStderrLineSafe,
} from '../../utils/stdioHelpers.js';

// 【補足】runMatchRemote() の入力。`host?:` の `?` はオプショナルプロパティ（undefined を許す）で、
// Java のオーバーロードや null 許容フィールドの代わりに使われる。
interface MatchRemoteArgs {
  owner: string;
  repo: string;
  /** Absent means inherit an operator-exported GH_HOST, else github.com. */
  // 省略時は運用者が設定した GH_HOST を引き継ぎ、なければ github.com を使う。
  host?: string;
  /**
   * The target's FULL group path when its URL grammar carries one (Aone
   * nested groups) — with it, the match compares every path segment
   * against a three-or-more-segment remote; without it, only the
   * non-injective last-two collapse is compared.
   */
  // URL が完全なグループパスを表す場合のその値（Aone の入れ子グループなど）。
  // 指定されればリモートのパスが三要素以上でも全要素を比較できる。
  // なければ末尾二要素だけを比べるため、一意にならないことがある。
  groupPath?: string;
}

// 【補足】処理の流れ:
//   1. git rev-parse で Git が使えるか確認（失敗なら exit 1）
//   2. --host → GH_HOST → github.com の順でホストを決定
//   3. `git remote -v` の出力を matchRemotes() に渡して一致するリモート名を得る
//   4. 一致数に応じて標準出力と終了コードを設定（0 / 6 / 7）
// 戻り値は void で、結果はすべて標準出力・標準エラー・process.exitCode で伝える。
export function runMatchRemote(args: MatchRemoteArgs): void {
  // The gate is "git works here", not "this is a work tree": a bare clone
  // (mirror/CI-style checkout) serves the whole flow — `git remote -v`,
  // fetch-pr's fetch, and `git worktree add` all succeed inside one — so
  // `--is-inside-work-tree` printing `false` must not stop the review.
  // Failure means git itself refused the repository — carry its fatal to
  // stderr (a fixed two-cause guess misreports container CI's `dubious
  // ownership` refusals) and fail closed.
  // ここで確かめるのは、その場所で Git が動くこと。
  // ミラーや CI で使うベアクローンでも `git remote -v`、fetch-pr のフェッチ、`git worktree add` はすべて使えるので、`--is-inside-work-tree` が `false` を返してもレビューを打ち切らない。
  // Git 自身がリポジトリを拒否した場合は元のエラーを標準エラーに渡して停止する。
  // 原因を二通りに固定して推測すると、コンテナ CI の `dubious ownership` を誤って報告してしまう。
  try {
    git('rev-parse', '--is-inside-work-tree');
  } catch (err) {
    writeStderrLineSafe(
      `match-remote: git cannot resolve this repository: ${
        (err as Error).message
      }`,
    );
    process.exitCode = 1;
    return;
  }

  // resolveGhHost leaves the default to the caller; the matcher's
  // comparison needs a concrete host.
  // resolveGhHost は既定のホストを呼び出し元に任せるが、照合には具体的なホストが必要。
  // 【補足】`??`（Null 合体演算子）は左辺が null/undefined のときだけ右辺を使う。
  // Java の Objects.requireNonNullElse(a, b) に近い。
  const host = resolveGhHost(args.host) ?? 'github.com';

  let remoteV: string;
  try {
    remoteV = git('remote', '-v');
  } catch (err) {
    writeStderrLineSafe(
      `match-remote: \`git remote -v\` failed: ${(err as Error).message}`,
    );
    process.exitCode = 1;
    return;
  }

  const { matched } = matchRemotes(remoteV, {
    owner: args.owner,
    repo: args.repo,
    host,
    groupPath: args.groupPath,
  });

  // Loud `writeStdoutLine`, not the `*Safe` variant: this line is the
  // command's load-bearing result. If the write fails, the orchestrator
  // must see a non-zero exit (fail-closed), not exit 0 with empty output.
  // この一行はコマンドの結果そのものなので、書き込みエラーを報告する `writeStdoutLine` を使う。
  // 失敗時は、空出力で終了コード 0 になるのでなく、オーケストレーターに非ゼロ終了を知らせる必要がある。
  if (matched.length === 1) {
    writeStdoutLine(matched[0]);
    return;
  }

  if (matched.length === 0) {
    writeStdoutLine('none');
    writeStderrLineSafe(
      `match-remote: no remote matches ${host}/${args.owner}/${args.repo} ` +
        'by exact host + owner/repo equality — the PR is not served by any ' +
        'remote of this repository.',
    );
    process.exitCode = 6;
    return;
  }

  // 【補足】ここに来るのは 2 件以上一致した場合。候補をすべて出力し、選ばずに exit 7 で止める。
  for (const name of matched) {
    writeStdoutLine(name);
  }
  writeStderrLineSafe(
    `warning: ${matched.length} remotes match ${host}/${args.owner}/${args.repo} ` +
      `(${matched.join(', ')}); refusing to pick one — the review stops here.`,
  );
  process.exitCode = 7;
}

// 【補足】yargs のコマンド定義。オプション名 `group-path` はケバブケースのため、
// handler では argv['group-path'] として取り出し、runMatchRemote() の groupPath に詰め替えている。
export const matchRemoteCommand: CommandModule = {
  command: 'match-remote',
  describe:
    'Print the git remote whose URL matches an owner/repo by exact host + owner/repo equality (exit 6 when none, exit 7 when several)',
  builder: (yargs) =>
    yargs
      .option('owner', {
        type: 'string',
        demandOption: true,
        describe: 'The repository owner (from the PR URL, or `review meta`)',
      })
      .option('repo', {
        type: 'string',
        demandOption: true,
        describe: 'The repository name',
      })
      .option('host', {
        type: 'string',
        describe:
          "The PR's host — from its URL, or from `review meta` for a bare number (omitted: inherit an operator-exported GH_HOST, else github.com)",
      })
      .option('group-path', {
        type: 'string',
        describe:
          "The target's FULL group path (`group/subgroup/project`) when its URL carries a nested group — compares every path segment against nested-group remotes (without it only the last two segments are compared)",
      }),
  handler: (argv) => {
    runMatchRemote({
      owner: String(argv['owner']),
      repo: String(argv['repo']),
      host: (argv as { host?: string }).host,
      groupPath: (argv as { 'group-path'?: string })['group-path'],
    });
  },
};
