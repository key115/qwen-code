package com.alibaba.qwen.code.runtimebroker;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;

// Pins CarrierCount's base-10 read of the scheduler property: the JDK
// parses jdk.virtualThreadScheduler.parallelism base-10 while
// Integer.getInteger resolves through Integer.decode, so "0100" must
// read as 100 — an under-read fleet is the one error direction no
// pinning witness can detect. A malformed value must throw
// NumberFormatException: the JDK's own scheduler init reads the property
// with a bare parseInt and dies there, so a lenient read would only
// mis-size fleets in a JVM that cannot run a witness. The property is
// restored after each test because surefire reuses one fork for the
// module and the witnesses size their fleets from CarrierCount.resolve()
// at call time.
// CarrierCount がスケジューラーのプロパティを 10 進数で読むことを確認する。JDK は
// jdk.virtualThreadScheduler.parallelism を 10 進数で読むが、Integer.getInteger は Integer.decode
// を経由するので、「0100」が 100 になることが重要である。スレッド群の規模の過小評価だけは、
// どのピン留め試験でも検出できない。不正な値なら NumberFormatException を送出する。
// JDK のスケジューラーも初期化時に直接 parseInt に渡して失敗するため、ここだけ寛容に読んでも検証を
// 実行できない JVM で規模を誤るだけである。Surefire がモジュール内で同じフォークを再利用し、
// 検証コードが呼び出し時の CarrierCount.resolve() で規模を決めるため、各テスト後にプロパティを戻す。
final class CarrierCountTest {
    private static final String KEY =
            "jdk.virtualThreadScheduler.parallelism";
    private String saved;

    @BeforeEach
    void save() {
        saved = System.getProperty(KEY);
    }

    @AfterEach
    void restore() {
        if (saved == null) {
            System.clearProperty(KEY);
        } else {
            System.setProperty(KEY, saved);
        }
    }

    @Test
    void readsTheSchedulerPropertyBaseTen() {
        System.setProperty(KEY, "0100");
        // Integer.getInteger would decode this as octal 64.
        // Integer.getInteger ならこの値を 8 進数と解釈し、64 と読む。
        assertEquals(100, CarrierCount.resolve());
    }

    @Test
    void throwsOnMalformedValuesLikeTheJdkDoes() {
        System.setProperty(KEY, " 8 ");
        assertThrows(NumberFormatException.class,
                () -> CarrierCount.resolve());
        System.setProperty(KEY, "abc");
        assertThrows(NumberFormatException.class,
                () -> CarrierCount.resolve());
    }

    @Test
    void fallsBackToTheProcessorCount() {
        System.clearProperty(KEY);
        assertEquals(Runtime.getRuntime().availableProcessors(),
                CarrierCount.resolve());
    }
}
