/**
 * Reference Cloudflare Worker + R2 signer for EncryptedCloudStore.
 *
 * Implements:
 *   POST /api/cloud/sign-put    -> returns short-lived signed PUT URL
 *   POST /api/cloud/sign-get    -> returns short-lived signed GET/HEAD URL
 *   POST /api/cloud/sign-delete -> returns short-lived signed DELETE URL
 *   PUT/GET/HEAD/DELETE /api/cloud/object -> verifies HMAC token and streams R2 ciphertext
 *
 * Bindings / secrets required in wrangler.toml / Dashboard:
 *   - MESHSTORE_BUCKET (R2 bucket binding)
 *   - SIGNING_SECRET   (random secret string for HMAC-SHA256 URL signing)
 *   - AUTH_TOKEN       (optional bearer token to restrict who can request signed URLs)
 *   - ALLOWED_ORIGIN   (optional CORS origin; defaults to '*')
 *
 * Zero-knowledge: R2 only ever receives and returns opaque AES-256-GCM ciphertext.
 */

const URL_TTL_SECONDS = 300;
const encoder = new TextEncoder();

function corsHeaders(env) {
  return {
    'Access-Control-Allow-Origin': env.ALLOWED_ORIGIN || '*',
    'Access-Control-Allow-Methods': 'GET, HEAD, PUT, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400',
  };
}

function jsonResponse(body, status, env) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...corsHeaders(env) },
  });
}

function isValidKey(key) {
  return (
    typeof key === 'string' &&
    key.length > 0 &&
    key.length <= 512 &&
    !key.startsWith('/') &&
    !key.includes('..')
  );
}

function toHex(buffer) {
  return Array.from(new Uint8Array(buffer), (b) => b.toString(16).padStart(2, '0')).join('');
}

async function hmacSign(secret, message) {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  return toHex(await crypto.subtle.sign('HMAC', key, encoder.encode(message)));
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function isAuthorized(request, env) {
  if (!env.AUTH_TOKEN) return true;
  const header = request.headers.get('Authorization') || '';
  const expected = `Bearer ${env.AUTH_TOKEN}`;
  return timingSafeEqual(header, expected);
}

async function buildSignedUrl(requestUrl, env, key, method) {
  const exp = Math.floor(Date.now() / 1000) + URL_TTL_SECONDS;
  const sig = await hmacSign(env.SIGNING_SECRET, `${method}:${key}:${exp}`);
  const url = new URL('/api/cloud/object', requestUrl.origin);
  url.searchParams.set('key', key);
  url.searchParams.set('method', method);
  url.searchParams.set('exp', String(exp));
  url.searchParams.set('sig', sig);
  return { url: url.toString(), method, expiresAt: exp };
}

async function handleSign(request, env, allowedMethods) {
  if (!isAuthorized(request, env)) {
    return jsonResponse({ error: 'Unauthorized' }, 401, env);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: 'Invalid JSON body' }, 400, env);
  }

  const key = body?.key;
  const method = (body?.method || allowedMethods[0]).toUpperCase();

  if (!isValidKey(key)) {
    return jsonResponse({ error: 'Invalid object key' }, 400, env);
  }
  if (!allowedMethods.includes(method)) {
    return jsonResponse({ error: `Method ${method} not allowed for this endpoint` }, 405, env);
  }

  const signed = await buildSignedUrl(new URL(request.url), env, key, method);
  return jsonResponse(signed, 200, env);
}

async function handleObject(request, env) {
  const url = new URL(request.url);
  const key = url.searchParams.get('key');
  const signedMethod = url.searchParams.get('method');
  const exp = Number(url.searchParams.get('exp'));
  const sig = url.searchParams.get('sig') || '';

  if (!isValidKey(key) || !signedMethod || !Number.isFinite(exp)) {
    return jsonResponse({ error: 'Missing or invalid signature parameters' }, 400, env);
  }
  if (request.method !== signedMethod) {
    return jsonResponse({ error: 'HTTP method mismatch' }, 403, env);
  }
  if (Math.floor(Date.now() / 1000) > exp) {
    return jsonResponse({ error: 'Signed URL expired' }, 403, env);
  }

  const expectedSig = await hmacSign(env.SIGNING_SECRET, `${signedMethod}:${key}:${exp}`);
  if (!timingSafeEqual(sig, expectedSig)) {
    return jsonResponse({ error: 'Invalid signature' }, 403, env);
  }

  const headers = corsHeaders(env);

  if (request.method === 'PUT') {
    await env.MESHSTORE_BUCKET.put(key, request.body, {
      httpMetadata: { contentType: 'application/octet-stream' },
    });
    return new Response(null, { status: 204, headers });
  }

  if (request.method === 'HEAD') {
    const obj = await env.MESHSTORE_BUCKET.head(key);
    if (!obj) return new Response(null, { status: 404, headers });
    return new Response(null, {
      status: 200,
      headers: {
        ...headers,
        'Content-Length': String(obj.size),
        'Content-Type': 'application/octet-stream',
      },
    });
  }

  if (request.method === 'GET') {
    const obj = await env.MESHSTORE_BUCKET.get(key);
    if (!obj) return new Response(null, { status: 404, headers });
    return new Response(obj.body, {
      status: 200,
      headers: {
        ...headers,
        'Content-Type': 'application/octet-stream',
      },
    });
  }

  if (request.method === 'DELETE') {
    await env.MESHSTORE_BUCKET.delete(key);
    return new Response(null, { status: 204, headers });
  }

  return jsonResponse({ error: 'Method not allowed' }, 405, env);
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(env) });
    }

    const { pathname } = new URL(request.url);

    if (request.method === 'POST' && pathname === '/api/cloud/sign-put') {
      return handleSign(request, env, ['PUT']);
    }
    if (request.method === 'POST' && pathname === '/api/cloud/sign-get') {
      return handleSign(request, env, ['GET', 'HEAD']);
    }
    if (request.method === 'POST' && pathname === '/api/cloud/sign-delete') {
      return handleSign(request, env, ['DELETE']);
    }
    if (pathname === '/api/cloud/object') {
      return handleObject(request, env);
    }

    return jsonResponse({ error: 'Not found' }, 404, env);
  },
};
