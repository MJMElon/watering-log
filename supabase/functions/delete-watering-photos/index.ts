// Edge Function: delete-watering-photos
// Called by the watering_logs_photo_hook trigger (shared/RUN_ME_watering_hook_new_key.sql
// in mjm-ai-system) when a watering_logs row is deleted. Removes the start and
// end photo files from the watering-photos bucket.
//
// It is deployed with verify_jwt OFF and checks the caller itself: the new
// secret key is not a JWT, so the platform check cannot read it. Only a
// request carrying the project secret key (new, on apikey; or the legacy
// service_role key, on Authorization) may delete anything.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const BUCKET = 'watering-photos';

function newSecret(): string {
  try { return String((JSON.parse(Deno.env.get('SUPABASE_SECRET_KEYS') || '{}') || {})['default'] || ''); }
  catch (_) { return ''; }
}
function secretKey(): string {
  return newSecret() || Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '';
}
// The key the caller presented: apikey first, else a Bearer token.
function presentedKey(req: Request): string {
  const api = req.headers.get('apikey') || '';
  if (api) return api;
  const auth = req.headers.get('Authorization') || '';
  return auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : '';
}

// True when the caller holds a secret key. A key the function itself was
// given is accepted at once; any other is put to Auth with an admin-only
// question, which only a secret (or legacy service_role) key can answer.
// That is what tells a secret key from the publishable one, which is public.
async function carriesSecret(req: Request): Promise<boolean> {
  const got = presentedKey(req);
  if (!got) return false;
  const known = [newSecret(), Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || ''].filter((k) => k.length > 0);
  if (known.includes(got)) return true;
  if (got.startsWith('sb_publishable_')) return false;
  const headers: Record<string, string> = { apikey: got };
  if (got.startsWith('eyJ')) headers['Authorization'] = 'Bearer ' + got;
  try {
    const r = await fetch(Deno.env.get('SUPABASE_URL') + '/auth/v1/admin/users?page=1&per_page=1', { headers });
    return r.ok;
  } catch (_) {
    return false;
  }
}

// https://<ref>.supabase.co/storage/v1/object/public/watering-photos/folder/file.jpg -> folder/file.jpg
function extractPath(url: string | null): string | null {
  if (!url) return null;
  const marker = `/object/public/${BUCKET}/`;
  const idx = url.indexOf(marker);
  if (idx === -1) return null;
  return decodeURIComponent(url.slice(idx + marker.length));
}

Deno.serve(async (req) => {
  if (!(await carriesSecret(req))) {
    return new Response(JSON.stringify({ error: 'not allowed' }), { status: 401 });
  }
  try {
    const payload = await req.json();
    const row = payload?.old_record ?? payload?.record;
    if (!row) {
      return new Response(JSON.stringify({ skipped: 'no row in payload' }), { status: 200 });
    }
    const paths = [extractPath(row.start_photo_url), extractPath(row.end_photo_url)]
      .filter((p): p is string => !!p);
    if (paths.length === 0) {
      return new Response(JSON.stringify({ skipped: 'no photo paths' }), { status: 200 });
    }
    const supabase = createClient(Deno.env.get('SUPABASE_URL')!, secretKey());
    const { data, error } = await supabase.storage.from(BUCKET).remove(paths);
    if (error) {
      console.error('storage remove failed:', error);
      return new Response(JSON.stringify({ error: error.message, paths }), { status: 500 });
    }
    return new Response(JSON.stringify({ removed: data?.length ?? 0, paths }), { status: 200 });
  } catch (e) {
    console.error('handler error:', e);
    return new Response(JSON.stringify({ error: String(e) }), { status: 500 });
  }
});
