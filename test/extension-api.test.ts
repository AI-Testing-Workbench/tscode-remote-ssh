import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
    createPublicUserContainerApi,
    PUBLIC_API_ERROR_CODES,
    PublicApiCallbackError,
} from '../src/api/publicApi';
import type { ContainerConfigEntry } from '../src/containerConfig';
import { FileSyncError } from '../src/api/fileSync';
import { ContainerInitializationError } from '../src/containerInitializationPoller';
import { RestClientError, UserRestApi } from '../src/api/restClient';
import * as vscode from './mocks/vscode';

describe('public user container API', () => {
    beforeEach(() => {
        vi.restoreAllMocks();
        vscode.window.showErrorMessage.mockReset();
        vscode.window.showInformationMessage.mockReset();
        vscode.window.createWebviewPanel.mockReset();
        vscode.window.withProgress.mockReset().mockImplementation((_options, task) => (
            task({ report: vi.fn() }, {} as never) as Promise<unknown>
        ));
        vscode.commands.executeCommand.mockReset();
        vscode.extensions.getExtension.mockReset();
    });

    it('opens the Remote Explorer sidebar without toggling it closed on repeat calls', async () => {
        const api = createApi(createUserApi());

        await api.revealSidebar();
        await api.revealSidebar();

        expect(vscode.commands.executeCommand).toHaveBeenCalledTimes(2);
        expect(vscode.commands.executeCommand).toHaveBeenNthCalledWith(1, 'workbench.view.remote');
        expect(vscode.commands.executeCommand).toHaveBeenNthCalledWith(2, 'workbench.view.remote');
    });

    it('keeps creation notifications disabled by default', async () => {
        const api = createApi(createUserApi());

        await api.createContainer({ plugin_id: 'example.plugin' });

        expect(vscode.window.withProgress).not.toHaveBeenCalled();
        expect(vscode.window.showInformationMessage).not.toHaveBeenCalled();
        expect(vscode.window.showErrorMessage).not.toHaveBeenCalled();
    });

    it('shows progress and success notifications when requested', async () => {
        const api = createApi(createUserApi());

        await api.createContainer({ plugin_id: 'example.plugin' }, { showNotifications: true });

        expect(vscode.window.withProgress).toHaveBeenCalledWith({
            title: '正在创建云端沙箱 服务...',
            location: vscode.ProgressLocation.Notification,
            cancellable: false,
        }, expect.any(Function));
        expect(vscode.window.showInformationMessage).toHaveBeenCalledWith('云端沙箱 服务创建成功');
        expect(vscode.window.showErrorMessage).not.toHaveBeenCalled();
    });

    it('shows cancellation as information while preserving the API rejection', async () => {
        const error = new ContainerInitializationError('creation_cancelled', '当前创建流程已取消');
        const api = createPublicUserContainerApi({
            userIdProvider: { getCurrentUserId: vi.fn(async () => 'user-1') },
            getSettings: () => settings('https://api.example.test'),
            userApiFactory: () => createUserApi(),
            initializationPoller: { initialize: vi.fn(async () => { throw error; }) },
        });

        await expect(api.createContainer({ plugin_id: 'example.plugin' }, { showNotifications: true })).rejects.toBe(error);
        expect(vscode.window.showInformationMessage).toHaveBeenCalledWith('云端沙箱 服务创建已取消');
        expect(vscode.window.showErrorMessage).not.toHaveBeenCalled();
    });

    it('shows a failure notification and preserves the original error when requested', async () => {
        const userApi = createUserApi();
        const error = new RestClientError('http', 'container_conflict', '云端沙箱 服务冲突', 409);
        vi.mocked(userApi.createContainer).mockRejectedValue(error);
        const api = createApi(userApi);

        await expect(api.createContainer(
            { plugin_id: 'example.plugin' },
            { showNotifications: true },
        )).rejects.toBe(error);

        expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(
            expect.stringContaining('云端沙箱 服务冲突'),
            { modal: true },
            '复制',
        );
        expect(vscode.window.showInformationMessage).not.toHaveBeenCalled();
    });

    it.each([false, true])('does not offer queueing to public callers (notifications: %s)', async showNotifications => {
        const userApi = createUserApi();
        const error = new RestClientError('http', 'container_global_limit_reached', '已达上限', 409, undefined,
            { method: 'POST', path: '/user/containers' });
        vi.mocked(userApi.createContainer).mockRejectedValue(error);

        await expect(createApi(userApi).createContainer({ plugin_id: 'example.plugin' }, { showNotifications })).rejects.toBe(error);
        expect(userApi.enqueueContainer).not.toHaveBeenCalled();
        expect(vscode.window.showInformationMessage).not.toHaveBeenCalled();
        expect(vscode.window.showErrorMessage).toHaveBeenCalledTimes(showNotifications ? 1 : 0);
    });

    it('shows a maintenance announcement instead of the creation error and preserves rejection', async () => {
        const userApi = createUserApi();
        const error = new RestClientError('http', 'CL_MAINTENANCE', '维护窗口公告', 512);
        vi.mocked(userApi.createContainer).mockRejectedValue(error);
        const api = createApi(userApi);

        await expect(api.createContainer(
            { plugin_id: 'example.plugin' },
            { showNotifications: true },
        )).rejects.toBe(error);

        expect(vscode.window.showInformationMessage).toHaveBeenCalledWith('TestAgent 云端沙箱 公告', {
            modal: true,
            detail: '维护窗口公告',
        });
        expect(vscode.window.createWebviewPanel).not.toHaveBeenCalled();
        expect(vscode.window.showErrorMessage).not.toHaveBeenCalled();
    });

    it('does not add a maintenance notification when public API notifications are disabled', async () => {
        const userApi = createUserApi();
        const error = new RestClientError('http', 'CL_MAINTENANCE', '静默公告', 512);
        vi.mocked(userApi.createContainer).mockRejectedValue(error);
        const api = createApi(userApi);

        await expect(api.createContainer(
            { plugin_id: 'example.plugin' },
            { showNotifications: false },
        )).rejects.toBe(error);

        expect(vscode.window.showInformationMessage).not.toHaveBeenCalled();
        expect(vscode.window.showErrorMessage).not.toHaveBeenCalled();
    });

    it('exposes only the versioned user API methods and fills the current user ID internally', async () => {
        const userApi = createUserApi();
        const userIdProvider = { getCurrentUserId: vi.fn(async () => 'user-1') };
        const userApiFactory = vi.fn(() => userApi);
        const api = createPublicUserContainerApi({
            userIdProvider,
            getSettings: () => settings('https://api.example.test'),
            userApiFactory,
        });

        await api.createContainer({ plugin_id: 'example.plugin', gitee_user: 'Alice' });
        await api.getActiveServiceIds({ container_type: 'autotest_cloud' });
        await api.getContainer('service-1');
        await api.checkAdmin();
        await api.startContainer('service-1');
        await api.stopContainer('service-1');
        await api.restartContainer('service-1');
        await api.deleteContainer('service-1');

        expect(Object.keys(api).sort()).toEqual([
            'checkAdmin',
            'createContainer',
            'deleteContainer',
            'getActiveServiceIds',
            'getContainer',
            'restartContainer',
            'revealSidebar',
            'startContainer',
            'stopContainer',
            'syncFiles',
        ]);
        expect((api as unknown as Record<string, unknown>).admin).toBeUndefined();
        expect((api as unknown as Record<string, unknown>).getContainerIds).toBeUndefined();
        expect((api as unknown as Record<string, unknown>).filebrowser).toBeUndefined();
        expect((api as unknown as Record<string, unknown>).ssh).toBeUndefined();
        expect(userApi.createContainer).toHaveBeenCalledWith({
            gitee_user: 'Alice',
            user_id: 'user-1',
        });
        expect(userApi.getContainerStatuses).toHaveBeenCalledWith({
            container_type: 'autotest_cloud',
            user_id: 'user-1',
        });
        expect(userApi.getContainer).toHaveBeenCalledWith('service-1');
        expect(userApi.checkAdmin).toHaveBeenCalledWith({ user_id: 'user-1' });
        expect(userApi.startContainer).toHaveBeenCalledWith('service-1');
        expect(userApi.stopContainer).toHaveBeenCalledWith('service-1');
        expect(userApi.restartContainer).toHaveBeenCalledWith('service-1');
        expect(userApi.deleteContainer).toHaveBeenCalledWith('service-1');
        expect(userApiFactory).toHaveBeenCalledTimes(8);
        expect(userIdProvider.getCurrentUserId).toHaveBeenCalledTimes(8);
    });

    it('forwards the complete user creation contract and exposes automation metadata', async () => {
        const userApi = createUserApi();
        vi.mocked(userApi.createContainer).mockResolvedValue({
            service_id: 'service-autotest',
            status: 'pending',
            auto_test_id: 'auto-17',
            source_business_id: 'business-9',
            task_type: 0,
        });
        const api = createApi(userApi);

        const created = await api.createContainer({
            plugin_id: 'example.plugin',
            type: 'autotest_cloud',
            from: 'source-service',
            skip_git: true,
            enable_testagent_auto_start: false,
            auto_test_id: 'auto-17',
            source_business_id: 'business-9',
            task_type: 0,
        });

        expect(userApi.createContainer).toHaveBeenCalledWith({
            user_id: 'user-1',
            type: 'autotest_cloud',
            from: 'source-service',
            skip_git: true,
            enable_testagent_auto_start: false,
            auto_test_id: 'auto-17',
            source_business_id: 'business-9',
            task_type: 0,
        });
        expect(created).toMatchObject({
            auto_test_id: 'auto-17',
            source_business_id: 'business-9',
            task_type: 0,
        });

        vi.mocked(userApi.getContainer).mockResolvedValue({
            ...containerStatus('service-autotest', 'running'),
            auto_test_id: 'auto-17',
            source_business_id: 'business-9',
            task_type: 0,
        });
        await expect(api.getContainer('service-autotest')).resolves.toMatchObject({
            auto_test_id: 'auto-17',
            source_business_id: 'business-9',
            task_type: 0,
        });
    });

    it('forwards each supported container type and source creation options', async () => {
        const userApi = createUserApi();
        const api = createApi(userApi);
        const types = ['testagent_cloud', 'testagent_cloud_chrome', 'autotest_cloud'] as const;

        for (const [index, type] of types.entries()) {
            await api.createContainer({
                plugin_id: 'example.plugin',
                type,
                from: `source-service-${index + 1}`,
                skip_git: true,
            });
        }

        expect(vi.mocked(userApi.createContainer).mock.calls.map(([request]) => request)).toEqual(
            types.map((type, index) => ({
                user_id: 'user-1',
                type,
                from: `source-service-${index + 1}`,
                skip_git: true,
            })),
        );
    });

    it('forwards skip_git without changing creation callback behavior', async () => {
        const userApi = createUserApi();
        vi.mocked(userApi.createContainer).mockResolvedValue({
            service_id: 'service-replaced',
            status: 'pending',
        } as never);
        const initializationPoller = {
            initialize: vi.fn(async () => ({ container: containerStatus('service-replaced', 'running', 'initialized') })),
        };
        const postCompleted = vi.fn();
        const gitInitialized = vi.fn();
        const containerPrepared = vi.fn();
        const api = createPublicUserContainerApi({
            userIdProvider: { getCurrentUserId: vi.fn(async () => 'user-1') },
            getSettings: () => settings('https://api.example.test'),
            userApiFactory: () => userApi,
            initializationPoller,
        });

        await api.createContainer({
            plugin_id: 'example.plugin',
            type: 'testagent_cloud',
            skip_git: true,
            callbacks: { postCompleted, gitInitialized, containerPrepared },
        });

        expect(userApi.createContainer).toHaveBeenCalledWith({
            user_id: 'user-1',
            type: 'testagent_cloud',
            skip_git: true,
        });
        expect(postCompleted).toHaveBeenCalledOnce();
        expect(initializationPoller.initialize).toHaveBeenCalledOnce();
        expect(gitInitialized).toHaveBeenCalledOnce();
        expect(containerPrepared).toHaveBeenCalledOnce();
    });

    it('rejects evaluation type creation before contacting the service', async () => {
        const userApi = createUserApi();
        const api = createApi(userApi);

        await expect(api.createContainer({
            plugin_id: 'example.plugin',
            type: 'evaluation_cloud',
        } as never)).rejects.toMatchObject({ code: PUBLIC_API_ERROR_CODES.INVALID_ARGUMENT });

        expect(userApi.createContainer).not.toHaveBeenCalled();
    });

    it('returns automation metadata from the final initialization status', async () => {
        const userApi = createUserApi();
        vi.mocked(userApi.createContainer).mockResolvedValue({
            service_id: 'service-autotest',
            status: 'pending',
            auto_test_id: 'auto-created',
            source_business_id: 'business-created',
            task_type: 0,
        });
        const initializationPoller = {
            initialize: vi.fn(async () => ({
                container: {
                    ...containerStatus('service-autotest', 'running', 'initialized'),
                    auto_test_id: 'auto-final',
                    source_business_id: 'business-final',
                    task_type: 6,
                },
            })),
        };
        const api = createPublicUserContainerApi({
            userIdProvider: { getCurrentUserId: vi.fn(async () => 'user-1') },
            getSettings: () => settings('https://api.example.test'),
            userApiFactory: () => userApi,
            initializationPoller,
        });

        const created = await api.createContainer({ plugin_id: 'example.plugin', type: 'autotest_cloud' });

        expect(created).toMatchObject({
            status: 'running',
            auto_test_id: 'auto-final',
            source_business_id: 'business-final',
            task_type: 6,
        });
    });

    it('keeps sidebar order and the final status for duplicate service IDs', async () => {
        const userApi = createUserApi();
        vi.mocked(userApi.getContainerStatuses).mockResolvedValue({
            containers: [
                { ...containerStatus('service-z', 'running'), container_id: 'physical-z-first' },
                { ...containerStatus('service-b', 'stopped'), container_id: 'physical-b-first' },
                { ...containerStatus('service-a', 'running'), container_id: 'physical-a' },
                { ...containerStatus('service-z', 'stopped'), container_id: 'physical-z-last' },
                { ...containerStatus('service-b', 'RUNNING'), container_id: 'physical-b-last' },
                { ...containerStatus('', 'running'), container_id: 'physical-empty' },
            ] as never,
        });
        const api = createApi(userApi);

        await expect(api.getActiveServiceIds()).resolves.toEqual({
            service_ids: ['service-b', 'service-a'],
        });
    });

    it('rejects a missing current user before making a REST request', async () => {
        const userApiFactory = vi.fn(() => createUserApi());
        const api = createPublicUserContainerApi({
            userIdProvider: { getCurrentUserId: vi.fn(async () => '') },
            getSettings: () => settings('https://api.example.test'),
            userApiFactory,
        });

        await expect(api.getActiveServiceIds()).rejects.toMatchObject({
            name: 'PublicApiError',
            kind: 'configuration',
            code: PUBLIC_API_ERROR_CODES.USER_ID_MISSING,
            message: '未获取到当前用户 ID',
        });
        expect(userApiFactory).not.toHaveBeenCalled();
    });

    it('requires plugin_id and never sends plugin_id, callbacks, or a runtime user_id to REST', async () => {
        const userApi = createUserApi();
        const api = createApi(userApi);
        const callback = vi.fn((container: ContainerConfigEntry) => container.serviceId);
        vi.mocked(userApi.createContainer).mockResolvedValue({
            service_id: 'service-created-1',
            container_id: 'physical-created-1',
            status: 'pending',
            api_token: 'read-only-token',
            plugin_id: 'echoed.plugin',
            user_id: 'echoed-user',
        } as never);

        await expect(api.createContainer({} as never)).rejects.toMatchObject({
            code: PUBLIC_API_ERROR_CODES.INVALID_ARGUMENT,
            message: 'plugin_id 不能为空',
        });
        const created = await api.createContainer({
            plugin_id: 'example.plugin',
            callbacks: { postCompleted: callback },
            user_id: 'attacker-user',
            gitee_repository: 'repo',
        } as never);

        expect(userApi.createContainer).toHaveBeenCalledWith({
            gitee_repository: 'repo',
            user_id: 'user-1',
        });
        expect(callback).toHaveBeenCalledOnce();
        expect(callback).toHaveBeenCalledWith(expect.objectContaining({
            serviceId: 'service-created-1',
            host: 'sandbox',
        }));
        expect(created).not.toHaveProperty('plugin_id');
        expect(created).not.toHaveProperty('user_id');
        expect(created).not.toHaveProperty('container_id');
        expect(created).toHaveProperty('api_token', 'read-only-token');
    });

    it('adds a Host collision suffix to the configured display name', async () => {
        const userApi = createUserApi();
        vi.mocked(userApi.createContainer).mockResolvedValue({
            service_id: 'service-created-1',
            status: 'running',
            endpoint: '10.1.2.3:22',
            auto_test_id: null,
            source_business_id: null,
            task_type: null,
        });
        const containerPrepared = vi.fn();
        const api = createPublicUserContainerApi({
            userIdProvider: { getCurrentUserId: vi.fn(async () => 'user-1') },
            getSettings: () => settings('https://api.example.test'),
            userApiFactory: () => userApi,
            containerConfig: {
                read: vi.fn(async () => ({ config: {} as never, originalText: '' })),
                list: vi.fn(() => [{ serviceId: 'existing-service', host: 'alice/repo' }]),
            },
        });

        await api.createContainer({
            plugin_id: 'example.plugin',
            gitee_user: 'alice',
            gitee_repository: 'repo',
            callbacks: { containerPrepared },
        });

        expect(containerPrepared).toHaveBeenCalledWith(expect.objectContaining({
            host: 'alice/repo(1)',
            name: 'alice/repo(1)',
        }));
    });

    it('returns the admin limit mode through a zero-argument public method', async () => {
        const userApi = createUserApi();
        vi.mocked(userApi.checkAdmin).mockResolvedValue({ admin: false, limit: 'repository' });
        const api = createApi(userApi);

        await expect(api.checkAdmin()).resolves.toEqual({ admin: false, limit: 'repository' });
        expect(userApi.checkAdmin).toHaveBeenCalledWith({ user_id: 'user-1' });
    });

    it('waits for initialization and invokes each creation callback in order', async () => {
        const userApi = createUserApi();
        vi.mocked(userApi.createContainer).mockResolvedValue({
            service_id: 'service-created-1',
            container_id: 'physical-created-1',
            status: 'pending',
            api_token: 'created-token',
        } as never);
        const calls: string[] = [];
        const postCompleted = vi.fn((container: ContainerConfigEntry) => { calls.push(`postCompleted:${container.serviceId}`); });
        const gitInitialized = vi.fn((container: ContainerConfigEntry) => { calls.push(`gitInitialized:${container.serviceId}`); });
        const containerPrepared = vi.fn((container: ContainerConfigEntry) => { calls.push(`containerPrepared:${container.serviceId}`); });
        const initializationPoller = {
            initialize: vi.fn(async () => {
                calls.push('git-poll-start');
                return {
                    container: {
                        ...containerStatus('service-created-1', 'running', 'initialized'),
                        api_token: 'initialized-token',
                    },
                };
            }),
        };
        const api = createPublicUserContainerApi({
            userIdProvider: { getCurrentUserId: vi.fn(async () => 'user-1') },
            getSettings: () => settings('https://api.example.test'),
            userApiFactory: () => userApi,
            initializationPoller,
        });

        await expect(api.createContainer({
            plugin_id: 'example.plugin',
            callbacks: {
                postCompleted,
                gitInitialized,
                containerPrepared,
            },
        })).resolves.toMatchObject({ status: 'running', api_token: 'initialized-token' });

        expect(calls).toEqual([
            'postCompleted:service-created-1',
            'git-poll-start',
            'gitInitialized:service-created-1',
            'containerPrepared:service-created-1',
        ]);
        expect(postCompleted).toHaveBeenCalledWith(expect.objectContaining({ serviceId: 'service-created-1', host: 'sandbox' }));
        expect(gitInitialized).toHaveBeenCalledWith(expect.objectContaining({
            serviceId: 'service-created-1',
            hostName: '127.0.0.1',
            port: 22,
        }));
        expect(containerPrepared).toHaveBeenCalledWith(expect.objectContaining({
            serviceId: 'service-created-1',
            hostName: '127.0.0.1',
            port: 22,
        }));
        expect(initializationPoller.initialize).toHaveBeenCalledWith(expect.objectContaining({ serviceId: 'service-created-1' }));
        expect(initializationPoller.initialize).toHaveBeenCalledOnce();
        expect(userApi.deleteContainer).not.toHaveBeenCalled();
    });

    it('cancels a pending postCompleted callback before deleting and ends creation immediately', async () => {
        const userApi = createUserApi();
        let finishCallback!: () => void;
        let lateSyncError: unknown;
        const fileSync = { syncFiles: vi.fn(async () => ({
            direction: 'upload' as const,
            copied: 1,
            skipped: 0,
            deleted: 0,
            bytesTransferred: 1,
            complete: true,
        })) };
        const callback = vi.fn(async (container: ContainerConfigEntry) => {
            await new Promise<void>(resolve => { finishCallback = resolve; });
            try {
                await api.syncFiles('/workspace/file', `${container.serviceId}:/workspace/file`);
            } catch (error) {
                lateSyncError = error;
            }
        });
        const cancel = vi.fn();
        const initializationPoller = {
            initialize: vi.fn(async () => ({ container: containerStatus('service-1', 'running', 'initialized') })),
            cancel,
        };
        const api = createPublicUserContainerApi({
            userIdProvider: { getCurrentUserId: vi.fn(async () => 'user-1') },
            getSettings: () => settings('https://api.example.test'),
            userApiFactory: () => userApi,
            initializationPoller,
            fileSync,
        });

        const creating = api.createContainer({ plugin_id: 'example.plugin', callbacks: { postCompleted: callback } });
        await vi.waitFor(() => expect(callback).toHaveBeenCalledOnce());
        await api.deleteContainer('service-1');
        await expect(creating).rejects.toBeInstanceOf(ContainerInitializationError);
        await expect(creating).rejects.toMatchObject({ code: 'creation_cancelled' });
        expect(cancel).toHaveBeenCalledWith('service-1');
        expect(userApi.deleteContainer).toHaveBeenCalledOnce();
        expect(initializationPoller.initialize).not.toHaveBeenCalled();

        finishCallback();
        await vi.waitFor(() => expect(lateSyncError).toMatchObject({ code: 'sync_stage_invalid' }));
        expect(userApi.deleteContainer).toHaveBeenCalledOnce();
        expect(initializationPoller.initialize).not.toHaveBeenCalled();
        expect(fileSync.syncFiles).not.toHaveBeenCalled();
    });

    it('allows shared poller cancellation to end postCompleted before initialization', async () => {
        const userApi = createUserApi();
        const callbacks = new Set<() => void>();
        const initializationPoller = {
            initialize: vi.fn(),
            registerCreation: vi.fn((_serviceId: string, cancel: () => void) => {
                callbacks.add(cancel);
                return () => callbacks.delete(cancel);
            }),
            cancel: vi.fn((serviceId: string) => {
                if (serviceId === 'service-1') {
                    callbacks.forEach(cancel => cancel());
                }
            }),
        };
        let finishCallback!: () => void;
        const api = createPublicUserContainerApi({
            userIdProvider: { getCurrentUserId: vi.fn(async () => 'user-1') },
            getSettings: () => settings('https://api.example.test'),
            userApiFactory: () => userApi,
            initializationPoller,
        });

        const creating = api.createContainer({
            plugin_id: 'example.plugin',
            callbacks: { postCompleted: () => new Promise<void>(resolve => { finishCallback = resolve; }) },
        });
        await vi.waitFor(() => expect(finishCallback).toBeTypeOf('function'));
        initializationPoller.cancel('service-1');
        await expect(creating).rejects.toMatchObject({ code: 'creation_cancelled' });
        expect(initializationPoller.initialize).not.toHaveBeenCalled();
        finishCallback();
    });

    it('cancels creation context even when the REST delete fails', async () => {
        const userApi = createUserApi();
        let finishCallback!: () => void;
        const cancel = vi.fn();
        const initializationPoller = { initialize: vi.fn(), cancel };
        const api = createPublicUserContainerApi({
            userIdProvider: { getCurrentUserId: vi.fn(async () => 'user-1') },
            getSettings: () => settings('https://api.example.test'),
            userApiFactory: () => userApi,
            initializationPoller,
        });
        vi.mocked(userApi.deleteContainer).mockRejectedValueOnce(new Error('delete failed'));
        const creating = api.createContainer({
            plugin_id: 'example.plugin',
            callbacks: { postCompleted: () => new Promise<void>(resolve => { finishCallback = resolve; }) },
        });
        await vi.waitFor(() => expect(finishCallback).toBeTypeOf('function'));

        await expect(api.deleteContainer('service-1')).rejects.toThrow('delete failed');
        expect(cancel).toHaveBeenCalledWith('service-1');
        await expect(creating).rejects.toMatchObject({ name: 'ContainerInitializationError', code: 'creation_cancelled' });
        finishCallback();
    });

    it('does not start a callback when cancellation wins while resolving its container entry', async () => {
        const userApi = createUserApi();
        let finishRead!: () => void;
        const callback = vi.fn();
        const containerConfig = {
            read: vi.fn(() => new Promise<{ config: never; originalText: string }>(resolve => { finishRead = () => resolve({ config: {} as never, originalText: '' }); })),
            list: vi.fn(() => []),
        };
        const api = createPublicUserContainerApi({
            userIdProvider: { getCurrentUserId: vi.fn(async () => 'user-1') },
            getSettings: () => settings('https://api.example.test'),
            userApiFactory: () => userApi,
            containerConfig,
        });

        const creating = api.createContainer({ plugin_id: 'example.plugin', callbacks: { postCompleted: callback } });
        await vi.waitFor(() => expect(finishRead).toBeTypeOf('function'));
        await api.deleteContainer('service-1');
        await expect(creating).rejects.toMatchObject({ code: 'creation_cancelled' });
        finishRead();
        await Promise.resolve();
        expect(callback).not.toHaveBeenCalled();
    });

    it('cancels every concurrent creation context sharing a service ID', async () => {
        const userApi = createUserApi();
        const finishes: Array<() => void> = [];
        const callback = vi.fn(() => new Promise<void>(resolve => { finishes.push(resolve); }));
        const api = createApi(userApi);

        const first = api.createContainer({ plugin_id: 'example.plugin', callbacks: { postCompleted: callback } });
        const second = api.createContainer({ plugin_id: 'example.plugin', callbacks: { postCompleted: callback } });
        await vi.waitFor(() => expect(finishes).toHaveLength(2));
        await api.deleteContainer('service-1');
        await expect(first).rejects.toMatchObject({ code: 'creation_cancelled' });
        await expect(second).rejects.toMatchObject({ code: 'creation_cancelled' });
        expect(userApi.deleteContainer).toHaveBeenCalledOnce();
        finishes.forEach(finish => finish());
    });

    it('uses the same config-shaped callback entry and refreshes it from the create endpoint', async () => {
        const userApi = createUserApi();
        vi.mocked(userApi.createContainer).mockResolvedValue({
            service_id: 'service-created-1',
            status: 'running',
            endpoint: '10.1.2.3:3022',
            expires_at: '2030-01-01T00:00:00Z',
            auto_test_id: null,
            source_business_id: null,
            task_type: null,
        });
        const configuredEntry: ContainerConfigEntry = {
            serviceId: 'service-created-1',
            host: 'configured-alias',
            name: 'Friendly container',
            hostName: 'old-address',
            port: 22,
            expiresAt: '2029-01-01T00:00:00Z',
        };
        const containerConfig = {
            read: vi.fn(async () => ({ config: {} as never, originalText: '' })),
            list: vi.fn(() => [configuredEntry]),
        };
        const containerPrepared = vi.fn();
        const api = createPublicUserContainerApi({
            userIdProvider: { getCurrentUserId: vi.fn(async () => 'user-1') },
            getSettings: () => settings('https://api.example.test'),
            userApiFactory: () => userApi,
            containerConfig,
        });

        await api.createContainer({
            plugin_id: 'example.plugin',
            callbacks: { containerPrepared },
        });

        expect(containerPrepared).toHaveBeenCalledWith({
            ...configuredEntry,
            hostName: '10.1.2.3',
            port: 3022,
            expiresAt: '2030-01-01T00:00:00Z',
        });
    });

    it('allows callback-context sync only from containerPrepared', async () => {
        const userApi = createUserApi();
        const fileSync = { syncFiles: vi.fn(async () => ({
            direction: 'upload' as const,
            copied: 1,
            skipped: 0,
            deleted: 0,
            bytesTransferred: 12,
            complete: true,
        })) };
        const initializationPoller = {
            initialize: vi.fn(async () => ({ container: containerStatus('service-1', 'running', 'initialized') })),
        };
        const api = createPublicUserContainerApi({
            userIdProvider: { getCurrentUserId: vi.fn(async () => 'user-1') },
            getSettings: () => settings('https://api.example.test'),
            userApiFactory: () => userApi,
            initializationPoller,
            fileSync,
        });

        await api.createContainer({
            plugin_id: 'example.plugin',
            callbacks: {
                containerPrepared: async container => {
                    await api.syncFiles('/workspace/local.txt', `${container.serviceId}:/workspace/remote.txt`);
                },
            },
        });

        expect(fileSync.syncFiles).toHaveBeenCalledWith(
            '/workspace/local.txt',
            'service-1:/workspace/remote.txt',
            undefined,
            undefined,
            expect.objectContaining({
                serviceId: 'service-1',
                hostName: '127.0.0.1',
                port: 22,
            }),
        );
        expect(userApi.deleteContainer).not.toHaveBeenCalled();
    });

    it('rejects sync from earlier callbacks and applies callback cleanup', async () => {
        const userApi = createUserApi();
        const initializationPoller = { initialize: vi.fn() };
        const api = createPublicUserContainerApi({
            userIdProvider: { getCurrentUserId: vi.fn(async () => 'user-1') },
            getSettings: () => settings('https://api.example.test'),
            userApiFactory: () => userApi,
            initializationPoller,
        });

        await expect(api.createContainer({
            plugin_id: 'example.plugin',
            callbacks: {
                postCompleted: async container => {
                    await api.syncFiles('/workspace/local.txt', `${container.serviceId}:/workspace/remote.txt`);
                },
            },
        }, { showNotifications: true })).rejects.toMatchObject({
            name: 'PublicApiCallbackError',
            stage: 'postCompleted',
            serviceId: 'service-1',
            originalError: expect.objectContaining({ code: PUBLIC_API_ERROR_CODES.SYNC_STAGE_INVALID }),
        });

        expect(initializationPoller.initialize).not.toHaveBeenCalled();
        expect(userApi.deleteContainer).toHaveBeenCalledOnce();
        expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(
            expect.stringContaining('sync_stage_invalid'),
            { modal: true },
            '复制',
        );
    });

    it('also rejects callback-context sync from gitInitialized', async () => {
        const userApi = createUserApi();
        const initializationPoller = {
            initialize: vi.fn(async () => ({ container: containerStatus('service-1', 'running', 'initialized') })),
        };
        const api = createPublicUserContainerApi({
            userIdProvider: { getCurrentUserId: vi.fn(async () => 'user-1') },
            getSettings: () => settings('https://api.example.test'),
            userApiFactory: () => userApi,
            initializationPoller,
        });

        await expect(api.createContainer({
            plugin_id: 'example.plugin',
            callbacks: {
                gitInitialized: async container => {
                    await api.syncFiles('/workspace/local.txt', `${container.serviceId}:/workspace/remote.txt`);
                },
                containerPrepared: vi.fn(),
            },
        })).rejects.toMatchObject({
            name: 'PublicApiCallbackError',
            stage: 'gitInitialized',
            originalError: expect.objectContaining({ code: PUBLIC_API_ERROR_CODES.SYNC_STAGE_INVALID }),
        });

        expect(userApi.deleteContainer).toHaveBeenCalledOnce();
    });

    it('displays an awaited prepared sync failure before deleting', async () => {
        const userApi = createUserApi();
        const syncError = new FileSyncError('sftp_unavailable', 'SSH 身份验证失败');
        const fileSync = { syncFiles: vi.fn(async () => { throw syncError; }) };
        const initializationPoller = {
            initialize: vi.fn(async () => ({ container: containerStatus('service-1', 'running', 'initialized') })),
        };
        const api = createPublicUserContainerApi({
            userIdProvider: { getCurrentUserId: vi.fn(async () => 'user-1') },
            getSettings: () => settings('https://api.example.test'),
            userApiFactory: () => userApi,
            initializationPoller,
            fileSync,
        });

        await expect(api.createContainer({
            plugin_id: 'example.plugin',
            callbacks: {
                containerPrepared: async container => {
                    await api.syncFiles('/workspace/local.txt', `${container.serviceId}:/workspace/remote.txt`);
                },
            },
        }, { showNotifications: true })).rejects.toMatchObject({
            name: 'PublicApiCallbackError',
            stage: 'containerPrepared',
            serviceId: 'service-1',
            originalError: syncError,
        });

        expect(userApi.deleteContainer).toHaveBeenCalledOnce();
        expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(
            expect.stringContaining('[sftp_unavailable] FileSyncError: SSH 身份验证失败'),
            { modal: true },
            '复制',
        );
    });

    it('ignores the removed pre-response callback stage', async () => {
        const userApi = createUserApi();
        const postSent = vi.fn();
        const api = createApi(userApi);

        await api.createContainer({
            plugin_id: 'example.plugin',
            callbacks: { postSent } as never,
        });

        expect(postSent).not.toHaveBeenCalled();
    });

    it('deletes the created container exactly once when a callback fails and preserves both errors', async () => {
        const userApi = createUserApi();
        const callbackError = new Error('callback failed');
        const cleanupError = new Error('cleanup failed');
        vi.mocked(userApi.createContainer).mockResolvedValue({
            service_id: 'service-callback-failure',
            container_id: 'physical-callback-failure',
            status: 'pending',
        } as never);
        vi.mocked(userApi.deleteContainer).mockRejectedValue(cleanupError);
        vscode.extensions.getExtension.mockReturnValue({
            packageJSON: { displayName: 'Example Plugin' },
        } as never);
        const logger = { error: vi.fn() };
        const api = createPublicUserContainerApi({
            userIdProvider: { getCurrentUserId: vi.fn(async () => 'user-1') },
            getSettings: () => settings('https://api.example.test'),
            userApiFactory: () => userApi,
            logger,
        });

        const creating = api.createContainer({
            plugin_id: 'example.plugin',
            callbacks: { postCompleted: vi.fn(() => { throw callbackError; }) },
        });
        await expect(creating).rejects.toBeInstanceOf(PublicApiCallbackError);
        await expect(creating).rejects.toMatchObject({
            pluginId: 'example.plugin',
            pluginName: 'Example Plugin',
            stage: 'postCompleted',
            serviceId: 'service-callback-failure',
            originalError: callbackError,
            cause: callbackError,
            cleanupError,
        });
        expect(userApi.deleteContainer).toHaveBeenCalledOnce();
        expect(userApi.deleteContainer).toHaveBeenCalledWith('service-callback-failure');
        expect(userApi.deleteContainer).not.toHaveBeenCalledWith('physical-callback-failure');
        expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('Example Plugin'), expect.objectContaining({
            originalError: callbackError,
            cleanupError,
        }));
        expect(vscode.window.showErrorMessage).not.toHaveBeenCalled();
    });

    it('shows one detailed callback failure notification when requested', async () => {
        const userApi = createUserApi();
        const api = createApi(userApi);

        await expect(api.createContainer({
            plugin_id: 'example.plugin',
            callbacks: { postCompleted: () => { throw new Error('callback failed'); } },
        }, { showNotifications: true })).rejects.toBeInstanceOf(PublicApiCallbackError);

        expect(vscode.window.showErrorMessage).toHaveBeenCalledOnce();
        expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(
            expect.stringContaining('callback failed'),
            { modal: true },
            '复制',
        );
    });

    it.each([false, true])('preserves callback cleanup and announcement notification setting %s', async showNotifications => {
        const userApi = createUserApi();
        const api = createApi(userApi);
        const announcement = new RestClientError('http', 'CL_MAINTENANCE', '维护公告', 512);

        await expect(api.createContainer({
            plugin_id: 'example.plugin',
            callbacks: { postCompleted: () => { throw announcement; } },
        }, { showNotifications })).rejects.toMatchObject({ cause: announcement });

        expect(userApi.deleteContainer).toHaveBeenCalledWith('service-1');
        expect(vscode.window.showErrorMessage).not.toHaveBeenCalled();
        if (showNotifications) {
            expect(vscode.window.showInformationMessage).toHaveBeenCalledWith('TestAgent 云端沙箱 公告', {
                modal: true,
                detail: '维护公告',
            });
        } else {
            expect(vscode.window.showInformationMessage).not.toHaveBeenCalled();
        }
    });

    it('adds the configured Name to public status and falls back to Host for old entries', async () => {
        const userApi = createUserApi();
        vi.mocked(userApi.getContainer).mockResolvedValue({
            ...containerStatus('service-1', 'running'),
            container_id: 'physical-1',
            name: 'backend-name',
            user_id: 'backend-user',
            api_token: 'read-only-token',
            gitee_url: 'https://gitee.com/alice/repo',
            gitee_branch: 'main',
        } as never);
        const config = {
            read: vi.fn(async () => ({ config: {} as never, originalText: '' })),
            list: vi.fn(() => [{ serviceId: 'service-1', host: 'legacy-host' }]),
        };
        const api = createPublicUserContainerApi({
            userIdProvider: { getCurrentUserId: vi.fn(async () => 'user-1') },
            getSettings: () => settings('https://api.example.test'),
            userApiFactory: () => userApi,
            containerConfig: config,
        });

        await expect(api.getContainer('service-1')).resolves.toMatchObject({
            name: 'legacy-host',
            api_token: 'read-only-token',
            gitee_url: 'https://gitee.com/alice/repo',
            gitee_branch: 'main',
        });
        await expect(api.getContainer('service-1')).resolves.not.toHaveProperty('user_id');
        await expect(api.getContainer('service-1')).resolves.not.toHaveProperty('container_id');
    });

    it('preserves REST errors for callers to identify', async () => {
        const restError = new RestClientError('http', 'container_conflict', '云端沙箱 服务冲突', 409);
        const userApi = createUserApi();
        vi.spyOn(userApi, 'createContainer').mockRejectedValue(restError);
        const api = createApi(userApi);

        await expect(api.createContainer({ plugin_id: 'example.plugin' })).rejects.toBe(restError);
    });
});

function createApi(userApi: UserRestApi) {
    return createPublicUserContainerApi({
        userIdProvider: { getCurrentUserId: vi.fn(async () => 'user-1') },
        getSettings: () => settings('https://api.example.test'),
        userApiFactory: () => userApi,
    });
}

function createUserApi(): UserRestApi {
    return {
        createContainer: vi.fn(async () => ({
            service_id: 'service-1',
            status: 'pending',
            auto_test_id: null,
            source_business_id: null,
            task_type: null,
        })),
        enqueueContainer: vi.fn(),
        listWaitingQueue: vi.fn(),
        deleteWaitingQueue: vi.fn(),
        getServiceIds: vi.fn(async () => ({ service_ids: ['service-1'] })),
        getContainerFiles: vi.fn(async () => ({ containers: [] })),
        getGiteeUrlHistory: vi.fn(async () => ({ gitee_urls: [] })),
        getContainerStatuses: vi.fn(async () => ({ containers: [] })),
        getContainer: vi.fn(async () => containerStatus('service-1', 'running')),
        getSessionCount: vi.fn(async () => ({ total: 0, idle: 0, busy: 0, retry: 0, unknown: 0 })),
        checkAdmin: vi.fn(async () => ({ admin: false, limit: 'user' as const })),
        startContainer: vi.fn(async () => undefined),
        stopContainer: vi.fn(async () => undefined),
        restartContainer: vi.fn(async () => undefined),
        deleteContainer: vi.fn(async () => undefined),
    };
}

function containerStatus(serviceId: string, status: string, git_fin_status?: string) {
    return {
        service_id: serviceId,
        status,
        endpoint: '127.0.0.1:22',
        ...(git_fin_status ? { git_fin_status } : {}),
        gitee_user: '',
        gitee_repository: '',
        gitee_url: '',
        gitee_branch: null,
        auto_test_id: null,
        source_business_id: null,
        task_type: null,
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
