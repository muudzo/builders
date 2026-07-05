import { ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PaynowService } from './paynow.service';

/** ConfigService stub that reports live Paynow credentials. */
function liveConfig(): ConfigService {
  const values: Record<string, string> = {
    PAYNOW_INTEGRATION_ID: 'test-id',
    PAYNOW_INTEGRATION_KEY: 'test-key',
  };
  return {
    get: (key: string) => values[key],
  } as unknown as ConfigService;
}

/** Swap in a fake Paynow SDK client so no real network call is made. */
function withClient(service: PaynowService, client: unknown): void {
  (service as unknown as { client: unknown }).client = client;
}

const fakePayment = { add: jest.fn() };

describe('PaynowService — live mode fails closed (never silently simulates)', () => {
  it('reports live (not simulation) mode when credentials are present', () => {
    expect(new PaynowService(liveConfig()).isSimulationMode()).toBe(false);
  });

  it('THROWS instead of simulating when the SDK send() rejects', async () => {
    const service = new PaynowService(liveConfig());
    withClient(service, {
      createPayment: () => fakePayment,
      send: jest.fn().mockRejectedValue(new Error('network down')),
      sendMobile: jest.fn(),
    });
    await expect(
      service.initiate({
        reference: 'VAKA-x',
        amountCents: 5000,
        method: 'CARD',
      }),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('THROWS instead of simulating when Paynow returns success:false', async () => {
    const service = new PaynowService(liveConfig());
    withClient(service, {
      createPayment: () => fakePayment,
      send: jest
        .fn()
        .mockResolvedValue({ success: false, error: 'bad merchant' }),
      sendMobile: jest.fn(),
    });
    await expect(
      service.initiate({
        reference: 'VAKA-y',
        amountCents: 5000,
        method: 'CARD',
      }),
    ).rejects.toThrow('bad merchant');
  });

  it('simulates ONLY when no credentials are configured', async () => {
    const service = new PaynowService({
      get: () => undefined,
    } as unknown as ConfigService);
    expect(service.isSimulationMode()).toBe(true);
    const result = await service.initiate({
      reference: 'VAKA-z',
      amountCents: 5000,
      method: 'CARD',
    });
    expect(result.simulated).toBe(true);
  });
});
