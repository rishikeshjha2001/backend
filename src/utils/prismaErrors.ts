import { Response } from 'express';

/**
 * Maps known Prisma client error codes to semantic HTTP responses without exposing internal SQL/schema strings.
 */
export function sendSafeError(
  res: Response,
  error: unknown,
  fallbackMessage: string = 'An unexpected error occurred. Please try again.'
) {
  const err = error as { code?: string; message?: string } | undefined;
  const code = err?.code;

  if (code === 'P2025') {
    return res.status(404).json({ success: false, error: 'Requested record was not found.' });
  }
  if (code === 'P2002') {
    return res.status(409).json({ success: false, error: 'A conflicting record with this unique value already exists.' });
  }
  if (code === 'P2003') {
    return res.status(400).json({ success: false, error: 'Referenced record does not exist or cannot be linked.' });
  }

  const isDev = process.env.NODE_ENV === 'development';
  const clientMsg = isDev && err?.message ? err.message : fallbackMessage;
  return res.status(500).json({ success: false, error: clientMsg });
}
