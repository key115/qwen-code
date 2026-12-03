package com.alibaba.qwen.code.runtimebroker;

import com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds;

// 【補足】このファイルの役割: 「ワークスペース実行」用 Runtime の機能プロファイル（どのツールが使えるか）を、
// 固定の文字列とダイジェスト（SHA-256）で定義する定数クラスと、その判定ヘルパー群。
// RuntimeScope.capabilityDigest にこれらのダイジェストが入り、Broker はダイジェストを見て
// 「この配置で何を許可するか」（ファイル系ツールのみ、Shell も可、ターミナル可、など）を決める。
// ダイジェストは TypeScript 側（Harness）の managed-workspace-activation.ts でも同じ値を計算しており、
// 両者が一致しないと受け付けられない（言語をまたぐ契約）。値を変えるときは両方を同時に変える必要がある。
// 主なプロファイル:
// - CAPABILITY_DIGEST: 基本プロファイル（managed-workspace-execution/1）
// - MEASURED_CAPABILITY_DIGEST: 結果の計測（measurement）プロトコル付き（/2）
// - TERMINAL_CAPABILITY_DIGEST: /2 ＋ Web ターミナル
// - EXTERNAL_SHELL_CAPABILITY_DIGEST: 外部ストレージ＋フォアグラウンド Shell

/** Immutable, preapproved private tool profile; not a Hosted model profile. （不変で事前承認済みの、内部用ツールプロファイル。Hosted のモデルプロファイルではない） */
public final class WorkspaceExecutionProfile {
    public static final String CONFIG_REF = "managed-runtime-tools/1";
    public static final String POLICY_REF = "preapproved-workspace-tools/1";
    public static final String PROFILE = "managed-workspace-execution/1";
    public static final String CONTEXT_CONFIG_REF =
            "sha256:5fa15183dcfe582ce54c28bf25aff62801d19038a9ec649e9bfc67b06f2a389f";
    public static final String CAPABILITY_DIGEST =
            "sha256:7df3981fa14b397fe09f6ba84ed0c096c71902394da667bf47f3b315866e7f91";
    public static final String MEASURED_PROFILE = "managed-workspace-execution/2";
    public static final String MEASURED_CAPABILITY_DIGEST =
            "sha256:b2ab403f278282eb8f2ca06c926be96bd3d85877714f64dc926eab535f544580";
    /**
     * The measured Workspace profile plus the user-terminal surface. Pinned
     * hex of sha256("managed-workspace-execution/2;web-terminal/1"); the
     * Harness derives the same digest in managed-workspace-activation.ts.
     *
     * 日本語
     * 計測付きワークスペースプロファイルに、ユーザー向けターミナル機能を加えたもの。
     * sha256("managed-workspace-execution/2;web-terminal/1") の 16 進値を固定で記述している。
     * Harness も managed-workspace-activation.ts で同じダイジェストを導出する。
     */
    public static final String TERMINAL_CAPABILITY_DIGEST =
            "sha256:9baac28c39d400da6ae0a754af655a2754b03ff74b583649d6080acca60f4a76";

    /**
     * Registered external storage plus foreground Shell (#15512 slice C).
     * Pinned hex of sha256("managed-workspace-execution/1;external-shell/1"),
     * derived exactly as the terminal digest above; the Harness derives the
     * same value in managed-workspace-activation.ts.
     *
     * <p>This is a separate capability from {@link #CAPABILITY_DIGEST} so the
     * files placement keeps its exact four-tool admission and its handle
     * version. A binding carrying this digest is the only external placement
     * that may dispatch a Tool v3 Shell, and a files handle is never
     * reinterpreted as a Shell handle.
     *
     * 日本語
     * 登録済みの外部ストレージ＋フォアグラウンド Shell（#15512 スライス C）。
     * sha256("managed-workspace-execution/1;external-shell/1") の 16 進値を固定で記述したもので、
     * 上のターミナル用ダイジェストと全く同じ方法で導出している。Harness も managed-workspace-activation.ts で同じ値を導出する。
     *
     * <p>{@link #CAPABILITY_DIGEST} とは別の機能として扱うことで、ファイル系の配置は正確に 4 ツールだけの受け付けと
     * そのハンドル版を保てる。このダイジェストを持つバインディングだけが、Tool v3 の Shell を dispatch できる
     * 唯一の外部配置であり、ファイル用ハンドルが Shell 用ハンドルとして解釈し直されることは決してない。
     */
    public static final String EXTERNAL_SHELL_PROFILE = "managed-workspace-execution/1;external-shell/1";
    public static final String EXTERNAL_SHELL_CAPABILITY_DIGEST =
            "sha256:3c5d6034815a24441f8ba119e7f6f81baa09686d4bbfd7bbf3ce75837be2f840";
    /**
     * The external Shell resource-handle version, reserved for the follow-up
     * Broker half (#17474). Nothing mints or accepts it yet: both external
     * placements currently write version 1 and are distinguished by their
     * capability digests, which every binding and attestation compares.
     *
     * 日本語
     * 外部 Shell 用リソースハンドルの版。後続の Broker 側実装（#17474）のために予約している。
     * まだこの版を発行・受理する箇所はない。現在は外部配置の 2 種類とも version 1 を書き込み、
     * 両者はすべてのバインディングと attestation が比較する capability ダイジェストで区別される。
     */
    public static final int EXTERNAL_SHELL_HANDLE_VERSION = 2;

    private WorkspaceExecutionProfile() {
    }

    /** Whether the digest is a measured result-protocol profile. （このダイジェストが、計測付き結果プロトコルのプロファイルか） */
    public static boolean isMeasured(String digest) {
        return MEASURED_CAPABILITY_DIGEST.equals(digest)
                || TERMINAL_CAPABILITY_DIGEST.equals(digest);
    }

    /** Whether the placement is the registered external foreground-Shell lane. （この配置が、登録済み外部ストレージのフォアグラウンド Shell 経路か） */
    public static boolean isExternalShell(String digest) {
        return EXTERNAL_SHELL_CAPABILITY_DIGEST.equals(digest);
    }

    /** The capability digests a registered external Workspace placement admits. （登録済みの外部ワークスペース配置が受け付ける capability ダイジェストか） */
    public static boolean admitsExternalWorkspaceDigest(String digest) {
        return CAPABILITY_DIGEST.equals(digest) || isExternalShell(digest);
    }

    /** Whether Workspace execution may run under this Runtime isolation class. （この Runtime 隔離クラスでワークスペース実行を動かしてよいか。"session" のみ可） */
    public static boolean admitsIsolationClass(String isolationClass) {
        return "session".equals(isolationClass);
    }

    /**
     * Whether the scope is a bound-Session Workspace placement (the local shared
     * profile), which participates in Harness Session admission fencing.
     *
     * 日本語
     * スコープが、Session に紐付いたワークスペース配置（ローカル共有プロファイル）か。
     * この配置は Harness Session の受け付けフェンシングに参加する。
     * 【補足】基本・外部 Shell・計測付き・拡張機能（ManagedExtensionExecutionProfile）のいずれかのダイジェストなら true。
     */
    public static boolean admitsCapabilityDigest(String digest) {
        return CAPABILITY_DIGEST.equals(digest)
                || isExternalShell(digest)
                || isMeasured(digest) || ManagedExtensionExecutionProfile.admits(digest);
    }

    // 【補足】上記のダイジェストを持ち、かつ isolationClass が "workspace"（ワークスペース単位で共有）のスコープか。
    public static boolean isBoundWorkspaceScope(RuntimeScope scope) {
        return admitsCapabilityDigest(scope.getCapabilityDigest())
                && "workspace".equals(scope.getIsolationClass());
    }

    /**
     * Structural selection of the registered EXTERNAL Workspace profile; not
     * acquisition or execution authority. Lives here because Contracts owns the
     * admission fence and cannot see the provisioner that consumes it.
     *
     * 日本語
     * 登録済みの外部（EXTERNAL）ワークスペースプロファイルかを、要求の構造だけで判定する。
     * Runtime の取得権や実行権を与えるものではない。受け付けのフェンスは Contracts モジュールが持ち、
     * それを使うプロビジョナーは Contracts から見えないため、ここに置いている。
     *
     * 【補足】条件（すべて満たす必要がある）:
     * 1. プロビジョナー種別が外部ワークスペース（RuntimeProviderKinds.EXTERNAL_WORKSPACE）
     * 2. managed context 要求（storageId あり）で、ダイジェストが外部用として許可されたもの
     * 3. "session" 隔離なら isolationKey が空でない、"workspace" 隔離なら isolationKey が null かつ基本ダイジェスト
     * 4. workspaceId と storageId が同一
     */
    public static boolean isExternalWorkspaceRequest(RuntimeProvisionRequest request) {
        return request != null
                && RuntimeProviderKinds.EXTERNAL_WORKSPACE
                        .equals(request.getProvisionerKind())
                && request.isManagedContext()
                && admitsExternalWorkspaceDigest(request.getScope().getCapabilityDigest())
                && (("session".equals(request.getScope().getIsolationClass())
                        && request.getIsolationKey() != null
                        && !request.getIsolationKey().trim().isEmpty())
                        || ("workspace".equals(request.getScope().getIsolationClass())
                                && request.getIsolationKey() == null
                                && CAPABILITY_DIGEST.equals(request.getScope().getCapabilityDigest())))
                && request.getScope().getWorkspaceId().equals(request.getStorageId());
    }

    /**
     * The external foreground-Shell placement: registered storage, one worker
     * per Session, its own capability digest. Structural selection only;
     * acquisition and drain still require the saved-binding proof.
     *
     * 日本語
     * 外部フォアグラウンド Shell の配置: 登録済みストレージ、Session ごとに 1 ワーカー、専用の capability ダイジェスト。
     * 構造上の選別だけであり、取得とドレインには引き続き保存済みバインディングによる証明が必要。
     */
    public static boolean isExternalShellRequest(RuntimeProvisionRequest request) {
        return isExternalWorkspaceRequest(request)
                && isExternalShell(request.getScope().getCapabilityDigest())
                && "session".equals(request.getScope().getIsolationClass());
    }
}
