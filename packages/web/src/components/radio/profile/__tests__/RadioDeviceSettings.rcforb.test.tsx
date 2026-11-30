// @vitest-environment jsdom
import React from 'react';
import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { RadioDeviceSettings } from '../RadioDeviceSettings';

const mocks = vi.hoisted(() => ({
  getSupportedRigs: vi.fn().mockResolvedValue({ rigs: [] }),
  getSerialPorts: vi.fn().mockResolvedValue({ ports: [] }),
}));

vi.mock('@tx5dr/core', () => ({
  api: mocks,
  ApiError: class ApiError extends Error {},
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));

beforeAll(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: false, media: query, addListener() {}, removeListener() {},
    addEventListener() {}, removeEventListener() {}, dispatchEvent: () => true,
  }));
});
afterEach(cleanup);

describe('RadioDeviceSettings RCForb', () => {
  it('renders the RCForb form without prefilling a stored password', async () => {
    const { container, getByText } = render(
      <RadioDeviceSettings
        initialConfig={{
          type: 'rcforb',
          digitalModeRadioMode: 'usb',
          rcforb: {
            host: 'rcforb.example.com',
            port: 4525,
            audioPort: 4524,
            protocol: 'v7',
            user: 'operator',
            password: undefined,
          },
        }}
      />,
    );

    await waitFor(() => expect(mocks.getSupportedRigs).toHaveBeenCalled());

    expect(getByText('radio.rcforbTitle')).toBeTruthy();
    const password = container.querySelector('input[type="password"]') as HTMLInputElement | null;
    expect(password).not.toBeNull();
    expect(password?.value).toBe('');
    expect(password?.getAttribute('placeholder')).toBe('radio.passwordStoredPlaceholder');
  });
});
