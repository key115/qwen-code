package com.alibaba.qwen.code.managedagent.contracts.harness;

import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.JsonNodeFactory;
import com.fasterxml.jackson.databind.node.ObjectNode;

import java.io.IOException;
import java.util.function.Supplier;

/**
 * The one credential a holder request body carries is the Session Store writer token. It is an HMAC of the
 * placement, so the channel removes it before the body is stored and the poll that delivers the item issues it
 * again. Bodies without a Store connection pass through byte for byte.
 *
 * 日本語
 * 所有者への要求本文が持つ認証情報は Session Store の書き手トークンだけである。配置の HMAC なので、
 * チャネルが本文の永続化前に取り除き、項目を配信するポーリング時に再発行する。Store 接続のない本文はバイト単位でそのまま通す。
 */
public final class HolderRequestCredentials {
    private static final ObjectMapper JSON = new ObjectMapper()
            .enable(DeserializationFeature.USE_BIG_DECIMAL_FOR_FLOATS)
            .setNodeFactory(JsonNodeFactory.withExactBigDecimals(true));
    private static final String STORE = "managedSessionStore";
    private static final String TOKEN = "writerToken";

    private HolderRequestCredentials() {
    }

    /** The body without its writer token. （書き手トークンを除いた本文。） */
    public static byte[] strip(byte[] body) {
        ObjectNode root = root(body);
        if (root == null || !(root.get(STORE) instanceof ObjectNode store) || store.remove(TOKEN) == null) {
            return body;
        }
        return write(root);
    }

    /** The body with a writer token issued again for the placement it is delivered under. （配信先の配置に合わせて書き手トークンを再発行した本文。） */
    public static byte[] restore(byte[] body, Supplier<String> token) {
        ObjectNode root = root(body);
        if (root == null || !(root.get(STORE) instanceof ObjectNode store)) {
            return body;
        }
        store.put(TOKEN, token.get());
        return write(root);
    }

    private static ObjectNode root(byte[] body) {
        if (body == null || body.length == 0 || body[0] != '{') {
            return null;
        }
        try {
            return JSON.readTree(body) instanceof ObjectNode root ? root : null;
        } catch (IOException notJson) {
            return null;
        }
    }

    private static byte[] write(ObjectNode root) {
        try {
            return JSON.writeValueAsBytes(root);
        } catch (IOException failure) {
            throw new IllegalStateException("Holder request body is not serializable", failure);
        }
    }
}
