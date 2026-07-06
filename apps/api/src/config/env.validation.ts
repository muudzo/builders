/**
 * Fail-fast environment validation, run by ConfigModule at boot. A misconfigured server should
 * refuse to start rather than run insecurely (e.g. with default JWT secrets in production).
 */
const REQUIRED = [
  'DATABASE_URL',
  'JWT_ACCESS_SECRET',
  'JWT_REFRESH_SECRET',
] as const;
const MIN_SECRET_LENGTH = 24;
const WEAK_MARKERS = ['change-me', 'dev-', 'not-for-production', 'secret'];

/** Coerce an env value to a string without stringifying objects. */
function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

export function validateEnv(
  config: Record<string, unknown>,
): Record<string, unknown> {
  for (const key of REQUIRED) {
    if (asString(config[key]).trim() === '') {
      throw new Error(`[config] Missing required environment variable: ${key}`);
    }
  }

  // Fail closed: enforce strong, distinct secrets for anything that is NOT explicitly a local
  // dev/test run. An unset or mistyped NODE_ENV is treated as production-grade, so a real
  // deployment can never accidentally boot with weak/default secrets.
  const nodeEnv = asString(config.NODE_ENV);
  const isDevLike = nodeEnv === 'development' || nodeEnv === 'test';
  if (!isDevLike) {
    for (const key of ['JWT_ACCESS_SECRET', 'JWT_REFRESH_SECRET'] as const) {
      const value = asString(config[key]);
      const looksWeak =
        value.length < MIN_SECRET_LENGTH ||
        WEAK_MARKERS.some((m) => value.toLowerCase().includes(m));
      if (looksWeak) {
        throw new Error(
          `[config] ${key} is weak or a default value. In production set a strong secret (>= ${MIN_SECRET_LENGTH} chars), e.g. \`openssl rand -base64 48\`.`,
        );
      }
    }
    if (
      asString(config.JWT_ACCESS_SECRET) === asString(config.JWT_REFRESH_SECRET)
    ) {
      throw new Error(
        '[config] JWT_ACCESS_SECRET and JWT_REFRESH_SECRET must differ.',
      );
    }

    // Explicit payment mode: outside dev, refuse to boot half-configured or credential-less
    // Paynow. Either both credentials are set (live) or simulation is explicitly opted into,
    // so no deployment silently runs auto-confirming simulated money.
    const hasId = asString(config.PAYNOW_INTEGRATION_ID).trim() !== '';
    const hasKey = asString(config.PAYNOW_INTEGRATION_KEY).trim() !== '';
    if (hasId !== hasKey) {
      throw new Error(
        '[config] Paynow is half-configured. Set BOTH PAYNOW_INTEGRATION_ID and PAYNOW_INTEGRATION_KEY, or neither.',
      );
    }
    const live = hasId && hasKey;
    if (!live && asString(config.ALLOW_SIM_PAYMENTS) !== 'true') {
      throw new Error(
        '[config] No Paynow credentials outside dev. Set PAYNOW_INTEGRATION_ID + PAYNOW_INTEGRATION_KEY for live payments, or ALLOW_SIM_PAYMENTS=true to explicitly run simulated payments.',
      );
    }
    const resultUrl = asString(config.PAYNOW_RESULT_URL);
    if (live && resultUrl !== '' && !resultUrl.startsWith('https://')) {
      throw new Error('[config] PAYNOW_RESULT_URL must be an https:// URL.');
    }
  }

  return config;
}
