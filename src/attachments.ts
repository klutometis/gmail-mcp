/**
 * Resolve the `attachments` argument of send_email / draft_email into bytes.
 *
 * An attachment can be given three ways, because the server is not always
 * running on the caller's machine (behind a hosted MCP gateway it runs on the
 * gateway's host, where the caller's file paths do not exist):
 *
 *   "https://…"                          fetched by this server
 *   "/path/on/this/server"               read from this server's disk
 *   { url | path | content, filename?, mimeType? }
 *                                        the same, plus base64 `content` and
 *                                        a filename / MIME override
 *
 * URLs must be https and must resolve to a public address, so that an email
 * cannot be used to read the server's private network (cloud metadata,
 * loopback services, *.railway.internal). Origins listed in
 * GMAIL_ATTACHMENT_URL_ALLOWLIST (comma-separated, e.g.
 * "http://127.0.0.1:3100") are exempt from both rules.
 */

import dns from 'dns';
import fs from 'fs';
import http from 'http';
import https from 'https';
import net from 'net';
import os from 'os';
import path from 'path';
import mime from 'mime-types';

export type AttachmentSpec =
    | string
    | {
          url?: string;
          path?: string;
          content?: string;
          filename?: string;
          mimeType?: string;
      };

export interface ResolvedAttachment {
    filename: string;
    content: Buffer;
    contentType?: string;
}

/** Gmail refuses messages whose attachments exceed 25 MB. */
export const MAX_TOTAL_BYTES = 25 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const FETCH_TIMEOUT_MS = 30_000;

const BLOCKED = new net.BlockList();
for (const [addr, prefix] of [
    ['0.0.0.0', 8],
    ['10.0.0.0', 8],
    ['100.64.0.0', 10],
    ['127.0.0.0', 8],
    ['169.254.0.0', 16],
    ['172.16.0.0', 12],
    ['192.0.0.0', 24],
    ['192.168.0.0', 16],
    ['198.18.0.0', 15],
    ['224.0.0.0', 4],
    ['240.0.0.0', 4],
] as const) {
    BLOCKED.addSubnet(addr, prefix, 'ipv4');
}
for (const [addr, prefix] of [
    ['::', 128],
    ['::1', 128],
    ['64:ff9b:1::', 48],
    ['fc00::', 7],
    ['fe80::', 10],
    ['ff00::', 8],
] as const) {
    BLOCKED.addSubnet(addr, prefix, 'ipv6');
}

export function isPrivateAddress(address: string): boolean {
    const mapped = address.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
    if (mapped) address = mapped[1];
    const family = net.isIP(address);
    if (family === 0) return true; // not an address at all: refuse
    return BLOCKED.check(address, family === 4 ? 'ipv4' : 'ipv6');
}

function allowlistedOrigins(): Set<string> {
    return new Set(
        (process.env.GMAIL_ATTACHMENT_URL_ALLOWLIST || '')
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
            .map((s) => new URL(s).origin),
    );
}

/** A dns.lookup that refuses to hand back a private address. */
const guardedLookup: typeof dns.lookup = ((hostname: string, options: any, callback: any) => {
    if (typeof options === 'function') {
        callback = options;
        options = {};
    }
    dns.lookup(hostname, options, (err: any, address: any, family: any) => {
        if (err) return callback(err, address, family);
        const list = Array.isArray(address) ? address : [{ address, family }];
        const bad = list.find((a: any) => isPrivateAddress(a.address));
        if (bad) {
            return callback(
                new Error(`refusing to fetch from ${hostname}: it resolves to a private address (${bad.address})`),
                address,
                family,
            );
        }
        callback(null, address, family);
    });
}) as any;

function filenameFromContentDisposition(header: string | undefined): string | undefined {
    if (!header) return undefined;
    const star = header.match(/filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/);
    if (star) {
        try {
            return decodeURIComponent(star[1].trim().replace(/^"|"$/g, ''));
        } catch {
            /* fall through */
        }
    }
    const plain = header.match(/filename\s*=\s*("([^"]*)"|[^;]+)/);
    if (plain) return (plain[2] ?? plain[1]).trim();
    return undefined;
}

function filenameFromUrl(u: URL): string | undefined {
    const last = u.pathname.split('/').filter(Boolean).pop();
    if (!last) return undefined;
    try {
        return decodeURIComponent(last);
    } catch {
        return last;
    }
}

/** Keep only a basename, and give it an extension when we know the type. */
function finishFilename(name: string | undefined, contentType: string | undefined): string {
    let base = path.basename((name || '').replace(/\\/g, '/')).replace(/[\r\n"]/g, '').trim();
    if (!base || base === '.' || base === '..') base = 'attachment';
    if (!path.extname(base) && contentType) {
        const ext = mime.extension(contentType);
        if (ext) base = `${base}.${ext}`;
    }
    return base;
}

function usableContentType(ct: string | undefined): string | undefined {
    if (!ct) return undefined;
    const bare = ct.split(';')[0].trim().toLowerCase();
    if (!bare || bare === 'application/octet-stream' || bare === 'binary/octet-stream') return undefined;
    return bare;
}

interface Fetched {
    content: Buffer;
    contentType?: string;
    filename?: string;
}

export async function fetchAttachmentUrl(rawUrl: string, maxBytes: number): Promise<Fetched> {
    const allow = allowlistedOrigins();
    let url: URL;
    try {
        url = new URL(rawUrl);
    } catch {
        throw new Error(`Attachment URL is not a valid URL: ${rawUrl}`);
    }
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        const exempt = allow.has(url.origin);
        if (!exempt) {
            if (url.protocol !== 'https:') {
                throw new Error(`Attachment URL must be https: ${url.origin}`);
            }
            const host = url.hostname.replace(/^\[|\]$/g, '');
            if (net.isIP(host) && isPrivateAddress(host)) {
                throw new Error(`refusing to fetch from ${host}: it is a private address`);
            }
        } else if (url.protocol !== 'https:' && url.protocol !== 'http:') {
            throw new Error(`Attachment URL must be http(s): ${url.origin}`);
        }

        const res = await new Promise<http.IncomingMessage>((resolve, reject) => {
            const mod = url.protocol === 'https:' ? https : http;
            const req = mod.get(
                url,
                {
                    headers: { 'user-agent': 'gmail-mcp attachment fetch', accept: '*/*' },
                    ...(exempt ? {} : { lookup: guardedLookup }),
                    timeout: FETCH_TIMEOUT_MS,
                },
                resolve,
            );
            req.on('timeout', () => req.destroy(new Error(`timed out fetching ${url.origin}`)));
            req.on('error', reject);
        });

        const status = res.statusCode || 0;
        if (status >= 300 && status < 400 && res.headers.location) {
            res.resume();
            url = new URL(res.headers.location, url);
            continue;
        }
        if (status < 200 || status >= 300) {
            res.resume();
            throw new Error(`Fetching attachment ${url.origin}${url.pathname} failed: HTTP ${status}`);
        }
        const declared = Number(res.headers['content-length'] || 0);
        if (declared > maxBytes) {
            res.destroy();
            throw new Error(`Attachment at ${url.origin}${url.pathname} is ${declared} bytes; the limit is ${maxBytes}`);
        }
        const chunks: Buffer[] = [];
        let total = 0;
        await new Promise<void>((resolve, reject) => {
            res.on('data', (chunk: Buffer) => {
                total += chunk.length;
                if (total > maxBytes) {
                    res.destroy(new Error(`Attachment at ${url.origin}${url.pathname} exceeds ${maxBytes} bytes`));
                    return;
                }
                chunks.push(chunk);
            });
            res.on('end', resolve);
            res.on('error', reject);
            res.on('close', () => (res.complete ? resolve() : reject(new Error(`Attachment download from ${url.origin} was cut off`))));
        });
        const contentType = usableContentType(res.headers['content-type']);
        return {
            content: Buffer.concat(chunks),
            contentType,
            filename: filenameFromContentDisposition(res.headers['content-disposition']) || filenameFromUrl(url),
        };
    }
    throw new Error(`Too many redirects fetching attachment ${rawUrl}`);
}

function decodeBase64(content: string): { bytes: Buffer; contentType?: string } {
    let data = content.trim();
    let contentType: string | undefined;
    const dataUrl = data.match(/^data:([^;,]*)(?:;[^,]*)?;base64,(.*)$/s);
    if (dataUrl) {
        contentType = usableContentType(dataUrl[1]);
        data = dataUrl[2];
    }
    const compact = data.replace(/\s+/g, '');
    if (!/^[A-Za-z0-9+/_-]*={0,2}$/.test(compact)) {
        throw new Error('Attachment `content` is not valid base64');
    }
    const bytes = Buffer.from(compact, compact.includes('-') || compact.includes('_') ? 'base64url' : 'base64');
    if (bytes.length === 0) throw new Error('Attachment `content` is empty');
    return { bytes, contentType };
}

function readLocal(p: string): Buffer {
    if (!fs.existsSync(p)) {
        throw new Error(
            `File does not exist on the mail server's machine (${os.hostname()}): ${p}. ` +
                `To attach a file from another machine, pass an https URL to it, or ` +
                `{"content": "<base64>", "filename": "name.ext"}.`,
        );
    }
    return fs.readFileSync(p);
}

export async function resolveAttachments(specs: AttachmentSpec[]): Promise<ResolvedAttachment[]> {
    const out: ResolvedAttachment[] = [];
    let total = 0;
    for (const spec of specs) {
        const s = typeof spec === 'string' ? (/^https?:\/\//i.test(spec) ? { url: spec } : { path: spec }) : spec;
        const given = [s.url, s.path, s.content].filter((v) => v !== undefined && v !== '').length;
        if (given !== 1) {
            throw new Error('Each attachment needs exactly one of `url`, `path` or `content`');
        }
        let content: Buffer;
        let contentType = usableContentType(s.mimeType);
        let name = s.filename;
        if (s.url) {
            const f = await fetchAttachmentUrl(s.url, MAX_TOTAL_BYTES - total);
            content = f.content;
            contentType = contentType || f.contentType;
            name = name || f.filename;
        } else if (s.path) {
            content = readLocal(s.path);
            name = name || s.path;
        } else {
            if (!s.filename) throw new Error('An attachment given as base64 `content` needs a `filename`');
            const d = decodeBase64(s.content as string);
            content = d.bytes;
            contentType = contentType || d.contentType;
        }
        total += content.length;
        if (total > MAX_TOTAL_BYTES) {
            throw new Error(`Attachments total ${total} bytes; Gmail's limit is ${MAX_TOTAL_BYTES}`);
        }
        const filename = finishFilename(name, contentType);
        out.push({
            filename,
            content,
            contentType: contentType || (mime.lookup(filename) || undefined),
        });
    }
    return out;
}
