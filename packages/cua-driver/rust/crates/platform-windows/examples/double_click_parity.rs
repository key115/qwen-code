//! Parity check for `double_click` text format + error wording.
//!
//! `double_click` のテキスト形式とエラー文言を参照実装と照合する。

// 【補足】このファイルの役割:
// Windows 版 cua-driver（AI エージェントが PC を操作するためのドライバー）の互換性（parity）チェック。
// 稼働中のデーモンへ名前付きパイプ経由で `double_click` を呼び出し、返ってくる文言や JSON の形が
// 参照実装である macOS 版（Swift 製）と一致するかを assert! で確かめる。
// 実行方法: 先に `qwen-cua-driver serve` でデーモンを起動してから
//   cargo run -p platform-windows --example <このファイル名（拡張子なし）>
// assert! が失敗すると panic してプロセスが異常終了する（JUnit のテスト失敗に相当）。
// cargo test ではビルドされるだけで実行されないため、Windows 実機で人が実行して確認する前提。
// サーバー側: packages/cua-driver/rust/crates/cua-driver/src/serve.rs（パイプの待ち受け）、
// ツール本体: packages/cua-driver/rust/crates/platform-windows/src/tools/impl_.rs。
use std::io::{Read, Write};
use std::time::{Duration, Instant};

#[cfg(target_os = "windows")]
fn main() {
    // 【補足】デーモンが待ち受ける Windows の名前付きパイプ（named pipe）を、通常のファイルとして
    // 読み書き両用で開く。`r"..."` は raw 文字列（バックスラッシュをエスケープしない）。
    // デーモンが起動していなければ open が失敗し、expect により即座に panic する。
    // 1 本の接続で複数の要求を順に送れる（サーバーは改行ごとに 1 要求として読み続ける）。
    let mut pipe = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(r"\\.\pipe\qwen-cua-driver")
        .expect("open pipe");

    // 【補足】req は「JSON を 1 行送り、応答を 1 行受け取る」最小限のクライアント。
    // 1. 要求 JSON の末尾に改行を付けて書き込む（プロトコルは改行区切りの JSON）。
    // 2. 読み取ったバイトを out に追記し、改行が含まれた時点で 1 応答の受信完了とみなす。
    // 3. read が 0 バイト（相手が切断）なら打ち切る。4 秒の期限を過ぎていたら panic で失敗させる。
    // 応答は {"ok":true,"result":...} または {"ok":false,"error":"..."} の形。
    // Rust は関数の中に関数を定義できる（外側の変数は捕捉しない点が Java のラムダと異なる）。
    // 本番用の同期クライアントは crates/cua-driver-core/src/daemon.rs にあり、ここは依存を増やさない簡易版。
    fn req(p: &mut std::fs::File, json: &str) -> String {
        p.write_all(format!("{json}\n").as_bytes()).unwrap();
        p.flush().ok();
        let mut out = Vec::new();
        let mut buf = [0u8; 65536];
        let deadline = Instant::now() + Duration::from_secs(4);
        loop {
            if Instant::now() > deadline {
                panic!("timeout");
            }
            let n = p.read(&mut buf).unwrap_or(0);
            if n == 0 {
                break;
            }
            out.extend_from_slice(&buf[..n]);
            if out.contains(&b'\n') {
                break;
            }
        }
        String::from_utf8_lossy(&out).into_owned()
    }
    // 【補足】応答 JSON から人が読むテキストを取り出すヘルパー。
    // ツールが結果を返した場合（MCP の isError 付きエラーを含む）は /result/content/0/text、
    // デーモン層のエラー（{"ok":false,"error":"..."}）なら /error を使い、どちらもなければ空文字列。
    // `pointer` は JSON Pointer（"/a/0/b" のようなパス）で値を取り出す serde_json のメソッド。
    fn extract_text(v: &serde_json::Value) -> String {
        v.pointer("/result/content/0/text")
            .and_then(|t| t.as_str())
            .or_else(|| v.pointer("/error").and_then(|e| e.as_str()))
            .map(|s| s.to_owned())
            .unwrap_or_default()
    }

    // Find a Chrome window to click on (same approach as click_parity).
    // click_parity と同様に、クリック先となる Chrome のウィンドウを探す。
    // 【補足】操作対象のウィンドウを選ぶ。list_windows で全ウィンドウを取得し、
    // structuredContent.windows 配列から app_name に "chrome" または "notepad" を含む最初の要素を探して、
    // その pid と window_id（Windows のウィンドウハンドル HWND を数値にしたもの）を後続の要求に使う。
    // 該当ウィンドウが無いと expect で panic するので、実行前に対象アプリを開いておく必要がある。
    let lw = req(
        &mut pipe,
        r#"{"method":"call","name":"list_windows","args":{}}"#,
    );
    let lwv: serde_json::Value = serde_json::from_str(lw.trim()).unwrap();
    let wins = lwv
        .pointer("/result/structuredContent/windows")
        .and_then(|w| w.as_array())
        .unwrap();
    let target = wins
        .iter()
        .find(|w| {
            let n = w
                .pointer("/app_name")
                .and_then(|s| s.as_str())
                .unwrap_or("")
                .to_lowercase();
            n.contains("chrome") || n.contains("notepad")
        })
        .expect("no chrome/notepad");
    let pid = target.pointer("/pid").and_then(|n| n.as_u64()).unwrap();
    let wid = target
        .pointer("/window_id")
        .and_then(|n| n.as_u64())
        .unwrap();

    // 【補足】1〜4 は入力検証のエラー文言の確認。クリック先は「element_index（要素番号）」か
    // 「x と y（ウィンドウ内のピクセル座標）」のどちらか一方で指定する決まりで、その違反パターンを順に送る。
    // 【補足】format! の中の `{{` と `}}` は波括弧そのもの、`{pid}` などは変数の埋め込み。
    // `r#"..."#` は raw 文字列で、中の `"` をエスケープせずに JSON を書ける。
    // 1. Missing target with valid pid+window_id.
    // 1. 有効な pid と window_id を渡し、対象を省略する。
    let r1 = req(
        &mut pipe,
        &format!(
            r#"{{"method":"call","name":"double_click","args":{{"pid":{pid},"window_id":{wid}}}}}"#
        ),
    );
    let v1: serde_json::Value = serde_json::from_str(r1.trim()).unwrap();
    let e1 = extract_text(&v1);
    assert!(
        e1.contains("Provide element_index or (x, y) to address the double-click target"),
        "Missing-target wording wrong: {e1:?}"
    );
    println!("Missing-target err OK");

    // 2. Partial xy: x without y.
    // 2. 座標のうち x のみを指定し、y を省く。
    let r2 = req(
        &mut pipe,
        &format!(
            r#"{{"method":"call","name":"double_click","args":{{"pid":{pid},"window_id":{wid},"x":100}}}}"#
        ),
    );
    let v2: serde_json::Value = serde_json::from_str(r2.trim()).unwrap();
    let e2 = extract_text(&v2);
    assert!(
        e2.contains("Provide both x and y together"),
        "Partial-xy wording wrong: {e2:?}"
    );
    println!("Partial-xy err OK");

    // 3. Both element_index AND xy.
    // 3. element_index と xy の両方を指定する。
    let r3 = req(
        &mut pipe,
        &format!(
            r#"{{"method":"call","name":"double_click","args":{{"pid":{pid},"window_id":{wid},"element_index":0,"x":100,"y":100}}}}"#
        ),
    );
    let v3: serde_json::Value = serde_json::from_str(r3.trim()).unwrap();
    let e3 = extract_text(&v3);
    assert!(
        e3.contains("Provide either element_index or (x, y), not both"),
        "Both-modes wording wrong: {e3:?}"
    );
    println!("Both-modes err OK");

    // 4. element_index without window_id.
    // 4. window_id を省き、element_index を指定する。
    let r4 = req(
        &mut pipe,
        &format!(
            r#"{{"method":"call","name":"double_click","args":{{"pid":{pid},"element_index":0}}}}"#
        ),
    );
    let v4: serde_json::Value = serde_json::from_str(r4.trim()).unwrap();
    let e4 = extract_text(&v4);
    assert!(
        e4.contains("window_id is required when element_index is used"),
        "Element-without-window wording wrong: {e4:?}"
    );
    println!("Element-without-window err OK");

    // 【補足】成功時の文言には、ウィンドウ内座標（window-pixel）と、それを画面全体の座標に変換した値
    // （screen-point）の両方が含まれる。DPI スケーリングを考慮した座標変換が行われたかを利用者が確認できる。
    // 5. Real pixel double-click.
    // 5. ピクセル座標で実際にダブルクリックする。
    let dc_req = format!(
        r#"{{"method":"call","name":"double_click","args":{{"pid":{pid},"window_id":{wid},"x":300,"y":300}}}}"#
    );
    let r5 = req(&mut pipe, &dc_req);
    let v5: serde_json::Value = serde_json::from_str(r5.trim()).unwrap();
    let t5 = extract_text(&v5);
    println!("Double-click resp: {t5:?}");
    assert!(
        t5.starts_with("✅ Posted double-click to pid ")
            && t5.contains(" at window-pixel (")
            && t5.contains(" → screen-point ("),
        "Pixel-path text doesn't match Swift format: {t5:?}"
    );

    println!("\n✅ PASS: double_click validation + pixel-path text match Swift");
}

// 【補足】Windows 以外でビルドしたときの空の main。
// examples はワークスペースのビルドで全 OS 向けにコンパイルされるため、名前付きパイプや Win32 API に
// 依存する本体は `#[cfg(target_os = "windows")]`（条件付きコンパイル。Java にはない仕組み）で
// Windows 限定にし、他の OS では何もしない main を用意してビルドエラーを防ぐ。
#[cfg(not(target_os = "windows"))]
fn main() {}
