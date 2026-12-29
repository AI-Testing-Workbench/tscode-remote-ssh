export const MAINTENANCE_TYPES = [
    { type: 'api_maintenance', label: 'API 维护' },
] as const;

export type KnownMaintenanceType = typeof MAINTENANCE_TYPES[number]['type'];
