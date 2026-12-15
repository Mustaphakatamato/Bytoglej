import { NextResponse } from 'next/server';
import { createServerClient } from '@/lib/supabase-server';

// Rate limiting til offentlige og dyre endpoints (AI-kald, mails, uploads).
//
// Primært: tæller i Supabase via RPC'en rate_limit_hit (migration
// 20261215_rate_limits.sql), så grænsen gælder på tværs af alle Vercel-
// instanser. Fallback: en simpel tæller i hukommelsen pr. instans, hvis
// migrationen ikke er kørt eller databasen ikke svarer. Fallback'et er
// svagere (hver instans tæller for sig), men stopper stadig de groveste
// misbrugsforsøg i stedet for at lukke alt op.

const memory = new Map();

function memoryHit(key, windowSeconds, max) {
  const now = Date.now();
  const windowStart = Math.floor(now / (windowSeconds * 1000));
  const memKey = `${key}|${windowStart}`;
  const hits = (memory.get(memKey) || 0) + 1;
  memory.set(memKey, hits);
  if (memory.size > 5000) {
    for (const k of memory.keys()) {
      if (!k.endsWith(`|${windowStart}`)) memory.delete(k);
    }
  }
  return hits <= max;
}

let warnedMissingRpc = false;

// Returnerer true hvis kaldet er inden for grænsen.
export async function rateLimitHit(key, { windowSeconds, max }) {
  try {
    const supa = createServerClient();
    const { data, error } = await supa.rpc('rate_limit_hit', {
      p_key: key, p_window_seconds: windowSeconds, p_max: max,
    });
    if (error) throw error;
    return data === true;
  } catch (e) {
    if (!warnedMissingRpc) {
      warnedMissingRpc = true;
      console.error('[rate-limit] DB-tæller utilgængelig, bruger hukommelse. Er 20261215_rate_limits.sql kørt?', e?.message);
    }
    return memoryHit(key, windowSeconds, max);
  }
}

// Kalderens IP. På Vercel sættes x-real-ip / x-forwarded-for af platformen.
export function clientIp(req) {
  return req.headers.get('x-real-ip')
    || req.headers.get('x-forwarded-for')?.split(',')[0]?.trim()
    || 'unknown';
}

// Tjekker en eller flere grænser. Returnerer et 429-svar hvis en af dem er
// overskredet, ellers null.
export async function enforceRateLimits(limits) {
  for (const { key, windowSeconds, max } of limits) {
    if (!(await rateLimitHit(key, { windowSeconds, max }))) {
      return NextResponse.json(
        { error: 'For mange forespørgsler. Vent lidt og prøv igen.' },
        { status: 429, headers: { 'Retry-After': String(windowSeconds) } },
      );
    }
  }
  return null;
}
