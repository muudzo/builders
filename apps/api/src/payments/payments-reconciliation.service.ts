import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PaymentsService } from './payments.service';

/**
 * Outbound reconciliation. The result-URL callback can be missed (payer closes the tab, our
 * public callback is briefly unreachable), so a scheduled sweep polls Paynow for every live
 * PENDING payment and settles/expires it. This is what makes settlement reliable in production.
 */
@Injectable()
export class PaymentsReconciliationService {
  private readonly logger = new Logger(PaymentsReconciliationService.name);

  constructor(private readonly payments: PaymentsService) {}

  @Cron('*/2 * * * *', { name: 'payment-reconciliation' })
  async sweep(): Promise<void> {
    try {
      const result = await this.payments.reconcilePendingLivePayments();
      if (result.settled || result.failed || result.expired) {
        this.logger.log(
          `Reconciliation: settled=${result.settled} failed=${result.failed} expired=${result.expired}`,
        );
      }
    } catch (err) {
      this.logger.error('Payment reconciliation sweep failed', err as Error);
    }
  }
}
