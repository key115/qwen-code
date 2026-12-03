//! Click the "Domains" hyperlink in Chrome via the daemon pipe.
//!
//! デーモンのパイプを経由し、Chrome の「Domains」ハイパーリンクをクリックする。

// 【補足】このファイルの役割:
// Windows 版 cua-driver（AI エージェントが PC を操作するためのドライバー）の手動デバッグ用スクラッチ（parity チェックではない）。
// 稼働中のデーモンへ名前付きパイプ経由で get_window_state と click を呼び、Chrome の「Domains」リンクを
// 要素番号（element_index）指定でクリックする。assert! はなく、候補と結果を表示するだけ。
// 実行方法: 先に `qwen-cua-driver serve` でデーモンを起動してから
//   cargo run -p platform-windows --example click_domains [検索語]
// サーバー側: packages/cua-driver/rust/crates/cua-driver/src/serve.rs、
// ツール本体: packages/cua-driver/rust/crates/platform-windows/src/tools/impl_.rs。
use std::io::{Read, Write};
use std::time::{Duration, Instant};

#[cfg(target_os = "windows")]
fn main() {
    // 【補足】開発者の手元で調べた Chrome の pid とウィンドウ番号（HWND）をそのまま書いている。
    // 他の環境で使うときは list_windows の結果を見て書き換える必要がある。`62156u64` は u64 型のリテラル。
    let chrome_pid = 62156u64;
    let chrome_wid = 4464038u64;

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
    // 3. read が 0 バイト（相手が切断）なら打ち切る。8 秒の期限を過ぎたら panic せず、それまでに読めた分で打ち切る。
    // 応答は {"ok":true,"result":...} または {"ok":false,"error":"..."} の形。
    // Rust は関数の中に関数を定義できる（外側の変数は捕捉しない点が Java のラムダと異なる）。
    // 本番用の同期クライアントは crates/cua-driver-core/src/daemon.rs にあり、ここは依存を増やさない簡易版。
    fn req(p: &mut std::fs::File, json: &str) -> String {
        p.write_all(format!("{json}\n").as_bytes()).unwrap();
        p.flush().ok();
        let mut out = Vec::new();
        let mut buf = [0u8; 65536];
        let deadline = Instant::now() + Duration::from_secs(8);
        loop {
            if Instant::now() > deadline {
                break;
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

    // Enable cursor.
    // カーソルを有効にする。
    req(
        &mut pipe,
        r#"{"method":"call","name":"set_agent_cursor_enabled","args":{"enabled":true}}"#,
    );

    // Get window state with "Domains" query filter.
    // 「Domains」を検索条件としてウィンドウの状態を取得する。
    // 【補足】get_window_state はウィンドウの UI オートメーション（UIA）ツリーを走査し、各要素に [N] の番号を振って返す。
    // この番号（element_index）はデーモン側にキャッシュされ、後続の click で要素を指定するときに使う。
    // query を渡すと名前に一致する要素に絞り込んだツリーが返る。
    let state_req = format!(
        r#"{{"method":"call","name":"get_window_state","args":{{"pid":{},"window_id":{},"query":"Domains"}}}}"#,
        chrome_pid, chrome_wid
    );
    let state_resp = req(&mut pipe, &state_req);
    // Find the Domains element index in the tree text.  Tree format:
    //   "- [N] Hyperlink \"Domains\" ..."
    // Find any clickable element whose name contains "Domains" — search the
    // \"Domains\" or "Domain" name.
    // ツリーのテキストから Domains 要素のインデックスを調べる。
    // 「- [N] Hyperlink \"Domains\" ...」形式のツリーで、名前に「Domains」を
    // 含むクリック可能な要素を探す。「Domains」または「Domain」という名前を検索する。
    // 【補足】手順:
    // 1. コマンドライン第 1 引数を検索語にする（省略時は "Domains"）。
    // 2. 応答は JSON 文字列のまま扱うため、ツリー内の改行は 2 文字の `\n` になっている。split("\\n") でそれを行に分ける。
    // 3. 検索語を含み "- [" を持つ行から、角括弧内の数字を element_index として取り出す。
    // filter_map は「変換に失敗した要素は捨てる」map で、`?` は None なら即座に None を返す早期リターン。
    let query = std::env::args()
        .nth(1)
        .unwrap_or_else(|| "Domains".to_owned());
    let needle = format!("\"{}\"", query);
    let candidates: Vec<(u64, String)> = state_resp
        .split("\\n")
        .filter(|l| l.contains(&needle) && l.contains("- ["))
        .filter_map(|l| {
            let after_bracket = l.split("- [").nth(1)?;
            let n_str = after_bracket.split(']').next()?;
            let idx: u64 = n_str.parse().ok()?;
            Some((idx, l.to_owned()))
        })
        .collect();
    // 【補足】候補がなければ原因調査のためにツリーの先頭 2000 文字を標準エラーに出して終了コード 1 で終わる。
    if candidates.is_empty() {
        eprintln!("No clickable element matching {needle}.");
        eprintln!("Tree dump (first 2000 chars):");
        eprintln!(
            "{}",
            &state_resp
                .replace("\\n", "\n")
                .chars()
                .take(2000)
                .collect::<String>()
        );
        std::process::exit(1);
    }
    for (i, (idx, line)) in candidates.iter().enumerate() {
        println!("  candidate #{i}: [{idx}] {}", line.trim());
    }
    let (idx, _) = candidates[0];
    println!("Using element_index={idx}");

    // 【補足】最初の候補の要素番号で click を呼ぶ。座標ではなく要素を指定するので、
    // UIA の Invoke（ボタン押下に相当する操作）として実行される。
    let click_req = format!(
        r#"{{"method":"call","name":"click","args":{{"pid":{},"window_id":{},"element_index":{}}}}}"#,
        chrome_pid, chrome_wid, idx
    );
    let click_resp = req(&mut pipe, &click_req);
    println!("Click resp: {}", click_resp.trim());
}

// 【補足】Windows 以外でビルドしたときの空の main。
// examples はワークスペースのビルドで全 OS 向けにコンパイルされるため、名前付きパイプや Win32 API に
// 依存する本体は `#[cfg(target_os = "windows")]`（条件付きコンパイル。Java にはない仕組み）で
// Windows 限定にし、他の OS では何もしない main を用意してビルドエラーを防ぐ。
#[cfg(not(target_os = "windows"))]
fn main() {}
