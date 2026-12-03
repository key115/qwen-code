package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.ApiModels.InputBlock;

import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.Base64;
import java.util.Locale;
import java.util.Map;
import java.util.Set;

// 【補足】このファイルの役割: 利用者がメッセージに添付したファイル/画像（API の InputBlock）を検証し、
// Harness へ渡すプロンプト部品の Map（【推測】ACP: Agent Client Protocol の ContentBlock 形式）に正規化するユーティリティ。
// - 呼び出し元: ManagedUserMessagePolicy（入力ブロックごとに normalize()、サイズ上限に MAX_INPUT_BYTES を使用）。
// - 受け付けるのは「UTF-8 テキストファイル」と「本物の PNG/JPEG/GIF/WebP 画像」だけ。URL やホストのパス参照は不可。
//   不正な入力はすべて HTTP 400 unsupported_input で拒否する（どの条件で落ちたかはあえて区別しない）。
// - インスタンス化しない static ユーティリティ（private コンストラクタ）。パッケージプライベート。
final class ManagedInputAttachments {
    static final int MAX_INPUT_BYTES = ManagedSessionStoreModels.MAX_ATTACHMENT_INPUT_BYTES;
    // 【補足】MIME 型が application/octet-stream（種類不明）で送られてきた場合でも、拡張子がこの一覧にあれば
    // テキストファイルとして受け付ける。TEXT_MIMES は text/* 以外でテキストとして扱う MIME 型。
    private static final Set<String> TEXT_EXTENSIONS = Set.of("txt", "md", "markdown", "csv", "log",
            "json", "jsonl", "yaml", "yml", "xml", "html", "htm", "css", "scss", "js", "jsx",
            "ts", "tsx", "py", "java", "sql", "sh", "bash", "rs", "go", "c", "h", "cpp",
            "toml", "ini", "properties", "svg");
    private static final Set<String> TEXT_MIMES = Set.of("application/json", "application/xml",
            "application/javascript", "application/x-yaml", "application/yaml", "image/svg+xml");

    private ManagedInputAttachments() {}

    // 【補足】入力ブロック 1 件を正規化する。
    // (A) input_file（テキスト添付）: 次をすべて満たす必要がある
    //   - ファイル名: 空でない・255 文字以内・"." / ".." でない・"/" "\" 制御文字を含まない（パス走査の防止）
    //   - MIME 型: "type/subtype" 形式で、text/*、TEXT_MIMES、または octet-stream＋既知の拡張子
    //   - 本文 text: 空でない・上限以内・NUL 文字なし。バイナリ用の data が同時に指定されていない
    //   → 埋め込みリソース {type:"resource", resource:{uri, mimeType, text}} に変換する。
    // (B) input_image（画像添付）: Base64 文字列 data が正規の Base64 で、先頭バイト（マジックナンバー）が
    //   宣言された MIME 型と一致すること → {type:"image", data, mimeType} に変換する。
    // (C) それ以外の種類はすべて拒否。
    static Map<String, Object> normalize(InputBlock block) {
        if ("input_file".equals(block.type())) {
            String name = block.name();
            String mime = block.mimeType();
            String text = block.text();
            if (name == null || name.isBlank() || name.length() > 255
                    || name.equals(".") || name.equals("..") || name.matches("(?s).*[/\\\\\\p{Cc}].*")
                    || mime == null || !mime.matches("[a-z0-9.+-]+/[a-z0-9.+-]+")
                    || !(mime.startsWith("text/") || TEXT_MIMES.contains(mime)
                    || (mime.equals("application/octet-stream") && TEXT_EXTENSIONS.contains(
                            name.substring(name.lastIndexOf('.') + 1).toLowerCase(Locale.ROOT))))
                    || text == null || text.isEmpty() || text.length() > MAX_INPUT_BYTES
                    || text.indexOf('\0') >= 0 || block.data() != null) {
                throw invalid();
            }
            String uri = "managed-input:///" + URLEncoder.encode(name, StandardCharsets.UTF_8).replace("+", "%20"); // 【補足】例: "my notes.md" → managed-input:///my%20notes.md（URLEncoder は空白を + にするので %20 に直す）
            return Map.of("type", "resource", "resource", Map.of("uri", uri, "mimeType", mime, "text", text));
        }
        if ("input_image".equals(block.type()) && block.text() == null && block.name() == null) {
            String data = block.data();
            String mime = "image/jpg".equals(block.mimeType()) ? "image/jpeg" : block.mimeType();
            if (data == null || data.isEmpty() || data.length() > MAX_INPUT_BYTES || mime == null) {
                throw invalid();
            }
            // 【補足】デコード後に再エンコードして元の文字列と一致するか確かめることで、余分な空白や
            // 非正規なパディングを含む Base64 も拒否する（保存・転送される値を一意に保つため）。
            byte[] bytes;
            try {
                bytes = Base64.getDecoder().decode(data);
            } catch (IllegalArgumentException error) {
                throw invalid();
            }
            if (!Base64.getEncoder().encodeToString(bytes).equals(data) || !imageSignature(mime, bytes)) {
                throw invalid();
            }
            return Map.of("type", "image", "data", data, "mimeType", mime);
        }
        throw invalid();
    }

    // 【補足】ファイル先頭のマジックナンバー（シグネチャ）で、中身が本当にその画像形式かを確認する。
    // PNG: 89 50 4E 47 0D 0A 1A 0A / JPEG: FF D8 FF / GIF: "GIF87a" or "GIF89a" / WebP: "RIFF"....+"WEBP"
    // 拡張子や MIME の宣言だけを信用すると、画像を装った任意データをモデルへ渡せてしまうため。
    private static boolean imageSignature(String mime, byte[] bytes) {
        return switch (mime) {
            case "image/png" -> bytes.length >= 8 && Arrays.equals(Arrays.copyOf(bytes, 8),
                    new byte[] {(byte) 137, 80, 78, 71, 13, 10, 26, 10});
            case "image/jpeg" -> bytes.length >= 3 && bytes[0] == (byte) 255
                    && bytes[1] == (byte) 216 && bytes[2] == (byte) 255;
            case "image/gif" -> bytes.length >= 6
                    && (new String(bytes, 0, 6, StandardCharsets.US_ASCII).equals("GIF87a")
                    || new String(bytes, 0, 6, StandardCharsets.US_ASCII).equals("GIF89a"));
            case "image/webp" -> bytes.length >= 12 && new String(bytes, 0, 4, StandardCharsets.US_ASCII).equals("RIFF")
                    && new String(bytes, 8, 4, StandardCharsets.US_ASCII).equals("WEBP");
            default -> false;
        };
    }

    private static ManagedAgentException invalid() {
        return new ManagedAgentException(400, "unsupported_input",
                "Attachments require a UTF-8 text file or a valid PNG, JPEG, GIF or WebP image; URLs and host paths are unsupported.");
    }
}
