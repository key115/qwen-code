package com.alibaba.qwen.code.runtimebroker;

import java.util.Set;

/**
 * Dispatch classification produced only from a digest and tool name the
 * caller has already verified against the execution receipt and the parsed
 * payload shape; this class is not a self-contained validator.
 *
 * 日本語
 * dispatch（ツール実行の送出）の分類結果。呼び出し側が実行受領情報（receipt）とパース済み
 * ペイロード形状に対して既に検証済みのダイジェストとツール名からだけ作られる。
 * このクラス自身は検証を行わない（単独で完結したバリデーターではない）。
 *
 * 【補足】runtime-broker の service/RuntimeDispatchPayloadAdmission.java で生成される。
 * readOnly はツールが読み取り専用（read_file / glob）かどうか。persistence の
 * JdbcToolExecutionRepository が共有外部スロット（shared external slot）の取得時に参照し、
 * 読み取り専用の実行同士は同じスロットを共有できる（READ 分類）が、書き込み系は排他になる。
 */
public final class VerifiedDispatchPayload {
    private final String digest;
    private final boolean readOnly;

    private VerifiedDispatchPayload(String digest, boolean readOnly) {
        this.digest = digest;
        this.readOnly = readOnly;
    }

    /**
     * Classification from a digest and tool name the caller has already
     * verified against the execution receipt and parsed shape. Avoids a
     * second SHA-256 and JSON parse of the same payload on the dispatch
     * path; the caller owns the verification this factory trusts.
     *
     * 日本語
     * 呼び出し側が receipt とパース済み形状に対して検証済みのダイジェストとツール名から分類を作る。
     * dispatch 経路で同じペイロードの SHA-256 計算と JSON パースを二重に行わないための工夫。
     * このファクトリが信頼する検証の責任は呼び出し側にある。
     */
    public static VerifiedDispatchPayload of(String digest, String toolName) {
        return new VerifiedDispatchPayload(digest,
                Set.of("read_file", "glob").contains(toolName));
    }

    public String digest() {
        return digest;
    }

    public boolean readOnly() {
        return readOnly;
    }
}
