/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Was this run authorised to make a public write on the user's behalf?
//
// Extracted verbatim from `submit.ts` when `publish-assets` became the second
// sanctioned public write. Two write gates with two implementations is how they
// drift — one learns a lesson (the target-binding check below was added after a
// dry run showed `--comment` acting as a bearer token) and the other quietly
// keeps the hole. One function, two callers, one lesson-ledger.
//
// The design constraint both callers inherit: authorisation is read from the
// CLI's verbatim record of what the user typed (the session-scoped args file),
// re-parsed here — never from the parser's JSON *output*, which is a document
// the caller writes. A model that wants to post can write
// `{"comment":{"effective":true}}` to any file and point at it; it cannot
// retroactively edit the user's own keystrokes.
//
// 日本語
// この実行は、利用者に代わって公開の書き込み（PR へのコメント投稿など）を行うことを許可されていたか？
//
// `publish-assets` が 2 つ目の正式な公開書き込みになったときに、`submit.ts` からそのまま抽出した。
// 書き込みゲートが 2 つで実装も 2 つだと、それぞれがずれていく。一方が教訓を学び（下の対象結び付け検査は、
// ドライランで `--comment` が持参人トークン（bearer token）のように振る舞うと判明した後に追加された）、
// もう一方は黙って穴を残し続ける。関数は 1 つ、呼び出し元は 2 つ、教訓の記録も 1 つにする。
//
// 両方の呼び出し元が受け継ぐ設計上の制約: 許可は、利用者が入力した内容を CLI が逐語的に記録したもの
// （セッション単位の引数ファイル）から読み、ここで再解析する。パーサーの JSON「出力」からは決して読まない。
// それは呼び出し側が書く文書だからである。投稿したいモデルは `{"comment":{"effective":true}}` を任意の
// ファイルに書いてそれを指すことはできるが、利用者自身のキー入力を遡って書き換えることはできない。
//
// 【補足】このファイルの役割と主な呼び出し元:
//   - packages/cli/src/commands/review/submit.ts（reviewWriteAuthorization / recordedSeverityFloor）
//   - packages/cli/src/commands/review/publish-assets.ts（reviewWriteAuthorization）
//   - packages/cli/src/commands/review/compose-review.ts / fetch-pr.ts（recordedSeverityFloor）
// 引数ファイルは packages/cli/src/services/skill-args-file.ts が `.qwen/tmp/` 配下に書く。
// これはモデル（LLM）による勝手な公開投稿を防ぐためのセキュリティ境界であり、判定は常にフェイルクローズ寄り。

import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  skillArgsPath,
  currentSessionId,
  SKILL_ARGS_DIR,
} from '../../../services/skill-args-file.js';
import { parseReviewArgs } from '../parse-args.js';
import { isOwnerRepo } from './gh.js';
import { hostsEquivalent } from './remote-match.js';

/**
 * Where the CLI records a skill's invocation arguments, verbatim, before the
 * skill's prompt reaches the model. Derived from the session id at call time,
 * not a constant: the args file is named for the session that wrote it, and a
 * review subcommand (a subprocess of that session) reads the same name from the
 * same inherited `QWEN_CODE_SESSION_ID`.
 *
 * 日本語
 * スキルのプロンプトがモデルに届く前に、CLI がスキルの起動引数を逐語的に記録する場所。定数ではなく呼び出し時に
 * セッション ID から導く。引数ファイルは書き込んだセッションにちなんで命名され、レビューのサブコマンド（その
 * セッションのサブプロセス）は継承した同じ `QWEN_CODE_SESSION_ID` から同じ名前を読むからである。
 */
function defaultSkillArgsPath(): string {
  return skillArgsPath('review');
}

// 【補足】reviewWriteAuthorization への入力。submit.ts と publish-assets.ts が組み立てる。
export interface WriteAuthorizationRequest {
  /**
   * The skill may pass this only after the user asked, in a message they typed
   * this session, for this review to be published.
   * （スキルがこれを渡してよいのは、利用者がこのセッションで自ら入力したメッセージで、このレビューの公開を求めた後だけ。
   * 【補足】CLI フラグ `--user-authorized` に対応する「高速経路」）
   */
  userAuthorized: boolean;
  /**
   * The standing `review.comment` setting, resolved by the caller from
   * settings. When on, a PR review is treated as if `--comment` was passed —
   * the target binding below still applies, so the write remains authorised
   * only for the PR the recorded arguments name.
   *
   * 日本語
   * 常設の `review.comment` 設定。呼び出し側が設定から解決する。有効なら PR レビューは `--comment` が渡されたものと
   * して扱われる。それでも下の対象結び付けは適用されるので、書き込みが許可されるのは記録された引数が指す PR だけである。
   */
  defaultComment?: boolean;
  /**
   * Test seam only (there is no session id under vitest). Ignored whenever a
   * session id is present — honouring a caller-supplied path in a real run
   * would hand the gate back the model-writable file the design removed.
   *
   * 日本語
   * テスト用の差し込み口のみ（vitest ではセッション ID が無い）。セッション ID がある場合は常に無視する。
   * 本番の実行で呼び出し側が渡したパスを尊重すると、設計で取り除いた「モデルが書けるファイル」をゲートに
   * 戻してしまうからである。
   */
  skillArgs?: string;
  /** The pull request this write targets. （この書き込みの対象となるプルリクエスト番号） */
  pr: number;
  /**
   * The `owner/repo` the PR under review lives in, when the caller knows it.
   *
   * Optional because the two callers know different things. `submit` writes TO
   * the pull request, so it always knows (and must bind) the repo it is
   * posting to. `publish-assets` writes to the user-designated assets repo on
   * BEHALF of a PR — the destination is consented to by the designation
   * itself, and the reviewed repo is not among its inputs. Binding the
   * URL-shaped authorisation against the assets repo was the bug this field's
   * optionality fixes: a fork-hosted assets repo plus a URL target refused a
   * legitimately authorised run. When absent, the gate binds the PR number
   * (and host) alone.
   *
   * 日本語
   * レビュー対象の PR が属する `owner/repo`（呼び出し側が知っている場合）。
   *
   * 2 つの呼び出し元が知っている情報が違うので省略可能にしている。`submit` はプルリクエスト「へ」書き込むので、
   * 投稿先のリポジトリを常に知っており、結び付ける必要がある。`publish-assets` は PR の「ために」、利用者指定の
   * アセット用リポジトリへ書き込む。書き込み先は指定そのものによって同意されており、レビュー対象のリポジトリは
   * 入力に含まれない。URL 形式の許可をアセット用リポジトリに結び付けていたことが、このフィールドを省略可能にして
   * 直したバグだった（フォーク上のアセット用リポジトリと URL 形式の対象の組み合わせで、正当に許可された実行が
   * 拒否された）。省略時、ゲートは PR 番号（とホスト）だけを結び付ける。
   */
  repo?: string;
  /**
   * The host the caller ASSERTS for the write — the semantics are
   * caller-dependent, paired with `absentHostFollowsRecording` below.
   * Callers whose routing falls back to the recorded binding (submit)
   * pass the caller-typed flag only — never the ambient env: absence is
   * NOT a github.com claim there, and the pr-url host check is skipped.
   * Callers whose routing falls back to github.com/ambient
   * (publish-assets) pass the resolved effective host, including an
   * operator-exported GH_HOST: absence reads as github.com, and the
   * gate compares against that default rather than skipping the check —
   * a URL-shaped authorisation recorded for an Enterprise host must not
   * admit a write routed at github.com merely because the caller
   * omitted --host, and vice versa. (The asymmetric `req.host &&` guard
   * this replaces bound the host in one direction only; caught by this
   * skill's own review.)
   *
   * 日本語
   * 呼び出し側がこの書き込みについて「主張する」ホスト。意味は呼び出し側によって異なり、下の
   * `absentHostFollowsRecording` と対になる。ルーティングが記録された結び付けにフォールバックする呼び出し側
   * （submit）は、呼び出し側で入力されたフラグだけを渡し、環境変数は決して渡さない。そこでは不在は github.com の
   * 主張ではなく、pr-url のホスト検査はスキップされる。ルーティングが github.com／環境既定にフォールバックする
   * 呼び出し側（publish-assets）は、運用者が export した GH_HOST も含めて解決済みの実効ホストを渡す。そこでは
   * 不在は github.com と読まれ、ゲートは検査をスキップせずその既定値と比較する。Enterprise ホスト向けに記録された
   * URL 形式の許可が、呼び出し側が --host を省いただけで github.com 宛ての書き込みを許してはならず、その逆も同様である。
   * （これが置き換えた非対称な `req.host &&` ガードは一方向にしか結び付けておらず、このスキル自身のレビューで発見された。）
   */
  host?: string;
  /**
   * True only for callers whose routing FALLS BACK to the recorded
   * binding when no host is asserted (submit: the gh write binds
   * explicitHost ?? recordedHost ?? cwdOriginHost). There the recording
   * cannot contradict the routing it supplies — an absent `host` is NOT
   * a github.com claim, and the pr-url host check is skipped instead of
   * reading absence as one (which refused the ordinary flagless publish
   * of a GHE-recorded review after the whole review ran). publish-assets
   * leaves this false: its routing falls back to github.com/ambient, so
   * an absent host IS github.com there and the comparison stands.
   *
   * 日本語
   * ホストが主張されていないときに、ルーティングが記録された結び付けに「フォールバックする」呼び出し側だけ true
   * （submit: gh の書き込みは explicitHost ?? recordedHost ?? cwdOriginHost を結び付ける）。そこでは記録が自ら
   * 供給するルーティングと矛盾し得ない。`host` の不在は github.com の主張ではなく、不在をそう読む代わりに pr-url の
   * ホスト検査をスキップする（そう読んでいたときは、GHE で記録されたレビューの通常のフラグなし公開を、レビュー全体が
   * 走った後で拒否していた）。publish-assets は false のままにする。そのルーティングは github.com／環境既定に
   * フォールバックするので、不在のホストは github.com であり、比較は有効なままである。
   */
  absentHostFollowsRecording?: boolean;
}

/**
 * What the recorded-args lookup found for THIS write's target.
 * - `host`: the recorded host to bind the refusal on, when one exists.
 * - `unbound`: a recording naming the same PR exists but yields NO host
 *   evidence (bare-number spellings without a `--host` flag). The target's
 *   platform is then unprovable from the recording — for a public,
 *   irreversible write the gate fails CLOSED on this rather than trusting
 *   the runtime environment alone (a bare-number Aone review recorded in
 *   an Aone clone otherwise posts at github.com's same-named repo from a
 *   non-Aone cwd — the canonical Aone invocation shape carries no URL).
 *
 * 日本語
 * 記録された引数の検索が、「この」書き込みの対象について見つけたもの。
 * - `host`: 拒否判定を結び付ける記録済みのホスト（存在する場合）。
 * - `unbound`: 同じ PR を指す記録はあるが、ホストの証拠が「無い」（`--host` フラグの無い番号だけの指定）。
 *   その場合、対象のプラットフォームは記録から証明できない。公開かつ取り消し不能な書き込みでは、実行環境だけを
 *   信用するのではなくゲートはここで「フェイルクローズ」する（そうしないと、Aone のクローンで記録された番号だけの
 *   Aone レビューが、Aone でない cwd から github.com 上の同名リポジトリに投稿されてしまう。Aone の標準的な起動形は
 *   URL を含まない）。
 * 【補足】Aone はアリババ社内のコードレビュー基盤（GitLab 系）で、このコマンドは GitHub と Aone の両方に投稿できる。
 */
interface RecordedHostLookup {
  host?: string;
  unbound: boolean;
}

/** Bound on a recorded-args read: the files are one-line CLI invocations;
 *  anything bigger is not a recording this code wrote and must not be
 *  slurped (a planted symlink to an endless source would otherwise hang
 *  the publish).
 *  （記録済み引数の読み込みサイズ上限。ファイルは 1 行の CLI 起動内容なので、それより大きいものはこのコードが
 *  書いた記録ではなく、丸ごと読み込んではならない。そうしないと、終わりのない入力源への仕込まれたシンボリック
 *  リンクで公開処理が止まってしまう） */
const RECORDED_ARGS_MAX_BYTES = 64 * 1024;

/**
 * Lookup of the recorded target's host for the `--user-authorized` fast
 * path — it must publish without running the full gate, but the write
 * gate's platform binding must not lose the host the recorded target
 * names.
 *
 * The host is bound to THIS write: only a recording naming the same PR
 * number AND the same repo supplies a host — a stale recording of a
 * different target must not supply one (the refusal would fire on the
 * wrong target, or a stale host would suppress the environment arms). A
 * bare-number recording of the same PR supplies the recorded `--host`
 * flag when present — that spelling carries no URL host, and the flag is
 * the only recorded platform evidence.
 *
 * The scan is HARDENED — the store lives under `.qwen/tmp/`, which also
 * holds review worktrees checked out from the PR's own tree, so the
 * content there is attacker-influenceable:
 *  - only `s-*` session directories are scanned (never `review-pr-*`
 *    worktrees or anything else a reviewed PR can plant);
 *  - symlinks are skipped at both the directory and the file level
 *    (mirroring writeSkillArgs' O_NOFOLLOW policy on the write side of
 *    this same store) — a planted link must not be followed;
 *  - reads are size-bounded (RECORDED_ARGS_MAX_BYTES).
 *
 * Candidate set: the session-scoped args file (the publishing session's
 * own recording — it may post an OLDER same-PR recording than a sibling
 * session's, so it joins the ordering instead of preceding it), every
 * sibling session directory's recording, and the sessionless root-level
 * recording. ALL of them order by the recording FILE's mtime, newest
 * first. The args file is named for the session that recorded the
 * review, and a `--user-authorized` publish characteristically runs in a
 * DIFFERENT session ("post the review we saved") — without the sibling
 * scan the file is simply absent there and a recorded Aone target posts
 * at github.com's same-named repo. Any read/parse trouble still degrades
 * gracefully and never blocks a user-authorised publish.
 *
 * 日本語
 * `--user-authorized` の高速経路のために、記録された対象のホストを検索する。高速経路は完全なゲートを通さずに
 * 公開しなければならないが、書き込みゲートのプラットフォーム結び付けが、記録された対象が指すホストを失っては
 * ならない。
 *
 * ホストは「この」書き込みに結び付ける。同じ PR 番号「かつ」同じリポジトリを指す記録だけがホストを供給する。
 * 別の対象の古い記録がホストを供給してはならない（拒否が誤った対象で発動したり、古いホストが環境側の分岐を
 * 抑え込んだりする）。同じ PR の番号だけの記録は、記録された `--host` フラグがあればそれを供給する。その書き方は
 * URL のホストを持たず、フラグが唯一の記録されたプラットフォームの証拠だからである。
 *
 * 走査は「堅牢化」されている。保存先は `.qwen/tmp/` 配下で、そこには PR 自身のツリーからチェックアウトされた
 * レビュー用ワークツリーも置かれるため、内容は攻撃者の影響を受け得る:
 *  - `s-*` のセッションディレクトリだけを走査する（`review-pr-*` のワークツリーや、レビュー対象 PR が仕込める
 *    その他のものは決して見ない）。
 *  - ディレクトリとファイルの両方のレベルでシンボリックリンクをスキップする（同じ保存先の書き込み側で
 *    writeSkillArgs が採る O_NOFOLLOW 方針に合わせる）。仕込まれたリンクをたどってはならない。
 *  - 読み込みはサイズ制限付き（RECORDED_ARGS_MAX_BYTES）。
 *
 * 候補の集合: セッション単位の引数ファイル（公開するセッション自身の記録。兄弟セッションのものより「古い」同じ
 * PR の記録である可能性があるので、先頭に置くのではなく順序付けに加わる）、すべての兄弟セッションディレクトリの
 * 記録、そしてセッションなしのルートレベルの記録。それら「すべて」を記録「ファイル」の mtime で新しい順に並べる。
 * 引数ファイルはレビューを記録したセッションにちなんで命名され、`--user-authorized` の公開は典型的には「別の」
 * セッション（「保存したレビューを投稿して」）で実行される。兄弟の走査が無いと、そこにはファイルが単に存在せず、
 * 記録された Aone の対象が github.com 上の同名リポジトリに投稿されてしまう。読み込み／解析の問題があっても
 * 穏やかに劣化し、利用者が許可した公開を決して妨げない。
 */
function lookupRecordedHost(
  req: WriteAuthorizationRequest,
): RecordedHostLookup {
  const bindHost = (raw: string): string | undefined | null => {
    // undefined = matches this write but yields no host (bare number, no
    // recorded --host); null = not this write's recording.
    // undefined = この書き込みに一致するがホストは得られない（番号だけで、--host の記録も無い）。
    // null = この書き込みの記録ではない。
    // 【補足】戻り値型 `string | undefined | null` で 3 状態（ホストあり／ホストなし一致／不一致）を区別している。
    try {
      const parsed = parseReviewArgs(raw, { comment: req.defaultComment });
      const t = parsed.target;
      if (t.type === 'pr-url') {
        // Repo axis case-INSENSITIVE — the slow-path gate and the floor
        // recovery both lowercase both sides, and GitHub resolves
        // owner/repo case-insensitively server-side. A case-drifted
        // `--repo` used to make this binding vanish silently, dropping the
        // recording out of platform selection between two writable
        // platforms.
        // リポジトリの比較は大文字小文字を「区別しない」。遅い経路のゲートと下限の復元はどちらも両辺を小文字化し、
        // GitHub はサーバー側で owner/repo を大小無視で解決する。大小がずれた `--repo` があると、以前はこの
        // 結び付けが黙って消え、書き込み可能な 2 つのプラットフォーム間の選択から記録が抜け落ちていた。
        return t.number === req.pr &&
          `${t.owner}/${t.repo}`.toLowerCase() ===
            (req.repo ?? '').toLowerCase()
          ? t.host
          : null;
      }
      if (t.type === 'pr-number' && t.number === req.pr) {
        return parsed.host;
      }
      return null;
    } catch {
      return null;
    }
  };
  // The FULL candidate set: the session-scoped (or override) recording,
  // every sibling session recording, and the sessionless root recording.
  // A Set dedupes the publishing session's own directory, which the
  // sibling scan reaches again.
  // 「完全な」候補集合: セッション単位（または上書き指定）の記録、すべての兄弟セッションの記録、セッションなしの
  // ルートの記録。公開するセッション自身のディレクトリは兄弟の走査でも再び到達するので、Set で重複を除く。
  const candidatePaths = new Set<string>([
    currentSessionId() === '' && req.skillArgs
      ? req.skillArgs
      : defaultSkillArgsPath(),
  ]);
  try {
    for (const entry of readdirSync(SKILL_ARGS_DIR, { withFileTypes: true })) {
      // Session directories ONLY — `.qwen/tmp/` also holds review
      // worktrees materialized from the reviewed PR's own tree; their
      // content is attacker-controlled and must never supply a host.
      // セッションディレクトリ「だけ」。`.qwen/tmp/` にはレビュー対象 PR 自身のツリーから実体化したワークツリーも
      // あり、その内容は攻撃者が制御できるので、決してホストを供給させてはならない。
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      if (!/^s-/.test(entry.name)) continue;
      candidatePaths.add(
        join(SKILL_ARGS_DIR, entry.name, 'qwen-skill-args-review.txt'),
      );
    }
    candidatePaths.add(join(SKILL_ARGS_DIR, 'qwen-skill-args-review.txt'));
  } catch {
    // No recorded-args directory at all — the session-scoped candidate
    // above is the only one.
    // 記録済み引数のディレクトリがまったく無い。上のセッション単位の候補だけになる。
  }
  // Order every candidate by the recording FILE's mtime, newest first.
  // Session ids are arbitrary strings, so name order is a coin flip; the
  // record itself is last-writer-wins and the cross-session scan must
  // read it the same way, or an OLDER session's same-number recording
  // (Aone's small global MR ids collide with GitHub PR numbers easily)
  // supplies a stale host that masks the newest recording's hostlessness.
  // The DIRECTORY's mtime is NOT the key: writeSkillArgs rewrites the
  // recording in place (O_WRONLY|O_CREAT|O_TRUNC, no unlink/rename),
  // which advances the file's mtime and never the parent directory's —
  // and any other skill's args file created in the session dir bumps it.
  // Keying the sort on the directory let a plain re-run of an older
  // session's review (the re-run the unbound refusal's remedy prescribes)
  // lose its newest-wins position, routing an irreversible write on
  // stale evidence. Symlinks are skipped at the file level, mirroring
  // writeSkillArgs' O_NOFOLLOW policy on the write side of this store.
  //
  // 日本語
  // すべての候補を記録「ファイル」の mtime で新しい順に並べる。セッション ID は任意の文字列なので、名前順は
  // 当てにならない。記録自体は最後に書いたものが勝ち（last-writer-wins）であり、セッションをまたぐ走査も同じように
  // 読まなければならない。そうしないと「古い」セッションの同じ番号の記録（Aone の小さなグローバル MR ID は
  // GitHub の PR 番号と簡単に衝突する）が古いホストを供給し、最新の記録にホストが無いことを覆い隠す。
  // ディレクトリの mtime はキーにしない。writeSkillArgs は記録をその場で書き換える（O_WRONLY|O_CREAT|O_TRUNC で、
  // unlink/rename はしない）ので、ファイルの mtime は進むが親ディレクトリのものは進まない。またセッション
  // ディレクトリに他のスキルの引数ファイルが作られるとディレクトリの mtime が進む。ディレクトリでソートしていた
  // ときは、古いセッションのレビューを単に再実行（unbound 拒否の対処として指示される再実行）しても最新優先の位置を
  // 得られず、取り消し不能な書き込みが古い証拠に基づいてルーティングされていた。書き込み側の O_NOFOLLOW 方針に
  // 合わせ、ファイルレベルでもシンボリックリンクをスキップする。
  // 【補足】lstatSync はリンク自体の情報を返す（statSync と違いリンク先をたどらない）ので、isSymbolicLink() が判定できる。
  const candidates: Array<{ path: string; mtime: number }> = [];
  for (const path of candidatePaths) {
    try {
      const st = lstatSync(path);
      if (st.isSymbolicLink() || st.size > RECORDED_ARGS_MAX_BYTES) continue;
      candidates.push({ path, mtime: st.mtimeMs });
    } catch {
      continue;
    }
  }
  candidates.sort((a, b) => b.mtime - a.mtime);
  for (const { path } of candidates) {
    let raw: string;
    try {
      raw = readFileSync(path, 'utf8');
    } catch {
      continue;
    }
    const bound = bindHost(raw);
    if (bound === null) continue;
    // The FIRST (newest) same-PR recording decides: it yields its host, or
    // — when it carries none — the unbound verdict. Scanning PAST a
    // hostless newest recording to harvest an older session's host is the
    // stale-evidence hole the mtime ordering exists to close.
    // 「最初の」（最新の）同じ PR の記録が決める。それがホストを返すか、ホストが無ければ unbound の判定になる。
    // ホストの無い最新の記録を「飛ばして」古いセッションのホストを拾うことこそ、mtime 順序付けが塞ぐために
    // 存在する古い証拠の穴である。
    return { host: bound, unbound: bound === undefined };
  }
  return { host: undefined, unbound: false };
}

/**
 * The structural class of a write refusal. The advice at the submit call
 * site branches on THIS, never on the refusal text: `why` embeds the
 * operator's verbatim recorded arguments (JSON.stringify of the raw
 * record), and any marker string can itself appear inside that quoted
 * record — text that embeds operator input cannot classify itself.
 *
 * 日本語
 * 書き込み拒否の構造上の分類。submit の呼び出し箇所での助言はこれで分岐し、拒否文では決して分岐しない。
 * `why` は運用者の記録された引数を逐語的に埋め込んでおり（生の記録の JSON.stringify）、どんな目印の文字列も
 * その引用された記録の中に現れ得る。運用者の入力を埋め込んだテキストは自分自身を分類できない。
 * 【補足】'topology' = `--topology minimal` が唯一の障害、'comment-not-requested' = `--comment` も設定も無い、
 * 'unbound' = 記録が書き込み対象（PR/リポジトリ/ホスト）と結び付かない。
 */
export type ReviewWriteRefusalClass =
  | 'topology'
  | 'comment-not-requested'
  | 'unbound';

/**
 * Exactly three things authorise a public write, and all are facts rather than
 * impressions: `--comment` in the arguments the user typed (re-parsed from the
 * CLI's verbatim record), the standing `review.comment` setting, or
 * `--user-authorized`. Authorisation is for a *target*, not a mood: the
 * recorded arguments must name the same pull request (and, for a URL target,
 * the same repo and host) as the write being attempted.
 *
 * 日本語
 * 公開書き込みを許可するものはちょうど 3 つで、どれも印象ではなく事実である: 利用者が入力した引数中の
 * `--comment`（CLI の逐語的な記録から再解析）、常設の `review.comment` 設定、または `--user-authorized`。
 * 許可は気分ではなく「対象」に対するもの。記録された引数は、試みている書き込みと同じプルリクエスト
 * （URL 形式の対象なら同じリポジトリとホストも）を指していなければならない。
 *
 * 【補足】判定の流れ:
 *   1. userAuthorized なら即許可（高速経路）。ただし lookupRecordedHost で記録上のホストを添えて返す。
 *   2. 引数ファイルを読めなければ拒否（フェイルクローズ）。
 *   3. parseReviewArgs で再解析し、comment が有効でなければ（minimal トポロジーを除き）拒否。
 *   4. 記録の PR 番号・リポジトリ・ホストが書き込み対象と一致するか検査し、不一致なら 'unbound' で拒否。
 *   5. minimal トポロジーなら 'topology' で拒否。すべて通れば許可。
 */
export function reviewWriteAuthorization(req: WriteAuthorizationRequest): {
  ok: boolean;
  why: string;
  /**
   * The refusal class — present on every refusal, absent on success. See
   * `ReviewWriteRefusalClass` for why the caller branches on this instead
   * of matching `why`.
   * （拒否の分類。拒否時は必ずあり、成功時は無い。呼び出し側が `why` の照合でなくこれで分岐する理由は
   * `ReviewWriteRefusalClass` を参照）
   */
  cls?: ReviewWriteRefusalClass;
  /**
   * The host the recorded target names, when it names one: a pr-url target
   * carries it; a bare pr-number supplies a recorded `--host` flag or none.
   * The `--user-authorized` fast path reads it best-effort from the
   * recorded args (below) for the same reason the slow path does. Write
   * gates that must reason about the target's PLATFORM read it here
   * instead of re-deriving the platform from the runtime environment alone
   * — the effective host can be steered by an ambient GH_HOST export away
   * from where the recorded review actually lives (submit's Aone refusal
   * uses it to stay shut in both directions).
   *
   * 日本語
   * 記録された対象が指すホスト（指している場合）。pr-url の対象はそれを持ち、番号だけの pr-number は記録された
   * `--host` フラグを供給するか何も供給しない。`--user-authorized` の高速経路も、遅い経路と同じ理由で記録された
   * 引数からベストエフォートでこれを読む（下記）。対象の「プラットフォーム」を判断する必要がある書き込みゲートは、
   * 実行環境だけからプラットフォームを導き直すのではなくここから読む。実効ホストは環境の GH_HOST の export によって、
   * 記録されたレビューが実際にある場所から逸らされ得るからである（submit の Aone 拒否はこれを使い、両方向で
   * 閉じたままにする）。
   */
  recordedHost?: string;
  /**
   * A recording naming this PR exists but yields NO host evidence (see
   * lookupRecordedHost). The platform is unprovable from the recording;
   * the write gate fails closed on this arm rather than trusting the
   * runtime environment alone. Absent on the refusal paths.
   * （この PR を指す記録はあるがホストの証拠が「無い」（lookupRecordedHost 参照）。記録からはプラットフォームを
   * 証明できず、書き込みゲートは実行環境だけを信用せずにこの分岐でフェイルクローズする。拒否経路では存在しない）
   */
  recordedUnbound?: boolean;
  /**
   * True when the slow path authorised from a caller-supplied
   * `--skill-args` path (honoured only when no session id is present) —
   * a recording that belongs to ANOTHER cwd. The write gate must not let
   * the submission cwd's origin probe stand in for such a recording's
   * missing platform evidence: the probe names submit's clone, not the
   * review's, so a hostless override recording fails closed instead.
   * Absent on the fast path and on refusals.
   *
   * 日本語
   * 遅い経路が、呼び出し側から渡された `--skill-args` のパス（セッション ID が無い場合のみ尊重）から許可した場合に
   * true。それは「別の」cwd に属する記録である。書き込みゲートは、提出時 cwd の origin 調査をそのような記録の
   * 欠けたプラットフォーム証拠の代わりにしてはならない。その調査が指すのは submit のクローンでありレビューのものでは
   * ないので、ホストの無い上書き記録はフェイルクローズになる。高速経路と拒否時には存在しない。
   */
  viaSkillArgsOverride?: boolean;
} {
  if (req.userAuthorized) {
    const lookup = lookupRecordedHost(req);
    return {
      ok: true,
      why: 'the user asked for this review to be published',
      // The fast path publishes because the user asked — but it must still
      // surface the recorded target's host: the write gate's platform
      // binding keys on it, and skipping it here re-opens the exact leak
      // the binding exists to close (a recorded Aone codereview target,
      // user-authorised from a non-Aone cwd with no --host/GH_HOST, would
      // otherwise post at github.com's same-named repo). Best effort: any
      // read/parse trouble degrades gracefully (see lookupRecordedHost)
      // and never blocks a user-authorised publish.
      // 高速経路は利用者が求めたので公開するが、記録された対象のホストは必ず示さなければならない。書き込みゲートの
      // プラットフォーム結び付けはそれをキーにしており、ここで省くと、結び付けが塞ぐために存在するまさにその漏れが
      // 再び開く（記録された Aone の codereview 対象を、--host/GH_HOST 無しで Aone でない cwd から利用者が許可すると、
      // github.com 上の同名リポジトリに投稿されてしまう）。ベストエフォートで、読み込み／解析の問題は穏やかに劣化し
      // （lookupRecordedHost 参照）、利用者が許可した公開を決して妨げない。
      recordedHost: lookup.host,
      recordedUnbound: lookup.unbound,
    };
  }

  const sessionScoped = defaultSkillArgsPath();
  // The caller-supplied seam is honoured ONLY when no session id is
  // present (see WriteAuthorizationRequest.skillArgs). When it is used,
  // the recording belongs to another cwd, and the write gate must know:
  // the submission cwd's origin probe is not platform evidence for it.
  // 呼び出し側の差し込み口は、セッション ID が無い場合に「だけ」尊重する（WriteAuthorizationRequest.skillArgs 参照）。
  // それを使う場合、記録は別の cwd に属するので、書き込みゲートはそれを知る必要がある。提出時 cwd の origin 調査は
  // その記録のプラットフォーム証拠にならない。
  const skillArgsOverride =
    currentSessionId() === '' && req.skillArgs ? req.skillArgs : undefined;
  const path = skillArgsOverride ?? sessionScoped;
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch {
    // No args file means no arguments — which means no `--comment`. Fail
    // closed: a missing authorisation record is not an absent objection.
    // The wording must not send a setting-driven operator to type a flag
    // they never needed: with `review.comment` on, the real blocker is that
    // no recorded invocation names a pull request to bind the write to, and
    // a plain re-run of the review fixes that — typing `--comment` does not.
    // 引数ファイルが無いことは引数が無いことであり、`--comment` も無いことになる。フェイルクローズ: 許可の記録が
    // 無いことは、反対が無いことではない。文言は、設定で動いている運用者に不要なフラグを入力させるものであっては
    // ならない。`review.comment` が有効なら、本当の障害は書き込みを結び付ける PR を指す記録された起動が無いことで、
    // それはレビューを普通に再実行すれば直る。`--comment` を入力しても直らない。
    return {
      ok: false,
      cls: req.defaultComment === true ? 'unbound' : 'comment-not-requested',
      why:
        req.defaultComment === true
          ? `no review arguments were recorded at ${path}, so no recorded ` +
            'invocation names a pull request to bind this write to — re-run ' +
            'the review naming the pull request'
          : `no review arguments were recorded at ${path}, so this run ` +
            'cannot show that `--comment` was requested',
    };
  }

  const verdict = parseReviewArgs(raw, { comment: req.defaultComment });
  if (!verdict.comment.effective && verdict.topology !== 'minimal') {
    // When comment was requested — by the flag or the standing
    // `review.comment` setting — but the target is not a PR, effective is
    // false because the arguments name no pull request to bind the write to;
    // blaming a missing `--comment` flag the operator never typed (and
    // implying typing one would fix it) misdirects.
    // コメントが要求されている（フラグまたは常設の `review.comment` 設定で）のに対象が PR でない場合、
    // 書き込みを結び付ける PR を引数が指していないので effective は false になる。運用者が入力していない
    // `--comment` フラグの欠如を責める（そして入力すれば直ると示唆する）のは誤誘導である。
    const commentRequested =
      verdict.comment.requested || req.defaultComment === true;
    // A promoted bare number names a PR only by positional guess (review
    // R2-1 on #15998): the parser withholds comment.effective for it, and
    // the refusal names that cause instead of "names no pull request" —
    // the record does carry a number, just not one the user typed as the
    // target. Re-invoking with the number first authorises normally.
    // 昇格された番号だけの指定は、位置からの推測でしか PR を指していない（#15998 のレビュー R2-1）。パーサーはそれに
    // comment.effective を与えず、拒否文は「PR を指していない」ではなくその原因を述べる。記録には番号があるが、
    // 利用者が対象として入力したものではない。番号を先頭にして再起動すれば通常どおり許可される。
    const why = !commentRequested
      ? '`--comment` was not in the review arguments ' +
        `(${JSON.stringify(raw.trim())})`
      : verdict.promotedNumberTarget
        ? `the PR number in the review arguments (${JSON.stringify(raw.trim())}) was promoted from prose, not typed as the target, so it cannot authorise posting — re-invoke with the number first`
        : `the review arguments (${JSON.stringify(raw.trim())}) do not name a ` +
          'pull request, so they cannot authorise posting to one';
    return {
      ok: false,
      cls: commentRequested ? 'unbound' : 'comment-not-requested',
      why,
    };
  }
  // A minimal record falls through to the binding checks below: the refusal
  // must name the REAL blocker, and the topology is it only when it is the
  // SOLE one — "re-run the review without it" cannot lift a refusal that a
  // non-PR target, or another PR's number, repo, or host, still holds, and
  // leading with the topology sends the operator to re-run into the same
  // refusal with the binding blocker still unnamed.
  // minimal の記録は下の結び付け検査へ進む。拒否文は「本当の」障害を述べなければならず、トポロジーがそれに
  // 当たるのはそれが「唯一の」障害である場合だけ。「それを外してレビューを再実行せよ」は、PR でない対象や
  // 別の PR の番号・リポジトリ・ホストがまだ保持している拒否を解除できない。トポロジーを先に述べると、
  // 運用者は結び付けの障害が示されないまま再実行して同じ拒否に戻ってしまう。

  const t = verdict.target;
  const authorisedPr =
    t.type === 'pr-number' || t.type === 'pr-url' ? t.number : undefined;
  if (authorisedPr === undefined) {
    return {
      ok: false,
      cls: 'unbound',
      why:
        `the review arguments (${JSON.stringify(raw.trim())}) do not name a ` +
        'pull request, so they cannot authorise posting to one',
    };
  }
  if (authorisedPr !== req.pr) {
    return {
      ok: false,
      cls: 'unbound',
      why:
        `the review arguments authorise pull request #${authorisedPr}, but ` +
        `this submission targets #${req.pr}`,
    };
  }
  if (t.type === 'pr-url') {
    if (req.repo !== undefined) {
      const authorisedRepo = `${t.owner}/${t.repo}`;
      if (authorisedRepo.toLowerCase() !== req.repo.toLowerCase()) {
        return {
          ok: false,
          cls: 'unbound',
          why:
            `the review arguments authorise ${authorisedRepo}, but this ` +
            `submission targets ${req.repo}`,
        };
      }
    }
    // The host check stands on its own, NOT nested under the repo binding —
    // and it binds in BOTH directions: an absent req.host means the write
    // routes at github.com, which is a host like any other, not an exemption
    // — UNLESS the caller's routing follows the recorded binding when no
    // host is asserted (submit): there the recording supplies the routing
    // host itself, so absence is not a github.com claim and cannot
    // contradict the recording. Reading it as one refused the ordinary
    // flagless publish of a GHE-recorded review after the whole review ran.
    // Hosts compare through hostsEquivalent, not raw equality — Aone is one
    // platform under TWO names (the CR URL records the web host
    // `code.alibaba-inc.com`; the skill's own `--host` rule for Aone targets
    // carries the git host `gitlab.alibaba-inc.com`). Raw equality refused
    // every codereview-URL target that followed that rule — the whole review
    // ran, and the write died at the gate.
    //
    // 日本語
    // ホストの検査はリポジトリの結び付けの中に入れ子にせず独立しており、「両方向」に結び付ける。req.host の不在は
    // 書き込みが github.com に向かうことを意味し、それは他と同じ 1 つのホストであって免除ではない。ただし、
    // ホストが主張されていないときに呼び出し側のルーティングが記録された結び付けに従う場合（submit）は除く。
    // そこでは記録自体がルーティング先のホストを供給するので、不在は github.com の主張ではなく記録と矛盾し得ない。
    // そう読んでいたときは、GHE で記録されたレビューの通常のフラグなし公開を、レビュー全体が走った後に拒否していた。
    // ホストは生の等価比較ではなく hostsEquivalent で比べる。Aone は「2 つの名前」を持つ 1 つのプラットフォーム
    // （CR の URL は Web ホスト `code.alibaba-inc.com` を記録し、Aone 対象についてのスキル自身の `--host` 規則は
    // Git ホスト `gitlab.alibaba-inc.com` を使う）。生の等価比較は、その規則に従った codereview URL の対象を
    // すべて拒否していた。レビュー全体が走り、書き込みがゲートで死んでいた。
    const hostUnasserted =
      req.host === undefined && req.absentHostFollowsRecording === true;
    const writeHost = (req.host ?? 'github.com').toLowerCase();
    if (!hostUnasserted && !hostsEquivalent(t.host.toLowerCase(), writeHost)) {
      return {
        ok: false,
        cls: 'unbound',
        why:
          `the review arguments authorise ${t.host}, but this submission ` +
          `targets ${req.host ?? 'github.com'}`,
      };
    }
  }

  if (!verdict.comment.effective) {
    // Minimal, and bound to this write on every axis above. When a comment
    // source was recorded, the parser forced effective false, so the
    // topology is the sole blocker and its remedy lifts the refusal; when
    // none was, the topology is still the blocker to name — even a typed
    // --comment would not lift the refusal while minimal stands.
    // minimal で、かつ上のすべての軸でこの書き込みに結び付いている。コメントの要求元が記録されていれば、パーサーは
    // effective を強制的に false にしているので、トポロジーが唯一の障害でありその対処で拒否は解除される。
    // 記録されていなくても、示すべき障害はやはりトポロジーである。minimal である限り、--comment を入力しても
    // 拒否は解除されない。
    return {
      ok: false,
      cls: 'topology',
      why:
        `the review arguments (${JSON.stringify(raw.trim())}) ran with ` +
        '`--topology minimal`, which is terminal-only and cannot authorise ' +
        'posting — re-run the review without it',
    };
  }

  return {
    ok: true,
    why: verdict.comment.requested
      ? `\`--comment\` was in the review arguments for #${authorisedPr}`
      : `\`review.comment\` is enabled in settings, and the review arguments name #${authorisedPr}`,
    // Mirror of the fast-path binding: a bare-number recording supplies
    // the recorded `--host` flag (its only host evidence). The UNBOUND
    // fail-closed does NOT ride the slow path — the reason is not what it
    // was when first written (the write gate's cwd arm REFUSED then; it
    // SELECTS now). It survives because the slow path reads the CURRENT
    // SESSION's args file, so it is same-session by construction: the cwd
    // probe the write gate falls back to names the clone the review
    // itself ran in — sound evidence, not a guess — and it no longer
    // reads the ambient GH_HOST (aligned with read detection).
    // Cross-session publishes are the fast path's business, where the
    // unbound refusal covers the same bare-number shape. The ONE shape
    // that is NOT same-session by construction — a session-less caller
    // reading a caller-supplied `--skill-args` override — rides
    // `viaSkillArgsOverride` below, and the write gate fails closed on
    // its hostless form instead of probing the submission cwd.
    //
    // 日本語
    // 高速経路の結び付けの鏡像: 番号だけの記録は記録された `--host` フラグ（その唯一のホスト証拠）を供給する。
    // UNBOUND のフェイルクローズは遅い経路には乗らない。その理由は最初に書かれたときとは変わっている（当時は
    // 書き込みゲートの cwd 分岐が「拒否」していたが、今は「選択」する）。それでも残っているのは、遅い経路が
    // 「現在のセッション」の引数ファイルを読むので構造上同一セッションだからである。書き込みゲートがフォールバックする
    // cwd 調査は、レビュー自身が実行されたクローンを指す（推測ではない妥当な証拠）し、もう環境の GH_HOST も読まない
    // （読み取り側の検出と揃えた）。セッションをまたぐ公開は高速経路の担当で、そこでは unbound 拒否が同じ番号だけの
    // 形を扱う。構造上同一セッションで「ない」唯一の形（セッションの無い呼び出し側が、渡された `--skill-args` の
    // 上書きを読む場合）は下の `viaSkillArgsOverride` に乗り、書き込みゲートは提出時 cwd を調べる代わりにそのホストの
    // 無い形でフェイルクローズする。
    recordedHost: t.type === 'pr-url' ? t.host : verdict.host,
    viaSkillArgsOverride: skillArgsOverride !== undefined,
  };
}

/**
 * Best-effort recovery of the operator's recorded posting floor, shared by
 * the two boundaries that must resolve the floor from the CLI's verbatim
 * record rather than the model-written state: `submit` (the posting write)
 * and `compose-review`'s CLI handler (the archived composed JSON and the
 * terminal verdict). Both resolving through this ONE function — with the
 * SAME identity source — is what keeps the registered artifact and the
 * posted review describing the same floor.
 *
 * **The identity is the CALLER'S CLI-typed one first; the plan only fills
 * the axes the caller did not supply.** The plan's CONTENT is CLI-written,
 * but its PATH arrives through the model-written state JSON — the same
 * document whose floor copy this recovery exists to outrank — so a
 * plan-first precedence let a parseable-but-wrong plan choose which
 * identity the operator's verbatim record was tested against and silently
 * stand the recovery down. Caller-first closes that: at submit the caller
 * pr is additionally gate-bound to the recorded target on the `--comment`
 * path, and both boundaries are fed the same caller identity by the skill
 * (`--pr`/`--repo`/`--host` at compose mirroring submit's own flags), so
 * the two recoveries still resolve one floor for one review.
 *
 * The record is bound to that identity at the SAME bar the `--comment`
 * authorisation applies to the same record: the number always, and — for a
 * URL-shaped record — the repo (when an identity repo is known) and the
 * host, both case-insensitive with an absent host reading as github.com.
 * The record is last-writer-wins (`writeSkillArgs` truncates), so a later
 * `/review` of a different PR — or the same number in a DIFFERENT repo —
 * must recover nothing.
 *
 * Returns the floor with its source only when the record carries an
 * operator decision (`severityFloorSource` of `explicit`/`configured`) —
 * the source rides along so the boundaries' audit notes can name the true
 * origin instead of claiming a flag the operator never typed. A
 * default-resolved `auto` (including one produced by silently discarding an
 * invalid configured value) is not a decision and recovers nothing. Every
 * failure mode — no plan PR, no record, unreadable, no decision, another
 * PR's or repo's record — returns undefined and leaves the caller's state
 * value standing, the same fail-open direction enforcement itself takes.
 * The path rule is the gate's own: the caller-supplied seam is honoured
 * only when no session id is present.
 *
 * 日本語
 * 運用者が記録した投稿の下限（severity floor: どの重大度以上の指摘を投稿するか）をベストエフォートで復元する。
 * モデルが書いた状態ではなく CLI の逐語的な記録から下限を解決しなければならない 2 つの境界、すなわち `submit`
 * （投稿の書き込み）と `compose-review` の CLI ハンドラー（保存される合成済み JSON と端末での判定）が共有する。
 * 両方が「同じ」識別情報源を使ってこの「1 つの」関数で解決することが、登録される成果物と投稿されるレビューが
 * 同じ下限を述べる保証になっている。
 *
 * **識別情報はまず呼び出し側が CLI で入力したもの。計画（plan）は呼び出し側が与えなかった軸を埋めるだけ。**
 * 計画の「内容」は CLI が書いたものだが、その「パス」はモデルが書いた状態 JSON 経由で届く（この復元が上回るために
 * 存在する下限のコピーと同じ文書）。そのため計画優先にすると、解析可能だが誤った計画が、運用者の逐語的な記録を
 * どの識別情報と照合するかを選べてしまい、復元を黙って無効にしていた。呼び出し側優先でそれを塞ぐ。submit では
 * 呼び出し側の pr は `--comment` 経路でさらに記録された対象にゲートで結び付けられ、両方の境界にはスキルから同じ
 * 呼び出し側の識別情報が渡される（compose での `--pr`/`--repo`/`--host` は submit 自身のフラグと同じ）。したがって
 * 2 つの復元は 1 つのレビューについて 1 つの下限に解決される。
 *
 * 記録は、`--comment` の許可が同じ記録に適用するのと「同じ」基準でその識別情報に結び付ける: 番号は常に、
 * URL 形式の記録ならリポジトリ（識別情報のリポジトリが分かる場合）とホストも。どちらも大小無視で、ホストの不在は
 * github.com と読む。記録は最後に書いたものが勝つ（`writeSkillArgs` は切り詰めて書く）ので、後で別の PR に対して
 * 実行した `/review`（または「別の」リポジトリの同じ番号）は何も復元してはならない。
 *
 * 記録が運用者の決定（`severityFloorSource` が `explicit`/`configured`）を持つ場合にだけ、下限をその出どころと
 * ともに返す。出どころを添えるのは、境界の監査メモが運用者の入力していないフラグを主張せず、本当の由来を
 * 示せるようにするため。既定で解決された `auto`（無効な設定値を黙って捨てた結果を含む）は決定ではなく、何も
 * 復元しない。あらゆる失敗（計画に PR が無い、記録が無い、読めない、決定が無い、別の PR やリポジトリの記録）は
 * undefined を返し、呼び出し側の状態の値をそのまま残す。これは強制処理そのものと同じ「フェイルオープン」の方向である。
 * パスの規則はゲートと同じで、呼び出し側の差し込み口はセッション ID が無い場合にのみ尊重する。
 * 【補足】呼び出し元: submit.ts、compose-review.ts、fetch-pr.ts。
 */
export function recordedSeverityFloor(opts: {
  /** The plan of the review being composed or posted — CLI-written content
   * behind a model-written path, so it only FILLS identity axes the caller
   * did not supply, never overrides them.
   * （合成または投稿中のレビューの計画ファイル。モデルが書いたパスの先にある CLI が書いた内容なので、
   * 呼び出し側が与えなかった識別情報の軸を「埋める」だけで、上書きは決してしない） */
  planPath?: string;
  /** The caller's CLI-typed PR number — the identity's first source. （呼び出し側が CLI で入力した PR 番号。識別情報の第一の出どころ） */
  callerPr?: number;
  /** The caller's repo — the URL-record bar's first repo source, the plan's
   * `ownerRepo` filling in when absent.
   * （呼び出し側のリポジトリ。URL 形式の記録を照合するリポジトリの第一の出どころで、無ければ計画の `ownerRepo` で埋める） */
  callerRepo?: string;
  /** The caller's EFFECTIVE host. Never plan-filled: absent means
   * github.com by the gate's own rule, so there is no gap to fill — the
   * axis where absence is meaningful must not read absence as a gap.
   * （呼び出し側の「実効」ホスト。計画では決して埋めない。不在はゲート自身の規則により github.com を意味するので、
   * 埋めるべき欠けは無い。不在に意味がある軸で、不在を欠けとして読んではならない） */
  callerHost?: string;
  defaultSeverityFloor?: string;
  skillArgs?: string;
}):
  | {
      floor: 'critical' | 'suggestion' | 'auto';
      source: 'explicit' | 'configured';
    }
  | undefined {
  let planPr: number | undefined;
  let planRepo: string | undefined;
  try {
    if (opts.planPath) {
      const plan = JSON.parse(readFileSync(opts.planPath, 'utf8')) as {
        prNumber?: unknown;
        ownerRepo?: unknown;
      };
      const n = plan?.prNumber;
      if (typeof n === 'number' && Number.isInteger(n) && n > 0) planPr = n;
      else if (typeof n === 'string' && /^\d+$/.test(n)) planPr = Number(n);
      if (typeof plan?.ownerRepo === 'string' && isOwnerRepo(plan.ownerRepo)) {
        planRepo = plan.ownerRepo;
      }
    }
  } catch {
    /* the identity falls back to the caller's, exactly as with no plan */
    // 識別情報は、計画が無い場合とまったく同じく呼び出し側のものにフォールバックする。
  }
  const pr = opts.callerPr ?? planPr;
  if (pr === undefined) return undefined;
  const repo = opts.callerRepo ?? planRepo;
  // The host axis is NEVER plan-filled: an absent caller host IS github.com
  // by the gate's own rule ("an absent req.host means the write routes at
  // github.com — a host like any other, not an exemption"), so there is no
  // gap for the plan to fill — and a gap-read here handed the model-pathed
  // plan the one identity axis the mandatory caller flags did not pin.
  // ホストの軸は「決して」計画で埋めない。呼び出し側のホストの不在は、ゲート自身の規則により github.com である
  // （「req.host の不在は書き込みが github.com に向かうことを意味し、他と同じ 1 つのホストであって免除ではない」）。
  // したがって計画が埋める欠けは無い。ここで欠けとして読むと、必須の呼び出し側フラグが固定しなかった唯一の
  // 識別情報の軸を、モデル経由のパスの計画に渡してしまっていた。
  const host = (opts.callerHost ?? 'github.com').toLowerCase();
  const path =
    currentSessionId() === '' && opts.skillArgs
      ? opts.skillArgs
      : defaultSkillArgsPath();
  try {
    const verdict = parseReviewArgs(readFileSync(path, 'utf8'), {
      severityFloor: opts.defaultSeverityFloor,
    });
    const t = verdict.target;
    if (t.type === 'pr-number') {
      if (t.number !== pr) return undefined;
    } else if (t.type === 'pr-url') {
      if (t.number !== pr) return undefined;
      // A URL-shaped record NAMES a repo, so the repo bar is part of its
      // identity — and an unknown identity repo cannot check it. Skipping
      // the comparison there (the gate's shape, whose only repo-less
      // caller is publish-assets writing to a DESIGNATED assets repo) let
      // another repo's record bind on number and host alone: the record is
      // last-writer-wins, so a `/review other/repo#123` in the session
      // could hand its floor to this repo's #123. Unknown repo therefore
      // recovers nothing — the same direction every other doubt state
      // takes here, leaving the state's floor standing.
      // URL 形式の記録はリポジトリを「指す」ので、リポジトリの基準はその識別情報の一部であり、識別情報のリポジトリが
      // 不明だと検査できない。そこで比較を省く（ゲートの形。リポジトリを持たない唯一の呼び出し側は、「指定された」
      // アセット用リポジトリへ書き込む publish-assets）と、別のリポジトリの記録が番号とホストだけで結び付いてしまう。
      // 記録は最後に書いたものが勝つので、セッション内の `/review other/repo#123` がこのリポジトリの #123 に下限を
      // 渡し得た。したがってリポジトリが不明なら何も復元しない。ここでの他のすべての疑わしい状態と同じ方向で、
      // 状態の下限をそのまま残す。
      if (
        repo === undefined ||
        `${t.owner}/${t.repo}`.toLowerCase() !== repo.toLowerCase()
      ) {
        return undefined;
      }
      // hostsEquivalent, not raw equality — the same shape the `--comment`
      // gate above binds: an Aone CR-URL record carries the web host while
      // the submission carries the git host (one platform, two names). Raw
      // equality silently discarded the operator's floor exactly on the
      // Aone shape this repo supports.
      // 生の等価比較ではなく hostsEquivalent を使う。上の `--comment` ゲートが結び付けるのと同じ形で、Aone の
      // CR URL の記録は Web ホストを持ち、提出側は Git ホストを持つ（1 つのプラットフォームに 2 つの名前）。
      // 生の等価比較は、このリポジトリがサポートする Aone の形でこそ運用者の下限を黙って捨てていた。
      if (!hostsEquivalent(t.host.toLowerCase(), host)) return undefined;
    } else {
      return undefined;
    }
    // 【補足】ここに来た時点で記録は対象に結び付いている。既定値（'default'）は運用者の決定ではないので復元しない。
    if (verdict.severityFloorSource === 'default') return undefined;
    return {
      floor: verdict.severityFloor,
      source: verdict.severityFloorSource,
    };
  } catch {
    return undefined;
  }
}
