import * as vscode from 'vscode';
import type { GitCredentialSubmitRequest, GitStatus } from './api/models';
import type { GitConfigReader, GitIdentity } from './gitConfig';

export interface GitCredentialPromptOptions {
    identityReader: Pick<GitConfigReader, 'read'>;
    showInputBox?: (options: vscode.InputBoxOptions) => Thenable<string | undefined>;
    showQuickPick?: (
        items: readonly string[],
        options: vscode.QuickPickOptions,
    ) => Thenable<string | undefined>;
    createInputBox?: () => vscode.InputBox;
    showErrorMessage?: (message: string, options?: vscode.MessageOptions) => Thenable<unknown>;
    onCancel?: () => Thenable<unknown> | void;
    gitStatus?: Extract<GitStatus, 'credential_required' | 'credential_rejected'>;
    signal?: AbortSignal;
}

const DO_NOT_PERSIST = '否';
const PERSIST = '是';

export async function promptForGitCredentials(
    options: GitCredentialPromptOptions,
): Promise<GitCredentialSubmitRequest | undefined> {
    const signal = options.signal;
    const showInputBox = options.showInputBox ?? ((inputOptions: vscode.InputBoxOptions, token?: vscode.CancellationToken) => vscode.window.showInputBox(inputOptions, token));
    const showQuickPick = options.showQuickPick ?? ((items: readonly string[], pickOptions: vscode.QuickPickOptions, token?: vscode.CancellationToken) => vscode.window.showQuickPick(items, pickOptions, token));
    const createInputBox = options.createInputBox;
    const showPasswordInputBox = createInputBox
        ? (inputOptions: vscode.InputBoxOptions) => promptWithVisibilityToggle(inputOptions, createInputBox, undefined, signal)
        : options.showInputBox ?? ((inputOptions: vscode.InputBoxOptions, token?: vscode.CancellationToken) => promptWithVisibilityToggle(inputOptions, undefined, token, signal));
    const showErrorMessage = options.showErrorMessage ?? ((message, messageOptions) => (
        messageOptions === undefined
            ? vscode.window.showErrorMessage(message)
            : vscode.window.showErrorMessage(message, messageOptions)
    ));
    const isAborted = (): boolean => signal?.aborted === true;
    if (isAborted()) {return undefined;}
    if (options.gitStatus === 'credential_rejected') {
        await awaitWithSignal(showErrorMessage('码云凭证输入有误或者缓存过期\n请检查码云用户名是否为工号，以及密码是否正确\n并再次重试', { modal: true }), signal);
        if (isAborted()) {return undefined;}
    }
    const cancel = async (): Promise<undefined> => {
        try {
            await options.onCancel?.();
        } catch {
            // A failed cancellation report must not expose transport details or block the prompt flow.
        }
        return undefined;
    };
    const identity = (await awaitWithSignal(readIdentity(options.identityReader), signal)) ?? { username: '', email: '' };
    if (isAborted()) {return undefined;}

    const username = await promptRequired(showInputBox, showErrorMessage, {
        title: '请输入码云用户名 (请仅输入工号，不要附加姓名)',
        prompt: '',
        value: identity.username,
        ignoreFocusOut: true,
        emptyMessage: '码云用户名不能为空',
    }, value => value.trim(), false, signal);
    if (isAborted()) {return undefined;}
    if (username === undefined) {
        return cancel();
    }

    const email = await callInput(showInputBox, {
        title: '请输入码云邮箱',
        prompt: '(可选)',
        value: identity.email,
        ignoreFocusOut: true,
    }, signal);
    if (isAborted()) {return undefined;}
    if (email === undefined) {
        return cancel();
    }

    const password = await promptRequired(showPasswordInputBox, showErrorMessage, {
        title: '请输入码云密码 (将会加密使用)',
        prompt: '',
        password: true,
        ignoreFocusOut: true,
        emptyMessage: '码云密码不能为空',
    }, value => value, true, signal);
    if (isAborted()) {return undefined;}
    if (password === undefined) {
        return cancel();
    }

    const persistChoice = await callQuickPick(showQuickPick, [DO_NOT_PERSIST, PERSIST], {
        title: '是否加密储存码云信息？储存后将无需进行码云认证',
        placeHolder: DO_NOT_PERSIST,
        canPickMany: false,
        ignoreFocusOut: true,
    }, signal);
    if (isAborted()) {return undefined;}
    if (persistChoice !== DO_NOT_PERSIST && persistChoice !== PERSIST) {
        return cancel();
    }

    return {
        type: 'password',
        git_username: username,
        git_email: email.trim(),
        git_password: password,
        persist: persistChoice === PERSIST,
    };
}

async function readIdentity(identityReader: Pick<GitConfigReader, 'read'>): Promise<GitIdentity> {
    try {
        return await identityReader.read();
    } catch {
        return { username: '', email: '' };
    }
}

function promptWithVisibilityToggle(
    options: vscode.InputBoxOptions,
    createInputBox: () => vscode.InputBox = () => vscode.window.createInputBox(),
    token?: vscode.CancellationToken,
    signal?: AbortSignal,
): Promise<string | undefined> {
    const inputBox = createInputBox();
    inputBox.title = options.title;
    inputBox.prompt = options.prompt;
    inputBox.placeholder = options.placeHolder;
    inputBox.value = options.value ?? '';
    inputBox.password = true;
    inputBox.ignoreFocusOut = true;
    inputBox.buttons = [createVisibilityButton(false)];

    return new Promise(resolve => {
        let resolved = false;
        const subscriptions: vscode.Disposable[] = [];
        const abort = (): void => finish(undefined);
        const finish = (value: string | undefined): void => {
            if (resolved) {
                return;
            }
            resolved = true;
            for (const subscription of subscriptions) {subscription.dispose();}
            signal?.removeEventListener('abort', abort);
            inputBox.dispose();
            resolve(value);
        };

        subscriptions.push(inputBox.onDidAccept(() => finish(inputBox.value)));
        subscriptions.push(inputBox.onDidHide(() => finish(undefined)));
        subscriptions.push(inputBox.onDidTriggerButton(() => {
            inputBox.password = !inputBox.password;
            inputBox.buttons = [createVisibilityButton(!inputBox.password)];
        }));
        if (signal?.aborted || token?.isCancellationRequested) { finish(undefined); return; }
        signal?.addEventListener('abort', abort, { once: true });
        if (token) {subscriptions.push(token.onCancellationRequested(abort));}
        inputBox.show();
    });
}

function createVisibilityButton(passwordVisible: boolean): vscode.QuickInputButton {
    return {
        iconPath: new vscode.ThemeIcon(passwordVisible ? 'eye-closed' : 'eye'),
        tooltip: passwordVisible ? '隐藏密码' : '显示密码',
    };
}

async function promptRequired(
    showInputBox: (options: vscode.InputBoxOptions) => Thenable<string | undefined>,
    showErrorMessage: (message: string, options?: vscode.MessageOptions) => Thenable<unknown>,
    inputOptions: vscode.InputBoxOptions & { emptyMessage: string },
    normalize: (value: string) => string,
    cancelOnEmpty = false,
    signal?: AbortSignal,
): Promise<string | undefined> {
    const { emptyMessage, ...options } = inputOptions;
    while (true) {
        const value = await callInput(showInputBox, options, signal);
        if (signal?.aborted) {return undefined;}
        if (value === undefined) {
            return undefined;
        }
        const normalized = normalize(value);
        if (normalized) {
            return normalized;
        }
        if (cancelOnEmpty) {
            void showErrorMessage(emptyMessage);
            return undefined;
        }
        await awaitWithSignal(showErrorMessage(emptyMessage), signal);
        if (signal?.aborted) {return undefined;}
    }
}

async function callInput(
    show: (options: vscode.InputBoxOptions, token?: vscode.CancellationToken) => Thenable<string | undefined>,
    options: vscode.InputBoxOptions,
    signal?: AbortSignal,
): Promise<string | undefined> {
    if (signal?.aborted) {return undefined;}
    if (show === undefined) {return undefined;}
    const source = typeof vscode.CancellationTokenSource === 'function' ? new vscode.CancellationTokenSource() : undefined;
    const abort = (): void => source?.cancel();
    signal?.addEventListener('abort', abort, { once: true });
    try {
        // Injected prompts retain their existing one-argument contract.
        const result = await awaitWithSignal(source ? show(options, source.token) : show(options), signal);
        return signal?.aborted ? undefined : result;
    } finally {
        signal?.removeEventListener('abort', abort);
        source?.dispose();
    }
}

async function callQuickPick(
    show: (items: readonly string[], options: vscode.QuickPickOptions, token?: vscode.CancellationToken) => Thenable<string | undefined>,
    items: readonly string[],
    options: vscode.QuickPickOptions,
    signal?: AbortSignal,
): Promise<string | undefined> {
    if (signal?.aborted) {return undefined;}
    const source = typeof vscode.CancellationTokenSource === 'function' ? new vscode.CancellationTokenSource() : undefined;
    const abort = (): void => source?.cancel();
    signal?.addEventListener('abort', abort, { once: true });
    try {
        const result = await awaitWithSignal(source ? show(items, options, source.token) : show(items, options), signal);
        return signal?.aborted ? undefined : result;
    } finally {
        signal?.removeEventListener('abort', abort);
        source?.dispose();
    }
}

function awaitWithSignal<T>(promise: Thenable<T>, signal?: AbortSignal): Promise<T | undefined> {
    if (!signal) {return Promise.resolve(promise);}
    if (signal.aborted) {return Promise.resolve(undefined);}
    return new Promise((resolve, reject) => {
        const abort = (): void => { cleanup(); resolve(undefined); };
        const cleanup = (): void => signal.removeEventListener('abort', abort);
        signal.addEventListener('abort', abort, { once: true });
        Promise.resolve(promise).then(value => { cleanup(); resolve(value); }, error => { cleanup(); reject(error); });
    });
}
