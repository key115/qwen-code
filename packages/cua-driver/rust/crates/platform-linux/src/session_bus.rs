//! Session D-Bus address auto-discovery for out-of-session daemons.
//!
//! AT-SPI is reached entirely over the **session** bus (see [`crate::a11y`] and
//! [`crate::atspi`]): the accessibility-bus launcher, every toolkit's AT-SPI
//! bridge, and `EditableText.insertText` all connect via
//! `zbus::Connection::session()`, which resolves the bus from
//! `DBUS_SESSION_BUS_ADDRESS`.
//!
//! When the daemon is started *inside* the desktop session that variable is
//! already exported. But when it is started **outside** it — a container
//! entrypoint, a headless box, `runuser`/`su` into the desktop user, or a
//! systemd *system* unit — `DBUS_SESSION_BUS_ADDRESS` is unset. Then
//! `Connection::session()` has nothing to connect to, the AT-SPI registry walk
//! comes back empty, and `get_window_state` reports every window as having no
//! elements. This is the single most common reason AT-SPI "silently does
//! nothing" on Linux, and it is exactly the failure seen driving cua-driver in
//! the XFCE-in-a-container test rig (the VNC session runs an ad-hoc bus whose
//! address only that session's processes know).
//!
//! [`ensure_session_bus_discovered`] recovers the address the same way
//! [`crate::xauth`] recovers the X11 auth cookie: it prefers the standard
//! systemd user-bus socket at `/run/user/<uid>/bus`, and otherwise reads
//! `DBUS_SESSION_BUS_ADDRESS` out of a running desktop-session process's
//! `/proc/<pid>/environ`, exporting it before the first session-bus connect.
//! It is a no-op when the variable is already set and runs at most once.
//!
//! セッション外で起動したデーモン用に、セッション D-Bus のアドレスを自動検出する。
//!
//! AT-SPI との通信にはすべて**セッションバス**を使う（[`crate::a11y`] と [`crate::atspi`] を
//! 参照）。アクセシビリティーバスのランチャー、各ツールキットの AT-SPI ブリッジ、
//! `EditableText.insertText` はいずれも `zbus::Connection::session()` で
//! 接続し、バスは `DBUS_SESSION_BUS_ADDRESS` から特定する。
//!
//! デーモンをデスクトップセッションの*内側*で起動した場合、この環境変数は既に設定されている。
//! しかしセッションの**外側**（コンテナのエントリーポイント、画面のないマシン、`runuser`/`su` で
//! デスクトップのユーザーに切り替えた場合、systemd の*システム*ユニット）で起動すると、
//! `DBUS_SESSION_BUS_ADDRESS` は未設定になる。すると `Connection::session()` は接続先がなく、
//! AT-SPI のレジストリ探索は空で返り、`get_window_state` はすべてのウィンドウに要素がないと報告する。
//! これが Linux で AT-SPI が「何も言わずに何もしない」最も多い原因であり、コンテナ内 XFCE の
//! テスト環境で cua-driver を動かしたときに実際に起きた失敗でもある（VNC セッションは独自のバスを
//! 起動し、そのアドレスはそのセッションのプロセスしか知らない）。
//!
//! [`ensure_session_bus_discovered`] は、[`crate::xauth`] が X11 の認証クッキーを見つけるのと同じ方法で
//! アドレスを復元する。systemd の標準ユーザーバスのソケット `/run/user/<uid>/bus` を優先し、
//! 無ければ実行中のデスクトップセッションのプロセスの `/proc/<pid>/environ` から
//! `DBUS_SESSION_BUS_ADDRESS` を読み取り、最初のセッションバス接続の前に環境変数として設定する。
//! 変数が既に設定済みなら何もせず、実行は最大 1 回だけ。

// 【補足】このファイルの役割: 上記のとおり、D-Bus セッションバスのアドレスを自動検出して環境変数に設定する。
// 呼び出し元は `crates/cua-driver-sdk/src/runtime.rs` の `configure_linux_runtime()`
// （`platform_linux::session_bus::ensure_session_bus_discovered()`）。ここで設定した値は、
// 後で `atspi`/`a11y` モジュールが `zbus::Connection::session()` で接続するときに使われる。
// D-Bus はデスクトップアプリ間のプロセス間通信（IPC）の仕組みで、AT-SPI（アクセシビリティ API）もその上で動く。

use std::sync::OnceLock;

// 【補足】検出処理を 1 回だけ実行するためのフラグ（値は持たず「初期化済みか」だけを表す）。
static DONE: OnceLock<()> = OnceLock::new();

/// `comm` names (15-char-truncated by the kernel) of long-lived desktop-session
/// leaders that carry `DBUS_SESSION_BUS_ADDRESS` in their environment. Matched
/// by prefix in both directions so the truncation (`gnome-session-binary` →
/// `gnome-session-b`, `cinnamon-session` → `cinnamon-sessio`) still hits.
///
/// 環境変数に `DBUS_SESSION_BUS_ADDRESS` を持つ、長時間動き続けるデスクトップセッションの
/// 中心プロセスの `comm` 名（カーネルが 15 文字に切り詰める）。切り詰め
/// （`gnome-session-binary` → `gnome-session-b`、`cinnamon-session` → `cinnamon-sessio`）があっても
/// 一致するよう、どちらが接頭辞でも一致とみなす。
const SESSION_PROCESS_COMMS: &[&str] = &[
    "xfce4-session",
    "xfsettingsd",
    "xfwm4",
    "gnome-session-binary",
    "gnome-shell",
    "mate-session",
    "lxqt-session",
    "cinnamon-session",
    "plasma_session",
    "ksmserver",
    "plasmashell",
    "sway",
    "labwc",
    "dbus-daemon",
];

/// Discover and export `DBUS_SESSION_BUS_ADDRESS` when it is unset, so AT-SPI
/// works even when the daemon was started outside the desktop session
/// (container, headless, `runuser`, systemd system unit). Idempotent (runs once
/// per process) and safe to call eagerly at daemon startup.
///
/// `DBUS_SESSION_BUS_ADDRESS` が未設定なら検出して設定する。これにより、デーモンを
/// デスクトップセッション外（コンテナ、画面なし、`runuser`、systemd のシステムユニット）で起動しても
/// AT-SPI が動く。冪等（プロセスごとに 1 回だけ実行）で、デーモン起動時に先行して呼んでも安全。
pub fn ensure_session_bus_discovered() {
    DONE.get_or_init(|| {
        if std::env::var_os("DBUS_SESSION_BUS_ADDRESS").is_some() {
            return;
        }
        if let Some(address) = discover_session_bus_address() {
            // SAFETY: set early at startup, before any session-bus connect /
            // worker thread reads the environment.
            // 安全性の前提。ワーカースレッドが環境を読む前、
            // かつセッションバスに接続する前の起動初期に設定する。
            // 【補足】環境変数の書き換えはプロセス全体に影響し、他スレッドが同時に読むと競合し得る
            // （新しい Rust では unsafe 扱いになる操作）。そのため起動直後の 1 回に限定している。
            std::env::set_var("DBUS_SESSION_BUS_ADDRESS", &address);
            tracing::info!(
                target: "cua-driver",
                "DBUS_SESSION_BUS_ADDRESS was unset; adopted the desktop session bus at {address} \
                 so AT-SPI works without a session-attached launch"
            );
        } else {
            tracing::debug!(
                target: "cua-driver",
                "DBUS_SESSION_BUS_ADDRESS unset and no session bus found \
                 (no /run/user/<uid>/bus socket, no desktop-session process exposing it); \
                 AT-SPI trees may stay empty — start the daemon inside the desktop session"
            );
        }
    });
}

/// Prefer the standard systemd user-bus socket; fall back to reading the
/// address from a running desktop-session process's environment.
///
/// systemd の標準ユーザーバスのソケットを優先し、無ければ実行中の
/// デスクトップセッションのプロセスの環境変数からアドレスを読み取る。
fn discover_session_bus_address() -> Option<String> {
    let uid = current_uid();
    let standard_socket = format!("/run/user/{uid}/bus");
    if std::path::Path::new(&standard_socket).exists() {
        return Some(format!("unix:path={standard_socket}"));
    }
    discover_from_session_process_environ()
}

/// The daemon's real uid, read from `/proc/self` (no libc dependency). Falls
/// back to 0 if `/proc` is unreadable — the standard-socket probe then just
/// misses and we go to the environ scan.
///
/// デーモンの実 uid を `/proc/self` から読む（libc に依存しない）。`/proc` が読めなければ
/// 0 を返す。その場合は標準ソケットの確認が外れるだけで、environ の走査に進む。
/// 【補足】`/proc/self` ディレクトリの所有者 uid がプロセスの uid になることを利用している。
fn current_uid() -> u32 {
    use std::os::unix::fs::MetadataExt;
    std::fs::metadata("/proc/self")
        .map(|m| m.uid())
        .unwrap_or(0)
}

/// Scan `/proc` for a desktop-session leader and return the
/// `DBUS_SESSION_BUS_ADDRESS` from its environment, if any. Only processes the
/// daemon's uid owns are readable; that is exactly the desktop user's session,
/// which is what we want.
///
/// `/proc` を走査してデスクトップセッションの中心プロセスを探し、その環境変数に
/// `DBUS_SESSION_BUS_ADDRESS` があれば返す。読めるのはデーモンと同じ uid のプロセスだけで、
/// それはまさに目的のデスクトップユーザーのセッションである。
fn discover_from_session_process_environ() -> Option<String> {
    let proc_dir = std::fs::read_dir("/proc").ok()?;
    for entry in proc_dir.flatten() {
        let pid_dir = entry.path();
        let comm = std::fs::read_to_string(pid_dir.join("comm")).unwrap_or_default();
        let comm = comm.trim();
        if comm.is_empty() || !is_session_process(comm) {
            continue;
        }
        // `environ` is NUL-separated KEY=VALUE; unreadable for other-uid procs.
        // `environ` は NUL 区切りの KEY=VALUE。uid が異なるプロセスのものは読めない（読めなければ次へ）。
        let environ = match std::fs::read(pid_dir.join("environ")) {
            Ok(e) => e,
            Err(_) => continue,
        };
        if let Some(address) = dbus_address_from_environ(&environ) {
            return Some(address);
        }
    }
    None
}

/// Extract a non-empty `DBUS_SESSION_BUS_ADDRESS` from a NUL-separated
/// `/proc/<pid>/environ` blob. Split out so the parse is unit-tested without a
/// live process.
///
/// NUL 区切りの `/proc/<pid>/environ` のバイト列から、空でない `DBUS_SESSION_BUS_ADDRESS` を
/// 取り出す。実行中のプロセスなしで解析処理を単体テストできるよう分離している。
fn dbus_address_from_environ(environ: &[u8]) -> Option<String> {
    for kv in environ.split(|&b| b == 0) {
        if let Some(value) = kv.strip_prefix(b"DBUS_SESSION_BUS_ADDRESS=") {
            if let Ok(address) = std::str::from_utf8(value) {
                if !address.is_empty() {
                    return Some(address.to_owned());
                }
            }
        }
    }
    None
}

/// True when `comm` looks like a desktop-session leader, tolerating the
/// kernel's 15-char `comm` truncation in either direction. Empty `comm` never
/// matches (every string "starts with" the empty string, so it must be
/// excluded explicitly).
///
/// `comm` がデスクトップセッションを代表するプロセス名と見なせる場合に真。
/// カーネルが `comm` を15文字に切り詰めることを考慮し、どちらを短い方とする接頭辞でも
/// 認める。空の `comm` はすべての文字列の接頭辞になってしまうので、明示的に除外する。
fn is_session_process(comm: &str) -> bool {
    if comm.is_empty() {
        return false;
    }
    SESSION_PROCESS_COMMS
        .iter()
        .any(|known| known.starts_with(comm) || comm.starts_with(known))
}

// 【補足】プロセス名の照合（切り詰め対応）と environ の解析を、実プロセスに依存せず検証するテスト。
// 誤って空文字列や別キーの値を採用すると、間違ったバスに接続して AT-SPI が空になるため重要。
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_session_leaders_with_comm_truncation() {
        // Full names.
        // 省略されていない名前。
        assert!(is_session_process("xfce4-session"));
        assert!(is_session_process("sway"));
        // Kernel-truncated comm (15 chars).
        // カーネルが15文字に切り詰めた comm。
        assert!(is_session_process("gnome-session-b")); // gnome-session-binary （切り詰め前の正式名）
        assert!(is_session_process("cinnamon-sessio")); // cinnamon-session
                                                        // Non-session processes are ignored.
                                                        // セッションを代表するプロセス以外は無視する。
        assert!(!is_session_process("bash"));
        assert!(!is_session_process("cua-driver"));
        assert!(!is_session_process(""));
    }

    #[test]
    fn standard_socket_address_is_unix_path() {
        // Pure formatting check — the discovery itself is environment-dependent.
        // 書式だけを確認する。実際にアドレスを見つけられるかどうかは環境による。
        let uid = current_uid();
        let socket = format!("/run/user/{uid}/bus");
        assert!(format!("unix:path={socket}").starts_with("unix:path=/run/user/"));
    }

    #[test]
    fn parses_dbus_address_from_environ_blob() {
        // Realistic NUL-separated /proc/<pid>/environ.
        // 実際の /proc/<pid>/environ と同じ NUL 区切りのデータ。
        let environ = b"PATH=/usr/bin\0DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus\0HOME=/home/cua\0";
        assert_eq!(
            dbus_address_from_environ(environ).as_deref(),
            Some("unix:path=/run/user/1000/bus")
        );
        // Not anchored to the first entry, and tolerates a trailing NUL.
        // 最初の項目以外にある場合や、末尾に NUL がある場合も扱う。
        let mid = b"A=1\0DBUS_SESSION_BUS_ADDRESS=unix:abstract=/tmp/dbus-xyz\0";
        assert_eq!(
            dbus_address_from_environ(mid).as_deref(),
            Some("unix:abstract=/tmp/dbus-xyz")
        );
    }

    #[test]
    fn dbus_address_absent_or_empty_is_none() {
        assert_eq!(dbus_address_from_environ(b"PATH=/usr/bin\0HOME=/x\0"), None);
        // Present but empty value must not match (avoids exporting "").
        // 項目があっても値が空なら一致させない。空文字列のエクスポートを避ける。
        assert_eq!(
            dbus_address_from_environ(b"DBUS_SESSION_BUS_ADDRESS=\0"),
            None
        );
        assert_eq!(dbus_address_from_environ(b""), None);
        // A key that merely contains the name as a substring must not match.
        // 名前が別のキーの一部として含まれるだけの場合は、一致させない。
        assert_eq!(
            dbus_address_from_environ(b"OLD_DBUS_SESSION_BUS_ADDRESS=x\0"),
            None
        );
    }
}
