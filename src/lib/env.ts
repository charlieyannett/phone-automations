// Server-only configuration. Secrets live in .env.local (gitignored) locally
// and in Vercel project environment variables in production.

function requireEnv(key: string) {
  const value = process.env[key];
  if (!value) {
    throw new Error(`Missing required environment variable: ${key}`);
  }
  return value;
}

export function getSupabaseUrl() {
  return requireEnv("NEXT_PUBLIC_SUPABASE_URL");
}

export function getSupabaseAnonKey() {
  return requireEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY");
}

export function getSupabaseServiceRoleKey() {
  return requireEnv("SUPABASE_SERVICE_ROLE_KEY");
}

export function getTwilioConfig() {
  const accountSid = process.env.TWILIO_ACCOUNT_SID;
  const authToken = process.env.TWILIO_AUTH_TOKEN;

  if (!accountSid || !authToken) {
    return null;
  }

  return { accountSid, authToken };
}

/** Optional override for the public URL Twilio uses to reach this app. */
export function getPublicBaseUrlOverride() {
  const value = process.env.PUBLIC_BASE_URL?.trim();
  return value ? value.replace(/\/+$/, "") : null;
}
