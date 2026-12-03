// Portions adapted from trycua/cua 0.35.4, Copyright (c) 2025 Cua AI. MIT license.
//! Pure decision logic for the token that runs a Windows isolated browser.
//!
//! Cua Driver launches an isolated Chrome or Edge only from a vendor-signed
//! installation that the token running the browser cannot modify. An
//! elevated token (an elevated administrator, the built-in Administrator, or
//! any administrator when UAC is off) can modify `Program Files`, so such a
//! Driver never runs the browser with its own token. It derives a standard
//! user token from its own token instead: the same user, logon session, and
//! desktop, with `BUILTIN\Administrators` and the other groups that
//! `runas /trustlevel:0x20000` disables set to deny-only, administrative
//! privileges removed, and Medium integrity. Every protection check is then
//! made for that derived token, and the browser runs with it.
//!
//! Verification checks the properties Windows uses for access decisions:
//! group membership, privileges, and integrity level. It does not require
//! `TokenElevation` to be false. Windows keeps reporting that flag from the
//! elevated source token, and the flag grants no access by itself.
//!
//! The Win32 adapter gathers token facts and this module decides. It has no
//! Win32 dependencies so its unit tests run on any host.
//!
//! Windows で隔離ブラウザーを実行するトークンを決める、外部状態に依存しないロジック。
//!
//! Cua Driver が隔離した Chrome や Edge を起動するのは、ベンダーが署名し、ブラウザーの
//! 実行トークンでは変更できないインストール先からに限る。昇格したトークン（昇格済みの
//! 管理者、組み込み Administrator、UAC 無効時のすべての管理者）は `Program Files` を
//! 変更できるため、この場合は Driver 自身のトークンでブラウザーを動かさない。
//! 代わりに同じユーザー、ログオンセッション、デスクトップの標準ユーザートークンを
//! 派生させる。`BUILTIN\Administrators` と `runas /trustlevel:0x20000` が無効に
//! するその他のグループは拒否専用とし、管理者特権を取り除き、整合性レベルを
//! 中にする。このトークンで保護条件をすべて検証し、ブラウザーを実行する。
//!
//! Windows がアクセス判定に使うグループの所属、特権、整合性レベルを検証する。
//! `TokenElevation` が偽であることは求めない。Windows は派生元の昇格したトークンの
//! フラグを報告し続けるが、そのフラグだけではアクセス権を得られないからである。
//!
//! Win32 アダプターがトークンの情報を集め、このモジュールが判定する。
//! Win32 に依存していないため、単体テストはどのホストでも実行できる。

// 【補足】このファイルの役割（読み方のガイド）:
// - 「トークン（access token）」は Windows でプロセスの権限（誰として・どのグループ・どの特権で動くか）
//   を表すオブジェクト。Java のセキュリティコンテキストに近いが、OS がファイル等のアクセス判定に直接使う。
// - 管理者権限で動く Driver がそのままブラウザーを起動すると、ブラウザー（＝Web ページの
//   攻撃対象）が管理者権限を持ってしまう。そこで権限を落とした標準ユーザートークンを作って起動する。
// - このファイルは「どのトークンを使うか」「作ったトークンが十分に弱いか」の判定だけを担当する純粋関数群。
//   実際に Win32 API でトークンを読み取り・生成するのは browser_standard_user.rs
//   （browser_launch_context() などから browser_launch_token() / validate_standard_user_token() を呼ぶ）。
// - windows_command_line() は standard_user_launch.rs が CreateProcess 用のコマンドラインを作るのに使う。

/// Mandatory integrity level RIDs (`SECURITY_MANDATORY_*_RID`).
///
/// 必須整合性レベルを表す RID（`SECURITY_MANDATORY_*_RID`）。
pub(crate) const MEDIUM_INTEGRITY_RID: u32 = 0x2000;
pub(crate) const HIGH_INTEGRITY_RID: u32 = 0x3000;

/// How a token holds `BUILTIN\Administrators` (S-1-5-32-544).
///
/// トークンが `BUILTIN\Administrators`（S-1-5-32-544）をどのような状態で持つかを表す。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum AdministratorsMembership {
    Absent,
    /// Present only for deny access control entries, as in a UAC-filtered or
    /// standard-user token.
    ///
    /// UAC でフィルターされたトークンや標準ユーザートークンと
    /// 同じく、アクセス拒否のエントリーに対してのみ有効。
    DenyOnly,
    /// Present and usable for allow access control entries.
    ///
    /// 存在し、アクセス許可のエントリーにも使える。
    Enabled,
}

/// Security-relevant facts about one access token.
///
/// 一つのアクセストークンから得た、セキュリティー判定に関わる情報。
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct TokenFacts {
    /// `TokenElevation` reported the token as elevated. Used to decide
    /// whether the Driver is elevated; a derived token inherits this flag from
    /// its source token, so it is not a verification criterion for one.
    ///
    /// `TokenElevation` がトークンの昇格を報告したかどうか。
    /// Driver 自身の昇格判定に使う。派生トークンでは元のトークンからこの
    /// フラグを引き継ぐので、派生トークンを検証する条件には使わない。
    pub elevated: bool,
    pub integrity_rid: u32,
    pub administrators: AdministratorsMembership,
    /// Every privilege present in the token, enabled or not, by name.
    ///
    /// 有効・無効を問わず、トークンに含まれるすべての特権の名前。
    pub privileges: Vec<String>,
}

/// The token that runs a driver-owned isolated browser.
///
/// Driver が所有する隔離ブラウザーを動かすトークン。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum BrowserLaunchToken {
    /// The Driver's own token. Used whenever the Driver is not elevated, so
    /// that configuration behaves exactly as before.
    ///
    /// Driver 自身のトークン。Driver が昇格していないとき
    /// は常にこれを使い、従来と同じ動作を保つ。
    Driver,
    /// A standard-user token derived from the elevated Driver's token.
    ///
    /// 昇格した Driver のトークンから派生させた標準ユーザートークン。
    StandardUser,
}

/// Privileges an ordinary standard-user token holds. A derived token that
/// keeps any other privilege is refused.
///
/// 一般の標準ユーザートークンが持つ特権。派生トークンに
/// これ以外の特権が残っていた場合は拒否する。
pub(crate) const STANDARD_USER_PRIVILEGES: &[&str] = &[
    "SeChangeNotifyPrivilege",
    "SeShutdownPrivilege",
    "SeUndockPrivilege",
    "SeIncreaseWorkingSetPrivilege",
    "SeTimeZonePrivilege",
];

/// Choose the browser token for a Driver with these token facts.
///
/// Driver のトークン情報に基づき、ブラウザーに使うトークンを選ぶ。
// 【補足】次のどれか 1 つでも当てはまれば「昇格している」とみなし、標準ユーザートークンを使う:
// - TokenElevation が true
// - Administrators グループが有効（UAC 無効や組み込み Administrator の場合、フラグが false でも管理者）
// - 整合性レベルが High（0x3000）以上（System の 0x4000 も含む）
// 安全側に倒すため、指標を OR で組み合わせている。
pub(crate) fn browser_launch_token(driver: &TokenFacts) -> BrowserLaunchToken {
    if driver.elevated
        || driver.administrators == AdministratorsMembership::Enabled
        || driver.integrity_rid >= HIGH_INTEGRITY_RID
    {
        BrowserLaunchToken::StandardUser
    } else {
        BrowserLaunchToken::Driver
    }
}

/// Privileges present in a derived token that a standard user does not hold.
///
/// 派生トークンに含まれる特権のうち、標準ユーザーは持たないもの。
pub(crate) fn privileges_beyond_standard_user(privileges: &[String]) -> Vec<&str> {
    privileges
        .iter()
        .map(String::as_str)
        .filter(|name| !STANDARD_USER_PRIVILEGES.contains(name))
        .collect()
}

/// Require the derived browser token to be a standard-user token that sits
/// below the Driver. Integrity ordering matters: Windows forbids a lower
/// integrity process from writing to a higher integrity process, so the
/// browser cannot tamper with the elevated Driver process. `derived.elevated`
/// is deliberately ignored (see the module documentation).
///
/// 派生させたブラウザー用トークンが、Driver より低い整合性レベルの標準ユーザートークンであることを
/// 求める。Windows では低い整合性レベルのプロセスから高い整合性レベルのプロセスには
/// 書き込めないため、ブラウザーから昇格した Driver プロセスを改変できない。このレベルの
/// 順序が重要であり、`derived.elevated` は意図的に無視する。モジュールの説明を参照。
// 【補足】検証は 4 段階。どれかに引っかかれば理由文字列付きで Err を返す:
// 1. Administrators グループが有効のまま → NG
// 2. 整合性レベルが Medium（0x2000）より高い → NG
// 3. 整合性レベルが Driver 以上 → NG（ブラウザーから Driver プロセスへの書き込みを OS が止められない）
// 4. 標準ユーザーが持たない特権（SeDebugPrivilege など）が残っている → NG
pub(crate) fn validate_standard_user_token(
    driver: &TokenFacts,
    derived: &TokenFacts,
) -> Result<(), String> {
    if derived.administrators == AdministratorsMembership::Enabled {
        return Err("the derived token still has BUILTIN\\Administrators enabled".to_owned());
    }
    if derived.integrity_rid > MEDIUM_INTEGRITY_RID {
        return Err(format!(
            "the derived token has integrity level 0x{:04x}, above Medium",
            derived.integrity_rid
        ));
    }
    if derived.integrity_rid >= driver.integrity_rid {
        return Err(format!(
            "the derived token integrity level 0x{:04x} is not below the Driver's 0x{:04x}, so \
             Windows would not stop the browser from writing to the Driver process",
            derived.integrity_rid, driver.integrity_rid
        ));
    }
    let extra = privileges_beyond_standard_user(&derived.privileges);
    if !extra.is_empty() {
        return Err(format!(
            "the derived token keeps privileges a standard user does not hold: {}",
            extra.join(", ")
        ));
    }
    Ok(())
}

/// Refusal for an elevated Driver that cannot produce a verified
/// standard-user token. The Driver never falls back to its elevated token.
///
/// 昇格した Driver が検証済みの標準ユーザートークンを作れない場合
/// に拒否する。Driver 自身の昇格トークンを代わりに使うことはない。
pub(crate) fn standard_user_token_unavailable_message(reason: &str) -> String {
    format!(
        "Cua Driver is running elevated and could not prepare a verified standard-user token \
         for the isolated browser ({reason}); it refuses to run the browser with its elevated \
         token. Run Cua Driver from a non-elevated session to use isolated browsers"
    )
}

// 【補足】Windows の文字列は UTF-16 なので、比較用に u16 の定数として持つ。
const BACKSLASH: u16 = b'\\' as u16;
const QUOTE: u16 = b'"' as u16;

/// Build a `CreateProcess` command line whose `CommandLineToArgvW` parse is
/// exactly `program` followed by `args`. Works on UTF-16 so no path is lossily
/// converted. The program is always quoted and must not contain a quote.
///
/// `CommandLineToArgvW` で解析した結果が `program` とその直後の `args` に正確に一致する、
/// `CreateProcess` 用のコマンドラインを組み立てる。UTF-16 のまま扱い、パスの変換で情報を
/// 失わない。プログラム名は常に引用符で囲み、名前自体に引用符を含めることはできない。
pub(crate) fn windows_command_line(program: &[u16], args: &[Vec<u16>]) -> Result<Vec<u16>, String> {
    if program.is_empty() || program.contains(&QUOTE) {
        return Err("the browser executable path cannot be quoted safely".to_owned());
    }
    let mut line = Vec::with_capacity(program.len() + 2);
    line.push(QUOTE);
    line.extend_from_slice(program);
    line.push(QUOTE);
    for arg in args {
        if arg.contains(&0) {
            return Err("a browser argument contains a NUL character".to_owned());
        }
        line.push(b' ' as u16);
        append_quoted_argument(&mut line, arg);
    }
    Ok(line)
}

// 【補足】Windows では引数を配列ではなく 1 本の文字列として渡し、受け側（CommandLineToArgvW）が分割する。
// そのため空白・引用符・バックスラッシュを含む引数は、独特の規則でエスケープしないと別の引数に
// 分かれたり、引数を注入されたりする。規則:
// - 空・空白/タブ/改行・引用符を含むなら全体を "..." で囲む
// - 引用符の直前にある n 個のバックスラッシュは 2n+1 個にして \" とする
// - 閉じ引用符の直前の末尾バックスラッシュは 2 倍にする（閉じ引用符をエスケープしてしまわないため）
// - それ以外のバックスラッシュはそのまま
// 例: `a b\` → `"a b\\"`、`say"hi` → `"say\"hi"`、`C:\p\q`（特殊文字なし）→ そのまま
fn append_quoted_argument(line: &mut Vec<u16>, arg: &[u16]) {
    let needs_quotes = arg.is_empty()
        || arg
            .iter()
            .any(|&unit| matches!(unit, 0x20 | 0x09 | 0x0a | 0x0b) || unit == QUOTE);
    if needs_quotes {
        line.push(QUOTE);
    }
    let mut backslashes = 0usize;
    for &unit in arg {
        if unit == BACKSLASH {
            backslashes += 1;
        } else {
            if unit == QUOTE {
                // Double the preceding backslashes and escape the quote.
                // 引用符の直前のバックスラッシュを2倍にし、引用符をエスケープする。
                line.extend(std::iter::repeat_n(BACKSLASH, backslashes + 1));
            }
            backslashes = 0;
        }
        line.push(unit);
    }
    if needs_quotes {
        // Trailing backslashes before the closing quote must be doubled.
        // 閉じ引用符の直前にある末尾のバックスラッシュも2倍にする必要がある。
        line.extend(std::iter::repeat_n(BACKSLASH, backslashes));
        line.push(QUOTE);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn facts(
        elevated: bool,
        integrity_rid: u32,
        administrators: AdministratorsMembership,
        privileges: &[&str],
    ) -> TokenFacts {
        TokenFacts {
            elevated,
            integrity_rid,
            administrators,
            privileges: privileges.iter().map(|name| (*name).to_owned()).collect(),
        }
    }

    // 【補足】テスト用のトークン情報。elevated_admin は昇格した管理者 Driver、
    // standard_user は正しく権限を落とした派生トークンの典型例。
    fn elevated_admin() -> TokenFacts {
        facts(
            true,
            HIGH_INTEGRITY_RID,
            AdministratorsMembership::Enabled,
            &[
                "SeChangeNotifyPrivilege",
                "SeDebugPrivilege",
                "SeBackupPrivilege",
                "SeImpersonatePrivilege",
            ],
        )
    }

    fn standard_user() -> TokenFacts {
        facts(
            false,
            MEDIUM_INTEGRITY_RID,
            AdministratorsMembership::DenyOnly,
            &["SeChangeNotifyPrivilege", "SeShutdownPrivilege"],
        )
    }

    // 【補足】昇格していない Driver は自分のトークンをそのまま使う（従来の挙動を変えない）ことを検証。
    #[test]
    fn non_elevated_driver_keeps_its_own_token() {
        // A standard user, and an administrator's UAC-filtered token.
        // 標準ユーザーのトークンと、UAC でフィルターされた管理者のトークン。
        for driver in [
            facts(
                false,
                MEDIUM_INTEGRITY_RID,
                AdministratorsMembership::Absent,
                &["SeChangeNotifyPrivilege"],
            ),
            standard_user(),
        ] {
            assert_eq!(browser_launch_token(&driver), BrowserLaunchToken::Driver);
        }
    }

    // 【補足】昇格の指標（フラグ / Administrators 有効 / High 以上の整合性）のどれか 1 つだけでも
    // 標準ユーザートークンに切り替わることを、パターンごとに検証する。
    #[test]
    fn elevated_driver_uses_a_standard_user_token() {
        // Elevated administrator with UAC on.
        // UAC が有効な環境で昇格した管理者。
        assert_eq!(
            browser_launch_token(&elevated_admin()),
            BrowserLaunchToken::StandardUser
        );
        // Built-in Administrator or UAC off: Administrators enabled even if
        // TokenElevation were to report false.
        // 組み込み Administrator または UAC 無効時。TokenElevation が
        // 偽を報告したとしても Administrators グループは有効。
        let uac_off = facts(
            false,
            HIGH_INTEGRITY_RID,
            AdministratorsMembership::Enabled,
            &[],
        );
        assert_eq!(
            browser_launch_token(&uac_off),
            BrowserLaunchToken::StandardUser
        );
        // Each signal alone is enough.
        // どの指標もそれ単独で判定に十分。
        let admins_only = facts(
            false,
            MEDIUM_INTEGRITY_RID,
            AdministratorsMembership::Enabled,
            &[],
        );
        assert_eq!(
            browser_launch_token(&admins_only),
            BrowserLaunchToken::StandardUser
        );
        let high_only = facts(
            false,
            HIGH_INTEGRITY_RID,
            AdministratorsMembership::DenyOnly,
            &[],
        );
        assert_eq!(
            browser_launch_token(&high_only),
            BrowserLaunchToken::StandardUser
        );
        let system = facts(false, 0x4000, AdministratorsMembership::DenyOnly, &[]);
        assert_eq!(
            browser_launch_token(&system),
            BrowserLaunchToken::StandardUser
        );
        let elevated_only = facts(
            true,
            MEDIUM_INTEGRITY_RID,
            AdministratorsMembership::DenyOnly,
            &[],
        );
        assert_eq!(
            browser_launch_token(&elevated_only),
            BrowserLaunchToken::StandardUser
        );
    }

    // 【補足】正しく権限を落としたトークン（Administrators が拒否専用または無し、標準特権のみ）が
    // 受理されることを検証。許可リストの特権をすべて持っていても OK であることも確認する。
    #[test]
    fn verified_standard_user_token_is_accepted() {
        assert_eq!(
            validate_standard_user_token(&elevated_admin(), &standard_user()),
            Ok(())
        );
        let mut absent = standard_user();
        absent.administrators = AdministratorsMembership::Absent;
        assert_eq!(
            validate_standard_user_token(&elevated_admin(), &absent),
            Ok(())
        );
        let all_standard = facts(
            false,
            MEDIUM_INTEGRITY_RID,
            AdministratorsMembership::DenyOnly,
            STANDARD_USER_PRIVILEGES,
        );
        assert_eq!(
            validate_standard_user_token(&elevated_admin(), &all_standard),
            Ok(())
        );
    }

    // 【補足】派生トークンは TokenElevation フラグではなく、グループ所属で判定されることを検証。
    #[test]
    fn derived_token_is_judged_by_groups_not_the_inherited_elevation_flag() {
        // A SAFER token derived from an elevated token keeps TokenElevation
        // set; with Administrators deny-only, standard privileges, and Medium
        // integrity it is still a standard-user token.
        // 昇格トークンから作った SAFER トークンには TokenElevation が
        // 残る。Administrators が拒否専用で、特権は標準ユーザー相当、
        // 整合性レベルは中であれば、それでも標準ユーザートークンに該当する。
        let mut inherited_flag = standard_user();
        inherited_flag.elevated = true;
        assert_eq!(
            validate_standard_user_token(&elevated_admin(), &inherited_flag),
            Ok(())
        );
        let mut admin = standard_user();
        admin.administrators = AdministratorsMembership::Enabled;
        assert!(validate_standard_user_token(&elevated_admin(), &admin)
            .unwrap_err()
            .contains("Administrators enabled"));
    }

    // 【補足】整合性レベルが Medium を超える、または Driver 以上だと拒否されることを検証。
    #[test]
    fn derived_token_must_be_medium_or_lower_and_below_the_driver() {
        let mut high = standard_user();
        high.integrity_rid = HIGH_INTEGRITY_RID;
        assert!(validate_standard_user_token(&elevated_admin(), &high)
            .unwrap_err()
            .contains("above Medium"));
        let mut medium_plus = standard_user();
        medium_plus.integrity_rid = 0x2100;
        assert!(validate_standard_user_token(&elevated_admin(), &medium_plus).is_err());
        // An elevated-by-group Driver at Medium integrity cannot be protected
        // from a Medium browser by integrity ordering.
        // グループへの所属によって昇格と判定された Driver の整合性レベルが中なら、
        // 同じく中のブラウザーからは整合性レベルの順序だけでは保護できない。
        let medium_admin_driver = facts(
            false,
            MEDIUM_INTEGRITY_RID,
            AdministratorsMembership::Enabled,
            &[],
        );
        assert!(
            validate_standard_user_token(&medium_admin_driver, &standard_user())
                .unwrap_err()
                .contains("not below the Driver")
        );
    }

    // 【補足】管理者向けの危険な特権が 1 つでも残っていれば拒否され、エラー文にその特権名が入ることを検証。
    #[test]
    fn derived_token_must_not_keep_administrative_privileges() {
        for privilege in [
            "SeDebugPrivilege",
            "SeBackupPrivilege",
            "SeRestorePrivilege",
            "SeTakeOwnershipPrivilege",
            "SeImpersonatePrivilege",
            "SeCreateGlobalPrivilege",
            "SeLoadDriverPrivilege",
        ] {
            let mut derived = standard_user();
            derived.privileges.push(privilege.to_owned());
            let error = validate_standard_user_token(&elevated_admin(), &derived).unwrap_err();
            assert!(error.contains(privilege), "{error}");
        }
        assert_eq!(
            privileges_beyond_standard_user(&elevated_admin().privileges),
            vec![
                "SeDebugPrivilege",
                "SeBackupPrivilege",
                "SeImpersonatePrivilege"
            ]
        );
    }

    // 【補足】トークン作成失敗時のメッセージが、昇格トークンでの代替起動をしないと明示していることを検証。
    #[test]
    fn unavailable_token_message_refuses_the_elevated_fallback() {
        let message = standard_user_token_unavailable_message("SaferCreateLevel failed");
        assert!(message.contains("running elevated"));
        assert!(message.contains("SaferCreateLevel failed"));
        assert!(message.contains("refuses to run the browser with its elevated token"));
    }

    fn wide(text: &str) -> Vec<u16> {
        text.encode_utf16().collect()
    }

    fn command_line(program: &str, args: &[&str]) -> Result<String, String> {
        let args = args.iter().map(|arg| wide(arg)).collect::<Vec<_>>();
        windows_command_line(&wide(program), &args).map(|line| String::from_utf16(&line).unwrap())
    }

    /// Reference `CommandLineToArgvW` argument parser (post-2008 rules) used
    /// to prove the quoting round-trips.
    ///
    /// 引用符を付けた引数が元どおりに解析されることを確認するための、
    /// `CommandLineToArgvW` 引数解析の参照実装（2008年以降の規則）。
    fn parse_arguments(line: &str) -> Vec<String> {
        let chars = line.chars().collect::<Vec<_>>();
        let mut index = 0;
        // Program name: quoted or up to whitespace; no escape processing.
        // プログラム名は引用符で囲まれた範囲、または空白までを取る。エスケープは解釈しない。
        if chars.first() == Some(&'"') {
            index = 1;
            while index < chars.len() && chars[index] != '"' {
                index += 1;
            }
            index += 1;
        } else {
            while index < chars.len() && chars[index] != ' ' && chars[index] != '\t' {
                index += 1;
            }
        }
        let mut arguments = Vec::new();
        loop {
            while index < chars.len() && (chars[index] == ' ' || chars[index] == '\t') {
                index += 1;
            }
            if index >= chars.len() {
                return arguments;
            }
            let mut current = String::new();
            let mut quoted = false;
            while index < chars.len() {
                let ch = chars[index];
                if ch == '\\' {
                    let start = index;
                    while index < chars.len() && chars[index] == '\\' {
                        index += 1;
                    }
                    let count = index - start;
                    if index < chars.len() && chars[index] == '"' {
                        current.extend(std::iter::repeat_n('\\', count / 2));
                        if count % 2 == 1 {
                            current.push('"');
                            index += 1;
                        }
                    } else {
                        current.extend(std::iter::repeat_n('\\', count));
                    }
                    continue;
                }
                if ch == '"' {
                    if quoted && chars.get(index + 1) == Some(&'"') {
                        current.push('"');
                        index += 2;
                        continue;
                    }
                    quoted = !quoted;
                    index += 1;
                    continue;
                }
                if !quoted && (ch == ' ' || ch == '\t') {
                    break;
                }
                current.push(ch);
                index += 1;
            }
            arguments.push(current);
        }
    }

    // 【補足】空白・空文字・末尾バックスラッシュ・引用符・タブなど厄介な引数でも、
    // 組み立てたコマンドラインを参照パーサーで分解すると元の引数配列に戻る（往復一致）ことを検証。
    #[test]
    fn command_line_round_trips_browser_arguments() {
        let program = r"C:\Program Files\Google\Chrome\Application\chrome.exe";
        let args = [
            "--remote-debugging-port=0",
            r"--user-data-dir=C:\Users\Jane Doe\AppData\Local\CuaDriver\BrowserProfiles\isolated-1",
            "",
            r"trailing\",
            r"spaced trailing\\",
            r#"quote"inside"#,
            r#"back\"slash"#,
            "tab\there",
            "about:blank",
        ];
        let line = command_line(program, &args).expect("quotable");
        assert!(line.starts_with(&format!("\"{program}\" ")));
        assert_eq!(parse_arguments(&line), args);
    }

    // 【補足】特殊文字を含まない引数は余計な引用符を付けず、そのまま出力されることを検証。
    #[test]
    fn simple_arguments_stay_unquoted() {
        assert_eq!(
            command_line(r"C:\b.exe", &["--no-first-run", r"C:\p\q"]).unwrap(),
            r#""C:\b.exe" --no-first-run C:\p\q"#
        );
    }

    // 【補足】引用符を含むプログラム名・空のプログラム名・NUL 文字を含む引数は安全に表現できないため拒否されることを検証。
    #[test]
    fn command_line_rejects_unquotable_input() {
        assert!(command_line(r#"C:\bad"name.exe"#, &[]).is_err());
        assert!(command_line("", &[]).is_err());
        let nul = vec![wide("a\0b")];
        assert!(windows_command_line(&wide(r"C:\b.exe"), &nul).is_err());
    }
}
