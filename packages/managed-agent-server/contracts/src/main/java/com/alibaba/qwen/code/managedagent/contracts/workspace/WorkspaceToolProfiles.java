package com.alibaba.qwen.code.managedagent.contracts.workspace;

import com.alibaba.qwen.code.managedagent.model.StoreModels;

import java.util.List;

// 【補足】このファイルの役割: 「ツールプロファイル」（セッションのエージェントにどのツール群を公開するかを表す
// バージョン付きの名前、例 "hosted-workspace-shell/1"）の定数と、プロファイルごとの判定ロジックをまとめた
// ユーティリティクラス。プロファイルはセッション作成時に決まり、SessionRecord.toolProfile() に保存される。
// - 主な利用元: SessionLifecycleCoordinator（クローズ手順の分岐）、RuntimeWarmer（クローズ対応判定）、
//   セッション作成・承認モード選択の検証処理など。
// - 系統: files（ファイル操作のみ）/ shell（シェル実行あり）/ mcp（MCP サーバー）/ external-*（利用者が登録した
//   外部ストレージ。セッションごとにワーカー 1 つ）/ team-lead（内部専用）/ read（読み取り専用の子）。
// - "/N" はプロファイルの版。版ごとに公開ツールが異なり、退役した版番号（shell/2 など）は再利用しない。
public final class WorkspaceToolProfiles {
    // 【補足】基本のファイル操作プロファイル（読み書き系ツールのみ、シェルなし）。
    public static final String FILES = "hosted-workspace-files/1";
    // 【補足】外部（利用者が登録した）ストレージ上のファイル操作プロファイル。正確に 4 つのツールだけを公開する。
    public static final String EXTERNAL_FILES = "hosted-workspace-external-files/1";
    /**
     * A separate profile from {@link #EXTERNAL_FILES}, never a reinterpretation
     * of it: the files profile stays the exact four-tool set and its admission
     * keeps reading {@link #EXTERNAL_FILES} alone.
     *
     * 日本語
     * EXTERNAL_FILES とは別のプロファイルであり、その意味を読み替えたものではない。files プロファイルは
     * 厳密に 4 ツールの構成のままで、その受け付け判定も EXTERNAL_FILES だけを見続ける。
     */
    public static final String EXTERNAL_SHELL = "hosted-workspace-external-shell/1";
    // 【補足】MCP サーバーを使うプロファイルと、ローカルプロセスでシェルを実行できる公開シェルプロファイル。
    public static final String MCP = "hosted-workspace-mcp/1";
    public static final String SHELL = "hosted-workspace-shell/1";
    /**
     * Self-paced /loop revision: `shell/1` plus loop_wakeup and the cron
     * union. `shell/2` was retired by the unified Shell lifecycle (#15330)
     * and is deliberately not reused.
     *
     * 日本語
     * 自己ペース型の /loop に対応した版。`shell/1` に loop_wakeup と cron 系ツールの和集合を加えたもの。
     * `shell/2` は Shell ライフサイクルの統一（#15330）で退役しており、意図的に再利用しない。
     */
    public static final String SHELL_V3 = "hosted-workspace-shell/3";
    /**
     * Fixed-interval /loop revision: `shell/3` plus cron_create. `shell/2`
     * stays retired (#15330) and is deliberately not reused.
     *
     * 日本語
     * 固定間隔の /loop に対応した版。`shell/3` に cron_create を加えたもの。`shell/2` は退役したまま（#15330）で、
     * 意図的に再利用しない。
     */
    public static final String SHELL_V4 = "hosted-workspace-shell/4";
    /** #15076: `files/3` adds `todo_write`; enabling it is a rollout decision. （#15076。`files/3` は `todo_write` を追加する。有効化するかは段階的展開の判断による。） */
    public static final String FILES_V3 = "hosted-workspace-files/3";
    /** Fixed-interval /loop: `files/3` plus the cron trio, no loop_wakeup. （固定間隔の /loop 用。`files/3` に cron 系 3 ツールを加え、loop_wakeup は含まない。） */
    public static final String FILES_V4 = "hosted-workspace-files/4";
    // 【補足】内部専用のチームリーダー（子エージェントを束ねる役）のプロファイル。公開の定義からは選べない。
    public static final String INTERNAL_TEAM_LEAD = "hosted-workspace-team-lead/1";
    /** Fixed-interval /loop: `team-lead/1` plus the cron trio, no loop_wakeup. （固定間隔の /loop 用。`team-lead/1` に cron 系 3 ツールを加え、loop_wakeup は含まない。） */
    public static final String INTERNAL_TEAM_LEAD_V2 = "hosted-workspace-team-lead/2";
    /**
     * The profile of a child bound to a snapshot child Workspace (#13753 I3):
     * `read_file` and `glob` only, so the child cannot write.
     *
     * 日本語
     * スナップショット型の子 Workspace に紐付いた子のプロファイル（#13753 I3）。`read_file` と `glob` だけなので、
     * 子は書き込みができない。
     */
    public static final String READ = "hosted-workspace-read/1";

    private WorkspaceToolProfiles() {
    }

    // 【補足】公開シェル系（shell/1, /3, /4）か。外部シェル（EXTERNAL_SHELL）は含まない。
    public static boolean isPublicShell(String profile) {
        return SHELL.equals(profile) || SHELL_V3.equals(profile)
                || SHELL_V4.equals(profile);
    }

    /** The external profiles: registered storage, one worker per Session. （外部プロファイル。登録済みストレージを使い、セッションごとにワーカーが 1 つ。） */
    public static boolean isExternal(String profile) {
        return EXTERNAL_FILES.equals(profile) || EXTERNAL_SHELL.equals(profile);
    }

    /**
     * The profiles whose Shell declarations come from the external lane rather
     * than the local-process Shell family. Public Shell admission
     * ({@link #isPublicShell}) deliberately excludes it: this profile has its
     * own capability digest, its own publication consumer and foreground-only
     * admission, so it must not inherit the local Shell lane's background,
     * monitor or cron surface.
     *
     * 日本語
     * Shell の宣言をローカルプロセスの Shell 系ではなく外部レーンから受け取るプロファイル。公開シェルの受け付け
     * （isPublicShell）は意図的にこれを除外する。このプロファイルは独自のケイパビリティ・ダイジェスト、独自の公開物の
     * 受け手、フォアグラウンド専用の受け付けを持つため、ローカル Shell レーンのバックグラウンド実行・監視・cron の
     * 機能を引き継いではならない。
     */
    public static boolean isExternalShell(String profile) {
        return EXTERNAL_SHELL.equals(profile);
    }

    /** The internal team-lead lanes, never selectable by a public definition. （内部のチームリーダー用レーン。公開の定義からは選べない。） */
    public static boolean isInternalTeamLead(String profile) {
        return INTERNAL_TEAM_LEAD.equals(profile) || INTERNAL_TEAM_LEAD_V2.equals(profile);
    }

    // 【補足】シェル系または MCP 系か（版番号を問わず前方一致で判定。外部シェルは "hosted-workspace-external-shell/" なので含まれない）。
    public static boolean isShellOrMcp(String profile) {
        return profile != null && (profile.startsWith("hosted-workspace-shell/")
                || profile.startsWith("hosted-workspace-mcp/"));
    }

    public static int lifecycleProtocol(String profile) {
        // D3: ordinary files closes on the unified v2; the external profiles
        // keep v1 (their Runtime does not support the v2 resource phase, and
        // the external lane is negotiated on protocol 1).
        //
        // 日本語
        // D3。通常の files は統一された v2 でクローズする。外部プロファイルは v1 のまま（その Runtime は v2 の
        // リソースフェーズに対応しておらず、外部レーンはプロトコル 1 で交渉されるため）。
        // 【補足】戻り値はワークスペースのライフサイクル（クローズ）プロトコル版。0 はライフサイクル手順の対象外
        // （FILES_V3 / FILES_V4 / team-lead / read など、ここに列挙されていないプロファイル）。
        if (EXTERNAL_FILES.equals(profile) || EXTERNAL_SHELL.equals(profile)) {
            return 1;
        }
        if (FILES.equals(profile) || SHELL.equals(profile) || SHELL_V3.equals(profile)
                || SHELL_V4.equals(profile) || MCP.equals(profile)) {
            return 2;
        }
        return 0;
    }

    // 【補足】int を受け取るオーバーロード。既知のライフサイクルプロトコル版（1 または 2）かを判定する。
    public static boolean lifecycleProtocol(int version) {
        return version == 1 || version == 2;
    }

    // 【補足】承認モード（ツール実行前に利用者の承認を求める方針）として知られている値か。
    // default: 都度確認 / auto: 自動判定 / auto-edit: 編集は自動承認 / yolo: 一切確認しない。
    public static boolean supportsApprovalMode(String mode) {
        return "default".equals(mode) || "auto".equals(mode) || "auto-edit".equals(mode) || "yolo".equals(mode);
    }

    // 【補足】このセッションで承認モードを利用者が選べるか。条件:
    //   1. Workspace に紐付いている
    //   2. 組み込みの "qwen-code" エージェントなら定義ダイジェスト無し、カスタム定義のエージェントならダイジェスト有り
    //   3. 外部プロファイルなら、組み込みエージェントかつ公開子エージェント無しの場合のみ。
    //      それ以外は files 系（v1/v3/v4）か公開シェル系の場合のみ。
    public static boolean supportsApprovalSelection(StoreModels.SessionRecord session) {
        return session.workspace() != null
                && ("qwen-code".equals(session.agentId())
                        ? session.agentDefinitionDigest() == null
                        : session.agentDefinitionDigest() != null)
                && (isExternal(session.toolProfile())
                        ? "qwen-code".equals(session.agentId()) && session.agentDefinitionDigest() == null
                                && session.publicChildAgentsVersion() == 0
                        : FILES.equals(session.toolProfile()) || FILES_V3.equals(session.toolProfile())
                                || FILES_V4.equals(session.toolProfile())
                        || isPublicShell(session.toolProfile()));
    }

    // 【補足】このモードでは（少なくとも一部の）ツール実行に承認が必要か。yolo だけが false。
    public static boolean requiresApproval(String mode) {
        return "default".equals(mode) || "auto".equals(mode) || "auto-edit".equals(mode);
    }

    /**
     * The approval modes a profile may publish. Foreground Shell on registered
     * storage needs a policy that actually asks, so the modes that never prompt
     * are unavailable to it — including the deployment's configured default,
     * not only an explicit selection. The files profile keeps every mode.
     *
     * 日本語
     * プロファイルが公開してよい承認モード。登録済みストレージ上のフォアグラウンド Shell には実際に確認を求める
     * 方針が必要なので、確認を一切しないモード（yolo）は使えない。明示的な選択だけでなく、デプロイ設定の既定値で
     * あっても同様。files プロファイルはすべてのモードを使える。
     */
    public static List<String> approvalModes(String profile) {
        return isPublicShell(profile) || isExternalShell(profile)
                ? List.of("default", "auto-edit")
                : List.of("default", "auto-edit", "yolo");
    }

    /**
     * Whether an external profile that already holds this mode may keep it.
     * Foreground Shell must not hold a mode that never prompts; external files
     * is unconstrained, including the {@code auto} mode a live selection may
     * install, which {@link #approvalModes} does not offer as a creation choice.
     *
     * <p>This is narrower than {@link #approvalModes} on purpose: it gates a
     * stored mode on the external lane only, not the modes a caller may pick.
     *
     * 日本語
     * すでにこのモードを持っている外部プロファイルが、それを保持し続けてよいか。フォアグラウンド Shell は
     * 確認しないモードを保持してはならない。外部 files には制約がなく、実行中の選択で設定されうる {@code auto}
     * （approvalModes が作成時の選択肢としては提供しないモード）も許される。
     *
     * これは意図的に approvalModes より狭い。外部レーンで保存済みのモードだけを制限し、呼び出し側が選べる
     * モードの判定には使わない。
     */
    public static boolean admitsExternalApprovalMode(String profile, String mode) {
        return !isExternalShell(profile) || approvalModes(profile).contains(mode);
    }
}
