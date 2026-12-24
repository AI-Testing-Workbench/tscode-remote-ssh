import type { ContainerStatusResponse, GitCredentialSubmitRequest, GitFailureStatus, GitStatus } from './api/models';
import { formatRestClientError, RestClientError, type GitRestApi } from './api/restClient';
import { GitConfigReader } from './gitConfig';
import { promptForGitCredentials } from './gitCredentialPrompt';

export type ContainerInitializationStatusResponse = Pick<ContainerStatusResponse, 'service_id' | 'status'>
    & Partial<Omit<ContainerStatusResponse, 'service_id' | 'status'>>;

export interface ContainerInitializationStatusReader {
    getContainer(serviceId: string): Promise<ContainerInitializationStatusResponse>;
}

export interface ContainerInitializationInput {
    serviceId: string;
    operatorUserId: string;
    statusReader?: ContainerInitializationStatusReader;
    signal?: AbortSignal;
    /** 创建响应可能不包含服务地址；码云状态进入 waiting 后读取实时状态。 */
    endpoint?: string | null;
}

export interface GitCredentialPromptContext {
    serviceId: string;
    operatorUserId: string;
    gitStatus: Extract<GitStatus, 'credential_required' | 'credential_rejected'>;
    signal?: AbortSignal;
}

export interface ContainerInitializationResult {
    serviceId: string;
    operatorUserId: string;
    container: ContainerInitializationStatusResponse;
    gitStatus: 'initialized';
    attempts: number;
}

export interface ContainerInitializationPollerOptions {
    userApi?: ContainerInitializationStatusReader;
    gitApi: Pick<GitRestApi, 'getGitState' | 'getGitStateV2' | 'submitGitCredential' | 'reportUserCancelled'
        | 'reportGitFailureV2' | 'reportUserCancelledV2'> & Partial<Pick<GitRestApi, 'reportGitFailure'>>;
    runGitClone?: (container: ContainerInitializationStatusResponse, signal?: AbortSignal) => Promise<void>;
    statusSyncInterval?: number;
    maxAttempts?: number;
    sleep?: (milliseconds: number, signal?: AbortSignal) => Promise<void>;
    credentialPrompt?: (context: GitCredentialPromptContext) => Promise<GitCredentialSubmitRequest | undefined>;
}

export interface ContainerInitializationRunner {
    initialize(input: ContainerInitializationInput): Promise<unknown>;
    cancel?(serviceId: string): void;
    registerCreation?(serviceId: string, cancel: () => void): () => void;
}

export function getInitializationResultContainer(value: unknown): ContainerInitializationStatusResponse | undefined {
    if (!isRecord(value) || !isRecord(value.container)) {
        return undefined;
    }
    const container = value.container;
    if (typeof container.service_id !== 'string' || typeof container.status !== 'string') {
        return undefined;
    }
    return container as unknown as ContainerInitializationStatusResponse;
}

export function formatContainerInitializationError(error: unknown): string {
    if (!(error instanceof ContainerInitializationError)) {
        return formatRestClientError(error);
    }

    const apiCode = error.cause instanceof RestClientError ? error.cause.code : undefined;
    const codeDetails = apiCode && apiCode !== error.code
        ? `错误码: ${error.code}，API错误码: ${apiCode}`
        : `错误码: ${error.code}`;
    return `${error.message}\n${codeDetails}`;
}

export function combineAbortSignals(...signals: Array<AbortSignal | undefined>): AbortSignal | undefined {
    const activeSignals = signals.filter((signal): signal is AbortSignal => signal !== undefined);
    if (activeSignals.length === 0) {
        return undefined;
    }
    if (activeSignals.length === 1) {
        return activeSignals[0];
    }

    const controller = new AbortController();
    const abort = (): void => controller.abort();
    for (const signal of activeSignals) {
        if (signal.aborted) {
            abort();
            break;
        }
        signal.addEventListener('abort', abort, { once: true });
    }
    return controller.signal;
}

export class ContainerInitializationError extends Error {
    public constructor(
        public readonly code: string,
        message: string,
        public readonly cause?: unknown,
    ) {
        super(message);
        this.name = 'ContainerInitializationError';
    }
}

const DEFAULT_STATUS_SYNC_INTERVAL_SECONDS = 5;
const DEFAULT_MAX_ATTEMPTS = 60;
const KNOWN_GIT_STATUSES = new Set<GitStatus>([
    'waiting',
    'starting',
    'credential_required',
    'credential_rejected',
    'processing',
    'initialized',
    'failed_timeout',
    'failed_max_attempts',
    'failed_unexpected_state',
    'failed_git',
    'failed_service',
    'failed_container',
    'failed_initialize',
    'failed_user_cancelled',
]);

export class ContainerInitializationPoller {
    private readonly userApi: ContainerInitializationStatusReader | undefined;
    private readonly gitApi: ContainerInitializationPollerOptions['gitApi'];
    private readonly runGitClone: ContainerInitializationPollerOptions['runGitClone'];
    private readonly intervalMilliseconds: number;
    private readonly maxAttempts: number;
    private readonly sleep: (milliseconds: number, signal?: AbortSignal) => Promise<void>;
    private readonly credentialPrompt: (context: GitCredentialPromptContext) => Promise<GitCredentialSubmitRequest | undefined>;
    private readonly inFlight = new Map<string, Promise<ContainerInitializationResult>>();
    private readonly cancellations = new Map<string, Set<AbortController>>();
    private readonly creationCancellations = new Map<string, Set<() => void>>();

    public constructor(options: ContainerInitializationPollerOptions) {
        this.userApi = options.userApi;
        this.gitApi = options.gitApi;
        this.runGitClone = options.runGitClone;
        this.intervalMilliseconds = normalizeInterval(options.statusSyncInterval);
        this.maxAttempts = normalizeMaxAttempts(options.maxAttempts);
        this.sleep = options.sleep ?? sleep;
        this.credentialPrompt = options.credentialPrompt ?? (context => promptForGitCredentials({
            identityReader: new GitConfigReader(),
            gitStatus: context.gitStatus,
            signal: context.signal,
        }));
    }

    public initialize(input: ContainerInitializationInput): Promise<ContainerInitializationResult> {
        let normalizedInput: ContainerInitializationInput;
        try {
            normalizedInput = normalizeInput(input);
        } catch (error) {
            return Promise.reject(error);
        }
        const key = `${normalizedInput.operatorUserId}\u0000${normalizedInput.serviceId}`;
        const existing = this.inFlight.get(key);
        if (existing) {
            return existing;
        }

        const controller = new AbortController();
        let controllers = this.cancellations.get(normalizedInput.serviceId);
        if (!controllers) {
            controllers = new Set();
            this.cancellations.set(normalizedInput.serviceId, controllers);
        }
        controllers.add(controller);
        const abort = (): void => controller.abort();
        if (normalizedInput.signal?.aborted) {
            abort();
        } else {
            normalizedInput.signal?.addEventListener('abort', abort, { once: true });
        }
        const pollInput = { ...normalizedInput, signal: controller.signal };
        const promise = this.poll(pollInput).finally(() => {
            normalizedInput.signal?.removeEventListener('abort', abort);
            if (this.inFlight.get(key) === promise) {
                this.inFlight.delete(key);
            }
            controllers?.delete(controller);
            if (controllers?.size === 0) {
                this.cancellations.delete(normalizedInput.serviceId);
            }
        });
        this.inFlight.set(key, promise);
        return promise;
    }

    public cancel(serviceId: string): void {
        for (const controller of this.cancellations.get(serviceId) ?? []) {
            controller.abort();
        }
        for (const cancel of this.creationCancellations.get(serviceId) ?? []) {
            cancel();
        }
    }

    public registerCreation(serviceId: string, cancel: () => void): () => void {
        let callbacks = this.creationCancellations.get(serviceId);
        if (!callbacks) {
            callbacks = new Set();
            this.creationCancellations.set(serviceId, callbacks);
        }
        callbacks.add(cancel);
        return () => {
            callbacks.delete(cancel);
            if (callbacks.size === 0 && this.creationCancellations.get(serviceId) === callbacks) {
                this.creationCancellations.delete(serviceId);
            }
        };
    }

    private async poll(input: ContainerInitializationInput): Promise<ContainerInitializationResult> {
        let lastContainer: ContainerInitializationStatusResponse | undefined;
        let gitClonePromise: Promise<{ error?: unknown }> | undefined;
        let gitCloneFailed = false;
        let gitCloneError: unknown;
        let serverFinalFailureObserved = false;
        let serverInitializationSucceeded = false;
        let pluginFailureReportAttempted = false;
        let reportFailureStatus: GitFailureStatus | undefined;
        let mode: 'unselected' | 'v1' | 'v2' = 'unselected';
        const gitCloneController = new AbortController();
        const gitCloneSignal = gitCloneController.signal;
        const statusReader = input.statusReader ?? this.userApi;
        const abortGitClone = () => gitCloneController.abort();
        if (input.signal?.aborted) {
            abortGitClone();
        } else {
            input.signal?.addEventListener('abort', abortGitClone, { once: true });
        }
        try {
            if (!statusReader) {
                throw new ContainerInitializationError('status_reader_missing', '创建码云初始化会话时缺少容器状态接口');
            }
            for (let attempt = 1; attempt <= this.maxAttempts; attempt += 1) {
                this.throwIfCancelled(input);
                let container: ContainerInitializationStatusResponse;
                try {
                    container = await this.awaitCancellable(statusReader.getContainer(input.serviceId), input);
                    lastContainer = container;
                } catch (error) {
                    this.throwIfCancelled(input);
                    if (attempt >= this.maxAttempts) {
                        throw this.maxAttemptsError(input, error);
                    }
                    await this.waitForNextAttempt(input);
                    continue;
                }
                this.throwIfCancelled(input);

                const normalStatus = normalizeText(container.status);
                const finalGitStatus = normalizeOptionalText(container.git_fin_status);
                if (normalStatus === 'failed') {
                    serverFinalFailureObserved = finalGitStatus?.startsWith('failed_') ?? false;
                    throw this.failure(
                        finalGitStatus?.startsWith('failed_') ? finalGitStatus : 'failed_container',
                        `服务 "${input.serviceId}" 初始化失败\n请联系支持团队解决`,
                    );
                }
                if (finalGitStatus?.startsWith('failed_')) {
                    serverFinalFailureObserved = true;
                    throw this.failure(finalGitStatus, `服务 "${input.serviceId}" 码云初始化失败\n请联系支持团队解决`);
                }
                if (finalGitStatus && finalGitStatus !== 'pending' && finalGitStatus !== 'initialized') {
                    throw this.failure('failed_unexpected_state', `服务 "${input.serviceId}" 返回了无法识别的码云状态\n请联系支持团队解决`);
                }
                if (mode === 'v1' && normalStatus === 'running' && finalGitStatus === 'initialized') {
                    serverInitializationSucceeded = true;
                    const cloneResult = await this.waitForGitClone(gitClonePromise, input);
                    if (gitCloneFailed || cloneResult.error !== undefined) {
                        throw this.failure('git_clone_execution_failed', `服务 "${input.serviceId}" 的码云初始化脚本执行失败`, cloneResult.error);
                    }
                    return {
                        serviceId: input.serviceId,
                        operatorUserId: input.operatorUserId,
                        container,
                        gitStatus: 'initialized',
                        attempts: attempt,
                    };
                }

                if (mode !== 'v1' || normalStatus === 'pending' || !finalGitStatus || finalGitStatus === 'pending') {
                    let gitStatus: string;
                    try {
                        if (mode !== 'v1') {
                            const selectingMode = mode === 'unselected';
                            gitStatus = normalizeGitStatus((await this.awaitCancellable(
                                this.gitApi.getGitStateV2(input.serviceId, input.operatorUserId), input,
                            )).git_status);
                            if (selectingMode && gitStatus === 'legacy_clone') {
                                mode = 'v1';
                                gitStatus = normalizeGitStatus((await this.awaitCancellable(
                                    this.gitApi.getGitState(input.serviceId, input.operatorUserId), input,
                                )).git_status);
                            } else if (selectingMode) {
                                mode = 'v2';
                            }
                        } else {
                            gitStatus = normalizeGitStatus((await this.awaitCancellable(
                                this.gitApi.getGitState(input.serviceId, input.operatorUserId), input,
                            )).git_status);
                        }
                    } catch (error) {
                        this.throwIfCancelled(input);
                        if (attempt >= this.maxAttempts) {
                            throw this.maxAttemptsError(input, error);
                        }
                        await this.waitForNextAttempt(input);
                        continue;
                    }
                    this.throwIfCancelled(input);

                    if (!isKnownGitStatus(gitStatus)) {
                        throw this.failure('failed_unexpected_state', `服务 "${input.serviceId}" 返回了无法识别的码云状态\n请联系支持团队解决`);
                    }
                    if (gitStatus.startsWith('failed_')) {
                        serverFinalFailureObserved = true;
                        throw this.failure(gitStatus, `服务 "${input.serviceId}" 码云初始化失败\n请联系支持团队解决`);
                    }
                    if (gitCloneFailed) {
                        throw this.failure('git_clone_execution_failed', `服务 "${input.serviceId}" 的码云初始化脚本执行失败`, gitCloneError);
                    }
                    if (gitStatus === 'initialized' && mode === 'v2') {
                        if (normalStatus === 'running' && finalGitStatus === 'initialized') {
                            serverInitializationSucceeded = true;
                            return { serviceId: input.serviceId, operatorUserId: input.operatorUserId, container, gitStatus: 'initialized', attempts: attempt };
                        }
                    } else if (gitStatus === 'waiting' && mode === 'v1' && !gitClonePromise) {
                        if (!this.runGitClone) {
                            throw this.failure('git_clone_runner_missing', `服务 "${input.serviceId}" 缺少码云初始化脚本执行器`);
                        }
                        if (!normalizeOptionalText(container.endpoint)) {
                            throw this.failure('container_endpoint_missing', `服务 "${input.serviceId}" 已就绪但未返回连接地址`);
                        }
                        gitClonePromise = Promise.resolve()
                            .then(() => {
                                this.throwIfCancelled(input);
                                return this.runGitClone!(container, gitCloneSignal);
                            })
                            .then(() => ({}), error => {
                                gitCloneFailed = true;
                                gitCloneError = error;
                                return { error };
                            });
                    }

                    if (mode === 'v1' && !gitClonePromise && !gitStatus.startsWith('failed_') && gitStatus !== 'waiting') {
                        throw this.failure('failed_unexpected_state', `服务 "${input.serviceId}" 在码云初始化脚本启动前返回了异常状态`);
                    }
                    if (gitStatus === 'credential_required' || gitStatus === 'credential_rejected') {
                        const credential = await this.awaitCancellable(this.credentialPrompt({
                            serviceId: input.serviceId,
                            operatorUserId: input.operatorUserId,
                            gitStatus,
                            signal: input.signal,
                        }), input);
                        this.throwIfCancelled(input);
                        if (credential === undefined) {
                            reportFailureStatus = 'failed_user_cancelled';
                            await this.reportUserCancelled(input, mode);
                            this.throwIfCancelled(input);
                            pluginFailureReportAttempted = true;
                            throw this.failure('failed_user_cancelled', `服务 "${input.serviceId}" 码云凭证输入已取消`);
                        }
                        if (!isValidCredential(credential)) {
                            throw this.failure('credential_invalid', `服务 "${input.serviceId}" 码云凭证不完整`);
                        }
                        try {
                            await this.awaitCancellable<unknown>(
                                this.gitApi.submitGitCredential(input.serviceId, input.operatorUserId, credential), input,
                            );
                        } catch (error) {
                            this.throwIfCancelled(input);
                            if (attempt >= this.maxAttempts) {
                                throw this.maxAttemptsError(input, error);
                            }
                            await this.waitForNextAttempt(input);
                            continue;
                        }
                        this.throwIfCancelled(input);
                    }
                }

                if (attempt < this.maxAttempts) {
                    await this.waitForNextAttempt(input);
                }
            }
            throw this.maxAttemptsError(input, lastContainer);
        } catch (error) {
            gitCloneController.abort();
            if (!serverFinalFailureObserved && !serverInitializationSucceeded && !pluginFailureReportAttempted) {
                reportFailureStatus ??= getInitializationFailureReportStatus(error);
                if (reportFailureStatus) {
                    try {
                        if (!input.signal?.aborted) {
                            const report = mode === 'v2'
                                ? this.gitApi.reportGitFailureV2(input.serviceId, input.operatorUserId, reportFailureStatus)
                                : mode === 'v1'
                                    ? this.gitApi.reportGitFailure?.(input.serviceId, input.operatorUserId, reportFailureStatus)
                                        ?? Promise.resolve()
                                    : Promise.resolve();
                            await this.awaitCancellable<unknown>(
                                report,
                                input,
                            );
                        }
                    } catch {
                        // Keep the original initialization error if the final status cannot be reported.
                    }
                }
            }
            this.throwIfCancelled(input);
            throw error;
        } finally {
            input.signal?.removeEventListener('abort', abortGitClone);
        }
    }

    private async waitForGitClone(
        promise: Promise<{ error?: unknown }> | undefined,
        input: ContainerInitializationInput,
    ): Promise<{ error?: unknown }> {
        this.throwIfCancelled(input);
        if (!promise) {
            throw this.failure('git_clone_not_started', `服务 "${input.serviceId}" 尚未启动码云初始化脚本`);
        }
        const result = await this.awaitCancellable(promise, input);
        this.throwIfCancelled(input);
        return result;
    }

    private async reportUserCancelled(input: ContainerInitializationInput, mode: 'unselected' | 'v1' | 'v2'): Promise<void> {
        try {
            if (mode === 'v2') {
                await this.awaitCancellable(
                    this.gitApi.reportUserCancelledV2(input.serviceId, input.operatorUserId), input,
                );
            } else if (mode === 'v1') {
                await this.awaitCancellable(
                    this.gitApi.reportUserCancelled(input.serviceId, input.operatorUserId), input,
                );
            } else {
                throw new Error('Git protocol has not been selected');
            }
        } catch {
            // Cancellation remains the user-visible outcome even if the report request fails.
        }
    }

    private async waitForNextAttempt(input: ContainerInitializationInput): Promise<void> {
        this.throwIfCancelled(input);
        await this.awaitCancellable(this.sleep(this.intervalMilliseconds, input.signal), input);
        this.throwIfCancelled(input);
    }

    private awaitCancellable<T>(promise: Promise<T>, input: ContainerInitializationInput): Promise<T> {
        this.throwIfCancelled(input);
        if (!input.signal) {
            return promise;
        }
        return new Promise<T>((resolve, reject) => {
            const onAbort = (): void => {
                input.signal?.removeEventListener('abort', onAbort);
                reject(this.failure('creation_cancelled', '当前创建流程已取消'));
            };
            input.signal?.addEventListener('abort', onAbort, { once: true });
            promise.then(value => {
                input.signal?.removeEventListener('abort', onAbort);
                if (input.signal?.aborted) {
                    onAbort();
                } else {
                    resolve(value);
                }
            }, error => {
                input.signal?.removeEventListener('abort', onAbort);
                if (input.signal?.aborted) {
                    reject(this.failure('creation_cancelled', '当前创建流程已取消'));
                } else {
                    reject(error);
                }
            });
        });
    }

    private throwIfCancelled(input: ContainerInitializationInput): void {
        if (input.signal?.aborted) {
            throw this.failure('creation_cancelled', '当前创建流程已取消');
        }
    }

    private maxAttemptsError(input: ContainerInitializationInput, cause: unknown): ContainerInitializationError {
        return this.failure(
            'failed_max_attempts',
            `服务 "${input.serviceId}" 码云初始化未在规定时间内完成\n请联系支持团队解决`,
            cause,
        );
    }

    private failure(code: string, message: string, cause?: unknown): ContainerInitializationError {
        return new ContainerInitializationError(code, message, cause);
    }
}

function normalizeInput(input: ContainerInitializationInput): ContainerInitializationInput {
    const serviceId = typeof input.serviceId === 'string' ? input.serviceId.trim() : '';
    const operatorUserId = typeof input.operatorUserId === 'string' ? input.operatorUserId.trim() : '';
    if (!serviceId) {
        throw new ContainerInitializationError('service_id_missing', '创建响应中缺少有效的服务编号');
    }
    if (!operatorUserId) {
        throw new ContainerInitializationError('user_id_missing', '创建码云初始化会话时缺少用户编号');
    }
    return { ...input, serviceId, operatorUserId };
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null;
}

function normalizeInterval(seconds: number | undefined): number {
    return Number.isFinite(seconds) && (seconds ?? 0) >= 0
        ? (seconds ?? 0) * 1_000
        : DEFAULT_STATUS_SYNC_INTERVAL_SECONDS * 1_000;
}

function normalizeMaxAttempts(value: number | undefined): number {
    return Number.isInteger(value) && (value ?? 0) > 0 ? value as number : DEFAULT_MAX_ATTEMPTS;
}

function normalizeText(value: string | null | undefined): string {
    return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function normalizeOptionalText(value: string | null | undefined): string | undefined {
    const normalized = normalizeText(value);
    return normalized || undefined;
}

function normalizeGitStatus(value: unknown): string {
    return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function getInitializationFailureReportStatus(error: unknown): GitFailureStatus | undefined {
    if (error instanceof RestClientError) {
        return 'failed_service';
    }
    if (!(error instanceof ContainerInitializationError)) {
        return 'failed_initialize';
    }

    switch (error.code) {
        case 'creation_cancelled':
            return undefined;
        case 'failed_timeout':
        case 'failed_max_attempts':
        case 'failed_unexpected_state':
        case 'failed_git':
        case 'failed_service':
        case 'failed_container':
        case 'failed_initialize':
        case 'failed_user_cancelled':
            return error.code;
        case 'status_reader_missing':
            return 'failed_service';
        case 'container_endpoint_missing':
            return 'failed_container';
        default:
            return 'failed_initialize';
    }
}

function isKnownGitStatus(value: string): value is GitStatus {
    return KNOWN_GIT_STATUSES.has(value as GitStatus);
}

function isValidCredential(value: unknown): value is GitCredentialSubmitRequest {
    return typeof value === 'object' && value !== null
        && 'type' in value && value.type === 'password'
        && 'git_username' in value
        && typeof value.git_username === 'string'
        && !!value.git_username.trim()
        && 'git_email' in value
        && typeof value.git_email === 'string'
        && 'git_password' in value
        && typeof value.git_password === 'string'
        && value.git_password.length > 0
        && 'persist' in value
        && typeof value.persist === 'boolean';
}

function sleep(milliseconds: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
        return Promise.reject(new ContainerInitializationError('creation_cancelled', '当前创建流程已取消'));
    }
    return new Promise((resolve, reject) => {
        const onAbort = (): void => {
            clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);
            reject(new ContainerInitializationError('creation_cancelled', '当前创建流程已取消'));
        };
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }, milliseconds);
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}
