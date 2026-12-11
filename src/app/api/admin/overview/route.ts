import { authorizeAdmin, loadOverview, ok } from '../_guard';

/** Aggregate platform analytics — the Admin console's Overview tab. */
export async function GET(request: Request) {
  const { denial } = await authorizeAdmin(request);
  if (denial) return denial;

  const overview = await loadOverview();
  return ok({ overview, generatedAt: new Date().toISOString() });
}
