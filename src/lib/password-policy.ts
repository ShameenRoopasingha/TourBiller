import crypto from 'crypto';

export const PASSWORD_MIN_LENGTH = 8;
export const PASSWORD_MAX_BYTES = 72; // Matches bcrypt 72-byte input limit while permitting >= 64 chars (ASVS 6.2.9)

export const CONTEXT_SPECIFIC_BANNED_WORDS: readonly string[] = [
  'vigil',
  'vigiltour',
  'vigilpos',
  'vigildriver',
  'bitgard',
  'bitgardtech',
  'tourmanagement',
  'driverapp',
  'admin123',
  'administrator',
  'superadmin',
  'fleetmanager',
];

const COMMON_WEAK_PASSWORDS = new Set<string>([
  'password', 'password1', 'password123', 'password1234', 'passw0rd', 'p@ssword', 'p@ssw0rd',
  '123456', '1234567', '12345678', '123456789', '1234567890', '0123456789', '987654321',
  'qwerty', 'qwerty123', 'qwertyuiop', 'qazwsx', 'zxcvbnm', 'asdfgh', 'asdfghjkl',
  '1q2w3e4r', '1qaz2wsx', 'zaq12wsx', '11111111', '00000000', '12341234', '88888888',
  'admin123', 'admin1234', 'root1234', 'welcome', 'welcome1', 'welcome123', 'letmein',
  'letmein123', 'monkey123', 'dragon123', 'baseball', 'football', 'iloveyou', 'trustno1',
  'sunshine', 'princess', 'starwars', 'superman', 'batman', 'charlie', 'shadow123',
  'abc12345', 'abcd1234', 'test1234', 'testing1', 'changeme', 'default1', 'secret123',
  'master123', 'pass1234', 'login123', 'srilanka', 'srilanka123', 'colombo123',
  'asanka123', 'vigil123', 'vigil2025', 'vigil2026', 'bitgard123',
]);

export interface PasswordPolicyContext {
  email?: string | null;
  name?: string | null;
  companyName?: string | null;
  skipHibpCheck?: boolean;
}

export interface PasswordValidationResult {
  valid: boolean;
  error?: string;
}

function isSimpleSequentialOrRepeated(lower: string): boolean {
  if (/^(.)\1+$/.test(lower)) return true;
  if ('01234567890123456789'.includes(lower) || '98765432109876543210'.includes(lower)) {
    return true;
  }
  if ('abcdefghijklmnopqrstuvwxyz'.includes(lower)) return true;
  return false;
}

async function isPasswordInHibpRange(password: string): Promise<boolean> {
  if (process.env.NODE_ENV === 'test' || process.env.DISABLE_HIBP_CHECK === 'true') {
    return false;
  }
  try {
    const sha1 = crypto.createHash('sha1').update(password, 'utf8').digest('hex').toUpperCase();
    const prefix = sha1.slice(0, 5);
    const suffix = sha1.slice(5);
    const res = await fetch(`https://api.pwnedpasswords.com/range/${prefix}`, {
      method: 'GET',
      headers: {
        'Add-Padding': 'true',
        'User-Agent': 'Vigil-ASVS-Password-Check',
      },
      redirect: 'manual',
      signal: AbortSignal.timeout(1800),
    });
    if (!res.ok) return false;
    const text = await res.text();
    return text.split(/\r?\n/).some((line) => line.startsWith(`${suffix}:`));
  } catch {
    return false;
  }
}

/**
 * Validates passwords against OWASP ASVS v5.0.0 V6.2 requirements:
 * - Minimum 8 characters, permits >= 64 chars (up to 72 UTF-8 bytes for bcrypt fidelity)
 * - No arbitrary character composition rules (ASVS 6.2.5)
 * - Blocks top common/sequential, breached (HIBP k-anonymity), and context-specific words (ASVS 6.1.2, 6.2.4, 6.2.11, 6.2.12)
 */
export async function validatePasswordAgainstPolicy(
  password: string,
  context: PasswordPolicyContext = {}
): Promise<PasswordValidationResult> {
  if (typeof password !== 'string' || password.length < PASSWORD_MIN_LENGTH) {
    return {
      valid: false,
      error: `Password must be at least ${PASSWORD_MIN_LENGTH} characters long.`,
    };
  }

  if (Buffer.byteLength(password, 'utf8') > PASSWORD_MAX_BYTES) {
    return {
      valid: false,
      error: `Password must not exceed ${PASSWORD_MAX_BYTES} bytes.`,
    };
  }

  const lower = password.toLowerCase();
  const compact = lower.replace(/[^a-z0-9]/g, '');

  if (COMMON_WEAK_PASSWORDS.has(lower) || COMMON_WEAK_PASSWORDS.has(compact) || isSimpleSequentialOrRepeated(lower)) {
    return {
      valid: false,
      error: 'This password is too common or predictable. Please choose a stronger passphrase.',
    };
  }

  const dynamicBannedTerms = new Set<string>(CONTEXT_SPECIFIC_BANNED_WORDS);
  if (context.email) {
    const localPart = context.email.trim().toLowerCase().split('@')[0];
    if (localPart && localPart.length >= 4) {
      dynamicBannedTerms.add(localPart);
    }
  }
  for (const field of [context.name, context.companyName]) {
    if (!field) continue;
    for (const token of field.toLowerCase().split(/[^a-z0-9]+/)) {
      if (token.length >= 4) {
        dynamicBannedTerms.add(token);
      }
    }
  }

  for (const banned of dynamicBannedTerms) {
    if (compact.includes(banned) && lower.length < 16) {
      return {
        valid: false,
        error: 'Password cannot contain your name, email, company name, or Vigil-specific terms.',
      };
    }
  }

  if (!context.skipHibpCheck) {
    const compromised = await isPasswordInHibpRange(password);
    if (compromised) {
      return {
        valid: false,
        error: 'This password has appeared in known data breaches. Please choose a different password.',
      };
    }
  }

  return { valid: true };
}
