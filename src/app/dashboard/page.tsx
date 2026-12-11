import { connection } from 'next/server';
import DashboardClient from './DashboardClient';
import { GoogleClientConfig } from '../../components/account/GoogleClientConfig';
import { googleClientId } from '../../lib/env';

export default async function DashboardPage() {
  await connection();
  return <GoogleClientConfig id={googleClientId()}><DashboardClient /></GoogleClientConfig>;
}
