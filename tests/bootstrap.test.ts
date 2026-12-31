import { describe, expect, it } from 'vitest';
import { APP_NAME, APP_VERSION, getBootstrapBanner } from '../src/index.js';

describe('bootstrap', () => {
  it('exports expected package metadata', () => {
    expect(APP_NAME).toBe('heimdall');
    expect(APP_VERSION).toBe('0.1.0');
  });

  it('formats the bootstrap banner', () => {
    expect(getBootstrapBanner()).toBe('heimdall v0.1.0 bootstrapped');
  });
});
