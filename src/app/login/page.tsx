import { connection } from 'next/server';
import LoginClient from './LoginClient';
import { GoogleClientConfig } from '../../components/account/GoogleClientConfig';
import { googleClientId } from '../../lib/env';

export default async function LoginPage() {
  await connection();
  return <GoogleClientConfig id={googleClientId()}><LoginClient /></GoogleClientConfig>;
}
