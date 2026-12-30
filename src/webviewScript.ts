export const WEBVIEW_SCRIPT = String.raw`
/* global acquireVsCodeApi, document, window */
const vscode = acquireVsCodeApi();
let nextRequestId = 0;
const confirmationTimers = new WeakMap();
const readViewState = () => {
    try {
        const state = typeof vscode.getState === 'function' ? vscode.getState() : undefined;
        return state && typeof state === 'object' ? state : {};
    } catch {
        return {};
    }
};
const getConfirmationKey = actionButton => String(actionButton.getAttribute('data-action')) + ':' + (actionButton.getAttribute('data-service-id') || '');
const readConfirmations = () => {
    const state = readViewState();
    return state.sidebarConfirmations && typeof state.sidebarConfirmations === 'object'
        ? state.sidebarConfirmations
        : {};
};
const writeConfirmation = (key, expiresAt) => {
    if (typeof vscode.setState !== 'function') return;
    const state = readViewState();
    const sidebarConfirmations = { ...readConfirmations(), [key]: expiresAt };
    vscode.setState({ ...state, sidebarConfirmations });
};
const clearConfirmation = (key, expectedExpiresAt) => {
    if (typeof vscode.setState !== 'function') return;
    const state = readViewState();
    const sidebarConfirmations = { ...readConfirmations() };
    if (expectedExpiresAt !== undefined && sidebarConfirmations[key] !== expectedExpiresAt) return;
    delete sidebarConfirmations[key];
    vscode.setState({ ...state, sidebarConfirmations });
};
const searchPanel = typeof document.querySelector === 'function' ? document.querySelector('[data-search-panel]') : undefined;
const searchInput = typeof document.querySelector === 'function' ? document.querySelector('[data-search-input]') : undefined;
const sidebarPage = typeof document.querySelector === 'function'
    ? document.querySelector('[data-sidebar-page]')?.getAttribute('data-sidebar-page') || 'services'
    : 'services';
const noServicesState = typeof document.querySelector === 'function' ? document.querySelector('[data-empty-state]') : undefined;
const noServicesText = typeof document.querySelector === 'function' ? document.querySelector('[data-empty-state] [data-empty-text]') : undefined;
const noSearchResultsState = typeof document.querySelector === 'function' ? document.querySelector('[data-search-empty]') : undefined;
const searchOpenButton = typeof document.querySelector === 'function' ? document.querySelector('[data-search-action="open"]') : undefined;
const searchStateKey = sidebarPage === 'files' ? 'containerFilesSearch' : 'serviceSearch';
const previousSidebarPage = readViewState().sidebarSearchPage;
if (previousSidebarPage !== undefined && previousSidebarPage !== sidebarPage && typeof vscode.setState === 'function') {
    vscode.setState({
        ...readViewState(),
        sidebarSearchPage: sidebarPage,
        serviceSearch: { open: false, input: '', query: '' },
        containerFilesSearch: { open: false, input: '', query: '' },
        containerFilesPagination: { running: 1, expired: 1 },
    });
} else if (previousSidebarPage === undefined && typeof vscode.setState === 'function') {
    vscode.setState({ ...readViewState(), sidebarSearchPage: sidebarPage });
}
const searchStateValue = readViewState()[searchStateKey];
let serviceSearchState = searchStateValue && typeof searchStateValue === 'object'
    ? {
        open: searchStateValue.open === true,
        input: typeof searchStateValue.input === 'string' ? searchStateValue.input : '',
        query: typeof searchStateValue.input === 'string' ? searchStateValue.input.trim() : '',
    }
    : { open: false, input: '', query: '' };
const FILES_PAGE_SIZE = 5;
const readFilesPage = group => {
    const savedPages = readViewState().containerFilesPagination;
    const page = savedPages && typeof savedPages === 'object' ? savedPages[group] : undefined;
    return Number.isInteger(page) && page > 0 ? page : 1;
};
let containerFilesPagination = {
    running: readFilesPage('running'),
    expired: readFilesPage('expired'),
};
const writeContainerFilesPagination = () => {
    if (typeof vscode.setState !== 'function') return;
    vscode.setState({ ...readViewState(), sidebarSearchPage: sidebarPage, containerFilesPagination });
};
const writeServiceSearchState = () => {
    if (typeof vscode.setState !== 'function') return;
    vscode.setState({
        ...readViewState(),
        sidebarSearchPage: sidebarPage,
        [searchStateKey]: { ...serviceSearchState },
        ...(sidebarPage === 'files' ? { containerFilesPagination } : {}),
    });
};
const applyServiceSearch = () => {
    const query = serviceSearchState.query.toLowerCase();
    let visibleCount = 0;
    const matchesQuery = card => {
        const values = [
            card.getAttribute('data-search-host'),
            card.getAttribute('data-search-name'),
            card.getAttribute('data-search-service-id') || card.getAttribute('data-service-id'),
            card.getAttribute('data-search-extra'),
        ];
        return !query || values.some(value => typeof value === 'string' && value.toLowerCase().includes(query));
    };
    if (sidebarPage === 'files') {
        let paginationChanged = false;
        document.querySelectorAll('[data-files-table]').forEach(table => {
            const group = table.getAttribute('data-files-table');
            if (group !== 'running' && group !== 'expired') return;
            const cards = Array.from(table.querySelectorAll('.container-card[data-service-id]'));
            const matchingCards = cards.filter(matchesQuery);
            visibleCount += matchingCards.length;
            const pageCount = Math.max(1, Math.ceil(matchingCards.length / FILES_PAGE_SIZE));
            const page = Math.min(containerFilesPagination[group], pageCount);
            if (page !== containerFilesPagination[group]) {
                containerFilesPagination = { ...containerFilesPagination, [group]: page };
                paginationChanged = true;
            }
            const startIndex = (page - 1) * FILES_PAGE_SIZE;
            const visibleCards = new Set(matchingCards.slice(startIndex, startIndex + FILES_PAGE_SIZE));
            cards.forEach(card => { card.hidden = !visibleCards.has(card); });

            const pagination = document.querySelector('[data-files-pagination="' + group + '"]');
            if (pagination) pagination.hidden = matchingCards.length <= FILES_PAGE_SIZE;
            const pageLabel = document.querySelector('[data-files-page-label="' + group + '"]');
            if (pageLabel) pageLabel.textContent = '第 ' + page + ' / ' + pageCount + ' 页';
            const previousButton = document.querySelector('[data-files-page-action="previous"][data-files-page-group="' + group + '"]');
            const nextButton = document.querySelector('[data-files-page-action="next"][data-files-page-group="' + group + '"]');
            if (previousButton) {
                if (page <= 1) previousButton.setAttribute('disabled', '');
                else previousButton.removeAttribute('disabled');
            }
            if (nextButton) {
                if (page >= pageCount) nextButton.setAttribute('disabled', '');
                else nextButton.removeAttribute('disabled');
            }
        });
        if (paginationChanged) writeContainerFilesPagination();
    } else {
        document.querySelectorAll('.container-card[data-service-id]').forEach(card => {
            const matches = matchesQuery(card);
            card.hidden = !matches;
            if (matches) visibleCount += 1;
        });
    }
    if (noServicesState) {
        noServicesState.hidden = false;
        if (noServicesText) {
            noServicesText.textContent = query
                ? noServicesState.getAttribute('data-search-message') || ''
                : noServicesText.getAttribute('data-empty-message') || '';
        }
    }
    if (noSearchResultsState) noSearchResultsState.hidden = !query || visibleCount > 0;
};
if (searchPanel && searchInput) {
    searchPanel.hidden = !serviceSearchState.open;
    searchInput.value = serviceSearchState.input;
    if (searchOpenButton) searchOpenButton.setAttribute('aria-expanded', String(serviceSearchState.open));
    searchInput.addEventListener('input', () => {
        serviceSearchState = {
            ...serviceSearchState,
            input: searchInput.value,
            query: searchInput.value.trim(),
        };
        if (sidebarPage === 'files') containerFilesPagination = { running: 1, expired: 1 };
        writeServiceSearchState();
        applyServiceSearch();
    });
    applyServiceSearch();
    document.querySelectorAll('[data-search-action]').forEach(button => {
        const action = button.getAttribute('data-search-action');
        if (action === 'open') {
            button.addEventListener('click', () => {
                serviceSearchState = { ...serviceSearchState, open: true };
                searchPanel.hidden = false;
                button.setAttribute('aria-expanded', 'true');
                writeServiceSearchState();
                searchInput.focus();
            });
        } else if (action === 'close') {
            button.addEventListener('click', () => {
                serviceSearchState = { open: false, input: '', query: '' };
                if (sidebarPage === 'files') containerFilesPagination = { running: 1, expired: 1 };
                searchPanel.hidden = true;
                searchInput.value = '';
                if (searchOpenButton) {
                    searchOpenButton.setAttribute('aria-expanded', 'false');
                    searchOpenButton.focus();
                }
                writeServiceSearchState();
                applyServiceSearch();
            });
        }
    });
}
document.querySelectorAll('[data-files-page-action]').forEach(button => {
    button.addEventListener('click', () => {
        if (sidebarPage !== 'files') return;
        const group = button.getAttribute('data-files-page-group');
        if (group !== 'running' && group !== 'expired') return;
        const action = button.getAttribute('data-files-page-action');
        const offset = action === 'next' ? 1 : action === 'previous' ? -1 : 0;
        if (!offset) return;
        containerFilesPagination = {
            ...containerFilesPagination,
            [group]: Math.max(1, containerFilesPagination[group] + offset),
        };
        writeContainerFilesPagination();
        applyServiceSearch();
    });
});
const armConfirmation = (actionButton, expiresAt) => {
    const key = getConfirmationKey(actionButton);
    const originalHtml = actionButton.innerHTML;
    const timeoutId = window.setTimeout(() => {
        const confirmation = confirmationTimers.get(actionButton);
        if (!confirmation || confirmation.timeoutId !== timeoutId) return;
        confirmationTimers.delete(actionButton);
        clearConfirmation(key, confirmation.expiresAt);
        actionButton.innerHTML = confirmation.originalHtml;
        actionButton.classList.remove('is-confirming');
    }, Math.max(0, expiresAt - Date.now()));
    confirmationTimers.set(actionButton, { originalHtml, timeoutId, key, expiresAt });
};
const blocksConnection = action => action === 'restart' || action === 'start' || action === 'stop' || action === 'delete';
const clearActionState = actionButton => {
    if (!actionButton) return;
    actionButton.classList.remove('is-loading');
    actionButton.classList.remove('is-confirming');
    actionButton.removeAttribute('disabled');
    actionButton.removeAttribute('aria-busy');
    actionButton.removeAttribute('data-request-id');
};
const post = (command, serviceId, actionButton) => {
    if (!command) return;
    const requestId = String(++nextRequestId);
    if (actionButton) actionButton.setAttribute('data-request-id', requestId);
    const fail = () => {
        clearActionState(actionButton);
        if (blocksConnection(command)) updateConnectionButtons(serviceId, false);
    };
    try {
        const posted = vscode.postMessage({ command, ...(serviceId ? { serviceId } : {}), requestId });
        if (posted && typeof posted.then === 'function') {
            posted.then(result => {
                if (result === false) fail();
            }, fail);
        }
    } catch {
        fail();
    }
    return requestId;
};
const startLoading = actionButton => {
    if (actionButton.hasAttribute('disabled') || actionButton.classList.contains('is-loading')) return false;
    actionButton.classList.add('is-loading');
    actionButton.setAttribute('disabled', '');
    actionButton.setAttribute('aria-busy', 'true');
    return true;
};
const requiresConfirmation = action => action === 'restart' || action === 'delete';
const confirmDestructiveAction = actionButton => {
    if (actionButton.hasAttribute('disabled') || actionButton.classList.contains('is-loading')) return false;
    const existingConfirmation = confirmationTimers.get(actionButton);
    if (existingConfirmation) {
        window.clearTimeout(existingConfirmation.timeoutId);
        confirmationTimers.delete(actionButton);
        clearConfirmation(existingConfirmation.key, existingConfirmation.expiresAt);
        actionButton.innerHTML = existingConfirmation.originalHtml;
        actionButton.classList.remove('is-confirming');
        return true;
    }

    const expiresAt = Date.now() + 5000;
    writeConfirmation(getConfirmationKey(actionButton), expiresAt);
    armConfirmation(actionButton, expiresAt);
    actionButton.innerHTML = '确认?';
    actionButton.classList.add('is-confirming');
    return false;
};
const updateConnectionButtons = (serviceId, locked) => {
    if (!serviceId) return;
    document.querySelectorAll('[data-action="connect"]').forEach(connectButton => {
        if (connectButton.getAttribute('data-service-id') !== serviceId) return;
        if (locked) {
            connectButton.setAttribute('disabled', '');
            connectButton.setAttribute('aria-busy', 'true');
        } else if (connectButton.getAttribute('data-connectable') === 'true' && !connectButton.classList.contains('is-loading')) {
            connectButton.removeAttribute('disabled');
            connectButton.removeAttribute('aria-busy');
        }
    });
};
document.querySelectorAll('[data-action]').forEach(actionButton => {
    const expiresAt = Number(readConfirmations()[getConfirmationKey(actionButton)]);
    if (requiresConfirmation(actionButton.getAttribute('data-action')) && expiresAt > Date.now()) {
        armConfirmation(actionButton, expiresAt);
        actionButton.innerHTML = '确认?';
        actionButton.classList.add('is-confirming');
    }
    actionButton.addEventListener('click', () => {
        const action = actionButton.getAttribute('data-action');
        if (requiresConfirmation(action) && !confirmDestructiveAction(actionButton)) return;
        if (!startLoading(actionButton)) return;
        const serviceId = actionButton.getAttribute('data-service-id');
        if (blocksConnection(action)) updateConnectionButtons(serviceId, true);
        post(action, serviceId, actionButton);
    });
});
document.querySelectorAll('.container-card[data-service-id]').forEach(containerCard => {
    containerCard.addEventListener('dblclick', event => {
        let target = event && event.target;
        while (target && target !== containerCard) {
            if (typeof target.getAttribute === 'function' && target.getAttribute('data-action')) return;
            target = target.parentElement;
        }
        if (containerCard.getAttribute('data-connectable') !== 'true') return;
        const serviceId = containerCard.getAttribute('data-service-id');
        const connectButton = Array.from(document.querySelectorAll('[data-action="connect"]'))
            .find(button => button.getAttribute('data-service-id') === serviceId);
        if (!connectButton || !startLoading(connectButton)) return;
        post('connect', serviceId, connectButton);
    });
});
const queueDock = document.querySelector?.('[data-queue-dock]');
const queueButton = document.querySelector?.('[data-queue-cancel]');
const queueText = document.querySelector?.('[data-queue-text]');
if (queueDock && queueButton) {
    const cancelQueue = () => {
        if (!queueDock.hidden) post('cancelWaitingQueue');
    };
    queueButton.addEventListener('dblclick', cancelQueue);
    // Native keyboard and assistive activations have no pointer clicks.
    queueButton.addEventListener('click', event => { if (event.detail === 0) cancelQueue(); });
    queueButton.addEventListener('animationend', () => queueButton.classList.remove('queue-changed'));
}
window.addEventListener('message', event => {
    const message = event.data;
    if (!message || typeof message !== 'object') return;
    if (message.command === 'waitingQueue' && queueDock && queueText && queueButton) {
        const text = typeof message.text === 'string' ? message.text : '';
        if (text === queueText.textContent) return;
        queueText.textContent = text;
        queueButton.setAttribute('aria-label', text + '，取消排队');
        queueDock.hidden = !text;
        if (text && !message.replay) queueButton.classList.add('queue-changed');
        else queueButton.classList.remove('queue-changed');
        return;
    }
    if (message.command === 'operationComplete') {
        if (message.outcome === 'busy') return;
        document.querySelectorAll('[data-action]').forEach(actionButton => {
            if (!actionButton.classList.contains('is-loading')) return;
            if (actionButton.getAttribute('data-action') !== message.action) return;
            if (typeof message.serviceId === 'string' && actionButton.getAttribute('data-service-id') !== message.serviceId) return;
            if (typeof message.requestId === 'string' && actionButton.getAttribute('data-request-id') !== message.requestId) return;
            if (blocksConnection(message.action) && typeof message.serviceId === 'string') {
                updateConnectionButtons(message.serviceId, false);
            }
            actionButton.classList.remove('is-loading');
            actionButton.removeAttribute('disabled');
            actionButton.removeAttribute('aria-busy');
            actionButton.removeAttribute('data-request-id');
        });
        return;
    }
});
if (queueDock) post('waitingQueueReady');
`;
