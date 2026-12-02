/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// `qwen review comment-body`: fetch one comment's body. The pr-context file
// caps long bodies and names this command in its truncation note — the model
// used to be handed a raw `gh api repos/…` route, which coupled the skill
// prose to GitHub's URL scheme and dropped the Enterprise host on the floor
// unless a prose rule remembered GH_HOST. The kind says which collection
// the id belongs to; GitHub review bodies are addressed per-PR, so
// `--kind review` also needs `--pr`.
//
// The body prints to stdout verbatim. For a tail too long for one shell
// preview, `--out` writes it to a file instead and the JSON result says so.
// `qwen review comment-body` は一件のコメント本文を取得する。
// pr-context のファイルでは長い本文を省略し、その案内にこのコマンドを示す。
// 以前はモデルに `gh api repos/…` の経路を直接渡していたため、スキルが GitHub 固有の URL に依存し、説明どおりに GH_HOST を設定し忘れると Enterprise ホストを取りこぼした。
// kind は ID が属するコレクションを表す。
// GitHub のレビュー本文は PR ごとに指定するので、`--kind review` には `--pr` も必要。
// 本文はそのまま標準出力に書き、一度のシェル表示に収まらない場合は `--out` でファイルに保存し、JSON の結果にその旨を示す。

// 【補足】このファイルの役割: `/review` スキルが使うサブコマンド `qwen review comment-body <id>` の実装。
// pr-context.ts が長いコメント本文を省略したときの案内文（`review comment-body <id> ...` の形）に従い、
// モデルがこのコマンドで全文を取り直す。
// packages/cli/src/commands/review.ts で yargs のサブコマンドとして登録される。
// 実際の API 呼び出しは lib/platform/registry.ts の getPlatformReader() が返す
// プラットフォーム実装（GitHub なら gh、Aone なら a1 CLI）の getCommentBody() に任せる。
// 終了コードの約束: 2 = 引数の誤り（TypeError）、1 = 実行時エラー（認証・ネットワーク等）。

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { CommandModule } from 'yargs';
import { isOwnerRepo, setGhHost } from './lib/gh.js';
import { getPlatformReader } from './lib/platform/registry.js';
import { assertWritableOutPath } from './lib/paths.js';
import { COMMENT_KINDS, type CommentKind } from './lib/platform/types.js';
import {
  writeStdoutLine,
  writeStderrLineSafe,
} from '../../utils/stdioHelpers.js';

// 【補足】COMMENT_KINDS は `as const` の読み取り専用タプル（lib/platform/types.ts）。
// yargs の choices は可変の string[] を要求するため、スプレッド構文でコピーして型を合わせている。
const COMMENT_KIND_CHOICES: string[] = [...COMMENT_KINDS];

// 【補足】handler が argv から組み立てて runCommentBody() に渡す引数。
// `prNumber?: number` の `?` は省略可能プロパティで、Java の nullable フィールドに近い（値は undefined）。
interface CommentBodyArgs {
  id: number;
  kind: CommentKind;
  repo: string;
  prNumber?: number;
  out?: string;
  /** The `--host` flag, fed to platform detection (an Aone host selects a1). */
  // プラットフォーム判定に渡す `--host` フラグ。
  // Aone のホストなら a1 を選ぶ。
  host?: string;
}

// 【補足】コマンド本体。comment-body.test.ts から直接呼ばれている（handler から分離しているのは
// テスト容易性のため【推測】）。
// 処理順: 1) 引数検証（TypeError を投げる） 2) プラットフォーム選択 3) 認証確認
// 4) 本文取得 5) `--out` 指定時はファイルに書いて outPath を返す。
// 戻り値の body は常に返し、出力方法（stdout か JSON 要約か）は handler が決める。
export function runCommentBody(args: CommentBodyArgs): {
  body: string;
  outPath?: string;
} {
  // Usage errors precede the auth gate: `gh auth login` can never fix the
  // invocation, and exit 2 is the caller's "repair the invocation" signal.
  // Scope: this covers the guards validated HERE. Missing required arguments
  // and an invalid `--kind` choice are rejected by the yargs layer before
  // the handler runs and exit 1 — a known gap in the exit-code contract.
  // ここで確認する引数の誤りは認証確認より先に報告する。
  // `gh auth login` で引数は直らず、呼び出し元は終了コード 2 で指定方法を修正すべきだと分かる。
  // ただし、必須引数の欠落と無効な `--kind` はハンドラーより前に yargs が拒否し、終了コード 1 になる。
  // これは既知の例外。
  if (args.kind === 'review' && args.prNumber === undefined) {
    throw new TypeError(
      '--kind review needs --pr (review bodies are addressed per-PR)',
    );
  }
  if (!isOwnerRepo(args.repo)) {
    throw new TypeError(
      `expected owner/repo, got ${JSON.stringify(args.repo)}`,
    );
  }
  // An empty or directory --out resolves to the cwd or dies EISDIR AFTER the
  // fetch — classify it before fetching.
  // 空の --out は cwd に解決され、ディレクトリ指定のままではフェッチ後に EISDIR で失敗する。
  // フェッチの前に判定する。
  if (args.out !== undefined) {
    assertWritableOutPath(args.out);
  }
  const platform = getPlatformReader({ host: args.host });
  // Aone addresses comment bodies per-MR for EVERY kind — enforce it before
  // the auth gate (this file's rule: usage errors precede auth; `a1 auth
  // login` can never fix a missing --pr). The GitHub `kind === 'review'`
  // guard above gets the same pre-auth treatment.
  // Aone ではすべての種類のコメント本文を MR ごとに指定するので、認証前に --pr の有無を確認する。
  // （このファイルの規則: 引数の誤りは認証より先に報告する。`a1 auth login` で --pr の指定漏れが直ることはない。）
  // 上の GitHub の `kind === 'review'` も同じタイミングで確認する。
  if (platform.kind === 'aone' && args.prNumber === undefined) {
    throw new TypeError(
      'aone comment bodies are addressed per-MR — pass `--pr <mr id>`',
    );
  }
  platform.ensureAuthenticated();
  const body = platform.getCommentBody(
    args.kind,
    args.id,
    args.repo,
    args.prNumber,
  );
  if (args.out !== undefined) {
    const outPath = resolve(args.out);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, body);
    return { body, outPath };
  }
  return { body };
}

export const commentBodyCommand: CommandModule = {
  command: 'comment-body <id>',
  describe:
    'Print one comment body — the fetch a pr-context truncation note names',
  builder: (yargs) =>
    yargs
      .positional('id', {
        type: 'number',
        demandOption: true,
        describe:
          'The comment id (a review id, inline-comment id, or issue-comment id)',
      })
      .option('kind', {
        type: 'string',
        choices: COMMENT_KIND_CHOICES,
        demandOption: true,
        describe:
          'Which collection the id belongs to: a review summary, an inline (diff) comment, or an issue-level comment',
      })
      .option('pr', {
        type: 'number',
        describe:
          'The PR number — required with --kind review (GitHub), and with every kind on Aone (comment bodies are addressed per-MR)',
      })
      .option('repo', {
        type: 'string',
        demandOption: true,
        describe: 'The repository, owner/repo',
      })
      .option('host', {
        type: 'string',
        describe:
          "The host the target lives on. The canonical Aone hosts (code.alibaba-inc.com / gitlab.alibaba-inc.com) select the a1 backend — a non-canonical *.alibaba-inc.com host is a GitHub Enterprise instance and stays on gh; omitted: detected from the clone's origin, else GitHub (GH_HOST, then github.com).",
      })
      .option('out', {
        type: 'string',
        describe:
          'Write the body to this file instead of stdout (for tails too long for one shell preview)',
      }),
  // 【補足】handler は yargs が解析した argv を受け取る。ここでは例外を外に投げず、
  // process.exitCode に終了コードを設定して返す（process.exit() を呼ばないので出力が切れない）。
  // catch 節では TypeError を「引数の誤り」として 2、それ以外を 1 に振り分ける。
  handler: (argv) => {
    const id = argv['id'] as number | undefined;
    const pr = argv['pr'] === undefined ? undefined : Number(argv['pr']);
    if (
      id === undefined ||
      !Number.isInteger(id) ||
      id <= 0 ||
      (pr !== undefined && (!Number.isInteger(pr) || pr <= 0))
    ) {
      writeStderrLineSafe(
        `comment-body: id and --pr must be positive integers, got ${JSON.stringify(argv['id'])} / ${JSON.stringify(argv['pr'])}`,
      );
      process.exitCode = 2;
      return;
    }
    const host = (argv as { host?: string }).host;
    // `--kind` is the one argv value yargs' element-wise `choices` does NOT
    // fully guard: a duplicated flag arrives as an ARRAY that passes choices
    // per element, and String() would coerce it to 'review,inline' — slipping
    // past the per-PR guard into the wrong API collection. Validate it is a
    // single admitted token before any platform call.
    // `--kind` は、yargs が要素ごとに適用する `choices` だけでは不十分な引数。
    // 同じフラグを二回指定すると、要素単位では許可される配列になる。
    // String() で 'review,inline' にすれば PR 単位の検査をすり抜け、別の API コレクションに届いてしまう。
    // プラットフォームの呼び出し前に、許可された値が一つだけ指定されたことを検証する。
    const kindRaw: unknown = argv['kind'];
    const kind =
      typeof kindRaw === 'string' &&
      (COMMENT_KINDS as readonly string[]).includes(kindRaw)
        ? (kindRaw as CommentKind)
        : undefined;
    if (kind === undefined) {
      writeStderrLineSafe(
        `comment-body: --kind must be a single value of ${COMMENT_KINDS.join('/')}, got ${JSON.stringify(argv['kind'])}`,
      );
      process.exitCode = 2;
      return;
    }
    // 【補足】setGhHost() は lib/gh.ts のモジュール内状態に GitHub Enterprise のホストを保存し、
    // 以降の gh 呼び出しすべてに反映する（未指定なら既定ホスト）。
    try {
      setGhHost(host);
      const result = runCommentBody({
        id,
        kind,
        repo: String(argv['repo']),
        prNumber: pr,
        out: (argv as { out?: string }).out,
        host,
      });
      if (result.outPath !== undefined) {
        writeStdoutLine(
          JSON.stringify({
            outPath: result.outPath,
            chars: result.body.length,
          }),
        );
      } else {
        // Byte-exact: writeStdoutLine would append a '\n' the body does not
        // have (an empty body would print exactly '\n') — the same artifact
        // the JSON-parse fix in getCommentBody was written to avoid.
        // 本文のバイトを正確に保つ。
        // writeStdoutLine では元の本文にない改行を追加し、空の本文も改行一文字になってしまう。
        // getCommentBody で JSON から本文を読むように改めたのも、この余分な改行を避けるため。
        process.stdout.write(result.body);
      }
    } catch (err) {
      const usage = err instanceof TypeError;
      writeStderrLineSafe(`comment-body: ${(err as Error).message}`);
      process.exitCode = usage ? 2 : 1;
    }
  },
};
