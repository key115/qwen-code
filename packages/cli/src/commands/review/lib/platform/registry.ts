/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Provider registry + detection. The platform is chosen from (in order) a
// `--host` on the CANONICAL Aone pair, an explicit NON-Aone `--host` (a
// host flag outranks the remote-URL hint in BOTH directions), a remote URL
// on the canonical pair, an explicit NON-Aone remote (beats the cwd
// probe), the current clone's origin remote (the FAMILY predicate — the
// one place a non-canonical `*.alibaba-inc.com` host still reads as
// Aone), and finally GitHub. An explicit family-but-not-canonical host is
// a GHE instance and stays GitHub. Detection is read-only and never throws
// — an unreadable origin simply falls through to GitHub. (There is no
// `--platform` flag; an explicit `--host` is the practical override.)
// プロバイダーの登録と判定。
// まず `--host` を優先し、Aone の正規の二つなら Aone、それ以外を明示したらそちらを選ぶ。
// 次に同じ規則で明示したリモート URL を判定する。
// それもなければ現在のクローンの origin を調べ、最後は GitHub とする。
// 正規の二つ以外の `*.alibaba-inc.com` も Aone に含めるのは、origin から補うときだけ。
// そうしたホストを明示したときは GHE として GitHub を選ぶ。
// 判定は読み取り専用で例外を投げず、origin を読めなければ GitHub に戻る。
// `--platform` フラグはなく、明示的に切り替えるには `--host` を使う。
//
// 【補足】このファイルの役割: レビュー対象が GitHub か Aone かを判定し、対応する ReviewPlatformReader
// （github.ts の githubReader / aone.ts の aoneReader）を返す入口。
// - getPlatformReader(): fetch-pr.ts / fetch-diff.ts / meta.ts / pr-context.ts / issue-context.ts / comment-body.ts から呼ばれる。
// - detectPlatformKind(): 種別だけが必要な cleanup.ts / presubmit.ts / comment-status.ts から呼ばれる。
// 判定の優先順位（detectPlatformKind 内）:
//   1. --host が Aone の正規ホスト → aone、2. それ以外の --host → github、
//   3. リモート URL が正規ホスト → aone、4. それ以外のリモート URL → github、
//   5. cwd の origin が Aone 系列（*.alibaba-inc.com を含む）→ aone、6. それ以外 → github。

import { gitOpt } from '../git.js';
import { isAoneCanonicalHost, isAoneHostFamily } from '../remote-match.js';
import { aoneReader, parseRemoteUrl } from './aone.js';
import { githubReader } from './github.js';
import type { PlatformKind, ReviewPlatformReader } from './types.js';

/** A hint the caller already has about which platform the target lives on. */
// 対象のプラットフォームについて、呼び出し元ですでに分かっている情報。
export interface PlatformHint {
  /** A `--host` flag or a host discovered elsewhere. */
  // `--host` で指定したホスト、または別の方法で検出済みのホスト。
  host?: string;
  /** A git remote URL (e.g. the `--remote` under review). */
  // Git リモートの URL（レビュー対象の `--remote` など）。
  remoteUrl?: string;
}

/** Hosts that identify Aone Code on the FAMILY predicate — the canonical
 *  web/git pair PLUS any `*.alibaba-inc.com` host. This is the NO-EXPLICIT-
 *  SIGNAL fallback predicate (the cwd origin probe) only: an EXPLICIT host
 *  or remote on a family host that is NOT the canonical pair is a GitHub
 *  Enterprise instance (`ghe.alibaba-inc.com` is the live example the write
 *  gate already refuses the family for), and routing its reads at a1 would
 *  authenticate against the wrong platform and fetch an unrelated
 *  same-numbered MR. Delegates to the remote-match predicates so every
 *  Aone gate normalizes identically (port, trailing-dot FQDN spelling,
 *  case) — a dotted-spelling clone that passes detection cannot be refused
 *  by a downstream gate that normalized differently. */
// ドメイン系列によって Aone Code と判定するホスト。
// 正規の Web 用・Git 用の二つに加え、すべての `*.alibaba-inc.com` を含む。
// この規則はホストもリモートも明示されず、cwd の origin にフォールバックする場合だけに使う。
// 正規の二つ以外の同系列ホストを明示した場合は GHE である（例は `ghe.alibaba-inc.com`。
// 書き込み側でも系列名だけでは受け付けない）。
// その読み取りを a1 に送ると違うプラットフォームで認証して同じ番号の別の MR を取得してしまう。
// ポート、完全修飾名の末尾ドット、大小文字は remote-match の共通判定で正規化し、ある表記が判定を通った後で下流の異なる正規化によって拒否されるのを防ぐ。
export function isAoneHost(host: string | undefined): boolean {
  return isAoneHostFamily(host);
}

/** scheme://[user@]host/… or [user@]host:path → host. DELEGATES to the
 *  canonical aone.parseRemoteUrl — detection and the identity parser must
 *  read the SAME grammar, or a shape one accepts the other refuses
 *  misroutes silently (a `?`-bearing userinfo once detected 'github' while
 *  the canonical parser said Aone). One parser, one source of truth. */
// scheme://[user@]host/… または [user@]host:path からホストを取り出す。
// 判定と対象識別が異なる構文を解釈してルーティングを誤らないよう、共通の aone.parseRemoteUrl を使う。
// 以前はユーザー情報に `?` があると、正規のパーサーでは Aone なのに検出結果が GitHub になっていた。
function hostOfRemoteUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  return parseRemoteUrl(url)?.host;
}

/** The cwd clone's origin URL, or undefined when unreadable / not a repo.
 *  Delegates to lib/git's `gitOpt` — the subsystem's shared git policy
 *  (`GIT_TERMINAL_PROMPT=0`, the shared timeout, fresh per call) — instead
 *  of forking its own probe options. */
// cwd にあるクローンの origin URL。
// 読めない場合やリポジトリ外の場合は undefined。
// 個別にオプションを用意せず、lib/git の `gitOpt` に委ねる。
// サブシステム共通の Git 設定（`GIT_TERMINAL_PROMPT=0` と共通のタイムアウトを呼び出しごとに適用）を使う。
function cwdOriginUrl(): string | undefined {
  return gitOpt('remote', 'get-url', 'origin') ?? undefined;
}

// 【補足】hint は省略可能（`?`）。`hint?.host?.trim()` はオプショナルチェーンで、途中が undefined なら
// 例外にせず undefined を返す（Java の null チェックの連鎖を 1 式で書ける）。
export function detectPlatformKind(hint?: PlatformHint): PlatformKind {
  // Trim the hint host: the predicates lowercase and strip a port but do not
  // trim, and padded hosts are a known-good input class (setGhHost trims).
  // EXPLICIT signals (a --host flag, a --remote URL) select Aone only on
  // the CANONICAL pair: the caller named the host, and a non-canonical
  // `*.alibaba-inc.com` name is a GHE instance, not Aone — the family
  // wildcard here would authenticate the review against the wrong platform
  // and read an unrelated same-numbered MR (the review skill always passes
  // --host, so this arm is the one the GHE PRs ride).
  // 判定関数が行うのは小文字化とポートの除去だけなので、ホストの前後空白はここで除く。
  // 空白付きホストも有効な入力で、setGhHost でも除去している。
  // --host や --remote URL を明示した場合は、正規の二つだけを Aone と見なす。
  // それ以外の `*.alibaba-inc.com` は GHE であり、系列名で Aone と判定すると間違ったプラットフォームで認証し、無関係な同番号の MR を読んでしまう。
  // スキルが常に --host を渡すため、GHE の PR はこの経路を通る。
  const hintHost = hint?.host?.trim();
  if (isAoneCanonicalHost(hintHost)) return 'aone';
  // An EXPLICIT host flag outranks the remote-URL hint — in both
  // directions. fetch-pr threads both hints (the review remote's URL and
  // the caller's --host), and a remoteUrl-first order let an Aone origin
  // hijack an explicitly-GitHub invocation: because MR ids are global, the
  // hijack can SUCCEED — building the worktree/diff from an unrelated MR
  // head under the caller's label. The explicit host failing loudly with a
  // refspec the other remote cannot serve is strictly safer than silent
  // wrong evidence. (The flag's describe text makes the same promise: it
  // "selects the platform".)
  // 明示したホストは、どちらのプラットフォームを選ぶ場合もリモート URL のヒントより優先する。
  // fetch-pr はレビュー用リモート URL と --host の両方を渡すが、URL を先にしたときは Aone の origin が明示した GitHub に優先してしまった。
  // MR の ID はグローバルなため、誤った呼び出しが成功し、指定された対象の名前で別の MR の先端から作業ツリーと差分を作ることがある。
  // 明示ホストの refspec をリモートが提供できず明確に失敗するほうが、誤った根拠を黙って使うことを防げる。
  // フラグの説明でもホストが「プラットフォームを選択する」としている。
  if (hintHost) return 'github';
  // Same canonical-only rule for an explicit remote: a family-only remote
  // is a GHE clone, and its refs are GitHub-shaped.
  // 明示したリモートも正規の二つだけを Aone と判定する。
  // それ以外の同系列のリモートは GHE のクローンで、参照形式は GitHub と同じ。
  if (isAoneCanonicalHost(hostOfRemoteUrl(hint?.remoteUrl))) return 'aone';
  // An explicit NON-Aone remote is a positive GitHub signal — it must win
  // over the cwd probe, or an explicitly-GitHub-targeted subcommand run
  // from an Aone clone would be hijacked to Aone. Before this seam existed
  // these flows were cwd-independent (always GitHub).
  // Aone 以外のリモートを明示したことを GitHub を選ぶ根拠とし、cwd の判定より優先する。
  // Aone のクローンから実行しても、明示的に GitHub を指定したコマンドを Aone に送らないため。
  // この判定の導入前、これらの経路は cwd に依存せず常に GitHub だった。
  if (hint?.remoteUrl) return 'github';
  // No explicit signal: fall back to the cwd clone's origin, where the
  // FAMILY predicate stands — an origin the user did not name explicitly is
  // the one place a non-canonical Aone-family host still reads as Aone.
  // 明示指定がなければ、cwd のクローンの origin にフォールバックする。
  // ユーザーが名指ししていない origin を調べるこの場合だけ、系列による判定を適用し、正規の二つ以外の Aone 系ホストも Aone と扱う。
  if (isAoneHost(hostOfRemoteUrl(cwdOriginUrl()))) return 'aone';
  return 'github';
}

// 【補足】判定結果に応じて実装オブジェクトを返すだけの簡単なファクトリ。呼び出し側はプラットフォームの違いを意識せず
// ReviewPlatformReader のメソッドを呼べる（Strategy パターン相当）。
export function getPlatformReader(hint?: PlatformHint): ReviewPlatformReader {
  return detectPlatformKind(hint) === 'aone' ? aoneReader : githubReader;
}
