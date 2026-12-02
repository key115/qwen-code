/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The deterministic half of `capture-tui`: names, argument shapes, and the
// degradation ladder for terminal-rendering evidence.
//
// A verify agent asked to rule on "the panel clips at 80 columns" has, until
// now, read the layout code and imagined the terminal. Phase 1 gave findings a
// place to carry image evidence (`assetFiles` → `publish-assets`); this file
// and its command are Phase 2's producer: drive the TUI in a throwaway tmux,
// capture what it actually rendered, and hand back files a finding can carry.
//
// Everything here is deterministic so the naming, geometry and ladder rules
// are unit-testable without tmux or freeze; the one filesystem touch is
// verdict-path canonicalization, which falls back to lexical resolution when
// a path does not resolve. The command layer owns the processes.
// 日本語
// `capture-tui` の決定的（deterministic）な半分: 名前付け、引数の形、端末描画の証拠の段階的劣化（degradation ladder）を扱う。
//
// 「パネルが 80 桁で切れる」という主張の判定を求められた verify エージェントは、これまでレイアウトのコードを読んで
// 端末を想像するしかなかった。Phase 1 で所見（finding）が画像証拠を運べる場所（`assetFiles` → `publish-assets`）が
// できた。このファイルとそのコマンドは Phase 2 の生成側で、使い捨ての tmux で TUI を動かし、実際に描画されたものを
// 取得して、所見が運べるファイルとして返す。
//
// ここの処理はすべて決定的なので、名前付け・画面サイズ・段階の規則を tmux や freeze なしで単体テストできる。
// ファイルシステムに触れるのは判定パスの正規化だけで、パスが解決できなければ字句的な解決にフォールバックする。
// プロセスの管理はコマンド層が受け持つ。
//
// 【補足】このファイルの役割: `qwen review capture-tui`（packages/cli/src/commands/review/capture-tui.ts）が使う
// 純粋なヘルパー群。tmux の argv 組み立て（tmuxPlan）、freeze（ANSI テキストを PNG 画像にする外部ツール）の argv
// （freezePlan）、tmux バージョン判定、専用 tmux サーバー名の生成・照合、kill-server のエラー文言の解釈を提供する。
// packages/cli/src/commands/review/cleanup.ts は CAPTURE_SERVER_NAME_RE / isNothingToKill などで孤児サーバーを掃除する。
// テストは同ディレクトリの tui-capture.test.ts と ../capture-tui.test.ts。

import {
  accessSync,
  constants as fsConstants,
  realpathSync,
  statSync,
} from 'node:fs';
import { posix } from 'node:path';

/** The one server-name prefix, shared by the producer (captureServerName)
 * and the orphan sweep's matcher (cleanup.ts): as two independent literals,
 * a prefix rename silently turns the sweep into a permanent no-op. */
// サーバー名の唯一の接頭辞。生成側（captureServerName）と孤児掃除（orphan sweep）の照合（cleanup.ts）で共有する。
// 2 つの独立したリテラルにすると、接頭辞を変更したときに掃除が黙って恒久的に何もしなくなる。
export const CAPTURE_SERVER_PREFIX = 'qwen-review-capture-';

/** Whether a failed `kill-server` means there was NOTHING to kill — the
 * goal state, not a failure. tmux says it several ways depending on how far
 * the server got: `no server running on <socket>` (the socket is present
 * with no listener behind it) and — when the socket directory itself could
 * never be created (measured with a mode-0555 TMUX_TMPDIR) — `couldn't
 * create directory <dir> (Permission denied)`. Reading only the first
 * wording printed a false orphan WARNING naming a server that never
 * existed. The ENOENT-class wordings (`error connecting to <path> (No such
 * file or directory)`, and the bare one) are deliberately NOT here and have
 * no predicate of their own any more: they prove the socket PATH was gone
 * when the client looked and nothing else — a live server behind a removed
 * socket answers exactly them (probed live: rm the socket under a running
 * server, kill-server exits 1 with the wording, kill -0 shows it alive) —
 * and every attempt to name the sub-shape where absence WOULD mean death
 * conflated it with something else, so no caller credits the class at all.
 * The tests below pin them out of this predicate. */
// 失敗した `kill-server` が「殺す対象が何もなかった」ことを意味するか（それは目標状態であって失敗ではない）。
// tmux はサーバーがどこまで進んだかによって複数の言い方をする: `no server running on <socket>`（ソケットはあるが
// 背後で待ち受けがない）と、ソケットディレクトリ自体を作れなかった場合（モード 0555 の TMUX_TMPDIR で計測）の
// `couldn't create directory <dir> (Permission denied)`。最初の文言だけを見ていたときは、存在しなかったサーバーを
// 名指しする誤った孤児 WARNING を出していた。ENOENT 系の文言（`error connecting to <path> (No such file or
// directory)` とその素の形）は意図的にここに含めず、もはや専用の判定関数もない。それらはクライアントが見たときに
// ソケットの「パス」が無かったことしか証明しない。削除されたソケットの背後で生きているサーバーもまさにその文言を返す
// （実測: 動作中サーバーのソケットを rm すると kill-server は終了コード 1 でその文言を出し、kill -0 で生存が確認できる）。
// 不在が死を意味する部分的な形を名指ししようとした試みはどれも別のものと混同したので、どの呼び出し側もこの種類を
// 一切認めない。テストでこれらがこの判定から外れることを固定している。
export function isNothingToKill(stderr: string): boolean {
  return (
    /no server running/i.test(stderr) ||
    /(couldn't|could not|can't|cannot) create directory/i.test(stderr) ||
    // A socket path past sun_path (~108 bytes): tmux answers this to
    // new-session AND kill-server, so a start that never created a socket
    // printed a false orphan WARNING (reproduced on 3.3a with a long
    // TMUX_TMPDIR).
    // ソケットパスが sun_path（約 108 バイト）を超える場合。tmux は new-session にも kill-server にもこの文言を返すので、
    // ソケットを一度も作らなかった起動で誤った孤児 WARNING を出していた（3.3a で長い TMUX_TMPDIR により再現）。
    /file name too long/i.test(stderr)
  );
}

/** Whether a failed `kill-server` says the CLIENT could not reach the
 * socket directory at all — `directory <dir> has unsafe permissions` (not
 * 0700) and `<dir> is not a directory`, probed verbatim on 3.4.
 *
 * Deliberately NOT part of isNothingToKill, though both wordings also
 * appear when there was never a server: they are refusals the client makes
 * BEFORE looking, so they establish nothing about the server. Folding them
 * in (an earlier revision of this PR did) made a live orphan read as
 * reaped — the WARNING skipped, and the socket of a server still running
 * unlinked under both candidate bases, which makes that server unreachable
 * forever. A false WARNING is the cheaper wrong answer, so these get their
 * own state: never reaped, always surfaced, and the socket left alone. */
// 失敗した `kill-server` が、クライアントがソケットディレクトリにそもそも到達できなかったと言っているか。
// `directory <dir> has unsafe permissions`（0700 でない）と `<dir> is not a directory` で、3.4 でそのまま確認した文言。
//
// どちらの文言もサーバーが一度も無かったときにも出るが、意図的に isNothingToKill には含めない。これらはクライアントが
// 「見る前に」行う拒否なので、サーバーについて何も確定しない。含めると（この PR の以前の版はそうしていた）、生きている
// 孤児が回収済みと読まれた。WARNING は省かれ、まだ動いているサーバーのソケットが候補となる両方のベースで unlink され、
// そのサーバーには永久に到達できなくなる。誤った WARNING の方が安い誤りなので、これらには独自の状態を与える:
// 決して回収済みとせず、常に表面化させ、ソケットには触れない。
export function isSocketDirUnusable(stderr: string): boolean {
  return (
    /directory .* has unsafe permissions/i.test(stderr) ||
    /is not a directory/i.test(stderr)
  );
}

/** The path a goal-state kill wording names, if it names one. `no server
 * running on <path>`, `error connecting to <path> (…)`, and the
 * create-directory failures all carry it. The trailing parenthesized errno
 * is NOT part of the path — a socket base may legally contain spaces
 * (measured with a padded TMUX_TMPDIR) — so the capture runs to the end of
 * the line and strips only a final ` (…)` group. */
// 目標状態を示す kill の文言がパスを名指ししていれば、そのパスを返す。`no server running on <path>`、
// `error connecting to <path> (…)`、ディレクトリ作成失敗の文言がどれもパスを持つ。末尾の括弧付き errno はパスの
// 一部ではない。ソケットのベースは正当に空白を含みうる（空白入りの TMUX_TMPDIR で計測）ので、行末まで取り込み、
// 最後の ` (…)` グループだけを取り除く。
function goalStatePath(stderr: string): string | undefined {
  const m =
    /(?:no server running on|error connecting to|(?:couldn't|could not|can't|cannot) create directory)[ \t]+(.+)$/im.exec(
      stderr,
    );
  if (!m) return undefined;
  const path = m[1].replace(/\s*\([^)]*\)$/, '').trim();
  return path === '' ? undefined : path;
}

/** Canonicalize a verdict path for comparison: tmux names the CANONICAL
 * socket base in its wordings — a symlinked TMUX_TMPDIR answers with its
 * realpath, and on macOS the stock `/tmp` base answers `/private/tmp/…`
 * (probed on 3.4) — so a lexical pin never matched an honest verdict under
 * any symlinked base. realpath the deepest ancestor that still exists and
 * keep the rest lexical: the socket a verdict names is usually gone by the
 * time the verdict arrives, and realpathSync throws on a missing path.
 * Lexical resolution when nothing resolves — the same realpath-with-
 * fallback shape cleanup.ts's base dedup uses. */
// 比較用に判定パスを正規化する。tmux は文言の中で「正規の」ソケットベースを名指しする。シンボリックリンクの
// TMUX_TMPDIR では realpath で答え、macOS の標準 `/tmp` ベースでは `/private/tmp/…` と答える（3.4 で確認）。
// そのため字句的な比較では、シンボリックリンクのベースの下で正直な判定と一度も一致しなかった。まだ存在する最も深い
// 祖先を realpath し、残りは字句のまま保つ。判定が名指しするソケットは判定が届く頃には大抵消えており、realpathSync は
// 存在しないパスで例外を投げるからだ。何も解決できなければ字句的に解決する。cleanup.ts のベース重複排除と同じ
// 「フォールバック付き realpath」の形である。
// 【補足】例: `/tmp/a/sock` で `/tmp/a` が消えていれば、realpath('/tmp') + 'a/sock' を返す（macOS なら
// `/private/tmp/a/sock`）。`for (;;)` は親ディレクトリへ遡り、ルートに達したら字句的な結果を返して終わる無限ループ。
function realpathSafe(p: string): string {
  const resolved = posix.resolve(p);
  let dir = resolved;
  let tail = '';
  for (;;) {
    try {
      const real = realpathSync(dir);
      return tail === '' ? real : posix.join(real, tail);
    } catch {
      const parent = posix.dirname(dir);
      if (parent === dir) return resolved;
      tail =
        tail === ''
          ? posix.basename(dir)
          : posix.join(posix.basename(dir), tail);
      dir = parent;
    }
  }
}

/** Whether a goal-state kill verdict ESTABLISHES anything about the base
 * the kill was pinned to. tmux resolves the socket base from the client's
 * environment — but only while it is USABLE: a base that vanished before
 * the kill sends the client to /tmp, and the nothing-to-kill wording then
 * names /tmp's path while the kill was pinned elsewhere (probe-verified on
 * 3.4 with a mid-window-deleted base). Crediting such a verdict to the
 * pinned base reads a live server as reaped — no WARNING, and invisible to
 * the orphan sweep once the socket dir went with the base. A wording that
 * names no path keeps its old meaning: nothing disproves the attribution. */
// 目標状態の kill 判定が、kill を固定したベースについて何かを「確定する」か。tmux はクライアントの環境からソケット
// ベースを決めるが、それはベースが「使用可能」な間だけである。kill の前に消えたベースではクライアントは /tmp に向かい、
// そのとき「殺す対象なし」の文言は、別の場所に固定された kill に対して /tmp のパスを名指しする（3.4 で、途中で削除した
// ベースにより検証）。そのような判定を固定したベースの手柄にすると、生きているサーバーが回収済みと読まれる。WARNING は
// 出ず、ソケットディレクトリがベースごと消えれば孤児掃除からも見えなくなる。パスを名指ししない文言は従来の意味を保つ。
// 帰属を否定するものが何もないからだ。
export function verdictExaminedBase(stderr: string, base: string): boolean {
  const named = goalStatePath(stderr);
  if (named === undefined) return true;
  const examined = realpathSafe(named);
  const pinned = realpathSafe(base);
  return (
    examined === pinned ||
    examined.startsWith(pinned === '/' ? '/' : `${pinned}/`)
  );
}

/** Whether a failed kill is tmux's `couldn't create directory` wording:
 * the client could not even create the socket directory, so it examined
 * nothing behind it. Such a verdict establishes death only where a server
 * could never have started (the caller knows which bases those were);
 * where one COULD have started, the directory existed once, and its
 * absence means it was destroyed mid-window — possibly with the server
 * still alive behind it. */
// 失敗した kill が tmux の `couldn't create directory` 文言か。クライアントはソケットディレクトリすら作れなかったので、
// その背後は何も調べていない。このような判定が死を確定するのは、サーバーが決して起動しえなかった場所だけである
// （どのベースがそうかは呼び出し側が知っている）。起動しえた場所では、ディレクトリはかつて存在しており、それが無いことは
// 途中で破壊されたことを意味する。サーバーがその背後でまだ生きている可能性もある。
export function isSocketDirNeverCreated(stderr: string): boolean {
  return /(couldn't|could not|can't|cannot) create directory/i.test(stderr);
}

/**
 * The private tmux server name for one capture run.
 *
 * `-L` scopes a whole tmux SERVER, not just a session: the capture must never
 * enumerate, resize, or kill anything on the user's own tmux server — the
 * measured failure mode of desktop-automation verification was exactly
 * "drives the user's own windows". A pid+nonce-scoped socket name means even
 * two concurrent reviews cannot collide.
 *
 * 日本語
 * 1 回のキャプチャ実行用の専用 tmux サーバー名。
 *
 * `-L` はセッションだけでなく tmux の「サーバー」全体のスコープを決める。キャプチャはユーザー自身の tmux サーバー上の
 * 何かを列挙・リサイズ・kill してはならない。デスクトップ自動操作による検証で計測された失敗形態が、まさに
 * 「ユーザー自身のウィンドウを操作してしまう」ことだった。pid と nonce で区切ったソケット名により、同時に走る
 * 2 つのレビューでも衝突しない。
 * 【注意: 実装との差異】この JSDoc は captureServerName() の説明だが、実際の定義（CAPTURE_SERVER_NAME_RE の後）
 * から離れており、直後には resolveOnPath() の JSDoc が続く。位置がずれているだけで内容は captureServerName() に当てはまる。
 */
/** The first executable `bin` on an ABSOLUTE element of this process's PATH,
 * or undefined.
 *
 * In-process rather than a spawn, because the answer needed is the PATH
 * lookup itself — a path that gets handed to `spawnSync` and embedded in the
 * holder script — not an exit code.
 *
 * Deliberately narrower than execvp in one respect: a PATH element that is
 * not absolute is SKIPPED. POSIX reads an empty element as the current
 * directory and resolves relative ones against it, and both `capture-tui` and
 * `cleanup` run with the REVIEWED WORKTREE as their cwd — so either rule lets
 * the PR under review supply the binary they execute. Two things follow, and
 * both are load-bearing: the answer is absolute by CONSTRUCTION, which is what
 * the holder script needs (a relative path there is re-resolved against the
 * PANE's own `--cwd`), and the reviewed tree cannot supply it. A host whose
 * only copy of a binary sits on a relative element gets a refusal that names
 * the cause, which is the right end for an evidence tool.
 *
 * POSIX-only, like everything else here: the separator is `:` and the
 * elements are POSIX paths.
 *
 * 日本語
 * このプロセスの PATH の「絶対パス」要素上で最初に見つかる実行可能な `bin`。無ければ undefined。
 *
 * spawn ではなくプロセス内で探す。必要な答えは終了コードではなく PATH 探索そのもの（`spawnSync` に渡され、holder
 * スクリプトに埋め込まれるパス）だからだ。
 *
 * 1 点で意図的に execvp より狭い: 絶対パスでない PATH 要素は「読み飛ばす」。POSIX は空要素をカレントディレクトリとして
 * 読み、相対要素をそれに対して解決するが、`capture-tui` も `cleanup` も「レビュー対象の worktree」を cwd として動く。
 * どちらの規則でも、レビュー中の PR が実行されるバイナリを差し込めてしまう。ここから 2 つのことが従い、どちらも重要で
 * ある: 答えは「構造上」絶対パスになり、それが holder スクリプトに必要なもの（そこでの相対パスはペイン自身の `--cwd` に
 * 対して再解決される）であること、そしてレビュー対象のツリーはそれを供給できないこと。バイナリの唯一のコピーが相対要素に
 * しかないホストは原因を名指しした拒否を受ける。証拠ツールの終わり方としてはそれが正しい。
 *
 * ここの他のすべてと同様に POSIX 専用: 区切りは `:` で、要素は POSIX パス。
 * 【補足】セキュリティ上の要点: レビュー対象 PR が `./tmux` のような偽バイナリを置いても、相対 PATH 要素を使わないので実行されない。
 */
export function resolveOnPath(
  bin: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  for (const dir of (env['PATH'] ?? '').split(':')) {
    if (!posix.isAbsolute(dir)) continue;
    const candidate = posix.join(dir, bin);
    try {
      accessSync(candidate, fsConstants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // Absent here, a directory, or not executable by this uid: keep going,
      // exactly as execvp would.
      // ここに無い、ディレクトリである、またはこの uid で実行できない: execvp と同じく次の要素へ進む。
    }
  }
  return undefined;
}

/** The exact shape `captureServerName` mints, anchored end to end.
 *
 * The orphan sweep matches THIS rather than the bare prefix. An open suffix
 * let a same-uid planter choose the rest of a name that the sweep then put
 * into a command built to be PASTED, plus a stdout and a stderr line — so
 * `qwen-review-capture-<dead pid>-x$(…)` reached an operator's shell.
 * Anchoring the whole name closes every one of those interpolations at the
 * source instead of one escape at a time, and narrows what the sweep is
 * willing to kill to names this tool can have produced.
 *
 * The nonce is matched by its ALPHABET, not its current length: a hex run
 * cannot carry a shell metacharacter, which is the whole property needed,
 * while pinning the count would silently stop the sweep from reaping the
 * day someone widens `randomBytes`. It lives here, beside the producer, so
 * the two cannot drift — and the test mints a real name to prove it. */
// `captureServerName` が生成する正確な形を、先頭から末尾まで固定（アンカー）したもの。
//
// 孤児掃除は素の接頭辞ではなく「これ」で照合する。末尾を開いたままにすると、同じ uid で何かを仕込む者が名前の残りを
// 選べ、掃除はそれを「貼り付けて実行する」前提で組んだコマンドや stdout・stderr の行に埋め込んでいた。そのため
// `qwen-review-capture-<dead pid>-x$(…)` がオペレーターのシェルに届いた。名前全体を固定することで、エスケープを 1 つずつ
// 足すのではなく、そうした埋め込みすべてを発生源で塞ぎ、掃除が kill してよい対象をこのツールが生成しうる名前に絞る。
//
// nonce は現在の長さではなく「文字種」で照合する。16 進の並びはシェルのメタ文字を含みえず、必要な性質はそれだけだ。
// 桁数を固定すると、誰かが `randomBytes` を広げた日から掃除が黙って回収をやめてしまう。生成側の隣に置くことで両者が
// ずれないようにし、テストは実際の名前を生成してそれを証明する。
// 【補足】テンプレートリテラル内の `\\d` は正規表現としては `\d`（数字）になる。キャプチャグループ 1 が pid。
export const CAPTURE_SERVER_NAME_RE = new RegExp(
  `^${CAPTURE_SERVER_PREFIX}(\\d+)-[0-9a-f]+$`,
);

// 【補足】pid と nonce（16 進の乱数文字列）から専用 tmux サーバー名を作る。説明は上方の resolveOnPath() の前に
// 置かれた JSDoc（「The private tmux server name for one capture run.」）を参照。
export function captureServerName(pid: number, nonce: string): string {
  return `${CAPTURE_SERVER_PREFIX}${pid}-${nonce}`;
}

/** Default geometry: the classic terminal, which is also where most layout
 * bugs live. Callers override for wide/narrow claims. */
// 既定の画面サイズ: 古典的な端末サイズ（80x24）で、レイアウトのバグが最も多く潜む場所でもある。
// 幅広・幅狭についての主張では呼び出し側が上書きする。
export const DEFAULT_COLS = 80;
export const DEFAULT_ROWS = 24;

/** Bounds that keep a typo from asking tmux for a 0x0 or 9999x9999 pane. */
// タイプミスで tmux に 0x0 や 9999x9999 のペインを要求しないための範囲チェック。
// 【補足】許容範囲は --cols が 20〜500、--rows が 5〜200（いずれも整数）。
// 【補足】戻り値の型 `{ ok: true } | { ok: false; reason: string }` は判別可能なユニオン型（discriminated union）。
// 呼び出し側は `ok` を見れば reason の有無が型レベルで確定する（Java の sealed interface + record に近い）。
export function validGeometry(
  cols: number,
  rows: number,
): { ok: true } | { ok: false; reason: string } {
  const bad = (name: string, v: number, lo: number, hi: number) =>
    !Number.isInteger(v) || v < lo || v > hi
      ? `${name} must be an integer in [${lo}, ${hi}], got ${String(v)}`
      : null;
  const c = bad('--cols', cols, 20, 500);
  if (c) return { ok: false, reason: c };
  const r = bad('--rows', rows, 5, 200);
  if (r) return { ok: false, reason: r };
  return { ok: true };
}

/** Whether a `tmux -V` line ("tmux 3.3a") names a tmux with capture-pane
 * `-N`: the trailing-space flag the physical capture is load-bearing on
 * landed in 3.1 — the whole 3.0 line, letters included, is too old.
 * Undefined when the version does not parse — an unnameable version is not
 * a reason to refuse, but a NAMED old one is. */
// `tmux -V` の行（"tmux 3.3a"）が capture-pane `-N` を持つ tmux を指すか。物理キャプチャが依存する末尾空白フラグは
// 3.1 で入った。3.0 系は英字付きも含めてすべて古すぎる。バージョンが解析できなければ undefined。名前の分からない
// バージョンは拒否の理由にならないが、名前の分かる古いバージョンは理由になる。
export function tmuxSupportsCaptureN(versionLine: string): boolean | undefined {
  const m = /(\d+)\.(\d+)([a-z]*)/i.exec(versionLine);
  if (!m) return undefined;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  if (major !== 3) return major > 3;
  // capture-pane -N landed in 3.1 (upstream CHANGES lists it under "CHANGES
  // FROM 3.0a TO 3.1"; the 3.0a man page's synopsis has no -N) — the whole
  // 3.0 line, letters included, is too old. Ubuntu 20.04 ships 3.0a.
  // capture-pane -N は 3.1 で入った（上流の CHANGES では "CHANGES FROM 3.0a TO 3.1" に記載され、3.0a の man ページの
  // 書式には -N がない）。3.0 系は英字付きも含めてすべて古すぎる。Ubuntu 20.04 は 3.0a を同梱している。
  return minor >= 1;
}

/** Whether a `tmux -V` line names a tmux whose `capture-pane -N` PADS each
 * line out to the grid line's allocated cells. Measured: 3.2a pads (`BBB`
 * came back as `BBB` + 17 spaces) and has no `-T` to undo it; 3.3a does not
 * pad; 3.4+ pads but takes `-T`. So the padding-without-a-remedy window is
 * exactly 3.1–3.2.x — which Ubuntu 22.04 ships. Undefined when the version
 * does not parse. */
// `tmux -V` の行が、`capture-pane -N` が各行をグリッド行の割り当てセル数まで「埋める（pad）」tmux を指すか。
// 実測: 3.2a は埋め（`BBB` が `BBB` + 空白 17 個で返った）、それを取り消す `-T` もない。3.3a は埋めない。3.4 以降は
// 埋めるが `-T` を受け付ける。よって救済手段のない埋めが起こる範囲はちょうど 3.1–3.2.x で、Ubuntu 22.04 が同梱する版である。
// バージョンが解析できなければ undefined。
export function tmuxPadsWithCaptureN(versionLine: string): boolean | undefined {
  const m = /(\d+)\.(\d+)([a-z]*)/i.exec(versionLine);
  if (!m) return undefined;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  if (major !== 3) return false;
  // 3.1 is the floor, not 3.0: `capture-pane -N` does not exist before
  // then (tmuxSupportsCaptureN says so, and the version gate refuses those
  // hosts first), so answering "pads" for 3.0.x contradicted this
  // function's own documented range. No shipped path reached the wrong
  // value — but this is an exported predicate, and the next caller has no
  // reason to re-derive the gate that protected it.
  // 下限は 3.0 ではなく 3.1。それ以前には `capture-pane -N` が存在しない（tmuxSupportsCaptureN がそう答え、バージョン
  // ゲートがそのホストを先に拒否する）ので、3.0.x に「埋める」と答えるのはこの関数自身が文書化した範囲と矛盾していた。
  // 誤った値に到達する出荷済みの経路はなかったが、これはエクスポートされた述語であり、次の呼び出し側にはそれを守っていた
  // ゲートを再導出する理由がない。
  return minor >= 1 && minor < 3;
}

/** Whether a `tmux -V` line names a tmux whose `capture-pane` takes `-T`
 * ("ignore trailing positions that do not contain a character"), which
 * landed in 3.4. Undefined when the version does not parse — the caller
 * treats that as "no -T", the behaviour every pre-3.4 tmux needs anyway. */
// `tmux -V` の行が、`capture-pane` が `-T`（「文字を含まない末尾の位置を無視する」）を受け付ける tmux を指すか。
// 3.4 で入った。解析できなければ undefined で、呼び出し側はそれを「-T なし」として扱う。それは 3.4 より前のすべての
// tmux がいずれにせよ必要とする挙動である。
export function tmuxSupportsCaptureT(versionLine: string): boolean | undefined {
  const m = /(\d+)\.(\d+)([a-z]*)/i.exec(versionLine);
  if (!m) return undefined;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  if (major !== 3) return major > 3;
  return minor >= 4;
}

/**
 * How far the capture got, in evidence terms.
 *
 * The ladder is explicit because each rung is a DIFFERENT claim in a review:
 * a PNG is publishable rendering evidence; an `.ans` proves the bytes but not
 * the pixels (and cannot be published — the assets allowlist is images only);
 * `none` means the claim stays argued in prose. A verifier must say which
 * rung its verdict stands on.
 *
 * 日本語
 * キャプチャが証拠としてどこまで到達したか。
 *
 * 段階（ladder）を明示するのは、各段がレビューにおいて「異なる」主張だからだ。PNG は公開できる描画証拠。`.ans` は
 * バイト列は証明するがピクセルは証明しない（しかも公開できない。アセットの許可リストは画像のみ）。`none` は主張が文章
 * での議論のままであることを意味する。検証役は自分の判定がどの段に立つかを述べなければならない。
 * 【補足】文字列リテラルのユニオン型で、Java の enum に近い役割を果たす（実行時の値は単なる文字列）。
 */
export type CaptureEvidence = 'png' | 'ans-only' | 'none';

/** One capture's outcome, as the manifest records it. The manifest is the
 * capture's ONLY record (stdout carries just a pointer to it), so it names
 * every rendering-affecting input: a capture driven by `--keys` shows a
 * different screen than the bare command, and a reproducer that does not
 * know that judges honest evidence unreproducible. */
// マニフェストに記録される 1 回のキャプチャの結果。マニフェストはキャプチャの「唯一の」記録（stdout はそこへの
// ポインタだけを運ぶ）なので、描画に影響する入力をすべて記す。`--keys` で操作したキャプチャは素のコマンドとは別の
// 画面を示し、それを知らない再現者は正直な証拠を再現不能と判断してしまう。
// 【補足】このマニフェストを書き出すのは packages/cli/src/commands/review/capture-tui.ts 側。
export interface CaptureManifest {
  command: string;
  cwd: string;
  cols: number;
  rows: number;
  keys?: string[];
  /** Whether the keys were actually typed — false when --ready never
   * matched and they were withheld rather than fired at an unknown screen. */
  // キーが実際に入力されたか。--ready が一致せず、未知の画面に打ち込む代わりにキーを控えた場合は false。
  keysSent?: boolean;
  ready?: string;
  until?: string;
  settleMs?: number;
  timeoutMs?: number;
  /** The raw pane text with escapes — always written; a refused capture
   * writes no manifest at all. */
  // エスケープ付きの生のペインテキスト（.ans）のパス。常に書かれる。拒否されたキャプチャはマニフェスト自体を書かない。
  ansPath: string;
  /** The rendered image — null when freeze is unavailable or failed. */
  // 描画した画像のパス。freeze が使えないか失敗した場合は null。
  pngPath: string | null;
  /** Never `none`: a refused capture writes no manifest at all — `none` is
   * the rung a VERDICT stands on when there is no manifest to cite. */
  // `none` にはならない。拒否されたキャプチャはマニフェストを書かないので、`none` は引用するマニフェストが無いときに
  // 「判定」が立つ段である。【補足】`Exclude<A, B>` はユニオン型 A から B を取り除くユーティリティ型。
  evidence: Exclude<CaptureEvidence, 'none'>;
  /** Why the ladder stopped where it did (freeze missing, timeout, …). */
  // 段階がそこで止まった理由（freeze が無い、タイムアウト、…）。
  degradedBecause?: string;
  /** How long the run waited before capturing, and why it stopped waiting. */
  // キャプチャ前にどれだけ待ったか、そしてなぜ待つのをやめたか。
  settledBy: 'until-match' | 'timeout' | 'fixed-delay';
}

/**
 * The tmux invocations for one capture, in order. Pure — the command layer
 * execs them — so the exact argv shapes are pinned by tests, not by hope.
 * Every call carries `-L <server>`: one stray unscoped call is the entire
 * isolation property gone.
 *
 * 日本語
 * 1 回のキャプチャのための tmux 呼び出しを順に返す。純粋関数で、実行はコマンド層が行うので、正確な argv の形は期待では
 * なくテストで固定される。すべての呼び出しが `-L <server>` を持つ。スコープなしの呼び出しが 1 つ紛れるだけで、隔離の
 * 性質がまるごと失われる。
 * 【補足】戻り値: start（サーバー・セッション起動）、capture（.ans 用の物理ビュー取得）、captureText（--until/--ready の
 * マーカー照合用ビュー取得）、kill（サーバー終了）、sendKeys（キー 1 トークンを送る argv を作る関数）。
 */
export function tmuxPlan(opts: {
  server: string;
  session: string;
  cols: number;
  rows: number;
  command: string;
  cwd: string;
  /** Whether to ask for real trailing spaces at all (`-N`). False only on
   * the tmux versions whose `-N` FABRICATES them and that have no `-T` to
   * undo it (see tmuxPadsWithCaptureN) — and on a version `tmux -V`
   * cannot name: the caller cannot show such a host is NOT one of those,
   * so an unparseable version drops `-N` too, with the lesser lie. */
  // そもそも本物の末尾空白（`-N`）を要求するか。false になるのは、`-N` が末尾空白を「捏造」し、それを取り消す `-T` も
  // ない tmux のバージョン（tmuxPadsWithCaptureN 参照）と、`tmux -V` で名前の分からないバージョンだけ。呼び出し側は
  // そのホストがそれらで「ない」ことを示せないので、解析できないバージョンでも、より小さな嘘として `-N` を外す。
  captureTrailing?: boolean;
  /** Whether this tmux takes `capture-pane -T` (3.4+) — see the capture
   * argv below. False on older versions, which need no trimming and reject
   * the flag. */
  // この tmux が `capture-pane -T`（3.4+）を受け付けるか。下の capture の argv を参照。古いバージョンでは false で、
  // それらは切り詰めが不要であり、このフラグを拒否する。
  captureTrim?: boolean;
  /** Absolute path the holder touches AFTER its trap is installed — the
   * command layer sends no key until this file exists, closing the race
   * where a --keys C-c lands before the holder's first line has run
   * (measured: the INTR fires the instant tmux writes 0x03 to the pty,
   * not when the shell reads it — no in-script ordering can win). */
  // holder が trap を設定した「後」に touch する絶対パス。コマンド層はこのファイルが存在するまでキーを送らない。これで、
  // holder の最初の行が実行される前に --keys の C-c が届く競合を塞ぐ（実測: INTR はシェルが読んだときではなく、tmux が
  // pty に 0x03 を書いた瞬間に発火するので、スクリプト内の順序づけでは勝てない）。
  readyFile: string;
  /** Absolute path to `sleep`, resolved by the caller before any tmux start.
   * The holder's watchdog and bounded hold loop run it, and a BARE name
   * resolves through the PANE's inherited PATH — the same hazard the
   * `/bin/sh` pin below exists for, with a worse ending: under a PATH that
   * finds tmux but not `sleep`, the watchdog's sleep exits 127 in
   * milliseconds and falls straight through to `kill -9 -$$`, SIGKILLing the
   * whole pane process group. The capture window collapses to ~0ms and the
   * bounded three-hour hold goes with it, with nothing in the manifest
   * saying why. Resolved once, embedded here, so the pane never looks it
   * up — and a caller that cannot resolve it refuses before starting
   * anything, rather than discovering it as an empty capture. */
  // tmux を起動する前に呼び出し側が解決した `sleep` の絶対パス。holder の監視（watchdog）と上限付き待機ループがこれを
  // 実行する。素の名前はペインが継承した PATH を通して解決され、下の `/bin/sh` 固定が対処しているのと同じ危険が、より
  // 悪い結末で起こる: tmux は見つかるが `sleep` は見つからない PATH では、watchdog の sleep が数ミリ秒で終了コード 127 で
  // 終わり、そのまま `kill -9 -$$` に進んでペインのプロセスグループ全体を SIGKILL する。キャプチャの時間窓は約 0ms に潰れ、
  // 上限 3 時間の待機も一緒に失われ、マニフェストには理由が何も残らない。1 回だけ解決してここに埋め込むのでペインが探索する
  // ことはなく、解決できない呼び出し側は空のキャプチャとして気づくのではなく、何かを起動する前に拒否する。
  sleepBin: string;
}): {
  start: string[];
  capture: string[];
  captureText: string[];
  kill: string[];
  sendKeys: (key: string) => string[];
} {
  const scope = ['-L', opts.server];
  // 【補足】シングルクォート文字列の中に ' を埋め込むための定型エスケープ（' → '\''）。シェルに渡す文字列を安全にする。
  const esc = (s: string): string => s.replaceAll("'", "'\\''");
  // The pane must outlive the command: tmux's default `remain-on-exit off`
  // destroys pane → window → session the moment the command exits, so a
  // one-shot command (render and exit — exactly what a verify fixture looks
  // like) would be uncapturable (measured: 0/10 without the holder).
  // `kill-server` reaps the holder along with everything else; for an
  // UNREAPED holder the bounded hold loop below is the only other reaper —
  // its periods cap the orphan at three hours, and a legal capture never
  // outlives its reap.
  //
  // TWO nested shells, not one: in a single shell, a command ending in
  // `exit N` (or opening with `exec`, or running under its own `set -e`)
  // takes the keep-alive down with it — pane, session, and server gone
  // before the capture (measured: deterministic "no server running" refusal
  // on `printf ...; exit 0`). The inner sh absorbs the exit; the outer one
  // holds the pane.
  //
  // The outer holder ALSO survives SIGINT: non-interactive shells stay in
  // the pane's foreground process group, so one C-c — a canonical --keys
  // token — delivers INTR to the holder itself and would take pane →
  // session → server down before the capture (measured). `trap : INT`, NOT
  // `trap '' INT`: SIG_IGN inherits across exec and would silently blunt
  // C-c for targets without their own handler, while a trapped signal
  // resets to default in children — the command keeps its normal Ctrl-C
  // behavior, and only the holder is protected.
  //
  // The hold sits on its OWN LINE: appended with `;` it is voided by the
  // command's own tail — a trailing `;` makes `;;` (syntax error, pane dies
  // instantly), a trailing `#` comment swallows it (the one-shot failure
  // recurs), and both blame tmux for a valid command. Trailing backslashes
  // cannot fold the hold line either: the command sits single-quoted at
  // every layer, so no shell parses its text adjacent to the hold
  // (probe-verified with odd-run shapes on this exact plan).
  // /bin/sh, never a bare `sh`: the pane resolves a bare name through its
  // inherited PATH, and a degraded PATH without sh turned the capture into
  // 'sh: not found' evidence while the run reported success — the same
  // invocation's default-shell pin already guarantees /bin/sh (probed live).
  // 日本語
  // ペインはコマンドより長生きしなければならない。tmux の既定 `remain-on-exit off` では、コマンドが終了した瞬間に
  // ペイン → ウィンドウ → セッションが破棄されるので、一発実行のコマンド（描画して終了する、まさに verify 用フィクスチャの
  // 形）はキャプチャできなくなる（実測: holder なしでは 0/10）。`kill-server` は他のすべてと一緒に holder も回収する。
  // 回収されなかった holder については、下の上限付き待機ループが唯一の別の回収手段で、その周期により孤児の寿命は 3 時間に
  // 制限され、正当なキャプチャがその回収より長生きすることはない。
  //
  // シェルは 1 つではなく 2 つ入れ子にする。単一のシェルだと、`exit N` で終わる（あるいは `exec` で始まる、独自の `set -e`
  // で動く）コマンドが生存維持の処理ごと終了させ、キャプチャ前にペイン・セッション・サーバーが消える（実測:
  // `printf ...; exit 0` で決定的に "no server running" の拒否）。内側の sh が exit を吸収し、外側がペインを保持する。
  //
  // 外側の holder は SIGINT も生き延びる。非対話シェルはペインのフォアグラウンドプロセスグループに留まるので、C-c 1 回
  // （--keys の典型的なトークン）で INTR が holder 自身に届き、キャプチャ前にペイン → セッション → サーバーが落ちる（実測）。
  // `trap '' INT` ではなく `trap : INT` を使う。SIG_IGN は exec をまたいで継承され、独自のハンドラを持たない対象の C-c を
  // 黙って鈍らせるが、trap したシグナルは子プロセスで既定に戻る。コマンドは通常の Ctrl-C の挙動を保ち、守られるのは
  // holder だけである。
  //
  // 待機は「独立した行」に置く。`;` で連結すると、コマンド自身の末尾で無効化される。末尾の `;` は `;;`（構文エラーで
  // ペインが即死）になり、末尾の `#` コメントは待機を飲み込み（一発実行の失敗が再発）、どちらも正しいコマンドなのに
  // tmux のせいに見える。末尾のバックスラッシュも待機行を折り込めない。コマンドはどの層でもシングルクォートされているので、
  // 待機の隣でその文字列を解析するシェルはない（まさにこの計画で奇数個の形を使って検証済み）。
  // 素の `sh` ではなく必ず /bin/sh を使う。ペインは素の名前を継承した PATH で解決し、sh の無い劣化した PATH ではキャプチャが
  // 'sh: not found' という証拠になる一方で、実行は成功と報告していた。同じ呼び出しの default-shell 固定により /bin/sh は
  // 既に保証されている（実測で確認）。
  const inner = `/bin/sh -c '${esc(opts.command)}'`;
  // tmux's CLIENT splits any argv element ending in `;` into a separate
  // command before dispatch (cmd_parse_from_arguments, unchanged since 3.1 —
  // the lowest version this command's gate admits); `--` ends option parsing
  // but does NOT reach the command splitter. Both user-derived elements need
  // it, measured on 3.3a: `--keys 'x;'` typed only `x` — exit 0, no warning,
  // silent corruption of the very evidence this command guarantees — and a
  // `--cwd '/tmp/foo;'` (a legal POSIX dirname that passes the usability
  // gate) made the `-c` element a command boundary, failing with a
  // misleading socket error. `\;` is tmux's escape and round-trips (verified:
  // pane_current_path came back `/tmp/foo;`); a mid-string `;` is literal
  // already. EVERY trailing `;` is escaped, including one already preceded
  // by a backslash: tmux CONSUMES that backslash (measured: the token
  // `x\;` types `x;`, `x\\;` types `x\;`), and nothing escapes these
  // values before they reach here — so treating `\;` as already-escaped
  // silently corrupted a cwd or key token that legitimately ends in it.
  // 日本語
  // tmux の「クライアント」は、`;` で終わる argv 要素をディスパッチ前に別コマンドとして分割する（cmd_parse_from_arguments。
  // このコマンドのゲートが認める最低バージョンである 3.1 から変わっていない）。`--` はオプション解析を終わらせるが、
  // コマンド分割には効かない。ユーザー由来の要素はどちらもこの対処が必要で、3.3a で計測した: `--keys 'x;'` は `x` だけを
  // 入力した（終了コード 0、警告なし。このコマンドが保証するはずの証拠そのものが黙って壊れる）。`--cwd '/tmp/foo;'`
  // （使用可否ゲートを通る正当な POSIX ディレクトリ名）は `-c` 要素をコマンドの境界にし、紛らわしいソケットエラーで
  // 失敗した。`\;` は tmux のエスケープで往復する（検証済み: pane_current_path は `/tmp/foo;` で返った）。文字列途中の
  // `;` は既に文字どおりに扱われる。末尾の `;` は、バックスラッシュが前にあるものも含めて「すべて」エスケープする。tmux は
  // そのバックスラッシュを「消費する」（実測: トークン `x\;` は `x;` を、`x\\;` は `x\;` を入力する）。そしてここに来る前に
  // これらの値をエスケープする処理は無いので、`\;` をエスケープ済みとみなすと、正当にそれで終わる cwd やキーのトークンを
  // 黙って壊してしまう。
  const escapeTrailingSemicolon = (s: string): string =>
    s.endsWith(';') ? `${s.slice(0, -1)}\\;` : s;
  // readyFile is re-parsed by the holder shell, so it keeps its own esc()
  // even now that the caller derives it from the system temp dir rather
  // than from --out: mkdtemp-style parents are not guaranteed
  // apostrophe-free, and an unescaped one broke the quoting and burned the
  // full sentinel deadline (measured, back when --out named it). And the hold is a LOOP,
  // not one sleep: after a one-shot command exits, a --keys C-c kills the
  // running sleep; the trap runs and a single-sleep script would simply
  // end — pane, session and server gone (measured 5/5). The loop re-enters
  // sleep and the pane survives. The loop is BOUNDED — 180 periods of one
  // minute — so an unreaped holder (SIGKILL'd harness, OOM) self-terminates
  // after three hours instead of living indefinitely. The WATCHDOG carries
  // that same cap for the other half of the lifetime: the loop only starts
  // once the captured command has exited, so a command that keeps running
  // (a TUI — the normal case) left the cap unreachable and an orphaned
  // server lived on. `kill -9 -$$` takes the whole pane process group, and
  // tmux tears the pane, session and server down behind it (probe-verified
  // with a still-running command: `no server running` right after the
  // watchdog fired). `$$` is the holder's pid inside the subshell — a
  // subshell does not change it — and the holder is its group leader. It
  // IGNORES INT and QUIT, and must: an async subshell in a non-interactive
  // shell already ignores them per POSIX, so a `--keys C-c` killed only its
  // `sleep` and it ran straight into the kill — measured end to end with
  // bash 5.2 as /bin/sh, ONE C-c took pane, session and server down and the
  // capture refused `no server running` with zero artifacts, while the same
  // run with this trap captured its marker. (dash does not reproduce it, so
  // a dash-only probe would have missed it.) `trap ''` is SIG_IGN and
  // inherits across exec, but nothing here execs anything but `sleep`, so
  // the captured command keeps its own Ctrl-C behaviour. MANY SHORT periods,
  // not a few long ones: each post-exit signal consumes the period it
  // interrupts, so with three hour-long sleeps the three C-c tokens this
  // command explicitly supports exhausted the whole budget MID-CAPTURE —
  // pane, session and server gone before capture-pane ran, refusing
  // `tmux failed mid-capture: no server running` (measured 5/5 on
  // `--keys C-c C-c C-c`) and blaming tmux for the holder's own budget.
  // A minute per period keeps the same three-hour cap while making a
  // keypress cost a minute of it.
  // NO outer `sh -c` wrapper: the same invocation pins default-shell to
  // /bin/sh, so tmux's direct child — the pane's session leader — runs this
  // script ITSELF, and the trap lives at layer 0. Wrapped, the trap sat one
  // layer deep: INT survived via the outer shell's wait-and-cooperate
  // semantics, but a --keys C-\ (SIGQUIT) killed the untrapped layer 0 —
  // pane, session, server gone (measured end-to-end). QUIT is trapped for
  // the same reason INT is; both reset to default in the children.
  // Single-quoted like readyFile: the resolved path is a filesystem path,
  // and nothing upstream guarantees it is free of spaces or apostrophes.
  // 日本語
  // readyFile は holder のシェルで再解析されるので、呼び出し側が --out ではなくシステムの一時ディレクトリから導出する
  // ようになった今も、独自の esc() を保つ。mkdtemp 形式の親ディレクトリにアポストロフィが無い保証はなく、エスケープ
  // しないとクォートが壊れ、センチネルの期限をまるごと使い切った（--out から名付けていた頃に実測）。
  // そして待機は sleep 1 回ではなく「ループ」である。一発実行のコマンドが終了した後、--keys の C-c は実行中の sleep を殺す。
  // trap が走り、sleep 1 回だけのスクリプトならそのまま終わって、ペイン・セッション・サーバーが消える（実測 5/5）。ループなら
  // sleep に再突入しペインは生き残る。ループには上限があり（1 分の周期を 180 回）、回収されなかった holder（ハーネスが
  // SIGKILL された、OOM など）は無期限に生き続けず 3 時間後に自己終了する。
  // WATCHDOG は寿命のもう半分に同じ上限を課す。ループはキャプチャ対象のコマンドが終了してから始まるので、実行し続ける
  // コマンド（TUI、つまり通常のケース）では上限に到達せず、孤児サーバーが生き続けていた。`kill -9 -$$` はペインの
  // プロセスグループ全体を殺し、tmux はその後でペイン・セッション・サーバーを片付ける（実行中のコマンドで検証: watchdog
  // 発火直後に `no server running`）。`$$` はサブシェル内でも holder の pid のまま（サブシェルでは変わらない）で、holder は
  // そのグループリーダーである。watchdog は INT と QUIT を無視し、そうでなければならない。非対話シェルの非同期サブシェルは
  // POSIX により既にそれらを無視するので、`--keys C-c` はその `sleep` だけを殺し、watchdog はそのまま kill に進んでいた。
  // bash 5.2 を /bin/sh としてエンドツーエンドで計測すると、C-c 1 回でペイン・セッション・サーバーが落ち、キャプチャは
  // 成果物ゼロで `no server running` と拒否したが、この trap を入れた同じ実行ではマーカーを取得できた（dash では再現しない
  // ので、dash だけの検証では見逃していた）。`trap ''` は SIG_IGN で exec をまたいで継承されるが、ここで exec するのは
  // `sleep` だけなので、キャプチャ対象のコマンドは自分の Ctrl-C の挙動を保つ。
  // 周期は長いものを少数ではなく、短いものを多数にする。終了後のシグナルはそれぞれ割り込んだ周期を消費するので、1 時間の
  // sleep 3 回だと、このコマンドが明示的にサポートする C-c トークン 3 個でキャプチャ「途中」に予算をすべて使い切った。
  // capture-pane の実行前にペイン・セッション・サーバーが消え、`tmux failed mid-capture: no server running` と拒否し
  // （`--keys C-c C-c C-c` で実測 5/5）、holder 自身の予算の問題を tmux のせいにしていた。1 周期 1 分なら同じ 3 時間の
  // 上限を保ちつつ、キー入力 1 回のコストを 1 分に抑えられる。
  // 外側の `sh -c` ラッパーは使わない。同じ呼び出しで default-shell を /bin/sh に固定しているので、tmux の直接の子（ペインの
  // セッションリーダー）がこのスクリプトを「自ら」実行し、trap は第 0 層に置かれる。ラップすると trap は 1 層深くなり、INT は
  // 外側シェルの wait-and-cooperate の挙動で生き延びたが、--keys の C-\（SIGQUIT）が trap のない第 0 層を殺した（ペイン・
  // セッション・サーバーが消えた。エンドツーエンドで実測）。QUIT を trap するのも INT と同じ理由で、どちらも子では既定に戻る。
  // readyFile と同様にシングルクォートする。解決済みのパスはファイルシステムのパスであり、空白やアポストロフィを含まない
  // 保証は上流のどこにもない。
  //
  // 【補足】held スクリプトの中身（行ごと）:
  //   1) `trap : INT QUIT` で holder 自身を C-c / C-\ から守る。
  //   2) バックグラウンドの watchdog: 10800 秒（3 時間）後にプロセスグループごと kill -9 する。
  //   3) readyFile を作成する（コマンド層への「準備完了」の合図）。
  //   4) 本来のコマンドを内側の /bin/sh -c で実行する。
  //   5) 60 秒 × 180 回の待機ループでペインを保持する（kill-server で回収されるまで）。
  const sleepBin = `'${esc(opts.sleepBin)}'`;
  const held = `trap : INT QUIT\n( trap '' INT QUIT; ${sleepBin} 10800; kill -9 -$$ 2>/dev/null ) &\n: > '${esc(opts.readyFile)}'\n${inner}\ni=0; while [ $i -lt 180 ]; do ${sleepBin} 60; i=$((i+1)); done`;
  return {
    // ONE client invocation, three properties:
    // - `-f /dev/null` starts the server CONFIG-FREE: without it the
    //   private server loads ~/.tmux.conf, and user options reach into the
    //   capture — measured: `set -g destroy-unattached on` killed the
    //   detached session with a misattributed "no server running" refusal.
    // - `set-option -g default-shell /bin/sh` runs BEFORE new-session (the
    //   `;` chains commands inside the same client): the holder string is
    //   parsed by tmux's default-shell, and an exotic login shell
    //   (measured: tcsh via $SHELL or passwd) chokes on it.
    // - Both ride the same invocation as new-session because a session-less
    //   server exits the moment its first client leaves (exit-empty) — a
    //   separate bootstrap call left "no server running" for the next one.
    // 日本語
    // 1 回のクライアント呼び出しで 3 つの性質を満たす:
    // - `-f /dev/null` でサーバーを設定ファイルなしで起動する。これがないと専用サーバーが ~/.tmux.conf を読み、ユーザーの
    //   オプションがキャプチャに入り込む。実測: `set -g destroy-unattached on` がデタッチされたセッションを殺し、原因を
    //   取り違えた "no server running" の拒否になった。
    // - `set-option -g default-shell /bin/sh` は new-session の「前」に走る（`;` で同じクライアント内のコマンドを連結する）。
    //   holder の文字列は tmux の default-shell で解析されるので、風変わりなログインシェル（実測: $SHELL や passwd 経由の
    //   tcsh）ではそれを解析できない。
    // - どちらも new-session と同じ呼び出しに乗せる。セッションのないサーバーは最初のクライアントが離れた瞬間に終了する
    //   （exit-empty）ので、別の起動用呼び出しにすると次の呼び出しで "no server running" になった。
    start: [
      '-f',
      '/dev/null',
      ...scope,
      'set-option',
      '-g',
      'default-shell',
      '/bin/sh',
      ';',
      'new-session',
      '-d',
      '-s',
      opts.session,
      '-x',
      String(opts.cols),
      '-y',
      String(opts.rows),
      '-c',
      // BOTH escapes, in this order: `#` doubles first (tmux
      // format-expands the start-directory — measured on 3.3a and 3.4, a
      // real directory named `/tmp/fmt/#{session_name}` started the pane in
      // `/tmp/fmt`, the PARENT, with exit 0 and the manifest recording the
      // literal path the gate had stat()ed), then the trailing `;` for the
      // client's command splitter. `##` round-trips to a literal `#`, so a
      // plain `#` in a dirname is unaffected (measured both ways).
      // 「両方の」エスケープを、この順で行う。まず `#` を二重にする（tmux は開始ディレクトリをフォーマット展開する。3.3a と
      // 3.4 で実測: `/tmp/fmt/#{session_name}` という実在ディレクトリでは、ペインが親の `/tmp/fmt` で起動し、終了コード 0、
      // マニフェストにはゲートが stat() した文字どおりのパスが記録された）。次にクライアントのコマンド分割のために末尾の `;` を
      // エスケープする。`##` は文字どおりの `#` に往復するので、ディレクトリ名中の普通の `#` は影響を受けない（両方向で実測）。
      escapeTrailingSemicolon(opts.cwd.replaceAll('#', '##')),
      // `--` ends option parsing: a command that happens to start with `-`
      // must reach the shell, not tmux's getopt (measured: without it,
      // send-keys silently ate `-l` as its literal flag — exit 0, nothing
      // typed — the worst kind of evidence corruption).
      // `--` でオプション解析を終える。たまたま `-` で始まるコマンドは tmux の getopt ではなくシェルに届かなければならない
      // （実測: これが無いと send-keys が `-l` を自分のリテラル指定フラグとして黙って食べた。終了コード 0 で何も入力されない、
      // 最悪の種類の証拠破損）。
      '--',
      held,
    ],
    // -p print, -e escapes, -N trailing spaces. Deliberately NOT -J: joining
    // wrapped lines re-flows the pane into logical lines, and for a layout
    // claim the wrap structure IS the evidence — a 100-char line in an
    // 80-column pane must capture as two lines, exactly as rendered (measured:
    // with -J the smoke capture showed one long unwrapped line, erasing the
    // very clipping it was capturing). -N keeps column claims honest — a
    // clipped right edge is trailing-space significant.
    // -p は出力、-e はエスケープ付き、-N は末尾空白を保持。-J は意図的に使わない。折り返し行を結合するとペインが論理行に
    // 再整形されるが、レイアウトの主張では折り返し構造こそが証拠である。80 桁のペインの 100 文字の行は、描画どおり 2 行と
    // して取得されなければならない（実測: -J ありでは確認用キャプチャが折り返されない 1 本の長い行になり、取得しようとして
    // いた切れそのものが消えた）。-N は桁に関する主張を正直に保つ。右端の切れでは末尾空白に意味がある。
    capture: [
      ...scope,
      'capture-pane',
      '-p',
      '-e',
      // -N asks tmux to keep the REAL trailing spaces — dropped wherever it
      // could INVENT them instead: on tmux 3.1-3.2.x (pads to the grid
      // allocation, no -T to undo it) and, by the caller's composition, on
      // a version `tmux -V` cannot name — which may be such a padding
      // host, or a 3.4+ whose `-T` remedy is withheld for the same
      // unnameability. There, a trimmed line understates a clipped right
      // edge, while a padded one FABRICATES evidence, and the manifest
      // records the caveat as a degradation.
      // -N は tmux に「本物の」末尾空白を保つよう求めるが、代わりに末尾空白を「捏造」しうる場所では外す。tmux 3.1-3.2.x
      // （グリッドの割り当てまで埋め、取り消す -T もない）と、呼び出し側の組み立てにより `tmux -V` で名前の分からない
      // バージョン（そうした埋めるホストかもしれないし、同じく名前が分からないために `-T` の救済を控えた 3.4+ かもしれない）
      // である。そこでは切り詰めた行は右端の切れを過小に示すが、埋めた行は証拠を「捏造」する。マニフェストはこの注意を劣化
      // として記録する。
      ...(opts.captureTrailing === false ? [] : ['-N']),
      // -N alone pads each line out to the grid line's ALLOCATED cell count,
      // not what it rendered: measured on tmux 3.4, a row that had held 24
      // characters and was then erased and rewritten with `BBB` came back as
      // `BBB` plus four phantom spaces, so a verdict about column position,
      // clipping or trailing-space significance would judge allocation
      // history instead of rendering. -T drops the NEVER-WRITTEN trailing
      // positions while -N keeps the REAL trailing spaces — a partial
      // remedy, measured on 3.4: cells written and LATER erased (CR + EL,
      // the canonical TUI redraw) still capture as trailing spaces under
      // -T, so the capture records the caveat as a degradation. The flag
      // landed in 3.4 and the same probe on 3.3a shows no padding to
      // remove, so older versions are correct without it — and passing it
      // there would fail the call outright ("unknown flag -T", measured).
      // -N だけだと各行を、描画した分ではなくグリッド行に「割り当てられた」セル数まで埋める。tmux 3.4 で実測: 24 文字を
      // 保持した後に消去して `BBB` を書き直した行が、`BBB` と幻の空白 4 個で返った。そのため桁位置・切れ・末尾空白の意味に
      // ついての判定が、描画ではなく割り当て履歴を判定することになる。-T は「一度も書かれていない」末尾位置を落とし、-N は
      // 「本物の」末尾空白を保つ。ただし部分的な救済で、3.4 で実測すると、書いた「後に」消去したセル（CR + EL、典型的な
      // TUI の再描画）は -T 下でも末尾空白として取得されるので、キャプチャはこの注意を劣化として記録する。このフラグは 3.4 で
      // 入り、同じ検証を 3.3a で行うと取り除くべき埋めが無いので、古いバージョンはこれなしで正しい。そこで渡すと呼び出し自体が
      // 失敗する（"unknown flag -T"、実測）。
      ...(opts.captureTrim ? ['-T'] : []),
      '-t',
      // Exact-match, not fuzzy: tmux resolves a bare `-t cap` by PREFIX
      // once no exact match exists, and the captured command runs in the
      // pane with $TMUX inherited — it can plant `capdecoy` on this same
      // socket and kill `=cap`, and every later capture then reads the
      // decoy's bytes as this run's evidence (measured on 3.4). `=<name>:`
      // forces exact match and fails the call outright once our session
      // is gone; for a pane target the `=` form must carry the trailing
      // colon or tmux parses it as a pane index. ab-drive's own comment
      // names the same class ("=<name> forces exact match, the only form
      // that names one session").
      // あいまい一致ではなく完全一致。完全一致が無いと tmux は素の `-t cap` を「接頭辞」で解決し、キャプチャ対象のコマンドは
      // $TMUX を継承してペイン内で動くので、同じソケット上に `capdecoy` を仕込んで `=cap` を kill でき、以降のキャプチャは
      // すべて囮（decoy）のバイト列をこの実行の証拠として読むことになる（3.4 で実測）。`=<name>:` は完全一致を強制し、自分の
      // セッションが消えれば呼び出しを即座に失敗させる。ペインを対象にする場合、`=` 形式には末尾のコロンが必要で、無いと tmux は
      // それをペイン番号として解析する。ab-drive 自身のコメントも同じ種類の問題を挙げている（"=<name> forces exact match, the
      // only form that names one session"）。
      `=${opts.session}:`,
    ],
    // The MATCHING view for --until: `-J` joins wrapped lines and no `-e`
    // keeps escapes out, so a marker that spans a wrap boundary or an SGR
    // attribute change still matches (measured: both miss forever on the
    // physical view). The physical frame above stays what `.ans` records.
    // --until 用の「照合用」ビュー。`-J` で折り返し行を結合し、`-e` を付けずエスケープを除くので、折り返し境界や SGR 属性の
    // 変化をまたぐマーカーも一致する（実測: 物理ビューではどちらも永遠に一致しない）。上の物理フレームは引き続き `.ans` が
    // 記録するものである。
    captureText: [
      ...scope,
      'capture-pane',
      '-p',
      '-J',
      // Same padding hazard, and worse here: -J JOINS wrapped lines, so
      // phantom cells would be spliced into the middle of the text a
      // --until/--ready marker is matched against. -T drops the
      // never-written ones but not the erased-after-write ones (measured
      // identical with and without it), so a marker authored from the real
      // rendering across an erased region can still never match.
      // 同じ埋めの危険があり、ここではさらに悪い。-J は折り返し行を「結合」するので、幻のセルが --until/--ready のマーカーを
      // 照合するテキストの途中に継ぎ込まれる。-T は一度も書かれていないものは落とすが、書いた後に消去したものは落とさない
      // （あり・なしで実測結果は同一）ので、消去された領域をまたいで実際の描画から書いたマーカーは、依然として決して一致しない
      // ことがある。
      ...(opts.captureTrim ? ['-T'] : []),
      '-t',
      // Same exact-match spelling as capture above — the marker poll is
      // the view the matcher reads; a fuzzy match here finds the decoy's
      // marker.
      // 上の capture と同じ完全一致の書き方。マーカーのポーリングは照合側が読むビューであり、ここであいまい一致だと囮の
      // マーカーを見つけてしまう。
      `=${opts.session}:`,
    ],
    // kill-server, not kill-session: the server is ours alone (private -L),
    // and killing it reaps the session and everything still in it — no
    // orphaned TUI keeps running after the review. Its reach ends at the
    // session: a command that daemonizes a descendant (setsid, a detached
    // unref'd spawn) leaves that process running, and no portable kill
    // reaches it (measured against an attached control arm). See the
    // capture-tui header.
    // kill-session ではなく kill-server。サーバーは自分専用（専用の -L）なので、それを kill すればセッションとその中に残る
    // すべてが回収され、レビュー後に孤児の TUI が動き続けることはない。到達範囲はセッションまで: 子孫をデーモン化する
    // コマンド（setsid、デタッチして unref した spawn）はそのプロセスを動かしたまま残し、移植性のある kill ではそこに届かない
    // （アタッチした対照群に対して実測）。capture-tui のヘッダーを参照。
    kill: [...scope, 'kill-server'],
    // One send-keys per token, verbatim — quoting-by-joining is how a key
    // sequence silently becomes a different key sequence. `--` for the same
    // reason as start: a dash-leading key token (`-l`) is otherwise consumed
    // as a send-keys flag, silently. In the plan so the shape is pinned like
    // the others: it was the one argv built ad hoc.
    // トークンごとに send-keys を 1 回、そのまま送る。連結してクォートすると、キー列が黙って別のキー列になってしまう。`--` は
    // start と同じ理由で、`-` で始まるキートークン（`-l`）は付けないと send-keys のフラグとして黙って消費される。他と同様に
    // 形を固定するため計画に含める（これだけが場当たり的に組み立てた argv だった）。
    sendKeys: (key: string) => [
      ...scope,
      'send-keys',
      '-t',
      // Same exact-match spelling as capture above — keys into a decoy
      // session are typed evidence corruption twice over.
      // 上の capture と同じ完全一致の書き方。囮のセッションにキーを打ち込むのは、二重の意味で入力された証拠の破損である。
      `=${opts.session}:`,
      '--',
      escapeTrailingSemicolon(key),
    ],
  };
}

/** freeze argv for rendering an .ans capture — pinned so "write the .ans
 * FIRST, then render" survives (freeze has hung mid-render on this repo's
 * own workflows; the text evidence must already be on disk when it does). */
// .ans キャプチャを描画するための freeze の argv。「.ans を先に書き、それから描画する」が守られるよう固定している
// （freeze はこのリポジトリ自身のワークフローで描画途中にハングしたことがあり、そのときテキストの証拠は既にディスクに
// ある必要がある）。
export function freezePlan(ansPath: string, pngPath: string): string[] {
  // Generic monospace before anything else: freeze v0.2.2 rasterizes the
  // PNG with the SYSTEM default font on hosts where its own embedded
  // JetBrains Mono only lands in the SVG variant (measured on a Debian
  // real-freeze host rendering an 80-column TUI: the box border landed
  // at a different x per row), so a column claim read off the pixels
  // reported a layout the .ans never had. The generic family needs no
  // font file and asks for the one property terminal rendering
  // guarantees.
  // 何よりも先に汎用の monospace を指定する。freeze v0.2.2 は、自身に埋め込んだ JetBrains Mono が SVG 版にしか効かない
  // ホストでは、PNG を「システム」既定フォントでラスタライズする（Debian の実 freeze ホストで 80 桁の TUI を描画して実測:
  // 枠線が行ごとに異なる x 位置に描かれた）。そのためピクセルから読んだ桁の主張が、.ans には無かったレイアウトを報告して
  // いた。汎用ファミリーはフォントファイルを必要とせず、端末描画が保証する唯一の性質（等幅）を要求する。
  return [
    '--font.family',
    'monospace',
    '--language',
    'ansi',
    ansPath,
    '--output',
    pngPath,
  ];
}
