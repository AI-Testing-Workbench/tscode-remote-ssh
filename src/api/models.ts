import type { ContainerConfigEntry } from '../containerConfig';

export type ContainerTypeValue = 'testagent_cloud' | 'testagent_cloud_chrome' | 'autotest_cloud';
export type ContainerCreationTypeValue = ContainerTypeValue;

export function isContainerCreationTypeValue(value: unknown): value is ContainerCreationTypeValue {
    return value === 'testagent_cloud'
        || value === 'testagent_cloud_chrome'
        || value === 'autotest_cloud';
}

export type GitFailureStatus =
    | 'failed_timeout'
    | 'failed_max_attempts'
    | 'failed_unexpected_state'
    | 'failed_git'
    | 'failed_service'
    | 'failed_container'
    | 'failed_initialize'
    | 'failed_user_cancelled';

export type GitStatus =
    | 'waiting'
    | 'starting'
    | 'credential_required'
    | 'credential_rejected'
    | 'processing'
    | 'initialized'
    | GitFailureStatus;

export interface UserCreateContainerRequest {
    user_id: string;
    type?: ContainerCreationTypeValue;
    from?: string;
    skip_git?: boolean;
    enable_testagent_auto_start?: boolean;
    gitee_user?: string | null;
    gitee_repository?: string | null;
    gitee_branch?: string | null;
    gitee_url?: string | null;
    authorize_general_account?: boolean | null;
    auto_test_id?: string | null;
    source_business_id?: string | null;
    task_type?: number | null;
}

export type CreateContainerRequest = UserCreateContainerRequest;

export interface WaitingQueueCreateResponse {
    service_id: string;
}

export interface WaitingQueueUserItem {
    service_id: string;
    waiting_ahead: number;
}

export interface WaitingQueueDeleteRequest {
    user_id: string;
    max_count: number;
}

export interface WaitingQueueDeleteResponse {
    deleted_count: number;
}

export interface WaitingQueueAdminItem {
    user_id: string;
    service_id: string;
    processing: boolean;
}

export interface UserContainerQuery {
    user_id: string;
    container_type?: ContainerTypeValue | null;
    gitee_user?: string | null;
    gitee_repository?: string | null;
    gitee_branch?: string | null;
}

export interface ServiceIdsResponse {
    service_ids: string[];
}

export interface GiteeUrlHistoryItem {
    gitee_url: string;
    gitee_branch: string;
}

export interface GiteeUrlsResponse {
    gitee_urls: GiteeUrlHistoryItem[];
}

export interface ContainerStatusResponse {
    service_id: string;
    type?: string | null;
    novnc_url?: string | null;
    status: string;
    git_fin_status?: string;
    renew_count?: number;
    endpoint?: string | null;
    started_at?: string | null;
    expires_at?: string | null;
    api_url?: string | null;
    api_token?: string;
    file_share_url?: string;
    cpu_usage?: number | null;
    memory_usage?: number | null;
    gitee_user: string;
    gitee_repository: string;
    gitee_url: string;
    gitee_branch: string | null;
    auto_test_id: string | null;
    source_business_id: string | null;
    task_type: number | null;
}

export interface ContainerStatusListResponse {
    containers: ContainerStatusResponse[];
}

export interface CreateContainerResponse {
    service_id: string;
    type?: string | null;
    novnc_url?: string | null;
    status: string;
    endpoint?: string | null;
    started_at?: string | null;
    expires_at?: string | null;
    api_url?: string | null;
    api_token?: string;
    file_share_url?: string;
    auto_test_id: string | null;
    source_business_id: string | null;
    task_type: number | null;
}

/** Receives the same SSH entry shape used by ContainerConfig; async work must be awaited or returned. */
export type PublicContainerCallback = (container: ContainerConfigEntry) => void | Promise<unknown>;

export interface PublicCreateContainerCallbacks {
    postCompleted?: PublicContainerCallback;
    gitInitialized?: PublicContainerCallback;
    /** This is the only create callback stage where syncFiles is allowed. */
    containerPrepared?: PublicContainerCallback;
}

export interface AdminCheckRequest {
    user_id: string;
}

export interface AdminCheckResponse {
    admin: boolean;
    limit: 'user' | 'repository' | 'whitelist' | 'none';
}

export type PublicFileSyncDirection = 'upload' | 'download';
export type PublicFileSyncConflict = 'overwrite' | 'skip';

export interface FileSyncResult {
    direction: PublicFileSyncDirection;
    copied: number;
    skipped: number;
    deleted: number;
    bytesTransferred: number;
    complete: boolean;
}

export interface AdminCreateContainerRequest {
    user_id: string;
    type?: ContainerCreationTypeValue;
    from?: string;
    replace?: string;
    skip_git?: boolean;
    enable_testagent_auto_start?: boolean;
    gitee_user?: string | null;
    gitee_repository?: string | null;
    gitee_branch?: string | null;
    gitee_url?: string | null;
    authorize_general_account?: boolean | null;
    image?: string | null;
    expiration_hours?: number | null;
    cpu?: number | null;
    memory?: number | null;
    cpu_r?: number | null;
    memory_r?: number | null;
    auto_test_id?: string | null;
    source_business_id?: string | null;
    task_type?: number | null;
}

export interface AdminContainerResponse {
    container_id: string;
    service_id: string;
    type?: string | null;
    novnc_url?: string | null;
    status: string;
    git_fin_status?: string;
    renew_count?: number;
    endpoint?: string | null;
    started_at?: string | null;
    expires_at?: string | null;
    api_url?: string | null;
    api_token?: string;
    file_share_url?: string;
    cpu_usage?: number | null;
    memory_usage?: number | null;
    image: string;
    user_id: string;
    gitee_user: string;
    gitee_repository: string;
    gitee_branch?: string | null;
    gitee_url: string;
    created_at: string;
    expiration_hours: number;
    authorize_general_account: boolean;
    deleted_at?: string | null;
    business_deleted: boolean;
    auto_test_id: string | null;
    source_business_id: string | null;
    task_type: number | null;
}

export type AdminCreateContainerResponse = Omit<AdminContainerResponse, 'git_fin_status' | 'renew_count'>;

export interface AdminContainerListResponse {
    containers: AdminContainerResponse[];
}

export interface UserContainerFileSummary {
    service_id: string;
    type: string;
    status: string;
    git_fin_status: string;
    expires_at: string | null;
    file_share_url: string;
    gitee_user: string;
    gitee_repository: string;
    gitee_url: string;
    gitee_branch: string | null;
}

export interface UserContainerFilesResponse {
    containers: UserContainerFileSummary[];
}

export interface OrphanContainerListResponse {
    container_ids: string[];
}

export interface OrphanContainerDeleteRequest {
    container_ids: string[];
}

export interface AdminStateResponse {
    container_count: number;
    whitelist_container_count: number;
    admin_container_count: number;
    whitelist_count: number;
    admin_count: number;
}

export interface VolumeStatusResponse {
    enabled: boolean;
    filebrowser_url: string | null;
    filebrowser_api_key: string | null;
    filebrowser_username: string | null;
    filebrowser_password: string | null;
}

export interface HistoryRecordResponse {
    service_id: string;
    container_type: string;
    user_id: string;
    gitee_user: string;
    gitee_repository: string;
    gitee_branch: string | null;
    gitee_url: string;
    authorize_general_account: boolean;
    created_time: string;
    deleted_time: string | null;
}

export interface ExpirationRequest {
    expiration_hours: number;
}

export interface ExpirationResponse {
    service_id: string;
    expires_at: string | null;
}

export interface ContainerLimitRequest {
    container_limit: number;
    cpu: number;
    memory: number;
    cpu_r: number;
    memory_r: number;
    delete_failed_container?: boolean;
}

export interface ContainerLimitResponse {
    container_limit: number;
    cpu: number;
    memory: number;
    cpu_r: number;
    memory_r: number;
    delete_failed_container: boolean;
}

export interface SessionCountResponse {
    total: number;
    idle: number;
    busy: number;
    retry: number;
    unknown: number;
}

export interface RenewSettingsRequest {
    renew_time: number;
    renew_max: number;
}

export type RenewSettingsResponse = RenewSettingsRequest;

export interface MaintenanceCreateRequest {
    type: string;
    enabled: boolean;
    template: Record<string, unknown>;
    scope: number;
    announcement?: string;
}

export type MaintenanceUpdateRequest = Partial<MaintenanceCreateRequest>;

export interface MaintenanceResponse extends Required<MaintenanceCreateRequest> {
    id: number;
}

export interface ImageReferenceRequest {
    full_name: string;
}

export interface SetDefaultImageRequest {
    full_name: string;
    type: ContainerTypeValue;
}

export interface ImageDeleteRequest {
    full_name: string;
    also_registry?: boolean;
}

export interface ImageListItem {
    id: string;
    full_name: string;
    registry: string;
    namespace: string;
    name: string;
    version: string;
    created_at?: string | null;
    size: number;
    status: string;
}

export interface ImageListResponse {
    images: ImageListItem[];
}

export interface DefaultImageResponse {
    full_name?: string | null;
    type?: string | null;
}

export interface UserIdRequest {
    user_id: string;
}

export interface UserIdsResponse {
    user_ids: string[];
}

export interface UserMutationResponse {
    user_id: string;
}

export interface WhitelistUserResponse {
    user_id: string;
    container_limit: number;
}

export interface WhitelistUserCreateRequest extends UserIdRequest {
    container_limit?: number;
}

export interface WhitelistUserLimitRequest extends UserIdRequest {
    container_limit: number;
}

export interface ErrorResponse {
    code: string;
    message: string;
}

export interface UploadImageInput {
    file: Uint8Array;
    filename: string;
    registry?: string | null;
    namespace?: string | null;
    auto_push: boolean;
}

export interface UploadImageFileInput {
    filePath: string;
    filename: string;
    registry?: string | null;
    namespace?: string | null;
    auto_push: boolean;
}

export type UploadImageRequest = UploadImageInput | UploadImageFileInput;

export interface GitStateResponse {
    git_status: GitStatus;
}

export type GitStateV2Status = GitStatus | 'legacy_clone';

export interface GitStateV2Response {
    git_status: GitStateV2Status;
}

export interface GitReportRequest {
    git_status: GitStatus;
}

export interface GitReportResponse {
    git_status: GitStatus;
}

export interface GitCredentialSubmitRequest {
    type: 'password';
    git_username: string;
    git_email: string;
    git_password: string;
    persist: boolean;
}
