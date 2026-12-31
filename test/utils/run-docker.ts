import { spawnSync } from 'child_process';

const DOCKER_COMMAND_TIMEOUT_MS = 120_000;

export function runDocker(args: string[], allowMissing = false, timeoutMs = DOCKER_COMMAND_TIMEOUT_MS): string {
    const result = spawnSync('docker', args, { encoding: 'utf8', timeout: timeoutMs });

    // Never include spawnargs, environment values or remote commands in test errors.
    if (result.error) {
        const code = (result.error as NodeJS.ErrnoException).code;
        throw new Error(`docker ${args[0]} failed: ${code ?? 'spawn error'}`);
    }

    if (result.status === null) {
        throw new Error(`docker ${args[0]} terminated: ${result.signal ?? 'unknown signal'}`);
    }

    if (result.status !== 0) {
        // --rm or a concurrent stale-container sweep can win the removal race.
        if (allowMissing && /no such (?:container|object):/i.test(result.stderr)) {
            return '';
        }
        const detail = args[0] === 'run' || args[0] === 'exec' ? '' : `: ${result.stderr.trim()}`;
        throw new Error(`docker ${args[0]} failed (${result.status})${detail}`);
    }

    return (result.stdout || '').trim();
}
