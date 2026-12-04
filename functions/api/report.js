/**
 * Cloudflare Pages Function: /api/report
 * Submits in-app error reports and crowdsourced new-point suggestions to Google Forms.
 */

const GOOGLE_FORM_RESPONSE_URL =
    'https://docs.google.com/forms/d/e/1FAIpQLSdOHjgLcbgvNtyaWE3CKs0n4YFqEAmEu99cat3SqdKqDoQToA/formResponse';

const ENTRY_MAP = {
    type: 'entry.2080990731',
    category: 'entry.752450454',
    name: 'entry.88500971',
    location: 'entry.311724641',
    coords: 'entry.1995182178',
    link: 'entry.856865222',
    message: 'entry.1872747326'
};

const CORS_HEADERS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Content-Type': 'application/json; charset=utf-8'
};

function sanitizeField(val, maxLen = 500) {
    if (typeof val !== 'string') return '';
    return val.trim().slice(0, maxLen);
}

export async function onRequestOptions() {
    return new Response(null, {
        status: 204,
        headers: CORS_HEADERS
    });
}

export async function onRequestPost(context) {
    let body;
    try {
        body = await context.request.json();
    } catch {
        return new Response(JSON.stringify({ ok: false, error: 'Invalid JSON payload' }), {
            status: 400,
            headers: CORS_HEADERS
        });
    }

    if (!body || typeof body !== 'object') {
        return new Response(JSON.stringify({ ok: false, error: 'Invalid request body' }), {
            status: 400,
            headers: CORS_HEADERS
        });
    }

    // Honeypot check: silently accept to avoid tipping off bots
    if (typeof body.website === 'string' && body.website.trim().length > 0) {
        return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: CORS_HEADERS
        });
    }

    const message = sanitizeField(body.message, 2000);
    if (message.length < 3) {
        return new Response(JSON.stringify({ ok: false, error: 'Message too short' }), {
            status: 400,
            headers: CORS_HEADERS
        });
    }

    const formData = new URLSearchParams();
    formData.set(ENTRY_MAP.type, sanitizeField(body.type, 120));
    formData.set(ENTRY_MAP.category, sanitizeField(body.category, 120));
    formData.set(ENTRY_MAP.name, sanitizeField(body.name, 200));
    formData.set(ENTRY_MAP.location, sanitizeField(body.location, 200));
    formData.set(ENTRY_MAP.coords, sanitizeField(body.coords, 80));
    formData.set(ENTRY_MAP.link, sanitizeField(body.link, 1000));
    formData.set(ENTRY_MAP.message, message);

    try {
        const res = await fetch(GOOGLE_FORM_RESPONSE_URL, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8'
            },
            body: formData.toString()
        });

        if (!res.ok) {
            return new Response(
                JSON.stringify({ ok: false, error: `Upstream HTTP ${res.status}` }),
                { status: 502, headers: CORS_HEADERS }
            );
        }

        return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: CORS_HEADERS
        });
    } catch (err) {
        return new Response(
            JSON.stringify({ ok: false, error: err && err.message ? err.message : 'Network error' }),
            { status: 502, headers: CORS_HEADERS }
        );
    }
}
