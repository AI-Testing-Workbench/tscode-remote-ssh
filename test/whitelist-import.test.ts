import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { planWhitelistImport, readWhitelistFile } from '../src/whitelistImport';

describe('whitelist file import', () => {
    let folder: string;
    beforeEach(async () => {
        folder = await mkdtemp(join(tmpdir(), 'whitelist-'));
    });
    afterEach(async () => {
        await rm(folder, { recursive: true, force: true });
    });

    async function read(content: string | Buffer, name = 'input.CsV') {
        const path = join(folder, name);
        await writeFile(path, content);
        return readWhitelistFile(path);
    }

    it('trims fields, keeps IDs as strings, skips blanks and preserves the physical line number', async () => {
        const rows = await read('\uFEFF 00123 , 005 \r\n \t\r123; 0\n A, \ra;\n中文用户');
        expect(await planWhitelistImport(rows, [])).toEqual({
            skipped: 0,
            entries: [
                { lineNumber: 1, request: { user_id: '00123', container_limit: 5 } },
                { lineNumber: 3, request: { user_id: '123', container_limit: 0 } },
                { lineNumber: 4, request: { user_id: 'A' } },
                { lineNumber: 5, request: { user_id: 'a' } },
                { lineNumber: 6, request: { user_id: '中文用户' } },
            ],
        });
    });

    it('replaces the entire row, orders by last occurrence, then skips existing IDs before checking limits', async () => {
        const rows = await read('a,abc\nb,5\nc,1\na;10\nd,2\n b \nc,0\nd;-1', 'users.TXT');
        expect(await planWhitelistImport(rows, [{ user_id: 'd', container_limit: 8 }])).toEqual({
            skipped: 1,
            entries: [
                { lineNumber: 4, request: { user_id: 'a', container_limit: 10 } },
                { lineNumber: 6, request: { user_id: 'b' } },
                { lineNumber: 7, request: { user_id: 'c', container_limit: 0 } },
            ],
        });
    });

    it.each(['-1', '1.5', '1e3', '0x10', 'abc', '+1', '9007199254740993', '2;3', ',5'])('never falls back from an invalid final value: %s', async limit => {
        const rows = await read(`a,1\n\n b;3\n a,${limit}`);
        await expect(planWhitelistImport(rows, [])).rejects.toThrow('第 4 行');
    });

    it.each([',5', ';7', '用户，5', 'user；8', 'user_id,container_limit', '# comment', '"id",2'])('rejects ambiguous rows: %s', async row => {
        await expect(read(`\r\n${row}\na,3`)).rejects.toThrow('第 2 行');
    });

    it('rejects empty files, unreadable files, invalid UTF-8 and misleading extensions', async () => {
        await expect(read('')).rejects.toThrow('文件为空');
        await expect(read('\r\n \t')).rejects.toThrow('未找到有效');
        await expect(read(Buffer.from([0x61, 0xe4, 0xb8]))).rejects.toThrow('UTF-8');
        await expect(read('a,3', 'a.txt.bak')).rejects.toThrow('TXT 或 CSV');
        await expect(readWhitelistFile(join(folder, 'absent.txt'))).rejects.toThrow('文件不存在');
    });

    it('handles split CRLF and UTF-8 across chunks without a file size or user count cap', async () => {
        const prefix = ' '.repeat(65535) + '\r\n' + ' '.repeat(65534) + '甲,8\n';
        const data = Array.from({ length: 5000 }, (_, i) => `${i},7${' '.repeat(200)}\n`).join('');
        const rows = await read(prefix + data);
        const { entries } = await planWhitelistImport(rows, []);
        expect(entries).toHaveLength(5001);
        expect(entries[0]).toEqual({ lineNumber: 2, request: { user_id: '甲', container_limit: 8 } });
        expect(entries.at(-1)).toEqual({ lineNumber: 5002, request: { user_id: '4999', container_limit: 7 } });
    });
});
