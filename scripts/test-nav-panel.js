/**
 * Unit & Integration Test Suite for #6 (Better Navigation Panel)
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const vm = require('vm');

const rootDir = path.join(__dirname, '..');
const appJs = fs.readFileSync(path.join(rootDir, 'app.js'), 'utf8');
const indexHtml = fs.readFileSync(path.join(rootDir, 'index.html'), 'utf8');
const styleCss = fs.readFileSync(path.join(rootDir, 'style.css'), 'utf8');
const huLocale = JSON.parse(fs.readFileSync(path.join(rootDir, 'locales/hu.json'), 'utf8'));
const enLocale = JSON.parse(fs.readFileSync(path.join(rootDir, 'locales/en.json'), 'utf8'));

let passed = 0;
let failed = 0;

function test(name, fn) {
    try {
        fn();
        console.log(`  ✅ PASS: ${name}`);
        passed++;
    } catch (e) {
        console.error(`  ❌ FAIL: ${name}\n     ${e.message}`);
        failed++;
    }
}

// Helper to extract a snippet from app.js between markers
function extractSection(startMarker, endMarker) {
    const startIdx = appJs.indexOf(startMarker);
    if (startIdx === -1) throw new Error(`Marker not found: ${startMarker}`);
    const endIdx = endMarker ? appJs.indexOf(endMarker, startIdx) : appJs.length;
    if (endIdx === -1) throw new Error(`End marker not found: ${endMarker}`);
    return appJs.slice(startIdx, endIdx);
}

// Create a lightweight sandbox with the NavPanel & endpoint helpers
function createSandbox(overrides = {}) {
    const historyCalls = [];
    let historyState = null;
    const toasts = [];
    const startNavCalls = [];
    const clearRouteCalls = [];
    const openSheetCalls = [];
    const closeSheetCalls = [];
    const alertCalls = [];
    let desktopMode = false;

    const makeEl = (id = '') => {
        const classes = new Set();
        const el = {
            id,
            hidden: false,
            value: '',
            innerHTML: '',
            textContent: '',
            style: {},
            dataset: {},
            children: [],
            classList: {
                add: (...c) => c.forEach(x => classes.add(x)),
                remove: (...c) => c.forEach(x => classes.delete(x)),
                toggle: (c, f) => (f === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : (f ? classes.add(c) : classes.delete(c))),
                contains: (c) => classes.has(c)
            },
            setAttribute: () => {},
            addEventListener: () => {},
            focus: () => {},
            blur: () => {},
            select: () => {},
            contains: () => false,
            appendChild: (c) => { el.children.push(c); return c; },
            querySelector: () => makeEl(),
            querySelectorAll: () => [],
            closest: () => null
        };
        return el;
    };

    const elements = {
        'nav-card': makeEl('nav-card'),
        'nav-peek-bar': makeEl('nav-peek-bar'),
        'nav-input-source': makeEl('nav-input-source'),
        'nav-input-target': makeEl('nav-input-target'),
        'nav-results': makeEl('nav-results'),
        'nav-options-menu': makeEl('nav-options-menu'),
        'nav-pick-hint': makeEl('nav-pick-hint'),
        'bottom-sheet': makeEl('bottom-sheet'),
        'sheet-title': makeEl('sheet-title'),
        'sheet-sub': makeEl('sheet-sub'),
        'sheet-scroll-content': makeEl('sheet-scroll-content'),
        'room-data-container': makeEl('room-data-container'),
        'gallery-container': makeEl('gallery-container'),
        'nav-itinerary': makeEl('nav-itinerary')
    };

    const sandbox = {
        console,
        setTimeout: (fn) => { fn(); return 1; },
        clearTimeout: () => {},
        APP_SETTINGS: { elevatorMode: 'balanced', toiletAccessible: false },
        IS_EMBED_MODE: false,
        currentBuildingKey: 'Q',
        currentLevel: '0',
        activeNavSource: null,
        activeNavTarget: null,
        mainEntranceNode: { lat: 47.473, lon: 19.059, level: '0', properties: { entrance: 'main' } },
        userFavorites: [],
        escapeHTML: (s) => String(s || ''),
        t: (key, params = {}) => {
            const parts = key.split('.');
            let cur = huLocale;
            for (const p of parts) cur = cur && cur[p];
            if (typeof cur !== 'string') return key;
            return cur.replace(/\{(\w+)\}/g, (_, k) => (params[k] !== undefined ? params[k] : `{${k}}`));
        },
        getBuildingName: (b) => `${b} épület`,
        formatFeatureName: (f) => (f && f.properties && (f.properties.name || f.properties.ref)) || (f && (f.name || f.ref)) || 'Hely',
        getLevelsFromFeature: (f) => [(f && f.properties && f.properties.level) || '0'],
        getCanonicalRoomCode: (p) => (p && p.ref) || null,
        isDesktopSidePanel: () => desktopMode,
        setDesktopMode: (v) => { desktopMode = v; },
        showToast: (msg) => toasts.push(msg),
        alert: (msg) => alertCalls.push(msg),
        startNavigation: (t, f, o) => startNavCalls.push({ t, f, o }),
        clearRouteDataOnly: (o) => clearRouteCalls.push(o || {}),
        openSheet: (f, a, o) => openSheetCalls.push({ f, a, o }),
        closeSheet: () => closeSheetCalls.push(true),
        updateSheetForNavigation: () => {},
        drawSelectedHighlight: () => {},
        syncSheetLayoutForViewport: () => {},
        collapseToPeek: () => {},
        changeBuilding: () => {},
        collectSearchHits: () => [],
        buildSearchResultRow: () => makeEl(),
        document: {
            body: makeEl('body'),
            activeElement: null,
            getElementById: (id) => elements[id] || null,
            querySelector: () => makeEl(),
            querySelectorAll: () => [],
            createElement: (tag) => makeEl(tag),
            addEventListener: () => {}
        },
        window: {
            history: {
                get state() { return historyState; },
                pushState: (st) => { historyState = st; historyCalls.push({ op: 'pushState', st }); },
                back: () => { historyCalls.push({ op: 'back' }); historyState = null; }
            },
            addEventListener: () => {}
        },
        _spies: { historyCalls, toasts, startNavCalls, clearRouteCalls, openSheetCalls, closeSheetCalls, alertCalls },
        ...overrides
    };

    const code = extractSection('function isMainEntranceFeature(', 'function resolveNearbyRoomContext(');
    vm.runInNewContext(code, sandbox);
    sandbox.NavPanel = sandbox.window.NavPanel;
    return sandbox;
}

console.log('================================================================');
console.log('🚀 BME_nav BETTER NAVIGATION PANEL (#6) TEST SUITE');
console.log('================================================================\n');

// 1. Endpoint model
test('1. Endpoint model: main entrance, wheelchair, remote, custom pin', () => {
    const sb = createSandbox();
    const ep = sb.makeMainEntranceEndpoint('Q');
    assert.strictEqual(ep.kind, 'main_entrance');
    assert.strictEqual(ep.icon, 'door_front');
    assert.strictEqual(ep.buildingKey, 'Q');

    sb.APP_SETTINGS.elevatorMode = 'wheelchair';
    const accEp = sb.makeMainEntranceEndpoint('Q');
    assert.strictEqual(accEp.icon, 'accessible');

    const remoteEp = sb.makeRemoteEndpoint({ id: 'way/1', _buildingKey: 'K', properties: { ref: 'K150', level: '2' } });
    assert.strictEqual(remoteEp.kind, 'remote');
    assert.strictEqual(remoteEp.buildingKey, 'K');
    assert.strictEqual(remoteEp.remote.autoTerm, 'K150');

    const pinFeat = { id: 'pin1', _isCustomPin: true, geometry: { type: 'Point', coordinates: [19.05, 47.47] }, properties: { _isCustomPin: true, level: '1' } };
    const pinEp = sb.toNavEndpoint(pinFeat);
    assert.strictEqual(pinEp.kind, 'coord');
    assert.strictEqual(pinEp.icon, 'push_pin');
});

// 2. State machine
test('2. State machine: open editing -> routed -> clearField', () => {
    const sb = createSandbox();
    const roomA = { id: 'rA', properties: { ref: 'QA1', level: '1' } };
    const roomB = { id: 'rB', properties: { ref: 'QB2', level: '2' } };

    sb.NavPanel.open({ source: roomA, target: null, activeField: 'target' });
    assert.strictEqual(sb.NavPanel.phase, 'editing');
    assert.strictEqual(sb.NavPanel.activeField, 'target');

    sb.NavPanel.setEndpoint('target', roomB);
    assert.strictEqual(sb._spies.startNavCalls.length, 1);

    sb.NavPanel.onRouteRendered(roomA, roomB, { time: 2, dist: 100 }, []);
    assert.strictEqual(sb.NavPanel.phase, 'routed');

    sb.NavPanel.clearField('target');
    assert.strictEqual(sb.NavPanel.phase, 'editing');
    assert.strictEqual(sb.NavPanel.activeField, 'target');
    assert.strictEqual(sb.NavPanel.target, null);
});

// 3. Swap
test('3. swap() swaps endpoints and supports main_entrance as target', () => {
    const sb = createSandbox();
    const roomA = { id: 'rA', properties: { ref: 'QA1', level: '1' } };
    sb.NavPanel.open({ source: sb.makeMainEntranceEndpoint('Q'), target: roomA });
    sb._spies.startNavCalls.length = 0;

    sb.NavPanel.swap();
    assert.strictEqual(sb.NavPanel.source.id, 'rA');
    assert.strictEqual(sb.NavPanel.target.kind, 'main_entrance');
    assert.strictEqual(sb._spies.startNavCalls.length, 1);
    assert.strictEqual(sb._spies.startNavCalls[0].t.id, 'main_entrance_virtual');
});

// 4. Cross-building
test('4. Cross-building enters crossBuilding phase without calling startNavigation', () => {
    const sb = createSandbox();
    const roomQ = { id: 'rQ', properties: { ref: 'Q1', level: '0' } };
    const remoteK = sb.makeRemoteEndpoint({ id: 'way/k', _buildingKey: 'K', properties: { ref: 'K100', level: '1' } });

    sb.NavPanel.open({ source: roomQ, target: remoteK });
    assert.strictEqual(sb.NavPanel.phase, 'crossBuilding');
    assert.strictEqual(sb._spies.startNavCalls.length, 0);
});

// 5. handleMapPick
test('5. handleMapPick fills activeField, rejects building, enters peek on 3rd room', () => {
    const sb = createSandbox();
    const roomA = { id: 'rA', properties: { ref: 'QA1', level: '1' } };
    const roomB = { id: 'rB', properties: { ref: 'QB2', level: '2' } };
    const roomC = { id: 'rC', properties: { ref: 'QC3', level: '1' } };
    const bldg = { id: 'campus_K', properties: { _isBuilding: true } };

    sb.NavPanel.open({ source: roomA, target: null, activeField: 'target' });
    assert.strictEqual(sb.NavPanel.handleMapPick(bldg), true);
    assert.strictEqual(sb._spies.toasts.length, 1);
    assert.strictEqual(sb.NavPanel.target, null);

    assert.strictEqual(sb.NavPanel.handleMapPick(roomB), true);
    sb.NavPanel.onRouteRendered(roomA, roomB, { time: 1, dist: 50 }, []);

    // Endpoint click returns false
    assert.strictEqual(sb.NavPanel.handleMapPick(roomB), false);
    // 3rd room enters peek
    assert.strictEqual(sb.NavPanel.handleMapPick(roomC), true);
    assert.strictEqual(sb.NavPanel.phase, 'peek');
    assert.strictEqual(sb.NavPanel.peekFeature, roomC);
});

// 6. handleBack cascade
test('6. handleBack cascades: options -> activeField -> peek -> collapse -> close', () => {
    const sb = createSandbox();
    sb.setDesktopMode(false);
    const roomA = { id: 'rA', properties: { ref: 'QA1', level: '1' } };
    const roomB = { id: 'rB', properties: { ref: 'QB2', level: '2' } };
    const roomC = { id: 'rC', properties: { ref: 'QC3', level: '1' } };

    sb.NavPanel.open({ source: roomA, target: roomB });
    sb.NavPanel.onRouteRendered(roomA, roomB, { time: 1, dist: 50 }, []);
    sb.NavPanel.expand();
    sb.NavPanel.enterPeek(roomC);
    sb.NavPanel.activateField('source');
    sb.NavPanel.toggleOptions();

    assert.strictEqual(sb.NavPanel.handleBack(), true); // closes options
    assert.strictEqual(sb.NavPanel._optionsOpen, false);

    assert.strictEqual(sb.NavPanel.handleBack(), true); // deactivates field
    assert.strictEqual(sb.NavPanel.activeField, null);

    assert.strictEqual(sb.NavPanel.handleBack(), true); // exits peek
    assert.strictEqual(sb.NavPanel.phase, 'routed');

    assert.strictEqual(sb.NavPanel.handleBack(), true); // collapses to pill on mobile
    assert.strictEqual(sb.NavPanel.collapsed, true);

    assert.strictEqual(sb.NavPanel.handleBack(), true); // closes nav panel
    assert.strictEqual(sb.NavPanel.phase, 'closed');
});

// 7. History
test('7. History: open pushes bmeNav state, close calls history.back()', () => {
    const sb = createSandbox();
    const roomA = { id: 'rA', properties: { ref: 'QA1', level: '1' } };
    sb.NavPanel.open({ source: roomA, target: null });
    assert.strictEqual(sb._spies.historyCalls.length, 1);
    assert.strictEqual(sb._spies.historyCalls[0].op, 'pushState');
    assert.strictEqual(sb._spies.historyCalls[0].st.bmeNav, true);

    sb.NavPanel.close();
    assert.strictEqual(sb._spies.historyCalls[1].op, 'back');
});

// 8. Inline error handling
test('8. onRouteFailed sets error phase without alert()', () => {
    const sb = createSandbox();
    const roomA = { id: 'rA', properties: { ref: 'QA1', level: '1' } };
    sb.NavPanel.open({ source: roomA, target: roomA });
    assert.strictEqual(sb.NavPanel.phase, 'error');
    assert.strictEqual(sb.NavPanel.lastError.reason, 'same_endpoint');
    assert.strictEqual(sb._spies.alertCalls.length, 0);
});

// 9. refreshMainEntrance on mode change
test('9. refreshMainEntrance updates main_entrance label/icon for wheelchair mode', () => {
    const sb = createSandbox();
    const roomA = { id: 'rA', properties: { ref: 'QA1', level: '1' } };
    sb.NavPanel.open({ source: sb.makeMainEntranceEndpoint('Q'), target: roomA });
    assert.strictEqual(sb.NavPanel.source.icon, 'door_front');

    sb.APP_SETTINGS.elevatorMode = 'wheelchair';
    sb.NavPanel.refreshMainEntrance();
    assert.strictEqual(sb.NavPanel.source.icon, 'accessible');
});

// 10. Embed mode
test('10. Embed mode: NavPanel.open is a no-op', () => {
    const sb = createSandbox({ IS_EMBED_MODE: true });
    const roomA = { id: 'rA', properties: { ref: 'QA1', level: '1' } };
    sb.NavPanel.open({ source: roomA, target: null });
    assert.strictEqual(sb.NavPanel.phase, 'closed');
});

// 11. i18n parity & references
test('11. i18n: hu.json and en.json nav_panel keys match and all app.js references exist', () => {
    const huKeys = Object.keys(huLocale.nav_panel || {}).sort();
    const enKeys = Object.keys(enLocale.nav_panel || {}).sort();
    assert.deepStrictEqual(huKeys, enKeys);
    assert.ok(huKeys.length >= 30, 'Expected at least 30 nav_panel i18n keys');

    const matches = appJs.matchAll(/t\(['"]nav_panel\.([a-z0-9_]+)['"]/g);
    for (const m of matches) {
        const key = m[1];
        assert.ok(huLocale.nav_panel[key], `Missing hu.json nav_panel.${key}`);
        assert.ok(enLocale.nav_panel[key], `Missing en.json nav_panel.${key}`);
    }
});

// 12. Regression checks
test('12. Regression: no pendingNavSource writes in app.js, markup & CSS present', () => {
    assert.strictEqual(/pendingNavSource\s*=/.test(appJs), false, 'Found leftover pendingNavSource assignment in app.js');
    assert.ok(indexHtml.includes('id="nav-card"'), 'index.html missing #nav-card');
    assert.ok(indexHtml.includes('btn-set-target') && indexHtml.includes('btn-set-source'), 'index.html missing peek buttons');
    assert.ok(indexHtml.includes('NavPanel.handleBackButtonClick()'), 'index.html missing handleBackButtonClick');
    assert.ok(styleCss.includes('.nav-card') && styleCss.includes('.nav-card-pill') && styleCss.includes('.nav-peek'), 'style.css missing nav card rules');
    assert.ok(styleCss.includes('body.nav-active #bottom-sheet:not(.nav-peek) .sheet-header .btn-close'), 'style.css missing desktop X hide rule');
});

// 13. Unnamed rooms / POIs / id === 0
test('13. Unnamed rooms, POIs, and id=0 features resolve non-empty name & stable id', () => {
    const sb = createSandbox({
        formatFeatureName: (p) => (p && (p.name || p.ref)) || '',
        getToiletInfo: (f) => (f && f.properties && f.properties.amenity === 'toilets' ? { name: 'Mosdó', ref: '' } : null),
        getHungarianType: (p) => (p && p.room === 'yes' ? 'Helyiség' : 'Hely')
    });

    const unnamedRoom = { id: 0, properties: { room: 'yes', level: '1' } };
    const epRoom = sb.toNavEndpoint(unnamedRoom);
    assert.strictEqual(epRoom.id, 0);
    assert.strictEqual(epRoom.name, 'Helyiség');

    const toilet = { id: 'node/42', properties: { amenity: 'toilets', level: '0' } };
    const epToilet = sb.toNavEndpoint(toilet);
    assert.strictEqual(epToilet.name, 'Mosdó');
    assert.strictEqual(epToilet.icon, 'wc');

    // Routing works between unnamed room and toilet
    sb.NavPanel.open({ source: epRoom, target: epToilet });
    assert.strictEqual(sb._spies.startNavCalls.length, 1);
});

// 14. handleBackButtonClick: mobile cascades, desktop closes immediately
test('14. handleBackButtonClick: mobile cascades via handleBack, desktop closes immediately', () => {
    const sb = createSandbox();
    const roomA = { id: 'rA', properties: { ref: 'QA1', level: '1' } };
    const roomB = { id: 'rB', properties: { ref: 'QB2', level: '2' } };

    // Mobile: cascades (options -> stays active)
    sb.setDesktopMode(false);
    sb.NavPanel.open({ source: roomA, target: roomB });
    sb.NavPanel.onRouteRendered(roomA, roomB, { time: 1, dist: 50 }, []);
    sb.NavPanel.toggleOptions();
    sb.NavPanel.handleBackButtonClick();
    assert.strictEqual(sb.NavPanel._optionsOpen, false);
    assert.strictEqual(sb.NavPanel.isActive(), true);

    // Desktop: closes immediately even if options are open
    sb.setDesktopMode(true);
    sb.NavPanel.toggleOptions();
    sb.NavPanel.handleBackButtonClick();
    assert.strictEqual(sb._spies.historyCalls.some(c => c.op === 'back'), true);
});

// 15. buildRouteSummarySubtitle
test('15. buildRouteSummarySubtitle formats same-level, stairs, elevator, mixed, and bridge routes', () => {
    const sb = createSandbox();
    assert.strictEqual(sb.buildRouteSummarySubtitle([]), 'Azonos szinten');
    assert.strictEqual(sb.buildRouteSummarySubtitle([{ icon: 'stairs' }]), 'Lépcsőn át');
    assert.strictEqual(sb.buildRouteSummarySubtitle([{ icon: 'elevator' }]), 'Lifttel');
    assert.strictEqual(sb.buildRouteSummarySubtitle([{ icon: 'stairs' }, { icon: 'elevator' }]), 'Lépcsőn és lifttel');
    assert.strictEqual(
        sb.buildRouteSummarySubtitle([{ type: 'bridge', text: 'Sétálj át a(z) Sóhajok Hídján' }, { icon: 'elevator' }]),
        'Sóhajok Hídján át • Lifttel'
    );
});

// 16. Multi-route model & selectRoute + peek bar visibility
test('16. Multi-route selectRoute and desktop peek bar visibility', () => {
    const sb = createSandbox();
    const roomA = { id: 'rA', properties: { ref: 'QA1', level: '1' } };
    const roomB = { id: 'rB', properties: { ref: 'QB2', level: '2' } };
    const roomC = { id: 'rC', properties: { ref: 'QC3', level: '1' } };

    sb.NavPanel.open({ source: roomA, target: roomB });
    sb.NavPanel.onRouteRendered(roomA, roomB, { time: 2, dist: 120 }, [{ icon: 'stairs' }]);
    assert.strictEqual(sb.NavPanel.routes.length, 1);
    assert.strictEqual(sb.NavPanel.selectedRouteIndex, 0);

    // Simulate a second alternative route
    sb.NavPanel.routes.push({ id: 'alt', stats: { time: 3, dist: 145 }, itinerary: [{ icon: 'elevator' }], sourceFeature: roomA, targetFeature: roomB, viaText: 'Lifttel' });
    sb.NavPanel.selectRoute(1);
    assert.strictEqual(sb.NavPanel.selectedRouteIndex, 1);
    assert.strictEqual(sb.NavPanel.lastRoute.id, 'alt');

    // Peek bar shows on enterPeek and hides on exitPeek
    sb.NavPanel.enterPeek(roomC);
    assert.strictEqual(sb.document.getElementById('nav-peek-bar').hidden, false);
    sb.NavPanel.exitPeek();
    assert.strictEqual(sb.document.getElementById('nav-peek-bar').hidden, true);
});

// 17. UX v2 HTML & CSS presence
test('17. UX v2 HTML & CSS: peek bar, scrollable action bar, route-card & timeline', () => {
    assert.ok(indexHtml.includes('id="nav-peek-bar"'), 'index.html missing #nav-peek-bar');
    assert.ok(indexHtml.includes('action-buttons-scroll'), 'index.html missing .action-buttons-scroll');
    assert.ok(indexHtml.includes('id="btn-share-action"'), 'index.html missing #btn-share-action');
    assert.ok(styleCss.includes('.nav-peek-bar'), 'style.css missing .nav-peek-bar');
    assert.ok(styleCss.includes('.route-card') && styleCss.includes('.route-timeline'), 'style.css missing route-card/timeline');
});

// 18. Visual polish: speed class, btn-nearby pill fix, desktop peek X, no timeline chevron
test('18. Visual polish: getRouteSpeedClass, btn-nearby pill, desktop peek X, no chevron', () => {
    const sb = createSandbox();
    assert.strictEqual(sb.getRouteSpeedClass(2, 2), 'speed-fast');
    assert.strictEqual(sb.getRouteSpeedClass(2.15, 2), 'speed-fast');
    assert.strictEqual(sb.getRouteSpeedClass(2.4, 2), 'speed-medium');
    assert.strictEqual(sb.getRouteSpeedClass(3.0, 2), 'speed-slow');

    assert.ok(styleCss.includes('#bottom-sheet .action-buttons-scroll .btn-nearby'), 'style.css missing btn-nearby pill override');
    assert.ok(styleCss.includes('.route-card-time.speed-fast'), 'style.css missing speed-fast color');
    assert.ok(styleCss.includes('body.nav-active #bottom-sheet.nav-peek .btn-close'), 'style.css missing desktop peek X offset');
    assert.strictEqual(appJs.includes('timeline-step-chevron'), false, 'app.js should not render timeline chevrons');
});

console.log('\n================================================================');
console.log(`📊 NAV PANEL TEST RESULTS: ${passed} PASSED, ${failed} FAILED`);
console.log('================================================================');
if (failed > 0) process.exit(1);
