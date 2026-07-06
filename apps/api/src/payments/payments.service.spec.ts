import { BadRequestException, NotFoundException } from '@nestjs/common';
import { AuditService } from '../common/audit/audit.service';
import { PrismaService } from '../prisma/prisma.service';
import { StageGateService } from '../permits/stage-gate.service';
import { PaymentsService } from './payments.service';
import { PaynowService } from './paynow.service';

interface FakePayment {
  id: string;
  reference: string;
  permitId: string;
  stageId: string;
  method: string;
  payerPhone: string | null;
  amountCents: number;
  currency: string;
  status: string;
  simulated: boolean;
  paynowReference: string | null;
  pollUrl: string | null;
  paidAt: Date | null;
  createdAt: Date;
  permit: { ownerUserId: string | null };
}

function makePayment(overrides: Partial<FakePayment> = {}): FakePayment {
  return {
    id: 'pay_1',
    reference: 'VAKA-abc-1',
    permitId: 'permit_1',
    stageId: 'stage_1',
    method: 'ECOCASH',
    payerPhone: null,
    amountCents: 5000,
    currency: 'USD',
    status: 'PENDING',
    simulated: true,
    paynowReference: null,
    pollUrl: null,
    paidAt: null,
    createdAt: new Date(),
    permit: { ownerUserId: 'owner_1' },
    ...overrides,
  };
}

function build(initial: FakePayment) {
  let payment = initial;
  const prisma = {
    payment: {
      findMany: jest.fn(async () => [payment]),
      findUnique: jest.fn(async () => payment),
      update: jest.fn(async ({ data }: { data: Partial<FakePayment> }) => {
        payment = { ...payment, ...data };
        return payment;
      }),
      updateMany: jest.fn(
        async ({
          where,
          data,
        }: {
          where: { status: string };
          data: Partial<FakePayment>;
        }) => {
          if (payment.status === where.status) {
            payment = { ...payment, ...data };
            return { count: 1 };
          }
          return { count: 0 };
        },
      ),
    },
  };
  const audit = { record: jest.fn().mockResolvedValue(undefined) };
  const stageGate = {
    markPaidAwaitingInspection: jest.fn().mockResolvedValue(undefined),
  };
  const paynow = {
    pollStatus: jest.fn(),
    isSimulationMode: jest.fn(() => true),
  };

  const service = new PaymentsService(
    prisma as unknown as PrismaService,
    audit as unknown as AuditService,
    stageGate as unknown as StageGateService,
    paynow as unknown as PaynowService,
  );
  return { service, prisma, audit, stageGate, paynow };
}

describe('PaymentsService.confirm (simulation-only accelerator)', () => {
  it('force-confirms a SIMULATED pending payment and advances the gate', async () => {
    const { service, stageGate } = build(
      makePayment({ simulated: true, status: 'PENDING' }),
    );
    const result = await service.confirm('pay_1', 'owner_1', 'APPLICANT');
    expect(result.status).toBe('PAID');
    expect(stageGate.markPaidAwaitingInspection).toHaveBeenCalledWith(
      'stage_1',
      'owner_1',
      'APPLICANT',
    );
  });

  it('REFUSES to force-confirm a LIVE (non-simulated) payment', async () => {
    const { service, stageGate } = build(
      makePayment({ simulated: false, status: 'PENDING' }),
    );
    await expect(
      service.confirm('pay_1', 'owner_1', 'APPLICANT'),
    ).rejects.toThrow(BadRequestException);
    expect(stageGate.markPaidAwaitingInspection).not.toHaveBeenCalled();
  });

  it('is idempotent when the payment is already PAID', async () => {
    const { service, stageGate } = build(
      makePayment({ simulated: true, status: 'PAID', paidAt: new Date() }),
    );
    const result = await service.confirm('pay_1', 'owner_1', 'APPLICANT');
    expect(result.status).toBe('PAID');
    expect(stageGate.markPaidAwaitingInspection).not.toHaveBeenCalled();
  });

  it('throws NotFound for an unknown payment', async () => {
    const { service, prisma } = build(makePayment());
    prisma.payment.findUnique.mockResolvedValueOnce(null);
    await expect(
      service.confirm('nope', 'owner_1', 'APPLICANT'),
    ).rejects.toThrow(NotFoundException);
  });

  it('404s the accelerator entirely when Paynow is in live mode', async () => {
    const { service, paynow, stageGate } = build(
      makePayment({ simulated: true, status: 'PENDING' }),
    );
    paynow.isSimulationMode.mockReturnValueOnce(false);
    await expect(
      service.confirm('pay_1', 'owner_1', 'APPLICANT'),
    ).rejects.toThrow(NotFoundException);
    expect(stageGate.markPaidAwaitingInspection).not.toHaveBeenCalled();
  });
});

describe('PaymentsService.getStatus (live polling)', () => {
  it('does NOT poll Paynow for a simulated pending payment', async () => {
    const { service, paynow } = build(
      makePayment({ simulated: true, status: 'PENDING', pollUrl: '/x' }),
    );
    const result = await service.getStatus('pay_1', 'owner_1', 'APPLICANT');
    expect(paynow.pollStatus).not.toHaveBeenCalled();
    expect(result.status).toBe('PENDING');
  });

  it('hides a payment from an APPLICANT who does not own the permit', async () => {
    const { service, paynow } = build(
      makePayment({ permit: { ownerUserId: 'owner_1' } }),
    );
    await expect(
      service.getStatus('pay_1', 'intruder_9', 'APPLICANT'),
    ).rejects.toThrow(NotFoundException);
    expect(paynow.pollStatus).not.toHaveBeenCalled();
  });

  it('polls Paynow for a LIVE pending payment and settles it when paid', async () => {
    const { service, paynow, stageGate } = build(
      makePayment({
        simulated: false,
        status: 'PENDING',
        pollUrl: 'https://paynow/poll',
      }),
    );
    paynow.pollStatus.mockResolvedValueOnce({ paid: true, status: 'paid' });
    const result = await service.getStatus('pay_1', 'owner_1', 'APPLICANT');
    expect(paynow.pollStatus).toHaveBeenCalledWith('https://paynow/poll');
    expect(result.status).toBe('PAID');
    expect(stageGate.markPaidAwaitingInspection).toHaveBeenCalled();
  });

  it('reconciliation sweep settles a live PENDING payment Paynow reports as paid', async () => {
    const { service, paynow, stageGate } = build(
      makePayment({
        simulated: false,
        status: 'PENDING',
        amountCents: 5000,
        pollUrl: 'https://paynow/poll',
      }),
    );
    paynow.pollStatus.mockResolvedValueOnce({
      paid: true,
      status: 'paid',
      amountCents: 5000,
    });
    const result = await service.reconcilePendingLivePayments();
    expect(result).toEqual({ settled: 1, failed: 0, expired: 0 });
    expect(stageGate.markPaidAwaitingInspection).toHaveBeenCalled();
  });

  it('reconciliation sweep expires a live PENDING payment older than 24h', async () => {
    const { service, paynow } = build(
      makePayment({
        simulated: false,
        status: 'PENDING',
        pollUrl: 'https://paynow/poll',
        createdAt: new Date(Date.now() - 25 * 60 * 60 * 1000),
      }),
    );
    const result = await service.reconcilePendingLivePayments();
    expect(result).toEqual({ settled: 0, failed: 0, expired: 1 });
    expect(paynow.pollStatus).not.toHaveBeenCalled();
  });

  it('REFUSES to settle a live payment Paynow reports as paid for less than the fee', async () => {
    const { service, paynow, stageGate } = build(
      makePayment({
        simulated: false,
        status: 'PENDING',
        amountCents: 5000,
        pollUrl: 'https://paynow/poll',
      }),
    );
    // Paynow says "paid" but only $10 of the $50 fee arrived.
    paynow.pollStatus.mockResolvedValueOnce({
      paid: true,
      status: 'paid',
      amountCents: 1000,
    });
    const result = await service.getStatus('pay_1', 'owner_1', 'APPLICANT');
    expect(result.status).toBe('FAILED');
    expect(stageGate.markPaidAwaitingInspection).not.toHaveBeenCalled();
  });
});
