import type { ContainerLimitResponse } from '../api/models';

export interface ContainerResourceLimits {
    cpu_r: number;
    cpu: number;
    memory_r: number;
    memory: number;
}

export function isValidContainerResourceLimits(value: unknown): value is ContainerResourceLimits {
    const record = asRecord(value);
    if (!record) {
        return false;
    }

    const { cpu_r, cpu, memory_r, memory } = record;
    return isFinitePositiveNumber(cpu_r)
        && isFinitePositiveNumber(cpu)
        && Number.isSafeInteger(memory_r) && (memory_r as number) > 0
        && Number.isSafeInteger(memory) && (memory as number) > 0
        && (cpu_r as number) <= (cpu as number)
        && (memory_r as number) <= (memory as number);
}

export function isValidContainerLimitResponse(value: unknown): value is ContainerLimitResponse {
    const record = asRecord(value);
    return Boolean(record
        && Number.isSafeInteger(record.container_limit) && (record.container_limit as number) >= 0
        && typeof record.delete_failed_container === 'boolean'
        && isValidContainerResourceLimits(record));
}

function isFinitePositiveNumber(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return undefined;
    }
    return value as Record<string, unknown>;
}
