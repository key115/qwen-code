//! `qwen-cua-driver autostart {enable|disable|status|kick}` — register / inspect /
//! trigger the platform-native auto-start mechanism so `qwen-cua-driver serve`
//! comes up on every interactive logon without the user pasting a
//! startup one-liner.
//!
//! ## Platform mapping
//!
//! - **Windows**: Scheduled Task `qwen-cua-driver-serve` registered with
//!   `LogonType: Interactive` so it lands in a Session 1+ logon (never
//!   Session 0). Equivalent to what `scripts/install.ps1 -AutoStart`
//!   does — the install script can call out to this subcommand to
//!   keep the registration logic in one place.
//! - **macOS / Linux**: not implemented yet. Returns an error pointing
//!   the user at the manual recipe (`launchctl` / `systemctl --user`).
//!   `scripts/install-local.sh --autostart` covers the manual path
//!   today.
//!
//! ## Why shell out (Windows)
//!
//! The Task Scheduler 2.0 COM surface (`ITaskService`, `ITaskDefinition`,
//! `ITaskFolder`, `IPrincipal`, ...) is ~10 nested COM-wrapper calls in
//! Rust before you've even configured the principal, with multiple BSTR
//! marshalling steps and a lot of "this method takes a VARIANT, that
//! one takes a BSTR" footguns. Shelling out to PowerShell's
//! `Register-ScheduledTask` cmdlet — which itself uses Task Scheduler
//! 2.0 under the hood — gets us identical behavior in 5 lines and stays
//! exactly in lock-step with what `scripts/install.ps1` does (literally
//! the same command). When `install.ps1` evolves, this code follows it
//! for free.
//!
//! 日本語
//! `qwen-cua-driver autostart {enable|disable|status|kick}` は、各 OS 標準の自動起動の仕組みを
//! 登録・確認・即時実行するサブコマンド。これにより、利用者が起動用のコマンドを貼り付けなくても、
//! 対話ログオンのたびに `qwen-cua-driver serve` が立ち上がる。
//!
//! ## プラットフォームごとの対応
//!
//! - **Windows**: タスクスケジューラに `qwen-cua-driver-serve` タスクを `LogonType: Interactive` で
//!   登録する。これによりセッション 1 以降（利用者のデスクトップがあるセッション）で起動し、
//!   セッション 0（サービス専用で画面を持たない）では起動しない。`scripts/install.ps1 -AutoStart`
//!   と同じ処理で、インストールスクリプトがこのサブコマンドを呼べば登録ロジックを 1 か所にまとめられる。
//! - **macOS / Linux**: 未実装。手動の手順（`launchctl` / `systemctl --user`）を案内するエラーを返す。
//!   現状は `scripts/install-local.sh --autostart` が手動での登録を担う。
//!
//! ## なぜ外部コマンドを呼ぶのか（Windows）
//!
//! タスクスケジューラ 2.0 の COM API（`ITaskService`、`ITaskDefinition`、`ITaskFolder`、
//! `IPrincipal` など）を Rust から直接使うと、実行主体（principal）を設定するまでに約 10 段の
//! COM ラッパー呼び出しが必要で、BSTR の変換や「このメソッドは VARIANT、あちらは BSTR」といった
//! 落とし穴も多い。PowerShell の `Register-ScheduledTask` コマンドレット（内部でタスクスケジューラ 2.0
//! を使う）を呼べば 5 行で同じ動作になり、`scripts/install.ps1` と文字どおり同じコマンドなので
//! 常に足並みがそろう。install.ps1 が変われば、このコードもそのまま追従できる。

// 【補足】このファイルの役割: 自動起動（autostart）サブコマンドの実装。main.rs の CLI 引数処理から
// run_autostart_cmd() が呼ばれる。構成は次のとおり:
//   - 公開 API（enable/disable/status/kick）: OS 共通の入口。中身は `platform` モジュールに委譲する
//   - `mod platform`: #[cfg] で Windows 版（PowerShell / schtasks を呼ぶ）と非 Windows 版（常にエラー）を
//     切り替える。Java でいえば、同じインターフェースの実装クラスをコンパイル時に選ぶイメージ
//   - run_autostart_cmd: CLI 表示と終了コードの決定
// 登録されたタスクは `serve`（常駐デーモン）を起動し、MCP クライアントはそのデーモンに接続して PC を操作する。

use anyhow::{anyhow, Result};

/// Canonical task name for this installed product.
///
/// このインストール済み製品の正式なタスク名。
pub fn task_name() -> &'static str {
    #[cfg(target_os = "windows")]
    {
        crate::bundle::autostart_task_name()
    }
    #[cfg(not(target_os = "windows"))]
    {
        "qwen-cua-driver-serve"
    }
}

/// Reported by `status`.
///
/// `#[allow(dead_code)]` on the variants because they're constructed
/// only inside the `#[cfg(target_os = "windows")]` `platform::status`
/// (schtasks-backed), while the enum itself is cross-platform — the
/// non-Windows stub returns `Err(NOT_YET)` instead. The variants ARE
/// reachable from `Status::tag` on every platform via the match, but
/// rustc's dead-code analysis runs after cfg-stripping, so on
/// macOS/Linux it sees the variants without a constructor and warns.
///
/// `status` が報告する状態。
///
/// 各バリアントに `#[allow(dead_code)]` を付けるのは、列挙型自体はプラットフォーム
/// 共通でも、バリアントを構築するのは `#[cfg(target_os = "windows")]` で有効に
/// なる `platform::status`（schtasks を使用）だけだから。Windows 以外のスタブは
/// 代わりに `Err(NOT_YET)` を返す。どのプラットフォームでも `Status::tag` の match から
/// バリアントに到達するが、rustc が未使用コードを調べるのは cfg で不要部分を
/// 除いた後なので、macOS と Linux ではコンストラクターがないと判断して警告する。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[allow(dead_code)]
pub enum Status {
    /// No autostart entry registered.
    ///
    /// 自動起動の項目が登録されていない。
    NotRegistered,
    /// Entry registered but not currently running.
    ///
    /// 自動起動の項目は登録済みだが、現在は実行されていない。
    RegisteredIdle,
    /// Entry registered AND a `qwen-cua-driver serve` process is live.
    ///
    /// 項目が登録済みで、`qwen-cua-driver serve` プロセスも稼働中。
    RegisteredRunning,
}

impl Status {
    pub fn tag(self) -> &'static str {
        match self {
            Status::NotRegistered => "not-registered",
            Status::RegisteredIdle => "registered (not running)",
            Status::RegisteredRunning => "registered (running)",
        }
    }
}

/// Outcome of asking `schtasks /HRESULT` whether the autostart task exists.
///
/// Keep query failures separate from `Status::NotRegistered`: a caller that
/// cannot inspect Task Scheduler must not report that the task is absent.
///
/// `schtasks /HRESULT` に自動起動タスクの有無を問い合わせた結果。
///
/// 問い合わせの失敗を `Status::NotRegistered` と区別する。タスクスケジューラを
/// 調べられない呼び出し元が、タスクは存在しないと報告するのを防ぐ。
#[cfg(any(target_os = "windows", test))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TaskQueryOutcome {
    Registered,
    NotRegistered,
    PermissionDenied,
    Unknown,
}

#[cfg(any(target_os = "windows", test))]
const HRESULT_FILE_NOT_FOUND: u32 = 0x8007_0002;

#[cfg(any(target_os = "windows", test))]
const HRESULT_ACCESS_DENIED: u32 = 0x8007_0005;

#[cfg(any(target_os = "windows", test))]
fn classify_task_query(success: bool, exit_code: Option<i32>) -> TaskQueryOutcome {
    if success {
        return TaskQueryOutcome::Registered;
    }

    // `/HRESULT` makes the process exit code carry the original Windows error
    // instead of collapsing every failure to exit 1. Interpret the i32 as its
    // raw u32 bit pattern because Windows HRESULTs have the high bit set.
    // `/HRESULT` を付けると、失敗をすべて終了コード 1 にまとめず、
    // 元の Windows エラーを終了コードとして返す。Windows の HRESULT は
    // 最上位ビットが立つため、i32 をそのままのビット列で u32 として解釈する。
    match exit_code.map(|code| code as u32) {
        Some(HRESULT_FILE_NOT_FOUND) => TaskQueryOutcome::NotRegistered,
        Some(HRESULT_ACCESS_DENIED) => TaskQueryOutcome::PermissionDenied,
        _ => TaskQueryOutcome::Unknown,
    }
}

// ── Public API ────────────────────────────────────────────────────────────
// ── 公開 API ──

/// Register the platform-native autostart entry for `qwen-cua-driver serve`.
/// Idempotent: any existing entry with the same name is replaced.
///
/// `qwen-cua-driver serve` を OS 標準の自動起動に登録する。
/// 冪等（idempotent）で、同名の既存項目があれば置き換える。
pub fn enable() -> Result<()> {
    let exe = current_exe_for_autostart()?;
    platform::enable(&exe)
}

/// Remove the autostart entry. No-op if none is registered.
///
/// 自動起動の項目を削除する。何も登録されていなければ何もしない。
pub fn disable() -> Result<()> {
    platform::disable()
}

/// Report whether the entry is registered and whether the daemon is running.
///
/// 項目が登録されているかどうかと、デーモンが稼働中かどうかを報告する。
pub fn status() -> Result<Status> {
    platform::status()
}

/// Run the autostart entry immediately without waiting for a fresh logon.
/// Errors if the entry isn't registered.
///
/// 再ログオンを待たずに自動起動の項目をすぐ実行する。未登録ならエラーになる。
pub fn kick() -> Result<()> {
    platform::kick()
}

/// Find the qwen-cua-driver executable to bake into the autostart entry. The
/// resolved path is what gets stored in the Scheduled Task / LaunchAgent /
/// unit file.
///
/// On Windows the path is used **as invoked**, without canonicalisation.
/// Canonicalising resolves the `bin -> current -> releases/<version>` junction
/// chain down to a versioned release path, which then gets baked into the
/// Scheduled Task — so the next upgrade (which only flips `current`) leaves the
/// task launching the previous build. Keeping the junction path is what makes a
/// versioned upgrade transparent to the registered task.
///
/// Elsewhere the path is canonicalised (best-effort — on error the path is
/// used as invoked) to resolve symlink chains.
///
/// 自動起動の項目に書き込む qwen-cua-driver 実行ファイルのパスを求める。この結果が
/// スケジュールされたタスク／LaunchAgent／unit ファイルに保存される。
///
/// Windows では、起動時のパスを**正規化せずそのまま**使う。正規化すると
/// `bin -> current -> releases/<version>` というジャンクション（ディレクトリの別名）の連鎖が
/// 解決され、バージョン付きのリリースパスがタスクに書き込まれてしまう。すると次のアップグレード
/// （`current` の向き先を切り替えるだけ）の後も、タスクは古いビルドを起動し続ける。
/// ジャンクションのパスを保つことで、アップグレードが登録済みタスクから透過的になる。
///
/// ほかの OS では、シンボリックリンクの連鎖を解決するため
/// パスの正規化を試みる。エラー時は呼び出し時のパスを使う。
fn current_exe_for_autostart() -> Result<String> {
    let exe = std::env::current_exe()
        .map_err(|e| anyhow!("could not resolve current executable: {e}"))?;
    #[cfg(target_os = "windows")]
    let resolved = exe;
    #[cfg(not(target_os = "windows"))]
    let resolved = std::fs::canonicalize(&exe).unwrap_or(exe);
    let path = resolved.to_string_lossy().into_owned();
    // Defensive: should the path ever arrive in the `\\?\C:\...`
    // extended-length form, strip the prefix for readability. PowerShell and
    // the Task Scheduler XML schema handle both forms correctly, but the
    // prefixed one looks alarming in `schtasks /Query` output.
    //
    // Only the plain drive-letter form is stripped, and only while the result
    // still fits MAX_PATH: `\\?\UNC\server\share\...` is a different namespace
    // (stripping it yields a bogus `UNC\server\...`), and a path longer than
    // 260 chars needs the prefix to remain addressable.
    //
    // 日本語
    // 念のための処理: パスが `\\?\C:\...` という拡張長（extended-length）形式で来た場合は、
    // 読みやすさのため接頭辞を外す。PowerShell もタスクスケジューラの XML スキーマも両形式を
    // 正しく扱えるが、接頭辞付きは `schtasks /Query` の出力で異様に見える。
    //
    // 外すのは通常のドライブ文字形式で、かつ結果が MAX_PATH（260 文字）に収まる場合だけ。
    // `\\?\UNC\server\share\...` は別の名前空間なので外すと不正な `UNC\server\...` になり、
    // 260 文字を超えるパスは接頭辞が無いとアクセスできなくなる。
    #[cfg(target_os = "windows")]
    let path = windows_task_path(path);
    Ok(path)
}

// 【補足】上記ルールの実装。例: `\\?\C:\Users\a\x.exe` → `C:\Users\a\x.exe`、
// `\\?\UNC\srv\share\x.exe` や 260 文字以上のパスはそのまま返す（下の tests で検証）。
#[cfg(any(target_os = "windows", test))]
fn windows_task_path(path: String) -> String {
    match path.strip_prefix(r"\\?\") {
        Some(stripped) if stripped.len() < 260 && starts_with_drive_letter(stripped) => {
            stripped.to_owned()
        }
        _ => path,
    }
}

/// `true` when the path opens with a plain `<drive>:` — i.e. not the
/// `UNC\server\share` form the extended-length namespace also carries.
///
/// パスが通常の `<drive>:` で始まる場合に `true`。拡張長パスの
/// 名前空間が扱う `UNC\server\share` 形式は含まない。
#[cfg(any(target_os = "windows", test))]
fn starts_with_drive_letter(path: &str) -> bool {
    matches!(path.as_bytes(), [drive, b':', ..] if drive.is_ascii_alphabetic())
}

// 【補足】権限昇格（UAC プロンプト表示）用の PowerShell スクリプトのひな形。
// Start-Process -Verb RunAs で管理者として PowerShell を起動し、終了まで待って（-Wait）その終了コードを
// そのまま返す。UAC を拒否された・終了コードが取れない場合は 1 で終了する。
// __INNER_COMMAND__ は elevation_script() で実際のコマンドに置き換えられる。
#[cfg(any(target_os = "windows", test))]
const ELEVATE_PS: &str = r#"
$p = $null
try {
    $p = Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile','-NonInteractive','-Command',__INNER_COMMAND__) -Verb RunAs -Wait -PassThru -ErrorAction Stop
} catch {
    [Console]::Error.WriteLine("qwen-cua-driver: autostart elevation failed: " + $_.Exception.Message)
    exit 1
}
if ($null -eq $p -or $null -eq $p.ExitCode) {
    [Console]::Error.WriteLine("qwen-cua-driver: autostart elevation returned no exit code.")
    exit 1
}
exit $p.ExitCode
"#;

// 【補足】昇格後に実行するコマンド `& '<exe>' autostart enable` を作り、ELEVATE_PS に埋め込む。
// PowerShell の単一引用符文字列ではエスケープが `'` → `''` の 1 種類だけで、`$` や `` ` `` は展開されない。
// 文字列が 2 段（内側のコマンド、それを -Command に渡す引数）に入れ子になるので、2 回エスケープする。
// パスに `'` や `$` が含まれていてもコマンド注入にならないことを tests の 1 本目が確認している。
#[cfg(any(target_os = "windows", test))]
fn elevation_script(exe: &str) -> String {
    let inner = format!("& '{}' autostart enable", exe.replace('\'', "''"));
    ELEVATE_PS.replace(
        "__INNER_COMMAND__",
        &format!("'{}'", inner.replace('\'', "''")),
    )
}

// ── Windows impl ──────────────────────────────────────────────────────────
// ── Windows の実装 ──

#[cfg(target_os = "windows")]
mod platform {
    use super::*;
    use std::process::Command;

    /// Inline PowerShell that mirrors `install.ps1::Register-CuaDriverAutostart`
    /// exactly. Kept as a single one-liner so a quick `gh-blame` diff against
    /// install.ps1 surfaces any divergence; the moment install.ps1 changes
    /// shape, this script needs the same edit.
    ///
    /// **Hidden-console launch (issue #1645):** the task action wraps
    /// `cua-driver.exe serve` in `powershell -WindowStyle Hidden` +
    /// `Start-Process -WindowStyle Hidden`. Without this, Task Scheduler
    /// allocates a new CUI console window (because `cua-driver.exe` is a
    /// console-subsystem binary) that stays visible on the user's desktop
    /// for the lifetime of the daemon. The PowerShell wrapper exits
    /// immediately after spawning the child, leaving only `cua-driver.exe`
    /// in the process tree.
    ///
    /// **RunLevel = Highest** (since 2026-05-21): the daemon is registered to
    /// run at the user's elevated/admin token rather than the filtered
    /// standard-user token. This is what lets the daemon drive UWP /
    /// AppContainer apps (Calculator, modern Settings, Photos, …) — at
    /// Medium IL the cross-AppContainer UIA RPC returns a stub (~1 element
    /// instead of the full tree, see #1602 / #1601). High IL crosses that
    /// boundary cleanly. Trade-off: `Register-ScheduledTask -RunLevel
    /// Highest` requires the caller to already be at High IL, so this
    /// function emits an actionable error when invoked from a non-elevated
    /// shell. Users opt into autostart via the installer's `-AutoStart`
    /// flag or `qwen-cua-driver autostart enable`, both of which prompt for
    /// elevation when needed.
    ///
    /// **Account-name format**: on domain-joined machines USERDOMAIN holds the
    /// AD domain name (e.g. CORP) and the principal must be `CORP\username`.
    /// On workgroup machines USERDOMAIN holds either the literal string
    /// "WORKGROUP" or the COMPUTERNAME, and the principal must be
    /// `COMPUTERNAME\username` — `WORKGROUP\username` errors with
    /// "No mapping between account names and security IDs was done". The
    /// $domain selector below picks USERDOMAIN when it's a real
    /// (non-WORKGROUP, non-COMPUTERNAME) domain and falls back to
    /// COMPUTERNAME otherwise, covering both shapes.
    ///
    /// 日本語
    /// `install.ps1::Register-CuaDriverAutostart` とまったく同じ処理を行うインラインの PowerShell。
    /// install.ps1 との差分が blame ですぐ分かるよう 1 つのまとまりにしてある。install.ps1 の形が
    /// 変わったら、このスクリプトにも同じ修正が必要になる。
    ///
    /// **コンソールを隠して起動（issue #1645）:** タスクの実行内容は `cua-driver.exe serve` を
    /// `powershell -WindowStyle Hidden` と `Start-Process -WindowStyle Hidden` で包む。これが無いと、
    /// `cua-driver.exe` はコンソールサブシステムのバイナリなので、タスクスケジューラが新しいコンソール
    /// ウィンドウを割り当て、デーモンが動いている間ずっとデスクトップに表示されたままになる。
    /// PowerShell のラッパーは子を起動した直後に終了し、プロセスツリーには `cua-driver.exe` だけが残る。
    ///
    /// **RunLevel = Highest**（2026-05-21 以降）: デーモンを、権限を制限した標準ユーザーのトークンではなく
    /// 利用者の昇格済み（管理者）トークンで動かす。これによりデーモンは UWP / AppContainer アプリ
    /// （電卓、新しい設定、フォトなど）を操作できる。整合性レベル（IL）が Medium だと、AppContainer を
    /// またぐ UIA の RPC はスタブしか返さない（完全なツリーではなく要素 1 個程度。#1602 / #1601 参照）。
    /// High IL ならこの境界を正しく越えられる。代償として、`Register-ScheduledTask -RunLevel Highest`
    /// は呼び出し元がすでに High IL であることを要求するため、昇格していないシェルから呼ぶと
    /// 対処方法を示すエラーになる。利用者はインストーラーの `-AutoStart` か
    /// `qwen-cua-driver autostart enable` で自動起動を選び、どちらも必要に応じて昇格を求める。
    ///
    /// **アカウント名の形式**: ドメイン参加の PC では USERDOMAIN に AD ドメイン名（例: CORP）が入り、
    /// 実行主体は `CORP\username` でなければならない。ワークグループの PC では USERDOMAIN に
    /// "WORKGROUP" という文字列か COMPUTERNAME が入り、実行主体は `COMPUTERNAME\username` で
    /// なければならない（`WORKGROUP\username` だと「アカウント名とセキュリティ ID の間のマッピングは
    /// 実行されませんでした」というエラーになる）。下の $domain の選択は、USERDOMAIN が本物のドメイン
    /// （WORKGROUP でも COMPUTERNAME でもない）ならそれを使い、そうでなければ COMPUTERNAME を使うので
    /// 両方の形に対応できる。
    ///
    /// 【補足】スクリプト内の `#` 行は PowerShell のコメント（文字列リテラルの一部なので訳は付けない）。
    /// その要旨: 「コンソールを出さないため隠し PowerShell 経由で起動する」「uiAccess ワーカーはこのタスクでは
    /// 起動しない（公開経路は無く、将来も認可済みの親デーモン経由でのみ使う）」。
    /// 値は環境変数 CUA_DRIVER_AS_EXE / _TASK / _CLI で渡す（enable() 参照）。
    const REGISTER_PS: &str = r#"
$ErrorActionPreference = 'Stop'
if ($env:USERDOMAIN -and $env:USERDOMAIN -ne 'WORKGROUP' -and $env:USERDOMAIN -ne $env:COMPUTERNAME) {
    $domain = $env:USERDOMAIN
} else {
    $domain = $env:COMPUTERNAME
}
$user = "$domain\$env:USERNAME"
# Use a hidden PowerShell wrapper as the task action so Windows never
# allocates a visible console window when the daemon is launched at
# logon. cua-driver.exe is a CUI (console-subsystem) binary: without
# this wrapper, Task Scheduler allocates a new console and the window
# stays on the user's desktop for the lifetime of the daemon (issue #1645).
# Start-Process -WindowStyle Hidden spawns the child fully detached;
# the powershell.exe wrapper exits immediately after, leaving only the
# cua-driver.exe daemon in the process tree.
$action = New-ScheduledTaskAction `
    -Execute 'powershell.exe' `
    -Argument "-NoProfile -WindowStyle Hidden -NonInteractive -Command `"Start-Process -FilePath '$env:CUA_DRIVER_AS_EXE' -ArgumentList 'serve' -WindowStyle Hidden -WorkingDirectory '$env:USERPROFILE'`"" `
    -WorkingDirectory $env:USERPROFILE
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit (New-TimeSpan -Hours 0)
Register-ScheduledTask -Force -TaskName $env:CUA_DRIVER_AS_TASK -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Description "${env:CUA_DRIVER_AS_CLI}: serve daemon, auto-start at interactive logon, RunLevel=Highest for UWP/AppContainer support" | Out-Null

# The uiAccess worker (`qwen-cua-driver-uia.exe`) has no public client route and is
# not started by this task. The High-IL daemon is the supported path for
# elevated/AppContainer pixel input. A future worker path must be forwarded by
# the authorized parent daemon rather than exposed to public clients. See #1602.
"#;

    pub fn enable(exe: &str) -> Result<()> {
        // First attempt: register directly. Works when called from an
        // already-elevated context (install.ps1's self-elevated child shell,
        // or a user running qwen-cua-driver autostart enable from an admin
        // PowerShell). Pass the binary path via env var so the script
        // doesn't need shell-quoting acrobatics for paths with spaces.
        // 1 回目: そのまま登録を試みる。すでに昇格済みの状況（install.ps1 が自己昇格した子シェルや、
        // 管理者 PowerShell から qwen-cua-driver autostart enable を実行した場合）ならこれで成功する。
        // バイナリのパスは環境変数で渡すので、空白を含むパスでもシェルの引用符処理に悩まずに済む。
        let out = Command::new("powershell")
            .args(["-NoProfile", "-NonInteractive", "-Command", REGISTER_PS])
            .env("CUA_DRIVER_AS_EXE", exe)
            .env("CUA_DRIVER_AS_TASK", task_name())
            .env("CUA_DRIVER_AS_CLI", crate::bundle::cli_name())
            .output()
            .map_err(|e| anyhow!("failed to invoke powershell: {e}"))?;
        if out.status.success() {
            return confirm_registered();
        }

        // 【補足】失敗理由が「権限不足」らしいかを標準エラーの文字列で推定する。権限不足なら
        // 下で UAC による昇格を試み、それ以外の失敗はそのままエラーとして返す。
        let stderr = String::from_utf8_lossy(&out.stderr);
        let stderr_lower = stderr.to_lowercase();
        let looks_like_access_denied = stderr_lower.contains("access is denied")
            || stderr_lower.contains("0x80070005")
            || stderr_lower.contains("permission")
            || stderr_lower.contains("requires elevation");

        if !looks_like_access_denied {
            return Err(anyhow!(
                "PowerShell Register-ScheduledTask failed (exit {}): {}",
                out.status.code().unwrap_or(-1),
                stderr.trim()
            ));
        }

        // Access-denied — caller is at Medium IL but the task wants Highest.
        // Self-elevate via ShellExecute "runas" verb, which fires the UAC
        // prompt. The elevated child runs the same registration via
        // powershell -Command, with the registered binary path injected as
        // an env var (durable across the elevation boundary).
        // 権限不足: 呼び出し元は Medium IL だが、タスクは Highest を要求している。
        // ShellExecute の "runas" 動詞で自己昇格し、UAC プロンプトを表示する。昇格した子プロセスが
        // powershell -Command で同じ登録を行う。
        // 登録するバイナリのパスは環境変数で注入される（昇格の境界をまたいでも確実に渡る）。
        // 【補足】正確には、昇格プロセスへは elevation_script() がパスを引用符エスケープしてコマンド文字列で渡し、
        // 昇格後の子が自分の enable() 内で REGISTER_PS に環境変数 CUA_DRIVER_AS_EXE として渡す、という 2 段構え。
        eprintln!("cua-driver: registering autostart at RunLevel=Highest needs admin.");
        eprintln!("cua-driver: triggering UAC prompt — accept it to register the task.");

        let elevated_status = {
            use std::os::windows::process::CommandExt;
            // CREATE_NO_WINDOW = 0x08000000 — keep the elevated child's
            // console out of the foreground; PowerShell already runs hidden
            // via Start-Process -Verb RunAs's WindowStyle Hidden.
            // CREATE_NO_WINDOW = 0x08000000。昇格用の子のコンソールを前面に出さないための指定。
            const CREATE_NO_WINDOW: u32 = 0x08000000;

            // PowerShell incantation: Start-Process -Verb RunAs to elevate,
            // run our own exe with `autostart enable` so the registration
            // happens INSIDE the elevated process (where it'll succeed on
            // the first attempt and not re-enter this branch). -Wait so we
            // can capture the child's exit code.
            // PowerShell の呼び出し方: Start-Process -Verb RunAs で昇格し、自分自身の exe を
            // `autostart enable` 付きで実行する。登録は昇格したプロセスの中で行われるので 1 回目で成功し、
            // この分岐に再び入ることはない。-Wait で子の終了コードを受け取る。
            let outer = elevation_script(exe);
            Command::new("powershell")
                .args(["-NoProfile", "-NonInteractive", "-Command", &outer])
                .creation_flags(CREATE_NO_WINDOW)
                .status()
                .map_err(|e| anyhow!("failed to spawn elevation helper: {e}"))?
        };

        if elevated_status.success() {
            confirm_registered()
        } else {
            Err(anyhow!(
                "self-elevation for autostart registration failed (exit {}). The UAC \
                 prompt was probably dismissed. Re-run `qwen-cua-driver autostart enable` \
                 and accept the prompt, or run install.ps1 -AutoStart which has the \
                 same self-elevation flow.",
                elevated_status.code().unwrap_or(-1)
            ))
        }
    }

    // 【補足】登録コマンドが成功を返しても、実際にタスクが存在するかを status() で再確認する。
    // 確認できなければ「成功」とは報告しない（誤った成功表示を防ぐ）。
    fn confirm_registered() -> Result<()> {
        match status() {
            Ok(Status::NotRegistered) => Err(anyhow!(
                "autostart registration reported success but task '{}' does not exist",
                task_name()
            )),
            Ok(Status::RegisteredIdle | Status::RegisteredRunning) => Ok(()),
            Err(error) => Err(anyhow!(
                "autostart registration may have completed, but could not be verified: {error}"
            )),
        }
    }

    pub fn disable() -> Result<()> {
        // schtasks /Delete returns 0 on success, 1 on "task not found"
        // (which we treat as success: the goal is "no task registered"
        // and it already isn't). Match on stderr text rather than exit
        // code because schtasks doesn't distinguish "doesn't exist" from
        // "permission denied" via exit code.
        // schtasks /Delete は成功時に 0、「タスクが見つからない」ときに 1 を返す。
        // 目的は未登録の状態なので、すでに存在しなければ成功として扱う。終了コードでは
        // タスクなしと権限不足を区別できないため、標準エラーの内容を照合する。
        let out = Command::new("schtasks")
            .args(["/Delete", "/TN", task_name(), "/F"])
            .output()
            .map_err(|e| anyhow!("failed to invoke schtasks: {e}"))?;
        if out.status.success() {
            return Ok(());
        }
        let stderr = String::from_utf8_lossy(&out.stderr);
        let stdout = String::from_utf8_lossy(&out.stdout);
        let combined = format!("{stdout}{stderr}").to_lowercase();
        if combined.contains("does not exist")
            || combined.contains("cannot find the file specified")
            || combined.contains("the system cannot find")
        {
            return Ok(());
        }
        Err(anyhow!(
            "schtasks /Delete failed (exit {}): {}",
            out.status.code().unwrap_or(-1),
            stderr.trim()
        ))
    }

    pub fn status() -> Result<Status> {
        // Without /HRESULT, schtasks collapses "task not found", permission
        // failures, and other Task Scheduler errors to exit 1. /HRESULT keeps
        // those cases distinct and is locale-independent: ERROR_FILE_NOT_FOUND
        // means the named task is absent, while ERROR_PATH_NOT_FOUND means the
        // scheduler namespace could not be inspected and therefore stays
        // unknown.
        // /HRESULT がなければ、schtasks はタスクなし、権限不足、その他のタスクスケジューラの
        // エラーをすべて終了コード 1 にまとめる。/HRESULT を使えばロケールによらず区別できる。
        // ERROR_FILE_NOT_FOUND は指定したタスクがないことを示し、ERROR_PATH_NOT_FOUND は
        // スケジューラの名前空間を調べられなかったことを示すため、後者は不明と扱う。
        let out = Command::new("schtasks")
            .args(["/Query", "/TN", task_name(), "/HRESULT"])
            .output()
            .map_err(|e| anyhow!("unknown: failed to invoke schtasks: {e}"))?;

        let stdout = String::from_utf8_lossy(&out.stdout);
        let stderr = String::from_utf8_lossy(&out.stderr);
        match classify_task_query(out.status.success(), out.status.code()) {
            TaskQueryOutcome::Registered => {}
            TaskQueryOutcome::NotRegistered => return Ok(Status::NotRegistered),
            outcome @ (TaskQueryOutcome::PermissionDenied | TaskQueryOutcome::Unknown) => {
                let tag = match outcome {
                    TaskQueryOutcome::PermissionDenied => "permission-denied",
                    TaskQueryOutcome::Unknown => "unknown",
                    _ => unreachable!(),
                };
                let diagnostic = match (stdout.trim(), stderr.trim()) {
                    ("", "") => "no diagnostic output".to_owned(),
                    (stdout, "") => stdout.to_owned(),
                    ("", stderr) => stderr.to_owned(),
                    (stdout, stderr) => format!("{stdout}\n{stderr}"),
                };
                let hresult = out
                    .status
                    .code()
                    .map(|code| format!("0x{:08X}", code as u32))
                    .unwrap_or_else(|| "unavailable".to_owned());
                return Err(anyhow!(
                    "{tag}: schtasks /Query /HRESULT failed (HRESULT {hresult}): {diagnostic}"
                ));
            }
        }

        // Registered — now check whether `qwen-cua-driver serve` is running.
        // Avoid invoking `tasklist` (slow ~200ms on first run); use the
        // same registry the daemon's own status command uses via a
        // direct check on the named pipe.
        // 登録済み。次に `qwen-cua-driver serve` が動いているかを調べる。
        // `tasklist` は初回に約 200ms かかって遅いので使わず、デーモン自身の status コマンドと同じく
        // 名前付きパイプに直接接続できるかで判定する。
        if crate::serve::is_daemon_listening(&crate::serve::default_socket_path()) {
            Ok(Status::RegisteredRunning)
        } else {
            Ok(Status::RegisteredIdle)
        }
    }

    pub fn kick() -> Result<()> {
        let out = Command::new("schtasks")
            .args(["/Run", "/TN", task_name()])
            .output()
            .map_err(|e| anyhow!("failed to invoke schtasks: {e}"))?;
        if !out.status.success() {
            let stderr = String::from_utf8_lossy(&out.stderr);
            return Err(anyhow!(
                "schtasks /Run failed (exit {}): {}",
                out.status.code().unwrap_or(-1),
                stderr.trim()
            ));
        }
        Ok(())
    }
}

// ── macOS / Linux stubs ───────────────────────────────────────────────────
// ── macOS と Linux のスタブ ──

#[cfg(not(target_os = "windows"))]
mod platform {
    use super::*;

    const NOT_YET: &str = "qwen-cua-driver autostart is currently Windows-only. macOS users: see \
         packages/cua-driver/scripts/install-local.sh --autostart for the \
         LaunchAgent recipe. Linux users: same script registers a systemd \
         --user unit. A cross-platform impl is tracked as a follow-up.";

    pub fn enable(_exe: &str) -> Result<()> {
        Err(anyhow!(NOT_YET))
    }
    pub fn disable() -> Result<()> {
        Err(anyhow!(NOT_YET))
    }
    pub fn status() -> Result<Status> {
        Err(anyhow!(NOT_YET))
    }
    pub fn kick() -> Result<()> {
        Err(anyhow!(NOT_YET))
    }
}

// ── CLI dispatcher ────────────────────────────────────────────────────────
// ── CLI の振り分け ──

/// `qwen-cua-driver autostart <subcommand>` entry point. Prints user-facing
/// output and exits the process via `std::process::exit` so the caller
/// (main) doesn't need to plumb back an exit code for every subcommand.
///
/// `qwen-cua-driver autostart <subcommand>` のエントリーポイント。
/// 利用者向けの出力を表示し、`std::process::exit` でプロセスを終了する。
/// 呼び出し側の main がサブコマンドごとの終了コードを受け渡す必要はない。
// 【補足】終了コード: 成功 0、処理失敗 1、不明なサブコマンド 64（sysexits の EX_USAGE 相当）。
// status だけは結果の表示形式が違うため、match の中で直接表示して終了している。
pub fn run_autostart_cmd(subcommand: &str) {
    let (verb_result, success_text): (Result<()>, String) = match subcommand {
        "enable" => (
            enable(),
            format!(
                "Registered autostart entry '{}'.\n  \
             {} serve will start at every interactive logon.",
                task_name(),
                crate::bundle::cli_name()
            ),
        ),
        "disable" => (
            disable(),
            format!(
                "Removed autostart entry '{}' (no-op if it was already absent).",
                task_name()
            ),
        ),
        "status" => match status() {
            Ok(s) => {
                println!("{}", s.tag());
                std::process::exit(0);
            }
            Err(e) => {
                eprintln!("qwen-cua-driver autostart status: {e}");
                std::process::exit(1);
            }
        },
        "kick" => (
            kick(),
            format!(
                "Started autostart entry '{}' for the current session.",
                task_name()
            ),
        ),
        other => {
            eprintln!("Unknown autostart subcommand: {other:?}");
            eprintln!("Usage: qwen-cua-driver autostart {{enable|disable|status|kick}}");
            std::process::exit(64);
        }
    };
    match verb_result {
        Ok(()) => {
            println!("{success_text}");
            std::process::exit(0);
        }
        Err(e) => {
            eprintln!("qwen-cua-driver autostart {subcommand}: {e}");
            std::process::exit(1);
        }
    }
}

// 【補足】単体テストの概要:
//   - elevation_*: 昇格スクリプトが特殊文字を含むパスを安全に引用すること、Start-Process をスタブに
//     差し替えて UAC 拒否・終了コード欠落・正常終了のそれぞれで正しい終了コードを返すことを確認
//   - windows_task_path_*: `\\?\` 接頭辞の除去ルール（短いドライブ形式だけ外す）を確認
//   - current_exe_*: ジャンクション（bin → current → releases/probe-v1）経由で起動したとき、
//     current_exe がジャンクション側のパスを返すことを確認。テスト用バイナリ自身をコピーして子として
//     起動し、子テスト child_reports_current_exe_for_junction_probe に結果をファイルへ書かせる
//   - classify_task_query 系: schtasks の HRESULT を登録済み／未登録／権限不足／不明に正しく分類すること
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn elevation_quotes_the_executable_as_a_literal_argument() {
        let script = elevation_script(r"C:\o'brien\$data`files\qwen-cua-driver.exe");
        assert!(script
            .contains("'& ''C:\\o''''brien\\$data`files\\qwen-cua-driver.exe'' autostart enable'"));
        assert!(!script.contains("__INNER_COMMAND__"));
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn elevation_returns_failure_or_the_actual_child_exit_code() {
        for (body, expected) in [
            ("Write-Error 'UAC cancelled'", 1),
            ("return $null", 1),
            ("return [pscustomobject]@{ ExitCode = $null }", 1),
            ("return [pscustomobject]@{ ExitCode = 0 }", 0),
            ("return [pscustomobject]@{ ExitCode = 7 }", 7),
        ] {
            let script = format!(
                "function Start-Process {{ [CmdletBinding()] param([string]$FilePath, [string[]]$ArgumentList, [string]$Verb, [switch]$Wait, [switch]$PassThru)\n{body}\n}}\n{}",
                elevation_script(r"C:\Qwen\qwen-cua-driver.exe")
            );
            let status = std::process::Command::new("powershell")
                .args(["-NoProfile", "-NonInteractive", "-Command", &script])
                .status()
                .expect("run the elevation payload with a stubbed Start-Process");
            assert_eq!(status.code(), Some(expected), "{body}");
        }
    }

    #[test]
    fn windows_task_path_strips_short_extended_drive_prefix() {
        assert_eq!(
            windows_task_path(r"\\?\C:\Users\Example\cua-driver.exe".to_owned()),
            r"C:\Users\Example\cua-driver.exe"
        );
    }

    #[test]
    fn windows_task_path_preserves_extended_unc_path() {
        let path = r"\\?\UNC\server\share\cua-driver.exe";
        assert_eq!(windows_task_path(path.to_owned()), path);
    }

    #[test]
    fn windows_task_path_preserves_extended_long_drive_path() {
        let path = format!(r"\\?\C:\{}\cua-driver.exe", "nested".repeat(50));
        assert!(path.len() >= 260);
        assert_eq!(windows_task_path(path.clone()), path);
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn child_reports_current_exe_for_junction_probe() {
        let Ok(output_path) = std::env::var("CUA_CURRENT_EXE_PROBE_OUTPUT") else {
            return;
        };
        std::fs::write(output_path, current_exe_for_autostart().unwrap()).unwrap();
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn current_exe_preserves_installer_junction_chain() {
        use std::process::Command;

        let temp = tempfile::tempdir().unwrap();
        let releases = temp.path().join("packages").join("releases");
        let release = releases.join("probe-v1");
        let current = temp.path().join("packages").join("current");
        let visible = temp.path().join("bin");
        std::fs::create_dir_all(&release).unwrap();

        let test_exe = std::env::current_exe().unwrap();
        let exe_name = test_exe.file_name().unwrap();
        std::fs::copy(&test_exe, release.join(exe_name)).unwrap();

        for (link, target) in [(&current, &release), (&visible, &current)] {
            let output = Command::new("cmd")
                .args(["/C", "mklink", "/J"])
                .arg(link)
                .arg(target)
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "failed to create junction {} -> {}: {}{}",
                link.display(),
                target.display(),
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            );
        }

        let visible_exe = visible.join(exe_name);
        let probe_output = temp.path().join("current-exe.txt");
        let child = Command::new(&visible_exe)
            .args([
                "--exact",
                "autostart::tests::child_reports_current_exe_for_junction_probe",
                "--nocapture",
            ])
            .env("CUA_CURRENT_EXE_PROBE_OUTPUT", &probe_output)
            .output()
            .unwrap();
        assert!(
            child.status.success(),
            "junction-launched child failed: {}{}",
            String::from_utf8_lossy(&child.stdout),
            String::from_utf8_lossy(&child.stderr)
        );

        let observed = std::fs::read_to_string(&probe_output).unwrap();
        let observed = windows_task_path(observed.trim().to_owned());
        let expected = visible_exe.to_string_lossy();
        assert_eq!(
            observed.to_ascii_lowercase(),
            expected.to_ascii_lowercase(),
            "Windows resolved the invoked installer junction path to a release path"
        );
    }

    #[test]
    fn successful_task_query_is_registered() {
        assert_eq!(
            classify_task_query(true, Some(0)),
            TaskQueryOutcome::Registered
        );
        assert_eq!(
            classify_task_query(true, Some(HRESULT_ACCESS_DENIED as i32)),
            TaskQueryOutcome::Registered
        );
    }

    #[test]
    fn file_not_found_is_not_registered() {
        assert_eq!(
            classify_task_query(false, Some(HRESULT_FILE_NOT_FOUND as i32)),
            TaskQueryOutcome::NotRegistered
        );
    }

    #[test]
    fn access_failure_is_permission_denied() {
        assert_eq!(
            classify_task_query(false, Some(HRESULT_ACCESS_DENIED as i32)),
            TaskQueryOutcome::PermissionDenied
        );
    }

    #[test]
    fn unrecognized_failure_is_unknown() {
        const HRESULT_PATH_NOT_FOUND: u32 = 0x8007_0003;
        const HRESULT_RPC_SERVER_UNAVAILABLE: u32 = 0x8007_06BA;

        assert_eq!(
            classify_task_query(false, Some(HRESULT_PATH_NOT_FOUND as i32)),
            TaskQueryOutcome::Unknown
        );
        assert_eq!(
            classify_task_query(false, Some(HRESULT_RPC_SERVER_UNAVAILABLE as i32)),
            TaskQueryOutcome::Unknown
        );
        assert_eq!(
            classify_task_query(false, Some(1)),
            TaskQueryOutcome::Unknown
        );
        assert_eq!(classify_task_query(false, None), TaskQueryOutcome::Unknown);
    }
}
