/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// `qwen review fetch-diff`: write a PR's full unified diff to a file. This
// absorbs the lightweight-mode prose (`gh pr diff <n> --repo <o/r> > file`):
// redirecting through the subcommand keeps the host routing (`--host`) in
// code and gives the caller back the size facts it needs for paging
// decisions without a second read of the file.
// `qwen review fetch-diff` は PR 全体の unified diff をファイルに書く。
// 以前の軽量モードの説明にあった `gh pr diff <n> --repo <o/r> > file` を引き受け、ホストのルーティング（`--host`）をコード側で処理する。
// ページ分割の判断に必要なサイズも返すので、呼び出し元がファイルを読み直さずに済む。

// 【補足】このファイルの役割: `/review` スキルの軽量モード（クロスリポジトリ PR など fetch-pr で
// ワークツリーを作らない経路）で、PR の差分だけをファイルに保存するサブコマンド。
// - packages/cli/src/commands/review.ts で `qwen review` 配下に登録される（fetchDiffCommand）。
// - 呼び出し側は packages/core/src/skills/bundled/review/SKILL.md や references/posting.md の手順
//   （再アンカー用の差分取得など）で、LLM エージェントがシェル経由で実行する。
// - 実際の取得は lib/platform/registry.ts の getPlatformReader() が返す GitHub(gh) / Aone(a1) の
//   リーダーに委譲する。結果は {diffPath, lines, chars} の JSON 1 行として標準出力に出す。

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { CommandModule } from 'yargs';
import { isOwnerRepo, setGhHost } from './lib/gh.js';
import { getPlatformReader } from './lib/platform/registry.js';
import {
  assertWritableOutPath,
  commandPrefixed,
  ensureReviewTmpDir,
  writesIntoReviewTmp,
} from './lib/paths.js';
import {
  writeStdoutLine,
  writeStderrLineSafe,
} from '../../utils/stdioHelpers.js';

interface FetchDiffArgs {
  prNumber: number;
  repo: string;
  /** As yargs gave it: a repeated --out is an array, ruled by
   * `assertWritableOutPath` before any use. */
  // yargs が渡した値をそのまま保持する。
  // --out を繰り返した場合は配列になるので、使用する前に `assertWritableOutPath` で検査する。
  out: unknown;
  /** The `--host` flag, fed to platform detection (an Aone host selects a1). */
  // プラットフォーム判定に渡す `--host` フラグ。
  // Aone のホストなら a1 を選ぶ。
  host?: string;
}

// 【補足】標準出力に JSON で返す結果。lines/chars はスキル側がページ分割して読むかどうかの判断に使う。
export interface FetchDiffResult {
  diffPath: string;
  lines: number;
  chars: number;
}

// 【補足】処理の流れ: (1) 引数検証 → (2) 出力先検証 → (3) `.qwen/tmp` の安全確認 → (4) 認証確認
// → (5) 差分取得 → (6) ファイル書き込み → (7) サイズを返す。安価な検査を先に済ませ、
// 失敗が確定している呼び出しでネットワーク処理のコストを払わない順序になっている。
// 引数エラーは TypeError として投げ、ハンドラー側で終了コード 2 に変換される。
export function runFetchDiff(args: FetchDiffArgs): FetchDiffResult {
  // Usage errors (a malformed --repo) precede the auth gate — `gh auth
  // login` can never fix the invocation, and exit 2 is the caller's
  // "repair the invocation" signal.
  // --repo の形式不正などの引数エラーは認証確認より前に報告する。
  // `gh auth login` では引数は直らず、終了コード 2 は呼び出し方を修正すべきことを示す。
  if (!isOwnerRepo(args.repo)) {
    throw new TypeError(
      `expected owner/repo, got ${JSON.stringify(args.repo)}`,
    );
  }
  // An empty or directory --out resolves to the cwd or dies EISDIR AFTER the
  // fetch — classify it before fetching.
  // 空の --out は cwd に解決され、ディレクトリ指定のままではフェッチ後に EISDIR で失敗する。
  // フェッチの前に判定する。
  assertWritableOutPath(args.out);
  // Lightweight mode's first writer into `.qwen/tmp`: refused before the
  // auth gate and the fetch, like every other guarded command — a
  // redirected scratch directory is not a round that can run, and nothing
  // it costs should be paid first.
  // 軽量モードで最初に `.qwen/tmp` に書く処理。
  // 他の検査対象コマンドと同様に、作業用ディレクトリが別の場所へ向け直されていれば（シンボリックリンクなど）認証や取得の前に拒否する。
  // その状態ではラウンドを実行できないため、先に時間を費やさない。
  if (writesIntoReviewTmp(args.out)) ensureReviewTmpDir('fetch-diff');
  const platform = getPlatformReader({ host: args.host });
  platform.ensureAuthenticated();

  // ghRaw keeps the diff's trailing bytes; normalise exactly one trailing
  // newline so the written file ends cleanly without dropping content.
  // ghRaw は差分の末尾のバイトも保持する。
  // 内容を落とさずファイルの終端を整えるため、末尾の改行をちょうど 1 つにそろえる（ここで末尾の改行をすべて除き、書き込み時に 1 つ付ける）。
  const diff = platform.fetchDiff(args.prNumber, args.repo).replace(/\n+$/, '');

  const diffPath = resolve(args.out);
  mkdirSync(dirname(diffPath), { recursive: true });
  // An empty diff writes a 0-byte file — never '\n': plan-diff parses a
  // one-blank-line file as 1 diff line with zero files and dies with a
  // coverage-hole error instead of taking the designed empty-plan branch.
  // 'latin1' re-encodes each char code back to its byte — ghRaw's byte
  // fidelity holds end to end (a Latin-1/Shift-JIS diff survives intact).
  // 差分が空なら改行も書かず、0バイトのファイルにする。
  // 空行一つでは plan-diff が差分一行、ファイルゼロと数え、空の計画を扱う分岐に入らず未確認部分のエラーになる。
  // latin1 で各文字コードを元の一バイトに戻すことで、ghRaw から書き込みまで Latin-1 や Shift-JIS の差分もそのまま保つ。
  writeFileSync(diffPath, diff === '' ? '' : diff + '\n', 'latin1');

  return {
    diffPath,
    lines: diff === '' ? 0 : diff.split('\n').length,
    chars: diff.length,
  };
}

// 【補足】yargs のコマンド定義。CommandModule は yargs の型で、command（書式）/ describe（説明）/
// builder（引数定義）/ handler（実行本体）を持つオブジェクト。Java でいえば picocli の @Command クラスに近い。
// 終了コードの規約: 2 = 呼び出し方の誤り（修正して再実行すべき）、1 = 実行時エラー（認証・通信など）。
export const fetchDiffCommand: CommandModule = {
  command: 'fetch-diff <pr_number>',
  describe: "Write a PR's full unified diff to a file",
  builder: (yargs) =>
    yargs
      .positional('pr_number', {
        type: 'number',
        demandOption: true,
        describe: 'The PR number',
      })
      .option('repo', {
        type: 'string',
        demandOption: true,
        describe: 'The PR repository, owner/repo',
      })
      .option('host', {
        type: 'string',
        describe:
          "The host the target lives on. The canonical Aone hosts (code.alibaba-inc.com / gitlab.alibaba-inc.com) select the a1 backend — a non-canonical *.alibaba-inc.com host is a GitHub Enterprise instance and stays on gh; omitted: detected from the clone's origin, else GitHub (GH_HOST, then github.com).",
      })
      .option('out', {
        type: 'string',
        demandOption: true,
        describe: 'Where to write the diff',
      }),
  handler: (argv) => {
    const prNumber = argv['pr_number'] as number | undefined;
    if (
      prNumber === undefined ||
      !Number.isInteger(prNumber) ||
      prNumber <= 0
    ) {
      writeStderrLineSafe(
        `fetch-diff: pr_number must be a positive integer, got ${JSON.stringify(argv['pr_number'])}`,
      );
      process.exitCode = 2;
      return;
    }
    const host = (argv as { host?: string }).host;
    // 【補足】setGhHost() で gh CLI の接続先ホスト（GitHub Enterprise など）をプロセス全体に設定してから取得する。
    try {
      setGhHost(host);
      const result = runFetchDiff({
        prNumber,
        repo: String(argv['repo']),
        // As yargs gave it: a repeated --out is an array, which the shared
        // ruling refuses as a usage error. `String()` joined it into one
        // comma path and wrote there.
        // yargs が返した値をそのまま渡す。
        // --out の重複による配列は、共有の判定が引数エラーとして拒否する。
        // 以前は `String()` がカンマでつながった一つのパスに変換し、そこに書き込んでいた。
        out: argv['out'],
        host,
      });
      writeStdoutLine(JSON.stringify(result));
    } catch (err) {
      writeStderrLineSafe(
        commandPrefixed('fetch-diff', (err as Error).message),
      );
      process.exitCode = err instanceof TypeError ? 2 : 1;
    }
  },
};
