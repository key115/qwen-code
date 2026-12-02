package com.alibaba.qwen.code.managedagent.security;

import jakarta.servlet.http.HttpServletRequest;
import org.springframework.http.server.PathContainer;
import org.springframework.web.util.ServletRequestPathUtils;

import java.util.regex.Pattern;

/**
 * The surface predicates shared by the filters and the exception handler.
 * Each decides on the path Spring routes with, so a normalized spelling
 * (percent-encoding, path parameters) cannot slip between them.
 *
 * フィルターと例外ハンドラーに共通する経路の判定。いずれも Spring がルーティングに使うパスを
 * 調べ、パーセント符号化やパスパラメーターを正規化したときに判定が食い違うのを防ぐ。
 */
public final class PublicSurface {
    private PublicSurface() {
    }

    public static String pathWithinApplication(HttpServletRequest request) {
        // The router's own parsed path: segments are UTF-8-decoded and
        // matrix-stripped regardless of the request's Content-Type charset,
        // which UrlPathHelper would wrongly honor here. value() is the raw
        // segment; valueToMatch() is what the router matches on.
        // ルーター自身が解析したパスを使う。要求の Content-Type の文字セットにかかわらず、各セグメント
        // は UTF-8 で復号され、マトリックスパラメーターが除かれる。ここで UrlPathHelper を使うとその文字
        // セットに誤って従う。value() は生のセグメント、valueToMatch() はルーターが照合する値である。
        StringBuilder path = new StringBuilder();
        for (PathContainer.Element element : ServletRequestPathUtils
                .parseAndCache(request).pathWithinApplication().elements()) {
            if (element instanceof PathContainer.PathSegment segment) {
                path.append('/').append(segment.valueToMatch());
            }
        }
        return path.toString();
    }

    // The routes the routing filter keeps on the internal listener. The
    // exception handler asks here too, so what it treats as internal is
    // what the router serves as internal.
    // ルーティングフィルターが内部リスナーに限定する経路。例外ハンドラーも同じ判定を使い、ルーターが
    // 内部向けとして提供するものを内部として扱う。
    public static boolean internal(HttpServletRequest request) {
        return pathWithinApplication(request).startsWith("/internal/");
    }

    public static boolean covers(String path) {
        // The bare collection route (POST /v1/agents) has no trailing slash,
        // so the prefix alone would let it skip the public surface.
        // 公開インターフェースの判定には、末尾にスラッシュが付かないコレクション自身の経路 POST
        // /v1/agents も含める。子経路の接頭辞だけではこの経路を対象にできない。
        return path.equals("/v1/agents") || path.startsWith("/v1/agents/")
                || path.equals("/v1/agent-automations")
                || path.startsWith("/v1/agent-automations/")
                || path.equals("/v1/agent-channels")
                || path.startsWith("/v1/agent-channels/")
                || path.startsWith("/api/agent/web-shell/v1/");
    }

    // Compiled once: both header filters call this on every request, and
    // String.matches would recompile the pattern each time.
    // パターンは一度だけコンパイルする。両方のヘッダーフィルターが全要求で呼ぶため、String.matches
    // を使うと毎回コンパイルし直すことになる。
    /** The terminal upgrade route template (Ant {@code *} wildcard), shared
     * by the handler registration, the header-filter exemption regex below,
     * and the handshake interceptor's capture regex, so the three cannot
     *
     * ターミナルのアップグレード経路のテンプレート。Ant の * ワイルドカードを使う。ハンドラー登録、
     * 後続のヘッダーフィルター除外用正規表現、ハンドシェイクインターセプターのキャプチャ用正規表現で
     * 共有し、3つの定義がずれないようにする。
     * drift apart. */
    public static final String TERMINAL_UPGRADE_PATH =
            "/api/agent/web-shell/v1/sessions/*/terminal";

    private static final Pattern TERMINAL_UPGRADE =
            Pattern.compile(TERMINAL_UPGRADE_PATH.replace("*", "[^/]+"));

    /**
     * The terminal WebSocket upgrade authenticates with the single-use ticket
     * carried in the bearer subprotocol, not the tenant/signature headers a
     * browser upgrade cannot set. Only a GET on this exact upgrade path is
     * exempt from the header filters — an upgrade is always a GET, so any
     * other method keeps the authenticated surface. The ticket-minting POST
     * stays on the authenticated surface, and the handshake interceptor still
     * consumes and validates the ticket before the relay opens the worker.
     *
     * ターミナルの WebSocket アップグレードは、ブラウザーが設定できないテナント・署名ヘッダーの
     * 代わりに、bearer サブプロトコルで渡す使い切りチケットで認証する。アップグレードは常に GET
     * なので、ヘッダーフィルターの例外は正確に一致する経路の GET だけとし、他のメソッドには認証を
     * 適用する。チケット発行の POST も認証を必要とし、ハンドシェイクインターセプターがチケットを
     * 検証・消費してから中継がワーカーを開く。
     */
    public static boolean terminalUpgrade(HttpServletRequest request) {
        return "GET".equals(request.getMethod())
                && TERMINAL_UPGRADE.matcher(pathWithinApplication(request)).matches();
    }
}
