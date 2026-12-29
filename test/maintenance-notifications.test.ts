import * as vscode from 'vscode';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RestClientError } from '../src/api/restClient';
import { showContainerCreationError } from '../src/containerCreationNotifications';
import { showMaintenanceAnnouncement } from '../src/maintenanceNotifications';

const showInformationMessage = vscode.window.showInformationMessage as unknown as ReturnType<typeof vi.fn>;

function maintenanceError(message: string): RestClientError {
    return new RestClientError('http', 'CL_MAINTENANCE', message, 512);
}

describe('maintenance announcements', () => {
    beforeEach(() => {
        showInformationMessage.mockReset().mockResolvedValue(undefined);
    });

    it('recognizes only the maintenance HTTP contract and displays one native modal announcement', () => {
        const error = maintenanceError('服务维护中');

        expect(showMaintenanceAnnouncement(error)).toBe(true);
        expect(showMaintenanceAnnouncement(error)).toBe(true);
        expect(showInformationMessage).toHaveBeenCalledOnce();
        expect(showInformationMessage).toHaveBeenCalledWith('TestAgent 云端沙箱 公告', {
            modal: true,
            detail: '服务维护中',
        });
    });

    it('does not show UI when notifications are disabled', () => {
        expect(showMaintenanceAnnouncement(maintenanceError('no-ui'), { showNotifications: false })).toBe(true);
        expect(showInformationMessage).not.toHaveBeenCalled();
    });

    it('leaves non-maintenance failures to existing error handling', () => {
        expect(showMaintenanceAnnouncement(new RestClientError('http', 'CL_MAINTENANCE', 'wrong status', 500))).toBe(false);
        expect(showMaintenanceAnnouncement(new RestClientError('http', 'other', 'wrong code', 512))).toBe(false);
        expect(showInformationMessage).not.toHaveBeenCalled();
    });

    it('replaces the existing container creation error UI', () => {
        showContainerCreationError(maintenanceError('创建期间维护'));

        expect(showInformationMessage).toHaveBeenCalledWith('TestAgent 云端沙箱 公告', {
            modal: true,
            detail: '创建期间维护',
        });
    });

    it('shows the same announcement text for distinct errors and uses non-modal information for administrators', () => {
        showMaintenanceAnnouncement(maintenanceError('同一公告'), { modal: false });
        showMaintenanceAnnouncement(maintenanceError('同一公告'), { modal: false });

        expect(showInformationMessage).toHaveBeenCalledTimes(2);
        expect(showInformationMessage).toHaveBeenCalledWith('TestAgent 云端沙箱 公告：同一公告');
    });

    it('uses (空) for a blank modal announcement', () => {
        showMaintenanceAnnouncement(maintenanceError('  '));
        expect(showInformationMessage).toHaveBeenCalledWith('TestAgent 云端沙箱 公告', {
            modal: true,
            detail: '(空)',
        });
    });

    it('preserves whitespace around nonblank announcement detail', () => {
        showMaintenanceAnnouncement(maintenanceError('  keep spaces  '));

        expect(showInformationMessage).toHaveBeenCalledWith('TestAgent 云端沙箱 公告', {
            modal: true,
            detail: '  keep spaces  ',
        });
    });
});
