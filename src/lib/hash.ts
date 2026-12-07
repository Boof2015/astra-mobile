// Synchronous MD5 and SHA-1 for the provider protocols on Hermes.

import { md5 } from 'js-md5';
import { sha1 } from 'js-sha1';

export function md5Hex(input: string): string {
  return md5(input);
}

export function sha1Hex(input: string): string {
  return sha1(input);
}
