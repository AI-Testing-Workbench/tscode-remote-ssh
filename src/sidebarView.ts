import { randomBytes } from 'node:crypto';
import { URL } from 'node:url';
import * as vscode from 'vscode';
import { ContainerConfig } from './containerConfig';
import {
    ContainerSync,
    getContainerNameForHost,
    getContainerHostName,
    getUniqueHostName,
    type ContainerSyncError,
    type ContainerSyncResult,
    type SyncedContainer,
} from './containerSync';
import {
    ContainerOperationAction,
    ContainerOperationOutcome,
    ContainerOperationRegistry,
    type ContainerOperationState,
    getContainerOperationStatus,
} from './containerOperations';
import { ContainerInitializationError, type ContainerInitializationPoller } from './containerInitializationPoller';
import { formatContainerEndpoint, InvalidContainerEndpointError, parseContainerEndpoint } from './containerEndpoint';
import { isValidGitBranchName, parseGiteeRepositoryUrl } from './giteeRepository';
import { getEffectiveRemoteUserName, getRemoteSettings, type RemoteSettings } from './settings';
import { WEBVIEW_SCRIPT } from './webviewScript';
import { UserIdProvider } from './user';
import { PUBLIC_EXTENSION_ID, type PublicUserContainerApi } from './api/publicApi';
import { isContainerCreationTypeValue, type ContainerTypeValue, type ContainerCreationTypeValue, type SessionCountResponse, type UserContainerFileSummary, type UserCreateContainerRequest } from './api/models';
import { RestClient, RestClientError, type UserRestApi } from './api/restClient';
import {
    isContainerCreationCancelled,
    showContainerCreationError,
    showContainerCreationSuccess,
    withContainerCreationProgress,
} from './containerCreationNotifications';
import { showCopyableErrorMessage } from './copyableErrorMessage';
import { showMaintenanceAnnouncement } from './maintenanceNotifications';

export type SidebarSyncListener = (result: ContainerSyncResult) => void;

const HELP_MANUAL_URL_BASE64 = 'aHR0cDovL3RzY29kZS1nYXRld2F5LnBhYXN1YXQuY21iY2hpbmEuY24vdGVzdGFnZW50LWNsb3VkLWRvYw==';

interface CreateContainerQuickPickItem extends vscode.QuickPickItem {
    type: ContainerTypeValue | 'yes' | 'history' | 'no' | 'gitee-history';
    giteeUrl?: string;
    giteeBranch?: string;
}

export class SidebarSyncState {
    private currentResult: ContainerSyncResult = {
        containers: [],
        changed: false,
    };
    private readonly listeners = new Set<SidebarSyncListener>();
    private disposed = false;

    public getState(): ContainerSyncResult {
        return {
            ...this.currentResult,
            containers: this.currentResult.containers.slice(),
        };
    }

    public update(result: ContainerSyncResult): void {
        if (this.disposed) {
            return;
        }

        this.currentResult = result;
        for (const listener of this.listeners) {
            listener(result);
        }
    }

    public updateSessionCount(serviceId: string, count: SessionCountResponse | undefined): void {
        if (this.disposed) {
            return;
        }

        let changed = false;
        const containers = this.currentResult.containers.map(container => {
            if (container.serviceId !== serviceId || (!count && !container.sessionCount)) {
                return container;
            }
            const updated = { ...container };
            if (count) {
                updated.sessionCount = count;
            } else {
                delete updated.sessionCount;
            }
            changed = true;
            return updated;
        });
        if (changed) {
            this.update({ ...this.currentResult, containers });
        }
    }

    public subscribe(listener: SidebarSyncListener): { dispose: () => void } {
        if (this.disposed) {
            return { dispose: () => undefined };
        }

        this.listeners.add(listener);
        return {
            dispose: () => this.listeners.delete(listener),
        };
    }

    public dispose(): void {
        this.disposed = true;
        this.listeners.clear();
    }
}

export interface SidebarViewOptions {
    state: SidebarSyncState;
    sync: Pick<ContainerSync, 'refresh'> & Partial<Pick<ContainerSync, 'start' | 'stop' | 'refreshAfterMutation' | 'runMutation' | 'reconcileContainerOperation' | 'markContainerDeleted' | 'clearContainerDeleted'>>;
    config: ContainerConfig;
    publicApi: PublicUserContainerApi;
    userIdProvider: Pick<UserIdProvider, 'getCurrentUserId'>;
    userApiFactory?: (baseUrl: string) => UserRestApi;
    getSettings?: () => RemoteSettings;
    cloudMode?: boolean;
    getCloudMode?: () => boolean | Thenable<boolean>;
    isDisconnected?: () => boolean;
    onOpenConfig?: () => void | Promise<void>;
    onOpenAdmin?: () => void | Promise<void>;
    onConnect?: (host: string, giteeRepository?: string) => void | Promise<void | boolean>;
    onDisconnect?: () => void | Promise<void>;
    operationRegistry?: ContainerOperationRegistry;
    creationCancellation?: Pick<ContainerInitializationPoller, 'registerCreation'>;
    showInputBox?: (options: vscode.InputBoxOptions) => Thenable<string | undefined>;
    showQuickPick?: (
        items: readonly CreateContainerQuickPickItem[],
        options: vscode.QuickPickOptions,
    ) => Thenable<CreateContainerQuickPickItem | undefined>;
}

interface SidebarViewContext {
    webviewView: vscode.WebviewView;
    generation: number;
    pageGeneration: number;
}

type SidebarPageMode = 'services' | 'files';

interface QueueOwner {
    userId: string;
    backendApiUrl: string;
}

interface SidebarFileContainer extends UserContainerFileSummary {
    displayName: string;
}

interface RebuildContainerRequest {
    serviceId: string;
    type: ContainerCreationTypeValue;
    giteeUser: string;
    giteeRepository: string;
}

interface SidebarFilesState {
    status: 'idle' | 'loading' | 'ready' | 'error';
    containers: SidebarFileContainer[];
    error?: string;
}

interface SidebarActionState {
    action: string;
    serviceId?: string;
    requestId?: string;
}

type SidebarActionOutcome = 'succeeded' | 'pending' | 'failed' | 'cancelled' | 'busy';

class SidebarActionCancelledError extends Error {
    public readonly code = 'cancelled';
}

const SIDEBAR_RECONCILIATION_TIMEOUT_MS = 60_000;

export class SidebarViewProvider implements vscode.WebviewViewProvider, vscode.Disposable {
    private readonly state: SidebarSyncState;
    private readonly sync: Pick<ContainerSync, 'refresh'> & Partial<Pick<ContainerSync, 'start' | 'stop' | 'refreshAfterMutation' | 'runMutation' | 'reconcileContainerOperation' | 'markContainerDeleted' | 'clearContainerDeleted'>>;
    private readonly config: ContainerConfig;
    private readonly publicApi: PublicUserContainerApi;
    private readonly userIdProvider: Pick<UserIdProvider, 'getCurrentUserId'>;
    private readonly userApiFactory: (baseUrl: string) => UserRestApi;
    private readonly getSettings: () => RemoteSettings;
    private readonly getCloudMode: () => boolean | Thenable<boolean>;
    private cloudMode: boolean;
    private readonly isDisconnected: () => boolean;
    private readonly onOpenConfig: (() => void | Promise<void>) | undefined;
    private readonly onOpenAdmin: (() => void | Promise<void>) | undefined;
    private readonly onConnect: ((host: string, giteeRepository?: string) => void | Promise<void | boolean>) | undefined;
    private readonly onDisconnect: (() => void | Promise<void>) | undefined;
    private readonly operationRegistry: ContainerOperationRegistry | undefined;
    private readonly creationCancellation: SidebarViewOptions['creationCancellation'];
    private readonly showInputBox: (options: vscode.InputBoxOptions) => Thenable<string | undefined>;
    private readonly showQuickPick: (
        items: readonly CreateContainerQuickPickItem[],
        options: vscode.QuickPickOptions,
    ) => Thenable<CreateContainerQuickPickItem | undefined>;
    private readonly stateSubscription: { dispose: () => void };
    private readonly operationSubscription: { dispose: () => void };
    private readonly optimisticallyRemovedServiceIds = new Set<string>();
    private readonly activeRequestIds = new Set<string>();
    private readonly activeActions = new Map<string, SidebarActionState>();
    private readonly initializationControllers = new Map<AbortController, SidebarViewContext | undefined>();
    private readonly deletedServicesDuringCreation = new Map<AbortController, Set<string>>();
    private readonly reconciliationTimers = new Map<string, { operationId: number; timer: ReturnType<typeof setTimeout> }>();
    private pageMode: SidebarPageMode = 'services';
    private waitingQueue?: QueueOwner & { text: string };
    private queueRead?: { owner?: QueueOwner };
    private containerFiles: SidebarFilesState = { status: 'idle', containers: [] };
    private containerFilesGeneration = 0;
    private containerFilesRequestGeneration = 0;
    private containerFilesTimer: ReturnType<typeof setInterval> | undefined;
    private containerFilesRefreshInFlight = false;

    private webviewView: vscode.WebviewView | undefined;
    private messageSubscription: vscode.Disposable | undefined;
    private viewDisposeSubscription: vscode.Disposable | undefined;
    private viewVisibilitySubscription: vscode.Disposable | undefined;
    private adminCheckInFlight: { context?: SidebarViewContext; promise: Promise<void> } | undefined;
    private createInFlight: Promise<void> | undefined;
    private readonly containerOperationCounts = new Map<string, number>();
    private pageError: ContainerSyncError | undefined;
    private pageReady = false;
    private adminAllowed = false;
    private viewGeneration = 0;
    private pageGeneration = 0;
    private anonymousActionSequence = 0;
    private disposed = false;

    constructor(options: SidebarViewOptions) {
        this.state = options.state;
        this.sync = options.sync;
        this.config = options.config;
        this.publicApi = options.publicApi;
        this.userIdProvider = options.userIdProvider;
        this.userApiFactory = options.userApiFactory ?? (baseUrl => new RestClient(baseUrl).user);
        this.getSettings = options.getSettings ?? getRemoteSettings;
        this.cloudMode = options.cloudMode === true;
        this.getCloudMode = options.getCloudMode ?? (() => this.cloudMode);
        this.isDisconnected = options.isDisconnected ?? (() => !vscode.env.remoteName);
        this.onOpenConfig = options.onOpenConfig;
        this.onOpenAdmin = options.onOpenAdmin;
        this.onConnect = options.onConnect;
        this.onDisconnect = options.onDisconnect;
        this.operationRegistry = options.operationRegistry;
        this.creationCancellation = options.creationCancellation;
        this.showInputBox = options.showInputBox ?? (inputOptions => vscode.window.showInputBox(inputOptions));
        this.showQuickPick = options.showQuickPick ?? ((items, pickOptions) => vscode.window.showQuickPick(items, pickOptions));
        this.stateSubscription = this.state.subscribe(() => this.handleSyncStateUpdated());
        this.operationSubscription = this.operationRegistry?.subscribe(event => {
            if (event.type === 'started' && (event.operation.action === 'delete' || event.operation.action === 'permanent-delete')) {
                for (const deletedServiceIds of this.deletedServicesDuringCreation.values()) {
                    deletedServiceIds.add(event.operation.serviceId);
                }
            }
            if (event.type === 'completed') {
                this.clearReconciliationTimer(event.operation.serviceId, event.operation.operationId);
            }
            this.render();
        }) ?? { dispose: () => undefined };
    }

    public async resolveWebviewView(webviewView: vscode.WebviewView): Promise<void> {
        if (this.disposed) {
            return Promise.resolve();
        }

        this.stopContainerFilesAutoRefresh();
        this.clearWaitingQueue();
        const generation = ++this.viewGeneration;
        const pageGeneration = ++this.pageGeneration;
        this.pageMode = 'services';
        this.containerFilesGeneration++;
        this.containerFilesRequestGeneration++;
        const context: SidebarViewContext = { webviewView, generation, pageGeneration };
        this.messageSubscription?.dispose();
        this.viewDisposeSubscription?.dispose();
        this.viewVisibilitySubscription?.dispose();
        this.webviewView = webviewView;
        this.pageReady = false;
        this.pageError = undefined;
        this.adminAllowed = false;
        this.activeRequestIds.clear();
        this.activeActions.clear();
        this.viewDisposeSubscription = webviewView.onDidDispose(() => {
            if (this.webviewView !== webviewView) {
                return;
            }
            this.stopContainerFilesAutoRefresh();
            this.viewGeneration++;
            this.webviewView = undefined;
            this.messageSubscription?.dispose();
            this.viewVisibilitySubscription?.dispose();
            this.messageSubscription = undefined;
            this.viewDisposeSubscription = undefined;
            this.viewVisibilitySubscription = undefined;
            this.adminCheckInFlight = undefined;
            this.activeRequestIds.clear();
            this.activeActions.clear();
            this.abortInitializations(context);
        });
        const cloudMode = await this.getCloudMode();
        if (!this.isActiveView(context)) {
            return;
        }
        const previousCloudMode = this.cloudMode;
        this.cloudMode = cloudMode;
        if (previousCloudMode !== cloudMode) {
            if (cloudMode) {
                this.sync.stop?.();
            } else {
                this.sync.start?.();
            }
        }

        webviewView.webview.options = {
            enableScripts: true,
            enableForms: false,
            localResourceRoots: [],
        };
        this.messageSubscription = webviewView.webview.onDidReceiveMessage(message => {
            const currentContext = this.getViewContext();
            if (!currentContext || currentContext.webviewView !== webviewView) {
                return;
            }
            void this.handleMessage(currentContext, message);
        });
        this.viewVisibilitySubscription = webviewView.onDidChangeVisibility?.(() => {
            if (webviewView.visible && this.webviewView === webviewView) {
                const currentContext = this.getViewContext();
                if (currentContext) {
                    void this.refreshForVisibleView(currentContext);
                }
            } else if (!webviewView.visible && this.webviewView === webviewView) {
                this.stopContainerFilesAutoRefresh();
                this.clearWaitingQueue();
            }
        });

        this.render();
        return this.preparePage(context);
    }

    public createContainerFromPrompt(context?: SidebarViewContext, rebuild?: RebuildContainerRequest): Promise<void> {
        if (this.createInFlight) {
            return this.createInFlight;
        }

        const viewContext = context ?? this.getViewContext();
        this.createInFlight = this.performCreateContainer(viewContext, rebuild)
            .catch(error => {
                if (!(error instanceof SidebarActionCancelledError) && this.isActiveView(viewContext)) {
                    this.showError(error);
                }
            })
            .finally(() => {
                this.createInFlight = undefined;
            });
        return this.createInFlight;
    }

    public async refreshCloudMode(): Promise<void> {
        const context = this.getViewContext();
        if (!context) {
            return;
        }
        await this.refreshForVisibleView(context);
    }

    public async openConfigFile(): Promise<void> {
        if (await this.getCloudMode() || !this.onOpenConfig) {
            throw new Error('当前模式不支持打开配置文件');
        }
        if (!(await this.publicApi.checkAdmin()).admin) {
            throw new Error('当前用户没有管理员权限');
        }
        await this.onOpenConfig();
    }

    public dispose(): void {
        if (this.disposed) {
            return;
        }
        this.disposed = true;
        this.stateSubscription.dispose();
        this.operationSubscription.dispose();
        this.messageSubscription?.dispose();
        this.viewDisposeSubscription?.dispose();
        this.viewVisibilitySubscription?.dispose();
        this.stopContainerFilesAutoRefresh();
        this.messageSubscription = undefined;
        this.viewDisposeSubscription = undefined;
        this.viewVisibilitySubscription = undefined;
        this.containerOperationCounts.clear();
        this.optimisticallyRemovedServiceIds.clear();
        this.activeRequestIds.clear();
        this.activeActions.clear();
        this.clearReconciliationTimers();
        this.viewGeneration++;
        this.pageGeneration++;
        this.containerFilesGeneration++;
        this.containerFilesRequestGeneration++;
        this.adminCheckInFlight = undefined;
        this.webviewView = undefined;
        this.abortInitializations();
    }

    private async refreshForVisibleView(context: SidebarViewContext): Promise<void> {
        if (!this.isActiveView(context)) {
            return;
        }
        this.clearWaitingQueue();
        const refreshedContext: SidebarViewContext = {
            webviewView: context.webviewView,
            generation: context.generation,
            pageGeneration: ++this.pageGeneration,
        };

        const cloudMode = await this.getCloudMode();
        if (!this.isCurrentPage(refreshedContext)) {
            return;
        }
        const previousCloudMode = this.cloudMode;
        this.cloudMode = cloudMode;
        if (previousCloudMode !== cloudMode) {
            if (cloudMode) {
                this.sync.stop?.();
            } else {
                this.sync.start?.();
            }
        }
        this.pageReady = false;
        this.pageError = undefined;
        this.adminAllowed = false;
        this.render();
        await this.preparePage(refreshedContext);
        if (!this.isCurrentPage(refreshedContext)) {
            return;
        }
        if (this.pageMode === 'files' && !this.cloudMode && refreshedContext.webviewView.visible) {
            await this.refreshContainerFiles(refreshedContext, false);
            this.startContainerFilesAutoRefresh();
        } else {
            this.stopContainerFilesAutoRefresh();
        }
    }

    private async preparePage(context?: SidebarViewContext): Promise<void> {
        if (!this.isCurrentPage(context)) {
            return;
        }

        if (this.cloudMode) {
            this.pageReady = true;
            this.render();
            return;
        }

        this.pageReady = false;
        this.pageError = undefined;
        this.adminAllowed = false;
        this.render();

        let settings: RemoteSettings;
        try {
            settings = this.getSettings();
        } catch (error) {
            console.error('侧边栏页面准备失败', error);
            if (!this.isCurrentPage(context)) {
                return;
            }
            this.pageError = toSidebarError(error, 'settings_error', '读取 云端沙箱 服务设置失败');
            this.render();
            return;
        }

        if (!settings.backendApiUrl) {
            if (!this.isCurrentPage(context)) {
                return;
            }
            this.pageError = {
                code: 'api_url_missing',
                message: '未配置后端 云端沙箱 管理服务的 API 地址',
            };
            this.render();
            return;
        }

        let userId: string;
        try {
            userId = await this.userIdProvider.getCurrentUserId();
        } catch (error) {
            if (!this.isCurrentPage(context)) {
                return;
            }
            this.pageError = toSidebarError(error, 'user_id_missing', '未获取到当前用户 ID');
            this.render();
            return;
        }
        if (!userId) {
            if (!this.isCurrentPage(context)) {
                return;
            }
            this.pageError = {
                code: 'user_id_missing',
                message: '未获取到当前用户 ID',
            };
            this.render();
            return;
        }

        if (!this.isCurrentPage(context)) {
            return;
        }
        this.pageReady = true;
        this.render();
        void this.checkAdmin(context);
        void this.refreshWaitingQueue({ userId, backendApiUrl: settings.backendApiUrl });
    }

    private async checkAdmin(context?: SidebarViewContext): Promise<void> {
        if (!this.isCurrentPage(context) || this.cloudMode) {
            return;
        }

        const existingRequest = this.adminCheckInFlight;
        if (existingRequest && existingRequest.context === context) {
            await existingRequest.promise;
            return;
        }

        const promise = (async () => {
            try {
                const response = await this.publicApi.checkAdmin();
                if (this.isCurrentPage(context)) {
                    this.adminAllowed = response.admin;
                    this.render();
                }
            } catch (error) {
                console.error('侧边栏管理员权限检查失败', error);
                if (this.isCurrentPage(context)) {
                    this.adminAllowed = false;
                    this.render();
                }
            }
        })();
        const request = { context, promise };
        this.adminCheckInFlight = request;
        try {
            await promise;
        } finally {
            if (this.adminCheckInFlight === request) {
                this.adminCheckInFlight = undefined;
            }
        }
    }

    private render(): void {
        if (!this.webviewView || this.disposed) {
            return;
        }

        if (this.cloudMode) {
            this.setWebviewHtml(renderCloudHtml(this.activeActions));
            return;
        }

        if (this.pageMode === 'files') {
            this.setWebviewHtml(renderContainerFilesHtml(
                this.containerFiles,
                this.adminAllowed,
                this.safeIsDisconnected(),
                this.activeActions,
            ));
            return;
        }

        const result = this.state.getState();
        const containers = result.containers
            .filter(container => !this.optimisticallyRemovedServiceIds.has(container.serviceId))
            .map(container => this.applyOperationOverlay(container));
        const activeOperationIds = new Set([
            ...this.containerOperationCounts.keys(),
            ...(this.operationRegistry?.list().map(operation => operation.serviceId) ?? []),
        ]);
        const hasActiveOperation = activeOperationIds.size > 0;
        const error = this.pageError ?? result.error;
        if (error && !hasActiveOperation && this.activeActions.size === 0) {
            this.setWebviewHtml(renderErrorHtml(error.message));
            return;
        }
        if (!this.pageReady) {
            if (containers.length) {
                this.setWebviewHtml(renderSidebarHtml(
                    containers,
                    this.adminAllowed,
                    this.safeIsDisconnected(),
                    activeOperationIds,
                    this.activeActions,
                ));
            } else {
                this.setWebviewHtml(renderLoadingHtml());
            }
            return;
        }

        this.setWebviewHtml(renderSidebarHtml(
            containers,
            this.adminAllowed,
            this.safeIsDisconnected(),
            activeOperationIds,
            this.activeActions,
        ));
    }

    private handleSyncStateUpdated(): void {
        const result = this.state.getState();
        for (const serviceId of this.optimisticallyRemovedServiceIds) {
            if (!result.containers.some(container => container.serviceId === serviceId)) {
                this.optimisticallyRemovedServiceIds.delete(serviceId);
            }
        }
        this.render();
    }

    private optimisticallyRemoveContainer(serviceId: string): void {
        this.optimisticallyRemovedServiceIds.add(serviceId);
        this.render();
    }

    private restoreOptimisticallyRemovedContainer(serviceId: string): void {
        if (this.optimisticallyRemovedServiceIds.delete(serviceId)) {
            this.render();
        }
    }

    private refreshAfterMutation(): Promise<ContainerSyncResult> {
        return this.sync.refreshAfterMutation
            ? this.sync.refreshAfterMutation()
            : this.sync.refresh();
    }

    private runMutation<T>(operation: () => Promise<T>): Promise<T> {
        return this.sync.runMutation
            ? this.sync.runMutation(operation)
            : operation();
    }

    private markContainerDeleted(serviceId: string): void {
        this.sync.markContainerDeleted?.(serviceId);
    }

    private clearContainerDeleted(serviceId: string): void {
        this.sync.clearContainerDeleted?.(serviceId);
    }

    private async reconcileContainerOperation(operation: ContainerOperationState): Promise<boolean> {
        if (this.sync.reconcileContainerOperation) {
            return this.sync.reconcileContainerOperation(operation);
        }
        await this.refreshAfterMutation();
        return true;
    }

    private scheduleReconciliationTimeout(operation: ContainerOperationState): void {
        const serviceId = operation.serviceId;
        this.clearReconciliationTimer(serviceId);
        const timer = setTimeout(() => {
            const entry = this.reconciliationTimers.get(serviceId);
            if (!entry || entry.operationId !== operation.operationId) {
                return;
            }
            this.reconciliationTimers.delete(serviceId);
            const current = this.operationRegistry?.get(serviceId);
            if (!current || current.operationId !== operation.operationId || current.phase !== 'reconciling') {
                return;
            }
            this.operationRegistry?.complete(serviceId, 'failed', operation.operationId);
            void showCopyableErrorMessage(
                `服务 "${serviceId}" 的${getContainerOperationStatus(operation.action)}状态确认超时，请刷新后重试`,
                { modal: true },
            );
        }, SIDEBAR_RECONCILIATION_TIMEOUT_MS);
        this.reconciliationTimers.set(serviceId, { operationId: operation.operationId, timer });
    }

    private clearReconciliationTimer(serviceId: string, operationId?: number): void {
        const entry = this.reconciliationTimers.get(serviceId);
        if (!entry || operationId !== undefined && entry.operationId !== operationId) {
            return;
        }
        clearTimeout(entry.timer);
        this.reconciliationTimers.delete(serviceId);
    }

    private clearReconciliationTimers(): void {
        for (const entry of this.reconciliationTimers.values()) {
            clearTimeout(entry.timer);
        }
        this.reconciliationTimers.clear();
    }

    private applyOperationOverlay(container: SyncedContainer): SyncedContainer {
        const operation = this.operationRegistry?.get(container.serviceId);
        if (!operation) {
            return container;
        }
        return {
            ...container,
            remote: true,
            status: getContainerOperationStatus(operation.action),
            error: undefined,
        };
    }

    private findActiveActionKey(action: string, serviceId?: string): string | undefined {
        for (const [key, state] of this.activeActions) {
            if (state.action === action && state.serviceId === serviceId) {
                return key;
            }
        }
        return undefined;
    }

    private setWebviewHtml(html: string): void {
        if (!this.webviewView || this.disposed) {
            return;
        }
        if (stripWebviewNonces(this.webviewView.webview.html) === stripWebviewNonces(html)) {
            return;
        }
        this.webviewView.webview.html = html;
    }

    private async handleMessage(context: SidebarViewContext, message: unknown): Promise<void> {
        if (!this.isActiveView(context) || !isRecord(message) || typeof message.command !== 'string') {
            return;
        }

        const action = message.command;
        if (action === 'waitingQueueReady') {
            // A new document may have missed a queue update while its script was loading.
            if (this.pageMode === 'services' && this.waitingQueue) {
                this.postWebviewMessage({ command: 'waitingQueue', text: this.waitingQueue.text, replay: true });
            }
            return;
        }
        const serviceId = typeof message.serviceId === 'string' ? message.serviceId : undefined;
        const requestId = typeof message.requestId === 'string' ? message.requestId.trim() || undefined : undefined;
        const requestKey = requestId
            ? `${context.generation}:${action}:${serviceId ?? ''}:${requestId}`
            : undefined;
        if (requestKey && this.activeRequestIds.has(requestKey)) {
            this.completeWebviewAction(context, action, serviceId, requestId, 'busy');
            return;
        }
        if (this.findActiveActionKey(action, serviceId)
            && !['connect', 'restart', 'delete'].includes(action)) {
            this.completeWebviewAction(context, action, serviceId, requestId, 'busy');
            return;
        }
        if (requestKey) {
            this.activeRequestIds.add(requestKey);
        }
        const actionKey = requestKey ?? `${context.generation}:anonymous:${++this.anonymousActionSequence}`;
        this.activeActions.set(actionKey, { action, serviceId, requestId });
        this.render();
        let outcome: SidebarActionOutcome = 'succeeded';
        try {
            if (this.pageMode === 'files'
                && ['create', 'connect', 'restart', 'delete', 'removeHistory', 'clearExpired', 'openNovnc'].includes(action)) {
                throw new Error('当前页面不支持此操作');
            }
            switch (action) {
                case 'refresh':
                    this.pageError = undefined;
                    this.render();
                    if (this.pageMode === 'files') {
                        await this.refreshContainerFiles(context);
                    } else if (!this.pageReady) {
                        await this.preparePage(context);
                    } else {
                        await this.sync.refresh();
                    }
                    return;
                case 'toggleContainerFiles':
                    if (this.cloudMode || this.pageMode !== 'services') {
                        throw new Error('当前页面不支持此操作');
                    }
                    await this.toggleContainerFiles(context);
                    return;
                case 'returnToServices':
                    if (this.pageMode !== 'files') {
                        throw new Error('当前页面不支持此操作');
                    }
                    this.returnToServiceList();
                    return;
                case 'retryContainerFiles':
                    if (this.pageMode !== 'files') {
                        throw new Error('当前页面不支持此操作');
                    }
                    await this.refreshContainerFiles(context);
                    return;
                case 'openContainerFileShare':
                    if (this.pageMode !== 'files') {
                        throw new Error('当前页面不支持此操作');
                    }
                    await this.openContainerFileShare(serviceId);
                    return;
                case 'rebuildExpiredContainer':
                    await this.rebuildExpiredContainer(context, serviceId);
                    return;
                case 'openConfig':
                    if (!this.adminAllowed) {
                        throw new Error('当前用户没有管理员权限');
                    }
                    await this.openConfigFile();
                    return;
                case 'openAdmin':
                    if (!this.adminAllowed || !this.onOpenAdmin) {
                        throw new Error('当前用户没有管理员权限');
                    }
                    await this.onOpenAdmin();
                    return;
                case 'openHelp': {
                    const url = Buffer.from(HELP_MANUAL_URL_BASE64, 'base64').toString('utf8');
                    await vscode.commands.executeCommand('simpleBrowser.show', url);
                    return;
                }
                case 'create':
                    await this.createContainerFromPrompt(context);
                    return;
                case 'cancelWaitingQueue':
                    await this.cancelWaitingQueue(context);
                    return;
                case 'disconnect':
                    if (!this.cloudMode || !this.onDisconnect) {
                        throw new Error('当前模式不支持断开连接');
                    }
                    await this.onDisconnect();
                    return;
                case 'connect':
                    await this.connectContainer(serviceId);
                    return;
                case 'copyServiceId': {
                    const isFilesPage = this.pageMode === 'files';
                    const id = isFilesPage
                        ? this.containerFiles.containers.find(item => item.service_id === serviceId)?.service_id
                        : this.findContainer(serviceId)?.serviceId;
                    if (!id) {
                        throw new Error('无法复制服务 ID');
                    }
                    await vscode.env.clipboard.writeText(id);
                    if (this.isActiveView(context) && !isFilesPage) {
                        void vscode.window.showInformationMessage('云端沙箱标识码已复制，请按需联系支持人员获取帮助');
                    }
                    return;
                }
                case 'openNovnc':
                    await this.openNovncUrl(serviceId);
                    return;
                case 'restart':
                    outcome = await this.runContainerAction(serviceId, 'restart', id => this.publicApi.restartContainer(id));
                    return;
                case 'delete':
                    outcome = await this.deleteContainer(serviceId);
                    return;
                case 'removeHistory':
                    await this.removeHistory(serviceId);
                    return;
                case 'clearExpired':
                    await this.removeExpiredContainers();
                    return;
                default:
                    throw new Error(`不支持的侧栏操作：${action}`);
            }
        } catch (error) {
            outcome = error instanceof SidebarActionCancelledError ? 'cancelled' : 'failed';
            if (outcome === 'failed' && this.isActiveView(context)) {
                this.showError(error, !['copyServiceId', 'openNovnc'].includes(action));
            }
        } finally {
            if (requestKey) {
                this.activeRequestIds.delete(requestKey);
            }
            this.activeActions.delete(actionKey);
            this.render();
            this.completeWebviewAction(context, action, serviceId, requestId, outcome);
        }
    }

    private async toggleContainerFiles(context: SidebarViewContext): Promise<void> {
        this.clearWaitingQueue();
        this.pageMode = 'files';
        this.containerFilesGeneration++;
        await this.refreshContainerFiles(context);
        this.startContainerFilesAutoRefresh();
    }

    private returnToServiceList(): void {
        this.stopContainerFilesAutoRefresh();
        this.pageMode = 'services';
        this.containerFilesGeneration++;
        this.containerFilesRequestGeneration++;
        this.render();
        void this.refreshWaitingQueue();
    }

    private clearWaitingQueue(): void {
        this.queueRead = undefined;
        if (this.waitingQueue) {
            this.waitingQueue = undefined;
            this.postWebviewMessage({ command: 'waitingQueue', text: '' });
        }
    }

    private async queueOwner(): Promise<QueueOwner> {
        const userId = (await this.userIdProvider.getCurrentUserId()).trim();
        const { backendApiUrl } = this.getSettings();
        if (!userId || !backendApiUrl) {
            throw new Error('未获取到当前用户或沙箱服务地址');
        }
        return { userId, backendApiUrl };
    }

    public async refreshWaitingQueue(owner?: QueueOwner): Promise<void> {
        const context = this.getViewContext();
        if (!context?.webviewView.visible || !this.pageReady || this.pageMode !== 'services' || this.cloudMode) {
            return;
        }
        // Coalesce slow periodic reads. A mutation or page change always supersedes them.
        if (owner && this.queueRead?.owner && sameQueueOwner(owner, this.queueRead.owner)) {
            return;
        }
        const read = { owner };
        this.queueRead = read;
        const isCurrent = () => this.isCurrentPage(context) && this.queueRead === read;
        try {
            const target = owner ?? await this.queueOwner();
            if (!isCurrent()) {
                return;
            }
            read.owner = target;
            if (this.waitingQueue && !sameQueueOwner(this.waitingQueue, target)) {
                this.waitingQueue = undefined;
                this.postWebviewMessage({ command: 'waitingQueue', text: '' });
            }
            const items = await this.userApiFactory(target.backendApiUrl).listWaitingQueue(target.userId);
            if (!isCurrent()) {
                return;
            }
            if (!Array.isArray(items) || !items.length || !items.every(item => typeof item?.service_id === 'string'
                && item.service_id.trim() && Number.isSafeInteger(item.waiting_ahead) && item.waiting_ahead >= 0)) {
                this.clearWaitingQueue();
                return;
            }
            const current = await this.queueOwner();
            if (!isCurrent()) {
                return;
            }
            if (!sameQueueOwner(current, target)) {
                this.clearWaitingQueue();
                return;
            }
            const ahead = items.reduce((least, item) => Math.min(least, item.waiting_ahead), Infinity);
            const text = items.length === 1
                ? `已在排队等候创建云端沙箱，前方剩余 ${ahead} 个，请耐心等候`
                : `已提交 ${items.length} 个排队等候请求，前方剩余 ${ahead} 个，请耐心等候`;
            if (this.waitingQueue?.text !== text) {
                this.waitingQueue = { ...target, text };
                this.postWebviewMessage({ command: 'waitingQueue', text });
            }
        } catch {
            // This optional request must never block or replace the service list.
            if (isCurrent()) {
                this.clearWaitingQueue();
            }
        } finally {
            if (this.queueRead === read) {
                this.queueRead = undefined;
            }
        }
    }

    private async cancelWaitingQueue(context: SidebarViewContext): Promise<void> {
        const queue = this.waitingQueue;
        if (!queue || this.pageMode !== 'services' || this.cloudMode || !this.isCurrentPage(context)) {
            return;
        }
        const confirmation = await vscode.window.showInformationMessage('是否取消全部的排队请求？', { modal: true }, '确认');
        if (confirmation !== '确认') {
            return;
        }
        try {
            const target = await this.queueOwner();
            if (!this.isCurrentPage(context) || !this.waitingQueue) {
                return;
            }
            if (!sameQueueOwner(queue, target) || !sameQueueOwner(this.waitingQueue, target)) {
                void this.refreshWaitingQueue();
                return;
            }
            await this.userApiFactory(target.backendApiUrl).deleteWaitingQueue({ user_id: target.userId, max_count: 1000 });
            void this.refreshWaitingQueue();
        } catch (error) {
            if (this.isCurrentPage(context)) {
                void vscode.window.showErrorMessage(`取消排队请求失败：${error instanceof Error ? error.message : String(error)}`);
            }
        }
    }

    private async refreshContainerFiles(context: SidebarViewContext, reportRefreshFailure = true): Promise<void> {
        if (this.containerFilesRefreshInFlight) {
            return;
        }
        this.containerFilesRefreshInFlight = true;
        const pageGeneration = this.containerFilesGeneration;
        const requestGeneration = ++this.containerFilesRequestGeneration;
        const existing = this.containerFiles;
        const hasLoadedData = existing.status === 'ready' || existing.containers.length > 0;

        try {
            this.containerFiles = {
                status: hasLoadedData ? 'ready' : 'loading',
                containers: existing.containers,
            };
            this.render();
            const settings = this.getSettings();
            if (!settings.backendApiUrl) {
                throw new Error('未配置后端 云端沙箱 管理服务的 API 地址');
            }
            const userId = await this.userIdProvider.getCurrentUserId();
            if (!userId.trim()) {
                throw new Error('未获取到当前用户 ID');
            }
            if (!this.isCurrentContainerFilesRequest(context, pageGeneration, requestGeneration)) {
                return;
            }

            const response = await this.userApiFactory(settings.backendApiUrl).getContainerFiles(userId);
            if (!this.isCurrentContainerFilesRequest(context, pageGeneration, requestGeneration)) {
                return;
            }
            const displayNames = await this.getContainerFileDisplayNames();
            if (!this.isCurrentContainerFilesRequest(context, pageGeneration, requestGeneration)) {
                return;
            }

            this.containerFiles = {
                status: 'ready',
                containers: response.containers.map(container => ({
                    ...container,
                    displayName: displayNames.get(container.service_id)
                        ?? getContainerHostName(container.gitee_user, container.gitee_repository),
                })),
            };
        } catch (error) {
            if (!this.isCurrentContainerFilesRequest(context, pageGeneration, requestGeneration)) {
                return;
            }
            const message = toSidebarError(error, 'container_files_error', '获取产物列表失败').message;
            this.containerFiles = {
                status: hasLoadedData ? 'ready' : 'error',
                containers: existing.containers,
                error: message,
            };
            if (hasLoadedData && reportRefreshFailure) {
                if (!showMaintenanceAnnouncement(error)) {
                    void vscode.window.showErrorMessage(`刷新产物列表失败：${message}`);
                }
            }
        } finally {
            this.containerFilesRefreshInFlight = false;
        }

        if (this.isCurrentContainerFilesRequest(context, pageGeneration, requestGeneration)) {
            this.render();
        }
    }

    private startContainerFilesAutoRefresh(): void {
        this.stopContainerFilesAutoRefresh();
        const context = this.getViewContext();
        if (!context || this.pageMode !== 'files' || this.cloudMode || !context.webviewView.visible) {
            return;
        }

        let intervalMs = 5_000;
        try {
            const intervalSeconds = this.getSettings().statusSyncInterval;
            intervalMs = Math.max(1, Number.isFinite(intervalSeconds) && intervalSeconds > 0 ? intervalSeconds * 1_000 : 5_000);
        } catch (error) {
            console.error('读取自动刷新间隔失败', error);
        }

        this.containerFilesTimer = setInterval(() => {
            const currentContext = this.getViewContext();
            if (!currentContext || this.pageMode !== 'files' || this.cloudMode || !currentContext.webviewView.visible) {
                this.stopContainerFilesAutoRefresh();
                return;
            }
            if (!this.containerFilesRefreshInFlight) {
                void this.refreshContainerFiles(currentContext, false);
            }
        }, intervalMs);
    }

    private stopContainerFilesAutoRefresh(): void {
        if (this.containerFilesTimer) {
            clearInterval(this.containerFilesTimer);
            this.containerFilesTimer = undefined;
        }
    }

    private async getContainerFileDisplayNames(): Promise<Map<string, string>> {
        try {
            const document = await this.config.read();
            const names = new Map<string, string>();
            for (const entry of this.config.list(document.config)) {
                if (names.has(entry.serviceId)) {
                    continue;
                }
                names.set(entry.serviceId, entry.name?.trim() || entry.host.trim() || 'sandbox');
            }
            return names;
        } catch {
            return new Map();
        }
    }

    private isCurrentContainerFilesRequest(
        context: SidebarViewContext,
        pageGeneration: number,
        requestGeneration: number,
    ): boolean {
        return this.pageMode === 'files'
            && this.containerFilesGeneration === pageGeneration
            && this.containerFilesRequestGeneration === requestGeneration
            && this.isCurrentPage(context);
    }

    private async openContainerFileShare(serviceId: string | undefined): Promise<void> {
        const container = this.containerFiles.containers.find(item => item.service_id === serviceId);
        const fileShareUrl = container?.file_share_url.trim();
        if (!fileShareUrl) {
            throw new Error('该云端沙箱没有可用的产物共享链接。');
        }

        let url: URL;
        try {
            url = new URL(fileShareUrl);
        } catch {
            throw new Error('产物共享链接无效，无法打开。');
        }
        if ((url.protocol !== 'http:' && url.protocol !== 'https:') || !url.hostname) {
            throw new Error('产物共享链接无效，无法打开。');
        }

        try {
            await vscode.commands.executeCommand('simpleBrowser.show', url.toString());
        } catch {
            throw new Error('无法打开产物共享链接。');
        }
    }

    private async rebuildExpiredContainer(context: SidebarViewContext, serviceId: string | undefined): Promise<void> {
        if (this.cloudMode || this.pageMode !== 'files' || !serviceId) {
            throw new Error('当前页面不支持此操作');
        }
        if (!this.safeIsDisconnected()) {
            throw new Error('当前连接状态不支持创建云端沙箱');
        }
        if (this.createInFlight) {
            throw new Error('已有服务正在创建，请稍后重试');
        }
        const original = this.containerFiles.containers.find(item => item.service_id === serviceId);
        const originalType = original && isContainerCreationTypeValue(original.type) ? original.type : undefined;
        if (!original || original.status.toLowerCase() !== 'expired') {
            throw new Error('仅已过期的云端沙箱可以重建，请刷新产物列表后重试');
        }
        if (!originalType) {
            throw new Error('该云端沙箱的容器类型无效，无法重建');
        }

        const filesGeneration = this.containerFilesGeneration;
        const confirmation = await vscode.window.showInformationMessage(
            '即将基于旧的历史产物数据创建新的云端沙箱\n请确认是否重建？',
            { modal: true },
            '确认',
        );
        if (confirmation !== '确认' || !this.isCurrentPage(context) || this.pageMode !== 'files'
            || this.containerFilesGeneration !== filesGeneration) {
            return;
        }

        const confirmed = this.containerFiles.containers.find(item => item.service_id === serviceId);
        if (!confirmed || confirmed.status.toLowerCase() !== 'expired'
            || !isContainerCreationTypeValue(confirmed.type) || confirmed.type !== originalType) {
            throw new Error('云端沙箱状态或类型已变化，请刷新产物列表后重试');
        }
        if (this.createInFlight) {
            throw new Error('已有服务正在创建，请稍后重试');
        }
        if (this.cloudMode || !this.safeIsDisconnected()) {
            throw new Error('当前连接状态不支持创建云端沙箱');
        }

        this.returnToServiceList();
        await this.createContainerFromPrompt(context, {
            serviceId: confirmed.service_id,
            type: originalType,
            giteeUser: confirmed.gitee_user,
            giteeRepository: confirmed.gitee_repository,
        });
    }

    private async connectContainer(serviceId: string | undefined): Promise<void> {
        const container = this.findContainer(serviceId);
        if (!container || !container.remote) {
            throw new Error('服务已被删除，无法连接');
        }
        if (container.error) {
            throw new Error(`服务 "${container.serviceId}" 当前不可连接：${container.error.message}`);
        }
        if ((this.containerOperationCounts.get(container.serviceId) ?? 0) > 0 || this.operationRegistry?.has(container.serviceId)) {
            throw new Error(`服务 "${container.serviceId}" 正在执行操作，暂时无法连接`);
        }
        if (container.status.toLowerCase() !== 'running') {
            throw new Error(`服务 "${container.serviceId}" 当前状态为“${getStatusLabel(container)}”，仅运行中的服务可以连接`);
        }
        const document = await this.config.read();
        const configuredEntry = this.config.list(document.config)
            .find(entry => entry.serviceId === container.serviceId && !entry.expiresAt);
        if (!configuredEntry?.host.trim()) {
            throw new Error(`服务 "${container.serviceId}" 没有可用的连接配置`);
        }

        const endpoint = configuredEntry.hostName && configuredEntry.port !== undefined
            ? formatContainerEndpoint(configuredEntry.hostName, configuredEntry.port)
            : undefined;
        if (!parseContainerEndpoint(endpoint)) {
            throw new InvalidContainerEndpointError(container.serviceId, endpoint);
        }

        if ((this.containerOperationCounts.get(container.serviceId) ?? 0) > 0 || this.operationRegistry?.has(container.serviceId)) {
            throw new Error(`服务 "${container.serviceId}" 正在执行操作，暂时无法连接`);
        }
        if (!this.onConnect) {
            throw new Error('当前环境没有可用的连接处理器');
        }
        this.beginContainerOperation(container.serviceId);
        try {
            const host = configuredEntry.host.trim();
            const giteeRepository = container.giteeRepository?.trim();
            let started: void | boolean;
            if (giteeRepository) {
                started = await this.onConnect(host, giteeRepository);
            } else {
                started = await this.onConnect(host);
            }
            if (started === false) {
                throw new SidebarActionCancelledError('连接已取消');
            }
        } finally {
            this.endContainerOperation(container.serviceId);
            this.render();
        }
    }

    private async openNovncUrl(serviceId: string | undefined): Promise<void> {
        const container = this.findContainer(serviceId);
        if (!container?.remote || !container.novncUrl) {
            throw new Error('当前服务没有可用的沙箱访问链接');
        }
        const base = container.novncUrl.trim();
        if (!/^https?:\/\//i.test(base)) {
            throw new Error('沙箱访问链接格式无效');
        }
        const separator = base.includes('?') ? '&' : '?';
        const url = `${base}${separator}autoconnect=true`;
        await vscode.commands.executeCommand('simpleBrowser.show', url);
        await vscode.commands.executeCommand('workbench.action.closeSidebar');
    }

    private async runContainerAction(
        serviceId: string | undefined,
        operationAction: ContainerOperationAction,
        action: (serviceId: string) => Promise<void>,
    ): Promise<'succeeded' | 'pending'> {
        const container = this.findContainer(serviceId);
        if (!container || !container.remote) {
            throw new Error('服务已被删除，无法执行此操作');
        }
        if (!serviceId) {
            throw new Error('缺少服务 ID');
        }
        if (operationAction === 'restart' && container.status.toLowerCase() === 'failed') {
            throw new Error(`服务 "${container.serviceId}" 处于失败状态，不能重启`);
        }
        if ((this.containerOperationCounts.get(container.serviceId) ?? 0) > 0 || this.operationRegistry?.has(container.serviceId)) {
            throw new Error(`服务 "${container.serviceId}" 正在执行操作，请稍后重试`);
        }
        const operation = this.claimContainerOperation(serviceId, operationAction);
        this.beginContainerOperation(serviceId);
        let succeeded = false;
        let reconciling = false;
        try {
            // Lifecycle API requests must not hold the local config mutation gate.
            // Status refreshes are needed to reconcile the operation while it runs.
            await action(serviceId);
            if (operation) {
                const currentOperation = this.operationRegistry?.setPhase(serviceId, 'reconciling', operation.operationId);
                if (currentOperation) {
                    this.scheduleReconciliationTimeout(currentOperation);
                    const confirmed = await this.reconcileContainerOperation(currentOperation);
                    reconciling = !confirmed;
                    succeeded = confirmed;
                }
            } else {
                await this.refreshAfterMutation();
                succeeded = true;
            }
        } finally {
            if (!reconciling) {
                this.releaseContainerOperation(serviceId, succeeded ? 'succeeded' : 'failed', operation?.operationId);
            }
            this.endContainerOperation(serviceId);
            this.render();
        }
        return reconciling ? 'pending' : 'succeeded';
    }

    private async deleteContainer(serviceId: string | undefined): Promise<'succeeded' | 'pending'> {
        if (!serviceId) {
            throw new Error('缺少服务 ID');
        }
        const container = this.findContainer(serviceId);
        if (!container || !container.remote) {
            throw new Error('服务已被删除，无法执行此操作');
        }
        if ((this.containerOperationCounts.get(container.serviceId) ?? 0) > 0 || this.operationRegistry?.has(container.serviceId)) {
            throw new Error(`服务 "${container.serviceId}" 正在执行操作，请稍后重试`);
        }
        const operation = this.claimContainerOperation(serviceId, 'delete');
        this.beginContainerOperation(serviceId);
        this.markContainerDeleted(serviceId);
        this.optimisticallyRemoveContainer(serviceId);
        let succeeded = false;
        let reconciling = false;
        try {
            await this.publicApi.deleteContainer(serviceId);
            await this.runMutation(() => this.removeContainerFromConfig(serviceId));
            if (operation) {
                const currentOperation = this.operationRegistry?.setPhase(serviceId, 'reconciling', operation.operationId);
                if (currentOperation) {
                    this.scheduleReconciliationTimeout(currentOperation);
                    const confirmed = await this.reconcileContainerOperation(currentOperation);
                    reconciling = !confirmed;
                    succeeded = confirmed;
                }
            } else {
                await this.refreshAfterMutation();
                succeeded = true;
            }
        } catch (error) {
            this.clearContainerDeleted(serviceId);
            this.restoreOptimisticallyRemovedContainer(serviceId);
            throw error;
        } finally {
            if (!reconciling) {
                this.releaseContainerOperation(serviceId, succeeded ? 'succeeded' : 'failed', operation?.operationId);
            }
            this.endContainerOperation(serviceId);
            this.render();
        }
        return reconciling ? 'pending' : 'succeeded';
    }

    private async removeHistory(serviceId: string | undefined): Promise<void> {
        if (!serviceId) {
            throw new Error('缺少服务 ID');
        }
        const container = this.findContainer(serviceId);
        if (!container || container.remote || !container.expiresAt) {
            throw new Error('当前条目不是可删除的本地历史条目');
        }
        const removed = await this.runMutation(() => this.removeContainerFromConfig(serviceId));
        if (removed) {
            this.optimisticallyRemoveContainer(serviceId);
        }
        await this.refreshAfterMutation();
    }

    private async removeExpiredContainers(): Promise<void> {
        await this.runMutation(async () => {
            const document = await this.config.read();
            const expiredServiceIds = [...new Set(this.config.list(document.config)
                .filter(entry => Boolean(entry.expiresAt))
                .map(entry => entry.serviceId))];
            let changed = false;
            for (const serviceId of expiredServiceIds) {
                changed = this.config.removeContainer(document.config, serviceId) || changed;
            }
            if (changed) {
                await this.config.write(document);
            }
        });
        await this.refreshAfterMutation();
    }

    private async removeContainerFromConfig(serviceId: string): Promise<boolean> {
        const document = await this.config.read();
        const removed = this.config.removeContainer(document.config, serviceId);
        if (removed) {
            await this.config.write(document);
        }
        return removed;
    }

    private async performCreateContainer(context?: SidebarViewContext, rebuild?: RebuildContainerRequest): Promise<void> {
        if (this.cloudMode || !this.safeIsDisconnected()) {
            return;
        }
        if (!this.isActiveView(context)) {
            return;
        }
        if (!this.pageReady) {
            await this.preparePage(context);
        }
        if (!this.isActiveView(context)) {
            return;
        }
        if (this.pageError || !this.pageReady) {
            if (this.pageError) {
                this.showError(this.pageError.message);
            }
            return;
        }

        const title = '创建新 云端沙箱 服务';
        const containerTypeOptions: CreateContainerQuickPickItem[] = [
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
        ];
        const selectedContainerType = rebuild
            ? { type: rebuild.type }
            : await this.showQuickPick(containerTypeOptions, {
                title,
                placeHolder: '如无特殊需求请选择默认镜像',
                canPickMany: false,
                ignoreFocusOut: true,
            });
        if (
            !selectedContainerType
            || !isContainerCreationTypeValue(selectedContainerType.type)
            || !this.isActiveView(context)
        ) {
            return;
        }
        const containerType = selectedContainerType.type;
        const giteePullOptions: CreateContainerQuickPickItem[] = [
            { label: '是', description: '拉取码云仓库', type: 'yes' },
            { label: '历史', description: '从码云仓库历史记录中选择', type: 'history' },
            { label: '否', description: '不拉取码云仓库', type: 'no' },
        ];
        const selectedGiteePull = rebuild
            ? { type: 'no' as const }
            : await this.showQuickPick(giteePullOptions, {
                title,
                placeHolder: '请选择是否同时拉取指定的码云仓库',
                canPickMany: false,
                ignoreFocusOut: true,
            });
        if (
            !selectedGiteePull
            || (selectedGiteePull.type !== 'yes' && selectedGiteePull.type !== 'history' && selectedGiteePull.type !== 'no')
            || !this.isActiveView(context)
        ) {
            return;
        }

        let normalizedGiteeInput = '';
        let initialGiteeUrl: string | undefined;
        let initialGiteeBranch: string | undefined;
        if (selectedGiteePull.type !== 'no') {
            let historyChoices: CreateContainerQuickPickItem[] = [];
            if (selectedGiteePull.type === 'history') {
                try {
                    const userId = (await this.userIdProvider.getCurrentUserId()).trim();
                    if (userId) {
                        const response = await this.userApiFactory(this.getSettings().backendApiUrl)
                            .getGiteeUrlHistory({ user_id: userId });
                        if (Array.isArray(response.gitee_urls)) {
                            historyChoices = response.gitee_urls.flatMap(item => {
                                if (typeof item?.gitee_url !== 'string' || typeof item.gitee_branch !== 'string') {
                                    return [];
                                }
                                const giteeUrl = item.gitee_url.trim();
                                const giteeBranch = item.gitee_branch.trim();
                                if (!giteeUrl) {
                                    return [];
                                }
                                return [{
                                    label: giteeUrl,
                                    description: giteeBranch ? `(${giteeBranch})` : '',
                                    type: 'gitee-history' as const,
                                    giteeUrl,
                                    giteeBranch,
                                }];
                            });
                        }
                    }
                } catch {
                    // History is optional; API failures must leave manual creation unchanged.
                }
                if (!this.isActiveView(context)) {
                    return;
                }
                if (historyChoices.length > 0) {
                    const selectedHistory = await this.showQuickPick(historyChoices, {
                        title,
                        placeHolder: '选择码云仓库历史记录以继续',
                        canPickMany: false,
                        ignoreFocusOut: true,
                    });
                    if (!selectedHistory || selectedHistory.type !== 'gitee-history') {
                        return;
                    }
                    initialGiteeUrl = selectedHistory.giteeUrl;
                    initialGiteeBranch = selectedHistory.giteeBranch;
                }
            }
            const giteeInput = await this.showInputBox({
                title,
                prompt: '码云仓库地址 (HTTP协议)',
                placeHolder: '请勿直接粘贴码云仓库的地址，请使用 克隆/下载 按钮提供的 URL',
                ...(initialGiteeUrl !== undefined ? { value: initialGiteeUrl } : {}),
                ignoreFocusOut: true,
                validateInput: value => value.trim() ? undefined : '码云仓库地址不能为空',
            });
            if (giteeInput === undefined) {
                return;
            }
            if (!this.isActiveView(context)) {
                return;
            }
            normalizedGiteeInput = giteeInput.trim();
            if (!normalizedGiteeInput) {
                this.showError('码云仓库地址不能为空', false);
                return;
            }
        }
        let normalizedGiteeUser = '';
        let normalizedGiteeRepository = '';
        let normalizedGiteeBranch = '';
        let normalizedGiteeUrl = '';
        if (normalizedGiteeInput) {
            const parsedRepository = parseGiteeRepositoryUrl(normalizedGiteeInput);
            if (!parsedRepository) {
                if (this.isActiveView(context)) {
                    this.showError('码云仓库地址格式无效！\n请勿直接粘贴码云仓库的地址，请使用 克隆/下载 按钮提供的 URL。', false);
                }
                return;
            }

            normalizedGiteeUser = parsedRepository.user;
            normalizedGiteeRepository = parsedRepository.repository;
            normalizedGiteeUrl = parsedRepository.url;
            const giteeBranch = await this.showInputBox({
                title,
                prompt: '码云分支 (可选)',
                placeHolder: 'master',
                ...(initialGiteeBranch !== undefined ? { value: initialGiteeBranch } : {}),
                ignoreFocusOut: true,
                validateInput: value => value.trim() && !isValidGitBranchName(value.trim()) ? '码云分支格式错误，请输入正确的分支名' : undefined,
            });
            if (giteeBranch === undefined) {
                return;
            }
            if (!this.isActiveView(context)) {
                return;
            }
            normalizedGiteeBranch = giteeBranch.trim();
            if (normalizedGiteeBranch && !isValidGitBranchName(normalizedGiteeBranch)) {
                this.showError('码云分支格式错误，请输入正确的分支名', false);
                return;
            }
        }
        const nameGiteeUser = rebuild?.giteeUser ?? normalizedGiteeUser;
        const nameGiteeRepository = rebuild?.giteeRepository ?? normalizedGiteeRepository;
        const request = {
            type: containerType,
            ...(rebuild ? { from: rebuild.serviceId } : {}),
            ...(normalizedGiteeUrl ? { gitee_url: normalizedGiteeUrl } : {}),
            ...(normalizedGiteeUser ? { gitee_user: normalizedGiteeUser } : {}),
            ...(normalizedGiteeRepository ? { gitee_repository: normalizedGiteeRepository } : {}),
            ...(normalizedGiteeBranch ? { gitee_branch: normalizedGiteeBranch } : {}),
        };
        const initializationController = new AbortController();
        this.initializationControllers.set(initializationController, context);
        const deletedServiceIds = new Set<string>();
        this.deletedServicesDuringCreation.set(initializationController, deletedServiceIds);
        let unregisterCreationCancellation: (() => void) | undefined;
        const createdSuccessfully = await withContainerCreationProgress(async () => {
            const created = await this.publicApi.createContainer({
                plugin_id: PUBLIC_EXTENSION_ID,
                ...request,
            }, { initializationSignal: initializationController.signal });
            if (!this.isActiveView(context)) {
                return false;
            }
            if (typeof created.service_id !== 'string' || !created.service_id.trim()) {
                this.showError('响应中缺少有效的 service_id');
                return false;
            }
            unregisterCreationCancellation = this.creationCancellation?.registerCreation(
                created.service_id,
                () => deletedServiceIds.add(created.service_id),
            );
            if (deletedServiceIds.has(created.service_id)) {
                throw new ContainerInitializationError('creation_cancelled', '服务已被删除，创建流程已取消');
            }

            const settings = this.getSettings();
            if (!this.isActiveView(context)) {
                return false;
            }
            const userName = getEffectiveRemoteUserName(settings.userName);
            const endpoint = parseContainerEndpoint(created.endpoint, { allowDebugProxy: settings.debug });
            if (!endpoint) {
                if (this.isActiveView(context)) {
                    this.showError(`服务 "${created.service_id}" 的 endpoint 无效，应为 IP:Port 格式：${created.endpoint ?? '(空)'}`);
                }
                return false;
            }

            const createdSuccessfully = await this.runMutation(async () => {
                const document = await this.config.read();
                if (!this.isActiveView(context) || deletedServiceIds.has(created.service_id)) {
                    return false;
                }
                const existingEntries = this.config.list(document.config)
                    .filter(entry => entry.serviceId !== created.service_id);
                const usedNames = new Set(existingEntries.map(entry => entry.host).filter(Boolean));
                const baseName = getContainerHostName(nameGiteeUser, nameGiteeRepository);
                const host = getUniqueHostName(baseName, usedNames);
                if (!this.isActiveView(context)) {
                    return false;
                }
                this.config.upsertContainer(document.config, {
                    serviceId: created.service_id,
                    host,
                    name: getContainerNameForHost(baseName, host),
                    hostName: endpoint.host,
                    port: endpoint.port,
                }, {
                    skipKnownHostsCheck: settings.skipKnownHostsCheck,
                    userName,
                });
                if (!this.isActiveView(context)) {
                    return false;
                }
                if (deletedServiceIds.has(created.service_id)) {
                    return false;
                }
                await this.config.write(document);
                return this.isActiveView(context) && !deletedServiceIds.has(created.service_id);
            });
            if (createdSuccessfully && this.isActiveView(context)) {
                await this.refreshAfterMutation();
            }
            if (deletedServiceIds.has(created.service_id)) {
                throw new ContainerInitializationError('creation_cancelled', '服务已被删除，创建流程已取消');
            }
            return createdSuccessfully;
        }).finally(() => {
            unregisterCreationCancellation?.();
            this.initializationControllers.delete(initializationController);
            this.deletedServicesDuringCreation.delete(initializationController);
        }).catch(async (error: unknown) => {
            if (!(error instanceof RestClientError) || error.kind !== 'http' || error.statusCode !== 409
                || error.code !== 'container_global_limit_reached'
                || error.request?.method !== 'POST' || error.request.path !== '/user/containers') {
                throw error;
            }
            if (this.isActiveView(context)) {
                await this.offerWaitingQueue(request, context);
            }
            return false;
        });
        if (createdSuccessfully && this.isActiveView(context)) {
            this.showCreateSuccess();
        }
    }

    private async offerWaitingQueue(request: Omit<UserCreateContainerRequest, 'user_id'>, context?: SidebarViewContext): Promise<void> {
        try {
            const owner = await this.queueOwner();
            if (!this.isActiveView(context)) {
                return;
            }
            const confirmation = await vscode.window.showInformationMessage(
                '',
                {
                    modal: true,
                    detail: '当前云端沙箱数量已达到上限，是否加入排队等候？\n\n排队期间请勿重复创建云端沙箱，并保持工作台的运行。',
                },
                '确认',
            );
            if (confirmation !== '确认') {
                return;
            }
            const current = await this.queueOwner();
            if (!this.isActiveView(context) || this.cloudMode || !this.safeIsDisconnected()) {
                return;
            }
            if (!sameQueueOwner(current, owner)) {
                throw new Error('用户或沙箱服务地址已变化，请重新创建');
            }
            const result = await this.userApiFactory(owner.backendApiUrl).enqueueContainer({ ...request, user_id: owner.userId });
            if (typeof result?.service_id !== 'string' || !result.service_id.trim()) {
                throw new Error('响应中缺少有效的 service_id');
            }
            void this.refreshWaitingQueue();
        } catch (error) {
            if (this.isActiveView(context)) {
                void vscode.window.showErrorMessage(`加入排队队列失败：${error instanceof Error ? error.message : String(error)}`);
            }
        }
    }

    private findContainer(serviceId: string | undefined): SyncedContainer | undefined {
        if (!serviceId) {
            return undefined;
        }
        if (this.optimisticallyRemovedServiceIds.has(serviceId)) {
            return undefined;
        }
        return this.state.getState().containers.find(container => container.serviceId === serviceId);
    }

    private beginContainerOperation(serviceId: string): void {
        this.containerOperationCounts.set(serviceId, (this.containerOperationCounts.get(serviceId) ?? 0) + 1);
        this.render();
    }

    private claimContainerOperation(serviceId: string, action: ContainerOperationAction): ContainerOperationState | undefined {
        if (!this.operationRegistry) {
            return undefined;
        }
        const operation = this.operationRegistry.begin(serviceId, action, 'sidebar');
        if (!operation) {
            throw new Error(`服务 "${serviceId}" 正在执行操作，请稍后重试`);
        }
        return operation;
    }

    private releaseContainerOperation(serviceId: string, outcome: ContainerOperationOutcome, operationId?: number): void {
        this.operationRegistry?.complete(serviceId, outcome, operationId);
    }

    private endContainerOperation(serviceId: string): void {
        const count = this.containerOperationCounts.get(serviceId) ?? 0;
        if (count <= 1) {
            this.containerOperationCounts.delete(serviceId);
        } else {
            this.containerOperationCounts.set(serviceId, count - 1);
        }
    }

    private safeIsDisconnected(): boolean {
        try {
            return this.isDisconnected();
        } catch (error) {
            console.error('侧边栏断开状态检查失败', error);
            return false;
        }
    }

    private showError(error: unknown, copyable = true): void {
        if (!isContainerCreationCancelled(error)) {
            console.error('侧边栏操作失败', error);
        }
        showContainerCreationError(error, copyable);
    }

    private showCreateSuccess(): void {
        showContainerCreationSuccess();
    }

    private completeWebviewAction(
        context: SidebarViewContext,
        action: string,
        serviceId: string | undefined,
        requestId?: string,
        outcome: SidebarActionOutcome = 'succeeded',
    ): void {
        if (!this.isActiveView(context)) {
            return;
        }
        this.postWebviewMessage({
            command: 'operationComplete',
            action,
            outcome,
            ...(serviceId ? { serviceId } : {}),
            ...(requestId ? { requestId } : {}),
        });
    }

    private postWebviewMessage(message: unknown): boolean {
        const webview = this.webviewView?.webview;
        if (!webview || typeof webview.postMessage !== 'function') {
            return false;
        }
        try {
            void webview.postMessage(message).then(undefined, error => {
                console.error('侧边栏消息发送失败', error);
            });
            return true;
        } catch (error) {
            console.error('侧边栏消息发送失败', error);
            return false;
        }
    }

    private getViewContext(): SidebarViewContext | undefined {
        return this.webviewView
            ? {
                webviewView: this.webviewView,
                generation: this.viewGeneration,
                pageGeneration: this.pageGeneration,
            }
            : undefined;
    }

    private isActiveView(context?: SidebarViewContext): boolean {
        return !this.disposed
            && (!context || this.webviewView === context.webviewView && this.viewGeneration === context.generation);
    }

    private isCurrentPage(context?: SidebarViewContext): boolean {
        return this.isActiveView(context)
            && (!context || this.pageGeneration === context.pageGeneration);
    }

    private abortInitializations(context?: SidebarViewContext): void {
        for (const [controller, owner] of this.initializationControllers) {
            const matches = !context
                || !owner
                || owner.webviewView === context.webviewView && owner.generation === context.generation;
            if (!matches) {
                continue;
            }
            controller.abort();
            this.initializationControllers.delete(controller);
            this.deletedServicesDuringCreation.delete(controller);
        }
    }
}

type SidebarIcon = 'admin' | 'bookOpen' | 'close' | 'config' | 'connect' | 'cloud' | 'cloudAdd' | 'copy' | 'delete' | 'disconnect' | 'external' | 'files' | 'refresh' | 'restart' | 'return' | 'search' | 'warning';

const CLOUD_ICON_PATH = '<path d="M7.5 18.5h9a4 4 0 0 0 .7-7.94A5.5 5.5 0 0 0 6.58 9.1 3.75 3.75 0 0 0 7.5 18.5Z"/>';

const EMPTY_CLOUD_ILLUSTRATION = `<svg class="empty-cloud-illustration" viewBox="0 0 256 256" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
    <defs>
        <mask id="empty-cloud-face-cut" maskUnits="userSpaceOnUse" x="-7" y="-6" width="38" height="38">
            <rect x="-7" y="-6" width="38" height="38" fill="#fff"/>
            <circle cx="12" cy="12" r="13.5" fill="#000"/>
        </mask>
        <mask id="empty-cloud-front-cut" maskUnits="userSpaceOnUse" x="-7" y="-6" width="38" height="38">
            <rect x="-7" y="-6" width="38" height="38" fill="#fff"/>
            <g transform="translate(17.88 21.41) scale(0.85)">
                <path d="M-15.6 5.4c-2.4 0-4.4-1.8-4.4-4.0 0-1.9 1.5-3.6 3.5-4.0 .4-2.7 3.0-4.8 6.2-4.8 1.2 0 2.3 .3 3.3 .9 1.4-2.1 3.9-3.5 6.8-3.5 3.6 0 6.6 2.1 7.4 5.0 3.4 0 6.0 2.4 6.0 5.3 0 2.8-2.5 5.0-5.6 5.0H-15.6z" fill="#000"/>
            </g>
        </mask>
    </defs>
    <g transform="translate(47.1579 40.4211) scale(6.736842)" fill="none" stroke="#D9D9D9" stroke-linecap="round" stroke-linejoin="round">
        <g mask="url(#empty-cloud-face-cut)">
            <g mask="url(#empty-cloud-front-cut)">
                <g transform="translate(11 21.41) scale(0.85)">
                    <path d="M-15.6 5.4c-2.4 0-4.4-1.8-4.4-4.0 0-1.9 1.5-3.6 3.5-4.0 .4-2.7 3.0-4.8 6.2-4.8 1.2 0 2.3 .3 3.3 .9 1.4-2.1 3.9-3.5 6.8-3.5 3.6 0 6.6 2.1 7.4 5.0 3.4 0 6.0 2.4 6.0 5.3 0 2.8-2.5 5.0-5.6 5.0H-15.6z" stroke-width="1.2"/>
                </g>
            </g>
        </g>
        <g mask="url(#empty-cloud-front-cut)">
            <circle cx="12" cy="12" r="12.75" stroke-width="1.5"/>
            <ellipse cx="8" cy="9.33" rx="1.63" ry="2.62" fill="#D9D9D9" stroke="none"/>
            <ellipse cx="16" cy="9.33" rx="1.63" ry="2.62" fill="#D9D9D9" stroke="none"/>
        </g>
        <g transform="translate(17.88 21.41) scale(0.85)">
            <path d="M-15.6 5.4c-2.4 0-4.4-1.8-4.4-4.0 0-1.9 1.5-3.6 3.5-4.0 .4-2.7 3.0-4.8 6.2-4.8 1.2 0 2.3 .3 3.3 .9 1.4-2.1 3.9-3.5 6.8-3.5 3.6 0 6.6 2.1 7.4 5.0 3.4 0 6.0 2.4 6.0 5.3 0 2.8-2.5 5.0-5.6 5.0H-15.6z" stroke-width="1.2"/>
        </g>
    </g>
</svg>`;

const TESTAGENT_CLOUD_ICON = `<svg class="service-cloud-icon" viewBox="-7 -6 38 38" fill="none" aria-hidden="true">
    <defs>
        <linearGradient id="ta-rg" x1="0%" y1="0%" x2="100%" y2="100%">
            <stop offset="0%" stop-color="#4fc3f7"/>
            <stop offset="50%" stop-color="#2979ff"/>
            <stop offset="100%" stop-color="#69f0ae"/>
        </linearGradient>
        <linearGradient id="ta-back" x1="0" y1="-9" x2="0" y2="9" gradientUnits="userSpaceOnUse">
            <stop offset="0" stop-color="#FFE3CE"/>
            <stop offset="0.5" stop-color="#FFD3B3"/>
            <stop offset="1" stop-color="#FFB89A"/>
        </linearGradient>
        <linearGradient id="ta-front" x1="0" y1="-9" x2="0" y2="9" gradientUnits="userSpaceOnUse">
            <stop offset="0" stop-color="#FFF1CE"/>
            <stop offset="0.5" stop-color="#FCE3B0"/>
            <stop offset="1" stop-color="#F5C374"/>
        </linearGradient>
        <radialGradient id="ta-hi" cx="32%" cy="24%" r="60%">
            <stop offset="0" stop-color="#ffffff" stop-opacity=".62"/>
            <stop offset="1" stop-color="#ffffff" stop-opacity="0"/>
        </radialGradient>
        <filter id="ta-shadow" x="-80%" y="-120%" width="260%" height="340%">
            <feDropShadow dx="0" dy="0.9" stdDeviation="1.05" flood-color="#A2603C" flood-opacity=".18"/>
        </filter>
    </defs>
    <g transform="translate(11.0 21.41) scale(0.85)" filter="url(#ta-shadow)">
        <path d="M-15.6 5.4c-2.4 0-4.4-1.8-4.4-4.0 0-1.9 1.5-3.6 3.5-4.0 .4-2.7 3.0-4.8 6.2-4.8 1.2 0 2.3 .3 3.3 .9 1.4-2.1 3.9-3.5 6.8-3.5 3.6 0 6.6 2.1 7.4 5.0 3.4 0 6.0 2.4 6.0 5.3 0 2.8-2.5 5.0-5.6 5.0H-15.6z" fill="url(#ta-back)" stroke="#E69E78" stroke-width="0.55" stroke-opacity="0.32" stroke-linejoin="round"/>
        <ellipse cx="-3.5" cy="-4.5" rx="6" ry="2.8" fill="url(#ta-hi)" opacity=".48"/>
    </g>
    <circle cx="12" cy="12" r="12" fill="#e8f4ff"/>
    <circle cx="12" cy="12" r="12.75" fill="none" stroke="url(#ta-rg)" stroke-width="1.5"/>
    <ellipse cx="8" cy="9.33" rx="1.63" ry="2.62" fill="#2979ff"/>
    <ellipse cx="16" cy="9.33" rx="1.63" ry="2.62" fill="#2979ff"/>
    <g transform="translate(17.88 21.41) scale(0.85)" filter="url(#ta-shadow)">
        <path d="M-15.6 5.4c-2.4 0-4.4-1.8-4.4-4.0 0-1.9 1.5-3.6 3.5-4.0 .4-2.7 3.0-4.8 6.2-4.8 1.2 0 2.3 .3 3.3 .9 1.4-2.1 3.9-3.5 6.8-3.5 3.6 0 6.6 2.1 7.4 5.0 3.4 0 6.0 2.4 6.0 5.3 0 2.8-2.5 5.0-5.6 5.0H-15.6z" fill="url(#ta-front)" stroke="#D9A04F" stroke-width="0.55" stroke-opacity="0.36" stroke-linejoin="round"/>
        <ellipse cx="-3" cy="-4" rx="5.2" ry="2.4" fill="url(#ta-hi)" opacity=".55"/>
    </g>
</svg>`;

const SIDEBAR_ICONS: Record<SidebarIcon, string> = {
    admin: '<path d="M12 12a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7Z"/><path d="M5 20a7 7 0 0 1 14 0"/><path d="M18.5 3.5v3M17 5h3"/>',
    bookOpen: '<path d="M12 7.5c-1.5-2.3-4.3-3.5-8-3.5v14c3.7 0 6.5 1.2 8 3.5 1.5-2.3 4.3-3.5 8-3.5V4c-3.7 0-6.5 1.2-8 3.5Z"/><path d="M12 7.5v14"/>',
    close: '<path d="m6 6 12 12M18 6 6 18"/>',
    config: '<path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/>',
    connect: '<path d="M8.5 15.5 15.5 8.5"/><path d="M6.25 12.75 4.5 14.5a3.18 3.18 0 0 0 4.5 4.5l1.75-1.75"/><path d="m13.25 6.75 1.75-1.75a3.18 3.18 0 0 1 4.5 4.5l-1.75 1.75"/>',
    cloud: CLOUD_ICON_PATH,
    cloudAdd: `<g transform="translate(2 0)">${CLOUD_ICON_PATH}<path d="M12 11.5v5m-2.5-2.5h5"/></g>`,
    copy: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3"/>',
    delete: '<path d="M5 7h14M9 7V5h6v2M7 7l.8 12h8.4L17 7M10 10.5v5M14 10.5v5"/>',
    disconnect: '<path d="M9 5H6.5A1.5 1.5 0 0 0 5 6.5v11A1.5 1.5 0 0 0 6.5 19H9M13 15l4-4-4-4M17 11H9"/>',
    external: '<path d="M15 3h6v6M10 14 21 3M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>',
    files: '<path d="M6 3h8l4 4v14H6a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z"/><path d="M14 3v5h5M8 13h8M8 17h8"/>',
    refresh: '<path d="M20 11a8 8 0 0 0-14.9-3M5 4v4h4M4 13a8 8 0 0 0 14.9 3M19 20v-4h-4"/>',
    restart: '<path d="M20 11a8 8 0 0 0-14.9-3M5 4v4h4M4 13a8 8 0 0 0 14.9 3"/><path d="M19 16v4h-4"/>',
    return: '<path d="m9 14-5-5 5-5"/><path d="M4 9h8a7 7 0 0 1 7 7v2"/>',
    search: '<circle cx="10.8" cy="10.8" r="6.3"/><path d="m16 16 4.5 4.5"/>',
    warning: '<path d="m12 4 8 15H4Z"/><path d="M12 9v4M12 16h.01"/>',
};

function renderIcon(icon: SidebarIcon): string {
    return `<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${SIDEBAR_ICONS[icon]}</svg>`;
}

function findActiveAction(
    activeActions: ReadonlyMap<string, SidebarActionState>,
    action: string,
    serviceId?: string,
): SidebarActionState | undefined {
    for (const state of activeActions.values()) {
        if (state.action !== action || state.serviceId !== serviceId) {
            continue;
        }
        return state;
    }
    return undefined;
}

function renderActionStateAttributes(disabled: boolean, activeAction?: SidebarActionState): string {
    const requestId = activeAction?.requestId;
    return `${disabled || activeAction ? ' disabled' : ''}${activeAction ? ' aria-busy="true"' : ''}${requestId ? ` data-request-id="${escapeHtml(requestId)}"` : ''}`;
}

function renderSidebarHtml(
    containers: SyncedContainer[],
    showAdmin: boolean,
    showCreate: boolean,
    inFlightServiceIds: ReadonlySet<string>,
    activeActions: ReadonlyMap<string, SidebarActionState>,
): string {
    const cards = containers.length
        ? containers.map(container => renderContainerCard(
            container,
            inFlightServiceIds.has(container.serviceId),
            activeActions,
        )).join('')
        : renderSidebarEmptyState(
            '当前无可用沙箱，可通过上方按钮创建',
            'data-empty-state',
            '没有找到符合搜索条件的云端沙箱',
        );
    return renderDocument(`
        <main class="sidebar" data-sidebar-page="services">
            <header class="app-bar">
                <button class="help-link" data-action="openHelp" title="打开帮助手册" aria-label="打开帮助手册">${renderIcon('bookOpen')}<span class="help-link-label">帮助手册</span></button>
                ${renderSidebarToolbar(showAdmin, showCreate, containers.some(container => !container.remote && Boolean(container.expiresAt)), activeActions, 'services')}
            </header>
            ${renderSidebarSearch('services')}
            <div class="queue-dock" data-queue-dock hidden>
                <button type="button" class="queue-pill" data-queue-cancel title="双击取消全部的排队请求">
                    <svg class="queue-clock" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                        <path d="M4 8a9 9 0 1 1-.5 7M3 3v5h5"/>
                        <path d="M12 7v5l3 2"/>
                    </svg>
                    <span data-queue-text aria-live="polite" aria-atomic="true"></span>
                </button>
            </div>
            <section class="container-list">
                ${cards}
                ${containers.length ? renderSidebarEmptyState('没有找到符合搜索条件的云端沙箱', 'data-search-empty hidden') : ''}
            </section>
        </main>
    `);
}

function renderContainerFilesHtml(
    state: SidebarFilesState,
    showAdmin: boolean,
    showCreate: boolean,
    activeActions: ReadonlyMap<string, SidebarActionState>,
): string {
    const search = renderSidebarSearch('files');
    let content: string;
    if (state.status === 'loading') {
        content = '<div class="loading"><span class="loading-indicator"></span><p>正在加载产物列表...</p></div>';
    } else if (state.status === 'error') {
        const retryAction = findActiveAction(activeActions, 'retryContainerFiles');
        content = `<div class="container-files-message" role="alert"><p>${escapeHtml(state.error ?? '获取产物列表失败')}</p><button class="action-button" data-action="retryContainerFiles"${renderActionStateAttributes(false, retryAction)}>${renderIcon('refresh')}重试</button></div>`;
    } else if (!state.containers.length) {
        content = `${state.error ? `<div class="container-files-error" role="alert">${escapeHtml(state.error)}</div>` : ''}${renderSidebarEmptyState('当前没有有效的产物共享链接', 'data-empty-state', '没有找到符合搜索条件的产物共享链接')}`;
    } else {
        const running = state.containers.filter(container => container.status.toLowerCase() !== 'expired');
        const expired = state.containers.filter(container => container.status.toLowerCase() === 'expired');
        content = `${state.error ? `<div class="container-files-error" role="alert">${escapeHtml(state.error)}</div>` : ''}
            <div class="container-files-groups">
                ${renderContainerFileGroup('运行中', 'running', running, activeActions)}
                ${renderContainerFileGroup('已过期', 'expired', expired, activeActions)}
            </div>
            <div class="empty-state" data-search-empty hidden>当前没有有效的产物共享链接</div>`;
    }

    return renderDocument(`
        <main class="sidebar" data-sidebar-page="files">
            <header class="app-bar">
                <button class="help-link" data-action="openHelp" title="打开帮助手册" aria-label="打开帮助手册">${renderIcon('bookOpen')}<span class="help-link-label">帮助手册</span></button>
                ${renderSidebarToolbar(showAdmin, showCreate, false, activeActions, 'files')}
            </header>
            ${search}
            ${content}
        </main>
    `);
}

function renderSidebarToolbar(
    showAdmin: boolean,
    showCreate: boolean,
    hasExpiredLocalContainers: boolean,
    activeActions: ReadonlyMap<string, SidebarActionState>,
    pageMode: SidebarPageMode,
): string {
    const isFilesPage = pageMode === 'files';
    const adminButton = showAdmin
        ? renderToolbarButton('openAdmin', '打开管理员页面', 'admin', false, findActiveAction(activeActions, 'openAdmin'))
        : '';
    const configButton = showAdmin
        ? renderToolbarButton('openConfig', '打开配置文件', 'config', false, findActiveAction(activeActions, 'openConfig'))
        : '';
    const createButton = showCreate
        ? renderToolbarButton('create', '创建新的服务', 'cloudAdd', false, findActiveAction(activeActions, 'create'))
        : '';
    const searchLabel = isFilesPage ? '搜索产物链接' : '搜索您的服务';
    const searchButton = `<button class="icon-button icon-button-search" data-search-action="open" title="${searchLabel}" aria-label="${searchLabel}" aria-expanded="false">${renderIcon('search')}</button>`;
    const filesButton = renderToolbarButton(
        isFilesPage ? 'returnToServices' : 'toggleContainerFiles',
        isFilesPage ? '返回' : '产物共享链接',
        isFilesPage ? 'return' : 'files',
        false,
        findActiveAction(activeActions, isFilesPage ? 'returnToServices' : 'toggleContainerFiles'),
    );
    const clearExpiredButton = renderToolbarButton(
        'clearExpired',
        '清空过期条目',
        'delete',
        !hasExpiredLocalContainers,
        findActiveAction(activeActions, 'clearExpired'),
    );
    const refreshButton = renderToolbarButton('refresh', '刷新页面', 'refresh', false, findActiveAction(activeActions, 'refresh'));
    const toolbarButtons: Array<{ html: string; showOnFilesPage?: boolean }> = [
        { html: adminButton, showOnFilesPage: true },
        { html: configButton, showOnFilesPage: true },
        { html: createButton },
        { html: filesButton, showOnFilesPage: true },
        { html: searchButton, showOnFilesPage: true },
        { html: clearExpiredButton },
        { html: refreshButton, showOnFilesPage: true },
    ];
    const renderedButtons = toolbarButtons
        .filter(button => button.html && (!isFilesPage || button.showOnFilesPage === true))
        .map(button => button.html)
        .join('');
    return `<div class="toolbar-actions" role="toolbar">${renderedButtons}</div>`;
}

function renderSidebarSearch(pageMode: SidebarPageMode): string {
    const label = pageMode === 'files' ? '搜索产物链接' : '搜索您的服务';
    const placeholder = pageMode === 'files'
        ? '输入云端沙箱服务 ID'
        : '输入云端沙箱名称或者服务 ID';
    return `<div class="service-search" data-search-panel role="search" hidden><input type="text" data-search-input aria-label="${label}" placeholder="${placeholder}"><button class="search-close" data-search-action="close" type="button" title="关闭" aria-label="关闭">${renderIcon('close')}</button></div>`;
}

function renderContainerFileGroup(
    label: string,
    pageGroup: 'running' | 'expired',
    containers: SidebarFileContainer[],
    activeActions: ReadonlyMap<string, SidebarActionState>,
): string {
    const safeLabel = escapeHtml(label);
    return `<section class="container-files-group">
        <h2>${safeLabel}<span>${containers.length}</span></h2>
        <div class="file-container-table" role="table" aria-label="${safeLabel}产物" data-files-table="${pageGroup}">
            <div class="file-container-table-header" role="row">
                <span class="file-table-service-header" role="columnheader">服务</span>
                <span class="file-table-rebuild-header" role="columnheader">基于产物重建</span>
                <span class="file-table-share-header" role="columnheader">产物共享链接</span>
            </div>
            ${containers.map(container => renderContainerFileCard(container, activeActions)).join('')}
        </div>
        <nav class="file-table-pagination" data-files-pagination="${pageGroup}" aria-label="${safeLabel}分页" hidden>
            <button type="button" data-files-page-action="previous" data-files-page-group="${pageGroup}" aria-label="上一页" disabled>上一页</button>
            <span data-files-page-label="${pageGroup}" aria-live="polite">第 1 / 1 页</span>
            <button type="button" data-files-page-action="next" data-files-page-group="${pageGroup}" aria-label="下一页" disabled>下一页</button>
        </nav>
    </section>`;
}

function renderContainerFileCard(container: SidebarFileContainer, activeActions: ReadonlyMap<string, SidebarActionState>): string {
    const expired = container.status.toLowerCase() === 'expired';
    const statusLabel = getFileStatusLabel(container.status);
    const statusClass = getFileStatusClass(container.status);
    const expirationDisplay = container.expires_at ? getContainerFileExpirationDisplay(container.expires_at) : undefined;
    let expiration: string;
    if (expired) {
        expiration = '<div class="expiration-status critical">此云端服务已过期，请及时下载您的产物数据，防止因定时清理导致的数据丢失</div>';
    } else if (container.expires_at === null) {
        expiration = '<div class="expiration-status permanent">此云端服务永不过期，产物数据将不会被定时清理</div>';
    } else {
        expiration = expirationDisplay
            ? `<div class="expiration-status ${expirationDisplay.className}">${escapeHtml(expirationDisplay.label)}</div>`
            : '';
    }
    const expirationRow = expiration
        ? `<div class="file-expiration-row" role="row"><div class="file-expiration-cell" role="cell" aria-colspan="3">${expiration}</div></div>`
        : '';
    const fileShareDisabled = !container.file_share_url.trim();
    const serviceId = escapeHtml(container.service_id);
    const copyAction = findActiveAction(activeActions, 'copyServiceId', container.service_id);
    const shareAction = findActiveAction(activeActions, 'openContainerFileShare', container.service_id);
    const rebuildAction = findActiveAction(activeActions, 'rebuildExpiredContainer', container.service_id);
    const searchText = [
        container.displayName,
        container.type,
        container.service_id
    ].join(' ');
    return `<article class="container-card file-container-card" data-service-id="${serviceId}" data-search-service-id="${serviceId}" data-search-host="${escapeHtml(container.displayName)}" data-search-name="${escapeHtml(container.displayName)}" data-search-extra="${escapeHtml(searchText)}" role="rowgroup">
        <div class="file-container-main-row" role="row">
            <div class="service-heading file-service-cell" role="cell">
                <div class="service-name-row">
                    <strong class="service-name" title="${escapeHtml(container.displayName)}">${escapeHtml(container.displayName)}</strong>
                    <button class="service-copy-button${copyAction ? ' is-loading' : ''}" data-action="copyServiceId" data-service-id="${serviceId}" title="复制云端沙箱标识码" ${renderActionStateAttributes(false, copyAction)}>${renderIcon('copy')}</button>
                </div>
                <div class="service-status">
                    ${renderTypeBadge(container.type)}
                    <span class="status-dot ${statusClass}"></span>
                    <span class="status-label">${escapeHtml(statusLabel)}</span>
                </div>
            </div>
            <div class="file-card-actions" role="cell">
                <button class="action-button file-rebuild-button${rebuildAction ? ' is-loading' : ''}" data-action="rebuildExpiredContainer" data-service-id="${serviceId}" ${renderActionStateAttributes(!expired, rebuildAction)}>重建</button>
            </div>
            <div class="file-card-actions" role="cell">
                <button class="action-button file-share-button${shareAction ? ' is-loading' : ''}" data-action="openContainerFileShare" data-service-id="${serviceId}" ${renderActionStateAttributes(fileShareDisabled, shareAction)}>${renderIcon('external')}打开</button>
            </div>
        </div>
        ${expirationRow}
    </article>`;
}

function renderSidebarEmptyState(message: string, attributes: string, searchMessage?: string): string {
    const searchMessageAttribute = searchMessage
        ? ` data-search-message="${escapeHtml(searchMessage)}"`
        : '';
    return `<div class="empty-state" ${attributes}${searchMessageAttribute}>
                <div class="cloud-icon empty-cloud-icon" aria-hidden="true">${EMPTY_CLOUD_ILLUSTRATION}</div>
                <span data-empty-text data-empty-message="${escapeHtml(message)}"${searchMessageAttribute}>${escapeHtml(message)}</span>
            </div>`;
}

function renderToolbarButton(
    action: string,
    label: string,
    icon: SidebarIcon,
    disabled = false,
    activeAction?: SidebarActionState,
): string {
    const loading = activeAction ? ' is-loading' : '';
    const createButtonClass = action === 'create' ? ' icon-button-create' : '';
    return `<button class="icon-button${createButtonClass}${loading}" data-action="${action}" title="${escapeHtml(label)}" aria-label="${escapeHtml(label)}"${renderActionStateAttributes(disabled, activeAction)}>${renderIcon(icon)}</button>`;
}

function renderContainerCard(
    container: SyncedContainer,
    operationInFlight: boolean,
    activeActions: ReadonlyMap<string, SidebarActionState>,
): string {
    const statusClass = getStatusClass(container);
    const statusLabel = getStatusLabel(container);
    const usage = renderUsage(container);
    const expiration = renderExpirationStatus(container);
    const sessionSummary = renderSessionSummary(container);
    const renewalNotice = renderRenewalNotice(container);
    const typeBadge = renderTypeBadge(container.containerType);
    const copyAction = findActiveAction(activeActions, 'copyServiceId', container.serviceId);
    const connectAction = findActiveAction(activeActions, 'connect', container.serviceId);
    const restartAction = findActiveAction(activeActions, 'restart', container.serviceId);
    const deleteAction = findActiveAction(activeActions, 'delete', container.serviceId);
    const operationActionInFlight = operationInFlight || Boolean(connectAction || restartAction || deleteAction);
    const sandboxAccess = renderSandboxAccess(container, activeActions);
    const serviceId = escapeHtml(container.serviceId);
    const name = escapeHtml(container.name?.trim() || container.host || '未配置 Host');
    const canOperate = container.remote;
    const canConnect = canOperate
        && container.status.toLowerCase() === 'running'
        && !container.error
        && !!container.host
        && !operationActionInFlight;
    const canDelete = canOperate && !operationActionInFlight;
    const canRestart = canOperate && container.status.toLowerCase() !== 'failed' && !operationActionInFlight;
    const error = container.error
        ? `<div class="card-error">${escapeHtml(container.error.message)}</div>`
        : '';
    const history = !container.remote && container.expiresAt
        ? `<div class="history-warning">
                <span>${renderIcon('warning')}此服务已过期并被资源回收，请手动删除此本地条目</span>
                ${renderHistoryRemoveButton(serviceId, findActiveAction(activeActions, 'removeHistory', container.serviceId))}
            </div>`
        : '';
    return `
        <article class="container-card" data-service-id="${serviceId}" data-connectable="${canConnect ? 'true' : 'false'}" data-search-service-id="${serviceId}" data-search-host="${escapeHtml(container.host ?? '')}" data-search-name="${escapeHtml(container.name?.trim() || container.host || '')}">
            <div class="service-heading" data-service-id="${serviceId}" data-connectable="${canConnect ? 'true' : 'false'}">
                <div class="service-name-row">
                    <strong class="service-name">${name}${container.remote ? TESTAGENT_CLOUD_ICON : ''}</strong>
                    <button class="service-copy-button${copyAction ? ' is-loading' : ''}" data-action="copyServiceId" data-service-id="${serviceId}" title="复制云端沙箱标识码" ${renderActionStateAttributes(false, copyAction)}>${renderIcon('copy')}</button>
                </div>
                <div class="service-status">
                    ${typeBadge}
                    <span class="status-dot ${statusClass}"></span>
                    <span class="status-label">${escapeHtml(statusLabel)}</span>
                    ${usage}
                </div>
            </div>
            ${error}
            ${sessionSummary}
            <div class="card-actions">
                <button class="action-button action-primary${connectAction ? ' is-loading' : ''}" data-action="connect" data-service-id="${serviceId}" data-connectable="${canConnect ? 'true' : 'false'}"${renderActionStateAttributes(!canConnect, connectAction)}>${renderIcon('connect')}连接</button>
                <button class="action-button${restartAction ? ' is-loading' : ''}" data-action="restart" data-service-id="${serviceId}"${renderActionStateAttributes(!canRestart, restartAction)}>${renderIcon('restart')}重启</button>
                <button class="action-button${deleteAction ? ' is-loading' : ''}" data-action="delete" data-service-id="${serviceId}"${renderActionStateAttributes(!canDelete, deleteAction)}>${renderIcon('delete')}销毁</button>
            </div>
            ${sandboxAccess}
            ${renewalNotice}
            ${expiration}
            ${history}
        </article>
    `;
}

function renderSessionSummary(container: SyncedContainer): string {
    const count = container.sessionCount;
    if (!container.remote
        || container.status.trim().toLowerCase() !== 'running'
        || container.gitFinStatus?.trim().toLowerCase() !== 'initialized'
        || !count) {
        return '';
    }

    const statuses = [
        ['idle', '已完成', count.idle],
        ['busy', '进行中', count.busy],
        ['retry', '重试中', count.retry],
    ] as const;
    return `<div class="session-summary" aria-label="会话状态"><span class="session-summary-label">会话状态:</span>${statuses.map(([kind, label, value]) => `<span class="session-count session-count-${kind}"><span class="session-count-dot" aria-hidden="true"></span>${label} ${value}</span>`).join('')}</div>`;
}

function renderRenewalNotice(container: SyncedContainer): string {
    if (!container.remote || !Number.isSafeInteger(container.renewCount) || (container.renewCount ?? 0) <= 0) {
        return '';
    }

    return `<div class="renewal-notice">${renderIcon('warning')}<span>此服务已被保护性自动续期，请及时取回您的云端资料。</span></div>`;
}

function renderTypeBadge(containerType: string | null | undefined): string {
    if (!containerType) {
        return '';
    }
    let label: string;
    let variant: string;
    switch (containerType) {
        case 'testagent_cloud':
            label = 'TestAgentCloud';
            variant = 'testagent';
            break;
        case 'testagent_cloud_chrome':
            label = '浏览器执行镜像';
            variant = 'chrome';
            break;
        case 'autotest_cloud':
            label = '自动化跑批镜像';
            variant = 'autotest';
            break;
        default:
            label = '未知类型';
            variant = 'unknown';
    }
    return `<span class="type-badge type-badge-${variant}" title="${escapeHtml(variant === 'unknown' ? '未知类型' : containerType)}">${escapeHtml(label)}</span>`;
}

function renderSandboxAccess(
    container: SyncedContainer,
    activeActions: ReadonlyMap<string, SidebarActionState>,
): string {
    if (!container.remote || !container.novncUrl) {
        return '';
    }
    const activeAction = findActiveAction(activeActions, 'openNovnc', container.serviceId);
    return `
        <div class="sandbox-access-row">
            <button class="sandbox-access-link${activeAction ? ' is-loading' : ''}" data-action="openNovnc" data-service-id="${escapeHtml(container.serviceId)}" title="在浏览器中打开沙箱可视化访问链接"${renderActionStateAttributes(false, activeAction)}>
                ${renderIcon('external')}访问沙箱浏览器
            </button>
        </div>
    `;
}

function renderCloudHtml(activeActions: ReadonlyMap<string, SidebarActionState>): string {
    const activeAction = findActiveAction(activeActions, 'disconnect');
    return renderDocument(`
        <main class="cloud-card">
            <div class="cloud-icon" aria-hidden="true">${renderIcon('cloud')}</div>
            <h1>当前已连接至 云端沙箱 服务中</h1>
            <p>所有改动均只在 云端沙箱 服务内生效！</p>
            <button class="action-button action-primary${activeAction ? ' is-loading' : ''}" data-action="disconnect"${renderActionStateAttributes(false, activeAction)}>${renderIcon('disconnect')}断开连接</button>
        </main>
    `);
}

function renderHistoryRemoveButton(serviceId: string, activeAction?: SidebarActionState): string {
    return `<button class="history-remove${activeAction ? ' is-loading' : ''}" data-action="removeHistory" data-service-id="${serviceId}" title="从本地条目中删除"${renderActionStateAttributes(false, activeAction)}>${renderIcon('close')}</button>`;
}

function renderErrorHtml(message: string): string {
    return renderDocument(`<main class="error-page">${renderIcon('warning')}<span class="section-kicker">请联系支持团队处理</span><p>${escapeHtml(message)}</p><button class="action-button" data-action="refresh">${renderIcon('refresh')}刷新重试</button></main>`);
}

function renderLoadingHtml(): string {
    return renderDocument('<main class="loading"><span class="loading-indicator"></span><p>正在加载 云端沙箱 服务...</p></main>');
}

function renderUsage(container: SyncedContainer): string {
    return [
        '<span class="usage-separator" aria-hidden="true">&middot;</span>',
        renderUsageMetric('CPU占用率', container.cpuUsage),
        '<span class="usage-separator" aria-hidden="true">&middot;</span>',
        renderUsageMetric('内存使用率', container.memoryUsage),
    ].join('');
}

function renderUsageMetric(label: string, value: number | null | undefined): string {
    return `<span class="usage-metric ${getUsageClass(value)}">${label} ${formatUsage(value)}</span>`;
}

function formatUsage(value: number | null | undefined): string {
    return typeof value === 'number' && Number.isFinite(value) ? `${value.toFixed(2)}%` : '--';
}

function getUsageClass(value: number | null | undefined): string {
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

function renderExpirationStatus(container: SyncedContainer): string {
    if (!container.remote || container.status === 'missing' || !container.expiresAt) {
        return '';
    }

    const expiration = getExpirationDisplay(container.expiresAt);
    return expiration
        ? `<div class="expiration-status ${expiration.className}">${escapeHtml(expiration.label)}</div>`
        : '';
}

interface ExpirationDisplay {
    label: string;
    className: 'warning' | 'critical';
}

function getExpirationDisplay(expiresAt: string, now = Date.now()): ExpirationDisplay | undefined {
    const expirationTime = Date.parse(expiresAt);
    if (Number.isNaN(expirationTime)) {
        return undefined;
    }

    const remainingMs = expirationTime - now;
    if (remainingMs <= 0) {
        return { label: '已过期', className: 'critical' };
    }

    const totalMinutes = Math.floor(remainingMs / 60_000);
    const days = Math.floor(totalMinutes / 1_440);
    const hours = Math.floor((totalMinutes % 1_440) / 60);
    const minutes = totalMinutes % 60;
    return {
        label: `服务剩余时间: ${days}天 ${hours}小时 ${minutes}分钟`,
        className: remainingMs <= 3_600_000 ? 'critical' : 'warning',
    };
}

function getContainerFileExpirationDisplay(expiresAt: string, now = Date.now()): ExpirationDisplay | undefined {
    const expirationTime = Date.parse(expiresAt);
    if (Number.isNaN(expirationTime)) {
        return undefined;
    }

    const remainingMs = expirationTime - now;
    if (remainingMs <= 0) {
        return { label: '此云端服务已过期，请及时下载您的产物数据，防止因定时清理导致的数据丢失', className: 'critical' };
    }
    if (remainingMs > 3_600_000) {
        return undefined;
    }
    return { label: '此云端服务剩余有效时间不足 1 小时，请及时下载您的产物数据，避免数据丢失', className: 'warning' };
}

function renderDocument(body: string): string {
    const nonce = randomBytes(16).toString('hex');
    return `<!doctype html>
<html lang="zh-CN">
<head>
    <meta charset="UTF-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <style>
        :root {
            color-scheme: light dark;
            --vscode-foreground: #d6d6dd;
            --vscode-sideBar-background: #17171c;
            --vscode-font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
            --vscode-font-size: 13px;
            --vscode-button-foreground: #ffffff;
            --vscode-textLink-foreground: #8ab4f8;
            --vscode-panel-border: #3a3a45;
            --vscode-sideBarSectionHeader-background: #24242d;
            --vscode-focusBorder: #8ab4f8;
            --vscode-descriptionForeground: #a7a7b0;
            --vscode-charts-yellow: #e5c07b;
            --vscode-testing-iconPassed: #81c995;
            --vscode-testing-iconFailed: #f28b82;
            --vscode-editorWarning-foreground: #e5c07b;
            --vscode-errorForeground: #f28b82;
            --surface: var(--vscode-sideBar-background, #fdf8ff);
            --surface-container: var(--vscode-sideBarSectionHeader-background, #f5eff7);
            --surface-container-high: var(--vscode-sideBarSectionHeader-background, #ece6ee);
            --on-surface: var(--vscode-foreground, #211a20);
            --on-surface-variant: var(--vscode-descriptionForeground, #4b454d);
            --primary: var(--vscode-textLink-foreground, #6750a4);
            --on-primary: var(--vscode-button-foreground, #ffffff);
            --outline: var(--vscode-panel-border, #79747e);
            --error: var(--vscode-errorForeground, #ba1a1a);
            --warning: var(--vscode-editorWarning-foreground, #8b6914);
        }
        * { box-sizing: border-box; }
        body {
            margin: 0;
            padding: 0 14px 24px;
            color: var(--on-surface);
            background: var(--surface);
            font-family: var(--vscode-font-family, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif), sans-serif;
            font-size: var(--vscode-font-size);
            line-height: 1.45;
        }
        button {
            min-height: 34px;
            border: 1px solid transparent;
            border-radius: 10px;
            padding: 0 14px;
            color: var(--on-surface);
            background: var(--surface-container-high);
            font: inherit;
            cursor: pointer;
            transition: background .16s ease, border-color .16s ease, transform .16s ease;
        }
        button:hover { border-color: var(--outline); background: var(--surface-container); }
        button:active { transform: translateY(1px); }
        button:disabled { opacity: .45; cursor: not-allowed; transform: none; }
        button:focus-visible { outline: 2px solid var(--vscode-focusBorder); outline-offset: 2px; }
        .icon { width: 18px; height: 18px; flex: 0 0 18px; }
        .sidebar { width: 100%; max-width: none; margin: 0; }
        .app-bar { display: flex; flex-wrap: nowrap; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 12px; }
        .help-link { width: auto; height: 42px; min-height: 42px; display: inline-flex; align-items: center; flex: 0 0 auto; gap: 6px; padding: 0 8px; border: 1px solid transparent; border-radius: 12px; color: var(--on-surface-variant); background: linear-gradient(var(--surface), var(--surface)) padding-box, linear-gradient(120deg, #46b3f2, #2878f5, #4dcac0) border-box; font-size: 12px; line-height: 1.2; text-decoration: none; white-space: nowrap; }
        .help-link .icon { width: 16px; height: 16px; flex: 0 0 16px; }
        .help-link:hover { border-color: transparent; color: #ffffff; background: linear-gradient(90deg, #193c9e, #006c78) padding-box, linear-gradient(120deg, #46b3f2, #2878f5, #4dcac0) border-box; }
        .help-link:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 1px; }
        .vscode-light .help-link { background: linear-gradient(var(--surface), var(--surface)) padding-box, linear-gradient(90deg, #2348db 0%, #087cbf 50%, #00846f 100%) border-box; }
        .vscode-light .help-link:hover { background: linear-gradient(90deg, #193c9e, #006c78) padding-box, linear-gradient(90deg, #2348db 0%, #087cbf 50%, #00846f 100%) border-box; }
        .vscode-high-contrast .help-link, .vscode-high-contrast-light .help-link { border-color: var(--vscode-contrastBorder, CanvasText); background: var(--surface); }
        .vscode-high-contrast .help-link:hover, .vscode-high-contrast-light .help-link:hover { color: var(--vscode-foreground, CanvasText); background: var(--surface-container-high); }
        @media (forced-colors: active) { .help-link, .help-link:hover { border-color: CanvasText; color: CanvasText; background: Canvas; } }
        .section-kicker { display: block; color: var(--on-surface-variant); font-size: 10px; font-weight: 700; letter-spacing: .14em; line-height: 1.2; }
        .toolbar-actions { display: flex; flex-wrap: nowrap; align-items: center; gap: 1px; flex: 0 1 auto; min-width: 0; overflow-x: auto; overflow-y: hidden; padding: 2px; border: 1px solid var(--outline); border-radius: 12px; background: var(--surface-container); scrollbar-width: none; }
        .toolbar-actions::-webkit-scrollbar { display: none; }
        .icon-button { width: 32px; height: 32px; min-height: 32px; display: grid; flex: 0 0 32px; place-items: center; padding: 0; border: 0; border-radius: 50%; color: var(--on-surface-variant); background: transparent; }
        .icon-button-search { width: 28px; flex: 0 0 28px; justify-items: start; padding-left: 7px; }
        .icon-button-create, .icon-button[data-action="clearExpired"] { width: 36px; height: 36px; min-height: 36px; flex: 0 0 36px; padding: 0; }
        .icon-button-create .icon, .icon-button[data-action="clearExpired"] .icon { width: 22px; height: 22px; }
        .icon-button:hover { border: 0; color: var(--on-surface); background: var(--surface-container-high); }
        .service-search { display: flex; align-items: center; gap: 7px; min-width: 0; margin-bottom: 12px; }
        .service-search[hidden], .container-card[hidden], .empty-state[hidden] { display: none !important; }
        .service-search input { box-sizing: border-box; width: 0; min-width: 0; min-height: 34px; flex: 1 1 auto; padding: 0 10px; border: 1px solid var(--outline); border-radius: 8px; outline: none; color: var(--on-surface); background: var(--surface-container); font: inherit; }
        .service-search input:focus { border-color: var(--vscode-focusBorder); outline: none; box-shadow: none; }
        .search-close { width: 32px; min-height: 32px; display: grid; place-items: center; flex: 0 0 32px; padding: 0; border: 0; border-radius: 50%; color: var(--on-surface-variant); background: transparent; }
        .search-close:hover { border-color: transparent; color: var(--on-surface); background: var(--surface-container-high); }
        .search-close .icon { width: 16px; height: 16px; }
        .queue-dock { position: sticky; top: 0; z-index: 2; padding: 3px 0 12px; background: var(--surface); }
        .queue-pill {
            display: flex; align-items: center; justify-content: flex-start; gap: 8px;
            width: 100%; min-height: 38px; padding: 8px 16px; border-radius: 999px;
            color: var(--on-surface); text-align: left; overflow-wrap: anywhere;
            font-size: 12px; font-weight: 500; font-variant-numeric: tabular-nums; line-height: 1.55;
            background: linear-gradient(110deg, rgba(67, 136, 255, .15), rgba(25, 193, 166, .1)) padding-box,
                linear-gradient(var(--surface), var(--surface)) padding-box,
                linear-gradient(105deg, #508ef1, #3fbbaf) border-box;
            transition: transform .16s ease;
        }
        .queue-pill:hover { border-color: var(--primary); transform: translateY(-1px); }
        .queue-clock { flex: 0 0 18px; width: 18px; height: 18px; color: var(--primary); }
        .queue-pill [data-queue-text] { min-width: 0; }
        .vscode-light .queue-pill { background: linear-gradient(110deg, rgba(67, 136, 255, .12), rgba(25, 193, 166, .09)) padding-box, linear-gradient(var(--surface), var(--surface)) padding-box, linear-gradient(105deg, #235fca, #00846f) border-box; }
        .vscode-high-contrast .queue-pill, .vscode-high-contrast-light .queue-pill { background: var(--surface); border-color: var(--vscode-contrastBorder, CanvasText); }
        @media (forced-colors: active) { .queue-pill { border-color: ButtonText; background: ButtonFace; color: ButtonText; } }
        @media (max-width: 255px) { .queue-pill { padding: 6px 10px; border-radius: 18px; gap: 5px; } }
        @media (prefers-reduced-motion: no-preference) {
            .queue-pill.queue-changed { animation: queue-arrive .26s ease-out; }
            @keyframes queue-arrive { from { opacity: .55; transform: translateY(-3px); } }
        }
        @media (prefers-reduced-motion: reduce) { .queue-pill:hover { transform: none; } }
        .container-list { display: flex; flex-direction: column; gap: 12px; }
        .container-files-groups { display: grid; gap: 16px; }
        .container-files-group { display: grid; gap: 8px; min-width: 0; }
        .container-files-group > h2 { display: flex; align-items: center; gap: 7px; margin: 0; color: var(--on-surface-variant); font-size: 12px; font-weight: 700; }
        .container-files-group > h2 span { min-width: 20px; padding: 0 5px; border-radius: 999px; background: var(--surface-container-high); text-align: center; }
        .file-container-table { display: grid; min-width: 0; }
        .file-container-table-header, .file-container-main-row { display: grid; grid-template-columns: minmax(0, 1fr) auto auto; align-items: center; gap: 12px; min-width: 0; }
        .file-container-table-header { padding: 0 10px 4px; color: var(--on-surface-variant); font-size: 10px; font-weight: 700; }
        .file-table-share-header { justify-self: center; }
        .file-table-rebuild-header { justify-self: center; }
        .file-container-table .file-container-card { padding: 0; border: 0; border-top: 1px solid var(--outline); border-radius: 0; background: transparent; box-shadow: none; }
        .file-container-main-row { padding: 10px; }
        .file-service-cell { min-width: 0; }
        .file-expiration-row { display: grid; justify-items: center; padding: 0 12px 10px; }
        .file-expiration-cell { max-width: 100%; min-width: 0; overflow-wrap: anywhere; text-align: center; }
        .file-expiration-cell .expiration-status { margin-top: 0; text-align: center; }
        .file-container-card .service-name-row { gap: 4px; min-width: 0; }
        .file-container-card .service-name { display: block; flex: 1 1 auto; min-width: 0; overflow: hidden; overflow-wrap: normal; text-overflow: ellipsis; white-space: nowrap; }
        .file-container-card .service-copy-button { margin-left: 0; }
        .file-card-actions { display: flex; align-items: center; justify-content: center; min-width: 0; }
        .file-card-actions .file-share-button { min-height: 30px; flex: 0 0 auto; padding: 0 12px; border: 1px solid var(--primary); border-radius: 999px; color: var(--primary); background: transparent; }
        .file-card-actions .file-share-button:hover { border-color: var(--primary); color: var(--primary); background: var(--surface-container-high); }
        .file-card-actions .file-share-button:disabled { border-color: var(--outline); color: var(--on-surface-variant); background: transparent; }
        .file-card-actions .file-share-button.is-loading::after { border-color: var(--primary); border-top-color: transparent; }
        .file-card-actions .file-rebuild-button { min-height: 30px; padding: 0 10px; border: 1px solid var(--outline); border-radius: 999px; color: var(--on-surface); background: transparent; white-space: nowrap; }
        .file-card-actions .file-rebuild-button:disabled { opacity: .5; }
        .file-table-pagination { display: flex; align-items: center; justify-content: center; gap: 10px; padding: 8px 0 2px; color: var(--on-surface-variant); font-size: 11px; }
        .file-table-pagination[hidden] { display: none; }
        .file-table-pagination button { min-height: 28px; padding: 0 9px; border: 1px solid var(--outline); border-radius: 7px; color: var(--on-surface); background: var(--surface-container); font: inherit; }
        .file-table-pagination button:disabled { opacity: .5; cursor: default; }
        .container-files-message { display: flex; align-items: center; flex-direction: column; gap: 10px; padding: 24px 16px; border: 1px solid var(--outline); border-radius: 12px; color: var(--error); text-align: center; }
        .container-files-message p { margin: 0; overflow-wrap: anywhere; }
        .container-files-error { margin-bottom: 12px; padding: 9px 11px; border-radius: 8px; color: var(--error); background: var(--surface-container-high); overflow-wrap: anywhere; font-size: 12px; }
        .container-card { padding: 16px; border: 1px solid var(--outline); border-radius: 12px; background: var(--surface-container); box-shadow: 0 3px 10px rgba(0, 0, 0, .14); }
        .container-card:hover { border-color: var(--vscode-focusBorder); }
        .service-heading { min-width: 0; }
        .service-name-row { display: flex; align-items: center; gap: 5px; min-width: 0; }
        .service-name { flex: 0 1 auto; min-width: 0; overflow-wrap: anywhere; font-size: 15px; }
        .service-name .service-cloud-icon { width: 30px; height: 30px; margin-left: 5px; vertical-align: -5px; }
        .service-copy-button { width: 28px; height: 28px; min-height: 28px; display: grid; place-items: center; flex: 0 0 28px; margin-left: auto; padding: 0; border: 0; border-radius: 50%; color: var(--on-surface-variant); background: transparent; }
        .service-copy-button:hover { border-color: transparent; color: var(--on-surface); background: var(--surface-container-high); }
        .service-copy-button .icon { width: 15px; height: 15px; }
        .service-status { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; margin: 7px 0 0; color: var(--on-surface-variant); font-size: 12px; }
        .session-summary { display: flex; align-items: center; gap: 9px; flex-wrap: wrap; margin-top: 12px; color: var(--on-surface-variant); font-size: 12px; }
        .session-summary-label { color: var(--on-surface); font-weight: 600; }
        .session-count { display: inline-flex; align-items: center; gap: 5px; white-space: nowrap; }
        .session-count-dot { width: 7px; height: 7px; flex: 0 0 7px; border-radius: 50%; background: var(--on-surface-variant); }
        .session-count-idle .session-count-dot { background: var(--vscode-testing-iconPassed, #3fb950); }
        .session-count-busy .session-count-dot { background: var(--vscode-textLink-foreground, #8ab4f8); }
        .session-count-retry .session-count-dot { background: var(--vscode-editorWarning-foreground, #e5c07b); }
        .status-label { white-space: nowrap; }
        .status-dot { width: 8px; height: 8px; flex: 0 0 8px; border-radius: 50%; background: var(--vscode-charts-yellow); }
        .status-dot.running { background: var(--vscode-testing-iconPassed, #3fb950); }
         .status-dot.stopped, .status-dot.failed, .status-dot.error { background: var(--vscode-testing-iconFailed, #f14c4c); }
         .status-dot.pending { background: var(--vscode-charts-yellow, #e5c07b); animation: status-pulse 1.2s ease-in-out infinite; }
        .status-dot.missing { background: var(--vscode-descriptionForeground); }
        .usage-separator { color: var(--on-surface-variant); font-weight: 700; }
        .usage-metric { white-space: nowrap; }
        .usage-metric-low { color: var(--vscode-testing-iconPassed, #3fb950); }
        .usage-metric-warning { color: var(--vscode-editorWarning-foreground, #e5c07b); }
        .usage-metric-critical { color: var(--vscode-errorForeground, #f28b82); }
        .usage-metric-unavailable { color: var(--on-surface); }
        .type-badge { padding: 1px 7px; border: 1px solid currentColor; border-radius: 999px; font-size: 11px; line-height: 1.5; white-space: nowrap; }
        .type-badge-testagent { color: var(--vscode-textLink-foreground, #8ab4f8); }
        .type-badge-chrome { color: var(--vscode-testing-iconPassed, #3fb950); }
        .type-badge-autotest { color: var(--vscode-charts-yellow, #e5c07b); }
        .type-badge-unknown { color: var(--on-surface-variant); }
        .sandbox-access-row { display: flex; align-items: center; justify-content: center; margin-top: 12px; }
        .sandbox-access-link { min-height: auto; display: inline-flex; align-items: center; gap: 6px; padding: 1px 4px; border: 0; border-radius: 4px; color: var(--primary); background: transparent; text-decoration: underline; cursor: pointer; }
        .sandbox-access-link:hover { border: 0; color: var(--primary); background: transparent; opacity: .85; text-decoration: none; }
        .sandbox-access-link .icon { width: 15px; height: 15px; }
        .expiration-status { margin-top: 16px; color: var(--warning); font-size: 12px; }
        .expiration-status.critical { color: var(--error); }
        .expiration-status.permanent { color: var(--on-surface-variant); }
        .renewal-notice { display: flex; align-items: flex-start; gap: 7px; margin-top: 16px; color: var(--error); font-size: 12px; font-weight: 400; }
        .renewal-notice > .icon { width: 15px; height: 15px; flex: 0 0 15px; }
        .renewal-notice > span { min-width: 0; overflow-wrap: anywhere; }
        .renewal-notice + .expiration-status { margin-top: 4px; }
        .card-error { margin: 13px 0 0; padding: 9px 11px; border-radius: 8px; color: var(--error); background: var(--surface-container-high); overflow-wrap: anywhere; }
        .card-actions { display: flex; align-items: center; justify-content: center; gap: 8px; flex-wrap: wrap; margin-top: 16px; }
        .action-button { position: relative; display: inline-flex; align-items: center; justify-content: center; gap: 7px; border-color: var(--outline); }
        .error-page .action-button { height: 24px; min-height: 24px; flex: 0 0 auto; padding: 0 8px; border-radius: 8px; line-height: 1; }
        .action-button .icon { width: 16px; height: 16px; }
        .action-button.is-confirming { color: var(--error); border-color: var(--error); background: transparent; }
        .action-button.is-confirming:hover { color: var(--error); border-color: var(--error); background: var(--surface-container-high); }
        .action-primary { border-color: var(--outline); color: var(--on-primary); background: var(--primary); }
        .action-primary:hover { border-color: var(--outline); color: var(--on-primary); background: var(--primary); opacity: .9; }
        button.is-loading { pointer-events: none; color: transparent; opacity: .8; }
        button.is-loading .icon { visibility: hidden; }
        button.is-loading::after { content: ''; position: absolute; width: 14px; height: 14px; border: 2px solid var(--on-surface); border-top-color: transparent; border-radius: 50%; animation: spin .8s linear infinite; }
        button.action-primary.is-loading::after { border-color: var(--on-primary); border-top-color: transparent; }
        button.icon-button.is-loading::after { border-color: var(--on-surface-variant); border-top-color: transparent; }
        .history-warning { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-top: 14px; padding: 8px 10px; border-radius: 8px; color: var(--warning); background: var(--surface-container-high); font-size: 12px; }
        .history-warning > span { display: flex; align-items: center; gap: 7px; min-width: 0; }
        .history-warning .icon { width: 15px; height: 15px; }
        .history-remove { width: 26px; min-height: 26px; display: grid; place-items: center; flex: 0 0 26px; padding: 0; border: 0; border-radius: 50%; color: var(--error); background: transparent; }
        .history-remove:hover { border: 0; color: var(--error); background: var(--surface-container-high); }
        .history-remove .icon { width: 15px; height: 15px; }
        .empty-state, .loading, .cloud-card { text-align: center; }
        .empty-state { display: flex; align-items: center; flex-direction: column; gap: 6px; padding: 30px 18px 34px; border: 1px dashed var(--outline); border-radius: 12px; color: var(--on-surface-variant); }
        .empty-state .cloud-icon { width: 132px; height: 132px; margin-bottom: 2px; border-radius: 0; color: var(--primary); background: transparent; }
        .empty-cloud-illustration { width: 132px; height: 132px; }
        .cloud-card { min-height: 150px; display: flex; align-items: center; justify-content: center; flex-direction: column; gap: 6px; padding: 14px; border: 2px solid var(--warning); border-radius: 16px; background: var(--surface-container); box-shadow: 0 5px 16px rgba(0, 0, 0, .16); }
        .cloud-icon { width: 84px; height: 84px; display: grid; place-items: center; border-radius: 12px; color: var(--warning); background: var(--surface-container-high); }
        .cloud-icon .icon { width: 54px; height: 54px; }
        .cloud-card h1 { max-width: 270px; font-size: 16px; }
        .cloud-card p { margin: 0 0 6px; color: var(--warning); font-weight: 600; text-align: center; }
        .cloud-card .action-button { width: 100%; max-width: 160px; max-height: 28px; padding: 0 12px; }
        .error-page { min-height: calc(100vh - 40px); display: flex; align-items: center; justify-content: center; flex-direction: column; gap: 10px; padding: 30px 20px; color: var(--error); text-align: center; }
        .error-page > .icon { width: 32px; height: 32px; }
        .error-page p { max-width: 100%; margin: 0; overflow-wrap: anywhere; }
        .loading { min-height: 180px; display: flex; align-items: center; justify-content: center; flex-direction: column; gap: 10px; color: var(--on-surface-variant); }
        .loading-indicator { width: 24px; height: 24px; border: 3px solid var(--surface-container-high); border-top-color: var(--primary); border-radius: 50%; animation: spin .8s linear infinite; }
         @keyframes spin { to { transform: rotate(360deg); } }
         @keyframes status-pulse { 50% { opacity: .35; transform: scale(.72); } }
        @media (max-width: 360px) {
            body { padding: 0 10px 20px; }
            .app-bar { gap: 7px; margin-bottom: 10px; }
            .help-link { min-width: 0; gap: 4px; padding: 0 5px; }
            .help-link .icon { width: 14px; height: 14px; flex-basis: 14px; }
            .toolbar-actions { gap: 0; margin-left: auto; }
            .icon-button { width: 30px; height: 30px; min-height: 30px; flex-basis: 30px; }
            .icon-button-search { width: 28px; flex-basis: 28px; }
            .container-card { padding: 14px; }
            .action-button { flex: 1 1 90px; }
        }
        @media (prefers-reduced-motion: reduce) {
            *, *::before, *::after { animation-duration: .01ms !important; animation-iteration-count: 1 !important; transition-duration: .01ms !important; }
        }
    </style>
</head>
<body>
${body}
<script nonce="${nonce}">${WEBVIEW_SCRIPT}</script>
</body>
</html>`;
}

function stripWebviewNonces(html: string): string {
    return html
        .replace(/nonce="[^"]*"/g, 'nonce=""')
        .replace(/nonce-[^']*/g, 'nonce-');
}

function getStatusClass(container: SyncedContainer): string {
    const status = container.status.toLowerCase();
    if (status === 'syncing') {
        return 'pending';
    }
    if (container.error) {
        return status === 'unknown' ? 'unknown error' : 'error';
    }
    if (!container.remote || container.status === 'missing') {
        return 'missing';
    }
    if (status === 'running') {
        return 'running';
    }
    if (status === 'stopped') {
        return 'stopped';
    }
    if (status === 'failed') {
        return 'failed';
    }
    if (['pending', 'starting', 'stopping', 'restarting', 'deleting', 'restoring'].includes(status)) {
        return 'pending';
    }
    return 'unknown';
}

function getFileStatusClass(statusValue: string): string {
    const status = statusValue.toLowerCase();
    if (status === 'running') {
        return 'running';
    }
    if (status === 'stopped') {
        return 'stopped';
    }
    if (status === 'failed' || status === 'error' || status === 'expired') {
        return 'failed';
    }
    if (['pending', 'starting', 'stopping', 'restarting', 'deleting', 'restoring'].includes(status)) {
        return 'pending';
    }
    return 'unknown';
}

function getFileStatusLabel(statusValue: string): string {
    switch (statusValue.toLowerCase()) {
        case 'running':
            return '运行中';
        case 'stopped':
            return '已停止';
        case 'failed':
            return '已失败';
        case 'starting':
            return '启动中';
        case 'stopping':
            return '停止中';
        case 'restarting':
            return '重启中';
        case 'deleting':
        case 'restoring':
            return '操作中';
        case 'pending':
            return '准备中';
        case 'expired':
            return '已过期';
        default:
            return statusValue || '未知';
    }
}

function getStatusLabel(container: SyncedContainer): string {
    const status = container.status.toLowerCase();
    if (status === 'syncing') {
        return '同步中';
    }
    if (!container.remote || status === 'missing') {
        return '已过期';
    }
    switch (status) {
        case 'running':
            return '运行中';
        case 'stopped':
            return '已停止';
        case 'failed':
            return '已失败';
        case 'starting':
            return '启动中';
        case 'stopping':
            return '停止中';
        case 'restarting':
            return '重启中';
        case 'deleting':
            return '操作中';
        case 'restoring':
            return '操作中';
        case 'pending':
            return '准备中';
        default:
            return container.status || '未知';
    }
}

function sameQueueOwner(a: QueueOwner, b: QueueOwner): boolean {
    return a.userId === b.userId && a.backendApiUrl === b.backendApiUrl;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toSidebarError(error: unknown, fallbackCode: string, fallbackMessage: string): ContainerSyncError {
    if (error instanceof Error && error.message) {
        return { code: fallbackCode, message: error.message };
    }
    return { code: fallbackCode, message: fallbackMessage };
}

function escapeHtml(value: unknown): string {
    return String(value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}
