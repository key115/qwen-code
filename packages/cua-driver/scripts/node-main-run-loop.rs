// 【補足】このファイルの役割: 単体のファイルではなく、build-node-runtime.mjs が UBRN の N-API ランタイムの
// lib.rs 末尾に連結してビルドする Rust コード片。JS 側からは `pumpMainRunLoop()` として見え、
// typescript/src/native/node-runtime.ts が 10ms 間隔の setInterval で呼ぶ。
// 目的: macOS では AppKit（GUI フレームワーク）のイベントやコールバックはメインスレッドのランループ
// （Java の Swing でいうイベントディスパッチスレッドのイベントキューに近い）でしか処理されない。
// Node.js のメインスレッドは libuv のイベントループで動いており AppKit のランループを回さないため、
// ネイティブ UI（エージェントカーソルのオーバーレイ等）を表示している間は、ここで少しずつ手動で回す。
//
// Called synchronously by the Node host while native UI or paste cleanup is live.
// ネイティブ UI の表示中やペースト後の後始末の最中に、Node ホストから同期的に呼ばれる。
#[napi]
pub fn pump_main_run_loop() -> napi::Result<()> {
    #[cfg(target_os = "macos")]
    unsafe {
        use std::ffi::c_void;
        #[link(name = "CoreFoundation", kind = "framework")]
        extern "C" {
            static kCFRunLoopDefaultMode: *const c_void;
            fn CFRunLoopRunInMode(
                mode: *const c_void,
                seconds: f64,
                return_after_source: u8,
            ) -> i32;
            fn pthread_main_np() -> i32;
        }
        #[link(name = "AppKit", kind = "framework")]
        extern "C" {
            static NSApp: *mut c_void;
        }
        #[link(name = "objc", kind = "dylib")]
        extern "C" {
            fn objc_getClass(name: *const std::ffi::c_char) -> *mut c_void;
            fn sel_registerName(name: *const std::ffi::c_char) -> *mut c_void;
            fn objc_msgSend();
        }
        // 【補足】上の extern ブロックは、macOS のシステムライブラリ（CoreFoundation, AppKit, Objective-C ランタイム）の
        // C 関数・グローバル変数を直接宣言して使うための FFI（外部関数インターフェース）定義。
        // メインスレッド以外（Node の Worker スレッド）から呼ばれた場合は、AppKit を扱えないのでエラーにする。
        if pthread_main_np() == 0 {
            return Err(napi::Error::from_reason(
                "macOS native UI requires the Node main thread; Worker threads cannot service AppKit callbacks",
            ));
        }
        // 【補足】Objective-C のメソッド呼び出しはすべて objc_msgSend を経由する。引数・戻り値の型ごとに
        // 正しい関数シグネチャへ transmute（型の強制変換）して呼ぶ必要があるため、用途別に 4 種類用意している。
        let send: unsafe extern "C" fn(*mut c_void, *mut c_void) -> *mut c_void =
            std::mem::transmute(objc_msgSend as *const ());
        let send_void: unsafe extern "C" fn(*mut c_void, *mut c_void) =
            std::mem::transmute(objc_msgSend as *const ());
        let send_event: unsafe extern "C" fn(*mut c_void, *mut c_void, *mut c_void) =
            std::mem::transmute(objc_msgSend as *const ());
        let next_event: unsafe extern "C" fn(
            *mut c_void,
            *mut c_void,
            usize,
            *mut c_void,
            *const c_void,
            i8,
        ) -> *mut c_void = std::mem::transmute(objc_msgSend as *const ());
        // 【補足】処理の流れ:
        // 1. NSAutoreleasePool を作る（この間に生成された Objective-C オブジェクトを最後にまとめて解放するため）。
        // 2. CFRunLoopRunInMode(待ち時間 0) で、ランループに溜まっている処理を 1 つだけ実行する。
        // 3. NSApp（アプリケーションオブジェクト）があれば、待たずに取れるイベントを最大 32 個、
        //    かつ 2ms 以内に限って取り出して配送する（Node のイベントループを長く止めないため）。
        // 4. updateWindows でウィンドウ表示を更新し、最後にプールを drain（解放）する。
        let pool = send(
            objc_getClass(c"NSAutoreleasePool".as_ptr()),
            sel_registerName(c"new".as_ptr()),
        );
        CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0.0, 1);
        let app = NSApp;
        if !app.is_null() {
            let deadline = send(
                objc_getClass(c"NSDate".as_ptr()),
                sel_registerName(c"distantPast".as_ptr()),
            );
            let started = std::time::Instant::now();
            for _ in 0..32 {
                let event = next_event(
                    app,
                    sel_registerName(c"nextEventMatchingMask:untilDate:inMode:dequeue:".as_ptr()),
                    usize::MAX,
                    deadline,
                    kCFRunLoopDefaultMode,
                    1,
                );
                if event.is_null() {
                    break;
                }
                send_event(app, sel_registerName(c"sendEvent:".as_ptr()), event);
                if started.elapsed() >= std::time::Duration::from_millis(2) {
                    break;
                }
            }
            send_void(app, sel_registerName(c"updateWindows".as_ptr()));
        }
        send_void(pool, sel_registerName(c"drain".as_ptr()));
    }
    Ok(())
}
