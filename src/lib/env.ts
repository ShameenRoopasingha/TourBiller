import { z } from 'zod';

const PLACEHOLDER_SECRET_REGEX =
  /replace-with|generate-a-secure|test_your_|development-fallback|changeme|dev-only/i;

const envSchema = z.object({
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  NEXTAUTH_SECRET: z.string().optional(),
  AUTH_SECRET: z.string().optional(),
  NEXT_PUBLIC_APP_URL: z.string().optional(),
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
}).refine(
  (data) => {
    const activeSecret = (data.AUTH_SECRET || data.NEXTAUTH_SECRET || '').trim();
    if (!activeSecret) return false;
    if (data.NODE_ENV === 'production') {
      return activeSecret.length >= 32 && !PLACEHOLDER_SECRET_REGEX.test(activeSecret);
    }
    return true;
  },
  {
    message: 'AUTH_SECRET/NEXTAUTH_SECRET must be set, >= 32 chars, and non-placeholder in production',
    path: ['AUTH_SECRET'],
  }
);

export function validateEnv() {
  const parsed = envSchema.safeParse(process.env);
  if (!parsed.success) {
    console.error('❌ Invalid or missing environment variables:');
    console.error(parsed.error.flatten().fieldErrors);
    if (process.env.NODE_ENV === 'production') {
      throw new Error('Invalid environment configuration in production.');
    }
  }
}
