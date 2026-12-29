import { describe, expect, it } from 'vitest';
import { isValidGitBranchName, looksLikeGiteeRepositoryUrl, parseGiteeRepositoryFields, parseGiteeRepositoryUrl } from '../src/giteeRepository';

describe('Gitee repository input', () => {
    it('extracts the HTTP(S) repository fields with or without the repository suffix', () => {
        expect(parseGiteeRepositoryUrl('https://github.com/JustWorkingAndWorking/testagent-cloud-remote-ssh.git'))
            .toEqual({
                user: 'JustWorkingAndWorking',
                repository: 'testagent-cloud-remote-ssh',
                url: 'https://github.com',
            });
        expect(parseGiteeRepositoryUrl('https://github.com/JustWorkingAndWorking/testagent-cloud-remote-ssh'))
            .toEqual({
                user: 'JustWorkingAndWorking',
                repository: 'testagent-cloud-remote-ssh',
                url: 'https://github.com',
            });
        expect(parseGiteeRepositoryUrl('http://github.com/JustWorkingAndWorking/testagent-cloud-remote-ssh'))
            .toEqual({
                user: 'JustWorkingAndWorking',
                repository: 'testagent-cloud-remote-ssh',
                url: 'http://github.com',
            });
        expect(parseGiteeRepositoryUrl('https://github.com/owner/repo/extra')).toBeUndefined();
        expect(parseGiteeRepositoryUrl('https://github.com/owner/repo?tab=readme')).toBeUndefined();
        expect(parseGiteeRepositoryUrl('https://github.com/owner/repo#readme')).toBeUndefined();
        expect(parseGiteeRepositoryUrl('https://github.com/owner/repo/')).toBeUndefined();
        expect(parseGiteeRepositoryUrl('https://host:invalid/owner/repo')).toBeUndefined();
        expect(parseGiteeRepositoryUrl('https://[::1]:8443/owner/repo.git')).toEqual({ user: 'owner', repository: 'repo', url: 'https://[::1]:8443' });
    });

    it('extracts the SSH repository fields with or without the repository suffix', () => {
        expect(parseGiteeRepositoryUrl('git@github.com:JustWorkingAndWorking/testagent-cloud-remote-ssh.git'))
            .toEqual({
                user: 'JustWorkingAndWorking',
                repository: 'testagent-cloud-remote-ssh',
                url: 'git@github.com:',
            });
        expect(parseGiteeRepositoryUrl('git@github.com:JustWorkingAndWorking/testagent-cloud-remote-ssh'))
            .toEqual({
                user: 'JustWorkingAndWorking',
                repository: 'testagent-cloud-remote-ssh',
                url: 'git@github.com:',
            });
        expect(parseGiteeRepositoryUrl('git@github.com:owner/repo/extra')).toBeUndefined();
        expect(parseGiteeRepositoryUrl('git@github.com:owner/repo?query')).toBeUndefined();
        expect(parseGiteeRepositoryUrl('git@[::1]:owner/repo.git')).toEqual({ user: 'owner', repository: 'repo', url: 'git@[::1]:' });
    });

    it('distinguishes usernames, empty input, and malformed repository URLs', () => {
        expect(parseGiteeRepositoryUrl('JustWorkingAndWorking')).toBeUndefined();
        expect(looksLikeGiteeRepositoryUrl('JustWorkingAndWorking')).toBe(false);
        expect(parseGiteeRepositoryUrl('')).toBeUndefined();
        expect(looksLikeGiteeRepositoryUrl('https://github.com/owner')).toBe(true);
        expect(parseGiteeRepositoryUrl('https://github.com/owner')).toBeUndefined();
    });

    it('normalizes separately supplied repository fields', () => {
        expect(parseGiteeRepositoryFields(' owner ', ' repo.git ', 'https://gitee.com ')).toEqual({
            user: 'owner', repository: 'repo', url: 'https://gitee.com',
        });
        expect(parseGiteeRepositoryFields('', 'repo', 'https://gitee.com')).toBeUndefined();
        expect(parseGiteeRepositoryFields('owner', 'repo/path', 'https://gitee.com')).toBeUndefined();
        expect(parseGiteeRepositoryFields('owner', 'repo', 'https://gitee.com/path')).toBeUndefined();
    });

    it('validates complete Git branch ref rules', () => {
        for (const branch of ['main', 'feature/fix-123', 'release/v1.2', '@', 'feature.LOCK']) {
            expect(isValidGitBranchName(branch)).toBe(true);
        }
        for (const branch of ['', '@{-1}', '-option', 'a..b', 'a//b', '.hidden', 'a/.hidden', 'a.lock', 'a/.LOCK', 'a@{b', 'a b', 'a\\b', 'a/']) {
            expect(isValidGitBranchName(branch)).toBe(false);
        }
    });
});
