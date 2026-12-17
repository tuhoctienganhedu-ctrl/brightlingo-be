import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
  OnModuleInit,
  Logger,
} from '@nestjs/common';
import { DatabaseService } from '@/core/database';
import { SecurityUtil } from '@/common/security/security.util';
import { AuditService } from '@/modules/audit/audit.service';

export const RESERVED_COURSE_SLUGS = new Set([
  'admin',
  'api',
  'checkout',
  'payment',
  'payments',
  'policies',
  'policy',
  'chinh-sach',
  'khoa-hoc',
  'ebook',
  'ebooks',
  'ebook-khoa-hoc',
  'courses',
  'orders',
  'leads',
  'coupons',
  'auth',
  'login',
  'register',
  'dang-ky',
  'dashboard',
  'settings',
  'danh-gia',
  'loi-ich',
  'giao-tai-lieu-so',
  'chinh-sach-thanh-toan',
  'chinh-sach-bao-mat',
  'dieu-khoan-su-dung',
  'uploads',
  'sitemap',
  'robots',
  'categories',
]);

@Injectable()
export class CoursesService implements OnModuleInit {
  private static readonly DEFAULT_PROMO_LABEL = 'Ưu đãi ra mắt:';
  private readonly logger = new Logger(CoursesService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly auditService: AuditService,
  ) {}

  async onModuleInit() {
    await this.ensureCategoriesVisibilityColumn();
    await this.ensureCategoriesScopeColumn();
    await this.ensureProductTypeColumn();
    await this.ensurePromoLabelColumn();
    await this.cleanupCourseData();
  }

  private normalizeCategoryScope(raw?: unknown): 'EBOOK' | 'COURSE' | 'BOTH' {
    const normalized = String(raw || '').trim().toUpperCase();
    if (normalized === 'EBOOK' || normalized === 'COURSE' || normalized === 'BOTH') {
      return normalized;
    }
    return 'BOTH';
  }

  private async ensureCategoriesScopeColumn() {
    try {
      await this.db.query(
        `ALTER TABLE categories ADD COLUMN IF NOT EXISTS product_scope VARCHAR(20) NOT NULL DEFAULT 'BOTH'`,
      );
    } catch (error) {
      this.logger.warn(
        `Không thể tự động kiểm tra cột product_scope trên bảng categories: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  private normalizeProductType(raw?: unknown): 'EBOOK' | 'COURSE' {
    return String(raw || '').trim().toUpperCase() === 'EBOOK' ? 'EBOOK' : 'COURSE';
  }

  private async ensureProductTypeColumn() {
    try {
      await this.db.query(
        `ALTER TABLE courses ADD COLUMN IF NOT EXISTS product_type VARCHAR(20) NOT NULL DEFAULT 'COURSE'`,
      );
    } catch (error) {
      this.logger.warn(
        `Không thể tự động kiểm tra cột product_type trên bảng courses: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  private normalizePromoLabelInput(raw: unknown): string | null {
    if (raw === null || raw === undefined) return null;
    const cleaned = SecurityUtil.sanitizeText(String(raw)).trim().slice(0, 120);
    return cleaned || null;
  }

  private async ensurePromoLabelColumn() {
    try {
      await this.db.query(
        `ALTER TABLE courses ADD COLUMN IF NOT EXISTS promo_label VARCHAR(120)`,
      );
    } catch (error) {
      this.logger.warn(
        `Không thể tự động kiểm tra cột promo_label trên bảng courses: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  private async ensureCategoriesVisibilityColumn() {
    try {
      await this.db.query(
        `ALTER TABLE categories ADD COLUMN IF NOT EXISTS is_hidden BOOLEAN NOT NULL DEFAULT false`,
      );
    } catch (error) {
      this.logger.warn(
        `Không thể tự động kiểm tra cột is_hidden trên bảng categories: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /**
   * Tự động dọn dẹp và chuẩn hóa dữ liệu khóa học, thương hiệu (C6, H1, N-19, L4)
   */
  private async cleanupCourseData() {
    try {
      // 1. Gắn file tài liệu học tập mặc định cho các khóa học trống hoặc còn placeholder mẫu cũ (giữ nguyên link R2 và Google Drive thật)
      await this.db.query(`
        UPDATE courses 
        SET resource_link = 'https://pub-7882fb2772604ee8b8c80f6aa7e66d0a.r2.dev/documents/engnest-tieng-anh-giao-tiep-co-ban.pdf'
        WHERE resource_link IS NULL 
           OR resource_link = '' 
           OR resource_link ILIKE '%brightlingo%'
           OR resource_link ILIKE '%tai-lieu-english-for-real-life-vip%'
           OR resource_link ILIKE '%test-engnest-demo%';
      `);

      // 2. Sửa ảnh DevGear ở khóa english-for-real-life (Fix C6)
      await this.db.query(`
        UPDATE courses 
        SET image = 'https://images.unsplash.com/photo-1522202176988-66273c2fd55f?auto=format&fit=crop&w=1200&q=80',
            og_image = 'https://images.unsplash.com/photo-1522202176988-66273c2fd55f?auto=format&fit=crop&w=1200&q=80'
        WHERE slug = 'english-for-real-life' AND (image ILIKE '%image-1793184755340%' OR image ILIKE '%devgear%')
      `);

      // 3. Đa dạng hóa thời lượng khóa học thay vì 16/18 khóa bị ghi cứng "16 giờ" (Fix H1)
      const durationMap: Record<string, string> = {
        'business-english-for-global-work': '24 giờ',
        'phong-van-xin-viec-tap-doan-da-quoc-gia': '10 giờ',
        'cau-truc-cau-va-phan-xa-dat-cau-nhanh': '8 giờ',
        'tieng-anh-hop-meeting-va-brainstorming': '14 giờ',
        'viet-email-thuong-mai-chuyen-nghiep': '6 giờ',
        'he-thong-12-thi-ung-dung-thuc-te': '12 giờ',
        'english-for-real-life': '12 giờ',
        'bo-de-du-doan-ielts-quy-moi-nhat': '20 giờ',
        'ielts-writing-master-kit': '22 giờ',
        'tieng-anh-nha-hang-cafe-smalltalk': '8 giờ',
        'hack-3000-tu-vung-theo-chu-de': '15 giờ',
        'phan-xa-giao-tiep-30-ngay': '18 giờ',
        'lay-goc-tieng-anh-tu-so-0': '16 giờ',
        'toeic-900-cap-toc-nghe-doc': '28 giờ',
        'ngu-phap-1000-mau-cau-so': '14 giờ',
        'thuyet-trinh-dam-phan-tieng-anh': '16 giờ',
        'phat-am-chuan-my-shadowing': '10 giờ',
        'ielts-reading-skimming-scanning': '18 giờ',
        'dam-thoai-du-lich-san-bay': '7 giờ',
        'ielts-speaking-band-8-formula': '15 giờ',
      };

      for (const [slug, dur] of Object.entries(durationMap)) {
        await this.db.query(`
          UPDATE courses 
          SET video_demo_duration = $1,
              curriculum = jsonb_set(
                COALESCE(curriculum, '{}'::jsonb),
                '{totalDuration}',
                to_jsonb($2::text)
              )
          WHERE slug = $3 AND (video_demo_duration IS NULL OR video_demo_duration = '16 giờ' OR video_demo_duration = '9 giờ' OR video_demo_duration = 'Tổng thời lượng: 16 giờ')
        `, [dur, dur, slug]);
      }

      // 4. Sửa FAQ con 3 tuổi ở các khóa người lớn (Fix H1)
      const adultCourses = ['thuyet-trinh-dam-phan-tieng-anh', 'english-for-real-life', 'hack-3000-tu-vung-theo-chu-de'];
      for (const slug of adultCourses) {
        const res = await this.db.query('SELECT curriculum FROM courses WHERE slug = $1', [slug]);
        if (res.rows.length > 0 && res.rows[0].curriculum?.faqs) {
          let faqs = res.rows[0].curriculum.faqs;
          let changed = false;
          faqs = faqs.map((f: any) => {
            if (f.question && (f.question.includes('3 tuổi') || f.question.includes('Con tôi'))) {
              changed = true;
              return {
                id: f.id || 'faq-adult',
                question: 'Người đi làm bận rộn có theo kịp lộ trình không?',
                answer: 'Hoàn toàn kịp bạn nhé! Các bài học được thiết kế cô đọng 10-15 phút, tài liệu tải về máy học trọn đời linh hoạt.'
              };
            }
            return f;
          });
          if (changed) {
            await this.db.query(`
              UPDATE courses 
              SET curriculum = jsonb_set(curriculum, '{faqs}', $1::jsonb) 
              WHERE slug = $2
            `, [JSON.stringify(faqs), slug]);
          }
        }
      }

      // 5. Chuẩn hóa email admin trong bảng admins và audit_logs (Fix C6, L4)
      await this.db.query(`
        UPDATE admins SET email = 'admin@engnest.vn' WHERE email ILIKE '%brightlingo%'
      `);
      await this.db.query(`
        UPDATE audit_logs SET actor_email = 'admin@engnest.vn' WHERE actor_email ILIKE '%brightlingo%'
      `);

      // 6. Dọn sạch vòng lặp hoặc rule cũ trùng slug đang hoạt động trong settings.redirects_301
      await this.cleanupStaleRedirectRules();

      // 7. Bảo toàn hoàn toàn giáo trình tùy chỉnh từ CMS (không tự động ghi đè VOA mẫu khi sections rỗng hoặc < 4 phần)
      this.logger.log('✅ Course data & branding cleanup completed successfully');
    } catch (err: any) {
      this.logger.warn(`⚠️ Course data cleanup notice: ${err?.message || err}`);
    }
  }

  private normalizeRedirectPath(path: string): string {
    const clean = String(path || '').trim().replace(/\/+$/, '');
    if (!clean) return '';
    return clean.startsWith('/') ? clean : `/${clean}`;
  }

  private extractSlugFromPath(path: string): string {
    return this.normalizeRedirectPath(path)
      .replace(/^\/(khoa-hoc|ebook|checkout)\//i, '')
      .replace(/^\//, '')
      .toLowerCase();
  }

  private sanitizeRedirectRules(
    rules: any[],
    activeSlugs: Set<string>,
    activeFullPaths: Set<string>,
  ): any[] {
    if (!Array.isArray(rules)) return [];

    const mapByFrom = new Map<string, any>();
    for (const rule of rules) {
      if (!rule || typeof rule !== 'object') continue;
      const from = this.normalizeRedirectPath(rule.from);
      const to = this.normalizeRedirectPath(rule.to);
      if (!from || !to || from === to) continue;

      // Tuyệt đối không redirect từ đường dẫn đang hoạt động thật của sản phẩm
      if (activeFullPaths.has(from.toLowerCase())) continue;

      const fromSlug = this.extractSlugFromPath(from);
      const toSlug = this.extractSlugFromPath(to);
      if (fromSlug && activeSlugs.has(fromSlug) && fromSlug !== toSlug) {
        continue;
      }

      if (!mapByFrom.has(from)) {
        mapByFrom.set(from, { ...rule, from, to });
      }
    }

    const clean: any[] = [];
    for (const [from, rule] of mapByFrom.entries()) {
      let currentTarget = rule.to;
      const visited = new Set<string>([from]);
      let isCycle = false;

      for (let hop = 0; hop < 8; hop++) {
        if (visited.has(currentTarget)) {
          isCycle = true;
          break;
        }
        const nextRule = mapByFrom.get(currentTarget);
        if (!nextRule) break;
        visited.add(currentTarget);
        currentTarget = nextRule.to;
      }

      if (isCycle || currentTarget === from) continue;
      clean.push({ ...rule, from, to: currentTarget });
    }

    return clean;
  }

  private async loadActiveSlugSets(): Promise<{ activeSlugs: Set<string>; activeFullPaths: Set<string> }> {
    const activeRes = await this.db.query(
      `SELECT slug, COALESCE(product_type, 'COURSE') AS product_type
       FROM courses
       WHERE deleted_at IS NULL`,
    );
    const activeSlugs = new Set<string>();
    const activeFullPaths = new Set<string>();
    for (const row of activeRes.rows) {
      const s = String(row.slug || '').trim().toLowerCase();
      if (!s) continue;
      const seg = String(row.product_type || 'COURSE').toUpperCase() === 'EBOOK' ? 'ebook' : 'khoa-hoc';
      activeSlugs.add(s);
      activeFullPaths.add(`/${seg}/${s}`);
    }
    return { activeSlugs, activeFullPaths };
  }

  private async cleanupStaleRedirectRules() {
    try {
      const redRes = await this.db.query(`SELECT value FROM settings WHERE key = 'redirects_301'`);
      if (!redRes.rows[0]?.value) return;
      const rawRules = JSON.parse(redRes.rows[0].value);
      if (!Array.isArray(rawRules)) return;

      const { activeSlugs, activeFullPaths } = await this.loadActiveSlugSets();
      const cleaned = this.sanitizeRedirectRules(rawRules, activeSlugs, activeFullPaths);
      const nextValue = JSON.stringify(cleaned);
      if (nextValue !== JSON.stringify(rawRules)) {
        await this.db.query(
          `UPDATE settings SET value = $1, updated_at = NOW() WHERE key = 'redirects_301'`,
          [nextValue],
        );
        this.logger.log(`✅ Cleaned cyclic/stale redirects_301 (${rawRules.length} -> ${cleaned.length})`);
      }
    } catch (err: any) {
      this.logger.warn(`⚠️ redirects_301 cleanup skipped: ${err?.message || err}`);
    }
  }

  private normalizeCategorySlug(rawText: string): string {
    return rawText
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/đ/g, 'd')
      .replace(/Đ/g, 'D')
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9\s-]/g, '')
      .replace(/\s+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 50);
  }

  // Lấy danh sách danh mục (Categories) kèm phạm vi Ebook/Khóa học và số lượng sản phẩm đang sử dụng
  async getCategories(includeHidden: boolean = false, productType?: string) {
    const conditions: string[] = [];
    const params: any[] = [];

    if (!includeHidden) {
      conditions.push('COALESCE(cat.is_hidden, false) = false');
    }

    const normalizedType = String(productType || '').trim().toUpperCase();
    if (normalizedType === 'EBOOK' || normalizedType === 'COURSE') {
      params.push(normalizedType);
      conditions.push(`UPPER(COALESCE(cat.product_scope, 'BOTH')) IN ($${params.length}, 'BOTH')`);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const res = await this.db.query(
      `SELECT cat.id,
              cat.name,
              cat.slug,
              cat.description,
              COALESCE(cat.display_order, 0)::int AS display_order,
              COALESCE(cat.is_hidden, false) AS is_hidden,
              COALESCE(cat.product_scope, 'BOTH') AS product_scope,
              cat.created_at,
              COUNT(c.id) FILTER (WHERE c.deleted_at IS NULL)::int AS course_count
       FROM categories cat
       LEFT JOIN courses c ON c.category_id = cat.id
       ${whereClause}
       GROUP BY cat.id, cat.name, cat.slug, cat.description, cat.display_order, cat.is_hidden, cat.product_scope, cat.created_at
       ORDER BY COALESCE(cat.display_order, 0) ASC, cat.created_at ASC`,
      params,
    );

    return res.rows.map((row) => ({
      id: row.id,
      name: row.name,
      slug: row.slug,
      description: row.description || '',
      display_order: Number(row.display_order ?? 0),
      is_hidden: Boolean(row.is_hidden),
      product_scope: this.normalizeCategoryScope(row.product_scope),
      course_count: Number(row.course_count ?? 0),
      created_at: row.created_at,
    }));
  }

  // Tạo danh mục Ebook / Khóa học mới (Admin)
  async createCategory(
    data: {
      name?: string;
      slug?: string;
      description?: string;
      display_order?: number;
      product_scope?: 'EBOOK' | 'COURSE' | 'BOTH';
      productScope?: 'EBOOK' | 'COURSE' | 'BOTH';
    },
    adminUser?: { id?: number | string; sub?: number | string; name?: string; email?: string },
  ) {
    const name = SecurityUtil.sanitizeText(data?.name || '').trim();
    if (!name) {
      throw new BadRequestException('Vui lòng nhập tên danh mục.');
    }
    if (name.length > 100) {
      throw new BadRequestException('Tên danh mục không được vượt quá 100 ký tự.');
    }

    const rawSlugInput = SecurityUtil.sanitizeText(data?.slug || '').trim() || name;
    const slug = this.normalizeCategorySlug(rawSlugInput);
    if (!slug) {
      throw new BadRequestException('Đường dẫn (slug) danh mục không hợp lệ.');
    }
    if (RESERVED_COURSE_SLUGS.has(slug)) {
      throw new BadRequestException(
        `Đường dẫn "${slug}" trùng với route hệ thống được bảo lưu. Vui lòng chọn slug khác.`,
      );
    }

    const existingRes = await this.db.query(
      `SELECT id FROM categories WHERE id = $1 OR slug = $2 LIMIT 1`,
      [slug, slug],
    );
    if (existingRes.rows.length > 0) {
      throw new ConflictException(`Danh mục với đường dẫn "${slug}" đã tồn tại.`);
    }

    const description = SecurityUtil.sanitizeText(data?.description || '').trim();
    const orderNum =
      data?.display_order !== undefined && Number.isFinite(Number(data.display_order))
        ? Math.max(0, Math.floor(Number(data.display_order)))
        : 0;
    const productScope = this.normalizeCategoryScope(data?.product_scope ?? data?.productScope ?? 'BOTH');

    const inserted = await this.db.query(
      `INSERT INTO categories (id, name, slug, description, display_order, product_scope)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, name, slug, description, display_order, product_scope, created_at`,
      [slug, name, slug, description || null, orderNum, productScope],
    );

    const created = inserted.rows[0];
    const adminIdNum =
      adminUser?.id || adminUser?.sub ? Number(adminUser.id || adminUser.sub) : undefined;
    await this.auditService.log({
      adminId: adminIdNum,
      adminName: adminUser?.name || adminUser?.email || 'Admin',
      action: 'CREATE_CATEGORY',
      targetEntity: 'categories',
      targetId: created.id,
      details: {
        name: created.name,
        slug: created.slug,
        display_order: created.display_order,
        product_scope: productScope,
      },
    });

    return {
      id: created.id,
      name: created.name,
      slug: created.slug,
      description: created.description || '',
      display_order: Number(created.display_order ?? 0),
      is_hidden: false,
      product_scope: this.normalizeCategoryScope(created.product_scope),
      course_count: 0,
      created_at: created.created_at,
    };
  }

  // Ẩn / Hiện danh mục khóa học (Chặn ẩn nếu đang có khóa học thuộc danh mục)
  async setCategoryVisibility(
    id: string,
    isHidden: boolean,
    adminUser?: { id?: number | string; sub?: number | string; name?: string; email?: string },
  ) {
    const existingRes = await this.db.query(
      `SELECT id, name, slug, description, COALESCE(display_order, 0)::int AS display_order
       FROM categories WHERE id = $1 LIMIT 1`,
      [id],
    );
    if (existingRes.rows.length === 0) {
      throw new NotFoundException('Không tìm thấy danh mục.');
    }

    const usageRes = await this.db.query(
      `SELECT COUNT(*)::int AS total FROM courses WHERE category_id = $1 AND deleted_at IS NULL`,
      [id],
    );
    const activeCoursesCount = Number(usageRes.rows[0]?.total ?? 0);

    if (isHidden && activeCoursesCount > 0) {
      throw new BadRequestException(
        `Không thể ẩn danh mục “${existingRes.rows[0].name}” vì đang có ${activeCoursesCount} khóa học thuộc danh mục này. Vui lòng chuyển danh mục cho các khóa học đó trước.`,
      );
    }

    const updated = await this.db.query(
      `UPDATE categories
       SET is_hidden = $1
       WHERE id = $2
       RETURNING id, name, slug, description, display_order, is_hidden, created_at`,
      [Boolean(isHidden), id],
    );

    const row = updated.rows[0];
    const adminIdNum =
      adminUser?.id || adminUser?.sub ? Number(adminUser.id || adminUser.sub) : undefined;
    await this.auditService.log({
      adminId: adminIdNum,
      adminName: adminUser?.name || adminUser?.email || 'Admin',
      action: isHidden ? 'HIDE_CATEGORY' : 'SHOW_CATEGORY',
      targetEntity: 'categories',
      targetId: row.id,
      details: { name: row.name, is_hidden: Boolean(row.is_hidden) },
    });

    return {
      id: row.id,
      name: row.name,
      slug: row.slug,
      description: row.description || '',
      display_order: Number(row.display_order ?? 0),
      is_hidden: Boolean(row.is_hidden),
      course_count: activeCoursesCount,
      created_at: row.created_at,
    };
  }

  // Cập nhật danh mục Ebook / Khóa học (Admin)
  async updateCategory(
    id: string,
    data: {
      name?: string;
      slug?: string;
      description?: string;
      display_order?: number;
      product_scope?: 'EBOOK' | 'COURSE' | 'BOTH';
      productScope?: 'EBOOK' | 'COURSE' | 'BOTH';
    },
    adminUser?: { id?: number | string; sub?: number | string; name?: string; email?: string },
  ) {
    const existingRes = await this.db.query(
      `SELECT id, name, slug, description, display_order, COALESCE(product_scope, 'BOTH') AS product_scope FROM categories WHERE id = $1 LIMIT 1`,
      [id],
    );
    if (existingRes.rows.length === 0) {
      throw new NotFoundException('Không tìm thấy danh mục cần cập nhật.');
    }

    const current = existingRes.rows[0];
    const name =
      data?.name !== undefined
        ? SecurityUtil.sanitizeText(data.name).trim()
        : current.name;
    if (!name) {
      throw new BadRequestException('Vui lòng nhập tên danh mục.');
    }
    if (name.length > 100) {
      throw new BadRequestException('Tên danh mục không được vượt quá 100 ký tự.');
    }

    const nextSlug =
      data?.slug !== undefined && data.slug.trim()
        ? this.normalizeCategorySlug(SecurityUtil.sanitizeText(data.slug))
        : current.slug;
    if (!nextSlug) {
      throw new BadRequestException('Đường dẫn (slug) danh mục không hợp lệ.');
    }
    if (RESERVED_COURSE_SLUGS.has(nextSlug)) {
      throw new BadRequestException(
        `Đường dẫn "${nextSlug}" trùng với route hệ thống được bảo lưu.`,
      );
    }

    const dupRes = await this.db.query(
      `SELECT id FROM categories WHERE slug = $1 AND id <> $2 LIMIT 1`,
      [nextSlug, id],
    );
    if (dupRes.rows.length > 0) {
      throw new ConflictException(`Đường dẫn "${nextSlug}" đã được sử dụng bởi danh mục khác.`);
    }

    const description =
      data?.description !== undefined
        ? SecurityUtil.sanitizeText(data.description).trim()
        : current.description || '';
    const displayOrder =
      data?.display_order !== undefined && Number.isFinite(Number(data.display_order))
        ? Math.max(0, Math.floor(Number(data.display_order)))
        : Number(current.display_order ?? 0);
    const productScope =
      data?.product_scope !== undefined || data?.productScope !== undefined
        ? this.normalizeCategoryScope(data.product_scope ?? data.productScope)
        : this.normalizeCategoryScope(current.product_scope);

    const updated = await this.db.query(
      `UPDATE categories
       SET name = $1, slug = $2, description = $3, display_order = $4, product_scope = $5
       WHERE id = $6
       RETURNING id, name, slug, description, display_order, is_hidden, product_scope, created_at`,
      [name, nextSlug, description || null, displayOrder, productScope, id],
    );

    // Đồng bộ tên danh mục hiển thị trên các khóa học thuộc danh mục này
    if (name !== current.name) {
      await this.db.query(
        `UPDATE courses SET category_name = $1 WHERE category_id = $2`,
        [name, id],
      );
    }

    const row = updated.rows[0];
    const adminIdNum =
      adminUser?.id || adminUser?.sub ? Number(adminUser.id || adminUser.sub) : undefined;
    await this.auditService.log({
      adminId: adminIdNum,
      adminName: adminUser?.name || adminUser?.email || 'Admin',
      action: 'UPDATE_CATEGORY',
      targetEntity: 'categories',
      targetId: row.id,
      details: {
        name: row.name,
        slug: row.slug,
        display_order: row.display_order,
        product_scope: productScope,
      },
    });

    const countRes = await this.db.query(
      `SELECT COUNT(*)::int AS total FROM courses WHERE category_id = $1 AND deleted_at IS NULL`,
      [id],
    );

    return {
      id: row.id,
      name: row.name,
      slug: row.slug,
      description: row.description || '',
      display_order: Number(row.display_order ?? 0),
      is_hidden: Boolean(row.is_hidden),
      product_scope: this.normalizeCategoryScope(row.product_scope),
      course_count: Number(countRes.rows[0]?.total ?? 0),
      created_at: row.created_at,
    };
  }

  // Xóa danh mục khóa học (Chặn nếu còn khóa học đang thuộc danh mục)
  async deleteCategory(
    id: string,
    adminUser?: { id?: number | string; sub?: number | string; name?: string; email?: string },
  ) {
    const existingRes = await this.db.query(
      `SELECT id, name, slug FROM categories WHERE id = $1 LIMIT 1`,
      [id],
    );
    if (existingRes.rows.length === 0) {
      throw new NotFoundException('Không tìm thấy danh mục cần xóa.');
    }

    const usageRes = await this.db.query(
      `SELECT COUNT(*)::int AS total FROM courses WHERE category_id = $1 AND deleted_at IS NULL`,
      [id],
    );
    const activeCoursesCount = Number(usageRes.rows[0]?.total ?? 0);
    if (activeCoursesCount > 0) {
      throw new BadRequestException(
        `Không thể xóa danh mục này vì đang có ${activeCoursesCount} khóa học sử dụng. Hãy chuyển danh mục của các khóa học đó trước.`,
      );
    }

    await this.db.query(`DELETE FROM categories WHERE id = $1`, [id]);

    const adminIdNum =
      adminUser?.id || adminUser?.sub ? Number(adminUser.id || adminUser.sub) : undefined;
    await this.auditService.log({
      adminId: adminIdNum,
      adminName: adminUser?.name || adminUser?.email || 'Admin',
      action: 'DELETE_CATEGORY',
      targetEntity: 'categories',
      targetId: id,
      details: { name: existingRes.rows[0].name, slug: existingRes.rows[0].slug },
    });

    return { success: true, id };
  }

  // Lấy chi tiết 1 Ebook / Khóa học theo id hoặc slug
  // BẢO MẬT: Public query tuyệt đối không JOIN bảng orders, không tính tổng doanh thu, không lấy resource_link / bank_info
  async getBySlug(slug: string, isAdmin: boolean = false, visited: Set<string> = new Set()) {
    const normalizedLookup = String(slug || '').trim().toLowerCase();
    if (!normalizedLookup || visited.has(normalizedLookup) || visited.size > 5) {
      throw new NotFoundException(`Không tìm thấy khóa học với ID/Slug: ${slug}`);
    }
    visited.add(normalizedLookup);
    const query = isAdmin
      ? `
        SELECT c.id, c.slug, COALESCE(c.product_type, 'COURSE') AS product_type,
               c.category_id, c.category_name, c.tag_badge, c.type_badge, c.title,
               c.rating, c.reviews_count, c.students_count, c.last_updated,
               c.price, c.original_price, c.discount_percent, c.promo_label, c.image,
               c.video_demo_title, c.video_demo_duration, c.video_demo_subtitle, c.video_url,
               c.benefits, c.curriculum, c.bank_info, c.views_count, c.is_featured, c.status,
               c.resource_link, c.seo_title, c.seo_description, c.og_image,
               COUNT(o.id) FILTER (WHERE o.status = 'PAID')::int AS buyers_count,
               COALESCE(SUM(o.total_amount) FILTER (WHERE o.status = 'PAID'), 0)::int AS real_revenue,
               COUNT(o.id)::int AS created_count
        FROM courses c
        LEFT JOIN orders o ON (c.id = o.course_id OR c.slug = o.course_slug)
        WHERE (c.slug = $1 OR c.id = $1) AND c.deleted_at IS NULL
        GROUP BY c.id
      `
      : `
        SELECT c.id, c.slug, COALESCE(c.product_type, 'COURSE') AS product_type,
               c.category_id, c.category_name, c.tag_badge, c.type_badge, c.title,
               c.rating, c.reviews_count, c.students_count, c.last_updated,
               c.price, c.original_price, c.discount_percent, c.promo_label, c.image,
               c.video_demo_title, c.video_demo_duration, c.video_demo_subtitle, c.video_url,
               c.benefits, c.curriculum, c.is_featured, c.status,
               c.seo_title, c.seo_description, c.og_image
        FROM courses c
        WHERE (c.slug = $1 OR c.id = $1)
          AND c.deleted_at IS NULL
          AND UPPER(c.status) = 'PUBLISHED'
        LIMIT 1
      `;

    const res = await this.db.query(query, [slug]);

    if (res.rows.length === 0) {
      // Kiểm tra bảng chuyển hướng 301 (nếu đã đổi slug trước đó)
      try {
        const redRes = await this.db.query(`SELECT value FROM settings WHERE key = 'redirects_301'`);
        if (redRes.rows[0]?.value) {
          const rules = JSON.parse(redRes.rows[0].value);
          const matched = Array.isArray(rules)
            ? rules.find(
                (r: any) =>
                  r.from === `/khoa-hoc/${slug}` ||
                  r.from === `/ebook/${slug}` ||
                  r.from === slug ||
                  r.from?.replace(/^\/(khoa-hoc|ebook)\//, '') === slug,
              )
            : null;
          if (matched && matched.to) {
            const targetSlug = matched.to.replace(/^\/(khoa-hoc|ebook)\//, '').replace(/^\//, '').trim();
            if (targetSlug && targetSlug.toLowerCase() !== normalizedLookup && !visited.has(targetSlug.toLowerCase())) {
              return this.getBySlug(targetSlug, isAdmin, visited);
            }
          }
        }
      } catch {
        // Ignore redirect parse error
      }
      throw new NotFoundException(`Không tìm thấy khóa học với ID/Slug: ${slug}`);
    }

    const row = res.rows[0];
    return this.mapToDto(row, isAdmin);
  }

  // Lấy danh sách tất cả Ebook & Khóa học (hỗ trợ lọc theo categoryId & productType)
  // BẢO MẬT: Public API không JOIN bảng orders, không tính/trả tổng doanh thu hay sắp xếp theo doanh thu
  async getAll(categoryId?: string, isAdmin: boolean = false, productType?: string) {
    const params: any[] = [];
    let query = isAdmin
      ? `
        SELECT c.id, c.slug, COALESCE(c.product_type, 'COURSE') AS product_type,
               c.category_id, c.category_name, c.tag_badge, c.type_badge, c.title,
               c.rating, c.reviews_count, c.students_count, c.last_updated,
               c.price, c.original_price, c.discount_percent, c.promo_label, c.image,
               c.video_demo_title, c.video_demo_duration, c.video_demo_subtitle, c.video_url,
               c.benefits, c.curriculum, c.bank_info, c.views_count, c.is_featured, c.status,
               c.resource_link, c.seo_title, c.seo_description, c.og_image,
               COUNT(o.id) FILTER (WHERE o.status = 'PAID')::int AS buyers_count,
               COALESCE(SUM(o.total_amount) FILTER (WHERE o.status = 'PAID'), 0)::int AS real_revenue,
               COUNT(o.id)::int AS created_count
        FROM courses c
        LEFT JOIN orders o ON (c.id = o.course_id OR c.slug = o.course_slug)
        WHERE c.deleted_at IS NULL
      `
      : `
        SELECT c.id, c.slug, COALESCE(c.product_type, 'COURSE') AS product_type,
               c.category_id, c.category_name, c.tag_badge, c.type_badge, c.title,
               c.rating, c.reviews_count, c.students_count, c.last_updated,
               c.price, c.original_price, c.discount_percent, c.promo_label, c.image,
               c.video_demo_title, c.video_demo_duration, c.video_demo_subtitle, c.video_url,
               c.benefits, c.curriculum, c.is_featured, c.status,
               c.seo_title, c.seo_description, c.og_image
        FROM courses c
        WHERE c.deleted_at IS NULL
          AND UPPER(c.status) = 'PUBLISHED'
      `;

    if (categoryId && categoryId !== 'all') {
      params.push(categoryId);
      query += ` AND (c.category_id = $${params.length} OR c.slug = $${params.length})`;
    }

    const normalizedType = String(productType || '').trim().toUpperCase();
    if (normalizedType === 'EBOOK' || normalizedType === 'COURSE') {
      params.push(normalizedType);
      query += ` AND UPPER(COALESCE(c.product_type, 'COURSE')) = $${params.length}`;
    }

    if (isAdmin) {
      query += ` GROUP BY c.id ORDER BY CASE WHEN UPPER(COALESCE(c.product_type, 'COURSE')) = 'EBOOK' THEN 0 ELSE 1 END ASC, c.created_at DESC, c.id ASC`;
    } else {
      query += ` ORDER BY CASE WHEN UPPER(COALESCE(c.product_type, 'COURSE')) = 'EBOOK' THEN 0 ELSE 1 END ASC, c.created_at DESC, c.id ASC`;
    }

    const res = await this.db.query(query, params);
    return res.rows.map((row) => this.mapToDto(row, isAdmin));
  }

  // Tự động tra cứu tên danh mục từ bảng categories theo categoryId
  private async resolveCategoryName(categoryId: string, fallbackName?: string): Promise<string> {
    try {
      const res = await this.db.query(
        `SELECT name FROM categories WHERE id = $1 OR slug = $1 LIMIT 1`,
        [categoryId],
      );
      if (res.rows.length > 0 && res.rows[0].name) {
        return res.rows[0].name;
      }
    } catch {
      // Ignore lookup error
    }
    return fallbackName || 'Giao tiếp thực tế';
  }

  // Tạo khóa học mới (Bảo mật: Validate & Làm sạch tất cả input, link ảnh/video & Ghi Audit Log)
  async createCourse(data: any, adminUser?: any) {
    const id = data.id ? SecurityUtil.sanitizeText(data.id) : `course-${Date.now()}`;
    const rawSlug = data.slug ? SecurityUtil.sanitizeText(data.slug) : id;
    const slug = rawSlug.toLowerCase().trim();

    // BR-01: Cấm đặt slug trùng với các route hệ thống được bảo lưu
    if (RESERVED_COURSE_SLUGS.has(slug)) {
      throw new BadRequestException(`Slug "${slug}" trùng với đường dẫn hệ thống được bảo lưu. Vui lòng chọn slug khác.`);
    }

    // Kiểm tra trùng lặp slug trong DB
    const checkDuplicate = await this.db.query(
      `SELECT id FROM courses WHERE slug = $1 AND deleted_at IS NULL`,
      [slug],
    );
    if (checkDuplicate.rows.length > 0) {
      throw new BadRequestException(`Đường dẫn (slug) "${slug}" đã được sử dụng bởi khóa học khác.`);
    }

    // Giải phóng slug nếu có bản ghi đã bị xóa mềm (soft-deleted) trước đó đang chiếm UNIQUE(slug)
    await this.db.query(
      `UPDATE courses SET slug = slug || '__deleted_' || id WHERE slug = $1 AND deleted_at IS NOT NULL`,
      [slug],
    );

    const productType = this.normalizeProductType(data.productType ?? data.product_type ?? 'EBOOK');
    const title = SecurityUtil.sanitizeText(
      data.title || data.name || (productType === 'EBOOK' ? 'Ebook mới' : 'Khóa học mới'),
    );
    const categoryId = SecurityUtil.sanitizeText(data.categoryId || data.category_id || 'communication');
    const categoryName = await this.resolveCategoryName(
      categoryId,
      data.categoryName || data.category_name ? SecurityUtil.sanitizeText(data.categoryName || data.category_name) : undefined,
    );

    const formatBadge = SecurityUtil.sanitizeText(data.tagBadge || data.tag_badge || '');
    const shortDescription = SecurityUtil.sanitizeText(data.description || formatBadge || title);
    const duration = SecurityUtil.sanitizeText(data.duration || data.videoDemoDuration || data.curriculum?.totalDuration || '');
    const defaultTypeBadge = productType === 'EBOOK' ? 'Ebook PDF trọn đời' : 'Trọn đời';
    const typeBadge = SecurityUtil.sanitizeText(data.typeBadge || data.type_badge || defaultTypeBadge);
    const price = Math.max(0, Number(data.price) || 0);
    const originalPrice = Math.max(price, Number(data.originalPrice || data.original_price) || price);
    const discountPercent = originalPrice > price ? Math.round(((originalPrice - price) / originalPrice) * 100) : 0;
    const promoLabel = this.normalizePromoLabelInput(data.promoLabel ?? data.promo_label);
    
    // Bảo vệ URL ảnh & video độc (Bỏ link Unsplash cố định theo N-05)
    const rawImage = data.image || data.thumbnail || '';
    const image = rawImage && !rawImage.startsWith('/') ? SecurityUtil.sanitizeUrl(rawImage, 'Ảnh khóa học') : rawImage;
    const videoUrl = SecurityUtil.sanitizeUrl(data.videoUrl || data.video_url || '', 'Video bài giảng');
    const resourceLink = SecurityUtil.sanitizeUrl(data.resourceLink || data.resource_link || '', 'Link tài liệu');
    const rawOgImage = data.ogImage || data.og_image || image;
    const ogImage = rawOgImage && !rawOgImage.startsWith('/') ? SecurityUtil.sanitizeUrl(rawOgImage, 'Ảnh chia sẻ mạng xã hội') : rawOgImage;

    const status = (data.status || 'DRAFT').toUpperCase();
    const seoTitle = SecurityUtil.sanitizeText(data.seoTitle || data.seo_title || title);
    const seoDescription = SecurityUtil.sanitizeText(data.seoDescription || data.seo_description || shortDescription);
    
    const parsedBenefits = typeof data.benefits === 'string' ? JSON.parse(data.benefits) : (data.benefits || []);
    const benefits = SecurityUtil.sanitizePayload(parsedBenefits);
    const parsedCurriculum = typeof data.curriculum === 'string' ? JSON.parse(data.curriculum) : (data.curriculum || { summary: formatBadge, sections: [] });
    const sanitizedCurriculum = SecurityUtil.sanitizePayload(parsedCurriculum);
    const rawFaqs = Array.isArray(data.faqs) ? data.faqs : (Array.isArray(sanitizedCurriculum?.faqs) ? sanitizedCurriculum.faqs : []);
    const cleanFaqs = SecurityUtil.sanitizePayload(rawFaqs).map((f: any, idx: number) => ({
      id: f.id || `faq-${idx + 1}`,
      question: String(f.question || '').trim(),
      answer: String(f.answer || '').trim(),
    })).filter((f: any) => f.question);

    const curriculum = {
      ...(typeof sanitizedCurriculum === 'object' && sanitizedCurriculum !== null ? sanitizedCurriculum : {}),
      summary:
        formatBadge ||
        sanitizedCurriculum?.summary ||
        (productType === 'EBOOK' ? 'Ebook PDF & Quà tặng trọn đời' : 'Tài liệu & Video trọn đời'),
      totalDuration: duration,
      description: shortDescription,
      faqs: cleanFaqs,
      sections: Array.isArray(sanitizedCurriculum?.sections) ? sanitizedCurriculum.sections : [],
    };

    const bankInfo = data.bankInfo || { bankName: 'MBBANK', accountName: 'HA VAN MANH', accountNumber: '0399046519', orderCodePrefix: 'EN' };

    const isFeatured = Boolean(data.isFeatured ?? data.is_featured ?? false);
    if (isFeatured) {
      await this.db.query(`UPDATE courses SET is_featured = false`);
    }

    const query = `
      INSERT INTO courses (
        id, slug, product_type, category_id, category_name, tag_badge, type_badge, title,
        rating, reviews_count, students_count, last_updated,
        price, original_price, discount_percent, promo_label, image, video_demo_duration, video_url,
        benefits, curriculum, bank_info, resource_link, status,
        seo_title, seo_description, og_image, is_featured, views_count, buyers_count, created_at
      ) VALUES (
        $1, $2, $3, $4, $5, $6, $7, $8,
        5.0, '1.2k đánh giá', '100+ học viên đã học', 'Cập nhật 2026',
        $9, $10, $11, $12, $13, $14, $15,
        $16, $17, $18, $19, $20,
        $21, $22, $23, $24, 0, 0, NOW()
      )
      RETURNING *
    `;

    const res = await this.db.query(query, [
      id, slug, productType, categoryId, categoryName, shortDescription, typeBadge, title,
      price, originalPrice, discountPercent, promoLabel, image, duration, videoUrl,
      JSON.stringify(benefits), JSON.stringify(curriculum), JSON.stringify(bankInfo), resourceLink, status,
      seoTitle, seoDescription, ogImage, isFeatured,
    ]);

    const adminIdNum = (adminUser?.id || adminUser?.sub) ? Number(adminUser.id || adminUser.sub) : undefined;
    const adminDisplayName = adminUser?.name || adminUser?.email || 'Admin';

    await this.auditService.log({
      adminId: adminIdNum,
      adminName: adminDisplayName,
      action: 'CREATE_COURSE',
      targetEntity: 'courses',
      targetId: String(res.rows[0].id),
      details: {
        title: res.rows[0].title,
        slug: res.rows[0].slug,
        price: res.rows[0].price,
        status: res.rows[0].status,
        categoryId: res.rows[0].category_id,
      },
    });

    await this.cleanupStaleRedirectRules();

    return this.mapToDto(res.rows[0], true);
  }

  // Cập nhật thông tin khóa học
  async updateCourse(id: string, data: any, adminUser?: any) {
    const existing = await this.db.query(
      `SELECT * FROM courses WHERE (id = $1 OR slug = $1) AND deleted_at IS NULL`,
      [id],
    );
    if (existing.rows.length === 0) {
      throw new NotFoundException(`Khóa học không tồn tại (ID/Slug: ${id})`);
    }
    const current = existing.rows[0];
    const targetId = current.id;

    const productType = this.normalizeProductType(
      data.productType ?? data.product_type ?? current.product_type ?? 'COURSE',
    );
    const title = SecurityUtil.sanitizeText(data.title ?? data.name ?? current.title);
    const rawSlug = data.slug !== undefined ? SecurityUtil.sanitizeText(data.slug).toLowerCase().trim() : current.slug;
    const slug = rawSlug || current.slug;

    // BR-01: Chặn đổi sang slug trùng route hệ thống hoặc trùng khóa học khác
    if (slug !== current.slug) {
      if (RESERVED_COURSE_SLUGS.has(slug)) {
        throw new BadRequestException(`Slug "${slug}" trùng với đường dẫn hệ thống được bảo lưu. Vui lòng chọn slug khác.`);
      }
      const checkDuplicate = await this.db.query(
        `SELECT id FROM courses WHERE slug = $1 AND id != $2 AND deleted_at IS NULL`,
        [slug, targetId],
      );
      if (checkDuplicate.rows.length > 0) {
        throw new BadRequestException(`Đường dẫn (slug) "${slug}" đã được sử dụng bởi khóa học khác.`);
      }

      // Giải phóng slug nếu có bản ghi đã bị xóa mềm (soft-deleted) trước đó đang chiếm UNIQUE(slug)
      await this.db.query(
        `UPDATE courses SET slug = slug || '__deleted_' || id WHERE slug = $1 AND id != $2 AND deleted_at IS NOT NULL`,
        [slug, targetId],
      );
    }

    const categoryId = SecurityUtil.sanitizeText(data.categoryId ?? data.category_id ?? current.category_id ?? 'communication');
    const categoryName = await this.resolveCategoryName(
      categoryId,
      data.categoryName || data.category_name ? SecurityUtil.sanitizeText(data.categoryName || data.category_name) : current.category_name,
    );

    const currentCurr = current.curriculum || {};
    const formatBadge = SecurityUtil.sanitizeText(
      data.tagBadge ?? data.tag_badge ?? currentCurr.summary ?? current.tag_badge ?? '',
    );
    const shortDescription = SecurityUtil.sanitizeText(
      data.description ?? currentCurr.description ?? current.tag_badge ?? title,
    );
    const duration = SecurityUtil.sanitizeText(
      data.duration ?? data.videoDemoDuration ?? data.curriculum?.totalDuration ?? currentCurr.totalDuration ?? current.video_demo_duration ?? '',
    );
    const typeBadge = SecurityUtil.sanitizeText(data.typeBadge ?? data.type_badge ?? current.type_badge);
    const price = data.price !== undefined ? Math.max(0, Number(data.price)) : current.price;
    const originalPrice = (data.originalPrice !== undefined || data.original_price !== undefined)
      ? Math.max(price, Number(data.originalPrice ?? data.original_price))
      : current.original_price;
    const discountPercent = originalPrice > price ? Math.round(((originalPrice - price) / originalPrice) * 100) : current.discount_percent;
    const hasPromoLabelKey =
      Object.prototype.hasOwnProperty.call(data, 'promoLabel') ||
      Object.prototype.hasOwnProperty.call(data, 'promo_label');
    const rawPromoLabel = Object.prototype.hasOwnProperty.call(data, 'promoLabel')
      ? data.promoLabel
      : data.promo_label;
    const promoLabel = hasPromoLabelKey
      ? this.normalizePromoLabelInput(rawPromoLabel)
      : (current.promo_label ?? null);
    
    // Bảo vệ URL ảnh & video độc khi cập nhật
    const rawImage = data.image ?? data.thumbnail ?? current.image;
    const image = rawImage && !rawImage.startsWith('/') ? SecurityUtil.sanitizeUrl(rawImage, 'Ảnh khóa học') : rawImage;
    const rawVideo = data.videoUrl ?? data.video_url ?? current.video_url;
    const videoUrl = SecurityUtil.sanitizeUrl(rawVideo, 'Video bài giảng');
    const rawResource = data.resourceLink ?? data.resource_link ?? current.resource_link;
    const resourceLink = SecurityUtil.sanitizeUrl(rawResource, 'Link tài liệu');
    const status = data.status ? String(data.status).toUpperCase() : current.status;
    const seoTitle = SecurityUtil.sanitizeText(data.seoTitle ?? data.seo_title ?? current.seo_title);
    const seoDescription = SecurityUtil.sanitizeText(data.seoDescription ?? data.seo_description ?? current.seo_description);

    // Tự động đồng bộ og_image khi đổi ảnh bìa nếu admin không chỉnh riêng trong tab SEO (N-05)
    let rawOgImage = data.ogImage ?? data.og_image;
    if (rawOgImage === undefined || rawOgImage === null) {
      if (data.image || data.thumbnail) {
        rawOgImage = image;
      } else {
        rawOgImage = current.og_image || image;
      }
    }
    const ogImage = rawOgImage && !rawOgImage.startsWith('/') ? SecurityUtil.sanitizeUrl(rawOgImage, 'Ảnh OG SEO') : (rawOgImage || '');
    
    const parsedBenefits = data.benefits ? (typeof data.benefits === 'string' ? JSON.parse(data.benefits) : data.benefits) : current.benefits;
    const benefits = SecurityUtil.sanitizePayload(parsedBenefits);
    const parsedCurriculum = data.curriculum ? (typeof data.curriculum === 'string' ? JSON.parse(data.curriculum) : data.curriculum) : currentCurr;
    const sanitizedCurriculum = SecurityUtil.sanitizePayload(parsedCurriculum);

    const rawFaqs = data.faqs !== undefined
      ? data.faqs
      : (Array.isArray(sanitizedCurriculum?.faqs) ? sanitizedCurriculum.faqs : (Array.isArray(currentCurr.faqs) ? currentCurr.faqs : []));
    const cleanFaqs = SecurityUtil.sanitizePayload(rawFaqs).map((f: any, idx: number) => ({
      id: f.id || `faq-${idx + 1}`,
      question: String(f.question || '').trim(),
      answer: String(f.answer || '').trim(),
    })).filter((f: any) => f.question);

    const curriculum = {
      ...(typeof currentCurr === 'object' && currentCurr !== null ? currentCurr : {}),
      ...(typeof sanitizedCurriculum === 'object' && sanitizedCurriculum !== null ? sanitizedCurriculum : {}),
      summary: formatBadge || sanitizedCurriculum?.summary || currentCurr.summary || 'Tài liệu & Video trọn đời',
      totalDuration: duration,
      description: shortDescription,
      faqs: cleanFaqs,
      sections: Array.isArray(sanitizedCurriculum?.sections)
        ? sanitizedCurriculum.sections
        : (Array.isArray(currentCurr.sections) ? currentCurr.sections : []),
    };

    const isFeaturedProvided = data.isFeatured !== undefined || data.is_featured !== undefined;
    const isFeatured = isFeaturedProvided
      ? Boolean(data.isFeatured !== undefined ? data.isFeatured : data.is_featured)
      : Boolean(current.is_featured);

    if (isFeaturedProvided && isFeatured) {
      await this.db.query(`UPDATE courses SET is_featured = false WHERE id != $1`, [targetId]);
    }

    const adminIdNum = (adminUser?.id || adminUser?.sub) ? Number(adminUser.id || adminUser.sub) : undefined;
    const adminDisplayName = adminUser?.name || adminUser?.email || 'Admin';

    // BR-15: Ghi Audit Log khi Admin sửa giá khóa học
    const oldPrice = Number(current.price) || 0;
    const newPrice = Number(price);
    if (data.price !== undefined && newPrice !== oldPrice) {
      await this.auditService.log({
        adminId: adminIdNum,
        adminName: adminDisplayName,
        action: 'UPDATE_PRICE',
        targetEntity: 'courses',
        targetId: String(targetId),
        details: {
          oldPrice,
          newPrice,
          courseTitle: title,
          slug,
        },
      });
    }

    // BR-15: Ghi Audit Log khi Admin sửa link tài nguyên (resource_link)
    const oldResourceLink = (current.resource_link || '').trim();
    const newResourceLink = (resourceLink || '').trim();
    if ((data.resourceLink !== undefined || data.resource_link !== undefined) && newResourceLink !== oldResourceLink) {
      await this.auditService.log({
        adminId: adminIdNum,
        adminName: adminDisplayName,
        action: 'UPDATE_RESOURCE_LINK',
        targetEntity: 'courses',
        targetId: String(targetId),
        details: {
          oldResourceLink,
          newResourceLink,
          courseTitle: title,
          slug,
          note: 'Admin cập nhật link tài nguyên học tập (BR-15)',
        },
      });
    }

    // Ghi Audit Log khi thay đổi trạng thái khóa học (DRAFT <-> PUBLISHED)
    if (data.status && String(data.status).toUpperCase() !== current.status) {
      await this.auditService.log({
        adminId: adminIdNum,
        adminName: adminDisplayName,
        action: 'CHANGE_COURSE_STATUS',
        targetEntity: 'courses',
        targetId: String(targetId),
        details: {
          oldStatus: current.status,
          newStatus: status,
          courseTitle: title,
        },
      });
    }

    // Ghi Audit Log cập nhật thông tin khóa học
    await this.auditService.log({
      adminId: adminIdNum,
      adminName: adminDisplayName,
      action: 'UPDATE_COURSE',
      targetEntity: 'courses',
      targetId: String(targetId),
      details: {
        courseTitle: title,
        slug,
        status,
        price,
      },
    });

    const query = `
      UPDATE courses
      SET title = $1,
          slug = $2,
          product_type = $3,
          category_id = $4,
          category_name = $5,
          tag_badge = $6,
          type_badge = $7,
          price = $8,
          original_price = $9,
          discount_percent = $10,
          image = $11,
          video_demo_duration = $12,
          video_url = $13,
          resource_link = $14,
          status = $15,
          seo_title = $16,
          seo_description = $17,
          og_image = $18,
          benefits = $19,
          curriculum = $20,
          is_featured = $21,
          promo_label = $22
      WHERE id = $23
      RETURNING *
    `;

    const res = await this.db.query(query, [
      title, slug, productType, categoryId, categoryName, shortDescription, typeBadge,
      price, originalPrice, discountPercent, image, duration, videoUrl,
      resourceLink, status, seoTitle, seoDescription, ogImage,
      JSON.stringify(benefits), JSON.stringify(curriculum), isFeatured, promoLabel, targetId,
    ]);

    // Tự động cập nhật chuyển hướng 301 an toàn nếu đổi slug hoặc đổi loại sản phẩm (Ebook <-> Khóa học)
    // Đảm bảo không tạo vòng lặp vô hạn khi đổi A -> B rồi đổi ngược B -> A
    const prevRouteSegment =
      String(current.product_type || 'COURSE').toUpperCase() === 'EBOOK' ? 'ebook' : 'khoa-hoc';
    const nextRouteSegment = productType === 'EBOOK' ? 'ebook' : 'khoa-hoc';
    const fromPath = `/${prevRouteSegment}/${current.slug}`;
    const toPath = `/${nextRouteSegment}/${slug}`;

    if (current.slug && slug && fromPath !== toPath) {
      try {
        const redRes = await this.db.query(`SELECT value FROM settings WHERE key = 'redirects_301'`);
        let rules: any[] = [];
        if (redRes.rows[0]?.value) {
          rules = JSON.parse(redRes.rows[0].value);
        }
        const rawList = Array.isArray(rules) ? rules : [];
        // Xóa rule cũ có `from` trùng đường dẫn cũ HOẶC trùng đường dẫn mới (phá vòng lặp B -> A sau khi đã có A -> B)
        const nextRules = rawList
          .filter((r) => {
            const rf = this.normalizeRedirectPath(r?.from);
            return rf !== fromPath && rf !== toPath;
          })
          .map((r) => {
            // Thu gọn chuỗi: nếu rule cũ đang trỏ tới fromPath thì trỏ thẳng sang toPath
            const rt = this.normalizeRedirectPath(r?.to);
            return rt === fromPath ? { ...r, to: toPath } : r;
          });

        nextRules.unshift({
          id: `red-${Date.now()}`,
          from: fromPath,
          to: toPath,
          note: 'Tự tạo khi đổi slug',
        });

        const { activeSlugs, activeFullPaths } = await this.loadActiveSlugSets();
        const sanitized = this.sanitizeRedirectRules(nextRules, activeSlugs, activeFullPaths);

        await this.db.query(
          `INSERT INTO settings (group_name, key, value, updated_at)
           VALUES ('SEO', 'redirects_301', $1, NOW())
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
          [JSON.stringify(sanitized)],
        );
      } catch {
        // Ignore error
      }
    }

    return this.mapToDto(res.rows[0], true);
  }

  // Đặt một khóa học làm khóa nổi bật duy nhất (Ghi Audit Log)
  async setFeatured(id: string, adminUser?: any) {
    const existing = await this.db.query(
      `SELECT id, slug, title, is_featured FROM courses WHERE (id = $1 OR slug = $1) AND deleted_at IS NULL`,
      [id],
    );
    if (existing.rows.length === 0) {
      throw new NotFoundException(`Khóa học không tồn tại (ID/Slug: ${id})`);
    }
    const targetId = existing.rows[0].id;
    const currentlyFeatured = Boolean(existing.rows[0].is_featured);

    if (currentlyFeatured) {
      await this.db.query(`UPDATE courses SET is_featured = false WHERE id = $1`, [targetId]);
    } else {
      await this.db.query(`UPDATE courses SET is_featured = false`);
      await this.db.query(`UPDATE courses SET is_featured = true WHERE id = $1`, [targetId]);
    }

    const adminIdNum = (adminUser?.id || adminUser?.sub) ? Number(adminUser.id || adminUser.sub) : undefined;
    const adminDisplayName = adminUser?.name || adminUser?.email || 'Admin';

    await this.auditService.log({
      adminId: adminIdNum,
      adminName: adminDisplayName,
      action: 'UPDATE_FEATURED',
      targetEntity: 'courses',
      targetId: String(targetId),
      details: {
        courseTitle: existing.rows[0].title,
        slug: existing.rows[0].slug,
        isFeatured: !currentlyFeatured,
      },
    });

    return this.getBySlug(targetId, true);
  }

  // Xóa chỉ khóa học này (Soft delete & Ghi Audit Log)
  async deleteCourse(id: string, adminUser?: any) {
    const res = await this.db.query(
      `UPDATE courses SET deleted_at = NOW() WHERE (id = $1 OR slug = $1) AND deleted_at IS NULL RETURNING id, title, slug, category_id`,
      [id],
    );
    if (res.rows.length === 0) {
      throw new NotFoundException(`Khóa học không tồn tại hoặc đã được xóa`);
    }

    const adminIdNum = (adminUser?.id || adminUser?.sub) ? Number(adminUser.id || adminUser.sub) : undefined;
    const adminDisplayName = adminUser?.name || adminUser?.email || 'Admin';

    await this.auditService.log({
      adminId: adminIdNum,
      adminName: adminDisplayName,
      action: 'DELETE_COURSE',
      targetEntity: 'courses',
      targetId: String(res.rows[0].id),
      details: {
        title: res.rows[0].title,
        slug: res.rows[0].slug,
      },
    });

    return {
      success: true,
      message: `Đã xóa khóa học "${res.rows[0].title}". Danh mục khóa học được giữ nguyên.`,
      deletedId: res.rows[0].id,
      categoryId: res.rows[0].category_id,
    };
  }

  // Ghi nhận lượt xem trang thực tế của khóa học (chống spam trùng IP trong 5 phút)
  async trackView(slugOrId: string, ip: string, userAgent: string) {
    const existing = await this.db.query(
      `SELECT id, slug, views_count FROM courses WHERE (id = $1 OR slug = $1) AND deleted_at IS NULL`,
      [slugOrId],
    );
    if (existing.rows.length === 0) {
      return { success: false, message: 'Course not found' };
    }
    const course = existing.rows[0];

    // Chống spam: Kiểm tra xem cùng IP này đã xem khóa học này trong vòng 5 phút chưa
    const recent = await this.db.query(
      `SELECT id FROM course_views 
       WHERE course_id = $1 AND ip_address = $2 AND created_at > NOW() - INTERVAL '5 minutes'
       LIMIT 1`,
      [course.id, ip],
    );

    if (recent.rows.length === 0) {
      // Ghi log lượt xem thực tế
      await this.db.query(
        `INSERT INTO course_views (course_id, course_slug, ip_address, user_agent, created_at)
         VALUES ($1, $2, $3, $4, NOW())`,
        [course.id, course.slug, ip, userAgent],
      );

      // Tăng số lượt xem trong bảng courses
      await this.db.query(
        `UPDATE courses SET views_count = views_count + 1 WHERE id = $1`,
        [course.id],
      );
    }

    const countRes = await this.db.query(
      `SELECT views_count FROM courses WHERE id = $1`,
      [course.id],
    );

    return { 
      success: true, 
      courseId: course.id, 
      viewsCount: countRes.rows[0]?.views_count || 0 
    };
  }

  // Lấy chi tiết nội bộ bao gồm resource_link
  async getInternalById(id: string) {
    const res = await this.db.query(
      `SELECT * FROM courses WHERE (id = $1 OR slug = $1) AND deleted_at IS NULL`,
      [id],
    );
    if (res.rows.length === 0) {
      throw new NotFoundException(`Khóa học không tồn tại (ID: ${id})`);
    }
    return res.rows[0];
  }

  private normalizeMediaUrl(url?: string): string {
    if (!url) return '';
    const defaultUrl =
      process.env.NODE_ENV === 'production'
        ? 'https://brightlingo-be.onrender.com'
        : 'http://localhost:4000';
    const publicUrl = (process.env.PUBLIC_URL || process.env.BACKEND_URL || defaultUrl).trim().replace(/\/+$/, '');
    if (publicUrl.includes('localhost') || publicUrl.includes('127.0.0.1')) {
      return url;
    }
    return url.replace(/https?:\/\/(localhost|127\.0\.0\.1):4000\/uploads\//g, `${publicUrl}/uploads/`);
  }

  private mapToDto(row: any, isAdmin: boolean = false) {
    const productType = this.normalizeProductType(row.product_type);
    const isFeatured = Boolean(row.is_featured);
    const rawCurriculum = typeof row.curriculum === 'object' && row.curriculum !== null ? row.curriculum : {};
    const shortDescription = rawCurriculum.description || row.tag_badge || row.title;
    const rawSummary = rawCurriculum.summary || '';
    const isFormatString =
      rawSummary &&
      rawSummary !== shortDescription &&
      (/[•·]/.test(rawSummary) || /\b(video|pdf|audio|phần|bài|ebook|chương|trang|quà)\b/i.test(rawSummary)) &&
      rawSummary.length <= 75;
    const sectionsCount = Array.isArray(rawCurriculum.sections) ? rawCurriculum.sections.length : 0;
    const formatSummary = isFormatString
      ? rawSummary
      : productType === 'EBOOK'
      ? 'Ebook PDF & Quà tặng trọn đời'
      : sectionsCount > 0
      ? `${sectionsCount} phần học • Video HD & Ebook PDF`
      : 'Video bài giảng HD • Ebook PDF & Audio';
    const totalDuration = rawCurriculum.totalDuration || row.video_demo_duration || '';
    const courseFaqs = Array.isArray(rawCurriculum.faqs) ? rawCurriculum.faqs : [];
    const actualBuyers = isAdmin && row.buyers_count !== undefined ? parseInt(row.buyers_count, 10) : 0;
    const isSocialProofEnabled = row.is_social_proof_enabled !== false;
    const displayStudentsCount = !isSocialProofEnabled
      ? ''
      : row.students_count && !String(row.students_count).includes('8.500+')
      ? row.students_count
      : '';

    const normalizedImage = this.normalizeMediaUrl(row.image);
    const normalizedVideoUrl = this.normalizeMediaUrl(row.video_url);
    const normalizedOgImage = this.normalizeMediaUrl(row.og_image || row.image);

    const dto: any = {
      id: row.id,
      slug: row.slug,
      productType,
      categoryId: row.category_id || 'communication',
      categoryName: row.category_name,
      tagBadge: formatSummary,
      typeBadge: row.type_badge,
      title: row.title,
      description: shortDescription,
      duration: totalDuration,
      rating: parseFloat(row.rating || 5.0),
      reviewsCount: row.reviews_count,
      studentsCount: displayStudentsCount,
      status: row.status || 'PUBLISHED',
      lastUpdated: row.last_updated,
      price: row.price,
      originalPrice: row.original_price,
      discountPercent: row.discount_percent,
      promoLabel:
        (typeof row.promo_label === 'string' ? row.promo_label.trim() : '') ||
        CoursesService.DEFAULT_PROMO_LABEL,
      image: normalizedImage,
      videoDemoTitle: (row.video_demo_title || 'Xem video demo bài giảng').replace(/\s*\(\s*\d+\s*phút\s*\)/gi, '').trim(),
      videoDemoDuration: totalDuration,
      videoDemoSubtitle: row.video_demo_subtitle || 'Phương pháp phản xạ tình huống độc quyền',
      videoUrl: normalizedVideoUrl,
      benefits: row.benefits,
      curriculum: {
        ...rawCurriculum,
        summary: formatSummary,
        totalDuration,
        sections: Array.isArray(rawCurriculum.sections) ? rawCurriculum.sections : [],
      },
      faqs: courseFaqs,
      seoTitle: row.seo_title || row.title,
      seoDescription: row.seo_description || shortDescription || '',
      ogImage: normalizedOgImage,
      meta: (formatSummary.split(/[•·]/)[0] || '').trim().slice(0, 28) || (row.type_badge || 'Video + PDF'),
      highlights: Array.isArray(row.benefits) ? row.benefits.map((b: any) => b.title) : [],
      isFeatured,
      badge: isFeatured
        ? { text: 'Bán chạy', variant: 'danger' }
        : row.discount_percent > 95
        ? { text: 'Ưu đãi sốc', variant: 'primary' }
        : undefined,
    };

    // BẢO MẬT P0 (C5 & BR-02):
    // 1. DTO công khai: Tuyệt đối KHÔNG trả realRevenue, buyersCount, createdCount, viewsCount, bankInfo, resourceLink
    // 2. Chỉ trả về các số liệu nhạy cảm kinh doanh & thông tin quản trị khi là Quản trị viên (CMS) đã xác thực
    if (isAdmin) {
      dto.viewsCount = row.views_count ? parseInt(row.views_count, 10) : 0;
      dto.buyersCount = row.buyers_count !== undefined ? parseInt(row.buyers_count, 10) : 0;
      dto.realRevenue = row.real_revenue !== undefined ? parseInt(row.real_revenue, 10) : 0;
      dto.createdCount = row.created_count !== undefined ? parseInt(row.created_count, 10) : 0;
      dto.bankInfo = row.bank_info;
      dto.resourceLink = row.resource_link || '';
      dto.resource_link = row.resource_link || '';
    }

    return dto;
  }
}
