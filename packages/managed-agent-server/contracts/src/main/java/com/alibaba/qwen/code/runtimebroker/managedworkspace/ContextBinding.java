package com.alibaba.qwen.code.runtimebroker.managedworkspace;

import org.apache.commons.codec.digest.DigestUtils;

import java.io.ByteArrayOutputStream;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.HexFormat;
import java.util.Objects;

/**
 * The Workspace context a Session committed: which Workspace generation and
 * storage, which relative directory, which frozen configuration, and at which
 * context revision. The context digest is derived from exactly these fields
 * and matches the TypeScript implementation byte for byte; the shared
 * fixtures in {@code managed-workspace-binding-v1.fixtures.json} pin both.
 *
 * 日本語
 * Session が確定（commit）した Workspace コンテキスト。どの Workspace の世代（generation）と
 * ストレージか、どの相対ディレクトリか、どの凍結済み設定か、どのコンテキスト版数（revision）か、を表す。
 * コンテキストダイジェストはちょうどこれらのフィールドだけから導出され、TypeScript 実装と
 * バイト単位で一致する。共有フィクスチャ {@code managed-workspace-binding-v1.fixtures.json} が
 * 両実装の結果を固定している。
 *
 * 【補足】Java 側（管理サーバー）と TypeScript 側（packages/cli/src/serve/managed-workspace-binding.ts 等の
 * Runtime）が「同じ Session が同じ Workspace 状態に紐付いているか」をダイジェスト比較で確認するための値オブジェクト。
 * どちらか一方だけエンコード方法を変えるとダイジェストが食い違い、Session が別コンテキスト扱いになってしまうため、
 * encode() の形式は互換性上きわめて重要。
 */
public final class ContextBinding {
    // 【補足】ダイジェスト計算の先頭に入れるドメイン分離タグ。他用途のハッシュと衝突しないようにし、
    // 形式を変える際は "-v2" のように版を上げる想定。
    public static final String DOMAIN_TAG = "qwen-managed-context-binding-v1";

    private final String tenantId;
    private final String workspaceId;
    private final long workspaceGeneration;
    private final String storageId;
    private final String cwdRelative;
    private final String contextConfigRef;
    private final long contextRevision;
    private final String contextDigest;

    /**
     * 【補足】コンストラクタで全フィールドを検証し、最後にダイジェストを一度だけ計算して保持する（不変オブジェクト）。
     * 不正な値は IllegalArgumentException になる。
     *
     * @param cwdRelative a directory already in normal form
     *     （正規形になっている相対ディレクトリ。WorkspaceRelativePath.normalize() の結果と一致しないと拒否）
     * @param contextConfigRef the frozen configuration descriptor recorded at
     *     admission; opaque here
     *     （受け付け（admission）時に記録された凍結済み設定の記述子。このクラスでは中身を解釈しない）
     */
    public ContextBinding(String tenantId, String workspaceId,
            long workspaceGeneration, String storageId, String cwdRelative,
            String contextConfigRef, long contextRevision) {
        this.tenantId = WorkspaceValues.requireIdentifier(tenantId,
                "tenantId");
        this.workspaceId = WorkspaceValues.requireIdentifier(workspaceId,
                "workspaceId");
        this.workspaceGeneration = WorkspaceValues.requirePositive(
                workspaceGeneration, "workspaceGeneration");
        this.storageId = WorkspaceValues.requirePrintableAscii(storageId,
                "storageId", WorkspaceRecord.MAXIMUM_STORAGE_ID_LENGTH);
        if (cwdRelative == null || !isNormalized(cwdRelative)) {
            throw new IllegalArgumentException(
                    "cwdRelative must be a normalized relative directory");
        }
        this.cwdRelative = cwdRelative;
        this.contextConfigRef = WorkspaceValues.requirePrintableAscii(
                contextConfigRef, "contextConfigRef",
                WorkspaceRecord.MAXIMUM_REFERENCE_LENGTH);
        this.contextRevision = WorkspaceValues.requirePositive(
                contextRevision, "contextRevision");
        this.contextDigest = "sha256:" + HexFormat.of().formatHex(
                sha256(encode()));
    }

    public String getTenantId() {
        return tenantId;
    }

    public String getWorkspaceId() {
        return workspaceId;
    }

    public long getWorkspaceGeneration() {
        return workspaceGeneration;
    }

    public String getStorageId() {
        return storageId;
    }

    public String getCwdRelative() {
        return cwdRelative;
    }

    public String getContextConfigRef() {
        return contextConfigRef;
    }

    public long getContextRevision() {
        return contextRevision;
    }

    /**
     * {@code sha256:} and the lowercase hex SHA-256 of the domain tag and the
     * seven fields, each as a 4-byte big-endian length and its UTF-8 bytes.
     *
     * 日本語
     * {@code sha256:} の後に、ドメインタグと 7 つのフィールド（それぞれ 4 バイトのビッグエンディアン長＋UTF-8 バイト列）
     * の SHA-256 を小文字 16 進で続けた文字列。
     */
    public String getContextDigest() {
        return contextDigest;
    }

    // Each item is a 4-byte big-endian length and its UTF-8 bytes. Integers
    // are decimal strings, so a JavaScript peer never needs a 64-bit Number.
    //
    // 日本語
    // 各項目は「4 バイトのビッグエンディアン長＋UTF-8 バイト列」。整数は 10 進文字列にするので、
    // JavaScript 側（Number は 2^53 までしか正確に扱えない）が 64 ビット整数を扱う必要がない。
    // 【補足】長さを前置する（length-prefix）ことで、例えば ("ab","c") と ("a","bc") が
    // 同じバイト列にならない（区切りの曖昧さによる衝突を防ぐ）。
    public byte[] encode() {
        ByteArrayOutputStream encoded = new ByteArrayOutputStream();
        for (String item : new String[] {DOMAIN_TAG, tenantId, workspaceId,
                Long.toString(workspaceGeneration), storageId, cwdRelative,
                contextConfigRef, Long.toString(contextRevision)}) {
            byte[] bytes = item.getBytes(StandardCharsets.UTF_8);
            encoded.writeBytes(ByteBuffer.allocate(Integer.BYTES)
                    .putInt(bytes.length).array());
            encoded.writeBytes(bytes);
        }
        return encoded.toByteArray();
    }

    // 【補足】正規化して元と同じなら正規形とみなす。不正パスで投げられる WorkspaceException は false に変換する。
    private static boolean isNormalized(String value) {
        try {
            return WorkspaceRelativePath.normalize(value).equals(value);
        } catch (WorkspaceException exception) {
            return false;
        }
    }

    private static byte[] sha256(byte[] value) {
        return DigestUtils.sha256(value);
    }

    @Override
    public boolean equals(Object candidate) {
        if (this == candidate) {
            return true;
        }
        if (!(candidate instanceof ContextBinding)) {
            return false;
        }
        ContextBinding other = (ContextBinding) candidate;
        return tenantId.equals(other.tenantId)
                && workspaceId.equals(other.workspaceId)
                && workspaceGeneration == other.workspaceGeneration
                && storageId.equals(other.storageId)
                && cwdRelative.equals(other.cwdRelative)
                && contextConfigRef.equals(other.contextConfigRef)
                && contextRevision == other.contextRevision;
    }

    @Override
    public int hashCode() {
        return Objects.hash(tenantId, workspaceId, workspaceGeneration,
                storageId, cwdRelative, contextConfigRef, contextRevision);
    }
}
