import * as vscode from 'vscode';
import { ContainerInitializationError, formatContainerInitializationError } from './containerInitializationPoller';
import { showCopyableErrorMessage } from './copyableErrorMessage';
import { showMaintenanceAnnouncement } from './maintenanceNotifications';

export function withContainerCreationProgress<T>(task: () => Promise<T>): Promise<T> {
    return Promise.resolve(vscode.window.withProgress({
        title: '正在创建云端沙箱 服务...',
        location: vscode.ProgressLocation.Notification,
        cancellable: false,
    }, task));
}

export function showContainerCreationSuccess(): void {
    void vscode.window.showInformationMessage('云端沙箱 服务创建成功');
}

export function isContainerCreationCancelled(error: unknown): boolean {
    return error instanceof ContainerInitializationError && error.code === 'creation_cancelled';
}

export function showContainerCreationCancelled(): void {
    void vscode.window.showInformationMessage('云端沙箱 服务创建已取消');
}

export function showContainerCreationError(error: unknown, copyable = true): void {
    if (isContainerCreationCancelled(error)) {
        showContainerCreationCancelled();
        return;
    }
    if (showMaintenanceAnnouncement(error)) {
        return;
    }
    const message = formatContainerInitializationError(error);
    if (copyable) {
        void showCopyableErrorMessage(message, { modal: true });
        return;
    }
    void vscode.window.showErrorMessage(message, { modal: true });
}
