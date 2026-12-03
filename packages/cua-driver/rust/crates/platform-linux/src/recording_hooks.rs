//! Application-state snapshots used by trajectory recording on Linux.
//!
//! Linux での操作履歴の記録に使うアプリケーション状態のスナップショット。

// 【補足】このファイルの役割: 操作履歴（trajectory）の記録機能に、Linux 固有の情報取得関数を提供する。
// `crates/cua-driver-sdk/src/runtime.rs` の `configure_linux_runtime()` が、
// `cua_driver_core::recording::set_ax_snapshot_fn` などにこのファイルの関数をコールバックとして登録する。
// - `screenshot_for_recording`: 記録用スクリーンショット
// - `app_state_json_for`: アクセシビリティツリー（AT-SPI）の JSON スナップショット
// - `element_window_local_xy`: 要素番号からウィンドウ内のクリック座標を求める
// macOS/Windows にも同名関数があり、プラットフォームごとに実装が差し替わる。
// 非 Linux ビルド用には常に None を返すダミー実装（ファイル末尾）を用意している。

// 【補足】tokio（Rust の非同期ランタイム）のスレッド上から呼ばれた場合、AT-SPI の D-Bus 呼び出しなど
// ブロッキング処理をそのまま行うとランタイムのワーカーを塞ぐ（またはネストしたランタイムで panic する）。
// そのため専用スレッドを立てて実行し、`join()` で結果を待つ。失敗は None（記録を省略）として扱う。
#[cfg(target_os = "linux")]
pub fn app_state_json_for(window_id: Option<u64>, pid: Option<i64>) -> Option<Vec<u8>> {
    if tokio::runtime::Handle::try_current().is_ok() {
        return std::thread::spawn(move || app_state_json_for_blocking(window_id, pid))
            .join()
            .ok()
            .flatten();
    }
    app_state_json_for_blocking(window_id, pid)
}

// 【補足】pid（とウィンドウ）を特定し、AT-SPI のツリーを辿って Markdown 化したものを JSON にまとめる。
// ツリーが空なら記録する価値がないので None。`element_count` は操作対象として番号付けされた要素数。
#[cfg(target_os = "linux")]
fn app_state_json_for_blocking(window_id: Option<u64>, pid: Option<i64>) -> Option<Vec<u8>> {
    let pid = u32::try_from(pid?).ok()?;
    let window_id = { resolve_window_for_recording(pid, window_id)?.xid };
    let result = { crate::atspi::walk_tree(pid, window_id, None) };
    if result.nodes.is_empty() || result.tree_markdown.trim().is_empty() {
        return None;
    }
    let element_count = result
        .nodes
        .iter()
        .filter(|node| node.element_index.is_some())
        .count();
    let payload = serde_json::json!({
        "pid": pid,
        "window_id": window_id,
        "element_count": element_count,
        "tree_markdown": result.tree_markdown,
    });
    serde_json::to_vec_pretty(&payload).ok()
}

// 【補足】撮影対象の優先順位: window_id 指定 → そのウィンドウ、pid 指定 → その pid の最初のウィンドウ、
// どちらもない → 画面全体。失敗は None。
#[cfg(target_os = "linux")]
pub fn screenshot_for_recording(window_id: Option<u64>, pid: Option<i64>) -> Option<Vec<u8>> {
    if let Some(window_id) = window_id {
        crate::capture::screenshot_window_bytes(window_id).ok()
    } else if let Some(pid) = pid.and_then(|pid| u32::try_from(pid).ok()) {
        let windows = crate::x11::list_windows(Some(pid));
        windows
            .first()
            .and_then(|window| crate::capture::screenshot_window_bytes(window.xid).ok())
    } else {
        crate::capture::screenshot_display_bytes().ok()
    }
}

#[cfg(target_os = "linux")]
pub fn element_window_local_xy(
    window_id: u64,
    pid: i64,
    element_index: u32,
    binding: &cua_driver_core::element_token::SnapshotBinding,
) -> Option<(f64, f64)> {
    let binding = binding.clone();
    if tokio::runtime::Handle::try_current().is_ok() {
        return std::thread::spawn(move || {
            element_window_local_xy_blocking(window_id, pid, element_index, &binding)
        })
        .join()
        .ok()
        .flatten();
    }
    element_window_local_xy_blocking(window_id, pid, element_index, &binding)
}

// 【補足】記録にクリック位置マーカーを描くため、要素の中心座標をウィンドウ左上基準で求める。
// 1. スナップショット時の対応表（binding）から要素の同一性情報を引く（番号のずれ対策）。
// 2. AT-SPI で要素の画面座標とサイズを取得する。
// 3. ウィンドウの画面座標を引いてウィンドウ相対に直し、幅・高さの半分を足して中心にする。
#[cfg(target_os = "linux")]
fn element_window_local_xy_blocking(
    window_id: u64,
    pid: i64,
    element_index: u32,
    binding: &cua_driver_core::element_token::SnapshotBinding,
) -> Option<(f64, f64)> {
    let pid = u32::try_from(pid).ok()?;
    let cache = crate::atspi::cache::BoundElementCache::from_binding(binding.clone());
    let identity = cache.get_element_identity(pid, window_id, element_index as usize)?;
    let (screen_x, screen_y, width, height) =
        crate::atspi::get_element_bounds_exact(pid, element_index as usize, identity).ok()?;
    let window = resolve_window_for_recording(pid, Some(window_id))?;
    Some((
        f64::from(screen_x - window.x) + f64::from(width) / 2.0,
        f64::from(screen_y - window.y) + f64::from(height) / 2.0,
    ))
}

// 【補足】window_id 指定があれば pid のウィンドウ一覧から一致するものを、無ければ最初のウィンドウを返す。
#[cfg(target_os = "linux")]
fn resolve_window_for_recording(
    pid: u32,
    window_id: Option<u64>,
) -> Option<crate::x11::WindowInfo> {
    let windows = crate::x11::list_windows(Some(pid));
    if let Some(window_id) = window_id {
        windows.into_iter().find(|window| window.xid == window_id)
    } else {
        windows.into_iter().next()
    }
}

#[cfg(not(target_os = "linux"))]
pub fn app_state_json_for(_window_id: Option<u64>, _pid: Option<i64>) -> Option<Vec<u8>> {
    None
}

#[cfg(not(target_os = "linux"))]
pub fn screenshot_for_recording(_window_id: Option<u64>, _pid: Option<i64>) -> Option<Vec<u8>> {
    None
}

#[cfg(not(target_os = "linux"))]
pub fn element_window_local_xy(
    _window_id: u64,
    _pid: i64,
    _element_index: u32,
    _binding: &cua_driver_core::element_token::SnapshotBinding,
) -> Option<(f64, f64)> {
    None
}
