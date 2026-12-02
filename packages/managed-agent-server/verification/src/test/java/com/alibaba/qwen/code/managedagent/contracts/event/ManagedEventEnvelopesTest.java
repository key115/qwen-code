package com.alibaba.qwen.code.managedagent.contracts.event;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertDoesNotThrow;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;

/**
 * Java-side pins for the mirror's byte fidelity to the TypeScript canonical
 * form, for the value classes the frozen fixtures do not cover (exponential
 * Number::toString, unpaired surrogates, long-overflowed version). The frozen
 * fixtures stay untouched; these assert the known ECMAScript outputs directly.
 *
 * 固定フィクスチャに含まれない値（Number::toString の指数表記、対になっていないサロゲート、long
 * の範囲を超えたバージョン）について、Java 側の実装が TypeScript の正規形とバイト単位で一致する
 * ことを検証する。固定フィクスチャはそのままにして、既知の ECMAScript の出力と直接比較する。
 */
class ManagedEventEnvelopesTest {
    private static final ObjectMapper JSON = new ObjectMapper();

    @Test
    void jsNumberToStringMatchesTheEcmaScriptRules() {
        // decimal range: 1e-6 <= |x| < 1e21 renders decimal
        // 1e-6 以上 1e21 未満の絶対値は小数表記になる。
        assertEquals("0.95", ManagedEventEnvelopes.jsNumberToString(0.95));
        assertEquals("42", ManagedEventEnvelopes.jsNumberToString(42.0));
        assertEquals("2.5", ManagedEventEnvelopes.jsNumberToString(2.5));
        assertEquals("100", ManagedEventEnvelopes.jsNumberToString(100.0));
        assertEquals("0.000001", ManagedEventEnvelopes.jsNumberToString(1e-6));
        assertEquals("123.45", ManagedEventEnvelopes.jsNumberToString(123.45));
        // exponential outside that range, with the JS sign style
        // この範囲の外は指数表記とし、符号も JavaScript の書式に合わせる。
        assertEquals("1e+21", ManagedEventEnvelopes.jsNumberToString(1e21));
        assertEquals("1e-7", ManagedEventEnvelopes.jsNumberToString(1e-7));
        assertEquals("-1e+21", ManagedEventEnvelopes.jsNumberToString(-1e21));
        assertEquals("0", ManagedEventEnvelopes.jsNumberToString(0.0));
    }

    @Test
    void jsNumberToStringRendersIntegersAcrossTheSafeIntegerBoundary() {
        // Node 22's String(...) output. Below 2^53 the integer shortcut
        // answers; 2^53 itself takes the shortest-digits path.
        // Node 22 の String(...) の出力。2^53 未満なら整数用の短い経路を使い、2^53 自体は最短桁数を
        // 求める経路に入る。
        assertEquals("-42", ManagedEventEnvelopes.jsNumberToString(-42.0));
        assertEquals("0", ManagedEventEnvelopes.jsNumberToString(-0.0));
        assertEquals("1760900000000",
                ManagedEventEnvelopes.jsNumberToString(1760900000000.0));
        assertEquals("4503599627370497",
                ManagedEventEnvelopes.jsNumberToString(4503599627370497.0));
        assertEquals("9007199254740991",
                ManagedEventEnvelopes.jsNumberToString(9007199254740991.0));
        assertEquals("-9007199254740991",
                ManagedEventEnvelopes.jsNumberToString(-9007199254740991.0));
        assertEquals("9007199254740992",
                ManagedEventEnvelopes.jsNumberToString(9007199254740992.0));
    }

    @Test
    void jsNumberToStringMatchesEcmaScriptOnSubnormals() {
        // ECMAScript picks the shortest digits that round-trip; Java's
        // Double.toString diverges on these deep subnormals (wenshao's :233).
        // Expected values are Node 22's String(...) output — e.g.
        // String(5e-324) === "5e-324" where Java's Double.toString gives
        // "4.9E-324".
        // ECMAScript は同じ値に読み戻せる最短の桁列を選ぶ。ゼロに極めて近いこれらの非正規化数では Java
        // の Double.toString と結果が異なる（wenshao の :233）。期待値は Node 22 の String(...)
        // の出力で、たとえば String(5e-324) は「5e-324」だが、Java の Double.toString は「4.9E-324」を
        // 返す。
        assertEquals("5e-324", ManagedEventEnvelopes.jsNumberToString(5e-324));
        assertEquals("1e-323", ManagedEventEnvelopes.jsNumberToString(1e-323));
        assertEquals("1e-322", ManagedEventEnvelopes.jsNumberToString(1e-322));
        assertEquals("1e-321", ManagedEventEnvelopes.jsNumberToString(1e-321));
        assertEquals("1e-320", ManagedEventEnvelopes.jsNumberToString(1e-320));
        assertEquals("1.5e-323",
                ManagedEventEnvelopes.jsNumberToString(1.5e-323));
        assertEquals("2.5e-323",
                ManagedEventEnvelopes.jsNumberToString(2.5e-323));
        // The extreme doubles round-trip through the same rule.
        // double の両極端の値も同じ規則で元の値に読み戻せる。
        assertEquals("5e-324",
                ManagedEventEnvelopes.jsNumberToString(Double.MIN_VALUE));
        assertEquals("2.2250738585072014e-308",
                ManagedEventEnvelopes.jsNumberToString(Double.MIN_NORMAL));
        assertEquals("1.7976931348623157e+308",
                ManagedEventEnvelopes.jsNumberToString(Double.MAX_VALUE));
    }

    @Test
    void canonicalJsonRendersExponentialNumbersLikeJsonStringify()
            throws Exception {
        JsonNode node = JSON.readTree("{\"x\":1e21,\"y\":1e-7,\"z\":0.95}");
        assertEquals("{\"x\":1e+21,\"y\":1e-7,\"z\":0.95}",
                ManagedEventEnvelopes.canonicalJson(node));
    }

    @Test
    void canonicalJsonRendersALargeIntegerFromItsNearestDouble()
            throws Exception {
        // An integer above 2^53 has no exact double: JSON.stringify renders
        // the nearest double, never the exact digits. The mirror must match
        // or the digest diverges (wenshao's witness 1000000000000000128).
        // 2^53 を超える整数を double では正確に表せず、JSON.stringify は整数の正確な桁列でなく最も近い
        // double の表現を出力する。Java 側も一致させないとダイジェストが変わる（wenshao の検証値
        // 1000000000000000128）。
        JsonNode node = JSON.readTree("{\"x\":1000000000000000128}");
        assertEquals("{\"x\":1000000000000000100}",
                ManagedEventEnvelopes.canonicalJson(node));
    }

    @Test
    void canonicalJsonEscapesAnUnpairedSurrogateLikeJsonStringify() {
        // A lone high surrogate: JSON.stringify escapes it as a lowercase
        // escape (backslash, u, four hex digits) so the canonical bytes match
        // across languages. The surrogate and the backslash are built from
        // char values at runtime (never a source-level escape) so this source
        // file stays valid UTF-8 on any toolchain.
        // 単独の上位サロゲートは、JSON.stringify が小文字のエスケープ（バックスラッシュ、u、16進4桁）で
        // 表すため、言語間で正規形のバイト列が一致する。どのツールチェーンでもソースを有効な UTF-8
        // に保つため、サロゲートとバックスラッシュはソース上のエスケープでなく、実行時に char
        // 値から組み立てる。
        String loneSurrogate = new String(new char[] {(char) 0xD800});
        JsonNode node = JSON.getNodeFactory().objectNode()
                .put("text", loneSurrogate);
        // Expected: {"text":"\ud800"} with a real backslash before ud800.
        // 期待する JSON の text の値には、ud800 の直前に実際のバックスラッシュが1文字入る。
        String expected = "{\"text\":\"" + (char) 92 + "ud800\"}";
        assertEquals(expected, ManagedEventEnvelopes.canonicalJson(node));
    }

    @Test
    void acceptsIntegerValuedNumbersInDecimalOrExponentNotation()
            throws Exception {
        // `1e0`, `1.0` and `0.0` are integer VALUES: Number.isSafeInteger
        // accepts them on the TypeScript side, so the mirror must too.
        // 1e0、1.0、0.0 はいずれも値としては整数である。TypeScript 側の Number.isSafeInteger
        // が受け付けるため、Java 側も受け付ける必要がある。
        String raw = "{\"v\":1.0,\"sessionId\":\"s\",\"tenantId\":\"t\","
                + "\"workspaceId\":\"w\",\"stream\":\"authoritative_journal\","
                + "\"sequence\":1e0,\"eventId\":\"e\",\"kind\":\"wake.requested\","
                + "\"occurredAt\":0.0,\"payloadRef\":{\"digest\":\""
                + "a".repeat(64) + "\"}}";
        ManagedEventEnvelope envelope = ManagedEventEnvelopes.parse(
                JSON.readTree(raw));
        assertEquals(1, envelope.v());
        assertEquals(1, envelope.sequence());
        assertEquals(0, envelope.occurredAt());
    }

    @Test
    void rejectsALongOverflowedFormatVersion() {
        // PR #13940 review (Nakagawa-master): a JSON integer too big for long
        // must not be truncated to version 1. The TypeScript gate is
        // `body.v !== 1` on the parsed double; the mirror's doubleValue()
        // rounds 2^64+1 away from 1, so it rejects the same inputs. (A
        // canConvertToLong() gate would wrongly reject the accepted 1.0.)
        // PR #13940 のレビュー（Nakagawa-master）。long の範囲を超える JSON 整数を切り詰めてバージョン1
        // にしてはならない。TypeScript 側は double として解析した値に body.v !== 1 を適用する。Java
        // 側の doubleValue() でも 2^64+1 は丸めても1にならず、同じ入力を拒否する。canConvertToLong()
        // で判定すると、有効な 1.0 まで誤って拒否する。
        assertThrows(IllegalArgumentException.class,
                () -> ManagedEventEnvelopes.parse(
                        envelopeWithVersion("18446744073709551617")));
        assertThrows(IllegalArgumentException.class,
                () -> ManagedEventEnvelopes.parse(
                        envelopeWithVersion("-18446744073709551615")));
        // Control: the genuine version stays accepted, in either notation.
        // 対照ケースとして、正しいバージョンはどちらの表記でも引き続き受け付ける。
        assertEquals(1, assertDoesNotThrow(
                () -> ManagedEventEnvelopes.parse(envelopeWithVersion("1")))
                .v());
        assertEquals(1, assertDoesNotThrow(
                () -> ManagedEventEnvelopes.parse(envelopeWithVersion("1.0")))
                .v());
    }

    private static JsonNode envelopeWithVersion(String rawVersion)
            throws Exception {
        String raw = "{\"v\":" + rawVersion + ",\"sessionId\":\"s\","
                + "\"tenantId\":\"t\",\"workspaceId\":\"w\","
                + "\"stream\":\"authoritative_journal\",\"sequence\":1,"
                + "\"eventId\":\"e\",\"kind\":\"wake.requested\","
                + "\"occurredAt\":0,\"payloadRef\":{\"digest\":\""
                + "a".repeat(64) + "\"}}";
        return JSON.readTree(raw);
    }

    /**
     * The mirror's vocabulary and bounds pinned to the frozen fixtures, so a
     * Java-only drift of a constant goes red here and not only through the
     * cases that happen to exercise it.
     *
     * Java 側の語彙と境界値を固定フィクスチャに照合する。Java の定数だけが変われば、その値を偶然使う
     * ケースに頼らずここで失敗する。
     */
    @Test
    void theMirrorsConstantsAreTheFixtures() throws Exception {
        JsonNode fixtures = fixtures();
        assertEquals(ManagedEventEnvelopes.STREAMS,
                JSON.convertValue(fixtures.get("streams"), java.util.List.class));
        assertEquals(ManagedEventEnvelopes.KINDS,
                JSON.convertValue(fixtures.get("kinds"), java.util.List.class));
        assertEquals(ManagedEventEnvelopes.FORBIDDEN_FIELDS,
                java.util.Set.copyOf(JSON.convertValue(
                        fixtures.get("forbiddenFields"), java.util.List.class)));
        JsonNode limits = fixtures.get("limits");
        assertEquals(ManagedEventEnvelopes.MAX_ID_BYTES,
                limits.get("maxIdBytes").intValue());
        assertEquals(ManagedEventEnvelopes.MAX_JSON_DEPTH,
                limits.get("maxJsonDepth").intValue());
        assertEquals(ManagedEventEnvelopes.MAX_PUBLIC_KIND_BYTES,
                limits.get("maxPublicKindBytes").intValue());
        assertEquals(ManagedEventEnvelopes.MAX_TIME_MS,
                limits.get("maxTimeMs").longValue());
    }

    private static JsonNode fixtures() throws java.io.IOException {
        java.nio.file.Path directory = java.nio.file.Path.of("")
                .toAbsolutePath();
        while (directory != null) {
            java.nio.file.Path path = directory.resolve(
                    "packages/core/src/managed-runtime/contracts/managed-event-envelope-v1.fixtures.json");
            if (java.nio.file.Files.exists(path)) {
                return JSON.readTree(java.nio.file.Files.readString(path));
            }
            directory = directory.getParent();
        }
        throw new java.io.IOException("envelope contract fixtures not found");
    }
}
