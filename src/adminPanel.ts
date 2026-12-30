import * as path from 'node:path';
import * as fsPromises from 'node:fs/promises';
import { homedir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { pathToFileURL, URL } from 'node:url';
import * as vscode from 'vscode';
import type { Log } from './common/logger';
import {
    AdminCreateContainerRequest,
    ContainerCreationTypeValue,
    ContainerLimitRequest,
    ContainerLimitResponse,
    ExpirationRequest,
    ImageDeleteRequest,
    RenewSettingsRequest,
    UploadImageFileInput,
    VolumeStatusResponse,
    HistoryRecordResponse,
    MaintenanceCreateRequest,
    MaintenanceResponse,
    WaitingQueueAdminItem,
    WhitelistUserCreateRequest,
    WhitelistUserLimitRequest,
    WhitelistUserResponse,
} from './api/models';
import { AdminRestApi, formatRestClientError, RestClient, RestClientError, REST_ERROR_CODES, UserRestApi } from './api/restClient';
import {
    buildFileBrowserDirectoryRoute,
    buildFileBrowserDirectoryUrl,
    FileBrowserBridge,
    getFileBrowserFrameSource,
    validateFileBrowserUrl,
    type FileBrowserBridgeSession,
} from './filebrowserBridge';
import { ContainerConfig } from './containerConfig';
import { getContainerHostName, getContainerNameForHost, getUniqueHostName } from './containerSync';
import {
    ContainerOperationAction,
    ContainerOperationEvent,
    ContainerOperationRegistry,
    ContainerOperationState,
    getContainerOperationName,
    getContainerOperationStatus,
    isContainerOperationAction,
} from './containerOperations';
import { getRemoteSettings, RemoteSettings } from './settings';
import { UserIdProvider } from './user';
import { isValidGitBranchName, parseGiteeRepositoryFields, parseGiteeRepositoryUrl as parseSharedGiteeRepositoryUrl } from './giteeRepository';
import { renderAdminChromeContent, renderAdminContent, renderAdminPage, renderContainerMetadata, renderContainerRecord } from './adminWebview/view';
import { isValidContainerLimitResponse } from './adminWebview/resourceLimits';
import { ADMIN_DEFAULT_IMAGE_GROUPS, containerTypeOf } from './adminWebview/containerTypes';
import { showCopyableErrorMessage } from './copyableErrorMessage';
import { showMaintenanceAnnouncement } from './maintenanceNotifications';
import { planWhitelistImport, readWhitelistFile, WhitelistImportError, type WhitelistImportEntry } from './whitelistImport';
import { MAINTENANCE_TYPES, type KnownMaintenanceType } from './maintenanceTypes';
import { isContainerCreationCancelled, showContainerCreationCancelled } from './containerCreationNotifications';
import type { AdminDataPivotState, AdminDefaultImage, AdminPanelState, AdminTab, AdminVolumeState } from './adminWebview/types';
import {
    combineAbortSignals,
    formatContainerInitializationError,
    getInitializationResultContainer,
    type ContainerInitializationRunner,
} from './containerInitializationPoller';
import { InvalidContainerEndpointError, parseContainerEndpoint } from './containerEndpoint';
import {
    aggregateHistory,
    getDataPivotIntervalOptions,
    getDefaultDataPivotSelection,
    isDataPivotInterval,
    normalizeDataPivotSelection,
    DataPivotValidationError,
    type DataPivotSelection,
} from './dataPivot';

export const ADMIN_PANEL_VIEW_TYPE = 'testagentRemote.adminPanel';
export const ADMIN_PANEL_TITLE = '管理员页面';

const K8S_DASHBOARD_URL_BASE64 = 'aHR0cDovL3RzY29kZS1nYXRld2F5LnBhYXN1YXQuY21iY2hpbmEuY24vc2FuZGJveC1rOHMtZGFzaGJvYXJk';
const OPERATION_RECONCILIATION_TIMEOUT_MS = 60_000;

type UserIdSource = Pick<UserIdProvider, 'getCurrentUserId'>;
type PanelLogger = Pick<Log, 'error'>;
type ShowOpenDialog = (options?: vscode.OpenDialogOptions) => Thenable<vscode.Uri[] | undefined>;
type AdminApiFactory = (baseUrl: string, operatorUserId: string) => AdminRestApi;
type AdminData = Pick<AdminPanelState, 'images' | 'defaultImages' | 'containers' | 'orphanContainerIds' | 'stats' | 'limit' | 'renewSettings' | 'whitelistUsers' | 'adminUsers'>;
type FileBrowserBridgeFactory = Pick<FileBrowserBridge, 'createSession' | 'dispose'>;
type AdminContainerConfig = Pick<ContainerConfig, 'read' | 'list' | 'upsertContainer' | 'write'>;
type ContainerConnectHandler = (host: string, giteeRepository?: string) => void | boolean | Promise<void | boolean>;

interface MaintenanceHostHandler {
    createRequest(message: Record<string, unknown>): MaintenanceCreateRequest;
    isEditable(rule: MaintenanceResponse): boolean;
}

const MAINTENANCE_HOST_HANDLERS = {
    api_maintenance: {
        createRequest: toApiMaintenanceRequest,
        isEditable: (rule: MaintenanceResponse) => typeof rule.enabled === 'boolean'
            && typeof rule.announcement === 'string'
            && isApiMaintenanceTemplate(rule.template)
            && isMaintenanceScope(rule.scope),
    },
} satisfies Record<KnownMaintenanceType, MaintenanceHostHandler>;

function getMaintenanceHostHandler(type: unknown): MaintenanceHostHandler | undefined {
    return typeof type === 'string' && MAINTENANCE_TYPES.some(item => item.type === type)
        ? MAINTENANCE_HOST_HANDLERS[type as KnownMaintenanceType]
        : undefined;
}

export interface AdminPanelOptions {
    userIdProvider?: UserIdSource;
    getSettings?: () => RemoteSettings;
    userApiFactory?: (baseUrl: string) => UserRestApi;
    adminApiFactory?: AdminApiFactory;
    containerConfig?: AdminContainerConfig;
    onConnect?: ContainerConnectHandler;
    operationRegistry?: ContainerOperationRegistry;
    initializationPoller?: ContainerInitializationRunner;
    initializationSignal?: AbortSignal;
    onContainerOperation?: (operation: ContainerOperationState) => Promise<boolean>;
    showOpenDialog?: ShowOpenDialog;
    fileBrowserBridge?: FileBrowserBridgeFactory;
    logger?: PanelLogger;
}

export class AdminPanel implements vscode.Disposable {
    private readonly userIdProvider: UserIdSource;
    private readonly getSettings: () => RemoteSettings;
    private readonly userApiFactory: (baseUrl: string) => UserRestApi;
    private readonly adminApiFactory: AdminApiFactory;
    private readonly containerConfig: AdminContainerConfig;
    private readonly onConnect: ContainerConnectHandler | undefined;
    private readonly operationRegistry: ContainerOperationRegistry | undefined;
    private readonly initializationPoller: ContainerInitializationRunner | undefined;
    private readonly initializationSignal: AbortSignal | undefined;
    private readonly onContainerOperation: ((operation: ContainerOperationState) => Promise<boolean>) | undefined;
    private readonly showOpenDialog: ShowOpenDialog;
    private readonly fileBrowserBridge: FileBrowserBridgeFactory;
    private readonly logger: PanelLogger | undefined;

    private panel: vscode.WebviewPanel | undefined;
    private selectedImageFile: { fsPath: string; filename: string } | undefined;
    private panelDisposables: vscode.Disposable[] = [];
    private readonly operationSubscription: { dispose: () => void };
    private readonly reconciliationTimers = new Map<string, { operationId: number; timer: ReturnType<typeof setTimeout> }>();
    private refreshTimer: ReturnType<typeof setTimeout> | undefined;
    private refreshPromise: Promise<void> | undefined;
    private loadPromise: Promise<void> | undefined;
    private messageQueue: Promise<void> = Promise.resolve();
    private operationInFlight = false;
    private operationGeneration: number | undefined;
    private logOpen = false;
    private selectOpen = false;
    private generation = 0;
    private webviewReady = false;
    private pendingAdminUpdate = false;
    private pendingVolumeOperationComplete: { action: string; requestId?: string; succeeded: boolean } | undefined;
    private renderedAdminState: AdminPanelState | undefined;
    private webviewRevision = 0;
    private readonly activeRequestIds = new Set<string>();
    private readonly deferredRequestIds = new Set<string>();
    private readonly initializationControllers = new Set<AbortController>();
    private whitelistImport?: { controller: AbortController; requestId?: string };
    private volumeSession: FileBrowserBridgeSession | undefined;
    private volumeTargetPath: string | undefined;
    private volumeRequestGeneration = 0;
    private historyRecords: HistoryRecordResponse[] | undefined;
    private historyRequestGeneration = 0;
    private historyCalculationGeneration = 0;
    private historyRequestInFlight = false;
    private maintenanceRequestGeneration = 0;
    private maintenanceRequestInFlight = false;
    private maintenanceRefreshRequested = false;
    private waitingQueueRequestGeneration = 0;
    private disposed = false;
    private state: AdminPanelState = createInitialState();

    constructor(options: AdminPanelOptions = {}) {
        this.userIdProvider = options.userIdProvider ?? new UserIdProvider();
        this.getSettings = options.getSettings ?? getRemoteSettings;
        this.userApiFactory = options.userApiFactory ?? ((baseUrl: string) => new RestClient(baseUrl).user);
        this.adminApiFactory = options.adminApiFactory ?? ((baseUrl: string, operatorUserId: string) => new RestClient(baseUrl, { operatorUserId }).admin);
        this.containerConfig = options.containerConfig ?? new ContainerConfig();
        this.onConnect = options.onConnect;
        this.operationRegistry = options.operationRegistry;
        this.initializationPoller = options.initializationPoller;
        this.initializationSignal = options.initializationSignal;
        this.onContainerOperation = options.onContainerOperation;
        this.operationSubscription = this.operationRegistry?.subscribe(event => this.handleContainerOperationEvent(event)) ?? { dispose: () => undefined };
        this.logger = options.logger;
        this.showOpenDialog = options.showOpenDialog ?? (dialogOptions => vscode.window.showOpenDialog(dialogOptions));
        this.fileBrowserBridge = options.fileBrowserBridge ?? new FileBrowserBridge();
    }

    public open(): Promise<void> {
        if (this.disposed) {
            return Promise.resolve();
        }

        if (this.panel) {
            this.panel.reveal(vscode.ViewColumn.Active);
            return this.loadPromise ?? Promise.resolve();
        }

        const panel = vscode.window.createWebviewPanel(
            ADMIN_PANEL_VIEW_TYPE,
            ADMIN_PANEL_TITLE,
            vscode.ViewColumn.Active,
            {
                enableScripts: true,
                enableForms: false,
                localResourceRoots: [],
                retainContextWhenHidden: true,
            },
        );
        const generation = ++this.generation;
        this.panel = panel;
        this.state = createInitialState();
        this.volumeTargetPath = undefined;
        this.logOpen = false;
        this.operationInFlight = false;
        this.operationGeneration = undefined;
        this.messageQueue = Promise.resolve();
        this.setPanelHtml(panel);

        const messageSubscription = panel.webview.onDidReceiveMessage(message => {
            if (isRecord(message) && message.command === 'containerCards') {
                this.sendContainerCards(panel, generation, message);
                return;
            }
            this.enqueueMessage(panel, generation, message);
        });
        const disposeSubscription = panel.onDidDispose(() => {
            this.handlePanelDisposed(panel, generation);
        });
        this.panelDisposables = [messageSubscription, disposeSubscription];
        this.startRefreshTimer(panel, generation);

        const loadPromise = this.refresh(panel, generation);
        this.loadPromise = loadPromise.finally(() => {
            if (this.panel === panel && this.generation === generation) {
                this.loadPromise = undefined;
            }
        });
        return this.loadPromise;
    }

    public dispose(): void {
        if (this.disposed) {
            return;
        }
        this.disposed = true;
        const panel = this.panel;
        this.panel = undefined;
        this.generation++;
        this.clearRefreshTimer();
        this.refreshPromise = undefined;
        this.loadPromise = undefined;
        this.logOpen = false;
        this.selectOpen = false;
        this.operationInFlight = false;
        this.operationGeneration = undefined;
        this.webviewReady = false;
        this.pendingAdminUpdate = false;
        this.pendingVolumeOperationComplete = undefined;
        this.renderedAdminState = undefined;
        this.activeRequestIds.clear();
        this.deferredRequestIds.clear();
        this.abortInitializations();
        this.messageQueue = Promise.resolve();
        this.selectedImageFile = undefined;
        this.volumeTargetPath = undefined;
        this.historyRecords = undefined;
        this.historyRequestGeneration++;
        this.historyCalculationGeneration++;
        this.historyRequestInFlight = false;
        this.maintenanceRequestGeneration++;
        this.maintenanceRequestInFlight = false;
        this.maintenanceRefreshRequested = false;
        this.disposeVolumeSession();
        this.fileBrowserBridge.dispose();
        this.disposePanelResources();
        this.clearReconciliationTimers();
        this.operationSubscription.dispose();
        panel?.dispose();
    }

    private enqueueMessage(panel: vscode.WebviewPanel, generation: number, message: unknown): void {
        const requestId = getRequestId(message);
        const requestKey = requestId ? `${generation}:${requestId}` : undefined;
        if (requestKey && this.activeRequestIds.has(requestKey)) {
            return;
        }
        if (requestKey) {
            this.activeRequestIds.add(requestKey);
        }
        this.messageQueue = this.messageQueue
            .then(() => this.handleMessage(panel, generation, message))
            .catch(error => {
                console.error('管理员面板消息处理失败', error);
                if (this.isActive(panel, generation)) {
                    showAdminErrorMessage(error);
                }
            })
            .finally(() => {
                if (requestKey && !this.deferredRequestIds.has(requestKey)) {
                    this.activeRequestIds.delete(requestKey);
                }
            });
    }

    private async handleMessage(panel: vscode.WebviewPanel, generation: number, message: unknown): Promise<void> {
        if (!this.isActive(panel, generation) || !isRecord(message) || typeof message.command !== 'string') {
            return;
        }
        const requestId = getRequestId(message);
        const requestKey = requestId ? `${generation}:${requestId}` : undefined;
        let deferCompletion = false;

        switch (message.command) {
            case 'ready':
                this.webviewReady = true;
                this.flushPendingVolumeOperationComplete(panel, generation);
                this.flushPendingAdminUpdate(panel, generation);
                if (this.whitelistImport && this.state.activeTab === 'whitelist') {
                    this.sendAdminMessage(panel, generation, { command: 'whitelistImportRunning', requestId: this.whitelistImport.requestId });
                }
                if (this.state.status === 'loading' && !this.refreshPromise) {
                    await this.refresh(panel, generation);
                }
                return;
            case 'refresh':
            case 'retry':
                await this.refresh(panel, generation, true, false, undefined, true);
                this.completeOperation(panel, generation, message.command, requestId);
                return;
            case 'selectImageFile':
                this.operationInFlight = true;
                this.operationGeneration = generation;
                try {
                    await this.selectImageFile(panel, generation, requestId);
                } catch (error) {
                    this.completeOperation(panel, generation, message.command, requestId);
                    throw error;
                } finally {
                    this.clearOperation(panel, generation);
                    this.flushPendingAdminUpdate(panel, generation);
                }
                return;
            case 'selectTab':
                await this.selectTab(panel, generation, message.tab, undefined, message.dataPivotSelection);
                return;
            case 'dataPivotOptions':
                if (this.state.status === 'ready' && this.state.activeTab === 'dataPivot') {
                    await this.updateDataPivotSelection(panel, generation, message.selection);
                }
                return;
            case 'retryDataPivot':
                if (this.state.status === 'ready' && this.state.activeTab === 'dataPivot') {
                    try {
                        await this.loadDataPivot(panel, generation, this.state.dataPivot?.selection, undefined, true);
                    } finally {
                        this.completeOperation(panel, generation, message.command, requestId);
                    }
                }
                return;
            case 'retryMaintenance':
                if (this.state.status === 'ready' && this.state.activeTab === 'maintenance') {
                    await this.loadMaintenance(panel, generation, undefined, true);
                }
                return;
            case 'retryWaitingQueue':
                try {
                    await this.loadWaitingQueue(panel, generation);
                } finally {
                    this.completeOperation(panel, generation, message.command, requestId);
                }
                return;
            case 'retryVolume':
                this.operationInFlight = true;
                this.operationGeneration = generation;
                try {
                    await this.loadVolumeStatus(panel, generation);
                } finally {
                    this.completeOperation(panel, generation, message.command, requestId);
                    this.clearOperation(panel, generation);
                    this.flushPendingAdminUpdate(panel, generation);
                }
                return;
            case 'volumeFrameError':
                this.handleVolumeFrameError(panel, generation);
                return;
            case 'openVolumeBrowser':
                try {
                    await this.openVolumeBrowser(panel, generation);
                } finally {
                    this.completeOperation(panel, generation, message.command, requestId);
                }
                return;
            case 'openK8sDashboard':
                try {
                    await this.openK8sDashboard(panel, generation);
                } finally {
                    this.completeOperation(panel, generation, message.command, requestId);
                }
                return;
            case 'search':
                this.updateSearch(message.value);
                return;
            case 'setLogOpen':
                if (typeof message.open === 'boolean') {
                    this.setLogOpen(panel, generation, message.open);
                }
                return;
            case 'setSelectOpen':
                if (typeof message.open === 'boolean') {
                    this.setSelectOpen(panel, generation, message.open);
                }
                return;
        }

        if (!ADMIN_ACTIONS.has(message.command)) {
            return;
        }

        if (message.command === 'batchAddWhitelistUsers') {
            if (this.whitelistImport) {
                if (requestId && requestId !== this.whitelistImport.requestId) {
                    this.completeOperation(panel, generation, message.command, requestId);
                }
                return;
            }
            // Tab changes recreate the Webview and reset its numeric request IDs.
            // Use a separate lock so the import never blocks the new page's message queue.
            const controller = new AbortController();
            this.whitelistImport = { controller, requestId };
            void this.batchAddWhitelistUsers(panel, generation, controller.signal).catch(error => {
                if (!controller.signal.aborted) {
                    if (error instanceof WhitelistImportError) {
                        void vscode.window.showErrorMessage(error.message);
                    } else {
                        showAdminErrorMessage(error);
                    }
                }
            }).finally(() => {
                if (this.whitelistImport?.controller === controller) {
                    this.whitelistImport = undefined;
                    this.completeOperation(panel, generation, 'batchAddWhitelistUsers', requestId);
                }
            });
            return;
        }

        let operationSucceeded = false;
        let operationDetails: Record<string, unknown> | undefined;
        try {
            this.operationInFlight = true;
            this.operationGeneration = generation;
            if (this.refreshPromise) {
                await this.refreshPromise;
            }
            if (!this.isActive(panel, generation)) {
                return;
            }
            const adminApi = await this.authorize(panel, generation);
            if (!adminApi || !this.isActive(panel, generation)) {
                return;
            }
            if (message.command === 'copyContainerValue') {
                const serviceId = requireText(message.serviceId, '服务 ID 不能为空');
                const copyField = requireOneOf(message.copyField, ['serviceId', 'image', 'containerId'] as const, '无效的复制字段');
                const container = this.state.containers.find(item => item.service_id === serviceId);
                if (!container) {
                    throw new AdminPanelInputValidationError('未找到对应的容器记录，请刷新管理员页面后重试');
                }
                const value = copyField === 'serviceId'
                    ? container.service_id
                    : copyField === 'image'
                        ? container.image
                        : container.container_id;
                await vscode.env.clipboard.writeText(value);
                if (this.isActive(panel, generation)) {
                    await panel.webview.postMessage({ command: 'containerValueCopied', serviceId, copyField });
                }
                return;
            }
            if (message.command === 'getContainerLog') {
                const serviceId = requireText(message.serviceId, '服务 ID 不能为空');
                let log: string;
                try {
                    log = await adminApi.getContainerLog(serviceId);
                } catch (error) {
                    if (!(error instanceof RestClientError && error.kind === 'http' && error.statusCode === 404)) {
                        throw error;
                    }
                    if (this.isActive(panel, generation)) {
                        const notice = `云端沙箱 "${serviceId}" 后端容器已被删除，无法获取日志。`;
                        await panel.webview.postMessage({ command: 'containerLog', serviceId, log: notice });
                        if (this.isActive(panel, generation)) {
                            void vscode.window.showInformationMessage(notice);
                        }
                    }
                    return;
                }
                if (this.isActive(panel, generation)) {
                    await panel.webview.postMessage({ command: 'containerLog', serviceId, log });
                }
                return;
            }
            if (message.command === 'openContainerArtifacts') {
                await this.openContainerArtifacts(panel, generation, requireText(message.serviceId, '服务 ID 不能为空'));
                return;
            }
            if (message.command === 'openContainerVolume') {
                await this.openContainerVolume(
                    panel,
                    generation,
                    adminApi,
                    message.userId,
                    message.serviceId,
                );
                operationSucceeded = true;
                return;
            }
            const changed = await this.executeAction(
                adminApi,
                message,
                panel,
                generation,
                () => {
                    deferCompletion = true;
                    this.clearOperation(panel, generation);
                    if (requestKey) {
                        this.deferredRequestIds.add(requestKey);
                    }
                },
                requestId,
                details => { operationDetails = details; },
            );
            if (changed) {
                if (this.state.activeTab === 'maintenance') {
                    await this.loadMaintenance(panel, generation, adminApi, true);
                } else {
                    await this.refresh(panel, generation, false, true);
                }
            }
        } catch (error) {
            if (this.isActive(panel, generation)) {
                console.error('管理员面板操作失败', error);
                showAdminErrorMessage(error);
            }
        } finally {
            if (!deferCompletion) {
                this.flushPendingAdminUpdate(panel, generation);
                this.completeOperation(
                    panel,
                    generation,
                    message.command === 'createMaintenance' || message.command === 'updateMaintenance'
                        ? 'saveMaintenance'
                        : message.command,
                    requestId,
                    message.command === 'openContainerVolume' ? operationSucceeded : undefined,
                    operationDetails,
                );
                this.clearOperation(panel, generation);
            }
        }
    }

    private clearOperation(panel: vscode.WebviewPanel, generation: number): void {
        if (this.panel !== panel || this.generation !== generation) {
            return;
        }
        this.operationInFlight = false;
        this.operationGeneration = undefined;
    }

    private setRenewSettingsError(panel: vscode.WebviewPanel, generation: number, error: unknown): void {
        const current = this.state.renewSettings;
        this.state.renewSettings = {
            status: 'error',
            renew_time: current?.renew_time,
            renew_max: current?.renew_max,
            error: getRenewSettingsErrorMessage(error),
        };
        this.postAdminUpdate(panel, generation);
    }

    private async authorize(panel: vscode.WebviewPanel, generation: number, showError = true): Promise<AdminRestApi | undefined> {
        return (await this.authorizeSession(panel, generation, showError))?.api;
    }

    private async authorizeSession(panel: vscode.WebviewPanel, generation: number, showError = true) {
        let baseUrl = '';
        try {
            const settings = this.getSettings();
            if (!settings.backendApiUrl) {
                throw new Error('未配置后端 云端沙箱 管理服务的 API 地址');
            }
            baseUrl = settings.backendApiUrl;

            const userId = (await this.userIdProvider.getCurrentUserId()).trim();
            if (!userId) {
                throw new Error('未获取到当前用户 ID，无法校验管理员权限');
            }

            const userApi = this.userApiFactory(settings.backendApiUrl);
            const result = await userApi.checkAdmin({ user_id: userId });
            if (!result.admin) {
                throw new AdminAccessDeniedError('当前登录用户无法使用管理员页面');
            }
            if (!this.isActive(panel, generation)) {
                return undefined;
            }
            return { api: this.adminApiFactory(baseUrl, userId), baseUrl, userId };
        } catch (error) {
            logAdminError(this.logger, '管理员面板权限校验失败', error, { baseUrl, error });
            if (showError && this.isActive(panel, generation)) {
                this.showPageError(error);
            }
            return undefined;
        }
    }

    private refresh(
        panel: vscode.WebviewPanel,
        generation: number,
        showLoading = true,
        allowDuringOperation = false,
        refreshVolume = this.state.activeTab === 'volume',
        refreshDataPivot = false,
    ): Promise<void> {
        if (!this.isActive(panel, generation)) {
            return Promise.resolve();
        }
        if (this.refreshPromise) {
            if (refreshDataPivot) {
                return this.refreshPromise.then(async () => {
                    if (this.isActive(panel, generation) && this.historyRecords) {
                        await this.loadDataPivot(panel, generation, undefined, undefined, true);
                    }
                });
            }
            return this.refreshPromise;
        }
        if (this.logOpen || this.selectOpen || this.isOperationInFlight(generation) && !allowDuringOperation) {
            return Promise.resolve();
        }

        const wasReady = this.state.status === 'ready';
        if (showLoading && !wasReady && this.state.status !== 'loading') {
            this.state.status = 'loading';
            this.state.error = undefined;
            this.setPanelHtml(panel);
        }

        const refreshPromise = (async () => {
            const adminApi = await this.authorize(panel, generation, showLoading || allowDuringOperation || this.state.status === 'loading');
            if (!adminApi || !this.isActive(panel, generation)) {
                return;
            }

            try {
                const data = await loadAdminData(adminApi, this.logger);
                if (!this.isActive(panel, generation)) {
                    return;
                }
                const dataChanged = hasAdminDataChanged(this.state, data);
                this.state = {
                    ...this.state,
                    ...data,
                    status: 'ready',
                    error: undefined,
                };
                if (!wasReady) {
                    this.setPanelHtml(panel);
                } else if (dataChanged || this.pendingAdminUpdate) {
                    if (this.state.activeTab === 'volume') {
                        this.pendingAdminUpdate = false;
                    } else {
                        if (this.logOpen || this.selectOpen || this.isOperationInFlight(generation) && !allowDuringOperation) {
                            this.pendingAdminUpdate = true;
                        } else {
                            this.postAdminUpdate(panel, generation);
                        }
                    }
                }
                if (refreshVolume && this.state.activeTab === 'volume' && this.isActive(panel, generation)) {
                    await this.loadVolumeStatus(panel, generation, adminApi);
                }
                if (refreshDataPivot && this.historyRecords && this.isActive(panel, generation)) {
                    await this.loadDataPivot(panel, generation, this.state.dataPivot?.selection, adminApi, true);
                } else if (refreshDataPivot && this.state.activeTab === 'dataPivot' && this.state.dataPivot?.status === 'loading' && this.isActive(panel, generation)) {
                    void this.loadDataPivot(panel, generation, this.state.dataPivot.selection, adminApi);
                }
                if (this.state.activeTab === 'maintenance' && this.isActive(panel, generation)) {
                    await this.loadMaintenance(panel, generation, adminApi, true);
                }
                if (this.state.activeTab === 'waitingQueue' && this.isActive(panel, generation)) {
                    await this.loadWaitingQueue(panel, generation, adminApi);
                }
            } catch (error) {
                logAdminError(this.logger, '管理员面板数据刷新失败', error, { error });
                if ((showLoading || allowDuringOperation) && this.isActive(panel, generation)) {
                    this.showPageError(error);
                }
            }
        })().finally(() => {
            if (this.panel === panel && this.generation === generation) {
                this.refreshPromise = undefined;
            }
        });

        this.refreshPromise = refreshPromise;
        return refreshPromise;
    }

    private postAdminUpdate(panel: vscode.WebviewPanel, generation: number): void {
        if (!this.isActive(panel, generation)) {
            return;
        }
        const next = this.getRenderedState();
        const previous = this.renderedAdminState;
        this.pendingAdminUpdate = !this.webviewReady;
        if (this.webviewReady && previous?.status === 'ready' && next.status === 'ready'
            && previous.activeTab === 'containers' && next.activeTab === 'containers') {
            const oldById = new Map(previous.containers.map(container => [container.service_id, container]));
            const nextById = new Map(next.containers.map(container => [container.service_id, container]));
            const oldProcessing = new Set(previous.processingServiceIds ?? []);
            const processing = new Set(next.processingServiceIds ?? []);
            const changed = next.containers.filter(container => {
                const old = oldById.get(container.service_id);
                return !old || JSON.stringify(old) !== JSON.stringify(container)
                    || oldProcessing.has(container.service_id) !== processing.has(container.service_id);
            });
            const removed = previous.containers.filter(container => !nextById.has(container.service_id)).map(container => container.service_id);
            const oldOrder = previous.containers.map(container => container.service_id);
            const order = next.containers.map(container => container.service_id);
            if (changed.length || removed.length || JSON.stringify(oldOrder) !== JSON.stringify(order)) {
                this.sendAdminMessage(panel, generation, {
                    command: 'containersPatch',
                    upsert: changed.map(container => renderContainerMetadata(container)),
                    removed,
                    order,
                });
            }
            const selectors = getChangedAdminChromeSelectors(previous, next);
            if (selectors.length) {
                this.sendAdminMessage(panel, generation, {
                    command: 'adminChromeUpdate',
                    html: renderAdminChromeContent(next, selectors),
                    selectors,
                });
            }
        } else {
            this.sendAdminMessage(panel, generation, {
                command: 'adminUpdate',
                html: renderAdminContent(next),
            });
        }
        this.renderedAdminState = this.webviewReady ? { ...next } : undefined;
    }

    private sendAdminMessage(panel: vscode.WebviewPanel, generation: number, message: object): void {
        const revision = this.webviewRevision;
        void panel.webview.postMessage(message).then(delivered => {
            if (!delivered && this.isActive(panel, generation) && this.webviewRevision === revision) {
                this.webviewReady = false;
                this.pendingAdminUpdate = true;
                this.renderedAdminState = undefined;
            }
        }, error => {
            if (this.isActive(panel, generation) && this.webviewRevision === revision) {
                console.error('管理员面板更新消息发送失败', error);
                this.webviewReady = false;
                this.pendingAdminUpdate = true;
                this.renderedAdminState = undefined;
            }
        });
    }

    private sendContainerCards(panel: vscode.WebviewPanel, generation: number, message: Record<string, unknown>): void {
        if (!this.isActive(panel, generation) || this.state.status !== 'ready' || this.state.activeTab !== 'containers'
            || typeof message.requestId !== 'string' || !Array.isArray(message.ids) || message.ids.length > 50
            || !message.ids.every(id => typeof id === 'string')) {
            return;
        }
        const requested = new Set<string>(message.ids);
        const state = this.getRenderedState();
        const processing = new Set(state.processingServiceIds ?? []);
        const records = state.containers.filter(container => requested.has(container.service_id))
            .map(container => renderContainerRecord(container, processing.has(container.service_id)));
        this.sendAdminMessage(panel, generation, { command: 'containerCards', requestId: message.requestId, records });
    }

    private flushPendingAdminUpdate(panel: vscode.WebviewPanel, generation: number): void {
        if (!this.isActive(panel, generation) || !this.pendingAdminUpdate || this.logOpen || this.selectOpen) {
            return;
        }
        this.pendingAdminUpdate = false;
        this.postAdminUpdate(panel, generation);
    }

    private async executeAction(
        adminApi: AdminRestApi,
        message: Record<string, unknown>,
        panel: vscode.WebviewPanel,
        generation: number,
        deferCompletion?: () => void,
        requestId?: string,
        setOperationDetails?: (details: Record<string, unknown>) => void,
    ): Promise<boolean> {
        switch (message.command) {
            case 'uploadImage':
                return this.uploadImage(adminApi, message, panel, generation);
            case 'pushImage':
                await adminApi.pushImage({ full_name: requireText(message.fullName, '镜像名称不能为空') });
                return true;
            case 'setDefaultImage':
                await adminApi.setDefaultImage({
                    full_name: requireText(message.fullName, '镜像名称不能为空'),
                    type: requireContainerType(message.type),
                });
                return true;
            case 'unsetDefaultImage':
                await adminApi.unsetDefaultImage(requireContainerType(message.type));
                return true;
            case 'deleteImage':
                return this.deleteImage(adminApi, message, panel, generation);
            case 'createContainer':
                {
                    const request = toAdminCreateRequest(message);
                    const created = await adminApi.createContainer(request).catch((error: unknown) => {
                        if (error instanceof RestClientError
                            && error.statusCode === 409
                            && (request.from || request.replace)) {
                            const context = request.from ? '源服务' : '替换目标';
                            throw new Error(
                                `后端拒绝了${context}的创建请求。\n${formatRestClientError(error)}`,
                            );
                        }
                        throw error;
                    });
                    let endpoint = created.endpoint;
                    if (!request.replace && !request.skip_git && this.initializationPoller) {
                        const initializationController = new AbortController();
                        this.initializationControllers.add(initializationController);
                        const poller = this.initializationPoller;
                        deferCompletion?.();
                        void (async () => {
                            try {
                                const initialization = await poller.initialize({
                                    serviceId: created.service_id,
                                    operatorUserId: request.user_id,
                                    endpoint: created.endpoint,
                                    statusReader: adminApi,
                                    signal: combineAbortSignals(this.initializationSignal, initializationController.signal),
                                });
                                const finalContainer = getInitializationResultContainer(initialization);
                                endpoint = finalContainer ? finalContainer.endpoint : created.endpoint;
                                if (!parseContainerEndpoint(endpoint, { allowDebugProxy: this.getSettings().debug })) {
                                    throw new Error(`服务 "${created.service_id}" 的 endpoint 无效，应为 IP:Port 格式：${endpoint ?? '(空)'}`);
                                }
                            } catch (error) {
                                if (this.isActive(panel, generation)) {
                                    if (isContainerCreationCancelled(error)) {
                                        showContainerCreationCancelled();
                                    } else {
                                        console.error('管理员面板操作失败', error);
                                        showAdminErrorMessage(error);
                                    }
                                }
                            } finally {
                                this.initializationControllers.delete(initializationController);
                                if (this.isActive(panel, generation)) {
                                    try {
                                        await this.refresh(panel, generation, false, true);
                                    } catch (error) {
                                        console.error('管理员面板创建后刷新失败', error);
                                    }
                                    this.flushPendingAdminUpdate(panel, generation);
                                    this.completeOperation(panel, generation, 'createContainer', requestId);
                                }
                                if (requestId) {
                                    const requestKey = `${generation}:${requestId}`;
                                    this.deferredRequestIds.delete(requestKey);
                                    this.activeRequestIds.delete(requestKey);
                                }
                            }
                        })();
                        return false;
                    }
                    if (!parseContainerEndpoint(endpoint, { allowDebugProxy: this.getSettings().debug })) {
                        throw new Error(`服务 "${created.service_id}" 的 endpoint 无效，应为 IP:Port 格式：${endpoint ?? '(空)'}`);
                    }
                }
                return true;
            case 'setLimit':
                {
                    const currentLimit = requireCurrentContainerLimit(this.state.limit);
                    const request = toLimitRequest(message);
                    await adminApi.setContainerLimit({
                        ...request,
                        delete_failed_container: currentLimit.delete_failed_container,
                    });
                }
                return true;
            case 'setRenewSettings':
                try {
                    await adminApi.setRenewSettings(toRenewSettingsRequest(message));
                    return true;
                } catch (error) {
                    console.error('管理员自动续期配置保存失败', error);
                    this.setRenewSettingsError(panel, generation, error);
                    return false;
                }
            case 'toggleFailedContainerDeletion':
                {
                    const limit = requireCurrentContainerLimit(this.state.limit);
                    const enabled = !limit.delete_failed_container;
                    if (enabled) {
                        const confirmed = await confirmAction(
                            '是否在沙盒服务失败后自动将其删除，而非等待其被业务删除？',
                            '开启',
                        );
                        if (!confirmed) {
                            return false;
                        }
                    }
                    await adminApi.setContainerLimit({
                        container_limit: limit.container_limit,
                        cpu: limit.cpu,
                        memory: limit.memory,
                        cpu_r: limit.cpu_r,
                        memory_r: limit.memory_r,
                        delete_failed_container: enabled,
                    });
                }
                return true;
            case 'deleteOrphanContainers':
                return this.deleteOrphanContainers(adminApi, message, panel, generation);
            case 'containerAction':
                return this.containerAction(adminApi, message, panel, generation);
            case 'connectContainer':
                await this.connectContainer(requireText(message.serviceId, '服务 ID 不能为空'), panel, generation);
                return false;
            case 'addWhitelistUser':
                await adminApi.addWhitelistUser(toWhitelistUserCreateRequest(message));
                return true;
            case 'setWhitelistUserLimit': {
                const updated = await adminApi.setWhitelistUserLimit(toWhitelistUserLimitRequest(message));
                setOperationDetails?.({ userId: updated.user_id, containerLimit: updated.container_limit });
                return true;
            }
            case 'deleteWhitelistUser':
                await adminApi.deleteWhitelistUser({ user_id: requireText(message.userId, '用户 ID 不能为空') });
                return true;
            case 'addAdminUser':
                await adminApi.addAdminUser({ user_id: requireText(message.user_id, '用户 ID 不能为空') });
                return true;
            case 'deleteAdminUser':
                await adminApi.deleteAdminUser({ user_id: requireText(message.userId, '用户 ID 不能为空') });
                return true;
            case 'deleteWaitingQueueItem': {
                if (this.state.status !== 'ready' || this.state.activeTab !== 'waitingQueue') {
                    return false;
                }
                const item = this.state.waitingQueue?.items.find(entry => entry.service_id === message.serviceId);
                if (!item || !await confirmAction(`确认删除用户 ${item.user_id} 的排队请求？`, '删除')
                    || !this.isActive(panel, generation)) {
                    return false;
                }
                try {
                    const current = this.state.waitingQueue?.items.find(entry => entry.service_id === item.service_id);
                    if (current?.user_id === item.user_id) {
                        await adminApi.deleteWaitingQueueItem(item.service_id);
                    }
                } catch (error) {
                    if (this.isActive(panel, generation)) {
                        void vscode.window.showErrorMessage(getErrorMessage(error));
                    }
                }
                await this.loadWaitingQueue(panel, generation, adminApi);
                return false;
            }
            case 'createMaintenance': {
                const handler = getMaintenanceHostHandler(message.type);
                if (!handler) {
                    throw new AdminPanelInputValidationError('不支持编辑该维护类型');
                }
                const request = handler.createRequest(message);
                await adminApi.createMaintenance(request);
                return true;
            }
            case 'updateMaintenance': {
                const id = requireMaintenanceId(message.id);
                const current = await adminApi.getMaintenance(id);
                const handler = current && getMaintenanceHostHandler(current.type);
                if (!current || !handler?.isEditable(current)) {
                    throw new AdminPanelInputValidationError('该维护规则无法安全编辑，请刷新后重试');
                }
                const requestHandler = getMaintenanceHostHandler(message.type);
                if (!requestHandler || message.type !== current.type) {
                    throw new AdminPanelInputValidationError('不支持编辑该维护类型');
                }
                const { type, template, scope, announcement } = requestHandler.createRequest(message);
                await adminApi.updateMaintenance(id, { type, template, scope, announcement });
                return true;
            }
            case 'toggleMaintenance': {
                const id = requireMaintenanceId(message.id);
                const current = await adminApi.getMaintenance(id);
                const handler = current && getMaintenanceHostHandler(current.type);
                if (!current || !handler?.isEditable(current)) {
                    throw new AdminPanelInputValidationError('该维护规则无法安全修改，请刷新后重试');
                }
                await adminApi.updateMaintenance(id, { enabled: !current.enabled });
                return true;
            }
            case 'deleteMaintenance': {
                const id = requireMaintenanceId(message.id);
                if (!this.state.maintenance?.rules.some(rule => rule.id === id)) {
                    throw new AdminPanelInputValidationError('未找到该维护规则，请刷新后重试');
                }
                const confirmed = await confirmAction('确定要删除该维护规则吗？此操作不可撤销。', '删除');
                if (!confirmed || !this.isActive(panel, generation)) {
                    return false;
                }
                await adminApi.deleteMaintenance(id);
                return true;
            }
            default:
                return false;
        }
    }

    private async batchAddWhitelistUsers(panel: vscode.WebviewPanel, generation: number, signal: AbortSignal): Promise<void> {
        await this.refreshPromise;
        if (signal.aborted) {
            return;
        }
        const session = await this.authorizeSession(panel, generation);
        if (!session || signal.aborted) {
            return;
        }
        const selected = (await this.showOpenDialog({
            title: '请选择白名单批量用户名单',
            openLabel: '选择',
            defaultUri: vscode.Uri.parse(pathToFileURL(homedir()).href),
            canSelectFiles: true,
            canSelectFolders: false,
            canSelectMany: false,
            filters: { '白名单批量用户名单': ['txt', 'csv'] },
        }))?.[0];
        if (!selected || signal.aborted) {
            return;
        }
        if (selected.scheme !== 'file') {
            throw new WhitelistImportError('请选择批量用户名单');
        }
        const rows = await readWhitelistFile(selected.fsPath, signal);
        if (signal.aborted) {
            return;
        }
        let existing: WhitelistUserResponse[];
        try {
            existing = await session.api.listWhitelistUsers();
        } catch (error) {
            if (!signal.aborted && !showMaintenanceAnnouncement(error, { modal: false })) {
                throw new WhitelistImportError('获取现有白名单用户失败，本次批量添加已取消。');
            }
            return;
        }
        if (signal.aborted) {
            return;
        }
        const { entries, skipped } = await planWhitelistImport(rows, existing, signal);
        if (signal.aborted) {
            return;
        }
        if (!entries.length) {
            void vscode.window.showInformationMessage('文件中的用户均已在白名单中，无需添加。');
            return;
        }
        const preview = entries.slice(0, 5).map(entry => entry.request.user_id).join('、');
        const confirmed = await confirmAction(`即将添加 ${preview} ${entries.length > 5 ? '等' : ''}至白名单中。`, '确认添加');
        if (!confirmed || signal.aborted) {
            return;
        }
        const current = await this.authorizeSession(panel, generation);
        if (!current || signal.aborted) {
            return;
        }
        if (current.userId !== session.userId || current.baseUrl !== session.baseUrl) {
            throw new WhitelistImportError('管理员身份或服务地址已变更，请重新选择白名单配置文件。');
        }
        await this.submitWhitelistUsers(current.api, entries, skipped, signal);
        if (!signal.aborted) {
            // An overlapping refresh may have read the list before the last write.
            await this.refreshPromise;
            await this.refresh(panel, generation, false, true);
        }
    }

    private async submitWhitelistUsers(api: AdminRestApi, entries: WhitelistImportEntry[], skipped: number, signal: AbortSignal): Promise<void> {
        let success = 0;
        let failed = 0;
        let uncertain = 0;
        let processed = 0;
        let interrupted = false;
        const details: string[] = [];
        await vscode.window.withProgress({
            location: vscode.ProgressLocation.Notification,
            title: '正在批量添加白名单用户',
            cancellable: true,
        }, async (progress, token) => {
            for (const { lineNumber, request } of entries) {
                if (signal.aborted || token.isCancellationRequested) {
                    break;
                }
                progress.report({ message: `(${++processed}/${entries.length})` });
                try {
                    await api.addWhitelistUser(request);
                    success++;
                } catch (error) {
                    if (signal.aborted) {
                        return;
                    }
                    const status = error instanceof RestClientError && error.kind === 'http' ? error.statusCode : undefined;
                    let failure = error;
                    if (status === 409 && !token.isCancellationRequested) {
                        // A conflict isn't necessarily a duplicate. Verify it without ever updating the quota.
                        try {
                            const users = await api.listWhitelistUsers();
                            if (users.some(user => user.user_id === request.user_id)) {
                                skipped++;
                                continue;
                            }
                        } catch (lookupError) {
                            failure = lookupError;
                            interrupted = true;
                        }
                    }
                    if (signal.aborted) {
                        return;
                    }
                    const maintenance = showMaintenanceAnnouncement(failure, { modal: false });
                    if (maintenance || (status && status < 500)) {
                        failed++;
                    } else {
                        uncertain++;
                    }
                    if (!maintenance && details.length < 10) {
                        const message = failure instanceof Error ? failure.message : '请求失败';
                        details.push(`第 ${lineNumber} 行，${request.user_id}：${message}`);
                    }
                    if (interrupted || (status !== 400 && status !== 409)) {
                        interrupted = true;
                        break;
                    }
                }
            }
        });
        if (signal.aborted) {
            return;
        }
        if (!failed && !uncertain && processed === entries.length) {
            void vscode.window.showInformationMessage(`白名单批量添加完成，成功添加 ${success} 位用户。`);
            return;
        }
        const counts = [`成功 ${success} 位`, `跳过 ${skipped} 位`, `失败 ${failed} 位`];
        if (uncertain) {
            counts.push(`结果待核实 ${uncertain} 位`);
        }
        if (processed < entries.length) {
            counts.push(`未执行 ${entries.length - processed} 位`);
        }
        const state = interrupted ? '已中断' : processed < entries.length ? '已取消' : '完成';
        void vscode.window.showWarningMessage([`白名单批量添加${state}，${counts.join('，')}。`, ...details].join('\n'));
    }

    private async uploadImage(
        adminApi: AdminRestApi,
        message: Record<string, unknown>,
        panel: vscode.WebviewPanel,
        generation: number,
    ): Promise<boolean> {
        const selected = this.selectedImageFile ?? await this.chooseImageFile();
        if (!selected || !this.isActive(panel, generation)) {
            return false;
        }

        const input: UploadImageFileInput = {
            filePath: selected.fsPath,
            filename: selected.filename,
            registry: optionalText(message.registry),
            namespace: optionalText(message.namespace),
            auto_push: asBoolean(message.autoPush, true),
        };
        try {
            await adminApi.uploadImage(input);
        } catch (error) {
            logAdminError(this.logger, '管理员镜像上传失败', error, {
                endpoint: 'POST /admin/images/upload',
                phase: getUploadErrorPhase(error),
                filename: selected.filename,
                fileSize: await getUploadFileSize(selected.fsPath),
                autoPush: input.auto_push,
                registryConfigured: Boolean(input.registry),
                namespaceConfigured: Boolean(input.namespace),
                detail: formatRestClientError(error),
            });
            throw error;
        }
        if (!this.isActive(panel, generation)) {
            return false;
        }
        this.selectedImageFile = undefined;
        this.state.selectedImageFilename = undefined;
        return true;
    }

    private async selectImageFile(panel: vscode.WebviewPanel, generation: number, requestId?: string): Promise<void> {
        const selected = await this.chooseImageFile();
        if (!selected || !this.isActive(panel, generation)) {
            this.completeOperation(panel, generation, 'selectImageFile', requestId);
            return;
        }
        this.selectedImageFile = selected;
        this.state.selectedImageFilename = selected.filename;
        this.setPanelHtml(panel);
        await panel.webview.postMessage({ command: 'imageFileSelected', filename: selected.filename });
        this.completeOperation(panel, generation, 'selectImageFile', requestId);
    }

    private async chooseImageFile(): Promise<{ fsPath: string; filename: string } | undefined> {
        const selected = (await this.showOpenDialog({
            title: '请选择 TSCode Server Docker 镜像归档文件',
            openLabel: '选择',
            canSelectFiles: true,
            canSelectFolders: false,
            canSelectMany: false,
            filters: { '镜像归档文件': ['tar', 'tar.gz'] },
        }))?.[0];
        if (!selected?.fsPath) {
            return undefined;
        }

        const filename = path.basename(selected.fsPath);
        if (!/\.tar(?:\.gz)?$/i.test(filename)) {
            throw new AdminPanelInputValidationError('镜像归档文件必须是 .tar 或 .tar.gz 格式');
        }
        return { fsPath: selected.fsPath, filename };
    }

    private async deleteImage(
        adminApi: AdminRestApi,
        message: Record<string, unknown>,
        panel: vscode.WebviewPanel,
        generation: number,
    ): Promise<boolean> {
        const fullName = requireText(message.fullName, '镜像名称不能为空');
        const alsoRegistry = asBoolean(message.alsoRegistry, true);
        const confirmed = await confirmAction(
            `确定要删除镜像「${fullName}」吗？${alsoRegistry ? '并同时删除注册表 (镜像仓库) 中的镜像。' : '且仅删除本地镜像。'}`,
            '删除',
        );
        if (!confirmed) {
            return false;
        }
        if (!this.isActive(panel, generation)) {
            return false;
        }
        const request: ImageDeleteRequest = { full_name: fullName, also_registry: alsoRegistry };
        await adminApi.deleteImage(request);
        return true;
    }

    private async deleteOrphanContainers(
        adminApi: AdminRestApi,
        message: Record<string, unknown>,
        panel: vscode.WebviewPanel,
        generation: number,
    ): Promise<boolean> {
        const ids = optionalText(message.orphanContainerIds)
            ?.split(',')
            .map(value => value.trim())
            .filter(Boolean) ?? this.state.orphanContainerIds;
        if (!ids.length) {
            return false;
        }
        const confirmed = await confirmAction(`确定要删除全部 ${ids.length} 个孤儿容器吗？`, '删除');
        if (!confirmed) {
            return false;
        }
        if (!this.isActive(panel, generation)) {
            return false;
        }
        await adminApi.deleteOrphanContainers({ container_ids: ids });
        return true;
    }

    private async containerAction(
        adminApi: AdminRestApi,
        message: Record<string, unknown>,
        panel: vscode.WebviewPanel,
        generation: number,
    ): Promise<boolean> {
        const serviceId = requireText(message.serviceId, '服务 ID 不能为空');
        const action = requireOneOf(message.action, ['start', 'stop', 'restart', 'delete', 'permanent-delete', 'expiration', 'restore'] as const, '无效容器操作');
        const container = this.state.containers.find(item => item.service_id === serviceId);
        if (!this.isActive(panel, generation)) {
            return false;
        }
        if (action === 'restart' && container && !container.business_deleted && container.status.toLowerCase() === 'failed') {
            throw new Error(`服务 "${serviceId}" 处于失败状态，不能重启`);
        }
        const restoreExpiration = action === 'restore' ? toExpirationRequest(message) : undefined;

        if (action === 'delete' || action === 'permanent-delete') {
            const label = action === 'delete' ? '业务删除' : '永久删除';
            const confirmed = await confirmAction(`确定对服务「${serviceId}」执行${label}吗？`, label);
            if (!confirmed) {
                return false;
            }
            if (!this.isActive(panel, generation)) {
                return false;
            }
        }

        if (isContainerOperationAction(action)) {
            const operation = this.operationRegistry?.begin(serviceId, action, 'admin');
            if (this.operationRegistry && !operation) {
                throw new Error(`服务 "${serviceId}" 正在执行操作，请稍后重试`);
            }

            try {
                if (action === 'delete' || action === 'permanent-delete') {
                    this.initializationPoller?.cancel?.(serviceId);
                }
                await vscode.window.withProgress({
                    title: `正在${getContainerOperationName(action)} 云端沙箱 服务`,
                    location: vscode.ProgressLocation.Notification,
                    cancellable: false,
                }, async progress => {
                    progress.report({ message: `服务 ${serviceId}` });
                    await this.executeLifecycleAction(adminApi, serviceId, action, restoreExpiration);
                });

                if (operation) {
                    const reconciling = this.operationRegistry?.setPhase(serviceId, 'reconciling', operation.operationId);
                    if (reconciling) {
                        this.scheduleReconciliationTimeout(reconciling);
                        const confirmed = await this.reconcileContainerOperation(reconciling);
                        if (!confirmed) {
                            void vscode.window.showInformationMessage(
                                `云端沙箱 服务 "${serviceId}" 已提交${getContainerOperationName(action)}，正在确认状态`,
                            );
                        }
                    }
                }
                return true;
            } catch (error) {
                if (operation && isRequestTimeoutError(error)) {
                    const reconciling = this.operationRegistry?.setPhase(serviceId, 'reconciling', operation.operationId);
                    if (reconciling) {
                        this.scheduleReconciliationTimeout(reconciling);
                        void this.reconcileContainerOperation(reconciling);
                    }
                    if (this.panel) {
                        void vscode.window.showInformationMessage(
                            `云端沙箱 服务 "${serviceId}" 的${getContainerOperationName(action)}请求超时，正在进行重试...`,
                        );
                    }
                    return true;
                }
                if (operation) {
                    this.operationRegistry?.complete(serviceId, 'failed', operation.operationId);
                }
                throw error;
            }
        }

        switch (action) {
            case 'expiration': {
                const addedHours = requireNonNegativeInteger(message.expirationHours ?? message.expiration_hours, '增加有效期');
                if (!Number.isSafeInteger(addedHours)) {
                    throw new AdminPanelInputValidationError('增加有效期超出安全整数范围');
                }
                const currentHours = addedHours === 0 ? 0 : (await adminApi.getContainer(serviceId)).expiration_hours;
                if (!this.isActive(panel, generation)) {
                    return false;
                }
                const expirationRequest = toAddedExpirationRequest(addedHours, currentHours);
                await adminApi.setExpiration(serviceId, expirationRequest);
                return true;
            }
        }
    }

    private async connectContainer(serviceId: string, panel: vscode.WebviewPanel, generation: number): Promise<void> {
        const container = this.state.containers.find(item => item.service_id === serviceId);
        if (!container) {
            throw new Error(`服务 "${serviceId}" 不在当前管理员清单中`);
        }
        if (container.business_deleted || container.status.toLowerCase() === 'business_deleted') {
            throw new Error(`服务 "${serviceId}" 已业务删除，无法连接`);
        }
        if (isContainerConnectionProcessing(container.status) || this.operationRegistry?.has(serviceId)) {
            throw new Error(`服务 "${serviceId}" 正在处理中，暂时无法连接`);
        }
        if (!container.endpoint?.trim()) {
            throw new Error(`服务 "${serviceId}" 尚无可用 endpoint，无法连接`);
        }
        const endpoint = parseContainerEndpoint(container.endpoint, { allowDebugProxy: this.getSettings().debug });
        if (!endpoint) {
            throw new InvalidContainerEndpointError(serviceId, container.endpoint);
        }
        if (!this.onConnect) {
            throw new Error('当前环境没有可用的连接处理器');
        }

        const document = await this.containerConfig.read();
        if (!this.isActive(panel, generation)) {
            return;
        }
        if (this.operationRegistry?.has(serviceId)) {
            throw new Error(`服务 "${serviceId}" 正在处理中，暂时无法连接`);
        }

        const entries = this.containerConfig.list(document.config);
        const existing = entries.find(entry => entry.serviceId === serviceId);
        const usedHosts = new Set(entries
            .filter(entry => entry.serviceId !== serviceId)
            .map(entry => entry.host.trim())
            .filter(Boolean));
        const existingHost = existing?.host.trim();
        const baseName = getContainerHostName(container.gitee_user, container.gitee_repository);
        const host = existingHost && !Array.from(usedHosts).some(value => value.toLocaleLowerCase() === existingHost.toLocaleLowerCase())
            ? existingHost
            : getUniqueHostName(baseName, usedHosts);
        const name = getContainerNameForHost(baseName, host, existing?.name?.trim() || host);
        const settings = this.getSettings();
        this.containerConfig.upsertContainer(document.config, {
            serviceId,
            host,
            name,
            hostName: endpoint.host,
            port: endpoint.port,
        }, {
            skipKnownHostsCheck: settings.skipKnownHostsCheck,
            userName: settings.userName,
        });
        await this.containerConfig.write(document);
        if (!this.isActive(panel, generation) || this.operationRegistry?.has(serviceId)) {
            return;
        }

        await this.onConnect(host, container.gitee_repository.trim() || undefined);
    }

    private async executeLifecycleAction(
        adminApi: AdminRestApi,
        serviceId: string,
        action: ContainerOperationAction,
        restoreExpiration?: ExpirationRequest,
    ): Promise<void> {
        switch (action) {
            case 'start':
                await adminApi.startContainer(serviceId);
                return;
            case 'stop':
                await adminApi.stopContainer(serviceId);
                return;
            case 'restart':
                await adminApi.restartContainer(serviceId);
                return;
            case 'delete':
                await adminApi.deleteContainer(serviceId);
                return;
            case 'permanent-delete':
                await adminApi.permanentDeleteContainer(serviceId);
                return;
            case 'restore':
                if (!restoreExpiration) {
                    throw new Error('恢复操作缺少有效期');
                }
                await adminApi.restoreContainer(serviceId, restoreExpiration);
                return;
        }
    }

    private async selectTab(
        panel: vscode.WebviewPanel,
        generation: number,
        value: unknown,
        checkedAdminApi?: AdminRestApi,
        dataPivotSelection?: unknown,
    ): Promise<void> {
        if (!isAdminTab(value)) {
            return;
        }
        const previousTab = this.state.activeTab;
        if (previousTab === value) {
            return;
        }
        if (previousTab === 'volume' && value !== 'volume') {
            this.volumeRequestGeneration++;
            this.volumeTargetPath = undefined;
            this.disposeVolumeSession();
            this.state.volume = { status: 'idle' };
        }
        if (previousTab === 'dataPivot' && value !== 'dataPivot') {
            this.historyCalculationGeneration++;
        }
        if (previousTab === 'waitingQueue') {
            this.waitingQueueRequestGeneration++;
            this.state.waitingQueue = { status: 'idle', items: [] };
        }
        if (value === 'volume') {
            this.clearRefreshTimer();
        }
        this.state.activeTab = value;
        this.state.search = '';
        let invalidDataPivotSelection = false;
        if (value === 'dataPivot') {
            const requestedSelection = dataPivotSelection ?? this.state.dataPivot?.selection;
            invalidDataPivotSelection = requestedSelection !== undefined && !isValidDataPivotSelection(requestedSelection);
            const selection = !invalidDataPivotSelection
                ? normalizeDataPivotSelection(requestedSelection)
                : this.state.dataPivot?.selection ?? getDefaultDataPivotSelection();
            this.state.dataPivot = {
                ...this.state.dataPivot,
                status: invalidDataPivotSelection ? 'error' : this.state.dataPivot?.status ?? 'idle',
                error: invalidDataPivotSelection ? '数据透视选项无效，请重新选择时间范围和粒度。' : undefined,
                errorKind: invalidDataPivotSelection ? 'selection' : undefined,
                selection,
                intervalOptions: getDataPivotIntervalOptions(selection.rangeStart, selection.rangeEnd),
            };
        }
        if (!this.isActive(panel, generation) || this.state.status !== 'ready') {
            return;
        }
        this.setPanelHtml(panel);
        if (previousTab === 'volume' && value !== 'volume') {
            this.startRefreshTimer(panel, generation);
        }
        if (value === 'volume' && previousTab !== 'volume') {
            await this.loadVolumeStatus(panel, generation, checkedAdminApi);
        }
        if (value === 'dataPivot' && previousTab !== 'dataPivot' && !invalidDataPivotSelection) {
            void this.loadDataPivot(panel, generation, this.state.dataPivot?.selection, checkedAdminApi);
        }
        if (value === 'maintenance' && previousTab !== 'maintenance') {
            void this.loadMaintenance(panel, generation, checkedAdminApi);
        }
        if (value === 'waitingQueue' && previousTab !== 'waitingQueue') {
            void this.loadWaitingQueue(panel, generation, checkedAdminApi);
        }
    }

    private async loadWaitingQueue(
        panel: vscode.WebviewPanel,
        generation: number,
        checkedAdminApi?: AdminRestApi,
    ): Promise<void> {
        const active = () => this.isActive(panel, generation) && this.state.status === 'ready' && this.state.activeTab === 'waitingQueue';
        if (!active()) {
            return;
        }
        const requestGeneration = ++this.waitingQueueRequestGeneration;
        const isCurrent = () => active() && requestGeneration === this.waitingQueueRequestGeneration;
        const current = this.state.waitingQueue;
        if (current?.status === 'error' && !current.items.length) {
            this.state.waitingQueue = { status: 'loading', items: [] };
            this.postAdminUpdate(panel, generation);
        }
        try {
            const adminApi = checkedAdminApi ?? await this.authorize(panel, generation, false);
            if (!isCurrent()) {
                return;
            }
            if (!adminApi) {
                throw new AdminAccessDeniedError('管理员访问校验失败，无法读取排队队列');
            }
            const items = await adminApi.listWaitingQueue();
            if (!isCurrent()) {
                return;
            }
            if (!Array.isArray(items) || !items.every(isWaitingQueueAdminItem)) {
                throw new Error('排队队列响应格式无效');
            }
            if (current?.status === 'ready' && JSON.stringify(current.items) === JSON.stringify(items)) {
                return;
            }
            this.state.waitingQueue = { status: 'ready', items };
        } catch (error) {
            if (!isCurrent()) {
                return;
            }
            this.state.waitingQueue = { status: 'error', items: current?.items ?? [], error: getErrorMessage(error) };
        }
        this.postAdminUpdate(panel, generation);
    }

    private async loadMaintenance(
        panel: vscode.WebviewPanel,
        generation: number,
        checkedAdminApi?: AdminRestApi,
        retry = false,
    ): Promise<void> {
        if (!this.isActive(panel, generation) || this.state.status !== 'ready' || this.state.activeTab !== 'maintenance') {
            return;
        }
        if (this.maintenanceRequestInFlight) {
            if (retry) {
                this.maintenanceRefreshRequested = true;
            }
            return;
        }
        if (this.state.maintenance?.status === 'ready' && !retry) {
            return;
        }
        const requestGeneration = ++this.maintenanceRequestGeneration;
        this.maintenanceRequestInFlight = true;
        const current = this.state.maintenance;
        const hasLoadedRules = current?.status === 'ready';
        let shouldPostUpdate = false;
        if (!hasLoadedRules && current?.status !== 'loading') {
            this.state.maintenance = { status: 'loading', rules: current?.rules ?? [] };
            shouldPostUpdate = true;
            this.postAdminUpdate(panel, generation);
        }
        try {
            const adminApi = checkedAdminApi ?? await this.authorize(panel, generation, false);
            if (!adminApi) {
                throw new AdminAccessDeniedError('管理员访问校验失败，无法读取维护规则');
            }
            const rules = await adminApi.listMaintenance();
            if (!this.isActive(panel, generation) || requestGeneration !== this.maintenanceRequestGeneration) {
                return;
            }
            if (!Array.isArray(rules)) {
                throw new Error('维护规则列表响应格式无效');
            }
            if (!hasLoadedRules || current?.error || JSON.stringify(current?.rules) !== JSON.stringify(rules)) {
                this.state.maintenance = { status: 'ready', rules };
                shouldPostUpdate = true;
            }
        } catch (error) {
            if (this.isActive(panel, generation) && requestGeneration === this.maintenanceRequestGeneration) {
                const isAnnouncement = showMaintenanceAnnouncement(error, { modal: false });
                if (isAnnouncement && hasLoadedRules) {
                    return;
                }
                const message = getErrorMessage(error);
                if (!hasLoadedRules || current?.error !== message) {
                    this.state.maintenance = {
                        status: hasLoadedRules ? 'ready' : 'error',
                        rules: current?.rules ?? [],
                        error: message,
                    };
                    shouldPostUpdate = true;
                }
            }
        } finally {
            if (requestGeneration === this.maintenanceRequestGeneration) {
                this.maintenanceRequestInFlight = false;
            }
            if (this.isActive(panel, generation) && this.state.activeTab === 'maintenance') {
                if (shouldPostUpdate) {
                    this.postAdminUpdate(panel, generation);
                }
                if (requestGeneration === this.maintenanceRequestGeneration && this.maintenanceRefreshRequested) {
                    this.maintenanceRefreshRequested = false;
                    void this.loadMaintenance(panel, generation, checkedAdminApi, true);
                }
            }
        }
    }

    private async updateDataPivotSelection(panel: vscode.WebviewPanel, generation: number, value: unknown): Promise<void> {
        if (!this.isActive(panel, generation) || this.state.status !== 'ready' || this.state.activeTab !== 'dataPivot') {
            return;
        }
        const adminApi = await this.authorize(panel, generation, false);
        if (!this.isActive(panel, generation) || this.state.status !== 'ready' || this.state.activeTab !== 'dataPivot') {
            return;
        }
        if (!adminApi) {
            this.historyRecords = undefined;
            this.setDataPivotRequestError(panel, generation, new AdminAccessDeniedError('管理员访问校验失败，无法读取历史数据'));
            return;
        }
        if (!isValidDataPivotSelection(value)) {
            const current = this.state.dataPivot ?? createInitialDataPivotState();
            this.historyCalculationGeneration++;
            this.state.dataPivot = {
                ...current,
                status: 'error',
                errorKind: 'selection',
                error: '数据透视选项无效，请重新选择时间范围和粒度。',
            };
            this.postAdminUpdate(panel, generation);
            return;
        }
        const selection = normalizeDataPivotSelection(value, Date.now());
        this.state.dataPivot = {
            ...this.state.dataPivot,
            status: this.state.dataPivot?.status ?? 'idle',
            selection,
            intervalOptions: getDataPivotIntervalOptions(selection.rangeStart, selection.rangeEnd),
        };
        if (this.historyRecords) {
            void this.reaggregateHistory(panel, generation);
        } else if (this.state.dataPivot.errorKind === 'selection') {
            void this.loadDataPivot(panel, generation, selection, adminApi);
        } else if (this.state.dataPivot.status !== 'loading') {
            this.postAdminUpdate(panel, generation);
        }
    }

    private async loadDataPivot(
        panel: vscode.WebviewPanel,
        generation: number,
        selectionValue?: DataPivotSelection,
        checkedAdminApi?: AdminRestApi,
        force = false,
    ): Promise<void> {
        if (!this.isActive(panel, generation) || this.state.status !== 'ready' || !force && this.state.activeTab !== 'dataPivot') {
            return;
        }
        if (selectionValue) {
            const selection = normalizeDataPivotSelection(selectionValue);
            this.state.dataPivot = {
                ...this.state.dataPivot,
                status: this.state.dataPivot?.status ?? 'idle',
                selection,
                intervalOptions: getDataPivotIntervalOptions(selection.rangeStart, selection.rangeEnd),
            };
        }
        const requestGeneration = force ? ++this.historyRequestGeneration : this.historyRequestGeneration;
        let startedRequest = false;
        try {
            const adminApi = checkedAdminApi ?? await this.authorize(panel, generation, false);
            if (!this.isDataPivotRequestActive(panel, generation, requestGeneration)) {
                return;
            }
            if (!adminApi) {
                this.historyRecords = undefined;
                throw new AdminAccessDeniedError('管理员访问校验失败，无法读取历史数据');
            }
            if (this.historyRecords && !force) {
                await this.reaggregateHistory(panel, generation);
                return;
            }
            if (this.historyRequestInFlight && !force) {
                return;
            }
            this.historyRequestInFlight = true;
            startedRequest = true;
            this.historyCalculationGeneration++;
            const currentPivot = this.state.dataPivot ?? createInitialDataPivotState();
            this.state.dataPivot = {
                ...currentPivot,
                status: 'loading',
                error: undefined,
                errorKind: undefined,
            };
            if (this.state.activeTab === 'dataPivot') {
                this.postAdminUpdate(panel, generation);
            }
            const history = await adminApi.getHistoryData();
            if (!this.isDataPivotRequestActive(panel, generation, requestGeneration)) {
                return;
            }
            this.historyRecords = history;
            await this.reaggregateHistory(panel, generation);
        } catch (error) {
            if (!this.isDataPivotRequestActive(panel, generation, requestGeneration)) {
                return;
            }
            this.setDataPivotRequestError(panel, generation, error);
            logAdminError(this.logger, '历史数据加载失败', error, { error });
        } finally {
            if (startedRequest && this.historyRequestGeneration === requestGeneration) {
                this.historyRequestInFlight = false;
            }
        }
    }

    private setDataPivotRequestError(panel: vscode.WebviewPanel, generation: number, error: unknown): void {
        if (error instanceof AdminAccessDeniedError || error instanceof RestClientError && (error.statusCode === 401 || error.statusCode === 403)) {
            this.historyRecords = undefined;
            this.historyRequestGeneration++;
            this.historyRequestInFlight = false;
        }
        const current = this.state.dataPivot ?? createInitialDataPivotState();
        this.historyCalculationGeneration++;
        this.state.dataPivot = {
            ...current,
            status: 'error',
            errorKind: 'request',
            aggregate: undefined,
            error: getDataPivotErrorMessage(error),
        };
        if (this.state.activeTab === 'dataPivot') {
            this.postAdminUpdate(panel, generation);
        }
    }

    private async reaggregateHistory(panel: vscode.WebviewPanel, generation: number): Promise<void> {
        const history = this.historyRecords;
        if (!history || !this.isActive(panel, generation) || this.state.status !== 'ready') {
            return;
        }
        const calculationGeneration = ++this.historyCalculationGeneration;
        const pivot = this.state.dataPivot;
        if (!pivot) {
            return;
        }
        this.state.dataPivot = {
            ...pivot,
            status: 'loading',
            error: undefined,
            errorKind: undefined,
        };
        await new Promise<void>(resolve => setTimeout(resolve, 0));
        if (!this.isDataPivotCalculationActive(panel, generation, calculationGeneration)) {
            return;
        }
        try {
            const current = this.state.dataPivot;
            if (!current) {
                return;
            }
            const aggregate = aggregateHistory(history, current.selection);
            this.state.dataPivot = {
                ...current,
                status: 'ready',
                intervalOptions: getDataPivotIntervalOptions(current.selection.rangeStart, current.selection.rangeEnd),
                aggregate,
                error: undefined,
                errorKind: undefined,
            };
            if (this.state.activeTab === 'dataPivot') {
                this.postAdminUpdate(panel, generation);
            }
        } catch (error) {
            if (!this.isDataPivotCalculationActive(panel, generation, calculationGeneration)) {
                return;
            }
            const current = this.state.dataPivot;
            if (!current) {
                return;
            }
            this.state.dataPivot = {
                ...current,
                status: 'error',
                intervalOptions: getDataPivotIntervalOptions(current.selection.rangeStart, current.selection.rangeEnd),
                errorKind: 'selection',
                error: getDataPivotErrorMessage(error),
            };
            if (this.state.activeTab === 'dataPivot') {
                this.postAdminUpdate(panel, generation);
            }
        }
    }

    private isDataPivotRequestActive(panel: vscode.WebviewPanel, generation: number, requestGeneration: number): boolean {
        return this.isActive(panel, generation)
            && this.state.status === 'ready'
            && this.historyRequestGeneration === requestGeneration;
    }

    private isDataPivotCalculationActive(panel: vscode.WebviewPanel, generation: number, calculationGeneration: number): boolean {
        return this.isActive(panel, generation)
            && this.state.status === 'ready'
            && this.historyCalculationGeneration === calculationGeneration;
    }

    private async openContainerVolume(
        panel: vscode.WebviewPanel,
        generation: number,
        adminApi: AdminRestApi,
        userIdValue: unknown,
        serviceIdValue: unknown,
    ): Promise<void> {
        const userId = requireText(userIdValue, '用户 ID 不能为空');
        const serviceId = requireText(serviceIdValue, '服务 ID 不能为空');
        if (this.state.status !== 'ready' || !this.state.containers.some(container =>
            container.user_id === userId && container.service_id === serviceId)) {
            throw new AdminPanelInputValidationError('未找到对应的管理员容器记录，无法打开 PVC 目录');
        }

        const targetPath = `/${userId}/${serviceId}`;
        try {
            buildFileBrowserDirectoryRoute(targetPath);
        } catch {
            throw new AdminPanelInputValidationError('管理员容器标识无效，无法打开 PVC 目录');
        }

        this.volumeTargetPath = targetPath;
        if (this.state.activeTab === 'volume') {
            this.volumeRequestGeneration++;
            this.disposeVolumeSession();
            this.state.volume = { status: 'idle' };
            await this.loadVolumeStatus(panel, generation, adminApi);
            return;
        }
        await this.selectTab(panel, generation, 'volume', adminApi);
    }

    private async loadVolumeStatus(panel: vscode.WebviewPanel, generation: number, checkedAdminApi?: AdminRestApi): Promise<void> {
        if (!this.isActive(panel, generation) || this.state.status !== 'ready' || this.state.activeTab !== 'volume') {
            return;
        }
        const requestGeneration = ++this.volumeRequestGeneration;
        this.disposeVolumeSession();
        this.state.volume = { status: 'loading' };
        this.setPanelHtml(panel);

        try {
            const adminApi = checkedAdminApi ?? await this.authorize(panel, generation);
            if (!adminApi || !this.isVolumeRequestActive(panel, generation, requestGeneration)) {
                return;
            }
            const response = normalizeVolumeStatusForPanel(await adminApi.getVolumeStatus());
            const prepared = await prepareVolumeState(
                response,
                this.fileBrowserBridge,
                `${generation}:${requestGeneration}`,
                this.volumeTargetPath,
            );
            if (!this.isVolumeRequestActive(panel, generation, requestGeneration)) {
                prepared.session?.dispose();
                return;
            }
            this.volumeSession = prepared.session;
            this.state.volume = prepared.state;
            this.setPanelHtml(panel);
        } catch (error) {
            if (!this.isVolumeRequestActive(panel, generation, requestGeneration)) {
                return;
            }
            this.state.volume = {
                status: 'error',
                error: getVolumeErrorMessage(error),
            };
            this.logVolumeError(error);
            this.setPanelHtml(panel);
        }
    }

    private handleVolumeFrameError(panel: vscode.WebviewPanel, generation: number): void {
        if (!this.isActive(panel, generation) || this.state.status !== 'ready' || this.state.activeTab !== 'volume') {
            return;
        }
        this.volumeRequestGeneration++;
        this.disposeVolumeSession();
        this.state.volume = {
            status: 'error',
            error: 'FileBrowser Quantum 页面无法加载，请检查地址、网络连接和 iframe 嵌入策略。',
        };
        this.setPanelHtml(panel);
    }

    private async openVolumeBrowser(panel: vscode.WebviewPanel, generation: number): Promise<void> {
        if (!this.isActive(panel, generation) || this.state.status !== 'ready' || this.state.activeTab !== 'volume') {
            return;
        }
        const volume = this.state.volume;
        if (!volume || volume.status !== 'external' || !volume.externalUrl) {
            return;
        }
        try {
            const url = this.volumeTargetPath
                ? buildFileBrowserDirectoryUrl(volume.externalUrl, this.volumeTargetPath)
                : validateFileBrowserUrl(volume.externalUrl);
            const opened = await vscode.env.openExternal(vscode.Uri.parse(url));
            if (!opened && this.isActive(panel, generation)) {
                void vscode.window.showErrorMessage('无法打开 FileBrowser Quantum 浏览器页面。');
            }
        } catch {
            if (this.isActive(panel, generation)) {
                void vscode.window.showErrorMessage('无法打开 FileBrowser Quantum 浏览器页面。');
            }
        }
    }

    private async openK8sDashboard(panel: vscode.WebviewPanel, generation: number): Promise<void> {
        if (!this.isActive(panel, generation)) {
            return;
        }
        const url = Buffer.from(K8S_DASHBOARD_URL_BASE64, 'base64').toString('utf8');
        try {
            await vscode.commands.executeCommand('simpleBrowser.show', url);
        } catch {
            if (this.isActive(panel, generation)) {
                void vscode.window.showErrorMessage('无法打开 K8S 集群资源情况页面。');
            }
        }
    }

    private async openContainerArtifacts(panel: vscode.WebviewPanel, generation: number, serviceId: string): Promise<void> {
        if (!this.isActive(panel, generation)) {
            return;
        }
        const fileShareUrl = this.state.containers.find(container => container.service_id === serviceId)?.file_share_url?.trim();
        if (!fileShareUrl) {
            void vscode.window.showErrorMessage('该云端沙箱没有可用的产物共享链接。');
            return;
        }

        let url: URL;
        try {
            url = new URL(fileShareUrl);
        } catch {
            void vscode.window.showErrorMessage('产物共享链接无效，无法打开。');
            return;
        }
        if ((url.protocol !== 'http:' && url.protocol !== 'https:') || !url.hostname) {
            void vscode.window.showErrorMessage('产物共享链接无效，无法打开。');
            return;
        }

        try {
            await vscode.commands.executeCommand('simpleBrowser.show', url.toString());
        } catch {
            if (this.isActive(panel, generation)) {
                void vscode.window.showErrorMessage('无法打开产物共享链接。');
            }
        }
    }

    private isVolumeRequestActive(panel: vscode.WebviewPanel, generation: number, requestGeneration: number): boolean {
        return this.isActive(panel, generation)
            && this.state.status === 'ready'
            && this.state.activeTab === 'volume'
            && this.volumeRequestGeneration === requestGeneration;
    }

    private disposeVolumeSession(): void {
        const session = this.volumeSession;
        this.volumeSession = undefined;
        session?.dispose();
    }

    private logVolumeError(error: unknown): void {
        const metadata = error instanceof RestClientError
            ? { kind: error.kind, code: error.code, statusCode: error.statusCode }
            : { kind: 'volume_configuration_or_filebrowser_error' };
        this.logger?.error('管理员面板卷状态加载失败', metadata);
    }

    private updateSearch(value: unknown): void {
        if (typeof value !== 'string') {
            return;
        }
        this.state.search = value;
        if (this.panel && this.state.status === 'ready') {
            this.setPanelHtml(this.panel);
        }
    }

    private completeOperation(
        panel: vscode.WebviewPanel,
        generation: number,
        action: string,
        requestId?: string,
        succeeded?: boolean,
        details?: Record<string, unknown>,
    ): void {
        if (!this.isActive(panel, generation)) {
            return;
        }
        const completion = {
            command: 'operationComplete',
            action,
            ...(succeeded === undefined ? {} : { succeeded }),
            ...(requestId ? { requestId } : {}),
            ...details,
        };
        if (action === 'openContainerVolume' && succeeded !== undefined && !this.webviewReady) {
            this.pendingVolumeOperationComplete = { action, requestId, succeeded };
            return;
        }
        void panel.webview.postMessage(completion).then(delivered => {
            if (action === 'openContainerVolume' && !delivered && this.isActive(panel, generation)) {
                this.pendingVolumeOperationComplete = { action, requestId, succeeded: succeeded === true };
            }
        }, () => {
            if (action === 'openContainerVolume' && this.isActive(panel, generation)) {
                this.pendingVolumeOperationComplete = { action, requestId, succeeded: succeeded === true };
            }
        });
    }

    private flushPendingVolumeOperationComplete(panel: vscode.WebviewPanel, generation: number): void {
        const completion = this.pendingVolumeOperationComplete;
        if (!completion || !this.isActive(panel, generation) || !this.webviewReady) {
            return;
        }
        this.pendingVolumeOperationComplete = undefined;
        this.completeOperation(panel, generation, completion.action, completion.requestId, completion.succeeded);
    }

    private handleContainerOperationEvent(event: ContainerOperationEvent): void {
        const panel = this.panel;
        if (event.type === 'completed') {
            this.clearReconciliationTimer(event.operation.serviceId, event.operation.operationId);
            if (panel && event.operation.source === 'admin' && event.outcome === 'succeeded') {
                void vscode.window.showInformationMessage(
                    `云端沙箱 服务 "${event.operation.serviceId}" 已${getContainerOperationName(event.operation.action)}`,
                );
            }
            if (panel && event.operation.source === 'admin' && event.outcome === 'failed' && event.operation.phase === 'reconciling') {
                void vscode.window.showWarningMessage(
                    `云端沙箱 服务 "${event.operation.serviceId}" 的${getContainerOperationName(event.operation.action)}结果暂时无法确认，请刷新后再试`,
                );
            }
            if (panel && this.state.status === 'ready' && this.state.activeTab !== 'volume') {
                void this.refresh(panel, this.generation, false, true);
            }
            return;
        }
        if (panel && this.state.status === 'ready' && this.state.activeTab !== 'volume') {
            this.postAdminUpdate(panel, this.generation);
        }
    }

    private getRenderedState(): AdminPanelState {
        if (!this.operationRegistry) {
            return this.state;
        }
        const processingServiceIds = this.operationRegistry.list().map(operation => operation.serviceId);
        return {
            ...this.state,
            processingServiceIds,
            containers: this.state.containers.map(container => {
                const operation = this.operationRegistry?.get(container.service_id);
                if (!operation || container.business_deleted && operation.action !== 'restore') {
                    return container;
                }
                return {
                    ...container,
                    ...(operation.action === 'restore' ? { business_deleted: false, deleted_at: null } : {}),
                    status: getContainerOperationStatus(operation.action),
                };
            }),
        };
    }

    private async reconcileContainerOperation(operation: ContainerOperationState): Promise<boolean> {
        if (!this.operationRegistry) {
            return true;
        }
        if (!this.onContainerOperation) {
            this.operationRegistry.complete(operation.serviceId, 'succeeded', operation.operationId);
            return true;
        }
        if (!this.operationRegistry.isCurrent(operation)) {
            return true;
        }
        try {
            const confirmed = await this.onContainerOperation(operation);
            if (confirmed && this.operationRegistry.isCurrent(operation)) {
                this.operationRegistry.complete(operation.serviceId, 'succeeded', operation.operationId);
                return true;
            }
        } catch (error) {
            console.error('管理员面板操作状态确认失败', error);
            // The regular ContainerSync timer will retry reconciliation.
        }
        return false;
    }

    private scheduleReconciliationTimeout(operation: ContainerOperationState): void {
        this.clearReconciliationTimer(operation.serviceId);
        const timer = setTimeout(() => {
            const entry = this.reconciliationTimers.get(operation.serviceId);
            if (!entry || entry.operationId !== operation.operationId) {
                return;
            }
            this.reconciliationTimers.delete(operation.serviceId);
            const current = this.operationRegistry?.get(operation.serviceId);
            if (!current || current.operationId !== operation.operationId || current.phase !== 'reconciling' || current.action !== operation.action) {
                return;
            }
            this.operationRegistry?.complete(operation.serviceId, 'failed', operation.operationId);
        }, OPERATION_RECONCILIATION_TIMEOUT_MS);
        this.reconciliationTimers.set(operation.serviceId, { operationId: operation.operationId, timer });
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

    private showPageError(error: unknown): void {
        this.state.status = error instanceof AdminAccessDeniedError ? 'forbidden' : 'error';
        this.state.error = getErrorMessage(error);
        if (this.panel) {
            this.setPanelHtml(this.panel);
        }
    }

    private setPanelHtml(panel: vscode.WebviewPanel): void {
        if (!this.panel || this.panel !== panel || this.disposed || this.logOpen || this.selectOpen) {
            return;
        }
        this.webviewReady = false;
        this.pendingAdminUpdate = false;
        this.webviewRevision++;
        const rendered = this.getRenderedState();
        panel.webview.html = renderAdminPage(rendered, createNonce(), panel.webview.cspSource);
        this.renderedAdminState = { ...rendered };
    }

    private setLogOpen(panel: vscode.WebviewPanel, generation: number, open: boolean): void {
        if (!this.isActive(panel, generation) || this.logOpen === open) {
            return;
        }
        this.logOpen = open;
        if (open) {
            this.clearRefreshTimer();
        } else {
            this.startRefreshTimer(panel, generation);
            this.flushPendingAdminUpdate(panel, generation);
        }
    }

    private setSelectOpen(panel: vscode.WebviewPanel, generation: number, open: boolean): void {
        if (!this.isActive(panel, generation) || this.selectOpen === open) {
            return;
        }
        this.selectOpen = open;
        if (open) {
            this.clearRefreshTimer();
        } else {
            this.startRefreshTimer(panel, generation);
            this.flushPendingAdminUpdate(panel, generation);
        }
    }

    private startRefreshTimer(panel: vscode.WebviewPanel, generation: number): void {
        this.clearRefreshTimer();
        if (this.logOpen || this.selectOpen || this.state.activeTab === 'volume') {
            return;
        }
        this.scheduleRefreshTimer(panel, generation);
    }

    private scheduleRefreshTimer(panel: vscode.WebviewPanel, generation: number): void {
        if (!this.isActive(panel, generation) || this.logOpen || this.selectOpen || this.state.activeTab === 'volume') {
            return;
        }
        let intervalSeconds: number;
        try {
            intervalSeconds = this.getSettings().statusSyncInterval;
        } catch (error) {
            console.error('读取管理员页面刷新设置失败', error);
            return;
        }
        if (!Number.isFinite(intervalSeconds) || intervalSeconds <= 0) {
            return;
        }
        this.refreshTimer = setTimeout(() => {
            this.refreshTimer = undefined;
            if (!this.isActive(panel, generation)) {
                return;
            }
            if (this.logOpen || this.selectOpen || this.state.activeTab === 'volume' || this.whitelistImport || this.isOperationInFlight(generation)) {
                this.scheduleRefreshTimer(panel, generation);
                return;
            }
            void this.refresh(panel, generation, false)
                .finally(() => this.scheduleRefreshTimer(panel, generation));
        }, intervalSeconds * 1000);
    }

    private clearRefreshTimer(): void {
        if (!this.refreshTimer) {
            return;
        }
        clearTimeout(this.refreshTimer);
        this.refreshTimer = undefined;
    }

    private isActive(panel: vscode.WebviewPanel, generation: number): boolean {
        return !this.disposed && this.panel === panel && this.generation === generation;
    }

    private isOperationInFlight(generation: number): boolean {
        return this.operationInFlight && this.operationGeneration === generation;
    }

    private handlePanelDisposed(panel: vscode.WebviewPanel, generation: number): void {
        if (this.panel !== panel || this.generation !== generation) {
            return;
        }
        this.panel = undefined;
        this.volumeTargetPath = undefined;
        this.selectedImageFile = undefined;
        this.logOpen = false;
        this.selectOpen = false;
        this.operationInFlight = false;
        this.operationGeneration = undefined;
        this.webviewReady = false;
        this.pendingAdminUpdate = false;
        this.pendingVolumeOperationComplete = undefined;
        this.renderedAdminState = undefined;
        this.activeRequestIds.clear();
        this.deferredRequestIds.clear();
        this.abortInitializations();
        this.messageQueue = Promise.resolve();
        this.generation++;
        this.clearRefreshTimer();
        this.refreshPromise = undefined;
        this.loadPromise = undefined;
        this.volumeRequestGeneration++;
        this.historyRequestGeneration++;
        this.historyCalculationGeneration++;
        this.historyRequestInFlight = false;
        this.historyRecords = undefined;
        this.disposeVolumeSession();
        this.disposePanelResources();
    }

    private disposePanelResources(): void {
        this.whitelistImport?.controller.abort();
        this.whitelistImport = undefined;
        const subscriptions = this.panelDisposables;
        this.panelDisposables = [];
        for (const subscription of subscriptions) {
            subscription.dispose();
        }
    }

    private abortInitializations(): void {
        for (const controller of this.initializationControllers) {
            controller.abort();
        }
        this.initializationControllers.clear();
    }
}

const ADMIN_ACTIONS = new Set([
    'uploadImage',
    'pushImage',
    'setDefaultImage',
    'unsetDefaultImage',
    'deleteImage',
    'createContainer',
    'setLimit',
    'setRenewSettings',
    'toggleFailedContainerDeletion',
    'deleteOrphanContainers',
    'getContainerLog',
    'copyContainerValue',
    'openContainerArtifacts',
    'openContainerVolume',
    'containerAction',
    'connectContainer',
    'addWhitelistUser',
    'batchAddWhitelistUsers',
    'setWhitelistUserLimit',
    'deleteWhitelistUser',
    'addAdminUser',
    'deleteAdminUser',
    'deleteWaitingQueueItem',
    'createMaintenance',
    'updateMaintenance',
    'toggleMaintenance',
    'deleteMaintenance',
]);

class AdminAccessDeniedError extends Error {
}

function createInitialState(): AdminPanelState {
    return {
        status: 'loading',
        activeTab: 'images',
        search: '',
        images: [],
        defaultImages: ADMIN_DEFAULT_IMAGE_GROUPS.map(entry => ({ type: entry.type, fullName: null })),
        containers: [],
        orphanContainerIds: [],
        renewSettings: { status: 'loading' },
        whitelistUsers: [],
        adminUsers: [],
        volume: { status: 'idle' },
        dataPivot: createInitialDataPivotState(),
        maintenance: { status: 'idle', rules: [] },
        waitingQueue: { status: 'idle', items: [] },
    };
}

function createInitialDataPivotState(): AdminDataPivotState {
    const selection = getDefaultDataPivotSelection();
    return {
        status: 'idle',
        selection,
        intervalOptions: getDataPivotIntervalOptions(selection.rangeStart, selection.rangeEnd),
    };
}

async function loadAdminData(adminApi: AdminRestApi, logger?: PanelLogger): Promise<AdminData> {
    const request = async <T>(label: string, operation: () => Promise<T>): Promise<T> => {
        const startedAt = Date.now();
        try {
            return await operation();
        } catch (error) {
            logAdminError(logger, `管理员面板数据加载失败：${label}`, error, { elapsedMs: Date.now() - startedAt, error });
            throw error;
        }
    };

    const renewSettingsRequest = request('自动续期配置', () => adminApi.getRenewSettings()).then(
        settings => ({ status: 'ready' as const, ...settings }),
        error => ({ status: 'error' as const, error: getRenewSettingsErrorMessage(error) }),
    );
    const limitRequest = request('容器数量限制', () => adminApi.getContainerLimit()).then(
        limit => isValidContainerLimitResponse(limit) ? limit : undefined,
        () => undefined,
    );
    const [images, defaultImages, containers, orphanContainers, stats, limit, renewSettings, whitelistUsers, adminUsers] = await Promise.all([
        request('镜像列表', () => adminApi.listImages()),
        request('默认镜像', () => loadDefaultImages(adminApi)),
        request('容器列表', () => adminApi.listContainers()),
        request('孤儿容器列表', () => adminApi.listOrphanContainers()),
        request('服务状态', () => adminApi.getState()),
        limitRequest,
        renewSettingsRequest,
        request('白名单用户列表', () => adminApi.listWhitelistUsers()),
        request('管理员用户列表', () => adminApi.listAdminUsers()),
    ]);
    return {
        images: images.images,
        defaultImages,
        containers: containers.containers,
        orphanContainerIds: orphanContainers.container_ids,
        stats,
        limit,
        renewSettings,
        whitelistUsers,
        adminUsers: adminUsers.user_ids,
    };
}

async function loadDefaultImages(adminApi: AdminRestApi): Promise<AdminDefaultImage[]> {
    const pairs = await Promise.all(ADMIN_DEFAULT_IMAGE_GROUPS.map(async entry => {
        const response = await adminApi.getDefaultImage(entry.type);
        return {
            type: typeof response.type === 'string' && response.type.trim() ? response.type.trim() : entry.type,
            fullName: response.full_name ?? null,
        };
    }));
    return pairs;
}

interface PreparedVolumeState {
    state: AdminVolumeState;
    session?: FileBrowserBridgeSession;
}

async function prepareVolumeState(
    response: VolumeStatusResponse,
    bridge: FileBrowserBridgeFactory,
    context: string,
    initialPath?: string,
): Promise<PreparedVolumeState> {
    const normalized = normalizeVolumeStatusForPanel(response);
    if (!normalized.enabled) {
        return { state: { status: 'disabled' } };
    }

    let baseUrl: string;
    try {
        baseUrl = validateFileBrowserUrl(normalized.filebrowser_url ?? '');
    } catch {
        throw new Error('卷配置中的 FileBrowser Quantum 地址无效');
    }

    const username = typeof normalized.filebrowser_username === 'string' ? normalized.filebrowser_username.trim() : '';
    const password = normalized.filebrowser_password;
    const hasUsername = Boolean(username);
    const hasPassword = typeof password === 'string' && password.length > 0;
    if (hasUsername !== hasPassword) {
        throw new Error('卷配置中的 FileBrowser Quantum 用户名密码不完整');
    }

    if (hasUsername && hasPassword) {
        const session = await bridge.createSession({
            baseUrl,
            username,
            password: password as string,
            context,
            ...(initialPath === undefined ? {} : { initialPath }),
        });
        try {
            getFileBrowserFrameSource(session.frameUrl);
        } catch {
            session.dispose();
            throw new Error('FileBrowser Quantum 登录桥接地址无效');
        }
        return {
            state: { status: 'ready', frameUrl: session.frameUrl, frameMode: 'bridge' },
            session,
        };
    }

    if (typeof normalized.filebrowser_api_key !== 'string' || !normalized.filebrowser_api_key.trim()) {
        throw new Error('卷配置中没有完整的 FileBrowser Quantum 认证信息');
    }
    return {
        state: { status: 'external', externalUrl: baseUrl, frameMode: 'direct' },
    };
}

function normalizeVolumeStatusForPanel(value: VolumeStatusResponse): VolumeStatusResponse {
    if (!isRecord(value) || typeof value.enabled !== 'boolean') {
        throw new Error('卷状态响应格式无效');
    }
    const fields = [
        'filebrowser_url',
        'filebrowser_api_key',
        'filebrowser_username',
        'filebrowser_password',
    ] as const;
    for (const field of fields) {
        if (value[field] !== null && typeof value[field] !== 'string') {
            throw new Error('卷状态响应格式无效');
        }
    }
    if (!value.enabled && fields.some(field => value[field] !== null)) {
        throw new Error('卷状态响应格式无效');
    }
    return {
        enabled: value.enabled,
        filebrowser_url: value.filebrowser_url as string | null,
        filebrowser_api_key: value.filebrowser_api_key as string | null,
        filebrowser_username: value.filebrowser_username as string | null,
        filebrowser_password: value.filebrowser_password as string | null,
    };
}

function getVolumeErrorMessage(error: unknown): string {
    if (error instanceof RestClientError && (error.statusCode === 401 || error.statusCode === 403)) {
        return '当前管理员无权读取卷配置。';
    }
    if (error instanceof RestClientError && error.kind === 'response') {
        return '卷状态响应格式无效。';
    }
    return '卷配置或 FileBrowser Quantum 页面无法加载。';
}

function getDataPivotErrorMessage(error: unknown): string {
    if (error instanceof DataPivotValidationError) {
        return error.message;
    }
    if (error instanceof AdminAccessDeniedError) {
        return '管理员访问校验失败，无法读取历史数据。';
    }
    if (error instanceof RestClientError && (error.statusCode === 401 || error.statusCode === 403)) {
        return '当前管理员无权读取历史数据。';
    }
    if (error instanceof RestClientError && error.kind === 'response') {
        return '历史数据响应格式无效。';
    }
    return `历史数据暂时无法加载：${formatRestClientError(error)}`;
}

function hasAdminDataChanged(previous: AdminPanelState, next: AdminData): boolean {
    return JSON.stringify({
        images: previous.images,
        defaultImages: previous.defaultImages,
        containers: previous.containers,
        orphanContainerIds: previous.orphanContainerIds,
        stats: previous.stats,
        limit: previous.limit,
        renewSettings: previous.renewSettings,
        whitelistUsers: previous.whitelistUsers,
        adminUsers: previous.adminUsers,
    }) !== JSON.stringify(next);
}

function toAdminCreateRequest(message: Record<string, unknown>): AdminCreateContainerRequest {
    const type = message.type === undefined ? 'testagent_cloud' : requireContainerType(message.type);
    const request: AdminCreateContainerRequest = {
        user_id: requireText(message.user_id, '用户 ID 不能为空'),
        type,
        skip_git: false,
    };
    if (asBoolean(message.disable_testagent_auto_start, false)) {
        request.enable_testagent_auto_start = false;
    }
    const image = optionalText(message.image);
    const hasSeparateGiteeFields = optionalText(message.gitee_user) !== undefined
        || optionalText(message.gitee_repository) !== undefined
        || optionalText(message.gitee_url) !== undefined;
    let giteeMode = 'full';
    if (message.giteeMode === 'none') {
        giteeMode = 'none';
    } else if (message.giteeMode === 'from') {
        giteeMode = 'from';
    } else if (message.giteeMode === 'replace') {
        giteeMode = 'replace';
    } else if (message.giteeMode === 'parts' || message.giteeMode === undefined && hasSeparateGiteeFields) {
        giteeMode = 'parts';
    }
    request.skip_git = giteeMode === 'replace' ? false : asBoolean(message.skip_git, false);
    if (giteeMode === 'replace') {
        request.replace = requireText(message.replace, '待替换服务 ID 不能为空');
    } else if (giteeMode === 'from') {
        request.from = requireText(message.from, '源容器服务 ID 不能为空');
    } else if (giteeMode === 'full') {
        const fullUrl = optionalText(message.gitee_full_url);
        if (fullUrl !== undefined) {
            Object.assign(request, parseGiteeRepositoryUrl(fullUrl));
        }
    } else if (giteeMode === 'parts') {
        const giteeUser = optionalText(message.gitee_user);
        const giteeRepository = optionalText(message.gitee_repository);
        const giteeUrl = optionalText(message.gitee_url);
        const separateGiteeFields = [giteeUser, giteeRepository, giteeUrl];
        if (separateGiteeFields.some(value => value !== undefined) && separateGiteeFields.some(value => value === undefined)) {
            throw new AdminPanelInputValidationError('需要完整填写码云用户名、仓库名和网址前缀');
        }
        if (giteeUser !== undefined) {
            const parsed = parseGiteeRepositoryFields(giteeUser, giteeRepository!, giteeUrl!);
            if (!parsed) {
                throw new AdminPanelInputValidationError('码云地址格式无效');
            }
            request.gitee_user = parsed.user;
            request.gitee_repository = parsed.repository;
            request.gitee_url = parsed.url;
        }
    }
    if (giteeMode === 'full' || giteeMode === 'parts') {
        const giteeBranch = optionalText(message.gitee_branch);
        if (giteeBranch !== undefined) {
            if (!isValidGitBranchName(giteeBranch)) {
                throw new AdminPanelInputValidationError('码云分支格式错误，请输入正确的分支名');
            }
            request.gitee_branch = giteeBranch;
        }
        request.authorize_general_account = asBoolean(message.authorize_general_account, false);
    }
    if (image !== undefined && message.imageOverride !== false) {
        request.image = image;
    }
    if (type === 'autotest_cloud') {
        const autoTestId = optionalText(message.auto_test_id);
        const sourceBusinessId = optionalText(message.source_business_id);
        const taskType = optionalInteger(message.task_type, 'Task Type');
        if (autoTestId !== undefined) {
            request.auto_test_id = autoTestId;
        }
        if (sourceBusinessId !== undefined) {
            request.source_business_id = sourceBusinessId;
        }
        if (taskType !== undefined) {
            request.task_type = taskType;
        }
    }
    const expiration = optionalNonNegativeInteger(message.expiration_hours, '有效期');
    const cpu = requirePositiveNumber(message.cpu, 'CPU 最大限制');
    const memory = requireSafePositiveInteger(message.memory, '内存最大限制');
    const cpuRequest = optionalPositiveNumber(message.cpu_r, 'CPU 默认分配');
    const memoryRequest = optionalSafePositiveInteger(message.memory_r, '内存默认分配');
    const effectiveCpuRequest = cpuRequest ?? cpu;
    const effectiveMemoryRequest = memoryRequest ?? memory;
    if (effectiveCpuRequest > cpu) {
        throw new AdminPanelInputValidationError('CPU 默认分配不得超过 CPU 最大限制');
    }
    if (effectiveMemoryRequest > memory) {
        throw new AdminPanelInputValidationError('内存默认分配不得超过内存最大限制');
    }
    if (expiration !== undefined) {
        request.expiration_hours = expiration;
    }
    request.cpu = cpu;
    request.memory = memory;
    request.cpu_r = effectiveCpuRequest;
    request.memory_r = effectiveMemoryRequest;
    return request;
}

function parseGiteeRepositoryUrl(value: string): Pick<AdminCreateContainerRequest, 'gitee_user' | 'gitee_repository' | 'gitee_url'> {
    const parsed = parseSharedGiteeRepositoryUrl(value);
    if (!parsed) {
        throw new AdminPanelInputValidationError('码云地址格式无效');
    }
    return {
        gitee_user: parsed.user,
        gitee_repository: parsed.repository,
        gitee_url: parsed.url,
    };
}

function toWhitelistUserCreateRequest(message: Record<string, unknown>): WhitelistUserCreateRequest {
    const containerLimit = optionalNonNegativeInteger(message.container_limit, '可用容器数量限制');
    return {
        user_id: requireText(message.user_id, '用户 ID 不能为空'),
        ...(containerLimit === undefined ? {} : { container_limit: containerLimit }),
    };
}

function isApiMaintenanceTemplate(value: Record<string, unknown>): boolean {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return false;
    }
    const keys = Object.keys(value).sort();
    return keys.length === 3 && keys[0] === 'api_ranges' && keys[1] === 'end_at' && keys[2] === 'start_at'
        && typeof value.start_at === 'string' && typeof value.end_at === 'string'
        && isKnownMaintenanceDateTime(value.start_at) && isKnownMaintenanceDateTime(value.end_at)
        && Array.isArray(value.api_ranges) && value.api_ranges.every(item => item === 'user_create' || item === 'admin_create');
}

function isKnownMaintenanceDateTime(value: string): boolean {
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00(?:\.0+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)
        || !Number.isFinite(Date.parse(value))) {
        return false;
    }
    const timezone = getMaintenanceTimezone(value);
    if (!timezone) {
        return false;
    }
    const timestamp = Date.parse(value);
    const offset = timezone === '+00:00' ? 0 : (timezone.startsWith('-') ? -1 : 1)
        * (Number(timezone.slice(1, 3)) * 60 + Number(timezone.slice(4, 6)));
    return new Date(timestamp + offset * 60_000).toISOString().slice(0, 19) === value.slice(0, 19);
}

function getMaintenanceTimezone(value: string): string | undefined {
    const timezone = value.endsWith('Z') ? '+00:00' : value.match(/[+-]\d{2}:\d{2}$/)?.[0];
    if (!timezone) {
        return undefined;
    }
    const hours = Number(timezone.slice(1, 3));
    const minutes = Number(timezone.slice(4, 6));
    return hours <= 14 && minutes <= 59 && (hours !== 14 || minutes === 0) ? timezone : undefined;
}

function toApiMaintenanceRequest(message: Record<string, unknown>): MaintenanceCreateRequest {
    const type = requireText(message.type, '维护类型无效');
    if (type !== 'api_maintenance') {
        throw new AdminPanelInputValidationError('维护类型与宿主处理器不匹配');
    }
    const start = parseMaintenanceDateTime(message.startTime, '开始时间');
    const end = parseMaintenanceDateTime(message.endTime, '结束时间');
    if (Date.parse(end) <= Date.parse(start)) {
        throw new AdminPanelInputValidationError('维护结束时间必须晚于开始时间');
    }
    if (!Array.isArray(message.apiRanges)) {
        throw new AdminPanelInputValidationError('至少选择一个维护 API');
    }
    const apiRanges = [...new Set(message.apiRanges.map(value => requireOneOf(value, ['user_create', 'admin_create'] as const, '维护 API 无效')))];
    if (!apiRanges.length) {
        throw new AdminPanelInputValidationError('至少选择一个维护 API');
    }
    const scope = typeof message.scope === 'number'
        ? message.scope
        : typeof message.scope === 'string' && /^[012]$/.test(message.scope) ? Number(message.scope) : Number.NaN;
    if (!Number.isInteger(scope) || ![0, 1, 2].includes(scope)) {
        throw new AdminPanelInputValidationError('用户范围无效');
    }
    if (typeof message.enabled !== 'boolean') {
        throw new AdminPanelInputValidationError('启用状态无效');
    }
    return {
        type,
        enabled: message.enabled,
        template: { start_at: start, end_at: end, api_ranges: apiRanges },
        scope,
        announcement: message.announcement === undefined ? '' : requireAnnouncement(message.announcement),
    };
}

function isMaintenanceScope(value: number): boolean {
    return Number.isInteger(value) && [0, 1, 2].includes(value);
}

function requireAnnouncement(value: unknown): string {
    if (typeof value !== 'string') {
        throw new AdminPanelInputValidationError('公告内容格式无效');
    }
    return value;
}

function parseMaintenanceDateTime(value: unknown, label: string): string {
    const text = requireText(value, `${label}不能为空`);
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(text)) {
        throw new AdminPanelInputValidationError(`${label}格式无效`);
    }
    const iso = `${text}:00+08:00`;
    const timestamp = Date.parse(iso);
    if (!Number.isFinite(timestamp)) {
        throw new AdminPanelInputValidationError(`${label}格式无效`);
    }
    const normalized = new Date(timestamp + 8 * 60 * 60 * 1000).toISOString().slice(0, 16);
    if (normalized !== text) {
        throw new AdminPanelInputValidationError(`${label}格式无效`);
    }
    return iso;
}

function requireMaintenanceId(value: unknown): number {
    const id = typeof value === 'number' ? value : Number(value);
    if (!Number.isSafeInteger(id) || id <= 0) {
        throw new AdminPanelInputValidationError('维护规则标识无效');
    }
    return id;
}

function toWhitelistUserLimitRequest(message: Record<string, unknown>): WhitelistUserLimitRequest {
    return {
        user_id: requireText(message.userId, '用户 ID 不能为空'),
        container_limit: requireNonNegativeInteger(message.container_limit, '可用容器数量限制'),
    };
}

function toLimitRequest(message: Record<string, unknown>): ContainerLimitRequest {
    const cpu = requirePositiveNumber(message.cpu, 'CPU 最大限制');
    const memory = requireSafePositiveInteger(message.memory, '内存最大限制');
    const cpuRequest = requirePositiveNumber(message.cpu_r, 'CPU 默认分配');
    const memoryRequest = requireSafePositiveInteger(message.memory_r, '内存默认分配');
    if (cpuRequest > cpu) {
        throw new AdminPanelInputValidationError('CPU 默认分配不得超过 CPU 最大限制');
    }
    if (memoryRequest > memory) {
        throw new AdminPanelInputValidationError('内存默认分配不得超过内存最大限制');
    }
    return {
        container_limit: requireNonNegativeInteger(message.container_limit, '数量上限'),
        cpu,
        memory,
        cpu_r: cpuRequest,
        memory_r: memoryRequest,
    };
}

function requireCurrentContainerLimit(limit: ContainerLimitResponse | undefined): ContainerLimitResponse {
    if (!isValidContainerLimitResponse(limit)) {
        throw new AdminPanelInputValidationError('全局资源配置不可用，请刷新后重试');
    }
    return limit;
}

function toRenewSettingsRequest(message: Record<string, unknown>): RenewSettingsRequest {
    return {
        renew_time: requireSafePositiveInteger(message.renew_time, '自动续期时长'),
        renew_max: requireSafePositiveInteger(message.renew_max, '最大自动续期次数'),
    };
}

function requireSafePositiveInteger(value: unknown, label: string): number {
    const number = requireNumber(value, label);
    if (!Number.isSafeInteger(number) || number <= 0) {
        throw new AdminPanelInputValidationError(`${label}必须是正整数`);
    }
    return number;
}

function optionalSafePositiveInteger(value: unknown, label: string): number | undefined {
    if (isBlank(value)) {
        return undefined;
    }
    return requireSafePositiveInteger(value, label);
}

function getRenewSettingsErrorMessage(error: unknown): string {
    if (error instanceof RestClientError) {
        return formatRestClientError(error);
    }
    if (error instanceof Error && error.message.trim()) {
        return error.message.trim();
    }
    return '自动续期配置读取失败，请刷新后重试。';
}

function toExpirationRequest(message: Record<string, unknown>): ExpirationRequest {
    return { expiration_hours: requireNonNegativeInteger(message.expirationHours ?? message.expiration_hours, '有效期') };
}

function toAddedExpirationRequest(addedHours: number, currentHours: number): ExpirationRequest {
    if (addedHours === 0) {
        return { expiration_hours: 0 };
    }
    if (!Number.isSafeInteger(currentHours) || currentHours < 0 || !Number.isSafeInteger(currentHours + addedHours)) {
        throw new AdminPanelInputValidationError('当前有效期无效或续期后的有效期超出安全整数范围');
    }
    return { expiration_hours: currentHours + addedHours };
}

function getChangedAdminChromeSelectors(previous: AdminPanelState, next: AdminPanelState): string[] {
    const changed = (left: unknown, right: unknown) => JSON.stringify(left) !== JSON.stringify(right);
    const selectors = new Set<string>();
    if (changed(previous.stats, next.stats)) {
        selectors.add('.service-stats');
        selectors.add('.people-stats');
    }
    if (changed(previous.orphanContainerIds, next.orphanContainerIds)) {
        selectors.add('.service-stats');
    }
    if (changed(previous.limit, next.limit)) {
        selectors.add('[data-patch-key="page-header"]');
        selectors.add('.service-stats');
        selectors.add('[data-patch-key="limit-card"]');
        selectors.add('[data-form="createContainer"]');
    }
    if (changed(previous.images, next.images) || changed(previous.defaultImages, next.defaultImages)) {
        selectors.add('[data-patch-key="default-images"]');
        selectors.add('[data-form="createContainer"]');
    }
    if (changed(previous.renewSettings, next.renewSettings)) {
        selectors.add('[data-patch-key="renew-settings-card"]');
    }
    return [...selectors];
}

async function confirmAction(message: string, confirmLabel: string): Promise<boolean> {
    const result = await vscode.window.showWarningMessage(message, { modal: true }, confirmLabel);
    return result === confirmLabel;
}

function requireText(value: unknown, message: string): string {
    const text = optionalText(value);
    if (!text) {
        throw new AdminPanelInputValidationError(message);
    }
    return text;
}

function requireContainerType(value: unknown): ContainerCreationTypeValue {
    const type = containerTypeOf(value);
    if (!type) {
        throw new AdminPanelInputValidationError('请选择容器类型');
    }
    return type;
}

function optionalText(value: unknown): string | undefined {
    if (typeof value !== 'string') {
        return undefined;
    }
    const text = value.trim();
    return text || undefined;
}

function asBoolean(value: unknown, fallback: boolean): boolean {
    return typeof value === 'boolean' ? value : fallback;
}

function requireOneOf<T extends string>(value: unknown, allowed: readonly T[], message: string): T {
    if (typeof value === 'string' && allowed.includes(value as T)) {
        return value as T;
    }
    throw new AdminPanelInputValidationError(message);
}

function requireNonNegativeInteger(value: unknown, label: string): number {
    const number = requireNumber(value, label);
    if (!Number.isInteger(number) || number < 0) {
        throw new AdminPanelInputValidationError(`${label}必须是大于或等于 0 的整数`);
    }
    return number;
}

function optionalNonNegativeInteger(value: unknown, label: string): number | undefined {
    if (isBlank(value)) {
        return undefined;
    }
    return requireNonNegativeInteger(value, label);
}

function optionalInteger(value: unknown, label: string): number | undefined {
    if (isBlank(value)) {
        return undefined;
    }
    const text = typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim() : '';
    if (!/^-?\d+$/.test(text)) {
        throw new AdminPanelInputValidationError(`${label} 必须是整数`);
    }
    const number = Number(text);
    if (!Number.isSafeInteger(number)) {
        throw new AdminPanelInputValidationError(`${label} 超出可支持的整数范围`);
    }
    return number;
}

function requirePositiveNumber(value: unknown, label: string): number {
    const number = requireNumber(value, label);
    if (number <= 0) {
        throw new AdminPanelInputValidationError(`${label}必须是大于 0 的数字`);
    }
    return number;
}

function optionalPositiveNumber(value: unknown, label: string): number | undefined {
    if (isBlank(value)) {
        return undefined;
    }
    return requirePositiveNumber(value, label);
}

function requireNumber(value: unknown, label: string): number {
    const number = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
    if (!Number.isFinite(number)) {
        throw new AdminPanelInputValidationError(`${label}必须是数字`);
    }
    return number;
}

function isBlank(value: unknown): boolean {
    return value === undefined || value === null || value === '' || typeof value === 'string' && !value.trim();
}

function isAdminTab(value: unknown): value is AdminTab {
    return value === 'images' || value === 'containers' || value === 'volume' || value === 'whitelist'
        || value === 'adminUsers' || value === 'waitingQueue' || value === 'maintenance' || value === 'dataPivot';
}

function isWaitingQueueAdminItem(value: unknown): value is WaitingQueueAdminItem {
    return isRecord(value) && typeof value.user_id === 'string' && !!value.user_id.trim()
        && typeof value.service_id === 'string' && !!value.service_id.trim()
        && typeof value.processing === 'boolean';
}

function isValidDataPivotSelection(value: unknown): value is DataPivotSelection {
    return isRecord(value)
        && typeof value.rangeStart === 'string'
        && typeof value.rangeEnd === 'string'
        && isDataPivotInterval(value.interval)
        && (value.selectedSeries === null
            || Array.isArray(value.selectedSeries) && value.selectedSeries.every((entry: unknown) => typeof entry === 'string'));
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function getRequestId(value: unknown): string | undefined {
    if (!isRecord(value) || typeof value.requestId !== 'string') {
        return undefined;
    }
    const requestId = value.requestId.trim();
    return requestId || undefined;
}

function getErrorMessage(error: unknown): string {
    return formatContainerInitializationError(error);
}

class AdminPanelInputValidationError extends Error {}

function showAdminErrorMessage(error: unknown): void {
    if (showMaintenanceAnnouncement(error, { modal: false })) {
        return;
    }
    const message = getErrorMessage(error);
    if (error instanceof AdminPanelInputValidationError) {
        void vscode.window.showErrorMessage(message);
        return;
    }
    void showCopyableErrorMessage(message);
}

function isContainerConnectionProcessing(status: string): boolean {
    return status.toLowerCase() === 'processing';
}

function getUploadErrorPhase(error: unknown): string {
    if (!(error instanceof RestClientError)) {
        return 'unknown';
    }
    switch (error.kind) {
        case 'configuration':
            return 'configuration';
        case 'request':
            return 'prepare_request';
        case 'network':
            return 'transport_or_response_wait';
        case 'http':
            return 'server_response';
        case 'response':
            return 'parse_response';
    }
    return 'unknown';
}

async function getUploadFileSize(filePath: string): Promise<number | undefined> {
    try {
        const stats = await fsPromises.stat(filePath);
        return stats.isFile() ? stats.size : undefined;
    } catch {
        return undefined;
    }
}

function logAdminError(logger: PanelLogger | undefined, message: string, error: unknown, data: unknown): void {
    if (logger) {
        logger.error(message, data);
        return;
    }
    console.error(message, error);
}

function isRequestTimeoutError(error: unknown): boolean {
    return error instanceof RestClientError && error.code === REST_ERROR_CODES.TIMEOUT;
}

function createNonce(): string {
    return randomBytes(18).toString('base64').replace(/[^a-zA-Z0-9]/g, '');
}
