package com.alibaba.qwen.code.runtimebroker.protocol;

// 【補足】このファイルの役割: Kubernetes のリソース名の形式チェック。
// - dnsLabel: RFC 1123 の DNS ラベル（小文字英数字とハイフン、先頭末尾は英数字、最大 63 文字）
// - dnsSubdomain: ドット区切りの DNS サブドメイン（最大 253 文字、各ラベルが dnsLabel を満たす）
// 不正なら IllegalArgumentException。ManagedCsiProtocol などから使われる。
// 【補足】このディレクトリ（managed-kubernetes-archive）はビルド対象外の保管用ソース（同ディレクトリの README.md 参照）。
public final class KubernetesNames {
    private KubernetesNames() { }

    public static void dnsLabel(String value) {
        if (value == null || !value.matches("[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?")) {
            throw new IllegalArgumentException("Kubernetes name must be a DNS label");
        }
    }

    public static void dnsSubdomain(String value) {
        if (value == null || value.length() > 253) {
            throw new IllegalArgumentException("Kubernetes name must be a DNS subdomain");
        }
        for (String label : value.split("\\.", -1)) {
            dnsLabel(label);
        }
    }
}
