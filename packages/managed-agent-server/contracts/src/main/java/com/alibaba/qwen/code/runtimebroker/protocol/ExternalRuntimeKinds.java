package com.alibaba.qwen.code.runtimebroker.protocol;

/**
 * The external Runtime kind family: the shipped {@code external-scratch} profile
 * and the {@code external-workspace} profile.
 *
 * <p>Every kind in the family speaks the same HTTP provider transport, keeps the
 * same durable handle and placement semantics and shares the same retry and
 * recovery classification. A site that names one member directly would silently
 * treat the other as a foreign provisioner — zero configuration validation, a
 * permanent recovery block for retryable provider failures, or an unknown
 * provisioner refusal — so the family is named here, once.
 *
 * 日本語
 * 外部（external）Runtime 種別のファミリー。出荷済みの {@code external-scratch} プロファイルと
 * {@code external-workspace} プロファイルからなる。
 *
 * <p>ファミリー内のどの種別も、同じ HTTP プロバイダー通信方式を使い、永続ハンドルと配置（placement）の意味論も同じで、
 * 再試行・復旧の分類も共有する。どこかのコードが片方の名前だけを直接比較していると、もう片方を「よそのプロビジョナー」
 * として黙って扱ってしまう。その結果、設定検証が一切行われない、再試行可能なプロバイダー障害で復旧が恒久的にブロックされる、
 * 未知のプロビジョナーとして拒否される、といった不具合になる。だからファミリーの定義をここ 1 か所にまとめている。
 *
 * 【補足】このファイルの役割: 「external 系かどうか」の判定を一元化するユーティリティ。
 * 新しい external 種別を追加する場合は isExternal() を更新すれば、全呼び出し元に反映される。
 */
public final class ExternalRuntimeKinds {
    private ExternalRuntimeKinds() {
    }

    public static boolean isExternal(String provisionerKind) {
        return RuntimeProviderKinds.EXTERNAL_SCRATCH.equals(provisionerKind)
                || RuntimeProviderKinds.EXTERNAL_WORKSPACE.equals(provisionerKind);
    }

    /** Whether the kind binds registered EXTERNAL storage. （その種別が登録済みの EXTERNAL ストレージを紐付けるかどうか。scratch は使い捨て領域なので false。） */
    public static boolean isWorkspace(String provisionerKind) {
        return RuntimeProviderKinds.EXTERNAL_WORKSPACE.equals(provisionerKind);
    }

    /** The provisioner names an operator can configure today, for messages. （運用者が現在設定できるプロビジョナー名。エラーメッセージ表示用。） */
    public static String supported() {
        return RuntimeProviderKinds.EXTERNAL_SCRATCH + " or " + RuntimeProviderKinds.EXTERNAL_WORKSPACE;
    }
}
