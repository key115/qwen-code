package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.artifact.ManagedArtifactPolicy;
import com.alibaba.qwen.code.managedagent.contracts.persistence.EventIdentity;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ToolPublicationContract;
import com.alibaba.qwen.code.managedagent.repository.ManagedToolResultStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedToolResultStore.Artifact;
import com.alibaba.qwen.code.managedagent.repository.ManagedToolResultStore.Claim;
import com.alibaba.qwen.code.managedagent.repository.ManagedToolResultStore.Projection;
import com.alibaba.qwen.code.managedagent.repository.ManagedToolResultStore.Source;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaProjection;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaRows;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.NoSuchElementException;
import java.util.regex.Pattern;

// 【補足】このファイルの役割: ツール実行結果（tool.receipt）を、公開 API 向けの「ツール結果」記述子
// （ma_tool_result 相当の Projection）と成果物（Artifact: stdout/stderr のストリーム）へ「投影（projection）」する
// バックグラウンドワーカー。
// 全体の流れ:
// 1) JdbcManagedToolResultStore.captureEvents() がジャーナル確定時に TOOL_RESULT_PROJECTION 操作を PENDING で登録する。
// 2) 本クラスの tick() が Spring の @Scheduled で定期実行され、store.claim() で 1 件ずつ処理権（リース）を取る。
// 3) project() → resolve() で、出力キャプチャ（ma_output_capture）・ターン（ma_turn）・受領（receipt）・
//    マニフェストの整合性を多数の require() で検証し、公開してよい成果物とプレビューを組み立てる。
// 4) 成功なら store.complete()、問題があれば状態（UNSUPPORTED / QUARANTINED / RETRYABLE / SUPPRESSED）付きで store.fail()。
// 関連: JdbcManagedToolDetailsStore も boundPreview() を流用して表示用テキストの長さを制限している。
// 【補足】Java の @Component は Spring の DI コンテナに登録される Bean。コンストラクタ引数は自動で注入される。
@Component
public class ManagedToolResultProjector {
    private static final Logger LOG = LoggerFactory.getLogger(ManagedToolResultProjector.class);
    private static final ObjectMapper JSON = new ObjectMapper();
    // 【補足】ANSI エスケープシーケンス（端末の色付け・カーソル移動など）にマッチする正規表現。
    // CSI（ESC [ ...）、OSC（ESC ] ... BEL/ST）、DCS/PM/APC/SOS、単純な ESC 系列の 4 種を順に表す。
    // シェル出力をプレビューとして API で返すときに、端末制御コードが混ざらないよう除去するために使う。
    private static final Pattern ANSI = Pattern.compile(
            "(?:\\x1B\\[|\\x9B)[0-?]*[ -/]*[@-~]"
                    + "|(?:\\x1B\\]|\\x9D)[^\\x07\\x1B\\x9C]*(?:\\x07|\\x1B\\\\|\\x9C|$)"
                    + "|(?:\\x1B[P^_X]|[\\x90\\x98\\x9E\\x9F])[^\\x1B\\x9C]*(?:\\x1B\\\\|\\x9C|$)"
                    + "|\\x1B[ -/]*[0-~]");
    // 【補足】改行（\n）とタブ（\t）以外の制御文字（Unicode カテゴリ Cc）にマッチする。プレビューの無害化用。
    private static final Pattern CONTROLS = Pattern.compile("[\\p{Cc}&&[^\\n\\t]]");
    private final JdbcManagedToolResultStore store;
    private final JdbcTemplate jdbc;
    // 【補足】ObjectProvider は「Bean が存在しないかもしれない」依存を遅延取得する Spring の仕組み。
    // ToolPublicationDataStore（オブジェクトストレージ上の公開データ読み取り）が未構成の環境でも起動できるようにしている。
    private final ObjectProvider<ToolPublicationDataStore> publications;
    private final ToolPublicationArtifactReader reader;
    private final ManagedArtifactPolicy policy;
    private final ManagedAgentSettings properties;

    public ManagedToolResultProjector(JdbcManagedToolResultStore store, @Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
            ObjectProvider<ToolPublicationDataStore> publications, ToolPublicationArtifactReader reader,
            ManagedArtifactPolicy policy, ManagedAgentSettings properties) {
        this.store = store;
        this.jdbc = jdbc;
        this.publications = publications;
        this.reader = reader;
        this.policy = policy;
        this.properties = properties;
    }

    // 【補足】定期実行のエントリーポイント。前回の実行完了から projection-interval ミリ秒（既定 1000ms）後に再実行される
    // （fixedDelay なので実行が重なることはない）。成果物機能が無効なら何もしない。
    // 1 回の tick で最大 8 件まで claim → project し、処理待ちが無くなれば早めに終了する。
    // 例外は WARN ログだけにして握りつぶす。リースは期限切れで再び処理対象に戻るため、次の tick で自然に再試行される。
    @Scheduled(scheduler = "managedArtifactScheduler",
            fixedDelayString = "${qwen.managed-agent.artifacts.projection-interval:1000}")
    public void tick() {
        if (!properties.getArtifacts().isEnabled()) {
            return;
        }
        try {
            for (int index = 0; index < 8; index++) {
                var claim = store.claim();
                if (claim.isEmpty()) {
                    return;
                }
                project(claim.get());
            }
        } catch (RuntimeException error) {
            // Sibling collectors' shape: a held tenant guard refuses the claim (503) and the
            // claim lapses back to due, so the next tick retries instead of an ERROR per pass.
            // 他のコレクターと同じく、テナントガードが保持されていれば取得を 503 で拒否し、期限が切れると
            // 再び実行予定に戻す。毎回 ERROR にすることなく、次の巡回で再試行する。
            LOG.warn("Managed tool result projection will retry: {}", error.getClass().getSimpleName());
        }
    }

    // 【補足】1 件の Claim（処理権を取得した投影作業）を処理する。
    // 手順:
    // 1) admitsLegacyProjection() でリースがまだ自分のものか（世代番号が一致するか）を確認。他者に奪われていれば何もしない。
    // 2) 公開データストアがあればセッション単位の読み取りリース（ReadLease）を取る（try-with-resources で必ず解放）。
    // 3) セッションが削除中/削除済みなら SUPPRESSED（公開しない）で終了。
    // 4) guard（セッションがまだ生きているかの確認処理）を用意し、resolve() で投影結果を組み立てる。
    // 5) 結果に応じて complete() / fail() を呼ぶ。例外の種類で失敗状態を振り分ける:
    //    - NoSuchElementException: 公開ターンとの対応が見つからない → UNSUPPORTED（再試行しても直らない）
    //    - IllegalArgumentException: require() による整合性違反 → QUARANTINED（隔離。データ不整合の疑い）
    //    - その他の RuntimeException / IOException: 一時的な障害とみなし RETRYABLE（後で再試行）
    public void project(Claim claim) {
        if (!store.admitsLegacyProjection(claim)) {
            return;
        }
        var data = publications.getIfAvailable();
        try (var lease = data == null ? null : data.readLease(claim.source().sessionKey())) {
            var statuses = jdbc.query("SELECT status FROM ma_session WHERE tenant_id = ? AND session_id = ?",
                    (row, index) -> row.getString(1), claim.source().tenantId(), claim.source().sessionId());
            if (statuses.stream().anyMatch(status -> List.of("DELETING", "DELETED").contains(status))) {
                store.fail(claim, "SUPPRESSED", "session_unavailable");
                return;
            }
            // 【補足】guard は読み取りの途中で何度も呼ぶ「セッションがまだ有効か」のチェック。
            // リースがあればリース自身の check()、無ければ DB を直接見る requireLive() を使う。
            // 長い読み取り中にセッションが削除された場合に、古いデータを公開してしまうのを防ぐ。
            Runnable guard = lease == null ? () -> ToolPublicationRetentionStore.requireLive(jdbc,
                    claim.source().tenantId(), claim.source().sessionId()) : lease::check;
            Projection projection = resolve(claim.source(), lease, guard);
            if (projection == null) {
                store.fail(claim, "UNSUPPORTED", "unsupported_receipt_producer");
            } else {
                if (lease != null) {
                    lease.check();
                }
                store.complete(claim, projection, policy.version());
            }
        } catch (NoSuchElementException error) {
            fail(claim, "UNSUPPORTED", "public_turn_mapping_missing", error);
        } catch (IllegalArgumentException error) {
            fail(claim, "QUARANTINED", "tool_result_source_invalid", error);
        } catch (RuntimeException | IOException error) {
            fail(claim, "RETRYABLE", "tool_result_source_unavailable", error);
        }
    }

    private void fail(Claim claim, String state, String code, Exception error) {
        LOG.warn("Managed tool result projection failed result={} code={} cause={}",
                claim.source().id(), code, error.getClass().getSimpleName());
        store.fail(claim, state, code);
    }

    // 【補足】投影の本体。受領（Source）と DB・ストレージ上の記録を突き合わせ、公開用の Projection を組み立てる。
    // 戻り値 null は「対応する出力キャプチャが無い = この投影方式では扱えない受領」を意味し、呼び出し側で UNSUPPORTED になる。
    // 大まかな手順:
    // 1) ma_output_capture から実行呼び出し ID に対応する公開（publication）行を 1 件取得し、binding のダイジェストと内容を照合。
    // 2) ma_turn から公開ターン ID（turn_id）を引き、イベント上のアイテム ID（itemId）を算出。
    // 3) 結果（outcome）を読む。未実行（NOT_STARTED）ならインラインで DB に保存された outcome、
    //    それ以外はストレージ上の outcome と終端エンベロープを読み、ハッシュで一致を検証。
    // 4) envelope / capture / manifest の整合性を検証（committed なら manifest 必須など）。
    // 5) ポリシーが原本公開を許し、隔離されていなければ stdout/stderr ごとに Artifact 記述子を作る。
    // 6) ポリシーがプレビューを許せば、先頭最大 8KB を読み、ANSI・制御文字を除去して 200 行に切り詰めて付与。
    // 7) 記述子が 15KB を超えたらプレビューを外して返す（イベントサイズの上限対策）。
    private Projection resolve(Source source, ToolPublicationRetentionStore.ReadLease lease, Runnable guard) throws IOException {
        guard.run();
        store.verifySource(source);
        var candidates = jdbc.query("SELECT " + ManagedSchemaProjection.OUTPUT_CAPTURE.columns("p") + ", CASE WHEN is_quarantined THEN 1 ELSE 0 END AS quarantine_mark FROM ma_output_capture p WHERE scope_ref = ? AND tenant_id = ?"
                        + " AND workspace_id = ? AND session_id = ? AND execution_call_id = ?",
                (schemaRow, schemaIndex) -> ManagedSchemaRows.read(schemaRow),
                ToolPublicationDataStore.scope(source.sessionKey()),
                source.tenantId(), source.workspaceId(), source.sessionId(),
                source.executionCallId());
        if (candidates.isEmpty()) {
            return null;
        }
        require(candidates.size() == 1, "Publication source is ambiguous");
        require(source.outcomeRef().isObject() && source.resources().isArray()
                        && "managed-tool-outcome".equals(source.outcomeRef().path("kind").asText())
                        && source.outcomeRef().path("schemaVersion").asInt(-1) == 1, "Receipt references are invalid");
        var publication = candidates.getFirst();
        String publicationId = (String) publication.get("publication_id");
        JsonNode binding = JdbcManagedToolResultStore.parse((String) publication.get("binding_json"));
        require(ToolPublicationContract.bindingDigest(binding).equals(publication.get("binding_digest"))
                        && binding.path("sessionKey").equals(source.sessionKey())
                        && source.executionCallId().equals(binding.path("executionCallId").asText())
                        && publicationId.equals(binding.path("publicationId").asText()), "Publication binding changed");
        var turns = jdbc.query("SELECT t.tenant_id, t.session_id, t.prompt_id, t.turn_id, s.workspace_id FROM ma_turn t"
                        + " JOIN ma_session s ON s.tenant_id = t.tenant_id AND s.session_id = t.session_id"
                        + " WHERE t.tenant_id = ? AND t.session_id = ? AND t.prompt_id = ?",
                (schemaRow, schemaIndex) -> ManagedSchemaRows.read(schemaRow),
                source.tenantId(), source.sessionId(), binding.path("turnId").asText());
        if (turns.isEmpty()) {
            throw new NoSuchElementException("Public Turn mapping is missing");
        }
        require(turns.size() == 1 && source.tenantId().equals(turns.getFirst().get("tenant_id"))
                        && source.sessionId().equals(turns.getFirst().get("session_id"))
                        && binding.path("turnId").asText().equals(turns.getFirst().get("prompt_id"))
                        && source.workspaceId().equals(turns.getFirst().get("workspace_id")),
                "Public Turn mapping conflicts");
        String turnId = (String) turns.getFirst().get("turn_id");
        String itemId = EventIdentity.toolItemId(turnId, source.receiptSequence(),
                Map.of("toolCallId", binding.path("modelCallId").asText()));
        // 【補足】NOT_STARTED = ツールが実行される前にブロックされた（例: 権限拒否）ケース。出力キャプチャは存在しない。
        boolean notStarted = "NOT_STARTED".equals(publication.get("state"));
        boolean quarantined = number(publication.get("quarantine_mark")) != 0;
        ToolPublicationDataStore data = publications.getIfAvailable();
        JsonNode outcome;
        if (notStarted) {
            guard.run();
            outcome = inlineOutcome(source);
            guard.run();
        } else {
            require("REFERENCED".equals(publication.get("producer_phase"))
                            && source.outcomeRef().path("resourceId").asText().equals(publication.get("admission_resource_id"))
                            && number(publication.get("receipt_sequence")) == source.receiptSequence()
                            && number(publication.get("receipt_revision")) == source.journalRevision(),
                    "Publication has no original committed receipt");
            if (data == null) {
                throw new IllegalStateException("Publication reader is unavailable");
            }
            outcome = exact(data, source, publicationId, source.outcomeRef(), lease, guard);
            JsonNode terminal = ToolPublicationContract.readJson(data.readResource(source.sessionKey(), publicationId,
                    (String) publication.get("terminal_resource_id"), lease, guard));
            require(terminal.equals(outcome.path("envelope")), "Original terminal envelope changed");
        }
        require(outcome.path("schemaVersion").asInt(-1) == 1, "Outcome version is invalid");
        JsonNode envelope = ToolPublicationContract.parseToolResult("result",
                outcome.path("envelope").toString().getBytes(StandardCharsets.UTF_8), 2 * 1024 * 1024);
        JsonNode capture = envelope.path("capture");
        JsonNode manifestRef = outcome.path("manifestRef");
        String decision = outcome.path("decision").asText();
        String execution = envelope.path("executionStatus").asText();
        JsonNode manifest = null;
        if (notStarted) {
            require("not_started".equals(execution) && capture.isNull() && manifestRef.isNull()
                            && source.resultRef().isNull() && source.resources().isEmpty() && "blocked".equals(decision),
                    "Not-started receipt conflicts");
        } else {
            require(capture.isObject() && capture.path("manifest").equals(manifestRef)
                            && ("complete".equals(capture.path("captureStatus").asText()) ? "committed" : "blocked")
                            .equals(decision)
                            && ("committed".equals(decision) ? manifestRef.equals(source.resultRef()) : source.resultRef().isNull())
                            && (manifestRef.isNull() ? source.resources().isEmpty()
                            : source.resources().size() == 1 && manifestRef.equals(source.resources().get(0))),
                    "Recorded delivery decision conflicts");
            if (!manifestRef.isNull()) {
                require("managed-tool-result-manifest".equals(manifestRef.path("kind").asText()),
                        "Manifest kind conflicts");
                manifest = exact(data, source, publicationId, manifestRef, lease, guard);
                validateManifest(source, binding, envelope, manifest);
            } else {
                String status = capture.path("captureStatus").asText();
                require("unavailable".equals(status) || "detached".equals(status),
                        "Capture manifest is missing");
            }
        }
        String policyVersion = policy.version();
        boolean publish = !quarantined
                && policy.publishOriginal(source.tenantId(), source.workspaceId(), source.sessionId());
        long createdAt = System.currentTimeMillis();
        List<Artifact> artifacts = new ArrayList<>();
        Map<String, ToolPublicationDataStore.VerifiedStream> verified = new HashMap<>();
        if (publish && "committed".equals(decision)) {
            require(manifest != null, "Committed capture has no manifest");
            for (JsonNode stream : manifest.path("contents")) {
                String streamId = stream.path("streamId").asText();
                require("sealed".equals(stream.path("state").asText())
                                && List.of("stdout", "stderr").contains(streamId)
                                && streamId.equals(stream.path("role").asText()), "Unsupported public stream");
                String id = ManagedToolResultStore.identity("artifact", "1", source.id(),
                        manifestRef.path("digest").asText(), streamId, policyVersion);
                ObjectNode descriptor = JSON.createObjectNode().put("object", "agent.artifact")
                        .put("id", id).put("session_id", source.sessionId())
                        .put("result_id", source.id()).put("revision", stream.path("digest").asText())
                        .put("stream_role", streamId).put("byte_length", stream.path("byteLength").asLong())
                        .put("sha256", stream.path("digest").asText()).put("media_type", "application/octet-stream")
                        .put("availability", "available").put("created_at", createdAt);
                Artifact artifact = new Artifact(descriptor, source, publicationId, binding, manifestRef, streamId, 0);
                verified.put(id, reader.verified(artifact, lease, guard));
                artifacts.add(artifact);
            }
        }
        ObjectNode descriptor = JSON.createObjectNode().put("id", source.id()).put("session_id", source.sessionId())
                .put("turn_id", turnId).put("item_id", itemId).put("projection_revision", 1)
                .put("execution_status", execution).put("delivery_status", decision);
        descriptor.set("upstream_truncated", manifest == null ? JSON.nullNode() : manifest.path("upstreamTruncated"));
        if (notStarted) {
            descriptor.putNull("capture_status").putNull("capture_scope");
        } else {
            descriptor.put("capture_status", capture.path("captureStatus").asText())
                    .put("capture_scope", binding.path("captureScope").asText());
            if (capture.path("captureReason").isTextual()) {
                descriptor.put("reason_code", capture.path("captureReason").asText());
            }
        }
        var refs = descriptor.putArray("artifacts");
        artifacts.forEach(artifact -> refs.add(artifact.descriptor()));
        if (policy.publishPreview(source.tenantId(), source.workspaceId(), source.sessionId()) && !artifacts.isEmpty()) {
            Artifact selected = artifacts.stream().filter(artifact -> artifact.descriptor().path("byte_length").asLong() > 0)
                    .findFirst().orElse(artifacts.getFirst());
            long size = selected.descriptor().path("byte_length").asLong();
            int length = (int) Math.min(8192, size);
            var stream = verified.get(selected.descriptor().path("id").asText());
            // 【補足】先頭 length バイトを検証付きで読むのに必要なバイト数が 1MB 以下のときだけプレビューを作る
            // （チャンク単位のハッシュ検証で大きな範囲を読む羽目になる場合はコストが高いので省略する）。
            if (stream.rangeVerificationBytes(0, length) <= 1024 * 1024) {
                byte[] bytes = reader.readRange(selected, stream, 0, length, guard);
                String text = sanitizePreview(new String(bytes, StandardCharsets.UTF_8));
                String bounded = boundPreview(text);
                boolean truncated = size > length || bounded.length() < text.length();
                text = bounded;
                descriptor.set("preview", JSON.createObjectNode().put("text", text).put("truncated", truncated)
                        .put("stream_id", selected.streamId()).put("source_start", 0).put("source_end", length));
            }
        }
        // 【補足】記述子は公開イベントに埋め込まれるため、15KB を超える場合はプレビューを削ってサイズを抑える。
        if (descriptor.toString().getBytes(StandardCharsets.UTF_8).length > 15 * 1024) {
            descriptor.remove("preview");
        }
        return new Projection(descriptor, publicationId, binding, manifestRef, List.copyOf(artifacts), policyVersion);
    }

    // 【補足】ANSI エスケープを除去した後、改行・タブ以外の制御文字を除去する（プレビュー表示の安全化）。
    static String sanitizePreview(String text) {
        return CONTROLS.matcher(ANSI.matcher(text).replaceAll("")).replaceAll("");
    }

    static String boundPreview(String text) {
        return boundPreview(text, 8192, 200);
    }

    // 【補足】UTF-8 換算で byteLimit バイト以内、かつ lineLimit 行以内に収まる先頭部分を返す。
    // Java の String は UTF-16 なので、コードポイントごとに UTF-8 のバイト数（1〜4）を計算して数えている。
    // サロゲートペアの途中で切らないよう Character.charCount() で進める。
    // 例: boundPreview("a\nb\nc", 8192, 2) → "a\nb"（2 行目の終わりの改行で停止）。
    static String boundPreview(String text, int byteLimit, int lineLimit) {
        int bytes = 0;
        int lines = 1;
        int end = 0;
        while (end < text.length()) {
            int point = text.codePointAt(end);
            int count = point <= 0x7f ? 1 : point <= 0x7ff ? 2 : point <= 0xffff ? 3 : 4;
            if (bytes + count > byteLimit || point == '\n' && lines == lineLimit) {
                break;
            }
            bytes += count;
            if (point == '\n') {
                lines++;
            }
            end += Character.charCount(point);
        }
        return text.substring(0, end);
    }

    // 【補足】未実行（NOT_STARTED）の場合、outcome は ma_resource に MYSQL_INLINE として直接保存されている。
    // その行を読み、受領が参照するサイズ・ダイジェストと一致するか検証して JSON として返す。
    private JsonNode inlineOutcome(Source source) {
        var rows = jdbc.query("SELECT kind, schema_version, byte_length, sha256, inline_bytes, storage_kind, state"
                        + " FROM ma_resource WHERE tenant_id = ? AND session_id = ? AND resource_id = ?"
                        + " AND workspace_id = ? AND deletion_operation_ref IS NULL",
                (schemaRow, schemaIndex) -> ManagedSchemaRows.read(schemaRow),
                source.tenantId(), source.sessionId(), source.outcomeRef().path("resourceId").asText(),
                source.workspaceId());
        require(rows.size() == 1, "Not-started outcome is missing");
        var row = rows.getFirst();
        require("MYSQL_INLINE".equals(row.get("storage_kind")) && "REFERENCED".equals(row.get("state"))
                        && "managed-tool-outcome".equals(row.get("kind")) && number(row.get("schema_version")) == 1,
                "Not-started outcome is not retained inline");
        byte[] bytes = (byte[]) row.get("inline_bytes");
        return verifyBytes(source.outcomeRef(), bytes);
    }

    // 【補足】参照（ref）が指すリソースを公開データストアから読み、サイズと SHA-256 が参照どおりか検証してから JSON にする。
    private static JsonNode exact(ToolPublicationDataStore data, Source source, String publication, JsonNode ref, ToolPublicationRetentionStore.ReadLease lease, Runnable guard) {
        return verifyBytes(ref, data.readResource(source.sessionKey(), publication, ref.path("resourceId").asText(), lease, guard));
    }

    private static JsonNode verifyBytes(JsonNode ref, byte[] bytes) {
        require(bytes != null && bytes.length == ref.path("byteLength").asLong(-1)
                        && ToolPublicationContract.sha256(bytes).equals(ref.path("digest").asText()),
                "Result resource digest changed");
        return ToolPublicationContract.readJson(bytes);
    }

    // 【補足】キャプチャのマニフェストが、受領・binding・エンベロープと同じ実行を指しているかを項目ごとに照合する。
    // 一つでも食い違えば require() が IllegalArgumentException を投げ、投影は QUARANTINED になる。
    private static void validateManifest(Source source, JsonNode binding, JsonNode envelope, JsonNode manifest) {
        ToolPublicationContract.parseToolResult("manifest", manifest.toString().getBytes(StandardCharsets.UTF_8), 64 * 1024);
        require(source.tenantId().equals(manifest.path("tenantId").asText())
                        && source.sessionId().equals(manifest.path("sessionId").asText())
                        && source.executionCallId().equals(manifest.path("executionCallId").asText())
                        && binding.path("turnId").equals(manifest.path("turnId"))
                        && binding.path("reference").path("callId").equals(manifest.path("callId"))
                        && binding.path("reference").path("argsDigest").equals(manifest.path("invocationDigest"))
                        && binding.path("bindingGeneration").equals(manifest.path("bindingGeneration"))
                        && binding.path("captureId").equals(manifest.path("captureId"))
                        && binding.path("revision").equals(manifest.path("revision"))
                        && envelope.path("executionStatus").equals(manifest.path("executionStatus"))
                        && envelope.path("capture").path("captureStatus").equals(manifest.path("captureStatus"))
                        && envelope.path("capture").path("captureReason").equals(manifest.path("captureReason"))
                        && "process_pipes".equals(manifest.path("captureScope").asText())
                        && "complete_required".equals(manifest.path("capturePolicy").asText()),
                "Manifest identity or capture facts conflict");
    }

    // 【補足】JDBC の数値列は型（Integer/Long/BigInteger 等）が環境で揺れるため Number として受けて long に揃える。数値でなければ -1。
    // `value instanceof Number number` は Java 16 以降のパターンマッチング（型チェックと変数束縛を同時に行う）。
    private static long number(Object value) {
        return value instanceof Number number ? number.longValue() : -1;
    }

    private static void require(boolean valid, String message) {
        JdbcManagedToolResultStore.require(valid, message);
    }
}
