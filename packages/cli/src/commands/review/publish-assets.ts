/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// `qwen review publish-assets`: host evidence images for a PR review in the
// user-designated assets repository, and hand back commit-pinned URLs.
//
// GitHub's API cannot attach images to review comments — the web UI's
// drag-and-drop upload has no API equivalent — so image evidence must be hosted
// somewhere durable and referenced by URL. This command is the ONLY sanctioned
// way a review gets it there, and it inherits the shape of the skill's other
// public write (`submit`) deliberately:
//
//   - **Designated destination.** It writes only to `QWEN_REVIEW_ASSETS_REPO`,
//     an owner/repo the user set by hand — never to a repo the model chose. No
//     designation, no publish, exit 3. (A separate variable from
//     `QWEN_REVIEW_SCRATCH_REPO` on purpose: the scratch repo's contract
//     forbids PR-derived content, and evidence screenshots are exactly that.)
//   - **Authorised run.** It publishes only when the run is authorised to post
//     the review itself — the same args-file re-parse and target binding as
//     `submit`, from the same shared gate. A terminal-only review has no
//     business pushing the PR's behaviour to a public branch.
//   - **Auditable.** It writes a manifest naming every file it pushed and the
//     commit they landed on, next to the other review artifacts, where
//     `cleanup`'s sweep and a curious human can find it.
//
// Mechanics: files land on branch `pr-assets/<pr>-review` of the assets repo
// via the Contents API (no local clone, no SSH — the manual flow this feature
// grew from measured SSH pushes failing where HTTPS worked, and `gh api` IS
// HTTPS with gh's own auth). URLs are pinned to the final commit SHA, so a
// posted comment's evidence is immutable even if the branch later moves.
//
// 日本語
// `qwen review publish-assets`: PR レビューの証拠画像を、利用者が指定したアセット用リポジトリに置き、
// コミット固定（commit-pinned）の URL を返す。
//
// GitHub の API ではレビューコメントに画像を添付できない（Web UI のドラッグ＆ドロップによるアップロードに
// 相当する API がない）。そのため画像の証拠は永続的な場所に置き、URL で参照する必要がある。
// このコマンドはレビューがそこへ画像を置く「唯一の」公認手段であり、スキルのもう 1 つの公開書き込み
// （`submit`）と同じ形を意図的に受け継いでいる:
//
//   - **指定された書き込み先。** 書き込むのは `QWEN_REVIEW_ASSETS_REPO`（利用者が手で設定した owner/repo）だけで、
//     モデルが選んだリポジトリには決して書かない。指定がなければ公開せず exit 3。
//     （`QWEN_REVIEW_SCRATCH_REPO` と別の変数にしているのは意図的: scratch リポジトリの契約は PR 由来の内容を禁じており、
//     証拠のスクリーンショットはまさにそれに当たる。）
//   - **認可された実行。** レビュー自体を投稿する権限がある実行のときだけ公開する。`submit` と同じ共有ゲートで、
//     同じ引数ファイルの再解析と対象の紐付けを行う。端末表示だけのレビューが PR の挙動を公開ブランチに push する理由はない。
//   - **監査可能。** push したすべてのファイルと、それが載ったコミットを記したマニフェストを他のレビュー成果物の隣に書く。
//     `cleanup` の掃除処理や、気になった人間がそこで見つけられる。
//
// 仕組み: ファイルはアセット用リポジトリのブランチ `pr-assets/<pr>-review` に Contents API 経由で置く
// （ローカル clone も SSH も使わない。この機能の元になった手作業の手順では、HTTPS は通るのに SSH の push が
// 失敗する事例が計測されており、`gh api` は gh 自身の認証を使う HTTPS そのものである）。URL は最終コミットの SHA に
// 固定するので、後でブランチが動いても投稿済みコメントの証拠は変わらない。
//
// 【補足】このファイルの役割: `qwen review publish-assets` サブコマンドの実装。
// packages/cli/src/commands/review.ts で `.command(publishAssetsCommand)` として登録される。
// 処理は「ゲート 0〜2（PR 番号・書き込み先・認可）→ ファイル収集 → 全件検証 → アップロード →
// マニフェスト書き出し → （任意で）findings 成果物へ URL を書き戻し」の順。
// 拒否時は常に「stderr に理由・stdout に {"published": false}・exit code 3」という統一の形をとる。
// 関連: ./lib/assets.ts（ブランチ名・パス・URL・検証の純粋関数）、./lib/gh.ts（gh CLI 呼び出し）、
// ./lib/authorization.ts（submit と共有の書き込み認可）、./findings.ts（findings 成果物の検証と再構築）。

import type { CommandModule } from 'yargs';
import { createHash } from 'node:crypto';
import { readFileSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { writeStdoutLine, writeStderrLine } from '../../utils/stdioHelpers.js';
import { gh, ghWithInputRetried, resolveGhHost, setGhHost } from './lib/gh.js';
import { reviewWriteAuthorization } from './lib/authorization.js';
import { operatorReviewSettings } from './lib/review-settings.js';
import {
  ASSET_HEADER_BYTES,
  assetsBranch,
  parseAssetsRepo,
  rawAssetUrl,
  remoteAssetPath,
  validateAssetBatch,
  validateAssetContent,
  type AssetsManifest,
  type PublishedAsset,
} from './lib/assets.js';
import { validateFindings, buildReport, type Finding } from './findings.js';

// 【補足】handler が yargs の argv から組み立てる引数。`string | undefined` は省略可能なオプション
// （Java の @Nullable に近い）。userAuthorized は利用者がこのセッションで投稿を明示的に頼んだ場合だけ true。
interface PublishAssetsArgs {
  pr: number;
  reviewedRepo: string | undefined;
  files: string[] | undefined;
  findings: string | undefined;
  findingsOut: string | undefined;
  out: string;
  host: string | undefined;
  userAuthorized: boolean;
  skillArgs: string | undefined;
  /** The standing `review.comment` setting, for the shared authorisation gate. （共有の認可ゲートに渡す、常設の `review.comment` 設定） */
  defaultComment?: boolean;
}

/** The Contents-API dance for one file: create, or update when it exists. （1 ファイル分の Contents API 手順: 新規作成し、既に存在すれば更新する） */
// 【補足】GitHub の Contents API（PUT repos/{repo}/contents/{path}）は、既存ファイルを更新する場合に
// その blob の sha を要求する。そこでまず sha なしで PUT し、「既に存在する」系の 422 のときだけ
// GET で sha を取って再 PUT する。content は Base64 文字列で送る必要がある。
function putContent(
  repo: string,
  branch: string,
  remotePath: string,
  contentBase64: string,
  pr: number,
): void {
  const api = `repos/${repo}/contents/${remotePath}`;
  const message = `review evidence for PR #${pr}`;
  // 【補足】sha の有無で JSON ボディを作り分けるアロー関数。`sha?: string` は省略可能引数。
  const payload = (sha?: string) =>
    JSON.stringify({
      message,
      content: contentBase64,
      branch,
      ...(sha ? { sha } : {}),
    });
  try {
    ghWithInputRetried(payload(), 'api', '-X', 'PUT', api, '--input', '-');
  } catch (err) {
    // Retry ONLY the already-exists shape (a 422 asking for the blob sha —
    // the idempotent re-run case, since identical content hashes to the same
    // remote path). Anything else — auth, network, a 404 on the repo — is
    // rethrown as itself: a catch-all retry here would answer a 401 with a
    // second failure from the sha lookup, burying the error the user needs.
    //
    // Anchored `HTTP 422`, never a bare `422`: execFileSync embeds the whole
    // command line in err.message, and the API path bakes in the PR number —
    // publishing evidence for PR #422 (or #4220) would otherwise read every
    // failure, 401 included, as "already exists". Caught by this skill's own
    // review.
    //
    // 日本語
    // 再試行するのは「既に存在する」形（blob の sha を求める 422）の場合だけ。これは同一内容なら同じリモートパスに
    // ハッシュされるため起きる、冪等な再実行のケースである。それ以外（認証、ネットワーク、リポジトリの 404 など）は
    // そのまま再送出する。ここで何でも再試行すると、401 に対して sha 取得という 2 つ目の失敗を返すことになり、
    // 利用者に必要なエラーが埋もれてしまう。
    //
    // 素の `422` ではなく `HTTP 422` に限定する: execFileSync は err.message にコマンドライン全体を埋め込み、
    // API パスには PR 番号が入る。そうしないと PR #422（や #4220）の証拠を公開するときに、401 を含むあらゆる失敗が
    // 「既に存在する」と読まれてしまう。このスキル自身のレビューで見つかった。
    const msg = err instanceof Error ? err.message : String(err);
    if (!/HTTP 422|"sha"|sha wasn't supplied|already exists/i.test(msg)) {
      throw err;
    }
    let existing: string;
    try {
      existing = gh(
        'api',
        `${api}?ref=${encodeURIComponent(branch)}`,
        '--jq',
        '.sha',
      ).trim();
    } catch {
      // The retry premise was wrong (the 422 was not the sha-missing shape —
      // branch protection, say — and the path does not exist): the GET's 404
      // must not replace the PUT error the user actually needs.
      // 再試行の前提が誤っていた（422 が sha 欠落の形ではなく、たとえばブランチ保護で、パスも存在しない）場合、
      // GET の 404 で、利用者が本当に必要とする PUT のエラーを置き換えてはならない。
      throw err;
    }
    if (existing === '' || existing === 'null') {
      // The path is claimed to exist yet has no blob sha to update against —
      // whatever is going on, a PUT with sha:"null" would only bury the
      // original error under a second 422. Surface the first failure.
      // パスは存在すると言われたのに更新の基準となる blob の sha がない。何が起きているにせよ、
      // sha:"null" で PUT しても元のエラーを 2 回目の 422 の下に埋めるだけなので、最初の失敗を表に出す。
      throw err;
    }
    ghWithInputRetried(
      payload(existing),
      'api',
      '-X',
      'PUT',
      api,
      '--input',
      '-',
    );
  }
}

/** Ensure the assets branch exists; create it from the default branch if not. （アセット用ブランチの存在を保証する。無ければ既定ブランチから作る） */
// 【補足】手順: (1) GET git/ref/heads/<branch> で存在確認（404 のときだけ「無い」と判断）→
// (2) リポジトリの default_branch とその先頭 SHA を取得 → (3) POST git/refs でブランチを作成。
// 再実行や二重送信で「既に存在する」と言われた場合は成功扱いにする（冪等性の確保）。
function ensureBranch(repo: string, branch: string): void {
  // Ref paths keep their slashes LITERAL — that is the form GitHub's own docs
  // use for slash-named refs, and %2F-encoding them routes inconsistently
  // across endpoints (a 404 here would read as "branch missing" and send the
  // create call into a 422 on every re-run). The branch name is built from a
  // validated integer and fixed strings, so literal interpolation is safe; the
  // contents `?ref=` QUERY VALUE below is a different position and keeps its
  // encoding.
  //
  // 日本語
  // ref のパスではスラッシュを「そのまま」にする。それが GitHub 自身のドキュメントがスラッシュを含む ref に使う形であり、
  // %2F にエンコードするとエンドポイントによって振り分けが一貫しない（ここで 404 になると「ブランチが無い」と読まれ、
  // 再実行のたびに作成呼び出しが 422 になる）。ブランチ名は検証済みの整数と固定文字列から作るので、そのまま埋め込んでも安全。
  // 下の contents の `?ref=` のクエリ値は別の位置なのでエンコードを保つ。
  try {
    gh('api', `repos/${repo}/git/ref/heads/${branch}`);
    return;
  } catch (err) {
    // Only a 404 means "branch missing". A 401/403/exhausted-5xx caught here
    // would send the create call at a branch that exists and bury the real
    // error under its 422 — the exact catch-all-shape putContent's comment
    // warns against.
    // 「ブランチが無い」を意味するのは 404 だけ。ここで 401/403/再試行を使い切った 5xx を拾うと、
    // 存在するブランチに作成呼び出しを送り、本当のエラーをその 422 の下に埋めてしまう。
    // まさに putContent のコメントが警告している「何でも拾う」形である。
    const msg = err instanceof Error ? err.message : String(err);
    if (!/HTTP 404|Not Found/i.test(msg)) throw err;
  }
  const defaultBranch = gh('api', `repos/${repo}`, '--jq', '.default_branch');
  let baseSha: string;
  // (validated non-empty below — a jq miss must not POST sha:"")
  // （下で空でないことを検証する。jq が値を取れなかったときに sha:"" を POST してはならない）
  try {
    baseSha = gh(
      'api',
      `repos/${repo}/git/ref/heads/${defaultBranch.trim()}`,
      '--jq',
      '.object.sha',
    );
  } catch (err) {
    // GitHub reports a default_branch even for an EMPTY repo, so the failure
    // lands here — as a bare 404 that reads like the branch-missing case.
    // Name the actual condition and what fixes it.
    // GitHub は「空の」リポジトリにも default_branch を返すので、失敗はここで起きる。
    // しかもブランチが無いケースに見える素の 404 として。実際の状況と直し方を明示する。
    const msg = err instanceof Error ? err.message : String(err);
    if (/HTTP 404|Not Found/i.test(msg)) {
      throw new Error(
        `assets repository ${repo} appears to be empty (its default branch ` +
          `${defaultBranch.trim()} has no commits). Push an initial commit to ` +
          'it once; publish-assets creates and reuses its own branch from there.',
      );
    }
    throw err;
  }
  const base = baseSha.trim();
  if (base === '' || base === 'null') {
    throw new Error(
      `could not resolve the head of ${repo}@${defaultBranch.trim()} — the ` +
        'ref lookup returned nothing to branch from.',
    );
  }
  try {
    ghWithInputRetried(
      JSON.stringify({ ref: `refs/heads/${branch}`, sha: base }),
      'api',
      '-X',
      'POST',
      `repos/${repo}/git/refs`,
      '--input',
      '-',
    );
  } catch (err) {
    // A retried create can double-fire after a proxy 502 that GitHub in fact
    // processed; the duplicate answers "Reference already exists", and an
    // existing branch is this function's goal, not a failure. ONLY that
    // message — a broad HTTP 422 here would also swallow "Object does not
    // exist" (a bad sha), leaving every later PUT to fail against a branch
    // that was never created, far from the cause.
    // 再試行された作成は、GitHub が実際には処理していたプロキシの 502 の後に二重に発火することがある。
    // 重複分は "Reference already exists" を返すが、ブランチが存在することはこの関数の目的であり失敗ではない。
    // 対象は「そのメッセージだけ」: ここで HTTP 422 を広く拾うと "Object does not exist"（不正な sha）まで飲み込み、
    // 作られていないブランチに対して後続の PUT がすべて、原因から遠い場所で失敗することになる。
    const msg = err instanceof Error ? err.message : String(err);
    if (!/already exists/i.test(msg)) throw err;
  }
}

// 【補足】コマンド本体。テストからも直接呼ばれる（publish-assets.test.ts）。戻り値は無く、結果は
// stdout の JSON 1 行（{"published": true|false, count?}）と process.exitCode で呼び出し側
// （LLM が実行するスキル手順）に伝える。process.exit() ではなく exitCode を設定するのは、
// 未出力のバッファを捨てずに自然終了させるため【推測】。
export function runPublishAssets(args: PublishAssetsArgs): void {
  // Every refusal in this command speaks one language: a stderr line naming
  // the reason, `{"published": false}` on stdout, exit 3. One helper, used by
  // every gate — seven inline copies of the same three lines is how one site
  // eventually forgets the exit code.
  // このコマンドの拒否はすべて同じ形で伝える: 理由を書いた stderr の 1 行、stdout の `{"published": false}`、exit 3。
  // すべてのゲートが 1 つのヘルパーを使う。同じ 3 行を 7 か所に書き写すと、いずれどこかで終了コードを書き忘れる。
  const refuse = (reason: string): void => {
    writeStderrLine(`publish-assets: refused — ${reason}`);
    writeStdoutLine(JSON.stringify({ published: false }));
    process.exitCode = 3;
  };

  // ── Gate 0: a PR identity that can name a branch ──────────────────────────
  // yargs `type: 'number'` happily passes NaN, 0, -1 and 3.5 through, and with
  // `--user-authorized` the authorization gate never re-parses the target — so
  // without this check a `--pr abc` run creates branch `pr-assets/NaN-review`.
  // Sibling discipline: `submit` guards the identical input the same way.
  // ── ゲート 0: ブランチ名にできる PR 番号 ──
  // yargs の `type: 'number'` は NaN、0、-1、3.5 も素通しする。さらに `--user-authorized` 付きだと認可ゲートは
  // 対象を再解析しない。この検査がないと `--pr abc` でブランチ `pr-assets/NaN-review` が作られる。
  // 兄弟コマンドの `submit` も同じ入力を同じ方法で防いでいる。
  if (!Number.isInteger(args.pr) || args.pr <= 0) {
    refuse(`--pr must be a positive integer, got ${String(args.pr)}.`);
    return;
  }

  // ── Gate 1: a designated destination ──────────────────────────────────────
  // ── ゲート 1: 指定された書き込み先 ──
  // 【補足】parseAssetsRepo は {repo} か {error} を返す。`'error' in repoResult` はユニオン型を
  // プロパティの有無で絞り込む型ガード（in 演算子による narrowing）で、以降 repoResult.repo が使える。
  const repoResult = parseAssetsRepo(process.env['QWEN_REVIEW_ASSETS_REPO']);
  if ('error' in repoResult) {
    refuse(repoResult.error);
    return;
  }
  const repo = repoResult.repo;

  // ONE effective host, resolved BEFORE the gate: the gate must bind the
  // host the write will actually route at, not merely the flag. Binding
  // args.host while routing at effectiveHost let a GH_HOST-driven Enterprise
  // write pass a github.com authorisation; caught by this skill's own review.
  //
  // Validate the RAW flag first: a non-empty all-whitespace `--host` must
  // throw setGhHost's documented TypeError here (it resolves to '' / falsy,
  // which would skip the routing setGhHost below and silently retarget the
  // Contents-API write at the env/default host). `setGhHost('')` legitimately
  // resets; `setGhHost(' ')` throws — so guard on presence, not on trim-non-empty.
  //
  // 日本語
  // 実際に使うホストを 1 つ、ゲートの「前に」決める。ゲートはフラグの値ではなく、書き込みが実際に向かうホストを
  // 紐付けなければならない。args.host を紐付けつつ effectiveHost に送っていたため、GH_HOST 経由の Enterprise への
  // 書き込みが github.com 用の認可で通ってしまっていた。このスキル自身のレビューで見つかった。
  //
  // まず生のフラグを検証する: 空白だけの空でない `--host` は、ここで setGhHost の文書化された TypeError を投げなければならない
  // （そのまま解決すると '' つまり偽値になり、下の setGhHost による振り分けを飛ばして、Contents API の書き込み先を
  // 環境変数や既定のホストに黙って変えてしまう）。`setGhHost('')` は正当なリセットで、`setGhHost(' ')` は例外を投げる。
  // だから trim 後に空でないかではなく、指定の有無で判定する。
  // 【補足】setGhHost はモジュール内のグローバル状態（以降の gh 呼び出しのホスト）を書き換える。ここでは検証のために
  // 一度設定し、直後に undefined で元に戻している。
  if (args.host !== undefined) {
    try {
      setGhHost(args.host);
    } catch (err) {
      refuse(
        `${err instanceof Error ? err.message : String(err)} (from --host)`,
      );
      return;
    }
    setGhHost(undefined); // restore default; effectiveHost routing re-applies （既定に戻す。effectiveHost による振り分けは後で再適用する）
  }
  const effectiveHost = resolveGhHost(args.host);

  // ── Gate 2: an authorised run — the same gate as `submit` ─────────────────
  // The PR identity used for authorisation binding is the PR the evidence is
  // FOR (the one under review), regardless of which repo hosts the images.
  // ── ゲート 2: 認可された実行（`submit` と同じゲート）──
  // 認可の紐付けに使う PR は、画像をどのリポジトリに置くかに関係なく、証拠の「対象」である PR（レビュー中のもの）。
  const auth = reviewWriteAuthorization({
    userAuthorized: args.userAuthorized,
    defaultComment: args.defaultComment,
    skillArgs: args.skillArgs,
    pr: args.pr,
    // Bind the REVIEWED repo when the caller names it, never the assets repo:
    // the designation itself is the consent for the destination, and binding a
    // URL-shaped authorisation against a fork-hosted assets repo refused
    // legitimately authorised runs. Without --reviewed-repo the gate binds the
    // PR number (and host) alone.
    // 呼び出し側が指定した場合は「レビュー対象の」リポジトリを紐付け、アセット用リポジトリは決して紐付けない。
    // 書き込み先については指定そのものが同意である。URL 形の認可をフォーク上のアセット用リポジトリに紐付けると、
    // 正当に認可された実行まで拒否していた。--reviewed-repo がなければ、ゲートは PR 番号（とホスト）だけを紐付ける。
    repo: args.reviewedRepo,
    host: effectiveHost,
  });
  if (!auth.ok) {
    refuse(
      `not authorised — ${auth.why}. Evidence images are published only for ` +
        'a run that is authorised to post the review itself; the findings ' +
        'and their local file paths remain in the terminal output and the ' +
        'saved report.',
    );
    return;
  }

  // …and the same effectiveHost routes the gh calls and names the URLs.
  // …そして同じ effectiveHost で gh 呼び出しを振り分け、URL のホスト名にも使う。
  if (effectiveHost) {
    try {
      setGhHost(effectiveHost);
    } catch (err) {
      // setGhHost validates the hostname and throws on garbage. From the
      // --host flag that is the caller's own typo; from an operator-exported
      // GH_HOST it would be an uncaught TypeError with a stack trace for an
      // input this command chose to read. Same answer either way, in the
      // refusal language: name the value and where it came from.
      // setGhHost はホスト名を検証し、不正なら例外を投げる。--host フラグ由来なら呼び出し側自身の打ち間違いだが、
      // 運用者が export した GH_HOST 由来だと、このコマンドが自ら読むと決めた入力に対してスタックトレース付きの
      // 未捕捉 TypeError になってしまう。どちらでも答えは同じで、拒否の形式で値と出どころを示す。
      refuse(
        `${err instanceof Error ? err.message : String(err)} (from ${
          args.host !== undefined
            ? '--host'
            : 'the GH_HOST environment variable'
        })`,
      );
      return;
    }
  }

  // ── Collect the files: --files, or every assetFiles in the artifact ───────
  // ── ファイルの収集: --files、または成果物中のすべての assetFiles ──
  let findings: Finding[] | undefined;
  const fileList: string[] = [...(args.files ?? [])];
  if (args.findings) {
    // The same refusal contract as every other malformed input in this
    // command — an unreadable or invalid artifact must not surface as a yargs
    // stack trace two screens after this file established exit-3 +
    // {"published": false} as the refusal language.
    // このコマンドの他の不正入力と同じ拒否の契約に従う。読めない・不正な成果物を、このファイルが exit 3 と
    // {"published": false} を拒否の形と定めた後で、yargs のスタックトレースとして出してはならない。
    try {
      const artifact = JSON.parse(readFileSync(resolve(args.findings), 'utf8'));
      // Accept either the raw findings array or the canonical report shape.
      // 生の findings 配列と、正規のレポート形（{findings: [...]}）のどちらも受け付ける。
      findings = validateFindings(
        Array.isArray(artifact) ? artifact : artifact.findings,
      );
    } catch (err) {
      refuse(
        `cannot use the findings artifact at ${JSON.stringify(args.findings)}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return;
    }
    for (const f of findings) {
      for (const a of f.assetFiles ?? []) fileList.push(a);
    }
  }
  // 【補足】`[...new Set(arr)]` は配列の重複を挿入順を保ったまま除く定石（Java の LinkedHashSet 相当）。
  const unique = [...new Set(fileList)];
  if (unique.length === 0) {
    // Two different empties. `--files` with nothing named is a caller error —
    // refuse (exit 3) so a wired-up pipeline notices. `--findings` whose
    // artifact simply carries no evidence is the ORDINARY case for most
    // reviews — a no-op, exit 0, so an orchestrator may call this
    // unconditionally on every posting run without manufacturing a failure to
    // repair.
    // 「空」には 2 種類ある。`--files` で何も指定しないのは呼び出し側の誤りなので拒否（exit 3）し、組み込んだパイプラインが
    // 気付けるようにする。`--findings` の成果物に単に証拠が無いのは大半のレビューにとって「普通の」ケースなので、
    // 何もせず exit 0 とする。こうしてオーケストレーターは、直すべき失敗を生まずに投稿のたびに無条件で呼べる。
    if (args.findings) {
      writeStderrLine(
        'publish-assets: no finding carries assetFiles — nothing to publish.',
      );
      writeStdoutLine(JSON.stringify({ published: false, count: 0 }));
      return;
    }
    refuse('no files to publish.');
    return;
  }

  // ── Validate before any write: one bad file refuses the batch ─────────────
  // All-or-nothing on purpose, mirroring the Create-Review API's own shape: a
  // partially published evidence set is harder to reason about than a refused
  // one, and the caller can drop the offending file and re-run (idempotent by
  // content hash).
  // ── 書き込み前に検証: 1 つでも不正なファイルがあればまとめて拒否 ──
  // 全部か無しか（all-or-nothing）は意図的で、Create Review API 自体の形に倣っている。一部だけ公開された証拠の集合は
  // 拒否されたものより扱いにくく、呼び出し側は問題のファイルを外して再実行できる（内容ハッシュにより冪等）。
  // 【補足】関数内に interface を宣言できる（スコープはこの関数内に限られる）。Prepared はアップロード準備済みの
  // 1 ファイル、Stat は stat 結果（サイズ判定用）を表す。
  interface Prepared {
    file: string;
    bytes: number;
    sha256: string;
    remotePath: string;
    contentBase64: string;
  }
  interface Stat {
    file: string;
    abs: string;
    basename: string;
    bytes: number;
  }
  const stats: Stat[] = [];
  for (const file of unique) {
    const abs = resolve(file);
    try {
      const st = statSync(abs);
      if (!st.isFile()) throw new Error('not a regular file');
      stats.push({ file, abs, basename: basename(abs), bytes: st.size });
    } catch (err) {
      refuse(
        `cannot read ${JSON.stringify(file)}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return;
    }
  }
  // Per-file rules and the aggregate cap live in one pure ruling
  // (validateAssetBatch), so the 40MB total is unit-tested without fixtures.
  // ファイルごとの規則と合計の上限は 1 つの純粋な判定（validateAssetBatch）にまとめてあるので、
  // 40MB の合計上限をフィクスチャなしで単体テストできる。
  const batch = validateAssetBatch(stats);
  if (!batch.ok) {
    refuse(batch.reason);
    return;
  }
  const prepared: Prepared[] = [];
  for (const st of stats) {
    let content: Buffer;
    try {
      content = readFileSync(st.abs);
    } catch (err) {
      // stat succeeded moments ago; a file vanishing between the two is the
      // same refusal as one that never existed.
      // stat はついさっき成功している。その間にファイルが消えた場合も、最初から無かった場合と同じ拒否にする。
      refuse(
        `cannot read ${JSON.stringify(st.file)}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return;
    }
    // The batch ruling above admitted the file by name and size; this one
    // admits it by CONTENT — an extension is a claim anyone can make, and
    // the allowlist is only as strong as the bytes behind it.
    // 上のバッチ判定は名前とサイズでファイルを認めた。こちらは「内容」で認める。拡張子は誰でも名乗れる主張であり、
    // 許可リストの強さは、その裏にある実際のバイト列次第である。
    // 【補足】先頭 ASSET_HEADER_BYTES（16 バイト）のマジックナンバーで画像形式を判定する。
    const contentRuling = validateAssetContent(
      st.basename,
      content.subarray(0, ASSET_HEADER_BYTES),
    );
    if (!contentRuling.ok) {
      refuse(`${JSON.stringify(st.file)}: ${contentRuling.reason}`);
      return;
    }
    // 【補足】内容の SHA-256 をリモートパスに含めるので、同じ内容は同じパスになり再実行が冪等になる。
    const sha256 = createHash('sha256').update(content).digest('hex');
    prepared.push({
      file: st.file,
      bytes: st.bytes,
      sha256,
      remotePath: remoteAssetPath(args.pr, st.basename, sha256),
      contentBase64: content.toString('base64'),
    });
  }

  // ── Publish ───────────────────────────────────────────────────────────────
  // ── 公開 ──
  // 【補足】gh は同期実行（execFileSync）なので、アップロードは 1 ファイルずつ順番に行われ、
  // それぞれがブランチ上の別コミットになる。
  const branch = assetsBranch(args.pr);
  ensureBranch(repo, branch);
  for (const p of prepared) {
    putContent(repo, branch, p.remotePath, p.contentBase64, args.pr);
  }
  // Pin URLs to the branch head read AFTER the uploads — never to a PUT
  // response's `commit` field, whose shape on an identical-content update is
  // GitHub's to decide, not ours to assume. One extra call buys independence
  // from that assumption, and every uploaded file exists at this head because
  // the uploads are sequential commits on one branch.
  // URL はアップロードの「後に」読んだブランチの先頭に固定する。PUT 応答の `commit` フィールドには決して固定しない。
  // 同一内容の更新でのその形は GitHub が決めることで、こちらが前提にしてよいものではない。呼び出し 1 回の追加で
  // その前提から独立でき、アップロードは 1 つのブランチ上の連続したコミットなので、すべてのファイルがこの先頭に存在する。
  const headSha = gh(
    'api',
    `repos/${repo}/git/ref/heads/${branch}`,
    '--jq',
    '.object.sha',
  ).trim();

  const published: PublishedAsset[] = prepared.map((p) => ({
    file: p.file,
    remotePath: p.remotePath,
    url: rawAssetUrl({
      host: effectiveHost,
      repo,
      commitSha: headSha,
      remotePath: p.remotePath,
    }),
    bytes: p.bytes,
    sha256: p.sha256,
  }));

  // 【補足】監査用マニフェスト。push したファイル・コミット SHA・PR 番号を --out に書く（cleanup の掃除対象にもなる）。
  const manifest: AssetsManifest = {
    repo,
    branch,
    commitSha: headSha,
    pr: args.pr,
    published,
  };
  const outPath = resolve(args.out);
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  // ── Pipeline mode: write the URLs back into the findings artifact ─────────
  // ── パイプラインモード: URL を findings 成果物に書き戻す ──
  // 【補足】各指摘の assetFiles（ローカルパス）を公開 URL に対応付け、`assets` フィールドとして加えた新しい
  // 指摘オブジェクトを作る（スプレッド `{ ...f, assets }` で元オブジェクトは変更しない）。その後 buildReport で
  // 正規のレポート形に組み直し、--findings-out に書く。後続の工程（レビュー本文の作成など）がこの URL を使う【推測】。
  if (findings && !args.findingsOut) {
    writeStderrLine(
      'publish-assets: --findings given without --findings-out — the URLs are ' +
        'in the manifest only; the artifact keeps local paths.',
    );
  }
  if (findings && args.findingsOut) {
    const urlByFile = new Map(published.map((p) => [p.file, p.url]));
    const updated = findings.map((f) => {
      const urls = (f.assetFiles ?? [])
        .map((a) => urlByFile.get(a))
        // 【補足】`(u): u is string =>` は型述語（type predicate）。filter 後の配列型を (string | undefined)[] から string[] に絞る。
        .filter((u): u is string => u !== undefined);
      return urls.length > 0 ? { ...f, assets: urls } : f;
    });
    const report = buildReport(updated);
    const fOut = resolve(args.findingsOut);
    mkdirSync(dirname(fOut), { recursive: true });
    writeFileSync(fOut, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  }

  writeStderrLine(
    `publish-assets: ${published.length} file(s) → ${repo}@${branch} ` +
      `(commit ${headSha.slice(0, 9)})`,
  );
  writeStdoutLine(JSON.stringify({ published: true, count: published.length }));
}

// 【補足】yargs のサブコマンド定義。builder でオプションを宣言し、handler で argv を PublishAssetsArgs に詰め替えて
// runPublishAssets を呼ぶ。`implies: 'findings'` は --findings-out 指定時に --findings も必須にする yargs の機能。
export const publishAssetsCommand: CommandModule = {
  command: 'publish-assets',
  describe:
    'Publish review evidence images to the user-designated assets repository (QWEN_REVIEW_ASSETS_REPO) and emit commit-pinned URLs — gated on the same authorisation as submit',
  builder: (yargs) =>
    yargs
      .option('pr', {
        type: 'number',
        demandOption: true,
        describe: 'The pull request this evidence belongs to',
      })
      .option('reviewed-repo', {
        type: 'string',
        describe:
          'The owner/repo the reviewed PR lives in — strengthens the authorisation binding for URL-shaped review arguments; omit to bind by PR number alone',
      })
      .option('files', {
        type: 'string',
        array: true,
        describe: 'Evidence image files to publish',
      })
      .option('findings', {
        type: 'string',
        describe:
          'Findings artifact whose per-finding assetFiles should be published',
      })
      .option('findings-out', {
        type: 'string',
        implies: 'findings',
        describe:
          'Where to write the findings artifact with published URLs woven into each finding (requires --findings)',
      })
      .option('out', {
        type: 'string',
        demandOption: true,
        describe: 'Where to write the publish manifest',
      })
      .option('host', {
        type: 'string',
        describe: 'GitHub Enterprise host (defaults to github.com)',
      })
      .option('user-authorized', {
        type: 'boolean',
        default: false,
        describe:
          'Pass ONLY when the user asked, in a message they typed this session, for this review to be published',
      })
      .option('skill-args', {
        type: 'string',
        describe:
          'Test seam: path to the recorded review arguments (ignored when a session id is present)',
      }),
  handler: (argv) => {
    runPublishAssets({
      pr: argv['pr'] as number,
      reviewedRepo: argv['reviewed-repo'] as string | undefined,
      files: argv['files'] as string[] | undefined,
      findings: argv['findings'] as string | undefined,
      findingsOut: argv['findings-out'] as string | undefined,
      out: argv['out'] as string,
      host: argv['host'] as string | undefined,
      userAuthorized: Boolean(argv['user-authorized']),
      skillArgs: argv['skill-args'] as string | undefined,
      // The same operator-scope resolution as `submit`: the two callers of
      // the shared gate must agree on what authorises a run, or a run that
      // posts the review still refuses to publish its evidence images.
      // `submit` と同じ運用者スコープの解決を使う。共有ゲートの 2 つの呼び出し元は「何が実行を認可するか」で一致して
      // いなければならない。そうでないと、レビューは投稿するのに証拠画像の公開は拒否する実行が生まれる。
      defaultComment: operatorReviewSettings().comment,
    });
  },
};
