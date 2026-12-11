import { TrackFeed } from '../../../components/track/TrackFeed';

export default async function TrackPage({ params }: { params: Promise<{ batchId: string }> }) {
  const { batchId } = await params;
  return <TrackFeed batchId={batchId} />;
}
