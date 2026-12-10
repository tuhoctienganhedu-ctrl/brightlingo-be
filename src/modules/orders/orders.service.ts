import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
  Logger,
  OnModuleInit,
  OnModuleDestroy,
} from '@nestjs/common';
import { randomBytes } from 'crypto';
import { createReadStream, existsSync, statSync } from 'fs';
import { resolve, sep } from 'path';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import archiver from 'archiver';
import type { Response } from 'express';
import { DatabaseService } from '@/core/database';
import { PaymentsService } from '@/modules/payments';
import { SecurityUtil } from '@/common/security/security.util';
import {
  buildAttachmentFilename,
  buildGoogleDriveApiDownloadUrl,
  buildGoogleDriveResourceKeyHeader,
  buildOrderDownloadUrl,
  extractGoogleDriveFileId,
  extractGoogleDriveFolderId,
  extractGoogleDriveResourceKey,
  fetchGoogleDriveFileMeta,
  fetchWithConnectTimeout,
  getGoogleDriveApiKey,
  isSafeRemoteHttpUrl,
  listGoogleDriveFolderFiles,
  resolveDownloadTarget,
} from '@/common/utils';
import { CreateOrderDto } from './dto/create-order.dto';

@Injectable()
export class OrdersService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(OrdersService.name);
  private expireInterval: NodeJS.Timeout | null = null;

  constructor(
    private readonly db: DatabaseService,
    private readonly paymentsService: PaymentsService,
  ) {}

  async onModuleInit() {
    await this.ensureOrderProductTypeColumn();
    // Quét dọn các đơn hàng PENDING cũ quá 15 phút ngay khi khởi động
    this.expirePendingOrders();
    // Chạy định kỳ mỗi 60 giây để tự động chuyển đơn quá 15 phút sang EXPIRED
    this.expireInterval = setInterval(() => {
      this.expirePendingOrders();
    }, 60 * 1000);
  }

  private async ensureOrderProductTypeColumn() {
    try {
      await this.db.query(
        `ALTER TABLE orders ADD COLUMN IF NOT EXISTS product_type VARCHAR(20) NOT NULL DEFAULT 'COURSE'`,
      );
    } catch (error) {
      this.logger.warn(
        `Không thể tự động kiểm tra cột product_type trên bảng orders: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  onModuleDestroy() {
    if (this.expireInterval) {
      clearInterval(this.expireInterval);
    }
  }

  // Tự động quét và chuyển trạng thái EXPIRED cho các đơn chờ quá 15 phút (BR-08)
  async expirePendingOrders(): Promise<number> {
    try {
      const result = await this.db.query(
        `UPDATE orders 
         SET status = 'EXPIRED', updated_at = NOW() 
         WHERE status = 'PENDING' 
           AND created_at < NOW() - INTERVAL '15 minutes'
         RETURNING id, order_code`,
      );
      if (result.rows.length > 0) {
        this.logger.log(
          `⏰ Đã tự động chuyển ${result.rows.length} đơn hàng PENDING quá hạn sang EXPIRED: ${result.rows.map((r: any) => '#' + r.order_code).join(', ')}`,
        );
      }
      return result.rows.length;
    } catch (err: any) {
      this.logger.error('Lỗi khi tự động quét đơn hàng hết hạn:', err?.message || err);
      return 0;
    }
  }

  // Tạo đơn hàng mới ở trạng thái PENDING + Sinh link thanh toán VietQR qua PayOS
  async create(createOrderDto: CreateOrderDto) {
    const cleanCourseId = createOrderDto.courseId?.trim() || null;
    const cleanCourseSlug = createOrderDto.courseSlug?.trim() || null;

    if (!cleanCourseId && !cleanCourseSlug) {
      throw new BadRequestException('Thiếu thông tin sản phẩm (courseId hoặc courseSlug).');
    }

    // 1. Lấy thông tin sản phẩm (Ebook / Khóa học) để snapshot giá bán & loại thực tế từ DB
    // BẢO MẬT & TOÀN VẸN: Nếu gửi cả courseId và courseSlug thì BẮT BUỘC khớp CÙNG 1 bản ghi PUBLISHED
    const courseQueryResult = cleanCourseId && cleanCourseSlug
      ? await this.db.query(
          `SELECT id, slug, COALESCE(product_type, 'COURSE') AS product_type, title, price, original_price
           FROM courses
           WHERE id = $1 AND slug = $2 AND UPPER(status) = 'PUBLISHED' AND deleted_at IS NULL
           LIMIT 1`,
          [cleanCourseId, cleanCourseSlug],
        )
      : await this.db.query(
          `SELECT id, slug, COALESCE(product_type, 'COURSE') AS product_type, title, price, original_price
           FROM courses
           WHERE (id = $1 OR slug = $2) AND UPPER(status) = 'PUBLISHED' AND deleted_at IS NULL
           LIMIT 1`,
          [cleanCourseId, cleanCourseSlug],
        );

    if (courseQueryResult.rows.length === 0) {
      throw new NotFoundException('Sản phẩm không tồn tại, không khớp mã/slug hoặc đã ngừng bán.');
    }

    const targetCourse = courseQueryResult.rows[0];
    const resolvedProductType: 'EBOOK' | 'COURSE' =
      String(targetCourse.product_type || 'COURSE').toUpperCase() === 'EBOOK' ? 'EBOOK' : 'COURSE';

    // Đối chiếu chặt loại sản phẩm để chống tuyệt đối mua nhầm Ebook thành Khóa học và ngược lại
    if (createOrderDto.productType) {
      const requestedType = String(createOrderDto.productType).trim().toUpperCase();
      if (requestedType !== resolvedProductType) {
        throw new BadRequestException(
          'Loại sản phẩm thanh toán không khớp với dữ liệu hệ thống (Ebook / Khóa học). Vui lòng tải lại trang.',
        );
      }
    }
    const originalPrice = targetCourse.original_price;
    let unitPrice = targetCourse.price;
    let discountAmount = 0;
    let couponId = null;
    let couponCode = null;

    // 2. Validate Coupon nếu có (Server-side validation theo BR-07)
    if (createOrderDto.couponCode) {
      const normalizedCouponCode = createOrderDto.couponCode.trim().toUpperCase();
      const couponQueryResult = await this.db.query(
        `SELECT id, code, type, value, min_order_amount, max_discount_amount, usage_limit, usage_count, scope 
         FROM coupons 
         WHERE code = $1 AND status = 'ACTIVE' AND deleted_at IS NULL
           AND (start_date IS NULL OR start_date <= NOW())
           AND (end_date IS NULL OR end_date >= NOW())`,
        [normalizedCouponCode],
      );

      if (couponQueryResult.rows.length > 0) {
        const foundCoupon = couponQueryResult.rows[0];

        // Kiểm tra phạm vi áp dụng (scope)
        let isScopeValid = true;
        if (foundCoupon.scope === 'SPECIFIC') {
          const courseScopeQueryResult = await this.db.query(
            `SELECT id FROM coupon_courses WHERE coupon_id = $1 AND course_id = $2`,
            [foundCoupon.id, targetCourse.id],
          );
          if (courseScopeQueryResult.rows.length === 0) {
            isScopeValid = false;
          }
        }

        if (isScopeValid && (!foundCoupon.usage_limit || foundCoupon.usage_count < foundCoupon.usage_limit)) {
          if (unitPrice >= (foundCoupon.min_order_amount || 0)) {
            couponId = foundCoupon.id;
            couponCode = foundCoupon.code;
            if (foundCoupon.type === 'PERCENT') {
              discountAmount = Math.round((unitPrice * foundCoupon.value) / 100);
              if (foundCoupon.max_discount_amount && discountAmount > foundCoupon.max_discount_amount) {
                discountAmount = foundCoupon.max_discount_amount;
              }
            } else {
              discountAmount = foundCoupon.value;
            }
          }
        }
      }
    }

    const totalAmount = unitPrice - discountAmount;
    if (totalAmount < 10000) {
      throw new BadRequestException('Số tiền thanh toán đơn hàng sau giảm giá tối thiểu phải từ 10.000đ.');
    }
    // Sinh orderId có thành phần ngẫu nhiên mật mã để chống đoán tuần tự
    const orderId = `ord_${Date.now()}_${randomBytes(8).toString('hex')}`;
    // Sinh số mã đơn nguyên dương duy nhất tương thích 100% với PayOS
    const numericOrderCode = 100000 + (Math.floor(Date.now() / 1000) % 900000);
    const orderCodeStr = `EN-${numericOrderCode}`;

    const cleanCustomerName = SecurityUtil.sanitizeText(createOrderDto.customerName);
    const cleanCustomerEmail = SecurityUtil.sanitizeText(createOrderDto.customerEmail).toLowerCase().trim();
    const cleanCustomerPhone = createOrderDto.customerPhone ? SecurityUtil.sanitizeText(createOrderDto.customerPhone) : null;
    const cleanLandingUrl = createOrderDto.landingUrl ? SecurityUtil.sanitizeUrl(createOrderDto.landingUrl, 'Landing URL') : null;
    const cleanReferrerUrl = createOrderDto.referrerUrl ? SecurityUtil.sanitizeUrl(createOrderDto.referrerUrl, 'Referrer URL') : null;

    const isIgnoredAttributionHost = (val?: string | null) => {
      if (!val) return false;
      const v = val.toLowerCase().trim();
      return ['vercel.com', 'vercel.app', 'onrender.com', 'render.com', 'localhost', '127.0.0.1'].some((h) => v.includes(h));
    };

    const cleanUtmSource = (createOrderDto.utmSource && !isIgnoredAttributionHost(createOrderDto.utmSource))
      ? SecurityUtil.sanitizeText(createOrderDto.utmSource)
      : null;
    const cleanUtmMedium = (createOrderDto.utmMedium && !isIgnoredAttributionHost(createOrderDto.utmMedium) && !isIgnoredAttributionHost(createOrderDto.utmSource))
      ? SecurityUtil.sanitizeText(createOrderDto.utmMedium)
      : null;

    // 3. Lưu đơn hàng vào Database (Snapshot loại sản phẩm, giá & Attribution theo BR-07, BR-08, BR-09)
    await this.db.query(
      `INSERT INTO orders (
        id, order_code, customer_name, customer_email, customer_phone,
        course_id, product_type, course_title, course_slug, original_price, unit_price,
        discount_amount, total_amount, coupon_id, coupon_code, status,
        ref, utm_source, utm_medium, utm_campaign, utm_content, utm_term,
        landing_url, referrer_url
      ) VALUES (
        $1, $2, $3, $4, $5,
        $6, $7, $8, $9, $10, $11,
        $12, $13, $14, $15, 'PENDING',
        $16, $17, $18, $19, $20, $21,
        $22, $23
      )`,
      [
        orderId, orderCodeStr, cleanCustomerName, cleanCustomerEmail, cleanCustomerPhone,
        targetCourse.id, resolvedProductType, targetCourse.title, targetCourse.slug, originalPrice, unitPrice,
        discountAmount, totalAmount, couponId, couponCode,
        createOrderDto.ref ? SecurityUtil.sanitizeText(createOrderDto.ref) : null,
        cleanUtmSource,
        cleanUtmMedium,
        createOrderDto.utmCampaign ? SecurityUtil.sanitizeText(createOrderDto.utmCampaign) : null,
        createOrderDto.utmContent ? SecurityUtil.sanitizeText(createOrderDto.utmContent) : null,
        createOrderDto.utmTerm ? SecurityUtil.sanitizeText(createOrderDto.utmTerm) : null,
        cleanLandingUrl, cleanReferrerUrl,
      ],
    );

    // 4. Gọi PaymentsService để tạo Link thanh toán & VietQR chính thức qua PayOS
    const paymentInfo = await this.paymentsService.createPaymentLink({
      orderId,
      orderCode: numericOrderCode,
      amount: totalAmount,
      description: orderCodeStr.replace("-", " "),
      items: [
        {
          name: targetCourse.title.slice(0, 50),
          quantity: 1,
          price: totalAmount,
        },
      ],
    });

    this.logger.log(`Created Pending Order #${orderCodeStr} [${resolvedProductType}] (ID: ${orderId})`);

    return {
      orderId,
      orderCode: orderCodeStr,
      productType: resolvedProductType,
      productTitle: targetCourse.title,
      courseSlug: targetCourse.slug,
      amount: totalAmount,
      bankName: paymentInfo.bankName,
      accountName: paymentInfo.accountName,
      accountNumber: paymentInfo.accountNumber,
      qrCodeUrl: paymentInfo.qrCodeUrl,
      checkoutUrl: paymentInfo.checkoutUrl,
      expiresInSeconds: paymentInfo.expiresInSeconds || 600,
      createdAt: new Date().toISOString(),
    };
  }

  // Khách hàng hoặc cổng thanh toán hủy đơn hàng
  async cancel(orderIdOrCode: string, reason = 'Khách hủy thanh toán') {
    const cleanCode = orderIdOrCode.replace(/^(BL|EN)-/, '');
    const orderRes = await this.db.query(
      `SELECT id, order_code, status, total_amount, customer_email, customer_name 
       FROM orders 
       WHERE id = $1 OR order_code = $1 OR order_code = $2 OR order_code = $3`,
      [orderIdOrCode, cleanCode, `EN-${cleanCode}`],
    );

    if (orderRes.rows.length === 0) {
      throw new NotFoundException(`Không tìm thấy đơn hàng: ${orderIdOrCode}`);
    }

    const order = orderRes.rows[0];

    // Không thể hủy đơn đã thanh toán thành công
    if (order.status === 'PAID') {
      throw new BadRequestException('Không thể hủy đơn hàng đã thanh toán thành công.');
    }

    if (order.status === 'CANCELLED') {
      return {
        success: true,
        message: 'Đơn hàng đã ở trạng thái hủy.',
        orderId: order.id,
        orderCode: order.order_code,
        status: 'CANCELLED',
      };
    }

    await this.db.query(
      `UPDATE orders SET status = 'CANCELLED', updated_at = NOW() WHERE id = $1`,
      [order.id],
    );

    // Hủy Payment Link trên cổng PayOS
    try {
      if (this.paymentsService) {
        await this.paymentsService.cancelPaymentLink(order.order_code, reason);
      }
    } catch (err: any) {
      this.logger.warn(`Could not cancel PayOS payment link: ${err?.message || err}`);
    }

    this.logger.log(`🚫 Đơn hàng #${order.order_code} đã chuyển sang CANCELLED (Lý do: ${reason})`);

    return {
      success: true,
      message: 'Đã hủy đơn hàng thành công.',
      orderId: order.id,
      orderCode: order.order_code,
      status: 'CANCELLED',
    };
  }

  // Polling kiểm tra trạng thái thanh toán từ Frontend (Tự động hết hạn sau 15 phút)
  async getStatus(orderIdOrCode: string, verifyEmail?: string) {
    const orderQueryResult = await this.db.query(
      `SELECT o.id, o.order_code, o.course_id, o.course_slug, o.course_title,
              COALESCE(o.product_type, c.product_type, 'COURSE') AS resolved_product_type,
              o.status, o.total_amount, o.paid_at, o.customer_email, o.created_at
       FROM orders o
       LEFT JOIN courses c ON (o.course_id = c.id OR o.course_slug = c.slug)
       WHERE o.id = $1 OR o.order_code = $1 OR o.order_code = $2 OR o.order_code = $3
       LIMIT 1`,
      [orderIdOrCode, orderIdOrCode.replace(/^(BL|EN)-/, ''), `EN-${orderIdOrCode.replace(/^(BL|EN)-/, '')}`],
    );

    if (orderQueryResult.rows.length === 0) {
      throw new NotFoundException(`Không tìm thấy đơn hàng: ${orderIdOrCode}`);
    }

    const orderRecord = orderQueryResult.rows[0];

    // Kiểm tra nếu đơn vẫn PENDING nhưng đã quá thời hạn 15 phút thì tự động chuyển EXPIRED
    if (orderRecord.status === 'PENDING') {
      const orderCreatedAt = new Date(orderRecord.created_at).getTime();
      const fifteenMinutesMs = 15 * 60 * 1000;
      if (Date.now() - orderCreatedAt > fifteenMinutesMs) {
        await this.db.query(
          `UPDATE orders SET status = 'EXPIRED', updated_at = NOW() WHERE id = $1`,
          [orderRecord.id],
        );
        orderRecord.status = 'EXPIRED';
        this.logger.log(`⏰ Đơn hàng #${orderRecord.order_code} đã hết hạn thời gian thanh toán (EXPIRED).`);
      }
    }

    // Hàm che giấu thông tin Email khách hàng để bảo mật dữ liệu PII (Vá lỗ hổng N-01)
    const maskEmail = (email?: string) => {
      if (!email || !email.includes('@')) return undefined;
      const [local, domain] = email.split('@');
      if (local.length <= 2) return `${local[0] || '*'}***@${domain}`;
      return `${local.slice(0, 2)}***${local.slice(-1)}@${domain}`;
    };

    // Khi đã thanh toán (PAID), tự động lấy link tài liệu & link cộng đồng học viên
    // Bảo mật N-01: Chỉ trả resourceLink & communityLink khi:
    // 1. Truy vấn bằng orderId bí mật (UUID / ID nội bộ mà hệ thống sinh ra lúc tạo đơn)
    // HOẶC 2. Có email đối chiếu khớp với email người mua
    // Ngăn chặn kẻ xấu đoán mò mã 6 số công khai (EN-xxxxxx) để lấy tài liệu/link nhóm trái phép.
    const isQueriedBySecretOrderId = orderIdOrCode === orderRecord.id;
    const isEmailVerified = Boolean(
      verifyEmail &&
        verifyEmail.toLowerCase().trim() === (orderRecord.customer_email || '').toLowerCase().trim(),
    );
    const isAuthorizedOrderAccess = isQueriedBySecretOrderId || isEmailVerified;

    let resourceLink: string | undefined = undefined;
    let communityLink: string | undefined = undefined;
    if (orderRecord.status === 'PAID' && isAuthorizedOrderAccess) {
      const courseQueryResult = await this.db.query(
        `SELECT resource_link FROM courses WHERE id = $1 OR slug = $2`,
        [orderRecord.course_id, orderRecord.course_slug],
      );
      if (courseQueryResult.rows.length > 0 && courseQueryResult.rows[0].resource_link) {
        resourceLink = buildOrderDownloadUrl(orderRecord.id);
      }

      const DEFAULT_COMMUNITY_URL = 'https://zalo.me/g/gjztkodbxerccjgkgbn1';
      try {
        const communityRes = await this.db.query(
          `SELECT value FROM settings WHERE key = 'community_group_url' LIMIT 1`,
        );
        const rawUrl = String(communityRes.rows[0]?.value || '').trim();
        const isLegacyPlaceholder =
          !rawUrl ||
          rawUrl === 'https://facebook.com/groups/' ||
          rawUrl.includes('facebook.com/groups/tienganhtainha') ||
          rawUrl.includes('zolink.vn/cong-dong-tu-hoc-tieng-anh');
        communityLink = isLegacyPlaceholder ? DEFAULT_COMMUNITY_URL : rawUrl;
      } catch {
        communityLink = DEFAULT_COMMUNITY_URL;
      }
    }

    const resolvedProductType: 'EBOOK' | 'COURSE' =
      String(orderRecord.resolved_product_type || 'COURSE').toUpperCase() === 'EBOOK'
        ? 'EBOOK'
        : 'COURSE';

    // Lấy thông tin hỗ trợ công khai động từ CMS (hotline/Zalo/email) để đồng bộ màn hình nhận tài liệu
    let supportPhone = '';
    let supportEmail = '';
    let zaloUrl = '';
    try {
      const supportRes = await this.db.query(
        `SELECT key, value FROM settings WHERE key IN ('hotline', 'support_phone', 'support_email', 'zalo_url')`,
      );
      const supportMap: Record<string, string> = {};
      for (const row of supportRes.rows) {
        if (row.value) supportMap[row.key] = String(row.value).trim();
      }
      supportPhone = supportMap.hotline || supportMap.support_phone || '';
      supportEmail = supportMap.support_email || '';
      const rawZalo = supportMap.zalo_url || '';
      if (rawZalo && rawZalo !== 'https://zalo.me/' && rawZalo !== 'https://zalo.me') {
        zaloUrl = rawZalo;
      } else {
        const digits = supportPhone.replace(/\D/g, '');
        if (digits.length >= 9) zaloUrl = `https://zalo.me/${digits}`;
      }
    } catch {
      // Bỏ qua nếu bảng settings chưa sẵn sàng
    }

    return {
      // Bảo mật N-01: Không trả orderId bí mật, số tiền, thời gian thanh toán hay email nếu truy vấn bằng mã công khai EN-xxxxxx
      orderId: isAuthorizedOrderAccess ? orderRecord.id : undefined,
      orderCode: orderRecord.order_code,
      productType: resolvedProductType,
      productTitle: orderRecord.course_title || '',
      status: orderRecord.status,
      amount: isAuthorizedOrderAccess ? orderRecord.total_amount : undefined,
      paidAt: isAuthorizedOrderAccess ? orderRecord.paid_at : undefined,
      customerEmail: isAuthorizedOrderAccess ? maskEmail(orderRecord.customer_email) : undefined,
      resourceLink,
      communityLink,
      supportPhone: supportPhone || undefined,
      supportEmail: supportEmail || undefined,
      zaloUrl: zaloUrl || undefined,
      // Bỏ customerName khỏi endpoint public để chống dò quét PII người mua
      message:
        orderRecord.status === 'PAID'
          ? 'Giao dịch thanh toán thành công!'
          : orderRecord.status === 'EXPIRED'
            ? 'Mã thanh toán VietQR đã hết hạn (sau 15 phút). Vui lòng tạo đơn hàng mới.'
            : orderRecord.status === 'CANCELLED'
              ? 'Đơn hàng đã bị hủy.'
              : 'Đang chờ xác nhận chuyển khoản từ ngân hàng...',
    };
  }

  // Lấy danh sách toàn bộ đơn hàng cho CMS Admin (Thống kê & Đối soát)
  async findAll(params?: { status?: string; search?: string }) {
    let query = `
      SELECT o.id, o.order_code, o.customer_name, o.customer_email, o.customer_phone,
             o.course_id, COALESCE(o.product_type, 'COURSE') AS product_type,
             o.course_title, o.course_slug, o.original_price, o.unit_price,
             o.discount_amount, o.total_amount as final_amount, o.status, o.ref,
             o.utm_source, o.utm_campaign, o.created_at, o.updated_at, o.paid_at,
             COALESCE(el.resend_count, 0)::int as resend_count
      FROM orders o
      LEFT JOIN (
        SELECT order_id, MAX(resend_count) as resend_count
        FROM email_logs
        GROUP BY order_id
      ) el ON o.id = el.order_id
      WHERE 1=1
    `;
    const queryParams: any[] = [];

    if (params?.status) {
      queryParams.push(params.status.toUpperCase());
      query += ` AND UPPER(o.status) = $${queryParams.length}`;
    }

    if (params?.search) {
      queryParams.push(`%${params.search}%`);
      query += ` AND (o.order_code ILIKE $${queryParams.length} OR o.customer_name ILIKE $${queryParams.length} OR o.customer_email ILIKE $${queryParams.length} OR o.customer_phone ILIKE $${queryParams.length})`;
    }

    query += ` ORDER BY o.created_at DESC`;

    const res = await this.db.query(query, queryParams);
    return {
      items: res.rows.map((r) => ({
        ...r,
        customer_phone: r.customer_phone || '',
        course_price: r.original_price || r.unit_price,
        status:
          r.status === 'PAID'
            ? 'Paid'
            : r.status === 'PENDING'
              ? 'Pending'
              : r.status === 'EXPIRED'
                ? 'Expired'
                : r.status === 'CANCELLED'
                  ? 'Cancelled'
                  : r.status,
      })),
      total: res.rows.length,
    };
  }

  // Chi tiết 1 đơn hàng theo ID cho CMS Admin
  async findOne(id: string) {
    const res = await this.db.query(
      `SELECT o.*, o.total_amount as final_amount,
              COALESCE(el.resend_count, 0)::int as resend_count
       FROM orders o
       LEFT JOIN (
         SELECT order_id, MAX(resend_count) as resend_count
         FROM email_logs
         GROUP BY order_id
       ) el ON o.id = el.order_id
       WHERE o.id = $1 OR o.order_code = $1`,
      [id],
    );

    if (res.rows.length === 0) {
      throw new NotFoundException(`Không tìm thấy đơn hàng: ${id}`);
    }

    const r = res.rows[0];
    return {
      ...r,
      customer_phone: r.customer_phone || '',
      course_price: r.original_price || r.unit_price,
      status:
        r.status === 'PAID'
          ? 'Paid'
          : r.status === 'PENDING'
            ? 'Pending'
            : r.status === 'EXPIRED'
              ? 'Expired'
              : r.status === 'CANCELLED'
                ? 'Cancelled'
                : r.status,
    };
  }

  /**
   * Tải trực tiếp tệp tài liệu về máy với header Content-Disposition: attachment.
   * Bảo mật N-01 & BR-05: Chỉ cho phép tải bằng orderId bí mật (không dùng orderCode công khai) khi đơn đã PAID.
   */
  async downloadResource(orderId: string, res: Response) {
    const orderRes = await this.db.query(
      `SELECT o.id, o.status, o.course_slug,
              c.resource_link, c.slug AS resolved_course_slug
       FROM orders o
       LEFT JOIN courses c ON (o.course_id = c.id OR o.course_slug = c.slug)
       WHERE o.id = $1
       LIMIT 1`,
      [orderId],
    );

    if (orderRes.rows.length === 0) {
      throw new NotFoundException('Không tìm thấy đơn hàng hoặc liên kết tải không hợp lệ.');
    }

    const order = orderRes.rows[0];
    if (order.status !== 'PAID') {
      throw new ForbiddenException('Đơn hàng chưa hoàn tất thanh toán để tải tài liệu.');
    }

    const rawResourceLink = String(order.resource_link || '').trim();
    if (!rawResourceLink) {
      throw new NotFoundException('Sản phẩm này chưa có đường dẫn tài liệu. Vui lòng liên hệ bộ phận hỗ trợ.');
    }

    const courseSlug = order.resolved_course_slug || order.course_slug || undefined;
    const driveApiKey = getGoogleDriveApiKey();
    const resourceKey = extractGoogleDriveResourceKey(rawResourceLink);

    // 1. Thư mục Google Drive: tự nén .zip trực tiếp theo luồng stream về máy khách (KHÔNG lưu lên R2)
    const driveFolderId = extractGoogleDriveFolderId(rawResourceLink);
    if (driveFolderId) {
      if (driveApiKey) {
        const streamed = await this.streamGoogleDriveFolderAsZip(
          driveFolderId,
          rawResourceLink,
          courseSlug,
          driveApiKey,
          resourceKey,
          res,
        );
        if (streamed) return;
      }
      if (!res.headersSent) {
        return res.redirect(302, rawResourceLink);
      }
      return;
    }

    // 2. File đơn trên Google Drive (hoặc Google Docs/Sheets/Slides): stream trực tiếp qua Google Drive API (KHÔNG lưu lên R2)
    const driveFileId = extractGoogleDriveFileId(rawResourceLink);
    if (driveFileId && driveApiKey) {
      const streamed = await this.streamGoogleDriveFileViaApi(
        driveFileId,
        courseSlug,
        driveApiKey,
        resourceKey,
        res,
      );
      if (streamed) return;
      if (res.headersSent) return;
    }

    const target = resolveDownloadTarget(rawResourceLink);

    if (target.kind === 'redirect') {
      return res.redirect(302, target.url);
    }

    if (target.kind === 'local') {
      return this.streamLocalResource(target.relativePath, courseSlug, res);
    }

    return this.streamRemoteResource(target.fetchUrl, target.fallbackUrl, courseSlug, res);
  }

  private async streamGoogleDriveFileViaApi(
    fileId: string,
    courseSlug: string | undefined,
    driveApiKey: string,
    resourceKey: string | null,
    res: Response,
  ): Promise<boolean> {
    try {
      const metaRes = await fetchGoogleDriveFileMeta(fileId, driveApiKey, resourceKey);
      if (!metaRes.ok || !metaRes.meta) return false;

      const dlTarget = buildGoogleDriveApiDownloadUrl(fileId, metaRes.meta.mimeType, driveApiKey);
      const rkHeaders = buildGoogleDriveResourceKeyHeader(fileId, resourceKey || metaRes.meta.resourceKey);
      const upstreamRes = await fetchWithConnectTimeout(
        dlTarget.url,
        { method: 'GET', headers: rkHeaders },
        30000,
      );
      if (!upstreamRes.ok || !upstreamRes.body) {
        await upstreamRes.body?.cancel();
        return false;
      }

      const contentType =
        dlTarget.exportMime ||
        upstreamRes.headers.get('content-type') ||
        metaRes.meta.mimeType ||
        'application/octet-stream';
      const fallbackName =
        dlTarget.exportExt && !metaRes.meta.name.toLowerCase().endsWith(dlTarget.exportExt)
          ? `${metaRes.meta.name}${dlTarget.exportExt}`
          : metaRes.meta.name;
      const filename = buildAttachmentFilename(
        courseSlug,
        fallbackName,
        contentType,
        upstreamRes.headers.get('content-disposition'),
      );
      const contentLength = upstreamRes.headers.get('content-length') || (!dlTarget.exportExt ? metaRes.meta.size : null);
      this.setDownloadHeaders(res, filename, contentType, contentLength);

      const nodeStream = Readable.fromWeb(
        upstreamRes.body as unknown as import('stream/web').ReadableStream,
      );
      await pipeline(nodeStream, res);
      return true;
    } catch (err: any) {
      this.logger.warn(`Google Drive API file stream fallback (${fileId}): ${err?.message || err}`);
      return res.headersSent;
    }
  }

  private async streamGoogleDriveFolderAsZip(
    folderId: string,
    fallbackUrl: string,
    courseSlug: string | undefined,
    driveApiKey: string,
    resourceKey: string | null,
    res: Response,
  ): Promise<boolean> {
    const listing = await listGoogleDriveFolderFiles(folderId, driveApiKey, resourceKey);
    if (!listing.ok || !listing.files) {
      this.logger.warn(`Drive folder zip fallback (${folderId}): ${listing.reason}`);
      return false;
    }

    const zipFilename = buildAttachmentFilename(
      courseSlug || listing.rootName,
      `${listing.rootName}.zip`,
      'application/zip',
      null,
    );
    this.setDownloadHeaders(res, zipFilename, 'application/zip', null);

    const archive = archiver('zip', { zlib: { level: 5 } });
    let aborted = false;

    res.on('close', () => {
      if (!res.writableEnded) {
        aborted = true;
        archive.abort();
      }
    });

    const archiveDone = new Promise<void>((resolveDone, rejectDone) => {
      archive.on('error', rejectDone);
      res.on('finish', resolveDone);
      res.on('close', resolveDone);
    });

    archive.pipe(res);

    try {
      for (const { entry, zipPath } of listing.files) {
        if (aborted || res.writableEnded || res.destroyed) break;
        const dlTarget = buildGoogleDriveApiDownloadUrl(entry.id, entry.mimeType, driveApiKey);
        const rkHeaders = buildGoogleDriveResourceKeyHeader(entry.id, entry.resourceKey);
        const fileRes = await fetchWithConnectTimeout(
          dlTarget.url,
          { method: 'GET', headers: rkHeaders },
          30000,
        );
        if (!fileRes.ok || !fileRes.body) {
          await fileRes.body?.cancel();
          this.logger.warn(`Skipped unreadable file in Drive folder (${entry.name}): HTTP ${fileRes.status}`);
          continue;
        }

        const fileStream = Readable.fromWeb(
          fileRes.body as unknown as import('stream/web').ReadableStream,
        );
        await new Promise<void>((resolveEntry, rejectEntry) => {
          fileStream.once('end', resolveEntry);
          fileStream.once('close', resolveEntry);
          fileStream.once('error', rejectEntry);
          archive.append(fileStream, { name: zipPath });
        });
      }

      if (!aborted) {
        await archive.finalize();
      }
      await archiveDone;
      return true;
    } catch (err: any) {
      this.logger.warn(`Drive folder stream zip interrupted (${folderId}, fallback=${fallbackUrl}): ${err?.message || err}`);
      if (!res.headersSent) {
        return false;
      }
      if (!res.writableEnded) {
        res.end();
      }
      return true;
    }
  }

  private setDownloadHeaders(
    res: Response,
    filename: string,
    contentType: string,
    contentLength?: string | number | null,
  ) {
    res.setHeader('Content-Type', contentType || 'application/octet-stream');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${filename}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
    );
    if (contentLength !== undefined && contentLength !== null && String(contentLength).trim() !== '') {
      res.setHeader('Content-Length', String(contentLength));
    }
    res.setHeader('Cache-Control', 'private, no-store, no-cache, must-revalidate');
    res.setHeader('X-Content-Type-Options', 'nosniff');
  }

  private async streamLocalResource(
    relativePath: string,
    courseSlug: string | undefined,
    res: Response,
  ) {
    const uploadsRoot = resolve(process.cwd(), 'uploads');
    const cleanSubPath = relativePath.replace(/^\/uploads\//, '');
    const resolvedPath = resolve(uploadsRoot, cleanSubPath);

    if (!resolvedPath.startsWith(uploadsRoot + sep) || !existsSync(resolvedPath)) {
      throw new NotFoundException('Không tìm thấy tệp tài liệu trên hệ thống.');
    }

    const stat = statSync(resolvedPath);
    const filename = buildAttachmentFilename(courseSlug, relativePath, null);
    const mimeType = filename.endsWith('.pdf') ? 'application/pdf' : 'application/octet-stream';
    this.setDownloadHeaders(res, filename, mimeType, stat.size);

    try {
      await pipeline(createReadStream(resolvedPath), res);
    } catch (err: any) {
      if (!res.headersSent) throw err;
      this.logger.warn(`Local resource stream interrupted: ${err?.message || err}`);
    }
  }

  private async streamRemoteResource(
    fetchUrl: string,
    fallbackUrl: string,
    courseSlug: string | undefined,
    res: Response,
  ) {
    let currentUrl = fetchUrl;
    let upstreamRes: globalThis.Response | null = null;

    try {
      for (let hop = 0; hop <= 5; hop++) {
        if (!isSafeRemoteHttpUrl(currentUrl)) {
          return res.redirect(302, fallbackUrl);
        }
        const controller = new AbortController();
        const connectTimer = setTimeout(() => controller.abort(), 30000);
        let candidate: globalThis.Response;
        try {
          candidate = await fetch(currentUrl, {
            method: 'GET',
            redirect: 'manual',
            signal: controller.signal,
          });
        } finally {
          clearTimeout(connectTimer);
        }
        if (candidate.status >= 300 && candidate.status < 400) {
          const location = candidate.headers.get('location');
          await candidate.body?.cancel();
          if (!location) break;
          currentUrl = new URL(location, currentUrl).toString();
          continue;
        }
        upstreamRes = candidate;
        break;
      }
    } catch (err: any) {
      this.logger.warn(`Failed upstream download fetch (${currentUrl}): ${err?.message || err}`);
      if (!res.headersSent) return res.redirect(302, fallbackUrl);
      return;
    }

    if (!upstreamRes || !upstreamRes.ok || !upstreamRes.body) {
      await upstreamRes?.body?.cancel();
      if (!res.headersSent) return res.redirect(302, fallbackUrl);
      return;
    }

    const upstreamContentType = upstreamRes.headers.get('content-type') || 'application/octet-stream';
    if (upstreamContentType.toLowerCase().includes('text/html')) {
      await upstreamRes.body.cancel();
      if (!res.headersSent) return res.redirect(302, fallbackUrl);
      return;
    }

    const filename = buildAttachmentFilename(
      courseSlug,
      currentUrl,
      upstreamContentType,
      upstreamRes.headers.get('content-disposition'),
    );
    const contentLength = upstreamRes.headers.get('content-length');
    this.setDownloadHeaders(res, filename, upstreamContentType, contentLength);

    try {
      const nodeStream = Readable.fromWeb(upstreamRes.body as unknown as import('stream/web').ReadableStream);
      await pipeline(nodeStream, res);
    } catch (err: any) {
      this.logger.warn(`Remote resource stream interrupted: ${err?.message || err}`);
    }
  }
}
