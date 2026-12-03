//! `qwen-cua-driver update --apply` implementation.
//!
//! Delegates the actual install work to the canonical installer scripts:
//! - Unix: `packages/cua-driver/scripts/install.sh` (delegates to
//!   `_install-rust.sh` by default)
//! - Windows: `packages/cua-driver/scripts/install.ps1`
//!
//! Why not reimplement the download / atomic-swap / GC in Rust? Those scripts
//! already solve the hard problems:
//! - target-triple → asset-name mapping (per-OS, per-arch)
//! - per-version dir layout (`packages/releases/<version>-<target>/`)
//! - atomic upgrade — symlink retarget on Unix, NTFS directory-junction
//!   retarget on Windows. A running daemon survives the swap because the
//!   kernel keeps the old inode alive (Unix) or the junction flip is a
//!   reparse-point swap that doesn't touch the locked .exe (Windows).
//! - GC of stale per-version dirs (`CUA_DRIVER_RS_KEEP_VERSIONS`)
//! - PATH wiring
//!
//! Treating "update" as a pinned re-install with `CUA_DRIVER_RS_VERSION` set
//! keeps install + update reading from one source of truth. Improvements to
//! the on-disk layout ship in the scripts and benefit both code paths.
//!
//! `qwen-cua-driver update --apply` の実装。
//!
//! 実際のインストール作業は、正式なインストーラースクリプトに委ねる。
//! Unix は `packages/cua-driver/scripts/install.sh` を
//! 使う。既定では `_install-rust.sh` に処理を委譲する。
//! Windows は `packages/cua-driver/scripts/install.ps1` を使う。
//!
//! ダウンロード、アトミックな切り替え、不要なバージョンの削除を Rust で実装し
//! 直さない理由は、既存のスクリプトが次の難しい部分を処理しているためである。
//! OS とアーキテクチャごとに、ターゲットトリプルからアセット名を求める。
//! バージョンごとのディレクトリ構成は `packages/releases/<version>-<target>/`。
//! アトミックにアップグレードする。Unix はシンボリックリンクの参照先を、
//! Windows は NTFS のディレクトリジャンクションの参照先を切り替える。
//! Unix ではカーネルが古い inode を保持し、Windows ではロック中の .exe に
//! 触れず再解析ポイントを切り替えるため、実行中のデーモンはそのまま動作を続ける。
//! `CUA_DRIVER_RS_KEEP_VERSIONS` に従って古いバージョンのディレクトリを削除する。
//! PATH を設定する。
//!
//! `CUA_DRIVER_RS_VERSION` でバージョンを固定した再インストールとして
//! 更新を扱い、インストールと更新の実装を一元化する。
//! ディスク上の構成をスクリプトで改善すれば、両方に反映される。
//!
//! 【補足】このファイルの役割: `update --apply` で実際に更新を適用する部分だけを担う小さなモジュール。
//! 呼び出し元は `cli.rs` の update サブコマンド処理（`run_install_script` / `daemon_is_running` /
//! `manual_install_one_liner` を使う）。新しいバージョンがあるかどうかの判定は `version_check.rs`
//! 側の責務で、このファイルは「決まったバージョンをインストーラースクリプトで入れ直す」ことしかしない。
//! 流れ: (1) cli.rs が更新前にデーモン稼働を確認 → (2) `run_install_script` でスクリプトを実行
//! → (3) 失敗時は `manual_install_one_liner` の手動コマンドを案内、成功時でデーモン稼働中なら再起動を案内。

use std::process::{Command, ExitStatus};

/// Canonical install-script URLs. Match what the docs print as the one-liner;
/// users who run `qwen-cua-driver update --apply` and re-run the printed manual
/// command land at the exact same script. Per-OS gating keeps the unused
/// constant from triggering `dead_code` on the platform that doesn't use it.
///
/// 正式なインストールスクリプトの URL。ドキュメントの1行コマンドとそろえてあるので、
/// `qwen-cua-driver update --apply` を使う場合も表示された手動コマンドを
/// 再実行する場合も、同じスクリプトを使う。OS ごとに条件付きで定義し、
/// 不要なプラットフォームで未使用の定数について `dead_code` の警告が出るのを防ぐ。
#[cfg(not(windows))]
const CANONICAL_INSTALL_SH: &str =
    "https://raw.githubusercontent.com/QwenLM/qwen-code/main/packages/cua-driver/scripts/install.sh";
#[cfg(windows)]
const CANONICAL_INSTALL_PS1: &str =
    "https://raw.githubusercontent.com/QwenLM/qwen-code/main/packages/cua-driver/scripts/install.ps1";

/// The env var both scripts honour to pin the target release tag. Set to a
/// bare version like `"0.2.18"` (no `cua-driver-rs-v` prefix). See
/// `packages/cua-driver/scripts/_install-rust.sh` + `install.ps1`.
///
/// 対象リリースタグを固定するため、両方のスクリプトが参照する環境変数。
/// `cua-driver-rs-v` の接頭辞を付けず、`"0.2.18"` のようにバージョンだけ指定する。
/// `packages/cua-driver/scripts/_install-rust.sh` と `install.ps1` を参照。
const VERSION_PIN_ENV: &str = "CUA_DRIVER_RS_VERSION";
// 【補足】以下 2 つはスクリプトへ「どの経路でインストールされたか（ここでは update_apply）」と
// 「インストールするリリースのバージョン」を伝える環境変数。【推測】スクリプト側でのインストール
// テレメトリや記録用に使われ、通常の 1 行インストールと区別するためのもの。
const INSTALL_CHANNEL_ENV: &str = "CUA_DRIVER_INSTALL_CHANNEL";
const RELEASE_VERSION_ENV: &str = "CUA_DRIVER_RELEASE_VERSION";

/// Invoke the canonical installer pinned to `version`. Returns the
/// installer's exit status so the caller can produce the right
/// "succeeded / failed — re-run manually" message.
///
/// `version` でバージョンを固定して正式なインストーラーを起動する。呼び出し元が成功時と
/// 失敗して手動再試行が必要なときとで正しく案内できるよう、インストーラーの終了状態を返す。
pub fn run_install_script(version: &str) -> std::io::Result<ExitStatus> {
    #[cfg(windows)]
    {
        // Match the documented Windows one-liner: `irm <url> | iex`.
        // -ExecutionPolicy Bypass lets the downloaded script run on
        // machines with the default restricted policy without requiring
        // the user to Set-ExecutionPolicy first. -NoProfile keeps any
        // user profile script from racing the install.
        // ドキュメントに載っている Windows 用 1 行コマンド `irm <url> | iex` に合わせる。
        // -ExecutionPolicy Bypass を付けると、既定の制限付き実行ポリシーのマシンでも、
        // 利用者に事前の Set-ExecutionPolicy を求めずにダウンロードしたスクリプトを実行できる。
        // -NoProfile は利用者のプロファイルスクリプトがインストールと競合しないようにする。
        // 【注意: 実装との差異】コメントは `irm` と書いているが、実際のコマンドは
        // `iwr -useb`（Invoke-WebRequest -UseBasicParsing）。`iwr` の結果を `iex` に渡すと
        // レスポンスオブジェクトが文字列化されて実行される。手動用の `manual_install_one_liner` は `irm`。
        // 【補足】`.status()` は子プロセスの終了を待って終了状態を返す（Java の Process.waitFor() 相当）。
        // 標準入出力は親から継承されるので、スクリプトの進捗はそのまま端末に表示される。
        let pwsh_cmd = format!("iwr -useb {CANONICAL_INSTALL_PS1} | iex");
        Command::new("powershell.exe")
            .env(VERSION_PIN_ENV, version)
            .env(INSTALL_CHANNEL_ENV, "update_apply")
            .env(RELEASE_VERSION_ENV, version)
            .args([
                "-NoProfile",
                "-ExecutionPolicy",
                "Bypass",
                "-Command",
                &pwsh_cmd,
            ])
            .status()
    }

    #[cfg(not(windows))]
    {
        // Match the canonical curl-piped-to-bash invocation. install.sh
        // delegates to the Rust implementation by default.
        // 正式なインストール手順と同じ、curl の出力を bash に渡す方法を
        // 使う。install.sh は既定で Rust 実装に処理を委譲する。
        let bash_cmd = format!("curl -fsSL {CANONICAL_INSTALL_SH} | bash");
        Command::new("bash")
            .env(VERSION_PIN_ENV, version)
            .env(INSTALL_CHANNEL_ENV, "update_apply")
            .env(RELEASE_VERSION_ENV, version)
            .args(["-c", &bash_cmd])
            .status()
    }
}

/// True if the local qwen-cua-driver daemon is currently accepting connections
/// on its default socket / named pipe. Used post-install to decide whether
/// to print the "restart the daemon to pick up the new binary" hint.
///
/// ローカルの qwen-cua-driver デーモンが、既定のソケットまたは名前付きパイプで
/// 接続を受け付けていれば真。インストール後に、新しいバイナリを使うに
/// はデーモンの再起動が必要だという案内を表示するかどうかの判定に使う。
pub fn daemon_is_running() -> bool {
    crate::serve::is_daemon_listening(&crate::serve::default_socket_path())
}

/// The platform-appropriate manual re-install command, used in both the
/// "available, run --apply" preview and the "apply failed, retry manually"
/// error message. Kept here so both messages stay in sync.
///
/// プラットフォームに合った手動再インストール用のコマンド。
/// 更新可能で --apply の実行を促すプレビューと、適用に失敗して手動再試行を
/// 促すエラーの両方で使う。二つの案内が食い違わないよう、ここで一元管理する。
pub fn manual_install_one_liner() -> String {
    #[cfg(windows)]
    {
        format!("irm {CANONICAL_INSTALL_PS1} | iex")
    }
    #[cfg(not(windows))]
    {
        format!("curl -fsSL {CANONICAL_INSTALL_SH} | bash")
    }
}
