use std::collections::HashMap;
// 【補足】このファイルの役割: アプリが「今開いているポップアップメニュー（コンテキストメニュー等）」を
// AX 通知（AXObserver）で追跡し、その AXMenu 要素を保持しておく。
// - 起点: tools/mod.rs の watch_app() が track(pid) を呼び、アプリごとに監視スレッドを 1 本起動する
// - 利用: bindings.rs の copy_open_menu_context() が copy_current() で「開いているメニュー」を取得し、
//   exact_target.rs が contains() で「操作対象の要素がそのメニューの中にあるか」を判定する
// AX ツリーからは開いているポップアップメニューを確実に辿れないことがあるため、
// 開閉通知を受けて覚えておく方式にしている【推測】。
use std::ffi::c_void;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex, OnceLock, Weak,
};

use core_foundation::base::{CFEqual, CFRelease, CFRetain, CFTypeRef, TCFType};
use core_foundation::runloop::{
    kCFRunLoopDefaultMode, CFRunLoopAddSource, CFRunLoopGetCurrent, CFRunLoopRemoveSource,
    CFRunLoopRunInMode, CFRunLoopSourceRef,
};
use core_foundation::string::{CFString, CFStringRef};

use super::bindings::*;

// 【補足】AXObserverRef（C の不透明ポインタ）と、通知時に呼ばれる C 形式のコールバック関数の型。
// `extern "C"` は C の呼び出し規約で呼べる関数であることを示す（Java の JNI のネイティブ境界に近い）。
type Observer = *mut c_void;
type Callback = unsafe extern "C" fn(Observer, AXUIElementRef, CFStringRef, *mut c_void);

// 【補足】AXObserver 関連の C 関数を ApplicationServices フレームワークから直接リンクする FFI 宣言。
#[link(name = "ApplicationServices", kind = "framework")]
extern "C" {
    fn AXObserverCreate(pid: i32, callback: Callback, observer: *mut Observer) -> AXError;
    fn AXObserverAddNotification(
        observer: Observer,
        element: AXUIElementRef,
        notification: CFStringRef,
        context: *mut c_void,
    ) -> AXError;
    fn AXObserverGetRunLoopSource(observer: Observer) -> CFRunLoopSourceRef;
}

// 【補足】保持中の AXMenu 要素（ポインタを usize として格納）。Drop（Java の close / finalizer に相当し、
// スコープを抜けたり上書きされたりした瞬間に確実に呼ばれる）で CFRelease し、参照カウントを戻す。
// 生ポインタのままだとスレッド間で共有できないため、usize に変換して Mutex に入れている【推測】。
struct MenuElement(usize);

impl Drop for MenuElement {
    fn drop(&mut self) {
        unsafe {
            CFRelease(self.0 as CFTypeRef);
        }
    }
}

// 【補足】監視スレッドと利用側で共有する状態。
// - pid / stamp: 監視対象のプロセスと、その起動時刻スタンプ（PID 再利用で別プロセスを誤認しないため）
// - menu: 今開いているメニュー（閉じていれば None）
// - stopped: 監視を止める合図。AtomicBool はロック不要で複数スレッドから読み書きできるフラグ
struct MenuState {
    pid: i32,
    stamp: (u64, u64),
    menu: Mutex<Option<MenuElement>>,
    stopped: AtomicBool,
}

// 【補足】監視のハンドル。Arc（スレッド安全な参照カウント付き共有ポインタ）で共有され、
// 最後の所有者が手放す（Drop される）と stopped を立てて監視スレッドを終了させる。
pub(crate) struct MenuMonitor(Arc<MenuState>);

impl MenuMonitor {
    // 【補足】監視がまだ有効か: 停止しておらず、かつ同じ PID のプロセスが同じ起動時刻のまま存在すること。
    pub(crate) fn is_current(&self) -> bool {
        !self.0.stopped.load(Ordering::Acquire)
            && super::enablement::process_start_stamp(self.0.pid) == Some(self.0.stamp)
    }
}

impl Drop for MenuMonitor {
    fn drop(&mut self) {
        self.0.stopped.store(true, Ordering::Release);
    }
}

// 【補足】PID → 監視ハンドルのプロセス全体で 1 つのレジストリ（OnceLock で初回アクセス時に初期化する
// static。Java の遅延初期化シングルトンに相当）。Weak で持つので、レジストリ自体は監視を延命しない。
fn registry() -> &'static Mutex<HashMap<i32, Weak<MenuMonitor>>> {
    static REGISTRY: OnceLock<Mutex<HashMap<i32, Weak<MenuMonitor>>>> = OnceLock::new();
    REGISTRY.get_or_init(|| Mutex::new(HashMap::new()))
}

// 【補足】AXObserver から呼ばれる通知コールバック（監視スレッドの run loop 上で実行される）。
// context には MenuState へのポインタが入っている。
// - AXMenuClosed: 保持していたメニューを捨てる（MenuElement の Drop で解放される）
// - AXMenuOpened: 要素が対象 PID の AXMenu であることを確かめてから、CFRetain して保持する
unsafe extern "C" fn notification(
    _observer: Observer,
    element: AXUIElementRef,
    name: CFStringRef,
    context: *mut c_void,
) {
    let state = &*(context as *const MenuState);
    if state.stopped.load(Ordering::Acquire) {
        return;
    }
    let name = CFString::wrap_under_get_rule(name).to_string();
    if name == "AXMenuClosed" {
        if let Ok(mut menu) = state.menu.lock() {
            *menu = None;
        }
    } else if name == "AXMenuOpened" {
        if !element.is_null() {
            let _ = AXUIElementSetMessagingTimeout(element, 0.1);
        }
        let mut pid = 0;
        if !element.is_null()
            && AXUIElementGetPid(element, &mut pid) == kAXErrorSuccess
            && pid == state.pid
            && copy_string_attr(element, "AXRole").as_deref() == Some("AXMenu")
        {
            if let Ok(mut menu) = state.menu.lock() {
                CFRetain(element as CFTypeRef);
                *menu = Some(MenuElement(element as usize));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // 【補足】AXMenuClosed 通知で、保持していたメニューが None になり参照カウントが 1 つ減る
    // （＝リークしない）ことを確認する。要素引数は null で、フォーカス等の AX 問い合わせを
    // 行わずに処理できることも同時に確かめている。
    #[test]
    fn closed_notification_releases_retained_menu_without_querying_focus() {
        let value = CFString::new("retained menu identity for close notification test");
        let ptr = value.as_CFTypeRef();
        unsafe {
            CFRetain(ptr);
        }
        let state = MenuState {
            pid: 42,
            stamp: (1, 2),
            menu: Mutex::new(Some(MenuElement(ptr as usize))),
            stopped: AtomicBool::new(false),
        };
        let before = unsafe { core_foundation::base::CFGetRetainCount(ptr) };
        unsafe {
            notification(
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                CFString::new("AXMenuClosed").as_concrete_TypeRef(),
                &state as *const _ as *mut c_void,
            );
        }
        assert!(state.menu.lock().unwrap().is_none());
        assert_eq!(
            unsafe { core_foundation::base::CFGetRetainCount(ptr) },
            before - 1
        );
    }

    // 【補足】MenuMonitor の複製が複数あるとき、最後の 1 つが drop されるまで stopped が立たないこと、
    // 監視スレッドが MenuState を保持し続けていても最後の所有者の drop で停止できることを確認する。
    #[test]
    fn last_owner_stops_monitor_even_when_worker_keeps_state_alive() {
        let state = Arc::new(MenuState {
            pid: 42,
            stamp: (1, 2),
            menu: Mutex::new(None),
            stopped: AtomicBool::new(false),
        });
        let monitor = Arc::new(MenuMonitor(Arc::clone(&state)));
        let second = Arc::clone(&monitor);
        drop(monitor);
        assert!(!state.stopped.load(Ordering::Acquire));
        drop(second);
        assert!(state.stopped.load(Ordering::Acquire));
    }
}

// 【補足】指定 PID のメニュー監視を開始（または既存のものを再利用）して返す。手順:
// 1. レジストリから死んだエントリを掃除し、有効な既存監視があればそれを返す
// 2. プロセス起動時刻スタンプを取得（取れなければプロセスが存在しないのでエラー）
// 3. 専用スレッド "cua-app-menus" を起動し、その中で
//    a. AXObserver を作って AXMenuOpened / AXMenuClosed を登録し、run loop に接続する
//    b. NSWorkspace の「アプリが非アクティブになった」通知でもメニューを破棄する
//       （アプリ切り替えでメニューは閉じるが、Closed 通知が来ない場合への備え【推測】）
//    c. 準備完了を channel で知らせ、停止またはプロセス終了まで 50ms 刻みで run loop を回す
//    d. 終了時に通知登録を外し、observer を解放する
// 4. 2 秒以内に準備完了の合図が来なければ「通知非対応」としてエラーにする
pub(crate) fn track(pid: i32) -> anyhow::Result<Arc<MenuMonitor>> {
    let mut entries = registry()
        .lock()
        .map_err(|_| anyhow::anyhow!("menu registry poisoned"))?;
    entries.retain(|_, entry| entry.strong_count() != 0);
    if let Some(monitor) = entries
        .get(&pid)
        .and_then(Weak::upgrade)
        .filter(|m| m.is_current())
    {
        return Ok(monitor);
    }
    let stamp = super::enablement::process_start_stamp(pid)
        .ok_or_else(|| anyhow::anyhow!("menu target process is unavailable"))?;
    let state = Arc::new(MenuState {
        pid,
        stamp,
        menu: Mutex::new(None),
        stopped: AtomicBool::new(false),
    });
    let monitor = Arc::new(MenuMonitor(Arc::clone(&state)));
    let (ready, started) = std::sync::mpsc::sync_channel(1);
    std::thread::Builder::new()
        .name("cua-app-menus".into())
        .spawn(move || {
            objc2::rc::autoreleasepool(|_| unsafe {
                let mut observer = std::ptr::null_mut();
                let status = AXObserverCreate(pid, notification, &mut observer);
                if status != kAXErrorSuccess || observer.is_null() {
                    let _ = ready.send(false);
                    state.stopped.store(true, Ordering::Release);
                    return;
                }
                let app = AXUIElementCreateApplication(pid);
                if app.is_null() {
                    CFRelease(observer as CFTypeRef);
                    let _ = ready.send(false);
                    state.stopped.store(true, Ordering::Release);
                    return;
                }
                let _ = AXUIElementSetMessagingTimeout(app, 0.1);
                let context = Arc::as_ptr(&state) as *mut c_void;
                let registered = ["AXMenuOpened", "AXMenuClosed"].into_iter().all(|name| {
                    AXObserverAddNotification(
                        observer,
                        app,
                        CFString::new(name).as_concrete_TypeRef(),
                        context,
                    ) == kAXErrorSuccess
                });
                CFRelease(app as CFTypeRef);
                if !registered {
                    CFRelease(observer as CFTypeRef);
                    let _ = ready.send(false);
                    state.stopped.store(true, Ordering::Release);
                    return;
                }
                let run_loop = CFRunLoopGetCurrent();
                let source = AXObserverGetRunLoopSource(observer);
                CFRunLoopAddSource(run_loop, source, kCFRunLoopDefaultMode);

                use objc2_app_kit::{
                    NSWorkspace, NSWorkspaceApplicationKey,
                    NSWorkspaceDidDeactivateApplicationNotification,
                };
                use objc2_foundation::NSNotification;
                let center = NSWorkspace::sharedWorkspace().notificationCenter();
                let weak = Arc::downgrade(&state);
                let block = block2::RcBlock::new(move |note: std::ptr::NonNull<NSNotification>| {
                    let Some(state) = weak.upgrade() else {
                        return;
                    };
                    let Some(info) = note.as_ref().userInfo() else {
                        return;
                    };
                    let app: *mut objc2::runtime::AnyObject =
                        objc2::msg_send![&*info, objectForKey: NSWorkspaceApplicationKey];
                    if !app.is_null() {
                        let owner: i32 = objc2::msg_send![app, processIdentifier];
                        if owner == state.pid {
                            if let Ok(mut menu) = state.menu.lock() {
                                *menu = None;
                            }
                        }
                    }
                });
                let token = center.addObserverForName_object_queue_usingBlock(
                    Some(NSWorkspaceDidDeactivateApplicationNotification),
                    None,
                    None,
                    &block,
                );
                let _ = ready.send(true);
                while !state.stopped.load(Ordering::Acquire)
                    && super::enablement::process_start_stamp(pid) == Some(stamp)
                {
                    CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0.05, 1);
                }
                state.stopped.store(true, Ordering::Release);
                if let Ok(mut menu) = state.menu.lock() {
                    *menu = None;
                }
                center.removeObserver(&token);
                CFRunLoopRemoveSource(run_loop, source, kCFRunLoopDefaultMode);
                CFRelease(observer as CFTypeRef);
            });
        })?;
    if started.recv_timeout(std::time::Duration::from_secs(2)) != Ok(true) {
        anyhow::bail!("application does not provide menu notifications");
    }
    entries.insert(pid, Arc::downgrade(&monitor));
    Ok(monitor)
}

/// Returns a retained live menu; the caller owns its release.
///
/// 現在のメニューを参照保持した状態で返す。解放は呼び出し元が行う。
pub(super) unsafe fn copy_current(pid: i32) -> Option<AXUIElementRef> {
    let monitor = registry().lock().ok()?.get(&pid)?.upgrade()?;
    if !monitor.is_current() {
        return None;
    }
    let menu = monitor.0.menu.lock().ok()?;
    let element = menu.as_ref()?.0 as AXUIElementRef;
    CFRetain(element as CFTypeRef);
    Some(element)
}

// 【補足】element が「今開いているメニュー」の内側にあるかを判定する。
// element から AXParent を最大 40 階層たどり、途中でメニュー要素と一致すれば真。
// 一致した場合も、判定の間にメニューが閉じた・差し替わった可能性があるため、
// 最後にもう一度 copy_current() して同じメニューのままかを確認する（競合状態の対策）。
// 取得した要素はすべて CFRelease して参照カウントを戻している。
pub(super) unsafe fn contains(pid: i32, element: AXUIElementRef) -> bool {
    let Some(menu) = copy_current(pid) else {
        return false;
    };
    let mut current = element;
    CFRetain(current as CFTypeRef);
    let mut matched = false;
    for _ in 0..40 {
        let mut owner = 0;
        if AXUIElementGetPid(current, &mut owner) != kAXErrorSuccess || owner != pid {
            break;
        }
        if CFEqual(current as CFTypeRef, menu as CFTypeRef) != 0 {
            matched = true;
            break;
        }
        let Some(parent) = copy_element_attr(current, "AXParent") else {
            break;
        };
        CFRelease(current as CFTypeRef);
        current = parent;
    }
    CFRelease(current as CFTypeRef);
    if matched {
        matched = copy_current(pid).is_some_and(|fresh| {
            let same = CFEqual(fresh as CFTypeRef, menu as CFTypeRef) != 0;
            CFRelease(fresh as CFTypeRef);
            same
        });
    }
    CFRelease(menu as CFTypeRef);
    matched
}
