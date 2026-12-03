package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.repository.ManagedToolResultStore;
import org.junit.jupiter.api.Test;

import java.nio.charset.StandardCharsets;
import java.util.Arrays;

import static org.assertj.core.api.Assertions.assertThat;

// 【補足】このファイルの役割: ManagedToolResultProjector（ツール実行結果を成果物 artifact / プレビューへ投影する
// 定期実行ジョブ）の単体テスト。依存はすべて Mockito のモックで、tick()（スケジューラから定期的に呼ばれる 1 回分の処理）の
// 制御と、プレビュー文字列の安全化（サイズ制限・端末エスケープ除去）、ID 生成の安定性を確認する。
class ManagedToolResultProjectorTest {
    // 【補足】artifacts 機能が無効なら tick() はストアに一切触れない。有効にすると 1 回の tick で最大 8 件まで
    // claim（処理対象の確保）→ project（投影）を行い、そこで止まる（1 回の実行が長引いてスケジューラを占有しないため）。
    // spy は本物のオブジェクトを一部だけスタブ化する Mockito の機能で、ここでは project() だけ何もしないようにしている。
    @Test
    void disabledTickDoesNoWorkAndEnabledTickStopsAfterEightClaims() {
        var store = org.mockito.Mockito.mock(JdbcManagedToolResultStore.class);
        var properties = new com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties();
        var factory = new org.springframework.beans.factory.support.StaticListableBeanFactory();
        var projector =
                org.mockito.Mockito.spy(
                        new ManagedToolResultProjector(
                                store,
                                org.mockito.Mockito.mock(
                                        org.springframework.jdbc.core.JdbcTemplate.class),
                                factory.getBeanProvider(ToolPublicationDataStore.class),
                                org.mockito.Mockito.mock(ToolPublicationArtifactReader.class),
                                org.mockito.Mockito.mock(
                                        com.alibaba.qwen.code.managedagent.contracts.artifact.ManagedArtifactPolicy.class),
                                properties));
        projector.tick();
        org.mockito.Mockito.verifyNoInteractions(store);
        var claim = new JdbcManagedToolResultStore.Claim(null, 1);
        org.mockito.Mockito.when(store.claim()).thenReturn(java.util.Optional.of(claim));
        org.mockito.Mockito.doNothing().when(projector).project(claim);
        properties.getArtifacts().setEnabled(true);
        projector.tick();
        org.mockito.Mockito.verify(store, org.mockito.Mockito.times(8)).claim();
        org.mockito.Mockito.verify(projector, org.mockito.Mockito.times(8)).project(claim);
    }

    // 【補足】claim() がテナントガード競合（503 tenant_guard_contended、他ノードが処理中）で失敗しても、tick() は例外を
    // 外に投げずにその回をスキップすること。例外がスケジューラまで漏れると、以後の定期実行が止まる恐れがあるため。
    @Test
    void contendedTenantGuardSkipsThePassInsteadOfEscapingTheScheduler() {
        var store = org.mockito.Mockito.mock(JdbcManagedToolResultStore.class);
        var properties = new com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties();
        properties.getArtifacts().setEnabled(true);
        var factory = new org.springframework.beans.factory.support.StaticListableBeanFactory();
        var projector =
                new ManagedToolResultProjector(
                        store,
                        org.mockito.Mockito.mock(
                                org.springframework.jdbc.core.JdbcTemplate.class),
                        factory.getBeanProvider(ToolPublicationDataStore.class),
                        org.mockito.Mockito.mock(ToolPublicationArtifactReader.class),
                        org.mockito.Mockito.mock(
                                com.alibaba.qwen.code.managedagent.contracts.artifact.ManagedArtifactPolicy.class),
                        properties);
        org.mockito.Mockito.when(store.claim())
                .thenThrow(new com.alibaba.qwen.code.managedagent.exception.ManagedAgentException(
                        503,
                        "tenant_guard_contended",
                        "Tenant guard is held"));
        org.assertj.core.api.Assertions.assertThatCode(projector::tick)
                .doesNotThrowAnyException();
        org.mockito.Mockito.verify(store).claim();
    }

    // 【補足】プレビューのサイズ上限は「UTF-8 にエンコードしたバイト数」で数える（8190 バイト）。不正な UTF-8（0xff）は
    // デコード時に置換文字 U+FFFD（3 バイト）になるので、文字の途中で切らずに 2730 文字 = 8190 バイトに収まること。
    // 4 バイトの絵文字が上限をまたぐ場合も、絵文字の途中で切らずに丸ごと落とすことを確認する。
    @Test
    void limitsDecodedInvalidUtf8ByEncodedBytesWithoutSplittingCharacters() {
        byte[] raw = new byte[4096];
        Arrays.fill(raw, (byte) 0xff);
        String decoded = new String(raw, StandardCharsets.UTF_8);
        assertThat(decoded.getBytes(StandardCharsets.UTF_8)).hasSize(12288);
        String preview = ManagedToolResultProjector.boundPreview(decoded);
        assertThat(preview.getBytes(StandardCharsets.UTF_8)).hasSize(8190);
        assertThat(preview).isEqualTo("\ufffd".repeat(2730));
        assertThat(ManagedToolResultProjector.boundPreview("a".repeat(8190) + "😀"))
                .isEqualTo("a".repeat(8190));
    }

    // 【補足】ツール出力に含まれる端末制御シーケンス（ANSI エスケープ。OSC 8 ハイパーリンク、OSC タイトル設定、DCS、
    // 8 ビット CSI 0x9b など）を取り除き、見える文字・改行・タブだけ残すことを確認する。UI 表示時の偽装や表示崩れを防ぐため。
    @Test
    void stripsTerminalEscapeFamiliesWithoutRemovingVisibleTextOrLineBreaks() {
        assertThat(ManagedToolResultProjector.sanitizePreview("\u001b]8;;https://example.com\u0007link\u001b]8;;\u0007")) // OSC 8 ハイパーリンクの制御部分を除去
                .isEqualTo("link");
        assertThat(ManagedToolResultProjector.sanitizePreview("\u001b]0;title\u001b\\body\n\t"))
                .isEqualTo("body\n\t");
        assertThat(ManagedToolResultProjector.sanitizePreview("\u001bP1$rpayload\u001b\\\u001b7body\u001b(B"))
                .isEqualTo("body");
        assertThat(ManagedToolResultProjector.sanitizePreview("\u009b31mred\u009b0m\u009d0;title\u009c"))
                .isEqualTo("red");
    }

    // 【補足】バイト数とは別に行数も 200 行で打ち切ること（最後の改行は付かない）。
    @Test
    void boundsLinesIndependentlyOfBytes() {
        String output = "line\n".repeat(300);
        String preview = ManagedToolResultProjector.boundPreview(output);
        assertThat(preview.lines().count()).isEqualTo(200);
        assertThat(preview).isEqualTo("line\n".repeat(199) + "line");
    }

    // 【補足】ManagedToolResultStore.identity() が生成する ID は、同じ入力なら常に同じハッシュ値（安定）であり、
    // ("a","bc") と ("ab","c") のように単純連結すると同じになる入力でも区別される（曖昧さがない）ことを確認する。
    @Test
    void scopedIdentityEncodingIsStableAndUnambiguous() {
        assertThat(ManagedToolResultStore.identity("result", "1", "tenant-1", "workspace-1", "session-1", "execution-1"))
                .isEqualTo("result_2cfafc7d888110d51e955a9816b826fe3fd617141bbf38748bf6116b0efc5d69");
        assertThat(ManagedToolResultStore.identity("result", "1", "a", "bc"))
                .isNotEqualTo(ManagedToolResultStore.identity("result", "1", "ab", "c"));
    }
}
