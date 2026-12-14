import { describe, expect, it } from 'vitest';
import { renderAdminContent, renderAdminPage } from '../src/adminWebview/view';
import type { AdminPanelState } from '../src/adminWebview/types';
import type { DataPivotAggregate } from '../src/dataPivot';

function renderPivot(aggregate: DataPivotAggregate, selectedSeries: string[] | null = null): string {
    return renderAdminContent({
        status: 'ready',
        activeTab: 'dataPivot',
        search: '',
        images: [],
        defaultImages: [],
        containers: [],
        orphanContainerIds: [],
        whitelistUsers: [],
        adminUsers: [],
        dataPivot: {
            status: 'ready',
            selection: {
                rangeStart: '2026-12-13T00:15',
                rangeEnd: '2026-12-14T01:45',
                interval: 'hour',
                selectedSeries,
            },
            intervalOptions: [
                { value: 'auto', label: '自动', disabled: false },
                { value: 'hour', label: '小时', disabled: false },
                { value: 'minute', label: '分钟', disabled: true, reason: '超过 2,000 的上限' },
            ],
            aggregate,
        },
    } as AdminPanelState);
}

const aggregate: DataPivotAggregate = {
    typeSlices: [
        { key: 'type:unknown', label: '未知类型 (<script>)', count: 2 },
        { key: 'type:empty', label: '未知类型 (空值)', count: 0 },
    ],
    giteeSlices: [
        { key: 'non-gitee', label: '未使用码云', count: 1 },
        { key: 'gitee', label: '使用码云', count: 1 },
    ],
    seriesOptions: [
        { key: 'total', label: '总创建数', axis: 'records' },
        { key: 'users', label: '去重用户数', axis: 'users' },
    ],
    series: [
        { key: 'total', label: '总创建数', axis: 'records', values: [0, 2, 0] },
        { key: 'users', label: '去重用户数', axis: 'users', values: [0, 1, 0] },
    ],
    buckets: [
        { timestamp: 1_000, bucketStart: Date.parse('2026-12-12T16:00:00Z'), start: Date.parse('2026-12-12T16:00:00Z'), end: Date.parse('2026-12-12T17:00:00Z'), label: '12-13 00:00' },
        { timestamp: 2_000, bucketStart: Date.parse('2026-12-13T04:00:00Z'), start: Date.parse('2026-12-13T04:15:00Z'), end: Date.parse('2026-12-13T05:00:00Z'), label: '12-13 12:00' },
        { timestamp: 9_000, bucketStart: Date.parse('2026-12-13T17:00:00Z'), start: Date.parse('2026-12-13T17:00:00Z'), end: Date.parse('2026-12-13T18:00:00Z'), label: '12-14 01:00' },
    ],
    resolvedInterval: 'hour',
    includedRecordCount: 2,
};

describe('data pivot Webview', () => {
    it('renders exactly two pie charts and one dual-axis line chart from aggregates', () => {
        const html = renderPivot(aggregate, ['users']);

        expect((html.match(/class="data-pivot-pie"/g) ?? [])).toHaveLength(2);
        expect((html.match(/class="data-pivot-line-chart"/g) ?? [])).toHaveLength(1);
        expect(html).toContain('未知类型 (&lt;script&gt;)');
        expect(html).toContain('50.0%');
        expect(html).toContain('0.0%');
        expect(html).toContain('data-pivot-series="users" checked');
        expect(html).toContain('data-pivot-series="total"');
        expect(html).toContain('记录数');
        expect(html).toContain('用户数');
        expect(html).toContain('data-pivot-selection="rangeStart"');
        expect(html).toContain('value="2026-12-13T00:15"');
        expect(html).toContain('超过 2,000 的上限');
        expect(html).not.toMatch(/\sstyle=/);
        expect(html).toContain('points="100,252 193.25,18 846,252"');
        expect(html).toContain('M100.00 252.00m-2.5');
    });

    it('keeps both pie charts and the line chart present for empty aggregates', () => {
        const empty: DataPivotAggregate = {
            ...aggregate,
            typeSlices: [],
            giteeSlices: [],
            seriesOptions: [],
            series: [],
            buckets: [],
            includedRecordCount: 0,
        };
        const html = renderPivot(empty);

        expect((html.match(/class="data-pivot-pie"/g) ?? [])).toHaveLength(2);
        expect((html.match(/class="data-pivot-line-chart"/g) ?? [])).toHaveLength(1);
        expect((html.match(/class="pie-empty"/g) ?? [])).toHaveLength(2);
        expect(html).toContain('暂无数据');
        const page = renderAdminPage({ status: 'loading' } as AdminPanelState, 'nonce', 'vscode-resource:');
        expect(page).toContain('.data-pivot-legend li.data-pivot-empty { display: block; white-space: nowrap; }');
    });

    it('keeps a zero-count slice aligned with the correct legend color', () => {
        const html = renderPivot({
            ...aggregate,
            giteeSlices: [
                { key: 'non-gitee', label: '未使用码云', count: 0 },
                { key: 'gitee', label: '使用码云', count: 3 },
            ],
        });
        expect(html).toMatch(/<g class="pie-segment" fill="var\(--vscode-charts-green, #89d185\)"[^>]*><circle class="pie-full"/);
        expect(html).toContain('fill="var(--vscode-charts-green, #89d185)" /></svg><span>使用码云</span>');
    });

    it('fits the chart without scrolling and renders every rotated time label', () => {
        const buckets = Array.from({ length: 24 }, (_unused, index) => ({
            timestamp: Date.UTC(2026, 11, 12, 16 + index, 30),
            bucketStart: Date.UTC(2026, 11, 12, 16 + index),
            start: Date.UTC(2026, 11, 12, 16 + index),
            end: Date.UTC(2026, 11, 12, 17 + index),
            label: `12-13 ${String(index).padStart(2, '0')}:00`,
        }));
        const series = aggregate.series.map(item => ({ ...item, values: buckets.map(() => 0) }));
        const html = renderPivot({ ...aggregate, buckets, series });

        expect((html.match(/class="chart-x-tick"/g) ?? [])).toHaveLength(24);
        expect((html.match(/class="chart-x-label"/g) ?? [])).toHaveLength(24);
        expect(html).toContain('2026-12-13 00:00');
        expect(html).toContain('2026-12-13 12:00');
        expect(html).toContain('2026-12-13 23:00');
        expect(html).toContain('data-pivot-chart-frame');
        expect(html).not.toContain('data-pivot-chart-scroll');
        expect(html).toContain('width="900"');
        expect(html).toContain('transform="rotate(-80 ');
        expect(html).toContain('data-pivot-chart-overlay');
        expect(html).not.toContain('data-chart-tooltip');
    });

    it('uses native SVG titles containing only the hovered line and bucket value', () => {
        const html = renderPivot(aggregate);
        const titles = [...html.matchAll(/data-pivot-hit-series="([^"]+)" data-pivot-hit-index="(\d+)"[^>]*><title>([\s\S]*?)<\/title>/g)];
        expect(titles).toHaveLength(6);
        expect(titles.find(match => match[1] === 'total' && match[2] === '1')?.[3]).toBe(
            '2026-12-13 12:15 至 2026-12-13 13:00\n总创建数：2 条',
        );
        expect(titles.find(match => match[1] === 'users' && match[2] === '1')?.[3]).toBe(
            '2026-12-13 12:15 至 2026-12-13 13:00\n去重用户数：1 人',
        );
        expect(titles.find(match => match[1] === 'users' && match[2] === '0')?.[3]).toContain('去重用户数：0 人');
        expect(html).not.toContain('class="chart-tooltip"');

        const filtered = renderPivot({ ...aggregate, series: aggregate.series.filter(series => series.key === 'users') }, ['users']);
        expect(filtered).not.toContain('data-pivot-hit-series="total"');
        expect((filtered.match(/data-pivot-hit-series="users"/g) ?? [])).toHaveLength(3);
    });

    it('keeps a single-point line hoverable and escapes native tooltip labels', () => {
        const html = renderPivot({
            ...aggregate,
            buckets: [aggregate.buckets[1]],
            series: [{ ...aggregate.series[0], label: '<script>', values: [2] }],
        });
        expect(html).toContain('d="M 473 18 L 473 18 L 473.001 18"');
        expect(html).toContain('\n&lt;script&gt;：2 条</title>');
        expect(html).not.toContain('\n<script>：2 条</title>');
    });

    it('retains a descriptive pie tooltip for mouse hover and keyboard focus', () => {
        const html = renderPivot(aggregate);
        expect(html).toContain('tabindex="0" role="img" aria-label="未知类型 (&lt;script&gt;)：2（100.0%）"');
        expect(html).toContain('<title>未知类型 (&lt;script&gt;)：2（100.0%）</title>');
    });

    it('labels a cross-year week using the natural bucket start year', () => {
        const html = renderPivot({
            ...aggregate,
            resolvedInterval: 'week',
            buckets: [{
                bucketStart: Date.parse('2025-12-28T16:00:00Z'),
                start: Date.parse('2025-12-31T16:00:00Z'),
                end: Date.parse('2026-01-04T16:00:00Z'),
                timestamp: Date.parse('2026-01-02T16:00:00Z'),
                label: '12-29',
            }],
            series: [],
        });
        expect(html).toContain('2025-12-29</text>');
    });
});
