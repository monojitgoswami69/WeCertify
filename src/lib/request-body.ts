import { NextResponse } from 'next/server';
import { boundedBody, BodyTooLarge } from './bounded-body';

export async function readObjectBody(request: Request, limit: number, allowEmpty = false): Promise<
  { body: Record<string, unknown>; denial?: never } | { denial: NextResponse; body?: never }
> {
  try {
    if (allowEmpty && !request.body) return { body: {} };
    const body = await boundedBody(request, limit).json();
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new SyntaxError();
    return { body };
  } catch (error) {
    const large = error instanceof BodyTooLarge;
    return { denial: NextResponse.json({ detail: large ? 'Request exceeds its size limit.' : 'Invalid request body.' }, { status: large ? 413 : 400 }) };
  }
}
