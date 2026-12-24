import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { connectToContainer, openRemoteSSHWindow, promptOpenRemoteSSHWindow } from '../src/commands';
import { ContainerConfig, getConfiguredContainerConfigPath } from '../src/containerConfig';
import SSHDestination from '../src/ssh/sshDestination';
import * as vscode from './mocks/vscode';

const temporaryDirectories: string[] = [];

describe('openRemoteSSHWindow', () => {
    beforeEach(() => {
        vscode.commands.executeCommand.mockReset();
        vscode.commands.executeCommand.mockImplementation(async (_command, target, options) => {
            const authority = options?.remoteAuthority ?? target?.remoteAuthority ?? target?.authority;
            if (authority) {
                vscode.env.remoteAuthority = authority;
            }
            return undefined;
        });
        vscode.window.showInformationMessage.mockReset();
        vscode.Uri.from.mockClear();
        vscode.resetConfiguration();
        vscode.window.createQuickPick.mockReset();
    });

    afterEach(async () => {
        while (temporaryDirectories.length) {
            const directory = temporaryDirectories.pop();
            if (directory) {
                await fs.rm(directory, { recursive: true, force: true });
            }
        }
    });

    it('opens an empty remote window when no default path is configured', async () => {
        await expect(openRemoteSSHWindow('dev', false)).resolves.toBeUndefined();

        expect(vscode.commands.executeCommand).toHaveBeenCalledWith(
            'vscode.newWindow',
            { remoteAuthority: 'ssh-remote+dev', reuseWindow: false }
        );
        expect(vscode.Uri.from).not.toHaveBeenCalled();
    });

    it('opens the configured remote folder or workspace', async () => {
        const remotePath = '/workspaces/project.code-workspace';
        vscode.setConfigurationValue('tscode.remote', 'defaultPath', remotePath);

        await expect(openRemoteSSHWindow('dev', true)).resolves.toBeUndefined();

        expect(vscode.commands.executeCommand).toHaveBeenCalledWith(
            'vscode.openFolder',
            { scheme: 'vscode-remote', authority: 'ssh-remote+dev', path: remotePath },
            { forceNewWindow: false, noRecentEntry: true }
        );
        expect(vscode.commands.executeCommand).not.toHaveBeenCalledWith(
            'vscode.newWindow',
            expect.anything()
        );
    });

    it('opens the repository folder below the configured path when a repository is cloned', async () => {
        vscode.setConfigurationValue('tscode.remote', 'defaultPath', '/app');

        await expect(openRemoteSSHWindow('dev', true, 'repo')).resolves.toBeUndefined();

        expect(vscode.commands.executeCommand).toHaveBeenCalledWith(
            'vscode.openFolder',
            { scheme: 'vscode-remote', authority: 'ssh-remote+dev', path: '/app/repo' },
            { forceNewWindow: false, noRecentEntry: true }
        );
    });

    it('keeps the configured path when no repository is available', async () => {
        vscode.setConfigurationValue('tscode.remote', 'defaultPath', '/app');

        await expect(openRemoteSSHWindow('dev', true)).resolves.toBeUndefined();

        expect(vscode.commands.executeCommand).toHaveBeenCalledWith(
            'vscode.openFolder',
            { scheme: 'vscode-remote', authority: 'ssh-remote+dev', path: '/app' },
            { forceNewWindow: false, noRecentEntry: true }
        );
    });

    it('propagates a remote window command failure', async () => {
        const failure = new Error('window command failed');
        vscode.commands.executeCommand.mockRejectedValueOnce(failure);

        await expect(openRemoteSSHWindow('dev', false)).rejects.toBe(failure);
    });

    it('connects in the current window and refreshes the sidebar without an open workspace', async () => {
        const refreshSidebar = vi.fn();

        await connectToContainer('dev', refreshSidebar);

        expect(vscode.window.showInformationMessage).not.toHaveBeenCalled();
        expect(vscode.commands.executeCommand).toHaveBeenCalledWith(
            'vscode.newWindow',
            { remoteAuthority: 'ssh-remote+dev', reuseWindow: true },
        );
        expect(refreshSidebar).toHaveBeenCalledOnce();
    });

    it('encodes Host aliases with URI-unsafe characters before connecting', async () => {
        for (const host of ['alice/repo', 'TestAgent Cloud Service']) {
            await connectToContainer(host);
        }

        const remoteAuthorities = vscode.commands.executeCommand.mock.calls.map(([, options]) =>
            (options as { remoteAuthority: string }).remoteAuthority,
        );
        expect(remoteAuthorities).toHaveLength(2);
        for (const [index, host] of ['alice/repo', 'TestAgent Cloud Service'].entries()) {
            const authority = remoteAuthorities[index];
            expect(authority).toMatch(/^ssh-remote\+[0-9a-f]+$/);
            expect(SSHDestination.parseEncoded(authority.slice('ssh-remote+'.length)).hostname).toBe(host);
        }
    });

    it('asks how to connect when a workspace is already open', async () => {
        vscode.workspace.workspaceFolders = [{} as never];
        vscode.window.showInformationMessage.mockResolvedValue('当前窗口打开');
        const refreshSidebar = vi.fn();

        await connectToContainer('dev', refreshSidebar);

        expect(vscode.window.showInformationMessage).toHaveBeenCalledWith(
            '当前窗口已打开工作区，请选择连接 云端沙箱 服务的方式',
            { modal: true },
            '当前窗口打开',
            '新建窗口打开',
        );
        expect(vscode.commands.executeCommand).toHaveBeenCalledWith(
            'vscode.newWindow',
            { remoteAuthority: 'ssh-remote+dev', reuseWindow: true },
        );
        expect(refreshSidebar).toHaveBeenCalledOnce();
    });

    it('opens a new window when selected and does not refresh the current sidebar', async () => {
        vscode.workspace.workspaceFolders = [{} as never];
        vscode.window.showInformationMessage.mockResolvedValue('新建窗口打开');
        const refreshSidebar = vi.fn();

        await connectToContainer('dev', refreshSidebar);

        expect(vscode.commands.executeCommand).toHaveBeenCalledWith(
            'vscode.newWindow',
            { remoteAuthority: 'ssh-remote+dev', reuseWindow: false },
        );
        expect(refreshSidebar).not.toHaveBeenCalled();
    });

    it.each([
        ['当前窗口打开', true],
        ['新建窗口打开', false],
    ])('always prompts without a workspace and respects %s', async (choice, reuseWindow) => {
        vscode.setConfigurationValue('tscode.remote', 'alwaysPromptForWindow', true);
        vscode.window.showInformationMessage.mockResolvedValue(choice);
        const refreshSidebar = vi.fn();

        await expect(connectToContainer('dev', refreshSidebar)).resolves.toBe(true);

        expect(vscode.window.showInformationMessage).toHaveBeenCalledWith(
            '请选择连接 云端沙箱 服务的方式',
            { modal: true },
            '当前窗口打开',
            '新建窗口打开',
        );
        expect(vscode.commands.executeCommand).toHaveBeenCalledWith(
            'vscode.newWindow',
            { remoteAuthority: 'ssh-remote+dev', reuseWindow },
        );
        expect(refreshSidebar).toHaveBeenCalledTimes(reuseWindow ? 1 : 0);
    });

    it('always prompts when a workspace is open', async () => {
        vscode.setConfigurationValue('tscode.remote', 'alwaysPromptForWindow', true);
        vscode.workspace.workspaceFolders = [{} as never];
        vscode.window.showInformationMessage.mockResolvedValue('新建窗口打开');

        await expect(connectToContainer('dev')).resolves.toBe(true);

        expect(vscode.window.showInformationMessage).toHaveBeenCalledOnce();
        expect(vscode.commands.executeCommand).toHaveBeenCalledWith(
            'vscode.newWindow',
            { remoteAuthority: 'ssh-remote+dev', reuseWindow: false },
        );
    });

    it('cancels an always-prompted connection without a workspace', async () => {
        vscode.setConfigurationValue('tscode.remote', 'alwaysPromptForWindow', true);
        vscode.window.showInformationMessage.mockResolvedValue(undefined);

        await expect(connectToContainer('dev')).resolves.toBe(false);

        expect(vscode.window.showInformationMessage).toHaveBeenCalledOnce();
        expect(vscode.commands.executeCommand).not.toHaveBeenCalled();
    });

    it('keeps the free-form host input open when focus moves out', async () => {
        const readSpy = vi.spyOn(ContainerConfig.prototype, 'read').mockRejectedValue(new Error('config unavailable'));
        const inputSpy = vi.spyOn(vscode.window, 'showInputBox').mockResolvedValue('dev');
        try {
            await promptOpenRemoteSSHWindow(false);

            expect(inputSpy).toHaveBeenCalledWith(expect.objectContaining({ ignoreFocusOut: true }));
        } finally {
            readSpy.mockRestore();
            inputSpy.mockRestore();
        }
    });

    it('does not open a remote window when the connection choice is dismissed', async () => {
        vscode.workspace.workspaceFolders = [{} as never];
        vscode.window.showInformationMessage.mockResolvedValue(undefined);

        await connectToContainer('dev');

        expect(vscode.commands.executeCommand).not.toHaveBeenCalled();
    });

    it('lists only 云端沙箱 services from the dedicated config', async () => {
        const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'testagent-command-'));
        temporaryDirectories.push(directory);
        const configPath = path.join(directory, 'sandbox.config');
        await fs.writeFile(configPath, [
            'Host "云端沙箱 Service"',
            '\tHostName 10.0.0.1',
            '\tServiceId service-1',
            '',
            'Host "Expired 云端沙箱 Service"',
            '\tHostName 10.0.0.2',
            '\tServiceId expired-service',
            '\tExpiresAt 2026-09-01T00:00:00.000Z',
            '',
            'Host ordinary-ssh-host',
            '\tHostName ordinary.example.test',
            '',
        ].join('\n'), 'utf8');
        const configured = new ContainerConfig(configPath);
        const document = await configured.read();
        expect(configured.list(document.config)).toEqual([
            {
                serviceId: 'service-1',
                host: '云端沙箱 Service',
                hostName: '10.0.0.1',
            },
            {
                serviceId: 'expired-service',
                host: 'Expired 云端沙箱 Service',
                hostName: '10.0.0.2',
                expiresAt: '2026-09-01T00:00:00.000Z',
            },
        ]);
        expect(new ContainerConfig().filePath).toBe(getConfiguredContainerConfigPath());

        let hideListener: (() => void) | undefined;
        const quickPick = {
            title: '',
            placeholder: '',
            ignoreFocusOut: false,
            items: [],
            value: '',
            selectedItems: [],
            onDidChangeValue: vi.fn(() => ({ dispose: vi.fn() })),
            onDidAccept: vi.fn(() => ({ dispose: vi.fn() })),
            onDidHide: vi.fn((listener: () => void) => {
                hideListener = listener;
                return { dispose: vi.fn() };
            }),
            show: vi.fn(),
            hide: vi.fn(),
            dispose: vi.fn(),
        };
        vscode.window.createQuickPick.mockReturnValue(quickPick as never);

        const readSpy = vi.spyOn(ContainerConfig.prototype, 'read').mockResolvedValue(document);
        try {
            const pending = promptOpenRemoteSSHWindow(false);
            await vi.waitFor(() => expect(vscode.window.createQuickPick).toHaveBeenCalledOnce());

            expect(quickPick.items).toEqual([{ label: '云端沙箱 Service' }]);
            expect(quickPick.ignoreFocusOut).toBe(true);
            hideListener?.();
            await pending;
            expect(vscode.commands.executeCommand).not.toHaveBeenCalled();
        } finally {
            readSpy.mockRestore();
        }
    });
});
