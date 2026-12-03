package com.alibaba.qwen.code.runtimebroker;

import java.util.Map;

// 【補足】このファイルの役割: ツール出力の「公開（publication）」許可を Runtime に渡すための値。
// publication とは、Runtime 上で実行中のツール（Shell など）の出力を、コントロールプレーン経由で
// クライアントへ逐次配信する仕組み。token はその配信チャネルに書き込むための認可トークン、
// serviceBaseUrl は書き込み先サービスの URL、binding は対象の実行・セッションを特定する情報。
// RuntimePublicationVerifier.verify() の戻り値として生成される。

/**
 * The original publication authorization passed only to its selected Runtime.
 *
 * <p>{@code expiresAt} is the grant's own absolute millisecond horizon. A
 * worker that keeps its own capture store needs it to bound a channel, since
 * it never sees the control-plane grant; an installed-grant worker ignores it
 * and renews through the control plane as before. Zero means unspecified.
 *
 * 日本語
 * 元の publication 認可情報。選ばれた Runtime にだけ渡される。
 *
 * <p>{@code expiresAt} は、この grant 自身の有効期限（ミリ秒単位の絶対時刻）。
 * 独自のキャプチャストアを持つワーカーは、コントロールプレーン側の grant を見ることがないため、
 * チャネルの寿命を区切るのにこの値が必要になる。grant がインストール済みの（installed-grant）ワーカーは
 * この値を無視し、従来どおりコントロールプレーン経由で更新（renew）する。0 は「未指定」を意味する。
 */
public record RuntimePublicationGrant(String publicationId, String token,
        String serviceBaseUrl, Map<String, Object> binding, long expiresAt) {
    // 【補足】expiresAt を持たない旧来の呼び出し用の補助コンストラクタ。expiresAt=0（未指定）で生成する。
    public RuntimePublicationGrant(String publicationId, String token,
            String serviceBaseUrl, Map<String, Object> binding) {
        this(publicationId, token, serviceBaseUrl, binding, 0L);
    }
}
