use serde::{Deserialize, Serialize};
use std::ffi::OsStr;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use tauri::{AppHandle, Manager, PhysicalPosition, PhysicalSize, WebviewWindow};

// 【補足】このファイルの役割: デスクトップアプリの永続設定（最後に開いたワークスペース、ウィンドウの
// 位置・サイズ・最大化状態、ズーム倍率）を OS のアプリ設定ディレクトリの desktop-state.json に読み書きする。
// - main.rs の setup_app で SettingsStore::load し、ApplicationState.settings として共有される。
// - ウィンドウ状態とズームは main.rs の spawn_window_state_flusher（300ms 周期）と終了時に保存される。
// - 書き込みは一時ファイル＋リネームの原子的置換（write_atomic）で、途中でクラッシュしても壊れたファイルを残さない。
// - 環境変数 QWEN_DESKTOP_DISABLE_SETTINGS_PERSISTENCE=1 で保存を無効化できる（scripts/smoke-packaged.js などのスモークテスト用）。

const DEFAULT_WIDTH: u32 = 1280;
const DEFAULT_HEIGHT: u32 = 820;
const MIN_WIDTH: u32 = 900;
const MIN_HEIGHT: u32 = 600;
// Same step and bounds as the Electron shell this one replaced, whose zoom
// handlers moved the webContents zoom factor by 0.1 within [0.5, 3.0].
// 従来の Electron シェルと同じく、webContents のズーム倍率を 0.5～3.0 の範囲で 0.1 ずつ変更する。
pub const DEFAULT_ZOOM: f64 = 1.0;
const MIN_ZOOM: f64 = 0.5;
const MAX_ZOOM: f64 = 3.0;
const ZOOM_STEP: f64 = 0.1;
const ZOOM_GRID: f64 = 10.0;
const DISABLE_SETTINGS_PERSISTENCE_ENV: &str = "QWEN_DESKTOP_DISABLE_SETTINGS_PERSISTENCE";
// 【補足】一時ファイル名を書き込みごとに一意にする連番（同時書き込みで一時ファイルが衝突しないように）。
static NEXT_WRITE_ID: AtomicU64 = AtomicU64::new(1);

// 【補足】desktop-state.json の中身。#[serde(default)] により欠けたフィールドは既定値（None）で読み込むので、
// 古いバージョンが書いたファイルにフィールドが追加されても読める（後方互換）。Option<T> は Java の Optional / null 許容に相当。
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct DesktopSettings {
    pub workspace: Option<PathBuf>,
    pub window: Option<WindowState>,
    pub zoom: Option<f64>,
}

// 【補足】保存するウィンドウ状態。座標・サイズは物理ピクセル（PhysicalPosition / PhysicalSize）。
// 最大化中は最大化前の通常サイズを保持する（saved_window_state を参照）。
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct WindowState {
    pub width: u32,
    pub height: u32,
    pub x: i32,
    pub y: i32,
    pub maximized: bool,
}

// 【補足】設定のメモリ上のコピーと保存先パスを持つストア。複数スレッド（メインスレッド、定期保存スレッド、
// ランタイム起動スレッド）から使われるため Mutex で保護する。
pub struct SettingsStore {
    path: PathBuf,
    settings: Mutex<DesktopSettings>,
}

impl SettingsStore {
    // 【補足】設定ファイルを読み込む。ファイルが無ければ既定値、壊れていても既定値（parse_settings）で起動を続け、
    // それ以外の読み取りエラー（権限など）だけを Err にする。
    pub fn load(app: &AppHandle) -> Result<Self, String> {
        let path = settings_path(app)?;
        let settings = match fs::read_to_string(&path) {
            Ok(contents) => parse_settings(&contents),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                DesktopSettings::default()
            }
            Err(error) => return Err(format!("Failed to read desktop settings: {error}")),
        };
        Ok(Self {
            path,
            settings: Mutex::new(settings),
        })
    }

    pub fn workspace(&self) -> Option<PathBuf> {
        self.with_settings(|settings| settings.workspace.clone())
    }

    pub fn set_workspace(&self, workspace: PathBuf) -> Result<(), String> {
        self.update(|settings| settings.workspace = Some(workspace))
    }

    pub fn window(&self) -> Option<WindowState> {
        self.with_settings(|settings| settings.window.clone())
    }

    // 【補足】保存値が手で編集されて範囲外でも、0.5～3.0 に収めてから返す。
    pub fn zoom(&self) -> Option<f64> {
        self.with_settings(|settings| settings.zoom.map(|zoom| zoom.clamp(MIN_ZOOM, MAX_ZOOM)))
    }

    /// Records a new zoom factor without writing it. Holding a zoom shortcut
    /// repeats far faster than the settings file should be rewritten, so the
    /// caller marks the window dirty and the existing flusher persists it
    /// together with the window geometry.
    ///
    /// 新しいズーム倍率をメモリに記録する。ショートカットを押し続けるたびにファイルを書き換えず、
    /// 変更を記録したウィンドウの位置・サイズと一緒に既存の定期保存処理で書き込む。
    pub fn stage_zoom(&self, zoom: f64) {
        self.with_settings_mut(|settings| settings.zoom = Some(zoom));
    }

    // 【補足】現在のウィンドウの位置・サイズ・最大化状態を読み取り、ファイルへ保存する
    // （main.rs の save_window_state から呼ばれる）。ステージ済みのズームもこのとき一緒に書き込まれる。
    pub fn save_window(&self, window: &WebviewWindow) -> Result<(), String> {
        let position = window
            .outer_position()
            .map_err(|error| format!("Failed to read window position: {error}"))?;
        let size = window
            .inner_size()
            .map_err(|error| format!("Failed to read window size: {error}"))?;
        let maximized = window
            .is_maximized()
            .map_err(|error| format!("Failed to read window maximized state: {error}"))?;
        self.update(|settings| {
            settings.window = Some(saved_window_state(
                settings.window.as_ref(),
                position,
                size,
                maximized,
            ));
        })
    }

    fn update(&self, update: impl FnOnce(&mut DesktopSettings)) -> Result<(), String> {
        if settings_persistence_disabled() {
            return Ok(());
        }
        // Serialize *and* replace the file while holding the lock: the flusher
        // thread, the exit-path save and `set_workspace` all reach `update`, so
        // releasing the guard before the rename lets two writers land their
        // snapshots in the opposite order and persist the older settings over
        // the newer one.
        // ロックを保持したままシリアライズとファイルの置換を完了する。定期保存、終了時の保存、set_workspace は
        // いずれも update を呼ぶので、リネーム前にロックを解放すると古い設定で新しい設定を上書きする恐れがある。
        self.with_settings_mut(|settings| {
            update(settings);
            let serialized = serde_json::to_string_pretty(&*settings)
                .map_err(|error| format!("Failed to serialize desktop settings: {error}"))?;
            write_atomic(&self.path, format!("{serialized}\n").as_bytes())
        })
    }

    fn with_settings<T>(&self, read: impl FnOnce(&DesktopSettings) -> T) -> T {
        self.with_settings_mut(|settings| read(&*settings))
    }

    // 【補足】ロックを取ってクロージャに設定を渡す共通処理。他スレッドのパニックで Mutex が毒された（poisoned）
    // 場合も中身を取り出して続行する。impl FnOnce(...) は「1 回だけ呼べる任意のクロージャ」を受け取る引数型。
    fn with_settings_mut<T>(&self, update: impl FnOnce(&mut DesktopSettings) -> T) -> T {
        let mut settings = match self.settings.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        update(&mut settings)
    }
}

fn settings_persistence_disabled() -> bool {
    settings_persistence_disabled_value(
        std::env::var_os(DISABLE_SETTINGS_PERSISTENCE_ENV).as_deref(),
    )
}

fn settings_persistence_disabled_value(value: Option<&OsStr>) -> bool {
    value == Some(OsStr::new("1"))
}

// 【補足】起動時に保存済みのウィンドウ状態を復元する（main.rs の setup_app から呼ばれる）。
// 保存が無ければ中央に配置する。保存位置がどのモニターにも乗らない（モニター構成が変わった）場合も中央に置き、
// 画面外に出てしまうのを防ぐ。サイズは最小サイズ未満にしない。
pub fn restore_window(window: &WebviewWindow, state: Option<&WindowState>) {
    let Some(state) = state else {
        let _ = window.center();
        return;
    };
    let size = PhysicalSize::new(state.width.max(MIN_WIDTH), state.height.max(MIN_HEIGHT));
    let _ = window.set_size(size);
    if window
        .monitor_from_point(f64::from(state.x), f64::from(state.y))
        .ok()
        .flatten()
        .is_some()
    {
        let _ = window.set_position(PhysicalPosition::new(state.x, state.y));
    } else {
        let _ = window.center();
    }
    if state.maximized {
        let _ = window.maximize();
    }
}

pub fn default_window_size() -> (f64, f64) {
    (f64::from(DEFAULT_WIDTH), f64::from(DEFAULT_HEIGHT))
}

/// Applies `steps` zoom steps to `current`, snapping the result back onto the
/// 0.1 grid so repeated steps do not accumulate binary float drift.
///
/// current に steps 段階のズームを適用する。操作を繰り返しても浮動小数点の誤差が蓄積しないよう、0.1 刻みに丸める。
pub fn zoom_after(current: f64, steps: i32) -> f64 {
    let next = current + f64::from(steps) * ZOOM_STEP;
    ((next * ZOOM_GRID).round() / ZOOM_GRID).clamp(MIN_ZOOM, MAX_ZOOM)
}

fn settings_path(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_config_dir()
        .map(|path| path.join("desktop-state.json"))
        .map_err(|error| format!("Failed to resolve desktop settings directory: {error}"))
}

// 【補足】JSON として解釈できなければ黙って既定値にする（壊れた設定ファイルで起動不能にしないため）。
fn parse_settings(contents: &str) -> DesktopSettings {
    serde_json::from_str(contents).unwrap_or_default()
}

// 【補足】保存するウィンドウ状態を計算する。最大化中に読んだサイズは画面いっぱいのサイズなので保存せず、
// 前回の通常サイズ・位置を残して maximized だけ true にする（前回が無ければ既定サイズ）。
// これにより、次回起動で最大化を解除したとき元の大きさに戻れる。
fn saved_window_state(
    previous: Option<&WindowState>,
    position: PhysicalPosition<i32>,
    size: PhysicalSize<u32>,
    maximized: bool,
) -> WindowState {
    if maximized {
        if let Some(previous) = previous {
            return WindowState {
                maximized: true,
                ..previous.clone()
            };
        }
        return WindowState {
            width: DEFAULT_WIDTH,
            height: DEFAULT_HEIGHT,
            x: position.x,
            y: position.y,
            maximized: true,
        };
    }
    WindowState {
        width: size.width.max(MIN_WIDTH),
        height: size.height.max(MIN_HEIGHT),
        x: position.x,
        y: position.y,
        maximized,
    }
}

// 【補足】原子的なファイル置換。手順:
// 1. 親ディレクトリを作成し、連番付きの一時ファイル（desktop-state.json.<n>.tmp）に書き込む
// 2. rename で本来のパスに置き換える（同一ファイルシステム内の rename は原子的）
// 3. Windows では既存ファイルがあると rename が失敗することがあるため、既存ファイルを .bak に退避してから
//    置き換え、失敗したら .bak を戻す。成功したら .bak を削除する
fn write_atomic(path: &Path, contents: &[u8]) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| "Desktop settings path has no parent directory.".to_string())?;
    fs::create_dir_all(parent)
        .map_err(|error| format!("Failed to create desktop settings directory: {error}"))?;
    let temporary = path.with_extension(format!(
        "json.{}.tmp",
        NEXT_WRITE_ID.fetch_add(1, Ordering::Relaxed)
    ));
    fs::write(&temporary, contents)
        .map_err(|error| format!("Failed to write desktop settings: {error}"))?;
    if let Err(error) = fs::rename(&temporary, path) {
        if cfg!(windows) && path.exists() {
            let backup = path.with_extension(format!(
                "json.{}.bak",
                NEXT_WRITE_ID.fetch_add(1, Ordering::Relaxed)
            ));
            fs::rename(path, &backup).map_err(|backup_error| {
                format!("Failed to prepare desktop settings replacement: {backup_error}")
            })?;
            if let Err(rename_error) = fs::rename(&temporary, path) {
                let _ = fs::rename(&backup, path);
                return Err(format!(
                    "Failed to replace desktop settings: {rename_error}"
                ));
            }
            let _ = fs::remove_file(backup);
        } else {
            return Err(format!("Failed to replace desktop settings: {error}"));
        }
    }
    Ok(())
}

// 【補足】設定ストアのユニットテスト。Tauri のウィンドウを使わない関数（JSON の解釈、ズーム計算、
// ウィンドウ状態の計算、原子的書き込み、保存無効化の判定）を検証する。
#[cfg(test)]
mod tests {
    use super::{
        parse_settings, saved_window_state, settings_persistence_disabled_value, write_atomic,
        zoom_after, DesktopSettings, WindowState, DEFAULT_ZOOM, MAX_ZOOM, MIN_ZOOM,
    };
    use std::ffi::OsStr;
    use std::fs;
    use tauri::{PhysicalPosition, PhysicalSize};

    // 【補足】空の JSON（古いバージョンの設定に相当）でも全フィールド None で読み込めることを検証する。
    #[test]
    fn settings_remain_backward_compatible_when_fields_are_missing() {
        let settings: DesktopSettings = serde_json::from_str("{}").expect("settings");
        assert!(settings.workspace.is_none());
        assert!(settings.window.is_none());
        assert!(settings.zoom.is_none());
    }

    // 【補足】壊れた JSON でもパニックせず既定値になることを検証する（起動不能を防ぐ）。
    #[test]
    fn corrupt_settings_fall_back_to_defaults() {
        let settings = parse_settings("{");
        assert!(settings.workspace.is_none());
        assert!(settings.window.is_none());
        assert!(settings.zoom.is_none());
    }

    // 【補足】ズームが 0.1 刻みに丸められ（1.0 + 0.1×3 がちょうど 1.3 になる）、上限・下限を超えないことを検証する。
    #[test]
    fn zoom_steps_snap_to_the_grid_and_stay_in_bounds() {
        assert_eq!(zoom_after(DEFAULT_ZOOM, 1), 1.1);
        assert_eq!(zoom_after(1.1, -1), DEFAULT_ZOOM);
        assert_eq!(zoom_after(MAX_ZOOM, 1), MAX_ZOOM);
        assert_eq!(zoom_after(MIN_ZOOM, -1), MIN_ZOOM);
        assert_eq!(zoom_after(2.95, 1), MAX_ZOOM);

        let mut zoom = DEFAULT_ZOOM;
        for _ in 0..3 {
            zoom = zoom_after(zoom, 1);
        }
        assert_eq!(zoom, 1.3);
    }

    // 【補足】WindowState を JSON に書き出して読み戻しても値が保たれることを検証する。
    #[test]
    fn window_state_round_trips() {
        let state = WindowState {
            width: 1200,
            height: 800,
            x: 20,
            y: 40,
            maximized: true,
        };
        let json = serde_json::to_string(&state).expect("serialize");
        let restored: WindowState = serde_json::from_str(&json).expect("deserialize");
        assert_eq!(restored.width, 1200);
        assert!(restored.maximized);
    }

    // 【補足】最大化中の保存では画面いっぱいのサイズ（1920x1080）ではなく前回の通常サイズ・位置が残ることを検証する。
    #[test]
    fn maximized_save_preserves_previous_normal_bounds() {
        let previous = WindowState {
            width: 1000,
            height: 700,
            x: 10,
            y: 20,
            maximized: false,
        };
        let state = saved_window_state(
            Some(&previous),
            PhysicalPosition::new(0, 0),
            PhysicalSize::new(1920, 1080),
            true,
        );
        assert_eq!(state.width, 1000);
        assert_eq!(state.height, 700);
        assert_eq!(state.x, 10);
        assert_eq!(state.y, 20);
        assert!(state.maximized);
    }

    // 【補足】前回の状態が無いまま最大化中に保存した場合、通常サイズとして既定の 1280x820 を使うことを検証する。
    #[test]
    fn maximized_first_save_uses_default_normal_size() {
        let state = saved_window_state(
            None,
            PhysicalPosition::new(40, 50),
            PhysicalSize::new(2560, 1440),
            true,
        );
        assert_eq!(state.width, 1280);
        assert_eq!(state.height, 820);
        assert_eq!(state.x, 40);
        assert_eq!(state.y, 50);
        assert!(state.maximized);
    }

    // 【補足】既存ファイルがある状態で write_atomic しても内容が置き換わることを、一時ディレクトリで検証する。
    #[test]
    fn atomic_write_replaces_existing_contents() {
        let root = std::env::temp_dir().join(format!("qwen-desktop-state-{}", std::process::id()));
        let path = root.join("desktop-state.json");
        write_atomic(&path, b"first").expect("first write");
        write_atomic(&path, b"second").expect("second write");
        assert_eq!(fs::read_to_string(&path).expect("read"), "second");
        fs::remove_dir_all(root).expect("cleanup");
    }

    // 【補足】保存の無効化は値がちょうど "1" のときだけ有効になることを検証する（スモークテストがユーザー設定を汚さないための仕組み）。
    #[test]
    fn smoke_can_disable_settings_persistence() {
        assert!(settings_persistence_disabled_value(Some(OsStr::new("1"))));
        assert!(!settings_persistence_disabled_value(Some(OsStr::new("0"))));
        assert!(!settings_persistence_disabled_value(None));
    }
}
