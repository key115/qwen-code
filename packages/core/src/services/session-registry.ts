/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * An index of the Qwen Code sessions that are running right now.
 *
 * Each top-level session writes `<global dir>/sessions/<pid>.json` at
 * startup and unlinks it on exit. The directory is flat and keyed by PID
 * so that "who else is running" is one `readdir` plus a handful of small
 * reads.
 *
 * A process that hosts several sessions at once — the `qwen --acp` child a
 * daemon spawns — writes one record per session instead, named
 * `<pid>-<8 hex>.json`. They are separate sessions with separate ids,
 * names and working directories, and one record cannot describe them all.
 * The suffix is minted at registration and never moves: a session id
 * swapped underneath (a `/clear`, a session load) is a patch, because a
 * record that renamed itself would strand every reader holding the old
 * name. Which record a caller means is its `slot` — see
 * {@link RegisterSessionFields.slot}.
 *
 * The index is scoped to one Qwen home: the global dir resolves
 * `QWEN_HOME` on every call, so a session started under a redirected
 * `QWEN_HOME` registers elsewhere and stays invisible to readers under
 * the default home (and vice versa). It also assumes a single machine on
 * platforms without a start token: there, no identity separates two
 * machines sharing one home, so the registry does not support that.
 *
 * ## Why this is not `runtime.json`
 *
 * {@link ../utils/runtimeStatus.ts} already writes a per-session sidecar,
 * but it answers a different question and cannot serve this one:
 *
 * - It lives at `<projectDir>/chats/<sessionId>.runtime.json`, so it is
 *   indexed by session id rather than by liveness. `isSessionRuntimeActive`
 *   in `worktreeSessionService.ts` shows what the reverse lookup costs
 *   there: candidate runtime-base guessing plus a recursive scan, to
 *   answer the question for a *single already-known* session id.
 * - It is deliberately never deleted — not on clean quit, not on crash —
 *   so presence carries no liveness signal at all.
 *
 * The two coexist: `runtime.json` stays the stable, kimi-compatible
 * "which session is PID X serving" sidecar for external observers, and
 * this registry is the discovery index for the CLI's own features.
 *
 * ## Staleness
 *
 * A record is live when it was written from the reader's own PID
 * namespace and boot, its PID is running *and* the recorded process
 * start token still matches (see `isSameProcess`) — a recycled PID must
 * not resurrect a dead session. Records that fail the liveness check are
 * swept during enumeration; records from another PID namespace — or from
 * another machine's boot, which the namespace inode alone does not
 * separate, because the initial namespace inode is a kernel constant
 * identical on every Linux machine — are neither listed nor swept,
 * because PID numbers do not resolve across those boundaries in either
 * direction. The same isolation extends to records whose writer's
 * namespace no longer exists (an ephemeral container destroyed without
 * cleanup): no future reader shares that namespace, so the record is
 * never reclaimed and stays until removed by hand. Anything else we
 * cannot positively prove dead is left alone.
 *
 * One consequence of the boot prefix being the only machine identity: it
 * does not survive a reboot, and the model has no reboot-surviving
 * machine component to pair it with, so this machine's own records from
 * a PREVIOUS boot — provably dead, since a boot ending kills every
 * process in it — are indistinguishable from another machine's live
 * records. Both conservative rules above therefore also strand them: a
 * hard reset (power loss, panic, kill -9 plus reboot) leaves a record
 * nothing ever reclaims, and a later session that draws the same PID
 * number is refused by registration on the boot mismatch and stays
 * undiscoverable until the file is removed by hand.
 *
 * 日本語
 * 現在実行中の Qwen Code セッションの索引（インデックス）。
 *
 * 各トップレベルセッションは起動時に `<グローバルディレクトリ>/sessions/<pid>.json` を書き、
 * 終了時に削除（unlink）する。ディレクトリはフラットで PID をキーにしているので、
 * 「他に誰が動いているか」は `readdir` 1 回と小さなファイルの読み込み数回で分かる。
 *
 * 複数セッションを同時にホストするプロセス（デーモンが起動する `qwen --acp` 子プロセス）は、
 * 代わりにセッションごとに `<pid>-<8桁16進>.json` という名前のレコードを 1 つずつ書く。
 * それらは ID・名前・作業ディレクトリが別々の独立したセッションであり、1 つのレコードでは
 * すべてを表せない。サフィックスは登録時に生成され、以後変わらない。実行中にセッション ID が
 * 差し替わっても（`/clear` やセッションのロード）レコードはパッチ（部分更新）で対応する。
 * レコードが自分の名前を変えてしまうと、古い名前を持っている読み手がすべて迷子になるため。
 * 呼び出し側がどのレコードを指しているかは `slot` で表す —
 * {@link RegisterSessionFields.slot} を参照。
 *
 * 索引は 1 つの Qwen ホームに閉じている。グローバルディレクトリは呼び出しのたびに
 * `QWEN_HOME` を解決するので、別の `QWEN_HOME` で起動したセッションは別の場所に登録され、
 * デフォルトのホームの読み手からは見えない（逆も同様）。また、開始トークン（start token）の
 * 無いプラットフォームでは単一マシンを前提とする。そこでは 1 つのホームを共有する 2 台の
 * マシンを区別する識別子が無いため、レジストリはその構成をサポートしない。
 *
 * ## なぜ `runtime.json` ではないのか
 *
 * {@link ../utils/runtimeStatus.ts} はすでにセッションごとのサイドカーを書いているが、
 * それは別の問いに答えるもので、この用途には使えない:
 *
 * - それは `<projectDir>/chats/<sessionId>.runtime.json` に置かれるので、生存状態ではなく
 *   セッション ID で索引されている。`worktreeSessionService.ts` の `isSessionRuntimeActive` が
 *   逆引きのコストを示している: *既に分かっている 1 つの* セッション ID について答えるだけで、
 *   ランタイムベースの候補推測と再帰的なスキャンが必要になる。
 * - それは意図的に決して削除されない（正常終了でもクラッシュでも）。よって存在しているかどうかは
 *   生存のシグナルにまったくならない。
 *
 * 両者は共存する: `runtime.json` は外部の観測者向けの安定した kimi 互換サイドカー
 * （「PID X はどのセッションを提供しているか」）であり続け、このレジストリは CLI 自身の機能の
 * ための発見（discovery）用索引である。
 *
 * ## 古いレコード（Staleness）
 *
 * レコードが「生きている」とみなされるのは、読み手自身と同じ PID 名前空間（PID namespace）かつ
 * 同じブート（boot）で書かれ、その PID が実行中で、*かつ* 記録されたプロセス開始トークンが
 * まだ一致する場合（`isSameProcess` 参照）。再利用された PID が死んだセッションを蘇らせては
 * ならないため。生存チェックに失敗したレコードは列挙時に掃除（sweep）される。別の PID 名前空間の
 * レコード、または別マシンのブートのレコード（名前空間の inode だけでは区別できない。初期名前空間の
 * inode はカーネル定数で、どの Linux マシンでも同一だから）は、一覧にも出さず掃除もしない。
 * PID 番号はその境界をどちらの方向にもまたいで解決できないため。同じ隔離は、書き手の名前空間が
 * もう存在しないレコード（後始末なしに破棄された一時コンテナ）にも及ぶ。その名前空間を共有する
 * 読み手は今後現れないので、レコードは回収されず、手で消すまで残る。確実に死んでいると証明
 * できないものは、それ以外もすべて手を付けない。
 *
 * ブートのプレフィックスが唯一のマシン識別子であることの帰結: それは再起動をまたいで残らず、
 * このモデルには再起動後も残るマシン固有の要素で補う手段が無い。そのため、このマシン自身の
 * *前回の*ブートのレコード（ブートが終われば中のプロセスはすべて死ぬので、確実に死んでいる）は、
 * 別マシンの生きたレコードと区別できない。上の 2 つの保守的なルールにより、それらも取り残される:
 * ハードリセット（電源断、カーネルパニック、kill -9 + 再起動）は誰も回収しないレコードを残し、
 * 後で同じ PID 番号を引いたセッションはブート不一致により登録を拒否され、ファイルが手で
 * 消されるまで発見不能のままになる。
 *
 * 【補足】このファイルの役割と主な利用箇所:
 * - 登録: packages/cli/src/ui/startInteractiveUI.tsx・packages/cli/src/acp-integration/acpAgent.ts
 *   などが registerSession() を呼ぶ
 * - 更新/解除: packages/core/src/config/config.ts（patchSessionRecord / unregisterSession）
 * - 一覧: packages/cli/src/commands/sessions/ps.ts（`qwen sessions ps`）と
 *   packages/core/src/ipc/peer-directory.ts（ピア間メッセージングの宛先探索）が listLiveSessions() を使う
 * - 自レコード読み出し: packages/core/src/ipc/peer-send.ts（readOwnSessionRecord）
 */

import { createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { Storage } from '../config/storage.js';
import { flattenPeerLabel } from '../ipc/peer-envelope.js';
import { atomicWriteJSON } from '../utils/atomicFileWrite.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import {
  isSameProcess,
  readLocalBootId,
  readPidNamespaceId,
  readProcStartToken,
} from '../utils/process-liveness.js';

const debugLogger = createDebugLogger('SESSION_REGISTRY');

export const SESSION_REGISTRY_SCHEMA_VERSION = 1;

/**
 * 0700 keeps the listing — session names and their work dirs — readable
 * only by its owner. The records are also written `noFollow`, so a
 * pre-planted symlink at `<pid>.json` cannot redirect a registration
 * write elsewhere; `session-writer-lease.ts` gets the same guard from
 * `O_NOFOLLOW`.
 *
 * 日本語
 * 0700 にすることで、一覧（セッション名とその作業ディレクトリ）を所有者だけが読めるようにする。
 * レコードは `noFollow` でも書き込まれるので、`<pid>.json` に事前に仕込まれたシンボリックリンクで
 * 登録の書き込み先を別の場所へ逸らすことはできない。`session-writer-lease.ts` も
 * `O_NOFOLLOW` で同じ防御をしている。
 * 【補足】ファイル自体は 0600（所有者のみ読み書き）。ipcToken（認証トークン）を含むため重要。
 */
const REGISTRY_DIR_MODE = 0o700;
const REGISTRY_FILE_MODE = 0o600;

/** Refuse to parse anything larger; a record is a few hundred bytes. （これより大きいものは解析を拒否する。レコードは数百バイト程度のはず。） */
const MAX_RECORD_BYTES = 64 * 1024;

/**
 * Only `<digits>.json`, or the `<digits>-<8 hex>.json` a process hosting
 * several sessions writes, is a candidate record.
 *
 * This is deliberately strict. A lenient `parseInt` prefix match would
 * read `2026-planning-notes.json` as PID 2026, fail its liveness check,
 * and delete a file this code never wrote. The optional suffix is matched
 * exactly, and is the same shape the peer socket uses when a PID
 * collision forces it to a sibling name.
 *
 * 日本語
 * `<数字>.json`、または複数セッションをホストするプロセスが書く `<数字>-<8桁16進>.json` だけを
 * レコード候補とする。
 *
 * これは意図的に厳格にしている。緩い `parseInt` の前方一致だと `2026-planning-notes.json` を
 * PID 2026 と読み、生存チェックに失敗させ、このコードが書いてもいないファイルを削除してしまう。
 * 省略可能なサフィックスは厳密に一致させており、PID が衝突したときにピア用ソケットが
 * 兄弟名に退避する際の形と同じである。
 */
const RECORD_FILENAME = /^\d+(-[0-9a-f]{8})?\.json$/;

/**
 * Temp files left by `atomicWriteJSON` next to their target. Matched
 * separately from `RECORD_FILENAME` so enumeration can reap the orphans
 * a crashed registration leaves behind (see `sweepOrphanedTempFile`).
 *
 * 日本語
 * `atomicWriteJSON` が書き込み先の隣に残す一時ファイル。`RECORD_FILENAME` とは別に照合することで、
 * クラッシュした登録が残した孤児ファイルを列挙時に回収できる（`sweepOrphanedTempFile` 参照）。
 */
const TEMP_FILENAME = /^\d+(-[0-9a-f]{8})?\.json\.[0-9a-f]{12}\.tmp$/;

/** The PID a record filename is keyed by, or null if it is not ours. （レコードのファイル名がキーにしている PID。自分たちのファイルでなければ null。） */
function pidOfRecordFilename(name: string): number | null {
  if (!RECORD_FILENAME.test(name)) return null;
  // 【補足】末尾の `!` は非 null アサーション（「undefined ではない」とコンパイラに伝えるだけで実行時の検査はない）。
  const digits = name.split(/[-.]/)[0]!;
  const pid = Number.parseInt(digits, 10);
  // Canonical decimal form only: `007` parses to 7, but this code never
  // writes a padded name, so one that passes here belongs to something
  // else — and a passing name reaches the sweep's unlink.
  //
  // 日本語
  // 正規の 10 進表記のみ受け付ける: `007` は 7 と解析されるが、このコードはゼロ埋めした名前を
  // 決して書かないので、ここを通るものは別の何かのファイルである。しかも、ここを通った名前は
  // 掃除（sweep）の unlink まで到達してしまう。
  return Number.isInteger(pid) && pid > 0 && String(pid) === digits
    ? pid
    : null;
}

/** Younger temps may belong to a writer mid-rename — leave them alone. （これより新しい一時ファイルはリネーム途中の書き手のものかもしれないので触らない。） */
const TEMP_MAX_AGE_MS = 5 * 60 * 1000;

/**
 * What kind of process registered: an interactive terminal, a
 * `qwen --acp` process running on its own, one the daemon spawned, or a
 * program that is not Qwen Code at all.
 *
 * A label for listings and for aggregators that want to tell a user's own
 * terminals apart from sessions something else is driving. Nothing that
 * decides trust reads it: a record is written by the process it
 * describes, so this is a claim like `name` and `cwd`. What a sender may
 * do is decided by what its connection presents (see `uds-inbox.ts`).
 *
 * 日本語
 * どんな種類のプロセスが登録したか: 対話型ターミナル（tui）、単独で動く `qwen --acp` プロセス、
 * デーモンが起動したもの、あるいは Qwen Code ではないプログラム。
 *
 * 一覧表示や、ユーザー自身のターミナルと他の何かが操作しているセッションを区別したい
 * 集約ツール向けのラベルである。信頼の判断にはどこからも使われない: レコードはそれが記述する
 * プロセス自身が書くので、これは `name` や `cwd` と同じく自己申告にすぎない。送信者に何が
 * 許されるかは、その接続が提示するもので決まる（`uds-inbox.ts` 参照）。
 * 【補足】'headless' は単独の `qwen --acp`、'serve' はデーモンが起動した `qwen --acp`
 * （packages/cli/src/acp-integration/acpAgent.ts で環境変数 QWEN_CODE_SERVE_ENV により判定）。
 * 'tui' は startInteractiveUI.tsx などの対話型 UI が書く。
 */
export type SessionKind = 'tui' | 'headless' | 'serve' | 'external';

/** The kinds this build writes. Readers accept more; see {@link KIND_RE}. （このビルドが書く種類。読み手はより多くを受け付ける。{@link KIND_RE} 参照。） */
export const SESSION_KINDS: readonly SessionKind[] = [
  'tui',
  'headless',
  'serve',
  'external',
];

/**
 * What a reader keeps in `kind`.
 *
 * Deliberately wider than {@link SESSION_KINDS}: a newer build may write a
 * kind this one has never heard of, and dropping it would make that
 * indistinguishable from a record too old to carry one — which is the one
 * case that reads as `tui`. Bounded and shape-checked like every other
 * field that crosses a process boundary.
 *
 * 日本語
 * 読み手が `kind` として保持する値の条件。
 *
 * 意図的に {@link SESSION_KINDS} より広くしている: 新しいビルドはこのビルドが知らない kind を
 * 書くかもしれず、それを捨ててしまうと「kind を持たない古いレコード」と区別できなくなる。
 * 後者は `tui` として読まれる唯一のケースである。プロセス境界をまたぐ他のフィールドと同様に、
 * 長さを制限し形式を検査する。
 */
const KIND_RE = /^[a-z][a-z0-9-]{0,15}$/;

/**
 * Longest explicit display name kept.
 *
 * Derived names are short by construction, but an explicit one comes from
 * a caller and lands in `qwen sessions ps` and in peer listings, so it
 * gets what a peer-supplied label gets: flattened to one line, then
 * bounded. Shorter than the envelope's 200 because this one is printed in
 * a fixed-width table column.
 *
 * 日本語
 * 保持する明示的な表示名の最大長。
 *
 * 導出された名前は構造上短いが、明示的な名前は呼び出し側から来て `qwen sessions ps` や
 * ピア一覧に表示されるので、ピアから渡されたラベルと同じ扱いを受ける: 1 行に平坦化し、
 * 長さを制限する。固定幅の表の列に表示されるため、エンベロープ（envelope）の 200 より短い。
 */
export const MAX_SESSION_NAME_CHARS = 40;

/** One live session, as recorded on disk. （ディスクに記録された、生きているセッション 1 件。） */
export interface SessionRegistryRecord {
  schemaVersion: number;
  pid: number;
  // 【補足】procStart は通常 `<boot_id>:<starttime>` 形式（`:` の無い形もありうる。bootIdOf() 参照）。
  // boot_id 部分でマシン/ブートも区別する。
  /** Start-time token guarding against PID reuse; null where unavailable. （PID 再利用を防ぐための開始時刻トークン。取得できない環境では null。） */
  procStart: string | null;
  /**
   * PID-namespace identity of the writer (see `readPidNamespaceId`);
   * null where the platform does not expose one.
   *
   * 日本語
   * 書き手の PID 名前空間の識別子（`readPidNamespaceId` 参照）。
   * プラットフォームが公開していない場合は null。
   */
  pidNs: number | null;
  sessionId: string;
  cwd: string;
  /** Short human-facing label, unique-ish per session. （人間向けの短いラベル。セッションごとにほぼ一意。） */
  name: string;
  /** Epoch milliseconds. （エポックミリ秒。） */
  startedAt: number;
  qwenVersion: string | null;
  /**
   * What registered this session; see {@link SessionKind}.
   *
   * Typed as `string` rather than `SessionKind` because a reader keeps a
   * kind it does not recognize (a newer build's) rather than dropping it.
   * Absent means the writer predates the field, which is the interactive
   * UI: nothing else registered before it existed.
   *
   * 日本語
   * このセッションを登録したものの種類。{@link SessionKind} 参照。
   *
   * 型を `SessionKind` ではなく `string` にしているのは、読み手が認識できない kind
   * （新しいビルドのもの）を捨てずに保持するため。無い場合は、書き手がこのフィールドより
   * 古いことを意味し、それは対話型 UI である（このフィールドができる前に登録していたのはそれだけ）。
   */
  kind?: string;
  /**
   * Path to this session's peer-messaging socket, when it has one.
   *
   * Absent means the session is discoverable but not messageable — the
   * feature is off, or the inbox failed to bind. Readers must treat this
   * as a hint and dial the socket to confirm: a record can outlive the
   * process by the width of a crash, and a stale socket file still stats
   * fine.
   *
   * 日本語
   * このセッションのピアメッセージング用ソケットのパス（ある場合）。
   *
   * 無い場合、セッションは発見はできるがメッセージは送れない — 機能がオフか、受信箱（inbox）の
   * バインドに失敗した。読み手はこれをヒントとして扱い、実際にソケットへ接続して確認しなければ
   * ならない: クラッシュの間だけレコードがプロセスより長生きすることがあり、古いソケットファイルも
   * stat は普通に成功するため。
   */
  ipcPath?: string;
  /**
   * Token a connection to `ipcPath` must present on its first line before
   * any frame is read. Published here because the record is 0600: being
   * able to read the token is the same capability as being able to
   * discover the socket at all, so senders get both in one read. Absent
   * on records written before the field existed: such an inbox requires
   * no token and admits every connection, so a newer sender reaches it by
   * simply not leading with an auth line. The reverse direction is the
   * lossy one — a pre-token sender never authenticates, so a token-
   * requiring inbox drops what it sends.
   *
   * 日本語
   * `ipcPath` への接続が、どのフレームを読まれるよりも前に最初の行で提示しなければならない
   * トークン。レコードは 0600 なのでここで公開している: トークンを読めることは、そもそも
   * ソケットを発見できることと同じ権限であり、送信者は 1 回の読み込みで両方を得られる。
   * このフィールドができる前に書かれたレコードには無い: そのような受信箱はトークンを要求せず
   * すべての接続を受け入れるので、新しい送信者は認証行を先頭に送らないだけで到達できる。
   * 逆方向は情報が失われる: トークン導入前の送信者は認証しないので、トークンを要求する
   * 受信箱はその送信を破棄する。
   */
  ipcToken?: string;
}

// 【補足】registerSession() への入力。
export interface RegisterSessionFields {
  sessionId: string;
  cwd: string;
  qwenVersion?: string | null;
  /** What is registering. Defaults to `tui`, the only historical writer. （何が登録しているか。デフォルトは `tui`（歴史的に唯一の書き手）。） */
  kind?: SessionKind;
  /**
   * Display name to record instead of the derived one.
   *
   * For a caller whose directory says nothing useful about it — a voice
   * front-end or a relay wants to be called what its user calls it, not
   * after whatever directory it happens to have started in. Flattened and
   * bounded on the way in; one that flattens to nothing falls back to the
   * derived name rather than recording a session nobody can address.
   *
   * 日本語
   * 導出される名前の代わりに記録する表示名。
   *
   * ディレクトリ名が何の手がかりにもならない呼び出し側向け — 音声フロントエンドや中継（relay）は、
   * たまたま起動したディレクトリにちなんだ名前ではなく、ユーザーが呼ぶ名前で呼ばれたい。
   * 受け取り時に平坦化・長さ制限され、平坦化して空になった場合は、誰も宛先にできない
   * セッションを記録する代わりに導出名にフォールバックする。
   */
  name?: string;
  /**
   * Which record this registration owns.
   *
   * `shared` — the default, and what a process holding one session wants —
   * is the single `<pid>.json` keyed by this PID. `own` mints a record of
   * its own, `<pid>-<8 hex>.json`, for a process hosting several sessions
   * at once: they are separate sessions with separate ids and working
   * directories, and one record cannot describe them all.
   *
   * The suffix is minted rather than derived from the session id on
   * purpose. An id can be swapped under a running session (`/clear`, a
   * session load), and a record that renamed itself when that happened
   * would strand every reader holding the old name; the record is patched
   * in place instead, and its filename never moves.
   *
   * 日本語
   * この登録がどのレコードを所有するか。
   *
   * `shared`（デフォルトで、1 セッションだけを持つプロセスが望むもの）は、この PID をキーにした
   * 単一の `<pid>.json`。`own` は、複数セッションを同時にホストするプロセスのために専用の
   * レコード `<pid>-<8桁16進>.json` を新たに作る: それらは ID も作業ディレクトリも別々の
   * 独立したセッションで、1 つのレコードではすべてを表せない。
   *
   * サフィックスをセッション ID から導出せずにランダム生成しているのは意図的である。
   * 実行中のセッションの ID は差し替わることがあり（`/clear`、セッションのロード）、その際に
   * レコードが自分の名前を変えると古い名前を持つ読み手がすべて迷子になる。代わりにレコードは
   * その場でパッチされ、ファイル名は決して変わらない。
   */
  slot?: 'shared' | 'own';
}

/**
 * Which record a registration owns, as its owner refers to it later.
 *
 * `SHARED_RECORD_SLOT` is the process-wide `<pid>.json`; anything else is
 * the 8-hex suffix of a `<pid>-<8 hex>.json`. Patch, unregister and
 * own-record reads all take one, so a process with several records says
 * which of them it means.
 *
 * 日本語
 * 登録が所有するレコードを、所有者が後で参照するときの呼び名。
 *
 * `SHARED_RECORD_SLOT` はプロセス全体の `<pid>.json`。それ以外は `<pid>-<8桁16進>.json` の
 * 8 桁 16 進サフィックス。パッチ、登録解除、自レコードの読み出しはすべてこれを受け取るので、
 * 複数レコードを持つプロセスはどれを指すかを明示できる。
 * 【補足】`type X = string` は型エイリアス（別名）であり、新しい型を作るわけではない。
 */
export type SessionRecordSlot = string;

/** The slot of the one record a single-session process writes. （単一セッションのプロセスが書く唯一のレコードのスロット。） */
export const SHARED_RECORD_SLOT = 'shared';

/** What a registration reports back: whether it landed, and where. （登録の結果: 書き込めたかどうかと、その場所（スロット）。） */
export interface SessionRegistration {
  registered: boolean;
  slot: SessionRecordSlot;
}

/**
 * The name to record: an explicit one, flattened and bounded, or the one
 * derived from the working directory.
 *
 * 日本語
 * 記録する名前: 平坦化・長さ制限した明示的な名前か、作業ディレクトリから導出した名前。
 */
function resolveSessionName(fields: RegisterSessionFields): string {
  const explicit = flattenPeerLabel(fields.name ?? '');
  if (explicit.length === 0) {
    return deriveSessionName(fields.cwd, fields.sessionId);
  }
  // Counted in code points, like `deriveSessionName`'s own cap: slicing
  // UTF-16 units can cut an astral character into a lone surrogate.
  //
  // 日本語
  // `deriveSessionName` 自身の上限と同様にコードポイント単位で数える: UTF-16 単位で切ると
  // アストラル文字（BMP 外の文字。絵文字など）を孤立したサロゲートに分断しうる。
  // 【補足】上限を超えたら 39 文字 + 省略記号「…」の計 40 文字にする。
  const points = Array.from(explicit);
  return points.length > MAX_SESSION_NAME_CHARS
    ? `${points.slice(0, MAX_SESSION_NAME_CHARS - 1).join('')}…`
    : explicit;
}

/**
 * How to describe a record's `kind` to a person.
 *
 * An unrecognized kind is passed through rather than replaced: it was
 * written by a build that knows something this one does not, and showing
 * the writer's own word is more useful than showing "unknown". An absent
 * one reads as `tui` — the interactive UI was the only registrant before
 * the field existed.
 *
 * 日本語
 * レコードの `kind` を人にどう説明するか。
 *
 * 認識できない kind は置き換えずにそのまま通す: それはこのビルドが知らないことを知っている
 * ビルドが書いたものであり、"unknown" と表示するより書き手自身の言葉を見せる方が有用。
 * 無い場合は `tui` と読む — このフィールドができる前に登録していたのは対話型 UI だけだった。
 * 【補足】呼び出し元: packages/cli/src/commands/sessions/ps.ts、packages/core/src/ipc/peer-directory.ts。
 */
export function describeSessionKind(kind: string | undefined): string {
  return kind === undefined || kind.length === 0 ? 'tui' : kind;
}

// 【補足】レジストリディレクトリ `<グローバル Qwen ディレクトリ>/sessions`（通常 ~/.qwen/sessions）。
// 呼び出しのたびに QWEN_HOME を解決し直す点に注意（registeredRecordPaths のコメント参照）。
export function getSessionRegistryDir(): string {
  return path.join(Storage.getGlobalQwenDir(), 'sessions');
}

/**
 * This process's record path. Records are keyed by PID, which collides
 * across PID namespaces and machines; the identity fields inside a
 * record (`pidNs`, the token's boot prefix) decide which side owns a
 * colliding path.
 *
 * 日本語
 * このプロセスのレコードのパス。レコードは PID をキーにしているが、PID は PID 名前空間や
 * マシンをまたぐと衝突する。衝突したパスをどちら側が所有するかは、レコード内の識別フィールド
 * （`pidNs`、トークンのブートプレフィックス）で決まる。
 */
export function getSessionRecordPath(): string {
  return path.join(getSessionRegistryDir(), `${process.pid}.json`);
}

/**
 * The record paths captured when registrations succeed, by slot.
 *
 * `getGlobalQwenDir()` resolves a relative `QWEN_HOME` against the CURRENT
 * `process.cwd()` on every call, and `/cd` changes the cwd mid-session —
 * so patch and unregister must keep operating on the directory
 * registration wrote to rather than wherever the cwd moved afterwards.
 *
 * A map rather than one path because a process can hold several records
 * at once (see `RegisterSessionFields.slot`), and each of its sessions
 * patches and removes its own.
 *
 * 日本語
 * 登録が成功したときに記録したレコードパス（スロットごと）。
 *
 * `getGlobalQwenDir()` は相対パスの `QWEN_HOME` を呼び出しのたびに *現在の* `process.cwd()` を
 * 基準に解決し、`/cd` はセッション途中で cwd を変える。そのため、パッチと登録解除は cwd が
 * 後でどこへ移ったかではなく、登録時に書き込んだディレクトリに対して操作し続けなければならない。
 *
 * 1 つのパスではなく Map なのは、1 プロセスが同時に複数のレコードを持ちうるから
 * （`RegisterSessionFields.slot` 参照）。各セッションは自分のレコードをパッチ・削除する。
 * 【補足】モジュールスコープの変数なので、プロセス内で共有されるシングルトン状態になる。
 */
const registeredRecordPaths = new Map<SessionRecordSlot, string>();

/**
 * Test-only: clear the registration-path captures so a suite starts each
 * test from the unregistered state regardless of what an earlier test
 * registered. Without a reset, tests that need the capture empty only
 * pass by accident of test order.
 *
 * 日本語
 * テスト専用: 登録パスの記録をクリアし、前のテストが何を登録したかに関係なく、各テストを
 * 未登録状態から始められるようにする。リセットしないと、記録が空であることを必要とする
 * テストはテストの実行順序の偶然でしか通らない。
 */
export function resetRegisteredRecordPathForTest(): void {
  registeredRecordPaths.clear();
}

/**
 * Where a slot's record lives, or null when this process has none.
 *
 * The shared slot falls back to the PID-keyed path: a process that never
 * registered still has one well-defined place its record would be, and
 * the callers that read it are no-ops on a missing file anyway. A minted
 * slot has no such fallback — its filename exists only because a
 * registration returned it — so an unknown one is "no record", never a
 * guessed path that could belong to another session.
 *
 * 日本語
 * あるスロットのレコードがどこにあるか。このプロセスに無ければ null。
 *
 * shared スロットは PID をキーにしたパスにフォールバックする: 一度も登録していないプロセスにも
 * レコードがあるとすればここ、という明確な場所が 1 つあり、それを読む呼び出し元はファイルが
 * 無ければどのみち何もしない。生成されたスロットにはそのようなフォールバックが無い — その
 * ファイル名は登録が返したから存在するにすぎない — ので、未知のスロットは「レコードなし」と
 * 扱い、別のセッションのものかもしれないパスを推測することは決してしない。
 */
function thisProcessRecordPath(
  slot: SessionRecordSlot = SHARED_RECORD_SLOT,
): string | null {
  const captured = registeredRecordPaths.get(slot);
  if (captured !== undefined) return captured;
  return slot === SHARED_RECORD_SLOT ? getSessionRecordPath() : null;
}

/**
 * A short, stable, human-readable label: the working directory's basename
 * plus two hex characters derived from the session id.
 *
 * The suffix exists because two sessions in the same directory is the
 * common case, not the exception — bare `qwen-code` would collide
 * immediately. Two hex characters keep it typeable while making a
 * same-directory collision unlikely rather than certain; callers that
 * need a guaranteed-unique handle should use the session id.
 *
 * Letters, digits and combining marks are matched Unicode-aware: an
 * ASCII-only class would strip a CJK basename down to a bare dash,
 * leaving every such project with an identical, information-free label.
 * The basename is NFC-normalized first and combining marks are kept, so
 * an NFD accent (macOS' default normalization) or an Indic vowel sign is
 * not dashed away mid-word, and the cap counts code points rather than
 * UTF-16 units, so an astral character at the boundary cannot be cut
 * into a lone surrogate.
 *
 * 日本語
 * 短く、安定した、人間が読めるラベル: 作業ディレクトリのベース名に、セッション ID から導出した
 * 16 進 2 文字を付けたもの。
 *
 * サフィックスがあるのは、同じディレクトリで 2 つのセッションが動くのが例外ではなく普通だから —
 * 素の `qwen-code` ではすぐ衝突する。16 進 2 文字なら手で打てる長さのまま、同一ディレクトリでの
 * 衝突を「確実」から「起こりにくい」に変えられる。確実に一意なハンドルが必要な呼び出し側は
 * セッション ID を使うべき。
 *
 * 文字・数字・結合文字は Unicode を考慮して照合する: ASCII だけの文字クラスだと CJK の
 * ベース名がダッシュ 1 つにまで削られ、そうしたプロジェクトがすべて同一で情報の無いラベルに
 * なってしまう。ベース名はまず NFC 正規化し、結合文字は残すので、NFD のアクセント
 * （macOS のデフォルト正規化）やインド系文字の母音記号が単語の途中でダッシュに置き換わる
 * ことはない。また上限は UTF-16 単位ではなくコードポイントで数えるので、境界にある
 * アストラル文字が孤立サロゲートに分断されることもない。
 * 【補足】例: cwd が `/home/me/qwen-code` なら `qwen-code-3f` のような名前になる（末尾 2 文字は
 * sessionId の SHA-256 先頭）。ベース名が空になれば `session-xx`。
 * 呼び出し元: resolveSessionName()、packages/core/src/config/config.ts（セッション途中の作業ディレクトリ変更時のパッチ）。
 */
export function deriveSessionName(cwd: string, sessionId: string): string {
  const base = Array.from(
    path
      .basename(cwd)
      .normalize('NFC')
      .replace(/[^\p{L}\p{M}\p{N}._-]+/gu, '-')
      .replace(/^-+|-+$/g, ''),
  )
    .slice(0, 32)
    .join('');
  const suffix = createHash('sha256')
    .update(sessionId)
    .digest('hex')
    .slice(0, 2);
  return `${base || 'session'}-${suffix}`;
}

/**
 * Write this process's record. Best-effort: a read-only or full home
 * directory must not stop a session from starting, so failures are logged
 * and reported, never thrown.
 *
 * Returns true when the record was written. Returns false — without
 * writing — when the path is already held by a record carrying another
 * namespace's or another machine's identity, or one this build cannot
 * parse because of a newer schema version, or one whose read failed
 * transiently (an intact file cannot be proved unowned this moment): a
 * colliding session on the other side may be live, and overwriting its
 * record would hide it from discovery and destroy it when we exit.
 * Also refuses on Linux when the start token or the PID namespace id
 * stays unreadable after a retry — a tokenless record is impersonable
 * by any same-namespace reader, including another machine sharing the
 * home, and a namespace-less record is neither listed, patched nor
 * swept by any healthy reader, so it would poison its PID slot until
 * removed by hand. In all of these cases this session simply stays
 * undiscoverable.
 *
 * Reports the slot alongside the verdict, because a process holding more
 * than one record has to be told which one it just wrote in order to
 * patch or remove it later.
 *
 * 日本語
 * このプロセスのレコードを書く。ベストエフォート: 読み取り専用や容量不足のホームディレクトリが
 * セッションの起動を妨げてはならないので、失敗はログに残して結果で報告し、例外は決して投げない。
 *
 * レコードを書けたら true を返す。次の場合は書かずに false を返す: パスがすでに別の名前空間や
 * 別マシンの識別情報を持つレコードに占有されている、新しいスキーマバージョンのためこのビルドでは
 * 解析できないレコードがある、または読み込みが一時的に失敗した（無傷のファイルが今この瞬間に
 * 持ち主なしと証明できない）。反対側で衝突しているセッションは生きているかもしれず、そのレコードを
 * 上書きすると発見から隠れてしまい、こちらの終了時にそれを破壊してしまう。
 * また Linux では、開始トークンまたは PID 名前空間 ID が再試行後も読めない場合も拒否する —
 * トークンの無いレコードは同じ名前空間の読み手（ホームを共有する別マシンを含む）なら誰でも
 * なりすませるし、名前空間の無いレコードは健全な読み手の誰からも一覧・パッチ・掃除の対象に
 * ならず、手で消すまでその PID スロットを汚染し続ける。これらすべての場合、このセッションは
 * 単に発見不能のままになる。
 *
 * 判定結果と一緒にスロットを返す。複数のレコードを持つプロセスは、後でパッチや削除をするために、
 * いま書いたのがどれかを知らされる必要があるため。
 *
 * 【補足】処理の流れ:
 * 1. スロット決定（own なら 8 桁 16 進を乱数生成、そうでなければ 'shared'）
 * 2. 開始トークン・PID 名前空間 ID を取得（Linux で取れなければ 1 回再試行し、だめなら拒否）
 * 3. 書き込み先に既存レコードがあれば読み、read-error / 新スキーマ / 他者の識別情報なら拒否
 * 4. ディレクトリ作成 + chmod 0700 → atomicWriteJSON で 0600・noFollow 書き込み
 * 5. 成功したパスを registeredRecordPaths に記録（後の patch / unregister が使う）
 * 呼び出し元: packages/cli/src/ui/startInteractiveUI.tsx、packages/cli/src/ui/opentui/start-opentui-ui.tsx、
 * packages/cli/src/acp-integration/acpAgent.ts。
 */
export async function registerSession(
  fields: RegisterSessionFields,
): Promise<SessionRegistration> {
  // Minted before any of the refusals below so every exit reports the same
  // slot, whether or not a record reached the disk. It is a name, not a
  // reservation: nothing is written or held by minting one.
  //
  // 日本語
  // 下にある拒否のどれよりも先に生成するので、レコードがディスクに届いたかどうかに関係なく、
  // どの出口でも同じスロットを報告する。これは名前であって予約ではない: 生成しても何も書かれず、
  // 何も確保されない。
  const slot =
    fields.slot === 'own' ? randomBytes(4).toString('hex') : SHARED_RECORD_SLOT;
  let procStart = readProcStartToken(process.pid);
  if (process.platform === 'linux' && procStart === null) {
    // Boot-id read failures are not cached, so a second attempt recovers
    // from the transient fd-pressure moment startup registration sits in.
    //
    // 日本語
    // ブート ID の読み込み失敗はキャッシュされないので、起動時の登録が置かれている一時的な
    // ファイルディスクリプタ（fd）逼迫の瞬間からは、2 回目の試行で回復できる。
    procStart = readProcStartToken(process.pid);
    if (procStart === null) {
      debugLogger.debug(
        'registerSession: start token unreadable; refusing to write an impersonable record',
      );
      return { registered: false, slot };
    }
  }
  let pidNs = readPidNamespaceId();
  if (process.platform === 'linux' && pidNs === null) {
    // Same transient fd-pressure window as the start token above,
    // retried the same way. A namespace-less record is unreclaimable
    // litter on Linux: every healthy reader's own namespace is a
    // number, so the namespace guard hides the record from listing AND
    // from the sweep's unlink, every later patch fails
    // matchesLocalIdentity, and exit leaves it in place — poisoning
    // the PID slot for the next session. Refuse rather than write it.
    //
    // 日本語
    // 上の開始トークンと同じ一時的な fd 逼迫の時間帯なので、同じやり方で再試行する。
    // 名前空間の無いレコードは Linux では回収不能なゴミになる: 健全な読み手自身の名前空間は
    // 必ず数値なので、名前空間ガードによってそのレコードは一覧からも掃除の unlink からも隠れ、
    // 以後のパッチはすべて matchesLocalIdentity で失敗し、終了時にもそのまま残る — 次の
    // セッションのためのその PID スロットを汚染してしまう。書くより拒否する。
    pidNs = readPidNamespaceId();
    if (pidNs === null) {
      debugLogger.debug(
        'registerSession: namespace id unreadable; refusing to write an unreclaimable record',
      );
      return { registered: false, slot };
    }
  }
  const record: SessionRegistryRecord = {
    schemaVersion: SESSION_REGISTRY_SCHEMA_VERSION,
    pid: process.pid,
    procStart,
    pidNs,
    sessionId: fields.sessionId,
    cwd: fields.cwd,
    name: resolveSessionName(fields),
    startedAt: Date.now(),
    qwenVersion: fields.qwenVersion ?? null,
    kind: fields.kind ?? 'tui',
  };

  try {
    const dir = getSessionRegistryDir();
    const filePath =
      slot === SHARED_RECORD_SLOT
        ? getSessionRecordPath()
        : path.join(dir, `${process.pid}-${slot}.json`);
    // A record already at our path may belong to a live session that
    // collided with us on the PID number across a namespace or machine
    // boundary (host + devcontainer, sibling containers, NFS-shared
    // homes). Overwriting it would hide that session from discovery and
    // destroy its record when we exit — refuse instead. The same holds
    // for a newer-schema record: readable, but not safely parsable. And
    // for a read that failed transiently (EMFILE, EIO, NFS ESTALE): the
    // file is intact and only momentarily out of reach, so the failure
    // must not be treated as "unowned".
    //
    // 日本語
    // すでにこのパスにあるレコードは、名前空間やマシンの境界をまたいで PID 番号がこちらと
    // 衝突した、生きているセッションのものかもしれない（ホスト + devcontainer、兄弟コンテナ、
    // NFS 共有ホーム）。上書きするとそのセッションを発見から隠し、こちらの終了時にそのレコードを
    // 破壊してしまうので、代わりに拒否する。新しいスキーマのレコードも同様: 読めはするが安全には
    // 解析できない。一時的に失敗した読み込み（EMFILE、EIO、NFS の ESTALE）も同様: ファイルは
    // 無傷で一時的に手が届かないだけなので、その失敗を「持ち主なし」と扱ってはならない。
    const existing = await readRecord(filePath);
    if (existing.status === 'read-error') {
      debugLogger.debug(
        'registerSession: record path read failed transiently; refusing to overwrite an intact record',
      );
      return { registered: false, slot };
    }
    if (existing.status === 'unsupported-version') {
      debugLogger.debug(
        'registerSession: record path held by a newer-schema record',
      );
      return { registered: false, slot };
    }
    if (existing.status === 'ok' && !matchesLocalIdentity(existing.record)) {
      debugLogger.debug(
        'registerSession: record path held by a foreign-identity record',
      );
      return { registered: false, slot };
    }
    await fs.mkdir(dir, { recursive: true, mode: REGISTRY_DIR_MODE });
    // mkdir's mode is masked by the umask, and does nothing at all when
    // the directory already exists — chmod is what actually guarantees
    // 0700 on an upgrade from a build that created it more loosely.
    // Filesystems without POSIX permissions (FAT/exFAT, some FUSE
    // mounts) reject chmod with ENOSYS/ENOTSUP — tolerate exactly those
    // the way atomicWriteFile's tryChmod does for the record itself:
    // 0700 is unachievable there anyway, and aborting would hide this
    // session from every `ps` for its whole lifetime. Other errors
    // still abort the registration.
    //
    // 日本語
    // mkdir の mode は umask でマスクされ、ディレクトリがすでに存在する場合は何もしない —
    // より緩い権限で作成していた旧ビルドからのアップグレード時に 0700 を実際に保証するのは chmod。
    // POSIX パーミッションの無いファイルシステム（FAT/exFAT、一部の FUSE マウント）は chmod を
    // ENOSYS/ENOTSUP で拒否する — atomicWriteFile の tryChmod がレコード自体に対して行うのと同様に、
    // まさにそれらだけを許容する: そこではどのみち 0700 は実現できず、中断するとこのセッションは
    // 生存期間中ずっとすべての `ps` から隠れてしまう。それ以外のエラーは引き続き登録を中断する。
    try {
      await fs.chmod(dir, REGISTRY_DIR_MODE);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code !== 'ENOSYS' && code !== 'ENOTSUP') throw error;
    }
    await atomicWriteJSON(filePath, record, {
      mode: REGISTRY_FILE_MODE,
      forceMode: true,
      noFollow: true,
    });
    registeredRecordPaths.set(slot, filePath);
    return { registered: true, slot };
  } catch (error) {
    debugLogger.debug(`registerSession failed: ${describe(error)}`);
    return { registered: false, slot };
  }
}

/**
 * Merge `patch` into this process's record.
 *
 * Used when a field changes mid-session — `/clear`, `/resume` and friends
 * swap the session id under a stable PID, and a record still advertising
 * the old id points readers at the wrong transcript.
 *
 * No-ops when the record is missing: a session that failed to register
 * should not be resurrected by a later patch, because the resurrected
 * record would be missing whatever else registration would have set.
 * `procStart` and `pidNs` are excluded from the patch for the same
 * reason the pid is: they are the identity the sweep trusts, and a
 * caller-supplied value could only corrupt it.
 *
 * Reports whether the patch was actually written: every skip below is
 * silent on the wire, and at least one caller (the peer inbox address
 * advertise) has no later event that would retry a skipped patch, so it
 * must be able to tell success from a no-op.
 *
 * 日本語
 * `patch` をこのプロセスのレコードにマージする。
 *
 * セッション途中でフィールドが変わるときに使う — `/clear`、`/resume` などは PID はそのままで
 * セッション ID を差し替えるので、古い ID を掲げたままのレコードは読み手を誤ったトランスクリプトへ
 * 導いてしまう。
 *
 * レコードが無ければ何もしない: 登録に失敗したセッションを後のパッチで蘇らせるべきではない。
 * 蘇ったレコードには、登録時に設定されるはずだった他の項目が欠けてしまうため。
 * `procStart` と `pidNs` は pid と同じ理由でパッチ対象から除外している: それらは掃除が信頼する
 * 識別情報であり、呼び出し側が与えた値は壊すことしかできない。
 *
 * パッチが実際に書き込まれたかどうかを返す: 以下のスキップはすべて外からは見えず、少なくとも
 * 1 つの呼び出し元（ピア受信箱のアドレス公開）にはスキップされたパッチを再試行するような後の
 * イベントが無いので、成功と何もしなかったことを区別できなければならない。
 * 【補足】引数の型 `Partial<Omit<SessionRegistryRecord, ...>>` は「指定キーを除いた全フィールドを
 * 省略可能にした型」。Omit/Partial は TypeScript 組み込みのユーティリティ型（型の変換関数）。
 * 呼び出し元: packages/core/src/config/config.ts（セッション ID 変更、ipcPath/ipcToken 公開、作業ディレクトリ変更）。
 */
export async function patchSessionRecord(
  patch: Partial<
    Omit<SessionRegistryRecord, 'pid' | 'schemaVersion' | 'procStart' | 'pidNs'>
  >,
  slot: SessionRecordSlot = SHARED_RECORD_SLOT,
): Promise<boolean> {
  try {
    // Inside the try: the fallback `getGlobalQwenDir()` resolution reads
    // the home directory and can throw, and this function promises never
    // to reject.
    //
    // 日本語
    // try の内側に置く: フォールバックの `getGlobalQwenDir()` 解決はホームディレクトリを読むので
    // 例外を投げうるが、この関数は決して reject しないと約束している。
    const filePath = thisProcessRecordPath(slot);
    // A slot this process never registered has no record to merge into,
    // and no path worth guessing — the same no-op a missing file gets.
    //
    // 日本語
    // このプロセスが一度も登録していないスロットにはマージ先のレコードも推測に値するパスも無い —
    // ファイルが無い場合と同じく何もしない。
    if (filePath === null) return false;
    const existing = await readRecord(filePath);
    // Missing, unreadable, newer-schema, or not actually a record for
    // this PID, namespace and boot: the path is keyed by PID alone, and
    // `readRecord` does not check the filename/contents agreement that
    // `listLiveSessions` insists on, so merging into a foreign record
    // would write back something the reader will neither show nor sweep
    // — permanent litter.
    //
    // 日本語
    // 存在しない、読めない、新しいスキーマ、または実はこの PID・名前空間・ブートのレコードでは
    // ない場合: パスは PID だけをキーにしており、`readRecord` は `listLiveSessions` が要求する
    // ファイル名と中身の一致を確認しないので、他者のレコードにマージすると、読み手が表示も掃除も
    // しないものを書き戻すことになる — 永久に残るゴミになる。
    if (existing.status !== 'ok' || !matchesLocalIdentity(existing.record)) {
      return false;
    }
    const record = existing.record;
    // The identity check alone also passes for a stale record left by a
    // DEAD previous incarnation of this PID (session A dies without
    // unlinking; the PID is recycled by session B whose registration
    // failed). A tokened record therefore also requires this process's
    // own token to be readable and to agree before merging — otherwise
    // the patch grafts B's fields onto A's record and lists the chimera
    // as live. When our own token is unreadable (the fd-pressure window
    // these patches run in), "cannot compare" means "not ours", the
    // same rule matchesLocalIdentity applies on write paths: skip this
    // patch and let a later /clear or /cd retry it.
    //
    // 日本語
    // 識別情報のチェックだけでは、この PID の *死んだ* 前の持ち主が残した古いレコードも通ってしまう
    // （セッション A が unlink せずに死に、その PID が登録に失敗したセッション B に再利用された場合）。
    // そのため、トークン付きのレコードについては、このプロセス自身のトークンが読めて、かつ一致する
    // ことをマージ前にさらに要求する — さもないとパッチが B のフィールドを A のレコードに接ぎ木し、
    // その合成物（キメラ）を生きているものとして一覧に出してしまう。自分のトークンが読めない場合
    // （これらのパッチが走る fd 逼迫の時間帯）は、matchesLocalIdentity が書き込み経路で適用するのと
    // 同じルールで「比較できない」は「自分のものではない」を意味する: このパッチはスキップし、
    // 後の /clear や /cd に再試行させる。
    const currentToken = readProcStartToken(process.pid);
    if (record.procStart !== null && record.procStart !== currentToken) {
      return false;
    }
    // 【補足】`{ ...record, ...patch }` はスプレッド構文によるマージ。後に書いた patch 側の値が優先される。
    await atomicWriteJSON(
      filePath,
      { ...record, ...patch },
      { mode: REGISTRY_FILE_MODE, forceMode: true, noFollow: true },
    );
    return true;
  } catch (error) {
    debugLogger.debug(`patchSessionRecord failed: ${describe(error)}`);
    return false;
  }
}

/**
 * Remove one of this process's records. Safe to call when none was
 * written, and for a slot that never registered.
 *
 * 日本語
 * このプロセスのレコードを 1 つ削除する。何も書かれていない場合や、一度も登録していない
 * スロットに対して呼んでも安全。
 * 【補足】呼び出し元: packages/core/src/config/config.ts（セッション終了時の後始末）。
 */
export async function unregisterSession(
  slot: SessionRecordSlot = SHARED_RECORD_SLOT,
): Promise<void> {
  try {
    const filePath = thisProcessRecordPath(slot);
    if (filePath === null) return;
    // The path is keyed by PID alone, and PIDs collide across namespace
    // and machine boundaries: the record sitting at our path may belong
    // to a live session on the other side of a shared home. Unlink only
    // what this side wrote; an unreadable one (a write torn by a crash)
    // cannot belong to anyone else and goes too. A newer-schema record
    // is readable but not safely parsable, so it might be — leave it,
    // and the same holds for a read that failed transiently: the file
    // is intact and may be a foreign live record.
    //
    // 日本語
    // パスは PID だけをキーにしており、PID は名前空間やマシンの境界をまたいで衝突する: 自分の
    // パスにあるレコードは、共有ホームの向こう側で生きているセッションのものかもしれない。
    // こちら側が書いたものだけを unlink する。読めないもの（クラッシュで書き込みが途切れたもの）は
    // 他の誰のものでもありえないので、それも消す。新しいスキーマのレコードは読めるが安全には
    // 解析できないので他者のものかもしれない — 残す。一時的に失敗した読み込みも同様: ファイルは
    // 無傷で、他者の生きたレコードかもしれない。
    const existing = await readRecord(filePath);
    if (existing.status === 'read-error') {
      // The one branch that keeps the capture. The file is intact and
      // may still be this session's own, and a minted path cannot be
      // derived a second time — forgetting it here would leave a record
      // this process can no longer name, patch or remove, advertising a
      // session that is gone until the PID itself dies. Every other exit
      // below has established that the path is not ours to hold.
      //
      // 日本語
      // 記録したパスを保持し続ける唯一の分岐。ファイルは無傷でまだこのセッション自身のもの
      // かもしれず、生成されたパスは二度と導出できない — ここで忘れると、このプロセスがもう
      // 名指しもパッチも削除もできないレコードが残り、PID 自体が死ぬまで既にいないセッションを
      // 公開し続けてしまう。下の他の出口はすべて、そのパスが自分の保持すべきものでないと
      // 確定している。
      return;
    }
    registeredRecordPaths.delete(slot);
    if (existing.status === 'unsupported-version') return;
    if (existing.status === 'ok' && !matchesLocalIdentity(existing.record)) {
      return;
    }
    await fs.unlink(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return;
    debugLogger.debug(`unregisterSession failed: ${describe(error)}`);
  }
}

/**
 * This process's own record, as the registry currently holds it.
 *
 * Null when this session never registered, when its record is not
 * readable, or when the record at this PID's path was written by another
 * incarnation of the PID (another namespace, another boot, or a dead
 * predecessor whose token no longer matches) — the same tests
 * `patchSessionRecord` applies before it will merge into a record, so a
 * caller never reads back a record that a patch would have refused to
 * touch. Never throws.
 *
 * 日本語
 * レジストリが現在保持している、このプロセス自身のレコード。
 *
 * このセッションが一度も登録していない、レコードが読めない、またはこの PID のパスにある
 * レコードが PID の別の持ち主（別の名前空間、別のブート、またはトークンがもう一致しない死んだ
 * 前任者）によって書かれた場合は null。これは `patchSessionRecord` がレコードにマージする前に
 * 行うのと同じ検査なので、呼び出し側が、パッチなら触るのを拒否したはずのレコードを読み返す
 * ことは無い。例外は決して投げない。
 * 【補足】呼び出し元: packages/core/src/ipc/peer-send.ts（自分の ipcPath/名前などの確認）。
 */
export async function readOwnSessionRecord(
  slot: SessionRecordSlot = SHARED_RECORD_SLOT,
): Promise<SessionRegistryRecord | null> {
  try {
    const filePath = thisProcessRecordPath(slot);
    if (filePath === null) return null;
    const existing = await readRecord(filePath);
    if (existing.status !== 'ok' || !matchesLocalIdentity(existing.record)) {
      return null;
    }
    const record = existing.record;
    const currentToken = readProcStartToken(process.pid);
    if (record.procStart !== null && record.procStart !== currentToken) {
      return null;
    }
    return record;
  } catch (error) {
    debugLogger.debug(`readOwnSessionRecord failed: ${describe(error)}`);
    return null;
  }
}

/**
 * Enumerate live sessions, newest first, sweeping records whose process
 * is provably gone.
 *
 * Returns an empty list rather than throwing when the registry directory
 * is missing or unreadable — "no peers" and "cannot look" are the same
 * outcome for every caller, and this sits on interactive paths.
 *
 * 日本語
 * 生きているセッションを新しい順に列挙し、プロセスが確実に消えているレコードを掃除する。
 *
 * レジストリディレクトリが無い、または読めない場合は例外ではなく空リストを返す —
 * 「ピアがいない」と「見られない」はどの呼び出し元にとっても同じ結果であり、これは対話的な
 * 経路上にあるため。
 * 【補足】各エントリの判定手順（Promise.all で並行に処理）:
 * 1. レコード名でなければ一時ファイルの掃除対象かだけ確認して終わり
 * 2. 読めない/新スキーマ → スキップ（削除しない）
 * 3. ファイル名の PID と中身の pid が不一致 → スキップ（削除しない）
 * 4. PID 名前空間が違う、またはブート ID が違う → スキップ（削除しない）
 * 5. isSameProcess() で生存確認できれば一覧に追加
 * 6. 死んでいれば再読み込みして同一レコードのままなら unlink（登録との競合対策）
 * 呼び出し元: packages/cli/src/commands/sessions/ps.ts、packages/core/src/ipc/peer-directory.ts。
 */
export async function listLiveSessions(): Promise<SessionRegistryRecord[]> {
  let dir: string;
  let entries: string[];
  try {
    // Inside the try as well: `getGlobalQwenDir()` resolves the home
    // directory and can throw. Callers are told this never throws, and
    // `ps` dropped its error path on the strength of that promise.
    //
    // 日本語
    // これも try の内側: `getGlobalQwenDir()` はホームディレクトリを解決するので例外を投げうる。
    // 呼び出し元にはこれが決して例外を投げないと伝えており、`ps` はその約束を前提にエラー経路を削った。
    dir = getSessionRegistryDir();
    entries = await fs.readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      debugLogger.debug(`listLiveSessions readdir failed: ${describe(error)}`);
    }
    return [];
  }

  const ownNamespace = readPidNamespaceId();
  const ownBootId = readLocalBootId();
  const live: SessionRegistryRecord[] = [];
  await Promise.all(
    entries.map(async (name) => {
      const filePath = path.join(dir, name);
      if (!RECORD_FILENAME.test(name)) {
        await sweepOrphanedTempFile(filePath, name);
        return;
      }

      const read = await readRecord(filePath);
      // Malformed and newer-schema records are skipped without sweeping
      // — the list path never deletes what it cannot fully understand.
      //
      // 日本語
      // 不正な形式や新しいスキーマのレコードは掃除せずにスキップする — 一覧の経路は、完全には
      // 理解できないものを決して削除しない。
      if (read.status !== 'ok') return;
      const record = read.record;

      // A record whose filename disagrees with its contents was not
      // written by this code (or was renamed by hand). Skip it, and
      // never sweep it — we cannot reason about which PID it describes.
      //
      // 日本語
      // ファイル名と中身が食い違うレコードは、このコードが書いたものではない（または手でリネーム
      // された）。スキップし、決して掃除しない — どの PID を記述しているか判断できないため。
      if (pidOfRecordFilename(name) !== record.pid) return;

      // A record from another PID namespace describes PIDs that do not
      // resolve in ours: kill(pid, 0) reports ESRCH for a process that
      // is alive over there, and a "matching" starttime can belong to
      // an unrelated process. Neither listing nor sweeping is safe —
      // leave it to a reader on the writer's own side.
      //
      // 日本語
      // 別の PID 名前空間のレコードは、こちらでは解決できない PID を記述している: 向こうで
      // 生きているプロセスに対しても kill(pid, 0) は ESRCH（該当プロセスなし）を返し、「一致する」
      // 開始時刻が無関係なプロセスのものである可能性もある。一覧も掃除も安全ではない —
      // 書き手側の読み手に任せる。
      if (record.pidNs !== ownNamespace) return;

      // The namespace inode does not separate machines either: the
      // initial-namespace inode is a kernel constant identical on every
      // Linux machine, and a shared home (NFS/AFS) lets two machines
      // write one directory. A token whose boot prefix names another
      // boot names another machine — its PIDs resolve to the wrong
      // processes here, so leave it to a reader on its own side, and
      // never sweep it. The guard must not depend on OUR boot id being
      // readable: during the same outage `isSameProcess` degrades to a
      // bare liveness check, so a disabled guard here would let the
      // sweep unlink another machine's live record.
      //
      // 日本語
      // 名前空間の inode でもマシンは区別できない: 初期名前空間の inode はカーネル定数でどの
      // Linux マシンでも同一であり、共有ホーム（NFS/AFS）では 2 台のマシンが 1 つのディレクトリに
      // 書ける。ブートプレフィックスが別のブートを指すトークンは別のマシンを指す — その PID は
      // ここでは誤ったプロセスに解決されるので、その側の読み手に任せ、決して掃除しない。
      // このガードは *自分の* ブート ID が読めることに依存してはならない: 同じ障害中は
      // `isSameProcess` が単なる生存チェックに格下げされるので、ここでガードが無効になると、
      // 掃除が別マシンの生きたレコードを unlink してしまう。
      // 【補足】そのため ownBootId が null でも、レコード側にブート ID があれば不一致としてスキップする。
      const recordBootId =
        record.procStart === null ? null : bootIdOf(record.procStart);
      if (recordBootId !== null && recordBootId !== ownBootId) {
        return;
      }

      if (isSameProcess(record.pid, record.procStart)) {
        live.push(record);
        return;
      }

      // A registration can win this path between the liveness verdict
      // and the unlink: the recycled PID passes matchesLocalIdentity
      // against the stale record and renames its fresh record onto the
      // path. Re-read immediately before deleting and unlink only what
      // is still the record the verdict was computed from. `startedAt`
      // joins the comparison because on platforms without a start token
      // nothing else separates two incarnations of one PID number.
      //
      // 日本語
      // 生存判定と unlink の間に、登録がこのパスを取ることがある: 再利用された PID は古いレコードに
      // 対して matchesLocalIdentity を通過し、新しいレコードをこのパスへリネームで置く。削除の直前に
      // 読み直し、判定の元になったレコードのままであるものだけを unlink する。開始トークンの無い
      // プラットフォームでは 1 つの PID 番号の 2 つの世代を区別するものが他に無いので、
      // `startedAt` も比較に加えている。
      const reread = await readRecord(filePath);
      if (
        reread.status !== 'ok' ||
        reread.record.pid !== record.pid ||
        reread.record.pidNs !== record.pidNs ||
        reread.record.procStart !== record.procStart ||
        reread.record.startedAt !== record.startedAt
      ) {
        return;
      }

      try {
        await fs.unlink(filePath);
      } catch {
        // Raced with another session's sweep, or not ours to delete.
        // 別セッションの掃除と競合したか、自分が削除すべきものではなかった。
      }
    }),
  );

  return live.sort((a, b) => b.startedAt - a.startedAt);
}

/**
 * True when a record found at this process's path was written from this
 * PID namespace and this boot. The path is keyed by PID alone, and PID
 * numbers collide across both boundaries; these are the fields a
 * colliding writer on another side differs on. A missing token degrades
 * to the namespace comparison alone, matching `isSameProcess`'s
 * conservatism.
 *
 * An unreadable local boot id is different: `isSameProcess`'s
 * conservatism is "keep when unprovable", which is right for a read
 * path, but the callers here decide to OVERWRITE, MERGE or UNLINK — on
 * those write paths "cannot compare" must mean "not ours". A writer
 * that cannot read its boot id writes a tokenless record, so accepting
 * only tokenless records in this state costs nothing.
 *
 * 日本語
 * このプロセスのパスで見つかったレコードが、この PID 名前空間・このブートで書かれたものなら true。
 * パスは PID だけをキーにしており、PID 番号はその両方の境界をまたいで衝突する。これらのフィールドが、
 * 向こう側で衝突している書き手と食い違う点である。トークンが無い場合は名前空間の比較だけに
 * 格下げされ、`isSameProcess` の保守性に合わせている。
 *
 * ローカルのブート ID が読めない場合は事情が異なる: `isSameProcess` の保守性は「証明できなければ
 * 残す」であり読み込み経路にはそれが正しいが、ここの呼び出し元は上書き・マージ・削除を決める —
 * そうした書き込み経路では「比較できない」は「自分のものではない」を意味しなければならない。
 * ブート ID を読めない書き手はトークン無しのレコードを書くので、この状態でトークン無しの
 * レコードだけを受け入れても何も失わない。
 * 【補足】判定: pid 一致 → pidNs 一致 → トークン無しなら true → 自ブート ID 不明なら
 * レコード側もブート ID 無しのときだけ true → それ以外はブート ID 一致（またはレコード側に無い）で true。
 * 呼び出し元: registerSession / patchSessionRecord / unregisterSession / readOwnSessionRecord。
 */
function matchesLocalIdentity(record: SessionRegistryRecord): boolean {
  if (record.pid !== process.pid) return false;
  if (record.pidNs !== readPidNamespaceId()) return false;
  if (record.procStart === null) return true;
  const ownBootId = readLocalBootId();
  const recordBootId = bootIdOf(record.procStart);
  if (ownBootId === null) return recordBootId === null;
  return recordBootId === null || recordBootId === ownBootId;
}

/** The boot-id prefix of a `<boot_id>:<starttime>` token, or null. （`<boot_id>:<starttime>` 形式トークンのブート ID 部分。無ければ null。） */
function bootIdOf(procStart: string): string | null {
  const sep = procStart.indexOf(':');
  return sep === -1 ? null : procStart.slice(0, sep);
}

/**
 * Reap a crashed registration's temp file. `atomicWriteJSON` writes
 * `<pid>.json.<12hex>.tmp` and renames; a writer that dies in between
 * (kill -9, OOM, power loss) leaves the temp behind, and nothing else
 * ever removes it. The age check spares a writer mid-rename.
 *
 * 日本語
 * クラッシュした登録の一時ファイルを回収する。`atomicWriteJSON` は `<pid>.json.<12桁16進>.tmp` を
 * 書いてからリネームする。その間に書き手が死ぬと（kill -9、OOM、電源断）一時ファイルが残り、
 * 他には何もそれを消さない。経過時間のチェックで、リネーム途中の書き手を巻き込まないようにする。
 */
async function sweepOrphanedTempFile(
  filePath: string,
  name: string,
): Promise<void> {
  if (!TEMP_FILENAME.test(name)) return;
  try {
    const stat = await fs.stat(filePath);
    if (!stat.isFile()) return;
    if (Date.now() - stat.mtimeMs < TEMP_MAX_AGE_MS) return;
    await fs.unlink(filePath);
  } catch {
    // Raced with the writer's rename or another sweeper.
    // 書き手のリネームか、別の掃除処理と競合した。
  }
}

/**
 * One record file as read from disk: parsed, or unusable.
 *
 * `unreadable` covers a missing, corrupt or torn file — content this
 * code never wrote in a usable form. `read-error` is different: the
 * stat/read itself failed with something other than ENOENT (EMFILE,
 * EIO, NFS ESTALE), so the file is intact and only momentarily out of
 * reach — it may belong to a live foreign session, and the write paths
 * must refuse it the way they refuse `unsupported-version` instead of
 * treating it as unowned. `unsupported-version` is a well-formed record
 * written by a NEWER build: readable, and it may belong to a live
 * session this build cannot parse, so the write paths must treat it the
 * way they treat a parsed foreign-identity record.
 *
 * 日本語
 * ディスクから読んだレコードファイル 1 つ: 解析済みか、使用不能か。
 *
 * `unreadable` は存在しない・壊れている・途中で切れたファイル — このコードが使える形で書いた
 * ことのない内容 — を表す。`read-error` は別物: stat/read 自体が ENOENT 以外（EMFILE、EIO、
 * NFS の ESTALE）で失敗したので、ファイルは無傷で一時的に手が届かないだけ — 生きている他者の
 * セッションのものかもしれず、書き込み経路はそれを持ち主なしと扱わず、`unsupported-version` と
 * 同様に拒否しなければならない。`unsupported-version` は *新しい* ビルドが書いた正しい形式の
 * レコード: 読めるし、このビルドが解析できない生きたセッションのものかもしれないので、書き込み
 * 経路は解析済みの他者識別レコードと同じように扱わなければならない。
 * 【補足】`status` で区別する判別可能ユニオン型。`status === 'ok'` を確認した後でだけ
 * `record` プロパティにアクセスできる（TypeScript が型を絞り込む）。
 */
type ReadRecordResult =
  | { status: 'ok'; record: SessionRegistryRecord }
  | { status: 'unreadable' }
  | { status: 'read-error' }
  | { status: 'unsupported-version' };

const UNREADABLE: ReadRecordResult = { status: 'unreadable' };
const READ_ERROR: ReadRecordResult = { status: 'read-error' };
const UNSUPPORTED_VERSION: ReadRecordResult = {
  status: 'unsupported-version',
};

/** Read and validate one record, discriminating newer-schema files. （レコードを 1 つ読んで検証する。新しいスキーマのファイルは区別して報告する。） */
async function readRecord(filePath: string): Promise<ReadRecordResult> {
  let raw: string;
  try {
    const stat = await fs.stat(filePath);
    if (!stat.isFile() || stat.size > MAX_RECORD_BYTES) return UNREADABLE;
    raw = await fs.readFile(filePath, 'utf8');
  } catch (error) {
    // ENOENT (missing, or deleted between the stat and the read) is an
    // unowned path; any other coded failure is an intact file we cannot
    // read this moment.
    //
    // 日本語
    // ENOENT（存在しない、または stat と read の間に削除された）は持ち主の無いパス。それ以外の
    // エラーコード付きの失敗は、今この瞬間に読めないだけの無傷のファイルである。
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return UNREADABLE;
    }
    return READ_ERROR;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return UNREADABLE;
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return UNREADABLE;
  }
  const value = parsed as Record<string, unknown>;

  // Forward compatibility runs one way: a newer schema may add fields, so
  // an unknown *higher* version is reported as such rather than guessed
  // at — and, unlike a torn file, must not be treated as unowned.
  //
  // 日本語
  // 前方互換性は一方向にだけ働く: 新しいスキーマはフィールドを追加しうるので、未知の *より高い*
  // バージョンは推測せずにそのまま報告する — そして途中で切れたファイルと違い、持ち主なしと
  // 扱ってはならない。
  const schemaVersion = value['schemaVersion'];
  if (typeof schemaVersion !== 'number') return UNREADABLE;
  if (schemaVersion > SESSION_REGISTRY_SCHEMA_VERSION) {
    return UNSUPPORTED_VERSION;
  }

  const pid = value['pid'];
  const sessionId = value['sessionId'];
  const cwd = value['cwd'];
  const name = value['name'];
  const startedAt = value['startedAt'];
  if (
    typeof pid !== 'number' ||
    !Number.isInteger(pid) ||
    pid <= 0 ||
    typeof sessionId !== 'string' ||
    typeof cwd !== 'string' ||
    typeof name !== 'string' ||
    typeof startedAt !== 'number' ||
    !Number.isFinite(startedAt)
  ) {
    return UNREADABLE;
  }

  const procStart = value['procStart'];
  const pidNs = value['pidNs'];
  const qwenVersion = value['qwenVersion'];
  const kind = value['kind'];
  const ipcPath = value['ipcPath'];
  const ipcToken = value['ipcToken'];

  return {
    status: 'ok',
    record: {
      schemaVersion,
      pid,
      procStart: typeof procStart === 'string' ? procStart : null,
      pidNs: typeof pidNs === 'number' && Number.isFinite(pidNs) ? pidNs : null,
      sessionId,
      cwd,
      name,
      startedAt,
      qwenVersion: typeof qwenVersion === 'string' ? qwenVersion : null,
      // Dropped rather than defaulted when it is missing or malformed:
      // absent has a meaning of its own (a writer older than the field),
      // and `describeSessionKind` is the one place that decides how that
      // reads. A value this build does not know is kept as written.
      //
      // 日本語
      // 欠落や不正な形式のときは既定値で埋めずに落とす: 「無い」こと自体に意味があり（この
      // フィールドより古い書き手）、それをどう読むかを決めるのは `describeSessionKind` だけである。
      // このビルドが知らない値は書かれたまま保持する。
      // 【補足】`...(条件 ? { kind } : {})` は条件付きでプロパティを追加する定番イディオム
      // （空オブジェクトを展開しても何も追加されない）。
      ...(typeof kind === 'string' && KIND_RE.test(kind) ? { kind } : {}),
      // Optional rather than nulled: absent and empty both mean "not
      // messageable", and a record written before this field existed must
      // read back identically to one written after it.
      //
      // 日本語
      // null にせず省略可能にする: 「無い」と「空」はどちらも「メッセージ送信不可」を意味し、
      // このフィールドができる前に書かれたレコードは、後に書かれたものと同じに読み戻されなければならない。
      ...(typeof ipcPath === 'string' && ipcPath.length > 0 ? { ipcPath } : {}),
      ...(typeof ipcToken === 'string' && ipcToken.length > 0
        ? { ipcToken }
        : {}),
    },
  };
}

function describe(error: unknown): string {
  return error instanceof Error
    ? `${error.name}: ${error.message}`
    : String(error);
}
