//! Content-free physical input detection. Hooks always forward every event.
//!
//! 物理入力の内容を記録せず、有無だけを検出する。
//! フックは常にすべてのイベントを後続へ転送する。
// 【補足】このファイルの役割:
// - 前面配送（SendInput で実際のカーソル/キーボードを動かす）中に、人間が物理的に
//   キーボードやマウスを触ったかを検出する。検出したら合成入力を途中で止め、
//   `user_input_detected` エラーを返す（人の操作と AI の操作が混ざって誤操作になるのを防ぐ）。
// - 呼び出し元: keyboard.rs の send_text_synthesized 系が `Guard::start()` で監視を開始し、
//   keyboard.rs / mouse.rs が 1 イベントごとに `checkpoint()` を呼んで中断判定する。
// - キー内容などは記録しない（プライバシー配慮）。「物理入力があった」フラグだけを立てる。
// - 低レベルフック（WH_KEYBOARD_LL / WH_MOUSE_LL）はメッセージループを回すスレッドで
//   呼ばれるため、専用ワーカースレッドを立ててフック登録とメッセージポンプを行う。
use anyhow::{anyhow, bail, Result};
use std::cell::RefCell;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use std::time::Duration;
use windows::Win32::Foundation::{LPARAM, LRESULT, WPARAM};
use windows::Win32::UI::WindowsAndMessaging::*;
// 【補足】監視スレッドと呼び出し元スレッドで共有する状態。`Arc`（参照カウント付き共有ポインタ）で包み、
// `AtomicBool` でロックなしに読み書きする。stopped=ワーカー停止要求、detected=物理入力を検出済み。
#[derive(Default)]
struct State {
    stopped: AtomicBool,
    detected: AtomicBool,
}
// 【補足】`thread_local!` はスレッドごとに別の値を持つ変数（Java の ThreadLocal 相当）。
// - OBSERVING: フックを登録したワーカースレッド側で、フック関数 `mark()` が書き込む先の State。
// - ACTIVE: 入力を送る呼び出し元スレッド側で、`checkpoint()` が参照する State。
//   入れ子で Guard が作られた場合に備え、Guard は直前の値（previous）を保存し Drop で戻す。
thread_local! {
    static OBSERVING: RefCell<Option<Arc<State>>> = const { RefCell::new(None) };
    static ACTIVE: RefCell<Option<Arc<State>>> = const { RefCell::new(None) };
}
// 【補足】低レベルキーボードフックのコールバック（Win32 から呼ばれるので `extern "system"`）。
// LLKHF_INJECTED フラグが立っていない＝SendInput 等の合成ではなく物理キー入力なので検出扱いにする。
// どの場合も CallNextHookEx で次のフックへ渡し、ユーザーの入力自体は妨げない。
unsafe extern "system" fn keyboard(code: i32, w: WPARAM, l: LPARAM) -> LRESULT {
    if code >= 0
        && !(*(l.0 as *const KBDLLHOOKSTRUCT))
            .flags
            .contains(LLKHF_INJECTED)
    {
        mark();
    }
    CallNextHookEx(None, code, w, l)
}
// 【補足】低レベルマウスフック。`flags & 1` は LLMHF_INJECTED（合成入力）ビットで、0 なら物理入力。
unsafe extern "system" fn mouse(code: i32, w: WPARAM, l: LPARAM) -> LRESULT {
    if code >= 0 && (*(l.0 as *const MSLLHOOKSTRUCT)).flags & 1 == 0 {
        mark();
    }
    CallNextHookEx(None, code, w, l)
}
fn mark() {
    OBSERVING.with(|state| {
        if let Some(state) = state.borrow().as_ref() {
            state.detected.store(true, Ordering::Release);
        }
    });
}
// 【補足】物理入力監視の RAII ガード（Java の try-with-resources の AutoCloseable に相当）。
// `start()` で監視スレッドを起動し、変数がスコープを抜けると `Drop` でフック解除・スレッド終了する。
pub(super) struct Guard {
    state: Arc<State>,
    previous: Option<Arc<State>>,
    worker: Option<std::thread::JoinHandle<()>>,
}
impl Guard {
    // 【補足】起動手順:
    //   1. 共有 State を作り、ワーカースレッド "cua-user-input" を起動。
    //   2. ワーカーでキーボード/マウスの低レベルフックを登録し、成否を sync_channel で通知。
    //   3. ワーカーは stopped になるまで PeekMessage でメッセージを処理（フック呼び出しに必要）。
    //   4. 呼び出し元は最大 1 秒待ち、失敗/タイムアウトなら入力を一切送らずエラーにする
    //      （監視なしで前面入力を送ると人の操作と衝突しうるため、安全側に倒す）。
    //   5. 成功したら ACTIVE に State を設定し、以前の値を previous に退避。
    pub(super) fn start() -> Result<Self> {
        let state = Arc::new(State::default());
        let worker_state = state.clone();
        let (ready, started) = std::sync::mpsc::sync_channel(1);
        let worker = std::thread::Builder::new()
            .name("cua-user-input".into())
            .spawn(move || unsafe {
                OBSERVING.with(|state| {
                    state.replace(Some(worker_state.clone()));
                });
                let keyboard = match SetWindowsHookExW(WH_KEYBOARD_LL, Some(keyboard), None, 0) {
                    Ok(hook) => hook,
                    Err(error) => {
                        let _ = ready.send(Err(error.to_string()));
                        return;
                    }
                };
                let mouse = match SetWindowsHookExW(WH_MOUSE_LL, Some(mouse), None, 0) {
                    Ok(hook) => hook,
                    Err(error) => {
                        let _ = UnhookWindowsHookEx(keyboard);
                        let _ = ready.send(Err(error.to_string()));
                        return;
                    }
                };
                let _ = ready.send(Ok(()));
                let mut message = MSG::default();
                while !worker_state.stopped.load(Ordering::Acquire) {
                    while PeekMessageW(&mut message, None, 0, 0, PM_REMOVE).as_bool() {
                        let _ = TranslateMessage(&message);
                        DispatchMessageW(&message);
                    }
                    std::thread::sleep(Duration::from_millis(1));
                }
                let _ = UnhookWindowsHookEx(mouse);
                let _ = UnhookWindowsHookEx(keyboard);
                OBSERVING.with(|state| {
                    state.take();
                });
            })?;
        match started.recv_timeout(Duration::from_secs(1)) {
            Ok(Ok(())) => {}
            failure => {
                state.stopped.store(true, Ordering::Release);
                let _ = worker.join();
                bail!("foreground_unavailable: physical-input observer could not start; no input was sent: {failure:?}");
            }
        }
        let previous = ACTIVE.with(|active| active.replace(Some(state.clone())));
        Ok(Self {
            state,
            previous,
            worker: Some(worker),
        })
    }
}
impl Drop for Guard {
    fn drop(&mut self) {
        ACTIVE.with(|active| {
            active.replace(self.previous.take());
        });
        self.state.stopped.store(true, Ordering::Release);
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}
// 【補足】合成入力を 1 つ送るごとに呼ぶ中断判定。現在のスレッドで有効な Guard が
// 物理入力を検出していれば `user_input_detected` エラーを返し、呼び出し元は `?` で即座に送信を打ち切る。
// Guard が無い（背面配送など）ときは常に Ok。
pub(super) fn checkpoint() -> Result<()> {
    if ACTIVE.with(|active| {
        active
            .borrow()
            .as_ref()
            .is_some_and(|state| state.detected.load(Ordering::Acquire))
    }) {
        return Err(anyhow!("user_input_detected: physical input arrived during foreground delivery; input stopped; observe before retrying"));
    }
    Ok(())
}
