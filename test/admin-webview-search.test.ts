import { Script } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { ADMIN_WEBVIEW_SCRIPT } from '../src/adminWebview/script';
import { renderAdminContent, renderContainerMetadata } from '../src/adminWebview/view';
import type { AdminPanelState } from '../src/adminWebview/types';

interface FakeOption {
    value: string;
}

type EventListener = (event: { target: FakeElement; isComposing?: boolean }) => void;

class FakeClassList {
    private readonly values = new Set<string>();

    public constructor(classes = '') {
        classes.split(/\s+/).filter(Boolean).forEach(value => this.values.add(value));
    }

    public contains(value: string): boolean {
        return this.values.has(value);
    }

    public add(value: string): void {
        this.values.add(value);
    }

    public remove(value: string): void {
        this.values.delete(value);
    }

    public toggle(value: string, force?: boolean): void {
        if (force ?? !this.values.has(value)) {
            this.values.add(value);
        } else {
            this.values.delete(value);
        }
    }
}

class FakeElement {
    public readonly children: FakeElement[] = [];
    public readonly classList: FakeClassList;
    public readonly options: FakeOption[] = [];
    public parent: FakeElement | undefined;
    public hidden = false;
    public disabled = false;
    public checked = false;
    public value = '';
    public type = '';
    public textContent = '';
    public rect = { top: 120 };

    public constructor(
        private readonly tagName: string,
        private readonly attributes: Record<string, string> = {},
    ) {
        this.classList = new FakeClassList(attributes.class);
        this.value = attributes.value ?? '';
        this.type = attributes.type ?? '';
        this.checked = 'checked' in attributes;
    }

    public appendChild(child: FakeElement): FakeElement {
        this.insertBefore(child, null);
        return child;
    }

    public insertBefore(child: FakeElement, before: FakeElement | null): FakeElement {
        if (child.parent) {
            const index = child.parent.children.indexOf(child);
            if (index >= 0) {
                child.parent.children.splice(index, 1);
            }
        }
        child.parent = this;
        const beforeIndex = before ? this.children.indexOf(before) : -1;
        this.children.splice(beforeIndex < 0 ? this.children.length : beforeIndex, 0, child);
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
        return selector.split(',').some(part => {
            const pieces = part.trim().split(/\s+/);
            if (!this.matchesSimpleSelector(pieces.pop() ?? '')) {
                return false;
            }
            let ancestor = this.parent;
            while (pieces.length > 0) {
                const expected = pieces.pop() ?? '';
                while (ancestor && !ancestor.matchesSimpleSelector(expected)) {
                    ancestor = ancestor.parent;
                }
                if (!ancestor) {
                    return false;
                }
                ancestor = ancestor.parent;
            }
            return true;
        });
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
        // The browser focuses the input; no-op for this DOM test double.
    }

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
        const classMatches = [...value.matchAll(/\.([\w-]+)/g)];
        if (classMatches.some(match => !this.classList.contains(match[1]))) {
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
        return (!checked || this.checked) && Boolean(classMatches.length || tagMatch || value.includes('['));
    }
}

class FakeDocument extends FakeElement {
    private readonly listeners = new Map<string, EventListener[]>();
    public readonly parsedTemplates: string[] = [];

    public constructor() {
        super('#document');
    }

    public get body(): FakeDocument {
        return this;
    }

    public get firstElementChild(): FakeElement | null {
        return this.children[0] ?? null;
    }

    public addEventListener(type: string, listener: EventListener): void {
        const listeners = this.listeners.get(type) ?? [];
        listeners.push(listener);
        this.listeners.set(type, listeners);
    }

    public dispatch(type: string, target: FakeElement, options: { isComposing?: boolean } = {}): void {
        this.listeners.get(type)?.forEach(listener => listener({ target, ...options }));
    }

    public createElement(tag: string): { innerHTML: string; content: { firstElementChild: FakeElement | null } } {
        if (tag !== 'template') {
            throw new Error(`Unexpected element: ${tag}`);
        }
        const content: { firstElementChild: FakeElement | null } = { firstElementChild: null };
        const parsedTemplates = this.parsedTemplates;
        const updateActiveTab = (tab: string): void => {
            this.querySelectorAll('.tab-button').forEach(button => button.classList.toggle('active', button.getAttribute('data-tab') === tab));
            content.firstElementChild = this.firstElementChild;
        };
        return {
            get innerHTML() { return ''; },
            set innerHTML(html: string) {
                parsedTemplates.push(html);
                const id = /data-patch-key="service:([^"]+)"/.exec(html)?.[1];
                if (id) {
                    const card = new FakeElement('article', { 'data-patch-key': `service:${id}` });
                    card.appendChild(new FakeElement('input', { 'data-field': 'expirationHours', 'data-persist-key': `service.${id}.expirationHours`, type: 'number' }));
                    content.firstElementChild = card;
                    return;
                }
                const activeTab = /data-admin-update-tab="([^"]+)"/.exec(html)?.[1];
                if (activeTab) {
                    updateActiveTab(activeTab);
                }
            },
            content,
        };
    }
}

function createSearchDocument(): { document: FakeDocument; searchInput: FakeElement; rows: FakeElement[]; items: FakeElement; emptySearch: FakeElement; indicator: FakeElement } {
    const document = new FakeDocument();
    const panel = new FakeElement('section', { 'data-tab-panel': '' });
    const searchInput = new FakeElement('input', { 'data-search-input': '', type: 'search' });
    const controls = new FakeElement('div', { 'data-list-controls': '', 'data-list-kind': 'images', 'data-default-sort': 'name' });
    const sortSelect = new FakeElement('select', { 'data-sort-select': '', value: 'name' });
    sortSelect.options.push({ value: 'name' }, { value: 'status' });
    const statusSelect = new FakeElement('select', { 'data-status-filter': '', value: 'all' });
    statusSelect.options.push({ value: 'all' }, { value: 'default' });
    const pageSize = new FakeElement('select', { 'data-page-size': '', value: '1' });
    pageSize.options.push({ value: '1' }, { value: '20' });
    const sortToggle = new FakeElement('button', { 'data-sort-toggle': '' });
    sortToggle.appendChild(new FakeElement('span', { 'data-sort-arrow': '' }));
    sortToggle.appendChild(new FakeElement('span', { 'data-sort-label': '' }));
    const previous = new FakeElement('button', { 'data-page-action': 'previous' });
    const next = new FakeElement('button', { 'data-page-action': 'next' });
    const indicator = new FakeElement('span', { 'data-page-indicator': '' });
    const items = new FakeElement('div', { 'data-resource-items': '' });
    const list = new FakeElement('div', { 'data-resource-list': '' });
    const emptySearch = new FakeElement('p', { 'data-empty-search': '' });

    controls.appendChild(sortSelect);
    controls.appendChild(statusSelect);
    controls.appendChild(pageSize);
    controls.appendChild(sortToggle);
    controls.appendChild(previous);
    controls.appendChild(next);
    controls.appendChild(indicator);
    list.appendChild(items);
    list.appendChild(emptySearch);
    panel.appendChild(searchInput);
    panel.appendChild(controls);
    panel.appendChild(list);
    document.appendChild(panel);

    const rows = [
        new FakeElement('article', {
            class: 'searchable',
            'data-search-text': 'alpha registry default',
            'data-filter-status': 'default',
            'data-sort-name': 'alpha',
            'data-sort-status': 'default',
        }),
        new FakeElement('article', {
            class: 'searchable',
            'data-search-text': 'beta registry',
            'data-filter-status': '',
            'data-sort-name': 'beta',
            'data-sort-status': '',
        }),
    ];
    rows.forEach(row => items.appendChild(row));
    return { document, searchInput, rows, items, emptySearch, indicator };
}

function runSearchScript(document: FakeDocument, initialState: Record<string, unknown> = {}): { messages: unknown[]; dispatchMessage: (data: unknown) => void; scrolls: number[]; getState: () => Record<string, unknown> } {
    let state = initialState;
    const messages: unknown[] = [];
    const scrolls: number[] = [];
    const windowListeners: Array<(event: { data: unknown }) => void> = [];
    const window = { scrollY: 0, scrollTo: (_x: number, y: number): void => { scrolls.push(y); }, addEventListener: (type: string, listener: (event: { data: unknown }) => void): void => {
        if (type === 'message') {
            windowListeners.push(listener);
        }
    } };
    new Script(ADMIN_WEBVIEW_SCRIPT).runInNewContext({
        acquireVsCodeApi: () => ({
            getState: () => state,
            setState: (next: Record<string, unknown>) => { state = next; },
            postMessage: (message: unknown) => { messages.push(message); },
        }),
        document,
        window,
    });
    return { messages, dispatchMessage: data => windowListeners.forEach(listener => listener({ data })), scrolls, getState: () => state };
}

describe('Admin Webview search', () => {
    it('filters queue rows locally without changing response-order numbering or refresh state', () => {
        const { document, items, rows, searchInput, emptySearch } = createSearchDocument();
        const controls = document.querySelector('[data-list-controls]');
        controls?.setAttribute('data-list-kind', 'waitingQueue');
        rows[0].setAttribute('data-search-text', 'user-alpha');
        rows[1].setAttribute('data-search-text', 'user-beta');
        const runtime = runSearchScript(document, { lists: { waitingQueue: { search: 'user-beta' } } });

        expect(rows[0].hidden).toBe(true);
        expect(rows[1].hidden).toBe(false);
        expect(items.children).toEqual(rows);
        expect(emptySearch.hidden).toBe(true);

        searchInput.value = 'not-found';
        document.dispatch('input', searchInput);
        expect(rows.every(row => row.hidden)).toBe(true);
        expect(items.hidden).toBe(true);
        expect(emptySearch.hidden).toBe(false);
        expect(runtime.getState()).toMatchObject({ lists: { waitingQueue: { search: 'not-found' } } });
        expect(runtime.messages.filter(message => (message as { command?: string }).command === 'refresh')).toHaveLength(0);
    });

    it('keeps 1,200 container cards out of the initial live DOM and embeds searchable data', () => {
        const containers = Array.from({ length: 1_200 }, (_value, index) => ({
            service_id: `service-${index}`, user_id: `user-${index % 31}`, image: `image-${index % 7}`,
            status: index % 2 ? 'running' : 'failed', created_at: `2026-12-${String(index % 28 + 1).padStart(2, '0')}T00:00:00Z`,
            container_id: `container-${index}`, endpoint: '', file_share_url: '', type: 'testagent_cloud',
            business_deleted: false, gitee_user: '', gitee_repository: '', gitee_url: '', gitee_branch: '',
            authorize_general_account: false, started_at: '', expires_at: '', deleted_at: '', renew_count: 0,
            cpu_usage: 0, memory_usage: 0, git_fin_status: '',
        }));
        const html = renderAdminContent({
            status: 'ready', activeTab: 'containers', search: '', images: [], defaultImages: [], containers,
            orphanContainerIds: [], whitelistUsers: [], adminUsers: [], processingServiceIds: [],
        } as unknown as AdminPanelState);
        const data = html.match(/<script type="application\/json" data-container-data>(.*?)<\/script>/s)?.[1];

        expect(data).toBeDefined();
        const records = JSON.parse(data ?? '[]') as Array<Record<string, unknown>>;
        expect(records).toHaveLength(1_200);
        expect(records.filter(record => typeof record.html === 'string')).toHaveLength(20);
        expect((html.match(/class="resource-row container-row/g) ?? [])).toHaveLength(20);
        expect(records[0]).toMatchObject({ id: expect.any(String), searchText: expect.any(String), status: expect.any(String), type: expect.any(String) });
        expect(records[100]).not.toHaveProperty('html');
        expect(JSON.stringify(records)).not.toContain('api_token');
        expect(html).toContain('data-page-size');
        expect(html).toContain('data-page-indicator');
        expect(html).toContain('service-1199');
    });

    it('exposes only whitelisted metadata for container search and sorting', () => {
        const metadata = renderContainerMetadata({
            service_id: 'svc-1', user_id: 'user-7', image: 'registry/team/image:v1', status: 'Running',
            created_at: '2026-12-20T10:00:00Z', container_id: 'physical-1', endpoint: '', file_share_url: '',
            type: 'testagent_cloud', business_deleted: false, gitee_user: '', gitee_repository: '', gitee_url: '',
            api_token: 'must-not-cross-webview',
        } as never);

        expect(metadata).toEqual({
            id: 'svc-1', service_id: 'svc-1', user_id: 'user-7', created_at: '2026-12-20T10:00:00Z',
            searchText: expect.stringContaining('registry/team/image:v1'), status: 'running', type: 'testagent_cloud', giteeUsed: false,
        });
        expect(JSON.stringify(metadata)).not.toContain('must-not-cross-webview');
    });

    it('marks containers as using Gitee when any trimmed repository field is non-empty, excluding branch', () => {
        const base = {
            service_id: 'svc-1', user_id: 'user-7', image: 'image', status: 'Running', created_at: '2026-12-20T10:00:00Z',
            container_id: 'physical-1', endpoint: '', file_share_url: '', type: 'testagent_cloud', business_deleted: false,
            authorize_general_account: false, gitee_url: '', gitee_user: '', gitee_repository: '', gitee_branch: '',
        };
        expect(renderContainerMetadata({ ...base, gitee_user: ' user ' } as never).giteeUsed).toBe(true);
        expect(renderContainerMetadata({ ...base, gitee_repository: ' repo ' } as never).giteeUsed).toBe(true);
        expect(renderContainerMetadata({ ...base, gitee_url: ' https://gitee.test ' } as never).giteeUsed).toBe(true);
        expect(renderContainerMetadata({ ...base, gitee_branch: 'main' } as never).giteeUsed).toBe(false);
        expect(renderContainerMetadata({ ...base, gitee_user: '  ', gitee_repository: '\t', gitee_url: '' } as never).giteeUsed).toBe(false);
    });

    it('requests only the visible missing cards in one bounded request and ignores stale responses', () => {
        const { document, items, rows } = createSearchDocument();
        rows.forEach(row => items.removeChild(row));
        const panel = document.querySelector('[data-tab-panel]');
        const controls = document.querySelector('[data-list-controls]');
        controls?.setAttribute('data-list-kind', 'containers');
        controls?.setAttribute('data-default-sort-direction', 'desc');
        const pageSize = controls?.querySelector('[data-page-size]');
        if (pageSize) {
            pageSize.value = '50';
            pageSize.options.push({ value: '50' });
        }
        const source = new FakeElement('script', { 'data-container-data': '' });
        source.textContent = JSON.stringify(Array.from({ length: 1_200 }, (_value, index) => ({
            id: `svc-${index}`, searchText: `service-${index} user-${index % 29}`, status: index % 2 ? 'running' : 'failed',
            type: 'testagent_cloud', service_id: `svc-${index}`, user_id: `user-${index % 29}`, created_at: String(index),
        })));
        panel?.appendChild(source);

        const runtime = runSearchScript(document);
        const requests = runtime.messages.filter(message => (message as { command?: string }).command === 'containerCards') as Array<{ command: string; ids: string[]; requestId: string }>;
        expect(requests).toHaveLength(1);
        expect(requests[0].ids).toHaveLength(50);
        expect(items.children).toHaveLength(0);

        runtime.dispatchMessage({ command: 'containerCards', requestId: 'stale-request', records: [] });
        expect(runtime.messages.filter(message => (message as { command?: string }).command === 'containerCards')).toHaveLength(1);
        runtime.dispatchMessage({ command: 'containerCards', requestId: requests[0].requestId, records: [] });
        expect(runtime.messages.filter(message => (message as { command?: string }).command === 'containerCards')).toHaveLength(1);
    });

    it('applies metadata-only container patches, including removal of the final record', () => {
        const { document, items, rows, indicator } = createSearchDocument();
        rows.forEach(row => items.removeChild(row));
        const panel = document.querySelector('[data-tab-panel]');
        const controls = document.querySelector('[data-list-controls]');
        controls?.setAttribute('data-list-kind', 'containers');
        const source = new FakeElement('script', { 'data-container-data': '' });
        const record = (id: string, status = 'running') => ({ id, searchText: id, status, type: 'testagent_cloud', service_id: id, user_id: 'user', created_at: '2026' });
        source.textContent = JSON.stringify([record('old')]);
        panel?.appendChild(source);
        const runtime = runSearchScript(document);
        const initial = runtime.messages.find(message => (message as { command?: string }).command === 'containerCards') as { requestId: string };
        runtime.dispatchMessage({ command: 'containerCards', requestId: initial.requestId, records: [] });

        runtime.dispatchMessage({ command: 'containersPatch', upsert: [record('new', 'failed')], removed: ['old'], order: ['new'] });
        const requests = runtime.messages.filter(message => (message as { command?: string }).command === 'containerCards') as Array<{ ids: string[]; requestId: string }>;
        expect(requests).toHaveLength(2);
        expect(requests[1].ids).toEqual(['new']);
        runtime.dispatchMessage({ command: 'containerCards', requestId: requests[1].requestId, records: [] });
        runtime.dispatchMessage({ command: 'containersPatch', upsert: [], removed: ['new'], order: [] });
        expect(indicator.textContent).toContain('共0');
        expect(controls?.hidden).toBe(true);
        expect(items.children).toHaveLength(0);
    });

    it('shows only the relevant empty state as containers and search results change', () => {
        const { document, items, rows, searchInput, emptySearch } = createSearchDocument();
        rows.forEach(row => items.removeChild(row));
        const panel = document.querySelector('[data-tab-panel]');
        const controls = document.querySelector('[data-list-controls]');
        controls?.setAttribute('data-list-kind', 'containers');
        const list = document.querySelector('[data-resource-list]');
        const emptyData = new FakeElement('p', { 'data-empty-data': '' });
        list?.appendChild(emptyData);
        const source = new FakeElement('script', { 'data-container-data': '' });
        source.textContent = '[]';
        panel?.appendChild(source);
        const runtime = runSearchScript(document);

        expect(emptyData.hidden).toBe(false);
        expect(emptySearch.hidden).toBe(true);

        searchInput.value = 'missing';
        document.dispatch('input', searchInput);
        expect(emptyData.hidden).toBe(false);
        expect(emptySearch.hidden).toBe(true);

        const container = { id: 'one', searchText: 'one', status: 'running', type: 'testagent_cloud', service_id: 'one', user_id: 'user', created_at: '2026' };
        runtime.dispatchMessage({ command: 'containersPatch', upsert: [container], removed: [], order: ['one'] });
        expect(emptyData.hidden).toBe(true);
        expect(emptySearch.hidden).toBe(false);

        searchInput.value = '';
        document.dispatch('input', searchInput);
        expect(emptyData.hidden).toBe(true);
        expect(emptySearch.hidden).toBe(true);

        runtime.dispatchMessage({ command: 'containersPatch', upsert: [], removed: ['one'], order: [] });
        expect(emptyData.hidden).toBe(false);
        expect(emptySearch.hidden).toBe(true);
    });

    it('waits for IME composition to finish before filtering containers', () => {
        const { document, items, rows, searchInput } = createSearchDocument();
        rows.forEach(row => items.removeChild(row));
        const panel = document.querySelector('[data-tab-panel]');
        const controls = document.querySelector('[data-list-controls]');
        controls?.setAttribute('data-list-kind', 'containers');
        const source = new FakeElement('script', { 'data-container-data': '' });
        source.textContent = JSON.stringify(['one', 'two'].map(id => ({ id, searchText: id, status: 'running', type: 'testagent_cloud', service_id: id, user_id: 'user', created_at: '2026' })));
        panel?.appendChild(source);
        const runtime = runSearchScript(document);
        const first = runtime.messages.find(message => (message as { command?: string }).command === 'containerCards') as { requestId: string };
        runtime.dispatchMessage({ command: 'containerCards', requestId: first.requestId, records: [] });

        searchInput.value = 'two';
        document.dispatch('input', searchInput, { isComposing: true });
        runtime.dispatchMessage({ command: 'containersPatch', upsert: [{ id: 'two', searchText: 'two', status: 'stopped', type: 'testagent_cloud', service_id: 'two', user_id: 'user', created_at: '2026' }], removed: [], order: ['one', 'two'] });
        expect(runtime.messages.filter(message => (message as { command?: string }).command === 'containerCards')).toHaveLength(1);
        document.dispatch('compositionend', searchInput);
        const requests = runtime.messages.filter(message => (message as { command?: string }).command === 'containerCards') as Array<{ ids: string[] }>;
        expect(requests).toHaveLength(2);
        expect(requests[1].ids).toEqual(['two']);
    });

    it('restores each container draft when cards are recreated after paging', () => {
        const { document, items, rows } = createSearchDocument();
        rows.forEach(row => items.removeChild(row));
        const panel = document.querySelector('[data-tab-panel]');
        const controls = document.querySelector('[data-list-controls]');
        controls?.setAttribute('data-list-kind', 'containers');
        const source = new FakeElement('script', { 'data-container-data': '' });
        source.textContent = JSON.stringify(['one', 'two'].map(id => ({
            id, searchText: id, status: 'running', type: 'testagent_cloud', service_id: id, user_id: 'user', created_at: '2026',
            html: `<article data-patch-key="service:${id}"></article>`,
        })));
        panel?.appendChild(source);
        runSearchScript(document, { fields: { 'service.one.expirationHours': '24', 'service.two.expirationHours': '48' } });
        expect(items.children[0]?.querySelector('[data-field]')?.value).toBe('24');
        const next = controls?.querySelector('[data-page-action="next"]');
        const previous = controls?.querySelector('[data-page-action="previous"]');
        if (!next || !previous) {
            throw new Error('Missing pagination controls');
        }
        document.dispatch('click', next);
        expect(items.children[0]?.querySelector('[data-field]')?.value).toBe('48');
        document.dispatch('click', previous);
        expect(items.children[0]?.querySelector('[data-field]')?.value).toBe('24');
    });

    it('requests fresh markup for a changed visible container and retains its card while waiting', () => {
        const { document, items, rows } = createSearchDocument();
        rows.forEach(row => items.removeChild(row));
        const panel = document.querySelector('[data-tab-panel]');
        const controls = document.querySelector('[data-list-controls]');
        controls?.setAttribute('data-list-kind', 'containers');
        const source = new FakeElement('script', { 'data-container-data': '' });
        const metadata = { id: 'one', searchText: 'one', status: 'running', type: 'testagent_cloud', service_id: 'one', user_id: 'user', created_at: '2026' };
        source.textContent = JSON.stringify([{ ...metadata, html: '<article data-patch-key="service:one" data-version="running"></article>' }]);
        panel?.appendChild(source);
        const runtime = runSearchScript(document);
        const originalCard = items.children[0];
        runtime.dispatchMessage({ command: 'containersPatch', upsert: [{ ...metadata, status: 'stopped' }], removed: [], order: ['one'] });
        const request = runtime.messages.find(message => (message as { command?: string }).command === 'containerCards') as { ids: string[]; requestId: string };
        expect(request.ids).toEqual(['one']);
        expect(items.children[0]).toBe(originalCard);
        runtime.dispatchMessage({ command: 'containerCards', requestId: request.requestId, records: [{
            ...metadata, status: 'stopped', html: '<article data-patch-key="service:one" data-version="stopped"></article>',
        }] });
        expect(document.parsedTemplates.at(-1)).toContain('data-version="stopped"');
    });

    it('returns from PVC to the clicked container card after asynchronous paged loading', () => {
        const createContainerList = () => {
            const { document, items, rows } = createSearchDocument();
            rows.forEach(row => items.removeChild(row));
            const panel = document.querySelector('[data-tab-panel]');
            const controls = document.querySelector('[data-list-controls]');
            controls?.setAttribute('data-list-kind', 'containers');
            const source = new FakeElement('script', { 'data-container-data': '' });
            source.textContent = JSON.stringify([{ id: 'target', searchText: 'target', status: 'running', type: 'testagent_cloud', service_id: 'target', user_id: 'user', created_at: '2026' }]);
            const containerTab = new FakeElement('button', { class: 'tab-button active', 'data-action': 'tab', 'data-tab': 'containers' });
            const volumeTab = new FakeElement('button', { class: 'tab-button', 'data-action': 'tab', 'data-tab': 'volume' });
            const pvcCard = new FakeElement('article', { 'data-patch-key': 'service:target' });
            pvcCard.rect = { top: 120 };
            const pvcButton = new FakeElement('button', { 'data-action': 'openContainerVolume', 'data-service-id': 'target', 'data-user-id': 'user' });
            pvcCard.appendChild(pvcButton);
            items.appendChild(pvcCard);
            panel?.appendChild(containerTab);
            panel?.appendChild(volumeTab);
            panel?.appendChild(source);
            return { document, items, containerTab, pvcButton, runtime: runSearchScript(document) };
        };

        const returned = createContainerList();
        returned.runtime.dispatchMessage({ command: 'adminUpdate', html: '<main data-admin-update-tab="containers"></main>' });
        returned.document.dispatch('click', returned.pvcButton);
        expect(returned.runtime.messages).toContainEqual(expect.objectContaining({ command: 'openContainerVolume', serviceId: 'target', userId: 'user' }));
        returned.runtime.dispatchMessage({ command: 'adminUpdate', html: '<main data-admin-update-tab="volume"></main>' });
        expect(returned.document.querySelector('.tab-button.active')?.getAttribute('data-tab')).toBe('volume');
        [...returned.items.children].forEach(card => returned.items.removeChild(card));
        const volumeAction = returned.runtime.messages.find(message => (message as { command?: string }).command === 'openContainerVolume') as { requestId: string };
        returned.runtime.dispatchMessage({ command: 'operationComplete', action: 'openContainerVolume', requestId: volumeAction.requestId, succeeded: true });
        returned.document.dispatch('click', returned.containerTab);
        returned.runtime.dispatchMessage({ command: 'adminUpdate', html: '<main data-admin-update-tab="containers"></main>' });
        expect(returned.document.querySelector('.tab-button.active')?.getAttribute('data-tab')).toBe('containers');

        const request = returned.runtime.messages.filter(message => (message as { command?: string }).command === 'containerCards').at(-1) as { requestId: string };
        expect(returned.runtime.scrolls).toEqual([]);
        returned.runtime.dispatchMessage({ command: 'containerCards', requestId: request.requestId, records: [{
            id: 'target', searchText: 'target', status: 'running', type: 'testagent_cloud', service_id: 'target', user_id: 'user', created_at: '2026',
            html: '<article data-patch-key="service:target"></article>',
        }] });
        expect(returned.runtime.scrolls).toEqual([0]);
        expect(returned.items.children).toHaveLength(1);
    });

    it('does not recreate or request visible cards when an off-page record changes', () => {
        const { document, items, rows } = createSearchDocument();
        rows.forEach(row => items.removeChild(row));
        const panel = document.querySelector('[data-tab-panel]');
        const controls = document.querySelector('[data-list-controls]');
        controls?.setAttribute('data-list-kind', 'containers');
        const source = new FakeElement('script', { 'data-container-data': '' });
        const record = (id: string) => ({ id, searchText: id, status: 'running', type: 'testagent_cloud', service_id: id, user_id: 'user', created_at: '2026' });
        source.textContent = JSON.stringify(['one', 'two'].map(id => ({ ...record(id), html: `<article data-patch-key="service:${id}"></article>` })));
        panel?.appendChild(source);
        const runtime = runSearchScript(document);
        const originalCard = items.children[0];
        const templates = document.parsedTemplates.length;
        runtime.dispatchMessage({ command: 'containersPatch', upsert: [{ ...record('two'), status: 'stopped' }], removed: [], order: ['one', 'two'] });
        expect(items.children[0]).toBe(originalCard);
        expect(document.parsedTemplates).toHaveLength(templates);
        expect(runtime.messages.filter(message => (message as { command?: string }).command === 'containerCards')).toHaveLength(0);
    });

    it('defaults container sorting to creation time descending', () => {
        const { document, rows, items } = createSearchDocument();
        const controls = document.querySelector('[data-list-controls]');
        const sortSelect = controls?.querySelector('[data-sort-select]');
        const sortToggle = controls?.querySelector('[data-sort-toggle]');
        controls?.setAttribute('data-default-sort', 'created_at');
        controls?.setAttribute('data-default-sort-direction', 'desc');
        sortSelect?.options.push({ value: 'created_at' });
        if (sortSelect) {
            sortSelect.value = 'created_at';
        }
        rows[0].setAttribute('data-sort-created_at', '2026-01-01T00:00:00Z');
        rows[1].setAttribute('data-sort-created_at', '2026-12-01T00:00:00Z');

        runSearchScript(document);

        expect(items.children[0]).toBe(rows[1]);
        expect(controls?.getAttribute('data-sort-direction')).toBe('desc');
        expect(sortToggle?.querySelector('[data-sort-arrow]')?.textContent).toBe('↓');
        expect(sortToggle?.querySelector('[data-sort-label]')?.textContent).toBe('降序');
    });

    it('keeps a saved container sort preference over the default', () => {
        const { document, rows, items } = createSearchDocument();
        const controls = document.querySelector('[data-list-controls]');
        const sortSelect = controls?.querySelector('[data-sort-select]');
        const sortToggle = controls?.querySelector('[data-sort-toggle]');
        controls?.setAttribute('data-list-kind', 'containers');
        controls?.setAttribute('data-default-sort', 'created_at');
        controls?.setAttribute('data-default-sort-direction', 'desc');
        sortSelect?.options.push({ value: 'created_at' });
        rows[0].setAttribute('data-sort-created_at', '2026-01-01T00:00:00Z');
        rows[1].setAttribute('data-sort-created_at', '2026-12-01T00:00:00Z');

        runSearchScript(document, { lists: { containers: { sortKey: 'created_at', sortDirection: 'asc' } } });

        expect(items.children[0]).toBe(rows[0]);
        expect(controls?.getAttribute('data-sort-direction')).toBe('asc');
        expect(sortToggle?.querySelector('[data-sort-label]')?.textContent).toBe('升序');
    });

    it('filters containers by Gitee usage, restores the selection, and resets pagination', () => {
        const { document, items, rows, indicator } = createSearchDocument();
        rows.forEach(row => items.removeChild(row));
        const panel = document.querySelector('[data-tab-panel]');
        const controls = document.querySelector('[data-list-controls]');
        controls?.setAttribute('data-list-kind', 'containers');
        const giteeFilter = new FakeElement('select', { 'data-gitee-filter': '', value: 'all' });
        giteeFilter.options.push({ value: 'all' }, { value: 'used' }, { value: 'unused' });
        controls?.appendChild(giteeFilter);
        const source = new FakeElement('script', { 'data-container-data': '' });
        source.textContent = JSON.stringify([
            { id: 'used-1', searchText: 'used', status: 'running', type: 'testagent_cloud', giteeUsed: true, service_id: 'used-1', user_id: 'user', created_at: '2026' },
            { id: 'unused-1', searchText: 'unused', status: 'running', type: 'testagent_cloud', giteeUsed: false, service_id: 'unused-1', user_id: 'user', created_at: '2025' },
        ]);
        panel?.appendChild(source);
        const runtime = runSearchScript(document);
        const initialRequest = runtime.messages.find(message => (message as { command?: string }).command === 'containerCards') as { requestId: string };
        runtime.dispatchMessage({ command: 'containerCards', requestId: initialRequest.requestId, records: [] });

        controls?.setAttribute('data-page', '9');
        giteeFilter.value = 'used';
        document.dispatch('change', giteeFilter);

        expect(indicator.textContent).toContain('共1 个条目');
        expect(controls?.getAttribute('data-page')).toBe('1');
        expect(runtime.getState()).toMatchObject({ lists: { containers: { giteeFilter: 'used' } } });

        runtime.dispatchMessage({ command: 'containersPatch', upsert: [{
            id: 'used-1', searchText: 'used', status: 'running', type: 'testagent_cloud', giteeUsed: false,
            service_id: 'used-1', user_id: 'user', created_at: '2026',
        }], removed: [], order: ['used-1', 'unused-1'] });
        expect(indicator.textContent).toContain('共0 个条目');

        giteeFilter.value = 'all';
        runSearchScript(document, { lists: { containers: { giteeFilter: 'unused' } } });
        expect(giteeFilter.value).toBe('unused');
        expect(indicator.textContent).toContain('共1 个条目');
    });

    it('filters a maintenance type named all without confusing it with the all-types option', () => {
        const { document, rows } = createSearchDocument();
        const controls = document.querySelector('[data-list-controls]') as FakeElement;
        controls.setAttribute('data-list-kind', 'maintenance');
        const typeSelect = new FakeElement('select', { 'data-type-filter': '', value: 'type:all' });
        typeSelect.options.push({ value: 'all' }, { value: 'type:all' }, { value: 'type:api_maintenance' });
        controls.appendChild(typeSelect);
        rows[0].setAttribute('data-filter-type', 'type:all');
        rows[1].setAttribute('data-filter-type', 'type:api_maintenance');

        runSearchScript(document);

        expect(rows[0].hidden).toBe(false);
        expect(rows[1].hidden).toBe(true);
        typeSelect.value = 'type:api_maintenance';
        document.dispatch('change', typeSelect);
        expect(rows[0].hidden).toBe(true);
        expect(rows[1].hidden).toBe(false);
    });

    it('restores a maintenance type filter saved before type values were namespaced', () => {
        const { document } = createSearchDocument();
        const controls = document.querySelector('[data-list-controls]') as FakeElement;
        controls.setAttribute('data-list-kind', 'maintenance');
        const typeSelect = new FakeElement('select', { 'data-type-filter': '', value: 'all' });
        typeSelect.options.push({ value: 'all' }, { value: 'type:api_maintenance' });
        controls.appendChild(typeSelect);

        runSearchScript(document, { lists: { maintenance: { typeFilter: 'api_maintenance' } } });

        expect(typeSelect.value).toBe('type:api_maintenance');
    });

    it('filters the current list, resets pagination, and exposes the empty result state', () => {
        const { document, searchInput, rows, items, emptySearch, indicator } = createSearchDocument();
        runSearchScript(document);

        const controls = document.querySelector('[data-list-controls]');
        controls?.setAttribute('data-page', '4');
        searchInput.value = ' BETA ';
        document.dispatch('input', searchInput);

        expect(rows[0].hidden).toBe(true);
        expect(rows[1].hidden).toBe(false);
        expect(controls?.getAttribute('data-page')).toBe('1');
        expect(emptySearch.hidden).toBe(true);
        expect(indicator.textContent).toBe('第 1/1 页 · 共1 个条目');

        searchInput.value = 'does-not-exist';
        document.dispatch('input', searchInput);

        expect(rows.every(row => row.hidden)).toBe(true);
        expect(items.hidden).toBe(true);
        expect(emptySearch.hidden).toBe(false);
        expect(indicator.textContent).toBe('第 1/1 页 · 共0 个条目');
    });
});
