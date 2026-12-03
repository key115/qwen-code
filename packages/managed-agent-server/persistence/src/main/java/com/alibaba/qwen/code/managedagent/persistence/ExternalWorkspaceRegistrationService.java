package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ExternalStorageRegistration;
import org.springframework.stereotype.Component;

// 【補足】このファイルの役割: 外部ストレージ／一時ディレクトリを「ワークスペース」として登録する 2 段階処理のまとめ役。
// 1) ExternalStorageRegistrationStore にストレージ（物理的な保存先）を登録し、
// 2) ExternalWorkspaceMaterializationStore でテナント内のワークスペース行を実体化（materialize）する。
// どちらも冪等キー（idempotencyKey）付きなので、途中で失敗しても同じキーで再実行すれば続きから完了できる。
// @Component は Spring の DI 対象であることを示す（Java の Spring と同じ）。
/** 仅供可信宿主使用的注册入口，不暴露未经授权的用户自助授权接口。 （信頼されたホストだけが使う登録窓口であり、未認可の利用者が自分で権限を付与できるインターフェースは公開しない。） */
@Component
public final class ExternalWorkspaceRegistrationService {
    private final ExternalStorageRegistrationStore storage;
    private final ExternalWorkspaceMaterializationStore workspaces;

    public ExternalWorkspaceRegistrationService(ExternalStorageRegistrationStore storage,
            ExternalWorkspaceMaterializationStore workspaces) {
        this.storage = storage;
        this.workspaces = workspaces;
    }

    public ExternalWorkspaceMaterializationStore.Receipt ensureRegistered(String tenantId, String actorId,
            String idempotencyKey, ExternalStorageRegistration registration, String displayName) {
        // 两步都有独立持久回执；中途失败只补齐原注册，不重新认领其他物理资源。
        // （2 つの手順はそれぞれ独立した永続的な受領記録（receipt）を持つ。途中で失敗しても元の登録を補完するだけで、
        // 別の物理リソースを新たに確保し直すことはない。）
        storage.registerExternalStorage(tenantId, idempotencyKey, registration);
        return workspaces.materialize(tenantId, registration.alias().tenantWorkspaceId(), displayName,
                actorId, idempotencyKey);
    }
    // 【補足】一時ワークスペース版。Sandbox の寿命だけ存在するディレクトリを登録し、同様にワークスペースを実体化する。
    public ExternalWorkspaceMaterializationStore.Receipt ensureEphemeralRegistered(String tenantId, String actorId,
            String idempotencyKey, EphemeralWorkspaceRegistration registration, String displayName) {
        storage.registerEphemeralWorkspace(tenantId, idempotencyKey, registration);
        return workspaces.materialize(tenantId, registration.workspaceId(), displayName, actorId, idempotencyKey);
    }
    // 【補足】登録済みの一時ワークスペースを取り出す。見つからない・一時でない・テナントや ID が一致しない場合は
    // 409（ephemeral_workspace_registration_not_found）。他テナントの登録を誤って使わないための照合を兼ねる。
    public EphemeralWorkspaceRegistration requireEphemeralRegistration(String tenantId, String workspaceId) {
        var registered = storage.find(tenantId, workspaceId)
                .filter(value -> value.ephemeral() && tenantId.equals(value.ephemeralTenantId())
                        && workspaceId.equals(value.tenantWorkspaceId()))
                .orElseThrow(() -> new com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException(409,
                        "ephemeral_workspace_registration_not_found", "Ephemeral Workspace is not registered.", false));
        return new EphemeralWorkspaceRegistration(registered.providerId(), registered.tenantWorkspaceId(),
                registered.mountRoot(), registered.registrationRevision());
    }
}
