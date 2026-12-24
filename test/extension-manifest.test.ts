import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

type ExtensionManifest = {
    api?: string;
    activationEvents: string[];
    contributes: {
        commands: Array<{ command: string }>;
        menus: Record<string, Array<{ command: string; when?: string }>>;
        views: {
            remote: Array<{ id: string; type?: string }>;
        };
        configuration: {
            properties: Record<string, {
                type: string;
                default: unknown;
                description?: string;
            }>;
        };
    };
};

const manifest = JSON.parse(
    readFileSync(new URL('../package.json', import.meta.url), 'utf8')
) as ExtensionManifest;

describe('extension manifest', () => {
    it('does not disable the public extension API', () => {
        expect(manifest.api).toBeUndefined();
    });

    it('declares every menu command', () => {
        const commandIds = new Set(manifest.contributes.commands.map(({ command }) => command));
        const menuCommandIds = Object.values(manifest.contributes.menus)
            .flat()
            .map(({ command }) => command);

        expect(menuCommandIds.filter(command => !commandIds.has(command))).toEqual([]);
    });

    it('hides the direct-connect commands from the remote indicator popup but keeps them contributed', () => {
        const directConnectCommands = [
            'openremotessh.openEmptyWindow',
            'openremotessh.openEmptyWindowInCurrentWindow',
        ];
        const commandPalette = manifest.contributes.menus.commandPalette;
        const statusBarMenu = manifest.contributes.menus['statusBar/remoteIndicator'];
        const commandIds = manifest.contributes.commands.map(({ command }) => command);

        for (const command of directConnectCommands) {
            expect(commandIds).toContain(command);
            expect(commandPalette).not.toContainEqual(expect.objectContaining({ command, when: 'false' }));
            expect(statusBarMenu).not.toContainEqual(expect.objectContaining({ command }));
        }
    });

    it('declares the cloud settings with their required defaults and types', () => {
        const properties = manifest.contributes.configuration.properties;

        expect(properties).toMatchObject({
            'tscode.remote.alwaysPromptForWindow': {
                type: 'boolean',
                description: '开启后，始终询问在新窗口还是在当前窗口打开连接。',
                default: false,
                scope: 'application',
            },
            'tscode.remote.backendApiUrl': { type: 'string', default: '' },
            'tscode.remote.userName': { type: 'string', default: 'root' },
            'tscode.remote.skipKnownHostsCheck': { type: 'boolean', default: true },
            'tscode.remote.historyLimit': { type: 'integer', default: 5 },
            'tscode.remote.statusSyncInterval': { type: 'number', default: 5 },
            'tscode.remote.debug': { type: 'boolean', default: false },
            'tscode.remote.disableClientValidation': { type: 'boolean', default: true },
            'tscode.remote.forceClientCommit': { type: 'boolean', default: true },
        });

        for (const key of [
            'tscode.remote.backendApiUrl',
            'tscode.remote.userName',
            'tscode.remote.skipKnownHostsCheck',
            'tscode.remote.historyLimit',
            'tscode.remote.statusSyncInterval',
            'tscode.remote.debug',
            'tscode.remote.disableClientValidation',
            'tscode.remote.forceClientCommit',
        ]) {
            expect(properties[key].description).toBeTruthy();
        }
    });

    it('declares the container refresh command activation', () => {
        const commandIds = manifest.contributes.commands.map(({ command }) => command);

        expect(commandIds).toContain('openremotessh.refreshContainers');
        expect(manifest.activationEvents).toContain('onCommand:openremotessh.refreshContainers');
    });

    it('declares a webview sidebar and the disconnected create command', () => {
        expect(manifest.contributes.views.remote).toContainEqual({
            id: 'sshHosts',
            name: '',
            type: 'webview',
        });
        expect(manifest.contributes.commands.map(({ command }) => command)).toContain('openremotessh.createContainer');
        expect(manifest.activationEvents).toContain('onCommand:openremotessh.createContainer');
        expect(manifest.contributes.menus['statusBar/remoteIndicator']).toContainEqual(expect.objectContaining({
            command: 'openremotessh.createContainer',
            when: '!remoteName && !virtualWorkspace',
        }));
    });

    it('declares the guarded administrator panel command', () => {
        expect(manifest.contributes.commands.map(({ command }) => command)).toContain('openremotessh.openAdmin');
        expect(manifest.activationEvents).toContain('onCommand:openremotessh.openAdmin');
    });

    it('declares activation events for every contributed command and provider', () => {
        for (const { command } of manifest.contributes.commands) {
            expect(manifest.activationEvents).toContain(`onCommand:${command}`);
        }
        expect(manifest.activationEvents).toContain('onResolveRemoteAuthority:ssh-remote');
        expect(manifest.activationEvents).toContain('onView:sshHosts');
    });
});
