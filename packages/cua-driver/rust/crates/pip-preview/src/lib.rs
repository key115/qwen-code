//! Local window-preview configuration and platform backend compatibility.
//!
//! ローカルのウィンドウプレビューの設定と、各プラットフォームのバックエンドの互換処理。

// 【補足】このファイルの役割: PiP（Picture-in-Picture）プレビュー＝エージェントが操作中のウィンドウを
// 小さなフローティングウィンドウで人間に見せる機能の「設定」部分だけを持つ小さなクレート。
// - 設定ファイル `~/.cua-driver/config.json` の読み書き（default_config_path / read_config_value / write_config_key）
// - PiP のサイズ・位置（PipGeometry）と有効/無効（PipConfig）の解析
// 主な利用元: cua-driver/src/main.rs（起動時に from_args_and_file）、各 OS の set_config / get_config ツール
// （例 platform-macos/src/tools/set_config.rs）、各 OS の pip モジュール（描画の実装）。
// OS 依存の描画コードを持たないので、全プラットフォームから共通に使える。

/// Canonical `~/.cua-driver/config.json` path matching what the per-platform
/// `set_config` tools write to. Resolves `$HOME` first (Unix/macOS) and falls
/// back to `%USERPROFILE%` (Windows, where `HOME` is usually unset). Returns
/// `None` when neither is set (sandboxed CI).
///
/// プラットフォーム別の `set_config` ツールが書き込む設定ファイル
/// `~/.cua-driver/config.json` の正規パス。まず Unix／macOS の `$HOME` を調べ、
/// なければ Windows の `%USERPROFILE%` を試す（Windows では通常 `HOME` は
/// 未設定）。サンドボックス内の CI など、どちらもない環境では `None` を返す。
pub fn default_config_path() -> Option<std::path::PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(|h| {
            std::path::PathBuf::from(h)
                .join(".cua-driver")
                .join("config.json")
        })
}

/// Read a single key from `~/.cua-driver/config.json` as a raw JSON value,
/// returning `None` when the file is missing/malformed or the key is absent.
/// Used by the per-platform `load_driver_config` helpers to rehydrate the
/// in-memory `DriverConfig` at process startup so `set_config` writes survive
/// across stateless `cua-driver call` invocations.
///
/// `~/.cua-driver/config.json` から指定キーの値を生の JSON として一つ読み取る。
/// ファイルがない、形式不正、またはキーがない場合は `None` を返す。
/// 各プラットフォームの `load_driver_config` は起動時にこれを使い、
/// メモリ上の `DriverConfig` を復元する。こうして `set_config` の設定が、
/// 状態を共有しない複数回の `cua-driver call` にも引き継がれる。
pub fn read_config_value(key: &str) -> Option<serde_json::Value> {
    let path = default_config_path()?;
    let text = std::fs::read_to_string(&path).ok()?;
    let json: serde_json::Value = serde_json::from_str(&text).ok()?;
    json.get(key).cloned()
}

/// Merge a single `key`/`value` into `~/.cua-driver/config.json`,
/// preserving any other keys that are already there. Used by the
/// per-platform `set_config` tools to persist `experimental_pip` /
/// `experimental_pip_geometry` so the next daemon restart picks them up.
///
/// `~/.cua-driver/config.json` に `key` と `value` の組を
/// 一つ書き込み、既存の他のキーは保持する。プラットフォーム別の
/// `set_config` が `experimental_pip` と `experimental_pip_geometry` を
/// 保存し、デーモンの次回起動時に反映させるために使う。
///
/// 【補足】手順: 1) 既存ファイルがあれば読み込み、読めない・壊れていれば空オブジェクト `{}` から始める
/// 2) key だけ上書き 3) 親ディレクトリ `~/.cua-driver` を必要なら作成 4) 整形 JSON で丸ごと書き戻す。
/// 壊れたファイルは他のキーごと上書きされる点と、一時ファイル経由の原子的書き込みではない点に注意。
/// エラーは anyhow ではなく String で返す（ツールの応答メッセージにそのまま使うため【推測】）。
pub fn write_config_key(key: &str, value: serde_json::Value) -> Result<(), String> {
    let path = default_config_path().ok_or_else(|| "$HOME is not set".to_string())?;
    let mut json: serde_json::Value = path
        .exists()
        .then(|| std::fs::read_to_string(&path).ok())
        .flatten()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_else(|| serde_json::json!({}));
    json[key] = value;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let body = serde_json::to_string_pretty(&json).map_err(|e| e.to_string())?;
    std::fs::write(&path, body).map_err(|e| e.to_string())?;
    Ok(())
}

/// Read `experimental_pip` + `experimental_pip_geometry` from the
/// config file, falling back to defaults when missing or malformed.
/// Surfaced by the per-platform `get_config` tools alongside the
/// in-memory `DriverConfig` fields.
///
/// 設定ファイルから `experimental_pip` と `experimental_pip_geometry` を
/// 読み取り、欠落または形式不正なら既定値を使う。
/// 各プラットフォームの `get_config` は、これらを
/// メモリ上の `DriverConfig` のフィールドとともに公開する。
///
/// 【補足】戻り値はタプル (有効か, ジオメトリ文字列)。ジオメトリは解析せず生の文字列のまま返す。
pub fn read_pip_keys_from_file() -> (bool, Option<String>) {
    let path = match default_config_path() {
        Some(p) => p,
        None => return (PipConfig::default().enabled, None),
    };
    let text = match std::fs::read_to_string(&path) {
        Ok(t) => t,
        Err(_) => return (PipConfig::default().enabled, None),
    };
    let json: serde_json::Value = match serde_json::from_str(&text) {
        Ok(v) => v,
        Err(_) => return (PipConfig::default().enabled, None),
    };
    let enabled = json
        .get("experimental_pip")
        .and_then(|v| v.as_bool())
        .unwrap_or(PipConfig::default().enabled);
    let geometry = json
        .get("experimental_pip_geometry")
        .and_then(|v| v.as_str())
        .map(|s| s.to_owned());
    (enabled, geometry)
}

/// Geometry of the PiP window, in screen points (top-left origin).
///
/// Parsed from `--experimental-pip-geometry WxH+X+Y`. `x` / `y` are
/// optional; when `None` the floating window starts near the lower-right.
/// Width/height bound each card; the window also reserves its stack and controls.
///
/// PiP ウィンドウの位置とサイズ。左上を原点に画面ポイントで指定する。
///
/// `--experimental-pip-geometry WxH+X+Y` から読み取る。`x` と `y` は省略可能で、
/// `None` のときはフローティングウィンドウを右下付近に配置する。幅と高さは各カードの
/// 上限とし、ウィンドウにはカードの積み重ねとコントロール用の領域も確保する。
#[derive(Debug, Clone, Copy)]
pub struct PipGeometry {
    pub width: u32,
    pub height: u32,
    pub x: Option<i32>,
    pub y: Option<i32>,
}

impl Default for PipGeometry {
    fn default() -> Self {
        Self {
            width: 400,
            height: 300,
            x: None,
            y: None,
        }
    }
}

impl PipGeometry {
    /// Parse `WxH` or `WxH+X+Y` (matching the common X11 geometry form).
    /// Returns `None` on any parse failure so the caller can fall back
    /// to defaults without panicking.
    ///
    /// 一般的な X11 の位置・寸法表記に合わせ `WxH` または
    /// `WxH+X+Y` を解析する。失敗したら `None` を返し、
    /// 呼び出し元がパニックを起こさず既定値を使えるようにする。
    ///
    /// 【補足】例: "400x300" → 幅 400・高さ 300・位置なし、"320x200+-100+25" → x=-100, y=25（負の座標も可）。
    /// 幅は 160〜2048、高さは 120〜2048 の範囲外なら拒否する（極端なサイズのウィンドウを作らないため）。
    /// "320x200+1"（y 欠落）、"320x200+1+2+3"（余分）、"320x200x1" も曖昧なので拒否。
    pub fn parse(s: &str) -> Option<Self> {
        // Split off the optional `+X+Y` tail first so the leading
        // `WxH` parses cleanly even when no position is provided.
        // 任意の末尾 `+X+Y` を先に切り分け、位置指定を省略した
        // 場合でも先頭の `WxH` をそのまま解析できるようにする。
        let (size, pos): (&str, Option<(i32, i32)>) = match s.find('+') {
            Some(i) => {
                let tail = &s[i + 1..];
                let mut parts = tail.split('+');
                let x = parts.next()?.parse().ok()?;
                let y = parts.next()?.parse().ok()?;
                if parts.next().is_some() {
                    return None;
                }
                (&s[..i], Some((x, y)))
            }
            None => (s, None),
        };
        let mut wh = size.split('x');
        let w: u32 = wh.next()?.parse().ok()?;
        let h: u32 = wh.next()?.parse().ok()?;
        if wh.next().is_some() || !(160..=2048).contains(&w) || !(120..=2048).contains(&h) {
            return None;
        }
        Some(Self {
            width: w,
            height: h,
            x: pos.map(|p| p.0),
            y: pos.map(|p| p.1),
        })
    }
}

/// Local preview defaults, with explicit per-host disabling.
///
/// ローカルプレビューの既定値。ホストごとに明示的に無効化できる。
#[derive(Debug, Clone)]
pub struct PipConfig {
    /// Enabled by default on macOS; unsupported platforms keep their stub.
    ///
    /// macOS では既定で有効。未対応のプラットフォームはスタブを維持する。
    pub enabled: bool,
    pub geometry: PipGeometry,
    /// Local window title.
    ///
    /// ローカルのウィンドウタイトル。
    pub title: String,
}

impl Default for PipConfig {
    fn default() -> Self {
        Self {
            enabled: cfg!(target_os = "macos"),
            geometry: PipGeometry::default(),
            title: "Qwen Computer Use".to_owned(),
        }
    }
}

impl PipConfig {
    /// Parse the PiP-related CLI flags out of `std::env::args()`.
    /// Recognised flags:
    /// ```text
    /// --experimental-pip
    /// --pip                        (short alias)
    /// --no-pip
    /// --experimental-pip-geometry  WxH | WxH+X+Y
    /// ```
    /// Unknown flags are ignored so this never conflicts with the
    /// other arg-parser passes (CursorConfig, the subcommand router).
    ///
    /// `std::env::args()` から PiP に関する CLI フラグを
    /// 読み取る。以下のフラグを受け付ける。
    /// 他の引数解析処理（CursorConfig やサブコマンドの
    /// 振り分け）と競合しないよう、未知のフラグは無視する。
    pub fn from_args() -> Self {
        let args: Vec<String> = std::env::args().collect();
        Self::parse(&args[1..])
    }

    // 【補足】既定値から始めて引数を適用する（テストや呼び出し元が任意の引数列を渡せる版）。
    pub fn parse(args: &[String]) -> Self {
        let mut cfg = PipConfig::default();
        cfg.apply_args(args);
        cfg
    }

    // 【補足】引数を先頭から走査し、後に出たフラグが勝つ（例: "--pip --no-pip" は無効）。
    // ジオメトリの値が解析できなければ無視して既存値を保ち、その値は通常の引数として次の周回で読み飛ばされる。
    fn apply_args(&mut self, args: &[String]) {
        let mut i = 0usize;
        while i < args.len() {
            match args[i].as_str() {
                "--experimental-pip" | "--pip" => self.enabled = true,
                "--no-pip" => self.enabled = false,
                "--experimental-pip-geometry" => {
                    if let Some(geom) = args.get(i + 1).and_then(|s| PipGeometry::parse(s)) {
                        self.geometry = geom;
                        i += 1;
                    }
                }
                _ => {}
            }
            i += 1;
        }
    }

    /// Resolve the config from (in order of precedence, low → high):
    ///
    ///   defaults  →  `~/.cua-driver/config.json` keys
    ///                  (`experimental_pip` bool, `experimental_pip_geometry` string)
    ///              →  CLI flags
    ///
    /// Lets users persist `--experimental-pip` across daemon restarts by
    /// editing `~/.cua-driver/config.json` once, instead of re-running
    /// `claude mcp add` with the flag baked into the args list.
    /// Malformed or missing file falls back to the next layer silently.
    ///
    /// 優先度の低い順に次の設定を重ね、最終的な値を決める。
    ///
    /// `~/.cua-driver/config.json` を一度編集すれば、引数リストに
    /// フラグを組み込んで `claude mcp add` をやり直さなくても、デーモンの
    /// 再起動後も `--experimental-pip` を有効にできる。設定ファイルが
    /// ないか形式不正なら、メッセージを出さず次の設定層を使う。
    ///
    /// 【補足】`args[1..]` は先頭のプログラム名を除いた引数。呼び出し元は cua-driver/src/main.rs の起動処理。
    pub fn from_args_and_file(config_path: &std::path::Path) -> Self {
        let mut cfg = PipConfig::default();
        if let Ok(text) = std::fs::read_to_string(config_path) {
            if let Ok(json) = serde_json::from_str::<serde_json::Value>(&text) {
                if let Some(b) = json.get("experimental_pip").and_then(|v| v.as_bool()) {
                    cfg.enabled = b;
                }
                if let Some(s) = json
                    .get("experimental_pip_geometry")
                    .and_then(|v| v.as_str())
                {
                    if let Some(g) = PipGeometry::parse(s) {
                        cfg.geometry = g;
                    }
                }
            }
        }
        let args: Vec<String> = std::env::args().collect();
        cfg.apply_args(&args[1..]);
        cfg
    }
}

// 【補足】設定解析の単体テスト（ファイルや実際の CLI 引数には依存しない）。
#[cfg(test)]
mod tests {
    use super::*;

    // 【補足】既定のカードサイズが 400x300 で位置未指定（右下付近に自動配置）であること。
    #[test]
    fn default_cards_use_a_four_hundred_by_three_hundred_bound() {
        let geometry = PipGeometry::default();
        assert_eq!((geometry.width, geometry.height), (400, 300));
        assert_eq!((geometry.x, geometry.y), (None, None));
    }

    // 【補足】設定ファイル等で無効にした状態は、引数が空なら維持され、--pip / --no-pip でのみ切り替わること。
    // `..PipConfig::default()` は「残りのフィールドは既定値から埋める」構造体更新構文。
    #[test]
    fn explicit_disabled_configuration_survives_empty_arguments() {
        let mut cfg = PipConfig {
            enabled: false,
            ..PipConfig::default()
        };
        cfg.apply_args(&[]);
        assert!(!cfg.enabled);
        cfg.apply_args(&["--pip".into()]);
        assert!(cfg.enabled);
        cfg.apply_args(&["--no-pip".into()]);
        assert!(!cfg.enabled);
    }

    // 【補足】範囲外・曖昧な表記は拒否し、負の x 座標を含む正しい表記は受理すること。
    #[test]
    fn geometry_rejects_unbounded_or_ambiguous_shapes() {
        for value in ["0x0", "4000x200", "320x200x1", "320x200+1+2+3", "320x200+1"] {
            assert!(PipGeometry::parse(value).is_none(), "{value}");
        }
        let geometry = PipGeometry::parse("320x200+-100+25").unwrap();
        assert_eq!(
            (geometry.width, geometry.height, geometry.x, geometry.y),
            (320, 200, Some(-100), Some(25))
        );
    }
}
