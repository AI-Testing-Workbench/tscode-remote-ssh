import type {
    AdminContainerResponse,
    AdminStateResponse,
    ContainerLimitResponse,
    ContainerCreationTypeValue,
    ImageListItem,
} from '../api/models';
import { getFileBrowserFrameSource } from '../filebrowserBridge';
import { isValidContainerLimitResponse } from './resourceLimits';
import { ADMIN_WEBVIEW_SCRIPT } from './script';
import {
    ADMIN_CONTAINER_TYPES,
    ADMIN_DEFAULT_IMAGE_GROUPS,
    containerTypeLabel,
    defaultImageGroupLabel,
    defaultImageTypeForContainer,
} from './containerTypes';
import type { AdminDataPivotState, AdminDefaultImage, AdminMaintenanceState, AdminPanelState, AdminRenewSettingsState, AdminTab, AdminVolumeState } from './types';
import type { DataPivotAggregate, DataPivotSelection } from '../dataPivot';
import { MAINTENANCE_TYPES, type KnownMaintenanceType } from '../maintenanceTypes';

interface SelectOption {
    value: string;
    label: string;
    selected?: boolean;
    disabled?: boolean;
}

interface MaintenanceTypeViewHandler {
    renderFormFields(): string;
    inspectTemplate(template: unknown): { valid: boolean; searchText: string; summary: string };
    serializeTemplate(template: unknown): unknown | undefined;
}

const maintenanceTypeViewHandlers = {
    api_maintenance: {
        renderFormFields: () => `<label>开始时间<input data-field="startTime" data-persist-key="maintenance.startTime" type="datetime-local" required></label>
            <label>结束时间<input data-field="endTime" data-persist-key="maintenance.endTime" type="datetime-local" required></label>
            <fieldset class="maintenance-api-field"><legend>维护 API</legend><span class="maintenance-api-select select-wrap custom-select" data-custom-select data-multi-select>
                <button class="select-trigger" type="button" data-select-trigger aria-haspopup="listbox" aria-expanded="false"><span data-select-label>请选择待维护的 API</span><span class="select-trigger-arrow" aria-hidden="true"></span></button>
                <span class="select-menu" data-select-menu role="listbox" aria-label="待维护的 API" aria-multiselectable="true">
                    <button class="select-option" type="button" role="option" data-select-option data-multi-select-option data-select-value="user_create" aria-checked="false"><span class="maintenance-api-check" aria-hidden="true"></span>用户创建 API</button>
                    <button class="select-option" type="button" role="option" data-select-option data-multi-select-option data-select-value="admin_create" aria-checked="false"><span class="maintenance-api-check" aria-hidden="true"></span>管理员创建 API</button>
                </span>
                <span class="maintenance-api-fields" aria-hidden="true"><input data-field="apiRanges" data-persist-key="maintenance.apiRanges.user" type="checkbox" value="user_create"><input data-field="apiRanges" data-persist-key="maintenance.apiRanges.admin" type="checkbox" value="admin_create"></span>
            </span></fieldset>`,
        inspectTemplate: template => {
            if (!isKnownApiMaintenanceTemplate(template)) {
                return { valid: false, searchText: renderMaintenanceTemplateJson(template), summary: `<pre class="maintenance-template">${escapeHtml(renderMaintenanceTemplateJson(template))}</pre>` };
            }
            const apiRanges = template.api_ranges;
            const summary = `<span><small>开始时间</small><strong>${escapeHtml(formatMaintenanceBeijingTime(template.start_at))}</strong></span><span><small>结束时间</small><strong>${escapeHtml(formatMaintenanceBeijingTime(template.end_at))}</strong></span><span><small>维护 API</small><strong>${escapeHtml(apiRanges.map(maintenanceApiLabel).join('、'))}</strong></span>`;
            return { valid: true, searchText: `${formatMaintenanceBeijingTime(template.start_at)} ${formatMaintenanceBeijingTime(template.end_at)} ${apiRanges.map(maintenanceApiLabel).join(' ')} ${apiRanges.join(' ')}`, summary };
        },
        serializeTemplate: template => isKnownApiMaintenanceTemplate(template) ? {
            ...template,
            start_at: `${formatMaintenanceBeijingTime(template.start_at).replace(' ', 'T')}:00+08:00`,
            end_at: `${formatMaintenanceBeijingTime(template.end_at).replace(' ', 'T')}:00+08:00`,
        } : undefined,
    },
} satisfies Record<KnownMaintenanceType, MaintenanceTypeViewHandler>;

const TASK_TYPE_DESCRIPTIONS: Record<number, string> = {
    0: '低码自动化任务',
    1: '低码自动化重跑任务',
    2: '并发执行集任务',
    3: '移动端执行集任务',
    4: '高码自动化任务',
    5: '移动端重跑任务',
    6: '高码自动化重跑任务',
};

export function renderAdminPage(state: AdminPanelState, nonce: string, cspSource: string): string {
    const frameSource = getVolumeFrameSource(state.volume);
    const frameDirective = frameSource ? `frame-src ${escapeCspToken(frameSource)};` : 'frame-src \'none\';';
    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${cspSource} 'nonce-${nonce}'; script-src 'nonce-${nonce}'; ${frameDirective} object-src 'none'; base-uri 'none'; form-action 'none';">
    <style nonce="${nonce}">${ADMIN_CSS}</style>
</head>
<body>
    ${renderAdminContent(state)}
    <script nonce="${nonce}">${ADMIN_WEBVIEW_SCRIPT}</script>
</body>
</html>`;
}

export function renderAdminContent(state: AdminPanelState): string {
    return state.status === 'ready' ? renderReadyPage(state) : renderStatusPage(state);
}

function renderStatusPage(state: AdminPanelState): string {
    if (state.status === 'loading') {
        return '<main class="status-page"><div class="status-card"><span class="spinner" aria-hidden="true"></span><h1>正在加载管理员页面</h1><p>正在校验权限和读取数据...</p></div></main>';
    }

    const title = state.status === 'forbidden' ? '无权访问管理员页面' : '管理员页面加载失败';
    const message = state.error ?? '后端 云端沙箱 管理服务暂时不可用';
    return `<main class="status-page"><div class="status-card error-card">
        <span class="status-icon" aria-hidden="true">!</span>
        <h1>${escapeHtml(title)}</h1>
        <p>${escapeHtml(message)}</p>
        ${state.status === 'forbidden' ? '' : '<button class="primary-button" type="button" data-action="retry">重新加载</button>'}
    </div></main>`;
}

function renderReadyPage(state: AdminPanelState): string {
    const autoDeleteFailedContainers = isValidContainerLimitResponse(state.limit)
        ? state.limit.delete_failed_container
        : undefined;
    const autoDeleteFailedContainersLabel = typeof autoDeleteFailedContainers === 'boolean'
        ? autoDeleteFailedContainers ? '已开启' : '已关闭'
        : '状态未知';
    return `<main class="admin-shell" data-patch-key="admin-root">
        <header class="page-header" data-patch-key="page-header">
            <h1>管理员页面</h1>
            <div class="page-header-actions">
                <button class="tonal-button" type="button" data-action="openK8sDashboard">K8S集群资源情况</button>
                <button class="tonal-button" type="button" data-action="toggleFailedContainerDeletion" aria-pressed="${autoDeleteFailedContainers === true}" ${typeof autoDeleteFailedContainers === 'boolean' ? '' : 'disabled'}>自动删除失败容器 (${autoDeleteFailedContainersLabel})</button>
                <button class="tonal-button" type="button" data-action="refresh">刷新</button>
            </div>
        </header>
        ${renderStats(state.stats, state.limit, state.orphanContainerIds)}
        ${renderDefaultBanners(state.defaultImages, state.images)}
        ${renderLimitForm(state.limit)}
        ${renderRenewSettingsForm(state.renewSettings)}
        <nav class="tab-bar" data-patch-key="tab-bar">
            ${renderTabButton('images', '镜像管理', state.activeTab)}
            ${renderTabButton('containers', '容器管理', state.activeTab)}
            ${renderTabButton('volume', '卷管理', state.activeTab)}
            ${renderTabButton('waitingQueue', '排队队列', state.activeTab)}
            ${renderTabButton('maintenance', '维护管理', state.activeTab)}
            ${renderTabButton('whitelist', '白名单用户管理', state.activeTab)}
            ${renderTabButton('adminUsers', '管理员用户管理', state.activeTab)}
            ${renderTabButton('dataPivot', '数据透视', state.activeTab)}
        </nav>
        ${renderTabContent(state)}
        ${renderLogModal()}
    </main>`;
}

function renderTabButton(tab: AdminTab, label: string, activeTab: AdminTab): string {
    const active = tab === activeTab;
    return `<button class="tab-button${active ? ' active' : ''}" type="button" data-action="tab" data-tab="${tab}" aria-selected="${active}">${label}</button>`;
}

function renderTabContent(state: AdminPanelState): string {
    switch (state.activeTab) {
        case 'images':
            return renderImagesTab(state.images, state.defaultImages, state.selectedImageFilename, state.search, state.containers);
        case 'containers':
            return renderContainersTab(state.containers, state.images, state.defaultImages, state.search, state.processingServiceIds, state.limit);
        case 'volume':
            return renderVolumeTab(state.volume);
        case 'whitelist':
            return renderUsersTab('whitelist', '白名单用户', state.whitelistUsers.map(user => ({
                userId: user.user_id,
                containerLimit: user.container_limit,
            })), state.search);
        case 'adminUsers':
            return renderUsersTab('admin', '管理员用户', state.adminUsers.map(userId => ({ userId })), state.search);
        case 'waitingQueue':
            return renderWaitingQueueTab(state.waitingQueue);
        case 'maintenance':
            return renderMaintenanceTab(state.maintenance);
        case 'dataPivot':
            return renderDataPivotTab(state.dataPivot);
    }
}

function renderWaitingQueueTab(queue: AdminPanelState['waitingQueue']): string {
    const current = queue ?? { status: 'idle' as const, items: [] };
    if (current.status === 'idle' || current.status === 'loading' || current.status === 'error' && !current.items.length) {
        const loading = current.status !== 'error';
        return `<section class="tab-panel" data-tab-panel data-patch-key="tab-waitingQueue" aria-labelledby="waiting-queue-tab">
            <div class="section-heading"><h2 id="waiting-queue-tab">排队队列</h2></div>
            <div class="volume-status-card${loading ? '' : ' volume-error-card'}" role="status">
                ${loading ? '<span class="spinner" aria-hidden="true"></span>' : '<span class="volume-status-icon error" aria-hidden="true">!</span>'}
                <h3>${loading ? '正在读取排队队列' : '排队队列暂时无法加载'}</h3>
                ${current.error ? `<p>${escapeHtml(current.error)}</p>` : ''}
                ${loading ? '' : '<button class="primary-button" type="button" data-action="retryWaitingQueue">重新加载</button>'}
            </div>
        </section>`;
    }
    const rows = current.items.map((item, index) => `<article class="resource-row waiting-queue-row searchable" data-patch-key="waiting-queue:${escapeAttribute(item.service_id)}" data-search-text="${escapeAttribute(item.user_id)}">
        <div class="resource-main"><span class="waiting-queue-index">${index + 1}</span><strong>${escapeHtml(item.user_id)}</strong></div>
        <button class="small-button danger-button" type="button" data-action="deleteWaitingQueueItem" data-service-id="${escapeAttribute(item.service_id)}">删除</button>
    </article>`).join('');
    return `<section class="tab-panel" data-tab-panel data-patch-key="tab-waitingQueue" aria-labelledby="waiting-queue-tab">
        <div class="section-heading"><h2 id="waiting-queue-tab">排队队列 <span class="count-badge tag">${current.items.length} 个</span></h2></div>
        ${current.error ? `<p class="limit-validation-error" role="alert">${escapeHtml(current.error)} <button class="small-button" type="button" data-action="retryWaitingQueue">重试</button></p>` : ''}
        ${renderSearchBox('搜索用户 ID', '')}
        <div data-list-controls data-list-kind="waitingQueue" data-page="1" hidden></div>
        <div class="resource-list" data-resource-list><div class="resource-items" data-resource-items>${rows}</div>
            ${current.items.length ? '<p class="empty-message" data-empty-search hidden>没有找到符合搜索条件的排队请求。</p>' : '<p class="empty-message" data-empty-data>当前暂无排队请求</p>'}
        </div>
    </section>`;
}

function renderDataPivotTab(dataPivot: AdminDataPivotState | undefined): string {
    const current = dataPivot;
    const selection = current?.selection;
    const aggregate = current?.aggregate;
    const message = current?.status === 'error' ? current.error ?? '历史数据暂时无法加载。'
        : current?.status === 'ready' ? `已统计 ${aggregate?.includedRecordCount ?? 0} 条历史记录。`
            : current?.status === 'idle' ? '切换到数据透视后将读取历史数据。' : '正在读取历史数据...';
    const intervalOptions = current?.intervalOptions ?? [];
    const intervals = intervalOptions.map(option => `<option value="${escapeAttribute(option.value)}"${option.value === selection?.interval ? ' selected' : ''}${option.disabled ? ' disabled' : ''}>${escapeHtml(option.label)}${option.disabled && option.reason ? `（${escapeHtml(option.reason)}）` : ''}</option>`).join('');
    return `<section class="tab-panel data-pivot-panel" data-tab-panel="dataPivot" data-pivot-status="${current?.status ?? 'idle'}" aria-label="数据透视">
        <p class="data-pivot-status" role="status">${escapeHtml(message)}${current?.status === 'error' && current.errorKind === 'request' ? ' <button class="small-button" type="button" data-action="retryDataPivot">重试</button>' : ''}</p>
        <div class="data-pivot-controls" aria-label="数据透视筛选条件">
            <label>起始时间<input type="datetime-local" data-pivot-selection="rangeStart" value="${escapeAttribute(selection?.rangeStart ?? '')}"></label>
            <label>结束时间<input type="datetime-local" data-pivot-selection="rangeEnd" value="${escapeAttribute(selection?.rangeEnd ?? '')}"></label>
            <label>时间间隔<select data-pivot-selection="interval">${intervals}</select></label>
        </div>
        ${current?.status === 'ready' && aggregate ? renderDataPivotCharts(aggregate, selection) : ''}
    </section>`;
}

function renderDataPivotCharts(aggregate: DataPivotAggregate, selection?: DataPivotSelection): string {
    const checked = (key: string): boolean => selection?.selectedSeries === null || selection?.selectedSeries === undefined
        ? true : selection.selectedSeries.includes(key);
    const series = aggregate.seriesOptions.map((option, index) => `<label class="data-pivot-series"><input type="checkbox" data-pivot-series="${escapeAttribute(option.key)}"${checked(option.key) ? ' checked' : ''}><svg class="series-swatch" viewBox="0 0 12 12" aria-hidden="true"><circle cx="6" cy="6" r="5" fill="${DATA_PIVOT_COLORS[index % DATA_PIVOT_COLORS.length]}" /></svg>${escapeHtml(option.label)}</label>`).join('');
    return `<div class="data-pivot-pies">
        ${renderPieChart('按容器类型', aggregate.typeSlices)}
        ${renderPieChart('按是否使用码云', aggregate.giteeSlices)}
    </div>
    <section class="data-pivot-line-card" aria-label="创建趋势折线图">
        <div class="data-pivot-series-list" aria-label="折线系列">${series || '<span class="data-pivot-empty">暂无数据</span>'}</div>
        ${renderLineChart(aggregate)}
    </section>`;
}

const DATA_PIVOT_COLORS = ['var(--vscode-charts-blue, #3794ff)', 'var(--vscode-charts-green, #89d185)', 'var(--vscode-charts-yellow, #cca700)', 'var(--vscode-charts-orange, #d18616)', 'var(--vscode-charts-purple, #b180d7)', 'var(--vscode-charts-red, #f14c4c)', 'var(--vscode-charts-cyan, #4ec9b0)', 'var(--vscode-charts-foreground, #cccccc)'];

function renderPieChart(title: string, slices: DataPivotAggregate['typeSlices']): string {
    const total = slices.reduce((sum, slice) => sum + slice.count, 0);
    let angle = -Math.PI / 2;
    const paths = slices.map((slice, index) => {
        if (slice.count <= 0) {
            return '';
        }
        const share = slice.count / total;
        const next = angle + share * Math.PI * 2;
        const large = share > 0.5 ? 1 : 0;
        const path = share >= 1 ? '<circle class="pie-full" cx="60" cy="60" r="48" />'
            : `<path class="pie-slice" d="M 60 60 L ${60 + 48 * Math.cos(angle)} ${60 + 48 * Math.sin(angle)} A 48 48 0 ${large} 1 ${60 + 48 * Math.cos(next)} ${60 + 48 * Math.sin(next)} Z" stroke="var(--surface-raised)" stroke-width="1" />`;
        const description = `${slice.label}：${slice.count}（${(share * 100).toFixed(1)}%）`;
        const output = `<g class="pie-segment" fill="${DATA_PIVOT_COLORS[index % DATA_PIVOT_COLORS.length]}" tabindex="0" role="img" aria-label="${escapeAttribute(description)}">${path}<title>${escapeHtml(description)}</title></g>`;
        angle = next;
        return output;
    }).join('');
    const legend = slices.map((slice, index) => `<li><svg class="pie-legend-swatch" viewBox="0 0 12 12" aria-hidden="true"><circle cx="6" cy="6" r="5" fill="${DATA_PIVOT_COLORS[index % DATA_PIVOT_COLORS.length]}" /></svg><span>${escapeHtml(slice.label)}</span><strong>${slice.count} (${total ? (slice.count / total * 100).toFixed(1) : '0.0'}%)</strong></li>`).join('');
    return `<section class="data-pivot-chart-card"><h3>${escapeHtml(title)}</h3><div class="data-pivot-pie-content"><svg class="data-pivot-pie" viewBox="0 0 120 120" role="img" aria-label="${escapeAttribute(title)}饼图：${total ? '有数据' : '暂无数据'}">${paths || '<circle class="pie-empty" cx="60" cy="60" r="48" />'}</svg><ul class="data-pivot-legend">${legend || '<li class="data-pivot-empty">暂无数据</li>'}</ul></div></section>`;
}

function renderLineChart(aggregate: DataPivotAggregate): string {
    const width = 900;
    const height = 360;
    const left = 100;
    const right = 54;
    const top = 18;
    const bottom = 108;
    const plotWidth = width - left - right;
    const plotHeight = height - top - bottom;
    const timestamps = aggregate.buckets.map(bucket => bucket.timestamp);
    const minTime = timestamps[0] ?? 0;
    const maxTime = timestamps[timestamps.length - 1] ?? minTime;
    const x = (timestamp: number, index: number): number => maxTime === minTime
        ? left + (timestamps.length > 1 ? index * plotWidth / (timestamps.length - 1) : plotWidth / 2)
        : left + (timestamp - minTime) / (maxTime - minTime) * plotWidth;
    const maxValue = (axis: 'records' | 'users'): number => aggregate.series
        .filter(item => item.axis === axis)
        .reduce((maximum, item) => item.values.reduce((current, value) => Math.max(current, value), maximum), 1);
    const recordMax = maxValue('records');
    const userMax = maxValue('users');
    const grid = Array.from({ length: 5 }, (_value, index) => {
        const y = top + index * plotHeight / 4;
        return `<g class="chart-grid"><line x1="${left}" y1="${y}" x2="${width - right}" y2="${y}" /><text x="${left - 9}" y="${y + 4}" text-anchor="end">${Math.round(recordMax * (4 - index) / 4)}</text><text x="${width - right + 9}" y="${y + 4}">${Math.round(userMax * (4 - index) / 4)}</text></g>`;
    }).join('');
    const lines = aggregate.series.map((item, seriesIndex) => {
        const max = item.axis === 'users' ? userMax : recordMax;
        const points = item.values.map((value, index) => `${x(timestamps[index], index)},${top + plotHeight - value / max * plotHeight}`).join(' ');
        const colorIndex = aggregate.seriesOptions.findIndex(option => option.key === item.key);
        const markers = item.values.map((value, index) => {
            const markerX = x(timestamps[index], index).toFixed(2);
            const markerY = (top + plotHeight - value / max * plotHeight).toFixed(2);
            return `M${markerX} ${markerY}m-2.5 0a2.5 2.5 0 1 0 5 0a2.5 2.5 0 1 0-5 0`;
        }).join('');
        return `<g class="chart-series" data-series-key="${escapeAttribute(item.key)}" stroke="${DATA_PIVOT_COLORS[(colorIndex < 0 ? seriesIndex : colorIndex) % DATA_PIVOT_COLORS.length]}"><polyline class="chart-line" points="${points}" /><path class="chart-point" d="${markers}" /></g>`;
    }).join('');
    const labelAngle = aggregate.buckets.length <= 9 ? -45 : aggregate.buckets.length <= 30 ? -80 : -88;
    const labels = aggregate.buckets.map((bucket, index) => {
        const position = x(bucket.timestamp, index);
        const year = new Date(bucket.bucketStart + 8 * 60 * 60 * 1000).getUTCFullYear();
        const text = aggregate.resolvedInterval === 'month' ? bucket.label : `${year}-${bucket.label}`;
        const y = height - bottom + 10;
        const label = `<text class="chart-x-label" x="${position}" y="${y}" text-anchor="end" transform="rotate(${labelAngle} ${position} ${y})">${escapeHtml(text)}</text>`;
        return `<g class="chart-x-tick"><line x1="${position}" y1="${height - bottom}" x2="${position}" y2="${height - bottom + 5}" />${label}</g>`;
    }).join('');
    const formatTime = (timestamp: number): string => new Date(timestamp + 8 * 60 * 60 * 1000).toISOString().slice(0, 16).replace('T', ' ');
    const hoverAreas = aggregate.series.map(series => {
        const max = series.axis === 'users' ? userMax : recordMax;
        const point = (index: number): { x: number; y: number } => ({
            x: x(timestamps[index], index),
            y: top + plotHeight - series.values[index] / max * plotHeight,
        });
        return aggregate.buckets.map((bucket, index) => {
            const current = point(index);
            const previous = index > 0 ? point(index - 1) : current;
            const next = index < aggregate.buckets.length - 1 ? point(index + 1) : current;
            const start = { x: (previous.x + current.x) / 2, y: (previous.y + current.y) / 2 };
            const end = { x: (next.x + current.x) / 2, y: (next.y + current.y) / 2 };
            const path = `M ${start.x} ${start.y} L ${current.x} ${current.y} L ${end.x === start.x && end.y === start.y ? end.x + 0.001 : end.x} ${end.y}`;
            const title = `${formatTime(bucket.start)} 至 ${formatTime(bucket.end)}\n${series.label}：${series.values[index]}${series.axis === 'users' ? ' 人' : ' 条'}`;
            return `<path class="chart-interaction" data-pivot-chart-overlay data-pivot-hit-series="${escapeAttribute(series.key)}" data-pivot-hit-index="${index}" d="${path}"><title>${escapeHtml(title)}</title></path>`;
        }).join('');
    }).join('');
    const chartData = JSON.stringify({ width, height, left, top, plotWidth, plotHeight, recordMax, userMax, buckets: aggregate.buckets, series: aggregate.series, seriesOptions: aggregate.seriesOptions, resolvedInterval: aggregate.resolvedInterval });
    return `<div class="data-pivot-chart-frame" data-pivot-chart-frame>
        <svg class="data-pivot-line-chart" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" role="img" aria-label="按时间的创建数量和去重用户数折线图" data-pivot-chart="${escapeAttribute(chartData)}"><text class="chart-axis-title" x="${left}" y="12">记录数</text><text class="chart-axis-title" x="${width - right}" y="12" text-anchor="end">用户数</text>${grid}<line class="chart-axis" x1="${left}" y1="${top}" x2="${left}" y2="${height - bottom}" /><line class="chart-axis" x1="${width - right}" y1="${top}" x2="${width - right}" y2="${height - bottom}" />${lines}${labels}${hoverAreas}<circle class="chart-hover-point" data-chart-hover-point r="5" visibility="hidden" pointer-events="none" /></svg>
    </div>`;
}

function renderVolumeTab(volume: AdminVolumeState | undefined): string {
    const current = volume ?? { status: 'idle' as const };
    let body: string;
    switch (current.status) {
        case 'loading':
            body = renderVolumeStatusCard('loading', '正在读取卷配置', '正在验证卷状态和嵌入地址...', false);
            break;
        case 'disabled':
            body = renderVolumeStatusCard('disabled', '卷未启用', '后端尚未配置可用的 FileBrowser Quantum 设置。', false);
            break;
        case 'external':
            body = renderVolumeExternal(current);
            break;
        case 'error':
            body = renderVolumeStatusCard('error', '卷管理暂时不可用', current.error ?? '卷配置或 FileBrowser Quantum 页面无法加载。', true);
            break;
        case 'ready':
            body = renderVolumeFrame(current);
            break;
        case 'idle':
        default:
            body = renderVolumeStatusCard('loading', '等待读取卷配置', '等待读取卷配置中...', true);
            break;
    }
    return `<section class="tab-panel volume-panel" data-tab-panel data-patch-key="tab-volume" aria-labelledby="volume-tab">
        <div class="section-heading"><h2 id="volume-tab">卷管理</h2><span class="tag">FileBrowser Quantum</span></div>
        ${body}
    </section>`;
}

function renderVolumeStatusCard(status: 'loading' | 'disabled' | 'error', title: string, message: string, retry: boolean): string {
    const isError = status === 'error';
    return `<div class="volume-status-card${isError ? ' volume-error-card' : ''}" data-volume-status="${status}">
        ${status === 'loading' ? '<span class="spinner" aria-hidden="true"></span>' : `<span class="volume-status-icon${isError ? ' error' : ''}" aria-hidden="true">${isError ? '!' : 'i'}</span>`}
        <h3>${escapeHtml(title)}</h3>
        <p>${escapeHtml(message)}</p>
        ${retry ? '<button class="primary-button" type="button" data-action="retryVolume">重新加载</button>' : ''}
    </div>`;
}

function renderVolumeFrame(volume: AdminVolumeState): string {
    if (!volume.frameUrl || !isSafeFrameUrl(volume.frameUrl)) {
        return renderVolumeStatusCard('error', '卷管理暂时不可用', 'FileBrowser Quantum 地址无效。', true);
    }
    return `<div class="volume-frame-card" data-volume-frame-card>
        <div class="volume-frame-shell" data-volume-frame-shell>
            <div class="volume-frame-loading" data-volume-frame-loading><span class="spinner" aria-hidden="true"></span><span>正在加载 FileBrowser Quantum 页面...</span></div>
            <iframe data-volume-frame data-volume-frame-mode="${escapeAttribute(volume.frameMode ?? 'bridge')}" src="${escapeAttribute(volume.frameUrl)}" title="FileBrowser 卷管理" referrerpolicy="no-referrer"></iframe>
            <div class="volume-frame-error" data-volume-frame-error hidden>
                <span class="volume-status-icon error" aria-hidden="true">!</span>
                <strong>FileBrowser Quantum 页面无法加载</strong>
                <p>请检查地址、网络连接以及页面是否允许嵌入。</p>
                <button class="primary-button" type="button" data-action="retryVolume">重新加载</button>
            </div>
        </div>
    </div>`;
}

function renderVolumeExternal(volume: AdminVolumeState): string {
    if (!volume.externalUrl || !isSafeFrameUrl(volume.externalUrl)) {
        return renderVolumeStatusCard('error', '卷管理暂时不可用', 'FileBrowser Quantum 地址无效。', true);
    }
    return `<div class="volume-status-card volume-external-card" data-volume-status="external">
        <span class="volume-status-icon" aria-hidden="true">i</span>
        <h3>FileBrowser Quantum 无法在插件内登录</h3>
        <p>仅配置 API Key，插件无法完成网页登录。请前往浏览器访问。</p>
        <button class="primary-button" type="button" data-action="openVolumeBrowser">在浏览器中打开</button>
    </div>`;
}

function isSafeFrameUrl(value: string): boolean {
    try {
        getFileBrowserFrameSource(value);
        return true;
    } catch {
        return false;
    }
}

function getVolumeFrameSource(volume: AdminVolumeState | undefined): string | undefined {
    if (!volume || volume.status !== 'ready' || !volume.frameUrl || !isSafeFrameUrl(volume.frameUrl)) {
        return undefined;
    }
    try {
        return getFileBrowserFrameSource(volume.frameUrl);
    } catch {
        return undefined;
    }
}

function escapeCspToken(value: string): string {
    return /^[a-z][a-z\d+.-]*:\/\/[^\s;]+$/i.test(value) ? value : '\'none\'';
}

function renderDefaultBanners(defaultImages: AdminDefaultImage[], images: ImageListItem[]): string {
    const banners = defaultImages.map(entry => renderDefaultBanner(entry, images)).join('');
    return `<div class="default-banners" data-patch-key="default-images">${banners}</div>`;
}

function renderDefaultBanner(defaultImage: AdminDefaultImage, images: ImageListItem[]): string {
    const imageExists = Boolean(defaultImage.fullName && images.some(image => image.full_name === defaultImage.fullName));
    const missingDefault = Boolean(defaultImage.fullName && !imageExists);
    const stateClass = !defaultImage.fullName ? ' danger' : missingDefault ? ' warning' : '';
    const stateTag = defaultImage.fullName && !imageExists
        ? '<span class="tag warning-tag">默认镜像不存在</span>'
        : !defaultImage.fullName
            ? '<span class="tag danger-tag">默认镜像未配置</span>'
            : '';
    const imageNameTitle = defaultImage.fullName
        ? ` title="${escapeAttribute(defaultImage.fullName)}"`
        : '';
    const imageName = defaultImage.fullName ? escapeHtml(defaultImage.fullName) : '请及时设置默认镜像';
    return `<div class="stat-card default-banner overview-card${stateClass}" data-patch-key="default-image:${escapeAttribute(defaultImage.type)}" data-default-image-type="${escapeAttribute(defaultImage.type)}">
        <div class="default-image-copy">
            <div class="default-image-line"><span class="default-label">${escapeHtml(defaultImageGroupLabel(defaultImage.type))}</span><strong class="default-image-name"${imageNameTitle}>${imageName}</strong></div>
        </div>
        ${stateTag}
    </div>`;
}

function renderImagesTab(
    images: ImageListItem[],
    defaultImages: AdminDefaultImage[],
    selectedImageFilename?: string,
    search = '',
    containers: AdminContainerResponse[] = [],
): string {
    const imageUsage = new Map<string, number>();
    containers.forEach(container => imageUsage.set(container.image, (imageUsage.get(container.image) ?? 0) + 1));
    const rows = images.map(image => renderImageRow(image, defaultImages, imageUsage.get(image.full_name) ?? 0)).join('');
    const empty = images.length ? '' : '<p class="empty-message" data-empty-data>暂无镜像数据</p>';
    const emptySearch = images.length ? '<p class="empty-message" data-empty-search hidden>没有匹配的镜像</p>' : '';
    return `<section class="tab-panel" data-tab-panel data-patch-key="tab-images" aria-labelledby="images-tab">
        <div class="section-heading"><h2 id="images-tab">镜像管理 <span class="count-badge tag">${images.length} 个</span></h2></div>
        <details class="image-upload-card collapsible-card" data-form="uploadImage">
            <summary class="collapsible-summary"><strong>上传镜像</strong><span>导入镜像文件并可选推送至注册表 (镜像仓库)</span><span class="collapse-chevron" aria-hidden="true"></span></summary>
            <div class="upload-body">
                <div class="upload-file-row">
                    <button class="tonal-button" type="button" data-action="selectImageFile">选择镜像文件</button>
                    <span class="selected-file" data-selected-file>${escapeHtml(selectedImageFilename ?? '未选择镜像文件')}</span>
                </div>
                <div class="upload-target-row">
                    <label>注册表 (镜像仓库)<input data-field="registry" data-persist-key="upload.registry" type="text" placeholder="127.0.0.1:5000"></label>
                    <label>命名空间<input data-field="namespace" data-persist-key="upload.namespace" type="text" placeholder="testagent"></label>
                </div>
                <div class="upload-actions-row">
                    <button class="primary-button" type="button" data-action="uploadImage">上传镜像</button>
                    <label class="check-button"><input data-field="autoPush" data-persist-key="upload.autoPush" type="checkbox" checked>同时推送至注册表 (镜像仓库)</label>
                </div>
            </div>
        </details>
        ${renderSearchBox('搜索镜像...', search)}
        ${renderListControls('images')}
        <div class="resource-list image-list" data-resource-list><div class="resource-items" data-resource-items>${rows}</div>${empty}${emptySearch}</div>
    </section>`;
}

function renderImageRow(image: ImageListItem, defaultImages: AdminDefaultImage[], containerCount: number): string {
    const imageStatus = image.status.toLowerCase();
    const defaultTypes = defaultImageTypes(image.full_name, defaultImages);
    const isDefault = defaultTypes.length > 0;
    const showFallbackDefaultStatus = !isDefault && imageStatus === 'default';
    const status = isDefault || imageStatus === 'default' ? 'default' : '';
    const usageTag = containerCount > 0 ? `<span class="image-usage tag">被 ${containerCount} 个容器使用中</span>` : '';
    const defaultTags = defaultTypes
        .map(type => `<span class="tag default-type-tag" data-container-type="${escapeAttribute(type)}">默认·${escapeHtml(containerTypeLabel(type))}</span>`)
        .join('');
    const searchText = [image.full_name, image.registry, image.namespace, image.name, image.version, status ? imageStatusLabel(status) : '']
        .concat(defaultTypes.map(containerTypeLabel))
        .join(' ');
    const defaultActions = ADMIN_DEFAULT_IMAGE_GROUPS.map(({ type, label }) => {
        if (defaultTypes.includes(type)) {
            return `<button class="small-button tonal-button" type="button" data-action="unsetDefaultImage" data-full-name="${escapeAttribute(image.full_name)}" data-type="${type}">取消默认·${escapeHtml(label)}</button>`;
        }
        return `<button class="small-button" type="button" data-action="setDefaultImage" data-full-name="${escapeAttribute(image.full_name)}" data-type="${type}">设为默认·${escapeHtml(label)}</button>`;
    }).join('');
    return `<article class="resource-row image-row searchable" data-patch-key="image:${escapeAttribute(image.full_name)}" data-search-text="${escapeAttribute(searchText)}" data-filter-status="${escapeAttribute(status)}" data-sort-name="${escapeAttribute(image.full_name)}" data-sort-status="${escapeAttribute(status)}" data-sort-size="${image.size}" data-sort-created="${escapeAttribute(image.created_at)}">
        <div class="resource-main"><div class="image-title"><strong>${escapeHtml(image.full_name)}</strong>${showFallbackDefaultStatus ? `<span class="status-chip tag ${statusClass(status)}">${escapeHtml(imageStatusLabel(status))}</span>` : ''}${defaultTags}<span class="image-size tag">${formatBytes(image.size)}</span>${usageTag}</div></div>
        <div class="row-actions">
            <button class="small-button" type="button" data-action="pushImage" data-full-name="${escapeAttribute(image.full_name)}">推送</button>
            ${defaultActions}
            <button class="small-button danger-button" type="button" data-action="deleteImage" data-full-name="${escapeAttribute(image.full_name)}" ${isDefault ? 'disabled' : ''}>删除</button>
            <label class="row-check check-button${isDefault ? ' disabled' : ''}"><input data-field="alsoRegistry" data-persist-key="image.${escapeAttribute(image.full_name)}.alsoRegistry" type="checkbox" checked${isDefault ? ' disabled' : ''}>同步推送至注册表 (镜像仓库)</label>
        </div>
    </article>`;
}

function defaultImageTypes(fullName: string, defaultImages: AdminDefaultImage[]): string[] {
    return defaultImages
        .filter(entry => entry.fullName === fullName)
        .map(entry => entry.type);
}

function renderContainersTab(
    containers: AdminContainerResponse[],
    images: ImageListItem[],
    defaultImages: AdminDefaultImage[],
    search = '',
    processingServiceIds: string[] = [],
    limit?: ContainerLimitResponse,
): string {
    const resourceDefaults = isValidContainerLimitResponse(limit) ? limit : undefined;
    const processing = new Set(processingServiceIds);
    const records = containers.map(container => renderContainerMetadata(container));
    const initialRows = [...containers]
        .sort((left, right) => right.created_at.localeCompare(left.created_at, undefined, { numeric: true }))
        .slice(0, 20)
        .map(container => renderContainerRecord(container, processing.has(container.service_id)));
    const initialById = new Map(initialRows.map(record => [record.id, record.html]));
    const rows = records.map(record => ({ ...record, ...(initialById.has(record.id) ? { html: initialById.get(record.id) } : {}) }));
    const empty = '<p class="empty-message" data-empty-data>暂无容器数据</p>';
    const emptySearch = '<p class="empty-message" data-empty-search hidden>没有匹配的容器</p>';
    return `<section class="tab-panel" data-tab-panel data-patch-key="tab-containers" aria-labelledby="containers-tab">
        <div class="section-heading"><h2 id="containers-tab">容器管理 <span class="count-badge tag">${containers.length} 个</span></h2></div>
        <details class="form-card collapsible-card" data-form="createContainer" open>
            <summary class="collapsible-summary"><strong>创建容器</strong><span>管理员可为任意用户创建容器服务</span><span class="collapse-chevron" aria-hidden="true"></span></summary>
            <div class="create-form-body">
                <div class="form-row single-field">
                    <label>用户 ID<input data-field="user_id" data-persist-key="create.user_id" type="text" required placeholder="10001"></label>
                </div>
                <div class="form-row two-fields type-image-row">
                    <label>容器类型${renderStyledSelect('data-field="type" data-persist-key="create.type"', renderContainerTypeOptions())}</label>
                    <label>镜像${renderStyledSelect(imageSelectAttributes(images, defaultImages), renderImageOptions(images, defaultImages), true)}<small class="default-image-hint" data-default-image-hint>${escapeHtml(getDefaultImageHint(images, defaultImages, 'testagent_cloud'))}</small></label>
                </div>
                <div class="gitee-option-row">
                    <label class="mode-radio"><input data-field="giteeMode" data-persist-key="create.giteeMode" name="gitee-mode" value="from" type="radio">基于已有容器创建</label>
                    <div class="gitee-fields" data-gitee-mode-panel="from"><label>源容器的服务 ID<input data-field="from" data-persist-key="create.from" type="text" placeholder="service_id" disabled></label></div>
                </div>
                <div class="gitee-option-row">
                    <label class="mode-radio"><input data-field="giteeMode" data-persist-key="create.giteeMode" name="gitee-mode" value="replace" type="radio">就地替换已有服务</label>
                    <div class="gitee-fields" data-gitee-mode-panel="replace"><label>待替换服务的 ID<input data-field="replace" data-persist-key="create.replace" type="text" placeholder="service_id" disabled></label></div>
                </div>
                <div class="gitee-option-row">
                    <label class="mode-radio"><input data-field="giteeMode" data-persist-key="create.giteeMode" name="gitee-mode" value="none" type="radio" checked>无码云仓库绑定</label>
                    <div class="gitee-fields mode-description" data-gitee-mode-panel="none"><span>创建容器时不绑定码云仓库</span></div>
                </div>
                <div class="gitee-option-row">
                    <label class="mode-radio"><input data-field="giteeMode" data-persist-key="create.giteeMode" name="gitee-mode" value="full" type="radio">码云拉取地址</label>
                    <div class="gitee-fields" data-gitee-mode-panel="full">
                        <label>码云拉取地址<input data-field="gitee_full_url" data-persist-key="create.gitee_full_url" type="text" placeholder="完整的 https://XXX" disabled></label>
                    </div>
                </div>
                <div class="gitee-option-row">
                    <label class="mode-radio"><input data-field="giteeMode" data-persist-key="create.giteeMode" name="gitee-mode" value="parts" type="radio">手动填写</label>
                    <div class="gitee-fields parts-fields inactive" data-gitee-mode-panel="parts">
                        <label>码云用户名<input data-field="gitee_user" data-persist-key="create.gitee_user" type="text" placeholder="XXX" disabled></label>
                        <label>码云仓库名<input data-field="gitee_repository" data-persist-key="create.gitee_repository" type="text" placeholder="XXX" disabled></label>
                        <label>码云网址前缀<input data-field="gitee_url" data-persist-key="create.gitee_url" type="text" placeholder="https://XXX 前缀" disabled></label>
                    </div>
                </div>
                <div class="form-row two-fields branch-row">
                    <label>码云分支<input data-field="gitee_branch" data-gitee-dependent data-persist-key="create.gitee_branch" type="text" placeholder="master" disabled></label>
                    <label class="check-button form-check"><input data-field="authorize_general_account" data-gitee-dependent data-persist-key="create.authorize_general_account" type="checkbox" disabled>授权使用 云端沙箱 通用码云账户</label>
                </div>
                ${renderAutomationTaskFields()}
                <div class="form-row single-field">
                    <label>有效期 (小时)<input data-field="expiration_hours" data-persist-key="create.expiration_hours" type="number" min="0" step="1" placeholder="0 表示该容器永不过期"></label>
                </div>
                <div class="form-row two-fields">
                    <label>CPU 默认分配 (核)<input data-field="cpu_r" data-persist-key="create.cpu_r" data-default-value="${escapeAttribute(resourceDefaults?.cpu_r ?? '')}" type="number" min="0" step="any" placeholder="留空时使用 CPU 最大限制" value="${escapeAttribute(resourceDefaults?.cpu_r ?? '')}"></label>
                    <label>内存默认分配 (Gi)<input data-field="memory_r" data-persist-key="create.memory_r" data-default-value="${escapeAttribute(resourceDefaults?.memory_r ?? '')}" type="number" min="1" step="1" placeholder="留空时使用内存最大限制" value="${escapeAttribute(resourceDefaults?.memory_r ?? '')}"></label>
                </div>
                <div class="form-row two-fields">
                    <label>CPU 最大限制 (核)<input data-field="cpu" data-persist-key="create.cpu" data-default-value="${escapeAttribute(resourceDefaults?.cpu ?? '')}" type="number" min="0" step="any" required value="${escapeAttribute(resourceDefaults?.cpu ?? '')}"></label>
                    <label>内存最大限制 (Gi)<input data-field="memory" data-persist-key="create.memory" data-default-value="${escapeAttribute(resourceDefaults?.memory ?? '')}" type="number" min="1" step="1" required value="${escapeAttribute(resourceDefaults?.memory ?? '')}"></label>
                </div>
                <div class="form-actions"><label class="check-button form-check skip-git-check" title="跳过容器侧 Git 拉取和验证"><input data-field="skip_git" data-persist-key="create.skip_git" type="checkbox">强制禁用码云拉取功能</label><label class="check-button form-check" title="禁止容器自动启动 TestAgent 进程"><input data-field="disable_testagent_auto_start" data-persist-key="create.disable_testagent_auto_start" type="checkbox">强制禁用自动启动 TestAgent</label><button class="primary-button" type="button" data-action="createContainer"><span data-create-submit-label>创建容器</span></button></div>
            </div>
        </details>
        ${renderSearchBox('搜索容器...', search)}
        ${renderListControls('containers', 'containers', renderContainerTypeFilter())}
        <script type="application/json" data-container-data>${JSON.stringify(rows).replace(/</g, '\\u003c')}</script>
        <div class="resource-list container-list" data-resource-list><div class="resource-items" data-resource-items>${initialRows.map(record => record.html).join('')}</div>${empty}${emptySearch}</div>
    </section>`;
}

export function renderAdminChromeContent(state: AdminPanelState, selectors: string[]): string {
    const smallSections = new Set(['.service-stats', '.people-stats', '[data-patch-key="renew-settings-card"]']);
    if (selectors.some(selector => !smallSections.has(selector))) {
        return renderAdminContent({ ...state, containers: [] });
    }
    const stats = selectors.includes('.service-stats') || selectors.includes('.people-stats')
        ? renderStats(state.stats, state.limit, state.orphanContainerIds) : '';
    const renew = selectors.includes('[data-patch-key="renew-settings-card"]') ? renderRenewSettingsForm(state.renewSettings) : '';
    return `<main>${stats}${renew}</main>`;
}

export function renderContainerRecord(container: AdminContainerResponse, processing = false): ContainerRenderRecord {
    return { ...renderContainerMetadata(container), html: renderContainerRow(container, processing) };
}

export function renderContainerMetadata(container: AdminContainerResponse): ContainerMetadataRecord {
    const status = container.business_deleted ? 'business_deleted' : container.status.toLowerCase();
    const searchText = [container.service_id, container.user_id, container.image, status, containerStatusLabel(container.status, container.business_deleted, container.git_fin_status), container.type ?? '', containerTypeLabel(container.type), container.gitee_user, container.gitee_repository, container.gitee_branch ?? '', container.gitee_url].join(' ');
    const giteeUsed = [container.gitee_url, container.gitee_user, container.gitee_repository].some(value => typeof value === 'string' && value.trim().length > 0);
    return { id: container.service_id, searchText, status, type: container.type ?? '', giteeUsed, service_id: container.service_id, user_id: container.user_id, created_at: container.created_at };
}

interface ContainerMetadataRecord {
    id: string;
    searchText: string;
    status: string;
    type: string;
    giteeUsed: boolean;
    service_id: string;
    user_id: string;
    created_at: string;
}

interface ContainerRenderRecord extends ContainerMetadataRecord {
    html: string;
}

function renderContainerTypeOptions(): SelectOption[] {
    const optionLabels: Record<ContainerCreationTypeValue, string> = {
        testagent_cloud: 'TestAgent',
        testagent_cloud_chrome: '浏览器执行',
        autotest_cloud: '自动化跑批',
    };
    return ADMIN_CONTAINER_TYPES.map((entry, index) => ({
        value: entry.type,
        label: optionLabels[entry.type],
        selected: index === 0,
    }));
}

function renderContainerTypeFilter(): string {
    const options: SelectOption[] = [{ value: 'all', label: '全部类型' }].concat(ADMIN_CONTAINER_TYPES.map(entry => ({
        value: entry.type,
        label: entry.label,
    })));
    const giteeOptions: SelectOption[] = [
        { value: 'all', label: '全部' },
        { value: 'used', label: '使用码云' },
        { value: 'unused', label: '未使用码云' },
    ];
    return `<label class="control-inline"><span>类型过滤</span>${renderStyledSelect('data-type-filter', options)}</label><label class="control-inline"><span>码云状态</span>${renderStyledSelect('data-gitee-filter', giteeOptions)}</label>`;
}

function renderImageOptions(images: ImageListItem[], defaultImages: AdminDefaultImage[]): SelectOption[] {
    const defaultType = defaultImageTypeForContainer('testagent_cloud');
    const configuredDefault = defaultImages.find(entry => entry.type === defaultType)?.fullName ?? null;
    const statusDefault = images.find(image => image.status.toLowerCase() === 'default')?.full_name ?? null;
    const defaultRef = configuredDefault ?? statusDefault;
    const isDefaultImage = (image: ImageListItem): boolean => defaultImageTypes(image.full_name, defaultImages).length > 0
        || image.status.toLowerCase() === 'default';
    const sortedImages = [...images].sort((left, right) => {
        const leftDefault = isDefaultImage(left);
        const rightDefault = isDefaultImage(right);
        return leftDefault === rightDefault ? left.full_name.localeCompare(right.full_name) : leftDefault ? -1 : 1;
    });
    const options: SelectOption[] = [];
    if (!defaultRef) {
        options.push({ value: '', label: '请选择一个镜像', selected: true, disabled: true });
    }
    for (const group of ADMIN_DEFAULT_IMAGE_GROUPS) {
        const groupDefault = defaultImages.find(entry => entry.type === group.type)?.fullName;
        if (groupDefault && !sortedImages.some(image => image.full_name === groupDefault)) {
            options.push({
                value: groupDefault,
                label: `${group.label} (镜像不存在)`,
                selected: groupDefault === defaultRef,
            });
        }
    }
    options.push(...sortedImages.map(image => {
        const isDefault = isDefaultImage(image);
        return {
            value: image.full_name,
            label: `${image.full_name}${image.full_name === configuredDefault ? ' (当前类型默认镜像)' : isDefault ? ' (默认镜像)' : ''}`,
            selected: image.full_name === defaultRef,
        };
    }));
    return options;
}

function imageSelectAttributes(images: ImageListItem[], defaultImages: AdminDefaultImage[]): string {
    const refs = Object.fromEntries(ADMIN_DEFAULT_IMAGE_GROUPS.map(({ type }) => [
        type,
        defaultImages.find(entry => entry.type === type)?.fullName ?? '',
    ]));
    const statusDefault = images.find(image => image.status.toLowerCase() === 'default')?.full_name ?? '';
    const initialDefault = refs['testagent_cloud'] || statusDefault;
    const listedDefaultRefs = defaultImages
        .map(entry => entry.fullName)
        .filter((fullName): fullName is string => Boolean(fullName && images.some(image => image.full_name === fullName)));
    if (statusDefault && !listedDefaultRefs.includes(statusDefault)) {
        listedDefaultRefs.push(statusDefault);
    }
    return `data-field="image" data-persist-key="create.image" data-default-value="${escapeAttribute(initialDefault)}" data-default-images="${escapeAttribute(JSON.stringify(refs))}" data-default-image-fallback="${escapeAttribute(statusDefault)}" data-listed-default-images="${escapeAttribute(JSON.stringify(listedDefaultRefs))}"`;
}

function getDefaultImageHint(
    images: ImageListItem[],
    defaultImages: AdminDefaultImage[],
    selectedType: ContainerCreationTypeValue,
): string {
    const imageType = defaultImageTypeForContainer(selectedType);
    const defaultRef = defaultImages.find(entry => entry.type === imageType)?.fullName;
    if (!defaultRef) {
        const statusDefault = images.find(image => image.status.toLowerCase() === 'default')?.full_name;
        return statusDefault
            ? `${containerTypeLabel(selectedType)}尚未配置默认镜像`
            : `${containerTypeLabel(selectedType)}尚未配置默认镜像`;
    }
    if (!images.some(image => image.full_name === defaultRef)) {
        return `当前类型默认镜像未出现在镜像列表中：${defaultRef}。可手动选择其他镜像。`;
    }
    return '';
}

function renderAutomationTaskFields(): string {
    const descriptions = escapeAttribute(JSON.stringify(TASK_TYPE_DESCRIPTIONS));
    return `<div class="task-fields-row task-fields-disabled" data-task-fields-row>
        <label>Auto Test ID<input data-field="auto_test_id" data-persist-key="create.auto_test_id" type="text" autocomplete="off" disabled></label>
        <label>Source Business ID<input data-field="source_business_id" data-persist-key="create.source_business_id" type="text" autocomplete="off" disabled></label>
        <label>Task Type<input data-field="task_type" data-persist-key="create.task_type" data-task-type-descriptions="${descriptions}" type="number" step="1" inputmode="numeric" disabled><small data-task-type-description aria-live="polite" hidden></small></label>
    </div>`;
}

function renderStats(stats: AdminStateResponse | undefined, limit: ContainerLimitResponse | undefined, orphanContainerIds: string[]): string {
    if (!stats) {
        return '';
    }
    return `<div class="stats-grid service-stats">
        ${statCard('全部容器总数', `${stats.container_count}/${formatContainerLimit(limit)}`)}
        ${renderOrphanCard(orphanContainerIds)}
        ${statCard('白名单容器总数', stats.whitelist_container_count)}
        ${statCard('管理员容器总数', stats.admin_container_count)}
    </div>
    <div class="stats-grid people-stats">
        ${statCard('白名单用户', stats.whitelist_count)}
        ${statCard('管理员用户', stats.admin_count)}
    </div>`;
}

function renderOrphanCard(orphanContainerIds: string[]): string {
    const count = orphanContainerIds.length;
    return `<div class="stat-card overview-card orphan-card"><span>孤儿容器总数</span><div class="orphan-card-value"><strong>${count}</strong><button class="small-button danger-button" type="button" data-action="deleteOrphanContainers" data-orphan-container-ids="${escapeAttribute(orphanContainerIds.join(','))}"${count ? '' : ' disabled'}>全部删除</button></div></div>`;
}

function statCard(label: string, value: number | string): string {
    return `<div class="stat-card overview-card"><span>${label}</span><strong>${value}</strong></div>`;
}

function formatContainerLimit(limit: ContainerLimitResponse | undefined): string {
    if (!limit) {
        return '--';
    }
    return limit.container_limit === 0 ? '无限制' : String(limit.container_limit);
}

function renderLimitForm(limit: ContainerLimitResponse | undefined): string {
    const available = isValidContainerLimitResponse(limit);
    const values = available ? limit : undefined;
    const warning = available
        ? ''
        : '<p class="limit-validation-error" role="alert">全局资源限制缺失或无效，请刷新后重试。</p>';
    return `<div class="limit-card overview-card" data-patch-key="limit-card" data-form="setLimit"><div><h3>全局资源限制</h3><p>数量为 0 表示无限制</p></div>
        <label>CPU 默认分配 (当前值: ${formatResourceLimit(values?.cpu_r, '核')})<input data-field="cpu_r" data-persist-key="limit.cpu_r" type="number" min="0" step="any" required value="${values?.cpu_r ?? ''}"></label>
        <label>内存默认分配 (当前值: ${formatResourceLimit(values?.memory_r, 'Gi')})<input data-field="memory_r" data-persist-key="limit.memory_r" type="number" min="1" step="1" required value="${values?.memory_r ?? ''}"></label>
        <label>CPU 最大限制 (当前值: ${formatResourceLimit(values?.cpu, '核')})<input data-field="cpu" data-persist-key="limit.cpu" type="number" min="0" step="any" required value="${values?.cpu ?? ''}"></label>
        <label>内存最大限制 (当前值: ${formatResourceLimit(values?.memory, 'Gi')})<input data-field="memory" data-persist-key="limit.memory" type="number" min="1" step="1" required value="${values?.memory ?? ''}"></label>
        <label>可用容器数量限制<input data-field="container_limit" data-persist-key="limit.container_limit" type="number" min="0" step="1" required value="${values?.container_limit ?? ''}"></label>
        <button class="tonal-button" type="button" data-action="setLimit"${available ? '' : ' disabled'}>保存</button>
        ${warning}
    </div>`;
}

function renderMaintenanceTab(maintenance: AdminMaintenanceState | undefined): string {
    const current = maintenance ?? { status: 'idle' as const, rules: [] };
    if (current.status === 'idle' || current.status === 'loading' || current.status === 'error' && !current.rules.length) {
        const loading = current.status !== 'error';
        return `<section class="tab-panel" data-tab-panel data-patch-key="tab-maintenance" aria-labelledby="maintenance-tab">
            <div class="section-heading"><h2 id="maintenance-tab">维护管理</h2></div>
            <div class="volume-status-card${loading ? '' : ' volume-error-card'}" role="status">
                ${loading ? '<span class="spinner" aria-hidden="true"></span>' : '<span class="volume-status-icon error" aria-hidden="true">!</span>'}
                <h3>${loading ? '正在读取维护规则' : '维护规则暂时无法加载'}</h3>
                <p>${escapeHtml(current.error ?? '切换到维护管理后将读取规则。')}</p>
                ${loading ? '' : '<button class="primary-button" type="button" data-action="retryMaintenance">重新加载</button>'}
            </div>
        </section>`;
    }
    const validRules = current.rules.filter(isMaintenanceRuleResponse);
    const rows = validRules.map(renderMaintenanceRule).join('');
    const visibleRuleCount = validRules.length;
    return `<section class="tab-panel" data-tab-panel data-patch-key="tab-maintenance" aria-labelledby="maintenance-tab">
        <div class="section-heading"><h2 id="maintenance-tab">维护规则 <span class="count-badge tag">${visibleRuleCount} 条</span></h2></div>
        <details class="inline-form user-form collapsible-card maintenance-card" data-form="maintenance" open>
            <summary class="collapsible-summary"><strong data-maintenance-form-title>创建维护规则</strong><span>设置维护信息</span><span class="collapse-chevron" aria-hidden="true"></span></summary>
            <div class="user-form-body maintenance-form" data-form="maintenanceRule">
                <input data-field="id" data-persist-key="maintenance.id" type="hidden">
                <label class="maintenance-type-field">维护类型${renderStyledSelect('data-field="type" data-persist-key="maintenance.type"', MAINTENANCE_TYPES.map((entry, index) => ({ value: entry.type, label: entry.label, selected: index === 0 })))}</label>
                ${renderMaintenanceTypeFormPanels()}
                <label>用户范围${renderStyledSelect('data-field="scope" data-persist-key="maintenance.scope"', [{ value: '0', label: '普通用户', selected: true }, { value: '1', label: '普通用户和白名单用户' }, { value: '2', label: '所有用户' }])}</label>
                <label class="maintenance-announcement-field">公告<textarea data-field="announcement" data-persist-key="maintenance.announcement" rows="3"></textarea></label>
                <input data-field="enabled" data-persist-key="maintenance.enabled" type="hidden" value="true">
                <div class="form-actions"><button class="primary-button" type="button" data-action="saveMaintenance">创建规则</button><button class="small-button" type="button" data-action="cancelMaintenanceEdit" hidden>清空输入</button></div>
            </div>
        </details>
        ${current.error ? `<p class="limit-validation-error" role="alert">${escapeHtml(current.error)} <button class="small-button" type="button" data-action="retryMaintenance">重试</button></p>` : ''}
        ${renderSearchBox('搜索维护规则...', '')}
        ${renderListControls('maintenance', 'maintenance', renderMaintenanceTypeFilter(validRules))}
        <div class="resource-list" data-resource-list><div class="resource-items" data-resource-items>${rows}</div>${visibleRuleCount ? '<p class="empty-message" data-empty-search hidden>没有匹配的维护规则</p>' : '<p class="empty-message" data-empty-data>暂无维护规则</p>'}</div>
    </section>`;
}

function renderMaintenanceTypeFilter(rules: import('../api/models').MaintenanceResponse[]): string {
    const types = [...new Set(rules.map(rule => rule.type))];
    const options: SelectOption[] = [{ value: 'all', label: '全部类型' }, ...types.map(type => ({
        value: `type:${type}`,
        label: MAINTENANCE_TYPES.find(entry => entry.type === type)?.label ?? `未知类型(${type})`,
    }))];
    return `<label class="control-inline"><span>类型过滤</span>${renderStyledSelect('data-type-filter', options)}</label>`;
}

function renderMaintenanceTypeFormPanels(): string {
    return MAINTENANCE_TYPES.map(({ type }) => `<div data-maintenance-type-fields="${type}">${maintenanceTypeViewHandlers[type].renderFormFields()}</div>`).join('');
}

function isMaintenanceRuleResponse(value: unknown): value is import('../api/models').MaintenanceResponse {
    return value !== null && typeof value === 'object'
        && typeof (value as Record<string, unknown>).id === 'number'
        && typeof (value as Record<string, unknown>).type === 'string'
        && typeof (value as Record<string, unknown>).enabled === 'boolean'
        && typeof (value as Record<string, unknown>).scope === 'number';
}

function renderMaintenanceRule(rule: import('../api/models').MaintenanceResponse): string {
    const metadata = MAINTENANCE_TYPES.find(entry => entry.type === rule.type);
    const handler = metadata ? maintenanceTypeViewHandlers[metadata.type] : undefined;
    const renderedTemplate = handler?.inspectTemplate(rule.template);
    const templateKnown = renderedTemplate?.valid === true;
    const label = metadata?.label ?? `未知类型 (${rule.type})`;
    const scopeLabel = maintenanceScopeLabel(rule.scope);
    const announcement = typeof rule.announcement === 'string' ? rule.announcement : '';
    const templateSearchText = renderedTemplate?.searchText ?? renderMaintenanceTemplateJson(rule.template);
    const searchText = [label, rule.enabled ? '启用' : '停用', announcement, templateSearchText, scopeLabel].join(' ');
    const readonly = !templateKnown || ![0, 1, 2].includes(rule.scope) || typeof rule.announcement !== 'string';
    const templateSummary = renderedTemplate?.summary ?? `<pre class="maintenance-template">${escapeHtml(renderMaintenanceTemplateJson(rule.template))}</pre>`;
    const commonSummary = `<div class="maintenance-details">${templateKnown ? templateSummary : ''}<span><small>用户范围</small><strong>${escapeHtml(scopeLabel)}</strong></span><span class="maintenance-announcement"><small>公告</small><strong>${escapeHtml(announcement || '(空)')}</strong></span></div>`;
    const editTemplate = handler?.serializeTemplate(rule.template);
    const editData = editTemplate ? ` data-maintenance-template="${escapeAttribute(JSON.stringify(editTemplate))}" data-maintenance-scope="${rule.scope}" data-maintenance-enabled="${rule.enabled}" data-maintenance-announcement="${escapeAttribute(announcement)}"` : '';
    return `<article class="resource-row searchable maintenance-row" data-patch-key="maintenance:${rule.id}" data-search-text="${escapeAttribute(searchText)}" data-sort-id="${rule.id}" data-filter-type="${escapeAttribute(`type:${rule.type}`)}" data-filter-status="${rule.enabled ? 'enabled' : 'disabled'}">
        <div class="maintenance-card-heading"><div class="maintenance-title"><strong>${escapeHtml(label)}</strong><span class="status-chip tag ${rule.enabled ? 'maintenance-status-enabled' : 'maintenance-status-disabled'}">${rule.enabled ? '已启用' : '已停用'}</span>${readonly ? '<span class="tag warning-tag">只读</span>' : ''}</div></div>
        ${templateKnown ? '' : templateSummary}${commonSummary}
        <div class="row-actions">${readonly ? '' : `<button class="small-button" type="button" data-action="editMaintenance" data-id="${rule.id}" data-maintenance-type="${escapeAttribute(rule.type)}"${editData}>编辑</button><button class="small-button" type="button" data-action="toggleMaintenance" data-id="${rule.id}">${rule.enabled ? '停用' : '启用'}</button>`}<button class="small-button danger-button" type="button" data-action="deleteMaintenance" data-id="${rule.id}">删除</button></div>
    </article>`;
}

function isKnownApiMaintenanceTemplate(template: unknown): template is Record<string, unknown> & { start_at: string; end_at: string; api_ranges: string[] } {
    if (!template || typeof template !== 'object' || Array.isArray(template)) {
        return false;
    }
    const value = template as Record<string, unknown>;
    const keys = Object.keys(value).sort();
    return keys.length === 3 && keys[0] === 'api_ranges' && keys[1] === 'end_at' && keys[2] === 'start_at'
        && typeof value.start_at === 'string' && isValidMaintenanceDateTime(value.start_at)
        && typeof value.end_at === 'string' && isValidMaintenanceDateTime(value.end_at)
        && Array.isArray(value.api_ranges) && value.api_ranges.every(api => api === 'user_create' || api === 'admin_create');
}

function isValidMaintenanceDateTime(value: string): boolean {
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00(?:\.0+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)
        || !Number.isFinite(Date.parse(value))) {
        return false;
    }
    const timezone = getMaintenanceOffset(value);
    if (!timezone) {
        return false;
    }
    const offset = timezone === '+00:00' ? 0 : (timezone.startsWith('-') ? -1 : 1)
        * (Number(timezone.slice(1, 3)) * 60 + Number(timezone.slice(4, 6)));
    return new Date(Date.parse(value) + offset * 60_000).toISOString().slice(0, 19) === value.slice(0, 19);
}

function formatMaintenanceBeijingTime(value: string): string {
    const timestamp = Date.parse(value);
    return Number.isFinite(timestamp) ? new Date(timestamp + 8 * 60 * 60 * 1000).toISOString().slice(0, 16).replace('T', ' ') : '无效时间';
}

function renderMaintenanceTemplateJson(template: unknown): string {
    try {
        return JSON.stringify(template, null, 2) ?? '(无模板)';
    } catch {
        return '(无模板)';
    }
}

function getMaintenanceOffset(value: string): string | undefined {
    const offset = value.endsWith('Z') ? '+00:00' : value.match(/[+-]\d{2}:\d{2}$/)?.[0];
    if (!offset) {
        return undefined;
    }
    const hours = Number(offset.slice(1, 3));
    const minutes = Number(offset.slice(4, 6));
    return hours <= 14 && minutes <= 59 && (hours !== 14 || minutes === 0) ? offset : undefined;
}

function maintenanceScopeLabel(scope: number): string {
    return scope === 0 ? '普通用户' : scope === 1 ? '普通用户和白名单用户' : scope === 2 ? '所有用户' : `未知范围(${scope})`;
}

function maintenanceApiLabel(api: string): string {
    return api === 'user_create' ? '用户创建 API' : api === 'admin_create' ? '管理员创建 API' : api;
}

function renderRenewSettingsForm(settings: AdminRenewSettingsState | undefined): string {
    const current = settings ?? { status: 'loading' as const };
    const hasValues = Number.isSafeInteger(current.renew_time) && (current.renew_time ?? 0) > 0
        && Number.isSafeInteger(current.renew_max) && (current.renew_max ?? 0) > 0;
    const error = current.status === 'error'
        ? `<p class="renew-settings-error" role="alert">${escapeHtml(current.error ?? '自动续期配置读取失败，请刷新重试。')}</p>`
        : '';

    if (!hasValues) {
        const message = current.status === 'loading'
            ? '<p class="renew-settings-status">正在读取自动续期配置...</p>'
            : error || '<p class="renew-settings-error" role="alert">自动续期配置不可用，请刷新重试。</p>';
        return `<section class="renew-settings-card overview-card" data-patch-key="renew-settings-card">
            <div><h3>自动续期功能配置</h3><p>配置保护性自动续期的时长与次数上限</p></div>
            ${message}
        </section>`;
    }

    return `<section class="renew-settings-card overview-card" data-patch-key="renew-settings-card" data-form="setRenewSettings">
        <div><h3>自动续期功能配置</h3><p>配置保护性自动续期的时长与次数上限</p></div>
        ${error}
        <label>自动续期时长 (小时)<input data-field="renew_time" data-persist-key="renew.renew_time" type="number" min="1" step="1" inputmode="numeric" required value="${current.renew_time}"></label>
        <label>最高续期次数<input data-field="renew_max" data-persist-key="renew.renew_max" type="number" min="1" step="1" inputmode="numeric" required value="${current.renew_max}"></label>
        <button class="tonal-button" type="button" data-action="setRenewSettings">保存</button>
        <p class="renew-settings-client-error" data-renew-settings-validation role="alert" aria-live="polite" hidden></p>
    </section>`;
}

function formatResourceLimit(value: number | undefined, unit: string): string {
    return typeof value === 'number' && Number.isFinite(value) ? `${value} ${unit}` : '--';
}

function renderSearchBox(placeholder: string, value = ''): string {
    return `<div class="search-panel">
        <div class="search-box" role="search">
            <span class="search-icon" aria-hidden="true"></span>
            <input data-search-input type="search" value="${escapeAttribute(value)}" placeholder="${escapeAttribute(placeholder)}" autocomplete="off">
        </div>
    </div>`;
}

function renderListControls(kind: 'images' | 'containers' | 'users' | 'maintenance', stateKey: string = kind, extraFilter: string = ''): string {
    const options: Array<[string, string]> = kind === 'images'
        ? [['name', '名称'], ['status', '状态'], ['size', '大小'], ['created', '创建时间']]
        : kind === 'containers'
            ? [['service_id', '服务 ID'], ['user_id', '用户 ID'], ['status', '状态'], ['created_at', '创建时间']]
            : kind === 'maintenance' ? [['id', 'ID']]
                : [['user_id', '用户 ID']];
    const defaultSort = kind === 'containers' ? 'created_at' : kind === 'maintenance' ? 'id' : options[0][0];
    const defaultDirection = kind === 'containers' ? 'desc' : 'asc';
    const statusOptions = kind === 'images'
        ? [['default', '默认镜像']]
        : kind === 'maintenance'
            ? [['enabled', '启用'], ['disabled', '停用']]
        : [['running', '运行中'], ['pending', '准备中'], ['stopped', '已停止'], ['failed', '已失败'], ['business_deleted', '业务删除'], ['unknown', '未知状态']];
    const sortOptions = options.map(([value, label]) => ({ value, label, selected: value === defaultSort }));
    const statusSelectOptions: SelectOption[] = [['all', '全部状态'], ...statusOptions].map(([value, label]) => ({ value, label }));
    return `<div class="list-controls" data-list-controls data-list-kind="${stateKey}" data-default-sort="${defaultSort}" data-default-sort-direction="${defaultDirection}">
        ${kind === 'maintenance' ? '' : `<label class="control-inline"><span>排列依据</span>${renderStyledSelect('data-sort-select', sortOptions)}</label>`}
        <div class="direction-control"><span>排序顺序</span><button class="small-button sort-toggle" type="button" data-sort-toggle><span data-sort-arrow aria-hidden="true">${defaultDirection === 'desc' ? '↓' : '↑'}</span><span data-sort-label>${defaultDirection === 'desc' ? '降序' : '升序'}</span></button></div>
        ${kind === 'maintenance' ? extraFilter : ''}
        ${kind === 'users' ? '' : `<label class="control-inline"><span>状态过滤</span>${renderStyledSelect('data-status-filter', statusSelectOptions)}</label>`}
        ${kind === 'maintenance' ? '' : extraFilter}
        <label class="control-inline"><span>每页数目</span>${renderStyledSelect('data-page-size', [{ value: '10', label: '10' }, { value: '20', label: '20', selected: true }, { value: '50', label: '50' }])}</label>
        <div class="pagination"><button class="small-button" type="button" data-page-action="previous" disabled>上一页</button><span data-page-indicator>第 1/1 页 · 共 0 项</span><button class="small-button" type="button" data-page-action="next" disabled>下一页</button></div>
    </div>`;
}

function renderStyledSelect(attributes: string, options: SelectOption[], searchable = false): string {
    const selected = options.find(option => option.selected) ?? options[0];
    const nativeOptions = options.map(option => `<option value="${escapeAttribute(option.value)}"${option.selected ? ' selected' : ''}${option.disabled ? ' disabled' : ''}>${escapeHtml(option.label)}</option>`).join('');
    const menuOptions = options.map(option => {
        const searchText = searchable ? ` data-select-search-text="${escapeAttribute(`${option.value} ${option.label}`)}"` : '';
        return `<button class="select-option${option.selected ? ' selected' : ''}" type="button" role="option" data-select-option data-select-value="${escapeAttribute(option.value)}"${searchText} aria-selected="${option.selected ? 'true' : 'false'}"${option.disabled ? ' disabled' : ''}>${escapeHtml(option.label)}</button>`;
    }).join('');
    const searchInput = searchable
        ? '<input class="select-search-input" data-select-search type="search" placeholder="搜索镜像..." aria-label="搜索镜像" autocomplete="off"><span class="select-search-empty" data-select-search-empty hidden>没有匹配的镜像</span>'
        : '';
    return `<span class="select-wrap custom-select" data-custom-select>
        <button class="select-trigger" type="button" data-select-trigger aria-haspopup="listbox" aria-expanded="false"><span data-select-label>${escapeHtml(selected?.label ?? '')}</span><span class="select-trigger-arrow" aria-hidden="true"></span></button>
        <select class="native-select" ${attributes}>${nativeOptions}</select>
        <span class="select-menu" data-select-menu>${searchInput}<span class="select-options" role="listbox">${menuOptions}</span></span>
    </span>`;
}

function renderContainerRow(container: AdminContainerResponse, processing: boolean): string {
    const deleted = container.business_deleted;
    const status = deleted ? 'business_deleted' : container.status.toLowerCase();
    const statusStyle = statusClass(status);
    const transitioning = isContainerTransitioning(status);
    const rowClasses = ['resource-row', 'container-row', 'searchable', `status-border-${statusStyle}`, deleted ? 'deleted-row' : ''].filter(Boolean).join(' ');
    const connectDisabled = deleted || status === 'business_deleted' || status === 'processing'
        || processing || !container.endpoint?.trim();
    const artifactDisabled = !container.file_share_url?.trim();
    const renewalCountLabel = Number.isSafeInteger(container.renew_count) && (container.renew_count ?? 0) > 0
        ? ` (已续期 ${container.renew_count} 次)`
        : '';
    const primaryTime = deleted
        ? { label: '创建时间', value: formatDateTime(container.created_at) || '未知' }
        : { label: `启动时间${renewalCountLabel}`, value: formatDateTime(container.started_at) || '未启动' };
    const lifecycle = deleted
        ? { label: '删除时间', value: formatDateTime(container.deleted_at) || '未删除' }
        : { label: '删除时间 (计划)', value: container.expires_at ? formatDateTime(container.expires_at) : '永不过期' };
    const typeBadge = container.type
        ? `<span class="tag container-type-badge" data-container-type="${escapeAttribute(container.type)}">${escapeHtml(containerTypeLabel(container.type))}</span>`
        : '';
    const searchText = [
        container.service_id,
        container.user_id,
        container.image,
        status,
        containerStatusLabel(container.status, deleted, container.git_fin_status),
        container.type ?? '',
        containerTypeLabel(container.type),
        container.gitee_user,
        container.gitee_repository,
        container.gitee_branch ?? '',
        container.gitee_url,
    ].join(' ');
    return `<article class="${rowClasses}" data-patch-key="service:${escapeAttribute(container.service_id)}" data-search-text="${escapeAttribute(searchText)}" data-filter-status="${escapeAttribute(status)}" data-filter-type="${escapeAttribute(container.type ?? '')}" data-sort-service_id="${escapeAttribute(container.service_id)}" data-sort-status="${escapeAttribute(status)}" data-sort-user_id="${escapeAttribute(container.user_id)}" data-sort-created_at="${escapeAttribute(container.created_at)}">
        <div class="container-card-heading">
            <div class="container-identity"><div class="resource-main"><div class="container-title"><strong>${escapeHtml(container.service_id)}</strong>${containerCopyButton(container, 'serviceId', '服务 ID', container.service_id)}<span class="status-chip tag ${statusStyle}${transitioning ? ' status-transitioning' : ''}">${escapeHtml(containerStatusLabel(container.status, deleted, container.git_fin_status))}</span>${typeBadge}</div><span class="container-copy-field"><span>镜像: ${escapeHtml(container.image)}</span>${containerCopyButton(container, 'image', '镜像名', container.image)}</span><span class="container-copy-field physical-container-id"><span>容器 ID: ${escapeHtml(container.container_id)}</span>${containerCopyButton(container, 'containerId', '容器 ID', container.container_id)}</span></div></div>
            <div class="container-heading-actions"><button class="small-button log-button" type="button" data-action="getContainerLog" data-service-id="${escapeAttribute(container.service_id)}">日志</button><button class="small-button artifact-button" type="button" data-action="openContainerArtifacts" data-service-id="${escapeAttribute(container.service_id)}"${artifactDisabled ? ' disabled' : ''}>产物</button><button class="small-button pvc-button" type="button" data-action="openContainerVolume" data-user-id="${escapeAttribute(container.user_id)}" data-service-id="${escapeAttribute(container.service_id)}">PVC</button><button class="small-button connect-button" type="button" data-action="connectContainer" data-service-id="${escapeAttribute(container.service_id)}"${connectDisabled ? ' disabled' : ''}>连接</button></div>
        </div>
        <div class="container-details">
            <div class="container-info-row">
                ${containerDetail('用户 ID', container.user_id)}
                ${containerDetail('访问端点', container.endpoint ?? '未分配')}
            </div>
            <div class="container-info-row">
                ${containerDetail('码云信息', formatGitee(container))}
                ${containerDetail('授权使用通用码云账户', container.authorize_general_account ? '是' : '否')}
            </div>
            <div class="container-info-row">
                ${containerDetail(primaryTime.label, primaryTime.value)}
                ${containerDetail(lifecycle.label, lifecycle.value)}
            </div>
            <div class="container-info-row">
                ${containerDetail('CPU 占用', formatMetric(container.cpu_usage), getMetricClass(container.cpu_usage))}
                ${containerDetail('内存占用', formatMetric(container.memory_usage), getMetricClass(container.memory_usage))}
            </div>
        </div>
        <div class="container-actions">
            ${deleted
                ? `<div class="container-operation-row"><button class="small-button danger-button" type="button" data-action="containerAction" data-service-id="${escapeAttribute(container.service_id)}" data-container-action="permanent-delete">永久删除</button></div><div class="container-expiration-row"><input class="inline-number" data-field="expirationHours" data-persist-key="service.${escapeAttribute(container.service_id)}.expirationHours" type="number" min="0" step="1" placeholder="有效期 (小时)"><button class="small-button" type="button" data-action="containerAction" data-service-id="${escapeAttribute(container.service_id)}" data-container-action="restore">立即恢复</button></div>`
                : `<div class="container-operation-row">${containerActionButton(container, 'start', '启动')}${containerActionButton(container, 'stop', '停止')}${containerActionButton(container, 'restart', '重启')}<button class="small-button danger-button" type="button" data-action="containerAction" data-service-id="${escapeAttribute(container.service_id)}" data-container-action="delete">业务删除</button><button class="small-button danger-button" type="button" data-action="containerAction" data-service-id="${escapeAttribute(container.service_id)}" data-container-action="permanent-delete">永久删除</button></div><div class="container-expiration-row"><input class="inline-number" data-field="expirationHours" data-persist-key="service.${escapeAttribute(container.service_id)}.expirationHours" type="number" min="0" step="1" placeholder="增加有效期 (小时)"${transitioning ? ' disabled' : ''}><button class="small-button" type="button" data-action="containerAction" data-service-id="${escapeAttribute(container.service_id)}" data-container-action="expiration"${transitioning ? ' disabled' : ''}>增加有效期</button></div>`}
        </div>
    </article>`;
}

function containerDetail(label: string, value: string, className = ''): string {
    return `<div class="detail-item${className ? ` ${className}` : ''}"><span>${escapeHtml(label)}</span><strong>${escapeHtml(value)}</strong></div>`;
}

function containerCopyButton(container: AdminContainerResponse, field: 'serviceId' | 'image' | 'containerId', label: string, value: string): string {
    const disabled = !value.trim();
    return `<button class="small-button copy-value-button" type="button" data-action="copyContainerValue" data-service-id="${escapeAttribute(container.service_id)}" data-copy-field="${field}" aria-label="复制${label}" title="复制${label}"${disabled ? ' disabled' : ''}><svg class="icon copy-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3"/></svg><svg class="icon copied-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 12 4 4L19 6"/></svg></button>`;
}

function renderLogModal(): string {
    return `<div class="log-modal" data-patch-key="log-modal" data-log-modal hidden>
        <section class="log-dialog" role="dialog" aria-modal="true" aria-labelledby="container-log-title">
            <header class="log-dialog-header">
                <div><span class="log-dialog-label">容器日志</span><strong id="container-log-title" data-log-title>未选择容器</strong></div>
                <div class="log-dialog-actions"><button class="small-button" type="button" data-action="getContainerLog" data-service-id="" data-log-refresh>刷新</button><button class="small-button" type="button" data-action="closeContainerLog">关闭</button></div>
            </header>
            <pre class="log-content" data-log-content>正在加载日志...</pre>
        </section>
    </div>`;
}

function containerActionButton(container: AdminContainerResponse, action: string, label: string): string {
    const status = container.status.toLowerCase();
    const disabled = isContainerTransitioning(status)
        || action === 'start' && (status === 'running' || status === 'pending')
        || action === 'stop' && (status === 'stopped' || status === 'failed')
        || action === 'restart' && status === 'failed';
    return `<button class="small-button" type="button" data-action="containerAction" data-service-id="${escapeAttribute(container.service_id)}" data-container-action="${action}" ${disabled ? 'disabled' : ''}>${label}</button>`;
}

function renderUsersTab(
    kind: 'whitelist' | 'admin',
    title: string,
    users: Array<{ userId: string; containerLimit?: number }>,
    search = '',
): string {
    const addAction = kind === 'whitelist' ? 'addWhitelistUser' : 'addAdminUser';
    const addButton = `<button class="primary-button" type="button" data-action="${addAction}">添加</button>`;
    const deleteAction = kind === 'whitelist' ? 'deleteWhitelistUser' : 'deleteAdminUser';
    const rows = users.map(user => {
        const limitControls = kind === 'whitelist'
            ? `<div class="whitelist-limit-controls">
                <span class="whitelist-limit-label">可用容器数量限制:</span>
                <input class="inline-number whitelist-limit-input" data-field="container_limit" data-persist-key="whitelist.limit.${escapeAttribute(user.userId)}.container_limit" data-default-value="${user.containerLimit}" data-whitelist-user-id="${escapeAttribute(user.userId)}" type="number" min="0" step="1" value="${user.containerLimit}" aria-label="${escapeAttribute(user.userId)} 可用容器数量限制">
                <button class="small-button" type="button" data-action="setWhitelistUserLimit" data-user-id="${escapeAttribute(user.userId)}">更改</button>
            </div>`
            : '';
        return `<article class="resource-row searchable" data-patch-key="${kind}-user:${escapeAttribute(user.userId)}" data-search-text="${escapeAttribute(user.userId)}" data-sort-user_id="${escapeAttribute(user.userId)}"><div class="resource-main"><strong>${escapeHtml(user.userId)}</strong><span>${kind === 'whitelist' ? '白名单用户' : '管理员用户'}</span></div>${limitControls}<button class="small-button danger-button" type="button" data-action="${deleteAction}" data-user-id="${escapeAttribute(user.userId)}">删除</button></article>`;
    }).join('');
    const emptySearch = users.length ? '<p class="empty-message" data-empty-search hidden>没有匹配的用户</p>' : '';
    return `<section class="tab-panel" data-tab-panel data-patch-key="tab-${kind}" aria-labelledby="${kind}-tab">
        <div class="section-heading"><h2 id="${kind}-tab">${title} <span class="count-badge tag">${users.length} 位</span></h2></div>
        <details class="inline-form user-form collapsible-card" data-form="${kind}User" open>
            <summary class="collapsible-summary"><strong>添加用户</strong><span>添加新的${title}</span><span class="collapse-chevron" aria-hidden="true"></span></summary>
            <div class="user-form-body">
                <label>用户 ID<input data-field="user_id" data-persist-key="${kind}.user_id" type="text" placeholder="10001"></label>
                ${kind === 'whitelist' ? '<label>可用容器数量限制<input data-field="container_limit" data-persist-key="whitelist.new.container_limit" type="number" min="0" step="1" placeholder="数量为 0 表示无限制"></label>' : ''}
                ${kind === 'whitelist' ? `<div class="whitelist-add-actions">
                    ${addButton}
                    <button class="primary-button" type="button" data-action="batchAddWhitelistUsers">批量添加</button>
                </div>` : addButton}
            </div>
        </details>
        ${renderSearchBox(`搜索${title}...`, search)}
        ${renderListControls('users', kind)}
        <div class="resource-list user-list" data-resource-list><div class="resource-items" data-resource-items>${rows}</div>${rows ? '' : '<p class="empty-message" data-empty-data>暂无用户数据</p>'}${emptySearch}</div>
    </section>`;
}

function imageStatusLabel(status: string): string {
    return status === 'default' ? '默认镜像' : status || '未知状态';
}

function containerStatusLabel(status: string, deleted: boolean, gitFinStatus?: string): string {
    if (deleted) {
        return '业务删除';
    }
    switch (status.toLowerCase()) {
        case 'running': return '运行中';
        case 'stopped': return '已停止';
        case 'failed': return `已失败${formatGitFailureStatus(gitFinStatus)}`;
        case 'pending': return '准备中';
        case 'starting': return '启动中';
        case 'stopping': return '停止中';
        case 'restarting': return '重启中';
        case 'deleting': return '操作中';
        case 'restoring': return '操作中';
        case 'unknown': return '未知状态';
        default: return status || '未知状态';
    }
}

function formatGitFailureStatus(gitFinStatus: string | undefined): string {
    const code = gitFinStatus?.trim();
    if (!code || !code.startsWith('failed_')) {
        return '';
    }
    const description = GIT_FAILURE_DESCRIPTIONS[code] ?? 'Git 初始化失败';
    return ` (${code}: ${description})`;
}

const GIT_FAILURE_DESCRIPTIONS: Record<string, string> = {
    failed_timeout: '启动脚本超时',
    failed_max_attempts: '达到最大尝试次数',
    failed_unexpected_state: '沙盒服务返回未知状态',
    failed_git: 'Git 返回不可恢复的错误',
    failed_service: '沙盒服务请求失败/最终状态无法写入服务',
    failed_container: '容器在初始化完成前退出或不可用',
    failed_initialize: '初始化完成上报/最终写入失败',
    failed_user_cancelled: '用户取消或未输入密码',
};

function statusClass(status: string): string {
    switch (status.toLowerCase()) {
        case 'running':
            return 'success';
        case 'stopped':
        case 'failed': return 'warning';
        case 'default': return 'primary';
        case 'unknown': return 'error';
        case 'business_deleted': return 'error';
        case 'pending':
        case 'starting':
        case 'stopping':
        case 'restarting':
        case 'deleting': return 'warning';
        case 'restoring': return 'warning';
        default: return 'neutral';
    }
}

function isContainerTransitioning(status: string): boolean {
    return ['pending', 'starting', 'stopping', 'restarting', 'deleting', 'restoring', 'processing'].includes(status.toLowerCase());
}

function formatGitee(container: AdminContainerResponse): string {
    const values = [container.gitee_user, container.gitee_repository].filter(Boolean);
    if (!values.length) {
        return '未配置';
    }
    const repository = values.join('/');
    const branch = container.gitee_branch?.trim();
    return branch ? `${repository} (${branch})` : repository;
}

function formatMetric(value: number | null | undefined): string {
    return typeof value === 'number' && Number.isFinite(value) ? `${value.toFixed(2)}%` : '--';
}

function getMetricClass(value: number | null | undefined): string {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        return 'usage-metric-unavailable';
    }
    if (value >= 90) {
        return 'usage-metric-critical';
    }
    if (value >= 75) {
        return 'usage-metric-warning';
    }
    return 'usage-metric-low';
}

function formatDateTime(value: string | null | undefined): string {
    if (!value?.trim()) {
        return '';
    }
    const text = value.trim();
    const hasTimezone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(text);
    const hasTime = /T|\s\d{2}:\d{2}/.test(text);
    const date = new Date(hasTimezone ? text : `${text}${hasTime ? '' : 'T00:00:00'}+08:00`);
    if (Number.isNaN(date.getTime())) {
        return text;
    }
    const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: 'Asia/Shanghai',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
    }).formatToParts(date);
    const part = (type: string): string => parts.find(item => item.type === type)?.value ?? '';
    return `${part('year')}/${part('month')}/${part('day')} ${part('hour')}:${part('minute')}`;
}

function formatBytes(value: number): string {
    if (!Number.isFinite(value) || value < 0) {
        return '--';
    }
    if (value < 1024) {
        return `${value} B`;
    }
    if (value < 1024 * 1024) {
        return `${(value / 1024).toFixed(1)} KiB`;
    }
    if (value < 1024 * 1024 * 1024) {
        return `${(value / (1024 * 1024)).toFixed(1)} MiB`;
    }
    return `${(value / (1024 * 1024 * 1024)).toFixed(1)} GiB`;
}

function escapeHtml(value: unknown): string {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function escapeAttribute(value: unknown): string {
    return escapeHtml(value);
}

const ADMIN_CSS = String.raw`
:root {
    color-scheme: light dark;
    --surface: var(--vscode-editor-background, #1e1e1e);
    --surface-raised: var(--vscode-sideBar-background, #252526);
    --surface-soft: var(--vscode-textCodeBlock-background, #2a2d2e);
    --text: var(--vscode-foreground, #cccccc);
    --muted: var(--vscode-descriptionForeground, #9da0a6);
    --outline: var(--vscode-panel-border, #454545);
    --primary: var(--vscode-button-background, #0e639c);
    --primary-text: var(--vscode-button-foreground, #ffffff);
    --primary-hover: var(--vscode-button-hoverBackground, #1177bb);
    --danger: var(--vscode-testing-iconFailed, #f14c4c);
    --warning: var(--vscode-editorWarning-foreground, #cca700);
    --success: var(--vscode-testing-iconPassed, #73c991);
}
* { box-sizing: border-box; }
body { margin: 0; min-width: 320px; color: var(--text); background: var(--surface); font-family: var(--vscode-font-family, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif); font-size: 12px; line-height: 1.45; }
button, input, select { font: inherit; }
button { cursor: pointer; }
button:disabled { cursor: not-allowed; opacity: .55; }
.admin-shell { max-width: 1440px; margin: 0 auto; padding: 24px clamp(16px, 4vw, 56px) 52px; }
.page-header { display: flex; align-items: center; justify-content: space-between; gap: 20px; margin-bottom: 20px; }
.page-header h1 { margin: 0; font-size: 26px; letter-spacing: -.02em; }
.page-header-actions { display: flex; align-items: center; flex-wrap: wrap; justify-content: flex-end; gap: 8px; }
h1, h2, h3, p { margin-top: 0; }
h2 { margin: 0; font-size: 20px; letter-spacing: -.01em; }
h3 { margin: 0 0 5px; font-size: 14px; }
.section-heading { margin: 22px 0 14px; }
.section-heading h2 { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.tab-bar { display: flex; gap: 5px; overflow-x: auto; border-bottom: 1px solid var(--outline); }
.tab-button { min-height: 40px; padding: 0 16px; border: 0; border-bottom: 2px solid transparent; color: var(--muted); background: transparent; font-size: 12px; white-space: nowrap; transition: color .16s ease, background-color .16s ease, border-color .16s ease; }
.tab-button:hover, .tab-button.active { color: var(--text); background: var(--surface-soft); }
.tab-button.active { border-bottom-color: var(--primary); font-weight: 700; }
.tab-panel { min-width: 0; animation: panel-enter .22s ease both; }
.overview-card, .default-banner, .inline-form, .form-card, .limit-card, .renew-settings-card, .image-upload-card, .resource-row { border: 1px solid var(--outline); border-radius: 12px; background: var(--surface-raised); transition: border-color .18s ease, background-color .18s ease, box-shadow .18s ease, transform .18s ease; }
.resource-row:hover { transform: translateY(-1px); box-shadow: 0 8px 20px rgba(0, 0, 0, .18); }
.stats-grid { display: grid; gap: 10px; margin-bottom: 10px; }
.service-stats { grid-template-columns: repeat(4, minmax(0, 1fr)); }
.people-stats { grid-template-columns: repeat(2, minmax(0, 1fr)); }
.stat-card { display: flex; align-items: center; justify-content: space-between; min-height: 64px; padding: 12px 14px; }
.stat-card span { color: var(--muted); }
.stat-card strong { font-size: 18px; font-weight: 700; }
.service-stats .stat-card:first-child strong { font-size: 16px; }
.orphan-card-value { display: flex; align-items: center; gap: 8px; }
.orphan-card-value .small-button { min-height: 28px; padding: 0 9px; }
.default-banner { min-height: 64px; justify-content: flex-start; flex-wrap: wrap; gap: 8px; margin-bottom: 12px; padding: 12px 14px; border-color: var(--outline); }
.default-banner.warning { border-color: var(--warning); background: var(--surface-soft); }
.default-banner.danger { border-color: var(--danger); background: var(--surface-soft); box-shadow: 0 0 0 1px var(--danger); }
.default-banner.danger .default-image-name { color: var(--danger); }
.default-image-copy { min-width: 0; flex: 1 1 auto; }
.default-image-line { display: flex; align-items: baseline; gap: 7px; min-width: 0; }
.default-label { flex: 0 0 auto; color: var(--muted); font-size: 11px; font-weight: 600; }
.default-image-name { min-width: 0; overflow: hidden; color: var(--text); font-size: 13px; font-weight: 600; line-height: 1.35; text-overflow: ellipsis; white-space: nowrap; }
label { display: flex; flex-direction: column; gap: 6px; color: var(--muted); font-size: 11px; }
input, select { min-height: 35px; padding: 6px 9px; border: 1px solid var(--outline); border-radius: 8px; color: var(--text); background: var(--surface); outline: 0; }
input:focus, select:focus { border-color: var(--primary); }
input[type="checkbox"], input[type="radio"] { width: 15px; height: 15px; min-height: 15px; margin: 0; padding: 0; accent-color: var(--primary); }
.tag, .count-badge { display: inline-flex; align-items: center; min-height: 23px; padding: 2px 8px; border: 1px solid var(--outline); border-radius: 999px; background: var(--surface-soft); color: var(--muted); font-size: 11px; font-weight: 500; white-space: nowrap; }
.warning-tag { border-color: var(--warning); color: var(--warning); }
.danger-tag { border-color: var(--danger); color: var(--danger); }
.status-chip.success { border-color: currentColor; color: var(--success); }
.status-chip.warning { border-color: currentColor; color: var(--warning); }
.status-chip.status-transitioning { animation: operation-pulse 1.2s ease-in-out infinite; }
.status-chip.error { border-color: currentColor; color: var(--danger); }
.status-chip.primary { border-color: currentColor; color: var(--primary-hover); }
.status-chip.neutral { border-color: var(--outline); color: var(--muted); }
.inline-form { display: flex; align-items: end; flex-wrap: wrap; gap: 12px; margin-bottom: 14px; padding: 14px; }
.inline-form label { flex: 1 1 240px; }
.primary-button, .tonal-button, .small-button { display: inline-flex; align-items: center; justify-content: center; min-height: 32px; padding: 0 13px; border: 1px solid transparent; border-radius: 8px; color: var(--primary-text); background: var(--primary); white-space: nowrap; transition: border-color .16s ease, background-color .16s ease, color .16s ease, transform .16s ease; }
.primary-button:hover { background: var(--primary-hover); }
.tonal-button, .small-button { color: var(--text); border-color: var(--outline); background: var(--surface-soft); }
.tonal-button:hover, .small-button:hover { border-color: var(--primary); }
.primary-button:not(:disabled):hover, .tonal-button:not(:disabled):hover, .small-button:not(:disabled):hover { transform: translateY(-1px); }
.danger-button { color: var(--danger); }
.limit-card { display: grid; grid-template-columns: minmax(180px, 1.1fr) repeat(5, minmax(100px, 1fr)) auto; align-items: center; gap: 12px; margin-bottom: 20px; padding: 14px; }
.limit-card > div { display: flex; flex-direction: column; justify-content: center; align-self: stretch; }
.limit-card p { margin-bottom: 0; color: var(--muted); font-size: 11px; }
.limit-card .limit-validation-error { grid-column: 1 / -1; color: var(--danger); font-size: 12px; }
.limit-card .tonal-button { min-width: 112px; min-height: 40px; padding: 0 18px; }
.renew-settings-card { display: grid; grid-template-columns: minmax(230px, 1.4fr) repeat(2, minmax(120px, 1fr)) auto; align-items: center; gap: 12px; margin-bottom: 20px; padding: 14px; }
.renew-settings-card > div { display: flex; flex-direction: column; justify-content: center; align-self: stretch; }
.renew-settings-card p { margin: 0; color: var(--muted); font-size: 11px; }
.renew-settings-card .renew-settings-error, .renew-settings-card .renew-settings-status, .renew-settings-card .renew-settings-client-error { grid-column: 1 / -1; }
.renew-settings-card .renew-settings-error, .renew-settings-card .renew-settings-client-error { color: var(--danger); font-size: 12px; }
.renew-settings-card .tonal-button { min-width: 112px; min-height: 40px; padding: 0 18px; }
.select-wrap { position: relative; display: block; min-width: 0; border: 1px solid var(--outline); border-radius: 10px; background: var(--surface); transition: border-color .15s ease, box-shadow .15s ease; }
.select-wrap:hover { border-color: var(--primary); }
.select-wrap:focus-within { border-color: var(--primary); box-shadow: 0 0 0 2px var(--surface-soft); }
.select-wrap select { width: 100%; min-height: 35px; appearance: none; padding: 6px 32px 6px 11px; border: 0; border-radius: 9px; background: transparent; font-weight: 500; cursor: pointer; }
.select-wrap select:focus { border: 0; }
.select-wrap::after { position: absolute; top: 50%; right: 11px; width: 6px; height: 6px; border-right: 1px solid currentColor; border-bottom: 1px solid currentColor; color: var(--muted); content: ''; pointer-events: none; transform: translateY(-65%) rotate(45deg); }
.custom-select {
    --select-background: var(--surface-raised);
    --select-foreground: var(--text);
    --select-border: var(--outline);
    --select-hover-background: var(--surface-soft);
    --select-selected-background: var(--primary);
    --select-selected-foreground: var(--primary-text);
    --select-focus: var(--primary);
    border: 0;
    background: transparent;
}
.custom-select:hover, .custom-select:focus-within { border-color: transparent; box-shadow: none; }
.custom-select::after { display: none; }
.custom-select .native-select { position: absolute; width: 1px; height: 1px; padding: 0; border: 0; opacity: 0; pointer-events: none; }
.select-trigger { display: flex; align-items: center; justify-content: space-between; gap: 10px; width: 100%; min-height: 37px; padding: 0 11px 0 12px; border: 1px solid var(--select-border); border-radius: 10px; color: var(--select-foreground); background: var(--select-background); font-size: 12px; font-weight: 600; text-align: left; }
.select-trigger:hover { border-color: var(--select-focus); background: var(--select-hover-background); }
.select-trigger:focus-visible { border-color: var(--select-focus); outline: 2px solid var(--select-focus); outline-offset: 1px; }
[data-select-label] { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.select-trigger-arrow { flex: 0 0 8px; width: 8px; height: 8px; border-right: 1.5px solid var(--select-foreground); border-bottom: 1.5px solid var(--select-foreground); transform: translateY(-2px) rotate(45deg); }
.custom-select.open .select-trigger-arrow { transform: translateY(2px) rotate(225deg); }
.select-menu { position: absolute; z-index: 40; top: calc(100% + 6px); left: 0; display: grid; grid-template-columns: 1fr; gap: 3px; width: 100%; min-width: 130px; max-height: 250px; overflow-y: auto; padding: 5px; border: 1px solid var(--select-border); border-radius: 10px; background: var(--select-background); box-shadow: 0 10px 24px var(--surface); opacity: 0; pointer-events: none; transform: translateY(-4px); visibility: hidden; transition: opacity .14s ease, transform .14s ease, visibility .14s ease; }
.custom-select.open .select-menu { opacity: 1; pointer-events: auto; transform: translateY(0); visibility: visible; }
.select-search-input { position: sticky; top: -5px; z-index: 1; width: 100%; min-height: 34px; background: var(--select-background); }
.select-search-empty { padding: 8px 9px; color: var(--muted); }
.select-options { display: grid; grid-template-columns: 1fr; gap: 3px; }
.select-option { width: 100%; min-height: 32px; padding: 0 9px; border: 0; border-radius: 7px; color: var(--select-foreground); background: var(--select-background); font-size: 12px; text-align: left; white-space: nowrap; }
.select-option:hover, .select-option.selected { color: var(--select-selected-foreground); background: var(--select-selected-background); }
.select-option:disabled { color: var(--muted); background: var(--select-background); cursor: not-allowed; }
.maintenance-api-select { flex: 1 1 100%; min-width: 0; }
.maintenance-api-fields { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
.maintenance-api-select .select-menu { max-height: none; overflow: visible; }
.maintenance-api-select .select-option { display: flex; align-items: center; gap: 9px; white-space: normal; }
.maintenance-api-check { flex: 0 0 15px; width: 15px; height: 15px; border: 1px solid var(--select-border); border-radius: 4px; background: var(--surface); }
.maintenance-api-select .select-option[aria-checked="true"] .maintenance-api-check { border-color: var(--select-focus); background: var(--select-focus); box-shadow: inset 0 0 0 3px var(--select-background); }
.collapsible-card { overflow: hidden; }
.maintenance-card.collapsible-card { overflow: visible; }
.form-card.collapsible-card { overflow: visible; }
.image-upload-card { width: 100%; margin-bottom: 14px; }
.collapsible-card > summary { list-style: none; }
.collapsible-card > summary::-webkit-details-marker { display: none; }
.collapsible-summary { display: flex; align-items: center; gap: 12px; min-height: 52px; padding: 0 18px; cursor: pointer; }
.collapsible-summary strong { font-size: 14px; }
.collapsible-summary > span:not(.collapse-chevron) { color: var(--muted); }
.collapse-chevron { width: 8px; height: 8px; margin-left: auto; border-right: 1px solid currentColor; border-bottom: 1px solid currentColor; color: var(--muted); transform: rotate(45deg); transition: transform .15s ease; }
.collapsible-card[open] .collapse-chevron { transform: translateY(2px) rotate(225deg); }
.upload-body, .create-form-body { border-top: 1px solid var(--outline); }
.upload-body { display: grid; gap: 18px; padding: 18px 20px 20px; }
.upload-file-row { display: flex; align-items: center; justify-content: flex-start; flex-wrap: wrap; gap: 12px; }
.selected-file { max-width: min(100%, 520px); overflow-wrap: anywhere; color: var(--muted); }
.upload-target-row { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; width: 100%; margin: 0 auto; }
.upload-target-row input { text-align: left; }
.upload-actions-row { display: flex; align-items: center; justify-content: flex-end; gap: 10px; }
.check-button { display: inline-flex; flex-direction: row; align-items: center; gap: 7px; min-height: 34px; padding: 0 11px; border: 1px solid var(--outline); border-radius: 8px; color: var(--text); background: var(--surface-soft); cursor: pointer; white-space: nowrap; }
.check-button:hover { border-color: var(--primary); }
.check-button.disabled { opacity: .55; cursor: not-allowed; }
.check-button.disabled:hover { border-color: var(--outline); }
.skip-git-replace-hint { color: var(--muted); font-size: 11px; }
.skip-git-replace-hint[hidden] { display: none; }
.form-card { margin-bottom: 18px; }
.inline-form.collapsible-card { display: block; padding: 0; }
.user-form-body { display: flex; align-items: end; gap: 12px; padding: 14px; border-top: 1px solid var(--outline); }
.user-form-body label { flex: 1 1 240px; }
.whitelist-add-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px; }
.user-form-body .primary-button { flex: 0 0 auto; }
.maintenance-form { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); align-items: end; gap: 13px 16px; padding: 18px; }
.maintenance-form [data-maintenance-type-fields]:not([hidden]) { display: contents; }
.maintenance-form .maintenance-type-field, .maintenance-form .maintenance-announcement-field, .maintenance-form .form-actions { grid-column: 1 / -1; }
.maintenance-form label { min-width: 0; }
.maintenance-form textarea { width: 100%; min-height: 72px; resize: vertical; padding: 8px 9px; border: 1px solid var(--outline); border-radius: 8px; color: var(--text); background: var(--surface); font: inherit; }
.maintenance-form fieldset { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 14px; min-width: 0; margin: 0; padding: 0; border: 0; }
.maintenance-form fieldset legend { width: 100%; padding: 0; margin-bottom: 2px; color: var(--muted); }
.maintenance-form .form-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.maintenance-row { display: grid; gap: 12px; }
.maintenance-card-heading { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; min-width: 0; }
.maintenance-title { display: flex; align-items: center; flex-wrap: wrap; gap: 7px; min-width: 0; }
.maintenance-title strong { min-width: 0; overflow-wrap: anywhere; font-size: 14px; }
.maintenance-status-enabled { border-color: var(--success); color: var(--success); background: color-mix(in srgb, var(--success) 12%, var(--surface-soft)); }
.maintenance-status-disabled { border-color: var(--danger); color: var(--danger); background: color-mix(in srgb, var(--danger) 12%, var(--surface-soft)); }
.maintenance-card-heading .row-actions { flex: 0 0 auto; }
.maintenance-details { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; min-width: 0; }
.maintenance-details span { display: grid; gap: 3px; min-width: 0; padding: 8px 9px; border: 1px solid var(--outline); border-radius: 8px; background: var(--surface); overflow-wrap: anywhere; }
.maintenance-details small { color: var(--muted); font-size: 10px; }
.maintenance-details strong { min-width: 0; overflow-wrap: anywhere; font-size: 11px; font-weight: 500; }
.maintenance-template { max-height: 220px; overflow: auto; margin: 0; padding: 10px; border: 1px solid var(--outline); border-radius: 8px; background: var(--surface); white-space: pre-wrap; overflow-wrap: anywhere; }
.maintenance-announcement { grid-column: 1 / -1; }
.maintenance-announcement strong { white-space: pre-wrap; }
.maintenance-row .row-actions { display: flex; align-items: center; flex-wrap: wrap; justify-content: flex-end; gap: 7px; padding-top: 12px; border-top: 1px solid var(--outline); }
.create-form-body { width: min(100%, 1000px); margin: 0 auto; padding: 17px 20px 20px; }
.form-note { margin-bottom: 17px; color: var(--muted); }
.form-row { display: grid; gap: 12px; margin-bottom: 13px; }
.single-field { grid-template-columns: minmax(0, 1fr); }
.two-fields { grid-template-columns: repeat(2, minmax(0, 1fr)); }
.branch-row { width: 100%; grid-template-columns: minmax(0, 1fr) auto; }
.task-fields-row { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; margin: -1px 0 13px; }
.task-fields-row.task-fields-disabled { opacity: .55; }
.task-fields-row input:disabled { background: var(--surface-soft); color: var(--muted); cursor: not-allowed; }
.task-fields-row small, .default-image-hint { min-height: 1.2em; color: var(--muted); font-size: 10px; line-height: 1.35; }
.task-fields-row small[hidden] { display: none; }
.default-image-hint { margin-top: 1px; overflow-wrap: anywhere; }
.branch-row .form-check { width: fit-content; max-width: 100%; justify-self: start; white-space: normal; }
.branch-row.gitee-options-disabled > label:first-child { opacity: .62; }
.branch-row.gitee-options-disabled > label:first-child input:disabled { background: var(--surface-soft); color: var(--muted); cursor: not-allowed; opacity: .68; }
.branch-row.gitee-options-disabled .form-check { border-color: var(--outline); color: var(--muted); background: var(--surface-soft); cursor: not-allowed; opacity: .68; }
.branch-row.gitee-options-disabled .form-check:hover { border-color: var(--outline); }
.branch-row.gitee-options-disabled .form-check input:disabled { accent-color: var(--muted); opacity: .55; }
.gitee-option-row { display: grid; grid-template-columns: 150px minmax(0, 1fr); align-items: center; gap: 12px; margin-bottom: 13px; }
.mode-radio { display: flex; flex-direction: row; align-items: center; gap: 7px; min-height: 35px; color: var(--text); cursor: pointer; }
.gitee-fields { min-width: 0; }
.mode-description { display: flex; align-items: center; min-height: 35px; color: var(--muted); }
.parts-fields { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; }
.gitee-fields.inactive { opacity: .58; }
.gitee-fields.inactive input { cursor: not-allowed; }
.form-check { width: 100%; align-self: end; justify-self: stretch; }
.form-actions { display: flex; align-items: center; justify-content: flex-end; flex-wrap: wrap; gap: 12px; margin-top: 4px; }
.form-actions .form-check { width: fit-content; align-self: center; justify-self: auto; }
.search-panel { display: flex; align-items: center; gap: 9px; width: 100%; margin: 0 0 13px; }
.search-box { display: flex; flex-direction: row; align-items: center; gap: 10px; flex: 1 1 auto; min-width: 0; padding: 0 13px; border: 1px solid var(--outline); border-radius: 9px; background: var(--surface-raised); color: var(--muted); }
.search-box input { width: 100%; min-height: 38px; border: 0; outline: 0; color: var(--text); background: transparent; }
.search-icon { position: relative; display: inline-block; flex: 0 0 14px; width: 14px; height: 14px; border: 2px solid currentColor; border-radius: 50%; }
.search-icon::after { position: absolute; right: -5px; bottom: -3px; width: 6px; height: 2px; border-radius: 2px; background: currentColor; content: ''; transform: rotate(45deg); transform-origin: left center; }
.list-controls { display: flex; align-items: center; flex-wrap: wrap; gap: 10px; margin-bottom: 12px; padding: 9px 10px; border: 1px solid var(--outline); border-radius: 10px; background: var(--surface-raised); }
.control-inline, .direction-control { display: flex; flex-direction: row; align-items: center; gap: 7px; min-height: 35px; white-space: nowrap; }
.control-inline > span:first-child, .direction-control > span:first-child { color: var(--muted); }
.control-inline .select-wrap { width: 130px; }
.direction-control { color: var(--muted); }
.sort-toggle { gap: 6px; color: var(--text); border-color: var(--outline); background: var(--surface-soft); }
.sort-toggle [data-sort-arrow] { color: var(--primary-hover); font-size: 14px; line-height: 1; }
.pagination { display: flex; align-items: center; gap: 7px; margin-left: auto; color: var(--muted); font-size: 11px; }
.resource-list { display: block; }
.resource-items { display: grid; gap: 10px; }
.resource-items[hidden], .resource-row[hidden], .empty-message[hidden] { display: none !important; }
.resource-row { min-width: 0; padding: 14px; }
.waiting-queue-row, .waiting-queue-row .resource-main { display: flex; align-items: center; gap: 12px; }
.waiting-queue-row .resource-main { flex: 1 1 auto; }
.waiting-queue-row .waiting-queue-index { flex: none; min-width: 26px; padding: 4px 6px; border: 1px solid var(--outline); border-radius: 999px; text-align: center; font-variant-numeric: tabular-nums; }
.waiting-queue-row button { flex: none; }
.user-list .resource-row { display: flex; align-items: center; gap: 12px; }
.whitelist-limit-controls { display: flex; align-items: center; gap: 7px; }
.whitelist-limit-label { color: var(--muted); font-size: 11px; white-space: nowrap; }
.whitelist-limit-input { width: 100px; }
.user-list .resource-main { flex: 1 1 auto; }
.resource-main { display: grid; flex: 1 1 220px; gap: 4px; min-width: 0; }
.resource-main strong { overflow-wrap: anywhere; font-size: 13px; }
.resource-main span { color: var(--muted); font-size: 11px; overflow-wrap: anywhere; }
.image-row { display: flex; align-items: center; flex-wrap: nowrap; gap: 14px; }
.image-row .resource-main { flex: 1 1 auto; min-width: 0; }
.image-title { display: flex; align-items: center; flex-wrap: wrap; gap: 7px; min-width: 0; }
.image-title strong { min-width: 0; overflow-wrap: anywhere; }
.image-size { color: var(--muted); }
.row-actions { display: flex; align-items: center; flex-wrap: wrap; justify-content: flex-end; gap: 7px; }
.image-row .row-actions { flex: 0 0 auto; }
.row-check { font-size: 11px; }
.container-row { display: grid; gap: 15px; }
.container-card-heading { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; min-width: 0; }
.container-heading-actions { display: flex; align-items: center; flex: 0 0 auto; gap: 7px; }
.container-identity { display: flex; align-items: center; flex: 1 1 auto; min-width: 0; }
.container-identity .resource-main { flex: 1 1 auto; }
.container-identity .resource-main strong { font-size: 14px; }
.container-title { display: flex; align-items: center; flex-wrap: wrap; gap: 7px; min-width: 0; }
.container-title strong { min-width: 0; overflow-wrap: anywhere; }
.container-copy-field { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; min-width: 0; }
.container-copy-field > span { min-width: 0; }
.copy-value-button { display: grid; place-items: center; flex: 0 0 28px; width: 28px; height: 28px; min-height: 28px; padding: 0; border: 0; border-radius: 50%; color: var(--muted); background: transparent; }
.copy-value-button:hover { border-color: transparent; color: var(--text); background: var(--surface-soft); }
.copy-value-button .icon { width: 15px; height: 15px; }
.copy-value-button .copied-icon, .copy-value-button.copy-complete .copy-icon { display: none; }
.copy-value-button.copy-complete { color: var(--success); }
.copy-value-button.copy-complete .copied-icon { display: block; }
.log-button { flex: 0 0 auto; color: var(--primary-hover); }
.connect-button { flex: 0 0 auto; }
.container-details { display: grid; gap: 8px; }
.container-info-row { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
.detail-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(145px, 1fr)); gap: 8px; }
.detail-item { display: grid; gap: 3px; min-width: 0; padding: 8px 9px; border: 1px solid var(--outline); border-radius: 8px; background: var(--surface); }
.detail-item span { color: var(--muted); font-size: 10px; }
.detail-item strong { min-width: 0; overflow-wrap: anywhere; font-size: 11px; font-weight: 500; }
.usage-metric-low span, .usage-metric-low strong { color: var(--vscode-testing-iconPassed, #3fb950); }
.usage-metric-warning span, .usage-metric-warning strong { color: var(--vscode-editorWarning-foreground, #e5c07b); }
.usage-metric-critical span, .usage-metric-critical strong { color: var(--vscode-errorForeground, #f28b82); }
.usage-metric-unavailable span, .usage-metric-unavailable strong { color: var(--text); }
.container-actions { display: grid; gap: 8px; padding-top: 12px; border-top: 1px solid var(--outline); }
.container-operation-row, .container-expiration-row { display: flex; align-items: center; justify-content: flex-end; flex-wrap: wrap; gap: 7px; }
.container-expiration-row { padding-top: 0; }
.deleted-row { border-color: var(--danger); }
.container-row.status-border-success { border-color: var(--success); }
.container-row.status-border-warning { border-color: var(--warning); }
.container-row.status-border-error { border-color: var(--danger); }
.container-row.status-border-primary { border-color: var(--primary-hover); }
.container-row.status-border-neutral { border-color: var(--outline); }
.inline-number { width: 130px; min-height: 32px; }
.empty-message { padding: 26px; border: 1px dashed var(--outline); border-radius: 10px; color: var(--muted); text-align: center; }
.log-modal { position: fixed; z-index: 100; inset: 0; display: grid; place-items: center; padding: 24px; background: rgb(0 0 0 / 45%); }
.log-modal[hidden] { display: none; }
.log-dialog { display: grid; grid-template-rows: auto minmax(260px, 1fr); width: min(100%, 900px); max-height: min(80vh, 720px); overflow: hidden; border: 1px solid var(--outline); border-radius: 14px; background: var(--surface-raised); box-shadow: 0 16px 40px rgb(0 0 0 / 28%); }
.log-dialog-header { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 14px 16px; border-bottom: 1px solid var(--outline); }
.log-dialog-label { display: block; margin-bottom: 3px; color: var(--muted); font-size: 11px; }
.log-dialog-header strong { overflow-wrap: anywhere; font-size: 14px; }
.log-dialog-actions { display: flex; align-items: center; gap: 7px; }
.log-content { min-height: 260px; margin: 0; overflow: auto; padding: 16px; color: var(--text); background: var(--surface); font-family: var(--vscode-editor-font-family, monospace); font-size: 11px; line-height: 1.55; white-space: pre-wrap; overflow-wrap: anywhere; }
.status-page { display: grid; place-items: center; min-height: 100vh; padding: 24px; background: var(--surface); }
.status-card { width: min(100%, 480px); padding: 30px; text-align: center; }
.status-card h1 { font-size: 22px; }
.status-card p { color: var(--muted); line-height: 1.6; white-space: pre-line; }
.status-icon { display: inline-grid; place-items: center; width: 34px; height: 34px; margin-bottom: 15px; border-radius: 50%; color: var(--primary-text); background: var(--danger); font-weight: 700; }
.spinner { display: inline-block; width: 24px; height: 24px; margin-bottom: 18px; border: 3px solid var(--outline); border-top-color: var(--primary); border-radius: 50%; animation: spin .8s linear infinite; }
@keyframes spin { to { transform: rotate(360deg); } }
@keyframes panel-enter { from { opacity: 0; transform: translateY(5px); } to { opacity: 1; transform: translateY(0); } }
@keyframes operation-pulse { 50% { opacity: .52; } }
@media (prefers-reduced-motion: reduce) {
    *, *::before, *::after { animation-duration: .01ms !important; animation-iteration-count: 1 !important; scroll-behavior: auto !important; transition-duration: .01ms !important; }
}
@media (max-width: 1120px) {
    .limit-card { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .limit-card > div { grid-column: 1 / -1; }
    .limit-card .tonal-button { justify-self: end; }
}
@media (max-width: 980px) {
    .renew-settings-card { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .renew-settings-card > div { grid-column: 1 / -1; }
    .renew-settings-card .tonal-button { justify-self: end; }
    .image-row { align-items: flex-start; flex-wrap: wrap; }
    .image-row .row-actions { flex: 1 1 100%; justify-content: flex-start; }
    .gitee-option-row { grid-template-columns: 130px minmax(0, 1fr); }
}
@media (max-width: 700px) {
    .admin-shell { padding: 20px 14px 38px; }
    .page-header h1 { font-size: 23px; }
    .service-stats, .people-stats { grid-template-columns: 1fr; }
    .container-card-heading { flex-wrap: wrap; }
    .maintenance-card-heading { flex-wrap: wrap; }
    .maintenance-card-heading .row-actions { flex: 1 1 100%; justify-content: flex-start; }
    .container-heading-actions { flex: 1 1 100%; flex-wrap: wrap; }
    .collapsible-summary { align-items: flex-start; flex-wrap: wrap; padding: 13px 15px; }
    .collapsible-summary > span:not(.collapse-chevron) { flex: 1 1 100%; order: 3; }
    .collapse-chevron { margin-top: 4px; }
    .gitee-option-row { grid-template-columns: 1fr; gap: 6px; }
    .parts-fields, .upload-target-row { grid-template-columns: 1fr; }
    .two-fields { grid-template-columns: 1fr; }
    .container-info-row { grid-template-columns: 1fr; }
    .form-check { justify-self: start; }
    .task-fields-row { grid-template-columns: 1fr; }
    .container-operation-row, .container-expiration-row { justify-content: stretch; }
    .container-expiration-row .inline-number, .container-expiration-row .small-button { flex: 1 1 100%; width: 100%; }
    .upload-actions-row { justify-content: flex-start; }
    .user-form-body { align-items: stretch; flex-direction: column; }
    [data-form="whitelistUser"] .user-form-body label { flex: initial; }
    .user-form-body .primary-button { align-self: flex-end; }
    .maintenance-form, .maintenance-details { grid-template-columns: minmax(0, 1fr); }
    .maintenance-announcement { grid-column: auto; }
    .user-list .resource-row { flex-wrap: wrap; }
    .whitelist-limit-controls { flex: 1 1 100%; }
    .whitelist-limit-input { flex: 1 1 auto; width: auto; }
    .pagination { margin-left: 0; }
}
@media (max-width: 520px) {
    .limit-card, .renew-settings-card { grid-template-columns: 1fr; }
    .limit-card > div { grid-column: auto; }
    .limit-card .tonal-button { justify-self: stretch; }
    .renew-settings-card > div { grid-column: auto; }
    .renew-settings-card .tonal-button { justify-self: stretch; }
    .list-controls { align-items: stretch; }
    .pagination { width: 100%; justify-content: space-between; }
}
body.vscode-light { color-scheme: light; }
body.vscode-dark { color-scheme: dark; }
body.vscode-high-contrast { color-scheme: dark; }

/* ---- 层级与描边强化 ---- */
:root { --outline-soft: var(--vscode-editorWidget-border, rgb(128 128 128 / 35%)); }
.page-header { padding-bottom: 16px; margin-bottom: 22px; border-bottom: 1px solid var(--outline); }
.section-heading { display: flex; align-items: center; justify-content: space-between; padding-bottom: 10px; margin: 24px 0 14px; border-bottom: 1px solid var(--outline); }
.tab-panel { border-top: 1px solid var(--outline); padding-top: 6px; }
.stats-grid { margin-bottom: 10px; }
.overview-card, .default-banner, .inline-form, .form-card, .limit-card, .renew-settings-card, .image-upload-card, .resource-row { border-width: 1px; }
.overview-card, .inline-form, .form-card, .limit-card, .image-upload-card { box-shadow: 0 1px 2px rgb(0 0 0 / 10%); }
.limit-card { border-color: var(--outline); }
.resource-row { border-color: var(--outline); box-shadow: 0 1px 0 rgb(0 0 0 / 14%); }
.container-row.status-border-success { border-color: var(--success); box-shadow: inset 0 2px 0 var(--success); }
.container-row.status-border-warning { border-color: var(--warning); box-shadow: inset 0 2px 0 var(--warning); }
.container-row.status-border-error { border-color: var(--danger); box-shadow: inset 0 2px 0 var(--danger); }
.container-row.status-border-primary { border-color: var(--primary-hover); box-shadow: inset 0 2px 0 var(--primary-hover); }
.detail-item { border-color: var(--outline-soft); }
.list-controls { border-color: var(--outline); background: var(--surface-raised); }
.collapsible-summary { border-bottom: 1px solid transparent; }
.collapsible-card[open] > .collapsible-summary { border-bottom-color: var(--outline); }
.empty-message { border-color: var(--outline-soft); background: var(--surface); }

/* ---- 类型与批量检查 ---- */
.default-banners { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 10px; margin-bottom: 12px; }
.default-banner { margin-bottom: 0; }
.default-banner { border-width: 1px; }
.container-type-badge { border-style: dashed; color: var(--vscode-descriptionForeground, #4b454d); }
.default-type-tag { color: var(--vscode-descriptionForeground, #4b454d); }
.container-type-badge[data-container-type="testagent_cloud"], .default-type-tag[data-container-type="testagent_cloud"] { color: var(--vscode-textLink-foreground, #8ab4f8); }
.container-type-badge[data-container-type="testagent_cloud_chrome"], .default-type-tag[data-container-type="testagent_cloud_chrome"] { color: var(--vscode-testing-iconPassed, #3fb950); }
.container-type-badge[data-container-type="autotest_cloud"], .default-type-tag[data-container-type="autotest_cloud"] { color: var(--vscode-charts-yellow, #e5c07b); }
.form-row.type-image-row .select-wrap { width: 100%; }
.volume-panel { min-width: 0; }
.data-pivot-status { display: flex; align-items: center; flex-wrap: wrap; gap: 10px; color: var(--muted); }
.data-pivot-controls { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; margin: 14px 0; }
.data-pivot-controls select { width: 100%; }
.data-pivot-pies { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
.data-pivot-chart-card, .data-pivot-line-card { min-width: 0; padding: 14px; border: 1px solid var(--outline); border-radius: 10px; background: var(--surface-raised); }
.data-pivot-chart-card h3 { margin-bottom: 12px; }
.data-pivot-pie-content { display: grid; grid-template-columns: minmax(110px, .7fr) minmax(0, 1.3fr); align-items: center; gap: 12px; }
.data-pivot-pie { display: block; width: min(100%, 210px); margin: auto; overflow: visible; }
.pie-segment { transform-box: fill-box; transform-origin: center; transition: transform 160ms ease, opacity 160ms ease; cursor: pointer; }
.data-pivot-pie:hover .pie-segment { opacity: .55; }
.data-pivot-pie:hover .pie-segment:hover, .pie-segment:focus { opacity: 1; transform: scale(1.08); }
.pie-segment:focus { outline: none; }
.pie-segment:focus .pie-slice, .pie-segment:focus .pie-full { stroke: var(--vscode-focusBorder, #007fd4); stroke-width: 2; }
.pie-slice, .pie-full { stroke: var(--surface-raised); stroke-width: 1; }
.pie-empty { fill: var(--surface-soft); stroke: var(--outline); stroke-width: 1; }
.data-pivot-legend { display: grid; gap: 5px; max-height: 220px; overflow: auto; padding: 0; margin: 0; list-style: none; }
.data-pivot-legend li { display: grid; grid-template-columns: 12px minmax(0, 1fr) auto; align-items: center; gap: 7px; min-width: 0; }
.data-pivot-legend li > span { overflow-wrap: anywhere; }
.data-pivot-legend li.data-pivot-empty { display: block; white-space: nowrap; }
.data-pivot-legend strong { font-variant-numeric: tabular-nums; white-space: nowrap; }
.pie-legend-swatch, .series-swatch { width: 12px; height: 12px; }
.data-pivot-empty { color: var(--muted); }
.data-pivot-line-card { margin-top: 12px; }
.data-pivot-series-list { display: flex; flex-wrap: wrap; gap: 7px; margin-bottom: 10px; }
.data-pivot-series { display: inline-flex; flex-direction: row; align-items: center; gap: 6px; min-height: 30px; padding: 4px 8px; border: 1px solid var(--outline); border-radius: 7px; color: var(--text); cursor: pointer; }
.data-pivot-series:focus-within { outline: 2px solid var(--primary); outline-offset: 1px; }
.data-pivot-chart-frame { width: 100%; overflow: hidden; }
.data-pivot-line-chart { display: block; width: 100%; height: 360px; }
.chart-grid line { stroke: var(--outline); stroke-dasharray: 3 4; }
.chart-grid text, .chart-axis-title, .chart-x-label { fill: var(--muted); font-family: var(--vscode-font-family, sans-serif); font-size: 10px; }
.chart-axis { stroke: var(--muted); }
.chart-x-tick line { stroke: var(--muted); }
.chart-series { fill: none; transition: opacity 160ms ease; }
.chart-line { fill: none; stroke-width: 2; vector-effect: non-scaling-stroke; transition: stroke-width 160ms ease; }
.chart-point { fill: var(--surface-raised); stroke-width: 2; vector-effect: non-scaling-stroke; }
.data-pivot-line-chart.has-active-series .chart-series:not(.is-active) { opacity: .2; }
.chart-series.is-active .chart-line { stroke-width: 4; }
.chart-interaction { fill: none; stroke: transparent; stroke-width: 14; stroke-linecap: round; stroke-linejoin: round; vector-effect: non-scaling-stroke; pointer-events: stroke; }
.chart-hover-point { fill: var(--surface-raised); stroke-width: 3; vector-effect: non-scaling-stroke; }
@media (prefers-reduced-motion: reduce) {
    .pie-segment, .chart-series, .chart-line { transition: none; }
}
@media (max-width: 700px) {
    .data-pivot-controls, .data-pivot-pies { grid-template-columns: 1fr; }
    .data-pivot-pie-content { grid-template-columns: minmax(100px, .65fr) minmax(0, 1.35fr); }
}
.volume-status-card { display: grid; place-items: center; min-height: 300px; padding: 42px 24px; border: 1px solid var(--outline); border-radius: 14px; background: var(--surface-raised); text-align: center; }
.volume-status-card h3 { margin-bottom: 8px; font-size: 18px; }
.volume-status-card p { max-width: 560px; margin-bottom: 18px; color: var(--muted); white-space: pre-line; }
.volume-error-card { border-color: var(--danger); box-shadow: inset 0 2px 0 var(--danger); }
.volume-external-card { border-color: var(--primary); box-shadow: inset 0 2px 0 var(--primary); }
.volume-status-icon { display: inline-grid; place-items: center; width: 34px; height: 34px; margin-bottom: 16px; border-radius: 50%; color: var(--primary-text); background: var(--primary); font-weight: 700; }
.volume-status-icon.error { background: var(--danger); }
.volume-frame-card { display: grid; gap: 10px; min-width: 0; }
.volume-frame-toolbar { display: flex; align-items: center; justify-content: space-between; gap: 10px; min-height: 35px; color: var(--muted); }
.volume-frame-toolbar > span:first-child { color: var(--text); font-size: 13px; font-weight: 600; }
.volume-frame-shell { position: relative; min-height: min(70vh, 760px); overflow: hidden; border: 1px solid var(--outline); border-radius: 12px; background: #fff; }
.volume-frame-shell iframe { display: block; width: 100%; height: min(70vh, 760px); min-height: 520px; border: 0; background: #fff; }
.volume-frame-loading, .volume-frame-error { position: absolute; z-index: 1; inset: 0; display: grid; place-items: center; align-content: center; gap: 4px; padding: 24px; background: var(--surface-raised); text-align: center; }
.volume-frame-loading[hidden], .volume-frame-error[hidden] { display: none; }
.volume-frame-loading .spinner { margin-bottom: 8px; }
.volume-frame-error { color: var(--text); }
.volume-frame-error strong { font-size: 16px; }
.volume-frame-error p { margin: 4px 0 14px; color: var(--muted); }
@media (max-width: 520px) {
    .volume-frame-shell, .volume-frame-shell iframe { min-height: 420px; height: 65vh; }
    .volume-frame-toolbar { align-items: flex-start; flex-direction: column; }
}
`;
