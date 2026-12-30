import type { KnownMaintenanceType } from '../maintenanceTypes';

const maintenanceClientHandlerSources = {
    api_maintenance: String.raw`{
        read: (form, values) => {
            const panel = form.querySelector('[data-maintenance-type-fields="api_maintenance"]');
            delete values.apiRanges;
            values.apiRanges = Array.from(panel?.querySelectorAll('[data-field="apiRanges"]:checked') || [])
                .filter(field => !field.disabled).map(field => field.value);
            return values;
        },
        edit: (form, template) => {
            const panel = form.querySelector('[data-maintenance-type-fields="api_maintenance"]');
            panel.querySelector('[data-field="startTime"]').value = toMaintenanceBeijingInput(template.start_at);
            panel.querySelector('[data-field="endTime"]').value = toMaintenanceBeijingInput(template.end_at);
            const ranges = new Set(Array.isArray(template.api_ranges) ? template.api_ranges : []);
            panel.querySelectorAll('[data-field="apiRanges"]').forEach(field => { field.checked = ranges.has(field.value); });
            syncMaintenanceApiSelect(panel.querySelector('[data-multi-select]'));
        },
        reset: form => {
            const panel = form.querySelector('[data-maintenance-type-fields="api_maintenance"]');
            panel.querySelector('[data-field="startTime"]').value = '';
            panel.querySelector('[data-field="endTime"]').value = '';
            panel.querySelectorAll('[data-field="apiRanges"]').forEach(field => { field.checked = false; });
            syncMaintenanceApiSelect(panel.querySelector('[data-multi-select]'));
        },
    }`,
} satisfies Record<KnownMaintenanceType, string>;

const maintenanceClientHandlers = Object.entries(maintenanceClientHandlerSources)
    .map(([type, source]) => `    ${JSON.stringify(type)}: ${source},`).join('\n');

export const ADMIN_WEBVIEW_SCRIPT = String.raw`
/* global acquireVsCodeApi, document, window */
const vscode = acquireVsCodeApi();

window.addEventListener('error', event => {
    console.error('管理员页面脚本错误', event.error || event.message);
});
window.addEventListener('unhandledrejection', event => {
    console.error('管理员页面未处理的 Promise 错误', event.reason);
});

const tabKind = tab => tab === 'images' ? 'images' : tab === 'containers' ? 'containers' : tab === 'volume' ? 'volume' : tab === 'whitelist' ? 'whitelist' : tab === 'waitingQueue' ? 'waitingQueue' : tab === 'maintenance' ? 'maintenance' : tab === 'dataPivot' ? 'dataPivot' : 'adminUsers';
const copyFieldLabels = { serviceId: '服务 ID', image: '镜像名', containerId: '容器 ID' };

const getSavedState = () => {
    const saved = vscode.getState();
    return saved && typeof saved === 'object' ? saved : {};
};

const savedVolumeReturnIntent = getSavedState().volumeReturnIntent;
let volumeReturnIntent = savedVolumeReturnIntent && typeof savedVolumeReturnIntent.serviceId === 'string'
    && typeof savedVolumeReturnIntent.requestId === 'string'
    && typeof savedVolumeReturnIntent.offset === 'number'
    ? { ...savedVolumeReturnIntent }
    : undefined;
let volumeActionRendered = false;
let userScrollVersion = 0;
let volumeReturnScrollVersion = 0;
let updatingAdminPage = false;
const setVolumeReturnIntent = intent => {
    volumeReturnIntent = intent;
    const saved = getSavedState();
    if (intent) vscode.setState({ ...saved, volumeReturnIntent: intent });
    else {
        const next = { ...saved };
        delete next.volumeReturnIntent;
        vscode.setState(next);
    }
};

if (volumeReturnIntent) {
    const activeTab = document.querySelector('.tab-button.active')?.getAttribute('data-tab');
    if (activeTab === 'volume') {
        volumeActionRendered = true;
        volumeReturnIntent.entered = true;
        setVolumeReturnIntent(volumeReturnIntent);
    } else if (activeTab === 'containers' && volumeReturnIntent.entered === true) {
        volumeReturnIntent.returned = true;
        setVolumeReturnIntent(volumeReturnIntent);
    }
}

const finishVolumeReturn = () => {
    const intent = volumeReturnIntent;
    if (updatingAdminPage || !intent || intent.entered !== true || intent.returned !== true) return;
    if (userScrollVersion !== volumeReturnScrollVersion) {
        setVolumeReturnIntent(undefined);
        return;
    }
    const card = Array.from(document.querySelectorAll('[data-resource-items] [data-patch-key]'))
        .find(item => item.getAttribute('data-patch-key') === 'service:' + intent.serviceId);
    if (!card) {
        const record = containerRecords.find(item => item.id === intent.serviceId);
        if (!record || typeof record.html === 'string') {
            setVolumeReturnIntent(undefined);
        }
        return;
    }
    setVolumeReturnIntent(undefined);
    if (typeof intent.offset === 'number' && typeof window.scrollTo === 'function') {
        window.scrollTo(0, Math.max(0, card.getBoundingClientRect().top + window.scrollY - intent.offset));
    }
};

const getFieldStateKey = field => {
    const explicitKey = field.getAttribute('data-persist-key');
    if (explicitKey) return explicitKey;
    const fieldName = field.getAttribute('data-field');
    const form = field.closest('[data-form]');
    const formName = form ? form.getAttribute('data-form') : '';
    return formName && fieldName ? formName + '.' + fieldName : fieldName;
};

const getFocusStateKey = element => {
    if (!element || !element.matches) return '';
    if (element.matches('[data-field]')) {
        const fieldKey = getFieldStateKey(element);
        const radioValue = element.type === 'radio' ? ':' + (element.value || '') : '';
        return fieldKey ? 'field.' + fieldKey + radioValue : '';
    }
    if (element.matches('[data-search-input]')) {
        const panel = element.closest('[data-tab-panel]');
        const controls = panel?.querySelector('[data-list-controls]');
        const kind = controls?.getAttribute('data-list-kind');
        return kind ? 'search.' + kind : 'search';
    }
    if (element.matches('[data-select-trigger]')) {
        const wrapper = element.closest('[data-custom-select]');
        const select = wrapper?.querySelector('select');
        const controls = select?.closest('[data-list-controls]');
        const kind = controls?.getAttribute('data-list-kind');
        let key = select?.getAttribute('data-persist-key');
        if (!key && kind && select?.matches('[data-sort-select]')) key = 'list.' + kind + '.sort';
        if (!key && kind && select?.matches('[data-status-filter]')) key = 'list.' + kind + '.status';
        if (!key && kind && select?.matches('[data-page-size]')) key = 'list.' + kind + '.pageSize';
        return key ? 'select.' + key : '';
    }
    if (element.matches('[data-page-action], [data-sort-toggle]')) {
        const controls = element.closest('[data-list-controls]');
        const kind = controls?.getAttribute('data-list-kind');
        const action = element.getAttribute('data-page-action') || 'sort';
        return kind ? 'control.' + kind + '.' + action : '';
    }
    if (element.matches('[data-action]')) {
        const action = element.getAttribute('data-action') || '';
        const identity = [
            element.getAttribute('data-service-id'),
            element.getAttribute('data-id'),
            element.getAttribute('data-container-action'),
            element.getAttribute('data-full-name'),
            element.getAttribute('data-user-id'),
            element.getAttribute('data-type'),
            element.getAttribute('data-tab'),
            element.getAttribute('data-copy-field'),
        ].join(':');
        return 'action.' + action + ':' + identity;
    }
    return '';
};

const getActiveFocusState = () => {
    const active = document.activeElement;
    const key = getFocusStateKey(active);
    if (!key) return undefined;
    const focus = { key };
    if (typeof active.selectionStart === 'number' && typeof active.selectionEnd === 'number') {
        focus.start = active.selectionStart;
        focus.end = active.selectionEnd;
        if (typeof active.selectionDirection === 'string') focus.direction = active.selectionDirection;
    }
    return focus;
};

const clearFocusState = () => {
    const saved = getSavedState();
    if (!Object.prototype.hasOwnProperty.call(saved, 'focus')) return;
    const next = { ...saved };
    delete next.focus;
    vscode.setState(next);
};

const saveFocusState = () => {
    const focus = getActiveFocusState();
    const saved = getSavedState();
    if (!focus) {
        clearFocusState();
        return;
    }
    vscode.setState({ ...saved, focus });
};

const findFocusableElement = key => Array.from(document.querySelectorAll('[data-field], [data-search-input], [data-select-trigger], [data-page-action], [data-sort-toggle], [data-action]'))
    .find(element => getFocusStateKey(element) === key);

const restoreFocusState = () => {
    const saved = getSavedState();
    if (saved.log && saved.log.open === true || !saved.focus || typeof saved.focus.key !== 'string') return;
    restoreFocusSnapshot(saved.focus);
};

const restoreFocusSnapshot = focus => {
    if (!focus || typeof focus.key !== 'string') return;
    const element = findFocusableElement(focus.key);
    if (!element || typeof element.focus !== 'function') return;
    element.focus();
    if (typeof element.setSelectionRange !== 'function' || typeof focus.start !== 'number' || typeof focus.end !== 'number') return;
    const valueLength = typeof element.value === 'string' ? element.value.length : focus.end;
    const start = Math.min(Math.max(0, focus.start), valueLength);
    const end = Math.min(Math.max(start, focus.end), valueLength);
    try {
        element.setSelectionRange(start, end, focus.direction || 'none');
    } catch {
        // Some input types do not support selection even when the browser exposes the method.
    }
};

const getSavedCollapsibleState = () => {
    const saved = getSavedState();
    return saved.collapsible && typeof saved.collapsible === 'object' ? saved.collapsible : {};
};

const saveCollapsibleState = () => {
    const cards = {};
    document.querySelectorAll('details[data-form]').forEach(card => {
        const key = card.getAttribute('data-form');
        if (key) cards[key] = Boolean(card.open);
    });
    if (!Object.keys(cards).length) return;
    const saved = getSavedState();
    vscode.setState({ ...saved, collapsible: { ...getSavedCollapsibleState(), ...cards } });
};

const restoreCollapsibleState = () => {
    const saved = getSavedCollapsibleState();
    document.querySelectorAll('details[data-form]').forEach(card => {
        const key = card.getAttribute('data-form');
        if (!key || !Object.prototype.hasOwnProperty.call(saved, key) || typeof saved[key] !== 'boolean') return;
        card.open = saved[key];
    });
};

const saveFormState = (changedField, markEdited = true) => {
    const saved = getSavedState();
    const previousFields = saved.fields && typeof saved.fields === 'object' ? saved.fields : {};
    const fields = { ...previousFields };
    const editedFields = saved.editedFields && typeof saved.editedFields === 'object' ? { ...saved.editedFields } : {};
    const changedKey = changedField ? getFieldStateKey(changedField) : '';
    if (changedKey && markEdited && changedField.getAttribute('data-default-value') !== null) editedFields[changedKey] = true;
    const fieldsToSave = changedField ? [changedField] : document.querySelectorAll('[data-field]');
    fieldsToSave.forEach(field => {
        const key = getFieldStateKey(field);
        if (!key) return;
        if (field.getAttribute('data-default-value') !== null && editedFields[key] !== true) {
            delete fields[key];
            return;
        }
        if (field.type === 'radio') {
            if (field.checked) fields[key] = field.value;
            return;
        }
        fields[key] = field.type === 'checkbox' ? Boolean(field.checked) : field.value;
    });
    const focus = getActiveFocusState();
    const next = { ...saved, fields, editedFields };
    if (focus) {
        next.focus = focus;
    } else {
        delete next.focus;
    }
    vscode.setState(next);
};

const ensureSelectValue = (field, value) => {
    if (!field.matches || !field.matches('select') || !field.options || typeof value !== 'string' || !value || typeof field.appendChild !== 'function') return;
    if (Array.from(field.options).some(option => option.value === value)) return;
    const option = document.createElement('option');
    option.value = value;
    option.textContent = value;
    option.selected = true;
    field.appendChild(option);
};

const restoreFormState = (root = document) => {
    const saved = getSavedState();
    const fields = saved.fields && typeof saved.fields === 'object' ? saved.fields : {};
    const editedFields = saved.editedFields && typeof saved.editedFields === 'object' ? { ...saved.editedFields } : {};
    const nextFields = { ...fields };
    let stateChanged = false;
    root.querySelectorAll('[data-field]').forEach(field => {
        const key = getFieldStateKey(field);
        if (!key) return;
        const hasSavedValue = Object.prototype.hasOwnProperty.call(fields, key);
        const value = fields[key];
        if (field.getAttribute('data-default-value') !== null) {
            const hasEditMarker = Object.prototype.hasOwnProperty.call(editedFields, key);
            const isLegacyEdit = hasSavedValue && !hasEditMarker && (typeof value === 'string' || typeof value === 'number') && String(value) !== '';
            const isEdited = editedFields[key] === true || isLegacyEdit;
            if (isEdited && hasSavedValue && (typeof value === 'string' || typeof value === 'number')) {
                ensureSelectValue(field, String(value));
                field.value = String(value);
                if (isLegacyEdit) {
                    editedFields[key] = true;
                    stateChanged = true;
                }
            } else {
                field.value = field.getAttribute('data-default-value') || '';
                if (hasSavedValue) {
                    delete nextFields[key];
                    stateChanged = true;
                }
            }
            return;
        }
        if (!hasSavedValue) return;
        if (field.type === 'radio') {
            field.checked = value === field.value;
        } else if (field.type === 'checkbox') {
            field.checked = value === true;
        } else if (typeof value === 'string' || typeof value === 'number') {
            const stringValue = String(value);
            ensureSelectValue(field, stringValue);
            field.value = stringValue;
        }
    });
    if (stateChanged) vscode.setState({ ...saved, fields: nextFields, editedFields });
};

const getSavedLogState = () => {
    const saved = getSavedState();
    return saved.log && typeof saved.log === 'object' ? saved.log : {};
};

const saveLogState = patch => {
    const saved = getSavedState();
    vscode.setState({ ...saved, log: { ...getSavedLogState(), ...patch } });
};

const updateLogModal = (serviceId, content) => {
    const modal = document.querySelector('[data-log-modal]');
    const title = document.querySelector('[data-log-title]');
    const logContent = document.querySelector('[data-log-content]');
    const refresh = document.querySelector('[data-log-refresh]');
    if (title) title.textContent = serviceId || '未选择服务';
    if (logContent) logContent.textContent = content;
    if (refresh) refresh.setAttribute('data-service-id', serviceId);
    if (modal) modal.hidden = false;
};

const openContainerLog = serviceId => {
    if (!serviceId) return;
    updateLogModal(serviceId, '正在加载日志...');
    saveLogState({ open: true, serviceId });
    post('setLogOpen', { open: true });
};

const restoreLogState = () => {
    const saved = getSavedLogState();
    if (saved.open !== true || typeof saved.serviceId !== 'string' || !saved.serviceId) return;
    openContainerLog(saved.serviceId);
    post('getContainerLog', { serviceId: saved.serviceId });
};

const getListContext = () => {
    const panel = document.querySelector('[data-tab-panel]');
    if (!panel) return {};
    return {
        panel,
        list: panel.querySelector('[data-resource-list]'),
        items: panel.querySelector('[data-resource-items]'),
        controls: panel.querySelector('[data-list-controls]'),
        searchInput: panel.querySelector('[data-search-input]'),
    };
};

let containerRecords = [];
let containerDataLoaded = false;
let containerDataRevision = 0;
let pendingContainerCards;
let failedContainerCardKey = '';
let nextContainerCardRequestId = 0;
let containerSortCache;
let listSearchComposing = false;
const renderedContainerCards = new WeakMap();
const readContainerRecords = () => {
    const source = document.querySelector('[data-container-data]');
    pendingContainerCards = undefined;
    if (!source) {
        containerRecords = [];
        containerDataLoaded = false;
        return;
    }
    containerDataLoaded = true;
    containerDataRevision += 1;
    failedContainerCardKey = '';
    try {
        const parsed = JSON.parse(source.textContent || '[]');
        if (Array.isArray(parsed)) containerRecords = parsed.filter(item => item && typeof item.id === 'string');
        const htmlById = new Map(containerRecords.map(record => ['service:' + record.id, record.html]));
        document.querySelector('[data-resource-items]')?.querySelectorAll('[data-patch-key]').forEach(card => {
            const html = htmlById.get(card.getAttribute('data-patch-key'));
            if (typeof html === 'string') renderedContainerCards.set(card, html);
        });
    } catch {
        containerRecords = [];
    }
};

const createContainerCard = record => {
    if (typeof record.html !== 'string') return undefined;
    const template = document.createElement('template');
    template.innerHTML = record.html;
    return template.content?.firstElementChild;
};

const requestContainerCards = (ids, viewKey) => {
    if (!ids.length || pendingContainerCards || failedContainerCardKey === containerDataRevision + ':' + viewKey) return;
    const requestId = String(++nextContainerCardRequestId);
    const requestedIds = ids.slice(0, 50);
    pendingContainerCards = { requestId, viewKey, revision: containerDataRevision, ids: requestedIds };
    vscode.postMessage({ command: 'containerCards', ids: requestedIds, requestId });
};

const getSortedContainerRecords = (sortKey, direction) => {
    if (containerSortCache?.revision === containerDataRevision && containerSortCache.key === sortKey && containerSortCache.direction === direction) {
        return containerSortCache.rows;
    }
    const rows = [...containerRecords].sort((a, b) => {
        const result = String(a[sortKey] ?? '').localeCompare(String(b[sortKey] ?? ''), undefined, { numeric: true, sensitivity: 'base' });
        return direction === 'desc' ? -result : result;
    });
    containerSortCache = { revision: containerDataRevision, key: sortKey, direction, rows };
    return rows;
};

const getSavedListState = kind => {
    const saved = getSavedState();
    if (saved.lists && saved.lists[kind]) return saved.lists[kind];
    if (saved.listKind === kind) return saved;
    return {};
};

const saveListState = () => {
    const { controls, searchInput } = getListContext();
    if (!controls) return;
    const kind = controls.getAttribute('data-list-kind');
    const sortSelect = controls.querySelector('[data-sort-select]');
    const statusSelect = controls.querySelector('[data-status-filter]');
    const typeFilterSelect = controls.querySelector('[data-type-filter]');
    const giteeFilterSelect = controls.querySelector('[data-gitee-filter]');
    const pageSizeSelect = controls.querySelector('[data-page-size]');
    const saved = getSavedState();
    const lists = { ...(saved.lists || {}) };
    lists[kind] = {
        search: searchInput ? searchInput.value : '',
        sortKey: sortSelect ? sortSelect.value : '',
        sortDirection: controls.getAttribute('data-sort-direction') || 'asc',
        statusFilter: statusSelect ? statusSelect.value : 'all',
        typeFilter: typeFilterSelect ? typeFilterSelect.value : 'all',
        giteeFilter: giteeFilterSelect ? giteeFilterSelect.value : 'all',
        pageSize: pageSizeSelect ? pageSizeSelect.value : '20',
        page: controls.getAttribute('data-page') || '1',
    };
    vscode.setState({
        ...saved,
        lists,
        listKind: controls.getAttribute('data-list-kind'),
    });
};

const restoreListState = () => {
    const { controls, searchInput } = getListContext();
    if (!controls) return;
    const kind = controls.getAttribute('data-list-kind');
    const saved = getSavedListState(kind);
    const sortSelect = controls.querySelector('[data-sort-select]');
    const statusSelect = controls.querySelector('[data-status-filter]');
    const typeFilterSelect = controls.querySelector('[data-type-filter]');
    const giteeFilterSelect = controls.querySelector('[data-gitee-filter]');
    const pageSizeSelect = controls.querySelector('[data-page-size]');
    if (searchInput && typeof saved.search === 'string') searchInput.value = saved.search;
    if (sortSelect && typeof saved.sortKey === 'string' && Array.from(sortSelect.options).some(option => option.value === saved.sortKey)) sortSelect.value = saved.sortKey;
    if (statusSelect && typeof saved.statusFilter === 'string' && Array.from(statusSelect.options).some(option => option.value === saved.statusFilter)) statusSelect.value = saved.statusFilter;
    if (typeFilterSelect && typeof saved.typeFilter === 'string') {
        const options = Array.from(typeFilterSelect.options);
        const storedType = saved.typeFilter;
        const migratedType = kind === 'maintenance' && storedType !== 'all' ? 'type:' + storedType : storedType;
        if (options.some(option => option.value === storedType)) typeFilterSelect.value = storedType;
        else if (options.some(option => option.value === migratedType)) typeFilterSelect.value = migratedType;
    }
    if (giteeFilterSelect && typeof saved.giteeFilter === 'string' && Array.from(giteeFilterSelect.options).some(option => option.value === saved.giteeFilter)) giteeFilterSelect.value = saved.giteeFilter;
    if (pageSizeSelect && typeof saved.pageSize === 'string' && Array.from(pageSizeSelect.options).some(option => option.value === saved.pageSize)) pageSizeSelect.value = saved.pageSize;
    const defaultDirection = controls.getAttribute('data-default-sort-direction') === 'desc' ? 'desc' : 'asc';
    const sortDirection = saved.sortDirection === 'asc' || saved.sortDirection === 'desc'
        ? saved.sortDirection
        : defaultDirection;
    controls.setAttribute('data-sort-direction', sortDirection);
    if (typeof saved.page === 'string') controls.setAttribute('data-page', saved.page);
    updateSortToggle(controls, sortDirection);
};

let nextRequestId = 0;
const post = (command, payload = {}, track = false) => {
    if (!command) return;
    saveFormState();
    saveCollapsibleState();
    const requestId = track ? String(++nextRequestId) : undefined;
    if (typeof vscode.postMessage === 'function') {
        vscode.postMessage({ command, ...payload, ...(requestId ? { requestId } : {}) });
    }
    return requestId;
};

const getNodeKey = node => {
    if (!node || node.nodeType !== 1 || typeof node.getAttribute !== 'function') return '';
    const pivotSeries = node.getAttribute('data-pivot-series');
    if (pivotSeries !== null) return 'pivot-series:' + pivotSeries;
    const pivotSelection = node.getAttribute('data-pivot-selection');
    if (pivotSelection !== null) return 'pivot-selection:' + pivotSelection;
    const patchKey = node.getAttribute('data-patch-key');
    if (patchKey) return 'patch:' + patchKey;
    const formKey = node.getAttribute('data-form');
    if (formKey) return 'form:' + formKey;
    const persistKey = node.getAttribute('data-persist-key');
    if (persistKey) {
        const type = (node.getAttribute('type') || '').toLowerCase();
        return 'persist:' + persistKey + (type === 'radio' ? ':' + (node.getAttribute('value') || '') : '');
    }
    const action = node.getAttribute('data-action');
    if (action) {
        return 'action:' + action + ':' + [
            node.getAttribute('data-service-id'),
            node.getAttribute('data-id'),
            node.getAttribute('data-container-action'),
            node.getAttribute('data-full-name'),
            node.getAttribute('data-user-id'),
            node.getAttribute('data-type'),
            node.getAttribute('data-tab'),
            node.getAttribute('data-copy-field'),
        ].join(':');
    }
    if (node.id) return 'id:' + node.id;
    return '';
};

const nodeName = node => String(node?.nodeName || node?.tagName || '').toLowerCase();

const isCompatibleNode = (current, next) => current && next
    && current.nodeType === next.nodeType
    && (current.nodeType !== 1 || nodeName(current) === nodeName(next));

const isFormControl = node => {
    const tag = nodeName(node);
    return tag === 'input' || tag === 'select' || tag === 'textarea';
};

const captureNodeState = node => {
    const state = {};
    if (isFormControl(node) && 'value' in node) state.value = node.value;
    if (nodeName(node) === 'input' && 'checked' in node) state.checked = node.checked;
    if (nodeName(node) === 'details' && 'open' in node) state.open = node.open;
    if (typeof node.scrollTop === 'number') state.scrollTop = node.scrollTop;
    if (typeof node.scrollLeft === 'number') state.scrollLeft = node.scrollLeft;
    return state;
};

const restoreNodeState = (node, state) => {
    if (!state) return;
    if (Object.prototype.hasOwnProperty.call(state, 'value') && isFormControl(node)) node.value = state.value;
    if (Object.prototype.hasOwnProperty.call(state, 'checked') && nodeName(node) === 'input') node.checked = state.checked;
    if (Object.prototype.hasOwnProperty.call(state, 'open') && nodeName(node) === 'details') node.open = state.open;
    if (typeof state.scrollTop === 'number') node.scrollTop = state.scrollTop;
    if (typeof state.scrollLeft === 'number') node.scrollLeft = state.scrollLeft;
};

const shouldPreserveAttribute = (current, name, keepLoading) => {
    const tag = nodeName(current);
    if (name === 'value' && isFormControl(current)) return true;
    if (name === 'checked' && tag === 'input') return true;
    if (name === 'selected' && tag === 'option') return true;
    if (name === 'open' && tag === 'details') return true;
    if (keepLoading && (name === 'disabled' || name === 'aria-busy')) return true;
    if (keepLoading && (name === 'data-refresh-disabled' || name === 'data-request-id')) return true;
    if (name === 'hidden' && current.matches?.('[data-log-modal]') && getSavedLogState().open === true) return true;
    return false;
};

const patchAttributes = (current, next) => {
    const keepLoading = current.classList?.contains('is-loading');
    const nextAttributes = Array.from(next.attributes || []);
    const nextNames = new Set(nextAttributes.map(attribute => attribute.name));
    if (keepLoading && current.matches?.('[data-action]')) {
        current.setAttribute('data-refresh-disabled', next.hasAttribute('disabled') ? 'true' : 'false');
    }
    Array.from(current.attributes || []).forEach(attribute => {
        if (!nextNames.has(attribute.name) && !shouldPreserveAttribute(current, attribute.name, keepLoading)) {
            current.removeAttribute(attribute.name);
        }
    });
    nextAttributes.forEach(attribute => {
        if (shouldPreserveAttribute(current, attribute.name, keepLoading)) return;
        let value = attribute.value;
        if (attribute.name === 'class' && keepLoading && !value.split(/\s+/).includes('is-loading')) {
            value += ' is-loading';
        }
        if (current.getAttribute(attribute.name) !== value) current.setAttribute(attribute.name, value);
    });
};

const insertNode = (parent, node, before) => {
    if (typeof parent.insertBefore === 'function') {
        parent.insertBefore(node, before || null);
    } else {
        parent.appendChild(node);
    }
};

const morphChildren = (current, next) => {
    const oldChildren = Array.from(current.childNodes || []);
    const used = new Set();
    const nextChildren = Array.from(next.childNodes || []);
    nextChildren.forEach((nextChild, index) => {
        const key = getNodeKey(nextChild);
        const candidate = oldChildren.find(child => {
            if (used.has(child) || !isCompatibleNode(child, nextChild)) return false;
            if (key) return getNodeKey(child) === key;
            return !getNodeKey(child);
        });
        if (!candidate) {
            const created = nextChild.cloneNode(true);
            insertNode(current, created, current.childNodes[index]);
            used.add(created);
            return;
        }
        used.add(candidate);
        const before = current.childNodes[index];
        if (before !== candidate) insertNode(current, candidate, before);
        morphNode(candidate, nextChild);
    });
    oldChildren.forEach(child => {
        if (!used.has(child) && child.parentNode === current) current.removeChild(child);
    });
};

const morphNode = (current, next) => {
    if (!isCompatibleNode(current, next)) {
        const replacement = next.cloneNode(true);
        current.parentNode?.replaceChild(replacement, current);
        return replacement;
    }
    if (current.matches?.('[data-pivot-chart]')) {
        if (current.getAttribute('data-pivot-chart') === next.getAttribute('data-pivot-chart')) return current;
        const replacement = next.cloneNode(true);
        current.parentNode?.replaceChild(replacement, current);
        return replacement;
    }
    if (current.matches?.('[data-log-modal]') && getSavedLogState().open === true
        || current.matches?.('[data-custom-select].open')) {
        return current;
    }
    if (current.nodeType !== 1) {
        if (current.nodeValue !== next.nodeValue) current.nodeValue = next.nodeValue;
        return current;
    }
    const state = captureNodeState(current);
    patchAttributes(current, next);
    morphChildren(current, next);
    restoreNodeState(current, state);
    return current;
};

const capturePageState = () => {
    const scrollingElement = document.scrollingElement;
    const hasFocus = typeof document.hasFocus !== 'function' || document.hasFocus();
    return {
        focus: hasFocus ? getActiveFocusState() : undefined,
        scrollLeft: scrollingElement && typeof scrollingElement.scrollLeft === 'number' ? scrollingElement.scrollLeft : window.scrollX,
        scrollTop: scrollingElement && typeof scrollingElement.scrollTop === 'number' ? scrollingElement.scrollTop : window.scrollY,
    };
};

const restorePageState = state => {
    if (state?.focus) restoreFocusSnapshot(state.focus);
    if (typeof state?.scrollLeft !== 'number' || typeof state?.scrollTop !== 'number') return;
    if (typeof window.scrollTo === 'function') window.scrollTo(state.scrollLeft, state.scrollTop);
};

const syncMaintenanceFormMode = () => {
    const form = document.querySelector('[data-form="maintenanceRule"]');
    if (!form) return;
    const editing = Boolean(form.querySelector('[data-field="id"]')?.value);
    const title = document.querySelector('[data-maintenance-form-title]');
    const submit = form.querySelector('[data-action="saveMaintenance"]');
    const cancel = form.querySelector('[data-action="cancelMaintenanceEdit"]');
    const type = form.querySelector('[data-field="type"]');
    if (type) {
        type.disabled = editing;
        const trigger = type.closest('[data-custom-select]')?.querySelector('[data-select-trigger]');
        if (trigger) trigger.disabled = editing;
    }
    syncMaintenanceTypeFields(form);
    if (title) title.textContent = editing ? '编辑维护规则' : '创建维护规则';
    if (submit) submit.textContent = editing ? '保存修改' : '创建规则';
    if (cancel) cancel.hidden = !editing;
};

const maintenanceTypeHandlers = {
${maintenanceClientHandlers}
};

const getMaintenanceTypeHandler = type => Object.prototype.hasOwnProperty.call(maintenanceTypeHandlers, type)
    ? maintenanceTypeHandlers[type]
    : undefined;

const syncMaintenanceTypeFields = form => {
    if (!form) return;
    const selectedType = form.querySelector('[data-field="type"]')?.value;
    form.querySelectorAll('[data-maintenance-type-fields]').forEach(container => {
        const active = container.getAttribute('data-maintenance-type-fields') === selectedType;
        container.hidden = !active;
        container.querySelectorAll('[data-field]').forEach(field => { field.disabled = !active; });
    });
};

const parseAdminContent = html => {
    if (typeof html !== 'string' || !html.trim()) return undefined;
    const template = document.createElement('template');
    template.innerHTML = html;
    return template.content?.firstElementChild;
};

const applyAdminUpdate = html => {
    const nextRoot = parseAdminContent(html);
    const currentRoot = document.body?.firstElementChild;
    if (!nextRoot || !currentRoot) return;
    const pageState = capturePageState();
    morphNode(currentRoot, nextRoot);
    restoreFormState();
    syncMaintenanceFormMode();
    restoreCollapsibleState();
    updateGiteeMode();
    updateAutomationTaskFields();
    updateDefaultImageSelection();
    restoreListState();
    restoreDataPivotSelection();
    syncCustomSelects();
    readContainerRecords();
    updatingAdminPage = true;
    applyListView();
    setupVolumeFrame();
    restorePageState(pageState);
    updatingAdminPage = false;
    const activeTab = document.querySelector('.tab-button.active')?.getAttribute('data-tab');
    if (volumeReturnIntent && activeTab === 'volume') volumeActionRendered = true;
    if (volumeReturnIntent?.entered === true && activeTab === 'containers') {
        volumeReturnIntent.returned = true;
        setVolumeReturnIntent(volumeReturnIntent);
        finishVolumeReturn();
    }
};

let volumeFrameTimer;
const markVolumeFrameReady = () => {
    if (volumeFrameTimer !== undefined && typeof window.clearTimeout === 'function') {
        window.clearTimeout(volumeFrameTimer);
        volumeFrameTimer = undefined;
    }
    const loading = document.querySelector('[data-volume-frame-loading]');
    if (loading) loading.hidden = true;
};

const showVolumeFrameError = () => {
    if (volumeFrameTimer !== undefined && typeof window.clearTimeout === 'function') {
        window.clearTimeout(volumeFrameTimer);
        volumeFrameTimer = undefined;
    }
    const loading = document.querySelector('[data-volume-frame-loading]');
    const error = document.querySelector('[data-volume-frame-error]');
    if (loading) loading.hidden = true;
    if (error) error.hidden = false;
    post('volumeFrameError');
};

const setupVolumeFrame = () => {
    const frame = document.querySelector('[data-volume-frame]');
    if (!frame || typeof frame.addEventListener !== 'function' || frame.getAttribute('data-frame-listeners') === 'true') return;
    frame.setAttribute('data-frame-listeners', 'true');
    frame.addEventListener('load', () => {
        if (frame.getAttribute('data-volume-frame-mode') !== 'bridge') {
            markVolumeFrameReady();
        }
    });
    frame.addEventListener('error', showVolumeFrameError);
    if (typeof window.setTimeout === 'function') {
        volumeFrameTimer = window.setTimeout(showVolumeFrameError, 15_000);
    }
};

const readForm = root => {
    const values = {};
    if (!root) return values;
    const maintenanceForm = root.matches?.('[data-form="maintenanceRule"]');
    const selectedMaintenanceType = maintenanceForm ? root.querySelector('[data-field="type"]')?.value : undefined;
    const activeMaintenancePanel = maintenanceForm
        ? Array.from(root.querySelectorAll('[data-maintenance-type-fields]'))
            .find(panel => panel.getAttribute('data-maintenance-type-fields') === selectedMaintenanceType)
        : null;
    root.querySelectorAll('[data-field]').forEach(field => {
        const name = field.getAttribute('data-field');
        if (!name) return;
        const maintenancePanel = maintenanceForm ? field.closest('[data-maintenance-type-fields]') : null;
        if (maintenancePanel && maintenancePanel !== activeMaintenancePanel) return;
        if (field.disabled && !(maintenanceForm && name === 'type' && !maintenancePanel)) return;
        if (field.type === 'radio' && !field.checked) return;
        values[name] = field.type === 'checkbox' ? field.checked : name === 'enabled' ? field.value === 'true' : field.value;
    });
    if (root.matches?.('[data-form="createContainer"]')) {
        const saved = getSavedState();
        values.imageOverride = saved.editedFields?.['create.image'] === true;
    }
    if (maintenanceForm) {
        if (typeof values.scope === 'string') values.scope = Number(values.scope);
        const handler = getMaintenanceTypeHandler(selectedMaintenanceType);
        if (handler) return handler.read(root, values);
    }
    return values;
};

const toMaintenanceBeijingInput = value => {
    if (typeof value !== 'string') return '';
    const timestamp = Date.parse(value);
    return Number.isFinite(timestamp) ? new Date(timestamp + 8 * 60 * 60 * 1000).toISOString().slice(0, 16) : '';
};

const readButtonData = button => {
    const values = {};
    if (button.dataset.serviceId) values.serviceId = button.dataset.serviceId;
    if (button.dataset.containerAction) values.action = button.dataset.containerAction;
    if (button.dataset.fullName) values.fullName = button.dataset.fullName;
    if (button.dataset.userId) values.userId = button.dataset.userId;
    if (button.dataset.id) values.id = Number(button.dataset.id);
    if (button.dataset.type) values.type = button.dataset.type;
    if (button.dataset.tab) values.tab = button.dataset.tab;
    if (button.dataset.copyField) values.copyField = button.dataset.copyField;
    if (button.dataset.orphanContainerIds) values.orphanContainerIds = button.dataset.orphanContainerIds;
    return values;
};

const startLoading = button => {
    if (button.disabled || button.classList.contains('is-loading')) return false;
    button.disabled = true;
    button.classList.add('is-loading');
    button.setAttribute('aria-busy', 'true');
    return true;
};

const getDataPivotSelection = () => {
    const saved = getSavedState();
    return saved.dataPivotSelection && typeof saved.dataPivotSelection === 'object' ? saved.dataPivotSelection : {};
};

const saveDataPivotSelection = selection => {
    const saved = getSavedState();
    vscode.setState({ ...saved, dataPivotSelection: selection });
};

const readDataPivotSelection = includeSeries => {
    const saved = getDataPivotSelection();
    const selection = { ...saved, selectedSeries: Array.isArray(saved.selectedSeries) ? saved.selectedSeries : null };
    const fields = Array.from(document.querySelectorAll('[data-pivot-selection]'));
    fields.forEach(field => {
        selection[field.getAttribute('data-pivot-selection')] = field.value;
    });
    const seriesFields = Array.from(document.querySelectorAll('[data-pivot-series]'));
    const selected = seriesFields
        .filter(field => field.checked)
        .map(field => field.getAttribute('data-pivot-series'));
    if (includeSeries && seriesFields.length) selection.selectedSeries = selected;
    return selection;
};

const restoreDataPivotSelection = () => {
    const saved = getDataPivotSelection();
    document.querySelectorAll('[data-pivot-selection]').forEach(field => {
        const key = field.getAttribute('data-pivot-selection');
        if (typeof saved[key] === 'string') field.value = saved[key];
    });
    if (Array.isArray(saved.selectedSeries)) {
        const selected = new Set(saved.selectedSeries);
        document.querySelectorAll('[data-pivot-series]').forEach(field => {
            field.checked = selected.has(field.getAttribute('data-pivot-series'));
        });
    }
};

const sendDataPivotSelection = includeSeries => {
    const selection = readDataPivotSelection(includeSeries);
    saveDataPivotSelection(selection);
    post('dataPivotOptions', { selection });
};

const pivotChartCache = new WeakMap();
const clearPivotChartHover = chart => {
    chart.classList.remove('has-active-series');
    chart.querySelectorAll('[data-series-key]').forEach(group => group.classList.remove('is-active'));
    chart.querySelector('[data-chart-hover-point]')?.setAttribute('visibility', 'hidden');
    const cached = pivotChartCache.get(chart);
    if (cached) cached.activeKey = undefined;
};
const updatePivotChartHover = event => {
    const overlay = event.target;
    if (!overlay || !overlay.matches || !overlay.matches('[data-pivot-chart-overlay]')) return;
    const chart = overlay.closest('[data-pivot-chart]');
    if (!chart) return;
    const raw = chart.getAttribute('data-pivot-chart');
    let cached = pivotChartCache.get(chart);
    if (!cached || cached.raw !== raw) {
        try {
            cached = { raw, data: JSON.parse(raw), activeKey: undefined };
            pivotChartCache.set(chart, cached);
        } catch {
            clearPivotChartHover(chart);
            return;
        }
    }
    const data = cached.data;
    const buckets = data.buckets;
    const nearest = Number(overlay.getAttribute('data-pivot-hit-index'));
    const active = data.series.find(series => series.key === overlay.getAttribute('data-pivot-hit-series'));
    if (!buckets.length || !active || !Number.isInteger(nearest) || nearest < 0 || nearest >= buckets.length) {
        clearPivotChartHover(chart);
        return;
    }
    const first = buckets[0].timestamp;
    const last = buckets[buckets.length - 1].timestamp;
    const xAt = index => first === last ? data.left + data.plotWidth / 2
        : data.left + (buckets[index].timestamp - first) / (last - first) * data.plotWidth;
    let activeGroup;
    if (cached.activeKey !== active.key) {
        chart.querySelectorAll('[data-series-key]').forEach(group => {
            const selected = group.getAttribute('data-series-key') === active.key;
            group.classList.toggle('is-active', selected);
            if (selected) activeGroup = group;
        });
        cached.activeKey = active.key;
    } else {
        activeGroup = Array.from(chart.querySelectorAll('[data-series-key]')).find(group => group.getAttribute('data-series-key') === active.key);
    }
    chart.classList.add('has-active-series');
    const point = chart.querySelector('[data-chart-hover-point]');
    const max = active.axis === 'users' ? data.userMax : data.recordMax;
    if (point) {
        point.setAttribute('cx', String(xAt(nearest)));
        point.setAttribute('cy', String(data.top + data.plotHeight - active.values[nearest] / max * data.plotHeight));
        point.setAttribute('stroke', activeGroup?.getAttribute('stroke') || 'currentColor');
        point.setAttribute('visibility', 'visible');
    }
};

const validateRenewSettingsForm = form => {
    const fields = ['renew_time', 'renew_max'].map(name => form?.querySelector('[data-field="' + name + '"]'));
    const invalidIndex = fields.findIndex(field => !field || !String(field.value).trim()
        || !Number.isSafeInteger(Number(field.value)) || Number(field.value) <= 0);
    const error = form?.querySelector('[data-renew-settings-validation]');
    fields.forEach((field, index) => {
        if (!field) return;
        if (index === invalidIndex) field.setAttribute('aria-invalid', 'true');
        else field.removeAttribute('aria-invalid');
    });
    if (invalidIndex !== -1) {
        if (error) {
            error.textContent = '自动续期时长和最大自动续期次数必须是正整数。';
            error.hidden = false;
        }
        fields[invalidIndex]?.focus?.();
        return false;
    }
    if (error) {
        error.textContent = '';
        error.hidden = true;
    }
    return true;
};

const compareRows = (left, right, sortKey, direction) => {
    const leftValue = left.getAttribute('data-sort-' + sortKey) || '';
    const rightValue = right.getAttribute('data-sort-' + sortKey) || '';
    let result;
    if (sortKey === 'size' || sortKey === 'id') {
        result = Number(leftValue) - Number(rightValue);
    } else {
        result = leftValue.localeCompare(rightValue, undefined, { numeric: true, sensitivity: 'base' });
    }
    return direction === 'desc' ? -result : result;
};

const normalizeSearch = value => String(value || '').trim().toLocaleLowerCase().replace(/\s+/g, ' ');

const getSearchTokens = value => normalizeSearch(value).split(' ').filter(Boolean);

const matchesSearch = (row, tokens) => {
    if (!tokens.length) return true;
    const searchText = normalizeSearch(row.getAttribute('data-search-text') || '');
    return tokens.every(token => searchText.includes(token));
};

const updateSortToggle = (controls, direction) => {
    if (!controls) return;
    const sortToggle = controls.querySelector('[data-sort-toggle]');
    if (!sortToggle) return;
    const arrow = sortToggle.querySelector('[data-sort-arrow]');
    const label = sortToggle.querySelector('[data-sort-label]');
    if (arrow) arrow.textContent = direction === 'desc' ? '↓' : '↑';
    if (label) label.textContent = direction === 'desc' ? '降序' : '升序';
};

const syncCustomSelect = select => {
    const wrapper = select?.closest ? select.closest('[data-custom-select]') : null;
    if (!wrapper) return;
    const selectedOption = Array.from(select.options).find(option => option.value === select.value) || select.options[0];
    const menu = wrapper.querySelector('[data-select-menu]');
    if (menu && select.value && !Array.from(menu.querySelectorAll('[data-select-option]')).some(option => option.getAttribute('data-select-value') === select.value)) {
        const option = document.createElement('button');
        option.setAttribute('class', 'select-option');
        option.setAttribute('type', 'button');
        option.setAttribute('role', 'option');
        option.setAttribute('data-select-option', '');
        option.setAttribute('data-select-value', select.value);
        option.setAttribute('aria-selected', 'true');
        option.textContent = selectedOption?.textContent || select.value;
        menu.appendChild(option);
    }
    const label = wrapper.querySelector('[data-select-label]');
    if (label && selectedOption) label.textContent = selectedOption.textContent || select.value;
    wrapper.querySelectorAll('[data-select-option]').forEach(option => {
        const selected = option.getAttribute('data-select-value') === select.value;
        if (selected) option.classList.add('selected');
        else option.classList.remove('selected');
        option.setAttribute('aria-selected', selected ? 'true' : 'false');
    });
};

const syncCustomSelects = () => {
    document.querySelectorAll('[data-custom-select] select').forEach(syncCustomSelect);
    document.querySelectorAll('[data-multi-select]').forEach(syncMaintenanceApiSelect);
};

const syncMaintenanceApiSelect = wrapper => {
    const fields = Array.from(wrapper.querySelectorAll('[data-field="apiRanges"]'));
    const selected = fields.filter(field => field.checked);
    const label = wrapper.querySelector('[data-select-label]');
    const options = Array.from(wrapper.querySelectorAll('[data-multi-select-option]'));
    options.forEach(option => {
        const checked = selected.some(field => field.value === option.getAttribute('data-select-value'));
        option.setAttribute('aria-checked', checked ? 'true' : 'false');
        option.classList.toggle('selected', checked);
    });
    if (label) label.textContent = selected.map(field => options.find(option => option.getAttribute('data-select-value') === field.value)?.textContent?.trim()).filter(Boolean).join('、') || '请选择待维护的 API';
};

const filterSelectOptions = wrapper => {
    if (!wrapper) return;
    const input = wrapper.querySelector('[data-select-search]');
    const query = input ? input.value.trim().toLowerCase() : '';
    let matchCount = 0;
    wrapper.querySelectorAll('[data-select-option]').forEach(option => {
        const text = option.getAttribute('data-select-search-text') || option.textContent || '';
        const matches = !query || text.toLowerCase().includes(query);
        option.hidden = !matches;
        if (matches) matchCount += 1;
    });
    const empty = wrapper.querySelector('[data-select-search-empty]');
    if (empty) empty.hidden = matchCount > 0;
};

const resetSelectSearch = wrapper => {
    const input = wrapper?.querySelector('[data-select-search]');
    if (!input) return;
    input.value = '';
    filterSelectOptions(wrapper);
};

const closeCustomSelects = except => {
    let closed = false;
    document.querySelectorAll('[data-custom-select].open').forEach(wrapper => {
        if (wrapper === except) return;
        wrapper.classList.remove('open');
        wrapper.querySelector('[data-select-trigger]')?.setAttribute('aria-expanded', 'false');
        resetSelectSearch(wrapper);
        closed = true;
    });
    if (closed) post('setSelectOpen', { open: false });
};

const applyListView = () => {
    const { list, items, controls, searchInput } = getListContext();
    if (!list || !items || !controls || listSearchComposing) return;

    if (controls.getAttribute('data-list-kind') === 'waitingQueue') {
        const rows = Array.from(items.querySelectorAll('.searchable'));
        const tokens = getSearchTokens(searchInput ? searchInput.value : '');
        let hasMatch = false;
        rows.forEach(row => {
            row.hidden = !matchesSearch(row, tokens);
            if (!row.hidden) hasMatch = true;
        });
        items.hidden = rows.length > 0 && !hasMatch;
        const emptyData = list.querySelector('[data-empty-data]');
        if (emptyData) emptyData.hidden = rows.length !== 0;
        const emptySearch = list.querySelector('[data-empty-search]');
        if (emptySearch) emptySearch.hidden = rows.length === 0 || hasMatch;
        return;
    }

    const isContainerList = controls.getAttribute('data-list-kind') === 'containers';
    if (isContainerList && containerDataLoaded) {
        const rows = containerRecords;
        controls.hidden = rows.length === 0;
        const totalCount = list.closest('[data-tab-panel]')?.querySelector('.section-heading .count-badge');
        if (totalCount) totalCount.textContent = rows.length + ' 个';
        const searchTokens = getSearchTokens(searchInput ? searchInput.value : '');
        const sortSelect = controls.querySelector('[data-sort-select]');
        const sortKey = sortSelect ? sortSelect.value : controls.getAttribute('data-default-sort');
        const direction = controls.getAttribute('data-sort-direction') || controls.getAttribute('data-default-sort-direction') || 'asc';
        const statusFilter = controls.querySelector('[data-status-filter]')?.value || 'all';
        const typeFilter = controls.querySelector('[data-type-filter]')?.value || 'all';
        const giteeFilter = controls.querySelector('[data-gitee-filter]')?.value || 'all';
        const pageSizeSelect = controls.querySelector('[data-page-size]');
        const pageSize = Math.max(1, Number(pageSizeSelect?.value) || 20);
        const matching = getSortedContainerRecords(sortKey, direction).filter(row => {
            const text = normalizeSearch(row.searchText);
            return searchTokens.every(token => text.includes(token)) && (statusFilter === 'all' || row.status === statusFilter) && (typeFilter === 'all' || row.type === typeFilter) && (giteeFilter === 'all' || row.giteeUsed === (giteeFilter === 'used'));
        });
        const pageCount = Math.max(1, Math.ceil(matching.length / pageSize));
        if (volumeReturnIntent?.entered === true && volumeReturnIntent.returned === true) {
            const targetIndex = matching.findIndex(record => record.id === volumeReturnIntent.serviceId);
            if (targetIndex < 0) {
                setVolumeReturnIntent(undefined);
            } else {
                controls.setAttribute('data-page', String(Math.floor(targetIndex / pageSize) + 1));
            }
        }
        const page = Math.min(Math.max(1, Number(controls.getAttribute('data-page') || '1')), pageCount);
        controls.setAttribute('data-page', String(page));
        const visible = matching.slice((page - 1) * pageSize, page * pageSize);
        const viewKey = JSON.stringify({ ids: visible.map(record => record.id), page, pageSize, searchTokens, statusFilter, typeFilter, giteeFilter, sortKey, direction });
        const missing = visible.filter(record => typeof record.html !== 'string').map(record => record.id);
        if (volumeReturnIntent?.returned === true) {
            const targetIndex = missing.indexOf(volumeReturnIntent.serviceId);
            if (targetIndex > 0) missing.unshift(missing.splice(targetIndex, 1)[0]);
        }
        requestContainerCards(missing, viewKey);
        saveFormState();
        const existing = new Map(Array.from(items.children || []).map(card => [card.getAttribute('data-patch-key'), card]));
        const cards = visible.map(record => {
            const key = 'service:' + record.id;
            const current = existing.get(key);
            if (current && (typeof record.html !== 'string' || renderedContainerCards.get(current) === record.html)) return current;
            const next = createContainerCard(record);
            if (current && next) {
                const pageState = current.contains?.(document.activeElement) ? capturePageState() : undefined;
                const card = morphNode(current, next);
                renderedContainerCards.set(card, record.html);
                if (pageState) restorePageState(pageState);
                return card;
            }
            if (next) {
                renderedContainerCards.set(next, record.html);
                restoreFormState(next);
            }
            return next;
        }).filter(Boolean);
        cards.forEach((card, index) => {
            if (items.children[index] !== card) items.insertBefore(card, items.children[index] || null);
        });
        Array.from(items.children || []).forEach(card => { if (!cards.includes(card)) items.removeChild(card); });
        finishVolumeReturn();
        items.hidden = matching.length === 0;
        const emptyData = list.querySelector('[data-empty-data]');
        if (emptyData) emptyData.hidden = rows.length !== 0;
        const emptySearch = list.querySelector('[data-empty-search]');
        if (emptySearch) emptySearch.hidden = rows.length === 0 || matching.length !== 0;
        const indicator = controls.querySelector('[data-page-indicator]');
        if (indicator) indicator.textContent = '第 ' + page + '/' + pageCount + ' 页 · 共' + matching.length + ' 个条目';
        const previous = controls.querySelector('[data-page-action="previous"]');
        const next = controls.querySelector('[data-page-action="next"]');
        if (previous) previous.disabled = page <= 1;
        if (next) next.disabled = page >= pageCount;
        return;
    }
    const rows = Array.from(items.querySelectorAll('.searchable'));
    controls.hidden = rows.length === 0;
    const searchTokens = getSearchTokens(searchInput ? searchInput.value : '');
    const sortSelect = controls.querySelector('[data-sort-select]');
    const sortKey = sortSelect ? sortSelect.value : controls.getAttribute('data-default-sort');
    const direction = controls.getAttribute('data-sort-direction') || controls.getAttribute('data-default-sort-direction') || 'asc';
    const statusSelect = controls.querySelector('[data-status-filter]');
    const statusFilter = statusSelect ? statusSelect.value : 'all';
    const typeFilterSelect = controls.querySelector('[data-type-filter]');
    const typeFilter = typeFilterSelect ? typeFilterSelect.value : 'all';
    const pageSizeSelect = controls.querySelector('[data-page-size]');
    const requestedPageSize = pageSizeSelect ? Number(pageSizeSelect.value) : 20;
    const pageSize = Number.isInteger(requestedPageSize) && requestedPageSize > 0 ? requestedPageSize : 20;
    const requestedPage = Number(controls.getAttribute('data-page') || '1');
    let page = Number.isInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1;
    const sortedRows = [...rows];
    if (sortKey) sortedRows.sort((left, right) => compareRows(left, right, sortKey, direction));
    const matchingRows = sortedRows.filter(item => {
        const matchesSearchResult = matchesSearch(item, searchTokens);
        const matchesStatus = statusFilter === 'all' || item.getAttribute('data-filter-status') === statusFilter;
        const matchesType = typeFilter === 'all' || item.getAttribute('data-filter-type') === typeFilter;
        return matchesSearchResult && matchesStatus && matchesType;
    });
    const pageCount = Math.max(1, Math.ceil(matchingRows.length / pageSize));
    page = Math.min(Math.max(1, page), pageCount);
    controls.setAttribute('data-page', String(page));
    const visibleRows = new Set(matchingRows.slice((page - 1) * pageSize, page * pageSize));
    sortedRows.forEach((row, index) => {
        if (items.children?.[index] !== row) insertNode(items, row, items.children?.[index]);
        row.hidden = !visibleRows.has(row);
    });
    items.hidden = rows.length > 0 && matchingRows.length === 0;
    const emptyData = list.querySelector('[data-empty-data]');
    if (emptyData) emptyData.hidden = rows.length !== 0;
    const emptySearch = list.querySelector('[data-empty-search]');
    if (emptySearch) emptySearch.hidden = rows.length === 0 || matchingRows.length !== 0;
    const indicator = controls.querySelector('[data-page-indicator]');
    if (indicator) indicator.textContent = '第 ' + page + '/' + pageCount + ' 页 · 共' + matchingRows.length + ' 个条目';
    const previous = controls.querySelector('[data-page-action="previous"]');
    const next = controls.querySelector('[data-page-action="next"]');
    if (previous) previous.disabled = page <= 1;
    if (next) next.disabled = page >= pageCount;
};

const updateGiteeMode = () => {
    const selected = document.querySelector('[data-field="giteeMode"]:checked')?.value || 'none';
    document.querySelectorAll('[data-gitee-mode-panel]').forEach(panel => {
        const active = panel.getAttribute('data-gitee-mode-panel') === selected;
        if (active) {
            panel.classList.remove('inactive');
        } else {
            panel.classList.add('inactive');
        }
        panel.querySelectorAll('[data-field]').forEach(field => { field.disabled = !active; });
    });
    const canSetGiteeOptions = selected === 'full' || selected === 'parts';
    const isReplace = selected === 'replace';
    const submitLabel = document.querySelector('[data-create-submit-label]');
    if (submitLabel) submitLabel.textContent = selected === 'replace' ? '替换服务' : '创建容器';
    document.querySelectorAll('[data-gitee-dependent]').forEach(field => { field.disabled = !canSetGiteeOptions; });
    const skipGit = document.querySelector('[data-field="skip_git"]');
    const skipGitControl = document.querySelector('.skip-git-check');
    const skipGitHint = document.querySelector('[data-skip-git-replace-hint]');
    if (skipGit) {
        skipGit.disabled = isReplace;
        if (isReplace) {
            skipGit.checked = false;
            saveFormState(skipGit, false);
        }
    }
    skipGitControl?.classList.toggle('disabled', isReplace);
    if (skipGitHint) skipGitHint.hidden = !isReplace;
    const branchRow = document.querySelector('.branch-row');
    if (branchRow) {
        if (canSetGiteeOptions) branchRow.classList.remove('gitee-options-disabled');
        else branchRow.classList.add('gitee-options-disabled');
    }
};

const getSelectedContainerType = () => document.querySelector('[data-field="type"]')?.value || 'testagent_cloud';

const getDefaultImageData = imageField => {
    const parse = value => {
        try {
            const parsed = JSON.parse(value || '{}');
            return parsed && typeof parsed === 'object' ? parsed : {};
        } catch {
            return {};
        }
    };
    const defaults = parse(imageField?.getAttribute('data-default-images'));
    const listedDefaultRefs = parse(imageField?.getAttribute('data-listed-default-images'));
    const selectedType = getSelectedContainerType();
    const defaultType = selectedType === 'testagent_cloud_chrome' ? 'testagent_cloud' : selectedType;
    const fallbackRef = imageField?.getAttribute('data-default-image-fallback') || '';
    const defaultRef = typeof defaults[defaultType] === 'string' ? defaults[defaultType] : '';
    return {
        selectedType,
        defaultRef,
        selectionRef: defaultRef || fallbackRef,
        fallbackRef,
        listedDefaultRefs: Array.isArray(listedDefaultRefs) ? listedDefaultRefs : [],
    };
};

const setImageOverrideState = isOverride => {
    const saved = getSavedState();
    const fields = { ...(saved.fields || {}) };
    const editedFields = { ...(saved.editedFields || {}) };
    const imageField = document.querySelector('[data-field="image"]');
    const key = 'create.image';
    if (isOverride && imageField?.value) {
        editedFields[key] = true;
        fields[key] = imageField.value;
    } else {
        delete editedFields[key];
        delete fields[key];
    }
    vscode.setState({ ...saved, fields, editedFields });
};

const updateDefaultImageSelection = () => {
    const imageField = document.querySelector('[data-field="image"]');
    const hint = document.querySelector('[data-default-image-hint]');
    if (!imageField) return;
    const { selectedType, defaultRef, selectionRef, fallbackRef, listedDefaultRefs } = getDefaultImageData(imageField);
    const typeLabels = {
        testagent_cloud: '默认镜像',
        testagent_cloud_chrome: '浏览器执行镜像',
        autotest_cloud: '自动化跑批镜像',
    };
    const saved = getSavedState();
    const editedFields = saved.editedFields && typeof saved.editedFields === 'object' ? saved.editedFields : {};
    let hasOverride = editedFields['create.image'] === true;
    if (hasOverride && imageField.value === selectionRef) {
        setImageOverrideState(false);
        hasOverride = false;
    }
    if (!hasOverride) {
        imageField.setAttribute('data-default-value', selectionRef);
        imageField.value = selectionRef;
        saveFormState(imageField, false);
    }
    if (hint) {
        hint.textContent = '';
        if (!defaultRef) {
            hint.textContent = fallbackRef
                ? (typeLabels[selectedType] || selectedType) + '尚未配置默认镜像'
                : (typeLabels[selectedType] || selectedType) + '尚未配置默认镜像'
        } else if (!listedDefaultRefs.includes(defaultRef)) {
            hint.textContent = '当前类型默认镜像未出现在镜像列表中：' + defaultRef + '。可手动选择其他镜像。';
        }
    }
    syncCustomSelect(imageField);
};

const updateImageOverrideFromSelection = () => {
    const imageField = document.querySelector('[data-field="image"]');
    if (!imageField) return;
    const { selectionRef } = getDefaultImageData(imageField);
    setImageOverrideState(Boolean(imageField.value) && imageField.value !== selectionRef);
    updateDefaultImageSelection();
};

const updateTaskTypeDescription = () => {
    const input = document.querySelector('[data-field="task_type"]');
    const description = document.querySelector('[data-task-type-description]');
    if (!input || !description) return;
    if (input.disabled || input.value.trim() === '') {
        description.textContent = '';
        description.hidden = true;
        input.setCustomValidity('');
        return;
    }
    if (!/^-?\d+$/.test(input.value.trim()) || !Number.isSafeInteger(Number(input.value))) {
        description.textContent = 'Task Type 必须是整数';
        description.hidden = false;
        input.setCustomValidity('Task Type 必须是整数');
        return;
    }
    let mappings = {};
    try {
        mappings = JSON.parse(input.getAttribute('data-task-type-descriptions') || '{}');
    } catch {
        mappings = {};
    }
    description.textContent = mappings[input.value] || '未知 Task Type';
    description.hidden = false;
    input.setCustomValidity('');
};

const updateAutomationTaskFields = () => {
    const enabled = getSelectedContainerType() === 'autotest_cloud';
    const row = document.querySelector('[data-task-fields-row]');
    if (!row) return;
    row.classList.toggle('task-fields-disabled', !enabled);
    row.querySelectorAll('[data-field]').forEach(field => { field.disabled = !enabled; });
    updateTaskTypeDescription();
};

document.addEventListener('click', event => {
    const clickedTab = event.target?.closest?.('[data-action="tab"]');
    if (clickedTab) {
        const tab = clickedTab.getAttribute('data-tab');
    }
    if (volumeReturnIntent?.returned === true && (!clickedTab || clickedTab.getAttribute('data-tab') !== 'containers')) {
        setVolumeReturnIntent(undefined);
    }
    const target = event.target;
    const option = target && target.closest ? target.closest('[data-select-option]') : null;
    if (option) {
        if (option.disabled) return;
        const wrapper = option.closest('[data-custom-select]');
        if (wrapper?.matches('[data-multi-select]')) {
            const field = Array.from(wrapper.querySelectorAll('[data-field="apiRanges"]')).find(candidate => candidate.value === option.getAttribute('data-select-value'));
            if (field) {
                field.checked = !field.checked;
                field.dispatchEvent(new Event('change', { bubbles: true }));
                syncMaintenanceApiSelect(wrapper);
            }
            return;
        }
        const select = wrapper?.querySelector('select');
        if (select?.disabled) return;
        if (select) {
            select.value = option.getAttribute('data-select-value') || '';
            select.dispatchEvent(new Event('change', { bubbles: true }));
        }
        closeCustomSelects();
        return;
    }
    if (target && target.closest && target.closest('[data-select-search]')) return;
    const trigger = target && target.closest ? target.closest('[data-select-trigger]') : null;
    if (trigger) {
        const wrapper = trigger.closest('[data-custom-select]');
        if (trigger.disabled || wrapper?.querySelector('select')?.disabled) return;
        const open = !wrapper?.classList.contains('open');
        closeCustomSelects(open ? wrapper : null);
        if (wrapper && open) {
            resetSelectSearch(wrapper);
            wrapper.classList.add('open');
            trigger.setAttribute('aria-expanded', 'true');
            post('setSelectOpen', { open: true });
            wrapper.querySelector('[data-select-search]')?.focus();
        }
        return;
    }
    closeCustomSelects();
    const pageButton = target && target.closest ? target.closest('[data-page-action]') : null;
    if (pageButton) {
        const controls = pageButton.closest('[data-list-controls]');
        const page = Number(controls?.getAttribute('data-page') || '1');
        controls?.setAttribute('data-page', String(pageButton.getAttribute('data-page-action') === 'next' ? page + 1 : page - 1));
        saveListState();
        applyListView();
        return;
    }
    const sortToggle = target && target.closest ? target.closest('[data-sort-toggle]') : null;
    if (sortToggle) {
        const controls = sortToggle.closest('[data-list-controls]');
        const nextDirection = controls?.getAttribute('data-sort-direction') === 'desc' ? 'asc' : 'desc';
        controls?.setAttribute('data-sort-direction', nextDirection);
        updateSortToggle(controls, nextDirection);
        saveListState();
        applyListView();
        return;
    }
    const button = target && target.closest ? target.closest('[data-action]') : null;
    if (!button) return;

    const action = button.getAttribute('data-action');
    if (!action) return;
    if (action === 'closeContainerLog') {
        const modal = document.querySelector('[data-log-modal]');
        if (modal) modal.hidden = true;
        saveLogState({ open: false });
        post('setLogOpen', { open: false });
        return;
    }
    if (action === 'tab') {
        const tab = button.getAttribute('data-tab');
        if (volumeReturnIntent?.entered === true && button.getAttribute('data-tab') === 'containers') {
            volumeReturnIntent.returned = true;
            setVolumeReturnIntent(volumeReturnIntent);
        }
        saveListState();
        const saved = getSavedState();
        vscode.setState({ ...saved, listKind: tabKind(button.getAttribute('data-tab')) });
        const pivotSelection = getDataPivotSelection();
        const hasSelection = typeof pivotSelection.rangeStart === 'string' && typeof pivotSelection.rangeEnd === 'string'
            && typeof pivotSelection.interval === 'string' && (pivotSelection.selectedSeries === null || Array.isArray(pivotSelection.selectedSeries));
        post('selectTab', { tab, ...(tab === 'dataPivot' && hasSelection ? { dataPivotSelection: pivotSelection } : {}) });
        return;
    }

    if (action === 'editMaintenance') {
        const form = document.querySelector('[data-form="maintenanceRule"]');
        if (!form) return;
        let template;
        try {
            template = JSON.parse(button.getAttribute('data-maintenance-template') || '{}');
        } catch {
            return;
        }
        const maintenanceType = button.getAttribute('data-maintenance-type') || '';
        const handler = getMaintenanceTypeHandler(maintenanceType);
        if (!handler) return;
        form.querySelector('[data-field="id"]').value = button.getAttribute('data-id') || '';
        form.querySelector('[data-field="type"]').value = maintenanceType;
        syncMaintenanceFormMode();
        handler.edit(form, template);
        form.querySelector('[data-field="scope"]').value = button.getAttribute('data-maintenance-scope') || '0';
        form.querySelector('[data-field="enabled"]').value = button.getAttribute('data-maintenance-enabled') === 'true' ? 'true' : 'false';
        syncCustomSelect(form.querySelector('[data-field="scope"]'));
        form.querySelector('[data-field="announcement"]').value = button.getAttribute('data-maintenance-announcement') || '';
        const title = document.querySelector('[data-maintenance-form-title]');
        const submit = form.querySelector('[data-action="saveMaintenance"]');
        const cancel = form.querySelector('[data-action="cancelMaintenanceEdit"]');
        if (title) title.textContent = '编辑维护规则';
        if (submit) submit.textContent = '保存修改';
        if (cancel) cancel.hidden = false;
        form.closest('details').open = true;
        saveFormState();
        saveCollapsibleState();
        form.querySelector('[data-maintenance-type-fields="' + maintenanceType + '"] [data-field]')?.focus();
        return;
    }
    if (action === 'cancelMaintenanceEdit') {
        const form = document.querySelector('[data-form="maintenanceRule"]');
        if (!form) return;
        const previousType = form.querySelector('[data-field="type"]').value;
        getMaintenanceTypeHandler(previousType)?.reset(form);
        form.querySelector('[data-field="id"]').value = '';
        syncMaintenanceFormMode();
        const typeField = form.querySelector('[data-field="type"]');
        typeField.value = typeField.options?.[0]?.value || typeField.value;
        typeField.dispatchEvent(new Event('change', { bubbles: true }));
        getMaintenanceTypeHandler(typeField.value)?.reset(form);
        form.querySelector('[data-field="scope"]').value = '0';
        form.querySelector('[data-field="enabled"]').value = 'true';
        syncCustomSelect(form.querySelector('[data-field="scope"]'));
        form.querySelector('[data-field="announcement"]').value = '';
        const title = document.querySelector('[data-maintenance-form-title]');
        const submit = form.querySelector('[data-action="saveMaintenance"]');
        if (title) title.textContent = '创建维护规则';
        if (submit) submit.textContent = '创建规则';
        button.hidden = true;
        saveFormState();
        return;
    }

    const form = button.closest('[data-form]') || button.closest('.resource-row');
    if (action === 'setRenewSettings' && !validateRenewSettingsForm(form)) return;
    if (!startLoading(button)) return;
    if (action === 'copyContainerValue') {
        const copyLabel = copyFieldLabels[button.dataset.copyField];
        button.classList.remove('copy-complete');
        if (copyLabel) {
            button.setAttribute('aria-label', '复制' + copyLabel);
            button.setAttribute('title', '复制' + copyLabel);
        }
    }
    if (action === 'getContainerLog') {
        openContainerLog(button.getAttribute('data-service-id') || '');
    }
    let requestId;
    if (action === 'saveMaintenance') {
        const maintenanceForm = document.querySelector('[data-form="maintenanceRule"]');
        const values = readForm(maintenanceForm);
        const id = Number(values.id);
        delete values.id;
        requestId = post(id ? 'updateMaintenance' : 'createMaintenance', { ...values, ...(id ? { id } : {}) }, true);
        if (requestId) button.setAttribute('data-request-id', requestId);
        return;
    }
    if (action === 'batchAddWhitelistUsers') {
        requestId = post(action, {}, true);
    } else if (action === 'openContainerVolume') {
        const card = button.closest('[data-patch-key]');
        saveFormState();
        saveCollapsibleState();
        requestId = String(++nextRequestId);
        setVolumeReturnIntent(card ? {
            serviceId: button.getAttribute('data-service-id') || '',
            offset: card.getBoundingClientRect().top,
            requestId,
            entered: false,
            returned: false,
        } : undefined);
        volumeActionRendered = false;
        volumeReturnScrollVersion = userScrollVersion;
        if (typeof vscode.postMessage === 'function') {
            vscode.postMessage({ command: action, ...readForm(form), ...readButtonData(button), requestId });
        }
    } else {
        requestId = post(action, { ...readForm(form), ...readButtonData(button) }, true);
    }
    if (requestId) button.setAttribute('data-request-id', requestId);
});

document.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    const wrapper = document.querySelector('[data-custom-select].open');
    if (!wrapper) return;
    closeCustomSelects();
    wrapper.querySelector('[data-select-trigger]')?.focus();
    event.preventDefault?.();
});

document.addEventListener('input', event => {
    if (volumeReturnIntent?.returned === true) {
        setVolumeReturnIntent(undefined);
    }
    const target = event.target;
    if (target && target.matches && target.matches('[data-field]')) {
        saveFormState(target);
        if (target.matches('[data-field="task_type"]')) updateTaskTypeDescription();
    }
    const selectSearch = target && target.matches && target.matches('[data-select-search]') ? target : null;
    if (selectSearch) {
        filterSelectOptions(selectSearch.closest('[data-custom-select]'));
        return;
    }
    const input = target && target.matches && target.matches('[data-search-input]') ? target : null;
    if (input) {
        if (event.isComposing) {
            listSearchComposing = true;
            return;
        }
        const { controls } = getListContext();
        controls?.setAttribute('data-page', '1');
        applyListView();
        saveListState();
        saveFocusState();
    }
});

document.addEventListener('compositionstart', event => {
    if (event.target?.matches?.('[data-search-input]')) listSearchComposing = true;
});

document.addEventListener('compositionend', event => {
    const input = event.target;
    if (!input?.matches?.('[data-search-input]')) return;
    listSearchComposing = false;
    const { controls } = getListContext();
    controls?.setAttribute('data-page', '1');
    applyListView();
    saveListState();
});

document.addEventListener('change', event => {
    const select = event.target;
    if (select && select.matches && (select.matches('[data-pivot-selection]') || select.matches('[data-pivot-series]'))) {
        sendDataPivotSelection(select.matches('[data-pivot-series]'));
        return;
    }
    if (select && select.matches && select.matches('[data-field]')) saveFormState(select);
    if (select && select.matches && select.matches('.native-select')) syncCustomSelect(select);
    if (select && select.matches && select.matches('[data-field="type"]')) {
        const maintenanceForm = select.closest('[data-form="maintenanceRule"]');
        if (maintenanceForm) syncMaintenanceTypeFields(maintenanceForm);
        updateAutomationTaskFields();
        updateDefaultImageSelection();
    }
    if (select && select.matches && select.matches('[data-field="image"]')) updateImageOverrideFromSelection();
    if (select && select.matches && select.matches('[data-sort-select], [data-status-filter], [data-type-filter], [data-gitee-filter], [data-page-size]')) {
        if (select.closest('[data-list-controls]')?.getAttribute('data-list-kind') === 'containers') {
        }
        setVolumeReturnIntent(undefined);
        const controls = select.closest('[data-list-controls]');
        controls?.setAttribute('data-page', '1');
        saveListState();
        applyListView();
        return;
    }
    if (select && select.matches && select.matches('[data-field="giteeMode"]')) updateGiteeMode();
});

document.addEventListener('focusin', saveFocusState);
document.addEventListener('focusout', event => {
    clearFocusState();
    const wrapper = event.target?.closest?.('[data-multi-select]');
    if (wrapper && !wrapper.contains(event.relatedTarget)) closeCustomSelects();
});
document.addEventListener('pointermove', updatePivotChartHover);
document.addEventListener('pointerout', event => {
    const target = event.target;
    if (!target || !target.matches || !target.matches('[data-pivot-chart-overlay]')) return;
    const chart = target.closest('[data-pivot-chart]');
    if (event.relatedTarget?.matches?.('[data-pivot-chart-overlay]') && event.relatedTarget.closest('[data-pivot-chart]') === chart) return;
    if (chart) clearPivotChartHover(chart);
});
document.addEventListener('select', saveFocusState);
document.addEventListener('keyup', saveFocusState);
document.addEventListener('mouseup', saveFocusState);
window.addEventListener('blur', () => {
    closeCustomSelects();
    clearFocusState();
});
document.addEventListener('toggle', event => {
    const target = event.target;
    if (target && target.matches && target.matches('details[data-form]')) saveCollapsibleState();
}, true);

window.addEventListener('message', event => {
    const message = event.data;
    if (!message || typeof message !== 'object') return;
    if (message.command === 'adminUpdate') {
        applyAdminUpdate(message.html);
    } else if (message.command === 'whitelistImportRunning') {
        const button = document.querySelector('[data-action="batchAddWhitelistUsers"]');
        if (button && startLoading(button) && typeof message.requestId === 'string') {
            button.setAttribute('data-request-id', message.requestId);
        }
    } else if (message.command === 'containersPatch' && Array.isArray(message.upsert) && Array.isArray(message.removed) && Array.isArray(message.order)) {
        const records = new Map(containerRecords.map(record => [record.id, record]));
        message.removed.forEach(id => records.delete(id));
        message.upsert.forEach(record => {
            if (record && typeof record.id === 'string') records.set(record.id, record);
        });
        containerRecords = message.order.map(id => records.get(id)).filter(Boolean);
        containerDataRevision += 1;
        failedContainerCardKey = '';
        containerDataLoaded = true;
        applyListView();
    } else if (message.command === 'containerCards' && typeof message.requestId === 'string' && Array.isArray(message.records)) {
        if (!pendingContainerCards || pendingContainerCards.requestId !== message.requestId) {
            return;
        }
        const pending = pendingContainerCards;
        pendingContainerCards = undefined;
        const current = getListContext();
        const keyParts = (() => {
            if (!current.controls) return '';
            const page = Number(current.controls.getAttribute('data-page') || '1');
            const pageSize = Number(current.controls.querySelector('[data-page-size]')?.value || '20');
            const sortKey = current.controls.querySelector('[data-sort-select]')?.value || current.controls.getAttribute('data-default-sort');
            const direction = current.controls.getAttribute('data-sort-direction') || current.controls.getAttribute('data-default-sort-direction') || 'asc';
            const statusFilter = current.controls.querySelector('[data-status-filter]')?.value || 'all';
            const typeFilter = current.controls.querySelector('[data-type-filter]')?.value || 'all';
            const giteeFilter = current.controls.querySelector('[data-gitee-filter]')?.value || 'all';
            const searchTokens = getSearchTokens(current.searchInput?.value || '');
            const matching = getSortedContainerRecords(sortKey, direction).filter(record => searchTokens.every(token => normalizeSearch(record.searchText).includes(token))
                && (statusFilter === 'all' || record.status === statusFilter) && (typeFilter === 'all' || record.type === typeFilter)
                && (giteeFilter === 'all' || record.giteeUsed === (giteeFilter === 'used')));
            const count = Math.max(1, Math.ceil(matching.length / pageSize));
            const safePage = Math.min(Math.max(1, page), count);
            const ids = matching.slice((safePage - 1) * pageSize, safePage * pageSize).map(record => record.id);
            return JSON.stringify({ ids, page: safePage, pageSize, searchTokens, statusFilter, typeFilter, giteeFilter, sortKey, direction });
        })();
        if (pending.revision !== containerDataRevision || pending.viewKey !== keyParts) {
            applyListView();
            return;
        }
        const byId = new Map(containerRecords.map(record => [record.id, record]));
        message.records.forEach(record => {
            if (!record || typeof record.id !== 'string' || typeof record.html !== 'string') return;
            const metadata = byId.get(record.id);
            if (metadata) metadata.html = record.html;
        });
        if (pending.viewKey && message.records.length === 0) failedContainerCardKey = containerDataRevision + ':' + pending.viewKey;
        else if (pending.viewKey && pending.ids.some(id => {
            const record = byId.get(id);
            return !record || typeof record.html !== 'string';
        })) failedContainerCardKey = containerDataRevision + ':' + pending.viewKey;
        if (volumeReturnIntent?.returned === true && pending.ids.includes(volumeReturnIntent.serviceId)) {
            const target = byId.get(volumeReturnIntent.serviceId);
            if (!target || typeof target.html !== 'string') {
                setVolumeReturnIntent(undefined);
            }
        }
        applyListView();
    } else if (message.command === 'adminChromeUpdate') {
        const nextRoot = parseAdminContent(message.html);
        const currentRoot = document.body?.firstElementChild;
        if (!nextRoot || !currentRoot) return;
        const available = ['[data-patch-key="page-header"]', '.service-stats', '.people-stats', '[data-patch-key="default-images"]', '[data-patch-key="limit-card"]', '[data-patch-key="renew-settings-card"]', '[data-form="createContainer"]'];
        const selectors = Array.isArray(message.selectors) ? available.filter(selector => message.selectors.includes(selector)) : available;
        const changesForm = selectors.some(selector => selector === '[data-form="createContainer"]' || selector === '[data-patch-key="limit-card"]' || selector === '[data-patch-key="renew-settings-card"]');
        const pageState = changesForm ? capturePageState() : undefined;
        selectors.forEach(selector => {
            const current = currentRoot.querySelector(selector);
            const next = nextRoot.querySelector(selector);
            if (current && next) morphNode(current, next);
        });
        if (changesForm) {
            restoreFormState();
        }
        if (selectors.includes('[data-form="createContainer"]')) {
            restoreCollapsibleState();
            updateGiteeMode();
            updateAutomationTaskFields();
            updateDefaultImageSelection();
            syncCustomSelects();
        }
        if (pageState) restorePageState(pageState);
    } else if (message.command === 'containersData' && Array.isArray(message.containers)) {
        const encoded = JSON.stringify(message.containers);
        const source = document.querySelector('[data-container-data]');
        if (source) source.textContent = encoded;
        containerRecords = message.containers.filter(item => item && typeof item.id === 'string');
        containerDataRevision += 1;
        failedContainerCardKey = '';
        containerDataLoaded = true;
        applyListView();
    } else return;
});
const cancelVolumeReturnOnScroll = () => {
    if (volumeReturnIntent?.returned === true) {
        userScrollVersion += 1;
        setVolumeReturnIntent(undefined);
    }
};
window.addEventListener('wheel', cancelVolumeReturnOnScroll, { passive: true });
window.addEventListener('touchstart', cancelVolumeReturnOnScroll, { passive: true });
window.addEventListener('keydown', event => {
    if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) cancelVolumeReturnOnScroll();
});

window.addEventListener('message', event => {
    const message = event.data;
    if (!message || typeof message !== 'object' || message.command !== 'filebrowserBridgeReady') return;
    const frame = document.querySelector('[data-volume-frame]');
    if (frame && event.source === frame.contentWindow) markVolumeFrameReady();
});

window.addEventListener('message', event => {
    const message = event.data;
    if (!message || typeof message !== 'object') return;
    if (message.command !== 'operationComplete') return;

    if (message.action === 'setWhitelistUserLimit' && typeof message.userId === 'string'
        && typeof message.containerLimit === 'number' && Number.isInteger(message.containerLimit) && message.containerLimit >= 0) {
        const persistKey = 'whitelist.limit.' + message.userId + '.container_limit';
        const saved = getSavedState();
        const fields = { ...(saved.fields && typeof saved.fields === 'object' ? saved.fields : {}) };
        const editedFields = { ...(saved.editedFields && typeof saved.editedFields === 'object' ? saved.editedFields : {}) };
        delete fields[persistKey];
        delete editedFields[persistKey];
        vscode.setState({ ...saved, fields, editedFields });
        const input = Array.from(document.querySelectorAll('[data-whitelist-user-id]'))
            .find(field => field.getAttribute('data-whitelist-user-id') === message.userId);
        if (input) {
            input.value = String(message.containerLimit);
            input.setAttribute('data-default-value', String(message.containerLimit));
        }
    }

    const matchesVolumeIntent = message.action === 'openContainerVolume' && volumeReturnIntent?.requestId === message.requestId;
    if (matchesVolumeIntent) {
        if (message.succeeded !== true || !volumeActionRendered) {
            setVolumeReturnIntent(undefined);
        } else {
            volumeReturnIntent.entered = true;
            setVolumeReturnIntent(volumeReturnIntent);
        }
    }

    document.querySelectorAll('[data-action]').forEach(button => {
        if (!button.classList.contains('is-loading')) return;
        if (typeof message.action === 'string' && button.getAttribute('data-action') !== message.action) return;
        if (typeof message.requestId === 'string' && button.getAttribute('data-request-id') !== message.requestId) return;
        button.classList.remove('is-loading');
        button.removeAttribute('aria-busy');
        button.removeAttribute('data-request-id');
        const refreshedDisabled = button.getAttribute('data-refresh-disabled');
        button.removeAttribute('data-refresh-disabled');
        if (refreshedDisabled === 'true') {
            button.disabled = true;
            button.setAttribute('disabled', '');
        } else {
            button.disabled = false;
            button.removeAttribute('disabled');
        }
    });
});

window.addEventListener('message', event => {
    const message = event.data;
    if (!message || typeof message !== 'object' || message.command !== 'containerValueCopied') return;
    const copyLabel = copyFieldLabels[message.copyField];
    if (!copyLabel || typeof message.serviceId !== 'string') return;
    document.querySelectorAll('[data-action="copyContainerValue"]').forEach(button => {
        if (button.dataset.serviceId !== message.serviceId || button.dataset.copyField !== message.copyField) return;
        button.setAttribute('aria-label', '已复制' + copyLabel);
        button.setAttribute('title', '已复制' + copyLabel);
        button.classList.add('copy-complete');
    });
});

window.addEventListener('message', event => {
    const message = event.data;
    if (!message || typeof message !== 'object' || message.command !== 'imageFileSelected') return;
    const filename = typeof message.filename === 'string' && message.filename ? message.filename : '未选择镜像文件';
    const selectedFile = document.querySelector('[data-selected-file]');
    if (selectedFile) selectedFile.textContent = filename;
});

window.addEventListener('message', event => {
    const message = event.data;
    if (!message || typeof message !== 'object' || message.command !== 'containerLog') return;
    const serviceId = typeof message.serviceId === 'string' ? message.serviceId : '';
    const savedLog = getSavedLogState();
    if (savedLog.open !== true || savedLog.serviceId !== serviceId) return;
    const logText = typeof message.log === 'string' && message.log ? message.log : '暂无日志';
    updateLogModal(serviceId, logText);
    saveLogState({ open: true, serviceId });
});

restoreFormState();
syncMaintenanceFormMode();
restoreCollapsibleState();
updateGiteeMode();
updateAutomationTaskFields();
updateDefaultImageSelection();
restoreListState();
readContainerRecords();
restoreDataPivotSelection();
syncCustomSelects();
applyListView();
restoreLogState();
restoreFocusState();
setupVolumeFrame();
post('ready');
`;
