#!/usr/bin/env node
/**
 * Regression test for GitHub issue #13:
 * Verifies that sw.js never intercepts or caches live API endpoints (/api/*, MOL Bubi GBFS),
 * while still supporting ignoreSearch for versioned local .js/.css assets and keeping
 * non-JS/CSS query strings distinct.
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const swSource = fs.readFileSync(path.join(__dirname, '..', 'sw.js'), 'utf8');

function createHarness(initialCacheEntries = {}) {
    const store = new Map(Object.entries(initialCacheEntries));
    const listeners = {};
    const cachePutCalls = [];
    const matchCalls = [];

    function makeResponse(body, opts = {}) {
        return {
            status: opts.status ?? 200,
            ok: (opts.status ?? 200) >= 200 && (opts.status ?? 200) < 300,
            type: opts.type ?? 'basic',
            body,
            clone() { return makeResponse(body, opts); }
        };
    }

    const cacheObj = {
        async match(req, opts = {}) {
            const urlStr = typeof req === 'string' ? req : req.url;
            matchCalls.push({ url: urlStr, ignoreSearch: Boolean(opts.ignoreSearch) });
            const reqUrl = new URL(urlStr, 'https://bmemap.hu/');
            for (const [key, val] of store.entries()) {
                const keyUrl = new URL(key, 'https://bmemap.hu/');
                if (opts.ignoreSearch) {
                    if (keyUrl.origin === reqUrl.origin && keyUrl.pathname === reqUrl.pathname) {
                        return val;
                    }
                } else if (keyUrl.href === reqUrl.href) {
                    return val;
                }
            }
            return undefined;
        },
        async put(req, res) {
            const urlStr = typeof req === 'string' ? req : req.url;
            cachePutCalls.push(urlStr);
            store.set(urlStr, res);
        },
        async keys() { return Array.from(store.keys()); },
        async delete(key) { return store.delete(key); }
    };

    const cachesMock = {
        async open() { return cacheObj; },
        async match(req, opts) { return cacheObj.match(req, opts); },
        async keys() { return ['bmemap-shell-test']; },
        async delete() { return true; }
    };

    const fetchCalls = [];
    async function fetchMock(req) {
        const urlStr = typeof req === 'string' ? req : req.url;
        fetchCalls.push(urlStr);
        return makeResponse(`network:${urlStr}`);
    }

    const sandbox = {
        URL,
        location: { origin: 'https://bmemap.hu' },
        caches: cachesMock,
        fetch: fetchMock,
        console,
        setTimeout,
        clearTimeout,
        self: null
    };
    sandbox.self = {
        addEventListener(type, fn) { listeners[type] = fn; },
        skipWaiting() {},
        clients: { claim() {} }
    };

    vm.runInNewContext(swSource, sandbox, { filename: 'sw.js' });

    async function dispatchFetch(url, mode = 'cors', method = 'GET') {
        let responded = false;
        let responsePromise = null;
        const event = {
            request: { url, mode, method },
            respondWith(p) {
                responded = true;
                responsePromise = Promise.resolve(p);
            }
        };
        listeners.fetch(event);
        const response = responded ? await responsePromise : null;
        return { responded, response };
    }

    return { dispatchFetch, cachePutCalls, matchCalls, fetchCalls, makeResponse, store };
}

async function run() {
    // 1. /api/bkk requests must bypass SW completely (no respondWith, no cache write)
    {
        const h = createHarness();
        const r1 = await h.dispatchFetch('https://bmemap.hu/api/bkk?lat=47.479000&lon=19.054000&mode=TRAM');
        const r2 = await h.dispatchFetch('https://bmemap.hu/api/bkk?lat=47.477000&lon=19.059000&mode=BUS');
        assert.strictEqual(r1.responded, false, '/api/bkk TRAM should bypass SW');
        assert.strictEqual(r2.responded, false, '/api/bkk BUS should bypass SW');
        assert.strictEqual(h.cachePutCalls.length, 0, '/api/bkk must never be written to SW cache');
        console.log('PASS 1: /api/bkk requests bypass Service Worker');
    }

    // 2. MOL Bubi GBFS live status must bypass SW completely
    {
        const h = createHarness();
        const r = await h.dispatchFetch('https://gbfs.urbansharing.com/molbubi.hu/station_status.json');
        assert.strictEqual(r.responded, false, 'MOL Bubi GBFS should bypass SW');
        assert.strictEqual(h.cachePutCalls.length, 0, 'MOL Bubi GBFS must never be written to SW cache');
        console.log('PASS 2: MOL Bubi GBFS bypasses Service Worker');
    }

    // 3. Own versioned JS/CSS assets still match cache with ignoreSearch: true
    {
        const h = createHarness();
        h.store.set('https://bmemap.hu/app.js', h.makeResponse('cached:app.js'));
        const r = await h.dispatchFetch('https://bmemap.hu/app.js?v=184');
        assert.strictEqual(r.responded, true, 'app.js?v=184 should be handled by SW');
        assert.strictEqual(r.response.body, 'cached:app.js', 'app.js?v=184 should match cached app.js via ignoreSearch');
        assert.strictEqual(h.matchCalls[0].ignoreSearch, true, 'ignoreSearch should be true for own .js');
        console.log('PASS 3: Versioned own .js/.css still uses ignoreSearch');
    }

    // 4. Non-JS/CSS query-string URLs do NOT collide via ignoreSearch
    {
        const h = createHarness();
        h.store.set('https://bmemap.hu/data/campus_pois.json', h.makeResponse('cached:base'));
        const r = await h.dispatchFetch('https://bmemap.hu/data/campus_pois.json?x=1');
        assert.strictEqual(r.responded, true, 'JSON asset should be handled by SW');
        assert.strictEqual(h.matchCalls[0].ignoreSearch, false, 'ignoreSearch should be false for .json');
        assert.strictEqual(r.response.body, 'network:https://bmemap.hu/data/campus_pois.json?x=1', 'Query-string JSON must not match base cache entry');
        console.log('PASS 4: Non-JS/CSS query params do not collide in cache');
    }

    console.log('ALL SW LIVE-DATA REGRESSION TESTS PASSED');
}

run().catch((err) => {
    console.error('TEST FAILED:', err);
    process.exit(1);
});
