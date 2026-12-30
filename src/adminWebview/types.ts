import type {
    AdminContainerResponse,
    AdminStateResponse,
    ContainerLimitResponse,
    ImageListItem,
    MaintenanceResponse,
    WhitelistUserResponse,
    WaitingQueueAdminItem,
} from '../api/models';
import type {
    DataPivotAggregate,
    DataPivotIntervalOption,
    DataPivotSelection,
} from '../dataPivot';

export type AdminTab = 'images' | 'containers' | 'volume' | 'whitelist' | 'adminUsers' | 'waitingQueue' | 'maintenance' | 'dataPivot';

export type AdminPageStatus = 'loading' | 'ready' | 'error' | 'forbidden';

export type VolumePageStatus = 'idle' | 'loading' | 'disabled' | 'external' | 'ready' | 'error';

export interface AdminVolumeState {
    status: VolumePageStatus;
    frameUrl?: string;
    frameMode?: 'direct' | 'bridge';
    externalUrl?: string;
    error?: string;
}

export interface AdminDataPivotState {
    status: 'idle' | 'loading' | 'ready' | 'error';
    selection: DataPivotSelection;
    intervalOptions: DataPivotIntervalOption[];
    aggregate?: DataPivotAggregate;
    error?: string;
    errorKind?: 'request' | 'selection';
}

export interface AdminMaintenanceState {
    status: 'idle' | 'loading' | 'ready' | 'error';
    rules: MaintenanceResponse[];
    error?: string;
}

export interface AdminWaitingQueueState {
    status: 'idle' | 'loading' | 'ready' | 'error';
    items: WaitingQueueAdminItem[];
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
    whitelistUsers: WhitelistUserResponse[];
    adminUsers: string[];
    volume?: AdminVolumeState;
    dataPivot?: AdminDataPivotState;
    maintenance?: AdminMaintenanceState;
    waitingQueue?: AdminWaitingQueueState;
}
