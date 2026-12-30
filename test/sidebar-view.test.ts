import { Script } from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ContainerConfig, ContainerConfigEntry } from '../src/containerConfig';
import { ContainerSyncResult, DEFAULT_CONTAINER_HOST_NAME, SyncedContainer } from '../src/containerSync';
import { ContainerOperationRegistry } from '../src/containerOperations';
import { createPublicUserContainerApi, PublicUserContainerApi } from '../src/api/publicApi';
import type { ContainerTypeValue, UserContainerFileSummary } from '../src/api/models';
import { RestClientError, UserRestApi } from '../src/api/restClient';
import { SidebarSyncState, SidebarViewProvider } from '../src/sidebarView';
import { WEBVIEW_SCRIPT } from '../src/webviewScript';
import { ContainerInitializationError } from '../src/containerInitializationPoller';
import * as vscode from './mocks/vscode';

const sidebarProviders = new Set<SidebarViewProvider>();

type ContainerTypeChoice = import('vscode').QuickPickItem & {
    type: ContainerTypeValue | 'yes' | 'history' | 'no' | 'gitee-history';
    giteeUrl?: string;
    giteeBranch?: string;
};

describe('SidebarSyncState', () => {
    it('publishes the latest sync result and stops after disposal', () => {
        const state = new SidebarSyncState();
        const listener = vi.fn();
        const subscription = state.subscribe(listener);
        const result = { containers: [], changed: true };

        state.update(result);
        expect(listener).toHaveBeenCalledWith(result);
        expect(state.getState()).toEqual(result);

        subscription.dispose();
        state.update({ containers: [], changed: false });
        expect(listener).toHaveBeenCalledOnce();

        state.dispose();
        state.update(result);
        expect(state.getState()).toEqual({ containers: [], changed: false });
    });

    it('merges asynchronous session counts into one service and clears them without replacing sync state', () => {
        const state = new SidebarSyncState();
        const listener = vi.fn();
        const result = {
            containers: [
                syncedContainer('session-1', 'running', true),
                syncedContainer('session-2', 'running', true),
            ],
            changed: true,
        };
        state.update(result);
        state.subscribe(listener);

        const count = { total: 2, idle: 1, busy: 1, retry: 0, unknown: 0 };
        state.updateSessionCount('session-1', count);
        expect(state.getState()).toMatchObject({
            changed: true,
            containers: [
                { serviceId: 'session-1', sessionCount: count },
                { serviceId: 'session-2' },
            ],
        });

        state.updateSessionCount('session-1', undefined);
        expect(state.getState().containers[0].sessionCount).toBeUndefined();
        expect(listener).toHaveBeenCalledTimes(2);
    });
});

describe('SidebarViewProvider', () => {
    beforeEach(() => {
        vscode.commands.executeCommand.mockReset();
        vscode.window.showErrorMessage.mockReset();
        vscode.window.showInformationMessage.mockReset();
        vscode.window.withProgress.mockReset();
        vscode.window.withProgress.mockImplementation((_options, task) => task({ report: vi.fn() }, {} as never) as Promise<unknown>);
        vscode.env.clipboard.writeText.mockReset().mockResolvedValue(undefined);
        vscode.env.openExternal.mockReset();
        vscode.Uri.parse.mockReset();
    });

    afterEach(() => {
        for (const provider of sidebarProviders) {
            provider.dispose();
        }
        sidebarProviders.clear();
        vi.useRealTimers();
    });

    it('renders status colors, actions, and a safe webview policy', async () => {
        const state = new SidebarSyncState();
        state.update({
            containers: [
                syncedContainer('running-1', 'running', true, undefined, undefined, undefined, { name: 'alice/repo(1)' }),
                syncedContainer('stopped-1', 'stopped', true),
                syncedContainer('failed-1', 'failed', true),
                syncedContainer('pending-1', 'pending', true),
                syncedContainer('syncing-1', 'syncing', false),
                syncedContainer('error-1', 'unknown', true, undefined, {
                    code: 'status_failed',
                    message: '云端沙箱 服务状态查询失败',
                }),
                syncedContainer('missing-1', 'missing', false, '2026-09-01T00:00:00.000Z'),
            ],
            changed: false,
        });
        const userApi = createUserApi(false);
        const view = createWebviewView();
        const provider = createProvider({ state, userApi });

        await provider.resolveWebviewView(view as never);

        expect(view.webview.options).toMatchObject({
            enableScripts: true,
            enableForms: false,
            localResourceRoots: [],
        });
        expect(view.webview.html).toContain('status-dot running');
        expect(view.webview.html).toContain('status-dot stopped');
        expect(view.webview.html).toContain('<span class="status-dot failed"></span>\n                    <span class="status-label">已失败</span>');
        expect(view.webview.html).toContain('status-dot unknown');
        expect(view.webview.html).toContain('status-dot unknown error');
        expect(view.webview.html).toContain('status-dot missing');
        expect(view.webview.html).toContain('<span class="status-label">准备中</span>');
        expect(view.webview.html).toContain('<span class="status-dot pending"></span>\n                    <span class="status-label">同步中</span>');
        expect(view.webview.html).toContain('.status-dot.stopped, .status-dot.failed, .status-dot.error');
        expect(view.webview.html).toContain('<path d="M6 3h8l4 4v14H6a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z"/>');
        expect(view.webview.html).toContain('data-action="connect"');
        expect((view.webview.html.match(/data-action="copyServiceId"/g) ?? [])).toHaveLength(7);
        expect(view.webview.html).toContain('title="复制云端沙箱标识码"');
        for (const serviceId of ['running-1', 'stopped-1', 'failed-1', 'pending-1', 'syncing-1', 'error-1', 'missing-1']) {
            expect(view.webview.html).toContain(`data-action="copyServiceId" data-service-id="${serviceId}"`);
        }
        expect(view.webview.html).toMatch(
            /<strong class="service-name">alice\/repo\(1\)<svg class="service-cloud-icon"[\s\S]*?<\/svg><\/strong>\s*<button class="service-copy-button" data-action="copyServiceId" data-service-id="running-1"/,
        );
        expect((view.webview.html.match(/class="service-cloud-icon"/g) ?? [])).toHaveLength(5);
        expect(view.webview.html).toContain('post(\'connect\'');
        expect(view.webview.html).toMatch(/<article class="container-card" data-service-id="running-1" data-connectable="true"[^>]*>/);
        expect(view.webview.html).toMatch(/data-action="connect" data-service-id="running-1" data-connectable="true">/);
        expect(view.webview.html).toMatch(/data-action="connect" data-service-id="stopped-1" data-connectable="false" disabled>/);
        expect(view.webview.html).toMatch(/data-action="connect" data-service-id="failed-1" data-connectable="false" disabled>/);
        expect(view.webview.html).toMatch(/data-action="connect" data-service-id="pending-1" data-connectable="false" disabled>/);
        expect(view.webview.html).toMatch(/data-action="connect" data-service-id="syncing-1" data-connectable="false" disabled>/);
        expect(view.webview.html).toMatch(/data-action="restart" data-service-id="failed-1" disabled>/);
        expect(view.webview.html).toMatch(/data-action="restart" data-service-id="stopped-1">/);
        expect(view.webview.html).not.toContain('data-action="openConfig"');
        expect(view.webview.html).toContain('data-action="refresh"');
        expect(view.webview.html).toContain('data-action="create"');
        expect(view.webview.html).toContain('title="创建新的服务" aria-label="创建新的服务"');
        expect(view.webview.html).toContain('data-search-action="open" title="搜索您的服务" aria-label="搜索您的服务"');
        expect(view.webview.html).toContain('class="icon-button icon-button-search" data-search-action="open"');
        expect(view.webview.html).toContain('data-service-id="running-1" data-connectable="true" data-search-service-id="running-1" data-search-host="host-running-1" data-search-name="alice/repo(1)"');
        expect(view.webview.html).toMatch(/data-action="create"[\s\S]*?data-search-action="open"[\s\S]*?data-action="clearExpired"/);
        expect(view.webview.html).toContain('data-search-panel role="search" hidden');
        expect(view.webview.html).toContain('data-search-empty hidden');
        expect(view.webview.html).toContain('<input type="text" data-search-input');
        expect(view.webview.html).not.toContain('data-search-action="clear"');
        expect(view.webview.html).not.toContain('search-input-clear');
        expect(view.webview.html).not.toContain('search-submit');
        expect(view.webview.html).toContain('<input type="text" data-search-input aria-label="搜索您的服务" placeholder="输入云端沙箱名称或者服务 ID">');
        expect(view.webview.html).toContain('data-search-action="close" type="button" title="关闭" aria-label="关闭"');
        expect(view.webview.html).toContain('<g transform="translate(2 0)"><path d="M7.5 18.5h9a4 4 0 0 0 .7-7.94A5.5 5.5 0 0 0 6.58 9.1 3.75 3.75 0 0 0 7.5 18.5Z"/><path d="M12 11.5v5m-2.5-2.5h5"/></g>');
        expect(view.webview.html).toMatch(/<div class="toolbar-actions" role="toolbar">[\s\S]*?data-action="create"[\s\S]*?data-action="clearExpired"/);
        expect(view.webview.html).toContain('data-action="clearExpired"');
        expect(view.webview.html.indexOf('data-action="clearExpired"')).toBeLessThan(view.webview.html.indexOf('data-action="refresh"'));
        expect(view.webview.html).not.toContain('<h1 class="page-title">');
        expect(view.webview.html).not.toContain('REMOTE WORKSPACE');
        expect(view.webview.html).not.toContain('YOUR SERVICES');
        expect(view.webview.html).not.toContain('>TC<');
        expect(view.webview.html).toContain('<section class="container-list">');
        expect(view.webview.html).toContain('此服务已过期并被资源回收');
        expect(view.webview.html).not.toContain('10.0.0.1:22');
        expect(view.webview.html).toContain('service-status');
        expect(view.webview.html).not.toContain('service-glyph');
        expect(view.webview.html).not.toContain('service-title-row');
        expect(view.webview.html).toContain('border-radius: 10px');
        expect(view.webview.html).toContain('border-radius: 12px');
        expect(view.webview.html).toContain('.action-button { position: relative;');
        expect(view.webview.html).toContain('button.is-loading');
        expect(view.webview.html).toContain('animation-iteration-count: 1 !important;');
        expect(view.webview.html).toContain('.action-button.is-confirming');
        expect(view.webview.html).toContain('justify-content: center');
        expect(view.webview.html).toContain('.app-bar { display: flex; flex-wrap: nowrap; align-items: center;');
        expect(view.webview.html).toContain('.toolbar-actions { display: flex; flex-wrap: nowrap; align-items: center; gap: 1px; flex: 0 1 auto; min-width: 0; overflow-x: auto; overflow-y: hidden;');
        expect(view.webview.html).toContain('.toolbar-actions::-webkit-scrollbar { display: none; }');
        expect(view.webview.html).toContain('.icon-button { width: 32px; height: 32px; min-height: 32px; display: grid; flex: 0 0 32px;');
        expect(view.webview.html).toContain('.icon-button-search { width: 28px; flex: 0 0 28px; justify-items: start; padding-left: 7px; }');
        expect(view.webview.html).toContain('.sidebar { width: 100%; max-width: none; margin: 0; }');
        expect(view.webview.html).toContain('.icon-button { width: 32px; height: 32px; min-height: 32px;');
        expect(view.webview.html).toContain('.icon-button-create, .icon-button[data-action="clearExpired"] { width: 36px; height: 36px; min-height: 36px; flex: 0 0 36px; padding: 0; }');
        expect(view.webview.html).toContain('.icon-button-create .icon, .icon-button[data-action="clearExpired"] .icon { width: 22px; height: 22px; }');
        expect(view.webview.html).toContain('.empty-state .cloud-icon { width: 132px; height: 132px;');
        expect(view.webview.html).toContain('border: 1px solid var(--outline)');
        expect(view.webview.html).toContain('font-family: var(--vscode-font-family,');
        expect(view.webview.html).not.toContain('--vscode-editorWidget-background');
        expect(view.webview.html).not.toContain('color-mix(');
        expect(view.webview.html).not.toContain('filter: brightness(');
        expect(view.webview.html).toContain('global acquireVsCodeApi, document');
        expect(view.webview.html).not.toContain('MouseEvent');
        expect(view.webview.html).not.toContain('instanceof Element');
        expect(view.webview.html).not.toContain('.closest(');
        expect(view.webview.html).not.toContain('.dataset');
        expect(view.webview.html).toContain('script-src \'nonce-');
        expect(view.webview.html).not.toContain('data-action="openAdmin"');
        expect(userApi.checkAdmin).toHaveBeenCalledWith({ user_id: 'user-1' });
    });

    it('copies the service ID for a service card', async () => {
        const state = new SidebarSyncState();
        state.update({ containers: [syncedContainer('service-copy-me', 'running', true)], changed: false });
        const view = createWebviewView();
        const provider = createProvider({ state, view });
        await provider.resolveWebviewView(view as never);

        view.fireMessage({ command: 'copyServiceId', serviceId: 'service-copy-me', requestId: 'copy-1' });
        await flushMessages();

        expect(vscode.env.clipboard.writeText).toHaveBeenCalledWith('service-copy-me');
        expect(vscode.window.showInformationMessage).toHaveBeenCalledWith('云端沙箱标识码已复制，请按需联系支持人员获取帮助');
    });

    it('does not copy an ID that does not belong to a visible service card', async () => {
        const state = new SidebarSyncState();
        state.update({ containers: [syncedContainer('known-id', 'running', true)], changed: false });
        const view = createWebviewView();
        const provider = createProvider({ state, view });
        await provider.resolveWebviewView(view as never);

        view.fireMessage({ command: 'copyServiceId', serviceId: 'forged-id' });
        await flushMessages();

        expect(vscode.env.clipboard.writeText).not.toHaveBeenCalled();
        expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(
            '无法复制服务 ID',
            { modal: true },
        );
    });

    it('opens the help manual in the built-in browser', async () => {
        const view = createWebviewView();
        const provider = createProvider({ view });

        await provider.resolveWebviewView(view as never);

        expect(view.webview.html).toContain('data-action="openHelp"');
        expect(view.webview.html).toContain('class="help-link" data-action="openHelp" title="打开帮助手册" aria-label="打开帮助手册"');
        expect(view.webview.html).toContain('class="help-link-label">帮助手册</span>');
        expect(view.webview.html).toContain('M12 7.5c-1.5-2.3-4.3-3.5-8-3.5');
        expect(view.webview.html).toContain('.app-bar { display: flex; flex-wrap: nowrap; align-items: center;');
        expect(view.webview.html).toContain('.help-link { width: auto; height: 42px; min-height: 42px; display: inline-flex; align-items: center; flex: 0 0 auto; gap: 6px; padding: 0 8px; border: 1px solid transparent; border-radius: 12px;');
        expect(view.webview.html).toContain('linear-gradient(var(--surface), var(--surface)) padding-box, linear-gradient(120deg, #46b3f2, #2878f5, #4dcac0) border-box');
        expect(view.webview.html).toContain('linear-gradient(90deg, #193c9e, #006c78) padding-box, linear-gradient(120deg, #46b3f2, #2878f5, #4dcac0) border-box');
        expect(view.webview.html).toContain('.help-link:hover { border-color: transparent;');
        expect(view.webview.html).toContain('.vscode-light .help-link { background: linear-gradient(var(--surface), var(--surface)) padding-box, linear-gradient(90deg, #2348db 0%, #087cbf 50%, #00846f 100%) border-box; }');
        expect(view.webview.html).toContain('.vscode-light .help-link:hover { background: linear-gradient(90deg, #193c9e, #006c78) padding-box, linear-gradient(90deg, #2348db 0%, #087cbf 50%, #00846f 100%) border-box; }');
        expect(view.webview.html).toContain('.vscode-high-contrast .help-link, .vscode-high-contrast-light .help-link { border-color: var(--vscode-contrastBorder, CanvasText);');
        expect(view.webview.html).toContain('@media (forced-colors: active) { .help-link, .help-link:hover { border-color: CanvasText; color: CanvasText; background: Canvas; } }');
        expect(view.webview.html).toContain('.help-link:focus-visible { outline: 1px solid var(--vscode-focusBorder);');
        expect(view.webview.html).toContain('.help-link { min-width: 0; gap: 4px; padding: 0 5px; }');
        expect(view.webview.html).toContain('.icon-button-search { width: 28px; flex-basis: 28px; }');
        expect(view.webview.html).toContain('.toolbar-actions { gap: 0; margin-left: auto; }');
        expect(view.webview.html).not.toContain('.help-link-label { display: none; }');

        view.fireMessage({ command: 'openHelp', requestId: 'help-1' });
        await flushMessages();

        expect(vscode.commands.executeCommand).toHaveBeenCalledWith(
            'simpleBrowser.show',
            'http://tscode-gateway.paasuat.cmbchina.cn/testagent-cloud-doc',
        );
    });

    it('renders an empty state without a creation instruction when no containers exist', async () => {
        const state = new SidebarSyncState();
        state.update({ containers: [], changed: false });
        const view = createWebviewView();
        const provider = createProvider({ state, view });

        await provider.resolveWebviewView(view as never);

        expect(view.webview.html).toContain('class="empty-state"');
        expect(view.webview.html).toContain('当前无可用沙箱，可通过上方按钮创建');
        expect(view.webview.html).toContain('data-empty-state');
        expect(view.webview.html).toContain('data-search-message="没有找到符合搜索条件的云端沙箱"');
        expect(view.webview.html).not.toMatch(/<div class="empty-state" data-search-empty/);
        expect(view.webview.html).toContain('没有找到符合搜索条件的云端沙箱');
        expect(view.webview.html.match(/class="empty-state"/g)).toHaveLength(1);
        expect(view.webview.html.match(/class="cloud-icon empty-cloud-icon"/g)).toHaveLength(1);
        expect(view.webview.html).toContain('<div class="cloud-icon empty-cloud-icon" aria-hidden="true">');
        expect(view.webview.html).not.toContain('请使用 测小智TestAgent 插件进行创建');
    });

    it('hides the create button while connected', async () => {
        const view = createWebviewView();
        const provider = createProvider({ view, isDisconnected: () => false });

        await provider.resolveWebviewView(view as never);

        expect(view.webview.html).not.toContain('data-action="create"');
        expect(view.webview.html).toContain('data-search-action="open"');
        expect(view.webview.html).toMatch(/data-search-action="open"[\s\S]*?data-action="clearExpired"/);

        view.fireMessage({ command: 'toggleContainerFiles', requestId: 'files-open-connected' });
        await flushMessages();
        const toolbarHtml = view.webview.html.match(/<div class="toolbar-actions" role="toolbar">([\s\S]*?)<\/div>/)?.[1] ?? '';
        expect(toolbarHtml).not.toContain('data-action="create"');
        expect(toolbarHtml).not.toContain('data-action="clearExpired"');
        expect(toolbarHtml).toContain('data-action="returnToServices"');
        expect(toolbarHtml).not.toContain('data-action="openAdmin"');
        expect(toolbarHtml).not.toContain('data-action="openConfig"');
        expect(toolbarHtml).toContain('data-search-action="open"');
        expect(toolbarHtml).toContain('data-action="refresh"');
    });

    it('loads C104 file records in two groups with config names and no exposed share URLs', async () => {
        const state = new SidebarSyncState();
        state.update({ containers: [syncedContainer('sync-service', 'running', true, undefined, undefined, undefined, {
            gitFinStatus: 'initialized',
            renewCount: 2,
            sessionCount: { total: 2, idle: 1, busy: 1, retry: 0, unknown: 0 },
        })], changed: false });
        const active = fileContainer('file-active', {
            type: 'evaluation_cloud',
            status: 'stopped',
            expires_at: null,
            file_share_url: 'https://files.example.test/share/secret-active',
            gitee_user: 'alice',
            gitee_repository: 'repo-one',
            gitee_url: 'https://gitee.com/alice/repo-one',
            gitee_branch: 'main',
        });
        const expired = fileContainer('file-expired', {
            status: 'expired',
            expires_at: '2026-10-01T00:00:00Z',
            file_share_url: '',
            gitee_user: 'expired-user',
            gitee_repository: 'expired-repo',
        });
        const pending = fileContainer('file-pending', { status: 'pending', expires_at: '2099-11-20T00:00:00Z' });
        const failed = fileContainer('file-failed', { status: 'failed', gitee_user: '', gitee_repository: '' });
        const unknown = fileContainer('file-unknown', { status: 'unknown' });
        const running = fileContainer('file-running', {
            expires_at: new Date(Date.now() + 90 * 60_000).toISOString(),
        });
        const nearExpiry = fileContainer('file-near-expiry', {
            status: 'starting',
            expires_at: new Date(Date.now() + 30 * 60_000).toISOString(),
        });
        const userApi = createUserApi(true);
        userApi.getContainerFiles = vi.fn(async () => ({ containers: [active, pending, failed, unknown, running, nearExpiry, expired] }));
        const sync = { refresh: vi.fn(async () => ({ containers: [], changed: false })) };
        const configuredServiceName = 'Configured service name that exceeds the available sidebar width';
        const config = createConfig([
            { ...configuredContainer('file-active', 'ssh-host-active'), name: configuredServiceName },
        ]);
        const view = createWebviewView();
        const provider = createProvider({ state, userApi, sync, config, view });

        await provider.resolveWebviewView(view as never);
        await vi.waitFor(() => expect(view.webview.html).toContain('data-action="openAdmin"'));
        view.fireMessage({ command: 'toggleContainerFiles', requestId: 'files-open-1' });
        await flushMessages();

        expect(userApi.getContainerFiles).toHaveBeenCalledWith('user-1');
        expect(sync.refresh).not.toHaveBeenCalled();
        expect(view.webview.html).toContain('data-sidebar-page="files"');
        expect(view.webview.html).not.toContain('C104 / ALL SANDBOXES');
        expect(view.webview.html).not.toContain('<h1>全容器文件</h1>');
        expect(view.webview.html).toContain('>运行中<span>6</span>');
        expect(view.webview.html).toContain('>已过期<span>1</span>');
        expect(view.webview.html).not.toContain('其他状态');
        expect(view.webview.html).toContain(`<strong class="service-name" title="${configuredServiceName}">${configuredServiceName}</strong>`);
        expect(view.webview.html).toContain('<strong class="service-name" title="sandbox">sandbox</strong>');
        expect(view.webview.html).toContain('data-service-id="file-active"');
        expect(view.webview.html).toContain('<div class="service-heading file-service-cell" role="cell">');
        expect(view.webview.html).toContain('<div class="service-name-row">');
        expect(view.webview.html).toContain('<div class="service-status">');
        expect(view.webview.html).toContain('<div class="file-container-table" role="table" aria-label="运行中产物" data-files-table="running">');
        expect(view.webview.html).toContain('data-files-table="running"');
        expect(view.webview.html).toContain('data-files-table="expired"');
        expect(view.webview.html).toContain('<div class="file-container-table-header" role="row">');
        expect(view.webview.html).toContain('<span class="file-table-service-header" role="columnheader">服务</span>');
        expect(view.webview.html).toContain('<span class="file-table-share-header" role="columnheader">产物共享链接</span>');
        expect(view.webview.html).toContain('<span class="file-table-rebuild-header" role="columnheader">基于产物重建</span>');
        expect(view.webview.html).toMatch(/file-table-service-header[\s\S]*?file-table-rebuild-header[\s\S]*?file-table-share-header/);
        expect(view.webview.html).toContain('.file-container-table-header, .file-container-main-row { display: grid; grid-template-columns: minmax(0, 1fr) auto auto;');
        expect(view.webview.html).not.toContain('有效期</span>');
        expect(view.webview.html).toContain('<button class="service-copy-button');
        expect(view.webview.html).toContain('>运行中</span>');
        expect(view.webview.html).toContain('>已停止</span>');
        expect(view.webview.html).toContain('>准备中</span>');
        expect(view.webview.html).toContain('>已失败</span>');
        expect(view.webview.html).toContain('>启动中</span>');
        expect(view.webview.html).toContain('>unknown</span>');
        expect(view.webview.html).toContain('永不过期');
        expect(view.webview.html).toContain('剩余有效时间不足 1 小时');
        expect(view.webview.html).not.toContain('服务剩余时间:');
        expect(view.webview.html).toContain('>已过期</span>');
        const toolbarHtml = view.webview.html.match(/<div class="toolbar-actions" role="toolbar">([\s\S]*?)<\/div>/)?.[1] ?? '';
        expect((toolbarHtml.match(/<button\b/g) ?? [])).toHaveLength(5);
        expect(toolbarHtml).toContain('data-action="openAdmin"');
        expect(toolbarHtml).toContain('data-action="openConfig"');
        expect(toolbarHtml).toContain('data-action="returnToServices"');
        expect(toolbarHtml).toContain('data-search-action="open"');
        expect(toolbarHtml).toContain('data-action="refresh"');
        expect(toolbarHtml).toContain('<path d="m9 14-5-5 5-5"/><path d="M4 9h8a7 7 0 0 1 7 7v2"/>');
        expect(toolbarHtml).not.toContain('<path d="M6 3h8l4 4v14H6a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z"/>');
        expect(view.webview.html).toContain('data-files-page-action="previous" data-files-page-group="running"');
        expect(view.webview.html).toContain('data-files-page-action="next" data-files-page-group="expired"');
        expect(toolbarHtml).not.toContain('data-action="create"');
        expect(toolbarHtml).not.toContain('data-action="clearExpired"');
        expect(view.webview.html).not.toContain('https://files.example.test/share/secret-active');
        expect(view.webview.html).not.toContain('CPU占用率');
        expect(view.webview.html).not.toContain('内存使用率');
        expect(view.webview.html).not.toContain('会话状态:');
        expect(view.webview.html).not.toContain('此服务已被保护性自动续期');
        expect(view.webview.html).not.toMatch(/<button[^>]*data-action="(?:connect|restart|delete)"/);
        expect(view.webview.html).toMatch(/data-action="openContainerFileShare" data-service-id="file-active"[^>]*>[\s\S]*?打开/);
        expect(view.webview.html).toMatch(/data-action="openContainerFileShare" data-service-id="file-expired"[^>]*disabled>[\s\S]*?打开/);
        expect(view.webview.html).toMatch(/data-action="rebuildExpiredContainer" data-service-id="file-expired"[^>]*>重建<\/button>/);
        expect(view.webview.html).toMatch(/data-action="rebuildExpiredContainer" data-service-id="file-active"[^>]*disabled>重建<\/button>/);
        expect(view.webview.html).toMatch(/data-action="rebuildExpiredContainer" data-service-id="file-running"[^>]*disabled>重建<\/button>/);
        for (const serviceId of ['file-pending', 'file-failed', 'file-unknown', 'file-near-expiry']) {
            expect(view.webview.html).toMatch(new RegExp(
                `data-action="rebuildExpiredContainer" data-service-id="${serviceId}"[^>]*disabled>重建</button>`,
            ));
        }
        expect(view.webview.html).toContain('.file-container-table .file-container-card { padding: 0; border: 0; border-top: 1px solid var(--outline);');
        expect(view.webview.html).toContain('.file-container-card .service-name { display: block; flex: 1 1 auto; min-width: 0; overflow: hidden; overflow-wrap: normal; text-overflow: ellipsis; white-space: nowrap;');
        expect(view.webview.html).toContain('.file-container-table-header, .file-container-main-row { display: grid; grid-template-columns: minmax(0, 1fr) auto auto;');
        expect(view.webview.html).toContain('.file-card-actions { display: flex; align-items: center; justify-content: center;');
        expect(view.webview.html).toContain('.file-expiration-row { display: grid; justify-items: center;');
        expect(view.webview.html).toContain('border-radius: 999px; color: var(--primary);');
        const activeCard = view.webview.html.match(/<article class="container-card file-container-card" data-service-id="file-active"[\s\S]*?<\/article>/)?.[0] ?? '';
        const runningCard = view.webview.html.match(/<article class="container-card file-container-card" data-service-id="file-running"[\s\S]*?<\/article>/)?.[0] ?? '';
        const nearExpiryCard = view.webview.html.match(/<article class="container-card file-container-card" data-service-id="file-near-expiry"[\s\S]*?<\/article>/)?.[0] ?? '';
        const expiredCard = view.webview.html.match(/<article class="container-card file-container-card" data-service-id="file-expired"[\s\S]*?<\/article>/)?.[0] ?? '';
        expect((activeCard.match(/<button\b/g) ?? [])).toHaveLength(3);
        expect(runningCard).not.toContain('class="expiration-status');
        expect(expiredCard).toContain('title="expired-user/expired-repo">expired-user/expired-repo</strong>');
        expect(nearExpiryCard).toContain('class="expiration-status warning">此云端服务剩余有效时间不足 1 小时');
        expect(activeCard).toContain('class="file-container-main-row" role="row"');
        expect(activeCard).toContain('class="file-expiration-row" role="row"');
        expect(activeCard).toContain('class="file-expiration-cell" role="cell" aria-colspan="3"');
        expect(activeCard).toContain('class="file-card-actions" role="cell"');
        expect(activeCard).toContain('class="action-button file-share-button');
        expect(activeCard).toMatch(/data-action="rebuildExpiredContainer"[\s\S]*?data-action="openContainerFileShare"/);
        expect(activeCard).toMatch(/class="file-container-main-row"[\s\S]*?class="file-expiration-row"/);
        expect(activeCard).not.toContain('file-container-details');
        expect(activeCard).not.toContain('服务 ID:');
        expect(activeCard).not.toContain('Gitee:');
        expect(activeCard).not.toContain('仓库:');
        expect(activeCard).not.toContain('分支:');
        expect(activeCard).not.toContain('Git:');
        expect(activeCard).not.toContain('-- / --');
        expect(activeCard).not.toContain('data-action="connect"');

        view.fireMessage({ command: 'copyServiceId', serviceId: 'file-active', requestId: 'copy-file-service-id' });
        await flushMessages();
        expect(vscode.env.clipboard.writeText).toHaveBeenCalledWith('file-active');
        expect(vscode.window.showInformationMessage).not.toHaveBeenCalledWith('云端沙箱标识码已复制，请按需联系支持人员获取帮助');
    });

    it('offers queueing to the status-bar command without a resolved sidebar', async () => {
        const userApi = createUserApi(false);
        vi.mocked(userApi.createContainer).mockRejectedValue(globalLimitError());
        const config = createConfig();
        const initializationPoller = { initialize: vi.fn() };
        const publicApi = createPublicUserContainerApi({
            userIdProvider: { getCurrentUserId: async () => 'user-1' },
            getSettings: () => settings('https://api.example.test'),
            userApiFactory: () => userApi,
            initializationPoller,
        });
        const inputs = ['https://gitee.com/alice/demo.git', 'develop'];
        const provider = createProvider({ userApi, publicApi, config, showInputBox: async () => inputs.shift() });
        vscode.window.showInformationMessage.mockResolvedValue('确认' as never);

        await provider.createContainerFromPrompt();

        expect(vscode.window.showInformationMessage).toHaveBeenCalledExactlyOnceWith(
            '',
            {
                modal: true,
                detail: '当前云端沙箱数量已达到上限，是否加入排队等候？\n\n排队期间请勿重复创建云端沙箱，并保持工作台的运行。',
            },
            '确认',
        );
        const request = vi.mocked(userApi.createContainer).mock.calls[0][0];
        expect(request).toMatchObject({ user_id: 'user-1', type: 'testagent_cloud', gitee_repository: 'demo', gitee_branch: 'develop' });
        expect(userApi.enqueueContainer).toHaveBeenCalledExactlyOnceWith(request);
        expect(initializationPoller.initialize).not.toHaveBeenCalled();
        expect(config.write).not.toHaveBeenCalled();
        expect(vscode.window.showErrorMessage).not.toHaveBeenCalled();
    });

    it('offers queueing for a rebuild with just type, from and user ID, then refreshes the queue', async () => {
        const userApi = createUserApi(false);
        vi.mocked(userApi.getContainerFiles).mockResolvedValue({ containers: [fileContainer('old', { type: 'autotest_cloud', status: 'expired' })] });
        vi.mocked(userApi.enqueueContainer).mockImplementation(async () => {
            vi.mocked(userApi.listWaitingQueue).mockResolvedValue([{ service_id: 'queued', waiting_ahead: 0 }]);
            return { service_id: 'queued' };
        });
        const publicApi = createPublicApi();
        vi.mocked(publicApi.createContainer).mockRejectedValue(globalLimitError());
        const view = createWebviewView();
        const config = createConfig();
        const provider = createProvider({ userApi, publicApi, config });
        vscode.window.showInformationMessage.mockResolvedValue('确认' as never);
        await provider.resolveWebviewView(view as never);
        view.fireMessage({ command: 'toggleContainerFiles' });
        await flushMessages();
        view.fireMessage({ command: 'rebuildExpiredContainer', serviceId: 'old' });
        await flushMessages();

        expect(userApi.enqueueContainer).toHaveBeenCalledExactlyOnceWith({ user_id: 'user-1', type: 'autotest_cloud', from: 'old' });
        expect(view.webview.postMessage).toHaveBeenCalledWith({ command: 'waitingQueue', text: '已在排队等候创建云端沙箱，前方剩余 0 个，请耐心等候' });
        expect(config.write).not.toHaveBeenCalled();
        expect(vscode.window.showErrorMessage).not.toHaveBeenCalled();
        expect(vscode.window.showInformationMessage).toHaveBeenCalledTimes(2);
    });

    it('silently dismisses the queue offer and reports enqueue errors only as non-modal notifications', async () => {
        const userApi = createUserApi(false);
        const publicApi = createPublicApi();
        vi.mocked(publicApi.createContainer).mockRejectedValue(globalLimitError());
        vi.mocked(userApi.enqueueContainer).mockRejectedValue(new Error('排队队列已达上限'));
        const provider = createProvider({ userApi, publicApi, showQuickPick: async items => items.find(item => item.type === 'no') ?? items[0] });
        const view = createWebviewView();
        await provider.resolveWebviewView(view as never);
        view.fireMessage({ command: 'create' });
        await flushMessages();
        expect(userApi.enqueueContainer).not.toHaveBeenCalled();
        expect(vscode.window.showErrorMessage).not.toHaveBeenCalled();
        vscode.window.showInformationMessage.mockResolvedValue('确认' as never);
        view.fireMessage({ command: 'create' });
        await flushMessages();
        expect(userApi.enqueueContainer).toHaveBeenCalledExactlyOnceWith({ user_id: 'user-1', type: 'testagent_cloud' });
        expect(vscode.window.showErrorMessage).toHaveBeenCalledExactlyOnceWith('加入排队队列失败：排队队列已达上限');
    });

    it.each([
        ['container_personal_limit_reached', 409, '/user/containers'],
        ['container_mode_limit_reached', 409, '/user/containers'],
        ['limit_reached', 409, '/user/containers'],
        ['container_global_limit_reached', 400, '/user/containers'],
        ['container_global_limit_reached', 409, '/user/containers/queue'],
    ] as const)('keeps the normal error for %s %i %s', async (code, status, path) => {
        const publicApi = createPublicApi();
        vi.mocked(publicApi.createContainer).mockRejectedValue(new RestClientError('http', code, '已达到上限', status, undefined, { method: 'POST', path }));
        const provider = createProvider({ publicApi, showQuickPick: selectDefaultImageWithoutGitee() });
        await provider.createContainerFromPrompt();
        expect(vscode.window.showInformationMessage).not.toHaveBeenCalled();
        expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(expect.stringContaining('已达到上限'), { modal: true }, '复制');
    });

    it('refreshes the queue independently, ignores stale results and hides it on failures or malformed responses', async () => {
        const userApi = createUserApi(false);
        let resolveSlow!: (items: { service_id: string; waiting_ahead: number }[]) => void;
        const list = vi.mocked(userApi.listWaitingQueue);
        list.mockImplementationOnce(() => new Promise(resolve => { resolveSlow = resolve; }));
        const provider = createProvider({ userApi });
        const view = createWebviewView();
        await provider.resolveWebviewView(view as never);
        await flushMessages();
        const html = view.webview.html;
        expect(html).toContain('data-empty-state');
        expect(html).toMatch(/data-search-panel[\s\S]*data-queue-dock hidden[\s\S]*title="双击取消全部的排队请求"[\s\S]*<section class="container-list">/);
        expect(html).toContain('.queue-dock { position: sticky;');
        expect(html).toMatch(/prefers-reduced-motion: no-preference[\s\S]*animation: queue-arrive \.26s ease-out;/);
        expect(list).toHaveBeenCalledExactlyOnceWith('user-1');
        await provider.refreshWaitingQueue({ userId: 'user-1', backendApiUrl: 'https://api.example.test' });
        expect(list).toHaveBeenCalledOnce();
        list.mockResolvedValue([{ service_id: 'b', waiting_ahead: 4 }, { service_id: 'a', waiting_ahead: 1 }]);
        await provider.refreshWaitingQueue();
        resolveSlow([]);
        await flushMessages();
        const text = '已提交 2 个排队等候请求，前方剩余 1 个，请耐心等候';
        expect(view.webview.postMessage).toHaveBeenCalledExactlyOnceWith({ command: 'waitingQueue', text });
        await provider.refreshWaitingQueue();
        expect(view.webview.postMessage).toHaveBeenCalledOnce();
        view.fireMessage({ command: 'waitingQueueReady' });
        expect(view.webview.postMessage).toHaveBeenLastCalledWith({ command: 'waitingQueue', text, replay: true });
        list.mockRejectedValueOnce(new Error('timeout'));
        await provider.refreshWaitingQueue();
        expect(view.webview.postMessage).toHaveBeenLastCalledWith({ command: 'waitingQueue', text: '' });
        await provider.refreshWaitingQueue();
        list.mockResolvedValueOnce([{ service_id: 'bad', waiting_ahead: -1 }]);
        await provider.refreshWaitingQueue();
        expect(view.webview.postMessage).toHaveBeenLastCalledWith({ command: 'waitingQueue', text: '' });
        expect(view.webview.html).toBe(html);
        expect(vscode.window.showErrorMessage).not.toHaveBeenCalled();
    });

    it('discards queue results on account changes and disposal, and skips queries on the file page', async () => {
        const userApi = createUserApi(false);
        const list = vi.mocked(userApi.listWaitingQueue);
        list.mockResolvedValue([{ service_id: 'q', waiting_ahead: 3 }]);
        let userId = 'user-1';
        const provider = createProvider({ userApi, userIdProvider: { getCurrentUserId: async () => userId } });
        const view = createWebviewView();
        await provider.resolveWebviewView(view as never);
        await flushMessages();
        expect(view.webview.postMessage).toHaveBeenCalledWith({ command: 'waitingQueue', text: '已在排队等候创建云端沙箱，前方剩余 3 个，请耐心等候' });
        userId = 'user-2';
        await provider.refreshWaitingQueue({ userId: 'user-1', backendApiUrl: 'https://api.example.test' });
        expect(view.webview.postMessage).toHaveBeenLastCalledWith({ command: 'waitingQueue', text: '' });
        view.fireMessage({ command: 'toggleContainerFiles' });
        await flushMessages();
        await provider.refreshWaitingQueue();
        expect(list).toHaveBeenCalledTimes(2);
        expect(view.webview.html).not.toContain('data-queue-dock hidden');
        view.fireMessage({ command: 'returnToServices' });
        await flushMessages();
        expect(list).toHaveBeenLastCalledWith('user-2');
        view.webview.postMessage.mockClear();
        const pending = provider.refreshWaitingQueue({ userId, backendApiUrl: 'https://api.example.test' });
        view.dispose();
        await pending;
        expect(view.webview.postMessage).not.toHaveBeenCalled();
    });

    it('keeps cancellation errors non-modal and never cancels for a different user', async () => {
        const userApi = createUserApi(false);
        vi.mocked(userApi.listWaitingQueue).mockResolvedValue([{ service_id: 'first', waiting_ahead: 1 }]);
        vi.mocked(userApi.deleteWaitingQueue).mockRejectedValue(new Error('网络异常'));
        let userId = 'user-1';
        const provider = createProvider({ userApi, userIdProvider: { getCurrentUserId: async () => userId } });
        const view = createWebviewView();
        await provider.resolveWebviewView(view as never);
        await flushMessages();
        vscode.window.showInformationMessage.mockResolvedValue('确认' as never);
        view.fireMessage({ command: 'cancelWaitingQueue' });
        await flushMessages();
        expect(vscode.window.showErrorMessage).toHaveBeenCalledExactlyOnceWith('取消排队请求失败：网络异常');
        view.fireMessage({ command: 'cancelWaitingQueue' });
        userId = 'user-2';
        await flushMessages();
        expect(userApi.deleteWaitingQueue).toHaveBeenCalledExactlyOnceWith({ user_id: 'user-1', max_count: 1000 });
    });

    it('confirms a single cancellation for all entries, ignores duplicates, and refreshes after deletion', async () => {
        const userApi = createUserApi(false);
        vi.mocked(userApi.listWaitingQueue).mockResolvedValueOnce([{ service_id: 'first', waiting_ahead: 4 }]);
        const provider = createProvider({ userApi });
        const view = createWebviewView();
        await provider.resolveWebviewView(view as never);
        await flushMessages();
        view.fireMessage({ command: 'cancelWaitingQueue' });
        await flushMessages();
        expect(userApi.deleteWaitingQueue).not.toHaveBeenCalled();
        vscode.window.showInformationMessage.mockResolvedValue('确认' as never);
        view.fireMessage({ command: 'cancelWaitingQueue', requestId: '1' });
        view.fireMessage({ command: 'cancelWaitingQueue', requestId: '2' });
        await flushMessages();
        expect(vscode.window.showInformationMessage).toHaveBeenCalledTimes(2);
        expect(vscode.window.showInformationMessage).toHaveBeenLastCalledWith('是否取消全部的排队请求？', { modal: true }, '确认');
        expect(userApi.deleteWaitingQueue).toHaveBeenCalledExactlyOnceWith({ user_id: 'user-1', max_count: 1000 });
        expect(userApi.listWaitingQueue).toHaveBeenCalledTimes(2);
        expect(view.webview.postMessage).toHaveBeenCalledWith({ command: 'waitingQueue', text: '' });
    });

    it('rebuilds an expired C104 record through the public API after confirmation and returns to services first', async () => {
        const userApi = createUserApi(false);
        userApi.getContainerFiles = vi.fn(async () => ({
            containers: [fileContainer('expired-rebuild', {
                type: 'autotest_cloud',
                status: 'expired',
                gitee_user: 'old-user',
                gitee_repository: 'old-repository',
            })],
        }));
        const view = createWebviewView();
        let pageAtCreate: string | undefined;
        const publicApi = createPublicApi(userApi);
        publicApi.createContainer = vi.fn(async () => {
            pageAtCreate = view.webview.html;
            return {
                service_id: 'replacement-service',
                status: 'pending',
                endpoint: '10.0.0.5:22',
                auto_test_id: null,
                source_business_id: null,
                task_type: null,
            } as never;
        });
        const showQuickPick = vi.fn(async (items: readonly ContainerTypeChoice[]) => items[0]);
        const showInputBox = vi.fn(async () => undefined);
        const config = createConfig();
        const provider = createProvider({ userApi, publicApi, config, view, showQuickPick, showInputBox });
        vscode.window.showInformationMessage.mockResolvedValue('确认' as never);

        await provider.resolveWebviewView(view as never);
        view.fireMessage({ command: 'toggleContainerFiles', requestId: 'open-expired-rebuild' });
        await flushMessages();
        view.fireMessage({ command: 'rebuildExpiredContainer', serviceId: 'expired-rebuild', requestId: 'rebuild-expired-1' });
        await vi.waitFor(() => expect(publicApi.createContainer).toHaveBeenCalledOnce());
        await flushMessages();

        expect(vscode.window.showInformationMessage).toHaveBeenCalledWith(
            '即将基于旧的历史产物数据创建新的云端沙箱\n请确认是否重建？',
            { modal: true },
            '确认',
        );
        expect(pageAtCreate).toContain('data-sidebar-page="services"');
        expect(publicApi.createContainer).toHaveBeenCalledWith({
            plugin_id: 'test-tech.tscode-remote-ssh',
            type: 'autotest_cloud',
            from: 'expired-rebuild',
        }, expect.anything());
        expect(JSON.stringify(vi.mocked(publicApi.createContainer).mock.calls)).not.toMatch(/gitee/i);
        expect(showQuickPick).not.toHaveBeenCalled();
        expect(showInputBox).not.toHaveBeenCalled();
        expect(config.upsertContainer).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
            serviceId: 'replacement-service',
            host: 'old-user/old-repository',
        }), expect.anything());
    });

    it('leaves the artifact page unchanged when rebuild is cancelled and rejects forged or invalid requests', async () => {
        const userApi = createUserApi(false);
        userApi.getContainerFiles = vi.fn(async () => ({
            containers: [
                fileContainer('running-record', { status: 'running' }),
                fileContainer('invalid-type-record', { status: 'expired', type: 'unknown_cloud' as never }),
                fileContainer('expired-record', { status: 'expired' }),
            ],
        }));
        const view = createWebviewView();
        const publicApi = createPublicApi(userApi);
        const provider = createProvider({ userApi, publicApi, view });
        vscode.window.showInformationMessage.mockResolvedValue(undefined);

        await provider.resolveWebviewView(view as never);
        view.fireMessage({ command: 'toggleContainerFiles', requestId: 'open-rebuild-cancel' });
        await flushMessages();
        view.fireMessage({ command: 'rebuildExpiredContainer', serviceId: 'running-record', requestId: 'forged-running' });
        view.fireMessage({ command: 'rebuildExpiredContainer', serviceId: 'invalid-type-record', requestId: 'forged-type' });
        view.fireMessage({ command: 'rebuildExpiredContainer', serviceId: 'missing-record', requestId: 'forged-missing' });
        await flushMessages();

        expect(vscode.window.showInformationMessage).not.toHaveBeenCalled();
        expect(publicApi.createContainer).not.toHaveBeenCalled();

        view.fireMessage({ command: 'rebuildExpiredContainer', serviceId: 'expired-record', requestId: 'cancel-rebuild' });
        await flushMessages();
        expect(vscode.window.showInformationMessage).toHaveBeenCalledWith(
            '即将基于旧的历史产物数据创建新的云端沙箱\n请确认是否重建？',
            { modal: true },
            '确认',
        );
        expect(view.webview.html).toContain('data-sidebar-page="files"');
        expect(publicApi.createContainer).not.toHaveBeenCalled();
    });

    it('revalidates the C104 record after confirmation and deduplicates repeated rebuild requests', async () => {
        const userApi = createUserApi(false);
        userApi.getContainerFiles = vi.fn()
            .mockResolvedValueOnce({ containers: [fileContainer('changing-record', { status: 'expired' })] })
            .mockResolvedValue({ containers: [fileContainer('changing-record', { status: 'running' })] });
        const view = createWebviewView();
        const publicApi = createPublicApi(userApi);
        const provider = createProvider({ userApi, publicApi, view });
        let resolveConfirmation!: (value: string | undefined) => void;
        vscode.window.showInformationMessage.mockImplementation(() => new Promise(resolve => { resolveConfirmation = resolve; }));

        await provider.resolveWebviewView(view as never);
        view.fireMessage({ command: 'toggleContainerFiles', requestId: 'open-rebuild-race' });
        await flushMessages();
        view.fireMessage({ command: 'rebuildExpiredContainer', serviceId: 'changing-record', requestId: 'duplicate-rebuild' });
        await vi.waitFor(() => expect(vscode.window.showInformationMessage).toHaveBeenCalledOnce());
        view.fireMessage({ command: 'rebuildExpiredContainer', serviceId: 'changing-record', requestId: 'duplicate-rebuild' });
        view.fireMessage({ command: 'refresh', requestId: 'refresh-during-confirmation' });
        await flushMessages();
        resolveConfirmation('确认');
        await flushMessages();
        await flushMessages();

        expect(vscode.window.showInformationMessage).toHaveBeenCalledOnce();
        expect(publicApi.createContainer).not.toHaveBeenCalled();
        expect(view.webview.html).toContain('data-sidebar-page="files"');
    });

    it('ignores a stale confirmation after leaving and reopening the artifact page', async () => {
        const userApi = createUserApi(false);
        userApi.getContainerFiles = vi.fn(async () => ({ containers: [fileContainer('expired-record', { status: 'expired' })] }));
        const view = createWebviewView();
        const publicApi = createPublicApi(userApi);
        const provider = createProvider({ userApi, publicApi, view });
        let resolveConfirmation!: (value: string | undefined) => void;
        vscode.window.showInformationMessage.mockImplementation(() => new Promise(resolve => { resolveConfirmation = resolve; }));

        await provider.resolveWebviewView(view as never);
        view.fireMessage({ command: 'toggleContainerFiles' });
        await flushMessages();
        view.fireMessage({ command: 'rebuildExpiredContainer', serviceId: 'expired-record' });
        await vi.waitFor(() => expect(vscode.window.showInformationMessage).toHaveBeenCalledOnce());
        view.fireMessage({ command: 'returnToServices' });
        await flushMessages();
        view.fireMessage({ command: 'toggleContainerFiles' });
        await flushMessages();
        resolveConfirmation('确认');
        await flushMessages();

        expect(view.webview.html).toContain('data-sidebar-page="files"');
        expect(publicApi.createContainer).not.toHaveBeenCalled();
    });

    it('reports failures from the public API when rebuilding an expired C104 record', async () => {
        const userApi = createUserApi(false);
        userApi.getContainerFiles = vi.fn(async () => ({
            containers: [fileContainer('failed-rebuild', { status: 'expired' })],
        }));
        const view = createWebviewView();
        const publicApi = createPublicApi(userApi);
        publicApi.createContainer = vi.fn(async () => { throw new Error('rebuild create failed'); });
        const provider = createProvider({ userApi, publicApi, view });
        vscode.window.showInformationMessage.mockResolvedValue('确认' as never);

        await provider.resolveWebviewView(view as never);
        view.fireMessage({ command: 'toggleContainerFiles', requestId: 'open-rebuild-failure' });
        await flushMessages();
        view.fireMessage({ command: 'rebuildExpiredContainer', serviceId: 'failed-rebuild', requestId: 'failed-rebuild' });
        await vi.waitFor(() => expect(publicApi.createContainer).toHaveBeenCalledOnce());
        await flushMessages();

        expect(vscode.window.showErrorMessage).toHaveBeenCalledWith('rebuild create failed', { modal: true }, '复制');
    });

    it('falls back to Gitee names without suffixes when config names are unavailable', async () => {
        const userApi = createUserApi(true);
        userApi.getContainerFiles = vi.fn(async () => ({
            containers: [
                fileContainer('configured-name', { gitee_user: 'ignored-user', gitee_repository: 'ignored-repo' }),
                fileContainer('configured-host', { gitee_user: 'ignored-user', gitee_repository: 'ignored-repo' }),
                fileContainer('gitee-first', { gitee_user: ' alice ', gitee_repository: ' repo ' }),
                fileContainer('gitee-duplicate', { gitee_user: 'alice', gitee_repository: 'repo' }),
                fileContainer('gitee-expired', { status: 'expired', gitee_user: 'expired-user', gitee_repository: 'old-repo' }),
                fileContainer('missing-user', { gitee_user: '  ', gitee_repository: 'repo' }),
                fileContainer('missing-repository', { gitee_user: 'alice', gitee_repository: '' }),
            ],
        }));
        const config = createConfig([
            { ...configuredContainer('configured-name', 'ssh-name-host'), name: 'Configured Name' },
            configuredContainer('configured-host', 'Configured Host'),
        ]);
        const view = createWebviewView();
        const provider = createProvider({ userApi, config, view });

        await provider.resolveWebviewView(view as never);
        view.fireMessage({ command: 'toggleContainerFiles', requestId: 'files-open-name-fallback' });
        await flushMessages();

        const getCard = (serviceId: string): string => view.webview.html.match(
            new RegExp(`<article class="container-card file-container-card" data-service-id="${serviceId}"[\\s\\S]*?<\\/article>`),
        )?.[0] ?? '';
        expect(getCard('configured-name')).toContain('title="Configured Name">Configured Name</strong>');
        expect(getCard('configured-host')).toContain('title="Configured Host">Configured Host</strong>');
        expect(getCard('gitee-first')).toContain('title="alice/repo">alice/repo</strong>');
        expect(getCard('gitee-duplicate')).toContain('title="alice/repo">alice/repo</strong>');
        expect(view.webview.html).not.toContain('alice/repo(1)');
        expect(getCard('gitee-expired')).toContain('title="expired-user/old-repo">expired-user/old-repo</strong>');
        expect(getCard('missing-user')).toContain('title="sandbox">sandbox</strong>');
        expect(getCard('missing-repository')).toContain('title="sandbox">sandbox</strong>');
    });

    it('keeps the all-container page isolated from sync updates and returns through the same toolbar icon', async () => {
        const state = new SidebarSyncState();
        state.update({ containers: [syncedContainer('sync-original', 'running', true)], changed: false });
        const userApi = createUserApi(false);
        userApi.getContainerFiles = vi.fn(async () => ({ containers: [fileContainer('file-1')] }));
        const view = createWebviewView();
        const provider = createProvider({ state, userApi, view });

        await provider.resolveWebviewView(view as never);
        view.fireMessage({ command: 'toggleContainerFiles', requestId: 'files-open-isolated' });
        await flushMessages();
        expect(view.webview.html).toContain('data-service-id="file-1"');

        state.update({ containers: [syncedContainer('sync-latest', 'running', true)], changed: false });
        expect(view.webview.html).toContain('data-sidebar-page="files"');
        expect(view.webview.html).toContain('data-service-id="file-1"');
        expect(view.webview.html).not.toContain('data-service-id="sync-latest"');

        view.fireMessage({ command: 'returnToServices', requestId: 'files-return' });
        await flushMessages();
        expect(view.webview.html).toContain('data-sidebar-page="services"');
        expect(view.webview.html).toContain('data-service-id="sync-latest"');
        expect(userApi.getContainerFiles).toHaveBeenCalledOnce();
    });

    it('shows an initial loading state and an explicit empty state for an empty C104 response', async () => {
        let resolveFileList!: (response: { containers: UserContainerFileSummary[] }) => void;
        const userApi = createUserApi(false);
        userApi.getContainerFiles = vi.fn(() => new Promise<{ containers: UserContainerFileSummary[] }>(resolve => {
            resolveFileList = resolve;
        }));
        const view = createWebviewView();
        const provider = createProvider({ userApi, view });

        await provider.resolveWebviewView(view as never);
        view.fireMessage({ command: 'toggleContainerFiles', requestId: 'files-open-empty' });
        expect(view.webview.html).toContain('正在加载产物列表');
        await vi.waitFor(() => expect(userApi.getContainerFiles).toHaveBeenCalledOnce());
        resolveFileList({ containers: [] });
        await flushMessages();

        expect(view.webview.html).toContain('data-empty-state');
        expect(view.webview.html).toContain('当前没有有效的产物共享链接');
        expect(view.webview.html).not.toContain('class="container-files-group"');
    });

    it('automatically refreshes C104 while visible and stops polling when leaving the page', async () => {
        vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
        const userApi = createUserApi(false);
        userApi.getContainerFiles = vi.fn(async () => ({ containers: [fileContainer('file-auto-refresh')] }));
        const sync = { refresh: vi.fn(async () => ({ containers: [], changed: false })) };
        const view = createWebviewView();
        const provider = createProvider({ userApi, sync, view });

        await provider.resolveWebviewView(view as never);
        view.fireMessage({ command: 'toggleContainerFiles', requestId: 'files-auto-open' });
        await flushMessages();
        expect(userApi.getContainerFiles).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(5_000);
        expect(userApi.getContainerFiles).toHaveBeenCalledTimes(2);
        expect(sync.refresh).not.toHaveBeenCalled();

        view.fireVisibility(false);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(userApi.getContainerFiles).toHaveBeenCalledTimes(2);

        view.fireVisibility(true);
        await flushMessages();
        expect(userApi.getContainerFiles).toHaveBeenCalledTimes(3);
        await vi.advanceTimersByTimeAsync(5_000);
        expect(userApi.getContainerFiles).toHaveBeenCalledTimes(4);

        view.fireMessage({ command: 'returnToServices', requestId: 'files-auto-return' });
        await flushMessages();
        await vi.advanceTimersByTimeAsync(10_000);
        expect(userApi.getContainerFiles).toHaveBeenCalledTimes(4);
        expect(sync.refresh).not.toHaveBeenCalled();
    });

    it('can return to the service list while the initial C104 request is still pending', async () => {
        let resolveFileList!: (response: { containers: UserContainerFileSummary[] }) => void;
        const userApi = createUserApi(false);
        userApi.getContainerFiles = vi.fn(() => new Promise<{ containers: UserContainerFileSummary[] }>(resolve => {
            resolveFileList = resolve;
        }));
        const state = new SidebarSyncState();
        state.update({ containers: [syncedContainer('sync-service', 'running', true)], changed: false });
        const view = createWebviewView();
        const provider = createProvider({ state, userApi, view });

        await provider.resolveWebviewView(view as never);
        view.fireMessage({ command: 'toggleContainerFiles', requestId: 'files-open-pending' });
        await vi.waitFor(() => expect(userApi.getContainerFiles).toHaveBeenCalledOnce());
        expect(view.webview.html).toContain('data-action="returnToServices"');

        view.fireMessage({ command: 'returnToServices', requestId: 'files-return-pending' });
        await flushMessages();
        expect(view.webview.html).toContain('data-sidebar-page="services"');

        resolveFileList({ containers: [fileContainer('late-file-service')] });
        await flushMessages();
        expect(view.webview.html).toContain('data-service-id="sync-service"');
        expect(view.webview.html).not.toContain('data-service-id="late-file-service"');
    });

    it('shows retry after the first C104 request fails and restores the separate page on retry', async () => {
        const userApi = createUserApi(false);
        userApi.getContainerFiles = vi.fn()
            .mockRejectedValueOnce(new Error('temporary C104 failure'))
            .mockResolvedValueOnce({ containers: [fileContainer('file-recovered')] });
        const sync = { refresh: vi.fn(async () => ({ containers: [], changed: false })) };
        const view = createWebviewView();
        const provider = createProvider({ userApi, sync, view });

        await provider.resolveWebviewView(view as never);
        view.fireMessage({ command: 'toggleContainerFiles', requestId: 'files-open-failure' });
        await flushMessages();

        expect(view.webview.html).toContain('temporary C104 failure');
        expect(view.webview.html).toContain('data-action="retryContainerFiles"');
        expect(view.webview.html).not.toContain('class="error-page"');

        view.fireMessage({ command: 'retryContainerFiles', requestId: 'files-retry' });
        await flushMessages();
        expect(userApi.getContainerFiles).toHaveBeenCalledTimes(2);
        expect(view.webview.html).toContain('data-sidebar-page="files"');
        expect(view.webview.html).toContain('data-service-id="file-recovered"');
        expect(sync.refresh).not.toHaveBeenCalled();
    });

    it('preserves existing file records and reports a manual C104 refresh failure', async () => {
        const userApi = createUserApi(false);
        userApi.getContainerFiles = vi.fn()
            .mockResolvedValueOnce({ containers: [fileContainer('file-cached')] })
            .mockRejectedValueOnce(new Error('refresh unavailable'));
        const sync = { refresh: vi.fn(async () => ({ containers: [], changed: false })) };
        const view = createWebviewView();
        const provider = createProvider({ userApi, sync, view });

        await provider.resolveWebviewView(view as never);
        view.fireMessage({ command: 'toggleContainerFiles', requestId: 'files-open-cached' });
        await flushMessages();
        expect(view.webview.html).toContain('data-service-id="file-cached"');

        view.fireMessage({ command: 'refresh', requestId: 'files-refresh-failure' });
        await flushMessages();

        expect(userApi.getContainerFiles).toHaveBeenCalledTimes(2);
        expect(view.webview.html).toContain('data-service-id="file-cached"');
        expect(view.webview.html).toContain('refresh unavailable');
        expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(expect.stringContaining('刷新产物列表失败'));
        expect(sync.refresh).not.toHaveBeenCalled();
    });

    it('opens only valid HTTP(S) file-share URLs using their service IDs', async () => {
        const userApi = createUserApi(false);
        userApi.getContainerFiles = vi.fn(async () => ({
            containers: [
                fileContainer('file-link', { file_share_url: 'https://files.example.test/share/opaque-token' }),
                fileContainer('file-link-invalid', { file_share_url: 'javascript:alert(1)' }),
            ],
        }));
        const view = createWebviewView();
        const provider = createProvider({ userApi, view });

        await provider.resolveWebviewView(view as never);
        view.fireMessage({ command: 'toggleContainerFiles', requestId: 'files-open-link' });
        await flushMessages();
        view.fireMessage({ command: 'openContainerFileShare', serviceId: 'file-link', requestId: 'file-open-valid' });
        await flushMessages();
        view.fireMessage({ command: 'openContainerFileShare', serviceId: 'file-link-invalid', requestId: 'file-open-invalid' });
        await flushMessages();

        expect(vscode.commands.executeCommand).toHaveBeenCalledWith('simpleBrowser.show', 'https://files.example.test/share/opaque-token');
        expect(vscode.commands.executeCommand).toHaveBeenCalledTimes(1);
        expect(vscode.env.openExternal).not.toHaveBeenCalled();
        expect(view.webview.html).not.toContain('https://files.example.test/share/opaque-token');
        expect(view.webview.html).not.toContain('javascript:alert(1)');
    });

    it('renders local syncing cards before user initialization completes', async () => {
        const state = new SidebarSyncState();
        state.update({
            containers: [syncedContainer('syncing-1', 'syncing', false)],
            changed: false,
        });
        let resolveUserId: ((userId: string) => void) | undefined;
        const view = createWebviewView();
        const provider = createProvider({
            state,
            userIdProvider: {
                getCurrentUserId: () => new Promise<string>(resolve => {
                    resolveUserId = resolve;
                }),
            },
            view,
        });

        const resolving = provider.resolveWebviewView(view as never);
        await vi.waitFor(() => expect(view.webview.html).toContain('<span class="status-label">同步中</span>'));
        expect(view.webview.html).toContain('data-service-id="syncing-1"');
        expect(view.webview.html).toMatch(/data-action="connect" data-service-id="syncing-1" data-connectable="false" disabled>/);

        resolveUserId?.('user-1');
        await resolving;
    });

    it('keeps the error page when the initial sync fails after local cards render', async () => {
        const state = new SidebarSyncState();
        state.update({
            containers: [syncedContainer('syncing-1', 'syncing', false)],
            changed: false,
        });
        const view = createWebviewView();
        const provider = createProvider({ state, view });

        await provider.resolveWebviewView(view as never);
        expect(view.webview.html).toContain('<span class="status-label">同步中</span>');

        state.update({
            containers: [syncedContainer('syncing-1', 'unknown', false, undefined, {
                code: 'sync_failed',
                message: '获取服务清单失败',
            })],
            changed: false,
            error: { code: 'sync_failed', message: '获取服务清单失败' },
        });

        expect(view.webview.html).toContain('class="error-page"');
        expect(view.webview.html).toContain('获取服务清单失败');
        expect(view.webview.html).not.toContain('同步中');
    });

    it('overlays an administrator lifecycle operation and hides a transient sync error', async () => {
        const state = new SidebarSyncState();
        state.update({
            containers: [syncedContainer('container-1', 'running', true)],
            changed: false,
            error: { code: 'request_timeout', message: '状态查询超时' },
        });
        const operationRegistry = new ContainerOperationRegistry();
        operationRegistry.begin('container-1', 'stop', 'admin');
        const view = createWebviewView();
        const provider = createProvider({ state, operationRegistry });

        await provider.resolveWebviewView(view as never);

        expect(view.webview.html).toContain('status-dot pending');
        expect(view.webview.html).toContain('<span class="status-label">停止中</span>');
        expect(view.webview.html).not.toContain('状态查询超时');
        expect(view.webview.html).toMatch(/data-action="connect" data-service-id="container-1" data-connectable="false" disabled>/);
        expect(view.webview.html).toContain('status-pulse');
    });

    it('renders usage separators, threshold colors, and remaining expiration time', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-09-04T00:00:00.000Z'));
        const state = new SidebarSyncState();
        state.update({
            containers: [
                syncedContainer('healthy-usage', 'running', true, '2026-09-05T02:03:45.000Z', undefined, {
                    cpuUsage: 74.9,
                    memoryUsage: null,
                }),
                syncedContainer('critical-usage', 'running', true, '2026-09-04T01:00:00.000Z', undefined, {
                    cpuUsage: 90,
                    memoryUsage: 75,
                }),
            ],
            changed: false,
        });
        const view = createWebviewView();
        const provider = createProvider({ state, view });

        await provider.resolveWebviewView(view as never);

        expect(view.webview.html).toContain('&middot;</span>');
        expect(view.webview.html).toContain('usage-metric-low">CPU占用率 74.90%</span>');
        expect(view.webview.html).toContain('usage-metric-unavailable">内存使用率 --</span>');
        expect(view.webview.html).toContain('usage-metric-critical">CPU占用率 90.00%</span>');
        expect(view.webview.html).toContain('usage-metric-warning">内存使用率 75.00%</span>');
        expect(view.webview.html).toContain('expiration-status warning">服务剩余时间: 1天 2小时 3分钟</div>');
        expect(view.webview.html).toContain('expiration-status critical">服务剩余时间: 0天 1小时 0分钟</div>');
        expect(view.webview.html).toContain('.expiration-status { margin-top: 16px;');
        expect(view.webview.html.indexOf('expiration-status warning'))
            .toBeGreaterThan(view.webview.html.indexOf('class="card-actions"'));
    });

    it('renders all three session counters only for running initialized services', async () => {
        const state = new SidebarSyncState();
        const count = { total: 99, idle: 0, busy: 2, retry: 3, unknown: 94 };
        state.update({
            containers: [
                syncedContainer('eligible-session', 'running', true, undefined, undefined, undefined, {
                    gitFinStatus: 'initialized',
                    sessionCount: count,
                }),
                syncedContainer('pending-session', 'running', true, undefined, undefined, undefined, {
                    gitFinStatus: 'pending',
                    sessionCount: count,
                }),
                syncedContainer('stopped-session', 'stopped', true, undefined, undefined, undefined, {
                    gitFinStatus: 'initialized',
                    sessionCount: count,
                }),
                syncedContainer('missing-git-session', 'running', true, undefined, undefined, undefined, {
                    sessionCount: count,
                }),
            ],
            changed: false,
        });
        const view = createWebviewView();
        const provider = createProvider({ state, view });

        await provider.resolveWebviewView(view as never);

        const summaries = view.webview.html.match(/<div class="session-summary"[\s\S]*?<\/div>/g) ?? [];
        expect(summaries).toHaveLength(1);
        expect(summaries[0]).toContain('会话状态:');
        expect(summaries[0]).toContain('session-count-idle');
        expect(summaries[0]).toContain('已完成 0');
        expect(summaries[0]).toContain('进行中 2');
        expect(summaries[0]).toContain('重试中 3');
        expect(summaries[0]).not.toContain('99');
        expect(summaries[0]).not.toContain('94');
    });

    it('renders asynchronous session updates without waiting for or re-running the main sync', async () => {
        const state = new SidebarSyncState();
        state.update({
            containers: [syncedContainer('async-session', 'running', true, undefined, undefined, undefined, {
                gitFinStatus: 'initialized',
            })],
            changed: false,
        });
        const refresh = vi.fn(async () => ({ containers: [], changed: false }));
        const view = createWebviewView();
        const provider = createProvider({ state, sync: { refresh }, view });

        await provider.resolveWebviewView(view as never);
        expect(view.webview.html).not.toContain('<div class="session-summary"');

        state.updateSessionCount('async-session', { total: 1, idle: 0, busy: 1, retry: 0, unknown: 0 });

        expect(view.webview.html).toContain('进行中 1');
        expect(refresh).not.toHaveBeenCalled();
    });

    it('shows protection renewal warnings independently of status and emphasizes remaining time', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-09-04T00:00:00.000Z'));
        const state = new SidebarSyncState();
        state.update({
            containers: [
                syncedContainer('renewed-stopped', 'stopped', true, '2026-09-04T00:59:00.000Z', undefined, undefined, {
                    renewCount: 1,
                }),
                syncedContainer('renewed-no-expiry', 'failed', true, undefined, undefined, undefined, {
                    renewCount: 2,
                }),
                syncedContainer('not-renewed', 'running', true, '2026-09-04T00:30:00.000Z', undefined, undefined, {
                    renewCount: 0,
                }),
            ],
            changed: false,
        });
        const view = createWebviewView();
        const provider = createProvider({ state, view });

        await provider.resolveWebviewView(view as never);

        const stoppedCard = view.webview.html.match(/<article class="container-card" data-service-id="renewed-stopped"[\s\S]*?<\/article>/)?.[0] ?? '';
        const noExpiryCard = view.webview.html.match(/<article class="container-card" data-service-id="renewed-no-expiry"[\s\S]*?<\/article>/)?.[0] ?? '';
        const zeroCard = view.webview.html.match(/<article class="container-card" data-service-id="not-renewed"[\s\S]*?<\/article>/)?.[0] ?? '';
        expect(stoppedCard).toContain('此服务已被保护性自动续期，请及时取回您的云端资料。');
        expect(stoppedCard).toContain('expiration-status critical">服务剩余时间: 0天 0小时 59分钟</div>');
        expect(stoppedCard).toContain('class="renewal-notice"');
        expect(stoppedCard.indexOf('class="renewal-notice"'))
            .toBeLessThan(stoppedCard.indexOf('class="expiration-status critical"'));
        expect(stoppedCard).not.toContain('renewal-notice-expiration');
        expect(noExpiryCard).toContain('此服务已被保护性自动续期，请及时取回您的云端资料。');
        expect(noExpiryCard).not.toContain('服务剩余时间:');
        expect(zeroCard).not.toContain('保护性自动续期');
        expect(zeroCard).toContain('class="expiration-status critical"');
        expect(view.webview.html).toContain('.renewal-notice { display: flex; align-items: flex-start; gap: 7px; margin-top: 16px; color: var(--error); font-size: 12px; font-weight: 400; }');
        expect(view.webview.html).toContain('.renewal-notice + .expiration-status { margin-top: 4px; }');
    });

    it('renders only the cloud card in cloud mode', async () => {
        const view = createWebviewView();
        const provider = createProvider({
            cloudMode: true,
            view,
        });

        await provider.resolveWebviewView(view as never);

        expect(view.webview.html).toContain('当前已连接至 云端沙箱 服务中');
        expect(view.webview.html).toContain('.cloud-card { min-height: 150px; display: flex; align-items: center; justify-content: center; flex-direction: column; gap: 6px; padding: 14px; border: 2px solid var(--warning);');
        expect(view.webview.html).toContain('.cloud-card p { margin: 0 0 6px; color: var(--warning);');
        expect(view.webview.html).toContain('.cloud-card .action-button { width: 100%; max-width: 160px; max-height: 28px; padding: 0 12px; }');
        expect(view.webview.html).toContain('data-action="disconnect"');
        expect(view.webview.html).not.toContain('data-action="create"');
        expect(view.webview.html).not.toContain('data-action="refresh"');
        expect(view.webview.html).not.toContain('data-action="openConfig"');
        expect(view.webview.html).not.toMatch(/<button[^>]*data-search-action="open"/);
    });

    it('dispatches cloud disconnect without touching container APIs or config', async () => {
        const view = createWebviewView();
        const onDisconnect = vi.fn();
        const publicApi = createPublicApi();
        const config = createConfig();
        const provider = createProvider({
            cloudMode: true,
            view,
            onDisconnect,
            publicApi,
            config,
        });

        await provider.resolveWebviewView(view as never);
        view.fireMessage({ command: 'disconnect' });
        await flushMessages();

        expect(onDisconnect).toHaveBeenCalledOnce();
        expect(publicApi.deleteContainer).not.toHaveBeenCalled();
        expect(config.write).not.toHaveBeenCalled();
        expect(vscode.commands.executeCommand).not.toHaveBeenCalled();
    });

    it('rechecks cloud mode when the sidebar becomes visible again', async () => {
        let cloudMode = false;
        const view = createWebviewView();
        const getCloudMode = vi.fn(() => cloudMode);
        const provider = createProvider({ view, getCloudMode });

        await provider.resolveWebviewView(view as never);
        expect(view.webview.html).not.toContain('当前已连接至 云端沙箱 服务中');

        cloudMode = true;
        view.fireVisibility(true);
        await flushMessages();

        expect(getCloudMode).toHaveBeenCalledTimes(2);
        expect(view.webview.html).toContain('当前已连接至 云端沙箱 服务中');
        expect(view.webview.html).not.toContain('data-action="refresh"');
    });

    it('starts and stops polling when the mode changes', async () => {
        let cloudMode = false;
        const start = vi.fn();
        const stop = vi.fn();
        const view = createWebviewView();
        const getCloudMode = vi.fn(() => cloudMode);
        const provider = createProvider({
            view,
            getCloudMode,
            sync: {
                refresh: vi.fn(async () => ({ containers: [], changed: false })),
                start,
                stop,
            },
        });

        await provider.resolveWebviewView(view as never);
        cloudMode = true;
        view.fireVisibility(true);
        await flushMessages();
        cloudMode = false;
        view.fireVisibility(true);
        await flushMessages();

        expect(stop).toHaveBeenCalledOnce();
        expect(start).toHaveBeenCalledOnce();
    });

    it('refreshes cloud mode on demand after opening a remote connection', async () => {
        let cloudMode = false;
        const view = createWebviewView();
        const getCloudMode = vi.fn(() => cloudMode);
        const provider = createProvider({ view, getCloudMode });

        await provider.resolveWebviewView(view as never);
        cloudMode = true;
        await provider.refreshCloudMode();

        expect(getCloudMode).toHaveBeenCalledTimes(2);
        expect(view.webview.html).toContain('当前已连接至 云端沙箱 服务中');
    });

    it('renders a centered error without normal controls when configuration is invalid', async () => {
        const view = createWebviewView();
        const userIdProvider = { getCurrentUserId: vi.fn(async () => 'user-1') };
        const provider = createProvider({
            view,
            userIdProvider,
            getSettings: () => settings(''),
        });

        await provider.resolveWebviewView(view as never);

        expect(view.webview.html).toContain('未配置后端 云端沙箱 管理服务的 API 地址');
        expect(view.webview.html).toContain('error-page');
        const errorStyle = view.webview.html.match(/\.error-page \{[^}]+\}/)?.[0] ?? '';
        expect(errorStyle).toContain('min-height: calc(100vh - 40px)');
        expect(errorStyle).toContain('align-items: center');
        expect(errorStyle).toContain('justify-content: center');
        expect(errorStyle).not.toContain('border-radius');
        expect(errorStyle).not.toContain('background');
        expect(errorStyle).not.toContain('box-shadow');
        const retryButtonStyle = view.webview.html.match(/\.error-page \.action-button \{[^}]+\}/)?.[0] ?? '';
        expect(retryButtonStyle).toContain('height: 24px;');
        expect(retryButtonStyle).toContain('min-height: 24px;');
        expect(retryButtonStyle).toContain('flex: 0 0 auto;');
        expect(retryButtonStyle).toContain('padding: 0 8px;');
        expect(retryButtonStyle).toContain('line-height: 1;');
        expect(retryButtonStyle).toContain('border-radius: 8px;');
        expect(view.webview.html).not.toContain('.cloud-card, .error-page {');
        expect(view.webview.html).toContain('data-action="refresh"');
        expect(userIdProvider.getCurrentUserId).not.toHaveBeenCalled();
    });

    it('retries page preparation from the error page', async () => {
        let backendApiUrl = '';
        const view = createWebviewView();
        const provider = createProvider({ view, getSettings: () => settings(backendApiUrl) });

        await provider.resolveWebviewView(view as never);
        expect(view.webview.html).toContain('data-action="refresh"');

        backendApiUrl = 'https://api.example.test';
        view.fireMessage({ command: 'refresh', requestId: 'error-retry-1' });
        await flushMessages();

        expect(view.webview.html).not.toContain('未配置后端 云端沙箱 管理服务的 API 地址');
        expect(view.webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({
            action: 'refresh',
            requestId: 'error-retry-1',
            outcome: 'succeeded',
        }));
    });

    it('does not replace the webview when a scheduled refresh has no visible changes', async () => {
        const state = new SidebarSyncState();
        state.update({ containers: [], changed: false });
        const view = createWebviewView();
        const provider = createProvider({ state, view });

        await provider.resolveWebviewView(view as never);
        await flushMessages();
        const initialHtml = view.webview.html;

        state.update({ containers: [], changed: false });

        expect(view.webview.html).toBe(initialHtml);
    });

    it('routes only whitelisted messages and refreshes after user actions', async () => {
        const state = new SidebarSyncState();
        state.update({
            containers: [syncedContainer('container-1', 'running', true)],
            changed: false,
        });
        const userApi = createUserApi(false);
        const publicApi = createPublicApi();
        const sync = { refresh: vi.fn(async () => ({ containers: [], changed: false })) };
        const onConnect = vi.fn();
        const provider = createProvider({ state, userApi, publicApi, sync, onConnect, config: createConfig([configuredContainer('container-1')]) });
        const view = createWebviewView();
        await provider.resolveWebviewView(view as never);

        view.fireMessage({ command: 'connect', serviceId: 'container-1' });
        await flushMessages();
        view.fireMessage({ command: 'restart', serviceId: 'container-1' });
        await flushMessages();
        view.fireMessage({ command: 'delete', serviceId: 'container-1' });
        await flushMessages();
        view.fireMessage({ command: 'executeCommand', commandId: 'workbench.action.remote.close' });
        await flushMessages();

        expect(onConnect).toHaveBeenCalledWith('host-container-1');
        expect(publicApi.restartContainer).toHaveBeenCalledWith('container-1');
        expect(publicApi.deleteContainer).toHaveBeenCalledWith('container-1');
        expect(sync.refresh).toHaveBeenCalledTimes(2);
        expect(vscode.commands.executeCommand).not.toHaveBeenCalledWith('workbench.action.remote.close');
    });

    it('reads the current ServiceId config before connecting a service', async () => {
        const state = new SidebarSyncState();
        state.update({
            containers: [
                syncedContainer('slash-alias', 'running', true, undefined, undefined, undefined, { giteeRepository: 'repo' }),
                syncedContainer('space-alias', 'running', true),
            ],
            changed: false,
        });
        const onConnect = vi.fn();
        const config = createConfig([
            configuredContainer('slash-alias', 'alice/repo'),
            configuredContainer('space-alias', 'TestAgent Cloud Service'),
        ]);
        const provider = createProvider({ state, config, onConnect });
        const view = createWebviewView();
        await provider.resolveWebviewView(view as never);

        view.fireMessage({ command: 'connect', serviceId: 'slash-alias' });
        view.fireMessage({ command: 'connect', serviceId: 'space-alias' });
        await flushMessages();

        expect(onConnect).toHaveBeenNthCalledWith(1, 'alice/repo', 'repo');
        expect(onConnect).toHaveBeenNthCalledWith(2, 'TestAgent Cloud Service');
    });

    it('rejects a service when the current ServiceId endpoint is invalid', async () => {
        const state = new SidebarSyncState();
        state.update({
            containers: [syncedContainer('invalid-endpoint', 'running', true)],
            changed: false,
        });
        const onConnect = vi.fn();
        const config = createConfig([configuredContainer('invalid-endpoint', 'service alias', 'example.com')]);
        const provider = createProvider({ state, config, onConnect });
        const view = createWebviewView();
        await provider.resolveWebviewView(view as never);

        view.fireMessage({ command: 'connect', serviceId: 'invalid-endpoint' });
        await flushMessages();

        expect(onConnect).not.toHaveBeenCalled();
        expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(
            '服务 "invalid-endpoint" 的 endpoint 无效，必须是 IP:Port',
            { modal: true },
            '复制',
        );
    });

    it('ignores a duplicate request ID while a connection is in flight', async () => {
        let resolveConnect: (() => void) | undefined;
        const connect = new Promise<void>(resolve => {
            resolveConnect = resolve;
        });
        const onConnect = vi.fn(() => connect);
        const state = new SidebarSyncState();
        state.update({ containers: [syncedContainer('container-1', 'running', true)], changed: false });
        const provider = createProvider({
            state,
            config: createConfig([configuredContainer('container-1')]),
            onConnect,
        });
        const view = createWebviewView();
        await provider.resolveWebviewView(view as never);

        view.fireMessage({ command: 'connect', serviceId: 'container-1', requestId: 'request-1' });
        view.fireMessage({ command: 'connect', serviceId: 'container-1', requestId: 'request-1' });
        view.fireMessage({ command: 'connect', serviceId: 'container-1', requestId: 'request-2' });
        await vi.waitFor(() => expect(onConnect).toHaveBeenCalledOnce());
        expect(onConnect).toHaveBeenCalledWith('host-container-1');
        expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(
            '服务 "container-1" 正在执行操作，暂时无法连接',
            { modal: true },
            '复制',
        );

        resolveConnect?.();
        await flushMessages();
    });

    it('keeps a refresh action loading when state rendering occurs during the request', async () => {
        let resolveRefresh: ((value: ContainerSyncResult) => void) | undefined;
        const refresh = vi.fn(() => new Promise<ContainerSyncResult>(resolve => {
            resolveRefresh = resolve;
        }));
        const state = new SidebarSyncState();
        state.update({ containers: [], changed: false });
        const provider = createProvider({ state, sync: { refresh } });
        const view = createWebviewView();
        await provider.resolveWebviewView(view as never);

        view.fireMessage({ command: 'refresh', requestId: 'refresh-1' });
        await vi.waitFor(() => expect(refresh).toHaveBeenCalledOnce());
        expect(view.webview.html).toContain('class="icon-button is-loading" data-action="refresh"');

        state.update({ containers: [], changed: false });

        expect(view.webview.html).toContain('class="icon-button is-loading" data-action="refresh"');
        resolveRefresh?.({ containers: [], changed: false });
        await flushMessages();

        expect(view.webview.html).not.toContain('class="icon-button is-loading" data-action="refresh"');
        expect(view.webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({
            command: 'operationComplete',
            action: 'refresh',
            requestId: 'refresh-1',
            outcome: 'succeeded',
        }));
    });

    it('keeps the current message session after a visibility refresh', async () => {
        let resolveRefresh: ((value: ContainerSyncResult) => void) | undefined;
        const refresh = vi.fn(() => new Promise<ContainerSyncResult>(resolve => {
            resolveRefresh = resolve;
        }));
        const state = new SidebarSyncState();
        state.update({ containers: [], changed: false });
        const provider = createProvider({ state, sync: { refresh } });
        const view = createWebviewView();
        await provider.resolveWebviewView(view as never);

        view.fireMessage({ command: 'refresh', requestId: 'refresh-visibility-1' });
        await vi.waitFor(() => expect(refresh).toHaveBeenCalledOnce());
        view.fireVisibility(true);
        await flushMessages();

        resolveRefresh?.({ containers: [], changed: false });
        await flushMessages();

        expect(view.webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({
            command: 'operationComplete',
            action: 'refresh',
            requestId: 'refresh-visibility-1',
        }));
    });

    it('does not finish an old page initialization after the view is disposed', async () => {
        let resolveUserId: ((value: string) => void) | undefined;
        const userId = new Promise<string>(resolve => {
            resolveUserId = resolve;
        });
        const provider = createProvider({ userIdProvider: { getCurrentUserId: () => userId } });
        const view = createWebviewView();
        const resolving = provider.resolveWebviewView(view as never);

        view.dispose();
        resolveUserId?.('user-1');
        await resolving;

        expect(view.webview.options).toEqual({});
        expect(view.webview.html).toBe('');
    });

    it('keeps the newest administrator check when a visibility refresh overlaps it', async () => {
        let resolveFirstCheck: ((value: { admin: boolean; limit: 'user' | 'none' }) => void) | undefined;
        let resolveSecondCheck: ((value: { admin: boolean; limit: 'user' | 'none' }) => void) | undefined;
        const firstCheck = new Promise<{ admin: boolean; limit: 'user' | 'none' }>(resolve => {
            resolveFirstCheck = resolve;
        });
        const secondCheck = new Promise<{ admin: boolean; limit: 'user' | 'none' }>(resolve => {
            resolveSecondCheck = resolve;
        });
        const checkAdmin = vi.fn()
            .mockImplementationOnce(() => firstCheck)
            .mockImplementationOnce(() => secondCheck);
        const provider = createProvider({
            publicApi: {
                ...createPublicApi(),
                checkAdmin,
            },
        });
        const view = createWebviewView();
        await provider.resolveWebviewView(view as never);
        await vi.waitFor(() => expect(checkAdmin).toHaveBeenCalledOnce());

        view.fireVisibility(true);
        await vi.waitFor(() => expect(checkAdmin).toHaveBeenCalledTimes(2));
        resolveSecondCheck?.({ admin: true, limit: 'none' });
        await flushMessages();
        resolveFirstCheck?.({ admin: false, limit: 'user' });
        await flushMessages();

        expect(view.webview.html).toContain('data-action="openAdmin"');
    });

    it('allows connection only for running services', async () => {
        const state = new SidebarSyncState();
        state.update({
            containers: [
                syncedContainer('running-1', 'running', true),
                syncedContainer('stopped-1', 'stopped', true),
                syncedContainer('failed-1', 'failed', true),
                syncedContainer('pending-1', 'pending', true),
            ],
            changed: false,
        });
        const onConnect = vi.fn();
        const provider = createProvider({
            state,
            onConnect,
            config: createConfig([
                configuredContainer('running-1'),
                configuredContainer('stopped-1'),
                configuredContainer('failed-1'),
                configuredContainer('pending-1'),
            ]),
        });
        const view = createWebviewView();
        await provider.resolveWebviewView(view as never);

        for (const serviceId of ['running-1', 'stopped-1', 'failed-1', 'pending-1']) {
            view.fireMessage({ command: 'connect', serviceId });
            await flushMessages();
        }

        expect(onConnect).toHaveBeenCalledOnce();
        expect(onConnect).toHaveBeenCalledWith('host-running-1');
        expect(vscode.window.showErrorMessage).toHaveBeenCalledTimes(3);
    });

    it('does not restart a failed service', async () => {
        const state = new SidebarSyncState();
        state.update({
            containers: [syncedContainer('failed-1', 'failed', true)],
            changed: false,
        });
        const publicApi = createPublicApi();
        const provider = createProvider({ state, publicApi });
        const view = createWebviewView();
        await provider.resolveWebviewView(view as never);

        view.fireMessage({ command: 'restart', serviceId: 'failed-1' });
        await flushMessages();

        expect(publicApi.restartContainer).not.toHaveBeenCalled();
        expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(
            '服务 "failed-1" 处于失败状态，不能重启',
            { modal: true },
            '复制',
        );
    });

    it('blocks connection while a container restart is in progress', async () => {
        const state = new SidebarSyncState();
        state.update({
            containers: [syncedContainer('running-1', 'running', true)],
            changed: false,
        });
        const publicApi = createPublicApi();
        let releaseRestart: (() => void) | undefined;
        const restart = new Promise<void>(resolve => {
            releaseRestart = resolve;
        });
        publicApi.restartContainer = vi.fn(() => restart);
        const onConnect = vi.fn();
        const provider = createProvider({
            state,
            publicApi,
            onConnect,
            config: createConfig([configuredContainer('running-1')]),
        });
        const view = createWebviewView();
        await provider.resolveWebviewView(view as never);

        view.fireMessage({ command: 'restart', serviceId: 'running-1' });
        await vi.waitFor(() => expect(publicApi.restartContainer).toHaveBeenCalledOnce());
        expect(view.webview.html).toMatch(/data-action="connect" data-service-id="running-1" data-connectable="false" disabled>/);

        view.fireMessage({ command: 'connect', serviceId: 'running-1' });
        await flushMessages();

        expect(onConnect).not.toHaveBeenCalled();
        expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(
            expect.stringContaining('正在执行操作'),
            { modal: true },
            '复制',
        );

        releaseRestart?.();
        await flushMessages();
        expect(view.webview.html).toMatch(/data-action="connect" data-service-id="running-1" data-connectable="true">/);
    });

    it('allows refresh while the remote restart request is still pending', async () => {
        let resolveRestart: (() => void) | undefined;
        const publicApi = createPublicApi();
        publicApi.restartContainer = vi.fn(() => new Promise<void>(resolve => {
            resolveRestart = resolve;
        }));
        const refresh = vi.fn(async () => ({ containers: [], changed: false }));
        const state = new SidebarSyncState();
        state.update({ containers: [syncedContainer('refreshable-1', 'running', true)], changed: false });
        const provider = createProvider({
            state,
            publicApi,
            sync: { refresh },
        });
        const view = createWebviewView();
        await provider.resolveWebviewView(view as never);

        view.fireMessage({ command: 'restart', serviceId: 'refreshable-1', requestId: 'restart-refresh-1' });
        await vi.waitFor(() => expect(publicApi.restartContainer).toHaveBeenCalledOnce());
        view.fireMessage({ command: 'refresh', requestId: 'refresh-during-restart-1' });
        await vi.waitFor(() => expect(refresh).toHaveBeenCalledOnce());

        resolveRestart?.();
        await flushMessages();
    });

    it('allows another container to connect while the first container restarts', async () => {
        let resolveRestart: (() => void) | undefined;
        const publicApi = createPublicApi();
        publicApi.restartContainer = vi.fn(() => new Promise<void>(resolve => {
            resolveRestart = resolve;
        }));
        const onConnect = vi.fn(async () => undefined);
        const state = new SidebarSyncState();
        state.update({
            containers: [
                syncedContainer('restart-1', 'running', true),
                syncedContainer('connect-2', 'running', true),
            ],
            changed: false,
        });
        const operationRegistry = new ContainerOperationRegistry();
        const provider = createProvider({
            state,
            publicApi,
            operationRegistry,
            onConnect,
            config: createConfig([configuredContainer('restart-1'), configuredContainer('connect-2')]),
        });
        const view = createWebviewView();
        await provider.resolveWebviewView(view as never);

        view.fireMessage({ command: 'restart', serviceId: 'restart-1', requestId: 'restart-1' });
        await vi.waitFor(() => expect(publicApi.restartContainer).toHaveBeenCalledOnce());
        expect(view.webview.html).toMatch(/data-action="connect" data-service-id="connect-2" data-connectable="true">/);
        view.fireMessage({ command: 'connect', serviceId: 'connect-2', requestId: '1' });
        await vi.waitFor(() => expect(onConnect).toHaveBeenCalledOnce());

        expect(onConnect).toHaveBeenCalledWith('host-connect-2');
        resolveRestart?.();
        await flushMessages();
    });

    it('reports a cancelled connection without showing an error', async () => {
        const state = new SidebarSyncState();
        state.update({ containers: [syncedContainer('cancelled-1', 'running', true)], changed: false });
        const onConnect = vi.fn(async () => false);
        const view = createWebviewView();
        const provider = createProvider({
            state,
            view,
            onConnect,
            config: createConfig([configuredContainer('cancelled-1')]),
        });

        await provider.resolveWebviewView(view as never);
        view.fireMessage({ command: 'connect', serviceId: 'cancelled-1', requestId: 'cancelled-1' });
        await flushMessages();

        expect(onConnect).toHaveBeenCalledOnce();
        expect(vscode.window.showErrorMessage).not.toHaveBeenCalled();
        expect(view.webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({
            action: 'connect',
            requestId: 'cancelled-1',
            outcome: 'cancelled',
        }));
    });

    it('keeps lifecycle controls in reconciling until sync confirms the restart', async () => {
        const state = new SidebarSyncState();
        state.update({ containers: [syncedContainer('restarting-1', 'running', true)], changed: false });
        const operationRegistry = new ContainerOperationRegistry();
        const reconcileContainerOperation = vi.fn(async () => false);
        const publicApi = createPublicApi();
        const view = createWebviewView();
        const provider = createProvider({
            state,
            view,
            publicApi,
            operationRegistry,
            sync: {
                refresh: vi.fn(async () => ({ containers: [], changed: false })),
                reconcileContainerOperation,
            },
        });

        await provider.resolveWebviewView(view as never);
        view.fireMessage({ command: 'restart', serviceId: 'restarting-1', requestId: 'restart-1' });
        await flushMessages();

        expect(reconcileContainerOperation).toHaveBeenCalledOnce();
        expect(operationRegistry.get('restarting-1')?.phase).toBe('reconciling');
        expect(view.webview.html).toContain('重启中');
        expect(view.webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({
            action: 'restart',
            requestId: 'restart-1',
            outcome: 'pending',
        }));
        provider.dispose();
    });

    it('removes the local config entry after deleting a remote service', async () => {
        const state = new SidebarSyncState();
        state.update({
            containers: [syncedContainer('container-1', 'running', true)],
            changed: false,
        });
        const config = createConfig();
        const publicApi = createPublicApi();
        const staleResult = { containers: [syncedContainer('container-1', 'running', true)], changed: false };
        const sync = {
            refresh: vi.fn(async () => ({ containers: [], changed: false })),
            refreshAfterMutation: vi.fn(async () => {
                state.update(staleResult);
                return staleResult;
            }),
        };
        const provider = createProvider({ state, config, publicApi, sync });
        const view = createWebviewView();
        await provider.resolveWebviewView(view as never);

        view.fireMessage({ command: 'delete', serviceId: 'container-1' });
        await flushMessages();

        expect(publicApi.deleteContainer).toHaveBeenCalledWith('container-1');
        expect(config.removeContainer).toHaveBeenCalledWith(expect.anything(), 'container-1');
        expect(config.write).toHaveBeenCalledOnce();
        expect(sync.refreshAfterMutation).toHaveBeenCalledOnce();
        expect(view.webview.html).not.toContain('container-1');
    });

    it('marks container type badges and the sandbox access link', async () => {
        const state = new SidebarSyncState();
        state.update({
            containers: [
                syncedContainer('dev-1', 'running', true, undefined, undefined, undefined, {
                    containerType: 'testagent_cloud',
                }),
                syncedContainer('autotest-1', 'running', true, undefined, undefined, undefined, {
                    containerType: 'autotest_cloud',
                    novncUrl: 'http://127.0.0.1:59864/proxy/6080/vnc.html?host=127.0.0.1&port=59864&path=proxy/6080',
                }),
                syncedContainer('browser-1', 'running', true, undefined, undefined, undefined, {
                    containerType: 'testagent_cloud_chrome',
                }),
                syncedContainer('evaluation-1', 'running', true, undefined, undefined, undefined, {
                    containerType: 'evaluation_cloud',
                }),
            ],
            changed: false,
        });
        const view = createWebviewView();
        const provider = createProvider({ state, view });

        await provider.resolveWebviewView(view as never);

        expect(view.webview.html).toContain('type-badge-testagent');
        expect(view.webview.html).toContain('TestAgentCloud');
        expect(view.webview.html).toContain('type-badge-autotest');
        expect(view.webview.html).toContain('自动化跑批');
        expect(view.webview.html).toContain('type-badge-chrome');
        expect(view.webview.html).toContain('type-badge-unknown');
        expect(view.webview.html).toContain('未知类型');
        expect(view.webview.html).not.toContain('已停用类型');
        expect(view.webview.html).not.toContain('type-badge-evaluation');
        expect(view.webview.html).toContain('.type-badge-testagent { color: var(--vscode-textLink-foreground, #8ab4f8); }');
        expect(view.webview.html).toContain('.type-badge-chrome { color: var(--vscode-testing-iconPassed, #3fb950); }');
        expect(view.webview.html).not.toContain('.type-badge-evaluation');
        expect(view.webview.html).toContain('.type-badge-autotest { color: var(--vscode-charts-yellow, #e5c07b); }');
        expect(view.webview.html.match(/data-action="openNovnc"/g)).toHaveLength(1);
        expect(view.webview.html).toContain('访问沙箱浏览器');
    });

    it('opens the noVNC link in the built-in browser when sandbox access is clicked', async () => {
        const novncUrl = 'http://127.0.0.1:59864/proxy/6080/vnc.html?host=127.0.0.1&port=59864&path=proxy/6080';
        const state = new SidebarSyncState();
        state.update({
            containers: [syncedContainer('autotest-1', 'running', true, undefined, undefined, undefined, {
                containerType: 'autotest_cloud',
                novncUrl,
            })],
            changed: false,
        });
        const view = createWebviewView();
        const provider = createProvider({ state, view });
        await provider.resolveWebviewView(view as never);

        view.fireMessage({ command: 'openNovnc', serviceId: 'autotest-1' });
        await flushMessages();

        expect(vscode.commands.executeCommand).toHaveBeenCalledWith('simpleBrowser.show', `${novncUrl}&autoconnect=true`);
        expect(vscode.commands.executeCommand).toHaveBeenCalledWith('workbench.action.closeSidebar');
    });

    it('reports when the built-in browser rejects a noVNC link', async () => {
        const novncUrl = 'http://127.0.0.1:59864/proxy/6080/vnc.html';
        const state = new SidebarSyncState();
        state.update({
            containers: [syncedContainer('autotest-1', 'running', true, undefined, undefined, undefined, { novncUrl })],
            changed: false,
        });
        const view = createWebviewView();
        const provider = createProvider({ state, view });
        await provider.resolveWebviewView(view as never);

        vscode.commands.executeCommand.mockRejectedValueOnce(new Error('无法打开沙箱访问链接'));
        view.fireMessage({ command: 'openNovnc', serviceId: 'autotest-1', requestId: 'novnc-1' });
        await flushMessages();

        expect(vscode.window.showErrorMessage).toHaveBeenCalledWith('无法打开沙箱访问链接', { modal: true });
        expect(view.webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({
            action: 'openNovnc',
            requestId: 'novnc-1',
            outcome: 'failed',
        }));
    });

    it('shows the administrator entry only after /user/check grants access', async () => {
        const state = new SidebarSyncState();
        state.update({ containers: [], changed: false });
        const userApi = createUserApi(true);
        const onOpenAdmin = vi.fn();
        const onOpenConfig = vi.fn();
        const view = createWebviewView();
        const provider = createProvider({ state, userApi, onOpenAdmin, onOpenConfig, view });

        await provider.resolveWebviewView(view as never);
        await flushMessages();

        expect(view.webview.html).toContain('data-action="openAdmin"');
        expect(view.webview.html.indexOf('data-action="openAdmin"')).toBeLessThan(view.webview.html.indexOf('data-action="openConfig"'));
        expect(view.webview.html.indexOf('data-action="openConfig"')).toBeLessThan(view.webview.html.indexOf('data-action="refresh"'));
        view.fireMessage({ command: 'openAdmin' });
        await flushMessages();
        expect(onOpenAdmin).toHaveBeenCalledOnce();
        view.fireMessage({ command: 'openConfig' });
        await flushMessages();
        expect(onOpenConfig).toHaveBeenCalledOnce();
    });

    it('hides and rejects config-file access for non-admin users', async () => {
        const state = new SidebarSyncState();
        state.update({ containers: [], changed: false });
        const userApi = createUserApi(false);
        const onOpenConfig = vi.fn();
        const view = createWebviewView();
        const provider = createProvider({ state, userApi, onOpenConfig, view });

        await provider.resolveWebviewView(view as never);
        await flushMessages();

        expect(view.webview.html).not.toContain('data-action="openConfig"');
        view.fireMessage({ command: 'openConfig' });
        await flushMessages();

        expect(onOpenConfig).not.toHaveBeenCalled();
        expect(vscode.window.showErrorMessage).toHaveBeenCalledWith('当前用户没有管理员权限', { modal: true }, '复制');
        await expect(provider.openConfigFile()).rejects.toThrow('当前用户没有管理员权限');
        expect(onOpenConfig).not.toHaveBeenCalled();
    });

    it('waits for the administrator page to finish opening', async () => {
        let resolveOpen: (() => void) | undefined;
        const onOpenAdmin = vi.fn(() => new Promise<void>(resolve => {
            resolveOpen = resolve;
        }));
        const state = new SidebarSyncState();
        state.update({ containers: [], changed: false });
        const userApi = createUserApi(true);
        const view = createWebviewView();
        const provider = createProvider({ state, userApi, onOpenAdmin, view });

        await provider.resolveWebviewView(view as never);
        await flushMessages();
        view.fireMessage({ command: 'openAdmin', requestId: 'admin-1' });
        await flushMessages();

        expect(onOpenAdmin).toHaveBeenCalledOnce();
        expect(view.webview.postMessage).not.toHaveBeenCalled();

        resolveOpen?.();
        await flushMessages();

        expect(view.webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({
            action: 'openAdmin',
            requestId: 'admin-1',
            outcome: 'succeeded',
        }));
    });

    it('removes a history entry locally without calling a remote delete API', async () => {
        const state = new SidebarSyncState();
        state.update({
            containers: [syncedContainer('history-1', 'missing', false, '2026-09-01T00:00:00.000Z')],
            changed: false,
        });
        const config = createConfig();
        const publicApi = createPublicApi();
        const sync = { refresh: vi.fn(async () => ({ containers: [], changed: false })) };
        const provider = createProvider({ state, config, publicApi, sync });
        const view = createWebviewView();
        await provider.resolveWebviewView(view as never);

        view.fireMessage({ command: 'removeHistory', serviceId: 'history-1' });
        await flushMessages();

        expect(config.removeContainer).toHaveBeenCalledWith(expect.anything(), 'history-1');
        expect(config.write).toHaveBeenCalledOnce();
        expect(publicApi.deleteContainer).not.toHaveBeenCalled();
    });

    it('clears all expired local entries without calling a remote delete API', async () => {
        const state = new SidebarSyncState();
        state.update({
            containers: [
                syncedContainer('history-1', 'missing', false, '2026-09-01T00:00:00.000Z'),
                syncedContainer('history-2', 'missing', false, '2026-09-02T00:00:00.000Z'),
            ],
            changed: false,
        });
        const config = createConfig([
            { ...configuredContainer('history-1'), expiresAt: '2026-09-01T00:00:00.000Z' },
            { ...configuredContainer('history-2'), expiresAt: '2026-09-02T00:00:00.000Z' },
            configuredContainer('active-1'),
        ]);
        const publicApi = createPublicApi();
        const sync = { refresh: vi.fn(async () => ({ containers: [], changed: false })) };
        const provider = createProvider({ state, config, publicApi, sync });
        const view = createWebviewView();
        await provider.resolveWebviewView(view as never);

        view.fireMessage({ command: 'clearExpired' });
        await flushMessages();

        expect(config.removeContainer).toHaveBeenNthCalledWith(1, expect.anything(), 'history-1');
        expect(config.removeContainer).toHaveBeenNthCalledWith(2, expect.anything(), 'history-2');
        expect(config.write).toHaveBeenCalledOnce();
        expect(publicApi.deleteContainer).not.toHaveBeenCalled();
        expect(sync.refresh).toHaveBeenCalledOnce();
    });

    it('shows the deletion banner only for a service missing from the cloud', async () => {
        const state = new SidebarSyncState();
        state.update({
            containers: [
                syncedContainer('active-with-expiration', 'running', true, '2026-09-02T00:00:00.000Z'),
                syncedContainer('deleted-in-cloud', 'missing', false, '2026-09-02T00:00:00.000Z'),
            ],
            changed: false,
        });
        const view = createWebviewView();
        const provider = createProvider({ state, view });

        await provider.resolveWebviewView(view as never);

        expect(view.webview.html.match(/<div class="history-warning"/g)).toHaveLength(1);
        expect(view.webview.html).toContain('data-service-id="deleted-in-cloud"');
    });

    it('creates a user container, validates its endpoint, and writes only user fields', async () => {
        const state = new SidebarSyncState();
        state.update({ containers: [], changed: false });
        const config = createConfig([configuredContainer('existing-service', 'alice/repo')]);
        const publicApi = createPublicApi();
        const userApi = createUserApi(false);
        publicApi.createContainer = vi.fn(async () => ({
            container_id: 'physical-created-1',
            service_id: 'service-created-1',
            status: 'pending',
            endpoint: '10.0.0.5:2222',
        } as never));
        const values = ['https://gitee.com/alice/repo.git', 'main'];
        const inputBoxOptions: import('vscode').InputBoxOptions[] = [];
        const showInputBox = vi.fn(async (options: import('vscode').InputBoxOptions) => {
            inputBoxOptions.push(options);
            return values.shift();
        });
        const showQuickPick = vi.fn(async (items: readonly ContainerTypeChoice[]) => items[0]);
        const sync = { refresh: vi.fn(async () => ({ containers: [], changed: false })) };
        const provider = createProvider({ state, config, publicApi, userApi, sync, showInputBox, showQuickPick });
        const view = createWebviewView();
        await provider.resolveWebviewView(view as never);

        expect(view.webview.html).toContain('data-action="create"');
        view.fireMessage({ command: 'create', requestId: 'create-1' });
        await flushMessages();

        expect(publicApi.createContainer).toHaveBeenCalledWith({
            plugin_id: 'test-tech.tscode-remote-ssh',
            type: 'testagent_cloud',
            gitee_url: 'https://gitee.com',
            gitee_user: 'alice',
            gitee_repository: 'repo',
            gitee_branch: 'main',
        }, { initializationSignal: expect.any(AbortSignal) });
        expect(showInputBox).toHaveBeenNthCalledWith(1, expect.objectContaining({
            prompt: '码云仓库地址 (HTTP协议)',
            ignoreFocusOut: true,
        }));
        expect(showInputBox).toHaveBeenNthCalledWith(2, expect.objectContaining({
            prompt: '码云分支 (可选)',
            ignoreFocusOut: true,
        }));
        const branchInputOptions = inputBoxOptions[1];
        expect(branchInputOptions.validateInput?.('bad branch')).toBe('码云分支格式错误，请输入正确的分支名');
        expect(branchInputOptions.validateInput?.('')).toBeUndefined();
        expect(showQuickPick).toHaveBeenCalledWith([
            {
                label: '默认镜像',
                description: '内置 Node、Python3.12、Java8',
                type: 'testagent_cloud',
            },
            {
                label: '浏览器执行镜像',
                description: '在默认镜像基础上内置浏览器',
                type: 'testagent_cloud_chrome',
            },
        ], expect.objectContaining({
            title: '创建新 云端沙箱 服务',
            placeHolder: '如无特殊需求请选择默认镜像',
            canPickMany: false,
            ignoreFocusOut: true,
        }));
        expect(showQuickPick).toHaveBeenNthCalledWith(2, [
            { label: '是', description: '拉取码云仓库', type: 'yes' },
            { label: '历史', description: '从码云仓库历史记录中选择', type: 'history' },
            { label: '否', description: '不拉取码云仓库', type: 'no' },
        ], expect.objectContaining({
            title: '创建新 云端沙箱 服务',
            canPickMany: false,
            ignoreFocusOut: true,
        }));
        expect(showQuickPick).toHaveBeenCalledTimes(2);
        expect(userApi.getGiteeUrlHistory).not.toHaveBeenCalled();
        expect(showQuickPick.mock.invocationCallOrder[0]).toBeLessThan(showInputBox.mock.invocationCallOrder[0]);
        expect(showQuickPick.mock.invocationCallOrder[1]).toBeLessThan(showInputBox.mock.invocationCallOrder[0]);
        expect(config.upsertContainer).toHaveBeenCalledWith(expect.anything(), {
            serviceId: 'service-created-1',
            host: 'alice/repo(1)',
            name: 'alice/repo(1)',
            hostName: '10.0.0.5',
            port: 2222,
        }, { skipKnownHostsCheck: true, userName: 'root' });
        expect(config.write).toHaveBeenCalledOnce();
        expect(sync.refresh).toHaveBeenCalledOnce();
        expect(vscode.window.withProgress).toHaveBeenCalledWith(
            {
                title: '正在创建云端沙箱 服务...',
                location: vscode.ProgressLocation.Notification,
                cancellable: false,
            },
            expect.any(Function),
        );
        expect(vscode.window.showInformationMessage).toHaveBeenCalledWith('云端沙箱 服务创建成功');
    });

    it('loads history only after selecting History and keeps the prefilled fields editable', async () => {
        const config = createConfig();
        const publicApi = createPublicApi();
        publicApi.createContainer = vi.fn(async () => ({
            service_id: 'service-created-from-history',
            status: 'pending',
            endpoint: '10.0.0.15:2222',
        } as never));
        const userApi = createUserApi(false);
        const historyUrl = 'https://gitee.com/alice/original-repo';
        userApi.getGiteeUrlHistory = vi.fn(async () => ({
            gitee_urls: [{ gitee_url: historyUrl, gitee_branch: 'main' }],
        }));
        const values = ['https://gitee.com/bob/edited-repo', 'release'];
        const showInputBox = vi.fn(async () => values.shift());
        const showQuickPick = vi.fn(async (items: readonly ContainerTypeChoice[]) => items[0])
            .mockImplementationOnce(async items => items[0])
            .mockImplementationOnce(async items => items.find(item => item.type === 'history')!)
            .mockImplementationOnce(async items => items[0]);
        const provider = createProvider({ config, publicApi, userApi, showInputBox, showQuickPick });

        await provider.createContainerFromPrompt();

        expect(userApi.getGiteeUrlHistory).toHaveBeenCalledWith({ user_id: 'user-1' });
        expect(showQuickPick).toHaveBeenCalledTimes(3);
        expect(showQuickPick).toHaveBeenNthCalledWith(2, [
            { label: '是', description: '拉取码云仓库', type: 'yes' },
            { label: '历史', description: '从码云仓库历史记录中选择', type: 'history' },
            { label: '否', description: '不拉取码云仓库', type: 'no' },
        ], expect.anything());
        expect(showQuickPick).toHaveBeenNthCalledWith(3, [{
            label: historyUrl,
            description: '(main)',
            type: 'gitee-history',
            giteeUrl: historyUrl,
            giteeBranch: 'main',
        }], expect.objectContaining({ placeHolder: '选择码云仓库历史记录以继续' }));
        expect(showInputBox).toHaveBeenNthCalledWith(1, expect.objectContaining({
            prompt: '码云仓库地址 (HTTP协议)',
            value: historyUrl,
        }));
        expect(showInputBox).toHaveBeenNthCalledWith(2, expect.objectContaining({
            prompt: '码云分支 (可选)',
            value: 'main',
        }));
        expect(publicApi.createContainer).toHaveBeenCalledWith({
            plugin_id: 'test-tech.tscode-remote-ssh',
            type: 'testagent_cloud',
            gitee_url: 'https://gitee.com',
            gitee_user: 'bob',
            gitee_repository: 'edited-repo',
            gitee_branch: 'release',
        }, { initializationSignal: expect.any(AbortSignal) });
    });

    it('rejects an invalid Gitee branch before calling the create API', async () => {
        const publicApi = createPublicApi();
        const values = ['https://gitee.com/alice/repo', 'bad branch'];
        const showInputBox = vi.fn(async () => values.shift());
        const showQuickPick = vi.fn(async (items: readonly ContainerTypeChoice[]) => items[0]);
        const provider = createProvider({ publicApi, showInputBox, showQuickPick });

        await provider.createContainerFromPrompt();

        expect(publicApi.createContainer).not.toHaveBeenCalled();
        expect(vscode.window.showErrorMessage).toHaveBeenCalledWith('码云分支格式错误，请输入正确的分支名', { modal: true });
    });

    it('falls back to the original editable inputs when history is empty', async () => {
        const publicApi = createPublicApi();
        publicApi.createContainer = vi.fn(async () => ({
            service_id: 'service-created-with-empty-history',
            status: 'pending',
            endpoint: '10.0.0.17:2222',
        } as never));
        const userApi = createUserApi(false);
        const values = ['https://gitee.com/bob/new-repo', 'feature'];
        userApi.getGiteeUrlHistory = vi.fn(async () => ({ gitee_urls: [] }));
        const showInputBox = vi.fn(async () => values.shift());
        const showQuickPick = vi.fn(async (items: readonly ContainerTypeChoice[]) => items[0])
            .mockImplementationOnce(async items => items[0])
            .mockImplementationOnce(async items => items.find(item => item.type === 'history')!);
        const provider = createProvider({ publicApi, userApi, showInputBox, showQuickPick });

        await provider.createContainerFromPrompt();

        expect(userApi.getGiteeUrlHistory).toHaveBeenCalledOnce();
        expect(showQuickPick).toHaveBeenCalledTimes(2);
        expect(showInputBox).toHaveBeenNthCalledWith(1, expect.objectContaining({
            prompt: '码云仓库地址 (HTTP协议)',
        }));
        expect(publicApi.createContainer).toHaveBeenCalledWith(expect.objectContaining({
            gitee_url: 'https://gitee.com',
            gitee_user: 'bob',
            gitee_repository: 'new-repo',
            gitee_branch: 'feature',
        }), expect.anything());
    });

    it('silently falls back to manual entry when Gitee history loading fails', async () => {
        const publicApi = createPublicApi();
        publicApi.createContainer = vi.fn(async () => ({
            service_id: 'service-created-without-history',
            status: 'pending',
            endpoint: '10.0.0.16:2222',
        } as never));
        const userApi = createUserApi(false);
        userApi.getGiteeUrlHistory = vi.fn(async () => {
            throw new Error('history endpoint unavailable');
        });
        const values = ['https://gitee.com/alice/manual-repo', 'develop'];
        const inputBoxOptions: import('vscode').InputBoxOptions[] = [];
        const showInputBox = vi.fn(async (options: import('vscode').InputBoxOptions) => {
            inputBoxOptions.push(options);
            return values.shift();
        });
        const showQuickPick = vi.fn(async (items: readonly ContainerTypeChoice[]) => items[0])
            .mockImplementationOnce(async items => items[0])
            .mockImplementationOnce(async items => items.find(item => item.type === 'history')!);
        const provider = createProvider({ publicApi, userApi, showInputBox, showQuickPick });

        await provider.createContainerFromPrompt();

        expect(userApi.getGiteeUrlHistory).toHaveBeenCalledOnce();
        expect(showQuickPick).toHaveBeenCalledTimes(2);
        expect(inputBoxOptions[0]).not.toHaveProperty('value');
        expect(inputBoxOptions[1]).not.toHaveProperty('value');
        expect(vscode.window.showErrorMessage).not.toHaveBeenCalled();
        expect(publicApi.createContainer).toHaveBeenCalledWith(expect.objectContaining({
            gitee_user: 'alice',
            gitee_repository: 'manual-repo',
            gitee_branch: 'develop',
        }), expect.anything());
    });

    it('creates a browser execution container when its image is selected', async () => {
        const publicApi = createPublicApi();
        publicApi.createContainer = vi.fn(async () => ({
            service_id: 'service-created-automation',
            status: 'pending',
            endpoint: '10.0.0.11:2222',
            auto_test_id: null,
            source_business_id: null,
            task_type: null,
        }));
        const showQuickPick = vi.fn()
            .mockImplementationOnce(async (items: readonly ContainerTypeChoice[]) => items[1])
            .mockImplementationOnce(async (items: readonly ContainerTypeChoice[]) => items.find(item => item.type === 'no')!);
        const showInputBox = vi.fn(async () => 'unused');
        const provider = createProvider({
            publicApi,
            showInputBox,
            showQuickPick,
        });

        await provider.createContainerFromPrompt();

        expect(publicApi.createContainer).toHaveBeenCalledWith({
            plugin_id: 'test-tech.tscode-remote-ssh',
            type: 'testagent_cloud_chrome',
        }, { initializationSignal: expect.any(AbortSignal) });
        expect(showInputBox).not.toHaveBeenCalled();
    });

    it('cancels creation when no image type is selected', async () => {
        const publicApi = createPublicApi();
        const showInputBox = vi.fn(async () => 'https://gitee.com/alice/repo');
        const showQuickPick = vi.fn(async () => undefined);
        const provider = createProvider({ publicApi, showInputBox, showQuickPick });

        await provider.createContainerFromPrompt();

        expect(showInputBox).not.toHaveBeenCalled();
        expect(publicApi.createContainer).not.toHaveBeenCalled();
    });

    it('extracts 码云 fields from a repository URL and only asks for the branch', async () => {
        const config = createConfig();
        const publicApi = createPublicApi();
        publicApi.createContainer = vi.fn(async () => ({
            service_id: 'service-created-from-url',
            status: 'pending',
            endpoint: '10.0.0.7:2222',
            auto_test_id: null,
            source_business_id: null,
            task_type: null,
        }));
        const values = ['https://github.com/JustWorkingAndWorking/testagent-cloud-remote-ssh.git', 'develop'];
        const showInputBox = vi.fn(async () => values.shift());
        const provider = createProvider({ config, publicApi, showInputBox });
        const view = createWebviewView();
        await provider.resolveWebviewView(view as never);

        await provider.createContainerFromPrompt();

        expect(showInputBox).toHaveBeenCalledTimes(2);
        expect(publicApi.createContainer).toHaveBeenCalledWith({
            plugin_id: 'test-tech.tscode-remote-ssh',
            type: 'testagent_cloud',
            gitee_url: 'https://github.com',
            gitee_user: 'JustWorkingAndWorking',
            gitee_repository: 'testagent-cloud-remote-ssh',
            gitee_branch: 'develop',
        }, { initializationSignal: expect.any(AbortSignal) });
    });

    it('skips the 码云 input and creates without repository fields when No is selected', async () => {
        const config = createConfig();
        const publicApi = createPublicApi();
        const userApi = createUserApi(false);
        publicApi.createContainer = vi.fn(async () => ({
            service_id: 'service-created-without-gitee',
            status: 'pending',
            endpoint: '10.0.0.6:2222',
            auto_test_id: null,
            source_business_id: null,
            task_type: null,
        }));
        const showInputBox = vi.fn(async () => 'unused');
        const showQuickPick = vi.fn()
            .mockImplementationOnce(async (items: readonly ContainerTypeChoice[]) => items[0])
            .mockImplementationOnce(async (items: readonly ContainerTypeChoice[]) => items.find(item => item.type === 'no')!);
        const provider = createProvider({ config, publicApi, userApi, showInputBox, showQuickPick });

        await provider.createContainerFromPrompt();

        expect(showQuickPick).toHaveBeenCalledTimes(2);
        expect(showInputBox).not.toHaveBeenCalled();
        expect(userApi.getGiteeUrlHistory).not.toHaveBeenCalled();
        expect(publicApi.createContainer).toHaveBeenCalledWith(
            { plugin_id: 'test-tech.tscode-remote-ssh', type: 'testagent_cloud' },
            { initializationSignal: expect.any(AbortSignal) },
        );
        expect(config.upsertContainer).toHaveBeenCalledWith(expect.anything(), {
            serviceId: 'service-created-without-gitee',
            host: DEFAULT_CONTAINER_HOST_NAME,
            name: DEFAULT_CONTAINER_HOST_NAME,
            hostName: '10.0.0.6',
            port: 2222,
        }, { skipKnownHostsCheck: true, userName: 'root' });
    });

    it('requires a nonempty 码云 URL when Yes is selected', async () => {
        const publicApi = createPublicApi();
        let inputBoxOptions: import('vscode').InputBoxOptions | undefined;
        const showInputBox = vi.fn(async (options: import('vscode').InputBoxOptions) => {
            inputBoxOptions = options;
            return '   ';
        });
        const provider = createProvider({ publicApi, showInputBox });

        await provider.createContainerFromPrompt();

        expect(showInputBox).toHaveBeenCalledOnce();
        expect(showInputBox).toHaveBeenCalledWith(expect.objectContaining({
            prompt: '码云仓库地址 (HTTP协议)',
            validateInput: expect.any(Function),
        }));
        expect(inputBoxOptions?.validateInput?.('  ')).toBe('码云仓库地址不能为空');
        expect(inputBoxOptions?.validateInput?.('https://gitee.com/alice/repo')).toBeUndefined();
        expect(vscode.window.showErrorMessage).toHaveBeenCalledWith('码云仓库地址不能为空', { modal: true });
        expect(publicApi.createContainer).not.toHaveBeenCalled();
    });

    it('rejects a manually entered 码云 username', async () => {
        const publicApi = createPublicApi();
        const values = ['alice'];
        const showInputBox = vi.fn(async () => values.shift());
        const provider = createProvider({ publicApi, showInputBox });

        await provider.createContainerFromPrompt();

        expect(showInputBox).toHaveBeenCalledOnce();
        expect(publicApi.createContainer).not.toHaveBeenCalled();
        expect(vscode.window.showErrorMessage).toHaveBeenCalledWith('码云仓库地址格式无效！\n请勿直接粘贴码云仓库的地址，请使用 克隆/下载 按钮提供的 URL。', { modal: true });
    });

    it('does not write configuration when the create response has an invalid endpoint', async () => {
        const config = createConfig();
        const publicApi = createPublicApi();
        publicApi.createContainer = vi.fn(async () => ({
            service_id: 'service-created-2',
            status: 'pending',
            endpoint: 'example.com:22',
            auto_test_id: null,
            source_business_id: null,
            task_type: null,
        }));
        const values = ['https://gitee.com/alice/repo', 'main'];
        const showInputBox = vi.fn(async () => values.shift());
        const provider = createProvider({ config, publicApi, showInputBox });
        const view = createWebviewView();
        await provider.resolveWebviewView(view as never);

        await provider.createContainerFromPrompt();

        expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(
            '服务 "service-created-2" 的 endpoint 无效，应为 IP:Port 格式：example.com:22',
            { modal: true },
            '复制',
        );
        expect(config.read).not.toHaveBeenCalled();
        expect(config.upsertContainer).not.toHaveBeenCalled();
        expect(config.write).not.toHaveBeenCalled();
    });

    it('shows creation cancellation as an information notification', async () => {
        const publicApi = createPublicApi();
        publicApi.createContainer = vi.fn(async () => {
            throw new ContainerInitializationError('creation_cancelled', '当前创建流程已取消');
        });
        const provider = createProvider({
            publicApi,
            showInputBox: vi.fn(async () => ''),
            showQuickPick: selectDefaultImageWithoutGitee(),
        });

        await provider.createContainerFromPrompt();

        expect(vscode.window.showInformationMessage).toHaveBeenCalledWith('云端沙箱 服务创建已取消');
        expect(vscode.window.showErrorMessage).not.toHaveBeenCalled();
        expect(vscode.window.showWarningMessage).not.toHaveBeenCalled();
    });

    it('shows the initialization failure code in the sidebar error dialog', async () => {
        const publicApi = createPublicApi();
        publicApi.createContainer = vi.fn(async () => {
            throw new ContainerInitializationError('failed_initialize', '码云初始化失败');
        });
        const provider = createProvider({
            publicApi,
            showInputBox: vi.fn(async () => ''),
            showQuickPick: selectDefaultImageWithoutGitee(),
        });

        await provider.createContainerFromPrompt();

        expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(
            '码云初始化失败\n错误码: failed_initialize',
            { modal: true },
            '复制',
        );
    });

    it('waits for public 码云 initialization before validating a null endpoint', async () => {
        const userApi = createUserApi(false);
        userApi.createContainer = vi.fn(async () => ({
            container_id: 'physical-created-after-git',
            service_id: 'service-created-after-git',
            status: 'pending',
            endpoint: null,
        } as never));
        let resolveInitialization: (() => void) | undefined;
        const initialization = new Promise<void>(resolve => {
            resolveInitialization = resolve;
        });
        const initializationPoller = { initialize: vi.fn(() => initialization) };
        const publicApi = createPublicUserContainerApi({
            userIdProvider: { getCurrentUserId: vi.fn(async () => 'user-1') },
            getSettings: () => settings('https://api.example.test'),
            userApiFactory: () => userApi,
            initializationPoller,
        });
        const config = createConfig();
        const values = [''];
        const provider = createProvider({
            publicApi,
            config,
            showInputBox: vi.fn(async () => values.shift()),
            showQuickPick: selectDefaultImageWithoutGitee(),
        });
        const view = createWebviewView();
        await provider.resolveWebviewView(view as never);

        const creating = provider.createContainerFromPrompt();
        await vi.waitFor(() => expect(initializationPoller.initialize).toHaveBeenCalledOnce());
        expect(config.upsertContainer).not.toHaveBeenCalled();
        resolveInitialization?.();
        await creating;

        expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(
            '服务 "service-created-after-git" 的 endpoint 无效，应为 IP:Port 格式：(空)',
            { modal: true },
            '复制',
        );
        expect(config.upsertContainer).not.toHaveBeenCalled();
    });

    it('does not hold the mutation lock while public 码云 initialization is waiting', async () => {
        const config = createConfig();
        const publicApi = createPublicApi();
        type CreatedResponse = Awaited<ReturnType<PublicUserContainerApi['createContainer']>>;
        let resolveCreation: ((value: CreatedResponse) => void) | undefined;
        publicApi.createContainer = vi.fn(() => new Promise<CreatedResponse>(resolve => {
            resolveCreation = resolve;
        }));
        const runMutation = vi.fn(async (operation: () => Promise<unknown>) => operation());
        const sync = {
            refresh: vi.fn(async () => ({ containers: [], changed: false })),
            runMutation: runMutation as unknown as ProviderTestOptions['sync']['runMutation'],
        } as ProviderTestOptions['sync'];
        const provider = createProvider({
            publicApi,
            config,
            sync,
            showInputBox: vi.fn(async () => ''),
            showQuickPick: selectDefaultImageWithoutGitee(),
        });

        const creating = provider.createContainerFromPrompt();
        await vi.waitFor(() => expect(publicApi.createContainer).toHaveBeenCalledOnce());
        expect(runMutation).not.toHaveBeenCalled();
        resolveCreation?.({
            service_id: 'service-after-wait',
            status: 'pending',
            endpoint: '10.0.0.8:2222',
            auto_test_id: null,
            source_business_id: null,
            task_type: null,
        });
        await creating;

        expect(runMutation).toHaveBeenCalledOnce();
        expect(config.write).toHaveBeenCalledOnce();
    });

    it('does not write configuration or report success when the created service is deleted concurrently', async () => {
        const config = createConfig();
        const publicApi = createPublicApi();
        type CreatedResponse = Awaited<ReturnType<PublicUserContainerApi['createContainer']>>;
        let resolveCreation: ((value: CreatedResponse) => void) | undefined;
        publicApi.createContainer = vi.fn(() => new Promise<CreatedResponse>(resolve => {
            resolveCreation = resolve;
        }));
        const operationRegistry = new ContainerOperationRegistry();
        const provider = createProvider({
            publicApi,
            config,
            operationRegistry,
            showInputBox: vi.fn(async () => ''),
            showQuickPick: selectDefaultImageWithoutGitee(),
        });

        const creating = provider.createContainerFromPrompt();
        await vi.waitFor(() => expect(publicApi.createContainer).toHaveBeenCalledOnce());
        const deletion = operationRegistry.begin('service-deleted-during-create', 'delete', 'admin');
        expect(deletion).toBeDefined();
        operationRegistry.complete('service-deleted-during-create', 'succeeded', deletion?.operationId);
        resolveCreation?.({
            service_id: 'service-deleted-during-create',
            status: 'pending',
            endpoint: '10.0.0.8:2222',
            auto_test_id: null,
            source_business_id: null,
            task_type: null,
        });
        await creating;

        expect(config.upsertContainer).not.toHaveBeenCalled();
        expect(config.write).not.toHaveBeenCalled();
        expect(vscode.window.showInformationMessage).not.toHaveBeenCalledWith('云端沙箱 服务创建成功');
        expect(vscode.window.showErrorMessage).not.toHaveBeenCalled();
    });

    it('cancels config writing when deletion starts after the service ID is returned', async () => {
        const config = createConfig();
        let releaseConfigRead: (() => void) | undefined;
        const configReadGate = new Promise<void>(resolve => {
            releaseConfigRead = resolve;
        });
        config.read = vi.fn(async () => {
            await configReadGate;
            return { config: {}, originalText: '' } as never;
        });
        const publicApi = createPublicApi();
        type CreatedResponse = Awaited<ReturnType<PublicUserContainerApi['createContainer']>>;
        let resolveCreation: ((value: CreatedResponse) => void) | undefined;
        publicApi.createContainer = vi.fn(() => new Promise<CreatedResponse>(resolve => {
            resolveCreation = resolve;
        }));
        let cancelCreation: (() => void) | undefined;
        const unregister = vi.fn();
        const creationCancellation = {
            registerCreation: vi.fn((_serviceId: string, cancel: () => void) => {
                cancelCreation = cancel;
                return unregister;
            }),
        };
        const provider = createProvider({
            publicApi,
            config,
            creationCancellation,
            showInputBox: vi.fn(async () => ''),
            showQuickPick: selectDefaultImageWithoutGitee(),
        });

        const creating = provider.createContainerFromPrompt();
        await vi.waitFor(() => expect(publicApi.createContainer).toHaveBeenCalledOnce());
        resolveCreation?.({
            service_id: 'service-direct-delete',
            status: 'pending',
            endpoint: '10.0.0.9:2222',
            auto_test_id: null,
            source_business_id: null,
            task_type: null,
        });
        await vi.waitFor(() => expect(creationCancellation.registerCreation).toHaveBeenCalledWith(
            'service-direct-delete',
            expect.any(Function),
        ));
        await vi.waitFor(() => expect(config.read).toHaveBeenCalledOnce());
        cancelCreation?.();
        releaseConfigRead?.();
        await creating;

        expect(config.upsertContainer).not.toHaveBeenCalled();
        expect(config.write).not.toHaveBeenCalled();
        expect(unregister).toHaveBeenCalledOnce();
        expect(vscode.window.showInformationMessage).not.toHaveBeenCalledWith('云端沙箱 服务创建成功');
        expect(vscode.window.showErrorMessage).not.toHaveBeenCalled();
    });

    it('aborts public initialization when its sidebar view is disposed', async () => {
        const userApi = createUserApi(false);
        userApi.createContainer = vi.fn(async () => ({
            service_id: 'service-before-dispose',
            status: 'pending',
            endpoint: '10.0.0.9:2222',
            auto_test_id: null,
            source_business_id: null,
            task_type: null,
        }));
        const initializationPoller = {
            initialize: vi.fn(({ signal }: { signal?: AbortSignal }) => new Promise<never>((_resolve, reject) => {
                signal?.addEventListener('abort', () => reject(new Error('creation cancelled')));
            })),
        };
        const publicApi = createPublicUserContainerApi({
            userIdProvider: { getCurrentUserId: vi.fn(async () => 'user-1') },
            getSettings: () => settings('https://api.example.test'),
            userApiFactory: () => userApi,
            initializationPoller,
        });
        const config = createConfig();
        const provider = createProvider({
            publicApi,
            config,
            showInputBox: vi.fn(async () => ''),
            showQuickPick: selectDefaultImageWithoutGitee(),
        });
        const view = createWebviewView();
        await provider.resolveWebviewView(view as never);

        const creating = provider.createContainerFromPrompt();
        await vi.waitFor(() => expect(initializationPoller.initialize).toHaveBeenCalledOnce());
        view.dispose();
        await creating;

        expect((initializationPoller.initialize.mock.calls[0][0] as { signal: AbortSignal }).signal.aborted).toBe(true);
        expect(config.write).not.toHaveBeenCalled();
        expect(vscode.window.showErrorMessage).not.toHaveBeenCalledWith('creation cancelled', { modal: true });
    });

    it('keeps public initialization alive while switching sidebars', async () => {
        const userApi = createUserApi(false);
        userApi.createContainer = vi.fn(async () => ({
            container_id: 'physical-during-sidebar-switch',
            service_id: 'service-during-sidebar-switch',
            status: 'pending',
            endpoint: '10.0.0.10:2222',
        } as never));
        let resolveInitialization: ((value: unknown) => void) | undefined;
        let initializationSignal: AbortSignal | undefined;
        const initialization = new Promise<unknown>(resolve => {
            resolveInitialization = resolve;
        });
        const initializationPoller = {
            initialize: vi.fn((input: { signal?: AbortSignal }) => {
                initializationSignal = input.signal;
                return initialization;
            }),
        };
        const publicApi = createPublicUserContainerApi({
            userIdProvider: { getCurrentUserId: vi.fn(async () => 'user-1') },
            getSettings: () => settings('https://api.example.test'),
            userApiFactory: () => userApi,
            initializationPoller,
        });
        const config = createConfig();
        const provider = createProvider({
            publicApi,
            config,
            showInputBox: vi.fn(async () => ''),
            showQuickPick: selectDefaultImageWithoutGitee(),
        });
        const view = createWebviewView();
        await provider.resolveWebviewView(view as never);

        const creating = provider.createContainerFromPrompt();
        await vi.waitFor(() => expect(initializationPoller.initialize).toHaveBeenCalledOnce());

        for (let index = 0; index < 3; index += 1) {
            view.fireVisibility(false);
            view.fireVisibility(true);
        }

        expect(initializationSignal?.aborted).toBe(false);
        resolveInitialization?.({
            container: {
                service_id: 'service-during-sidebar-switch',
                status: 'running',
                endpoint: '10.0.0.10:2222',
                git_fin_status: 'initialized',
            },
        });
        await creating;

        expect(config.write).toHaveBeenCalledOnce();
        expect(vscode.window.showErrorMessage).not.toHaveBeenCalledWith('当前创建流程已取消\n错误码: creation_cancelled', { modal: true });
        provider.dispose();
    });

    it('does not show the manual create form while remotely connected', async () => {
        const showInputBox = vi.fn(async () => 'unused');
        const publicApi = createPublicApi();
        const provider = createProvider({
            publicApi,
            showInputBox,
            isDisconnected: () => false,
        });

        await provider.createContainerFromPrompt();

        expect(showInputBox).not.toHaveBeenCalled();
        expect(publicApi.createContainer).not.toHaveBeenCalled();
    });
});

describe('Webview script', () => {
    it('patches only the queue pill, animates changes once and ignores single clicks', () => {
        const dock = createScriptElement({ hidden: '' });
        const pill = createScriptElement({});
        const label = createScriptElement({});
        const elements = new Map([['[data-queue-dock]', dock], ['[data-queue-cancel]', pill], ['[data-queue-text]', label]]);
        const postMessage = vi.fn();
        let receive!: (event: { data: unknown }) => void;
        new Script(WEBVIEW_SCRIPT).runInNewContext({
            acquireVsCodeApi: () => ({ postMessage }),
            document: { querySelector: (key: string) => elements.get(key), querySelectorAll: () => [] },
            window: { addEventListener: (type: string, listener: typeof receive) => {
                if (type === 'message') {
                    receive = listener;
                }
            } },
        });
        expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({ command: 'waitingQueueReady' }));
        postMessage.mockClear();
        const data = { command: 'waitingQueue', text: '已在排队等候创建云端沙箱，前方剩余 2 个，请耐心等候' };
        receive({ data });
        expect(dock.hidden).toBe(false);
        expect(label.textContent).toBe(data.text);
        expect(pill.classList.contains('queue-changed')).toBe(true);
        pill.fire('animationend', { target: pill });
        receive({ data });
        expect(pill.classList.contains('queue-changed')).toBe(false);
        pill.fire('click', { target: pill, detail: 1 });
        expect(postMessage).not.toHaveBeenCalled();
        pill.fire('dblclick', { target: pill });
        expect(postMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ command: 'cancelWaitingQueue' }));
        pill.fire('click', { target: pill, detail: 0 });
        expect(postMessage).toHaveBeenCalledTimes(2);
        receive({ data: { command: 'waitingQueue', text: '' } });
        expect(dock.hidden).toBe(true);
        pill.fire('dblclick', { target: pill });
        expect(postMessage).toHaveBeenCalledTimes(2);
        receive({ data: { ...data, replay: true } });
        expect(pill.classList.contains('queue-changed')).toBe(false);
    });

    it('is valid JavaScript without host-side DOM type annotations', () => {
        expect(() => new Script(WEBVIEW_SCRIPT)).not.toThrow();
        expect(WEBVIEW_SCRIPT).not.toContain('MouseEvent');
        expect(WEBVIEW_SCRIPT).not.toContain('closest(');
        expect(WEBVIEW_SCRIPT).toContain('querySelectorAll');
        expect(WEBVIEW_SCRIPT).toContain('startLoading');
        expect(WEBVIEW_SCRIPT).toContain('operationComplete');
    });

    it('posts a tracked rebuildExpiredContainer action for the selected expired service', () => {
        const messages: unknown[] = [];
        const rebuildButton = createScriptElement({
            'data-action': 'rebuildExpiredContainer',
            'data-service-id': 'expired-service',
        });
        const document = {
            querySelectorAll: (selector: string): ScriptElement[] => selector === '[data-action]' ? [rebuildButton] : [],
        };
        new Script(WEBVIEW_SCRIPT).runInNewContext({
            acquireVsCodeApi: () => ({ postMessage: (message: unknown) => messages.push(message) }),
            document,
            window: { addEventListener: () => undefined },
        });

        rebuildButton.fire('click', { target: rebuildButton });
        rebuildButton.fire('click', { target: rebuildButton });

        expect(messages).toEqual([{
            command: 'rebuildExpiredContainer',
            serviceId: 'expired-service',
            requestId: '1',
        }]);
        expect(rebuildButton.hasAttribute('disabled')).toBe(true);
    });

    it('paginates running and expired file tables independently and resets pages when searching', () => {
        const makeFileCard = (group: string, index: number): ScriptElement => createScriptElement({
            'data-service-id': `${group}-${index}`,
            'data-search-host': `${group}-${index}`,
            'data-search-name': `${group}-${index}`,
        });
        const runningCards = Array.from({ length: 12 }, (_, index) => makeFileCard('running', index + 1));
        const expiredCards = Array.from({ length: 11 }, (_, index) => makeFileCard('expired', index + 1));
        const runningTable = createScriptElement({ 'data-files-table': 'running' });
        const expiredTable = createScriptElement({ 'data-files-table': 'expired' });
        runningTable.querySelectorAll = selector => selector === '.container-card[data-service-id]' ? runningCards : [];
        expiredTable.querySelectorAll = selector => selector === '.container-card[data-service-id]' ? expiredCards : [];
        const runningPagination = createScriptElement({ 'data-files-pagination': 'running', hidden: '' });
        const expiredPagination = createScriptElement({ 'data-files-pagination': 'expired', hidden: '' });
        const runningPageLabel = createScriptElement({ 'data-files-page-label': 'running' });
        const expiredPageLabel = createScriptElement({ 'data-files-page-label': 'expired' });
        const runningPrevious = createScriptElement({ 'data-files-page-action': 'previous', 'data-files-page-group': 'running', disabled: '' });
        const runningNext = createScriptElement({ 'data-files-page-action': 'next', 'data-files-page-group': 'running', disabled: '' });
        const expiredPrevious = createScriptElement({ 'data-files-page-action': 'previous', 'data-files-page-group': 'expired', disabled: '' });
        const expiredNext = createScriptElement({ 'data-files-page-action': 'next', 'data-files-page-group': 'expired', disabled: '' });
        const sidebarPage = createScriptElement({ 'data-sidebar-page': 'files' });
        const searchPanel = createScriptElement({ 'data-search-panel': '' });
        const searchInput = createScriptElement({ 'data-search-input': '' });
        const searchEmpty = createScriptElement({ 'data-search-empty': '' });
        const selectorElements = new Map<string, ScriptElement>([
            ['[data-sidebar-page]', sidebarPage],
            ['[data-search-panel]', searchPanel],
            ['[data-search-input]', searchInput],
            ['[data-search-empty]', searchEmpty],
            ['[data-files-pagination="running"]', runningPagination],
            ['[data-files-pagination="expired"]', expiredPagination],
            ['[data-files-page-label="running"]', runningPageLabel],
            ['[data-files-page-label="expired"]', expiredPageLabel],
            ['[data-files-page-action="previous"][data-files-page-group="running"]', runningPrevious],
            ['[data-files-page-action="next"][data-files-page-group="running"]', runningNext],
            ['[data-files-page-action="previous"][data-files-page-group="expired"]', expiredPrevious],
            ['[data-files-page-action="next"][data-files-page-group="expired"]', expiredNext],
        ]);
        const document = {
            querySelector: (selector: string): ScriptElement | undefined => selectorElements.get(selector),
            querySelectorAll: (selector: string): ScriptElement[] => {
                if (selector === '[data-files-table]') {
                    return [runningTable, expiredTable];
                }
                if (selector === '[data-files-page-action]') {
                    return [runningPrevious, runningNext, expiredPrevious, expiredNext];
                }
                return [];
            },
        };
        let viewState: Record<string, unknown> = {
            sidebarSearchPage: 'files',
            containerFilesSearch: { open: true, input: '', query: '' },
            containerFilesPagination: { running: 1, expired: 1 },
        };

        new Script(WEBVIEW_SCRIPT).runInNewContext({
            acquireVsCodeApi: () => ({
                getState: () => viewState,
                setState: (state: Record<string, unknown>) => { viewState = state; },
                postMessage: () => undefined,
            }),
            document,
            window: { addEventListener: () => undefined },
        });

        expect(runningCards.slice(0, 5).every(card => !card.hidden)).toBe(true);
        expect(runningCards.slice(5).every(card => card.hidden)).toBe(true);
        expect(expiredCards.slice(0, 5).every(card => !card.hidden)).toBe(true);
        expect(expiredCards.slice(5).every(card => card.hidden)).toBe(true);
        expect(runningPagination.hidden).toBe(false);
        expect(expiredPagination.hidden).toBe(false);
        expect(runningPageLabel.textContent).toBe('第 1 / 3 页');
        expect(expiredPageLabel.textContent).toBe('第 1 / 3 页');

        runningNext.fire('click', { target: runningNext });

        expect(runningCards.slice(0, 5).every(card => card.hidden)).toBe(true);
        expect(runningCards.slice(5, 10).every(card => !card.hidden)).toBe(true);
        expect(runningCards.slice(10).every(card => card.hidden)).toBe(true);
        expect(expiredCards.slice(0, 5).every(card => !card.hidden)).toBe(true);
        expect(runningPageLabel.textContent).toBe('第 2 / 3 页');
        expect(runningPrevious.hasAttribute('disabled')).toBe(false);
        expect(runningNext.hasAttribute('disabled')).toBe(false);
        expect((viewState.containerFilesPagination as { running: number }).running).toBe(2);

        runningNext.fire('click', { target: runningNext });

        expect(runningCards.slice(0, 10).every(card => card.hidden)).toBe(true);
        expect(runningCards.slice(10).every(card => !card.hidden)).toBe(true);
        expect(runningPageLabel.textContent).toBe('第 3 / 3 页');
        expect(runningNext.hasAttribute('disabled')).toBe(true);
        expect((viewState.containerFilesPagination as { running: number }).running).toBe(3);

        searchInput.value = 'running-12';
        searchInput.fire('input', { target: searchInput });

        expect(runningCards[11].hidden).toBe(false);
        expect(runningCards.slice(0, 11).every(card => card.hidden)).toBe(true);
        expect(expiredCards.every(card => card.hidden)).toBe(true);
        expect(runningPageLabel.textContent).toBe('第 1 / 1 页');
        expect(runningPagination.hidden).toBe(true);
        expect(expiredPagination.hidden).toBe(true);
        expect(searchEmpty.hidden).toBe(true);
        expect((viewState.containerFilesPagination as { running: number }).running).toBe(1);
    });

    it('connects when the service card itself is double-clicked', () => {
        const messages: unknown[] = [];
        const card = createScriptElement({
            'data-service-id': 'service-1',
            'data-connectable': 'true',
        });
        const connectButton = createScriptElement({
            'data-action': 'connect',
            'data-service-id': 'service-1',
            'data-connectable': 'true',
        });
        const document = {
            querySelectorAll: (selector: string): ScriptElement[] => {
                if (selector === '[data-action]') {
                    return [connectButton];
                }
                if (selector === '.container-card[data-service-id]') {
                    return [card];
                }
                if (selector === '[data-action="connect"]') {
                    return [connectButton];
                }
                return [];
            },
        };

        new Script(WEBVIEW_SCRIPT).runInNewContext({
            acquireVsCodeApi: () => ({ postMessage: (message: unknown) => messages.push(message) }),
            document,
            window: { addEventListener: () => undefined },
        });

        card.fire('dblclick', { target: card });

        expect(messages).toEqual([{ command: 'connect', serviceId: 'service-1', requestId: '1' }]);
        expect(connectButton.hasAttribute('disabled')).toBe(true);
        expect(connectButton.classList.contains('is-loading')).toBe(true);
    });

    it('copies a service ID when its button is clicked without connecting the card', () => {
        const messages: unknown[] = [];
        const card = createScriptElement({
            'data-service-id': 'service-1',
            'data-connectable': 'true',
        });
        const copyButton = createScriptElement({
            'data-action': 'copyServiceId',
            'data-service-id': 'service-1',
        });
        const connectButton = createScriptElement({
            'data-action': 'connect',
            'data-service-id': 'service-1',
            'data-connectable': 'true',
        });
        const document = {
            querySelectorAll: (selector: string): ScriptElement[] => {
                if (selector === '[data-action]') {
                    return [copyButton, connectButton];
                }
                if (selector === '.container-card[data-service-id]') {
                    return [card];
                }
                if (selector === '[data-action="connect"]') {
                    return [connectButton];
                }
                return [];
            },
        };

        new Script(WEBVIEW_SCRIPT).runInNewContext({
            acquireVsCodeApi: () => ({ postMessage: (message: unknown) => messages.push(message) }),
            document,
            window: { addEventListener: () => undefined },
        });

        copyButton.fire('click', { target: copyButton });
        card.fire('dblclick', { target: copyButton });

        expect(messages).toEqual([{ command: 'copyServiceId', serviceId: 'service-1', requestId: '1' }]);
        expect(copyButton.hasAttribute('disabled')).toBe(true);
        expect(connectButton.hasAttribute('disabled')).toBe(false);
    });

    it('sets the request ID before a synchronous completion message is delivered', () => {
        const messages: unknown[] = [];
        let messageListener: ((event: { data: unknown }) => void) | undefined;
        const refreshButton = createScriptElement({ 'data-action': 'refresh' });
        const document = {
            querySelectorAll: (selector: string): ScriptElement[] => selector === '[data-action]'
                ? [refreshButton]
                : [],
        };

        new Script(WEBVIEW_SCRIPT).runInNewContext({
            acquireVsCodeApi: () => ({
                postMessage: (message: Record<string, unknown>) => {
                    messages.push(message);
                    messageListener?.({ data: { command: 'operationComplete', action: 'refresh', requestId: '1', outcome: 'succeeded' } });
                },
            }),
            document,
            window: {
                addEventListener: (_type: string, listener: (event: { data: unknown }) => void) => {
                    messageListener = listener;
                },
            },
        });

        refreshButton.fire('click', { target: refreshButton });

        expect(messages).toEqual([{ command: 'refresh', requestId: '1' }]);
        expect(refreshButton.classList.contains('is-loading')).toBe(false);
        expect(refreshButton.hasAttribute('disabled')).toBe(false);
        expect(refreshButton.getAttribute('data-request-id')).toBeNull();
    });

    it('does not unlock a connection button from an old lifecycle completion', () => {
        const messages: unknown[] = [];
        let messageListener: ((event: { data: unknown }) => void) | undefined;
        const card = createScriptElement({
            'data-service-id': 'service-1',
            'data-connectable': 'true',
        });
        const connectButton = createScriptElement({
            'data-action': 'connect',
            'data-service-id': 'service-1',
            'data-connectable': 'true',
        });
        const restartButton = createScriptElement({
            'data-action': 'restart',
            'data-service-id': 'service-1',
        }, '<svg>restart</svg>重启');
        const document = {
            querySelectorAll: (selector: string): ScriptElement[] => {
                if (selector === '[data-action]') {
                    return [connectButton, restartButton];
                }
                if (selector === '.container-card[data-service-id]') {
                    return [card];
                }
                if (selector === '[data-action="connect"]') {
                    return [connectButton];
                }
                return [];
            },
        };

        new Script(WEBVIEW_SCRIPT).runInNewContext({
            acquireVsCodeApi: () => ({ postMessage: (message: unknown) => messages.push(message) }),
            document,
            window: {
                addEventListener: (_type: string, listener: (event: { data: unknown }) => void) => {
                    messageListener = listener;
                },
                clearTimeout,
                setTimeout,
            },
        });

        restartButton.fire('click', { target: restartButton });
        restartButton.fire('click', { target: restartButton });
        expect(connectButton.hasAttribute('disabled')).toBe(true);

        messageListener?.({
            data: {
                command: 'operationComplete',
                action: 'restart',
                serviceId: 'service-1',
                requestId: 'old-request',
            },
        });

        expect(connectButton.hasAttribute('disabled')).toBe(true);
        expect(messages).toEqual([{ command: 'restart', serviceId: 'service-1', requestId: '1' }]);
    });

    it('does not connect when a card child action is double-clicked', () => {
        const messages: unknown[] = [];
        const card = createScriptElement({
            'data-service-id': 'service-1',
            'data-connectable': 'true',
        });
        const connectButton = createScriptElement({
            'data-action': 'connect',
            'data-service-id': 'service-1',
            'data-connectable': 'true',
        });
        const openButton = createScriptElement({
            'data-action': 'openNovnc',
            'data-service-id': 'service-1',
        });
        const document = {
            querySelectorAll: (selector: string): ScriptElement[] => {
                if (selector === '[data-action]') {
                    return [connectButton, openButton];
                }
                if (selector === '.container-card[data-service-id]') {
                    return [card];
                }
                if (selector === '[data-action="connect"]') {
                    return [connectButton];
                }
                return [];
            },
        };

        new Script(WEBVIEW_SCRIPT).runInNewContext({
            acquireVsCodeApi: () => ({ postMessage: (message: unknown) => messages.push(message) }),
            document,
            window: { addEventListener: () => undefined },
        });

        card.fire('dblclick', { target: openButton });

        expect(messages).toEqual([]);
        expect(connectButton.classList.contains('is-loading')).toBe(false);
    });

    it('requires confirmation for restart and delete, and expires it after five seconds', () => {
        vi.useFakeTimers();
        const messages: unknown[] = [];
        const restartButton = createScriptElement({
            'data-action': 'restart',
            'data-service-id': 'service-1',
        }, '<svg>restart</svg>重启');
        const deleteButton = createScriptElement({
            'data-action': 'delete',
            'data-service-id': 'service-1',
        }, '<svg>delete</svg>销毁');
        const document = {
            querySelectorAll: (selector: string): ScriptElement[] => selector === '[data-action]'
                ? [restartButton, deleteButton]
                : [],
        };

        new Script(WEBVIEW_SCRIPT).runInNewContext({
            acquireVsCodeApi: () => ({ postMessage: (message: unknown) => messages.push(message) }),
            document,
            window: {
                addEventListener: () => undefined,
                clearTimeout,
                setTimeout,
            },
        });

        restartButton.fire('click', { target: restartButton });

        expect(messages).toEqual([]);
        expect(restartButton.classList.contains('is-confirming')).toBe(true);
        expect(restartButton.innerHTML).toBe('确认?');

        restartButton.fire('click', { target: restartButton });

        expect(messages).toEqual([{ command: 'restart', serviceId: 'service-1', requestId: '1' }]);
        expect(restartButton.classList.contains('is-loading')).toBe(true);

        deleteButton.fire('click', { target: deleteButton });
        expect(deleteButton.classList.contains('is-confirming')).toBe(true);
        vi.advanceTimersByTime(5000);

        expect(deleteButton.classList.contains('is-confirming')).toBe(false);
        expect(deleteButton.innerHTML).toBe('<svg>delete</svg>销毁');
        expect(messages).toHaveLength(1);

        deleteButton.fire('click', { target: deleteButton });
        deleteButton.fire('click', { target: deleteButton });

        expect(messages).toEqual([
            { command: 'restart', serviceId: 'service-1', requestId: '1' },
            { command: 'delete', serviceId: 'service-1', requestId: '2' },
        ]);
    });

    it('restores destructive confirmation after the document is rebuilt', () => {
        vi.useFakeTimers();
        let viewState: Record<string, unknown> = {};
        const messages: unknown[] = [];
        const api = {
            getState: () => viewState,
            setState: (state: Record<string, unknown>) => {
                viewState = state;
            },
            postMessage: (message: unknown) => messages.push(message),
        };
        const run = (button: ScriptElement) => new Script(WEBVIEW_SCRIPT).runInNewContext({
            acquireVsCodeApi: () => api,
            document: {
                querySelectorAll: (selector: string): ScriptElement[] => selector === '[data-action]' ? [button] : [],
            },
            window: {
                addEventListener: () => undefined,
                clearTimeout,
                setTimeout,
            },
        });

        const firstButton = createScriptElement({
            'data-action': 'restart',
            'data-service-id': 'service-1',
        }, '<svg>restart</svg>重启');
        run(firstButton);
        firstButton.fire('click', { target: firstButton });

        const rebuiltButton = createScriptElement({
            'data-action': 'restart',
            'data-service-id': 'service-1',
        }, '<svg>restart</svg>重启');
        run(rebuiltButton);
        expect(rebuiltButton.innerHTML).toBe('确认?');
        expect(rebuiltButton.classList.contains('is-confirming')).toBe(true);

        rebuiltButton.fire('click', { target: rebuiltButton });

        expect(messages).toEqual([{ command: 'restart', serviceId: 'service-1', requestId: '1' }]);
    });
});

function syncedContainer(
    serviceId: string,
    status: string,
    remote: boolean,
    expiresAt?: string,
    error?: SyncedContainer['error'],
    usage?: Pick<SyncedContainer, 'cpuUsage' | 'memoryUsage'>,
    extras: Partial<SyncedContainer> = {},
): SyncedContainer {
    return {
        serviceId,
        host: `host-${serviceId}`,
        hostName: '10.0.0.1',
        status,
        remote,
        ...(remote ? { endpoint: '10.0.0.1:22' } : {}),
        ...(expiresAt ? { expiresAt } : {}),
        ...(error ? { error } : {}),
        ...(usage ?? {}),
        ...extras,
    };
}

interface ScriptElement {
    hidden: boolean;
    innerHTML: string;
    textContent: string;
    value: string;
    addEventListener(type: string, listener: (event: { target: ScriptElement }) => void): void;
    classList: {
        add(value: string): void;
        contains(value: string): boolean;
        remove(value: string): void;
    };
    fire(type: string, event: { target: ScriptElement; detail?: number }): void;
    getAttribute(name: string): string | null;
    hasAttribute(name: string): boolean;
    querySelector(selector: string): ScriptElement | undefined;
    querySelectorAll(selector: string): ScriptElement[];
    removeAttribute(name: string): void;
    setAttribute(name: string, value: string): void;
}

function createScriptElement(initialAttributes: Record<string, string>, innerHTML = ''): ScriptElement {
    const attributes = new Map(Object.entries(initialAttributes));
    const classes = new Set<string>();
    const listeners = new Map<string, (event: { target: ScriptElement }) => void>();
    return {
        hidden: initialAttributes.hidden !== undefined,
        innerHTML,
        textContent: '',
        value: '',
        classList: {
            add: value => classes.add(value),
            contains: value => classes.has(value),
            remove: value => classes.delete(value),
        },
        fire: (type, event) => listeners.get(type)?.(event),
        getAttribute: name => attributes.get(name) ?? null,
        hasAttribute: name => attributes.has(name),
        querySelector: () => undefined,
        querySelectorAll: () => [],
        removeAttribute: name => { attributes.delete(name); },
        setAttribute: (name, value) => { attributes.set(name, value); },
        addEventListener: (type: string, listener: (event: { target: ScriptElement }) => void) => {
            listeners.set(type, listener);
        },
    };
}

function createProvider(options: Partial<ProviderTestOptions> = {}): SidebarViewProvider {
    const state = options.state ?? new SidebarSyncState();
    const userApi = options.userApi ?? createUserApi(false);
    const settingsValue = options.getSettings ?? (() => settings('https://api.example.test'));
    const publicApi = options.publicApi ?? createPublicApi(userApi);
    const provider = new SidebarViewProvider({
        state,
        sync: options.sync ?? { refresh: vi.fn(async () => ({ containers: [], changed: false })) },
        config: options.config ?? createConfig(),
        publicApi,
        userIdProvider: options.userIdProvider ?? { getCurrentUserId: vi.fn(async () => 'user-1') },
        userApiFactory: () => userApi,
        getSettings: settingsValue,
        cloudMode: options.cloudMode,
        getCloudMode: options.getCloudMode,
        isDisconnected: options.isDisconnected,
        onOpenConfig: options.onOpenConfig,
        onOpenAdmin: options.onOpenAdmin,
        onConnect: options.onConnect,
        onDisconnect: options.onDisconnect,
        operationRegistry: options.operationRegistry,
        creationCancellation: options.creationCancellation,
        showInputBox: options.showInputBox,
        showQuickPick: options.showQuickPick ?? (async items => items[0]),
    });
    sidebarProviders.add(provider);
    return provider;
}

function selectDefaultImageWithoutGitee(): ProviderTestOptions['showQuickPick'] {
    let quickPickIndex = 0;
    return async items => quickPickIndex++ === 0 ? items[0] : items.find(item => item.type === 'no');
}

interface ProviderTestOptions {
    state: SidebarSyncState;
    sync: {
        refresh: () => Promise<ContainerSyncResult>;
        start?: () => void;
        stop?: () => void;
        refreshAfterMutation?: () => Promise<ContainerSyncResult>;
        runMutation?: <T>(operation: () => Promise<T>) => Promise<T>;
        reconcileContainerOperation?: (operation: import('../src/containerOperations').ContainerOperationState) => Promise<boolean>;
        markContainerDeleted?: (serviceId: string) => void;
        clearContainerDeleted?: (serviceId: string) => void;
    };
    config: ContainerConfig;
    publicApi: PublicUserContainerApi;
    userIdProvider: { getCurrentUserId: () => Promise<string> };
    userApi: UserRestApi;
    getSettings: () => ReturnType<typeof settings>;
    cloudMode: boolean;
    getCloudMode: () => boolean;
    isDisconnected: () => boolean;
    onOpenConfig: () => void | Promise<void>;
    onOpenAdmin: () => void | Promise<void>;
    onConnect: (host: string, giteeRepository?: string) => void | Promise<void | boolean>;
    onDisconnect: () => void | Promise<void>;
    operationRegistry?: ContainerOperationRegistry;
    creationCancellation?: {
        registerCreation: (serviceId: string, cancel: () => void) => () => void;
    };
    showInputBox: (options: import('vscode').InputBoxOptions) => Thenable<string | undefined>;
    showQuickPick: (
        items: readonly ContainerTypeChoice[],
        options: import('vscode').QuickPickOptions,
    ) => Thenable<ContainerTypeChoice | undefined>;
    view: ReturnType<typeof createWebviewView>;
}

function globalLimitError(): RestClientError {
    return new RestClientError('http', 'container_global_limit_reached', '已达到上限', 409, undefined,
        { method: 'POST', path: '/user/containers' });
}

function createUserApi(admin: boolean): UserRestApi {
    return {
        enqueueContainer: vi.fn(async () => ({ service_id: 'queued' })),
        listWaitingQueue: vi.fn(async () => []),
        deleteWaitingQueue: vi.fn(async () => ({ deleted_count: 1 })),
        createContainer: vi.fn(async () => ({
            container_id: 'physical-service-1',
            service_id: 'service-1',
            status: 'pending',
        } as never)),
        getServiceIds: vi.fn(async () => ({ service_ids: [] })),
        getContainerFiles: vi.fn(async () => ({ containers: [] })),
        getGiteeUrlHistory: vi.fn(async () => ({ gitee_urls: [] })),
        getContainerStatuses: vi.fn(async () => ({ containers: [] })),
        getContainer: vi.fn(async () => ({
            service_id: 'service-1',
            status: 'running',
            gitee_user: '',
            gitee_repository: '',
            gitee_url: '',
            gitee_branch: null,
            auto_test_id: null,
            source_business_id: null,
            task_type: null,
        })),
        getSessionCount: vi.fn(async () => ({ total: 0, idle: 0, busy: 0, retry: 0, unknown: 0 })),
        checkAdmin: vi.fn(async () => ({ admin, limit: admin ? 'none' as const : 'user' as const })),
        startContainer: vi.fn(async () => undefined),
        stopContainer: vi.fn(async () => undefined),
        restartContainer: vi.fn(async () => undefined),
        deleteContainer: vi.fn(async () => undefined),
    };
}

function createPublicApi(userApi?: UserRestApi): PublicUserContainerApi {
    return {
        revealSidebar: vi.fn(async () => undefined),
        createContainer: vi.fn(async () => ({
            service_id: 'service-1',
            status: 'pending',
            auto_test_id: null,
            source_business_id: null,
            task_type: null,
        })),
        getContainer: vi.fn(async () => ({
            service_id: 'service-1',
            status: 'running',
            gitee_user: '',
            gitee_repository: '',
            gitee_url: '',
            gitee_branch: null,
            auto_test_id: null,
            source_business_id: null,
            task_type: null,
        })),
        checkAdmin: vi.fn(async () => userApi
            ? userApi.checkAdmin({ user_id: 'user-1' })
            : ({ admin: false, limit: 'user' as const })),
        getActiveServiceIds: vi.fn(async () => ({ service_ids: [] })),
        syncFiles: vi.fn(async () => ({
            direction: 'upload' as const,
            copied: 0,
            skipped: 0,
            deleted: 0,
            bytesTransferred: 0,
            complete: true,
        })),
        startContainer: vi.fn(async () => undefined),
        stopContainer: vi.fn(async () => undefined),
        restartContainer: vi.fn(async () => undefined),
        deleteContainer: vi.fn(async () => undefined),
    };
}

function createConfig(entries: ContainerConfigEntry[] = []): ContainerConfig {
    const document = { config: {}, originalText: '' };
    return {
        read: vi.fn(async () => document),
        list: vi.fn(() => entries),
        removeContainer: vi.fn(() => true),
        upsertContainer: vi.fn(() => true),
        write: vi.fn(async () => true),
    } as unknown as ContainerConfig;
}

function configuredContainer(
    serviceId: string,
    host = `host-${serviceId}`,
    hostName = '127.0.0.1',
    port = 22,
): ContainerConfigEntry {
    return { serviceId, host, hostName, port };
}

function fileContainer(
    serviceId: string,
    overrides: Partial<UserContainerFileSummary> = {},
): UserContainerFileSummary {
    return {
        service_id: serviceId,
        type: 'testagent_cloud',
        status: 'running',
        git_fin_status: 'initialized',
        expires_at: '2099-12-01T00:00:00Z',
        file_share_url: 'https://files.example.test/share/default',
        gitee_user: 'test-user',
        gitee_repository: 'test-repository',
        gitee_url: 'https://gitee.com/test-user/test-repository',
        gitee_branch: 'main',
        ...overrides,
    };
}

function settings(backendApiUrl: string) {
    return {
        backendApiUrl,
        userName: 'root',
        skipKnownHostsCheck: true,
        historyLimit: 5,
        statusSyncInterval: 5,
        debug: false,
        disableClientValidation: true,
    };
}

function createWebviewView() {
    const receiveMessage = createEvent<unknown>();
    const dispose = createEvent<void>();
    const visibility = createEvent<void>();
    let visible = true;
    const view = {
        get visible() {
            return visible;
        },
        webview: {
            options: {},
            html: '',
            onDidReceiveMessage: receiveMessage.event,
            postMessage: vi.fn(async () => true),
        },
        onDidDispose: dispose.event,
        onDidChangeVisibility: visibility.event,
        fireMessage: (message: unknown) => receiveMessage.fire(message),
        fireVisibility: (nextVisible: boolean) => {
            visible = nextVisible;
            visibility.fire(undefined);
        },
        dispose: () => dispose.fire(undefined),
    };
    return view;
}

function createEvent<T>() {
    let listener: ((value: T) => void) | undefined;
    return {
        event: (nextListener: (value: T) => void) => {
            listener = nextListener;
            return {
                dispose: () => {
                    if (listener === nextListener) {
                        listener = undefined;
                    }
                },
            };
        },
        fire: (value: T) => listener?.(value),
    };
}

async function flushMessages(): Promise<void> {
    await new Promise<void>(resolve => setImmediate(resolve));
}
