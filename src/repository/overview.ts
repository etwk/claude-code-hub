"use server";

import { and, avg, count, eq, gte, lt, sql, sum } from "drizzle-orm";
import { db } from "@/drizzle/db";
import { usageLedger } from "@/drizzle/schema";
import { Decimal, toCostDecimal } from "@/lib/utils/currency";
import { resolveSystemTimezone } from "@/lib/utils/timezone";
import { LEDGER_BILLING_CONDITION } from "./_shared/ledger-conditions";

/**
 * 今日概览统计数据
 */
export interface OverviewMetrics {
  /** 今日总请求数 */
  todayRequests: number;
  /** 今日总消耗（美元） */
  todayCost: number;
  /** 平均响应时间（毫秒） */
  avgResponseTime: number;
  /** 今日错误率（百分比） */
  todayErrorRate: number;
}

/**
 * 带同比的概览数据
 */
export interface OverviewMetricsWithComparison extends OverviewMetrics {
  /** 昨日同时段请求数 */
  yesterdaySamePeriodRequests: number;
  /** 昨日同时段消耗 */
  yesterdaySamePeriodCost: number;
  /** 昨日同时段平均响应时间 */
  yesterdaySamePeriodAvgResponseTime: number;
  /** 最近1分钟请求数 (RPM) */
  recentMinuteRequests: number;
}

/**
 * 获取今日概览统计数据
 * 包括：今日总请求数、今日总消耗、平均响应时间、今日错误率
 * 使用 SQL AT TIME ZONE 确保"今日"基于系统时区配置
 */
export async function getOverviewMetrics(): Promise<OverviewMetrics> {
  const timezone = await resolveSystemTimezone();
  const nowLocal = sql`CURRENT_TIMESTAMP AT TIME ZONE ${timezone}`;
  const todayStartLocal = sql`DATE_TRUNC('day', ${nowLocal})`;
  const todayStart = sql`(${todayStartLocal} AT TIME ZONE ${timezone})`;
  const tomorrowStart = sql`((${todayStartLocal} + INTERVAL '1 day') AT TIME ZONE ${timezone})`;

  const [result] = await db
    .select({
      requestCount: count(),
      totalCost: sum(usageLedger.costUsd),
      avgDuration: avg(usageLedger.durationMs),
      errorCount: sql<number>`count(*) FILTER (WHERE NOT ${usageLedger.isSuccess})`,
    })
    .from(usageLedger)
    .where(
      and(
        LEDGER_BILLING_CONDITION,
        gte(usageLedger.createdAt, todayStart),
        lt(usageLedger.createdAt, tomorrowStart)
      )
    );

  // 处理成本数据
  const costDecimal = toCostDecimal(result.totalCost) ?? new Decimal(0);
  const todayCost = costDecimal.toDecimalPlaces(6).toNumber();

  // 处理平均响应时间（转换为整数）
  const avgResponseTime = result.avgDuration ? Math.round(Number(result.avgDuration)) : 0;

  // 计算错误率（百分比）
  const requestCount = Number(result.requestCount || 0);
  const errorCount = Number(result.errorCount || 0);
  const todayErrorRate =
    requestCount > 0 ? parseFloat(((errorCount / requestCount) * 100).toFixed(2)) : 0;

  return {
    todayRequests: requestCount,
    todayCost,
    avgResponseTime,
    todayErrorRate,
  };
}

/**
 * 获取带昨日同时段对比的概览数据
 * 昨日同时段：昨天 00:00 到昨天的当前时刻
 * @param userId 可选用户ID，传入时只统计该用户的数据
 */
export async function getOverviewMetricsWithComparison(
  userId?: number
): Promise<OverviewMetricsWithComparison> {
  const timezone = await resolveSystemTimezone();
  const nowLocal = sql`CURRENT_TIMESTAMP AT TIME ZONE ${timezone}`;
  const todayStartLocal = sql`DATE_TRUNC('day', ${nowLocal})`;
  const todayStart = sql`(${todayStartLocal} AT TIME ZONE ${timezone})`;
  const tomorrowStart = sql`((${todayStartLocal} + INTERVAL '1 day') AT TIME ZONE ${timezone})`;
  const yesterdayStartLocal = sql`(${todayStartLocal} - INTERVAL '1 day')`;
  const yesterdayStart = sql`(${yesterdayStartLocal} AT TIME ZONE ${timezone})`;
  const yesterdayEndLocal = sql`(${yesterdayStartLocal} + (${nowLocal} - ${todayStartLocal}))`;
  const yesterdayEnd = sql`(${yesterdayEndLocal} AT TIME ZONE ${timezone})`;

  const filter = and(LEDGER_BILLING_CONDITION, userId ? eq(usageLedger.userId, userId) : undefined);

  // Keep the ranges independently indexable: yesterday's remaining hours are not
  // part of either comparison period, and RPM has no upper bound. One statement
  // shares the clock and the ledger snapshot across all three metrics.
  const [row] = await db.execute<{
    today_requests: string;
    today_cost: string | null;
    today_duration: string | null;
    today_errors: string;
    yesterday_requests: string;
    yesterday_cost: string | null;
    yesterday_duration: string | null;
    recent_minute_requests: string;
  }>(sql`
    SELECT today.*, yesterday.*, rpm.*
    FROM (
      SELECT count(*) AS today_requests, sum(${usageLedger.costUsd}) AS today_cost,
             avg(${usageLedger.durationMs}) AS today_duration,
             count(*) FILTER (WHERE NOT ${usageLedger.isSuccess}) AS today_errors
      FROM ${usageLedger}
      WHERE ${filter} AND ${usageLedger.createdAt} >= ${todayStart}
                      AND ${usageLedger.createdAt} < ${tomorrowStart}
    ) today
    CROSS JOIN (
      SELECT count(*) AS yesterday_requests, sum(${usageLedger.costUsd}) AS yesterday_cost,
             avg(${usageLedger.durationMs}) AS yesterday_duration
      FROM ${usageLedger}
      WHERE ${filter} AND ${usageLedger.createdAt} >= ${yesterdayStart}
                      AND ${usageLedger.createdAt} < ${yesterdayEnd}
    ) yesterday
    CROSS JOIN (
      SELECT count(*) AS recent_minute_requests
      FROM ${usageLedger}
      WHERE ${filter} AND ${usageLedger.createdAt} >= CURRENT_TIMESTAMP - INTERVAL '1 minute'
    ) rpm
  `);

  // 处理今日数据
  const todayCostDecimal = toCostDecimal(row.today_cost) ?? new Decimal(0);
  const todayCost = todayCostDecimal.toDecimalPlaces(6).toNumber();
  const todayAvgResponseTime = Math.round(Number(row.today_duration ?? 0));
  const todayRequestCount = Number(row.today_requests);
  const todayErrorCount = Number(row.today_errors);
  const todayErrorRate =
    todayRequestCount > 0
      ? parseFloat(((todayErrorCount / todayRequestCount) * 100).toFixed(2))
      : 0;

  // 处理昨日同时段数据
  const yesterdayCostDecimal = toCostDecimal(row.yesterday_cost) ?? new Decimal(0);
  const yesterdaySamePeriodCost = yesterdayCostDecimal.toDecimalPlaces(6).toNumber();
  const yesterdaySamePeriodAvgResponseTime = Math.round(Number(row.yesterday_duration ?? 0));
  const yesterdaySamePeriodRequests = Number(row.yesterday_requests);

  return {
    todayRequests: todayRequestCount,
    todayCost,
    avgResponseTime: todayAvgResponseTime,
    todayErrorRate,
    yesterdaySamePeriodRequests,
    yesterdaySamePeriodCost,
    yesterdaySamePeriodAvgResponseTime,
    recentMinuteRequests: Number(row.recent_minute_requests),
  };
}
