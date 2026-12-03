//! Xwayland `XAUTHORITY` auto-discovery for SSH-driven Wayland sessions.
//!
//! When cua-driver is driven over SSH against a Wayland+Xwayland desktop,
//! `DISPLAY` is typically inherited (e.g. `:0`) but `XAUTHORITY` is not.
//! Xwayland authenticates X11 clients with a per-session MIT cookie passed to
//! it via its own `-auth <file>` argument, which an X11 client cannot guess —
//! so every X11 connect fails with "Authorization required, but no
//! authorization protocol specified" (empty `list_windows`, failing
//! `get_screen_size` / `get_cursor_position`, overlay connect errors). See
//! issue #1926.
//!
//! [`ensure_xauthority_discovered`] recovers the cookie by reading the running
//! Xwayland (or Xorg) process's `-auth` argument out of `/proc` and exporting
//! it as `XAUTHORITY` before the first X11 connect. It is a no-op when
//! `XAUTHORITY` is already set or there is no `DISPLAY`, and runs at most once.
//!
//! 日本語
//! SSH 経由で操作される Wayland セッション向けに、Xwayland の `XAUTHORITY` を自動検出する。
//!
//! cua-driver を SSH 経由で Wayland+Xwayland のデスクトップに対して動かすと、`DISPLAY`
//! （例: `:0`）は通常引き継がれるが、`XAUTHORITY` は引き継がれない。Xwayland は自身の
//! `-auth <file>` 引数で渡されたセッションごとの MIT クッキーで X11 クライアントを認証するが、
//! X11 クライアントはそれを推測できない。その結果、X11 接続がすべて
//! "Authorization required, but no authorization protocol specified" で失敗する
//! （`list_windows` が空、`get_screen_size` / `get_cursor_position` の失敗、オーバーレイの
//! 接続エラーなど）。issue #1926 を参照。
//!
//! [`ensure_xauthority_discovered`] は、動作中の Xwayland（または Xorg）プロセスの `-auth`
//! 引数を `/proc` から読み取り、最初の X11 接続より前に `XAUTHORITY` として export することで
//! クッキーを復元する。`XAUTHORITY` が設定済み、または `DISPLAY` がない場合は何もせず、
//! 実行は最大 1 回だけである。

use std::sync::OnceLock;

// 【補足】このファイルの役割: X11 接続に必要な認証クッキーファイルのパス（XAUTHORITY）を
// 環境変数に自動設定する。
// - 呼び出し元: cua-driver-sdk/src/runtime.rs が起動時に
//   `platform_linux::xauth::ensure_xauthority_discovered()` を呼ぶ。
// - これがないと、SSH 越しに起動したドライバーは X サーバーに接続できず、ウィンドウ一覧や
//   画面サイズ取得などの X11 系ツールがすべて失敗する。

// 【補足】`OnceLock<()>` は「一度だけ初期化される」スレッド安全な入れ物。
// 中身（`()` = 値なし）ではなく「初期化処理を 1 回だけ実行した」という事実を記録する用途で使う
// （Java でいえば static な AtomicBoolean + 同期化に相当）。
static DONE: OnceLock<()> = OnceLock::new();

/// Discover and export `XAUTHORITY` from the running X server's `-auth`
/// argument when it is unset on a session that has a `DISPLAY`. Idempotent
/// (runs once per process) and safe to call eagerly at daemon startup.
///
/// 日本語
/// `DISPLAY` があるのに `XAUTHORITY` が未設定のセッションで、動作中の X サーバーの `-auth`
/// 引数から `XAUTHORITY` を検出して export する。冪等（idempotent: プロセスごとに 1 回だけ
/// 実行）で、デーモン起動時に先回りして呼んでも安全。
pub fn ensure_xauthority_discovered() {
    DONE.get_or_init(|| {
        // Already have an explicit cookie, or no X11 DISPLAY to authenticate
        // against — nothing to do.
        // 明示的に指定されたクッキーがすでにあるか、
        // 認証先の X11 DISPLAY が存在しないため、行う処理はない。
        if std::env::var_os("XAUTHORITY").is_some() {
            return;
        }
        if std::env::var_os("DISPLAY").is_none() {
            return;
        }
        if let Some(auth) = discover_xauth_from_proc() {
            // SAFETY: set early at startup, before any X11 connect / worker
            // thread reads the environment.
            // 安全性の前提。X11 への接続やワーカースレッドによる
            // 環境変数の読み取りよりも前の、起動直後に設定する。
            std::env::set_var("XAUTHORITY", &auth);
            tracing::info!(
                target: "cua-driver",
                "XAUTHORITY was unset; adopted the running X server's auth cookie at {auth} (#1926)"
            );
        } else {
            tracing::debug!(
                target: "cua-driver",
                "XAUTHORITY unset and no X server -auth cookie found in /proc; \
                 X11 connects may fail with 'Authorization required' (#1926)"
            );
        }
    });
}

/// Scan `/proc` for an X server process (`Xwayland`, `Xorg`, or `X`) and return
/// the existing file named by its `-auth <file>` argument, if any.
///
/// 日本語
/// `/proc` から X サーバープロセス（`Xwayland`、`Xorg`、`X`）を探し、その `-auth <file>`
/// 引数が指すファイルが実在すればそのパスを返す。
///
/// 【補足】`/proc/<pid>/comm` でプロセス名を判定し、`/proc/<pid>/cmdline`（引数が NUL 区切りで
/// 並んだバイト列）から `-auth` の次の引数を取り出す。`windows(2)` は隣り合う 2 要素ずつの
/// スライスを順に返すイテレーターで、例えば `[a, -auth, /run/x.auth]` なら
/// `[a,-auth]`、`[-auth,/run/x.auth]` の順に見る。
fn discover_xauth_from_proc() -> Option<String> {
    let proc_dir = std::fs::read_dir("/proc").ok()?;
    for entry in proc_dir.flatten() {
        let pid_dir = entry.path();
        // `comm` is the (possibly truncated) executable name + trailing newline.
        // `comm` は実行ファイル名と末尾の改行からなる。
        // ファイル名は途中で切り詰められている場合がある。
        let comm = std::fs::read_to_string(pid_dir.join("comm")).unwrap_or_default();
        match comm.trim() {
            "Xwayland" | "Xorg" | "X" => {}
            _ => continue,
        }
        // `cmdline` is NUL-separated argv. Find `-auth` and take the next arg.
        // `cmdline` は NUL 区切りの argv。`-auth` を探し、その次の引数を取り出す。
        let cmdline = match std::fs::read(pid_dir.join("cmdline")) {
            Ok(c) => c,
            Err(_) => continue,
        };
        let args: Vec<&[u8]> = cmdline.split(|&b| b == 0).collect();
        for pair in args.windows(2) {
            if pair[0] == b"-auth" {
                if let Ok(path) = std::str::from_utf8(pair[1]) {
                    if !path.is_empty() && std::path::Path::new(path).exists() {
                        return Some(path.to_owned());
                    }
                }
            }
        }
    }
    None
}
