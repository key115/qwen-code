package com.alibaba.qwen.code.runtimebroker.spi;

import com.alibaba.qwen.code.runtimebroker.JsonCodec;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;

import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.Map;
import java.util.Optional;
import java.util.Set;

/**
 * Read-only view over the durable EXTERNAL storage registrations an operator
 * wrote through {@code /internal/managed-workspaces/v1/storage:register-external}.
 *
 * <p>This is the only trusted source of external storage identity: the provision
 * request and the boot document never carry a provider identity, and the worker
 * compares the boot against its own adapter-written descriptor. An implementation
 * must return only a row bound to the caller's tenant and alias, and must fail
 * closed (a permanent {@code RuntimeBrokerException}) when the durable record is
 * ambiguous or internally inconsistent rather than picking one.
 *
 * 日本語
 * 運用者が {@code /internal/managed-workspaces/v1/storage:register-external} を通じて書き込んだ、
 * 永続的な EXTERNAL ストレージ登録の読み取り専用ビュー。
 *
 * <p>これが外部ストレージ識別情報の唯一の信頼できる情報源である。プロビジョン要求にも boot ドキュメントにも
 * プロバイダーの識別情報は含まれず、Worker は boot の内容を自分のアダプターが書いた記述子と照合する。
 * 実装は呼び出し元のテナントとエイリアスに紐付いた行だけを返さなければならず、永続レコードが曖昧または
 * 内部的に矛盾している場合は、どれか 1 つを選ぶのではなく fail-closed（恒久的な {@code RuntimeBrokerException}）で失敗しなければならない。
 *
 * 【補足】このファイルの役割: external-workspace プロビジョナーが「どの物理ストレージをマウントするか」を
 * 決めるための参照口。実装は persistence モジュールの ExternalStorageRegistrationStore。
 * リクエスト側から渡された値を信用せず、必ず運用者が登録した DB の値だけを使うことで、
 * 他テナントのストレージを指定してマウントするような攻撃を防ぐ。
 */
public interface ExternalStorageRegistry {
    /**
     * Resolves the persisted registration for one tenant-bound alias.
     *
     * 日本語
     * テナントに紐付いた 1 つのエイリアスについて、永続化された登録を解決する。
     *
     * @param tenantId          the tenant the placement request is scoped to （配置要求のスコープとなるテナント）
     * @param tenantWorkspaceId the alias/Workspace id the request selected （要求が選んだエイリアス / Workspace ID）
     * @return the registration, or empty when this tenant registered no such alias （登録内容。このテナントにそのエイリアスが無ければ空）
     */
    public Optional<RegisteredExternalStorage> find(String tenantId, String tenantWorkspaceId);

    /** Decodes the persisted identity/alias document, never provider-supplied evidence. （永続化された identity/alias ドキュメントを復元する。プロバイダーが提示した証拠は決して対象にしない。） */
    // 【補足】DB に保存された JSON 文字列を RegisteredExternalStorage に変換する。形式は 2 種類:
    // 1. ephemeral（一時的な Workspace）: {kind, tenantId, providerId, workspaceId, mountRoot, registrationRevision}
    //    → physicalKey は null、aliasPath と mountRoot は同じ値、ephemeralTenantId にテナント ID を入れる。
    // 2. external（永続的な外部ストレージ）: {identity: {providerId, physicalKey, registrationRevision},
    //    alias: {tenantWorkspaceId, aliasPath, mountRoot}}
    // どちらもキー集合の完全一致と、revision が整数（Long/Integer。小数は不可）であることを確認する。
    // インターフェースの static メソッド（Java 8 以降）なので、実装クラスなしで呼べる。
    static RegisteredExternalStorage decodeRegistration(String encoded) {
        var root = JsonCodec.parseObject(
                encoded.getBytes(StandardCharsets.UTF_8), "External registration");
        if ("ephemeral".equals(root.get("kind"))) {
            if (!root.keySet().equals(Set.of("kind", "tenantId", "providerId", "workspaceId",
                    "mountRoot", "registrationRevision"))
                    || !(root.get("registrationRevision") instanceof Number revision)
                    || !(revision instanceof Long || revision instanceof Integer)) {
                throw new IllegalArgumentException("Invalid ephemeral Workspace registration.");
            }
            return new RegisteredExternalStorage((String) root.get("providerId"), null,
                    revision.longValue(), (String) root.get("workspaceId"), (String) root.get("mountRoot"),
                    (String) root.get("mountRoot"), (String) root.get("tenantId"));
        }
        if (!root.keySet().equals(Set.of("identity", "alias"))
                || !(root.get("identity") instanceof Map<?, ?> identity)
                || !(root.get("alias") instanceof Map<?, ?> alias)
                || !identity.keySet().equals(Set.of("providerId", "physicalKey", "registrationRevision"))
                || !alias.keySet().equals(Set.of("tenantWorkspaceId", "aliasPath", "mountRoot"))
                || !(identity.get("registrationRevision") instanceof Number revision)
                || !(revision instanceof Long || revision instanceof Integer)) {
            throw new IllegalArgumentException("Invalid external storage registration.");
        }
        return new RegisteredExternalStorage((String) identity.get("providerId"),
                (String) identity.get("physicalKey"), revision.longValue(),
                (String) alias.get("tenantWorkspaceId"), (String) alias.get("aliasPath"),
                (String) alias.get("mountRoot"));
    }

    /** One persisted registration, in the shape the boot document needs. （永続化された 1 件の登録。boot ドキュメントが必要とする形にしたもの。） */
    // 【補足】ephemeralTenantId が null なら永続的な EXTERNAL ストレージ、非 null なら一時的な EPHEMERAL Workspace。
    // physicalKey は EXTERNAL のときだけ必須で、EPHEMERAL のときは null でなければならない（コンパクトコンストラクタで検証）。
    public record RegisteredExternalStorage(String providerId, String physicalKey,
            long registrationRevision, String tenantWorkspaceId,
            String aliasPath, String mountRoot, String ephemeralTenantId) {
        /**
         * Largest integer both sides of the wire represent exactly (2^53-1),
         * mirrored from the persisted registration record; the two must agree
         * or a revision could round on one side only.
         *
         * 日本語
         * 通信の両側（Java と JavaScript）が正確に表現できる最大の整数（2^53-1）。永続化された登録レコード側の定義と
         * 同じ値にしてある。両者が一致していないと、版数（revision）が片側でだけ丸められてしまう恐れがある。
         */
        public static final long MAX_REGISTRATION_REVISION = 9_007_199_254_740_991L;

        public RegisteredExternalStorage(String providerId, String physicalKey, long registrationRevision,
                String tenantWorkspaceId, String aliasPath, String mountRoot) {
            this(providerId, physicalKey, registrationRevision, tenantWorkspaceId, aliasPath, mountRoot, null);
        }

        public RegisteredExternalStorage {
            if (providerId == null || !providerId.matches("[A-Za-z0-9._-]{1,128}")
                    || (ephemeralTenantId == null
                            ? physicalKey == null || !physicalKey.matches("[A-Za-z0-9._-]{1,128}")
                            : physicalKey != null || !ephemeralTenantId.matches("[A-Za-z0-9._:-]{1,128}"))
                    || tenantWorkspaceId == null || !tenantWorkspaceId.matches("[A-Za-z0-9._-]{1,128}")
                    || !registeredPath(aliasPath) || !registeredPath(mountRoot) || registrationRevision < 1
                    || registrationRevision > MAX_REGISTRATION_REVISION) {
                throw new IllegalArgumentException(
                        "Invalid external storage registration record.");
            }
        }

        public boolean ephemeral() {
            return ephemeralTenantId != null;
        }

        public String storageKind() {
            return ephemeral() ? "EPHEMERAL" : "EXTERNAL";
        }

        // 【補足】Worker に渡す boot ドキュメント内の storage 部分を組み立てる。EPHEMERAL の場合は
        // 要求 ID と起動回（incarnation）も含め、その Runtime 専用の使い捨て領域であることを Worker 側で確認できるようにする。
        public java.util.Map<String, Object> bootStorage(
                com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed seed) {
            if (ephemeral()) {
                return java.util.Map.of("kind", "ephemeral", "workspaceId", tenantWorkspaceId,
                        "mountRoot", mountRoot, "registrationRevision", registrationRevision,
                        "provisionRequestId", seed.getProvisionRequestId(),
                        "runtimeIncarnation", seed.getGatewayIncarnation());
            }
            return java.util.Map.of("kind", "external", "physicalKey", physicalKey,
                    "aliasPath", aliasPath, "mountRoot", mountRoot,
                    "registrationRevision", registrationRevision);
        }

        // 【補足】物理ストレージの所有者キー（ma_storage_owner 等で排他制御に使う参照文字列）。
        // EXTERNAL はプロバイダー＋物理キー単位なので、別テナントの別エイリアスでも同じ物理ストレージなら同じキーになる。
        // 先頭の "external-storage/1" 等は形式と版を表す固定ラベル。
        public String ownerKey() {
            if (ephemeral()) {
                return ManagedIdentityRefs.ref(
                        ManagedIdentityRefs.PHYSICAL_REF_BYTES,
                        "ephemeral-workspace/1", providerId, ephemeralTenantId, tenantWorkspaceId);
            }
            return ManagedIdentityRefs.ref(
                    ManagedIdentityRefs.PHYSICAL_REF_BYTES,
                    "external-storage/1", providerId, physicalKey);
        }

        // 【補足】登録パスは "/" 以外の絶対パスで、各セグメントが英数字と . _ - のみ、"." と ".." は不可、2048 文字以下。
        private static boolean registeredPath(String value) {
            return value != null && value.length() <= 2048 && value.startsWith("/")
                    && !value.equals("/") && Arrays.stream(value.substring(1).split("/", -1))
                            .allMatch(part -> part.matches("[A-Za-z0-9._-]+")
                                    && !part.equals(".") && !part.equals(".."));
        }

        /** Registration content never belongs in a log line or an error body. （登録内容はログ行やエラー本文に決して含めない。そのため toString() は伏せ字にする。） */
        @Override
        public String toString() {
            return "RegisteredExternalStorage[redacted]";
        }
    }
}
