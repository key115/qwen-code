package com.alibaba.qwen.code.daemon;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

// Pins the witness's base-10 read of the scheduler property: the JDK
// parses jdk.virtualThreadScheduler.parallelism base-10 while
// Integer.getInteger resolves through Integer.decode, so "0100" must
// read as 100 — an under-read stream fleet is the one error direction
// the pinning witness cannot detect. A malformed value must throw
// NumberFormatException: the JDK's own scheduler init reads the property
// with a bare parseInt and dies there, so a lenient read would only
// mis-size fleets in a JVM that cannot run a witness. runtime-broker's
// CarrierCountTest pins the same read there; this module cannot see that
// test tree. The property is restored after each test because surefire
// reuses one fork for the module and the witness sizes its fleet from
// carrierCount() at call time.
// 検証用コードがスケジューラーのプロパティを 10 進数で読むことを確認する。
// JDK は jdk.virtualThreadScheduler.parallelism を 10 進数で解釈するが、
// Integer.getInteger は Integer.decode を使うため、「0100」を正しく 100 と読めることが
// 重要になる。ストリーム数の過小評価だけは、このピン留め検証では検出できない。
// 不正な値なら NumberFormatException を送出する。JDK 自身もスケジューラー初期化
// 時に parseInt を直接呼び出し、その場で失敗するため、ここだけ寛容に読んでも検証を
// 実行できない JVM でストリーム数を誤るだけである。runtime-broker の CarrierCountTest でも
// 同じ読み取りを確認しているが、このモジュールからはそのテストを参照できない。
// Surefire はモジュール内で同じフォークを再利用し、検証コードは呼び出し
// 時の carrierCount() からストリーム数を決めるため、各テスト後にプロパティを元に戻す。
//
// 【補足】このファイルの役割: HarnessEventStreamPinningTest.carrierCount()（仮想スレッドの
// キャリアスレッド数＝実際に OS スレッドとして動く数を求めるヘルパー）の読み取り規則を固定するテスト。
// 背景: Java 21 の仮想スレッド（virtual thread）は少数のキャリアスレッド上で動く。仮想スレッドが
// 「ピン留め（pinning）」されてキャリアを占有すると他の仮想スレッドが進めなくなるため、PinningTest は
// キャリア数と同数以上のストリームを同時に開いて詰まらないかを確かめる。その「数」の算出を誤ると
// 検証自体が無意味になるので、ここで算出ロジックを単体で検証している。
final class HarnessEventStreamCarrierCountTest {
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
        // Integer.getInteger ならこの値を 8 進数とみなし、64 と読む。
        assertEquals(100, HarnessEventStreamPinningTest.carrierCount());
    }

    @Test
    void throwsOnMalformedValuesLikeTheJdkDoes() {
        System.setProperty(KEY, " 8 ");
        assertThrows(NumberFormatException.class,
                () -> HarnessEventStreamPinningTest.carrierCount());
        System.setProperty(KEY, "abc");
        assertThrows(NumberFormatException.class,
                () -> HarnessEventStreamPinningTest.carrierCount());
    }

    // 【補足】プロパティ未設定なら、JDK の既定と同じく CPU コア数（availableProcessors）を返すことを確認する。
    @Test
    void fallsBackToTheProcessorCount() {
        System.clearProperty(KEY);
        assertEquals(Runtime.getRuntime().availableProcessors(),
                HarnessEventStreamPinningTest.carrierCount());
    }
}
