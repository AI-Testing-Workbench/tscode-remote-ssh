import { createReadStream } from 'node:fs';
import { setImmediate as yieldToHost } from 'node:timers/promises';
import { TextDecoder } from 'node:util';
import type { WhitelistUserCreateRequest, WhitelistUserResponse } from './api/models';

interface WhitelistRow {
    lineNumber: number;
    limit: string;
    extraFields: boolean;
}

export interface WhitelistImportEntry {
    lineNumber: number;
    request: WhitelistUserCreateRequest;
}

export class WhitelistImportError extends Error {}

function checkErrors(errors: string[]): void {
    if (errors.length) {
        throw new WhitelistImportError(`白名单文件解析失败\n\n${errors.join('\n')}\n\n请修正文件后重新导入。`);
    }
}

export async function readWhitelistFile(filePath: string, signal?: AbortSignal): Promise<Map<string, WhitelistRow>> {
    if (!/\.(txt|csv)$/i.test(filePath)) {
        throw new WhitelistImportError('请选择 TXT 或 CSV 格式的白名单配置文件');
    }
    const rows = new Map<string, WhitelistRow>();
    const errors: string[] = [];
    let lineNumber = 0;
    const readLine = (line: string) => {
        lineNumber++;
        if (!line.trim()) {
            return;
        }
        const fields = line.split(/[,;]/, 3);
        const id = fields[0].trim();
        if (!id) {
            errors.push(`第 ${lineNumber} 行：用户 ID 不能为空`);
        } else if (/[，；]/.test(id)) {
            errors.push(`第 ${lineNumber} 行：请使用英文逗号或分号`);
        } else if (id.includes('"') || id.includes('\0') || id.startsWith('#') || /^(user_id|用户\s*ID)$/i.test(id)) {
            errors.push(`第 ${lineNumber} 行：不支持表头、注释、引号或非文本内容`);
        } else {
            // Reinsert so iteration follows the last occurrence, not the first.
            rows.delete(id);
            rows.set(id, { lineNumber, limit: fields[1]?.trim() ?? '', extraFields: fields.length > 2 });
        }
        if (errors.length === 10) {
            checkErrors(errors);
        }
    };

    const decoder = new TextDecoder('utf-8', { fatal: true });
    const stream = createReadStream(filePath, { signal });
    let tail = '';
    let afterCR = false;
    try {
        for await (const chunk of stream) {
            let text = decoder.decode(chunk, { stream: true });
            if (!text) {
                continue;
            }
            // A CRLF pair and a UTF-8 code point can each span two reads.
            if (afterCR && text.startsWith('\n')) {
                text = text.slice(1);
            }
            afterCR = text.endsWith('\r');
            const lines = text.split(/\r\n|[\r\n]/);
            lines[0] = tail + lines[0];
            tail = lines.pop() ?? '';
            for (const line of lines) {
                readLine(line);
            }
        }
        readLine(tail + decoder.decode());
    } catch (error) {
        if (error instanceof WhitelistImportError || signal?.aborted) {
            throw error;
        }
        if (error?.code === 'ERR_ENCODING_INVALID_ENCODED_DATA') {
            throw new WhitelistImportError('白名单配置文件编码错误，请使用 UTF-8 编码');
        }
        throw new WhitelistImportError(error?.code === 'ENOENT' ? '白名单配置文件不存在' : '无法读取白名单配置文件');
    }
    checkErrors(errors);
    if (!rows.size) {
        throw new WhitelistImportError(stream.bytesRead ? '未找到有效的白名单配置' : '白名单配置文件为空');
    }
    return rows;
}

export async function planWhitelistImport(rows: Map<string, WhitelistRow>, existing: WhitelistUserResponse[], signal?: AbortSignal) {
    if (!Array.isArray(existing) || existing.some(user => typeof user?.user_id !== 'string' || !user.user_id.trim())) {
        throw new WhitelistImportError('获取现有白名单用户失败，本次批量添加已取消。');
    }
    const existingIds = new Set(existing.map(user => user.user_id));
    const entries: WhitelistImportEntry[] = [];
    const errors: string[] = [];
    let processed = 0;
    for (const [id, { lineNumber, limit, extraFields }] of rows) {
        if (++processed % 4096 === 0) {
            await yieldToHost(undefined, { signal });
        }
        if (existingIds.has(id)) {
            continue;
        }
        if (extraFields) {
            errors.push(`第 ${lineNumber} 行：每行最多允许两个字段`);
        } else if (limit && (!/^\d+$/.test(limit) || !Number.isSafeInteger(Number(limit)))) {
            errors.push(`第 ${lineNumber} 行：可用容器数量限制必须是安全范围内的非负整数`);
        } else {
            const request: WhitelistUserCreateRequest = { user_id: id };
            if (limit) {
                request.container_limit = Number(limit);
            }
            entries.push({ lineNumber, request });
        }
        if (errors.length === 10) {
            break;
        }
    }
    checkErrors(errors);
    return { entries, skipped: rows.size - entries.length };
}
