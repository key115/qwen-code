use std::{path::Path, sync::Mutex};

use clipboard_rs::{common::RustImage, Clipboard, ClipboardContext, ContentFormat};
use cua_driver_core::clipboard::ClipboardBackend;

// 【補足】このファイルの役割: Windows のクリップボードを読み書きするバックエンド。
// cua-driver-core の ClipboardBackend トレイト（Java のインターフェースに相当）を、
// clipboard_rs クレートを使って Windows 向けに実装する。
// tools/impl_.rs のツール登録処理で `Arc::new(WindowsClipboard::new())` として生成され、
// クリップボード系ツール（テキスト・画像・ファイルのコピー/貼り付け）から呼ばれる。
// 画像やファイルを置く操作では、相対パスや存在しないパスを受け付けない
// （エージェントが意図しないファイルをクリップボードに載せないため）。

// 【補足】context は「初期化に成功したクリップボード（Mutex で排他）」か「失敗理由の文字列」の
// どちらかを持つ。Result をフィールドに保存しておくことで、new() 自体は失敗せず、
// 実際に使う時点で初期化エラーを返せる（Java なら例外を遅延して投げるイメージ）。
// Mutex は複数スレッドから同時にクリップボードを操作させないためのロック。
pub struct WindowsClipboard {
    context: Result<Mutex<ClipboardContext>, String>,
}

impl WindowsClipboard {
    pub fn new() -> Self {
        Self {
            context: ClipboardContext::new()
                .map(Mutex::new)
                .map_err(|error| error.to_string()),
        }
    }

    // 【補足】初期化エラーがあればそれを返し、なければロックを取得して返す。
    // 戻り値の MutexGuard はスコープを抜けると自動でロックを解放する（try-with-resources に近い）。
    // "poisoned" は、ロック保持中に別スレッドが panic した状態を指す。
    fn context(&self) -> Result<std::sync::MutexGuard<'_, ClipboardContext>, String> {
        self.context
            .as_ref()
            .map_err(Clone::clone)?
            .lock()
            .map_err(|_| "clipboard lock was poisoned".to_owned())
    }
}

// 【補足】クリップボードに載せるファイルパスを検証する。
// 1. 絶対パスでなければ拒否（カレントディレクトリ次第で別ファイルを指す事故を防ぐ）
// 2. canonicalize でシンボリックリンク等を解決した正規パスにする（存在しなければここでエラー）
// 3. ディレクトリなどではなく通常ファイルであることを確認
// 正規化後のパス文字列を返す。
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

impl ClipboardBackend for WindowsClipboard {
    fn available_formats(&self) -> Result<Vec<String>, String> {
        self.context()?
            .available_formats()
            .map_err(|e| e.to_string())
    }

    // 【補足】クリップボードにテキスト形式がなければ Ok(None)（エラーではなく「空」扱い）。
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

    fn write_image(&self, absolute_path: &str) -> Result<(), String> {
        let path = absolute_existing_file(absolute_path)?;
        let image = clipboard_rs::RustImageData::from_path(&path).map_err(|e| e.to_string())?;
        self.context()?.set_image(image).map_err(|e| e.to_string())
    }

    // 【補足】エクスプローラーで「ファイルをコピー」した状態と同じく、ファイル一覧形式で載せる。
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

    // 【補足】相対パスは、クリップボードに触れる前の検証段階で拒否されることを確認する。
    // 実際のクリップボードを書き換えないので、どの環境でも安全に実行できる。
    #[test]
    fn rejects_relative_local_paths_before_clipboard_access() {
        let backend = WindowsClipboard::new();
        assert!(backend
            .write_file_url("relative.txt")
            .unwrap_err()
            .contains("absolute"));
        assert!(backend
            .write_image("relative.png")
            .unwrap_err()
            .contains("absolute"));
    }

    // 【補足】実際の Windows クリップボードにテキストを書いて読み戻せるかを確認する。
    // 開発者のクリップボードを上書きしないよう、環境変数 CI がある場合だけ実行する。
    #[test]
    fn native_clipboard_round_trips_text_in_ci() {
        if std::env::var_os("CI").is_none() {
            return;
        }
        let backend = WindowsClipboard::new();
        backend
            .write_text("cua-driver clipboard test".into())
            .unwrap();
        assert_eq!(
            backend.read_text().unwrap().as_deref(),
            Some("cua-driver clipboard test")
        );
    }
}
