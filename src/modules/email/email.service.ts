import { Injectable, NotFoundException, BadRequestException, Logger, OnModuleInit } from '@nestjs/common';
import { DatabaseService } from '@/core/database';
import { MailService } from '@/core/mail';
import { ConfigService } from '@nestjs/config';
import { buildOrderDeliveryPageUrl, formatVND } from '@/common/utils';

@Injectable()
export class EmailService implements OnModuleInit {
  private readonly logger = new Logger(EmailService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly mail: MailService,
    private readonly configService: ConfigService,
  ) { }

  // Tự động đồng bộ thương hiệu cũ BrightLingo -> EngNest trong bảng email_templates & settings khi khởi động
  async onModuleInit() {
    try {
      await this.db.query(`
        UPDATE email_templates
        SET subject = REPLACE(REPLACE(subject, 'BrightLingo', 'EngNest'), 'BRIGHTLINGO', 'EngNest'),
            body_html = REPLACE(REPLACE(REPLACE(REPLACE(body_html, 'support@brightlingo.vn', 'hotro@engnest.vn'), 'hotro@brightlingo.vn', 'hotro@engnest.vn'), 'BrightLingo', 'EngNest'), 'BRIGHTLINGO', 'EngNest'),
            body_text = CASE
              WHEN body_text IS NULL THEN NULL
              ELSE REPLACE(REPLACE(REPLACE(REPLACE(body_text, 'support@brightlingo.vn', 'hotro@engnest.vn'), 'hotro@brightlingo.vn', 'hotro@engnest.vn'), 'BrightLingo', 'EngNest'), 'BRIGHTLINGO', 'EngNest')
            END,
            updated_at = NOW()
        WHERE subject ILIKE '%BrightLingo%'
           OR body_html ILIKE '%BrightLingo%'
           OR COALESCE(body_text, '') ILIKE '%BrightLingo%'
      `);

      await this.db.query(`
        UPDATE settings
        SET value = 'EngNest', updated_at = NOW()
        WHERE key = 'site_name' AND value ILIKE 'brightlingo'
      `);
    } catch (err: any) {
      this.logger.warn(`⚠️ Email template brand sync notice: ${err?.message || err}`);
    }
  }

  private normalizeLegacyBrandText(value: string): string {
    if (!value) return value;
    return value
      .replace(/(?:support|hotro)@brightlingo\.vn/gi, 'hotro@engnest.vn')
      .replace(/Bright\s*Lingo(?![-.a-z0-9])/gi, 'EngNest');
  }

  // Gửi email tài liệu tự động sau khi Paid (BR-05) hoặc Resend từ CMS (BR-06)
  async sendDeliveryEmail(orderId: string, isResend = false, adminId?: number, adminName?: string) {
    // 1. Kiểm tra trạng thái đơn hàng (BR-05: Chỉ Paid mới được gửi, hỗ trợ tìm theo cả id hoặc order_code)
    const orderRes = await this.db.query(
      `SELECT o.*, c.resource_link, COALESCE(o.product_type, c.product_type, 'COURSE') AS resolved_product_type
       FROM orders o
       LEFT JOIN courses c ON (o.course_id = c.id OR o.course_slug = c.slug)
       WHERE o.id = $1 OR o.order_code = $1`,
      [orderId],
    );

    if (orderRes.rows.length === 0) {
      throw new NotFoundException(`Không tìm thấy đơn hàng: ${orderId}`);
    }

    const order = orderRes.rows[0];
    if (order.status !== 'PAID') {
      throw new BadRequestException('Chỉ có thể gửi tài liệu cho đơn hàng đã thanh toán (PAID)');
    }

    // 2. Lấy Email Template đang kích hoạt (BR-11)
    const templateRes = await this.db.query(
      `SELECT * FROM email_templates 
       WHERE code = 'ORDER_PAID_RESOURCE_DELIVERY' AND is_active = true 
       LIMIT 1`,
    );

    const isEbookOrder = String(order.resolved_product_type || 'COURSE').toUpperCase() === 'EBOOK';
    const productTypeLabel = isEbookOrder ? 'Ebook' : 'Khóa học';

    let template = templateRes.rows[0];
    if (!template) {
      // Fallback template mặc định chuẩn giao diện EngNest (khớp đúng ngữ cảnh Ebook / Khóa học)
      template = {
        id: null,
        subject: `[EngNest] Kích hoạt thành công ${productTypeLabel}: {{course_name}} (Đơn hàng #{{order_code}})`,
        body_html: `<div style="font-family: Arial, sans-serif; line-height: 1.6; color: #1e293b; max-width: 600px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 12px; padding: 28px; background-color: #ffffff;">
          <div style="text-align: center; margin-bottom: 24px;">
            <div style="display: inline-block; background-color: #0B6E6E; color: #ffffff; font-weight: bold; font-size: 20px; padding: 10px 20px; border-radius: 8px;">
              EngNest
            </div>
            <h2 style="color: #0B6E6E; margin-top: 16px; margin-bottom: 8px;">Kích hoạt ${productTypeLabel} & Giao tài liệu thành công</h2>
            <p style="color: #64748b; font-size: 14px; margin: 0;">Cảm ơn bạn đã lựa chọn học cùng EngNest</p>
          </div>

          <p>Xin chào <strong>{{customer_name}}</strong>,</p>
          <p>Hệ thống đã xác nhận thanh toán thành công cho đơn hàng <strong>#{{order_code}}</strong> với số tiền <strong>{{amount_paid}}</strong>.</p>

          <div style="background-color: #F0FDF4; border-left: 4px solid #16A34A; padding: 16px; margin: 20px 0; border-radius: 6px;">
            <p style="margin: 0 0 6px 0; font-size: 13px; color: #15803D; font-weight: 600; text-transform: uppercase;">${productTypeLabel} của bạn:</p>
            <p style="margin: 0; font-size: 18px; font-weight: bold; color: #166534;">{{course_name}}</p>
          </div>

          <p>Bạn có thể tải trọn bộ tài liệu, bài giảng và bài tập thực hành theo đường dẫn bảo mật bên dưới:</p>

          <div style="text-align: center; margin: 28px 0;">
            <a href="{{resource_link}}" style="background-color: #0B6E6E; color: #ffffff; padding: 14px 32px; text-decoration: none; border-radius: 8px; font-weight: bold; font-size: 15px; display: inline-block;">
              Tải tài liệu &amp; bài học trọn đời
            </a>
          </div>

          <div style="background-color: #FFF7ED; border: 1px solid #FDBA74; padding: 18px; margin: 20px 0; border-radius: 10px; text-align: center;">
            <p style="margin: 0 0 6px 0; font-size: 14px; font-weight: bold; color: #9A3412;">Tham gia Cộng đồng Tự học tiếng Anh</p>
            <p style="margin: 0 0 14px 0; font-size: 13px; color: #7C2D12;">Kết nối, thực hành mỗi ngày cùng tác giả và các học viên khác ngay sau khi nhận tài liệu.</p>
            <a href="{{community_link}}" style="background-color: #EA580C; color: #ffffff; padding: 12px 26px; text-decoration: none; border-radius: 8px; font-weight: bold; font-size: 14px; display: inline-block;">
              Vào nhóm cộng đồng
            </a>
          </div>

          <div style="background-color: #F8FAFC; border: 1px dashed #CBD5E1; padding: 14px; border-radius: 8px; font-size: 13px; color: #475569;">
            <p style="margin: 0 0 6px 0; font-weight: 600; color: #334155;">Lưu ý quan trọng &amp; Link dự phòng:</p>
            <ul style="margin: 0; padding-left: 20px;">
              <li style="margin-bottom: 6px;">Bạn có thể tải về điện thoại hoặc máy tính để học trọn đời không giới hạn thời gian.</li>
              <li style="margin-bottom: 6px;">Nếu bạn thấy thư này trong mục <strong>Thư rác / Spam</strong> (hoặc không bấm được nút phía trên), vui lòng bấm <strong>“Không phải thư rác” (Report not spam)</strong> để chuyển thư về Hộp thư đến (Inbox), hoặc copy đường dẫn dự phòng bên dưới dán vào trình duyệt.</li>
              <li style="margin-bottom: 4px; word-break: break-all;">Link tải tài liệu dự phòng: <br><a href="{{backup_resource_link}}" style="color: #0B6E6E; font-weight: 600;">{{backup_resource_link}}</a></li>
              <li style="word-break: break-all;">Link nhóm cộng đồng dự phòng: <br><a href="{{community_link}}" style="color: #9A3412; font-weight: 600;">{{community_link}}</a></li>
            </ul>
          </div>

          <hr style="border: none; border-top: 1px solid #E2E8F0; margin: 28px 0;" />

          <div style="font-size: 13px; color: #64748b; line-height: 1.5;">
            <p style="margin: 0 0 4px 0;"><strong>Cần hỗ trợ kỹ thuật hoặc tài liệu?</strong></p>
            <p style="margin: 0;">Hotline / Zalo: <a href="{{support_zalo_url}}" style="color: #0B6E6E; font-weight: bold; text-decoration: none;">{{support_phone}}</a> | Email: <a href="mailto:{{support_email}}" style="color: #0B6E6E; font-weight: bold;">{{support_email}}</a></p>
          </div>
        </div>`,
        body_text: `Xin chào {{customer_name}},\n\nĐơn hàng #{{order_code}} ({{course_name}}) đã thanh toán thành công với số tiền {{amount_paid}}.\n\nLink tải tài liệu trọn đời: {{resource_link}}\nLink tải tài liệu dự phòng (copy dán trình duyệt): {{backup_resource_link}}\n\nTham gia Cộng đồng Tự học tiếng Anh tại: {{community_link}}\n\nLưu ý: Nếu email nằm trong mục Thư rác / Spam, vui lòng bấm "Không phải thư rác" (Report not spam) để chuyển về Hộp thư đến (Inbox) hoặc copy trực tiếp link dự phòng ở trên dán vào trình duyệt.\n\nHotline hỗ trợ: {{support_phone}} | Email: {{support_email}}`,
      };
    }

    // 3. Render các placeholder theo tài liệu BA Mục 9.3
    const { supportEmail, supportPhone, supportZaloUrl, siteName, communityLink } = await this.getBrandingSettings();
    const paymentTime = order.paid_at ? new Date(order.paid_at).toLocaleString('vi-VN') : new Date().toLocaleString('vi-VN');
    const amountPaid = formatVND(order.total_amount);
    const configuredFrontendUrl = this.configService.get<string>('app.frontendUrl');
    const resourceLink = buildOrderDeliveryPageUrl(order.id, configuredFrontendUrl);
    const backupResourceLink = this.resolveBackupResourceLink(order.resource_link, resourceLink);

    const defaultProductTitle = isEbookOrder ? 'Ebook EngNest' : 'Khóa học EngNest';
    const replacements: Record<string, string> = {
      '{{customer_name}}': order.customer_name || 'Học viên',
      '{ho_ten}': order.customer_name || 'Học viên',
      '{{product_type_label}}': productTypeLabel,
      '{{course_name}}': order.course_title || defaultProductTitle,
      '{{course_title}}': order.course_title || defaultProductTitle,
      '{ten_khoa_hoc}': order.course_title || defaultProductTitle,
      '{{order_code}}': order.order_code,
      '{ma_don}': order.order_code,
      '{{amount_paid}}': amountPaid,
      '{so_tien}': amountPaid,
      '{{payment_time}}': paymentTime,
      '{thoi_gian}': paymentTime,
      '{{resource_link}}': resourceLink, // Nút chính giữ nguyên luồng /tai-lieu/<orderId> (BR-11)
      '{link_drive}': resourceLink,
      '{{backup_resource_link}}': backupResourceLink, // Link dự phòng lấy động theo CMS của từng sản phẩm
      '{link_du_phong}': backupResourceLink,
      '{{community_link}}': communityLink,
      '{link_cong_dong}': communityLink,
      '{{support_email}}': supportEmail,
      '{{support_phone}}': supportPhone,
      '{{support_zalo_url}}': supportZaloUrl,
      '{{site_name}}': siteName,
    };

    let subject = template.subject;
    let html = this.stripInlineButtonBackupLinks(template.body_html);
    html = this.ensureCommunityBlockInHtml(html, communityLink);
    html = this.ensureBackupLinksAndSpamNoticeInHtml(html);
    let text = this.ensureCommunityBlockInText(template.body_text || '', communityLink);
    text = this.ensureSpamNoticeInText(text);

    for (const [key, val] of Object.entries(replacements)) {
      subject = subject.replaceAll(key, val);
      html = html.replaceAll(key, val);
      text = text.replaceAll(key, val);
    }

    // Tránh lặp ký hiệu tiền tệ (vd "10.000 ₫đ") nếu template lưu trong DB vẫn ghi "{{amount_paid}}đ"
    html = html.replace(/([₫đ])\s*đ\b/gi, '$1');
    text = text.replace(/([₫đ])\s*đ\b/gi, '$1');

    // Chuẩn hóa thương hiệu cũ BrightLingo -> EngNest & ngữ cảnh Ebook trong tiêu đề
    subject = this.normalizeLegacyBrandText(subject);
    if (isEbookOrder) {
      subject = subject.replace(/Kích hoạt thành công khóa học\s*:/i, 'Kích hoạt thành công Ebook:');
    }
    html = this.normalizeLegacyBrandText(html);
    text = this.normalizeLegacyBrandText(text);

    // 4. Gửi email qua MailService (Resend)
    let emailStatus = 'SENT';
    let providerMsgId = null;
    let lastError = null;

    try {
      const result = await this.mail.sendMail({
        to: order.customer_email,
        subject,
        html,
        text,
      });
      providerMsgId = result.messageId;
    } catch (err: any) {
      emailStatus = 'FAILED';
      lastError = err?.message || 'Unknown email delivery error';
      this.logger.error(`Failed to send delivery email for order #${order.order_code}:`, err);
    }

    // 5. Ghi lịch sử gửi vào bảng email_logs (Mục 9.4)
    const logRes = await this.db.query(
      `SELECT resend_count FROM email_logs WHERE order_id = $1 ORDER BY id DESC LIMIT 1`,
      [order.id],
    );
    const prevResendCount = logRes.rows.length > 0 ? logRes.rows[0].resend_count : 0;
    const currentResendCount = isResend ? prevResendCount + 1 : prevResendCount;

    await this.db.query(
      `INSERT INTO email_logs (
        order_id, recipient_email, template_id, status,
        provider_message_id, send_at, last_error, resend_count
      ) VALUES ($1, $2, $3, $4, $5, NOW(), $6, $7)`,
      [
        order.id,
        order.customer_email,
        template.id || null,
        emailStatus,
        providerMsgId,
        lastError,
        currentResendCount,
      ],
    );

    // 6. Ghi Audit Log nếu đây là thao tác Resend từ Admin (BR-06)
    if (isResend) {
      await this.db.query(
        `INSERT INTO audit_logs (
          admin_id, admin_name, action, target_entity, target_id, details
        ) VALUES ($1, $2, 'RESEND_EMAIL', 'orders', $3, $4)`,
        [
          adminId || null,
          adminName || 'Admin CMS',
          order.id,
          JSON.stringify({
            orderCode: order.order_code,
            resendCount: currentResendCount,
            recipient: order.customer_email,
          }),
        ],
      );
    }

    return {
      success: emailStatus === 'SENT',
      error: lastError,
      providerMessageId: providerMsgId,
      resendCount: currentResendCount,
    };
  }

  private mapTemplateRow(row: any) {
    return {
      id: String(row.id),
      name: row.name,
      title: row.name,
      code: row.code,
      template_key: row.code,
      subject: this.normalizeLegacyBrandText(row.subject),
      body_html: this.normalizeLegacyBrandText(row.body_html),
      body_text: this.normalizeLegacyBrandText(row.body_text || ''),
      is_active: Boolean(row.is_active),
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  async getTemplates() {
    const res = await this.db.query(`SELECT * FROM email_templates ORDER BY id ASC`);
    return res.rows.map((r) => this.mapTemplateRow(r));
  }

  async getTemplateById(id: string) {
    const isNum = !isNaN(Number(id));
    const res = isNum
      ? await this.db.query(`SELECT * FROM email_templates WHERE id = $1 LIMIT 1`, [Number(id)])
      : await this.db.query(
        `SELECT * FROM email_templates WHERE code = $1 OR code = 'ORDER_PAID_RESOURCE_DELIVERY' ORDER BY id ASC LIMIT 1`,
        [id],
      );
    if (res.rows.length === 0) {
      throw new NotFoundException(`Không tìm thấy mẫu email: ${id}`);
    }
    return this.mapTemplateRow(res.rows[0]);
  }

  async updateTemplate(id: string, data: { title?: string; name?: string; subject?: string; body_html?: string; body_text?: string; is_active?: boolean }) {
    const existing = await this.getTemplateById(id);
    const nextName = data.title || data.name || existing.name;
    const nextSubject = data.subject ?? existing.subject;
    const nextHtml = data.body_html ?? existing.body_html;
    const nextText = data.body_text ?? existing.body_text;
    const nextActive = data.is_active !== undefined ? data.is_active : existing.is_active;

    const res = await this.db.query(
      `UPDATE email_templates
       SET name = $1, subject = $2, body_html = $3, body_text = $4, is_active = $5, updated_at = NOW()
       WHERE id = $6
       RETURNING *`,
      [nextName, nextSubject, nextHtml, nextText, nextActive, Number(existing.id)],
    );
    return this.mapTemplateRow(res.rows[0]);
  }

  // Loại bỏ các dòng link dự phòng nằm ngay dưới nút bấm (chỉ giữ duy nhất khối Lưu ý & Link dự phòng ở phía dưới)
  private stripInlineButtonBackupLinks(rawHtml: string): string {
    if (!rawHtml) return rawHtml;
    return rawHtml
      .replace(/<p[^>]*>\s*\(?\s*Hoặc copy link trực tiếp vào trình duyệt:[\s\S]*?<\/p>/gi, '')
      .replace(/<p[^>]*>\s*Link dự phòng:\s*<a[^>]*>(?:\{\{community_link\}\}|\{link_cong_dong\}|https?:\/\/[^<]+)<\/a>\s*<\/p>/gi, '');
  }

  private ensureCommunityBlockInHtml(rawHtml: string, communityLink: string): string {
    if (!rawHtml) return rawHtml;
    if (
      rawHtml.includes('{{community_link}}') ||
      rawHtml.includes('{link_cong_dong}') ||
      rawHtml.includes(communityLink)
    ) {
      return rawHtml;
    }

    const communityCardHtml = `
  <div style="background-color: #FFF7ED; border: 1px solid #FDBA74; padding: 18px; margin: 20px 0; border-radius: 10px; text-align: center;">
    <p style="margin: 0 0 6px 0; font-size: 14px; font-weight: bold; color: #9A3412;">Tham gia Cộng đồng Tự học tiếng Anh</p>
    <p style="margin: 0 0 14px 0; font-size: 13px; color: #7C2D12;">Kết nối, thực hành mỗi ngày cùng tác giả và các học viên khác ngay sau khi thanh toán.</p>
    <a href="{{community_link}}" style="background-color: #EA580C; color: #ffffff; padding: 12px 26px; text-decoration: none; border-radius: 8px; font-weight: bold; font-size: 14px; display: inline-block;">
      Vào nhóm cộng đồng
    </a>
  </div>`;

    const hrIdx = rawHtml.indexOf('<hr');
    if (hrIdx !== -1) {
      return `${rawHtml.slice(0, hrIdx)}${communityCardHtml}\n${rawHtml.slice(hrIdx)}`;
    }
    return `${rawHtml}\n${communityCardHtml}`;
  }

  private ensureCommunityBlockInText(rawText: string, communityLink: string): string {
    if (!rawText) return rawText;
    if (
      rawText.includes('{{community_link}}') ||
      rawText.includes('{link_cong_dong}') ||
      rawText.includes(communityLink)
    ) {
      return rawText;
    }
    return `${rawText}\n\nTham gia Cộng đồng Tự học tiếng Anh tại: {{community_link}}`;
  }

  private resolveBackupResourceLink(rawCmsResourceLink: unknown, fallbackDeliveryUrl: string): string {
    const clean = String(rawCmsResourceLink || '').trim();
    if (/^https?:\/\//i.test(clean)) {
      return clean;
    }
    return fallbackDeliveryUrl;
  }

  private ensureBackupLinksAndSpamNoticeInHtml(rawHtml: string): string {
    if (!rawHtml) return rawHtml;
    if (rawHtml.includes('Không phải thư rác')) {
      return rawHtml;
    }

    const noticeCardHtml = `
  <div style="background-color: #F8FAFC; border: 1px dashed #CBD5E1; padding: 14px; margin: 20px 0; border-radius: 8px; font-size: 13px; color: #475569;">
    <p style="margin: 0 0 6px 0; font-weight: 600; color: #334155;">Lưu ý quan trọng &amp; Link dự phòng:</p>
    <ul style="margin: 0; padding-left: 20px;">
      <li style="margin-bottom: 6px;">Nếu email này nằm trong mục <strong>Thư rác / Spam</strong> (khiến nút bấm phía trên tạm thời không hoạt động), vui lòng bấm <strong>“Không phải thư rác” (Report not spam)</strong> để chuyển thư về Hộp thư đến (Inbox), hoặc copy đường dẫn dự phòng bên dưới dán vào trình duyệt.</li>
      <li style="margin-bottom: 4px; word-break: break-all;">Link tải tài liệu dự phòng: <br><a href="{{backup_resource_link}}" style="color: #0B6E6E; font-weight: 600;">{{backup_resource_link}}</a></li>
      <li style="word-break: break-all;">Link nhóm cộng đồng dự phòng: <br><a href="{{community_link}}" style="color: #9A3412; font-weight: 600;">{{community_link}}</a></li>
    </ul>
  </div>`;

    const hrIdx = rawHtml.indexOf('<hr');
    if (hrIdx !== -1) {
      return `${rawHtml.slice(0, hrIdx)}${noticeCardHtml}\n${rawHtml.slice(hrIdx)}`;
    }
    return `${rawHtml}\n${noticeCardHtml}`;
  }

  private ensureSpamNoticeInText(rawText: string): string {
    if (!rawText) return rawText;
    if (rawText.includes('Không phải thư rác')) {
      return rawText;
    }
    return `${rawText}\n\nLink tải tài liệu dự phòng: {{backup_resource_link}}\nLink nhóm cộng đồng dự phòng: {{community_link}}\nLưu ý: Nếu email nằm trong mục Thư rác / Spam, vui lòng bấm "Không phải thư rác" (Report not spam) để chuyển về Hộp thư đến (Inbox) hoặc copy trực tiếp link dự phòng ở trên dán vào trình duyệt.`;
  }

  // Thông tin thương hiệu/hỗ trợ lấy từ bảng settings (CMS), fallback về cấu hình môi trường.
  private async getBrandingSettings() {
    let supportEmail = this.configService.get<string>('mail.supportEmail', 'hotro@engnest.vn');
    let supportPhone = this.configService.get<string>('mail.supportPhone', '1900 8989');
    let supportZaloUrl = '';
    let siteName = 'EngNest';
    let communityLink = 'https://zalo.me/g/gjztkodbxerccjgkgbn1';

    try {
      const settingsRes = await this.db.query(
        `SELECT key, value FROM settings WHERE key IN ('hotline', 'support_phone', 'support_email', 'zalo_url', 'site_name', 'community_group_url')`,
      );
      const map: Record<string, string> = {};
      for (const row of settingsRes.rows) {
        if (row.value) map[row.key] = String(row.value).trim();
      }
      if (map.hotline || map.support_phone) {
        supportPhone = map.hotline || map.support_phone;
      }
      if (map.support_email) supportEmail = map.support_email;
      if (map.site_name) {
        siteName = this.normalizeLegacyBrandText(map.site_name);
      }
      if (map.zalo_url && map.zalo_url !== 'https://zalo.me/' && map.zalo_url !== 'https://zalo.me') {
        supportZaloUrl = map.zalo_url;
      }
      if (
        map.community_group_url &&
        map.community_group_url !== 'https://facebook.com/groups/' &&
        !map.community_group_url.includes('facebook.com/groups/tienganhtainha') &&
        !map.community_group_url.includes('zolink.vn/cong-dong-tu-hoc-tieng-anh')
      ) {
        communityLink = map.community_group_url;
      }
    } catch {
      // Fallback to defaults
    }

    if (!supportZaloUrl) {
      const digits = supportPhone.replace(/\D/g, '');
      supportZaloUrl = digits.length >= 9 ? `https://zalo.me/${digits}` : `tel:${digits || supportPhone}`;
    }

    return { supportEmail, supportPhone, supportZaloUrl, siteName, communityLink };
  }

  async sendTestEmail(id: string, targetEmail: string) {
    if (!targetEmail) {
      throw new BadRequestException('Vui lòng nhập địa chỉ email nhận thử nghiệm');
    }
    const tpl = await this.getTemplateById(id);
    const { supportEmail, supportPhone, supportZaloUrl, siteName, communityLink } = await this.getBrandingSettings();
    const replacements: Record<string, string> = {
      '{{customer_name}}': 'Học viên Thử Nghiệm',
      '{ho_ten}': 'Học viên Thử Nghiệm',
      '{{course_name}}': 'Ebook “Tôi tự học tiếng Anh” + 2 Quà tặng (Bản Test)',
      '{{course_title}}': 'Ebook “Tôi tự học tiếng Anh” + 2 Quà tặng (Bản Test)',
      '{ten_khoa_hoc}': 'Ebook “Tôi tự học tiếng Anh” + 2 Quà tặng (Bản Test)',
      '{{order_code}}': 'EN-TEST-9999',
      '{ma_don}': 'EN-TEST-9999',
      '{{amount_paid}}': '199.000',
      '{so_tien}': '199.000',
      '{{payment_time}}': new Date().toLocaleString('vi-VN'),
      '{thoi_gian}': new Date().toLocaleString('vi-VN'),
      '{{resource_link}}': 'https://tuhoctienganh-edu.vercel.app/tai-lieu/demo-order',
      '{link_drive}': 'https://tuhoctienganh-edu.vercel.app/tai-lieu/demo-order',
      '{{backup_resource_link}}': 'https://pub-7882fb2772604ee8b8c80f6aa7e66d0a.r2.dev/documents/engnest-tieng-anh-giao-tiep-co-ban.pdf',
      '{link_du_phong}': 'https://pub-7882fb2772604ee8b8c80f6aa7e66d0a.r2.dev/documents/engnest-tieng-anh-giao-tiep-co-ban.pdf',
      '{{community_link}}': communityLink,
      '{link_cong_dong}': communityLink,
      '{{support_email}}': supportEmail,
      '{{support_phone}}': supportPhone,
      '{{support_zalo_url}}': supportZaloUrl,
      '{{site_name}}': siteName,
    };

    let subject = `[TEST] ${tpl.subject}`;
    let html = this.stripInlineButtonBackupLinks(tpl.body_html);
    html = this.ensureCommunityBlockInHtml(html, communityLink);
    html = this.ensureBackupLinksAndSpamNoticeInHtml(html);
    let text = this.ensureCommunityBlockInText(tpl.body_text || '', communityLink);
    text = this.ensureSpamNoticeInText(text);
    for (const [k, v] of Object.entries(replacements)) {
      subject = subject.replaceAll(k, v);
      html = html.replaceAll(k, v);
      text = text.replaceAll(k, v);
    }
    subject = this.normalizeLegacyBrandText(subject);
    html = this.normalizeLegacyBrandText(html).replace(/([₫đ])\s*đ\b/gi, '$1');
    text = this.normalizeLegacyBrandText(text).replace(/([₫đ])\s*đ\b/gi, '$1');

    await this.mail.sendMail({
      to: targetEmail,
      subject,
      html,
      text,
    });

    return {
      success: true,
      message: `Đã gửi email thử nghiệm tới ${targetEmail}`,
    };
  }
}
