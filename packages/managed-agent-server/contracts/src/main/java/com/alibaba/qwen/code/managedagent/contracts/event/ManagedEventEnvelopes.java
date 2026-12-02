package com.alibaba.qwen.code.managedagent.contracts.event;

import com.alibaba.qwen.code.managedagent.model.StoreModels.EventRecord;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.JsonNodeFactory;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.apache.commons.codec.digest.DigestUtils;

import java.math.BigDecimal;
import java.math.MathContext;
import java.math.RoundingMode;
import java.nio.charset.StandardCharsets;
import java.text.Normalizer;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.Set;
import java.util.regex.Pattern;

/**
 * Java mirror of the frozen managed-event-envelope/1 contract (TypeScript:
 * packages/core/src/managed-runtime/managed-event-envelope.ts). Every rule
 * here mirrors the TypeScript side byte-for-byte — canonical JSON, the
 * SHA-256 digest, the validation bounds — and the fixture consumer test
 * proves it against the frozen fixtures. The journal transport (MQ2b) derives
 * {@code authoritative_journal} envelopes through it, the public-event
 * transport (MQ2c) {@code public_event} envelopes, and the transport
 * consumers parse both.
 *
 * 日本語
 * 固定済みの managed-event-envelope/1 契約の Java 実装（TypeScript
 * 版は packages/core/src/managed-runtime/managed-event-envelope.ts）。
 * 正規化 JSON、SHA-256 ダイジェスト、検証の上限を含むすべての規則で TypeScript
 * 版とバイト単位の一致を保ち、固定済みフィクスチャを読むテストでその一致を検証する。ジャーナル配信（MQ2b）は
 * {@code authoritative_journal}、公開イベント配信（MQ2c）は
 * {@code public_event} のエンベロープをこの実装で生成し、利用側は両方を解析する。
 */
public final class ManagedEventEnvelopes {
    public static final int FORMAT_VERSION = 1;
    public static final String STREAM_AUTHORITATIVE_JOURNAL =
            "authoritative_journal";
    public static final String STREAM_PUBLIC_EVENT = "public_event";
    // Ordered (the failure message joins it), as the TypeScript constant.
    //
    // 日本語
    // TypeScript の定数と同じ順序で並べる。エラーメッセージではこの順序で連結する。
    public static final List<String> STREAMS = List.of(
            STREAM_AUTHORITATIVE_JOURNAL, STREAM_PUBLIC_EVENT);
    public static final int MAX_ID_BYTES = 512;
    // A public kind is the public event type: managed_agent_event.event_type
    // and the public API both cap it at 128, and the grammar is ASCII.
    //
    // 日本語
    // 公開イベントの kind は公開のイベントタイプである。managed_agent_event.event_type と
    // 公開 API のどちらも上限を 128 とし、文字の規則は ASCII に限定する。
    public static final int MAX_PUBLIC_KIND_BYTES = 128;
    public static final Pattern PUBLIC_KIND = Pattern.compile(
            "^[a-z][a-z0-9_]*(\\.[a-z][a-z0-9_]*)*$");
    public static final long MAX_TIME_MS = 8640000000000000L;
    // MANAGED_SESSION_LIMITS.maxJsonDepth: the digest refuses a value nested
    // deeper, counting from the top-level list at depth 0.
    //
    // 日本語
    // MANAGED_SESSION_LIMITS.maxJsonDepth に合わせ、
    // 最上位のリストを深さ 0 として数え、これを超える階層の値はダイジェスト計算で拒否する。
    public static final int MAX_JSON_DEPTH = 64;
    // Number.MAX_SAFE_INTEGER - 1: the schema's sequence ceiling (the TypeScript
    // assert rejects exactly MAX_SAFE_INTEGER as "cannot advance").
    //
    // 日本語
    // スキーマのシーケンス上限は Number.MAX_SAFE_INTEGER - 1。TypeScript の
    // 検査では MAX_SAFE_INTEGER そのものは「cannot advance」として拒否する。
    public static final long MAX_SEQUENCE = 9007199254740990L;
    private static final Pattern DIGEST = Pattern.compile("[0-9a-f]{64}");

    public static final String KIND_WAKE_REQUESTED = "wake.requested";
    // Ordered (the failure message joins it) — the journal vocabulary
    // in fixture order.
    //
    // 日本語
    // フィクスチャの順でジャーナルの値を列挙する。
    // 失敗メッセージでこの順に連結するため、順序を保つ。
    public static final List<String> KINDS = List.of(
            "input.accepted", KIND_WAKE_REQUESTED, "activation.changed",
            "model.attempt", "message.committed", "tool.intent",
            "action.changed", "tool.receipt", "tool.measured", "checkpoint.committed",
            "context.compacted", "cancel.requested", "turn.settled",
            "config.bound", "lifecycle.changed", "domain.committed",
            "message.delta", "message.retracted", "operation.replayed",
            "hosted.batch.planned", "hosted.cleanup");

    public static final Set<String> FORBIDDEN_FIELDS = Set.of(
            "absolutePath", "localPath", "pid", "pod", "runtimeBindingId",
            "runtimeEndpoint", "secretHandle", "sidecar");

    private static final List<String> ENVELOPE_KEYS = List.of(
            "v", "sessionId", "tenantId", "workspaceId", "stream", "sequence",
            "eventId", "kind", "occurredAt", "payloadRef");

    // The nine fields of a public event row a public_event envelope binds.
    //
    // 日本語
    // public_event エンベロープが結び付ける公開イベントレコードの 9 フィールド。
    private static final List<String> PUBLIC_EVENT_ROW_KEYS = List.of(
            "tenantId", "sessionId", "sequence", "eventId", "turnId", "type",
            "data", "terminal", "createdAt");

    private ManagedEventEnvelopes() {
    }

    /** The envelope of one committed event, derived from its row. （コミット済みイベント 1 件のレコードから生成したエンベロープ。） */
    public static ManagedEventEnvelope from(JsonNode event) {
        JsonNode key = event.required("sessionKey");
        return new ManagedEventEnvelope(
                FORMAT_VERSION,
                key.required("sessionId").asText(),
                key.required("tenantId").asText(),
                key.required("workspaceId").asText(),
                STREAM_AUTHORITATIVE_JOURNAL,
                event.required("sequence").asLong(),
                event.required("eventId").asText(),
                event.required("kind").asText(),
                event.required("occurredAt").asLong(),
                new ManagedEventEnvelope.PayloadRef(digest(event)));
    }

    /**
     * The public event row a {@code public_event} envelope binds, as the
     * committed {@link EventRecord} carries it. {@code data} goes through the
     * store's own mapper, so the tree is the one the store wrote as
     * data_json and a receiver reading the row back recomputes the same
     * digest.
     *
     * 日本語
     * コミット済みの {@link EventRecord} が保持する、{@code public_event} エンベロープの
     * 対象の公開イベントレコード。{@code data} はストア自身のマッパーを通す。こうして得たツリーはストアが
     * data_json として書き込んだものと同じになり、受信側は保存済みレコードから同じダイジェストを再計算できる。
     */
    public static ObjectNode publicEventRow(EventRecord event,
            ObjectMapper mapper) {
        ObjectNode row = JsonNodeFactory.instance.objectNode();
        row.put("tenantId", event.tenantId());
        row.put("sessionId", event.sessionId());
        row.put("sequence", event.sequence());
        row.put("eventId", event.eventId());
        if (event.turnId() == null) {
            row.putNull("turnId");
        } else {
            row.put("turnId", event.turnId());
        }
        row.put("type", event.type());
        row.set("data", mapper.valueToTree(event.data()));
        row.put("terminal", event.terminal());
        row.put("createdAt", event.createdAt());
        return row;
    }

    /**
     * The envelope of one committed public event row, mirroring
     * managedEventEnvelopeFromPublicEvent: the row carries no workspace, so
     * the Session's binding is passed alongside it, and the digest is SHA-256
     * over the canonical JSON of the one-element list {@code [row]}.
     *
     * 日本語
     * managedEventEnvelopeFromPublicEvent と同様、コミット済み公開イベントレコード
     * 1 件のエンベロープを作る。レコードにワークスペースがないため Session の紐付けも一緒に渡し、
     * 要素が 1 つのリスト {@code [row]} の正規化 JSON から SHA-256 を計算する。
     */
    public static ManagedEventEnvelope fromPublicEventRow(JsonNode row,
            String workspaceId) {
        if (row == null || !row.isObject()) {
            fail("publicEvent must be a plain JSON object.");
        }
        requireExactKeys(row, PUBLIC_EVENT_ROW_KEYS, "publicEvent");
        long sequence = finiteInteger(row.get("sequence"),
                "publicEvent.sequence");
        if (sequence < 1) {
            fail("publicEvent.sequence must start at 1.");
        }
        if (!row.get("terminal").isBoolean()) {
            fail("publicEvent.terminal must be a boolean.");
        }
        JsonNode turnId = row.get("turnId");
        if (!turnId.isNull()) {
            stableId(turnId, "publicEvent.turnId");
        }
        String type = publicKind(row.get("type"), "publicEvent.type");
        // The row holds exactly the bound keys, so it is digested as is; it
        // sits at depth 1 inside the digested list.
        //
        // 日本語
        // レコードのキーは契約で紐付けるものと完全に一致するため、
        // そのままダイジェストを取る。対象リスト内でのレコードの深さは 1。
        requireDepth(row, 1);
        ManagedEventEnvelope candidate = new ManagedEventEnvelope(
                FORMAT_VERSION,
                stableId(row.get("sessionId"), "publicEvent.sessionId"),
                stableId(row.get("tenantId"), "publicEvent.tenantId"),
                workspaceId,
                STREAM_PUBLIC_EVENT,
                sequence,
                stableId(row.get("eventId"), "publicEvent.eventId"),
                type,
                timeMs(row.get("createdAt"), "publicEvent.createdAt"),
                new ManagedEventEnvelope.PayloadRef(digest(row)));
        // The envelope's own rules (the workspace id among them) decide last,
        // exactly as the TypeScript derivation re-parses what it built.
        //
        // 日本語
        // 最後にエンベロープ自身の規則（ワークスペース ID を含む）で判定する。
        // TypeScript が生成済みの内容を再度解析しているのと同じである。
        return parse(toTree(candidate));
    }

    /**
     * The digest of the full committed event: SHA-256 over the canonical JSON
     * of the one-element list `[event]` — the same canonical form the commit
     * marker's transaction-wide eventsDigest uses.
     *
     * 日本語
     * コミット済みイベント全体のダイジェスト。要素が 1 つのリスト `[event]` の正規化 JSON について
     * SHA-256 を取る。コミットマーカーがトランザクション単位の eventsDigest に使う正規形と同じである。
     */
    public static String digest(JsonNode event) {
        return DigestUtils.sha256Hex(canonicalJson(
                JsonNodeFactory.instance.arrayNode().add(event)));
    }

    /**
     * The receiver-side idempotence key: `(tenantId, sessionId, stream,
     * sequence)`.
     *
     * 日本語
     * 受信側で使う冪等性キーは `(tenantId, sessionId, stream, sequence)`。
     */
    public static String key(ManagedEventEnvelope envelope) {
        return envelope.tenantId() + "\n" + envelope.sessionId() + "\n"
                + envelope.stream() + "\n" + envelope.sequence();
    }

    /**
     * Redelivery-safe comparison: two parses announce the same committed event
     * when their keys are exactly equal; anything unparseable announces
     * nothing (returns false).
     *
     * 日本語
     * 再配信時にも使える比較。双方を解析して得たキーが完全に等しければ同じコミット済みイベントを
     * 通知している。どちらかを解析できなければ通知として認めず false を返す。
     */
    public static boolean isRedelivered(JsonNode delivered, JsonNode seen) {
        try {
            ManagedEventEnvelope left = parse(delivered);
            ManagedEventEnvelope right = parse(seen);
            return key(left).equals(key(right));
        } catch (IllegalArgumentException notParseable) {
            return false;
        }
    }

    /** Parse and validate an envelope, mirroring parseManagedEventEnvelope. （parseManagedEventEnvelope と同じ規則でエンベロープを解析・検証する。） */
    public static ManagedEventEnvelope parse(JsonNode value) {
        if (value == null || !value.isObject()) {
            fail("envelope must be a plain JSON object.");
        }
        // The forbidden fields are refused by name before the shape checks,
        // exactly as the TypeScript closed() helper orders it.
        //
        // 日本語
        // TypeScript の closed() ヘルパーと同じ順序で、
        // 構造の検証より先に禁止フィールドを名前で拒否する。
        value.fieldNames().forEachRemaining(name -> {
            if (FORBIDDEN_FIELDS.contains(name)) {
                fail("envelope must not carry the forbidden field \"" + name
                        + "\".");
            }
        });
        requireExactKeys(value, ENVELOPE_KEYS, "envelope");
        JsonNode v = value.get("v");
        if (v == null || !v.isNumber() || v.doubleValue() != FORMAT_VERSION) {
            fail("envelope.v must be " + FORMAT_VERSION + ".");
        }
        long sequence = finiteInteger(value.get("sequence"),
                "envelope.sequence");
        if (sequence < 1) {
            fail("envelope.sequence must start at 1.");
        }
        JsonNode payloadRef = value.get("payloadRef");
        if (payloadRef == null || !payloadRef.isObject()
                || payloadRef.size() != 1 || !payloadRef.has("digest")) {
            fail("envelope.payloadRef must have exactly the keys digest.");
        }
        String sessionId = stableId(value.get("sessionId"),
                "envelope.sessionId");
        String tenantId = stableId(value.get("tenantId"), "envelope.tenantId");
        String workspaceId = stableId(value.get("workspaceId"),
                "envelope.workspaceId");
        String stream = stream(value.get("stream"));
        String eventId = stableId(value.get("eventId"), "envelope.eventId");
        // The kind vocabulary is the stream's: the closed record vocabulary
        // on the journal, the open public type grammar on the public stream.
        //
        // 日本語
        // kind の許容値はストリームによって決まる。ジャーナルは定義済みの
        // レコード種別だけを認め、公開ストリームは公開タイプの文法に従う任意の値を認める。
        String kind = STREAM_AUTHORITATIVE_JOURNAL.equals(stream)
                ? kind(value.get("kind"))
                : publicKind(value.get("kind"), "envelope.kind");
        return new ManagedEventEnvelope(
                FORMAT_VERSION,
                sessionId,
                tenantId,
                workspaceId,
                stream,
                sequence,
                eventId,
                kind,
                timeMs(value.get("occurredAt"), "envelope.occurredAt"),
                new ManagedEventEnvelope.PayloadRef(
                        digestValue(payloadRef.get("digest"))));
    }

    /**
     * The canonical wire form of an envelope — the same canonical JSON the
     * TypeScript producer emits — so a receiver recomputes the same bytes.
     *
     * 日本語
     * エンベロープの正規化された通信形式。TypeScript のプロデューサーと同じ正規化 JSON を使い、受信側でも同じバイト列を再計算できるようにする。
     */
    public static String toJson(ManagedEventEnvelope envelope) {
        return canonicalJson(toTree(envelope));
    }

    private static ObjectNode toTree(ManagedEventEnvelope envelope) {
        ObjectNode node = JsonNodeFactory.instance.objectNode();
        node.put("v", envelope.v());
        node.put("sessionId", envelope.sessionId());
        node.put("tenantId", envelope.tenantId());
        node.put("workspaceId", envelope.workspaceId());
        node.put("stream", envelope.stream());
        node.put("sequence", envelope.sequence());
        node.put("eventId", envelope.eventId());
        node.put("kind", envelope.kind());
        node.put("occurredAt", envelope.occurredAt());
        node.putObject("payloadRef").put("digest", envelope.payloadRef().digest());
        return node;
    }

    // --- canonical JSON (mirrors canonicalManagedSessionJson) ---
    //
    // 日本語
    // --- 正規化 JSON（canonicalManagedSessionJson に準拠）---

    public static String canonicalJson(JsonNode node) {
        StringBuilder sb = new StringBuilder();
        appendCanonicalJson(sb, node);
        return sb.toString();
    }

    // One builder for the whole tree, so a nested value is never copied once
    // per enclosing container.
    //
    // 日本語
    // ツリー全体でビルダーを 1 つ使い、
    // ネストした値が外側のコンテナごとにコピーされるのを防ぐ。
    private static void appendCanonicalJson(StringBuilder sb, JsonNode node) {
        if (node == null || node.isNull()) {
            sb.append("null");
        } else if (node.isArray()) {
            sb.append('[');
            for (int i = 0; i < node.size(); i++) {
                if (i > 0) {
                    sb.append(',');
                }
                appendCanonicalJson(sb, node.get(i));
            }
            sb.append(']');
        } else if (node.isObject()) {
            List<String> names = new ArrayList<>();
            node.fieldNames().forEachRemaining(names::add);
            // JavaScript's default Array.sort compares UTF-16 code units,
            // which is exactly Java's String.compareTo on char values.
            //
            // 日本語
            // JavaScript の既定の Array.sort は UTF-16 コード単位で比較する。
            // Java の String.compareTo が char を比較する順序と一致する。
            names.sort(Comparator.naturalOrder());
            sb.append('{');
            for (int i = 0; i < names.size(); i++) {
                if (i > 0) {
                    sb.append(',');
                }
                appendJsonString(sb, names.get(i));
                sb.append(':');
                appendCanonicalJson(sb, node.get(names.get(i)));
            }
            sb.append('}');
        } else if (node.isTextual()) {
            appendJsonString(sb, node.textValue());
        } else if (node.isBoolean()) {
            sb.append(node.booleanValue() ? "true" : "false");
        } else if (node.isNumber()) {
            // JSON.stringify has only doubles: an integer above 2^53 renders
            // from its nearest double (rounding), never as exact digits, so
            // the canonical bytes match the TypeScript side.
            //
            // 日本語
            // JSON.stringify が扱う数値はすべて double である。
            // 2^53 を超える整数は正確な桁列ではなく最も近い double に
            // 丸めてから出力し、正規化後のバイト列を TypeScript 側とそろえる。
            sb.append(jsNumberToString(node.doubleValue()));
        } else {
            throw new IllegalArgumentException(
                    "unsupported JSON node type: " + node.getNodeType());
        }
    }

    /**
     * ECMAScript Number::toString (radix 10) faithfully, so the digest matches
     * the TypeScript side byte-for-byte. The thresholds are the spec's:
     * decimal form while 1e-6 ≤ |x| &lt; 1e21, exponential outside it.
     *
     * 日本語
     * ECMAScript の基数 10 の Number::toString に従い、ダイジェストを TypeScript 側と
     * バイト単位で一致させる。仕様どおり 1e-6 ≤ |x| &lt; 1e21 の範囲は通常の十進表記、それ以外は指数表記を使う。
     */
    public static String jsNumberToString(double d) {
        if (d == 0) {
            return "0";
        }
        if (!Double.isFinite(d)) {
            throw new IllegalArgumentException(
                    "non-finite number in digest input");
        }
        if (d == Math.rint(d) && Math.abs(d) < 0x1p53) {
            // A safe integer is exact and its ulp is at most 1, so no shorter
            // decimal round-trips: its own digits are the ECMAScript form.
            //
            // 日本語
            // 安全な整数は正確に表現でき、ulp は最大 1 である。
            // 元の値に戻るより短い十進表記はないため、元の桁列が ECMAScript の表記になる。
            return Long.toString((long) d);
        }
        String sign = d < 0 ? "-" : "";
        double a = Math.abs(d);
        // ECMAScript Number::toString digits: the shortest decimal that still
        // parses back to this exact double; among the shortest, the closest to
        // the exact value, then even on a tie. Double.toString is not faithful
        // on subnormals (2^-1074 → Java "4.9e-324" but ECMAScript "5e-324"), so
        // the digits are generated from the exact value, not re-read from it.
        //
        // 日本語
        // ECMAScript の Number::toString は、再解析したときに
        // 同じ double になる最短の十進表記を使う。候補が複数あれば正確な値に最も近いものを、
        // 同距離なら偶数を選ぶ。Double.toString は非正規化数で
        // 一致しない（2^-1074 は Java では "4.9e-324"、
        // ECMAScript では "5e-324"）。その出力を読み直さず、正確な値から桁を生成する。
        BigDecimal exact = new BigDecimal(a);
        String digits = null;
        int n = 0;
        for (int p = 1; p <= 17 && digits == null; p++) {
            // lo/hi are the consecutive p-digit decimals bracketing the exact
            // value; any round-tripping p-digit decimal is one of them.
            //
            // 日本語
            // lo/hi は正確な値を挟む隣り合った p 桁の十進数。
            // 再解析して元の値に戻る p 桁の十進数があるとすれば、どちらかである。
            BigDecimal lo = exact.round(new MathContext(p, RoundingMode.FLOOR));
            BigDecimal hi = exact.round(new MathContext(p, RoundingMode.CEILING));
            BigDecimal best = null;
            for (BigDecimal candidate : new BigDecimal[] {lo, hi}) {
                if (candidate.signum() <= 0 || candidate.doubleValue() != a) {
                    continue;
                }
                if (best != null) {
                    int cmp = candidate.subtract(exact).abs()
                            .compareTo(best.subtract(exact).abs());
                    boolean closer = cmp < 0;
                    boolean tieToEven = cmp == 0
                            && !candidate.unscaledValue().testBit(0)
                            && best.unscaledValue().testBit(0);
                    if (!closer && !tieToEven) {
                        continue;
                    }
                }
                best = candidate;
            }
            if (best != null) {
                BigDecimal s = best.stripTrailingZeros();
                digits = s.unscaledValue().toString();
                // n: the value is 0.d1…dk × 10^n (so 10^(n-1) ≤ |x| < 10^n).
                //
                // 日本語
                // n は値を 0.d1…dk × 10^n としたときの指数（したがって 10^(n-1) ≤ |x| < 10^n）。
                n = digits.length() - s.scale();
            }
        }
        if (digits == null) {
            throw new AssertionError("no shortest decimal for " + d);
        }
        int k = digits.length();
        StringBuilder sb = new StringBuilder(sign);
        if (k <= n && n <= 21) {
            // integral value in the plain range: digits then (n-k) zeros.
            //
            // 日本語
            // 通常の十進表記の範囲にある整数値。桁列の後ろに (n-k) 個のゼロを付ける。
            sb.append(digits);
            sb.append("0".repeat(n - k));
        } else if (n > 0 && n <= 21) {
            // decimal point inside the digits.
            //
            // 日本語
            // 桁列の途中に小数点を置く。
            sb.append(digits, 0, n).append('.').append(digits.substring(n));
        } else if (n > -6 && n <= 0) {
            // small decimal: 0.00…digits.
            //
            // 日本語
            // 小さい十進数は 0.00… に桁列を続ける。
            sb.append("0.").append("0".repeat(-n)).append(digits);
        } else {
            // exponential: d[.ddd]e±X where X = n - 1, with a sign like JS.
            //
            // 日本語
            // 指数表記は d[.ddd]e±X とし、X = n - 1。符号は JavaScript と同じ規則で付ける。
            sb.append(digits.charAt(0));
            if (k > 1) {
                sb.append('.').append(digits.substring(1));
            }
            sb.append('e').append(n - 1 > 0 ? '+' : '-')
                    .append(Math.abs(n - 1));
        }
        return sb.toString();
    }

    /** String escaping exactly as JSON.stringify (non-ASCII kept raw). （JSON.stringify と同じ方法で文字列をエスケープする。非 ASCII 文字はそのまま残す。） */
    private static void appendJsonString(StringBuilder sb, String s) {
        sb.append('"');
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            switch (c) {
                case '"':
                    sb.append("\\\"");
                    break;
                case '\\':
                    sb.append("\\\\");
                    break;
                case '\b':
                    sb.append("\\b");
                    break;
                case '\f':
                    sb.append("\\f");
                    break;
                case '\n':
                    sb.append("\\n");
                    break;
                case '\r':
                    sb.append("\\r");
                    break;
                case '\t':
                    sb.append("\\t");
                    break;
                default:
                    // JSON.stringify escapes an unpaired surrogate as a
                    // lowercase backslash-u escape; emitting it raw would
                    // become a replacement char in UTF-8 and change the digest.
                    //
                    // 日本語
                    // JSON.stringify は対応する片割れのないサロゲートを、
                    // 小文字の 16 進数を使うバックスラッシュ u の表記にエスケープする。
                    // そのまま出力すると UTF-8 への変換時に置換文字になり、ダイジェストが変わる。
                    if (c < 0x20 || isUnpairedSurrogate(s, i)) {
                        sb.append(String.format("\\u%04x", (int) c));
                    } else {
                        sb.append(c);
                    }
            }
        }
        sb.append('"');
    }

    private static boolean isUnpairedSurrogate(String s, int i) {
        char c = s.charAt(i);
        if (Character.isHighSurrogate(c)) {
            return i + 1 >= s.length()
                    || !Character.isLowSurrogate(s.charAt(i + 1));
        }
        return Character.isLowSurrogate(c)
                && (i == 0 || !Character.isHighSurrogate(s.charAt(i - 1)));
    }

    // --- per-field validation (mirrors the TypeScript asserts) ---
    //
    // 日本語
    // --- フィールド単位の検証（TypeScript の各検査に準拠）---

    /**
     * The shared safe-integer rule, on the number's VALUE, not the Jackson
     * node category: a finite, integral-valued number within the safe-integer
     * range. `1e0` and `42.0` are valid integers exactly as
     * `Number.isSafeInteger` accepts them on the TypeScript side.
     *
     * 日本語
     * 共通の安全な整数の規則は Jackson のノード種別でなく数値自体に適用する。有限で整数値を持ち、安全な整数の範囲内であることが条件。
     * TypeScript 側の `Number.isSafeInteger` と同様、`1e0` と `42.0` も有効な整数である。
     */
    private static long finiteInteger(JsonNode node, String label) {
        double value = node == null || !node.isNumber() ? Double.NaN
                : node.doubleValue();
        if (!Double.isFinite(value) || value != Math.rint(value)
                || value < 0 || value > MAX_SEQUENCE) {
            fail(label + " must be a non-negative safe integer.");
        }
        return (long) value;
    }

    private static long timeMs(JsonNode node, String label) {
        long value = finiteInteger(node, label);
        if (value > MAX_TIME_MS) {
            fail(label + " exceeds the maximum UTC Unix millisecond value.");
        }
        return value;
    }

    private static String stableId(JsonNode node, String label) {
        if (node == null || !node.isTextual() || node.textValue().isEmpty()) {
            fail(label + " must be a non-empty string.");
        }
        String id = node.textValue();
        if (id.getBytes(StandardCharsets.UTF_8).length > MAX_ID_BYTES) {
            fail(label + " exceeds " + MAX_ID_BYTES + " UTF-8 bytes.");
        }
        for (int i = 0; i < id.length(); i++) {
            char c = id.charAt(i);
            if (c < 0x20 || (c >= 0x7f && c <= 0x9f)) {
                fail(label + " must not contain control characters.");
            }
            // The TypeScript valid-UTF-8 round-trip check rejects unpaired
            // surrogates; mirror it by the pairing rule.
            //
            // 日本語
            // TypeScript の正しい UTF-8 の往復検証は対に
            // ならないサロゲートを拒否する。ここでは対の規則を検証して同じ判定にする。
            if (isUnpairedSurrogate(id, i)) {
                fail(label + " must be valid UTF-8 text.");
            }
        }
        if (!Normalizer.isNormalized(id, Normalizer.Form.NFC)) {
            fail(label + " must use NFC normalization.");
        }
        return id;
    }

    private static String stream(JsonNode node) {
        if (node == null || !node.isTextual()
                || !STREAMS.contains(node.textValue())) {
            fail("envelope.stream must be one of: " + String.join(", ", STREAMS)
                    + ".");
        }
        return node.textValue();
    }

    private static String publicKind(JsonNode node, String label) {
        if (node == null || !node.isTextual()
                || node.textValue().length() > MAX_PUBLIC_KIND_BYTES
                || !PUBLIC_KIND.matcher(node.textValue()).matches()) {
            fail(label + " must be a public event type: lowercase"
                    + " dot-separated segments of at most "
                    + MAX_PUBLIC_KIND_BYTES + " characters.");
        }
        return node.textValue();
    }

    private static String kind(JsonNode node) {
        if (node == null || !node.isTextual()
                || !KINDS.contains(node.textValue())) {
            fail("envelope.kind must be one of: " + String.join(", ", KINDS)
                    + ".");
        }
        return node.textValue();
    }

    private static String digestValue(JsonNode node) {
        if (node == null || !node.isTextual()
                || !DIGEST.matcher(node.textValue()).matches()) {
            fail("envelope.payloadRef.digest must be a lowercase SHA-256 hex"
                    + " digest.");
        }
        return node.textValue();
    }

    // An object node's names are unique, so the right size with every key
    // present leaves no room for an extra one.
    //
    // 日本語
    // オブジェクトノード内の名前は重複しない。
    // サイズが一致して必要なキーがすべてあれば、余分なキーは存在しない。
    private static void requireExactKeys(JsonNode node, List<String> keys,
            String label) {
        if (node.size() != keys.size() || !keys.stream().allMatch(node::has)) {
            fail(label + " must have exactly the keys " + String.join(", ", keys)
                    + ".");
        }
    }

    /**
     * The TypeScript digest's depth bound: a container deeper than
     * MAX_JSON_DEPTH is refused, counting the digested list as depth 0 — so
     * a row's {@code data} sits at depth 2. Stops at the bound, so a deep
     * value never recurses far.
     *
     * 日本語
     * TypeScript のダイジェストと同じ深さ制限。対象リストを深さ 0 と数え、MAX_JSON_DEPTH より深いコンテナを拒否する。
     * したがってレコードの {@code data} は深さ 2 となる。上限に達したら止めるため、深い値でも再帰は一定の深さに収まる。
     */
    private static void requireDepth(JsonNode node, int depth) {
        if (!node.isContainerNode()) {
            return;
        }
        if (depth > MAX_JSON_DEPTH) {
            fail("publicEvent.data exceeds the maximum JSON depth of "
                    + MAX_JSON_DEPTH + ".");
        }
        for (JsonNode child : node) {
            requireDepth(child, depth + 1);
        }
    }

    private static void fail(String message) {
        throw new IllegalArgumentException(message);
    }
}
