package com.alibaba.qwen.code.runtimebroker;

import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import org.apache.commons.codec.digest.DigestUtils;

import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.HexFormat;

// 【補足】このファイルの役割: Runtime の払い出し要求やスコープから、DB の一意キーとして使う
// 決定的な（同じ入力なら必ず同じになる）参照文字列を作るユーティリティ。
// 例えば「同じテナント・ワークスペース・作業ディレクトリ・権限での払い出し要求」は同じ requestKey になるため、
// 二重に Runtime を作らず既存のバインディング（RuntimeBindingRecord）を再利用できる。
// キーの実体は schema/ManagedIdentityRefs.requireRef() が作る固定長の参照（長さ上限付き）。
public final class RuntimeRequestKeys {
    private RuntimeRequestKeys() { }

    // 【補足】払い出し要求のキー。スコープ全項目＋隔離キー＋プロビジョナー種別から作る。
    // managed context（コントロールプレーン管理のワークスペース）の場合は先頭に "managed-context/1" を付け、
    // ストレージ ID も含めることで、通常の要求とキー空間が衝突しないようにしている。
    public static String requestKey(RuntimeProvisionRequest request) {
        RuntimeScope scope = request.getScope();
        if (request.isManagedContext()) {
            return ManagedIdentityRefs.requireRef(ManagedIdentityRefs.RUNTIME_REQUEST_REF_BYTES,
                    "Runtime request reference (workspaceId/canonicalCwd/capabilityDigest)",
                    "managed-context/1", scope.getTenantId(),
                    scope.getWorkspaceId(), scope.getWorkspaceGeneration(),
                    scope.getCanonicalCwd(), scope.getCapabilityDigest(),
                    scope.getIsolationClass(), request.getIsolationKey(),
                    request.getProvisionerKind(), request.getStorageId());
        }
        return ManagedIdentityRefs.requireRef(ManagedIdentityRefs.RUNTIME_REQUEST_REF_BYTES,
                "Runtime request reference (workspaceId/canonicalCwd/capabilityDigest)",
                scope.getTenantId(), scope.getWorkspaceId(),
                scope.getWorkspaceGeneration(), scope.getCanonicalCwd(),
                scope.getCapabilityDigest(), scope.getIsolationClass(),
                request.getIsolationKey(), request.getProvisionerKind());
    }

    // 【補足】スコープだけから作るキー（払い出し方式に依らない）。
    public static String scopeKey(RuntimeScope scope) {
        return ManagedIdentityRefs.requireRef(ManagedIdentityRefs.RUNTIME_SCOPE_REF_BYTES,
                "Runtime scope reference (workspaceId/canonicalCwd/capabilityDigest)",
                scope.getTenantId(), scope.getWorkspaceId(),
                scope.getWorkspaceGeneration(), scope.getCanonicalCwd(),
                scope.getCapabilityDigest(), scope.getIsolationClass());
    }

    public static String valueKey(String value) {
        return digest(value);
    }

    // 【補足】複数の文字列を「長さ接頭辞付き」で連結して SHA-256 を取り、16 進文字列で返す。
    // 各値の前に 4 バイトの長さ（null は -1）を入れるのは、("ab","c") と ("a","bc") のように
    // 単純連結すると同じになる入力を区別するため（区切り文字の曖昧さを防ぐ）。
    private static String digest(String... values) {
        MessageDigest digest = DigestUtils.getSha256Digest();
        for (String value : values) {
            if (value == null) {
                digest.update(ByteBuffer.allocate(Integer.BYTES)
                        .putInt(-1).array());
            } else {
                byte[] bytes = value.getBytes(StandardCharsets.UTF_8);
                digest.update(ByteBuffer.allocate(Integer.BYTES)
                        .putInt(bytes.length).array());
                digest.update(bytes);
            }
        }
        return HexFormat.of().formatHex(digest.digest());
    }
}
