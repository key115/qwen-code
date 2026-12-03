package com.alibaba.qwen.code.runtimebroker.schema;

import java.nio.charset.StandardCharsets;

/**
 * Canonical readable references replacing the identity-hash key layer. Each shape encodes the
 * raw identity tuple reversibly through {@link ManagedIdentityRef}; the byte budget is enforced
 * fail-closed at encode time and sized so every index that carries the reference stays within
 * InnoDB's 3072-byte limit. These are coordination keys, not content digests.
 *
 * <p>References are ASCII text. They are stored in {@code VARBINARY} columns (index cost equals
 * the byte budget) and bound/read as UTF-8 identity strings through the repository helpers, so
 * Java callers handle them as {@code String} and compare them with {@code equals}.
 *
 * 日本語
 * 以前の「識別子ハッシュによるキー」層を置き換える、正規形で読める参照文字列。各形式は生の識別子タプルを
 * {@link ManagedIdentityRef} で可逆に符号化する。バイト上限は符号化時に fail-closed（超えたら失敗）で強制され、
 * その参照を含むどのインデックスも InnoDB のインデックス長上限 3072 バイトに収まるよう決めてある。
 * これらは調整（coordination）用のキーであって、内容のダイジェストではない。
 *
 * <p>参照は ASCII テキスト。{@code VARBINARY} 列に保存され（インデックスコストはバイト上限と等しい）、
 * リポジトリのヘルパーを通じて UTF-8 の識別子文字列として読み書きされるので、Java 側では {@code String} として扱い
 * {@code equals} で比較する。
 *
 * 【補足】このファイルの役割: DB のキー列ごとに「どの ID を、どの順で、何バイトまで」まとめるかを定義する。
 * 定数 XXX_REF_BYTES は対応する DB 列のサイズと揃える必要があり、変更時はスキーマ（マイグレーション）も確認すること。
 */
public final class ManagedIdentityRefs {
    /**
     * Scoped resource identity (tenant, Session, resource id); cross-table
     * resource references. Sized to the VARBINARY(1024) reference columns:
     * a 256-character resource id plus the tenant/Session scope percent-encodes
     * past 512 bytes for non-ASCII identities. The budget stays an admission
     * cap — an over-budget tuple is a named 4xx here, never a driver error.
     *
     * 日本語
     * スコープ付きリソース識別子（テナント、Session、リソース ID）。テーブルをまたぐリソース参照に使う。
     * VARBINARY(1024) の参照列に合わせたサイズ。非 ASCII の ID だと、256 文字のリソース ID に
     * テナント/Session のスコープを加えたパーセントエンコード結果が 512 バイトを超えるため 1024 にしている。
     * この上限は受け付け時の制限であり、超過したタプルは DB ドライバーのエラーではなく名前付きの 4xx エラーになる。
     */
    public static final int RESOURCE_REF_BYTES = 1024;
    /** Durable operation identity; cross-table operation references and the operation unique key. （永続的な操作の識別子。テーブル間の操作参照と、操作の一意キーに使う。） */
    public static final int OPERATION_REF_BYTES = 1024;
    /**
     * Polymorphic resource owner identity within a Session scope. Sized to the
     * ma_resource_ref.owner_ref VARBINARY(1024) column so a 256-character
     * record id under a 64-character Session still encodes; see RESOURCE_REF_BYTES.
     *
     * 日本語
     * Session スコープ内の多態的な（種類の異なる）リソース所有者の識別子。ma_resource_ref.owner_ref の
     * VARBINARY(1024) 列に合わせたサイズで、64 文字の Session 配下の 256 文字のレコード ID でも符号化できる。
     * RESOURCE_REF_BYTES も参照。
     */
    public static final int OWNER_REF_BYTES = 1024;
    /** Tool publication scope (tenant, Workspace, Session). （ツール公開のスコープ（テナント、Workspace、Session）。） */
    public static final int PUBLICATION_SCOPE_REF_BYTES = 512;
    /** Request receipt scope (tenant, raw scope id). （リクエスト受領記録のスコープ（テナント、生のスコープ ID）。） */
    public static final int RECEIPT_SCOPE_REF_BYTES = 768;
    /** Private journal command deduplication (operation, command id). （非公開ジャーナルのコマンド重複排除用（操作、コマンド ID）。） */
    public static final int COMMAND_REF_BYTES = 512;
    /** Canonical physical storage identity shared by logical aliases. （複数の論理エイリアスが共有する、正規の物理ストレージ識別子。） */
    public static final int PHYSICAL_REF_BYTES = 512;
    /** Exclusive external Workspace holder (binding, generation, Runtime Session). （外部 Workspace の排他的な保持者（バインディング、世代、Runtime Session）。） */
    public static final int HOLDER_REF_BYTES = 512;
    /** Runtime request slot identity (full provision request tuple). （Runtime 要求スロットの識別子（プロビジョン要求タプル全体）。） */
    public static final int RUNTIME_REQUEST_REF_BYTES = 3000;
    /** Runtime placement scope identity (tenant, Workspace, generation, cwd, capabilities). （Runtime 配置スコープの識別子（テナント、Workspace、世代、cwd、能力）。） */
    public static final int RUNTIME_SCOPE_REF_BYTES = 2048;
    /**
     * Actor-private side query scope (tenant, Session, actor). The actor is
     * bounded to 36 UTF-16 units (at most 18 supplementary code points), which
     * percent-encodes to roughly 253 bytes; 550 covers that plus the scope.
     *
     * 日本語
     * actor 専用のサイドクエリのスコープ（テナント、Session、actor）。actor は UTF-16 で 36 単位
     * （補助文字なら最大 18 コードポイント）に制限され、パーセントエンコードすると約 253 バイトになる。
     * 550 はそれにスコープ分を足しても収まる値。
     */
    public static final int ACTOR_SCOPE_REF_BYTES = 550;

    private ManagedIdentityRefs() {}

    public static String resourceRef(String tenantId, String sessionId, String resourceId) {
        return text(ManagedIdentityRef.encode(RESOURCE_REF_BYTES, tenantId, sessionId, resourceId));
    }

    public static String operationRef(
            String operationKind,
            String tenantId,
            String scopeKind,
            String scopeId,
            String targetId,
            String operationId) {
        return text(ManagedIdentityRef.encode(OPERATION_REF_BYTES,
                "operation", operationKind, tenantId, scopeKind, scopeId, targetId, operationId));
    }

    // 【補足】operationRef は先頭に固定文字列 "operation" を入れた 7 要素、tenantOperationRef は 3 要素なので、
    // 要素数ヘッダーが異なり、両者の参照が同じ文字列になることはない。
    /** Tenant-addressed operations (SSH creation, Workspace operations, uploads) omit the target. （テナント宛ての操作（SSH 作成、Workspace 操作、アップロード）は対象 ID を省く。） */
    public static String tenantOperationRef(String operationKind, String tenantId, String operationId) {
        return text(ManagedIdentityRef.encode(OPERATION_REF_BYTES, operationKind, tenantId, operationId));
    }

    public static String publicationScopeRef(String tenantId, String workspaceId, String sessionId) {
        return text(ManagedIdentityRef.encode(PUBLICATION_SCOPE_REF_BYTES, tenantId, workspaceId, sessionId));
    }

    public static String receiptScopeRef(String tenantId, String scopeId) {
        return text(ManagedIdentityRef.encode(RECEIPT_SCOPE_REF_BYTES, tenantId, scopeId));
    }

    public static String commandRef(String operation, String commandId) {
        return requireRef(COMMAND_REF_BYTES, "journal command reference (operation/commandId)", operation, commandId);
    }

    public static String actorScopeRef(String tenantId, String sessionId, String actorId) {
        return text(ManagedIdentityRef.encode(ACTOR_SCOPE_REF_BYTES, tenantId, sessionId, actorId));
    }

    /** Encodes an arbitrary owner/physical/holder/runtime tuple within a named byte budget. （所有者/物理/保持者/Runtime などの任意のタプルを、指定のバイト上限内で符号化する。） */
    public static String ref(int maximumBytes, String... components) {
        return text(ManagedIdentityRef.encode(maximumBytes, components));
    }

    /**
     * Encodes a tuple at an admission boundary, refusing an over-budget identity
     * with a named error rather than letting the encode throw an unnamed overflow
     * from a repository INSERT or replay path. The components' own validators
     * bound characters, not the percent-encoded reference, so the encoded length
     * must be checked where the identity is admitted.
     *
     * 日本語
     * 受け付け境界でタプルを符号化する。上限を超える識別子は、リポジトリの INSERT や再実行（replay）の途中で
     * 名前のないオーバーフロー例外になるのではなく、名前付きのエラーで拒否する。
     * 各要素の検証は「文字数」を制限するだけでパーセントエンコード後の長さは制限しないので、
     * 符号化後の長さは識別子を受け付ける場所で確認しなければならない。
     * 【補足】例: 文字数制限内の日本語 ID でも、%XX で 1 文字最大 9 バイト（3 バイト × 3）に膨らむため上限を超え得る。
     */
    public static String requireRef(int maximumBytes, String name, String... components) {
        try {
            return ref(maximumBytes, components);
        } catch (IllegalArgumentException overflow) {
            throw new IllegalArgumentException(name + " exceeds its " + maximumBytes
                    + "-byte identity reference budget", overflow);
        }
    }

    private static String text(byte[] encoded) {
        return new String(encoded, StandardCharsets.US_ASCII);
    }
}
