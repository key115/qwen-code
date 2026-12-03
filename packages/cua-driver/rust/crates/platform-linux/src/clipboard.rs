use std::{path::Path, sync::Mutex};

use clipboard_rs::{common::RustImage, Clipboard, ClipboardContext, ContentFormat};
use cua_driver_core::clipboard::ClipboardBackend;

// 【補足】このファイルの役割: Linux 用のシステムクリップボード実装（LinuxClipboard）。
// cua-driver-core/src/clipboard.rs が定義する ClipboardBackend トレイト（Java のインターフェースに相当）を
// clipboard_rs クレート経由で実装し、テキスト・画像・ファイル（URL リスト）の読み書きを提供する。
// - platform-linux/src/tools/impl_.rs が register_clipboard_tools() に渡し、
//   clipboard_read / clipboard_write ツールとして AI エージェントから使われる。
// - platform-linux/src/browser_setup_ui.rs も、ブラウザ設定画面の操作中にクリップボードを使う。
// 【補足】Rust の Result<T, E> は「成功値 T か失敗値 E のどちらか」を表す型で、
// Java の例外の代わりに戻り値でエラーを返す。`?` 演算子は「Err なら即 return」する糖衣構文。

// 【補足】context はクリップボード接続の初期化結果をそのまま保持する。
// X11/Wayland のディスプレイが無い環境（CI やヘッドレスサーバー）では初期化に失敗するが、
// new() でパニックさせず Err を保持しておき、実際に使われた時点でエラー文字列を返す設計。
// Mutex で包むのは、ClipboardBackend が Send + Sync（スレッド間共有可能）を要求するため。
pub struct LinuxClipboard {
    context: Result<Mutex<ClipboardContext>, String>,
}

impl LinuxClipboard {
    // 【補足】ClipboardContext::new() の成功値を Mutex で包み、失敗値は String に変換して保持する。
    pub fn new() -> Self {
        Self {
            context: ClipboardContext::new()
                .map(Mutex::new)
                .map_err(|error| error.to_string()),
        }
    }

    // 【補足】ロック済みのクリップボードコンテキストを取り出す共通ヘルパー。
    // 1. 初期化失敗（Err）ならそのエラー文字列を返す
    // 2. Mutex をロックする。他スレッドがロック中にパニックした（poisoned）場合はエラーにする
    // 戻り値の MutexGuard はスコープを抜けると自動でロックを解放する（Java の try-with-resources に近い）。
    fn context(&self) -> Result<std::sync::MutexGuard<'_, ClipboardContext>, String> {
        self.context
            .as_ref()
            .map_err(Clone::clone)?
            .lock()
            .map_err(|_| "clipboard lock was poisoned".to_owned())
    }
}

// 【補足】画像・ファイルをクリップボードに載せる前のパス検証。
// 相対パスは「どのカレントディレクトリ基準か」が曖昧で、意図しないファイルを渡す恐れがあるため拒否する。
// canonicalize() でシンボリックリンクや `..` を解決した実パスにし、通常ファイルであることも確認する。
// こうしてクリップボードアクセス前に弾くことで、存在しないパスを貼り付け先アプリへ渡す事故を防ぐ。
fn absolute_existing_file(path: &str) -> Result<String, String> {
    let path = Path::new(path);
    if !path.is_absolute() {
        return Err("clipboard file paths must be absolute".into());
    }
    let canonical = path.canonicalize().map_err(|error| error.to_string())?;
    if !canonical.is_file() {
        return Err("clipboard path must identify an existing file".into());
    }
    Ok(canonical.to_string_lossy().into_owned())
}

// 【補足】ClipboardBackend トレイトの実装（Java の `implements` に相当）。
// 各メソッドは clipboard_rs のエラー型を String に変換して返すだけの薄いラッパー。
impl ClipboardBackend for LinuxClipboard {
    // 【補足】現在クリップボードに入っているデータ形式（テキスト・画像など）の一覧を返す。
    fn available_formats(&self) -> Result<Vec<String>, String> {
        self.context()?
            .available_formats()
            .map_err(|e| e.to_string())
    }

    // 【補足】テキストが無い場合はエラーではなく Ok(None)（Java の Optional.empty() に相当）を返し、
    // 「クリップボードが空/画像のみ」と「読み取り失敗」を呼び出し側が区別できるようにする。
    fn read_text(&self) -> Result<Option<String>, String> {
        let context = self.context()?;
        if context.has(ContentFormat::Text) {
            context.get_text().map(Some).map_err(|e| e.to_string())
        } else {
            Ok(None)
        }
    }

    fn write_text(&self, text: String) -> Result<(), String> {
        self.context()?.set_text(text).map_err(|e| e.to_string())
    }

    // 【補足】画像ファイルを読み込み、画像データとしてクリップボードに載せる（貼り付けると画像になる）。
    fn write_image(&self, absolute_path: &str) -> Result<(), String> {
        let path = absolute_existing_file(absolute_path)?;
        let image = clipboard_rs::RustImageData::from_path(&path).map_err(|e| e.to_string())?;
        self.context()?.set_image(image).map_err(|e| e.to_string())
    }

    // 【補足】ファイルそのもの（ファイルマネージャーでの「コピー」相当）をクリップボードに載せる。
    // 貼り付け先アプリにはファイル参照（URL リスト）として渡る。
    fn write_file_url(&self, absolute_path: &str) -> Result<(), String> {
        let path = absolute_existing_file(absolute_path)?;
        self.context()?
            .set_files(vec![path])
            .map_err(|e| e.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // 【補足】相対パスは、クリップボード（ディスプレイ）に触る前に拒否されることを検証する。
    // パス検証が先に走るため、ディスプレイの無い環境でもこのテストは常に実行できる。
    #[test]
    fn rejects_relative_local_paths_before_clipboard_access() {
        let backend = LinuxClipboard::new();
        assert!(backend
            .write_file_url("relative.txt")
            .unwrap_err()
            .contains("absolute"));
        assert!(backend
            .write_image("relative.png")
            .unwrap_err()
            .contains("absolute"));
    }

    // 【補足】実際の OS クリップボードにテキストを書いて読み戻せることを検証する統合的なテスト。
    // CI 環境変数が無い（開発者のローカル）場合は、利用者のクリップボードを上書きしないようスキップ。
    // CI でもディスプレイが無くクリップボードが使えなければ（available_formats が Err）スキップする。
    #[test]
    fn native_clipboard_round_trips_text_when_ci_has_a_display() {
        if std::env::var_os("CI").is_none() {
            return;
        }
        let backend = LinuxClipboard::new();
        if backend.available_formats().is_err() {
            return;
        }
        backend
            .write_text("cua-driver clipboard test".into())
            .unwrap();
        assert_eq!(
            backend.read_text().unwrap().as_deref(),
            Some("cua-driver clipboard test")
        );
    }
}
