import { ContainerConfig, ContainerConfigEntry } from './containerConfig';
import { RestClientError, UserRestApi } from './api/restClient';
import { ContainerStatusResponse, SessionCountResponse } from './api/models';
import {
    InvalidContainerEndpoint,
    parseContainerEndpoint,
    ParsedContainerEndpoint,
} from './containerEndpoint';
import {
    ContainerOperationRegistry,
    ContainerOperationState,
} from './containerOperations';
import { getEffectiveRemoteUserName, getRemoteSettings, RemoteSettings } from './settings';
import { UserIdProvider } from './user';

export interface ContainerSyncError {
    code: string;
    message: string;
}

export interface SyncedContainer {
    serviceId: string;
    host: string;
    name?: string;
    giteeRepository?: string;
    hostName?: string;
    status: string;
    endpoint?: string | null;
    startedAt?: string | null;
    expiresAt?: string | null;
    gitFinStatus?: string;
    renewCount?: number;
    cpuUsage?: number | null;
    memoryUsage?: number | null;
    containerType?: string | null;
    novncUrl?: string | null;
    sessionCount?: SessionCountResponse;
    remote: boolean;
    error?: ContainerSyncError;
}

export interface ContainerSyncResult {
    containers: SyncedContainer[];
    changed: boolean;
    error?: ContainerSyncError;
}

interface ContainerSyncRunOptions {
    suppressInvalidEndpointNotifications?: boolean;
}

export interface ContainerSyncOptions {
    config: ContainerConfig;
    userIdProvider: Pick<UserIdProvider, 'getCurrentUserId'>;
    userApi?: UserRestApi;
    userApiFactory?: (baseUrl: string) => UserRestApi;
    getSettings?: () => RemoteSettings;
    now?: () => Date;
    onCatalogRefresh?: (userId: string, backendApiUrl: string) => void;
    onSync?: (result: ContainerSyncResult) => void;
    onSessionCountUpdate?: (serviceId: string, count: SessionCountResponse | undefined) => void;
    onInvalidEndpoint?: (endpoint: InvalidContainerEndpoint) => void;
    operationRegistry?: ContainerOperationRegistry;
}

interface RemoteStatusResult {
    response?: ContainerStatusResponse;
    parsedEndpoint?: ParsedContainerEndpoint;
    error?: ContainerSyncError;
}

const API_URL_ERROR: ContainerSyncError = {
    code: 'api_url_missing',
    message: '未配置后端 云端沙箱 管理服务的 API 地址',
};

const USER_ID_ERROR: ContainerSyncError = {
    code: 'user_id_missing',
    message: '未获取到当前用户 ID',
};

const DISPOSED_ERROR: ContainerSyncError = {
    code: 'sync_disposed',
    message: '服务同步已停止',
};

export function getHostFromEndpoint(endpoint: string | null | undefined): string | undefined {
    return parseContainerEndpoint(endpoint)?.host;
}

export const DEFAULT_CONTAINER_HOST_NAME = 'sandbox';

export function getContainerHostName(
    giteeUser: string | null | undefined,
    giteeRepository: string | null | undefined,
): string {
    const user = typeof giteeUser === 'string' ? giteeUser.trim() : '';
    const repository = typeof giteeRepository === 'string' ? giteeRepository.trim() : '';
    return user && repository ? `${user}/${repository}` : DEFAULT_CONTAINER_HOST_NAME;
}

export function getUniqueHostName(baseName: string, usedNames: Set<string>): string {
    const normalizedBaseName = baseName.trim() || DEFAULT_CONTAINER_HOST_NAME;
    const normalizedUsedNames = new Set(Array.from(usedNames, normalizeHostName));
    const normalizedSuffixPrefix = `${normalizeHostName(normalizedBaseName)}(`;
    let highestSuffix = 0;
    for (const usedName of normalizedUsedNames) {
        if (!usedName.startsWith(normalizedSuffixPrefix) || !usedName.endsWith(')')) {
            continue;
        }
        const suffixText = usedName.slice(normalizedSuffixPrefix.length, -1);
        if (!/^\d+$/.test(suffixText)) {
            continue;
        }
        const suffix = Number(suffixText);
        if (Number.isSafeInteger(suffix)) {
            highestSuffix = Math.max(highestSuffix, suffix);
        }
    }

    let candidate = normalizedBaseName;
    if (!normalizedUsedNames.has(normalizeHostName(candidate)) && highestSuffix === 0) {
        usedNames.add(candidate);
        return candidate;
    }

    let suffix = highestSuffix + 1;
    candidate = `${normalizedBaseName}(${suffix})`;
    while (normalizedUsedNames.has(normalizeHostName(candidate))) {
        suffix += 1;
        candidate = `${normalizedBaseName}(${suffix})`;
    }
    usedNames.add(candidate);
    return candidate;
}

export function getContainerNameForHost(baseName: string, host: string, name = baseName): string {
    const fallbackName = baseName.trim() || DEFAULT_CONTAINER_HOST_NAME;
    const displayName = name.trim() || fallbackName;
    const normalizedBaseName = normalizeHostName(fallbackName);
    const normalizedHost = normalizeHostName(host);
    const suffixPrefix = `${normalizedBaseName}(`;
    if (!normalizedHost.startsWith(suffixPrefix) || !normalizedHost.endsWith(')')) {
        return displayName;
    }

    const suffix = normalizedHost.slice(suffixPrefix.length, -1);
    if (!/^\d+$/.test(suffix)) {
        return displayName;
    }

    const displaySuffix = `(${suffix})`;
    return displayName.endsWith(displaySuffix) ? displayName : `${displayName}${displaySuffix}`;
}

export class ContainerSync {
    private readonly config: ContainerConfig;
    private readonly userIdProvider: Pick<UserIdProvider, 'getCurrentUserId'>;
    private readonly userApi: UserRestApi | undefined;
    private readonly userApiFactory: ((baseUrl: string) => UserRestApi) | undefined;
    private readonly getSettings: () => RemoteSettings;
    private readonly now: () => Date;
    private readonly onCatalogRefresh: ContainerSyncOptions['onCatalogRefresh'];
    private readonly onSync: ((result: ContainerSyncResult) => void) | undefined;
    private readonly onSessionCountUpdate: ContainerSyncOptions['onSessionCountUpdate'];
    private readonly onInvalidEndpoint: ((endpoint: InvalidContainerEndpoint) => void) | undefined;
    private readonly operationRegistry: ContainerOperationRegistry | undefined;
    private readonly operationSubscription: { dispose: () => void };

    private inFlight: Promise<ContainerSyncResult> | undefined;
    private inFlightOptions: ContainerSyncRunOptions | undefined;
    private currentSyncUserApi: UserRestApi | undefined;
    private sessionCountGeneration = 0;
    private readonly sessionCountEligibility = new Map<string, number>();
    private readonly sessionCountCache = new Map<string, SessionCountResponse>();
    private readonly sessionCountRequests = new Map<string, Promise<void>>();
    private mutationRefresh: Promise<ContainerSyncResult> | undefined;
    private mutationGate: Promise<void> | undefined;
    private timer: ReturnType<typeof setInterval> | undefined;
    private disposed = false;
    private syncGeneration = 0;
    private operationGeneration = 0;
    private initialLocalSnapshotLoaded = false;
    private readonly locallyDeletedServiceIds = new Set<string>();
    private readonly invalidEndpointNotifications = new Set<string>();

    constructor(options: ContainerSyncOptions) {
        this.config = options.config;
        this.userIdProvider = options.userIdProvider;
        this.userApi = options.userApi;
        this.userApiFactory = options.userApiFactory;
        this.getSettings = options.getSettings ?? getRemoteSettings;
        this.now = options.now ?? (() => new Date());
        this.onCatalogRefresh = options.onCatalogRefresh;
        this.onSync = options.onSync;
        this.onSessionCountUpdate = options.onSessionCountUpdate;
        this.onInvalidEndpoint = options.onInvalidEndpoint;
        this.operationRegistry = options.operationRegistry;
        this.operationSubscription = this.operationRegistry?.subscribe(() => {
            this.operationGeneration += 1;
        }) ?? { dispose: () => undefined };
    }

    public sync(options: ContainerSyncRunOptions = {}): Promise<ContainerSyncResult> {
        if (this.disposed) {
            return Promise.resolve(this.disposedResult());
        }
        if (this.mutationGate) {
            return this.mutationGate.then(() => this.sync(options));
        }
        if (this.inFlight) {
            const inFlightSuppressesNotifications = Boolean(this.inFlightOptions?.suppressInvalidEndpointNotifications);
            const requestSuppressesNotifications = Boolean(options.suppressInvalidEndpointNotifications);
            return inFlightSuppressesNotifications === requestSuppressesNotifications
                ? this.inFlight
                : this.inFlight.then(() => this.sync(options));
        }

        const syncGeneration = ++this.syncGeneration;
        const operationGeneration = this.operationGeneration;
        const runOptions = { ...options };
        this.inFlightOptions = runOptions;
        this.inFlight = this.performSync(syncGeneration, operationGeneration, runOptions)
            .catch(error => this.resultWithError(toSyncError(error, 'sync_failed', '云端沙箱 服务同步失败')))
            .then(result => {
                if (this.isCurrentSync(syncGeneration, operationGeneration)) {
                    try {
                        this.onSync?.(result);
                    } catch {
                        // A sidebar listener must not turn a successful sync into an unhandled rejection.
                    }
                    this.reconcileOperations(result);
                    this.scheduleSessionCountRequests(result, this.currentSyncUserApi);
                }
                return result;
            })
            .finally(() => {
                this.inFlight = undefined;
                this.inFlightOptions = undefined;
                this.currentSyncUserApi = undefined;
            });
        return this.inFlight;
    }

    public refresh(options: ContainerSyncRunOptions = {}): Promise<ContainerSyncResult> {
        return this.sync(options);
    }

    public refreshAfterMutation(): Promise<ContainerSyncResult> {
        if (this.disposed) {
            return Promise.resolve(this.disposedResult());
        }
        if (this.mutationRefresh) {
            return this.mutationRefresh;
        }

        const waitForCurrentSync = Promise.all([
            this.mutationGate ?? Promise.resolve(),
            this.inFlight?.then(() => undefined, () => undefined) ?? Promise.resolve(),
        ]);
        const trackedRefresh = waitForCurrentSync
            .then(() => this.sync())
            .finally(() => {
                if (this.mutationRefresh === trackedRefresh) {
                    this.mutationRefresh = undefined;
                }
            });
        this.mutationRefresh = trackedRefresh;
        return trackedRefresh;
    }

    public markContainerDeleted(serviceId: string): void {
        this.locallyDeletedServiceIds.add(serviceId);
    }

    public clearContainerDeleted(serviceId: string): void {
        this.locallyDeletedServiceIds.delete(serviceId);
    }

    public async reconcileContainerOperation(operation: ContainerOperationState): Promise<boolean> {
        if (this.disposed) {
            return false;
        }
        if (this.operationRegistry && !this.operationRegistry.isCurrent(operation)) {
            return true;
        }

        const result = await this.refreshAfterMutation();
        if (this.disposed) {
            return false;
        }
        const current = this.operationRegistry?.get(operation.serviceId);
        if (!current || current.action !== operation.action || current.operationId !== operation.operationId) {
            return true;
        }
        if (!this.isOperationConfirmed(current, result)) {
            return false;
        }

        this.operationRegistry?.complete(operation.serviceId, 'succeeded', operation.operationId);
        return true;
    }

    public runMutation<T>(operation: () => Promise<T>): Promise<T> {
        const previousGate = this.mutationGate ?? Promise.resolve();
        let release: () => void = () => undefined;
        const gate = new Promise<void>(resolve => {
            release = resolve;
        });
        const operationPromise = previousGate.then(async () => {
            if (this.disposed) {
                throw new Error('云端沙箱 服务同步已停止');
            }
            const currentSync = this.inFlight;
            if (currentSync) {
                await currentSync.then(() => undefined, () => undefined);
            }
            return operation();
        });
        const trackedGate = operationPromise.then(
            () => {
                release();
                return gate;
            },
            () => {
                release();
                return gate;
            },
        );
        const lifecycleReference: { promise?: Promise<void> } = {};
        const lifecycle = trackedGate.finally(() => {
            if (this.mutationGate === lifecycleReference.promise) {
                this.mutationGate = undefined;
            }
        });
        lifecycleReference.promise = lifecycle;
        this.mutationGate = lifecycle;
        return operationPromise;
    }

    public start(): void {
        if (this.disposed || this.timer) {
            return;
        }

        const settings = this.safeSettings();
        const intervalMs = getSyncIntervalMs(settings.statusSyncInterval);
        this.timer = setInterval(() => {
            void this.sync();
        }, intervalMs);
        void this.sync();
    }

    public stop(): void {
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = undefined;
        }
        this.syncGeneration += 1;
    }

    public dispose(): void {
        this.disposed = true;
        this.syncGeneration += 1;
        this.sessionCountEligibility.clear();
        this.sessionCountCache.clear();
        this.sessionCountRequests.clear();
        this.operationSubscription.dispose();
        this.mutationRefresh = undefined;
        this.mutationGate = undefined;
        this.locallyDeletedServiceIds.clear();
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = undefined;
        }
    }

    private async performSync(
        syncGeneration: number,
        operationGeneration: number,
        options: ContainerSyncRunOptions,
    ): Promise<ContainerSyncResult> {
        const settings = this.safeSettings();
        let document;
        try {
            document = await this.config.read();
            if (this.config.removeLegacyContainerEntries(document.config)) {
                await this.config.write(document);
            }
        } catch (error) {
            return this.resultWithError(toSyncError(error, 'config_error', '迁移或清理服务配置失败'));
        }

        const localEntries = this.config.list(document.config);
        if (!this.isCurrentSync(syncGeneration, operationGeneration)) {
            return this.disposedResult();
        }
        this.publishInitialLocalSnapshot(localEntries);

        if (!settings.backendApiUrl) {
            return this.resultWithError(API_URL_ERROR);
        }

        let userId: string;
        try {
            userId = await this.userIdProvider.getCurrentUserId();
        } catch {
            return this.resultWithError(USER_ID_ERROR);
        }
        if (!userId) {
            return this.resultWithError(USER_ID_ERROR);
        }
        if (!this.isCurrentSync(syncGeneration, operationGeneration)) {
            return this.disposedResult();
        }

        let userApi: UserRestApi;
        try {
            userApi = this.userApiFactory
                ? this.userApiFactory(settings.backendApiUrl)
                : this.userApi ?? throwMissingUserApi();
        } catch (error) {
            return this.resultWithError(toSyncError(error, 'api_error', '云端沙箱 服务同步 API 未配置'));
        }
        this.currentSyncUserApi = userApi;
        // Notify once per actual catalog fetch, not per local snapshot or session count update.
        try {
            this.onCatalogRefresh?.(userId, settings.backendApiUrl);
        } catch {
            // An optional sidebar refresh must not interrupt catalog synchronization.
        }

        let catalog: { remoteIds: string[]; remoteStatuses: Map<string, RemoteStatusResult> };
        try {
            catalog = await this.fetchRemoteCatalog(userApi, userId, settings.debug);
        } catch (error) {
            return {
                containers: this.localOnlyStates(localEntries, toSyncError(error, 'sync_failed', '获取服务清单失败')),
                changed: false,
                error: toSyncError(error, 'sync_failed', '获取服务清单失败'),
            };
        }
        if (!this.isCurrentSync(syncGeneration, operationGeneration)) {
            return this.disposedResult();
        }

        const { remoteIds, remoteStatuses } = catalog;
        for (const serviceId of this.locallyDeletedServiceIds) {
            if (!remoteIds.includes(serviceId)) {
                this.locallyDeletedServiceIds.delete(serviceId);
            }
        }
        const visibleRemoteIds = remoteIds.filter(serviceId => !this.locallyDeletedServiceIds.has(serviceId));
        if (!this.isCurrentSync(syncGeneration, operationGeneration)) {
            return this.disposedResult();
        }

        const configuredUserName = settings.userName.trim();
        const userName = configuredUserName || getEffectiveRemoteUserName(settings.userName);
        let changed = configuredUserName
            ? this.config.setUserName(document.config, configuredUserName)
            : this.config.ensureUserName(document.config, userName);
        changed = this.config.setSkipKnownHostsCheck(document.config, settings.skipKnownHostsCheck) || changed;
        const localById = indexEntries(localEntries);
        const hostAssignments = this.assignHostNames(visibleRemoteIds, remoteStatuses, localEntries);

        for (const serviceId of visibleRemoteIds) {
            const localEntry = localById.get(serviceId);
            const assignment = hostAssignments.get(serviceId);

            if (assignment?.hostName || localEntry) {
                changed = this.config.upsertContainer(document.config, {
                    serviceId,
                    host: assignment?.host ?? localEntry?.host ?? DEFAULT_CONTAINER_HOST_NAME,
                    ...(assignment?.name ? { name: assignment.name } : {}),
                    ...(assignment?.hostName ? { hostName: assignment.hostName } : {}),
                    ...(assignment?.port !== undefined ? { port: assignment.port } : {}),
                }, {
                    skipKnownHostsCheck: settings.skipKnownHostsCheck,
                    ...(!localEntry ? { userName } : {}),
                }) || changed;
            }
        }

        let expirationTimestamp: string;
        try {
            expirationTimestamp = this.now().toISOString();
        } catch (error) {
            return this.resultWithError(toSyncError(error, 'clock_error', '无法生成服务历史时间'));
        }
        for (const localEntry of localEntries) {
            if (!remoteIds.includes(localEntry.serviceId) && !localEntry.expiresAt) {
                changed = this.config.setExpiresAt(document.config, localEntry.serviceId, expirationTimestamp) || changed;
            }
        }

        changed = this.removeExcessHistory(document.config, settings.historyLimit) || changed;
        if (!this.isCurrentSync(syncGeneration, operationGeneration)) {
            return this.disposedResult();
        }

        if (changed) {
            try {
                await this.config.write(document);
            } catch (error) {
                return {
                    containers: [],
                    changed: false,
                    error: toSyncError(error, 'config_error', '写入服务配置失败'),
                };
            }
        }
        if (!this.isCurrentSync(syncGeneration, operationGeneration)) {
            return this.disposedResult();
        }

        for (const remoteStatus of remoteStatuses.values()) {
            if (!options.suppressInvalidEndpointNotifications
                && remoteStatus.error?.code === 'invalid_endpoint'
                && remoteStatus.response) {
                this.reportInvalidEndpoint(remoteStatus.response.service_id, remoteStatus.response.endpoint);
            }
        }

        this.updateSessionCountEligibility(visibleRemoteIds, remoteStatuses);

        return {
            containers: this.buildStates(document.config, visibleRemoteIds, remoteStatuses, hostAssignments),
            changed,
        };
    }

    private async fetchRemoteCatalog(
        userApi: UserRestApi,
        userId: string,
        allowDebugProxy: boolean,
    ): Promise<{ remoteIds: string[]; remoteStatuses: Map<string, RemoteStatusResult> }> {
        const list = await userApi.getContainerStatuses({ user_id: userId });
        const containers = Array.isArray(list?.containers) ? list.containers : [];
        const remoteIds = uniqueServiceStatusesInOrder(containers).map(container => container.service_id);
        const remoteStatuses = new Map<string, RemoteStatusResult>();
        for (const container of containers) {
            remoteStatuses.set(container.service_id, this.parseStatusResponse(container, allowDebugProxy));
        }
        return { remoteIds, remoteStatuses };
    }

    private parseStatusResponse(response: ContainerStatusResponse, allowDebugProxy: boolean): RemoteStatusResult {
        const status = response.status.trim().toLowerCase();
        const endpointMissing = !response.endpoint?.trim();
        if (endpointMissing && status === 'stopped') {
            this.clearInvalidEndpointNotifications(response.service_id);
            return { response };
        }

        const parsedEndpoint = parseContainerEndpoint(response.endpoint, { allowDebugProxy });
        if (!parsedEndpoint) {
            return {
                response,
                error: { code: 'invalid_endpoint', message: '云端沙箱 服务 endpoint 必须是 IP:Port' },
            } as const;
        }
        this.clearInvalidEndpointNotifications(response.service_id);
        return { response, parsedEndpoint };
    }

    private removeExcessHistory(config: import('ssh-config').default, historyLimit: number): boolean {
        if (historyLimit === 0) {
            return false;
        }

        const normalizedLimit = Number.isInteger(historyLimit) && historyLimit >= 0 ? historyLimit : 5;
        const history = this.config.list(config)
            .filter(entry => entry.expiresAt)
            .sort((left, right) => compareExpiration(left, right));
        if (normalizedLimit === 0 || history.length <= normalizedLimit) {
            return false;
        }

        let changed = false;
        for (const entry of history.slice(0, history.length - normalizedLimit)) {
            changed = this.config.removeContainer(config, entry.serviceId) || changed;
        }
        return changed;
    }

    private reconcileOperations(result: ContainerSyncResult): void {
        if (!this.operationRegistry || result.error) {
            return;
        }

        for (const operation of this.operationRegistry.list()) {
            if (operation.phase !== 'reconciling' || !this.isOperationConfirmed(operation, result)) {
                continue;
            }
            this.operationRegistry.complete(operation.serviceId, 'succeeded', operation.operationId);
        }
    }

    private isCurrentSync(syncGeneration: number, operationGeneration: number): boolean {
        return !this.disposed
            && this.syncGeneration === syncGeneration
            && this.operationGeneration === operationGeneration;
    }

    private isOperationConfirmed(operation: ContainerOperationState, result: ContainerSyncResult): boolean {
        if (result.error) {
            return false;
        }

        const container = result.containers.find(item => item.serviceId === operation.serviceId);
        if (!container) {
            return true;
        }
        if (operation.action !== 'restore' && (!container.remote || container.status === 'missing')) {
            return true;
        }
        if (operation.action === 'restore' && (!container.remote || container.status === 'missing')) {
            return false;
        }
        if (container.error) {
            return false;
        }

        const status = container.status.toLowerCase();
        switch (operation.action) {
            case 'stop':
                return status === 'stopped';
            case 'start':
            case 'restart':
            case 'restore':
                return status === 'running';
            case 'delete':
            case 'permanent-delete':
                return false;
        }
    }

    private buildStates(
        config: import('ssh-config').default,
        remoteIds: string[],
        remoteStatuses: Map<string, RemoteStatusResult>,
        hostAssignments: Map<string, HostAssignment>,
    ): SyncedContainer[] {
        const entries = indexEntries(this.config.list(config));
        const states: SyncedContainer[] = remoteIds.map(serviceId => {
            const entry = entries.get(serviceId);
            const remoteStatus = remoteStatuses.get(serviceId);
            const response = remoteStatus?.response;
            const assignment = hostAssignments.get(serviceId);
            const host = entry?.host ?? assignment?.host ?? '';
            const name = entry?.name ?? assignment?.name;
            const hostName = entry?.hostName ?? assignment?.hostName ?? remoteStatus?.parsedEndpoint?.host;
            const port = entry?.port ?? assignment?.port ?? remoteStatus?.parsedEndpoint?.port;
            const endpointError = !entry && response && !hostName && response.status.trim().toLowerCase() !== 'stopped'
                ? { code: 'endpoint_missing', message: '云端沙箱 服务状态未返回可用 endpoint' }
                : undefined;
            return {
                serviceId,
                host,
                ...(name ? { name } : {}),
                ...(response?.gitee_repository?.trim() ? { giteeRepository: response.gitee_repository.trim() } : {}),
                ...(hostName ? { hostName } : {}),
                ...(port !== undefined ? { port } : {}),
                status: response?.status ?? 'unknown',
                endpoint: response?.endpoint,
                startedAt: response?.started_at,
                expiresAt: response?.expires_at,
                ...(response?.git_fin_status !== undefined ? { gitFinStatus: response.git_fin_status } : {}),
                ...(response?.renew_count !== undefined ? { renewCount: response.renew_count } : {}),
                containerType: response?.type ?? null,
                novncUrl: response?.novnc_url ?? null,
                ...(this.sessionCountCache.has(serviceId)
                    ? { sessionCount: this.sessionCountCache.get(serviceId) }
                    : {}),
                ...(response?.cpu_usage !== undefined ? { cpuUsage: response.cpu_usage } : {}),
                ...(response?.memory_usage !== undefined ? { memoryUsage: response.memory_usage } : {}),
                remote: true,
                ...(remoteStatus?.error || endpointError ? { error: remoteStatus?.error ?? endpointError } : {}),
            };
        });
        const remoteIdSet = new Set(remoteIds);
        for (const entry of entries.values()) {
            if (!remoteIdSet.has(entry.serviceId)) {
                states.push({
                    serviceId: entry.serviceId,
                    host: entry.host,
                    ...(entry.name ? { name: entry.name } : {}),
                    status: 'missing',
                    expiresAt: entry.expiresAt,
                    remote: false,
                });
            }
        }
        return states;
    }

    private updateSessionCountEligibility(
        remoteIds: string[],
        remoteStatuses: Map<string, RemoteStatusResult>,
    ): void {
        const nextEligible = new Set(remoteIds.filter(serviceId => {
            const response = remoteStatuses.get(serviceId)?.response;
            return response?.status.trim().toLowerCase() === 'running'
                && response.git_fin_status?.trim().toLowerCase() === 'initialized';
        }));

        for (const serviceId of this.sessionCountEligibility.keys()) {
            if (!nextEligible.has(serviceId)) {
                this.sessionCountEligibility.delete(serviceId);
                this.sessionCountCache.delete(serviceId);
            }
        }
        for (const serviceId of nextEligible) {
            if (!this.sessionCountEligibility.has(serviceId)) {
                this.sessionCountEligibility.set(serviceId, ++this.sessionCountGeneration);
            }
        }
    }

    private scheduleSessionCountRequests(
        result: ContainerSyncResult,
        userApi: UserRestApi | undefined,
    ): void {
        if (this.disposed || result.error || !userApi) {
            return;
        }

        for (const container of result.containers) {
            const generation = this.sessionCountEligibility.get(container.serviceId);
            if (generation === undefined || this.sessionCountRequests.has(container.serviceId)) {
                continue;
            }

            const request = Promise.resolve()
                .then(() => userApi.getSessionCount(container.serviceId))
                .then(count => this.publishSessionCount(container.serviceId, generation, count))
                .catch(() => this.publishSessionCount(container.serviceId, generation, undefined))
                .finally(() => {
                    if (this.sessionCountRequests.get(container.serviceId) === request) {
                        this.sessionCountRequests.delete(container.serviceId);
                    }
                });
            this.sessionCountRequests.set(container.serviceId, request);
        }
    }

    private publishSessionCount(
        serviceId: string,
        generation: number,
        count: SessionCountResponse | undefined,
    ): void {
        if (this.disposed || this.sessionCountEligibility.get(serviceId) !== generation) {
            return;
        }

        const previous = this.sessionCountCache.get(serviceId);
        if (count) {
            this.sessionCountCache.set(serviceId, count);
            if (previous && hasSameSessionCounts(previous, count)) {
                return;
            }
        } else {
            this.sessionCountCache.delete(serviceId);
            if (!previous) {
                return;
            }
        }

        try {
            this.onSessionCountUpdate?.(serviceId, count);
        } catch {
            // A sidebar listener must not turn a successful session request into an unhandled rejection.
        }
    }

    private localOnlyStates(entries: ContainerConfigEntry[], error: ContainerSyncError): SyncedContainer[] {
        return Array.from(indexEntries(entries).values(), entry => ({
            serviceId: entry.serviceId,
            host: entry.host,
            ...(entry.name ? { name: entry.name } : {}),
            ...(entry.hostName ? { hostName: entry.hostName } : {}),
            ...(entry.port !== undefined ? { port: entry.port } : {}),
            status: entry.expiresAt ? 'missing' : 'unknown',
            expiresAt: entry.expiresAt,
            remote: false,
            error,
        }));
    }

    private publishInitialLocalSnapshot(entries: ContainerConfigEntry[]): void {
        if (this.initialLocalSnapshotLoaded) {
            return;
        }
        this.initialLocalSnapshotLoaded = true;
        if (!entries.length) {
            return;
        }
        try {
            this.onSync?.({
                containers: Array.from(indexEntries(entries).values(), entry => ({
                    serviceId: entry.serviceId,
                    host: entry.host,
                    ...(entry.name ? { name: entry.name } : {}),
                    ...(entry.hostName ? { hostName: entry.hostName } : {}),
                    ...(entry.port !== undefined ? { port: entry.port } : {}),
                    status: entry.expiresAt ? 'missing' : 'syncing',
                    expiresAt: entry.expiresAt,
                    remote: false,
                })),
                changed: false,
            });
        } catch {
            // A sidebar listener must not prevent the backend sync from starting.
        }
    }

    private resultWithError(error: ContainerSyncError): ContainerSyncResult {
        return { containers: [], changed: false, error };
    }

    private disposedResult(): ContainerSyncResult {
        return this.resultWithError(DISPOSED_ERROR);
    }

    private assignHostNames(
        remoteIds: string[],
        remoteStatuses: Map<string, RemoteStatusResult>,
        localEntries: ContainerConfigEntry[],
    ): Map<string, HostAssignment> {
        const usedNames = new Set(localEntries.map(entry => entry.host).filter(host => host.trim()));
        const assignedNames = new Set<string>();

        const assignments = new Map<string, HostAssignment>();
        const localById = indexEntries(localEntries);
        for (const serviceId of remoteIds) {
            const localEntry = localById.get(serviceId);
            const remoteStatus = remoteStatuses.get(serviceId);
            const response = remoteStatus?.response;
            const hostName = remoteStatus?.parsedEndpoint?.host ?? localEntry?.hostName ?? localEntry?.host;
            const port = remoteStatus?.parsedEndpoint?.port ?? localEntry?.port;
            const baseName = localEntry?.name
                ?? (response
                    ? getContainerHostName(response.gitee_user, response.gitee_repository)
                    : localEntry?.host ?? DEFAULT_CONTAINER_HOST_NAME);
            const existingHost = localEntry?.host.trim();
            const host = existingHost && !assignedNames.has(normalizeHostName(existingHost))
                ? existingHost
                : getUniqueHostName(baseName, usedNames);
            assignedNames.add(normalizeHostName(host));
            assignments.set(serviceId, {
                host,
                name: getContainerNameForHost(baseName, host),
                ...(hostName ? { hostName } : {}),
                ...(port !== undefined ? { port } : {}),
            });
        }
        return assignments;
    }

    private reportInvalidEndpoint(serviceId: string, endpoint: string | null | undefined): void {
        const normalizedEndpoint = endpoint?.trim() ?? '';
        const key = `${serviceId}\u0000${normalizedEndpoint || '<missing>'}`;
        if (this.invalidEndpointNotifications.has(key)) {
            return;
        }
        this.invalidEndpointNotifications.add(key);
        try {
            this.onInvalidEndpoint?.({ serviceId, endpoint });
        } catch {
            // An error notification must not abort synchronization.
        }
    }

    private clearInvalidEndpointNotifications(serviceId: string): void {
        const prefix = `${serviceId}\u0000`;
        for (const key of this.invalidEndpointNotifications) {
            if (key.startsWith(prefix)) {
                this.invalidEndpointNotifications.delete(key);
            }
        }
    }

    private safeSettings(): RemoteSettings {
        try {
            return this.getSettings();
        } catch {
            return getRemoteSettings();
        }
    }
}

interface HostAssignment {
    host: string;
    name: string;
    hostName?: string;
    port?: number;
}

function indexEntries(entries: ContainerConfigEntry[]): Map<string, ContainerConfigEntry> {
    const result = new Map<string, ContainerConfigEntry>();
    for (const entry of entries) {
        if (!result.has(entry.serviceId)) {
            result.set(entry.serviceId, entry);
        }
    }
    return result;
}

/** Keeps each service's first position while retaining its last status record. */
export function uniqueServiceStatusesInOrder<T extends { service_id: string }>(containers: readonly T[]): T[] {
    const result = new Map<string, T>();
    for (const container of containers) {
        const serviceId = container.service_id;
        if (typeof serviceId !== 'string' || !serviceId.trim()) {
            continue;
        }
        result.set(serviceId, container);
    }
    return Array.from(result.values());
}

function hasSameSessionCounts(left: SessionCountResponse, right: SessionCountResponse): boolean {
    return left.total === right.total
        && left.idle === right.idle
        && left.busy === right.busy
        && left.retry === right.retry
        && left.unknown === right.unknown;
}

function compareExpiration(left: ContainerConfigEntry, right: ContainerConfigEntry): number {
    const leftTime = Date.parse(left.expiresAt ?? '');
    const rightTime = Date.parse(right.expiresAt ?? '');
    const normalizedLeft = Number.isNaN(leftTime) ? Number.NEGATIVE_INFINITY : leftTime;
    const normalizedRight = Number.isNaN(rightTime) ? Number.NEGATIVE_INFINITY : rightTime;
    return normalizedLeft - normalizedRight;
}

function normalizeHostName(hostName: string): string {
    return hostName.trim().toLocaleLowerCase();
}

function getSyncIntervalMs(seconds: number): number {
    return Math.max(1, Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 5_000);
}

function toSyncError(error: unknown, fallbackCode: string, fallbackMessage: string): ContainerSyncError {
    if (error instanceof RestClientError) {
        return { code: error.code, message: error.message };
    }
    if (error instanceof Error && error.message) {
        return { code: fallbackCode, message: error.message };
    }
    return { code: fallbackCode, message: fallbackMessage };
}

function throwMissingUserApi(): never {
    throw new Error('User REST API is not configured');
}
