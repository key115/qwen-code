use std::{path::Path, sync::Mutex};

use clipboard_rs::common::RustImage;
use cua_driver_core::clipboard::ClipboardBackend;
use objc2::rc::autoreleasepool;
use objc2::runtime::ProtocolObject;
use objc2_app_kit::{NSPasteboard, NSPasteboardTypePNG, NSPasteboardTypeString};
use objc2_foundation::{NSArray, NSData, NSString, NSURL};

// 【補足】このファイルの役割: macOS のクリップボード（NSPasteboard）を読み書きするバックエンド実装。
// cua-driver-core/src/clipboard.rs の `ClipboardBackend` トレイト（Java のインターフェースに相当）を
// macOS 向けに実装し、tools/mod.rs のツール登録処理（`MacosClipboard::new()`）から
// クリップボード読み取り/書き込みツールに渡される。
// AI エージェントが「テキストやファイルをコピーしてアプリに貼り付ける」操作をするための土台。
// AppKit（Objective-C の API）は objc2 クレート経由で呼ぶため、多くの呼び出しが `unsafe` ブロックになる。
// 【補足】`access: Mutex<()>` は守るデータを持たない「ロック専用」のミューテックス。
// 複数のツール呼び出しが並行してクリップボードを触ったとき、clearContents() と書き込みの間に
// 他スレッドが割り込んで内容が混ざるのを防ぐ（Java の `synchronized` ブロック相当）。
pub struct MacosClipboard {
    access: Mutex<()>,
}

impl MacosClipboard {
    pub fn new() -> Self {
        Self {
            access: Mutex::new(()),
        }
    }

    // 【補足】クリップボード操作の共通ラッパー。手順:
    // 1. ロックを取得する（以前に別スレッドが panic して「毒された（poisoned）」場合はエラーにする）。
    // 2. autoreleasepool 内で汎用ペーストボード（pasteboard.rs の general_pasteboard()）を取得する。
    //    autoreleasepool は Objective-C の一時オブジェクトをこのブロックの終わりで解放するための仕組みで、
    //    これがないと長時間動くデーモンでメモリが溜まり続ける。
    // 3. 渡されたクロージャ `operation`（Java のラムダ相当、FnOnce は「1 回だけ呼べる」関数）を実行する。
    // `_access` はスコープを抜けるとき自動でロック解除される（RAII）。
    fn with_board<T>(
        &self,
        operation: impl FnOnce(&NSPasteboard) -> Result<T, String>,
    ) -> Result<T, String> {
        let _access = self
            .access
            .lock()
            .map_err(|_| "clipboard lock was poisoned".to_owned())?;
        autoreleasepool(|_| {
            let board = super::pasteboard::general_pasteboard().map_err(|e| e.to_string())?;
            operation(&board)
        })
    }
}

// 【補足】画像・ファイル URL を書き込む前のパス検証。相対パスはデーモンのカレントディレクトリ次第で
// 別のファイルを指しうるため拒否し、canonicalize()（シンボリックリンク・`..` を解決した実パス化）後に
// 通常ファイルとして存在することを確認する。戻り値は正規化済みの絶対パス文字列。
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

impl ClipboardBackend for MacosClipboard {
    // 【補足】現在クリップボードに入っているデータ形式（UTI 文字列。例: "public.utf8-plain-text",
    // "public.png", "public.file-url"）の一覧を返す。
    fn available_formats(&self) -> Result<Vec<String>, String> {
        self.with_board(|board| unsafe {
            let types = board
                .types()
                .ok_or_else(|| "clipboard format query failed".to_owned())?;
            Ok(types.to_vec().iter().map(|kind| kind.to_string()).collect())
        })
    }

    // 【補足】文字列形式のデータを読む。テキストが無い場合はエラーではなく Ok(None) を返す。
    fn read_text(&self) -> Result<Option<String>, String> {
        self.with_board(|board| unsafe {
            Ok(board
                .stringForType(NSPasteboardTypeString)
                .map(|text| text.to_string()))
        })
    }

    // 【補足】既存内容を消して（clearContents）からテキストを書き込む。macOS では書き込み前に
    // clearContents() で所有権を取らないと書き込みが失敗する。成功時 true が返るので
    // then_some(()) で Option に変換し、false ならエラー文字列にしている。
    fn write_text(&self, text: String) -> Result<(), String> {
        self.with_board(|board| unsafe {
            board.clearContents();
            board
                .setString_forType(&NSString::from_str(&text), NSPasteboardTypeString)
                .then_some(())
                .ok_or_else(|| "clipboard text write failed".into())
        })
    }

    // 【補足】画像ファイルを読み込み PNG に変換してからクリップボードへ置く。
    // 元が JPEG 等でも PNG 形式に統一することで、貼り付け先アプリが確実に扱えるようにしている。
    // 重いファイル読み込み・変換はロック取得（with_board）の外で先に済ませている点に注意。
    fn write_image(&self, absolute_path: &str) -> Result<(), String> {
        let path = absolute_existing_file(absolute_path)?;
        let image = clipboard_rs::RustImageData::from_path(&path).map_err(|e| e.to_string())?;
        let png = image.to_png().map_err(|e| e.to_string())?;
        self.with_board(|board| unsafe {
            board.clearContents();
            board
                .setData_forType(
                    Some(&NSData::with_bytes(png.get_bytes())),
                    NSPasteboardTypePNG,
                )
                .then_some(())
                .ok_or_else(|| "clipboard image write failed".into())
        })
    }

    // 【補足】ファイルそのもの（Finder でファイルをコピーしたのと同じ状態）をファイル URL として置く。
    // 貼り付け先（Finder やメール添付など）ではファイルのコピー・添付として扱われる。
    fn write_file_url(&self, absolute_path: &str) -> Result<(), String> {
        let path = absolute_existing_file(absolute_path)?;
        self.with_board(|board| unsafe {
            let url = NSURL::fileURLWithPath(&NSString::from_str(&path));
            board.clearContents();
            board
                .writeObjects(&NSArray::from_vec(vec![ProtocolObject::from_retained(url)]))
                .then_some(())
                .ok_or_else(|| "clipboard file URL write failed".into())
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // 【補足】相対パスがクリップボードに触れる前（absolute_existing_file の段階）で拒否されることを検証する。
    // 実際のクリップボードを変更しないので、ローカル実行でも安全に走るテスト。
    #[test]
    fn rejects_relative_local_paths_before_clipboard_access() {
        let backend = MacosClipboard::new();
        assert!(backend
            .write_file_url("relative.txt")
            .unwrap_err()
            .contains("absolute"));
        assert!(backend
            .write_image("relative.png")
            .unwrap_err()
            .contains("absolute"));
    }

    // 【補足】本物の macOS クリップボードに テキスト → PNG 画像 → ファイル URL の順で書き込み、
    // 読み戻し/形式一覧で反映を確認する往復テスト。開発者のクリップボードを書き換えてしまうため、
    // 環境変数 CI が設定されているとき（CI 上）だけ実行し、それ以外は即 return する。
    // 形式名は macOS のバージョンで "public.png" / "public.tiff" 等揺れるため、緩い条件で判定している。
    // 最後に元のテキストを書き戻し、一時 PNG を削除して後片付けする。
    #[test]
    fn native_clipboard_round_trips_text_png_and_file_url_in_ci() {
        if std::env::var_os("CI").is_none() {
            return;
        }
        let backend = MacosClipboard::new();
        let original_text = backend.read_text().ok().flatten();
        backend
            .write_text("qwen-cua-driver clipboard test".into())
            .unwrap();
        assert_eq!(
            backend.read_text().unwrap().as_deref(),
            Some("qwen-cua-driver clipboard test")
        );

        let png =
            std::env::temp_dir().join(format!("cua-driver-clipboard-{}.png", std::process::id()));
        image::RgbaImage::from_pixel(1, 1, image::Rgba([1, 2, 3, 255]))
            .save(&png)
            .unwrap();
        backend.write_image(png.to_str().unwrap()).unwrap();
        let image_types = backend.available_formats().unwrap();
        assert!(image_types.iter().any(|kind| {
            matches!(kind.as_str(), "public.png" | "public.tiff")
                || kind.to_ascii_lowercase().contains("image")
        }));

        backend.write_file_url(png.to_str().unwrap()).unwrap();
        let file_types = backend.available_formats().unwrap();
        assert!(file_types.iter().any(|kind| {
            kind == "public.file-url"
                || kind.to_ascii_lowercase().contains("file")
                || kind.to_ascii_lowercase().contains("uri")
        }));
        if let Some(text) = original_text {
            backend.write_text(text).unwrap();
        }
        let _ = std::fs::remove_file(png);
    }
}
