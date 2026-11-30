import type {
    AdminContainerResponse,
    AdminStateResponse,
    ContainerLimitResponse,
    ImageListItem,
} from '../api/models';

export type AdminTab = 'images' | 'containers' | 'volume' | 'whitelist' | 'adminUsers';

export type AdminPageStatus = 'loading' | 'ready' | 'error' | 'forbidden';

export type VolumePageStatus = 'idle' | 'loading' | 'disabled' | 'external' | 'ready' | 'error';

export interface AdminVolumeState {
    status: VolumePageStatus;
    frameUrl?: string;
    frameMode?: 'direct' | 'bridge';
    externalUrl?: string;
    error?: string;
}

export interface AdminDefaultImage {
    type: string;
    fullName: string | null;
}

export interface AdminRenewSettingsState {
    status: 'loading' | 'ready' | 'error';
    renew_time?: number;
    renew_max?: number;
    error?: string;
}

export interface AdminPanelState {
    status: AdminPageStatus;
    activeTab: AdminTab;
    search: string;
    selectedImageFilename?: string;
    error?: string;
    images: ImageListItem[];
    defaultImages: AdminDefaultImage[];
    containers: AdminContainerResponse[];
    processingServiceIds?: string[];
    orphanContainerIds: string[];
    stats?: AdminStateResponse;
    limit?: ContainerLimitResponse;
    renewSettings?: AdminRenewSettingsState;
    whitelistUsers: string[];
    adminUsers: string[];
    volume?: AdminVolumeState;
}
