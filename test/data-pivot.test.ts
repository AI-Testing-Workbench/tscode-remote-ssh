import { describe, expect, it } from 'vitest';
import type { HistoryRecordResponse } from '../src/api/models';
import {
    aggregateHistory,
    DATA_PIVOT_MAX_BUCKETS,
    containerTypeLabel,
    getDataPivotIntervalOptions,
    getDefaultDataPivotSelection,
    type DataPivotAggregate,
    type DataPivotSelection,
} from '../src/dataPivot';

function historyRecord(overrides: Partial<HistoryRecordResponse> = {}): HistoryRecordResponse {
    return {
        service_id: 'service-1',
        container_type: 'testagent_cloud',
        user_id: 'user-1',
        gitee_user: '',
        gitee_repository: '',
        gitee_branch: null,
        gitee_url: '',
        authorize_general_account: false,
        created_time: '2026-12-11T01:30:00Z',
        deleted_time: null,
        ...overrides,
    };
}

function selection(overrides: Partial<DataPivotSelection> = {}): DataPivotSelection {
    return {
        rangeStart: '2026-12-11T09:30',
        rangeEnd: '2026-12-11T10:30',
        interval: 'hour',
        selectedSeries: null,
        ...overrides,
    };
}

function seriesValues(result: DataPivotAggregate, key: string): number[] {
    const series = result.series.find(entry => entry.key === key);
    expect(series, `missing series ${key}`).toBeDefined();
    return series?.values ?? [];
}

describe('data pivot aggregation', () => {
    it('uses its own labels and preserves distinct unknown container types', () => {
        expect(containerTypeLabel('testagent_cloud')).toBe('默认镜像');
        expect(containerTypeLabel('autotest_cloud')).toBe('自动化跑批镜像');
        expect(containerTypeLabel('future_type')).toBe('未知类型 (future_type)');
        expect(containerTypeLabel('__proto__')).toBe('未知类型 (__proto__)');
        expect(containerTypeLabel('constructor')).toBe('未知类型 (constructor)');
        expect(containerTypeLabel(null)).toBe('未知类型 (空值)');
        expect(containerTypeLabel('   ')).toBe('未知类型 (空值)');

        const result = aggregateHistory([
            historyRecord({ container_type: 'future-a' }),
            historyRecord({ container_type: 'future-b' }),
            historyRecord({ container_type: '__proto__' }),
            historyRecord({ container_type: 'constructor' }),
            historyRecord({ container_type: 'future-a' }),
            historyRecord({ container_type: null as unknown as string }),
        ], selection());

        expect(result.typeSlices).toEqual(expect.arrayContaining([
            { key: 'type:"future-a"', label: '未知类型 (future-a)', count: 2 },
            { key: 'type:"future-b"', label: '未知类型 (future-b)', count: 1 },
            { key: 'type:"__proto__"', label: '未知类型 (__proto__)', count: 1 },
            { key: 'type:"constructor"', label: '未知类型 (constructor)', count: 1 },
            { key: 'type:empty', label: '未知类型 (空值)', count: 1 },
        ]));
    });

    it('groups both pies and every selected line series using +08:00 boundaries', () => {
        const result = aggregateHistory([
            historyRecord({
                service_id: 'start-boundary',
                created_time: '2026-12-11T01:30:00Z',
                authorize_general_account: true,
                deleted_time: '2026-12-11T01:31:00Z',
                user_id: ' user-1 ',
            }),
            historyRecord({
                service_id: 'before-hour-boundary',
                container_type: 'future_type',
                created_time: '2026-12-11T01:59:59Z',
                gitee_branch: ' main ',
                user_id: 'user-1',
            }),
            historyRecord({
                service_id: 'hour-boundary',
                container_type: null as unknown as string,
                created_time: '2026-12-11T02:00:00Z',
                user_id: '   ',
            }),
            historyRecord({
                service_id: 'end-minute',
                container_type: 'future_type_b',
                created_time: '2026-12-11T02:29:59Z',
                gitee_repository: 'repo',
                user_id: 'user-2',
            }),
            historyRecord({ service_id: 'after-end', created_time: '2026-12-11T02:31:00Z' }),
            historyRecord({ service_id: 'before-start', created_time: '2026-12-11T01:29:59Z' }),
        ], selection());

        expect(result.includedRecordCount).toBe(4);
        expect(result.typeSlices.reduce((total, slice) => total + slice.count, 0)).toBe(4);
        expect(result.giteeSlices).toEqual([
            { key: 'non-gitee', label: '未使用码云', count: 3 },
            { key: 'gitee', label: '使用码云', count: 1 },
        ]);
        expect(result.buckets).toHaveLength(2);
        expect(result.buckets.map(bucket => bucket.label)).toEqual(['12-11 09:00', '12-11 10:00']);
        expect(result.buckets.map(({ bucketStart, start, end }) => ({
            bucketStart: new Date(bucketStart + 8 * 60 * 60 * 1000).toISOString(),
            start: new Date(start + 8 * 60 * 60 * 1000).toISOString(),
            end: new Date(end + 8 * 60 * 60 * 1000).toISOString(),
        }))).toEqual([
            {
                bucketStart: '2026-12-11T09:00:00.000Z',
                start: '2026-12-11T09:30:00.000Z',
                end: '2026-12-11T10:00:00.000Z',
            },
            {
                bucketStart: '2026-12-11T10:00:00.000Z',
                start: '2026-12-11T10:00:00.000Z',
                end: '2026-12-11T10:30:00.000Z',
            },
        ]);
        expect(new Date(result.buckets[0].timestamp + 8 * 60 * 60 * 1000).toISOString()).toBe('2026-12-11T09:45:00.000Z');
        expect(new Date(result.buckets[1].timestamp + 8 * 60 * 60 * 1000).toISOString()).toBe('2026-12-11T10:15:00.000Z');
        expect(seriesValues(result, 'total')).toEqual([2, 2]);
        expect(seriesValues(result, 'non-gitee')).toEqual([2, 1]);
        expect(seriesValues(result, 'gitee')).toEqual([0, 1]);
        expect(seriesValues(result, 'users')).toEqual([2, 1]);
        expect(seriesValues(result, 'type:"future_type"')).toEqual([1, 0]);
        expect(seriesValues(result, 'type:"future_type_b"')).toEqual([0, 1]);
    });

    it('uses Monday week boundaries, natural month boundaries, and zero-filled buckets', () => {
        const weekly = aggregateHistory([
            historyRecord({ created_time: '2026-12-10T04:00:00Z' }),
        ], selection({
            rangeStart: '2026-12-10T12:00',
            rangeEnd: '2026-12-12T13:00',
            interval: 'week',
        }));
        expect(weekly.buckets.map(bucket => bucket.label)).toEqual(['12-07']);

        const crossYearWeekly = aggregateHistory([], selection({
            rangeStart: '2026-12-31T12:00',
            rangeEnd: '2027-01-05T12:00',
            interval: 'week',
        }));
        expect(crossYearWeekly.buckets.map(({ bucketStart, start, end }) => ({
            bucketStart: new Date(bucketStart + 8 * 60 * 60 * 1000).toISOString(),
            start: new Date(start + 8 * 60 * 60 * 1000).toISOString(),
            end: new Date(end + 8 * 60 * 60 * 1000).toISOString(),
        }))).toEqual([
            {
                bucketStart: '2026-12-28T00:00:00.000Z',
                start: '2026-12-31T12:00:00.000Z',
                end: '2027-01-04T00:00:00.000Z',
            },
            {
                bucketStart: '2027-01-04T00:00:00.000Z',
                start: '2027-01-04T00:00:00.000Z',
                end: '2027-01-05T12:00:00.000Z',
            },
        ]);

        const monthly = aggregateHistory([
            historyRecord({ created_time: '2026-01-31T15:59:00Z' }),
            historyRecord({ created_time: '2026-01-31T16:00:00Z' }),
        ], selection({
            rangeStart: '2026-01-31T23:59',
            rangeEnd: '2026-02-01T00:01',
            interval: 'month',
        }));
        expect(monthly.buckets.map(bucket => bucket.label)).toEqual(['2026-01', '2026-02']);
        expect(monthly.buckets.map(({ bucketStart, start, end }) => ({
            bucketStart: new Date(bucketStart + 8 * 60 * 60 * 1000).toISOString(),
            start: new Date(start + 8 * 60 * 60 * 1000).toISOString(),
            end: new Date(end + 8 * 60 * 60 * 1000).toISOString(),
        }))).toEqual([
            {
                bucketStart: '2026-01-01T00:00:00.000Z',
                start: '2026-01-31T23:59:00.000Z',
                end: '2026-02-01T00:00:00.000Z',
            },
            {
                bucketStart: '2026-02-01T00:00:00.000Z',
                start: '2026-02-01T00:00:00.000Z',
                end: '2026-02-01T00:01:00.000Z',
            },
        ]);
        expect(seriesValues(monthly, 'total')).toEqual([1, 1]);

        const empty = aggregateHistory([
            historyRecord({ created_time: '2026-12-11T01:15:00Z' }),
        ], selection({
            rangeStart: '2026-12-11T09:00',
            rangeEnd: '2026-12-11T11:00',
            interval: 'hour',
        }));
        expect(seriesValues(empty, 'total')).toEqual([1, 0]);
        expect(seriesValues(empty, 'users')).toEqual([1, 0]);
    });

    it('recognizes Gitee URL, user, and repository but ignores branch, whitespace, authorization, and deletion', () => {
        const records = [
            historyRecord({ gitee_url: 'https://gitee.test' }),
            historyRecord({ gitee_user: 'alice' }),
            historyRecord({ gitee_repository: 'repo' }),
            historyRecord({ gitee_branch: 'main' }),
            historyRecord({ gitee_url: '  ', gitee_user: '\t', gitee_repository: '', gitee_branch: 'main' }),
            historyRecord({ authorize_general_account: true, deleted_time: '2026-12-11T01:40:00Z' }),
        ];
        const result = aggregateHistory(records, selection({ interval: 'day' }));
        expect(result.giteeSlices).toEqual([
            { key: 'non-gitee', label: '未使用码云', count: 3 },
            { key: 'gitee', label: '使用码云', count: 3 },
        ]);
        expect(seriesValues(result, 'total')).toEqual([6]);
        expect(seriesValues(result, 'gitee')).toEqual([3]);
        expect(seriesValues(result, 'non-gitee')).toEqual([3]);
    });

    it('uses half-open ranges, exact clipped midpoints, minute boundaries, and preserves nonblank user IDs', () => {
        const result = aggregateHistory([
            historyRecord({ created_time: '2026-12-11T01:30:00Z', user_id: ' same ' }),
            historyRecord({ created_time: '2026-12-11T01:30:30Z', user_id: ' same ' }),
            historyRecord({ created_time: '2026-12-11T01:31:00Z', user_id: '   ' }),
            historyRecord({ created_time: '2026-12-11T01:32:00Z', user_id: 'same' }),
            historyRecord({ created_time: '2026-12-11T01:33:00Z' }),
        ], selection({ rangeStart: '2026-12-11T09:30', rangeEnd: '2026-12-11T09:33', interval: 'minute' }));
        expect(result.buckets.map(bucket => bucket.timestamp)).toEqual([
            Date.parse('2026-12-11T01:30:30Z'), Date.parse('2026-12-11T01:31:30Z'), Date.parse('2026-12-11T01:32:30Z'),
        ]);
        expect(seriesValues(result, 'total')).toEqual([2, 1, 1]);
        expect(seriesValues(result, 'users')).toEqual([1, 0, 1]);
        expect(() => aggregateHistory([], selection({ rangeEnd: '2026-12-11T09:30' })))
            .toThrow('请选择有效的时间范围');
    });

    it('rejects an invalid interval instead of silently choosing auto', () => {
        expect(() => aggregateHistory([], selection({ interval: 'fortnight' as DataPivotSelection['interval'] })))
            .toThrow('有效的时间间隔');
    });

    it('chooses an automatic interval near fifty buckets and disables over-limit manual ranges', () => {
        const range = {
            rangeStart: '2026-01-01T00:00',
            rangeEnd: '2026-03-01T00:00',
        };
        const auto = aggregateHistory([], selection({ ...range, interval: 'auto' }));
        expect(auto.resolvedInterval).toBe('week');
        expect(auto.buckets.length).toBeLessThanOrEqual(50);

        const longRange = {
            rangeStart: '2020-01-01T00:00',
            rangeEnd: '2026-12-31T23:59',
        };
        const options = getDataPivotIntervalOptions(longRange.rangeStart, longRange.rangeEnd);
        expect(options.find(option => option.value === 'day')).toMatchObject({
            disabled: true,
            reason: `超过 ${DATA_PIVOT_MAX_BUCKETS.toLocaleString('zh-CN')} 的上限`,
        });
        expect(options.find(option => option.value === 'auto')?.disabled).toBe(false);
        expect(() => aggregateHistory([], selection({ ...longRange, interval: 'day' })))
            .toThrow('超过 2,000 的上限');
        expect(getDataPivotIntervalOptions('invalid', 'invalid').every(option => option.disabled)).toBe(true);
    });

    it('processes deterministic ten-thousand-record fixtures across natural months without returning raw history', () => {
        const records = Array.from({ length: 10_000 }, (_unused, index) => historyRecord({
            service_id: `service-${index}`,
            container_type: `future-${index % 10}`,
            user_id: `user-${index % 500}`,
            gitee_url: index % 2 === 0 ? 'https://gitee.com' : '',
            created_time: new Date(Date.UTC(2026, 0, 1) + index * 60 * 60 * 1000).toISOString(),
        }));
        const result = aggregateHistory(records, selection({ rangeStart: '2026-01-01T00:00', rangeEnd: '2027-03-01T00:00', interval: 'auto' }));

        expect(result.includedRecordCount).toBe(10_000);
        expect(result.typeSlices).toHaveLength(10);
        expect(result.giteeSlices).toEqual([
            { key: 'non-gitee', label: '未使用码云', count: 5_000 },
            { key: 'gitee', label: '使用码云', count: 5_000 },
        ]);
        expect(result.buckets.length).toBeLessThanOrEqual(DATA_PIVOT_MAX_BUCKETS);
        expect(result.buckets.length).toBeGreaterThan(1);
        expect(result.buckets.some(bucket => bucket.label === '2026-02')).toBe(true);
        expect(seriesValues(result, 'total').reduce((sum, count) => sum + count, 0)).toBe(10_000);
        expect(seriesValues(result, 'users').every(count => count <= 500)).toBe(true);
        expect(result).not.toHaveProperty('records');
        expect(JSON.stringify(result)).not.toContain('service-9999');
    });

    it('defaults to the last minute-aligned twenty-four hours in +08:00', () => {
        expect(getDefaultDataPivotSelection(Date.parse('2026-12-11T01:23:45Z'))).toEqual({
            rangeStart: '2026-12-10T09:23',
            rangeEnd: '2026-12-11T09:23',
            interval: 'auto',
            selectedSeries: null,
        });
    });
});
