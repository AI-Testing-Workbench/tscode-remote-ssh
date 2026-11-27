import { isContainerCreationTypeValue, type ContainerCreationTypeValue } from '../api/models';

export type AdminDefaultImageType = 'testagent_cloud' | 'autotest_cloud';

export interface AdminContainerType {
    type: ContainerCreationTypeValue;
    label: string;
}

export interface AdminDefaultImageGroup {
    type: AdminDefaultImageType;
    label: string;
}

export const ADMIN_CONTAINER_TYPES: AdminContainerType[] = [
    { type: 'testagent_cloud', label: '默认镜像' },
    { type: 'testagent_cloud_chrome', label: '浏览器执行镜像' },
    { type: 'autotest_cloud', label: '自动化跑批镜像' },
];

export const ADMIN_DEFAULT_IMAGE_GROUPS: AdminDefaultImageGroup[] = [
    { type: 'testagent_cloud', label: '默认镜像' },
    { type: 'autotest_cloud', label: '自动化跑批镜像' },
];

const DEFAULT_IMAGE_TYPE_BY_CONTAINER: Record<ContainerCreationTypeValue, AdminDefaultImageType> = {
    testagent_cloud: 'testagent_cloud',
    testagent_cloud_chrome: 'testagent_cloud',
    autotest_cloud: 'autotest_cloud',
};

export function containerTypeOf(value: unknown): ContainerCreationTypeValue | undefined {
    return isContainerCreationTypeValue(value) ? value : undefined;
}

export function containerTypeLabel(type: string | null | undefined): string {
    return ADMIN_CONTAINER_TYPES.find(entry => entry.type === type)?.label ?? '未知类型';
}

export function defaultImageTypeForContainer(type: ContainerCreationTypeValue): AdminDefaultImageType {
    return DEFAULT_IMAGE_TYPE_BY_CONTAINER[type];
}

export function defaultImageGroupLabel(type: string): string {
    return ADMIN_DEFAULT_IMAGE_GROUPS.find(entry => entry.type === type)?.label ?? '未知类型';
}
