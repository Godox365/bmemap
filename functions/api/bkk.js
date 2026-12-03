/**
 * Cloudflare Pages Function: /api/bkk
 * Proxies BKK FUTÁR (BudapestGO) real-time departures with server-side API key & short caching.
 *
 * Environment variable required in Cloudflare Pages:
 *   BKK_API_KEY (Secret)
 *
 * Query params:
 *   lat   - latitude (required)
 *   lon   - longitude (required)
 *   mode  - optional filter: SUBWAY | TRAM | BUS
 *   radius - optional search radius in meters (default 140, max 250)
 */
export async function onRequestGet(context) {
    const corsHeaders = {
        'Access-Control-Allow-Origin': '*',
        'Content-Type': 'application/json; charset=utf-8'
    };

    const apiKey = context.env && context.env.BKK_API_KEY;
    if (!apiKey) {
        return new Response(JSON.stringify({
            configured: false,
            groups: []
        }), {
            status: 200,
            headers: { ...corsHeaders, 'Cache-Control': 'public, max-age=60' }
        });
    }

    const url = new URL(context.request.url);
    const lat = parseFloat(url.searchParams.get('lat'));
    const lon = parseFloat(url.searchParams.get('lon'));
    const mode = (url.searchParams.get('mode') || '').toUpperCase().trim();
    const radius = Math.min(250, Math.max(50, parseInt(url.searchParams.get('radius') || '140', 10) || 140));

    if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
        return new Response(JSON.stringify({ error: 'Missing or invalid lat/lon' }), {
            status: 400,
            headers: corsHeaders
        });
    }

    // Restrict to BME campus vicinity to prevent abuse
    if (lat < 47.460 || lat > 47.495 || lon < 19.040 || lon > 19.075) {
        return new Response(JSON.stringify({ error: 'Coordinates outside campus area' }), {
            status: 400,
            headers: corsHeaders
        });
    }

    const bkkUrl = new URL('https://futar.bkk.hu/api/query/v1/ws/otp/api/where/arrivals-and-departures-for-location.json');
    bkkUrl.searchParams.set('version', '3');
    bkkUrl.searchParams.set('includeReferences', 'routes,trips');
    bkkUrl.searchParams.set('lat', lat.toFixed(6));
    bkkUrl.searchParams.set('lon', lon.toFixed(6));
    bkkUrl.searchParams.set('radius', String(radius));
    bkkUrl.searchParams.set('minutesBefore', '0');
    bkkUrl.searchParams.set('minutesAfter', '45');
    bkkUrl.searchParams.set('onlyDepartures', 'true');
    bkkUrl.searchParams.set('limit', '60');
    bkkUrl.searchParams.set('key', apiKey);

    try {
        const res = await fetch(bkkUrl.toString(), {
            headers: { 'Accept': 'application/json' },
            cf: { cacheTtl: 20, cacheEverything: true }
        });
        if (!res.ok) {
            return new Response(JSON.stringify({ configured: true, error: `BKK HTTP ${res.status}`, groups: [] }), {
                status: 502,
                headers: corsHeaders
            });
        }

        const payload = await res.json();
        const nowSec = Math.floor((payload.currentTime || Date.now()) / 1000);
        const dataObj = payload.data || {};
        const refs = dataObj.references || {};
        const trips = refs.trips || {};
        const routes = refs.routes || {};

        // arrivals-and-departures-for-location returns data.list (grouped by route/headsign with stopTimes[]),
        // while arrivals-and-departures-for-stop returns data.entry.stopTimes[]. Support both!
        const rawStopTimes = [];
        if (Array.isArray(dataObj.list)) {
            for (const item of dataObj.list) {
                if (Array.isArray(item.stopTimes)) {
                    for (const st of item.stopTimes) {
                        rawStopTimes.push({
                            ...st,
                            _routeId: st.routeId || item.routeId,
                            _headsign: st.stopHeadsign || item.headsign
                        });
                    }
                } else if (item.tripId || item.departureTime || item.predictedDepartureTime) {
                    rawStopTimes.push(item);
                }
            }
        }
        if (dataObj.entry && Array.isArray(dataObj.entry.stopTimes)) {
            rawStopTimes.push(...dataObj.entry.stopTimes);
        }

        const groupMap = new Map();

        for (const st of rawStopTimes) {
            const trip = st.tripId ? trips[st.tripId] : null;
            const routeId = (trip && trip.routeId) || st._routeId || st.routeId;
            const route = routeId ? routes[routeId] : null;
            if (!route) continue;

            const routeType = String(route.type || '').toUpperCase();
            if (mode && routeType !== mode) {
                if (!(mode === 'BUS' && (routeType === 'TROLLEYBUS' || routeType === 'NIGHT_BUS'))) {
                    continue;
                }
            }

            const depEpoch = st.predictedDepartureTime || st.departureTime || st.predictedArrivalTime || st.arrivalTime;
            if (!depEpoch) continue;
            const mins = Math.max(0, Math.round((depEpoch - nowSec) / 60));
            const headsign = st._headsign || st.stopHeadsign || (trip && trip.tripHeadsign) || '';
            const shortName = route.shortName || route.id || '?';
            const key = `${shortName}|${headsign}`;

            if (!groupMap.has(key)) {
                groupMap.set(key, {
                    routeShortName: shortName,
                    headsign,
                    type: routeType,
                    color: route.color ? `#${route.color}` : null,
                    textColor: route.textColor ? `#${route.textColor}` : null,
                    departures: []
                });
            }
            const g = groupMap.get(key);
            if (g.departures.length < 3) {
                g.departures.push({
                    mins,
                    realtime: Boolean(st.predictedDepartureTime || st.predictedArrivalTime)
                });
            }
        }

        const groups = [...groupMap.values()]
            .sort((a, b) => {
                const aMin = a.departures[0] ? a.departures[0].mins : 999;
                const bMin = b.departures[0] ? b.departures[0].mins : 999;
                return aMin - bMin;
            })
            .slice(0, 12);

        return new Response(JSON.stringify({
            configured: true,
            updatedAt: nowSec * 1000,
            groups
        }), {
            status: 200,
            headers: { ...corsHeaders, 'Cache-Control': 'public, max-age=20' }
        });
    } catch (err) {
        return new Response(JSON.stringify({ configured: true, error: err.message, groups: [] }), {
            status: 502,
            headers: corsHeaders
        });
    }
}
