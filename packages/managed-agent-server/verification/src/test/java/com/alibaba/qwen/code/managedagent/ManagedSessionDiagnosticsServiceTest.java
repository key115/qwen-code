package com.alibaba.qwen.code.managedagent;
// 【補足】このファイルの役割: ManagedSessionDiagnosticsService（Session のモデル診断情報＝コンテキスト使用量と
// トークン統計を公開 API 用に整形するサービス）の単体テスト。
// - 依存する ManagedAgentService（Session の読み取り権限チェック）と ManagedExtensionRecordStore（診断レコードの読み出し）は
//   Mockito のモックにし、サービスの整形ロジックと認可の順序だけを検証する。
// - 入力データには TS 側と共有するフィクスチャ managed-model-statistics-v1.fixtures.json の最初の有効例を使う。

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore.ModelDiagnostics;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.managedagent.session.ManagedSessionDiagnosticsService;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;

import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

class ManagedSessionDiagnosticsServiceTest {
    private final ManagedAgentService sessions = mock(ManagedAgentService.class);
    private final ManagedExtensionRecordStore records = mock(ManagedExtensionRecordStore.class);
    private final ManagedSessionDiagnosticsService service = new ManagedSessionDiagnosticsService(sessions, records);

    // 【補足】公開してよい項目だけが出力されることと、鮮度（stale）・網羅性（coverage）の情報が保たれることを確認する。
    // - context: 内部用の providerPin（どのプロバイダーに固定したか）は出さない。stale=true のとき staleReasons に
    //   context_changed が入り、sourceSequence は ModelDiagnostics の contextSequence(10) を文字列化したもの。
    // - statistics: 生の出力トークン総数（rawOutputTokensTotal）や予算（budget）は出さない。coverageGaps があれば
    //   availability=partial・coverageReasons にその理由が入る。readRevision は 12。
    // - どちらも OpenAPI のスキーマ（ManagedDiagnosticContextUsage / ManagedDiagnosticStats）に適合すること。
    // 数値を文字列で返すのは、JavaScript の Number で扱えない大きな 64bit 値の精度落ちを避けるためと思われる【推測】。
    @Test
    void publishesOnlyTheBoundedPublicFieldsAndPreservesCoverageAndFreshness() throws Exception {
        var fixture = new ObjectMapper().readTree(VerificationFixtures.moduleRoot()
                .resolve("../core/src/managed-runtime/contracts/managed-model-statistics-v1.fixtures.json").toFile())
                .get("valid").get(0).get("body");
        var session = mock(SessionRecord.class);
        when(session.sessionId()).thenReturn("session");
        when(sessions.requireReadableSession("tenant", "actor", "session")).thenReturn(session);
        when(records.findModelDiagnostics("tenant", "session")).thenReturn(new ModelDiagnostics(
                fixture.get("context"), fixture.get("statistics"), 10L, 11L, 0L, 12L, true,
                List.of("unclosed_turn")));

        JsonNode context = service.context("tenant", "actor", "session");
        assertThat(context.path("context").has("providerPin")).isFalse();
        assertThat(context.path("stale").asBoolean()).isTrue();
        assertThat(context.path("sourceSequence").asText()).isEqualTo("10");
        assertThat(context.path("staleReasons").get(0).asText()).isEqualTo("context_changed");
        assertThat(OpenApiContract.load().validate("/components/schemas/ManagedDiagnosticContextUsage", context))
                .isEmpty();

        JsonNode statistics = service.statistics("tenant", "actor", "session");
        assertThat(statistics.path("statistics").has("rawOutputTokensTotal")).isFalse();
        assertThat(statistics.path("statistics").has("budget")).isFalse();
        assertThat(statistics.path("availability").asText()).isEqualTo("partial");
        assertThat(statistics.path("coverageReasons").get(0).asText()).isEqualTo("unclosed_turn");
        assertThat(statistics.path("readRevision").asText()).isEqualTo("12");
        assertThat(OpenApiContract.load().validate("/components/schemas/ManagedDiagnosticStats", statistics)).isEmpty();
    }

    // 【補足】読み取り権限のない利用者（stranger）は 404 相当の例外で拒否され、その場合レコードストアには
    // 一切アクセスしない（verifyNoInteractions）ことを確認する。認可より先にデータを読むと、
    // 存在の有無やタイミングから情報が漏れる恐れがあるため「先に認可、後で読み出し」を保証する。
    @Test
    void authorizesBeforeReadingAnyPrivateResources() {
        when(sessions.requireReadableSession("tenant", "stranger", "session"))
                .thenThrow(new ManagedAgentException(404, "session_not_found", "Session not found"));
        assertThatThrownBy(() -> service.context("tenant", "stranger", "session"))
                .isInstanceOf(ManagedAgentException.class);
        assertThatThrownBy(() -> service.statistics("tenant", "stranger", "session"))
                .isInstanceOf(ManagedAgentException.class);
        verifyNoInteractions(records);
    }

    // 【補足】診断レコードが存在しない古い Session（すべて null）では、値をでっち上げず
    // availability=unsupported・statistics=null を返すことを確認する（0 と表示すると「使用量ゼロ」と誤解されるため）。
    @Test
    void doesNotInventObservationsForLegacySessions() {
        var session = mock(SessionRecord.class);
        when(session.sessionId()).thenReturn("session");
        when(sessions.requireReadableSession("tenant", "actor", "session")).thenReturn(session);
        when(records.findModelDiagnostics("tenant", "session"))
                .thenReturn(new ModelDiagnostics(null, null, null, null, null, null, false, List.of()));
        JsonNode result = service.statistics("tenant", "actor", "session");
        assertThat(result.path("availability").asText()).isEqualTo("unsupported");
        assertThat(result.path("statistics").isNull()).isTrue();
        verify(records).findModelDiagnostics("tenant", "session");
    }
}
