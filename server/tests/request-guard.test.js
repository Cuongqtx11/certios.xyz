'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const http = require('node:http');
const express = require('express');
const { createGuard, clientAddress } = require('../request-guard');

function setup(options = {}) {
    let now = 100;
    const bans = [];
    const guard = createGuard({ clock: () => now,
        onBan: (...args) => bans.push(args), ...options });
    return { guard, bans, advance: seconds => { now += seconds; } };
}

function consume(guard, ip = 'phone') {
    const retry = guard.admit(ip);
    if (!retry) guard.release(ip);
    return retry;
}

test('normal burst and steady requests stay allowed without a temporary ban', () => {
    const { guard, bans, advance } = setup();
    for (let i = 0; i < 40; i++) assert.equal(consume(guard), 0);
    assert.ok(consume(guard) > 0);
    for (let second = 0; second < 10; second++) {
        advance(1);
        for (let i = 0; i < 10; i++) assert.equal(consume(guard), 0);
    }
    assert.equal(bans.length, 0);
});

test('sustained abuse blocks one source for 120 seconds and then recovers', () => {
    const { guard, bans, advance } = setup({ rate: 1, burst: 2 });
    consume(guard); consume(guard);
    for (let i = 0; i < 30; i++) assert.ok(consume(guard) > 0);
    assert.equal(bans.length, 0);
    advance(4);
    consume(guard); consume(guard);
    assert.equal(consume(guard), 120);
    assert.deepEqual(bans, [['phone', 120]]);
    assert.equal(consume(guard, 'other'), 0);
    advance(60);
    assert.equal(consume(guard), 60);
    advance(61);
    assert.equal(consume(guard), 0);
});

test('changing IPs does not bypass the shared request budget', () => {
    const { guard } = setup({ totalRate: 1, totalBurst: 3 });
    for (let i = 0; i < 3; i++) assert.equal(consume(guard, String(i)), 0);
    assert.ok(consume(guard, 'new-source') > 0);
    assert.equal(guard.status().tracked_peers, 3);
});

test('both per-source and global concurrent work are bounded', () => {
    const { guard } = setup({ perPeerActive: 2, totalActive: 3 });
    assert.equal(guard.admit('a'), 0);
    assert.equal(guard.admit('a'), 0);
    assert.ok(guard.admit('a') > 0);
    assert.equal(guard.admit('b'), 0);
    assert.ok(guard.admit('c') > 0);
    guard.release('a');
    assert.equal(guard.admit('c'), 0);
    assert.equal(guard.status().active_requests, 3);
});

test('tracked identities cannot grow without bound and idle entries expire', () => {
    const { guard, advance } = setup({ maxPeers: 2 });
    consume(guard, 'a'); consume(guard, 'b');
    assert.equal(consume(guard, 'c'), 30);
    assert.equal(guard.status().tracked_peers, 2);
    advance(601);
    assert.equal(consume(guard, 'c'), 0);
    assert.equal(guard.status().tracked_peers, 1);
});

test('Cloudflare identity is trusted only from a local tunnel socket', () => {
    const req = { socket: { remoteAddress: '192.0.2.5' },
        headers: { 'cf-connecting-ip': '198.51.100.8', 'x-forwarded-for': '203.0.113.9' } };
    assert.equal(clientAddress(req), '192.0.2.5');
    req.socket.remoteAddress = '::ffff:127.0.0.1';
    assert.equal(clientAddress(req), '198.51.100.8');
    req.headers['cf-connecting-ip'] = 'not-an-ip';
    assert.equal(clientAddress(req), '127.0.0.1');
});

test('disconnect and normal finish release an active slot exactly once', () => {
    const { guard } = setup();
    const req = { socket: { remoteAddress: '192.0.2.5' }, headers: {} };
    const res = new EventEmitter();
    let called = 0;
    guard.middleware(req, res, () => { called++; });
    assert.equal(called, 1);
    assert.equal(guard.status().active_requests, 1);
    res.emit('close');
    res.emit('finish');
    assert.equal(guard.status().active_requests, 0);
});

test('real HTTP middleware returns 429 before the application handler runs', async () => {
    const { guard } = setup({ burst: 2 });
    const app = express();
    app.use(guard.middleware);
    let handled = 0;
    app.get('/', (req, res) => { handled++; res.json({ ok: true }); });
    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    function request() {
        return new Promise((resolve, reject) => {
            http.get({ host: '127.0.0.1', port: server.address().port, path: '/', agent: false }, res => {
                res.resume(); res.on('end', () => resolve(res));
            }).on('error', reject);
        });
    }
    try {
        assert.equal((await request()).statusCode, 200);
        assert.equal((await request()).statusCode, 200);
        const denied = await request();
        assert.equal(denied.statusCode, 429);
        assert.ok(Number(denied.headers['retry-after']) >= 1);
        assert.equal(handled, 2);
        assert.equal(guard.status().active_requests, 0);
    } finally {
        await new Promise(resolve => server.close(resolve));
    }
});
