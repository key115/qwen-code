package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ExternalStorageRegistration;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalStorageRegistry;

// 【補足】このファイルの役割: 一時（ephemeral）ワークスペースの登録情報を表す record（Java 16+ の不変データクラス）。
// ExternalWorkspaceRegistrationService.ensureEphemeralRegistered() で登録時に渡され、
// ExternalStorageRegistrationStore に保存される。外部ストレージ登録と違い、物理ボリュームの識別子は持たない。
/** 临时目录只属于一次 Sandbox 生命周期，不声明可重新挂载的物理卷。 （一時ディレクトリは 1 回の Sandbox ライフサイクルにのみ属し、再マウント可能な物理ボリュームとしては宣言しない。） */
public record EphemeralWorkspaceRegistration(String providerId, String workspaceId,
        String mountRoot, long registrationRevision) {
    // 【補足】コンパクトコンストラクタ（record の引数検証用構文）。StorageAlias を生成するのは
    // workspaceId / mountRoot の形式検証を流用するためで、生成したオブジェクト自体は捨てている。
    // providerId は英数字と . _ - の 1〜128 文字、registrationRevision は 1 以上・上限以下でなければ例外。
    public EphemeralWorkspaceRegistration {
        new ExternalStorageRegistration.StorageAlias(workspaceId, mountRoot, mountRoot);
        if (providerId == null || !providerId.matches("[A-Za-z0-9._-]{1,128}")
                || registrationRevision < 1
                || registrationRevision > ExternalStorageRegistration.ExternalStorageIdentity.MAX_REGISTRATION_REVISION) {
            throw new IllegalArgumentException("Invalid ephemeral Workspace registration.");
        }
    }

    // 【補足】runtime-broker 側の登録済みストレージ表現に変換する。2 番目の引数（物理識別子）が null なのが
    // 一時ワークスペースの印で、mountRoot をエイリアスとマウント先の両方に使う。
    ExternalStorageRegistry.RegisteredExternalStorage registered(String tenantId) {
        return new ExternalStorageRegistry.RegisteredExternalStorage(providerId, null,
                registrationRevision, workspaceId, mountRoot, mountRoot, tenantId);
    }
}
