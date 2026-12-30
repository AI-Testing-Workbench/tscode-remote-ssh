import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Script } from 'node:vm';
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { AdminPanel } from '../src/adminPanel';
import { ADMIN_WEBVIEW_SCRIPT } from '../src/adminWebview/script';
import { renderAdminPage } from '../src/adminWebview/view';
import type { AdminDefaultImage, AdminPanelState } from '../src/adminWebview/types';
import { REST_ERROR_CODES, RestClientError, type AdminRestApi, type UserRestApi } from '../src/api/restClient';
import * as vscode from './mocks/vscode';
import { ContainerOperationRegistry } from '../src/containerOperations';
import { ContainerInitializationError, type ContainerInitializationInput } from '../src/containerInitializationPoller';

const activePanels: AdminPanel[] = [];

describe('AdminPanel', () => {
    beforeEach(() => {
        vscode.resetConfiguration();
        vscode.window.createWebviewPanel.mockReset();
        vscode.window.showOpenDialog.mockReset();
        vscode.window.showWarningMessage.mockReset();
        vscode.window.showErrorMessage.mockReset();
        vscode.window.showInformationMessage.mockReset();
        vscode.env.clipboard.writeText.mockReset();
        vscode.env.openExternal.mockReset();
        vscode.env.openExternal.mockResolvedValue(true);
        vscode.commands.executeCommand.mockReset();
    });

    afterEach(() => {
        activePanels.splice(0).forEach(panel => panel.dispose());
        vi.useRealTimers();
    });

    it('opens one secured panel and reloads all administrator datasets after a fresh check', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const userApi = createUserApi(true);
        const adminApi = createAdminApi();
        const userApiFactory = vi.fn(() => userApi);
        const adminApiFactory = vi.fn(() => adminApi);
        const adminPanel = createPanel({ userApiFactory, adminApiFactory });

        await adminPanel.open();
        await adminPanel.open();

        expect(vscode.window.createWebviewPanel).toHaveBeenCalledOnce();
        expect(panel.reveal).toHaveBeenCalledWith(vscode.ViewColumn.Active);
        expect(vscode.window.createWebviewPanel).toHaveBeenCalledWith(
            'testagentRemote.adminPanel',
            '管理员页面',
            vscode.ViewColumn.Active,
            expect.objectContaining({
                enableScripts: true,
                enableForms: false,
                localResourceRoots: [],
                retainContextWhenHidden: true,
            }),
        );
        expect(userApi.checkAdmin).toHaveBeenCalledWith({ user_id: 'admin-1' });
        expect(adminApiFactory).toHaveBeenCalledWith('https://api.example.test', 'admin-1');
        expect(adminApiFactory).toHaveBeenCalledOnce();
        expect(adminApi.listImages).toHaveBeenCalledOnce();
        expect(adminApi.getDefaultImage).toHaveBeenCalledWith('testagent_cloud');
        expect(adminApi.getDefaultImage).toHaveBeenCalledWith('autotest_cloud');
        expect(adminApi.getDefaultImage).toHaveBeenCalledTimes(2);
        expect(adminApi.listContainers).toHaveBeenCalledOnce();
        expect(adminApi.listOrphanContainers).toHaveBeenCalledOnce();
        expect(adminApi.getState).toHaveBeenCalledOnce();
        expect(adminApi.getContainerLimit).toHaveBeenCalledOnce();
        expect(adminApi.getRenewSettings).toHaveBeenCalledOnce();
        expect(adminApi.listWhitelistUsers).toHaveBeenCalledOnce();
        expect(adminApi.listAdminUsers).toHaveBeenCalledOnce();
        expect(panel.webview.options).toMatchObject({});
        expect(panel.webview.html).toContain('<h1>管理员页面</h1>');
        expect(panel.webview.html).not.toContain('管理员控制台');
        expect(panel.webview.html).toContain('镜像管理');
        expect(panel.webview.html).toContain('容器管理');
        expect([...panel.webview.html.matchAll(/data-action="tab" data-tab="([^"]+)"/g)].map(match => match[1])).toEqual([
            'images', 'containers', 'volume', 'waitingQueue', 'maintenance', 'whitelist', 'adminUsers', 'dataPivot',
        ]);
        expect(panel.webview.html).toContain('白名单用户');
        expect(panel.webview.html).toContain('管理员用户');
        expect(panel.webview.html).toContain('data-default-sort');
        expect(panel.webview.html).toContain('data-sort-toggle');
        expect(panel.webview.html).toContain('data-status-filter');
        expect(panel.webview.html).toContain('data-page-size');
        expect(panel.webview.html).toContain('default-banner');
        expect(panel.webview.html).toContain('stats-grid');
        expect(panel.webview.html).toContain('limit-card');
        expect(panel.webview.html).toContain('renew-settings-card');
        expect(panel.webview.html).toContain('自动续期时长 (小时)');
        expect(panel.webview.html).toContain('最高续期次数');
        expect(panel.webview.html).toContain('data-field="renew_time"');
        expect(panel.webview.html).toContain('data-field="renew_max"');
        expect(panel.webview.html).toContain('search-icon');
        expect(panel.webview.html).not.toContain('scope-label');
        expect(panel.webview.html).toContain('script-src \'nonce-');
        expect(panel.webview.html).not.toContain('主题切换');
    });

    it('loads the waiting queue on demand, on refresh and again on reentry', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        adminApi.listWaitingQueue = vi.fn(async () => [
            { user_id: 'user-a', service_id: 'secret-service-a', processing: true },
            { user_id: 'user-b', service_id: 'secret-service-b', processing: false },
            { user_id: 'user-a', service_id: 'secret-service-c', processing: false },
        ]);
        const adminPanel = createPanel({ adminApiFactory: () => adminApi });

        await adminPanel.open();
        expect(adminApi.listWaitingQueue).not.toHaveBeenCalled();
        await send(panel, { command: 'selectTab', tab: 'waitingQueue' });

        expect(adminApi.listWaitingQueue).toHaveBeenCalledOnce();
        expect(getWaitingQueueState(adminPanel)?.status).toBe('ready');
        expect(getWaitingQueueState(adminPanel)?.items.map(item => item.service_id)).toEqual([
            'secret-service-a', 'secret-service-b', 'secret-service-c',
        ]);
        const markup = getLatestAdminUpdateHtml(panel);
        expect(markup).toContain('排队队列');
        expect(markup).toContain('user-a');
        expect(markup).toContain('user-b');
        expect(markup).toContain('data-service-id="secret-service-a"');
        expect(markup).not.toContain('processing');
        expect(markup).toContain('data-service-id="secret-service-a">删除</button>');
        expect(markup).toContain('>1</span>');
        expect(markup).toContain('>3</span>');

        await send(panel, { command: 'refresh' });
        await vi.waitFor(() => expect(adminApi.listWaitingQueue).toHaveBeenCalledTimes(2));
        await send(panel, { command: 'selectTab', tab: 'adminUsers' });
        await send(panel, { command: 'refresh' });
        expect(adminApi.listWaitingQueue).toHaveBeenCalledTimes(2);
        await send(panel, { command: 'selectTab', tab: 'waitingQueue' });
        expect(adminApi.listWaitingQueue).toHaveBeenCalledTimes(3);
    });

    it('deletes just the selected queue item after confirmation and updates the remaining order', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        const first = { user_id: 'alice', service_id: 'first', processing: true };
        const second = { ...first, service_id: 'second', processing: false };
        vi.mocked(adminApi.listWaitingQueue).mockResolvedValueOnce([first, second]).mockResolvedValue([second]);
        const adminPanel = createPanel({ adminApiFactory: () => adminApi });
        await adminPanel.open();
        await send(panel, { command: 'selectTab', tab: 'waitingQueue' });
        vscode.window.showWarningMessage.mockResolvedValueOnce(undefined);
        await send(panel, { command: 'deleteWaitingQueueItem', serviceId: 'first' });
        expect(adminApi.deleteWaitingQueueItem).not.toHaveBeenCalled();
        vscode.window.showWarningMessage.mockImplementation(async (_message, _options, ...items) => items[0]);
        await send(panel, { command: 'deleteWaitingQueueItem', serviceId: 'first' });
        expect(adminApi.deleteWaitingQueueItem).toHaveBeenCalledExactlyOnceWith('first');
        expect(getWaitingQueueState(adminPanel)?.items).toEqual([second]);
        expect(getLatestAdminUpdateHtml(panel)).not.toContain('data-service-id="first"');
        expect(getLatestAdminUpdateHtml(panel)).toContain('class="waiting-queue-index">1</span>');
    });

    it('isolates queue load errors and retries only while the queue tab is active', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        adminApi.listWaitingQueue = vi.fn().mockRejectedValueOnce(new Error('queue unavailable')).mockResolvedValueOnce([]);
        const adminPanel = createPanel({ adminApiFactory: () => adminApi });

        await adminPanel.open();
        await send(panel, { command: 'selectTab', tab: 'waitingQueue' });
        expect(getWaitingQueueState(adminPanel)).toMatchObject({ status: 'error', error: 'queue unavailable' });
        expect(panel.webview.html).toContain('管理员页面</h1>');
        await send(panel, { command: 'selectTab', tab: 'adminUsers' });
        await send(panel, { command: 'retryWaitingQueue' });
        expect(adminApi.listWaitingQueue).toHaveBeenCalledOnce();

        await send(panel, { command: 'selectTab', tab: 'waitingQueue' });
        expect(adminApi.listWaitingQueue).toHaveBeenCalledTimes(2);
        expect(getWaitingQueueState(adminPanel)).toMatchObject({ status: 'ready', items: [] });
        expect(getLatestAdminUpdateHtml(panel)).toContain('当前暂无排队请求');
    });

    it('validates queue deletion before and after confirmation and refreshes after failure', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        const items = [
            { user_id: 'duplicate-user', service_id: 'service-a', processing: true },
            { user_id: 'duplicate-user', service_id: 'service-b', processing: false },
        ];
        adminApi.listWaitingQueue = vi.fn(async () => items);
        adminApi.deleteWaitingQueueItem = vi.fn().mockRejectedValue(new Error('delete failed'));
        const adminPanel = createPanel({ adminApiFactory: () => adminApi });
        vscode.window.showWarningMessage.mockImplementation(async (_message, _options, ...items) => items[0]);

        await adminPanel.open();
        await send(panel, { command: 'selectTab', tab: 'waitingQueue' });
        await send(panel, { command: 'deleteWaitingQueueItem', serviceId: 'unknown' });
        expect(vscode.window.showWarningMessage).not.toHaveBeenCalled();
        expect(adminApi.deleteWaitingQueueItem).not.toHaveBeenCalled();

        await send(panel, { command: 'deleteWaitingQueueItem', serviceId: 'service-b', requestId: 'queue-delete-1' });
        expect(vscode.window.showWarningMessage).toHaveBeenCalledWith('确认删除用户 duplicate-user 的排队请求？', { modal: true }, '删除');
        expect(adminApi.deleteWaitingQueueItem).toHaveBeenCalledWith('service-b');
        expect(adminApi.listWaitingQueue).toHaveBeenCalledTimes(2);
        expect(vscode.window.showErrorMessage).toHaveBeenCalledWith('delete failed');
        expect(getWaitingQueueState(adminPanel)?.items).toHaveLength(2);
    });

    it('does not delete a queue service that changed while confirmation was open', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        adminApi.listWaitingQueue = vi.fn(async () => [{ user_id: 'user-a', service_id: 'service-a', processing: false }]);
        let resolveConfirmation!: (value: string | undefined) => void;
        vscode.window.showWarningMessage.mockImplementation(() => new Promise(resolve => { resolveConfirmation = resolve; }));
        const adminPanel = createPanel({ adminApiFactory: () => adminApi });

        await adminPanel.open();
        await send(panel, { command: 'selectTab', tab: 'waitingQueue' });
        const deletion = send(panel, { command: 'deleteWaitingQueueItem', serviceId: 'service-a', requestId: 'queue-race-1' });
        await vi.waitFor(() => expect(vscode.window.showWarningMessage).toHaveBeenCalledOnce());
        (adminPanel as unknown as { state: AdminPanelState }).state.waitingQueue!.items = [
            { user_id: 'user-b', service_id: 'service-a', processing: false },
        ];
        resolveConfirmation('删除');
        await deletion;

        expect(adminApi.deleteWaitingQueueItem).not.toHaveBeenCalled();
        await vi.waitFor(() => expect(adminApi.listWaitingQueue).toHaveBeenCalledTimes(2));
    });

    it('loads history only when the data pivot tab opens and reuses it for local changes', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        const adminPanel = createPanel({ adminApiFactory: vi.fn(() => adminApi) });

        await adminPanel.open();
        expect(adminApi.getHistoryData).not.toHaveBeenCalled();

        const initialSelection = {
            rangeStart: '2026-12-10T08:00',
            rangeEnd: '2026-12-11T08:00',
            interval: 'auto',
            selectedSeries: null,
        };
        await send(panel, { command: 'selectTab', tab: 'dataPivot', dataPivotSelection: initialSelection });
        await vi.waitFor(() => expect(getDataPivotState(adminPanel)?.status).toBe('ready'));
        expect(adminApi.getHistoryData).toHaveBeenCalledOnce();
        expect(panel.webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({ command: 'adminUpdate' }));

        await send(panel, {
            command: 'dataPivotOptions',
            selection: { ...initialSelection, interval: 'hour', selectedSeries: [] },
        });
        await vi.waitFor(() => expect(getDataPivotState(adminPanel)).toMatchObject({
            status: 'ready',
            selection: { interval: 'hour', selectedSeries: [] },
            aggregate: { series: [] },
        }));
        expect(adminApi.getHistoryData).toHaveBeenCalledOnce();

        await send(panel, { command: 'selectTab', tab: 'adminUsers' });
        await send(panel, { command: 'refresh' });
        await vi.waitFor(() => expect(adminApi.getHistoryData).toHaveBeenCalledTimes(2));
        await vi.waitFor(() => expect(getDataPivotState(adminPanel)?.status).toBe('ready'));
        await send(panel, { command: 'selectTab', tab: 'dataPivot' });
        await vi.waitFor(() => expect(getDataPivotState(adminPanel)?.status).toBe('ready'));
        expect(adminApi.getHistoryData).toHaveBeenCalledTimes(2);
    });

    it('keeps history endpoint failures inside the data pivot and supports retry', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        adminApi.getHistoryData = vi.fn()
            .mockRejectedValueOnce(new Error('history connection failed'))
            .mockResolvedValueOnce([]);
        const adminPanel = createPanel({ adminApiFactory: vi.fn(() => adminApi) });

        await adminPanel.open();
        await send(panel, { command: 'selectTab', tab: 'dataPivot' });
        await vi.waitFor(() => expect(getDataPivotState(adminPanel)).toMatchObject({ status: 'error', errorKind: 'request' }));
        expect(panel.webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({
            command: 'adminUpdate',
            html: expect.stringContaining('历史数据暂时无法加载'),
        }));
        expect(panel.webview.html).toContain('data-tab="adminUsers"');
        expect(panel.webview.html).toContain('管理员页面</h1>');
        expect(adminApi.getHistoryData).toHaveBeenCalledOnce();

        await send(panel, { command: 'retryDataPivot' });
        await vi.waitFor(() => expect(getDataPivotState(adminPanel)?.status).toBe('ready'));
        expect(adminApi.getHistoryData).toHaveBeenCalledTimes(2);
    });

    it.each([
        [new RestClientError('http', 'unauthorized', 'unauthorized', 401), '当前管理员无权读取历史数据'],
        [new RestClientError('http', 'forbidden', 'forbidden', 403), '当前管理员无权读取历史数据'],
        [new RestClientError('http', 'server_error', 'server failed', 500), '历史数据暂时无法加载'],
        [new RestClientError('network', 'network_error', 'network failed'), '历史数据暂时无法加载'],
    ])('isolates history API failure %# from other administrator tabs', async (error, message) => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        adminApi.getHistoryData = vi.fn().mockRejectedValue(error);
        const adminPanel = createPanel({ adminApiFactory: () => adminApi });

        await adminPanel.open();
        await send(panel, { command: 'selectTab', tab: 'dataPivot' });
        await vi.waitFor(() => expect(getDataPivotState(adminPanel)).toMatchObject({
            status: 'error', errorKind: 'request', error: expect.stringContaining(message),
        }));
        await send(panel, { command: 'selectTab', tab: 'adminUsers' });
        expect(panel.webview.html).toContain('data-patch-key="tab-admin"');
    });

    it('rechecks access before querying or recomputing history', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        const userApi = createUserApi(true);
        const checkAdmin = vi.mocked(userApi.checkAdmin);
        checkAdmin.mockResolvedValueOnce({ admin: true, limit: 'none' });
        checkAdmin.mockResolvedValue({ admin: false, limit: 'user' });
        const adminPanel = createPanel({ userApiFactory: () => userApi, adminApiFactory: () => adminApi });

        await adminPanel.open();
        await send(panel, { command: 'selectTab', tab: 'dataPivot' });
        await vi.waitFor(() => expect(getDataPivotState(adminPanel)).toMatchObject({ status: 'error', errorKind: 'request' }));
        expect(adminApi.getHistoryData).not.toHaveBeenCalled();
        expect(getDataPivotState(adminPanel)?.aggregate).toBeUndefined();

        await send(panel, { command: 'selectTab', tab: 'adminUsers' });
        expect(panel.webview.html).toContain('data-patch-key="tab-admin"');
    });

    it('rejects forged selection intervals and preserves the last valid selection', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        const adminPanel = createPanel({ adminApiFactory: () => adminApi });
        const validSelection = {
            rangeStart: '2026-12-10T08:00', rangeEnd: '2026-12-11T08:00', interval: 'hour', selectedSeries: null,
        };

        await adminPanel.open();
        await send(panel, { command: 'selectTab', tab: 'dataPivot', dataPivotSelection: validSelection });
        await vi.waitFor(() => expect(getDataPivotState(adminPanel)?.status).toBe('ready'));
        await send(panel, { command: 'dataPivotOptions', selection: { ...validSelection, interval: 'invalid' } });

        expect(getDataPivotState(adminPanel)).toMatchObject({
            status: 'error',
            errorKind: 'selection',
            selection: { interval: 'hour' },
        });
        expect(adminApi.getHistoryData).toHaveBeenCalledOnce();
    });

    it('does not refetch history during periodic administrator refreshes', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        const adminPanel = createPanel({
            adminApiFactory: () => adminApi,
            getSettings: () => ({
                backendApiUrl: 'https://api.example.test', userName: 'root', skipKnownHostsCheck: true,
                historyLimit: 5, statusSyncInterval: 0.05, debug: false, disableClientValidation: true,
            }),
        });

        await adminPanel.open();
        await send(panel, { command: 'selectTab', tab: 'dataPivot' });
        await vi.waitFor(() => expect(getDataPivotState(adminPanel)?.status).toBe('ready'));
        await vi.waitFor(() => expect(vi.mocked(adminApi.listContainers).mock.calls.length).toBeGreaterThan(1));

        expect(adminApi.getHistoryData).toHaveBeenCalledOnce();
    });

    it('recovers an initial history request that resolves while global refresh is loading', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        let resolveHistory!: (value: Awaited<ReturnType<AdminRestApi['getHistoryData']>>) => void;
        let resolveContainers!: (value: Awaited<ReturnType<AdminRestApi['listContainers']>>) => void;
        const firstHistory = new Promise<Awaited<ReturnType<AdminRestApi['getHistoryData']>>>(resolve => { resolveHistory = resolve; });
        const refreshedContainers = new Promise<Awaited<ReturnType<AdminRestApi['listContainers']>>>(resolve => { resolveContainers = resolve; });
        adminApi.getHistoryData = vi.fn().mockReturnValueOnce(firstHistory).mockResolvedValueOnce([]);
        adminApi.listContainers = vi.fn().mockResolvedValueOnce({ containers: [sampleContainer()] }).mockReturnValueOnce(refreshedContainers);
        const adminPanel = createPanel({ adminApiFactory: () => adminApi });

        await adminPanel.open();
        await send(panel, { command: 'selectTab', tab: 'dataPivot' });
        await vi.waitFor(() => expect(adminApi.getHistoryData).toHaveBeenCalledOnce());
        panel.fireMessage({ command: 'refresh' });
        await vi.waitFor(() => expect(adminApi.listContainers).toHaveBeenCalledTimes(2));
        resolveHistory([]);
        await flushMessages();
        resolveContainers({ containers: [sampleContainer()] });
        await vi.waitFor(() => expect(getDataPivotState(adminPanel)?.status).toBe('ready'));
        expect(adminApi.getHistoryData).toHaveBeenCalledTimes(2);
    });

    it('discards superseded option calculations instead of posting stale series', async () => {
        vi.useFakeTimers();
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        const adminPanel = createPanel({ adminApiFactory: () => adminApi });
        const initialSelection = {
            rangeStart: '2026-12-10T08:00', rangeEnd: '2026-12-11T08:00', interval: 'hour', selectedSeries: null,
        };

        await adminPanel.open();
        panel.fireMessage({ command: 'selectTab', tab: 'dataPivot', dataPivotSelection: initialSelection });
        await vi.advanceTimersByTimeAsync(0);
        expect(getDataPivotState(adminPanel)?.status).toBe('ready');
        panel.webview.postMessage.mockClear();

        panel.fireMessage({ command: 'dataPivotOptions', selection: { ...initialSelection, selectedSeries: ['users'] } });
        panel.fireMessage({ command: 'dataPivotOptions', selection: { ...initialSelection, selectedSeries: ['total'] } });
        for (let index = 0; index < 30; index++) {
            await Promise.resolve();
        }
        expect(getDataPivotState(adminPanel)?.selection.selectedSeries).toEqual(['total']);
        await vi.advanceTimersByTimeAsync(0);

        expect(getDataPivotState(adminPanel)).toMatchObject({
            status: 'ready',
            selection: { selectedSeries: ['total'] },
            aggregate: { series: [{ key: 'total' }] },
        });
        expect(panel.webview.postMessage).toHaveBeenCalledTimes(1);
        expect(adminApi.getHistoryData).toHaveBeenCalledOnce();
    });

    it('feeds charts aggregated data from a 10,000-record mock rather than raw history', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        const records = Array.from({ length: 10_000 }, (_unused, index) => ({
            service_id: `private-history-record-${index}`,
            container_type: ['testagent_cloud', 'autotest_cloud', 'future-type'][index % 3],
            user_id: `mock-user-${index % 200}`,
            gitee_user: index % 2 ? 'mock-user' : '',
            gitee_repository: '',
            gitee_branch: null,
            gitee_url: '',
            authorize_general_account: Boolean(index % 2),
            created_time: new Date(Date.UTC(2026, 0, 1) + index * 60 * 60 * 1000).toISOString(),
            deleted_time: null,
        }));
        adminApi.getHistoryData = vi.fn(async () => records);
        const adminPanel = createPanel({ adminApiFactory: () => adminApi });

        await adminPanel.open();
        await send(panel, {
            command: 'selectTab', tab: 'dataPivot',
            dataPivotSelection: { rangeStart: '2026-01-01T00:00', rangeEnd: '2027-03-01T00:00', interval: 'day', selectedSeries: ['total', 'users'] },
        });
        await vi.waitFor(() => expect(getDataPivotState(adminPanel)?.status).toBe('ready'));

        expect(getDataPivotState(adminPanel)?.aggregate?.includedRecordCount).toBe(10_000);
        expect(getDataPivotState(adminPanel)?.aggregate?.buckets.length).toBeLessThanOrEqual(2_000);
        const sentMessages = JSON.stringify(panel.webview.postMessage.mock.calls);
        expect(sentMessages).toContain('data-pivot-line-chart');
        expect(sentMessages).not.toContain('private-history-record-9999');
        expect(sentMessages).not.toContain('mock-user-199');
    });

    it('renders 2,000 populated time buckets from 10,000 mocked records with bounded SVG nodes', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        const start = Date.UTC(2026, 0, 1);
        const records = Array.from({ length: 10_000 }, (_unused, index) => ({
            service_id: `dense-private-${index}`,
            container_type: ['testagent_cloud', 'autotest_cloud', 'future-type'][index % 3],
            user_id: `user-${index % 250}`,
            gitee_user: index % 2 ? 'user' : '',
            gitee_repository: '',
            gitee_branch: null,
            gitee_url: '',
            authorize_general_account: false,
            created_time: new Date(start + (index % 2_000) * 60 * 60 * 1000).toISOString(),
            deleted_time: null,
        }));
        adminApi.getHistoryData = vi.fn(async () => records);
        const adminPanel = createPanel({ adminApiFactory: () => adminApi });

        await adminPanel.open();
        await send(panel, {
            command: 'selectTab', tab: 'dataPivot',
            dataPivotSelection: { rangeStart: '2026-01-01T08:00', rangeEnd: '2026-03-25T16:00', interval: 'hour', selectedSeries: null },
        });
        await vi.waitFor(() => expect(getDataPivotState(adminPanel)?.status).toBe('ready'));

        const aggregate = getDataPivotState(adminPanel)?.aggregate;
        expect(aggregate?.includedRecordCount).toBe(10_000);
        expect(aggregate?.buckets).toHaveLength(2_000);
        expect(aggregate?.series.find(series => series.key === 'total')?.values).toEqual(Array(2_000).fill(5));
        const sentMessages = JSON.stringify(panel.webview.postMessage.mock.calls);
        expect(sentMessages).toContain('chart-point');
        expect(sentMessages).not.toContain('dense-private-9999');
        expect((sentMessages.match(/chart-point/g) ?? []).length).toBe(aggregate?.series.length);
        expect((sentMessages.match(/chart-x-tick/g) ?? [])).toHaveLength(2_000);
        expect((sentMessages.match(/chart-x-label/g) ?? [])).toHaveLength(2_000);
        expect((sentMessages.match(/data-pivot-chart-overlay/g) ?? [])).toHaveLength(2_000 * (aggregate?.series.length ?? 0));
        expect(sentMessages).not.toContain('data-pivot-chart-scroll');
    });

    it('discards history responses from a disposed panel and does not retain its cache', async () => {
        const firstPanel = createWebviewPanel();
        const secondPanel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValueOnce(firstPanel as never).mockReturnValueOnce(secondPanel as never);
        const adminApi = createAdminApi();
        let resolveOld!: (value: Awaited<ReturnType<AdminRestApi['getHistoryData']>>) => void;
        const oldRequest = new Promise<Awaited<ReturnType<AdminRestApi['getHistoryData']>>>(resolve => { resolveOld = resolve; });
        adminApi.getHistoryData = vi.fn().mockReturnValueOnce(oldRequest).mockResolvedValueOnce([]);
        const adminPanel = createPanel({ adminApiFactory: () => adminApi });

        await adminPanel.open();
        await send(firstPanel, { command: 'selectTab', tab: 'dataPivot' });
        await vi.waitFor(() => expect(adminApi.getHistoryData).toHaveBeenCalledOnce());
        firstPanel.dispose();
        await adminPanel.open();
        await send(secondPanel, { command: 'selectTab', tab: 'dataPivot' });
        await vi.waitFor(() => expect(getDataPivotState(adminPanel)?.status).toBe('ready'));
        resolveOld([{ service_id: 'old-secret', container_type: 'old', user_id: 'old', gitee_user: '', gitee_repository: '', gitee_branch: null, gitee_url: '', authorize_general_account: false, created_time: '2026-12-11T00:00:00Z', deleted_time: null }]);
        await flushMessages();

        expect(adminApi.getHistoryData).toHaveBeenCalledTimes(2);
        expect(getDataPivotState(adminPanel)?.aggregate?.includedRecordCount).toBe(0);
        expect(JSON.stringify(secondPanel.webview.postMessage.mock.calls)).not.toContain('old-secret');
    });

    it('reloads renewal configuration on refresh and after saving server values', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        let settings = { renew_time: 24, renew_max: 3 };
        adminApi.getRenewSettings = vi.fn(async () => settings);
        adminApi.setRenewSettings = vi.fn(async request => {
            settings = request;
            return request;
        });
        const adminPanel = createPanel({ adminApiFactory: vi.fn(() => adminApi) });

        await adminPanel.open();
        expect(panel.webview.html).toContain('data-field="renew_time" data-persist-key="renew.renew_time" type="number" min="1" step="1" inputmode="numeric" required value="24"');
        await send(panel, { command: 'refresh' });
        expect(adminApi.getRenewSettings).toHaveBeenCalledTimes(2);

        await send(panel, { command: 'setRenewSettings', renew_time: '48', renew_max: '5' });

        expect(adminApi.setRenewSettings).toHaveBeenCalledWith({ renew_time: 48, renew_max: 5 });
        expect(adminApi.getRenewSettings).toHaveBeenCalledTimes(3);
        expect(panel.webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({
            command: 'adminUpdate',
            html: expect.stringContaining('value="48"'),
        }));
        expect(panel.webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({
            command: 'adminUpdate',
            html: expect.stringContaining('value="5"'),
        }));
    });

    it('keeps other administrator data available and hides editable renewal values when its GET fails', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        adminApi.getRenewSettings = vi.fn(async () => {
            throw new Error('renew settings unavailable');
        });
        const adminPanel = createPanel({ adminApiFactory: vi.fn(() => adminApi) });

        await adminPanel.open();

        expect(panel.webview.html).toContain('管理员页面');
        expect(panel.webview.html).toContain('镜像管理');
        expect(panel.webview.html).toContain('renew-settings-error');
        expect(panel.webview.html).toContain('renew settings unavailable');
        expect(panel.webview.html).not.toContain('data-field="renew_time"');
        expect(panel.webview.html).not.toContain('data-field="renew_max"');
        expect(panel.webview.html).not.toContain('class="status-page"');
    });

    it('validates renewal settings again in the extension host and shows save errors inline', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        adminApi.setRenewSettings = vi.fn(async () => {
            throw new Error('renew settings save rejected');
        });
        const adminPanel = createPanel({ adminApiFactory: vi.fn(() => adminApi) });

        await adminPanel.open();
        for (const invalidRequest of [
            { renew_time: 0, renew_max: 3 },
            { renew_time: 24, renew_max: -1 },
            { renew_time: 1.5, renew_max: 3 },
            { renew_time: '', renew_max: 3 },
            { renew_time: 'not-a-number', renew_max: 3 },
            { renew_time: '9007199254740992', renew_max: 3 },
        ]) {
            await send(panel, { command: 'setRenewSettings', ...invalidRequest });
        }

        expect(adminApi.setRenewSettings).not.toHaveBeenCalled();
        expect(panel.webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({
            command: 'adminUpdate',
            html: expect.stringContaining('必须是正整数'),
        }));
        expect(vscode.window.showErrorMessage).not.toHaveBeenCalled();

        await send(panel, { command: 'setRenewSettings', renew_time: '24', renew_max: '3' });

        expect(adminApi.setRenewSettings).toHaveBeenCalledWith({ renew_time: 24, renew_max: 3 });
        expect(panel.webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({
            command: 'adminUpdate',
            html: expect.stringContaining('renew settings save rejected'),
        }));
        expect(panel.webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({
            command: 'adminUpdate',
            html: expect.stringContaining('value="24"'),
        }));
        expect(vscode.window.showErrorMessage).not.toHaveBeenCalled();
    });

    it('opens the K8S cluster dashboard in the built-in browser', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminPanel = createPanel();

        await adminPanel.open();

        expect(panel.webview.html).toContain('K8S集群资源情况');
        expect(panel.webview.html).toContain('data-action="openK8sDashboard"');
        expect(panel.webview.html).toContain('data-action="toggleFailedContainerDeletion"');
        expect(panel.webview.html).toContain('自动删除失败容器 (已开启)');
        expect(panel.webview.html.indexOf('data-action="openK8sDashboard"')).toBeLessThan(panel.webview.html.indexOf('data-action="toggleFailedContainerDeletion"'));
        expect(panel.webview.html.indexOf('data-action="toggleFailedContainerDeletion"')).toBeLessThan(panel.webview.html.indexOf('data-action="refresh"'));

        await send(panel, { command: 'openK8sDashboard', requestId: 'open-k8s-1' });

        expect(vscode.commands.executeCommand).toHaveBeenCalledWith(
            'simpleBrowser.show',
            'http://tscode-gateway.paasuat.cmbchina.cn/sandbox-k8s-dashboard',
        );
    });

    it('opens the authorized container artifact URL in Simple Browser without exposing it to the webview', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const shareUrl = 'https://files.example.test/share/opaque-secret';
        const adminApi = createAdminApi();
        adminApi.listContainers = vi.fn(async () => ({
            containers: [{ ...sampleContainer(), business_deleted: true, file_share_url: shareUrl }],
        }));
        const adminPanel = createPanel({ adminApiFactory: vi.fn(() => adminApi) });

        await adminPanel.open();
        expect(panel.webview.html).not.toContain(shareUrl);
        await send(panel, { command: 'openContainerArtifacts', serviceId: 'service-1', requestId: 'artifact-1' });

        expect(vscode.commands.executeCommand).toHaveBeenCalledWith('simpleBrowser.show', shareUrl);
        expect(vscode.env.openExternal).not.toHaveBeenCalled();
    });

    it('rejects non-HTTP artifact URLs without passing them to Simple Browser', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        adminApi.listContainers = vi.fn(async () => ({
            containers: [{ ...sampleContainer(), file_share_url: 'javascript:alert(1)' }],
        }));
        const adminPanel = createPanel({ adminApiFactory: vi.fn(() => adminApi) });

        await adminPanel.open();
        await send(panel, { command: 'openContainerArtifacts', serviceId: 'service-1', requestId: 'artifact-invalid-1' });

        expect(vscode.commands.executeCommand).not.toHaveBeenCalledWith('simpleBrowser.show', expect.anything());
        expect(vscode.window.showErrorMessage).toHaveBeenCalledWith('产物共享链接无效，无法打开。');
    });

    it('toggles automatic failed-container deletion using the latest server limit values', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        let deleteFailedContainer = true;
        adminApi.getContainerLimit = vi.fn(async () => ({
            container_limit: 4,
            cpu: 2,
            memory: 4,
            cpu_r: 1,
            memory_r: 2,
            delete_failed_container: deleteFailedContainer,
        }));
        adminApi.setContainerLimit = vi.fn(async request => {
            if (request.delete_failed_container !== undefined) {
                deleteFailedContainer = request.delete_failed_container;
            }
            return {
                container_limit: 4,
                cpu: 2,
                memory: 4,
                cpu_r: 1,
                memory_r: 2,
                delete_failed_container: deleteFailedContainer,
            };
        });
        const adminPanel = createPanel({ adminApiFactory: vi.fn(() => adminApi) });

        await adminPanel.open();
        await send(panel, { command: 'toggleFailedContainerDeletion' });

        expect(adminApi.setContainerLimit).toHaveBeenCalledWith({
            container_limit: 4,
            cpu: 2,
            memory: 4,
            cpu_r: 1,
            memory_r: 2,
            delete_failed_container: false,
        });
        expect(panel.webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({
            command: 'adminUpdate',
            html: expect.stringContaining('自动删除失败容器 (已关闭)'),
        }));
    });

    it('confirms enabling automatic deletion and keeps it disabled when cancelled', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        adminApi.getContainerLimit = vi.fn(async () => ({
            container_limit: 4,
            cpu: 2,
            memory: 4,
            cpu_r: 1,
            memory_r: 2,
            delete_failed_container: false,
        }));
        const adminPanel = createPanel({ adminApiFactory: vi.fn(() => adminApi) });
        vscode.window.showWarningMessage.mockResolvedValue(undefined);

        await adminPanel.open();
        await send(panel, { command: 'toggleFailedContainerDeletion' });

        expect(vscode.window.showWarningMessage).toHaveBeenCalledWith(
            '是否在沙盒服务失败后自动将其删除，而非等待其被业务删除？',
            { modal: true },
            '开启',
        );
        expect(adminApi.setContainerLimit).not.toHaveBeenCalled();
        expect(panel.webview.html).toContain('自动删除失败容器 (已关闭)');
    });

    it('enables automatic failed-container deletion after confirmation', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        let deleteFailedContainer = false;
        adminApi.getContainerLimit = vi.fn(async () => ({
            container_limit: 4,
            cpu: 2,
            memory: 4,
            cpu_r: 1,
            memory_r: 2,
            delete_failed_container: deleteFailedContainer,
        }));
        adminApi.setContainerLimit = vi.fn(async request => {
            if (request.delete_failed_container !== undefined) {
                deleteFailedContainer = request.delete_failed_container;
            }
            return {
                container_limit: 4,
                cpu: 2,
                memory: 4,
                cpu_r: 1,
                memory_r: 2,
                delete_failed_container: deleteFailedContainer,
            };
        });
        const adminPanel = createPanel({ adminApiFactory: vi.fn(() => adminApi) });
        vscode.window.showWarningMessage.mockImplementation(async (_message, _options, ...items) => items[0]);

        await adminPanel.open();
        await send(panel, { command: 'toggleFailedContainerDeletion' });

        expect(adminApi.setContainerLimit).toHaveBeenCalledWith({
            container_limit: 4,
            cpu: 2,
            memory: 4,
            cpu_r: 1,
            memory_r: 2,
            delete_failed_container: true,
        });
        expect(panel.webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({
            command: 'adminUpdate',
            html: expect.stringContaining('自动删除失败容器 (已开启)'),
        }));
    });

    it('loads volume status only on the volume tab and on a volume refresh', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        const adminPanel = createPanel({ adminApiFactory: vi.fn(() => adminApi) });

        await adminPanel.open();
        expect(adminApi.getVolumeStatus).not.toHaveBeenCalled();

        await send(panel, { command: 'selectTab', tab: 'volume' });
        expect(adminApi.getVolumeStatus).toHaveBeenCalledOnce();
        expect(panel.webview.html).toContain('卷未启用');
        expect(panel.webview.html).not.toContain('<iframe');

        await send(panel, { command: 'selectTab', tab: 'containers' });
        await send(panel, { command: 'refresh' });
        expect(adminApi.getVolumeStatus).toHaveBeenCalledOnce();

        await send(panel, { command: 'selectTab', tab: 'volume' });
        expect(adminApi.getVolumeStatus).toHaveBeenCalledTimes(2);
        await send(panel, { command: 'refresh' });
        expect(adminApi.getVolumeStatus).toHaveBeenCalledTimes(3);
    });

    it('opens the exact administrator PVC directory and preserves it through retries and refreshes', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        adminApi.listContainers = vi.fn(async () => ({
            containers: [{ ...sampleContainer(), status: 'pending', business_deleted: true }],
        }));
        adminApi.getVolumeStatus = vi.fn(async () => ({
            enabled: true,
            filebrowser_url: 'https://filebrowser.example.test/proxy/',
            filebrowser_api_key: null,
            filebrowser_username: 'volume-admin',
            filebrowser_password: 'volume-password',
        }));
        const session = { frameUrl: 'http://127.0.0.1:39123/ticket/ticket-value', dispose: vi.fn() };
        const bridge = {
            createSession: vi.fn(async () => session),
            dispose: vi.fn(),
        };
        const adminPanel = createPanel({ adminApiFactory: vi.fn(() => adminApi), fileBrowserBridge: bridge });

        await adminPanel.open();
        await send(panel, { command: 'openContainerVolume', userId: 'user-1', serviceId: 'service-1' });

        expect(adminApi.getVolumeStatus).toHaveBeenCalledOnce();
        expect(bridge.createSession).toHaveBeenNthCalledWith(1, expect.objectContaining({
            baseUrl: 'https://filebrowser.example.test/proxy/',
            initialPath: '/user-1/service-1',
        }));
        expect(panel.webview.html).toContain('src="http://127.0.0.1:39123/ticket/ticket-value"');
        expect(panel.webview.html).not.toContain('/user-1/service-1');

        await send(panel, { command: 'retryVolume' });
        await send(panel, { command: 'refresh' });
        expect(adminApi.getVolumeStatus).toHaveBeenCalledTimes(3);
        expect(bridge.createSession).toHaveBeenCalledTimes(3);
        for (let index = 1; index <= 3; index++) {
            expect(bridge.createSession).toHaveBeenNthCalledWith(index, expect.objectContaining({ initialPath: '/user-1/service-1' }));
        }

        await send(panel, { command: 'selectTab', tab: 'containers' });
        await send(panel, { command: 'selectTab', tab: 'volume' });
        expect(adminApi.getVolumeStatus).toHaveBeenCalledTimes(4);
        expect(bridge.createSession).toHaveBeenCalledTimes(4);
        expect(bridge.createSession).toHaveBeenLastCalledWith({
            baseUrl: 'https://filebrowser.example.test/proxy/',
            username: 'volume-admin',
            password: 'volume-password',
            context: expect.any(String),
        });
    });

    it('rejects mismatched or unsafe PVC targets without changing tabs or contacting FileBrowser', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        adminApi.listContainers = vi.fn(async () => ({
            containers: [{ ...sampleContainer(), service_id: 'service-1/../escape' }],
        }));
        const bridge = {
            createSession: vi.fn(async () => ({ frameUrl: 'http://127.0.0.1:39123/ticket/ticket-value', dispose: vi.fn() })),
            dispose: vi.fn(),
        };
        const adminPanel = createPanel({ adminApiFactory: vi.fn(() => adminApi), fileBrowserBridge: bridge });

        await adminPanel.open();
        const initialHtml = panel.webview.html;
        await send(panel, { command: 'openContainerVolume', userId: 'forged-user', serviceId: 'service-1/../escape' });
        await send(panel, { command: 'openContainerVolume', userId: 'user-1', serviceId: 'service-1/../escape' });

        expect(panel.webview.html).toBe(initialHtml);
        expect(adminApi.getVolumeStatus).not.toHaveBeenCalled();
        expect(bridge.createSession).not.toHaveBeenCalled();
        expect(vscode.window.showErrorMessage).toHaveBeenCalledTimes(2);
    });

    it('opens an API-key-only PVC URL under the reverse-proxy prefix without adding the API key', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        adminApi.getVolumeStatus = vi.fn(async () => ({
            enabled: true,
            filebrowser_url: 'https://filebrowser.example.test/reverse-proxy/',
            filebrowser_api_key: 'api-key-value',
            filebrowser_username: null,
            filebrowser_password: null,
        }));
        const bridge = { createSession: vi.fn(), dispose: vi.fn() };
        const adminPanel = createPanel({ adminApiFactory: vi.fn(() => adminApi), fileBrowserBridge: bridge });

        await adminPanel.open();
        await send(panel, { command: 'openContainerVolume', userId: 'user-1', serviceId: 'service-1' });
        await send(panel, { command: 'openVolumeBrowser' });

        expect(vscode.env.openExternal).toHaveBeenCalledWith({
            value: 'https://filebrowser.example.test/reverse-proxy/files/%E6%A0%B9%E7%9B%AE%E5%BD%95/user-1/service-1',
        });
        expect(bridge.createSession).not.toHaveBeenCalled();
    });

    it('renders API key mode without exposing the key and constrains the frame CSP', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        adminApi.getVolumeStatus = vi.fn(async () => ({
            enabled: true,
            filebrowser_url: 'https://filebrowser.example.test/files/',
            filebrowser_api_key: 'api-key-value',
            filebrowser_username: null,
            filebrowser_password: null,
        }));
        const bridge = {
            createSession: vi.fn(),
            dispose: vi.fn(),
        };
        const adminPanel = createPanel({ adminApiFactory: vi.fn(() => adminApi), fileBrowserBridge: bridge });

        await adminPanel.open();
        await send(panel, { command: 'selectTab', tab: 'volume' });

        expect(panel.webview.html).toContain('data-volume-status="external"');
        expect(panel.webview.html).toContain('仅配置 API Key，插件无法完成网页登录');
        expect(panel.webview.html).toContain('data-action="openVolumeBrowser"');
        expect(panel.webview.html).not.toContain('<iframe');
        expect(panel.webview.html).toContain('frame-src \'none\';');
        expect(panel.webview.html).not.toContain('api-key-value');
        expect(bridge.createSession).not.toHaveBeenCalled();

        await send(panel, { command: 'openVolumeBrowser', requestId: 'open-volume-1' });
        expect(vscode.env.openExternal).toHaveBeenCalledWith({ value: 'https://filebrowser.example.test/files/' });
    });

    it('uses username/password bridge mode, prefers it over API key, and keeps credentials out of Webview content', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        adminApi.getVolumeStatus = vi.fn(async () => ({
            enabled: true,
            filebrowser_url: 'https://filebrowser.example.test/files',
            filebrowser_api_key: 'api-key-value',
            filebrowser_username: 'volume-admin',
            filebrowser_password: 'volume-password',
        }));
        const session = { frameUrl: 'http://127.0.0.1:39123/ticket/ticket-value', dispose: vi.fn() };
        const bridge = {
            createSession: vi.fn(async () => session),
            dispose: vi.fn(),
        };
        const adminPanel = createPanel({
            adminApiFactory: vi.fn(() => adminApi),
            fileBrowserBridge: bridge,
        });

        await adminPanel.open();
        await send(panel, { command: 'selectTab', tab: 'volume' });

        expect(bridge.createSession).toHaveBeenCalledWith({
            baseUrl: 'https://filebrowser.example.test/files',
            username: 'volume-admin',
            password: 'volume-password',
            context: expect.any(String),
        });
        expect(panel.webview.html).toContain('src="http://127.0.0.1:39123/ticket/ticket-value"');
        expect(panel.webview.html).not.toContain('api-key-value');
        expect(panel.webview.html).not.toContain('volume-admin');
        expect(panel.webview.html).not.toContain('volume-password');
        expect(panel.webview.html).not.toContain('Bearer ');

        await send(panel, { command: 'volumeFrameError' });
        expect(session.dispose).toHaveBeenCalledOnce();
        expect(panel.webview.html).toContain('FileBrowser Quantum 页面无法加载');
        expect(panel.webview.html).not.toContain('<iframe');
    });

    it('does not rebuild the volume iframe when the active volume tab is clicked again', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        adminApi.getVolumeStatus = vi.fn(async () => ({
            enabled: true,
            filebrowser_url: 'https://filebrowser.example.test/files',
            filebrowser_api_key: null,
            filebrowser_username: 'volume-admin',
            filebrowser_password: 'volume-password',
        }));
        const session = { frameUrl: 'http://127.0.0.1:39123/ticket/ticket-value', dispose: vi.fn() };
        const bridge = {
            createSession: vi.fn(async () => session),
            dispose: vi.fn(),
        };
        const adminPanel = createPanel({
            adminApiFactory: vi.fn(() => adminApi),
            fileBrowserBridge: bridge,
        });

        await adminPanel.open();
        await send(panel, { command: 'selectTab', tab: 'volume' });
        const volumeHtml = panel.webview.html;

        await send(panel, { command: 'selectTab', tab: 'volume' });

        expect(panel.webview.html).toBe(volumeHtml);
        expect(adminApi.getVolumeStatus).toHaveBeenCalledOnce();
        expect(bridge.createSession).toHaveBeenCalledOnce();
        expect(session.dispose).not.toHaveBeenCalled();
    });

    it('renders a visible error page when the FileBrowser bridge cannot reach the manager', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        adminApi.getVolumeStatus = vi.fn(async () => ({
            enabled: true,
            filebrowser_url: 'https://filebrowser.example.test/files',
            filebrowser_api_key: null,
            filebrowser_username: 'volume-admin',
            filebrowser_password: 'volume-password',
        }));
        const bridge = {
            createSession: vi.fn(async () => {
                throw new Error('FileBrowser unavailable');
            }),
            dispose: vi.fn(),
        };
        const adminPanel = createPanel({ adminApiFactory: vi.fn(() => adminApi), fileBrowserBridge: bridge });

        await adminPanel.open();
        await send(panel, { command: 'selectTab', tab: 'volume' });

        expect(panel.webview.html).toContain('卷管理暂时不可用');
        expect(panel.webview.html).toContain('FileBrowser Quantum 页面无法加载');
        expect(panel.webview.html).not.toContain('<iframe');
        expect(panel.webview.html).not.toContain('volume-admin');
        expect(panel.webview.html).not.toContain('volume-password');
    });

    it('shows a safe volume error for partial authentication configuration', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        adminApi.getVolumeStatus = vi.fn(async () => ({
            enabled: true,
            filebrowser_url: 'https://filebrowser.example.test/files',
            filebrowser_api_key: null,
            filebrowser_username: 'volume-admin',
            filebrowser_password: null,
        }));
        const adminPanel = createPanel({ adminApiFactory: vi.fn(() => adminApi) });

        await adminPanel.open();
        await send(panel, { command: 'selectTab', tab: 'volume' });

        expect(panel.webview.html).toContain('卷管理暂时不可用');
        expect(panel.webview.html).not.toContain('<iframe');
        expect(panel.webview.html).not.toContain('volume-admin');
    });

    it('shows an access error and never creates or calls an administrator API for a non-admin', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        const adminApiFactory = vi.fn(() => adminApi);
        const adminPanel = createPanel({
            userApiFactory: vi.fn(() => createUserApi(false)),
            adminApiFactory,
        });

        await adminPanel.open();
        panel.fireMessage({ command: 'deleteAdminUser', userId: 'victim' });
        panel.fireMessage({ command: 'openContainerVolume', userId: 'user-1', serviceId: 'service-1' });
        panel.fireMessage({ command: 'selectTab', tab: 'volume' });
        await flushMessages();

        expect(panel.webview.html).toContain('无权访问管理员页面');
        expect(adminApiFactory).not.toHaveBeenCalled();
        expect(adminApi.listImages).not.toHaveBeenCalled();
        expect(adminApi.deleteAdminUser).not.toHaveBeenCalled();
        expect(adminApi.getVolumeStatus).not.toHaveBeenCalled();
    });

    it('logs permission check failures to the log channel', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const logger = { error: vi.fn() };
        const adminPanel = createPanel({
            userApiFactory: vi.fn(() => createUserApi(false)),
            adminApiFactory: vi.fn(() => createAdminApi()),
            logger,
        });

        await adminPanel.open();

        expect(panel.webview.html).toContain('无权访问管理员页面');
        expect(logger.error).toHaveBeenCalledWith(
            '管理员面板权限校验失败',
            expect.objectContaining({ baseUrl: 'https://api.example.test' }),
        );
    });

    it('logs data load failures with the failing endpoint to the log channel', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        adminApi.listImages = vi.fn(async () => {
            throw new RestClientError('network', 'request_timeout', '后端服务请求超时，将自动进行重试...');
        });
        const logger = { error: vi.fn() };
        const adminPanel = createPanel({
            adminApiFactory: vi.fn(() => adminApi),
            logger,
        });

        await adminPanel.open();

        expect(panel.webview.html).toContain('管理员页面加载失败');
        expect(logger.error).toHaveBeenCalledWith(
            '管理员面板数据加载失败：镜像列表',
            expect.objectContaining({ elapsedMs: expect.any(Number), error: expect.any(Error) }),
        );
        expect(logger.error).toHaveBeenCalledWith(
            '管理员面板数据刷新失败',
            expect.objectContaining({ error: expect.any(Error) }),
        );
    });

    it('logs detailed image upload failures without exposing the local file path', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        const reset = Object.assign(new Error('read ECONNRESET'), {
            code: 'ECONNRESET',
            errno: -4077,
            syscall: 'read',
        });
        adminApi.uploadImage = vi.fn(async () => {
            throw new RestClientError(
                'network',
                REST_ERROR_CODES.NETWORK,
                '后端 云端沙箱 服务请求失败',
                undefined,
                reset,
                { method: 'POST', path: '/admin/images/upload' },
            );
        });
        const logger = { error: vi.fn() };
        const adminPanel = createPanel({
            adminApiFactory: vi.fn(() => adminApi),
            logger,
            showOpenDialog: vi.fn(async () => [{ fsPath: 'C:\\tmp\\release.tar.gz' } as never]),
        });

        await adminPanel.open();
        await send(panel, { command: 'uploadImage', registry: 'registry.test:5000', namespace: 'testagent', autoPush: false });

        expect(adminApi.uploadImage).toHaveBeenCalledOnce();
        await vi.waitFor(() => expect(logger.error).toHaveBeenCalledWith(
            '管理员镜像上传失败',
            expect.objectContaining({
                endpoint: 'POST /admin/images/upload',
                phase: 'transport_or_response_wait',
                filename: 'release.tar.gz',
                fileSize: undefined,
                autoPush: false,
                registryConfigured: true,
                namespaceConfigured: true,
                detail: expect.stringContaining('底层错误: read ECONNRESET'),
            }),
        ));
        expect(logger.error.mock.calls.flatMap(call => call).join('\n')).not.toContain('C:\\tmp\\release.tar.gz');
    });

    it('shows the backend error below the error summary', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const adminApi = createAdminApi();
        adminApi.startContainer = vi.fn(async () => {
            throw new RestClientError('http', 'container_not_ready', '容器当前不可启动', 409);
        });
        const adminPanel = createPanel({ adminApiFactory: vi.fn(() => adminApi) });

        await adminPanel.open();
        panel.fireMessage({ command: 'containerAction', serviceId: 'service-1', action: 'start' });
        await flushMessages();

        expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(
            '后端 云端沙箱 服务请求失败\n请联系支持团队解决\n容器当前不可启动 (错误码: container_not_ready，HTTP 状态码 409)',
            '复制',
        );
        expect(consoleError).toHaveBeenCalledWith('管理员面板操作失败', expect.any(Error));
        consoleError.mockRestore();
    });

    it('shows a missing container log as an informational notice', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const adminApi = createAdminApi();
        adminApi.getContainerLog = vi.fn(async () => {
            throw new RestClientError('http', 'container_not_found', '资源不存在', 404);
        });
        const adminPanel = createPanel({ adminApiFactory: vi.fn(() => adminApi) });
        const notice = '云端沙箱 "service-1" 后端容器已被删除，无法获取日志。';

        try {
            await adminPanel.open();
            await send(panel, { command: 'getContainerLog', serviceId: 'service-1' });

            expect(vscode.window.showInformationMessage).toHaveBeenCalledWith(notice);
            expect(vscode.window.showErrorMessage).not.toHaveBeenCalled();
            expect(consoleError).not.toHaveBeenCalledWith('管理员面板操作失败', expect.any(Error));
            expect(panel.webview.postMessage).toHaveBeenCalledWith({
                command: 'containerLog',
                serviceId: 'service-1',
                log: notice,
            });
        } finally {
            consoleError.mockRestore();
        }
    });

    it('continues to show other container log failures as errors', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const adminApi = createAdminApi();
        adminApi.getContainerLog = vi.fn(async () => {
            throw new RestClientError('http', 'log_service_unavailable', '日志服务暂时不可用', 500);
        });
        const adminPanel = createPanel({ adminApiFactory: vi.fn(() => adminApi) });

        try {
            await adminPanel.open();
            await send(panel, { command: 'getContainerLog', serviceId: 'service-1' });

            expect(vscode.window.showInformationMessage).not.toHaveBeenCalled();
            expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(
                expect.stringContaining('HTTP 状态码 500'),
                '复制',
            );
            expect(consoleError).toHaveBeenCalledWith('管理员面板操作失败', expect.any(Error));
        } finally {
            consoleError.mockRestore();
        }
    });

    it('does not restart a failed container', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        adminApi.listContainers = vi.fn(async () => ({ containers: [{ ...sampleContainer(), status: 'failed' }] }));
        const adminPanel = createPanel({ adminApiFactory: vi.fn(() => adminApi) });

        await adminPanel.open();
        panel.fireMessage({ command: 'containerAction', serviceId: 'service-1', action: 'restart' });
        await flushMessages();

        expect(adminApi.restartContainer).not.toHaveBeenCalled();
        expect(vscode.window.showErrorMessage).toHaveBeenCalledWith('服务 "service-1" 处于失败状态，不能重启', '复制');
    });

    it('adds requested hours to the latest total expiration rather than the remaining time', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        vi.mocked(adminApi.listContainers).mockResolvedValue({ containers: [{
            ...sampleContainer(),
            expires_at: new Date(Date.now() + 26 * 60 * 60 * 1000 + 45 * 60 * 1000).toISOString(),
        }] });
        vi.mocked(adminApi.getContainer).mockResolvedValue({ ...sampleContainer(), expiration_hours: 48 });
        const adminPanel = createPanel({ adminApiFactory: vi.fn(() => adminApi) });

        await adminPanel.open();
        await send(panel, { command: 'containerAction', serviceId: 'service-1', action: 'expiration', expirationHours: '24' });

        expect(adminApi.getContainer).toHaveBeenCalledWith('service-1');
        expect(adminApi.setExpiration).toHaveBeenCalledWith('service-1', { expiration_hours: 72 });
    });

    it('sets expiration to never when zero hours are added', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        vi.mocked(adminApi.listContainers).mockResolvedValue({ containers: [{
            ...sampleContainer(),
            expires_at: new Date(Date.now() + 26 * 60 * 60 * 1000).toISOString(),
        }] });
        const adminPanel = createPanel({ adminApiFactory: vi.fn(() => adminApi) });

        await adminPanel.open();
        await send(panel, { command: 'containerAction', serviceId: 'service-1', action: 'expiration', expirationHours: '0' });

        expect(adminApi.setExpiration).toHaveBeenCalledWith('service-1', { expiration_hours: 0 });
        expect(adminApi.getContainer).not.toHaveBeenCalled();
    });

    it('uses the total expiration even when the container has expired', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        vi.mocked(adminApi.listContainers).mockResolvedValue({ containers: [{
            ...sampleContainer(),
            expires_at: new Date(Date.now() - 30 * 60 * 1000).toISOString(),
        }] });
        const adminPanel = createPanel({ adminApiFactory: vi.fn(() => adminApi) });

        await adminPanel.open();
        await send(panel, { command: 'containerAction', serviceId: 'service-1', action: 'expiration', expirationHours: '3' });

        expect(adminApi.setExpiration).toHaveBeenCalledWith('service-1', { expiration_hours: 27 });
    });

    it('does not renew when the current total expiration is invalid', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        vi.mocked(adminApi.getContainer).mockResolvedValue({ ...sampleContainer(), expiration_hours: NaN });
        const adminPanel = createPanel({ adminApiFactory: vi.fn(() => adminApi) });

        await adminPanel.open();
        await send(panel, { command: 'containerAction', serviceId: 'service-1', action: 'expiration', expirationHours: '3' });

        expect(adminApi.setExpiration).not.toHaveBeenCalled();
        expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(expect.stringContaining('当前有效期无效'));
    });

    it('keeps a timed-out administrator lifecycle operation in reconciliation', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        adminApi.stopContainer = vi.fn(async () => {
            throw new RestClientError('network', REST_ERROR_CODES.TIMEOUT, '停止 云端沙箱 服务超时');
        });
        const operationRegistry = new ContainerOperationRegistry();
        const reconcile = vi.fn(async () => false);
        const adminPanel = createPanel({
            adminApiFactory: vi.fn(() => adminApi),
            operationRegistry,
            onContainerOperation: reconcile,
        });

        await adminPanel.open();
        await send(panel, { command: 'selectTab', tab: 'containers' });
        await send(panel, { command: 'containerAction', serviceId: 'service-1', action: 'stop' });

        expect(adminApi.stopContainer).toHaveBeenCalledWith('service-1');
        expect(reconcile).toHaveBeenCalledWith(expect.objectContaining({
            serviceId: 'service-1',
            action: 'stop',
            phase: 'reconciling',
        }));
        expect(operationRegistry.get('service-1')).toMatchObject({ action: 'stop', phase: 'reconciling' });
        expect(vscode.window.showInformationMessage).toHaveBeenCalledWith(
            '云端沙箱 服务 "service-1" 的停止请求超时，正在进行重试...',
        );
        expect(panel.webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({
            command: 'adminUpdate',
            html: expect.stringContaining('停止中'),
        }));
        expect(vscode.window.withProgress).toHaveBeenCalledWith(expect.objectContaining({
            title: '正在停止 云端沙箱 服务',
            location: vscode.ProgressLocation.Notification,
            cancellable: false,
        }), expect.any(Function));
    });

    it('shows restore progress and keeps a deleted service in a restoring transition', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        vi.mocked(adminApi.listContainers).mockResolvedValue({ containers: [{
            ...sampleContainer(),
            status: 'business_deleted',
            business_deleted: true,
            deleted_at: '2026-09-05T01:02:03Z',
        }] });
        const operationRegistry = new ContainerOperationRegistry();
        const reconcile = vi.fn(async () => false);
        const adminPanel = createPanel({
            adminApiFactory: vi.fn(() => adminApi),
            operationRegistry,
            onContainerOperation: reconcile,
        });

        await adminPanel.open();
        await send(panel, { command: 'selectTab', tab: 'containers' });
        await send(panel, { command: 'containerAction', serviceId: 'service-1', action: 'restore', expirationHours: '24' });

        expect(adminApi.restoreContainer).toHaveBeenCalledWith('service-1', { expiration_hours: 24 });
        expect(operationRegistry.get('service-1')).toMatchObject({ action: 'restore', phase: 'reconciling' });
        expect(vscode.window.withProgress).toHaveBeenCalledWith(expect.objectContaining({
            title: '正在恢复 云端沙箱 服务',
            location: vscode.ProgressLocation.Notification,
            cancellable: false,
        }), expect.any(Function));
        expect(panel.webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({
            command: 'adminUpdate',
            html: expect.stringContaining('操作中'),
        }));
    });

    it('validates restore expiration before entering the operation transition', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        vi.mocked(adminApi.listContainers).mockResolvedValue({ containers: [{
            ...sampleContainer(),
            status: 'business_deleted',
            business_deleted: true,
            deleted_at: '2026-09-05T01:02:03Z',
        }] });
        const operationRegistry = new ContainerOperationRegistry();
        const adminPanel = createPanel({
            adminApiFactory: vi.fn(() => adminApi),
            operationRegistry,
        });

        await adminPanel.open();
        await send(panel, { command: 'selectTab', tab: 'containers' });
        panel.webview.postMessage.mockClear();
        await send(panel, { command: 'containerAction', serviceId: 'service-1', action: 'restore' });

        expect(adminApi.restoreContainer).not.toHaveBeenCalled();
        expect(operationRegistry.get('service-1')).toBeUndefined();
        expect(vscode.window.showErrorMessage).toHaveBeenCalledWith('有效期必须是数字');
        expect(panel.webview.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({
            command: 'adminUpdate',
            html: expect.stringContaining('操作中'),
        }));
    });

    it('switches tabs and scopes search to the active resource dataset', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        const adminPanel = createPanel({ adminApiFactory: vi.fn(() => adminApi) });

        await adminPanel.open();
        await send(panel, { command: 'selectTab', tab: 'containers' });
        expect(panel.webview.html).toContain('全局资源限制');
        expect(panel.webview.html).toContain('data-search-input');
        expect(panel.webview.html).not.toContain('IMAGES</p>');

        await send(panel, { command: 'search', value: 'user-1' });
        expect(panel.webview.html).toContain('value="user-1"');
    });

    it('uses concise create type options while keeping filtering and card labels aligned', () => {
        const types = [
            ['testagent_cloud', '默认镜像', 'TestAgent'],
            ['testagent_cloud_chrome', '浏览器执行镜像', '浏览器执行'],
            ['autotest_cloud', '自动化跑批镜像', '自动化跑批'],
        ] as const;
        const html = renderAdminPage({
            status: 'ready',
            activeTab: 'containers',
            search: '',
            images: [],
            defaultImages: createDefaultImages(null, null),
            containers: [
                ...types.map(([type]) => ({ ...sampleContainer(), type })),
                { ...sampleContainer(), type: 'evaluation_cloud' },
                { ...sampleContainer(), type: 'future_container_type' },
            ],
            orphanContainerIds: [],
            whitelistUsers: [],
            adminUsers: [],
        }, 'nonce', 'vscode-resource://test');
        const typeOptions = html.match(/<select class="native-select" data-field="type"[^>]*>(.*?)<\/select>/s)?.[1] ?? '';
        const typeFilter = html.match(/<select class="native-select" data-type-filter[^>]*>(.*?)<\/select>/s)?.[1] ?? '';
        const badgeMatches = [...html.matchAll(/class="tag container-type-badge" data-container-type="([^"]+)">([^<]+)<\/span>/g)];
        const typeOptionMatches = [...typeOptions.matchAll(/<option value="([^"]+)"[^>]*>([^<]+)<\/option>/g)];

        expect(typeOptionMatches.map(match => [match[1], match[2]])).toEqual([
            ...types.map(([type, , optionLabel]) => [type, optionLabel]),
        ]);
        expect([...typeFilter.matchAll(/<option value="([^"]+)"/g)].map(match => match[1])).toEqual(['all', ...types.map(([type]) => type)]);
        expect(badgeMatches.map(match => [match[1], match[2]])).toEqual([
            ...types.map(([type, label]) => [type, label]),
            ['evaluation_cloud', '未知类型'],
            ['future_container_type', '未知类型'],
        ]);
        expect(html).toContain('.container-type-badge[data-container-type="testagent_cloud"], .default-type-tag[data-container-type="testagent_cloud"] { color: var(--vscode-textLink-foreground, #8ab4f8); }');
        expect(html).toContain('.container-type-badge[data-container-type="testagent_cloud_chrome"], .default-type-tag[data-container-type="testagent_cloud_chrome"] { color: var(--vscode-testing-iconPassed, #3fb950); }');
        expect(html).not.toContain('.container-type-badge[data-container-type="evaluation_cloud"]');
        expect(html).toContain('.container-type-badge[data-container-type="autotest_cloud"], .default-type-tag[data-container-type="autotest_cloud"] { color: var(--vscode-charts-yellow, #e5c07b); }');
    });

    it('renders two default-image groups in a parallel layout and keeps the browser default shared', () => {
        const image = {
            id: 'image-default',
            full_name: 'registry.test:5000/team/default:v1',
            registry: 'registry.test:5000',
            namespace: 'team',
            name: 'default',
            version: 'v1',
            size: 1024,
            status: 'pushed',
        };
        const html = renderAdminPage({
            status: 'ready',
            activeTab: 'images',
            search: '',
            images: [image],
            defaultImages: createDefaultImages(image.full_name, 'registry.test:5000/autotest/default:v1'),
            containers: [],
            orphanContainerIds: [],
            whitelistUsers: [],
            adminUsers: [],
        }, 'nonce', 'vscode-resource://test');
        const groups = [...html.matchAll(/<div class="stat-card default-banner[^"]*" data-patch-key="default-image:[^"]*" data-default-image-type="([^"]+)"/g)].map(match => match[1]);
        const actions = [...html.matchAll(/data-action="(?:set|unset)DefaultImage"[^>]*data-type="([^"]+)"/g)].map(match => match[1]);

        expect(groups).toEqual(['testagent_cloud', 'autotest_cloud']);
        expect(actions).toEqual(['testagent_cloud', 'autotest_cloud']);
        expect(html).toContain('默认镜像');
        expect(html).toContain(`<strong class="default-image-name" title="${image.full_name}">${image.full_name}</strong>`);
        expect(html).toContain('<strong class="default-image-name" title="registry.test:5000/autotest/default:v1">registry.test:5000/autotest/default:v1</strong>');
        expect(html).toContain('<details class="image-upload-card collapsible-card" data-form="uploadImage">');
        expect(html).not.toContain('<details class="image-upload-card collapsible-card" data-form="uploadImage" open>');
        expect(html).not.toContain('data-default-image-type="testagent_cloud_chrome"');
        expect(html).not.toContain('data-type="testagent_cloud_chrome"');
        expect(html).not.toContain('evaluation_cloud');
        expect(html).toContain('.default-banners { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr));');
        expect(html).not.toContain('.default-banner[data-default-image-type=');
    });

    it('renders the compact overview, missing-image marker, collapsible forms, and container terminology', () => {
        const state: AdminPanelState = {
            status: 'ready',
            activeTab: 'containers',
            search: '',
            images: [],
            defaultImages: createDefaultImages('registry.test:5000/testagent/missing:v1', 'registry.test:5000/autotest/missing:v1'),
            containers: [],
            orphanContainerIds: ['orphan-container-1', 'orphan-container-2'],
            stats: {
                container_count: 3,
                whitelist_container_count: 2,
                admin_container_count: 1,
                whitelist_count: 4,
                admin_count: 2,
            },
            limit: { container_limit: 4, cpu: 2, memory: 4, cpu_r: 1, memory_r: 2, delete_failed_container: true },
            whitelistUsers: [],
            adminUsers: [],
        };

        const html = renderAdminPage(state, 'nonce', 'vscode-resource://test');

        expect(html.indexOf('<div class="stats-grid service-stats">')).toBeLessThan(html.indexOf('<div class="stats-grid people-stats">'));
        expect(html.indexOf('全部容器总数')).toBeLessThan(html.indexOf('孤儿容器'));
        expect(html.indexOf('孤儿容器')).toBeLessThan(html.indexOf('白名单容器总数'));
        expect(html.indexOf('<div class="stats-grid people-stats">')).toBeLessThan(html.indexOf('default-banner overview-card'));
        expect(html).toContain('镜像不存在');
        expect(html).toContain('3/4');
        expect(html).toContain('孤儿容器');
        expect(html).toContain('data-action="deleteOrphanContainers"');
        expect(html).toContain('default-image-line');
        expect(html).toContain('data-custom-select');
        expect(html).toContain('@keyframes panel-enter');
        expect(html).toContain('prefers-reduced-motion: reduce');
        expect(html).toContain('@media (max-width: 1120px)');
        expect(html).toContain('CPU 默认分配 (当前值: 1 核)');
        expect(html).toContain('CPU 最大限制 (当前值: 2 核)');
        expect(html).toContain('内存默认分配 (当前值: 2 Gi)');
        expect(html).toContain('内存最大限制 (当前值: 4 Gi)');
        expect(html).toContain('data-default-value="1" type="number" min="0" step="any" placeholder="留空时使用 CPU 最大限制" value="1"');
        expect(html).toContain('data-persist-key="limit.cpu" type="number" min="0" step="any" required value="2"');
        expect(html).toContain('data-default-value="4" type="number" min="1" step="1" required value="4"');
        expect(html.indexOf('data-field="cpu_r" data-persist-key="limit.cpu_r"')).toBeLessThan(html.indexOf('data-field="memory_r" data-persist-key="limit.memory_r"'));
        expect(html.indexOf('data-field="memory_r" data-persist-key="limit.memory_r"')).toBeLessThan(html.indexOf('data-field="cpu" data-persist-key="limit.cpu"'));
        expect(html.indexOf('data-field="memory_r" data-persist-key="limit.memory_r"')).toBeLessThan(html.indexOf('data-field="memory" data-persist-key="limit.memory"'));
        expect(html.indexOf('data-field="memory" data-persist-key="limit.memory"')).toBeLessThan(html.indexOf('data-field="container_limit" data-persist-key="limit.container_limit"'));
        expect(html).toContain('CPU 默认分配 (核)<input data-field="cpu_r" data-persist-key="create.cpu_r" data-default-value="1" type="number" min="0" step="any" placeholder="留空时使用 CPU 最大限制"');
        expect(html).toContain('内存默认分配 (Gi)<input data-field="memory_r" data-persist-key="create.memory_r" data-default-value="2" type="number" min="1" step="1" placeholder="留空时使用内存最大限制"');
        expect(html.indexOf('data-field="cpu_r" data-persist-key="create.cpu_r"')).toBeLessThan(html.indexOf('data-field="cpu" data-persist-key="create.cpu"'));
        expect(html.indexOf('data-field="memory_r" data-persist-key="create.memory_r"')).toBeLessThan(html.indexOf('data-field="memory" data-persist-key="create.memory"'));
        expect(html).not.toContain('当前使用');
        expect(html).not.toContain('default-separator');
        expect(html).not.toContain('status-dot');
        expect(html).not.toContain('resource-symbol');
        expect(html).not.toContain('search-clear');
        expect(html).toContain('容器管理');
        expect(html).not.toContain('SERVICES');
        expect(html).not.toContain('服务管理');
        expect(html.indexOf('value="from" type="radio"')).toBeLessThan(html.indexOf('value="none" type="radio" checked'));
        expect(html.slice(html.indexOf('value="from" type="radio"'), html.indexOf('value="none" type="radio" checked'))).toContain('data-gitee-mode-panel="from"');
        expect(html).toContain('data-field="from" data-persist-key="create.from" type="text" placeholder="service_id" disabled');
        expect(html).toContain('data-field="replace" data-persist-key="create.replace" type="text" placeholder="service_id" disabled');
        expect(html).toContain('就地替换已有服务');
        expect(html).toContain('value="none" type="radio" checked>无码云仓库绑定');
        expect(html).toContain('data-gitee-mode-panel="full"');
        expect(html).toContain('data-gitee-mode-panel="parts"');
        expect(html).toContain('data-gitee-dependent data-persist-key="create.gitee_branch" type="text" placeholder="master" disabled');
        expect(html).toContain('data-gitee-dependent data-persist-key="create.authorize_general_account" type="checkbox" disabled');
        expect(html).toContain('.branch-row.gitee-options-disabled > label:first-child input:disabled');
        expect(html).toContain('.branch-row.gitee-options-disabled .form-check {');
        expect(html).toContain('background: var(--surface-soft); color: var(--muted); cursor: not-allowed; opacity: .68;');
        expect(html).not.toContain('.branch-row.gitee-options-disabled .form-check { border-style: dashed');
        expect(html).toContain('data-field="skip_git" data-persist-key="create.skip_git" type="checkbox">强制禁用码云拉取功能');
        expect(html).toContain('data-field="disable_testagent_auto_start" data-persist-key="create.disable_testagent_auto_start" type="checkbox">强制禁用自动启动 TestAgent');
        expect(html.indexOf('data-field="skip_git"')).toBeLessThan(html.indexOf('data-action="createContainer"'));
        expect(html.indexOf('data-field="skip_git"')).toBeLessThan(html.indexOf('data-field="disable_testagent_auto_start"'));
        expect(html.indexOf('data-field="disable_testagent_auto_start"')).toBeLessThan(html.indexOf('data-action="createContainer"'));
        expect(html).toContain('data-default-image-type="testagent_cloud"');
        expect(html).toContain('data-default-image-type="autotest_cloud"');
        expect(html).toContain('默认镜像');
        expect(html).toContain('data-field="auto_test_id" data-persist-key="create.auto_test_id"');
        expect(html).toContain('data-field="source_business_id" data-persist-key="create.source_business_id"');
        expect(html).toContain('data-field="task_type" data-persist-key="create.task_type"');
        expect(html).toContain('data-task-type-descriptions="{&quot;0&quot;:&quot;低码自动化任务&quot;');
        expect(html.indexOf('data-field="gitee_branch"')).toBeLessThan(html.indexOf('data-field="auto_test_id"'));
        expect(html).toContain('.task-fields-row { grid-template-columns: 1fr; }');
        expect(html).toContain('data-field="type" data-persist-key="create.type"');
        expect(html).toContain('value="testagent_cloud_chrome"');
        expect(html).not.toContain('value="evaluation_cloud"');
        expect(html).toContain('data-field="gitee_repository" data-persist-key="create.gitee_repository" type="text" placeholder="XXX" disabled');
        expect(html).toContain('placeholder="完整的 https://XXX"');
        expect(html).toContain('placeholder="https://XXX 前缀"');
        expect(html).not.toContain('git://');
        expect(html).not.toContain('git@XXX');
        expect(html).toContain('data-resource-items');
        expect(html).not.toContain('data-action="clearSearch"');
        expectPersistedFields(html, [
            'limit.container_limit',
            'limit.cpu_r',
            'limit.cpu',
            'limit.memory_r',
            'limit.memory',
            'create.user_id',
            'create.giteeMode',
            'create.giteeMode',
            'create.giteeMode',
            'create.giteeMode',
            'create.giteeMode',
            'create.from',
            'create.replace',
            'create.gitee_full_url',
            'create.gitee_user',
            'create.gitee_repository',
            'create.gitee_url',
            'create.gitee_branch',
            'create.authorize_general_account',
            'create.type',
            'create.image',
            'create.auto_test_id',
            'create.source_business_id',
            'create.task_type',
            'create.expiration_hours',
            'create.cpu_r',
            'create.memory_r',
            'create.cpu',
            'create.memory',
            'create.skip_git',
            'create.disable_testagent_auto_start',
        ]);

        const noDefaultHtml = renderAdminPage({ ...state, defaultImages: createDefaultImages(null, null) }, 'nonce', 'vscode-resource://test');
        expect(noDefaultHtml).toContain('default-banner overview-card danger');
        expect(noDefaultHtml).toContain('danger-tag">默认镜像未配置');
        expect(noDefaultHtml).toContain('.default-banner.danger { border-color: var(--danger);');

        const failedHtml = renderAdminPage({
            ...state,
            containers: [{ ...sampleContainer(), status: 'failed' }],
        }, 'nonce', 'vscode-resource://test');
        expect(failedHtml).toContain('value="failed"');
        expect(failedHtml).toContain('data-filter-status="failed"');
        expect(failedHtml).toContain('status-chip tag warning">已失败</span>');
        const failedGitDescriptions: Record<string, string> = {
            failed_timeout: '启动脚本超时',
            failed_max_attempts: '达到最大尝试次数',
            failed_unexpected_state: '沙盒服务返回未知状态',
            failed_git: 'Git 返回不可恢复的错误',
            failed_service: '沙盒服务请求失败/最终状态无法写入服务',
            failed_container: '容器在初始化完成前退出或不可用',
            failed_initialize: '初始化完成上报/最终写入失败',
            failed_user_cancelled: '用户取消或未输入密码',
        };
        for (const [code, description] of Object.entries(failedGitDescriptions)) {
            const failedWithGitHtml = renderAdminPage({
                ...state,
                containers: [{ ...sampleContainer(), status: 'failed', git_fin_status: code }],
            }, 'nonce', 'vscode-resource://test');
            expect(failedWithGitHtml).toContain(`status-chip tag warning">已失败 (${code}: ${description})</span>`);
        }
        const failedWithUnknownGitHtml = renderAdminPage({
            ...state,
            containers: [{ ...sampleContainer(), status: 'failed', git_fin_status: 'failed_new_reason' }],
        }, 'nonce', 'vscode-resource://test');
        expect(failedWithUnknownGitHtml).toContain('status-chip tag warning">已失败 (failed_new_reason: Git 初始化失败)</span>');
        const runningWithFailureCodeHtml = renderAdminPage({
            ...state,
            containers: [{ ...sampleContainer(), status: 'running', git_fin_status: 'failed_git' }],
        }, 'nonce', 'vscode-resource://test');
        expect(runningWithFailureCodeHtml).toContain('status-chip tag success">运行中</span>');
        expect(runningWithFailureCodeHtml).not.toContain('failed_git:');
        const stoppedHtml = renderAdminPage({
            ...state,
            containers: [{ ...sampleContainer(), status: 'stopped' }],
        }, 'nonce', 'vscode-resource://test');
        for (const action of ['start', 'stop']) {
            expect(getContainerActionButton(failedHtml, action)).toBe(getContainerActionButton(stoppedHtml, action));
        }
        expect(getContainerActionButton(failedHtml, 'restart')).toMatch(/disabled>/);
        expect(getContainerActionButton(stoppedHtml, 'restart')).not.toMatch(/disabled>/);
        for (const status of ['running', 'pending', 'starting', 'stopping', 'restarting', 'deleting', 'restoring', 'failed', 'unknown']) {
            const statusHtml = renderAdminPage({
                ...state,
                containers: [{ ...sampleContainer(), status }],
            }, 'nonce', 'vscode-resource://test');
            expect(getContainerActionButton(statusHtml, 'delete')).not.toMatch(/disabled>/);
            expect(getContainerActionButton(statusHtml, 'permanent-delete')).not.toMatch(/disabled>/);
        }
        for (const status of ['running', 'pending', 'starting', 'stopping', 'restarting', 'deleting', 'restoring', 'stopped', 'failed', 'unknown']) {
            const statusHtml = renderAdminPage({
                ...state,
                containers: [{ ...sampleContainer(), status }],
            }, 'nonce', 'vscode-resource://test');
            expect(getConnectButton(statusHtml)).not.toMatch(/disabled>/);
        }
        for (const status of ['processing']) {
            const statusHtml = renderAdminPage({
                ...state,
                containers: [{ ...sampleContainer(), status }],
            }, 'nonce', 'vscode-resource://test');
            expect(getConnectButton(statusHtml)).toMatch(/disabled>/);
        }
        const operationInProgressHtml = renderAdminPage({
            ...state,
            processingServiceIds: ['service-1'],
            containers: [sampleContainer()],
        }, 'nonce', 'vscode-resource://test');
        expect(getConnectButton(operationInProgressHtml)).toMatch(/disabled>/);

        const containerHtml = renderAdminPage({
            ...state,
            containers: [sampleContainer()],
        }, 'nonce', 'vscode-resource://test');
        const logButtonPosition = containerHtml.indexOf('data-action="getContainerLog"');
        const connectButtonPosition = containerHtml.indexOf('data-action="connectContainer"');
        expect(containerHtml).toContain('status-border-success');
        expect(containerHtml).toContain('<strong>service-1</strong>');
        expect(containerHtml).toContain('容器 ID: container-1');
        expect(containerHtml).toContain('data-service-id="service-1"');
        expect(containerHtml).toContain('data-persist-key="service.service-1.expirationHours"');
        expect(containerHtml).not.toContain('data-container-id');
        expect(logButtonPosition).toBeGreaterThanOrEqual(0);
        expect(connectButtonPosition).toBeGreaterThan(logButtonPosition);
        expect(getConnectButton(containerHtml)).not.toMatch(/disabled>/);
        expect(containerHtml).toContain('data-select-menu');
        expect(containerHtml).toContain('码云信息');
        expect(containerHtml).toContain('alice/repo (main)');
        expect(containerHtml).toContain('授权使用通用码云账户');
        expect(containerHtml).toContain('否');
        expect(containerHtml).toContain('2026/09/04 08:00');
        expect(containerHtml).toContain('删除时间 (计划)');
        expect(containerHtml).toContain('2026/09/05 08:00');
        expect(containerHtml).toContain('detail-item usage-metric-low');
        const containerRowStart = containerHtml.indexOf('<article class="resource-row container-row');
        expect(containerRowStart).toBeGreaterThanOrEqual(0);
        const containerRowEnd = containerHtml.indexOf('</article>', containerRowStart);
        expect(containerRowEnd).toBeGreaterThan(containerRowStart);
        expect(containerHtml.slice(containerRowStart, containerRowEnd)).not.toContain('创建时间');
        expect(containerHtml).toContain('container-operation-row');
        expect(containerHtml).toContain('container-expiration-row');
        expect(containerHtml).toContain('.container-expiration-row { padding-top: 0; }');
        const operationRow = containerHtml.indexOf('<div class="container-operation-row"', containerRowStart);
        const expirationRow = containerHtml.indexOf('<div class="container-expiration-row"', containerRowStart);
        expect(operationRow).toBeGreaterThan(containerRowStart);
        expect(expirationRow).toBeGreaterThan(operationRow);
        expect(containerHtml).toContain('<div class="container-heading-actions">');
        expect(containerHtml).toContain('.branch-row { width: 100%; grid-template-columns: minmax(0, 1fr) auto; }');
        expect(containerHtml).toContain('.branch-row .form-check { width: fit-content; max-width: 100%; justify-self: start; white-space: normal; }');

        const deletedHtml = renderAdminPage({
            ...state,
            containers: [{
                ...sampleContainer(),
                status: 'stopped',
                business_deleted: true,
                created_at: '2026-09-03T00:00:00Z',
                deleted_at: '2026-09-05T01:02:03Z',
                renew_count: 3,
            }],
        }, 'nonce', 'vscode-resource://test');
        expect(deletedHtml).toContain('status-border-error deleted-row');
        const deletedRowStart = deletedHtml.indexOf('data-patch-key="service:service-1"');
        const deletedRow = deletedHtml.slice(deletedRowStart, deletedHtml.indexOf('</article>', deletedRowStart));
        expect(deletedRow).toContain('<span>创建时间</span><strong>2026/09/03 08:00</strong>');
        expect(deletedRow).not.toContain('启动时间');
        expect(deletedRow).not.toContain('已续期');
        expect(deletedRow).toContain('<span>删除时间</span><strong>2026/09/05 09:02</strong>');
        expect(deletedHtml).not.toContain('预计删除时间');

        const missingCreatedAtHtml = renderAdminPage({
            ...state,
            containers: [{
                ...sampleContainer(),
                business_deleted: true,
                created_at: '',
                deleted_at: '2026-09-05T01:02:03Z',
            }],
        }, 'nonce', 'vscode-resource://test');
        const missingCreatedAtRowStart = missingCreatedAtHtml.indexOf('data-patch-key="service:service-1"');
        const missingCreatedAtRow = missingCreatedAtHtml.slice(
            missingCreatedAtRowStart,
            missingCreatedAtHtml.indexOf('</article>', missingCreatedAtRowStart),
        );
        expect(missingCreatedAtRow).toContain('<span>创建时间</span><strong>未知</strong>');

        expect(getContainerActionButton(deletedHtml, 'delete')).toBe('');
        expect(getContainerActionButton(deletedHtml, 'permanent-delete')).not.toMatch(/disabled>/);
        expect(getConnectButton(deletedHtml)).toMatch(/disabled>/);

        const missingEndpointHtml = renderAdminPage({
            ...state,
            containers: [{ ...sampleContainer(), endpoint: null }],
        }, 'nonce', 'vscode-resource://test');
        expect(getConnectButton(missingEndpointHtml)).toMatch(/disabled>/);

        const userHtml = renderAdminPage({
            ...state,
            activeTab: 'whitelist',
            whitelistUsers: [{ user_id: 'user-1', container_limit: 3 }],
        }, 'nonce', 'vscode-resource://test');
        expect(userHtml).toContain('<details class="inline-form user-form collapsible-card" data-form="whitelistUser" open>');
        expect(userHtml).toMatch(/data-action="addWhitelistUser">添加<\/button>\s*<button class="primary-button" type="button" data-action="batchAddWhitelistUsers">批量添加<\/button>/);
        const admins = renderAdminPage({ ...state, activeTab: 'adminUsers' }, 'nonce', 'vscode-resource://test');
        expect(admins.split('<script')[0]).not.toContain('data-action="batchAddWhitelistUsers"');
        expectPersistedFields(userHtml, [
            'limit.container_limit',
            'limit.cpu_r',
            'limit.cpu',
            'limit.memory_r',
            'limit.memory',
            'whitelist.user_id',
            'whitelist.new.container_limit',
            'whitelist.limit.user-1.container_limit',
        ]);
        expect(userHtml).toContain('可用容器数量限制<input data-field="container_limit" data-persist-key="whitelist.new.container_limit" type="number" min="0" step="1" placeholder="数量为 0 表示无限制">');
        expect(userHtml.indexOf('可用容器数量限制:</span>')).toBeLessThan(userHtml.indexOf('data-whitelist-user-id="user-1"'));
        expect(userHtml.indexOf('data-action="setWhitelistUserLimit"')).toBeLessThan(userHtml.indexOf('data-action="deleteWhitelistUser"'));

        const imageHtml = renderAdminPage({
            ...state,
            activeTab: 'images',
            images: [{
                id: 'image-1',
                full_name: 'registry.test:5000/testagent/app:v1',
                registry: 'registry.test:5000',
                namespace: 'testagent',
                name: 'app',
                version: 'v1',
                created_at: '2026-09-04T00:00:00Z',
                size: 1024,
                status: 'pushed',
            }],
        }, 'nonce', 'vscode-resource://test');
        expectPersistedFields(imageHtml, [
            'limit.container_limit',
            'limit.cpu_r',
            'limit.cpu',
            'limit.memory_r',
            'limit.memory',
            'upload.registry',
            'upload.namespace',
            'upload.autoPush',
            'image.registry.test:5000/testagent/app:v1.alsoRegistry',
        ]);
        const deleteImageButton = imageHtml.indexOf('data-action="deleteImage"');
        const registryCheckbox = imageHtml.indexOf('>同步推送至注册表 (镜像仓库)</label>');
        expect(deleteImageButton).toBeGreaterThanOrEqual(0);
        expect(registryCheckbox).toBeGreaterThan(deleteImageButton);
        expect(imageHtml).not.toContain('image-usage');

        const defaultImageHtml = renderAdminPage({
            ...state,
            activeTab: 'images',
            defaultImages: createDefaultImages('registry.test:5000/testagent/app:v1', null),
            images: [{
                id: 'image-1',
                full_name: 'registry.test:5000/testagent/app:v1',
                registry: 'registry.test:5000',
                namespace: 'testagent',
                name: 'app',
                version: 'v1',
                created_at: '2026-09-04T00:00:00Z',
                size: 1024,
                status: 'pushed',
            }],
        }, 'nonce', 'vscode-resource://test');
        expect(defaultImageHtml).toMatch(/<label class="row-check check-button disabled"><input[^>]*disabled[^>]*>同步推送至注册表 \(镜像仓库\)<\/label>/);
        const defaultImageRowStart = defaultImageHtml.indexOf('data-patch-key="image:registry.test:5000/testagent/app:v1"');
        const defaultImageRow = defaultImageHtml.slice(defaultImageRowStart, defaultImageHtml.indexOf('</article>', defaultImageRowStart));
        expect(defaultImageRow).toContain('class="tag default-type-tag" data-container-type="testagent_cloud">默认·默认镜像</span>');
        expect(defaultImageRow).not.toContain('status-chip tag primary">默认镜像</span>');

        const imageWithUsageHtml = renderAdminPage({
            ...state,
            activeTab: 'images',
            containers: [
                sampleContainer(),
                { ...sampleContainer(), service_id: 'service-deleted', container_id: 'container-deleted', status: 'business_deleted', business_deleted: true },
            ],
            images: [{
                id: 'image-1',
                full_name: 'registry.test:5000/testagent/app:v1',
                registry: 'registry.test:5000',
                namespace: 'testagent',
                name: 'app',
                version: 'v1',
                created_at: '2026-09-04T00:00:00Z',
                size: 1024,
                status: 'pushed',
            }],
        }, 'nonce', 'vscode-resource://test');
        expect(imageWithUsageHtml).toContain('2 个容器使用中');
    });

    it('removes image push-state gates while keeping default fallbacks and exposing all images in the searchable selector', () => {
        const unverifiedImage = {
            id: 'image-unverified',
            full_name: 'registry.test:5000/team/app:v1',
            registry: 'registry.test:5000',
            namespace: 'team',
            name: 'app',
            version: 'v1',
            size: 1024,
            status: 'not_pushed',
        };
        const fallbackDefault = {
            id: 'image-default',
            full_name: 'registry.test:5000/team/default:v2',
            registry: 'registry.test:5000',
            namespace: 'team',
            name: 'default',
            version: 'v2',
            size: 2048,
            status: 'default',
        };
        const baseState: AdminPanelState = {
            status: 'ready',
            activeTab: 'images',
            search: '',
            images: [unverifiedImage, fallbackDefault],
            defaultImages: createDefaultImages(null, null),
            containers: [],
            orphanContainerIds: [],
            whitelistUsers: [],
            adminUsers: [],
        };

        const imageHtml = renderAdminPage(baseState, 'nonce', 'vscode-resource://test');
        const unverifiedStart = imageHtml.indexOf(`data-patch-key="image:${unverifiedImage.full_name}"`);
        const unverifiedRow = imageHtml.slice(unverifiedStart, imageHtml.indexOf('</article>', unverifiedStart));
        const pushButton = unverifiedRow.match(/<button[^>]*data-action="pushImage"[^>]*>/)?.[0] ?? '';
        const setDefaultButton = unverifiedRow.match(/<button[^>]*data-action="setDefaultImage"[^>]*>/)?.[0] ?? '';

        expect(imageHtml).not.toContain('检查全部镜像推送状态');
        expect(imageHtml).not.toContain('已推送');
        expect(imageHtml).not.toContain('未推送');
        expect(imageHtml).not.toContain('data-select-value="pushed"');
        expect(imageHtml).not.toContain('data-select-value="not_pushed"');
        expect(unverifiedRow).toContain('data-filter-status=""');
        expect(unverifiedRow).toContain('data-sort-status=""');
        expect(pushButton).not.toContain('disabled');
        expect(setDefaultButton).not.toContain('disabled');

        const containersHtml = renderAdminPage({ ...baseState, activeTab: 'containers' }, 'nonce', 'vscode-resource://test');
        expect(containersHtml).toContain('data-select-search type="search"');
        expect(containersHtml).toContain('data-select-search-empty hidden>没有匹配的镜像');
        expect(containersHtml).toContain(`data-select-value="${unverifiedImage.full_name}"`);
        expect(containersHtml).toContain(`data-select-value="${fallbackDefault.full_name}"`);
        expect(containersHtml).toContain(`<option value="${fallbackDefault.full_name}" selected>${fallbackDefault.full_name} (默认镜像)</option>`);
        expect(containersHtml).toContain(`data-select-search-text="${fallbackDefault.full_name} ${fallbackDefault.full_name} (默认镜像)"`);
        const fallbackRowStart = imageHtml.indexOf(`data-patch-key="image:${fallbackDefault.full_name}"`);
        const fallbackRow = imageHtml.slice(fallbackRowStart, imageHtml.indexOf('</article>', fallbackRowStart));
        expect(fallbackRow).toContain('status-chip tag primary">默认镜像</span>');

        const missingDefaultHtml = renderAdminPage({
            ...baseState,
            activeTab: 'containers',
            images: [],
            defaultImages: createDefaultImages('registry.test:5000/team/missing:v1', null),
        }, 'nonce', 'vscode-resource://test');
        expect(missingDefaultHtml).toContain('<option value="registry.test:5000/team/missing:v1" selected>默认镜像 (镜像不存在)</option>');
        expect(missingDefaultHtml).toContain('data-select-search-text="registry.test:5000/team/missing:v1 默认镜像 (镜像不存在)"');
    });

    it('defaults administrator container creation to no Gitee information', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        const adminPanel = createPanel({ adminApiFactory: vi.fn(() => adminApi) });

        await adminPanel.open();
        await send(panel, {
            command: 'createContainer',
            user_id: 'user-5',
            giteeMode: 'none',
            gitee_full_url: 'https://gitee.com/ignored/repository',
            gitee_user: 'ignored',
            gitee_repository: 'ignored',
            gitee_url: 'https://gitee.com',
            gitee_branch: 'ignored',
            authorize_general_account: true,
        });

        expect(adminApi.createContainer).toHaveBeenCalledWith({
            user_id: 'user-5',
            type: 'testagent_cloud',
            skip_git: false,
            cpu: 2,
            memory: 4,
            cpu_r: 1,
            memory_r: 2,
        });
    });

    it('loads maintenance rules independently, renders known and unknown records safely, and keeps IDs out of search text', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        const rules = [
            { id: 7319, type: 'api_maintenance', enabled: true, template: { start_at: '2026-12-28T10:00:00+05:30', end_at: '2026-12-28T12:00:00+06:30', api_ranges: ['user_create', 'admin_create'] }, scope: 1, announcement: '<maintenance>' },
            { id: 8420, type: 'future_rule', enabled: false, template: { opaque: '<keep-me>' }, scope: 99, announcement: '' },
            { id: 9531, type: 'api_maintenance', enabled: true, template: { start_at: '2026-12-28T10:00:00+08:00', end_at: '2026-12-28T11:00:00+08:00', api_ranges: ['user_create'], future_field: true }, scope: 0, announcement: '' },
            { id: 10642, type: 'api_maintenance', enabled: true, template: { start_at: '2026-12-28T10:00:00+08:00', end_at: '2026-12-28T11:00:00+08:00', api_ranges: ['user_create'] }, scope: 99, announcement: '' },
            { id: 11753, type: 'api_maintenance', enabled: true, template: { start_at: '2026-12-28T10:00:01+08:00', end_at: '2026-12-28T11:00:00+08:00', api_ranges: ['user_create'] }, scope: 0, announcement: '' },
            { id: 12864, type: 'api_maintenance', enabled: true, template: { start_at: '2026-12-28T10:00:00+08:00', end_at: '2026-12-28T11:00:00+08:00', api_ranges: ['user_create'] }, scope: 0, announcement: null as unknown as string },
            { id: 13975, type: 'all', enabled: false, template: {}, scope: 0, announcement: '' },
        ];
        adminApi.listMaintenance = vi.fn(async () => rules);
        adminApi.getMaintenance = vi.fn(async id => rules.find(rule => rule.id === id) as never);
        const adminPanel = createPanel({ adminApiFactory: () => adminApi });

        await adminPanel.open();
        const initialMarkup = panel.webview.html;
        expect(adminApi.listMaintenance).not.toHaveBeenCalled();
        await send(panel, { command: 'ready' });
        await send(panel, { command: 'selectTab', tab: 'maintenance' });
        await vi.waitFor(() => expect(getMaintenanceState(adminPanel)?.status).toBe('ready'));

        const markup = getLatestAdminUpdateHtml(panel).split('<script')[0];
        expect(adminApi.listMaintenance).toHaveBeenCalledOnce();
        expect(markup).toContain('<div class="resource-items" data-resource-items>');
        expect(markup).toContain('maintenance-card-heading');
        expect(markup).toContain('maintenance-announcement');
        expect(markup).toContain('class="status-chip tag maintenance-status-enabled">已启用</span>');
        expect(markup).toContain('class="status-chip tag maintenance-status-disabled">已停用</span>');
        expect(markup).toContain('<small>开始时间</small><strong>2026-12-28 12:30</strong>');
        expect(markup).toContain('<small>结束时间</small><strong>2026-12-28 13:30</strong>');
        expect(markup).not.toContain('+05:30');
        expect(markup).toContain('<small>维护 API</small><strong>用户创建 API、管理员创建 API</strong></span><span><small>用户范围</small><strong>普通用户和白名单用户</strong>');
        expect(markup).toContain('&lt;maintenance&gt;');
        expect(markup).toContain('&lt;keep-me&gt;');
        expect(markup).toContain('<small>用户范围</small><strong>未知范围(99)</strong>');
        expect(markup).toContain('<small>公告</small><strong>(空)</strong>');
        expect(markup).toContain('data-list-kind="maintenance" data-default-sort="id" data-default-sort-direction="asc"');
        expect(markup).toContain('<option value="type:future_rule">未知类型(future_rule)</option>');
        expect(markup).toContain('<option value="all">全部类型</option>');
        expect(markup).toContain('<option value="type:all">未知类型(all)</option>');
        expect(markup).toContain('data-filter-type="type:all"');
        expect(markup).not.toContain('排列依据');
        expect(markup.indexOf('排序顺序')).toBeLessThan(markup.indexOf('类型过滤'));
        expect(markup.indexOf('类型过滤')).toBeLessThan(markup.indexOf('状态过滤'));
        expect(markup).not.toContain('data-field="timezone"');
        expect(markup).toContain('class="maintenance-api-select select-wrap custom-select"');
        expect(initialMarkup).toContain('.select-wrap { position: relative;');
        expect(initialMarkup).toContain('.maintenance-api-select { flex: 1 1 100%; min-width: 0; }');
        expect(initialMarkup).toContain('.maintenance-status-enabled { border-color: var(--success); color: var(--success); background: color-mix(in srgb, var(--success) 12%, var(--surface-soft)); }');
        expect(initialMarkup).toContain('.maintenance-status-disabled { border-color: var(--danger); color: var(--danger); background: color-mix(in srgb, var(--danger) 12%, var(--surface-soft)); }');
        expect(initialMarkup).toContain('.maintenance-card.collapsible-card { overflow: visible; }');
        expect(initialMarkup).toContain('.maintenance-form { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); align-items: end; gap: 13px 16px; padding: 18px; }');
        expect(initialMarkup).toContain('.maintenance-form [data-maintenance-type-fields]:not([hidden]) { display: contents; }');
        expect(initialMarkup).toContain('.resource-items { display: grid; gap: 10px; }');
        expect(initialMarkup).not.toContain('.maintenance-items {');
        expect(markup).not.toContain('data-search-text="7319');
        expect(markup).not.toContain('data-search-text="8420');
        expect(markup).toContain('data-action="deleteMaintenance" data-id="8420"');
        expect(markup).not.toContain('data-action="toggleMaintenance" data-id="8420"');
        expect(markup).not.toContain('data-action="editMaintenance" data-id="9531"');
        expect(markup).not.toContain('data-action="toggleMaintenance" data-id="9531"');
        expect(markup).not.toContain('data-action="editMaintenance" data-id="10642"');
        expect(markup).not.toContain('data-action="toggleMaintenance" data-id="10642"');
        expect(markup).not.toContain('data-action="editMaintenance" data-id="11753"');
        expect(markup).not.toContain('data-action="toggleMaintenance" data-id="11753"');
        expect(markup).not.toContain('data-action="editMaintenance" data-id="12864"');
        expect(markup).not.toContain('data-action="toggleMaintenance" data-id="12864"');
        expect(markup).toContain('data-action="deleteMaintenance" data-id="12864"');
        await send(panel, { command: 'toggleMaintenance', id: 8420 });
        expect(adminApi.updateMaintenance).not.toHaveBeenCalled();
        await send(panel, { command: 'updateMaintenance', id: 8420, type: 'api_maintenance', enabled: true, startTime: '2026-12-28T10:00', endTime: '2026-12-28T11:00', timezone: '+08:00', apiRanges: ['admin_create'], scope: 0, announcement: '' });
        expect(adminApi.updateMaintenance).not.toHaveBeenCalled();
        vscode.window.showWarningMessage.mockResolvedValue('删除');
        await send(panel, { command: 'deleteMaintenance', id: 8420 });
        expect(adminApi.deleteMaintenance).toHaveBeenCalledWith(8420);
    });

    it('validates, creates, edits, toggles and confirms deletion of API maintenance rules', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const rule = { id: 47, type: 'api_maintenance', enabled: true, template: { start_at: '2026-12-27T21:00:00-05:00', end_at: '2026-12-28T06:00:00+03:00', api_ranges: ['user_create'] }, scope: 0, announcement: 'planned' };
        const adminApi = createAdminApi();
        adminApi.listMaintenance = vi.fn(async () => [rule]);
        const adminPanel = createPanel({ adminApiFactory: () => adminApi });
        vscode.window.showWarningMessage.mockResolvedValue('删除');

        await adminPanel.open();
        await send(panel, { command: 'ready' });
        await send(panel, { command: 'selectTab', tab: 'maintenance' });
        await vi.waitFor(() => expect(getMaintenanceState(adminPanel)?.status).toBe('ready'));
        const maintenanceMarkup = getLatestAdminUpdateHtml(panel);
        expect(maintenanceMarkup).toContain('data-action="editMaintenance" data-id="47"');
        expect(maintenanceMarkup).toContain('data-field="scope" data-persist-key="maintenance.scope"');
        expect(maintenanceMarkup).toContain('data-custom-select');
        expect(maintenanceMarkup).toContain('data-field="enabled" data-persist-key="maintenance.enabled" type="hidden" value="true"');
        expect(maintenanceMarkup).not.toContain('启用规则');
        const base = { type: 'api_maintenance', enabled: true, startTime: '2026-12-28T10:00', endTime: '2026-12-28T11:00', timezone: '-04:00', apiRanges: ['user_create'], scope: 0, announcement: '' };

        await send(panel, { command: 'createMaintenance', ...base });
        expect(adminApi.createMaintenance).toHaveBeenCalledWith({ type: 'api_maintenance', enabled: true, template: { start_at: '2026-12-28T10:00:00+08:00', end_at: '2026-12-28T11:00:00+08:00', api_ranges: ['user_create'] }, scope: 0, announcement: '' });
        await send(panel, { command: 'createMaintenance', ...base, timezone: '+13:45' });
        expect(adminApi.createMaintenance).toHaveBeenLastCalledWith({ type: 'api_maintenance', enabled: true, template: { start_at: '2026-12-28T10:00:00+08:00', end_at: '2026-12-28T11:00:00+08:00', api_ranges: ['user_create'] }, scope: 0, announcement: '' });
        await send(panel, { command: 'createMaintenance', ...base, endTime: '2026-12-28T09:00' });
        expect(adminApi.createMaintenance).toHaveBeenCalledTimes(2);
        await send(panel, { command: 'createMaintenance', ...base, apiRanges: [] });
        expect(adminApi.createMaintenance).toHaveBeenCalledTimes(2);

        await send(panel, { command: 'updateMaintenance', id: 47, ...base, apiRanges: ['admin_create'], scope: 2, announcement: 'updated' });
        expect(adminApi.getMaintenance).toHaveBeenCalledWith(47);
        expect(adminApi.updateMaintenance).toHaveBeenCalledWith(47, { type: 'api_maintenance', template: { start_at: '2026-12-28T10:00:00+08:00', end_at: '2026-12-28T11:00:00+08:00', api_ranges: ['admin_create'] }, scope: 2, announcement: 'updated' });
        await send(panel, { command: 'toggleMaintenance', id: 47 });
        expect(adminApi.getMaintenance).toHaveBeenCalledTimes(2);
        expect(adminApi.updateMaintenance).toHaveBeenLastCalledWith(47, { enabled: false });
        vi.mocked(adminApi.getMaintenance).mockResolvedValueOnce({ ...rule, enabled: false });
        await send(panel, { command: 'updateMaintenance', id: 47, ...base, announcement: '' });
        expect(adminApi.updateMaintenance).toHaveBeenLastCalledWith(47, { type: 'api_maintenance', template: { start_at: '2026-12-28T10:00:00+08:00', end_at: '2026-12-28T11:00:00+08:00', api_ranges: ['user_create'] }, scope: 0, announcement: '' });
        await send(panel, { command: 'deleteMaintenance', id: 47 });
        expect(adminApi.deleteMaintenance).toHaveBeenCalledWith(47);
    });

    it('rejects unregistered maintenance types without sending API-template requests and preserves all registered fields', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const knownRule = {
            id: 48,
            type: 'api_maintenance',
            enabled: true,
            template: { start_at: '2026-12-28T10:00:00+08:00', end_at: '2026-12-28T11:00:00+08:00', api_ranges: ['user_create'] },
            scope: 1,
            announcement: 'existing announcement',
        };
        const unknownRule = {
            id: 49, type: 'future_rule', enabled: true, template: { opaque: 'do-not-overwrite' }, scope: 99, announcement: 'keep',
        };
        const malformedAnnouncementRule = { ...knownRule, id: 50, announcement: 42 };
        const adminApi = createAdminApi();
        adminApi.listMaintenance = vi.fn(async () => [knownRule, unknownRule, malformedAnnouncementRule] as never);
        adminApi.getMaintenance = vi.fn(async id => (id === 49 ? unknownRule : id === 50 ? malformedAnnouncementRule : knownRule) as never);
        const adminPanel = createPanel({ adminApiFactory: () => adminApi });

        await adminPanel.open();
        await send(panel, { command: 'createMaintenance', type: 'future_rule', enabled: true, startTime: '2026-12-28T10:00', endTime: '2026-12-28T11:00', apiRanges: ['user_create'], scope: 0, announcement: 'keep' });
        await send(panel, { command: 'updateMaintenance', id: 49, type: 'api_maintenance', enabled: true, startTime: '2026-12-28T10:00', endTime: '2026-12-28T11:00', apiRanges: ['admin_create'], scope: 0, announcement: 'replacement' });
        await send(panel, { command: 'toggleMaintenance', id: 49 });
        await send(panel, { command: 'updateMaintenance', id: 50, type: 'api_maintenance', enabled: true, startTime: '2026-12-28T10:00', endTime: '2026-12-28T11:00', apiRanges: ['admin_create'], scope: 0, announcement: '' });
        await send(panel, { command: 'toggleMaintenance', id: 50 });

        expect(adminApi.createMaintenance).not.toHaveBeenCalled();
        expect(adminApi.updateMaintenance).not.toHaveBeenCalled();
        await send(panel, {
            command: 'createMaintenance', type: 'api_maintenance', enabled: false,
            startTime: '2026-12-28T10:00', endTime: '2026-12-28T11:00', apiRanges: ['admin_create', 'user_create', 'admin_create'],
            scope: '2', announcement: 'complete announcement',
        });
        expect(adminApi.createMaintenance).toHaveBeenCalledWith({
            type: 'api_maintenance', enabled: false,
            template: { start_at: '2026-12-28T10:00:00+08:00', end_at: '2026-12-28T11:00:00+08:00', api_ranges: ['admin_create', 'user_create'] },
            scope: 2, announcement: 'complete announcement',
        });
        await send(panel, { command: 'createMaintenance', type: 'api_maintenance', enabled: true, startTime: '2026-12-28T10:00', endTime: '2026-12-28T11:00', apiRanges: ['user_create'], scope: 0, announcement: { invalid: true } });
        expect(adminApi.createMaintenance).toHaveBeenCalledOnce();
    });

    it('completes a maintenance create request using the save button action after failure', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        adminApi.listMaintenance = vi.fn(async () => []);
        adminApi.createMaintenance = vi.fn().mockRejectedValue(new Error('temporary failure'));
        const adminPanel = createPanel({ adminApiFactory: () => adminApi });
        const requestId = 'maintenance-create-1';

        await adminPanel.open();
        await send(panel, { command: 'ready' });
        await send(panel, { command: 'selectTab', tab: 'maintenance' });
        await vi.waitFor(() => expect(getMaintenanceState(adminPanel)?.status).toBe('ready'));
        await send(panel, {
            command: 'createMaintenance',
            requestId,
            type: 'api_maintenance',
            enabled: true,
            startTime: '2026-12-28T10:00',
            endTime: '2026-12-28T11:00',
            apiRanges: ['user_create'],
            scope: 0,
            announcement: '',
        });

        expect(panel.webview.postMessage).toHaveBeenCalledWith({
            command: 'operationComplete',
            action: 'saveMaintenance',
            requestId,
        });
    });

    it('keeps maintenance errors local and routes administrator maintenance responses to information notifications', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        adminApi.listMaintenance = vi.fn().mockRejectedValue(new RestClientError('http', 'CL_MAINTENANCE', '短暂维护', 512));
        const adminPanel = createPanel({ adminApiFactory: () => adminApi });

        await adminPanel.open();
        const initialMarkup = panel.webview.html;
        await send(panel, { command: 'ready' });
        await send(panel, { command: 'selectTab', tab: 'maintenance' });
        await vi.waitFor(() => expect(getMaintenanceState(adminPanel)?.status).toBe('error'));
        const updateHtml = getLatestAdminUpdateHtml(panel);
        expect(updateHtml).toContain('维护规则暂时无法加载');
        expect(updateHtml).toContain('data-action="retryMaintenance"');
        expect(panel.webview.html).toContain('data-tab="adminUsers"');
        expect(initialMarkup).toContain('管理员页面</h1>');
        expect(vscode.window.showInformationMessage).toHaveBeenCalledWith('TestAgent 云端沙箱 公告：短暂维护');
        expect(vscode.window.showErrorMessage).not.toHaveBeenCalled();
    });

    it('queues a post-write maintenance reload when an earlier list request is still pending', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        let finishInitialList!: (rules: Awaited<ReturnType<AdminRestApi['listMaintenance']>>) => void;
        const initialList = new Promise<Awaited<ReturnType<AdminRestApi['listMaintenance']>>>(resolve => { finishInitialList = resolve; });
        const createdRule = { id: 89, type: 'api_maintenance', enabled: true, template: { start_at: '2026-12-28T10:00:00+08:00', end_at: '2026-12-28T11:00:00+08:00', api_ranges: ['user_create'] }, scope: 0, announcement: '' };
        let listCalls = 0;
        adminApi.listMaintenance = vi.fn(() => ++listCalls === 1 ? initialList : Promise.resolve([createdRule]));
        adminApi.createMaintenance = vi.fn(async () => createdRule);
        const adminPanel = createPanel({ adminApiFactory: () => adminApi });

        await adminPanel.open();
        await send(panel, { command: 'ready' });
        await send(panel, { command: 'selectTab', tab: 'maintenance' });
        await vi.waitFor(() => expect(adminApi.listMaintenance).toHaveBeenCalledOnce());
        await send(panel, { command: 'createMaintenance', type: 'api_maintenance', enabled: true, startTime: '2026-12-28T10:00', endTime: '2026-12-28T11:00', timezone: '+08:00', apiRanges: ['user_create'], scope: 0, announcement: '' });
        await vi.waitFor(() => expect(adminApi.createMaintenance).toHaveBeenCalledOnce());

        finishInitialList([]);
        await vi.waitFor(() => expect(adminApi.listMaintenance).toHaveBeenCalledTimes(2));
        await vi.waitFor(() => expect(getMaintenanceState(adminPanel)?.rules).toEqual([createdRule]));
    });

    it('keeps the maintenance view unchanged during refresh and skips updates for identical empty rules', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        let finishRefresh!: (rules: Awaited<ReturnType<AdminRestApi['listMaintenance']>>) => void;
        const refreshResult = new Promise<Awaited<ReturnType<AdminRestApi['listMaintenance']>>>(resolve => { finishRefresh = resolve; });
        adminApi.listMaintenance = vi.fn()
            .mockResolvedValueOnce([])
            .mockReturnValueOnce(refreshResult);
        const adminPanel = createPanel({ adminApiFactory: () => adminApi });

        await adminPanel.open();
        await send(panel, { command: 'ready' });
        await send(panel, { command: 'selectTab', tab: 'maintenance' });
        await vi.waitFor(() => expect(getMaintenanceState(adminPanel)?.status).toBe('ready'));
        const updatesBeforeRefresh = vi.mocked(panel.webview.postMessage).mock.calls.length;

        const refresh = send(panel, { command: 'retryMaintenance' });
        await vi.waitFor(() => expect(adminApi.listMaintenance).toHaveBeenCalledTimes(2));
        expect(getMaintenanceState(adminPanel)).toEqual({ status: 'ready', rules: [] });
        expect(vi.mocked(panel.webview.postMessage)).toHaveBeenCalledTimes(updatesBeforeRefresh);

        finishRefresh([]);
        await refresh;
        expect(getMaintenanceState(adminPanel)).toEqual({ status: 'ready', rules: [] });
        expect(vi.mocked(panel.webview.postMessage)).toHaveBeenCalledTimes(updatesBeforeRefresh);
    });

    it('retains loaded maintenance rules and UI when a manual refresh fails', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const rule = { id: 91, type: 'api_maintenance', enabled: true, template: { start_at: '2026-12-28T10:00:00+08:00', end_at: '2026-12-28T11:00:00+08:00', api_ranges: ['user_create'] }, scope: 0, announcement: 'planned' };
        const adminApi = createAdminApi();
        adminApi.listMaintenance = vi.fn()
            .mockResolvedValue([rule])
            .mockResolvedValueOnce([rule])
            .mockRejectedValueOnce(new Error('temporary failure'));
        const adminPanel = createPanel({ adminApiFactory: () => adminApi });

        await adminPanel.open();
        await send(panel, { command: 'ready' });
        await send(panel, { command: 'selectTab', tab: 'maintenance' });
        await vi.waitFor(() => expect(getMaintenanceState(adminPanel)?.status).toBe('ready'));
        const updatesBeforeRefresh = vi.mocked(panel.webview.postMessage).mock.calls.length;

        await send(panel, { command: 'retryMaintenance' });

        expect(getMaintenanceState(adminPanel)).toEqual({ status: 'ready', rules: [rule], error: 'temporary failure' });
        expect(vi.mocked(panel.webview.postMessage)).toHaveBeenCalledTimes(updatesBeforeRefresh + 1);
        expect(getLatestAdminUpdateHtml(panel)).toContain('temporary failure');
        await send(panel, { command: 'retryMaintenance' });
        expect(getMaintenanceState(adminPanel)).toEqual({ status: 'ready', rules: [rule] });
    });

    it('shows an administrator announcement when refreshing already loaded maintenance rules', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        adminApi.listMaintenance = vi.fn()
            .mockResolvedValueOnce([])
            .mockRejectedValueOnce(new RestClientError('http', 'CL_MAINTENANCE', '维护公告', 512));
        const adminPanel = createPanel({ adminApiFactory: () => adminApi });

        await adminPanel.open();
        await send(panel, { command: 'ready' });
        await send(panel, { command: 'selectTab', tab: 'maintenance' });
        await vi.waitFor(() => expect(getMaintenanceState(adminPanel)?.status).toBe('ready'));
        await send(panel, { command: 'retryMaintenance' });

        expect(getMaintenanceState(adminPanel)).toEqual({ status: 'ready', rules: [] });
        expect(vscode.window.showInformationMessage).toHaveBeenCalledWith('TestAgent 云端沙箱 公告：维护公告');
    });

    it('shows a recoverable error for a malformed maintenance list response', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        adminApi.listMaintenance = vi.fn(async () => null) as unknown as AdminRestApi['listMaintenance'];
        const adminPanel = createPanel({ adminApiFactory: () => adminApi });

        await adminPanel.open();
        await send(panel, { command: 'ready' });
        await send(panel, { command: 'selectTab', tab: 'maintenance' });

        await vi.waitFor(() => expect(getMaintenanceState(adminPanel)).toEqual({
            status: 'error', rules: [], error: '维护规则列表响应格式无效',
        }));
        expect(getLatestAdminUpdateHtml(panel)).toContain('维护规则列表响应格式无效');
    });

    it('submits explicit resource limits and falls back to maximums for blank defaults', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        const initializationPoller = { initialize: vi.fn(async () => undefined) };
        const adminPanel = createPanel({ adminApiFactory: () => adminApi, initializationPoller });

        await adminPanel.open();
        await send(panel, {
            command: 'createContainer',
            user_id: 'user-5',
            giteeMode: 'none',
            cpu_r: '0.75',
            cpu: '1.5',
            memory_r: '3',
            memory: '4',
        });
        await send(panel, {
            command: 'createContainer',
            user_id: 'user-6',
            giteeMode: 'from',
            from: 'service-source',
            cpu_r: '  ',
            cpu: '1.25',
            memory_r: '',
            memory: '5',
        });

        expect(adminApi.createContainer).toHaveBeenNthCalledWith(1, expect.objectContaining({
            cpu_r: 0.75,
            cpu: 1.5,
            memory_r: 3,
            memory: 4,
        }));
        expect(adminApi.createContainer).toHaveBeenNthCalledWith(2, expect.objectContaining({
            cpu_r: 1.25,
            cpu: 1.25,
            memory_r: 5,
            memory: 5,
        }));
    });

    it('blocks global resource saves when submitted defaults exceed maximums', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        const adminPanel = createPanel({ adminApiFactory: () => adminApi });

        await adminPanel.open();
        await send(panel, {
            command: 'setLimit',
            container_limit: '4',
            cpu_r: '2.1',
            cpu: '2',
            memory_r: '2',
            memory: '4',
        });

        expect(adminApi.setContainerLimit).not.toHaveBeenCalled();
        expect(vscode.window.showErrorMessage).toHaveBeenCalledWith('CPU 默认分配不得超过 CPU 最大限制');
    });

    it.each([
        ['CPU default', { cpu_r: ' ' }, 'CPU 默认分配必须是数字'],
        ['CPU maximum', { cpu: '' }, 'CPU 最大限制必须是数字'],
        ['memory default', { memory_r: '' }, '内存默认分配必须是数字'],
        ['memory maximum', { memory: '' }, '内存最大限制必须是数字'],
    ] as const)('requires the global %s resource field', async (_field, resourceFields, expectedError) => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        const adminPanel = createPanel({ adminApiFactory: () => adminApi });

        await adminPanel.open();
        await send(panel, {
            command: 'setLimit',
            container_limit: '4',
            cpu_r: '1',
            cpu: '2',
            memory_r: '2',
            memory: '4',
            ...resourceFields,
        });

        expect(adminApi.setContainerLimit).not.toHaveBeenCalled();
        expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(expectedError);
    });

    it.each([
        ['non-finite CPU maximum', { cpu: 'Infinity' }, 'CPU 最大限制必须是数字'],
        ['negative CPU maximum', { cpu: '-1' }, 'CPU 最大限制必须是大于 0 的数字'],
        ['zero CPU default', { cpu_r: '0' }, 'CPU 默认分配必须是大于 0 的数字'],
        ['fractional memory maximum', { memory: '2.5' }, '内存最大限制必须是正整数'],
        ['non-finite memory default', { memory_r: 'Infinity' }, '内存默认分配必须是数字'],
        ['non-numeric memory default', { memory_r: 'not-a-number' }, '内存默认分配必须是数字'],
    ] as const)('rejects invalid global resource values: %s', async (_caseName, resourceFields, expectedError) => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        const adminPanel = createPanel({ adminApiFactory: () => adminApi });

        await adminPanel.open();
        await send(panel, {
            command: 'setLimit',
            container_limit: '4',
            cpu_r: '1',
            cpu: '2',
            memory_r: '2',
            memory: '4',
            ...resourceFields,
        });

        expect(adminApi.setContainerLimit).not.toHaveBeenCalled();
        expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(expectedError);
    });

    it('surfaces backend errors from saving the complete global resource configuration', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        adminApi.setContainerLimit = vi.fn(async () => { throw new Error('limit save failed'); });
        const adminPanel = createPanel({ adminApiFactory: () => adminApi });

        await adminPanel.open();
        await send(panel, {
            command: 'setLimit',
            container_limit: '4',
            cpu_r: '1.25',
            cpu: '2.5',
            memory_r: '3',
            memory: '6',
        });

        expect(adminApi.setContainerLimit).toHaveBeenCalledWith({
            container_limit: 4,
            cpu: 2.5,
            memory: 6,
            cpu_r: 1.25,
            memory_r: 3,
            delete_failed_container: true,
        });
        expect(vscode.window.showErrorMessage).toHaveBeenCalledWith('limit save failed', '复制');
    });

    it('keeps the admin page usable but blocks limit actions when the limit response is invalid', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        adminApi.getContainerLimit = vi.fn(async () => ({
            container_limit: 4,
            cpu: 2,
            memory: 4,
            cpu_r: 3,
            memory_r: 2,
            delete_failed_container: true,
        }));
        const initializationPoller = { initialize: vi.fn(async () => undefined) };
        const adminPanel = createPanel({ adminApiFactory: () => adminApi, initializationPoller });

        await adminPanel.open();

        expect(panel.webview.html).toContain('全局资源限制缺失或无效，请刷新后重试。');
        expect(panel.webview.html).toContain('data-action="setLimit" disabled');
        expect(panel.webview.html).toContain('data-action="toggleFailedContainerDeletion" aria-pressed="false" disabled');
        await send(panel, { command: 'toggleFailedContainerDeletion' });
        await send(panel, {
            command: 'setLimit',
            container_limit: '4',
            cpu_r: '1',
            cpu: '2',
            memory_r: '2',
            memory: '4',
        });
        await send(panel, {
            command: 'createContainer',
            user_id: 'user-5',
            giteeMode: 'none',
            cpu_r: '0.5',
            cpu: '1',
            memory_r: '1',
            memory: '2',
        });

        expect(adminApi.setContainerLimit).not.toHaveBeenCalled();
        expect(adminApi.createContainer).toHaveBeenCalledWith(expect.objectContaining({
            cpu_r: 0.5,
            cpu: 1,
            memory_r: 1,
            memory: 2,
        }));
        expect(vscode.window.showErrorMessage).toHaveBeenCalledWith('全局资源配置不可用，请刷新后重试');
        expect(vscode.window.showErrorMessage).toHaveBeenCalledTimes(2);
        expect(panel.webview.html).not.toContain('管理员页面加载失败');
    });

    it('keeps the admin page available when the global limit request fails', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        adminApi.getContainerLimit = vi.fn(async () => { throw new Error('limit unavailable'); });
        const adminPanel = createPanel({ adminApiFactory: () => adminApi });

        await adminPanel.open();

        expect(panel.webview.html).toContain('容器管理');
        expect(panel.webview.html).toContain('全局资源限制缺失或无效，请刷新后重试。');
        expect(panel.webview.html).not.toContain('管理员页面加载失败');
    });

    it('treats missing global resource response fields as unavailable', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        adminApi.getContainerLimit = vi.fn(async () => ({
            container_limit: 4,
            cpu: 2,
            memory: 4,
            cpu_r: 1,
            delete_failed_container: true,
        } as never));
        const adminPanel = createPanel({ adminApiFactory: () => adminApi });

        await adminPanel.open();

        expect(panel.webview.html).toContain('全局资源限制缺失或无效，请刷新后重试。');
        expect(panel.webview.html).toContain('data-action="setLimit" disabled');
        expect(panel.webview.html).toContain('data-action="toggleFailedContainerDeletion" aria-pressed="false" disabled');
    });

    it.each([
        ['missing CPU maximum', { cpu: undefined }, 'CPU 最大限制必须是数字'],
        ['non-finite CPU maximum', { cpu: 'Infinity' }, 'CPU 最大限制必须是数字'],
        ['non-numeric CPU maximum', { cpu: 'not-a-number' }, 'CPU 最大限制必须是数字'],
        ['zero CPU maximum', { cpu: '0' }, 'CPU 最大限制必须是大于 0 的数字'],
        ['negative CPU maximum', { cpu: '-1' }, 'CPU 最大限制必须是大于 0 的数字'],
        ['non-finite CPU default', { cpu_r: 'NaN' }, 'CPU 默认分配必须是数字'],
        ['non-numeric CPU default', { cpu_r: 'not-a-number' }, 'CPU 默认分配必须是数字'],
        ['zero CPU default', { cpu_r: '0' }, 'CPU 默认分配必须是大于 0 的数字'],
        ['negative CPU default', { cpu_r: '-1' }, 'CPU 默认分配必须是大于 0 的数字'],
        ['CPU default above maximum', { cpu: '1', cpu_r: '1.1' }, 'CPU 默认分配不得超过 CPU 最大限制'],
        ['zero memory maximum', { memory: '0' }, '内存最大限制必须是正整数'],
        ['negative memory maximum', { memory: '-1' }, '内存最大限制必须是正整数'],
        ['fractional memory maximum', { memory: '2.5' }, '内存最大限制必须是正整数'],
        ['non-finite memory maximum', { memory: 'Infinity' }, '内存最大限制必须是数字'],
        ['non-numeric memory maximum', { memory: 'not-a-number' }, '内存最大限制必须是数字'],
        ['fractional memory default', { memory_r: '1.5' }, '内存默认分配必须是正整数'],
        ['non-finite memory default', { memory_r: 'Infinity' }, '内存默认分配必须是数字'],
        ['non-numeric memory default', { memory_r: 'not-a-number' }, '内存默认分配必须是数字'],
        ['negative memory default', { memory_r: '-1' }, '内存默认分配必须是正整数'],
        ['memory default above maximum', { memory: '2', memory_r: '3' }, '内存默认分配不得超过内存最大限制'],
        ['non-positive memory default', { memory_r: '0' }, '内存默认分配必须是正整数'],
    ] as const)('rejects invalid create resource values: %s', async (_caseName, resourceFields, expectedError) => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        const adminPanel = createPanel({ adminApiFactory: () => adminApi });

        await adminPanel.open();
        await send(panel, {
            command: 'createContainer',
            user_id: 'user-5',
            giteeMode: 'none',
            ...resourceFields,
        });

        expect(adminApi.createContainer).not.toHaveBeenCalled();
        expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(expectedError);
    });

    it('appends renewal counts to admin startup labels without changing timestamps or other card fields', () => {
        const containers = [
            { ...sampleContainer(), service_id: 'renewal-zero', renew_count: 0 },
            { ...sampleContainer(), service_id: 'renewal-once', renew_count: 1 },
            { ...sampleContainer(), service_id: 'renewal-many', renew_count: 4 },
            { ...sampleContainer(), service_id: 'renewal-missing' },
        ];
        const html = renderAdminPage({
            status: 'ready',
            activeTab: 'containers',
            search: '',
            images: [],
            defaultImages: createDefaultImages(null, null),
            containers,
            orphanContainerIds: [],
            whitelistUsers: [],
            adminUsers: [],
        }, 'nonce', 'vscode-resource://test');

        for (const [serviceId, expectedLabel] of [
            ['renewal-zero', '启动时间'],
            ['renewal-once', '启动时间 (已续期 1 次)'],
            ['renewal-many', '启动时间 (已续期 4 次)'],
            ['renewal-missing', '启动时间'],
        ]) {
            const rowStart = html.indexOf(`data-patch-key="service:${serviceId}"`);
            const row = html.slice(rowStart, html.indexOf('</article>', rowStart));
            const startup = row.match(/<div class="detail-item"><span>(启动时间(?: \(已续期 \d+ 次\))?)<\/span><strong>([^<]+)<\/strong><\/div>/);

            expect(startup?.[1]).toBe(expectedLabel);
            expect(startup?.[2]).toBe('2026/09/04 08:00');
            expect(row).toContain('镜像: registry.test:5000/testagent/app:v1');
            expect(row).toContain('status-chip tag success">运行中</span>');
            expect(row).not.toContain('renew_count');
        }
    });

    it('uses unknown type labels for unrecognized upstream image and container types', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        vi.mocked(adminApi.getDefaultImage).mockImplementation(async type => ({
            type: type === 'testagent_cloud' ? 'future_image_type' : type,
            full_name: 'registry.test:5000/testagent/app:v1',
        }));
        vi.mocked(adminApi.listImages).mockResolvedValue({
            images: [{
                id: 'image-with-unknown-type',
                full_name: 'registry.test:5000/testagent/app:v1',
                registry: 'registry.test:5000',
                namespace: 'testagent',
                name: 'app',
                version: 'v1',
                size: 1024,
                status: 'ready',
            }],
        });
        vi.mocked(adminApi.listContainers).mockResolvedValue({
            containers: [{ ...sampleContainer(), type: 'future_container_type' }],
        });
        const adminPanel = createPanel({ adminApiFactory: () => adminApi });

        await adminPanel.open();

        const imageHtml = panel.webview.html;
        expect(imageHtml).toContain('<span class="default-label">未知类型</span>');
        expect(imageHtml).toContain('data-container-type="future_image_type">默认·未知类型</span>');

        await send(panel, { command: 'selectTab', tab: 'containers' });
        const containerHtml = panel.webview.html;
        expect(containerHtml).toContain('data-container-type="future_container_type">未知类型</span>');
    });

    it('renders the PVC action between artifacts and connect without reusing their disabled state', () => {
        const baseState: AdminPanelState = {
            status: 'ready',
            activeTab: 'containers',
            search: '',
            images: [],
            defaultImages: createDefaultImages(null, null),
            containers: [{ ...sampleContainer(), business_deleted: true }],
            orphanContainerIds: [],
            whitelistUsers: [],
            adminUsers: [],
        };
        const missingLinkHtml = renderAdminPage(baseState, 'nonce', 'vscode-resource://test');
        const artifactButton = getArtifactButton(missingLinkHtml);

        expect(artifactButton).toContain('disabled');
        expect(artifactButton).not.toContain('title=');
        expect(artifactButton).not.toContain('aria-label=');

        const shareUrl = 'https://files.example.test/share/not-in-webview';
        const html = renderAdminPage({
            ...baseState,
            containers: [{ ...sampleContainer(), business_deleted: true, file_share_url: shareUrl }],
        }, 'nonce', 'vscode-resource://test');
        const logIndex = html.indexOf('data-action="getContainerLog"');
        const artifactIndex = html.indexOf('data-action="openContainerArtifacts"');
        const pvcIndex = html.indexOf('data-action="openContainerVolume"');
        const connectIndex = html.indexOf('data-action="connectContainer"');
        const pvcButton = getPvcButton(html);

        expect(logIndex).toBeGreaterThan(-1);
        expect(artifactIndex).toBeGreaterThan(logIndex);
        expect(pvcIndex).toBeGreaterThan(artifactIndex);
        expect(connectIndex).toBeGreaterThan(pvcIndex);
        expect(pvcButton).toContain('data-user-id="user-1"');
        expect(pvcButton).toContain('data-service-id="service-1"');
        expect(pvcButton).not.toContain('disabled');
        expect(html).not.toContain(shareUrl);
        const availableArtifactButton = getArtifactButton(html);
        expect(availableArtifactButton).not.toContain('disabled');
        expect(availableArtifactButton).not.toContain('title=');
        expect(availableArtifactButton).not.toContain('aria-label=');
    });

    it('disables TestAgent auto-start independently from Git initialization', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        const initializationPoller = { initialize: vi.fn(async () => undefined) };
        const adminPanel = createPanel({
            adminApiFactory: vi.fn(() => adminApi),
            initializationPoller,
        });

        await adminPanel.open();
        await send(panel, {
            command: 'createContainer',
            user_id: 'user-5',
            giteeMode: 'none',
            disable_testagent_auto_start: true,
        });

        expect(adminApi.createContainer).toHaveBeenCalledWith({
            user_id: 'user-5',
            type: 'testagent_cloud',
            skip_git: false,
            enable_testagent_auto_start: false,
            cpu: 2,
            memory: 4,
            cpu_r: 1,
            memory_r: 2,
        });
        expect(initializationPoller.initialize).toHaveBeenCalledOnce();
    });

    it('forwards automation metadata, omits blank inherited fields, and rejects evaluation type creation', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        const initializationPoller = { initialize: vi.fn(async () => undefined) };
        const adminPanel = createPanel({ adminApiFactory: vi.fn(() => adminApi), initializationPoller });

        await adminPanel.open();
        await send(panel, {
            command: 'createContainer',
            user_id: 'user-5',
            type: 'autotest_cloud',
            giteeMode: 'from',
            from: 'source-service-1',
            skip_git: true,
            image: 'registry.test:5000/autotest/default:v1',
            imageOverride: false,
            auto_test_id: ' auto-17 ',
            source_business_id: '   ',
            task_type: '0',
        });

        expect(adminApi.createContainer).toHaveBeenNthCalledWith(1, {
            user_id: 'user-5',
            type: 'autotest_cloud',
            skip_git: true,
            from: 'source-service-1',
            auto_test_id: 'auto-17',
            task_type: 0,
            cpu: 2,
            memory: 4,
            cpu_r: 1,
            memory_r: 2,
        });
        expect(initializationPoller.initialize).not.toHaveBeenCalled();

        await send(panel, {
            command: 'createContainer',
            user_id: 'user-6',
            type: 'evaluation_cloud',
            giteeMode: 'none',
            image: 'registry.test:5000/evaluation/custom:v2',
            imageOverride: true,
            auto_test_id: 'must-not-be-sent',
            source_business_id: 'must-not-be-sent',
            task_type: 'not-an-integer',
        });

        expect(adminApi.createContainer).toHaveBeenCalledOnce();
        expect(vscode.window.showErrorMessage).toHaveBeenCalledWith('请选择容器类型');

        await send(panel, {
            command: 'setDefaultImage',
            fullName: 'registry.test:5000/evaluation/default:v1',
            type: 'evaluation_cloud',
        });
        await send(panel, { command: 'unsetDefaultImage', type: 'evaluation_cloud' });

        expect(adminApi.setDefaultImage).not.toHaveBeenCalled();
        expect(adminApi.unsetDefaultImage).not.toHaveBeenCalled();
    });

    it('rejects non-integer automation task types before calling the service', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        const adminPanel = createPanel({ adminApiFactory: vi.fn(() => adminApi) });

        await adminPanel.open();
        await send(panel, {
            command: 'createContainer',
            user_id: 'user-5',
            type: 'autotest_cloud',
            giteeMode: 'none',
            task_type: '1.5',
        });

        expect(adminApi.createContainer).not.toHaveBeenCalled();
        expect(vscode.window.showErrorMessage).toHaveBeenCalledWith('Task Type 必须是整数');
    });

    it('shows source-task metadata conflicts without changing the submitted values', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        adminApi.createContainer = vi.fn(async () => {
            throw new RestClientError(
                'http',
                'automation_metadata_conflict',
                '自动化任务字段与来源服务不一致',
                409,
                undefined,
                { method: 'POST', path: '/admin/containers' },
            );
        });
        const adminPanel = createPanel({ adminApiFactory: vi.fn(() => adminApi) });

        await adminPanel.open();
        await send(panel, {
            command: 'createContainer',
            user_id: 'user-5',
            type: 'autotest_cloud',
            giteeMode: 'from',
            from: 'source-service-1',
            auto_test_id: 'conflicting-value',
            task_type: '2',
        });

        expect(adminApi.createContainer).toHaveBeenCalledWith({
            user_id: 'user-5',
            type: 'autotest_cloud',
            skip_git: false,
            from: 'source-service-1',
            auto_test_id: 'conflicting-value',
            task_type: 2,
            cpu: 2,
            memory: 4,
            cpu_r: 1,
            memory_r: 2,
        });
        expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(
            expect.stringContaining('后端拒绝了源服务的创建请求。'),
            '复制',
        );
        expect(vscode.window.showErrorMessage.mock.calls[0]?.[0]).toContain('自动化任务字段与来源服务不一致');

        await send(panel, {
            command: 'createContainer',
            user_id: 'user-6',
            type: 'autotest_cloud',
            giteeMode: 'replace',
            replace: 'target-service-1',
            skip_git: true,
            source_business_id: 'conflicting-business',
        });

        expect(adminApi.createContainer).toHaveBeenNthCalledWith(2, {
            user_id: 'user-6',
            type: 'autotest_cloud',
            skip_git: false,
            replace: 'target-service-1',
            source_business_id: 'conflicting-business',
            cpu: 2,
            memory: 4,
            cpu_r: 1,
            memory_r: 2,
        });
        expect(vscode.window.showErrorMessage).toHaveBeenNthCalledWith(
            2,
            expect.stringContaining('后端拒绝了替换目标的创建请求。'),
            '复制',
        );
    });

    it('passes source service IDs and images to the backend and displays its error unchanged', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        const upstreamError = new RestClientError(
            'http',
            'source_not_found',
            '来源服务不存在',
            404,
            undefined,
            { method: 'POST', path: '/admin/containers' },
        );
        adminApi.createContainer = vi.fn(async () => { throw upstreamError; });
        const initializationPoller = { initialize: vi.fn(async () => undefined) };
        const adminPanel = createPanel({ adminApiFactory: vi.fn(() => adminApi), initializationPoller });

        await adminPanel.open();
        await send(panel, {
            command: 'createContainer',
            user_id: 'user-5',
            giteeMode: 'from',
            from: 'not-a-valid-service-id',
            gitee_full_url: 'not a repository url',
            gitee_user: 'stale-user',
            gitee_repository: 'stale-repository',
            gitee_url: 'https://stale.example',
            gitee_branch: 'stale-branch',
            image: 'registry.test:5000/testagent/unverified:v1',
            authorize_general_account: true,
        });

        expect(adminApi.createContainer).toHaveBeenCalledWith({
            user_id: 'user-5',
            type: 'testagent_cloud',
            skip_git: false,
            from: 'not-a-valid-service-id',
            image: 'registry.test:5000/testagent/unverified:v1',
            cpu: 2,
            memory: 4,
            cpu_r: 1,
            memory_r: 2,
        });
        expect(initializationPoller.initialize).not.toHaveBeenCalled();
        expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(expect.stringContaining('来源服务不存在'), '复制');
        expect(vscode.window.showErrorMessage.mock.calls[0]?.[0]).toContain('source_not_found');
    });

    it('sends in-place replacement directly, excludes stale Gitee fields, and skips Git initialization polling', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        const initializationPoller = { initialize: vi.fn(async () => undefined) };
        const adminPanel = createPanel({ adminApiFactory: vi.fn(() => adminApi), initializationPoller });
        await adminPanel.open();
        await send(panel, {
            command: 'createContainer',
            user_id: 'user-1',
            giteeMode: 'replace',
            replace: 'service-1',
            skip_git: true,
            from: 'stale-source',
            gitee_full_url: 'not a repository url',
            gitee_user: 'stale-user',
            gitee_repository: 'stale-repository',
            gitee_url: 'https://stale.example',
            gitee_branch: 'stale-branch',
            authorize_general_account: true,
        });

        expect(vscode.window.showWarningMessage).not.toHaveBeenCalled();
        expect(adminApi.createContainer).toHaveBeenCalledWith({
            user_id: 'user-1',
            type: 'testagent_cloud',
            skip_git: false,
            replace: 'service-1',
            cpu: 2,
            memory: 4,
            cpu_r: 1,
            memory_r: 2,
        });
        expect(initializationPoller.initialize).not.toHaveBeenCalled();
    });

    it('renders the selected image filename after choosing an image file', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminPanel = createPanel({
            showOpenDialog: vi.fn(async () => [{ fsPath: 'C:\\tmp\\release.tar.gz' } as never]),
        });

        await adminPanel.open();
        expect(panel.webview.html).toContain('未选择镜像文件');

        await send(panel, { command: 'selectImageFile' });

        expect(panel.webview.html).toContain('release.tar.gz');
        expect(panel.webview.postMessage).toHaveBeenCalledWith({ command: 'imageFileSelected', filename: 'release.tar.gz' });
    });

    it('shows only the empty-list message when a user dataset has no rows', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        vi.mocked(adminApi.listWhitelistUsers).mockResolvedValue([]);
        const adminPanel = createPanel({ adminApiFactory: vi.fn(() => adminApi) });

        await adminPanel.open();
        await send(panel, { command: 'selectTab', tab: 'whitelist' });

        expect(panel.webview.html).toContain('暂无用户');
        expect(panel.webview.html).not.toContain('没有匹配的用户');
    });

    it('rejects incomplete values in the separate Gitee input mode', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        const adminPanel = createPanel({ adminApiFactory: vi.fn(() => adminApi) });

        await adminPanel.open();
        await send(panel, {
            command: 'createContainer',
            user_id: 'user-2',
            giteeMode: 'parts',
            gitee_user: 'alice',
            gitee_repository: 'repo',
        });

        expect(vscode.window.showErrorMessage).toHaveBeenCalledWith('需要完整填写码云用户名、仓库名和网址前缀');
        expect(adminApi.createContainer).not.toHaveBeenCalled();
    });

    it('validates separate Gitee fields and branches before creating a container', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        const adminPanel = createPanel({ adminApiFactory: () => adminApi });

        await adminPanel.open();
        await send(panel, {
            command: 'createContainer', user_id: 'user-2', giteeMode: 'parts',
            gitee_user: 'alice/rejected', gitee_repository: 'repo', gitee_url: 'https://gitee.com',
        });
        await send(panel, {
            command: 'createContainer', user_id: 'user-2', giteeMode: 'parts',
            gitee_user: 'alice', gitee_repository: 'repo', gitee_url: 'https://gitee.com', gitee_branch: 'bad branch',
        });

        expect(adminApi.createContainer).not.toHaveBeenCalled();
        expect(vscode.window.showErrorMessage).toHaveBeenNthCalledWith(1, '码云地址格式无效');
        expect(vscode.window.showErrorMessage).toHaveBeenNthCalledWith(2, '码云分支格式错误，请输入正确的分支名');
    });

    it('does not strip query or fragment data from the full Gitee address', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        const adminPanel = createPanel({ adminApiFactory: () => adminApi });

        await adminPanel.open();
        await send(panel, {
            command: 'createContainer', user_id: 'user-2', giteeMode: 'full',
            gitee_full_url: 'https://gitee.com/alice/repo?tab=readme',
        });

        expect(adminApi.createContainer).not.toHaveBeenCalled();
        expect(vscode.window.showErrorMessage).toHaveBeenCalledWith('码云地址格式无效');
    });

    it('renders a page error when the current user ID is unavailable', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const userApiFactory = vi.fn(() => createUserApi(true));
        const adminApiFactory = vi.fn(() => createAdminApi());
        const adminPanel = createPanel({
            userIdProvider: { getCurrentUserId: vi.fn(async () => '') },
            userApiFactory,
            adminApiFactory,
        });

        await adminPanel.open();

        expect(panel.webview.html).toContain('管理员页面加载失败');
        expect(panel.webview.html).toContain('未获取到当前用户 ID');
        expect(userApiFactory).not.toHaveBeenCalled();
        expect(adminApiFactory).not.toHaveBeenCalled();
    });

    it('refreshes on the configured status interval and stops after disposal', async () => {
        vi.useFakeTimers();
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        const getSettings = vi.fn(() => ({
            backendApiUrl: 'https://api.example.test',
            userName: 'root',
            skipKnownHostsCheck: true,
            historyLimit: 5,
            statusSyncInterval: 1,
            debug: false,
            disableClientValidation: true,
        }));
        const adminPanel = createPanel({ getSettings, adminApiFactory: vi.fn(() => adminApi) });

        await adminPanel.open();
        panel.fireMessage({ command: 'ready' });
        await Promise.resolve();
        await Promise.resolve();
        const requestsBeforeTimer = vi.mocked(adminApi.listContainers).mock.calls.length;
        const htmlBeforeTimer = panel.webview.html;
        vi.mocked(adminApi.getDefaultImage).mockResolvedValueOnce({ full_name: null });
        await vi.advanceTimersByTimeAsync(1000);
        const requestsAfterTimer = vi.mocked(adminApi.listContainers).mock.calls.length;
        expect(panel.webview.html).toBe(htmlBeforeTimer);
        expect(panel.webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({
            command: 'adminUpdate',
            html: expect.stringContaining('class="stat-card default-banner overview-card danger"'),
        }));
        adminPanel.dispose();
        await vi.advanceTimersByTimeAsync(2000);

        expect(getSettings).toHaveBeenCalled();
        expect(requestsAfterTimer).toBeGreaterThan(requestsBeforeTimer);
        expect(vi.mocked(adminApi.listContainers).mock.calls.length).toBe(requestsAfterTimer);
    });

    it('sends only changed container records and changed overview data after refresh', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        const first = { ...sampleContainer(), api_token: 'private-token' };
        const second = { ...sampleContainer(), service_id: 'service-2', container_id: 'container-2' };
        vi.mocked(adminApi.listContainers).mockResolvedValue({ containers: [first, second] });
        const adminPanel = createPanel({ adminApiFactory: vi.fn(() => adminApi) });

        await adminPanel.open();
        await send(panel, { command: 'selectTab', tab: 'containers' });
        await send(panel, { command: 'ready' });
        expect(panel.webview.html).not.toContain('private-token');
        panel.webview.postMessage.mockClear();
        vi.mocked(adminApi.listContainers).mockResolvedValue({ containers: [{ ...first, status: 'stopped' }, second] });
        vi.mocked(adminApi.getState).mockResolvedValue({
            container_count: 2,
            whitelist_container_count: 1,
            admin_container_count: 0,
            whitelist_count: 1,
            admin_count: 1,
        });

        await send(panel, { command: 'refresh' });
        const messages = (panel.webview.postMessage.mock.calls as unknown as Array<[Record<string, unknown>]>).map(([message]) => message);
        const patch = messages.find(message => message.command === 'containersPatch');
        expect(patch).toMatchObject({ removed: [], order: ['service-1', 'service-2'] });
        expect(patch?.upsert).toHaveLength(1);
        expect(patch?.upsert).toEqual([expect.not.objectContaining({ html: expect.anything() })]);
        expect(JSON.stringify(patch)).not.toContain('private-token');
        expect(messages.find(message => message.command === 'adminChromeUpdate')).toMatchObject({
            selectors: ['.service-stats', '.people-stats'],
            html: expect.not.stringContaining('data-form="createContainer"'),
        });
        expect(messages.some(message => message.command === 'adminUpdate')).toBe(false);

        panel.webview.postMessage.mockClear();
        await send(panel, { command: 'refresh' });
        expect(panel.webview.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ command: 'containersPatch' }));
        expect(panel.webview.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ command: 'adminChromeUpdate' }));

        panel.webview.postMessage.mockClear();
        vi.mocked(adminApi.listContainers).mockResolvedValue({ containers: [] });
        await send(panel, { command: 'refresh' });
        expect(panel.webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({
            command: 'containersPatch', upsert: [], removed: ['service-1', 'service-2'], order: [],
        }));
    });

    it('renders only requested existing container cards without exposing tokens', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        vi.mocked(adminApi.listContainers).mockResolvedValue({
            containers: [
                { ...sampleContainer(), api_token: 'private-token' },
                { ...sampleContainer(), service_id: 'service-2', container_id: 'container-2' },
            ],
        });
        const adminPanel = createPanel({ adminApiFactory: vi.fn(() => adminApi) });
        await adminPanel.open();
        await send(panel, { command: 'selectTab', tab: 'containers' });
        await send(panel, { command: 'ready' });
        panel.webview.postMessage.mockClear();

        await send(panel, { command: 'containerCards', ids: ['service-1', 'missing'], requestId: 'page-1' });
        const messages = (panel.webview.postMessage.mock.calls as unknown as Array<[Record<string, unknown>]>).map(([message]) => message);
        expect(messages).toHaveLength(1);
        expect(messages[0]).toMatchObject({ command: 'containerCards', requestId: 'page-1', records: [expect.objectContaining({ id: 'service-1' })] });
        expect(JSON.stringify(messages)).not.toContain('private-token');
        panel.webview.postMessage.mockClear();
        await send(panel, { command: 'containerCards', ids: Array.from({ length: 51 }, () => 'service-1'), requestId: 'oversized' });
        expect(panel.webview.postMessage).not.toHaveBeenCalled();
    });

    it('serves page card requests without waiting for a long-running administrator action', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        let finish: (() => void) | undefined;
        vi.mocked(adminApi.startContainer).mockImplementation(() => new Promise(resolve => { finish = resolve; }));
        const adminPanel = createPanel({ adminApiFactory: vi.fn(() => adminApi) });
        await adminPanel.open();
        await send(panel, { command: 'selectTab', tab: 'containers' });
        await send(panel, { command: 'ready' });
        panel.fireMessage({ command: 'containerAction', serviceId: 'service-1', action: 'start' });
        await vi.waitFor(() => expect(finish).toBeDefined());
        panel.webview.postMessage.mockClear();

        try {
            await send(panel, { command: 'containerCards', ids: ['service-1'], requestId: 'during-action' });
            expect(panel.webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({
                command: 'containerCards', requestId: 'during-action', records: [expect.objectContaining({ id: 'service-1' })],
            }));
        } finally {
            finish?.();
            await flushMessages();
        }
    });

    it('replays a PVC operation result that arrives before the Webview is ready', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        const session = { frameUrl: 'http://127.0.0.1:39123/ticket/ticket-value', dispose: vi.fn() };
        const bridge = { createSession: vi.fn(async () => session), dispose: vi.fn() };
        const adminPanel = createPanel({ adminApiFactory: vi.fn(() => adminApi), fileBrowserBridge: bridge });

        await adminPanel.open();
        panel.webview.postMessage.mockClear();
        await send(panel, { command: 'openContainerVolume', userId: 'user-1', serviceId: 'service-1', requestId: 'pvc-request-1' });

        expect(panel.webview.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ command: 'operationComplete' }));
        await send(panel, { command: 'ready' });

        expect(panel.webview.postMessage).toHaveBeenCalledWith({
            command: 'operationComplete', action: 'openContainerVolume', requestId: 'pvc-request-1', succeeded: true,
        });
    });

    it('defers a pending container refresh while a select is open and sends the latest patch on close', async () => {
        vi.useFakeTimers();
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        const adminPanel = createPanel({
            getSettings: () => ({
                backendApiUrl: 'https://api.example.test', userName: 'root', skipKnownHostsCheck: true,
                historyLimit: 5, statusSyncInterval: 1, debug: false, disableClientValidation: true,
            }),
            adminApiFactory: vi.fn(() => adminApi),
        });
        await adminPanel.open();
        panel.fireMessage({ command: 'selectTab', tab: 'containers' });
        await vi.advanceTimersByTimeAsync(0);
        panel.fireMessage({ command: 'ready' });
        await vi.advanceTimersByTimeAsync(0);
        panel.webview.postMessage.mockClear();

        let resolveContainers: ((value: Awaited<ReturnType<AdminRestApi['listContainers']>>) => void) | undefined;
        vi.mocked(adminApi.listContainers).mockImplementationOnce(() => new Promise(resolve => { resolveContainers = resolve; }));
        await vi.advanceTimersByTimeAsync(1000);
        expect(resolveContainers).toBeDefined();
        panel.fireMessage({ command: 'setSelectOpen', open: true });
        await vi.advanceTimersByTimeAsync(0);
        resolveContainers?.({ containers: [{ ...sampleContainer(), status: 'stopped' }] });
        await vi.advanceTimersByTimeAsync(0);
        expect(panel.webview.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ command: 'containersPatch' }));

        panel.fireMessage({ command: 'setSelectOpen', open: false });
        await vi.advanceTimersByTimeAsync(0);
        expect(panel.webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({
            command: 'containersPatch',
            upsert: [expect.objectContaining({ id: 'service-1' })],
        }));
    });

    it('pauses automatic administrator refresh while the volume page is open', async () => {
        vi.useFakeTimers();
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        const getSettings = vi.fn(() => ({
            backendApiUrl: 'https://api.example.test',
            userName: 'root',
            skipKnownHostsCheck: true,
            historyLimit: 5,
            statusSyncInterval: 1,
            debug: false,
            disableClientValidation: true,
        }));
        const adminPanel = createPanel({ getSettings, adminApiFactory: vi.fn(() => adminApi) });

        await adminPanel.open();
        panel.fireMessage({ command: 'selectTab', tab: 'volume' });
        await vi.advanceTimersByTimeAsync(0);
        await Promise.resolve();
        await Promise.resolve();
        const containerRequests = vi.mocked(adminApi.listContainers).mock.calls.length;
        const volumeRequests = vi.mocked(adminApi.getVolumeStatus).mock.calls.length;
        const html = panel.webview.html;
        await vi.advanceTimersByTimeAsync(3000);

        expect(vi.mocked(adminApi.listContainers).mock.calls.length).toBe(containerRequests);
        expect(vi.mocked(adminApi.getVolumeStatus).mock.calls.length).toBe(volumeRequests);
        expect(panel.webview.html).toBe(html);
        adminPanel.dispose();
        vi.useRealTimers();
    });

    it('pauses automatic refresh while the log modal is open and resumes after it closes', async () => {
        vi.useFakeTimers();
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        const adminPanel = createPanel({
            getSettings: () => ({
                backendApiUrl: 'https://api.example.test',
                userName: 'root',
                skipKnownHostsCheck: true,
                historyLimit: 5,
                statusSyncInterval: 1,
                debug: false,
                disableClientValidation: true,
            }),
            adminApiFactory: vi.fn(() => adminApi),
        });

        await adminPanel.open();
        const requestsBeforePause = vi.mocked(adminApi.listContainers).mock.calls.length;
        const htmlBeforePause = panel.webview.html;
        panel.fireMessage({ command: 'setLogOpen', open: true });
        await Promise.resolve();
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(2000);

        expect(vi.mocked(adminApi.listContainers).mock.calls.length).toBe(requestsBeforePause);
        expect(panel.webview.html).toBe(htmlBeforePause);

        panel.fireMessage({ command: 'setLogOpen', open: false });
        await Promise.resolve();
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(1000);

        expect(vi.mocked(adminApi.listContainers).mock.calls.length).toBeGreaterThan(requestsBeforePause);
    });

    it('pauses automatic refresh while a custom select is open and resumes after it closes', async () => {
        vi.useFakeTimers();
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        const adminPanel = createPanel({
            getSettings: () => ({
                backendApiUrl: 'https://api.example.test',
                userName: 'root',
                skipKnownHostsCheck: true,
                historyLimit: 5,
                statusSyncInterval: 1,
                debug: false,
                disableClientValidation: true,
            }),
            adminApiFactory: vi.fn(() => adminApi),
        });

        await adminPanel.open();
        const requestsBeforePause = vi.mocked(adminApi.listContainers).mock.calls.length;
        const htmlBeforePause = panel.webview.html;
        panel.fireMessage({ command: 'setSelectOpen', open: true });
        await Promise.resolve();
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(2000);

        expect(vi.mocked(adminApi.listContainers).mock.calls.length).toBe(requestsBeforePause);
        expect(panel.webview.html).toBe(htmlBeforePause);

        panel.fireMessage({ command: 'setSelectOpen', open: false });
        await Promise.resolve();
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(1000);

        expect(vi.mocked(adminApi.listContainers).mock.calls.length).toBeGreaterThan(requestsBeforePause);
    });

    it('routes image, container, limit, whitelist, and administrator operations through the checked API', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        const userApi = createUserApi(true);
        const adminPanel = createPanel({
            userApiFactory: vi.fn(() => userApi),
            adminApiFactory: vi.fn(() => adminApi),
            showOpenDialog: vi.fn(async () => [{ fsPath: 'C:\\tmp\\release.tar.gz' } as never]),
        });
        vscode.window.showWarningMessage.mockImplementation(async (_message, _options, ...items) => items[0]);

        await adminPanel.open();
        await send(panel, { command: 'getContainerLog', serviceId: 'service-1' });
        await send(panel, { command: 'deleteOrphanContainers', orphanContainerIds: 'orphan-container-1,orphan-container-2' });
        await send(panel, { command: 'uploadImage', registry: 'registry.test:5000', namespace: 'testagent', autoPush: false });
        await send(panel, { command: 'uploadImage', registry: 'registry.test:5000', namespace: 'testagent', autoPush: true });
        await send(panel, { command: 'pushImage', fullName: 'registry.test:5000/testagent/app:v1' });
        await send(panel, { command: 'setDefaultImage', fullName: 'registry.test:5000/testagent/app:v1', type: 'testagent_cloud' });
        await send(panel, { command: 'unsetDefaultImage', type: 'testagent_cloud' });
        await send(panel, { command: 'deleteImage', fullName: 'registry.test:5000/testagent/app:v1', alsoRegistry: false });
        await send(panel, { command: 'deleteImage', fullName: 'registry.test:5000/testagent/registry-sync:v2', alsoRegistry: true });
        await send(panel, {
            command: 'createContainer',
            user_id: 'user-2',
            giteeMode: 'parts',
            gitee_user: 'alice',
            gitee_repository: 'repo',
            gitee_branch: 'main',
            gitee_url: 'https://gitee.com',
            image: 'registry.test:5000/testagent/app:v1',
            authorize_general_account: true,
            expiration_hours: '2',
            cpu: '1.5',
            memory: '2',
        });
        await send(panel, {
            command: 'createContainer',
            user_id: 'user-4',
            giteeMode: 'full',
            gitee_full_url: 'https://gitee.com/alice/repo',
        });
        await send(panel, { command: 'setLimit', container_limit: '4', cpu_r: '2', cpu: '2', memory_r: '4', memory: '4' });
        await send(panel, { command: 'containerAction', serviceId: 'service-1', action: 'start' });
        await send(panel, { command: 'containerAction', serviceId: 'service-1', action: 'expiration', expirationHours: '3' });
        await send(panel, { command: 'containerAction', serviceId: 'service-1', action: 'restore', expirationHours: '5' });
        await send(panel, { command: 'containerAction', serviceId: 'service-1', action: 'delete' });
        await send(panel, { command: 'containerAction', serviceId: 'service-1', action: 'permanent-delete' });
        await send(panel, { command: 'addWhitelistUser', user_id: 'user-3' });
        await send(panel, { command: 'deleteWhitelistUser', userId: 'user-3' });
        await send(panel, { command: 'addAdminUser', user_id: 'admin-2' });
        await send(panel, { command: 'deleteAdminUser', userId: 'admin-2' });

        expect(adminApi.uploadImage).toHaveBeenCalledWith(expect.objectContaining({
            filePath: 'C:\\tmp\\release.tar.gz',
            filename: 'release.tar.gz',
            registry: 'registry.test:5000',
            namespace: 'testagent',
            auto_push: false,
        }));
        expect(adminApi.uploadImage).toHaveBeenCalledWith(expect.objectContaining({
            auto_push: true,
        }));
        expect(adminApi.getContainerLog).toHaveBeenCalledWith('service-1');
        expect(adminApi.deleteOrphanContainers).toHaveBeenCalledWith({ container_ids: ['orphan-container-1', 'orphan-container-2'] });
        expect(adminApi.pushImage).toHaveBeenCalledWith({ full_name: 'registry.test:5000/testagent/app:v1' });
        expect(adminApi.setDefaultImage).toHaveBeenCalledWith({
            full_name: 'registry.test:5000/testagent/app:v1',
            type: 'testagent_cloud',
        });
        expect(adminApi.unsetDefaultImage).toHaveBeenCalledOnce();
        expect(adminApi.deleteImage).toHaveBeenCalledWith({
            full_name: 'registry.test:5000/testagent/app:v1',
            also_registry: false,
        });
        expect(adminApi.deleteImage).toHaveBeenCalledWith({
            full_name: 'registry.test:5000/testagent/registry-sync:v2',
            also_registry: true,
        });
        expect(adminApi.createContainer).toHaveBeenCalledWith({
            user_id: 'user-2',
            type: 'testagent_cloud',
            skip_git: false,
            gitee_user: 'alice',
            gitee_repository: 'repo',
            gitee_branch: 'main',
            gitee_url: 'https://gitee.com',
            image: 'registry.test:5000/testagent/app:v1',
            authorize_general_account: true,
            expiration_hours: 2,
            cpu: 1.5,
            memory: 2,
            cpu_r: 1,
            memory_r: 2,
        });
        expect(adminApi.createContainer).toHaveBeenLastCalledWith({
            user_id: 'user-4',
            type: 'testagent_cloud',
            skip_git: false,
            gitee_user: 'alice',
            gitee_repository: 'repo',
            gitee_url: 'https://gitee.com',
            authorize_general_account: false,
            cpu: 2,
            memory: 4,
            cpu_r: 1,
            memory_r: 2,
        });
        expect(adminApi.setContainerLimit).toHaveBeenCalledWith({
            container_limit: 4,
            cpu: 2,
            memory: 4,
            cpu_r: 2,
            memory_r: 4,
            delete_failed_container: true,
        });
        expect(adminApi.startContainer).toHaveBeenCalledWith('service-1');
        expect(adminApi.setExpiration).toHaveBeenCalledWith('service-1', { expiration_hours: 27 });
        expect(adminApi.restoreContainer).toHaveBeenCalledWith('service-1', { expiration_hours: 5 });
        expect(adminApi.deleteContainer).toHaveBeenCalledWith('service-1');
        expect(adminApi.permanentDeleteContainer).toHaveBeenCalledWith('service-1');
        expect(adminApi.addWhitelistUser).toHaveBeenCalledWith({ user_id: 'user-3' });
        expect(adminApi.deleteWhitelistUser).toHaveBeenCalledWith({ user_id: 'user-3' });
        expect(adminApi.addAdminUser).toHaveBeenCalledWith({ user_id: 'admin-2' });
        expect(adminApi.deleteAdminUser).toHaveBeenCalledWith({ user_id: 'admin-2' });
        expect(userApi.checkAdmin).toHaveBeenCalledTimes(42);
    });

    describe('batchAddWhitelistUsers', () => {
        const command = 'batchAddWhitelistUsers';
        let folder: string;

        beforeEach(async () => {
            folder = await mkdtemp(join(tmpdir(), 'admin-whitelist-'));
        });

        afterEach(async () => {
            await rm(folder, { recursive: true, force: true });
        });

        async function setup(contents: string) {
            const fsPath = join(folder, 'import.TxT');
            await writeFile(fsPath, contents);
            const panel = createWebviewPanel();
            vscode.window.createWebviewPanel.mockReturnValue(panel as never);
            vscode.window.showOpenDialog.mockResolvedValue([{ scheme: 'file', fsPath }]);
            vscode.window.showWarningMessage.mockResolvedValue('确认添加');
            const api = createAdminApi();
            const userApi = createUserApi(true);
            const userIdProvider = { getCurrentUserId: vi.fn(async () => 'admin-1') };
            const host = createPanel({ userIdProvider, userApiFactory: () => userApi, adminApiFactory: () => api });
            await host.open();
            await send(panel, { command: 'selectTab', tab: 'whitelist' });
            const start = () => panel.fireMessage({ command, requestId: 'batch', user_id: 'ignore', filePath: 'forged.csv' });
            const finish = () => vi.waitFor(() => {
                expect(panel.webview.postMessage).toHaveBeenCalledWith({ command: 'operationComplete', action: command, requestId: 'batch' });
            }, { interval: 5 });
            return { panel, api, userApi, userIdProvider, start, finish, fsPath };
        }

        it('confirms only the first five pending IDs, submits the entire snapshot once and refreshes once', async () => {
            const { api, start, finish, fsPath } = await setup('a,1\nb,2\nc,0\na\nd;5\nuser-3\ne\nf,9\ng');
            // user-3 was removed and b added since the panel was loaded.
            vi.mocked(api.listWhitelistUsers).mockResolvedValue([{ user_id: 'b', container_limit: 8 }]);
            vscode.window.showWarningMessage.mockImplementationOnce(async () => {
                await writeFile(fsPath, 'replacement,12');
                return '确认添加';
            });
            start();
            await finish();

            expect(vscode.window.showOpenDialog).toHaveBeenCalledWith(expect.objectContaining({
                title: '请选择白名单批量用户名单',
                openLabel: '选择',
                canSelectFiles: true, canSelectFolders: false, canSelectMany: false,
                filters: { '白名单批量用户名单': ['txt', 'csv'] },
            }));
            expect(vscode.window.showWarningMessage).toHaveBeenCalledExactlyOnceWith('即将添加 c、a、d、user-3、e 等至白名单中。', { modal: true }, '确认添加');
            expect(vi.mocked(api.addWhitelistUser).mock.calls).toEqual([
                [{ user_id: 'c', container_limit: 0 }], [{ user_id: 'a' }], [{ user_id: 'd', container_limit: 5 }],
                [{ user_id: 'user-3' }], [{ user_id: 'e' }], [{ user_id: 'f', container_limit: 9 }], [{ user_id: 'g' }],
            ]);
            expect(api.setWhitelistUserLimit).not.toHaveBeenCalled();
            expect(api.deleteWhitelistUser).not.toHaveBeenCalled();
            expect(api.listWhitelistUsers).toHaveBeenCalledTimes(3);
            expect(api.listContainers).toHaveBeenCalledTimes(2);
            expect(vscode.window.showInformationMessage).toHaveBeenCalledWith('白名单批量添加完成，成功添加 7 位用户。');
        });

        it.each(['a', 'a\nb\nc\nd\ne'])('does not append 等 for at most five IDs and honors dismissal: %s', async input => {
            const { api, start, finish } = await setup(input);
            vscode.window.showWarningMessage.mockResolvedValueOnce(undefined);
            start();
            await finish();
            expect(vscode.window.showWarningMessage).toHaveBeenCalledExactlyOnceWith(`即将添加 ${input.split('\n').join('、')} 至白名单中。`, { modal: true }, '确认添加');
            expect(api.addWhitelistUser).not.toHaveBeenCalled();
            expect(api.listContainers).toHaveBeenCalledOnce();
        });

        it('does nothing when the picker is cancelled, even with a path in the message', async () => {
            const { api, start, finish } = await setup('a,5');
            vscode.window.showOpenDialog.mockResolvedValueOnce(undefined);
            start();
            await finish();
            expect(api.listWhitelistUsers).toHaveBeenCalledOnce();
            expect(api.addWhitelistUser).not.toHaveBeenCalled();
            expect(vscode.window.showWarningMessage).not.toHaveBeenCalled();
            expect(vscode.window.showErrorMessage).not.toHaveBeenCalled();
        });

        it('rejects non-local picker URIs instead of treating their paths as local files', async () => {
            const { api, start, finish, fsPath } = await setup('a');
            vscode.window.showOpenDialog.mockResolvedValueOnce([{ scheme: 'vscode-remote', fsPath }]);
            start();
            await finish();
            expect(vscode.window.showErrorMessage).toHaveBeenCalledWith('请选择批量用户名单');
            expect(api.listWhitelistUsers).toHaveBeenCalledOnce();
            expect(api.addWhitelistUser).not.toHaveBeenCalled();
        });

        it('does not start writing after the panel is closed during confirmation', async () => {
            const { panel, api, start } = await setup('a');
            vscode.window.showWarningMessage.mockImplementationOnce(async () => {
                panel.dispose();
                return '确认添加';
            });
            start();
            await vi.waitFor(() => expect(panel.dispose).toHaveBeenCalledOnce(), { interval: 5 });
            await flushMessages();
            expect(api.addWhitelistUser).not.toHaveBeenCalled();
            expect(vscode.window.withProgress).not.toHaveBeenCalled();
        });

        it('reports the completed write separately if the final refresh fails', async () => {
            const { api, panel, start, finish } = await setup('a');
            vi.mocked(api.listWhitelistUsers).mockResolvedValueOnce([]).mockRejectedValueOnce(new Error('refresh unavailable'));
            start();
            await finish();
            expect(api.addWhitelistUser).toHaveBeenCalledOnce();
            expect(vscode.window.showInformationMessage).toHaveBeenCalledWith('白名单批量添加完成，成功添加 1 位用户。');
            expect(panel.webview.html).toContain('refresh unavailable');
        });

        it('skips all existing IDs, including the last overwritten quota, before confirming', async () => {
            const { api, start, finish } = await setup('user-3,2\n user-3 ; 0');
            start();
            await finish();
            expect(vscode.window.showWarningMessage).not.toHaveBeenCalled();
            expect(vscode.window.showInformationMessage).toHaveBeenCalledWith('文件中的用户均已在白名单中，无需添加。');
            expect(api.addWhitelistUser).not.toHaveBeenCalled();
            expect(api.setWhitelistUserLimit).not.toHaveBeenCalled();
        });

        it('rejects the entire file before confirmation for an invalid final row', async () => {
            const { api, start, finish } = await setup('valid,3\na,2\na,-1');
            start();
            await finish();
            expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(expect.stringContaining('第 3 行'));
            expect(vscode.window.showWarningMessage).not.toHaveBeenCalled();
            expect(api.addWhitelistUser).not.toHaveBeenCalled();
        });

        it('does not fall back to the cached whitelist when lookup fails', async () => {
            const { api, start, finish } = await setup('a');
            vi.mocked(api.listWhitelistUsers).mockRejectedValueOnce(new Error('offline'));
            start();
            await finish();
            expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(expect.stringContaining('获取现有白名单用户失败'));
            expect(vscode.window.showWarningMessage).not.toHaveBeenCalled();
            expect(api.addWhitelistUser).not.toHaveBeenCalled();
        });

        it('requires administrator access before opening the local picker', async () => {
            const { api, userApi, start, finish } = await setup('a');
            vi.mocked(userApi.checkAdmin).mockResolvedValueOnce({ admin: false, limit: 'user' });
            start();
            await finish();
            expect(vscode.window.showOpenDialog).not.toHaveBeenCalled();
            expect(api.listWhitelistUsers).toHaveBeenCalledOnce();
            expect(api.addWhitelistUser).not.toHaveBeenCalled();
        });

        it.each(['revoked', 'changed'])('checks the same operator after confirmation: %s', async change => {
            const { api, userApi, userIdProvider, start, finish } = await setup('a');
            vscode.window.showWarningMessage.mockImplementationOnce(async () => {
                if (change === 'revoked') {
                    vi.mocked(userApi.checkAdmin).mockResolvedValueOnce({ admin: false, limit: 'user' });
                } else {
                    userIdProvider.getCurrentUserId.mockResolvedValue('other-admin');
                }
                return '确认添加';
            });
            start();
            await finish();
            expect(vscode.window.showWarningMessage).toHaveBeenCalledOnce();
            expect(api.addWhitelistUser).not.toHaveBeenCalled();
        });

        it('checks conflicts, continues after per-row failures and summarizes once', async () => {
            const { api, start, finish } = await setup('a\nb\n\nc\nd');
            vi.mocked(api.listWhitelistUsers).mockResolvedValueOnce([]).mockResolvedValue([{ user_id: 'a', container_limit: 9 }]);
            vi.mocked(api.addWhitelistUser)
                .mockRejectedValueOnce(new RestClientError('http', 'conflict', 'duplicate', 409))
                .mockRejectedValueOnce(new RestClientError('http', 'conflict', 'different conflict', 409))
                .mockRejectedValueOnce(new RestClientError('http', 'invalid', 'invalid id', 400));
            start();
            await finish();
            expect(api.addWhitelistUser).toHaveBeenCalledTimes(4);
            expect(api.listContainers).toHaveBeenCalledTimes(2);
            expect(vscode.window.showWarningMessage).toHaveBeenCalledTimes(2);
            expect(vscode.window.showWarningMessage).toHaveBeenLastCalledWith(expect.stringContaining('成功 1 位，跳过 1 位，失败 2 位'));
            expect(vscode.window.showWarningMessage).toHaveBeenLastCalledWith(expect.stringContaining('第 4 行，c：invalid id'));
        });

        it.each([
            [new RestClientError('network', REST_ERROR_CODES.TIMEOUT, 'timeout'), '结果待核实 1 位'],
            [new RestClientError('http', 'server', 'failed', 500), '结果待核实 1 位'],
            [new RestClientError('http', 'forbidden', 'forbidden', 403), '失败 1 位'],
        ] as const)('stops without retrying on %s', async (error, detail) => {
            const { api, start, finish } = await setup('a\nb\nc');
            vi.mocked(api.addWhitelistUser).mockResolvedValueOnce({ user_id: 'a', container_limit: 3 }).mockRejectedValueOnce(error);
            start();
            await finish();
            expect(api.addWhitelistUser).toHaveBeenCalledTimes(2);
            expect(api.listContainers).toHaveBeenCalledTimes(2);
            expect(vscode.window.showWarningMessage).toHaveBeenLastCalledWith(expect.stringContaining(detail));
            expect(vscode.window.showWarningMessage).toHaveBeenLastCalledWith(expect.stringContaining('未执行 1 位'));
        });

        it('tracks cancellable progress, finishes the in-flight request and skips the rest', async () => {
            const { api, start, finish } = await setup('a\nb\nc');
            const token = { isCancellationRequested: false, onCancellationRequested: vi.fn() };
            const report = vi.fn();
            vscode.window.withProgress.mockImplementationOnce((_, task) => task({ report }, token));
            vi.mocked(api.addWhitelistUser).mockImplementationOnce(async request => {
                token.isCancellationRequested = true;
                return { user_id: request.user_id, container_limit: 3 };
            });
            start();
            await finish();
            expect(report).toHaveBeenCalledWith({ message: '(1/3)' });
            expect(api.addWhitelistUser).toHaveBeenCalledOnce();
            expect(vscode.window.showWarningMessage).toHaveBeenLastCalledWith(expect.stringContaining('已取消'));
            expect(vscode.window.showWarningMessage).toHaveBeenLastCalledWith(expect.stringContaining('未执行 2 位'));
        });

        it('keeps processing panel messages but never starts a second import or posts after disposal', async () => {
            const { panel, api, start } = await setup('a\nb');
            let release!: () => void;
            const pending = new Promise<void>(resolve => { release = resolve; });
            vi.mocked(api.addWhitelistUser).mockImplementationOnce(async request => {
                await pending;
                return { user_id: request.user_id, container_limit: 3 };
            });
            start();
            await vi.waitFor(() => expect(api.addWhitelistUser).toHaveBeenCalledOnce(), { interval: 5 });
            await send(panel, { command, requestId: 'duplicate' });
            await send(panel, { command: 'selectTab', tab: 'adminUsers' });
            expect(panel.webview.html).toContain('data-form="adminUser"');
            await send(panel, { command: 'selectTab', tab: 'whitelist' });
            await send(panel, { command: 'ready' });
            expect(panel.webview.postMessage).toHaveBeenCalledWith({ command: 'whitelistImportRunning', requestId: 'batch' });
            expect(vscode.window.showOpenDialog).toHaveBeenCalledOnce();
            panel.dispose();
            release();
            await flushMessages();
            expect(api.addWhitelistUser).toHaveBeenCalledOnce();
            expect(api.listContainers).toHaveBeenCalledOnce();
            expect(vscode.window.showInformationMessage).not.toHaveBeenCalled();
        });
    });

    it('validates whitelist limits and displays the service-returned value after an update', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        let currentLimit = 3;
        adminApi.setWhitelistUserLimit = vi.fn(async request => {
            currentLimit = 7;
            return { user_id: request.user_id, container_limit: currentLimit };
        });
        adminApi.listWhitelistUsers = vi.fn(async () => [{ user_id: 'user-3', container_limit: currentLimit }]);
        const adminPanel = createPanel({ adminApiFactory: vi.fn(() => adminApi) });

        await adminPanel.open();
        await send(panel, { command: 'ready' });
        await send(panel, { command: 'selectTab', tab: 'whitelist' });
        await send(panel, { command: 'addWhitelistUser', user_id: 'user-4', container_limit: '-1' });
        await send(panel, { command: 'addWhitelistUser', user_id: 'user-4', container_limit: '1.5' });
        await send(panel, { command: 'addWhitelistUser', user_id: 'user-4', container_limit: '0' });
        await send(panel, { command: 'setWhitelistUserLimit', userId: 'user-3', container_limit: '-1' });
        await send(panel, { command: 'setWhitelistUserLimit', userId: 'user-3', container_limit: '1.5' });
        await send(panel, { command: 'setWhitelistUserLimit', userId: 'user-3', container_limit: '4' });

        expect(adminApi.addWhitelistUser).toHaveBeenCalledTimes(1);
        expect(adminApi.addWhitelistUser).toHaveBeenCalledWith({ user_id: 'user-4', container_limit: 0 });
        expect(adminApi.setWhitelistUserLimit).toHaveBeenCalledWith({ user_id: 'user-3', container_limit: 4 });
        expect(panel.webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({
            command: 'operationComplete',
            action: 'setWhitelistUserLimit',
            userId: 'user-3',
            containerLimit: 7,
        }));
        expect((adminPanel as unknown as { state: AdminPanelState }).state.whitelistUsers)
            .toEqual([{ user_id: 'user-3', container_limit: 7 }]);
    });

    it('keeps the whitelist list unchanged when updating a quota fails', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        adminApi.setWhitelistUserLimit = vi.fn(async () => { throw new Error('quota update failed'); });
        const adminPanel = createPanel({ adminApiFactory: vi.fn(() => adminApi) });

        await adminPanel.open();
        await send(panel, { command: 'setWhitelistUserLimit', userId: 'user-3', container_limit: '4' });

        expect(adminApi.setWhitelistUserLimit).toHaveBeenCalledWith({ user_id: 'user-3', container_limit: 4 });
        expect(adminApi.listWhitelistUsers).toHaveBeenCalledOnce();
        expect((adminPanel as unknown as { state: AdminPanelState }).state.whitelistUsers)
            .toEqual([{ user_id: 'user-3', container_limit: 3 }]);
    });

    it('rechecks admin access before updating a whitelist quota', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const userApi = createUserApi(true);
        vi.mocked(userApi.checkAdmin)
            .mockResolvedValueOnce({ admin: true, limit: 'none' })
            .mockResolvedValueOnce({ admin: false, limit: 'whitelist' });
        const adminApi = createAdminApi();
        const adminPanel = createPanel({
            userApiFactory: vi.fn(() => userApi),
            adminApiFactory: vi.fn(() => adminApi),
        });

        await adminPanel.open();
        await send(panel, { command: 'setWhitelistUserLimit', userId: 'user-3', container_limit: '4' });

        expect(userApi.checkAdmin).toHaveBeenCalledTimes(2);
        expect(adminApi.setWhitelistUserLimit).not.toHaveBeenCalled();
        expect(panel.webview.html).toContain('无权访问管理员页面');
    });

    it('connects an admin container through the shared SSH config and sidebar connection handler', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        adminApi.listContainers = vi.fn(async () => ({
            containers: [{ ...sampleContainer(), status: 'pending' }],
        }));
        const configDocument = { config: {} as never, originalText: '' };
        const containerConfig = {
            read: vi.fn(async () => configDocument),
            list: vi.fn(() => [{ serviceId: 'existing-service', host: 'alice/repo' }]),
            upsertContainer: vi.fn(),
            write: vi.fn(async () => true),
        };
        const onConnect = vi.fn(async () => true);
        const adminPanel = createPanel({ adminApiFactory: vi.fn(() => adminApi), containerConfig, onConnect });

        await adminPanel.open();
        await send(panel, { command: 'connectContainer', serviceId: 'service-1' });

        expect(containerConfig.upsertContainer).toHaveBeenCalledWith(configDocument.config, {
            serviceId: 'service-1',
            host: 'alice/repo(1)',
            name: 'alice/repo(1)',
            hostName: '10.0.0.1',
            port: 22,
        }, {
            skipKnownHostsCheck: true,
            userName: 'root',
        });
        expect(containerConfig.write).toHaveBeenCalledWith(configDocument);
        expect(onConnect).toHaveBeenCalledWith('alice/repo(1)', 'repo');
    });

    it('rejects a forged admin connection request for business-deleted or processing containers', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        let container = { ...sampleContainer(), status: 'stopped', business_deleted: true };
        adminApi.listContainers = vi.fn(async () => ({
            containers: [container],
        }));
        const onConnect = vi.fn(async () => true);
        const operationRegistry = new ContainerOperationRegistry();
        const adminPanel = createPanel({ adminApiFactory: vi.fn(() => adminApi), onConnect, operationRegistry });

        await adminPanel.open();
        await send(panel, { command: 'connectContainer', serviceId: 'service-1' });

        expect(onConnect).not.toHaveBeenCalled();
        expect(vscode.window.showErrorMessage).toHaveBeenCalledWith('服务 "service-1" 已业务删除，无法连接', '复制');

        container = { ...sampleContainer(), status: 'processing' };
        await send(panel, { command: 'refresh' });
        await send(panel, { command: 'connectContainer', serviceId: 'service-1' });
        expect(vscode.window.showErrorMessage).toHaveBeenLastCalledWith('服务 "service-1" 正在处理中，暂时无法连接', '复制');

        container = { ...sampleContainer(), status: 'running' };
        await send(panel, { command: 'refresh' });
        operationRegistry.begin('service-1', 'stop', 'admin');
        await send(panel, { command: 'connectContainer', serviceId: 'service-1' });

        expect(onConnect).not.toHaveBeenCalled();
        expect(vscode.window.showErrorMessage).toHaveBeenLastCalledWith('服务 "service-1" 正在处理中，暂时无法连接', '复制');
        operationRegistry.dispose();
    });

    it('does not execute or refresh destructive actions when confirmation is dismissed', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        const adminPanel = createPanel({ adminApiFactory: vi.fn(() => adminApi) });
        vscode.window.showWarningMessage.mockResolvedValue(undefined);

        await adminPanel.open();
        const requestsBeforeAction = vi.mocked(adminApi.listContainers).mock.calls.length;

        await send(panel, { command: 'containerAction', serviceId: 'service-1', action: 'delete' });

        expect(adminApi.deleteContainer).not.toHaveBeenCalled();
        expect(vi.mocked(adminApi.listContainers).mock.calls.length).toBe(requestsBeforeAction);
        expect(vscode.window.showWarningMessage).toHaveBeenCalledWith(
            '确定对服务「service-1」执行业务删除吗？',
            { modal: true },
            '业务删除',
        );
    });

    it('rechecks administrator access before each operation', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const userApi = createUserApi(true);
        vi.mocked(userApi.checkAdmin)
            .mockResolvedValueOnce({ admin: true, limit: 'none' })
            .mockResolvedValueOnce({ admin: false, limit: 'user' });
        const adminApi = createAdminApi();
        const onConnect = vi.fn(async () => true);
        const adminPanel = createPanel({
            userApiFactory: vi.fn(() => userApi),
            adminApiFactory: vi.fn(() => adminApi),
            onConnect,
        });

        await adminPanel.open();
        await send(panel, { command: 'connectContainer', serviceId: 'service-1' });

        expect(userApi.checkAdmin).toHaveBeenCalledTimes(2);
        expect(adminApi.startContainer).not.toHaveBeenCalled();
        expect(onConnect).not.toHaveBeenCalled();
        expect(panel.webview.html).toContain('无权访问管理员页面');
    });

    it('releases the panel and can create a fresh singleton after closing', async () => {
        const firstPanel = createWebviewPanel();
        const secondPanel = createWebviewPanel();
        vscode.window.createWebviewPanel
            .mockReturnValueOnce(firstPanel as never)
            .mockReturnValueOnce(secondPanel as never);
        const adminPanel = createPanel();

        await adminPanel.open();
        firstPanel.dispose();
        await adminPanel.open();

        expect(vscode.window.createWebviewPanel).toHaveBeenCalledTimes(2);
        expect(firstPanel.reveal).not.toHaveBeenCalled();
        expect(secondPanel.webview.html).toContain('镜像管理');
    });

    it('ignores a duplicate action request ID while the first request is running', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        let resolveStart: (() => void) | undefined;
        const start = new Promise<void>(resolve => {
            resolveStart = resolve;
        });
        adminApi.startContainer = vi.fn(() => start);
        const adminPanel = createPanel({ adminApiFactory: vi.fn(() => adminApi) });

        await adminPanel.open();
        panel.fireMessage({ command: 'containerAction', serviceId: 'service-1', action: 'start', requestId: 'request-1' });
        panel.fireMessage({ command: 'containerAction', serviceId: 'service-1', action: 'start', requestId: 'request-1' });
        await vi.waitFor(() => expect(adminApi.startContainer).toHaveBeenCalledOnce());

        resolveStart?.();
        await flushMessages();

        expect(adminApi.startContainer).toHaveBeenCalledWith('service-1');
        expect(panel.webview.postMessage).toHaveBeenCalledWith({
            command: 'operationComplete',
            action: 'containerAction',
            requestId: 'request-1',
        });
    });

    it('keeps create completion and refresh pending while allowing deletion during initialization', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        let resolveInitialization: (() => void) | undefined;
        const initialization = new Promise<void>(resolve => {
            resolveInitialization = resolve;
        });
        const initializationPoller = {
            initialize: vi.fn((input: ContainerInitializationInput) => {
                expect(input).not.toHaveProperty('containerId');
                return initialization;
            }),
        };
        const adminPanel = createPanel({
            adminApiFactory: vi.fn(() => adminApi),
            initializationPoller,
        });
        vscode.window.showWarningMessage.mockResolvedValue('业务删除');

        await adminPanel.open();
        await send(panel, {
            command: 'createContainer',
            user_id: 'user-5',
            giteeMode: 'none',
            requestId: 'create-pending',
        });
        await vi.waitFor(() => expect(initializationPoller.initialize).toHaveBeenCalledOnce());
        expect(adminApi.listContainers).toHaveBeenCalledOnce();
        expect(panel.webview.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({
            command: 'operationComplete',
            action: 'createContainer',
            requestId: 'create-pending',
        }));

        await send(panel, { command: 'containerAction', serviceId: 'service-1', action: 'delete' });
        expect(adminApi.deleteContainer).toHaveBeenCalledWith('service-1');
        expect(adminApi.listContainers).toHaveBeenCalledTimes(2);
        expect(panel.webview.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({
            command: 'operationComplete',
            action: 'createContainer',
            requestId: 'create-pending',
        }));

        resolveInitialization?.();
        await vi.waitFor(() => expect(panel.webview.postMessage).toHaveBeenCalledWith({
            command: 'operationComplete',
            action: 'createContainer',
            requestId: 'create-pending',
        }));
        expect(adminApi.listContainers).toHaveBeenCalledTimes(3);

        expect(initializationPoller.initialize).toHaveBeenCalledWith(expect.objectContaining({
            serviceId: 'service-1',
            operatorUserId: 'user-5',
            statusReader: adminApi,
        }));
    });

    it.each([
        ['delete', '业务删除'],
        ['permanent-delete', '永久删除'],
    ] as const)('cancels pending initialization after confirming %s', async (action, confirmation) => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        const initializationPoller = {
            initialize: vi.fn(() => new Promise<void>(() => undefined)),
            cancel: vi.fn(),
        };
        const adminPanel = createPanel({ adminApiFactory: () => adminApi, initializationPoller });
        vscode.window.showWarningMessage.mockResolvedValue(confirmation);

        await adminPanel.open();
        await send(panel, { command: 'createContainer', user_id: 'user-5', giteeMode: 'none' });
        await vi.waitFor(() => expect(initializationPoller.initialize).toHaveBeenCalledOnce());
        await send(panel, { command: 'containerAction', serviceId: 'service-1', action });

        expect(initializationPoller.cancel).toHaveBeenCalledWith('service-1');
        expect(action === 'delete' ? adminApi.deleteContainer : adminApi.permanentDeleteContainer).toHaveBeenCalledWith('service-1');
    });

    it('skips Git initialization and polling when skip_git is enabled', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        const initializationPoller = { initialize: vi.fn(async () => undefined) };
        const adminPanel = createPanel({
            adminApiFactory: vi.fn(() => adminApi),
            initializationPoller,
        });

        await adminPanel.open();
        await send(panel, {
            command: 'createContainer',
            user_id: 'user-5',
            giteeMode: 'none',
            skip_git: true,
        });

        expect(adminApi.createContainer).toHaveBeenCalledWith({
            user_id: 'user-5',
            type: 'testagent_cloud',
            skip_git: true,
            cpu: 2,
            memory: 4,
            cpu_r: 1,
            memory_r: 2,
        });
        expect(initializationPoller.initialize).not.toHaveBeenCalled();
        expect(vscode.window.showErrorMessage).not.toHaveBeenCalled();
        await vi.waitFor(() => expect(adminApi.listContainers).toHaveBeenCalledTimes(2));
    });

    it('still validates the create endpoint when skip_git bypasses initialization', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        adminApi.createContainer = vi.fn(async () => ({ ...sampleContainer(), endpoint: null }));
        const initializationPoller = { initialize: vi.fn(async () => undefined) };
        const adminPanel = createPanel({
            adminApiFactory: vi.fn(() => adminApi),
            initializationPoller,
        });

        await adminPanel.open();
        await send(panel, {
            command: 'createContainer',
            user_id: 'user-5',
            giteeMode: 'none',
            skip_git: true,
        });

        expect(initializationPoller.initialize).not.toHaveBeenCalled();
        expect(adminApi.listContainers).toHaveBeenCalledOnce();
        expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(
            '服务 "service-1" 的 endpoint 无效，应为 IP:Port 格式：(空)',
            '复制',
        );
    });

    it('shows cancelled creation as an information notification', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const initializationPoller = {
            initialize: vi.fn(async () => { throw new ContainerInitializationError('creation_cancelled', '当前创建流程已取消'); }),
        };
        const adminPanel = createPanel({ adminApiFactory: () => createAdminApi(), initializationPoller });

        await adminPanel.open();
        await send(panel, { command: 'createContainer', user_id: 'user-5', giteeMode: 'none' });
        await vi.waitFor(() => expect(vscode.window.showInformationMessage).toHaveBeenCalledWith('云端沙箱 服务创建已取消'));
        expect(vscode.window.showErrorMessage).not.toHaveBeenCalled();
        expect(vscode.window.showWarningMessage).not.toHaveBeenCalled();
    });

    it('refreshes administrator data after creation even when 码云 initialization fails', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        const initializationError = new Error('码云初始化失败');
        const initializationPoller = {
            initialize: vi.fn(async () => { throw initializationError; }),
        };
        const adminPanel = createPanel({
            adminApiFactory: vi.fn(() => adminApi),
            initializationPoller,
        });

        await adminPanel.open();
        await send(panel, {
            command: 'createContainer',
            user_id: 'user-5',
            giteeMode: 'none',
        });

        expect(initializationPoller.initialize).toHaveBeenCalledOnce();
        expect(adminApi.listContainers).toHaveBeenCalledTimes(2);
        expect(vscode.window.showErrorMessage).toHaveBeenCalledWith('码云初始化失败', '复制');
    });

    it('does not report administrator creation success for an invalid endpoint', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        adminApi.createContainer = vi.fn(async () => ({ ...sampleContainer(), service_id: 'service-1', endpoint: null }));
        const initializationPoller = { initialize: vi.fn(async () => undefined) };
        const adminPanel = createPanel({
            adminApiFactory: vi.fn(() => adminApi),
            initializationPoller,
        });

        await adminPanel.open();
        await send(panel, {
            command: 'createContainer',
            user_id: 'user-5',
            giteeMode: 'none',
        });

        expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(
            '服务 "service-1" 的 endpoint 无效，应为 IP:Port 格式：(空)',
            '复制',
        );
        expect(adminApi.listContainers).toHaveBeenCalledTimes(2);
    });

    it('validates the final endpoint returned by initialization', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        adminApi.createContainer = vi.fn(async () => ({ ...sampleContainer(), service_id: 'service-1', endpoint: null }));
        const initializationPoller = {
            initialize: vi.fn(async () => ({
                serviceId: 'service-1',
                operatorUserId: 'user-5',
                container: { ...sampleContainer(), endpoint: '10.0.0.8:2222' },
                gitStatus: 'initialized' as const,
                attempts: 2,
            })),
        };
        const adminPanel = createPanel({
            adminApiFactory: vi.fn(() => adminApi),
            initializationPoller,
        });

        await adminPanel.open();
        await send(panel, {
            command: 'createContainer',
            user_id: 'user-5',
            giteeMode: 'none',
        });

        expect(vscode.window.showErrorMessage).not.toHaveBeenCalled();
    });

    it('shows the initialization failure code in the administrator error dialog', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        const initializationPoller = {
            initialize: vi.fn(async () => {
                throw new ContainerInitializationError('failed_initialize', '码云初始化失败');
            }),
        };
        const adminPanel = createPanel({
            adminApiFactory: vi.fn(() => adminApi),
            initializationPoller,
        });

        await adminPanel.open();
        await send(panel, {
            command: 'createContainer',
            user_id: 'user-5',
            giteeMode: 'none',
        });

        expect(vscode.window.showErrorMessage).toHaveBeenCalledWith('码云初始化失败\n错误码: failed_initialize', '复制');
    });

    it('aborts administrator initialization when the panel is disposed', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        const initializationPoller = {
            initialize: vi.fn(({ signal }: { signal?: AbortSignal }) => new Promise<never>((_resolve, reject) => {
                signal?.addEventListener('abort', () => reject(new Error('admin creation cancelled')));
            })),
        };
        const adminPanel = createPanel({
            adminApiFactory: vi.fn(() => adminApi),
            initializationPoller,
        });

        await adminPanel.open();
        const creating = send(panel, {
            command: 'createContainer',
            user_id: 'user-5',
            giteeMode: 'none',
        });
        await vi.waitFor(() => expect(initializationPoller.initialize).toHaveBeenCalledOnce());
        panel.dispose();
        await creating;

        expect((initializationPoller.initialize.mock.calls[0][0] as { signal: AbortSignal }).signal.aborted).toBe(true);
        expect(adminApi.listContainers).toHaveBeenCalledOnce();
        expect(vscode.window.showErrorMessage).not.toHaveBeenCalledWith('admin creation cancelled');
    });

    it('does not publish a stale administrator load after the panel is disposed', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        type ImageList = Awaited<ReturnType<AdminRestApi['listImages']>>;
        let resolveImages: ((value: ImageList) => void) | undefined;
        adminApi.listImages = vi.fn(() => new Promise<ImageList>(resolve => {
            resolveImages = resolve;
        }));
        const adminPanel = createPanel({ adminApiFactory: vi.fn(() => adminApi) });

        const opening = adminPanel.open();
        await vi.waitFor(() => expect(adminApi.listImages).toHaveBeenCalledOnce());
        const htmlBeforeDispose = panel.webview.html;
        panel.dispose();
        resolveImages?.({ images: [] });
        await opening;

        expect(panel.webview.html).toBe(htmlBeforeDispose);
    });

    it('sends the selected container type when creating a container', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        const adminPanel = createPanel({ adminApiFactory: vi.fn(() => adminApi) });

        await adminPanel.open();
        await send(panel, {
            command: 'createContainer',
            user_id: 'user-9',
            type: 'autotest_cloud',
            giteeMode: 'none',
        });

        expect(adminApi.createContainer).toHaveBeenCalledWith({
            user_id: 'user-9',
            type: 'autotest_cloud',
            skip_git: false,
            cpu: 2,
            memory: 4,
            cpu_r: 1,
            memory_r: 2,
        });
    });

    it('copies only the selected field from an authorized container record', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const userApi = createUserApi(true);
        const adminApi = createAdminApi();
        const adminPanel = createPanel({
            userApiFactory: vi.fn(() => userApi),
            adminApiFactory: vi.fn(() => adminApi),
        });

        await adminPanel.open();
        const fields = ['serviceId', 'image', 'containerId'];
        for (const [index, copyField] of fields.entries()) {
            await send(panel, {
                command: 'copyContainerValue',
                serviceId: 'service-1',
                copyField,
                value: 'untrusted-webview-value',
                requestId: `copy-${index + 1}`,
            });
        }

        expect(vscode.env.clipboard.writeText).toHaveBeenNthCalledWith(1, 'service-1');
        expect(vscode.env.clipboard.writeText).toHaveBeenNthCalledWith(2, 'registry.test:5000/testagent/app:v1');
        expect(vscode.env.clipboard.writeText).toHaveBeenNthCalledWith(3, 'container-1');
        expect(userApi.checkAdmin).toHaveBeenCalledTimes(4);
        expect(adminApi.listContainers).toHaveBeenCalledOnce();
        expect(panel.webview.postMessage).toHaveBeenCalledWith({
            command: 'containerValueCopied',
            serviceId: 'service-1',
            copyField: 'containerId',
        });
        expect(vscode.window.showInformationMessage).not.toHaveBeenCalled();
    });

    it('rechecks administrator access before copying container data', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const userApi = createUserApi(true);
        vi.mocked(userApi.checkAdmin)
            .mockResolvedValueOnce({ admin: true, limit: 'none' })
            .mockResolvedValueOnce({ admin: false, limit: 'user' });
        const adminApi = createAdminApi();
        const adminPanel = createPanel({
            userApiFactory: vi.fn(() => userApi),
            adminApiFactory: vi.fn(() => adminApi),
        });

        await adminPanel.open();
        await send(panel, { command: 'copyContainerValue', serviceId: 'service-1', copyField: 'serviceId' });

        expect(userApi.checkAdmin).toHaveBeenCalledTimes(2);
        expect(vscode.env.clipboard.writeText).not.toHaveBeenCalled();
        expect(adminApi.listContainers).toHaveBeenCalledOnce();
        expect(panel.webview.html).toContain('无权访问管理员页面');
    });

    it('uses the same 码云 initialization runner for both container types', async () => {
        const panel = createWebviewPanel();
        vscode.window.createWebviewPanel.mockReturnValue(panel as never);
        const adminApi = createAdminApi();
        const initializationPoller = { initialize: vi.fn(async () => undefined) };
        const adminPanel = createPanel({
            adminApiFactory: vi.fn(() => adminApi),
            initializationPoller,
        });

        await adminPanel.open();
        await send(panel, { command: 'createContainer', user_id: 'user-1', type: 'testagent_cloud', giteeMode: 'none' });
        await send(panel, { command: 'createContainer', user_id: 'user-1', type: 'autotest_cloud', giteeMode: 'none' });

        expect(initializationPoller.initialize).toHaveBeenCalledTimes(2);
        expect(initializationPoller.initialize).toHaveBeenNthCalledWith(1, expect.objectContaining({
            serviceId: 'service-1',
            operatorUserId: 'user-1',
            statusReader: adminApi,
        }));
        expect(initializationPoller.initialize).toHaveBeenNthCalledWith(2, expect.objectContaining({
            serviceId: 'service-1',
            operatorUserId: 'user-1',
            statusReader: adminApi,
        }));
    });

    it('renders container type badges and the type filter on the containers tab', () => {
        const html = renderAdminPage({
            status: 'ready',
            activeTab: 'containers',
            search: '',
            images: [],
            defaultImages: createDefaultImages(null, null),
            containers: [{ ...sampleContainer(), type: 'autotest_cloud' }],
            orphanContainerIds: [],
            whitelistUsers: [],
            adminUsers: [],
        }, 'nonce', 'vscode-resource://test');

        expect(html).toContain('data-list-kind="containers" data-default-sort="created_at" data-default-sort-direction="desc"');
        expect(html).toContain('<option value="created_at" selected>创建时间</option>');
        expect(html).toContain('data-type-filter');
        expect(html).toContain('container-type-badge');
        expect(html).toContain('data-filter-type="autotest_cloud"');
        expect(html).toContain('自动化跑批');
    });

    it('renders icon-only copy controls next to each container identity value', () => {
        const html = renderAdminPage({
            status: 'ready',
            activeTab: 'containers',
            search: '',
            images: [],
            defaultImages: createDefaultImages(null, null),
            containers: [sampleContainer()],
            orphanContainerIds: [],
            whitelistUsers: [],
            adminUsers: [],
        }, 'nonce', 'vscode-resource://test');

        expect([...html.matchAll(/<button[^>]*data-action="copyContainerValue"/g)]).toHaveLength(3);
        const copyButtons = ['serviceId', 'image', 'containerId'].map(field => getCopyButton(html, field));
        for (const button of copyButtons) {
            expect(button).toContain('<svg class="icon copy-icon"');
            expect(button).toContain('<svg class="icon copied-icon"');
            expect(button).not.toContain('>复制</button>');
        }
        expect(copyButtons[0]).toContain('aria-label="复制服务 ID"');
        expect(copyButtons[1]).toContain('aria-label="复制镜像名"');
        expect(copyButtons[2]).toContain('aria-label="复制容器 ID"');
        expect(html).toContain('.copy-value-button.copy-complete .copied-icon { display: block; }');
        expect(html).toContain('container-copy-field');
    });

    it('keeps the webview script valid and the page free of direct REST calls or theme controls', () => {
        expect(() => new Script(ADMIN_WEBVIEW_SCRIPT)).not.toThrow();
        expect(ADMIN_WEBVIEW_SCRIPT).toContain('if (button.dataset.userId) values.userId = button.dataset.userId;');
        expect(ADMIN_WEBVIEW_SCRIPT).toContain('if (button.dataset.serviceId) values.serviceId = button.dataset.serviceId;');
        expect(ADMIN_WEBVIEW_SCRIPT).not.toContain('fetch(');
        expect(ADMIN_WEBVIEW_SCRIPT).not.toContain('http://');
        expect(ADMIN_WEBVIEW_SCRIPT).not.toContain('主题');
    });
});

function createPanel(options: Partial<ConstructorParameters<typeof AdminPanel>[0]> = {}): AdminPanel {
    const panel = new AdminPanel({
        userIdProvider: { getCurrentUserId: vi.fn(async () => 'admin-1') },
        getSettings: () => ({
            backendApiUrl: 'https://api.example.test',
            userName: 'root',
            skipKnownHostsCheck: true,
            historyLimit: 5,
            statusSyncInterval: 5,
            debug: false,
            disableClientValidation: true,
        }),
        userApiFactory: () => createUserApi(true),
        adminApiFactory: () => createAdminApi(),
        ...options,
    });
    activePanels.push(panel);
    return panel;
}

function createUserApi(admin: boolean): UserRestApi {
    return {
        createContainer: vi.fn(),
        enqueueContainer: vi.fn(async () => ({ service_id: 'queued-service' })),
        listWaitingQueue: vi.fn(async () => []),
        deleteWaitingQueue: vi.fn(async () => ({ deleted_count: 0 })),
        getServiceIds: vi.fn(),
        getContainerFiles: vi.fn(async () => ({ containers: [] })),
        getGiteeUrlHistory: vi.fn(async () => ({ gitee_urls: [] })),
        getContainerStatuses: vi.fn(),
        getContainer: vi.fn(),
        getSessionCount: vi.fn(),
        checkAdmin: vi.fn(async () => ({ admin, limit: admin ? 'none' as const : 'user' as const })),
        startContainer: vi.fn(),
        stopContainer: vi.fn(),
        restartContainer: vi.fn(),
        deleteContainer: vi.fn(),
    };
}

function createAdminApi(): AdminRestApi {
    return {
        uploadImage: vi.fn(async () => undefined),
        pushImage: vi.fn(async () => undefined),
        listImages: vi.fn(async () => ({
            images: [{
                id: 'image-1',
                full_name: 'registry.test:5000/testagent/app:v1',
                registry: 'registry.test:5000',
                namespace: 'testagent',
                name: 'app',
                version: 'v1',
                created_at: '2026-09-04T00:00:00Z',
                size: 1024,
                status: 'pushed',
            }],
        })),
        deleteImage: vi.fn(async () => undefined),
        getDefaultImage: vi.fn(async (type?: string) => ({
            type: type ?? 'testagent_cloud',
            full_name: 'registry.test:5000/testagent/app:v1',
        })),
        setDefaultImage: vi.fn(async () => undefined),
        unsetDefaultImage: vi.fn(async () => undefined),
            createContainer: vi.fn(async () => ({ ...sampleContainer(), service_id: 'service-1' })),
            listContainers: vi.fn(async () => ({ containers: [sampleContainer()] })),
        listOrphanContainers: vi.fn(async () => ({ container_ids: ['orphan-container-1', 'orphan-container-2'] })),
            deleteOrphanContainers: vi.fn(async () => undefined),
        getContainer: vi.fn(async () => sampleContainer()),
        getHistoryData: vi.fn(async () => []),
        getRenewSettings: vi.fn(async () => ({ renew_time: 24, renew_max: 3 })),
        setRenewSettings: vi.fn(async settings => settings),
        getContainerLog: vi.fn(async () => 'log'),
        startContainer: vi.fn(async () => undefined),
        stopContainer: vi.fn(async () => undefined),
        restartContainer: vi.fn(async () => undefined),
        deleteContainer: vi.fn(async () => undefined),
        permanentDeleteContainer: vi.fn(async () => undefined),
        setExpiration: vi.fn(async () => ({ service_id: 'service-1', expires_at: '2026-09-05T00:00:00Z' })),
        restoreContainer: vi.fn(async () => undefined),
        getState: vi.fn(async () => ({
            container_count: 1,
            whitelist_container_count: 1,
            admin_container_count: 0,
            whitelist_count: 1,
            admin_count: 1,
        })),
        getContainerLimit: vi.fn(async () => ({ container_limit: 4, cpu: 2, memory: 4, cpu_r: 1, memory_r: 2, delete_failed_container: true })),
        setContainerLimit: vi.fn(async () => ({ container_limit: 4, cpu: 2, memory: 4, cpu_r: 1, memory_r: 2, delete_failed_container: true })),
        addWhitelistUser: vi.fn(async request => ({ user_id: request.user_id, container_limit: request.container_limit ?? 3 })),
        listWhitelistUsers: vi.fn(async () => [{ user_id: 'user-3', container_limit: 3 }]),
        setWhitelistUserLimit: vi.fn(async request => ({ user_id: request.user_id, container_limit: request.container_limit })),
        deleteWhitelistUser: vi.fn(async () => undefined),
        addAdminUser: vi.fn(async () => ({ user_id: 'admin-2' })),
        listAdminUsers: vi.fn(async () => ({ user_ids: ['admin-2'] })),
        deleteAdminUser: vi.fn(async () => undefined),
        getVolumeStatus: vi.fn(async () => ({
            enabled: false,
            filebrowser_url: null,
            filebrowser_api_key: null,
            filebrowser_username: null,
            filebrowser_password: null,
        })),
        listMaintenance: vi.fn(async () => []),
        listWaitingQueue: vi.fn(async () => []),
        deleteWaitingQueueItem: vi.fn(async () => undefined),
        createMaintenance: vi.fn(async request => ({ id: 1, ...request, announcement: request.announcement ?? '' })),
        getMaintenance: vi.fn(async id => ({ id, type: 'api_maintenance', enabled: true, template: { start_at: '2026-12-28T10:00:00+08:00', end_at: '2026-12-28T11:00:00+08:00', api_ranges: ['user_create'] }, scope: 0, announcement: '' })),
        updateMaintenance: vi.fn(async (id, request) => ({ id, type: 'api_maintenance', enabled: request.enabled ?? true, template: request.template ?? { start_at: '2026-12-28T10:00:00+08:00', end_at: '2026-12-28T11:00:00+08:00', api_ranges: ['user_create'] }, scope: request.scope ?? 0, announcement: request.announcement ?? '' })),
        deleteMaintenance: vi.fn(async () => undefined),
    };
}

function createDefaultImages(testagentCloud: string | null, autotestCloud: string | null): AdminDefaultImage[] {
    return [
        { type: 'testagent_cloud', fullName: testagentCloud },
        { type: 'autotest_cloud', fullName: autotestCloud },
    ];
}

function getDataPivotState(panel: AdminPanel): AdminPanelState['dataPivot'] {
    return (panel as unknown as { state: AdminPanelState }).state.dataPivot;
}

function getMaintenanceState(panel: AdminPanel): AdminPanelState['maintenance'] {
    return (panel as unknown as { state: AdminPanelState }).state.maintenance;
}

function getWaitingQueueState(panel: AdminPanel): AdminPanelState['waitingQueue'] {
    return (panel as unknown as { state: AdminPanelState }).state.waitingQueue;
}

function getLatestAdminUpdateHtml(panel: ReturnType<typeof createWebviewPanel>): string {
    const calls = panel.webview.postMessage.mock.calls as unknown as Array<[unknown]>;
    const updates = calls
        .map(([message]) => message as { command?: string; html?: string })
        .filter(message => message.command === 'adminUpdate' && typeof message.html === 'string');
    return updates.at(-1)?.html ?? '';
}

function sampleContainer() {
    return {
        service_id: 'service-1',
        container_id: 'container-1',
        status: 'running',
        endpoint: '10.0.0.1:22',
        started_at: '2026-09-04T00:00:00Z',
        expires_at: '2026-09-05T00:00:00Z',
        cpu_usage: 20,
        memory_usage: 30,
        image: 'registry.test:5000/testagent/app:v1',
        user_id: 'user-1',
        gitee_user: 'alice',
        gitee_repository: 'repo',
        gitee_branch: 'main',
        gitee_url: 'https://gitee.com',
        created_at: '2026-09-04T00:00:00Z',
        expiration_hours: 24,
        authorize_general_account: false,
        deleted_at: null,
        business_deleted: false,
        auto_test_id: null,
        source_business_id: null,
        task_type: null,
    };
}

function getContainerActionButton(html: string, action: string): string {
    return html.match(new RegExp(`<button[^>]*data-container-action="${action}"[^>]*>[^<]*</button>`))?.[0] ?? '';
}

function getCopyButton(html: string, field: string): string {
    return html.match(new RegExp(`<button[^>]*data-copy-field="${field}"[^>]*>[\\s\\S]*?<\\/button>`))?.[0] ?? '';
}

function getConnectButton(html: string): string {
    return html.match(/<button[^>]*data-action="connectContainer"[^>]*>[^<]*<\/button>/)?.[0] ?? '';
}

function getArtifactButton(html: string): string {
    return html.match(/<button[^>]*data-action="openContainerArtifacts"[^>]*>[^<]*<\/button>/)?.[0] ?? '';
}

function getPvcButton(html: string): string {
    return html.match(/<button[^>]*data-action="openContainerVolume"[^>]*>[^<]*<\/button>/)?.[0] ?? '';
}

function createWebviewPanel() {
    const messages = createEvent<unknown>();
    const disposal = createEvent<void>();
    let disposed = false;
    const panel = {
        viewType: 'testagentRemote.adminPanel',
        title: '云端沙箱 管理员控制台',
        webview: {
            options: {},
            html: '',
            cspSource: 'vscode-webview-resource://test',
            onDidReceiveMessage: messages.event,
            postMessage: vi.fn(async () => true),
        },
        reveal: vi.fn(),
        onDidDispose: disposal.event,
        dispose: vi.fn(() => {
            if (!disposed) {
                disposed = true;
                disposal.fire(undefined);
            }
        }),
        fireMessage: (message: unknown) => messages.fire(message),
    };
    return panel;
}

function createEvent<T>() {
    let listener: ((value: T) => void) | undefined;
    return {
        event: (nextListener: (value: T) => void) => {
            listener = nextListener;
            return { dispose: vi.fn() };
        },
        fire: (value: T) => listener?.(value),
    };
}

async function send(panel: ReturnType<typeof createWebviewPanel>, message: unknown): Promise<void> {
    const payload = message && typeof message === 'object' && !Array.isArray(message)
        ? message as Record<string, unknown>
        : undefined;
    // Create submissions include every resource field from the form snapshot.
    panel.fireMessage(payload?.command === 'createContainer'
        ? { cpu_r: '1', cpu: '2', memory_r: '2', memory: '4', ...payload }
        : message);
    await flushMessages();
}

async function flushMessages(): Promise<void> {
    await new Promise<void>(resolve => setImmediate(resolve));
    await Promise.resolve();
}

function expectPersistedFields(html: string, expectedKeys: string[]): void {
    const markup = html.split('<script')[0];
    const actualKeys = [...markup.matchAll(/data-field="[^"]+"[^>]*data-persist-key="([^"]+)"/g)]
        .map(match => match[1]);
    expect(actualKeys.sort()).toEqual([...expectedKeys].sort());
}
