'use strict';

const net = require('node:net');
const { performance } = require('node:perf_hooks');

function clientAddress(req) {
    const peer = (req.socket.remoteAddress || 'unknown').replace(/^::ffff:/, '');
    // Only the local Cloudflare Tunnel may supply its verified client address.
    const forwarded = req.headers['cf-connecting-ip'];
    if ((peer === '127.0.0.1' || peer === '::1') &&
        typeof forwarded === 'string' && net.isIP(forwarded)) return forwarded;
    return peer;
}

function createGuard({ rate = 10, burst = 40, totalRate = 60, totalBurst = 120,
    perPeerActive = 12, totalActive = 32, banSeconds = 120, maxPeers = 4096,
    clock = () => performance.now() / 1000,
    onBan = (peer, seconds) => console.warn(JSON.stringify({
        event: 'request_guard_temporary_block', peer, seconds,
    })),
} = {}) {
    const peers = new Map();
    let active = 0, tokens = totalBurst, updated = clock(), swept = updated;
    let accepted = 0, rejected = 0, bans = 0;
    const deny = (seconds = 1) => {
        rejected++;
        return Math.max(1, Math.ceil(seconds));
    };

    function admit(address) {
        const now = clock();
        if (now - swept >= 60) {
            for (const [ip, p] of peers) {
                if (!p.active && p.bannedUntil <= now && now - p.seen >= 600) peers.delete(ip);
            }
            swept = now;
        }
        let peer = peers.get(address);
        if (peer) {
            peer.seen = now;
            if (peer.bannedUntil > now) return deny(peer.bannedUntil - now);
        }
        tokens = Math.min(totalBurst, tokens + (now - updated) * totalRate);
        updated = now;
        if (peer) {
            peer.tokens = Math.min(burst, peer.tokens + (now - peer.updated) * rate);
            peer.updated = now;
            if (peer.tokens < 1) {
                if (peer.windowStart < 0 || now - peer.windowStart >= 10) {
                    peer.windowStart = now;
                    peer.rejected = 0;
                }
                peer.rejected++;
                if (peer.rejected >= 30 && now - peer.windowStart >= 3) {
                    peer.bannedUntil = now + banSeconds;
                    peer.windowStart = -1;
                    peer.rejected = 0;
                    bans++;
                    onBan(address, banSeconds);
                    return deny(banSeconds);
                }
                return deny(1 / rate);
            }
            if (peer.active >= perPeerActive) return deny();
        }
        if (tokens < 1 || active >= totalActive) return deny();
        if (!peer) {
            if (peers.size >= maxPeers) return deny(30);
            peer = { tokens: burst, updated: now, seen: now, active: 0,
                bannedUntil: 0, windowStart: -1, rejected: 0 };
            peers.set(address, peer);
        }
        peer.tokens--;
        tokens--;
        peer.active++;
        active++;
        accepted++;
        return 0;
    }

    function release(address) {
        const peer = peers.get(address);
        if (peer && peer.active) {
            peer.active--;
            active--;
        }
    }

    function middleware(req, res, next) {
        const address = clientAddress(req);
        const retry = admit(address);
        if (retry) {
            res.setHeader('Retry-After', String(retry));
            res.setHeader('Cache-Control', 'no-store');
            return res.status(429).json({ error: 'too_many_requests', retry_after: retry });
        }
        let released = false;
        function done() {
            if (released) return;
            released = true;
            res.removeListener('finish', done);
            res.removeListener('close', done);
            release(address);
        }
        res.once('finish', done);
        res.once('close', done);
        return next();
    }

    function status() {
        const now = clock();
        return { accepted, rejected, temporary_blocks: bans,
            blocked_peers: [...peers.values()].filter(p => p.bannedUntil > now).length,
            active_requests: active, tracked_peers: peers.size,
            limits: { per_peer_per_second: rate, burst, global_per_second: totalRate,
                per_peer_active: perPeerActive, global_active: totalActive,
                block_seconds: banSeconds } };
    }
    return { middleware, admit, release, status };
}

module.exports = { createGuard, clientAddress };
