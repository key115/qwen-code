//! Observe physical XI2 slave input during foreground transactions. Events always pass through.
//!
//! フォアグラウンド操作中に物理 XI2 スレーブの
//! 入力を観測する。イベントは常にそのまま通す。

// 【補足】このファイルの役割: エージェントがフォアグラウンド（実際にフォーカスを移して）入力を送っている間に、
// 人間が物理キーボード/マウスを触ったかを検知する。検知したら以降の入力送信を止め、
// 人間の操作とエージェントの操作が混ざって誤入力になるのを防ぐ。
// XI2（X Input Extension 2）の Raw イベントを購読するだけで、イベントを横取り（grab）はしないため、
// 人間の入力自体は妨げない。
// 主な利用箇所:
// - `input/mod.rs` の `with_x11_foreground()` が `Guard::start()` を張り、送信前後に `checkpoint()` を呼ぶ。
// - `input/focus_guard.rs` の `BackgroundFocusGuard::begin()` が `Observer::start()` を直接使う。
use anyhow::{bail, Result};
use std::cell::RefCell;
use std::collections::HashSet;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use std::time::Duration;
use x11rb::connection::Connection;
use x11rb::protocol::{
    xinput::{ConnectionExt, Device, DeviceType, EventMask, XIEventMask},
    Event,
};
use x11rb::rust_connection::RustConnection;

// 【補足】監視スレッドと呼び出し側で共有するフラグ。`AtomicBool` はロックなしでスレッド間共有できる
// bool（Java の AtomicBoolean / volatile boolean に相当）。
// - `stopped`: 監視スレッドへの停止要求。
// - `detected`: 物理入力を検知した（または監視が壊れた）ことを示す。
#[derive(Default)]
struct State {
    stopped: AtomicBool,
    detected: AtomicBool,
}
// 【補足】現在のスレッドで有効な監視状態。`thread_local!` は Java の ThreadLocal に相当し、
// `checkpoint()` が引数なしで「いま張られている Guard」の状態を参照できるようにする。
thread_local! { static ACTIVE: RefCell<Option<Arc<State>>> = const { RefCell::new(None) }; }
pub(super) struct Observer {
    state: Arc<State>,
    worker: Option<std::thread::JoinHandle<()>>,
}
impl Observer {
    // 【補足】監視を開始する手順:
    // 1. 専用の X 接続を開き、XI2 のバージョンを確認する。
    // 2. 全入力デバイスを列挙し、「物理デバイス」の ID 集合を作る。XTEST（合成入力）や
    //    cua-driver 自身が作った仮想デバイス（名前が cua-/CUA v1./qwen-cua で始まるもの）は除外する。
    //    除外しないと、エージェント自身の入力を人間の入力と誤検知してしまう。
    // 3. ルートウィンドウで Raw のキー/ボタン/移動イベントを購読する。
    // 4. バックグラウンドスレッドで 1ms 間隔でイベントをポーリングし、物理デバイス由来なら detected を立てる。
    //    X 接続エラー時も安全側に倒して detected を立てる（監視できない状態で入力を続けない）。
    pub(super) fn start() -> Result<Self> {
        let (conn, screen) = RustConnection::connect(None)?;
        conn.xinput_xi_query_version(2, 0)?.reply()?;
        let devices = conn.xinput_xi_query_device(Device::ALL)?.reply()?;
        let physical = devices
            .infos
            .into_iter()
            .filter(|device| {
                let name = String::from_utf8_lossy(&device.name).to_ascii_lowercase();
                matches!(
                    device.type_,
                    DeviceType::SLAVE_POINTER
                        | DeviceType::SLAVE_KEYBOARD
                        | DeviceType::FLOATING_SLAVE
                ) && !name.contains("xtest")
                    && !name.starts_with("cua-")
                    && !name.starts_with("cua v1.")
                    && !name.starts_with("qwen-cua")
            })
            .map(|device| device.deviceid)
            .collect::<HashSet<_>>();
        conn.xinput_xi_select_events(
            conn.setup().roots[screen].root,
            &[EventMask {
                deviceid: Device::ALL.into(),
                mask: vec![
                    XIEventMask::RAW_KEY_PRESS
                        | XIEventMask::RAW_KEY_RELEASE
                        | XIEventMask::RAW_BUTTON_PRESS
                        | XIEventMask::RAW_BUTTON_RELEASE
                        | XIEventMask::RAW_MOTION,
                ],
            }],
        )?
        .check()?;
        conn.flush()?;
        let state = Arc::new(State::default());
        let worker_state = state.clone();
        let worker = std::thread::Builder::new()
            .name("cua-user-input".into())
            .spawn(move || {
                while !worker_state.stopped.load(Ordering::Acquire) {
                    match conn.poll_for_event() {
                        Ok(Some(event)) => {
                            let source = match event {
                                Event::XinputRawKeyPress(event)
                                | Event::XinputRawKeyRelease(event) => Some(event.sourceid),
                                Event::XinputRawButtonPress(event)
                                | Event::XinputRawButtonRelease(event)
                                | Event::XinputRawMotion(event) => Some(event.sourceid),
                                _ => None,
                            };
                            if source.is_some_and(|source| physical.contains(&source)) {
                                worker_state.detected.store(true, Ordering::Release);
                            }
                        }
                        Ok(None) => std::thread::sleep(Duration::from_millis(1)),
                        Err(_) => {
                            worker_state.detected.store(true, Ordering::Release);
                            break;
                        }
                    }
                }
            })?;
        Ok(Self {
            state,
            worker: Some(worker),
        })
    }
    // 【補足】開始以降に物理入力があったか。Acquire/Release の組で、監視スレッドの書き込みが確実に見える。
    pub(super) fn interrupted(&self) -> bool {
        self.state.detected.load(Ordering::Acquire)
    }
}
// 【補足】Observer が破棄されるとき（スコープ終了時に自動で呼ばれる）監視スレッドを止め、終了を待つ。
impl Drop for Observer {
    fn drop(&mut self) {
        self.state.stopped.store(true, Ordering::Release);
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}
// 【補足】Observer を開始し、スレッドローカルの ACTIVE に登録する RAII ガード。
// 以前の値（previous）を保存しておき、破棄時に戻すので入れ子で使っても壊れない。
pub(super) struct Guard {
    _observer: Observer,
    previous: Option<Arc<State>>,
}
impl Guard {
    pub(super) fn start() -> Result<Self> {
        let observer = Observer::start()?;
        let previous = ACTIVE.with(|active| active.replace(Some(observer.state.clone())));
        Ok(Self {
            _observer: observer,
            previous,
        })
    }
}
impl Drop for Guard {
    fn drop(&mut self) {
        ACTIVE.with(|active| {
            active.replace(self.previous.take());
        });
    }
}
// 【補足】入力送信の直前・直後に呼ぶ検査点。Guard が有効で物理入力が検知済みならエラーを返す。
// エラー文字列の先頭 `user_input_detected:` はエージェント側が原因を判別するための識別子で、
// 「状況を観察し直してから再試行せよ」と伝える。Guard が無いスレッドでは常に Ok。
pub(super) fn checkpoint() -> Result<()> {
    if ACTIVE.with(|active| {
        active
            .borrow()
            .as_ref()
            .is_some_and(|state| state.detected.load(Ordering::Acquire))
    }) {
        bail!("user_input_detected: physical input arrived during foreground delivery; input stopped; observe before retrying");
    }
    Ok(())
}
