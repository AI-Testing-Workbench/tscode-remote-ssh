import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ContainerConfig } from '../src/containerConfig';
import { ContainerSync, getHostFromEndpoint, getUniqueHostName } from '../src/containerSync';
import { ContainerOperationRegistry } from '../src/containerOperations';
import { RestClientError, UserRestApi } from '../src/api/restClient';
import { ContainerStatusResponse } from '../src/api/models';
import { REMOTE_SETTING_DEFAULTS } from '../src/settings';

const temporaryDirectories: string[] = [];

afterEach(async () => {
    vi.useRealTimers();
    while (temporaryDirectories.length) {
        const directory = temporaryDirectories.pop();
        if (directory) {
            await fs.rm(directory, { recursive: true, force: true });
        }
    }
});

describe('ContainerSync', () => {
    it('adds remote containers, deduplicates IDs, and accepts a missing stopped endpoint', async () => {
        const store = await createStore();
        const getContainerStatuses = vi.fn(async () => ({
            containers: [
                status('container-1', 'running', '10.0.0.1:22', 'alice', 'repo'),
                status('container-1', 'running', '10.0.0.1:22', 'alice', 'repo'),
                status('container-2', 'stopped', null, '', ''),
            ],
        }));
        const sync = createSync(store, { getContainerStatuses }, {
            skipKnownHostsCheck: true,
        });

        const result = await sync.sync();

        expect(getContainerStatuses).toHaveBeenCalledOnce();
        expect(result.changed).toBe(true);
        expect(result.containers).toEqual([
            {
                serviceId: 'container-1',
                host: 'alice/repo',
                name: 'alice/repo',
                giteeRepository: 'repo',
                hostName: '10.0.0.1',
                port: 22,
                status: 'running',
                endpoint: '10.0.0.1:22',
                startedAt: undefined,
                expiresAt: undefined,
                containerType: null,
                novncUrl: null,
                remote: true,
            },
            {
                serviceId: 'container-2',
                host: 'sandbox',
                name: 'sandbox',
                status: 'stopped',
                endpoint: null,
                startedAt: undefined,
                expiresAt: undefined,
                containerType: null,
                novncUrl: null,
                remote: true,
            },
        ]);

        const text = await fs.readFile(store.filePath, 'utf8');
        expect(text).toContain('Host alice/repo');
        expect(text).toContain('Name alice/repo');
        expect(text).toContain('HostName 10.0.0.1');
        expect(text).toContain('User root');
        expect(text).not.toContain('container-2');
        expect(text).toContain('StrictHostKeyChecking no');
        expect(text).toContain('UserKnownHostsFile /dev/null');
    });

    it('publishes eligible session counts asynchronously without waiting for the count endpoint', async () => {
        const store = await createStore();
        let resolveCount: ((count: { total: number; idle: number; busy: number; retry: number; unknown: number }) => void) | undefined;
        const getSessionCount = vi.fn(() => new Promise<{ total: number; idle: number; busy: number; retry: number; unknown: number }>(resolve => {
            resolveCount = resolve;
        }));
        const onSync = vi.fn();
        const onSessionCountUpdate = vi.fn();
        const sync = createSync(store, {
            getContainerStatuses: async () => ({ containers: [{
                ...status('session-1', 'running', '10.0.0.1:22', '', ''),
                git_fin_status: 'initialized',
            }] }),
            getSessionCount,
        }, {}, undefined, onSync, undefined, onSessionCountUpdate);

        const result = await sync.sync();

        expect(result.containers[0].sessionCount).toBeUndefined();
        await vi.waitFor(() => expect(getSessionCount).toHaveBeenCalledWith('session-1'));
        expect(onSync).toHaveBeenCalledOnce();
        expect(onSessionCountUpdate).not.toHaveBeenCalled();

        const count = { total: 3, idle: 1, busy: 1, retry: 1, unknown: 0 };
        resolveCount?.(count);
        await vi.waitFor(() => expect(onSessionCountUpdate).toHaveBeenCalledWith('session-1', count));
    });

    it('requests session counts only for running services with initialized Git state', async () => {
        const store = await createStore();
        const getSessionCount = vi.fn(async () => ({ total: 0, idle: 0, busy: 0, retry: 0, unknown: 0 }));
        const sync = createSync(store, {
            getContainerStatuses: async () => ({ containers: [
                { ...status('pending-git', 'running', '10.0.0.1:22', '', ''), git_fin_status: 'pending' },
                status('missing-git', 'running', '10.0.0.3:22', '', ''),
                { ...status('stopped', 'stopped', null, '', ''), git_fin_status: 'initialized' },
                { ...status('failed', 'failed', '10.0.0.2:22', '', ''), git_fin_status: 'initialized' },
            ] }),
            getSessionCount,
        });

        await sync.sync();
        await Promise.resolve();

        expect(getSessionCount).not.toHaveBeenCalled();
    });

    it('ignores a pending session count after the service disappears from the remote catalog', async () => {
        const store = await createStore();
        let serviceExists = true;
        let resolveCount: ((count: { total: number; idle: number; busy: number; retry: number; unknown: number }) => void) | undefined;
        const getSessionCount = vi.fn(() => new Promise<{ total: number; idle: number; busy: number; retry: number; unknown: number }>(resolve => {
            resolveCount = resolve;
        }));
        const onSessionCountUpdate = vi.fn();
        const sync = createSync(store, {
            getContainerStatuses: async () => ({
                containers: serviceExists ? [{
                    ...status('session-removed', 'running', '10.0.0.1:22', '', ''),
                    git_fin_status: 'initialized',
                }] : [],
            }),
            getSessionCount,
        }, {}, undefined, undefined, undefined, onSessionCountUpdate);

        await sync.sync();
        await vi.waitFor(() => expect(getSessionCount).toHaveBeenCalledOnce());
        serviceExists = false;
        const removed = await sync.sync();
        resolveCount?.({ total: 1, idle: 1, busy: 0, retry: 0, unknown: 0 });
        await Promise.resolve();

        expect(removed.containers[0]).toMatchObject({ serviceId: 'session-removed', status: 'missing' });
        expect(removed.containers[0].sessionCount).toBeUndefined();
        expect(onSessionCountUpdate).not.toHaveBeenCalled();
    });

    it('clears a cached session count when its refresh request fails', async () => {
        const store = await createStore();
        const count = { total: 1, idle: 1, busy: 0, retry: 0, unknown: 0 };
        const getSessionCount = vi.fn()
            .mockResolvedValueOnce(count)
            .mockRejectedValueOnce(new Error('session count unavailable'));
        const onSync = vi.fn();
        const onSessionCountUpdate = vi.fn();
        const sync = createSync(store, {
            getContainerStatuses: async () => ({ containers: [{
                ...status('session-failure', 'running', '10.0.0.1:22', '', ''),
                git_fin_status: 'initialized',
            }] }),
            getSessionCount,
        }, {}, undefined, onSync, undefined, onSessionCountUpdate);

        await sync.sync();
        await vi.waitFor(() => expect(onSessionCountUpdate).toHaveBeenCalledWith('session-failure', count));
        await sync.sync();
        await vi.waitFor(() => expect(onSessionCountUpdate).toHaveBeenLastCalledWith('session-failure', undefined));
        expect(onSync.mock.calls[1][0].containers[0].sessionCount).toEqual(count);
    });

    it('ignores stale session count results after initialization eligibility is lost', async () => {
        const store = await createStore();
        let initialized = true;
        let resolveCount: ((count: { total: number; idle: number; busy: number; retry: number; unknown: number }) => void) | undefined;
        const getSessionCount = vi.fn(() => new Promise<{ total: number; idle: number; busy: number; retry: number; unknown: number }>(resolve => {
            resolveCount = resolve;
        }));
        const onSessionCountUpdate = vi.fn();
        const sync = createSync(store, {
            getContainerStatuses: async () => ({ containers: [{
                ...status('session-stale', 'running', '10.0.0.1:22', '', ''),
                git_fin_status: initialized ? 'initialized' : 'pending',
            }] }),
            getSessionCount,
        }, {}, undefined, undefined, undefined, onSessionCountUpdate);

        await sync.sync();
        await vi.waitFor(() => expect(getSessionCount).toHaveBeenCalledOnce());
        initialized = false;
        const ineligible = await sync.sync();
        resolveCount?.({ total: 1, idle: 1, busy: 0, retry: 0, unknown: 0 });
        await Promise.resolve();

        expect(ineligible.containers[0].sessionCount).toBeUndefined();
        expect(onSessionCountUpdate).not.toHaveBeenCalled();
    });

    it('deduplicates in-flight session requests and ignores results after disposal', async () => {
        const store = await createStore();
        let resolveCount: ((count: { total: number; idle: number; busy: number; retry: number; unknown: number }) => void) | undefined;
        const getSessionCount = vi.fn(() => new Promise<{ total: number; idle: number; busy: number; retry: number; unknown: number }>(resolve => {
            resolveCount = resolve;
        }));
        const onSessionCountUpdate = vi.fn();
        const sync = createSync(store, {
            getContainerStatuses: async () => ({ containers: [{
                ...status('session-disposed', 'running', '10.0.0.1:22', '', ''),
                git_fin_status: 'initialized',
            }] }),
            getSessionCount,
        }, {}, undefined, undefined, undefined, onSessionCountUpdate);

        await sync.sync();
        await vi.waitFor(() => expect(getSessionCount).toHaveBeenCalledOnce());
        await sync.sync();
        expect(getSessionCount).toHaveBeenCalledOnce();
        sync.dispose();
        resolveCount?.({ total: 1, idle: 1, busy: 0, retry: 0, unknown: 0 });
        await Promise.resolve();

        expect(onSessionCountUpdate).not.toHaveBeenCalled();
    });

    it('keeps remote response order and appends local history in SSH config order', async () => {
        const store = await createStore();
        const document = await store.read();
        store.upsertContainer(document.config, { serviceId: 'history-z', host: 'history-z' });
        store.upsertContainer(document.config, { serviceId: 'history-a', host: 'history-a' });
        await store.write(document);

        const sync = createSync(store, {
            getContainerStatuses: vi.fn(async () => ({
                containers: [
                    status('remote-z', 'running', '10.0.0.9:22', '', ''),
                    status('remote-a', 'running', '10.0.0.1:22', '', ''),
                    status('remote-z', 'stopped', '10.0.0.9:22', '', ''),
                ],
            })),
        });

        const result = await sync.sync();

        expect(result.containers.map(container => container.serviceId)).toEqual([
            'remote-z',
            'remote-a',
            'history-z',
            'history-a',
        ]);
        expect(result.containers.slice(0, 2).map(container => container.status)).toEqual(['stopped', 'running']);
    });

    it('writes the current SSH username when the username setting is blank', async () => {
        const store = await createStore();
        const document = await store.read();
        store.upsertContainer(document.config, { serviceId: 'legacy', host: 'legacy-host' });
        await store.write(document);

        const sync = createSync(store, emptyBatch(), { userName: '' });

        await sync.sync();

        expect(await fs.readFile(store.filePath, 'utf8')).toContain(`User ${os.userInfo().username}`);
    });

    it('propagates API resource usage values, including unavailable metrics', async () => {
        const store = await createStore();
        const sync = createSync(store, {
            getContainerStatuses: vi.fn(async () => ({
                containers: [{
                    service_id: 'service-usage',
                    status: 'running',
                    endpoint: '10.0.0.4:22',
                    cpu_usage: 12.5,
                    memory_usage: null,
                    gitee_user: '',
                    gitee_repository: '',
                    gitee_url: '',
                    gitee_branch: null,
                    auto_test_id: null,
                    source_business_id: null,
                    task_type: null,
                }],
            })),
        });

        const result = await sync.sync();

        expect(result.containers[0]).toMatchObject({
            cpuUsage: 12.5,
            memoryUsage: null,
        });
    });

    it('marks missing containers with ExpiresAt and removes it when they return', async () => {
        const store = await createStore();
        const initial = await store.read();
        store.upsertContainer(initial.config, { serviceId: 'service-3', host: '10.0.0.3' });
        await store.write(initial);

        let present = false;
        const sync = createSync(store, {
            getContainerStatuses: vi.fn(async () => ({
                containers: present
                    ? [status('service-3', 'running', '10.0.0.3:22', '', '')]
                    : [],
            })),
        }, {
            skipKnownHostsCheck: false,
        });

        const missing = await sync.sync();
        expect(missing.containers).toEqual([{
            serviceId: 'service-3',
            host: '10.0.0.3',
            name: '10.0.0.3',
            status: 'missing',
            expiresAt: '2026-09-01T00:00:00.000Z',
            remote: false,
        }]);
        expect((await fs.readFile(store.filePath, 'utf8'))).toContain('ExpiresAt 2026-09-01T00:00:00.000Z');

        present = true;
        const returned = await sync.sync();
        expect(returned.containers[0]).toMatchObject({
            serviceId: 'service-3',
            host: '10.0.0.3',
            hostName: '10.0.0.3',
            port: 22,
            status: 'running',
            remote: true,
        });
        expect((await fs.readFile(store.filePath, 'utf8'))).not.toMatch(/^\s*ExpiresAt\s/m);
    });

    it('cleans only the oldest history entries and keeps all history when the limit is zero', async () => {
        const store = await createStore();
        const document = await store.read();
        store.upsertContainer(document.config, { serviceId: 'service-oldest', host: '10.0.0.10', expiresAt: '2026-01-01T00:00:00.000Z' });
        store.upsertContainer(document.config, { serviceId: 'service-middle', host: '10.0.0.11', expiresAt: '2026-02-01T00:00:00.000Z' });
        store.upsertContainer(document.config, { serviceId: 'service-newest', host: '10.0.0.12', expiresAt: '2026-03-01T00:00:00.000Z' });
        await store.write(document);

        const userApi = {
            getContainerStatuses: vi.fn(async () => ({ containers: [] })),
        } as unknown as UserRestApi;
        const sync = new ContainerSync({
            config: store,
            userIdProvider: { getCurrentUserId: async () => 'user-1' },
            userApi,
            getSettings: () => ({
                backendApiUrl: 'http://api.example.test',
                userName: 'root',
                skipKnownHostsCheck: false,
                historyLimit: 2,
                statusSyncInterval: 5,
                debug: false,
                disableClientValidation: true,
            }),
            now: () => new Date('2026-09-01T00:00:00.000Z'),
        });

        await sync.sync();
        const afterCleanup = await store.read();
        expect(store.list(afterCleanup.config).map(entry => entry.serviceId)).toEqual(['service-middle', 'service-newest']);

        const unlimitedSync = new ContainerSync({
            config: store,
            userIdProvider: { getCurrentUserId: async () => 'user-1' },
            userApi,
            getSettings: () => ({
                backendApiUrl: 'http://api.example.test',
                userName: 'root',
                skipKnownHostsCheck: false,
                historyLimit: 0,
                statusSyncInterval: 5,
                debug: false,
                disableClientValidation: true,
            }),
            now: () => new Date('2026-09-01T00:00:00.000Z'),
        });
        await unlimitedSync.sync();
        expect(store.list((await store.read()).config).map(entry => entry.serviceId)).toEqual(['service-middle', 'service-newest']);
    });

    it('surfaces a batch status failure as a sync error', async () => {
        const store = await createStore();
        const sync = createSync(store, {
            getContainerStatuses: vi.fn(async () => {
                throw new RestClientError('http', 'backend_error', '云端沙箱 服务异常', 502);
            }),
        });

        const result = await sync.sync();

        expect(result.error).toMatchObject({ code: 'backend_error' });
        expect(result.containers).toEqual([]);
    });

    it('publishes local services as syncing before requesting remote status', async () => {
        const store = await createStore();
        const document = await store.read();
        store.upsertContainer(document.config, {
            serviceId: 'service-local-1',
            host: 'local-service',
            hostName: '10.0.0.1',
            port: 22,
        });
        await store.write(document);

        let resolveUserId: ((userId: string) => void) | undefined;
        let resolveStatuses: ((value: { containers: ContainerStatusResponse[] }) => void) | undefined;
        const getCurrentUserId = vi.fn(() => new Promise<string>(resolve => {
            resolveUserId = resolve;
        }));
        const getContainerStatuses = vi.fn(() => new Promise<{ containers: ContainerStatusResponse[] }>(resolve => {
            resolveStatuses = resolve;
        }));
        const onSync = vi.fn();
        const sync = new ContainerSync({
            config: store,
            userIdProvider: { getCurrentUserId },
            userApi: { getContainerStatuses } as unknown as UserRestApi,
            getSettings: () => ({
                backendApiUrl: 'http://api.example.test',
                userName: 'root',
                skipKnownHostsCheck: true,
                historyLimit: 5,
                statusSyncInterval: 5,
                debug: false,
                disableClientValidation: true,
            }),
            onSync,
        });

        const pending = sync.sync();
        await vi.waitFor(() => expect(onSync).toHaveBeenCalledOnce());
        expect(onSync).toHaveBeenCalledWith({
            containers: [{
                serviceId: 'service-local-1',
                host: 'local-service',
                name: 'local-service',
                hostName: '10.0.0.1',
                port: 22,
                status: 'syncing',
                expiresAt: undefined,
                remote: false,
            }],
            changed: false,
        });
        expect(getContainerStatuses).not.toHaveBeenCalled();

        resolveUserId?.('user-1');
        await vi.waitFor(() => expect(getContainerStatuses).toHaveBeenCalledOnce());
        resolveStatuses?.({ containers: [status('service-local-1', 'running', '10.0.0.1:22', '', '')] });

        const result = await pending;
        expect(result.containers[0]).toMatchObject({
            serviceId: 'service-local-1',
            status: 'running',
            remote: true,
        });
        expect(onSync).toHaveBeenCalledTimes(2);
    });

    it('removes legacy ContainerId entries before publishing the initial snapshot', async () => {
        const store = await createStore();
        await fs.writeFile(store.filePath, [
            'Host legacy-service',
            '\tContainerId legacy-1',
            '\tName legacy-service',
            '',
            'Host service-only',
            '\tServiceId service-1',
            '',
            'Host ordinary',
            '\tHostName ordinary.example.com',
            '',
        ].join('\n'));
        const onSync = vi.fn();
        const sync = createSync(store, emptyBatch(), {}, undefined, onSync);

        await sync.sync();

        expect(onSync).toHaveBeenCalledTimes(2);
        expect(JSON.stringify(onSync.mock.calls[0][0])).toContain('service-1');
        expect(JSON.stringify(onSync.mock.calls[0][0])).not.toContain('legacy-1');
        const text = await fs.readFile(store.filePath, 'utf8');
        expect(text).not.toContain('ContainerId legacy-1');
        expect(text).not.toContain('Host legacy-service');
        expect(text).toContain('Host service-only');
        expect(text).toContain('ServiceId service-1');
        expect(text).toContain('Host ordinary');
        expect(text).toContain('HostName ordinary.example.com');
    });

    it('recovers on the next sync after a transient status failure', async () => {
        const store = await createStore();
        let calls = 0;
        const getContainerStatuses = vi.fn(async () => {
            calls += 1;
            if (calls === 1) {
                throw new Error('temporary network failure');
            }
            return { containers: [status('container-1', 'running', '10.0.0.1:22', '', '')] };
        });
        const sync = createSync(store, { getContainerStatuses });

        const first = await sync.sync();
        const second = await sync.sync();

        expect(first.error?.code).toBe('sync_failed');
        expect(second.error).toBeUndefined();
        expect(second.containers).toHaveLength(1);
        expect(store.list((await store.read()).config).map(entry => entry.serviceId)).toEqual(['container-1']);
    });

    it('does not call the API for an empty URL or empty user ID', async () => {
        const store = await createStore();
        const getContainerStatuses = vi.fn();
        const userApi = { getContainerStatuses } as unknown as UserRestApi;
        const emptyUrl = new ContainerSync({
            config: store,
            userIdProvider: { getCurrentUserId: vi.fn(async () => 'user-1') },
            userApi,
            getSettings: () => ({ userName: 'root', backendApiUrl: '', skipKnownHostsCheck: true, historyLimit: 5, statusSyncInterval: 5, debug: false, disableClientValidation: true }),
        });
        expect((await emptyUrl.sync()).error?.code).toBe('api_url_missing');
        expect(getContainerStatuses).not.toHaveBeenCalled();

        const emptyUser = new ContainerSync({
            config: store,
            userIdProvider: { getCurrentUserId: vi.fn(async () => '') },
            userApi,
            getSettings: () => ({ userName: 'root', backendApiUrl: 'http://api.example.test', skipKnownHostsCheck: true, historyLimit: 5, statusSyncInterval: 5, debug: false, disableClientValidation: true }),
        });
        expect((await emptyUser.sync()).error?.code).toBe('user_id_missing');
        expect(getContainerStatuses).not.toHaveBeenCalled();
    });

    it('creates unique descriptive Host aliases from Gitee fields', async () => {
        const store = await createStore();
        const sync = createSync(store, {
            getContainerStatuses: vi.fn(async () => ({
                containers: [
                    status('one', 'running', '10.0.0.1:22', 'alice', 'repo'),
                    status('two', 'running', '10.0.0.2:22', 'alice', 'repo'),
                    status('three', 'running', '10.0.0.3:22', '', ''),
                ],
            })),
        });

        const result = await sync.sync();

        expect(result.containers.map(container => container.host)).toEqual([
            'alice/repo',
            'alice/repo(1)',
            'sandbox',
        ]);
        expect(result.containers.map(container => container.name)).toEqual([
            'alice/repo',
            'alice/repo(1)',
            'sandbox',
        ]);
        const text = await fs.readFile(store.filePath, 'utf8');
        expect(text).toContain('Host alice/repo\n');
        expect(text).toContain('Host alice/repo(1)\n');
        expect(text).toContain('Name alice/repo\n');
        expect(text).toContain('Name alice/repo(1)\n');
        expect(text).toContain('Host sandbox\n');
        expect((await store.read()).config.filter(line => line.type === 1 && 'config' in line)).toHaveLength(3);
    });

    it('keeps existing Host aliases when a new duplicate service appears', async () => {
        const store = await createStore();
        let containers = [
            status('one', 'running', '10.0.0.1:22', 'alice', 'repo'),
            status('two', 'running', '10.0.0.2:22', 'alice', 'repo'),
        ];
        const sync = createSync(store, {
            getContainerStatuses: vi.fn(async () => ({ containers })),
        });

        await sync.sync();
        containers = [
            status('two', 'running', '10.0.0.2:22', 'alice', 'repo'),
            status('one', 'running', '10.0.0.1:22', 'alice', 'repo'),
            status('three', 'running', '10.0.0.3:22', 'alice', 'repo'),
        ];

        const result = await sync.sync();

        expect(new Map(result.containers.map(container => [container.serviceId, container.host]))).toEqual(new Map([
            ['one', 'alice/repo'],
            ['two', 'alice/repo(1)'],
            ['three', 'alice/repo(2)'],
        ]));
        expect(new Map(result.containers.map(container => [container.serviceId, container.name]))).toEqual(new Map([
            ['one', 'alice/repo'],
            ['two', 'alice/repo(1)'],
            ['three', 'alice/repo(2)'],
        ]));
    });

    it('repairs duplicate Host aliases already present in the config', async () => {
        const store = await createStore();
        const document = await store.read();
        store.upsertContainer(document.config, { serviceId: 'one', host: 'alice/repo' });
        store.upsertContainer(document.config, { serviceId: 'two', host: 'alice/repo' });
        await store.write(document);

        const sync = createSync(store, {
            getContainerStatuses: vi.fn(async () => ({
                containers: [
                    status('one', 'running', '10.0.0.1:22', 'alice', 'repo'),
                    status('two', 'running', '10.0.0.2:22', 'alice', 'repo'),
                ],
            })),
        });

        const result = await sync.sync();

        expect(result.containers.map(container => container.host)).toEqual([
            'alice/repo',
            'alice/repo(1)',
        ]);
        expect(result.containers.map(container => container.name)).toEqual([
            'alice/repo',
            'alice/repo(1)',
        ]);
        expect((await store.read()).config.filter(line => line.type === 1 && 'config' in line)).toHaveLength(2);
    });

    it('repairs an unsuffixed Name when its Host already has a collision suffix', async () => {
        const store = await createStore();
        const document = await store.read();
        store.upsertContainer(document.config, { serviceId: 'one', host: 'alice/repo', name: 'alice/repo' });
        store.upsertContainer(document.config, { serviceId: 'two', host: 'alice/repo(1)', name: 'alice/repo' });
        await store.write(document);

        const sync = createSync(store, {
            getContainerStatuses: vi.fn(async () => ({
                containers: [
                    status('one', 'running', '10.0.0.1:22', 'alice', 'repo'),
                    status('two', 'running', '10.0.0.2:22', 'alice', 'repo'),
                ],
            })),
        });

        const result = await sync.sync();

        expect(result.containers.map(container => container.name)).toEqual([
            'alice/repo',
            'alice/repo(1)',
        ]);
        expect(store.list((await store.read()).config).map(entry => entry.name)).toEqual([
            'alice/repo',
            'alice/repo(1)',
        ]);
    });

    it('adds a suffix when an existing Host differs only by case or whitespace', () => {
        expect(getUniqueHostName('alice/repo', new Set([' Alice/Repo ']))).toBe('alice/repo(1)');
        expect(getUniqueHostName('alice/repo', new Set(['alice/repo', 'alice/repo(2)']))).toBe('alice/repo(3)');
        expect(getUniqueHostName('alice/repo', new Set(['alice/repo(1)', 'alice/repo(2)']))).toBe('alice/repo(3)');
    });

    it('allows a missing endpoint only for stopped services and reports invalid endpoints once', async () => {
        const store = await createStore();
        const onInvalidEndpoint = vi.fn();
        const sync = new ContainerSync({
            config: store,
            userIdProvider: { getCurrentUserId: async () => 'user-1' },
            userApi: {
                getContainerStatuses: vi.fn(async () => ({
                    containers: [{
                        service_id: 'service-invalid',
                        status: 'running',
                        endpoint: 'example.com:22',
                        gitee_user: 'alice',
                        gitee_repository: 'repo',
                        gitee_url: 'https://gitee.com',
                        gitee_branch: 'main',
                    }, {
                        service_id: 'service-stopped-invalid',
                        status: 'stopped',
                        endpoint: 'example.com:22',
                        gitee_user: 'alice',
                        gitee_repository: 'repo',
                        gitee_url: 'https://gitee.com',
                        gitee_branch: 'main',
                    }, {
                        service_id: 'service-stopped-no-endpoint',
                        status: 'stopped',
                        endpoint: null,
                        gitee_user: 'alice',
                        gitee_repository: 'repo',
                        gitee_url: 'https://gitee.com',
                        gitee_branch: 'main',
                    }],
                })),
            } as unknown as UserRestApi,
            getSettings: () => ({
                backendApiUrl: 'http://api.example.test',
                userName: 'root',
                skipKnownHostsCheck: true,
                historyLimit: 5,
                statusSyncInterval: 5,
                debug: false,
                disableClientValidation: true,
            }),
            onInvalidEndpoint,
        });

        const first = await sync.sync();
        const second = await sync.sync();

        expect(first.containers[0]).toMatchObject({
            serviceId: 'service-invalid',
            host: 'alice/repo',
            status: 'running',
            error: {
                code: 'invalid_endpoint',
            },
        });
        expect(first.containers[1]).toMatchObject({
            serviceId: 'service-stopped-invalid',
            status: 'stopped',
            error: { code: 'invalid_endpoint' },
        });
        expect(first.containers[2]).toMatchObject({
            serviceId: 'service-stopped-no-endpoint',
            status: 'stopped',
            remote: true,
        });
        expect(first.containers[2].error).toBeUndefined();
        expect(second.containers[0]).toMatchObject({ error: { code: 'invalid_endpoint' } });
        expect(onInvalidEndpoint).toHaveBeenCalledTimes(2);
        expect(onInvalidEndpoint).toHaveBeenCalledWith({ serviceId: 'service-invalid', endpoint: 'example.com:22' });
        expect(onInvalidEndpoint).toHaveBeenCalledWith({ serviceId: 'service-stopped-invalid', endpoint: 'example.com:22' });
        expect((await fs.readFile(store.filePath, 'utf8'))).not.toContain('ServiceId service-invalid');
        expect((await fs.readFile(store.filePath, 'utf8'))).not.toContain('ServiceId service-stopped-no-endpoint');
    });

    it('deduplicates missing endpoint notifications until a valid endpoint returns', async () => {
        const store = await createStore();
        const onInvalidEndpoint = vi.fn();
        let endpoint: string | null | undefined = null;
        const sync = createSync(store, {
            getContainerStatuses: vi.fn(async () => ({
                containers: [status('service-running', 'running', endpoint, 'alice', 'repo')],
            })),
        }, {}, undefined, undefined, onInvalidEndpoint);

        const result = await sync.sync();

        expect(result.containers[0].error).toMatchObject({ code: 'invalid_endpoint' });
        expect(onInvalidEndpoint).toHaveBeenCalledOnce();
        expect(onInvalidEndpoint).toHaveBeenCalledWith({ serviceId: 'service-running', endpoint: null });

        endpoint = '';
        await sync.sync();
        endpoint = undefined;
        await sync.sync();
        expect(onInvalidEndpoint).toHaveBeenCalledOnce();

        endpoint = '10.0.0.2:22';
        await sync.sync();
        endpoint = null;
        const missingAgain = await sync.sync();
        expect(missingAgain.containers[0].error).toMatchObject({ code: 'invalid_endpoint' });
        expect(onInvalidEndpoint).toHaveBeenCalledTimes(2);
    });

    it('suppresses invalid endpoint notifications for a quiet refresh without consuming them', async () => {
        const store = await createStore();
        const onInvalidEndpoint = vi.fn();
        const sync = createSync(store, {
            getContainerStatuses: vi.fn(async () => ({
                containers: [status('service-quiet', 'running', 'example.com:22', 'alice', 'repo')],
            })),
        }, {}, undefined, undefined, onInvalidEndpoint);

        const quiet = await sync.refresh({ suppressInvalidEndpointNotifications: true });

        expect(quiet.containers[0].error).toMatchObject({ code: 'invalid_endpoint' });
        expect(onInvalidEndpoint).not.toHaveBeenCalled();

        await sync.refresh();
        expect(onInvalidEndpoint).toHaveBeenCalledOnce();
    });

    it('clears an invalid endpoint notification when the service stops', async () => {
        const store = await createStore();
        const onInvalidEndpoint = vi.fn();
        let statusValue = 'running';
        let endpoint: string | null = 'example.com:22';
        const getContainerStatuses = vi.fn(async () => ({
            containers: [status('service-transition', statusValue, endpoint, 'alice', 'repo')],
        }));
        const sync = new ContainerSync({
            config: store,
            userIdProvider: { getCurrentUserId: async () => 'user-1' },
            userApi: { getContainerStatuses } as unknown as UserRestApi,
            getSettings: () => ({
                backendApiUrl: 'http://api.example.test',
                userName: 'root',
                skipKnownHostsCheck: true,
                historyLimit: 5,
                statusSyncInterval: 5,
                debug: false,
                disableClientValidation: true,
            }),
            onInvalidEndpoint,
        });

        const invalid = await sync.sync();
        expect(invalid.containers[0].error?.code).toBe('invalid_endpoint');
        expect(onInvalidEndpoint).toHaveBeenCalledOnce();

        statusValue = 'stopped';
        endpoint = null;
        const stopped = await sync.sync();
        expect(stopped.containers[0].error).toBeUndefined();
        expect(onInvalidEndpoint).toHaveBeenCalledOnce();

        statusValue = 'running';
        endpoint = 'example.com:22';
        const invalidAgain = await sync.sync();
        expect(invalidAgain.containers[0].error?.code).toBe('invalid_endpoint');
        expect(onInvalidEndpoint).toHaveBeenCalledTimes(2);
    });

    it('accepts and stores only the IP and port from a debug proxy endpoint when enabled', async () => {
        const store = await createStore();
        const sync = createSync(store, {
            getContainerStatuses: vi.fn(async () => ({
                containers: [{
                    service_id: 'service-debug-container',
                    status: 'running',
                    endpoint: '10.0.0.30:2200/proxy/XX',
                    gitee_user: 'alice',
                    gitee_repository: 'debug-repo',
                    gitee_url: 'https://gitee.com',
                    gitee_branch: null,
                    auto_test_id: null,
                    source_business_id: null,
                    task_type: null,
                }],
            })),
        }, { debug: true });

        const result = await sync.sync();

        expect(result.containers[0]).toMatchObject({
            serviceId: 'service-debug-container',
            host: 'alice/debug-repo',
            hostName: '10.0.0.30',
            port: 2200,
            status: 'running',
        });
        expect(result.containers[0].error).toBeUndefined();
        const text = await fs.readFile(store.filePath, 'utf8');
        expect(text).toContain('HostName 10.0.0.30');
        expect(text).toContain('Port 2200');
        expect(text).not.toContain('/proxy/XX');
    });

    it('notifies auxiliary data once per real refresh without depending on its success', async () => {
        const store = await createStore();
        const onCatalogRefresh = vi.fn(() => { throw new Error('queue unavailable'); });
        const sync = new ContainerSync({
            config: store,
            userIdProvider: { getCurrentUserId: async () => 'user-1' },
            userApi: emptyBatch() as UserRestApi,
            getSettings: () => ({ ...REMOTE_SETTING_DEFAULTS, backendApiUrl: 'https://api.example.test' }),
            onCatalogRefresh,
        });
        const [result] = await Promise.all([sync.sync(), sync.refresh()]);
        expect(result.error).toBeUndefined();
        expect(onCatalogRefresh).toHaveBeenCalledExactlyOnceWith('user-1', 'https://api.example.test');
        await sync.refresh();
        expect(onCatalogRefresh).toHaveBeenCalledTimes(2);
    });

    it('coalesces concurrent sync calls', async () => {
        const store = await createStore();
        let resolveBatch: ((value: { containers: ContainerStatusResponse[] }) => void) | undefined;
        const getContainerStatuses = vi.fn(() => new Promise<{ containers: ContainerStatusResponse[] }>(resolve => {
            resolveBatch = resolve;
        }));
        const sync = createSync(store, { getContainerStatuses });

        const first = sync.sync();
        const second = sync.sync();
        expect(second).toBe(first);
        await vi.waitFor(() => expect(getContainerStatuses).toHaveBeenCalledOnce());
        expect(getContainerStatuses).toHaveBeenCalledOnce();
        resolveBatch?.({ containers: [] });
        await first;
    });

    it('does not silence an existing sync when a quiet refresh overlaps it', async () => {
        const store = await createStore();
        let resolveFirstBatch: ((value: { containers: ContainerStatusResponse[] }) => void) | undefined;
        let callCount = 0;
        const getContainerStatuses = vi.fn((): Promise<{ containers: ContainerStatusResponse[] }> => {
            callCount += 1;
            if (callCount === 1) {
                return new Promise(resolve => {
                    resolveFirstBatch = resolve;
                });
            }
            return Promise.resolve({
                containers: [status('service-quiet-overlap', 'running', 'example.com:22', 'alice', 'repo')],
            });
        });
        const onInvalidEndpoint = vi.fn();
        const sync = createSync(store, { getContainerStatuses }, {}, undefined, undefined, onInvalidEndpoint);

        const regularSync = sync.sync();
        await vi.waitFor(() => expect(getContainerStatuses).toHaveBeenCalledOnce());
        const quietRefresh = sync.refresh({ suppressInvalidEndpointNotifications: true });
        resolveFirstBatch?.({
            containers: [status('service-quiet-overlap', 'running', 'example.com:22', 'alice', 'repo')],
        });

        await regularSync;
        const quietResult = await quietRefresh;

        expect(quietResult.containers[0].error).toMatchObject({ code: 'invalid_endpoint' });
        expect(getContainerStatuses).toHaveBeenCalledTimes(2);
        expect(onInvalidEndpoint).toHaveBeenCalledOnce();
    });

    it('does not publish a sync result that crossed a lifecycle operation boundary', async () => {
        const store = await createStore();
        let resolveBatch: ((value: { containers: ContainerStatusResponse[] }) => void) | undefined;
        const onSync = vi.fn();
        const onInvalidEndpoint = vi.fn();
        const registry = new ContainerOperationRegistry();
        const sync = new ContainerSync({
            config: store,
            userIdProvider: { getCurrentUserId: async () => 'user-1' },
            userApi: {
                getContainerStatuses: vi.fn(() => new Promise<{ containers: ContainerStatusResponse[] }>(resolve => {
                    resolveBatch = resolve;
                })),
            } as unknown as UserRestApi,
            getSettings: () => ({
                backendApiUrl: 'http://api.example.test',
                userName: 'root',
                skipKnownHostsCheck: true,
                historyLimit: 5,
                statusSyncInterval: 5,
                debug: false,
                disableClientValidation: true,
            }),
            onSync,
            operationRegistry: registry,
            onInvalidEndpoint,
        });

        const pending = sync.sync();
        await vi.waitFor(() => expect(resolveBatch).toBeDefined());
        registry.begin('container-1', 'stop', 'admin');
        resolveBatch?.({ containers: [status('container-1', 'running', null, '', '')] });

        const result = await pending;
        expect(result.error).toMatchObject({ code: 'sync_disposed' });
        expect(onSync).not.toHaveBeenCalled();
        expect(onInvalidEndpoint).not.toHaveBeenCalled();
    });

    it('starts, pauses, resumes, and disposes the configured timer', async () => {
        vi.useFakeTimers();
        const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
        const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval');
        const store = await createStore();
        const getContainerStatuses = vi.fn(async () => ({ containers: [] }));
        const sync = createSync(store, { getContainerStatuses }, {
            backendApiUrl: 'http://api.example.test',
            statusSyncInterval: 2.5,
            debug: false,
        });

        sync.start();
        sync.start();
        expect(setIntervalSpy).toHaveBeenCalledOnce();
        expect(setIntervalSpy).toHaveBeenCalledWith(expect.any(Function), 2500);
        await vi.waitFor(() => expect(getContainerStatuses).toHaveBeenCalledOnce());

        await vi.advanceTimersByTimeAsync(2500);
        await vi.waitFor(() => expect(getContainerStatuses).toHaveBeenCalledTimes(2));

        sync.stop();
        expect(clearIntervalSpy).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(10_000);
        expect(getContainerStatuses).toHaveBeenCalledTimes(2);

        sync.start();
        await vi.waitFor(() => expect(getContainerStatuses).toHaveBeenCalledTimes(3));
        expect(setIntervalSpy).toHaveBeenCalledTimes(2);

        sync.dispose();
        expect(clearIntervalSpy).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(getContainerStatuses).toHaveBeenCalledTimes(3);
    });

    it('does not notify the sidebar after an in-flight sync is disposed', async () => {
        const store = await createStore();
        let resolveBatch: ((value: { containers: ContainerStatusResponse[] }) => void) | undefined;
        const getContainerStatuses = vi.fn(() => new Promise<{ containers: ContainerStatusResponse[] }>(resolve => {
            resolveBatch = resolve;
        }));
        const onSync = vi.fn();
        const sync = new ContainerSync({
            config: store,
            userIdProvider: { getCurrentUserId: async () => 'user-1' },
            userApi: {
                getContainerStatuses,
            } as unknown as UserRestApi,
            getSettings: () => ({
                backendApiUrl: 'http://api.example.test',
                userName: 'root',
                skipKnownHostsCheck: false,
                historyLimit: 5,
                statusSyncInterval: 5,
                debug: false,
                disableClientValidation: true,
            }),
            onSync,
        });

        const pending = sync.sync();
        await vi.waitFor(() => expect(getContainerStatuses).toHaveBeenCalledOnce());
        sync.dispose();
        resolveBatch?.({ containers: [] });
        await pending;
        expect(onSync).not.toHaveBeenCalled();
    });

    it('makes manual refresh use the same in-flight sync promise', async () => {
        const store = await createStore();
        const sync = createSync(store, emptyBatch(), { backendApiUrl: '' });

        const first = sync.sync();
        expect(sync.refresh()).toBe(first);
        await first;
    });

    it('runs a fresh sync after an in-flight sync for a mutation', async () => {
        const store = await createStore();
        const resolvers: Array<(value: { containers: ContainerStatusResponse[] }) => void> = [];
        const getContainerStatuses = vi.fn(() => new Promise<{ containers: ContainerStatusResponse[] }>(resolve => {
            resolvers.push(resolve);
        }));
        const sync = createSync(store, { getContainerStatuses });

        const first = sync.sync();
        await vi.waitFor(() => expect(getContainerStatuses).toHaveBeenCalledOnce());
        const forced = sync.refreshAfterMutation();
        expect(sync.refreshAfterMutation()).toBe(forced);
        expect(forced).not.toBe(first);

        resolvers.shift()?.({ containers: [] });
        await vi.waitFor(() => expect(getContainerStatuses).toHaveBeenCalledTimes(2));
        resolvers.shift()?.({ containers: [] });
        await first;
        await forced;
    });

    it('blocks synchronization while a mutation owns the config boundary', async () => {
        const store = await createStore();
        const getContainerStatuses = vi.fn(async () => ({ containers: [] }));
        const sync = createSync(store, { getContainerStatuses });
        let releaseMutation: (() => void) | undefined;
        let mutationStarted = false;
        const mutation = sync.runMutation(async () => {
            mutationStarted = true;
            await new Promise<void>(resolve => {
                releaseMutation = resolve;
            });
        });
        const waitingSync = sync.sync();

        await vi.waitFor(() => expect(mutationStarted).toBe(true));
        expect(getContainerStatuses).not.toHaveBeenCalled();
        releaseMutation?.();
        await mutation;
        await waitingSync;
        expect(getContainerStatuses).toHaveBeenCalledOnce();
    });

    it('does not start a queued mutation after the synchronizer is disposed', async () => {
        const store = await createStore();
        const sync = createSync(store, emptyBatch());
        let releaseFirst: (() => void) | undefined;
        const first = sync.runMutation(async () => {
            await new Promise<void>(resolve => {
                releaseFirst = resolve;
            });
        });
        await vi.waitFor(() => expect(releaseFirst).toBeDefined());

        const secondOperation = vi.fn(async () => undefined);
        const second = sync.runMutation(secondOperation);
        sync.dispose();
        releaseFirst?.();

        await first;
        await expect(second).rejects.toThrow('同步已停止');
        expect(secondOperation).not.toHaveBeenCalled();
    });

    it('suppresses a stale remote ID after local deletion until the cloud confirms removal', async () => {
        const store = await createStore();
        const document = await store.read();
        store.upsertContainer(document.config, { serviceId: 'service-deleted-1', host: 'deleted-host' });
        store.removeContainer(document.config, 'service-deleted-1');
        await store.write(document);

        let remoteIds = ['service-deleted-1'];
        const sync = createSync(store, {
            getContainerStatuses: vi.fn(async () => ({
                containers: remoteIds.map(id => status(id, 'running', '10.0.0.1:22', '', '')),
            })),
        });
        sync.markContainerDeleted('service-deleted-1');

        const stale = await sync.sync();
        expect(stale.containers).toEqual([]);
        expect(store.list((await store.read()).config)).toEqual([]);

        remoteIds = [];
        const confirmed = await sync.sync();
        expect(confirmed.containers).toEqual([]);
    });

    it('keeps an external lifecycle operation active until a fresh sync confirms the target state', async () => {
        const store = await createStore();
        let statusValue = 'running';
        const registry = new ContainerOperationRegistry();
        const getContainerStatuses = vi.fn(async () => ({
            containers: [status(
                'container-1',
                statusValue,
                statusValue === 'stopped' ? null : '10.0.0.1:22',
                '',
                '',
            )],
        }));
        const sync = createSync(store, { getContainerStatuses }, {}, registry);
        registry.begin('container-1', 'stop', 'admin');

        await sync.sync();
        expect(registry.get('container-1')).toMatchObject({ phase: 'processing', action: 'stop' });

        registry.setPhase('container-1', 'reconciling');

        statusValue = 'stopped';
        await sync.sync();
        expect(getContainerStatuses).toHaveBeenCalled();
        expect(registry.get('container-1')).toBeUndefined();
    });

    it.each(['start', 'restart'] as const)('keeps %s pending until a valid endpoint is available', async action => {
        const store = await createStore();
        const document = await store.read();
        store.upsertContainer(document.config, {
            serviceId: 'service-rebuild',
            host: 'alice/repo',
            hostName: '10.0.0.1',
            port: 22,
        });
        await store.write(document);

        let endpoint: string | null = null;
        const registry = new ContainerOperationRegistry();
        const onInvalidEndpoint = vi.fn();
        const sync = createSync(store, {
            getContainerStatuses: vi.fn(async () => ({
                containers: [status('service-rebuild', 'running', endpoint, 'alice', 'repo')],
            })),
        }, {}, registry, undefined, onInvalidEndpoint);
        registry.begin('service-rebuild', action, 'admin');
        registry.setPhase('service-rebuild', 'reconciling');

        const rebuilding = await sync.sync();
        expect(rebuilding.containers[0]).toMatchObject({
            serviceId: 'service-rebuild',
            status: 'running',
            endpoint: null,
        });
        expect(rebuilding.containers[0].error).toMatchObject({ code: 'invalid_endpoint' });
        expect(registry.get('service-rebuild')).toBeDefined();
        expect(onInvalidEndpoint).toHaveBeenCalledOnce();

        endpoint = '10.0.0.2:22';
        const started = await sync.sync();
        expect(started.containers[0]).toMatchObject({
            serviceId: 'service-rebuild',
            status: 'running',
            hostName: '10.0.0.2',
            port: 22,
            endpoint: '10.0.0.2:22',
        });
        expect(registry.get('service-rebuild')).toBeUndefined();
        expect(onInvalidEndpoint).toHaveBeenCalledOnce();
        expect(await fs.readFile(store.filePath, 'utf8')).toContain('HostName 10.0.0.2');
    });

    it('does not confirm restore until a previously deleted local service returns remotely', async () => {
        const store = await createStore();
        const document = await store.read();
        store.upsertContainer(document.config, {
            serviceId: 'service-restore',
            host: 'restore-host',
            expiresAt: '2026-09-01T00:00:00.000Z',
        });
        await store.write(document);

        let remote: ContainerStatusResponse[] = [];
        const registry = new ContainerOperationRegistry();
        const getContainerStatuses = vi.fn(async () => ({ containers: remote }));
        const sync = createSync(store, { getContainerStatuses }, {}, registry);
        registry.begin('service-restore', 'restore', 'admin');
        registry.setPhase('service-restore', 'reconciling');

        await sync.sync();
        expect(registry.get('service-restore')).toBeDefined();

        remote = [status('service-restore', 'running', '10.0.0.9:22', '', '')];
        await sync.sync();
        expect(registry.get('service-restore')).toBeUndefined();
    });
});

describe('getHostFromEndpoint', () => {
    it('extracts an initial host from common endpoint forms', () => {
        expect(getHostFromEndpoint('10.0.0.1')).toBeUndefined();
        expect(getHostFromEndpoint('10.0.0.1:22')).toBe('10.0.0.1');
        expect(getHostFromEndpoint('ssh://10.0.0.2:22')).toBeUndefined();
        expect(getHostFromEndpoint('[::1]:22')).toBe('::1');
        expect(getHostFromEndpoint(null)).toBeUndefined();
    });
});

async function createStore(): Promise<ContainerConfig> {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'testagent-container-sync-'));
    temporaryDirectories.push(directory);
    return new ContainerConfig(path.join(directory, 'testagent'));
}

function status(
    serviceId: string,
    statusValue: string,
    endpoint: string | null | undefined,
    giteeUser: string,
    giteeRepository: string,
): ContainerStatusResponse {
    return {
        service_id: serviceId,
        status: statusValue,
        ...(endpoint !== null ? { endpoint } : { endpoint: null }),
        gitee_user: giteeUser,
        gitee_repository: giteeRepository,
        gitee_url: '',
        gitee_branch: null,
        auto_test_id: null,
        source_business_id: null,
        task_type: null,
    };
}

function emptyBatch(): Pick<UserRestApi, 'getContainerStatuses'> {
    return { getContainerStatuses: vi.fn(async () => ({ containers: [] })) };
}

function createSync(
    store: ContainerConfig,
    api: Pick<UserRestApi, 'getContainerStatuses'> & Partial<Pick<UserRestApi, 'getSessionCount'>>,
    settings: Partial<ReturnType<NonNullable<ContainerSyncOptionsForTest['getSettings']>>> = {},
    operationRegistry?: ContainerOperationRegistry,
    onSync?: ConstructorParameters<typeof ContainerSync>[0]['onSync'],
    onInvalidEndpoint?: ConstructorParameters<typeof ContainerSync>[0]['onInvalidEndpoint'],
    onSessionCountUpdate?: ConstructorParameters<typeof ContainerSync>[0]['onSessionCountUpdate'],
): ContainerSync {
    return new ContainerSync({
        config: store,
        userIdProvider: { getCurrentUserId: async () => 'user-1' },
        userApi: api as UserRestApi,
        getSettings: () => ({
            backendApiUrl: 'http://api.example.test',
            userName: 'root',
            skipKnownHostsCheck: true,
            historyLimit: 5,
            statusSyncInterval: 5,
            debug: false,
            disableClientValidation: true,
            ...settings,
        }),
        operationRegistry,
        onSync,
        onSessionCountUpdate,
        onInvalidEndpoint,
        now: () => new Date('2026-09-01T00:00:00.000Z'),
    });
}

type ContainerSyncOptionsForTest = ConstructorParameters<typeof ContainerSync>[0];
