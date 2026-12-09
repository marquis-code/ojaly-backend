import { BadRequestException } from '@nestjs/common';
import { PayrollService } from './payroll.service';

describe('PayrollService period resolution', () => {
  const execMock = (value: unknown) => ({ lean: () => ({ exec: jest.fn().mockResolvedValue(value) }), exec: jest.fn().mockResolvedValue(value) });

  function createService(opts?: { providers?: unknown[]; bookings?: unknown[] }) {
    const runs = {
      findOne: jest.fn(() => execMock(null)),
      create: jest.fn(async (doc) => ({ _id: 'run-1', ...doc })),
    };
    const providers = {
      find: jest.fn(() => execMock(opts?.providers ?? [])),
    };
    const bookings = {
      find: jest.fn(() => ({ select: () => execMock(opts?.bookings ?? []) })),
    };
    const service = new PayrollService(runs as never, providers as never, bookings as never, {} as never);
    return { service, runs, providers, bookings };
  }

  it('accepts a single day YYYY-MM-DD for per_service settlement', async () => {
    const { service, runs, bookings } = createService({
      providers: [{ _id: 'prov-1', name: 'Ayotomiwa', payFrequency: 'per_service', payRateKobo: 100000 }],
      bookings: [
        {
          providerId: 'prov-1',
          workerIds: ['prov-1'],
          workerBreakdown: [{ providerId: 'prov-1', providerName: 'Ayotomiwa', amountKobo: 500000 }],
          workerPayoutKobo: 1000000,
          status: 'completed',
        },
      ],
    });

    const result = await service.generate('biz-1', 'per_service', '2026-12-09', 'user-1');

    expect(result.period).toBe('2026-12-09');
    expect(result.frequency).toBe('per_service');
    expect(result.totalKobo).toBe(500000);
    expect(runs.create).toHaveBeenCalledWith(
      expect.objectContaining({
        period: '2026-12-09',
        periodStart: new Date('2026-12-09T00:00:00+01:00'),
        periodEnd: new Date('2026-12-10T00:00:00+01:00'),
      }),
    );
    expect(bookings.find).toHaveBeenCalledWith(
      expect.objectContaining({
        startAt: {
          $gte: new Date('2026-12-09T00:00:00+01:00'),
          $lt: new Date('2026-12-10T00:00:00+01:00'),
        },
      }),
    );
  });

  it('still accepts a month YYYY-MM for per_service runs', async () => {
    const { service, runs } = createService({
      providers: [{ _id: 'prov-1', name: 'Ayotomiwa', payFrequency: 'per_service', payRateKobo: 100000 }],
      bookings: [],
    });

    const result = await service.generate('biz-1', 'per_service', '2026-12', 'user-1');

    expect(result.period).toBe('2026-12');
    expect(runs.create).toHaveBeenCalledWith(
      expect.objectContaining({
        periodStart: new Date('2026-12-01T00:00:00+01:00'),
        periodEnd: new Date('2027-01-01T00:00:00+01:00'),
      }),
    );
  });

  it('rejects invalid calendar dates for per_service', async () => {
    const { service } = createService();
    await expect(service.generate('biz-1', 'per_service', '2026-02-31', 'user-1')).rejects.toThrow(BadRequestException);
    await expect(service.generate('biz-1', 'per_service', 'not-a-period', 'user-1')).rejects.toThrow(BadRequestException);
  });
});
