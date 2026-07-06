import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../common/audit/audit.service';
import { StageGateService } from '../permits/stage-gate.service';
import type { PaymentStatus, Role } from '../common/domain';
import { PaynowService, type PaynowPollResult } from './paynow.service';
import type { InitiatePaymentDto } from './dto/initiate-payment.dto';
import type { PaynowCallbackDto } from './dto/paynow-callback.dto';
import type { InitiatePaymentResult, PaymentStatusDto } from './payments.types';

const SIMULATED_AUTO_PAY_DELAY_MS = 5_000;
/** Allow a 1-cent rounding slack when comparing Paynow's reported amount to the fee. */
const AMOUNT_TOLERANCE_CENTS = 1;
/** A live payment left PENDING longer than this is abandoned; expire it so it can be re-tried. */
const PENDING_EXPIRY_MS = 24 * 60 * 60 * 1000;

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly stageGate: StageGateService,
    private readonly paynow: PaynowService,
  ) {}

  async initiate(
    dto: InitiatePaymentDto,
    actorId: string,
    actorRole: Role,
  ): Promise<InitiatePaymentResult> {
    const stage = await this.stageGate.getStageOrThrow(dto.stageId);
    await this.stageGate.assertActorMayAct(stage, actorId, actorRole);
    this.stageGate.assertStatus(stage, ['AWAITING_PAYMENT']);

    const reference = `VAKA-${stage.id.slice(-6)}-${Date.now().toString(36).toUpperCase()}`;

    const paynowResult = await this.paynow.initiate({
      reference,
      amountCents: stage.amountCents,
      method: dto.method,
      payerPhone: dto.payerPhone,
    });

    const payment = await this.prisma.payment.create({
      data: {
        reference,
        permitId: stage.permitId,
        stageId: stage.id,
        method: dto.method,
        payerPhone: dto.payerPhone,
        amountCents: stage.amountCents,
        status: 'PENDING',
        simulated: paynowResult.simulated,
        paynowReference: paynowResult.paynowReference,
        pollUrl: paynowResult.pollUrl,
      },
    });

    await this.audit.record({
      actorId,
      actorRole,
      action: 'PAYMENT_INITIATED',
      entity: 'Payment',
      entityId: payment.id,
      metadata: {
        stageId: stage.id,
        permitId: stage.permitId,
        method: dto.method,
        amountCents: stage.amountCents,
      },
    });

    if (paynowResult.simulated) {
      this.scheduleSimulatedAutoPay(payment.id, actorId, actorRole);
    }

    return {
      paymentId: payment.id,
      reference: payment.reference,
      status: 'PENDING',
      instructions: paynowResult.instructions,
      pollUrl: `/api/payments/${payment.id}`,
      simulated: paynowResult.simulated,
      redirectUrl: paynowResult.redirectUrl,
    };
  }

  async getStatus(
    paymentId: string,
    actorId: string,
    actorRole: Role,
  ): Promise<PaymentStatusDto> {
    const payment = await this.prisma.payment.findUnique({
      where: { id: paymentId },
      include: { permit: { select: { ownerUserId: true } } },
    });
    if (!payment) throw new NotFoundException(`Payment ${paymentId} not found`);

    // Data isolation: an APPLICANT may only read payments on permits they own. Return 404
    // (not 403) so a non-owner cannot even confirm the payment exists.
    if (actorRole === 'APPLICANT' && payment.permit.ownerUserId !== actorId) {
      throw new NotFoundException(`Payment ${paymentId} not found`);
    }

    // Real Paynow payments: poll Paynow for the authoritative status while still pending.
    // This is what makes the frontend's existing GET-poll settle live transactions (the
    // result-URL callback may be unreachable in local/dev, so outbound polling is the
    // reliable path).
    if (!payment.simulated && payment.status === 'PENDING' && payment.pollUrl) {
      const result = await this.paynow.pollStatus(payment.pollUrl);
      if (result.paid) {
        if (this.isUnderpaid(payment.amountCents, result)) {
          const failed = await this.markFailed(payment.id, 'underpaid');
          return this.toStatusDto(failed);
        }
        const paid = await this.markPaid(payment.id, null, 'SYSTEM');
        return this.toStatusDto(paid);
      }
      if (result.status === 'cancelled' || result.status === 'failed') {
        const failed = await this.markFailed(payment.id, result.status);
        return this.toStatusDto(failed);
      }
    }

    return this.toStatusDto(payment);
  }

  /** Demo accelerator: force a simulated PENDING payment to PAID immediately. */
  async confirm(
    paymentId: string,
    actorId: string,
    actorRole: Role,
  ): Promise<PaymentStatusDto> {
    // The force-confirm accelerator does not exist in a live deployment. When real Paynow
    // credentials are configured, the route behaves as if it were never registered (404) so it
    // can never be used to shortcut a real settlement.
    if (!this.paynow.isSimulationMode()) {
      throw new NotFoundException('Not found');
    }

    const payment = await this.prisma.payment.findUnique({
      where: { id: paymentId },
    });
    if (!payment) throw new NotFoundException(`Payment ${paymentId} not found`);

    if (payment.status === 'PAID') {
      return this.toStatusDto(payment);
    }
    // Security: the force-confirm accelerator is for the simulation demo ONLY. A live Paynow
    // payment can only be settled by polling Paynow's authoritative status.
    if (!payment.simulated) {
      throw new BadRequestException(
        'Live payments cannot be force-confirmed — complete the payment on your phone or the Paynow page.',
      );
    }
    if (payment.status !== 'PENDING') {
      throw new BadRequestException(
        `Payment ${paymentId} is '${payment.status}'; cannot confirm`,
      );
    }

    const paid = await this.markPaid(payment.id, actorId, actorRole);
    return this.toStatusDto(paid);
  }

  /**
   * Sweep every live PENDING payment and settle it from Paynow's authoritative status, so
   * settlement never depends on the applicant keeping a browser tab open. Called by the
   * reconciliation cron. Payments idle past PENDING_EXPIRY_MS are expired (→ CANCELLED) so the
   * applicant can re-initiate. Idempotent and race-safe via markPaid's guarded transition.
   */
  async reconcilePendingLivePayments(): Promise<{
    settled: number;
    failed: number;
    expired: number;
  }> {
    const pending = await this.prisma.payment.findMany({
      where: { status: 'PENDING', simulated: false },
    });

    let settled = 0;
    let failed = 0;
    let expired = 0;

    for (const payment of pending) {
      if (Date.now() - payment.createdAt.getTime() > PENDING_EXPIRY_MS) {
        await this.markFailed(payment.id, 'expired');
        expired += 1;
        continue;
      }
      if (!payment.pollUrl) continue;

      const polled = await this.paynow.pollStatus(payment.pollUrl);
      if (polled.paid) {
        if (this.isUnderpaid(payment.amountCents, polled)) {
          await this.markFailed(payment.id, 'underpaid');
          failed += 1;
        } else {
          await this.markPaid(payment.id, null, 'SYSTEM');
          settled += 1;
        }
      } else if (polled.status === 'cancelled' || polled.status === 'failed') {
        await this.markFailed(payment.id, polled.status);
        failed += 1;
      }
    }

    return { settled, failed, expired };
  }

  /** Reconcile a real Paynow result-URL callback. No-op-safe in simulation mode (route is @Public). */
  async handlePaynowCallback(dto: PaynowCallbackDto): Promise<{ ok: true }> {
    const payment = await this.prisma.payment.findUnique({
      where: { reference: dto.reference },
    });
    if (!payment) {
      this.logger.warn(
        `Paynow callback for unknown reference: ${dto.reference}`,
      );
      return { ok: true };
    }
    if (payment.status !== 'PENDING') {
      return { ok: true }; // already reconciled
    }

    // Never trust the POSTed status alone — re-poll Paynow for the authoritative result.
    // Security: ignore the caller-supplied `dto.pollurl` and only ever poll the URL Paynow
    // handed us at initiate time (stored on the payment). Trusting the POSTed pollurl would
    // let anyone who guesses a reference make the server issue an outbound GET to an
    // arbitrary host (blind SSRF), since the callback route is public.
    let status = dto.status.toLowerCase();
    let polled: PaynowPollResult | null = null;
    const pollUrl = payment.pollUrl ?? undefined;
    if (!payment.simulated && pollUrl) {
      polled = await this.paynow.pollStatus(pollUrl);
      status = polled.paid ? 'paid' : polled.status;
    }

    if (status === 'paid') {
      if (polled && this.isUnderpaid(payment.amountCents, polled)) {
        await this.markFailed(payment.id, 'underpaid');
        return { ok: true };
      }
      await this.markPaid(payment.id, null, 'SYSTEM');
    } else if (status === 'cancelled' || status === 'failed') {
      await this.markFailed(payment.id, status);
    }

    return { ok: true };
  }

  /**
   * A statutory fee must be paid in full. Paynow can report a 'paid' transaction for less than
   * the requested amount (partial/adjusted payment), so we refuse to settle a confirmed-short
   * one. A missing amount (undefined) is trusted — we only block a *known* shortfall so we never
   * reject a legitimate settlement just because the status carried no amount field.
   */
  private isUnderpaid(
    expectedCents: number,
    polled: PaynowPollResult,
  ): boolean {
    return (
      typeof polled.amountCents === 'number' &&
      polled.amountCents < expectedCents - AMOUNT_TOLERANCE_CENTS
    );
  }

  private async markFailed(
    paymentId: string,
    reason: string,
  ): Promise<{
    id: string;
    status: string;
    method: string;
    amountCents: number;
    reference: string;
    paidAt: Date | null;
  }> {
    const payment = await this.prisma.payment.update({
      where: { id: paymentId },
      data: {
        status:
          reason === 'cancelled' || reason === 'expired'
            ? 'CANCELLED'
            : 'FAILED',
      },
    });
    await this.audit.record({
      actorId: null,
      actorRole: 'SYSTEM',
      action: 'PAYMENT_FAILED',
      entity: 'Payment',
      entityId: payment.id,
      metadata: { reference: payment.reference, status: reason },
    });
    return payment;
  }

  private scheduleSimulatedAutoPay(
    paymentId: string,
    actorId: string,
    actorRole: Role,
  ): void {
    setTimeout(() => {
      this.markPaid(paymentId, actorId, actorRole).catch((err: unknown) => {
        this.logger.error(
          `Simulated auto-pay failed for payment ${paymentId}`,
          err as Error,
        );
      });
    }, SIMULATED_AUTO_PAY_DELAY_MS);
  }

  /** Transition a PENDING payment to PAID, then advance the stage gate. Idempotent on PAID. */
  private async markPaid(
    paymentId: string,
    actorId: string | null,
    actorRole: Role | 'SYSTEM',
  ): Promise<{
    id: string;
    status: string;
    method: string;
    amountCents: number;
    reference: string;
    paidAt: Date | null;
    stageId: string;
  }> {
    const paidAt = new Date();
    // Race guard: the browser poll, the result-URL callback, and the reconciliation cron can all
    // try to settle the same payment at once. Only the ONE transition that actually flips
    // PENDING→PAID advances the stage gate; every concurrent settle sees count===0 and no-ops,
    // so the gate is never double-advanced and audit records exactly one PAYMENT_PAID.
    const { count } = await this.prisma.payment.updateMany({
      where: { id: paymentId, status: 'PENDING' },
      data: { status: 'PAID', paidAt },
    });

    const payment = await this.prisma.payment.findUnique({
      where: { id: paymentId },
    });
    if (!payment) throw new NotFoundException(`Payment ${paymentId} not found`);
    if (count === 0) return payment; // already settled (or not PENDING) — do not re-advance

    await this.audit.record({
      actorId,
      actorRole,
      action: 'PAYMENT_PAID',
      entity: 'Payment',
      entityId: payment.id,
      metadata: {
        stageId: payment.stageId,
        permitId: payment.permitId,
        amountCents: payment.amountCents,
      },
    });

    await this.stageGate.markPaidAwaitingInspection(
      payment.stageId,
      actorId,
      actorRole,
    );

    return payment;
  }

  private toStatusDto(payment: {
    id: string;
    status: string;
    method: string;
    amountCents: number;
    reference: string;
    paidAt: Date | null;
  }): PaymentStatusDto {
    return {
      id: payment.id,
      status: payment.status as PaymentStatus,
      method: payment.method as PaymentStatusDto['method'],
      amountCents: payment.amountCents,
      reference: payment.reference,
      paidAt: payment.paidAt ? payment.paidAt.toISOString() : null,
    };
  }
}
