/**
 * Unit tests for Issue #12: non-intrusive GPS auto building switch.
 * Run with: node scripts/test-auto-building-switch.js
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const appJs = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');

// Extract the auto-building-switch block from app.js
const startMarker = 'function setAutoBuildingSwitchMode(enabled)';
const endMarker = 'function getBuildingName(key)';
const startIdx = appJs.indexOf(startMarker);
const endIdx = appJs.indexOf(endMarker);
assert(startIdx !== -1 && endIdx !== -1, 'Could not locate auto building switch block in app.js');
const snippet = appJs.slice(startIdx, endIdx);

function createHarness(opts = {}) {
    let now = 10000;
    const calls = {
        changeBuilding: [],
        showToast: [],
        getCurrentPosition: 0,
        permissionQueries: 0,
        updateSettingsUI: 0
    };

    const classSet = new Set();
    const pillEl = {
        classList: {
            add: (c) => classSet.add(c),
            remove: (c) => classSet.delete(c),
            toggle: (c, force) => (force ? classSet.add(c) : classSet.delete(c)),
            contains: (c) => classSet.has(c)
        }
    };
    const textEl = { innerText: '' };
    const actionBtn = { innerText: '', onclick: null };
    const announcementPillEl = {
        classList: { contains: () => Boolean(opts.announcementVisible) }
    };
    const docListeners = {};

    let geoSuccessCb = null;
    let geoErrorCb = null;
    const storage = {};

    const sandbox = {
        console,
        Date: { now: () => now },
        setTimeout: (fn) => { sandbox._lastTimerFn = fn; return 1; },
        clearTimeout: () => {},
        URLSearchParams,
        localStorage: {
            setItem: (k, v) => { storage[k] = v; },
            getItem: (k) => storage[k] ?? null
        },
        window: {
            location: { search: opts.search || '' }
        },
        document: {
            addEventListener: (evt, fn) => { docListeners[evt] = fn; },
            getElementById: (id) => {
                if (id === 'building-suggest-pill') return pillEl;
                if (id === 'building-suggest-pill-text') return textEl;
                if (id === 'building-suggest-pill-action-btn') return actionBtn;
                if (id === 'announcement-pill') return announcementPillEl;
                return null;
            }
        },
        navigator: {
            userAgent: opts.userAgent || 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)',
            permissions: opts.noPermissionsApi ? undefined : {
                query: () => {
                    calls.permissionQueries++;
                    return Promise.resolve({ state: opts.permissionState || 'granted' });
                }
            },
            geolocation: {
                getCurrentPosition: (success, error) => {
                    calls.getCurrentPosition++;
                    geoSuccessCb = success;
                    geoErrorCb = error;
                }
            }
        },
        turf: {
            point: (coords) => coords,
            distance: (a, b) => {
                // Simple haversine in km
                const toRad = (d) => (d * Math.PI) / 180;
                const dLat = toRad(b[1] - a[1]);
                const dLon = toRad(b[0] - a[0]);
                const lat1 = toRad(a[1]);
                const lat2 = toRad(b[1]);
                const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
                return 6371 * 2 * Math.asin(Math.sqrt(h));
            }
        },
        BUILDINGS: {
            K: { center: [47.4813, 19.0555], name: 'K Épület' },
            Q: { center: [47.4733, 19.0598], name: 'Q Épület' }
        },
        currentBuildingKey: opts.currentBuildingKey || 'K',
        APP_SETTINGS: { autoBuildingSwitch: opts.autoBuildingSwitch !== false },
        activeRouteData: opts.activeRouteData || null,
        selectedFeature: opts.selectedFeature || null,
        NavPanel: { isActive: () => Boolean(opts.navPanelActive) },
        getBuildingName: (k) => `${k} Épület`,
        t: (key, params) => {
            if (key === 'building_suggest.nearby') return `A(z) ${params.building} közelében vagy`;
            if (key === 'building_suggest.switch') return 'Váltás';
            if (key === 'toasts.building_detected') return `${params.building} észlelve`;
            return key;
        },
        showToast: (msg) => calls.showToast.push(msg),
        changeBuilding: (k) => calls.changeBuilding.push(k),
        updateSettingsUI: () => calls.updateSettingsUI++
    };

    vm.createContext(sandbox);
    vm.runInContext(snippet, sandbox);

    return {
        sandbox,
        calls,
        pillEl,
        textEl,
        actionBtn,
        docListeners,
        advanceTime: (ms) => { now += ms; },
        triggerGeo: (lat, lon, accuracy = 25) => {
            assert(geoSuccessCb, 'Expected geolocation.getCurrentPosition to have been called');
            geoSuccessCb({ coords: { latitude: lat, longitude: lon, accuracy } });
        },
        triggerGeoError: (msg = 'User denied') => {
            assert(geoErrorCb, 'Expected geolocation error callback');
            geoErrorCb({ message: msg });
        }
    };
}

async function runTests() {
    // 1. Respects ?building=Q URL param
    {
        const h = createHarness({ search: '?building=Q' });
        h.sandbox.detectClosestBuilding();
        await Promise.resolve();
        assert.strictEqual(h.calls.getCurrentPosition, 0, 'Should not run GPS when ?building= is present');
        console.log('✅ Test 1 passed: ?building= URL parameter is respected');
    }

    // 2. Does NOT prompt when permission state is "prompt"
    {
        const h = createHarness({ permissionState: 'prompt' });
        h.sandbox.detectClosestBuilding();
        await Promise.resolve();
        assert.strictEqual(h.calls.permissionQueries, 1);
        assert.strictEqual(h.calls.getCurrentPosition, 0, 'Should not call getCurrentPosition when permission is prompt');
        console.log('✅ Test 2 passed: No unsolicited GPS prompt when permission is "prompt"');
    }

    // 3. Fast GPS (<= 2s) + no interaction -> silent switch
    {
        const h = createHarness();
        h.sandbox.detectClosestBuilding();
        await Promise.resolve();
        h.advanceTime(800);
        h.triggerGeo(47.4734, 19.0598, 20); // right at Q building
        assert.deepStrictEqual(h.calls.changeBuilding, ['Q']);
        assert.strictEqual(h.pillEl.classList.contains('visible'), false);
        console.log('✅ Test 3 passed: Fast GPS + idle user triggers silent switch');
    }

    // 4. User interacted before GPS arrived -> shows non-blocking suggestion pill instead of switching
    {
        const h = createHarness();
        h.sandbox.detectClosestBuilding();
        await Promise.resolve();
        h.docListeners.pointerdown(); // user touched screen
        h.advanceTime(500);
        h.triggerGeo(47.4734, 19.0598, 20);
        assert.deepStrictEqual(h.calls.changeBuilding, [], 'Must NOT auto-switch after user interaction');
        assert.strictEqual(h.pillEl.classList.contains('visible'), true, 'Should show suggestion pill');
        assert.strictEqual(h.textEl.innerText, 'A(z) Q Épület közelében vagy');
        // Clicking Switch button switches building and hides pill
        h.actionBtn.onclick();
        assert.deepStrictEqual(h.calls.changeBuilding, ['Q']);
        assert.strictEqual(h.pillEl.classList.contains('visible'), false);
        console.log('✅ Test 4 passed: User interaction suppresses auto-switch and shows actionable pill');
    }

    // 5. Slow GPS (> 2s) -> shows suggestion pill instead of silent switch
    {
        const h = createHarness({ announcementVisible: true });
        h.sandbox.detectClosestBuilding();
        await Promise.resolve();
        h.advanceTime(3200);
        h.triggerGeo(47.4734, 19.0598, 20);
        assert.deepStrictEqual(h.calls.changeBuilding, []);
        assert.strictEqual(h.pillEl.classList.contains('visible'), true);
        assert.strictEqual(h.pillEl.classList.contains('stacked-above-announcement'), true);
        console.log('✅ Test 5 passed: Slow GPS shows stacked suggestion pill');
    }

    // 6. Low accuracy (> 150m) or far distance (> 300m) -> ignored
    {
        const h = createHarness();
        h.sandbox.detectClosestBuilding();
        await Promise.resolve();
        h.triggerGeo(47.4734, 19.0598, 250); // inaccurate
        assert.deepStrictEqual(h.calls.changeBuilding, []);
        assert.strictEqual(h.pillEl.classList.contains('visible'), false);
        console.log('✅ Test 6 passed: Inaccurate GPS (> 150m) is ignored');
    }

    // 7. Disabled in settings -> does not run
    {
        const h = createHarness({ autoBuildingSwitch: false });
        h.sandbox.detectClosestBuilding();
        await Promise.resolve();
        assert.strictEqual(h.calls.getCurrentPosition, 0);
        console.log('✅ Test 7 passed: Respects APP_SETTINGS.autoBuildingSwitch = false');
    }

    // 8. Explicit "Nearest building" action -> switches to closest building
    {
        const h = createHarness({ currentBuildingKey: 'K' });
        h.sandbox.locateAndSwitchToNearestBuilding();
        assert.strictEqual(h.calls.getCurrentPosition, 1);
        h.triggerGeo(47.4734, 19.0598, 25); // Q building
        assert.deepStrictEqual(h.calls.changeBuilding, ['Q']);
        console.log('✅ Test 8 passed: Explicit locateAndSwitchToNearestBuilding switches to Q');
    }

    // 9. Explicit "Nearest building" when already viewing closest building -> toast only, no reload
    {
        const h = createHarness({ currentBuildingKey: 'Q' });
        h.sandbox.locateAndSwitchToNearestBuilding();
        h.triggerGeo(47.4734, 19.0598, 25); // Q building
        assert.deepStrictEqual(h.calls.changeBuilding, []);
        assert(h.calls.showToast.includes('toasts.already_nearest_building'));
        console.log('✅ Test 9 passed: Explicit locateAndSwitchToNearestBuilding skips switch if already nearest');
    }

    // 10. Explicit "Nearest building" when far from campus -> toast only
    {
        const h = createHarness({ currentBuildingKey: 'K' });
        h.sandbox.locateAndSwitchToNearestBuilding();
        h.triggerGeo(47.55, 19.15, 25); // far away
        assert.deepStrictEqual(h.calls.changeBuilding, []);
        assert(h.calls.showToast.includes('toasts.too_far_from_campus'));
        console.log('✅ Test 10 passed: Explicit locateAndSwitchToNearestBuilding handles far-from-campus');
    }

    // 11. Explicit "Nearest building" when GPS denied/error -> toast only
    {
        const h = createHarness({ currentBuildingKey: 'K' });
        h.sandbox.locateAndSwitchToNearestBuilding();
        h.triggerGeoError('Permission denied');
        assert.deepStrictEqual(h.calls.changeBuilding, []);
        assert(h.calls.showToast.includes('toasts.location_unavailable'));
        console.log('✅ Test 11 passed: Explicit locateAndSwitchToNearestBuilding handles GPS error');
    }

    // 12. Explicit "Nearest building" when GPS is inaccurate (> 500m) -> weak signal toast
    {
        const h = createHarness({ currentBuildingKey: 'K' });
        h.sandbox.locateAndSwitchToNearestBuilding();
        h.triggerGeo(47.50, 19.05, 1500); // IP-based inaccurate fix
        assert.deepStrictEqual(h.calls.changeBuilding, []);
        assert(h.calls.showToast.includes('toasts.location_inaccurate'));
        console.log('✅ Test 12 passed: Explicit locateAndSwitchToNearestBuilding flags weak/inaccurate GPS');
    }

    console.log('\n🎉 All 12 auto-building-switch tests passed!');
}

runTests().catch((err) => {
    console.error('❌ Test failed:', err);
    process.exit(1);
});
