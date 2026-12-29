export interface ParsedGiteeRepository {
    user: string;
    repository: string;
    url: string;
}

const HTTPS_REPOSITORY_PATTERN = /^(https?):\/\/([^/\s?#]+)\/([^/\s?#]+)\/([^/\s?#]+)$/i;
const SSH_REPOSITORY_PATTERN = /^(git@(?:\[[^\]\s]+\]|[^:\s]+):)([^/\s?#]+)\/([^/\s?#]+)$/i;

export function parseGiteeRepositoryFields(user: string, repository: string, url: string): ParsedGiteeRepository | undefined {
    const normalizedUser = user.trim();
    const normalizedRepository = removeGitSuffix(repository.trim());
    const normalizedUrl = url.trim();
    if (!normalizedUser || !normalizedRepository || !normalizedUrl
        || /[/\s?#]/.test(normalizedUser) || /[/\s?#]/.test(normalizedRepository)
        || !/^(?:https?:\/\/[^/\s?#]+|git@(?:\[[^\]\s]+\]|[^:\s]+):)$/i.test(normalizedUrl)) {
        return undefined;
    }
    if (/^https?:/i.test(normalizedUrl)) {
        try {
            const prefix = new URL(normalizedUrl);
            if (!prefix.hostname || prefix.pathname !== '/' || normalizedUrl.includes('\\')) {
                return undefined;
            }
        } catch {
            return undefined;
        }
    }
    return { user: normalizedUser, repository: normalizedRepository, url: normalizedUrl };
}

export function parseGiteeRepositoryUrl(input: string): ParsedGiteeRepository | undefined {
    const value = input.trim();
    if (!value) {
        return undefined;
    }

    const httpsMatch = HTTPS_REPOSITORY_PATTERN.exec(value);
    if (httpsMatch) {
        return parseGiteeRepositoryFields(httpsMatch[3], httpsMatch[4], `${httpsMatch[1]}://${httpsMatch[2]}`);
    }

    const sshMatch = SSH_REPOSITORY_PATTERN.exec(value);
    if (sshMatch) {
        return parseGiteeRepositoryFields(sshMatch[2], sshMatch[3], sshMatch[1]);
    }

    return undefined;
}

export function isValidGitBranchName(name: string): boolean {
    if (!name || name.startsWith('-') || name.startsWith('/') || name.endsWith('/') || name.endsWith('.')
        || name.includes('//') || name.includes('..') || name.includes('@{') || /[~^:?*\\[]/.test(name)
        || Array.from(name).some(character => character.charCodeAt(0) <= 32 || character.charCodeAt(0) === 127)) {
        return false;
    }
    return name.split('/').every(component => component.length > 0 && !component.startsWith('.') && !component.endsWith('.lock'));
}

export function looksLikeGiteeRepositoryUrl(input: string): boolean {
    return /^(?:https?:\/\/|git@)/i.test(input.trim());
}

function removeGitSuffix(repository: string): string {
    return repository.replace(/\.git$/i, '');
}
