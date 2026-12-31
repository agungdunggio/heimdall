import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const APP_NAME = 'heimdall';
export const APP_VERSION = '0.1.0';

export function getBootstrapBanner(): string {
  return `${APP_NAME} v${APP_VERSION} bootstrapped`;
}

if (
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  console.log(getBootstrapBanner());
}
