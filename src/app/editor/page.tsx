import { connection } from 'next/server';
import EditorClient from './EditorClient';
import { GoogleClientConfig } from '../../components/account/GoogleClientConfig';
import { googleClientId } from '../../lib/env';

export default async function CertificateStudioPage() {
  await connection();
  return <GoogleClientConfig id={googleClientId()}><EditorClient /></GoogleClientConfig>;
}
