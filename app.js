/**
 * Ellenőrzi a szobaadatbázis (room_data.js) elérhetőségét.
 * Ha hiányzik, üres objektummal inicializál a hibák elkerülésére.
 */
if (typeof ROOM_DATABASE === 'undefined') {
    console.warn("room_data.js nem található vagy nem töltődött be!");
    window.ROOM_DATABASE = {};
}

/**
 * XSS védelem, kiszedi a HTML tageket az OSM adatokból.
 */
function escapeHTML(str) {
    if (!str) return "";
    return String(str).replace(/[&<>'"]/g, match => {
        const map = { '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' };
        return map[match];
    });
}

/**
 * Gyors, allokációmentes síkbeli távolságszámítás méterben (WGS84 koordinátákhoz helyi skálán).
 * Nincs GeoJSON objektum létrehozás, nagyságrendekkel gyorsabb a turf.distance-nél belső hurkokban.
 * @param {number} lat1
 * @param {number} lon1
 * @param {number} lat2
 * @param {number} lon2
 * @returns {number} Távolság méterben
 */
function fastDistMeters(lat1, lon1, lat2, lon2) {
    const dLat = (lat2 - lat1) * 111139;
    const meanLatRad = ((lat1 + lat2) * 0.5) * (Math.PI / 180);
    const dLon = (lon2 - lon1) * (111139 * Math.cos(meanLatRad));
    return Math.sqrt(dLat * dLat + dLon * dLon);
}

/**
 * Ellenőrzi, hogy egy 2D pont [lng, lat] egy sokszögön belül van-e (Ray casting).
 * @param {number[]} pt [lng, lat]
 * @param {number[][]} poly [[lng, lat], ...]
 * @returns {boolean}
 */
function pointInPoly(pt, poly) {
    if (!pt || !poly || poly.length < 3) return false;
    let inside = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
        const xi = poly[i][0], yi = poly[i][1];
        const xj = poly[j][0], yj = poly[j][1];
        const intersect = ((yi > pt[1]) !== (yj > pt[1])) && (pt[0] < (xj - xi) * (pt[1] - yi) / (yj - yi) + xi);
        if (intersect) inside = !inside;
    }
    return inside;
}

/**
 * Kezdő épület adatainak azonnali, párhuzamos lekérése az oldal betöltésekor.
 */
let _initialBuildingFetchPromise = null;
let _initialBuildingKey = 'K';
try {
    if (typeof window !== 'undefined' && window.location) {
        const _params = new URLSearchParams(window.location.search);
        const _b = _params.get('b');
        if (_b) _initialBuildingKey = _b.toUpperCase();
    }
    _initialBuildingFetchPromise = fetch(`./data/${_initialBuildingKey.toLowerCase()}_epulet.json`)
        .then(r => r.ok ? r.json() : null)
        .then(data => {
            if (data) _buildingJsonCache.set(_initialBuildingKey, data);
            return data;
        })
        .catch(() => null);
} catch(e) {}

/**
 * Fotó manifest konfigurációja és memóriagyorsítótára.
 * A manifest helyileg a repóból töltődik be (0 db R2 kérést fogyasztva, CORS-mentesen és offline is működve).
 */
const PHOTOS_MANIFEST_URL = './data/photos.json';
let _remotePhotosMap = {};

function initRemotePhotos() {
    try {
        fetch(PHOTOS_MANIFEST_URL)
            .then(res => res.ok ? res.json() : null)
            .then(data => {
                if (data && typeof data === 'object') {
                    _remotePhotosMap = data;
                }
            })
            .catch(err => {
                console.debug('Fotó manifest nem érhető el:', err);
            });
    } catch (e) {}
}
initRemotePhotos();

/**
 * Kampusz átnézeti adatok és beltéri GeoJSON memóriagyorsítótár
 */
const CAMPUS_OVERVIEW_ZOOM = 16.0;
const _buildingJsonCache = new Map();
const _buildingGraphCache = new Map();
const _outdoorGraphCache = new Map();
let campusGeoJsonData = null;
let _campusDataFetchPromise = null;
let campusPathsData = null;
let _campusPathsFetchPromise = null;
let _activeMultiBuildingRoute = null;

/**
 * Dual-Building render kontextus: aktív multi-building navigációnál visszaadja a másodlagos
 * beltéri épület adatait (kulcs, mentett szint, cache-elt GeoJSON), ha elérhető.
 */
function getDualBuildingRenderContext() {
    if (!_activeMultiBuildingRoute || !_activeMultiBuildingRoute.isMultiBuilding) return null;
    const curB = String(currentBuildingKey || '').toUpperCase();
    const sB = _activeMultiBuildingRoute.startBuilding;
    const tB = _activeMultiBuildingRoute.endBuilding;
    let otherB = null;
    if (sB && sB !== 'OUTDOOR' && sB !== curB && typeof BUILDINGS !== 'undefined' && BUILDINGS[sB]) {
        otherB = sB;
    } else if (tB && tB !== 'OUTDOOR' && tB !== curB && typeof BUILDINGS !== 'undefined' && BUILDINGS[tB]) {
        otherB = tB;
    }
    if (!otherB || !_buildingJsonCache.has(otherB)) return null;
    const otherGeoJson = _buildingJsonCache.get(otherB);
    if (!otherGeoJson || !Array.isArray(otherGeoJson.features)) return null;
    const otherLevel = (_activeMultiBuildingRoute.buildingLevels && _activeMultiBuildingRoute.buildingLevels[otherB] !== undefined)
        ? String(_activeMultiBuildingRoute.buildingLevels[otherB])
        : (typeof getDefaultLevelForBuilding === 'function' ? String(getDefaultLevelForBuilding(otherB)) : '0');
    return { otherBuildingKey: otherB, otherLevel, otherGeoJson };
}

/**
 * Szűri a kampusz rétegeket: beltéri módban az aktív (és Dual-Building esetén a másodlagos) épület
 * kontúrja, kitöltése és betűjele eltűnik, a szomszédos épületeké látható marad.
 */
function updateCampusLayersFilter() {
    if (typeof map === 'undefined' || !map.getLayer) return;
    const zoom = map.getZoom ? map.getZoom() : 18;
    const isIndoorMode = zoom >= CAMPUS_OVERVIEW_ZOOM && typeof currentBuildingKey !== 'undefined' && currentBuildingKey;
    let filter = null;
    if (isIndoorMode) {
        const hiddenKeys = [String(currentBuildingKey).toUpperCase()];
        const dualCtx = getDualBuildingRenderContext();
        if (dualCtx && dualCtx.otherBuildingKey && !hiddenKeys.includes(dualCtx.otherBuildingKey)) {
            hiddenKeys.push(dualCtx.otherBuildingKey);
        }
        filter = hiddenKeys.length === 1
            ? ['!=', ['get', 'key'], hiddenKeys[0]]
            : ['!', ['in', ['get', 'key'], ['literal', hiddenKeys]]];
    }

    const strokeFilter = filter ? ['all', ['!=', ['get', 'wip'], true], filter] : ['!=', ['get', 'wip'], true];
    const wipStrokeFilter = filter ? ['all', ['==', ['get', 'wip'], true], filter] : ['==', ['get', 'wip'], true];
    if (map.getLayer('campus-building-stroke')) map.setFilter('campus-building-stroke', strokeFilter);
    if (map.getLayer('campus-building-stroke-wip')) map.setFilter('campus-building-stroke-wip', wipStrokeFilter);
    if (map.getLayer('campus-building-fill')) map.setFilter('campus-building-fill', filter);
    if (map.getLayer('campus-building-labels')) map.setFilter('campus-building-labels', filter);

    if (typeof updateCampusPoisVisibility === 'function') {
        updateCampusPoisVisibility();
    }
}
const updateCampusLabelsFilter = updateCampusLayersFilter;

/**
 * Előállítja a feliratokhoz tartozó Point típusú GeoJSON adatokat,
 * hogy a feliratok az épület közepén maradjanak.
 */
function _getCampusLabelsGeoJson(data) {
    if (!data || !data.features) return { type: 'FeatureCollection', features: [] };
    return {
        type: 'FeatureCollection',
        features: data.features
            .filter(f => f.properties && f.properties.center)
            .map(f => ({
                type: 'Feature',
                id: f.id ? f.id + '_lbl' : undefined,
                properties: {
                    ...f.properties
                },
                geometry: {
                    type: 'Point',
                    coordinates: f.properties.center
                }
            }))
    };
}

/**
 * Szinkronizálja a kampusz GeoJSON rétegeket (kontúrok + feliratok)
 */
function updateCampusSources(data) {
    if (!data) return;
    campusGeoJsonData = data;
    if (typeof map !== 'undefined' && map.getSource) {
        if (map.getSource('campus-geojson')) {
            map.getSource('campus-geojson').setData(data);
        }
        if (map.getSource('campus-labels-geojson')) {
            map.getSource('campus-labels-geojson').setData(_getCampusLabelsGeoJson(data));
        }
        updateCampusLabelsFilter();
    }
}

/**
 * Megkeresi a megadott [lng, lat] koordinátákhoz tartozó BME épületet (BBox + pointInPoly)
 * @param {number} lng
 * @param {number} lat
 * @param {boolean} [exactOnly=false] - Ha true, csak a sokszögön belüli találatot fogadja el (pl. automata váltásnál)
 * @returns {Object|null}
 */
function findCampusBuildingAt(lng, lat, exactOnly = false) {
    if (!campusGeoJsonData || !campusGeoJsonData.features) return null;
    const centerPt = [lng, lat];

    // 1. Gyors BBox előszűrés + Point-in-polygon
    for (const f of campusGeoJsonData.features) {
        if (!f.geometry) continue;
        const bbox = f.properties && f.properties.bbox;
        if (bbox && (lng < bbox[0] || lng > bbox[2] || lat < bbox[1] || lat > bbox[3])) {
            continue;
        }

        const geomType = f.geometry.type;
        const coords = f.geometry.coordinates;

        if (geomType === 'Polygon') {
            if (pointInPoly(centerPt, coords[0])) return f;
        } else if (geomType === 'MultiPolygon') {
            for (const poly of coords) {
                if (pointInPoly(centerPt, poly[0])) return f;
            }
        }
    }

    if (exactOnly) return null;

    // 2. Ha a koordináta épp a fal peremén / bejáratnál van (kattintáskor): legközelebbi épület < 35m
    let closest = null, minDist = 35;
    for (const f of campusGeoJsonData.features) {
        if (f.properties && f.properties.center) {
            const d = fastDistMeters(lat, lng, f.properties.center[1], f.properties.center[0]);
            if (d < minDist) {
                minDist = d;
                closest = f;
            }
        }
    }
    return closest;
}

/**
 * Háttérben előtölti a 6 beltéri épület adatait a gyorsítótárba a zökkenőmentes váltáshoz
 */
function _preloadIndoorBuildings() {
    ['K', 'I', 'Q', 'E', 'R', 'KT'].forEach(key => {
        if (!_buildingJsonCache.has(key)) {
            fetch(`./data/${key.toLowerCase()}_epulet.json`)
                .then(r => r.ok ? r.json() : null)
                .then(data => {
                    if (data) _buildingJsonCache.set(key, data);
                })
                .catch(() => {});
        }
    });
}

try {
    _campusDataFetchPromise = fetch('./data/campus_buildings.json')
        .then(r => r.ok ? r.json() : null)
        .then(data => {
            updateCampusSources(data);
            setTimeout(_preloadIndoorBuildings, 600);
            return data;
        })
        .catch(() => null);
} catch(e) {}

try {
    _campusPathsFetchPromise = fetch('./data/campus_paths.json')
        .then(r => r.ok ? r.json() : null)
        .then(data => {
            if (data && data.type === 'FeatureCollection') {
                campusPathsData = data;
            }
            return campusPathsData;
        })
        .catch(() => null);
} catch(e) {}

async function ensureCampusPathsLoaded() {
    if (campusPathsData && Array.isArray(campusPathsData.features)) return campusPathsData;
    if (_campusPathsFetchPromise) {
        const res = await _campusPathsFetchPromise;
        if (res && Array.isArray(res.features)) return res;
    }
    try {
        const r = await fetch('./data/campus_paths.json');
        if (r.ok) {
            const data = await r.json();
            if (data && data.type === 'FeatureCollection') {
                campusPathsData = data;
                return campusPathsData;
            }
        }
    } catch (e) {}
    return null;
}

async function ensureBuildingDataLoaded(buildingKey) {
    const key = String(buildingKey || '').trim().toUpperCase();
    if (!key || typeof BUILDINGS === 'undefined' || !BUILDINGS[key]) return null;
    if (_buildingJsonCache.has(key)) return _buildingJsonCache.get(key);
    if (key === currentBuildingKey && geoJsonData && Array.isArray(geoJsonData.features)) {
        _buildingJsonCache.set(key, geoJsonData);
        return geoJsonData;
    }
    try {
        const res = await fetch(`./data/${key.toLowerCase()}_epulet.json`);
        if (!res.ok) return null;
        const data = await res.json();
        if (data && Array.isArray(data.features)) {
            _buildingJsonCache.set(key, data);
            return data;
        }
    } catch (e) {
        console.warn(`Nem sikerült betölteni a(z) ${key} épület adatait:`, e);
    }
    return null;
}


/**
 * EMBED MÓD DETEKTÁLÁS ÉS BEÁLLÍTÁS
 * Támogatja az /embed útvonalat, a ?mode=embed és a ?embed=true paramétereket.
 */
const IS_EMBED_MODE = (() => {
    if (typeof window === 'undefined' || !window.location) return false;
    const path = window.location.pathname.toLowerCase();
    const params = new URLSearchParams(window.location.search);
    return path.startsWith('/embed') || params.get('mode') === 'embed' || params.get('embed') === 'true';
})();

if (IS_EMBED_MODE && typeof document !== 'undefined') {
    if (document.documentElement) document.documentElement.classList.add('embed-mode');
    if (document.body) document.body.classList.add('embed-mode');
    else window.addEventListener('DOMContentLoaded', () => document.body.classList.add('embed-mode'));
}

/**
 * Központi Tag Katalógus a terem felszerelésekhez, szolgáltatásokhoz és funkció-címkékhez.
 * A kisbetűs keresőkulcsokhoz hozzárendeli a Material Symbols ikont és a szép megjelenítési nevet.
 */
const TAG_CATALOG = {
    // --- Felszereltség / Infrastruktúra ---
    "projector":        { icon: "videocam",         label: "Projektor",          label_en: "Projector" },
    "key":              { icon: "vpn_key",          label: "Kulcsos",            label_en: "Key required" },
    "ac":               { icon: "ac_unit",          label: "Légkondicionált",    label_en: "Air conditioned" },
    "print":            { icon: "print",            label: "Nyomtatás",          label_en: "Printing" },
    "scan":             { icon: "scanner",          label: "Szkennelés",         label_en: "Scanning" },
    "pc":               { icon: "desktop_windows",  label: "Számítógép",         label_en: "Computer" },
    "luggage":          { icon: "luggage",          label: "Csomagmegőrző",      label_en: "Luggage storage" },

    // --- Szolgáltatások / Funkciók / Teremtípusok ---
    "quiet_study":      { icon: "local_library",    label: "Csendes tanulás",    label_en: "Quiet study" },
    "study":            { icon: "menu_book",        label: "Tanuló",             label_en: "Study area" },
    "eat":              { icon: "restaurant",       label: "Étkezés",            label_en: "Dining" },
    "reserve":          { icon: "event_available",  label: "Foglalható",         label_en: "Bookable" },
    "accessible":       { icon: "accessible",       label: "Akadálymentes",      label_en: "Accessible" },
    "social":           { icon: "groups_2",         label: "Közösségi tér",      label_en: "Community space" },

    // --- Könyvtár ---
    "szakirodalom":     { icon: "book",             label: "Szakirodalom",       label_en: "Academic literature" },
    "szépirodalom":     { icon: "book",             label: "Szépirodalom",       label_en: "Fiction" },
    "útikönyvek":       { icon: "book",             label: "Útikönyvek",         label_en: "Guidebooks" },
    "szótárak":         { icon: "dictionary",       label: "Szótárak",           label_en: "Dictionaries" },
    "tankönyvek":       { icon: "book",             label: "Tankönyvek",         label_en: "Textbooks" },
    "olvasójegy":       { icon: "person_book",      label: "Olvasójegy",         label_en: "Library card" },
    "kölcsönzés":       { icon: "bookmark",         label: "Kölcsönzés",         label_en: "Borrowing" },

    // --- Általános ---
    "info":             { icon: "info",             label: "Információ",         label_en: "Information" }
};

const TAG_CATALOG_FALLBACK = { icon: "label", label: null };

/**
 * Segédfüggvény a szoba címkék többnyelvű megnevezésének lekéréséhez.
 */
function getTagLabel(cleanKey, fallbackLabel) {
    if (typeof t === 'function') {
        const trans = t(`tags.${cleanKey}`);
        if (trans && trans !== `tags.${cleanKey}`) return trans;
    }
    return fallbackLabel || cleanKey;
}

/**
 * Kikeresi a keresőkifejezésre illeszkedő teremcímkéket a TAG_CATALOG-ból és a szótárakból.
 * Kizárólag emberi megnevezésekre (magyar és angol címkenevek) illeszt, belső snake_case kulcsokat nem vizsgál.
 * @param {string} term - A felhasználó által begépelt keresési kifejezés.
 * @returns {Array<{key: string, label: string, icon: string, score: number}>}
 */
function getMatchingTags(term) {
    if (!term || typeof term !== 'string' || term.includes('_')) return [];
    const cleanTerm = normalizeRoomId(term);
    if (cleanTerm.length < 2) return [];

    const matches = [];
    const enDict = (typeof i18n !== 'undefined' && (
        (i18n.currentLanguage === 'en' && i18n.translations && i18n.translations.tags) ||
        (i18n.translations && i18n.translations['en'] && i18n.translations['en'].tags)
    )) || null;

    for (const [key, conf] of Object.entries(TAG_CATALOG)) {
        const huLabel = conf.label || key;
        const cleanHu = normalizeRoomId(huLabel);
        const enLabel = (enDict && enDict[key]) || conf.label_en || '';
        const cleanEn = normalizeRoomId(enLabel);

        let score = 0;
        // Pontos egyezés magyar vagy angol névvel
        if (cleanTerm === cleanHu || (cleanEn && cleanTerm === cleanEn)) {
            score = 920;
        } else {
            // Prefix egyezés gépelés közben (pl. "nyomt", "csend", "print")
            if (cleanHu.startsWith(cleanTerm)) {
                score = Math.max(score, 800 - (cleanHu.length - cleanTerm.length) * 5);
            }
            if (cleanEn && cleanEn.startsWith(cleanTerm)) {
                score = Math.max(score, 800 - (cleanEn.length - cleanTerm.length) * 5);
            }
            // Részleges tartalmazás (legalább 3 karakteres keresőszónál)
            if (score === 0 && cleanTerm.length >= 3 && (cleanHu.includes(cleanTerm) || (cleanEn && cleanEn.includes(cleanTerm)))) {
                score = 650;
            }
        }

        if (score > 0) {
            const displayLabel = getTagLabel(key, huLabel);
            matches.push({
                key: key,
                label: displayLabel,
                icon: conf.icon || 'label',
                score: score
            });
        }
    }

    matches.sort((a, b) => b.score - a.score);
    return matches;
}

/**
 * Ellenőrzi, hogy egy adott szoba rendelkezik-e a megadott címkével.
 * @param {Object|null} roomData - A szoba bejegyzése a ROOM_DATABASE-ben.
 * @param {string} tagKey - A címke belső azonosítója a TAG_CATALOG-ban.
 * @param {Object} [feature] - A térképi feature elem (OSM akadálymentességhez).
 * @returns {boolean}
 */
function roomHasTag(roomData, tagKey, feature) {
    if (!roomData && !feature) return false;
    const cleanKey = (tagKey || '').toLowerCase();
    if (!cleanKey) return false;

    if (roomData) {
        if (Array.isArray(roomData.tags)) {
            for (const t of roomData.tags) {
                if (!t) continue;
                if (typeof t === 'string') {
                    const ct = t.toLowerCase().trim();
                    if (ct === cleanKey) return true;
                    if (TAG_CATALOG[cleanKey]) {
                        const normT = normalizeRoomId(ct);
                        if (normT === normalizeRoomId(TAG_CATALOG[cleanKey].label)) return true;
                        if (TAG_CATALOG[cleanKey].label_en && normT === normalizeRoomId(TAG_CATALOG[cleanKey].label_en)) return true;
                    }
                } else if (typeof t === 'object') {
                    if (t.key && t.key.toLowerCase() === cleanKey) return true;
                    const objLabel = t.label || t.name;
                    if (objLabel && TAG_CATALOG[cleanKey]) {
                        const normL = normalizeRoomId(objLabel);
                        if (normL === normalizeRoomId(TAG_CATALOG[cleanKey].label)) return true;
                        if (TAG_CATALOG[cleanKey].label_en && normL === normalizeRoomId(TAG_CATALOG[cleanKey].label_en)) return true;
                    }
                }
            }
        }
        if (cleanKey === 'key' && (roomData.key === true || roomData.key === 'true')) return true;
        if (cleanKey === 'projector' && (roomData.projector === true || roomData.projector === 'true')) return true;
    }

    if (cleanKey === 'accessible') {
        const p = feature ? (feature.properties || feature) : null;
        if (p && (p.wheelchair === 'yes' || p.wheelchair === 'limited' || p.wheelchair === 'designated')) return true;
        if (roomData && (roomData.wheelchair === 'yes' || roomData.wheelchair === 'limited')) return true;
    }

    return false;
}

/**
 * Segédfüggvény a szoba megjegyzésének (note) többnyelvű lekéréséhez.
 * Támogatja a többnyelvű objektum formátumot ({ hu: "...", en: "..." })
 * valamint a string alapú visszamenőleges kompatibilitást.
 */
function getRoomNote(roomData) {
    if (!roomData || !roomData.note) return "";
    if (typeof roomData.note === 'object' && roomData.note !== null) {
        const lang = APP_SETTINGS.language || (typeof i18n !== 'undefined' ? i18n.currentLanguage : 'hu');
        return roomData.note[lang] || roomData.note['hu'] || roomData.note['en'] || "";
    }
    return roomData.note;
}

/**
 * Dinamikusan rendereli a szoba meta címkéit (kapacitás, címkék, felszereltség, funkciók).
 * Támogatja a string-alapú tageket, az objektumként definiált egyedi tageket ({icon, label}),
 * valamint az automatikus OSM akadálymentességet és a visszamenőleges kompatibilitást.
 * @param {Object|null} roomData - A belső szoba adatbázis bejegyzése
 * @param {boolean} isAccessible - OSM akadálymentességi jelző
 */
function renderRoomMeta(roomData, isAccessible) {
    const metaContainer = document.querySelector('.room-meta');
    if (!metaContainer) return;

    metaContainer.innerHTML = '';
    let hasAnyChip = false;

    // 1. Kapacitás (férőhely) chip
    if (roomData && roomData.capacity) {
        const capEl = document.createElement('div');
        capEl.className = 'meta-tag';
        capEl.id = 'meta-capacity';
        const capText = typeof t === 'function' ? t('sheet.capacity', { capacity: escapeHTML(roomData.capacity) }) : `${escapeHTML(roomData.capacity)} fő`;
        capEl.innerHTML = `<span class="material-symbols-outlined">group</span> ${capText}`;
        metaContainer.appendChild(capEl);
        hasAnyChip = true;
    }

    // 2. Tagek összegyűjtése
    const rawTags = [];
    if (roomData) {
        if (Array.isArray(roomData.tags)) {
            rawTags.push(...roomData.tags);
        }
        // Visszafelé kompatibilitás régi formátumhoz
        if (roomData.key && !rawTags.some(t => typeof t === 'string' && t.toLowerCase().includes('kulcs'))) {
            rawTags.push('key');
        }
        if (roomData.projector && !rawTags.some(t => typeof t === 'string' && t.toLowerCase().includes('projektor'))) {
            rawTags.push('projector');
        }
    }

    // 3. OSM akadálymentesség hozzáadása
    if (isAccessible && !rawTags.some(t => typeof t === 'string' && (t.toLowerCase().includes('akadálymentes') || t.toLowerCase() === 'accessible'))) {
        rawTags.push('accessible');
    }

    // 4. Tag chipek előállítása
    rawTags.forEach(tagItem => {
        let icon = TAG_CATALOG_FALLBACK.icon;
        let label = '';

        if (typeof tagItem === 'object' && tagItem !== null) {
            // Egyedi objektum: { icon: "...", label: "..." } vagy { icon: "...", name: "..." }
            icon = tagItem.icon || TAG_CATALOG_FALLBACK.icon;
            const rawLabel = tagItem.label || tagItem.name || '';
            label = getTagLabel(rawLabel.toLowerCase(), rawLabel);
        } else if (typeof tagItem === 'string') {
            const raw = tagItem.trim();
            if (!raw) return;
            const clean = raw.toLowerCase();
            if (TAG_CATALOG[clean]) {
                icon = TAG_CATALOG[clean].icon;
                label = getTagLabel(clean, TAG_CATALOG[clean].label || (raw.charAt(0).toUpperCase() + raw.slice(1)));
            } else {
                // Ismeretlen tag: fallback ikon + az eredeti név (első betű nagyítva, ha kisbetűs volt)
                icon = TAG_CATALOG_FALLBACK.icon;
                label = getTagLabel(clean, raw.charAt(0).toUpperCase() + raw.slice(1));
            }
        }

        if (label) {
            const chip = document.createElement('div');
            chip.className = 'meta-tag clickable';
            chip.tabIndex = 0;
            chip.setAttribute('role', 'button');
            chip.innerHTML = `<span class="material-symbols-outlined">${escapeHTML(icon)}</span> ${escapeHTML(label)}`;
            const onActivate = () => {
                if (typeof closeSheet === 'function') closeSheet();
                const searchInput = document.getElementById('search-input');
                if (searchInput) {
                    searchInput.value = label;
                    searchInput.focus();
                    if (typeof handleSearch === 'function') {
                        handleSearch({ target: searchInput });
                    }
                }
            };
            chip.onclick = onActivate;
            chip.onkeydown = (e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onActivate();
                }
            };
            metaContainer.appendChild(chip);
            hasAnyChip = true;
        }
    });

    metaContainer.style.display = hasAnyChip ? 'flex' : 'none';
}

/**
 * Meghatározza egy adott épület és szint alapján a lehetséges szintazonosító karaktereket.
 * Kombinálja a nyers szintszámot, a dinamikusan betöltött aliasokat (pl. OSM-ből származó adatok),
 * valamint az épület-specifikus, fixen kódolt (hardcoded) kivételszabályokat.
 * Elsődlegesen a dinamikusan betöltött aliasokat (OSM 'level:ref') használja a fals találatok elkerülésére.
 * * @param {string} buildingKey - Az épület azonosítója (pl. 'K', 'Q', 'I').
 * @param {number|string} rawLevel - A szint nyers, eredeti értéke (pl. 0, -1, 1).
 * @returns {string[]} A szinthez tartozó lehetséges azonosítók tömbje (pl. ['-1', 'f', '0']).
 */
function getLevelChars(buildingKey, rawLevel) {
    const b = buildingKey.toUpperCase();
    const l = rawLevel.toString();
    
    let chars = new Set();

    // 1. Alapértelmezett bejegyzés: a nyers szintszám (pl. "1", "0", "-1")
    chars.add(l);

    // 2. Dinamikus aliasok (OSM 'level:ref') - EZZEL KERESÜNK ELSŐDLEGESEN! (pl. 'mf')
    if (levelAliases[l]) {
        chars.add(normalizeRoomId(levelAliases[l]));
    }

    // 3. Épület-specifikus szabályok
    if (b === 'K') {
        if (l === '0') {
            chars.add('f');
            chars.add('0');
            chars.add('kf');
        } else if (l === '1') {
            chars.add('mf');
            chars.add('m');
            chars.add('kmf');
            chars.add('km');
            // Magasföldszinten (1) töröljük a nyers '1'-et, hogy ne generáljon I. emeleti k1xx szobakódokat
            chars.delete('1');
        } else if (l === '2') {
            // A 2-es OSM szint az 1. emelet, a termek k1xx kódúak (pl. K174, K150)
            chars.add('1');
            chars.delete('2');
        } else if (l === '3') {
            // A 3-as OSM szint a 2. emelet, a termek k2xx kódúak (pl. K234, K250)
            chars.add('2');
            chars.delete('3');
        } else if (l === '4') {
            // A 4-es OSM szint a 3. emelet, a termek k3xx kódúak (pl. K350, K371)
            chars.add('3');
            chars.delete('4');
        }
    } else if (b === 'Q') {
        if (l === '-1') chars.add('p'); // Parkoló
        if (l === '0') chars.add('f');  // Földszint
    } else {
        if (l === '0') chars.add('f');
    }

    return Array.from(chars);
}

/**
 * Kereső logika (Smart Filter v3).
 * A megadott keresési kifejezés alapján szűri a betöltött térképadatokat (GeoJSON features).
 * Intelligens egyezésvizsgálatot végez, amely magában foglalja a direkt egyezést, 
 * a dinamikusan generált aliasokat (pl. épületkód + szint + szobaszám), 
 * valamint a részleges összetételeket (fuzzy search).
 * * @param {string} term - A felhasználó által bevitt keresési kifejezés.
 * @returns {Object[]} A keresési feltételeknek megfelelő térképelemek (features) tömbje.
 */
function smartFilter(term) {
    // A keresett kifejezés normalizálása (kisbetűsítés, ékezetmentesítés, speciális karakterek eltávolítása)
    const cleanTerm = normalizeRoomId(term); 
    if (cleanTerm.length < 2) return [];

    const matchedTags = getMatchingTags(term);

    const bKey = currentBuildingKey.toLowerCase();
    const words = term.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").split(/[\s.\-_/()]+/).filter(w => w.length > 1);

    const scored = [];

    for (const f of geoJsonData.features) {
        delete f._matchedTag;
        delete f._matchedTagIcon;

        const p = f.properties || {};

        // 1. Kizárjuk a folyosókat, lépcsőket és lifteket (kivéve a nevesített hidakat / átjárókat)
        const isCorridor = p.highway === 'corridor' || p.indoor === 'corridor' || p.room === 'corridor';
        const isStairs = p.highway === 'steps' || p.indoor === 'steps' || p.room === 'stairs' || p.indoor === 'staircase' || p.room === 'staircase' || p.stairs === 'yes';
        const isElevator = p.highway === 'elevator' || p.room === 'elevator' || p.indoor === 'elevator' || p.amenity === 'elevator';
        const isNamedBridge = (p.bridge === 'yes' || p.indoor === 'bridge' || (p.name && /híd|bridge/i.test(p.name))) && p.name;
        if ((isCorridor || isStairs || isElevator) && !isNamedBridge) continue;

        // Épület körvonal és szint/fal elemek kizárása
        if (p.building && !p.indoor && !p.room) continue;
        if (p.indoor === 'level' || p.indoor === 'wall') continue;

        // A Könyvtárhoz csatolt, kizárólag a híd felől elérhető termeket (access: 'bridge') a K épületben
        // kizárjuk a helyi találatok közül (a KT keresési indexéből b: 'KT' érhetők el).
        // Az access: 'k' és 'both' termek (pl. KF53, KMF51) helyi találatok maradnak!
        if (currentBuildingKey === 'K' && typeof getLibraryRoomAccess === 'function' && getLibraryRoomAccess(f) === 'bridge') continue;

        const name = normalizeRoomId(p.name);
        const ref = normalizeRoomId(p.ref);
        const altName = normalizeRoomId(p.alt_name);

        // Csak nevesített vagy ref számmal ellátott elemeket keresünk
        if (!name && !ref && !altName) continue;

        const rawLvl = getLevelsFromFeature(f)[0] || "0";
        const lvlChars = getLevelChars(currentBuildingKey, rawLvl);

        // Aliasok (kombinációk) dinamikus generálása
        const aliases = new Set();
        const canonRef = getCanonicalRoomCode(p, currentBuildingKey);
        const cleanCanon = normalizeRoomId(canonRef);
        if (cleanCanon) {
            aliases.add(cleanCanon);
            if (cleanCanon.startsWith("kmf")) {
                aliases.add("k" + cleanCanon.slice(3));
                aliases.add("mf" + cleanCanon.slice(3));
            } else if (cleanCanon.startsWith("kf")) {
                aliases.add("k" + cleanCanon.slice(2));
                aliases.add("f" + cleanCanon.slice(2));
            }
        }
        if (ref) {
            aliases.add(ref);
            aliases.add(bKey + ref);
            lvlChars.forEach(lvl => {
                if (!ref.startsWith(lvl)) {
                    aliases.add(lvl + ref);
                    aliases.add(bKey + lvl + ref);
                }
            });
            if (ref.startsWith(bKey) && ref.length > bKey.length) {
                aliases.add(ref.slice(bKey.length));
            }
        }
        if (altName) {
            aliases.add(altName);
            aliases.add(bKey + altName);
        }

        let bestScore = 0;

        // 1. Prioritás: Pontos egyezés (Exact Match)
        if ((ref && (cleanTerm === ref || cleanTerm === bKey + ref)) || (cleanCanon && cleanTerm === cleanCanon)) {
            bestScore = Math.max(bestScore, 1100);
        } else if (altName && (cleanTerm === altName || cleanTerm === bKey + altName)) {
            bestScore = Math.max(bestScore, 1050);
        } else if (name && (cleanTerm === name || cleanTerm === bKey + name)) {
            bestScore = Math.max(bestScore, 1020);
        } else if (aliases.has(cleanTerm)) {
            bestScore = Math.max(bestScore, 1000);
        }

        // 2. Prioritás: Prefixes egyezés (Prefix Match)
        if (bestScore < 1000) {
            if (cleanCanon && cleanCanon.startsWith(cleanTerm)) {
                bestScore = Math.max(bestScore, 860 - (cleanCanon.length - cleanTerm.length) * 5);
            } else if (ref && (bKey + ref).startsWith(cleanTerm)) {
                bestScore = Math.max(bestScore, 850 - ((bKey + ref).length - cleanTerm.length) * 5);
            } else if (ref && ref.startsWith(cleanTerm)) {
                bestScore = Math.max(bestScore, 800 - (ref.length - cleanTerm.length) * 5);
            } else if (altName && altName.startsWith(cleanTerm)) {
                bestScore = Math.max(bestScore, 750);
            } else if (name && name.startsWith(cleanTerm)) {
                bestScore = Math.max(bestScore, 700);
            } else {
                for (const alias of aliases) {
                    if (alias.startsWith(cleanTerm)) {
                        bestScore = Math.max(bestScore, 750 - (alias.length - cleanTerm.length) * 5);
                        break;
                    }
                }
            }
        }

        // 3. Prioritás: Tartalmazási egyezés (Contains Match) & Többszavas keresés
        if (bestScore < 700) {
            if (words.length > 1) {
                const allWordsMatch = words.every(w => (name && name.includes(w)) || (altName && altName.includes(w)) || (ref && ref.includes(w)));
                if (allWordsMatch) {
                    bestScore = Math.max(bestScore, 650);
                }
            }
            if (altName && altName.includes(cleanTerm)) {
                bestScore = Math.max(bestScore, 600);
            } else if (name && name.includes(cleanTerm)) {
                bestScore = Math.max(bestScore, 500);
            } else if (ref && ref.includes(cleanTerm) && cleanTerm.length >= 3) {
                bestScore = Math.max(bestScore, 400);
            }
        }

        // 4. Prioritás: Természetes nyelvi keresés fallback (pl. "keresem a k133-at")
        if (bestScore === 0 && cleanTerm.length > 5) {
            for (const alias of aliases) {
                if (alias.length >= 3 && cleanTerm.includes(alias)) {
                    bestScore = Math.max(bestScore, 300);
                    break;
                }
            }
        }

        // 5. Prioritás: Teremcímkék (Tags) vizsgálata
        if (matchedTags.length > 0) {
            if (f._roomData === undefined) {
                f._roomData = (typeof findBestRoomMatch === 'function')
                    ? findBestRoomMatch(p.name, p.ref, rawLvl, currentBuildingKey, p.alt_name)
                    : null;
            }
            const roomData = f._roomData;
            let bestTag = null;
            for (const tag of matchedTags) {
                if (roomHasTag(roomData, tag.key, f)) {
                    if (!bestTag || tag.score > bestTag.score) {
                        bestTag = tag;
                    }
                }
            }
            if (bestTag) {
                f._matchedTag = bestTag.label;
                f._matchedTagIcon = bestTag.icon;
                bestScore = Math.max(bestScore, bestTag.score);
            }
        }

        if (bestScore > 0) {
            scored.push({ feature: f, score: bestScore });
        }
    }

    // Relevancia szerint csökkenő sorrendbe rendezés
    scored.sort((a, b) => b.score - a.score);
    return scored.map(s => {
        s.feature._isLocal = true;
        s.feature._buildingKey = currentBuildingKey;
        s.feature._score = s.score;
        return s.feature;
    });
}

/**
 * Aszinkron módon betölti a campus összes épületét tartalmazó könnyűsúlyú keresési indexet.
 * @returns {Promise<Object[]>}
 */
async function loadSearchIndex() {
    if (globalSearchIndex) return globalSearchIndex;
    if (isSearchIndexLoading) return [];
    isSearchIndexLoading = true;
    try {
        const res = await fetch('./data/search_index.json');
        if (res.ok) {
            globalSearchIndex = await res.json();
        }
    } catch (err) {
        console.warn('⚠️ Nem sikerült betölteni a globális keresési indexet:', err);
    } finally {
        isSearchIndexLoading = false;
    }
    return globalSearchIndex;
}

/**
 * A BME kampusz mind a 29 épületét keresi (név, kód, alternatív név, leírás alapján).
 * Ha a felhasználó pl. "Q", "Q épület", "CH", "Kémia", "Schönherz", "Könyvtár" kifejezésekre keres,
 * a releváns épületek közvetlenül a lista élére kerülnek.
 * @param {string} term - A keresési kifejezés.
 * @returns {Object[]} A megtalált épületek listája.
 */
function searchCampusBuildings(term) {
    if (!term) return [];
    const cleanTerm = normalizeRoomId(term);
    if (!cleanTerm) return [];

    let buildingList = [];
    if (globalSearchIndex && Array.isArray(globalSearchIndex)) {
        buildingList = globalSearchIndex.filter(item => item.isBuilding);
    }
    if (buildingList.length === 0 && campusGeoJsonData && Array.isArray(campusGeoJsonData.features)) {
        buildingList = campusGeoJsonData.features.map(f => {
            const p = f.properties || {};
            const code = (p.code || p.key || "").toUpperCase();
            return {
                id: f.id || `campus_${code}`,
                b: code,
                ref: code,
                name: p.name || `${code} épület`,
                alt: `${p.name || ''} ${code} épület`,
                lvl: "0",
                isBuilding: true,
                hasIndoor: p.hasIndoor === true || p.hasIndoor === 'true'
            };
        });
    }

    if (buildingList.length === 0) return [];

    const scored = [];

    for (const b of buildingList) {
        const bCode = (b.b || b.ref || "").toLowerCase();
        const bName = normalizeRoomId(b.name);
        const bAlt = normalizeRoomId(b.alt || "");
        const bRef = normalizeRoomId(b.ref || "");

        let score = 0;

        // 1. Pontos épületkód egyezés (pl. "Q", "CH", "K", "KT")
        if (cleanTerm === bCode || cleanTerm === bRef) {
            score = 1500;
        }
        // 2. Pontos "X épület" vagy teljes név egyezés (pl. "qepulet", "kemia", "schonherz")
        else if (cleanTerm === bCode + "epulet" || cleanTerm === bRef + "epulet" || (bName && cleanTerm === bName)) {
            score = 1450;
        }
        // 3. Név / alternatív név kezdete (pl. "kemi...", "schon...", "konyvt...")
        else if (bName && bName.startsWith(cleanTerm)) {
            score = 1350 - (bName.length - cleanTerm.length) * 2;
        }
        // 4. Prefix vagy tartalmazás az alternatív névben / címben
        else if ((bCode + "epulet").startsWith(cleanTerm) || (bRef + "epulet").startsWith(cleanTerm)) {
            score = 1250;
        }
        else if (bAlt && bAlt.includes(cleanTerm)) {
            score = 1200;
        }
        else if (bName && cleanTerm.length >= 3 && bName.includes(cleanTerm)) {
            score = 1150;
        }

        if (score > 0) {
            scored.push({
                hit: {
                    id: b.id || `campus_${b.b}`,
                    properties: {
                        ref: b.ref || b.b,
                        name: b.name,
                        alt_name: b.alt,
                        level: "0",
                        'level:ref': "",
                        _isBuilding: true,
                        hasIndoor: b.hasIndoor
                    },
                    _buildingKey: b.b,
                    _isBuilding: true,
                    _hasIndoor: b.hasIndoor,
                    _isLocal: false,
                    _score: score
                },
                score: score
            });
        }
    }

    scored.sort((a, b) => b.score - a.score);
    return scored.map(s => s.hit);
}

/**
 * A globális keresési indexben keres az aktuális épülettől ELTÉRŐ épületekben.
 * Ugyanazt a pontozási logikát használja, mint a smartFilter, de egy fix pontlevonással (-150),
 * hogy az aktuális épület találatai mindig prioritást élvezzenek.
 * @param {string} term - A keresési kifejezés.
 * @returns {Object[]} A más épületekből származó találati elemek.
 */
function searchOtherBuildings(term) {
    if (!globalSearchIndex || !Array.isArray(globalSearchIndex) || globalSearchIndex.length === 0) {
        loadSearchIndex();
        return [];
    }

    const cleanTerm = normalizeRoomId(term);
    if (cleanTerm.length < 2) return [];

    const matchedTags = getMatchingTags(term);

    const words = term.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").split(/[\s.\-_/()]+/).filter(w => w.length > 1);
    const scored = [];

    for (const item of globalSearchIndex) {
        delete item._matchedTag;
        delete item._matchedTagIcon;

        if (item.isBuilding) continue; // Épületeket a searchCampusBuildings kezeli
        // Kizárólag más épületekben keresünk (nincs duplikáció a jelenlegi épülettel!)
        if (item.b === currentBuildingKey) continue;

        const bKey = item.b.toLowerCase();
        const name = normalizeRoomId(item.name);
        const ref = normalizeRoomId(item.ref);
        const altName = normalizeRoomId(item.alt);

        if (!name && !ref && !altName) continue;

        const rawLvl = item.lvl || "0";
        const lvlChars = getLevelChars(item.b, rawLvl);

        const aliases = new Set();
        const canonRef = getCanonicalRoomCode(item, item.b);
        const cleanCanon = normalizeRoomId(canonRef);
        if (cleanCanon) {
            aliases.add(cleanCanon);
            if (cleanCanon.startsWith("kmf")) {
                aliases.add("k" + cleanCanon.slice(3));
                aliases.add("mf" + cleanCanon.slice(3));
            } else if (cleanCanon.startsWith("kf")) {
                aliases.add("k" + cleanCanon.slice(2));
                aliases.add("f" + cleanCanon.slice(2));
            }
        }
        if (ref) {
            aliases.add(ref);
            aliases.add(bKey + ref);
            lvlChars.forEach(lvl => {
                if (!ref.startsWith(lvl)) {
                    aliases.add(lvl + ref);
                    aliases.add(bKey + lvl + ref);
                }
            });
            if (ref.startsWith(bKey) && ref.length > bKey.length) {
                aliases.add(ref.slice(bKey.length));
            }
        }
        if (altName) {
            aliases.add(altName);
            aliases.add(bKey + altName);
        }

        let bestScore = 0;

        // 1. Prioritás: Pontos egyezés (Exact Match)
        if ((ref && (cleanTerm === ref || cleanTerm === bKey + ref)) || (cleanCanon && cleanTerm === cleanCanon)) {
            bestScore = Math.max(bestScore, 1100);
        } else if (altName && (cleanTerm === altName || cleanTerm === bKey + altName)) {
            bestScore = Math.max(bestScore, 1050);
        } else if (name && (cleanTerm === name || cleanTerm === bKey + name)) {
            bestScore = Math.max(bestScore, 1020);
        } else if (aliases.has(cleanTerm)) {
            bestScore = Math.max(bestScore, 1000);
        }

        // 2. Prioritás: Prefixes egyezés (Prefix Match)
        if (bestScore < 1000) {
            if (cleanCanon && cleanCanon.startsWith(cleanTerm)) {
                bestScore = Math.max(bestScore, 860 - (cleanCanon.length - cleanTerm.length) * 5);
            } else if (ref && (bKey + ref).startsWith(cleanTerm)) {
                bestScore = Math.max(bestScore, 850 - ((bKey + ref).length - cleanTerm.length) * 5);
            } else if (ref && ref.startsWith(cleanTerm)) {
                bestScore = Math.max(bestScore, 800 - (ref.length - cleanTerm.length) * 5);
            } else if (altName && altName.startsWith(cleanTerm)) {
                bestScore = Math.max(bestScore, 750);
            } else if (name && name.startsWith(cleanTerm)) {
                bestScore = Math.max(bestScore, 700);
            } else {
                for (const alias of aliases) {
                    if (alias.startsWith(cleanTerm)) {
                        bestScore = Math.max(bestScore, 750 - (alias.length - cleanTerm.length) * 5);
                        break;
                    }
                }
            }
        }

        // 3. Prioritás: Tartalmazási egyezés (Contains Match) & Többszavas keresés
        if (bestScore < 700) {
            if (words.length > 1) {
                const allWordsMatch = words.every(w => (name && name.includes(w)) || (altName && altName.includes(w)) || (ref && ref.includes(w)));
                if (allWordsMatch) {
                    bestScore = Math.max(bestScore, 650);
                }
            }
            if (altName && altName.includes(cleanTerm)) {
                bestScore = Math.max(bestScore, 600);
            } else if (name && name.includes(cleanTerm)) {
                bestScore = Math.max(bestScore, 500);
            } else if (ref && ref.includes(cleanTerm) && cleanTerm.length >= 3) {
                bestScore = Math.max(bestScore, 400);
            }
        }

        // 4. Prioritás: Természetes nyelvi keresés fallback (pl. "keresem a ib028-at")
        if (bestScore === 0 && cleanTerm.length > 5) {
            for (const alias of aliases) {
                if (alias.length >= 3 && cleanTerm.includes(alias)) {
                    bestScore = Math.max(bestScore, 300);
                    break;
                }
            }
        }

        // 5. Prioritás: Teremcímkék (Tags) vizsgálata
        if (matchedTags.length > 0) {
            if (item._roomData === undefined) {
                item._roomData = (typeof findBestRoomMatch === 'function')
                    ? findBestRoomMatch(item.name, item.ref, rawLvl, item.b, item.alt)
                    : null;
            }
            const roomData = item._roomData;
            let bestTag = null;
            for (const tag of matchedTags) {
                if (roomHasTag(roomData, tag.key, item)) {
                    if (!bestTag || tag.score > bestTag.score) {
                        bestTag = tag;
                    }
                }
            }
            if (bestTag) {
                item._matchedTag = bestTag.label;
                item._matchedTagIcon = bestTag.icon;
                bestScore = Math.max(bestScore, bestTag.score);
            }
        }

        if (bestScore > 0) {
            // Enyhe pontszám-levonás (-150) a más épületbeli találatoknak,
            // hogy az aktuális épület azonos szintű egyezései mindig előrébb végezzenek
            const adjustedScore = bestScore - 150;
            scored.push({
                item: {
                    id: item.id,
                    properties: {
                        ref: item.ref,
                        name: item.name,
                        alt_name: item.alt,
                        level: item.lvl,
                        'level:ref': item.lref
                    },
                    _buildingKey: item.b,
                    _isLocal: false,
                    _score: adjustedScore,
                    _matchedTag: item._matchedTag,
                    _matchedTagIcon: item._matchedTagIcon
                },
                score: adjustedScore
            });
        }
    }

    scored.sort((a, b) => b.score - a.score);
    return scored;
}

/**
 * Összefűzi az épületek, a helyi és más épületek találatait pontszám szerint,
 * deduplikálva, pontszám szerint rendezve.
 * @param {Object[]} localHits - A jelenlegi épületből származó találatok (smartFilter).
 * @param {Object[]} otherHits - A más épületekből származó találatok (searchOtherBuildings).
 * @param {Object[]} [buildingHits=[]] - A kampusz épületeinek találatai (searchCampusBuildings).
 * @returns {Object[]} A rendezett, egyesített találati lista.
 */
function mergeSearchResults(localHits, otherHits, buildingHits = []) {
    const combined = [];
    const seenIds = new Set();

    for (const b of buildingHits) {
        if (!seenIds.has(b.id)) {
            seenIds.add(b.id);
            combined.push({ hit: b, score: b._score || 1300 });
        }
    }

    for (const h of localHits) {
        h._isLocal = true;
        h._buildingKey = currentBuildingKey;
        seenIds.add(h.id);
        combined.push({ hit: h, score: h._score || 1000 });
    }

    for (const o of otherHits) {
        if (!seenIds.has(o.item.id)) {
            seenIds.add(o.item.id);
            combined.push({ hit: o.item, score: o.score });
        }
    }

    combined.sort((a, b) => b.score - a.score);
    return combined.map(c => c.hit);
}

/**
 * Segédfüggvény a szobaazonosítók és keresési kifejezések normalizálására.
 * Eltávolítja az ékezeteket, szóközöket, pontokat és kötőjeleket, majd kisbetűssé alakítja a szöveget.
 * @param {string} str - A formázandó, eredeti szöveg.
 * @returns {string} A normalizált, megtisztított szöveg.
 */
function normalizeRoomId(str) {
    if(!str) return "";
    return str.normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[\s.\-_/()]/g, '').toLowerCase();
}

/** A Könyvtárhoz csatolt K épületi olvasótermek és összekötő híd OSM azonosítói. */
const LIBRARY_EXTENSION_OSM_IDS = [
    'way/1564033986', // Sóhajok Hídja (folyosóvonal)
    'way/1530062494', // Sóhajok Hídja (poligon)
    'way/1467348484', // KMF50 Gazdaság- és Társadalomtudományi Olvasó
    'way/1467348447', // KMF51 Emeleti közösségi terem
    'way/1467348448', // KMF51 Emeleti közösségi terem
    'way/1465997021', // KF53 Tankönyvolvasó
    'way/1465997085'  // KF53 Tankönyvolvasó
];

/**
 * Meghatározza, hogy egy térképelem a Könyvtárhoz csatolt K épületi könyvtári terekhez tartozik-e.
 * @param {Object} f - GeoJSON elem vagy properties objektum.
 * @returns {boolean}
 */
function isLibraryRoomFeature(f) {
    if (!f) return false;
    const featId = f.id || f._originalId || (f.properties && (f.properties.id || f.properties.osm_id));
    if (featId && typeof LIBRARY_EXTENSION_OSM_IDS !== 'undefined' && LIBRARY_EXTENSION_OSM_IDS.includes(featId)) return true;
    if (f.properties && (f.properties.isLibraryExtension || f.properties._libraryExtension)) return true;
    if (f.isLibraryExtension || f._libraryExtension) return true;
    const p = f.properties || f;
    const ref = (p.ref ? String(p.ref).trim().replace(/^k[.\-_/]?/i, "") : '');
    const lvl = String(p.level !== undefined ? p.level : (p.lvl !== undefined ? p.lvl : '')).split(';')[0].trim();
    const lref = String(p['level:ref'] || p.lref || '').trim().toUpperCase();
    if ((ref === '50' || ref === '51') && (lvl === '1' || lref === 'MF')) return true;
    if (ref === '53' && (lvl === '0' || lref === '0')) return true;
    return false;
}

/**
 * Visszaadja a könyvtári bővítmény terének hozzáférési típusát ('bridge' | 'k' | 'both').
 * @param {Object} f - GeoJSON feature vagy properties objektum.
 * @returns {string} 'bridge' | 'k' | 'both' (vagy üres string ha nem könyvtári terem).
 */
function getLibraryRoomAccess(f) {
    if (!f) return '';
    const p = f.properties || f;
    if (p.libraryAccess) return p.libraryAccess;
    if (f.libraryAccess) return f.libraryAccess;
    const featId = f.id || f._originalId || p.id || p.osm_id;
    if (featId === 'way/1530062494' || featId === 'way/1564033986' || featId === 'way/1467348484') return 'bridge';
    if (featId === 'way/1467348447' || featId === 'way/1467348448') return 'both';
    if (featId === 'way/1465997085' || featId === 'way/1465997021') return 'k';

    const clean = p.ref ? String(p.ref).trim().replace(/^k[.\-_/]?/i, "") : '';
    const lvl = String(p.level !== undefined ? p.level : (p.lvl !== undefined ? p.lvl : '')).split(';')[0].trim();
    const lref = String(p['level:ref'] || p.lref || '').trim().toUpperCase();
    if (clean === '50' && (lvl === '1' || lref === 'MF')) return 'bridge';
    if (clean === '51' && (lvl === '1' || lref === 'MF')) return 'both';
    if (clean === '53' && (lvl === '0' || lref === '0')) return 'k';
    if (p.name && /sóhajok\s*hídja|bridge/i.test(p.name)) return 'bridge';

    return '';
}

/**
 * Generálja a terem hivatalos, kánonikus szobakódját (pl. KMF50, KF51, K150, K234, IB028, QBF08, E407, R117, KT026).
 * Ha a kód hiányos az OSM-ben (pl. csak "50" vagy "407"), az épület és szint séma alapján kiegészíti azt.
 * @param {Object} p - A térképelem properties objektuma (vagy maga a feature).
 * @param {string} [buildingKey] - Az épület azonosítója (pl. 'K', 'I', 'Q', 'E', 'R', 'KT').
 * @returns {string} A kánonikus szobakód.
 */
function getCanonicalRoomCode(p, buildingKey) {
    if (!p) return "";
    const props = p.properties ? p.properties : p;
    // Ha maga az elem egy épület, nem szabad szobakódot prefixelni vagy generálni!
    if (props._isBuilding || props._isCampusOverview || props.room === 'building' || props.building || p._isBuilding) {
        return "";
    }
    if (!props.ref) return "";

    const b = (buildingKey || p._buildingKey || (p.properties && p.properties._buildingKey) || currentBuildingKey || "").trim().toUpperCase();
    const clean = String(props.ref).trim();
    const norm = clean.toLowerCase().replace(/[\s.\-_/()]/g, "");
    let rawLvl = String(props.level !== undefined ? props.level : (props.lvl !== undefined ? props.lvl : "")).split(";")[0].trim();
    const lref = (props['level:ref'] || props.lref || "").trim().toUpperCase();

    if (b === "K") {
        if (norm.startsWith("kmf")) return "KMF" + clean.replace(/^k[.\-_/]?mf[.\-_/]?/i, "").toUpperCase();
        if (norm.startsWith("kf")) return "KF" + clean.replace(/^k[.\-_/]?f[.\-_/]?/i, "").toUpperCase();
        if (norm.startsWith("ka")) return "KA" + clean.replace(/^k[.\-_/]?a[.\-_/]?/i, "").toUpperCase();

        const cleanNum = clean.replace(/^k[.\-_/]?/i, "").trim();
        const normNum = cleanNum.toLowerCase().replace(/[\s.\-_/()]/g, "");

        if (normNum.startsWith("mf")) return "KMF" + cleanNum.replace(/^mf[.\-_/]?/i, "").toUpperCase();
        if (normNum.startsWith("f")) return "KF" + cleanNum.replace(/^f[.\-_/]?/i, "").toUpperCase();
        if (normNum.startsWith("a")) return "KA" + cleanNum.replace(/^a[.\-_/]?/i, "").toUpperCase();
        if (/^[1-4]/.test(normNum)) return "K" + cleanNum.toUpperCase();

        if (!rawLvl) {
            if (cleanNum === "50" || cleanNum === "51" || (props.id && (props.id === 'way/1467348484' || props.id === 'way/1467348447' || props.id === 'way/1467348448'))) {
                rawLvl = "1";
            } else if (cleanNum === "53" || (props.id && (props.id === 'way/1465997021' || props.id === 'way/1465997085'))) {
                rawLvl = "0";
            } else {
                rawLvl = "0";
            }
        }

        if (rawLvl === "0" || lref === "0") {
            return "KF" + cleanNum.toUpperCase();
        }
        if (rawLvl === "1" || lref === "MF") {
            return "KMF" + cleanNum.toUpperCase();
        }
        if (rawLvl === "2" || lref === "1") {
            if (cleanNum.startsWith("1")) return "K" + cleanNum.toUpperCase();
            return "K1" + cleanNum.toUpperCase();
        }
        if (rawLvl === "3" || lref === "2") {
            if (cleanNum.startsWith("2")) return "K" + cleanNum.toUpperCase();
            return "K2" + cleanNum.toUpperCase();
        }
        if (rawLvl === "4" || lref === "3") {
            if (cleanNum.startsWith("3")) return "K" + cleanNum.toUpperCase();
            return "K3" + cleanNum.toUpperCase();
        }
        if (rawLvl === "-1" || lref === "-1") {
            if (cleanNum.toUpperCase().startsWith("A")) return "K" + cleanNum.toUpperCase();
            return "KA" + cleanNum.toUpperCase();
        }
        return "K" + cleanNum.toUpperCase();
    }

    if (b === "I") {
        if (/^i[a-z0-9]/i.test(norm)) {
            return "I" + clean.replace(/^i[.\-_/]?/i, "").toUpperCase();
        }
        return "I" + clean.toUpperCase();
    }

    if (b === "Q") {
        if (norm.startsWith("q")) {
            return "Q" + clean.replace(/^q[.\-_/]?/i, "").toUpperCase();
        }
        return "Q" + clean.toUpperCase();
    }

    if (b === "E") {
        if (norm.startsWith("e")) {
            return "E" + clean.replace(/^e[.\-_/]?/i, "").toUpperCase();
        }
        return "E" + clean.toUpperCase();
    }

    if (b === "R") {
        if (norm.startsWith("r")) {
            return "R" + clean.replace(/^r[.\-_/]?/i, "").toUpperCase();
        }
        return "R" + clean.toUpperCase();
    }

    if (b === "KT") {
        const featId = props.id || p.id;
        const cleanNum = clean.replace(/^k[.\-_/]?/i, "").trim();
        const isLib = (typeof isLibraryRoomFeature === 'function')
            ? (isLibraryRoomFeature(p) || isLibraryRoomFeature(props))
            : (featId && typeof LIBRARY_EXTENSION_OSM_IDS !== 'undefined' && LIBRARY_EXTENSION_OSM_IDS.includes(featId)) || (props.isLibraryExtension || props._libraryExtension) || ((cleanNum === '50' || cleanNum === '51') && (rawLvl === '1' || lref === 'MF' || !rawLvl)) || (cleanNum === '53' && (rawLvl === '0' || lref === '0' || !rawLvl));
        if (isLib) {
            return getCanonicalRoomCode(p, 'K');
        }
        if (norm.startsWith("kt")) {
            return "KT" + clean.replace(/^kt[.\-_/]?/i, "").toUpperCase();
        }
        return "KT" + clean.toUpperCase();
    }

    if (b && !norm.startsWith(b.toLowerCase())) {
        return b + clean.toUpperCase();
    }
    return clean.toUpperCase();
}

/**
 * Visszaadja a térképelem egységes, formázott megjelenítési nevét.
 * A kánonikus szobakód előre kerül, és a terem neve utána zárójelek nélkül (pl. "E407 Tanterem", "KMF50 Gazdaság- és Társadalomtudományi Olvasó").
 * @param {Object} p - A térképelem properties objektuma (vagy maga a feature).
 * @param {string} [buildingKey] - Az épület azonosítója (ha hiányzik, automatikusan detektálja).
 * @returns {string} A formázott név.
 */
function formatFeatureName(p, buildingKey) {
    if (!p) return "";
    const props = p.properties ? p.properties : p;
    // Ha maga az elem egy épület, tiszta épületnevet adunk vissza szobakód-előtag nélkül
    if (props._isBuilding || props._isCampusOverview || props.room === 'building' || props.building || p._isBuilding) {
        return props.name || (props.code ? `${props.code} épület` : (props.ref ? `${props.ref} épület` : (props.key ? `${props.key} épület` : '')));
    }
    const bKey = buildingKey || p._buildingKey || (p.properties && p.properties._buildingKey) || currentBuildingKey;
    const canonRef = getCanonicalRoomCode(props, bKey);
    const name = (props.name || "").trim();

    if (canonRef && name) {
        const cleanName = normalizeRoomId(name);
        const cleanCanon = normalizeRoomId(canonRef);
        const cleanOrigRef = normalizeRoomId(props.ref);

        // Ha a név megegyezik a kóddal vagy a kánonikus kóddal (pl. ref "76", name "Kf-76", canon "KF76")
        if (cleanName === cleanCanon || cleanName === cleanOrigRef) {
            return canonRef;
        }
        // Ha a név már tartalmazza a kánonikus kódot (pl. "K150 Tanterem")
        if (cleanName.includes(cleanCanon)) {
            return name;
        }
        // Egyébként: "<KánonikusKód> <Név>"
        return `${canonRef} ${name}`;
    }

    return canonRef || name || "";
}

// === ÉPÜLET KONFIGURÁCIÓ ===
const BUILDINGS = {
    "K": { name: "K Épület", center: [47.4816562, 19.0559196], zoom: 19, regex: /^K/i, defaultLevel: "1" },
    "I": { name: "I Épület", center: [47.472616, 19.059552], zoom: 20, regex: /^I/i },
    "Q": { name: "Q Épület", center: [47.473410, 19.059555], zoom: 20, regex: /^Q/i },
    "E": { name: "E Épület", center: [47.477857, 19.057739], zoom: 20, regex: /^E/i },
    "R": { name: "R Épület", center: [47.4789527, 19.0591848], zoom: 19, regex: /^R/i },
    "KT": { name: "Könyvtár", center: [47.480874, 19.054276], zoom: 20, regex: /^KT/i },
    "CH": { name: "CH Épület", center: [47.4827606, 19.0543311], zoom: 19, regex: /^CH/i, wip: true },
    "F": { name: "F Épület", center: [47.4798936, 19.0543474], zoom: 19, regex: /^F/i, wip: true }
};

/**
 * Visszaadja, hogy az adott épület korai (WIP) térképezési fázisban van-e.
 * @param {string} buildingKey - Az épület azonosítója (pl. "CH", "F").
 * @returns {boolean}
 */
function isBuildingWip(buildingKey) {
    const k = (buildingKey || '').toUpperCase();
    return Boolean(k && BUILDINGS[k] && BUILDINGS[k].wip === true);
}

/**
 * Visszaadja az adott épülethez tartozó alapértelmezett kezdő szintet.
 * @param {string} [buildingKey=currentBuildingKey] - Az épület azonosítója (pl. "K", "I").
 * @returns {string} Az alapértelmezett szint azonosítója (pl. "1" a K épületnél, "0" másutt).
 */
function getDefaultLevelForBuilding(buildingKey = currentBuildingKey) {
    const b = BUILDINGS[buildingKey];
    return (b && b.defaultLevel) ? b.defaultLevel : "0";
}


// === A NAGY SZÍN-BIBLIA ===
// Itt vannak definiálva a változók és az alapértelmezett értékeik (Dark / Light)
const THEME_VARS = {
    // --- ALAPOK (UI & Háttér) ---
    '--bg-body':           { dark: '#000000', light: '#ffffff', label: 'Háttér (Body)' },
    '--bg-surface':        { dark: '#1e1e1e', light: '#ffffff', label: 'Kártya Háttér' },
    '--bg-element':        { dark: '#333333', light: '#e0e0e0', label: 'Gomb/Input Háttér' },
    '--bg-button-glass':   { dark: 'rgba(255,255,255,0.1)', light: 'rgba(0,0,0,0.05)', label: 'Üveg Gomb' },
    '--text-main':         { dark: '#ffffff', light: '#1c1c1e', label: 'Fő Szöveg' },
    '--text-sub':          { dark: '#aaaaaa', light: '#666666', label: 'Másodlagos Szöveg' },
    '--border-color':      { dark: '#333333', light: '#d1d1d1', label: 'Keretek' },
    '--icon-color':        { dark: '#aaaaaa', light: '#666666', label: 'Ikonok' },
    '--icon-color-active': { dark: '#ffffff', light: '#000000', label: 'Aktív Ikon' },
    
    '--color-ui-active':   { dark: '#8A2432', light: '#8A2432', label: 'Aktív Gomb/Switch' },
    '--color-ui-active-text': { dark: '#ffffff', light: '#ffffff', label: 'Aktív Gomb Szöveg' },

    // --- TÉRKÉP ELEMEK (Szobák & Falak) ---
    '--color-room':        { dark: '#00897b', light: '#c4fff5', label: 'Szoba Kitöltés' },
    '--color-room-stroke': { dark: '#26a69a', light: '#6aa795', label: 'Szoba Körvonal' },
    '--color-room-text':   { dark: '#ffffff', light: '#000000', label: 'Szoba Felirat' },
    
    '--color-corridor':    { dark: '#444444', light: '#cccccc', label: 'Folyosó Fal' },
    '--color-corridor-fill':{ dark: 'rgba(34, 34, 34, 0.5)', light: 'rgba(0, 0, 0, 0.08)', label: 'Folyosó Kitöltés' },
    
    '--color-outline':     { dark: '#ffffff', light: '#555555', label: 'Épület Körvonal' },
    '--color-floor-fill':  { dark: '#0d0d0d', light: '#f5f5f5', label: 'Épület/Padló Kitöltés' },
    
    '--color-door':        { dark: '#ffffff', light: '#333333', label: 'Ajtók' },
    '--color-highlight':   { dark: '#ffeb3b', light: '#ffab00', label: 'Kijelölés (Highlight)' },

    // --- NAVIGÁCIÓ & POI ---
    '--color-route-primary':   { dark: '#ff1744', light: '#ff1744', label: 'Útvonal (Séta)' },
    '--color-route-secondary': { dark: '#ffeb3b', light: '#f9a825', label: 'Útvonal (Lépcső/Más)' },
    '--color-arrow':           { dark: '#8b0000', light: '#8b0000', label: 'Irányjelző Nyíl' },
    
    '--color-stairs':          { dark: '#2e7d32', light: '#5baa3c', label: 'Lépcső Kitöltés' },
    '--color-stairs-stroke':   { dark: '#2e7d32', light: '#117819', label: 'Lépcső Körvonal' }, // ÚJ
    
    '--color-elevator':        { dark: '#7e57c2', light: '#7e57c2', label: 'Lift Kitöltés' }, // ÚJ (külön)
    '--color-elevator-stroke': { dark: '#7e57c2', light: '#512da8', label: 'Lift Körvonal' }, // ÚJ
    
    '--color-toilet-fill':     { dark: '#0d47a1', light: '#159fce', label: 'WC Kitöltés' },
    '--color-toilet-stroke':   { dark: '#42a5f5', light: '#3f7cad', label: 'WC Körvonal' },
    
    '--color-nav-bg':          { dark: '#4a4458', light: '#e0e0e0', label: 'Nav "Innen" Gomb' },
    '--color-nav-text':        { dark: '#e8def8', light: '#333333', label: 'Nav "Innen" Szöveg' }
};

// === SZÍNTÉMÁK DEFINÍCIÓJA ===
// SET THEMES HERE
const COLOR_THEMES = {
    'default': {
        name: 'Alapértelmezett',
        samples: ['#8A2432', '#00897b', '#ffffff'],
        overrides: { 
            dark: {}, 
            light: {
                '--bg-body': '#ffffff',
                '--bg-surface': '#ffffff',
                '--bg-element': '#e0e0e0',
                '--bg-button-glass': 'rgba(0,0,0,0.05)',
                '--text-main': '#1c1c1e',
                '--text-sub': '#666666',
                '--border-color': '#d1d1d1',
                '--icon-color': '#666666',
                '--icon-color-active': '#000000',
                '--color-ui-active': '#8A2432',
                '--color-ui-active-text': '#ffffff',
                '--color-room': '#c4fff5',
                '--color-room-stroke': '#6aa795',
                '--color-room-text': '#000000',
                '--color-corridor': '#cccccc',
                '--color-corridor-fill': 'rgba(0, 0, 0, 0.08)',
                '--color-outline': '#555555',
                '--color-floor-fill': '#f5f5f5',
                '--color-door': '#333333',
                '--color-highlight': '#ffab00',
                '--color-route-primary': '#ff1744',
                '--color-route-secondary': '#f9a825',
                '--color-arrow': '#8b0000',
                '--color-stairs': '#5baa3c',
                '--color-stairs-stroke': '#117819',
                '--color-elevator': '#7e57c2',
                '--color-elevator-stroke': '#512da8',
                '--color-toilet-fill': '#159fce',
                '--color-toilet-stroke': '#3f7cad',
                '--color-nav-bg': '#e0e0e0',
                '--color-nav-text': '#333333'
            } 
        } 
    },
    'ocean': {
        name: 'Ocean',
        samples: ['#4fc3f7', '#0277bd', '#f50057'],
        overrides: {
            dark: {
                '--color-room': '#0277bd',
                '--color-room-stroke': '#004c8c',
                '--color-toilet-fill': '#006064',
                '--color-toilet-stroke': '#26a69a',
                '--color-stairs': '#00695c',
                '--color-stairs-stroke': '#004d40',
                '--color-route-primary': '#f50057',
                '--color-ui-active': '#4fc3f7',
                '--color-ui-active-text': '#000000'
            },
            light: {
                '--color-room': '#0288d1', 
                '--color-room-stroke': '#01579b',
                '--color-route-primary': '#d81b60',
                '--color-ui-active': '#0288d1',
                '--color-ui-active-text': '#ffffff'
            }
        }
    },
    'nature': {
        name: 'Nature',
        samples: ['#a5d6a7', '#558b2f', '#e65100'],
        overrides: {
            dark: {
                '--color-room': '#558b2f',
                '--color-room-stroke': '#33691e',
                '--color-toilet-fill': '#33691e',
                '--color-toilet-stroke': '#689f38',
                '--color-stairs': '#33691e',
                '--color-stairs-stroke': '#1b5e20',
                '--color-route-primary': '#e65100',
                '--bg-body': '#1b2e1b',
                '--color-ui-active': '#a5d6a7',
                '--color-ui-active-text': '#000000'
            },
            light: {
                '--color-room': '#7cb342',
                '--color-room-stroke': '#558b2f',
                '--color-route-primary': '#ef6c00',
                '--bg-body': '#f1f8e9',
                '--color-ui-active': '#558b2f',
                '--color-ui-active-text': '#ffffff'
            }
        }
    },
    'lover': {
        name: 'Lover',
        samples: ['#ff80ce', '#62bbe3', '#ed9cff'], 
        overrides: {
            dark: {
                // UI & Text
                '--color-ui-active': '#ff80ce',      // A fő pink
                '--color-ui-active-text': '#7d2b47', // Sötétbordó szöveg
                
                // Térkép
                '--color-room': '#ff80ce',
                '--color-room-stroke': '#c5499c',    // Sötétebb pink keret
                
                // WC (Lover Sky Blue)
                '--color-toilet-fill': '#62bbe3',
                '--color-toilet-stroke': '#16a0de',
                
                // Lépcső & Lift (Purple Mist)
                '--color-stairs': '#ed9cff',
                '--color-stairs-stroke': '#b566cc',
                '--color-elevator': '#ed9cff',
                '--color-elevator-stroke': '#b566cc',
                
                // Útvonal
                '--color-route-primary': '#FF1744'
            },
            light: {
                // Light módban picit finomítunk, hogy ne égjen ki a szem fehér háttéren
                '--color-ui-active': '#f06292',
                '--color-ui-active-text': '#ffffff',
                
                '--color-room': '#f8bbd0',           // Pasztell pink
                '--color-room-stroke': '#f06292',
                
                '--color-toilet-fill': '#81d4fa',
                '--color-toilet-stroke': '#29b6f6',
                
                '--color-stairs': '#e1bee7',
                '--color-stairs-stroke': '#ba68c8',
                '--color-elevator': '#e1bee7',
                '--color-elevator-stroke': '#ba68c8'
            }
        }
    },
    'golden': {
        name: 'Golden',
        samples: ['#FBC02D', '#26C6DA', '#FFB74D'],
        overrides: {
            dark: {
                // UI & Text (Fekete szöveg az aranyon, mert úgy olvasható)
                '--color-ui-active': '#FBC02D',
                '--color-ui-active-text': '#000000',
                
                // Térkép
                '--color-room': '#FBC02D',
                '--color-room-stroke': '#c49000',    // Sötét arany/barna keret
                
                // WC (Türkiz kontraszt)
                '--color-toilet-fill': '#26C6DA',
                '--color-toilet-stroke': '#00ACC1',
                
                // Lépcső & Lift (Bronz)
                '--color-stairs': '#FFB74D',
                '--color-stairs-stroke': '#f57c00',
                '--color-elevator': '#FFA726',
                '--color-elevator-stroke': '#e65100',
                
                // Útvonal
                '--color-route-primary': '#D32F2F'
            },
            light: {
                // Light módban az arany maradhat, mert elég sötét sárga
                '--color-ui-active': '#FBC02D',
                '--color-ui-active-text': '#000000',
                
                '--color-room': '#fff176',           // Világosabb sárga fill
                '--color-room-stroke': '#fbc02d',    // Arany keret
                
                '--color-stairs': '#ffcc80',
                '--color-stairs-stroke': '#fb8c00',
                '--color-elevator': '#ffb74d',
                '--color-elevator-stroke': '#f57c00'
            }
        }
    },
    'hacker': {
        name: 'Hacker',
        samples: ['#00FF00', '#FFFFFF', '#000000'],
        overrides: {
            dark: {
                '--bg-body': '#121212',
                '--bg-surface': 'rgba(0, 0, 0, 1)',
                '--bg-element': '#333333',
                '--bg-button-glass': 'rgba(255,255,255,0.1)',
                '--text-main': '#ffffff',
                '--text-sub': '#aaaaaa',
                '--border-color': '#333333',
                '--icon-color': '#aaaaaa',
                '--icon-color-active': '#ffffff',
                '--color-ui-active': 'rgba(0, 255, 20.494345491929458, 1)',
                '--color-ui-active-text': 'rgba(0, 0, 0, 1)',
                '--color-room': 'rgba(0, 0, 0, 1)',
                '--color-room-stroke': 'rgba(9.018592812529494, 255, 0, 1)',
                '--color-room-text': '#ffffff',
                '--color-corridor': '#444444',
                '--color-corridor-fill': 'rgba(34, 34, 34, 0.5)',
                '--color-outline': '#ffffff',
                '--color-floor-fill': 'rgba(0, 0, 0, 1)',
                '--color-door': '#ffffff',
                '--color-highlight': '#ffeb3b',
                '--color-route-primary': '#ff1744',
                '--color-route-secondary': '#ffeb3b',
                '--color-arrow': '#8b0000',
                '--color-stairs': 'rgba(0, 0, 0, 1)',
                '--color-stairs-stroke': '#2e7d32',
                '--color-elevator': 'rgba(0, 0, 0, 1)',
                '--color-elevator-stroke': 'rgba(137.15401172403398, 69.56587138928865, 255, 1)',
                '--color-toilet-fill': 'rgba(0, 0, 0, 1)',
                '--color-toilet-stroke': '#42a5f5',
                '--color-nav-bg': '#4a4458',
                '--color-nav-text': '#e8def8'
            },
            light: {
                '--bg-body': '#121212',
                '--bg-surface': 'rgba(0, 0, 0, 1)',
                '--bg-element': '#333333',
                '--bg-button-glass': 'rgba(255,255,255,0.1)',
                '--text-main': '#ffffff',
                '--text-sub': '#aaaaaa',
                '--border-color': '#333333',
                '--icon-color': '#aaaaaa',
                '--icon-color-active': '#ffffff',
                '--color-ui-active': 'rgba(0, 255, 20.494345491929458, 1)',
                '--color-ui-active-text': 'rgba(0, 0, 0, 1)',
                '--color-room': 'rgba(255, 255, 255, 1)',
                '--color-room-stroke': 'rgba(9.018592812529494, 255, 0, 1)',
                '--color-room-text': 'rgba(0, 0, 0, 1)',
                '--color-corridor': 'rgba(67.99999999999997, 67.99999999999997, 67.99999999999997, 0.4)',
                '--color-corridor-fill': 'rgba(33.999999999999986, 33.999999999999986, 33.999999999999986, 0.15)',
                '--color-outline': '#ffffff',
                '--color-floor-fill': 'rgba(0, 0, 0, 1)',
                '--color-door': '#ffffff',
                '--color-highlight': 'rgba(0, 255, 0, 1)',
                '--color-route-primary': '#ff1744',
                '--color-route-secondary': '#ffeb3b',
                '--color-arrow': '#8b0000',
                '--color-stairs': 'rgba(255, 255, 255, 1)',
                '--color-stairs-stroke': '#2e7d32',
                '--color-elevator': 'rgba(255, 255, 255, 1)',
                '--color-elevator-stroke': 'rgba(137.15401172403398, 69.56587138928865, 255, 1)',
                '--color-toilet-fill': 'rgba(255, 255, 255, 1)',
                '--color-toilet-stroke': '#42a5f5',
                '--color-nav-bg': '#4a4458',
                '--color-nav-text': '#e8def8'
            }
        }
    }
};

// Felhasználó egyéni beállításai (LocalStorage-ből jön majd)
let CUSTOM_THEME_OVERRIDES = JSON.parse(localStorage.getItem('custom_theme_overrides')) || {};

// SETTINGS BŐVÍTÉS
const APP_SETTINGS = {
    elevatorMode: localStorage.getItem('pref_elevator') || 'balanced',
    toiletMode: localStorage.getItem('pref_toilet') || 'all',
    toiletAccessible: localStorage.getItem('pref_toilet_acc') === 'true',
    themeMode: localStorage.getItem('pref_theme') || 'system', 
    activeColorTheme: localStorage.getItem('pref_color_theme') || 'default',
    language: localStorage.getItem('pref_language') || (typeof i18n !== 'undefined' ? i18n.currentLanguage : 'hu'),
    popupsEnabled: (() => {
        try {
            return localStorage.getItem('pref_popups_enabled') !== 'false';
        } catch (e) {
            return true;
        }
    })(),
    autoBuildingSwitch: (() => {
        try {
            return localStorage.getItem('pref_auto_building_switch') !== 'false';
        } catch (e) {
            return true;
        }
    })()
};

/**
 * Visszaadja az aktuálisan érvényesülő témamódot ('dark' vagy 'light').
 * Ha a beállítás 'system' (vagy 'auto'), lekérdezi az operációs rendszer / böngésző preferenciáját.
 * @returns {'dark' | 'light'}
 */
function getEffectiveThemeMode() {
    const mode = APP_SETTINGS.themeMode;
    if (mode === 'system' || !mode || mode === 'auto') {
        if (typeof window !== 'undefined' && window.matchMedia) {
            return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
        }
        return 'dark'; // Fallback
    }
    return mode === 'light' ? 'light' : 'dark';
}

// MAP STYLES (OpenFreeMap vector styles - no API key, unlimited)
const MAP_STYLES = {
    dark: 'https://tiles.openfreemap.org/styles/dark',
    light: 'https://tiles.openfreemap.org/styles/positron'
};
const TILE_LAYERS = MAP_STYLES; // Visszafelé kompatibilitási hivatkozás

// === KATEGÓRIA FORDÍTÁSI SZÓTÁR ===
const TYPE_DICT = {
    'toilets': 'Mosdó', 'toilet': 'Mosdó', 'wc': 'WC', 'restroom': 'Mosdó',
    'steps': 'Lépcső', 'staircase': 'Lépcsőház', 'stairs': 'Lépcső',
    'elevator': 'Lift',
    'corridor': 'Folyosó',
    'room': 'Terem', 'classroom': 'Tanterem', 'auditorium': 'Előadó',
    'buffet': 'Büfé', 'kitchen': 'Konyha',
    'entrance': 'Bejárat', 'door': 'Ajtó',
    'library': 'Könyvtár',
    'area': 'Terület',
    'vending_machine': 'Automata',
    'cafe': 'Büfé',
    'fast_food': 'Gyorsétterem',
    'restaurant': 'Étterem',
    'kiosk': 'Büfé',
    'microwave': 'Mikró',
    'atm': 'ATM',
    'shop': 'Bolt'
};

// === MIGRÁCIÓ: Korábbi localStorage épületadatok kitakarítása ===
(function _cleanupLegacyLocalStorageCache() {
    try {
        const prefix = "bmemap_data_";
        const keysToRemove = [];
        for (let i = 0; i < localStorage.length; i++) {
            const key = localStorage.key(i);
            if (key && key.startsWith(prefix)) {
                keysToRemove.push(key);
            }
        }
        keysToRemove.forEach(k => localStorage.removeItem(k));
        localStorage.removeItem('pref_cache_enabled');
    } catch(e) {}
})();

/**
 * Formáz egy bájtokban megadott adatmennyiséget olvasható formátumba (B, KB, MB).
 * @param {number} bytes - A méret bájtokban.
 * @returns {string} Pl. "1.2 MB"
 */
function formatBytes(bytes) {
    if (!bytes || bytes <= 0) return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB'];
    const i = Math.min(sizes.length - 1, Math.floor(Math.log(bytes) / Math.log(k)));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
}

/**
 * Lekéri a Service Worker gyorsítótárak méretét kategóriákra bontva (térképek vs fotók).
 * @returns {Promise<{mapsBytes: number, photosBytes: number, photoCount: number}>}
 */
async function getCacheDetails() {
    let mapsBytes = 0;
    let photosBytes = 0;
    let photoCount = 0;

    if ('caches' in window) {
        try {
            const keys = await caches.keys();
            for (const key of keys) {
                const isPhotoCache = (key === 'bmemap-photos-v1' || key.includes('photo'));
                const cache = await caches.open(key);
                const reqs = await cache.keys();
                let cacheBytes = 0;
                let opaqueCount = 0;

                for (const req of reqs) {
                    try {
                        const res = await cache.match(req);
                        if (res) {
                            if (isPhotoCache) {
                                photoCount++;
                                if (res.type === 'opaque') {
                                    opaqueCount++;
                                } else {
                                    const blob = await res.blob();
                                    cacheBytes += blob.size;
                                }
                            } else {
                                const blob = await res.blob();
                                cacheBytes += blob.size;
                            }
                        }
                    } catch (e) {}
                }

                if (isPhotoCache) {
                    // Ha vannak opaque válaszok (mert nem jött CORS header az eredetről),
                    // becsüljük meg a WebP képek átlagméretét (~460 KB / kép)
                    if (opaqueCount > 0) {
                        cacheBytes += opaqueCount * 460 * 1024;
                    }
                    photosBytes += cacheBytes;
                } else {
                    mapsBytes += cacheBytes;
                }
            }
        } catch (e) {
            console.warn("Hiba a gyorsítótár méretének számításakor:", e);
        }
    }

    return { mapsBytes, photosBytes, photoCount };
}

/**
 * Lekéri a Service Worker Cache Storage becsült összméretét bájtokban (visszafelé kompatibilitás).
 * @returns {Promise<number>}
 */
async function getCacheSize() {
    try {
        const { mapsBytes, photosBytes } = await getCacheDetails();
        return mapsBytes + photosBytes;
    } catch (e) {
        return 0;
    }
}

/**
 * Frissíti a gyorsítótár méretének kijelzését a Beállítások felületen mindkét kategóriára.
 */
async function updateCacheSizeDisplay() {
    const mapsEl = document.getElementById('cache-maps-size-display');
    const photosEl = document.getElementById('cache-photos-size-display');
    const legacyEl = document.getElementById('cache-size-display');

    if (!mapsEl && !photosEl && !legacyEl) return;

    try {
        const { mapsBytes, photosBytes } = await getCacheDetails();
        if (mapsEl) {
            mapsEl.innerText = formatBytes(mapsBytes);
            mapsEl.style.display = 'inline-block';
        }
        if (photosEl) {
            photosEl.innerText = formatBytes(photosBytes);
            photosEl.style.display = 'inline-block';
        }
        if (legacyEl) {
            legacyEl.innerText = formatBytes(mapsBytes + photosBytes);
            legacyEl.style.display = 'inline-block';
        }
    } catch (e) {
        if (mapsEl) mapsEl.innerText = '0 B';
        if (photosEl) photosEl.innerText = '0 B';
        if (legacyEl) legacyEl.innerText = '0 B';
    }
}

/**
 * Törli a mentett térképeket és shell fájlokat a Service Worker gyorsítótárból (a fotók megmaradnak).
 */
async function clearMapsCache() {
    if (!confirm(typeof t === 'function' ? (t('alerts.confirm_clear_cache') || "Biztosan törlöd a mentett térképeket?") : "Biztosan törlöd a mentett térképeket?")) return;
    
    try {
        if ('caches' in window) {
            const keys = await caches.keys();
            for (const key of keys) {
                if (key !== 'bmemap-photos-v1' && !key.includes('photo')) {
                    await caches.delete(key);
                }
            }
        }
    } catch (e) {
        console.warn("Hiba a térkép gyorsítótár törlésekor:", e);
    }
    await updateCacheSizeDisplay();
    showToast(typeof t === 'function' ? (t('toasts.maps_cache_cleared') || "Térképadatok gyorsítótára törölve!") : "Térképadatok gyorsítótára törölve!");
}

/**
 * Törli a mentett helyszíni fotókat a Service Worker gyorsítótárból (a térképek megmaradnak).
 */
async function clearPhotosCache() {
    if (!confirm(typeof t === 'function' ? (t('alerts.confirm_clear_photos_cache') || "Biztosan törlöd a mentett helyszíni fotókat?") : "Biztosan törlöd a mentett helyszíni fotókat?")) return;
    
    try {
        if ('caches' in window) {
            const keys = await caches.keys();
            for (const key of keys) {
                if (key === 'bmemap-photos-v1' || key.includes('photo')) {
                    await caches.delete(key);
                }
            }
        }
    } catch (e) {
        console.warn("Hiba a fotó gyorsítótár törlésekor:", e);
    }
    await updateCacheSizeDisplay();
    showToast(typeof t === 'function' ? (t('toasts.photos_cache_cleared') || "Helyszíni fotók gyorsítótára törölve!") : "Helyszíni fotók gyorsítótára törölve!");
}

/**
 * Törli az összes alkalmazáshoz tartozó gyorsítótárat (Service Worker Cache Storage).
 * A művelet végrehajtása előtt megerősítést kér a felhasználótól.
 */
async function clearAllCache() {
    if (!confirm(typeof t === 'function' ? (t('alerts.confirm_clear_cache') || "Biztosan törlöd a mentett térképeket?") : "Biztosan törlöd a mentett térképeket?")) return;
    
    try {
        if ('caches' in window) {
            const keys = await caches.keys();
            await Promise.all(keys.map(k => caches.delete(k)));
        }
    } catch (e) {
        console.warn("Hiba a gyorsítótár törlésekor:", e);
    }
    await updateCacheSizeDisplay();
    showToast(typeof t === 'function' ? t('toasts.cache_cleared') : "Sikeres nagytakarítás!");
}

/**
 * A felhasználó kedvenc helyeinek listája.
 * Betölti a mentett adatokat a helyi tárolóból (localStorage), vagy inicializál 
 * egy üres tömböt, amennyiben nincsenek korábban mentett kedvencek.
 * @type {Array<Object>}
 */
let userFavorites = JSON.parse(localStorage.getItem('bme_favorites')) || [];

/**
 * Szinkronizálja az aktuális kedvencek listáját (userFavorites) a böngésző
 * helyi tárolójával (localStorage) JSON formátumban.
 */
function saveFavorites() {
    localStorage.setItem('bme_favorites', JSON.stringify(userFavorites));
}

/**
 * Megvizsgálja, hogy a paraméterként átadott térképelem szerepel-e a felhasználó
 * elmentett kedvencei között az egyedi azonosítója (id) alapján.
 * * @param {Object} feature - A vizsgálandó GeoJSON térképelem.
 * @returns {boolean} Igaz (true) értékkel tér vissza, ha a megadott elem a kedvencek között van, ellenkező esetben hamis (false).
 */
function isFavorite(feature) {
    if (!feature) return false;
    const p = feature.properties || {};
    const isBuilding = p._isBuilding || p._isCampusOverview || p.room === 'building' || p.building || feature._isBuilding;
    if (isBuilding) {
        const bKey = (p._buildingKey || p.code || p.ref || p.key || (typeof feature.id === 'string' && feature.id.replace(/^campus_/, '')) || '').toUpperCase();
        return userFavorites.some(fav => 
            (fav.isBuilding && (fav.buildingKey === bKey || fav.building === bKey)) ||
            fav.id === feature.id ||
            fav.id === `campus_${bKey}`
        );
    }
    const featId = feature.id;
    const origId = feature._originalId || (feature.properties && (feature.properties.id || feature.properties.osm_id));
    return userFavorites.some(fav => !fav.isBuilding && (fav.id === featId || (origId && (fav.id === origId || String(fav.id) === String(origId)))));
}

/**
 * Hozzáadja a jelenleg kiválasztott térképelemet (selectedFeature) a 
 * kedvencek listájához, vagy eltávolítja onnan, ha már szerepel benne.
 * A művelet során kinyeri az elem szükséges metaadatait (név, típus, szint, épület),
 * majd frissíti a helyi tárolót, a felhasználói felületet (UI), és újrarendereli az érintett szintet.
 */
function toggleFavoriteCurrent() {
    if (!selectedFeature) return;
    
    const p = selectedFeature.properties || {};
    const isCampusPoi = Boolean(p.isCampusPoi || selectedFeature.isCampusPoi);
    if (isCampusPoi) {
        const poiId = selectedFeature.id || p.id;
        const name = p.name || 'POI';
        if (isFavorite(selectedFeature)) {
            userFavorites = userFavorites.filter(fav => fav.id !== poiId && String(fav.id) !== String(poiId));
            showToast(typeof t === 'function' ? t('toasts.fav_removed') : "Eltávolítva a kedvencekből!");
        } else {
            userFavorites.push({
                id: poiId,
                name: name,
                type: p.poiType || 'poi',
                isCampusPoi: true,
                poiType: p.poiType,
                building: 'CAMPUS',
                level: null
            });
            showToast(typeof t === 'function' ? t('toasts.fav_added') : "Hozzáadva a kedvencekhez!");
        }
        saveFavorites();
        updateFavoriteUI();
        return;
    }

    const isBuilding = p._isBuilding || p._isCampusOverview || p.room === 'building' || p.building || selectedFeature._isBuilding;
    
    if (isBuilding) {
        const bKey = (p._buildingKey || p.code || p.ref || p.key || (typeof selectedFeature.id === 'string' && selectedFeature.id.replace(/^campus_/, '')) || '').toUpperCase();
        const bId = selectedFeature.id || `campus_${bKey}`;
        const name = p.name || (bKey ? `${bKey} épület` : 'Épület');
        
        if (isFavorite(selectedFeature)) {
            userFavorites = userFavorites.filter(fav => 
                !(fav.isBuilding && (fav.buildingKey === bKey || fav.building === bKey)) &&
                fav.id !== bId &&
                fav.id !== `campus_${bKey}`
            );
            showToast(typeof t === 'function' ? t('toasts.fav_removed') : "Eltávolítva a kedvencekből!");
        } else {
            userFavorites.push({
                id: bId,
                name: name,
                type: 'building',
                isBuilding: true,
                buildingKey: bKey,
                building: bKey,
                level: null
            });
            showToast(typeof t === 'function' ? t('toasts.fav_added') : "Hozzáadva a kedvencekhez!");
        }
        saveFavorites();
        updateFavoriteUI();
        return;
    }

    const origId = selectedFeature._originalId || (selectedFeature.properties && (selectedFeature.properties.id || selectedFeature.properties.osm_id));
    const id = origId || selectedFeature.id; 
    
    // Név meghatározása: mosdók esetén automatikus nemmel/szobaszámmal, egyébként kánonikus név alapján
    const toiletInfo = getToiletInfo(selectedFeature);
    let name = "";
    if (toiletInfo) {
        name = toiletInfo.ref ? `${toiletInfo.name} • ${toiletInfo.ref}` : toiletInfo.name;
    } else {
        name = formatFeatureName(p, currentBuildingKey);
        if (!name) {
            name = (typeof getHungarianType === 'function') ? getHungarianType(p) : "Névtelen hely";
        }
    }
    
    // A helyiség típusának és szintjének meghatározása a mentéshez.
    const type = p.room || p.indoor || p.amenity || 'Hely';
    const level = getLevelsFromFeature(selectedFeature)[0] || "0";

    if (isFavorite(selectedFeature)) {
        // Eltávolítás a kedvencek listájából az azonosító (id) alapján.
        userFavorites = userFavorites.filter(fav => fav.id !== id && fav.id !== selectedFeature.id && (!origId || fav.id !== origId));
        showToast(typeof t === 'function' ? t('toasts.fav_removed') : "Eltávolítva a kedvencekből!");
    } else {
        // Új bejegyzés hozzáadása a kedvencekhez az összegyűjtött adatokkal.
        userFavorites.push({ 
            id: id, 
            name: name, 
            type: type, 
            level: level,
            building: currentBuildingKey 
        });
        showToast(typeof t === 'function' ? t('toasts.fav_added') : "Hozzáadva a kedvencekhez!");
    }
    
    // Változások perzisztens mentése és a nézetek (UI, térkép) frissítése.
    saveFavorites();
    updateFavoriteUI(); 
    renderLevel(currentLevel, false); 
}

/**
 * Segédfüggvény POI kategória nevének többnyelvű lekéréséhez
 */
function getPoiName(key) {
    if (typeof t === 'function') {
        const trans = t(`poi.${key}`);
        if (trans && trans !== `poi.${key}`) return trans;
    }
    return (POI_TYPES && POI_TYPES[key]) ? POI_TYPES[key].name : key;
}

/**
 * Frissíti a kedvencek gomb (csillag ikon) vizuális állapotát a felhasználói felületen.
 * Megvizsgálja, hogy a jelenleg kiválasztott térképelem szerepel-e a kedvencek között,
 * és ennek megfelelően módosítja a gomb CSS osztályait.
 */
function updateFavoriteUI() {
    const btn = document.getElementById('btn-favorite');
    if (!btn || !selectedFeature) return;
    const span = btn.querySelector('.material-symbols-outlined') || btn.querySelector('span');
    const label = btn.querySelector('.btn-fav-label');
    
    if (isFavorite(selectedFeature)) {
        // Aktív állapot beállítása: a gomb megkapja a kiemelést.
        btn.classList.add('active');
        if (span) span.innerText = 'star';
        if (label) label.textContent = typeof t === 'function' ? t('sheet.saved_short') : 'Mentve';
    } else {
        // Inaktív állapot beállítása: a kiemelés eltávolítása.
        btn.classList.remove('active');
        if (span) span.innerText = 'star';
        if (label) label.textContent = typeof t === 'function' ? t('sheet.save_short') : 'Mentés';
    }
}

/**
 * Megjeleníti a POI rácsot és a mentett kedvencek listáját a keresőmező lenyíló találati listájában.
 * Csak akkor aktiválódik, ha a keresőmező teljesen üres.
 */
function showFavoritesInSearch() {
    const input = document.getElementById('search-input');
    
    // Ha a felhasználó már elkezdett gépelni valamit, nem írjuk felül a keresési eredményeket.
    if (input.value.trim() !== "") return; 
    
    _searchSelectedIndex = -1;
    _searchUserNavigated = false;
    const resultsDiv = document.getElementById('search-results');
    resultsDiv.innerHTML = ''; // A találati lista előzetes ürítése
    
    // --- 1. POI GRID (Gyorskeresés) LÉTREHOZÁSA ---
    if (typeof POI_TYPES !== 'undefined') {
        const poiGrid = document.createElement('div');
        poiGrid.className = 'poi-grid-container';
        
        // Végigiterálunk a POI kategóriákon és legeneráljuk a gombokat
        for (const [key, config] of Object.entries(POI_TYPES)) {
            if (config.hideInGrid) continue; // Rejtett kategóriák átugrása
            const btn = document.createElement('div');
            btn.className = 'poi-grid-item';
            const poiDisplayName = getPoiName(key);
            btn.innerHTML = `
                <div class="poi-grid-icon" style="background-color: ${config.color}">
                    <span class="material-symbols-outlined">${config.icon}</span>
                </div>
                <span class="poi-grid-label">${poiDisplayName}</span>
            `;
            
            // Kattintás esemény a kategóriára
            btn.onclick = () => {
                // Eltüntetjük a lenyíló menüt
                resultsDiv.style.display = 'none';
                
                // Beírjuk a keresőbe a kategória nevét, hogy egyértelmű legyen, mit nézünk
                input.value = poiDisplayName;
                updateRightButtonState(); // X gomb megjelenítése
                
                // Mobilon levesszük a fókuszt a keresőről, hogy eltűnjön a billentyűzet
                input.blur(); 
                
                // Elindítjuk a térképi POI keresést és a kameramozgást
                showPoiCategory(key);
            };
            
            poiGrid.appendChild(btn);
        }
        resultsDiv.appendChild(poiGrid);
    }

    // --- 2. KEDVENCEK LISTÁJÁNAK HOZZÁADÁSA ---
    if (userFavorites.length > 0) {
        // Fejléc (szekció cím) létrehozása a kedvencekhez
        const header = document.createElement('div');
        header.className = 'result-item';
        header.style.color = '#aaa'; 
        header.style.cursor = 'default';
        header.style.fontSize = '12px';
        header.style.paddingTop = '12px'; // Kicsi extra hely a rács alatt
        header.innerText = (typeof t === 'function' ? t('sheet.favorite_title') : "KEDVENCEK").toUpperCase();
        resultsDiv.appendChild(header);

        // Végigiterálunk a felhasználó kedvencein
        userFavorites.forEach(fav => {
            const div = document.createElement('div');
            div.className = 'result-item';
            const isBld = fav.isBuilding || fav.type === 'building';
            let favSub = "";
            if (isBld) {
                favSub = typeof t === 'function' ? (t('search.fav_sub_building') || "(Épület)") : "(Épület)";
            } else {
                favSub = typeof t === 'function' 
                    ? t('search.fav_sub', { building: escapeHTML(fav.building), level: escapeHTML(fav.level) })
                    : `(${escapeHTML(fav.building)} épület, ${escapeHTML(fav.level)}. szint)`;
            }
            div.innerHTML = `<span class="material-symbols-outlined fav-icon" style="color:#ffd700">star</span> ${escapeHTML(fav.name)} <span style="color:#888; font-size:12px">${favSub}</span>`;
            
            // Kattintás eseménykezelője az adott kedvenc kiválasztásához
            div.onclick = () => {
                resultsDiv.style.display = 'none';
                _searchSelectedIndex = -1;
                _searchUserNavigated = false;

                if (isBld) {
                    const bKey = (fav.buildingKey || fav.building || '').toUpperCase();
                    let bFeature = null;
                    if (campusGeoJsonData && campusGeoJsonData.features) {
                        bFeature = campusGeoJsonData.features.find(f => {
                            const k = (f.properties && (f.properties.key || f.properties.code || f.properties.ref || "")).toUpperCase();
                            return k === bKey || f.id === fav.id;
                        });
                    }
                    if (!bFeature) {
                        bFeature = {
                            id: fav.id || `campus_${bKey}`,
                            type: "Feature",
                            properties: {
                                key: bKey,
                                code: bKey,
                                ref: bKey,
                                name: fav.name,
                                hasIndoor: Boolean(BUILDINGS[bKey]),
                                _isBuilding: true,
                                _isCampusOverview: true
                            }
                        };
                    }
                    handleCampusBuildingClick(bFeature);
                    document.getElementById('search-input').value = fav.name;
                    updateRightButtonState();
                    return;
                }

                if (fav.isCampusPoi || fav.building === 'CAMPUS') {
                    const openFavPoi = async () => {
                        if ((!_campusPoisPoints || _campusPoisPoints.length === 0) && typeof loadCampusPois === 'function') {
                            await loadCampusPois();
                        }
                        const targetPoi = (_campusPoisPoints || []).find(f =>
                            f.id === fav.id || String(f.id) === String(fav.id) || (f.properties && f.properties.id === fav.id)
                        );
                        if (targetPoi && typeof openCampusPoiSheet === 'function') {
                            openCampusPoiSheet(targetPoi);
                            document.getElementById('search-input').value = fav.name;
                            updateRightButtonState();
                        } else {
                            showToast(typeof t === 'function' ? t('alerts.place_not_found') : "Ez a hely nem található.");
                        }
                    };
                    openFavPoi();
                    return;
                }

                if (fav.building !== currentBuildingKey) {
                    changeBuilding(fav.building, fav.name, fav.id);
                } else {
                    const target = geoJsonData && geoJsonData.features ? geoJsonData.features.find(f => 
                        f.id === fav.id || 
                        String(f.id) === String(fav.id) || 
                        f._originalId === fav.id || 
                        (f.properties && (f.properties.id === fav.id || f.properties.osm_id === fav.id))
                    ) : null;
                    if (target) {
                        const lvls = getLevelsFromFeature(target);
                        if (lvls.length > 0 && currentLevel !== lvls[0]) switchLevel(lvls[0]);
                        openSheet(target);
                        document.getElementById('search-input').value = fav.name;
                        updateRightButtonState();
                    } else {
                        showToast(typeof t === 'function' ? t('alerts.place_not_found') : "Ez a hely ebben az épületben nem található (vagy még nem töltött be).");
                    }
                }
            };
            div.addEventListener('mouseenter', () => {
                const currentItems = _getSelectableSearchResults();
                _searchSelectedIndex = currentItems.indexOf(div);
                _searchUserNavigated = true;
                _updateSearchSelection(currentItems);
            });
            resultsDiv.appendChild(div);
        });
    }
    
    // A teljes találati lista megjelenítése
    resultsDiv.style.display = 'block';
}

/**
 * Meghatározza és lefordítja egy adott térképelem (feature) típusát
 * az OpenStreetMap-hez hasonló tulajdonságcímkék (tagek) alapján.
 * @param {Object} p - A térképelem tulajdonságait (properties) tartalmazó objektum.
 * @returns {string} A helyiség vagy elem megnevezése (szótár alapján), vagy alapértelmezetten "Hely".
 */
function getHungarianType(p) {
    if (p.entrance === 'main') return typeof t === 'function' ? (t('types.main_entrance') || 'Főbejárat') : 'Főbejárat';
    if (p.entrance) return typeof t === 'function' ? (t('types.entrance') || 'Bejárat') : 'Bejárat';
    if (p.door) return typeof t === 'function' ? (t('types.door') || 'Ajtó') : 'Ajtó';
    const key = p.room || p.indoor || p.amenity || p.highway || 'unknown';
    if (typeof t === 'function') {
        const trans = t(`types.${key}`);
        if (trans && trans !== `types.${key}`) return trans;
    }
    return TYPE_DICT[key] || (key !== 'unknown' ? key : (typeof t === 'function' ? (t('types.place') || 'Hely') : 'Hely'));
}

/**
 * Eldönti egy térképelemről vagy annak properties objektumáról, hogy mosdó-e.
 * @param {Object} featureOrProps - A GeoJSON feature vagy properties objektum.
 * @returns {boolean}
 */
function isToiletFeature(featureOrProps) {
    if (!featureOrProps) return false;
    const p = featureOrProps.properties ? featureOrProps.properties : featureOrProps;
    const nameLower = (p.name || '').toLowerCase();
    const roomLower = (p.room || '').toLowerCase();
    const amenityLower = (p.amenity || '').toLowerCase();
    const indoorLower = (p.indoor || '').toLowerCase();

    return amenityLower === 'toilets' ||
           amenityLower === 'toilet' ||
           roomLower === 'toilets' ||
           roomLower === 'toilet' ||
           roomLower === 'wc' ||
           p.toilets === 'yes' ||
           indoorLower === 'toilets' ||
           nameLower === 'wc' ||
           nameLower === 'mosdó' ||
           nameLower === 'toalett' ||
           nameLower === 'vécé' ||
           nameLower.includes('mosdó') ||
           nameLower.includes('férfi wc') ||
           nameLower.includes('női wc') ||
           nameLower.includes('férfi mosdó') ||
           nameLower.includes('női mosdó') ||
           nameLower.includes('akadálymentes wc') ||
           nameLower.includes('akadálymentes mosdó') ||
           nameLower.startsWith('wc') ||
           nameLower.endsWith('wc');
}

/**
 * Automatikusan meghatározza egy mosdó típusát és megjelenítési nevét az OSM tagek alapján.
 * Prioritás: 1. Akadálymentes (wheelchair=yes) -> 2. Női -> 3. Férfi -> 4. Mosdó.
 * @param {Object} featureOrProps - A GeoJSON feature vagy properties objektum.
 * @returns {Object|null} { type, name, ref } vagy null ha nem mosdó.
 */
function getToiletInfo(featureOrProps) {
    if (!featureOrProps) return null;
    const p = featureOrProps.properties ? featureOrProps.properties : featureOrProps;
    if (!isToiletFeature(p)) return null;

    const nameLower = (p.name || '').toLowerCase();
    const isWheelchair = p.wheelchair === 'yes' || nameLower.includes('akadálymentes');

    let type = 'default';
    if (isWheelchair) {
        type = 'accessible';
    } else {
        const isFemale = (p.female === 'yes' && p.male !== 'yes') || (p.female === 'yes' && p.male === 'no') || nameLower.includes('női');
        const isMale = (p.male === 'yes' && p.female !== 'yes') || (p.male === 'yes' && p.female === 'no') || nameLower.includes('férfi');

        if (isFemale) {
            type = 'female';
        } else if (isMale) {
            type = 'male';
        }
    }

    let name = '';
    if (typeof t === 'function') {
        name = t(`toilets.${type}`);
        if (!name || name === `toilets.${type}`) {
            const fallbacks = {
                accessible: 'Akadálymentes mosdó',
                female: 'Női mosdó',
                male: 'Férfi mosdó',
                default: 'Mosdó'
            };
            name = fallbacks[type] || 'Mosdó';
        }
    } else {
        const fallbacks = {
            accessible: 'Akadálymentes mosdó',
            female: 'Női mosdó',
            male: 'Férfi mosdó',
            default: 'Mosdó'
        };
        name = fallbacks[type] || 'Mosdó';
    }

    // Tisztított szobaszám (ref) kinyerése, ha valós azonosító (nem generikus "WC" vagy "Mosdó")
    let cleanRef = null;
    if (p.ref) {
        const rawRef = String(p.ref).trim();
        if (!/^(wc|mosd[oó]|toilets?|v[eé]c[eé])$/i.test(rawRef)) {
            cleanRef = rawRef;
        }
    }

    return {
        type,
        name,
        ref: cleanRef
    };
}

/**
 * Felhasználói felületen (UI) megjelenő súgószövegek a különböző 
 * útvonaltervezési és navigációs preferenciákhoz (pl. lift vagy lépcső használata).
 * @constant {Object}
 */
const HINTS = {
    'stairs': "Csak akkor lift, ha nincs más út.",
    'balanced': "Alapértelmezett: Lépcső preferálása rövid távon.",
    'elevator': "Lehetőleg mindig lift.",
    'wheelchair': "Kerekeszékkel járható útvonal."
};

function getElevatorHint(mode) {
    if (typeof t === 'function') {
        const trans = t(`hints.${mode}`);
        if (trans && trans !== `hints.${mode}`) return trans;
    }
    return HINTS[mode] || "";
}

// --- GLOBÁLIS ÁLLAPOTVÁLTOZÓK ---

/** Az aktuálisan betöltött és vizsgált épület azonosítója (pl. "K"). */
let currentBuildingKey = "K"; 
/** Az aktuális épület konfigurációs objektuma a BUILDINGS listából. */
let currentBuilding = BUILDINGS[currentBuildingKey];

/** Ideiglenesen tárolt indulási pont, amikor a felhasználó a "Hova mész innen?" funkciót használja. */
/** Automatikus keresési kifejezés, amelyet épületváltás után azonnal végre kell hajtani. */
let pendingSearchTerm = null;
/** Automatikus célelem azonosító (feature ID), amelyet épületváltás után közvetlenül meg kell nyitni. */
let pendingTargetId = null;
/** Jelző: épületváltás után automatikusan indítandó-e a navigáció a célteremhez (pl. K -> KT könyvtári átirányításkor). */
let pendingAutoStartNav = false;
/** Függőben lévő épület feature, amelyet loadOsmData befejezése után nyit meg az openSheet. */
let _pendingBuildingOpenFeature = null;
/** Jelző: animált kampuszközi vagy keresőből indított épületváltási repülés van folyamatban, az automata felismerő ne avatkozzon be. */
let _isCampusTransitionActive = false;
/** Globális keresési index a campus összes épületének termeivel. */
let globalSearchIndex = null;
let isSearchIndexLoading = false;

/** Az aktív útvonaltervezés alapadatait tartalmazó objektum (kezdő és cél térképelemek). */
let activeRouteData = null; // { start: feature/null, end: feature }
/** A kiszámolt útvonalat alkotó pontok (gráf csomópontok) nyers kulcsainak tömbje. */
let currentRoutePath = []; 

/** Az aktuális navigáció kiindulópontja (feature objektum). */
let activeNavSource = null;
/** Az aktuális navigáció célpontja (feature objektum). */
let activeNavTarget = null;

let activeCustomPinMarker = null;
let activeCustomPinFeature = null;
let pendingCustomPin = null;
let _lastPinDropTime = 0;



// --- POI RENDSZER GLOBÁLIS VÁLTOZÓI ---
let poiMarkersGroup; // Ebben tároljuk majd a térképen lévő aktív ikonokat

let activePoiCategory = null; // Tárolja, hogy épp milyen POI-kat jelenítünk meg a térképen

const POI_TYPES = {
    coffee: {
        id: 'coffee',
        name: 'Kávéautomata',
        icon: 'local_cafe',
        color: 'var(--poi-coffee)',
        aliases: ['kávé', 'kave', 'kávéautomata', 'kaveautomata'],
        filter: (p) => p.amenity === 'vending_machine' && p.vending && p.vending.includes('coffee')
    },
    food: {
        id: 'food',
        name: 'Büfé / Kaja',
        icon: 'restaurant',
        color: 'var(--poi-food)',
        aliases: ['büfé', 'bufe', 'kaja', 'étterem', 'etterem', 'kifőzde', 'pékség'],
        filter: (p) => p.amenity === 'cafe' || p.amenity === 'fast_food' || p.amenity === 'restaurant' || p.shop === 'kiosk'
    },
    vending: {
        id: 'vending',
        name: 'Automata',
        icon: 'water_bottle',
        color: 'var(--poi-vending)',
        aliases: ['automata', 'snack', 'italautomata', 'csoki', 'innivaló', 'ital'],
        filter: (p) => p.amenity === 'vending_machine' && p.vending && (p.vending.includes('drinks') || p.vending.includes('sweets') || p.vending.includes('snack') || p.vending.includes('food'))
    },
    microwave: {
        id: 'microwave',
        name: 'Mikró',
        icon: 'microwave',
        color: 'var(--poi-microwave)',
        aliases: ['mikró', 'mikro', 'melegítő', 'mikrohullámú'],
        // Megtalálja az amenity=microwave-et ÉS a konyhába/büfébe integrált mikrókat is (microwave=yes)
        filter: (p) => p.amenity === 'microwave' || p.microwave === 'yes'
    },
    atm: {
        id: 'atm',
        name: 'ATM',
        icon: 'local_atm',
        color: 'var(--poi-atm)',
        aliases: ['atm', 'bankautomata', 'pénz', 'készpénz'],
        filter: (p) => p.amenity === 'atm'
    },
    toilet: {
        id: 'toilet',
        name: 'WC',
        icon: 'wc',
        color: 'var(--color-toilet-fill)',
        aliases: ['wc', 'vécé', 'mosdó', 'toalett', 'toilet', 'budi'],
        filter: (p) => {
            const isToilet = p.amenity === 'toilets' || p.amenity === 'toilet' || p.room === 'toilet' || p.room === 'toilets' || (p.name && p.name.toLowerCase().includes('wc'));
            if (!isToilet) return false;
            
            // Ha az akadálymentes mód aktív, csak a 'wheelchair=yes' taggel ellátott mosdók jelennek meg
            if (typeof APP_SETTINGS !== 'undefined' && APP_SETTINGS.toiletAccessible && p.wheelchair !== 'yes') return false;
            
            return true;
        }
    },
    // --- REJTETT KATEGÓRIÁK A KERESŐHÖZ ---
    stairs: {
        id: 'stairs',
        name: 'Lépcső',
        icon: 'stairs',
        color: 'var(--color-stairs)',
        hideInGrid: true, // Nem jelenik meg a vizuális rácsokban
        aliases: ['lépcső', 'lepcso', 'lépcsőház', 'stairs'],
        filter: (p) => p.highway === 'steps' || p.room === 'stairs' || p.indoor === 'staircase' || p.room === 'staircase'
    },
    elevator: {
        id: 'elevator',
        name: 'Lift',
        icon: 'elevator',
        color: 'var(--color-elevator)',
        hideInGrid: true, // Nem jelenik meg a vizuális rácsokban
        aliases: ['lift', 'felvonó', 'elevator'],
        filter: (p) => p.highway === 'elevator' || p.room === 'elevator' || p.amenity === 'elevator'
    }
};


/**
 * A térkép nézetét (kameráját) az aktív navigáció kezdő- vagy végpontjára fókuszálja.
 * Automatikusan a megfelelő szintre vált, elmozdítja a kamerát az adott pontra,
 * és a célpont esetében vizuális kiemelést (highlight) is alkalmaz.
 * @param {string} type - A fókuszálás célpontjának típusa ('start' az induláshoz, 'end' az érkezéshez).
 */
function focusOnEndpoint(type) {
    // A kívánt célpont kiválasztása a paraméter alapján
    const target = (type === 'start') ? activeNavSource : activeNavTarget;
    
    if (target) {
        const targetB = String(target._buildingKey || (target.properties && target.properties._buildingKey) || '').toUpperCase();
        const levels = getLevelsFromFeature(target);
        if (targetB && targetB !== String(currentBuildingKey || '').toUpperCase() && typeof BUILDINGS !== 'undefined' && BUILDINGS[targetB]) {
            _preserveActiveRouteOnBuildingSwitch = true;
            if (levels.length > 0) pendingTargetLevel = levels[0];
            changeBuilding(targetB, null, null, true, false);
        } else if (levels.length > 0) {
            switchLevel(levels[0]);
        }
        
        // 2. Kameramozgatás: a térkép az elem koordinátáira navigál
        smartFlyTo(target);

        // 3. Vizuális kiemelés (Highlight) kezelése
        if (type === 'end') {
            drawSelectedHighlight(target);
        }
    }
}

const PRECISION = 6;

/**
 * A MapLibre GL JS térképpéldány inicializálása és konfigurálása.
 * @type {maplibregl.Map}
 */
const map = new maplibregl.Map({
    container: 'map',
    style: MAP_STYLES[getEffectiveThemeMode()] || MAP_STYLES.dark,
    center: [currentBuilding.center[1], currentBuilding.center[0]], // MapLibre: [lon, lat]!
    zoom: currentBuilding.zoom,
    attributionControl: false,
    dragRotate: true,
    pitchWithRotate: true,
    maxPitch: 65,
    bearingSnap: 20,
    maxZoom: 22
});

/**
 * Konfigurálja az asztali forgatást, 3D dőlést és pásztázást:
 * 1. Bal egérgomb húzás (drag):
 *    - Alapértelmezésben pásztázza (pan) a térképet.
 *    - Húzás közben lenyomott Ctrl / Meta billentyű esetén azonnal átvált 3D forgatásra és döntésre.
 *    - Ctrl / Meta felengedésekor húzás közben azonnal visszavált a pásztázásra (pan).
 * 2. Jobb egérgomb:
 *    - Álló kattintás esetén egyéni pontot tesz le.
 *    - Húzás esetén inaktív marad (nem mozgat, nem forgat és nem tesz le pontot).
 */
let _desktopDragState = {
    isCtrlActive: false
};

function configureDesktopDragRotate() {
    if (!map) return;

    if (typeof window !== 'undefined') {
        window.addEventListener('keydown', (e) => {
            if (e.key === 'Control' || e.key === 'Meta') {
                _desktopDragState.isCtrlActive = true;
            }
        }, true);

        window.addEventListener('keyup', (e) => {
            if (e.key === 'Control' || e.key === 'Meta') {
                _desktopDragState.isCtrlActive = false;
            }
        }, true);

        window.addEventListener('mousemove', (e) => {
            _desktopDragState.isCtrlActive = Boolean(e.ctrlKey || e.metaKey);
        }, true);
    }

    // A különálló mouseRotate és mousePitch letiltása, hogy ne blokkolják a mousePan-t
    if (map.dragRotate) {
        if (map.dragRotate._mouseRotate && map.dragRotate._mouseRotate._moveStateManager) {
            map.dragRotate._mouseRotate._moveStateManager._correctEvent = () => false;
        }
        if (map.dragRotate._mousePitch && map.dragRotate._mousePitch._moveStateManager) {
            map.dragRotate._mousePitch._moveStateManager._correctEvent = () => false;
        }
    }

    // A mousePan felkonfigurálása: kizárólag a bal egérgombot (0) kezeli dinamikus forgatással
    if (map.dragPan && map.dragPan._mousePan) {
        const mousePan = map.dragPan._mousePan;
        if (mousePan._moveStateManager) {
            mousePan._moveStateManager._correctEvent = (e) => Boolean(e && e.button === 0);
        }

        const originalMove = typeof mousePan._moveFunction === 'function' ? mousePan._moveFunction : null;

        mousePan._moveFunction = (prevPoint, currPoint) => {
            // Bal egérgomb (button 0):
            // Ha Ctrl / Meta le van nyomva: 3D forgatás és döntés
            if (_desktopDragState.isCtrlActive) {
                const dx = (currPoint && prevPoint && currPoint.x !== undefined && prevPoint.x !== undefined) ? (currPoint.x - prevPoint.x) : 0;
                const dy = (currPoint && prevPoint && currPoint.y !== undefined && prevPoint.y !== undefined) ? (currPoint.y - prevPoint.y) : 0;
                return {
                    bearingDelta: dx * 0.8,
                    pitchDelta: dy * -0.5
                };
            }

            // Normál bal gombos húzás: pásztázás
            if (currPoint && typeof currPoint.sub === 'function') {
                return { around: currPoint, panDelta: currPoint.sub(prevPoint) };
            }
            return originalMove ? originalMove(prevPoint, currPoint) : { around: currPoint, panDelta: { x: currPoint.x - prevPoint.x, y: currPoint.y - prevPoint.y } };
        };
    }
}
configureDesktopDragRotate();

// Attribution hozzáadása manuálisan (jobb alsó sarok)
map.addControl(new maplibregl.AttributionControl({ compact: true }), 'bottom-right');

// Forgatás engedélyezése 2 ujjal és Ctrl + egérhúzással
// Automatikus igazítás (snapping) 0°, 90°, 180°, -90° irányokba forgatás után
let _bearingSnapTimer = null;
let _isBearingSnapping = false;

// Ha a felhasználó bármilyen interakcióba kezd, azonnal leállítjuk a futó snap animációt
['dragstart', 'rotatestart', 'touchstart'].forEach(evt => {
    map.on(evt, () => {
        if (_bearingSnapTimer) { clearTimeout(_bearingSnapTimer); _bearingSnapTimer = null; }
        if (_isBearingSnapping) { map.stop(); _isBearingSnapping = false; }
    });
});

map.on('rotateend', () => {
    // Ha folyamatban lévő snap animáció fejeződik be, nem indítunk újat
    if (_isBearingSnapping) { _isBearingSnapping = false; return; }
    
    // Debounce: rövid várakozás, hogy az ujjak elengedésével járó mikro-forgatások lecsengjenek
    if (_bearingSnapTimer) clearTimeout(_bearingSnapTimer);
    _bearingSnapTimer = setTimeout(() => {
        _bearingSnapTimer = null;
        const bearing = map.getBearing();
        const snapAngles = [0, 90, 180, -90, -180];
        const threshold = 15;
        
        for (const target of snapAngles) {
            if (Math.abs(bearing - target) < threshold && Math.abs(bearing - target) > 0.1) {
                _isBearingSnapping = true;
                map.easeTo({ bearing: target, duration: 250, easing: t => t * (2 - t) });
                break;
            }
        }
    }, 80);
});

/**
 * Eseményfigyelő regisztrálása a térkép nagyítási műveletének befejezésére ('zoomend').
 * Minden egyes zoomolás után frissíti a térképen lévő dinamikus elemek 
 * láthatóságát a megfelelő részletességi szint (LOD) fenntartása érdekében.
 */
let _zoomVisibilityRaf = null;

function requestDynamicVisibilityUpdate() {
    if (_zoomVisibilityRaf) return;
    _zoomVisibilityRaf = requestAnimationFrame(() => {
        updateDynamicVisibility();
        _zoomVisibilityRaf = null;
    });
}

map.on('zoom', function() {
    requestDynamicVisibilityUpdate();
});

map.on('zoomend', function() {
    if (_zoomVisibilityRaf) {
        cancelAnimationFrame(_zoomVisibilityRaf);
        _zoomVisibilityRaf = null;
    }
    updateDynamicVisibility();
    if (_autoSwitchDebounceTimer) clearTimeout(_autoSwitchDebounceTimer);
    _autoSwitchDebounceTimer = setTimeout(() => {
        checkBuildingAutoSwitch();
    }, 60);
});

let _autoSwitchDebounceTimer = null;
map.on('move', function() {
    if (!_isCampusTransitionActive && !selectedFeature) {
        requestDynamicVisibilityUpdate();
    }
});

map.on('moveend', function() {
    if (_zoomVisibilityRaf) {
        cancelAnimationFrame(_zoomVisibilityRaf);
        _zoomVisibilityRaf = null;
    }
    updateDynamicVisibility();
    if (_autoSwitchDebounceTimer) clearTimeout(_autoSwitchDebounceTimer);
    _autoSwitchDebounceTimer = setTimeout(() => {
        checkBuildingAutoSwitch();
    }, 60);
});

map.on('rotate', function() {
    if (typeof CampusGPS !== 'undefined' && CampusGPS.isActive) {
        CampusGPS.updateBearing();
    }
});

/**
 * Visszaadja a képernyőn ténylegesen látható térképrészlet földrajzi középpontját,
 * figyelembe véve az alsó panel (Bottom Sheet) vagy desktop oldalsó panel kitakarását.
 * @returns {Object|null} { lng, lat } koordináta objektum vagy null.
 */
function getEffectiveMapCenter() {
    if (typeof map === 'undefined' || !map.getCenter || !map.unproject) return null;

    const sheetEl = document.getElementById('bottom-sheet');
    const isSheetOpen = sheetEl && sheetEl.classList.contains('open');

    if (isDesktopSidePanel()) {
        if (isSheetOpen) {
            const panelW = sheetEl.getBoundingClientRect().width || 390;
            const visibleX = panelW + (window.innerWidth - panelW) / 2;
            const visibleY = window.innerHeight / 2;
            return map.unproject([visibleX, visibleY]);
        }
        return map.getCenter();
    }

    if (isSheetOpen) {
        const sheetRect = sheetEl.getBoundingClientRect();
        const topBar = document.getElementById('top-bar');
        const topY = (topBar && topBar.offsetHeight) ? topBar.offsetHeight : 0;
        const bottomY = sheetRect.top > topY ? sheetRect.top : window.innerHeight;
        const visibleY = (topY + bottomY) / 2;
        const visibleX = window.innerWidth / 2;
        return map.unproject([visibleX, visibleY]);
    }

    return map.getCenter();
}

/**
 * Frissíti a térkép DOM elemeinek CSS változóit az aktuális nagyítási szint (zoom) alapján.
 */
function updateDynamicVisibility() {
    const zoom = map.getZoom();

    // 0. Szintválasztó (.level-control) elrejtése vagy megjelenítése
    const levelControl = document.querySelector('.level-control');
    if (levelControl) {
        let isIndoorActive = false;
        if (_pendingBuildingOpenFeature && _pendingBuildingOpenFeature.properties) {
            const p = _pendingBuildingOpenFeature.properties;
            const k = (p._buildingKey || p.key || p.code || "").toUpperCase();
            isIndoorActive = (p.hasIndoor === true || p.hasIndoor === 'true' || Boolean(k && BUILDINGS[k])) && zoom >= CAMPUS_OVERVIEW_ZOOM;
        } else if (selectedFeature && (selectedFeature.properties?._isBuilding || selectedFeature._isBuilding || selectedFeature.properties?._isCampusOverview)) {
            const p = selectedFeature.properties || {};
            const k = (p._buildingKey || p.key || p.code || "").toUpperCase();
            isIndoorActive = (p.hasIndoor === true || p.hasIndoor === 'true' || Boolean(k && BUILDINGS[k])) && zoom >= CAMPUS_OVERVIEW_ZOOM;
        } else if (zoom >= CAMPUS_OVERVIEW_ZOOM && typeof map !== 'undefined') {
            const center = (typeof getEffectiveMapCenter === 'function') ? getEffectiveMapCenter() : map.getCenter();
            if (center) {
                const bld = (typeof findCampusBuildingAt === 'function') ? findCampusBuildingAt(center.lng, center.lat, false) : null;
                if (bld && bld.properties) {
                    isIndoorActive = bld.properties.hasIndoor === true || bld.properties.hasIndoor === 'true';
                } else if (typeof currentBuildingKey !== 'undefined' && currentBuildingKey && BUILDINGS[currentBuildingKey]) {
                    const bDef = BUILDINGS[currentBuildingKey];
                    const d = (typeof fastDistMeters === 'function') ? fastDistMeters(center.lat, center.lng, bDef.center[0], bDef.center[1]) : 999;
                    isIndoorActive = d < 150;
                }
            }
        }
        if (isIndoorActive) {
            levelControl.classList.remove('hidden');
        } else {
            levelControl.classList.add('hidden');
        }
    }

    // Fejléc és legördülő menü kijelölésének szinkronizálása
    updateBuildingSelectorUI();

    // Kampusz címkék dinamikus szűrése (aktív épület címkéjének elrejtése beltéri nézetben)
    updateCampusLabelsFilter();

    // GPS kék pötty figyelő életciklusának frissítése a zoom függvényében
    if (typeof CampusGPS !== 'undefined') {
        CampusGPS.handleZoomChange(zoom);
    }

    // 1. Ikonok és POI-k skálázása (Eredeti 18.5 küszöbérték)
    let iconScale = (zoom - 18.5) / (20.5 - 18.5);
    if (iconScale < 0) iconScale = 0;
    if (iconScale > 1) iconScale = 1;
    iconScale = Math.sin(iconScale * Math.PI / 2);

    let poiScale = (zoom - 18.0) / (20.0 - 18.0);
    if (poiScale < 0) poiScale = 0;
    if (poiScale > 1) poiScale = 1;
    poiScale = Math.sin(poiScale * Math.PI / 2);

    // 2. Feliratok láthatósága és szöveg mérete (Eredeti 18.5 küszöbérték)
    let labelOpacity = (zoom - 18.5) / (19.0 - 18.5);
    if (labelOpacity < 0) labelOpacity = 0;
    if (labelOpacity > 1) labelOpacity = 1;

    let displayShort = 'none', displayMid = 'none', displayFull = 'none';
    let fontSize = '10px';

    if (zoom >= 20.5) {
        displayFull = 'block';
        fontSize = '12px';
    } else if (zoom >= 19.5) {
        displayMid = 'block';
        fontSize = '11px';
    } else if (zoom >= 18.5) {
        displayShort = 'block';
        fontSize = '10px';
    }

    const root = document.documentElement;
    root.style.setProperty('--dynamic-icon-scale', iconScale);
    root.style.setProperty('--dynamic-poi-scale', poiScale);
    root.style.setProperty('--dynamic-icon-opacity', iconScale < 0.05 ? 0 : iconScale);
    
    root.style.setProperty('--dynamic-label-opacity', labelOpacity < 0.05 ? 0 : labelOpacity);
    root.style.setProperty('--dynamic-label-size', fontSize);
    
    root.style.setProperty('--display-label-short', displayShort);
    root.style.setProperty('--display-label-mid', displayMid);
    root.style.setProperty('--display-label-full', displayFull);
}

let _mapLayersInitialized = false;
let _mapEventsInitialized = false;
let _currentMapStyleMode = getEffectiveThemeMode();

// Globális tárolók a MapLibre Marker objektumoknak
let _routeMarkers = [];
let _arrowMarkers = [];
let _poiMarkers = [];
let _favoriteMarkers = [];
let _roomIconMarkers = [];
let _roomLabelMarkers = [];

function _clearRouteMarkers() {
    _routeMarkers.forEach(({ marker }) => marker.remove());
    _routeMarkers = [];
}

function _clearArrowMarkers() {
    _arrowMarkers.forEach(({ marker }) => marker.remove());
    _arrowMarkers = [];
}

function _clearPoiMarkers() {
    _poiMarkers.forEach(m => m.remove());
    _poiMarkers = [];
}

function _clearFavoriteMarkers() {
    _favoriteMarkers.forEach(m => m.remove());
    _favoriteMarkers = [];
}

function _clearRoomIconMarkers() {
    _roomIconMarkers.forEach(m => m.remove());
    _roomIconMarkers = [];
}

function _clearRoomLabelMarkers() {
    _roomLabelMarkers.forEach(m => m.remove());
    _roomLabelMarkers = [];
}

function _resetMapPadding(preserveCamera = false) {
    if (_mapLayersInitialized && map) {
        if (preserveCamera || (typeof _preserveCameraOnBuildingChange !== 'undefined' && _preserveCameraOnBuildingChange) || (typeof _isBuildingSwitching !== 'undefined' && _isBuildingSwitching)) {
            if (typeof map.setPadding === 'function') {
                const curPad = (typeof map.getPadding === 'function') ? map.getPadding() : null;
                if (!curPad || curPad.top !== 0 || curPad.bottom !== 0 || curPad.left !== 0 || curPad.right !== 0) {
                    map.setPadding({ top: 0, bottom: 0, left: 0, right: 0 });
                }
            }
            return;
        }
        try {
            const container = map.getContainer();
            if (container && typeof map.unproject === 'function' && typeof map.jumpTo === 'function') {
                const centerLngLat = map.unproject([container.clientWidth / 2, container.clientHeight / 2]);
                map.jumpTo({
                    center: centerLngLat,
                    padding: { top: 0, bottom: 0, left: 0, right: 0 }
                });
                return;
            }
        } catch (e) {
            console.warn("Silent padding reset error:", e);
        }
        if (typeof map.setPadding === 'function') {
            map.setPadding({ top: 0, bottom: 0, left: 0, right: 0 });
        }
    }
}

function _initMapSources() {
    map.addSource('campus-geojson', {
        type: 'geojson',
        data: campusGeoJsonData || { type: 'FeatureCollection', features: [] }
    });

    map.addSource('campus-labels-geojson', {
        type: 'geojson',
        data: _getCampusLabelsGeoJson(campusGeoJsonData)
    });

    map.addSource('campus-pois-points', {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: [] }
    });

    map.addSource('campus-pois-selected', {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: [] }
    });

    map.addSource('indoor-geojson', {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: [] }
    });
    
    map.addSource('route-geojson', {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: [] }
    });
    
    map.addSource('highlight-geojson', {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: [] }
    });
    
    map.addSource('labels-geojson', {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: [] }
    });
}

function _initMapLayers() {
    const cs = () => getComputedStyle(document.documentElement);
    const get = (v, fallback = '#ffffff') => {
        const val = cs().getPropertyValue(v);
        return (val && val.trim()) ? val.trim() : fallback;
    };

    // =========================================================================
    // 0. KAMPUSZ ÁTNÉZET RÉTEGEK (Minden nagyítási szinten láthatóak)
    // =========================================================================
    map.addLayer({
        id: 'campus-building-fill', type: 'fill', source: 'campus-geojson',
        paint: {
            'fill-color': get('--color-floor-fill', '#0d0d0d'),
            'fill-opacity': [
                'interpolate', ['linear'], ['zoom'],
                13.0, 0.95,
                15.0, 0.90,
                16.5, 0.85,
                18.0, 0.80,
                19.0, 0.75
            ]
        }
    });

    map.addLayer({
        id: 'campus-building-stroke', type: 'line', source: 'campus-geojson',
        filter: ['!=', ['get', 'wip'], true],
        paint: {
            'line-color': ['case', ['==', ['get', 'hasIndoor'], true], '#8A2432', get('--color-outline', '#555555')],
            'line-width': ['case', ['==', ['get', 'hasIndoor'], true], 2.0, 1.2],
            'line-opacity': [
                'interpolate', ['linear'], ['zoom'],
                16.0, 0.95,
                18.0, 0.95,
                18.5, 0.25
            ]
        }
    });

    map.addLayer({
        id: 'campus-building-stroke-wip', type: 'line', source: 'campus-geojson',
        filter: ['==', ['get', 'wip'], true],
        paint: {
            'line-color': '#8A2432',
            'line-width': 2.0,
            'line-dasharray': [3, 2],
            'line-opacity': [
                'interpolate', ['linear'], ['zoom'],
                16.0, 0.95,
                18.0, 0.95,
                18.5, 0.25
            ]
        }
    });

    map.addLayer({
        id: 'campus-building-labels', type: 'symbol', source: 'campus-labels-geojson',
        maxzoom: 18.6,
        layout: {
            'text-field': ['get', 'code'],
            'text-font': ['Noto Sans Bold'],
            'text-size': [
                'interpolate', ['linear'], ['zoom'],
                13.0, 10,
                14.5, 12,
                15.5, 14,
                16.5, 15,
                18.0, 16
            ],
            'text-allow-overlap': true,
            'text-ignore-placement': true
        },
        paint: {
            'text-color': get('--text-main', '#ffffff'),
            'text-halo-color': get('--color-floor-fill', '#0d0d0d'),
            'text-halo-width': 2.5,
            'text-opacity': [
                'interpolate', ['linear'], ['zoom'],
                14.0, 1.0,
                18.0, 1.0,
                18.5, 0.0
            ]
        }
    });

    // =========================================================================
    // KAMPUSZ KÜLTÉRI POI RÉTEGEK (BKK + MOL Bubi, kétlépcsős zoom, maxzoom: 17.2)
    // =========================================================================
    if (typeof registerCampusPoiIcons === 'function') {
        registerCampusPoiIcons();
    }

    map.addLayer({
        id: 'campus-pois-major',
        type: 'symbol',
        source: 'campus-pois-points',
        minzoom: 13.8,
        maxzoom: CAMPUS_POI_MAX_ZOOM,
        filter: ['in', ['get', 'poiType'], ['literal', ['metro', 'tram']]],
        layout: {
            'icon-image': [
                'case',
                ['==', ['get', 'poiType'], 'metro'], 'campus-poi-metro',
                'campus-poi-tram'
            ],
            'icon-size': [
                'interpolate', ['linear'], ['zoom'],
                13.8, 0.38,
                15.5, 0.52,
                16.5, 0.56
            ],
            'icon-allow-overlap': false,
            'icon-padding': 2,
            'symbol-sort-key': [
                'match', ['get', 'poiType'],
                'metro', 1,
                'tram', 2,
                10
            ]
        },
        paint: {
            'icon-opacity': [
                'interpolate', ['linear'], ['zoom'],
                13.8, 0.0,
                14.1, 0.96,
                16.5, 0.96,
                CAMPUS_POI_MAX_ZOOM, 0.0
            ]
        }
    });

    map.addLayer({
        id: 'campus-pois-minor',
        type: 'symbol',
        source: 'campus-pois-points',
        minzoom: 14.8,
        maxzoom: CAMPUS_POI_MAX_ZOOM,
        filter: ['in', ['get', 'poiType'], ['literal', ['bus', 'bubi']]],
        layout: {
            'icon-image': [
                'case',
                ['==', ['get', 'poiType'], 'bus'], 'campus-poi-bus',
                ['all', ['==', ['get', 'poiType'], 'bubi'], ['==', ['get', 'bubiEmpty'], true]], 'campus-poi-bubi-empty',
                'campus-poi-bubi'
            ],
            'icon-size': [
                'interpolate', ['linear'], ['zoom'],
                14.8, 0.44,
                15.5, 0.52,
                16.5, 0.56
            ],
            'icon-allow-overlap': false,
            'icon-padding': 2,
            'symbol-sort-key': [
                'match', ['get', 'poiType'],
                'bus', 3,
                'bubi', 4,
                10
            ]
        },
        paint: {
            'icon-opacity': [
                'interpolate', ['linear'], ['zoom'],
                14.8, 0.0,
                15.1, 0.96,
                16.5, 0.96,
                CAMPUS_POI_MAX_ZOOM, 0.0
            ]
        }
    });

    map.addLayer({
        id: 'campus-pois-selected-layer',
        type: 'symbol',
        source: 'campus-pois-selected',
        layout: {
            'icon-image': [
                'case',
                ['==', ['get', 'poiType'], 'metro'], 'campus-poi-metro',
                ['==', ['get', 'poiType'], 'tram'], 'campus-poi-tram',
                ['==', ['get', 'poiType'], 'bus'], 'campus-poi-bus',
                ['all', ['==', ['get', 'poiType'], 'bubi'], ['==', ['get', 'bubiEmpty'], true]], 'campus-poi-bubi-empty',
                'campus-poi-bubi'
            ],
            'icon-size': 0.68,
            'icon-allow-overlap': true,
            'icon-ignore-placement': true
        },
        paint: {
            'icon-opacity': 1.0
        }
    });

    if (typeof loadCampusPois === 'function') {
        loadCampusPois();
    }

    // =========================================================================
    // BELTÉRI RÉTEGEK (minzoom: CAMPUS_OVERVIEW_ZOOM = 16.0)
    // =========================================================================

    // 1. PADLÓ / FAL (floor-fill)
    map.addLayer({
        id: 'floor-fill', type: 'fill', source: 'indoor-geojson',
        minzoom: CAMPUS_OVERVIEW_ZOOM,
        filter: ['all',
            ['match', ['geometry-type'], ['Polygon', 'MultiPolygon'], true, false],
            ['any', ['==', ['get', 'indoor'], 'level'], ['has', 'building:part'], ['==', ['get', 'indoor'], 'wall'], ['has', 'building']]
        ],
        paint: { 'fill-color': get('--color-floor-fill'), 'fill-opacity': 0.1 }
    });
    map.addLayer({
        id: 'floor-outline', type: 'line', source: 'indoor-geojson',
        minzoom: CAMPUS_OVERVIEW_ZOOM,
        filter: ['any', ['==', ['get', 'indoor'], 'level'], ['has', 'building:part']],
        paint: { 'line-color': get('--color-outline'), 'line-width': 1 }
    });
    
    // 2. FOLYOSÓK
    map.addLayer({
        id: 'corridor-fill', type: 'fill', source: 'indoor-geojson',
        minzoom: CAMPUS_OVERVIEW_ZOOM,
        filter: ['all',
            ['match', ['geometry-type'], ['Polygon', 'MultiPolygon'], true, false],
            ['==', ['get', 'indoor'], 'corridor']
        ],
        paint: { 'fill-color': get('--color-corridor-fill'), 'fill-opacity': 1 }
    });
    map.addLayer({
        id: 'corridor-line', type: 'line', source: 'indoor-geojson',
        minzoom: CAMPUS_OVERVIEW_ZOOM,
        filter: ['==', ['get', 'highway'], 'corridor'],
        paint: { 'line-color': get('--color-corridor'), 'line-width': 4, 'line-opacity': 0.5 }
    });
    
    // 3. SZOBÁK
    map.addLayer({
        id: 'room-fill', type: 'fill', source: 'indoor-geojson',
        minzoom: CAMPUS_OVERVIEW_ZOOM,
        filter: ['all', 
            ['match', ['geometry-type'], ['Polygon', 'MultiPolygon'], true, false],
            ['!', ['any', ['==',['get','indoor'],'level'], ['has','building:part'], ['==',['get','indoor'],'wall'], ['has','building'], ['==',['get','indoor'],'corridor'], ['==',['get','highway'],'corridor'], ['==',['get','room'],'toilet'], ['==',['get','room'],'toilets'], ['==',['get','amenity'],'toilets'], ['==',['get','room'],'stairs'], ['==',['get','indoor'],'staircase'], ['==',['get','highway'],'steps'], ['==',['get','highway'],'elevator'], ['==',['get','room'],'elevator']]],
            ['!', ['any', ['has', 'entrance'], ['has', 'door']]]
        ],
        paint: { 'fill-color': get('--color-room'), 'fill-opacity': 0.5 }
    });
    map.addLayer({
        id: 'room-stroke', type: 'line', source: 'indoor-geojson',
        minzoom: CAMPUS_OVERVIEW_ZOOM,
        filter: ['all', 
            ['match', ['geometry-type'], ['Polygon', 'MultiPolygon'], true, false],
            ['!', ['any', ['==',['get','indoor'],'level'], ['has','building:part'], ['==',['get','indoor'],'wall'], ['has','building'], ['==',['get','indoor'],'corridor'], ['==',['get','highway'],'corridor'], ['==',['get','room'],'toilet'], ['==',['get','room'],'toilets'], ['==',['get','amenity'],'toilets'], ['==',['get','room'],'stairs'], ['==',['get','indoor'],'staircase'], ['==',['get','highway'],'steps'], ['==',['get','highway'],'elevator'], ['==',['get','room'],'elevator']]],
            ['!', ['any', ['has', 'entrance'], ['has', 'door']]]
        ],
        paint: { 'line-color': get('--color-room-stroke'), 'line-width': 1.5 }
    });
    
    // 4. MOSDÓK (toilet-fill)
    map.addLayer({
        id: 'toilet-fill', type: 'fill', source: 'indoor-geojson',
        minzoom: CAMPUS_OVERVIEW_ZOOM,
        filter: ['all',
            ['match', ['geometry-type'], ['Polygon', 'MultiPolygon'], true, false],
            ['any', ['==',['get','room'],'toilet'], ['==',['get','room'],'toilets'], ['==',['get','amenity'],'toilets']]
        ],
        paint: { 'fill-color': get('--color-toilet-fill'), 'fill-opacity': 0.9 }
    });
    map.addLayer({
        id: 'toilet-stroke', type: 'line', source: 'indoor-geojson',
        minzoom: CAMPUS_OVERVIEW_ZOOM,
        filter: ['any', ['==',['get','room'],'toilet'], ['==',['get','room'],'toilets'], ['==',['get','amenity'],'toilets']],
        paint: { 'line-color': get('--color-toilet-stroke'), 'line-width': 2 }
    });
    
    // 5. LÉPCSŐK
    map.addLayer({
        id: 'stairs-fill', type: 'fill', source: 'indoor-geojson',
        minzoom: CAMPUS_OVERVIEW_ZOOM,
        filter: ['all',
            ['match', ['geometry-type'], ['Polygon', 'MultiPolygon'], true, false],
            ['any', ['==',['get','room'],'stairs'], ['==',['get','indoor'],'staircase'], ['==',['get','highway'],'steps']]
        ],
        paint: { 'fill-color': get('--color-stairs'), 'fill-opacity': 0.6 }
    });
    map.addLayer({
        id: 'stairs-stroke', type: 'line', source: 'indoor-geojson',
        minzoom: CAMPUS_OVERVIEW_ZOOM,
        filter: ['any', ['==',['get','room'],'stairs'], ['==',['get','indoor'],'staircase'], ['==',['get','highway'],'steps']],
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: {
            'line-color': get('--color-stairs-stroke'),
            'line-width': ['case', ['==', ['geometry-type'], 'LineString'], 2.5, 1]
        }
    });
    
    // 6. LIFTEK
    map.addLayer({
        id: 'elevator-fill', type: 'fill', source: 'indoor-geojson',
        minzoom: CAMPUS_OVERVIEW_ZOOM,
        filter: ['all',
            ['match', ['geometry-type'], ['Polygon', 'MultiPolygon'], true, false],
            ['any', ['==',['get','highway'],'elevator'], ['==',['get','room'],'elevator']]
        ],
        paint: { 'fill-color': get('--color-elevator'), 'fill-opacity': 0.6 }
    });
    map.addLayer({
        id: 'elevator-stroke', type: 'line', source: 'indoor-geojson',
        minzoom: CAMPUS_OVERVIEW_ZOOM,
        filter: ['any', ['==',['get','highway'],'elevator'], ['==',['get','room'],'elevator']],
        paint: { 'line-color': get('--color-elevator-stroke'), 'line-width': 1 }
    });
    
    // 7. AJTÓK (circle) - Dinamikus opacitás és méretezés zoom szinttől függően
    map.addLayer({
        id: 'door-circle', type: 'circle', source: 'indoor-geojson',
        filter: ['any', ['has','entrance'], ['has','door']],
        paint: {
            'circle-radius': ['interpolate', ['linear'], ['zoom'], 18.5, 1.5, 20.5, 3],
            'circle-color': '#000000',
            'circle-stroke-color': '#ffffff',
            'circle-stroke-width': 1.5,
            'circle-opacity': ['interpolate', ['linear'], ['zoom'], 18.5, 0, 19, 0.4, 20.5, 1],
            'circle-stroke-opacity': ['interpolate', ['linear'], ['zoom'], 18.5, 0, 19, 0.4, 20.5, 1]
        }
    });
    
    // 8. KIJELÖLÉS (highlight) – kontúr
    map.addLayer({
        id: 'highlight-line', type: 'line', source: 'highlight-geojson',
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: { 'line-color': get('--color-highlight'), 'line-width': 5, 'line-opacity': 0.8 }
    });
    
    // 9. ÚTVONAL
    map.addLayer({
        id: 'route-outdoor', type: 'line', source: 'route-geojson',
        filter: ['==', ['get', 'routeType'], 'outdoor'],
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: { 'line-color': get('--color-route-primary'), 'line-width': 5 }
    });
    map.addLayer({
        id: 'route-walk', type: 'line', source: 'route-geojson',
        filter: ['==', ['get', 'routeType'], 'walk'],
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: { 'line-color': get('--color-route-primary'), 'line-width': 5 }
    });
    map.addLayer({
        id: 'route-transit', type: 'line', source: 'route-geojson',
        filter: ['==', ['get', 'routeType'], 'transit'],
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: { 'line-color': get('--color-route-secondary'), 'line-width': 5, 'line-dasharray': [2, 2] }
    });
    map.addLayer({
        id: 'route-arrows', type: 'symbol', source: 'route-geojson',
        filter: ['in', ['get', 'routeType'], ['literal', ['walk', 'outdoor']]],
        layout: {
            'symbol-placement': 'line',
            'symbol-spacing': 100,
            'icon-image': 'route-arrow',
            'icon-keep-upright': false,
            'icon-allow-overlap': true,
            'icon-ignore-placement': true
        }
    });
    map.addLayer({
        id: 'route-walkline', type: 'line', source: 'route-geojson',
        filter: ['==', ['get', 'routeType'], 'walkline'],
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: { 'line-color': '#ffffff', 'line-width': 2, 'line-opacity': 0.7, 'line-dasharray': [1, 2] }
    });

}

/**
 * Rákattintás kezelése a kampusz átnézeti épületekre (Zoom < 18).
 * - Ha van beltéri térkép: odarepülünk és átváltunk az épületre.
 * - Ha nincs beltéri térkép (pl. CH, MM, ST): ráközpontosítunk és megnyitjuk az információs kártyát.
 * @param {Object} feature - A kattintott épület GeoJSON feature objektuma.
 */
function handleCampusBuildingClick(feature) {
    if (!feature || !feature.properties) return;
    const p = feature.properties;
    const bKey = (p.key || p.code || p.ref || p._buildingKey || (typeof feature.id === 'string' && feature.id.replace(/^campus_/, '')) || "").toUpperCase();
    const hasIndoor = p.hasIndoor === true || p.hasIndoor === 'true' || Boolean(bKey && BUILDINGS[bKey]);
    const bData = (typeof getBuildingData === 'function') ? getBuildingData(bKey) : null;

    let center = p.center;
    if (typeof center === 'string') {
        try { center = JSON.parse(center); } catch(e) {}
    }
    if (!center && BUILDINGS[bKey]) {
        center = [BUILDINGS[bKey].center[1], BUILDINGS[bKey].center[0]];
    }

    let bbox = p.bbox;
    if (typeof bbox === 'string') {
        try { bbox = JSON.parse(bbox); } catch(e) {}
    }

    // A térképi rétegekből lekérdezett geometria a nézet szélén megvágott lehet,
    // ezért a campusGeoJsonData forrásból mindig a teljes, vágatlan geometriát használjuk.
    if (typeof campusGeoJsonData !== 'undefined' && campusGeoJsonData && campusGeoJsonData.features) {
        const found = campusGeoJsonData.features.find(f => {
            const k = (f.properties && (f.properties.key || f.properties.code || f.properties.ref || "")).toUpperCase();
            return (bKey && k === bKey) || f.id === feature.id;
        });
        if (found) {
            if (found.geometry && found.geometry.type !== 'Point') {
                feature.geometry = found.geometry;
            }
            if (found.properties) {
                if (!bbox && found.properties.bbox) bbox = found.properties.bbox;
                if (!center && found.properties.center) center = found.properties.center;
            }
        }
    }

    if (!bbox && typeof turf !== 'undefined' && feature.geometry) {
        try { bbox = turf.bbox(feature); } catch(e) {}
    }

    if (!feature.geometry && center) {
        feature.geometry = {
            type: "Point",
            coordinates: [center[0], center[1]]
        };
    }

    const isMobile = !isDesktopSidePanel();

    const buildingFeature = {
        id: feature.id || `campus_${bKey}`,
        type: "Feature",
        geometry: feature.geometry,
        properties: {
            ...p,
            name: (bData && bData.name) ? bData.name : (p.name || `${bKey} épület`),
            ref: p.code || p.ref || bKey,
            code: p.code || p.ref || bKey,
            indoor: hasIndoor ? 'yes' : 'no',
            room: 'building',
            building: 'yes',
            address: (bData && bData.address) ? bData.address : p.address,
            opening_hours: (bData && bData.opening_hours) ? bData.opening_hours : p.opening_hours,
            website: (bData && bData.website) ? bData.website : p.website,
            wheelchair: (bData && bData.wheelchair) ? bData.wheelchair : p.wheelchair,
            _buildingKey: bKey,
            _isBuilding: true,
            _isCampusOverview: true
        }
    };

    if (hasIndoor && bKey && BUILDINGS[bKey]) {
        if (bKey === currentBuildingKey && geoJsonData && geoJsonData.features && geoJsonData.features.length > 0) {
            openSheet(buildingFeature);
            return;
        }
        // Jelzők beállítása: az automata épületváltás nem fut amíg a repülés és betöltés tart.
        _isCampusTransitionActive = true;
        _isBuildingSwitching = true;

        // Szintválasztó elrejtése a repülés alatt
        const lvlCtrl = document.querySelector('.level-control');
        if (lvlCtrl) lvlCtrl.classList.add('hidden');

        // preserveCamera = true: a kamerát az openSheet() állítja majd be a betöltés után.
        _pendingBuildingOpenFeature = buildingFeature;
        changeBuilding(bKey, null, null, true);
    } else {
        // Csak külső kontúrral rendelkező épület (pl. CH, MM, ST):
        // Az openSheet közvetlenül megnyílik és a smartFlyTo-val a helyére illeszti a kamerát!
        _isCampusTransitionActive = true;
        _isBuildingSwitching = true;
        openSheet(buildingFeature);
    }
}

const CAMPUS_BBOX = [
    [19.0502, 47.4697], // Délnyugat (Infopark / BMB)
    [19.0611, 47.4832]  // Északkelet (CH / Gellért tér)
];

/**
 * Odarepül a teljes BME kampusz átnézethez úgy, hogy az összes épület látható legyen.
 */
function zoomToCampusOverview() {
    if (typeof closeSheet === 'function') closeSheet();
    _resetMapPadding();
    _isCampusTransitionActive = true;
    _isBuildingSwitching = true;

    // Fejléc és legördülő menü azonnali frissítése a kampusz átnézetre
    const currentNameEl = document.getElementById('current-building-name');
    const triggerIconEl = document.querySelector('.select-trigger .icon');
    if (currentNameEl) {
        currentNameEl.innerText = typeof t === 'function' ? (t('common.campus_overview') || 'BME Kampusz') : 'BME Kampusz';
        if (triggerIconEl) triggerIconEl.innerText = 'map';
    }
    const optionsDiv = document.getElementById('building-options');
    if (optionsDiv) {
        optionsDiv.querySelectorAll('.option').forEach(opt => {
            opt.classList.toggle('selected', opt.dataset.key === 'CAMPUS');
        });
    }

    map.fitBounds(CAMPUS_BBOX, {
        padding: 50,
        maxZoom: 15.8,
        duration: 1200,
        pitch: 0,
        bearing: 0
    });
    setTimeout(() => {
        _isCampusTransitionActive = false;
        _isBuildingSwitching = false;
        updateDynamicVisibility();
        updateBuildingSelectorUI();
    }, 1500);
}

/**
 * Frissíti a fejlécben látható épületnevet, ikont és a legördülő menü (.selected) állapotát.
 */
function updateBuildingSelectorUI() {
    const zoom = (typeof map !== 'undefined' && map.getZoom) ? map.getZoom() : 18;
    const isOverviewZoom = zoom < CAMPUS_OVERVIEW_ZOOM;

    let centerBuilding = null;
    let centerKey = null;
    let isCenterIndoor = false;

    if (_pendingBuildingOpenFeature && _pendingBuildingOpenFeature.properties) {
        const p = _pendingBuildingOpenFeature.properties;
        centerKey = (p._buildingKey || p.key || p.code || p.ref || "").toUpperCase();
        isCenterIndoor = p.hasIndoor === true || p.hasIndoor === 'true' || Boolean(centerKey && BUILDINGS[centerKey]);
    } else if (selectedFeature && (selectedFeature.properties?._isBuilding || selectedFeature._isBuilding || selectedFeature.properties?._isCampusOverview)) {
        const p = selectedFeature.properties || {};
        centerKey = (p._buildingKey || p.key || p.code || p.ref || "").toUpperCase();
        isCenterIndoor = p.hasIndoor === true || p.hasIndoor === 'true' || Boolean(centerKey && BUILDINGS[centerKey]);
    } else if (_isCampusTransitionActive) {
        // Átvezető animáció alatt nem váltunk köztes épületekre
        return;
    } else if (typeof map !== 'undefined' && map.getCenter && typeof findCampusBuildingAt === 'function') {
        const c = (typeof getEffectiveMapCenter === 'function') ? getEffectiveMapCenter() : map.getCenter();
        if (c) {
            centerBuilding = findCampusBuildingAt(c.lng, c.lat, false);
            if (centerBuilding && centerBuilding.properties) {
                centerKey = (centerBuilding.properties.key || centerBuilding.properties.code || "").toUpperCase();
                isCenterIndoor = centerBuilding.properties.hasIndoor === true || centerBuilding.properties.hasIndoor === 'true';
            } else if (!isOverviewZoom && typeof currentBuildingKey !== 'undefined' && currentBuildingKey && BUILDINGS[currentBuildingKey]) {
                const bDef = BUILDINGS[currentBuildingKey];
                const d = (typeof fastDistMeters === 'function') ? fastDistMeters(c.lat, c.lng, bDef.center[0], bDef.center[1]) : 999;
                if (d < 150) {
                    centerKey = currentBuildingKey;
                    isCenterIndoor = true;
                }
            }
        }
    }

    // 1. Fejléc név és ikon
    const currentNameEl = document.getElementById('current-building-name');
    const triggerIconEl = document.querySelector('.select-trigger .icon');
    if (currentNameEl) {
        if (isOverviewZoom || !centerKey) {
            currentNameEl.innerText = typeof t === 'function' ? (t('common.campus_overview') || 'BME Kampusz') : 'BME Kampusz';
            if (triggerIconEl) triggerIconEl.innerText = 'map';
        } else {
            currentNameEl.innerText = getBuildingName(centerKey);
            if (triggerIconEl) triggerIconEl.innerText = 'apartment';
        }
    }

    // 2. Legördülő lista elemeinek kijelölése (.selected)
    const optionsDiv = document.getElementById('building-options');
    if (optionsDiv) {
        const options = optionsDiv.querySelectorAll('.option');
        options.forEach(opt => {
            if (opt.dataset.key === 'CAMPUS') {
                opt.classList.toggle('selected', isOverviewZoom || !centerKey || !isCenterIndoor);
            } else if (opt.dataset.key) {
                opt.classList.toggle('selected', !isOverviewZoom && isCenterIndoor && opt.dataset.key === centerKey);
            }
        });
    }
}

function updateBuildingHeaderName() {
    updateBuildingSelectorUI();
}

/**
 * Automata épületváltás nagyításkor.
 * Ha a nézet egy másik beltéri épület fölé kerül (zoom >= CAMPUS_OVERVIEW_ZOOM),
 * átváltunk az új épületre a kamera pozíciójának megőrzésével.
 */
let _isBuildingSwitching = false;

function checkBuildingAutoSwitch() {
    if (!map) return;
    if (_isCampusTransitionActive) return;
    if (_pendingBuildingOpenFeature) return;
    if (_isBuildingSwitching) return;
    // Building switch must NEVER interrupt active panning or dragging!
    if (typeof map.isMoving === 'function' && map.isMoving()) return;
    if (map.dragPan && typeof map.dragPan.isActive === 'function' && map.dragPan.isActive()) return;
    if (map.touchZoomRotate && typeof map.touchZoomRotate.isActive === 'function' && map.touchZoomRotate.isActive()) return;
    if (typeof map.isZooming === 'function' && map.isZooming()) return;
    if (typeof map.isRotating === 'function' && map.isRotating()) return;

    const zoom = map.getZoom();
    if (zoom < CAMPUS_OVERVIEW_ZOOM) return;
    const isPickMode = Boolean(typeof NavPanel !== 'undefined' && typeof NavPanel.isPickingOnMap === 'function' && NavPanel.isPickingOnMap());
    const isMultiNav = Boolean(_activeMultiBuildingRoute && _activeMultiBuildingRoute.isMultiBuilding);
    if (activeRouteData && !isMultiNav && !isPickMode) return; // Egyépületes navigációt továbbra is védjük
    if (!isMultiNav && !isPickMode && selectedFeature && !selectedFeature.properties._isCampusOverview) return; // Ne zavarjuk a teremnézetet
    if (!isMultiNav && !isPickMode && selectedFeature && (selectedFeature.properties._isBuilding || selectedFeature._isBuilding)) return; // Ne zavarjuk a manuálisan kijelölt épületet
    if (!campusGeoJsonData || !campusGeoJsonData.features || campusGeoJsonData.features.length === 0) return;

    const center = (typeof getEffectiveMapCenter === 'function') ? getEffectiveMapCenter() : map.getCenter();
    if (!center) return;

    // Asymmetric Hysteresis:
    // When currentBuildingKey === 'KT', do not auto-switch to K while panning over the bridge and library wing
    // (extend the boundary eastward to lng > 19.0553, towards K's inner courtyard/Aula).
    if (!isMultiNav && !isPickMode && currentBuildingKey === 'KT' && center.lng <= 19.0553 && center.lat >= 47.4805 && center.lat <= 47.4816) {
        return;
    }

    const matchedBuilding = findCampusBuildingAt(center.lng, center.lat, true);
    if (!matchedBuilding) return;

    const targetKey = (matchedBuilding.properties.key || matchedBuilding.properties.code || "").toUpperCase();
    const hasIndoor = matchedBuilding.properties.hasIndoor === true || matchedBuilding.properties.hasIndoor === 'true';

    // Aktív multi-building navigációnál (ha nem pick módban vagyunk) csak az útvonalban érintett beltéri épületek között váltunk
    if (isMultiNav && !isPickMode) {
        const isRouteBuilding = (targetKey === _activeMultiBuildingRoute.startBuilding || targetKey === _activeMultiBuildingRoute.endBuilding);
        if (!isRouteBuilding) return;
    }

    // Ha van beltéri térkép, és másik épületről van szó:
    if (hasIndoor && targetKey && targetKey !== currentBuildingKey && BUILDINGS[targetKey]) {
        _isBuildingSwitching = true;
        console.log(`[CampusOverview] Épületváltás: ${currentBuildingKey} -> ${targetKey} (Zoom: ${zoom.toFixed(2)})`);

        // Szintválasztó elrejtése a váltás alatt
        const lvlCtrl = document.querySelector('.level-control');
        if (lvlCtrl) lvlCtrl.classList.add('hidden');

        if (isMultiNav) {
            if (!_activeMultiBuildingRoute.buildingLevels) _activeMultiBuildingRoute.buildingLevels = {};
            _activeMultiBuildingRoute.buildingLevels[String(currentBuildingKey).toUpperCase()] = String(currentLevel);
            _preserveActiveRouteOnBuildingSwitch = true;
            if (_activeMultiBuildingRoute.buildingLevels[targetKey] !== undefined) {
                pendingTargetLevel = _activeMultiBuildingRoute.buildingLevels[targetKey];
            }
        }

        changeBuilding(targetKey, null, null, true);

        setTimeout(() => {
            _isBuildingSwitching = false;
        }, 500);
    }
}

/**
 * Kampusz GPS kezelő objektum (élő pulzáló kék pötty + giroszkópos iránytű fénycsóva)
 * Kizárólag kampusz átnézetben (zoom < CAMPUS_OVERVIEW_ZOOM) aktív a BME 1.5 km-es körzetében.
 */
const CampusGPS = {
    watchId: null,
    marker: null,
    coneEl: null,
    pulseEl: null,
    dotEl: null,
    userCoords: null,
    currentHeading: null,
    isActive: false,
    permissionDenied: false,
    orientationBound: null,

    init() {
        this.orientationBound = this.handleOrientation.bind(this);
        if (typeof navigator !== 'undefined' && navigator.permissions && navigator.permissions.query) {
            try {
                navigator.permissions.query({ name: 'geolocation' }).then(result => {
                    if (result.state === 'denied') {
                        this.permissionDenied = true;
                    }
                    result.onchange = () => {
                        if (result.state === 'denied') {
                            this.permissionDenied = true;
                            this.stop();
                        } else if (result.state === 'granted') {
                            this.permissionDenied = false;
                        }
                    };
                }).catch(() => {});
            } catch(e) {}
        }
    },

    createMarker() {
        if (this.marker) return;
        const el = document.createElement('div');
        el.className = 'user-location-marker';
        el.innerHTML = `
            <div class="user-location-heading-cone"></div>
            <div class="user-location-pulse"></div>
            <div class="user-location-dot"></div>
        `;
        this.coneEl = el.querySelector('.user-location-heading-cone');
        this.pulseEl = el.querySelector('.user-location-pulse');
        this.dotEl = el.querySelector('.user-location-dot');

        this.marker = new maplibregl.Marker({ element: el, anchor: 'center' });
    },

    handleZoomChange(zoom) {
        const shouldBeActive = zoom < CAMPUS_OVERVIEW_ZOOM;
        if (shouldBeActive) {
            if (!this.isActive && !this.permissionDenied) {
                this.start();
            }
        } else {
            if (this.isActive) {
                this.stop();
            }
        }
    },

    start() {
        if (this.isActive || this.permissionDenied) return;
        if (typeof window === 'undefined' || !("geolocation" in navigator)) return;

        this.isActive = true;
        this.createMarker();
        if (!this.orientationBound) this.init();

        try {
            this.watchId = navigator.geolocation.watchPosition(
                (pos) => {
                    const lat = pos.coords.latitude;
                    const lon = pos.coords.longitude;
                    this.userCoords = [lon, lat];

                    // Távolságellenőrzés: BME központtól (47.478, 19.057) max 1.5 km
                    const dist = fastDistMeters(lat, lon, 47.478, 19.057);
                    if (dist > 1500) {
                        if (this.marker && this.marker._map) {
                            this.marker.remove();
                        }
                        return;
                    }

                    if (this.marker) {
                        this.marker.setLngLat([lon, lat]);
                        if (!this.marker._map && map.getZoom() < CAMPUS_OVERVIEW_ZOOM) {
                            this.marker.addTo(map);
                        }
                    }

                    if (typeof pos.coords.heading === 'number' && !isNaN(pos.coords.heading) && pos.coords.speed > 0.5) {
                        this.setHeading(pos.coords.heading);
                    }
                },
                (err) => {
                    // Ha a felhasználó letiltotta a helyhozzáférést vagy bezárta a promptot, ne próbálkozzunk újra
                    if (err && (err.code === 1 || err.code === err.PERMISSION_DENIED)) {
                        this.permissionDenied = true;
                        this.stop();
                    }
                },
                { enableHighAccuracy: true, maximumAge: 2000, timeout: 10000 }
            );
        } catch (e) {
            this.permissionDenied = true;
            this.stop();
        }

        if (window.DeviceOrientationEvent) {
            if ('ondeviceorientationabsolute' in window) {
                window.addEventListener('deviceorientationabsolute', this.orientationBound, true);
            } else {
                window.addEventListener('deviceorientation', this.orientationBound, true);
            }
        }
    },

    stop() {
        this.isActive = false;
        if (this.watchId !== null) {
            navigator.geolocation.clearWatch(this.watchId);
            this.watchId = null;
        }
        if (this.orientationBound) {
            window.removeEventListener('deviceorientationabsolute', this.orientationBound, true);
            window.removeEventListener('deviceorientation', this.orientationBound, true);
        }
        if (this.marker && this.marker._map) {
            this.marker.remove();
        }
    },

    handleOrientation(e) {
        if (!this.isActive) return;
        let heading = null;
        if (typeof e.webkitCompassHeading === 'number') {
            heading = e.webkitCompassHeading;
        } else if (e.absolute && typeof e.alpha === 'number') {
            heading = 360 - e.alpha;
        } else if (typeof e.alpha === 'number') {
            heading = 360 - e.alpha;
        }

        if (heading !== null && !isNaN(heading)) {
            this.setHeading(heading);
        }
    },

    setHeading(deg) {
        this.currentHeading = deg;
        if (!this.coneEl) return;
        const bearing = map ? map.getBearing() : 0;
        const visualHeading = (deg - bearing + 360) % 360;
        this.coneEl.style.transform = `rotate(${visualHeading.toFixed(1)}deg)`;
        this.coneEl.classList.add('visible');
    },

    updateBearing() {
        if (this.currentHeading !== null && this.coneEl) {
            this.setHeading(this.currentHeading);
        }
    }
};

function _initMapEventListeners() {
    if (_mapEventsInitialized) return;
    _mapEventsInitialized = true;

    const FEATURE_LAYERS = ['door-circle', 'elevator-fill', 'stairs-fill', 'toilet-fill', 'room-fill', 'corridor-fill'];

    FEATURE_LAYERS.forEach(layerId => {
        map.on('mouseenter', layerId, () => { map.getCanvas().style.cursor = 'pointer'; });
        map.on('mouseleave', layerId, () => { map.getCanvas().style.cursor = ''; });
    });

    // Kampusz átnézet épületek kurzor kezelése
    ['campus-building-fill', 'campus-building-labels'].forEach(id => {
        map.on('mouseenter', id, (e) => {
            const zoom = map.getZoom();
            if (zoom < CAMPUS_OVERVIEW_ZOOM) {
                map.getCanvas().style.cursor = 'pointer';
            } else {
                const f = e.features && e.features[0];
                const k = f && f.properties ? (f.properties.key || f.properties.code) : null;
                if (k && String(k).toUpperCase() !== String(currentBuildingKey).toUpperCase()) {
                    map.getCanvas().style.cursor = 'pointer';
                }
            }
        });
        map.on('mouseleave', id, () => {
            map.getCanvas().style.cursor = '';
        });
    });

    let _rightMouseDownTime = 0;
    let _rightMouseDownPos = null;
    let _isRightDrag = false;

    map.on('contextmenu', (e) => {
        if (window.isMapInteractionLocked) return;
        if (e.originalEvent && typeof e.originalEvent.preventDefault === 'function') {
            e.originalEvent.preventDefault();
        }
        const duration = _rightMouseDownTime ? (Date.now() - _rightMouseDownTime) : 0;
        if (_isRightDrag || duration > 400) {
            _isRightDrag = false;
            _rightMouseDownPos = null;
            _rightMouseDownTime = 0;
            return;
        }
        _rightMouseDownPos = null;
        _rightMouseDownTime = 0;
        _lastPinDropTime = Date.now();
        handleCoordinateSelection(e.lngLat.lng, e.lngLat.lat);
    });

    let _mouseLongPressFired = false;

    const mapCanvasEl = map.getCanvas();
    if (mapCanvasEl) {
        let touchTimer = null;
        let touchStartX = 0;
        let touchStartY = 0;
        let pendingSafePanCoords = null;

        let mouseTimer = null;
        let mouseStartX = 0;
        let mouseStartY = 0;

        mapCanvasEl.addEventListener('mousedown', (e) => {
            if (window.isMapInteractionLocked) return;

            // Jobb egérgomb (button 2) pozíció és időpont rögzítése a drag kiszűréséhez
            if (e.button === 2) {
                _rightMouseDownTime = Date.now();
                _rightMouseDownPos = { x: e.clientX, y: e.clientY };
                _isRightDrag = false;
                return;
            }

            // Csak sima bal egérgomb (button === 0), Ctrl/Meta (forgatás/dőlés) nélkül
            if (e.button !== 0 || e.ctrlKey || e.metaKey) {
                if (mouseTimer) { clearTimeout(mouseTimer); mouseTimer = null; }
                return;
            }

            mouseStartX = e.clientX;
            mouseStartY = e.clientY;
            _mouseLongPressFired = false;

            if (mouseTimer) clearTimeout(mouseTimer);
            mouseTimer = setTimeout(() => {
                mouseTimer = null;
                _mouseLongPressFired = true;
                _lastPinDropTime = Date.now();

                const rect = mapCanvasEl.getBoundingClientRect();
                const pt = [mouseStartX - rect.left, mouseStartY - rect.top];
                const lngLat = map.unproject(pt);

                handleCoordinateSelection(lngLat.lng, lngLat.lat);
            }, 500);
        });

        window.addEventListener('mousemove', (e) => {
            // Jobb gombos húzás ellenőrzése (> 6px -> drag, nem sima kattintás)
            if (_rightMouseDownPos) {
                const distRight = Math.hypot(e.clientX - _rightMouseDownPos.x, e.clientY - _rightMouseDownPos.y);
                if (distRight > 6) {
                    _isRightDrag = true;
                }
            }

            if (!mouseTimer) return;
            const dist = Math.hypot(e.clientX - mouseStartX, e.clientY - mouseStartY);
            if (dist > 6) {
                clearTimeout(mouseTimer);
                mouseTimer = null;
            }
        });

        window.addEventListener('keydown', (e) => {
            if (e.key === 'Control' || e.key === 'Meta') {
                if (mouseTimer) {
                    clearTimeout(mouseTimer);
                    mouseTimer = null;
                }
            }
        });

        const cancelMouseTimer = () => {
            if (mouseTimer) {
                clearTimeout(mouseTimer);
                mouseTimer = null;
            }
            if (_mouseLongPressFired) {
                setTimeout(() => { _mouseLongPressFired = false; }, 100);
            }
            setTimeout(() => {
                _rightMouseDownPos = null;
                _isRightDrag = false;
            }, 300);
        };

        window.addEventListener('mouseup', cancelMouseTimer);
        window.addEventListener('blur', cancelMouseTimer);

        mapCanvasEl.addEventListener('touchstart', (e) => {
            if (window.isMapInteractionLocked) return;
            if (e.touches.length !== 1) {
                if (touchTimer) { clearTimeout(touchTimer); touchTimer = null; }
                pendingSafePanCoords = null;
                return;
            }
            const t = e.touches[0];
            touchStartX = t.clientX;
            touchStartY = t.clientY;

            if (touchTimer) clearTimeout(touchTimer);
            touchTimer = setTimeout(() => {
                touchTimer = null;
                _lastPinDropTime = Date.now();
                if (typeof lockTouchSelection === 'function') {
                    lockTouchSelection();
                }
                if (navigator.vibrate) {
                    try { navigator.vibrate(40); } catch (err) {}
                }
                const rect = mapCanvasEl.getBoundingClientRect();
                const pt = [touchStartX - rect.left, touchStartY - rect.top];
                const lngLat = map.unproject(pt);
                pendingSafePanCoords = [lngLat.lng, lngLat.lat];
                handleCoordinateSelection(lngLat.lng, lngLat.lat, { fromTouch: true });
            }, 500);
        }, { passive: true });

        mapCanvasEl.addEventListener('touchmove', (e) => {
            if (!touchTimer) return;
            if (e.touches.length !== 1) {
                clearTimeout(touchTimer);
                touchTimer = null;
                pendingSafePanCoords = null;
                return;
            }
            const t = e.touches[0];
            const dist = Math.hypot(t.clientX - touchStartX, t.clientY - touchStartY);
            if (dist > 8) {
                clearTimeout(touchTimer);
                touchTimer = null;
                pendingSafePanCoords = null;
            }
        }, { passive: true });

        const cancelTouch = () => {
            if (touchTimer) {
                clearTimeout(touchTimer);
                touchTimer = null;
            }
            if (typeof unlockTouchSelection === 'function') {
                unlockTouchSelection();
            }
            if (pendingSafePanCoords) {
                const [pLng, pLat] = pendingSafePanCoords;
                pendingSafePanCoords = null;

                const currentZoom = (typeof map !== 'undefined' && map && typeof map.getZoom === 'function') ? map.getZoom() : 19;
                const shouldMove = currentZoom < 18.5 || (typeof isPointInSafeView === 'function' && !isPointInSafeView(pLng, pLat));
                if (shouldMove) {
                    setTimeout(() => {
                        if (typeof moveCameraToSafeView === 'function') {
                            moveCameraToSafeView(pLng, pLat);
                        }
                    }, 40);
                }
            }
        };
        mapCanvasEl.addEventListener('touchend', cancelTouch, { passive: true });
        mapCanvasEl.addEventListener('touchcancel', cancelTouch, { passive: true });
    }

    map.on('click', (e) => {
        if (window.isMapInteractionLocked) return;
        if (_mouseLongPressFired) {
            _mouseLongPressFired = false;
            return;
        }
        if (Date.now() - _lastPinDropTime < 450) return;

        // 0. BKK / MOL Bubi POI ikonok kattintása (elsőbbség a látható zoom tartományban: < 17.2)
        if (map.getZoom() < CAMPUS_POI_MAX_ZOOM) {
            const visiblePoiLayers = CAMPUS_POI_LAYER_IDS.filter(id =>
                map.getLayer(id) && map.getLayoutProperty(id, 'visibility') !== 'none'
            );
            if (visiblePoiLayers.length > 0) {
                const hitBox = [
                    [e.point.x - 12, e.point.y - 12],
                    [e.point.x + 12, e.point.y + 12]
                ];
                const poiHits = map.queryRenderedFeatures(hitBox, { layers: visiblePoiLayers });
                if (poiHits && poiHits.length > 0 && typeof openCampusPoiSheet === 'function') {
                    const hit = poiHits[0];
                    const hitId = hit.id || (hit.properties && hit.properties.id);
                    const fullFeat = (typeof _campusPoisPoints !== 'undefined' && hitId)
                        ? _campusPoisPoints.find(f => f.id === hitId || (f.properties && f.properties.id === hitId))
                        : null;
                    openCampusPoiSheet(fullFeat || hit);
                    return;
                }
            }
        }

        // 1. Kampusz átnézetben az épületkontúrok kattintása elsőbbséget kap
        if (map.getZoom() < CAMPUS_OVERVIEW_ZOOM) {

            let matched = null;
            const checkLayers = ['campus-building-fill', 'campus-building-stroke', 'campus-building-labels'].filter(id => map.getLayer(id));
            const campusFeatures = map.queryRenderedFeatures(e.point, { layers: checkLayers });
            if (campusFeatures && campusFeatures.length > 0) {
                const target = campusFeatures[0];
                const bKey = (target.properties && (target.properties.key || target.properties.code || target.properties.ref || "")).toUpperCase();
                if (campusGeoJsonData && campusGeoJsonData.features) {
                    matched = campusGeoJsonData.features.find(f => {
                        const k = (f.properties && (f.properties.key || f.properties.code || f.properties.ref || "")).toUpperCase();
                        return (bKey && k === bKey) || f.id === target.id;
                    });
                }
                if (!matched) matched = target;
            } else {
                matched = findCampusBuildingAt(e.lngLat.lng, e.lngLat.lat, false);
            }
            if (matched) {
                handleCampusBuildingClick(matched);
                return;
            }
        }

        // 2. Beltéri nézetben: először megvizsgáljuk, hogy az aktív épület egy termére kattintott-e a felhasználó
        const features = map.queryRenderedFeatures(e.point, { layers: FEATURE_LAYERS });
        if (!features || features.length === 0) {
            // Nem termet kattintott: ellenőrizzük, hogy egy SZOMSZÉD BME épületre kattintott-e!
            const checkLayers = ['campus-building-fill', 'campus-building-stroke', 'campus-building-labels'].filter(id => map.getLayer(id));
            const campusFeatures = map.queryRenderedFeatures(e.point, { layers: checkLayers });
            let neighborMatch = null;
            if (campusFeatures && campusFeatures.length > 0) {
                const target = campusFeatures[0];
                const bKey = (target.properties && (target.properties.key || target.properties.code || target.properties.ref || "")).toUpperCase();
                if (campusGeoJsonData && campusGeoJsonData.features) {
                    neighborMatch = campusGeoJsonData.features.find(f => {
                        const k = (f.properties && (f.properties.key || f.properties.code || f.properties.ref || "")).toUpperCase();
                        return (bKey && k === bKey) || f.id === target.id;
                    });
                }
                if (!neighborMatch) neighborMatch = target;
            } else {
                neighborMatch = findCampusBuildingAt(e.lngLat.lng, e.lngLat.lat, false);
            }
            if (neighborMatch) {
                const bKey = (neighborMatch.properties && (neighborMatch.properties.key || neighborMatch.properties.code || neighborMatch.properties.ref || "")).toUpperCase();
                if (bKey && bKey !== currentBuildingKey) {
                    // Click dead-zone: When in KT view, clicking on the K outer wall/contour directly adjacent to the library rooms
                    // should not trigger switching to K building (it should just close the bottom sheet like clicking empty space).
                    if (currentBuildingKey === 'KT' && bKey === 'K') {
                        if (e.lngLat.lng <= 19.0553 && e.lngLat.lat >= 47.4807 && e.lngLat.lat <= 47.48135) {
                            if (!activeRouteData) {
                                closeSheet();
                            }
                            return;
                        }
                    }
                    handleCampusBuildingClick(neighborMatch);
                    return;
                }
            }

            if (typeof NavPanel !== 'undefined' && NavPanel.phase === 'peek') {
                NavPanel.exitPeek();
            } else if (typeof NavPanel !== 'undefined' && NavPanel.activeField) {
                NavPanel.deactivateField();
            } else if (!activeRouteData) {
                closeSheet();
            }
            return;
        }

        const targetFeature = features[0];
        let fullFeature = null;

        const dualB = targetFeature.properties ? targetFeature.properties._dualBuildingKey : null;
        if (dualB && dualB !== String(currentBuildingKey || '').toUpperCase() && _buildingJsonCache.has(dualB)) {
            const dualData = _buildingJsonCache.get(dualB);
            const idx = targetFeature.properties ? targetFeature.properties._featureIndex : undefined;
            if (dualData && Array.isArray(dualData.features) && idx !== undefined && dualData.features[idx]) {
                fullFeature = dualData.features[idx];
                fullFeature._buildingKey = dualB;
            }
        } else if (geoJsonData && geoJsonData.features) {
            const idx = targetFeature.properties ? targetFeature.properties._featureIndex : undefined;
            if (idx !== undefined && geoJsonData.features[idx]) {
                fullFeature = geoJsonData.features[idx];
            } else if (targetFeature.id !== undefined && geoJsonData.features[targetFeature.id]) {
                fullFeature = geoJsonData.features[targetFeature.id];
            } else {
                const props = targetFeature.properties || {};
                fullFeature = geoJsonData.features.find(f => f.properties && f.properties.name === props.name && f.properties.ref === props.ref && f.properties.indoor === props.indoor);
            }
        }

        const featToOpen = fullFeature || targetFeature;

        if (window.clickTimeout) {
            clearTimeout(window.clickTimeout);
            window.clickTimeout = null;
        }

        clearCustomPin();
        openSheet(featToOpen);
    });
}

function _applyThemeToMapLayers() {
    if (!_mapLayersInitialized) return;
    const cs = getComputedStyle(document.documentElement);
    const get = (v) => cs.getPropertyValue(v).trim();
    
    // Kampusz átnézet rétegek színeinek frissítése
    if (map.getLayer('campus-building-fill')) map.setPaintProperty('campus-building-fill', 'fill-color', get('--color-floor-fill'));
    if (map.getLayer('campus-building-stroke')) map.setPaintProperty('campus-building-stroke', 'line-color', ['case', ['==', ['get', 'hasIndoor'], true], '#8A2432', get('--color-outline')]);
    if (map.getLayer('campus-building-labels')) {
        map.setPaintProperty('campus-building-labels', 'text-color', get('--text-main'));
        map.setPaintProperty('campus-building-labels', 'text-halo-color', get('--color-floor-fill'));
    }

    if (map.getLayer('floor-fill')) map.setPaintProperty('floor-fill', 'fill-color', get('--color-floor-fill'));
    if (map.getLayer('floor-outline')) map.setPaintProperty('floor-outline', 'line-color', get('--color-outline'));
    if (map.getLayer('corridor-fill')) map.setPaintProperty('corridor-fill', 'fill-color', get('--color-corridor-fill'));
    if (map.getLayer('corridor-line')) map.setPaintProperty('corridor-line', 'line-color', get('--color-corridor'));
    if (map.getLayer('room-fill')) map.setPaintProperty('room-fill', 'fill-color', get('--color-room'));
    if (map.getLayer('room-stroke')) map.setPaintProperty('room-stroke', 'line-color', get('--color-room-stroke'));
    if (map.getLayer('toilet-fill')) map.setPaintProperty('toilet-fill', 'fill-color', get('--color-toilet-fill'));
    if (map.getLayer('toilet-stroke')) map.setPaintProperty('toilet-stroke', 'line-color', get('--color-toilet-stroke'));
    if (map.getLayer('stairs-fill')) map.setPaintProperty('stairs-fill', 'fill-color', get('--color-stairs'));
    if (map.getLayer('stairs-stroke')) map.setPaintProperty('stairs-stroke', 'line-color', get('--color-stairs-stroke'));
    if (map.getLayer('elevator-fill')) map.setPaintProperty('elevator-fill', 'fill-color', get('--color-elevator'));
    if (map.getLayer('elevator-stroke')) map.setPaintProperty('elevator-stroke', 'line-color', get('--color-elevator-stroke'));
    if (map.getLayer('highlight-line')) map.setPaintProperty('highlight-line', 'line-color', get('--color-highlight'));
    if (map.getLayer('highlight-circle')) map.setPaintProperty('highlight-circle', 'circle-stroke-color', get('--color-highlight'));
    if (map.getLayer('route-outdoor')) map.setPaintProperty('route-outdoor', 'line-color', get('--color-route-primary'));
    if (map.getLayer('route-walk')) map.setPaintProperty('route-walk', 'line-color', get('--color-route-primary'));
    if (map.getLayer('route-transit')) map.setPaintProperty('route-transit', 'line-color', get('--color-route-secondary'));
    if (map.getLayer('room-labels')) {
        map.setPaintProperty('room-labels', 'text-color', get('--color-room-text'));
        map.setPaintProperty('room-labels', 'text-halo-color', get('--bg-body'));
    }

    // Sötét módban a szaggatott OSM footpath / folyosó réteg elrejtése
    if (map.getLayer('highway_path')) {
        if (getEffectiveThemeMode() === 'dark') {
            map.setLayoutProperty('highway_path', 'visibility', 'none');
        } else {
            map.setLayoutProperty('highway_path', 'visibility', 'visible');
        }
    }

    // OpenFreeMap egyirányú utcanyilak elrejtése
    if (map.getLayer('road_oneway')) {
        map.setLayoutProperty('road_oneway', 'visibility', 'none');
    }
    if (map.getLayer('road_oneway_opposite')) {
        map.setLayoutProperty('road_oneway_opposite', 'visibility', 'none');
    }

    _loadRouteArrowImage();
}

function _loadRouteArrowImage() {
    const cs = getComputedStyle(document.documentElement);
    const get = (v) => cs.getPropertyValue(v).trim();
    const arrowColor = get('--color-arrow') || '#2196F3';
    
    const svg = `<svg viewBox="0 0 24 24" width="24" height="24" xmlns="http://www.w3.org/2000/svg">
        <line x1="4" y1="12" x2="18" y2="12" stroke="${arrowColor}" stroke-width="2" stroke-linecap="round" />
        <path d="M22 12 L16 9.5 L16 14.5 Z" fill="${arrowColor}" stroke="${arrowColor}" stroke-width="1" stroke-linejoin="round" />
    </svg>`;
    const img = new Image();
    img.onload = () => {
        if (map.hasImage('route-arrow')) map.removeImage('route-arrow');
        map.addImage('route-arrow', img);
    };
    img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
}

let currentLevel = getDefaultLevelForBuilding(currentBuildingKey);
let availableLevels = [];
let levelAliases = {}; // (Szintszám -> Megjelenített Név)
let geoJsonData = null;
let selectedFeature = null;
let navigationGraph = new Map();
let mainEntranceNode = null;
let doorNodes = new Set(); 



// === SETTINGS UI HANDLERS ===

/**
 * Megjeleníti vagy elrejti a beállítások modális ablakát.
 * A láthatóság átváltása (toggle) után frissíti a beállítások 
 * felhasználói felületét (UI) az aktuális állapotnak megfelelően.
 */
function toggleSettings() {
    const modal = document.getElementById('settings-modal');
    modal.classList.toggle('visible');
    if (!modal.classList.contains('visible')) {
        _resetMapPadding();
        const viewNews = document.getElementById('settings-view-news');
        const viewMain = document.getElementById('settings-view-main');
        if (viewNews && viewNews.style.display !== 'none') {
            viewNews.style.display = 'none';
            if (viewMain) viewMain.style.display = 'flex';
        }
        if (typeof checkAndShowAnnouncementPill === 'function') {
            checkAndShowAnnouncementPill();
        }
    } else {
        if (typeof dismissAnnouncementPill === 'function') {
            dismissAnnouncementPill();
        }
    }
    updateSettingsUI();
}

/**
 * Alkalmazza a kiválasztott vizuális témát és módot az alkalmazásra.
 * A funkció kiszámítja a CSS változók (custom properties) végső értékét a következő 
 * prioritási sorrend alapján (a legalacsonyabbtól a legmagasabbig):
 * 1. Alapértelmezett globális értékek (THEME_VARS alapok).
 * 2. Téma specifikus előbeállítások (Preset overrides).
 * 3. Felhasználói egyedi beállítások (Custom overrides a témaszerkesztőből).
 * Ezt követően frissíti a dokumentum stílusait, beállítja a világos/sötét mód osztályait, 
 * optimalizált beállításokkal frissíti a térkép csemperétegét (Tile Layer), 
 * és végül elmenti az új preferenciákat a helyi tárolóba (localStorage).
 */
function applyTheme() {
    const root = document.documentElement;
    const mode = getEffectiveThemeMode(); // 'dark' vagy 'light' (feloldva a rendszerből, ha 'system')
    const themeKey = APP_SETTINGS.activeColorTheme;
    
    // 1. Alapértelmezett téma (Preset) betöltése
    const preset = COLOR_THEMES[themeKey] || COLOR_THEMES['default'];
    const presetOverrides = preset.overrides ? (preset.overrides[mode] || {}) : {};

    // 2. Végigmegyünk az összes definiált változón
    for (const [varName, data] of Object.entries(THEME_VARS)) {
        let finalValue = data[mode]; // Kezdünk az alappal

        // Ha a Preset felülírja
        if (presetOverrides[varName]) {
            finalValue = presetOverrides[varName];
        }

        // Ha a USER felülírja (Custom Editorból) - Ez a legerősebb!
        if (CUSTOM_THEME_OVERRIDES[themeKey] && CUSTOM_THEME_OVERRIDES[themeKey][mode] && CUSTOM_THEME_OVERRIDES[themeKey][mode][varName]) {
            finalValue = CUSTOM_THEME_OVERRIDES[themeKey][mode][varName];
        }

        root.style.setProperty(varName, finalValue);
    }

    // 3. UI Osztályok és Alaptérkép stílus
    if (mode === 'light') {
        root.classList.add('light-mode');
        if (document.body) document.body.classList.add('light-mode');
    } else {
        root.classList.remove('light-mode');
        if (document.body) document.body.classList.remove('light-mode');
    }

    // Mobil böngésző fejlécsáv (meta theme-color) szinkronizálása
    const metaThemeColor = document.querySelector('meta[name="theme-color"]');
    if (metaThemeColor) {
        metaThemeColor.setAttribute('content', mode === 'light' ? '#ffffff' : '#1e1e1e');
    }

    const targetStyleUrl = (mode === 'light') ? MAP_STYLES.light : MAP_STYLES.dark;
    
    if (_mapLayersInitialized && map.setStyle) {
        if (_currentMapStyleMode !== mode) {
            _currentMapStyleMode = mode;
            _mapLayersInitialized = false;

            map.setStyle(targetStyleUrl, { diff: false });

            map.once('style.load', () => {
                // 1. GeoJSON források újraépítése
                _initMapSources();

                // 2. Beltéri rétegek újraépítése az alaptérkép FÖLÉ
                _initMapLayers();
                _mapLayersInitialized = true;

                // 3. Aktuális szint adatainak és markereinek visszatöltése
                if (geoJsonData && currentLevel !== undefined) {
                    renderLevel(currentLevel, false);
                }

                // 4. Aktív útvonal és kijelölés visszaállítása
                if (currentRoutePath && currentRoutePath.length > 0 && activeRouteData) {
                    drawRoute(currentRoutePath);
                }
                if (selectedFeature) {
                    updateSelectedHighlight(currentLevel);
                }

                // 5. Színek és útvonal nyíl ikon frissítése
                _applyThemeToMapLayers();
            });
        } else {
            _applyThemeToMapLayers();
        }
    }

    updateSettingsUI();
    localStorage.setItem('pref_theme', APP_SETTINGS.themeMode);
    localStorage.setItem('pref_color_theme', APP_SETTINGS.activeColorTheme);
}

/**
 * Szinkronizálja a beállítások grafikus felhasználói felületét (UI) az aktuális 
 * globális alkalmazás-beállításokkal (APP_SETTINGS). Frissíti a szegmentált 
 * vezérlőgombok aktív állapotát, a tájékoztató szövegeket, valamint a 
 * gyorsítótár (cache) kapcsolóját és méretkijelzőjét.
 */
function updateSettingsUI() {
    // Nyelvválasztó gombok frissítése
    const currentLang = APP_SETTINGS.language || (typeof i18n !== 'undefined' ? i18n.currentLanguage : 'hu');
    document.querySelectorAll('#seg-language .seg-btn').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.val === currentLang);
    });

    // A lift/akadálymentesítési preferenciák gombjainak vizuális frissítése
    document.querySelectorAll('#seg-elevator .seg-btn').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.val === APP_SETTINGS.elevatorMode);
    });

    // A mosdóhasználati preferenciák gombjainak vizuális frissítése
    document.querySelectorAll('#seg-toilet .seg-btn').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.val === APP_SETTINGS.toiletMode);
    });

    // Akadálymentes mosdó gombja
    const accBtn = document.getElementById('btn-toilet-acc');
    if (accBtn) {
        accBtn.classList.toggle('active', APP_SETTINGS.toiletAccessible);
    }
    
    // A világos/sötét mód választó gombjainak vizuális frissítése
    document.querySelectorAll('#seg-theme .seg-btn').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.val === APP_SETTINGS.themeMode);
    });

    // A kiválasztott lift módhoz tartozó magyarázó szöveg megjelenítése
    const elHint = document.getElementById('elevator-hint');
    if (elHint) {
        elHint.innerText = getElevatorHint(APP_SETTINGS.elevatorMode);
    }

    // Gyorsítótár méretének aszinkron kiszámítása és megjelenítése
    updateCacheSizeDisplay();

    const toggle = document.getElementById('toggle-popups');
    if (toggle) toggle.checked = APP_SETTINGS.popupsEnabled !== false;

    const autoBuildingToggle = document.getElementById('toggle-auto-building');
    if (autoBuildingToggle) autoBuildingToggle.checked = APP_SETTINGS.autoBuildingSwitch !== false;
    const autoBuildingSection = document.getElementById('auto-building-toggle-section');
    if (autoBuildingSection) autoBuildingSection.style.display = isMobileDevice() ? '' : 'none';

    updateNewsPreviewCard();
}

/**
 * Beállítja és azonnal alkalmazza az alkalmazás általános megjelenítési módját 
 * (világos vagy sötét téma).
 * @param {string} mode - A beállítani kívánt mód azonosítója (pl. 'dark' vagy 'light').
 */
function setThemeMode(mode) {
    APP_SETTINGS.themeMode = mode;
    applyTheme();
    renderThemeSelector();
}

// Operációs rendszer és böngésző színséma-váltásának valós idejű figyelése (Auto / System mód)
if (typeof window !== 'undefined' && window.matchMedia) {
    const _systemSchemeQuery = window.matchMedia('(prefers-color-scheme: dark)');
    const _onSystemSchemeChange = () => {
        if (APP_SETTINGS.themeMode === 'system' || APP_SETTINGS.themeMode === 'auto' || !APP_SETTINGS.themeMode) {
            applyTheme();
            renderThemeSelector();
        }
    };
    if (_systemSchemeQuery.addEventListener) {
        _systemSchemeQuery.addEventListener('change', _onSystemSchemeChange);
    } else if (_systemSchemeQuery.addListener) {
        _systemSchemeQuery.addListener(_onSystemSchemeChange);
    }
}

/**
 * Dinamikusan kiszámítja egy színtéma 3 reprezentatív színmintáját (dot) 
 * az aktuális témamód (dark/light) és az egyedi felülírások alapján.
 * @param {string} themeKey - A téma azonosítója.
 * @returns {Array<string>} 3 CSS színkód tömbje.
 */
function getThemeSampleColors(themeKey) {
    const mode = getEffectiveThemeMode();
    const theme = COLOR_THEMES[themeKey];
    if (!theme) return ['#8A2432', '#00897b', '#000000'];

    const getVal = (vName) => {
        if (theme.overrides && theme.overrides[mode] && theme.overrides[mode][vName]) {
            return theme.overrides[mode][vName];
        }
        if (THEME_VARS[vName] && THEME_VARS[vName][mode]) {
            return THEME_VARS[vName][mode];
        }
        return null;
    };

    const uiActive = getVal('--color-ui-active') || '#8A2432';
    const roomColor = getVal('--color-room') || '#00897b';
    const bgBody = getVal('--bg-body') || (mode === 'dark' ? '#000000' : '#ffffff');

    return [uiActive, roomColor, bgBody];
}

/**
 * Kiválasztja és alkalmazza az aktív színpalettát (színtémát).
 * A módosítás érvénybe léptetése után újrarendereli a téma-választó felületet.
 * @param {string} key - A kiválasztott színtéma azonosítója.
 */
function setColorTheme(key) {
    APP_SETTINGS.activeColorTheme = key;
    applyTheme();
    renderThemeSelector();
}

/**
 * Segédfüggvény színtémák többnyelvű megnevezésének lekéréséhez.
 */
function getThemeName(key, fallbackName) {
    if (typeof t === 'function') {
        const trans = t(`themes.${key}`);
        if (trans && trans !== `themes.${key}`) return trans;
    }
    return fallbackName || key;
}

/**
 * Dinamikus színtéma-választó lista generálása a felhasználói felületen.
 * Végigiterál az elérhető színtémákon (COLOR_THEMES), és mindegyikhez 
 * létrehoz egy választható HTML elemet, megjelenítve a téma nevét 
 * és a hozzá tartozó reprezentatív színmintákat (pöttyöket).
 */
function renderThemeSelector() {
    const container = document.getElementById('color-theme-list');
    
    if (!container) return;
    container.innerHTML = '';
    
    const currentTheme = APP_SETTINGS.activeColorTheme;

    for (const [key, data] of Object.entries(COLOR_THEMES)) {
        const div = document.createElement('div');
        const isSelected = (key === currentTheme);
        div.className = 'theme-option' + (isSelected ? ' selected' : '');
        div.dataset.key = key;
        div.onclick = () => setColorTheme(key);
        
        let dotsHtml = '';
        const colors = getThemeSampleColors(key);
        
        colors.forEach(color => {
            dotsHtml += `<div class="dot" style="background: ${color}"></div>`;
        });
        
        const themeDisplayName = getThemeName(key, data.name);

        div.innerHTML = `
            <span class="theme-name">${themeDisplayName}</span>
            <div class="color-dots">${dotsHtml}</div>
        `;
        
        container.appendChild(div);
    }
}

// === TÉMASZERKESZTŐ LOGIKA & COLOR PICKER MOTOR ===

/**
 * Az aktív színválasztó (Pickr) példányok tárolója.
 * A példányok későbbi, memóriaszivárgást megelőző takarításához (destroy) szükséges.
 * @type {Array<Object>}
 */
let activePickrs = []; 

let _pickrLoadedPromise = null;
/**
 * A Pickr CSS és JS erőforrások aszinkron, igény szerinti (lazy) betöltése.
 */
function loadPickrAssets() {
    if (typeof window !== 'undefined' && window.Pickr) {
        return Promise.resolve();
    }
    if (_pickrLoadedPromise) return _pickrLoadedPromise;
    _pickrLoadedPromise = new Promise((resolve, reject) => {
        if (!document.querySelector('link[href*="pickr"]')) {
            const link = document.createElement('link');
            link.rel = 'stylesheet';
            link.href = 'https://cdn.jsdelivr.net/npm/@simonwep/pickr/dist/themes/nano.min.css';
            document.head.appendChild(link);
        }
        const script = document.createElement('script');
        script.src = 'https://cdn.jsdelivr.net/npm/@simonwep/pickr/dist/pickr.min.js';
        script.onload = () => resolve();
        script.onerror = (err) => {
            _pickrLoadedPromise = null;
            reject(err);
        };
        document.head.appendChild(script);
    });
    return _pickrLoadedPromise;
}

/**
 * Megnyitja és inicializálja a témaszerkesztő (Theme Editor) felületet.
 * Átváltja a beállítások modális ablakát szerkesztő módba, dinamikusan legenerálja 
 * az elérhető téma-változókhoz (THEME_VARS) tartozó HTML struktúrát, majd 
 * példányosítja és beállítja a Pickr színválasztó komponenseket minden egyes változóhoz.
 */
function openThemeEditor() {
    const modal = document.getElementById('settings-modal');
    const viewMain = document.getElementById('settings-view-main');
    const viewEditor = document.getElementById('settings-view-editor');
    
    // 1. Felület előkészítése és DOM manipuláció
    // Az 'editor-mode' osztály hozzáadásával a böngésző azonnal alkalmazza a szerkesztő specifikus stílusokat
    modal.classList.add('editor-mode'); 
    
    // Nézetek cseréje a modális ablakon belül (fő nézet elrejtése, szerkesztő nézet megjelenítése)
    viewMain.style.display = 'none';
    viewEditor.style.display = 'flex'; 
    
    if (!modal.classList.contains('visible')) {
        modal.classList.add('visible');
    }

    const mode = getEffectiveThemeMode();
    const themeKey = APP_SETTINGS.activeColorTheme;
    const fallbackName = (COLOR_THEMES[themeKey] || COLOR_THEMES['default']).name;
    const themeName = getThemeName(themeKey, fallbackName);
    const modeLabel = mode === 'dark' ? (typeof t === 'function' ? t('theme_editor.mode_dark') : 'Sötét') : (typeof t === 'function' ? t('theme_editor.mode_light') : 'Világos');
    const headerTitle = typeof t === 'function' ? t('theme_editor.title_format', { theme: themeName, mode: modeLabel }) : `${themeName} (${mode === 'dark' ? 'Sötét' : 'Világos'})`;

    // A fejléc (Header) HTML szerkezetének összeállítása, benne az akciógombokkal
    let html = `
        <div class="editor-header">
            <h3>${headerTitle}</h3>
            
            <div class="editor-header-actions">
                <button class="btn-header-icon primary" onclick="copyThemeCode()" title="${typeof t === 'function' ? t('theme_editor.copy_code') : 'Téma kód másolása'}">
                    <span class="material-symbols-outlined">content_copy</span>
                </button>
                <button class="btn-header-icon danger" onclick="resetThemeOverrides()" title="${typeof t === 'function' ? t('theme_editor.reset') : 'Alaphelyzet'}">
                    <span class="material-symbols-outlined">restart_alt</span>
                </button>
            </div>
        </div>
        
        <div class="editor-scroll-area">
    `;

    // A dinamikus tartalom (változók listája) HTML szerkezetének generálása
    // Végigiterál az összes definiált téma-változón, és mindegyikhez létrehoz egy sort a színválasztóval
    for (const [varName, data] of Object.entries(THEME_VARS)) {
        const cleanVarKey = varName.replace('--', '').replace(/-/g, '_');
        const labelText = typeof t === 'function' ? (t(`theme_editor.${cleanVarKey}`) || data.label || varName) : (data.label || varName);
        html += `
            <div class="editor-row" onclick="focusOnElement('${varName}')">
                <div class="editor-label">
                    <span>${labelText}</span>
                    <small>${varName}</small>
                </div>
                <div class="editor-input-group">
                    <div class="color-picker-container" id="picker-${varName.replace('--', '')}"></div>
                </div>
            </div>
        `;
    }

    // A lábléc (Footer) HTML szerkezetének hozzáadása a mentés és megszakítás gombokkal
    html += `</div> 
    
    <div class="editor-footer">
        <div class="editor-actions">
            <button class="btn-cancel" onclick="closeThemeEditor()">${typeof t === 'function' ? t('common.cancel') : 'Mégse'}</button>
            <button class="btn-save" onclick="saveThemeOverrides()">${typeof t === 'function' ? t('common.save') : 'Mentés'}</button>
        </div>
    </div>`;

    viewEditor.innerHTML = html;

    // 2. A színválasztó (Pickr) dinamikus betöltése és komponensek példányosítása
    loadPickrAssets().then(() => {
        activePickrs = []; // A tároló ürítése az új példányosítás előtt
        
        for (const [varName, data] of Object.entries(THEME_VARS)) {
            const containerId = `#picker-${varName.replace('--', '')}`;
            if (!document.querySelector(containerId)) continue;

            const currentValue = getComputedStyle(document.documentElement).getPropertyValue(varName).trim();
            
            const pickr = Pickr.create({
                el: containerId,
                theme: 'nano',
                default: currentValue,
                swatches: null,
                components: {
                    preview: true,
                    opacity: true,
                    hue: true,
                    interaction: { input: true, save: false }
                }
            });

            pickr.on('change', (color, source, instance) => {
                const rgbaColor = color.toRGBA().toString();
                document.documentElement.style.setProperty(varName, rgbaColor);
                pickr.applyColor(true); 
                _applyThemeToMapLayers();
                if (varName === '--color-highlight' && selectedFeature) {
                    drawSelectedHighlight(selectedFeature);
                }
            });
            
            pickr.on('show', () => focusOnElement(varName));
            activePickrs.push(pickr);
        }
    }).catch(err => {
        console.error('Pickr betöltése sikertelen:', err);
    });
}

/**
 * Bezárja a témaszerkesztő (Theme Editor) felületet és visszaállítja a beállítások fő nézetét.
 * Megtisztítja a memóriát az aktív színválasztó (Pickr) példányok törlésével, 
 * és kezeli a vizuális állapot visszaállítását a művelet megszakítása (Mégse) esetén.
 * @param {boolean} [saved=false] - Jelzi, hogy a bezárás sikeres mentés után történik-e. 
 * Ha hamis, a rendszer visszatölti az eredeti (mentés előtti) témát.
 */
function closeThemeEditor(saved = false) {
    const modal = document.getElementById('settings-modal');
    const viewMain = document.getElementById('settings-view-main');
    const viewEditor = document.getElementById('settings-view-editor');
    
    // 1. Erőforrások felszabadítása: Az aktív színválasztó (Pickr) példányok megsemmisítése és eltávolítása a DOM-ból.
    activePickrs.forEach(p => p.destroyAndRemove());
    activePickrs = [];

    // 2. Felületi nézetváltás logikája
    // Az 'editor-mode' osztály eltávolítása a modális ablakról az eredeti, középre igazított elrendezés visszaállításához.
    modal.classList.remove('editor-mode');
    
    // A szerkesztő nézet elrejtése és a fő beállítások nézet megjelenítése.
    viewEditor.style.display = 'none';
    viewMain.style.display = 'flex';
    
    _resetMapPadding();
    
    // Visszaállítási logika: Ha a felhasználó mentés nélkül zárt be, visszatöltjük a korábban mentett témát.
    if (!saved) {
        applyTheme(); 
        renderLevel(currentLevel, false);
    }
    
    // A kiemelési (highlight) réteg állapotának helyreállítása.
    // Ha az élő előnézet (live preview) során megváltozott a kijelölés, visszaállítjuk az eredetileg kiválasztott térképelemre.
    if (selectedFeature) {
        drawSelectedHighlight(selectedFeature);
    } else {
        drawSelectedHighlight(null);
    }
}

/**
 * Elmenti a felhasználó által a témaszerkesztőben végrehajtott színmódosításokat (felülírásokat).
 * Kiolvassa az élő előnézetben (live preview) alkalmazott CSS változók aktuális értékeit a DOM-ból, 
 * frissíti velük a globális felülírási memóriát (CUSTOM_THEME_OVERRIDES), 
 * majd perzisztensen rögzíti azokat a helyi tárolóban (localStorage).
 */
function saveThemeOverrides() {
    const mode = getEffectiveThemeMode();
    const themeKey = APP_SETTINGS.activeColorTheme;
    
    // Az adatszerkezet inicializálása az adott témához és módhoz, amennyiben még nem létezik.
    if (!CUSTOM_THEME_OVERRIDES[themeKey]) CUSTOM_THEME_OVERRIDES[themeKey] = {};
    if (!CUSTOM_THEME_OVERRIDES[themeKey][mode]) CUSTOM_THEME_OVERRIDES[themeKey][mode] = {};

    // Iteráció a definiált téma-változókon: az élő nézetben beállított, számított CSS értékek kiolvasása és mentése az objektumba.
    for (const varName of Object.keys(THEME_VARS)) {
        const val = getComputedStyle(document.documentElement).getPropertyValue(varName).trim();
        CUSTOM_THEME_OVERRIDES[themeKey][mode][varName] = val;
    }

    // A módosított felülírások JSON formátumban történő rögzítése a helyi tárolóba (localStorage).
    localStorage.setItem('custom_theme_overrides', JSON.stringify(CUSTOM_THEME_OVERRIDES));
    
    // A térkép újrarenderelése a vizuális konzisztencia biztosítása érdekében.
    renderLevel(currentLevel, false); 
    
    // A szerkesztő ablak bezárása 'saved = true' flaggel, hogy megelőzzük az értékek nemkívánatos visszaállítását.
    closeThemeEditor(true); 
}

/**
 * Vágólapra másolja az aktuális színtéma felhasználó által módosított (felülírt) értékeit.
 * Összehasonlítja a DOM-ban jelenleg érvényes CSS változókat a THEME_VARS 
 * globális alapértelmezéseivel az aktív megjelenítési mód (világos/sötét) alapján.
 * A különbségekből egy formázott JavaScript objektum-részletet generál.
 */
function copyThemeCode() {
    const mode = getEffectiveThemeMode(); // 'dark' vagy 'light'
    const fallbackThemeName = (COLOR_THEMES[APP_SETTINGS.activeColorTheme] || {}).name || "Custom";
    const themeName = getThemeName(APP_SETTINGS.activeColorTheme, fallbackThemeName);
    
    // 1. Az eltérések (felülírások) összegyűjtése a THEME_VARS alapértelmezéseihez képest
    let changes = [];
    
    for (const [varName, data] of Object.entries(THEME_VARS)) {
        // A jelenleg kiszámított és érvényben lévő CSS érték lekérése és normalizálása
        const currentVal = getComputedStyle(document.documentElement).getPropertyValue(varName).trim().toLowerCase();
        
        // Az eredeti, konfigurációban rögzített alapértelmezett érték normalizálása az összehasonlításhoz
        const defaultVal = data[mode].trim().toLowerCase();
        
        // Ha a két érték eltér, a módosítás mentésre kerül az exportálandó listába
        if (currentVal !== defaultVal) {
            // Az eredeti (formázás nélküli) érték mentése a pontos kódgenerálás érdekében
            const originalCurrentVal = getComputedStyle(document.documentElement).getPropertyValue(varName).trim();
            changes.push(`    '${varName}': '${originalCurrentVal}'`);
        }
    }

    // Ha nem történt módosítás, megszakítjuk a folyamatot
    if (changes.length === 0) {
        alert(typeof t === 'function' ? t('alerts.theme_no_changes') : "Nincs mit másolni: Minden érték megegyezik az alapértelmezettel!");
        return;
    }

    // 2. A kódblokk strukturált generálása
    let output = `// ${themeName} (${mode} mód) override-ok:\n`;
    output += `${mode}: {\n`;
    output += changes.join(',\n');
    output += `\n}`;

    // 3. Kód vágólapra másolása
    navigator.clipboard.writeText(output).then(() => {
        alert(typeof t === 'function' ? t('alerts.theme_copied') : "Téma kód (csak a változtatások) másolva! 📋");
    }).catch(err => {
        console.error(err);
        prompt("Másold ki innen:", output);
    });
}

/**
 * Visszaállítja a kiválasztott színtéma aktuális módjához (világos/sötét) 
 * tartozó alapértelmezett beállításokat, törölve minden felhasználói módosítást.
 * Megerősítés után eltávolítja a vonatkozó bejegyzéseket a memóriából és a 
 * helyi tárolóból (localStorage), majd újrarendereli a felületet.
 */
function resetThemeOverrides() {
    if (!confirm('Biztos visszaállítod az eredeti színeket ennél a témánál?')) return;
    
    const mode = getEffectiveThemeMode();
    const themeKey = APP_SETTINGS.activeColorTheme;

    // A specifikus felülírások törlése a globális objektumból és a perzisztens tárolóból
    if (CUSTOM_THEME_OVERRIDES[themeKey] && CUSTOM_THEME_OVERRIDES[themeKey][mode]) {
        delete CUSTOM_THEME_OVERRIDES[themeKey][mode];
        localStorage.setItem('custom_theme_overrides', JSON.stringify(CUSTOM_THEME_OVERRIDES));
    }
    
    // A téma vizuális visszaállítása, a térkép újrarenderelése és a szerkesztő bezárása
    applyTheme(); 
    renderLevel(currentLevel, false);
    closeThemeEditor(true); // Bezárjuk és mentettnek tekintjük (resetelt állapot)
}

/**
 * Kameramozgatás és zoom a témaszerkesztőhöz a kiválasztott stílusváltozó alapján.
 * @param {string} varName - A szerkesztett CSS változó neve.
 */
function focusOnElement(varName) {
    if (!geoJsonData || !geoJsonData.features) return;

    // 1. A szűrőfüggvény meghatározása a változónév alapján
    let filterFn = null;

    // Mosdók szűrése: figyelembe veszi a 'room' és 'amenity' címkéket is a biztonságos találatért
    if (varName.includes('toilet')) {
        filterFn = f => {
            const p = f.properties;
            return p.room === 'toilet' || p.room === 'toilets' || p.room === 'wc' || p.amenity === 'toilets';
        };
    }
    // Lépcsők szűrése: beltéri lépcsők és lépcsőházak azonosítása
    else if (varName.includes('stairs')) {
        filterFn = f => {
            const p = f.properties;
            return p.room === 'stairs' || p.indoor === 'staircase' || p.highway === 'steps';
        };
    }
    // Liftek szűrése
    else if (varName.includes('elevator')) {
        filterFn = f => {
            const p = f.properties;
            return p.room === 'elevator' || p.highway === 'elevator';
        };
    }
    // Folyosók szűrése
    else if (varName.includes('corridor')) {
        filterFn = f => f.properties.indoor === 'corridor' || f.properties.highway === 'corridor';
    }
    // Ajtók és bejáratok szűrése
    else if (varName.includes('door')) {
        filterFn = f => f.properties.door || f.properties.entrance;
    }
    // Általános szobák szűrése: kizárásos alapon működik.
    // Kiszűri a technikai helyiségeket (mosdó, lépcső, lift, folyosó),
    // és azokat az elemeket keresi, amelyeknek van nevük, vagy 'room' típusúak.
    else if (varName.includes('room')) {
        filterFn = f => {
            const p = f.properties;
            const isTech = p.room === 'toilet' || p.room === 'toilets' || p.amenity === 'toilets' ||
                            p.room === 'stairs' || p.indoor === 'staircase' ||
                            p.room === 'elevator' || p.highway === 'elevator' ||
                            p.indoor === 'corridor';
            return !isTech && (p.indoor === 'room' || p.indoor === 'classroom' || p.indoor === 'auditorium' || p.name || p.ref);
        };
    }
    // Kiemelés (Highlight) szűrése: egy tetszőleges, átlagos szobát keresünk a vizuális teszteléshez
    else if (varName.includes('highlight')) {
            filterFn = f => f.properties.indoor === 'room';
    }

    // Ha a változóhoz nem tartozik specifikus térképelem (pl. általános háttérszín esetén), kilépünk
    if (!filterFn) return;

    // 2. Célpont keresése elsődlegesen az aktuálisan látható szinten
    let target = geoJsonData.features.find(f => getLevelsFromFeature(f).includes(currentLevel) && filterFn(f));
    
    // Ha a jelenlegi szinten nem található megfelelő elem, az egész épületben keresünk
    if (!target) {
        target = geoJsonData.features.find(f => filterFn(f));
    }

    // Ha sikeresen találtunk egy megfelelő referenciapontot
    if (target) {
        // 3. Kameramozgatás: a térkép pozicionálása 
        // hogy a kiválasztott elem látható legyen, és a szerkesztőablak ne takarja ki
        smartFlyTo(target);

        // 4. A vizuális kiemelés (Highlight) logikájának kezelése
        // Kizárólag akkor rajzoljuk ki a kiemelés keretét, ha konkrétan a kiemelés színét szerkesztik.
        // Más stílusok (pl. falak vagy szobák kitöltése) szerkesztésekor a keret zavaró lehet, így azt eltávolítjuk.
        if (varName.includes('highlight')) {
            drawSelectedHighlight(target);
        } else {
            // A kiemelési réteg ürítése a színek zavartalan ellenőrzéséhez
            drawSelectedHighlight(null);
        }
    }
}

/**
 * Élő előnézet (Live Preview) biztosítása a színek módosításakor.
 * Azonnal frissíti a megadott CSS változót a dokumentum gyökerén (documentElement), 
 * és vizuálisan megjeleníti a kiválasztott szín értékét (pl. hexadecimális kódot) a felületen.
 * Megjegyzés: A komplex térképelemek (pl. szobák kitöltése, canvas/SVG elemek) 
 * azonnali újrarenderelése teljesítményi okokból (a csúszka húzásának akadása miatt) 
 * szándékosan mellőzve van, így a drasztikus változások csak mentéskor érvényesülnek.
 * @param {string} varName - A módosítandó CSS változó neve (pl. '--bg-surface').
 * @param {string} value - Az új szín értéke.
 */
function handleColorChange(varName, value) {
    document.documentElement.style.setProperty(varName, value);
    if (typeof event !== 'undefined' && event && event.target && event.target.nextElementSibling) {
        event.target.nextElementSibling.innerText = value;
    }
    _applyThemeToMapLayers();
}

/**
 * Beállítja a felület nyelvét (pl. 'hu' vagy 'en').
 * Elmenti a választást és frissíti a teljes felhasználói felületet.
 * @param {string} lang - 'hu' vagy 'en'
 */
async function setLanguageMode(lang) {
    APP_SETTINGS.language = lang;
    if (typeof i18n !== 'undefined') {
        await i18n.setLanguage(lang);
    }
    updateSettingsUI();
    if (typeof initBuildings === 'function') initBuildings();

    // Élő alsó panel frissítése in-place az új nyelvre
    if (typeof NavPanel !== 'undefined' && NavPanel.isActive()) {
        NavPanel.refreshI18n();
        if (NavPanel.phase === 'routed') NavPanel.recompute();
        return;
    }
    const sheet = document.getElementById('bottom-sheet');
    if (sheet && sheet.classList.contains('open')) {
        if (activeRouteData) {
            startNavigation(activeRouteData.end, activeRouteData.start);
        } else if (selectedFeature) {
            openSheet(selectedFeature, true, { preserveScroll: true });
        }
    }
}

/**
 * Beállítja az útvonaltervezéshez használt lift és lépcső preferenciát.
 * A módosítás elmentése után frissíti a felhasználói felületet, és 
 * a megváltozott navigációs feltételeknek (súlyoknak) megfelelően 
 * azonnal újraépíti az útvonaltervezési gráfot.
 * @param {string} mode - A kiválasztott mód (pl. 'balanced', 'stairs', 'elevator').
 */
function setElevatorMode(mode) {
    APP_SETTINGS.elevatorMode = mode;
    localStorage.setItem('pref_elevator', mode);
    
    // Csendes szinkronizáció: ha a mozgás kerekesszékes, a mosdó is az lesz
    if (mode === 'wheelchair') {
        APP_SETTINGS.toiletAccessible = true;
        localStorage.setItem('pref_toilet_acc', 'true');
    }
    
    updateSettingsUI();
    buildRoutingGraph(); 
    if (typeof NavPanel !== 'undefined' && NavPanel.isActive()) {
        NavPanel.refreshMainEntrance();
        NavPanel.recompute();
        NavPanel.renderOptionsButton();
    }
}

/**
 * Beállítja a mosdókereső algoritmus preferenciáit (pl. minden mosdó listázása, 
 * vagy csak specifikus típusok). A változtatás után szinkronizálja a felületet.
 * @param {string} mode - A kiválasztott mosdóhasználati mód.
 */
function setToiletMode(mode) {
    APP_SETTINGS.toiletMode = mode;
    updateSettingsUI();
}

function toggleToiletAccessible() {
    APP_SETTINGS.toiletAccessible = !APP_SETTINGS.toiletAccessible;
    localStorage.setItem('pref_toilet_acc', APP_SETTINGS.toiletAccessible);
    updateSettingsUI();
}

/**
 * Visszaállítja a felhasználói beállításokat (lift és mosdó preferenciák) 
 * a gyári alapértékekre. Ezt követően frissíti a felületet, újraépíti a 
 * navigációs gráfot az alapértelmezett paraméterekkel, és bezárja a modális ablakot.
 */
function resetSettings() {
    APP_SETTINGS.elevatorMode = 'balanced';
    APP_SETTINGS.toiletMode = 'all';
    APP_SETTINGS.popupsEnabled = true;
    APP_SETTINGS.autoBuildingSwitch = true;
    try {
        localStorage.removeItem('pref_popups_enabled');
        localStorage.removeItem('pref_auto_building_switch');
        localStorage.removeItem('pref_last_building');
        localStorage.removeItem('bmemap_seasonal_enabled');
    } catch (e) {}
    if (typeof applySeasonalTheme === 'function') applySeasonalTheme();
    updateSettingsUI();
    buildRoutingGraph();
    toggleSettings(); // Bezárás
}

/**
 * Váltakozva megjeleníti vagy elrejti az impresszum modális ablakát.
 * A vizuális ütközések és átfedések elkerülése érdekében biztosítja, 
 * hogy a beállítások (settings) panel bezáruljon az impresszum megnyitásakor.
 */
function toggleImpressum() {
    // Ha a settings nyitva van, csukjuk be
    document.getElementById('settings-modal').classList.remove('visible');
    
    const modal = document.getElementById('impressum-modal');
    modal.classList.toggle('visible');
    if (modal.classList.contains('visible') && typeof dismissAnnouncementPill === 'function') {
        dismissAnnouncementPill();
    }
}

// === ANNOUNCEMENT AND NEWS SYSTEM ===

let _announcements = [];
let _pillTimer = null;
let _pillStartTime = 0;
let _pillRemaining = 4000;
let _currentPillAnnouncement = null;
let _pillInteractionDismissHandlersAttached = false;

function getLocalizedText(field, lang = null) {
    if (!field) return '';
    if (typeof field === 'string') return field;
    const currentLang = lang || (typeof i18n !== 'undefined' && i18n.currentLanguage) || (typeof APP_SETTINGS !== 'undefined' && APP_SETTINGS.language) || 'hu';
    return field[currentLang] || field['hu'] || field['en'] || Object.values(field)[0] || '';
}

function getReadAnnouncementIds() {
    try {
        const stored = localStorage.getItem('bmemap_read_announcements');
        const parsed = stored ? JSON.parse(stored) : [];
        return Array.isArray(parsed) ? parsed : [];
    } catch (e) {
        return [];
    }
}

function getDismissedPopupIds() {
    try {
        const stored = localStorage.getItem('bmemap_dismissed_popups');
        const parsed = stored ? JSON.parse(stored) : [];
        return Array.isArray(parsed) ? parsed : [];
    } catch (e) {
        return [];
    }
}

function getUnreadAnnouncements() {
    const readIds = getReadAnnouncementIds();
    return _announcements.filter(item => !readIds.includes(item.id));
}

function updateAnnouncementsBadge() {
    const btn = document.getElementById('btn-right-action');
    if (!btn) return;
    if (IS_EMBED_MODE) {
        btn.classList.remove('has-unread');
        return;
    }
    const unread = getUnreadAnnouncements();
    if (unread.length > 0) {
        btn.classList.add('has-unread');
    } else {
        btn.classList.remove('has-unread');
    }
}

async function loadAnnouncements() {
    if (IS_EMBED_MODE) return;
    try {
        const res = await fetch('./data/announcements.json');
        if (!res.ok) {
            updateAnnouncementsBadge();
            updateNewsPreviewCard();
            return;
        }
        const data = await res.json();
        const now = new Date();
        _announcements = Array.isArray(data) ? data.filter(item => {
            if (!item || typeof item !== 'object' || !item.id) return false;
            if (item.validUntil) {
                const exp = new Date(item.validUntil);
                if (!isNaN(exp.getTime()) && exp <= now) return false;
            }
            return true;
        }).sort((a, b) => {
            const timeA = a.date ? (new Date(a.date).getTime() || 0) : 0;
            const timeB = b.date ? (new Date(b.date).getTime() || 0) : 0;
            return timeB - timeA;
        }) : [];

        updateAnnouncementsBadge();
        updateNewsPreviewCard();
        checkAndShowAnnouncementPill();
    } catch (err) {
        console.warn('Announcements load error:', err);
        updateAnnouncementsBadge();
        updateNewsPreviewCard();
    }
}

function checkAndShowAnnouncementPill() {
    const settingsModal = document.getElementById('settings-modal');
    const impressumModal = document.getElementById('impressum-modal');
    const customModal = document.getElementById('custom-modal');
    const bottomSheet = document.getElementById('bottom-sheet');
    const searchInput = document.getElementById('search-input');

    if (IS_EMBED_MODE || 
        APP_SETTINGS.popupsEnabled === false || 
        (settingsModal && settingsModal.classList.contains('visible')) ||
        (impressumModal && impressumModal.classList.contains('visible')) ||
        (customModal && customModal.classList.contains('visible')) ||
        (bottomSheet && bottomSheet.classList.contains('open')) ||
        (searchInput && document.activeElement === searchInput)) {
        return;
    }
    const dismissedIds = getDismissedPopupIds();
    const readIds = getReadAnnouncementIds();
    const eligible = _announcements.find(item => (item.popup === true || item.popup === 'true') && !dismissedIds.includes(item.id) && !readIds.includes(item.id));
    if (eligible) {
        showAnnouncementPill(eligible);
    }
}

function showAnnouncementPill(announcement) {
    const pill = document.getElementById('announcement-pill');
    if (!pill) return;

    _currentPillAnnouncement = announcement;

    const badgeEl = document.getElementById('announcement-pill-badge');
    const badgeText = getLocalizedText(announcement.badge);
    if (badgeText && badgeEl) {
        badgeEl.innerText = badgeText;
        badgeEl.style.display = 'inline-block';
    } else if (badgeEl) {
        badgeEl.style.display = 'none';
    }

    const textEl = document.getElementById('announcement-pill-text');
    if (textEl) {
        textEl.innerText = getLocalizedText(announcement.title);
    }

    const actionBtn = document.getElementById('announcement-pill-action-btn');
    if (actionBtn) {
        if (announcement.action && (announcement.action.type === 'map' || announcement.action.type === 'link')) {
            const btnText = announcement.action.type === 'map'
                ? (typeof t === 'function' ? t('news.action_view') : 'Megtekintés')
                : (typeof t === 'function' ? t('news.action_open') : 'Megnyitás');
            actionBtn.innerText = btnText;
            actionBtn.style.display = 'inline-block';
            actionBtn.onclick = (e) => {
                e.stopPropagation();
                dismissAnnouncementPill(true);
                handleAnnouncementAction(announcement.action);
            };
        } else {
            actionBtn.style.display = 'none';
        }
    }

    pill.classList.add('visible');

    startPillAutoDismiss(4000);
    attachPillDismissHandlers();
}

function startPillAutoDismiss(duration = 4000) {
    clearTimeout(_pillTimer);
    _pillRemaining = duration;
    _pillStartTime = Date.now();
    _pillTimer = setTimeout(() => {
        dismissAnnouncementPill();
    }, duration);
}

function attachPillDismissHandlers() {
    const pill = document.getElementById('announcement-pill');
    if (!pill) return;

    pill.onmouseenter = () => {
        if (_pillTimer) {
            clearTimeout(_pillTimer);
            _pillTimer = null;
            _pillRemaining = Math.max(500, _pillRemaining - (Date.now() - _pillStartTime));
        }
    };

    pill.onmouseleave = () => {
        const hasFocus = typeof pill.matches === 'function' ? pill.matches(':focus-within') : false;
        if (!_pillTimer && pill.classList.contains('visible') && !hasFocus) {
            startPillAutoDismiss(_pillRemaining);
        }
    };

    pill.onfocusin = () => {
        if (_pillTimer) {
            clearTimeout(_pillTimer);
            _pillTimer = null;
            _pillRemaining = Math.max(500, _pillRemaining - (Date.now() - _pillStartTime));
        }
    };

    pill.onfocusout = () => {
        const hasHover = typeof pill.matches === 'function' ? pill.matches(':hover') : false;
        if (!_pillTimer && pill.classList.contains('visible') && !hasHover) {
            startPillAutoDismiss(_pillRemaining);
        }
    };

    if (!_pillInteractionDismissHandlersAttached) {
        _pillInteractionDismissHandlersAttached = true;

        if (typeof map !== 'undefined' && map.on) {
            map.on('dragstart', handlePillInteractionDismiss);
            map.on('zoomstart', handlePillInteractionDismiss);
            map.on('movestart', handlePillInteractionDismiss);
            map.on('touchstart', handlePillInteractionDismiss);
        }

        document.addEventListener('pointerdown', handleDocInteractionForPill);

        const searchInput = document.getElementById('search-input');
        if (searchInput && typeof searchInput.addEventListener === 'function') {
            searchInput.addEventListener('focus', handlePillInteractionDismiss);
        }
    }
}

function handlePillInteractionDismiss(e) {
    if (e && (e.type === 'movestart' || e.type === 'zoomstart') && !e.originalEvent) {
        return;
    }
    dismissAnnouncementPill();
}

function handleDocInteractionForPill(e) {
    const pill = document.getElementById('announcement-pill');
    if (pill && pill.classList.contains('visible') && !pill.contains(e.target)) {
        dismissAnnouncementPill();
    }
}

function dismissAnnouncementPill(markAsRead = false) {
    clearTimeout(_pillTimer);
    _pillTimer = null;

    const pill = document.getElementById('announcement-pill');
    if (pill) {
        pill.classList.remove('visible');
    }

    if (_currentPillAnnouncement) {
        const id = _currentPillAnnouncement.id;
        try {
            const dismissed = getDismissedPopupIds();
            if (!dismissed.includes(id)) {
                dismissed.push(id);
                localStorage.setItem('bmemap_dismissed_popups', JSON.stringify(dismissed));
            }
            if (markAsRead) {
                const read = getReadAnnouncementIds();
                if (!read.includes(id)) {
                    read.push(id);
                    localStorage.setItem('bmemap_read_announcements', JSON.stringify(read));
                    updateAnnouncementsBadge();
                }
            }
        } catch (e) {}
        _currentPillAnnouncement = null;
    }
}

function updateNewsPreviewCard() {
    const section = document.getElementById('news-preview-section');
    if (!section) return;

    if (_announcements.length === 0) {
        section.style.display = 'none';
        return;
    }

    const latest = _announcements[0];
    section.style.display = 'block';

    const badgeEl = document.getElementById('news-preview-badge');
    const badgeText = getLocalizedText(latest.badge);
    if (badgeText && badgeEl) {
        badgeEl.innerText = badgeText;
        badgeEl.style.display = 'inline-block';
    } else if (badgeEl) {
        badgeEl.style.display = 'none';
    }

    const titleEl = document.getElementById('news-preview-title');
    if (titleEl) {
        titleEl.innerText = getLocalizedText(latest.title);
    }

    const descEl = document.getElementById('news-preview-desc');
    if (descEl) {
        descEl.innerText = getLocalizedText(latest.description);
    }
}

function openNewsArchive() {
    const viewMain = document.getElementById('settings-view-main');
    const viewNews = document.getElementById('settings-view-news');
    if (viewMain) viewMain.style.display = 'none';
    if (viewNews) viewNews.style.display = 'flex';

    dismissAnnouncementPill();
    renderNewsArchive();
    const container = document.getElementById('news-archive-content');
    if (container) container.scrollTop = 0;
    markAllAnnouncementsAsRead();

    const backBtn = (viewNews && typeof viewNews.querySelector === 'function')
        ? viewNews.querySelector('.btn-close-settings')
        : (typeof document !== 'undefined' && typeof document.querySelector === 'function' ? document.querySelector('#settings-view-news .btn-close-settings') : null);
    if (backBtn && typeof backBtn.focus === 'function') {
        backBtn.focus();
    }
}

function closeNewsArchive() {
    const viewMain = document.getElementById('settings-view-main');
    const viewNews = document.getElementById('settings-view-news');
    if (viewNews) viewNews.style.display = 'none';
    if (viewMain) viewMain.style.display = 'flex';

    const previewCard = (typeof document !== 'undefined' && typeof document.querySelector === 'function')
        ? document.querySelector('.news-preview-card')
        : null;
    if (previewCard && typeof previewCard.focus === 'function') {
        previewCard.focus();
    }
}

function renderNewsArchive() {
    const container = document.getElementById('news-archive-content');
    if (!container) return;

    container.innerHTML = '';

    if (_announcements.length === 0) {
        const emptyDiv = document.createElement('div');
        emptyDiv.className = 'news-empty-state';
        emptyDiv.innerText = typeof t === 'function' ? t('news.no_news') : 'Jelenleg nincsenek új hírek.';
        container.appendChild(emptyDiv);
        return;
    }

    _announcements.forEach(item => {
        const card = document.createElement('div');
        card.className = 'news-item-card';

        const header = document.createElement('div');
        header.className = 'news-item-header';

        const dateSpan = document.createElement('span');
        dateSpan.className = 'news-item-date';
        dateSpan.innerText = item.date || '';
        header.appendChild(dateSpan);

        const badgeText = getLocalizedText(item.badge);
        if (badgeText) {
            const badgeSpan = document.createElement('span');
            badgeSpan.className = 'news-badge';
            badgeSpan.innerText = badgeText;
            header.appendChild(badgeSpan);
        }
        card.appendChild(header);

        const title = document.createElement('h4');
        title.className = 'news-item-title';
        title.innerText = getLocalizedText(item.title);
        card.appendChild(title);

        const desc = document.createElement('p');
        desc.className = 'news-item-desc';
        desc.innerText = getLocalizedText(item.description);
        card.appendChild(desc);

        if (item.action && (item.action.type === 'map' || item.action.type === 'link')) {
            const actionContainer = document.createElement('div');
            actionContainer.className = 'news-item-action';

            const btn = document.createElement('button');
            btn.className = 'news-action-btn';

            const actionTitle = getLocalizedText(item.title);
            const btnText = item.action.type === 'map'
                ? (typeof t === 'function' ? t('news.action_view') : 'Megtekintés')
                : (typeof t === 'function' ? t('news.action_open') : 'Megnyitás');
            btn.setAttribute('aria-label', actionTitle ? `${btnText}: ${actionTitle}` : btnText);

            const icon = document.createElement('span');
            icon.className = 'material-symbols-outlined';
            if (item.action.type === 'map') {
                icon.innerText = 'explore';
                btn.appendChild(icon);
                const txt = document.createElement('span');
                txt.innerText = btnText;
                btn.appendChild(txt);
            } else {
                icon.innerText = 'open_in_new';
                btn.appendChild(icon);
                const txt = document.createElement('span');
                txt.innerText = btnText;
                btn.appendChild(txt);
            }

            btn.onclick = () => {
                handleAnnouncementAction(item.action);
            };

            actionContainer.appendChild(btn);
            card.appendChild(actionContainer);
        }

        container.appendChild(card);
    });
}

function markAllAnnouncementsAsRead() {
    try {
        const readIds = getReadAnnouncementIds();
        let changed = false;
        _announcements.forEach(a => {
            if (!readIds.includes(a.id)) {
                readIds.push(a.id);
                changed = true;
            }
        });
        if (changed) {
            localStorage.setItem('bmemap_read_announcements', JSON.stringify(readIds));
        }
        updateAnnouncementsBadge();
    } catch (e) {}
}

function setPopupsMode(enabled) {
    APP_SETTINGS.popupsEnabled = Boolean(enabled);
    try {
        localStorage.setItem('pref_popups_enabled', APP_SETTINGS.popupsEnabled ? 'true' : 'false');
    } catch (e) {}

    if (!APP_SETTINGS.popupsEnabled) {
        dismissAnnouncementPill();
    } else {
        checkAndShowAnnouncementPill();
    }
}

function handleAnnouncementAction(action) {
    if (!action) return;
    if (action.type === 'map') {
        const { building, level } = action;
        if (building) {
            const bKey = String(building).toUpperCase();
            if (typeof BUILDINGS !== 'undefined' && !BUILDINGS[bKey]) {
                console.warn('Unknown building in announcement:', building);
                return;
            }

            const targetLvl = level !== undefined && level !== null ? String(level) : null;

            const settingsModal = document.getElementById('settings-modal');
            if (settingsModal && settingsModal.classList.contains('visible')) {
                toggleSettings();
            }
            if (typeof closeSheet === 'function') {
                closeSheet();
            }

            if (currentBuildingKey === bKey) {
                if (targetLvl !== null && (!availableLevels || availableLevels.includes(targetLvl))) {
                    switchLevel(targetLvl);
                }
                if (typeof alignMapToBuildingCenter === 'function') {
                    alignMapToBuildingCenter();
                }
            } else {
                pendingTargetLevel = targetLvl;
                changeBuilding(bKey);
            }
        }
    } else if (action.type === 'link' && action.url) {
        if (/^https?:\/\//i.test(action.url)) {
            window.open(action.url, '_blank', 'noopener,noreferrer');
        } else {
            console.warn('Blocked non-http external link action:', action.url);
        }
    }
}

function updateAnnouncementsOnLanguageChange() {
    updateNewsPreviewCard();
    const viewNews = document.getElementById('settings-view-news');
    if (viewNews && viewNews.style.display !== 'none') {
        renderNewsArchive();
    }
    if (_currentPillAnnouncement) {
        const textEl = document.getElementById('announcement-pill-text');
        if (textEl) textEl.innerText = getLocalizedText(_currentPillAnnouncement.title);
        const badgeEl = document.getElementById('announcement-pill-badge');
        const badgeText = getLocalizedText(_currentPillAnnouncement.badge);
        if (badgeEl) {
            if (badgeText) {
                badgeEl.innerText = badgeText;
                badgeEl.style.display = 'inline-block';
            } else {
                badgeEl.style.display = 'none';
            }
        }
        const actionBtn = document.getElementById('announcement-pill-action-btn');
        if (actionBtn && _currentPillAnnouncement.action) {
            actionBtn.innerText = _currentPillAnnouncement.action.type === 'map'
                ? (typeof t === 'function' ? t('news.action_view') : 'Megtekintés')
                : (typeof t === 'function' ? t('news.action_open') : 'Megnyitás');
        }
    }
}

if (typeof window !== 'undefined') {
    window.addEventListener('online', () => {
        if (!IS_EMBED_MODE && _announcements.length === 0) {
            loadAnnouncements();
        }
    });
}


/**
 * Beállítja a GPS-alapú automatikus épületfelismerés módját.
 */
function setAutoBuildingSwitchMode(enabled) {
    APP_SETTINGS.autoBuildingSwitch = Boolean(enabled);
    try {
        localStorage.setItem('pref_auto_building_switch', APP_SETTINGS.autoBuildingSwitch ? 'true' : 'false');
    } catch (e) {}
    if (!APP_SETTINGS.autoBuildingSwitch) {
        dismissBuildingSuggestionPill();
    }
    updateSettingsUI();
}

const AUTO_SWITCH_CONFIG = {
    MAX_DIST_METERS: 300,
    MAX_ACCURACY_METERS: 150,
    SILENT_SWITCH_WINDOW_MS: 2000,
    PILL_AUTO_DISMISS_MS: 8000
};

let _userInteractedSinceBoot = false;
let _autoSwitchInteractionTracked = false;
let _currentSuggestedBuildingKey = null;
let _buildingSuggestPillTimer = null;

function markUserInteractedForAutoSwitch() {
    _userInteractedSinceBoot = true;
}

function _initAutoSwitchInteractionTracker() {
    if (_autoSwitchInteractionTracked || typeof document === 'undefined') return;
    _autoSwitchInteractionTracked = true;

    const onInteract = () => {
        _userInteractedSinceBoot = true;
    };

    ['pointerdown', 'touchstart', 'wheel', 'keydown'].forEach(evt => {
        document.addEventListener(evt, onInteract, { once: true, capture: true, passive: true });
    });

    const searchInput = document.getElementById('search-input');
    if (searchInput) {
        searchInput.addEventListener('focus', onInteract, { once: true });
    }
}

function showBuildingSuggestionPill(buildingKey) {
    if (typeof document === 'undefined' || !buildingKey || !BUILDINGS[buildingKey]) return;
    const pill = document.getElementById('building-suggest-pill');
    const textEl = document.getElementById('building-suggest-pill-text');
    const actionBtn = document.getElementById('building-suggest-pill-action-btn');
    if (!pill || !textEl || !actionBtn) return;

    _currentSuggestedBuildingKey = buildingKey;

    const buildingName = getBuildingName(buildingKey);
    textEl.innerText = typeof t === 'function'
        ? t('building_suggest.nearby', { building: buildingName })
        : `A(z) ${buildingName} közelében vagy`;

    actionBtn.innerText = typeof t === 'function' ? t('building_suggest.switch') : 'Váltás';
    actionBtn.onclick = () => {
        const target = _currentSuggestedBuildingKey;
        dismissBuildingSuggestionPill();
        if (target && target !== currentBuildingKey) {
            changeBuilding(target);
        }
    };

    const announcementPill = document.getElementById('announcement-pill');
    const isAnnouncementVisible = Boolean(announcementPill && announcementPill.classList.contains('visible'));
    pill.classList.toggle('stacked-above-announcement', isAnnouncementVisible);
    pill.classList.add('visible');

    if (_buildingSuggestPillTimer) clearTimeout(_buildingSuggestPillTimer);
    _buildingSuggestPillTimer = setTimeout(() => {
        dismissBuildingSuggestionPill();
    }, AUTO_SWITCH_CONFIG.PILL_AUTO_DISMISS_MS);
}

function dismissBuildingSuggestionPill() {
    if (_buildingSuggestPillTimer) {
        clearTimeout(_buildingSuggestPillTimer);
        _buildingSuggestPillTimer = null;
    }
    _currentSuggestedBuildingKey = null;
    if (typeof document === 'undefined') return;
    const pill = document.getElementById('building-suggest-pill');
    if (pill) {
        pill.classList.remove('visible');
        pill.classList.remove('stacked-above-announcement');
    }
}

function updateBuildingSuggestPillOnLanguageChange() {
    if (!_currentSuggestedBuildingKey || typeof document === 'undefined') return;
    const pill = document.getElementById('building-suggest-pill');
    if (!pill || !pill.classList.contains('visible')) return;

    const textEl = document.getElementById('building-suggest-pill-text');
    const actionBtn = document.getElementById('building-suggest-pill-action-btn');
    const buildingName = getBuildingName(_currentSuggestedBuildingKey);
    if (textEl) {
        textEl.innerText = typeof t === 'function'
            ? t('building_suggest.nearby', { building: buildingName })
            : `A(z) ${buildingName} közelében vagy`;
    }
    if (actionBtn) {
        actionBtn.innerText = typeof t === 'function' ? t('building_suggest.switch') : 'Váltás';
    }
}

function isMobileDevice() {
    return typeof navigator !== 'undefined' &&
        /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent);
}

/**
 * Kiszámítja a megadott koordinátákhoz legközelebbi konfigurált épületet és a távolságát méterben.
 */
function findClosestBuildingToCoords(userLat, userLon) {
    const userPoint = turf.point([userLon, userLat]);
    let closestKey = null;
    let minDist = Infinity;

    for (const [key, data] of Object.entries(BUILDINGS)) {
        const bPoint = turf.point([data.center[1], data.center[0]]);
        const dist = turf.distance(userPoint, bPoint, { units: 'kilometers' }) * 1000;

        if (dist < minDist) {
            minDist = dist;
            closestKey = key;
        }
    }
    return { closestKey, minDist };
}

/**
 * Felhasználó által explicit indított helymeghatározás az épületválasztóból.
 * Kér engedélyt a böngészőtől, ha még nincs megadva, majd átvált a legközelebbi épületre.
 */
function locateAndSwitchToNearestBuilding() {
    if (typeof navigator === 'undefined' || !("geolocation" in navigator)) {
        showToast(typeof t === 'function' ? t('toasts.location_unavailable') : 'A helymeghatározás nem elérhető vagy nincs engedélyezve.');
        return;
    }

    showToast(typeof t === 'function' ? t('toasts.locating_building') : 'Helymeghatározás...');

    navigator.geolocation.getCurrentPosition((position) => {
        const accuracy = position.coords && typeof position.coords.accuracy === 'number'
            ? position.coords.accuracy
            : Infinity;
        if (accuracy > 500) {
            showToast(typeof t === 'function' ? t('toasts.location_inaccurate') : 'Gyenge GPS-jel');
            return;
        }

        const { closestKey, minDist } = findClosestBuildingToCoords(
            position.coords.latitude,
            position.coords.longitude
        );

        if (!closestKey || minDist > 1000) {
            showToast(typeof t === 'function' ? t('toasts.too_far_from_campus') : 'Túl messze a kampusztól');
            return;
        }

        if (closestKey === currentBuildingKey) {
            showToast(typeof t === 'function'
                ? t('toasts.already_nearest_building', { building: getBuildingName(closestKey) })
                : `Már itt vagy: ${getBuildingName(closestKey)}`);
            return;
        }

        showToast(typeof t === 'function'
            ? t('toasts.building_detected', { building: getBuildingName(closestKey) })
            : `${getBuildingName(closestKey)} észlelve`);
        changeBuilding(closestKey);
    }, (error) => {
        console.warn("GPS hiba vagy elutasítva:", error && error.message);
        showToast(typeof t === 'function' ? t('toasts.location_unavailable') : 'Helymeghatározás sikertelen');
    }, {
        enableHighAccuracy: true,
        timeout: 8000,
        maximumAge: 60000
    });
}

/**
 * GPS alapú, nem zavaró automatikus épületválasztó funkció (kizárólag mobil eszközökre).
 * - Csak akkor fut, ha a felhasználó már engedélyezte a helymeghatározást (granted),
 *   így induláskor nem dob váratlan engedélykérő popupot.
 * - Nem írja felül a betöltést, ha az URL-ben share, building vagy b paraméter szerepel.
 * - Ha a GPS gyorsan (<= 2 mp) és pontosan (<= 150 m) megérkezik, és a felhasználó még
 *   semmihez nem nyúlt, csendben átvált a legközelebbi épületre (<= 300 m).
 * - Ha a felhasználó már elkezdett valamit csinálni vagy a GPS későn érkezik, nem vált
 *   automatikusan, hanem egy nem blokkoló lebegő javaslat-pill-t jelenít meg.
 */
function detectClosestBuilding() {
    // 1. Környezet vizsgálata: A funkció csak mobil eszközökön fut le.
    if (!isMobileDevice()) return;

    // 2. Beállítás ellenőrzése
    if (typeof APP_SETTINGS !== 'undefined' && APP_SETTINGS.autoBuildingSwitch === false) return;

    // 3. Deep Link / explicit épület prioritás: share, building vagy b URL paraméter esetén nem írjuk felül.
    const params = new URLSearchParams(window.location.search);
    if (params.get('share') || params.get('building') || params.get('b')) return;

    if (!("geolocation" in navigator)) return;

    _initAutoSwitchInteractionTracker();
    const requestStartedAt = Date.now();

    const runGeolocationCheck = () => {
        navigator.geolocation.getCurrentPosition((position) => {
            if (typeof APP_SETTINGS !== 'undefined' && APP_SETTINGS.autoBuildingSwitch === false) return;

            const accuracy = position.coords && typeof position.coords.accuracy === 'number'
                ? position.coords.accuracy
                : Infinity;
            if (accuracy > AUTO_SWITCH_CONFIG.MAX_ACCURACY_METERS) return;

            const { closestKey, minDist } = findClosestBuildingToCoords(
                position.coords.latitude,
                position.coords.longitude
            );

            if (!closestKey || closestKey === currentBuildingKey || minDist > AUTO_SWITCH_CONFIG.MAX_DIST_METERS) {
                return;
            }

            // Aktív navigáció közben ne zavarjuk a felhasználót
            const isNavActive = Boolean(
                (typeof activeRouteData !== 'undefined' && activeRouteData) ||
                (typeof NavPanel !== 'undefined' && typeof NavPanel.isActive === 'function' && NavPanel.isActive())
            );
            if (isNavActive) return;

            const elapsed = Date.now() - requestStartedAt;
            const hasSelection = Boolean(typeof selectedFeature !== 'undefined' && selectedFeature);
            const canSilentSwitch = (
                elapsed <= AUTO_SWITCH_CONFIG.SILENT_SWITCH_WINDOW_MS &&
                !_userInteractedSinceBoot &&
                !hasSelection
            );

            if (canSilentSwitch) {
                showToast(typeof t === 'function' ? t('toasts.building_detected', { building: getBuildingName(closestKey) }) : `${getBuildingName(closestKey)} észlelve`);
                changeBuilding(closestKey);
            } else {
                showBuildingSuggestionPill(closestKey);
            }
        }, (error) => {
            console.warn("GPS hiba vagy elutasítva:", error.message);
        }, {
            enableHighAccuracy: true,
            timeout: 5000,
            maximumAge: 60000
        });
    };

    // 4. Engedély-ellenőrzés: csak akkor kérjük le a GPS-t induláskor, ha a felhasználó már engedélyezte (granted).
    if (navigator.permissions && typeof navigator.permissions.query === 'function') {
        navigator.permissions.query({ name: 'geolocation' }).then((result) => {
            if (result && result.state === 'granted') {
                runGeolocationCheck();
            }
        }).catch(() => {
            // Ha a permissions API nem támogatott, ne dobjunk váratlan engedélykérő popupot induláskor.
        });
    }
}

/**
 * Segédfüggvény az épületnév többnyelvű lekéréséhez
 * @param {string} key - 'K', 'Q', 'I', 'E', 'R', 'KT', stb.
 */
function getBuildingName(key) {
    if (key === 'KT') {
        if (typeof t === 'function') {
            const trans = t('types.library');
            if (trans && trans !== 'types.library') return trans;
        }
        return "Könyvtár";
    }
    if (typeof t === 'function') {
        const trans = t('common.building_name', { name: key });
        if (trans && trans !== 'common.building_name') return trans;
    }
    return (BUILDINGS[key] && BUILDINGS[key].name) ? BUILDINGS[key].name : `${key} Épület`;
}

/**
 * Inicializálja az épületválasztó menüt a felhasználói felületen.
 * Végigiterál a konfigurált épületeken (BUILDINGS), és legenerálja 
 * a kiválasztásukhoz szükséges HTML elemeket a legördülő listában.
 */
function initBuildings() {
    const optionsDiv = document.getElementById('building-options');
    if (!optionsDiv) return;
    optionsDiv.innerHTML = "";

    // 0. BME Kampusz átnézet opció a lista élén
    const isOverview = typeof map !== 'undefined' && map.getZoom && map.getZoom() < CAMPUS_OVERVIEW_ZOOM;
    const campusDiv = document.createElement('div');
    campusDiv.dataset.key = 'CAMPUS';
    campusDiv.className = 'option' + (isOverview ? ' selected' : '');
    campusDiv.innerHTML = `<span class="material-symbols-outlined">map</span> ${typeof t === 'function' ? (t('common.campus_overview') || 'BME Kampusz') : 'BME Kampusz'}`;
    campusDiv.onclick = () => {
        zoomToCampusOverview();
        toggleBuildingMenu();
    };
    optionsDiv.appendChild(campusDiv);

    // 0b. Legközelebbi épület (GPS) opció — csak mobilon, kontextuális engedélykérés kéretlen popup nélkül
    if (isMobileDevice() && ("geolocation" in navigator) && (typeof IS_EMBED_MODE === 'undefined' || !IS_EMBED_MODE)) {
        const nearestDiv = document.createElement('div');
        nearestDiv.dataset.key = 'NEAREST';
        nearestDiv.className = 'option option-nearest';
        nearestDiv.innerHTML = `<span class="material-symbols-outlined">my_location</span> ${typeof t === 'function' ? (t('common.nearest_building') || 'Legközelebbi épület') : 'Legközelebbi épület'}`;
        nearestDiv.onclick = () => {
            toggleBuildingMenu();
            locateAndSwitchToNearestBuilding();
        };
        optionsDiv.appendChild(nearestDiv);
    }
    
    for (const [key, data] of Object.entries(BUILDINGS)) {
        const div = document.createElement('div');
        div.dataset.key = key;
        const bName = getBuildingName(key);
        
        // Az aktuálisan kiválasztott épület vizuális kiemelése
        div.className = 'option' + (!isOverview && key === currentBuildingKey ? ' selected' : '');
        div.innerHTML = `<span class="material-symbols-outlined">apartment</span> ${bName}`;
        
        // Kattintás eseménykezelő az épületváltáshoz és a menü bezárásához
        div.onclick = () => {
            changeBuilding(key);
            toggleBuildingMenu();
        };
        
        optionsDiv.appendChild(div);
    }
    
    // A fejlécben és menüben lévő kijelölések szinkronizálása
    updateBuildingSelectorUI();
}

/**
 * Globális eseményfigyelő a kattintásokra.
 * Bezárja az épületválasztó menüt, ha a felhasználó a menün kívülre kattint.
 */
document.addEventListener('click', function(event) {
    const select = document.querySelector('.custom-select');
    
    // Ha a kattintás nem a választó elemen belül történt, elrejtjük a menüt
    if (!select.contains(event.target)) {
        document.getElementById('building-options').classList.remove('show');
    }
});

/**
 * Megjeleníti vagy elrejti az épületválasztó legördülő menüt 
 * a 'show' CSS osztály hozzáadásával vagy eltávolításával.
 */
function toggleBuildingMenu() {
    document.getElementById('building-options').classList.toggle('show');
}

/**
 * Jelző az automatikus épületváltáshoz: megőrzi a felhasználó aktuális kameranézetét
 */
let _preserveCameraNextLoad = false;
let _preserveCameraOnBuildingChange = false;
let _preserveActiveRouteOnBuildingSwitch = false;
let pendingTargetLevel = null;
if (typeof window !== 'undefined') {
    window._preserveCameraNextLoad = false;
    window._preserveCameraOnBuildingChange = false;
}

/**
 * Átvált egy másik épület nézetére.
 * Megtisztítja a térképet a korábbi adatoktól, rétegektől és állapotoktól,
 * majd elindítja az új épület adatainak betöltését és a nézet beállítását.
 * @param {string} key - Az újonnan kiválasztott épület egyedi azonosítója.
 * @param {string|null} [autoSearchTerm=null] - Opcionális keresési kifejezés, amely a betöltés után automatikusan lefut.
 * @param {string|null} [targetId=null] - Opcionális célterem azonosító (feature ID), amely azonnal fókuszba kerül betöltés után.
 * @param {boolean} [preserveCamera=false] - Ha true, nem ugrik az épület közepére (pl. finom benagyításkor).
 * @param {boolean} [autoStartNav=false] - Ha true, az épület betöltése után automatikusan elindul a navigáció a célteremhez.
 */
function changeBuilding(key, autoSearchTerm = null, targetId = null, preserveCamera = false, autoStartNav = false) {
    if (!key) return;
    key = String(key).trim().toUpperCase();
    if (!BUILDINGS[key]) return;

    markUserInteractedForAutoSwitch();
    if (_currentSuggestedBuildingKey && _currentSuggestedBuildingKey === key) {
        dismissBuildingSuggestionPill();
    }

    pendingAutoStartNav = autoStartNav;
    _isCampusTransitionActive = true;
    _isBuildingSwitching = true;

    _preserveCameraNextLoad = preserveCamera;
    _preserveCameraOnBuildingChange = preserveCamera;
    if (typeof window !== 'undefined') {
        window._preserveCameraNextLoad = preserveCamera;
        window._preserveCameraOnBuildingChange = preserveCamera;
    }
    
    const settingsModal = document.getElementById('settings-modal');
    if (settingsModal) {
        if (settingsModal.classList.contains('editor-mode')) {
            closeThemeEditor(false);
        }
        const viewNews = document.getElementById('settings-view-news');
        const viewMain = document.getElementById('settings-view-main');
        if (viewNews && viewNews.style.display !== 'none') {
            viewNews.style.display = 'none';
            if (viewMain) viewMain.style.display = 'flex';
        }
        settingsModal.classList.remove('visible');
    }
    const isPickMode = Boolean(typeof NavPanel !== 'undefined' && typeof NavPanel.isPickingOnMap === 'function' && NavPanel.isPickingOnMap());
    const keepNavSheet = Boolean((autoStartNav && typeof NavPanel !== 'undefined' && NavPanel._buildingSwitchInProgress) || _preserveActiveRouteOnBuildingSwitch || isPickMode);
    if (typeof closeSheet === 'function' && !keepNavSheet) closeSheet();
    _resetMapPadding(preserveCamera);

    // Rejtsük el a korábbi szintválasztót, hogy ne villanjon be az új épület betöltése előtt
    const existingLevelCtrl = document.querySelector('.level-control');
    if (existingLevelCtrl) existingLevelCtrl.classList.add('hidden');

    currentBuildingKey = key;
    currentBuilding = BUILDINGS[key];
    if (typeof IS_EMBED_MODE === 'undefined' || !IS_EMBED_MODE) {
        try {
            localStorage.setItem('pref_last_building', key);
        } catch (e) {}
    }
    currentLevel = (pendingTargetLevel !== null) ? pendingTargetLevel : getDefaultLevelForBuilding(key);

    // Fejléc név és ikon azonnali frissítése a kiválasztott épületre
    const currentNameEl = document.getElementById('current-building-name');
    const triggerIconEl = document.querySelector('.select-trigger .icon');
    if (currentNameEl) {
        currentNameEl.innerText = getBuildingName(key);
        if (triggerIconEl) triggerIconEl.innerText = 'apartment';
    }
    const optionsDiv = document.getElementById('building-options');
    if (optionsDiv) {
        optionsDiv.querySelectorAll('.option').forEach(opt => {
            opt.classList.toggle('selected', opt.dataset.key === key);
        });
    }
    
    if (autoSearchTerm) pendingSearchTerm = autoSearchTerm;
    if (targetId) pendingTargetId = targetId;

    geoJsonData = null;
    
    if (_mapLayersInitialized) {
        const empty = { type: 'FeatureCollection', features: [] };
        if (map.getSource('indoor-geojson')) map.getSource('indoor-geojson').setData(empty);
        if (!_preserveActiveRouteOnBuildingSwitch) {
            if (map.getSource('route-geojson')) map.getSource('route-geojson').setData(empty);
            if (map.getSource('highlight-geojson')) map.getSource('highlight-geojson').setData(empty);
        }
        if (map.getSource('labels-geojson')) map.getSource('labels-geojson').setData(empty);
    }

    if (!_preserveActiveRouteOnBuildingSwitch) {
        _clearRouteMarkers();
        _clearArrowMarkers();
    }
    _clearPoiMarkers();
    _clearFavoriteMarkers();
    _clearRoomIconMarkers();
    _clearRoomLabelMarkers();
    
    activePoiCategory = null;
    if (typeof NavPanel !== 'undefined' && NavPanel.isActive() && !NavPanel._buildingSwitchInProgress && !_preserveActiveRouteOnBuildingSwitch && !isPickMode) {
        NavPanel.close({ restore: false });
    }

    document.getElementById('search-input').value = "";
    updateRightButtonState();
    
    initBuildings(); 
    updateCampusLabelsFilter();
    loadOsmData(); 
}

/**
 * Megjelenít egy egyedi modális (felugró) ablakot a megadott címmel és szöveggel,
 * valamint beállítja a megerősítő gomb eseménykezelőjét.
 * A DOM elem klónozásával biztosítja a korábban csatolt eseménykezelők eltávolítását,
 * megelőzve a többszörös futást.
 * @param {string} title - A modális ablak címe.
 * @param {string} text - A modális ablakban megjelenő szöveges tartalom.
 * @param {Function} confirmCallback - A megerősítő gomb megnyomásakor lefutó visszahívási függvény.
 */
function showModal(title, text, confirmCallback) {
    document.getElementById('modal-title').innerText = title;
    document.getElementById('modal-text').innerText = text;
    
    // A megerősítő gomb referenciájának lekérése
    const confirmBtn = document.getElementById('modal-confirm');
    
    // A gomb klónozása a rajta lévő event listenerek törlése céljából
    const newBtn = confirmBtn.cloneNode(true);
    confirmBtn.parentNode.replaceChild(newBtn, confirmBtn);
    
    // Az új kattintási esemény hozzárendelése: bezárja az ablakot, majd lefuttatja a callbacket
    newBtn.onclick = () => { closeModal(); confirmCallback(); };
    
    // A modális ablak megjelenítése a megfelelő CSS osztály hozzáadásával
    document.getElementById('custom-modal').classList.add('visible');
}

/**
 * Bezárja (elrejti) az egyedi modális ablakot a láthatóságot szabályozó CSS osztály eltávolításával.
 */
function closeModal() { 
    document.getElementById('custom-modal').classList.remove('visible'); 
}

/**
 * Egyedi azonosító kulcsot (stringet) generál a megadott koordináták és a szint alapján.
 * A szélességi és hosszúsági fokokat a globális PRECISION változó alapján kerekíti
 * az inkonzisztens lebegőpontos számítások elkerülése végett.
 * @param {number|string} lat - A földrajzi szélesség (latitude).
 * @param {number|string} lon - A földrajzi hosszúság (longitude).
 * @param {string|number} level - A szint azonosítója.
 * @returns {string} A formázott azonosító kulcs (pl. "47.47,19.05,1").
 */
function toKey(lat, lon, level) { 
    return `${parseFloat(lat).toFixed(PRECISION)},${parseFloat(lon).toFixed(PRECISION)},${level}`; 
}

/**
 * Névterezett csomópont-kulcs generálása épületközi / kültéri gráfhoz.
 * Formátum: "BUILDING:lat,lon,level" (kültéren: "OUTDOOR:lat,lon,0").
 */
function toScopedKey(buildingKey, lat, lon, level) {
    const b = String(buildingKey || 'OUTDOOR').toUpperCase();
    return `${b}:${parseFloat(lat).toFixed(PRECISION)},${parseFloat(lon).toFixed(PRECISION)},${level}`;
}

/**
 * Felbont egy hagyományos ("lat,lon,level") vagy névterezett ("B:lat,lon,level") kulcsot.
 * @param {string} key
 * @returns {{ building: string|null, lat: number, lon: number, level: string }}
 */
function parseScopedKey(key) {
    const str = String(key || '');
    const colonIdx = str.indexOf(':');
    let building = null;
    let rest = str;
    if (colonIdx !== -1) {
        building = str.slice(0, colonIdx);
        rest = str.slice(colonIdx + 1);
    }
    const parts = rest.split(',');
    return {
        building,
        lat: parseFloat(parts[0]),
        lon: parseFloat(parts[1]),
        level: parts[2] !== undefined ? parts[2] : '0'
    };
}

/**
 * Kinyeri és feldolgozza egy térképelem (GeoJSON feature) szintadatait (level property).
 * Kezeli a többértékű mezőket, értelmezi a számtartományokat (pl. "0-2" vagy "-1-1"), 
 * és kiszűri az érvénytelen vagy hibás adatokat.
 * @param {Object} feature - A vizsgálandó GeoJSON térképelem.
 * @returns {string[]} Az érvényes szintek egyedi, növekvő sorrendbe rendezett tömbje.
 */
function getLevelsFromFeature(feature) {
    if (!feature || !feature.properties) return [];
    
    const p = feature.properties;

    // --- FALLBACK LOGIKA HIÁNYZÓ SZINTEKRE ---
    // Ha az OSM-ben lusta volt a szerkesztő, és nem adott meg szintet, 
    // de az elem egy POI, ajtó, vagy bejárat, alapértelmezetten a Földszintre ("0") rakjuk.
    if (!p.level) {
        const isPoi = p.amenity === 'vending_machine' || p.amenity === 'microwave' || p.amenity === 'atm' || p.amenity === 'cafe' || p.amenity === 'fast_food' || p.shop === 'kiosk' || p.room === 'toilet' || p.room === 'toilets' || p.amenity === 'toilets';
        if (p.entrance || p.door || isPoi) {
            return ["0"];
        }
        return []; // Ha nem POI és nincs szintje (pl. egy fa kint), azt hagyjuk békén
    }
    
    // A nyers szintadat sztringgé alakítása a biztonságos string műveletekhez
    const raw = p.level.toString();
    
    // A vesszőket pontosvesszőre cseréljük a formátum egységesítése érdekében, majd feldaraboljuk
    const parts = raw.replace(/,/g, ';').split(';');
    
    // Set adatszerkezet használata a duplikált szintek automatikus kiszűrésére
    let levels = new Set();
    
    parts.forEach(part => {
        // Felesleges szóközök eltávolítása a darabok elejéről és végéről
        part = part.trim();
        if (!part) return;

        // 1. TARTOMÁNY DETEKTÁLÁS (pl. "0-2" vagy "-1-1")
        // Reguláris kifejezés: opcionális mínusz jel, számok, kötőjel, majd ismét opcionális mínusz és számok
        const rangeMatch = part.match(/^(-?\d+)\s*-\s*(-?\d+)$/);

        if (rangeMatch) {
            const min = parseInt(rangeMatch[1]);
            const max = parseInt(rangeMatch[2]);
            
            // Érvényes számok ellenőrzése és maximális emeletkülönbség korlátozása (max 30)
            // Ezzel elkerülhető a hibás adatokból (pl. dátumok beírása) származó végtelen ciklus vagy hibás generálás.
            if (!isNaN(min) && !isNaN(max) && Math.abs(max - min) < 30) {
                // Iteráció a minimum és maximum érték között, beleértve a határokat is
                for (let i = Math.min(min, max); i <= Math.max(min, max); i++) {
                    levels.add(i.toString());
                }
            }
        } else {
            // 2. Egész számú szint detektálás
            const num = Number(part);
            
            // Ez a feltétel kiszűri a tört számokat (pl. "-0.5") és a nem numerikus, szöveges szemetet
            if (!isNaN(num) && Number.isInteger(num)) {
                    levels.add(num.toString());
            }
        }
    });
    
    // A Set objektum szabványos tömbbé alakítása és numerikus érték szerinti növekvő sorrendbe rendezése
    return Array.from(levels).sort((a,b) => parseFloat(a) - parseFloat(b));
}


/**
 * A térkép nézetét automatikusan a betöltött épület geometriájához igazítja.
 * 
 * Szigorúan animáció (panning/zooming) nélkül működik: azonnal a tökéletes, 
 * végleges helyre ugrik, hogy a vizuális élményt kizárólag a CSS "Blueprint"
 * fade-in effektus adja, rángatózás nélkül.
 */
function alignMapToBuildingCenter() {
    const params = new URLSearchParams(window.location.search);
    if (params.get('share')) return;

    if (!geoJsonData || !geoJsonData.features || geoJsonData.features.length === 0) return;

    try {
        _resetMapPadding();

        // Alapértelmezetten a teljes adathalmaz alkotja a kamerakeretet (K, I, Q, E, R épületekben 100%-ban ez marad):
        let targetFeatures = geoJsonData.features;

        // KIZÁRÓLAG a Könyvtár (KT) nézetben szűrjük ki a K épületből átvett teljes szintkontúrokat (indoor=level),
        // hogy ne tágítsák ki a Könyvtár fitBounds kameráját a teljes K épület 500 méteres kiterjedésére:
        if (currentBuildingKey === 'KT') {
            targetFeatures = geoJsonData.features.filter(f => {
                const p = f.properties || {};
                const isForeignLevel = (p.indoor === 'level' || p.building) && 
                    (p.isForeignLevelOutline === true || p.isLibraryExtension === true || f.id === 'way/1463760597' || f.id === 'way/1463760598');
                return !isForeignLevel;
            });
            // Ha valamiért üres lenne a lista, biztonsági tartalékként az eredetit használjuk
            if (!targetFeatures || targetFeatures.length === 0) {
                targetFeatures = geoJsonData.features;
            }
        }

        const bbox = turf.bbox({ type: 'FeatureCollection', features: targetFeatures }); 
        
        if (bbox) {
            const sheet = document.getElementById('bottom-sheet');
            let bottomPadding = 20; 
            if (sheet && sheet.classList.contains('open')) {
                bottomPadding = sheet.getBoundingClientRect().height + 20;
            }

            if (window.innerWidth < 768) {
                // --- TELEFONOS NÉZET ---
                if (currentBuildingKey === 'KT') {
                    map.fitBounds(
                        [[bbox[0], bbox[1]], [bbox[2], bbox[3]]],
                        {
                            padding: { top: 40, bottom: bottomPadding, left: 15, right: 15 },
                            maxZoom: 19.3,
                            animate: false
                        }
                    );
                } else {
                    const centerLon = (bbox[0] + bbox[2]) / 2;
                    const centerLat = (bbox[1] + bbox[3]) / 2;
                    
                    const targetZoom = (currentBuilding.zoom || 19) - 0.5;
                    
                    map.jumpTo({
                        center: [centerLon, centerLat],
                        zoom: targetZoom,
                        padding: { top: 40, bottom: bottomPadding, left: 10, right: 10 }
                    });
                }
                

            } else {
                // --- SZÁMÍTÓGÉPES NÉZET ---
                const sheetEl = document.getElementById('bottom-sheet');
                const panelOpen = sheetEl && sheetEl.classList.contains('open');
                const panelW = panelOpen ? (sheetEl.getBoundingClientRect().width || 390) : 0;
                const fitOptions = {
                    padding: { top: 50, bottom: 50, left: panelW + 50, right: 50 },
                    animate: false
                };
                if (currentBuildingKey === 'KT') {
                    fitOptions.maxZoom = 19.3;
                }
                map.fitBounds(
                    [[bbox[0], bbox[1]], [bbox[2], bbox[3]]],
                    fitOptions
                );
                
            }
        }
    } catch (e) {
        console.warn("Auto-align error:", e);
    }
}


/**
 * Meghatározza a térképelemek vizuális rétegsorrendjét (z-index) az SVG renderelés során.
 * Célja, hogy a nagyobb súlyú elemek (pl. ajtók, szobák) feljebb kerüljenek, 
 * biztosítva a megfelelő láthatóságot és kattinthatóságot az alaprajzon.
 * @param {Object} f - A vizsgálandó GeoJSON térképelem (feature).
 * @returns {number} Az elem rétegzési súlya (1-től 4-ig), ahol a magasabb érték felsőbb réteget jelent.
 */
function getFeatureWeight(f) {
    const p = f.properties;
    
    // 4. szint: Ajtók és bejáratok
    if (p.entrance || p.door) return 4;

    // 2. szint: Folyosók
    if (p.indoor === 'corridor' || p.highway === 'corridor') return 2;

    // 1. szint: Szerkezeti padló és fal
    if (p.indoor === 'level' || p.indoor === 'wall') return 1;

    // 3. szint: Szobák és területek
    if (p.indoor === 'area' || p.indoor === 'room') return 3;

    // 1. szint: Épület és épületrész körvonalak
    if (p['building:part'] || p.building) return 1;

    return 3; 
}

/**
 * Feldolgozza a GeoJSON adatokat és beállítja a térkép szintjeit és rétegeit.
 * @param {Object} geojsonData - Az épület GeoJSON adathalmaza.
 */
function processOsmData(osmData, isUpdate = false) {
    // 1. Aktuális állapot (szint/emelet) mentése a vizuális ugrálások elkerülése végett (B-010 Fix)
    const savedLevel = currentLevel;


    // Szintadatok feldolgozása
    if (osmData && osmData.type === 'FeatureCollection') {
        // Statikus, előkészített GeoJSON fájl (pl. GitHub Actions által generálva) feldolgozása
        geoJsonData = osmData;
    } else if (typeof osmtogeojson === 'function') {
        // Nyers OSM adatok konvertálása GeoJSON formátumba (ha elérhető a könyvtár)
        geoJsonData = osmtogeojson(osmData);
    }
    
    // A térképelemek mélységi (Z-Index) rendezése a getFeatureWeight függvény alapján
    if (geoJsonData && geoJsonData.features) {
        geoJsonData.features.sort((a, b) => {
            return getFeatureWeight(a) - getFeatureWeight(b);
        });
        geoJsonData.features.forEach((f, idx) => {
            f._originalId = (f.properties && f.properties.id) ? f.properties.id : f.id;
            f.id = idx;
            if (!f.properties) f.properties = {};
            f.properties._featureIndex = idx;
            if (!f.properties.osm_id && f._originalId) {
                f.properties.osm_id = f._originalId;
            }
        });
    }

    // Térképi logika és adatszerkezetek inicializálása
    processLevels(); 
    collectDoors(); 
    buildRoutingGraph(); 
    
    // 2. Az előzőleg mentett szint (emelet) állapotának biztonságos visszaállítása
    if (isUpdate && availableLevels.includes(savedLevel)) {
        currentLevel = savedLevel;
    } else {
        // Ha nem háttérfrissítésről van szó, vagy a mentett szint nem elérhető az új adatokban:
        const defaultLvl = getDefaultLevelForBuilding(currentBuildingKey);
        if (pendingTargetLevel !== null && availableLevels.includes(pendingTargetLevel)) {
            currentLevel = pendingTargetLevel;
            pendingTargetLevel = null;
        } else if (!availableLevels.includes(currentLevel)) {
            currentLevel = availableLevels.includes(defaultLvl) 
                ? defaultLvl 
                : (availableLevels.includes('0') ? '0' : (availableLevels[0] || "0"));
        }
    }

    // 3. KAMERA POZICIONÁLÁSA
    // Kamera pozícionálás a renderelés előtt (ha nem preserveCamera)
    const shouldPreserveCamera = _preserveCameraNextLoad || _preserveCameraOnBuildingChange || 
        (typeof window !== 'undefined' && (window._preserveCameraNextLoad || window._preserveCameraOnBuildingChange));

    if (!isUpdate && !shouldPreserveCamera) {
        alignMapToBuildingCenter();
    }
    _preserveCameraNextLoad = false;
    _preserveCameraOnBuildingChange = false;
    if (typeof window !== 'undefined') {
        window._preserveCameraNextLoad = false;
        window._preserveCameraOnBuildingChange = false;
    }

    // 4. Felhasználói felület és térkép renderelése
    renderLevel(currentLevel, !isUpdate && !shouldPreserveCamera);
    createLevelControls();
    
    // Dinamikus láthatóság (részletességi szint / LOD) frissítése az aktuális nagyításhoz
    updateDynamicVisibility();
}

/**
 * Aszinkron függvény a kiválasztott épület térképadatainak betöltésére.
 * A Service Worker Stale-While-Revalidate gyorsítótárán keresztül kéri le
 * az előkészített GeoJSON fájlt, biztosítva az azonnali és offline működést.
 */
async function loadOsmData() {
    const loader = document.getElementById('loader');
    const buildingKey = currentBuildingKey;
    const isSilentSwitch = _preserveCameraNextLoad || _preserveCameraOnBuildingChange || 
        (typeof window !== 'undefined' && (window._preserveCameraNextLoad || window._preserveCameraOnBuildingChange));

    if (!isSilentSwitch) {
        loader.style.display = 'block';
        document.getElementById('loader-status').innerText = (typeof t === 'function' ? t('common.loading') : "Betöltés...");
    }

    try {
        let data = null;
        if (_buildingJsonCache.has(buildingKey)) {
            data = _buildingJsonCache.get(buildingKey);
        } else if (_initialBuildingFetchPromise && buildingKey === _initialBuildingKey) {
            try {
                data = await _initialBuildingFetchPromise;
                if (data) _buildingJsonCache.set(buildingKey, data);
            } catch(e) {}
        }
        _initialBuildingFetchPromise = null;

        if (!data) {
            const res = await fetch(`./data/${buildingKey.toLowerCase()}_epulet.json`);
            if (!res.ok) throw new Error("Statikus fájl nem található (HTTP " + res.status + ")");
            data = await res.json();
            _buildingJsonCache.set(buildingKey, data);
        }

        processOsmData(data, false);
        loader.style.display = 'none';

        if (pendingTargetLevel !== null) {
            const targetLvl = pendingTargetLevel;
            pendingTargetLevel = null;
            if (availableLevels && availableLevels.includes(targetLvl)) {
                switchLevel(targetLvl);
            }
        }
        if (_preserveActiveRouteOnBuildingSwitch) {
            _preserveActiveRouteOnBuildingSwitch = false;
            if (typeof updateRouteVisibility === 'function') {
                updateRouteVisibility(currentLevel);
            }
        }

        // Függőben lévő épület adatlap megnyitása (indoor épület kattintás esetén)
        // Az openSheet hívás a processOsmData után történik, hogy ne ütközzön a buildingváltás lépéseivel.
        if (_pendingBuildingOpenFeature) {
            const _pbf = _pendingBuildingOpenFeature;
            _pendingBuildingOpenFeature = null;
            requestAnimationFrame(() => {
                if (typeof openSheet === 'function') openSheet(_pbf);
            });
        }

        // Függőben lévő célterem vagy keresés végrehajtása kis késleltetéssel (pl. automatikus épületváltás után)
        if (pendingTargetId || pendingSearchTerm) {
            setTimeout(() => {
                if (pendingTargetId && geoJsonData && geoJsonData.features) {
                    const target = geoJsonData.features.find(f => 
                        f._originalId === pendingTargetId || 
                        (f.properties && (f.properties.id === pendingTargetId || f.properties.osm_id === pendingTargetId)) ||
                        (typeof f.id === 'string' && f.id === pendingTargetId) ||
                        f.id === pendingTargetId || 
                        String(f.id) === String(pendingTargetId)
                    );
                    if (target) {
                        const lvls = getLevelsFromFeature(target);
                        if (lvls.length > 0 && currentLevel !== lvls[0]) switchLevel(lvls[0]);
                        const shouldStartNav = pendingAutoStartNav;
                        if (!shouldStartNav) {
                            openSheet(target, false);
                        } else {
                            selectedFeature = target;
                        }
                        const tVal = formatFeatureName(target.properties, currentBuildingKey) || pendingSearchTerm || "";
                        document.getElementById('search-input').value = tVal;
                        updateRightButtonState();
                        pendingTargetId = null;
                        pendingSearchTerm = null;
                        pendingAutoStartNav = false;
                        if (shouldStartNav) {
                            startNavigation(target);
                        }
                        return;
                    }
                }
                pendingAutoStartNav = false;
                pendingTargetId = null;
                if (pendingSearchTerm) {
                    document.getElementById('search-input').value = pendingSearchTerm;
                    handleSearch({ target: { value: pendingSearchTerm }, key: 'Enter' });
                    pendingSearchTerm = null;
                }
            }, 120);
        }

        if (pendingCustomPin) {
            const pData = pendingCustomPin;
            pendingCustomPin = null;
            setTimeout(() => {
                if (pData.lvl !== null && typeof switchLevel === 'function' && currentLevel !== pData.lvl) {
                    switchLevel(pData.lvl);
                }
                handleCoordinateSelection(pData.lon, pData.lat, { fromDeepLink: true, nearRoom: pData.near, skipFly: Boolean(pData.skipFly) });
            }, 150);
        }

        // URL paraméterek (pl. Deep Link megosztás) feldolgozása a betöltés befejezésekor
        processUrlParams();

    } catch (localError) {
        pendingAutoStartNav = false;
        console.warn("⚠️ Hiba a térképadatok betöltésekor:", localError);
        document.getElementById('loader-status').innerText = "FAILED.";
        alert(typeof t === 'function' ? t('alerts.download_error') : "Hiba a letöltéskor: A térképfájl nem érhető el.\n(Ellenőrizd az internetkapcsolatot!)");
    } finally {
        pendingTargetLevel = null;
        setTimeout(() => {
            _isCampusTransitionActive = false;
            _isBuildingSwitching = false;
            _pendingBuildingOpenFeature = null;
        }, 350);
    }
}

/**
 * Összegyűjti és eltárolja az épület összes ajtajának és bejáratának csomópontját.
 * Végigiterál a térképadatokon (GeoJSON), megkeresi az 'entrance' vagy 'door' tulajdonsággal
 * rendelkező pont (Point) geometriákat, majd generál hozzájuk egy egyedi azonosítót 
 * (koordináta és szint alapján), amelyet a globális 'doorNodes' halmazban (Set) tárol el.
 * A funkció az útvonaltervezés (routing) logikájának előkészítéséhez szükséges.
 */
function collectDoors() {
    // A korábban eltárolt ajtó-csomópontok törlése az új adatok betöltése előtt
    doorNodes.clear();
    
    geoJsonData.features.forEach(f => {
        const p = f.properties;
        
        // Kizárólag a pont típusú geometriákat vizsgáljuk, amelyek bejáratként vagy ajtóként vannak megjelölve
        if (f.geometry.type === 'Point' && (p.entrance || p.door)) {
            const levels = getLevelsFromFeature(f);
            const lat = f.geometry.coordinates[1];
            const lon = f.geometry.coordinates[0];
            
            // Fallback: Ha az elemhez nincs szint (level) adat társítva, alapértelmezésként 
            // hozzárendeljük a leggyakoribb szinteket, hogy az útvonaltervező megtalálja
            if (levels.length === 0) levels.push("0", "1", "2", "3", "-1"); 
            
            // A csomópont hozzáadása a halmazhoz minden érintett szinten
            levels.forEach(lvl => { doorNodes.add(toKey(lat, lon, lvl)); });
        }
    });
}

/**
 * Kirajzolja a helyiségek szöveges feliratait a térképre.
 * @param {string} level - Az aktuálisan megjelenített szint azonosítója.
 */
function _drawRoomIcons(level) {
    _clearRoomIconMarkers();
    if (!geoJsonData || !geoJsonData.features) return;

    geoJsonData.features.forEach(feature => {
        const levels = getLevelsFromFeature(feature);
        if (!levels.includes(level)) return;

        const p = feature.properties;
        let iconName = null;
        let bgColor = null;

        if (p.room === 'toilet' || p.room === 'toilets' || p.amenity === 'toilets') {
            iconName = "wc";
        }
        if (p.room === 'stairs' || p.indoor === 'staircase') {
            iconName = "stairs_2";
        }
        if (p.highway === 'elevator' || p.room === 'elevator') {
            iconName = "elevator";
        }

        if (p.amenity === 'vending_machine') {
            if (p.vending && p.vending.includes('coffee')) {
                iconName = "local_cafe";
                bgColor = "var(--color-coffee)";
            } else {
                iconName = "water_bottle";
                bgColor = "#0288d1";
            }
        }
        if (p.amenity === 'cafe' || p.amenity === 'fast_food' || p.amenity === 'restaurant' || p.shop === 'kiosk') {
            iconName = "fastfood";
            bgColor = "var(--color-buffet)";
        }
        if (p.amenity === 'microwave') {
            iconName = "microwave";
            bgColor = "#ff9800";
        }
        if (p.amenity === 'atm') {
            iconName = "local_atm";
            bgColor = "#4caf50";
        }

        if (iconName && !isFavorite(feature)) {
            const center = (feature.geometry.type === "Point") 
                ? [feature.geometry.coordinates[0], feature.geometry.coordinates[1]]
                : turf.centroid(feature).geometry.coordinates;

            const el = document.createElement('div');
            el.className = 'map-icon';
            if (p._featureIndex !== undefined) el.dataset.featureIndex = p._featureIndex;
            if (p.ref || p.name) el.dataset.ref = p.ref || p.name;
            el.dataset.coords = `${center[0].toFixed(6)},${center[1].toFixed(6)}`;
            el.style.pointerEvents = 'none';

            if (bgColor) {
                el.style.pointerEvents = 'auto'; // Kattinthatóság bekapcsolása POI-knak
                el.classList.add('clickable-poi');
                el.innerHTML = `
                    <div class="poi-bg-circle" style="background-color: ${bgColor}; cursor: pointer;">
                        <span class="material-symbols-outlined">${iconName}</span>
                    </div>
                `;
                
                // Közvetlen kattintáskezelő a POI markerekhez
                el.addEventListener('click', (e) => {
                    e.stopPropagation(); // Ne vigye át a kattintást a floor-fill rétegre
                    
                    if (window.clickTimeout) {
                        clearTimeout(window.clickTimeout);
                        window.clickTimeout = null;
                    }
                    openSheet(feature);
                });
            } else {
                el.innerHTML = `<span class="material-symbols-outlined">${iconName}</span>`;
            }

            const marker = new maplibregl.Marker({ element: el, anchor: 'center' })
                .setLngLat([center[0], center[1]])
                .addTo(map);

            if (!bgColor) {
                marker.getElement().style.pointerEvents = 'none';
            }

            _roomIconMarkers.push(marker);
        }
    });
}

function drawLabels(level) {
    _clearRoomLabelMarkers();
    if (!geoJsonData || !geoJsonData.features || !_mapLayersInitialized) return;

    geoJsonData.features.forEach(feature => {
        const levels = getLevelsFromFeature(feature);
        if (!levels.includes(level)) return;

        const p = feature.properties;
        const isCorridor = p.indoor === 'corridor' || p.highway === 'corridor';
        const isToilet = p.amenity === 'toilets' || p.room === 'toilet' || p.room === 'toilets' || p.room === 'wc';
        const isStairs = p.highway === 'steps' || p.room === 'stairs' || p.indoor === 'staircase';
        const isElevator = p.highway === 'elevator' || p.room === 'elevator';
        const isPoi = p.amenity === 'vending_machine' || p.amenity === 'microwave' || p.amenity === 'atm' || p.amenity === 'cafe' || p.amenity === 'fast_food' || p.shop === 'kiosk';

        if (isCorridor || isToilet || isStairs || isElevator || isPoi) return;

        let shortName = "";
        if (p.ref) {
            shortName = p.ref;
        } else if (p.name) {
            // Ha nincs teremszám (ref), csak név (name), szavanként törjük több sorba, középre igazítva
            const words = p.name.trim().split(/\s+/);
            if (words.length > 3) {
                shortName = words.slice(0, 3).join('<br>');
            } else {
                shortName = words.join('<br>');
            }
        }

        let midName = p.name || p.ref || "";
        let fullName = (p.ref && p.name) ? `${p.ref} - ${p.name}` : (p.name || p.ref || "");

        if ((!shortName && !midName && !fullName) || p.indoor === 'wall') return;

        const pos = feature.geometry.type === "Point" 
            ? feature.geometry.coordinates 
            : turf.pointOnFeature(feature).geometry.coordinates;

        const el = document.createElement('div');
        el.className = 'room-label';
        
        el.innerHTML = `
            <span class="label-short">${shortName}</span>
            <span class="label-mid">${midName}</span>
            <span class="label-full">${fullName}</span>
        `;

        const marker = new maplibregl.Marker({ element: el, anchor: 'center' })
            .setLngLat([pos[0], pos[1]])
            .addTo(map);

        marker.getElement().style.pointerEvents = 'none';

        _roomLabelMarkers.push(marker);
    });
}

/**
 * Újraindítja a "Blueprint" (alaprajz előtűnése) CSS animációt a térképen.
 * Kizárólag épületváltáskor és első betöltéskor hívódik meg a prémium UX érdekében.
 */
function triggerBlueprintAnimation() {
    if (_preserveCameraNextLoad || _preserveCameraOnBuildingChange) return;
    const mapContainer = document.getElementById('map');
    if (!mapContainer) return;
    
    mapContainer.classList.remove('blueprint-animating');
    void mapContainer.offsetWidth; 
    mapContainer.classList.add('blueprint-animating');
}

/**
 * Megjeleníti és rendereli a térképen az adott szinthez tartozó elemeket.
 * @param {string} level - A megjelenítendő szint azonosítója (pl. '0', '1', '-1').
 * @param {boolean} animate - Indítsa-e el a Blueprint előtűnési animációt (alapból true).
 */
function renderLevel(level, animate = true) {
    if (!geoJsonData || !_mapLayersInitialized || !map.getSource('indoor-geojson')) return;

    const primaryFeatures = geoJsonData.features.filter(f => {
        const feats = getLevelsFromFeature(f);
        if (feats.length === 0 && (f.properties.entrance || f.properties.door)) return true;
        return feats.includes(level);
    });

    const dualCtx = (typeof getDualBuildingRenderContext === 'function') ? getDualBuildingRenderContext() : null;
    let combinedFeatures = primaryFeatures;
    if (dualCtx && dualCtx.otherGeoJson && Array.isArray(dualCtx.otherGeoJson.features)) {
        const secondaryFeatures = [];
        dualCtx.otherGeoJson.features.forEach((f, idx) => {
            const feats = getLevelsFromFeature(f);
            const matches = (feats.length === 0 && f.properties && (f.properties.entrance || f.properties.door)) || feats.includes(dualCtx.otherLevel);
            if (!matches) return;
            secondaryFeatures.push({
                type: f.type || 'Feature',
                id: 100000 + idx,
                geometry: f.geometry,
                properties: Object.assign({}, f.properties || {}, {
                    _dualBuildingKey: dualCtx.otherBuildingKey,
                    _featureIndex: idx
                })
            });
        });
        if (secondaryFeatures.length > 0) {
            combinedFeatures = primaryFeatures.concat(secondaryFeatures);
        }
    }

    const levelFeatures = {
        type: 'FeatureCollection',
        features: combinedFeatures
    };

    map.getSource('indoor-geojson').setData(levelFeatures);

    if (typeof updateCampusLayersFilter === 'function') {
        updateCampusLayersFilter();
    }
    updateRouteVisibility(level);
    updateSelectedHighlight(level);
    _drawRoomIcons(level);
    _drawFavoriteIcons(level);
    drawLabels(level);

    if (typeof renderActivePoiCategory === 'function') {
        renderActivePoiCategory(level);
    }

    if (animate && typeof triggerBlueprintAnimation === 'function') {
        triggerBlueprintAnimation();
    }
}

function _drawFavoriteIcons(level) {
    _clearFavoriteMarkers();
    if (!geoJsonData) return;

    geoJsonData.features.forEach(f => {
        if (!isFavorite(f)) return;
        const levels = getLevelsFromFeature(f);
        if (!levels.includes(level)) return;

        const center = f.geometry.type === 'Point' 
            ? f.geometry.coordinates 
            : turf.centroid(f).geometry.coordinates;

        const el = document.createElement('div');
        el.className = 'map-icon';
        el.style.pointerEvents = 'none';
        el.innerHTML = `<span class="material-symbols-outlined" style="color: gold; text-shadow: 0 0 5px black; font-size: 24px;">star</span>`;

        const marker = new maplibregl.Marker({ element: el, anchor: 'center' })
            .setLngLat([center[0], center[1]])
            .addTo(map);

        marker.getElement().style.pointerEvents = 'none';

        _favoriteMarkers.push(marker);
    });
}

/**
 * Ellenőrzi, hogy a bejegyzés épülete (string vagy string tömb) illeszkedik-e a célépületre.
 * @param {string|string[]} entryBuilding - A bejegyzés épületazonosítója vagy azonosítói.
 * @param {string} targetB - A célépület kisbetűs azonosítója.
 * @returns {boolean}
 */
function matchesBuilding(entryBuilding, targetB) {
    if (!entryBuilding) return true;
    if (Array.isArray(entryBuilding)) {
        return entryBuilding.some(b => b.toLowerCase() === targetB);
    }
    return entryBuilding.toLowerCase() === targetB;
}

/**
 * Szobakereső algoritmus külső adatbázis illesztéséhez.
 * @param {Object} feature - A térképi elem.
 * @returns {Object|null} A szoba adatbázis bejegyzése vagy null.
 */
function findBestRoomMatch(osmName, osmRef, osmLevel, buildingKey, osmAltName) {
    if (!osmName && !osmRef && !osmAltName) return null;
    
    // A keresési mag meghatározása
    let core = (osmRef || osmName || osmAltName || "").trim();
    if (core.toLowerCase().includes("névtelen") || core === "") return null;
    core = normalizeRoomId(core); 
    
    const b = buildingKey.toLowerCase(); 
    const rawLvl = (osmLevel || "0").split(';')[0];
    const lvlChars = getLevelChars(buildingKey, rawLvl);

    // Különszedjük a betűs szárnyat (wing) és a számot, pl. "kf50" -> wing:"kf", num:"50"
    let wing = "";
    let num = core;
    const splitMatch = core.match(/^([a-z]+)(\d+.*)$/);
    if (splitMatch) {
        wing = splitMatch[1]; 
        num = splitMatch[2];  
    }

    const candidates = new Set();
    
    // 1. Legvalószínűbb BME formátum: Épület + Mag (pl. "k" + "150" -> "k150", "i" + "b028" -> "ib028")
    candidates.add(b + core);
    // 2. Maga a nyers azonosító (pl. "qbf11", ha az OSM-ben már benne volt az épület)
    candidates.add(core);

    // 3. Szint alapú kombinációk
    lvlChars.forEach(lvl => {
        candidates.add(b + lvl + core); // pl. q + f + 11 -> qf11, k + 1 + 50 -> k150
        candidates.add(b + lvl + num);  // pl. k + 1 + 50 -> k150
        if (wing) {
            // Ha van betűs szárny (pl. KF50), megpróbáljuk az Épület + Szint + Szám kombót is (K + MF + 50)
            candidates.add(wing + lvl + num);
        }
    });

    const dbKeys = Object.keys(ROOM_DATABASE);

    // --- 0. KÖR: NÉV SZERINTI ILLESZTÉS (szöveges megnevezésű terek, alt_name támogatással) ---
    // Hasznos olyan speciális helyekhez, mint "Auditorium Maximum" / "AudMax", "Gazdaság- és Társadalomtudományi Olvasó", "Tankönyvolvasó", "Sóhajok Hídja"
    const namesToCheck = [osmName, osmAltName].filter(Boolean).map(normalizeRoomId);
    for (const n of namesToCheck) {
        if (n.length >= 4 && !/^\d+$/.test(n)) {
            for (const dbKey of dbKeys) {
                const entry = ROOM_DATABASE[dbKey];
                if (!entry || !entry.name) continue;
                if (!matchesBuilding(entry.building, b)) continue;
                const dbName = normalizeRoomId(entry.name);
                if (dbName === n || dbName.includes(n) || n.includes(dbName)) {
                    return entry;
                }
            }
        }
    }
    
    // --- 1. KÖR: PONTOS EGYEZÉS ---
    // Támogatja a zárójeles kiegészítéssel ellátott DB kulcsokat is (pl. "kf51" === "kf51(audmax)")
    for (const cand of candidates) {
        for (const dbKey of dbKeys) {
            const entry = ROOM_DATABASE[dbKey];
            if (entry && !matchesBuilding(entry.building, b)) continue;
            const cleanKey = normalizeRoomId(dbKey);
            const baseKey = normalizeRoomId(dbKey.replace(/\(.*?\)/g, ""));
            if (cleanKey === cand || baseKey === cand) {
                return entry; 
            }
        }
    }
    
    // --- 2. KÖR: SZIGORÚ RÉSZLEGES EGYEZÉS (Fuzzy) ---
    for (const cand of candidates) {
        if (cand.length < 2) continue; 
        
        const candNum = cand.replace(new RegExp('^' + b), '');
        const isNumeric = /^\d+$/.test(candNum);

        for (const dbKey of dbKeys) {
            const entry = ROOM_DATABASE[dbKey];
            if (entry && !matchesBuilding(entry.building, b)) continue;
            const cleanDbKey = normalizeRoomId(dbKey);
            
            // SZABÁLY 1: Az adatbázis kulcsnak az aktuális épület betűjével kell kezdődnie!
            if (!cleanDbKey.startsWith(b)) continue;

            const baseDbKey = normalizeRoomId(dbKey.replace(/\(.*?\)/g, ''));
            const dbNum = baseDbKey.replace(new RegExp('^' + b), '');

            // SZABÁLY 2: Részleges egyezés vizsgálata
            if (isNumeric) {
                // Numerikus terem esetén PONTOS számazonosság kell (pl. 37 nem lehet 371)
                if (dbNum === candNum || dbNum.startsWith(candNum + '_') || dbNum.startsWith(candNum + '/')) {
                    return entry;
                }
            } else {
                // Betűs szárny esetén a teljes kódnak egyeznie kell a DB kulcs prefixével
                if (baseDbKey === cand || baseDbKey.startsWith(cand + '_') || baseDbKey.startsWith(cand + '/')) {
                    return entry;
                }
            }
        }
    }
    
    return null;
}

/**
 * Ellenőrzi, hogy a felület asztali (desktop) oldalsó panel módban működik-e (>= 768px).
 * @returns {boolean}
 */
function isDesktopSidePanel() {
    return window.innerWidth >= 768;
}

/**
 * Meghatározza a megfelelő alapértelmezett SVG illusztráció elérési útját
 * a térképelem típusa és tulajdonságai alapján.
 * @param {Object} feature - A kiválasztott térképelem.
 * @returns {string} Az SVG fájl elérési útja.
 */
function getDefaultIllustration(feature) {
    if (!feature || !feature.properties) return 'assets/illustrations/default_room.svg';
    const p = feature.properties;
    const isCustomPin = Boolean(feature._isCustomPin || p._isCustomPin);
    if (isCustomPin) {
        return 'assets/illustrations/selected_point.svg';
    }
    const isBuilding = p._isBuilding || p._isCampusOverview || p.room === 'building' || p.building || feature._isBuilding;
    if (isBuilding) {
        return 'assets/illustrations/building.svg';
    }
    const nameLower = (p.name || '').toLowerCase();
    const refLower = (p.ref || '').toLowerCase();

    // 1. Mosdó / WC
    if (p.toilets || p.amenity === 'toilets' || p.amenity === 'toilet' || p.room === 'toilets' || p.room === 'toilet' || p.indoor === 'toilets' || nameLower.includes('mosdó') || nameLower.includes('wc') || nameLower.includes('toalett') || nameLower.includes('vécé')) {
        return 'assets/illustrations/restroom.svg';
    }

    // 2. Lift / Felvonó
    if (p.highway === 'elevator' || p.amenity === 'elevator' || p.elevator === 'yes' || nameLower.includes('lift') || nameLower.includes('felvonó')) {
        return 'assets/illustrations/elevator.svg';
    }

    // 3. Lépcső / Lépcsőház
    if (p.highway === 'steps' || p.stairs === 'yes' || p.room === 'stairs' || p.indoor === 'steps' || nameLower.includes('lépcső')) {
        return 'assets/illustrations/stairs.svg';
    }

    // 4. Kávéautomata (külön prioritással a büfé és az általános automata előtt)
    if ((p.amenity === 'vending_machine' && p.vending && p.vending.includes('coffee')) || nameLower.includes('kávéautomata') || nameLower.includes('kávégép')) {
        return 'assets/illustrations/coffee_machine.svg';
    }

    // 5. Automata (ital, snack, édesség)
    if (p.amenity === 'vending_machine' || nameLower.includes('italautomata') || nameLower.includes('snack') || nameLower.includes('automata')) {
        return 'assets/illustrations/vending_machine.svg';
    }

    // 6. Mikró / ételmelegítő
    if (p.amenity === 'microwave' || p.microwave === 'yes' || nameLower.includes('mikró') || nameLower.includes('mikro') || nameLower.includes('mikrohullámú')) {
        return 'assets/illustrations/microwave.svg';
    }

    // 7. ATM / Bankautomata
    if (p.amenity === 'atm' || p.amenity === 'bank' || nameLower.includes('atm') || nameLower.includes('bankautomata') || nameLower.includes('készpénz')) {
        return 'assets/illustrations/atm.svg';
    }

    // 8. Büfé / Kávézó / Étkezés
    if (p.amenity === 'cafe' || p.amenity === 'fast_food' || p.amenity === 'restaurant' || p.shop || nameLower.includes('büfé') || nameLower.includes('kávézó') || nameLower.includes('menza') || nameLower.includes('étkezde')) {
        return 'assets/illustrations/buffet.svg';
    }

    // 9. Ruhatár
    if (p.amenity === 'cloakroom' || p.room === 'cloakroom' || nameLower.includes('ruhatár') || nameLower.includes('öltöző')) {
        return 'assets/illustrations/cloakroom.svg';
    }

    // 10. Számítógépterem / PC labor
    if (p.room === 'computer_lab' || p.room === 'computer' || nameLower.includes('számítógép') || nameLower.includes('pc labor') || nameLower.includes('számítástechnika') || refLower.includes('pc')) {
        return 'assets/illustrations/computer.svg';
    }

    // 11. Labor / Műhely / Kutatóhelyiség
    if (p.room === 'laboratory' || p.room === 'lab' || nameLower.includes('labor') || nameLower.includes('műhely') || nameLower.includes('kutató')) {
        return 'assets/illustrations/lab.svg';
    }

    // 12. Iroda / Tanszék / Adminisztráció
    if (p.room === 'office' || nameLower.includes('iroda') || nameLower.includes('tanszék') || nameLower.includes('dékán') || nameLower.includes('titkárság') || nameLower.includes('fogadóóra')) {
        return 'assets/illustrations/office.svg';
    }

    // 13. Ajtó / Bejárat
    if (p.door || p.entrance || p.indoor === 'door' || p.indoor === 'entrance' || nameLower.includes('ajtó') || nameLower.includes('bejárat') || nameLower.includes('főbejárat')) {
        return 'assets/illustrations/door.svg';
    }

    // 14. Raktár / Tároló / Szertár
    if (p.room === 'storage' || p.room === 'closet' || nameLower.includes('raktár') || nameLower.includes('tároló') || nameLower.includes('szertár')) {
        return 'assets/illustrations/storage.svg';
    }

    // 15. Folyosó / Közlekedő / Aula
    if (p.highway === 'corridor' || p.indoor === 'corridor' || p.room === 'corridor' || nameLower.includes('folyosó') || nameLower.includes('közlekedő') || nameLower.includes('aula')) {
        return 'assets/illustrations/corridor.svg';
    }

    // 16. Nagyelőadó
    if (p.room === 'auditorium' || p.room === 'lecture_hall' || nameLower.includes('előadó')) {
        return 'assets/illustrations/lecture_hall.svg';
    }

    // 17. Sima tanterem / alapértelmezett szoba
    return 'assets/illustrations/default_room.svg';
}

const _illustrationCache = new Map();

/**
 * Térképelemhez tartozó SVG illusztráció biztonságos, inline beillesztése.
 * DOMParser, parsererror ellenőrzés és replaceChildren() használatával.
 */
async function renderDefaultIllustration(galleryEl, feature, typeName, isBuildingFeat) {
    if (!galleryEl) return;
    const artSrc = getDefaultIllustration(feature);
    const renderToken = Symbol();
    galleryEl._currentArtSrc = artSrc;
    galleryEl._currentRenderToken = renderToken;

    let svgText = _illustrationCache.get(artSrc);

    if (!svgText) {
        try {
            const resp = await fetch(artSrc);
            if (resp.ok) {
                svgText = await resp.text();
                _illustrationCache.set(artSrc, svgText);
            }
        } catch (err) {
            console.warn('[Illustration] Nem sikerült letölteni:', artSrc, err);
        }
    }

    // Ha időközben másik elemre váltottunk, ne módosítsuk a DOM-ot
    if (galleryEl._currentArtSrc !== artSrc || galleryEl._currentRenderToken !== renderToken) return;

    // Hálózati hiba / offline fallback: ha nem sikerült szövegként letölteni, szabványos img elemmel próbálkozunk
    if (!svgText) {
        if (galleryEl._currentArtSrc === artSrc && galleryEl._currentRenderToken === renderToken) {
            const fallbackImg = document.createElement('img');
            fallbackImg.src = artSrc;
            fallbackImg.className = 'gallery-img gallery-default-art';
            fallbackImg.alt = typeName || (isBuildingFeat ? (typeof t === 'function' ? t('types.building', 'Épület') : 'Épület') : (typeof t === 'function' ? t('types.room', 'Terem') : 'Terem'));
            fallbackImg.draggable = false;
            fallbackImg.onerror = () => {
                const container = document.getElementById('gallery-container');
                if (container) container.style.display = 'none';
                galleryEl.style.display = 'none';
                setupGalleryCarousel(0);
            };
            galleryEl.replaceChildren(fallbackImg);
            setupGalleryCarousel(1);
        }
        return;
    }

    try {
        const parser = new DOMParser();
        const svgDoc = parser.parseFromString(svgText, 'image/svg+xml');

        // XML-hiba csekkolás: ha sérült vagy hibás az XML, nem szemetelünk a DOM-ba
        const parseError = svgDoc.querySelector('parsererror');
        if (parseError) {
            console.error('[Illustration] XML feldolgozási hiba:', parseError.textContent);
            if (galleryEl._currentArtSrc === artSrc && galleryEl._currentRenderToken === renderToken) {
                const fallbackImg = document.createElement('img');
                fallbackImg.src = artSrc;
                fallbackImg.className = 'gallery-img gallery-default-art';
                fallbackImg.alt = typeName || (isBuildingFeat ? 'Épület' : 'Terem');
                fallbackImg.draggable = false;
                galleryEl.replaceChildren(fallbackImg);
                setupGalleryCarousel(1);
            }
            return;
        }

        const svgEl = svgDoc.querySelector('svg');
        if (svgEl) {
            // Pontos osztálynév generálás (pl. 'assets/illustrations/coffee_machine.svg' -> 'art-coffee-machine')
            const baseName = artSrc.split('/').pop().replace('.svg', '').replace(/_/g, '-');
            const typeClass = `art-${baseName}`;

            svgEl.classList.add('gallery-img', 'gallery-default-art', typeClass);
            svgEl.setAttribute('role', 'img');
            svgEl.setAttribute('aria-label', typeName || (isBuildingFeat ? (typeof t === 'function' ? t('types.building', 'Épület') : 'Épület') : (typeof t === 'function' ? t('types.room', 'Terem') : 'Terem')));
            svgEl.setAttribute('preserveAspectRatio', 'xMidYMid slice');

            if (galleryEl._currentArtSrc === artSrc && galleryEl._currentRenderToken === renderToken) {
                galleryEl.replaceChildren(svgEl);
                setupGalleryCarousel(1);
            }
        }
    } catch (err) {
        console.error('[Illustration] Hiba az illusztráció renderelésekor:', err);
    }
}

/**
 * Illusztrációk előtöltése a memóriába:
 * - Mobilon kihagyjuk (ott a panel helyhiány miatt nem jeleníti meg a default illusztrációt).
 * - Desktopon a térkép betöltése után legalább 3 másodperccel, idle üresjáratban futtatjuk.
 */
function preloadIllustrations() {
    // Mobilon szükségtelen a hálózatot és memóriát terhelni
    if (!isDesktopSidePanel()) return;

    const list = [
        'assets/illustrations/atm.svg',
        'assets/illustrations/buffet.svg',
        'assets/illustrations/building.svg',
        'assets/illustrations/cloakroom.svg',
        'assets/illustrations/coffee_machine.svg',
        'assets/illustrations/computer.svg',
        'assets/illustrations/corridor.svg',
        'assets/illustrations/default_room.svg',
        'assets/illustrations/door.svg',
        'assets/illustrations/elevator.svg',
        'assets/illustrations/lab.svg',
        'assets/illustrations/lecture_hall.svg',
        'assets/illustrations/microwave.svg',
        'assets/illustrations/office.svg',
        'assets/illustrations/restroom.svg',
        'assets/illustrations/selected_point.svg',
        'assets/illustrations/stairs.svg',
        'assets/illustrations/storage.svg',
        'assets/illustrations/vending_machine.svg'
    ];

    // Böngészőbiztos idle futtató: kötés window-hoz az 'Illegal invocation' kivédésére
    const idleRunner = (typeof window !== 'undefined' && window.requestIdleCallback)
        ? window.requestIdleCallback.bind(window)
        : ((cb) => setTimeout(cb, 500));

    // 3 másodperces késleltetés a térkép és csempék teljes betöltése után
    setTimeout(() => {
        idleRunner(async () => {
            for (const url of list) {
                if (_illustrationCache.has(url)) continue;
                try {
                    const res = await fetch(url);
                    if (res.ok) {
                        _illustrationCache.set(url, await res.text());
                    }
                } catch (_) {}
            }
        });
    }, 3000);
}

/**
 * Szinkronizálja az információs panel belső DOM elemeinek elrendezését
 * a képernyőméret (Desktop vs. Mobil) alapján:
 * - Desktopon:
 *   1. Képek (hero) a legtetejére (a header elé)
 *   2. Cím (header) közvetlenül utána
 *   3. Navigációs akciógombok közvetlenül a cím alá (külön sávban)
 *   4. Görgethető tartalom: Nyitvatartás (poi-details-container) legfelülre, utána leírás (room-note), utána tanterem chipek (room-meta)
 * - Mobilon:
 *   1. Képek vissza a room-data-container aljára
 *   2. Akciógombok vissza a sheet legaljára (a scrollContent után)
 *   3. Chipek legfelül, utána nyitvatartás, utána leírás
 */
function syncSheetLayoutForViewport() {
    const isDesktop = isDesktopSidePanel();
    const sheet = document.getElementById('bottom-sheet');
    const galleryWrapper = document.getElementById('gallery-container') || document.getElementById('room-gallery');
    const header = document.querySelector('.sheet-header');
    const footer = document.querySelector('.sheet-footer');
    const scrollContent = document.getElementById('sheet-scroll-content');
    const dataContainer = document.getElementById('room-data-container');
    const poiContainer = document.getElementById('poi-details-container');
    const noteEl = document.getElementById('room-note');
    const metaEl = document.querySelector('.room-meta');

    if (!sheet || !galleryWrapper || !header || !footer || !scrollContent || !dataContainer) return;

    if (isDesktop) {
        // --- DESKTOP ELRENDEZÉS ---
        // 1. Képek a legtetejére (a header elé)
        if (galleryWrapper.parentElement !== sheet) {
            sheet.insertBefore(galleryWrapper, header);
        }
        const defaultArt = galleryWrapper.querySelector('.gallery-default-art');
        const hideGalleryForNav = typeof NavPanel !== 'undefined' && NavPanel.isActive() && NavPanel.phase !== 'peek';
        if (defaultArt && !hideGalleryForNav) {
            galleryWrapper.style.display = 'block';
            const galleryEl = document.getElementById('room-gallery');
            if (galleryEl) galleryEl.style.display = 'flex';
        }
        // 2. Cím (header) marad utána
        // 3. Navigációs gombok közvetlenül a cím alá (külön sáv)
        if (footer.parentElement === sheet && footer.previousElementSibling !== header) {
            header.after(footer);
        }
        // 4. Görgethető tartalom logikus sorrendje: Nyitvatartás legfelül -> Leírás -> Chipek
        if (poiContainer && dataContainer.firstElementChild !== poiContainer) {
            dataContainer.insertBefore(poiContainer, dataContainer.firstElementChild);
        }
        if (noteEl && poiContainer && noteEl.previousElementSibling !== poiContainer) {
            poiContainer.after(noteEl);
        }
        if (metaEl && noteEl && metaEl.previousElementSibling !== noteEl) {
            noteEl.after(metaEl);
        }
    } else {
        // --- MOBIL ELRENDEZÉS (100% eredeti állapot visszaállítása) ---
        // 1. Képek vissza a tartalomkonténer aljára
        if (galleryWrapper.parentElement !== dataContainer) {
            dataContainer.appendChild(galleryWrapper);
        }
        // 2. Footer vissza a legalsó fix helyre
        if (footer.parentElement === sheet && sheet.lastElementChild !== footer) {
            sheet.appendChild(footer);
        }
        // 3. Mobilon: Chipek legfelül -> Nyitvatartás -> Leírás -> Galéria
        if (metaEl && dataContainer.firstElementChild !== metaEl) {
            dataContainer.insertBefore(metaEl, dataContainer.firstElementChild);
        }
        if (poiContainer && metaEl && poiContainer.previousElementSibling !== metaEl) {
            metaEl.after(poiContainer);
        }
        if (noteEl && poiContainer && noteEl.previousElementSibling !== poiContainer) {
            poiContainer.after(noteEl);
        }
        // 4. Mobilon az illusztrációs default artot rejtjük
        const defaultArt = galleryWrapper.querySelector('.gallery-default-art');
        if (defaultArt) {
            galleryWrapper.style.display = 'none';
        }
    }

    // #6 NavPanel kártya csatolása (desktopon oldalpanel teteje, mobilon top-bar)
    const navCard = document.getElementById('nav-card');
    if (navCard) {
        const topBar = document.getElementById('top-bar');
        if (isDesktop) {
            const handle = document.getElementById('sheet-handle');
            if (navCard.parentElement !== sheet) {
                if (handle && handle.parentElement === sheet) {
                    handle.after(navCard);
                } else {
                    sheet.insertBefore(navCard, sheet.firstChild);
                }
            }
        } else if (topBar) {
            const searchWrapper = document.getElementById('search-wrapper');
            if (navCard.parentElement !== topBar) {
                if (searchWrapper && searchWrapper.parentElement === topBar) {
                    searchWrapper.after(navCard);
                } else {
                    topBar.appendChild(navCard);
                }
            }
        }
    }
    if (typeof NavPanel !== 'undefined' && NavPanel.isActive()) {
        NavPanel.render();
    }
}

let _galleryDragInitialized = false;
let _isGalleryDragging = false;
let _galleryStartX = 0;
let _galleryStartY = 0;
let _galleryScrollStart = 0;
let _galleryMovedDistance = 0;

/**
 * Kezeli a galéria egérrel és érintéssel történő húzását (drag-to-scroll / swipe).
 */
function initGalleryDrag() {
    if (_galleryDragInitialized) return;
    const galleryEl = document.getElementById('room-gallery');
    if (!galleryEl) return;
    _galleryDragInitialized = true;

    // Érintéses (touch) események kezelése mobilon az akaratlan képkattintások megelőzésére húzás közben
    galleryEl.addEventListener('touchstart', (e) => {
        if (e.touches && e.touches.length > 0) {
            _galleryStartX = e.touches[0].pageX;
            _galleryStartY = e.touches[0].pageY;
            _galleryMovedDistance = 0;
        }
    }, { passive: true });

    galleryEl.addEventListener('touchmove', (e) => {
        if (e.touches && e.touches.length > 0) {
            const deltaX = Math.abs(e.touches[0].pageX - _galleryStartX);
            const deltaY = Math.abs(e.touches[0].pageY - _galleryStartY);
            _galleryMovedDistance = Math.max(_galleryMovedDistance, deltaX, deltaY);
        }
    }, { passive: true });

    galleryEl.addEventListener('mousedown', (e) => {
        if (e.button !== 0) return;
        if (e.target.closest('.gallery-nav-btn') || e.target.closest('.gallery-dots')) return;
        if (!isDesktopSidePanel()) return;

        _isGalleryDragging = true;
        _galleryMovedDistance = 0;
        _galleryStartX = e.pageX;
        _galleryScrollStart = galleryEl.scrollLeft;
        galleryEl.style.scrollBehavior = 'auto';
        galleryEl.style.cursor = 'grabbing';
    });

    window.addEventListener('mousemove', (e) => {
        if (!_isGalleryDragging) return;
        const deltaX = e.pageX - _galleryStartX;
        _galleryMovedDistance = Math.abs(deltaX);
        const galleryEl = document.getElementById('room-gallery');
        if (galleryEl) {
            galleryEl.scrollLeft = _galleryScrollStart - deltaX;
        }
    });

    window.addEventListener('mouseup', () => {
        if (!_isGalleryDragging) return;
        _isGalleryDragging = false;
        const galleryEl = document.getElementById('room-gallery');
        if (!galleryEl) return;
        galleryEl.style.cursor = '';
        galleryEl.style.scrollBehavior = 'smooth';
        if (_galleryMovedDistance > 10) {
            const width = galleryEl.clientWidth || 1;
            const targetIndex = Math.round(galleryEl.scrollLeft / width);
            galleryEl.scrollTo({ left: targetIndex * width, behavior: 'smooth' });
        }
    });
}

/**
 * Beállítja a képgaléria Material 3 stílusú lapozását, navigációs gombjait és indikátor pöttyöket.
 * @param {number} imageCount - A képek száma.
 */
function setupGalleryCarousel(imageCount) {
    const container = document.getElementById('gallery-container');
    const galleryEl = document.getElementById('room-gallery');
    const prevBtn = document.getElementById('gallery-nav-prev');
    const nextBtn = document.getElementById('gallery-nav-next');
    const dotsContainer = document.getElementById('gallery-dots');

    if (!galleryEl) return;

    // Mindig alaphelyzetbe állítjuk a vízszintes görgetést
    galleryEl.scrollLeft = 0;
    initGalleryDrag();

    // Csak desktopon és csak 1-nél több kép esetén jelenítünk meg navigációt
    const showControls = isDesktopSidePanel() && imageCount > 1;

    if (!showControls) {
        if (prevBtn) prevBtn.style.display = 'none';
        if (nextBtn) nextBtn.style.display = 'none';
        if (dotsContainer) dotsContainer.style.display = 'none';
        galleryEl.onscroll = null;
        if (container) container.onkeydown = null;
        return;
    }

    if (prevBtn) {
        prevBtn.style.display = 'flex';
        prevBtn.disabled = true;
    }
    if (nextBtn) {
        nextBtn.style.display = 'flex';
        nextBtn.disabled = (imageCount <= 1);
    }

    // Material 3 indikátor pöttyök (pill capsule) generálása
    if (dotsContainer) {
        dotsContainer.style.display = 'flex';
        dotsContainer.innerHTML = '';
        for (let i = 0; i < imageCount; i++) {
            const dot = document.createElement('button');
            dot.className = `gallery-dot${i === 0 ? ' active' : ''}`;
            dot.type = 'button';
            dot.setAttribute('aria-label', `${i + 1}. kép`);
            dot.onclick = (e) => {
                e.stopPropagation();
                const width = galleryEl.clientWidth || 1;
                galleryEl.scrollTo({ left: i * width, behavior: 'smooth' });
            };
            dotsContainer.appendChild(dot);
        }
    }

    // Görgetési állapot szinkronizálása (animáció, swipe vagy gombnyomás után)
    galleryEl.onscroll = () => {
        const width = galleryEl.clientWidth || 1;
        const activeIndex = Math.min(imageCount - 1, Math.max(0, Math.round(galleryEl.scrollLeft / width)));

        if (dotsContainer) {
            const dots = dotsContainer.children;
            for (let i = 0; i < dots.length; i++) {
                dots[i].classList.toggle('active', i === activeIndex);
            }
        }
        if (prevBtn) prevBtn.disabled = (activeIndex === 0);
        if (nextBtn) nextBtn.disabled = (activeIndex >= imageCount - 1);
    };

    // Lapozó gombok eseménykezelői
    if (prevBtn) {
        prevBtn.onclick = (e) => {
            e.stopPropagation();
            const width = galleryEl.clientWidth || 1;
            const activeIndex = Math.round(galleryEl.scrollLeft / width);
            const targetIndex = Math.max(0, activeIndex - 1);
            galleryEl.scrollTo({ left: targetIndex * width, behavior: 'smooth' });
        };
    }

    if (nextBtn) {
        nextBtn.onclick = (e) => {
            e.stopPropagation();
            const width = galleryEl.clientWidth || 1;
            const activeIndex = Math.round(galleryEl.scrollLeft / width);
            const targetIndex = Math.min(imageCount - 1, activeIndex + 1);
            galleryEl.scrollTo({ left: targetIndex * width, behavior: 'smooth' });
        };
    }

    // Billentyűzet navigáció (bal/jobb nyíl, ha a fókusz a galérián vagy benne van)
    if (container) {
        container.tabIndex = 0;
        container.onkeydown = (e) => {
            if (e.key === 'ArrowLeft') {
                e.preventDefault();
                if (prevBtn && !prevBtn.disabled) prevBtn.click();
            } else if (e.key === 'ArrowRight') {
                e.preventDefault();
                if (nextBtn && !nextBtn.disabled) nextBtn.click();
            }
        };
    }
}

/**
 * Lekéri az adott térképelemhez (terem, épület, POI) tartozó összes fotó URL-jét.
 * Egyesíti a távoli Cloudflare R2 fotókat (elöl) és a lokális room_data.js képeket (hátul).
 * @param {Object} feature - A kiválasztott GeoJSON térképelem
 * @param {Object|null} roomData - A belső adatbázis rekordja (ha van)
 * @param {boolean} isBuildingFeat - Épület-e a kiválasztott elem
 * @param {string} currentBuildingKey - Az aktív épület betűjele (pl. "K", "I", "CH")
 * @param {string} displayName - A megjelenítendő név
 * @returns {string[]} Egyedi képek URL-jeinek listája
 */
function resolveFeatureImages(feature, roomData, isBuildingFeat, currentBuildingKey, displayName) {
    const p = (feature && feature.properties) || {};
    const specificCandidates = new Set();
    const fallbackCandidates = new Set();

    // 1. Specifikus OSM azonosítók felderítése
    const rawIds = [
        feature && feature._originalId,
        p.osm_id,
        p.id,
        p['@id'],
        p.osm_way_id,
        p.osm_node_id
    ].filter(Boolean);

    for (const rawId of rawIds) {
        const strId = String(rawId).trim().toLowerCase();
        specificCandidates.add(strId);
        const numMatch = strId.match(/(?:way|node|relation)?[_\/]?(\d{5,})/);
        if (numMatch) {
            specificCandidates.add(numMatch[1]);
            if (strId.includes('node')) {
                specificCandidates.add(`node_${numMatch[1]}`);
                specificCandidates.add(`node/${numMatch[1]}`);
            } else if (strId.includes('way')) {
                specificCandidates.add(`way_${numMatch[1]}`);
                specificCandidates.add(`way/${numMatch[1]}`);
            }
        }
    }

    // 2. Épületkódok (ha épület elem)
    if (isBuildingFeat) {
        const bKey = (p.code || p.ref || p.key || p._buildingKey || currentBuildingKey || '').trim().toLowerCase();
        if (bKey) {
            specificCandidates.add(bKey);
            specificCandidates.add(`${bKey} épület`);
        }
    }

    // 3. Teremkódok és nevek
    if (roomData && roomData.name) {
        const rName = String(roomData.name).trim().toLowerCase();
        specificCandidates.add(rName);
        if (typeof normalizeRoomId === 'function') {
            specificCandidates.add(normalizeRoomId(rName));
        }
    }
    if (p.ref) {
        const rRef = String(p.ref).trim().toLowerCase();
        specificCandidates.add(rRef);
        if (typeof normalizeRoomId === 'function') {
            specificCandidates.add(normalizeRoomId(rRef));
        }
    }

    // Ha a megjelenített név tartalmaz zárójeles OSM ID-t: az specifikus (pl. "automata (node_11759489942)")
    if (displayName && /\((?:way|node|relation)?[_\/]?\d+\)/i.test(displayName)) {
        specificCandidates.add(String(displayName).trim().toLowerCase());
    }

    // Generic blacklist az általános nevekhez (hogy ne mosódjanak össze a liftek/automaták)
    const genericBlacklist = new Set([
        'szoba', 'terem', 'tanterem', 'labor', 'iroda', 'raktar', 'raktár',
        'lepcső', 'lépcső', 'lift', 'mosdo', 'mosdó', 'wc', 'toilet',
        'automata', 'kaveautomata', 'kávéautomata', 'folyoso', 'folyosó', 'aula'
    ]);

    if (p.name) {
        const lowerName = String(p.name).trim().toLowerCase();
        if (!genericBlacklist.has(lowerName)) {
            fallbackCandidates.add(lowerName);
        }
    }
    if (displayName) {
        const lowerDisplay = String(displayName).trim().toLowerCase();
        if (!genericBlacklist.has(lowerDisplay)) {
            fallbackCandidates.add(lowerDisplay);
        }
    }

    // 4. Fotók kigyűjtése: először a specifikus jelöltekből
    const remoteImages = [];
    const checkCandidates = (candSet) => {
        for (const cand of candSet) {
            if (_remotePhotosMap[cand] && Array.isArray(_remotePhotosMap[cand])) {
                for (const url of _remotePhotosMap[cand]) {
                    if (!remoteImages.includes(url)) {
                        remoteImages.push(url);
                    }
                }
            }
        }
    };

    checkCandidates(specificCandidates);

    // Ha a specifikus jelöltek alapján nem találtunk fotót, megpróbáljuk a másodlagos neveket
    if (remoteImages.length === 0) {
        checkCandidates(fallbackCandidates);
    }

    // 5. Lokális képek összegyűjtése (roomData.images)
    const localImages = (roomData && Array.isArray(roomData.images)) ? roomData.images : [];

    // 6. Egyesítés: saját új R2 fotók elöl, meglévő BME képek utána (duplikációmentesen)
    const combined = [...remoteImages];
    for (const lUrl of localImages) {
        if (!combined.includes(lUrl)) {
            combined.push(lUrl);
        }
    }

    return combined;
}

/**
 * Megnyitja az alsó információs panelt (Bottom Sheet) a kiválasztott térképelemhez.
 * @param {Object} feature - A megjelenítendő GeoJSON feature.
 */
function openSheet(feature, skipFly = false, options = {}) {
    if (typeof dismissAnnouncementPill === 'function') dismissAnnouncementPill();
    // DOM elrendezés szinkronizálása a kijelzőméretnek megfelelően
    syncSheetLayoutForViewport();

    // EMBED MÓD KEZELÉSE: A mini floating info bar megjelenítése a bottom sheet helyett
    if (IS_EMBED_MODE) {
        openEmbedInfo(feature);
        return;
    }

    // Alaphelyzetbe állítjuk a közeli kereső menüt, ha esetleg nyitva maradt volna egy előző keresésből
    if (typeof resetNearbyMenu === 'function') resetNearbyMenu();

    // --- NAVIGÁCIÓ KEZELÉSE (#6 NavPanel) ---
    if (!IS_EMBED_MODE && !(options && options._fromNavPeek) && typeof NavPanel !== 'undefined' && NavPanel.handleMapPick(feature)) {
        return;
    }

    // Az aktuálisan fókuszban lévő elem globális regisztrálása
    selectedFeature = feature;

    const header = document.querySelector('.sheet-header');
    if (header) header.classList.remove('nav-mode');

    // Peek és normál terem nézetben elrejtjük az itinert, és visszaállítjuk a terem adatokat
    const navItin = document.getElementById('nav-itinerary');
    if (navItin) navItin.style.display = 'none';
    const roomDataEl = document.getElementById('room-data-container');
    if (roomDataEl) roomDataEl.style.display = 'block';
    
    const p = feature.properties || {};
    const isBuildingFeat = p._isBuilding || p._isCampusOverview || p.room === 'building' || p.building || feature._isBuilding;
    const isCustomPin = Boolean(feature._isCustomPin || p._isCustomPin);

    const isCampusPoi = Boolean(p.isCampusPoi || feature.isCampusPoi);

    const wipNoticeEl = document.getElementById('sheet-wip-notice');
    if (wipNoticeEl) {
        const wipBKey = (isCustomPin || isCampusPoi)
            ? ''
            : (isBuildingFeat
                ? (p.code || p.ref || p.key || p._buildingKey || '')
                : (p._buildingKey || currentBuildingKey || ''));
        const showWip = isBuildingWip(wipBKey);
        wipNoticeEl.style.display = showWip ? 'flex' : 'none';
        if (showWip) {
            const wipTextEl = document.getElementById('sheet-wip-notice-text');
            if (wipTextEl && typeof t === 'function') {
                wipTextEl.textContent = t('sheet.wip_notice');
            }
        }
    }

    const reportContainer = document.getElementById('sheet-report-container');
    if (reportContainer) {
        reportContainer.style.display = 'flex';
        const reportLabelEl = document.getElementById('btn-sheet-report-label');
        if (reportLabelEl) {
            const labelKey = isCustomPin ? 'report.trigger_new_point' : 'report.trigger_default';
            reportLabelEl.setAttribute('data-i18n', labelKey);
            reportLabelEl.textContent = typeof t === 'function'
                ? t(labelKey)
                : (isCustomPin ? 'Új pont javaslata / Hiba jelentése' : 'Hiba jelentése / Javaslat');
        }
    }

    const footer = document.querySelector('.sheet-footer');
    if (footer) footer.style.display = 'flex';
    const navToBtn = document.querySelector('.btn-nav-to');
    if (navToBtn) navToBtn.style.display = (isBuildingFeat || (isCustomPin && p._isOutsideCampus)) ? 'none' : 'flex';
    const toiletInfo = getToiletInfo(feature);

    // --- 1. KÜLSŐ ADATBÁZIS (ROOM_DATABASE / BUILDING_DATABASE) LEKÉRDEZÉSE ---
    const rawLevel = getLevelsFromFeature(feature)[0] || "0";
    let roomData = null;
    if (isBuildingFeat) {
        const bKey = (p.code || p.ref || p.key || p._buildingKey || '').toUpperCase();
        if (typeof getBuildingData === 'function') {
            roomData = getBuildingData(bKey);
        }
    } else if (!isCustomPin) {
        roomData = findBestRoomMatch(p.name, p.ref, rawLevel, currentBuildingKey, p.alt_name);
    }
    
    // --- 2. TÍPUS FORDÍTÁSA ÉS MAGYARÍTÁS ---
    let typeName = toiletInfo ? toiletInfo.name : (isBuildingFeat ? (typeof t === 'function' ? t('types.building', 'Épület') : 'Épület') : getHungarianType(p));
    typeName = typeName.charAt(0).toUpperCase() + typeName.slice(1);

    // --- 3. MEGJELENÍTENDŐ NÉV (DISPLAY NAME) MEGHATÁROZÁSA ---
    let displayName = "";
    if (isCustomPin) {
        displayName = typeof t === 'function' ? t('sheet.custom_pin_title') : 'Kijelölt pont';
    } else if (toiletInfo) {
        displayName = toiletInfo.name;
    } else if (isBuildingFeat) {
        const lang = (typeof APP_SETTINGS !== 'undefined' && APP_SETTINGS.language) || (typeof currentLanguage !== 'undefined' ? currentLanguage : 'hu');
        const bNameObj = (roomData && roomData.name) || p.name;
        if (typeof bNameObj === 'object' && bNameObj !== null) {
            displayName = bNameObj[lang] || bNameObj.hu || bNameObj.en || '';
        } else if (typeof bNameObj === 'string' && bNameObj) {
            displayName = bNameObj;
        } else {
            displayName = `${p.code || p.ref || p.key || ''} épület`;
        }
    } else {
        displayName = formatFeatureName(feature, currentBuildingKey);
    }

    // Névszűrés: azonosító vagy hiányzó név kezelése
    if (!toiletInfo && (!displayName || (!isNaN(displayName) && displayName.toString().length > 5))) {
        let matchedPoiName = null;
        if (typeof POI_TYPES !== 'undefined') {
            for (const key in POI_TYPES) {
                if (POI_TYPES[key].filter(p)) { 
                    matchedPoiName = POI_TYPES[key].name; 
                    break; 
                }
            }
        }
        displayName = matchedPoiName || typeName;
    }

    // --- 4. SZINT-INFORMÁCIÓK MEGJELENÍTÉSE (Alias Logika bevonásával) ---
    let displayLevelString = "";
    if (p['level:ref']) {
        displayLevelString = p['level:ref'];
    } else {
        const rawLevels = getLevelsFromFeature(feature);
        const mappedLevels = rawLevels.map(lvl => {
            return levelAliases[lvl] || lvl;
        });
        displayLevelString = mappedLevels.join(', ');
    }

    // --- DOM (HTML) ELEMEK FRISSÍTÉSE ---
    document.getElementById('sheet-title').innerText = displayName;
    
    const lvlPrefix = typeof t === 'function' ? (t('sheet.level_prefix') || 'Szint') : 'Szint';

    const sheetSubEl = document.getElementById('sheet-sub');
    if (sheetSubEl) {
        delete sheetSubEl.dataset.copyableAddress;
        sheetSubEl.style.cursor = '';
        if (!sheetSubEl._addressCopyBound) {
            sheetSubEl._addressCopyBound = true;
            let pressTimer = null;
            const clearPress = () => {
                if (pressTimer) {
                    clearTimeout(pressTimer);
                    pressTimer = null;
                }
            };
            const copyBuildingAddress = () => {
                const addr = sheetSubEl.dataset.copyableAddress;
                if (!addr) return;
                const toastMsg = typeof t === 'function' ? (t('toasts.address_copied') || 'Cím másolva!') : 'Cím másolva!';
                if (navigator.clipboard && navigator.clipboard.writeText) {
                    navigator.clipboard.writeText(addr).then(() => {
                        if (typeof showToast === 'function') showToast(toastMsg);
                    }).catch(() => {});
                } else {
                    const ta = document.createElement('textarea');
                    ta.value = addr;
                    ta.style.position = 'fixed';
                    ta.style.opacity = '0';
                    document.body.appendChild(ta);
                    ta.select();
                    try { document.execCommand('copy'); } catch (e) {}
                    document.body.removeChild(ta);
                    if (typeof showToast === 'function') showToast(toastMsg);
                }
            };
            sheetSubEl.addEventListener('pointerdown', (ev) => {
                if (!sheetSubEl.dataset.copyableAddress) return;
                if (ev.pointerType === 'mouse' && ev.button !== 0) return;
                clearPress();
                pressTimer = setTimeout(() => {
                    pressTimer = null;
                    copyBuildingAddress();
                }, 450);
            });
            sheetSubEl.addEventListener('pointerup', clearPress);
            sheetSubEl.addEventListener('pointercancel', clearPress);
            sheetSubEl.addEventListener('pointerleave', clearPress);
            sheetSubEl.addEventListener('contextmenu', (ev) => {
                if (sheetSubEl.dataset.copyableAddress) ev.preventDefault();
            });
        }
    }

    if (isCustomPin) {
        document.getElementById('sheet-sub').innerText = typeof formatCustomPinSubtitle === 'function' ? formatCustomPinSubtitle(feature) : (p._subTitle || '');
    } else if (isBuildingFeat) {
        const bAddress = (roomData && roomData.address) || p.address;
        document.getElementById('sheet-sub').innerText = bAddress || (typeof t === 'function' ? t('types.building', 'BME Épület') : 'BME Épület');
        if (sheetSubEl && bAddress) {
            sheetSubEl.dataset.copyableAddress = bAddress;
            sheetSubEl.style.cursor = 'pointer';
        }
    } else if (toiletInfo) {
        // Mosdók esetén: ha van szobaszám, elválasztó ponttal írjuk ki utána (pl. "Szint: 0 • BF21"), nincs felesleges utótag
        const refPart = toiletInfo.ref ? ` • ${toiletInfo.ref}` : '';
        document.getElementById('sheet-sub').innerText = `${lvlPrefix}: ${displayLevelString}${refPart}`;
    } else {
        // Alcím generálása OSM tagek alapján egyéb helyiségekhez
        let extraInfo = "";
        if (p.amenity === 'vending_machine' && p.vending) {
            const vDict = { 'coffee': 'Kávé', 'drinks': 'Ital', 'sweets': 'Édesség', 'snack': 'Snack', 'food': 'Étel' };
            const types = p.vending.split(';');
            const translated = types.map(tKey => {
                const raw = tKey.trim();
                if (typeof t === 'function') {
                    const trans = t(`vending.${raw}`);
                    if (trans && trans !== `vending.${raw}`) return trans;
                }
                return vDict[raw] || raw;
            });
            extraInfo = translated.join(', ');
        } else if (p.operator) {
            extraInfo = p.operator; 
        }

        if (extraInfo) {
            document.getElementById('sheet-sub').innerText = `${lvlPrefix}: ${displayLevelString} | ${extraInfo}`;
        } else if (displayName === typeName) {
            document.getElementById('sheet-sub').innerText = `${lvlPrefix}: ${displayLevelString}`;
        } else {
            document.getElementById('sheet-sub').innerText = `${lvlPrefix}: ${displayLevelString} | ${typeName}`;
        }
    }

    const coordsContainer = document.getElementById('custom-pin-coords-container');
    const coordsText = document.getElementById('custom-pin-coords-text');
    if (coordsContainer && coordsText) {
        if (isCustomPin) {
            coordsText.innerText = `${Number(p._lat).toFixed(6)}, ${Number(p._lng).toFixed(6)}`;
            coordsContainer.style.display = 'block';
        } else {
            coordsContainer.style.display = 'none';
        }
    }

    const starBtn = document.getElementById('btn-favorite');
    if (starBtn) starBtn.style.display = (isBuildingFeat || isCustomPin) ? 'none' : 'flex';

    const isCampusPoiBtn = Boolean(p.isCampusPoi || feature.isCampusPoi);
    const nearbyBtn = document.querySelector('.btn-nearby');
    if (nearbyBtn) nearbyBtn.style.display = (isBuildingFeat || isCustomPin || isCampusPoiBtn) ? 'none' : 'flex';
    
    const dataContainer = document.getElementById('room-data-container');

    // --- 4.5 OSM POI ADATOK (Nyitvatartás, Weboldal) ---
    const poiContainer = document.getElementById('poi-details-container');
    const hoursRow = document.getElementById('poi-hours-row');
    const hoursText = document.getElementById('poi-hours-text');
    const webRow = document.getElementById('poi-website-row');
    const webLink = document.getElementById('poi-website-link');
    const bubiLiveEl = document.getElementById('poi-bubi-live');
    const bkkEl = document.getElementById('poi-bkk-departures');
    if (typeof _cancelBkkRequest === 'function') _cancelBkkRequest();
    if (bubiLiveEl) bubiLiveEl.style.display = 'none';
    if (bkkEl) { bkkEl.style.display = 'none'; bkkEl.innerHTML = ''; }
    if (!p.isCampusPoi && typeof clearSelectedCampusPoi === 'function') clearSelectedCampusPoi();
    
    let hasPoiData = false;

    // Weboldal kezelése
    const websiteUrl = p.website || p['contact:website'] || (roomData && roomData.website);
    if (websiteUrl) {
        webLink.href = websiteUrl.startsWith('http') ? websiteUrl : 'https://' + websiteUrl;
        webLink.innerText = websiteUrl.replace('https://', '').replace('http://', '').split('/')[0]; // Domain név kiírása
        webRow.style.display = 'flex';
        hasPoiData = true;
    } else {
        webRow.style.display = 'none';
    }

    // Nyitvatartás kezelése és értelmezése
    const openingHoursRaw = p.opening_hours || (roomData && roomData.opening_hours);
    if (openingHoursRaw) {
        const rawHours = escapeHTML(openingHoursRaw);
        let formattedHours = rawHours;
        let isOpenNowHtml = "";

        if (rawHours === '24/7') {
            const open247Text = typeof t === 'function' ? t('hours.open_24_7') : 'Nyitva (0-24)';
            const everydayText = typeof t === 'function' ? t('hours.everyday') : 'Mindennap nyitva';
            isOpenNowHtml = `<span class="status-open">${open247Text}</span><br>`;
            formattedHours = everydayText;
        } else {
            // Magyarítás/lokalizálás szótár az OSM napokhoz
            const daysDict = { 'Mo': 'Hétfő', 'Tu': 'Kedd', 'We': 'Szerda', 'Th': 'Csütörtök', 'Fr': 'Péntek', 'Sa': 'Szombat', 'Su': 'Vasárnap', 'off': 'Zárva', 'closed': 'Zárva' };
            
            // Szövegcsere az aktuális nyelvre
            for (const [dayKey, huFallback] of Object.entries(daysDict)) {
                let transDay = huFallback;
                if (typeof t === 'function') {
                    if (dayKey === 'off' || dayKey === 'closed') {
                        transDay = t('hours.closed');
                    } else {
                        transDay = t(`days.${dayKey}`) || huFallback;
                    }
                }
                formattedHours = formattedHours.replace(new RegExp(dayKey, 'g'), transDay);
            }
            // Sortörések beillesztése a pontosvesszőknél
            formattedHours = formattedHours.split(';').map(s => s.trim()).join('<br>');

            // EGYSZERŰ NYITVA TARTÁS ELLENŐRZŐ (Hétköznapi formátumokra)
            try {
                const now = new Date();
                const currentDayStr = ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'][now.getDay()];
                const currentMins = now.getHours() * 60 + now.getMinutes();
                
                // Megnézzük, szerepel-e a mai nap (vagy napköz) a stringben, és kinyerjük az időt (pl. 08:00-16:00)
                const timeMatch = rawHours.match(new RegExp(`(?:${currentDayStr}|Mo-Fr).*?(\\d{2}):(\\d{2})\\s*-\\s*(\\d{2}):(\\d{2})`));
                
                if (timeMatch) {
                    const startMins = parseInt(timeMatch[1]) * 60 + parseInt(timeMatch[2]);
                    const endMins = parseInt(timeMatch[3]) * 60 + parseInt(timeMatch[4]);
                    
                    if (currentMins >= startMins && currentMins <= endMins) {
                        const openText = typeof t === 'function' ? t('hours.open') : 'Nyitva';
                        isOpenNowHtml = `<span class="status-open">${openText}</span><br>`;
                    } else {
                        const closedText = typeof t === 'function' ? t('hours.closed') : 'Zárva';
                        isOpenNowHtml = `<span class="status-closed">${closedText}</span><br>`;
                    }
                }
            } catch (e) { /* Csendes hibakezelés */ }
        }

        hoursText.innerHTML = isOpenNowHtml + `<span style="opacity:0.8; font-size:13px;">${formattedHours}</span>`;
        hoursRow.style.display = 'flex';
        hasPoiData = true;
    } else {
        hoursRow.style.display = 'none';
    }

    poiContainer.style.display = hasPoiData ? 'flex' : 'none';
    
    const isAccessible = p.wheelchair === 'yes' || (roomData && (roomData.wheelchair === 'yes' || roomData.wheelchair === 'limited'));

    // Chipek (kapacitás, címkék, felszereltség, funkciók, akadálymentesség) dinamikus kirajzolása
    // Épületeknél (isBuildingFeat) NEM jelenik meg chip – az elevator/wifi/accessible tagek ott feleslegesek.
    renderRoomMeta(isBuildingFeat ? null : roomData, isBuildingFeat ? false : isAccessible);

    // --- LEÍRÁS ÉS FOTÓ GALÉRIA KEZELÉSE ---
    const noteEl = document.getElementById('room-note');
    const galleryContainer = document.getElementById('gallery-container');
    const galleryEl = document.getElementById('room-gallery');

    const curLang = (typeof APP_SETTINGS !== 'undefined' && APP_SETTINGS.language) || (typeof currentLanguage !== 'undefined' ? currentLanguage : 'hu');
    let noteText = getRoomNote(roomData);
    if (!noteText && p.note) {
        noteText = typeof p.note === 'object' ? (p.note[curLang] || p.note.hu || p.note.en || '') : String(p.note);
    }

    if (noteEl) {
        if (noteText && noteText.trim() !== "") {
            const escaped = escapeHTML(noteText.trim());
            const linked = escaped.replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1" target="_blank" rel="noopener noreferrer" style="color: var(--color-ui-active); text-decoration: underline; font-weight: 500;">$1</a>');
            noteEl.innerHTML = linked;
            noteEl.style.display = 'block';
        } else {
            noteEl.innerHTML = "";
            noteEl.style.display = 'none';
        }
    }
    
    const allImages = resolveFeatureImages(feature, roomData, isBuildingFeat, currentBuildingKey, displayName);

    if (galleryEl) {
        galleryEl.innerHTML = ""; 
        if (allImages.length > 0) {
            galleryEl._currentArtSrc = null;
            galleryEl._currentRenderToken = null;
            if (galleryContainer) galleryContainer.style.display = 'block';
            galleryEl.style.display = 'flex';
            allImages.forEach((url, idx) => {
                const img = document.createElement('img');
                img.src = url;
                img.className = 'gallery-img';
                img.draggable = false;
                img.onclick = () => {
                    if (_galleryMovedDistance > 8) return;
                    openImageViewer(allImages, idx);
                };
                galleryEl.appendChild(img);
            });
            setupGalleryCarousel(allImages.length);
        } else if (isDesktopSidePanel()) {
            // Kizárólag desktop nézetben (oldalsó panel), ha nincs saját fotó: SVG illusztráció a típusa alapján
            if (galleryContainer) galleryContainer.style.display = 'block';
            galleryEl.style.display = 'flex';
            setupGalleryCarousel(1);
            renderDefaultIllustration(galleryEl, feature, typeName, isBuildingFeat);
        } else {
            galleryEl._currentArtSrc = null;
            galleryEl._currentRenderToken = null;
            if (galleryContainer) galleryContainer.style.display = 'none';
            galleryEl.style.display = 'none';
            setupGalleryCarousel(0);
        }
    }

    const hasNote = Boolean(noteText && noteText.trim() !== "");
    const hasImages = Boolean(allImages.length > 0);
    const hasIllustration = Boolean(isDesktopSidePanel());
    const metaContainer = document.querySelector('.room-meta');
    const hasChips = Boolean(metaContainer && metaContainer.children.length > 0);

    // A Fő konténer láthatósága: ha BÁRMELYIK adat létezik
    if (roomData || hasPoiData || isAccessible || hasNote || hasImages || hasIllustration || hasChips) {
        dataContainer.style.display = 'block';
    } else {
        dataContainer.style.display = 'none';
    }

    // --- 5. MAGASSÁG-SZABÁLYOZÁS (SMART AUTO-HEIGHT) ---
    // Minden elem (beleértve a beltéri térképes épületeket is) a tartalomhoz igazított
    // automatikus magasságra (max 48% viewport) nyílik meg alapértelmezetten.
    const snaps = typeof _getSnapPoints === 'function' ? _getSnapPoints() : null;
    const targetState = (snaps && snaps.hasAuto) ? 'auto' : 'peek';
    const targetHeight = snaps ? snaps[targetState] : getAutoHeight();

    // Az információs panel (Sheet) végleges magasságának és nyitott állapotának azonnali beállítása
    const sheet = document.getElementById('bottom-sheet');
    const wasAlreadyOpen = sheet && sheet.classList.contains('open');

    // Nyitott panel esetén magasság- és tartalomváltó átmenet indítása
    if (wasAlreadyOpen && !(options && options.preserveScroll)) {
        sheet.style.transition = 'height 0.35s cubic-bezier(0.2, 0, 0, 1)';
        const scrollContent = document.getElementById('sheet-scroll-content');
        const headerText = document.querySelector('.header-text-wrapper');
        if (scrollContent) {
            scrollContent.classList.remove('sheet-content-swap');
            void scrollContent.offsetWidth; // Újraindítja a CSS animációt
            scrollContent.classList.add('sheet-content-swap');
            scrollContent.scrollTop = 0; // Visszaállítja a görgetést a tetejére
        }
        if (headerText) {
            headerText.classList.remove('sheet-content-swap');
            void headerText.offsetWidth;
            headerText.classList.add('sheet-content-swap');
        }
    }

    if (isDesktopSidePanel()) {
        sheet.style.height = '';
    } else {
        sheet.style.height = `${targetHeight}px`;
        // Állapot nyilvántartás frissítése
        _sheetState = targetState;
    }
    sheet.classList.add('open');
    sheet.classList.remove('sheet-full');

    // A kedvenc (csillag) gomb vizuális állapotának frissítése a jelenlegi elem alapján
    updateFavoriteUI(); 

    // A kiválasztott elem vizuális kiemelése (sárga keret) a térképen
    drawSelectedHighlight(feature);
    
    // Kamera mozgatása a célmagasság (targetHeight) alapján
    if (!skipFly && !isCustomPin) {
        smartFlyTo(feature, targetHeight);
    }
}

/**
 * Frissíti és átalakítja az alsó információs panelt (Bottom Sheet) útvonaltervezési (navigációs) nézetre.
 * Megjeleníti az útvonal összesített statisztikáit (idő, távolság), valamint egy interaktív,
 * lépésről lépésre követhető útvonaltervet (itinert).
 * @param {Object} targetFeature - A célpont GeoJSON térképeleme.
 * @param {Object} stats - Az útvonal statisztikái, jellemzően { time: szám, dist: szám } formátumban.
 * @param {Array<Object>} itinerary - Az útvonal lépéseit (szint, ikon, szöveg) tartalmazó tömb.
 * @param {Object} [sourceFeature] - A kiindulópont GeoJSON térképeleme.
 */
function updateSheetForNavigation(targetFeature, stats, itinerary, sourceFeature, opts = {}) {
    const sheet = document.getElementById('bottom-sheet');
    const header = document.querySelector('.sheet-header');
    
    // A panel fejlécének átállítása navigációs vizuális módba
    header.classList.add('nav-mode');

    const title = document.getElementById('sheet-title');
    const sub = document.getElementById('sheet-sub');
    const content = document.getElementById('sheet-scroll-content');
    
    /**
     * Belső segédfüggvény a térképelemek formázott és egységes megjelenítési nevének előállítására.
     * @param {Object} feat - A formázandó GeoJSON térképelem.
     * @returns {string} A formázott név.
     */
    const formatName = (feat) => {
        if (!feat || !feat.properties) return "Ismeretlen hely";
        const p = feat.properties;
        
        if (feat._isCustomPin || p._isCustomPin) {
            return typeof t === 'function' ? t('sheet.custom_pin_title') : 'Kijelölt pont';
        }

        const toiletInfo = getToiletInfo(feat);
        if (toiletInfo) {
            return toiletInfo.ref ? `${toiletInfo.name} • ${toiletInfo.ref}` : toiletInfo.name;
        }
        
        let name = formatFeatureName(feat, currentBuildingKey);
        let isPoi = false;
        let matchedPoiName = null;

        if (typeof POI_TYPES !== 'undefined') {
            for (const key in POI_TYPES) {
                if (POI_TYPES[key].filter(p)) {
                    matchedPoiName = POI_TYPES[key].name;
                    isPoi = true;
                    break;
                }
            }
        }

        // Ha nincs neve, vagy csak egy értelmetlen OSM azonosító szám
        if (!name || (!isNaN(name) && name.toString().length > 5)) {
            name = matchedPoiName || (typeof getHungarianType === 'function' ? getHungarianType(p) : "Hely");
        }

        // Csak akkor kap " terem" utótagot, ha ténylegesen terem (nem POI, nem automata, nem bejárat, nem épület stb.)
        const NON_ROOM_TYPES = new Set([
            'toilets', 'toilet', 'wc', 'stairs', 'staircase', 'elevator', 'lift',
            'corridor', 'hall', 'lobby', 'entrance', 'exit', 'shop', 'cafe',
            'restaurant', 'cafeteria', 'canteen', 'porter', 'reception',
            'cloakroom', 'vending', 'kitchen', 'passage', 'building', 'atrium'
        ]);
        const roomTag = typeof p.room === 'string' ? p.room.toLowerCase().trim() : '';
        const isActualRoom = !isPoi
            && !p.amenity && !p.shop && !p.vending && !p.entrance && !p.highway
            && !p.building && !p._isBuilding && !p._isCampusOverview
            && (p.indoor === 'room' || Boolean(roomTag))
            && (!roomTag || !NON_ROOM_TYPES.has(roomTag));

        const lower = name.toLowerCase();
        const alreadyHasType = lower.includes('terem') || lower.includes('labor') ||
                               lower.includes('előadó') || lower.includes('iroda') ||
                               lower.includes('tanszék') || lower.includes('könyvtár') ||
                               lower.includes('aula') || lower.includes('mosdó') ||
                               lower.includes('wc') || lower.includes('lépcső') ||
                               lower.includes('bejárat') || lower.includes('porta') ||
                               lower.includes('büfé') || lower.includes('automata') ||
                               lower.includes('mikró') || lower.includes('atm') ||
                               lower.includes('lift');

        // Csak a tényleges termek rövid szobaszámai (pl. "QBF11") kapják meg a " terem" végződést
        if (isActualRoom && !alreadyHasType && name.length < 20) name += " terem";
        
        return escapeHTML(name);
    };

    // A cél- és kiindulópont megjelenítési nevének meghatározása
    const targetName = formatName(targetFeature);
    const sourceName = sourceFeature ? formatName(sourceFeature) : (typeof t === 'function' ? (t('nav.selected_point') || "Kijelölt pont") : "Kijelölt pont");

    // --- 2. FEJLÉC (Header) ÉS ROUTE-KÁRTYA TARTALMÁNAK FRISSÍTÉSE ---
    const timeText = typeof t === 'function' ? t('nav.time_minutes', { time: stats.time }) : `${stats.time} perc`;
    const distText = typeof t === 'function' ? t('nav.dist_meters', { dist: stats.dist }) : `${stats.dist} m`;
    const viaText = typeof buildRouteSummarySubtitle === 'function'
        ? buildRouteSummarySubtitle(itinerary, sourceFeature, targetFeature)
        : '';
    const curMode = (typeof APP_SETTINGS !== 'undefined' && APP_SETTINGS.elevatorMode) ? APP_SETTINGS.elevatorMode : 'balanced';
    const modeOpt = (typeof NAV_MODE_OPTIONS !== 'undefined') ? NAV_MODE_OPTIONS.find(o => o.id === curMode) : null;
    const modeBadge = (curMode !== 'balanced' && modeOpt)
        ? `<span class="nav-mode-badge"><span class="material-symbols-outlined" style="font-size:16px;">${modeOpt.icon}</span></span>`
        : '';

    // Mobilon a sheet-header peek nézetben tömör összefoglalót mutat (desktopon CSS elrejti, ott a route-card fejléc látszik)
    title.innerHTML = `
        <div style="color:var(--text-main); font-size:22px; font-weight:800; letter-spacing:-0.4px; line-height:1.2;">
            ${timeText} <span style="font-size:14px; font-weight:600; color:var(--text-sub);">&bull; ${distText}</span>${modeBadge}
        </div>
    `;
    sub.innerHTML = viaText
        ? `<div style="font-size:13px; color:var(--text-sub); margin-top:2px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${escapeHTML(viaText)}</div>`
        : '';

    // --- 3. TARTALOM (Multi-route kártyák + kompakt grafikus timeline) ---
    document.getElementById('room-data-container').style.display = 'none';
    
    let itineraryDiv = document.getElementById('nav-itinerary');
    if (!itineraryDiv) {
        itineraryDiv = document.createElement('div');
        itineraryDiv.id = 'nav-itinerary';
        content.appendChild(itineraryDiv);
    }
    itineraryDiv.style.display = 'block';

    const routesToRender = (opts && Array.isArray(opts.routes) && opts.routes.length > 0)
        ? opts.routes
        : ((typeof NavPanel !== 'undefined' && Array.isArray(NavPanel.routes) && NavPanel.routes.length > 0 && opts && opts._fromSelectRoute)
            ? NavPanel.routes
            : [{ id: 'primary', stats, itinerary, sourceFeature, targetFeature, viaText }]);
    const selectedIdx = (typeof NavPanel !== 'undefined' && opts && opts._fromSelectRoute)
        ? NavPanel.selectedRouteIndex
        : 0;

    const shareTitle = typeof t === 'function' ? t('sheet.share_title') : 'Megosztás';
    const minRouteTime = Math.min(...routesToRender.map(r => (r.stats && Number(r.stats.time)) || 0).filter(v => v > 0));
    let html = `<div class="route-list">`;

    routesToRender.forEach((route, rIdx) => {
        const isSel = rIdx === selectedIdx;
        const rTime = typeof t === 'function' ? t('nav.time_minutes', { time: route.stats.time }) : `${route.stats.time} perc`;
        const rDist = typeof t === 'function' ? t('nav.dist_meters', { dist: route.stats.dist }) : `${route.stats.dist} m`;
        const speedCls = typeof getRouteSpeedClass === 'function' ? getRouteSpeedClass(route.stats.time, minRouteTime) : 'speed-fast';
        const rVia = route.viaText || (typeof buildRouteSummarySubtitle === 'function' ? buildRouteSummarySubtitle(route.itinerary, route.sourceFeature, route.targetFeature) : '');
        const rSourceName = route.sourceFeature ? formatName(route.sourceFeature) : sourceName;
        const rTargetName = route.targetFeature ? formatName(route.targetFeature) : targetName;

        html += `
            <div class="route-card${isSel ? ' is-selected' : ''}" data-route-index="${rIdx}">
                <div class="route-card-header" onclick="if (typeof NavPanel !== 'undefined') NavPanel.selectRoute(${rIdx})">
                    <div class="route-card-main">
                        <div class="route-card-top">
                            <span class="route-card-time ${speedCls}">${rTime}</span>
                            <span class="route-card-dot">&bull;</span>
                            <span class="route-card-dist">${rDist}</span>
                            ${isSel ? modeBadge : ''}
                        </div>
                        ${rVia ? `<div class="route-card-via">${escapeHTML(rVia)}</div>` : ''}
                    </div>
                    <div class="route-card-actions">
                        <button class="btn-icon route-card-share" type="button" onclick="event.stopPropagation(); shareCurrentState();" title="${escapeHTML(shareTitle)}" aria-label="${escapeHTML(shareTitle)}">
                            <span class="material-symbols-outlined">share</span>
                        </button>
                        ${rIdx === 0 ? `<button class="btn-icon route-card-close" type="button" onclick="event.stopPropagation(); clearRouteAndClose();" aria-label="${escapeHTML(typeof t === 'function' ? t('common.close') : 'Bezárás')}">
                            <span class="material-symbols-outlined">close</span>
                        </button>` : ''}
                    </div>
                </div>
                ${Array.isArray(route.warnings) && route.warnings.length > 0 ? `
                <div class="route-warnings">
                    ${route.warnings.map(w => `
                        <div class="route-warning-card">
                            <span class="material-symbols-outlined">${escapeHTML(w.icon || 'warning')}</span>
                            <span>${escapeHTML(w.text || '')}</span>
                        </div>
                    `).join('')}
                </div>` : ''}
                <div class="route-timeline">
                    <div class="timeline-step is-start" onclick="focusOnEndpoint('start')">
                        <div class="timeline-dot"><span class="material-symbols-outlined">trip_origin</span></div>
                        <span class="timeline-step-label">${rSourceName}</span>
                    </div>
        `;

        (route.itinerary || []).forEach(step => {
            const safeText = escapeHTML(step.text);
            const safeIcon = escapeHTML(step.icon);
            const safeLevel = escapeHTML(step.level);
            const safeBuilding = escapeHTML(step.building || '');
            html += `
                    <div class="timeline-step" onclick="focusOnRouteSegment(this.dataset.level, this.dataset.building || null)" data-level="${safeLevel}" data-building="${safeBuilding}">
                        <div class="timeline-dot"><span class="material-symbols-outlined">${safeIcon}</span></div>
                        <span class="timeline-step-label">${safeText}</span>
                    </div>
            `;
            if (step.warning && step.warning.text) {
                html += `
                    <div class="timeline-step-warning">
                        <div class="route-warning-card">
                            <span class="material-symbols-outlined">${escapeHTML(step.warning.icon || 'warning')}</span>
                            <span class="route-warning-text">${escapeHTML(step.warning.text)}</span>
                        </div>
                    </div>
                `;
            }
        });

        html += `
                    <div class="timeline-step is-end" onclick="focusOnEndpoint('end')">
                        <div class="timeline-dot"><span class="material-symbols-outlined">location_on</span></div>
                        <span class="timeline-step-label">${rTargetName}</span>
                    </div>
                </div>
            </div>
        `;
    });

    html += `</div><div style="height:8px;"></div>`;
    itineraryDiv.innerHTML = html;

    // A képgaléria elrejtése navigációs nézetben
    const galleryContainer = document.getElementById('gallery-container');
    if (galleryContainer) galleryContainer.style.display = 'none';
    const gallery = document.getElementById('room-gallery');
    if (gallery) gallery.style.display = 'none';

    // Lábléc (footer) elrejtése navigációs nézetben
    const footer = document.querySelector('.sheet-footer');
    if (footer) footer.style.display = 'none';
    
    // A panel megjelenítése és navigációs magasságba nyitása mobilon
    const wasOpen = sheet.classList.contains('open');
    sheet.classList.add('open');
    if (opts && opts._fromSelectRoute && wasOpen && (_sheetState === 'auto' || _sheetState === 'full') && typeof syncSheetHeight === 'function') {
        syncSheetHeight({ animate: true });
    } else if (typeof expandToNavHeight === 'function') {
        expandToNavHeight();
    } else {
        collapseToPeek();
    }

    if (!(opts && opts.silent) && !(typeof IS_EMBED_MODE !== 'undefined' && IS_EMBED_MODE) && typeof NavPanel !== 'undefined') {
        NavPanel.onRouteRendered(sourceFeature, targetFeature, stats, itinerary, opts);
    }
    if (typeof NavPanel !== 'undefined' && typeof NavPanel._observeRouteAlternatives === 'function') {
        NavPanel._observeRouteAlternatives();
    }
}

/**
 * Kameramozgatás és fókuszálás az adott útvonalszakaszra navigáció közben.
 * @param {number} segmentIndex - A fókuszálandó útvonalszakasz indexe.
 */
function focusOnRouteSegment(level, building = null) {
    if (!currentRoutePath || currentRoutePath.length === 0) return;

    const targetB = building ? String(building).toUpperCase() : null;
    const isOutdoorFocus = targetB === 'OUTDOOR';

    if (!isOutdoorFocus && targetB && targetB !== String(currentBuildingKey || '').toUpperCase() && typeof BUILDINGS !== 'undefined' && BUILDINGS[targetB]) {
        _preserveActiveRouteOnBuildingSwitch = true;
        pendingTargetLevel = level;
        changeBuilding(targetB, null, null, true, false);
    } else if (!isOutdoorFocus && level !== undefined && level !== null) {
        switchLevel(level);
    }

    const routePoints = [];
    currentRoutePath.forEach(key => {
        const parsed = parseScopedKey(key);
        if (isOutdoorFocus) {
            if (parsed.building === 'OUTDOOR') routePoints.push([parsed.lon, parsed.lat]);
        } else {
            const buildingMatch = !targetB || !parsed.building || parsed.building === targetB;
            if (buildingMatch && parsed.level === String(level)) {
                routePoints.push([parsed.lon, parsed.lat]);
            }
        }
    });

    if (!isOutdoorFocus) {
        // Ha az indulási pont ezen a szinten van, bevonjuk annak teljes kiterjedését is
        if (activeNavSource) {
            const sB = String(activeNavSource._buildingKey || (activeNavSource.properties && activeNavSource.properties._buildingKey) || '').toUpperCase();
            const sLevels = getLevelsFromFeature(activeNavSource);
            if ((!targetB || !sB || sB === targetB) && sLevels.includes(String(level))) {
                _addFeatureCoordsToBounds(activeNavSource, routePoints);
            }
        }

        // Ha az érkezési pont ezen a szinten van, bevonjuk annak teljes kiterjedését is
        if (activeNavTarget) {
            const tB = String(activeNavTarget._buildingKey || (activeNavTarget.properties && activeNavTarget.properties._buildingKey) || '').toUpperCase();
            const tLevels = getLevelsFromFeature(activeNavTarget);
            if ((!targetB || !tB || tB === targetB) && tLevels.includes(String(level))) {
                _addFeatureCoordsToBounds(activeNavTarget, routePoints);
            }
        }
    }

    const validPoints = routePoints.filter(p => Array.isArray(p) && p.length >= 2 && !isNaN(p[0]) && !isNaN(p[1]));
    if (validPoints.length === 0) return;

    const isMobile = window.innerWidth <= 600;
    const sheet = document.getElementById('bottom-sheet');
    let padding;
    if (isDesktopSidePanel()) {
        const panelW = sheet ? (sheet.getBoundingClientRect().width || 390) : 390;
        padding = { top: 80, bottom: 50, left: panelW + 45, right: 75 };
    } else {
        const currentSheetH = (sheet && sheet.classList.contains('open')) 
            ? Math.min(sheet.getBoundingClientRect().height, window.innerHeight * 0.45) 
            : ((typeof getPeekHeight === 'function') ? getPeekHeight() : 110);
        padding = { top: isMobile ? 120 : 75, bottom: currentSheetH + 30, left: 25, right: 60 };
    }

    const targetCam = typeof computeSafeRouteCamera === 'function'
        ? computeSafeRouteCamera(validPoints, padding, { minZoom: isOutdoorFocus ? 14.5 : 17.5, maxZoom: isOutdoorFocus ? 18.5 : 19.8, isSegment: true })
        : null;

    if (targetCam) {
        map.flyTo({
            center: targetCam.center,
            zoom: targetCam.zoom,
            duration: 800,
            essential: true
        });
    }
}

/**
 * Elindítja az útvonaltervezést (navigációt) úgy, hogy a jelenleg 
 * kiválasztott térképelem (selectedFeature) lesz a célpont.
 * Mivel az indulási pont (null), a rendszer egy későbbi interakciót vár annak megadására.
 */
function startNavigationToHere() { 
    if (!selectedFeature) return;
    const p = selectedFeature.properties || {};
    if (p._isBuilding || p._isCampusOverview || p.room === 'building' || p.building || selectedFeature._isBuilding) return;
    if (p._isOutsideCampus) {
        showToast(typeof t === 'function' ? t('toasts.pin_too_far_for_nav') : "A kijelölt pont túl messze van a folyosóktól az útvonaltervezéshez.");
        return;
    }
    if (typeof IS_EMBED_MODE !== 'undefined' && IS_EMBED_MODE) {
        setNavigationTarget(selectedFeature);
        startNavigation(selectedFeature, null);
        return;
    }
    NavPanel.open({
        source: makeMainEntranceEndpoint(currentBuildingKey),
        target: toNavEndpoint(selectedFeature),
        restoreFeature: selectedFeature
    });
}

function startNavigationFromHere() {
    if (!selectedFeature) return;
    const p = selectedFeature.properties || {};
    if (p._isBuilding || p._isCampusOverview || p.room === 'building' || p.building || selectedFeature._isBuilding) return;
    if (p._isOutsideCampus) {
        showToast(typeof t === 'function' ? t('toasts.pin_too_far_for_nav') : "A kijelölt pont túl messze van a folyosóktól az útvonaltervezéshez.");
        return;
    }
    NavPanel.open({
        source: toNavEndpoint(selectedFeature),
        target: null,
        activeField: 'target',
        focusInput: typeof isDesktopSidePanel === 'function' ? isDesktopSidePanel() : false,
        restoreFeature: selectedFeature
    });
}

/**
 * Vizuális kiemelést (sárga keretet/aurát) rajzol a kiválasztott térképelem köré.
 * Először törli a korábbi kiemeléseket, majd egy új GeoJSON réteget hoz létre 
 * a megadott elem geometriája alapján, alkalmazva a kiemelési stílusokat (szín, vastagság).
 * @param {Object} feature - A kiemelni kívánt GeoJSON térképelem.
 */
function drawSelectedHighlight(feature) {
    if (!_mapLayersInitialized) return;
    

    document.querySelectorAll('.selected-poi').forEach(el => el.classList.remove('selected-poi'));

    if (!feature || feature._isCustomPin || (feature.properties && feature.properties._isCustomPin)) {
        map.getSource('highlight-geojson').setData({ type: 'FeatureCollection', features: [] });
        return;
    }

    const p = feature.properties || {};
    const isBuildingFeat = p._isBuilding || p._isCampusOverview || p.room === 'building' || p.building || feature._isBuilding;

    // Épület esetén a teljes, eredeti geometriát használjuk a kiemeléshez
    let highlightFeature = feature;
    if (isBuildingFeat && typeof campusGeoJsonData !== 'undefined' && campusGeoJsonData && campusGeoJsonData.features) {
        const bKey = (p._buildingKey || p.key || p.code || p.ref || (typeof feature.id === 'string' && feature.id.replace(/^campus_/, '')) || '').toUpperCase();
        const found = campusGeoJsonData.features.find(f => {
            const k = (f.properties && (f.properties.key || f.properties.code || f.properties.ref || '')).toUpperCase();
            return (bKey && k === bKey) || f.id === feature.id;
        });
        if (found && found.geometry && found.geometry.type !== 'Point') {
            highlightFeature = {
                ...feature,
                geometry: found.geometry
            };
        }
    }

    const targetIdx = p._featureIndex;
    const targetRef = p.ref || p.name;

    let targetCoords = null;
    if (highlightFeature.geometry) {
        const c = (highlightFeature.geometry.type === "Point") 
            ? highlightFeature.geometry.coordinates 
            : (typeof turf !== 'undefined' && turf.centroid ? turf.centroid(highlightFeature).geometry.coordinates : null);
        if (c && c.length >= 2) {
            targetCoords = `${c[0].toFixed(6)},${c[1].toFixed(6)}`;
        }
    }

    let matchCount = 0;

    _roomIconMarkers.forEach(m => {
        const el = m.getElement();
        if (el && el.dataset) {
            const matchesIndex = targetIdx !== undefined && el.dataset.featureIndex == targetIdx;
            const matchesRef = targetRef && el.dataset.ref === targetRef;
            const matchesCoord = targetCoords && el.dataset.coords === targetCoords;
            if (matchesIndex || matchesRef || matchesCoord) {
                matchCount++;
                el.classList.add('selected-poi');
                const circle = el.querySelector('.poi-bg-circle');
                if (circle) circle.classList.add('selected-poi');
            }
        }
    });

    _poiMarkers.forEach(m => {
        const el = m.getElement();
        if (el && el.dataset) {
            const matchesIndex = targetIdx !== undefined && el.dataset.featureIndex == targetIdx;
            const matchesRef = targetRef && el.dataset.ref === targetRef;
            const matchesCoord = targetCoords && el.dataset.coords === targetCoords;
            if (matchesIndex || matchesRef || matchesCoord) {
                el.classList.add('selected-poi');
                const shape = el.querySelector('.poi-pin-shape');
                if (shape) shape.classList.add('selected-poi');
            }
        }
    });


    const data = highlightFeature.type === 'FeatureCollection' ? highlightFeature : { type: 'FeatureCollection', features: [highlightFeature] };
    map.getSource('highlight-geojson').setData(data);
    
    updateSelectedHighlight(currentLevel);
}

function updateSelectedHighlight(level) {
    if (!_mapLayersInitialized) return;
    
    const src = map.getSource('highlight-geojson');
    if (!src || !src._data || !src._data.features || src._data.features.length === 0) return;
    
    const feature = src._data.features[0];
    const feats = getLevelsFromFeature(feature);
    const visible = feats.length === 0 || feats.includes(level);
    
    if (map.getLayer('highlight-line')) map.setPaintProperty('highlight-line', 'line-opacity', visible ? 0.8 : 0);
    if (map.getLayer('highlight-circle')) map.setPaintProperty('highlight-circle', 'circle-stroke-opacity', visible ? 1 : 0);
}

/**
 * Bezárja az alsó információs panelt (Bottom Sheet) és visszaállítja a 
 * kiválasztással kapcsolatos térképi állapotokat (kiemelések, globális változók) 
 * az alaphelyzetükbe.
 */
function closeSheet() {
    if (IS_EMBED_MODE) {
        closeEmbedInfo();
        return;
    }

    if (typeof resetNearbyMenu === 'function') resetNearbyMenu();

    const header = document.querySelector('.sheet-header');
    if (header) header.classList.remove('nav-mode');
    const footer = document.querySelector('.sheet-footer');
    if (footer) footer.style.display = 'flex';

    const sheetEl = document.getElementById('bottom-sheet');
    if (sheetEl) {
        sheetEl.classList.remove('open');
        sheetEl.classList.remove('sheet-full');
        _sheetState = 'peek';
        setTimeout(() => {
            if (!sheetEl.classList.contains('open')) {
                sheetEl.style.height = '';
            }
        }, 350);
    }
    
    const galleryEl = document.getElementById('room-gallery');
    if (galleryEl) {
        galleryEl._currentArtSrc = null;
        galleryEl._currentRenderToken = null;
    }

    document.querySelectorAll('.selected-poi').forEach(el => el.classList.remove('selected-poi'));

    const coordsContainer = document.getElementById('custom-pin-coords-container');
    if (coordsContainer) coordsContainer.style.display = 'none';

    const starBtn = document.getElementById('btn-favorite');
    if (starBtn) starBtn.style.display = 'flex';

    const nearbyBtn = document.querySelector('.btn-nearby');
    if (nearbyBtn) nearbyBtn.style.display = 'flex';

    if (typeof clearCustomPin === 'function' && !(typeof NavPanel !== 'undefined' && typeof activeCustomPinFeature !== 'undefined' && NavPanel.isEndpointFeature(activeCustomPinFeature))) {
        clearCustomPin();
    }

    if (_mapLayersInitialized && map.getSource('highlight-geojson')) {
        map.getSource('highlight-geojson').setData({ type: 'FeatureCollection', features: [] });
    }
    _resetMapPadding();

    const wasBuilding = selectedFeature && (selectedFeature.properties?._isBuilding || selectedFeature.properties?._isCampusOverview || selectedFeature._isBuilding);
    let closedBuildingCenter = null;
    if (wasBuilding && selectedFeature.geometry) {
        try {
            if (selectedFeature.geometry.type === 'Point') {
                closedBuildingCenter = selectedFeature.geometry.coordinates;
            } else if (typeof turf !== 'undefined') {
                const c = turf.centroid(selectedFeature);
                closedBuildingCenter = c.geometry.coordinates;
            }
        } catch (e) {}
    }

    selectedFeature = null;
    if (typeof clearSelectedCampusPoi === 'function') clearSelectedCampusPoi();

    if (closedBuildingCenter && typeof map !== 'undefined' && map.easeTo) {
        const curCenter = map.getCenter();
        const dist = (typeof fastDistMeters === 'function') ? fastDistMeters(curCenter.lat, curCenter.lng, closedBuildingCenter[1], closedBuildingCenter[0]) : 0;
        if (dist < 350) {
            map.easeTo({ center: closedBuildingCenter, duration: 300 });
        }
    }

    updateBuildingSelectorUI();
    updateDynamicVisibility();

    _poiMarkers.forEach(m => {
        const el = m.getElement();
        if (el) {
            el.style.opacity = '1';
            el.style.filter = 'none';
            el.style.pointerEvents = 'auto';
            const shape = el.querySelector('.poi-pin-shape');
            if (shape) shape.style.transform = 'rotate(-45deg)';
        }
    });
}

function clearRouteDataOnly(opts = {}) {
    const keepPanel = Boolean(opts && opts.keepPanel);
    _resetMapPadding();
    if (_mapLayersInitialized) {
        if (map.getSource('route-geojson')) map.getSource('route-geojson').setData({ type: 'FeatureCollection', features: [] });
        if (map.getSource('highlight-geojson')) map.getSource('highlight-geojson').setData({ type: 'FeatureCollection', features: [] });
    }
    
    _clearRouteMarkers();
    _clearArrowMarkers();
    _clearPoiMarkers();
    activePoiCategory = null;
    
    const wasMulti = Boolean(_activeMultiBuildingRoute);
    activeRouteData = null;
    _activeMultiBuildingRoute = null;
    activeNavSource = null;
    activeNavTarget = null;
    currentRoutePath = [];
    if (wasMulti && typeof renderLevel === 'function' && geoJsonData) {
        renderLevel(currentLevel, false);
    }
    
    if (!keepPanel) {
        const input = document.getElementById('search-input');
        if (input) {
            input.placeholder = (typeof t === 'function' ? t('search.placeholder') : "Keress...");
            input.value = "";
        }
        updateRightButtonState();
    }

    const header = document.querySelector('.sheet-header');
    if (header && !keepPanel) header.classList.remove('nav-mode');

    const footer = document.querySelector('.sheet-footer');
    if (footer && !keepPanel) footer.style.display = 'flex'; 
    
    const btnTo = document.querySelector('.btn-nav-to');
    const btnFrom = document.querySelector('.btn-nav-from');
    if (btnTo) btnTo.style.display = 'flex';
    if (btnFrom) btnFrom.style.display = 'flex';
    
    const itinerDiv = document.getElementById('nav-itinerary');
    if (itinerDiv) itinerDiv.style.display = 'none';
    
    const roomData = document.getElementById('room-data-container');
    if (roomData && !keepPanel) roomData.style.display = 'block';
}

function clearRouteAndClose() {
    if (typeof NavPanel !== 'undefined' && NavPanel.phase === 'peek') {
        NavPanel.exitPeek();
        return;
    }
    if (typeof NavPanel !== 'undefined' && NavPanel.isActive()) {
        NavPanel.close({ restore: false });
        return;
    }
    clearRouteDataOnly();
    closeSheet();
}

let _searchSelectedIndex = -1;
let _searchEnterHandled = false;
let _searchUserNavigated = false;

function _getSelectableSearchResults() {
    const resultsDiv = document.getElementById('search-results');
    if (!resultsDiv || resultsDiv.style.display === 'none') return [];
    return Array.from(resultsDiv.querySelectorAll('.result-item')).filter(el => {
        return typeof el.onclick === 'function' && el.style.cursor !== 'default';
    });
}

function _updateSearchSelection(items) {
    items.forEach((item, idx) => {
        if (idx === _searchSelectedIndex) {
            item.classList.add('selected');
        } else {
            item.classList.remove('selected');
        }
    });
}

function handleSearchKeyDown(e) {
    const resultsDiv = document.getElementById('search-results');
    if (!resultsDiv || resultsDiv.style.display === 'none') return;
    
    const items = _getSelectableSearchResults();
    if (items.length === 0) return;

    if (e.key === 'ArrowDown') {
        e.preventDefault();
        _searchUserNavigated = true;
        if (_searchSelectedIndex < items.length - 1) {
            _searchSelectedIndex++;
        } else {
            _searchSelectedIndex = 0;
        }
        _updateSearchSelection(items);
        items[_searchSelectedIndex].scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        _searchUserNavigated = true;
        if (_searchSelectedIndex > 0) {
            _searchSelectedIndex--;
        } else {
            _searchSelectedIndex = items.length - 1;
        }
        _updateSearchSelection(items);
        items[_searchSelectedIndex].scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'Enter') {
        if (_searchSelectedIndex >= 0 && _searchSelectedIndex < items.length) {
            // Ha a felhasználó nem navigált a nyilakkal, hanem közvetlenül gépelés után nyomott Entert,
            // és a beírt kifejezés egy POI kategória (pl. "kávé", "mosdó", "wc"),
            // akkor engedjük tovább a handleSearch keyup eseményére a POI kategória térképes megjelenítéséhez:
            if (!_searchUserNavigated) {
                const term = (document.getElementById('search-input').value || '').trim().toLowerCase();
                let matchedPoiKey = null;
                if (typeof POI_TYPES !== 'undefined') {
                    for (const [key, config] of Object.entries(POI_TYPES)) {
                        if (config.aliases && config.aliases.some(alias => term.includes(alias))) {
                            matchedPoiKey = key;
                            break;
                        }
                    }
                }
                if (matchedPoiKey) {
                    return;
                }
            }
            e.preventDefault();
            _searchEnterHandled = true;
            items[_searchSelectedIndex].click();
        }
    } else if (e.key === 'Escape') {
        resultsDiv.style.display = 'none';
        _searchSelectedIndex = -1;
        _searchUserNavigated = false;
    }
}

/**
 * Eseménykezelő a felhasználói keresések feldolgozására.
 * Kezeli az Enter billentyűt és az élő keresési szűrést.
 */
let _searchDebounceTimer = null;

function handleSearch(e) {
    if (_searchEnterHandled) {
        _searchEnterHandled = false;
        return;
    }

    if (e && (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'Escape')) {
        return;
    }

    // Az Enter billentyű leütése azonnal lefut késleltetés nélkül
    if (e && e.key === 'Enter') {
        if (_searchDebounceTimer) {
            clearTimeout(_searchDebounceTimer);
            _searchDebounceTimer = null;
        }
        _executeSearch(e);
        return;
    }

    // Gépelés (autocomplete) esetén 180 ms debounce
    if (_searchDebounceTimer) {
        clearTimeout(_searchDebounceTimer);
    }
    _searchDebounceTimer = setTimeout(() => {
        _executeSearch(e);
    }, 180);
}

/**
 * Intelligently parses user input to detect geographic coordinates.
 * Supports "lat, lon" and "lon, lat" orders, comma/semicolon/whitespace delimiters.
 * @param {string} inputStr
 * @returns {{lat: number, lon: number, formatted: string}|null}
 */
function parseCoordinateInput(inputStr) {
    if (!inputStr || typeof inputStr !== 'string') return null;
    const trimmed = inputStr.trim();
    if (trimmed.length < 5) return null;

    // Remove degree symbols, cardinal letters N/S/E/W, parentheses, quotes
    const clean = trimmed.replace(/[°NSEWnsew()[\]'"]/g, ' ').trim();
    const parts = clean.split(/[,;\/\s]+/).filter(Boolean);
    if (parts.length !== 2) return null;

    if (!/^-?\d+(?:\.\d+)?$/.test(parts[0]) || !/^-?\d+(?:\.\d+)?$/.test(parts[1])) {
        return null;
    }

    const num1 = parseFloat(parts[0]);
    const num2 = parseFloat(parts[1]);
    if (isNaN(num1) || isNaN(num2)) return null;

    let lat, lon;
    // Budapest / Hungary bounding box heuristic:
    // Lat ~ 45.0 .. 49.5 (Budapest ~47.48)
    // Lon ~ 16.0 .. 23.5 (Budapest ~19.05)
    if (num1 >= 45.0 && num1 <= 49.5 && num2 >= 16.0 && num2 <= 23.5) {
        lat = num1;
        lon = num2;
    } else if (num2 >= 45.0 && num2 <= 49.5 && num1 >= 16.0 && num1 <= 23.5) {
        lat = num2;
        lon = num1;
    } else {
        // Fallback for general global coordinates: Lat [-90, 90], Lon [-180, 180]
        if (Math.abs(num1) <= 90 && Math.abs(num2) <= 180) {
            lat = num1;
            lon = num2;
        } else if (Math.abs(num2) <= 90 && Math.abs(num1) <= 180) {
            lat = num2;
            lon = num1;
        } else {
            return null;
        }
    }

    return {
        lat: Number(lat.toFixed(6)),
        lon: Number(lon.toFixed(6)),
        formatted: `${lat.toFixed(6)}, ${lon.toFixed(6)}`
    };
}

/**
 * Selects a parsed coordinate result from search, updates UI, and navigates.
 * @param {{lat: number, lon: number, formatted: string}} coordMatch
 */
function selectCoordinateResult(coordMatch) {
    const resultsDiv = document.getElementById('search-results');
    if (resultsDiv) resultsDiv.style.display = 'none';
    _searchSelectedIndex = -1;
    _searchUserNavigated = false;

    const input = document.getElementById('search-input');
    if (input) {
        input.value = coordMatch.formatted;
        if (typeof input.blur === 'function') input.blur();
    }
    updateRightButtonState();

    const targetLon = coordMatch.lon;
    const targetLat = coordMatch.lat;

    let targetBKey = null;
    if (typeof findCampusBuildingAt === 'function') {
        const b = findCampusBuildingAt(targetLon, targetLat, false);
        if (b && b.properties) {
            targetBKey = (b.properties.key || b.properties.code || b.properties.ref || "").toUpperCase();
        }
    }

    if (targetBKey && targetBKey !== currentBuildingKey && typeof changeBuilding === 'function' && typeof BUILDINGS !== 'undefined' && BUILDINGS[targetBKey]) {
        const targetZoom = (typeof BUILDINGS !== 'undefined' && BUILDINGS[targetBKey] && BUILDINGS[targetBKey].zoom) 
            ? BUILDINGS[targetBKey].zoom 
            : 19.0;
        const tempFeat = createCustomPinFeature(targetLon, targetLat, targetBKey, null, null);
        dropCustomPinMarker(tempFeat);
        moveCameraToSafeView(targetLon, targetLat, targetZoom, 750);

        pendingCustomPin = { lon: targetLon, lat: targetLat, lvl: null, near: null, skipFly: true };
        changeBuilding(targetBKey, null, null, true);
    } else {
        handleCoordinateSelection(targetLon, targetLat);
    }
}

/**
 * Összegyűjti és rangsorolja a keresési találatokat (épületek, helyi és más épületek).
 * @param {string} term
 * @returns {Array<Object>}
 */
function collectSearchHits(term) {
    if (!term || term.length < 1) return [];
    const buildingHits = searchCampusBuildings(term);
    const localHits = term.length >= 2 ? smartFilter(term) : [];
    const otherHits = term.length >= 2 ? searchOtherBuildings(term) : [];
    return mergeSearchResults(localHits, otherHits, buildingHits);
}

/**
 * Létrehoz egy megjeleníthető DOM sort (.result-item) egy keresési találathoz.
 * @param {Object} hit
 * @returns {HTMLDivElement}
 */
function buildSearchResultRow(hit) {
    const div = document.createElement('div');
    div.className = 'result-item';

    const displayName = hit._isBuilding
        ? (hit.properties.name || `${hit._buildingKey} épület`)
        : (formatFeatureName(hit.properties, hit._buildingKey) || "???");
    const rawLvl = getLevelsFromFeature(hit)[0] || hit.properties.level || "?";
    const lvl = hit.properties['level:ref'] || (hit._isLocal && typeof levelAliases !== 'undefined' && levelAliases[rawLvl]) || rawLvl;

    let levelBadge = "";
    const tagBadge = hit._matchedTag
        ? ` · <span class="material-symbols-outlined" style="font-size:13px; vertical-align:text-bottom; margin-right:2px; opacity:0.85;">${hit._matchedTagIcon}</span>${escapeHTML(hit._matchedTag)}`
        : "";
    if (hit._isBuilding) {
        const bType = typeof t === 'function' ? t('types.building', 'Épület') : 'Épület';
        levelBadge = `(${bType})`;
        div.innerHTML = `<span class="material-symbols-outlined" style="font-size:16px; vertical-align:text-bottom; margin-right:5px; opacity:0.8;">apartment</span>${escapeHTML(displayName)} <span style="opacity:0.6; font-size:12px; margin-left:5px;">${levelBadge}</span>`;
    } else if (hit._isLocal) {
        levelBadge = typeof t === 'function' ? t('search.level_badge', { level: escapeHTML(lvl) }) : `(Szint: ${escapeHTML(lvl)})`;
        div.innerHTML = `${escapeHTML(displayName)} <span style="opacity:0.6; font-size:12px; margin-left:5px;">${levelBadge}${tagBadge}</span>`;
    } else {
        const bName = getBuildingName(hit._buildingKey);
        const rawBadge = typeof t === 'function' ? t('search.level_badge', { level: escapeHTML(lvl) }) : `Szint: ${escapeHTML(lvl)}`;
        levelBadge = `(${escapeHTML(bName)}, ${rawBadge.replace(/^\(|\)$/g, '')})`;
        div.innerHTML = `${escapeHTML(displayName)} <span style="opacity:0.6; font-size:12px; margin-left:5px;">${levelBadge}${tagBadge}</span>`;
    }
    div._displayName = displayName;
    if (div.dataset) div.dataset.displayName = displayName;
    return div;
}

function _executeSearch(e) {
    // A keresett kifejezés kinyerése és a felesleges szóközök eltávolítása
    const term = (e && e.target && e.target.value !== undefined) ? e.target.value.trim() : (document.getElementById('search-input')?.value || '').trim();
    const resultsDiv = document.getElementById('search-results');
    
    // ==========================================
    // 1. RÉSZ: ENTER BILLENTYŰ LEÜTÉSÉNEK KEZELÉSE
    // ==========================================
    if (e && e.key === 'Enter') {
        // --- 0. Prioritás: Koordináta-alapú közvetlen ugrás ---
        const coordMatch = typeof parseCoordinateInput === 'function' ? parseCoordinateInput(term) : null;
        if (coordMatch) {
            selectCoordinateResult(coordMatch);
            return;
        }
        
        // --- 1. Prioritás: Generikus kategóriák (POI) kiemelése ---
        const lowerTerm = term.toLowerCase();
        let matchedPoiKey = null;
        
        for (const [key, config] of Object.entries(POI_TYPES)) {
            if (config.aliases && config.aliases.some(alias => lowerTerm.includes(alias))) {
                matchedPoiKey = key;
                break;
            }
        }

        if (matchedPoiKey) {
            showPoiCategory(matchedPoiKey); 
            resultsDiv.style.display = 'none'; 
            _searchSelectedIndex = -1;
            updateRightButtonState();
            return;
        }

        // --- 2. Prioritás: Épületek, Helyi és Globális térképelemek keresése ---
        const buildingHits = searchCampusBuildings(term);
        const localHits = smartFilter(term); 
        const otherHits = searchOtherBuildings(term);
        const allHits = mergeSearchResults(localHits, otherHits, buildingHits);

        if (allHits.length > 0) {
            const topHit = allHits[0];
            resultsDiv.style.display = 'none'; 
            _searchSelectedIndex = -1;
            _searchUserNavigated = false;

            if (topHit._isBuilding) {
                const val = topHit.properties.name || (typeof getBuildingName === 'function' ? getBuildingName(topHit._buildingKey) : `${topHit._buildingKey} épület`);
                document.getElementById('search-input').value = val;
                updateRightButtonState();

                let bFeature = null;
                if (campusGeoJsonData && campusGeoJsonData.features) {
                    bFeature = campusGeoJsonData.features.find(f => {
                        const k = (f.properties && (f.properties.key || f.properties.code || f.properties.ref || "")).toUpperCase();
                        return k === topHit._buildingKey.toUpperCase() || f.id === topHit.id;
                    });
                }
                if (!bFeature) {
                    bFeature = {
                        id: topHit.id,
                        type: "Feature",
                        properties: {
                            key: topHit._buildingKey,
                            code: topHit._buildingKey,
                            ref: topHit._buildingKey,
                            name: topHit.properties.name,
                            hasIndoor: topHit._hasIndoor,
                            _isBuilding: true,
                            _isCampusOverview: true
                        }
                    };
                }
                handleCampusBuildingClick(bFeature);
                return;
            } else if (topHit._isLocal) {
                openSheet(topHit);
                const val = formatFeatureName(topHit.properties, topHit._buildingKey) || term;
                document.getElementById('search-input').value = val;
                updateRightButtonState();
                return; 
            } else {
                // Közvetlen épületváltás a célteremhez megerősítő kérdés nélkül!
                const val = formatFeatureName(topHit.properties, topHit._buildingKey) || term;
                document.getElementById('search-input').value = val;
                updateRightButtonState();
                const autoTerm = getCanonicalRoomCode(topHit.properties, topHit._buildingKey) || topHit.properties.ref || topHit.properties.name || term;
                changeBuilding(topHit._buildingKey, autoTerm, topHit.id);
                return;
            }
        }

        // --- 3. Ha végképp semmi ---
        showToast(typeof t === 'function' ? t('toasts.no_search_results') : "Nincs találat erre a kifejezésre.");
        return; 
    }

    // ==========================================
    // 2. RÉSZ: GÉPELÉS KÖZBENI JAVASLATOK (AUTOCOMPLETE)
    // ==========================================
    
    // Az előző javaslatok törlése a tiszta újrarendereléshez
    resultsDiv.innerHTML = '';
    _searchSelectedIndex = -1;
    _searchUserNavigated = false;
    let hasResults = false;

    // Ha a felhasználó kiürítette a mezőt (pl. Backspace), elrejtjük a listát
    if (term.length < 1) { 
        resultsDiv.style.display = 'none'; 
        _searchSelectedIndex = -1;
        _searchUserNavigated = false;
        updateRightButtonState();
        return; 
    }

    // Koordináta-alapú kiemelt találat az autocomplete elején
    const coordMatch = typeof parseCoordinateInput === 'function' ? parseCoordinateInput(term) : null;
    if (coordMatch) {
        const div = document.createElement('div');
        div.className = 'result-item coord-result-item';

        let buildingBadge = "";
        const targetB = typeof findCampusBuildingAt === 'function' ? findCampusBuildingAt(coordMatch.lon, coordMatch.lat, false) : null;
        if (targetB && targetB.properties) {
            const bName = targetB.properties.name || (typeof getBuildingName === 'function' ? getBuildingName(targetB.properties.key) : `${targetB.properties.key} épület`);
            buildingBadge = `(${escapeHTML(bName)})`;
        } else {
            const distCampus = typeof fastDistMeters === 'function' ? fastDistMeters(coordMatch.lat, coordMatch.lon, 47.478, 19.057) : 0;
            if (distCampus > 2500) {
                buildingBadge = `(${typeof t === 'function' ? (t('sheet.outside_campus') || 'BME területén kívül') : 'BME területén kívül'})`;
            } else {
                buildingBadge = `(${typeof t === 'function' ? (t('search.coord_badge') || 'Térképi pont') : 'Térképi pont'})`;
            }
        }

        const titleText = typeof t === 'function' ? t('search.coord_result_title', { coords: coordMatch.formatted }) : `Koordináta: ${coordMatch.formatted}`;
        div.innerHTML = `<span class="material-symbols-outlined coord-icon">my_location</span><span>${escapeHTML(titleText)}</span> <span style="opacity:0.6; font-size:12px; margin-left:6px;">${buildingBadge}</span>`;

        div.onclick = () => {
            selectCoordinateResult(coordMatch);
        };
        div.addEventListener('mouseenter', () => {
            const currentItems = _getSelectableSearchResults();
            _searchSelectedIndex = currentItems.indexOf(div);
            _searchUserNavigated = true;
            _updateSearchSelection(currentItems);
        });

        resultsDiv.appendChild(div);
        hasResults = true;
    }

    // --- Autocomplete Találatok (Épületek, Helyi és Más Épületek) ---
    if (term.length >= 1) {
        const allHits = collectSearchHits(term);

        if (allHits.length > 0) {
            // A találati listát 7 legrelevánsabb elemre korlátozzuk
            allHits.slice(0, 7).forEach(hit => {
                const div = buildSearchResultRow(hit);
                const displayName = div._displayName || (div.dataset && div.dataset.displayName) || "???";
                
                // Kattintás esemény egy specifikus javaslatra: Fókuszálás, panel megnyitása és lista elrejtése
                div.onclick = () => { 
                    resultsDiv.style.display = 'none'; 
                    _searchSelectedIndex = -1;
                    _searchUserNavigated = false;
                    document.getElementById('search-input').value = displayName; 
                    updateRightButtonState();

                    if (hit._isBuilding) {
                        let bFeature = null;
                        if (campusGeoJsonData && campusGeoJsonData.features) {
                            bFeature = campusGeoJsonData.features.find(f => {
                                const k = (f.properties && (f.properties.key || f.properties.code || f.properties.ref || "")).toUpperCase();
                                return k === hit._buildingKey.toUpperCase() || f.id === hit.id;
                            });
                        }
                        if (!bFeature) {
                            bFeature = {
                                id: hit.id,
                                type: "Feature",
                                properties: {
                                    key: hit._buildingKey,
                                    code: hit._buildingKey,
                                    ref: hit._buildingKey,
                                    name: hit.properties.name,
                                    hasIndoor: hit._hasIndoor,
                                    _isBuilding: true,
                                    _isCampusOverview: true
                                }
                            };
                        }
                        handleCampusBuildingClick(bFeature);
                        return;
                    }

                    if (hit._isLocal) {
                        openSheet(hit); 
                    } else {
                        // Közvetlen épületváltás a célteremhez megerősítő kérdés nélkül!
                        const autoTerm = getCanonicalRoomCode(hit.properties, hit._buildingKey) || hit.properties.ref || hit.properties.name || displayName;
                        changeBuilding(hit._buildingKey, autoTerm, hit.id);
                    }
                };
                div.addEventListener('mouseenter', () => {
                    const currentItems = _getSelectableSearchResults();
                    _searchSelectedIndex = currentItems.indexOf(div);
                    _searchUserNavigated = true;
                    _updateSearchSelection(currentItems);
                });
                resultsDiv.appendChild(div);
                hasResults = true;
            });
        }
    }

    // A javaslatokat tartalmazó konténer (div) megjelenítése vagy elrejtése a találatok függvényében
    if (hasResults) {
        resultsDiv.style.display = 'block';
        const currentItems = _getSelectableSearchResults();
        if (currentItems.length > 0) {
            _searchSelectedIndex = 0;
            _searchUserNavigated = false;
            _updateSearchSelection(currentItems);
        } else {
            _searchSelectedIndex = -1;
            _searchUserNavigated = false;
        }
    } else {
        resultsDiv.style.display = 'none';
        _searchSelectedIndex = -1;
        _searchUserNavigated = false;
    }

    // A jobb oldali akciógomb (Törlés X vagy Beállítások) aktuális állapotának szinkronizálása
    updateRightButtonState();
}

// === KERESŐSÁV UI LOGIKA ===

/**
 * Kezeli a keresőmező fókuszba kerülésének eseményét.
 * Lecseréli a bal oldali ikont egy vissza nyílra, kattinthatóvá teszi,
 * és megjeleníti a kedvencek listáját, ha a mező még üres.
 */
function handleSearchFocus() {
    dismissAnnouncementPill();
    loadSearchIndex(); // Aszinkron előtöltés a kereső fókuszba kerülésekor
    const leftIcon = document.getElementById('search-left-icon');
    
    // Bal oldali ikon cseréje nyílra a navigációs visszajelzéshez
    leftIcon.innerText = 'arrow_back';
    
    // Az ikon interaktívvá (kattinthatóvá) tétele a CSS osztály hozzáadásával
    leftIcon.classList.add('clickable');
    
    // Fókuszba kerüléskor a kedvencek listájának automatikus megjelenítése
    showFavoritesInSearch();
}

/**
 * Kezeli a keresőmező fókuszának elvesztését (blur).
 * Kis késleltetéssel állítja vissza az eredeti kereső ikont, hogy
 * a vissza nyílra történő kattintás eseménye még sikeresen lefuthessen.
 */
function handleSearchBlur() {
    // Időzítés alkalmazása szükséges, különben a DOM azonnali újrarenderelése
    // megakadályozza a 'click' esemény lefutását az ikonon.
    setTimeout(() => {
        const leftIcon = document.getElementById('search-left-icon');
        leftIcon.innerText = 'search';
        leftIcon.classList.remove('clickable');
    }, 150);
}

/**
 * Kezeli a bal oldali (vissza) ikonra történő kattintást.
 * Eltávolítja a fókuszt a keresőmezőről, elrejti a találati/POI listát, 
 * és bezárja a virtuális billentyűzetet mobileszközökön.
 */
function handleSearchLeftClick() {
    // A találati lista és a POI grid azonnali elrejtése
    _searchSelectedIndex = -1;
    _searchUserNavigated = false;
    document.getElementById('search-results').style.display = 'none';
    
    // A fókusz eltávolítása az input mezőről (blur esemény kiváltása)
    document.getElementById('search-input').blur();
}

/**
 * Frissíti a jobb oldali akciógomb állapotát és ikonját a keresőmező
 * tartalmának függvényében.
 * Ha van beírt szöveg, törlő (close) gombbá alakul, ha nincs,
 * akkor a beállítások (tune) gombként funkcionál.
 */
function updateRightButtonState() {
    const input = document.getElementById('search-input');
    const btn = document.getElementById('btn-right-action');
    if (!btn || !input) return;
    const icon = btn.querySelector('span');
    const hasText = Boolean(input.value && input.value.length > 0);
    const wrapper = document.getElementById('search-wrapper');
    if (wrapper) wrapper.classList.toggle('search-has-text', hasText);

    if (hasText) {
        // Törlés mód aktiválása: a mezőben van tartalom
        if (icon) icon.innerText = 'close';
        btn.classList.add('active-mode'); // A vizuális stílust a CSS kezeli
    } else {
        // Beállítások mód aktiválása: a mező üres
        if (icon) icon.innerText = 'tune';
        btn.classList.remove('active-mode');
    }
}

/**
 * Kezeli a jobb oldali akciógombra történő kattintást vagy érintést.
 * Törlő módban kiüríti a keresőmezőt a fókusz megtartása mellett,
 * beállítások módban pedig megnyitja a beállítások modális ablakát.
 *
 * @param {Event} e - A kattintást vagy érintést kiváltó DOM esemény.
 */
function handleRightAction(e) {
    const input = document.getElementById('search-input');
    
    if (input.value.length > 0) {
        // --- TÖRLÉS MÓD ---
        
        // Alapértelmezett böngésző-esemény megakadályozása
        // ne vegye el a fókuszt az input mezőtől. Így a billentyűzet nyitva marad.
        e.preventDefault(); 
        
        // Mező tartalmának törlése
        input.value = '';

        // POI markerek eltávolítása a térképről a keresés törlésekor
        _clearPoiMarkers();
        activePoiCategory = null;
        
        // A gomb állapotának visszaállítása alapértelmezettre (tune ikon)
        updateRightButtonState(); 
        
        // A találati lista elrejtése és a kedvencek manuális újratöltése az üres állapothoz
        _searchSelectedIndex = -1;
        _searchUserNavigated = false;
        document.getElementById('search-results').style.display = 'none';
        showFavoritesInSearch(); 
        
    } else {
        // --- BEÁLLÍTÁSOK MÓD ---
        
        // Ebben az esetben kívánatos a fókusz elvesztése, mivel egy új
        // modális ablak kerül előtérbe.
        toggleSettings();
    }
}


/**
 * Kiszűri a megadott típusú POI-kat a jelenlegi térképadatokból,
 * és meghatározza a pontos koordinátáikat (Node vagy Centroid).
 * @param {string} typeKey - A POI_TYPES-ban definiált kulcs (pl. 'coffee', 'atm')
 */
function getPoiPositions(typeKey) {
    const config = POI_TYPES[typeKey];
    if (!config || !geoJsonData) return [];

    const positions = [];

    geoJsonData.features.forEach(feature => {
        if (config.filter(feature.properties)) {
            let coords;

            if (feature.geometry.type === 'Point') {
                coords = [feature.geometry.coordinates[0], feature.geometry.coordinates[1]];
            } else if (feature.geometry.type === 'Polygon' || feature.geometry.type === 'MultiPolygon') {
                try {
                    const centroid = turf.centroid(feature);
                    coords = [centroid.geometry.coordinates[0], centroid.geometry.coordinates[1]];
                } catch (e) {
                    console.error("Hiba a centroid számításnál:", e);
                    return;
                }
            }

            if (coords) {
                positions.push({
                    coords: coords,
                    feature: feature,
                    config: config
                });
            }
        }
    });

    return positions;
}

/**
 * POI keresés indítása az aktuális vagy a többi szinten.
 * @param {string} typeKey - A keresett POI kategória kulcsa.
 */
function showPoiCategory(typeKey) {
    activePoiCategory = typeKey; // Eltároljuk az aktív keresési állapotot

    const allPois = getPoiPositions(typeKey);
    
    // --- HIBAKEZELÉS: Ha egyáltalán nincs ilyen POI az épületben ---
    if (allPois.length === 0) {
        const poiName = typeof getPoiName === 'function' ? getPoiName(typeKey) : (POI_TYPES[typeKey] ? POI_TYPES[typeKey].name : typeKey);
        const currentBName = getBuildingName(currentBuildingKey);
        showToast(typeof t === 'function' ? t('toasts.poi_not_in_building', { poi: poiName.toLowerCase(), building: currentBName }) : `Nincs ${poiName.toLowerCase()} a(z) ${currentBName}-ben!`);
        
        activePoiCategory = null;
        
        const input = document.getElementById('search-input');
        if (input) {
            input.value = '';
            input.blur();
        }
        if (typeof updateRightButtonState === 'function') updateRightButtonState();
        
        return;
    }

    const poisOnCurrentFloor = allPois.filter(poi => {
        const lvls = getLevelsFromFeature(poi.feature);
        return lvls.includes(currentLevel);
    });

    if (poisOnCurrentFloor.length > 0) {
        renderActivePoiCategory(currentLevel);
    } else {
        const mapCenter = map.getCenter();
        const centerPt = turf.point([mapCenter.lng, mapCenter.lat]);
        
        let closestPoi = null;
        let minDist = Infinity;

        allPois.forEach(poi => {
            const poiPt = turf.point([poi.coords[0], poi.coords[1]]);
            const dist = turf.distance(centerPt, poiPt);
            
            if (dist < minDist) {
                minDist = dist;
                closestPoi = poi;
            }
        });

        if (closestPoi) {
            const poiLvls = getLevelsFromFeature(closestPoi.feature);
            let targetLvl = poiLvls[0] || "0";
            
            if (poiLvls.length > 1) {
                const currentNum = parseFloat(currentLevel) || 0;
                let minDiff = Infinity;
                
                poiLvls.forEach(l => {
                    const lNum = parseFloat(l) || 0;
                    const diff = Math.abs(currentNum - lNum);
                    if (diff < minDiff) {
                        minDiff = diff;
                        targetLvl = l;
                    }
                });
            }
            
            const displayLvl = levelAliases[targetLvl] || targetLvl;
            showToast(typeof t === 'function' ? t('toasts.poi_switch_level', { level: displayLvl }) : `Nincs ezen a szinten. Átváltás a(z) ${displayLvl}. szintre...`);
            
            switchLevel(targetLvl);
            
            setTimeout(() => {
                 smartFlyTo(closestPoi.feature);
            }, 300);
        }
    }
}

/**
 * Kirajzolja a térképre az aktív kategóriába és adott szinthez tartozó POI markereket.
 * @param {string} typeKey - A POI kategória azonosítója.
 */
function renderActivePoiCategory(level) {
    if (!activePoiCategory) return;
    _clearPoiMarkers();

    const allPois = getPoiPositions(activePoiCategory);
    
    const poisOnLevel = allPois.filter(poi => {
        const lvls = getLevelsFromFeature(poi.feature);
        return lvls.includes(level);
    });

    poisOnLevel.forEach(poi => renderPoiMarker(poi));

    if (poisOnLevel.length > 0) {
        const lons = poisOnLevel.map(p => p.coords[0]);
        const lats = poisOnLevel.map(p => p.coords[1]);
        map.fitBounds(
            [[Math.min(...lons), Math.min(...lats)], [Math.max(...lons), Math.max(...lats)]],
            { padding: { top: 50, bottom: 100, left: 50, right: 50 }, maxZoom: 20, animate: true, duration: 800 }
        );
    }
}

/**
 * Létrehozza a térképi markert és regisztrálja a kattintás eseményt.
 * @param {Object} poiItem - A megjelenítendő POI elem adatai.
 */
function renderPoiMarker(poi) {
    const { coords, feature, config } = poi;

    const el = document.createElement('div');
    el.className = 'poi-marker poi-marker-container';
    el.dataset.poiMarker = "true";
    if (feature.properties && feature.properties._featureIndex !== undefined) {
        el.dataset.featureIndex = feature.properties._featureIndex;
    }
    if (coords && coords.length >= 2) {
        el.dataset.coords = `${coords[0].toFixed(6)},${coords[1].toFixed(6)}`;
    }
    el.style.pointerEvents = 'auto';
    el.style.cursor = 'pointer';
    
    el.innerHTML = `
        <div class="poi-pin-shape" style="background-color: ${config.color}; pointer-events: auto; cursor: pointer;">
            <span class="material-symbols-outlined">${config.icon}</span>
        </div>
    `;

    const marker = new maplibregl.Marker({ element: el, anchor: 'bottom' })
        .setLngLat([coords[0], coords[1]])
        .addTo(map);

    // Szülő container (maplibregl-marker) pointer-events beállítása expliciten
    const parentContainer = marker.getElement();
    if (parentContainer) {
        parentContainer.style.pointerEvents = 'auto';
        parentContainer.style.cursor = 'pointer';
    }

    const handlePointerDown = (e) => {
        e.stopPropagation();
    };

    const handleClick = (e) => {
        e.stopPropagation();
        if (e.cancelable) e.preventDefault();

        openSheet(feature);
        smartFlyTo(feature);

        _poiMarkers.forEach(m => {
            const mEl = m.getElement();
            if (mEl) {
                if (m === marker) {
                    mEl.style.opacity = '0';
                    mEl.style.pointerEvents = 'none';
                } else {
                    mEl.style.opacity = '0.4';
                    mEl.style.filter = 'grayscale(50%)';
                    mEl.style.pointerEvents = 'auto';
                    const shape = mEl.querySelector('.poi-pin-shape');
                    if (shape) shape.style.transform = 'rotate(-45deg) scale(0.85)';
                }
            }
        });
    };

    el.addEventListener('pointerdown', handlePointerDown);
    el.addEventListener('click', handleClick);

    _poiMarkers.push(marker);
}

// === CUSTOM PIN & NAV ENDPOINT SUBSYSTEM (#1 & #6) ===

/**
 * Creates a normalized navigation endpoint model for uniform routing handling.
 * @param {Object} feature - GeoJSON feature or custom pin object.
 * @returns {Object|null}
 */
function isMainEntranceFeature(feature) {
    return Boolean(feature && (feature.id === 'main_entrance_virtual' || (feature.properties && feature.properties._isMainEntranceVirtual)));
}

function makeMainEntranceEndpoint(buildingKey = currentBuildingKey) {
    const b = String(buildingKey || currentBuildingKey || '').toUpperCase();
    const isAcc = typeof APP_SETTINGS !== 'undefined' && APP_SETTINGS.elevatorMode === 'wheelchair';
    const bName = typeof getBuildingName === 'function' ? getBuildingName(b) : `${b} épület`;
    const name = typeof t === 'function'
        ? t(isAcc ? 'nav_panel.main_entrance_accessible' : 'nav_panel.main_entrance')
        : (isAcc ? 'Akadálymentes főbejárat' : 'Főbejárat');
    return {
        kind: 'main_entrance',
        type: 'main_entrance',
        id: `main_entrance:${b}`,
        name,
        subTitle: bName,
        buildingKey: b,
        level: null,
        lat: mainEntranceNode ? mainEntranceNode.lat : undefined,
        lng: mainEntranceNode ? mainEntranceNode.lon : undefined,
        feature: null,
        remote: null,
        isCustomPin: false,
        icon: isAcc ? 'accessible' : 'door_front'
    };
}

function makeBuildingEndpoint(hit) {
    if (!hit) return null;
    const p = hit.properties || {};
    const b = String(hit._buildingKey || p._buildingKey || p.code || p.key || p.ref || '').toUpperCase();
    const bName = (typeof getBuildingName === 'function' && b) ? getBuildingName(b) : (p.name || `${b} épület`);
    const hasIndoor = Boolean(p.hasIndoor === true || p.hasIndoor === 'true' || (typeof BUILDINGS !== 'undefined' && BUILDINGS[b]));
    let lat, lng;
    if (Array.isArray(p.center) && p.center.length >= 2) {
        lng = p.center[0];
        lat = p.center[1];
    } else if (hit.geometry && hit.geometry.type === 'Point') {
        lng = hit.geometry.coordinates[0];
        lat = hit.geometry.coordinates[1];
    } else if (hit.geometry && typeof turf !== 'undefined' && turf.centroid) {
        try {
            const c = turf.centroid(hit).geometry.coordinates;
            lng = c[0];
            lat = c[1];
        } catch (e) {}
    }
    return {
        kind: hasIndoor ? 'main_entrance' : 'outdoor',
        type: hasIndoor ? 'main_entrance' : 'building',
        id: `building:${b || hit.id || bName}`,
        name: bName,
        subTitle: typeof t === 'function' ? (t('common.campus_overview') || 'BME Kampusz') : 'BME Kampusz',
        buildingKey: b,
        level: '0',
        lat,
        lng,
        feature: hit.geometry ? hit : null,
        remote: null,
        isCustomPin: false,
        icon: 'apartment'
    };
}

function makeRemoteEndpoint(hit) {
    if (!hit) return null;
    const p = hit.properties || {};
    const b = String(hit._buildingKey || p._buildingKey || '').toUpperCase();
    const name = (typeof formatFeatureName === 'function' ? formatFeatureName(p, b) : null) || p.ref || p.name || 'Helyszín';
    const lvl = (typeof getLevelsFromFeature === 'function' ? getLevelsFromFeature(hit)[0] : null) || p.level || null;
    const bName = typeof getBuildingName === 'function' ? getBuildingName(b) : `${b} épület`;
    const lvlShort = lvl != null
        ? (typeof t === 'function' ? t('nav_panel.level_short', { level: lvl }) : `${lvl}. szint`)
        : '';
    const autoTerm = (typeof getCanonicalRoomCode === 'function' ? getCanonicalRoomCode(p, b) : null) || p.ref || p.name || name;
    return {
        kind: 'remote',
        type: 'room',
        id: `remote:${b}:${hit.id || autoTerm}`,
        name,
        subTitle: lvlShort ? `${bName}, ${lvlShort}` : bName,
        buildingKey: b,
        level: lvl,
        lat: undefined,
        lng: undefined,
        feature: null,
        remote: { hitId: hit.id, autoTerm, level: lvl },
        isCustomPin: false,
        icon: 'location_on'
    };
}

function createMainEntranceVirtualFeature() {
    if (!mainEntranceNode) return null;
    let entranceName = typeof t === 'function' ? (t('nav_panel.main_entrance') || 'Főbejárat') : 'Főbejárat';
    if (mainEntranceNode.properties) {
        if (mainEntranceNode.properties.wheelchair === 'yes' || (typeof APP_SETTINGS !== 'undefined' && APP_SETTINGS.elevatorMode === 'wheelchair')) {
            entranceName = typeof t === 'function' ? (t('nav_panel.main_entrance_accessible') || 'Akadálymentes főbejárat') : 'Akadálymentes főbejárat';
        } else if (mainEntranceNode.properties.entrance && mainEntranceNode.properties.entrance !== 'main') {
            entranceName = typeof t === 'function' ? (t('types.entrance') || 'Bejárat') : 'Bejárat';
        }
    }
    return {
        type: 'Feature',
        id: 'main_entrance_virtual',
        geometry: {
            type: 'Point',
            coordinates: [mainEntranceNode.lon, mainEntranceNode.lat]
        },
        properties: {
            name: entranceName,
            level: mainEntranceNode.level,
            _isMainEntranceVirtual: true
        }
    };
}

function resolveNavEndpointDisplayName(feature, buildingKey) {
    if (!feature) return typeof t === 'function' ? (t('nav.selected_point') || 'Kijelölt pont') : 'Kijelölt pont';
    const p = feature.properties || {};
    const isCustomPin = Boolean(feature._isCustomPin || p._isCustomPin);
    if (isCustomPin) {
        return p.name || (typeof t === 'function' ? t('sheet.custom_pin_title') : 'Kijelölt pont');
    }
    if (typeof getToiletInfo === 'function') {
        const toiletInfo = getToiletInfo(feature);
        if (toiletInfo) {
            return toiletInfo.ref ? `${toiletInfo.name} • ${toiletInfo.ref}` : toiletInfo.name;
        }
    }
    let name = typeof formatFeatureName === 'function' ? formatFeatureName(p, buildingKey) : (p.ref || p.name || '');
    if (name && !isNaN(name) && String(name).length > 5) {
        name = '';
    }
    if (!name && typeof POI_TYPES !== 'undefined') {
        for (const key in POI_TYPES) {
            if (POI_TYPES[key] && typeof POI_TYPES[key].filter === 'function' && POI_TYPES[key].filter(p)) {
                name = POI_TYPES[key].name;
                break;
            }
        }
    }
    if (!name && typeof getHungarianType === 'function') {
        name = getHungarianType(p);
    }
    if (!name) {
        name = p.ref || p.name || (typeof t === 'function' ? (t('nav.selected_point') || 'Kijelölt pont') : 'Kijelölt pont');
    }
    return String(name);
}

function resolveNavEndpointIcon(feature, isCustomPin) {
    const p = (feature && feature.properties) || {};
    if (p.isCampusPoi) {
        if (p.poiType === 'metro') return 'subway';
        if (p.poiType === 'tram') return 'tram';
        if (p.poiType === 'bus') return 'directions_bus';
        if (p.poiType === 'bubi') return 'pedal_bike';
    }
    if (isCustomPin) return 'push_pin';
    if (typeof getToiletInfo === 'function' && getToiletInfo(feature)) return 'wc';
    if (p.highway === 'elevator' || p.amenity === 'elevator' || p.elevator === 'yes') return 'elevator';
    if (p.highway === 'steps' || p.stairs === 'yes' || p.room === 'stairs' || p.indoor === 'steps') return 'stairs';
    if (p.amenity === 'vending_machine' && p.vending && String(p.vending).includes('coffee')) return 'local_cafe';
    if (p.amenity === 'cafe' || p.amenity === 'restaurant' || p.amenity === 'fast_food') return 'restaurant';
    if (p.amenity === 'vending_machine') return 'local_convenience_store';
    return 'location_on';
}

function toNavEndpoint(feature) {
    if (!feature) return null;
    if (feature.kind && feature.id !== undefined && feature.id !== null && ('feature' in feature)) return feature;
    if (isMainEntranceFeature(feature)) return makeMainEntranceEndpoint(feature._buildingKey || currentBuildingKey);
    const p = feature.properties || {};
    const isCustomPin = Boolean(feature._isCustomPin || p._isCustomPin);
    const isCampusPoi = Boolean(p.isCampusPoi || feature.isCampusPoi);
    const isCoordLike = isCustomPin || isCampusPoi;
    const b = (feature._buildingKey || p._buildingKey || currentBuildingKey || "").toUpperCase();
    const lvl = isCampusPoi ? "0" : ((typeof getLevelsFromFeature === 'function' ? getLevelsFromFeature(feature)[0] : null) || p.level || currentLevel || "0");
    let lat, lng;
    if (feature.geometry && feature.geometry.type === 'Point') {
        lng = feature.geometry.coordinates[0];
        lat = feature.geometry.coordinates[1];
    } else if (typeof turf !== 'undefined' && turf.centroid) {
        try {
            const c = turf.centroid(feature);
            lng = c.geometry.coordinates[0];
            lat = c.geometry.coordinates[1];
        } catch (e) {}
    }
    const name = isCampusPoi ? (p.name || 'POI') : resolveNavEndpointDisplayName(feature, b);
    const bName = typeof getBuildingName === 'function' ? getBuildingName(b) : `${b} épület`;
    const poiTypeSub = isCampusPoi
        ? (_tPoi(`poi.type.${p.poiType}`, p.poiType === 'bubi' ? 'MOL Bubi állomás' : 'BKK megálló'))
        : '';
    const subTitle = isCampusPoi
        ? poiTypeSub
        : (isCustomPin
            ? (p._subTitle || '')
            : (typeof t === 'function' ? t('nav_panel.building_level', { building: bName, level: lvl }) : `${b} épület, ${lvl}. szint`));

    let stableId;
    if (feature.id !== undefined && feature.id !== null && feature.id !== '') {
        stableId = feature.id;
    } else if (feature._originalId !== undefined && feature._originalId !== null && feature._originalId !== '') {
        stableId = feature._originalId;
    } else if (p && p.osm_id !== undefined && p.osm_id !== null && p.osm_id !== '') {
        stableId = p.osm_id;
    } else if (p && p.id !== undefined && p.id !== null && p.id !== '') {
        stableId = p.id;
    } else if (lat !== undefined && lng !== undefined) {
        stableId = `feat_${b}_${lvl}_${Number(lat).toFixed(6)}_${Number(lng).toFixed(6)}`;
    } else {
        stableId = `endpoint_${Date.now()}`;
    }

    return {
        kind: isCoordLike ? 'coord' : 'room',
        id: stableId,
        type: isCoordLike ? 'coord' : (p._isBuilding ? 'building' : 'room'),
        name: name,
        subTitle: subTitle,
        buildingKey: isCampusPoi ? '' : b,
        level: lvl,
        lat: lat,
        lng: lng,
        feature: feature,
        remote: null,
        isCustomPin: isCoordLike,
        isCampusPoi: isCampusPoi,
        icon: resolveNavEndpointIcon(feature, isCustomPin)
    };
}

/**
 * Sets the active navigation source endpoint.
 * @param {Object|null} endpointOrFeature
 * @returns {Object|null}
 */
function setNavigationSource(endpointOrFeature) {
    if (!endpointOrFeature) {
        activeNavSource = null;
        return null;
    }
    const endpoint = (endpointOrFeature.kind && ('feature' in endpointOrFeature)) ? endpointOrFeature : toNavEndpoint(endpointOrFeature);
    activeNavSource = endpoint.feature;
    return endpoint;
}

/**
 * Sets the active navigation target endpoint.
 * @param {Object|null} endpointOrFeature
 * @returns {Object|null}
 */
function setNavigationTarget(endpointOrFeature) {
    if (!endpointOrFeature) {
        activeNavTarget = null;
        return null;
    }
    const endpoint = (endpointOrFeature.kind && ('feature' in endpointOrFeature)) ? endpointOrFeature : toNavEndpoint(endpointOrFeature);
    activeNavTarget = endpoint.feature;
    return endpoint;
}

// === NAV PANEL (#6) ===

function getRouteSpeedClass(routeTime, minTime) {
    const tVal = Number(routeTime) || 0;
    const mVal = Number(minTime) || 0;
    if (!mVal || mVal <= 0 || tVal <= mVal * 1.1) return 'speed-fast';
    if (tVal <= mVal * 1.3) return 'speed-medium';
    return 'speed-slow';
}

function buildRouteSummarySubtitle(itinerary, sourceFeature, targetFeature) {
    const steps = Array.isArray(itinerary) ? itinerary : [];
    let hasStairs = false;
    let hasElevator = false;
    let hasService = false;
    let bridgeName = null;
    let outdoorDist = 0;

    for (const s of steps) {
        if (!s) continue;
        if (s.isService) hasService = true;
        if (s.type === 'outdoor' || s.isOutdoor) {
            outdoorDist += Number(s.dist) || 0;
        }
        if (s.type === 'bridge') {
            if (!bridgeName) {
                const m = typeof s.text === 'string' ? s.text.match(/a\(z\)\s+(.+)$/i) : null;
                bridgeName = (m && m[1]) ? m[1] : (s.bridgeName || null);
            }
        }
        if (s.icon === 'stairs') hasStairs = true;
        if (s.icon === 'elevator') hasElevator = true;
    }

    let modePart = '';
    if (hasStairs && hasElevator) {
        modePart = typeof t === 'function' ? t('nav_panel.via_mixed') : 'Lépcsőn és lifttel';
    } else if (hasElevator) {
        modePart = typeof t === 'function' ? t('nav_panel.via_elevator') : 'Lifttel';
    } else if (hasStairs) {
        modePart = typeof t === 'function' ? t('nav_panel.via_stairs') : 'Lépcsőn át';
    }

    if (outdoorDist > 0) {
        const outPart = typeof t === 'function'
            ? t('nav_panel.via_outdoor', { dist: outdoorDist })
            : `Kültéren át (~${outdoorDist} m)`;
        return modePart ? `${outPart} • ${modePart}` : outPart;
    }

    if (bridgeName) {
        const bridgePart = typeof t === 'function' ? t('nav_panel.via_bridge', { name: bridgeName }) : `${bridgeName} át`;
        return modePart ? `${bridgePart} • ${modePart}` : bridgePart;
    }

    if (modePart) return modePart;
    return typeof t === 'function' ? t('nav_panel.via_same_level') : 'Azonos szinten';
}

const NAV_MODE_OPTIONS = [
    { id: 'balanced', icon: 'directions_walk', titleKey: 'nav_panel.mode_balanced', subKey: 'nav_panel.mode_balanced_sub' },
    { id: 'stairs', icon: 'stairs', titleKey: 'nav_panel.mode_stairs', subKey: 'nav_panel.mode_stairs_sub' },
    { id: 'elevator', icon: 'elevator', titleKey: 'nav_panel.mode_elevator', subKey: 'nav_panel.mode_elevator_sub' },
    { id: 'wheelchair', icon: 'accessible', titleKey: 'nav_panel.mode_wheelchair', subKey: 'nav_panel.mode_wheelchair_sub' }
];

const NavPanel = {
    phase: 'closed', // 'closed'|'editing'|'routed'|'error'|'crossBuilding'|'peek'
    source: null,
    target: null,
    activeField: null, // 'source'|'target'|null
    pickHintVisible: false,
    collapsed: false,
    peekFeature: null,
    restoreFeature: null,
    lastRoute: null,
    routes: [],
    selectedRouteIndex: 0,
    lastError: null,
    _historyPushed: false,
    _optionsOpen: false,
    _resultsIndex: -1,
    _buildingSwitchInProgress: false,
    _debounceTimer: null,
    _eventsBound: false,

    isActive() {
        return this.phase !== 'closed';
    },

    isPickingOnMap() {
        return Boolean(this.isActive() && (this.activeField || this.pickHintVisible));
    },

    isEndpointFeature(feat) {
        if (!feat || !this.isActive()) return false;
        return (this.source && this.source.feature === feat) || (this.target && this.target.feature === feat);
    },

    _bindEvents() {
        if (this._eventsBound || typeof document === 'undefined') return;
        this._eventsBound = true;

        ['source', 'target'].forEach(field => {
            const input = document.getElementById(`nav-input-${field}`);
            if (!input) return;

            input.addEventListener('focus', () => {
                if (!this.isActive()) return;
                this.activateField(field, { focusInput: false });
            });

            input.addEventListener('blur', () => {
                setTimeout(() => {
                    if (!this.isActive()) return;
                    if (typeof document !== 'undefined' && document.activeElement === input) return;
                    const expected = this[field] ? this[field].name : '';
                    if (input.value !== expected) {
                        input.value = expected;
                        this._updateClearButtons();
                    }
                }, 160);
            });

            input.addEventListener('input', () => {
                if (!this.isActive()) return;
                this.activeField = field;
                this.pickHintVisible = false;
                this._updateClearButtons();
                if (this._debounceTimer) clearTimeout(this._debounceTimer);
                this._debounceTimer = setTimeout(() => {
                    this._renderDropdown(input.value);
                }, 150);
            });

            input.addEventListener('keydown', (e) => {
                if (!this.isActive()) return;
                if (e.key === 'Escape') {
                    e.preventDefault();
                    e.stopPropagation();
                    this.deactivateField();
                    input.blur();
                    return;
                }
                if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                    e.preventDefault();
                    this._moveDropdownSelection(e.key === 'ArrowDown' ? 1 : -1);
                    return;
                }
                if (e.key === 'Enter') {
                    e.preventDefault();
                    this._selectHighlightedDropdownItem();
                    return;
                }
            });

            const fieldWrap = input.closest ? input.closest('.nav-field') : null;
            const clearBtn = fieldWrap ? fieldWrap.querySelector('.nav-field-clear') : null;
            if (clearBtn) {
                clearBtn.addEventListener('mousedown', (e) => e.preventDefault());
                clearBtn.addEventListener('click', (e) => {
                    e.stopPropagation();
                    this.clearField(field);
                });
            }
        });

        document.addEventListener('click', (e) => {
            if (!this.isActive()) return;
            const card = document.getElementById('nav-card');
            if (card && !card.contains(e.target)) {
                if (this._optionsOpen) this.closeOptions();
            }
        });
    },

    open(opts = {}) {
        if (typeof IS_EMBED_MODE !== 'undefined' && IS_EMBED_MODE) return;
        this._bindEvents();

        const wasClosed = !this.isActive();
        this.source = opts.source ? toNavEndpoint(opts.source) : null;
        this.target = opts.target ? toNavEndpoint(opts.target) : null;
        this.restoreFeature = opts.restoreFeature !== undefined ? opts.restoreFeature : this.restoreFeature;
        this.peekFeature = null;
        this.lastError = null;
        this._optionsOpen = false;
        this.pickHintVisible = false;
        this.collapsed = false;

        if (typeof document !== 'undefined' && document.body) {
            document.body.classList.add('nav-active');
        }
        const sheet = typeof document !== 'undefined' ? document.getElementById('bottom-sheet') : null;
        if (sheet) {
            sheet.classList.remove('nav-peek');
            sheet.classList.add('open');
        }
        if (typeof syncSheetLayoutForViewport === 'function') {
            syncSheetLayoutForViewport();
        }

        if (wasClosed && typeof window !== 'undefined' && window.history && typeof window.history.pushState === 'function') {
            try {
                window.history.pushState({ bmeNav: true }, '');
                this._historyPushed = true;
            } catch (e) {}
        }

        if (this.source && this.target && !opts.activeField) {
            this.activeField = null;
            this.recompute();
        } else {
            this.phase = 'editing';
            this.activeField = opts.activeField || (!this.target ? 'target' : 'source');
            this.render();
            this._renderEmptyEditingSheet();
            this._renderDropdown('');
            if (opts.focusInput) {
                const inp = typeof document !== 'undefined' ? document.getElementById(`nav-input-${this.activeField}`) : null;
                if (inp && typeof inp.focus === 'function') {
                    setTimeout(() => inp.focus(), 40);
                }
            }
        }
    },

    close(opts = {}) {
        const fromPopstate = Boolean(opts.fromPopstate);
        const restore = opts.restore !== false;

        if (!this.isActive()) return;

        if (!fromPopstate && this._historyPushed && typeof window !== 'undefined' && window.history && window.history.state && window.history.state.bmeNav) {
            this._pendingCloseRestore = restore;
            window.history.back();
            return;
        }

        const doRestore = this._pendingCloseRestore !== undefined ? this._pendingCloseRestore : restore;
        this._pendingCloseRestore = undefined;
        const prevRestore = this.restoreFeature;

        this.phase = 'closed';
        this.source = null;
        this.target = null;
        this.activeField = null;
        this.pickHintVisible = false;
        this.collapsed = false;
        this.peekFeature = null;
        this.restoreFeature = null;
        this.lastRoute = null;
        this.routes = [];
        this.selectedRouteIndex = 0;
        this.lastError = null;
        this._optionsOpen = false;
        this._historyPushed = false;

        if (typeof document !== 'undefined') {
            if (document.body) document.body.classList.remove('nav-active');
            const card = document.getElementById('nav-card');
            if (card) card.hidden = true;
            const peekBar = document.getElementById('nav-peek-bar');
            if (peekBar) peekBar.hidden = true;
            const sheet = document.getElementById('bottom-sheet');
            if (sheet) sheet.classList.remove('nav-peek');
            const res = document.getElementById('nav-results');
            if (res) res.hidden = true;
            const optMenu = document.getElementById('nav-options-menu');
            if (optMenu) optMenu.hidden = true;
        }

        if (typeof clearRouteDataOnly === 'function') {
            clearRouteDataOnly();
        }

        if (doRestore && prevRestore && typeof openSheet === 'function') {
            if (prevRestore.properties && prevRestore.properties.isCampusPoi && typeof openCampusPoiSheet === 'function') {
                openCampusPoiSheet(prevRestore);
            } else {
                openSheet(prevRestore);
            }
        } else if (typeof closeSheet === 'function') {
            closeSheet();
        }
    },

    setEndpoint(field, endpointOrFeature) {
        if (!field || (field !== 'source' && field !== 'target')) return;
        const ep = endpointOrFeature ? toNavEndpoint(endpointOrFeature) : null;

        if (this.phase === 'peek') {
            const sheet = typeof document !== 'undefined' ? document.getElementById('bottom-sheet') : null;
            if (sheet) sheet.classList.remove('nav-peek');
            this.peekFeature = null;
        }

        this[field] = ep;
        this.pickHintVisible = false;
        this.activeField = null;
        this._hideDropdown();

        if (this.source && this.target) {
            this.recompute();
        } else {
            const other = field === 'source' ? 'target' : 'source';
            this.phase = 'editing';
            this.activeField = other;
            this.render();
            this._renderEmptyEditingSheet();
            this._renderDropdown('');
        }
    },

    clearField(field) {
        if (field !== 'source' && field !== 'target') return;
        this[field] = null;
        this.activeField = field;
        this.phase = 'editing';
        this.collapsed = false;
        this.pickHintVisible = false;
        if (typeof clearRouteDataOnly === 'function') {
            clearRouteDataOnly({ keepPanel: true });
        }
        this.render();
        this._renderEmptyEditingSheet();
        this._renderDropdown('');
        const inp = typeof document !== 'undefined' ? document.getElementById(`nav-input-${field}`) : null;
        if (inp) {
            inp.value = '';
            if (typeof inp.focus === 'function') inp.focus();
        }
    },

    swap() {
        const tmp = this.source;
        this.source = this.target;
        this.target = tmp;
        this.activeField = null;
        this.pickHintVisible = false;
        this._hideDropdown();
        this.recompute();
    },

    activateField(field, opts = {}) {
        if (field !== 'source' && field !== 'target') return;
        this.activeField = field;
        this.collapsed = false;
        this.pickHintVisible = false;
        this._optionsOpen = false;
        this.render();
        const inp = typeof document !== 'undefined' ? document.getElementById(`nav-input-${field}`) : null;
        if (inp) {
            if (opts.focusInput && typeof inp.focus === 'function') inp.focus();
            if (typeof inp.select === 'function' && this[field]) inp.select();
        }
        this._renderDropdown('');
    },

    deactivateField() {
        this.activeField = null;
        this.pickHintVisible = false;
        this._hideDropdown();
        this.render();
    },

    expand() {
        this.collapsed = false;
        this.render();
    },

    collapse() {
        if (typeof isDesktopSidePanel === 'function' && isDesktopSidePanel()) return;
        this.collapsed = true;
        this.activeField = null;
        this.pickHintVisible = false;
        this._hideDropdown();
        this.render();
    },

    toggleOptions() {
        if (this._optionsOpen) {
            this.closeOptions();
        } else {
            this._optionsOpen = true;
            this._hideDropdown();
            this._renderOptionsMenu();
            this.render();
        }
    },

    closeOptions() {
        this._optionsOpen = false;
        const menu = typeof document !== 'undefined' ? document.getElementById('nav-options-menu') : null;
        if (menu) menu.hidden = true;
        this.render();
    },

    refreshMainEntrance() {
        if (this.source && this.source.kind === 'main_entrance') {
            this.source = makeMainEntranceEndpoint(this.source.buildingKey);
        }
        if (this.target && this.target.kind === 'main_entrance') {
            this.target = makeMainEntranceEndpoint(this.target.buildingKey);
        }
    },

    refreshI18n() {
        this.refreshMainEntrance();
        this.render();
        if (this._optionsOpen) this._renderOptionsMenu();
        if (this.phase === 'editing') this._renderEmptyEditingSheet();
        else if (this.phase === 'crossBuilding') this._renderCrossBuildingSheet(this.source, this.target);
        else if (this.phase === 'error' && this.lastError) this._renderErrorSheet(this.lastError.reason);
    },

    recompute() {
        const { source, target } = this;
        if (!source || !target) {
            this.phase = 'editing';
            this.render();
            this._renderEmptyEditingSheet();
            return;
        }

        if (source.id === target.id) {
            this.onRouteFailed('same_endpoint');
            return;
        }

        const curB = String(currentBuildingKey || '').toUpperCase();
        const sB = String(source.buildingKey || curB).toUpperCase();
        const tB = String(target.buildingKey || curB).toUpperCase();
        const isOutdoorEp = (ep) => typeof isOutdoorOrNonIndoorEndpoint === 'function' && isOutdoorOrNonIndoorEndpoint(ep);
        const needsMultiBuilding = (sB !== tB || source.kind === 'remote' || target.kind === 'remote' || tB !== curB || isOutdoorEp(source) || isOutdoorEp(target));
        if (needsMultiBuilding) {
            if (typeof startMultiBuildingNavigation === 'function') {
                startMultiBuildingNavigation(source, target, { origin: 'navpanel' });
                return;
            }
            if (typeof clearRouteDataOnly === 'function') {
                clearRouteDataOnly({ keepPanel: true });
            }
            this.phase = 'crossBuilding';
            this.collapsed = false;
            this.render();
            this._renderCrossBuildingSheet(source, target);
            return;
        }

        const fromFeature = source.kind === 'main_entrance' ? null : source.feature;
        const targetFeature = target.kind === 'main_entrance' ? createMainEntranceVirtualFeature() : target.feature;
        if (!targetFeature) {
            this.onRouteFailed('no_target');
            return;
        }

        if (typeof startNavigation === 'function') {
            startNavigation(targetFeature, fromFeature, { origin: 'navpanel' });
        }
    },

    onRouteRendered(sourceFeature, targetFeature, stats, itinerary, opts = {}) {
        if (typeof IS_EMBED_MODE !== 'undefined' && IS_EMBED_MODE) return;
        this._buildingSwitchInProgress = false;
        this._bindEvents();

        const wasClosed = !this.isActive();
        const isMultiBuilding = Boolean(opts && opts.isMultiBuilding);
        if (!isMultiBuilding) {
            this.source = (!sourceFeature || isMainEntranceFeature(sourceFeature))
                ? makeMainEntranceEndpoint(currentBuildingKey)
                : toNavEndpoint(sourceFeature);
            this.target = targetFeature ? toNavEndpoint(targetFeature) : this.target;
        }
        this.phase = 'routed';
        this.activeField = null;
        this.pickHintVisible = false;
        this.lastError = null;
        const viaText = buildRouteSummarySubtitle(itinerary, sourceFeature, targetFeature);
        if (opts && Array.isArray(opts.routes) && opts.routes.length > 0) {
            this.routes = opts.routes;
            this.selectedRouteIndex = 0;
            this.lastRoute = opts.routes[0];
        } else {
            this.lastRoute = { stats, itinerary, sourceFeature, targetFeature, viaText };
            this.routes = [{ id: 'primary', stats, itinerary, sourceFeature, targetFeature, viaText }];
            this.selectedRouteIndex = 0;
        }
        this.collapsed = typeof isDesktopSidePanel === 'function' ? !isDesktopSidePanel() : false;

        if (typeof document !== 'undefined' && document.body) {
            document.body.classList.add('nav-active');
        }
        if (wasClosed) {
            if (typeof syncSheetLayoutForViewport === 'function') syncSheetLayoutForViewport();
            if (typeof window !== 'undefined' && window.history && typeof window.history.pushState === 'function') {
                try {
                    window.history.pushState({ bmeNav: true }, '');
                    this._historyPushed = true;
                } catch (e) {}
            }
        }
        this._hideDropdown();
        this.render();
    },

    onRouteFailed(reason) {
        this._buildingSwitchInProgress = false;
        this.phase = 'error';
        this.lastError = { reason };
        this.collapsed = false;
        if (typeof clearRouteDataOnly === 'function') {
            clearRouteDataOnly({ keepPanel: true });
        }
        this.render();
        this._renderErrorSheet(reason);
    },

    handleMapPick(feature) {
        if (!this.isActive() || !feature) return false;
        const p = feature.properties || {};
        const isBuilding = Boolean(p._isBuilding || p._isCampusOverview || p.room === 'building' || p.building || feature._isBuilding);

        if (this.activeField) {
            if (isBuilding) {
                const isNonIndoorBuilding = p.hasIndoor === false || p.hasIndoor === 'false';
                if (isNonIndoorBuilding && typeof makeBuildingEndpoint === 'function') {
                    this.setEndpoint(this.activeField, makeBuildingEndpoint(feature));
                    return true;
                }
                const bKey = String(p.key || p.code || p.ref || feature._buildingKey || '').toUpperCase();
                if (bKey && typeof BUILDINGS !== 'undefined' && BUILDINGS[bKey] && typeof changeBuilding === 'function') {
                    if (bKey !== String(currentBuildingKey || '').toUpperCase()) {
                        this.pickHintVisible = true;
                        this._hideDropdown();
                        changeBuilding(bKey, null, null, false, false);
                        this.render();
                        return true;
                    }
                }
                if (typeof showToast === 'function') {
                    showToast(typeof t === 'function' ? t('nav_panel.toast_pick_room') : 'Válassz egy termet vagy pontot az épületen belül');
                }
                return true;
            }
            if (p._isOutsideCampus) {
                if (typeof showToast === 'function') {
                    showToast(typeof t === 'function' ? t('toasts.pin_too_far_for_nav') : 'A kijelölt pont túl messze van a folyosóktól az útvonaltervezéshez.');
                }
                return true;
            }
            this.setEndpoint(this.activeField, feature);
            return true;
        }

        if (this.phase === 'routed' || this.phase === 'peek' || this.phase === 'error' || this.phase === 'crossBuilding') {
            const isEndpoint = [this.source, this.target].some(ep => ep && ep.feature && ep.feature.id === feature.id);
            if (isEndpoint) return false;
            if (isBuilding) return false;
            this.enterPeek(feature);
            return true;
        }

        if (this.phase === 'editing') {
            const emptyField = !this.target ? 'target' : (!this.source ? 'source' : null);
            if (emptyField && !isBuilding) {
                if (p._isOutsideCampus) {
                    if (typeof showToast === 'function') {
                        showToast(typeof t === 'function' ? t('toasts.pin_too_far_for_nav') : 'A kijelölt pont túl messze van a folyosóktól az útvonaltervezéshez.');
                    }
                    return true;
                }
                this.setEndpoint(emptyField, feature);
                return true;
            }
        }
        return false;
    },

    _observeRouteAlternatives() {
        if (this._routeAltObserver) {
            try { this._routeAltObserver.disconnect(); } catch (e) {}
            this._routeAltObserver = null;
        }
        if (typeof document === 'undefined') return;
        const listEl = document.querySelector('#nav-itinerary .route-list');
        if (!listEl) return;

        const cards = listEl.querySelectorAll('.route-card');
        if (!cards || cards.length <= 1) {
            listEl.classList.remove('show-selection-bar');
            return;
        }

        const isDesktop = typeof isDesktopSidePanel === 'function' ? isDesktopSidePanel() : false;
        if (isDesktop) {
            listEl.classList.add('show-selection-bar');
            return;
        }

        listEl.classList.remove('show-selection-bar');
        if (typeof IntersectionObserver === 'undefined') return;

        const scrollRoot = document.getElementById('sheet-scroll-content');
        const altCards = Array.from(listEl.querySelectorAll('.route-card:not(.is-selected)'));
        if (altCards.length === 0) return;

        const visibleSet = new Set();
        this._routeAltObserver = new IntersectionObserver((entries) => {
            entries.forEach(entry => {
                if (entry.isIntersecting) visibleSet.add(entry.target);
                else visibleSet.delete(entry.target);
            });
            listEl.classList.toggle('show-selection-bar', visibleSet.size > 0);
        }, { root: scrollRoot || null, threshold: 0.15 });

        altCards.forEach(c => this._routeAltObserver.observe(c));
    },

    selectRoute(index) {
        if (!Array.isArray(this.routes) || index < 0 || index >= this.routes.length) return;
        if (index === this.selectedRouteIndex) return;
        this.selectedRouteIndex = index;
        const r = this.routes[index];
        this.lastRoute = r;
        if (r && Array.isArray(r.pathKeys) && r.pathKeys.length > 0) {
            currentRoutePath = r.pathKeys;
            if (_activeMultiBuildingRoute) _activeMultiBuildingRoute.selectedIndex = index;
            if (typeof drawRoute === 'function') {
                drawRoute(r.pathKeys, r.sourceFeature, r.targetFeature, { isMultiBuilding: Boolean(r.isMultiBuilding) });
            }
        }
        if (r && typeof updateSheetForNavigation === 'function') {
            updateSheetForNavigation(r.targetFeature, r.stats, r.itinerary, r.sourceFeature, { silent: true, _fromSelectRoute: true });
        }
        this.render();
    },

    _updatePeekBar() {
        if (typeof document === 'undefined') return;
        const bar = document.getElementById('nav-peek-bar');
        if (!bar) return;
        if (this.phase !== 'peek') {
            bar.hidden = true;
            return;
        }
        const srcName = this.source ? this.source.name : '';
        const dstName = this.target ? this.target.name : '';
        const textEl = bar.querySelector('.nav-peek-bar-text');
        const metaEl = bar.querySelector('.nav-peek-bar-meta');
        if (textEl) {
            textEl.textContent = (srcName && dstName)
                ? `${srcName} → ${dstName}`
                : (typeof t === 'function' ? t('nav_panel.back_to_route') : 'Vissza az útvonalhoz');
        }
        if (metaEl) {
            metaEl.textContent = (this.lastRoute && this.lastRoute.stats)
                ? (typeof t === 'function' ? t('nav.time_minutes', { time: this.lastRoute.stats.time }) : `${this.lastRoute.stats.time} perc`)
                : '';
        }
        bar.hidden = false;
    },

    enterPeek(feature) {
        this.phase = 'peek';
        this.peekFeature = feature;
        if (typeof openSheet === 'function') {
            openSheet(feature, false, { _fromNavPeek: true });
        }
        const sheet = typeof document !== 'undefined' ? document.getElementById('bottom-sheet') : null;
        if (sheet) sheet.classList.add('nav-peek');
        this._updatePeekBar();
        this.render();
    },

    exitPeek() {
        const sheet = typeof document !== 'undefined' ? document.getElementById('bottom-sheet') : null;
        if (sheet) sheet.classList.remove('nav-peek');
        this.peekFeature = null;
        this.phase = 'routed';
        this._updatePeekBar();
        const r = this.lastRoute;
        if (r && typeof updateSheetForNavigation === 'function') {
            updateSheetForNavigation(r.targetFeature, r.stats, r.itinerary, r.sourceFeature, { silent: true, _fromSelectRoute: true });
        }
        if (r && r.targetFeature && typeof drawSelectedHighlight === 'function') {
            drawSelectedHighlight(r.targetFeature);
        }
        this.render();
    },

    handleBackButtonClick() {
        if (!this.isActive()) return;
        const isDesktop = typeof isDesktopSidePanel === 'function' ? isDesktopSidePanel() : false;
        if (isDesktop) {
            this.close({ restore: true });
        } else {
            this.handleBack();
        }
    },

    handleBack() {
        if (!this.isActive()) return false;
        if (this._optionsOpen) {
            this.closeOptions();
            return true;
        }
        if (this.activeField && this.source && this.target) {
            this.deactivateField();
            return true;
        }
        if (this.phase === 'peek') {
            this.exitPeek();
            return true;
        }
        const isMobile = typeof isDesktopSidePanel === 'function' ? !isDesktopSidePanel() : false;
        if (!this.collapsed && isMobile && this.phase === 'routed') {
            this.collapse();
            return true;
        }
        this.close({ fromPopstate: true });
        return true;
    },

    render() {
        if (typeof document === 'undefined') return;
        const card = document.getElementById('nav-card');
        if (!card) return;

        if (!this.isActive()) {
            card.hidden = true;
            return;
        }
        card.hidden = false;

        const isDesktop = typeof isDesktopSidePanel === 'function' ? isDesktopSidePanel() : false;
        const showPill = !isDesktop && this.collapsed && (this.phase === 'routed' || this.phase === 'peek');

        const expandedEl = card.querySelector('.nav-card-expanded');
        const pillEl = card.querySelector('.nav-card-pill');
        if (expandedEl) expandedEl.hidden = showPill;
        if (pillEl) pillEl.hidden = !showPill;

        // Fields
        ['source', 'target'].forEach(field => {
            const ep = this[field];
            const inp = document.getElementById(`nav-input-${field}`);
            const wrap = inp && inp.closest ? inp.closest('.nav-field') : null;
            if (inp && document.activeElement !== inp) {
                inp.value = ep ? ep.name : '';
            }
            if (inp) {
                inp.setAttribute('aria-expanded', String(this.activeField === field));
            }
            if (wrap) {
                wrap.classList.toggle('is-active', this.activeField === field);
                wrap.classList.toggle('is-filled', Boolean(ep));
                const iconEl = wrap.querySelector('.nav-field-icon');
                if (iconEl) {
                    iconEl.textContent = ep ? (ep.icon || 'location_on') : (field === 'source' ? 'trip_origin' : 'location_on');
                }
            }
        });
        this._updateClearButtons();

        // Pill summary
        if (pillEl) {
            const srcIcon = pillEl.querySelector('.pill-src-icon');
            const srcText = pillEl.querySelector('.pill-src-text');
            const dstIcon = pillEl.querySelector('.pill-dst-icon');
            const dstText = pillEl.querySelector('.pill-dst-text');
            if (srcIcon) srcIcon.textContent = this.source ? (this.source.icon || 'door_front') : 'trip_origin';
            if (srcText) srcText.textContent = this.source ? this.source.name : '';
            if (dstIcon) dstIcon.textContent = this.target ? (this.target.icon || 'location_on') : 'location_on';
            if (dstText) dstText.textContent = this.target ? this.target.name : '';
        }

        // Pick hint
        const hintEl = document.getElementById('nav-pick-hint');
        if (hintEl) {
            hintEl.hidden = !this.pickHintVisible || !this.activeField;
            const hintText = hintEl.querySelector('.nav-pick-hint-text');
            if (hintText && this.activeField) {
                const key = this.activeField === 'source' ? 'nav_panel.pick_hint_source' : 'nav_panel.pick_hint_target';
                hintText.textContent = typeof t === 'function' ? t(key) : 'Bökj a térképre';
            }
        }

        this.renderOptionsButton();
    },

    renderOptionsButton() {
        if (typeof document === 'undefined') return;
        const mode = (typeof APP_SETTINGS !== 'undefined' && APP_SETTINGS.elevatorMode) ? APP_SETTINGS.elevatorMode : 'balanced';
        const opt = NAV_MODE_OPTIONS.find(o => o.id === mode) || NAV_MODE_OPTIONS[0];
        const isCustom = mode !== 'balanced';
        document.querySelectorAll('#nav-card .nav-options-btn').forEach(btn => {
            btn.classList.toggle('is-custom', isCustom);
            btn.setAttribute('aria-expanded', String(this._optionsOpen));
            const span = btn.querySelector('.material-symbols-outlined');
            if (span) span.textContent = isCustom ? opt.icon : 'tune';
        });
    },

    _updateClearButtons() {
        if (typeof document === 'undefined') return;
        ['source', 'target'].forEach(field => {
            const inp = document.getElementById(`nav-input-${field}`);
            const wrap = inp && inp.closest ? inp.closest('.nav-field') : null;
            const btn = wrap ? wrap.querySelector('.nav-field-clear') : null;
            if (btn && inp) {
                btn.hidden = !(inp.value && inp.value.length > 0);
            }
        });
    },

    _hideDropdown() {
        const res = typeof document !== 'undefined' ? document.getElementById('nav-results') : null;
        if (res) res.hidden = true;
        this._resultsIndex = -1;
    },

    _renderDropdown(rawTerm) {
        if (typeof document === 'undefined') return;
        const res = document.getElementById('nav-results');
        if (!res || !this.activeField) return;
        res.innerHTML = '';
        this._resultsIndex = -1;

        const term = String(rawTerm || '').trim();
        const otherField = this.activeField === 'source' ? 'target' : 'source';
        const otherEp = this[otherField];

        if (!term) {
            // 1. Főbejárat
            const mainEp = makeMainEntranceEndpoint(currentBuildingKey);
            const isMainUsed = Boolean(otherEp && otherEp.kind === 'main_entrance');
            const mainRow = document.createElement('div');
            mainRow.className = `result-item nav-quick${isMainUsed ? ' is-disabled' : ''}`;
            mainRow.setAttribute('role', 'option');
            mainRow.innerHTML = `<span class="material-symbols-outlined">${mainEp.icon}</span><span>${escapeHTML(mainEp.name)}</span>`;
            if (!isMainUsed) {
                mainRow.onclick = () => this.setEndpoint(this.activeField, mainEp);
            }
            res.appendChild(mainRow);

            // 2. Választás a térképen
            const pickRow = document.createElement('div');
            pickRow.className = 'result-item nav-quick';
            pickRow.setAttribute('role', 'option');
            const pickLabel = typeof t === 'function' ? t('nav_panel.pick_on_map') : 'Választás a térképen';
            pickRow.innerHTML = `<span class="material-symbols-outlined">touch_app</span><span>${escapeHTML(pickLabel)}</span>`;
            pickRow.onclick = () => {
                this._hideDropdown();
                this.pickHintVisible = true;
                const inp = document.getElementById(`nav-input-${this.activeField}`);
                if (inp && typeof inp.blur === 'function') inp.blur();
                this.render();
            };
            res.appendChild(pickRow);

            // 3. Kedvencek (max 5)
            if (typeof userFavorites !== 'undefined' && Array.isArray(userFavorites) && userFavorites.length > 0) {
                const favLabel = document.createElement('div');
                favLabel.className = 'result-item nav-section-label';
                favLabel.textContent = typeof t === 'function' ? t('nav_panel.favorites') : 'Kedvencek';
                res.appendChild(favLabel);

                userFavorites.slice(0, 5).forEach(fav => {
                    const row = document.createElement('div');
                    row.className = 'result-item nav-quick';
                    row.setAttribute('role', 'option');
                    const favName = fav.name || fav.ref || 'Kedvenc';
                    const favSub = fav.building ? ` (${fav.building})` : '';
                    row.innerHTML = `<span class="material-symbols-outlined">star</span><span>${escapeHTML(favName)}${escapeHTML(favSub)}</span>`;
                    row.onclick = () => this._pickFavorite(fav);
                    res.appendChild(row);
                });
            }

            // 4. Mobil hint, ha nincs fókuszban az input
            const isMobile = typeof isDesktopSidePanel === 'function' ? !isDesktopSidePanel() : false;
            const activeInp = document.getElementById(`nav-input-${this.activeField}`);
            if (isMobile && document.activeElement !== activeInp) {
                const hintRow = document.createElement('div');
                hintRow.className = 'result-item nav-hint';
                const hintMsg = typeof t === 'function' ? t('nav_panel.hint_search_or_tap') : 'Keress, vagy bökj a térképre';
                hintRow.innerHTML = `<span class="material-symbols-outlined" style="font-size:16px;">info</span><span>${escapeHTML(hintMsg)}</span>`;
                res.appendChild(hintRow);
            }

            res.hidden = false;
            return;
        }

        // Gépeléses keresés
        let hasAny = false;
        const coordMatch = typeof parseCoordinateInput === 'function' ? parseCoordinateInput(term) : null;
        if (coordMatch) {
            const div = document.createElement('div');
            div.className = 'result-item coord-result-item';
            div.setAttribute('role', 'option');
            const titleText = typeof t === 'function' ? t('search.coord_result_title', { coords: coordMatch.formatted }) : `Koordináta: ${coordMatch.formatted}`;
            div.innerHTML = `<span class="material-symbols-outlined coord-icon">my_location</span><span>${escapeHTML(titleText)}</span>`;
            div.onclick = () => {
                let targetBKey = currentBuildingKey;
                if (typeof findCampusBuildingAt === 'function') {
                    const b = findCampusBuildingAt(coordMatch.lon, coordMatch.lat, false);
                    if (b && b.properties) {
                        targetBKey = (b.properties.key || b.properties.code || b.properties.ref || currentBuildingKey).toUpperCase();
                    }
                }
                const pinFeat = typeof createCustomPinFeature === 'function'
                    ? createCustomPinFeature(coordMatch.lon, coordMatch.lat, targetBKey, currentLevel, null)
                    : null;
                if (pinFeat) {
                    if (typeof dropCustomPinMarker === 'function') dropCustomPinMarker(pinFeat);
                    this.setEndpoint(this.activeField, pinFeat);
                }
            };
            res.appendChild(div);
            hasAny = true;
        }

        const hits = typeof collectSearchHits === 'function' ? collectSearchHits(term) : [];
        hits.slice(0, 7).forEach(hit => {
            const row = typeof buildSearchResultRow === 'function' ? buildSearchResultRow(hit) : null;
            if (!row) return;
            row.setAttribute('role', 'option');
            row.onclick = () => this._pickSearchHit(hit);
            res.appendChild(row);
            hasAny = true;
        });

        res.hidden = !hasAny;
    },

    _pickSearchHit(hit) {
        if (!hit) return;
        if (hit._isBuilding) {
            const ep = typeof makeBuildingEndpoint === 'function' ? makeBuildingEndpoint(hit) : null;
            if (ep) {
                this.setEndpoint(this.activeField, ep);
                return;
            }
            if (typeof showToast === 'function') {
                showToast(typeof t === 'function' ? t('nav_panel.toast_pick_room') : 'Válassz egy termet vagy pontot az épületen belül');
            }
            return;
        }
        const ep = hit._isLocal ? toNavEndpoint(hit) : makeRemoteEndpoint(hit);
        this.setEndpoint(this.activeField, ep);
    },

    _pickFavorite(fav) {
        if (!fav) return;
        const favB = String(fav.building || currentBuildingKey || '').toUpperCase();
        const curB = String(currentBuildingKey || '').toUpperCase();
        if (favB === curB && typeof geoJsonData !== 'undefined' && geoJsonData && Array.isArray(geoJsonData.features)) {
            const match = geoJsonData.features.find(f => {
                const origId = f._originalId || (f.properties && (f.properties.osm_id || f.properties.id));
                return (fav.id && (String(origId) === String(fav.id) || String(f.id) === String(fav.id)))
                    || (fav.ref && f.properties && f.properties.ref === fav.ref);
            });
            if (match) {
                this.setEndpoint(this.activeField, match);
                return;
            }
        }
        const remoteHit = {
            id: fav.id || fav.ref,
            _buildingKey: favB,
            properties: { name: fav.name, ref: fav.ref, level: fav.level }
        };
        this.setEndpoint(this.activeField, makeRemoteEndpoint(remoteHit));
    },

    _moveDropdownSelection(delta) {
        const res = typeof document !== 'undefined' ? document.getElementById('nav-results') : null;
        if (!res || res.hidden) return;
        const items = Array.from(res.querySelectorAll('.result-item')).filter(el => typeof el.onclick === 'function' && !el.classList.contains('is-disabled'));
        if (items.length === 0) return;
        this._resultsIndex = (this._resultsIndex + delta + items.length) % items.length;
        items.forEach((el, idx) => el.classList.toggle('selected', idx === this._resultsIndex));
    },

    _selectHighlightedDropdownItem() {
        const res = typeof document !== 'undefined' ? document.getElementById('nav-results') : null;
        if (!res || res.hidden) return;
        const items = Array.from(res.querySelectorAll('.result-item')).filter(el => typeof el.onclick === 'function' && !el.classList.contains('is-disabled'));
        if (items.length === 0) return;
        const idx = this._resultsIndex >= 0 ? this._resultsIndex : 0;
        if (items[idx] && typeof items[idx].onclick === 'function') {
            items[idx].onclick();
        }
    },

    _renderOptionsMenu() {
        if (typeof document === 'undefined') return;
        const menu = document.getElementById('nav-options-menu');
        if (!menu) return;
        const currentMode = (typeof APP_SETTINGS !== 'undefined' && APP_SETTINGS.elevatorMode) ? APP_SETTINGS.elevatorMode : 'balanced';
        menu.innerHTML = '';
        NAV_MODE_OPTIONS.forEach(opt => {
            const row = document.createElement('div');
            const isSel = opt.id === currentMode;
            row.className = `nav-option-row${isSel ? ' selected' : ''}`;
            row.setAttribute('role', 'menuitemradio');
            row.setAttribute('aria-checked', String(isSel));
            const titleText = typeof t === 'function' ? t(opt.titleKey) : opt.id;
            const subText = typeof t === 'function' ? t(opt.subKey) : '';
            row.innerHTML = `
                <span class="material-symbols-outlined">${opt.icon}</span>
                <div class="nav-option-text">
                    <div class="nav-option-title">${escapeHTML(titleText)}</div>
                    <div class="nav-option-sub">${escapeHTML(subText)}</div>
                </div>
                <span class="material-symbols-outlined">${isSel ? 'radio_button_checked' : 'radio_button_unchecked'}</span>
            `;
            row.onclick = () => {
                if (typeof setElevatorMode === 'function') setElevatorMode(opt.id);
                this.closeOptions();
            };
            menu.appendChild(row);
        });
        menu.hidden = false;
    },

    _prepareNavSheet(titleHtml, subHtml, bodyHtml) {
        if (typeof document === 'undefined') return;
        const sheet = document.getElementById('bottom-sheet');
        const header = document.querySelector('.sheet-header');
        const title = document.getElementById('sheet-title');
        const sub = document.getElementById('sheet-sub');
        const content = document.getElementById('sheet-scroll-content');
        const roomData = document.getElementById('room-data-container');
        const galleryContainer = document.getElementById('gallery-container');
        const footer = document.querySelector('.sheet-footer');

        if (header) header.classList.add('nav-mode');
        if (title) title.innerHTML = titleHtml;
        if (sub) sub.innerHTML = subHtml;
        if (roomData) roomData.style.display = 'none';
        if (galleryContainer) galleryContainer.style.display = 'none';
        if (footer) footer.style.display = 'none';

        let itineraryDiv = document.getElementById('nav-itinerary');
        if (!itineraryDiv && content) {
            itineraryDiv = document.createElement('div');
            itineraryDiv.id = 'nav-itinerary';
            content.appendChild(itineraryDiv);
        }
        if (itineraryDiv) {
            itineraryDiv.style.display = 'block';
            itineraryDiv.innerHTML = bodyHtml;
        }
        if (sheet) {
            sheet.classList.add('open');
            if (typeof collapseToPeek === 'function') collapseToPeek();
        }
    },

    _renderEmptyEditingSheet() {
        const key = !this.target ? 'nav_panel.empty_target' : 'nav_panel.empty_source';
        const msg = typeof t === 'function' ? t(key) : 'Válaszd ki az úti célt';
        const titleText = typeof t === 'function' ? t('nav_panel.title') : 'Útvonaltervezés';
        this._prepareNavSheet(
            `<div style="font-size:20px; font-weight:700; color:var(--text-main);">${escapeHTML(titleText)}</div>`,
            '',
            `<div class="nav-empty-state"><span class="material-symbols-outlined">directions</span><span>${escapeHTML(msg)}</span></div>`
        );
    },

    _renderErrorSheet(reason) {
        const mapKey = {
            no_route: 'nav_panel.err_no_route',
            no_start: 'nav_panel.err_no_start',
            no_target: 'nav_panel.err_no_target',
            same_endpoint: 'nav_panel.err_same',
            too_far: 'nav_panel.err_too_far'
        };
        const msg = typeof t === 'function' ? t(mapKey[reason] || 'nav_panel.err_no_route') : 'Nem található útvonal a két pont között.';
        const titleText = typeof t === 'function' ? t('nav_panel.title') : 'Útvonaltervezés';
        this._prepareNavSheet(
            `<div style="font-size:20px; font-weight:700; color:var(--text-main);">${escapeHTML(titleText)}</div>`,
            '',
            `<div class="nav-info-card"><span class="material-symbols-outlined">error_outline</span><div>${escapeHTML(msg)}</div></div>`
        );
    },

    _renderCrossBuildingSheet(source, target) {
        const sB = source ? source.buildingKey : currentBuildingKey;
        const tB = target ? target.buildingKey : currentBuildingKey;
        const sName = typeof getBuildingName === 'function' ? getBuildingName(sB) : `${sB} épület`;
        const tName = typeof getBuildingName === 'function' ? getBuildingName(tB) : `${tB} épület`;
        const titleText = typeof t === 'function' ? t('nav_panel.cross_title') : 'Épületek közötti útvonal';
        const bodyText = typeof t === 'function' ? t('nav_panel.cross_body') : 'Az épületek közötti navigáció hamarosan érkezik. Addig ezek közül választhatsz:';
        const btnEntrance = typeof t === 'function' ? t('nav_panel.cross_nav_from_entrance', { building: tName }) : `Navigáció a(z) ${tName} főbejáratától`;
        const btnShow = typeof t === 'function' ? t('nav_panel.cross_show_target') : 'Csak a cél mutatása';

        const html = `
            <div class="nav-info-card">
                <span class="material-symbols-outlined">construction</span>
                <div>${escapeHTML(bodyText)}</div>
            </div>
            <div class="nav-info-actions">
                <button class="btn-action btn-nav-to" type="button" onclick="NavPanel.crossNavFromEntrance()">
                    <span class="material-symbols-outlined">directions</span> <span>${escapeHTML(btnEntrance)}</span>
                </button>
                <button class="btn-action btn-nav-from" type="button" onclick="NavPanel.crossShowTargetOnly()">
                    <span class="material-symbols-outlined">location_on</span> <span>${escapeHTML(btnShow)}</span>
                </button>
            </div>
        `;
        this._prepareNavSheet(
            `<div style="font-size:20px; font-weight:700; color:var(--text-main);">${escapeHTML(titleText)}</div>`,
            `<div style="font-size:13px; color:var(--text-sub);">${escapeHTML(sName)} &rarr; ${escapeHTML(tName)}</div>`,
            html
        );
    },

    crossNavFromEntrance() {
        if (!this.target) return;
        const target = this.target;
        const curB = String(currentBuildingKey || '').toUpperCase();
        this.source = makeMainEntranceEndpoint(target.buildingKey);
        if (target.kind === 'remote' && target.remote && target.buildingKey !== curB) {
            this._buildingSwitchInProgress = true;
            if (typeof changeBuilding === 'function') {
                changeBuilding(target.buildingKey, target.remote.autoTerm, target.remote.hitId, false, true);
            }
            this._buildingSwitchInProgress = false;
        } else {
            this.recompute();
        }
    },

    crossShowTargetOnly() {
        const target = this.target;
        this.close({ restore: false });
        if (!target) return;
        if (target.kind === 'remote' && target.remote && typeof changeBuilding === 'function') {
            changeBuilding(target.buildingKey, target.remote.autoTerm, target.remote.hitId);
        } else if (target.feature && typeof openSheet === 'function') {
            openSheet(target.feature);
        }
    }
};

if (typeof window !== 'undefined') {
    window.NavPanel = NavPanel;
}

/**
 * Resolves nearby room context using spatial containment or proximity search.
 * @param {number} lng
 * @param {number} lat
 * @param {string|null} lvl
 * @returns {{type: 'inside'|'near', name: string}|null}
 */
function resolveNearbyRoomContext(lng, lat, lvl) {
    if (typeof turf === 'undefined' || !geoJsonData || !Array.isArray(geoJsonData.features)) return null;
    const pt = turf.point([lng, lat]);
    const candidates = geoJsonData.features.filter(f => {
        const p = f.properties || {};
        if (p.indoor === 'level' || p.indoor === 'wall') return false;
        if (p.building && !p.indoor && !p.room) return false;
        if (lvl && typeof getLevelsFromFeature === 'function') {
            return getLevelsFromFeature(f).includes(String(lvl));
        }
        return true;
    });

    for (const f of candidates) {
        if (f.geometry && (f.geometry.type === 'Polygon' || f.geometry.type === 'MultiPolygon')) {
            try {
                if (turf.booleanPointInPolygon(pt, f)) {
                    const name = typeof formatFeatureName === 'function' ? formatFeatureName(f, currentBuildingKey) : (f.properties && (f.properties.name || f.properties.ref));
                    if (name) {
                        return { type: 'inside', name };
                    }
                }
            } catch (err) {}
        }
    }

    let closest = null;
    let minDistanceKm = Infinity;
    for (const f of candidates) {
        if (!f.geometry) continue;
        const name = typeof formatFeatureName === 'function' ? formatFeatureName(f, currentBuildingKey) : (f.properties && (f.properties.name || f.properties.ref));
        if (!name) continue;
        try {
            const centroid = turf.centroid(f);
            const dist = turf.distance(pt, centroid);
            if (dist < minDistanceKm) {
                minDistanceKm = dist;
                closest = { name, distKm: dist };
            }
        } catch (err) {}
    }

    if (closest && closest.distKm <= 0.03) {
        return { type: 'near', name: closest.name };
    }

    return null;
}

/**
 * Formats a localized subtitle for a custom dropped pin feature using active language dictionary.
 * @param {Object} feature
 * @returns {string}
 */
function formatCustomPinSubtitle(feature) {
    if (!feature) return '';
    const p = feature.properties || {};
    const bKey = feature._buildingKey || p._buildingKey || null;
    const lvl = p.level !== null && p.level !== undefined ? p.level : null;
    const nearInfo = p._nearInfo || (p._nearRoom ? { type: 'near', name: p._nearRoom } : null);
    const distCampus = p._distCampus !== undefined ? p._distCampus : 0;
    const isOutsideCampus = !bKey && (p._isOutsideCampus || distCampus > 2500);

    if (isOutsideCampus) {
        return typeof t === 'function' ? (t('sheet.outside_campus') || 'BME területén kívül') : 'BME területén kívül';
    } else if (bKey && lvl !== null && lvl !== undefined) {
        const mappedLvl = (typeof levelAliases !== 'undefined' && levelAliases[lvl]) ? levelAliases[lvl] : lvl;
        const lvlPrefix = typeof t === 'function' ? (t('sheet.level_prefix') || 'Szint') : 'Szint';
        const bName = typeof getBuildingName === 'function' ? getBuildingName(bKey) : `${bKey} épület`;
        const baseSub = `${bName}, ${lvlPrefix}: ${mappedLvl}`;
        if (nearInfo && nearInfo.name) {
            const nearText = nearInfo.type === 'inside'
                ? (typeof t === 'function' ? t('sheet.inside_room', { room: nearInfo.name }) : `${nearInfo.name} területén`)
                : (typeof t === 'function' ? t('sheet.near_room', { room: nearInfo.name }) : `${nearInfo.name} közelében`);
            return `${baseSub} • ${nearText}`;
        }
        return baseSub;
    } else {
        const campusTitle = typeof t === 'function' ? t('sheet.campus_overview_title') : 'BME Kampusz';
        if (bKey) {
            const bName = typeof getBuildingName === 'function' ? getBuildingName(bKey) : `${bKey} épület`;
            return `${campusTitle} • ${bName}`;
        }
        return campusTitle;
    }
}

/**
 * Creates a synthetic GeoJSON Point feature for a custom dropped pin.
 * @param {number} lng
 * @param {number} lat
 * @param {string|null} bKey
 * @param {string|null} lvl
 * @param {{type: string, name: string}|null} [nearInfo]
 * @returns {Object}
 */
function createCustomPinFeature(lng, lat, bKey, lvl, nearInfo = null) {
    const title = typeof t === 'function' ? t('sheet.custom_pin_title') : 'Kijelölt pont';
    const distCampus = typeof fastDistMeters === 'function' ? fastDistMeters(lat, lng, 47.478, 19.057) : 0;
    const isOutsideCampus = !bKey && distCampus > 2500;
    
    const feat = {
        type: 'Feature',
        id: `custom_pin_${Date.now()}`,
        _isCustomPin: true,
        _buildingKey: bKey || null,
        geometry: {
            type: 'Point',
            coordinates: [lng, lat]
        },
        properties: {
            name: title,
            ref: `${Number(lat).toFixed(6)}, ${Number(lng).toFixed(6)}`,
            level: lvl !== null && lvl !== undefined ? String(lvl) : null,
            _isCustomPin: true,
            _isOutsideCampus: isOutsideCampus,
            _distCampus: distCampus,
            _buildingKey: bKey || null,
            _lat: lat,
            _lng: lng,
            _subTitle: '',
            _nearRoom: nearInfo ? nearInfo.name : null,
            _nearInfo: nearInfo
        }
    };

    feat.properties._subTitle = formatCustomPinSubtitle(feat);
    return feat;
}

/**
 * Renders SVG markup for the custom pin with a minimally rounded tip.
 * @returns {string}
 */
function getCustomPinSvgHtml() {
    return `<svg class="custom-pin-svg" viewBox="0 0 28 36" width="28" height="36" fill="none" xmlns="http://www.w3.org/2000/svg">
        <path class="custom-pin-body" d="M14 1C6.82 1 1 6.82 1 14c0 9.2 11.2 19.3 12.28 20.25a1.1 1.1 0 0 0 1.44 0C15.8 33.3 27 23.2 27 14 27 6.82 21.18 1 14 1z" />
        <circle class="custom-pin-dot" cx="14" cy="13" r="4.2" />
    </svg>`;
}

/**
 * Drops or updates the visual custom pin marker on the map.
 * @param {Object} feature
 */
function dropCustomPinMarker(feature) {
    if (!feature || !feature.geometry) return;
    clearCustomPin(true);

    const coords = feature.geometry.coordinates;
    const el = document.createElement('div');
    el.className = 'custom-pin-marker';
    el.innerHTML = `<div class="custom-pin-icon anim-pop">${getCustomPinSvgHtml()}</div>`;

    el.addEventListener('click', (e) => {
        e.stopPropagation();
        openSheet(feature, true);
        const currentZoom = (map && typeof map.getZoom === 'function') ? map.getZoom() : 19;
        if (currentZoom < 18.5 || !isPointInSafeView(coords[0], coords[1])) {
            moveCameraToSafeView(coords[0], coords[1]);
        }
    });

    activeCustomPinMarker = new maplibregl.Marker({ element: el, anchor: 'bottom' })
        .setLngLat([coords[0], coords[1]])
        .addTo(map);

    activeCustomPinFeature = feature;
    updateCustomPinVisibility();
}

/**
 * Removes active custom pin from map unless protected by active navigation.
 * @param {boolean} [force=false]
 */
function clearCustomPin(force = false) {
    if (!activeCustomPinMarker) return;
    const isNavWaypoint = activeRouteData && (activeRouteData.start === activeCustomPinFeature || activeRouteData.end === activeCustomPinFeature);
    if (!force && isNavWaypoint) return;

    try {
        activeCustomPinMarker.remove();
    } catch (e) {}

    activeCustomPinMarker = null;
    activeCustomPinFeature = null;
}

/**
 * Updates pin marker visibility according to active floor level.
 */
function updateCustomPinVisibility() {
    if (!activeCustomPinMarker || !activeCustomPinFeature) return;
    const pinLvl = activeCustomPinFeature.properties ? activeCustomPinFeature.properties.level : null;
    const el = activeCustomPinMarker.getElement();
    if (!el) return;

    if (pinLvl === null || pinLvl === undefined || String(pinLvl) === String(currentLevel)) {
        el.style.display = '';
    } else {
        el.style.display = 'none';
    }
}

/**
 * Checks whether the given coordinate and pin marker are currently inside
 * the safe visible viewport (not covered by the bottom sheet, top bar, or screen edges).
 * @param {number} lng
 * @param {number} lat
 * @returns {boolean}
 */
function isPointInSafeView(lng, lat) {
    if (!map || typeof map.project !== 'function') return true;
    const pt = map.project([lng, lat]);
    const container = (typeof map.getContainer === 'function') ? map.getContainer() : null;
    const w = container ? (container.clientWidth || window.innerWidth) : (typeof window !== 'undefined' ? window.innerWidth : 800);
    const h = container ? (container.clientHeight || window.innerHeight) : (typeof window !== 'undefined' ? window.innerHeight : 600);

    const isDesktop = typeof isDesktopSidePanel === 'function' && isDesktopSidePanel();
    let topMargin = 85;
    let bottomMargin = 40;
    let leftMargin = 40;
    let rightMargin = 60;

    if (isDesktop) {
        const sheetEl = document.getElementById('bottom-sheet');
        if (sheetEl && sheetEl.classList.contains('visible')) {
            leftMargin = 420;
        }
    } else {
        const sheetH = typeof getSheetTargetHeight === 'function' ? getSheetTargetHeight() : 180;
        bottomMargin = sheetH + 50;
    }

    const pinTop = pt.y - 36;
    return (
        pt.x >= leftMargin &&
        pt.x <= (w - rightMargin) &&
        pinTop >= topMargin &&
        pt.y <= (h - bottomMargin)
    );
}

/**
 * Moves the camera gently to bring the given coordinate into the safe viewport.
 * Automatically zooms in if map is currently zoomed out (zoom < 18.5).
 * @param {number} lng
 * @param {number} lat
 * @param {number} [targetZoom]
 * @param {number} [duration=500]
 */
function moveCameraToSafeView(lng, lat, targetZoom, duration = 500) {
    if (!map) return;
    const isDesktop = typeof isDesktopSidePanel === 'function' && isDesktopSidePanel();
    const sheetH = typeof getSheetTargetHeight === 'function' ? getSheetTargetHeight() : 180;
    const padding = {
        top: 85,
        bottom: isDesktop ? 40 : (sheetH + 50),
        left: isDesktop ? 420 : 40,
        right: 60
    };

    const currentZoom = (typeof map.getZoom === 'function') ? map.getZoom() : 19;
    const finalZoom = targetZoom || (currentZoom < 18.5 ? 19.0 : currentZoom);

    if (typeof map.flyTo === 'function') {
        map.flyTo({
            center: [lng, lat],
            zoom: finalZoom,
            padding: padding,
            duration: duration,
            essential: true
        });
    }
}

/**
 * Legacy compatibility alias for safe viewport checks.
 * @param {number} lng
 * @param {number} lat
 */
function ensurePointInSafeView(lng, lat) {
    const currentZoom = (map && typeof map.getZoom === 'function') ? map.getZoom() : 19;
    if (currentZoom < 18.5 || !isPointInSafeView(lng, lat)) {
        moveCameraToSafeView(lng, lat);
    }
}

let _touchSelectionLockTimeout = null;
let _touchSelectionActive = false;

function _preventSelectStart(e) {
    if (e && typeof e.preventDefault === 'function') {
        e.preventDefault();
    }
}

/**
 * Suppresses native text selection and touch-callout on the bottom sheet
 * during the active touchdown phase of mobile pin dropping.
 * @param {number} [timeoutMs=3000]
 */
function lockTouchSelection(timeoutMs = 3000) {
    _touchSelectionActive = true;
    const sheetEl = document.getElementById('bottom-sheet');
    if (sheetEl && sheetEl.classList) {
        sheetEl.classList.add('suppress-touch-select');
    }
    if (typeof window !== 'undefined' && window.getSelection) {
        try {
            const sel = window.getSelection();
            if (sel && typeof sel.removeAllRanges === 'function') {
                sel.removeAllRanges();
            }
        } catch (e) {}
    }
    if (typeof document !== 'undefined' && document.addEventListener) {
        document.addEventListener('selectstart', _preventSelectStart, { capture: true });
    }
    if (typeof window !== 'undefined' && window.addEventListener) {
        window.addEventListener('touchend', unlockTouchSelection, { once: true, passive: true });
        window.addEventListener('touchcancel', unlockTouchSelection, { once: true, passive: true });
    }

    if (_touchSelectionLockTimeout) {
        clearTimeout(_touchSelectionLockTimeout);
    }
    _touchSelectionLockTimeout = setTimeout(() => {
        unlockTouchSelection();
    }, timeoutMs);
}

/**
 * Releases touch selection suppression once user lifts finger.
 */
function unlockTouchSelection() {
    if (_touchSelectionLockTimeout) {
        clearTimeout(_touchSelectionLockTimeout);
        _touchSelectionLockTimeout = null;
    }
    if (typeof document !== 'undefined' && document.removeEventListener) {
        document.removeEventListener('selectstart', _preventSelectStart, { capture: true });
    }
    if (typeof window !== 'undefined' && window.getSelection) {
        try {
            const sel = window.getSelection();
            if (sel && typeof sel.removeAllRanges === 'function') {
                sel.removeAllRanges();
            }
        } catch (e) {}
    }

    setTimeout(() => {
        _touchSelectionActive = false;
        const sheetEl = document.getElementById('bottom-sheet');
        if (sheetEl && sheetEl.classList) {
            sheetEl.classList.remove('suppress-touch-select');
        }
        if (typeof window !== 'undefined' && window.getSelection) {
            try {
                const sel = window.getSelection();
                if (sel && typeof sel.removeAllRanges === 'function') {
                    sel.removeAllRanges();
                }
            } catch (e) {}
        }
    }, 100);
}

/**
 * Handles coordinate selection from long-press, contextmenu, or deep-link.
 * @param {number} lng
 * @param {number} lat
 * @param {{skipFly?: boolean, fromTouch?: boolean, fromDeepLink?: boolean, nearRoom?: string}} [options]
 * @returns {Object}
 */
function handleCoordinateSelection(lng, lat, options = {}) {
    if (options.fromTouch && typeof lockTouchSelection === 'function') {
        lockTouchSelection();
    }

    let detectedBuilding = null;
    if (typeof findCampusBuildingAt === 'function') {
        detectedBuilding = findCampusBuildingAt(lng, lat, true) || findCampusBuildingAt(lng, lat, false);
    }

    const detectedKey = detectedBuilding && detectedBuilding.properties
        ? (detectedBuilding.properties.key || detectedBuilding.properties.code || detectedBuilding.properties.ref || "").toUpperCase()
        : null;

    const buildingHasIndoor = Boolean(detectedKey && typeof BUILDINGS !== 'undefined' && BUILDINGS[detectedKey] && (
        (detectedBuilding && detectedBuilding.properties && (detectedBuilding.properties.hasIndoor === true || detectedBuilding.properties.hasIndoor === 'true')) ||
        BUILDINGS[detectedKey].hasIndoor === true ||
        BUILDINGS[detectedKey].indoor !== false
    ));

    if (buildingHasIndoor && detectedKey !== currentBuildingKey && !options.fromDeepLink && typeof changeBuilding === 'function') {
        const targetZoom = (typeof BUILDINGS !== 'undefined' && BUILDINGS[detectedKey] && BUILDINGS[detectedKey].zoom) 
            ? BUILDINGS[detectedKey].zoom 
            : 19.0;

        const tempFeat = createCustomPinFeature(lng, lat, detectedKey, null, options.nearRoom ? { type: 'near', name: options.nearRoom } : null);
        dropCustomPinMarker(tempFeat);
        moveCameraToSafeView(lng, lat, targetZoom, 750);

        pendingCustomPin = { lon: lng, lat: lat, lvl: null, near: options.nearRoom || null, skipFly: true };
        changeBuilding(detectedKey, null, null, true);
        return null;
    }

    const isIndoor = map && typeof map.getZoom === 'function' && map.getZoom() >= CAMPUS_OVERVIEW_ZOOM && Boolean(currentBuildingKey) && (detectedKey === currentBuildingKey || !detectedKey);
    let bKey = buildingHasIndoor ? currentBuildingKey : detectedKey;
    let lvl = (bKey === currentBuildingKey && isIndoor) ? currentLevel : null;
    let nearInfo = null;

    if (options.nearRoom) {
        nearInfo = { type: 'near', name: options.nearRoom };
    } else if (isIndoor && geoJsonData && Array.isArray(geoJsonData.features)) {
        nearInfo = resolveNearbyRoomContext(lng, lat, lvl);
    }

    const feature = createCustomPinFeature(lng, lat, bKey, lvl, nearInfo);
    dropCustomPinMarker(feature);

    openSheet(feature, true);

    if (options.fromDeepLink && !options.skipFly && map && typeof map.flyTo === 'function') {
        map.flyTo({ center: [lng, lat], zoom: Math.max(map.getZoom(), 19) });
    } else if (!options.skipFly && !options.fromTouch) {
        const currentZoom = (map && typeof map.getZoom === 'function') ? map.getZoom() : 19;
        if (currentZoom < 18.5 || !isPointInSafeView(lng, lat)) {
            setTimeout(() => moveCameraToSafeView(lng, lat), 40);
        }
    }

    return feature;
}

/**
 * Copies coordinates of current custom pin to clipboard.
 */
function copyCustomPinCoords() {
    if (!selectedFeature || !selectedFeature._isCustomPin) return;
    const p = selectedFeature.properties || {};
    const coordsStr = `${Number(p._lat).toFixed(6)}, ${Number(p._lng).toFixed(6)}`;

    if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(coordsStr).then(() => {
            showToast(typeof t === 'function' ? t('toasts.coords_copied') : 'Koordináták másolva!');
        }).catch(() => {
            prompt(typeof t === 'function' ? t('alerts.copy_coords_prompt', 'Másold ki a koordinátákat:') : 'Másold ki a koordinátákat:', coordsStr);
        });
    } else {
        prompt(typeof t === 'function' ? t('alerts.copy_coords_prompt', 'Másold ki a koordinátákat:') : 'Másold ki a koordinátákat:', coordsStr);
    }
}

if (typeof window !== 'undefined') {
    window.toNavEndpoint = toNavEndpoint;
    window.setNavigationSource = setNavigationSource;
    window.setNavigationTarget = setNavigationTarget;
    window.resolveNearbyRoomContext = resolveNearbyRoomContext;
    window.createCustomPinFeature = createCustomPinFeature;
    window.getCustomPinSvgHtml = getCustomPinSvgHtml;
    window.dropCustomPinMarker = dropCustomPinMarker;
    window.clearCustomPin = clearCustomPin;
    window.updateCustomPinVisibility = updateCustomPinVisibility;
    window.isPointInSafeView = isPointInSafeView;
    window.moveCameraToSafeView = moveCameraToSafeView;
    window.ensurePointInSafeView = ensurePointInSafeView;
    window.handleCoordinateSelection = handleCoordinateSelection;
    window.copyCustomPinCoords = copyCustomPinCoords;
    window.getActiveCustomPinMarker = () => activeCustomPinMarker;
    window.getActiveCustomPinFeature = () => activeCustomPinFeature;
    window.setGeoJsonData = (data) => { geoJsonData = data; };
    window.setCampusGeoJsonData = (data) => { campusGeoJsonData = data; };
    window.setSelectedFeature = (f) => { selectedFeature = f; };
    window.computeSafeRouteCamera = computeSafeRouteCamera;
    window.drawRoute = drawRoute;
    window.focusOnRouteSegment = focusOnRouteSegment;
    window.setCurrentRoutePath = (path) => { currentRoutePath = path; };
    window.lockTouchSelection = lockTouchSelection;
    window.unlockTouchSelection = unlockTouchSelection;
    window.isTouchSelectionActive = () => _touchSelectionActive;
    window.parseCoordinateInput = parseCoordinateInput;
    window.selectCoordinateResult = selectCoordinateResult;
    window.formatCustomPinSubtitle = formatCustomPinSubtitle;
    window.getFeatureId = getFeatureId;
    window.shareCurrentState = shareCurrentState;
    window.processUrlParams = processUrlParams;
    window.setLanguageMode = setLanguageMode;
    window.openSheet = openSheet;
    window.setActiveRouteData = (d) => { activeRouteData = d; };
    window.getActiveRouteData = () => activeRouteData;
    window.setCurrentBuildingKey = (k) => { currentBuildingKey = k; };
    window.getCurrentBuildingKey = () => currentBuildingKey;
    window.getPendingCustomPin = () => pendingCustomPin;
    window.setPendingCustomPin = (p) => { pendingCustomPin = p; };
    window.configureDesktopDragRotate = configureDesktopDragRotate;
    window._initMapEventListeners = _initMapEventListeners;
    window._desktopDragState = _desktopDragState;
}

/**
 * Felépíti a navigációs gráfot (útvonalhálózatot) az aktuális épület 
 * térképadatai és a felhasználó hozzáférhetőségi beállításai alapján.
 * Ez a gráf szolgál az A* vagy Dijkstra útvonalkereső algoritmus alapjául.
 */
function buildRoutingGraph() {
    
    // A korábbi gráf teljes ürítése
    navigationGraph.clear();
    
    // Főbejárat alaphelyzetbe állítása a legközelebbi bejárat kereséséhez
    mainEntranceNode = null;
    let potentialEntrances = [];

    // ==========================================
    // 1. SÚLYOZÁS ÉS BÜNTETÉSEK BEÁLLÍTÁSA (ACCESSIBILITY)
    // ==========================================
    
    // Alapértelmezett költségek (távolság-szorzók) meghatározása
    let stairsPenalty = 5.0; // Lépcsőhasználat büntetőszorzója (nehezebb, mint a sík séta)
    let elevatorWeight = 0.5; // Lifthasználat szorzója (gyorsabb/könnyebb a szintváltás)
    let elevatorBoardingCost = 20.0; // Extra "várakozási idő" (távolságban mérve) a liftnél

    // Költségek módosítása a felhasználói beállítás (APP_SETTINGS.elevatorMode) alapján
    switch (APP_SETTINGS.elevatorMode) {
        case 'stairs': 
            // Csak lépcső mód: A lépcsőzés olcsó (szorzó=1), a lift várakozási ideje extrém magas (500)
            stairsPenalty = 1.0; 
            elevatorBoardingCost = 500.0; 
            break;
        case 'balanced':
            // Kiegyensúlyozott mód: Kisebb lépcső büntetés, átlagos lift várakozás
            stairsPenalty = 1.5; 
            elevatorBoardingCost = 30.0; 
            break;
        case 'elevator':
            // Preferált lift mód: Lépcsőzés drága (szorzó=10), a lift azonnali (0 várakozás)
            stairsPenalty = 10.0; 
            elevatorBoardingCost = 0.0; 
            break;
        case 'wheelchair':
            // Kerekesszékes mód: Lépcsőhasználat tiltva (végtelen közeli büntetés), lift azonnali
            stairsPenalty = 9999.0; 
            elevatorBoardingCost = 0.0;
            break;
    }

    // ==========================================
    // 2. ÉL (EDGE) HOZZÁADÁS LOGIKÁJA A GRÁFHOZ
    // ==========================================
    
    /**
     * Belső segédfüggvény két csomópont összekötésére a gráfban a megfelelő súllyal.
     * @param {Object} node1 - Kezdőpont (lat, lon, level).
     * @param {Object} node2 - Végpont (lat, lon, level).
     * @param {string} type - A kapcsolat típusa ('walk', 'stairs_inter', 'elevator').
     */
    const addEdge = (node1, node2, type, edgeMeta = null) => {
        // Valós földrajzi távolság kiszámítása a két pont között méterben (gyors, síkbeli)
        let dist = fastDistMeters(node1.lat, node1.lon, node2.lat, node2.lon);
        
        // Költségmódosítás a kapcsolat típusa alapján
        if (type === 'stairs_inter') {
            // A virtuális lépcsőházi bekötések (amikor a szintváltás a poligon közepén történik)
            // "olcsók" maradnak (min 4.0 méter * büntetés), hogy az algoritmus ne vigyen el 
            // egy irreálisan messzi, de valós geometriájú lépcsőhöz.
            dist = Math.max(dist, 4.0) * stairsPenalty;
        }
        else if (type === 'elevator') {
            dist = Math.max(dist, 1.0) * elevatorWeight; 
        } else {
            dist = Math.max(dist, 0.1); // Nullás távolság elkerülése a hagyományos sétánál
        }

        // Egyedi csomópont-kulcsok generálása
        const k1 = toKey(node1.lat, node1.lon, node1.level);
        const k2 = toKey(node2.lat, node2.lon, node2.level);
        
        // Önhivatkozások (loop) kiszűrése
        if (k1 === k2) return;
        
        // Csomópontok inicializálása a gráfban, ha még nem léteznek
        if (!navigationGraph.has(k1)) navigationGraph.set(k1, []);
        if (!navigationGraph.has(k2)) navigationGraph.set(k2, []);
        
        // Kétirányú kapcsolat (él) hozzáadása a gráfhoz az adott költséggel (dist)
        const edge1 = { key: k2, dist: dist, lat: node2.lat, lon: node2.lon, level: node2.level };
        const edge2 = { key: k1, dist: dist, lat: node1.lat, lon: node1.lon, level: node1.level };
        if (edgeMeta) {
            Object.assign(edge1, edgeMeta);
            Object.assign(edge2, edgeMeta);
        }
        navigationGraph.get(k1).push(edge1);
        navigationGraph.get(k2).push(edge2);
    };

    // ==========================================
    // 3. TÉRKÉPELEMEK (FEATURES) FELDOLGOZÁSA ÉS BEKÖTÉSE
    // ==========================================

    // Liftek kigyűjtése
    const elevators = geoJsonData.features.filter(f => f.properties.highway === 'elevator' || f.properties.room === 'elevator');
    
    // Poligon típusú (zárt területű) lépcsőházak kigyűjtése
    const verticalStairs = geoJsonData.features.filter(f => 
        (f.properties.room === 'stairs' || f.properties.indoor === 'staircase' || f.properties.room === 'staircase')
        && (f.geometry.type === 'Polygon' || f.geometry.type === 'MultiPolygon')
    );

    // Általános térképelemek iterációja (folyosók, vonalas lépcsők, bejáratok)
    geoJsonData.features.forEach(f => {
        const p = f.properties;
        
        // --- FOLYOSÓK (Corridors) ---
        if (p.highway === 'corridor' && f.geometry.type === 'LineString') {
            const level = getLevelsFromFeature(f)[0] || "0"; 
            const coords = f.geometry.coordinates; 
            const isBridge = (p.bridge === 'yes' || p.indoor === 'bridge' || (p.name && /híd|bridge/i.test(p.name)));
            const edgeMeta = isBridge ? { isBridge: true, bridgeName: p.name || '' } : null;
            // A vonal szegmenseinek (töréspontjainak) összekötése lépésről lépésre
            for (let i = 0; i < coords.length - 1; i++) {
                addEdge({ lat: coords[i][1], lon: coords[i][0], level }, { lat: coords[i+1][1], lon: coords[i+1][0], level }, isBridge ? 'bridge' : 'walk', edgeMeta);
            }
        }

        // --- HAGYOMÁNYOS LÉPCSŐK (LineString Steps) ---
        if (p.highway === 'steps' && f.geometry.type === 'LineString') {
            const levels = getLevelsFromFeature(f);
            if (levels.length > 0) {
                const minL = levels[0];
                const maxL = levels[levels.length - 1];
                const coords = f.geometry.coordinates;

                if (minL === maxL) { 
                    // Szinten belüli lépcső (pl. pár fok egy küszöbnél) -> normál séta
                    const lvl = minL;
                    for (let i = 0; i < coords.length - 1; i++) {
                        addEdge({ lat: coords[i][1], lon: coords[i][0], level: lvl }, { lat: coords[i+1][1], lon: coords[i+1][0], level: lvl }, 'walk');
                    }
                } else { 
                    // Szinteket összekötő lépcső
                    // Kerekesszékes módban ezeket a kapcsolatokat nem adjuk hozzá a gráfhoz
                    if (APP_SETTINGS.elevatorMode === 'wheelchair') return; 
                    
                    const startP = { lat: coords[0][1], lon: coords[0][0] };
                    const endP = { lat: coords[coords.length-1][1], lon: coords[coords.length-1][0] };
                    
                    // Kétirányú kapcsolat a szintek között
                    addEdge({ ...startP, level: minL }, { ...endP, level: maxL }, 'stairs_inter');
                    addEdge({ ...startP, level: maxL }, { ...endP, level: minL }, 'stairs_inter');
                }
            }
        }
        
        // --- FŐBEJÁRAT/AJTÓK GYŰJTÉSE ---
        if (p.entrance || p.door) {
            potentialEntrances.push(f);
        }
    });

    // --- FŐBEJÁRAT KIVÁLASZTÁSA (PONTOZÁS ALAPJÁN) ---
    let bestEntranceScore = Infinity;
    
    potentialEntrances.forEach(f => {
        const p = f.properties;
        const isWheelchairMode = APP_SETTINGS.elevatorMode === 'wheelchair';
        
        // Ha akadálymentes mód van, de nem akadálymentes a bejárat, az nem jó
        if (isWheelchairMode && p.wheelchair !== 'yes') return;

        const lvl = getLevelsFromFeature(f)[0] || "0";
        const coords = [f.geometry.coordinates[1], f.geometry.coordinates[0]];
        let score = fastDistMeters(coords[0], coords[1], currentBuilding.center[0], currentBuilding.center[1]);
        
        // Főbejáratoknak nagy előnyt adunk
        if (p.entrance === 'main') score -= 10000;
        else if (p.entrance === 'yes') score -= 5000;
        
        if (score < bestEntranceScore) {
            bestEntranceScore = score;
            mainEntranceNode = { lat: coords[0], lon: coords[1], level: lvl, properties: p };
        }
    });

    // Ha kerekesszékkel nem találtunk semmit, fallback a legközelebbi sima bejáratra
    if (!mainEntranceNode && APP_SETTINGS.elevatorMode === 'wheelchair') {
        console.warn("Nincs akadálymentes bejárat a térképen! Fallback normál bejáratra.");
        potentialEntrances.forEach(f => {
            const p = f.properties;
            const lvl = getLevelsFromFeature(f)[0] || "0";
            const coords = [f.geometry.coordinates[1], f.geometry.coordinates[0]];
            let score = fastDistMeters(coords[0], coords[1], currentBuilding.center[0], currentBuilding.center[1]);
            
            if (p.entrance === 'main') score -= 10000;
            else if (p.entrance === 'yes') score -= 5000;
            
            if (score < bestEntranceScore) {
                bestEntranceScore = score;
                mainEntranceNode = { lat: coords[0], lon: coords[1], level: lvl, properties: p };
            }
        });
    }

    // ==========================================
    // 4. VERTIKÁLIS KAPCSOLATOK (LIFTEK ÉS POLIGON LÉPCSŐK)
    // ==========================================

    // --- LIFTEK BEKÖTÉSE ---
    elevators.forEach(f => {
        const levels = getLevelsFromFeature(f);
        if (levels.length < 2) return; // Ha csak 1 szintje van, nem lift
        
        // A lift geometriai középpontjának (aknájának) meghatározása
        const center = turf.centroid(f);
        const liftLon = center.geometry.coordinates[0];
        const liftLat = center.geometry.coordinates[1];

        // A szintek függőleges összekötése az aknán belül
        for (let i = 0; i < levels.length - 1; i++) {
            addEdge({ lat: liftLat, lon: liftLon, level: levels[i] }, { lat: liftLat, lon: liftLon, level: levels[i+1] }, 'elevator');
        }

        // A liftakna rákötése az épület folyosóhálózatára minden érintett szinten.
        // Alkalmazza a beállított beszállási költséget (várakozási időt).
        connectVerticalShaftToCorridor(f, levels, liftLat, liftLon, elevatorBoardingCost, false, addEdge);
    });

    // --- POLIGON LÉPCSŐHÁZAK BEKÖTÉSE ---
    verticalStairs.forEach(f => {
        // Kerekesszékes módban a lépcsőházak teljes mértékben kimaradnak a gráfból
        if (APP_SETTINGS.elevatorMode === 'wheelchair') return;

        const levels = getLevelsFromFeature(f);
        if (levels.length < 2) return;
        
        // A lépcsőház geometriai középpontjának meghatározása
        const center = turf.centroid(f);
        const stairLon = center.geometry.coordinates[0];
        const stairLat = center.geometry.coordinates[1];

        // A szintek függőleges összekötése a lépcsőházon belül
        for (let i = 0; i < levels.length - 1; i++) {
            addEdge({ lat: stairLat, lon: stairLon, level: levels[i] }, { lat: stairLat, lon: stairLon, level: levels[i+1] }, 'stairs_inter');
        }

        // A lépcsőház rákötése a folyosóhálózatra.
        // 'isVirtualStair = true' paraméterrel a csatlakozási távolság nem kap extra büntetést,
        // így az algoritmus hajlandó lesz "bemenni" a poligon közepére a szintváltáshoz.
        connectVerticalShaftToCorridor(f, levels, stairLat, stairLon, 0, true, addEdge);
    });
}

/**
 * Összeköti egy vertikális akna (lift vagy lépcsőház) középpontját a legközelebbi 
 * folyosóval az összes érintett szinten a navigációs gráfban.
 * Kiszámítja a legközelebbi pontot a folyosó geometriáján, és létrehozza a kétirányú 
 * kapcsolatot a megadott felszállási költség (boardingCost) és távolság alapján.
 * * @param {Object} shaftFeature - A vertikális aknát reprezentáló GeoJSON térképelem.
 * @param {Array<string>} levels - A vertikális akna által érintett szintek tömbje.
 * @param {number} lat - Az akna középpontjának földrajzi szélessége.
 * @param {number} lon - Az akna középpontjának földrajzi hosszúsága.
 * @param {number} boardingCost - A beszállási/várakozási költség (büntetés) méterben kifejezve.
 * @param {boolean} isVirtualStair - Jelzi, ha poligon alapú lépcsőházról van szó, 
 * ahol a geometriai középpont és a folyosó távolságát minimalizálni kell.
 * @param {Function} addEdgeFn - A gráf élét hozzáadó segédfüggvény.
 */
function connectVerticalShaftToCorridor(shaftFeature, levels, lat, lon, boardingCost, isVirtualStair, addEdgeFn) {
    levels.forEach(lvl => {
        let bestDist = Infinity; 
        let bestPoint = null;
        
        // Keresési sugár meghatározása méterben.
        // Nagyobb kiterjedésű lépcsőházak esetén a geometriai középpont (centroid) 
        // távolabb eshet a folyosótól, ezért 50 méteres sugarat alkalmazunk.
        const SNAP_RADIUS = 50.0; 

        // Végigiterálunk az összes térképelemen a legközelebbi folyosó megtalálásához
        geoJsonData.features.forEach(corr => {
            if (corr.properties.highway === 'corridor' && corr.geometry.type === 'LineString') {
                const cLvls = getLevelsFromFeature(corr);
                
                // Csak az azonos szinten lévő folyosókat vizsgáljuk
                if (cLvls.includes(lvl)) {
                    const line = turf.lineString(corr.geometry.coordinates);
                    const pt = turf.point([lon, lat]);
                    
                    // A folyosó vonalának az aknához legközelebbi pontjának meghatározása
                    const snapped = turf.nearestPointOnLine(line, pt);
                    const d = snapped.properties.dist * 1000; // Távolság átváltása méterre
                    
                    // Ha a pont közelebb van az eddigi legjobbnál és a maximális sugáron belül esik
                    if (d < bestDist && d < SNAP_RADIUS) { 
                        bestDist = d; 
                        bestPoint = snapped; 
                    }
                }
            }
        });

        // Ha sikeresen találtunk csatlakozási pontot a folyosón
        if (bestPoint) {
            const corrLat = bestPoint.geometry.coordinates[1];
            const corrLon = bestPoint.geometry.coordinates[0];
            
            // Valós távolság kiszámítása az akna középpontja és a folyosói csatlakozópont között
            let dist = fastDistMeters(lat, lon, corrLat, corrLon);
            
            // Virtuális lépcsőházak esetén a belső távolságot minimalizáljuk.
            // Ezzel elkerülhető, hogy a nagy alapterületű lépcsőházak geometriai középpontja 
            // miatti távolság aránytalanul megnövelje az útvonal költségét.
            if (isVirtualStair) {
                dist = 1.0; 
            }

            // A végső költség (súly) kiszámítása a távolság és a várakozási idő (boardingCost) összeadásával
            const finalDist = dist + boardingCost;
            
            // Egyedi csomópont-kulcsok generálása a gráfhoz az összekötendő koordináták alapján
            const k1 = toKey(lat, lon, lvl);
            const k2 = toKey(corrLat, corrLon, lvl);
            
            // Csomópontok inicializálása a gráfban, ha korábban nem léteztek
            if (!navigationGraph.has(k1)) navigationGraph.set(k1, []);
            if (!navigationGraph.has(k2)) navigationGraph.set(k2, []);
            
            // A kétirányú kapcsolat (él) hozzáadása a navigációs gráfhoz
            navigationGraph.get(k1).push({ key: k2, dist: finalDist, lat: corrLat, lon: corrLon, level: lvl });
            navigationGraph.get(k2).push({ key: k1, dist: finalDist, lat: lat, lon: lon, level: lvl });
        }
    });
}

/**
 * Megkeresi és összegyűjti egy adott helyiséghez (szobához) tartozó ajtókat és bejáratokat.
 * Az azonosítás térbeli elemzésen (távolságmérésen) és szint-egyezésen alapul.
 * Az algoritmus azokat a pontokat tekinti a szoba ajtajának, amelyek megegyező szinten 
 * találhatóak, és a távolságuk a szoba falától (körvonalától) nem haladja meg az 1.2 métert.
 * * @param {Object} roomFeature - A vizsgált helyiséget reprezentáló GeoJSON térképelem (jellemzően Polygon).
 * @returns {Array<Object>} Az azonosított ajtókat tartalmazó GeoJSON elemek tömbje. 
 * Hiba vagy találat hiánya esetén üres tömbbel tér vissza.
 */
function getDoorsForRoom(roomFeature) {
    if (!roomFeature || roomFeature.geometry.type === 'Point') return [];
    
    // A szoba geometriájának (poligon) és szintadatainak inicializálása a Turf.js segítségével
    const roomPoly = turf.polygon(roomFeature.geometry.coordinates);
    const roomLevels = getLevelsFromFeature(roomFeature);
    const doors = [];

    // A szoba poligonjának átalakítása vonal-geometriává (LineString) a peremvonal menti pontos távolságméréshez
    const roomLine = turf.polygonToLine(roomPoly);
    if (!roomLine) return []; // Hibakezelés sikertelen konverzió esetén

    // Iteráció a globális térképadatok összes elemén az ajtók felkutatására
    geoJsonData.features.forEach(f => {
        // A geometriai típus szűrése: a vizsgálatot kizárólag pont (Point) típusú elemekre korlátozzuk
        if (f.geometry.type !== 'Point') return;
        
        const p = f.properties;
        
        // Logikai szűrés: csak azokat a pontokat vizsgáljuk, amelyek bejárat (entrance) vagy ajtó (door) tulajdonságúak
        if (!p.entrance && !p.door) return;

        // Szint alapú érvényesítés: megvizsgáljuk, hogy az ajtó és a szoba rendelkezik-e közös szinttel (metszet)
        const doorLevels = getLevelsFromFeature(f);
        const commonLevel = roomLevels.some(l => doorLevels.includes(l));
        if (!commonLevel) return; // Ha nincs közös szint, a pont nem tartozhat ehhez a szobához

        // Térbeli távolságmérés: az ajtó koordinátája és a szoba körvonala (fala) közötti legrövidebb távolság kiszámítása
        const pt = turf.point(f.geometry.coordinates);
        const dist = turf.pointToLineDistance(pt, roomLine, {units: 'meters'});
        
        // Tolerancia vizsgálat: ha az ajtó legfeljebb 1.2 méterre van a faltól, a szobához tartozónak tekintjük
        if (dist < 1.2) {
            doors.push(f);
        }
    });

    // Az érvényes, szobához társított ajtó-elemek listájának visszaadása
    return doors;
}

/**
 * Dinamikusan beilleszt egy új csomópontot a meglévő navigációs gráfba.
 * Elsődlegesen arra szolgál, hogy egy útvonaltervezési végpontot (például egy szoba középpontját)
 * rácsatlakoztassa a legközelebbi folyosóhálózatra (snapping). Ha a pont már létezik,
 * vagy a csatlakozás sikeres, visszatér az új vagy meglévő csomópont adataival.
 * * @param {number} targetLat - A beillesztendő pont földrajzi szélessége.
 * @param {number} targetLon - A beillesztendő pont földrajzi hosszúsága.
 * @param {string} targetLevel - A beillesztendő pont szintje (emelet azonosító).
 * @param {number} [maxDistanceMeters=5.0] - A maximális keresési sugár méterben a folyosóra illesztéshez.
 * @param {Object|null} [sourceFeature=null] - Opcionális térképelem referencia (a specifikus ajtókeresés külső logikába van kiszervezve).
 * @returns {Object|null} Az illesztett csomópont objektuma ({key, lat, lon, level}), vagy null, ha a beillesztés sikertelen.
 */
function injectNodeIntoGraph(targetLat, targetLon, targetLevel, maxDistanceMeters = 5.0, sourceFeature = null) {
    
    // --- 1. MEGLÉVŐ CSOMÓPONT KERESÉSE ---
    // Generálunk egy egyedi azonosítót a célpont koordinátái alapján.
    // Ha ezen a pontos helyen már létezik csomópont a gráfban, azonnal visszatérünk az adataival.
    const exactKey = toKey(targetLat, targetLon, targetLevel);
    if (navigationGraph.has(exactKey)) {
        return { key: exactKey, lat: targetLat, lon: targetLon, level: targetLevel };
    }

    // --- 2. FOLYOSÓRA TÖRTÉNŐ ILLESZTÉS (SNAPPING) ---
    let bestConnection = null;
    let minConnDist = Infinity;

    // Végigiterálunk a térképelemeken a legmegfelelőbb csatlakozási pont megtalálásához.
    geoJsonData.features.forEach(f => {
        // Csak a vonal típusú (LineString) folyosókat (corridor) vizsgáljuk.
        if (f.properties.highway !== 'corridor' || f.geometry.type !== 'LineString') return;
        
        // Szűrés a megfelelő szintre: csak az azonos emeleten lévő folyosókat vesszük figyelembe.
        const levels = getLevelsFromFeature(f);
        if (!levels.includes(targetLevel)) return;

        // A legközelebbi pont kiszámítása a folyosó vonalán a Turf.js segítségével.
        const line = turf.lineString(f.geometry.coordinates);
        const pt = turf.point([targetLon, targetLat]);
        const snapped = turf.nearestPointOnLine(line, pt);
        
        // A távolság átváltása kilométerből méterbe az összehasonlításhoz.
        const dist = snapped.properties.dist * 1000;

        // Ha a talált pont közelebb van az eddigi legjobbnál, és a megengedett maximális távolságon belül esik,
        // rögzítjük a csatlakozási pont adatait.
        if (dist < minConnDist && dist < maxDistanceMeters) {
            minConnDist = dist;
            bestConnection = {
                type: 'new',
                newLat: snapped.geometry.coordinates[1],
                newLon: snapped.geometry.coordinates[0],
                segment: f,
                snappedPoint: snapped
            };
        }
    });

    // --- 3. A CSATLAKOZÁSI PONT BEILLESZTÉSE A GRÁFBA ---
    if (bestConnection) {
        const newLat = bestConnection.newLat;
        const newLon = bestConnection.newLon;
        const newKey = toKey(newLat, newLon, targetLevel);
        
        // Ellenőrizzük, hogy a kiszámított új csatlakozási pont egybeesik-e egy már meglévő csomóponttal a gráfban.
        if (navigationGraph.has(newKey)) return { key: newKey, lat: newLat, lon: newLon, level: targetLevel };

        // Új csomópont inicializálása a navigációs gráf adatszerkezetében.
        if (!navigationGraph.has(newKey)) navigationGraph.set(newKey, []);

        // A folyosó vonalszakaszának és az illesztett pont indexének kinyerése.
        const coords = bestConnection.segment.geometry.coordinates;
        const idx = bestConnection.snappedPoint.properties.index;
        
        // Ha az index érvényes, beillesztjük a pontot a szegmens két eredeti végpontja (p1 és p2) közé.
        if (idx !== undefined && idx < coords.length - 1) {
            const p1 = { lat: coords[idx][1], lon: coords[idx][0], level: targetLevel };
            const p2 = { lat: coords[idx+1][1], lon: coords[idx+1][0], level: targetLevel };
            
            const k1 = toKey(p1.lat, p1.lon, p1.level);
            const k2 = toKey(p2.lat, p2.lon, p2.level);
            
            // Távolságok kiszámítása az új pont és az eredeti végpontok között.
            let d1 = fastDistMeters(newLat, newLon, p1.lat, p1.lon);
            let d2 = fastDistMeters(newLat, newLon, p2.lat, p2.lon);
            
            // Biztosítjuk, hogy ne jöjjön létre zérus hosszúságú él (minimum 10 cm).
            d1 = Math.max(d1, 0.1); 
            d2 = Math.max(d2, 0.1);
            
            // A kapcsolat típusa alapértelmezetten gyalogos séta.
            const type = 'walk'; 
            const segProps = bestConnection.segment ? bestConnection.segment.properties : null;
            const isBridge = segProps && (segProps.bridge === 'yes' || segProps.indoor === 'bridge' || (segProps.name && /híd|bridge/i.test(segProps.name)));
            const edgeMeta = isBridge ? { isBridge: true, bridgeName: segProps.name || '' } : null;

            // A kétirányú élek (kapcsolatok) felépítése az új pont és a folyosó megszakított szakaszai között.
            if (navigationGraph.has(k1)) {
                const e1 = { key: k1, dist: d1, lat: p1.lat, lon: p1.lon, level: targetLevel };
                const e2 = { key: newKey, dist: d1, lat: newLat, lon: newLon, level: targetLevel };
                if (edgeMeta) { Object.assign(e1, edgeMeta); Object.assign(e2, edgeMeta); }
                navigationGraph.get(newKey).push(e1);
                navigationGraph.get(k1).push(e2);
            }
            
            if (navigationGraph.has(k2)) {
                const e1 = { key: k2, dist: d2, lat: p2.lat, lon: p2.lon, level: targetLevel };
                const e2 = { key: newKey, dist: d2, lat: newLat, lon: newLon, level: targetLevel };
                if (edgeMeta) { Object.assign(e1, edgeMeta); Object.assign(e2, edgeMeta); }
                navigationGraph.get(newKey).push(e1);
                navigationGraph.get(k2).push(e2);
            }
            
            // Visszatérünk a sikeresen beillesztett csomópont adataival.
            return { key: newKey, lat: newLat, lon: newLon, level: targetLevel };
        }
    }
    
    // Ha semmilyen módon nem sikerült a beillesztés (pl. nincs folyosó a közelben), null értékkel térünk vissza.
    return null;
}

/**
 * Megkeresi a navigációs gráf egy adott szintjéhez tartozó legközelebbi csomópontot 
 * a megadott koordinátákhoz képest, egy előre definiált tűréshatáron belül.
 * Ez a segédfüggvény kritikus szerepet játszik abban, hogy a felhasználói 
 * kattintásokat vagy térképi elemeket meglévő hálózati pontokhoz lehessen kötni.
 *
 * @param {number} targetLat - A célpont földrajzi szélessége.
 * @param {number} targetLon - A célpont földrajzi hosszúsága.
 * @param {string} targetLevel - A vizsgálandó szint (emelet) azonosítója.
 * @param {number} [toleranceMeters=5.0] - A keresési sugár (tűréshatár) méterben kifejezve.
 * @returns {Object|null} A legközelebbi csomópont objektuma ({key, lat, lon, level}), 
 * vagy null, ha nincs találat a tűréshatáron belül.
 */
function findNearestNodeInGraph(targetLat, targetLon, targetLevel, toleranceMeters = 5.0) {
    let minDist = Infinity; 
    let bestNode = null;
    const searchLevel = targetLevel || "0";
    
    // Iteráció a globális navigációs gráf összes csomópontján
    for (const [key, neighbors] of navigationGraph.entries()) {
        // A csomópont kulcsának (formátum: lat,lon,level) felbontása alkatrészeire
        const parts = key.split(',');
        const lat = parseFloat(parts[0]); 
        const lon = parseFloat(parts[1]); 
        const lvl = parts[2];
        
        // Szint alapú szűrés: csak az azonos emeleten lévő pontokat vizsgáljuk
        if (lvl !== searchLevel) continue;
        
        // A geometriai távolság kiszámítása a keresett koordináta és a csomópont között
        const d = fastDistMeters(targetLat, targetLon, lat, lon);
        
        // Legjobb találat frissítése, ha a távolság a tűréshatáron belül van és kisebb az eddigi minimumnál
        if (d < toleranceMeters && d < minDist) { 
            minDist = d; 
            bestNode = { key: key, lat: lat, lon: lon, level: lvl }; 
        }
    }
    
    return bestNode;
}

/**
 * Megjeleníti vagy elrejti a "Közelben" POI rácsot a Bottom Sheet-en belül.
 */
function toggleNearbyMenu() {
    if (selectedFeature) {
        const p = selectedFeature.properties || {};
        if (p._isBuilding || p._isCampusOverview || p.room === 'building' || p.building || selectedFeature._isBuilding) return;
    }
    const btn = document.querySelector('.btn-nearby');
    let container = document.getElementById('nearby-menu-container');
    
    // Ha már nyitva van, bezárjuk és visszaállítjuk az eredeti adatokat
    if (container) {
        container.remove();
        document.getElementById('room-data-container').style.display = 'block';
        if (btn) btn.classList.remove('active');
        
        // Visszaanimáljuk az eredeti magasságra mobilon
        if (!isDesktopSidePanel()) {
            _sheetState = 'auto';
            syncSheetHeight({ animate: true });
        }
        return;
    }

    // Ha nincs nyitva, létrehozzuk
    if (btn) btn.classList.add('active');
    document.getElementById('room-data-container').style.display = 'none'; // Eredeti tartalom elrejtése
    
    container = document.createElement('div');
    container.id = 'nearby-menu-container';
    const nearbyPromptResolved = typeof t === 'function' ? t('poi.nearby_title', 'Mit keresel a közelben?') : "Mit keresel a közelben?";
    const nearbyTitle = (nearbyPromptResolved && nearbyPromptResolved !== 'poi.nearby_title') ? nearbyPromptResolved : "Mit keresel a közelben?";
    container.innerHTML = `<h4 style="margin: 15px 0 5px 0; text-align: center; font-size: 13px; opacity: 0.6; text-transform: uppercase;">${nearbyTitle}</h4>`;
    
    const grid = document.createElement('div');
    grid.className = 'poi-grid-container';
    grid.style.border = 'none'; // Itt nem kell elválasztó vonal
    grid.style.background = 'transparent';

    for (const [key, config] of Object.entries(POI_TYPES)) {
        if (config.hideInGrid) continue; // Rejtett kategóriák átugrása
        const item = document.createElement('div');
        item.className = 'poi-grid-item';
        const poiDisplayName = typeof getPoiName === 'function' ? getPoiName(key) : config.name;
        item.innerHTML = `
            <div class="poi-grid-icon" style="background-color: ${config.color}">
                <span class="material-symbols-outlined">${config.icon}</span>
            </div>
            <span class="poi-grid-label">${poiDisplayName}</span>
        `;
        
        item.onclick = () => {
            // Kattintás után bezárjuk a menüt és elindítjuk a keresést
            container.remove();
            document.getElementById('room-data-container').style.display = 'block';
            if (btn) btn.classList.remove('active');
            findNearestPOI(key);
        };
        grid.appendChild(item);
    }
    
    container.appendChild(grid);
    document.getElementById('sheet-scroll-content').insertBefore(container, document.getElementById('room-data-container'));
    
    // A sheet magasságának újrakalkulálása a POI rács méretéhez mobilon
    if (!isDesktopSidePanel()) {
        _sheetState = 'auto';
        syncSheetHeight({ animate: true });
    }
}

/**
 * Visszaállítja a "Közelben" menü állapotát az alapértelmezettre.
 * Eltünteti a POI gridet és inaktívvá teszi a gombot.
 */
function resetNearbyMenu() {
    const container = document.getElementById('nearby-menu-container');
    if (container) container.remove();
    
    const btn = document.querySelector('.btn-nearby');
    if (btn) btn.classList.remove('active');
}

/**
 * Megkeresi a legközelebbi adott típusú POI-t a megadott pozícióhoz.
 * @param {string} typeKey - A POI típusa.
 * @param {string} fromKey - A kiinduló csomópont kulcsa.
 */
function findNearestPOI(typeKey) {
    if (!selectedFeature) { 
        alert(typeof t === 'function' ? t('alerts.choose_start_point', 'Először válassz ki egy kiindulópontot a térképen!') : "Először válassz ki egy kiindulópontot a térképen!"); 
        return; 
    }

    const config = POI_TYPES[typeKey];
    const c = turf.centroid(selectedFeature);
    const startLvl = getLevelsFromFeature(selectedFeature)[0] || "0";
    
    if (!geoJsonData || !geoJsonData.features) return;

    // Alap szűrés a konfiguráció alapján
    let targets = geoJsonData.features.filter(f => config.filter(f.properties));

    // Specifikus beállítások alkalmazása (pl. női/férfi WC)
    if (typeKey === 'toilet') {
        const mode = (typeof APP_SETTINGS !== 'undefined' && APP_SETTINGS.toiletMode) ? APP_SETTINGS.toiletMode : 'all';
        const isAcc = (typeof APP_SETTINGS !== 'undefined' && APP_SETTINGS.toiletAccessible);
        
        targets = targets.filter(f => {
            const p = f.properties;
            
            // Ha az akadálymentes mód aktív, a nemek szerinti szűrést ignoráljuk (mert nem lenne találat)
            if (!isAcc) {
                if (mode === 'male' && p.female === 'yes' && p.male !== 'yes') return false; 
                if (mode === 'female' && p.male === 'yes' && p.female !== 'yes') return false;
            }
            return true;
        });
    }

    if (targets.length === 0) { 
        const poiName = typeof getPoiName === 'function' ? getPoiName(typeKey) : (config ? config.name : typeKey);
        alert(typeof t === 'function' ? t('alerts.poi_not_found', { poi: poiName.toLowerCase() }, `Nem találtam ${poiName.toLowerCase()}t ezen a térképen!`) : `Nem találtam ${poiName.toLowerCase()}t ezen a térképen!`); 
        return; 
    }

    // Heurisztikus pontozás (távolság + szintváltás büntetése)
    targets.forEach(t => {
        const tc = turf.centroid(t); 
        const distAir = turf.distance(c, tc) * 1000; 
        const tLvl = getLevelsFromFeature(t)[0] || "0";
        const levelDiff = Math.abs(parseFloat(startLvl) - parseFloat(tLvl));
        
        t._score = distAir + (levelDiff * 2000); 
    });

    // A legalacsonyabb pontszámú (legjobb) jelölt kiválasztása
    const bestTarget = targets.sort((a,b) => a._score - b._score)[0];

    if (bestTarget) {
        if (typeof NavPanel !== 'undefined' && !(typeof IS_EMBED_MODE !== 'undefined' && IS_EMBED_MODE)) {
            NavPanel.open({
                source: toNavEndpoint(selectedFeature),
                target: toNavEndpoint(bestTarget),
                restoreFeature: selectedFeature
            });
        } else {
            startNavigation(bestTarget, selectedFeature);
        }
    } else {
        alert(typeof t === 'function' ? t('alerts.search_error') : "Hiba a keresés során.");
    }
}

/**
 * Elindítja az útvonaltervezést (navigációt) a gráf alapján két térképelem között.
 * Ha a kezdőpont (fromFeature) nincs megadva, az épület főbejáratától indítja a tervezést.
 * Kezeli a többajtós (multi-door) szobákat is: minden lehetséges ajtót beilleszt a gráfba,
 * és Dijkstra algoritmusával megkeresi a globálisan legrövidebb útvonalat.
 *
 * @param {Object|null} [targetFeature=null] - A célállomást reprezentáló GeoJSON elem. Ha null, az aktuálisan kiválasztott elemet használja.
 * @param {Object|null} [fromFeature=null] - A kiindulópontot reprezentáló GeoJSON elem. Ha null, a főbejárat lesz a kezdőpont.
 * @param {Object} [opts={}] - Opcionális beállítások (pl. { origin: 'navpanel' }).
 */
function startNavigation(targetFeature = null, fromFeature = null, opts = {}) {
    const useNavPanelErrors = Boolean(
        !(typeof IS_EMBED_MODE !== 'undefined' && IS_EMBED_MODE) &&
        typeof NavPanel !== 'undefined' &&
        (NavPanel.isActive() || (opts && opts.origin === 'navpanel'))
    );
    // A célpont meghatározása (prioritás: paraméter > globális kiválasztás)
    const target = targetFeature || selectedFeature;
    if (!target) return;

    if ((target.properties && target.properties._isOutsideCampus) || (fromFeature && fromFeature.properties && fromFeature.properties._isOutsideCampus)) {
        if (useNavPanelErrors) {
            NavPanel.onRouteFailed('too_far');
        } else {
            showToast(typeof t === 'function' ? t('toasts.pin_too_far_for_nav') : "A kijelölt pont túl messze van a folyosóktól az útvonaltervezéshez.");
        }
        return;
    }

    setNavigationTarget(target);
    if (fromFeature) {
        setNavigationSource(fromFeature);
    }

    // Okos átirányítás a terem hozzáférési iránya (access: 'bridge' | 'k' | 'both') alapján:
    const roomAccess = typeof getLibraryRoomAccess === 'function' ? getLibraryRoomAccess(target) : '';
    if (roomAccess) {
        // Mindig a valódi OSM ID-t (string) adjuk át, SOHA ne a felülírt numerikus tömbindexet (target.id)!
        const targetId = target._originalId || (target.properties && (target.properties.id || target.properties.osm_id)) || (typeof target.id === 'string' ? target.id : null);
        if (roomAccess === 'bridge' && currentBuildingKey === 'K') {
            // Csak a hídon (KT) keresztül érhető el -> átváltunk a Könyvtár nézetre, és ott indítunk navigációt a célteremre
            if (typeof NavPanel !== 'undefined') NavPanel._buildingSwitchInProgress = true;
            changeBuilding('KT', null, targetId, true, true);
            return;
        }
        if (roomAccess === 'k' && currentBuildingKey === 'KT') {
            // Csak a K épület felől érhető el (pl. KF53) -> átváltunk a K épület nézetre, és ott indítunk navigációt a célteremre
            if (typeof NavPanel !== 'undefined') NavPanel._buildingSwitchInProgress = true;
            changeBuilding('K', null, targetId, true, true);
            return;
        }
        // Ha roomAccess === 'both' vagy már a megfelelő épületben van a felhasználó, helyi útvonalat tervezünk átirányítás nélkül!
    }
    
    // A navigációs gráf frissítése az útvonaltervezés előtt (pl. beállítások változása miatt)
    buildRoutingGraph(); 

    // --- TÉRKÉP LETISZTÍTÁSA NAVIGÁCIÓ ELŐTT ---
    // Eltávolítjuk a keresett POI pineket (cseppeket), hogy ne zavarják az útvonalat
    _clearPoiMarkers();
    activePoiCategory = null;
    // A Bottom Sheet "Közelben" radar menüjét is bezárjuk, ha nyitva lenne
    if (typeof resetNearbyMenu === 'function') resetNearbyMenu();

    // --- ÁLLAPOT MENTÉSE ---
    // Az aktív navigációs adatok eltárolása a globális objektumban (pl. URL megosztáshoz)
    activeRouteData = {
        start: fromFeature, // Értéke null maradhat a főbejárat használata esetén
        end: target
    };

    // --- 1. KEZDŐPONTOK (START NODES) MEGHATÁROZÁSA ÉS GRÁFBA ILLESZTÉSE ---
    let startNodes = [];
    
    if (fromFeature) {
        // A) PREFERÁLT SZINT KIVÁLASZTÁSA (Start)
        const fLevels = getLevelsFromFeature(fromFeature);
        // Szintválasztás: ha az elem az aktuális szinten van, nem váltunk emeletet
        // azt a szintet kényszerítjük. Egyéb esetben az elem első elérhető szintjét használjuk.
        const preferredStartLevel = fLevels.includes(currentLevel) ? currentLevel : fLevels[0];

        // A kiinduló helyiséghez tartozó összes azonosítható ajtó kigyűjtése
        const doors = getDoorsForRoom(fromFeature);
        
        if (doors.length > 0) {
            doors.forEach(door => {
                const doorLevels = getLevelsFromFeature(door);
                // Az ajtó szintjének meghatározása (fallback a preferált szintre, ha nincs megadva)
                const finalLvl = doorLevels.length > 0 ? doorLevels[0] : preferredStartLevel;
                
                // Szűrés: Csak azokat az ajtókat illesztjük a gráfba, amelyek a preferált szinten találhatóak
                if (doorLevels.includes(preferredStartLevel) || finalLvl === preferredStartLevel) {
                    const coords = door.geometry.coordinates;
                    const node = injectNodeIntoGraph(coords[1], coords[0], preferredStartLevel, 5.0);
                    if (node) startNodes.push(node);
                }
            });
        }
        
        // Fallback: Ha nem találtunk megfelelő ajtót a szinten, a helyiség geometriai középpontját (centroid) használjuk
        if (startNodes.length === 0) {
            let c = turf.centroid(fromFeature);
            const node = injectNodeIntoGraph(c.geometry.coordinates[1], c.geometry.coordinates[0], preferredStartLevel, 20.0, fromFeature);
            if (node) startNodes.push(node);
        }
    } else {
        // B) FŐBEJÁRAT HASZNÁLATA
        if (!mainEntranceNode) { 
            if (useNavPanelErrors) {
                NavPanel.onRouteFailed('no_start');
            } else {
                alert(typeof t === 'function' ? t('alerts.no_entrance') : "Nincs bejárat definiálva!"); 
            }
            return; 
        }
        // A főbejárat csomópontjának beillesztése a hálózatba
        const node = injectNodeIntoGraph(mainEntranceNode.lat, mainEntranceNode.lon, mainEntranceNode.level, 5.0);
        if (node) {
            startNodes.push(node);
        } else {
            startNodes.push({ key: toKey(mainEntranceNode.lat, mainEntranceNode.lon, mainEntranceNode.level), ...mainEntranceNode });
        }
    }

    if (startNodes.length === 0) { 
        if (useNavPanelErrors) {
            NavPanel.onRouteFailed((fromFeature && fromFeature._isCustomPin) ? 'too_far' : 'no_start');
        } else if (fromFeature && fromFeature._isCustomPin) {
            showToast(typeof t === 'function' ? t('toasts.pin_too_far_for_nav') : "A kijelölt pont túl messze van a folyosóktól az útvonaltervezéshez.");
        } else {
            alert(typeof t === 'function' ? t('alerts.no_start_point') : "Nem található start útvonalpont!"); 
        }
        return; 
    }

    // --- 2. CÉLPONTOK (END NODES) MEGHATÁROZÁSA ÉS GRÁFBA ILLESZTÉSE ---
    let endNodes = [];
    
    // C) PREFERÁLT SZINT KIVÁLASZTÁSA (Cél)
    const tLevels = getLevelsFromFeature(target);
    // A célpont preferált szintjének meghatározása az aktuális nézet alapján
    const preferredEndLevel = tLevels.includes(currentLevel) ? currentLevel : tLevels[0];

    // A cél helyiséghez tartozó ajtók kigyűjtése
    const targetDoors = getDoorsForRoom(target);
    if (targetDoors.length > 0) {
        targetDoors.forEach(door => {
            const doorLevels = getLevelsFromFeature(door);
            
            if (tLevels.length > 1) {
                // Többszintes célpont (pl. Lépcső/Lift): Csak a preferált (aktuálisan nézett) szintre navigálunk
                if (doorLevels.includes(preferredEndLevel)) {
                        const coords = door.geometry.coordinates;
                        const node = injectNodeIntoGraph(coords[1], coords[0], preferredEndLevel, 5.0);
                        if (node) endNodes.push(node);
                }
            } else {
                // Egyszintes célpont (pl. Szoba): Bármelyik megtalált ajtó alkalmas célpont lehet
                const dl = doorLevels[0] || preferredEndLevel;
                const coords = door.geometry.coordinates;
                const node = injectNodeIntoGraph(coords[1], coords[0], dl, 5.0);
                if (node) endNodes.push(node);
            }
        });
    }
    
    // Alternatív célpont-meghatározás ajtó hiányában
    if (endNodes.length === 0) {
        let tLat, tLon;
        
        // A célpont geometriai középpontjának (centroid) kiszámítása
        if (target.geometry.type === "Point") { 
            tLat = target.geometry.coordinates[1]; 
            tLon = target.geometry.coordinates[0]; 
        } else { 
            const c = turf.centroid(target); 
            tLat = c.geometry.coordinates[1]; 
            tLon = c.geometry.coordinates[0]; 
        }
        
        // Megkíséreljük a középpontot a gráfhoz illeszteni egy nagyobb keresési sugárral (20m)
        const node = injectNodeIntoGraph(tLat, tLon, preferredEndLevel, 20.0, target);
        if (node) endNodes.push(node);
        
        // Végső fallback: a gráf legközelebbi meglévő csomópontjának megkeresése (40m sugárban)
        if (endNodes.length === 0) {
            const near = findNearestNodeInGraph(tLat, tLon, preferredEndLevel, 40.0);
            if (near) endNodes.push(near);
        }
    }

    if (endNodes.length === 0) { 
        if (useNavPanelErrors) {
            NavPanel.onRouteFailed((target && target._isCustomPin) ? 'too_far' : 'no_target');
        } else if (target && target._isCustomPin) {
            showToast(typeof t === 'function' ? t('toasts.pin_too_far_for_nav') : "A kijelölt pont túl messze van a folyosóktól az útvonaltervezéshez.");
        } else {
            alert(typeof t === 'function' ? t('alerts.no_target_point') : "Nem található cél útvonalpont!"); 
        }
        return; 
    }

    // --- 3. ÚTVONALKERESÉS (DIJKSTRA ALGORITMUS) ---
    let bestPath = null;
    let minDistance = Infinity; 
    let bestStartNode = null;
    let bestEndNode = null;


    // A legrövidebb útvonal meghatározása az összes lehetséges kezdő- és végpont kombináció vizsgálatával
    startNodes.forEach(sNode => {
        endNodes.forEach(eNode => {
            try {
                const result = runDijkstra(sNode.key, eNode.key);
                if (result) {
                    // Ha a talált útvonal rövidebb az eddigi minimumnál, frissítjük a legjobb eredményt
                    if (result.distance < minDistance) {
                        minDistance = result.distance;
                        bestPath = result.path;
                        bestStartNode = sNode;
                        bestEndNode = eNode;
                    }
                }
            } catch (e) { 
                // Nincs elérhető útvonal ezen két pont között
            }
        });
    });

    // Megszakítás, ha a teljes gráfban nem található összefüggő útvonal
    if (!bestPath) { 
        if (useNavPanelErrors) {
            NavPanel.onRouteFailed('no_route');
        } else {
            alert(typeof t === 'function' ? t('alerts.no_route') : "Nincs útvonal!"); 
        }
        return; 
    }

    // --- 4. VIZUÁLIS MEGJELENÍTÉS ÉS UI FRISSÍTÉS ---
    try {
        // A célpont regisztrálása globálisan
        activeNavTarget = target; 

        // --- KIINDULÁSI PONT (activeNavSource) VIZUÁLIS KEZELÉSE ---
        if (fromFeature) {
            activeNavSource = fromFeature;
        } else {
            // Ha a navigáció a Főbejárattól indult, létrehozunk egy virtuális GeoJSON elemet a megjelenítéshez
            const startParts = bestPath[0].split(',');
            
            // Dinamikus név a bejárat típusa alapján
            let entranceName = typeof t === 'function' ? (t('types.main_entrance') || "Főbejárat") : "Főbejárat";
            if (mainEntranceNode && mainEntranceNode.properties) {
                if (mainEntranceNode.properties.wheelchair === 'yes') {
                    entranceName = typeof t === 'function' ? (t('types.main_entrance') || "Akadálymentes Főbejárat") : "Akadálymentes Főbejárat";
                } else if (mainEntranceNode.properties.entrance && mainEntranceNode.properties.entrance !== 'main') {
                    entranceName = typeof t === 'function' ? (t('types.entrance') || "Bejárat") : "Bejárat";
                }
            }

            activeNavSource = {
                type: "Feature",
                id: "main_entrance_virtual",
                geometry: {
                    type: "Point",
                    // Megjegyzés: A GeoJSON szabvány longitude, latitude (lon, lat) sorrendet követ
                    coordinates: [parseFloat(startParts[1]), parseFloat(startParts[0])]
                },
                properties: {
                    name: entranceName,
                    level: startParts[2],
                    indoor: "entrance"
                }
            };
        }

        // A teljes útvonal mentése globális változóba a szint-fókuszáló algoritmus (focusOnRouteSegment) számára
        currentRoutePath = bestPath; 

        // A célpont vizuális kiemelése a térképen
        drawSelectedHighlight(target);

        // A kiszámított hálózati útvonal kirajzolása a térképre (a kiindulási és érkezési objektum teljes befoglalásával)
        drawRoute(bestPath, activeNavSource, activeNavTarget);
        
        // "Last Mile" gyalogos vonalak rajzolása a középpontok és az útvonal kezdő/végpontjai között
        if(fromFeature) {
                const c = turf.centroid(fromFeature);
                drawWalkLine(c.geometry.coordinates[1], c.geometry.coordinates[0], bestStartNode.lat, bestStartNode.lon, bestStartNode.level);
        } else if (mainEntranceNode) {
                drawWalkLine(mainEntranceNode.lat, mainEntranceNode.lon, bestStartNode.lat, bestStartNode.lon, bestStartNode.level);
        }
        
        if (target.geometry.type !== "Point") {
            const c = turf.centroid(target);
            drawWalkLine(c.geometry.coordinates[1], c.geometry.coordinates[0], bestEndNode.lat, bestEndNode.lon, bestEndNode.level);
        } else {
                drawWalkLine(target.geometry.coordinates[1], target.geometry.coordinates[0], bestEndNode.lat, bestEndNode.lon, bestEndNode.level);
        } 

        // Az útvonal statisztikáinak és az instrukciók (itiner) generálása
        const stats = calculateRouteStats(bestPath);
        const itinerary = generateItinerary(bestPath);
        
        if (IS_EMBED_MODE) {
            updateEmbedForNavigation(target, stats, activeNavSource);
        } else {
            // Az információs panel (Bottom Sheet) frissítése a navigációs adatokkal
            updateSheetForNavigation(target, stats, itinerary, activeNavSource);

            // A panel összecsukása "peek" (részleges betekintő) állapotba
            collapseToPeek();
        }

    } catch (err) { 
        console.error(err); 
        alert(typeof t === 'function' ? t('alerts.general_error', { message: err.message }) : ("Hiba: " + err.message)); 
    }
}

// === NAVIGÁCIÓS ADATOK ÉS ITINER ===

/**
 * Kiszámítja egy megadott útvonal összesített statisztikáit (távolság és becsült utazási idő).
 * Az algoritmus figyelembe veszi az átlagos gyaloglási sebességet, valamint 
 * a szintváltásokból (lépcsőzés, liftezés) eredő fizikai és időbeli sajátosságokat 
 * (például a liftre való várakozási időt).
 * * @param {Array<string>} pathKeys - Az útvonalat alkotó csomópontok kulcsainak tömbje (formátum: 'lat,lon,level').
 * @returns {Object} Az útvonal statisztikáit tartalmazó objektum, amely tartalmazza az össztávolságot méterben (dist) és a becsült időt percben (time).
 */
function calculateRouteStats(pathKeys) {
    let totalDist = 0;
    let totalTime = 0;
    
    // FIZIKAI ÉS IDŐBELI ÁLLANDÓK
    const WALK_SPEED = 1.3; // Átlagos gyaloglási sebesség (méter/másodperc)
    
    // Szintváltásokból eredő időbeli büntetések (másodpercben kifejezve)
    const STAIRS_PENALTY = 15; // Lépcsőhasználat ideje emeletenként
    const ELEVATOR_WAIT = 45;  // A lift megérkezésére és a beszállásra fordított fix várakozási idő
    
    // CIKLUSVÁLTOZÓK
    let prev = null;           // Az előzőleg vizsgált csomópont adatai a távolságméréshez
    let activeElevator = false; // Állapotjelző a folyamatos lifthasználat (több emelet megtétele) nyomon követésére

    pathKeys.forEach(key => {
        // A csomópont kulcsának felbontása földrajzi koordinátákra, épületre és emeletszintre
        const current = parseScopedKey(key);
        
        if (prev) {
            // --- 1. TÁVOLSÁG KISZÁMÍTÁSA ---
            // A vízszintes (légvonalbeli) távolság kiszámítása (méterben).
            const d = fastDistMeters(prev.lat, prev.lon, current.lat, current.lon);
            totalDist += d;
            
            // --- 2. IDŐSZÜKSÉGLET KISZÁMÍTÁSA ---
            const isIndoorLevelChange = (prev.level !== current.level) &&
                (prev.building === current.building) &&
                (prev.building !== 'OUTDOOR');

            if (!isIndoorLevelChange) {
                // Azonos szinten, kültéren, vagy épület ki-/belépésnél történő haladás
                totalTime += (d / WALK_SPEED);
                activeElevator = false; // A lifthasználat megszakadt
            } else {
                // Szintváltás esete (azonos épületen belül)
                const hDist = d;
                
                if (hDist < 5.0) { 
                    if (!activeElevator) {
                            totalTime += ELEVATOR_WAIT;
                            activeElevator = true;
                    }
                    totalTime += 10; 
                } else {
                    activeElevator = false;
                    totalTime += STAIRS_PENALTY;
                }
            }
        }
        // Az aktuális csomópont mentése a következő iterációhoz
        prev = current;
    });

    // Visszatérés a kerekített statisztikai adatokkal az UI számára
    return {
        dist: Math.round(totalDist),
        time: Math.ceil(totalTime / 60) // A másodpercek átváltása percre (felfelé kerekítve)
    };
}

/**
 * Útvonaltervet (itinert) generál a kiszámított navigációs útvonal alapján.
 * @param {Array<string>} pathKeys - Az útvonal csomópontjainak kulcsai.
 * @returns {Array<Object>} Az itiner lépéseinek tömbje.
 */
function generateItinerary(pathKeys) {
    const steps = [];
    if (!pathKeys || pathKeys.length === 0) return steps;

    // Az indulási szint inicializálása az első csomópont adatai alapján
    let lastLevel = pathKeys[0].split(',')[2];
    let currentBridgeId = null;

    /**
     * Belső segédfüggvény: Térbeli (geometriai) adatalapú elemzés a vertikális közlekedő
     * (lift vagy lépcső) pontos típusának meghatározására.
     * * @param {string|number} lat - Földrajzi szélesség.
     * @param {string|number} lon - Földrajzi hosszúság.
     * @param {string} level - A vizsgált emeletszint.
     * @returns {string|null} 'Lift', 'Lépcső' vagy null, ha nincs egyértelmű térképi adat a közelben.
     */
    const detectVerticalType = (lat, lon, level) => {
        // A koordináták számmá konvertálása a matematikai műveletekhez
        const targetLat = parseFloat(lat);
        const targetLon = parseFloat(lon);
        
        // Keresési tolerancia: kb. 5 méteres sugár a koordináta pontossági hibáinak kiküszöbölésére
        const threshold = 0.00005; 

        // Vizsgálat megkezdése, ha rendelkezésre állnak az épület térképi adatai
        if (geoJsonData && geoJsonData.features) {
            for (const f of geoJsonData.features) {
                const p = f.properties;
                
                // A vizsgált térképelem OSM tulajdonságainak ellenőrzése
                const isElevator = p.highway === 'elevator' || p.amenity === 'elevator' || p.room === 'elevator' || p.lift_gate;
                const isStairs = p.highway === 'steps' || p.room === 'stairs' || p.indoor === 'staircase' || p.room === 'staircase';

                // Csak a releváns (vertikális) elemeket vizsgáljuk tovább
                if (!isElevator && !isStairs) continue;

                try {
                    // A vertikális elem geometriai középpontjának (centroid) meghatározása
                    const center = turf.center(f);
                    const c = center.geometry.coordinates; // Formátum: [lon, lat]
                    
                    // Távolság (Euklideszi) számítása a vizsgált csomópont és a vertikális elem között
                    const dist = Math.sqrt(Math.pow(c[1] - targetLat, 2) + Math.pow(c[0] - targetLon, 2));
                    
                    // Ha a pont a tűréshatáron belülre esik, sikeres a detektálás
                    if (dist < threshold) {
                        return isElevator ? 'Lift' : 'Lépcső';
                    }
                } catch(e) {
                    // Hibakezelés a hibás/hiányos geometriájú elemeknél
                }
            }
        }
        // Nincs megfelelő találat a térképi adatok alapján
        return null; 
    };

    // Iteráció a teljes útvonalon, a szintváltások (transition) keresésére
    for (let i = 1; i < pathKeys.length; i++) {
        const currKey = pathKeys[i];
        const prevKey = pathKeys[i-1];
        
        const currParts = currKey.split(',');
        const currLevel = currParts[2];
        
        // Ellenőrizzük, hogy az él egy összekötő híd része-e
        const edge = (navigationGraph.get(prevKey) || []).find(n => n.key === currKey);
        if (edge && edge.isBridge) {
            const bridgeId = edge.bridgeName || '__bridge__';
            if (currentBridgeId !== bridgeId) {
                currentBridgeId = bridgeId;
                const bName = edge.bridgeName || (typeof t === 'function' ? t('nav.generic_bridge') : 'összekötő hídon');
                const bridgeText = typeof t === 'function' ? t('nav.cross_bridge', { name: bName }) : ('Sétálj át a(z) ' + bName);
                steps.push({
                    type: 'bridge',
                    icon: 'alt_route',
                    text: bridgeText,
                    level: currLevel
                });
            }
        } else {
            currentBridgeId = null;
        }

        // Ha a jelenlegi csomópont szintje eltér az előzőtől, szintváltást detektáltunk
        if (currLevel !== lastLevel) {
            // Az irány meghatározása a szintek numerikus összehasonlításával
            const direction = parseFloat(currLevel) > parseFloat(lastLevel) ? 'FEL' : 'LE';
            
            // A célzott szint felhasználóbarát (magyarított/alias) megnevezése
            const label = levelAliases[currLevel] || currLevel;
            
            // 1. STRATÉGIA: Adatalapú detektálás (Keresés a térképelemek között)
            // Megvizsgáljuk az érkezési pont környezetét
            let type = detectVerticalType(currParts[0], currParts[1], currLevel);
            
            // Ha nincs találat, megvizsgáljuk az indulási pont környezetét
            if (!type) {
                    const prevParts = prevKey.split(',');
                    type = detectVerticalType(prevParts[0], prevParts[1], prevParts[2]);
            }

            // 2. STRATÉGIA: Matematikai/Geometriai heurisztika (Fallback)
            // Ha az adat alapú keresés sikertelen, a vertikális és horizontális elmozdulás arányából következtetünk
            if (!type) {
                const p = prevKey.split(',');
                const c = currKey.split(',');
                // Vízszintes távolság kiszámítása a szintváltás két pontja között méterben
                const dist = turf.distance([p[1], p[0]], [c[1], c[0]]) * 1000;
                
                // Szigorú heurisztika: A lift mozgása jellemzően teljesen függőleges (minimális, < 2m elmozdulás),
                // míg a lépcső geometriája jelentős vízszintes elmozdulást eredményez
                type = (dist < 2.0) ? 'Lift' : 'Lépcső';
            }

            // --- Vizuális reprezentáció (Ikon) meghatározása ---
            let icon = 'north_east'; // Alapértelmezett, általános felfelé mutató nyíl
            
            if (type === 'Lift') {
                icon = 'elevator';
            } else if (type === 'Lépcső') {
                // Dedikált lépcső ikon használata a Material Symbols készletből
                icon = 'stairs'; 
            }

            // --- SZAKASZOK ÖSSZEVONÁSA ---
            // Ha a felhasználó folyamatosan több szintet megy fel/le ugyanazon a lépcsőn/liften,
            // ezeket nem külön lépésekként ("Fel az 1-re", "Fel a 2-re"), hanem egyetlen végső
            // instrukcióként jelenítjük meg ("Fel a 2. szintre").
            const lastStep = steps[steps.length - 1];

            const formatStepText = (mType, dir, lvlLabel) => {
                const isStairs = mType === 'Lépcső' || mType === 'stairs';
                const isUp = dir === 'FEL';
                const key = isStairs 
                    ? (isUp ? 'nav.step_stairs_up' : 'nav.step_stairs_down')
                    : (isUp ? 'nav.step_elevator_up' : 'nav.step_elevator_down');
                if (typeof t === 'function') {
                    const trans = t(key, { level: lvlLabel });
                    if (trans && trans !== key) return trans;
                }
                return `${mType} ${dir} a(z) ${lvlLabel}. szintre`;
            };
            
            if (lastStep && lastStep.type === 'transition' && 
                lastStep.moveType === type && lastStep.direction === direction) {
                
                // A meglévő lépés frissítése a legújabb célszinttel
                lastStep.text = formatStepText(type, direction, label);
                lastStep.level = currLevel; 
            } else {
                // Új, önálló instrukció rögzítése az itinerben
                steps.push({
                    type: 'transition',
                    moveType: type,          // Pl. 'Lift' vagy 'Lépcső'
                    direction: direction,    // 'FEL' vagy 'LE'
                    text: formatStepText(type, direction, label),
                    icon: icon,              // Material ikon azonosító
                    level: currLevel         // Emelet azonosítója (későbbi fókuszáláshoz)
                });
            }

            // Állapot frissítése a következő iterációhoz
            lastLevel = currLevel;
        }
    }
    
    return steps;
}

/**
 * Kiszámítja a legrövidebb útvonalat két csomópont között a navigációs gráfban 
 * a Dijkstra-algoritmus segítségével.
 * Az algoritmus figyelembe veszi az élek súlyozását, valamint extra költséget (büntetést)
 * számít fel az idegen szobák ajtajain való áthaladásra, hogy a tervezés során
 * a folyosókat részesítse előnyben a szobákon keresztüli "levágásokkal" szemben.
 *
 * @param {string} startKey - A kiindulási csomópont egyedi azonosítója (kulcsa).
 * @param {string} endKey - A célcsomópont egyedi azonosítója (kulcsa).
 * @returns {Object|null} Egy objektum, amely tartalmazza a kiszámított útvonalat (path)
 * és a teljes távolságot/költséget (distance). Ha nincs elérhető útvonal, null értékkel tér vissza.
 * @throws {Error} Hibát dob, ha az iterációk száma meghaladja a biztonsági korlátot.
 */
/**
 * Prioritási sor (Min-Heap) az útvonalkereséshez.
 */
class MinHeap {
    constructor() {
        this.heap = [];
    }

    get size() {
        return this.heap.length;
    }

    push(item) {
        this.heap.push(item);
        this._siftUp(this.heap.length - 1);
    }

    pop() {
        if (this.heap.length === 0) return null;
        if (this.heap.length === 1) return this.heap.pop();
        const top = this.heap[0];
        this.heap[0] = this.heap.pop();
        this._siftDown(0);
        return top;
    }

    _siftUp(index) {
        let curr = index;
        while (curr > 0) {
            const parent = (curr - 1) >> 1;
            if (this.heap[curr].dist < this.heap[parent].dist) {
                const temp = this.heap[curr];
                this.heap[curr] = this.heap[parent];
                this.heap[parent] = temp;
                curr = parent;
            } else {
                break;
            }
        }
    }

    _siftDown(index) {
        let curr = index;
        const len = this.heap.length;
        const half = len >> 1;
        while (curr < half) {
            let left = (curr << 1) + 1;
            let right = left + 1;
            let smallest = curr;

            if (left < len && this.heap[left].dist < this.heap[smallest].dist) {
                smallest = left;
            }
            if (right < len && this.heap[right].dist < this.heap[smallest].dist) {
                smallest = right;
            }

            if (smallest !== curr) {
                const temp = this.heap[curr];
                this.heap[curr] = this.heap[smallest];
                this.heap[smallest] = temp;
                curr = smallest;
            } else {
                break;
            }
        }
    }
}

/**
 * Futtatja a Dijkstra útvonalkereső algoritmust két tetszőleges gráfcsomópont között.
 *
 * @param {string} startKey - A kiindulópont egyedi azonosítója (kulcsa).
 * @param {string} endKey - A célcsomópont egyedi azonosítója (kulcsa).
 * @returns {Object|null} Egy objektum, amely tartalmazza a kiszámított útvonalat (path)
 * és a teljes távolságot/költséget (distance). Ha nincs elérhető útvonal, null értékkel tér vissza.
 * @throws {Error} Hibát dob, ha az iterációk száma meghaladja a biztonsági korlátot.
 */
function runDijkstra(startKey, endKey) {
    // Az algoritmushoz szükséges alapvető adatszerkezetek inicializálása
    const distances = new Map(); // A csomópontokhoz vezető eddigi legrövidebb távolságok
    const prev = new Map();      // A legrövidebb útvonal fája (az előző csomópontok tárolására)
    const heap = new MinHeap();  // Gyors bináris min-heap prioritási sor
    
    // A kezdőpont beállítása nulla távolsággal a sorba
    distances.set(startKey, 0); 
    heap.push({ key: startKey, dist: 0 });
    
    // A már véglegesített (feldolgozott) csomópontok halmaza
    const visited = new Set();
    
    // Végtelen ciklus elleni védelem inicializálása
    let loopCounter = 0; 
    const SAFETY_LIMIT = 50000; 

    // Fő iterációs ciklus, amíg van feldolgozatlan csomópont a prioritási sorban
    while (heap.size > 0) {
        // Biztonsági ellenőrzés a túlcsordulás vagy elakadás elkerülésére
        loopCounter++; 
        if (loopCounter > SAFETY_LIMIT) throw new Error("Végtelen ciklus!");
        
        // A legkisebb távolságú csomópont kivétele O(log N) időben
        const node = heap.pop();
        if (!node) break;
        const { key: u, dist } = node;
        
        // Ha elértük a célcsomópontot, visszafejtjük az útvonalat
        if (u === endKey) {
            const path = []; 
            let curr = endKey;
            
            // Visszafelé haladva felépítjük a teljes útvonalat a kezdőpontig
            while (curr) { 
                path.push(curr); 
                curr = prev.get(curr); 
            }
            
            // Visszatérés a helyes sorrendbe fordított útvonallal és a végső költséggel
            return { path: path.reverse(), distance: dist };
        }
        
        // Ha a csomópontot már korábban feldolgoztuk egy rövidebb útvonalon, átugorjuk
        if (visited.has(u)) continue; 
        visited.add(u);
        
        // A jelenlegi csomópont szomszédainak lekérése a globális navigációs gráfból
        const neighbors = navigationGraph.get(u) || [];
        
        for (const n of neighbors) {
            // Biztonsági ellenőrzés az érvénytelen távolságok kiszűrésére
            if (!n.dist || isNaN(n.dist)) continue;
            
            // --- AJTÓ BÜNTETÉS (Door Penalty) LOGIKA ---
            let penalty = 0;
            
            // Ellenőrizzük, hogy a vizsgált csomópont egy ajtó-e
            if (doorNodes.has(n.key)) {
                // Ha az ajtó nem az indulási és nem is az érkezési helyiséghez tartozik,
                // jelentős költségbüntetést (50.0) alkalmazunk, hogy az algoritmus
                // inkább a folyosón haladjon, és ne vágjon át idegen szobákon.
                if (n.key !== startKey && n.key !== endKey) { 
                    penalty = 50.0; 
                }
            }

            // Az új alternatív távolság/költség kiszámítása a szomszédhoz
            const alt = dist + n.dist + penalty;
            const currentDist = distances.get(n.key) !== undefined ? distances.get(n.key) : Infinity;
            
            // Ha a most talált útvonal rövidebb az eddig ismertnél, frissítjük az értékeket
            if (alt < currentDist) { 
                distances.set(n.key, alt); 
                prev.set(n.key, u); 
                heap.push({ key: n.key, dist: alt }); 
            }
        }
    }
    
    // Ha a sor kiürült, de nem értük el a célt, nem létezik összefüggő útvonal
    return null;
}

// === MULTI-BUILDING & OUTDOOR ROUTING ENGINE (#2) ===

const EXCLUDED_ENTRANCE_TYPES = new Set(['emergency', 'delivery', 'exit', 'shop']);

/**
 * Eldönti, hogy egy végpont kültéri / nem-beltéri pont-e (pl. hasIndoor:false épület, kültéri pin, jövőbeli POI).
 * @param {Object|null} endpoint
 * @returns {boolean}
 */
function isOutdoorOrNonIndoorEndpoint(endpoint) {
    if (!endpoint) return false;
    if (endpoint.kind === 'outdoor') return true;
    const bKey = String(endpoint.buildingKey || '').toUpperCase();
    const hasIndoorBuilding = Boolean(bKey && typeof BUILDINGS !== 'undefined' && BUILDINGS[bKey]);
    if (!hasIndoorBuilding) return true;
    if (endpoint.type === 'building') return true;
    if (endpoint.isCustomPin && endpoint.feature && endpoint.feature.properties && endpoint.feature.properties._isOutdoorPin) return true;
    return false;
}

/**
 * Gyors síkbeli vetítés (lat, lon) pontból egy (lat1, lon1)-(lat2, lon2) szakaszra.
 * @returns {{ lat: number, lon: number, dist: number, t: number }}
 */
function _projectPointToSegmentMeters(lat, lon, lat1, lon1, lat2, lon2) {
    const cosLat = Math.cos(((lat + lat1 + lat2) / 3) * (Math.PI / 180));
    const scaleY = 111139;
    const scaleX = 111139 * cosLat;
    const ax = (lon1 - lon) * scaleX;
    const ay = (lat1 - lat) * scaleY;
    const bx = (lon2 - lon) * scaleX;
    const by = (lat2 - lat) * scaleY;
    const dx = bx - ax;
    const dy = by - ay;
    const lenSq = dx * dx + dy * dy;
    let t = 0;
    if (lenSq > 1e-12) {
        t = Math.max(0, Math.min(1, -(ax * dx + ay * dy) / lenSq));
    }
    const px = ax + t * dx;
    const py = ay + t * dy;
    const projLat = lat1 + t * (lat2 - lat1);
    const projLon = lon1 + t * (lon2 - lon1);
    return { lat: projLat, lon: projLon, dist: Math.sqrt(px * px + py * py), t };
}

/**
 * Kigyűjti egy épület érvényes (nem vészkijárat, nem szerviz) bejáratait.
 * FONTOS: NEM szűr `level` alapján (pl. K főbejárat level=1, E híd-bejárat level=2).
 * @param {Object} geoJson
 * @param {string} buildingKey
 * @param {string} [elevatorMode='balanced']
 * @returns {Array<Object>}
 */
function extractValidEntrances(geoJson, buildingKey, elevatorMode = 'balanced') {
    if (!geoJson || !Array.isArray(geoJson.features)) return [];
    const byCoord = new Map();

    for (const f of geoJson.features) {
        if (!f || !f.geometry || f.geometry.type !== 'Point' || !f.properties) continue;
        const p = f.properties;
        if (!p.entrance) continue;
        const entType = String(p.entrance).trim().toLowerCase();
        if (!entType || EXCLUDED_ENTRANCE_TYPES.has(entType)) continue;
        const acc = p.access ? String(p.access).trim().toLowerCase() : '';
        if (acc === 'no' || acc === 'private') continue;
        if (p.locked === 'yes') continue;

        const lon = f.geometry.coordinates[0];
        const lat = f.geometry.coordinates[1];
        if (typeof lat !== 'number' || typeof lon !== 'number' || isNaN(lat) || isNaN(lon)) continue;

        const lvls = (typeof getLevelsFromFeature === 'function') ? getLevelsFromFeature(f) : [];
        const level = (lvls && lvls.length > 0) ? String(lvls[0]) : (p.level !== undefined ? String(p.level).split(';')[0].trim() : '0');
        const isMain = entType === 'main';
        const isService = entType === 'service';
        const isWheelchair = p.wheelchair === 'yes';
        const coordKey = `${lat.toFixed(6)},${lon.toFixed(6)},${level}`;

        const candidate = {
            id: f._originalId || p.osm_id || p.id || f.id || coordKey,
            lat,
            lon,
            level,
            entranceType: entType,
            isMain,
            isService,
            wheelchair: isWheelchair,
            name: p.name || '',
            properties: p
        };

        const existing = byCoord.get(coordKey);
        if (!existing) {
            byCoord.set(coordKey, candidate);
        } else if ((candidate.isMain && !existing.isMain) || (candidate.wheelchair && !existing.wheelchair)) {
            byCoord.set(coordKey, candidate);
        }
    }

    const allValid = Array.from(byCoord.values());
    if (elevatorMode === 'wheelchair') {
        const accessible = allValid.filter(e => e.wheelchair);
        if (accessible.length > 0) return accessible;
    }
    return allValid;
}

/**
 * Felépíti (és cache-eli) egy adott épület névterezett beltéri navigációs gráfját.
 * @param {string} buildingKey
 * @param {Object} geoJson
 * @param {string} [elevatorMode='balanced']
 */
function buildBuildingRoutingGraph(buildingKey, geoJson, elevatorMode = 'balanced') {
    const bKey = String(buildingKey || '').toUpperCase();
    const cacheKey = `${bKey}_${elevatorMode}`;
    if (_buildingGraphCache.has(cacheKey)) {
        return _buildingGraphCache.get(cacheKey);
    }

    const graph = new Map();
    const doorNodes = new Set();
    const corridorsByLevel = new Map();

    let stairsPenalty = 5.0;
    let elevatorWeight = 0.5;
    let elevatorBoardingCost = 20.0;

    switch (elevatorMode) {
        case 'stairs':
            stairsPenalty = 1.0;
            elevatorBoardingCost = 500.0;
            break;
        case 'balanced':
            stairsPenalty = 1.5;
            elevatorBoardingCost = 30.0;
            break;
        case 'elevator':
            stairsPenalty = 10.0;
            elevatorBoardingCost = 0.0;
            break;
        case 'wheelchair':
            stairsPenalty = 9999.0;
            elevatorBoardingCost = 0.0;
            break;
    }

    const addEdge = (n1, n2, type, edgeMeta = null) => {
        let dist = fastDistMeters(n1.lat, n1.lon, n2.lat, n2.lon);
        if (type === 'stairs_inter') dist = Math.max(dist, 4.0) * stairsPenalty;
        else if (type === 'elevator') dist = Math.max(dist, 1.0) * elevatorWeight;
        else dist = Math.max(dist, 0.1);

        const k1 = toScopedKey(bKey, n1.lat, n1.lon, n1.level);
        const k2 = toScopedKey(bKey, n2.lat, n2.lon, n2.level);
        if (k1 === k2) return;

        if (!graph.has(k1)) graph.set(k1, []);
        if (!graph.has(k2)) graph.set(k2, []);

        const e1 = { key: k2, dist, lat: n2.lat, lon: n2.lon, level: n2.level, building: bKey };
        const e2 = { key: k1, dist, lat: n1.lat, lon: n1.lon, level: n1.level, building: bKey };
        if (edgeMeta) {
            Object.assign(e1, edgeMeta);
            Object.assign(e2, edgeMeta);
        }
        graph.get(k1).push(e1);
        graph.get(k2).push(e2);
    };

    const features = (geoJson && Array.isArray(geoJson.features)) ? geoJson.features : [];
    const elevators = [];
    const verticalStairs = [];

    for (const f of features) {
        if (!f || !f.properties || !f.geometry) continue;
        const p = f.properties;

        if ((p.entrance || p.door) && f.geometry.type === 'Point') {
            const lvls = getLevelsFromFeature(f);
            const lvl = lvls[0] || '0';
            doorNodes.add(toScopedKey(bKey, f.geometry.coordinates[1], f.geometry.coordinates[0], lvl));
        }

        if (p.highway === 'elevator' || p.room === 'elevator') {
            elevators.push(f);
        }
        if ((p.room === 'stairs' || p.indoor === 'staircase' || p.room === 'staircase') &&
            (f.geometry.type === 'Polygon' || f.geometry.type === 'MultiPolygon')) {
            verticalStairs.push(f);
        }

        if (p.highway === 'corridor' && f.geometry.type === 'LineString') {
            const level = getLevelsFromFeature(f)[0] || '0';
            const coords = f.geometry.coordinates;
            const isBridge = (p.bridge === 'yes' || p.indoor === 'bridge' || (p.name && /híd|bridge/i.test(p.name)));
            const edgeMeta = isBridge ? { isBridge: true, bridgeName: p.name || '' } : null;
            if (!corridorsByLevel.has(level)) corridorsByLevel.set(level, []);
            corridorsByLevel.get(level).push({ coords, edgeMeta });

            for (let i = 0; i < coords.length - 1; i++) {
                addEdge(
                    { lat: coords[i][1], lon: coords[i][0], level },
                    { lat: coords[i + 1][1], lon: coords[i + 1][0], level },
                    isBridge ? 'bridge' : 'walk',
                    edgeMeta
                );
            }
        }

        if (p.highway === 'steps' && f.geometry.type === 'LineString') {
            const levels = getLevelsFromFeature(f);
            if (levels.length > 0) {
                const minL = levels[0];
                const maxL = levels[levels.length - 1];
                const coords = f.geometry.coordinates;
                if (minL === maxL) {
                    for (let i = 0; i < coords.length - 1; i++) {
                        addEdge(
                            { lat: coords[i][1], lon: coords[i][0], level: minL },
                            { lat: coords[i + 1][1], lon: coords[i + 1][0], level: minL },
                            'walk'
                        );
                    }
                } else if (elevatorMode !== 'wheelchair') {
                    const startP = { lat: coords[0][1], lon: coords[0][0] };
                    const endP = { lat: coords[coords.length - 1][1], lon: coords[coords.length - 1][0] };
                    addEdge({ ...startP, level: minL }, { ...endP, level: maxL }, 'stairs_inter');
                    addEdge({ ...startP, level: maxL }, { ...endP, level: minL }, 'stairs_inter');
                }
            }
        }
    }

    const connectShaft = (levels, lat, lon, boardingCost, isVirtualStair) => {
        for (const lvl of levels) {
            const corrs = corridorsByLevel.get(lvl) || [];
            let bestDist = Infinity;
            let bestProj = null;
            for (const c of corrs) {
                for (let i = 0; i < c.coords.length - 1; i++) {
                    const proj = _projectPointToSegmentMeters(
                        lat, lon,
                        c.coords[i][1], c.coords[i][0],
                        c.coords[i + 1][1], c.coords[i + 1][0]
                    );
                    if (proj.dist < bestDist && proj.dist < 50.0) {
                        bestDist = proj.dist;
                        bestProj = { ...proj, p1: c.coords[i], p2: c.coords[i + 1], edgeMeta: c.edgeMeta };
                    }
                }
            }
            if (bestProj) {
                const dist = isVirtualStair ? 1.0 : fastDistMeters(lat, lon, bestProj.lat, bestProj.lon);
                const finalDist = dist + boardingCost;
                const kShaft = toScopedKey(bKey, lat, lon, lvl);
                const kCorr = toScopedKey(bKey, bestProj.lat, bestProj.lon, lvl);
                if (!graph.has(kShaft)) graph.set(kShaft, []);
                if (!graph.has(kCorr)) {
                    graph.set(kCorr, []);
                    const kA = toScopedKey(bKey, bestProj.p1[1], bestProj.p1[0], lvl);
                    const kB = toScopedKey(bKey, bestProj.p2[1], bestProj.p2[0], lvl);
                    const dA = Math.max(fastDistMeters(bestProj.lat, bestProj.lon, bestProj.p1[1], bestProj.p1[0]), 0.1);
                    const dB = Math.max(fastDistMeters(bestProj.lat, bestProj.lon, bestProj.p2[1], bestProj.p2[0]), 0.1);
                    if (graph.has(kA)) {
                        graph.get(kCorr).push({ key: kA, dist: dA, lat: bestProj.p1[1], lon: bestProj.p1[0], level: lvl, building: bKey });
                        graph.get(kA).push({ key: kCorr, dist: dA, lat: bestProj.lat, lon: bestProj.lon, level: lvl, building: bKey });
                    }
                    if (graph.has(kB)) {
                        graph.get(kCorr).push({ key: kB, dist: dB, lat: bestProj.p2[1], lon: bestProj.p2[0], level: lvl, building: bKey });
                        graph.get(kB).push({ key: kCorr, dist: dB, lat: bestProj.lat, lon: bestProj.lon, level: lvl, building: bKey });
                    }
                }
                graph.get(kShaft).push({ key: kCorr, dist: finalDist, lat: bestProj.lat, lon: bestProj.lon, level: lvl, building: bKey });
                graph.get(kCorr).push({ key: kShaft, dist: finalDist, lat, lon, level: lvl, building: bKey });
            }
        }
    };

    for (const f of elevators) {
        const levels = getLevelsFromFeature(f);
        if (levels.length < 2) continue;
        const c = (f.geometry.type === 'Point') ? f.geometry.coordinates : turf.centroid(f).geometry.coordinates;
        const liftLon = c[0], liftLat = c[1];
        for (let i = 0; i < levels.length - 1; i++) {
            addEdge({ lat: liftLat, lon: liftLon, level: levels[i] }, { lat: liftLat, lon: liftLon, level: levels[i + 1] }, 'elevator');
        }
        connectShaft(levels, liftLat, liftLon, elevatorBoardingCost, false);
    }

    if (elevatorMode !== 'wheelchair') {
        for (const f of verticalStairs) {
            const levels = getLevelsFromFeature(f);
            if (levels.length < 2) continue;
            const c = turf.centroid(f).geometry.coordinates;
            const stairLon = c[0], stairLat = c[1];
            for (let i = 0; i < levels.length - 1; i++) {
                addEdge({ lat: stairLat, lon: stairLon, level: levels[i] }, { lat: stairLat, lon: stairLon, level: levels[i + 1] }, 'stairs_inter');
            }
            connectShaft(levels, stairLat, stairLon, 0, true);
        }
    }

    const validEntrances = extractValidEntrances(geoJson, bKey, elevatorMode);
    let mainEnt = validEntrances.find(e => e.isMain) || validEntrances[0] || null;

    const result = { graph, doorNodes, corridorsByLevel, validEntrances, mainEntranceNode: mainEnt };
    _buildingGraphCache.set(cacheKey, result);
    return result;
}

/**
 * Felépíti (és cache-eli) a kampusz kültéri gyalogos úthálózat gráfját.
 * @param {Object} pathsGeoJson
 * @param {string} [elevatorMode='balanced']
 */
function buildOutdoorRoutingGraph(pathsGeoJson, elevatorMode = 'balanced') {
    const cacheKey = String(elevatorMode || 'balanced');
    if (_outdoorGraphCache.has(cacheKey)) {
        return _outdoorGraphCache.get(cacheKey);
    }

    const graph = new Map();
    const segments = [];
    const features = (pathsGeoJson && Array.isArray(pathsGeoJson.features)) ? pathsGeoJson.features : [];

    for (const f of features) {
        if (!f || !f.geometry || f.geometry.type !== 'LineString' || !Array.isArray(f.geometry.coordinates)) continue;
        const p = f.properties || {};
        const isSteps = p.st === 1 || p.hw === 'steps';
        if (elevatorMode === 'wheelchair' && isSteps) continue;

        let weightMult = 1.0;
        if (isSteps) weightMult = 1.3;
        else if (p.hw === 'service' || p.hw === 'residential' || p.hw === 'unclassified' || p.hw === 'cycleway') weightMult = 1.15;

        const coords = f.geometry.coordinates;
        for (let i = 0; i < coords.length - 1; i++) {
            const lon1 = coords[i][0], lat1 = coords[i][1];
            const lon2 = coords[i + 1][0], lat2 = coords[i + 1][1];
            const k1 = toScopedKey('OUTDOOR', lat1, lon1, '0');
            const k2 = toScopedKey('OUTDOOR', lat2, lon2, '0');
            if (k1 === k2) continue;

            const rawDist = Math.max(fastDistMeters(lat1, lon1, lat2, lon2), 0.1);
            const dist = rawDist * weightMult;

            if (!graph.has(k1)) graph.set(k1, []);
            if (!graph.has(k2)) graph.set(k2, []);

            const meta = { isOutdoor: true, isSteps, hw: p.hw || 'footway', roadName: p.name || '', building: 'OUTDOOR' };
            graph.get(k1).push({ key: k2, dist, rawDist, lat: lat2, lon: lon2, level: '0', ...meta });
            graph.get(k2).push({ key: k1, dist, rawDist, lat: lat1, lon: lon1, level: '0', ...meta });
            segments.push({ lat1, lon1, lat2, lon2, k1, k2, weightMult, meta });
        }
    }

    const result = { graph, segments };
    _outdoorGraphCache.set(cacheKey, result);
    return result;
}

/**
 * Sekély másolatot készít több gráf összefűzéséhez (nem módosítja a cache-elt alapgráfokat).
 */
function _cloneGraphInto(sourceGraph, targetGraph) {
    if (!sourceGraph) return;
    for (const [k, edges] of sourceGraph.entries()) {
        if (!targetGraph.has(k)) {
            targetGraph.set(k, edges.slice());
        } else {
            const existing = targetGraph.get(k);
            for (const e of edges) existing.push(e);
        }
    }
}

/**
 * Beilleszt egy pontot egy beltéri épület folyosóhálózatába a kompozit gráfban.
 */
function _snapPointToBuildingCorridor(lat, lon, level, buildingKey, buildingGraphData, compositeGraph, maxDistMeters = 15.0) {
    const bKey = String(buildingKey).toUpperCase();
    const exactKey = toScopedKey(bKey, lat, lon, level);
    if (compositeGraph.has(exactKey)) {
        return { key: exactKey, lat, lon, level, dist: 0 };
    }

    const corrs = (buildingGraphData && buildingGraphData.corridorsByLevel)
        ? (buildingGraphData.corridorsByLevel.get(String(level)) || [])
        : [];

    let bestDist = Infinity;
    let bestProj = null;

    for (const c of corrs) {
        for (let i = 0; i < c.coords.length - 1; i++) {
            const proj = _projectPointToSegmentMeters(
                lat, lon,
                c.coords[i][1], c.coords[i][0],
                c.coords[i + 1][1], c.coords[i + 1][0]
            );
            if (proj.dist < bestDist && proj.dist <= maxDistMeters) {
                bestDist = proj.dist;
                bestProj = { ...proj, p1: c.coords[i], p2: c.coords[i + 1], edgeMeta: c.edgeMeta };
            }
        }
    }

    if (bestProj) {
        const newKey = toScopedKey(bKey, bestProj.lat, bestProj.lon, level);
        if (!compositeGraph.has(newKey)) {
            compositeGraph.set(newKey, []);
            const k1 = toScopedKey(bKey, bestProj.p1[1], bestProj.p1[0], level);
            const k2 = toScopedKey(bKey, bestProj.p2[1], bestProj.p2[0], level);
            const d1 = Math.max(fastDistMeters(bestProj.lat, bestProj.lon, bestProj.p1[1], bestProj.p1[0]), 0.1);
            const d2 = Math.max(fastDistMeters(bestProj.lat, bestProj.lon, bestProj.p2[1], bestProj.p2[0]), 0.1);
            if (compositeGraph.has(k1)) {
                const e1 = { key: k1, dist: d1, lat: bestProj.p1[1], lon: bestProj.p1[0], level, building: bKey };
                const e2 = { key: newKey, dist: d1, lat: bestProj.lat, lon: bestProj.lon, level, building: bKey };
                if (bestProj.edgeMeta) { Object.assign(e1, bestProj.edgeMeta); Object.assign(e2, bestProj.edgeMeta); }
                compositeGraph.get(newKey).push(e1);
                compositeGraph.get(k1).push(e2);
            }
            if (compositeGraph.has(k2)) {
                const e1 = { key: k2, dist: d2, lat: bestProj.p2[1], lon: bestProj.p2[0], level, building: bKey };
                const e2 = { key: newKey, dist: d2, lat: bestProj.lat, lon: bestProj.lon, level, building: bKey };
                if (bestProj.edgeMeta) { Object.assign(e1, bestProj.edgeMeta); Object.assign(e2, bestProj.edgeMeta); }
                compositeGraph.get(newKey).push(e1);
                compositeGraph.get(k2).push(e2);
            }
        }
        return { key: newKey, lat: bestProj.lat, lon: bestProj.lon, level, dist: bestDist };
    }

    // Fallback: legközelebbi meglévő csomópont az adott épület azonos szintjén
    let nearDist = Infinity;
    let nearNode = null;
    const prefix = `${bKey}:`;
    for (const k of compositeGraph.keys()) {
        if (!k.startsWith(prefix)) continue;
        const parsed = parseScopedKey(k);
        if (parsed.level !== String(level)) continue;
        const d = fastDistMeters(lat, lon, parsed.lat, parsed.lon);
        if (d < nearDist && d <= Math.max(maxDistMeters * 2, 35.0)) {
            nearDist = d;
            nearNode = { key: k, lat: parsed.lat, lon: parsed.lon, level: parsed.level, dist: d };
        }
    }
    return nearNode;
}

/**
 * Beilleszt egy (lat, lon) pontot a kültéri úthálózat legközelebbi élére a kompozit gráfban.
 */
function snapPointToOutdoorGraph(lat, lon, outdoorGraphData, compositeGraph, maxDistMeters = 60.0) {
    if (!outdoorGraphData || !Array.isArray(outdoorGraphData.segments)) return null;
    const exactKey = toScopedKey('OUTDOOR', lat, lon, '0');
    if (compositeGraph.has(exactKey)) {
        return { key: exactKey, lat, lon, dist: 0 };
    }

    let bestDist = Infinity;
    let bestSeg = null;
    let bestProj = null;

    for (const seg of outdoorGraphData.segments) {
        const proj = _projectPointToSegmentMeters(lat, lon, seg.lat1, seg.lon1, seg.lat2, seg.lon2);
        if (proj.dist < bestDist && proj.dist <= maxDistMeters) {
            bestDist = proj.dist;
            bestSeg = seg;
            bestProj = proj;
        }
    }

    if (!bestSeg || !bestProj) return null;

    const newKey = toScopedKey('OUTDOOR', bestProj.lat, bestProj.lon, '0');
    if (!compositeGraph.has(newKey)) {
        compositeGraph.set(newKey, []);
        const d1Raw = Math.max(fastDistMeters(bestProj.lat, bestProj.lon, bestSeg.lat1, bestSeg.lon1), 0.1);
        const d2Raw = Math.max(fastDistMeters(bestProj.lat, bestProj.lon, bestSeg.lat2, bestSeg.lon2), 0.1);
        const d1 = d1Raw * bestSeg.weightMult;
        const d2 = d2Raw * bestSeg.weightMult;

        if (compositeGraph.has(bestSeg.k1)) {
            compositeGraph.get(newKey).push({ key: bestSeg.k1, dist: d1, rawDist: d1Raw, lat: bestSeg.lat1, lon: bestSeg.lon1, level: '0', ...bestSeg.meta });
            compositeGraph.get(bestSeg.k1).push({ key: newKey, dist: d1, rawDist: d1Raw, lat: bestProj.lat, lon: bestProj.lon, level: '0', ...bestSeg.meta });
        }
        if (compositeGraph.has(bestSeg.k2)) {
            compositeGraph.get(newKey).push({ key: bestSeg.k2, dist: d2, rawDist: d2Raw, lat: bestSeg.lat2, lon: bestSeg.lon2, level: '0', ...bestSeg.meta });
            compositeGraph.get(bestSeg.k2).push({ key: newKey, dist: d2, rawDist: d2Raw, lat: bestProj.lat, lon: bestProj.lon, level: '0', ...bestSeg.meta });
        }
    }

    return { key: newKey, lat: bestProj.lat, lon: bestProj.lon, dist: bestDist };
}

/**
 * Összeköti egy beltéri épület összes érvényes bejáratát a kültéri hálózattal portál éleken keresztül.
 * Első körben szigorú (3.5m) csatlakozást alkalmaz, így csak a ténylegesen kültéri úthoz/járdához
 * kapcsolódó bejáratok (szinttől függetlenül: -1, 0, 1) kötődnek a földre, a levegőben lévő
 * híd-bejáratok (pl. E 2. emelet, 6-7m-re a lenti járdától) viszont nem. Ha egy épületnél így
 * egyetlen portál sem jönne létre, 25m-es fallbacket alkalmaz.
 */
function connectBuildingEntrancesToOutdoor(buildingKey, buildingGraphData, outdoorGraphData, compositeGraph) {
    const bKey = String(buildingKey).toUpperCase();
    if (!buildingGraphData || !Array.isArray(buildingGraphData.validEntrances)) return [];

    const connectWithRadius = (outdoorSnapRadius) => {
        const portals = [];
        for (const ent of buildingGraphData.validEntrances) {
            const indoorNode = _snapPointToBuildingCorridor(ent.lat, ent.lon, ent.level, bKey, buildingGraphData, compositeGraph, 15.0);
            if (!indoorNode) continue;

            const outdoorNode = snapPointToOutdoorGraph(ent.lat, ent.lon, outdoorGraphData, compositeGraph, outdoorSnapRadius);
            if (!outdoorNode) continue;

            const rawDist = Math.max(fastDistMeters(indoorNode.lat, indoorNode.lon, outdoorNode.lat, outdoorNode.lon), 1.0);
            const servicePenalty = ent.isService ? 15.0 : 0.0;
            const portalCost = Math.max(rawDist + 6.0 + servicePenalty - (ent.isMain ? 1.0 : 0.0), 1.0);
            const portalId = `${bKey}:${ent.id}`;

            const metaToOut = {
                isPortal: true,
                portalId,
                portalDir: 'exit',
                buildingKey: bKey,
                entranceType: ent.entranceType,
                isService: Boolean(ent.isService),
                entranceName: ent.name || '',
                entranceLevel: ent.level,
                rawDist
            };
            const metaToIn = {
                isPortal: true,
                portalId,
                portalDir: 'enter',
                buildingKey: bKey,
                entranceType: ent.entranceType,
                isService: Boolean(ent.isService),
                entranceName: ent.name || '',
                entranceLevel: ent.level,
                rawDist
            };

            if (!compositeGraph.has(indoorNode.key)) compositeGraph.set(indoorNode.key, []);
            if (!compositeGraph.has(outdoorNode.key)) compositeGraph.set(outdoorNode.key, []);

            compositeGraph.get(indoorNode.key).push({
                key: outdoorNode.key, dist: portalCost, lat: outdoorNode.lat, lon: outdoorNode.lon, level: '0', building: 'OUTDOOR', ...metaToOut
            });
            compositeGraph.get(outdoorNode.key).push({
                key: indoorNode.key, dist: portalCost, lat: indoorNode.lat, lon: indoorNode.lon, level: indoorNode.level, building: bKey, ...metaToIn
            });

            portals.push({ portalId, indoorKey: indoorNode.key, outdoorKey: outdoorNode.key, entrance: ent });
        }
        return portals;
    };

    const strictPortals = connectWithRadius(3.5);
    return strictPortals.length > 0 ? strictPortals : connectWithRadius(25.0);
}

/**
 * Megkeresi egy szoba ajtóit tetszőleges (nem csak a globális) épület GeoJSON-ban.
 */
function _getDoorsForRoomInGeoJson(roomFeature, geoJson) {
    if (!roomFeature || !roomFeature.geometry || roomFeature.geometry.type === 'Point' || !geoJson || !Array.isArray(geoJson.features)) return [];
    if (typeof turf === 'undefined') return [];
    try {
        const roomPoly = roomFeature.geometry.type === 'Polygon'
            ? turf.polygon(roomFeature.geometry.coordinates)
            : turf.multiPolygon(roomFeature.geometry.coordinates);
        const roomLine = turf.polygonToLine(roomPoly);
        if (!roomLine) return [];
        const roomLevels = getLevelsFromFeature(roomFeature);
        const doors = [];

        for (const f of geoJson.features) {
            if (!f || !f.geometry || f.geometry.type !== 'Point' || !f.properties) continue;
            if (!f.properties.entrance && !f.properties.door) continue;
            const dLvls = getLevelsFromFeature(f);
            if (!roomLevels.some(l => dLvls.includes(l))) continue;
            const pt = turf.point(f.geometry.coordinates);
            let dist = Infinity;
            if (roomLine.type === 'FeatureCollection') {
                for (const lf of roomLine.features) {
                    const d = turf.pointToLineDistance(pt, lf, { units: 'meters' });
                    if (d < dist) dist = d;
                }
            } else {
                dist = turf.pointToLineDistance(pt, roomLine, { units: 'meters' });
            }
            if (dist < 1.2) doors.push(f);
        }
        return doors;
    } catch (e) {
        return [];
    }
}

/**
 * Felold egy remote vagy helyi endpoint-hoz tartozó GeoJSON feature-t az adott épület adataiban.
 */
function resolveEndpointFeatureInBuilding(endpoint, buildingGeoJson, buildingKey) {
    if (!endpoint) return null;
    if (endpoint.feature && endpoint.feature.geometry) return endpoint.feature;
    if (!buildingGeoJson || !Array.isArray(buildingGeoJson.features)) return null;

    const hitId = endpoint.remote && endpoint.remote.hitId;
    const autoTerm = endpoint.remote && endpoint.remote.autoTerm;
    const lvl = (endpoint.remote && endpoint.remote.level) || endpoint.level || null;

    if (hitId) {
        const byId = buildingGeoJson.features.find(f => {
            const origId = f._originalId || (f.properties && (f.properties.osm_id || f.properties.id));
            return origId === hitId || String(origId) === String(hitId) || f.id === hitId || String(f.id) === String(hitId);
        });
        if (byId) return byId;
    }

    if (autoTerm) {
        const clean = typeof normalizeRoomId === 'function' ? normalizeRoomId(autoTerm) : String(autoTerm).toLowerCase();
        const byRef = buildingGeoJson.features.find(f => {
            const p = f.properties || {};
            if (lvl && !getLevelsFromFeature(f).includes(String(lvl))) return false;
            const canon = (typeof getCanonicalRoomCode === 'function') ? getCanonicalRoomCode(p, buildingKey) : (p.ref || p.name);
            const normCanon = typeof normalizeRoomId === 'function' ? normalizeRoomId(canon || '') : String(canon || '').toLowerCase();
            const normRef = typeof normalizeRoomId === 'function' ? normalizeRoomId(p.ref || '') : String(p.ref || '').toLowerCase();
            const normName = typeof normalizeRoomId === 'function' ? normalizeRoomId(p.name || '') : String(p.name || '').toLowerCase();
            return (normCanon && normCanon === clean) || (normRef && normRef === clean) || (normName && normName === clean);
        });
        if (byRef) return byRef;
    }
    return null;
}

/**
 * Csatlakoztat egy beltéri végpontot a kompozit gráfhoz.
 */
function attachIndoorEndpointToCompositeGraph(endpoint, buildingKey, buildingGeoJson, buildingGraphData, compositeGraph) {
    const bKey = String(buildingKey).toUpperCase();

    if (endpoint.kind === 'main_entrance') {
        const mEnt = buildingGraphData.mainEntranceNode;
        if (!mEnt) return null;
        const node = _snapPointToBuildingCorridor(mEnt.lat, mEnt.lon, mEnt.level, bKey, buildingGraphData, compositeGraph, 15.0);
        if (!node) return null;
        const virtFeat = {
            type: 'Feature',
            id: `main_entrance_${bKey}`,
            _buildingKey: bKey,
            geometry: { type: 'Point', coordinates: [mEnt.lon, mEnt.lat] },
            properties: {
                name: endpoint.name || (typeof t === 'function' ? t('nav_panel.main_entrance') : 'Főbejárat'),
                level: mEnt.level,
                _isMainEntranceVirtual: true,
                _buildingKey: bKey
            }
        };
        return { keys: [node.key], feature: virtFeat, level: mEnt.level, buildingKey: bKey };
    }

    const feat = resolveEndpointFeatureInBuilding(endpoint, buildingGeoJson, bKey);
    if (!feat || !feat.geometry) return null;

    const fLevels = getLevelsFromFeature(feat);
    const preferredLvl = (endpoint.level && fLevels.includes(String(endpoint.level))) ? String(endpoint.level) : (fLevels[0] || '0');
    const keys = [];

    const doors = _getDoorsForRoomInGeoJson(feat, buildingGeoJson);
    for (const door of doors) {
        const dLvls = getLevelsFromFeature(door);
        const dl = dLvls.includes(preferredLvl) ? preferredLvl : (dLvls[0] || preferredLvl);
        const node = _snapPointToBuildingCorridor(door.geometry.coordinates[1], door.geometry.coordinates[0], dl, bKey, buildingGraphData, compositeGraph, 8.0);
        if (node && !keys.includes(node.key)) keys.push(node.key);
    }

    if (keys.length === 0) {
        let lat, lon;
        if (feat.geometry.type === 'Point') {
            lon = feat.geometry.coordinates[0];
            lat = feat.geometry.coordinates[1];
        } else {
            const c = turf.centroid(feat).geometry.coordinates;
            lon = c[0];
            lat = c[1];
        }
        const node = _snapPointToBuildingCorridor(lat, lon, preferredLvl, bKey, buildingGraphData, compositeGraph, 25.0);
        if (node) keys.push(node.key);
    }

    if (keys.length === 0) return null;
    feat._buildingKey = bKey;
    return { keys, feature: feat, level: preferredLvl, buildingKey: bKey };
}

/**
 * Csatlakoztat egy kültéri / nem-beltéri végpontot (hasIndoor:false épület, kültéri pin, jövőbeli POI) az OUTDOOR gráfhoz.
 */
function attachOutdoorEndpointToCompositeGraph(endpoint, outdoorGraphData, compositeGraph) {
    let lat = endpoint.lat;
    let lon = endpoint.lng;
    let feat = endpoint.feature || null;
    const bKey = String(endpoint.buildingKey || '').toUpperCase();

    if (!feat && bKey && campusGeoJsonData && Array.isArray(campusGeoJsonData.features)) {
        feat = campusGeoJsonData.features.find(f => {
            const p = f.properties || {};
            const code = String(p.code || p.key || '').toUpperCase();
            return code === bKey;
        }) || null;
    }

    const candidatePoints = [];
    if (feat && feat.geometry) {
        if (feat.geometry.type === 'Point') {
            lon = feat.geometry.coordinates[0];
            lat = feat.geometry.coordinates[1];
            candidatePoints.push([lat, lon]);
        } else if (feat.geometry.type === 'Polygon' || feat.geometry.type === 'MultiPolygon') {
            // Épületkontúr esetén a perem csúcspontjaiból is mintavételezünk, hogy a legközelebbi utca/járda oldalra kössön rá
            const rings = feat.geometry.type === 'Polygon'
                ? [feat.geometry.coordinates[0]]
                : feat.geometry.coordinates.map(poly => poly[0]);
            for (const ring of rings) {
                const step = Math.max(1, Math.floor(ring.length / 16));
                for (let i = 0; i < ring.length; i += step) {
                    candidatePoints.push([ring[i][1], ring[i][0]]);
                }
            }
            if (feat.properties && Array.isArray(feat.properties.center)) {
                lon = feat.properties.center[0];
                lat = feat.properties.center[1];
            } else if (typeof turf !== 'undefined') {
                const c = turf.centroid(feat).geometry.coordinates;
                lon = c[0];
                lat = c[1];
            }
        }
    }

    if (candidatePoints.length === 0 && typeof lat === 'number' && typeof lon === 'number' && !isNaN(lat) && !isNaN(lon)) {
        candidatePoints.push([lat, lon]);
    }
    if (candidatePoints.length === 0) return null;

    // A legközelebbi kültéri csatlakozási pont(ok) megkeresése (max 2 különböző oldal nagyobb épületnél)
    const snappedCandidates = [];
    for (const [cLat, cLon] of candidatePoints) {
        const s = snapPointToOutdoorGraph(cLat, cLon, outdoorGraphData, compositeGraph, 90.0);
        if (s) snappedCandidates.push(s);
    }
    if (snappedCandidates.length === 0) return null;

    snappedCandidates.sort((a, b) => a.dist - b.dist);
    const keys = [];
    for (const s of snappedCandidates) {
        if (!keys.includes(s.key)) {
            keys.push(s.key);
            if (keys.length >= 3 || (keys.length >= 1 && s.dist > snappedCandidates[0].dist + 18)) break;
        }
    }

    if (!feat) {
        feat = {
            type: 'Feature',
            id: endpoint.id || `outdoor_${lat}_${lon}`,
            geometry: { type: 'Point', coordinates: [lon, lat] },
            properties: { name: endpoint.name || 'Kijelölt pont', _isOutdoorPin: true }
        };
    }

    return { keys, feature: feat, level: '0', buildingKey: bKey || 'OUTDOOR', isOutdoor: true };
}

/**
 * Multi-source, multi-target Dijkstra a kompozit (beltér + kültér) gráfon, opcionális él-büntetésekkel.
 */
function runCompositeDijkstra(compositeGraph, startKeys, endKeySet, doorNodesSet, edgePenalties = null) {
    const distances = new Map();
    const prev = new Map();
    const prevEdge = new Map();
    const heap = new MinHeap();
    const visited = new Set();

    const startKeySet = new Set(startKeys);
    for (const sk of startKeys) {
        distances.set(sk, 0);
        heap.push({ key: sk, dist: 0 });
    }

    let loopCounter = 0;
    const SAFETY_LIMIT = 150000;

    while (heap.size > 0) {
        loopCounter++;
        if (loopCounter > SAFETY_LIMIT) break;

        const node = heap.pop();
        if (!node) break;
        const { key: u, dist } = node;

        if (endKeySet.has(u)) {
            const path = [];
            const edges = [];
            let curr = u;
            while (curr) {
                path.push(curr);
                const pe = prevEdge.get(curr);
                if (pe) edges.push(pe);
                curr = prev.get(curr);
            }
            path.reverse();
            edges.reverse();
            return { path, edges, distance: dist };
        }

        if (visited.has(u)) continue;
        visited.add(u);

        const neighbors = compositeGraph.get(u) || [];
        for (const n of neighbors) {
            if (!n.dist || isNaN(n.dist)) continue;
            if (edgePenalties && edgePenalties.get('exclude:service') === Infinity && n.isService) continue;

            let penalty = 0;
            if (doorNodesSet && doorNodesSet.has(n.key) && !startKeySet.has(n.key) && !endKeySet.has(n.key) && !n.isPortal) {
                penalty = 50.0;
            }

            let mult = 1.0;
            if (edgePenalties) {
                const ek = `${u}->${n.key}`;
                const revEk = `${n.key}->${u}`;
                if (edgePenalties.has(ek)) mult = Math.max(mult, edgePenalties.get(ek));
                if (edgePenalties.has(revEk)) mult = Math.max(mult, edgePenalties.get(revEk));
                if (n.portalId && edgePenalties.has(`portal:${n.portalId}`)) {
                    mult = Math.max(mult, edgePenalties.get(`portal:${n.portalId}`));
                }
            }

            const alt = dist + (n.dist * mult) + penalty;
            const currentDist = distances.get(n.key) !== undefined ? distances.get(n.key) : Infinity;
            if (alt < currentDist) {
                distances.set(n.key, alt);
                prev.set(n.key, u);
                prevEdge.set(n.key, { from: u, to: n.key, ...n });
                heap.push({ key: n.key, dist: alt });
            }
        }
    }
    return null;
}

/**
 * Akár 3 értelmes alternatív útvonalat generál a kompozit gráfon (Yen-lite iteratív él-/portál-büntetéssel).
 */
function findMultiBuildingRoutes(compositeGraph, startKeys, endKeys, doorNodesSet, maxRoutes = 3) {
    const endKeySet = new Set(endKeys);
    const primary = runCompositeDijkstra(compositeGraph, startKeys, endKeySet, doorNodesSet, null);
    if (!primary) return [];

    const extractSignature = (res) => {
        const portals = new Set();
        const outdoorEdges = new Set();
        let outdoorLen = 0;
        for (const e of res.edges) {
            if (e.isPortal && e.portalId) portals.add(e.portalId);
            if (e.isOutdoor) {
                const a = e.from < e.to ? `${e.from}|${e.to}` : `${e.to}|${e.from}`;
                outdoorEdges.add(a);
                outdoorLen += (e.rawDist || e.dist || 0);
            }
        }
        return { portals, outdoorEdges, outdoorLen };
    };

    const accepted = [{ ...primary, sig: extractSignature(primary) }];
    const penalties = new Map();

    // Ha az 1. útvonal service (mellék) bejáratot használ, GARANTÁLTAN generálunk egy
    // normál bejáratos (service-mentes) alternatív útvonalat is!
    const primaryUsesService = primary.edges.some(e => e.isPortal && e.isService);
    if (primaryUsesService && accepted.length < maxRoutes) {
        const noServicePenalties = new Map([['exclude:service', Infinity]]);
        const safeAlt = runCompositeDijkstra(compositeGraph, startKeys, endKeySet, doorNodesSet, noServicePenalties);
        if (safeAlt && safeAlt.distance <= primary.distance * 2.5) {
            accepted.push({ ...safeAlt, sig: extractSignature(safeAlt) });
        }
    }

    for (let attempt = accepted.length; attempt < maxRoutes; attempt++) {
        const last = accepted[accepted.length - 1];
        for (const e of last.edges) {
            if (e.isPortal && e.portalId) {
                penalties.set(`portal:${e.portalId}`, (penalties.get(`portal:${e.portalId}`) || 1.0) * 2.5);
            } else if (e.isOutdoor) {
                const k = `${e.from}->${e.to}`;
                penalties.set(k, (penalties.get(k) || 1.0) * 2.2);
            }
        }

        const candidate = runCompositeDijkstra(compositeGraph, startKeys, endKeySet, doorNodesSet, penalties);
        if (!candidate) break;

        // Ne ajánljunk irreális kerülőt (max +35% költség az optimálishoz képest)
        if (candidate.distance > primary.distance * 1.35) break;

        const candSig = extractSignature(candidate);
        let isDistinct = true;
        for (const prevR of accepted) {
            const samePortals = prevR.sig.portals.size === candSig.portals.size &&
                Array.from(candSig.portals).every(p => prevR.sig.portals.has(p));
            let sharedEdges = 0;
            for (const oe of candSig.outdoorEdges) {
                if (prevR.sig.outdoorEdges.has(oe)) sharedEdges++;
            }
            const overlap = candSig.outdoorEdges.size > 0 ? (sharedEdges / candSig.outdoorEdges.size) : 1.0;
            if (samePortals && overlap >= 0.75) {
                isDistinct = false;
                break;
            }
        }

        if (isDistinct) {
            accepted.push({ ...candidate, sig: candSig });
        } else {
            break;
        }
    }

    return accepted;
}

/**
 * Itiner generálása multi-building / kültéri útvonalhoz (kilépés, kültéri séta, belépés + beltéri szintváltások).
 */
function generateMultiBuildingItinerary(routeResult, sourceEndpoint, targetEndpoint) {
    const steps = [];
    if (!routeResult || !Array.isArray(routeResult.path) || routeResult.path.length < 2) return steps;

    const pathKeys = routeResult.path;
    const edges = routeResult.edges || [];
    let outdoorDistAccum = 0;
    let outdoorActive = false;
    let lastIndoorLevel = null;
    let lastIndoorBuilding = null;

    const flushOutdoor = (destBuildingName) => {
        if (!outdoorActive) return;
        const distRounded = Math.max(10, Math.round(outdoorDistAccum / 5) * 5);
        const text = destBuildingName
            ? (typeof t === 'function'
                ? t('nav_panel.outdoor_walk', { target: destBuildingName, dist: distRounded })
                : `Sétálj a(z) ${destBuildingName} felé (~${distRounded} m)`)
            : (typeof t === 'function'
                ? t('nav_panel.outdoor_walk_to_point', { dist: distRounded })
                : `Kültéri séta (~${distRounded} m)`);
        steps.push({
            type: 'outdoor',
            icon: 'directions_walk',
            text,
            level: '0',
            building: 'OUTDOOR',
            isOutdoor: true,
            dist: distRounded
        });
        outdoorActive = false;
        outdoorDistAccum = 0;
    };

    const firstParsed = parseScopedKey(pathKeys[0]);
    if (firstParsed.building && firstParsed.building !== 'OUTDOOR') {
        lastIndoorBuilding = firstParsed.building;
        lastIndoorLevel = firstParsed.level;
    }

    for (let i = 0; i < edges.length; i++) {
        const edge = edges[i];
        const fromP = parseScopedKey(edge.from);
        const toP = parseScopedKey(edge.to);

        if (edge.isPortal) {
            const bName = typeof getBuildingName === 'function' ? getBuildingName(edge.buildingKey) : `${edge.buildingKey} épület`;
            const isSrv = Boolean(edge.isService);
            const srvWarning = isSrv ? {
                icon: 'warning',
                text: typeof t === 'function'
                    ? t('nav_panel.warning_service_entrance')
                    : 'Mellékbejáratot használ, amely időszakosan zárva lehet.'
            } : null;
            if (edge.portalDir === 'exit') {
                const text = typeof t === 'function'
                    ? t('nav_panel.exit_building', { building: bName })
                    : `Menj ki a(z) ${bName} épületből`;
                steps.push({
                    type: 'exit_building',
                    icon: 'logout',
                    text,
                    level: edge.entranceLevel || fromP.level || '0',
                    building: edge.buildingKey,
                    isService: isSrv,
                    warning: srvWarning
                });
                outdoorActive = true;
                outdoorDistAccum = 0;
            } else {
                flushOutdoor(bName);
                const text = typeof t === 'function'
                    ? t('nav_panel.enter_building', { building: bName })
                    : `Lépj be a(z) ${bName} épületbe`;
                steps.push({
                    type: 'enter_building',
                    icon: 'login',
                    text,
                    level: edge.entranceLevel || toP.level || '0',
                    building: edge.buildingKey,
                    isService: isSrv,
                    warning: srvWarning
                });
                lastIndoorBuilding = edge.buildingKey;
                lastIndoorLevel = edge.entranceLevel || toP.level || '0';
            }
            continue;
        }

        if (edge.isOutdoor || toP.building === 'OUTDOOR') {
            outdoorActive = true;
            outdoorDistAccum += (edge.rawDist || fastDistMeters(fromP.lat, fromP.lon, toP.lat, toP.lon));
            continue;
        }

        // Beltéri szintváltás (azonos épületen belül)
        if (fromP.building === toP.building && fromP.building !== 'OUTDOOR' && fromP.level !== toP.level) {
            const direction = parseFloat(toP.level) > parseFloat(fromP.level) ? 'FEL' : 'LE';
            const hDist = fastDistMeters(fromP.lat, fromP.lon, toP.lat, toP.lon);
            const moveType = hDist < 2.0 ? 'Lift' : 'Lépcső';
            const icon = moveType === 'Lift' ? 'elevator' : 'stairs';
            const lvlLabel = toP.level;
            const isUp = direction === 'FEL';
            const i18nKey = moveType === 'Lépcső'
                ? (isUp ? 'nav.step_stairs_up' : 'nav.step_stairs_down')
                : (isUp ? 'nav.step_elevator_up' : 'nav.step_elevator_down');
            const baseText = (typeof t === 'function')
                ? t(i18nKey, { level: lvlLabel })
                : `${moveType} ${direction} a(z) ${lvlLabel}. szintre`;

            const lastStep = steps[steps.length - 1];
            if (lastStep && lastStep.type === 'transition' && lastStep.building === toP.building &&
                lastStep.moveType === moveType && lastStep.direction === direction) {
                lastStep.text = baseText;
                lastStep.level = toP.level;
            } else {
                steps.push({
                    type: 'transition',
                    moveType,
                    direction,
                    text: baseText,
                    icon,
                    level: toP.level,
                    building: toP.building
                });
            }
            lastIndoorBuilding = toP.building;
            lastIndoorLevel = toP.level;
        }
    }

    if (outdoorActive) {
        const dstName = targetEndpoint ? targetEndpoint.name : null;
        flushOutdoor(dstName);
    }

    return steps;
}

/**
 * Elindítja a több épületen átívelő / kültéri navigációt.
 */
async function startMultiBuildingNavigation(sourceEndpoint, targetEndpoint, opts = {}) {
    const useNavPanelErrors = Boolean(
        !(typeof IS_EMBED_MODE !== 'undefined' && IS_EMBED_MODE) &&
        typeof NavPanel !== 'undefined' &&
        (NavPanel.isActive() || (opts && opts.origin === 'navpanel'))
    );

    if (!sourceEndpoint || !targetEndpoint) return;

    const pathsData = await ensureCampusPathsLoaded();
    if (!pathsData || !Array.isArray(pathsData.features) || pathsData.features.length === 0) {
        if (useNavPanelErrors) NavPanel.onRouteFailed('no_route');
        else alert(typeof t === 'function' ? t('alerts.no_route') : 'Nincs útvonal!');
        return;
    }

    const elevatorMode = (typeof APP_SETTINGS !== 'undefined' && APP_SETTINGS.elevatorMode) ? APP_SETTINGS.elevatorMode : 'balanced';
    const srcOutdoor = isOutdoorOrNonIndoorEndpoint(sourceEndpoint);
    const dstOutdoor = isOutdoorOrNonIndoorEndpoint(targetEndpoint);
    const sB = srcOutdoor ? 'OUTDOOR' : String(sourceEndpoint.buildingKey || '').toUpperCase();
    const tB = dstOutdoor ? 'OUTDOOR' : String(targetEndpoint.buildingKey || '').toUpperCase();

    const buildingDataMap = new Map();
    const buildingGraphMap = new Map();
    const buildingsToLoad = new Set();
    if (!srcOutdoor && sB) buildingsToLoad.add(sB);
    if (!dstOutdoor && tB) buildingsToLoad.add(tB);

    await Promise.all(Array.from(buildingsToLoad).map(async (bk) => {
        const data = await ensureBuildingDataLoaded(bk);
        if (data) {
            buildingDataMap.set(bk, data);
            buildingGraphMap.set(bk, buildBuildingRoutingGraph(bk, data, elevatorMode));
        }
    }));

    const outdoorGraphData = buildOutdoorRoutingGraph(pathsData, elevatorMode);
    const compositeGraph = new Map();
    const combinedDoorNodes = new Set();

    _cloneGraphInto(outdoorGraphData.graph, compositeGraph);

    for (const [bk, bGraphData] of buildingGraphMap.entries()) {
        _cloneGraphInto(bGraphData.graph, compositeGraph);
        for (const dn of bGraphData.doorNodes) combinedDoorNodes.add(dn);
        connectBuildingEntrancesToOutdoor(bk, bGraphData, outdoorGraphData, compositeGraph);
    }

    const srcAttached = srcOutdoor
        ? attachOutdoorEndpointToCompositeGraph(sourceEndpoint, outdoorGraphData, compositeGraph)
        : attachIndoorEndpointToCompositeGraph(sourceEndpoint, sB, buildingDataMap.get(sB), buildingGraphMap.get(sB), compositeGraph);

    if (!srcAttached || !srcAttached.keys.length) {
        if (useNavPanelErrors) NavPanel.onRouteFailed(sourceEndpoint.isCustomPin ? 'too_far' : 'no_start');
        else alert(typeof t === 'function' ? t('alerts.no_start_point') : 'Nem található start útvonalpont!');
        return;
    }

    const dstAttached = dstOutdoor
        ? attachOutdoorEndpointToCompositeGraph(targetEndpoint, outdoorGraphData, compositeGraph)
        : attachIndoorEndpointToCompositeGraph(targetEndpoint, tB, buildingDataMap.get(tB), buildingGraphMap.get(tB), compositeGraph);

    if (!dstAttached || !dstAttached.keys.length) {
        if (useNavPanelErrors) NavPanel.onRouteFailed(targetEndpoint.isCustomPin ? 'too_far' : 'no_target');
        else alert(typeof t === 'function' ? t('alerts.no_target_point') : 'Nem található cél útvonalpont!');
        return;
    }

    const rawRoutes = findMultiBuildingRoutes(compositeGraph, srcAttached.keys, dstAttached.keys, combinedDoorNodes, 3);
    if (!rawRoutes || rawRoutes.length === 0) {
        if (useNavPanelErrors) NavPanel.onRouteFailed('no_route');
        else alert(typeof t === 'function' ? t('alerts.no_route') : 'Nincs útvonal!');
        return;
    }

    _clearPoiMarkers();
    activePoiCategory = null;
    if (typeof resetNearbyMenu === 'function') resetNearbyMenu();

    const builtRoutes = rawRoutes.map((rr, idx) => {
        const stats = calculateRouteStats(rr.path);
        const itinerary = generateMultiBuildingItinerary(rr, sourceEndpoint, targetEndpoint);
        const viaText = buildRouteSummarySubtitle(itinerary, srcAttached.feature, dstAttached.feature);
        return {
            id: idx === 0 ? 'primary' : `alt_${idx}`,
            pathKeys: rr.path,
            edges: rr.edges,
            stats,
            itinerary,
            warnings: [],
            sourceFeature: srcAttached.feature,
            targetFeature: dstAttached.feature,
            sourceEndpoint,
            targetEndpoint,
            viaText,
            isMultiBuilding: true
        };
    });

    const primary = builtRoutes[0];
    const buildingLevels = {};
    if (sB && sB !== 'OUTDOOR') buildingLevels[sB] = String(srcAttached.level || '0');
    if (tB && tB !== 'OUTDOOR') buildingLevels[tB] = String(dstAttached.level || '0');

    _activeMultiBuildingRoute = {
        isMultiBuilding: true,
        routes: builtRoutes,
        selectedIndex: 0,
        sourceEndpoint,
        targetEndpoint,
        startBuilding: sB,
        endBuilding: tB,
        buildingLevels
    };

    activeRouteData = {
        start: srcAttached.feature,
        end: dstAttached.feature,
        isMultiBuilding: true,
        sourceBuilding: sB,
        targetBuilding: tB,
        sourceEndpoint,
        targetEndpoint
    };

    activeNavSource = srcAttached.feature;
    activeNavTarget = dstAttached.feature;
    currentRoutePath = primary.pathKeys;

    drawRoute(primary.pathKeys, srcAttached.feature, dstAttached.feature, { isMultiBuilding: true });
    if (typeof renderLevel === 'function' && geoJsonData) {
        renderLevel(currentLevel, false);
    }

    if (IS_EMBED_MODE) {
        updateEmbedForNavigation(dstAttached.feature, primary.stats, srcAttached.feature);
    } else {
        if (typeof NavPanel !== 'undefined') {
            NavPanel.routes = builtRoutes;
            NavPanel.selectedRouteIndex = 0;
        }
        updateSheetForNavigation(dstAttached.feature, primary.stats, primary.itinerary, srcAttached.feature, {
            isMultiBuilding: true,
            routes: builtRoutes
        });
        collapseToPeek();
    }
}

// === ÚTVONAL ELEMZŐ (Lépcső/Lift Ikonokhoz) ===

/**
 * Azonosítja az útvonal szintváltási pontjait (lépcső, lift).
 * @param {Array<string>} pathKeys - Az útvonal csomópontjainak kulcsai.
 * @returns {Array<Object>} A szintváltó markerek tömbje.
 */
function getVerticalMarkers(path) {
    const markers = [];
    if (!path || path.length < 2) return markers;

    /**
     * Belső segédfüggvény: Meghatározza egy konkrét szintváltó szegmens típusát (lift vagy lépcső).
     * @param {Object} pStart - A szintváltás induló csomópontja.
     * @param {Object} pEnd - A szintváltás érkezési csomópontja.
     * @returns {string} A vertikális elem típusa: 'elevator' vagy 'stairs'.
     */
    const detectSegmentType = (pStart, pEnd) => {
        // 1. STRATÉGIA: Matematikai/Geometriai heurisztika
        // Kiszámítjuk a horizontális elmozdulást a két pont között (méterben)
        const hDist = turf.distance([pStart.lon, pStart.lat], [pEnd.lon, pEnd.lat]) * 1000;
        
        // Heurisztika: A minimális horizontális elmozdulás (< 2.0 méter) liftre utal,
        // az ennél nagyobb elmozdulás jellemzően a lépcső geometriájából adódik.
        let type = (hDist < 2.0) ? 'elevator' : 'stairs';

        // 2. STRATÉGIA: GeoJSON adatok alapján történő típusmeghatározás
        // Ellenőrizzük a térképadatokat a pont környezetében
        if (typeof geoJsonData !== 'undefined' && geoJsonData.features) {
            const pt = turf.point([pStart.lon, pStart.lat]);
            
            // Keressünk releváns (vertikális) térképelemet egy megadott tűréshatáron belül
            const nearFeature = geoJsonData.features.find(f => {
                const p = f.properties;
                
                // Ellenőrizzük a lift tulajdonságokat (highway, room vagy amenity alapú jelölések)
                const isElevator = p.highway === 'elevator' || p.room === 'elevator' || p.amenity === 'elevator';
                // Ellenőrizzük a lépcső tulajdonságokat (vonalas és poligonális jelölések egyaránt)
                const isStairs = p.room === 'stairs' || p.indoor === 'staircase' || p.room === 'staircase' || p.highway === 'steps';
                
                if (!isElevator && !isStairs) return false;

                // Távolság kiszámítása a csomópont és a vizsgált térképelem között
                let dist;
                if (f.geometry.type === 'Point') {
                    dist = turf.distance(pt, f) * 1000;
                } else {
                    // Poligonok vagy vonalak esetén az egyszerűség kedvéért a geometriai
                    // középpontot (centroid) használjuk a távolságbecsléshez.
                    const c = turf.centroid(f);
                    dist = turf.distance(pt, c) * 1000;
                }
                
                // Ha a talált elem a 6 méteres keresési sugáron belül esik, elfogadjuk egyezésként
                if (dist < 6.0) return true;
                return false;
            });
            
            // Ha találtunk megerősítő térképelemet, a metaadatai alapján felülírjuk a matematikai becslést
            if (nearFeature) {
                const p = nearFeature.properties;
                if (p.highway === 'elevator' || p.room === 'elevator' || p.amenity === 'elevator') {
                    type = 'elevator';
                } else {
                    // Minden egyéb vertikális elem (pl. highway=steps, room=stairs) lépcsőként lesz azonosítva
                    type = 'stairs';
                }
            }
        }
        
        return type;
    };

    // Fő iterációs ciklus az útvonal szegmensein
    for (let i = 0; i < path.length - 1; i++) {
        const curr = path[i];
        const next = path[i+1];

        // Szintváltás detektálása az aktuális és a következő csomópont között (csak azonos beltéri épületben)
        if (curr.level !== next.level && curr.building === next.building && curr.building !== 'OUTDOOR') {
            
            // Meghatározzuk a szintváltás kiinduló típusát (lift vagy lépcső)
            const currentType = detectSegmentType(curr, next);
            
            const startLevel = curr.level;
            let finalLevel = next.level;
            
            // Előretekintő index a folyamatos vertikális haladás azonosításához
            let j = i + 1;
            let floorEntryPoint = next; 

            // Addig vizsgáljuk az elkövetkező pontokat, amíg ugyanazon a vertikális vonalon haladunk
            while (j < path.length - 1) {
                const p1 = path[j];
                const p2 = path[j+1];
                
                if (p1.level === p2.level) {
                    // A) Horizontális mozgás az adott (köztes) szinten
                    // Kiszámítjuk a távolságot attól a ponttól, ahol felértünk erre a szintre
                    const distOnFloor = turf.distance([floorEntryPoint.lon, floorEntryPoint.lat], [p2.lon, p2.lat]) * 1000;
                    
                    // Ha több mint 15 métert haladunk vízszintesen, megszakítjuk az összevonást
                    // (pl. átsétálunk a folyosó másik végén lévő lépcsőhöz)
                    if (distOnFloor > 15.0) break; 
                } else {
                    // B) Újabb vertikális szintváltás detektálása (p1 -> p2)
                    const nextSegmentType = detectSegmentType(p1, p2);
                    
                    // Ha a közlekedő típusa megváltozik (pl. lépcsőről átszállunk egy liftbe), 
                    // az összevonást megszakítjuk
                    if (nextSegmentType !== currentType) break;

                    // A vertikális haladás folytatódik: frissítjük az érkezési pontot és a célszintet
                    floorEntryPoint = p2;
                    finalLevel = p2.level; 
                }
                j++; // Lépés a következő szegmensre
            }

            // Ha tényleges (legalább 1 emeletnyi) elmozdulás történt, rögzítjük a markert
            if (startLevel !== finalLevel) {
                // Irány és vizuális jelölések (ikon, felirat) meghatározása
                const direction = parseFloat(finalLevel) > parseFloat(startLevel) ? 'up' : 'down';
                const iconArrow = direction === 'up' ? 'arrow_upward' : 'arrow_downward';
                
                // A célszint felhasználóbarát nevének lekérése (pl. "Fsz." a "0" helyett)
                const displayLevel = (typeof levelAliases !== 'undefined' && levelAliases[finalLevel]) ? levelAliases[finalLevel] : finalLevel;

                // Marker objektum hozzáadása a megjelenítendő elemek listájához
                markers.push({
                    lat: curr.lat,
                    lon: curr.lon,
                    level: curr.level,
                    building: curr.building || null,
                    type: currentType,        // 'elevator' vagy 'stairs' (meghatározza a marker alapikonját)
                    targetLabel: displayLevel, // A megcélzott emelet (pl. "2.")
                    icon: iconArrow           // Az irányt jelző (fel/le) kiegészítő ikon
                });
            }
            
            // Az iterátor frissítése az átugrott (összevont) szegmensek számával,
            // hogy ne vizsgáljuk újra a már lefedett útvonalrészt
            i = j - 1; 
        }
    }
    
    return markers;
}

// === IRÁNYJELZŐ NYILAK GENERÁLÁSA ===

/**
 * Létrehozza és megjeleníti az útvonalat mutató irányjelző nyilakat a térképen.
 * Az algoritmus csak a megfelelő hosszúságú (4 méternél hosszabb), azonos szinten lévő
 * vízszintes szakaszok felezőpontjába helyez el egy SVG alapú, a haladási iránynak
 * megfelelően dinamikusan elforgatott nyilat.
 *
 * @param {Array<string>} pathKeys - Az útvonal csomópontjait tartalmazó kulcsok tömbje (formátum: 'lat,lon,level').
 */
function drawDirectionArrows(pathKeys) {
    _clearArrowMarkers();
    // Irányjelző nyilak MapLibre 'symbol' rétegen (route-arrows)
}

/**
 * Rekurzívan kinyeri az összes [lon, lat] koordinátapárt egy GeoJSON koordináta tömbből.
 */
function _extractCoordsRecursive(coords, out) {
    if (!Array.isArray(coords)) return;
    if (coords.length >= 2 && typeof coords[0] === 'number' && typeof coords[1] === 'number') {
        out.push([coords[0], coords[1]]);
    } else {
        coords.forEach(c => _extractCoordsRecursive(c, out));
    }
}

/**
 * Hozzáadja egy térképi objektum (terem, POI, bejárat) teljes befoglaló téglalapját (bbox)
 * és minden egyes csúcspontját a kamera befoglaló (bounds) listájához.
 */
function _addFeatureCoordsToBounds(feature, boundsPoints) {
    if (!feature) return;
    try {
        if (feature.geometry) {
            // 1. Befoglaló téglalap (Bounding Box) 4 sarka
            if (typeof turf !== 'undefined' && typeof turf.bbox === 'function') {
                const bbox = turf.bbox(feature);
                if (bbox && bbox.length === 4 && !bbox.some(isNaN)) {
                    boundsPoints.push([bbox[0], bbox[1]]); // SW
                    boundsPoints.push([bbox[2], bbox[3]]); // NE
                    boundsPoints.push([bbox[0], bbox[3]]); // NW
                    boundsPoints.push([bbox[2], bbox[1]]); // SE
                }
            }
            // 2. Minden konkrét töréspont
            if (typeof turf !== 'undefined' && typeof turf.coordAll === 'function') {
                const coords = turf.coordAll(feature);
                coords.forEach(pt => {
                    if (Array.isArray(pt) && pt.length >= 2 && !isNaN(pt[0]) && !isNaN(pt[1])) {
                        boundsPoints.push([pt[0], pt[1]]);
                    }
                });
            } else if (feature.geometry.coordinates) {
                _extractCoordsRecursive(feature.geometry.coordinates, boundsPoints);
            }
            return;
        }
        if (feature.coordinates && Array.isArray(feature.coordinates)) {
            _extractCoordsRecursive(feature.coordinates, boundsPoints);
            return;
        }
        if (feature.lon !== undefined && feature.lat !== undefined) {
            boundsPoints.push([parseFloat(feature.lon), parseFloat(feature.lat)]);
            return;
        }
    } catch (e) {
        console.warn("Error adding feature coords to bounds:", e);
    }
}

/**
 * Safely computes camera center and bounded zoom level for route coordinates
 * without mutating or compounding MapLibre's persistent padding.
 * @param {Array<[number, number]>} points - Array of [lon, lat] coordinates.
 * @param {Object} [customPadding] - Optional custom padding override.
 * @param {Object} [options] - Options: minZoom, maxZoom, isSegment.
 * @returns {{center: [number, number], zoom: number}|null}
 */
function computeSafeRouteCamera(points, customPadding = null, options = {}) {
    if (!map || !Array.isArray(points) || points.length === 0) return null;

    const validPoints = points.filter(p => Array.isArray(p) && p.length >= 2 && !isNaN(p[0]) && !isNaN(p[1]));
    if (validPoints.length === 0) return null;

    const lons = validPoints.map(p => p[0]);
    const lats = validPoints.map(p => p[1]);
    const minLon = Math.min(...lons);
    const maxLon = Math.max(...lons);
    const minLat = Math.min(...lats);
    const maxLat = Math.max(...lats);

    // Reset MapLibre internal padding to 0 so cameraForBounds does not add padding on top of existing padding
    if (typeof map.setPadding === 'function') {
        const cur = typeof map.getPadding === 'function' ? map.getPadding() : null;
        if (cur && (cur.top !== 0 || cur.bottom !== 0 || cur.left !== 0 || cur.right !== 0)) {
            map.setPadding({ top: 0, bottom: 0, left: 0, right: 0 });
        }
    }

    const container = typeof map.getContainer === 'function' ? map.getContainer() : null;
    const cWidth = container ? container.clientWidth : (typeof window !== 'undefined' ? window.innerWidth : 800);
    const cHeight = container ? container.clientHeight : (typeof window !== 'undefined' ? window.innerHeight : 600);
    const isDesktop = typeof isDesktopSidePanel === 'function' && isDesktopSidePanel();

    let computedPadding;
    if (customPadding) {
        computedPadding = { ...customPadding };
    } else if (IS_EMBED_MODE) {
        const embedBar = document.getElementById('embed-info-bar');
        const bPad = (embedBar && embedBar.classList.contains('visible')) ? 95 : 35;
        computedPadding = { top: 30, bottom: bPad, left: 30, right: 65 };
    } else if (isDesktop) {
        const sheetEl = document.getElementById('bottom-sheet');
        const panelW = sheetEl ? (sheetEl.getBoundingClientRect().width || 390) : 390;
        computedPadding = { top: 75, bottom: 45, left: panelW + 40, right: 70 };
    } else {
        const peekH = (typeof getPeekHeight === 'function') ? getPeekHeight() : 110;
        computedPadding = { top: 110, bottom: peekH + 30, left: 25, right: 55 };
    }

    // Clamp padding safely to never exceed 45% of width or 50% of height
    const maxHorizPad = cWidth * 0.45;
    const maxVertPad = cHeight * 0.50;
    if (computedPadding.left + computedPadding.right > maxHorizPad) {
        const scale = maxHorizPad / (computedPadding.left + computedPadding.right);
        computedPadding.left = Math.round(computedPadding.left * scale);
        computedPadding.right = Math.round(computedPadding.right * scale);
    }
    if (computedPadding.top + computedPadding.bottom > maxVertPad) {
        const scale = maxVertPad / (computedPadding.top + computedPadding.bottom);
        computedPadding.top = Math.round(computedPadding.top * scale);
        computedPadding.bottom = Math.round(computedPadding.bottom * scale);
    }

    // Bounds check: if single point (or identical bounds)
    if (minLon === maxLon && minLat === maxLat) {
        let center = [minLon, minLat];
        try {
            if (typeof map.cameraForBounds === 'function') {
                const cam = map.cameraForBounds([[minLon, minLat], [maxLon, maxLat]], {
                    padding: computedPadding,
                    maxZoom: 19.4
                });
                if (cam && cam.center) center = [cam.center.lng, cam.center.lat];
            }
        } catch (e) {}
        return {
            center: center,
            zoom: options.maxZoom || 19.3
        };
    }

    const bounds = [[minLon, minLat], [maxLon, maxLat]];
    const minRouteComfortZoom = options.minZoom || 17.2;
    const maxRouteComfortZoom = options.maxZoom || (IS_EMBED_MODE ? 18.5 : 19.4);

    let camera = null;
    try {
        if (typeof map.cameraForBounds === 'function') {
            camera = map.cameraForBounds(bounds, {
                padding: computedPadding,
                maxZoom: maxRouteComfortZoom
            });
        }
    } catch (e) {
        console.warn("cameraForBounds error in computeSafeRouteCamera:", e);
    }

    if (camera && camera.center) {
        const finalZoom = Math.max(minRouteComfortZoom, Math.min(maxRouteComfortZoom, camera.zoom));
        return {
            center: [camera.center.lng, camera.center.lat],
            zoom: finalZoom
        };
    }

    return {
        center: [(minLon + maxLon) / 2, (minLat + maxLat) / 2],
        zoom: Math.max(minRouteComfortZoom, 18.0)
    };
}

/**
 * Megjeleníti a kiszámított útvonalat a térképen.
 * Kirajzolja a vízszintes és függőleges szakaszokat, elhelyezi a szintváltásokat
 * jelző vizuális markereket (lift, lépcső), felrajzolja az irányjelző nyilakat,
 * majd a kamerát az útvonalat, valamint a kiindulási és érkezési objektumot
 * TELJES EGÉSZÉBEN befoglaló téglalapra (fitBounds) igazítja.
 *
 * @param {Array<string>} pathKeys - Az útvonal csomópontjait tartalmazó kulcsok tömbje (formátum: 'lat,lon,level').
 * @param {Object|null} [sourceFeature=null] - Opcionális kiindulási objektum (terem/hely).
 * @param {Object|null} [targetFeature=null] - Opcionális érkezési objektum (terem/hely).
 */
function drawRoute(pathKeys, sourceFeature = null, targetFeature = null, opts = {}) {
    _clearRouteMarkers();
    _clearArrowMarkers();
    
    const latlngs = [];
    const routeFeatures = [];
    const boundsPoints = [];
    const isMultiBuilding = Boolean((opts && opts.isMultiBuilding) || (_activeMultiBuildingRoute && _activeMultiBuildingRoute.isMultiBuilding));

    // 1. Útvonal pontjainak regisztrálása
    pathKeys.forEach(k => {
        const parsed = parseScopedKey(k);
        latlngs.push({ lat: parsed.lat, lon: parsed.lon, level: parsed.level, building: parsed.building });
        boundsPoints.push([parsed.lon, parsed.lat]); 
    });

    // 2. Kiindulási objektum (terem / POI / bejárat) teljes bevonása a kameranézetbe
    const startObj = sourceFeature || activeNavSource || (activeRouteData && activeRouteData.start);
    if (startObj) {
        _addFeatureCoordsToBounds(startObj, boundsPoints);
    } else if (mainEntranceNode) {
        boundsPoints.push([mainEntranceNode.lon, mainEntranceNode.lat]);
    }

    // 3. Érkezési objektum (terem / POI) teljes bevonása a kameranézetbe
    const endObj = targetFeature || activeNavTarget || (activeRouteData && activeRouteData.end);
    if (endObj) {
        _addFeatureCoordsToBounds(endObj, boundsPoints);
    }

    for (let i = 0; i < latlngs.length - 1; i++) {
        const p1 = latlngs[i]; 
        const p2 = latlngs[i+1];
        const isOutdoorSeg = p1.building === 'OUTDOOR' || p2.building === 'OUTDOOR';
        const isStairs = !isOutdoorSeg && p1.building === p2.building && p1.level !== p2.level;
        const segBuilding = isOutdoorSeg ? 'OUTDOOR' : (p1.building || currentBuildingKey);
        
        routeFeatures.push({
            type: 'Feature',
            geometry: {
                type: 'LineString',
                coordinates: [[p1.lon, p1.lat], [p2.lon, p2.lat]]
            },
            properties: {
                routeType: isOutdoorSeg ? 'outdoor' : (isStairs ? 'transit' : 'walk'),
                level: isOutdoorSeg ? '0' : p1.level,
                building: segBuilding,
                levels: isStairs ? [p1.level, p2.level] : null
            }
        });
    }

    if (_mapLayersInitialized && map.getSource('route-geojson')) {
        map.getSource('route-geojson').setData({ type: 'FeatureCollection', features: routeFeatures });
    }

    const vMarkers = getVerticalMarkers(latlngs);
    
    vMarkers.forEach(vm => {
        const el = document.createElement('div');
        el.className = 'nav-marker-container';
        el.dataset.level = vm.level;
        if (vm.building) el.dataset.building = vm.building;

        if (vm.type === 'elevator') {
            el.innerHTML = `<div class="nav-badge-elevator"><span>${vm.targetLabel}</span></div>`;
        } else {
            el.innerHTML = `<div class="nav-badge-stairs"><span class="material-symbols-outlined nav-arrow">${vm.icon}</span><span>${vm.targetLabel}</span></div>`;
        }

        const marker = new maplibregl.Marker({ element: el, anchor: 'center' })
            .setLngLat([vm.lon, vm.lat])
            .addTo(map);

        marker.getElement().style.pointerEvents = 'none';

        _routeMarkers.push({ marker: marker, level: vm.level, building: vm.building || null });
    });

    drawDirectionArrows(pathKeys);

    // 4. Biztonságos kamerabeállítás az útvonal befoglalására
    const targetCam = typeof computeSafeRouteCamera === 'function'
        ? computeSafeRouteCamera(boundsPoints, null, isMultiBuilding ? { minZoom: 14.5, maxZoom: 19.0 } : {})
        : null;

    if (targetCam && typeof map.flyTo === 'function') {
        map.flyTo({
            center: targetCam.center,
            zoom: targetCam.zoom,
            duration: 900,
            essential: true
        });
    }
    
    const firstPt = latlngs[0];
    if (firstPt && (!firstPt.building || firstPt.building === currentBuildingKey)) {
        switchLevel(firstPt.level);
    } else if (typeof updateRouteVisibility === 'function') {
        updateRouteVisibility(currentLevel);
    }
}

function drawWalkLine(lat1, lon1, lat2, lon2, level) {
    if (!_mapLayersInitialized) return;
    const src = map.getSource('route-geojson');
    if (!src) return;

    const currentData = src._data || { type: 'FeatureCollection', features: [] };
    const features = [...currentData.features];
    
    features.push({
        type: 'Feature',
        geometry: {
            type: 'LineString',
            coordinates: [[lon1, lat1], [lon2, lat2]]
        },
        properties: {
            routeType: 'walkline',
            level: level
        }
    });

    src.setData({ type: 'FeatureCollection', features: features });
}

function updateRouteVisibility(level) {
    if (!_mapLayersInitialized) return;
    const curB = String(currentBuildingKey || '').toUpperCase();
    const dualCtx = (typeof getDualBuildingRenderContext === 'function') ? getDualBuildingRenderContext() : null;

    const primaryMatch = ['all',
        ['any', ['!', ['has', 'building']], ['==', ['get', 'building'], curB]],
        ['==', ['get', 'level'], level]
    ];
    const activeWalkMatch = (dualCtx && dualCtx.otherBuildingKey)
        ? ['any', primaryMatch, ['all', ['==', ['get', 'building'], dualCtx.otherBuildingKey], ['==', ['get', 'level'], dualCtx.otherLevel]]]
        : primaryMatch;

    const primaryTransitMatch = ['all',
        ['any', ['!', ['has', 'building']], ['==', ['get', 'building'], curB]],
        ['any', ['==', ['get', 'level'], level], ['in', level, ['coalesce', ['get', 'levels'], ['literal', []]]]]
    ];
    const activeTransitMatch = (dualCtx && dualCtx.otherBuildingKey)
        ? ['any', primaryTransitMatch, ['all', ['==', ['get', 'building'], dualCtx.otherBuildingKey], ['any', ['==', ['get', 'level'], dualCtx.otherLevel], ['in', dualCtx.otherLevel, ['coalesce', ['get', 'levels'], ['literal', []]]]]]]
        : primaryTransitMatch;

    if (map.getLayer('route-outdoor')) {
        map.setPaintProperty('route-outdoor', 'line-opacity', 1);
    }
    if (map.getLayer('route-walk')) {
        map.setPaintProperty('route-walk', 'line-opacity', ['case', activeWalkMatch, 1, 0.15]);
    }
    if (map.getLayer('route-transit')) {
        map.setPaintProperty('route-transit', 'line-opacity', ['case', activeTransitMatch, 1, 0.15]);
    }
    if (map.getLayer('route-walkline')) {
        map.setPaintProperty('route-walkline', 'line-opacity', ['case', activeWalkMatch, 0.7, 0.1]);
    }
    if (map.getLayer('route-arrows')) {
        map.setPaintProperty('route-arrows', 'icon-opacity', [
            'case',
            ['any', ['==', ['get', 'routeType'], 'outdoor'], activeWalkMatch],
            1, 0.15
        ]);
    }

    const isMarkerVisible = (mLevel, mBuilding) => {
        if ((!mBuilding || mBuilding === curB) && mLevel === level) return true;
        if (dualCtx && dualCtx.otherBuildingKey && mBuilding === dualCtx.otherBuildingKey && mLevel === dualCtx.otherLevel) return true;
        return false;
    };

    _routeMarkers.forEach(({ marker, level: mLevel, building: mBuilding }) => {
        if (marker.getElement()) {
            marker.getElement().style.display = isMarkerVisible(mLevel, mBuilding) ? 'block' : 'none';
        }
    });

    _arrowMarkers.forEach(({ marker, level: mLevel, building: mBuilding }) => {
        if (marker.getElement()) {
            marker.getElement().style.display = isMarkerVisible(mLevel, mBuilding) ? 'block' : 'none';
        }
    });
}

/**
 * Elemzi a betöltött GeoJSON térképadatokat, és kinyeri az épületben elérhető 
 * összes szint (emelet) azonosítóját. Emellett összegyűjti a szintekhez tartozó 
 * felhasználóbarát megnevezéseket (aliasokat), majd inicializálja az alapértelmezett nézetet.
 */
function processLevels() {
    const levels = new Set();
    // A globális alias szótár ürítése az újratöltés előtt
    levelAliases = {}; 
    
    if (!geoJsonData) return;
    
    geoJsonData.features.forEach(feature => { 
        const p = feature.properties;
        
        // Szűrés a releváns térképelemekre: csak a tényleges navigációs vagy 
        // infrastrukturális elemek szintadatait vesszük figyelembe.
        const isRelevant = (
            p.highway === 'corridor' || p.highway === 'steps' || p.room || 
            p.amenity === 'toilets' || p.entrance || p.door ||
            p.indoor === 'room' || p.indoor === 'area' || p.indoor === 'corridor'
        );

        if (isRelevant) {
            const feats = getLevelsFromFeature(feature); 
            
            // Az elem által érintett összes szint hozzáadása a halmazhoz (Set), 
            // amely automatikusan kiszűri a duplikátumokat.
            feats.forEach(l => levels.add(l));

            // Szigorú logika: Az alternatív szintmegnevezéseket (pl. 'level:ref') 
            // kizárólag olyan elemekből nyerjük ki, amelyek pontosan egy szinten helyezkednek el.
            // Ezzel elkerülhető, hogy a többszintes elemek (pl. lépcsőházak, 'level=2-3') 
            // hibás adatokat generáljanak a szintválasztó gombok számára.
            // KT épület esetén nem engedjük felülírni a szintgombokat az átvett K terek 'MF' szintjével!
            if (p['level:ref'] && feats.length === 1 && currentBuildingKey !== 'KT') {
                levelAliases[feats[0]] = p['level:ref'];
            }
        }
    });
    
    // A halmaz szabványos tömbbé alakítása és numerikus értékeik alapján növekvő sorrendbe rendezése
    availableLevels = Array.from(levels).sort((a, b) => parseFloat(a) - parseFloat(b));
    
    // Az alapértelmezett (indulási) szint meghatározása.
    // Prioritás: Az épület konfigurált alapértelmezett szintje (K esetén "1", máshol "0"), ha létezik,
    // egyébként a földszint ("0"), majd a legalacsonyabb elérhető szint.
    const defaultLvl = getDefaultLevelForBuilding(currentBuildingKey);
    if (availableLevels.includes(defaultLvl)) {
        currentLevel = defaultLvl;
    } else if (availableLevels.includes("0")) {
        currentLevel = "0";
    } else if (availableLevels.length > 0) {
        currentLevel = availableLevels[0];
    } else {
        currentLevel = defaultLvl; // Biztonsági alapértelmezés (Fallback)
    }
}

/**
 * Létrehozza és a térképhez adja a szintválasztó (emeletváltó) vezérlőelemeket.
 * A funkció először eltávolítja a korábbi vezérlőket, majd az elérhető szintek
 * (availableLevels) alapján generálja a gombokat. Kezeli az események (kattintás,
 * görgetés, érintés) továbbterjedésének megakadályozását a térkép felé.
 */
function createLevelControls() {
    document.querySelectorAll('.level-control').forEach(e => e.remove());
    
    const div = document.createElement('div');
    const isOverview = typeof map !== 'undefined' && map.getZoom && map.getZoom() < CAMPUS_OVERVIEW_ZOOM;
    div.className = 'level-control' + (isOverview ? ' hidden' : '');
    
    ['wheel', 'touchstart', 'touchmove', 'mousedown', 'click'].forEach(evt => {
        div.addEventListener(evt, e => e.stopPropagation());
    });

    const topFrost = document.createElement('span');
    topFrost.className = 'level-seasonal-frost level-seasonal-frost-top';
    topFrost.setAttribute('aria-hidden', 'true');
    div.appendChild(topFrost);

    availableLevels.slice().reverse().forEach(lvl => {
        const btn = document.createElement('button');
        btn.dataset.level = lvl; 
        const label = levelAliases[lvl] || lvl;
        btn.innerText = label;
        btn.className = 'level-btn ' + (lvl === currentLevel ? 'active' : '');
        btn.onclick = (e) => { 
            e.stopPropagation(); 
            switchLevel(lvl); 
        };
        div.appendChild(btn);
    });

    const bottomFrost = document.createElement('span');
    bottomFrost.className = 'level-seasonal-frost level-seasonal-frost-bottom';
    bottomFrost.setAttribute('aria-hidden', 'true');
    div.appendChild(bottomFrost);
    
    const container = map.getContainer ? map.getContainer() : document.getElementById('map');
    container.appendChild(div);
    
    setTimeout(() => {
        updateLevelUI();
    }, 50);
}

/**
 * Frissíti a szintválasztó gombok vizuális állapotát a felhasználói felületen,
 * és automatikusan a látható terület (scroll) közepére görgeti az aktív gombot.
 */
function updateLevelUI() {
    document.querySelectorAll('.level-btn').forEach(btn => {
        if (btn.dataset.level === currentLevel.toString()) {
            // Aktív állapot beállítása
            btn.classList.add('active');
            
            // --- AUTOMATIKUS GÖRGETÉS ---
            const container = btn.parentNode; // Ez a .level-control div
            
            // Kiszámoljuk a gomb középpontjának helyét a konténeren belül
            const scrollPos = btn.offsetTop - (container.offsetHeight / 2) + (btn.offsetHeight / 2);
            
            // Sima, animált görgetés a kiszámított pozícióba
            container.scrollTo({
                top: scrollPos,
                behavior: 'smooth'
            });
            
        } else {
            // Inaktív állapot
            btn.classList.remove('active');
        }
    });
}

/**
 * Végrehajtja a térkép szintjének (emeletének) megváltoztatását.
 * Frissíti a globális állapottároló változót, újrarendereli a térkép vizuális elemeit
 * az új szintnek megfelelően, és szinkronizálja a felhasználói felületet (UI).
 *
 * @param {string|number} level - A megjeleníteni kívánt szint azonosítója.
 */
function switchLevel(level) {
    // A globális változó frissítése, biztosítva a sztring típusú tárolást
    currentLevel = level.toString(); 
    if (_activeMultiBuildingRoute && _activeMultiBuildingRoute.isMultiBuilding) {
        if (!_activeMultiBuildingRoute.buildingLevels) _activeMultiBuildingRoute.buildingLevels = {};
        _activeMultiBuildingRoute.buildingLevels[String(currentBuildingKey || '').toUpperCase()] = currentLevel;
    }
    
    // 1. A térkép vizuális elemeinek újrarenderelése azonnal, animáció nélkül
    renderLevel(currentLevel, false);
    
    // 2. A szintválasztó gombok állapotának (aktív kijelölés) frissítése a felületen
    updateLevelUI();
    
    if (typeof updateCustomPinVisibility === 'function') {
        updateCustomPinVisibility();
    }
    
    // A szintváltás tényének és paramétereinek naplózása hibakeresési célból
}

// === KAMERAMOZGATÁS (ADAPTÍV ZOOM ÉS OFFSET) ===

// Debounce állapot a redundáns, egymás után közvetlenül lefutó repülések kiszűrésére
let _lastFlyToTime = 0;
let _lastFlyToCoords = null;

/**
 * Visszaadja az alsó információs panel (Bottom Sheet) célzott végleges magasságát.
 * Nem az éppen animálódó köztes magasságot (offsetHeight) nézi, hanem:
 * 1. Ha van közvetlenül átadott explicit célmagasság, azt használja.
 * 2. Ha a sheet.style.height attribútumban már be van állítva a végcél (pl. "280px"), azt veszi.
 * 3. Ha a sheet most nyílik meg, a tartalom alapján kalkulált getAutoHeight() értéket használja.
 *
 * @param {number} [explicitHeight] - Opcionális, előre ismert célmagasság pixelben.
 * @returns {number} A panel végleges magassága pixelben.
 */
function getSheetTargetHeight(explicitHeight) {
    if (typeof explicitHeight === 'number' && explicitHeight > 0) {
        return explicitHeight;
    }
    const sheet = document.getElementById('bottom-sheet');
    if (!sheet) return 160;

    // 1. Ha a style.height attribútumban már ott van a célmagasság (pl. "280px")
    if (sheet.style.height && sheet.style.height.endsWith('px')) {
        const val = parseFloat(sheet.style.height);
        if (!isNaN(val) && val > 50) return val;
    }

    // 2. Ha még nincs style.height vagy zárt a panel, a tartalom alapján számoljuk a célmagasságot
    if (typeof getAutoHeight === 'function') {
        const autoH = getAutoHeight();
        if (autoH > 50) return autoH;
    }

    if (typeof getPeekHeight === 'function') {
        return getPeekHeight();
    }

    return 240;
}

/**
 * A térkép kameráját a megadott térképelemre mozgatja adaptív zoom-méretezéssel.
 * @param {Object} feature - A cél térképi elem.
 */
function smartFlyTo(feature, explicitBottomHeight) {
    if (!feature || !feature.geometry) return;

    // 1. Koordináta meghatározás
    let lon, lat;
    if (feature.geometry.type === "Point") {
        lon = feature.geometry.coordinates[0];
        lat = feature.geometry.coordinates[1];
    } else {
        const c = turf.centroid(feature);
        lon = c.geometry.coordinates[0];
        lat = c.geometry.coordinates[1];
    }

    // 2. Időzített híváskorlátozás (debounce) azonos koordináták esetén
    const now = Date.now();
    if (_lastFlyToCoords && (now - _lastFlyToTime < 250)) {
        const dLon = Math.abs(_lastFlyToCoords[0] - lon);
        const dLat = Math.abs(_lastFlyToCoords[1] - lat);
        if (dLon < 0.00005 && dLat < 0.00005) {
            return;
        }
    }
    _lastFlyToTime = now;
    _lastFlyToCoords = [lon, lat];

    const isBuildingFeat = feature.properties && (feature.properties._isBuilding || feature.properties._isCampusOverview || feature.properties.room === 'building' || feature.properties.building || feature._isBuilding);
    if (isBuildingFeat) {
        _isCampusTransitionActive = true;
        _isBuildingSwitching = true;
    }

    // 3. Emeletváltás, ha a kiválasztott elem más szinten van (kivéve épületek)
    if (!isBuildingFeat) {
        const levels = getLevelsFromFeature(feature);
        if (levels.length > 0 && !levels.includes(currentLevel)) {
            switchLevel(levels[0]);
        }
    }

    // 4. Bounding box számítása
    let bounds;
    if (feature.geometry.type === "Point") {
        bounds = [[lon, lat], [lon, lat]];
    } else {
        const bbox = turf.bbox(feature);
        bounds = [[bbox[0], bbox[1]], [bbox[2], bbox[3]]];
    }

    // 5. UI Padding és kitakarások kiszámítása
    const isMobile = !isDesktopSidePanel();
    let topPad = 70;
    let bottomPad = 160;
    let leftPad = isMobile ? 25 : 45;
    let rightPad = isMobile ? 65 : 75; // .level-control védelem a jobb oldalon

    if (IS_EMBED_MODE) {
        topPad = 25;
        const embedBar = document.getElementById('embed-info-bar');
        bottomPad = (embedBar && embedBar.classList.contains('visible')) ? 90 : 35;
        leftPad = 25;
        rightPad = 65;
    } else if (isDesktopSidePanel()) {
        // --- DESKTOP: bal oldali panel kitakarás (#bottom-sheet vagy Theme Editor) ---
        topPad = 75;
        const sheetEl = document.getElementById('bottom-sheet');
        const panelOpen = sheetEl && sheetEl.classList.contains('open');
        const sheetW = panelOpen ? (sheetEl.getBoundingClientRect().width || 390) : 0;

        const settingsModal = document.getElementById('settings-modal');
        let editorW = 0;
        if (settingsModal && settingsModal.classList.contains('visible') && settingsModal.classList.contains('editor-mode')) {
            const card = settingsModal.querySelector('.settings-card');
            editorW = card ? (card.getBoundingClientRect().width || 390) : 390;
        }

        const panelW = Math.max(sheetW, editorW);
        leftPad = panelW > 0 ? (panelW + 40) : 45;
        bottomPad = 40;
        rightPad = 75;
    } else {
        // Felső sáv (#top-bar) kitakarása
        topPad = isMobile ? 120 : 75;

        // Alsó panel célmagasságának meghatározása (az animációtól FÜGGETLEN végleges érték!)
        const settingsModal = document.getElementById('settings-modal');
        let finalBottomHeight = 0;

        if (settingsModal && settingsModal.classList.contains('editor-mode')) {
            const card = settingsModal.querySelector('.settings-card');
            if (card) finalBottomHeight = card.getBoundingClientRect().height;
        } else {
            finalBottomHeight = getSheetTargetHeight(explicitBottomHeight);
        }

        // Kitakart terület maximális korlátja a képernyőmagasság 55%-ában
        const maxAllowedBottom = window.innerHeight * 0.55;
        finalBottomHeight = Math.min(Math.max(160, finalBottomHeight), maxAllowedBottom);
        bottomPad = finalBottomHeight + 20;
    }

    // Környezeti kontextus margó: hogy a terem körül a folyosó és ajtó is tisztán látsszon
    const contextMargin = isMobile ? 25 : 40;
    const computedPadding = {
        top: Math.round(topPad + contextMargin),
        bottom: Math.round(bottomPad + contextMargin),
        left: Math.round(leftPad + contextMargin),
        right: Math.round(rightPad + contextMargin)
    };

    // 6. Optimális Zoom határok
    let maxComfortZoom = 19.35;
    let minComfortZoom = 18.2;
    if (isBuildingFeat) {
        const bKey = (feature.properties && (feature.properties._buildingKey || feature.properties.code || feature.properties.ref || feature.properties.key || '')).toUpperCase();
        const bDef = BUILDINGS[bKey];
        maxComfortZoom = bDef && bDef.zoom ? (bDef.zoom - 0.7) : 18.5;
        minComfortZoom = 15.5;
    } else if (IS_EMBED_MODE) {
        maxComfortZoom = 18.5;
    }

    // 7. Kamera kiszámítása a MapLibre cameraForBounds funkciójával
    let camera = null;
    try {
        camera = map.cameraForBounds(bounds, {
            padding: computedPadding,
            maxZoom: maxComfortZoom
        });
    } catch (e) {
        console.warn("cameraForBounds error:", e);
    }

    const flyDuration = isBuildingFeat ? 950 : 750;

    if (camera && camera.center) {
        const finalZoom = Math.min(maxComfortZoom, Math.max(minComfortZoom, camera.zoom));
        map.flyTo({
            center: camera.center,
            zoom: finalZoom,
            duration: flyDuration,
            essential: true
        });
    } else {
        // Fallback: Ha a cameraForBounds nem tudná kiszámítani (pl. extrém kis ablakméret)
        map.flyTo({
            center: [lon, lat],
            zoom: maxComfortZoom,
            padding: { 
                top: topPad, 
                bottom: bottomPad, 
                left: leftPad, 
                right: rightPad 
            },
            duration: flyDuration,
            essential: true
        });
    }

    if (isBuildingFeat || _isCampusTransitionActive) {
        let transitionEnded = false;
        const onFlyEnd = () => {
            if (transitionEnded) return;
            transitionEnded = true;
            _isCampusTransitionActive = false;
            _isBuildingSwitching = false;
            updateDynamicVisibility();
        };
        map.once('moveend', onFlyEnd);
        setTimeout(onFlyEnd, flyDuration + 300);
    }

    drawSelectedHighlight(feature);
}

function zoomToFeature(feature, explicitHeight) {
    smartFlyTo(feature, explicitHeight);
}

// === ALSÓ INFORMÁCIÓS PANEL (BOTTOM SHEET) MOZGATÁSI LOGIKA ===

// DOM elemek referenciáinak inicializálása a panel manipulációjához
const sheet = document.getElementById('bottom-sheet');
const handle = document.getElementById('sheet-handle');
const content = document.getElementById('sheet-scroll-content');
const footer = document.querySelector('.sheet-footer');
const header = document.querySelector('.sheet-header');

// Állapotváltozók a húzási (drag) interakció és a fizikai szimuláció nyomon követéséhez
let _sheetState = 'peek';        // 'peek' | 'auto' | 'full' — aktuális snap pont állapot
let _isDraggingSheet = false;     // Logikai jelző a húzási folyamat állapotáról
let _potentialScrollDrag = false; // Full módban a scroll tetejéről indult-e lefelé húzás
let _dragStartY = 0;              // Az érintés/kattintás kezdeti Y koordinátája
let _dragStartHeight = 0;         // A panel magassága a húzás megkezdésekor
let _dragLastY = 0;               // Az előző mérési pont Y koordinátája
let _dragLastTime = 0;            // Az előző mérési pont időbélyege (performance.now())
let _dragVelocity = 0;            // Időalapú mozgási sebesség (px/ms)
let _didSheetDrag = false;        // Kattintás vs húzás megkülönböztetése
let _activeTouchId = null;        // Aktív érintés azonosítója (multi-touch védelem)

/**
 * Visszaadja egy DOM elem tényleges, látható magasságát (px).
 * Ha az elem nincs a DOM-ban, hidden, vagy display: none, pontosan 0-t ad vissza.
 * @param {HTMLElement|null} el
 * @returns {number}
 */
function getVisibleElHeight(el) {
    if (!el || el.hidden) return 0;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') return 0;
    return el.offsetHeight || 0;
}

/**
 * A #sheet-scroll-content-on kívül ténylegesen látható fix UI elemek összmagassága
 * (drag handle + nav-peek-bar + látható header + látható footer).
 * @returns {number}
 */
function getSheetChromeHeight() {
    const handleH = getVisibleElHeight(handle);
    const peekBarH = getVisibleElHeight(document.getElementById('nav-peek-bar'));
    const headerH = getVisibleElHeight(header);
    const footerH = getVisibleElHeight(footer);
    return handleH + peekBarH + headerH + footerH;
}

/**
 * Kiszámítja az alsó információs panel minimális (betekintő / peek) magasságát.
 * @returns {number} A számított betekintő magasság pixelben kifejezve.
 */
function getPeekHeight() {
    const handleH = getVisibleElHeight(handle) || 24;
    const peekBarH = getVisibleElHeight(document.getElementById('nav-peek-bar'));
    const headerH = getVisibleElHeight(header);
    const isNav = Boolean(header && header.classList.contains('nav-mode'));

    if (isNav) {
        if (headerH > 0) {
            return handleH + peekBarH + headerH + 10;
        }
        // body.nav-active esetén a .sheet-header.nav-mode rejtett (display: none),
        // ezért peek-ben a drag handle + a kiválasztott route-card fejléce látszódjon.
        const routeHeader = document.querySelector('#nav-itinerary .route-card.is-selected .route-card-header')
            || document.querySelector('#nav-itinerary .route-card-header');
        const routeHeaderH = getVisibleElHeight(routeHeader) || 64;
        return handleH + peekBarH + routeHeaderH + 8;
    }

    const footerH = getVisibleElHeight(footer);
    return handleH + peekBarH + (headerH || 60) + footerH + 10;
}

/**
 * Kiszámítja a belső görgethető tartalom valós, természetes magasságát.
 * Elkerüli a flex: 1 által mesterségesen kifeszített méretek (content.scrollHeight) téves mérését.
 * @returns {number} A belső elemek tényleges magassága pixelben.
 */
function getScrollContentHeight({ includeReport = false } = {}) {
    if (!content) return 0;
    const nearby = document.getElementById('nearby-menu-container');
    if (nearby && nearby.style.display !== 'none' && nearby.offsetHeight > 0) {
        return nearby.offsetHeight;
    }
    const itinerary = document.getElementById('nav-itinerary');
    if (itinerary && itinerary.style.display !== 'none' && itinerary.offsetHeight > 0) {
        return itinerary.offsetHeight;
    }

    let reportH = 0;
    if (includeReport) {
        const wipEl = document.getElementById('sheet-wip-notice');
        if (wipEl && wipEl.style.display !== 'none' && wipEl.offsetHeight > 0) {
            const wipMt = parseFloat(window.getComputedStyle(wipEl).marginTop) || 0;
            reportH += wipEl.offsetHeight + wipMt;
        }
        const reportEl = document.getElementById('sheet-report-container');
        if (reportEl && reportEl.style.display !== 'none' && reportEl.offsetHeight > 0) {
            const mt = parseFloat(window.getComputedStyle(reportEl).marginTop) || 0;
            reportH += reportEl.offsetHeight + mt;
        }
    }

    const dataContainer = document.getElementById('room-data-container');
    if (dataContainer && dataContainer.style.display !== 'none' && dataContainer.offsetHeight > 0) {
        return dataContainer.offsetHeight + reportH;
    }
    let sum = 0;
    for (const child of content.children) {
        if (child.id === 'sheet-report-container' || child.id === 'sheet-wip-notice' || child.classList.contains('sheet-bottom-spacer')) {
            continue;
        }
        if (child.style.display !== 'none') {
            sum += (child.offsetHeight || 0);
        }
    }
    return sum + reportH;
}

const SHEET_AUTO_MAX_RATIO = 0.48;

/**
 * Kiszámítja a panel természetes (teljes) magasságát a valóban látható fix elemek
 * és a belső tartalom pontos összege alapján.
 * @param {{includeReport?: boolean}} [options]
 * @returns {number} A teljes tartalomhoz szükséges magasság pixelben.
 */
function getNaturalSheetHeight({ includeReport = false } = {}) {
    const contentH = getScrollContentHeight({ includeReport });
    const chromeH = getSheetChromeHeight();
    if (contentH <= 0) return getPeekHeight();
    const isNav = Boolean(header && header.classList.contains('nav-mode'));
    const extraPad = isNav ? 4 : 10;
    return Math.ceil(chromeH + contentH + extraPad);
}

/**
 * Kiszámítja a panel automatikus (alapértelmezett) magasságát a belső tartalom alapján.
 * A függvény biztosítja, hogy a panel alapértelmezetten ne takarja ki a képernyő felét sem
 * (max. 48% viewport), így a térkép nagy része látható marad.
 *
 * @returns {number} Az ideális alapértelmezett magasság pixelben.
 */
function getAutoHeight() {
    const peekH = getPeekHeight();
    const naturalH = getNaturalSheetHeight({ includeReport: false });
    const autoCap = Math.round(window.innerHeight * SHEET_AUTO_MAX_RATIO);
    return Math.max(peekH, Math.min(naturalH, autoCap));
}

/**
 * Kiszámítja a panel tartalom-alapú maximális (full) magasságát.
 * Soha nem nyúlik a tartalom valós magassága fölé (nincs felesleges üres tér),
 * és legfeljebb a teljes viewport magasságig (100%) engedi felhúzni.
 * @returns {number} A maximális magasság pixelben.
 */
function getFullHeight() {
    const peekH = getPeekHeight();
    const naturalH = getNaturalSheetHeight({ includeReport: true });
    return Math.max(peekH, Math.min(naturalH, window.innerHeight));
}

/**
 * Visszaadja az elérhető snap pontok magasságait és dinamikus állapotjelzőit.
 * @returns {{peek: number, auto: number, full: number, natural: number, hasAuto: boolean, hasFull: boolean, needsScroll: boolean}}
 */
function _getSnapPoints() {
    const peek = getPeekHeight();
    const natural = getNaturalSheetHeight({ includeReport: true });
    const auto = getAutoHeight();
    const full = getFullHeight();
    return {
        peek,
        auto,
        full,
        natural,
        hasAuto: auto > peek + 10,
        hasFull: full > auto + 15,
        needsScroll: natural > window.innerHeight
    };
}

/**
 * Szinkronizálja a nyitott mobil bottom sheet magasságát az aktuális tartalommal
 * (pl. betöltődő képek, dinamikus tartalom vagy képernyőforgatás után).
 * @param {{animate?: boolean}} [options]
 */
function syncSheetHeight({ animate = true } = {}) {
    if (isDesktopSidePanel() || !sheet || !sheet.classList.contains('open') || _isDraggingSheet) return;

    const snaps = _getSnapPoints();
    let targetState = _sheetState;
    if (targetState === 'full' && !snaps.hasFull) {
        targetState = snaps.hasAuto ? 'auto' : 'peek';
    } else if (targetState === 'auto' && !snaps.hasAuto) {
        targetState = 'peek';
    }

    const targetH = snaps[targetState];
    sheet.style.transition = animate ? 'height 0.25s cubic-bezier(0.2, 0, 0, 1)' : 'none';
    sheet.style.height = `${targetH}px`;
    _sheetState = targetState;

    if (targetState === 'full' && snaps.needsScroll) {
        sheet.classList.add('sheet-full');
    } else {
        sheet.classList.remove('sheet-full');
    }
}

// Dinamikus tartalomváltozás (képek betöltése, Közelben menü, elforgatás) figyelése mobilon
(function initSheetAutoResize() {
    if (!sheet || !content) return;
    let resizeRaf = null;
    const scheduleSync = (animate = true) => {
        if (resizeRaf) cancelAnimationFrame(resizeRaf);
        resizeRaf = requestAnimationFrame(() => {
            resizeRaf = null;
            syncSheetHeight({ animate });
        });
    };

    if (typeof ResizeObserver !== 'undefined') {
        const ro = new ResizeObserver(() => scheduleSync(true));
        const observeChildren = () => {
            for (const child of content.children) {
                ro.observe(child);
            }
        };
        observeChildren();

        if (typeof MutationObserver !== 'undefined') {
            const mo = new MutationObserver(() => {
                observeChildren();
                scheduleSync(true);
            });
            mo.observe(content, { childList: true });
        }
    }

    let winResizeTimer = null;
    window.addEventListener('resize', () => {
        if (winResizeTimer) clearTimeout(winResizeTimer);
        winResizeTimer = setTimeout(() => scheduleSync(false), 80);
    });
})();

/**
 * Összecsukja az információs panelt a minimális (peek) állapotába.
 * CSS átmenetet (transition) alkalmaz a finom animációhoz, és visszaállítja
 * a belső görgetési pozíciót az alaphelyzetbe, hogy a következő megnyitáskor 
 * a tartalom ismét a tetejétől legyen olvasható.
 */
function expandToNavHeight() {
    if (isDesktopSidePanel()) {
        sheet.style.height = '';
        sheet.classList.add('open');
        const scrollContent = document.getElementById('sheet-scroll-content');
        if (scrollContent) scrollContent.scrollTop = 0;
        return;
    }

    const snaps = _getSnapPoints();
    const targetState = snaps.hasAuto ? 'auto' : 'peek';
    const targetH = snaps[targetState];

    sheet.style.transition = 'height 0.3s cubic-bezier(0.2, 0.8, 0.2, 1)';
    sheet.style.height = `${targetH}px`;
    sheet.classList.remove('sheet-full');
    _sheetState = targetState;

    const scrollContent = document.getElementById('sheet-scroll-content');
    if (scrollContent) scrollContent.scrollTop = 0;
}

function collapseToPeek() {
    if (isDesktopSidePanel()) {
        sheet.style.height = '';
        sheet.classList.add('open');
        const scrollContent = document.getElementById('sheet-scroll-content');
        if (scrollContent) scrollContent.scrollTop = 0;
        return;
    }

    const peekH = getPeekHeight();
    
    // A panel magasságának és az animációs átmenet paramétereinek beállítása
    sheet.style.height = `${peekH}px`;
    sheet.style.transition = 'height 0.3s ease-out';
    
    // A nyitott állapotot jelző CSS osztály fenntartása (mivel a peek is egy látható, interaktív állapot)
    sheet.classList.add('open');
    sheet.classList.remove('sheet-full');
    _sheetState = 'peek';
    
    // A belső görgetősáv (scroll) pozíciójának nullázása a tiszta állapot eléréséhez
    content.scrollTop = 0;
}

// === ESEMÉNYKEZELŐK (EVENT LISTENERS) ===

/**
 * Beállítja a panelt egy adott snap pontra, animációval.
 * @param {'peek'|'auto'|'full'} target - A cél snap pont neve.
 */
function _snapSheetTo(target) {
    const snaps = _getSnapPoints();
    let resolvedTarget = target;
    if (resolvedTarget === 'full' && !snaps.hasFull) {
        resolvedTarget = snaps.hasAuto ? 'auto' : 'peek';
    } else if (resolvedTarget === 'auto' && !snaps.hasAuto) {
        resolvedTarget = 'peek';
    }

    const targetH = snaps[resolvedTarget];
    
    // Ruganyos (spring) animációs görbe alkalmazása a természetesebb fizikai hatásért
    sheet.style.transition = 'height 0.3s cubic-bezier(0.175, 0.885, 0.32, 1.275)';
    sheet.style.height = `${targetH}px`;
    
    // Állapot frissítés
    _sheetState = resolvedTarget;
    
    if (resolvedTarget === 'full' && snaps.needsScroll) {
        sheet.classList.add('sheet-full');
    } else {
        sheet.classList.remove('sheet-full');
    }
    
    if (resolvedTarget === 'peek') {
        content.scrollTop = 0;
    }
}

/**
 * Események: A panel húzásának megkezdése.
 * A teljes sheet felületéről indítható, nem csak a handle-ből.
 * @param {number} clientY - Az érintés/kattintás Y koordinátája.
 * @param {'handle'|'content'} source - Honnan indult a gesztus.
 */
function _onSheetDragStart(clientY, source) {
    if (isDesktopSidePanel()) return;
    
    _dragStartY = clientY;
    _dragLastY = clientY;
    _dragLastTime = performance.now();
    _dragVelocity = 0;
    _didSheetDrag = false;
    _dragStartHeight = sheet.getBoundingClientRect().height;
    
    if (_sheetState === 'full') {
        if (source === 'handle') {
            // Full módban a fejléc/handle érintése azonnal sheet draget indít
            _isDraggingSheet = true;
            _potentialScrollDrag = false;
            sheet.style.transition = 'none';
        } else {
            // Tartalom érintése full módban:
            if (content.scrollTop <= 0) {
                // A tartalom legtetején vagyunk: potenciális visszahúzás
                _potentialScrollDrag = true;
                _isDraggingSheet = false;
            } else {
                // A tartalom le van görgetve: hagyjuk a belső scrollt
                _potentialScrollDrag = false;
                _isDraggingSheet = false;
            }
        }
    } else {
        // Peek vagy Auto módban a sheet BÁRMELY pontjának érintése sheet draget indít
        _isDraggingSheet = true;
        _potentialScrollDrag = false;
        sheet.style.transition = 'none';
    }
}

let _sheetRafId = null;
let _pendingSheetHeight = null;

/**
 * Események: A panel húzása közben (touchmove / mousemove).
 * Kezeli a scroll↔drag koordinációt.
 * @param {number} clientY - Az érintés/kattintás aktuális Y koordinátája.
 * @param {Event} event - Az eredeti touch/mouse event a preventDefault() híváshoz.
 */
function _onSheetDragMove(clientY, event) {
    const deltaY = _dragStartY - clientY; // >0: felfelé húzás, <0: lefelé húzás
    
    // Disambiguálás full-screen módban a scroll tetején:
    if (_potentialScrollDrag) {
        if (deltaY < -6 && content.scrollTop <= 0) {
            // Lefelé húzás a tartalom tetejéről -> sheet drag aktiválása!
            _potentialScrollDrag = false;
            _isDraggingSheet = true;
            _dragStartHeight = sheet.getBoundingClientRect().height;
            _dragStartY = clientY;
            _dragLastY = clientY;
            _dragLastTime = performance.now();
            sheet.style.transition = 'none';
        } else if (deltaY > 6) {
            // Felfelé húzás -> a user lejjebb akar görgetni a tartalomban!
            _potentialScrollDrag = false;
            _isDraggingSheet = false;
            return;
        } else {
            return;
        }
    }
    
    if (!_isDraggingSheet) return;
    
    if (Math.abs(deltaY) > 5) {
        _didSheetDrag = true;
    }
    
    // Időalapú velocity számítás (px/ms)
    const now = performance.now();
    const dt = now - _dragLastTime;
    if (dt > 0) {
        _dragVelocity = (clientY - _dragLastY) / dt;
    }
    _dragLastY = clientY;
    _dragLastTime = now;
    
    // Húzás közben tiltjuk a natív böngésző scrollt
    if (event && event.cancelable) {
        event.preventDefault();
    }
    
    const snaps = _getSnapPoints();
    const newHeight = _dragStartHeight + deltaY;
    
    // Húzási határok: alulról peek * 0.75, felülről a képernyő teteje
    if (newHeight >= snaps.peek * 0.75 && newHeight <= snaps.full) {
        _pendingSheetHeight = newHeight;
        if (!_sheetRafId) {
            _sheetRafId = requestAnimationFrame(() => {
                if (_pendingSheetHeight !== null) {
                    sheet.style.height = `${_pendingSheetHeight}px`;
                }
                _sheetRafId = null;
            });
        }
    }
}

/**
 * Események: A húzás befejeződése (touchend / mouseup).
 * Snap logika: a panel a legközelebbi snap pontra ugrik, velocity és zónák alapján.
 */
function _onSheetDragEnd() {
    if (_sheetRafId) {
        cancelAnimationFrame(_sheetRafId);
        _sheetRafId = null;
    }
    _pendingSheetHeight = null;
    _potentialScrollDrag = false;
    
    if (!_isDraggingSheet) return;
    _isDraggingSheet = false;
    
    const currentHeight = sheet.getBoundingClientRect().height;
    const snaps = _getSnapPoints();
    
    let target = 'peek';
    
    if (!snaps.hasAuto && !snaps.hasFull) {
        // Csak 1 snap pont létezik (peek)
        target = 'peek';
    } else if (!snaps.hasFull) {
        // 2 snap pont létezik: peek ↔ auto
        if (_dragVelocity > 0.35) {
            target = 'peek';
        } else if (_dragVelocity < -0.35) {
            target = 'auto';
        } else {
            const midPeekAuto = (snaps.peek + snaps.auto) / 2;
            target = (currentHeight < midPeekAuto) ? 'peek' : 'auto';
        }
    } else {
        // 3 snap pont létezik: peek ↔ auto ↔ full
        // 1. Határozott lendület (Flick) esetén sebesség alapú döntés
        if (_dragVelocity > 0.35) {
            // Lefelé flick
            if (currentHeight > snaps.auto + 30) {
                target = (_dragVelocity > 0.9) ? 'peek' : 'auto';
            } else {
                target = 'peek';
            }
        } else if (_dragVelocity < -0.35) {
            // Felfelé flick
            if (currentHeight < snaps.auto - 20) {
                target = 'auto';
            } else {
                target = 'full';
            }
        } else {
            // 2. Távolság / Pozíció alapú felezőpontos snap zónák:
            const midPeekAuto = (snaps.peek + snaps.auto) / 2;
            const midAutoFull = (snaps.auto + snaps.full) / 2;
            
            if (currentHeight < midPeekAuto) {
                target = 'peek';
            } else if (currentHeight < midAutoFull) {
                target = 'auto';
            } else {
                target = 'full';
            }
        }
    }
    
    _snapSheetTo(target);
}

// --- ESEMÉNYFIGYELŐK REGISZTRÁLÁSA ---

// Érintés indítása a sheet teljes felületén
sheet.addEventListener('touchstart', (e) => {
    if (isDesktopSidePanel()) return;
    
    // Ne zavarjuk a gombokat, linkeket, űrlapmezőket, galériaképeket
    const tag = e.target.tagName;
    if (tag === 'BUTTON' || tag === 'A' || tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
    if (e.target.closest('button') || e.target.closest('a') || e.target.closest('.gallery-img')) return;
    
    const touch = e.changedTouches[0];
    _activeTouchId = touch.identifier;
    
    const source = (e.target.closest('#sheet-handle') || e.target.closest('.sheet-header')) ? 'handle' : 'content';
    _onSheetDragStart(touch.clientY, source);
}, { passive: true });

// Érintés mozgatása és befejezése a WINDOW objektumon (így ujjcsúszáskor sem vész el az esemény!)
window.addEventListener('touchmove', (e) => {
    if (!_isDraggingSheet && !_potentialScrollDrag) return;
    
    let touch = null;
    for (let i = 0; i < e.touches.length; i++) {
        if (e.touches[i].identifier === _activeTouchId) {
            touch = e.touches[i];
            break;
        }
    }
    if (!touch) touch = e.touches[0];
    if (!touch) return;
    
    _onSheetDragMove(touch.clientY, e);
}, { passive: false });

window.addEventListener('touchend', () => {
    if (_isDraggingSheet || _potentialScrollDrag) {
        _onSheetDragEnd();
    }
});

window.addEventListener('touchcancel', () => {
    if (_isDraggingSheet || _potentialScrollDrag) {
        _onSheetDragEnd();
    }
});

// Egér események (asztali / laptop touchpad teszteléshez)
sheet.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    if (isDesktopSidePanel()) return;
    
    const tag = e.target.tagName;
    if (tag === 'BUTTON' || tag === 'A' || tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
    if (e.target.closest('button') || e.target.closest('a') || e.target.closest('.gallery-img')) return;
    
    e.preventDefault();
    const source = (e.target.closest('#sheet-handle') || e.target.closest('.sheet-header')) ? 'handle' : 'content';
    _onSheetDragStart(e.clientY, source);
});

window.addEventListener('mousemove', (e) => {
    if (!_isDraggingSheet && !_potentialScrollDrag) return;
    _onSheetDragMove(e.clientY, e);
});

window.addEventListener('mouseup', () => {
    if (_isDraggingSheet || _potentialScrollDrag) {
        _onSheetDragEnd();
    }
});

window.addEventListener('blur', () => {
    if (_isDraggingSheet || _potentialScrollDrag) {
        _onSheetDragEnd();
    }
});

/**
 * Eseménykezelő a húzófogantyúra (handle) történő normál kattintásra.
 * 3 állapot közti váltás: Peek → Auto → Full → Peek
 */
handle.addEventListener('click', () => {
    if (isDesktopSidePanel()) return;
    if (_didSheetDrag) {
        _didSheetDrag = false;
        return;
    }
    
    // Egyenletes (ease-out) animáció alkalmazása a kattintásos állapotváltásnál
    sheet.style.transition = 'height 0.3s ease-out';

    if (_sheetState === 'peek') {
        _snapSheetTo('auto');
    } else if (_sheetState === 'auto') {
        _snapSheetTo('full');
    } else {
        _snapSheetTo('peek');
    }
});


/**
 * Globális eseménykezelők a felületen kívüli (focus lost / backdrop) kattintások detektálására.
 */
let _modalMouseDownTarget = null;
document.addEventListener('mousedown', (e) => {
    _modalMouseDownTarget = e.target;
});

document.addEventListener('click', (e) => {
    // 1. Keresőmezőn kívüli kattintás -> találati lista elrejtése
    const searchWrapper = document.getElementById('search-wrapper');
    const resultsDiv = document.getElementById('search-results');
    
    if (searchWrapper && resultsDiv && !searchWrapper.contains(e.target) && resultsDiv.style.display !== 'none') {
        resultsDiv.style.display = 'none';
    }

    // 2. Beállítások kártyán kívüli (backdrop) kattintás -> modal bezárása (desktop és mobil)
    const settingsModal = document.getElementById('settings-modal');
    if (settingsModal && settingsModal.classList.contains('visible') && !settingsModal.classList.contains('editor-mode')) {
        if (e.target === settingsModal && _modalMouseDownTarget === settingsModal) {
            toggleSettings();
        }
    }

    // 3. Impresszum kártyán kívüli (backdrop) kattintás -> modal bezárása
    const impressumModal = document.getElementById('impressum-modal');
    if (impressumModal && impressumModal.classList.contains('visible')) {
        if (e.target === impressumModal && _modalMouseDownTarget === impressumModal) {
            toggleImpressum();
        }
    }
});

// Hardveres vissza gomb (popstate) kezelése nav módban (#6)
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('popstate', () => {
        if (typeof NavPanel !== 'undefined' && NavPanel.isActive()) {
            const handled = NavPanel.handleBack();
            if (handled && NavPanel.isActive() && window.history && typeof window.history.pushState === 'function') {
                try {
                    window.history.pushState({ bmeNav: true }, '');
                } catch (e) {}
            }
        }
    });
}

// Escape billentyű leütésére a nyitott modális ablakok és értesítő sáv bezárása
document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
        if (typeof NavPanel !== 'undefined' && NavPanel.isActive() && NavPanel.handleBack()) {
            e.preventDefault();
            return;
        }
        const pill = document.getElementById('announcement-pill');
        if (pill && pill.classList.contains('visible') && typeof dismissAnnouncementPill === 'function') {
            dismissAnnouncementPill();
            return;
        }
        const viewNews = document.getElementById('settings-view-news');
        if (viewNews && viewNews.style.display !== 'none' && typeof closeNewsArchive === 'function') {
            closeNewsArchive();
            return;
        }
        const sm = document.getElementById('settings-modal');
        if (sm && sm.classList.contains('visible') && !sm.classList.contains('editor-mode')) {
            toggleSettings();
            return;
        }
        const im = document.getElementById('impressum-modal');
        if (im && im.classList.contains('visible')) {
            toggleImpressum();
            return;
        }
    }
});


// === MEGOSZTÁS ÉS MÉLYHIVATKOZÁS (DEEP LINK) LOGIKA ===

/**
 * Kinyeri a legmegbízhatóbb egyedi azonosítót egy térképelemből (GeoJSON feature)
 * a megosztási hivatkozások és állapotmentés számára. 
 * 
 * Azonosítási prioritás:
 * 1. OpenStreetMap perzisztens azonosító (feature._originalId vagy properties.osm_id, pl. way/1529355178).
 *    A MapLibre által felülírt numerikus feature.id (index) kifejezetten kizárásra kerül.
 *    Nevesített / ref-fel rendelkező termeknél a payload tartalmazza a kánonikus szobakódot is (ref: 'KF51').
 * 2. Kánonikus referencia kód vagy Név (ha az OSM ID valamiért hiányozna).
 * 3. Geometriai középpont (Centroid tartalék).
 *
 * @param {Object} feature - A feldolgozandó GeoJSON térképelem.
 * @returns {Object|null} Az azonosítót ({type, val, ref, lvl}) tartalmazó objektum, 
 * vagy null, ha a bemenet érvénytelen.
 */
function getFeatureId(feature) {
    if (!feature) return null;
    
    const p = feature.properties || {};
    const lvl = getLevelsFromFeature(feature)[0] || "0";

    // 0.0. Kijelölt pont kezelése (Custom pin)
    const isCustomPin = Boolean(feature._isCustomPin || p._isCustomPin);
    if (isCustomPin) {
        return {
            type: 'coord',
            isCustomPin: true,
            lat: p._lat !== undefined ? Number(Number(p._lat).toFixed(6)) : (feature.geometry && Number(Number(feature.geometry.coordinates[1]).toFixed(6))),
            lon: p._lng !== undefined ? Number(Number(p._lng).toFixed(6)) : (feature.geometry && Number(Number(feature.geometry.coordinates[0]).toFixed(6))),
            lvl: p.level || currentLevel,
            near: p._nearRoom || undefined
        };
    }

    // 0. Épület elem kezelése (Campus overview)
    const isBuilding = p._isBuilding || p._isCampusOverview || p.room === 'building' || p.building || feature._isBuilding;
    if (isBuilding) {
        const bKey = (p._buildingKey || p.code || p.ref || p.key || (typeof feature.id === 'string' && feature.id.replace(/^campus_/, '')) || '').toUpperCase();
        return { type: 'building', val: bKey, id: feature.id || `campus_${bKey}` };
    }

    // Kánonikus szobakód (pl. "KF51", "KMF4", "IE224") meghatározása, ha van ref
    let canonRef = null;
    if (p.ref) {
        canonRef = (typeof getCanonicalRoomCode === 'function') 
            ? (getCanonicalRoomCode(p, currentBuildingKey) || String(p.ref).trim())
            : String(p.ref).trim();
    }

    // 1. PRIORITÁS: Stabil, perzisztens OpenStreetMap azonosító (way/..., node/..., relation/...)
    // FONTOS: Kizárjuk a MapLibre futásidejű numerikus indexét (feature.id = 482)!
    const origId = feature._originalId 
        || (p && (p.osm_id || p.id))
        || (typeof feature.id === 'string' && !/^\d+$/.test(feature.id) ? feature.id : null);

    if (origId) {
        const payload = { type: 'id', val: origId, lvl: lvl };
        if (canonRef) {
            payload.ref = canonRef; // Másodlagos biztonsági tartalék nevesített termeknél
        }
        return payload;
    }

    // 2. TARTALÉK: Kánonikus referencia vagy név (ha nincs OSM ID)
    if (canonRef) {
        return { type: 'ref', val: canonRef, lvl: lvl };
    }
    if (p.name) {
        return { type: 'name', val: String(p.name).trim(), lvl: lvl };
    }
    
    // 3. VÉGSŐ TARTALÉK: Földrajzi koordináta (Centroid)
    if (typeof turf !== 'undefined' && turf.centroid) {
        try {
            const c = turf.centroid(feature);
            if (c && c.geometry && c.geometry.coordinates) {
                return { 
                    type: 'coord', 
                    lat: Number(c.geometry.coordinates[1].toFixed(6)), 
                    lon: Number(c.geometry.coordinates[0].toFixed(6)),
                    lvl: lvl
                };
            }
        } catch (err) {
            console.warn("Centroid calculation error:", err);
        }
    }

    return null;
}

/**
 * Megjelenít egy rövid ideig tartó, vizuális értesítést (toast notification) a képernyőn.
 *
 * @param {string} message - A megjelenítendő tájékoztató szöveg.
 */
function showToast(message) {
    const t = document.getElementById('toast-notification');
    if (!t) return;

    // Toast elem áthelyezése a body-ba a helyes pozicionáláshoz
    // hogy zárt sheet esetén is mindig a képernyőn (látható) maradjon!
    if (t.parentNode && t.parentNode.id === 'bottom-sheet') {
        document.body.appendChild(t);
    }
    
    // Szöveges tartalom dinamikus frissítése, amennyiben paraméterként megadásra került
    if (message) {
        t.innerText = message; 
    }
    
    // A láthatóságot vezérlő CSS osztály hozzáadása
    t.classList.add('visible');
    
    // Korábbi időzítő törlése új értesítéskor
    if (window.toastTimeout) {
        clearTimeout(window.toastTimeout);
    }
    
    // Értesítés elrejtése 3 másodperc után
    window.toastTimeout = setTimeout(() => {
        t.classList.remove('visible');
    }, 3000);
}

/**
 * Generál egy egyedi URL-t (mélyhivatkozást) az alkalmazás aktuális állapotáról, 
 * majd automatikusan a felhasználó vágólapjára másolja azt.
 * Képes teljes útvonalak (navigáció) vagy egyedi kiválasztott helyszínek megosztására.
 */
function buildFeatureShareUrl(feature) {
    if (!feature) return window.location.href;
    let payload = { b: currentBuildingKey };
    const p = feature.properties || {};
    const isCustomPin = Boolean(feature._isCustomPin || p._isCustomPin);
    const isCampusPoi = Boolean(p.isCampusPoi || feature.isCampusPoi);
    const isBuilding = p._isBuilding || p._isCampusOverview || p.room === 'building' || p.building || feature._isBuilding;

    if (isCampusPoi) {
        payload = {
            mode: 'campus_poi',
            id: feature.id || p.id,
            poiType: p.poiType,
            name: p.name
        };
    } else if (isCustomPin) {
        payload = {
            b: currentBuildingKey,
            mode: 'coord',
            lvl: p.level || currentLevel,
            lat: p._lat !== undefined ? p._lat : (feature.geometry && feature.geometry.coordinates[1]),
            lon: p._lng !== undefined ? p._lng : (feature.geometry && feature.geometry.coordinates[0]),
            near: p._nearRoom || undefined
        };
    } else if (isBuilding) {
        const bKey = (p._buildingKey || p.code || p.ref || p.key || (typeof feature.id === 'string' && feature.id.replace(/^campus_/, '')) || '').toUpperCase();
        payload = {
            b: bKey,
            mode: 'building',
            id: feature.id || `campus_${bKey}`,
            key: bKey
        };
    } else {
        payload.mode = 'loc';
        payload.t = getFeatureId(feature);
    }

    const jsonStr = JSON.stringify(payload);
    const encoded = btoa(encodeURIComponent(jsonStr).replace(/%([0-9A-F]{2})/g,
        function toSolidBytes(match, p1) { return String.fromCharCode('0x' + p1); }));
    const url = new URL(window.location.href);
    url.searchParams.set('share', encoded);
    return url.toString();
}

function shareCurrentState() {
    let urlString = '';

    if (activeRouteData) {
        // --- ÚTVONAL MEGOSZTÁSI MÓD ---
        const payload = {
            b: currentBuildingKey,
            mode: 'route',
            s: getFeatureId(activeRouteData.start),
            e: getFeatureId(activeRouteData.end)
        };
        if (activeRouteData.isMultiBuilding) {
            payload.mb = 1;
            payload.sb = activeRouteData.sourceBuilding || currentBuildingKey;
            payload.tb = activeRouteData.targetBuilding || currentBuildingKey;
        }
        const jsonStr = JSON.stringify(payload);
        const encoded = btoa(encodeURIComponent(jsonStr).replace(/%([0-9A-F]{2})/g,
            function toSolidBytes(match, p1) { return String.fromCharCode('0x' + p1); }));
        const url = new URL(window.location.href);
        url.searchParams.set('share', encoded);
        urlString = url.toString();
    } else if (selectedFeature) {
        urlString = buildFeatureShareUrl(selectedFeature);
    } else {
        // Megszakítás: nincs megosztható állapot
        return; 
    }

    // --- VÁGÓLAPRA MÁSOLÁS ---
    // Kísérlet a generált URL vágólapra helyezésére a Clipboard API használatával
    navigator.clipboard.writeText(urlString).then(() => {
        // Sikeres másolás esetén értesítés megjelenítése
        showToast(typeof t === 'function' ? t('toasts.link_copied') : "Link másolva!");
    }).catch(err => {
        // Hibakezelés: ha a böngésző biztonsági okokból blokkolja a vágólap hozzáférést,
        // egy manuális prompt ablakot biztosítunk a másoláshoz
        console.error('Copy failed', err);
        prompt(typeof t === 'function' ? t('alerts.copy_link_prompt') : "Másold ki a linket:", url.toString());
    });
}

/**
 * Generál egy HTML iframe beágyazási kódot az aktuális helyszínhez vagy navigációs útvonalhoz,
 * majd a vágólapra másolja azt.
 */
function copyEmbedCode() {
    const origin = (window.location.origin && window.location.origin.startsWith('http')) 
        ? window.location.origin 
        : 'https://bmemap.hu';
    let embedUrl = `${origin}/embed`;
    const params = new URLSearchParams();
    params.set('mode', 'embed');
    params.set('b', currentBuildingKey);

    if (activeRouteData && activeRouteData.end) {
        const p = activeRouteData.end.properties || {};
        const canonRef = (typeof getCanonicalRoomCode === 'function') ? getCanonicalRoomCode(p, currentBuildingKey) : null;
        const refOrName = canonRef || p.ref || p.name;
        const origId = activeRouteData.end._originalId || (p && (p.osm_id || p.id));
        if (refOrName) {
            params.set('room', refOrName);
        } else if (origId) {
            params.set('id', origId);
        }
        params.set('nav', 'true');
    } else if (selectedFeature) {
        const p = selectedFeature.properties || {};
        const isBuilding = p._isBuilding || p._isCampusOverview || p.room === 'building' || p.building || selectedFeature._isBuilding;
        if (isBuilding) {
            const bKey = (p._buildingKey || p.code || p.ref || p.key || '').toUpperCase();
            if (bKey) params.set('b', bKey);
        } else {
            const canonRef = (typeof getCanonicalRoomCode === 'function') ? getCanonicalRoomCode(p, currentBuildingKey) : null;
            const refOrName = canonRef || p.ref || p.name;
            const origId = selectedFeature._originalId || (p && (p.osm_id || p.id));
            if (refOrName) {
                params.set('room', refOrName);
            } else if (origId) {
                params.set('id', origId);
            }
        }
    }

    const currentLang = APP_SETTINGS.language || 'hu';
    if (currentLang !== 'hu') {
        params.set('lang', currentLang);
    }

    const finalUrl = `${embedUrl}?${params.toString()}`;
    const iframeSnippet = `<iframe src="${finalUrl}" width="100%" height="420" style="border:0; border-radius:16px;" loading="lazy" allow="geolocation" title="BME Térkép"></iframe>`;

    navigator.clipboard.writeText(iframeSnippet).then(() => {
        showToast(typeof t === 'function' ? (t('toasts.embed_copied') || "Iframe beágyazási kód másolva!") : "Iframe beágyazási kód másolva!");
    }).catch(err => {
        console.error('Embed copy failed', err);
        prompt(typeof t === 'function' ? t('alerts.copy_embed_prompt', 'Másold ki az iframe kódot:') : "Másold ki az iframe kódot:", iframeSnippet);
    });
}

// === 3. URL FELDOLGOZÁS ÉS ÁLLAPOTVISSZAÁLLÍTÁS (DEEP LINKING) ===

/**
 * Feldolgozza a böngésző URL-jében található lekérdezési paramétereket (query parameters),
 * specifikusan a megosztási (share) kódot keresve. Ha talál ilyet, dekódolja az adatokat,
 * és automatikusan visszaállítja az alkalmazás állapotát (egy adott helyszín megjelenítése 
 * vagy egy útvonaltervezés elindítása).
 */
async function processUrlParams() {
    const params = new URLSearchParams(window.location.search);
    const shareCode = params.get('share');
    
    // Ha nincs megosztási kód az URL-ben, a függvény esemény nélkül kilép
    if (!shareCode) return;

    try {
        // --- ADATDEKÓDOLÁS ---
        // A kódolási folyamat visszafordítása: Base64 -> UTF-8 kompatibilis string -> JSON objektum
        const jsonStr = decodeURIComponent(atob(shareCode).split('').map(function(c) {
            return '%' + ('00' + c.charCodeAt(0).toString(16)).slice(-2);
        }).join(''));
        
        const data = JSON.parse(jsonStr);

        // Megjegyzés: Az esetleges épületváltás logikáját (ha a link más épületre mutat, 
        // mint az alapértelmezett) az inicializációs fázisban, a térképadatok (loadOsmData) 
        // betöltése előtt kell kezelni a redundáns hálózati kérések elkerülése végett.
        // Itt már feltételezzük, hogy a megfelelő épület adatai be vannak töltve az OSM-ből.
        
        /**
         * Belső segédfüggvény a megosztott adatokban szereplő térképelem (feature) 
         * azonosítására a memóriában lévő GeoJSON adathalmazból.
         * @param {Object} desc - A térképelem leíró objektuma (type, val, ref, lvl, lat, lon).
         * @returns {Object|null} A megtalált GeoJSON elem, vagy null, ha nincs találat.
         */
        const findFeat = (desc) => {
            if (!desc || !geoJsonData || !geoJsonData.features) return null;
            
            // A) ID ALAPÚ KERESÉS (Legmagasabb prioritás)
            // Egyezés vizsgálata a perzisztens OSM azonosító (way/..., node/..., relation/...) alapján
            if (desc.type === 'id') {
                const targetId = desc.val;

                // 1. Pontos OSM ID keresése (_originalId, properties.osm_id, properties.id)
                let matched = geoJsonData.features.find(f => {
                    const origId = f._originalId || (f.properties && (f.properties.osm_id || f.properties.id));
                    return origId === targetId || String(origId) === String(targetId);
                });

                if (matched) return matched;

                // 2. Ha nem található OSM ID szerint, de a leíróban szerepel kánonikus szobakód (desc.ref tartalék háló):
                if (desc.ref) {
                    const cleanRef = normalizeRoomId(desc.ref);
                    const refMatch = geoJsonData.features.find(f => {
                        const p = f.properties || {};
                        if (!p.ref) return false;
                        if (desc.lvl && !getLevelsFromFeature(f).includes(desc.lvl)) return false;
                        const fCanon = (typeof getCanonicalRoomCode === 'function') 
                            ? normalizeRoomId(getCanonicalRoomCode(p, currentBuildingKey)) 
                            : normalizeRoomId(p.ref);
                        return fCanon === cleanRef || normalizeRoomId(p.ref) === cleanRef;
                    });
                    if (refMatch) return refMatch;
                }

                // 3. Visszafelé kompatibilitás korábbi, numerikus indexet tartalmazó régi linkekhez:
                if (!isNaN(targetId) && targetId !== '' && targetId !== null) {
                    const numId = parseInt(targetId, 10);
                    // Először megpróbáljuk szintazonossággal
                    const legacyMatch = geoJsonData.features.find(f => 
                        (f.id === numId || String(f.id) === String(targetId)) &&
                        (!desc.lvl || getLevelsFromFeature(f).includes(desc.lvl))
                    );
                    if (legacyMatch) return legacyMatch;
                    // Ha szintazonossággal nem volt, index alapján
                    if (geoJsonData.features[numId]) return geoJsonData.features[numId];
                }

                return null;
            }

            // B) KOORDINÁTA ALAPÚ KERESÉS
            if (desc.type === 'coord' && desc.lat && desc.lon) {
                const lat = parseFloat(desc.lat);
                const lon = parseFloat(desc.lon);
                if (!isNaN(lat) && !isNaN(lon)) {
                    if (desc.isCustomPin || desc.near) {
                        return (typeof createCustomPinFeature === 'function') 
                            ? createCustomPinFeature(lon, lat, currentBuildingKey, desc.lvl !== undefined && desc.lvl !== null ? desc.lvl : currentLevel, desc.near ? { type: 'near', name: desc.near } : null)
                            : null;
                    }
                    if (typeof turf !== 'undefined') {
                        try {
                            const pt = turf.point([lon, lat]);
                            const floorFeatures = desc.lvl 
                                ? geoJsonData.features.filter(f => getLevelsFromFeature(f).includes(desc.lvl))
                                : geoJsonData.features;
                            const pool = floorFeatures.length > 0 ? floorFeatures : geoJsonData.features;

                            // Kiszűrjük a szintkontúrokat (indoor: 'level', 'wall' és a tiszta épületkörvonalakat)
                            const roomCandidates = pool.filter(f => {
                                const p = f.properties || {};
                                if (p.indoor === 'level' || p.indoor === 'wall') return false;
                                if (p.building && !p.indoor && !p.room) return false;
                                return true;
                            });

                            // 1. Poligonba esés vizsgálata (Polygon / MultiPolygon)
                            for (const f of roomCandidates) {
                                if (f.geometry && (f.geometry.type === 'Polygon' || f.geometry.type === 'MultiPolygon')) {
                                    if (turf.booleanPointInPolygon && turf.booleanPointInPolygon(pt, f)) {
                                        return f;
                                    }
                                }
                            }

                            // 2. Legközelebbi elem centroidja légvonalban
                            let closestFeat = null;
                            let minDist = Infinity;
                            for (const f of roomCandidates) {
                                if (f.geometry && turf.centroid) {
                                    const c = turf.centroid(f);
                                    const d = turf.distance(pt, c);
                                    if (d < minDist) {
                                        minDist = d;
                                        closestFeat = f;
                                    }
                                }
                            }
                            if (closestFeat && minDist < 0.05) { // 50 méteren belül
                                return closestFeat;
                            }
                        } catch(err) {
                            console.warn("Coordinate lookup error in findFeat:", err);
                        }
                    }
                    return (typeof createCustomPinFeature === 'function') 
                        ? createCustomPinFeature(lon, lat, currentBuildingKey, desc.lvl !== undefined && desc.lvl !== null ? desc.lvl : currentLevel, desc.near ? { type: 'near', name: desc.near } : null)
                        : null;
                }
                return null; 
            }
            
            // C) NÉV VAGY REFERENCIA ALAPÚ KERESÉS (Legacy desc.type === 'ref' / 'name' vagy tartalék)
            if (desc.val) {
                const cleanQuery = normalizeRoomId(desc.val);

                // 1. Pontos kánonikus kód vagy ref egyezés
                const exactRef = geoJsonData.features.find(f => {
                    const p = f.properties || {};
                    if (!p.ref) return false;
                    if (desc.lvl && !getLevelsFromFeature(f).includes(desc.lvl)) return false;
                    const fCanon = (typeof getCanonicalRoomCode === 'function') 
                        ? normalizeRoomId(getCanonicalRoomCode(p, currentBuildingKey)) 
                        : normalizeRoomId(p.ref);
                    return fCanon === cleanQuery || normalizeRoomId(p.ref) === cleanQuery;
                });
                if (exactRef) return exactRef;

                // 2. Pontos név egyezés
                const exactName = geoJsonData.features.find(f => {
                    const p = f.properties || {};
                    if (!p.name) return false;
                    if (desc.lvl && !getLevelsFromFeature(f).includes(desc.lvl)) return false;
                    return normalizeRoomId(p.name) === cleanQuery;
                });
                if (exactName) return exactName;

                // 3. smartFilter algoritmus használata
                if (typeof smartFilter === 'function') {
                    const hits = smartFilter(desc.val);
                    if (hits.length > 0 && desc.lvl) {
                        const exact = hits.find(h => getLevelsFromFeature(h).includes(desc.lvl));
                        return exact || hits[0];
                    }
                    return hits[0] || null;
                }
            }

            return null;
        };

        // --- ÁLLAPOT VISSZAÁLLÍTÁSA A MÓD ALAPJÁN ---

        // 0.1. GOMBOSTŰ / KOORDINÁTA MEGOSZTÁSI MÓD ('coord')
        if (data.mode === 'coord' && typeof data.lat === 'number' && typeof data.lon === 'number') {
            const bKey = (data.b || '').toUpperCase();
            const lvl = data.lvl !== undefined && data.lvl !== null ? String(data.lvl) : null;
            const restorePin = () => {
                if (lvl !== null && typeof switchLevel === 'function' && currentLevel !== lvl) {
                    switchLevel(lvl);
                }
                handleCoordinateSelection(data.lon, data.lat, { fromDeepLink: true, nearRoom: data.near });
            };
            if (bKey && bKey !== currentBuildingKey && typeof changeBuilding === 'function' && typeof BUILDINGS !== 'undefined' && BUILDINGS[bKey]) {
                pendingCustomPin = { lon: data.lon, lat: data.lat, lvl: lvl, near: data.near };
                changeBuilding(bKey);
            } else {
                restorePin();
            }
            if (!IS_EMBED_MODE) {
                window.history.replaceState({}, document.title, window.location.pathname);
            }
            return;
        }

        // 0. ÉPÜLET MEGOSZTÁSI MÓD ('building')
        if (data.mode === 'campus_poi' && data.id) {
            if ((!_campusPoisPoints || _campusPoisPoints.length === 0) && typeof loadCampusPois === 'function') {
                await loadCampusPois();
            }
            const targetPoi = (_campusPoisPoints || []).find(f =>
                f.id === data.id || String(f.id) === String(data.id) || (f.properties && f.properties.id === data.id)
            );
            if (targetPoi && typeof openCampusPoiSheet === 'function') {
                openCampusPoiSheet(targetPoi);
            }
            return;
        }

        if (data.mode === 'building') {
            const bKey = (data.key || data.b || '').toUpperCase();
            const openBuildingAction = () => {
                let bFeature = null;
                if (campusGeoJsonData && campusGeoJsonData.features) {
                    bFeature = campusGeoJsonData.features.find(f => {
                        const k = (f.properties && (f.properties.key || f.properties.code || f.properties.ref || "")).toUpperCase();
                        return k === bKey || f.id === data.id;
                    });
                }
                if (!bFeature) {
                    bFeature = {
                        id: data.id || `campus_${bKey}`,
                        type: "Feature",
                        properties: {
                            key: bKey,
                            code: bKey,
                            ref: bKey,
                            name: `${bKey} épület`,
                            hasIndoor: Boolean(BUILDINGS[bKey]),
                            _isBuilding: true,
                            _isCampusOverview: true
                        }
                    };
                }
                handleCampusBuildingClick(bFeature);
            };

            if (campusGeoJsonData) {
                setTimeout(openBuildingAction, 300);
            } else if (_campusDataFetchPromise) {
                _campusDataFetchPromise.then(() => setTimeout(openBuildingAction, 300));
            } else {
                setTimeout(openBuildingAction, 500);
            }
        }
        // 1. EGYEDI HELYSZÍN MÓD ('loc')
        else if (data.mode === 'loc') {
            const target = findFeat(data.t);
            if (target) {
                // Időzített végrehajtás (300ms késleltetés) a térkép renderelési ciklusának 
                // lezárására, biztosítva az animáció (flyTo) zavartalan futását.
                setTimeout(() => {
                    openSheet(target);
                }, 300);
            } else if (data.t && data.t.val && (String(data.t.val).startsWith('campus_') || (campusGeoJsonData && campusGeoJsonData.features && campusGeoJsonData.features.some(f => f.id === data.t.val)))) {
                // Kompatibilitás: 'loc' módban érkezett épület azonosító kezelése
                const bKey = String(data.t.val).replace(/^campus_/, '').toUpperCase();
                const bFeature = (campusGeoJsonData && campusGeoJsonData.features) ? campusGeoJsonData.features.find(f => f.id === data.t.val || (f.properties && (f.properties.key === bKey || f.properties.code === bKey))) : null;
                if (bFeature) handleCampusBuildingClick(bFeature);
            }
        } 
        // 2. ÚTVONALTERVEZÉSI MÓD ('route')
        else if (data.mode === 'route') {
            if (data.mb && (data.sb || data.tb) && typeof startMultiBuildingNavigation === 'function') {
                const sbKey = String(data.sb || currentBuildingKey).toUpperCase();
                const tbKey = String(data.tb || currentBuildingKey).toUpperCase();
                const resolveSharedEndpoint = async (desc, bKey) => {
                    if (!desc) return makeMainEntranceEndpoint(bKey);
                    if (bKey === 'OUTDOOR' || !BUILDINGS[bKey]) {
                        if (desc.lat && desc.lon) {
                            return {
                                kind: 'outdoor', type: 'coord', id: `shared_out_${desc.lat}_${desc.lon}`,
                                name: desc.val || (typeof t === 'function' ? t('sheet.custom_pin_title') : 'Kijelölt pont'),
                                buildingKey: bKey, level: '0', lat: parseFloat(desc.lat), lng: parseFloat(desc.lon),
                                feature: null, remote: null, isCustomPin: true, icon: 'push_pin'
                            };
                        }
                        return makeBuildingEndpoint({ properties: { code: bKey, key: bKey, name: getBuildingName(bKey), hasIndoor: false } });
                    }
                    const bData = await ensureBuildingDataLoaded(bKey);
                    const fakeEp = { kind: 'remote', buildingKey: bKey, level: desc.lvl || '0', remote: { hitId: desc.val, autoTerm: desc.ref || desc.val, level: desc.lvl } };
                    const feat = resolveEndpointFeatureInBuilding(fakeEp, bData, bKey);
                    if (feat) {
                        feat._buildingKey = bKey;
                        return toNavEndpoint(feat);
                    }
                    return makeMainEntranceEndpoint(bKey);
                };
                const srcEp = await resolveSharedEndpoint(data.s, sbKey);
                const dstEp = await resolveSharedEndpoint(data.e, tbKey);
                if (srcEp && dstEp) {
                    if (typeof NavPanel !== 'undefined' && !IS_EMBED_MODE) {
                        NavPanel.open({ source: srcEp, target: dstEp });
                    } else {
                        startMultiBuildingNavigation(srcEp, dstEp);
                    }
                }
            } else {
            const endFeature = findFeat(data.e);
            const startFeature = findFeat(data.s); // Null érték esetén a főbejárat lesz a kiindulópont
            
            if (endFeature) {
                if (endFeature._isCustomPin && typeof dropCustomPinMarker === 'function') {
                    dropCustomPinMarker(endFeature);
                } else if (startFeature && startFeature._isCustomPin && typeof dropCustomPinMarker === 'function') {
                    dropCustomPinMarker(startFeature);
                }

                // A célpont vizuális kiemelése a térképen
                drawSelectedHighlight(endFeature);

                // --- INFORMÁCIÓS PANEL (UI) ELŐKÉSZÍTÉSE ---
                // A panel fejlécének dinamikus kitöltése a célpont adataival, 
                // hogy a betekintő (peek) nézet azonnal releváns információt mutasson.
                const p = endFeature.properties || {};
                const toiletInfo = getToiletInfo(endFeature);
                let typeName = toiletInfo ? toiletInfo.name : getHungarianType(p);
                typeName = typeName.charAt(0).toUpperCase() + typeName.slice(1);
                
                // A megjelenítendő név (displayName) prioritásos meghatározása
                let displayName = "";
                if (endFeature._isCustomPin) {
                    displayName = typeof t === 'function' ? t('sheet.custom_pin_title') : 'Kijelölt pont';
                } else if (toiletInfo) {
                    displayName = toiletInfo.name;
                } else {
                    displayName = p.name || p.ref || typeName;
                }
        
                // A szint (emelet) megjelenítési formátumának összeállítása
                let displayLevelString = "";
                if (p['level:ref']) {
                    displayLevelString = p['level:ref'];
                } else {
                    const rawLevels = getLevelsFromFeature(endFeature);
                    const mappedLevels = rawLevels.map(lvl => levelAliases[lvl] || lvl);
                    displayLevelString = mappedLevels.join(', ');
                }
        
                // Az értékek DOM-ba történő beillesztése
                document.getElementById('sheet-title').innerText = displayName;
                const lvlPrefix = typeof t === 'function' ? (t('sheet.level_prefix') || 'Szint') : 'Szint';
                if (endFeature._isCustomPin) {
                    document.getElementById('sheet-sub').innerText = typeof formatCustomPinSubtitle === 'function' ? formatCustomPinSubtitle(endFeature) : (p._subTitle || '');
                } else if (toiletInfo) {
                    const refPart = toiletInfo.ref ? ` • ${toiletInfo.ref}` : '';
                    document.getElementById('sheet-sub').innerText = `${lvlPrefix}: ${displayLevelString}${refPart}`;
                } else if (displayName === typeName) {
                    document.getElementById('sheet-sub').innerText = `${lvlPrefix}: ${displayLevelString}`;
                } else {
                    document.getElementById('sheet-sub').innerText = `${lvlPrefix}: ${displayLevelString} | ${typeName}`;
                }

                // A navigációs motor / NavPanel elindítása a paraméterekből kinyert pontokkal
                if (typeof NavPanel !== 'undefined' && !IS_EMBED_MODE) {
                    NavPanel.open({
                        source: startFeature ? toNavEndpoint(startFeature) : makeMainEntranceEndpoint(currentBuildingKey),
                        target: toNavEndpoint(endFeature)
                    });
                } else {
                    startNavigation(endFeature, startFeature);
                }
            }
            }
        }
        
        // --- URL TISZTÍTÁSA ---
        // A megosztási paraméter eltávolítása a böngésző címsorából a History API segítségével.
        // Ez megakadályozza az állapot ismételt feldolgozását egy esetleges oldalfrissítés során.
        if (!IS_EMBED_MODE) {
            window.history.replaceState(window.history.state || {}, document.title, window.location.pathname);
        }

    } catch (e) {
        // Hibakezelés a dekódolási vagy parsing hibák naplózására
        console.error("Deep Link Error:", e);
    }
}

// === EMBED MÓD SEGÉDFÜGGVÉNYEK ===

/**
 * Megjeleníti a mini info bar-t embed módban a kiválasztott terem/helyiség adataival.
 * Beállítja a mélyhivatkozásokat a megnyitás és a navigáció gombokhoz.
 * @param {Object} feature - A kiválasztott GeoJSON térképelem.
 */
function openEmbedInfo(feature) {
    if (!feature) return;

    selectedFeature = feature;
    smartFlyTo(feature);
    drawSelectedHighlight(feature);

    const p = feature.properties || {};
    const toiletInfo = getToiletInfo(feature);

    // 1. Típus meghatározása
    let typeName = toiletInfo ? toiletInfo.name : getHungarianType(p);
    typeName = typeName.charAt(0).toUpperCase() + typeName.slice(1);

    // 2. Megjelenítendő név (displayName)
    let displayName = "";
    if (toiletInfo) {
        displayName = toiletInfo.name;
    } else if (typeof formatFeatureName === 'function') {
        displayName = formatFeatureName(feature, currentBuildingKey);
    } else if (p.name && p.ref) {
        const cleanName = p.name.toLowerCase().replace(/[\s-]/g, '');
        const cleanRef = p.ref.toLowerCase().replace(/[\s-]/g, '');
        displayName = cleanName.includes(cleanRef) ? p.name : `${p.ref} - ${p.name}`;
    } else {
        displayName = p.name || p.ref;
    }

    if (!toiletInfo && (!displayName || (!isNaN(displayName) && displayName.toString().length > 5))) {
        let matchedPoiName = null;
        if (typeof POI_TYPES !== 'undefined') {
            for (const key in POI_TYPES) {
                if (POI_TYPES[key].filter(p)) {
                    matchedPoiName = POI_TYPES[key].name;
                    break;
                }
            }
        }
        displayName = matchedPoiName || typeName;
    }

    // 3. Szint szöveg
    let displayLevelString = "";
    if (p['level:ref']) {
        displayLevelString = p['level:ref'];
    } else {
        const rawLevels = getLevelsFromFeature(feature);
        const mappedLevels = rawLevels.map(lvl => levelAliases[lvl] || lvl);
        displayLevelString = mappedLevels.join(', ');
    }

    let lvlPrefix = "Szint";
    if (typeof t === 'function') {
        const trans = t('sheet.level_prefix');
        if (trans && trans !== 'sheet.level_prefix') {
            lvlPrefix = trans;
        } else if (typeof i18n !== 'undefined' && i18n.currentLanguage === 'en') {
            lvlPrefix = "Level";
        }
    }
    let subText = "";
    if (toiletInfo) {
        const refPart = toiletInfo.ref ? ` • ${toiletInfo.ref}` : '';
        subText = `${lvlPrefix}: ${displayLevelString}${refPart}`;
    } else {
        let extraInfo = "";
        if (p.amenity === 'vending_machine' && p.vending) {
            const vDict = { 'coffee': 'Kávé', 'drinks': 'Ital', 'sweets': 'Édesség', 'snack': 'Snack', 'food': 'Étel' };
            const types = p.vending.split(';');
            const translated = types.map(tKey => {
                const raw = tKey.trim();
                if (typeof t === 'function') {
                    const trans = t(`vending.${raw}`);
                    if (trans && trans !== `vending.${raw}`) return trans;
                }
                return vDict[raw] || raw;
            });
            extraInfo = translated.join(', ');
        } else if (p.operator) {
            extraInfo = p.operator;
        }

        if (extraInfo) {
            subText = `${lvlPrefix}: ${displayLevelString} | ${extraInfo}`;
        } else if (displayName === typeName) {
            subText = `${lvlPrefix}: ${displayLevelString}`;
        } else {
            subText = `${lvlPrefix}: ${displayLevelString} | ${typeName}`;
        }
    }

    // DOM elemek frissítése
    const titleEl = document.getElementById('embed-info-title');
    const subEl = document.getElementById('embed-info-sub');
    if (titleEl) titleEl.innerText = displayName;
    if (subEl) subEl.innerText = subText;

    // Navigáció gomb alaphelyzetbe állítása
    const navBtn = document.getElementById('embed-nav-btn');
    if (navBtn) {
        navBtn.innerHTML = '<span class="material-symbols-outlined">directions</span>';
        navBtn.setAttribute('data-i18n-title', 'embed.nav_to');
        navBtn.setAttribute('title', (typeof t === 'function' && t('embed.nav_to') !== 'embed.nav_to') ? t('embed.nav_to') : 'Útvonal ide');
    }

    const embedBar = document.getElementById('embed-info-bar');
    if (embedBar) {
        embedBar.classList.remove('nav-active');
        embedBar.classList.add('visible');
    }

    // Megnyitás teljes nézetben link
    const origin = (window.location.origin && window.location.origin.startsWith('http')) 
        ? window.location.origin 
        : 'https://bmemap.hu';

    const locPayload = {
        b: currentBuildingKey,
        mode: 'loc',
        t: getFeatureId(feature)
    };
    const locJsonStr = JSON.stringify(locPayload);
    const locEncoded = btoa(encodeURIComponent(locJsonStr).replace(/%([0-9A-F]{2})/g,
        (match, p1) => String.fromCharCode('0x' + p1)));
    
    const openFullBtn = document.getElementById('embed-open-full');
    if (openFullBtn) {
        openFullBtn.href = `${origin}/?share=${locEncoded}`;
    }

    // Értesítés a beágyazó szülő ablaknak (pl. Embed Konfigurátor)
    const roomVal = displayName || p.ref || p.name || '';
    const origId = feature._originalId || (p && (p.osm_id || p.id)) || (typeof feature.id === 'string' ? feature.id : null);
    if (window.parent && window.parent !== window) {
        try {
            window.parent.postMessage({
                type: 'bmemap_embed_select',
                building: currentBuildingKey,
                featureId: origId || feature.id || null,
                osmId: origId || null,
                featureIndex: typeof feature.id === 'number' ? feature.id : null,
                room: roomVal,
                ref: p.ref || '',
                name: p.name || '',
                displayName: displayName || roomVal || 'Kiválasztott terem',
                level: (getLevelsFromFeature(feature) || [])[0] || '',
                shareCode: locEncoded
            }, '*');
            console.log('[BMEmap Embed] Sent bmemap_embed_select:', roomVal, currentBuildingKey);
        } catch(e) {
            console.warn('[BMEmap Embed] postMessage error:', e);
        }
    }
}

/**
 * Kezeli az embed módbeli navigáció gomb kattintását.
 * Közvetlenül az iframe-en belül indítja el az útvonaltervezést (a főbejárattól ide).
 */
function handleEmbedNavClick() {
    if (!selectedFeature) return;
    
    // Ha már aktív navigáció fut ehhez a célponthoz, kattintásra újra kiszámoljuk vagy frissítjük
    startNavigation(selectedFeature, null);
}

/**
 * Frissíti az embed mini info bar-t aktív navigáció esetén (távolság, menetidő, mélyhivatkozás).
 * @param {Object} target - A célpont GeoJSON feature
 * @param {Object} stats - { time, dist } statisztikák
 * @param {Object} source - A kezdőpont feature
 */
function updateEmbedForNavigation(target, stats, source) {
    const titleEl = document.getElementById('embed-info-title');
    const subEl = document.getElementById('embed-info-sub');
    
    const p = target.properties || {};
    const toiletInfo = typeof getToiletInfo === 'function' ? getToiletInfo(target) : null;
    let displayName = "";
    if (toiletInfo) {
        displayName = toiletInfo.name;
    } else if (typeof formatFeatureName === 'function') {
        displayName = formatFeatureName(target, currentBuildingKey);
    } else if (p.name && p.ref) {
        const cleanName = p.name.toLowerCase().replace(/[\s-]/g, '');
        const cleanRef = p.ref.toLowerCase().replace(/[\s-]/g, '');
        displayName = cleanName.includes(cleanRef) ? p.name : `${p.ref} - ${p.name}`;
    } else {
        displayName = p.name || p.ref;
    }

    if (!toiletInfo && (!displayName || (!isNaN(displayName) && displayName.toString().length > 5))) {
        let matchedPoiName = null;
        if (typeof POI_TYPES !== 'undefined') {
            for (const key in POI_TYPES) {
                if (POI_TYPES[key].filter(p)) {
                    matchedPoiName = POI_TYPES[key].name;
                    break;
                }
            }
        }
        displayName = matchedPoiName || (typeof getHungarianType === 'function' ? getHungarianType(p) : "Célpont");
    }
    if (titleEl) titleEl.innerText = displayName;

    // Statisztika szöveg összeállítása (pl. "🚶 2 perc • 120 m")
    let timeStr = `${stats.time} perc`;
    let distStr = `${stats.dist} m`;
    if (typeof t === 'function') {
        const tTime = t('nav.time_minutes', { time: stats.time });
        if (tTime && tTime !== 'nav.time_minutes') {
            timeStr = tTime;
        } else if (typeof i18n !== 'undefined' && i18n.currentLanguage === 'en') {
            timeStr = `${stats.time} min`;
        }

        const tDist = t('nav.dist_meters', { dist: stats.dist });
        if (tDist && tDist !== 'nav.dist_meters') {
            distStr = tDist;
        }
    }
    if (subEl) {
        subEl.innerText = `🚶 ${timeStr} • ${distStr}`;
    }

    const embedBar = document.getElementById('embed-info-bar');
    if (embedBar) {
        embedBar.classList.add('nav-active');
        embedBar.classList.add('visible');
    }

    // Megnyitás új lapon link frissítése navigációs share kódra
    const origin = (window.location.origin && window.location.origin.startsWith('http')) 
        ? window.location.origin 
        : 'https://bmemap.hu';

    const routePayload = {
        b: currentBuildingKey,
        mode: 'route',
        s: null, // Főbejárat
        e: getFeatureId(target)
    };
    const routeJsonStr = JSON.stringify(routePayload);
    const routeEncoded = btoa(encodeURIComponent(routeJsonStr).replace(/%([0-9A-F]{2})/g,
        (match, p1) => String.fromCharCode('0x' + p1)));

    const openFullBtn = document.getElementById('embed-open-full');
    if (openFullBtn) {
        openFullBtn.href = `${origin}/?share=${routeEncoded}`;
    }

    // Értesítés a beágyazó szülő ablaknak (pl. Embed Konfigurátor)
    const roomVal = displayName || p.ref || p.name || '';
    const origId = target._originalId || (p && (p.osm_id || p.id)) || (typeof target.id === 'string' ? target.id : null);
    if (window.parent && window.parent !== window) {
        try {
            window.parent.postMessage({
                type: 'bmemap_embed_nav',
                building: currentBuildingKey,
                featureId: origId || target.id || null,
                osmId: origId || null,
                featureIndex: typeof target.id === 'number' ? target.id : null,
                room: roomVal,
                ref: p.ref || '',
                name: p.name || '',
                displayName: displayName || roomVal || 'Célpont',
                level: (getLevelsFromFeature(target) || [])[0] || '',
                shareCode: routeEncoded
            }, '*');
            console.log('[BMEmap Embed] Sent bmemap_embed_nav:', roomVal, currentBuildingKey);
        } catch(e) {
            console.warn('[BMEmap Embed] postMessage error:', e);
        }
    }
}

/**
 * Bezárja az embed info bar-t és törli a kijelölést és az aktív útvonalat.
 */
function closeEmbedInfo() {
    const embedBar = document.getElementById('embed-info-bar');
    if (embedBar) {
        embedBar.classList.remove('visible');
        embedBar.classList.remove('nav-active');
    }
    if (activeRouteData) {
        clearRouteAndClose();
    }
    selectedFeature = null;
    if (typeof clearSelectedCampusPoi === 'function') clearSelectedCampusPoi();
    drawSelectedHighlight(null);
}

/**
 * Feldolgozza az embed mód specifikus URL paramétereit:
 * room / r, id, level / floor, theme, nav.
 */
function processEmbedParams() {
    if (!IS_EMBED_MODE) return;

    const params = new URLSearchParams(window.location.search);

    // 1. Téma felülbírálása, ha az URL-ben meg van adva
    const themeParam = params.get('theme');
    if (themeParam === 'dark' || themeParam === 'light') {
        setThemeMode(themeParam);
    }

    // 2. Szint beállítása
    const levelParam = params.get('level') || params.get('floor');
    if (levelParam && typeof switchLevel === 'function') {
        switchLevel(levelParam);
    }

    // 3. Ha közvetlen share kód van az embed URL-ben, azt a processUrlParams dolgozza fel
    const shareParam = params.get('share');
    if (shareParam) {
        processUrlParams();
        return;
    }

    // 4. Automatikus navigáció kérése (nav=true / nav=1)
    const autoNav = params.get('nav') === 'true' || params.get('nav') === '1' || params.get('mode') === 'route';

    // 5. Terem vagy POI keresése és megnyitása
    const roomParam = params.get('room') || params.get('r');
    const idParam = params.get('id');

    if (!roomParam && !idParam) return;

    if (!geoJsonData || !geoJsonData.features || geoJsonData.features.length === 0) {
        let retries = 0;
        const checkDataInterval = setInterval(() => {
            retries++;
            if (geoJsonData && geoJsonData.features && geoJsonData.features.length > 0) {
                clearInterval(checkDataInterval);
                _selectEmbedFeature(roomParam, idParam, levelParam, autoNav);
            } else if (retries > 50) {
                clearInterval(checkDataInterval);
            }
        }, 100);
    } else {
        _selectEmbedFeature(roomParam, idParam, levelParam, autoNav);
    }
}

function _selectEmbedFeature(roomParam, idParam, levelParam, autoNav = false) {
    if (!geoJsonData || !geoJsonData.features) return;

    let target = null;

    // A) ID alapú keresés
    if (idParam) {
        // 1. Pontos OSM ID keresés (_originalId, properties.osm_id, properties.id)
        target = geoJsonData.features.find(f => {
            const origId = f._originalId || (f.properties && (f.properties.osm_id || f.properties.id));
            return origId === idParam || String(origId) === String(idParam);
        });

        // 2. Visszafelé kompatibilitás korábbi numerikus indexekhez
        if (!target && !isNaN(idParam)) {
            const numId = parseInt(idParam, 10);
            target = geoJsonData.features.find(f => f.id === numId || String(f.id) === String(idParam));
        }
    }

    // B) Teremnév / ref alapú keresés (ha szám vagy OSM ID formátum, akkor ID-ként is teszteljük)
    if (!target && roomParam) {
        const cleanQuery = roomParam.trim();
        if (cleanQuery.includes('/') || (!isNaN(cleanQuery) && cleanQuery.length > 3)) {
            target = geoJsonData.features.find(f => {
                const origId = f._originalId || (f.properties && (f.properties.osm_id || f.properties.id));
                return origId === cleanQuery || String(origId) === String(cleanQuery);
            });
            if (!target && !isNaN(cleanQuery)) {
                const numId = parseInt(cleanQuery, 10);
                target = geoJsonData.features.find(f => f.id === numId || String(f.id) === String(cleanQuery));
            }
        }
        // 1. Kánonikus szobakód vagy pontos ref egyezés
        if (!target) {
            target = geoJsonData.features.find(f => {
                const p = f.properties || {};
                if (!p.ref) return false;
                const fCanon = (typeof getCanonicalRoomCode === 'function') 
                    ? getCanonicalRoomCode(p, currentBuildingKey) 
                    : p.ref;
                return (fCanon && fCanon.toLowerCase() === cleanQuery.toLowerCase()) ||
                       (p.ref && p.ref.toLowerCase() === cleanQuery.toLowerCase());
            });
        }
        // 2. Pontos név egyezés
        if (!target) {
            target = geoJsonData.features.find(f => f.properties && f.properties.name && f.properties.name.toLowerCase() === cleanQuery.toLowerCase());
        }
        // 3. smartFilter algoritmus használata
        if (!target && typeof smartFilter === 'function') {
            const hits = smartFilter(cleanQuery);
            if (hits.length > 0) {
                if (levelParam) {
                    target = hits.find(h => getLevelsFromFeature(h).includes(levelParam)) || hits[0];
                } else {
                    target = hits[0];
                }
            }
        }
    }

    if (target) {
        setTimeout(() => {
            openEmbedInfo(target);
            if (autoNav) {
                setTimeout(() => {
                    startNavigation(target, null);
                }, 200);
            }
        }, 300);
    }
}

// === GLOBÁLIS ÁLLAPOTVÁLTOZÓK A GESZTUSKEZELÉSHEZ ===

// Globális állapotjelző, amely megakadályozza a térképi elemekre történő véletlen 
// kattintást (kiválasztást) egy komplex gesztus (pl. egyujjas nagyítás) végrehajtása közben.
window.isMapInteractionLocked = false;

// Időzítő (timeout) referencia a kattintási események szándékos késleltetéséhez vagy megszakításához.
window.clickTimeout = null; 

/**
 * Engedélyezi az egyujjas nagyítási (one-finger zoom) funkciót a térképen.
 * Ez egy fejlett érintésvezérlési gesztus: a felhasználó duplán koppint a képernyőre, 
 * majd a második érintést lenyomva tartva fel-le húzza az ujját a térkép nagyításához 
 * vagy kicsinyítéséhez.
 *
 * @param {Object} map - A MapLibre GL térképpéldány, amelyen a gesztuskezelést implementáljuk.
 */
function enableOneFingerZoom(map) {
    const container = map.getCanvas();
    
    let lastTap = 0;
    let startY = 0;
    let startZoom = 0;
    let isZooming = false;

    container.addEventListener('touchstart', (e) => {
        if (e.touches.length !== 1) return;

        if (window.clickTimeout) {
            clearTimeout(window.clickTimeout);
            window.clickTimeout = null;
        }

        const now = Date.now();
        
        if (now - lastTap < 300) {
            window.isMapInteractionLocked = true;
            isZooming = true;
            
            startY = e.touches[0].clientY;
            startZoom = map.getZoom();
            
            map.dragPan.disable();
        }
        lastTap = now;
    });

    container.addEventListener('touchmove', (e) => {
        if (!isZooming) return;
        
        window.isMapInteractionLocked = true;

        const y = e.touches[0].clientY;
        const delta = y - startY; 
        
        if (Math.abs(delta) > 10) {
            if (e.cancelable) e.preventDefault();
            
            const sensitivity = 250; 
            const zoomChange = delta / sensitivity;
            
            map.setZoom(startZoom + zoomChange);
        }
    }, { passive: false });

    container.addEventListener('touchend', (e) => {
        if (isZooming || window.isMapInteractionLocked) {
            isZooming = false;
            
            map.dragPan.enable();

            setTimeout(() => {
                window.isMapInteractionLocked = false;
            }, 400);
        }
    });
}

// === ALKALMAZÁS INICIALIZÁLÁSA ===
map.on('load', async () => {
    _initMapSources();
    _initMapLayers();
    _initMapEventListeners();
    _mapLayersInitialized = true;
    _currentMapStyleMode = getEffectiveThemeMode();

    if (typeof CampusGPS !== 'undefined') {
        CampusGPS.init();
    }

    if (campusGeoJsonData) {
        updateCampusSources(campusGeoJsonData);
    } else if (_campusDataFetchPromise) {
        _campusDataFetchPromise.then(data => {
            if (data) updateCampusSources(data);
        });
    }

    enableOneFingerZoom(map);

    initBuildings();
    renderThemeSelector();
    applyTheme();
    syncSheetLayoutForViewport();
    preloadIllustrations();

    // Az i18n inicializálása a térkép és UI elkészülése UTÁN történik,
    // így a languageChanged esemény már minden elemet és réteget készen talál.
    if (typeof i18n !== 'undefined') {
        await i18n.init();
        APP_SETTINGS.language = i18n.currentLanguage;
    }

    if (!IS_EMBED_MODE) {
        updateSettingsUI();
    }

    const params = new URLSearchParams(window.location.search);
    const shareCode = params.get('share');
    const buildingParam = params.get('building') || params.get('b');

    let buildingToLoad = "K";

    if (!IS_EMBED_MODE && !buildingParam && !shareCode) {
        try {
            const savedBuilding = localStorage.getItem('pref_last_building');
            if (savedBuilding && BUILDINGS[savedBuilding]) {
                buildingToLoad = savedBuilding;
            }
        } catch (e) {}
    }

    if (buildingParam) {
        const searchKey = buildingParam.trim().toUpperCase();
        const matchedKey = Object.keys(BUILDINGS).find(key => key.toUpperCase() === searchKey);
        
        if (matchedKey) {
            buildingToLoad = matchedKey;
        } else {
            console.warn("Ismeretlen épület paraméter az URL-ben:", buildingParam);
        }
    }

    if (shareCode) {
        try {
            const jsonStr = decodeURIComponent(atob(shareCode).split('').map(function(c) {
                return '%' + ('00' + c.charCodeAt(0).toString(16)).slice(-2);
            }).join(''));
            
            const data = JSON.parse(jsonStr);
            
            const bKey = (data.b || data.key || '').toUpperCase();
            if (bKey && BUILDINGS[bKey]) {
                buildingToLoad = bKey;
            }
        } catch(e) { 
            console.warn("Invalid Share Code"); 
        }
    }

    if (buildingToLoad !== currentBuildingKey) {
        changeBuilding(buildingToLoad); 
    } else {
        loadOsmData(); 
    }

    if (!IS_EMBED_MODE) {
        detectClosestBuilding();
        loadAnnouncements();
    } else {
        processEmbedParams();
        updateAnnouncementsBadge();
    }

    // Globális keresési index csendes előtöltése a háttérben
    setTimeout(() => {
        loadSearchIndex();
    }, 1200);
});

// Nyelvváltás eseményfigyelő
window.addEventListener('languageChanged', () => {
    if (!IS_EMBED_MODE) {
        updateSettingsUI();
        renderThemeSelector();
        updateAnnouncementsOnLanguageChange();
        updateBuildingSuggestPillOnLanguageChange();
    }
    if (typeof initBuildings === 'function') initBuildings();
    if (activeRouteData && activeNavTarget && activeNavSource && currentRoutePath) {
        const stats = calculateRouteStats(currentRoutePath);
        const itinerary = generateItinerary(currentRoutePath);
        updateSheetForNavigation(activeNavTarget, stats, itinerary, activeNavSource);
    } else if (selectedFeature) {
        if (IS_EMBED_MODE) {
            openEmbedInfo(selectedFeature);
        } else if (document.getElementById('bottom-sheet') && document.getElementById('bottom-sheet').classList.contains('open')) {
            openSheet(selectedFeature);
        }
    }
});

// Képernyőméret változás (Desktop ↔ Mobil) eseményfigyelő
window.addEventListener('resize', () => {
    syncSheetLayoutForViewport();
    const sheet = document.getElementById('bottom-sheet');
    if (!sheet || !sheet.classList.contains('open')) return;

    if (isDesktopSidePanel()) {
        sheet.style.height = '';
        const galleryEl = document.getElementById('room-gallery');
        const dotsContainer = document.getElementById('gallery-dots');
        if (galleryEl && dotsContainer) {
            const activeDot = dotsContainer.querySelector('.gallery-dot.active');
            if (activeDot) {
                const index = Array.from(dotsContainer.children).indexOf(activeDot);
                if (index >= 0) {
                    galleryEl.scrollLeft = index * galleryEl.clientWidth;
                }
            }
        }
    } else {
        const snaps = _getSnapPoints();
        if (_sheetState === 'full') {
            sheet.style.height = `${snaps.full}px`;
        } else if (_sheetState === 'peek') {
            sheet.style.height = `${snaps.peek}px`;
        } else {
            sheet.style.height = `${snaps.auto}px`;
        }
    }
});


// === PWA & SERVICE WORKER REGISZTRÁCIÓ ===

if ('serviceWorker' in navigator && !IS_EMBED_MODE) {
    let isRefreshing = false;
    // Ha null, ez a legelső látogatás (még sosem volt korábban aktív SW ezen a böngészőn)
    let hadPreviousController = !!navigator.serviceWorker.controller;

    navigator.serviceWorker.addEventListener('controllerchange', () => {
        // Első telepítéskor a SW most vette át a klienst először: NE töltsünk újra!
        if (!hadPreviousController) {
            hadPreviousController = true;
            return;
        }
        // Valódi verziófrissítéskor (pl. v40 -> v41) viszont újratöltünk, hogy a legfrissebb kód fusson
        if (!isRefreshing) {
            isRefreshing = true;
            window.location.reload();
        }
    });

    window.addEventListener('load', () => {
        // updateViaCache: 'none' megakadályozza a sw.js HTTP gyorsítótárazását
        navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' })
            .then((registration) => {
                // Azonnali háttérellenőrzés az induláskor
                registration.update();

                // Amikor az app visszatér az előtérbe (mobil háttérből visszaváltva)
                document.addEventListener('visibilitychange', () => {
                    if (document.visibilityState === 'visible') {
                        registration.update();
                    }
                });
            })
            .catch((err) => {
                console.warn("SW regisztrációs hiba:", err);
            });
    });
}

// 2. "Add to Home Screen" (Telepítés) logika kezelése
let deferredPrompt;
const installSection = document.getElementById('pwa-install-section');
const installBtn = document.getElementById('btn-install-app');

// A böngésző szól, ha az app telepíthető (Android/Chrome)
window.addEventListener('beforeinstallprompt', (e) => {
    // Megakadályozzuk az automatikus, tolakodó felugró ablakot
    e.preventDefault();
    // Eltároljuk az eseményt, hogy később (gombnyomásra) előhívhassuk
    deferredPrompt = e;
    // Megjelenítjük a telepítés gombot a Beállításokban
    if (installSection) installSection.style.display = 'block';
});

if (installBtn) {
    installBtn.addEventListener('click', async () => {
        if (deferredPrompt) {
            // Előhívjuk a rendszer telepítő ablakát
            deferredPrompt.prompt();
            // Megvárjuk a felhasználó döntését
            const { outcome } = await deferredPrompt.userChoice;
            if (outcome === 'accepted') {
                installSection.style.display = 'none'; // Eltüntetjük a gombot
            }
            // A promptot csak egyszer lehet használni
            deferredPrompt = null;
        }
    });
}

// Ha a felhasználó már telepítette az appot, elrejtjük a gombot
window.addEventListener('appinstalled', () => {
    if (installSection) installSection.style.display = 'none';
    showToast(typeof t === 'function' ? t('toasts.installed', 'BMEmap sikeresen telepítve!') : "BMEmap sikeresen telepítve!");
});

// Globális függvényexportok a HTML eseménykezelők számára
window.handleEmbedNavClick = handleEmbedNavClick;
window.openEmbedInfo = openEmbedInfo;
window.closeEmbedInfo = closeEmbedInfo;
window.copyEmbedCode = copyEmbedCode;
window.startNavigationToHere = startNavigationToHere;

// ==========================================================================
// BEÉPÍTETT KÉPNÉZEGETŐ (LIGHTBOX) MODUL
// ==========================================================================

let _viewerImages = [];
let _viewerIndex = 0;
let _viewerScale = 1;
let _viewerPanX = 0;
let _viewerPanY = 0;
let _viewerIsOpen = false;
let _viewerIsDragging = false;
let _viewerDragStartX = 0;
let _viewerDragStartY = 0;
let _viewerInitialPanX = 0;
let _viewerInitialPanY = 0;
let _viewerPinchStartDistance = 0;
let _viewerPinchStartScale = 1;
let _viewerTouchStartX = 0;
let _viewerTouchStartY = 0;
let _viewerTouchStartTime = 0;
let _viewerLastTapTime = 0;
let _viewerEventsInitialized = false;

function _getTouchDistance(t1, t2) {
    return Math.hypot(t1.clientX - t2.clientX, t1.clientY - t2.clientY);
}

function _clampViewerPan() {
    if (_viewerScale <= 1) {
        _viewerPanX = 0;
        _viewerPanY = 0;
        return;
    }
    const container = document.getElementById('viewer-image-container');
    const img = document.getElementById('viewer-img');
    if (!container || !img) return;
    
    const scaledW = img.offsetWidth * _viewerScale;
    const scaledH = img.offsetHeight * _viewerScale;
    const maxPanX = Math.max(0, (scaledW - container.clientWidth) / 2 + 50);
    const maxPanY = Math.max(0, (scaledH - container.clientHeight) / 2 + 50);
    
    _viewerPanX = Math.max(-maxPanX, Math.min(maxPanX, _viewerPanX));
    _viewerPanY = Math.max(-maxPanY, Math.min(maxPanY, _viewerPanY));
}

function _applyViewerTransform(animate = false) {
    const img = document.getElementById('viewer-img');
    const container = document.getElementById('viewer-image-container');
    if (!img) return;
    
    img.style.transition = animate ? 'transform 0.2s cubic-bezier(0.2, 0, 0, 1)' : 'none';
    img.style.transform = `translate(${_viewerPanX}px, ${_viewerPanY}px) scale(${_viewerScale})`;
    
    if (container) {
        if (_viewerScale > 1) {
            container.classList.add('grabbing');
        } else {
            container.classList.remove('grabbing');
        }
    }
}

function _resetViewerTransform(animate = false) {
    _viewerScale = 1;
    _viewerPanX = 0;
    _viewerPanY = 0;
    _applyViewerTransform(animate);
}

function _renderViewerContent() {
    const img = document.getElementById('viewer-img');
    const counter = document.getElementById('viewer-counter');
    const prevBtn = document.getElementById('viewer-prev-btn');
    const nextBtn = document.getElementById('viewer-next-btn');
    
    if (img && _viewerImages[_viewerIndex]) {
        img.src = _viewerImages[_viewerIndex];
    }
    
    const count = _viewerImages.length;
    if (count > 1) {
        if (prevBtn) prevBtn.style.display = 'flex';
        if (nextBtn) nextBtn.style.display = 'flex';
        if (counter) {
            counter.style.display = 'block';
            counter.innerText = `${_viewerIndex + 1} / ${count}`;
        }
    } else {
        if (prevBtn) prevBtn.style.display = 'none';
        if (nextBtn) nextBtn.style.display = 'none';
        if (counter) counter.style.display = 'none';
    }
}

function openImageViewer(images, startIndex = 0) {
    if (!images) return;
    _viewerImages = Array.isArray(images) ? images : [images];
    if (_viewerImages.length === 0) return;
    
    _viewerIndex = Math.max(0, Math.min(startIndex, _viewerImages.length - 1));
    _viewerIsOpen = true;
    _viewerIsDragging = false;
    
    _resetViewerTransform(false);
    _renderViewerContent();
    
    const modal = document.getElementById('image-viewer-modal');
    if (modal) {
        modal.style.display = 'flex';
        void modal.offsetWidth; // Reflow az animációhoz
        modal.classList.add('open');
        modal.setAttribute('aria-hidden', 'false');
    }
    
    _initViewerEvents();
    window.addEventListener('keydown', _onViewerKeyDown);
}

function closeImageViewer() {
    _viewerIsOpen = false;
    _viewerIsDragging = false;
    const modal = document.getElementById('image-viewer-modal');
    if (modal) {
        modal.classList.remove('open');
        modal.setAttribute('aria-hidden', 'true');
        setTimeout(() => {
            if (!modal.classList.contains('open')) {
                modal.style.display = 'none';
                const img = document.getElementById('viewer-img');
                if (img) img.src = '';
            }
        }, 250);
    }
    window.removeEventListener('keydown', _onViewerKeyDown);
    _resetViewerTransform(false);
}

function navigateImageViewer(direction) {
    if (!_viewerImages || _viewerImages.length <= 1) return;
    _resetViewerTransform(false);
    
    _viewerIndex += direction;
    if (_viewerIndex < 0) {
        _viewerIndex = _viewerImages.length - 1;
    } else if (_viewerIndex >= _viewerImages.length) {
        _viewerIndex = 0;
    }
    
    _renderViewerContent();
}

function _onViewerWheel(e) {
    if (!_viewerIsOpen) return;
    e.preventDefault();
    const zoomFactor = e.deltaY < 0 ? 1.18 : 0.85;
    const newScale = Math.max(1, Math.min(5, _viewerScale * zoomFactor));
    
    if (newScale === 1) {
        _viewerScale = 1;
        _viewerPanX = 0;
        _viewerPanY = 0;
    } else {
        _viewerScale = newScale;
        _clampViewerPan();
    }
    _applyViewerTransform(true);
}

function _onViewerMouseDown(e) {
    if (!_viewerIsOpen || e.button !== 0) return;
    if (e.target.closest('.viewer-btn')) return;
    
    _viewerIsDragging = true;
    _viewerDragStartX = e.clientX;
    _viewerDragStartY = e.clientY;
    _viewerInitialPanX = _viewerPanX;
    _viewerInitialPanY = _viewerPanY;
}

function _onViewerMouseMove(e) {
    if (!_viewerIsOpen || !_viewerIsDragging) return;
    const dx = e.clientX - _viewerDragStartX;
    const dy = e.clientY - _viewerDragStartY;
    
    if (_viewerScale > 1) {
        _viewerPanX = _viewerInitialPanX + dx;
        _viewerPanY = _viewerInitialPanY + dy;
        _clampViewerPan();
        _applyViewerTransform(false);
    } else if (_viewerImages.length > 1) {
        _viewerPanX = dx;
        _applyViewerTransform(false);
    }
}

function _onViewerMouseUp(e) {
    if (!_viewerIsOpen || !_viewerIsDragging) return;
    _viewerIsDragging = false;
    
    const dx = e.clientX - _viewerDragStartX;
    const dy = e.clientY - _viewerDragStartY;
    const dist = Math.hypot(dx, dy);
    
    if (_viewerScale > 1) {
        _clampViewerPan();
        _applyViewerTransform(true);
        return;
    }
    
    // Normál méret
    _viewerScale = 1;
    if (_viewerImages.length > 1 && Math.abs(dx) > 40 && Math.abs(dx) > Math.abs(dy)) {
        if (dx < 0) {
            navigateImageViewer(1);
        } else {
            navigateImageViewer(-1);
        }
    } else if (dist < 6 && (e.target === document.getElementById('viewer-image-container') || e.target === document.getElementById('image-viewer-modal'))) {
        closeImageViewer();
    } else {
        _resetViewerTransform(true);
    }
}

function _onViewerTouchStart(e) {
    if (!_viewerIsOpen) return;
    if (e.target.closest('.viewer-btn')) return;
    
    if (e.touches.length === 2) {
        // Kétujjas pinch kezdete
        _viewerPinchStartDistance = _getTouchDistance(e.touches[0], e.touches[1]);
        _viewerPinchStartScale = _viewerScale;
        _viewerIsDragging = false;
    } else if (e.touches.length === 1) {
        // Egyujjas érintés (pan, swipe vagy koppintás)
        _viewerIsDragging = true;
        _viewerTouchStartX = e.touches[0].clientX;
        _viewerTouchStartY = e.touches[0].clientY;
        _viewerTouchStartTime = Date.now();
        _viewerInitialPanX = _viewerPanX;
        _viewerInitialPanY = _viewerPanY;
        
        // Dupla koppintás detektálása (zoom toggle 1x <-> 2.5x)
        const now = Date.now();
        if (now - _viewerLastTapTime < 320) {
            e.preventDefault();
            if (_viewerScale > 1.05) {
                _resetViewerTransform(true);
            } else {
                _viewerScale = 2.5;
                _clampViewerPan();
                _applyViewerTransform(true);
            }
            _viewerLastTapTime = 0;
            _viewerIsDragging = false;
            return;
        }
        _viewerLastTapTime = now;
    }
}

function _onViewerTouchMove(e) {
    if (!_viewerIsOpen) return;
    
    if (e.touches.length === 2 && _viewerPinchStartDistance > 0) {
        e.preventDefault();
        const currentDist = _getTouchDistance(e.touches[0], e.touches[1]);
        const ratio = currentDist / _viewerPinchStartDistance;
        _viewerScale = Math.max(0.8, Math.min(5, _viewerPinchStartScale * ratio));
        if (_viewerScale > 1) {
            _clampViewerPan();
        } else {
            _viewerPanX = 0;
            _viewerPanY = 0;
        }
        _applyViewerTransform(false);
    } else if (e.touches.length === 1 && _viewerIsDragging) {
        e.preventDefault();
        const dx = e.touches[0].clientX - _viewerTouchStartX;
        const dy = e.touches[0].clientY - _viewerTouchStartY;
        
        if (_viewerScale > 1.05) {
            _viewerPanX = _viewerInitialPanX + dx;
            _viewerPanY = _viewerInitialPanY + dy;
            _clampViewerPan();
            _applyViewerTransform(false);
        } else if (_viewerImages.length > 1) {
            // Normál méretben élőkép lapozási feedback (vízszintes elmozdulás)
            _viewerPanX = dx;
            _applyViewerTransform(false);
        }
    }
}

function _onViewerTouchEnd(e) {
    if (!_viewerIsOpen) return;
    
    if (e.touches.length === 0) {
        const touch = e.changedTouches && e.changedTouches.length > 0 ? e.changedTouches[0] : null;
        const dx = touch ? touch.clientX - _viewerTouchStartX : 0;
        const dy = touch ? touch.clientY - _viewerTouchStartY : 0;
        const dt = Date.now() - _viewerTouchStartTime;
        
        if (_viewerScale > 1.05) {
            _clampViewerPan();
            _applyViewerTransform(true);
        } else {
            // Normál méret (scale <= 1.05)
            _viewerScale = 1;
            
            // Swipe észlelés, ha több kép van
            if (_viewerIsDragging && _viewerImages.length > 1 && 
                (Math.abs(dx) > 40 || (dt < 350 && Math.abs(dx) > 25)) && 
                Math.abs(dx) > Math.abs(dy)) {
                if (dx < 0) {
                    navigateImageViewer(1);
                } else {
                    navigateImageViewer(-1);
                }
            } else if (_viewerIsDragging && Math.hypot(dx, dy) < 8 && 
                       (e.target === document.getElementById('viewer-image-container') || 
                        e.target === document.getElementById('image-viewer-modal'))) {
                // Koppintás a háttérre -> bezárás
                closeImageViewer();
            } else {
                // Küszöbérték alatt visszatérés az alaphelyzetbe
                _resetViewerTransform(true);
            }
        }
        _viewerIsDragging = false;
        _viewerPinchStartDistance = 0;
    } else if (e.touches.length === 1) {
        _viewerTouchStartX = e.touches[0].clientX;
        _viewerTouchStartY = e.touches[0].clientY;
        _viewerInitialPanX = _viewerPanX;
        _viewerInitialPanY = _viewerPanY;
        _viewerIsDragging = true;
    }
}

function _onViewerDoubleClick(e) {
    if (!_viewerIsOpen) return;
    if (e.target.closest('.viewer-btn')) return;
    
    if (_viewerScale > 1.05) {
        _resetViewerTransform(true);
    } else {
        _viewerScale = 2.5;
        _clampViewerPan();
        _applyViewerTransform(true);
    }
}

function _onViewerKeyDown(e) {
    if (!_viewerIsOpen) return;
    
    if (e.key === 'Escape') {
        e.preventDefault();
        closeImageViewer();
    } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        navigateImageViewer(-1);
    } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        navigateImageViewer(1);
    }
}

function _initViewerEvents() {
    if (_viewerEventsInitialized) return;
    _viewerEventsInitialized = true;
    
    const modal = document.getElementById('image-viewer-modal');
    const container = document.getElementById('viewer-image-container');
    if (container) {
        container.addEventListener('wheel', _onViewerWheel, { passive: false });
        container.addEventListener('mousedown', _onViewerMouseDown);
        container.addEventListener('dblclick', _onViewerDoubleClick);
    }
    
    if (modal) {
        modal.addEventListener('touchstart', _onViewerTouchStart, { passive: false });
    }
    
    window.addEventListener('mousemove', _onViewerMouseMove);
    window.addEventListener('mouseup', _onViewerMouseUp);
    window.addEventListener('touchmove', _onViewerTouchMove, { passive: false });
    window.addEventListener('touchend', _onViewerTouchEnd);
    window.addEventListener('touchcancel', _onViewerTouchEnd);
}

window.openImageViewer = openImageViewer;
window.closeImageViewer = closeImageViewer;
window.navigateImageViewer = navigateImageViewer;

// =========================================================================
// KAMPUSZ KÜLTÉRI POI-K (Megállók, MOL Bubi, Parkolók, Biciklitárolók)
// =========================================================================
let _campusPoisData = null;
let _campusPoisPoints = [];
let _campusPoisPolygons = [];
let _bubiLiveMap = new Map();
let _bubiLastFetchTs = 0;
let _bkkCache = new Map();
let _campusPoiClickBound = false;

const CAMPUS_POI_MAX_ZOOM = 17.2;
const CAMPUS_POI_LAYER_IDS = [
    'campus-pois-major',
    'campus-pois-minor'
];

function _tPoi(key, fallback) {
    if (typeof I18n !== 'undefined' && typeof I18n.t === 'function') {
        const val = I18n.t(key);
        if (val && val !== key) return val;
    }
    return fallback;
}

/**
 * Kör alakú, tiszta Canvas ikonok generálása és regisztrálása MapLibre-be.
 */
function registerCampusPoiIcons() {
    if (typeof map === 'undefined' || !map.addImage) return;
    const isDark = document.documentElement.getAttribute('data-theme') === 'dark' ||
        document.body.classList.contains('dark-mode');
    const haloColor = isDark ? '#181a1f' : '#ffffff';

    const makeCircleIcon = (size, drawFn) => {
        const canvas = document.createElement('canvas');
        canvas.width = size;
        canvas.height = size;
        const ctx = canvas.getContext('2d');
        ctx.clearRect(0, 0, size, size);
        drawFn(ctx, size);
        return ctx.getImageData(0, 0, size, size);
    };

    const drawBikeGlyph = (ctx, cx, cy, color) => {
        ctx.save();
        ctx.strokeStyle = color;
        ctx.fillStyle = color;
        ctx.lineWidth = 2.6;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        // Két kerék
        ctx.beginPath(); ctx.arc(cx - 9, cy + 5, 5.5, 0, Math.PI * 2); ctx.stroke();
        ctx.beginPath(); ctx.arc(cx + 9, cy + 5, 5.5, 0, Math.PI * 2); ctx.stroke();
        // Váz
        ctx.beginPath();
        ctx.moveTo(cx - 9, cy + 5);
        ctx.lineTo(cx - 2, cy - 4);
        ctx.lineTo(cx + 6, cy - 4);
        ctx.lineTo(cx + 9, cy + 5);
        ctx.moveTo(cx - 2, cy - 4);
        ctx.lineTo(cx + 1, cy + 5);
        ctx.lineTo(cx - 9, cy + 5);
        // Kormány és nyereg
        ctx.moveTo(cx + 6, cy - 4); ctx.lineTo(cx + 8, cy - 8); ctx.lineTo(cx + 11, cy - 8);
        ctx.moveTo(cx - 5, cy - 6); ctx.lineTo(cx, cy - 6);
        ctx.stroke();
        ctx.restore();
    };

    const drawTramGlyph = (ctx, cx, cy, color) => {
        ctx.save();
        ctx.fillStyle = color;
        ctx.strokeStyle = color;
        ctx.lineWidth = 2.2;
        ctx.lineCap = 'round';
        // Áramszedő
        ctx.beginPath();
        ctx.moveTo(cx - 5, cy - 13); ctx.lineTo(cx + 5, cy - 13);
        ctx.moveTo(cx, cy - 13); ctx.lineTo(cx, cy - 9);
        ctx.stroke();
        // Test
        ctx.beginPath();
        ctx.roundRect(cx - 9, cy - 9, 18, 18, 4);
        ctx.fill();
        // Szélvédő
        ctx.fillStyle = '#FFD800';
        ctx.fillRect(cx - 6, cy - 6, 12, 6);
        // Lámpák
        ctx.beginPath(); ctx.arc(cx - 4.5, cy + 4.5, 1.5, 0, Math.PI * 2); ctx.fill();
        ctx.beginPath(); ctx.arc(cx + 4.5, cy + 4.5, 1.5, 0, Math.PI * 2); ctx.fill();
        // Sínek
        ctx.strokeStyle = color;
        ctx.beginPath();
        ctx.moveTo(cx - 6, cy + 9); ctx.lineTo(cx - 9, cy + 13);
        ctx.moveTo(cx + 6, cy + 9); ctx.lineTo(cx + 9, cy + 13);
        ctx.stroke();
        ctx.restore();
    };

    const drawBusGlyph = (ctx, cx, cy, color) => {
        ctx.save();
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.roundRect(cx - 10, cy - 10, 20, 18, 3.5);
        ctx.fill();
        // Ablak
        ctx.fillStyle = '#009EE3';
        ctx.fillRect(cx - 7, cy - 7, 14, 7);
        // Lámpák
        ctx.beginPath(); ctx.arc(cx - 5.5, cy + 4, 1.6, 0, Math.PI * 2); ctx.fill();
        ctx.beginPath(); ctx.arc(cx + 5.5, cy + 4, 1.6, 0, Math.PI * 2); ctx.fill();
        // Kerekek
        ctx.fillStyle = color;
        ctx.fillRect(cx - 8, cy + 8, 4, 3);
        ctx.fillRect(cx + 4, cy + 8, 4, 3);
        ctx.restore();
    };

    const specs = [
        {
            name: 'campus-poi-metro',
            draw: (ctx, s) => {
                const c = s / 2;
                ctx.beginPath(); ctx.arc(c, c, c - 3, 0, Math.PI * 2);
                ctx.fillStyle = '#009B48'; ctx.fill();
                ctx.lineWidth = 4; ctx.strokeStyle = haloColor; ctx.stroke();
                ctx.fillStyle = '#ffffff';
                ctx.font = 'bold 28px "Noto Sans", sans-serif';
                ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
                ctx.fillText('M', c, c + 1);
            }
        },
        {
            name: 'campus-poi-tram',
            draw: (ctx, s) => {
                const c = s / 2;
                ctx.beginPath(); ctx.arc(c, c, c - 3, 0, Math.PI * 2);
                ctx.fillStyle = '#FFD800'; ctx.fill();
                ctx.lineWidth = 4; ctx.strokeStyle = haloColor; ctx.stroke();
                drawTramGlyph(ctx, c, c, '#1f2937');
            }
        },
        {
            name: 'campus-poi-bus',
            draw: (ctx, s) => {
                const c = s / 2;
                ctx.beginPath(); ctx.arc(c, c, c - 3, 0, Math.PI * 2);
                ctx.fillStyle = '#009EE3'; ctx.fill();
                ctx.lineWidth = 4; ctx.strokeStyle = haloColor; ctx.stroke();
                drawBusGlyph(ctx, c, c, '#ffffff');
            }
        },
        {
            name: 'campus-poi-bubi',
            draw: (ctx, s) => {
                const c = s / 2;
                // Fehér/sötét külső halo
                ctx.beginPath(); ctx.arc(c, c, c - 2, 0, Math.PI * 2);
                ctx.fillStyle = haloColor; ctx.fill();
                // Piros kitöltés + zöld körvonal (MOL Bubi)
                ctx.beginPath(); ctx.arc(c, c, c - 6, 0, Math.PI * 2);
                ctx.fillStyle = '#E31E24'; ctx.fill();
                ctx.lineWidth = 4.5; ctx.strokeStyle = '#78BE20'; ctx.stroke();
                drawBikeGlyph(ctx, c, c, '#ffffff');
            }
        },
        {
            name: 'campus-poi-bubi-empty',
            draw: (ctx, s) => {
                const c = s / 2;
                ctx.beginPath(); ctx.arc(c, c, c - 3, 0, Math.PI * 2);
                ctx.fillStyle = '#8A9099'; ctx.fill();
                ctx.lineWidth = 4; ctx.strokeStyle = haloColor; ctx.stroke();
                drawBikeGlyph(ctx, c, c, '#e5e7eb');
            }
        },
        {
            name: 'campus-poi-parking',
            draw: (ctx, s) => {
                const c = s / 2;
                ctx.beginPath(); ctx.arc(c, c, c - 3, 0, Math.PI * 2);
                ctx.fillStyle = '#2B8AE2'; ctx.fill();
                ctx.lineWidth = 4; ctx.strokeStyle = haloColor; ctx.stroke();
                ctx.fillStyle = '#ffffff';
                ctx.font = 'bold 28px "Noto Sans", sans-serif';
                ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
                ctx.fillText('P', c + 0.5, c + 1);
            }
        },
        {
            name: 'campus-poi-bike',
            draw: (ctx, s) => {
                const c = s / 2;
                ctx.beginPath(); ctx.arc(c, c, c - 3, 0, Math.PI * 2);
                ctx.fillStyle = '#3D7A80'; ctx.fill();
                ctx.lineWidth = 4; ctx.strokeStyle = haloColor; ctx.stroke();
                drawBikeGlyph(ctx, c, c, '#ffffff');
            }
        }
    ];

    for (const sp of specs) {
        const imgData = makeCircleIcon(64, sp.draw);
        if (map.hasImage(sp.name)) {
            map.removeImage(sp.name);
        }
        map.addImage(sp.name, imgData, { pixelRatio: 2 });
    }
}

function isCampusPoisEnabled() {
    try {
        return localStorage.getItem('bmemap_show_campus_pois') !== 'false';
    } catch (e) {
        return true;
    }
}

function setCampusPoisMode(enabled) {
    try {
        localStorage.setItem('bmemap_show_campus_pois', enabled ? 'true' : 'false');
    } catch (e) {}
    const cb = document.getElementById('toggle-campus-pois');
    if (cb) cb.checked = Boolean(enabled);
    if (!enabled) {
        if (typeof clearSelectedCampusPoi === 'function') clearSelectedCampusPoi();
    } else if (typeof refreshBubiLiveStatus === 'function') {
        refreshBubiLiveStatus();
    }
    updateCampusPoisVisibility();
}

/**
 * Eldönti, hogy látszódjanak-e a kampusz POI-k:
 * - Beállításban engedélyezve van-e
 * - Csak campus nézetben (zoom < CAMPUS_OVERVIEW_ZOOM)
 * - SOHA nem látszanak aktív navigáció / útvonaltervezés közben (multi-buildingnél sem)
 */
function updateCampusPoisVisibility() {
    if (typeof map === 'undefined' || !map.getLayer) return;
    const zoom = map.getZoom ? map.getZoom() : 18;
    const isTooZoomedIn = zoom >= CAMPUS_POI_MAX_ZOOM;
    const enabled = isCampusPoisEnabled();

    const navPhase = (typeof NavPanel !== 'undefined' && NavPanel.phase) ? String(NavPanel.phase) : 'idle';
    const isNavActive = ['plan', 'route', 'nav', 'pick'].includes(navPhase) ||
        Boolean(typeof _activeMultiBuildingRoute !== 'undefined' && _activeMultiBuildingRoute);

    const vis = (enabled && !isTooZoomedIn && !isNavActive) ? 'visible' : 'none';
    for (const id of CAMPUS_POI_LAYER_IDS) {
        if (map.getLayer(id)) {
            const cur = map.getLayoutProperty(id, 'visibility');
            if (cur !== vis) {
                map.setLayoutProperty(id, 'visibility', vis);
            }
        }
    }
}

/**
 * Betölti a data/campus_pois.json fájlt, feltölti a MapLibre forrásokat, és beköti a kattintást.
 */
async function loadCampusPois() {
    try {
        if (!_campusPoisData) {
            const res = await fetch('./data/campus_pois.json');
            if (!res.ok) return;
            _campusPoisData = await res.json();
            _campusPoisPoints = (_campusPoisData.features || []).filter(f => f.geometry && f.geometry.type === 'Point');
            _campusPoisPolygons = (_campusPoisData.features || []).filter(f => f.geometry && f.geometry.type === 'Polygon');
        }

        if (map.getSource('campus-pois-points')) {
            map.getSource('campus-pois-points').setData({ type: 'FeatureCollection', features: _campusPoisPoints });
        }

        const cb = document.getElementById('toggle-campus-pois');
        if (cb) cb.checked = isCampusPoisEnabled();

        updateCampusPoisVisibility();
        if (isCampusPoisEnabled()) {
            refreshBubiLiveStatus();
        }

        if (!_campusPoiClickBound && typeof map !== 'undefined') {
            _campusPoiClickBound = true;
            for (const lid of CAMPUS_POI_LAYER_IDS) {
                map.on('mouseenter', lid, () => { map.getCanvas().style.cursor = 'pointer'; });
                map.on('mouseleave', lid, () => { map.getCanvas().style.cursor = ''; });
            }
            map.on('zoom', updateCampusPoisVisibility);
        }
    } catch (err) {
        console.warn('[CampusPOIs] Betöltési hiba:', err);
    }
}

/**
 * Élő MOL Bubi GBFS státusz (CORS *, API kulcs nélkül).
 * A 0 biciklis állomások ikonját szürkére állítja a térképen.
 */
async function refreshBubiLiveStatus(force = false) {
    const now = Date.now();
    if (!force && now - _bubiLastFetchTs < 60000 && _bubiLiveMap.size > 0) return;
    _bubiLastFetchTs = now;
    try {
        const res = await fetch('https://gbfs.urbansharing.com/molbubi.hu/station_status.json', { cache: 'no-store' });
        if (!res.ok) return;
        const data = await res.json();
        const stations = (data && data.data && data.data.stations) || [];
        _bubiLiveMap.clear();
        for (const s of stations) {
            _bubiLiveMap.set(String(s.station_id), {
                bikes: Number(s.num_bikes_available) || 0,
                docks: Number(s.num_docks_available) || 0
            });
        }

        let changed = false;
        for (const f of _campusPoisPoints) {
            if (f.properties && f.properties.poiType === 'bubi' && f.properties.bubiStationId) {
                const st = _bubiLiveMap.get(String(f.properties.bubiStationId));
                if (st) {
                    const isEmpty = st.bikes === 0;
                    if (f.properties.bubiEmpty !== isEmpty || f.properties.bubiBikes !== st.bikes) {
                        f.properties.bubiBikes = st.bikes;
                        f.properties.bubiDocks = st.docks;
                        f.properties.bubiEmpty = isEmpty;
                        changed = true;
                    }
                }
            }
        }
        if (changed && typeof map !== 'undefined' && map.getSource('campus-pois-points')) {
            map.getSource('campus-pois-points').setData({ type: 'FeatureCollection', features: _campusPoisPoints });
        }
    } catch (err) {
        console.warn('[MOL Bubi GBFS] Élő státusz hiba:', err);
    }
}

/**
 * Megnyitja a meglévő bottom sheetet egy kampusz POI-hoz (parkoló, biciklitároló, Bubi, BKK megálló).
 */
function clearSelectedCampusPoi() {
    if (typeof _cancelBkkRequest === 'function') _cancelBkkRequest();
    if (typeof map !== 'undefined' && map.getSource && map.getSource('campus-pois-selected')) {
        map.getSource('campus-pois-selected').setData({ type: 'FeatureCollection', features: [] });
    }
    const bs = document.getElementById('bottom-sheet');
    if (bs) bs.classList.remove('campus-poi-mode');
}

function openCampusPoiSheet(feature) {
    if (!feature || !feature.properties) return;
    const p = feature.properties;
    const coords = (feature.geometry && feature.geometry.type === 'Point') ? feature.geometry.coordinates : null;

    const typeLabels = {
        metro: _tPoi('poi.type.metro', 'Metróállomás (M4)'),
        tram: _tPoi('poi.type.tram', 'Villamosmegálló'),
        bus: _tPoi('poi.type.bus', 'Buszmegálló'),
        bubi: _tPoi('poi.type.bubi', 'MOL Bubi állomás')
    };

    const stLive = (p.poiType === 'bubi' && p.bubiStationId) ? _bubiLiveMap.get(String(p.bubiStationId)) : null;
    const poiFeature = {
        type: 'Feature',
        id: feature.id || p.id,
        properties: {
            ...p,
            name: p.name || typeLabels[p.poiType] || 'POI',
            level: '0',
            isCampusPoi: true,
            bubiEmpty: stLive ? (stLive.bikes === 0) : Boolean(p.bubiEmpty)
        },
        geometry: feature.geometry
    };

    // A kiválasztott POI nagyobb zoomon is látható maradjon
    if (typeof map !== 'undefined' && map.getSource && map.getSource('campus-pois-selected')) {
        map.getSource('campus-pois-selected').setData({ type: 'FeatureCollection', features: [poiFeature] });
    }

    // A meglévő openSheet(feature, skipFly=true) megnyitja a rendes bottom sheetet
    if (typeof openSheet === 'function') {
        openSheet(poiFeature, true);
    }

    // Szép flyTo a kiválasztott POI-ra
    if (coords && typeof map !== 'undefined' && map.flyTo) {
        map.flyTo({
            center: coords,
            zoom: Math.max(map.getZoom ? map.getZoom() : 16.5, 16.5),
            duration: 600,
            essential: true
        });
    }

    const bs = document.getElementById('bottom-sheet');
    if (bs) bs.classList.add('campus-poi-mode');

    const subEl = document.getElementById('sheet-sub');
    const dataCont = document.getElementById('room-data-container');
    const poiCont = document.getElementById('poi-details-container');
    const hoursRow = document.getElementById('poi-hours-row');
    const webRow = document.getElementById('poi-website-row');
    const bubiLiveEl = document.getElementById('poi-bubi-live');
    const bkkEl = document.getElementById('poi-bkk-departures');
    const noteEl = document.getElementById('room-note');
    const metaEl = dataCont ? dataCont.querySelector('.room-meta') : null;
    const galCont = document.getElementById('gallery-container');

    if (subEl) subEl.textContent = typeLabels[p.poiType] || '';
    if (hoursRow) hoursRow.style.display = 'none';
    if (webRow) webRow.style.display = 'none';
    if (noteEl) noteEl.style.display = 'none';
    if (galCont) galCont.style.display = 'none';
    if (metaEl) metaEl.style.display = 'none';
    if (bubiLiveEl) { bubiLiveEl.style.display = 'none'; bubiLiveEl.innerHTML = ''; }
    if (typeof _cancelBkkRequest === 'function') _cancelBkkRequest();
    if (bkkEl) { bkkEl.style.display = 'none'; bkkEl.innerHTML = ''; }

    // MOL Bubi egységes, színes státuszkártya
    if (p.poiType === 'bubi' && bubiLiveEl) {
        const bikes = stLive ? stLive.bikes : (typeof p.bubiBikes === 'number' ? p.bubiBikes : null);
        const docks = stLive ? stLive.docks : (typeof p.bubiDocks === 'number' ? p.bubiDocks : null);
        const total = (typeof bikes === 'number' && typeof docks === 'number' && (bikes + docks) > 0)
            ? (bikes + docks)
            : (Number(p.capacity) || 0);
        const pct = (typeof bikes === 'number' && total > 0) ? Math.min(100, Math.round((bikes / total) * 100)) : 0;
        const bikesDisplay = typeof bikes === 'number' ? bikes : '–';
        const docksDisplay = typeof docks === 'number' ? docks : '–';
        const isEmpty = bikes === 0;

        bubiLiveEl.innerHTML = `
            <div class="poi-bubi-card">
                <div class="poi-bubi-metrics">
                    <div class="poi-bubi-metric ${isEmpty ? 'is-empty' : 'is-bikes'}">
                        <span class="material-symbols-outlined poi-bubi-icon">pedal_bike</span>
                        <div class="poi-bubi-metric-text">
                            <span class="poi-bubi-num">${bikesDisplay}</span>
                            <span class="poi-bubi-lbl">${_tPoi('poi.bubi_bikes', 'szabad kerékpár')}</span>
                        </div>
                    </div>
                    <div class="poi-bubi-divider"></div>
                    <div class="poi-bubi-metric is-docks">
                        <span class="material-symbols-outlined poi-bubi-icon">local_parking</span>
                        <div class="poi-bubi-metric-text">
                            <span class="poi-bubi-num">${docksDisplay}</span>
                            <span class="poi-bubi-lbl">${_tPoi('poi.bubi_docks', 'szabad dokkoló')}</span>
                        </div>
                    </div>
                </div>
                <div class="poi-bubi-bar-track">
                    <div class="poi-bubi-bar-fill ${isEmpty ? 'is-empty' : ''}" style="width:${pct}%"></div>
                </div>
                ${total > 0 ? `<div class="poi-bubi-footer"><span class="poi-bubi-live-dot"></span><span>${_tPoi('poi.capacity', 'Kapacitás')}: ${total}</span></div>` : ''}
            </div>
        `;
        bubiLiveEl.style.display = 'block';
        refreshBubiLiveStatus(true);
    }

    // BKK FUTÁR élő indulások (on-demand kattintásra)
    if (['metro', 'tram', 'bus'].includes(p.poiType) && bkkEl && coords) {
        bkkEl.style.display = 'flex';
        _loadBkkDeparturesInto(bkkEl, coords[1], coords[0], p.poiType, p.name);
    }

    if (poiCont) poiCont.style.display = 'block';
    if (dataCont) dataCont.style.display = 'block';

    requestAnimationFrame(() => {
        if (typeof _sheetState !== 'undefined' && _sheetState === 'peek') {
            _sheetState = 'auto';
        }
        if (typeof syncSheetHeight === 'function') syncSheetHeight({ animate: true });
    });
}

let _bkkReqSeq = 0;
let _bkkAbort = null;

function _cancelBkkRequest() {
    _bkkReqSeq++;
    if (_bkkAbort) {
        try { _bkkAbort.abort(); } catch (_) {}
        _bkkAbort = null;
    }
}

async function _loadBkkDeparturesInto(container, lat, lon, poiType, stopName, force = false) {
    _cancelBkkRequest();
    const seq = _bkkReqSeq;
    const isCurrent = () => seq === _bkkReqSeq;

    const modeMap = { metro: 'SUBWAY', tram: 'TRAM', bus: 'BUS' };
    const mode = modeMap[poiType] || '';
    const cacheKey = `${lat.toFixed(4)}|${lon.toFixed(4)}|${mode}`;
    const bkkFallbackUrl = `https://go.bkk.hu/?lat=${lat.toFixed(5)}&lon=${lon.toFixed(5)}`;
    container.dataset.bkkKey = cacheKey;

    const renderFallback = (msg) => {
        if (!isCurrent()) return;
        container.innerHTML = `
            <div class="poi-bkk-fallback">
                <span>${escapeHTML(msg)}</span>
                <a href="${escapeHTML(bkkFallbackUrl)}" target="_blank" rel="noopener">BudapestGO ↗</a>
            </div>`;
    };

    const cached = _bkkCache.get(cacheKey);
    if (!force && cached && Date.now() - cached.ts < 25000) {
        _renderBkkGroups(container, cached.data, lat, lon, poiType, stopName, bkkFallbackUrl);
        return;
    }

    container.innerHTML = `<div class="poi-bkk-header"><span>${escapeHTML(_tPoi('poi.bkk_loading', 'Élő indulások betöltése...'))}</span></div>`;

    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    _bkkAbort = ctrl;

    try {
        const fetchOpts = { cache: 'no-store' };
        if (ctrl) fetchOpts.signal = ctrl.signal;
        const res = await fetch(`/api/bkk?lat=${lat.toFixed(6)}&lon=${lon.toFixed(6)}&mode=${mode}`, fetchOpts);
        if (!isCurrent()) return;
        if (!res.ok) {
            renderFallback(_tPoi('poi.bkk_unavailable', 'Élő indulások jelenleg nem elérhetők'));
            return;
        }
        const data = await res.json();
        if (!isCurrent()) return;
        _bkkCache.set(cacheKey, { ts: Date.now(), data });
        _renderBkkGroups(container, data, lat, lon, poiType, stopName, bkkFallbackUrl);
    } catch (e) {
        if (!isCurrent() || (e && e.name === 'AbortError')) return;
        renderFallback(_tPoi('poi.bkk_unavailable', 'Élő indulások jelenleg nem elérhetők'));
    } finally {
        if (_bkkAbort === ctrl) _bkkAbort = null;
    }
}

function _renderBkkGroups(container, data, lat, lon, poiType, stopName, fallbackUrl) {
    const safeFallbackUrl = escapeHTML(fallbackUrl);
    const syncHeight = () => {
        requestAnimationFrame(() => {
            if (typeof _sheetState !== 'undefined' && _sheetState === 'peek') {
                _sheetState = 'auto';
            }
            if (typeof syncSheetHeight === 'function') syncSheetHeight({ animate: true });
        });
    };

    if (!data || data.configured === false) {
        container.innerHTML = `
            <div class="poi-bkk-fallback">
                <span>${escapeHTML(_tPoi('poi.bkk_not_configured', 'Élő BKK menetrend (BudapestGO)'))}</span>
                <a href="${safeFallbackUrl}" target="_blank" rel="noopener">BudapestGO ↗</a>
            </div>`;
        syncHeight();
        return;
    }

    const departures = data.departures || [];
    if (departures.length === 0) {
        container.innerHTML = `
            <div class="poi-bkk-fallback">
                <span>${escapeHTML(_tPoi('poi.bkk_no_departures', 'Nincs közelgő indulás'))}</span>
                <a href="${safeFallbackUrl}" target="_blank" rel="noopener">BudapestGO ↗</a>
            </div>`;
        syncHeight();
        return;
    }

    const minUnit = _tPoi('poi.bkk_min_unit', 'perc');
    const nowText = _tPoi('poi.bkk_now', 'most');
    const hexColorRe = /^#[0-9a-fA-F]{3,8}$/;

    const rowsHtml = departures.map(d => {
        const defaultBg = d.type === 'TRAM' ? '#FFD800' : (d.type === 'SUBWAY' ? '#009B48' : '#009EE3');
        const defaultFg = d.type === 'TRAM' ? '#111111' : '#ffffff';
        const bg = (typeof d.color === 'string' && hexColorRe.test(d.color)) ? d.color : defaultBg;
        const fg = (typeof d.textColor === 'string' && hexColorRe.test(d.textColor)) ? d.textColor : defaultFg;
        const timeTxt = d.mins <= 0 ? nowText : `${d.mins} ${minUnit}`;
        const safeRoute = escapeHTML(d.routeShortName);
        const safeHeadsign = escapeHTML(d.headsign);
        const safeTime = escapeHTML(timeTxt);
        return `
            <div class="poi-bkk-row">
                <span class="poi-bkk-badge" style="background:${bg};color:${fg};">${safeRoute}</span>
                <span class="poi-bkk-headsign" title="${safeHeadsign}">→ ${safeHeadsign}</span>
                <span class="poi-bkk-times"><span class="${d.realtime ? 'poi-bkk-time-rt' : ''}">${safeTime}</span></span>
            </div>`;
    }).join('');

    container.innerHTML = `
        <div class="poi-bkk-header">
            <span>${escapeHTML(_tPoi('poi.bkk_departures_title', 'Következő indulások'))}</span>
            <button type="button" class="poi-bkk-refresh-btn" id="poi-bkk-refresh-btn">↻ ${escapeHTML(_tPoi('poi.refresh', 'Frissítés'))}</button>
        </div>
        ${rowsHtml}`;

    const btn = container.querySelector('#poi-bkk-refresh-btn');
    if (btn) {
        btn.addEventListener('click', () => _loadBkkDeparturesInto(container, lat, lon, poiType, stopName, true));
    }
    syncHeight();
}


// ============================================================================
// IN-APP REPORT / CROWDSOURCING (#5)
// ============================================================================

let _reportSelectedCategory = '';
let _reportContextCache = null;

function _extractFeatureCoords(feature) {
    if (!feature) return '';
    const p = feature.properties || {};
    if (Number.isFinite(p._lat) && Number.isFinite(p._lng)) {
        return `${Number(p._lat).toFixed(6)}, ${Number(p._lng).toFixed(6)}`;
    }
    const g = feature.geometry;
    if (!g || !g.coordinates) return '';
    try {
        if (g.type === 'Point' && g.coordinates.length >= 2) {
            return `${Number(g.coordinates[1]).toFixed(6)}, ${Number(g.coordinates[0]).toFixed(6)}`;
        }
        if (typeof turf !== 'undefined' && typeof turf.centerOfMass === 'function') {
            const c = turf.centerOfMass(feature);
            if (c && c.geometry && c.geometry.coordinates) {
                return `${Number(c.geometry.coordinates[1]).toFixed(6)}, ${Number(c.geometry.coordinates[0]).toFixed(6)}`;
            }
        }
    } catch (_) {
        // Fallback below
    }
    return '';
}

function collectReportContext() {
    const feature = typeof selectedFeature !== 'undefined' ? selectedFeature : null;
    const p = (feature && feature.properties) || {};
    const isCustomPin = Boolean(feature && (feature._isCustomPin || p._isCustomPin));
    const isCampusPoi = Boolean(feature && (p.isCampusPoi || feature.isCampusPoi));
    const isBuilding = Boolean(feature && (p._isBuilding || p._isCampusOverview || p.room === 'building' || p.building || feature._isBuilding));

    let type = 'Terem';
    if (isCustomPin) type = 'Új pont (egyéni koordináta)';
    else if (isCampusPoi) type = 'POI';
    else if (isBuilding) type = 'Épület';

    const titleEl = document.getElementById('sheet-title');
    const name = (titleEl && titleEl.textContent ? titleEl.textContent.trim() : '')
        || p.name || p.ref || (isCustomPin ? 'Egyéni pont' : 'Ismeretlen');

    let location = 'Kültér';
    if (isBuilding) {
        const bKey = (p._buildingKey || p.code || p.ref || p.key || '').toUpperCase();
        location = bKey ? `${bKey} épület` : 'BME Kampusz';
    } else if (!isCampusPoi && typeof currentBuildingKey !== 'undefined' && currentBuildingKey && currentBuildingKey !== 'CAMPUS') {
        const lvl = (p.level !== undefined && p.level !== null && String(p.level) !== '')
            ? String(p.level)
            : (typeof currentLevel !== 'undefined' && currentLevel !== null ? String(currentLevel) : '');
        location = lvl ? `${currentBuildingKey} épület, ${lvl}. emelet` : `${currentBuildingKey} épület`;
    }

    const coords = _extractFeatureCoords(feature);
    const link = feature ? buildFeatureShareUrl(feature) : window.location.href;

    return { isCustomPin, type, name, location, coords, link };
}

function openReportModal() {
    const modal = document.getElementById('report-modal');
    if (!modal) return;

    _reportContextCache = collectReportContext();

    const ctxTextEl = document.getElementById('report-context-text');
    if (ctxTextEl) {
        const parts = [_reportContextCache.name];
        if (_reportContextCache.isCustomPin && _reportContextCache.coords) {
            parts.push(_reportContextCache.coords);
        } else if (_reportContextCache.location) {
            parts.push(_reportContextCache.location);
        }
        ctxTextEl.textContent = parts.filter(Boolean).join(' · ');
    }

    const chipsContainer = document.getElementById('report-category-chips');
    if (chipsContainer) {
        const categories = _reportContextCache.isCustomPin
            ? [
                { key: 'report.cat_new_point', value: 'Új pont javaslata', fallback: 'Új pont javaslata' },
                { key: 'report.cat_map_error', value: 'Térképhiba', fallback: 'Térképhiba' },
                { key: 'report.cat_other', value: 'Egyéb', fallback: 'Egyéb' }
            ]
            : [
                { key: 'report.cat_wrong_data', value: 'Hibás adat', fallback: 'Hibás adat' },
                { key: 'report.cat_wrong_location', value: 'Rossz helyen van', fallback: 'Rossz helyen van' },
                { key: 'report.cat_missing_info', value: 'Hiányzó infó', fallback: 'Hiányzó infó' },
                { key: 'report.cat_other', value: 'Egyéb', fallback: 'Egyéb' }
            ];

        _reportSelectedCategory = categories[0].value;
        chipsContainer.innerHTML = '';
        categories.forEach((cat, idx) => {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'report-chip' + (idx === 0 ? ' active' : '');
            btn.setAttribute('role', 'radio');
            btn.setAttribute('aria-checked', idx === 0 ? 'true' : 'false');
            btn.textContent = typeof t === 'function' ? t(cat.key) : cat.fallback;
            btn.addEventListener('click', () => {
                _reportSelectedCategory = cat.value;
                chipsContainer.querySelectorAll('.report-chip').forEach((el) => {
                    el.classList.remove('active');
                    el.setAttribute('aria-checked', 'false');
                });
                btn.classList.add('active');
                btn.setAttribute('aria-checked', 'true');
            });
            chipsContainer.appendChild(btn);
        });
    }

    const errEl = document.getElementById('report-error');
    if (errEl) {
        errEl.style.display = 'none';
        errEl.textContent = '';
    }

    const submitBtn = document.getElementById('btn-report-submit');
    const submitLabel = document.getElementById('btn-report-submit-label');
    if (submitBtn) submitBtn.disabled = false;
    if (submitLabel) {
        submitLabel.textContent = typeof t === 'function' ? t('report.submit') : 'Küldés';
    }

    modal.classList.add('visible');
    if (typeof dismissAnnouncementPill === 'function') dismissAnnouncementPill();
}

function closeReportModal() {
    const modal = document.getElementById('report-modal');
    if (modal) modal.classList.remove('visible');
}

async function submitReport() {
    const textarea = document.getElementById('report-message');
    const honeypot = document.getElementById('report-honeypot');
    const errEl = document.getElementById('report-error');
    const submitBtn = document.getElementById('btn-report-submit');
    const submitLabel = document.getElementById('btn-report-submit-label');

    const message = textarea ? textarea.value.trim() : '';
    if (message.length < 3) {
        if (errEl) {
            errEl.textContent = typeof t === 'function' ? t('report.error_too_short') : 'Kérlek, írj legalább 3 karaktert!';
            errEl.style.display = 'block';
        }
        if (textarea) textarea.focus();
        return;
    }

    if (errEl) {
        errEl.style.display = 'none';
        errEl.textContent = '';
    }

    if (submitBtn) submitBtn.disabled = true;
    if (submitLabel) {
        submitLabel.textContent = typeof t === 'function' ? t('report.submitting') : 'Küldés...';
    }

    const ctx = _reportContextCache || collectReportContext();

    try {
        const res = await fetch('/api/report', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                type: ctx.type,
                category: _reportSelectedCategory || 'Egyéb',
                name: ctx.name,
                location: ctx.location,
                coords: ctx.coords,
                link: ctx.link,
                message,
                website: honeypot ? honeypot.value : ''
            })
        });

        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.ok) {
            throw new Error(data.error || `HTTP ${res.status}`);
        }

        if (textarea) textarea.value = '';
        if (honeypot) honeypot.value = '';
        closeReportModal();
        if (typeof showToast === 'function') {
            showToast(typeof t === 'function' ? t('report.success') : 'Köszönjük, a jelentést elküldtük!');
        }
    } catch (_) {
        if (errEl) {
            errEl.textContent = typeof t === 'function' ? t('report.error_failed') : 'Nem sikerült elküldeni. Kérlek, próbáld újra később!';
            errEl.style.display = 'block';
        }
    } finally {
        if (submitBtn) submitBtn.disabled = false;
        if (submitLabel) {
            submitLabel.textContent = typeof t === 'function' ? t('report.submit') : 'Küldés';
        }
    }
}

document.addEventListener('DOMContentLoaded', () => {
    const reportModal = document.getElementById('report-modal');
    if (reportModal) {
        reportModal.addEventListener('click', (e) => {
            if (e.target === reportModal) closeReportModal();
        });
    }
});

document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
        const reportModal = document.getElementById('report-modal');
        if (reportModal && reportModal.classList.contains('visible')) {
            closeReportModal();
        }
    }
});

// === SEASONAL THEME ENGINE ===

const SEASONAL_STORAGE_KEY = 'bmemap_seasonal_enabled';

function renderWinterSearchOverlay(container) {
    container.innerHTML = `
        <svg class="winter-frost-defs" width="0" height="0" focusable="false" aria-hidden="true">
            <defs>
                <filter id="winter-frost-noise" x="0%" y="0%" width="100%" height="100%">
                    <feTurbulence type="fractalNoise" baseFrequency="0.72" numOctaves="4" seed="7" result="noise" />
                    <feColorMatrix type="matrix" values="
                        0 0 0 0 0.88
                        0 0 0 0 0.96
                        0 0 0 0 1
                        0 0 0 0.72 0" in="noise" result="coloredNoise" />
                </filter>
                <linearGradient id="winter-snow-grad" x1="0%" y1="0%" x2="0%" y2="100%">
                    <stop offset="0%" stop-color="#ffffff" stop-opacity="0.98" />
                    <stop offset="65%" stop-color="#e0f2fe" stop-opacity="0.9" />
                    <stop offset="100%" stop-color="#bae6fd" stop-opacity="0.38" />
                </linearGradient>
            </defs>
        </svg>
        <div class="winter-frost-edge">
            <div class="winter-frost-grain"></div>
        </div>
        <svg class="winter-snow-cap" viewBox="0 0 360 18" preserveAspectRatio="none" focusable="false">
            <path d="M22,15 C34,6 52,10 74,5 C102,0 128,8 164,3 C198,-1 230,8 262,4 C288,1 312,6 338,15 C330,17 314,16 296,15 C266,14 234,16 196,15 C154,14 114,16 74,15 C50,15 32,17 22,15 Z" fill="url(#winter-snow-grad)" />
        </svg>
    `;
}

const SEASONAL_THEMES = [
    {
        id: 'winter',
        start: { month: 12, day: 1 },
        end: { month: 2, day: 28 },
        titleKey: 'settings.seasonal_winter_title',
        hintKey: 'settings.seasonal_winter_hint',
        renderSearchOverlay: renderWinterSearchOverlay
    }
];

function isDateInSeasonRange(month, day, start, end) {
    const current = month * 100 + day;
    const s = start.month * 100 + start.day;
    const e = end.month * 100 + end.day;
    if (s <= e) {
        return current >= s && current <= e;
    }
    return current >= s || current <= e;
}

function getActiveSeasonalTheme(now = new Date()) {
    try {
        const params = new URLSearchParams(window.location.search);
        const forced = params.get('season');
        if (forced === 'none' || forced === 'off') return null;
        if (forced) {
            const match = SEASONAL_THEMES.find((s) => s.id === forced);
            if (match) return match;
        }
    } catch (_) {}

    const month = now.getMonth() + 1;
    const day = now.getDate();
    return SEASONAL_THEMES.find((s) => isDateInSeasonRange(month, day, s.start, s.end)) || null;
}

function isSeasonalThemeEnabled() {
    try {
        return localStorage.getItem(SEASONAL_STORAGE_KEY) !== 'false';
    } catch (_) {
        return true;
    }
}

function updateSeasonalSettingsUI(season) {
    const section = document.getElementById('seasonal-toggle-section');
    if (!section) return;

    if (!season) {
        section.style.display = 'none';
        return;
    }

    section.style.display = '';
    const titleEl = document.getElementById('seasonal-toggle-title');
    const hintEl = document.getElementById('seasonal-toggle-hint');
    const ariaEl = document.getElementById('seasonal-toggle-aria');
    const checkbox = document.getElementById('toggle-seasonal-theme');

    if (titleEl) {
        titleEl.setAttribute('data-i18n', season.titleKey);
        if (typeof t === 'function') titleEl.textContent = t(season.titleKey);
    }
    if (hintEl) {
        hintEl.setAttribute('data-i18n', season.hintKey);
        if (typeof t === 'function') hintEl.textContent = t(season.hintKey);
    }
    if (ariaEl) {
        ariaEl.setAttribute('data-i18n-aria', season.titleKey);
        if (typeof t === 'function') ariaEl.setAttribute('aria-label', t(season.titleKey));
    }
    if (checkbox) {
        checkbox.checked = isSeasonalThemeEnabled();
    }
}

function applySeasonalTheme() {
    const season = getActiveSeasonalTheme();
    updateSeasonalSettingsUI(season);

    const overlay = document.getElementById('search-seasonal-overlay');
    const selectTrigger = document.querySelector('.select-trigger');
    if (!season || !isSeasonalThemeEnabled()) {
        delete document.body.dataset.season;
        if (overlay) {
            overlay.innerHTML = '';
            delete overlay.dataset.renderedSeason;
        }
        if (selectTrigger) {
            const oldGrain = selectTrigger.querySelector('.select-seasonal-grain');
            if (oldGrain) oldGrain.remove();
        }
        return;
    }

    document.body.dataset.season = season.id;
    if (overlay && overlay.dataset.renderedSeason !== season.id && typeof season.renderSearchOverlay === 'function') {
        season.renderSearchOverlay(overlay);
        overlay.dataset.renderedSeason = season.id;
    }
    if (season.id === 'winter' && selectTrigger && !selectTrigger.querySelector('.select-seasonal-grain')) {
        const grain = document.createElement('span');
        grain.className = 'select-seasonal-grain';
        grain.setAttribute('aria-hidden', 'true');
        selectTrigger.appendChild(grain);
    }
}

function setSeasonalThemeMode(enabled) {
    try {
        localStorage.setItem(SEASONAL_STORAGE_KEY, enabled ? 'true' : 'false');
    } catch (_) {}
    applySeasonalTheme();
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', applySeasonalTheme);
} else {
    applySeasonalTheme();
}
