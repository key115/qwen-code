//! Z-drop harness + Track A background-input probe.
//!
//! Measures the foreground "flash": when actuating input into a *background*
//! window, does the target window rise above the user's foreground window?
//!
//! The harness mirrors the `flash-repro` methodology referenced in
//! `uia/fg_bypass.rs`: capture the user's foreground window as `baseline`, then
//! poll the z-order at high frequency while an actuation runs on another thread.
//! A "z-drop" is any sample where `target` sits above `baseline` (or `baseline`
//! is no longer the foreground). 0 z-drops == no visible flash.
//!
//! Two actuators are compared against the SAME background target:
//!   - control: SendInput with a brief SetForegroundWindow swap (the existing
//!     flash path in `input/mouse.rs::send_click_synthesized`).
//!   - inject : Track A — pointer/touch injection (InitializeTouchInjection +
//!     InjectTouchInput), which RE showed has no foreground precondition
//!     (NtUserInjectMouseInput gates only on per-process injection-enable, not
//!     GetForegroundWindow — see docs/windows-background-input-re-plan.rs §4.4).
//!
//! Usage (run from an interactive desktop session, with a Chrome/WPF/etc window
//! open in the BACKGROUND and a different window focused in front):
//!   cargo run -p platform-windows --example zdrop_probe -- [mode] [pid]
//!   mode = both (default) | control | inject | list
//!
//! It prints the candidate windows, the baseline + target, a 2s countdown
//! (position your windows), then the z-drop numbers per actuator.
//!
//! WARNING: this performs a real left-click/tap at the target window's center.
//! Pick a target where a center click is harmless, or pass an explicit pid.
//!
//! ウィンドウの重なり順の逆転を検出するハーネスと、Track A のバックグラウンド入力の検証。
//!
//! バックグラウンドウィンドウを操作した瞬間に、対象がユーザーの
//! 前面ウィンドウより上に浮かぶことがあるかを測定する。
//!
//! 同じバックグラウンドウィンドウに対する二つの入力方式を比較する。
//!
//! 候補ウィンドウ、基準ウィンドウと対象ウィンドウ、位置を整えるための
//! 2秒のカウントダウン、各入力方式で前後関係が変わった回数の順に出力する。
//!
//! 注意。このテストは対象ウィンドウの中心で実際に左クリックまたはタップする。
//! 中心をクリックしても影響のないウィンドウを選ぶか、明示的に PID を指定する。

// 【補足】このファイルの役割:
// 背面（バックグラウンド）のウィンドウへ入力を送ったとき、そのウィンドウが一瞬前面に出てしまう
// 「フラッシュ」現象を数値で測る実験用プログラム（parity チェックではなく調査用）。
// 上の英語ドキュメントのうち日本語訳で省かれている部分の要点:
// - 測り方（`uia/fg_bypass.rs` で言及される flash-repro と同じ手法）: 利用者が前面に置いているウィンドウを
//   baseline として記録し、別スレッドで入力を実行している間、重なり順（z-order）を高頻度で調べる。
//   target が baseline より上に来た、または baseline が前面でなくなったサンプルを「z-drop」と数える。0 件ならフラッシュなし。
// - 比較する 2 方式（同じ背面ウィンドウに対して実行）:
//   control: 一瞬 SetForegroundWindow で前面を切り替えてから SendInput でクリックする既存方式
//            （input/mouse.rs の send_click_synthesized と同じ考え方で、フラッシュが起きる）。
//   inject : Track A。タッチ入力の注入（InitializeTouchInjection + InjectTouchInput）。リバースエンジニアリングで、
//            前面ウィンドウを条件にしていない（プロセス単位の注入許可だけを見る）ことが分かっている方式。
// - 使い方: 対話デスクトップで、Chrome などを背面に開き、別のウィンドウを前面にした状態で
//   cargo run -p platform-windows --example zdrop_probe -- [mode] [pid]
//   mode は both（既定）/ control / inject / list。
// 主な関数: run()（全体の流れ）→ run_trial()（監視スレッドと入力の同時実行）→ poll()（重なり順の採取）。
#[cfg(target_os = "windows")]
fn main() {
    probe::run();
}

#[cfg(not(target_os = "windows"))]
fn main() {
    eprintln!("zdrop_probe is Windows-only");
}

#[cfg(target_os = "windows")]
mod probe {
    use std::thread;
    use std::time::{Duration, Instant};

    use windows::Win32::Foundation::{BOOL, HANDLE, HWND, LPARAM, POINT, RECT, TRUE};
    use windows::Win32::UI::HiDpi::{
        SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
    };
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        SendInput, INPUT, INPUT_0, INPUT_MOUSE, MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP,
        MOUSEINPUT,
    };
    use windows::Win32::UI::Input::Pointer::{
        InitializeTouchInjection, InjectTouchInput, POINTER_FLAG_DOWN, POINTER_FLAG_INCONTACT,
        POINTER_FLAG_INRANGE, POINTER_FLAG_UP, POINTER_INFO, POINTER_TOUCH_INFO,
        TOUCH_FEEDBACK_DEFAULT,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GetClassNameW, GetCursorPos, GetForegroundWindow, GetTopWindow, GetWindow,
        GetWindowRect, GetWindowTextW, GetWindowThreadProcessId, IsWindowVisible, SetCursorPos,
        SetForegroundWindow, GW_HWNDNEXT, PT_TOUCH,
    };

    // ---- z-order helpers ----------------------------------------------------
    // ── ウィンドウの重なり順を扱うヘルパー ──

    /// Walk the top-level z-order from the top; return true if `a` is above `b`.
    /// None if either isn't found in the walk.
    ///
    /// トップレベルウィンドウの重なり順を最前面からたどり、
    /// `a` が `b` より上なら真を返す。どちらかが見つからなければ None。
    // 【補足】GetTopWindow で最前面のトップレベルウィンドウを取り、GW_HWNDNEXT で 1 つ下へ順にたどる。
    // 先に見つかった方が上にある。`?` は Err/None なら即座に None を返す早期リターン。
    unsafe fn is_above(a: HWND, b: HWND) -> Option<bool> {
        let mut h = GetTopWindow(None).ok()?;
        loop {
            if h == a {
                return Some(true);
            }
            if h == b {
                return Some(false);
            }
            match GetWindow(h, GW_HWNDNEXT) {
                Ok(n) if !n.0.is_null() => h = n,
                _ => return None,
            }
        }
    }

    // 【補足】poll の集計結果。samples は採取回数、target_above は target が baseline より上だった回数、
    // fg_not_baseline は前面ウィンドウが baseline 以外だった回数。
    struct PollResult {
        samples: u64,
        target_above: u64,
        fg_not_baseline: u64,
    }

    /// Sample the z-order for `dur`, counting flashes of `target` over `baseline`.
    ///
    /// `dur` の間、重なり順を調べ、`target` が `baseline` の上に一時的に出た回数を数える。
    fn poll(baseline: usize, target: usize, dur: Duration) -> PollResult {
        // 【補足】HWND は生ポインターを含み、そのままではスレッド間で受け渡せない（Send を満たさない）ため、
        // 呼び出し側では usize（整数）で渡し、ここで HWND に戻している。約 4 ms 間隔で期限まで採取を続ける。
        let baseline = HWND(baseline as *mut _);
        let target = HWND(target as *mut _);
        let deadline = Instant::now() + dur;
        let mut r = PollResult {
            samples: 0,
            target_above: 0,
            fg_not_baseline: 0,
        };
        while Instant::now() < deadline {
            unsafe {
                r.samples += 1;
                if GetForegroundWindow() != baseline {
                    r.fg_not_baseline += 1;
                }
                if is_above(target, baseline) == Some(true) {
                    r.target_above += 1;
                }
            }
            thread::sleep(Duration::from_millis(4));
        }
        r
    }

    // ---- actuators ----------------------------------------------------------
    // ── 入力を実行する部分 ──

    /// Control: the existing flash path — SetForegroundWindow swap + SendInput.
    ///
    /// 対照群（control）: 既存のフラッシュが起きる方式。SetForegroundWindow で前面を切り替えて SendInput を送る。
    ///
    /// 【補足】手順: 1. 現在の前面ウィンドウとカーソル位置を保存 → 2. target を前面にして 8 ms 待つ
    /// → 3. カーソルを (x, y) へ移して左ボタンの押下・解放を SendInput で送る → 4. 40 ms 後にカーソルと前面を元に戻す。
    /// SendInput は実際のマウス操作と同じ扱いになるため、前面のウィンドウにしか届かない。だから前面切り替えが必要になる。
    fn actuate_sendinput_swap(target: usize, x: i32, y: i32) {
        let target = HWND(target as *mut _);
        unsafe {
            let prev_fg = GetForegroundWindow();
            let mut prev_cursor = POINT::default();
            let _ = GetCursorPos(&mut prev_cursor);
            let _ = SetForegroundWindow(target);
            thread::sleep(Duration::from_millis(8));
            let _ = SetCursorPos(x, y);
            let down = INPUT {
                r#type: INPUT_MOUSE,
                Anonymous: INPUT_0 {
                    mi: MOUSEINPUT {
                        dwFlags: MOUSEEVENTF_LEFTDOWN,
                        ..Default::default()
                    },
                },
            };
            let up = INPUT {
                r#type: INPUT_MOUSE,
                Anonymous: INPUT_0 {
                    mi: MOUSEINPUT {
                        dwFlags: MOUSEEVENTF_LEFTUP,
                        ..Default::default()
                    },
                },
            };
            let events = [down, up];
            SendInput(&events, std::mem::size_of::<INPUT>() as i32);
            thread::sleep(Duration::from_millis(40));
            let _ = SetCursorPos(prev_cursor.x, prev_cursor.y);
            if !prev_fg.0.is_null() && prev_fg != target {
                let _ = SetForegroundWindow(prev_fg);
            }
        }
    }

    /// Track A: coordinate-routed touch injection. No SetForegroundWindow.
    /// `hwndTarget` is left NULL so the system hit-tests by screen coordinate.
    ///
    /// Track A: 座標で宛先が決まるタッチ入力の注入。SetForegroundWindow は使わない。
    /// `hwndTarget` を NULL のままにして、システムに画面座標から宛先ウィンドウを判定（ヒットテスト）させる。
    ///
    /// 【補足】POINTER_TOUCH_INFO を作るクロージャー mk を用意し、「押下（DOWN | INRANGE | INCONTACT）」を注入、
    /// 30 ms 待って「離す（UP）」を注入する。rcContact は指の接触範囲（ここでは 4×4 px）、pressure は押す強さ。
    /// 失敗時は Result の Err にメッセージを入れて返す（Java の例外の代わりに戻り値でエラーを伝える Rust の流儀）。
    fn actuate_touch_inject(x: i32, y: i32) -> Result<(), String> {
        unsafe {
            // Per-process injection enable (idempotent; ignore "already init").
            // プロセス単位でタッチ注入を有効にする（何度呼んでも同じ結果。「初期化済み」エラーは無視する）。
            let _ = InitializeTouchInjection(1, TOUCH_FEEDBACK_DEFAULT);
            let mk = |flags| POINTER_TOUCH_INFO {
                pointerInfo: POINTER_INFO {
                    pointerType: PT_TOUCH,
                    pointerId: 0,
                    pointerFlags: flags,
                    sourceDevice: HANDLE::default(),
                    hwndTarget: HWND::default(),
                    ptPixelLocation: POINT { x, y },
                    ..Default::default()
                },
                touchFlags: 0,
                touchMask: 0,
                rcContact: RECT {
                    left: x - 2,
                    top: y - 2,
                    right: x + 2,
                    bottom: y + 2,
                },
                rcContactRaw: RECT {
                    left: x - 2,
                    top: y - 2,
                    right: x + 2,
                    bottom: y + 2,
                },
                orientation: 0,
                pressure: 512,
            };
            let down = mk(POINTER_FLAG_DOWN | POINTER_FLAG_INRANGE | POINTER_FLAG_INCONTACT);
            InjectTouchInput(&[down]).map_err(|e| format!("InjectTouchInput(down): {e}"))?;
            thread::sleep(Duration::from_millis(30));
            let up = mk(POINTER_FLAG_UP);
            InjectTouchInput(&[up]).map_err(|e| format!("InjectTouchInput(up): {e}"))?;
            Ok(())
        }
    }

    // ---- window discovery ----------------------------------------------------
    // ── ウィンドウの検出 ──

    // 【補足】EnumWindows から 1 ウィンドウごとに呼ばれるコールバック。`extern "system"` は Win32 の呼び出し規約に合わせる指定。
    // lparam には呼び出し側の Vec<HWND> のアドレスが入っているので、ポインターに戻して表示中のウィンドウだけを追加する。
    // TRUE を返すと列挙を続ける。
    unsafe extern "system" fn collect(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let v = &mut *(lparam.0 as *mut Vec<HWND>);
        if IsWindowVisible(hwnd).as_bool() {
            v.push(hwnd);
        }
        TRUE
    }

    // 【補足】クラス名・タイトル・所有プロセス ID・中心座標を取る小さなヘルパー群。Win32 は UTF-16 のバッファーに書き込み、
    // 書いた文字数を返すので、その長さで切り出して String に変換する。
    fn class_of(h: HWND) -> String {
        let mut buf = [0u16; 128];
        let n = unsafe { GetClassNameW(h, &mut buf) };
        String::from_utf16_lossy(&buf[..n.max(0) as usize])
    }
    fn title_of(h: HWND) -> String {
        let mut buf = [0u16; 256];
        let n = unsafe { GetWindowTextW(h, &mut buf) };
        String::from_utf16_lossy(&buf[..n.max(0) as usize])
    }
    fn pid_of(h: HWND) -> u32 {
        let mut pid = 0u32;
        unsafe { GetWindowThreadProcessId(h, Some(&mut pid)) };
        pid
    }

    fn center(h: HWND) -> Option<(i32, i32)> {
        let mut r = RECT::default();
        unsafe { GetWindowRect(h, &mut r).ok()? };
        if r.right <= r.left || r.bottom <= r.top {
            return None;
        }
        Some(((r.left + r.right) / 2, (r.top + r.bottom) / 2))
    }

    // 【補足】1 回の試行。監視（poll）を別スレッドで 1.2 秒走らせ、120 ms 後（監視が「baseline が最前面」を確認できた頃）に
    // actuate（入力処理）を実行して、join で監視スレッドの結果を受け取り割合（%）を表示する。
    // `impl FnOnce()` は「1 回だけ呼べるクロージャー」を受け取る引数（Java の Runnable に近い）。x, y は使われていない。
    fn run_trial(name: &str, baseline: HWND, target: HWND, x: i32, y: i32, actuate: impl FnOnce()) {
        let b = baseline.0 as usize;
        let t = target.0 as usize;
        let poller = thread::spawn(move || poll(b, t, Duration::from_millis(1200)));
        thread::sleep(Duration::from_millis(120)); // let poller establish "baseline on top"
                                                   // 基準ウィンドウが最前面だと監視処理が確認できるよう待つ。
        let _ = (x, y);
        actuate();
        let r = poller.join().unwrap();
        let pct = |n: u64| {
            if r.samples == 0 {
                0.0
            } else {
                100.0 * n as f64 / r.samples as f64
            }
        };
        println!(
            "  [{name:8}] samples={:4}  target_above_baseline={:4} ({:5.1}%)  fg!=baseline={:4} ({:5.1}%)",
            r.samples, r.target_above, pct(r.target_above), r.fg_not_baseline, pct(r.fg_not_baseline)
        );
    }

    // 【補足】全体の流れ:
    // 1. DPI 対応（Per-Monitor V2）にして、座標が実際の画素と一致するようにする。
    // 2. 引数から mode と（任意の）pid を読む。表示中のウィンドウを列挙し、現在の前面を baseline とする。
    // 3. 前面以外・タイトルあり・シェル（デスクトップやタスクバー）以外を候補にする。list モードなら一覧表示で終了。
    // 4. pid 指定があればそのウィンドウ、なければブラウザー等を優先して target を選び、その中心をクリック位置にする。
    // 5. 2 秒待ってから control / inject の試行を行い、結果の読み方を表示する。
    pub fn run() {
        unsafe {
            let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        }
        let args: Vec<String> = std::env::args().skip(1).collect();
        let mode = args.get(0).map(|s| s.as_str()).unwrap_or("both");
        let forced_pid: Option<u32> = args.get(1).and_then(|s| s.parse().ok());

        let mut wins: Vec<HWND> = Vec::new();
        unsafe {
            let _ = EnumWindows(Some(collect), LPARAM(&mut wins as *mut _ as isize));
        }
        let fg = unsafe { GetForegroundWindow() };

        // Candidate = visible, titled, not the current foreground, not shell.
        // 候補は表示中でタイトルがあり、現在の最前面ウィンドウでもシェルでもないもの。
        let preferred = ["chrome", "msedge", "firefox", "notepad", "wpf", "soffice"];
        let candidates: Vec<HWND> = wins
            .iter()
            .copied()
            .filter(|&h| h != fg && !title_of(h).is_empty())
            .filter(|&h| {
                let c = class_of(h).to_lowercase();
                !c.contains("progman") && !c.contains("workerw") && !c.contains("shell_traywnd")
            })
            .collect();

        if mode == "list" || candidates.is_empty() {
            println!(
                "Foreground (baseline): pid={} class={:?} title={:?}",
                pid_of(fg),
                class_of(fg),
                title_of(fg)
            );
            println!("Candidate background windows:");
            for h in &candidates {
                println!(
                    "  pid={:6} class={:24} title={:?}",
                    pid_of(*h),
                    class_of(*h),
                    title_of(*h)
                );
            }
            if candidates.is_empty() {
                eprintln!(
                    "\nNo background candidate windows. Open one and focus a different window."
                );
            }
            if mode == "list" {
                return;
            }
        }

        let target = match forced_pid {
            Some(pid) => candidates.iter().copied().find(|&h| pid_of(h) == pid),
            None => candidates
                .iter()
                .copied()
                .find(|&h| {
                    let t = title_of(h).to_lowercase();
                    let c = class_of(h).to_lowercase();
                    preferred.iter().any(|p| t.contains(p) || c.contains(p))
                })
                .or_else(|| candidates.first().copied()),
        };
        let Some(target) = target else {
            eprintln!("No target window selected.");
            return;
        };

        let Some((x, y)) = center(target) else {
            eprintln!("Target has no usable rect.");
            return;
        };

        println!(
            "baseline (user fg): pid={} title={:?}",
            pid_of(fg),
            title_of(fg)
        );
        println!(
            "target (background): pid={} class={:?} title={:?}  click@({x},{y})",
            pid_of(target),
            class_of(target),
            title_of(target)
        );
        println!(
            "Position your windows now — actuating in 2s. (target should stay BEHIND baseline)"
        );
        thread::sleep(Duration::from_secs(2));

        if mode == "both" || mode == "control" {
            run_trial("control", fg, target, x, y, || {
                actuate_sendinput_swap(target.0 as usize, x, y)
            });
            thread::sleep(Duration::from_millis(400));
        }
        if mode == "both" || mode == "inject" {
            // re-read baseline: control may have left fg elsewhere; refocus check
            // 基準ウィンドウを読み直す。対照用の操作で前面が
            // 変わった可能性があるため、フォーカスを再確認する。
            let base2 = unsafe { GetForegroundWindow() };
            run_trial("inject", base2, target, x, y, || {
                if let Err(e) = actuate_touch_inject(x, y) {
                    eprintln!("  touch-inject error: {e}");
                }
            });
        }
        println!(
            "\nInterpretation: control should show a high target_above%/fg!=baseline% (the flash)."
        );
        println!(
            "Track A (inject) showing ~0% target_above == background input with no visible raise."
        );
    }
}
