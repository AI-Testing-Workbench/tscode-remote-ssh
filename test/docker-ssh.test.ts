import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createDockerSSH } from './utils/docker-ssh';
import { runDocker } from './utils/run-docker';
import { waitForSSHReady } from './utils/wait-for-ssh-ready';

const { docker, spawn } = vi.hoisted(() => {
    const docker = vi.fn<(args: string[]) => string>();
    const spawn = vi.fn((_command: string, args: string[]) => ({ status: 0, stdout: docker(args), stderr: '' }));
    return { docker, spawn };
});
vi.mock('child_process', () => ({ spawnSync: spawn }));
vi.mock('./utils/wait-for-ssh-ready', () => ({ waitForSSHReady: vi.fn() }));

const server = { image: 'local-test', username: 'fixture', password: 'fixture-only' };
const id = 'a'.repeat(64);
const volume = 'b'.repeat(64);
const containers = new Map<string, { name: string; labels: Record<string, string> }>();
let fixture: ReturnType<typeof createDockerSSH>;

beforeEach(() => {
    containers.clear();
    fixture = createDockerSSH(server);
    docker.mockImplementation(args => {
        const target = args[args.length - 1];
        switch (args[0]) {
            case 'run': {
                const labels = Object.fromEntries(args.filter((_, i) => args[i - 1] === '--label').map(arg => arg.split('=')));
                containers.set(id, { name: args[args.indexOf('--name') + 1], labels });
                return id;
            }
            case 'port': return '127.0.0.1:45678';
            case 'ps': return target.startsWith('id=') ? '' : [...containers.keys()].join('\n');
            case 'inspect': {
                const record = containers.get(target)!;
                return `/${record.name}\n${JSON.stringify(record.labels)}\n${volume}`;
            }
            case 'rm':
                containers.delete(target);
                return target;
            case 'volume': return '';
            default: throw new Error(`Unexpected docker operation: ${args[0]}`);
        }
    });
});

afterEach(() => {
    fixture.dispose();
    vi.restoreAllMocks();
});

it('removes the exact container with its anonymous volumes once and verifies both', async () => {
    const baseline = process.listenerCount('exit');
    expect(await fixture.start()).toBe(45678);
    expect(containers.get(id)?.labels).toMatchObject({
        'tscode.remote.test': 'true', 'tscode.remote.pid': String(process.pid),
        'tscode.remote.run-id': expect.any(String), 'tscode.remote.scope': expect.any(String),
    });
    fixture.dispose();
    fixture.dispose();
    expect(process.listenerCount('exit')).toBe(baseline);
    expect(docker.mock.calls.filter(([args]) => args[0] === 'rm')).toEqual([[['rm', '-fv', id]]]);
    expect(docker).toHaveBeenCalledWith(['ps', '-aq', '--no-trunc', '--filter', `id=${id}`]);
    expect(docker).toHaveBeenCalledWith(['volume', 'ls', '-q', '--filter', `name=^${volume}$`]);
});

it('cleans up immediately when SSH setup fails', async () => {
    vi.mocked(waitForSSHReady).mockRejectedValueOnce(new Error('not ready'));
    await expect(fixture.start()).rejects.toThrow('not ready');
    expect(containers.size).toBe(0);
});

it('cleans up synchronously on worker exit', async () => {
    const before = process.listeners('exit');
    await fixture.start();
    const handler = process.listeners('exit').find(listener => !before.includes(listener));
    expect(handler).toBeDefined();
    handler!(1);
    expect(containers.size).toBe(0);
    expect(process.listeners('exit')).toEqual(before);
});

it.each(['SIGINT', 'SIGTERM'] as const)('cleans up synchronously on %s and releases listeners', async signal => {
    const before = process.listeners(signal);
    const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
    await fixture.start();
    // Invoke only the fixture listener, not Vitest's process handlers.
    const handler = process.listeners(signal).find(listener => !before.includes(listener));
    expect(handler).toBeDefined();
    handler!(signal);
    expect(containers.size).toBe(0);
    expect(process.listeners(signal)).toEqual(before);
    if (before.length === 0) {
        expect(kill).toHaveBeenCalledWith(process.pid, signal);
    }
});

it('only reaps a prior worker proven dead within the same project scope', async () => {
    await fixture.start();
    const { labels } = containers.get(id)!;
    fixture.dispose();
    const add = (key: string, pid: string, overrides = {}) => containers.set(key.repeat(64), {
        name: `open-remote-ssh-test-${randomUUID()}`,
        labels: { ...labels, 'tscode.remote.run-id': randomUUID(), 'tscode.remote.pid': pid, ...overrides },
    });
    add('b', '101');
    add('c', '102');
    add('d', '103');
    add('e', '101', { 'tscode.remote.scope': 'other' });
    add('f', '101', { 'tscode.remote.test': 'false' });
    add('1', '0');
    add('2', '101', { 'tscode.remote.run-id': 'unknown' });
    const kill = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
        expect(signal).toBe(0);
        if (pid === 102) {
            return true;
        }
        throw Object.assign(new Error(), { code: pid === 101 ? 'ESRCH' : 'EPERM' });
    });
    await fixture.start();
    fixture.dispose();
    expect(kill).toHaveBeenCalledTimes(3);
    expect([...containers.keys()]).toEqual(['c', 'd', 'e', 'f', '1', '2'].map(key => key.repeat(64)));
});

it('reports a volume left behind instead of pruning or ignoring it', async () => {
    await fixture.start();
    const normal = docker.getMockImplementation()!;
    docker.mockImplementation(args => args[0] === 'volume' ? volume : normal(args));
    expect(() => fixture.dispose()).toThrow(`Test volume ${volume} still exists`);
    expect(docker.mock.calls.some(([args]) => args.includes('prune'))).toBe(false);
});

it('only tolerates already removed containers and never echoes run credentials', () => {
    const failed = (stderr: string) => ({ stdout: '', stderr, status: 1 });
    spawn.mockReturnValueOnce(failed('No such container: missing'));
    expect(runDocker(['rm', '-fv', id], true)).toBe('');
    spawn.mockReturnValueOnce(failed('access denied'));
    expect(() => runDocker(['rm', '-fv', id], true)).toThrow('access denied');
    spawn.mockReturnValueOnce(failed(server.password));
    expect(() => runDocker(['run', '--env', `USER_PASSWORD=${server.password}`])).toThrow(/^docker run failed \(1\)$/);
});
