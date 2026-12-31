import { createHash, randomUUID } from 'node:crypto';
import { homedir, hostname } from 'node:os';
import { getMappedPort } from './get-mapped-port';
import { runDocker } from './run-docker';
import { waitForSSHReady } from './wait-for-ssh-ready';

const runId = randomUUID();
// PIDs are local to the machine running Vitest, not necessarily the Docker host.
const scope = createHash('sha256').update(JSON.stringify([hostname(), homedir(), process.cwd()])).digest('hex');
const projectLabels = ['tscode.remote.test=true', `tscode.remote.scope=${scope}`];
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const dockerId = /^[0-9a-f]{64}$/;
const prefix = 'open-remote-ssh-test-';

function ownerExited(value: string): boolean {
    const pid = Number(value);
    if (!/^[1-9]\d*$/.test(value) || pid > 0x7fffffff) {
        return false;
    }
    try {
        process.kill(pid, 0);
        return false;
    } catch (error) {
        // Access denied or an unknown error is not evidence of a dead worker.
        return (error as NodeJS.ErrnoException).code === 'ESRCH';
    }
}

function removeContainer(id: string, volumes: string[]): void {
    runDocker(['rm', '-fv', id], true);
    if (runDocker(['ps', '-aq', '--no-trunc', '--filter', `id=${id}`])) {
        throw new Error(`Test container ${id} still exists after docker rm -fv`);
    }
    for (const volume of volumes.filter(value => dockerId.test(value))) {
        if (runDocker(['volume', 'ls', '-q', '--filter', `name=^${volume}$`])) {
            throw new Error(`Test volume ${volume} still exists after removing ${id}`);
        }
    }
}

function cleanContainers(currentName?: string): void {
    const ids = runDocker([
        'ps', '-aq', '--no-trunc', ...projectLabels.flatMap(label => ['--filter', `label=${label}`]),
    ]);
    for (const id of ids.split(/\s+/).filter(value => dockerId.test(value))) {
        // Inspect by immutable ID. Never read the container's environment or remove by name.
        const details = runDocker([
            'inspect', '--type=container', '--format',
            '{{.Name}}\n{{json .Config.Labels}}\n{{range .Mounts}}{{if eq .Type "volume"}}{{println .Name}}{{end}}{{end}}', id,
        ], true);
        if (!details) {
            continue;
        }
        const [name, rawLabels, ...volumes] = details.split(/\r?\n/);
        const labels: Record<string, string> = JSON.parse(rawLabels);
        const batch = labels?.['tscode.remote.run-id'];
        if (labels?.['tscode.remote.test'] !== 'true' || labels['tscode.remote.scope'] !== scope || !uuid.test(batch)
            || !name.startsWith(`/${prefix}`) || !uuid.test(name.slice(prefix.length + 1))) {
            continue;
        }
        const pid = labels['tscode.remote.pid'];
        const owned = currentName !== undefined
            ? name === `/${currentName}` && batch === runId && pid === String(process.pid)
            : batch !== runId && /^\d{13}$/.test(labels['tscode.remote.created-at']) && ownerExited(pid);
        if (owned) {
            removeContainer(id, volumes);
        }
    }
}

export function createDockerSSH(server: { image: string; username: string; password: string }) {
    const name = `${prefix}${randomUUID()}`;
    let active = false;

    function dispose(): void {
        if (!active) {
            return;
        }
        try {
            cleanContainers(name);
        } finally {
            active = false;
            process.off('exit', onExit);
            process.off('SIGINT', onSignal);
            process.off('SIGTERM', onSignal);
        }
    }

    function onExit(): void {
        try {
            dispose();
        } catch (error) {
            console.error('Docker SSH cleanup failed:', error);
            process.exitCode = 1;
        }
    }

    function onSignal(signal: NodeJS.Signals): void {
        onExit();
        // Preserve the default signal action when the runner has no handler of its own.
        if (process.listenerCount(signal) === 0) {
            process.kill(process.pid, signal);
        }
    }

    async function start(): Promise<number> {
        cleanContainers();
        active = true;
        process.once('exit', onExit);
        process.once('SIGINT', onSignal);
        process.once('SIGTERM', onSignal);
        try {
            const labels = [
                ...projectLabels, `tscode.remote.run-id=${runId}`,
                `tscode.remote.pid=${process.pid}`, `tscode.remote.created-at=${Date.now()}`,
            ];
            runDocker([
                'run', '--detach', '--rm', '--name', name,
                ...labels.flatMap(label => ['--label', label]),
                '--publish', '2222',
                '--env', `USER_NAME=${server.username}`,
                '--env', `USER_PASSWORD=${server.password}`,
                '--env', 'PASSWORD_ACCESS=true',
                '--env', 'SUDO_ACCESS=false',
                '--env', 'LOG_STDOUT=true',
                server.image,
            ]);
            const port = getMappedPort(name);
            await waitForSSHReady(server.username, server.password, port, 60_000);
            return port;
        } catch (error) {
            // Report cleanup errors separately without masking the setup failure.
            onExit();
            throw error;
        }
    }

    return { name, start, dispose };
}
