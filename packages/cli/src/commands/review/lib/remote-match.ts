/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Matching a PR's owner/repo against `git remote -v`, extracted from the
// /review skill's Step 1 prose and given tests, because the prose shipped
// two bugs: a substring comparison that matched `shao/qwen-code` against a
// `wenshao/qwen-code` remote (review one repository, post to another), and
// hand-guessed remote names that stopped a review before it read any code.
// The rule is exact segment equality, case-insensitive, on the URL's host,
// owner and repo — nothing else is a match.
// PR の owner/repo を git remote -v と照合する処理。
// /review スキルのステップ 1 の説明だけに従う方式では、shao/qwen-code が部分一致で wenshao/qwen-code に対応し、別リポジトリに投稿したり、推測したリモート名のためにコードを読む前にレビューが停止したりした。
// そこで処理を切り出してテストする。
// URL のホスト、所有者、リポジトリ名を大文字小文字を区別せず要素ごとに完全一致で比較する。
//
// 【補足】このファイルの役割: リモート URL の解析・ホスト名の同一性判定・`git remote -v` との照合を行うユーティリティ。
// - matchRemotes(): commands/review/match-remote.ts から呼ばれ、PR に対応するリモート名を探す。
// - parseRemoteUrl(): commands/review/fetch-pr.ts と submit.ts が使う（platform/aone.ts にも同名で別実装の
//   parseRemoteUrl があり、そちらは認証情報の除去など Aone 向けに厳格。混同に注意）。
// - isAoneHostFamily() / isAoneCanonicalHost(): platform/registry.ts と platform/aone.ts のプラットフォーム判定、
//   parse-args.ts の引数検証で共有される。hostsEquivalent() は lib/authorization.ts でも使われる。
//   submit.ts は書き込み先の検査で parseRemoteUrl / isAoneCanonicalHost / hostsEquivalent をまとめて使う。

export interface RemoteIdentity {
  host: string;
  owner: string;
  repo: string;
  /**
   * The FULL normalized path (`group/subgroup/project`) when the remote URL
   * carries three or more segments — the collapse to owner/repo is
   * non-injective, and matchRemotes compares every segment when both sides
   * carry a path. Two-segment remotes repeat `owner/repo` here.
   */
  // リモートの URL に 3 要素以上がある場合の、正規化した完全なパス（group/subgroup/project）。
  // 末尾の owner/repo だけでは同じ値になる異なるパスがあるため、両側にパスがあれば matchRemotes は全要素を比較する。
  // 2 要素のリモートではここにも owner/repo が入る。
  groupPath: string;
}

/** Lowercase and strip one trailing `.git`, the normal form comparison runs in. */
// 小文字化してから末尾の .git を 1 つ外し、比較用の標準形にする。
export function normalizeSegment(value: string): string {
  const v = value.toLowerCase();
  return v.endsWith('.git') ? v.slice(0, -4) : v;
}

// Aone's CR URLs use the WEB host while a clone's remote uses the GIT host —
// the same platform under two names. Treat them as one equivalence class so a
// `…/codereview/<id>` target (web host) matches its clone's remote (git host).
// Aone の CR URL とクローンのリモートは、それぞれ Web 用と Git 用のホスト名で同じプラットフォームを指す。
// 両者を同一と見なし、…/codereview/<id> の Web ホストを対応するクローンの Git ホストと照合できるようにする。
// 【補足】Set は Java の HashSet 相当。has() で O(1) の存在確認ができる。
const AONE_HOSTS = new Set(['code.alibaba-inc.com', 'gitlab.alibaba-inc.com']);

/** The ONE host spelling normalization: a port, one trailing dot (FQDN
 *  form), and case all spell the same DNS name. Both host predicates route
 *  through it so the authorisation gate and the write router can never
 *  normalize differently — the CR-URL grammar keeps `(?::\d+)?` inside the
 *  host capture, so a predicate that skipped this refused
 *  `code.alibaba-inc.com:443` against the skill-mandated
 *  `gitlab.alibaba-inc.com` after the whole review ran. */
// ホストの表記違いを正規化する唯一の処理。
// ポートの有無、FQDN の末尾のドット 1 個、大文字小文字は同じ DNS 名を表す。
// 認可と書き込み先の選択が違う正規化をしないよう両方がここを通る。
// CR URL から取り出すホストには任意のポートも含むため、この処理を省くと code.alibaba-inc.com:443 をスキル指定の gitlab.alibaba-inc.com と同一と認識できず、レビュー完了後に拒否していた。
function normalizeHostSpelling(host: string): string {
  return host.toLowerCase().replace(/:\d+$/, '').replace(/\.$/, '');
}

/** Hosts compare equal when identical, or both are an Aone web/git alias. */
// 同じホスト名、またはどちらも Aone の Web/Git 用の別名なら同一と見なす。
export function hostsEquivalent(a: string, b: string): boolean {
  const na = normalizeHostSpelling(a);
  const nb = normalizeHostSpelling(b);
  if (na === nb) return true;
  return AONE_HOSTS.has(na) && AONE_HOSTS.has(nb);
}

/** The CANONICAL Aone hosts, normalized through the shared spelling helper
 *  — but strict: no `.alibaba-inc.com` wildcard. Write routing keys on
 *  THIS, not the family: a bare `*.alibaba-inc.com` suffix also names
 *  GitHub Enterprise instances (an org's `ghe.alibaba-inc.com`), and an
 *  irreversible public write must not select the a1 path on a family
 *  resemblance. */
// Aone の正規ホストを共通ヘルパーで正規化して厳密に照合し、.alibaba-inc.com 全般には広げない。
// 組織の ghe.alibaba-inc.com のように同じ接尾辞を持つ GitHub Enterprise もあり、取り消せない公開書き込みの経路を選ぶときには系列の類似だけで a1 を選んではならない。
export function isAoneCanonicalHost(host: string | undefined): boolean {
  if (!host) return false;
  return AONE_HOSTS.has(normalizeHostSpelling(host));
}

/** Hosts that count as the Aone platform family — one canonical predicate,
 *  shared by every guard that asks "is this origin on Aone" (registry
 *  detection and aone.fetchDiff's origin guard both key on it). Normalizes
 *  the way a remote URL can spell the same DNS name: a port, one trailing
 *  dot (FQDN form), and case — so a dotted-spelling clone cannot pass
 *  detection and then be refused by a gate that normalized differently. */
// origin が Aone 系かを判定する共通の条件。
// レジストリの検出と aone.fetchDiff の照合で共有する。
// 同じ DNS 名に対するポートの有無、FQDN 末尾のドット 1 個、大文字小文字を正規化し、表記違いのクローンが検出段階を通ったのに別の判定で拒否されることを防ぐ。
export function isAoneHostFamily(host: string | undefined): boolean {
  if (!host) return false;
  const h = normalizeHostSpelling(host);
  return (
    h === 'gitlab.alibaba-inc.com' ||
    h === 'code.alibaba-inc.com' ||
    h.endsWith('.alibaba-inc.com')
  );
}

/**
 * Parse one remote URL into its host / owner / repo, or null when it is
 * neither of the two shapes `git remote -v` prints for a GitHub-style host —
 * `git@<host>:<owner>/<repo>(.git)` and `https://<host>/<owner>/<repo>(.git)`
 * — nor the `ssh://` spelling of the first. Two-or-more path segments collapse
 * to the LAST two (nested-group repos, e.g. Aone `group/subgroup/project`);
 * a local path, a scheme-less name without a `host:path` shape, or a bundle
 * file is not a candidate and never matches. Host comparison at the call site
 * runs through `hostsEquivalent` (Aone web/git alias), not raw equality.
 */
// リモート URL をホスト、所有者、リポジトリ名に分ける。
// GitHub 形式の git remote -v に出る SSH の scp 風表記、HTTPS 表記、または前者の ssh:// 形式に該当しない場合は null。
// 入れ子のグループなどパスに 2 要素以上ある場合は、末尾の 2 要素を所有者とリポジトリ名に使う。
// ローカルパス、host:path 形式でもない裸の名前、バンドルファイルは対象外。
// 呼び出し側のホスト比較には、Aone の Web/Git 別名も扱う hostsEquivalent を使う。
export function parseRemoteUrl(raw: string): RemoteIdentity | null {
  const url = raw.trim();
  if (url === '') return null;

  let host: string;
  let pathPart: string;

  const schemeIdx = url.indexOf('://');
  if (schemeIdx !== -1) {
    // https://<host>/<owner>/<repo>(.git), ssh://git@<host>/<owner>/<repo>.git
    // 上記のようなスキーム付き URL は標準の URL クラス（WHATWG URL）で解析する。不正な URL なら例外になるので null を返す。
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return null;
    }
    if (parsed.hostname === '') return null;
    host = parsed.hostname;
    pathPart = parsed.pathname;
  } else {
    // The scp-like shape `[user@]<host>:<owner>/<repo>` — the colon must
    // come before the first slash, which is also what rejects local paths
    // (`/srv/git/x.git`, `C:\repo`) and bare names.
    // scp 風の [user@]<host>:<owner>/<repo> 形式。
    // コロンが最初のスラッシュより前に必要で、これにより /srv/git/x.git、Windows のローカルパス、ホスト指定のない名前も除外する。
    const colonIdx = url.indexOf(':');
    const slashIdx = url.indexOf('/');
    if (colonIdx === -1 || slashIdx === -1 || colonIdx > slashIdx) {
      return null;
    }
    host = url.slice(0, colonIdx);
    const atIdx = host.lastIndexOf('@');
    if (atIdx !== -1) host = host.slice(atIdx + 1);
    pathPart = url.slice(colonIdx + 1);
  }

  // 【補足】ここからは両形式共通。パスを `/` で分割し、空要素（先頭の `/` や連続スラッシュ由来）を除く。
  // 例: '/group/sub/project.git' → ['group', 'sub', 'project.git']。
  const segments = pathPart
    .split('/')
    .map((s) => s.trim())
    .filter((s) => s !== '');
  if (segments.length < 2) return null;
  if (host === '') return null;

  // Nested-group repos (e.g. Aone `group/subgroup/project`) collapse to the
  // last two segments for the owner/repo fields — otherwise every
  // nested-group clone fails to match and the worktree flow is unreachable.
  // GitHub remotes are always exactly two segments, so this is a no-op
  // there. The FULL path rides `groupPath`: the collapse is non-injective
  // (two different nested groups can share their last two segments), and
  // matchRemotes compares every segment when both sides carry a path.
  // Aone の group/subgroup/project など入れ子のグループでは末尾 2 要素を owner/repo の各値に使う。
  // これをしないと該当するクローンに一致せずワークツリーを使う経路に入れない。
  // GitHub は常に 2 要素なので結果は変わらない。
  // 末尾だけ同じ異なるグループを区別するため groupPath に完全なパスも保持し、両側にパスがあれば matchRemotes が全要素を比較する。
  return {
    host: host.toLowerCase(),
    owner: normalizeSegment(segments[segments.length - 2]),
    repo: normalizeSegment(segments[segments.length - 1]),
    groupPath: segments.map(normalizeSegment).join('/'),
  };
}

export interface RemoteMatchInput {
  owner: string;
  repo: string;
  /** Defaults to `github.com` — a PR URL's host, or github.com for bare numbers. */
  // PR の URL に含まれるホストを使う。
  // 番号だけの場合など、既定値は github.com。
  host?: string;
  /**
   * The target's FULL group path when its URL grammar carries one (Aone
   * nested groups). When BOTH sides have three or more segments the match
   * compares every segment — the owner/repo collapse alone is non-injective
   * and would match a different group's same-named repo.
   */
  // 対象 URL が完全なグループパスを表す場合の値（Aone の入れ子グループなど）。
  // 両側が 3 要素以上なら全要素で照合する。
  // owner/repo の末尾だけでは、別のグループの同名リポジトリに一致しうるためである。
  groupPath?: string;
}

export interface RemoteMatchOutcome {
  /** Remote names whose FETCH url is an exact-segment match, in `git remote -v` order. */
  // フェッチ用 URL が要素単位で完全一致したリモート名を、git remote -v の順に並べる。
  matched: string[];
}

/**
 * Match an owner/repo/host against the raw output of `git remote -v`.
 *
 * Only `(fetch)` lines count: `fetch-pr` fetches `pull/<n>/head` through the
 * remote's fetch URL, and a remote whose push URL alone pointed at the repo
 * could not serve it. A remote appears twice (fetch and push); matching the
 * fetch lines alone also dedupes.
 */
// git remote -v の生出力から owner、repo、host を照合する。
// fetch-pr はリモートのフェッチ URL を使って pull/<n>/head を取得するので、プッシュ用 URL だけが一致しても役に立たない。
// (fetch) 行に限定すれば、フェッチとプッシュが各 1 行出る場合の重複もなくなる。
// 【補足】第 2 引数は分割代入（destructuring）とデフォルト値 `host = 'github.com'` を引数リストで直接書いている。
// Java なら引数オブジェクトの getter を個別に呼ぶ部分。`git remote -v` の入力例:
//   origin\thttps://github.com/QwenLM/qwen-code.git (fetch)
//   origin\thttps://github.com/QwenLM/qwen-code.git (push)
// この場合 owner='QwenLM', repo='qwen-code' を渡すと { matched: ['origin'] } が返る。
export function matchRemotes(
  remoteVOutput: string,
  { owner, repo, host = 'github.com', groupPath }: RemoteMatchInput,
): RemoteMatchOutcome {
  const wantOwner = normalizeSegment(owner);
  const wantRepo = normalizeSegment(repo);
  // The full-path comparison's want side: only a three-or-more-segment
  // target path carries identity the collapse loses — a two-segment want
  // (GitHub URLs, bare numbers) keeps the last-two-segment rule.
  // 完全なパスを比較するときの照合対象側。
  // 末尾に縮めて失われる識別情報を持つのは 3 要素以上のパスだけで、2 要素の指定（GitHub の URL や番号だけの入力）では末尾 2 要素の規則を維持する。
  const wantPath = groupPath
    ? groupPath.split('/').filter(Boolean).map(normalizeSegment)
    : undefined;
  // A PR URL's host can carry an explicit port (parse-args' PR_URL_RE keeps
  // it, lib/gh.ts' HOSTNAME_RE accepts it), but a parsed remote host never
  // does — compare the hostname part only, or a port-bearing GHE review
  // could never match its own remote.
  // PR の URL は明示的なポートを含める。
  // parse-args の PR_URL_RE はポートを保持し、lib/gh.ts の HOSTNAME_RE も受理するが、解析済みのリモートホストにはポートがない。
  // ポート付きの GHE レビューが自身のリモートに一致するよう、ホスト名の部分だけを比較する。
  const wantHost = normalizeSegment(host.replace(/:\d+$/, ''));

  // 【補足】ここから `git remote -v` の各行を順に調べ、(fetch) 行のうちホストとリポジトリが一致したリモート名を集める。
  const matched: string[] = [];

  for (const line of remoteVOutput.split('\n')) {
    const trimmed = line.trim();
    // A partial clone's fetch entry carries git's filter annotation AFTER
    // the marker — `<name>\t<url> (fetch) [blob:none]` — so the gate
    // cannot anchor on `(fetch)` alone or that remote is silently lost.
    // 部分クローンのフェッチ行は (fetch) の後に Git のフィルター注記（例は [blob:none]）が続く。
    // (fetch) を行末に固定するとそのリモートを黙って見落とす。
    if (trimmed === '' || !/\(fetch\)(\s+\[[^\]]*\])?$/.test(trimmed)) {
      continue;
    }
    // `<name>\t<url> (fetch)` plus that optional trailing annotation — the
    // name never contains whitespace, so the first run of non-space
    // characters is the name and the URL sits between it and the marker.
    // <name> と <url> をタブで区切った後に (fetch) があり、場合により注記が続く。
    // 名前には空白が入らないので、最初の非空白文字列を名前、それとマーカーの間を URL とする。
    const nameMatch = trimmed.match(
      /^(\S+)\s+(.*)\s+\(fetch\)(\s+\[[^\]]*\])?$/,
    );
    if (!nameMatch) continue;
    const identity = parseRemoteUrl(nameMatch[2]);
    if (identity === null) continue;
    if (!hostsEquivalent(identity.host, wantHost)) continue;
    // Repository identity: when the target carries its FULL group path,
    // compare EVERY segment EXACTLY — in both directions. The last-two
    // collapse is non-injective, and neither direction is safe: a
    // three-or-more-segment target matched against a two-segment remote
    // (or the reverse) is a DIFFERENT project that happens to share its
    // tail — exactly the review-one-repo-post-to-another hazard this
    // module exists to prevent. Only a target WITHOUT a path (GitHub
    // URLs, bare numbers) keeps the last-two rule.
    // 対象が完全なグループパスを持つ場合は、どちら向きの比較でも全要素が完全一致するときだけ同じリポジトリとする。
    // 3 要素以上の対象と 2 要素のリモート、またはその逆では、末尾が同じでも別プロジェクトであり、別のリポジトリをレビューして投稿してしまう可能性がある。
    // 完全なパスのない指定（GitHub の URL や PR 番号）に限り末尾 2 要素の照合を維持する。
    const remotePath = identity.groupPath.split('/');
    const sameRepo =
      wantPath !== undefined
        ? wantPath.length === remotePath.length &&
          wantPath.every((seg, i) => seg === remotePath[i])
        : identity.owner === wantOwner && identity.repo === wantRepo;
    if (sameRepo) {
      matched.push(nameMatch[1]);
    }
  }

  return { matched };
}
