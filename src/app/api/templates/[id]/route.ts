import { NextResponse } from 'next/server';
import { browserArtworkUrl, servePrivateArtwork } from '../../../../lib/r2-storage';
import { mutationAllowed, forbiddenCsrfResponse } from '../../../../lib/server-auth';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '../../../../lib/db';
import { templates } from '../../../../db/schema';
import { requireIssuer } from '../../../../lib/issuer-auth';
import { log, requestIdOf } from '../../../../lib/logger';
import { isValidCertificateId as isValidUuid } from '../../../../lib/verification';

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { user, denial } = await requireIssuer(request);
  if (denial) return denial;

  const { id } = await params;
  if (!isValidUuid(id)) {
    return NextResponse.json({ detail: 'Template not found' }, { status: 404 });
  }

  try {
    const [template] = await db
      .select()
      .from(templates)
      .where(and(eq(templates.id, id), eq(templates.userId, user.userId)))
      .limit(1);

    if (!template) {
      return NextResponse.json({ detail: 'Template not found' }, { status: 404 });
    }

    if (new URL(request.url).searchParams.has('artwork')) return servePrivateArtwork(template.imageData);
    return NextResponse.json(
      { template: { ...template, imageData: browserArtworkUrl(template.imageData, `/api/templates/${id}?artwork=1`) } },
      { headers: { 'Cache-Control': 'private, no-store' } }
    );
  } catch (error) {
    log.error('templates', 'Failed to retrieve template', { requestId: requestIdOf(request), userId: user.userId }, error);
    return NextResponse.json(
      { detail: 'Failed to retrieve template' },
      { status: 500 }
    );
  }
}

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  if (!mutationAllowed(request)) return forbiddenCsrfResponse();
  const { user, denial } = await requireIssuer(request);
  if (denial) return denial;

  const { id } = await params;
  if (!isValidUuid(id)) {
    return NextResponse.json({ detail: 'Template not found' }, { status: 404 });
  }

  try {
    const [deleted] = await db
      .delete(templates)
      .where(and(eq(templates.id, id), eq(templates.userId, user.userId)))
      .returning({ id: templates.id });

    if (!deleted) {
      return NextResponse.json({ detail: 'Template not found' }, { status: 404 });
    }

    return NextResponse.json({ success: true, id: deleted.id });
  } catch (error) {
    log.error('templates', 'Failed to delete template', { requestId: requestIdOf(request), userId: user.userId }, error);
    return NextResponse.json(
      { detail: 'Failed to delete template' },
      { status: 500 }
    );
  }
}

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!mutationAllowed(request)) return forbiddenCsrfResponse();
  const { user, denial } = await requireIssuer(request);
  if (denial) return denial;
  const { id } = await params;
  if (!isValidUuid(id)) return NextResponse.json({ detail: 'Template not found' }, { status: 404 });
  const [,result] = await db.batch([
    db.execute(sql`select id from templates where id=${id} and user_id=${user.userId} for update`),
    db.execute(sql`
    WITH original AS (SELECT * FROM templates WHERE id=${id} AND user_id=${user.userId}),
    names AS (SELECT n, left(original.name,200-length(suffix)) || suffix as candidate FROM original,
      generate_series(1,(SELECT count(*)::int+1 FROM templates WHERE user_id=${user.userId})) n,
      LATERAL (SELECT CASE WHEN n=1 THEN ' (copy)' ELSE format(' (copy %s)',n) END as suffix) s),
    available AS (SELECT candidate FROM names WHERE NOT EXISTS (SELECT FROM templates WHERE user_id=${user.userId} AND name=candidate) ORDER BY n LIMIT 1),
    copied AS (INSERT INTO templates(user_id,name,image_data,image_hash,width,height,layout_config)
      SELECT user_id,candidate,image_data,image_hash,width,height,layout_config FROM original CROSS JOIN available
      ON CONFLICT(user_id,name) DO NOTHING
      RETURNING id,name,layout_config,image_hash),
    version AS (INSERT INTO template_versions(template_id,layout_config,image_hash) SELECT id,layout_config,image_hash FROM copied)
    SELECT id,name FROM copied`)]);
  const template = result.rows[0];
  return template ? NextResponse.json({ template }, { status: 201 }) : NextResponse.json({ detail: 'Template not found' }, { status: 404 });
}
