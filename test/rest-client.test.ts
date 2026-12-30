import * as http from 'node:http';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
    ADMIN_OPERATOR_USER_ID_HEADER,
    buildMultipartBody,
    DEFAULT_ADMIN_CONTAINER_LIST_TIMEOUT_MS,
    DEFAULT_LIFECYCLE_TIMEOUT_MS,
    DEFAULT_LONG_RUNNING_TIMEOUT_MS,
    DEFAULT_REST_TIMEOUT_MS,
    formatRestClientError,
    REST_ERROR_CODES,
    RestClient,
    RestClientError,
    RestHttpRequest,
    RestHttpResponse,
} from '../src/api/restClient';

function jsonResponse(statusCode: number, value: unknown): RestHttpResponse {
    return {
        statusCode,
        body: Buffer.from(JSON.stringify(value), 'utf8'),
    };
}

function createTransport(response: RestHttpResponse | Error) {
    const requests: RestHttpRequest[] = [];
    const transport = vi.fn(async (request: RestHttpRequest): Promise<RestHttpResponse> => {
        requests.push(request);
        if (response instanceof Error) {
            throw response;
        }
        return response;
    });
    return { requests, transport };
}

describe('RestClient', () => {
    beforeEach(() => {
        vi.restoreAllMocks();
    });

    it('implements the user and administrator waiting queue REST contracts', async () => {
        const responses = [
            jsonResponse(200, { service_id: 'service-1' }),
            jsonResponse(200, [{ service_id: 'service-1', waiting_ahead: 2 }]),
            jsonResponse(200, { deleted_count: 1 }),
            jsonResponse(200, [{ user_id: 'user-1', service_id: 'service-2', processing: true }]),
            { statusCode: 204, body: Buffer.alloc(0) },
        ];
        const requests: RestHttpRequest[] = [];
        const transport = vi.fn(async (request: RestHttpRequest): Promise<RestHttpResponse> => {
            requests.push(request);
            return responses.shift()!;
        });
        const client = new RestClient('https://api.example.test/v1', { transport, operatorUserId: 'admin-1' });

        await expect(client.user.enqueueContainer({ user_id: 'user-1', from: 'source-1' }))
            .resolves.toEqual({ service_id: 'service-1' });
        await expect(client.user.listWaitingQueue('user &/1'))
            .resolves.toEqual([{ service_id: 'service-1', waiting_ahead: 2 }]);
        await expect(client.user.deleteWaitingQueue({ user_id: 'user-1', max_count: 3 }))
            .resolves.toEqual({ deleted_count: 1 });
        await expect(client.admin.listWaitingQueue())
            .resolves.toEqual([{ user_id: 'user-1', service_id: 'service-2', processing: true }]);
        await expect(client.admin.deleteWaitingQueueItem('service-2')).resolves.toBeUndefined();

        expect(requests.map(request => `${request.method} ${request.url.pathname}`)).toEqual([
            'POST /v1/user/containers/queue',
            'GET /v1/user/containers/queue',
            'POST /v1/user/containers/queue/delete',
            'GET /v1/admin/containers/queue',
            'POST /v1/admin/containers/queue/delete',
        ]);
        expect(requests[1].url.search).toBe(`?${new URLSearchParams({ user_id: 'user &/1' })}`);
        expect(readJsonBody(requests[0])).toEqual({ user_id: 'user-1', from: 'source-1' });
        expect(readJsonBody(requests[2])).toEqual({ user_id: 'user-1', max_count: 3 });
        expect(readJsonBody(requests[4])).toEqual({ service_id: 'service-2' });
        expect(requests.slice(0, 3).every(request => request.headers[ADMIN_OPERATOR_USER_ID_HEADER] === undefined)).toBe(true);
        expect(requests.slice(3).every(request => request.headers[ADMIN_OPERATOR_USER_ID_HEADER] === 'admin-1')).toBe(true);
    });

    it('propagates waiting queue business errors using the standard REST error contract', async () => {
        const { transport } = createTransport(jsonResponse(409, { code: 'queue_full', message: 'Queue is full' }));
        const client = new RestClient('https://api.example.test', { transport });

        await expect(client.user.enqueueContainer({ user_id: 'user-1' })).rejects.toMatchObject({
            kind: 'http',
            code: 'queue_full',
            statusCode: 409,
            message: 'Queue is full',
        });
    });

    it('uses the OpenAPI paths and separates user and admin APIs', async () => {
        const { requests, transport } = createTransport(jsonResponse(200, {}));
        const client = new RestClient('https://api.example.test/v1///', { transport, operatorUserId: 'admin-1' });

        await client.user.createContainer({ user_id: 'user-1' });
        await client.user.getServiceIds({
            user_id: 'user-1',
            container_type: 'autotest_cloud',
            gitee_user: 'alice',
            gitee_repository: 'repo',
            gitee_branch: 'main',
        });
        await client.user.getContainer('service/1');
        await client.user.checkAdmin({ user_id: 'user-1' });
        await client.user.startContainer('service/1');
        await client.user.stopContainer('service/1');
        await client.user.restartContainer('service/1');
        await client.user.deleteContainer('service/1');

        await client.admin.uploadImage({ file: Buffer.from('tar'), filename: 'image.tar', auto_push: true });
        await client.admin.pushImage({ full_name: 'registry/ns/app:v1' });
        await client.admin.listImages();
        await client.admin.deleteImage({ full_name: 'registry/ns/app:v1', also_registry: false });
        await client.admin.getDefaultImage('autotest_cloud');
        await client.admin.setDefaultImage({ full_name: 'registry/ns/app:v1', type: 'autotest_cloud' });
        await client.admin.unsetDefaultImage('autotest_cloud');
        await client.admin.createContainer({ user_id: 'user-1', replace: 'service-1' });
        await client.admin.listContainers();
        transport.mockImplementationOnce(async request => {
            requests.push(request);
            return jsonResponse(200, []);
        });
        await client.admin.getHistoryData();
        await client.admin.listOrphanContainers();
        await client.admin.deleteOrphanContainers({ container_ids: ['orphan-1'] });
        await client.admin.getContainer('service/1');
        await client.admin.getContainerLog('service/1');
        await client.admin.startContainer('service/1');
        await client.admin.stopContainer('service/1');
        await client.admin.restartContainer('service/1');
        await client.admin.deleteContainer('service/1');
        await client.admin.permanentDeleteContainer('service/1');
        await client.admin.setExpiration('service/1', { expiration_hours: 1 });
        await client.admin.restoreContainer('service/1', { expiration_hours: 1 });
        await client.admin.getState();
        await client.admin.getContainerLimit();
        await client.admin.setContainerLimit({ container_limit: 3, cpu: 1, memory: 1, cpu_r: 0.5, memory_r: 1, delete_failed_container: false });
        await client.admin.addWhitelistUser({ user_id: 'user-1' });
        await client.admin.listWhitelistUsers();
        await client.admin.setWhitelistUserLimit({ user_id: 'user-1', container_limit: 0 });
        await client.admin.deleteWhitelistUser({ user_id: 'user-1' });
        await client.admin.addAdminUser({ user_id: 'user-1' });
        await client.admin.listAdminUsers();
        await client.admin.deleteAdminUser({ user_id: 'user-1' });

        expect(requests.map(request => `${request.method} ${request.url.pathname}`)).toEqual([
            'POST /v1/user/containers',
            'GET /v1/user/containers',
            'GET /v1/user/containers/service%2F1',
            'POST /v1/user/check',
            'POST /v1/user/containers/service%2F1/start',
            'POST /v1/user/containers/service%2F1/stop',
            'POST /v1/user/containers/service%2F1/restart',
            'POST /v1/user/containers/service%2F1/delete',
            'POST /v1/admin/images/upload',
            'POST /v1/admin/images/push',
            'GET /v1/admin/images',
            'POST /v1/admin/images/delete',
            'GET /v1/admin/images/default',
            'POST /v1/admin/images/default',
            'POST /v1/admin/images/default/unset',
            'POST /v1/admin/containers',
            'GET /v1/admin/containers',
            'GET /v1/admin/data/history',
            'GET /v1/admin/containers/orphans',
            'POST /v1/admin/containers/orphans/delete',
            'GET /v1/admin/containers/service%2F1',
            'GET /v1/admin/containers/service%2F1/log',
            'POST /v1/admin/containers/service%2F1/start',
            'POST /v1/admin/containers/service%2F1/stop',
            'POST /v1/admin/containers/service%2F1/restart',
            'POST /v1/admin/containers/service%2F1/delete',
            'POST /v1/admin/containers/service%2F1/permanent-delete',
            'POST /v1/admin/containers/service%2F1/expiration',
            'POST /v1/admin/containers/service%2F1/restore',
            'GET /v1/admin/state',
            'GET /v1/admin/containers/limit',
            'POST /v1/admin/containers/limit',
            'POST /v1/admin/whitelist-users',
            'GET /v1/admin/whitelist-users',
            'POST /v1/admin/whitelist-users/limit',
            'POST /v1/admin/whitelist-users/delete',
            'POST /v1/admin/admin-users',
            'GET /v1/admin/admin-users',
            'POST /v1/admin/admin-users/delete',
        ]);

        expect(requests[1].url.search).toBe('?user_id=user-1&container_type=autotest_cloud&gitee_user=alice&gitee_repository=repo&gitee_branch=main');
        expect(requests[12].url.search).toBe('?container_type=autotest_cloud');
        expect(requests[14].url.search).toBe('?container_type=autotest_cloud');
        expect(Buffer.from(requests[0].body ?? '').toString('utf8')).toBe('{"user_id":"user-1"}');
        expect(Buffer.from(requests[3].body ?? '').toString('utf8')).toBe('{"user_id":"user-1"}');
        expect(Buffer.from(requests[15].body ?? '').toString('utf8')).toBe('{"user_id":"user-1","replace":"service-1"}');
        expect(requests.slice(0, 8).every(request => request.headers[ADMIN_OPERATOR_USER_ID_HEADER] === undefined)).toBe(true);
        expect(requests.slice(8).every(request => request.headers[ADMIN_OPERATOR_USER_ID_HEADER] === 'admin-1')).toBe(true);
        const multipartBody = Buffer.from(requests[8].body ?? '').toString('utf8');
        expect(requests[8].headers['Content-Type']).toMatch(/^multipart\/form-data; boundary=/);
        expect(requests[0].timeoutMs).toBe(DEFAULT_LONG_RUNNING_TIMEOUT_MS);
        expect(requests[8].timeoutMs).toBe(DEFAULT_LONG_RUNNING_TIMEOUT_MS);
        expect(requests[9].timeoutMs).toBe(DEFAULT_REST_TIMEOUT_MS);
        expect(requests[15].timeoutMs).toBe(DEFAULT_LONG_RUNNING_TIMEOUT_MS);
        expect(requests[16].timeoutMs).toBe(DEFAULT_ADMIN_CONTAINER_LIST_TIMEOUT_MS);
        expect(requests[17].timeoutMs).toBe(DEFAULT_REST_TIMEOUT_MS);
        expect(requests[18].timeoutMs).toBe(DEFAULT_REST_TIMEOUT_MS);
        expect(requests[4].timeoutMs).toBe(DEFAULT_LIFECYCLE_TIMEOUT_MS);
        expect(requests[5].timeoutMs).toBe(DEFAULT_LIFECYCLE_TIMEOUT_MS);
        expect(requests[22].timeoutMs).toBe(DEFAULT_LIFECYCLE_TIMEOUT_MS);
        expect(requests[25].timeoutMs).toBe(DEFAULT_LIFECYCLE_TIMEOUT_MS);
        expect(requests[28].timeoutMs).toBe(DEFAULT_LIFECYCLE_TIMEOUT_MS);
        expect(multipartBody).toContain('name="auto_push"');
        expect(multipartBody).toContain('name="file"; filename="image.tar"');
        expect(multipartBody).toContain('tar');
    });

    it('uses whitelist response objects and accepts the whitelist check limit', async () => {
        const responses = [
            jsonResponse(200, { admin: false, limit: 'whitelist' }),
            jsonResponse(200, { user_id: 'user-1', container_limit: 0 }),
            jsonResponse(200, [{ user_id: 'user-1', container_limit: 3 }]),
            jsonResponse(200, { user_id: 'user-1', container_limit: 0 }),
        ];
        const { requests, transport } = createTransport(jsonResponse(200, {}));
        transport.mockImplementation(async request => {
            requests.push(request);
            return responses.shift() ?? jsonResponse(200, {});
        });
        const client = new RestClient('https://api.example.test', { transport, operatorUserId: 'admin-1' });

        await expect(client.user.checkAdmin({ user_id: 'user-1' })).resolves.toEqual({ admin: false, limit: 'whitelist' });
        await expect(client.admin.addWhitelistUser({ user_id: 'user-1', container_limit: 0 })).resolves.toEqual({ user_id: 'user-1', container_limit: 0 });
        await expect(client.admin.listWhitelistUsers()).resolves.toEqual([{ user_id: 'user-1', container_limit: 3 }]);
        await expect(client.admin.setWhitelistUserLimit({ user_id: 'user-1', container_limit: 0 })).resolves.toEqual({ user_id: 'user-1', container_limit: 0 });
        await client.admin.deleteWhitelistUser({ user_id: 'user-1' });

        expect(requests.map(request => `${request.method} ${request.url.pathname}`)).toEqual([
            'POST /user/check',
            'POST /admin/whitelist-users',
            'GET /admin/whitelist-users',
            'POST /admin/whitelist-users/limit',
            'POST /admin/whitelist-users/delete',
        ]);
        expect(JSON.parse(Buffer.from(requests[1].body ?? '').toString('utf8'))).toEqual({ user_id: 'user-1', container_limit: 0 });
        expect(JSON.parse(Buffer.from(requests[3].body ?? '').toString('utf8'))).toEqual({ user_id: 'user-1', container_limit: 0 });
        expect(requests.slice(1).every(request => request.headers[ADMIN_OPERATOR_USER_ID_HEADER] === 'admin-1')).toBe(true);
    });

    it('returns user service IDs from the current container-list contract', async () => {
        const { transport } = createTransport(jsonResponse(200, { service_ids: ['service-1', 'service-2'] }));
        const client = new RestClient('https://api.example.test', { transport });

        await expect(client.user.getServiceIds({ user_id: 'user-1' })).resolves.toEqual({
            service_ids: ['service-1', 'service-2'],
        });
    });

    it('loads the complete user file-service list with only the encoded user ID filter', async () => {
        const response = {
            containers: [{
                service_id: 'service-1',
                type: 'testagent_cloud',
                status: 'expired',
                git_fin_status: 'initialized',
                expires_at: null,
                file_share_url: 'https://files.example.test/share/opaque-key',
                gitee_user: 'alice',
                gitee_repository: 'repo',
                gitee_url: 'https://gitee.com/alice/repo',
                gitee_branch: null,
            }],
        };
        const { requests, transport } = createTransport(jsonResponse(200, response));
        const client = new RestClient('https://api.example.test', { transport });

        await expect(client.user.getContainerFiles('user &/1')).resolves.toEqual(response);

        expect(requests).toHaveLength(1);
        expect(requests[0].method).toBe('GET');
        expect(requests[0].url.pathname).toBe('/user/containers/files');
        expect(requests[0].url.search).toBe(`?${new URLSearchParams({ user_id: 'user &/1' })}`);
    });

    it('reports file-service list request failures through the standard REST error contract', async () => {
        const { transport } = createTransport(new Error('connection refused'));
        const client = new RestClient('https://api.example.test', { transport });

        await expect(client.user.getContainerFiles('user-1')).rejects.toMatchObject({
            kind: 'network',
            code: REST_ERROR_CODES.NETWORK,
        });
    });

    it('loads the current user Gitee URL history from the user endpoint', async () => {
        const response = {
            gitee_urls: [{ gitee_url: 'https://gitee.com/alice/repo', gitee_branch: 'main' }],
        };
        const { requests, transport } = createTransport(jsonResponse(200, response));
        const client = new RestClient('https://api.example.test/v1', { transport });

        await expect(client.user.getGiteeUrlHistory({ user_id: 'user-1' })).resolves.toEqual(response);

        expect(requests).toHaveLength(1);
        expect(requests[0].method).toBe('POST');
        expect(requests[0].url.pathname).toBe('/v1/user/gitee-urls');
        expect(readJsonBody(requests[0])).toEqual({ user_id: 'user-1' });
    });

    it('accepts supported container types for public queries and logical default groups', async () => {
        const { requests, transport } = createTransport(jsonResponse(200, {}));
        const client = new RestClient('https://api.example.test', { transport, operatorUserId: 'admin-1' });
        const types = ['testagent_cloud', 'testagent_cloud_chrome', 'autotest_cloud'] as const;

        for (const type of types) {
            await client.user.getServiceIds({ user_id: 'user-1', container_type: type });
        }
        for (const type of ['testagent_cloud', 'autotest_cloud'] as const) {
            await client.admin.getDefaultImage(type);
        }

        expect(requests.slice(0, 3).map(request => request.url.search)).toEqual(types.map(type => `?user_id=user-1&container_type=${type}`));
        expect(requests.slice(3).map(request => request.url.search)).toEqual([
            '?container_type=testagent_cloud',
            '?container_type=autotest_cloud',
        ]);
    });

    it('requests the volume status contract with the bound administrator header', async () => {
        const { requests, transport } = createTransport(jsonResponse(200, {
            enabled: true,
            filebrowser_url: 'https://filebrowser.example.test/files',
            filebrowser_api_key: 'api-key-value',
            filebrowser_username: null,
            filebrowser_password: null,
        }));
        const client = new RestClient('https://api.example.test', { transport, operatorUserId: ' admin-1 ' });

        await expect(client.admin.getVolumeStatus()).resolves.toEqual({
            enabled: true,
            filebrowser_url: 'https://filebrowser.example.test/files',
            filebrowser_api_key: 'api-key-value',
            filebrowser_username: null,
            filebrowser_password: null,
        });
        expect(requests).toHaveLength(1);
        expect(requests[0].method).toBe('GET');
        expect(requests[0].url.pathname).toBe('/volume/status');
        expect(requests[0].url.search).toBe('');
        expect(requests[0].headers[ADMIN_OPERATOR_USER_ID_HEADER]).toBe('admin-1');
    });

    it('rejects a disabled volume response that contains credentials', async () => {
        const { transport } = createTransport(jsonResponse(200, {
            enabled: false,
            filebrowser_url: null,
            filebrowser_api_key: 'must-not-be-present',
            filebrowser_username: null,
            filebrowser_password: null,
        }));
        const client = new RestClient('https://api.example.test', { transport, operatorUserId: 'admin-1' });

        await expect(client.admin.getVolumeStatus()).rejects.toMatchObject({
            kind: 'response',
            code: REST_ERROR_CODES.INVALID_RESPONSE,
        });
    });

    it('rejects the volume status request without an administrator identity', async () => {
        const { requests, transport } = createTransport(jsonResponse(200, { enabled: false }));
        const client = new RestClient('https://api.example.test', { transport });

        await expect(client.admin.getVolumeStatus()).rejects.toMatchObject({
            kind: 'request',
            code: REST_ERROR_CODES.REQUEST,
        });
        expect(requests).toHaveLength(0);
    });

    it('preserves service_id from user and administrator creation responses', async () => {
        const responses = [
            jsonResponse(200, {
                service_id: 'service-user-1',
                status: 'pending',
                auto_test_id: 'auto-17',
                source_business_id: 'business-9',
                task_type: 0,
                api_token: '',
                api_url: 'https://sandbox.example.test/api',
                file_share_url: 'https://files.example.test/share/user',
            }),
            jsonResponse(200, {
                container_id: 'physical-container-2',
                service_id: 'service-admin-2',
                status: 'pending',
                auto_test_id: 'auto-17',
                source_business_id: 'business-9',
                task_type: 0,
                api_token: 'opaque-token',
                api_url: null,
                file_share_url: 'https://files.example.test/share/admin',
            }),
        ];
        const transport = vi.fn(async (): Promise<RestHttpResponse> => responses.shift()!);
        const client = new RestClient('https://api.example.test', { transport });

        await expect(client.user.createContainer({ user_id: 'user-1' })).resolves.toEqual({
            service_id: 'service-user-1',
            status: 'pending',
            auto_test_id: 'auto-17',
            source_business_id: 'business-9',
            task_type: 0,
            api_token: '',
            api_url: 'https://sandbox.example.test/api',
            file_share_url: 'https://files.example.test/share/user',
        });
        await expect(client.admin.createContainer({ user_id: 'user-1' })).resolves.toMatchObject({
            service_id: 'service-admin-2',
            container_id: 'physical-container-2',
            api_token: 'opaque-token',
            api_url: null,
            file_share_url: 'https://files.example.test/share/admin',
        });
    });

    it('preserves response-only api_token, renewal count, and C80 Gitee fields on detail and batch statuses', async () => {
        const userStatus = {
            service_id: 'service-1',
            status: 'running',
            git_fin_status: 'initialized',
            renew_count: 2,
            auto_test_id: 'auto-17',
            source_business_id: 'business-9',
            task_type: 0,
            gitee_user: 'alice',
            gitee_repository: 'repo',
            gitee_url: 'https://gitee.com',
            gitee_branch: null,
            api_token: 'opaque-token',
            api_url: 'https://sandbox.example.test/api',
            file_share_url: 'https://files.example.test/share/status',
        };
        const responses = [
            jsonResponse(200, { containers: [userStatus] }),
            jsonResponse(200, userStatus),
        ];
        const transport = vi.fn(async (): Promise<RestHttpResponse> => responses.shift()!);
        const client = new RestClient('https://api.example.test', { transport });

        await expect(client.user.getContainerStatuses({ user_id: 'user-1' })).resolves.toEqual({
            containers: [userStatus],
        });
        await expect(client.user.getContainer('service-1')).resolves.toEqual(userStatus);
    });

    it('defaults missing user 码云 final status to pending', async () => {
        const responses = [
            jsonResponse(200, { containers: [{ service_id: 'service-1', status: 'pending' }] }),
            jsonResponse(200, { service_id: 'service-1', status: 'pending' }),
        ];
        const transport = vi.fn(async (): Promise<RestHttpResponse> => responses.shift()!);
        const client = new RestClient('https://api.example.test', { transport });

        await expect(client.user.getContainerStatuses({ user_id: 'user-1' })).resolves.toEqual({
            containers: [{ service_id: 'service-1', status: 'pending', git_fin_status: 'pending' }],
        });
        await expect(client.user.getContainer('container-1')).resolves.toEqual({
            service_id: 'service-1',
            status: 'pending',
            git_fin_status: 'pending',
        });
    });

    it('serializes both enabled and disabled automatic image pushing', () => {
        const disabled = buildMultipartBody({ file: Buffer.from('tar'), filename: 'image.tar', auto_push: false });
        const enabled = buildMultipartBody({ file: Buffer.from('tar'), filename: 'image.tar', auto_push: true });

        expect(Buffer.from(disabled.body).toString('utf8')).toMatch(/name="auto_push"\r\n\r\nfalse\r\n/);
        expect(Buffer.from(enabled.body).toString('utf8')).toMatch(/name="auto_push"\r\n\r\ntrue\r\n/);
    });

    it('streams path-based image uploads instead of buffering the multipart body', async () => {
        const { requests, transport } = createTransport({ statusCode: 204, body: Buffer.alloc(0) });
        const client = new RestClient('https://api.example.test', { transport });

        await client.admin.uploadImage({
            filePath: __filename,
            filename: 'image.tar',
            auto_push: false,
        });

        const request = requests[0];
        expect(request.body).toBeUndefined();
        expect(request.bodyStream).toBeDefined();
        const bodyStream = request.bodyStream;
        if (!bodyStream) {
            throw new Error('expected a multipart body stream');
        }
        const chunks: Buffer[] = [];
        for await (const chunk of bodyStream) {
            chunks.push(Buffer.from(chunk));
        }
        const body = Buffer.concat(chunks);

        expect(request.headers['Content-Length']).toBe(String(body.byteLength));
        expect(body.toString('utf8')).toContain('name="auto_push"\r\n\r\nfalse\r\n');
        expect(body.toString('utf8')).toContain('name="file"; filename="image.tar"');
    });

    it('sends JSON requests through the default Node transport', async () => {
        let requestMethod = '';
        let requestPath = '';
        const server = http.createServer((request, response) => {
            requestMethod = request.method ?? '';
            requestPath = request.url ?? '';
            request.resume();
            request.on('end', () => {
                response.writeHead(200, { 'Content-Type': 'application/json' });
                response.end(JSON.stringify({
                    service_id: 'service-1',
                    status: 'running',
                    endpoint: '10.0.0.1:22',
                    gitee_user: '',
                    gitee_repository: '',
                }));
            });
        });
        const port = await listen(server);

        try {
            const client = new RestClient(`http://127.0.0.1:${port}`);

            await expect(client.user.getContainer('service-1')).resolves.toMatchObject({
                service_id: 'service-1',
                status: 'running',
            });
            expect(requestMethod).toBe('GET');
            expect(requestPath).toBe('/user/containers/service-1');
        } finally {
            await close(server);
        }
    });

    it('sends path-based multipart uploads through the default Node transport', async () => {
        let requestHeaders: http.IncomingHttpHeaders | undefined;
        const receivedChunks: Buffer[] = [];
        const server = http.createServer((request, response) => {
            requestHeaders = request.headers;
            request.on('data', chunk => receivedChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
            request.on('end', () => {
                response.writeHead(204);
                response.end();
            });
        });
        const port = await listen(server);

        try {
            const client = new RestClient(`http://127.0.0.1:${port}`);

            await client.admin.uploadImage({
                filePath: __filename,
                filename: 'image.tar',
                auto_push: false,
            });

            const body = Buffer.concat(receivedChunks).toString('utf8');
            expect(requestHeaders?.['content-type']).toMatch(/^multipart\/form-data; boundary=/);
            expect(requestHeaders?.['content-length']).toBe(String(Buffer.byteLength(body)));
            expect(body).toContain('name="auto_push"\r\n\r\nfalse\r\n');
            expect(body).toContain('name="file"; filename="image.tar"');
        } finally {
            await close(server);
        }
    });

    it('reports long-running upload timeouts without exposing the wait duration', async () => {
        const timeout = new Error('request timed out');
        const { transport } = createTransport(timeout);
        const client = new RestClient('https://api.example.test', { transport });

        await expect(client.admin.uploadImage({
            file: Buffer.from('tar'),
            filename: 'image.tar',
            auto_push: false,
        })).rejects.toMatchObject({
            code: 'request_timeout',
            message: '上传镜像超时 (仍未收到响应)，正在重试中...',
        });
    });

    it('includes the upload request and Node transport details for connection failures', async () => {
        const reset = Object.assign(new Error('read ECONNRESET'), {
            code: 'ECONNRESET',
            errno: -4077,
            syscall: 'read',
        });
        const { transport } = createTransport(reset);
        const client = new RestClient('https://api.example.test', { transport });

        const error = await client.admin.uploadImage({
            file: Buffer.from('tar'),
            filename: 'image.tar',
            auto_push: false,
        }).catch(value => value);

        expect(error).toMatchObject({
            request: { method: 'POST', path: '/admin/images/upload' },
            cause: reset,
        });
        expect(formatRestClientError(error)).toBe(
            '后端 云端沙箱 服务请求失败\n'
            + '请联系支持团队解决\n'
            + '请求: POST /admin/images/upload\n'
            + '错误详情: 后端 云端沙箱 管理服务请求失败\n'
            + '底层错误: read ECONNRESET (错误码: ECONNRESET，errno: -4077，系统调用: read)',
        );
    });

    it('reports timeout responses from the backend clearly for ordinary requests too', async () => {
        const { transport } = createTransport(jsonResponse(504, {
            code: 'backend_timeout',
            message: '服务仍在处理',
        }));
        const client = new RestClient('https://api.example.test', { transport });

        const error = await client.admin.listImages().catch(value => value);
        expect(error).toMatchObject({
            code: 'request_timeout',
            message: '后端 云端沙箱 管理服务请求超时 (HTTP 状态码 504，仍未收到响应)，正在重试中...',
            statusCode: 504,
            cause: {
                code: 'backend_timeout',
                message: '服务仍在处理',
            },
        });
        expect(formatRestClientError(error)).toBe(
            '后端 云端沙箱 服务请求失败\n'
            + '请联系支持团队解决\n'
            + '请求: GET /admin/images\n'
            + '错误详情: 后端 云端沙箱 管理服务请求超时 (HTTP 状态码 504，仍未收到响应)，正在重试中...\n'
            + '服务仍在处理 (错误码: backend_timeout，HTTP 状态码 504)',
        );
    });

    it('serializes all current user and administrator request fields', async () => {
        const { requests, transport } = createTransport(jsonResponse(200, {}));
        const client = new RestClient('https://api.example.test', { transport, operatorUserId: 'admin-1' });

        await client.user.createContainer({
            user_id: 'user-1',
            type: 'autotest_cloud',
            from: 'source-service-1',
            skip_git: true,
            enable_testagent_auto_start: false,
            gitee_user: 'alice',
            gitee_repository: 'repo',
            gitee_branch: 'main',
            gitee_url: 'https://gitee.com',
            authorize_general_account: true,
            auto_test_id: 'auto-17',
            source_business_id: 'business-9',
            task_type: 0,
        });
        await client.admin.createContainer({
            user_id: 'user-1',
            type: 'autotest_cloud',
            from: 'source-service-1',
            skip_git: true,
            enable_testagent_auto_start: true,
            gitee_user: 'alice',
            gitee_repository: 'repo',
            gitee_branch: null,
            gitee_url: 'https://gitee.com',
            authorize_general_account: false,
            image: 'registry.test:5000/testagent/app:v1',
            expiration_hours: 0,
            cpu: 0.5,
            memory: 1,
            cpu_r: 0.25,
            memory_r: 1,
            auto_test_id: 'auto-17',
            source_business_id: 'business-9',
            task_type: 6,
        });
        await client.admin.deleteOrphanContainers({ container_ids: ['orphan-1', 'orphan-2'] });
        await client.admin.setExpiration('container-1', { expiration_hours: 0 });
        await client.admin.setContainerLimit({ container_limit: 0, cpu: 0.5, memory: 1, cpu_r: 0.25, memory_r: 1, delete_failed_container: true });
        await client.admin.deleteImage({ full_name: 'registry.test:5000/testagent/app:v1', also_registry: false });
        await client.admin.addWhitelistUser({ user_id: 'user-2' });
        await client.admin.addAdminUser({ user_id: 'admin-2' });

        expect(readJsonBody(requests.find(request => request.url.pathname === '/user/containers')!)).toEqual({
            user_id: 'user-1',
            type: 'autotest_cloud',
            from: 'source-service-1',
            skip_git: true,
            enable_testagent_auto_start: false,
            gitee_user: 'alice',
            gitee_repository: 'repo',
            gitee_branch: 'main',
            gitee_url: 'https://gitee.com',
            authorize_general_account: true,
            auto_test_id: 'auto-17',
            source_business_id: 'business-9',
            task_type: 0,
        });
        expect(readJsonBody(requests.find(request => request.url.pathname === '/admin/containers')!)).toEqual({
            user_id: 'user-1',
            type: 'autotest_cloud',
            from: 'source-service-1',
            skip_git: true,
            enable_testagent_auto_start: true,
            gitee_user: 'alice',
            gitee_repository: 'repo',
            gitee_branch: null,
            gitee_url: 'https://gitee.com',
            authorize_general_account: false,
            image: 'registry.test:5000/testagent/app:v1',
            expiration_hours: 0,
            cpu: 0.5,
            memory: 1,
            cpu_r: 0.25,
            memory_r: 1,
            auto_test_id: 'auto-17',
            source_business_id: 'business-9',
            task_type: 6,
        });
        expect(readJsonBody(requests.find(request => request.url.pathname === '/admin/containers/orphans/delete')!))
            .toEqual({ container_ids: ['orphan-1', 'orphan-2'] });
        expect(readJsonBody(requests.find(request => request.url.pathname.endsWith('/expiration'))!))
            .toEqual({ expiration_hours: 0 });
        expect(readJsonBody(requests.find(request => request.url.pathname === '/admin/containers/limit')!))
            .toEqual({ container_limit: 0, cpu: 0.5, memory: 1, cpu_r: 0.25, memory_r: 1, delete_failed_container: true });
        expect(readJsonBody(requests.find(request => request.url.pathname === '/admin/images/delete')!))
            .toEqual({ full_name: 'registry.test:5000/testagent/app:v1', also_registry: false });
        expect(readJsonBody(requests.find(request => request.url.pathname === '/admin/whitelist-users')!))
            .toEqual({ user_id: 'user-2' });
        expect(readJsonBody(requests.find(request => request.url.pathname === '/admin/admin-users')!))
            .toEqual({ user_id: 'admin-2' });
    });

    it('preserves the latest nullable and resource response fields', async () => {
        const userStatus = {
            service_id: 'service-1',
            status: 'running',
            git_fin_status: 'pending',
            renew_count: 3,
            endpoint: null,
            started_at: '2026-09-08T00:00:00Z',
            expires_at: null,
            cpu_usage: 0,
            memory_usage: null,
            auto_test_id: 'auto-17',
            source_business_id: 'business-9',
            task_type: 0,
            gitee_user: 'alice',
            gitee_repository: 'repo',
            gitee_url: 'https://gitee.com',
            gitee_branch: null,
            api_token: 'opaque-token',
        };
        const imageList = {
            images: [{
                id: 'image-1',
                full_name: 'registry.test:5000/testagent/app:v1',
                registry: 'registry.test:5000',
                namespace: 'testagent',
                name: 'app',
                version: 'v1',
                created_at: null,
                size: 0,
                status: 'not_pushed',
            }],
        };
        const adminContainer = {
            container_id: 'physical-container-1',
            service_id: 'service-1',
            status: 'deleted',
            renew_count: 4,
            endpoint: null,
            started_at: null,
            expires_at: null,
            cpu_usage: null,
            memory_usage: 12.5,
            auto_test_id: null,
            source_business_id: null,
            task_type: null,
            image: 'registry.test:5000/testagent/app:v1',
            user_id: 'user-1',
            api_token: 'opaque-token',
            gitee_user: 'alice',
            gitee_repository: 'repo',
            gitee_branch: null,
            gitee_url: 'https://gitee.com',
            created_at: '2026-09-08T00:00:00Z',
            expiration_hours: 0,
            authorize_general_account: true,
            deleted_at: '2026-09-08T01:00:00Z',
            business_deleted: true,
        };
        const responses = [
            jsonResponse(200, userStatus),
            jsonResponse(200, imageList),
            jsonResponse(200, { containers: [adminContainer] }),
            jsonResponse(200, { service_id: 'service-1', expires_at: null }),
        ];
        const transport = vi.fn(async (): Promise<RestHttpResponse> => responses.shift()!);
        const client = new RestClient('https://api.example.test', { transport, operatorUserId: 'admin-1' });

        await expect(client.user.getContainer('service-1')).resolves.toEqual(userStatus);
        await expect(client.admin.listImages()).resolves.toEqual(imageList);
        await expect(client.admin.listContainers()).resolves.toEqual({ containers: [adminContainer] });
        await expect(client.admin.setExpiration('service-1', { expiration_hours: 0 }))
            .resolves.toEqual({ service_id: 'service-1', expires_at: null });
    });

    it('loads internal session counts from an encoded user service path', async () => {
        const sessionCount = { total: 4, idle: 1, busy: 1, retry: 1, unknown: 1 };
        const { requests, transport } = createTransport(jsonResponse(200, sessionCount));
        const client = new RestClient('https://api.example.test/v1', { transport });

        await expect(client.user.getSessionCount('service/id')).resolves.toEqual(sessionCount);

        expect(requests).toHaveLength(1);
        expect(requests[0].method).toBe('GET');
        expect(requests[0].url.pathname).toBe('/v1/user/containers/service%2Fid/sessions/count');
        expect(requests[0].headers[ADMIN_OPERATOR_USER_ID_HEADER]).toBeUndefined();
    });

    it('rejects malformed session counts instead of returning partial or inconsistent statistics', async () => {
        const invalidResponses: unknown[] = [
            { total: -1, idle: 0, busy: 0, retry: 0, unknown: 0 },
            { total: 1, idle: 0.5, busy: 0, retry: 0, unknown: 0 },
            { total: 1, idle: 1, busy: 0, retry: 0 },
            { total: 2, idle: 1, busy: 0, retry: 0, unknown: 0 },
        ];

        for (const response of invalidResponses) {
            const { transport } = createTransport(jsonResponse(200, response));
            const client = new RestClient('https://api.example.test', { transport });
            await expect(client.user.getSessionCount('service-1')).rejects.toMatchObject({
                kind: 'response',
                code: REST_ERROR_CODES.INVALID_RESPONSE,
            });
        }
    });

    it('gets and sets administrator renewal settings using the operator header', async () => {
        const settings = { renew_time: 24, renew_max: 3 };
        const { requests, transport } = createTransport(jsonResponse(200, settings));
        const client = new RestClient('https://api.example.test/v1', { transport, operatorUserId: 'admin-1' });

        await expect(client.admin.getRenewSettings()).resolves.toEqual(settings);
        await expect(client.admin.setRenewSettings(settings)).resolves.toEqual(settings);

        expect(requests.map(request => `${request.method} ${request.url.pathname}`)).toEqual([
            'GET /v1/admin/containers/renew',
            'POST /v1/admin/containers/renew',
        ]);
        expect(requests.every(request => request.headers[ADMIN_OPERATOR_USER_ID_HEADER] === 'admin-1')).toBe(true);
        expect(readJsonBody(requests[1])).toEqual(settings);
    });

    it('uses the administrator maintenance rule endpoints and request contracts', async () => {
        const rule = {
            id: 7,
            type: 'scheduled',
            enabled: true,
            template: { message: 'maintenance' },
            scope: 2,
            announcement: 'Scheduled maintenance',
        };
        const responses = [
            jsonResponse(200, [rule]),
            jsonResponse(200, rule),
            jsonResponse(200, rule),
            jsonResponse(200, { ...rule, enabled: false }),
            { statusCode: 204, body: Buffer.alloc(0) },
        ];
        const requests: RestHttpRequest[] = [];
        const transport = vi.fn(async (request: RestHttpRequest): Promise<RestHttpResponse> => {
            requests.push(request);
            return responses.shift()!;
        });
        const client = new RestClient('https://api.example.test/v1', { transport, operatorUserId: 'admin-1' });

        await expect(client.admin.listMaintenance()).resolves.toEqual([rule]);
        await expect(client.admin.createMaintenance({
            type: 'scheduled', enabled: true, template: { message: 'maintenance' }, scope: 2,
            announcement: 'Scheduled maintenance',
        })).resolves.toEqual(rule);
        await expect(client.admin.getMaintenance(7)).resolves.toEqual(rule);
        await expect(client.admin.updateMaintenance(7, { enabled: false })).resolves.toEqual({ ...rule, enabled: false });
        await expect(client.admin.deleteMaintenance(7)).resolves.toBeUndefined();

        expect(requests.map(request => `${request.method} ${request.url.pathname}`)).toEqual([
            'GET /v1/admin/maintenance',
            'POST /v1/admin/maintenance',
            'GET /v1/admin/maintenance/7',
            'POST /v1/admin/maintenance/7',
            'POST /v1/admin/maintenance/7/delete',
        ]);
        expect(readJsonBody(requests[1])).toEqual({
            type: 'scheduled', enabled: true, template: { message: 'maintenance' }, scope: 2,
            announcement: 'Scheduled maintenance',
        });
        expect(readJsonBody(requests[3])).toEqual({ enabled: false });
        expect(requests.every(request => request.headers[ADMIN_OPERATOR_USER_ID_HEADER] === 'admin-1')).toBe(true);
    });

    it('rejects invalid renewal settings without sending a request', async () => {
        const { requests, transport } = createTransport(jsonResponse(200, { renew_time: 24, renew_max: 3 }));
        const client = new RestClient('https://api.example.test', { transport, operatorUserId: 'admin-1' });

        for (const value of [0, -1, 1.5, Number.NaN, '2']) {
            await expect(client.admin.setRenewSettings({ renew_time: value as never, renew_max: 3 }))
                .rejects.toMatchObject({ kind: 'request', code: REST_ERROR_CODES.REQUEST });
        }
        expect(requests).toHaveLength(0);
    });

    it('rejects malformed administrator renewal settings responses', async () => {
        for (const response of [{ renew_time: 0, renew_max: 3 }, { renew_time: 24, renew_max: '3' }]) {
            const { transport } = createTransport(jsonResponse(200, response));
            const client = new RestClient('https://api.example.test', { transport, operatorUserId: 'admin-1' });
            await expect(client.admin.getRenewSettings()).rejects.toMatchObject({
                kind: 'response',
                code: REST_ERROR_CODES.INVALID_RESPONSE,
            });
        }
    });

    it('requires an administrator operator ID for renewal settings requests', async () => {
        const { transport } = createTransport(jsonResponse(200, { renew_time: 24, renew_max: 3 }));
        const client = new RestClient('https://api.example.test', { transport });

        await expect(client.admin.getRenewSettings()).rejects.toMatchObject({
            kind: 'request',
            code: REST_ERROR_CODES.REQUEST,
        });
        expect(transport).not.toHaveBeenCalled();
    });

    it('loads history as a direct array through the protected administrator endpoint', async () => {
        const history = [{
            service_id: 'history-1',
            container_type: 'future_container_type',
            user_id: 'user-1',
            gitee_user: '',
            gitee_repository: '',
            gitee_branch: null,
            gitee_url: '',
            authorize_general_account: false,
            created_time: '2026-12-11T08:00:00+08:00',
            deleted_time: null,
        }];
        const { requests, transport } = createTransport(jsonResponse(200, history));
        const client = new RestClient('https://api.example.test/v1', { transport, operatorUserId: ' admin-1 ' });

        await expect(client.admin.getHistoryData()).resolves.toEqual(history);
        expect(requests).toHaveLength(1);
        expect(requests[0].method).toBe('GET');
        expect(requests[0].url.pathname).toBe('/v1/admin/data/history');
        expect(requests[0].url.search).toBe('');
        expect(requests[0].headers[ADMIN_OPERATOR_USER_ID_HEADER]).toBe('admin-1');
    });

    it('propagates history endpoint HTTP and network failures', async () => {
        for (const statusCode of [401, 403, 500]) {
            const { transport } = createTransport(jsonResponse(statusCode, {
                code: `history_${statusCode}`,
                message: `history error ${statusCode}`,
            }));
            const client = new RestClient('https://api.example.test', { transport, operatorUserId: 'admin-1' });

            await expect(client.admin.getHistoryData()).rejects.toMatchObject({
                kind: 'http',
                code: `history_${statusCode}`,
                statusCode,
            });
        }

        const { transport } = createTransport(new Error('connection refused'));
        const client = new RestClient('https://api.example.test', { transport, operatorUserId: 'admin-1' });
        await expect(client.admin.getHistoryData()).rejects.toMatchObject({
            kind: 'network',
            code: REST_ERROR_CODES.NETWORK,
        });
    });

    it('rejects history responses that are not a direct JSON array', async () => {
        for (const value of [{ history: [] }, [null], ['invalid'], [[]]]) {
            const { transport } = createTransport(jsonResponse(200, value));
            const client = new RestClient('https://api.example.test', { transport, operatorUserId: 'admin-1' });

            await expect(client.admin.getHistoryData()).rejects.toMatchObject({
                kind: 'response',
                code: REST_ERROR_CODES.INVALID_RESPONSE,
            });
        }
    });

    it('recognizes maintenance responses with a missing message and preserves the original message when present', async () => {
        const cases: Array<{ body: unknown; message: string }> = [
            { body: { code: 'CL_MAINTENANCE', message: ' Scheduled maintenance\n ' }, message: ' Scheduled maintenance\n ' },
            { body: { code: 'CL_MAINTENANCE' }, message: '' },
            { body: { code: 'CL_MAINTENANCE', message: null }, message: '' },
            { body: { code: 'CL_MAINTENANCE', message: 42 }, message: '' },
        ];

        for (const { body, message } of cases) {
            const { transport } = createTransport(jsonResponse(512, body));
            const client = new RestClient('https://api.example.test', { transport });

            await expect(client.user.getContainer('service-1')).rejects.toMatchObject({
                kind: 'http',
                code: 'CL_MAINTENANCE',
                statusCode: 512,
                message,
            });
        }
    });

    it('does not treat other 512 errors or maintenance codes on another status as announcements', async () => {
        const cases = [
            { statusCode: 512, body: { code: 'other', message: 'other error' } },
            { statusCode: 500, body: { code: 'CL_MAINTENANCE' } },
        ];

        for (const { statusCode, body } of cases) {
            const { transport } = createTransport(jsonResponse(statusCode, body));
            const client = new RestClient('https://api.example.test', { transport });

            await expect(client.user.getContainer('service-1')).rejects.not.toMatchObject({ code: 'CL_MAINTENANCE' });
        }
    });

    it('maps empty URLs, HTTP errors, invalid JSON, and network failures to stable errors', async () => {
        const emptyUrlTransport = createTransport(jsonResponse(200, {}));
        const emptyUrlClient = new RestClient('', { transport: emptyUrlTransport.transport });

        await expect(emptyUrlClient.user.getContainer('id')).rejects.toMatchObject({
            kind: 'configuration',
            code: REST_ERROR_CODES.API_URL_MISSING,
            message: '未配置后端 云端沙箱 管理服务的 API 地址',
        });
        expect(emptyUrlTransport.transport).not.toHaveBeenCalled();

        for (const statusCode of [400, 401, 404, 409, 500, 502]) {
            const { transport } = createTransport(jsonResponse(statusCode, {
                code: `api_${statusCode}`,
                message: `错误 ${statusCode}`,
            }));
            const client = new RestClient('http://api.example.test', { transport });

            await expect(client.user.getContainer('id')).rejects.toMatchObject({
                kind: 'http',
                code: `api_${statusCode}`,
                statusCode,
                message: `错误 ${statusCode}`,
            });
        }

        const invalidJson = createTransport({ statusCode: 200, body: Buffer.from('not-json') });
        await expect(new RestClient('http://api.example.test', { transport: invalidJson.transport }).user.getContainer('id'))
            .rejects.toMatchObject({ kind: 'response', code: REST_ERROR_CODES.INVALID_RESPONSE });

        const networkFailure = createTransport(new Error('connection refused'));
        await expect(new RestClient('http://api.example.test', { transport: networkFailure.transport }).user.getContainer('id'))
            .rejects.toMatchObject({ kind: 'network', code: REST_ERROR_CODES.NETWORK });
    });

    it('maps a successful empty response to void for action endpoints', async () => {
        const { transport } = createTransport({ statusCode: 204, body: Buffer.alloc(0) });
        const client = new RestClient({ baseUrl: 'http://api.example.test', transport });

        await expect(client.user.stopContainer('id')).resolves.toBeUndefined();
    });

    it('uses service_id and the bound operator header for 码云 APIs', async () => {
        const { requests, transport } = createTransport(jsonResponse(200, { git_status: 'credential_required' }));
        const client = new RestClient('https://api.example.test', { transport });

        await expect(client.git.getGitState('service/id', ' user-1 ')).resolves.toEqual({ git_status: 'credential_required' });
        await client.git.submitGitCredential('service/id', 'user-1', {
            type: 'password',
            git_username: 'git-user',
            git_email: '',
            git_password: 'secret-token',
            persist: false,
        });
        await expect(client.git.reportUserCancelled('service/id', 'user-1'))
            .resolves.toEqual({ git_status: 'credential_required' });
        await expect(client.git.reportGitFailure('service/id', 'user-1', 'failed_initialize'))
            .resolves.toEqual({ git_status: 'credential_required' });
        await expect(client.git.getGitStateV2('service/id', 'user-1'))
            .resolves.toEqual({ git_status: 'credential_required' });
        await expect(client.git.reportUserCancelledV2('service/id', 'user-1'))
            .resolves.toEqual({ git_status: 'credential_required' });
        await expect(client.git.reportGitFailureV2('service/id', 'user-1', 'failed_initialize'))
            .resolves.toEqual({ git_status: 'credential_required' });

        expect(requests.map(request => `${request.method} ${request.url.pathname}`)).toEqual([
            'GET /git/service%2Fid/state',
            'POST /git/service%2Fid/credential',
            'POST /git/service%2Fid/report',
            'POST /git/service%2Fid/report',
            'GET /git/v2/service%2Fid/state',
            'POST /git/v2/service%2Fid/report',
            'POST /git/v2/service%2Fid/report',
        ]);
        expect(requests.every(request => request.headers[ADMIN_OPERATOR_USER_ID_HEADER] === 'user-1')).toBe(true);
        expect(requests.map(request => request.headers['X-Clone-Protocol'])).toEqual(['1', undefined, '1', '1', '2', '2', '2']);
        expect(readJsonBody(requests[1])).toEqual({
            type: 'password',
            git_username: 'git-user',
            git_email: '',
            git_password: 'secret-token',
            persist: false,
        });
        expect(readJsonBody(requests[2])).toEqual({ git_status: 'failed_user_cancelled' });
        expect(readJsonBody(requests[3])).toEqual({ git_status: 'failed_initialize' });
        expect(requests.some(request => request.url.pathname.includes('/credential') && request.method === 'GET')).toBe(false);
    });

    it('accepts a 204 response for 码云 credential submission', async () => {
        const { transport } = createTransport({ statusCode: 204, body: Buffer.alloc(0) });
        const client = new RestClient('https://api.example.test', { transport });

        await expect(client.git.submitGitCredential('service-1', 'user-1', {
            type: 'password',
            git_username: 'git-user',
            git_email: '',
            git_password: 'secret-token',
            persist: true,
        })).resolves.toBeUndefined();
    });

    it('keeps legacy_clone isolated to the V2 state response type', async () => {
        const { requests, transport } = createTransport(jsonResponse(200, { git_status: 'legacy_clone' }));
        const client = new RestClient('https://api.example.test', { transport });

        await expect(client.git.getGitStateV2('service-1', 'user-1')).resolves.toEqual({ git_status: 'legacy_clone' });
        expect(requests[0].url.pathname).toBe('/git/v2/service-1/state');
        expect(requests[0].headers['X-Clone-Protocol']).toBe('2');
    });

    it('rejects missing 码云 operator IDs before sending a request', async () => {
        const { transport } = createTransport(jsonResponse(200, { git_status: 'starting' }));
        const client = new RestClient('https://api.example.test', { transport });

        await expect(client.git.getGitState('service-1', '   ')).rejects.toMatchObject({
            kind: 'request',
            code: REST_ERROR_CODES.REQUEST,
            message: 'Git API 操作用户 ID 不能为空',
        });
        expect(transport).not.toHaveBeenCalled();
    });

    it('maps 码云 API HTTP and network failures to the shared stable errors', async () => {
        for (const statusCode of [409, 404, 401, 403, 500, 502]) {
            const { transport } = createTransport(jsonResponse(statusCode, {
                code: `git_${statusCode}`,
                message: `码云错误 ${statusCode}`,
            }));
            const client = new RestClient('https://api.example.test', { transport });

            await expect(client.git.getGitState('service-1', 'user-1')).rejects.toMatchObject({
                kind: 'http',
                code: `git_${statusCode}`,
                statusCode,
            });
        }

        const { transport } = createTransport(new Error('connection refused'));
        const client = new RestClient('https://api.example.test', { transport });
        await expect(client.git.reportUserCancelled('service-1', 'user-1')).rejects.toMatchObject({
            kind: 'network',
            code: REST_ERROR_CODES.NETWORK,
        });
    });

    it('does not expose a transport error secret in the formatted 码云 API error', async () => {
        const { transport } = createTransport(new Error('secret-token'));
        const client = new RestClient('https://api.example.test', { transport });

        const error = await client.git.getGitState('service-1', 'user-1').catch(value => value);
        expect(formatRestClientError(error)).not.toContain('secret-token');
    });

    it('returns raw text for the administrator container log endpoint', async () => {
        const { requests, transport } = createTransport({
            statusCode: 200,
            body: Buffer.from('line 1\nline 2\n', 'utf8'),
        });
        const client = new RestClient({ baseUrl: 'http://api.example.test', transport, operatorUserId: 'admin-1' });

        await expect(client.admin.getContainerLog('container-1')).resolves.toBe('line 1\nline 2\n');
        expect(requests[0].headers.Accept).toBe('text/plain');
        expect(requests[0].headers[ADMIN_OPERATOR_USER_ID_HEADER]).toBe('admin-1');
    });

    it('maps an unauthorized administrator response and keeps the operator header', async () => {
        const { requests, transport } = createTransport(jsonResponse(401, {
            code: 'unauthorized',
            message: '未认证',
        }));
        const client = new RestClient('http://api.example.test', { transport, operatorUserId: 'admin-1' });

        await expect(client.admin.getState()).rejects.toMatchObject({
            kind: 'http',
            code: 'unauthorized',
            statusCode: 401,
            message: '未认证',
        });
        expect(requests[0].headers[ADMIN_OPERATOR_USER_ID_HEADER]).toBe('admin-1');
    });

    it('rejects unsafe multipart filenames', () => {
        expect(() => buildMultipartBody({
            file: Buffer.from('tar'),
            filename: 'image\n.tar',
            auto_push: false,
        })).toThrowError(new RestClientError('request', REST_ERROR_CODES.REQUEST, '镜像文件名无效'));
    });

    it('rejects malformed API URLs before making a request', async () => {
        const { transport } = createTransport(jsonResponse(200, {}));
        const error = await clientError(new RestClient('ftp://api.example.test', { transport }));

        expect(error).toBeInstanceOf(RestClientError);
        expect(error).toMatchObject({ kind: 'configuration', code: REST_ERROR_CODES.INVALID_API_URL });
        expect(transport).not.toHaveBeenCalled();
    });
});

async function clientError(client: RestClient): Promise<unknown> {
    try {
        await client.user.getContainer('id');
    } catch (error) {
        return error;
    }
    throw new Error('Expected the client request to fail');
}

function readJsonBody(request: RestHttpRequest): unknown {
    expect(request.headers['Content-Type']).toBe('application/json');
    return JSON.parse(Buffer.from(request.body ?? '').toString('utf8')) as unknown;
}

async function listen(server: http.Server): Promise<number> {
    await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => resolve());
    });
    const address = server.address();
    if (!address || typeof address === 'string') {
        throw new Error('Expected the test HTTP server to expose a TCP address');
    }
    return address.port;
}

async function close(server: http.Server): Promise<void> {
    await new Promise<void>((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
    });
}
