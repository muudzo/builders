import { Controller, Get, ServiceUnavailableException } from '@nestjs/common';
import { Public } from '../common/security/public.decorator';
import { PrismaService } from '../prisma/prisma.service';

/**
 * Liveness (`/health`) answers "is the process up?" for load balancers.
 * Readiness (`/health/ready`) answers "can it actually serve traffic?" by checking the DB,
 * so orchestrators don't route requests to an instance whose database is unreachable.
 */
@Controller('health')
export class HealthController {
  constructor(private readonly prisma: PrismaService) {}

  @Public()
  @Get()
  check(): { status: string; service: string; time: string } {
    return {
      status: 'ok',
      service: 'vaka-api',
      time: new Date().toISOString(),
    };
  }

  @Public()
  @Get('ready')
  async ready(): Promise<{ status: string; db: string; time: string }> {
    try {
      await this.prisma.$queryRaw`SELECT 1`;
    } catch {
      // Don't leak connection strings or driver internals to an unauthenticated probe.
      throw new ServiceUnavailableException({
        status: 'unavailable',
        db: 'down',
      });
    }
    return { status: 'ok', db: 'up', time: new Date().toISOString() };
  }
}
