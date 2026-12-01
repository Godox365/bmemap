/**
 * Unit & Integration Test Suite for #2 (Multi-building navigation support)
 * Runs against real BME GeoJSON files + generated data/campus_paths.json.
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const vm = require('vm');

const rootDir = path.join(__dirname, '..');
const appJs = fs.readFileSync(path.join(rootDir, 'app.js'), 'utf8');
const dataDir = path.join(rootDir, 'data');

const kData = JSON.parse(fs.readFileSync(path.join(dataDir, 'k_epulet.json'), 'utf8'));
const qData = JSON.parse(fs.readFileSync(path.join(dataDir, 'q_epulet.json'), 'utf8'));
const iData = JSON.parse(fs.readFileSync(path.join(dataDir, 'i_epulet.json'), 'utf8'));
const eData = JSON.parse(fs.readFileSync(path.join(dataDir, 'e_epulet.json'), 'utf8'));
const ktData = JSON.parse(fs.readFileSync(path.join(dataDir, 'kt_epulet.json'), 'utf8'));
const campusBuildings = JSON.parse(fs.readFileSync(path.join(dataDir, 'campus_buildings.json'), 'utf8'));
const campusPaths = JSON.parse(fs.readFileSync(path.join(dataDir, 'campus_paths.json'), 'utf8'));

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

function extractBetween(startMarker, endMarker) {
    const startIdx = appJs.indexOf(startMarker);
    if (startIdx === -1) throw new Error(`Start marker not found: ${startMarker}`);
    const endIdx = endMarker ? appJs.indexOf(endMarker, startIdx) : appJs.length;
    if (endIdx === -1) throw new Error(`End marker not found: ${endMarker}`);
    return appJs.slice(startIdx, endIdx);
}

// Lightweight Turf shim for centroid & polygonToLine (enough for real GeoJSON routing tests)
const turfShim = {
    centroid(feat) {
        const pts = [];
        const walk = (c) => {
            if (typeof c[0] === 'number') pts.push(c);
            else c.forEach(walk);
        };
        walk(feat.geometry.coordinates);
        let sx = 0, sy = 0;
        for (const p of pts) { sx += p[0]; sy += p[1]; }
        return { type: 'Feature', geometry: { type: 'Point', coordinates: [sx / pts.length, sy / pts.length] } };
    },
    point(coords) { return { type: 'Feature', geometry: { type: 'Point', coordinates: coords } }; },
    polygon(coords) { return { type: 'Feature', geometry: { type: 'Polygon', coordinates: coords } }; },
    multiPolygon(coords) { return { type: 'Feature', geometry: { type: 'MultiPolygon', coordinates: coords } }; },
    polygonToLine(poly) {
        const ring = poly.geometry.type === 'Polygon' ? poly.geometry.coordinates[0] : poly.geometry.coordinates[0][0];
        return { type: 'Feature', geometry: { type: 'LineString', coordinates: ring } };
    },
    pointToLineDistance(pt, line) {
        const [lon, lat] = pt.geometry.coordinates;
        const coords = line.geometry.coordinates;
        let minD = Infinity;
        const cosLat = Math.cos(lat * Math.PI / 180);
        for (let i = 0; i < coords.length - 1; i++) {
            const [lon1, lat1] = coords[i];
            const [lon2, lat2] = coords[i + 1];
            const ax = (lon1 - lon) * 111139 * cosLat, ay = (lat1 - lat) * 111139;
            const bx = (lon2 - lon) * 111139 * cosLat, by = (lat2 - lat) * 111139;
            const dx = bx - ax, dy = by - ay;
            const lenSq = dx * dx + dy * dy;
            const t = lenSq > 1e-12 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / lenSq)) : 0;
            const d = Math.hypot(ax + t * dx, ay + t * dy);
            if (d < minD) minD = d;
        }
        return minD;
    }
};

function createRoutingSandbox() {
    const dualCtxCode = extractBetween('function getDualBuildingRenderContext(', 'function updateCampusLayersFilter(');
    const fastDistCode = extractBetween('function fastDistMeters(', 'function pointInPoly(');
    const keyCode = extractBetween('function toKey(', 'function getLevelsFromFeature(');
    const levelsCode = extractBetween('function getLevelsFromFeature(', 'function alignMapToBuildingCenter(');
    const statsCode = extractBetween('function calculateRouteStats(', 'function generateItinerary(');
    const minHeapAndEngine = extractBetween('class MinHeap {', '// === ÚTVONAL ELEMZŐ');

    const ctx = {
        console,
        Math,
        Set,
        Map,
        Array,
        Object,
        Number,
        String,
        Boolean,
        parseFloat,
        parseInt,
        isNaN,
        Infinity,
        PRECISION: 6,
        turf: turfShim,
        BUILDINGS: { K: {}, I: {}, Q: {}, E: {}, R: {}, KT: {} },
        APP_SETTINGS: { elevatorMode: 'balanced' },
        _buildingGraphCache: new Map(),
        _outdoorGraphCache: new Map(),
        _buildingJsonCache: new Map([['K', kData], ['Q', qData], ['I', iData]]),
        _activeMultiBuildingRoute: null,
        currentBuildingKey: 'Q',
        campusGeoJsonData: campusBuildings,
        campusPathsData: campusPaths,
        getBuildingName: (k) => `${k} épület`,
        t: (key, params) => {
            if (key === 'nav_panel.exit_building') return `Menj ki a(z) ${params.building} épületből`;
            if (key === 'nav_panel.enter_building') return `Lépj be a(z) ${params.building} épületbe`;
            if (key === 'nav_panel.outdoor_walk') return `Sétálj a(z) ${params.target} felé (~${params.dist} m)`;
            if (key === 'nav_panel.outdoor_walk_to_point') return `Kültéri séta (~${params.dist} m)`;
            return key;
        }
    };

    vm.createContext(ctx);
    vm.runInContext(
        [dualCtxCode, fastDistCode, keyCode, levelsCode, statsCode, minHeapAndEngine].join('\n\n'),
        ctx
    );
    return ctx;
}

console.log('================================================================');
console.log('🚀 BME_nav MULTI-BUILDING NAVIGATION (#2) TEST SUITE');
console.log('================================================================\n');

const sb = createRoutingSandbox();

test('1. campus_paths.json is valid, non-empty compact GeoJSON', () => {
    assert.strictEqual(campusPaths.type, 'FeatureCollection');
    assert.ok(campusPaths.features.length > 500, `Expected >500 segments, got ${campusPaths.features.length}`);
    const first = campusPaths.features[0];
    assert.strictEqual(first.geometry.type, 'LineString');
    assert.ok(first.properties && first.properties.hw, 'Expected compact hw property');
});

test('2. extractValidEntrances excludes emergency, allows service (flagged), NEVER filters by level, deduplicates', () => {
    const iEnts = sb.extractValidEntrances(iData, 'I', 'balanced');
    assert.strictEqual(iEnts.length, 2, `I should have 2 valid entrances (main + service, excluding emergency), got ${iEnts.length}`);
    assert.ok(iEnts.some(e => e.entranceType === 'main' && !e.isService));
    assert.ok(iEnts.some(e => e.entranceType === 'service' && e.isService));
    assert.ok(iEnts.every(e => e.entranceType !== 'emergency'));

    const qEnts = sb.extractValidEntrances(qData, 'Q', 'balanced');
    assert.strictEqual(qEnts.length, 4, `Q should have 4 valid entrances (3 yes + 1 service, excluding 2 emergency), got ${qEnts.length}`);
    assert.ok(qEnts.every(e => e.entranceType !== 'emergency'));
    assert.strictEqual(qEnts.filter(e => e.isService).length, 1);

    const kEnts = sb.extractValidEntrances(kData, 'K', 'balanced');
    assert.ok(kEnts.some(e => e.level === '1' && e.isMain), 'K must keep level=1 main entrance');
    assert.ok(kEnts.some(e => e.level === '0'), 'K must keep level=0 entrances');

    const eEnts = sb.extractValidEntrances(eData, 'E', 'balanced');
    assert.ok(eEnts.some(e => e.level === '2'), 'E must keep level=2 bridge entrances (no level filtering)');

    const ktEnts = sb.extractValidEntrances(ktData, 'KT', 'balanced');
    assert.strictEqual(ktEnts.length, 2, `KT duplicate entrances should deduplicate from 4 to 2, got ${ktEnts.length}`);
});

test('3. buildOutdoorRoutingGraph builds connected graph and excludes steps in wheelchair mode', () => {
    const balanced = sb.buildOutdoorRoutingGraph(campusPaths, 'balanced');
    assert.ok(balanced.graph.size > 1000, `Expected >1000 outdoor nodes, got ${balanced.graph.size}`);
    assert.ok(balanced.segments.some(s => s.meta.isSteps), 'Balanced mode should include outdoor steps');

    const wheelchair = sb.buildOutdoorRoutingGraph(campusPaths, 'wheelchair');
    assert.ok(wheelchair.graph.size > 1000, 'Wheelchair outdoor graph should still be well-connected');
    assert.strictEqual(wheelchair.segments.some(s => s.meta.isSteps), false, 'Wheelchair mode must exclude outdoor steps');
});

test('4. End-to-end K -> Q multi-building route with optimal entrances & itinerary', () => {
    const kGraph = sb.buildBuildingRoutingGraph('K', kData, 'balanced');
    const qGraph = sb.buildBuildingRoutingGraph('Q', qData, 'balanced');
    const outGraph = sb.buildOutdoorRoutingGraph(campusPaths, 'balanced');

    const composite = new Map();
    const doorSet = new Set([...kGraph.doorNodes, ...qGraph.doorNodes]);
    sb._cloneGraphInto(outGraph.graph, composite);
    sb._cloneGraphInto(kGraph.graph, composite);
    sb._cloneGraphInto(qGraph.graph, composite);

    const kPortals = sb.connectBuildingEntrancesToOutdoor('K', kGraph, outGraph, composite);
    const qPortals = sb.connectBuildingEntrancesToOutdoor('Q', qGraph, outGraph, composite);
    assert.ok(kPortals.length >= 2, `Expected >=2 K portals, got ${kPortals.length}`);
    assert.ok(qPortals.length >= 2, `Expected >=2 Q portals, got ${qPortals.length}`);

    const kRoom = kData.features.find(f => f.properties && f.properties.ref && f.geometry.type === 'Polygon' && f.properties.indoor === 'room');
    const qRoom = qData.features.find(f => f.properties && f.properties.ref && f.geometry.type === 'Polygon' && f.properties.indoor === 'room');
    assert.ok(kRoom && qRoom, 'Should find real rooms in K and Q');

    const src = sb.attachIndoorEndpointToCompositeGraph({ kind: 'room', buildingKey: 'K', feature: kRoom }, 'K', kData, kGraph, composite);
    const dst = sb.attachIndoorEndpointToCompositeGraph({ kind: 'room', buildingKey: 'Q', feature: qRoom }, 'Q', qData, qGraph, composite);
    assert.ok(src && src.keys.length > 0 && dst && dst.keys.length > 0);

    const routes = sb.findMultiBuildingRoutes(composite, src.keys, dst.keys, doorSet, 3);
    assert.ok(routes.length >= 1, 'Should find at least 1 route from K to Q');

    const primary = routes[0];
    assert.ok(primary.path[0].startsWith('K:'), 'Route should start in K');
    assert.ok(primary.path.some(k => k.startsWith('OUTDOOR:')), 'Route should traverse OUTDOOR');
    assert.ok(primary.path[primary.path.length - 1].startsWith('Q:'), 'Route should end in Q');

    // Verify no emergency/service portal used
    const portalEdges = primary.edges.filter(e => e.isPortal);
    assert.ok(portalEdges.length >= 2, 'Should have exit and enter portals');
    assert.ok(portalEdges.every(e => e.entranceType !== 'emergency' && e.entranceType !== 'service'));

    const stats = sb.calculateRouteStats(primary.path);
    assert.ok(stats.dist > 400 && stats.dist < 2500, `Realistic K->Q distance expected, got ${stats.dist}m`);
    assert.ok(stats.time >= 4, `Realistic K->Q time expected, got ${stats.time} min`);

    const itinerary = sb.generateMultiBuildingItinerary(primary, { name: 'K' }, { name: 'Q' });
    assert.ok(itinerary.some(s => s.type === 'exit_building'), 'Itinerary must have exit_building');
    assert.ok(itinerary.some(s => s.type === 'outdoor'), 'Itinerary must have outdoor walk');
    assert.ok(itinerary.some(s => s.type === 'enter_building'), 'Itinerary must have enter_building');
    console.log(`     (K->Q: ${routes.length} route(s), primary=${stats.dist}m / ${stats.time} min)`);
});

test('5. End-to-end I -> Q route never uses emergency; if service is used, guarantees a non-service alternative', () => {
    const iGraph = sb.buildBuildingRoutingGraph('I', iData, 'balanced');
    const qGraph = sb.buildBuildingRoutingGraph('Q', qData, 'balanced');
    const outGraph = sb.buildOutdoorRoutingGraph(campusPaths, 'balanced');

    const composite = new Map();
    const doorSet = new Set([...iGraph.doorNodes, ...qGraph.doorNodes]);
    sb._cloneGraphInto(outGraph.graph, composite);
    sb._cloneGraphInto(iGraph.graph, composite);
    sb._cloneGraphInto(qGraph.graph, composite);
    sb.connectBuildingEntrancesToOutdoor('I', iGraph, outGraph, composite);
    sb.connectBuildingEntrancesToOutdoor('Q', qGraph, outGraph, composite);

    const iRoom = iData.features.find(f => f.properties && f.properties.ref && f.geometry.type === 'Polygon' && f.properties.indoor === 'room');
    const qRoom = qData.features.find(f => f.properties && f.properties.ref && f.geometry.type === 'Polygon' && f.properties.indoor === 'room');
    const src = sb.attachIndoorEndpointToCompositeGraph({ kind: 'room', buildingKey: 'I', feature: iRoom }, 'I', iData, iGraph, composite);
    const dst = sb.attachIndoorEndpointToCompositeGraph({ kind: 'room', buildingKey: 'Q', feature: qRoom }, 'Q', qData, qGraph, composite);

    const routes = sb.findMultiBuildingRoutes(composite, src.keys, dst.keys, doorSet, 3);
    assert.ok(routes.length >= 1, 'Should find route from I to Q');
    for (const r of routes) {
        const portals = r.edges.filter(e => e.isPortal);
        assert.ok(portals.every(e => e.entranceType !== 'emergency'), 'Must NEVER use emergency exit');
    }
    const primaryUsesService = routes[0].edges.some(e => e.isPortal && e.isService);
    if (primaryUsesService) {
        assert.ok(routes.length >= 2, 'When primary uses service entrance, must guarantee a non-service alternative');
        assert.ok(routes.slice(1).some(r => !r.edges.some(e => e.isPortal && e.isService)), 'At least one alternative must be service-free');
    }
    const stats = sb.calculateRouteStats(routes[0].path);
    console.log(`     (I->Q: ${routes.length} route(s), primary=${stats.dist}m / ${stats.time} min, usesService=${primaryUsesService})`);
});

test('6. Generic outdoor endpoint: K room -> SCH (hasIndoor: false building)', () => {
    const kGraph = sb.buildBuildingRoutingGraph('K', kData, 'balanced');
    const outGraph = sb.buildOutdoorRoutingGraph(campusPaths, 'balanced');

    const composite = new Map();
    sb._cloneGraphInto(outGraph.graph, composite);
    sb._cloneGraphInto(kGraph.graph, composite);
    sb.connectBuildingEntrancesToOutdoor('K', kGraph, outGraph, composite);

    const kRoom = kData.features.find(f => f.properties && f.properties.ref && f.geometry.type === 'Polygon' && f.properties.indoor === 'room');
    const src = sb.attachIndoorEndpointToCompositeGraph({ kind: 'room', buildingKey: 'K', feature: kRoom }, 'K', kData, kGraph, composite);
    const dst = sb.attachOutdoorEndpointToCompositeGraph({ kind: 'outdoor', type: 'building', buildingKey: 'SCH', name: 'Schönherz Kollégium' }, outGraph, composite);
    assert.ok(dst && dst.keys.length > 0, 'SCH should snap to outdoor graph');

    const routes = sb.findMultiBuildingRoutes(composite, src.keys, dst.keys, kGraph.doorNodes, 3);
    assert.ok(routes.length >= 1, 'Should find route from K to SCH');
    const stats = sb.calculateRouteStats(routes[0].path);
    assert.ok(stats.dist > 500, `Expected >500m from K to SCH, got ${stats.dist}m`);
    console.log(`     (K->SCH: ${routes.length} route(s), primary=${stats.dist}m / ${stats.time} min)`);
});

test('7. Generic outdoor custom pin -> I building room', () => {
    const iGraph = sb.buildBuildingRoutingGraph('I', iData, 'balanced');
    const outGraph = sb.buildOutdoorRoutingGraph(campusPaths, 'balanced');

    const composite = new Map();
    sb._cloneGraphInto(outGraph.graph, composite);
    sb._cloneGraphInto(iGraph.graph, composite);
    sb.connectBuildingEntrancesToOutdoor('I', iGraph, outGraph, composite);

    // Custom pin on campus walkway between Q and E
    const src = sb.attachOutdoorEndpointToCompositeGraph({ kind: 'outdoor', lat: 47.4755, lng: 19.0588, name: 'Kijelölt pont' }, outGraph, composite);
    const iRoom = iData.features.find(f => f.properties && f.properties.ref && f.geometry.type === 'Polygon' && f.properties.indoor === 'room');
    const dst = sb.attachIndoorEndpointToCompositeGraph({ kind: 'room', buildingKey: 'I', feature: iRoom }, 'I', iData, iGraph, composite);
    assert.ok(src && src.keys.length > 0 && dst && dst.keys.length > 0);

    const routes = sb.findMultiBuildingRoutes(composite, src.keys, dst.keys, iGraph.doorNodes, 2);
    assert.ok(routes.length >= 1, 'Should find route from outdoor pin to I room');
    assert.ok(routes[0].path[0].startsWith('OUTDOOR:'));
    assert.ok(routes[0].path[routes[0].path.length - 1].startsWith('I:'));
});

test('8. K -> KT cross-building route goes outdoors (does not cross locked bridge door)', () => {
    const kGraph = sb.buildBuildingRoutingGraph('K', kData, 'balanced');
    const ktGraph = sb.buildBuildingRoutingGraph('KT', ktData, 'balanced');
    const outGraph = sb.buildOutdoorRoutingGraph(campusPaths, 'balanced');

    const composite = new Map();
    const doorSet = new Set([...kGraph.doorNodes, ...ktGraph.doorNodes]);
    sb._cloneGraphInto(outGraph.graph, composite);
    sb._cloneGraphInto(kGraph.graph, composite);
    sb._cloneGraphInto(ktGraph.graph, composite);
    sb.connectBuildingEntrancesToOutdoor('K', kGraph, outGraph, composite);
    sb.connectBuildingEntrancesToOutdoor('KT', ktGraph, outGraph, composite);

    const kRoom = kData.features.find(f => f.properties && f.properties.level === '2' && f.geometry.type === 'Polygon' && f.properties.indoor === 'room');
    const ktRoom = ktData.features.find(f => f.properties && f.properties.level === '0' && !f.properties.isLibraryExtension && f.geometry.type === 'Polygon' && f.properties.indoor === 'room');
    const src = sb.attachIndoorEndpointToCompositeGraph({ kind: 'room', buildingKey: 'K', feature: kRoom }, 'K', kData, kGraph, composite);
    const dst = sb.attachIndoorEndpointToCompositeGraph({ kind: 'room', buildingKey: 'KT', feature: ktRoom }, 'KT', ktData, ktGraph, composite);

    const routes = sb.findMultiBuildingRoutes(composite, src.keys, dst.keys, doorSet, 2);
    assert.ok(routes.length >= 1, 'Should find K->KT route');
    assert.ok(routes[0].path.some(k => k.startsWith('OUTDOOR:')), 'K->KT general route must go outdoors via entrances');
});

test('9. parseScopedKey & calculateRouteStats remain backward-compatible with legacy keys', () => {
    const legacy = sb.parseScopedKey('47.481000,19.055000,1');
    assert.strictEqual(legacy.building, null);
    assert.strictEqual(legacy.level, '1');

    const scoped = sb.parseScopedKey('K:47.481000,19.055000,1');
    assert.strictEqual(scoped.building, 'K');
    assert.strictEqual(scoped.level, '1');

    const stats = sb.calculateRouteStats(['47.481000,19.055000,0', '47.481100,19.055000,0']);
    assert.ok(stats.dist > 5 && stats.time >= 1);
});

test('10. getDualBuildingRenderContext returns secondary indoor building and remembers buildingLevels', () => {
    sb._activeMultiBuildingRoute = null;
    assert.strictEqual(sb.getDualBuildingRenderContext(), null);

    sb.currentBuildingKey = 'Q';
    sb._activeMultiBuildingRoute = {
        isMultiBuilding: true,
        startBuilding: 'Q',
        endBuilding: 'I',
        buildingLevels: { Q: '2', I: '1' }
    };
    const ctx1 = sb.getDualBuildingRenderContext();
    assert.ok(ctx1, 'Should return dual context for Q->I');
    assert.strictEqual(ctx1.otherBuildingKey, 'I');
    assert.strictEqual(ctx1.otherLevel, '1');

    // Switch active building to I -> secondary should flip to Q with its remembered level '2'
    sb.currentBuildingKey = 'I';
    const ctx2 = sb.getDualBuildingRenderContext();
    assert.ok(ctx2);
    assert.strictEqual(ctx2.otherBuildingKey, 'Q');
    assert.strictEqual(ctx2.otherLevel, '2');

    // Outdoor-only target -> no secondary indoor building
    sb._activeMultiBuildingRoute = {
        isMultiBuilding: true,
        startBuilding: 'I',
        endBuilding: 'OUTDOOR',
        buildingLevels: { I: '0' }
    };
    assert.strictEqual(sb.getDualBuildingRenderContext(), null);
});

console.log('\n================================================================');
console.log(`📊 MULTI-BUILDING NAV TEST RESULTS: ${passed} PASSED, ${failed} FAILED`);
console.log('================================================================');
if (failed > 0) process.exit(1);
