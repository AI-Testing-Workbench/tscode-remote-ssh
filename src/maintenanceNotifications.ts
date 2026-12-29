import * as vscode from 'vscode';
import { RestClientError } from './api/restClient';

const notifiedErrors = new WeakSet<object>();

export interface MaintenanceAnnouncementOptions {
    showNotifications?: boolean;
    modal?: boolean;
}

export function showMaintenanceAnnouncement(
    error: unknown,
    options: MaintenanceAnnouncementOptions = {},
): boolean {
    const maintenanceError = findMaintenanceError(error);
    if (!maintenanceError) {
        return false;
    }

    const causeChain = getErrorCauseChain(error);
    if (options.showNotifications !== false && !causeChain.some(item => notifiedErrors.has(item))) {
        for (const item of causeChain) {
            notifiedErrors.add(item);
        }
        const announcement = maintenanceError.message.trim() ? maintenanceError.message : '(空)';
        if (options.modal === false) {
            void vscode.window.showInformationMessage(`TestAgent 云端沙箱 公告：${announcement}`);
        } else {
            void vscode.window.showInformationMessage('TestAgent 云端沙箱 公告', {
                modal: true,
                detail: announcement,
            });
        }
    }
    return true;
}

function findMaintenanceError(error: unknown): RestClientError | undefined {
    return getErrorCauseChain(error).find((item): item is RestClientError =>
        item instanceof RestClientError
        && item.kind === 'http'
        && item.statusCode === 512
        && item.code === 'CL_MAINTENANCE');
}

function getErrorCauseChain(error: unknown): object[] {
    const chain: object[] = [];
    const visited = new Set<object>();
    let current = error;
    while (typeof current === 'object' && current !== null && !visited.has(current)) {
        visited.add(current);
        chain.push(current);
        current = 'cause' in current ? current.cause : undefined;
    }
    return chain;
}
