//! Linux installed-app enumeration via the XDG Desktop Entry Specification.
//!
//! Scans `.desktop` files in the standard XDG application directories and
//! parses each `[Desktop Entry]` section for `Name`, `Exec`, `NoDisplay`,
//! `Hidden`, and `Type` per
//! <https://specifications.freedesktop.org/desktop-entry-spec/latest/>.
//!
//! XDG Desktop Entry Specification に従って Linux のインストール済みアプリケーションを列挙する。
//!
//! 標準の XDG アプリケーションディレクトリ内の `.desktop` ファイルを
//! 走査し、各 `[Desktop Entry]` セクションから `Name`、
//! `Exec`、`NoDisplay`、`Hidden`、`Type` を読み取る。仕様は <
//! https://specifications.freedesktop.org/desktop-entry-spec/latest/> を参照。

// 【補足】このファイルの役割: Linux デスクトップの「アプリ一覧」を作る。デスクトップ環境のメニューに
// 出るアプリは `.desktop` という INI 形式のテキストファイル（表示名・起動コマンド等）で定義されているので、
// それを読み取って InstalledApp の配列にする。
// 主な呼び出し元（`tools/impl_.rs`）:
// - `ListAppsTool::invoke()`（list_apps ツール）: 実行中プロセスと合わせてアプリ一覧を AI に返す。
// - `LaunchAppTool::invoke()`（launch_app ツール）: PATH 上に実行ファイルが無い名前を、ここの一覧と照合し
//   `launch_path`（Exec= の内容）で起動する。
// macOS の Bundle ID に相当する識別子として desktop file id を `bundle_id` に入れ、ツールの出力形式を OS 間で揃えている。

use std::fs;
use std::path::{Path, PathBuf};

/// Parsed metadata for an installed application's `.desktop` launcher.
///
/// インストール済みアプリケーションの `.desktop` ランチャーから読み取ったメタデータ。
#[derive(Debug, Clone)]
pub struct InstalledApp {
    /// Display name from the `Name=` key (best localized variant we can read).
    ///
    /// `Name=` キーの表示名。読み取れるもののうち、現在の言語に最もよく合う値を使う。
    pub name: String,
    /// The freedesktop "desktop file id" — the `.desktop` file's path
    /// relative to its XDG `applications/` root, with the `.desktop`
    /// suffix stripped and path separators replaced with `-`.
    /// E.g. `org.gnome.Calculator.desktop` → `org.gnome.Calculator`;
    /// `kde4/konqbrowser.desktop` → `kde4-konqbrowser`.
    ///
    /// freedesktop の「desktop file id」。`.desktop` ファイルの
    /// パスを XDG の `applications/` ルートからの相対パスにし、
    /// `.desktop` の接尾辞を除いてパス区切りを `-` に置き換える。
    /// たとえば `org.gnome.Calculator.desktop` は `org.gnome.Calculator`、
    /// `kde4/konqbrowser.desktop` は `kde4-konqbrowser` になる。
    pub bundle_id: String,
    /// Path the launcher would run — the unexpanded first token of `Exec=`
    /// (field codes like `%U`, `%f` stripped). Pass to `launch_app(launch_path=...)`.
    ///
    /// ランチャーが実行するパス。`Exec=` の先頭トークンを展開せずに使い、`%U`、
    /// `%f` などのフィールドコードは取り除く。`launch_app(launch_path=...)` に渡す。
    pub launch_path: String,
    /// RFC3339 timestamp from the `.desktop` file's filesystem mtime, or
    /// `None` if the metadata could not be read.
    ///
    /// `.desktop` ファイルの最終更新時刻を RFC3339 形式で
    /// 表したもの。メタデータを読めない場合は `None`。
    /// 【補足】名前は last_used だが、実際は「アプリを最後に使った時刻」ではなく
    /// `.desktop` ファイルの更新時刻（通常はインストール・更新時）。他 OS 版と出力項目名を揃えるための近似値。
    pub last_used: Option<String>,
}

/// Return every visible application installed on the system.
///
/// Filters out entries with `NoDisplay=true`, `Hidden=true`, or `Type!=Application`.
/// XDG search order: `$XDG_DATA_HOME/applications` (defaults to
/// `~/.local/share/applications`), then each `$XDG_DATA_DIRS` entry's
/// `applications/` subdir (defaults to
/// `/usr/local/share/applications:/usr/share/applications`).
///
/// システムにインストールされた、表示対象のアプリケーションをすべて返す。
///
/// `NoDisplay=true`、`Hidden=true`、`Type!=Application` の項目は
/// 除外する。XDG の検索順は、まず `$XDG_DATA_HOME/applications`
/// （既定は `~/.local/share/applications`）、次に `$XDG_DATA_DIRS`
/// 各項目の `applications/` サブディレクトリ（既定は
/// `/usr/local/share/applications:/usr/share/applications`）。
// 【補足】処理の流れ:
// 1. `xdg_application_dirs()` で検索ディレクトリを優先順に得る。
// 2. 各ディレクトリ直下の `*.desktop` を読み、`parse_desktop_file()` で表示対象のものだけ InstalledApp にする。
// 3. 同じ desktop file id は最初に見つかったもの（＝ユーザー用）を採用する（HashMap の entry API で「無ければ挿入」）。
// 4. 表示名の大文字小文字を無視した順で並べて返す。
// 【補足】`fs::read_dir` はサブディレクトリを再帰しないため、`applications/` 直下のファイルだけが対象になる
// （`desktop_file_id()` の入れ子対応は、この関数からは実質使われない）。
pub fn list_installed_apps() -> Vec<InstalledApp> {
    let mut seen: std::collections::HashMap<String, InstalledApp> =
        std::collections::HashMap::new();
    for root in xdg_application_dirs() {
        let Ok(entries) = fs::read_dir(&root) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("desktop") {
                continue;
            }
            let id = desktop_file_id(&root, &path);
            if id.is_empty() {
                continue;
            }
            let Some(app) = parse_desktop_file(&path, &id) else {
                continue;
            };
            // Per the spec, user-scope files (XDG_DATA_HOME) override
            // system-scope ones with the same desktop file id.
            // xdg_application_dirs already yields user-scope first, so
            // insert-if-absent gives us the precedence right.
            // 仕様では、同じ desktop file id のファイルが
            // あればユーザー用（XDG_DATA_HOME）がシステム用に優先する。
            // xdg_application_dirs はユーザー用から順に列挙するため、
            // 未登録の場合だけ挿入すれば正しい優先順位になる。
            seen.entry(app.bundle_id.clone()).or_insert(app);
        }
    }
    let mut out: Vec<InstalledApp> = seen.into_values().collect();
    out.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    out
}

/// Build the search-path list per the XDG Base Directory Specification.
///
/// XDG Base Directory Specification に従って検索パスの一覧を組み立てる。
// 【補足】環境変数が未設定のときは XDG 仕様の既定値を使う。HOME も無い場合（systemd サービス等）は
// ユーザー用ディレクトリを省き、システム用だけを返す。
fn xdg_application_dirs() -> Vec<PathBuf> {
    let mut out = Vec::new();
    let home = std::env::var("HOME").unwrap_or_default();
    let xdg_data_home = std::env::var("XDG_DATA_HOME").unwrap_or_else(|_| {
        if home.is_empty() {
            String::new()
        } else {
            format!("{home}/.local/share")
        }
    });
    if !xdg_data_home.is_empty() {
        out.push(PathBuf::from(format!("{xdg_data_home}/applications")));
    }
    let xdg_data_dirs =
        std::env::var("XDG_DATA_DIRS").unwrap_or_else(|_| "/usr/local/share:/usr/share".to_owned());
    for d in xdg_data_dirs.split(':').filter(|s| !s.is_empty()) {
        out.push(PathBuf::from(format!("{d}/applications")));
    }
    out
}

/// Compute the canonical "desktop file id" per the freedesktop Desktop Entry
/// spec: the path of the `.desktop` file relative to its XDG `applications/`
/// root, with the `.desktop` suffix stripped and any path separators replaced
/// with `-`. This is what associations/launchers reference and guarantees
/// uniqueness across nested category dirs (e.g. `category/foo.desktop` →
/// `category-foo`, distinct from a sibling `foo.desktop` → `foo`).
///
/// Returns an empty string when `path` is not under `root` or has no
/// `.desktop` suffix.
///
/// freedesktop の Desktop Entry 仕様に従って「desktop file id」を求める。
/// `.desktop` ファイルのパスを XDG の `applications/` ルートからの
/// 相対パスにし、`.desktop` 接尾辞を取り除き、パス区切りを `-` に置き換える。
/// 関連付けやランチャーが使う識別子で、カテゴリーディレクトリが入れ子でも
/// 一意になる。たとえば `category/foo.desktop` は `category-foo` となり、
/// 同じ階層の `foo.desktop` から得る `foo` と区別できる。
///
/// `path` が `root` の下にない場合や `.desktop`
/// 接尾辞を持たない場合は空文字列を返す。
fn desktop_file_id(root: &Path, path: &Path) -> String {
    let rel = match path.strip_prefix(root) {
        Ok(r) => r,
        Err(_) => return String::new(),
    };
    let rel_str = match rel.to_str() {
        Some(s) => s,
        None => return String::new(),
    };
    let stem = match rel_str.strip_suffix(".desktop") {
        Some(s) => s,
        None => return String::new(),
    };
    // Use forward slash as the canonical separator (Linux only — `Path`
    // separators are always `/` here, but normalize defensively).
    // 正式な区切り文字にはスラッシュを使う。Linux 専用なので `Path` の
    // 区切り文字は常に `/` だが、念のため正規化する。
    stem.replace(std::path::MAIN_SEPARATOR, "-")
        .replace('/', "-")
}

/// Parse a `.desktop` file. Returns `None` for entries the caller should skip
/// (`NoDisplay=true`, `Hidden=true`, `Type!=Application`, missing `Exec` or `Name`).
///
/// `bundle_id` is the precomputed desktop file id (see `desktop_file_id`).
///
/// `.desktop` ファイルを解析する。`NoDisplay=true`、`Hidden=true`、`Type!=Application`、
/// `Exec` または `Name` の欠落など、呼び出し元がスキップすべき項目では `None` を返す。
///
/// `bundle_id` は計算済みの desktop file id（`desktop_file_id` を参照）。
// 【補足】Type が空（キーが無い）の場合は Application とみなして受け入れる、やや寛容な判定。
// Exec= から抽出した起動コマンドが空になるもの（例: `Exec=%U` だけ）は起動できないので除外する。
fn parse_desktop_file(path: &Path, bundle_id: &str) -> Option<InstalledApp> {
    let text = fs::read_to_string(path).ok()?;
    let entry = extract_desktop_entry_section(&text)?;

    if bool_key(&entry, "NoDisplay") || bool_key(&entry, "Hidden") {
        return None;
    }
    let type_ = string_key(&entry, "Type").unwrap_or_default();
    if !type_.is_empty() && type_ != "Application" {
        return None;
    }

    let name = string_key(&entry, "Name")?;
    let exec_raw = string_key(&entry, "Exec")?;
    let launch_path = strip_exec_field_codes(&exec_raw);
    if launch_path.is_empty() {
        return None;
    }

    if bundle_id.is_empty() {
        return None;
    }
    let bundle_id = bundle_id.to_owned();

    let last_used = fs::metadata(path)
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| unix_secs_to_rfc3339(d.as_secs() as i64));

    Some(InstalledApp {
        name,
        bundle_id,
        launch_path,
        last_used,
    })
}

/// Return the `[Desktop Entry]` section's key/value lines as one blob.
/// We only need a flat string lookup, so a Vec<(String, String)> is overkill —
/// pull the section into a `String` and let `string_key` re-scan it.
///
/// `[Desktop Entry]` セクションのキーと値の行を1つの文字列にまとめて返す。
/// 必要なのは単純な文字列検索だけで、Vec<(String, String)> を作る必要は
/// ない。このセクションを `String` に読み込み、`string_key` で走査し直す。
fn extract_desktop_entry_section(text: &str) -> Option<String> {
    let mut in_section = false;
    let mut out = String::new();
    for line in text.lines() {
        let trimmed = line.trim();
        if let Some(header) = trimmed.strip_prefix('[').and_then(|h| h.strip_suffix(']')) {
            in_section = header == "Desktop Entry";
            continue;
        }
        if in_section && !trimmed.is_empty() && !trimmed.starts_with('#') {
            out.push_str(line);
            out.push('\n');
        }
    }
    if out.is_empty() {
        None
    } else {
        Some(out)
    }
}

// 【補足】セクション文字列からキーの値を取り出す。候補を優先順に試す。
// 例: LANG=ja_JP.UTF-8、key=Name の場合 → `Name[ja_JP]=` → `Name[ja]=` → `Name=` の順。
// LANG が空なら候補が `Name[]=` になるので、それは飛ばして `Name=` だけを見る。
// 値が空の行は採用せず、次の候補へ進む。
fn string_key(section: &str, key: &str) -> Option<String> {
    // Prefer a localized variant matching $LANG when present (`Key[xx]=...`).
    // Fall back to the bare `Key=...`. We only look at the language root
    // (everything before the first `.` or `_`), so `en_US.UTF-8` matches `en`.
    // $LANG に合うローカライズ版の値があれば優先する（`Key[xx]=...`）。
    // なければ言語指定のない `Key=...` を使う。最初の `.` または `_` より前に
    // ある言語名だけを見るため、`en_US.UTF-8` は `en` に一致する。
    // 【補足】実装はもう少し細かい: まず `.` か `@` より前（例 `en_US`）で探し、次に `_` より前（例 `en`）で探す。
    let lang = std::env::var("LANG").unwrap_or_default();
    let lang_root: String = lang
        .split(|c: char| c == '.' || c == '@')
        .next()
        .unwrap_or("")
        .to_owned();
    let lang_short: String = lang_root.split('_').next().unwrap_or("").to_owned();

    let candidates = [
        format!("{key}[{lang_root}]="),
        format!("{key}[{lang_short}]="),
        format!("{key}="),
    ];
    for cand in &candidates {
        if cand.starts_with(&format!("{key}[]=")) {
            continue;
        }
        for line in section.lines() {
            if let Some(rest) = line.strip_prefix(cand.as_str()) {
                let value = rest.trim_end_matches('\r').to_owned();
                if !value.is_empty() {
                    return Some(value);
                }
            }
        }
    }
    None
}

// 【補足】値が "true"（大文字小文字無視）のときだけ true。キーが無ければ false。
fn bool_key(section: &str, key: &str) -> bool {
    string_key(section, key)
        .map(|v| v.eq_ignore_ascii_case("true"))
        .unwrap_or(false)
}

/// Strip XDG `Exec=` field codes (`%f`, `%F`, `%u`, `%U`, `%i`, `%c`, `%k`)
/// and return only the program token. We deliberately don't try to honor
/// quoted argv reconstruction — the caller passes the result to
/// `launch_app(launch_path=...)`, which spawns it through `sh -c`.
///
/// XDG の `Exec=` からフィールドコード（`%f`、`%F`、`%u`、`%U`、
/// `%i`、`%c`、`%k`）を取り除き、プログラム名のトークンだけを返す。
/// 引用符を考慮した argv の再構成は行わない。呼び出し元は結果を
/// `launch_app(launch_path=...)` に渡し、そこで `sh -c` を通じて起動するため。
/// 【注意: 実装との差異】「プログラム名のトークンだけを返す」とあるが、実装は `%` + 1 文字を除去するだけで、
/// 他の引数は残す（テストのとおり `xterm -e %F` → `xterm -e`）。また `%%`（リテラルの %）も除去される。
fn strip_exec_field_codes(exec: &str) -> String {
    let mut out = String::with_capacity(exec.len());
    let mut chars = exec.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '%' {
            // Consume the field-code letter, drop both.
            // フィールドコードの英字を読み進め、パーセント記号とともに捨てる。
            chars.next();
            continue;
        }
        out.push(c);
    }
    out.trim().to_owned()
}

/// Format Unix epoch seconds as `YYYY-MM-DDTHH:MM:SSZ` (UTC).
///
/// Unix エポックからの秒数を UTC の `YYYY-MM-DDTHH:MM:SSZ` 形式に変換する。
// 【補足】外部の日時ライブラリ（chrono 等）に依存せず、エポック秒から暦日を計算する。
// `div_euclid`/`rem_euclid` は負の値でも余りが 0 以上になる割り算（1970 年以前の時刻対策）。
fn unix_secs_to_rfc3339(secs: i64) -> String {
    let days = secs.div_euclid(86_400);
    let seconds_of_day = secs.rem_euclid(86_400);
    let hour = seconds_of_day / 3600;
    let minute = (seconds_of_day % 3600) / 60;
    let second = seconds_of_day % 60;

    // Howard Hinnant's civil-from-days algorithm.
    // Howard Hinnant の civil-from-days アルゴリズム。
    // 【補足】1970-01-01 からの日数を、3 月始まりの暦（うるう日が年末に来るので計算が簡単）で
    // 400 年周期（era、146,097 日）→ 周期内の年（yoe）→ 年内の日（doy）→ 月（mp）・日（d）と分解し、
    // 最後に 1〜2 月を翌年扱いから通常の暦に戻す。
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };

    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}Z",
        y, m, d, hour, minute, second
    )
}

// 【補足】.desktop 解析の単体テスト。一部のテストは一時ディレクトリに実ファイルを書いて parse_desktop_file を通す。
#[cfg(test)]
mod tests {
    use super::*;

    // 【補足】Exec= のフィールドコード（%U 等）が除去され、前後の空白も削られること。
    #[test]
    fn strips_field_codes() {
        assert_eq!(strip_exec_field_codes("firefox %U"), "firefox");
        assert_eq!(
            strip_exec_field_codes("/usr/bin/gedit %f"),
            "/usr/bin/gedit"
        );
        assert_eq!(strip_exec_field_codes("xterm -e %F"), "xterm -e");
    }

    // 【補足】NoDisplay=true のヘルパーアプリが一覧から外れること（メニューに出ない内部用アプリを AI に見せない）。
    #[test]
    fn skips_nodisplay_entry() {
        let body = "\
[Desktop Entry]
Type=Application
Name=Hidden Helper
Exec=/usr/libexec/helper
NoDisplay=true
";
        let dir = std::env::temp_dir().join(format!("cua-driver-rs-test-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let path = dir.join("hidden-helper.desktop");
        std::fs::write(&path, body).unwrap();
        assert!(parse_desktop_file(&path, "hidden-helper").is_none());
        let _ = std::fs::remove_file(&path);
    }

    // 【補足】最小限のエントリから名前・起動パス・ID が正しく取り出せること。
    #[test]
    fn parses_minimal_entry() {
        let body = "\
[Desktop Entry]
Type=Application
Name=Demo App
Exec=/opt/demo/bin/demo %U
";
        let dir = std::env::temp_dir().join(format!("cua-driver-rs-test-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let path = dir.join("demo-app.desktop");
        std::fs::write(&path, body).unwrap();
        let parsed = parse_desktop_file(&path, "demo-app").expect("parses");
        assert_eq!(parsed.name, "Demo App");
        assert_eq!(parsed.launch_path, "/opt/demo/bin/demo");
        assert_eq!(parsed.bundle_id, "demo-app");
        let _ = std::fs::remove_file(&path);
    }

    // 【補足】desktop file id の計算: 直下のファイル、入れ子のファイル、ルート外のファイルの 3 パターン。
    #[test]
    fn desktop_file_id_flat() {
        let root = Path::new("/usr/share/applications");
        let path = Path::new("/usr/share/applications/firefox.desktop");
        assert_eq!(desktop_file_id(root, path), "firefox");
    }

    #[test]
    fn desktop_file_id_nested_disambiguates() {
        // Two distinct .desktop files that would have collided under the
        // old `file_stem()`-only scheme now get unique ids.
        // 従来の `file_stem()` だけを使う方式では衝突し
        // ていた2つの .desktop ファイルにも、一意の ID が付く。
        let root = Path::new("/usr/share/applications");
        let flat = Path::new("/usr/share/applications/foo.desktop");
        let nested = Path::new("/usr/share/applications/category/foo.desktop");
        assert_eq!(desktop_file_id(root, flat), "foo");
        assert_eq!(desktop_file_id(root, nested), "category-foo");
        assert_ne!(
            desktop_file_id(root, flat),
            desktop_file_id(root, nested),
            "nested .desktop entries must not collide with flat ones"
        );
    }

    #[test]
    fn desktop_file_id_returns_empty_outside_root() {
        let root = Path::new("/usr/share/applications");
        let other = Path::new("/opt/something.desktop");
        assert_eq!(desktop_file_id(root, other), "");
    }

    #[test]
    fn rfc3339_known_epoch() {
        // 1234567890 → 2009-02-13T23:31:30Z
        // 【補足】既知のエポック秒と UTC 日時の対応で、自前の暦計算が正しいことを確認する。
        assert_eq!(unix_secs_to_rfc3339(1_234_567_890), "2009-02-13T23:31:30Z");
    }
}
