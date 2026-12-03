//! Persistent stable/nightly update-channel preference.
//!
//! 安定版またはナイトリー版という更新チャネルの選択を保存する。

// 【補足】このファイルの役割: 自動更新でどちらの系列（stable = 正式リリース / nightly = 毎晩のビルド）を
// 追うかを、ユーザーのホーム配下のファイル `release-channel` に 1 行テキストで保存・読込する。
// - 書き込み: cli.rs の更新チャネル設定サブコマンドから `set()` が呼ばれる。
// - 読み込み: version_check.rs が `selected()` で選択中チャネルを取得し、GitHub Releases のどのタグ
//   （stable 用 / nightly 用のプレフィックス）を最新版候補にするかを決める。
// - `from_version()` は「今動いているバイナリ自身のバージョン文字列」からチャネルを判定する
//   （version_check.rs で、選択中チャネルと現在のチャネルがずれていないかの判定に使う）。
// ファイルが無ければ stable 扱い（初期状態）。

use std::fmt;
use std::path::PathBuf;
use std::str::FromStr;

// 【補足】保存ファイル名。保存先ディレクトリは state_path() で決まる。
pub const FILE_NAME: &str = "release-channel";

// 【補足】更新チャネル。Rust の enum は Java の enum に近いが、ここでは値を持たない単純な列挙。
// `serde::Serialize` + `rename_all = "snake_case"` により JSON 出力時は "stable" / "nightly" になる。
// `Copy` を derive しているので、Java のプリミティブのように値渡しでコピーされる。
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ReleaseChannel {
    Stable,
    Nightly,
}

impl ReleaseChannel {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Stable => "stable",
            Self::Nightly => "nightly",
        }
    }

    // 【補足】バージョン文字列（semver）からチャネルを判定する。判定ルール:
    //   1. "0.19.3" のようにプレリリース部（`-...`）もビルドメタデータ（`+...`）も無い → Stable
    //   2. "0.19.4-nightly.20260812.42" のように `-nightly.<8 桁の日付>.<先頭 0 なしの実行番号>` → Nightly
    //   3. それ以外（"-dev"、"+build" 付き、形式崩れ）→ None（どちらでもない＝ローカルビルド等）
    // `parsed.to_string() == version` は、パース後に再文字列化して元と一致するか＝表記ゆれ
    // （先頭 0 など）が無い正規形かを確認している。`?` は Option が None なら即 None を返す演算子。
    pub fn from_version(version: &str) -> Option<Self> {
        let parsed = semver::Version::parse(version).ok()?;
        if parsed.build.is_empty() && parsed.pre.is_empty() && parsed.to_string() == version {
            Some(Self::Stable)
        } else if parsed.build.is_empty()
            && parsed.to_string() == version
            && is_canonical_nightly_prerelease(parsed.pre.as_str())
        {
            Some(Self::Nightly)
        } else {
            None
        }
    }
}

// 【補足】プレリリース部が "nightly.YYYYMMDD.N" の正規形かを確認する。
// `let Some(x) = ... else { return false; };` は Rust の let-else 構文で、パターンに合わなければ
// else 節で早期 return する（Java のガード節に相当）。
fn is_canonical_nightly_prerelease(value: &str) -> bool {
    let Some(suffix) = value.strip_prefix("nightly.") else {
        return false;
    };
    let Some((date, run)) = suffix.split_once('.') else {
        return false;
    };
    date.len() == 8
        && date.bytes().all(|byte| byte.is_ascii_digit())
        && !run.is_empty()
        && run.bytes().all(|byte| byte.is_ascii_digit())
        && !run.starts_with('0')
}

impl Default for ReleaseChannel {
    fn default() -> Self {
        Self::Stable
    }
}

impl fmt::Display for ReleaseChannel {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

// 【補足】`"nightly".parse::<ReleaseChannel>()` を可能にする実装（Java の valueOf に近い）。
// ファイル末尾の改行を許すため trim() してから比較する。未知の値はエラー文字列を返す。
impl FromStr for ReleaseChannel {
    type Err = String;

    fn from_str(value: &str) -> Result<Self, Self::Err> {
        match value.trim() {
            "stable" => Ok(Self::Stable),
            "nightly" => Ok(Self::Nightly),
            other => Err(format!(
                "invalid release channel {other:?}; expected `stable` or `nightly`"
            )),
        }
    }
}

// 【補足】保存されているチャネルを返す。version_check.rs から呼ばれる。
pub fn selected() -> Result<ReleaseChannel, String> {
    let path = state_path()?;
    selected_at(&path)
}

// 【補足】パスを引数で受け取る版（テストで一時ディレクトリを渡すため分離している）。
// ファイルが存在しない（NotFound）ときはエラーにせず Stable を既定値として返す。
// それ以外の読み取りエラー（権限不足など）は呼び出し元にエラーとして返す。
fn selected_at(path: &std::path::Path) -> Result<ReleaseChannel, String> {
    match std::fs::read_to_string(path) {
        Ok(raw) => raw.parse(),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(ReleaseChannel::Stable),
        Err(error) => Err(format!(
            "cannot read release channel at {}: {error}",
            path.display()
        )),
    }
}

// 【補足】チャネルを保存する。cli.rs の更新チャネル設定コマンドから呼ばれる。
pub fn set(channel: ReleaseChannel) -> Result<(), String> {
    let path = state_path()?;
    set_at(&path, channel)
}

// 【補足】アトミックな書き込み手順:
//   1. 親ディレクトリを作成（無ければ）
//   2. 同じディレクトリに `.release-channel.tmp-<PID>` という一時ファイルを書く
//   3. rename で正規のパスに置き換える（同一ディレクトリ内の rename は原子的なので、
//      読み手が書きかけのファイルを見ることがない）
// PID を一時ファイル名に含めるのは、複数プロセスが同時に書いても一時ファイルが衝突しないようにするため。
fn set_at(path: &std::path::Path, channel: ReleaseChannel) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| "release-channel path has no parent".to_owned())?;
    std::fs::create_dir_all(parent)
        .map_err(|error| format!("cannot create {}: {error}", parent.display()))?;

    let temporary = parent.join(format!(".{FILE_NAME}.tmp-{}", std::process::id()));
    std::fs::write(&temporary, format!("{}\n", channel.as_str()))
        .map_err(|error| format!("cannot write {}: {error}", temporary.display()))?;
    if let Err(error) = std::fs::rename(&temporary, &path) {
        // std::fs::rename cannot replace an existing destination on Windows.
        // Keep partial contents out of the canonical path on all platforms.
        // Windows の std::fs::rename では、移動先に既存のファイルがあると
        // 置き換えられない。どのプラットフォームでも正規のパスに書きかけの内容を残さない。
        if path.exists() {
            std::fs::remove_file(&path)
                .map_err(|remove| format!("cannot replace {}: {remove}", path.display()))?;
            std::fs::rename(&temporary, &path)
                .map_err(|move_error| format!("cannot replace {}: {move_error}", path.display()))?;
        } else {
            return Err(format!("cannot persist {}: {error}", path.display()));
        }
    }
    Ok(())
}

// 【補足】保存先パスを決める。優先順位:
//   1. 環境変数 CUA_DRIVER_RS_HOME があればその直下（テストや開発用の上書き）
//   2. HOME（Unix）または USERPROFILE（Windows）配下の、bundle.rs が決めるサブディレクトリ
//      （リリース版とローカルビルド版で別ディレクトリになる）
pub fn state_path() -> Result<PathBuf, String> {
    if let Some(home) = std::env::var_os("CUA_DRIVER_RS_HOME") {
        return Ok(PathBuf::from(home).join(FILE_NAME));
    }
    let root = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .ok_or_else(|| "neither HOME nor USERPROFILE is set".to_owned())?;
    Ok(PathBuf::from(root)
        .join(crate::bundle::user_home_subdirectory())
        .join(FILE_NAME))
}

#[cfg(test)]
mod tests {
    use super::*;

    // 【補足】文字列からの変換は "stable" / "nightly" のみ受け付け（末尾改行は許容）、
    // "beta" や空文字はエラーになることを確認する。保存ファイルが壊れていたら気付けるようにするため。
    #[test]
    fn strict_channel_vocabulary() {
        assert_eq!("stable".parse(), Ok(ReleaseChannel::Stable));
        assert_eq!("nightly\n".parse(), Ok(ReleaseChannel::Nightly));
        assert!("beta".parse::<ReleaseChannel>().is_err());
        assert!("".parse::<ReleaseChannel>().is_err());
    }

    // 【補足】バージョン文字列からのチャネル判定が厳密であること（"-dev"、"+build"、
    // 実行番号の先頭 0 などは None）を確認する。誤判定すると別チャネルの更新を勧めてしまうため。
    #[test]
    fn current_channel_uses_strict_version_shape() {
        assert_eq!(
            ReleaseChannel::from_version("0.19.3"),
            Some(ReleaseChannel::Stable)
        );
        assert_eq!(
            ReleaseChannel::from_version("0.19.4-nightly.20260812.42"),
            Some(ReleaseChannel::Nightly)
        );
        assert_eq!(ReleaseChannel::from_version("0.19.4-dev"), None);
        assert_eq!(ReleaseChannel::from_version("0.19.4-nightly.foo"), None);
        assert_eq!(ReleaseChannel::from_version("0.19.4+build"), None);
        assert_eq!(
            ReleaseChannel::from_version("0.19.4-nightly.20260812.0"),
            None
        );
    }

    // 【補足】ファイルが無いと Stable になること、保存→読込で値が往復（round trip）すること、
    // 既存ファイルの上書き（rename の置き換え経路）が動くことを、一時ディレクトリで確認する。
    #[test]
    fn missing_state_defaults_stable_and_valid_state_round_trips() {
        let root = tempfile::tempdir().expect("tempdir");
        let path = root.path().join(FILE_NAME);
        assert_eq!(selected_at(&path), Ok(ReleaseChannel::Stable));
        set_at(&path, ReleaseChannel::Nightly).expect("persist nightly");
        assert_eq!(selected_at(&path), Ok(ReleaseChannel::Nightly));
        set_at(&path, ReleaseChannel::Stable).expect("persist stable");
        assert_eq!(selected_at(&path), Ok(ReleaseChannel::Stable));
    }
}
