package com.alibaba.qwen.code.managedagent.preflight;

// 【補足】このファイルの役割: 事前チェック（preflight）が Harness の Broker URL を判定する
// HarnessBrokerUrl（server 側の Java 実装）が、TypeScript 側の CLI
// （packages/cli/src/serve/managed-runtime-broker-url.ts）と同じ判定を下すことを検証する。
// 両者は同じフィクスチャ JSON（managed-runtime-broker-url.fixtures.json）を共有しており、
// Java と TypeScript の 2 実装が食い違わないようにするための「言語をまたいだ互換テスト」になっている。
// 判定結果（Verdict）は ACCEPTED / INVALID / NOT_ORIGIN / PLAIN_OUTSIDE_LOOPBACK / UNCLASSIFIED。
// ただし IDNA（国際化ドメイン名、xn-- で始まるラベル）だけは Java 側で完全には再現しないため、
// declaredApproximation() で「文書化された 2 つの近似」だけを許容する。

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Locale;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

class HarnessBrokerUrlTest {
    // 【補足】フィクスチャ JSON を読むための Jackson の ObjectMapper（スレッドセーフなので使い回す）。
    private static final ObjectMapper JSON = new ObjectMapper();

    // The expected verdicts are preflight's reading, which is the Harness's
    // own wherever its URL parser keeps the host. The CLI fixture test runs
    // the same rows, narrowed to invalid where its parser refuses an xn--
    // host.
    // 期待値は事前検査による判定で、Harness の URL パーサーがホストを保持する場合には Harness
    // 自身の判定と一致する。CLI のフィクスチャも同じ各行を使うが、そのパーサーが xn-- のホストを拒否
    // した場合は invalid に限定する。
    // 【補足】フィクスチャの各ケースについて HarnessBrokerUrl.read() の判定を期待値と比べる。
    // enum 名（例: PLAIN_OUTSIDE_LOOPBACK）を小文字・ハイフン区切り（plain-outside-loopback）に変換して
    // JSON の表記に合わせている。受理（ACCEPTED）の場合はホスト名・ポート・https かどうかも一致を確認する。
    // 判定が一致しなくても declaredApproximation() が認める近似なら合格とする。
    @Test
    void readsEveryUrlTheWayTheHarnessDoes() throws IOException {
        JsonNode cases = fixtures().get("cases");
        assertTrue(cases.size() > 0);
        for (JsonNode fixture : cases) {
            String url = fixture.get("url").textValue();
            HarnessBrokerUrl.Result read = HarnessBrokerUrl.read(url);
            String verdict = read.verdict().name().toLowerCase(Locale.ROOT)
                    .replace('_', '-');
            String expected = fixture.get("verdict").textValue();
            assertTrue(expected.equals(verdict)
                    || declaredApproximation(expected, read.verdict(), url),
                    url + " ==> expected: <" + expected + "> but was: <"
                            + verdict + ">");
            if (read.verdict() == HarnessBrokerUrl.Verdict.ACCEPTED) {
                assertEquals(fixture.get("hostname").textValue(),
                        read.hostname(), url);
                assertEquals(fixture.get("port").intValue(), read.port(), url);
                assertEquals(url.regionMatches(true, 0, "https:", 0, 6),
                        read.https(), url);
            }
        }
    }

    // 【補足】Java 側では確実に判定できない URL（xn-- を含む HTTPS ホスト、クエリ付き URL など）を
    // 誤って受理・拒否せず UNCLASSIFIED（未分類）として残すことを確認する。
    @Test
    void leavesWhatItCannotReadUnclassified() {
        // An https host with an xn-- label goes through IDNA, which the
        // Harness may accept or refuse; text outside the credentials file's
        // characters never reaches the row.
        // xn-- ラベルを持つ HTTPS ホストは IDNA によって処理され、Harness が受け入れる場合と拒否する場合
        // がある。認証情報ファイルで許されない文字を含むテキストはこの行に到達しない。
        for (String url : new String[] {"https://xn--bcher-kva.example:8443",
                "https://xn--a:8443", "https://xn--localhost-:8443",
                "http://127.0.0.1:4182/?x"}) {
            assertEquals(HarnessBrokerUrl.Verdict.UNCLASSIFIED,
                    HarnessBrokerUrl.read(url).verdict(), url);
        }
    }

    // 【補足】xn-- ラベルでも最後のラベルが数字（IPv4 として解析される形）なら、IDNA に頼らず INVALID と断定できることを確認する。
    @Test
    void refusesAnXnHostEndingInANumberWithoutIdna() {
        // IDNA keeps the label or refuses the URL, so the IPv4 parser always
        // fails on it.
        // IDNA はラベルを保つか URL 自体を拒否するので、そのラベルを IPv4 として解析する処理は常に失敗
        // する。
        assertEquals(HarnessBrokerUrl.Verdict.INVALID,
                HarnessBrokerUrl.read("https://xn--bcher-kva.1:8443").verdict());
    }

    // 【補足】declaredApproximation() 自体のテスト。許容すべき 2 つの近似だけが true になり、
    // それ以外の組み合わせはすべて false になることを確認する。近似判定が緩くなると
    // 上の互換テストが本当の不一致を見逃すため、ヘルパーの厳密さも個別に固定している。
    @Test
    void allowsOnlyTheDeclaredApproximations() {
        // An https xn-- host stays unclassified only against an accepting
        // verdict, and a scheme read before the host may name the refusal
        // the fixture records for an invalid URL.
        // xn-- を含む HTTPS ホストを未分類のままにするのは期待値が受理の場合だけである。
        // ホストより先に読んだスキームが、無効な URL についてフィクスチャに記録された拒否理由を示すこと
        // もある。
        assertTrue(declaredApproximation("accepted",
                HarnessBrokerUrl.Verdict.UNCLASSIFIED, "https://xn--a:8443"));
        assertFalse(declaredApproximation("invalid",
                HarnessBrokerUrl.Verdict.UNCLASSIFIED, "https://xn--a:8443"));
        assertFalse(declaredApproximation("invalid",
                HarnessBrokerUrl.Verdict.PLAIN_OUTSIDE_LOOPBACK,
                "http://xn--a:4182"));
        assertTrue(declaredApproximation("invalid",
                HarnessBrokerUrl.Verdict.NOT_ORIGIN, "ftp://"));
        assertFalse(declaredApproximation("not-origin",
                HarnessBrokerUrl.Verdict.NOT_ORIGIN, "ftp://127.0.0.1:4182"));
        // One negative per remaining decision point, so that loosening any
        // arm fails here rather than in readsEveryUrlTheWayTheHarnessDoes.
        // 残る判定箇所ごとに拒否ケースを1つ置く。いずれかを緩めたときは
        // readsEveryUrlTheWayTheHarnessDoes に至る前にここで失敗する。
        assertFalse(declaredApproximation("accepted",
                HarnessBrokerUrl.Verdict.UNCLASSIFIED, "https://broker.example:8443"));
        assertFalse(declaredApproximation("accepted",
                HarnessBrokerUrl.Verdict.UNCLASSIFIED, "http://xn--a:4182"));
        assertFalse(declaredApproximation("accepted",
                HarnessBrokerUrl.Verdict.NOT_ORIGIN, "http://127.0.0.1:4182"));
        assertFalse(declaredApproximation("invalid",
                HarnessBrokerUrl.Verdict.NOT_ORIGIN, "http://"));
        assertFalse(declaredApproximation("invalid",
                HarnessBrokerUrl.Verdict.ACCEPTED, "https://127.0.0.1:4182"));
        assertFalse(declaredApproximation("accepted",
                HarnessBrokerUrl.Verdict.INVALID, "https://xn--bcher-kva.1:8443"));
    }

    // The two exceptions HarnessBrokerUrl documents, and only those: a
    // non-http(s) scheme read before the host may name another refusal for a
    // URL the Harness finds invalid, and an https xn-- host stays
    // unclassified, since IDNA alone decides whether the Harness takes it.
    // For an xn-- host the fixture records the verdict where the URL parser
    // keeps the label, which is how preflight reads it without IDNA.
    // HarnessBrokerUrl が明記する例外は2つだけ。http(s) 以外のスキームをホストより先に読む場合、
    // Harness が無効とする URL に別の拒否理由を返しうる。また xn-- の HTTPS ホストは受理の可否を IDNA
    // だけが決めるため未分類とする。xn-- ホストについては URL パーサーがラベルを保持する場合の結果を
    // フィクスチャに記録する。これは IDNA を使わない事前検査での読み方に相当する。
    static boolean declaredApproximation(String expected,
            HarnessBrokerUrl.Verdict verdict, String url) {
        // 【補足】Java 14 以降の switch 式（矢印構文で値を返す）。enum の全ケースを網羅しないと
        // コンパイルエラーになるため、Verdict に値が増えたときに見落としを防げる。
        boolean idna = url.toLowerCase(Locale.ROOT).contains("xn--");
        return switch (verdict) {
            case NOT_ORIGIN -> expected.equals("invalid")
                    && !url.regionMatches(true, 0, "http", 0, 4);
            case UNCLASSIFIED -> idna && url.regionMatches(true, 0, "https:", 0, 6)
                    && expected.equals("accepted");
            case ACCEPTED, INVALID, PLAIN_OUTSIDE_LOOPBACK -> false;
        };
    }

    // 【補足】テストの実行ディレクトリ（Maven のモジュールディレクトリなど）から親ディレクトリへ順にさかのぼり、
    // リポジトリルート配下の CLI 側フィクスチャ JSON を探して読み込む。見つからなければ IOException。
    // 同じファイルを TypeScript 側のテストも読むため、ここで複製を持たないことが互換性の担保になる。
    static JsonNode fixtures() throws IOException {
        Path directory = Path.of("").toAbsolutePath();
        while (directory != null) {
            Path path = directory.resolve(
                    "packages/cli/src/serve/managed-runtime-broker-url.fixtures.json");
            if (Files.exists(path)) {
                return JSON.readTree(Files.readString(path));
            }
            directory = directory.getParent();
        }
        throw new IOException("Broker URL fixtures not found");
    }
}
