// node --test test/  (after `npm run build`)
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { resolveAttachments, isPrivateAddress, MAX_TOTAL_BYTES } from '../dist/attachments.js';
import { createEmailWithNodemailer } from '../dist/utl.js';

const PDF = Buffer.from('%PDF-1.4\n% test pdf bytes \u00ff\n%%EOF\n', 'latin1');
let server;
let origin;

before(async () => {
    server = http.createServer((req, res) => {
        if (req.url === '/files/report.pdf') {
            res.writeHead(200, { 'content-type': 'application/pdf', 'content-length': PDF.length });
            return res.end(PDF);
        }
        if (req.url === '/blob') {
            res.writeHead(200, {
                'content-type': 'application/octet-stream',
                'content-disposition': `attachment; filename*=UTF-8''r%C3%A9sum%C3%A9.pdf`,
            });
            return res.end(PDF);
        }
        if (req.url === '/redirect') {
            res.writeHead(302, { location: '/files/report.pdf' });
            return res.end();
        }
        if (req.url === '/escape') {
            res.writeHead(302, { location: 'http://10.1.2.3/secret' });
            return res.end();
        }
        if (req.url === '/big') {
            res.writeHead(200, { 'content-type': 'application/pdf', 'content-length': MAX_TOTAL_BYTES + 1 });
            return res.end();
        }
        res.writeHead(404);
        res.end();
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    origin = `http://127.0.0.1:${server.address().port}`;
    process.env.GMAIL_ATTACHMENT_URL_ALLOWLIST = origin;
});

after(() => server.close());

test('private and public addresses', () => {
    for (const a of ['127.0.0.1', '10.0.0.5', '172.20.1.1', '192.168.1.254', '169.254.169.254', '100.64.0.1', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', '0.0.0.0']) {
        assert.equal(isPrivateAddress(a), true, a);
    }
    for (const a of ['8.8.8.8', '104.18.0.1', '2606:4700::1111']) {
        assert.equal(isPrivateAddress(a), false, a);
    }
});

test('a plain string path still works, filename is its basename', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gmail-mcp-test-'));
    const p = path.join(dir, 'notes.txt');
    fs.writeFileSync(p, 'hello');
    const [a] = await resolveAttachments([p]);
    assert.equal(a.filename, 'notes.txt');
    assert.equal(a.content.toString(), 'hello');
    assert.equal(a.contentType, 'text/plain');
});

test('a missing path says where the server is and what to do instead', async () => {
    await assert.rejects(resolveAttachments(['/no/such/file.pdf']), (e) => {
        assert.match(e.message, /does not exist on the mail server's machine/);
        assert.match(e.message, /https URL/);
        assert.match(e.message, /base64/);
        return true;
    });
});

test('base64 content, with and without a data: prefix', async () => {
    const b64 = PDF.toString('base64');
    const [a, b] = await resolveAttachments([
        { content: b64, filename: 'one.pdf' },
        { content: `data:application/pdf;base64,${b64}`, filename: 'two' },
    ]);
    assert.deepEqual(a.content, PDF);
    assert.equal(a.contentType, 'application/pdf');
    assert.deepEqual(b.content, PDF);
    assert.equal(b.filename, 'two.pdf');
    await assert.rejects(resolveAttachments([{ content: b64 }]), /needs a `filename`/);
    await assert.rejects(resolveAttachments([{ content: 'not base64!!', filename: 'x' }]), /not valid base64/);
});

test('exactly one source per attachment', async () => {
    await assert.rejects(resolveAttachments([{ filename: 'x' }]), /exactly one of/);
    await assert.rejects(resolveAttachments([{ url: `${origin}/x`, content: 'AAAA', filename: 'x' }]), /exactly one of/);
});

test('URL: bytes, type and filename come from the response', async () => {
    const [a] = await resolveAttachments([`${origin}/files/report.pdf`]);
    assert.deepEqual(a.content, PDF);
    assert.equal(a.filename, 'report.pdf');
    assert.equal(a.contentType, 'application/pdf');
});

test('URL: Content-Disposition names it; octet-stream falls back to the filename', async () => {
    const [a] = await resolveAttachments([`${origin}/blob`]);
    assert.equal(a.filename, 'résumé.pdf');
    assert.equal(a.contentType, 'application/pdf');
});

test('URL: object form overrides filename and type', async () => {
    const [a] = await resolveAttachments([{ url: `${origin}/files/report.pdf`, filename: 'Peter.pdf', mimeType: 'application/x-test' }]);
    assert.equal(a.filename, 'Peter.pdf');
    assert.equal(a.contentType, 'application/x-test');
});

test('URL: redirects are followed, and re-checked', async () => {
    const [a] = await resolveAttachments([`${origin}/redirect`]);
    assert.deepEqual(a.content, PDF);
    await assert.rejects(resolveAttachments([`${origin}/escape`]), /must be https/);
});

test('URL: refuses http, private hosts, and oversize files', async () => {
    await assert.rejects(resolveAttachments(['http://example.com/x.pdf']), /must be https/);
    await assert.rejects(resolveAttachments(['https://127.0.0.1/x.pdf']), /private address/);
    await assert.rejects(resolveAttachments(['https://169.254.169.254/latest/meta-data']), /private address/);
    await assert.rejects(resolveAttachments(['https://[::1]/x']), /private address/);
    await assert.rejects(resolveAttachments(['https://localhost/x.pdf']), /private address/);
    await assert.rejects(resolveAttachments([`${origin}/big`]), /limit is/);
    await assert.rejects(resolveAttachments([`${origin}/nope`]), /HTTP 404/);
});

test('the MIME message carries the fetched bytes', async () => {
    const raw = await createEmailWithNodemailer({
        to: ['someone@example.com'],
        subject: 'test',
        body: 'see attached',
        attachments: [`${origin}/files/report.pdf`, { content: Buffer.from('hi').toString('base64'), filename: 'hi.txt' }],
    });
    assert.match(raw, /Content-Type: application\/pdf; name=report\.pdf/);
    assert.match(raw, /filename=report\.pdf/);
    assert.match(raw, /filename=hi\.txt/);
    assert.ok(raw.includes(PDF.toString('base64').slice(0, 40)));
});
