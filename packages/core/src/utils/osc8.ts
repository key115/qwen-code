/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * OSC 8 hyperlink primitives (package-agnostic).
 *
 * These live in `core` so both the CLI renderers and core-side emitters — for
 * example the Qwen OAuth device-flow fallback message — can wrap a URL in a
 * single clickable link. `packages/cli/src/ui/utils/osc8.ts` re-exports them
 * so existing CLI imports keep resolving unchanged.
 *
 * Supported terminals (iTerm2 ≥ 3.1, WezTerm ≥ 20200620, Kitty, Ghostty,
 * Windows Terminal, VS Code ≥ 1.72, GNOME Terminal / VTE ≥ 0.50, …) render an
 * OSC 8 envelope as a clickable link that survives line wrapping. Terminals
 * without OSC 8 support ignore the escapes and print the visible label as-is.
 *
 * 日本語
 * OSC 8 ハイパーリンクの基本関数群（パッケージに依存しない）。
 *
 * CLI のレンダラーと core 側の出力元（例: Qwen OAuth のデバイスフローのフォールバックメッセージ）の両方が
 * URL をクリック可能なリンク 1 つで包めるよう、`core` に置いている。
 * `packages/cli/src/ui/utils/osc8.ts` がこれらを再エクスポートしているので、既存の CLI 側 import は
 * 変更なしで解決される。
 *
 * 対応端末（iTerm2 ≥ 3.1、WezTerm ≥ 20200620、Kitty、Ghostty、Windows Terminal、VS Code ≥ 1.72、
 * GNOME Terminal / VTE ≥ 0.50 など）は、OSC 8 の包み（envelope）を行の折り返しにも耐える
 * クリック可能なリンクとして描画する。OSC 8 非対応の端末はエスケープを無視し、表示ラベルをそのまま出力する。
 * 【補足】このファイルの役割: 端末にリンクを出す OSC 8 エスケープシーケンスの生成・無害化と、
 * 端末が対応しているかの判定（supportsHyperlinks）。
 * 書式: ESC ] 8 ; ; <URL> BEL <表示ラベル> ESC ] 8 ; ; BEL
 */

/**
 * Wrap an OSC sequence for tmux / screen passthrough.
 *
 * - tmux: DCS `\ePtmux;\e<seq>\e\\` with ESC doubling inside
 * - screen: DCS `\eP<seq>\e\\`
 *
 * BEL should NOT be wrapped — raw BEL triggers tmux's bell-action, whereas a
 * wrapped BEL becomes an opaque DCS payload and is ignored.
 *
 * 日本語
 * OSC シーケンスを tmux / screen の素通し（passthrough）用に包む。
 *
 * - tmux: DCS `\ePtmux;\e<seq>\e\\`（内部の ESC は二重化する）
 * - screen: DCS `\eP<seq>\e\\`
 *
 * BEL は包んではならない。生の BEL は tmux の bell-action を起動するが、包まれた BEL は
 * 不透明な DCS ペイロードになり無視される。
 * 【補足】環境変数 TMUX / STY の有無で、tmux / GNU screen 内で動いているかを判定している。
 */
export function wrapForMultiplexer(sequence: string): string {
  if (process.env['TMUX']) {
    // tmux requires all ESC bytes inside the payload to be doubled
    // tmux ではペイロード内の ESC バイトをすべて二重にする必要がある
    const escaped = sequence.replaceAll('\x1b', '\x1b\x1b');
    return `\x1bPtmux;${escaped}\x1b\\`;
  }
  if (process.env['STY']) {
    return `\x1bP${sequence}\x1b\\`;
  }
  return sequence;
}

/**
 * Strip C0 + DEL + C1 control characters AND Unicode bidi / line-separator
 * controls so an untrusted string can be safely embedded inside an OSC
 * escape and rendered without spoofing the visible label.
 *
 * Bytes removed:
 * - C0 + DEL (`\x00-\x1f\x7f`): a stray BEL (`\x07`) or ESC (`\x1b`) would
 *   prematurely terminate the OSC sequence and leak the tail bytes as
 *   interpretable escape codes.
 * - C1 (`\x80-\x9f`): includes 8-bit ST and 8-bit OSC introducers, which
 *   terminals that honor C1 controls treat the same as their two-byte ESC
 *   counterparts.
 * - Bidi controls (`U+200E`, `U+200F`, `U+202A`-`U+202E`, `U+2066`-`U+2069`):
 *   a model-emitted `U+202E` (RLO) in a link label visually reverses the
 *   trailing text, letting a label like `safe.com` actually read as a
 *   different host after rendering. The scheme allowlist guards the *target*;
 *   stripping bidi controls guards the visible *label* from the same class
 *   of click-deception attack.
 * - Line / paragraph separators (`U+2028`, `U+2029`): some terminals treat
 *   these as line breaks inside an OSC payload, fracturing the envelope.
 *
 * 日本語
 * C0・DEL・C1 制御文字と、Unicode の双方向（bidi）制御文字・行区切り制御文字を取り除く。
 * これにより信頼できない文字列を OSC エスケープの中に安全に埋め込み、表示ラベルを偽装されずに描画できる。
 *
 * 除去するバイト:
 * - C0 + DEL（`\x00-\x1f\x7f`）: 紛れ込んだ BEL（`\x07`）や ESC（`\x1b`）は OSC シーケンスを途中で
 *   終わらせ、残りのバイトを解釈可能なエスケープコードとして漏らしてしまう。
 * - C1（`\x80-\x9f`）: 8 ビットの ST や 8 ビットの OSC 開始子を含む。C1 制御を解釈する端末では
 *   2 バイトの ESC 形式と同じ扱いになる。
 * - 双方向制御（`U+200E`, `U+200F`, `U+202A`-`U+202E`, `U+2066`-`U+2069`）: モデルがリンクラベルに
 *   `U+202E`（RLO）を出力すると後続のテキストが視覚的に反転し、`safe.com` のようなラベルが描画後に
 *   実際には別のホストに読めてしまう。スキームの許可リストはリンク「先」を守り、双方向制御の除去は
 *   表示「ラベル」を同種のクリック詐欺攻撃から守る。
 * - 行／段落区切り（`U+2028`, `U+2029`）: 一部の端末は OSC ペイロード内でこれらを改行として扱い、
 *   包みが壊れる。
 * 【補足】LLM の出力や外部 URL は信頼できない入力なので、端末エスケープ注入を防ぐために必須の処理。
 */
export function sanitizeForOsc(s: string): string {
  return s.replace(
    // eslint-disable-next-line no-control-regex
    /[\x00-\x1f\x7f\x80-\x9f\u200e\u200f\u202a-\u202e\u2066-\u2069\u2028\u2029]/g,
    '',
  );
}

/**
 * Wrap a URL in an OSC 8 hyperlink escape sequence. BEL (\x07) terminates
 * the OSC — more broadly supported than ST (ESC \\).
 *
 * 日本語
 * URL を OSC 8 ハイパーリンクのエスケープシーケンスで包む。OSC の終端には BEL（\x07）を使う
 * （ST（ESC \\）より広くサポートされている）。
 * 【補足】label 省略時は URL 自体を表示する（デフォルト引数 `label = url`）。
 * この関数は対応判定をしないので、呼び出し側が supportsHyperlinks() で確認してから使う。
 */
export function osc8Hyperlink(url: string, label = url): string {
  const safeUrl = sanitizeForOsc(url);
  const safeLabel = sanitizeForOsc(label);
  return wrapForMultiplexer(`\x1b]8;;${safeUrl}\x07${safeLabel}\x1b]8;;\x07`);
}

// 【補足】FORCE_HYPERLINK の値を解釈する。空文字または 0 以外の整数なら true、それ以外（0 や非数値）は false。
function shouldForceHyperlinks(value: string): boolean {
  if (value.length === 0) return true;

  const trimmed = value.trim();
  if (!/^[+-]?\d+$/.test(trimmed)) return false;

  return Number(trimmed) !== 0;
}

interface ParsedVersion {
  major: number;
  minor: number;
  patch: number;
}

function parseVersion(versionString: string | undefined): ParsedVersion {
  if (!versionString) return { major: 0, minor: 0, patch: 0 };
  // VTE historically reports `VTE_VERSION` as a packed integer (e.g. `7800`
  // for 0.78.0, `5000` for 0.50.0) rather than dot-separated. Mirror the
  // `supports-hyperlinks` package's heuristic for this case so we extract
  // the right minor for the >=0.50 gate below.
  // VTE は歴史的に `VTE_VERSION` をドット区切りではなく詰めた整数で報告する
  // （例: 0.78.0 は `7800`、0.50.0 は `5000`）。下の >=0.50 の判定で正しい minor を取り出せるよう、
  // この場合は `supports-hyperlinks` パッケージの経験則に合わせる。
  if (/^\d{3,4}$/.test(versionString)) {
    const m = /(\d{1,2})(\d{2})/.exec(versionString)!;
    return { major: 0, minor: parseInt(m[1]!, 10), patch: parseInt(m[2]!, 10) };
  }
  const parts = versionString.split('.').map((n) => parseInt(n, 10) || 0);
  return { major: parts[0] ?? 0, minor: parts[1] ?? 0, patch: parts[2] ?? 0 };
}

/**
 * Detect whether the given writable stream's host terminal can render OSC 8
 * hyperlinks. Mirrors the version-gated detection used by the
 * `supports-hyperlinks` npm package — see https://github.com/jamestalmage/node-supports-hyperlinks —
 * with two intentional deviations:
 *
 *   1. Inside `tmux` or GNU `screen` we refuse by default. The multiplexer
 *      hides the actual host terminal's capabilities, so even when we DCS-
 *      passthrough the sequence the host may print visible garbage on
 *      terminals that don't understand OSC 8. Power users who know their
 *      host supports OSC 8 and have `allow-passthrough on` (tmux 3.3+) can
 *      opt in with `FORCE_HYPERLINK=1`.
 *
 *   2. `QWEN_DISABLE_HYPERLINKS=1` is a hard opt-out (e.g. for users whose
 *      terminal advertises support but breaks on long URLs).
 *
 * The detector deliberately allocates nothing and reads env vars on every
 * call — env state can change at runtime (`/theme` toggles, NO_COLOR set
 * mid-session) and memoizing would freeze a stale answer.
 *
 * 日本語
 * 指定した書き込みストリームの出力先端末が OSC 8 ハイパーリンクを描画できるかを判定する。
 * `supports-hyperlinks` npm パッケージ（https://github.com/jamestalmage/node-supports-hyperlinks）の
 * バージョン判定に倣っているが、意図的に 2 点異なる:
 *
 *   1. `tmux` や GNU `screen` 内では既定で拒否する。マルチプレクサは実際のホスト端末の能力を隠すため、
 *      DCS で素通ししても、OSC 8 を理解しない端末では目に見えるゴミが表示されうる。ホストが OSC 8 に
 *      対応し、`allow-passthrough on`（tmux 3.3+）を設定している上級ユーザーは
 *      `FORCE_HYPERLINK=1` で明示的に有効化できる。
 *
 *   2. `QWEN_DISABLE_HYPERLINKS=1` は強制的な無効化（例: 端末が対応を表明しているのに長い URL で
 *      壊れるユーザー向け）。
 *
 * この判定関数は意図的に何も確保せず、呼び出しのたびに環境変数を読む。環境の状態は実行中に
 * 変わりうる（`/theme` の切り替え、セッション途中での NO_COLOR 設定）ため、メモ化すると古い答えで固定されてしまう。
 * 【補足】判定の優先順位: 無効化系の環境変数 → TTY でなければ不可 → FORCE_HYPERLINK →
 * CI / マルチプレクサなら不可 → 端末固有の環境変数 → TERM_PROGRAM とバージョン → VTE → それ以外は不可。
 */
export function supportsHyperlinks(
  stream: NodeJS.WriteStream | undefined = process.stdout,
): boolean {
  const env = process.env;

  // Hard opt-outs win unconditionally.
  // 強制的な無効化は無条件に優先する。
  if (env['QWEN_DISABLE_HYPERLINKS'] === '1') return false;
  if (env['NO_COLOR'] !== undefined && env['NO_COLOR'] !== '') return false;
  if (env['FORCE_COLOR'] === '0' || env['FORCE_COLOR'] === 'false') {
    return false;
  }

  // Embedded escapes must never end up in a file or another process. This
  // guard sits above `FORCE_HYPERLINK` on purpose: a user who has
  // `FORCE_HYPERLINK=1` in their shell profile (to enable OSC 8 inside
  // tmux/Hyper interactively) still shouldn't see escape bytes when they
  // run `qwen | cat` or `qwen > out.txt`.
  // 埋め込んだエスケープがファイルや別プロセスに流れてはならない。このガードは意図的に
  // `FORCE_HYPERLINK` より上にある。シェルのプロファイルで `FORCE_HYPERLINK=1` を設定している
  // （対話的に tmux/Hyper 内で OSC 8 を有効にするため）ユーザーでも、`qwen | cat` や
  // `qwen > out.txt` を実行したときにエスケープのバイト列を見るべきではない。
  if (!stream || !stream.isTTY) return false;

  // Explicit force overrides every heuristic below — but not the opt-outs
  // above nor the non-TTY guard. Mirrors the `FORCE_HYPERLINK` contract
  // from supports-hyperlinks: any non-zero numeric value (or empty string)
  // enables, `0` disables.
  // 明示的な強制指定は以下のすべての経験則より優先する。ただし上の無効化と非 TTY ガードには優先しない。
  // supports-hyperlinks の `FORCE_HYPERLINK` の約束事に合わせ、0 以外の数値（または空文字）で有効、
  // `0` で無効。
  const force = env['FORCE_HYPERLINK'];
  if (force !== undefined) {
    return shouldForceHyperlinks(force);
  }

  if (env['CI']) return false;
  if (env['TEAMCITY_VERSION']) return false;

  // Multiplexers hide the host terminal's identity — bail unless the user
  // opted in via FORCE_HYPERLINK above.
  // マルチプレクサはホスト端末の正体を隠す。上の FORCE_HYPERLINK で明示的に有効化していない限り諦める。
  if (env['TMUX'] || env['STY']) return false;

  // Modern terminals identified by their own env vars (no version probe
  // needed — these have shipped OSC 8 since their first OSC-8-aware release
  // and their env var is only set by versions new enough to support it).
  // 独自の環境変数で識別できるモダンな端末（バージョン確認は不要。これらは OSC 8 対応の最初のリリースから
  // 対応しており、その環境変数は対応できる新しいバージョンでしか設定されない）。
  if (env['WT_SESSION']) return true; // Windows Terminal （Windows Terminal の検出）
  if (env['KITTY_WINDOW_ID'] || env['TERM'] === 'xterm-kitty') return true;
  if (env['DOMTERM']) return true;
  if (env['GHOSTTY_RESOURCES_DIR'] || env['TERM'] === 'xterm-ghostty') {
    return true;
  }
  // Konsole sets KONSOLE_VERSION on every session as a packed integer
  // (e.g. 21.04 → 210400, 23.08.5 → 230805). OSC 8 support landed in
  // Konsole 21.04, so version-gate against `>= 210400` and let older
  // releases fall through to the final `return false` so we don't emit
  // escapes on a host that won't render them.
  // Konsole はすべてのセッションで KONSOLE_VERSION を詰めた整数として設定する
  // （例: 21.04 → 210400、23.08.5 → 230805）。OSC 8 対応は Konsole 21.04 からなので `>= 210400` で判定し、
  // 古いリリースは最後の `return false` まで落として、描画できない端末にエスケープを出さないようにする。
  if (env['KONSOLE_VERSION']) {
    const konsoleVersion = parseInt(env['KONSOLE_VERSION'], 10);
    if (Number.isFinite(konsoleVersion) && konsoleVersion >= 210400) {
      return true;
    }
  }
  // Alacritty ≥ 0.11 supports OSC 8. Identify it via TERM=alacritty (set
  // when the alacritty terminfo is installed) or the ALACRITTY_LOG /
  // ALACRITTY_WINDOW_ID env vars that Alacritty 0.12+ sets unconditionally.
  // Note: on hosts without alacritty terminfo Alacritty falls back to
  // TERM=xterm-256color and the TERM heuristic alone won't fire — the
  // env-var fallbacks catch those cases.
  // Alacritty ≥ 0.11 は OSC 8 に対応。TERM=alacritty（alacritty の terminfo がインストールされていると設定される）か、
  // Alacritty 0.12+ が無条件に設定する ALACRITTY_LOG / ALACRITTY_WINDOW_ID 環境変数で識別する。
  // 注意: alacritty の terminfo が無いホストでは Alacritty は TERM=xterm-256color にフォールバックし、
  // TERM の判定だけでは検出できない。その場合は環境変数によるフォールバックで拾う。
  if (
    env['TERM'] === 'alacritty' ||
    env['ALACRITTY_LOG'] !== undefined ||
    env['ALACRITTY_WINDOW_ID'] !== undefined ||
    env['ALACRITTY_SOCKET'] !== undefined
  ) {
    return true;
  }
  // JetBrains IDEs set TERMINAL_EMULATOR on their integrated terminal; the
  // JediTerm backend has supported OSC 8 since 2022.3.
  // JetBrains IDE は統合ターミナルで TERMINAL_EMULATOR を設定する。JediTerm バックエンドは
  // 2022.3 から OSC 8 に対応している。
  if (env['TERMINAL_EMULATOR'] === 'JetBrains-JediTerm') return true;

  // 【補足】TERM_PROGRAM（端末アプリ名）と TERM_PROGRAM_VERSION でバージョン判定する。
  if (env['TERM_PROGRAM']) {
    const version = parseVersion(env['TERM_PROGRAM_VERSION']);
    switch (env['TERM_PROGRAM']) {
      case 'iTerm.app':
        if (version.major === 3) return version.minor >= 1;
        return version.major > 3;
      case 'WezTerm':
        return version.major >= 20200620;
      case 'vscode':
        return (
          version.major > 1 || (version.major === 1 && version.minor >= 72)
        );
      case 'ghostty':
        return true;
      case 'mintty':
        // mintty added OSC 8 in 3.1, hardened in 3.3. Older builds (still
        // bundled with some Git-for-Windows distros and developer
        // environments like Laragon) print the raw `\x1b]8;;url\x07`
        // bytes as visible garbage instead of silently ignoring them,
        // so gate on TERM_PROGRAM_VERSION. mintty has set
        // TERM_PROGRAM_VERSION since 2.7 (2017), so a missing version
        // means a very old build — refuse rather than guess.
        // mintty は 3.1 で OSC 8 を追加し、3.3 で堅牢化した。古いビルド（一部の Git for Windows 配布や
        // Laragon のような開発環境にまだ同梱されている）は、生の `\x1b]8;;url\x07` バイトを黙って無視せず
        // 目に見えるゴミとして表示するので、TERM_PROGRAM_VERSION で判定する。mintty は 2.7（2017 年）から
        // TERM_PROGRAM_VERSION を設定しているので、バージョンが無ければ非常に古いビルドとみなし、推測せず拒否する。
        if (!env['TERM_PROGRAM_VERSION']) return false;
        return version.major > 3 || (version.major === 3 && version.minor >= 3);
      // Warp (TERM_PROGRAM=WarpTerminal) does NOT yet support OSC 8 — its
      // rendering engine ignores the envelope and prints visible garbage,
      // so we deliberately fall through to the legacy `label (url)` path.
      // Re-enable when Warp ships OSC 8 support.
      //
      // Hyper exposes OSC 8 in recent versions but plugin chains have a
      // history of breaking escape passthrough — gate on FORCE_HYPERLINK
      // so users who know their setup works can opt in explicitly.
      // Warp（TERM_PROGRAM=WarpTerminal）はまだ OSC 8 に対応していない。描画エンジンが包みを無視して
      // ゴミを表示するので、意図的に従来の `label (url)` 表示経路へ落とす。Warp が OSC 8 に対応したら再有効化する。
      //
      // Hyper は最近のバージョンで OSC 8 を公開しているが、プラグインの連鎖がエスケープの素通しを
      // 壊してきた経緯がある。FORCE_HYPERLINK で判定し、自分の環境で動くと分かっているユーザーが
      // 明示的に有効化できるようにする。
      default:
        break;
    }
  }

  if (env['VTE_VERSION']) {
    // VTE 0.50.0 advertises OSC 8 but segfaults when it actually fires.
    // Compare against the parsed version so the packed form (`'5000'`) is
    // recognized too — the raw string compare against `'0.50.0'` would miss
    // it and let the segfault through.
    // VTE 0.50.0 は OSC 8 対応を表明しているが、実際に使うとセグメンテーション違反を起こす。
    // 詰めた形式（`'5000'`）も認識できるよう解析済みバージョンで比較する。生の文字列を `'0.50.0'` と
    // 比較すると見逃してセグフォルトを通してしまう。
    const version = parseVersion(env['VTE_VERSION']);
    if (version.major === 0 && version.minor === 50 && version.patch === 0) {
      return false;
    }
    if (version.major > 0 || version.minor >= 50) return true;
    return false;
  }

  // Legacy Windows console (cmd.exe, conhost) — no OSC support outside WT.
  // 旧来の Windows コンソール（cmd.exe、conhost）。Windows Terminal 以外では OSC 非対応。
  if (process.platform === 'win32') return false;

  return false;
}

/**
 * Every env var `supportsHyperlinks()` reads. Test files clear these in
 * `beforeEach` so a developer's iTerm2 session doesn't leak into snapshot
 * output. Exported so tests stay in lockstep with the detector.
 *
 * 日本語
 * `supportsHyperlinks()` が読むすべての環境変数。テストファイルは `beforeEach` でこれらを消去し、
 * 開発者の iTerm2 セッションがスナップショット出力に漏れないようにする。テストが判定関数と
 * ずれないようエクスポートしている。
 * 【補足】判定関数に新しい環境変数を追加したら、ここにも追加する必要がある。
 */
export const HYPERLINK_ENV_KEYS = [
  'NO_COLOR',
  'FORCE_COLOR',
  'CI',
  'TMUX',
  'STY',
  'TERM_PROGRAM',
  'TERM_PROGRAM_VERSION',
  'WT_SESSION',
  'KITTY_WINDOW_ID',
  'VTE_VERSION',
  'DOMTERM',
  'GHOSTTY_RESOURCES_DIR',
  'KONSOLE_VERSION',
  'TERMINAL_EMULATOR',
  'ALACRITTY_LOG',
  'ALACRITTY_WINDOW_ID',
  'ALACRITTY_SOCKET',
  'TERM',
  'TEAMCITY_VERSION',
  'FORCE_HYPERLINK',
  'QWEN_DISABLE_HYPERLINKS',
] as const;
