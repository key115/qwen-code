package com.alibaba.qwen.code.daemon;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.util.Map;
import org.junit.jupiter.api.Test;

// 【補足】このファイルの役割: ホスト型（hosted）エージェント実行で、デーモンへ送るセッション作成要求
// CreateHarnessSession と セッション読み込み要求 LoadHarnessSession の JSON（toJson() = 送信される wire 形式）
// を検証するテスト。
// LoadHarnessSession は withXxx() / forLifecycle() のたびに「設定を 1 つ足した新しいコピー」を返す
// イミュータブル風の作り。コピーを作る際にフィールドを写し忘れると、デーモン側で拡張機能選択や
// エージェント定義が黙って消える不具合になるため、「どのコピー経路でも値が残る」ことを繰り返し確認している。
class HostedAgentDefinitionRequestTest {
    // 【補足】テスト用のセッション ID（UUID v4 形式の固定値）。
    private static final String SESSION = "22222222-2222-4222-8222-222222222222";

    // 【補足】初期拡張機能選択（initialSelection）について検証する:
    //   1. 指定しなければ create 要求の JSON にキー自体が出ない（null を送らない）
    //   2. 指定すれば create 要求にそのまま載る
    //   3. LoadHarnessSession の各コピー（withChildWorkspaces, withForegroundOnly, forLifecycle,
    //      withStoppedMessages）を経ても値が保持される
    @Test
    void initialExtensionSelectionSurvivesCreateAndEveryLoadCopy() {
        var selection = Map.<String, Object>of("operationId", SESSION, "actorKey", "a".repeat(64),
                "expectedRevision", 0, "extensions", java.util.List.of());
        assertFalse(CreateHarnessSession.builder().harnessSessionId(SESSION).build().toJson().containsKey("initialSelection"));
        assertEquals(selection, CreateHarnessSession.builder().harnessSessionId(SESSION)
                .initialSelection(selection).build().toJson().get("initialSelection"));
        var original = new LoadHarnessSession(SESSION).withInitialSelection(selection);
        for (var load : java.util.List.of(original, original.withChildWorkspaces(true), original.withForegroundOnly(true),
                original.forLifecycle("close", 1), original.withStoppedMessages())) {
            assertEquals(selection, load.toJson().get("initialSelection"));
        }
    }

    // 【補足】セッション用スキル（skills）の参照 sessionSkillsRef（リソース ID・サイズ・digest で内容を特定する）
    // が、create 要求と全ての load コピーで保持されることを検証する。
    @Test
    void sessionSkillReferencesSurviveEveryLoadCopy() {
        var ref = Map.<String, Object>of("resourceId", "skills", "kind", "managed-agent-skills",
                "schemaVersion", 1, "byteLength", 128, "digest", "d".repeat(64));
        assertEquals(ref, CreateHarnessSession.builder().harnessSessionId(SESSION)
                .sessionSkillsRef(ref).build().toJson().get("sessionSkillsRef"));
        var original = new LoadHarnessSession(SESSION).withSessionSkillsRef(ref);
        for (var load : java.util.List.of(original, original.withChildWorkspaces(true),
                original.withForegroundOnly(true), original.forLifecycle("close", 1), original.withStoppedMessages())) {
            assertEquals(ref, load.toJson().get("sessionSkillsRef"));
        }
    }

    // 【補足】「ワークスペースシェル」用の load（toolProfile="hosted-workspace-shell/1"、子エージェント抑止、
    // 各種リカバリーフラグ付き）が、コピーを重ねて（連鎖させても）エージェント定義とフラグを失わないことを検証する。
    // フラグが落ちると、シェル専用セッションで子エージェントが起動するなど権限・挙動の境界が崩れる。
    @Test
    void shellLoadsRetainTheDefinitionAndSuppressionThroughEveryCopy() {
        Map<String, Object> identity = Map.of("agentId", "agent_" + "a".repeat(32),
                "revision", "1", "digest", "b".repeat(64));
        LoadHarnessSession original = new LoadHarnessSession(SESSION, null,
                true, "hosted-workspace-shell/1", true, true, true)
                .withAgentDefinition(identity);
        for (LoadHarnessSession load : java.util.List.of(
                original.withChildWorkspaces(true),
                original.forLifecycle("close-1", 2),
                original.withStoppedMessages(),
                original.withChildWorkspaces(true).forLifecycle("close-1", 2)
                        .withStoppedMessages())) {
            Map<String, Object> wire = load.toJson();
            assertEquals(identity, wire.get("agentDefinition"));
            assertEquals("hosted-workspace-shell/1", wire.get("toolProfile"));
            assertTrue((Boolean) wire.get("suppressChildAgents"));
            assertTrue((Boolean) wire.get("passiveManagedRuntimeRecovery"));
            assertTrue((Boolean) wire.get("driveRuntimeRecovery"));
            assertTrue((Boolean) wire.get("cancellationTakeover"));
        }
    }

    // 【補足】エージェント定義の送り分けを検証する:
    //   - create 要求では「完全な定義」（model や instructionsRef を含む）と親子関係 lineage を送る
    //   - ライフサイクル操作（close など）用の load では「識別情報だけ」（agentId / revision / digest）を送り、
    //     model は含まない。加えて lifecycleAuthority（操作 ID と claimGeneration）を付ける
    // 定義本体は作成時に一度固定（pin）すれば十分で、後続操作は digest で同一性を照合するだけでよいため。
    @Test
    void createDeliversTheFullPinAndLifecycleLoadRetainsOnlyTheIdentity() {
        Map<String, Object> identity = Map.of("agentId", "agent_" + "a".repeat(32),
                "revision", "1", "digest", "b".repeat(64));
        Map<String, Object> full = Map.of("agentId", identity.get("agentId"),
                "revision", "1", "digest", identity.get("digest"),
                "model", Map.of("id", "configured"),
                "instructionsRef", Map.of("resourceId", "instructions",
                        "kind", "managed-agent-instructions", "schemaVersion", 1,
                        "byteLength", 4, "digest", "c".repeat(64)));
        Map<String, Object> create = CreateHarnessSession.builder().harnessSessionId(SESSION)
                .agentDefinition(full).lineage(SESSION, SESSION, "child-run-1", 1)
                .build().toJson();
        assertEquals(full, create.get("agentDefinition"));
        assertEquals(Map.of("parentSessionId", SESSION, "rootSessionId", SESSION,
                "parentChildRunId", "child-run-1", "depth", 1), create.get("lineage"));
        Map<String, Object> load = new LoadHarnessSession(SESSION)
                .withAgentDefinition(identity).forLifecycle("close-1", 2).toJson();
        assertEquals(identity, load.get("agentDefinition"));
        assertFalse(((Map<?, ?>) load.get("agentDefinition")).containsKey("model"));
        assertEquals(Map.of("operationId", "close-1", "claimGeneration", 2L),
                load.get("lifecycleAuthority"));
    }
}
