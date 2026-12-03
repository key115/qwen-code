package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.ApiModels.InputBlock;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.Arguments;
import org.junit.jupiter.params.provider.MethodSource;

import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.util.Base64;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.stream.Stream;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

// 【補足】このファイルの役割: ターン入力の「添付」（input_file = テキストファイル、input_image = 画像）が
// ManagedAgentService を通して正しく検証・保存・再送（replay）・公開表示（projection）されるかを検証する。
// インメモリ H2 DB と実物の ManagedAgentStore を使い、Harness だけを mock にしている。
// 主な観点:
//   - Web Shell 向けセッション情報で「添付が使える（capabilities.inputAttachments）」を正しく広告するか
//   - 入力ブロックが内部形式（text / resource / image）に変換され、そのまま保存・一覧表示されるか
//   - 同じ冪等キーで内容が違えば idempotency_conflict、サイズ上限超過は input_too_large になるか
//   - 不正な形（パストラバーサル名、改行入りファイル名、偽の画像形式、未知の JSON フィールドなど）を受け付け前に拒否するか
class ManagedInputAttachmentTest {
    private ManagedAgentService service;
    private ManagedAgentStore store;
    private HarnessConnector harness;
    private ManagedSchemaJdbcTemplate jdbc;
    // 【補足】PNG ファイルの先頭 8 バイト（マジックナンバー）だけを Base64 にしたもの。サーバーは MIME 型と
    // 先頭バイトの一致を確認するので、最小の「本物らしい PNG」として使う。
    private static final String PNG = Base64.getEncoder().encodeToString(new byte[] {(byte) 137, 80, 78, 71, 13, 10, 26, 10});

    // 【補足】テストごとに独立した H2 インメモリ DB を作り、本番と同じスキーマで ManagedAgentStore を組み立てる。
    // Harness は常に利用可能と答える mock。
    @BeforeEach
    void setup() {
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:input-attachments-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        ManagedSchema.initialize(source);
        var registry = mock(JdbcManagedWorkspaceRegistry.class);
        jdbc = new ManagedSchemaJdbcTemplate(source);
        store = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, new ObjectMapper(),
                Clock.systemUTC(), events -> {}, registry, new ManagedAgentProperties(), new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        harness = mock(HarnessConnector.class);
        when(harness.isAvailable()).thenReturn(true);
        service = new ManagedAgentService(store, new RequestDigests(), mock(HarnessCoordinator.class), harness, registry, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
    }

    // 【補足】Workspace に結び付いていない（unbound）ACTIVE な Session で、Harness が添付に対応していれば true を広告する。
    @Test
    void unboundActiveSessionAdvertisesInputAttachmentsWithACapableHarness() {
        when(harness.supportsInputAttachments()).thenReturn(true);
        var admission = service.createSession("tenant", "unbound-capable", "qwen-code", null, null, null,
                List.of(new InputBlock("input_text", "hello")));
        var summary = service.getWebShellSession("tenant", null, admission.sessionId());
        assertThat(summary.capabilities().inputAttachments()).isTrue();
    }

    // 【補足】Harness が添付非対応（mock の既定値 false）なら広告しない。
    @Test
    void unboundSessionWithoutHarnessSupportDoesNotAdvertiseInputAttachments() {
        var admission = service.createSession("tenant", "unbound-unsupported", "qwen-code", null, null, null,
                List.of(new InputBlock("input_text", "hello")));
        var summary = service.getWebShellSession("tenant", null, admission.sessionId());
        assertThat(summary.capabilities().inputAttachments()).isFalse();
    }

    // 【補足】Session を SQL で直接 CLOSED にすると、Harness が対応していても広告しない（ACTIVE のときだけ）。
    @Test
    void unboundClosedSessionDoesNotAdvertiseInputAttachments() {
        when(harness.supportsInputAttachments()).thenReturn(true);
        var admission = service.createSession("tenant", "unbound-closed", "qwen-code", null, null, null,
                List.of(new InputBlock("input_text", "hello")));
        // CLOSED keeps deletedAt null, so only the ACTIVE conjunct can refuse;
        // a DELETED row would pass for the wrong reason (visible is false).
        // CLOSED なら deletedAt は null のままで、拒否できるのは ACTIVE の条件だけである。DELETED
        // 行を使うと visible が false という別の理由で検査が通ってしまう。
        jdbc.update("UPDATE ma_session SET status = 'CLOSED' WHERE tenant_id = ? AND session_id = ?",
                "tenant", admission.sessionId());
        var summary = service.getWebShellSession("tenant", null, admission.sessionId());
        assertThat(summary.capabilities().inputAttachments()).isFalse();
    }

    // 【補足】テキスト・Markdown ファイル・PNG 画像の 3 ブロックで Session を作り、次を順に確認する:
    //   1. 保存形式: input_file は resource（URI は managed-input:/// + URL エンコードしたファイル名）、
    //      input_image は image に変換され、非 ASCII（中国語）や改行を含む本文もそのまま保存される
    //   2. 同じ冪等キー・同じ内容で再送すると replayed=true で同じ turnId が返る
    //   3. materializeNextBatch（保存済みターンを公開用アイテムに展開する処理）後の一覧で、添付は
    //      attributes.inputAttachments に元の入力どおり入り、本文（content）はテキスト部分だけになる
    //   4. 同じ冪等キーでファイル内容だけ変えると idempotency_conflict で拒否される
    @Test
    void persistsTheCompleteInputAndProjectsTheSameAttachmentsAfterARead() {
        var blocks = List.of(new InputBlock("input_text", "Review"),
                new InputBlock("input_file", "你好\ncontents", "text/markdown", null, "notes 1.md"),
                new InputBlock("input_image", null, "image/png", PNG, null));
        var admission = service.createSession("tenant", "create", "qwen-code", null, null, null, blocks);
        var input = store.findTurn("tenant", admission.sessionId(), admission.turnId()).orElseThrow().input();
        assertThat(input).containsExactly(Map.of("type", "text", "text", "Review"),
                Map.of("type", "resource", "resource", Map.of("uri", "managed-input:///notes%201.md",
                        "mimeType", "text/markdown", "text", "你好\ncontents")),
                Map.of("type", "image", "data", PNG, "mimeType", "image/png"));
        var replay = service.createSession("tenant", "create", "qwen-code", null, null, null, blocks);
        assertThat(replay.replayed()).isTrue();
        assertThat(replay.turnId()).isEqualTo(admission.turnId());
        store.materializeNextBatch("tenant", admission.sessionId(), 100);
        var items = service.listPublicItems("tenant", null, admission.sessionId(), 0, 100).data();
        assertThat(items).singleElement().satisfies(item -> {
            assertThat(item.attributes().get("inputAttachments")).isEqualTo(input);
            assertThat(item.content()).singleElement().satisfies(part -> assertThat(part.text()).isEqualTo("Review"));
        });
        assertThatThrownBy(() -> service.createSession("tenant", "create", "qwen-code", null, null, null,
                List.of(new InputBlock("input_file", "different contents", "text/markdown", null, "notes 1.md"))))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("idempotency_conflict"));
    }

    // 【補足】スクリーンショット程度の 5MiB 画像（先頭だけ PNG シグネチャ、残りは 0）が受け付けられ、
    // 再送・保存・公開表示のどこでもバイト列が欠けずに保たれることを確認する（大きな入力が途中で切り詰められないこと）。
    @Test
    void admitsAScreenshotSizedImageAndPreservesItsBytesOnReplayAndProjection() {
        byte[] bytes = new byte[5 * 1024 * 1024];
        System.arraycopy(Base64.getDecoder().decode(PNG), 0, bytes, 0, 8);
        String data = Base64.getEncoder().encodeToString(bytes);
        var blocks = List.of(new InputBlock("input_text", "Review screenshot"),
                new InputBlock("input_image", null, "image/png", data, null));
        var admission = service.createSession("tenant", "large-image", "qwen-code", null, null, null, blocks);
        var replay = service.createSession("tenant", "large-image", "qwen-code", null, null, null, blocks);
        assertThat(replay.replayed()).isTrue();
        assertThat(replay.turnId()).isEqualTo(admission.turnId());
        assertThat(store.findTurn("tenant", admission.sessionId(), admission.turnId()).orElseThrow().input().get(1))
                .isEqualTo(Map.of("type", "image", "data", data, "mimeType", "image/png"));
        store.materializeNextBatch("tenant", admission.sessionId(), 100);
        assertThat(service.listPublicItems("tenant", null, admission.sessionId(), 0, 100).data())
                .singleElement().satisfies(item -> assertThat(item.attributes().get("inputAttachments"))
                        .isEqualTo(store.findTurn("tenant", admission.sessionId(), admission.turnId()).orElseThrow().input()));
    }

    // 【補足】PNG 以外の画像形式（JPEG・GIF87a・GIF89a）も扱えることを確認する。@MethodSource で下の
    // additionalImageFormats() からパラメータを受け取る。"image/jpg" は正規名 "image/jpeg" に正規化して保存され、
    // 正規名で再送しても同じ要求として replay 扱いになる（ダイジェストが正規化後の値で計算される）。
    @ParameterizedTest
    @MethodSource("additionalImageFormats")
    void preservesAdditionalImageFormatsThroughAdmissionReplayAndProjection(String mime, String data) {
        String canonicalMime = mime.equals("image/jpg") ? "image/jpeg" : mime;
        var blocks = List.of(new InputBlock("input_image", null, mime, data, null));
        var admission = service.createSession("tenant", "image-format", "qwen-code", null, null, null, blocks);
        var expected = List.of(Map.of("type", "image", "data", data, "mimeType", canonicalMime));
        assertThat(store.findTurn("tenant", admission.sessionId(), admission.turnId()).orElseThrow().input())
                .isEqualTo(expected);
        var replay = service.createSession("tenant", "image-format", "qwen-code", null, null, null,
                List.of(new InputBlock("input_image", null, canonicalMime, data, null)));
        assertThat(replay.replayed()).isTrue();
        assertThat(replay.turnId()).isEqualTo(admission.turnId());
        store.materializeNextBatch("tenant", admission.sessionId(), 100);
        assertThat(service.listPublicItems("tenant", null, admission.sessionId(), 0, 100).data())
                .singleElement().satisfies(item -> assertThat(item.attributes().get("inputAttachments"))
                        .isEqualTo(expected));
    }

    // 【補足】パラメータ供給元: JPEG（先頭 FF D8 FF）、GIF87a、GIF89a の最小データ。
    static Stream<Arguments> additionalImageFormats() {
        return Stream.of(
                Arguments.of("image/jpg", Base64.getEncoder().encodeToString(new byte[] {(byte) 255, (byte) 216, (byte) 255})),
                Arguments.of("image/gif", "R0lGODdhAQABAIAAAAAAAP///ywAAAAAAQABAAACAkQBADs="),
                Arguments.of("image/gif", "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"));
    }

    // 【補足】テキストなしでファイルだけの入力も受け付ける。一方、"界"（UTF-8 で 3 バイト）を MAX_INPUT_BYTES / 3 個並べると、
    // 本文単体はほぼ上限ちょうどでも、エンコード後の入力全体（ファイル名や JSON 構造を含む）では上限を超えるため input_too_large になる。
    // 上限は「本文の文字数」ではなく「エンコードした入力全体のバイト数」で判定していることを確かめている。
    @Test
    void acceptsFileOnlyInputAndEnforcesTheWholeEncodedBudget() {
        var admitted = service.createSession("tenant", "file-only", "qwen-code", null, null, null,
                List.of(new InputBlock("input_file", "const x = 1;", "application/octet-stream", null, "script.ts")));
        assertThat(admitted.turnId()).isNotNull();
        assertThatThrownBy(() -> service.createSession("tenant", "too-large", "qwen-code", null, null, null,
                List.of(new InputBlock("input_file", "界".repeat(ManagedInputAttachments.MAX_INPUT_BYTES / 3),
                        "text/plain", null, "a.txt"))))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("input_too_large"));
    }

    // 【補足】下の invalidBlocks() の不正ブロックそれぞれについて、受け付け（DB 書き込み）前に例外になることを確認する。
    @ParameterizedTest
    @MethodSource("invalidBlocks")
    void refusesUnsupportedShapesBeforeAnyAdmission(InputBlock block) {
        assertThatThrownBy(() -> service.createSession("tenant", UUID.randomUUID().toString(), "qwen-code",
                null, null, null, List.of(block))).isInstanceOf(ManagedAgentException.class);
    }

    // 【補足】拒否されるべき入力の一覧（例）:
    //   - input_text に MIME 型を付ける、PDF などテキスト以外のファイル、空の本文や NUL 文字を含む本文
    //   - "../secret.txt" のようなパストラバーサル、改行（\n, \r\n）を含むファイル名
    //   - 画像データ末尾の改行、MIME 型と中身が一致しない画像（PNG データを jpeg/gif と申告）、壊れた GIF シグネチャ
    //   - bmp / heic / svg+xml など未対応の画像形式、画像ブロックにテキストを付けるなどの余計なフィールド
    static Stream<InputBlock> invalidBlocks() {
        return Stream.of(new InputBlock("input_text", "hello", "text/plain", null, null),
                new InputBlock("input_file", "%PDF", "application/pdf", null, "a.pdf"),
                new InputBlock("input_file", "x", "text/plain", null, "../secret.txt"),
                new InputBlock("input_file", "x", "text/plain", null, "a\nb.txt"),
                new InputBlock("input_file", "x", "text/plain", null, "a\nb\nc.txt"),
                new InputBlock("input_file", "x", "text/plain", null, "a\r\nb.txt"),
                new InputBlock("input_file", "x", "text/plain", null, "\n../secret.txt\n"),
                new InputBlock("input_file", "x\0y", "text/plain", null, "a.txt"),
                new InputBlock("input_file", "", "text/plain", null, "a.txt"),
                new InputBlock("input_file", "x", "text/plain", "extra", "a.txt"),
                new InputBlock("input_image", null, "image/png", PNG + "\n", null),
                new InputBlock("input_image", null, "image/jpeg", PNG, null),
                new InputBlock("input_image", null, "image/jpg", PNG, null),
                new InputBlock("input_image", null, "image/gif", PNG, null),
                new InputBlock("input_image", null, "image/gif",
                        Base64.getEncoder().encodeToString("GIF88a".getBytes(StandardCharsets.US_ASCII)), null),
                new InputBlock("input_image", null, "image/gif",
                        Base64.getEncoder().encodeToString("GIF89".getBytes(StandardCharsets.US_ASCII)), null),
                new InputBlock("input_image", null, "image/gif", "R0lGODlh\n", null),
                new InputBlock("input_image", null, "image/bmp", PNG, null),
                new InputBlock("input_image", null, "image/heic", PNG, null),
                new InputBlock("input_image", "extra", "image/png", PNG, null),
                new InputBlock("input_image", null, "image/svg+xml", PNG, null));
    }

    // 【補足】InputBlock の JSON デシリアライズ（Jackson）で、未知のフィールド（url 等）を黙って捨てずにエラーにする。
    // 黙って捨てると、クライアントは「URL 参照で添付できた」と誤解する。文字列であるべき項目に数値、null の明示も拒否する。
    @Test
    void rejectsUnknownJsonFieldsRatherThanDroppingThem() {
        assertThatThrownBy(() -> new ObjectMapper().readValue(
                "{\"type\":\"input_text\",\"text\":\"hello\",\"url\":\"file:///secret\"}", InputBlock.class))
                .hasMessageContaining("Unknown input field");
        assertThatThrownBy(() -> new ObjectMapper().readValue(
                "{\"type\":\"input_file\",\"text\":123,\"name\":\"a.txt\",\"mime_type\":\"text/plain\"}", InputBlock.class))
                .hasMessageContaining("must be strings");
        assertThatThrownBy(() -> new ObjectMapper().readValue(
                "{\"type\":\"input_text\",\"text\":\"hello\",\"name\":null}", InputBlock.class))
                .hasMessageContaining("invalid input shape");
    }
}
