use std::collections::HashMap;
use std::ffi::c_void;
use std::sync::{Arc, Mutex, OnceLock};

use core_foundation::base::{CFRelease, CFTypeRef};
use core_foundation::mach_port::{
    CFMachPortCreateRunLoopSource, CFMachPortInvalidate, CFMachPortRef,
};
use core_foundation::runloop::{
    kCFRunLoopDefaultMode, CFRunLoopAddSource, CFRunLoopGetCurrent, CFRunLoopRemoveSource,
    CFRunLoopRunInMode,
};

// 【補足】このファイルの役割: バックグラウンドのアプリへ入力（キー・クリック）を送る前に、
// そのアプリが「自分はアクティブで、対象ウィンドウがキーウィンドウだ」と認識しているかを
// プロセスごとに追跡し、足りなければ最小限の準備イベント（Preparation）だけを送る。
// アプリを本当に最前面へ出す（利用者の作業を奪う）ことはしない。
// 主な利用箇所:
// - input/skylight.rs の prepare_background_keyboard / prepare_background_pointer が prepare() を呼ぶ
// - key_focus_guard.rs の spawn_tap、tools/mod.rs の AppMonitors が track() でリースを保持する
// 設計の要点: アプリ側の認識（believes_*）は CGEventTap で監視した通知から推定し、
// 監視が止まった・通知を取り逃した可能性があるときは「何も分からない」状態に戻す（invalidate）。
// 古い推定を信じて準備を省くと、キー入力が別ウィンドウに届くなどの誤操作につながるため。

// 【補足】入力の前に送る準備の種類。
// - None: 既にキーフォーカスを持っていると信じられるので何も送らない。
// - ReturnKeyFocus: アプリはアクティブだがキーフォーカスを失っているので、フォーカスを戻す通知だけ送る。
// - Activate: アプリが非アクティブと認識しているので、アクティブ化通知を送る。
// 実際のイベントは input/app_pointer.rs の focus_events() が生成する。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Preparation {
    None,
    ReturnKeyFocus,
    Activate,
}

// 【補足】1 プロセス分のフォーカス推定状態。
// - believes_active / believes_focus: 「アプリ自身がアクティブ／キーフォーカスありと思っている」かの推定。
// - actual_active: NSWorkspace 上で本当に最前面（アクティブ）かどうか。
// - generation: 推定が無効化・変化するたびに増える世代番号。準備を送っている間に
//   状態が変わった場合、古い世代の commit を無視するために使う（楽観的ロックに近い考え方）。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct FocusState {
    believes_active: bool,
    believes_focus: bool,
    actual_active: bool,
    generation: u64,
}

impl FocusState {
    fn preparation(self) -> Preparation {
        if self.believes_focus {
            Preparation::None
        } else if self.believes_active {
            Preparation::ReturnKeyFocus
        } else {
            Preparation::Activate
        }
    }

    fn invalidate(&mut self) {
        self.believes_active = false;
        self.believes_focus = false;
        self.generation = self.generation.wrapping_add(1);
    }

    // 【補足】アプリに届いた NSEvent 通知から推定を更新する。
    // kind 13 は NSEventTypeAppKitDefined で、subtype 1=アプリがアクティブ化、2=非アクティブ化。
    // 【推測】kind 21 は非公開のシステム通知で、0x1000/0x4000/0xf102/2 はキーフォーカス喪失、
    // 0x8000 はキーフォーカス獲得を表す（app_pointer.rs の ReturnKeyFocus も 21/0x8000 を送る）。
    // `subtype as u16` で符号付き i16 を符号なしに読み替えてから 16 進値と照合している。
    fn notification(&mut self, kind: usize, subtype: i16) {
        match (kind, subtype as u16) {
            (13, 1) => {
                self.believes_active = true;
                self.believes_focus = true;
            }
            (13, 2) => self.invalidate(),
            (21, 0x1000 | 0x4000 | 0xf102 | 2) => {
                self.believes_focus = false;
                self.generation = self.generation.wrapping_add(1);
            }
            (21, 0x8000) => self.believes_focus = true,
            _ => {}
        }
    }

    // 【補足】準備イベントの送信に成功した後、その効果を推定に反映する。
    // 送信前に取得した generation と今の値が違えば、送信中にフォーカス喪失などが起きたので反映しない
    // （成功扱いで上書きすると、実際は失ったフォーカスを「ある」と誤認してしまう）。
    fn commit(&mut self, generation: u64, preparation: Preparation) {
        if self.generation != generation {
            return;
        }
        match preparation {
            Preparation::None => {}
            Preparation::ReturnKeyFocus => self.believes_focus = true,
            Preparation::Activate => {
                self.believes_active = true;
                self.believes_focus = true;
            }
        }
    }
}

// 【補足】レジストリに登録されるプロセスごとの情報。
// stamp はプロセス開始時刻などから作る識別子で、同じ PID が別プロセスに再利用された場合を見分ける。
// owners は FocusLease の保有数（参照カウント）。monitored / click_monitored は
// それぞれ通知監視タップ・利用者クリック監視タップが動作中かどうか。
struct ProcessFocus {
    pid: i32,
    stamp: (u64, u64),
    owners: usize,
    window_id: u32,
    state: FocusState,
    monitored: bool,
    click_monitored: bool,
}

// 【補足】PID → プロセス情報 の全体表。OnceLock で遅延初期化されるプロセス全体のシングルトン
// （Java の static final フィールド＋遅延初期化に相当）。各値も Mutex で保護し、監視スレッドと共有する。
type Registry = Mutex<HashMap<i32, Arc<Mutex<ProcessFocus>>>>;

fn registry() -> &'static Registry {
    static REGISTRY: OnceLock<Registry> = OnceLock::new();
    REGISTRY.get_or_init(|| Mutex::new(HashMap::new()))
}

fn process_stamp(pid: i32) -> Option<(u64, u64)> {
    crate::ax::enablement::process_start_stamp(pid)
}

// 【補足】あるプロセスのフォーカス監視を「使用中」に保つためのリース（RAII）。
// track() で取得し、Drop で owners を減らして 0 になればレジストリから外す。
// 監視スレッドは owners>0 の間だけ動き続ける。
pub(crate) struct FocusLease {
    pid: i32,
    stamp: (u64, u64),
    process: Arc<Mutex<ProcessFocus>>,
}

impl FocusLease {
    pub(crate) fn wait_until_monitored(&self, timeout: std::time::Duration) -> bool {
        let deadline = std::time::Instant::now() + timeout;
        while self.is_current() {
            if self.process.lock().is_ok_and(|entry| entry.monitored) {
                return true;
            }
            if std::time::Instant::now() >= deadline {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        false
    }

    // 【補足】このリースがまだ有効か: プロセスが同一（stamp 一致）で、レジストリ上の項目が
    // 自分の持つ項目と同じオブジェクト（Arc::ptr_eq、Java の == による参照比較）であること。
    pub(crate) fn is_current(&self) -> bool {
        process_stamp(self.pid) == Some(self.stamp)
            && registry().lock().is_ok_and(|entries| {
                entries.get(&self.pid).is_some_and(|entry| {
                    Arc::ptr_eq(entry, &self.process)
                        && entry.lock().is_ok_and(|entry| entry.owners > 0)
                })
            })
    }
}

// 【補足】リース解放時は、レジストリ上の項目が自分のものと同一の場合だけ owners を減らす。
// 監視の作り直しで置き換わった新しい項目を、古いリースが誤って消さないため（テスト
// old_lease_cannot_remove_replacement_monitor_for_same_process が検証）。
impl Drop for FocusLease {
    fn drop(&mut self) {
        if let Ok(mut entries) = registry().lock() {
            let remove = entries.get(&self.pid).is_some_and(|entry| {
                if !Arc::ptr_eq(entry, &self.process) {
                    return false;
                }
                let Ok(mut entry) = entry.lock() else {
                    return false;
                };
                if entry.stamp != self.stamp {
                    return false;
                }
                entry.owners = entry.owners.saturating_sub(1);
                entry.owners == 0
            });
            if remove {
                entries.remove(&self.pid);
            }
        }
    }
}

// 【補足】pid のフォーカス監視を開始（既にあれば共有）し、リースを返す。
// 同じ PID でも stamp が異なる古い項目（別プロセス）は捨ててから作り直す。
// `?` は Err なら即座に呼び出し元へ返す演算子（Java で例外を上へ投げるのに近い）。
pub(crate) fn track(pid: i32) -> anyhow::Result<FocusLease> {
    let stamp =
        process_stamp(pid).ok_or_else(|| anyhow::anyhow!("input target process is unavailable"))?;
    let mut entries = registry()
        .lock()
        .map_err(|_| anyhow::anyhow!("input focus registry poisoned"))?;
    if entries
        .get(&pid)
        .is_some_and(|entry| entry.lock().map_or(true, |entry| entry.stamp != stamp))
    {
        entries.remove(&pid);
    }
    let process = entries.entry(pid).or_insert_with(|| {
        let process = Arc::new(Mutex::new(ProcessFocus {
            pid,
            stamp,
            owners: 0,
            window_id: 0,
            state: FocusState::default(),
            monitored: false,
            click_monitored: false,
        }));
        start_monitor(pid, Arc::clone(&process));
        process
    });
    process
        .lock()
        .map_err(|_| anyhow::anyhow!("input focus state poisoned"))?
        .owners += 1;
    Ok(FocusLease {
        pid,
        stamp,
        process: Arc::clone(process),
    })
}

// 【補足】入力直前に呼ばれ、必要な準備イベントを決めて send コールバックで送る。
// 戻り値 true は「何かを送った」（呼び出し側の skylight.rs は 100ms 待ってから入力する）。
// 手順:
// 1. NSWorkspace 上の実際のアクティブ状態と、WindowServer 上のキーフォーカスを調べる。
// 2. レジストリの項目を取得・作成する（監視スレッドも起動）。
// 3. 監視が動いていない、または対象ウィンドウが変わったなら推定を捨て、実測値で置き直す。
// 4. preparation() で必要な準備を決め、None なら何もしない。
// 5. send を呼び、成功なら commit（世代が同じ場合のみ反映）、失敗なら推定を無効化する。
pub(super) fn prepare(
    pid: i32,
    window_id: u32,
    send: impl FnOnce(Preparation) -> anyhow::Result<()>,
) -> anyhow::Result<bool> {
    let stamp = process_stamp(pid)
        .ok_or_else(|| anyhow::anyhow!("could not establish the input process lifetime"))?;
    install_activation_observer();
    let actual_active = unsafe {
        objc2_app_kit::NSRunningApplication::runningApplicationWithProcessIdentifier(pid)
            .is_some_and(|app| app.isActive())
    };
    let has_key_focus = super::skylight::key_focus_matches(pid, window_id) == Some(true);
    let process = {
        let mut entries = registry()
            .lock()
            .map_err(|_| anyhow::anyhow!("input focus registry poisoned"))?;
        if entries
            .get(&pid)
            .is_some_and(|entry| entry.lock().map_or(true, |entry| entry.stamp != stamp))
        {
            entries.remove(&pid);
        }
        entries
            .entry(pid)
            .or_insert_with(|| {
                let process = Arc::new(Mutex::new(ProcessFocus {
                    pid,
                    stamp,
                    owners: 0,
                    window_id,
                    state: FocusState {
                        believes_active: actual_active,
                        believes_focus: has_key_focus,
                        actual_active,
                        generation: 0,
                    },
                    monitored: false,
                    click_monitored: false,
                }));
                start_monitor(pid, Arc::clone(&process));
                process
            })
            .clone()
    };
    let (preparation, generation) = {
        let mut entry = process
            .lock()
            .map_err(|_| anyhow::anyhow!("input focus state poisoned"))?;
        if !entry.monitored || entry.window_id != window_id {
            entry.state.invalidate();
            entry.state.believes_active = actual_active;
            entry.state.believes_focus = has_key_focus;
        }
        entry.window_id = window_id;
        entry.state.actual_active = actual_active;
        if actual_active && has_key_focus {
            entry.state.believes_active = true;
            entry.state.believes_focus = true;
        }
        (entry.state.preparation(), entry.state.generation)
    };
    if preparation == Preparation::None {
        return Ok(false);
    }
    let result = send(preparation);
    if let Ok(mut entry) = process.lock() {
        if result.is_ok() {
            entry.state.commit(generation, preparation);
        } else {
            entry.state.invalidate();
        }
    }
    result.map(|()| true)
}

// 【補足】CGEventTap のコールバック関数型と、非公開 API CGEventTapCreateForPid の関数型。
// `extern "C"` は C の呼び出し規約で、OS から直接呼ばれる関数ポインタとして使うために必要。
type TapCallback = unsafe extern "C" fn(*mut c_void, u32, *mut c_void, *mut c_void) -> *mut c_void;
type CreateTap =
    unsafe extern "C" fn(i32, u32, u32, u64, TapCallback, *mut c_void) -> CFMachPortRef;

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGEventGetIntegerValueField(event: *mut c_void, field: u32) -> i64;
    fn CGEventTapCreate(
        location: u32,
        placement: u32,
        options: u32,
        mask: u64,
        callback: TapCallback,
        context: *mut c_void,
    ) -> CFMachPortRef;
}

// 【補足】利用者のクリックを受けて、本当に対象アプリをアクティブ化すべきかの判定。条件:
// アプリは自分がアクティブだと思っている（ドライバーの準備通知による）が実際は非アクティブで、
// クリックの送信元がこのドライバー自身ではなく、宛先がアプリ宛てに合成されたものでもなく、
// マウス直下のウィンドウがそのアプリのもの。
// つまり「ドライバーのせいで見かけだけアクティブになっているアプリを利用者がクリックした」場面で、
// 利用者の操作が効くよう本物のアクティブ化に切り替える。
fn user_click_needs_activation(
    state: FocusState,
    source_pid: i64,
    target_pid: i64,
    driver_pid: i32,
    app_pid: i32,
    window_owner: Option<i32>,
) -> bool {
    state.believes_active
        && !state.actual_active
        && source_pid != i64::from(driver_pid)
        && target_pid != i64::from(app_pid)
        && window_owner == Some(app_pid)
}

unsafe extern "C" fn observe_user_click(
    _proxy: *mut c_void,
    event_type: u32,
    event: *mut c_void,
    context: *mut c_void,
) -> *mut c_void {
    let process = &*(context as *const Mutex<ProcessFocus>);
    if event_type >= 0xffff_fffe {
        if let Ok(mut entry) = process.lock() {
            entry.click_monitored = false;
            entry.state.invalidate();
        }
        return event;
    }
    if event_type != 1 || event.is_null() {
        return event;
    }
    let (pid, stamp, state) = match process.lock() {
        Ok(entry) => (entry.pid, entry.stamp, entry.state),
        Err(_) => return event,
    };
    // 【補足】event_type 0xFFFFFFFE/0xFFFFFFFF はタップが OS によって無効化された通知
    // （タイムアウト・利用者入力）。上で監視停止として扱い推定を捨てている。1 は左ボタン押下。
    // フィールド 41 は送信元プロセス ID、40 は宛先プロセス ID（kCGEventSource/TargetUnixProcessID）。
    let source = CGEventGetIntegerValueField(event, 41);
    let target = CGEventGetIntegerValueField(event, 40);
    if !state.believes_active
        || state.actual_active
        || source == i64::from(libc::getpid())
        || target == i64::from(pid)
    {
        return event;
    }
    // The native enforcer reads mouseEventWindowUnderMousePointer (51), not
    // the synthetic window-routing fields 91/92. Ignore closed or foreign windows.
    // ネイティブの強制処理が読むのは合成イベントのウィンドウ配送
    // フィールド 91／92 でなく、mouseEventWindowUnderMousePointer（51）。
    // すでに閉じたウィンドウや他プロセスのウィンドウは無視する。
    let window = CGEventGetIntegerValueField(event, 51);
    let owner = u32::try_from(window)
        .ok()
        .filter(|id| *id != 0)
        .and_then(crate::windows::window_info_by_id)
        .map(|window| window.pid);
    if user_click_needs_activation(state, source, target, libc::getpid(), pid, owner)
        && process_stamp(pid) == Some(stamp)
    {
        if let Some(app) =
            objc2_app_kit::NSRunningApplication::runningApplicationWithProcessIdentifier(pid)
        {
            crate::focus_steal::allow_user_activation(pid);
            let _ = app.activateWithOptions(objc2_app_kit::NSApplicationActivationOptions(0));
        }
    }
    event
}

// 【補足】対象プロセス宛てのイベントを監視するタップのコールバック。
// 1. タップ無効化通知なら監視停止として推定を捨てる。
// 2. まず key_focus_guard::observe_event に渡す（null が返ればイベントを握りつぶす）。
// 3. 種類 13/21 の通知なら NSEvent に変換して種類とサブタイプを読み、FocusState::notification で推定を更新する。
// autoreleasepool は Objective-C の一時オブジェクトをこのブロックの終わりで解放するための枠。
unsafe extern "C" fn observe_event(
    _proxy: *mut c_void,
    event_type: u32,
    event: *mut c_void,
    context: *mut c_void,
) -> *mut c_void {
    let process = &*(context as *const Mutex<ProcessFocus>);
    if event_type >= 0xffff_fffe {
        if let Ok(mut entry) = process.lock() {
            entry.monitored = false;
            entry.state.invalidate();
        }
        return event;
    }
    let pid = match process.lock() {
        Ok(entry) => entry.pid,
        Err(_) => return event,
    };
    let guarded = crate::key_focus_guard::observe_event(pid, event_type, event);
    if guarded.is_null() {
        return guarded;
    }
    if matches!(event_type, 13 | 21) && !event.is_null() {
        objc2::rc::autoreleasepool(|_| {
            use objc2::{class, msg_send};
            let ns_event: *mut objc2_app_kit::NSEvent = msg_send![class!(NSEvent), eventWithCGEvent: event as *mut super::app_pointer::ObjcCGEvent];
            if !ns_event.is_null() {
                let kind = (*ns_event).r#type().0;
                if matches!(kind, 13 | 21) {
                    let subtype = (*ns_event).subtype().0;
                    if let Ok(mut entry) = process.lock() {
                        entry.state.notification(kind, subtype);
                    }
                }
            }
        });
    }
    event
}

// 【補足】プロセスごとに専用スレッドを立て、そのスレッドの CFRunLoop でタップを動かす。
// 処理の流れ:
// 1. 非公開 API CGEventTapCreateForPid を dlsym で動的に探す（無ければ監視しない）。
// 2. アクティブ化／フォーカス通知（種類 13・21）だけを見るタップを作り、ランループに登録して monitored=true。
// 3. 0.1 秒ずつランループを回しながら、リースが残っているか・プロセスが同一かを確認し、
//    見かけだけアクティブな状態（believes_active && !actual_active）の間だけ
//    利用者クリック監視タップを追加し、不要になれば外す。
// 4. ループを抜けたらタップを解放し、RemoveEntry の Drop でレジストリからも外す。
fn start_monitor(pid: i32, process: Arc<Mutex<ProcessFocus>>) {
    // The observer stays inside the native driver. A stopped or unavailable tap
    // invalidates beliefs; it can never turn into a permanent focus cache.
    // オブザーバーはネイティブドライバー内に置く。イベントタップが
    // 停止したり利用不能になったりしたら、保持している判断結果を
    // 無効化する。フォーカス状態を永続的にキャッシュしてはならない。
    let _ = std::thread::Builder::new()
        .name("cua-app-focus".into())
        .spawn(move || unsafe {
            // 【補足】スレッドがどの経路で終了しても（早期 return でも）後始末するための RAII ガード。
            struct RemoveEntry(i32, Arc<Mutex<ProcessFocus>>);
            impl Drop for RemoveEntry {
                fn drop(&mut self) {
                    if let Ok(mut entry) = self.1.lock() {
                        entry.monitored = false;
                        entry.click_monitored = false;
                        entry.state.invalidate();
                    }
                    if let Ok(mut entries) = registry().lock() {
                        if entries
                            .get(&self.0)
                            .is_some_and(|entry| Arc::ptr_eq(entry, &self.1))
                        {
                            entries.remove(&self.0);
                        }
                    }
                }
            }
            let _remove = RemoveEntry(pid, Arc::clone(&process));
            let symbol = libc::dlsym(libc::RTLD_DEFAULT, c"CGEventTapCreateForPid".as_ptr());
            if symbol.is_null() {
                return;
            }
            let create: CreateTap = std::mem::transmute(symbol);
            let context = Arc::as_ptr(&process) as *mut c_void;
            // Observe only activation/process notifications. No keyboard or
            // pointer contents are collected by the per-process focus monitor.
            // 監視するのはアクティブ化とプロセスの通知だけ。プロセスごとの
            // フォーカス監視では、キー入力やポインター入力の内容を収集しない。
            let tap = create(pid, 0, 0, (1 << 13) | (1 << 21), observe_event, context);
            if tap.is_null() {
                return;
            }
            let source = CFMachPortCreateRunLoopSource(std::ptr::null(), tap, 0);
            if source.is_null() {
                CFMachPortInvalidate(tap);
                CFRelease(tap as CFTypeRef);
                return;
            }
            let run_loop = CFRunLoopGetCurrent();
            CFRunLoopAddSource(run_loop, source, kCFRunLoopDefaultMode);
            if let Ok(mut entry) = process.lock() {
                entry.monitored = true;
            }
            let mut click_tap: CFMachPortRef = std::ptr::null_mut();
            let mut click_source: core_foundation::runloop::CFRunLoopSourceRef =
                std::ptr::null_mut();
            loop {
                CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0.1, 1);
                let (keep, needs_click_tap, click_alive) =
                    process.lock().map_or((false, false, false), |entry| {
                        (
                            entry.monitored
                                && entry.owners > 0
                                && process_stamp(pid) == Some(entry.stamp),
                            entry.state.believes_active && !entry.state.actual_active,
                            entry.click_monitored,
                        )
                    });
                if !keep {
                    break;
                }
                if !click_tap.is_null() && (!needs_click_tap || !click_alive) {
                    CFRunLoopRemoveSource(run_loop, click_source, kCFRunLoopDefaultMode);
                    CFMachPortInvalidate(click_tap);
                    CFRelease(click_source as CFTypeRef);
                    CFRelease(click_tap as CFTypeRef);
                    click_tap = std::ptr::null_mut();
                    click_source = std::ptr::null_mut();
                    if let Ok(mut entry) = process.lock() {
                        entry.click_monitored = false;
                    }
                }
                if needs_click_tap && click_tap.is_null() {
                    // Annotated session, head insert, listen-only, left-mouse-down.
                    // Matches the native tap, and never consumes/reposts user input.
                    // 注釈付きセッションの先頭に挿入し、左マウスボタン押下だけを監視する読み取り専用の
                    // タップ。ネイティブのタップと揃え、利用者の入力を消費したり再送したりしない。
                    click_tap = CGEventTapCreate(2, 0, 1, 1 << 1, observe_user_click, context);
                    if !click_tap.is_null() {
                        click_source =
                            CFMachPortCreateRunLoopSource(std::ptr::null(), click_tap, 0);
                        if !click_source.is_null() {
                            CFRunLoopAddSource(run_loop, click_source, kCFRunLoopDefaultMode);
                            if let Ok(mut entry) = process.lock() {
                                entry.click_monitored = true;
                            }
                        } else {
                            CFMachPortInvalidate(click_tap);
                            CFRelease(click_tap as CFTypeRef);
                            click_tap = std::ptr::null_mut();
                        }
                    }
                }
            }
            if let Ok(mut entry) = process.lock() {
                entry.monitored = false;
                entry.state.invalidate();
            }
            CFRunLoopRemoveSource(run_loop, source, kCFRunLoopDefaultMode);
            CFMachPortInvalidate(tap);
            CFRelease(source as CFTypeRef);
            CFRelease(tap as CFTypeRef);
            if !click_tap.is_null() {
                CFRunLoopRemoveSource(run_loop, click_source, kCFRunLoopDefaultMode);
                CFMachPortInvalidate(click_tap);
                CFRelease(click_source as CFTypeRef);
                CFRelease(click_tap as CFTypeRef);
            }
        });
}

// 【補足】NSWorkspace のアプリアクティブ化通知を一度だけ購読し、全登録プロセスの
// actual_active を更新する（アクティブになった PID だけ true、他は false）。
// focus_steal.rs と同様、専用の NSOperationQueue で受け取り、トークンとキューは意図的に解放しない。
fn install_activation_observer() {
    static INSTALLED: OnceLock<()> = OnceLock::new();
    INSTALLED.get_or_init(|| unsafe {
        use objc2_app_kit::{
            NSWorkspace, NSWorkspaceApplicationKey, NSWorkspaceDidActivateApplicationNotification,
        };
        use objc2_foundation::{NSNotification, NSOperationQueue};
        let center = NSWorkspace::sharedWorkspace().notificationCenter();
        let queue = NSOperationQueue::new();
        queue.setMaxConcurrentOperationCount(1);
        let block = block2::RcBlock::new(|note: std::ptr::NonNull<NSNotification>| {
            let Some(info) = note.as_ref().userInfo() else {
                return;
            };
            let app: *mut objc2::runtime::AnyObject =
                objc2::msg_send![&*info, objectForKey: NSWorkspaceApplicationKey];
            if app.is_null() {
                return;
            }
            let pid: i32 = objc2::msg_send![app, processIdentifier];
            if let Ok(entries) = registry().lock() {
                for (&target, entry) in entries.iter() {
                    if let Ok(mut entry) = entry.lock() {
                        entry.state.actual_active = target == pid;
                    }
                }
            }
        });
        let token = center.addObserverForName_object_queue_usingBlock(
            Some(NSWorkspaceDidActivateApplicationNotification),
            None,
            Some(&queue),
            &block,
        );
        std::mem::forget(token);
        std::mem::forget(queue);
    });
}

// 【補足】テスト。実際のアプリやタップは使わず、状態遷移とリースの寿命管理を検証する。
#[cfg(test)]
mod tests {
    use super::*;

    // 【補足】同じ PID で監視が作り直された後、古いリースを drop しても新しい項目の
    // owners が減らず、レジストリから消えないことを確認する。
    #[test]
    fn old_lease_cannot_remove_replacement_monitor_for_same_process() {
        let pid = -8172;
        let stamp = (1, 2);
        let make = || {
            Arc::new(Mutex::new(ProcessFocus {
                pid,
                stamp,
                owners: 1,
                window_id: 1234,
                state: FocusState::default(),
                monitored: false,
                click_monitored: false,
            }))
        };
        let old = FocusLease {
            pid,
            stamp,
            process: make(),
        };
        let replacement = make();
        registry()
            .lock()
            .unwrap()
            .insert(pid, Arc::clone(&replacement));
        drop(old);
        assert_eq!(replacement.lock().unwrap().owners, 1);
        let retained = registry().lock().unwrap().remove(&pid).unwrap();
        assert!(Arc::ptr_eq(&retained, &replacement));
    }

    // 【補足】実際に生成した準備イベント（Activate / ReturnKeyFocus）をコールバックへ直接渡し、
    // NSEvent への変換と推定更新が正しく働くこと、イベント自体はそのまま返す（握りつぶさない）こと、
    // タップ無効化通知で監視停止・推定破棄になることを確認する。イベントは実際には送信しない。
    #[test]
    fn native_event_callback_decodes_actual_nsevent_selectors_without_posting() {
        use foreign_types::ForeignType;
        let process = Mutex::new(ProcessFocus {
            pid: 42,
            stamp: (1, 2),
            owners: 1,
            window_id: 1234,
            state: FocusState::default(),
            monitored: true,
            click_monitored: false,
        });
        let context = &process as *const _ as *mut c_void;
        for (preparation, kind) in [
            (Preparation::Activate, 13),
            (Preparation::ReturnKeyFocus, 21),
        ] {
            let events = super::super::app_pointer::focus_events(preparation, 1234).unwrap();
            let event = events[0].as_ptr() as *mut c_void;
            assert_eq!(
                unsafe { observe_event(std::ptr::null_mut(), kind, event, context) },
                event
            );
            assert!(process.lock().unwrap().state.believes_focus);
            process.lock().unwrap().state.believes_focus = false;
        }
        unsafe {
            observe_event(
                std::ptr::null_mut(),
                0xffff_fffe,
                std::ptr::null_mut(),
                context,
            );
        }
        let entry = process.lock().unwrap();
        assert!(!entry.monitored);
        assert_eq!(entry.state.preparation(), Preparation::Activate);
    }

    // 【補足】user_click_needs_activation の各条件を 1 つずつ崩し、すべて揃ったときだけ true になることを確認する
    // （引数: 状態, 送信元PID, 宛先PID, ドライバーPID=88, アプリPID=42, ウィンドウ所有者）。
    #[test]
    fn only_external_click_on_falsely_active_window_requests_real_activation() {
        let state = FocusState {
            believes_active: true,
            actual_active: false,
            ..Default::default()
        };
        assert!(user_click_needs_activation(state, 0, 55, 88, 42, Some(42)));
        assert!(!user_click_needs_activation(
            state,
            88,
            55,
            88,
            42,
            Some(42)
        ));
        assert!(!user_click_needs_activation(state, 0, 42, 88, 42, Some(42)));
        assert!(!user_click_needs_activation(state, 0, 55, 88, 42, Some(55)));
        assert!(!user_click_needs_activation(state, 0, 55, 88, 42, None));
        assert!(!user_click_needs_activation(
            FocusState {
                actual_active: true,
                ..state
            },
            0,
            55,
            88,
            42,
            Some(42)
        ));
        assert!(!user_click_needs_activation(
            FocusState::default(),
            0,
            55,
            88,
            42,
            Some(42)
        ));
    }

    // 【補足】準備の種類は推定（believes_*）だけで決まり、実際のアクティブ状態には左右されないことを確認する。
    #[test]
    fn preparation_uses_beliefs_independently_of_actual_activation() {
        for actual_active in [false, true] {
            let mut state = FocusState {
                actual_active,
                ..Default::default()
            };
            assert_eq!(state.preparation(), Preparation::Activate);
            state.believes_active = true;
            assert_eq!(state.preparation(), Preparation::ReturnKeyFocus);
            state.believes_focus = true;
            assert_eq!(state.preparation(), Preparation::None);
            state.believes_active = false;
            assert_eq!(state.preparation(), Preparation::None);
        }
    }

    // 【補足】キーフォーカス喪失通知では再アクティブ化でなくフォーカス返却だけが必要になり、
    // 非アクティブ化通知では再びアクティブ化が必要になることを確認する。
    #[test]
    fn notification_loss_requires_focus_return_without_reactivation() {
        let mut state = FocusState::default();
        state.commit(0, Preparation::Activate);
        assert!(!state.actual_active);
        state.notification(21, 0x4000);
        assert_eq!(state.preparation(), Preparation::ReturnKeyFocus);
        state.notification(21, 0x8000u16 as i16);
        assert_eq!(state.preparation(), Preparation::None);
        state.notification(13, 2);
        assert_eq!(state.preparation(), Preparation::Activate);
    }

    // 【補足】準備送信中にフォーカス喪失通知が来た場合、古い世代での commit が無視されることを確認する。
    #[test]
    fn focus_loss_during_post_cannot_be_overwritten_by_success_commit() {
        let mut state = FocusState::default();
        let generation = state.generation;
        state.notification(21, 0x1000);
        state.commit(generation, Preparation::Activate);
        assert_eq!(state.preparation(), Preparation::Activate);
    }

    // 【補足】invalidate は推定 2 つを捨てて世代を進めるが、実測の actual_active は残すことを確認する。
    #[test]
    fn unknown_or_stopped_monitor_discards_both_beliefs() {
        let mut state = FocusState {
            believes_active: true,
            believes_focus: true,
            actual_active: true,
            generation: 4,
        };
        state.invalidate();
        assert_eq!(state.preparation(), Preparation::Activate);
        assert!(state.actual_active);
        assert_eq!(state.generation, 5);
    }
}
