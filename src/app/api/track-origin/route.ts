import { NextResponse } from 'next/server';
import { env } from '../../../lib/env';

export async function GET() {
  const origin = env.WORKER_URL?.replace(/\/+$/, '') ?? null;
  return NextResponse.json({ origin }, { headers: { 'Cache-Control': 'no-store' } });
}
