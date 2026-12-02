package com.alibaba.acp.sdk.utils;

import java.util.concurrent.TimeUnit;

import org.apache.commons.lang3.Validate;

/**
 * Represents a timeout value with a time unit.
 *
 *
 * 日本語
 * 時間の単位を含むタイムアウト値。
 * @author SkyFire
 * @version 0.0.1
 */
public class Timeout {
    /**
     * The timeout value.
     *
     * 日本語
     * タイムアウト値。
     */
    private final Long value;
    /**
     * The time unit.
     *
     * 日本語
     * 時間の単位。
     */
    private final TimeUnit unit;

    /**
     * Creates a new Timeout instance.
     *
     *
     * 日本語
     * Timeout インスタンスを作成する。
     * @param value The timeout value
     *
     * タイムアウト値
     * @param unit The time unit
     *
     * 時間の単位
     */
    public Timeout(Long value, TimeUnit unit) {
        Validate.notNull(value, "value can not be null");
        Validate.notNull(unit, "unit can not be null");
        this.value = value;
        this.unit = unit;
    }

    /**
     * Gets the timeout value.
     *
     *
     * 日本語
     * タイムアウト値を取得する。
     * @return The timeout value
     *
     * タイムアウト値
     */
    public Long getValue() {
        return value;
    }

    /**
     * Gets the time unit.
     *
     *
     * 日本語
     * 時間の単位を取得する。
     * @return The time unit
     *
     * 時間の単位
     */
    public TimeUnit getUnit() {
        return unit;
    }

    /** A timeout of 3 seconds.
     *
     * 日本語
     * 3 秒のタイムアウト。
     */
    public static final Timeout TIMEOUT_3_SECONDS = new Timeout(3L, TimeUnit.SECONDS);

    /**
     * A timeout of 60 seconds.
     *
     * 日本語
     * 60 秒のタイムアウト。
     */
    public static final Timeout TIMEOUT_60_SECONDS = new Timeout(60L, TimeUnit.SECONDS);

    /**
     * A timeout of 180 seconds.
     *
     * 日本語
     * 180 秒のタイムアウト。
     */
    public static final Timeout TIMEOUT_180_SECONDS = new Timeout(180L, TimeUnit.SECONDS);

    /**
     * A timeout of 30 minutes.
     *
     * 日本語
     * 30 分のタイムアウト。
     */
    public static final Timeout TIMEOUT_30_MINUTES = new Timeout(30L, TimeUnit.MINUTES);
}
