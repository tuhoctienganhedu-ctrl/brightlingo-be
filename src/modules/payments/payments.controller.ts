import { Controller, Post, Body, HttpCode, HttpStatus, UseGuards } from '@nestjs/common';
import { PaymentsService } from './payments.service';
import { BankNotiWebhookDto } from './dto/banknoti-webhook.dto';
import { AuthGuard } from '@/modules/auth/auth.guard';

@Controller(['api/webhooks', 'webhooks'])
export class PaymentsController {
  constructor(private readonly paymentsService: PaymentsService) {}

  // Webhook chính thức nhận từ PayOS khi khách chuyển khoản thành công
  @Post('payos')
  @HttpCode(HttpStatus.OK)
  async handlePayOSWebhook(@Body() webhookPayload: any) {
    return this.paymentsService.handlePayOSWebhook(webhookPayload);
  }

  // Đăng ký Webhook URL với PayOS (Chỉ Admin CMS mới được phép gọi)
  @UseGuards(AuthGuard)
  @Post('payos/confirm')
  @HttpCode(HttpStatus.OK)
  async confirmPayOSWebhook(@Body('webhookUrl') webhookUrl: string) {
    return this.paymentsService.confirmWebhook(webhookUrl);
  }

  // Chuyển đổi môi trường Webhook linh hoạt (Chỉ Admin CMS mới được phép gọi)
  @UseGuards(AuthGuard)
  @Post('payos/switch-env')
  @HttpCode(HttpStatus.OK)
  async switchPayOSEnvironment(
    @Body() switchEnvDto: { target: 'local' | 'prod' | 'production'; url?: string },
  ) {
    const isTargetProduction =
      switchEnvDto.target === 'prod' || switchEnvDto.target === 'production';
    const resolvedWebhookUrl = isTargetProduction
      ? (process.env.PROD_WEBHOOK_URL || 'https://brightlingo-be-43sz.onrender.com/api/webhooks/payos')
      : (switchEnvDto.url || process.env.PAYOS_WEBHOOK_URL || '');
    return this.paymentsService.confirmWebhook(resolvedWebhookUrl);
  }

  // Webhook dự phòng từ BankNoti
  @Post('banknoti')
  @HttpCode(HttpStatus.OK)
  async handleBankNotiWebhook(@Body() bankNotiPayload: BankNotiWebhookDto) {
    return this.paymentsService.handleBankNotiWebhook(bankNotiPayload);
  }
}
