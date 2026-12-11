import { NextResponse } from 'next/server';
import { sql } from 'drizzle-orm';
import { env } from '../../../../lib/env';
import { db } from '../../../../lib/db';
import { authorizeAdmin, ok } from '../_guard';

interface AccountRow {
  email: string;
  role: string;
  createdAt: string | null;
  eventCount: number;
  certificateCount: number;
  activeCount: number;
  revokedCount: number;
  totalViews: number;
  lastIssuedAt: string | null;
  lastActiveAt: string | null;
}

/**
 * Per-account high-level analytics. Aggregates only: counts and activity
 * dates. Recipient names, certificate contents, and CSV data are never
 * included — user data stays with the user.
 */
export async function GET(request: Request) {
  const { denial } = await authorizeAdmin(request);
  if (denial) return denial;
  const pageParam = new URL(request.url).searchParams.get('page');
  const page = Number(pageParam ?? 0);
  if (!Number.isSafeInteger(page) || page < 0 || page > 2_000_000) return NextResponse.json({ detail: 'Invalid accounts page.' }, { status: 400 });

  const result = await db.execute(sql`
    with account_page as (select id,email,created_at,updated_at from users order by created_at desc,id
      ${pageParam === null ? sql`` : sql`limit 101 offset ${page * 100}`})
    select
      u.email::text as email,
      case
        when u.email = ${env.ADMIN_EMAIL ?? null} then 'super_admin'
        when p.role = 'admin' then 'admin'
        when p.email is null then 'revoked'
        else 'user'
      end as role,
      to_char(u.created_at, 'YYYY-MM-DD') as created_at,
      e.event_count,c.certificate_count,c.active_count,c.revoked_count,c.total_views,
      to_char(c.last_issued_at,'YYYY-MM-DD') as last_issued_at,
      to_char(greatest(u.updated_at,c.last_issued_at),'YYYY-MM-DD') as last_active_at
    from account_page u
    left join platform_access p on p.email = u.email
    left join (select user_id,count(*)::int event_count from events where user_id in (select id from account_page) group by user_id) e on e.user_id=u.id
    left join (select user_id,count(*)::int certificate_count,count(*) filter(where status in ('issued','static'))::int active_count,
      count(*) filter(where status='revoked')::int revoked_count,sum(scan_count) total_views,max(issued_at) last_issued_at
      from certificates where user_id in (select id from account_page) group by user_id) c on c.user_id=u.id
    order by u.created_at desc,u.id
  `);

  const raw = (result.rows ?? result) as unknown as Record<string, unknown>[];
  // Raw SQL returns snake_case; map to the client's camelCase contract.
  const rows: AccountRow[] = raw.map((r) => ({
    email: String(r.email ?? ''),
    role: String(r.role ?? 'user'),
    createdAt: (r.created_at as string) ?? null,
    eventCount: Number(r.event_count ?? 0),
    certificateCount: Number(r.certificate_count ?? 0),
    activeCount: Number(r.active_count ?? 0),
    revokedCount: Number(r.revoked_count ?? 0),
    totalViews: Number(r.total_views ?? 0),
    lastIssuedAt: (r.last_issued_at as string) ?? null,
    lastActiveAt: (r.last_active_at as string) ?? null,
  }));
  return ok({ accounts: pageParam === null ? rows : rows.slice(0,100), hasMore: pageParam !== null && rows.length > 100 });
}
