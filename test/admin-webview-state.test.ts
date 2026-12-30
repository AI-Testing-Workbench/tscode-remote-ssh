import { Script } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { ADMIN_WEBVIEW_SCRIPT } from '../src/adminWebview/script';

interface FakeOption {
    value: string;
    textContent?: string;
}

interface MessageEvent {
    data: unknown;
}

type DocumentEventListener = (event: { target: FakeElement }) => void;
type WindowEventListener = (event: MessageEvent) => void;

class FakeClassList {
    private readonly values = new Set<string>();

    public contains(value: string): boolean {
        return this.values.has(value);
    }

    public add(value: string): void {
        this.values.add(value);
    }

    public remove(value: string): void {
        this.values.delete(value);
    }

    public toggle(value: string, force?: boolean): boolean {
        const enabled = force ?? !this.values.has(value);
        if (enabled) {
            this.values.add(value);
        } else {
            this.values.delete(value);
        }
        return enabled;
    }
}

class FakeElement {
    public readonly children: FakeElement[] = [];
    public readonly classList = new FakeClassList();
    public readonly options: FakeOption[] = [];
    public parent: FakeElement | undefined;
    public hidden = false;
    public disabled = false;
    public open = false;
    public checked = false;
    public value = '';
    public type = '';
    public textContent = '';
    public content: { firstElementChild: FakeElement | null } | undefined;
    private templateHtml = '';
    public selectionStart: number | null = null;
    public selectionEnd: number | null = null;
    public selectionDirection = 'none';
    public rect = { left: 0, top: 0, right: 900, bottom: 300, width: 900, height: 300 };

    public constructor(
        private readonly tagName: string,
        private readonly attributes: Record<string, string> = {},
    ) {
        if (tagName === 'template') {
            this.content = { firstElementChild: null };
        }
        this.value = attributes.value ?? '';
        this.type = attributes.type ?? '';
        this.open = 'open' in attributes;
        this.checked = 'checked' in attributes;
        (attributes.class ?? '').split(/\s+/).filter(Boolean).forEach(value => this.classList.add(value));
    }

    public set innerHTML(value: string) {
        this.templateHtml = value;
        const key = /data-patch-key="([^"]+)"/.exec(value)?.[1];
        if (this.content) {
            const card = key ? new FakeElement('article', { 'data-patch-key': key }) : null;
            if (card) {
                card.rect = { left: 0, top: 320, right: 900, bottom: 436, width: 900, height: 116 };
            }
            this.content.firstElementChild = card;
        }
    }

    public get innerHTML(): string {
        return this.templateHtml;
    }

    public appendChild(child: FakeElement): FakeElement {
        this.insertBefore(child, null);
        return child;
    }

    public contains(node: FakeElement | null): boolean {
        return node === this || this.children.some(child => child.contains(node));
    }

    public insertBefore(child: FakeElement, before: FakeElement | null): FakeElement {
        if (child.parent) {
            const currentIndex = child.parent.children.indexOf(child);
            if (currentIndex >= 0) {
                child.parent.children.splice(currentIndex, 1);
            }
        }
        child.parent = this;
        const beforeIndex = before ? this.children.indexOf(before) : -1;
        this.children.splice(beforeIndex < 0 ? this.children.length : beforeIndex, 0, child);
        if (this.tagName === 'select' && child.tagName === 'option') {
            this.options.push({ value: child.value, textContent: child.textContent });
        }
        return child;
    }

    public removeChild(child: FakeElement): FakeElement {
        const index = this.children.indexOf(child);
        if (index >= 0) {
            this.children.splice(index, 1);
        }
        child.parent = undefined;
        return child;
    }

    public dispatchEvent(): boolean {
        dispatchChange(this);
        return true;
    }

    public getAttribute(name: string): string | null {
        return name in this.attributes ? this.attributes[name] : null;
    }

    public setAttribute(name: string, value: string): void {
        this.attributes[name] = value;
    }

    public removeAttribute(name: string): void {
        delete this.attributes[name];
    }

    public matches(selector: string): boolean {
        return selector.split(',').some(part => this.matchesSelector(part.trim()));
    }

    public closest(selector: string): FakeElement | null {
        if (this.matches(selector)) {
            return this;
        }
        let current = this.parent;
        while (current) {
            if (current.matches(selector)) {
                return current;
            }
            current = current.parent;
        }
        return null;
    }

    public querySelector(selector: string): FakeElement | null {
        return this.querySelectorAll(selector)[0] ?? null;
    }

    public querySelectorAll(selector: string): FakeElement[] {
        const matches: FakeElement[] = [];
        const visit = (element: FakeElement): void => {
            element.children.forEach(child => {
                if (child.matches(selector)) {
                    matches.push(child);
                }
                visit(child);
            });
        };
        visit(this);
        return matches;
    }

    public focus(): void {
        let root = this.parent;
        while (root?.parent) {
            root = root.parent;
        }
        if (root instanceof FakeDocument) {
            root.activeElement = this;
        }
    }

    public setSelectionRange(start: number, end: number, direction = 'none'): void {
        this.selectionStart = start;
        this.selectionEnd = end;
        this.selectionDirection = direction;
    }

    public setCustomValidity(): void {}

    public getBoundingClientRect(): typeof this.rect {
        return this.rect;
    }

    public get dataset(): Record<string, string> {
        return Object.fromEntries(Object.entries(this.attributes)
            .filter(([name]) => name.startsWith('data-'))
            .map(([name, value]) => [name.slice(5).replace(/-([a-z])/g, (_match, letter: string) => letter.toUpperCase()), value]));
    }

    private matchesSimpleSelector(selector: string): boolean {
        let value = selector;
        const checked = value.endsWith(':checked');
        if (checked) {
            value = value.slice(0, -':checked'.length);
        }
        const classMatch = /\.([\w-]+)/.exec(value);
        if (classMatch && !this.classList.contains(classMatch[1])) {
            return false;
        }
        const tagMatch = /^([a-z]+)/i.exec(value);
        if (tagMatch && this.tagName !== tagMatch[1].toLowerCase()) {
            return false;
        }
        const attributeMatches = value.matchAll(/\[([^\]=]+)(?:="([^"]*)")?\]/g);
        for (const match of attributeMatches) {
            const attribute = this.getAttribute(match[1]);
            if (attribute === null || match[2] !== undefined && attribute !== match[2]) {
                return false;
            }
        }
        return (!checked || this.checked) && Boolean(classMatch || tagMatch || value.includes('['));
    }

    private matchesSelector(selector: string): boolean {
        const parts = selector.split(/\s+/).filter(Boolean);
        if (parts.length === 1) {
            return this.matchesSimpleSelector(parts[0]);
        }
        if (!this.matchesSimpleSelector(parts[parts.length - 1])) {
            return false;
        }
        let ancestor = this.parent;
        for (let index = parts.length - 2; index >= 0; index -= 1) {
            while (ancestor && !ancestor.matchesSimpleSelector(parts[index])) {
                ancestor = ancestor.parent;
            }
            if (!ancestor) {
                return false;
            }
            ancestor = ancestor.parent;
        }
        return true;
    }
}

class FakeDocument extends FakeElement {
    private readonly listeners = new Map<string, DocumentEventListener[]>();
    public activeElement: FakeElement | undefined;

    public constructor() {
        super('#document');
    }

    public createElement(tagName: string): FakeElement {
        return new FakeElement(tagName);
    }

    public addEventListener(type: string, listener: DocumentEventListener): void {
        const listeners = this.listeners.get(type) ?? [];
        listeners.push(listener);
        this.listeners.set(type, listeners);
    }

    public dispatch(type: string, target: FakeElement, properties: Record<string, unknown> = {}): void {
        this.listeners.get(type)?.forEach(listener => listener({ target, ...properties }));
    }
}

function dispatchChange(element: FakeElement): void {
    let parent = element.parent;
    while (parent) {
        if (parent instanceof FakeDocument) {
            parent.dispatch('change', element);
            return;
        }
        parent = parent.parent;
    }
}

interface ScriptRuntime {
    getState: () => Record<string, unknown>;
    messages: unknown[];
    scrollCalls: Array<[number, number]>;
    dispatchMessage: (data: unknown) => void;
}

function runScript(document: FakeDocument, initialState: Record<string, unknown>, scriptSource = ADMIN_WEBVIEW_SCRIPT): ScriptRuntime {
    let state = initialState;
    const messages: unknown[] = [];
    const scrollCalls: Array<[number, number]> = [];
    const windowListeners: WindowEventListener[] = [];
    new Script(scriptSource).runInNewContext({
        acquireVsCodeApi: () => ({
            getState: () => state,
            setState: (next: Record<string, unknown>) => { state = next; },
            postMessage: (message: unknown) => { messages.push(message); },
        }),
        Event,
        document,
        window: {
            scrollY: 50,
            scrollTo: (left: number, top: number) => { scrollCalls.push([left, top]); },
            addEventListener: (type: string, listener: WindowEventListener) => {
                if (type === 'message') {
                    windowListeners.push(listener);
                }
            },
        },
    });
    return {
        getState: () => state,
        messages,
        scrollCalls,
        dispatchMessage: data => windowListeners.forEach(listener => listener({ data })),
    };
}

function createFormDocument(
    imageValues: string[] = ['image-1', 'image-2', 'image-3'],
    cpuDefault = '2',
    memoryDefault = '4',
    cpuRequestDefault = '1',
    memoryRequestDefault = '2',
): {
    document: FakeDocument;
    userId: FakeElement;
    giteeModeFrom: FakeElement;
    giteeModeReplace: FakeElement;
    fullUrl: FakeElement;
    giteeModeNone: FakeElement;
    giteeModeFull: FakeElement;
    giteeModeParts: FakeElement;
    from: FakeElement;
    replace: FakeElement;
    giteeUser: FakeElement;
    branchRow: FakeElement;
    giteeBranch: FakeElement;
    authorize: FakeElement;
    skipGit: FakeElement;
    skipGitLabel: FakeElement;
    disableTestagentAutoStart: FakeElement;
    cpuRequest: FakeElement;
    memoryRequest: FakeElement;
    cpu: FakeElement;
    memory: FakeElement;
    autoPush: FakeElement;
    containerType: FakeElement;
    image: FakeElement;
    imageWrapper: FakeElement;
    imageLabel: FakeElement;
    imageTrigger: FakeElement;
    imageSearchInput: FakeElement;
    imageSearchEmpty: FakeElement;
    imageOptions: FakeElement[];
    outside: FakeElement;
    submitLabel: FakeElement;
    whitelistUserId: FakeElement;
    whitelistLimit: FakeElement;
    autoTestId: FakeElement;
    sourceBusinessId: FakeElement;
    taskType: FakeElement;
    taskTypeDescription: FakeElement;
    taskFieldsRow: FakeElement;
    defaultImageHint: FakeElement;
    createButton: FakeElement;
    renewalTime: FakeElement;
    renewalMax: FakeElement;
} {
    const document = new FakeDocument();
    const form = new FakeElement('div', { 'data-form': 'createContainer' });
    const userId = new FakeElement('input', { 'data-field': 'user_id', 'data-persist-key': 'create.user_id', type: 'text' });
    const giteeModeFrom = new FakeElement('input', { 'data-field': 'giteeMode', 'data-persist-key': 'create.giteeMode', value: 'from', type: 'radio' });
    const giteeModeReplace = new FakeElement('input', { 'data-field': 'giteeMode', 'data-persist-key': 'create.giteeMode', value: 'replace', type: 'radio' });
    const giteeModeNone = new FakeElement('input', { 'data-field': 'giteeMode', 'data-persist-key': 'create.giteeMode', value: 'none', type: 'radio', checked: '' });
    const giteeModeFull = new FakeElement('input', { 'data-field': 'giteeMode', 'data-persist-key': 'create.giteeMode', value: 'full', type: 'radio' });
    const giteeModeParts = new FakeElement('input', { 'data-field': 'giteeMode', 'data-persist-key': 'create.giteeMode', value: 'parts', type: 'radio' });
    const fromPanel = new FakeElement('div', { 'data-gitee-mode-panel': 'from' });
    const from = new FakeElement('input', { 'data-field': 'from', 'data-persist-key': 'create.from', type: 'text', disabled: '' });
    const replacePanel = new FakeElement('div', { 'data-gitee-mode-panel': 'replace' });
    const replace = new FakeElement('input', { 'data-field': 'replace', 'data-persist-key': 'create.replace', type: 'text', disabled: '' });
    const fullPanel = new FakeElement('div', { 'data-gitee-mode-panel': 'full' });
    const fullUrl = new FakeElement('input', { 'data-field': 'gitee_full_url', 'data-persist-key': 'create.gitee_full_url', type: 'text' });
    const partsPanel = new FakeElement('div', { 'data-gitee-mode-panel': 'parts' });
    const giteeUser = new FakeElement('input', { 'data-field': 'gitee_user', 'data-persist-key': 'create.gitee_user', type: 'text', disabled: '' });
    const branchRow = new FakeElement('div', { class: 'form-row two-fields branch-row' });
    const giteeBranch = new FakeElement('input', { 'data-field': 'gitee_branch', 'data-gitee-dependent': '', 'data-persist-key': 'create.gitee_branch', type: 'text', disabled: '' });
    const authorize = new FakeElement('input', { 'data-field': 'authorize_general_account', 'data-gitee-dependent': '', 'data-persist-key': 'create.authorize_general_account', type: 'checkbox', disabled: '' });
    const skipGitLabel = new FakeElement('label', { class: 'check-button form-check skip-git-check' });
    const skipGit = new FakeElement('input', { 'data-field': 'skip_git', 'data-persist-key': 'create.skip_git', type: 'checkbox' });
    skipGitLabel.appendChild(skipGit);
    const disableTestagentAutoStart = new FakeElement('input', { 'data-field': 'disable_testagent_auto_start', 'data-persist-key': 'create.disable_testagent_auto_start', type: 'checkbox' });
    const cpuRequest = new FakeElement('input', { 'data-field': 'cpu_r', 'data-persist-key': 'create.cpu_r', 'data-default-value': cpuRequestDefault, type: 'number', value: cpuRequestDefault });
    const memoryRequest = new FakeElement('input', { 'data-field': 'memory_r', 'data-persist-key': 'create.memory_r', 'data-default-value': memoryRequestDefault, type: 'number', value: memoryRequestDefault });
    const cpu = new FakeElement('input', { 'data-field': 'cpu', 'data-persist-key': 'create.cpu', 'data-default-value': cpuDefault, type: 'number', value: cpuDefault });
    const memory = new FakeElement('input', { 'data-field': 'memory', 'data-persist-key': 'create.memory', 'data-default-value': memoryDefault, type: 'number', value: memoryDefault });
    const autoPush = new FakeElement('input', { 'data-field': 'autoPush', 'data-persist-key': 'upload.autoPush', type: 'checkbox', checked: '' });
    const containerType = new FakeElement('select', {
        'data-field': 'type',
        'data-persist-key': 'create.type',
        type: 'select-one',
        value: 'testagent_cloud',
    });
    containerType.options.push(
        { value: 'testagent_cloud' },
        { value: 'testagent_cloud_chrome' },
        { value: 'autotest_cloud' },
    );
    const imageWrapper = new FakeElement('span', { 'data-custom-select': '', class: 'custom-select' });
    const imageLabel = new FakeElement('span', { 'data-select-label': '' });
    const imageTrigger = new FakeElement('button', { 'data-select-trigger': '' });
    const submitLabel = new FakeElement('span', { 'data-create-submit-label': '' });
    const defaultImages = {
        testagent_cloud: 'image-1',
        autotest_cloud: 'image-2',
    };
    const image = new FakeElement('select', {
        class: 'native-select',
        'data-field': 'image',
        'data-persist-key': 'create.image',
        'data-default-value': 'image-1',
        'data-default-images': JSON.stringify(defaultImages),
        'data-default-image-fallback': '',
        'data-listed-default-images': JSON.stringify(Object.values(defaultImages)),
        value: 'image-1',
    });
    const imageMenu = new FakeElement('span', { 'data-select-menu': '' });
    const imageSearchInput = new FakeElement('input', { 'data-select-search': '', type: 'search' });
    const imageSearchEmpty = new FakeElement('span', { 'data-select-search-empty': '' });
    imageSearchEmpty.hidden = true;
    const imageOptions = imageValues.map(value => new FakeElement('button', {
        'data-select-option': '',
        'data-select-value': value,
        'data-select-search-text': value,
    }));
    imageOptions.forEach(option => { option.textContent = option.getAttribute('data-select-value') ?? ''; });
    image.options.push(...imageValues.map(value => ({ value, textContent: value })));
    const defaultImageHint = new FakeElement('small', { 'data-default-image-hint': '' });
    const taskFieldsRow = new FakeElement('div', { 'data-task-fields-row': '', class: 'task-fields-row task-fields-disabled' });
    const autoTestId = new FakeElement('input', { 'data-field': 'auto_test_id', 'data-persist-key': 'create.auto_test_id', type: 'text', disabled: '' });
    const sourceBusinessId = new FakeElement('input', { 'data-field': 'source_business_id', 'data-persist-key': 'create.source_business_id', type: 'text', disabled: '' });
    const taskType = new FakeElement('input', {
        'data-field': 'task_type',
        'data-persist-key': 'create.task_type',
        'data-task-type-descriptions': JSON.stringify({
            0: '低码自动化任务',
            1: '低码自动化重跑任务',
            2: '并发执行集任务',
            3: '移动端执行集任务',
            4: '高码自动化任务',
            5: '移动端重跑任务',
            6: '高码自动化重跑任务',
        }),
        type: 'number',
        disabled: '',
    });
    const taskTypeDescription = new FakeElement('small', { 'data-task-type-description': '' });
    taskTypeDescription.hidden = true;
    taskFieldsRow.appendChild(autoTestId);
    taskFieldsRow.appendChild(sourceBusinessId);
    taskFieldsRow.appendChild(taskType);
    taskFieldsRow.appendChild(taskTypeDescription);
    const createButton = new FakeElement('button', { 'data-action': 'createContainer' });
    const whitelistForm = new FakeElement('div', { 'data-form': 'whitelistUser' });
    const whitelistUserId = new FakeElement('input', { 'data-field': 'user_id', 'data-persist-key': 'whitelist.user_id', type: 'text' });
    const whitelistLimit = new FakeElement('input', {
        'data-field': 'container_limit',
        'data-persist-key': 'whitelist.limit.user-1.container_limit',
        'data-default-value': '3',
        'data-whitelist-user-id': 'user-1',
        type: 'number',
        value: '3',
    });
    const renewSettingsForm = new FakeElement('section', { 'data-form': 'setRenewSettings' });
    const renewalTime = new FakeElement('input', { 'data-field': 'renew_time', 'data-persist-key': 'renew.renew_time', type: 'number', value: '24' });
    const renewalMax = new FakeElement('input', { 'data-field': 'renew_max', 'data-persist-key': 'renew.renew_max', type: 'number', value: '3' });
    const outside = new FakeElement('button');
    imageOptions[1]?.setAttribute('data-select-search-text', `${imageValues[1]} (默认镜像)`);

    fromPanel.appendChild(from);
    replacePanel.appendChild(replace);
    fullPanel.appendChild(fullUrl);
    partsPanel.appendChild(giteeUser);
    branchRow.appendChild(giteeBranch);
    branchRow.appendChild(authorize);
    form.appendChild(userId);
    form.appendChild(giteeModeFrom);
    form.appendChild(fromPanel);
    form.appendChild(giteeModeReplace);
    form.appendChild(replacePanel);
    form.appendChild(giteeModeNone);
    form.appendChild(giteeModeFull);
    form.appendChild(fullPanel);
    form.appendChild(giteeModeParts);
    form.appendChild(partsPanel);
    form.appendChild(branchRow);
    form.appendChild(containerType);
    form.appendChild(taskFieldsRow);
    form.appendChild(skipGitLabel);
    form.appendChild(disableTestagentAutoStart);
    form.appendChild(cpuRequest);
    form.appendChild(memoryRequest);
    form.appendChild(cpu);
    form.appendChild(memory);
    form.appendChild(autoPush);
    imageMenu.appendChild(imageSearchInput);
    imageMenu.appendChild(imageSearchEmpty);
    imageOptions.forEach(option => imageMenu.appendChild(option));
    imageWrapper.appendChild(imageLabel);
    imageWrapper.appendChild(imageTrigger);
    imageWrapper.appendChild(image);
    imageWrapper.appendChild(imageMenu);
    form.appendChild(imageWrapper);
    form.appendChild(defaultImageHint);
    form.appendChild(createButton);
    form.appendChild(submitLabel);
    whitelistForm.appendChild(whitelistUserId);
    whitelistForm.appendChild(whitelistLimit);
    renewSettingsForm.appendChild(renewalTime);
    renewSettingsForm.appendChild(renewalMax);
    document.appendChild(form);
    document.appendChild(whitelistForm);
    document.appendChild(renewSettingsForm);
    document.appendChild(outside);
    return {
        document,
        userId,
        giteeModeFrom,
        giteeModeReplace,
        fullUrl,
        giteeModeNone,
        giteeModeFull,
        giteeModeParts,
        from,
        replace,
        giteeUser,
        branchRow,
        giteeBranch,
        authorize,
        skipGit,
        skipGitLabel,
        disableTestagentAutoStart,
        cpuRequest,
        memoryRequest,
        cpu,
        memory,
        autoPush,
        containerType,
        image,
        imageWrapper,
        imageLabel,
        imageTrigger,
        imageSearchInput,
        imageSearchEmpty,
        imageOptions,
        outside,
        submitLabel,
        whitelistUserId,
        whitelistLimit,
        autoTestId,
        sourceBusinessId,
        taskType,
        taskTypeDescription,
        taskFieldsRow,
        defaultImageHint,
        createButton,
        renewalTime,
        renewalMax,
    };
}

function withVirtualMaintenanceTypeHandler(): string {
    const marker = '    },\n};\n\nconst getMaintenanceTypeHandler';
    const replacement = `    },
    future_maintenance: {
        read: (_form, values) => values,
        edit: (form, template) => { form.querySelector('[data-maintenance-type-fields="future_maintenance"]').querySelector('[data-field="futureValue"]').value = template.value; },
        reset: form => { form.querySelector('[data-maintenance-type-fields="future_maintenance"]').querySelector('[data-field="futureValue"]').value = ''; },
    },
};

const getMaintenanceTypeHandler`;
    if (!ADMIN_WEBVIEW_SCRIPT.includes(marker)) {
        throw new Error('Maintenance handler registration marker not found');
    }
    return ADMIN_WEBVIEW_SCRIPT.replace(marker, replacement);
}

function createLimitFormDocument(limit: {
    container_limit: number;
    cpu_r: number;
    cpu: number;
    memory_r: number;
    memory: number;
}): {
    document: FakeDocument;
    containerLimit: FakeElement;
    cpuRequest: FakeElement;
    cpu: FakeElement;
    memoryRequest: FakeElement;
    memory: FakeElement;
} {
    const document = new FakeDocument();
    const form = new FakeElement('div', { 'data-form': 'setLimit' });
    const containerLimit = new FakeElement('input', {
        'data-field': 'container_limit', 'data-persist-key': 'limit.container_limit', type: 'number', value: String(limit.container_limit),
    });
    const cpuRequest = new FakeElement('input', {
        'data-field': 'cpu_r', 'data-persist-key': 'limit.cpu_r', type: 'number', value: String(limit.cpu_r),
    });
    const cpu = new FakeElement('input', {
        'data-field': 'cpu', 'data-persist-key': 'limit.cpu', type: 'number', value: String(limit.cpu),
    });
    const memoryRequest = new FakeElement('input', {
        'data-field': 'memory_r', 'data-persist-key': 'limit.memory_r', type: 'number', value: String(limit.memory_r),
    });
    const memory = new FakeElement('input', {
        'data-field': 'memory', 'data-persist-key': 'limit.memory', type: 'number', value: String(limit.memory),
    });
    for (const field of [containerLimit, cpuRequest, cpu, memoryRequest, memory]) {
        form.appendChild(field);
    }
    document.appendChild(form);
    return { document, containerLimit, cpuRequest, cpu, memoryRequest, memory };
}

function createLogDocument(): {
    document: FakeDocument;
    modal: FakeElement;
    title: FakeElement;
    content: FakeElement;
    logButton: FakeElement;
    closeButton: FakeElement;
} {
    const document = new FakeDocument();
    const row = new FakeElement('article', { class: 'resource-row' });
    const logButton = new FakeElement('button', { 'data-action': 'getContainerLog', 'data-service-id': 'service-1' });
    const modal = new FakeElement('div', { 'data-log-modal': '' });
    const title = new FakeElement('strong', { 'data-log-title': '' });
    const content = new FakeElement('pre', { 'data-log-content': '' });
    const refreshButton = new FakeElement('button', { 'data-action': 'getContainerLog', 'data-service-id': '', 'data-log-refresh': '' });
    const closeButton = new FakeElement('button', { 'data-action': 'closeContainerLog' });
    modal.hidden = true;
    row.appendChild(logButton);
    modal.appendChild(title);
    modal.appendChild(content);
    modal.appendChild(refreshButton);
    modal.appendChild(closeButton);
    document.appendChild(row);
    document.appendChild(modal);
    return { document, modal, title, content, logButton, closeButton };
}

function createRenewSettingsDocument(renewTime = '24', renewMax = '3'): {
    document: FakeDocument;
    renewTime: FakeElement;
    renewMax: FakeElement;
    validation: FakeElement;
    save: FakeElement;
} {
    const document = new FakeDocument();
    const form = new FakeElement('section', { 'data-form': 'setRenewSettings' });
    const renewTimeField = new FakeElement('input', { 'data-field': 'renew_time', value: renewTime, type: 'number' });
    const renewMaxField = new FakeElement('input', { 'data-field': 'renew_max', value: renewMax, type: 'number' });
    const validation = new FakeElement('p', { 'data-renew-settings-validation': '' });
    const save = new FakeElement('button', { 'data-action': 'setRenewSettings' });
    validation.hidden = true;
    form.appendChild(renewTimeField);
    form.appendChild(renewMaxField);
    form.appendChild(validation);
    form.appendChild(save);
    document.appendChild(form);
    return { document, renewTime: renewTimeField, renewMax: renewMaxField, validation, save };
}

function createCollapsibleDocument(): { document: FakeDocument; uploadCard: FakeElement; createCard: FakeElement } {
    const document = new FakeDocument();
    const uploadCard = new FakeElement('details', { 'data-form': 'uploadImage' });
    const createCard = new FakeElement('details', { 'data-form': 'createContainer', open: '' });
    document.appendChild(uploadCard);
    document.appendChild(createCard);
    return { document, uploadCard, createCard };
}

function createMaintenanceFormDocument(): {
    document: FakeDocument;
    details: FakeElement;
    title: FakeElement;
    form: FakeElement;
    type: FakeElement;
    typeTrigger: FakeElement;
    typeOptions: FakeElement[];
    apiFields: FakeElement;
    futureFields: FakeElement;
    futureField: FakeElement;
    id: FakeElement;
    start: FakeElement;
    end: FakeElement;
    userCreate: FakeElement;
    adminCreate: FakeElement;
    scope: FakeElement;
    scopeWrapper: FakeElement;
    scopeTrigger: FakeElement;
    scopeLabel: FakeElement;
    scopeOptions: FakeElement[];
    enabled: FakeElement;
    announcement: FakeElement;
    apiWrapper: FakeElement;
    apiTrigger: FakeElement;
    apiLabel: FakeElement;
    apiOptions: FakeElement[];
    edit: FakeElement;
    cancel: FakeElement;
    save: FakeElement;
} {
    const document = new FakeDocument();
    const details = new FakeElement('details', { 'data-form': 'maintenance', open: '' });
    const title = new FakeElement('strong', { 'data-maintenance-form-title': '' });
    title.textContent = '创建维护规则';
    const form = new FakeElement('div', { 'data-form': 'maintenanceRule' });
    const id = new FakeElement('input', { 'data-field': 'id', 'data-persist-key': 'maintenance.id', type: 'hidden' });
    const typeWrapper = new FakeElement('span', { 'data-custom-select': '' });
    const typeTrigger = new FakeElement('button', { 'data-select-trigger': '', 'aria-expanded': 'false' });
    const typeLabel = new FakeElement('span', { 'data-select-label': '' });
    const typeMenu = new FakeElement('span', { 'data-select-menu': '' });
    const type = new FakeElement('select', { class: 'native-select', 'data-field': 'type', 'data-persist-key': 'maintenance.type', value: 'api_maintenance' });
    type.options.push({ value: 'api_maintenance' }, { value: 'future_maintenance' });
    const typeOptions = ['api_maintenance', 'future_maintenance'].map(value => {
        const option = new FakeElement('button', { 'data-select-option': '', 'data-select-value': value });
        typeMenu.appendChild(option);
        return option;
    });
    typeTrigger.appendChild(typeLabel);
    typeWrapper.appendChild(typeTrigger);
    typeWrapper.appendChild(type);
    typeWrapper.appendChild(typeMenu);
    const apiFields = new FakeElement('div', { 'data-maintenance-type-fields': 'api_maintenance' });
    const futureFields = new FakeElement('div', { 'data-maintenance-type-fields': 'future_maintenance' });
    const start = new FakeElement('input', { 'data-field': 'startTime', 'data-persist-key': 'maintenance.startTime', type: 'datetime-local' });
    const end = new FakeElement('input', { 'data-field': 'endTime', 'data-persist-key': 'maintenance.endTime', type: 'datetime-local' });
    const userCreate = new FakeElement('input', { 'data-field': 'apiRanges', 'data-persist-key': 'maintenance.apiRanges.user', type: 'checkbox', value: 'user_create' });
    const adminCreate = new FakeElement('input', { 'data-field': 'apiRanges', 'data-persist-key': 'maintenance.apiRanges.admin', type: 'checkbox', value: 'admin_create' });
    const apiWrapper = new FakeElement('span', { 'data-custom-select': '', 'data-multi-select': '' });
    const apiTrigger = new FakeElement('button', { 'data-select-trigger': '', 'aria-expanded': 'false' });
    const apiLabel = new FakeElement('span', { 'data-select-label': '' });
    const apiMenu = new FakeElement('span', { 'data-select-menu': '' });
    const apiOptions = [
        new FakeElement('button', { 'data-select-option': '', 'data-multi-select-option': '', 'data-select-value': 'user_create' }),
        new FakeElement('button', { 'data-select-option': '', 'data-multi-select-option': '', 'data-select-value': 'admin_create' }),
    ];
    apiOptions[0].textContent = '用户创建 API';
    apiOptions[1].textContent = '管理员创建 API';
    apiTrigger.appendChild(apiLabel);
    apiWrapper.appendChild(apiTrigger);
    apiOptions.forEach(option => apiMenu.appendChild(option));
    apiWrapper.appendChild(apiMenu);
    apiWrapper.appendChild(userCreate);
    apiWrapper.appendChild(adminCreate);
    const scopeWrapper = new FakeElement('span', { 'data-custom-select': '' });
    const scopeTrigger = new FakeElement('button', { 'data-select-trigger': '', 'aria-expanded': 'false' });
    const scopeLabel = new FakeElement('span', { 'data-select-label': '' });
    const scopeMenu = new FakeElement('span', { 'data-select-menu': '' });
    const scope = new FakeElement('select', { class: 'native-select', 'data-field': 'scope', 'data-persist-key': 'maintenance.scope', value: '0' });
    const scopeOptions = ['普通用户', '普通用户和白名单用户', '所有用户'].map((label, index) => {
        const nativeOption = new FakeElement('option', { value: String(index) });
        nativeOption.textContent = label;
        scope.appendChild(nativeOption);
        const option = new FakeElement('button', { 'data-select-option': '', 'data-select-value': String(index) });
        option.textContent = label;
        scopeMenu.appendChild(option);
        return option;
    });
    scopeTrigger.appendChild(scopeLabel);
    scopeWrapper.appendChild(scopeTrigger);
    scopeWrapper.appendChild(scope);
    scopeWrapper.appendChild(scopeMenu);
    const enabled = new FakeElement('input', { 'data-field': 'enabled', 'data-persist-key': 'maintenance.enabled', type: 'hidden', value: 'true' });
    const announcement = new FakeElement('textarea', { 'data-field': 'announcement', 'data-persist-key': 'maintenance.announcement' });
    const save = new FakeElement('button', { 'data-action': 'saveMaintenance' });
    const cancel = new FakeElement('button', { 'data-action': 'cancelMaintenanceEdit', hidden: '' });
    const edit = new FakeElement('button', {
        'data-action': 'editMaintenance',
        'data-id': '77',
        'data-maintenance-type': 'api_maintenance',
        'data-maintenance-template': JSON.stringify({
            start_at: '2026-12-28T10:15:00+05:30',
            end_at: '2026-12-28T11:45:00+05:30',
            api_ranges: ['user_create', 'admin_create'],
        }),
        'data-maintenance-scope': '1',
        'data-maintenance-enabled': 'true',
        'data-maintenance-announcement': 'planned',
    });

    [start, end, apiWrapper].forEach(element => apiFields.appendChild(element));
    const futureField = new FakeElement('input', { 'data-field': 'futureValue', 'data-persist-key': 'maintenance.future.value', type: 'text' });
    futureFields.appendChild(futureField);
    [id, typeWrapper, apiFields, futureFields, scopeWrapper, enabled, announcement, save, cancel].forEach(element => form.appendChild(element));
    details.appendChild(title);
    details.appendChild(form);
    document.appendChild(details);
    document.appendChild(edit);
    return { document, details, title, form, type, typeTrigger, typeOptions, apiFields, futureFields, futureField, id, start, end, userCreate, adminCreate, apiWrapper, apiTrigger, apiLabel, apiOptions, scope, scopeWrapper, scopeTrigger, scopeLabel, scopeOptions, enabled, announcement, edit, cancel, save };
}

describe('Admin Webview state', () => {
    it('persists a PVC return intent across volume and container Webview reconstruction', () => {
        const initialState: Record<string, unknown> = {};
        const firstDocument = new FakeDocument();
        const volumeTab = new FakeElement('button', { 'data-tab': 'volume', class: 'tab-button active' });
        const card = new FakeElement('article', { 'data-patch-key': 'service:service-1' });
        card.rect = { left: 0, top: 184, right: 900, bottom: 300, width: 900, height: 116 };
        const action = new FakeElement('button', { 'data-action': 'openContainerVolume', 'data-service-id': 'service-1', 'data-user-id': 'user-1' });
        card.appendChild(action);
        firstDocument.appendChild(volumeTab);
        firstDocument.appendChild(card);
        const firstRuntime = runScript(firstDocument, initialState);

        firstDocument.dispatch('click', action);
        const savedIntent = firstRuntime.getState().volumeReturnIntent as Record<string, unknown>;
        expect(savedIntent).toMatchObject({ serviceId: 'service-1', offset: 184, requestId: '1', entered: false, returned: false });

        const volumeDocument = new FakeDocument();
        volumeDocument.appendChild(new FakeElement('button', { 'data-tab': 'volume', class: 'tab-button active' }));
        const volumeRuntime = runScript(volumeDocument, firstRuntime.getState());
        volumeRuntime.dispatchMessage({ command: 'operationComplete', action: 'openContainerVolume', requestId: '1', succeeded: true });
        expect(volumeRuntime.getState().volumeReturnIntent).toMatchObject({ entered: true, returned: false });

        const containerDocument = new FakeDocument();
        containerDocument.appendChild(new FakeElement('button', { 'data-tab': 'containers', class: 'tab-button active' }));
        const panel = new FakeElement('section', { 'data-tab-panel': '' });
        const controls = new FakeElement('div', {
            'data-list-controls': '', 'data-list-kind': 'containers', 'data-page': '1',
            'data-default-sort': 'created_time', 'data-default-sort-direction': 'asc',
        });
        const list = new FakeElement('div', { 'data-resource-list': '' });
        const items = new FakeElement('div', { 'data-resource-items': '' });
        list.appendChild(items);
        panel.appendChild(controls);
        panel.appendChild(list);
        containerDocument.appendChild(panel);
        const source = new FakeElement('script', { 'data-container-data': '' });
        source.textContent = JSON.stringify([{ id: 'service-1', status: 'running', type: 'testagent_cloud', searchText: 'service-1', created_time: '2026-12-22T00:00:00Z' }]);
        containerDocument.appendChild(source);
        const containerRuntime = runScript(containerDocument, volumeRuntime.getState());
        expect(containerRuntime.getState().volumeReturnIntent).toMatchObject({ entered: true, returned: true });
        const cardRequest = containerRuntime.messages.find(message => (message as { command?: string }).command === 'containerCards') as {
            command: string;
            ids: string[];
            requestId: string;
        } | undefined;
        expect(cardRequest).toMatchObject({ command: 'containerCards', ids: ['service-1'] });
        expect(containerRuntime.scrollCalls).toEqual([]);

        containerRuntime.dispatchMessage({
            command: 'containerCards',
            requestId: cardRequest?.requestId,
            records: [{ id: 'service-1', html: '<article data-patch-key="service:service-1"></article>' }],
        });

        expect(items.children).toHaveLength(1);
        expect(items.children[0].getAttribute('data-patch-key')).toBe('service:service-1');
        expect(containerRuntime.scrollCalls).toEqual([[0, 186]]);
        expect(containerRuntime.getState()).not.toHaveProperty('volumeReturnIntent');
        expect(JSON.stringify(containerRuntime.getState())).not.toContain('user-1');
    });

    it('clears a saved PVC return intent when its matching operation fails', () => {
        const document = new FakeDocument();
        document.appendChild(new FakeElement('button', { 'data-tab': 'containers', class: 'tab-button active' }));
        const runtime = runScript(document, {
            volumeReturnIntent: { serviceId: 'service-1', requestId: 'pvc-request-1', offset: 80, entered: true, returned: false },
        });
        runtime.dispatchMessage({ command: 'operationComplete', action: 'openContainerVolume', requestId: 'pvc-request-1', succeeded: false });

        expect(runtime.getState()).not.toHaveProperty('volumeReturnIntent');
    });

    it('highlights the line and point of the hovered native tooltip area', () => {
        const document = new FakeDocument();
        const scroll = new FakeElement('div', { 'data-pivot-chart-frame': '' });
        const chartData = {
            width: 900, height: 300, left: 54, top: 18, plotWidth: 792, plotHeight: 234, recordMax: 2, userMax: 1,
            buckets: [
                { timestamp: 1_000, start: Date.parse('2026-12-12T15:00:00Z'), end: Date.parse('2026-12-12T16:00:00Z') },
                { timestamp: 2_000, start: Date.parse('2026-12-13T04:15:00Z'), end: Date.parse('2026-12-13T05:00:00Z') },
                { timestamp: 9_000, start: Date.parse('2026-12-13T17:00:00Z'), end: Date.parse('2026-12-13T18:00:00Z') },
            ],
            series: [
                { key: 'total', label: '总创建数', axis: 'records', values: [0, 2, 0] },
                { key: 'users', label: '去重用户数', axis: 'users', values: [0, 0, 0] },
            ],
        };
        const chart = new FakeElement('svg', { 'data-pivot-chart': JSON.stringify(chartData) });
        const total = new FakeElement('g', { 'data-series-key': 'total', stroke: 'blue' });
        const users = new FakeElement('g', { 'data-series-key': 'users', stroke: 'green' });
        const overlay = new FakeElement('path', { 'data-pivot-chart-overlay': '', 'data-pivot-hit-series': 'total', 'data-pivot-hit-index': '1' });
        const nextOverlay = new FakeElement('path', { 'data-pivot-chart-overlay': '', 'data-pivot-hit-series': 'total', 'data-pivot-hit-index': '0' });
        const userOverlay = new FakeElement('path', { 'data-pivot-chart-overlay': '', 'data-pivot-hit-series': 'users', 'data-pivot-hit-index': '1' });
        const point = new FakeElement('circle', { 'data-chart-hover-point': '', visibility: 'hidden' });
        [total, users, overlay, nextOverlay, userOverlay, point].forEach(child => chart.appendChild(child));
        scroll.appendChild(chart);
        document.appendChild(scroll);
        runScript(document, {});

        document.dispatch('pointermove', overlay, { clientX: 153, clientY: 18 });
        expect(chart.classList.contains('has-active-series')).toBe(true);
        expect(total.classList.contains('is-active')).toBe(true);
        expect(users.classList.contains('is-active')).toBe(false);
        expect(point.getAttribute('stroke')).toBe('blue');
        expect(point.getAttribute('cx')).toBe('153');
        expect(point.getAttribute('visibility')).toBe('visible');

        document.dispatch('pointermove', nextOverlay, { clientX: 103.5, clientY: 135 });
        expect(total.classList.contains('is-active')).toBe(true);
        expect(point.getAttribute('cx')).toBe('54');

        document.dispatch('pointermove', userOverlay, { clientX: 153, clientY: 252 });
        expect(total.classList.contains('is-active')).toBe(false);
        expect(users.classList.contains('is-active')).toBe(true);
        expect(point.getAttribute('stroke')).toBe('green');

        document.dispatch('pointerout', userOverlay);
        expect(point.getAttribute('visibility')).toBe('hidden');
        document.dispatch('pointermove', overlay, { clientX: 153, clientY: 18 });
        document.dispatch('pointerout', overlay, { relatedTarget: nextOverlay });
        expect(chart.classList.contains('has-active-series')).toBe(true);
        document.dispatch('pointerout', nextOverlay);
        expect(chart.classList.contains('has-active-series')).toBe(false);

        chart.rect = { left: 0, top: 0, right: 450, bottom: 300, width: 450, height: 300 };
        scroll.rect = { left: 0, top: 0, right: 450, bottom: 300, width: 450, height: 300 };
        document.dispatch('pointermove', overlay, { clientX: 76.5, clientY: 18 });
        expect(point.getAttribute('cx')).toBe('153');
        expect(point.getAttribute('visibility')).toBe('visible');

        chartData.buckets = [chartData.buckets[1]];
        chartData.series = [{ key: 'total', label: '更新后的系列', axis: 'records', values: [2] }];
        chart.setAttribute('data-pivot-chart', JSON.stringify(chartData));
        overlay.setAttribute('data-pivot-hit-index', '0');
        chart.rect = { left: 0, top: 0, right: 900, bottom: 300, width: 900, height: 300 };
        scroll.rect = { left: 0, top: 0, right: 900, bottom: 300, width: 900, height: 300 };
        document.dispatch('pointermove', overlay, { clientX: 450, clientY: 18 });
        expect(point.getAttribute('cx')).toBe('450');
        expect(total.classList.contains('is-active')).toBe(true);
        overlay.setAttribute('data-pivot-hit-index', '9');
        document.dispatch('pointermove', overlay, { clientX: 600, clientY: 18 });
        expect(point.getAttribute('visibility')).toBe('hidden');
    });

    it('opens data pivot without sending an empty selection on first activation', () => {
        const document = new FakeDocument();
        const button = new FakeElement('button', { 'data-action': 'tab', 'data-tab': 'dataPivot' });
        document.appendChild(button);
        const runtime = runScript(document, {});

        document.dispatch('click', button);

        expect(runtime.messages).toContainEqual({ command: 'selectTab', tab: 'dataPivot' });
    });

    it('sends option changes to the host and restores only selection state', () => {
        const createPivotDocument = () => {
            const document = new FakeDocument();
            const start = new FakeElement('input', { 'data-pivot-selection': 'rangeStart', value: '2026-12-10T08:00' });
            const end = new FakeElement('input', { 'data-pivot-selection': 'rangeEnd', value: '2026-12-11T08:00' });
            const interval = new FakeElement('select', { 'data-pivot-selection': 'interval', value: 'hour' });
            const total = new FakeElement('input', { 'data-pivot-series': 'total', type: 'checkbox', checked: '' });
            const users = new FakeElement('input', { 'data-pivot-series': 'users', type: 'checkbox', checked: '' });
            [start, end, interval, total, users].forEach(field => document.appendChild(field));
            return { document, start, end, interval, total, users };
        };
        const first = createPivotDocument();
        const runtime = runScript(first.document, {});

        first.start.value = '2026-12-10T09:00';
        first.document.dispatch('change', first.start);
        expect(runtime.messages).toContainEqual({
            command: 'dataPivotOptions',
            selection: {
                rangeStart: '2026-12-10T09:00', rangeEnd: '2026-12-11T08:00', interval: 'hour', selectedSeries: null,
            },
        });
        first.users.checked = false;
        first.document.dispatch('change', first.users);
        const selection = {
            rangeStart: '2026-12-10T09:00', rangeEnd: '2026-12-11T08:00', interval: 'hour', selectedSeries: ['total'],
        };
        expect(runtime.messages).toContainEqual({ command: 'dataPivotOptions', selection });
        expect(runtime.getState().dataPivotSelection).toEqual(selection);
        expect(runtime.getState()).not.toHaveProperty('history');
        expect(runtime.getState()).not.toHaveProperty('aggregate');

        const restored = createPivotDocument();
        runScript(restored.document, runtime.getState());
        expect(restored.start.value).toBe(selection.rangeStart);
        expect(restored.end.value).toBe(selection.rangeEnd);
        expect(restored.interval.value).toBe('hour');
        expect(restored.total.checked).toBe(true);
        expect(restored.users.checked).toBe(false);
    });

    it('restores every form control after the host replaces the page HTML', () => {
        const first = createFormDocument();
        const firstRuntime = runScript(first.document, {});

        first.userId.value = 'user-1';
        first.document.dispatch('input', first.userId);
        first.fullUrl.value = 'https://gitee.com/alice/repo';
        first.document.dispatch('input', first.fullUrl);
        first.giteeModeNone.checked = false;
        first.giteeModeFull.checked = false;
        first.giteeModeParts.checked = true;
        first.giteeUser.disabled = false;
        first.giteeUser.value = 'alice';
        first.document.dispatch('change', first.giteeModeParts);
        first.document.dispatch('input', first.giteeUser);
        first.autoPush.checked = false;
        first.document.dispatch('change', first.autoPush);
        first.image.value = 'image-2';
        first.document.dispatch('change', first.image);
        first.whitelistUserId.value = 'user-2';
        first.document.dispatch('input', first.whitelistUserId);
        first.renewalTime.value = '48';
        first.document.dispatch('input', first.renewalTime);
        first.renewalMax.value = '5';
        first.document.dispatch('input', first.renewalMax);
        first.document.activeElement = first.giteeUser;
        first.giteeUser.selectionStart = 2;
        first.giteeUser.selectionEnd = 5;
        first.giteeUser.selectionDirection = 'forward';
        first.document.dispatch('select', first.giteeUser);

        expect(firstRuntime.getState()).toMatchObject({
            fields: {
                'create.user_id': 'user-1',
                'create.gitee_full_url': 'https://gitee.com/alice/repo',
                'create.giteeMode': 'parts',
                'create.gitee_user': 'alice',
                'upload.autoPush': false,
                'create.image': 'image-2',
                'whitelist.user_id': 'user-2',
                'renew.renew_time': '48',
                'renew.renew_max': '5',
            },
        });

        const second = createFormDocument(['image-1']);
        runScript(second.document, firstRuntime.getState());

        expect(second.userId.value).toBe('user-1');
        expect(second.fullUrl.value).toBe('https://gitee.com/alice/repo');
        expect(second.giteeModeFull.checked).toBe(false);
        expect(second.giteeModeParts.checked).toBe(true);
        expect(second.giteeUser.value).toBe('alice');
        expect(second.giteeUser.disabled).toBe(false);
        expect(second.document.activeElement).toBe(second.giteeUser);
        expect(second.giteeUser.selectionStart).toBe(2);
        expect(second.giteeUser.selectionEnd).toBe(5);
        expect(second.giteeUser.selectionDirection).toBe('forward');
        expect(second.autoPush.checked).toBe(false);
        expect(second.image.value).toBe('image-2');
        expect(second.imageLabel.textContent).toBe('image-2');
        expect(second.whitelistUserId.value).toBe('user-2');
        expect(second.renewalTime.value).toBe('48');
        expect(second.renewalMax.value).toBe('5');
    });

    it('saves only changed fields without scanning all container drafts on input and selection', () => {
        const form = createFormDocument();
        const runtime = runScript(form.document, { fields: { 'service.offscreen.expirationHours': '17' } });
        const drafts = Array.from({ length: 1000 }, (_value, index) => {
            const field = new FakeElement('input', {
                'data-field': 'expirationHours',
                'data-persist-key': `service.service-${index}.expirationHours`,
                type: 'number',
            });
            form.document.appendChild(field);
            return field;
        });
        const query = vi.spyOn(form.document, 'querySelectorAll');

        form.userId.value = 'user-1';
        form.document.dispatch('input', form.userId);
        drafts[4].value = '24';
        form.document.dispatch('input', drafts[4]);
        drafts[8].value = '48';
        form.document.dispatch('input', drafts[8]);
        form.skipGit.checked = true;
        form.document.dispatch('change', form.skipGit);
        form.giteeModeNone.checked = false;
        form.giteeModeParts.checked = true;
        form.document.dispatch('change', form.giteeModeParts);
        form.containerType.value = 'autotest_cloud';
        form.document.dispatch('change', form.containerType);

        expect(query.mock.calls.filter(([selector]) => selector === '[data-field]')).toHaveLength(0);
        expect(runtime.getState()).toMatchObject({
            fields: {
                'create.user_id': 'user-1',
                'service.offscreen.expirationHours': '17',
                'service.service-4.expirationHours': '24',
                'service.service-8.expirationHours': '48',
                'create.skip_git': true,
                'create.giteeMode': 'parts',
                'create.type': 'autotest_cloud',
            },
        });

        const restored = createFormDocument();
        const restoredDraft = new FakeElement('input', {
            'data-field': 'expirationHours',
            'data-persist-key': 'service.service-4.expirationHours',
            type: 'number',
        });
        restored.document.appendChild(restoredDraft);
        runScript(restored.document, runtime.getState());
        expect(restored.userId.value).toBe('user-1');
        expect(restoredDraft.value).toBe('24');
        expect(restored.skipGit.checked).toBe(true);
        expect(restored.giteeModeParts.checked).toBe(true);
        expect(restored.containerType.value).toBe('autotest_cloud');
    });

    it('enables repository fields only for Gitee binding modes', () => {
        const form = createFormDocument();
        const runtime = runScript(form.document, {});
        expect(form.defaultImageHint.textContent).toBe('');

        expect(form.from.disabled).toBe(true);
        expect(form.giteeBranch.disabled).toBe(true);
        expect(form.authorize.disabled).toBe(true);
        expect(form.branchRow.classList.contains('gitee-options-disabled')).toBe(true);

        form.giteeModeNone.checked = false;
        form.giteeModeFrom.checked = true;
        form.document.dispatch('change', form.giteeModeFrom);
        expect(form.from.disabled).toBe(false);
        expect(form.giteeBranch.disabled).toBe(true);
        expect(form.authorize.disabled).toBe(true);
        expect(form.branchRow.classList.contains('gitee-options-disabled')).toBe(true);
        form.from.value = 'source-service-1';
        form.document.dispatch('input', form.from);
        form.skipGit.checked = true;
        form.document.dispatch('change', form.skipGit);
        form.disableTestagentAutoStart.checked = true;
        form.document.dispatch('change', form.disableTestagentAutoStart);

        const restored = createFormDocument();
        runScript(restored.document, runtime.getState());
        expect(restored.giteeModeFrom.checked).toBe(true);
        expect(restored.from.value).toBe('source-service-1');
        expect(restored.skipGit.checked).toBe(true);
        expect(restored.disableTestagentAutoStart.checked).toBe(true);
        expect(restored.giteeBranch.disabled).toBe(true);
        expect(restored.authorize.disabled).toBe(true);

        form.giteeModeFrom.checked = false;
        form.giteeModeParts.checked = true;
        form.document.dispatch('change', form.giteeModeParts);
        expect(form.from.disabled).toBe(true);
        expect(form.giteeBranch.disabled).toBe(false);
        expect(form.authorize.disabled).toBe(false);
        expect(form.branchRow.classList.contains('gitee-options-disabled')).toBe(false);

        form.giteeModeParts.checked = false;
        form.giteeModeNone.checked = true;
        form.document.dispatch('change', form.giteeModeNone);
        expect(form.giteeBranch.disabled).toBe(true);
        expect(form.authorize.disabled).toBe(true);
        expect(form.branchRow.classList.contains('gitee-options-disabled')).toBe(true);

        form.giteeModeNone.checked = false;
        form.giteeModeReplace.checked = true;
        form.document.dispatch('change', form.giteeModeReplace);
        expect(form.replace.disabled).toBe(false);
        expect(form.from.disabled).toBe(true);
        expect(form.giteeBranch.disabled).toBe(true);
        expect(form.authorize.disabled).toBe(true);
        expect(form.skipGit.disabled).toBe(true);
        expect(form.skipGit.checked).toBe(false);
        expect(form.skipGitLabel.classList.contains('disabled')).toBe(true);
        expect(runtime.getState()).toMatchObject({ fields: { 'create.skip_git': false } });
        expect(form.submitLabel.textContent).toBe('替换服务');

        form.replace.value = 'target-service-1';
        form.document.dispatch('input', form.replace);
        form.document.dispatch('click', form.createButton);
        const replaceMessage = runtime.messages.find(message => (message as { command?: string }).command === 'createContainer');
        expect(replaceMessage).toMatchObject({ command: 'createContainer', giteeMode: 'replace', replace: 'target-service-1' });
        expect(replaceMessage).not.toHaveProperty('skip_git');

        const restoredReplace = createFormDocument();
        runScript(restoredReplace.document, runtime.getState());
        expect(restoredReplace.giteeModeReplace.checked).toBe(true);
        expect(restoredReplace.replace.value).toBe('target-service-1');
        expect(restoredReplace.replace.disabled).toBe(false);
        expect(restoredReplace.skipGit.disabled).toBe(true);
        expect(restoredReplace.skipGit.checked).toBe(false);
        expect(restoredReplace.skipGitLabel.classList.contains('disabled')).toBe(true);
        expect(restoredReplace.submitLabel.textContent).toBe('替换服务');

        restoredReplace.giteeModeReplace.checked = false;
        restoredReplace.giteeModeParts.checked = true;
        restoredReplace.document.dispatch('change', restoredReplace.giteeModeParts);
        expect(restoredReplace.skipGit.disabled).toBe(false);
        expect(restoredReplace.skipGit.checked).toBe(false);
        expect(restoredReplace.skipGitLabel.classList.contains('disabled')).toBe(false);

        const staleReplace = createFormDocument();
        const staleRuntime = runScript(staleReplace.document, {
            fields: { 'create.giteeMode': 'replace', 'create.skip_git': true },
        });
        expect(staleReplace.giteeModeReplace.checked).toBe(true);
        expect(staleReplace.skipGit.disabled).toBe(true);
        expect(staleReplace.skipGit.checked).toBe(false);
        expect(staleRuntime.getState()).toMatchObject({ fields: { 'create.skip_git': false } });
    });

    it('uses updated global resource defaults for untouched fields and preserves edited values', () => {
        const initial = createFormDocument(undefined, '2', '4', '1', '2');
        const initialRuntime = runScript(initial.document, {
            fields: { 'create.cpu_r': '', 'create.memory_r': '', 'create.cpu': '', 'create.memory': '' },
        });
        expect(initial.cpuRequest.value).toBe('1');
        expect(initial.memoryRequest.value).toBe('2');
        expect(initial.cpu.value).toBe('2');
        expect(initial.memory.value).toBe('4');

        const updatedDefaults = createFormDocument(undefined, '3', '8', '1.5', '3');
        const updatedRuntime = runScript(updatedDefaults.document, initialRuntime.getState());
        expect(updatedDefaults.cpuRequest.value).toBe('1.5');
        expect(updatedDefaults.memoryRequest.value).toBe('3');
        expect(updatedDefaults.cpu.value).toBe('3');
        expect(updatedDefaults.memory.value).toBe('8');

        updatedDefaults.cpuRequest.value = '0.5';
        updatedDefaults.document.dispatch('input', updatedDefaults.cpuRequest);
        updatedDefaults.memoryRequest.value = '';
        updatedDefaults.document.dispatch('input', updatedDefaults.memoryRequest);
        updatedDefaults.cpu.value = '1.5';
        updatedDefaults.document.dispatch('input', updatedDefaults.cpu);
        updatedDefaults.memory.value = '';
        updatedDefaults.document.dispatch('input', updatedDefaults.memory);

        const latestDefaults = createFormDocument(undefined, '5', '16', '2', '6');
        runScript(latestDefaults.document, updatedRuntime.getState());
        expect(latestDefaults.cpuRequest.value).toBe('0.5');
        expect(latestDefaults.memoryRequest.value).toBe('');
        expect(latestDefaults.cpu.value).toBe('1.5');
        expect(latestDefaults.memory.value).toBe('');
    });

    it('replaces a saved whitelist limit draft with the successful server value', () => {
        const form = createFormDocument();
        const persistKey = 'whitelist.limit.user-1.container_limit';
        const runtime = runScript(form.document, {
            fields: { [persistKey]: '4' },
            editedFields: { [persistKey]: true },
        });
        expect(form.whitelistLimit.value).toBe('4');

        runtime.dispatchMessage({
            command: 'operationComplete',
            action: 'setWhitelistUserLimit',
            userId: 'user-1',
            containerLimit: 7,
        });

        expect(form.whitelistLimit.value).toBe('7');
        expect(form.whitelistLimit.getAttribute('data-default-value')).toBe('7');
        expect(runtime.getState().fields).not.toHaveProperty(persistKey);
        expect(runtime.getState().editedFields).not.toHaveProperty(persistKey);
    });

    it('preserves the global limit form draft across background refreshes', () => {
        const initial = createLimitFormDocument({ container_limit: 4, cpu_r: 1, cpu: 2, memory_r: 2, memory: 4 });
        const initialRuntime = runScript(initial.document, {});
        initial.cpuRequest.value = '1.5';
        initial.document.dispatch('input', initial.cpuRequest);
        initial.memory.value = '8';
        initial.document.dispatch('input', initial.memory);

        const refreshed = createLimitFormDocument({ container_limit: 5, cpu_r: 1, cpu: 3, memory_r: 3, memory: 6 });
        runScript(refreshed.document, initialRuntime.getState());

        expect(refreshed.containerLimit.value).toBe('4');
        expect(refreshed.cpuRequest.value).toBe('1.5');
        expect(refreshed.cpu.value).toBe('2');
        expect(refreshed.memoryRequest.value).toBe('2');
        expect(refreshed.memory.value).toBe('8');
    });

    it('previews the selected type default and retains only deliberate image overrides', () => {
        const form = createFormDocument();
        const runtime = runScript(form.document, {});

        form.containerType.value = 'testagent_cloud_chrome';
        form.document.dispatch('change', form.containerType);
        expect(form.image.value).toBe('image-1');
        expect(runtime.getState().editedFields).not.toHaveProperty('create.image');

        form.containerType.value = 'autotest_cloud';
        form.document.dispatch('change', form.containerType);
        expect(form.image.value).toBe('image-2');
        expect(runtime.getState().editedFields).not.toHaveProperty('create.image');

        form.image.value = 'image-3';
        form.document.dispatch('change', form.image);
        expect(runtime.getState().editedFields).toMatchObject({ 'create.image': true });
        expect(form.defaultImageHint.textContent).toBe('');

        form.containerType.value = 'testagent_cloud_chrome';
        form.document.dispatch('change', form.containerType);
        expect(form.image.value).toBe('image-3');
        expect(runtime.getState().editedFields).toMatchObject({ 'create.image': true });
    });

    it('keeps the legacy image-status fallback as a preview without turning it into an override', () => {
        const form = createFormDocument();
        form.image.setAttribute('data-default-images', JSON.stringify({
            testagent_cloud: '',
            autotest_cloud: '',
        }));
        form.image.setAttribute('data-default-value', 'image-2');
        form.image.setAttribute('data-default-image-fallback', 'image-2');
        form.image.setAttribute('data-listed-default-images', JSON.stringify(['image-2']));

        const runtime = runScript(form.document, {});

        expect(form.image.value).toBe('image-2');
        expect(runtime.getState().editedFields).not.toHaveProperty('create.image');
        expect(runtime.getState().fields).not.toHaveProperty('create.image');
    });

    it('shows only the required no-default and missing-default messages', () => {
        const noDefault = createFormDocument();
        noDefault.image.setAttribute('data-default-images', JSON.stringify({
            testagent_cloud: '',
            autotest_cloud: '',
        }));
        noDefault.image.setAttribute('data-default-value', '');
        noDefault.image.setAttribute('data-default-image-fallback', '');
        noDefault.image.setAttribute('data-listed-default-images', '[]');
        runScript(noDefault.document, {});
        expect(noDefault.defaultImageHint.textContent).toContain('尚未配置默认镜像');

        const missingDefault = createFormDocument();
        missingDefault.image.setAttribute('data-default-images', JSON.stringify({
            testagent_cloud: 'missing-image',
            autotest_cloud: '',
        }));
        missingDefault.image.setAttribute('data-default-value', 'missing-image');
        missingDefault.image.setAttribute('data-default-image-fallback', '');
        missingDefault.image.setAttribute('data-listed-default-images', '[]');
        runScript(missingDefault.document, {});
        expect(missingDefault.defaultImageHint.textContent).toContain('默认镜像未出现在镜像列表中：missing-image');
    });

    it('restores automated task fields, describes task types, and omits disabled fields from submission', () => {
        const first = createFormDocument();
        const firstRuntime = runScript(first.document, {});
        expect(first.autoTestId.disabled).toBe(true);

        first.containerType.value = 'autotest_cloud';
        first.document.dispatch('change', first.containerType);
        expect(first.autoTestId.disabled).toBe(false);
        expect(first.sourceBusinessId.disabled).toBe(false);
        expect(first.taskType.disabled).toBe(false);
        expect(first.image.value).toBe('image-2');

        first.autoTestId.value = 'auto-17';
        first.document.dispatch('input', first.autoTestId);
        first.sourceBusinessId.value = 'business-9';
        first.document.dispatch('input', first.sourceBusinessId);
        first.taskType.value = '0';
        first.document.dispatch('input', first.taskType);
        expect(first.taskTypeDescription.textContent).toBe('低码自动化任务');
        expect(first.taskTypeDescription.hidden).toBe(false);

        const taskTypeDescriptions = [
            ['0', '低码自动化任务'],
            ['1', '低码自动化重跑任务'],
            ['2', '并发执行集任务'],
            ['3', '移动端执行集任务'],
            ['4', '高码自动化任务'],
            ['5', '移动端重跑任务'],
            ['6', '高码自动化重跑任务'],
        ];
        for (const [taskType, expectedDescription] of taskTypeDescriptions) {
            first.taskType.value = taskType;
            first.document.dispatch('input', first.taskType);
            expect(first.taskTypeDescription.textContent).toBe(expectedDescription);
        }

        first.taskType.value = '9';
        first.document.dispatch('input', first.taskType);
        expect(first.taskTypeDescription.textContent).toBe('未知 Task Type');
        first.taskType.value = '1.5';
        first.document.dispatch('input', first.taskType);
        expect(first.taskTypeDescription.textContent).toBe('Task Type 必须是整数');
        first.taskType.value = '';
        first.document.dispatch('input', first.taskType);
        expect(first.taskTypeDescription.hidden).toBe(true);

        first.taskType.value = '0';
        first.document.dispatch('input', first.taskType);
        const restored = createFormDocument();
        const restoredRuntime = runScript(restored.document, firstRuntime.getState());
        expect(restored.containerType.value).toBe('autotest_cloud');
        expect(restored.autoTestId.value).toBe('auto-17');
        expect(restored.sourceBusinessId.value).toBe('business-9');
        expect(restored.taskType.value).toBe('0');
        expect(restored.taskFieldsRow.classList.contains('task-fields-disabled')).toBe(false);
        expect(restored.taskTypeDescription.textContent).toBe('低码自动化任务');

        restored.containerType.value = 'testagent_cloud';
        restored.document.dispatch('change', restored.containerType);
        restored.disableTestagentAutoStart.checked = true;
        expect(restored.autoTestId.disabled).toBe(true);
        expect(restored.sourceBusinessId.disabled).toBe(true);
        expect(restored.taskType.disabled).toBe(true);
        restored.document.dispatch('click', restored.createButton);

        const createMessage = restoredRuntime.messages.find(message => (message as { command?: string }).command === 'createContainer');
        expect(createMessage).toMatchObject({
            command: 'createContainer',
            type: 'testagent_cloud',
            image: 'image-1',
            imageOverride: false,
            disable_testagent_auto_start: true,
        });
        expect(createMessage).not.toHaveProperty('auto_test_id');
        expect(createMessage).not.toHaveProperty('source_business_id');
        expect(createMessage).not.toHaveProperty('task_type');
    });

    it('notifies the host while a custom image selector is open', () => {
        const document = createFormDocument();
        const runtime = runScript(document.document, {});

        document.document.dispatch('click', document.imageTrigger);
        document.document.dispatch('click', document.imageTrigger);

        expect(runtime.messages).toEqual([
            { command: 'ready' },
            { command: 'setSelectOpen', open: true },
            { command: 'setSelectOpen', open: false },
        ]);
    });

    it('edits, cancels, and submits maintenance rules through the live Webview controls', () => {
        const formFixture = createMaintenanceFormDocument();
        const runtime = runScript(formFixture.document, {});

        formFixture.document.dispatch('click', formFixture.edit);
        expect(formFixture.details.open).toBe(true);
        expect(formFixture.start.value).toBe('2026-12-28T12:45');
        expect(formFixture.end.value).toBe('2026-12-28T14:15');
        expect(formFixture.userCreate.checked).toBe(true);
        expect(formFixture.adminCreate.checked).toBe(true);
        expect(formFixture.apiLabel.textContent).toBe('用户创建 API、管理员创建 API');
        expect(formFixture.scope.value).toBe('1');
        expect(formFixture.scopeLabel.textContent).toBe('普通用户和白名单用户');
        expect(formFixture.announcement.value).toBe('planned');
        expect(formFixture.title.textContent).toBe('编辑维护规则');
        expect(formFixture.typeTrigger.disabled).toBe(true);
        formFixture.document.dispatch('click', formFixture.typeTrigger);
        formFixture.document.dispatch('click', formFixture.typeOptions[1]);
        expect(formFixture.type.value).toBe('api_maintenance');

        formFixture.document.dispatch('click', formFixture.cancel);
        expect(formFixture.typeTrigger.disabled).toBe(false);
        expect(formFixture.id.value).toBe('');
        expect(formFixture.start.value).toBe('');
        expect(formFixture.userCreate.checked).toBe(false);
        expect(formFixture.enabled.value).toBe('true');
        expect(formFixture.title.textContent).toBe('创建维护规则');

        formFixture.document.dispatch('click', formFixture.edit);
        formFixture.start.value = '2026-12-28T10:30';
        formFixture.document.dispatch('click', formFixture.scopeTrigger);
        formFixture.document.dispatch('click', formFixture.scopeOptions[2]);
        formFixture.scope.value = '2';
        formFixture.announcement.value = '';
        formFixture.document.dispatch('click', formFixture.save);
        const request = runtime.messages.find(message => (message as { command?: string }).command === 'updateMaintenance') as Record<string, unknown>;
        expect(request).toMatchObject({
            command: 'updateMaintenance',
            id: 77,
            type: 'api_maintenance',
            startTime: '2026-12-28T10:30',
            endTime: '2026-12-28T14:15',
            apiRanges: ['user_create', 'admin_create'],
            scope: 2,
            announcement: '',
            enabled: true,
        });
    });

    it('keeps a disabled maintenance rule disabled when editing and submitting it', () => {
        const form = createMaintenanceFormDocument();
        form.edit.setAttribute('data-maintenance-enabled', 'false');
        const runtime = runScript(form.document, {});
        form.document.dispatch('click', form.edit);
        expect(form.enabled.value).toBe('false');
        form.document.dispatch('click', form.save);
        const request = runtime.messages.find(message => (message as { command?: string }).command === 'updateMaintenance') as Record<string, unknown>;
        expect(request.enabled).toBe(false);
    });

    it('switches maintenance type field containers and excludes inactive drafts from submission', () => {
        const form = createMaintenanceFormDocument();
        const runtime = runScript(form.document, {});
        expect(form.apiFields.hidden).toBe(false);
        expect(form.futureFields.hidden).toBe(true);
        expect(form.futureField.disabled).toBe(true);

        form.userCreate.checked = true;
        form.document.dispatch('change', form.userCreate);
        form.futureField.value = 'future draft';
        form.document.dispatch('input', form.futureField);
        form.type.value = 'future_maintenance';
        form.document.dispatch('change', form.type);
        expect(form.apiFields.hidden).toBe(true);
        expect(form.start.disabled).toBe(true);
        expect(form.userCreate.disabled).toBe(true);
        expect(form.futureFields.hidden).toBe(false);
        expect(form.futureField.disabled).toBe(false);
        expect(runtime.getState().fields).toMatchObject({
            'maintenance.apiRanges.user': true,
            'maintenance.future.value': 'future draft',
        });

        form.document.dispatch('click', form.save);
        const request = runtime.messages.find(message => (message as { command?: string }).command === 'createMaintenance') as Record<string, unknown>;
        expect(request).toMatchObject({ type: 'future_maintenance', futureValue: 'future draft', scope: 0, enabled: true });
        expect(request).not.toHaveProperty('apiRanges');
        expect(request).not.toHaveProperty('startTime');

        const restored = createMaintenanceFormDocument();
        runScript(restored.document, runtime.getState());
        expect(restored.type.value).toBe('future_maintenance');
        expect(restored.apiFields.hidden).toBe(true);
        expect(restored.userCreate.disabled).toBe(true);
        expect(restored.futureFields.hidden).toBe(false);
        expect(restored.futureField.value).toBe('future draft');
    });

    it('dispatches a virtual maintenance type to isolated edit, read, and reset handlers', () => {
        const form = createMaintenanceFormDocument();
        form.edit.setAttribute('data-maintenance-type', 'future_maintenance');
        form.edit.setAttribute('data-maintenance-template', JSON.stringify({ value: 'future template value' }));
        const runtime = runScript(form.document, {}, withVirtualMaintenanceTypeHandler());
        form.userCreate.checked = true;
        form.document.dispatch('change', form.userCreate);
        form.start.value = '2026-12-29T09:00';

        form.document.dispatch('click', form.edit);
        expect(form.type.value).toBe('future_maintenance');
        expect(form.type.disabled).toBe(true);
        expect(form.apiFields.hidden).toBe(true);
        expect(form.userCreate.disabled).toBe(true);
        expect(form.futureFields.hidden).toBe(false);
        expect(form.futureField.value).toBe('future template value');
        expect(form.start.value).toBe('2026-12-29T09:00');

        form.futureField.value = 'edited future value';
        form.document.dispatch('click', form.save);
        const request = runtime.messages.find(message => (message as { command?: string }).command === 'updateMaintenance') as Record<string, unknown>;
        expect(request).toMatchObject({ type: 'future_maintenance', futureValue: 'edited future value' });
        expect(request).not.toHaveProperty('apiRanges');
        expect(request).not.toHaveProperty('startTime');

        form.document.dispatch('click', form.cancel);
        expect(form.type.value).toBe('api_maintenance');
        expect(form.futureFields.hidden).toBe(true);
        expect(form.futureField.value).toBe('');
        expect(form.apiFields.hidden).toBe(false);
        expect(form.userCreate.checked).toBe(false);
        expect(form.scope.value).toBe('0');
        expect(form.enabled.value).toBe('true');
    });

    it('locks the edited maintenance type and cancel restores the first registered type', () => {
        const form = createMaintenanceFormDocument();
        const runtime = runScript(form.document, {});
        form.document.dispatch('click', form.edit);
        expect(form.type.value).toBe('api_maintenance');
        expect(form.type.disabled).toBe(true);
        expect(form.apiFields.hidden).toBe(false);
        expect(form.type.value).toBe('api_maintenance');

        form.document.dispatch('click', form.cancel);
        expect(form.type.value).toBe('api_maintenance');
        expect(form.type.disabled).toBe(false);
        expect(form.enabled.value).toBe('true');
        expect(runtime.getState().fields).toMatchObject({ 'maintenance.id': '' });
    });

    it('ignores unregistered maintenance types that match inherited object properties', () => {
        const form = createMaintenanceFormDocument();
        runScript(form.document, {});
        form.edit.setAttribute('data-maintenance-type', 'toString');

        form.document.dispatch('click', form.edit);

        expect(form.id.value).toBe('');
        expect(form.type.value).toBe('api_maintenance');
    });

    it('re-enables the maintenance submit button after a failed create request completes', () => {
        const form = createMaintenanceFormDocument();
        const runtime = runScript(form.document, {});

        form.document.dispatch('click', form.save);
        expect(form.save.disabled).toBe(true);
        const request = runtime.messages.find(message => (message as { command?: string }).command === 'createMaintenance') as { requestId: string };

        runtime.dispatchMessage({ command: 'operationComplete', action: 'saveMaintenance', requestId: request.requestId });

        expect(form.save.disabled).toBe(false);
        expect(form.save.classList.contains('is-loading')).toBe(false);
    });

    it('persists custom maintenance scope selection and supports Escape keyboard dismissal', () => {
        const form = createMaintenanceFormDocument();
        const runtime = runScript(form.document, {});
        form.document.dispatch('click', form.scopeTrigger);
        form.document.dispatch('click', form.scopeOptions[2]);
        expect(form.scope.value).toBe('2');
        expect(form.scopeLabel.textContent).toBe('所有用户');
        expect(runtime.getState().fields).toMatchObject({ 'maintenance.scope': '2' });

        form.document.dispatch('click', form.scopeTrigger);
        form.document.dispatch('keydown', form.scopeTrigger, { key: 'Escape', preventDefault: vi.fn() });
        expect(form.scopeWrapper.classList.contains('open')).toBe(false);
        expect(form.scopeTrigger.getAttribute('aria-expanded')).toBe('false');
        expect(form.document.activeElement).toBe(form.scopeTrigger);
    });

    it('keeps maintenance API multi-select open while toggling and closes it on Escape', () => {
        const form = createMaintenanceFormDocument();
        const runtime = runScript(form.document, {});

        form.document.dispatch('click', form.apiTrigger);
        expect(form.apiTrigger.getAttribute('aria-expanded')).toBe('true');
        form.document.dispatch('click', form.apiOptions[0]);
        expect(form.userCreate.checked).toBe(true);
        expect(form.apiLabel.textContent).toBe('用户创建 API');
        expect(form.apiTrigger.getAttribute('aria-expanded')).toBe('true');
        form.document.dispatch('click', form.apiOptions[1]);
        expect(form.apiLabel.textContent).toBe('用户创建 API、管理员创建 API');
        expect(runtime.getState().fields).toMatchObject({
            'maintenance.apiRanges.user': true,
            'maintenance.apiRanges.admin': true,
        });

        form.document.dispatch('keydown', form.apiTrigger, { key: 'Escape', preventDefault: vi.fn() });
        expect(form.apiWrapper.classList.contains('open')).toBe(false);
        expect(form.apiTrigger.getAttribute('aria-expanded')).toBe('false');
        expect(form.document.activeElement).toBe(form.apiTrigger);

        form.document.dispatch('click', form.apiTrigger);
        form.document.dispatch('click', new FakeElement('button'));
        expect(form.apiWrapper.classList.contains('open')).toBe(false);

        form.document.dispatch('click', form.apiTrigger);
        form.document.dispatch('focusout', form.apiTrigger, { relatedTarget: form.apiOptions[0] });
        expect(form.apiWrapper.classList.contains('open')).toBe(true);
        form.document.dispatch('focusout', form.apiOptions[1], { relatedTarget: form.scope });
        expect(form.apiWrapper.classList.contains('open')).toBe(false);
        expect(form.apiTrigger.getAttribute('aria-expanded')).toBe('false');
        expect(form.userCreate.checked).toBe(true);
        expect(form.adminCreate.checked).toBe(true);

        const restored = createMaintenanceFormDocument();
        runScript(restored.document, runtime.getState());
        expect(restored.userCreate.checked).toBe(true);
        expect(restored.adminCreate.checked).toBe(true);
        expect(restored.apiLabel.textContent).toBe('用户创建 API、管理员创建 API');
    });

    it('restores maintenance edit mode and its draft after the Webview is recreated', () => {
        const original = createMaintenanceFormDocument();
        const runtime = runScript(original.document, {});
        original.document.dispatch('click', original.edit);

        const restored = createMaintenanceFormDocument();
        runScript(restored.document, runtime.getState());

        expect(restored.id.value).toBe('77');
        expect(restored.start.value).toBe('2026-12-28T12:45');
        expect(restored.title.textContent).toBe('编辑维护规则');
        expect(restored.save.textContent).toBe('保存修改');
        expect(restored.cancel.hidden).toBe(false);
    });

    it('filters image choices locally, keeps the menu open for search, and clears the query after selection', () => {
        const form = createFormDocument(['registry.test/team/alpha:v1', 'registry.test/team/beta:v2']);
        const runtime = runScript(form.document, {});

        form.document.dispatch('click', form.imageTrigger);
        expect(form.imageTrigger.getAttribute('aria-expanded')).toBe('true');
        expect(form.document.activeElement).toBe(form.imageSearchInput);

        form.imageSearchInput.value = ' ALPHA ';
        form.document.dispatch('input', form.imageSearchInput);
        expect(form.imageOptions.map(option => option.hidden)).toEqual([false, true]);
        expect(form.imageSearchEmpty.hidden).toBe(true);

        form.document.dispatch('click', form.imageSearchInput);
        expect(form.imageTrigger.getAttribute('aria-expanded')).toBe('true');

        form.imageSearchInput.value = '默认镜像';
        form.document.dispatch('input', form.imageSearchInput);
        expect(form.imageOptions.map(option => option.hidden)).toEqual([true, false]);

        form.imageSearchInput.value = 'missing-image';
        form.document.dispatch('input', form.imageSearchInput);
        expect(form.imageOptions.every(option => option.hidden)).toBe(true);
        expect(form.imageSearchEmpty.hidden).toBe(false);

        form.imageSearchInput.value = 'beta';
        form.document.dispatch('input', form.imageSearchInput);
        form.document.dispatch('click', form.imageOptions[1]);

        expect(form.image.value).toBe('registry.test/team/beta:v2');
        expect(form.imageLabel.textContent).toBe('registry.test/team/beta:v2');
        expect(form.imageSearchInput.value).toBe('');
        expect(form.imageOptions.every(option => !option.hidden)).toBe(true);
        expect(form.imageSearchEmpty.hidden).toBe(true);
        expect(form.imageTrigger.getAttribute('aria-expanded')).toBe('false');
        form.document.dispatch('click', form.imageTrigger);
        form.imageSearchInput.value = 'alpha';
        form.document.dispatch('input', form.imageSearchInput);
        form.document.dispatch('click', form.outside);
        expect(form.imageTrigger.getAttribute('aria-expanded')).toBe('false');
        expect(form.imageSearchInput.value).toBe('');
        expect(form.imageOptions.every(option => !option.hidden)).toBe(true);
        expect(runtime.messages).toEqual([
            { command: 'ready' },
            { command: 'setSelectOpen', open: true },
            { command: 'setSelectOpen', open: false },
            { command: 'setSelectOpen', open: true },
            { command: 'setSelectOpen', open: false },
        ]);
        expect(runtime.getState().fields).toMatchObject({ 'create.image': 'registry.test/team/beta:v2' });
        expect(JSON.stringify(runtime.getState())).not.toContain('missing-image');
    });

    it('starts one whitelist import without submitting or clearing the single-user draft', () => {
        const document = new FakeDocument();
        const form = document.appendChild(new FakeElement('details', { 'data-form': 'whitelistUser' }));
        const id = form.appendChild(new FakeElement('input', { 'data-field': 'user_id', 'data-persist-key': 'whitelist.user_id' }));
        const limit = form.appendChild(new FakeElement('input', { 'data-field': 'container_limit', 'data-persist-key': 'whitelist.new.container_limit' }));
        const button = form.appendChild(new FakeElement('button', { 'data-action': 'batchAddWhitelistUsers' }));
        const runtime = runScript(document, {});
        id.value = 'draft';
        limit.value = '9';
        document.dispatch('click', button);
        document.dispatch('click', button);

        expect(runtime.messages).toEqual([{ command: 'ready' }, { command: 'batchAddWhitelistUsers', requestId: '1' }]);
        expect(button.disabled).toBe(true);
        runtime.dispatchMessage({ command: 'operationComplete', action: 'batchAddWhitelistUsers', requestId: '1' });
        expect(button.disabled).toBe(false);
        expect(id.value).toBe('draft');
        expect(limit.value).toBe('9');
        expect(runtime.getState().fields).toMatchObject({ 'whitelist.user_id': 'draft', 'whitelist.new.container_limit': '9' });
        runtime.dispatchMessage({ command: 'whitelistImportRunning', requestId: 'previous-page' });
        expect(button.disabled).toBe(true);
        runtime.dispatchMessage({ command: 'operationComplete', action: 'batchAddWhitelistUsers', requestId: 'previous-page' });
        expect(button.disabled).toBe(false);
    });

    it('attaches request IDs to actions and ignores stale completions', () => {
        const document = new FakeDocument();
        const action = new FakeElement('button', { 'data-action': 'refresh' });
        document.appendChild(action);
        const runtime = runScript(document, {});

        document.dispatch('click', action);

        expect(runtime.messages).toContainEqual({ command: 'refresh', requestId: '1' });
        runtime.dispatchMessage({ command: 'operationComplete', action: 'refresh', requestId: 'stale' });
        expect(action.classList.contains('is-loading')).toBe(true);
        runtime.dispatchMessage({ command: 'operationComplete', action: 'refresh', requestId: '1' });
        expect(action.classList.contains('is-loading')).toBe(false);
    });

    it('posts container copy requests and marks only the matching field as copied', () => {
        const document = new FakeDocument();
        const imageButton = new FakeElement('button', {
            'data-action': 'copyContainerValue',
            'data-service-id': 'service-1',
            'data-copy-field': 'image',
            title: '复制镜像名',
        });
        const otherButton = new FakeElement('button', {
            'data-action': 'copyContainerValue',
            'data-service-id': 'service-2',
            'data-copy-field': 'image',
            title: '复制镜像名',
        });
        document.appendChild(imageButton);
        document.appendChild(otherButton);
        const runtime = runScript(document, {});

        document.dispatch('click', imageButton);

        expect(runtime.messages).toContainEqual({
            command: 'copyContainerValue',
            serviceId: 'service-1',
            copyField: 'image',
            requestId: '1',
        });
        runtime.dispatchMessage({ command: 'containerValueCopied', serviceId: 'service-1', copyField: 'image' });
        expect(imageButton.textContent).toBe('');
        expect(imageButton.getAttribute('aria-label')).toBe('已复制镜像名');
        expect(imageButton.getAttribute('title')).toBe('已复制镜像名');
        expect(imageButton.classList.contains('copy-complete')).toBe(true);
        expect(otherButton.textContent).toBe('');

        runtime.dispatchMessage({ command: 'operationComplete', action: 'copyContainerValue', requestId: '1' });
        expect(imageButton.classList.contains('is-loading')).toBe(false);

        document.dispatch('click', imageButton);
        expect(imageButton.getAttribute('aria-label')).toBe('复制镜像名');
        expect(imageButton.getAttribute('title')).toBe('复制镜像名');
        expect(imageButton.classList.contains('copy-complete')).toBe(false);
    });

    it('rejects invalid renewal values in the Webview before posting and accepts positive safe integers', () => {
        for (const invalidValue of ['', 'abc', '0', '-1', '1.5', '9007199254740992']) {
            const form = createRenewSettingsDocument('24', invalidValue);
            const runtime = runScript(form.document, {});
            form.document.dispatch('click', form.save);

            expect(runtime.messages.some(message => (message as { command?: string }).command === 'setRenewSettings')).toBe(false);
            expect(form.renewMax.getAttribute('aria-invalid')).toBe('true');
            expect(form.validation.hidden).toBe(false);
            expect(form.validation.textContent).toContain('必须是正整数');
            expect(form.document.activeElement).toBe(form.renewMax);
        }

        const form = createRenewSettingsDocument('24', '3');
        const runtime = runScript(form.document, {});
        form.document.dispatch('click', form.save);

        expect(runtime.messages).toContainEqual(expect.objectContaining({
            command: 'setRenewSettings',
            renew_time: '24',
            renew_max: '3',
            requestId: '1',
        }));
        expect(form.validation.hidden).toBe(true);

        const orphanDocument = new FakeDocument();
        const orphanSave = new FakeElement('button', { 'data-action': 'setRenewSettings' });
        orphanDocument.appendChild(orphanSave);
        const orphanRuntime = runScript(orphanDocument, {});
        orphanDocument.dispatch('click', orphanSave);
        expect(orphanRuntime.messages.some(message => (message as { command?: string }).command === 'setRenewSettings')).toBe(false);
    });

    it('does not restore a focus that was released before the page refreshes', () => {
        const first = createFormDocument();
        const firstRuntime = runScript(first.document, {});

        first.userId.focus();
        first.document.dispatch('focusin', first.userId);
        expect(firstRuntime.getState()).toMatchObject({ focus: { key: 'field.create.user_id' } });

        first.document.activeElement = undefined;
        first.document.dispatch('focusout', first.userId);
        expect(firstRuntime.getState()).not.toHaveProperty('focus');

        const second = createFormDocument();
        runScript(second.document, firstRuntime.getState());

        expect(second.document.activeElement).toBeUndefined();
    });

    it('defaults the upload card closed and restores saved collapsible states after page updates', () => {
        const first = createCollapsibleDocument();
        const firstRuntime = runScript(first.document, {});

        expect(first.uploadCard.open).toBe(false);
        expect(first.createCard.open).toBe(true);

        first.uploadCard.open = true;
        first.document.dispatch('toggle', first.uploadCard);
        first.createCard.open = false;
        first.document.dispatch('toggle', first.createCard);

        expect(firstRuntime.getState()).toMatchObject({
            collapsible: {
                uploadImage: true,
                createContainer: false,
            },
        });

        const second = createCollapsibleDocument();
        const secondRuntime = runScript(second.document, firstRuntime.getState());

        expect(second.uploadCard.open).toBe(true);
        expect(second.createCard.open).toBe(false);

        second.uploadCard.open = false;
        second.document.dispatch('toggle', second.uploadCard);

        const third = createCollapsibleDocument();
        runScript(third.document, secondRuntime.getState());

        expect(third.uploadCard.open).toBe(false);
    });

    it('keeps the log modal open and reloads its content after the page HTML is replaced', () => {
        const first = createLogDocument();
        const firstRuntime = runScript(first.document, {});
        first.document.dispatch('click', first.logButton);

        expect(first.modal.hidden).toBe(false);
        expect(first.title.textContent).toBe('service-1');
        expect(firstRuntime.getState()).toMatchObject({ log: { open: true, serviceId: 'service-1' } });
        expect(first.logButton.getAttribute('data-service-id')).toBe('service-1');
        expect(firstRuntime.messages).toContainEqual(expect.objectContaining({ command: 'getContainerLog', serviceId: 'service-1' }));

        firstRuntime.dispatchMessage({ command: 'containerLog', serviceId: 'container-1', log: 'physical ID must not match' });
        expect(first.content.textContent).toBe('正在加载日志...');
        firstRuntime.dispatchMessage({ command: 'containerLog', serviceId: 'service-1', log: 'first log' });
        expect(first.content.textContent).toBe('first log');

        const second = createLogDocument();
        const secondRuntime = runScript(second.document, firstRuntime.getState());

        expect(second.modal.hidden).toBe(false);
        expect(second.title.textContent).toBe('service-1');
        expect(second.content.textContent).toBe('正在加载日志...');
        expect(secondRuntime.messages).toContainEqual({ command: 'getContainerLog', serviceId: 'service-1' });

        secondRuntime.dispatchMessage({ command: 'containerLog', serviceId: 'service-1', log: 'latest log' });
        expect(second.content.textContent).toBe('latest log');
        second.document.dispatch('click', second.closeButton);
        expect(second.modal.hidden).toBe(true);
        expect(secondRuntime.getState()).toMatchObject({ log: { open: false, serviceId: 'service-1' } });
        secondRuntime.dispatchMessage({ command: 'containerLog', serviceId: 'service-1', log: 'stale log' });
        expect(second.modal.hidden).toBe(true);
    });
});
