//! `qwen-cua-driver doctor` — environment + install diagnostic probes.
//!
//! The doctor subcommand runs a battery of platform-aware probes and emits
//! a structured report (plain text by default, JSON via `--json`). Each probe
//! produces one line tagged `[ok]`, `[warn]`, or `[err]` so the output is
//! grep-friendly without losing detail.
//!
//! Exit code: `0` when every probe is `[ok]` or `[warn]`. Non-zero only when
//! at least one `[err]` probe failed — e.g. the binary cannot read its own
//! install dir. Warnings (e.g. running outside an interactive desktop on
//! Windows) do not fail because they are sometimes the expected state (CI
//! invocations of `doctor` to render the report).
//!
//! ## Probe categories
//!
//! - **Cross-platform**: version + arch, install layout, home dir,
//!   telemetry state.
//! - **Windows**: interactive desktop session detection (Session 0 warning),
//!   UI Automation COM availability, top-level window enumeration count.
//! - **Linux**: `DISPLAY` presence, X11 connection
//!   reachability, AT-SPI bus availability hint.
//! - **macOS**: existing legacy-cleanup steps (LaunchAgent plist + update
//!   script), plus a hint to run `qwen-cua-driver diagnose` for a full
//!   TCC / cdhash / install layout dump.
//!
//! `qwen-cua-driver doctor` は環境とインストール状態を診断する。
//!
//! doctor サブコマンドはプラットフォームに応じて複数の診断を行い、
//! 構造化したレポートを出力する。既定はプレーンテキストで、`--json` を
//! 指定すると JSON になる。各診断は `[ok]`、`[warn]`、`[err]` のいずれかを
//! 付けて1行ずつ表示するので、詳細を残しながら grep で検索しやすい。
//!
//! すべての診断が `[ok]` または `[warn]` なら終了コードは `0`。一つ以上の診断が `[err]` で
//! 失敗したときだけ非ゼロになる。たとえば、バイナリが自身のインストール先を読めない場合が
//! 該当する。Windows で対話型デスクトップ以外から起動した場合のような警告では失敗にしない。
//! CI で `doctor` を実行してレポートを得る場合など、これが意図した状態のこともある。
//!
//! 診断項目の分類。
//!
//! 全プラットフォーム共通で、バージョン、アーキテクチャ、
//! インストール構成、ホームディレクトリ、テレメトリの状態を確認する。
//! Windows では、対話型デスクトップセッションの検出（セッション 0 なら警告）、
//! UI Automation の COM の利用可否、列挙したトップレベルウィンドウの数を確認する。
//! Linux では `DISPLAY` の有無、X11 への接続可否、
//! AT-SPI バスが利用できるかどうかの手がかりを確認する。
//! macOS では従来のクリーンアップ（LaunchAgent の plist と更新スクリプト）を行い、TCC、
//! cdhash、インストール構成の詳細をすべて表示する `qwen-cua-driver diagnose` を案内する。

// 【補足】このファイルの役割: `qwen-cua-driver doctor` サブコマンドの診断ロジック。
// - 呼び出し元: cli.rs の run_doctor_cmd() が `crate::doctor::run()` を呼び、返された Report を
//   to_text() または to_json()（--json 指定時）で表示し、has_errors() で終了コードを決める。
// - データ構造: Probe（1 件の診断結果: ラベル・判定・要約・詳細）を Report に積み上げるだけの単純な構成。
// - プラットフォーム別の診断は `append_platform_probes` を OS ごとに `#[cfg(target_os = ...)]` で
//   別実装している（同名関数がビルド対象 OS に応じて 1 つだけコンパイルされる）。
// 「AI エージェントがウィンドウ操作できない」といった問題の原因（セッション 0、X11 未接続など）を
// 利用者が自分で切り分けられるようにするためのもの。

use std::path::PathBuf;

/// Probe outcome.
///
/// 診断の判定。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Status {
    Ok,
    Warn,
    Err,
}

impl Status {
    // 【補足】表示・JSON 用の短い文字列。テキスト表示では `[ok  ]` のように 4 文字幅で揃えて出す。
    fn tag(self) -> &'static str {
        match self {
            Status::Ok => "ok",
            Status::Warn => "warn",
            Status::Err => "err",
        }
    }
}

/// One probe result.
///
/// 一つの診断結果。
#[derive(Debug, Clone)]
pub struct Probe {
    /// Short stable label (e.g. `"binary"`, `"home dir"`).
    ///
    /// `"binary"` や `"home dir"` など、短く安定したラベル。
    pub label: String,
    pub status: Status,
    /// One-line summary printed next to the tag.
    ///
    /// 判定のタグの横に表示する、1行の要約。
    pub message: String,
    /// Optional multi-line detail (continuation lines indented under the
    /// summary in text mode, separate JSON field in `--json` mode).
    ///
    /// 任意の複数行の詳細。テキスト表示では要約の下にインデントし、
    /// `--json` モードでは JSON の別フィールドに入れる。
    pub detail: Option<String>,
}

// 【補足】判定ごとのコンストラクター（ok / warn / err）と、詳細を追加する with_detail。
// `impl Into<String>` は「String に変換できる型なら何でも受け取る」引数型で、&str も String も渡せる。
// with_detail は self を受け取って返すビルダー形式なので `Probe::warn(...).with_detail(...)` と連結できる。
impl Probe {
    pub fn ok(label: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            label: label.into(),
            status: Status::Ok,
            message: message.into(),
            detail: None,
        }
    }
    pub fn warn(label: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            label: label.into(),
            status: Status::Warn,
            message: message.into(),
            detail: None,
        }
    }
    pub fn err(label: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            label: label.into(),
            status: Status::Err,
            message: message.into(),
            detail: None,
        }
    }
    pub fn with_detail(mut self, detail: impl Into<String>) -> Self {
        self.detail = Some(detail.into());
        self
    }
}

/// Aggregated probe results for one `doctor` run.
///
/// `doctor` の1回の実行で得られた診断結果をまとめたもの。
#[derive(Debug, Clone, Default)]
pub struct Report {
    pub probes: Vec<Probe>,
}

impl Report {
    pub fn push(&mut self, probe: Probe) {
        self.probes.push(probe);
    }

    /// True iff at least one probe is `Status::Err`. Drives the process
    /// exit code — warnings never fail the run.
    ///
    /// 一つ以上の診断が `Status::Err` の場合に限り真となる。
    /// これでプロセスの終了コードを決める。警告だけで失敗にはしない。
    pub fn has_errors(&self) -> bool {
        self.probes.iter().any(|p| p.status == Status::Err)
    }

    /// Plain-text rendering. Each probe is one summary line; multi-line
    /// `detail` blocks are indented underneath.
    ///
    /// プレーンテキスト形式で表示する。各診断の要約は
    /// 1行で、複数行の `detail` はその下にインデントする。
    pub fn to_text(&self) -> String {
        let mut out = String::new();
        for probe in &self.probes {
            out.push_str(&format!(
                "[{tag:<4}] {label}: {msg}\n",
                tag = probe.status.tag(),
                label = probe.label,
                msg = probe.message,
            ));
            if let Some(detail) = &probe.detail {
                for line in detail.lines() {
                    out.push_str("         ");
                    out.push_str(line);
                    out.push('\n');
                }
            }
        }
        out
    }

    /// JSON rendering: `{ "probes": [...], "ok": bool }`. Each probe is
    /// `{ "label", "status", "message", "detail" }`.
    ///
    /// 日本語
    /// JSON 形式で出力する: `{ "probes": [...], "ok": bool }`。各診断は
    /// `{ "label", "status", "message", "detail" }` の形になる（detail は存在する場合のみ）。
    /// 【補足】"ok" は has_errors() の否定で、スクリプトや CI が結果全体の成否を判定するのに使う。
    pub fn to_json(&self) -> serde_json::Value {
        let probes: Vec<serde_json::Value> = self
            .probes
            .iter()
            .map(|p| {
                let mut obj = serde_json::Map::new();
                obj.insert("label".into(), serde_json::Value::String(p.label.clone()));
                obj.insert(
                    "status".into(),
                    serde_json::Value::String(p.status.tag().into()),
                );
                obj.insert(
                    "message".into(),
                    serde_json::Value::String(p.message.clone()),
                );
                if let Some(d) = &p.detail {
                    obj.insert("detail".into(), serde_json::Value::String(d.clone()));
                }
                serde_json::Value::Object(obj)
            })
            .collect();
        serde_json::json!({
            "ok": !self.has_errors(),
            "probes": probes,
        })
    }
}

// ── Cross-platform probes ─────────────────────────────────────────────────
// 全プラットフォーム共通の診断。

/// Probe: version + target triple — the same string `qwen-cua-driver --version`
/// returns, plus the build-time target so the user can sanity-check arch.
///
/// バージョンとターゲットトリプルを確認する。`qwen-cua-driver --version` の出力と
/// 同じ文字列にビルド時のターゲットを添え、利用者がアーキテクチャを確認できるようにする。
fn probe_version() -> Probe {
    let version = env!("CARGO_PKG_VERSION");
    let target = build_target_triple();
    Probe::ok("binary", format!("qwen-cua-driver {version} ({target})"))
}

/// Build-time target triple. We don't have a `built` crate dependency, so
/// we synthesise `<arch>-<os>` which is enough to disambiguate the host
/// without adding a new transitive dep.
///
/// ビルド時のターゲットトリプル。`built` クレートには依存していないため、`<arch>-<os>`
/// という形式を組み立てる。推移的な依存を増やさずホストを区別するにはこれで十分である。
fn build_target_triple() -> String {
    format!("{}-{}", std::env::consts::ARCH, std::env::consts::OS)
}

/// Probe: where the binary lives on disk. Resolves symlinks (e.g. the
/// `~/.local/bin/qwen-cua-driver -> packages/current/cua-driver` chain) so the
/// user sees the actual versioned release dir.
///
/// ディスク上のバイナリの場所を確認する。
/// `~/.local/bin/qwen-cua-driver -> packages/current/cua-driver` のようなシンボリックリンクを
/// たどり、実際に使っているバージョン別のリリースディレクトリを表示する。
fn probe_install_layout() -> Probe {
    let exe = std::env::current_exe();
    match exe {
        Err(e) => Probe::err("install dir", format!("could not resolve current_exe: {e}")),
        Ok(path) => {
            let canonical = std::fs::canonicalize(&path).unwrap_or_else(|_| path.clone());
            let mut detail = String::new();
            if path != canonical {
                detail.push_str(&format!("argv exe:  {}\n", path.display()));
                detail.push_str(&format!("resolved:  {}", canonical.display()));
            } else {
                detail.push_str(&format!("path: {}", canonical.display()));
            }
            Probe::ok("install dir", canonical.display().to_string()).with_detail(detail)
        }
    }
}

/// Probe: package-home directory (`~/.cua-driver`) — counts cached
/// release dirs so the user can sanity-check
/// `CUA_DRIVER_RS_KEEP_VERSIONS` is doing the right thing. Renamed from
/// `.cua-driver-rs/` in v0.2.16 to match the install-path rename (PR #1644).
///
/// パッケージのホームディレクトリ（`~/.cua-driver`）を調べる。キャッシュされた
/// リリースディレクトリを数え、利用者が `CUA_DRIVER_RS_KEEP_VERSIONS` の
/// 効果を確かめられるようにする。インストール先の改名に合わせ、
/// v0.2.16 で `.cua-driver-rs/` から改名した（PR #1644）。
fn probe_home_dir() -> Probe {
    let home = match home_dir() {
        Some(h) => h,
        None => return Probe::warn("home dir", "neither HOME nor USERPROFILE set"),
    };
    let cua_home = home.join(crate::bundle::user_home_subdirectory());
    if !cua_home.exists() {
        return Probe::warn(
            "home dir",
            format!(
                "{} does not exist yet (created on first run)",
                cua_home.display()
            ),
        );
    }
    let releases = cua_home.join("packages").join("releases");
    // Only count subdirectories — bare files inside `releases/` (stray
    // download artifacts, lock files, .DS_Store) are not actual cached
    // versions and shouldn't inflate the "release dir(s) cached" metric.
    // 数えるのはサブディレクトリだけ。`releases/` 直下に残ったダウンロードの
    // 残骸、ロックファイル、.DS_Store などのファイルはキャッシュ済み
    // バージョンではないため、「release dir(s) cached」の件数に含めない。
    let release_count = std::fs::read_dir(&releases)
        .map(|entries| {
            entries
                .filter_map(Result::ok)
                .filter(|entry| entry.metadata().map(|m| m.is_dir()).unwrap_or(false))
                .count()
        })
        .unwrap_or(0);
    Probe::ok(
        "home dir",
        format!(
            "{} ({release_count} release dir{} cached)",
            cua_home.display(),
            if release_count == 1 { "" } else { "s" },
        ),
    )
}

/// Probe the same effective persisted/environment state as `telemetry status`.
///
/// `telemetry status` と同じ方法で、永続化された
/// 設定と環境変数を反映した実効状態を調べる。
// 【補足】テレメトリ（利用統計の送信）が有効か無効か、その設定の出どころ（環境変数・設定ファイル等）を表示する。
fn probe_telemetry() -> Probe {
    let status = crate::telemetry::status();
    if status.enabled {
        let identity = if status.installation_id_present {
            "install-id present"
        } else {
            "install-id not yet generated"
        };
        Probe::ok(
            "telemetry",
            format!("enabled via {} ({identity})", status.source),
        )
    } else {
        Probe::ok(
            "telemetry",
            format!("disabled via {} (installation ID retained)", status.source),
        )
    }
}

/// `$HOME` on Unix, `%USERPROFILE%` on Windows.
///
/// Unix では `$HOME`、Windows では `%USERPROFILE%`。
fn home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
}

// ── Platform-specific probe entry-points ──────────────────────────────────
// プラットフォーム別診断のエントリーポイント。

/// Append every platform-specific probe to the report.
///
/// プラットフォーム固有の診断結果をすべてレポートに追加する。
#[cfg(target_os = "windows")]
fn append_platform_probes(report: &mut Report) {
    use platform_windows::diagnostics as diag;

    // Interactive desktop session probe — the critical Windows check. SSH
    // (and most service contexts) land processes in Session 0 with no
    // attached WindowStation+Desktop, which silently breaks every
    // window-driving tool. Surface the misconfiguration directly so users
    // don't waste hours debugging tools that are working as designed.
    // 対話型デスクトップの有無を確認する、Windows で特に重要な診断。SSH や大半のサービスから
    // 起動したプロセスは、WindowStation と Desktop が割り当てられていないセッション 0 で動く。
    // その場合、すべてのウィンドウ操作ツールが明確なエラーもなく動作しなくなる。設定の問題を
    // 直接知らせ、設計どおりに動いているツールの調査に利用者が何時間も費やすのを避ける。
    let desktop = diag::desktop_state();
    let in_session_0 = match desktop.session_id {
        Some(0) => {
            report.push(
                Probe::warn(
                    "interactive session",
                    "running in Session 0 (services); window-driving tools (list_windows, click, type_text, screenshot, get_window_state) will return empty results — these APIs need an attached interactive desktop.",
                )
                .with_detail(
                    "re-run qwen-cua-driver from an interactive logon (RDP, console, or a scheduled task in the user's session) for the GUI tools to function.",
                ),
            );
            true
        }
        Some(sid) => {
            if desktop.has_foreground_window() {
                report.push(Probe::ok(
                    "interactive session",
                    format!(
                        "session {sid} has an attached interactive desktop ({})",
                        desktop.summary()
                    ),
                ));
            } else if desktop.input_desktop_is_default() {
                report.push(
                    Probe::warn(
                        "interactive session",
                        format!(
                            "session {sid}: Default input desktop is reachable but no window is foreground ({})",
                            desktop.summary()
                        ),
                    )
                    .with_detail(
                        "GUI tests can seed foreground by launching their focus sentinel; unattended runners should still validate that the sentinel becomes foreground.",
                    ),
                );
            } else {
                report.push(
                    Probe::warn(
                        "interactive session",
                        format!(
                            "session {sid}: input desktop is not the user Default desktop ({})",
                            desktop.summary()
                        ),
                    )
                    .with_detail(
                        "this usually means the RDP/console session is locked or disconnected; reconnect, use tscon-to-console, or boot the disposable GUI VM with an unlocked console session.",
                    ),
                );
            }
            false
        }
        None => {
            report.push(Probe::warn(
                "interactive session",
                format!(
                    "ProcessIdToSessionId failed — cannot determine session id ({})",
                    desktop.summary()
                ),
            ));
            false
        }
    };

    // COM / UI Automation availability.
    // COM と UI Automation が利用できるか確認する。
    match diag::ui_automation_available() {
        Ok(()) => report.push(Probe::ok(
            "UI Automation",
            "CoCreateInstance(CUIAutomation) succeeded",
        )),
        Err(e) => report.push(Probe::err(
            "UI Automation",
            format!("CoCreateInstance(CUIAutomation) failed: {e}"),
        )),
    }

    // EnumWindows count — cross-check the session probe. When Session 0
    // is in play, this almost always reports zero visible windows, which
    // reinforces the warning above instead of looking like a separate bug.
    // EnumWindows の件数でセッションの診断結果を照合する。セッション 0 では通常、表示中の
    // ウィンドウが0件となる。別の不具合に見せず、先の警告を裏付ける結果として示す。
    let visible = platform_windows::win32::list_windows(None).len();
    let probe = Probe::ok(
        "EnumWindows visible",
        format!("{visible} window{}", if visible == 1 { "" } else { "s" }),
    );
    let probe = if visible == 0 && in_session_0 {
        probe.with_detail(
            "consistent with the Session 0 warning above — EnumWindows is scoped to the calling session's desktop.",
        )
    } else {
        probe
    };
    report.push(probe);
}

/// Run `gdbus introspect` against the AT-SPI accessibility bus and report
/// whether it returned success within `timeout`. Any of: spawn failure,
/// timeout elapsed, non-zero exit — all collapse to `false` (the caller
/// only cares about reachability, not the failure mode).
///
/// Kept separate from `append_platform_probes` so it's straightforward to
/// unit-test the timeout path without invoking the full doctor run.
///
/// AT-SPI アクセシビリティバスに対し `gdbus introspect` を実行し、`timeout` 以内に
/// 成功したかを報告する。起動失敗、タイムアウト、非ゼロ終了はいずれも `false` にまとめる。
/// 呼び出し元が必要とするのは障害の種類ではなく、バスに到達できるかどうかである。
///
/// doctor 全体を実行せず、タイムアウト時の経路を
/// 単体テストできるよう、`append_platform_probes` から分けている。
#[cfg(target_os = "linux")]
fn probe_at_spi_bus_via_gdbus(timeout: std::time::Duration) -> bool {
    use std::process::{Command, Stdio};

    let mut child = match Command::new("gdbus")
        .args([
            "introspect",
            "--session",
            "--dest",
            "org.a11y.Bus",
            "--object-path",
            "/org/a11y/bus",
        ])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
    {
        Ok(c) => c,
        Err(_) => return false,
    };
    match wait_for_child(&mut child, timeout) {
        Ok(Some(status)) => status.success(),
        Ok(None) | Err(_) => {
            // Timed out or failed — kill the stuck child so we don't leave a
            // gdbus process hanging around after `doctor` exits.
            // タイムアウトまたは失敗時には、`doctor` の終了後も gdbus プロセスが
            // 残らないよう、応答しない子プロセスを終了させる。
            let _ = child.kill();
            let _ = child.wait();
            false
        }
    }
}

// 【補足】子プロセスの終了をタイムアウト付きで待つ。標準ライブラリの wait() には期限が無いため、
// try_wait()（終了していなければ即 None を返す非ブロッキング版）を最大 15ms 間隔でポーリングする。
// 戻り値: Ok(Some(status)) = 期限内に終了、Ok(None) = タイムアウト。
#[cfg(target_os = "linux")]
fn wait_for_child(
    child: &mut std::process::Child,
    timeout: std::time::Duration,
) -> std::io::Result<Option<std::process::ExitStatus>> {
    let deadline = std::time::Instant::now() + timeout;
    loop {
        if let Some(status) = child.try_wait()? {
            return Ok(Some(status));
        }

        let Some(remaining) = deadline.checked_duration_since(std::time::Instant::now()) else {
            return Ok(None);
        };
        if remaining.is_zero() {
            return Ok(None);
        }
        std::thread::sleep(remaining.min(std::time::Duration::from_millis(15)));
    }
}

// 【補足】Linux の診断: (1) DISPLAY 環境変数（X11 のみ対応）、(2) X11 でウィンドウを列挙できるか、
// (3) AT-SPI（Linux のアクセシビリティ基盤。ウィンドウ内の UI 要素の取得に必要）のバスに到達できるか。
#[cfg(target_os = "linux")]
fn append_platform_probes(report: &mut Report) {
    let display = std::env::var("DISPLAY").ok().filter(|v| !v.is_empty());
    match display.as_deref() {
        Some(display) => report.push(Probe::ok(
            "display server",
            format!("X11 (DISPLAY={display})"),
        )),
        None => report.push(
            Probe::warn("display server", "only X11 is supported; DISPLAY is unset")
                .with_detail("Set DISPLAY and XAUTHORITY for an X server, including XWayland."),
        ),
    }

    // X11 window enumeration probe. An empty result could mean either an
    // unreachable display or a healthy display with no top-level windows
    // open — `list_windows` doesn't distinguish the two — so the warning
    // hedges instead of asserting a connection failure.
    // X11 のウィンドウ列挙を確認する。結果が空でも、ディスプレイに接続できない場合
    // と、正常だが開いたトップレベルウィンドウがない場合の両方があり、
    // `list_windows` は区別しない。したがって警告文では接続失敗と断定しない。
    match platform_linux::x11::list_windows(None) {
        v if v.is_empty() => report.push(Probe::warn(
            "X11 connection",
            "no top-level windows returned (possible disconnected or inaccessible X11 display)",
        )),
        v => report.push(Probe::ok(
            "X11 connection",
            format!(
                "connected, {} visible top-level window{}",
                v.len(),
                if v.len() == 1 { "" } else { "s" }
            ),
        )),
    }

    // AT-SPI bus probe. We don't link D-Bus directly — instead, check for
    // the AT_SPI_BUS env var which the at-spi daemon advertises when
    // running, and fall back to checking gdbus's view of the
    // org.a11y.Bus name.
    // AT-SPI バスを確認する。D-Bus には直接リンクせず、まず稼働中の at-spi デーモンが公開する
    // 環境変数 AT_SPI_BUS を確認し、なければ gdbus で org.a11y.Bus という名前を確認する。
    let at_spi_env = std::env::var("AT_SPI_BUS").ok().filter(|v| !v.is_empty());
    match at_spi_env {
        Some(addr) => report.push(Probe::ok(
            "AT-SPI",
            format!("bus address present (AT_SPI_BUS={addr})"),
        )),
        None => {
            // Bounded wait — a hung session bus daemon would otherwise
            // block `doctor` indefinitely. 3s is enough for a healthy
            // gdbus introspect to complete (single round-trip on the
            // session bus) and short enough that a stuck bus surfaces
            // as a warning instead of looking like the binary froze.
            // セッションバスのデーモンが応答しないまま `doctor` を無期限に止めないよう、待機時間に
            // 上限を設ける。3秒あれば、正常ならセッションバスを1往復する gdbus introspect が
            // 完了する。バスが停止している場合にも、バイナリのフリーズに見える前に警告を出せる。
            let bus_ok = probe_at_spi_bus_via_gdbus(std::time::Duration::from_secs(3));
            if bus_ok {
                report.push(Probe::ok(
                    "AT-SPI",
                    "org.a11y.Bus reachable via session bus",
                ));
            } else {
                report.push(
                    Probe::warn("AT-SPI", "accessibility bus not reachable")
                        .with_detail(
                            "install at-spi2-core and ensure the user session has D-Bus running for get_window_state to work.",
                        ),
                );
            }
        }
    }
}

// 【補足】macOS の診断: 旧バージョンが残した自動更新用の LaunchAgent（plist）と更新スクリプトがあれば
// 削除する（診断というより掃除を兼ねる）。TCC 権限などの詳しい確認は `diagnose` コマンドに任せる。
#[cfg(target_os = "macos")]
fn append_platform_probes(report: &mut Report) {
    // The legacy cleanup behavior — preserved as opportunistic probes so
    // existing users on stale installs still get the cleanup, but the
    // output is now structured.
    // 従来のクリーンアップは、古いインストール環境でも引き続き実施できるよう、
    // 機会があれば行う診断として残している。結果は構造化して出力する。
    let home = std::env::var("HOME").unwrap_or_else(|_| "/tmp".into());
    let legacy_plist =
        format!("{home}/Library/LaunchAgents/com.qwencode.qwen_cua_driver_updater.plist");
    let legacy_script = "/usr/local/bin/qwen-cua-driver-update";

    if std::path::Path::new(&legacy_plist).exists() {
        let _ = std::process::Command::new("launchctl")
            .args(["unload", &legacy_plist])
            .status();
        match std::fs::remove_file(&legacy_plist) {
            Ok(()) => report.push(Probe::ok(
                "legacy LaunchAgent",
                format!("removed stale {legacy_plist}"),
            )),
            Err(e) => report.push(Probe::warn(
                "legacy LaunchAgent",
                format!("could not remove {legacy_plist}: {e}"),
            )),
        }
    } else {
        report.push(Probe::ok("legacy LaunchAgent", "not present"));
    }

    if std::path::Path::new(legacy_script).exists() {
        match std::fs::remove_file(legacy_script) {
            Ok(()) => report.push(Probe::ok(
                "legacy update script",
                format!("removed stale {legacy_script}"),
            )),
            Err(_) => report.push(
                Probe::warn(
                    "legacy update script",
                    format!("{legacy_script} present and root-owned — remove with `sudo rm -f {legacy_script}`"),
                ),
            ),
        }
    } else {
        report.push(Probe::ok("legacy update script", "not present"));
    }

    report.push(Probe::ok(
        "TCC + cdhash report",
        "for a full bundle / signature / TCC dump, run `qwen-cua-driver diagnose`",
    ));
}

// 【補足】上記 3 OS 以外でもビルドが通るようにするための代替実装（警告を 1 件出すだけ）。
#[cfg(not(any(target_os = "windows", target_os = "linux", target_os = "macos")))]
fn append_platform_probes(report: &mut Report) {
    report.push(Probe::warn(
        "platform",
        format!(
            "no platform-specific probes implemented for {}",
            std::env::consts::OS
        ),
    ));
}

// ── Public entry point ────────────────────────────────────────────────────
// 公開のエントリーポイント。

/// Run every probe and return the aggregated report.
///
/// すべての診断を実行し、まとめたレポートを返す。
pub fn run() -> Report {
    let mut report = Report::default();
    report.push(probe_version());
    report.push(probe_install_layout());
    report.push(probe_home_dir());
    report.push(probe_telemetry());
    append_platform_probes(&mut report);
    report
}

#[cfg(test)]
mod tests {
    use super::*;

    // 【補足】テキスト表示の書式（タグの幅揃え、detail の各行のインデント）を確認する。
    // 出力を grep する利用者やスクリプトのため、書式が崩れないことを保証する。
    #[test]
    fn report_to_text_renders_status_tag_and_message() {
        let mut r = Report::default();
        r.push(Probe::ok("a", "alpha"));
        r.push(Probe::warn("b", "bravo").with_detail("two\nlines"));
        r.push(Probe::err("c", "charlie"));
        let text = r.to_text();
        assert!(text.contains("[ok  ] a: alpha"));
        assert!(text.contains("[warn] b: bravo"));
        assert!(text.contains("         two"));
        assert!(text.contains("         lines"));
        assert!(text.contains("[err ] c: charlie"));
    }

    // 【補足】err が 1 件でもあれば JSON の "ok" が false になること、各診断の status が出力されることを確認する。
    #[test]
    fn report_to_json_marks_ok_false_when_any_error() {
        let mut r = Report::default();
        r.push(Probe::ok("a", "alpha"));
        r.push(Probe::err("b", "bravo"));
        let json = r.to_json();
        assert_eq!(json["ok"], serde_json::Value::Bool(false));
        assert_eq!(json["probes"].as_array().unwrap().len(), 2);
        assert_eq!(json["probes"][1]["status"], "err");
    }

    // 【補足】warn だけなら "ok" は true のままであること（警告で失敗扱いにしない仕様）を確認する。
    #[test]
    fn report_to_json_marks_ok_true_when_only_warnings() {
        let mut r = Report::default();
        r.push(Probe::ok("a", "alpha"));
        r.push(Probe::warn("b", "bravo"));
        let json = r.to_json();
        // Warnings do not fail the run — exit-code-driving flag stays true.
        // 警告だけでは診断を失敗にしない。終了コードを決めるフラグは真のまま。
        assert_eq!(json["ok"], serde_json::Value::Bool(true));
    }

    // 【補足】以下 2 つは wait_for_child のテスト。すぐ終わる `true` コマンドでは終了状態が返り、
    // 5 秒眠る `sleep 5` を 10ms で待つとタイムアウト（None）になることを確認する。後者は後始末で kill する。
    #[cfg(target_os = "linux")]
    #[test]
    fn wait_for_child_reports_exit() {
        let mut child = std::process::Command::new("true").spawn().unwrap();
        let status = wait_for_child(&mut child, std::time::Duration::from_secs(1))
            .unwrap()
            .unwrap();
        assert!(status.success());
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn wait_for_child_times_out() {
        let mut child = std::process::Command::new("sleep")
            .arg("5")
            .spawn()
            .unwrap();
        let status = wait_for_child(&mut child, std::time::Duration::from_millis(10)).unwrap();
        assert!(status.is_none());
        child.kill().unwrap();
        child.wait().unwrap();
    }

    #[test]
    fn cross_platform_probes_always_emit_something() {
        // Smoke test: run the cross-platform probes and confirm they all
        // produced a probe (no silent dropouts).
        // 全プラットフォーム共通の診断を実行するスモークテスト。
        // 結果を出さずに抜けたものがないことを確認する。
        let v = probe_version();
        assert_eq!(v.label, "binary");
        let i = probe_install_layout();
        assert_eq!(i.label, "install dir");
        let h = probe_home_dir();
        assert_eq!(h.label, "home dir");
        let t = probe_telemetry();
        assert_eq!(t.label, "telemetry");
    }

    // 【補足】run() 全体を実行し、共通 4 件 + OS 固有 1 件以上の結果が得られることを確認する。
    #[test]
    fn run_emits_at_least_cross_platform_probes() {
        let report = run();
        // 4 cross-platform + at least 1 platform-specific.
        // 全プラットフォーム共通の診断4件に加え、プラットフォーム固有の診断が1件以上ある。
        assert!(report.probes.len() >= 5, "got {}", report.probes.len());
    }
}
