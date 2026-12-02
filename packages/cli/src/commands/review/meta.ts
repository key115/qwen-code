/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// `qwen review meta`: the PR/repo identity facts the skill used to derive
// with prose `gh` commands — `gh repo view --json owner,name,url` for a bare
// PR number's owner/repo+host, and `gh pr view --json headRefOid` for the
// live head SHA (Step 7's post target and the 422 head-drift check). One
// JSON object on stdout; the caller never names a `gh` invocation.
//
// With no positional number: resolve the repository only. With one: also
// answer that PR's head SHA and canonical web URL.
// `qwen review meta` は、従来スキルの説明に書いていた `gh` コマンドで求めていた PR とリポジトリの識別情報を取得する。
// PR 番号だけの場合の owner/repo とホストは `gh repo view --json owner,name,url`、現在の先端 SHA は `gh pr view --json headRefOid` に相当し、手順7の投稿対象と 422 の先端移動検査に使う。
// 結果は標準出力の一つの JSON オブジェクトで、呼び出し元が gh の呼び出しを記述する必要はない。
// 位置引数の番号を省略したらリポジトリのみ、番号があればその PR の先端 SHA と正規の Web URL も返す。

// 【補足】このファイルの役割: `qwen review meta [pr_number] [--repo owner/repo] [--host h]` の実装。
// packages/cli/src/commands/review.ts でサブコマンドとして登録され、/review スキルの Step 1（番号だけの PR の解決）と
// Step 7（packages/core/src/skills/bundled/review/references/posting.md: 投稿先の ownerRepo / headSha 取得、422 時の先端移動検査）から呼ばれる。
// 実際の API 呼び出しは lib/platform/registry.ts の getPlatformReader() が返すリーダー
// （GitHub なら gh CLI、Aone なら a1 CLI）に委譲し、このファイルはホストの決定・検証と終了コードの分類を担う。
// 終了コード: 0=成功（JSON を標準出力）/ 1=環境・実行時の失敗 / 2=呼び出し方の誤り（TypeError）。

import type { CommandModule } from 'yargs';
import {
  HOSTNAME_RE,
  isOwnerRepo,
  resolveGhHost,
  setGhHost,
} from './lib/gh.js';
import { getPlatformReader } from './lib/platform/registry.js';
import {
  writeStdoutLine,
  writeStderrLineSafe,
} from '../../utils/stdioHelpers.js';

// 【補足】runMeta() の入力。すべて省略可能で、省略時は cwd のクローンからリポジトリを検出する。
interface MetaArgs {
  prNumber?: number;
  repo?: string;
  host?: string;
}

// 【補足】標準出力に 1 行の JSON として出す結果。platform は 'github' / 'aone' など。
// number / headSha / webUrl は PR 番号を渡したときだけ埋まる（JSON.stringify は undefined のキーを省く）。
export interface MetaResult {
  platform: string;
  host: string;
  ownerRepo: string;
  number?: number;
  headSha?: string;
  webUrl?: string;
}

// 【補足】処理の流れ:
//   1. --repo の形式検証（誤りは TypeError → exit 2）
//   2. --host のヒントからプラットフォームを判定し、リーダーを取得
//   3a. --repo 指定時: ホストをフラグ/環境変数から決め、検証してから認証確認
//   3b. --repo 省略時: 認証確認 → cwd クローンからリポジトリ検出 → ルーティング先ホストを決めて setGhHost()
//   4. PR 番号があれば getPrMeta() で先端 SHA と URL を追加
// 認証やネットワークの失敗はリーダー側が Error を投げ、handler で exit 1 に分類される。
export function runMeta(args: MetaArgs): MetaResult {
  // Usage errors (a malformed --repo) must surface before the auth gate:
  // `gh auth login` can never fix the invocation, and exit 2 is the
  // caller's "repair the invocation" signal.
  // --repo の形式不正など引数の誤りは認証確認の前に報告する。
  // `gh auth login` では引数は直らない。
  // 呼び出し側は終了コード 2 で、呼び出し方を修正すべきだと判断できる。
  if (args.repo !== undefined && !isOwnerRepo(args.repo)) {
    throw new TypeError(
      `expected owner/repo, got ${JSON.stringify(args.repo)}`,
    );
  }
  const platform = getPlatformReader({ host: args.host });

  let host: string;
  let ownerRepo: string;
  if (args.repo !== undefined) {
    // Explicit repo: the host comes from the flag/env. On GitHub it may
    // default to github.com; on any other platform there is NO default —
    // emitting `platform: 'aone'` beside `host: 'github.com'` would hand a
    // consumer a contradiction (feeding the host back flips detection to
    // GitHub and retargets at the same-named repo), so require `--host`.
    // The gate is the FLAG, not the resolved value: `resolveGhHost` also
    // inherits the GH_HOST env, and counting that fallback as a host source
    // off GitHub would leave the contradiction intact (an operator's
    // standard GHE export beside an Aone target). Everything here is pure
    // resolution and validation, so it all runs before the auth gate —
    // detection is read-only, and `a1 auth login` cannot fix a missing
    // `--host` either.
    // リポジトリを明示する場合、ホストはフラグまたは環境変数から取る。
    // GitHub では github.com を既定にできるが、それ以外のプラットフォームには既定値がない。
    // Aone と github.com を組み合わせて出すと、呼び出し元がホストを渡し直したときに GitHub に切り替わり、同名の別のリポジトリを指すので、`--host` を必須とする。
    // 確認するのはフラグの存在であり、環境変数 GH_HOST を継承する `resolveGhHost` の結果ではない。
    // GitHub 以外でその環境変数へのフォールバックをホストの出どころと数えると、Aone 対象の横に運用者の通常の GHE 用 GH_HOST 設定がある場合に矛盾が残ってしまうためである。
    // 検出は読み取り専用で、ここまでの解決と検証には認証が要らず、`a1 auth login` では --host の指定漏れも直らないため、認証確認に先立って実行する。
    ownerRepo = args.repo;
    // An empty-string flag is a missing flag: resolveGhHost treats it as
    // unset and falls through to the env, which must not bypass the guard.
    // 値が空のフラグは未指定とする。
    // resolveGhHost は空文字列を無視して環境変数を使うが、それを明示指定と見なして検査を通してはいけない。
    if (
      (args.host === undefined || args.host.trim() === '') &&
      platform.kind !== 'github'
    ) {
      throw new TypeError(
        `--repo on a ${platform.kind} target needs --host — there is no default host off GitHub`,
      );
    }
    host = resolveGhHost(args.host) ?? 'github.com';
    // Gate it the same way the discovery branch does: `resolveGhHost` also
    // reads the GH_HOST env and never validates, so an unroutable env value
    // (underscore intranet alias) must not be emitted as the host label while
    // every sibling rejects it when welded back as --host. An env-sourced
    // failure is environmental (exit 1), a --host typo was already classified
    // exit 2 by the handler's own setGhHost.
    // 検出する分岐と同じ方法でホストを検査する。
    // `resolveGhHost` は GH_HOST も読むが妥当性は検査しないため、アンダースコア付き社内別名などルーティングに使えない値をホスト名として返すと、他のコマンドが --host で再利用したときに拒否される。
    // 環境値の不備は終了コード 1。
    // --host フラグの誤記はハンドラー自身の setGhHost がすでに終了コード 2 に分類する。
    if (!HOSTNAME_RE.test(host)) {
      throw new Error(
        `cannot route at the ${
          args.host !== undefined ? '--host flag' : 'GH_HOST environment'
        } ${JSON.stringify(host)} — not a hostname the review subcommands accept`,
      );
    }
    platform.ensureAuthenticated();
  } else {
    platform.ensureAuthenticated();
    const id = platform.resolveRepo();
    ownerRepo = `${id.owner}/${id.repo}`;
    host = id.host;
    // The discovered host is a label only until it routes: with several gh
    // auths (github.com + an Enterprise login) a bare `gh pr view --repo`
    // would resolve at github.com while the output claims the URL's host.
    // An explicit flag/env keeps precedence over the discovery. But the
    // routed value can be a host gh tolerates yet HOSTNAME_RE rejects
    // (underscore intranet aliases, IPv6 literals) — that is an
    // environmental condition, not a --host typo, so name the actual source
    // and fail in the runtime class (exit 1), never as a usage error that
    // blames a flag the caller never passed.
    //
    // Off GitHub the env half of that precedence is DROPPED: the Aone
    // reader never routes a gh call, so an operator's ambient GH_HOST
    // export (the standard GHE pattern) beside an Aone-origin clone must
    // not override the discovered host — it would veto a valid Aone
    // invocation at the HOSTNAME_RE gate below (the explicit-`--repo`
    // branch's no-default-host guard names the same interference class).
    // Only an explicit --host flag overrides discovery there.
    // 検出したホストをルーティングに反映しなければ単なるラベルにすぎない。
    // github.com と Enterprise の両方にログインしている場合、`gh pr view --repo` だけでは github.com を選び、表示した URL のホストと食い違い得る。
    // 明示したフラグや環境変数が検出結果より優先されるが、gh が許容しても HOSTNAME_RE が拒否する値（アンダースコア付きの社内別名や IPv6 リテラルなど）なら、実際の指定元を示し、環境上の失敗を終了コード 1 とする。
    // ユーザーが渡していない --host の誤記とは扱わない。
    // 一方、GitHub 以外では環境変数は優先しない。
    // Aone の読み取り処理に gh は関係なく、通常の GHE 用 GH_HOST で Aone の origin から検出したホストを上書きすると、後の HOSTNAME_RE の検査で有効な Aone の呼び出しを拒否しかねない。
    // これはリポジトリを明示する分岐で既定ホストを設けない理由と同じで、検出結果を上書きするのは明示した --host フラグだけ。
    // 【補足】routed の決定: GitHub なら「--host → GH_HOST → 検出ホスト」、それ以外なら「--host → 検出ホスト」。
    // `(args.host ?? '').trim() || undefined` は、未指定・空・空白のみを undefined に揃える慣用句。
    const routed =
      (platform.kind === 'github'
        ? resolveGhHost(args.host)
        : (args.host ?? '').trim() || undefined) ?? id.host;
    if (!HOSTNAME_RE.test(routed)) {
      throw new Error(
        `cannot route at the ${
          args.host !== undefined ? '--host flag' : 'discovered repo-URL host'
        } ${JSON.stringify(routed)} — not a hostname the review subcommands accept`,
      );
    }
    setGhHost(routed);
  }

  const result: MetaResult = { platform: platform.kind, host, ownerRepo };
  if (args.prNumber !== undefined) {
    const meta = platform.getPrMeta(args.prNumber, ownerRepo);
    result.number = meta.number;
    result.headSha = meta.headSha;
    result.webUrl = meta.webUrl;
  }
  return result;
}

export const metaCommand: CommandModule = {
  command: 'meta [pr_number]',
  describe:
    'Print the review platform identity facts for this repository (and, with a PR number, its live head SHA and URL) as one JSON object',
  builder: (yargs) =>
    yargs
      .positional('pr_number', {
        type: 'number',
        describe:
          'A PR number — adds its live headSha and webUrl to the output',
      })
      .option('repo', {
        type: 'string',
        describe:
          'owner/repo — skips the cwd repository resolution (a bare number resolves through the upstream of a fork clone)',
      })
      .option('host', {
        type: 'string',
        describe:
          "The host the target lives on. The canonical Aone hosts (code.alibaba-inc.com / gitlab.alibaba-inc.com) select the a1 backend — a non-canonical *.alibaba-inc.com host is a GitHub Enterprise instance and stays on gh; omitted: detected from the clone's origin, else GitHub (GH_HOST, then github.com).",
      }),
  // 【補足】handler: PR 番号の検証（正の整数以外は exit 2）→ setGhHost() で --host を検証・設定 → runMeta()。
  // 例外の型で終了コードを分ける: TypeError（引数の誤り）は 2、それ以外（認証・API・環境）は 1。
  handler: (argv) => {
    const prNumber = argv['pr_number'] as number | undefined;
    if (
      prNumber !== undefined &&
      (!Number.isInteger(prNumber) || prNumber <= 0)
    ) {
      writeStderrLineSafe(
        `meta: pr_number must be a positive integer, got ${JSON.stringify(argv['pr_number'])}`,
      );
      process.exitCode = 2;
      return;
    }
    const host = (argv as { host?: string }).host;
    try {
      setGhHost(host);
      const result = runMeta({
        prNumber,
        repo: (argv as { repo?: string }).repo,
        host,
      });
      writeStdoutLine(JSON.stringify(result));
    } catch (err) {
      writeStderrLineSafe(`meta: ${(err as Error).message}`);
      process.exitCode = err instanceof TypeError ? 2 : 1;
    }
  },
};
