//! Background-safe "scroll an off-screen element into view" for coordinate actions.
//!
//! The element cache records each actionable element's screen center at walk
//! time. On a short display (e.g. 1024x768) a tall window reflows so some
//! controls sit below the visible area; their cached center then falls outside
//! the window rect. A raw coordinate tap there lands on whatever is actually
//! at that pixel - the taskbar, another window - instead of the control. The
//! click/double-click/right-click element paths already turn that into a clean
//! error via `input::point_in_window_bounds`; this module lets them first ask
//! the control to make itself visible so the action can proceed.
//!
//! Two strategies, tried in order:
//!
//! 1. `IUIAutomationScrollItemPattern::ScrollIntoView` asks the *element* to
//!    scroll itself into view through its own scroll container (the cleanest
//!    option - the control knows how to reveal itself). Only items inside an
//!    items-control (ListItem, TreeItem, web/XAML virtualized rows) implement
//!    `ScrollItemPattern`, so this is a no-op for plain controls in a generic
//!    `ScrollViewer`.
//!
//! 2. Ancestor `IUIAutomationScrollPattern` fallback. A plain WPF/Win32 control
//!    inside a `ScrollViewer` (e.g. a `Button` in the harness's main scroll
//!    region) exposes only `InvokePattern` - NOT `ScrollItemPattern` - so step
//!    1 can't move it (verified on the WPF harness: the off-screen Increment
//!    button reports `Unsupported Pattern`). Its ancestor `ScrollViewer` *does*
//!    expose `ScrollPattern`, so we walk up to the first vertically-scrollable
//!    ancestor and `Scroll` the container until the target's live bounding rect
//!    re-enters the viewport, then re-read its center.
//!
//! Both are delivered over the UI Automation accessibility channel, not the
//! input queue, so they neither raise nor activate the window. We still wrap the
//! scroll calls in the UWP foreground-steal bypass for parity with the Invoke
//! path (XAML hosts can self-foreground on UIA-driven layout changes); the
//! bypass is a no-op for classic Win32 hosts.
//!
//! 座標指定の操作に先立ち、画面外にある要素を
//! バックグラウンドで表示範囲までスクロールする。
//!
//! 要素キャッシュは走査時に操作可能な各要素の中心を画面座標で記録する。1024×768 など高さの
//! 小さい画面では、背の高いウィンドウの再配置で一部のコントロールが表示範囲からはみ出し、
//! 記録した中心もウィンドウ外になる。その座標を直接タップすると、タスクバーや別の
//! ウィンドウなど、実際にそのピクセルを占めるものに届く。要素を指定するクリック、
//! ダブルクリック、右クリックでは `input::point_in_window_bounds` がこれをエラーとして
//! 検出する。このモジュールにより、その前にコントロール自体に表示範囲へ移るよう依頼できる。
//!
//! 以下の2つの方法を順番に試す。
//!
//! 1. `IUIAutomationScrollItemPattern::ScrollIntoView` で要素自身に、所属する
//! スクロールコンテナ内で表示範囲へ移るよう依頼する。コントロール自身が表示方法を
//! 知っているため、これが最も直接的な手段。`ScrollItemPattern` を実装する
//! のは、リストやツリーの項目、Web／XAML の仮想化行など項目コントロール内の
//! 要素だけ。一般的な `ScrollViewer` 内の通常のコントロールには効果がない。
//!
//! 2. 祖先の `IUIAutomationScrollPattern` を使う方法。`ScrollViewer` 内に
//! ある一般的な WPF／Win32 コントロール（テスト用アプリのメインスクロール領域に
//! ある `Button` など）が公開するのは `InvokePattern` だけで、`ScrollItemPattern` は
//! 実装していない。WPF のテストでは、表示範囲外の Increment ボタンが
//! `Unsupported Pattern` を返し、最初の方法では動かせなかった。祖先の `ScrollViewer` に
//! は `ScrollPattern` があるので、縦スクロールできる最初の祖先までたどり、対象の
//! 現在の矩形が表示域に戻るまでコンテナを `Scroll` で動かしてから中心を取り直す。
//!
//! どちらも入力キューではなく UI Automation のアクセシビリティ経由で届くため、
//! 操作自体はウィンドウを前面に出したりアクティブにしたりしない。ただし XAML ホストは
//! UIA によるレイアウト変更で自ら最前面になる場合がある。Invoke 経路と同様、UWP でその
//! 前面化を抑える処理内でスクロールする。従来の Win32 ホストではこの処理は何もしない。

// 【補足】このファイルの役割（上の //! モジュール説明の要約）:
// 要素番号指定のクリック等で、対象要素が画面外にあるとき UIA 経由でスクロールして見える位置に出し、
// 新しい中心座標を返す。また、要素番号指定のスクロール操作（scroll ツール）を UIA の ScrollPattern で行う。
// 主な呼び出し元: platform-windows/src/tools/impl_.rs の要素座標解決処理
// （element_is_offscreen / scroll_into_view_and_recenter）と scroll ツール実装（scroll_element）。
// 関数がすべて `unsafe fn` なのは、生の COM ポインタ（usize）を受け取り、その有効性を呼び出し側が保証する必要があるため。
use std::thread::sleep;
use std::time::Duration;

use windows::core::Interface;
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED,
};
use windows::Win32::UI::Accessibility::{
    CUIAutomation, IUIAutomation, IUIAutomationElement, IUIAutomationScrollItemPattern,
    IUIAutomationScrollPattern, ScrollAmount_LargeDecrement, ScrollAmount_LargeIncrement,
    ScrollAmount_NoAmount, ScrollAmount_SmallDecrement, ScrollAmount_SmallIncrement,
    UIA_ScrollItemPatternId, UIA_ScrollPatternId,
};

/// Return UIA's live IsOffscreen state for a retained element pointer.
///
/// `None` means the property could not be read. Callers fail open in that case
/// so a transient UIA query never blocks an otherwise valid coordinate action.
///
/// 参照保持中の要素ポインターに対し、UIA が現在返す IsOffscreen の値を取得する。
///
/// `None` は属性を読み取れなかったことを示す。一時的な UIA の問い合わせ失敗だけ
/// で本来有効な座標操作を妨げないよう、この場合は呼び出し元が操作を許可する。
// 【補足】from_raw でポインタを包み、使い終わったら mem::forget で Release を防ぐ。
// ポインタの参照カウントは要素キャッシュ側（RetainedElement）が持っており、ここでは借りるだけだから。
pub unsafe fn element_is_offscreen(element_ptr: usize) -> Option<bool> {
    if element_ptr == 0 {
        return None;
    }
    let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
    let elem: IUIAutomationElement = IUIAutomationElement::from_raw(element_ptr as *mut _);
    let result = elem.CurrentIsOffscreen().ok().map(|value| value.as_bool());
    std::mem::forget(elem);
    result
}

/// Ask the UIA element behind `element_ptr` to scroll itself into view, then
/// return its fresh on-screen center (from the element's *live* bounding rect,
/// since the cached center is stale once the control has moved).
///
/// Tries `ScrollItemPattern::ScrollIntoView` first; if that leaves the element
/// off-screen (unsupported, or the container ignored it) it falls back to
/// scrolling the nearest vertically-scrollable ancestor via `ScrollPattern`.
///
/// Returns `None` when neither strategy lands the element inside its host
/// window - callers fall back to the existing off-screen failure in that case.
///
/// # Safety
/// `element_ptr` must be a live `IUIAutomationElement` vtable pointer. Callers
/// hold it alive through a `RetainedElement` guard (its COM `AddRef`) for the
/// duration of this call. We borrow the pointer without consuming the cache's
/// refcount (the constructed handle is `forget`-ten before return).
///
/// `element_ptr` が指す UIA 要素に表示範囲へスクロールするよう依頼し、現在の画面上の中心を
/// 返す。要素が移動したあとはキャッシュの中心が古くなるので、最新の境界矩形から求める。
///
/// まず `ScrollItemPattern::ScrollIntoView` を試す。未対応、
/// またはコンテナが要求を無視して要素が画面外に残っていれば、
/// 最も近い縦スクロール可能な祖先を `ScrollPattern` で移動する。
///
/// どちらの方法でも対象をホストウィンドウの内側に移せなかった場合
/// は `None` を返す。呼び出し元は既存の画面外エラー処理に進む。
///
/// `element_ptr` は有効な `IUIAutomationElement` の仮想関数テーブルへの
/// ポインターでなければならない。呼び出し中は、呼び出し元が `RetainedElement` の
/// ガード（COM の `AddRef`）で保持する。この処理はポインターを借用するだけで、
/// 生成したハンドルを復帰前に `forget` してキャッシュの参照を消費しない。
pub unsafe fn scroll_into_view_and_recenter(
    host_hwnd: u64,
    element_ptr: usize,
) -> Option<(i32, i32)> {
    if element_ptr == 0 {
        return None;
    }
    // Ensure COM is live on THIS thread before the first UIA call. Strategy 1
    // (`scroll_item_into_view`) touches UIA directly, so on a worker thread that
    // never called `CoInitializeEx` it would otherwise fail with
    // `CO_E_NOTINITIALIZED`. Fire-and-forget + idempotent (the crate convention,
    // see `uia::mod` / `tools::page`): a redundant init just returns S_FALSE /
    // RPC_E_CHANGED_MODE, which the `let _ =` swallows.
    // 最初の UIA 呼び出しの前に、このスレッド上で COM を初期化する。最初の
    // 方法 `scroll_item_into_view` は UIA に直接アクセスするため、ワーカースレッド
    // で `CoInitializeEx` をまだ実行していないと `CO_E_NOTINITIALIZED` で失敗する。
    // `uia::mod` および `tools::page` と同じクレート内の慣例に従う。重複して
    // 初期化した場合の S_FALSE または RPC_E_CHANGED_MODE は `let _ =` で無視できる。
    let _ = CoInitializeEx(None, COINIT_MULTITHREADED);

    let elem: IUIAutomationElement = IUIAutomationElement::from_raw(element_ptr as *mut _);

    // A recentred point only counts if it actually lands inside the host window
    // - otherwise the coordinate tap would still miss. This mirrors the caller's
    // own bounds check so an ineffective ScrollIntoView falls through to the
    // ancestor ScrollPattern fallback instead of returning a bogus center.
    // 再計算した中心は、実際にホストウィンドウの内側に入った場合にだけ採用する。
    // 外側の点では依然としてクリック先を外してしまう。呼び出し元と同じ境界チェックを行い、
    // ScrollIntoView が効かなかった場合は誤った中心を返さず、祖先の ScrollPattern を試す。
    // 【補足】クロージャ（Java のラムダ相当）。IsOffscreen が読めなければ「見えている」とみなす（fail open）。
    let actionable = |c: (i32, i32)| -> Option<(i32, i32)> {
        let visible = elem
            .CurrentIsOffscreen()
            .map(|value| !value.as_bool())
            .unwrap_or(true);
        if visible && crate::input::point_in_window_bounds(host_hwnd, c.0, c.1) {
            Some(c)
        } else {
            None
        }
    };

    // 【補足】Option のメソッドチェーン: 方法 1 の結果が採用可能ならそれを返し、
    // None なら or_else で方法 2（祖先コンテナのスクロール）を試す。
    let result = scroll_item_into_view(host_hwnd, &elem)
        .and_then(actionable)
        .or_else(|| scroll_ancestors_into_view(host_hwnd, &elem).and_then(actionable));

    // Don't Release the cache's ref - the RetainedElement guard owns it.
    // キャッシュの参照は RetainedElement のガードが
    // 所有しているため、ここでは Release しない。
    std::mem::forget(elem);
    result
}

/// Scroll a cached UIA scroll container in the requested direction.
///
/// WebView2/Tauri content can expose a real `ScrollPattern` even though its
/// top-level host HWND ignores `WM_VSCROLL`. Keeping this on the UIA channel
/// makes indexed background scrolls reach that container without activating
/// the host window.
///
/// キャッシュされた UIA スクロールコンテナを指定方向にスクロールする。
///
/// WebView2／Tauri のコンテンツでは、トップレベルのホスト HWND が
/// `WM_VSCROLL` を処理しなくても、`ScrollPattern` を公開している場合
/// がある。UIA 経由で処理すれば、ホストウィンドウをアクティブにせず、
/// インデックスで指定したバックグラウンドのコンテナまでスクロールが届く。
pub unsafe fn scroll_element(
    element_ptr: usize,
    direction: &str,
    amount: u32,
) -> anyhow::Result<()> {
    if element_ptr == 0 {
        anyhow::bail!("cached UIA scroll element is null");
    }
    let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
    let elem: IUIAutomationElement = IUIAutomationElement::from_raw(element_ptr as *mut _);
    let pattern = elem
        .GetCurrentPattern(UIA_ScrollPatternId)
        .map_err(|e| anyhow::anyhow!("UIA ScrollPattern unavailable: {e}"))?;
    let scroll = pattern
        .cast::<IUIAutomationScrollPattern>()
        .map_err(|e| anyhow::anyhow!("UIA ScrollPattern cast failed: {e}"))?;
    // 【補足】変数名は vertical だが、実際は「スクロール量（Large 減少/増加）」を表す。
    // up/left は減少（先頭方向）、down/right は増加（末尾方向）。横か縦かは下の horizontal で決め、
    // Scroll(横の量, 縦の量) の該当する側に渡す。amount 回（最低 1 回）繰り返す。
    let vertical = match direction {
        "up" => ScrollAmount_LargeDecrement,
        "down" => ScrollAmount_LargeIncrement,
        "left" => ScrollAmount_LargeDecrement,
        "right" => ScrollAmount_LargeIncrement,
        other => anyhow::bail!("unknown scroll direction {other:?}"),
    };
    let horizontal = matches!(direction, "left" | "right");
    for _ in 0..amount.max(1) {
        let result = if horizontal {
            scroll.Scroll(vertical, ScrollAmount_NoAmount)
        } else {
            scroll.Scroll(ScrollAmount_NoAmount, vertical)
        };
        result.map_err(|e| anyhow::anyhow!("UIA scroll failed: {e}"))?;
    }
    std::mem::forget(elem);
    Ok(())
}

/// Strategy 1: `ScrollItemPattern::ScrollIntoView` on the element itself.
///
/// 最初の方法。要素自体の `ScrollItemPattern::ScrollIntoView` を呼び出す。
unsafe fn scroll_item_into_view(host_hwnd: u64, elem: &IUIAutomationElement) -> Option<(i32, i32)> {
    let pattern = elem.GetCurrentPattern(UIA_ScrollItemPatternId).ok()?;
    let scroll_item = pattern.cast::<IUIAutomationScrollItemPattern>().ok()?;
    // Drive the scroll inside the UWP foreground-steal bypass (no-op for
    // non-XAML hosts) so a XAML host can't self-raise on the layout change.
    // UWP ホストがレイアウトの変更で自ら前面に出ないよう、その前面化を
    // 抑える処理の中でスクロールする。XAML 以外のホストでは変わらない。
    crate::uia::fg_bypass::run_with_uwp_bypass(host_hwnd as isize, || scroll_item.ScrollIntoView())
        .ok()?;
    let rect = elem.CurrentBoundingRectangle().ok()?;
    Some(((rect.left + rect.right) / 2, (rect.top + rect.bottom) / 2))
}

/// Strategy 2: walk every vertically-scrollable ancestor and use
/// `ScrollPattern::Scroll` until the target's live rect re-enters a visible
/// viewport.
///
/// 次の方法。縦スクロール可能な祖先をすべてたどり、対象の現在の
/// 矩形が表示域に入るまで `ScrollPattern::Scroll` を使う。
unsafe fn scroll_ancestors_into_view(
    host_hwnd: u64,
    elem: &IUIAutomationElement,
) -> Option<(i32, i32)> {
    // COM is already initialized by `scroll_into_view_and_recenter` (this fn's
    // only caller), so no redundant `CoInitializeEx` here.
    // 唯一の呼び出し元 `scroll_into_view_and_recenter` がすでに COM を
    // 初期化しているので、ここで `CoInitializeEx` を重ねて呼ぶ必要はない。
    let automation: IUIAutomation =
        CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER).ok()?;
    let walker = automation.ControlViewWalker().ok()?;

    // Collect every vertically-scrollable ancestor. Nested controls are common:
    // a ListItem may already be visible inside its ListBox while that entire
    // ListBox is clipped by an outer page ScrollViewer. Trying only the nearest
    // pattern leaves the element hidden even though another ancestor can reveal it.
    // 縦スクロール可能な祖先をすべて集める。コントロールの入れ子は多く、ListItem 自体は
    // ListBox 内で見えていても、ListBox 全体が外側のページの ScrollViewer で切れていることが
    // ある。最も近い祖先だけを試すと、さらに外側で表示できる要素が隠れたままになる。
    // 【補足】ControlViewWalker で親をたどる。無限ループや深すぎる探索を避けるため最大 16 階層で打ち切る。
    let mut containers: Vec<(IUIAutomationElement, IUIAutomationScrollPattern)> = Vec::new();
    let mut cur = walker.GetParentElement(elem).ok()?;
    for _ in 0..16 {
        if let Ok(p) = cur.GetCurrentPattern(UIA_ScrollPatternId) {
            if let Ok(sp) = p.cast::<IUIAutomationScrollPattern>() {
                let scrollable = sp
                    .CurrentVerticallyScrollable()
                    .map(|b| b.as_bool())
                    .unwrap_or(false);
                if scrollable {
                    containers.push((cur.clone(), sp));
                }
            }
        }
        match walker.GetParentElement(&cur) {
            Ok(parent) => cur = parent,
            Err(_) => break,
        }
    }

    for (container, sp) in containers {
        let crect = container.CurrentBoundingRectangle().ok()?;
        // Iteratively scroll this container until the target's center sits inside
        // its viewport. If UIA still marks the target off-screen, continue with
        // the next outer scrollable ancestor.
        // 対象の中心がこのコンテナの表示域内に入るまで、繰り返しスクロールする。
        // その後も UIA が画面外と判定する場合は、次の外側のスクロール可能な祖先を試す。
        // 【補足】スクロールの調整手順:
        // 1. 対象の中心 Y がコンテナの上下端の間に入れば終了。
        // 2. 上にはみ出していれば上方向（-1）、下なら下方向（1）へ LargeIncrement/Decrement（ページ単位）で動かす。
        // 3. 前回と逆方向になった（行き過ぎた）ら、以降は Small（行単位）で細かく調整する。
        // 4. 各回 15ms 待ってレイアウトの反映を待つ。最大 60 回で打ち切る。
        let mut last_dir = 0i32;
        for _ in 0..60 {
            let tr = elem.CurrentBoundingRectangle().ok()?;
            let tcy = (tr.top + tr.bottom) / 2;
            if tcy >= crect.top && tcy <= crect.bottom {
                break;
            }
            let dir = if tcy < crect.top { -1 } else { 1 };
            let overshot = last_dir != 0 && dir != last_dir;
            let amount = match (dir, overshot) {
                (-1, false) => ScrollAmount_LargeDecrement,
                (-1, true) => ScrollAmount_SmallDecrement,
                (_, false) => ScrollAmount_LargeIncrement,
                (_, true) => ScrollAmount_SmallIncrement,
            };
            let scrolled = crate::uia::fg_bypass::run_with_uwp_bypass(host_hwnd as isize, || {
                sp.Scroll(ScrollAmount_NoAmount, amount)
            });
            if scrolled.is_err() {
                break;
            }
            last_dir = dir;
            sleep(Duration::from_millis(15));
        }
        let rect = elem.CurrentBoundingRectangle().ok()?;
        let center = ((rect.left + rect.right) / 2, (rect.top + rect.bottom) / 2);
        let visible = elem
            .CurrentIsOffscreen()
            .map(|value| !value.as_bool())
            .unwrap_or(true);
        if visible && crate::input::point_in_window_bounds(host_hwnd, center.0, center.1) {
            return Some(center);
        }
    }

    // 【補足】どの祖先でも見える位置に出せなかった場合も、最後の中心座標を返す。
    // 採用するかは呼び出し元（scroll_into_view_and_recenter の actionable 判定）が決める。
    let rect = elem.CurrentBoundingRectangle().ok()?;
    Some(((rect.left + rect.right) / 2, (rect.top + rect.bottom) / 2))
}
