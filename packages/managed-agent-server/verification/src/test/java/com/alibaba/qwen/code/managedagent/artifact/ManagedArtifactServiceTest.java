package com.alibaba.qwen.code.managedagent.artifact;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

// 【補足】このファイルの役割: artifact/ManagedArtifactService の HTTP Range ヘッダー解析（select）と
// ETag の条件一致判定（matches）のテスト。成果物（artifact）のダウンロードで部分取得（206 Partial Content）を行うための処理。
// select(rangeHeader, size) は Selection(開始位置, 長さ, 範囲指定ありか) を返し、不正な指定は ManagedAgentException で
//   400 invalid_range / 400 unsupported_range（複数範囲）/ 400 range_too_large（1 MiB 超）/ 416 range_not_satisfiable
// のいずれかにする。不正な範囲を黙って無視して全体を返すと、巨大な出力を意図せず送ってしまうため、すべて明示的に拒否する。
class ManagedArtifactServiceTest {
    // 【補足】正常系の具体例（サイズ 9 のデータの場合）:
    //   null → 範囲指定なし (0, 0, false)、"bytes=0-0" → 先頭 1 バイト、"bytes=7-" → 7 から末尾まで 2 バイト、
    //   "bytes=7-999" → 末尾を超える終端はサイズに切り詰め、"bytes=-2" → 末尾 2 バイト、"bytes=-999" → 全体、
    //   前後の空白・改行や先頭ゼロは許容、long の最大値も切り詰めて扱う。最大長はちょうど 1 MiB（1048576）まで許可。
    @Test
    void normalizesRangesWithoutChangingTheRepresentation() {
        assertThat(ManagedArtifactService.select(null, 0))
                .isEqualTo(new ManagedArtifactService.Selection(0, 0, false));
        assertThat(ManagedArtifactService.select("bytes=0-0", 9))
                .isEqualTo(new ManagedArtifactService.Selection(0, 1, true));
        assertThat(ManagedArtifactService.select("bytes=7-", 9))
                .isEqualTo(new ManagedArtifactService.Selection(7, 2, true));
        assertThat(ManagedArtifactService.select("bytes=7-999", 9))
                .isEqualTo(new ManagedArtifactService.Selection(7, 2, true));
        assertThat(ManagedArtifactService.select("bytes=-2", 9))
                .isEqualTo(new ManagedArtifactService.Selection(7, 2, true));
        assertThat(ManagedArtifactService.select("bytes=-999", 9))
                .isEqualTo(new ManagedArtifactService.Selection(0, 9, true));
        assertThat(ManagedArtifactService.select(" \tbytes=0007-0008\r\n", 9))
                .isEqualTo(new ManagedArtifactService.Selection(7, 2, true));
        assertThat(ManagedArtifactService.select("bytes=7-9223372036854775807", 9))
                .isEqualTo(new ManagedArtifactService.Selection(7, 2, true));
        assertThat(ManagedArtifactService.select("bytes=-9223372036854775807", 9))
                .isEqualTo(new ManagedArtifactService.Selection(0, 9, true));
        assertThat(ManagedArtifactService.select("bytes=0-1048575", 2_000_000).length())
                .isEqualTo(1_048_576);
    }

    // 【補足】ASCII の数字以外（全角数字やアラビア・インド数字など）、符号付き、位置のずれた空白、大文字の "Bytes"、
    // long を超える値、開始 > 終了、空の指定などを、サイズ 0 と 9 のどちらでも 400 invalid_range で拒否することを検証する。
    // Java の Long.parseLong は一部の非 ASCII 数字も数字として受け入れるため、独自に ASCII に限定しているかを確認している。
    @ParameterizedTest
    @ValueSource(strings = {"bytes=+0-1", "bytes=0-+1", "bytes=-+1", "bytes=\u0660-1", "bytes=-\uFF11",
            "bytes= 0-1", "bytes=0 -1", "bytes=0- 1", "Bytes=0-1", "bytes=0-1\u00a0",
            "bytes=9223372036854775808-", "bytes=0-9223372036854775808",
            "bytes=-9223372036854775808", "bytes=2-1", "bytes=-", "bytes="})
    void preservesAsciiSyntaxAndInvalidRangeErrorsEvenForEmptyArtifacts(String range) {
        for (long size : new long[] {0, 9}) {
            assertThatThrownBy(() -> ManagedArtifactService.select(range, size))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                        assertThat(error.getStatus()).isEqualTo(400);
                        assertThat(error.getCode()).isEqualTo("invalid_range");
                        assertThat(error.getMessage()).isEqualTo("Invalid byte range.");
                    });
        }
    }

    // 【補足】カンマ（複数範囲の指定）を含むものは、範囲の解析前に 400 unsupported_range で拒否することを検証する。
    @ParameterizedTest
    @ValueSource(strings = {"bytes=0-1,2-3", "bytes=0-1,", "bytes=,0-1", "bytes=,", ","})
    void refusesEveryCommaBeforeParsingRanges(String range) {
        assertThatThrownBy(() -> ManagedArtifactService.select(range, 0))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(400);
                    assertThat(error.getCode()).isEqualTo("unsupported_range");
                });
    }

    // 【補足】2,000,000 バイトのデータに対して、不正/複数/1 MiB 超の範囲がそれぞれ正しいエラーコードになることを検証する。
    // "bytes=0-"（全体 = 1 MiB 超）や "bytes=-1048577" は range_too_large になる。
    @Test
    void refusesInvalidMultipleAndOversizedRangesInsteadOfServingTheWholeOutput() {
        for (String range : new String[] {"", "bytes=-", "bytes=2-1", "bytes=x-9",
                "items=0-1", "bytes=0-1,4-5", "bytes=9223372036854775808-",
                "bytes=0-1048576", "bytes=0-", "bytes=-1048577"}) {
            assertThatThrownBy(() -> ManagedArtifactService.select(range, 2_000_000))
                    .as(range).isInstanceOfSatisfying(ManagedAgentException.class,
                            error -> {
                                assertThat(error.getStatus()).isEqualTo(400);
                                String code =
                                        range.contains(",")
                                                ? "unsupported_range"
                                                : java.util.List.of(
                                                                        "bytes=0-1048576",
                                                                        "bytes=0-",
                                                                        "bytes=-1048577")
                                                                .contains(range)
                                                        ? "range_too_large"
                                                        : "invalid_range";
                                assertThat(error.getCode()).isEqualTo(code);
                            });
        }
    }

    // 【補足】空のデータ（サイズ 0）への範囲指定や、開始位置がサイズ以上・末尾 0 バイト指定は 416 range_not_satisfiable になることを検証する。
    @Test
    void distinguishesEmptyAndUnsatisfiableRanges() {
        for (String range : new String[] {"bytes=0-0", "bytes=0-", "bytes=-1"}) {
            assertThatThrownBy(() -> ManagedArtifactService.select(range, 0))
                    .isInstanceOfSatisfying(ManagedAgentException.class,
                            error -> {
                                assertThat(error.getStatus()).isEqualTo(416);
                                assertThat(error.getCode()).isEqualTo("range_not_satisfiable");
                            });
        }
        for (String range : new String[] {"bytes=9-", "bytes=99-100", "bytes=-0"}) {
            assertThatThrownBy(() -> ManagedArtifactService.select(range, 9))
                    .isInstanceOfSatisfying(ManagedAgentException.class,
                            error -> {
                                assertThat(error.getStatus()).isEqualTo(416);
                                assertThat(error.getCode()).isEqualTo("range_not_satisfiable");
                            });
        }
    }

    // 【補足】If-Match 系の ETag 比較で、強い ETag（"abc"）の一致・リスト内の一致・ワイルドカード * は一致とし、
    // 弱い ETag（W/"abc"）や異なる値は不一致とすることを検証する。部分取得では強い検証子のみが安全に使えるため。
    @Test
    void acceptsOnlyMatchingStrongValidators() {
        assertThat(ManagedArtifactService.matches("\"abc\"", "\"abc\"")).isTrue();
        assertThat(ManagedArtifactService.matches("\"other\", \"abc\"", "\"abc\"")).isTrue();
        assertThat(ManagedArtifactService.matches("*", "\"abc\"")).isTrue();
        assertThat(ManagedArtifactService.matches("W/\"abc\"", "\"abc\"")).isFalse();
        assertThat(ManagedArtifactService.matches("\"def\"", "\"abc\"")).isFalse();
    }
}
