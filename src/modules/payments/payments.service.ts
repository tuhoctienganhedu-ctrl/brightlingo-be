import { Injectable, Logger, OnModuleInit, UnauthorizedException, BadRequestException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PayOS } from '@payos/node';
import { DatabaseService } from '@/core/database';
import { EmailService } from '@/modules/email';
import { AuditService } from '@/modules/audit/audit.service';
import { PaymentLoggerService } from './payment-logger.service';
import { BankNotiWebhookDto } from './dto/banknoti-webhook.dto';

export interface CreatePaymentLinkOptions {
  orderId?: string;
  orderCode: number;
  amount: number;
  description: string;
  cancelUrl?: string;
  returnUrl?: string;
  items?: Array<{ name: string; quantity: number; price: number }>;
}

@Injectable()
export class PaymentsService implements OnModuleInit {
  private readonly logger = new Logger(PaymentsService.name);
  private payos: PayOS | null = null;

  constructor(
    private readonly db: DatabaseService,
    private readonly configService: ConfigService,
    private readonly emailService: EmailService,
    private readonly paymentLogger: PaymentLoggerService,
    private readonly auditService: AuditService,
  ) {}

  onModuleInit() {
    const clientId = this.configService.get<string>('payment.payosClientId');
    const apiKey = this.configService.get<string>('payment.payosApiKey');
    const checksumKey = this.configService.get<string>('payment.payosChecksumKey');

    if (clientId && apiKey && checksumKey) {
      this.payos = new PayOS({ clientId, apiKey, checksumKey });
      this.logger.log('✅ PayOS SDK initialized successfully with active credentials');
    } else {
      this.logger.warn('⚠️ PayOS credentials not fully configured in .env');
    }
  }

  // 1. Tạo Link Thanh toán & VietQR chính thức từ PayOS
  async createPaymentLink(options: CreatePaymentLinkOptions) {
    if (!this.payos) {
      this.logger.warn('PayOS not initialized, falling back to static VietQR QuickLink');
      return this.createFallbackPaymentInfo(options);
    }

    try {
      // Chuẩn hóa description: PayOS chỉ nhận tối đa 25 ký tự, chữ/số, không dấu tiếng Việt
      const cleanDesc = options.description
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-zA-Z0-9 ]/g, '')
        .trim()
        .slice(0, 25);

      const frontendUrl =
        process.env.FRONTEND_URL ||
        this.configService.get<string>('app.frontendUrl') ||
        this.configService.get<string>('app.corsOrigins.0', 'http://localhost:3000');

      const cleanFrontendUrl = frontendUrl.replace(/\/$/, '');
      const defaultReturnUrl = options.orderId
        ? `${cleanFrontendUrl}/checkout/success?orderId=${encodeURIComponent(options.orderId)}`
        : `${cleanFrontendUrl}/checkout/success`;

      const paymentResponse = await this.payos.paymentRequests.create({
        orderCode: options.orderCode,
        amount: options.amount,
        description: cleanDesc,
        cancelUrl: options.cancelUrl || `${cleanFrontendUrl}/checkout/cancel`,
        returnUrl: options.returnUrl || defaultReturnUrl,
        items: options.items || [
          {
            name: 'Khóa học EngNest',
            quantity: 1,
            price: options.amount,
          },
        ],
      });

      this.logger.log(`Created PayOS Payment Link #${paymentResponse.orderCode} (PaymentLinkId: ${paymentResponse.paymentLinkId})`);

      // Sinh URL ảnh VietQR hiển thị trực tiếp trên giao diện
      const qrCodeUrl = `https://img.vietqr.io/image/${paymentResponse.bin}-${paymentResponse.accountNumber}-compact2.png?amount=${paymentResponse.amount}&addInfo=${encodeURIComponent(
        paymentResponse.description,
      )}&accountName=${encodeURIComponent(paymentResponse.accountName)}`;

      return {
        orderCode: String(paymentResponse.orderCode),
        amount: paymentResponse.amount,
        bankName: (await this.getBankConfigFromDb()).bankName,
        accountName: paymentResponse.accountName,
        accountNumber: paymentResponse.accountNumber,
        qrCodeUrl,
        checkoutUrl: paymentResponse.checkoutUrl,
        paymentLinkId: paymentResponse.paymentLinkId,
        expiresInSeconds: 600, // 10 phút
      };
    } catch (err: any) {
      this.logger.error('Failed to create PayOS payment link:', err?.message || err);
      // Fallback an toàn nếu có sự cố mạng
      return this.createFallbackPaymentInfo(options);
    }
  }

  // 2. Xử lý Webhook tự động từ PayOS
  async handlePayOSWebhook(webhookBody: any) {
    this.logger.log(`Received PayOS Webhook: ${JSON.stringify(webhookBody)}`);
    // Ghi nhận sự kiện nhận Webhook vào file logs/payments.log
    this.paymentLogger.logWebhookReceived('PAYOS', webhookBody);

    if (!this.payos) {
      this.paymentLogger.logServerError({
        context: 'PayOS Init Check',
        errorMessage: 'PayOS service is not initialized',
        payload: webhookBody,
      });
      throw new BadRequestException('PayOS service is not initialized');
    }

    // Bước 1: Kiểm tra tính hợp lệ của chữ ký Webhook (HMAC-SHA256)
    let verifiedData: any;
    try {
      verifiedData = await this.payos.webhooks.verify(webhookBody);
      this.logger.log(`✅ PayOS Webhook signature verified successfully: OrderCode #${verifiedData.orderCode}`);
    } catch (verifyErr: any) {
      this.paymentLogger.logSignatureFailed('PAYOS', webhookBody, verifyErr?.message || String(verifyErr));
      throw new UnauthorizedException('Chữ ký Webhook không hợp lệ');
    }

    const orderCodeStr = String(verifiedData.orderCode);
    const amount = Number(verifiedData.amount);
    const externalTxId = String(verifiedData.reference || verifiedData.paymentLinkId || orderCodeStr);

    // Kiểm tra trạng thái giao dịch từ Webhook (nếu bị hủy hoặc thất bại)
    if (webhookBody.code && webhookBody.code !== '00') {
      this.paymentLogger.logCancelled({
        orderCode: orderCodeStr,
        reason: webhookBody.desc || 'Giao dịch bị hủy hoặc không thành công từ PayOS',
        details: webhookBody,
      });

      // Cập nhật đơn hàng sang CANCELLED trong Database để CMS nhận diện ngay lập tức
      await this.db.query(
        `UPDATE orders SET status = 'CANCELLED', updated_at = NOW() 
         WHERE (order_code = $1 OR order_code = $2 OR order_code = $3) AND status = 'PENDING'`,
        [orderCodeStr, `EN-${orderCodeStr}`, `BL-${orderCodeStr}`],
      );

      return { success: false, code: webhookBody.code, message: webhookBody.desc };
    }

    // Bước 2: Kiểm tra Idempotency chống xử lý trùng lặp giao dịch (BR-04)
    const existingPayment = await this.db.query(
      `SELECT id FROM payments WHERE external_transaction_id = $1`,
      [externalTxId],
    );

    if (existingPayment.rows.length > 0) {
      this.logger.warn(`Duplicate PayOS transaction received: ${externalTxId}. Skipping.`);
      return { success: true, message: 'Duplicate transaction ignored (Idempotent).' };
    }

    // Bước 3: Tìm đơn hàng trong DB theo order_code
    const orderRes = await this.db.query(
      `SELECT id, order_code, total_amount, status, customer_email, customer_name, customer_phone, coupon_id 
       FROM orders 
       WHERE order_code = $1 OR order_code = $2 OR order_code = $3`,
      [orderCodeStr, `BL-${orderCodeStr}`, `EN-${orderCodeStr}`],
    );

    if (orderRes.rows.length === 0) {
      this.paymentLogger.logServerError({
        context: 'Match Order',
        errorMessage: `Không tìm thấy đơn hàng với mã #${orderCodeStr} trong Database`,
        orderCode: orderCodeStr,
        payload: webhookBody,
      });
      return { success: true, isMatched: false, message: 'Order not found' };
    }

    const order = orderRes.rows[0];

    // Sử dụng Database Transaction để đảm bảo tính toàn vẹn tuyệt đối (ACID)
    const client = await this.db.getPool().connect();
    try {
      await client.query('BEGIN');

      // Bước 4: Lưu giao dịch vào bảng payments
      await client.query(
        `INSERT INTO payments (
          order_id, order_code, gateway, account_number,
          transaction_date, amount, description, bill_id,
          external_transaction_id, is_matched, webhook_payload
        ) VALUES ($1, $2, 'PAYOS', $3, $4, $5, $6, $7, $8, true, $9)`,
        [
          order.id,
          order.order_code,
          verifiedData.accountNumber || null,
          verifiedData.transactionDateTime ? new Date(verifiedData.transactionDateTime) : new Date(),
          amount,
          verifiedData.description || '',
          verifiedData.paymentLinkId || null,
          externalTxId,
          JSON.stringify(webhookBody),
        ],
      );

      // Bước 5: Cập nhật đơn hàng sang PAID & Thống kê khách hàng (BR-03, BR-12)
      // Hỗ trợ xử lý Webhook đến trễ: Đơn hàng dù đã chuyển sang EXPIRED vẫn tự động được khôi phục sang PAID (Task H6)
      const isPendingOrExpired = order.status === 'PENDING' || order.status === 'EXPIRED';
      if (isPendingOrExpired) {
        const wasExpired = order.status === 'EXPIRED';
        await client.query(
          `UPDATE orders 
           SET status = 'PAID', paid_at = NOW(), updated_at = NOW() 
           WHERE id = $1`,
          [order.id],
        );

        if (order.customer_email) {
          await client.query(
            `INSERT INTO customers (email, full_name, phone, total_orders, total_spent)
             VALUES ($1, $2, $3, 1, $4)
             ON CONFLICT (email) DO UPDATE 
             SET total_orders = customers.total_orders + 1,
                 total_spent = customers.total_spent + EXCLUDED.total_spent,
                 updated_at = NOW()`,
            [
              order.customer_email,
              order.customer_name || 'Học viên',
              order.customer_phone || null,
              order.total_amount,
            ],
          );
        }

        // Tăng số lượt sử dụng của mã giảm giá (nếu có áp dụng)
        if (order.coupon_id) {
          await client.query(
            `UPDATE coupons SET usage_count = usage_count + 1, updated_at = NOW() WHERE id = $1`,
            [order.coupon_id],
          );
        }

        if (wasExpired) {
          this.logger.warn(`⚠️ Webhook đến trễ: Đơn hàng #${order.order_code} đã hết hạn trước đó, đã được tự động khôi phục sang PAID!`);
        } else {
          this.logger.log(`🎉 Order #${order.order_code} transitioned to PAID via PayOS!`);
        }
      }

      await client.query('COMMIT');

      // Ghi log thanh toán thành công vào file logs/payments.log
      this.paymentLogger.logSuccess({
        orderCode: order.order_code,
        amount,
        gateway: 'PAYOS',
        externalTransactionId: externalTxId,
        customerEmail: order.customer_email,
        customerName: order.customer_name,
        bankAccountNumber: verifiedData.accountNumber,
        transactionDate: verifiedData.transactionDateTime,
        notes: `PayOS PaymentLinkId: ${verifiedData.paymentLinkId || 'N/A'}`,
      });

      // Ghi nhận Audit Log hệ thống cho đơn thanh toán tự động (N-09)
      await this.auditService.log({
        adminName: 'Hệ thống (PayOS)',
        action: 'PAYMENT_CONFIRMED',
        targetEntity: 'order',
        targetId: order.order_code,
        details: {
          orderCode: order.order_code,
          amount,
          externalTxId,
          customerEmail: order.customer_email,
        },
      });
    } catch (dbErr: any) {
      await client.query('ROLLBACK');
      this.paymentLogger.logServerError({
        context: 'PayOS Webhook Transaction Rollback',
        errorMessage: dbErr?.message || String(dbErr),
        orderCode: orderCodeStr,
        stack: dbErr?.stack,
        payload: webhookBody,
      });
      // Ném lỗi ra để PayOS nhận HTTP Error và tự động Retry, tuyệt đối không nuốt lỗi
      throw dbErr;
    } finally {
      client.release();
    }

    // Tự động gửi link tài liệu số qua email (Chỉ chạy sau khi Transaction đã Commit thành công)
    try {
      this.logger.log(`📧 Đang kích hoạt gửi email tài liệu cho đơn hàng #${order.order_code} tới ${order.customer_email}...`);
      const emailResult = await this.emailService.sendDeliveryEmail(order.id, false);
      if (emailResult.success) {
        this.paymentLogger.logEmailSuccess(order.order_code, order.customer_email, emailResult.providerMessageId);
        await this.auditService.log({
          adminName: 'Hệ thống (Email)',
          action: 'EMAIL_DELIVERED',
          targetEntity: 'order',
          targetId: order.order_code,
          details: { orderCode: order.order_code, to: order.customer_email, providerMessageId: emailResult.providerMessageId },
        });
      } else {
        this.paymentLogger.logEmailFailed(order.order_code, order.customer_email, emailResult.error || 'Unknown error');
        await this.auditService.log({
          adminName: 'Hệ thống (Email)',
          action: 'EMAIL_DELIVERY_FAILED',
          targetEntity: 'order',
          targetId: order.order_code,
          details: { orderCode: order.order_code, to: order.customer_email, error: emailResult.error },
        });
      }
    } catch (emailErr: any) {
      this.logger.error(`Failed to auto-deliver email for order #${order.order_code}:`, emailErr);
      this.paymentLogger.logEmailFailed(order.order_code, order.customer_email, emailErr?.message || String(emailErr));
    }

    return { success: true, code: '00', message: 'Payment confirmed successfully' };
  }

  // Ghi log hủy đơn (từ Web hoặc Timeout)
  logOrderCancelled(orderCode: string, reason?: string, details?: any) {
    this.paymentLogger.logCancelled({ orderCode, reason, details });
  }

  // Ghi log đơn hết hạn
  logOrderExpired(orderCode: string, details?: any) {
    this.paymentLogger.logExpired(orderCode, details);
  }

  // 3. Đăng ký Webhook URL với PayOS (Tùy chọn tiện ích, tự động chuẩn hóa đuôi)
  async confirmWebhook(webhookUrl?: string) {
    if (!this.payos) {
      throw new BadRequestException('PayOS service is not initialized');
    }
    let targetUrl = (webhookUrl || process.env.PAYOS_WEBHOOK_URL || '').trim().replace(/\/+$/, '');
    if (!targetUrl) {
      if (process.env.NODE_ENV === 'production') {
        targetUrl = 'https://brightlingo-be-43sz.onrender.com/api/webhooks/payos';
      } else {
        throw new BadRequestException(
          'Ở môi trường local/dev, vui lòng cung cấp webhookUrl (ví dụ URL ngrok HTTPS) hoặc cấu hình PAYOS_WEBHOOK_URL trong .env để đăng ký với PayOS. PayOS không nhận URL localhost.',
        );
      }
    } else if (targetUrl.endsWith('/webhooks/payos')) {
      if (!targetUrl.endsWith('/api/webhooks/payos')) {
        targetUrl = targetUrl.replace(/\/webhooks\/payos$/, '/api/webhooks/payos');
      }
    } else if (!targetUrl.endsWith('/api/webhooks/payos')) {
      targetUrl = targetUrl + '/api/webhooks/payos';
    }

    const result = await this.payos.webhooks.confirm(targetUrl);
    this.logger.log(`PayOS webhook confirmed for URL: ${targetUrl}`);
    return { ...result, confirmedWebhookUrl: targetUrl };
  }

  private async getBankConfigFromDb() {
    let bankName = this.configService.get<string>('payment.bankName', 'MBBANK');
    let accountNumber = this.configService.get<string>('payment.accountNumber', '0399046519');
    let accountName = this.configService.get<string>('payment.accountName', 'HA VAN MANH');
    try {
      const settingsQueryResult = await this.db.query(
        `SELECT key, value FROM settings WHERE key IN ('bank_name', 'account_number', 'account_name')`,
      );
      for (const settingRow of settingsQueryResult.rows) {
        if (settingRow.key === 'bank_name' && settingRow.value) bankName = settingRow.value;
        if (settingRow.key === 'account_number' && settingRow.value) accountNumber = settingRow.value;
        if (settingRow.key === 'account_name' && settingRow.value) accountName = settingRow.value;
      }
    } catch {
      // Fallback to env config
    }
    return { bankName, accountNumber, accountName };
  }

  // Fallback tĩnh khi chưa có internet hoặc PayOS gặp sự cố tạm thời
  private async createFallbackPaymentInfo(options: CreatePaymentLinkOptions) {
    const { bankName, accountNumber, accountName } = await this.getBankConfigFromDb();
    const orderCodeStr = String(options.orderCode);

    const qrCodeUrl = `https://img.vietqr.io/image/${bankName}-${accountNumber}-compact2.png?amount=${options.amount}&addInfo=EN${orderCodeStr}&accountName=${encodeURIComponent(
      accountName,
    )}`;

    return {
      orderCode: orderCodeStr,
      amount: options.amount,
      bankName,
      accountName,
      accountNumber,
      qrCodeUrl,
      checkoutUrl: qrCodeUrl,
      paymentLinkId: 'fallback_' + Date.now(),
      expiresInSeconds: 600,
    };
  }

  // Hủy link thanh toán trên cổng PayOS khi khách bấm hủy
  async cancelPaymentLink(orderCode: string | number, reason = 'Khách hủy thanh toán') {
    if (!this.payos) return null;
    try {
      const numericCode = Number(String(orderCode).replace(/[^0-9]/g, ''));
      if (!numericCode) return null;
      const res = await (this.payos.paymentRequests as any).cancel(numericCode, reason);
      this.logger.log(`Cancelled PayOS Payment Link #${numericCode}`);
      return res;
    } catch (err: any) {
      this.logger.warn(`Could not cancel PayOS payment link #${orderCode}: ${err?.message || err}`);
      return null;
    }
  }

  // Xử lý BankNoti stub (Khai báo webhook cũ - thanh toán chính thức thực hiện qua PayOS có HMAC)
  async handleBankNotiWebhook(payload: BankNotiWebhookDto) {
    this.logger.log(`Received BankNoti webhook ping: ${JSON.stringify(payload)}`);
    return {
      success: true,
      gateway: 'BANKNOTI',
      message: 'BankNoti endpoint is active for healthcheck. Payment processing is managed via PayOS HMAC webhook.',
    };
  }
}
