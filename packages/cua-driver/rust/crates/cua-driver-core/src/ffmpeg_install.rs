//! Best-effort ffmpeg installer for the `install_ffmpeg` tool.
//!
//! The Linux/Windows video-recording backend shells out to the ffmpeg
//! *binary* (macOS records natively via ScreenCaptureKit and needs no
//! ffmpeg). When ffmpeg is absent, `start_recording(record_video: true)`
//! can't produce an mp4. This module detects the platform package manager,
//! reports the exact install command, and — only on explicit confirmation —
//! runs it. We never link ffmpeg; this installs the same user-provided
//! binary the subprocess backend already looks for via `find_ffmpeg`.
//!
//! `install_ffmpeg` ツール向けに、利用可能な方法で ffmpeg をインストールする。
//!
//! Linux／Windows の映像バックエンドは ffmpeg の*実行ファイル*を
//! 起動する（macOS は ScreenCaptureKit で直接録るので不要）。
//! ffmpeg がなければ `start_recording(record_video: true)` で mp4 を
//! 生成できない。ここでは OS のパッケージマネージャーを検出し、
//! 正確なインストールコマンドを提示し、明示的な確認後に限って実行する。
//! ffmpeg はリンクしない。子プロセスのバックエンドが `find_ffmpeg` で
//! 探すものと同じ、利用者が用意する実行ファイルをインストールする。

// 【補足】このファイルの役割: MCP ツール `install_ffmpeg` の下請け。
// - 呼び出し元: crates/cua-driver-core/src/recording_tools.rs の install_ffmpeg ツール。
//   流れは (1) ffmpeg が既にあれば何もしない → (2) install_plan() で実行予定コマンドを作る →
//   (3) confirm=true が無ければコマンドを提示するだけ → (4) confirm=true なら run_install() で実行。
// - 利用者の確認なしに勝手にパッケージを入れないための 2 段階設計になっている。
// - `#[cfg(target_os = "...")]` は Rust の条件付きコンパイル。ビルド対象 OS のブロックだけが
//   バイナリに含まれる（Java には無い仕組みで、C の #ifdef に近い）。

use std::process::Command;

/// A resolved install action: a human-readable manager name + the argv to run.
///
/// 特定済みのインストール操作。人が読めるパッケージマネージャーの名前と、実行するコマンドの引数列からなる。
// 【補足】manager は利用者への表示用（例: "apt-get"）、argv は実際に起動するコマンドと引数の列。
pub struct InstallPlan {
    pub manager: String,
    pub argv: Vec<String>,
}

impl InstallPlan {
    // 【補足】確認メッセージに表示するため、argv を空白で連結したコマンド文字列を返す。
    pub fn display(&self) -> String {
        self.argv.join(" ")
    }
}

/// Is `name` an executable on PATH?
///
/// `name` に対応する実行ファイルが PATH にあるか調べる。
fn cmd_exists(name: &str) -> bool {
    // 【補足】Windows は `where`、それ以外は sh の組み込み `command -v` で存在を確認する。
    // 終了コードが 0 なら見つかったとみなし、起動自体に失敗した場合も false を返す。
    #[cfg(target_os = "windows")]
    let probe = Command::new("where").arg(name).output();
    #[cfg(not(target_os = "windows"))]
    let probe = Command::new("sh")
        .arg("-c")
        .arg(format!("command -v {name}"))
        .output();
    probe.map(|o| o.status.success()).unwrap_or(false)
}

// 【補足】Linux でのみ使う、実行ユーザーが root（uid 0）かの判定。sudo を前置するかの判断に使う。
#[cfg(target_os = "linux")]
fn is_root() -> bool {
    // Avoid a libc dependency: ask `id -u`.
    // libc への依存を避けるため、`id -u` で確認する。
    Command::new("id")
        .arg("-u")
        .output()
        .ok()
        .and_then(|o| String::from_utf8(o.stdout).ok())
        .map(|s| s.trim() == "0")
        .unwrap_or(false)
}

/// Detect how to install ffmpeg on this platform, or `None` if no supported
/// package manager is available (caller should then tell the user to install
/// ffmpeg manually).
///
/// この OS で ffmpeg をインストールする方法を検出する。
/// 対応するパッケージマネージャーがなければ `None` を返す。
/// その場合は呼び出し元が手動インストールを利用者に案内する。
pub fn install_plan() -> Option<InstallPlan> {
    #[cfg(target_os = "linux")]
    {
        // (manager binary, install argv) — first match on PATH wins.
        // パッケージマネージャーのバイナリとインストール引数の組。PATH で最初に見つかったものを使う。
        let candidates: &[(&str, &[&str])] = &[
            ("apt-get", &["apt-get", "install", "-y", "ffmpeg"]),
            ("dnf", &["dnf", "install", "-y", "ffmpeg"]),
            ("yum", &["yum", "install", "-y", "ffmpeg"]),
            (
                "zypper",
                &["zypper", "--non-interactive", "install", "ffmpeg"],
            ),
            ("pacman", &["pacman", "-S", "--noconfirm", "ffmpeg"]),
            ("apk", &["apk", "add", "ffmpeg"]),
            ("snap", &["snap", "install", "ffmpeg"]),
        ];
        for (bin, argv) in candidates {
            if !cmd_exists(bin) {
                continue;
            }
            let mut full: Vec<String> = Vec::new();
            // System package managers need root. If we're not root and sudo
            // is available, run it non-interactively — a password-required
            // sudo fails fast rather than hanging the (TTY-less) daemon.
            // システムのパッケージマネージャーには root 権限が必要。
            // root でなく sudo が使える場合は非対話で実行する。パスワードが
            // 必要なら TTY のないデーモンを待機させず、すぐに失敗させる。
            if !is_root() && cmd_exists("sudo") {
                full.push("sudo".into());
                full.push("-n".into());
            }
            full.extend(argv.iter().map(|s| (*s).to_string()));
            return Some(InstallPlan {
                manager: (*bin).into(),
                argv: full,
            });
        }
        None
    }
    #[cfg(target_os = "macos")]
    {
        if cmd_exists("brew") {
            return Some(InstallPlan {
                manager: "brew".into(),
                argv: vec!["brew".into(), "install".into(), "ffmpeg".into()],
            });
        }
        None
    }
    #[cfg(target_os = "windows")]
    {
        if cmd_exists("winget") {
            return Some(InstallPlan {
                manager: "winget".into(),
                argv: [
                    "winget",
                    "install",
                    "-e",
                    "--id",
                    "Gyan.FFmpeg",
                    "--accept-package-agreements",
                    "--accept-source-agreements",
                ]
                .iter()
                .map(|s| (*s).to_string())
                .collect(),
            });
        }
        if cmd_exists("choco") {
            return Some(InstallPlan {
                manager: "choco".into(),
                argv: ["choco", "install", "ffmpeg", "-y"]
                    .iter()
                    .map(|s| (*s).to_string())
                    .collect(),
            });
        }
        None
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
    {
        None
    }
}

/// Run an install plan. Returns `(command_succeeded, combined_output_tail)`.
///
/// インストール計画を実行し、`(command_succeeded, combined_output_tail)` を返す。
pub fn run_install(plan: &InstallPlan) -> anyhow::Result<(bool, String)> {
    // 【補足】コマンドを同期的に実行し、終了まで待つ（呼び出し元は tokio::task::spawn_blocking で
    // 別スレッドに逃がしてから呼ぶので、非同期ランタイムを止めない）。
    // 標準出力と標準エラーを連結し、長ければ末尾 3,000 バイトだけを返す。
    // `?` 演算子は Err を即座に呼び出し元へ返す糖衣構文（Java で例外を throws するのに近い）。
    // 【注意】`&buf[buf.len() - 3000..]` はバイト位置で切るため、そこがマルチバイト文字の途中だと
    // Rust では panic する可能性がある（【推測】出力はほぼ ASCII なので実害は少ないと想定）。
    let out = Command::new(&plan.argv[0])
        .args(&plan.argv[1..])
        .output()
        .map_err(|e| anyhow::anyhow!("failed to spawn `{}`: {e}", plan.argv[0]))?;
    let mut buf = String::new();
    buf.push_str(&String::from_utf8_lossy(&out.stdout));
    buf.push_str(&String::from_utf8_lossy(&out.stderr));
    let tail = if buf.len() > 3000 {
        format!("…{}", &buf[buf.len() - 3000..])
    } else {
        buf
    };
    Ok((out.status.success(), tail))
}
