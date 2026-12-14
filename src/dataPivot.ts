import type { HistoryRecordResponse } from './api/models';

export const DATA_PIVOT_MAX_BUCKETS = 2_000;
export const DATA_PIVOT_AUTO_TARGET_BUCKETS = 50;

const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;

export const DATA_PIVOT_INTERVALS = ['auto', 'month', 'week', 'day', 'hour', 'minute'] as const;
export type DataPivotInterval = typeof DATA_PIVOT_INTERVALS[number];

export interface DataPivotSelection {
    rangeStart: string;
    rangeEnd: string;
    interval: DataPivotInterval;
    selectedSeries: string[] | null;
}

export interface DataPivotSlice {
    key: string;
    label: string;
    count: number;
}

export interface DataPivotSeriesOption {
    key: string;
    label: string;
    axis: 'records' | 'users';
}

export interface DataPivotSeries extends DataPivotSeriesOption {
    values: number[];
}

export interface DataPivotBucket {
    bucketStart: number;
    start: number;
    end: number;
    timestamp: number;
    label: string;
}

export interface DataPivotAggregate {
    typeSlices: DataPivotSlice[];
    giteeSlices: DataPivotSlice[];
    seriesOptions: DataPivotSeriesOption[];
    series: DataPivotSeries[];
    buckets: DataPivotBucket[];
    resolvedInterval: Exclude<DataPivotInterval, 'auto'>;
    includedRecordCount: number;
}

export interface DataPivotIntervalOption {
    value: DataPivotInterval;
    label: string;
    disabled: boolean;
    reason?: string;
}

export class DataPivotValidationError extends Error {
    public constructor(message: string) {
        super(message);
        this.name = 'DataPivotValidationError';
    }
}

const KNOWN_TYPE_LABELS: Readonly<Record<string, string>> = {
    testagent_cloud: '默认镜像',
    testagent_cloud_chrome: '浏览器执行镜像',
    autotest_cloud: '自动化跑批镜像',
};

const INTERVAL_LABELS: Readonly<Record<DataPivotInterval, string>> = {
    auto: '自动',
    month: '按月',
    week: '按周',
    day: '按日',
    hour: '小时',
    minute: '分钟',
};

export function containerTypeLabel(value: unknown): string {
    if (typeof value !== 'string' || !value.trim()) {
        return '未知类型 (空值)';
    }
    return Object.prototype.hasOwnProperty.call(KNOWN_TYPE_LABELS, value)
        ? KNOWN_TYPE_LABELS[value]
        : `未知类型 (${value})`;
}

export function getDefaultDataPivotSelection(now = Date.now()): DataPivotSelection {
    const rangeEnd = Math.floor(now / MINUTE_MS) * MINUTE_MS;
    return {
        rangeStart: formatShanghaiInput(rangeEnd - 24 * 60 * MINUTE_MS),
        rangeEnd: formatShanghaiInput(rangeEnd),
        interval: 'auto',
        selectedSeries: null,
    };
}

export function normalizeDataPivotSelection(value: unknown, now = Date.now()): DataPivotSelection {
    const fallback = getDefaultDataPivotSelection(now);
    if (!isRecord(value)) {
        return fallback;
    }
    const rangeStart = typeof value.rangeStart === 'string' ? value.rangeStart : fallback.rangeStart;
    const rangeEnd = typeof value.rangeEnd === 'string' ? value.rangeEnd : fallback.rangeEnd;
    const interval = isDataPivotInterval(value.interval) ? value.interval : 'auto';
    const selectedSeries = value.selectedSeries === null || value.selectedSeries === undefined
        ? null
        : Array.isArray(value.selectedSeries)
            ? [...new Set(value.selectedSeries.filter((entry): entry is string => typeof entry === 'string'))]
            : null;
    return { rangeStart, rangeEnd, interval, selectedSeries };
}

export function getDataPivotIntervalOptions(rangeStart: string, rangeEnd: string): DataPivotIntervalOption[] {
    const range = parseRange(rangeStart, rangeEnd);
    return DATA_PIVOT_INTERVALS.map(value => {
        if (!range) {
            return { value, label: INTERVAL_LABELS[value], disabled: true, reason: '时间范围无效' };
        }
        const interval = value === 'auto' ? chooseAutoInterval(range.start, range.endExclusive) : value;
        const count = countBuckets(range.start, range.endExclusive, interval, DATA_PIVOT_MAX_BUCKETS + 1);
        const disabled = count > DATA_PIVOT_MAX_BUCKETS;
        return {
            value,
            label: INTERVAL_LABELS[value],
            disabled,
            ...(disabled ? { reason: `超过 ${DATA_PIVOT_MAX_BUCKETS.toLocaleString('zh-CN')} 的上限` } : {}),
        };
    });
}

export function aggregateHistory(
    history: readonly HistoryRecordResponse[],
    selection: DataPivotSelection,
): DataPivotAggregate {
    const range = parseRange(selection.rangeStart, selection.rangeEnd);
    if (!range) {
        throw new DataPivotValidationError('请选择有效的时间范围');
    }

    if (!isDataPivotInterval(selection.interval)) {
        throw new DataPivotValidationError('请选择有效的时间间隔');
    }
    const resolvedInterval = selection.interval === 'auto'
        ? chooseAutoInterval(range.start, range.endExclusive)
        : selection.interval;
    const bucketStarts = getBucketStarts(range.start, range.endExclusive, resolvedInterval);
    if (bucketStarts.length > DATA_PIVOT_MAX_BUCKETS) {
        throw new DataPivotValidationError(`当前粒度超过 ${DATA_PIVOT_MAX_BUCKETS.toLocaleString('zh-CN')} 的上限，请缩短范围或选择更粗粒度`);
    }

    const typeCounts = new Map<string, DataPivotSlice>();
    const bucketCounts = bucketStarts.map(() => new Map<string, number>());
    const bucketUsers = bucketStarts.map(() => new Set<string>());
    const giteeCounts = { withGitee: 0, withoutGitee: 0 };
    let includedRecordCount = 0;

    for (const record of history) {
        const timestamp = Date.parse(record.created_time);
        if (!Number.isFinite(timestamp) || timestamp < range.start || timestamp >= range.endExclusive) {
            continue;
        }
        includedRecordCount += 1;

        const type = getTypeSlice(record.container_type);
        const typeSlice = typeCounts.get(type.key);
        if (typeSlice) {
            typeSlice.count += 1;
        } else {
            typeCounts.set(type.key, { ...type, count: 1 });
        }

        const usesGitee = [record.gitee_url, record.gitee_user, record.gitee_repository, record.gitee_branch]
            .some(value => typeof value === 'string' && Boolean(value.trim()));
        const giteeKey = usesGitee ? 'gitee' : 'non-gitee';
        if (usesGitee) {
            giteeCounts.withGitee += 1;
        } else {
            giteeCounts.withoutGitee += 1;
        }

        const bucketIndex = findBucketIndex(bucketStarts, timestamp, resolvedInterval);
        if (bucketIndex < 0) {
            continue;
        }
        const counts = bucketCounts[bucketIndex];
        counts.set('total', (counts.get('total') ?? 0) + 1);
        counts.set(giteeKey, (counts.get(giteeKey) ?? 0) + 1);
        counts.set(type.key, (counts.get(type.key) ?? 0) + 1);

        const userId = typeof record.user_id === 'string' ? record.user_id : '';
        if (userId.trim()) {
            bucketUsers[bucketIndex].add(userId);
        }
    }

    const typeSlices = [...typeCounts.values()].sort((left, right) => left.label.localeCompare(right.label, 'zh-CN') || left.key.localeCompare(right.key));
    const giteeSlices: DataPivotSlice[] = [
        { key: 'non-gitee', label: '未使用码云', count: giteeCounts.withoutGitee },
        { key: 'gitee', label: '使用码云', count: giteeCounts.withGitee },
    ];
    const seriesOptions: DataPivotSeriesOption[] = [
        { key: 'total', label: '总创建数目', axis: 'records' },
        { key: 'gitee', label: '使用码云创建数目', axis: 'records' },
        { key: 'non-gitee', label: '未使用码云创建数目', axis: 'records' },
        ...typeSlices.map(slice => ({ key: slice.key, label: `${slice.label}创建数目`, axis: 'records' as const })),
        { key: 'users', label: '用户数目', axis: 'users' },
    ];
    const optionKeys = new Set(seriesOptions.map(option => option.key));
    const selectedKeys = selection.selectedSeries === null
        ? new Set(optionKeys)
        : new Set(selection.selectedSeries.filter(key => optionKeys.has(key)));
    const buckets = bucketStarts.map(bucketStart => {
        const start = Math.max(bucketStart, range.start);
        const end = Math.min(nextBucket(bucketStart, resolvedInterval), range.endExclusive);
        return {
            bucketStart,
            start,
            end,
            timestamp: getBucketMidpoint(bucketStart, range.endExclusive, range.start, resolvedInterval),
            label: formatBucketLabel(bucketStart, resolvedInterval),
        };
    });
    const series = seriesOptions
        .filter(option => selectedKeys.has(option.key))
        .map(option => ({
            ...option,
            values: bucketStarts.map((_start, index) => option.key === 'users'
                ? bucketUsers[index].size
                : bucketCounts[index].get(option.key) ?? 0),
        }));

    return {
        typeSlices,
        giteeSlices,
        seriesOptions,
        series,
        buckets,
        resolvedInterval,
        includedRecordCount,
    };
}

export function isDataPivotInterval(value: unknown): value is DataPivotInterval {
    return typeof value === 'string' && (DATA_PIVOT_INTERVALS as readonly string[]).includes(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseRange(rangeStart: string, rangeEnd: string): { start: number; endExclusive: number } | undefined {
    const start = parseShanghaiInput(rangeStart);
    const end = parseShanghaiInput(rangeEnd);
    if (start === undefined || end === undefined || start >= end) {
        return undefined;
    }
    return { start, endExclusive: end };
}

function parseShanghaiInput(value: string): number | undefined {
    const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(value);
    if (!match) {
        return undefined;
    }
    const [, yearText, monthText, dayText, hourText, minuteText] = match;
    const year = Number(yearText);
    const month = Number(monthText);
    const day = Number(dayText);
    const hour = Number(hourText);
    const minute = Number(minuteText);
    if (month < 1 || month > 12 || day < 1 || hour > 23 || minute > 59) {
        return undefined;
    }
    const local = new Date(0);
    local.setUTCFullYear(year, month - 1, day);
    local.setUTCHours(hour, minute, 0, 0);
    const timestamp = local.getTime() - SHANGHAI_OFFSET_MS;
    return formatShanghaiInput(timestamp) === value ? timestamp : undefined;
}

function formatShanghaiInput(timestamp: number): string {
    return new Date(timestamp + SHANGHAI_OFFSET_MS).toISOString().slice(0, 16);
}

function chooseAutoInterval(start: number, endExclusive: number): Exclude<DataPivotInterval, 'auto'> {
    const intervals: Exclude<DataPivotInterval, 'auto'>[] = ['minute', 'hour', 'day', 'week', 'month'];
    for (const interval of intervals) {
        if (countBuckets(start, endExclusive, interval, DATA_PIVOT_AUTO_TARGET_BUCKETS + 1) <= DATA_PIVOT_AUTO_TARGET_BUCKETS) {
            return interval;
        }
    }
    return 'month';
}

function countBuckets(
    start: number,
    endExclusive: number,
    interval: Exclude<DataPivotInterval, 'auto'>,
    stopAfter: number,
): number {
    let count = 0;
    for (let bucket = floorBucket(start, interval); bucket < endExclusive; bucket = nextBucket(bucket, interval)) {
        count += 1;
        if (count >= stopAfter) {
            return count;
        }
    }
    return count;
}

function getBucketStarts(start: number, endExclusive: number, interval: Exclude<DataPivotInterval, 'auto'>): number[] {
    const starts: number[] = [];
    for (let bucket = floorBucket(start, interval); bucket < endExclusive; bucket = nextBucket(bucket, interval)) {
        starts.push(bucket);
        if (starts.length > DATA_PIVOT_MAX_BUCKETS) {
            return starts;
        }
    }
    return starts;
}

function floorBucket(timestamp: number, interval: Exclude<DataPivotInterval, 'auto'>): number {
    const local = new Date(timestamp + SHANGHAI_OFFSET_MS);
    const year = local.getUTCFullYear();
    const month = local.getUTCMonth();
    let day = local.getUTCDate();
    let hour = local.getUTCHours();
    let minute = local.getUTCMinutes();
    if (interval === 'month') {
        day = 1;
        hour = 0;
        minute = 0;
    } else if (interval === 'week') {
        day -= (local.getUTCDay() + 6) % 7;
        hour = 0;
        minute = 0;
    } else if (interval === 'day') {
        hour = 0;
        minute = 0;
    } else if (interval === 'hour') {
        minute = 0;
    }
    const bucket = new Date(0);
    bucket.setUTCFullYear(year, month, day);
    bucket.setUTCHours(hour, minute, 0, 0);
    return bucket.getTime() - SHANGHAI_OFFSET_MS;
}

function nextBucket(timestamp: number, interval: Exclude<DataPivotInterval, 'auto'>): number {
    if (interval === 'minute') {
        return timestamp + MINUTE_MS;
    }
    if (interval === 'hour') {
        return timestamp + 60 * MINUTE_MS;
    }
    if (interval === 'day') {
        return timestamp + 24 * 60 * MINUTE_MS;
    }
    if (interval === 'week') {
        return timestamp + 7 * 24 * 60 * MINUTE_MS;
    }
    const local = new Date(timestamp + SHANGHAI_OFFSET_MS);
    const nextMonth = new Date(0);
    nextMonth.setUTCFullYear(local.getUTCFullYear(), local.getUTCMonth() + 1, 1);
    nextMonth.setUTCHours(0, 0, 0, 0);
    return nextMonth.getTime() - SHANGHAI_OFFSET_MS;
}

function findBucketIndex(
    bucketStarts: readonly number[],
    timestamp: number,
    interval: Exclude<DataPivotInterval, 'auto'>,
): number {
    let low = 0;
    let high = bucketStarts.length - 1;
    while (low <= high) {
        const middle = Math.floor((low + high) / 2);
        const start = bucketStarts[middle];
        const end = nextBucket(start, interval);
        if (timestamp < start) {
            high = middle - 1;
        } else if (timestamp >= end) {
            low = middle + 1;
        } else {
            return middle;
        }
    }
    return -1;
}

function getBucketMidpoint(
    bucketStart: number,
    rangeEndExclusive: number,
    rangeStart: number,
    interval: Exclude<DataPivotInterval, 'auto'>,
): number {
    const start = Math.max(bucketStart, rangeStart);
    const end = Math.min(nextBucket(bucketStart, interval), rangeEndExclusive);
    return start + (end - start) / 2;
}

function formatBucketLabel(timestamp: number, interval: Exclude<DataPivotInterval, 'auto'>): string {
    const local = new Date(timestamp + SHANGHAI_OFFSET_MS);
    const month = String(local.getUTCMonth() + 1).padStart(2, '0');
    const day = String(local.getUTCDate()).padStart(2, '0');
    if (interval === 'month') {
        return `${local.getUTCFullYear()}-${month}`;
    }
    if (interval === 'week' || interval === 'day') {
        return `${month}-${day}`;
    }
    const hour = String(local.getUTCHours()).padStart(2, '0');
    if (interval === 'hour') {
        return `${month}-${day} ${hour}:00`;
    }
    const minute = String(local.getUTCMinutes()).padStart(2, '0');
    return `${month}-${day} ${hour}:${minute}`;
}

function getTypeSlice(value: unknown): Omit<DataPivotSlice, 'count'> {
    if (typeof value !== 'string' || !value.trim()) {
        return { key: 'type:empty', label: '未知类型 (空值)' };
    }
    return {
        key: `type:${JSON.stringify(value)}`,
        label: containerTypeLabel(value),
    };
}
